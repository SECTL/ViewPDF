/**
 * home-update-entry.js —— 主页「有可用更新」入口控制器
 *
 * 独立于设置面板：默认关闭（autoUpdateMode=off），开启后启动时静默检查，
 * 仅在明确 has_update 时显示侧边栏底部的入口。失败 / 通道为空一律不显示、
 * 不打扰用户。所有外部依赖通过 deps 注入，便于 node 测试真跑。
 *
 * 自动更新（auto-update.js）开启后，「查」由它负责：一次检查的结论通过
 * apply_result 推到这里渲染。两边不各查一次，也就不会出现两套真相。
 */
import { checkForUpdate } from './update.js';

/** checkForUpdate 的返回形状就是结果本身，没有外层 { result } 包装。 */
export function should_show_entry(result) {
    return !!(result && result.has_update);
}

export function create_home_update_controller(deps = {}) {
    const doc = deps.document || globalThis.document;
    const translate = deps.translate || ((key, fallback) => {
        const v = (typeof window !== 'undefined') ? window.i18n?.format_translate?.(key) : undefined;
        return (typeof v === 'string' && v && v !== key) ? v : fallback;
    });
    let enabled = false;
    let hasUpdate = false;
    let ready = false;
    let checking = false;
    let channel = 'stable';

    function button() {
        return doc?.getElementById ? doc.getElementById('sideUpdate') : null;
    }

    // 同一按钮、同一状态就不要再写 DOM：进度事件会把 apply 连带上百次，
    // 每次无条件赋值都会触发样式 / 属性的失效集合（审计 F14）。
    let applied_el = null;
    let applied_show = null;
    let applied_label = null;

    function apply() {
        const b = button();
        if (!b) return;
        // 「已下载完，可安装」与「有新版本」是两件事：前者要点一下就能装，
        // 后者还要等下载。标签必须能区分，否则用户会以为点了就能装。
        const label = ready
            ? translate('settings.updateReadyInstall', '更新已就绪，点击安装')
            : translate('settings.updateAvailable', '有可用更新');
        const show = enabled && hasUpdate;
        if (b === applied_el && show === applied_show && label === applied_label) return;
        applied_el = b;
        applied_show = show;
        applied_label = label;
        b.style.display = (enabled && hasUpdate) ? '' : 'none';
        const span = b.querySelector('span');
        if (span && span.textContent !== label) span.textContent = label;
        b.title = label;
        b.setAttribute('aria-label', label);
    }

    async function check() {
        if (!enabled || checking) return;
        checking = true;
        try {
            const run = deps.check || checkForUpdate;
            // 调用点必须写 `const result = await ...`（AGENTS.md 的不变量）
            const result = await run({ channel });
            // 检查途中被关掉：这份结论不能再点亮入口（关掉时已清过一次状态，
            // 在途结果把它重新置真会让「已关闭」与「有更新」同时成立）。
            if (!enabled) return;
            hasUpdate = should_show_entry(result);
        } catch (_) {
            hasUpdate = false; // 检查失败静默，不弹横幅
        } finally {
            checking = false;
            apply();
        }
    }

    return {
        /** 启动时回放设置。只在 autoUpdateMode 非 off 时才检查。 */
        start(settings) {
            enabled = (settings?.autoUpdateMode || 'off') !== 'off';
            channel = settings?.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
            hasUpdate = false;
            ready = false;
            apply();
            // 自动更新控制器已经查过一次并把结论推了过来（init.js 先启动它）——
            // 这里再查就是同一次启动里的重复请求。
            const ctlState = (typeof window !== 'undefined')
                ? window.autoUpdate?.get_state?.() : null;
            // checkedOnce 要等网络返回；checkStarted 是 check() 同步置位的。
            // 只看 checkedOnce 会让入口在控制器请求还在飞时再发一条同样的请求。
            const alreadyChecked = ctlState && (ctlState.checkedOnce === true || ctlState.checkStarted === true);
            if (enabled && !alreadyChecked) check();
        },

        /** 设置变更：开关本身或通道变化都可能影响入口。 */
        on_settings_changed(settings) {
            const prevEnabled = enabled;
            const prevChannel = channel;
            if (typeof settings?.autoUpdateMode === 'string') {
                enabled = settings.autoUpdateMode !== 'off';
                if (!enabled) { hasUpdate = false; ready = false; }
            }
            if (settings?.updateChannel) {
                channel = settings.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
            }
            apply();
            const ctlState = (typeof window !== 'undefined')
                ? window.autoUpdate?.get_state?.() : null;
            const alreadyChecked = ctlState && (ctlState.checkedOnce === true || ctlState.checkStarted === true);
            if (enabled && !alreadyChecked && (!prevEnabled || prevChannel !== channel)) check();
        },

        /**
         * 自动更新控制器的检查结论。有 has_update 才点亮入口 —— 通道为空、
         * 没有新版本、检查失败都不显示。
         */
        apply_result(result) {
            hasUpdate = should_show_entry(result);
            if (!hasUpdate) ready = false;
            apply();
            return hasUpdate;
        },

        /** 后台静默下载完成的「可安装」态。 */
        set_ready(next) {
            ready = next === true;
            apply();
            return ready;
        },

        /** 点击入口：由 main.js 提供"打开设置并跳到更新页"的回调。 */
        bind() {
            const b = button();
            if (!b || b._bound) return;
            b._bound = true;
            b.addEventListener('click', () => deps.open_update_settings?.());
        },

        get_state() {
            return { enabled, hasUpdate, ready, channel, checking };
        },
    };
}
