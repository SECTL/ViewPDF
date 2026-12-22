/**
 * auto-update.js —— 自动更新控制器（周期检查 + 后台静默下载 + 就绪提示 + 退出时安装）
 *
 * 与 home-update-entry.js 的分工（一个按钮只能有一个主人）：
 *   · 本控制器负责「查」与「下」：周期 checkForUpdate、静默下载、安装；
 *   · home-update-entry 只负责渲染 #sideUpdate（显隐 / 文案 / 点击），
 *     通过 deps.home.apply_result / set_ready 接收本控制器的结论。
 * 这样一次检查只发一份请求，且「有没有更新」与「是否已就绪」不会出现两套真相。
 *
 * 依赖全部经 deps 注入，node 测试可以真跑（见 tests/auto-update.mjs）。
 *
 * 安全边界不在这里：下载地址白名单与 302 后复校验在 Rust 的
 * url_validate_update_source；updater 路径的签名校验在 download 阶段完成。
 */
import { checkForUpdate, startDownload, installDownload, installOnExit, resolve_update_route } from './update.js';
import { updaterDownload, updaterInstallStashed, onUpdaterProgress } from './updater.js';

/**
 * 复查周期。6 小时是「不会把用户一天的计划流量吃掉」与「不会整天挂着旧版」
 * 之间的折中：检查本身只有两个小请求，真正的带宽消耗在下载，而下载只在
 * 真的有新版本时发生。
 */
export const AUTO_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** idle→checking→(downloading)→ready / failed。failed 时仍保留 result（可手动重试）。 */
export const AUTO_UPDATE_PHASES = ['idle', 'checking', 'downloading', 'ready', 'failed'];

/**
 * 自动更新档位：off / check / download / install（后一档包含前一档）。
 * 单一事实来源，Rust 的 config_sanitize_value 只放行这四个值。
 */
export const AUTO_UPDATE_MODES = ['off', 'check', 'download', 'install'];

export function normalize_auto_update_mode(value) {
    return AUTO_UPDATE_MODES.includes(value) ? value : 'off';
}

export function create_auto_update_controller(deps = {}) {
    let mode = 'off';
    let enabled = false;
    let autoDownload = false;
    let channel = 'stable';
    let phase = 'idle';
    let result = null;
    let progress = 0;
    let error = '';
    let timer = null;
    let checkedOnce = false;
    // 同步标记：check() 一发起就置位（checkedOnce 要等网络返回才置位）。
    // 主页入口靠它认出「本轮检查已经有人在跑了」，不再发第二份请求。
    let checkStarted = false;
    // 检查/下载在飞时用户改了通道：那次 check 用的是旧通道，结果必须作废，
    // 并在当前阶段退出后按新通道重查一次（否则只能等 6 小时定时器兜底）。
    let checkPending = false;

    const run_check = deps.check || checkForUpdate;
    const run_download = deps.download || startDownload;          // 完整安装包路径
    const run_updater_download = deps.updater_download || updaterDownload;
    const run_updater_progress = deps.updater_progress || onUpdaterProgress;
    const run_install = deps.install || installDownload;          // 完整安装包路径
    const run_updater_install = deps.updater_install || updaterInstallStashed;
    const run_install_on_exit = deps.install_on_exit || installOnExit;

    /** 所有 phase 变更都过这一道：拼错状态名会让 UI 永远等不到对应分支。 */
    function set_phase(next) {
        if (!AUTO_UPDATE_PHASES.includes(next)) throw new Error(`未知的自动更新阶段: ${next}`);
        phase = next;
    }

    /** 档位是唯一输入，enabled / autoDownload 都是派生值，避免三个变量互相矛盾。 */
    function set_mode(next) {
        mode = normalize_auto_update_mode(next);
        enabled = mode !== 'off';
        autoDownload = mode === 'download' || mode === 'install';
    }

    /**
     * 走哪条下载路径与 startDownload 同一套判据（resolve_update_route）。
     * platform 从 Rust 取（navigator.platform 给的是 "Win32" 而不是 "windows"），
     * 所以这里是 async；测试用 deps.route 同步注入。
     */
    async function resolve_route(r) {
        if (deps.route) return !!deps.route(r);
        let platform = deps.platform || '';
        if (!platform && typeof window !== 'undefined' && window.__TAURI__) {
            try { platform = await window.__TAURI__.core.invoke('app_fetch_platform'); }
            catch (_) { platform = ''; }
        }
        const inApp = deps.in_app_update !== undefined
            ? deps.in_app_update
            : (typeof window !== 'undefined' ? window.__inAppUpdateEnabled !== false : true);
        return resolve_update_route(r, platform, inApp);
    }

    const set_timer = deps.set_timer || ((fn, ms) => setInterval(fn, ms));
    const clear_timer = deps.clear_timer || ((h) => clearInterval(h));

    const listeners = [];
    function subscribe(fn) {
        if (typeof fn === 'function') listeners.push(fn);
        return () => {
            const i = listeners.indexOf(fn);
            if (i >= 0) listeners.splice(i, 1);
        };
    }

    let filePath = null;

    function get_state() {
        return {
            enabled, autoDownload, mode, channel, phase, progress, error,
            checkedOnce, checkStarted,
            hasUpdate: !!(result && result.has_update),
            latestVersion: result?.latest_version || '',
            latestTag: result?.latest_tag || '',
            releaseNotes: result?.release_notes || '',
            releaseUrl: result?.release_url || '',
            filePath,
        };
    }

    function emit() {
        const s = get_state();
        listeners.forEach(fn => { try { fn(s); } catch (_) { /* 单个订阅者出错不影响其它 */ } });
        // 主页入口：一次检查的结论直接交给它渲染，两边不各查一次。
        if (deps.home?.apply_result) deps.home.apply_result(result);
        if (deps.home?.set_ready) deps.home.set_ready(phase === 'ready');
    }

    function schedule() {
        if (timer !== null) { clear_timer(timer); timer = null; }
        if (!enabled) return;
        timer = set_timer(() => { check(); }, AUTO_UPDATE_CHECK_INTERVAL_MS);
    }

    function drain_pending_check() {
        if (!checkPending) return;
        checkPending = false;
        if (enabled) check();
    }

    async function check() {
        if (!enabled) { checkPending = false; return; }
        if (phase === 'checking' || phase === 'downloading') {
            checkPending = true;
            return;
        }
        // 新一轮结论到达前，上一轮的「已下载就绪」先摘下来。版本没变就原样放回
        // （否则每 6 小时都会把同一个安装包重下一遍），变了才作废重下 ——
        // 留着旧包会让用户装到一个不是最新的版本。
        const wasReady = phase === 'ready';
        const readyVersion = wasReady ? (result?.latest_version || '') : '';
        const readyPath = wasReady ? filePath : null;
        if (wasReady) { set_phase('idle'); filePath = null; }
        // 必须在第一个 await 之前置位：主页入口在 init.js 里紧接着同步启动，
        // 它读到的就是这面旗，否则一次启动会发两条检查请求。
        checkStarted = true;
        set_phase('checking');
        emit();
        try {
            // 调用点必须写 `const result = await ...`（AGENTS.md 不变量：
            // checkForUpdate 返回结果本体，没有 { result } 包装）
            const r = await run_check({ channel });
            // 检查途中用户关掉了自动更新：结论作废。既不能发布给入口，更不能
            // 据此启动静默下载（否则关掉开关后仍会下完一个包并进入就绪态）。
            if (!enabled) return;
            // 通道在检查途中变了：这份结论属于旧通道，整体作废（不发布、不下载）。
            // 发布它会让入口先亮起旧通道的「有可用更新」，而重查马上又会改掉。
            result = checkPending ? null : r;
            error = '';
            checkedOnce = true;
            if (!checkPending && wasReady && readyPath && (r.latest_version || '') === readyVersion) {
                filePath = readyPath;
                set_phase('ready');
                progress = 100;
                emit();
                return;
            }
            // 通道在检查途中变了：旧结论不能触发下载，先让位给新通道的重查。
            if (r && r.has_update && !checkPending) {
                if (autoDownload) {
                    await download();
                    return;
                }
            }
            set_phase('idle');
            progress = 0;
        } catch (e) {
            // 检查失败静默：不弹横幅、不把主页入口点亮。phase 回 idle，
            // 下一次周期照样重试（一次网络失败不等于没有更新）。
            error = String(e || '');
            // 旧结论不能留着继续点亮入口：切通道后检查失败时，入口还显示
            // 旧通道的「有可用更新」，点进去却说已是最新。
            result = null;
            set_phase('idle');
        }
        emit();
        drain_pending_check();
    }

    /**
     * 后台静默下载。两条路径都与手动下载保持同一套判据（resolve_update_route）：
     * stable+Windows+应用内更新开 → updater（增量、验签后暂存）；
     * 其余 → 完整安装包落盘到 updates 目录。
     * 静默的意思是「不弹窗、不要用户点」，不是「绕过安全校验」。
     */
    async function download() {
        if (!result || phase === 'downloading') return;
        // 已经下好了就别再下一次：静默下载也要讲带宽。
        if (phase === 'ready' && filePath) return;
        set_phase('downloading');
        progress = 0;
        emit();
        try {
            if (await resolve_route(result)) {
                // Rust 在 updater_download 里持续发 updater-progress（0..100）。
                // 之前没有任何订阅者，UI 的 progress 永远是 0 —— 大版本更新时
                // 用户看到进度条冻在 0%，以为卡死了。
                //
                // 进度是连续事件：每个事件都 emit 等于把 get_state 重建、全部订阅者
                // 和主页入口 DOM 各跑一遍（审计 F14）。按整数百分比去重，
                // 进度条本来就是百分比精度。
                let last_progress_emit = -1;
                let unlisten = null;
                try {
                    unlisten = await run_updater_progress((p) => {
                        const raw = (typeof p === 'number') ? p : (p?.progress ?? progress);
                        const next = Number(raw);
                        if (!Number.isFinite(next)) return;
                        progress = next;
                        const pct = Math.floor(next);
                        if (pct === last_progress_emit) return;
                        last_progress_emit = pct;
                        emit();
                    });
                } catch (_) { /* 订阅失败不妨碍下载本身 */ }
                try {
                    await run_updater_download();
                } finally {
                    try { unlisten?.(); } catch (_) {}
                }
                filePath = 'updater:stashed';
            } else {
                filePath = await run_download(result);
            }
            set_phase('ready');
            progress = 100;
            error = '';
        } catch (e) {
            // 下载失败不吞掉「有新版本」这个事实：回 idle 并保留 result，
            // 主页入口继续显示，用户在设置里还能手动下载。
            error = String(e || '');
            set_phase('idle');
            filePath = null;
        }
        emit();
        // 下载途中改过通道时 check() 只是置位 checkPending；这里下载结束、
        // phase 已离开 downloading，才能安全按新通道重查。
        drain_pending_check();
    }

    /**
     * 退出应用时的自动安装（`install` 档位）。由关闭流程在保存完成之后调用。
     *
     * 只做「有就绪包才装」；任何失败都吞掉并返回 false —— 退出流程绝不能因为
     * 更新装不上而卡住关闭。真正是否允许安装由 Rust 再判一次（预发布构建拒绝）。
     */
    async function install_on_exit() {
        if (mode !== 'install' || phase !== 'ready' || !filePath) return false;
        try {
            // updater 暂存包没有真实路径，传 null 让 Rust 优先取内存里的存档。
            await run_install_on_exit(filePath === 'updater:stashed' ? null : filePath);
            return true;
        } catch (e) {
            console.warn('[auto-update] 退出时安装失败，继续关闭:', e);
            return false;
        }
    }

    /** UI 调用：安装已就绪的更新。没有就绪的包时抛错，由 UI 回退到手动流程。 */
    async function install() {
        if (phase !== 'ready' || !filePath) {
            throw new Error('没有已下载的更新包');
        }
        if (filePath === 'updater:stashed') {
            await run_updater_install();
            return;
        }
        await run_install(filePath);
    }

    return {
        subscribe,
        get_state,
        install,
        install_on_exit,
        download,
        start(settings) {
            const prevEnabled = enabled;
            set_mode(settings?.autoUpdateMode);
            channel = settings?.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
            if (!enabled) {
                result = null; set_phase('idle'); filePath = null; progress = 0;
                checkStarted = false;
                // 关掉之后在途检查的结论一律作废，也不再有「等它结束再重查」的待办。
                checkPending = false;
                if (timer !== null) { clear_timer(timer); timer = null; }
                emit();
                return;
            }
            schedule();
            // 每次进程启动跑一次；后续由定时器接手。
            if (!checkedOnce || !prevEnabled) check();
        },

        on_settings_changed(settings) {
            const prevEnabled = enabled;
            const prevChannel = channel;
            const prevAuto = autoDownload;
            if (typeof settings?.autoUpdateMode === 'string') set_mode(settings.autoUpdateMode);
            if (settings?.updateChannel) channel = settings.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
            if (!enabled) {
                result = null; set_phase('idle'); filePath = null;
                checkStarted = false;
                checkPending = false;
                if (timer !== null) { clear_timer(timer); timer = null; }
                emit();
                return;
            }
            // 只有开关/通道变了才重排 6 小时定时器。任意一次无关设置保存都
            // clear+重建它，会让经常改设置的用户永远等不到周期复查。
            if (enabled !== prevEnabled || channel !== prevChannel) schedule();
            // 刚打开开关 / 换了通道 → 立刻查一次，不必等下一个周期。
            if ((!prevEnabled) || prevChannel !== channel) check();
            // 刚打开「自动下载」而当前已知有更新但还没下 → 补一次下载。
            else if (autoDownload && !prevAuto && result?.has_update && phase === 'idle') download();
        },

        /** 主页入口点击：打开设置并跳到更新页（由 main.js 提供回调）。 */
        /** 就绪后重新检查（新周期到来时重置 ready，避免一直显示「可安装」）。 */
        reset_ready() {
            if (phase === 'ready') { set_phase('idle'); filePath = null; emit(); }
        },

        stop() {
            if (timer !== null) { clear_timer(timer); timer = null; }
        },
    };
}