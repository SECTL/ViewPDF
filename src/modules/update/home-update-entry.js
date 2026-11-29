/**
 * home-update-entry.js —— 主页「有可用更新」入口控制器
 *
 * 独立于设置面板：默认关闭（autoCheckUpdate=false），开启后启动时静默检查，
 * 仅在明确 has_update 时显示侧边栏底部的入口。失败 / 通道为空一律不显示、
 * 不打扰用户。所有外部依赖通过 deps 注入，便于 node 测试真跑。
 */
import { checkForUpdate } from './update.js';

/** checkForUpdate 的返回形状就是结果本身，没有外层 { result } 包装。 */
export function should_show_entry(result) {
    return !!(result && result.has_update);
}

export function create_home_update_controller(deps = {}) {
    const doc = deps.document || globalThis.document;
    let enabled = false;
    let hasUpdate = false;
    let checking = false;
    let channel = 'stable';

    function button() {
        return doc?.getElementById ? doc.getElementById('sideUpdate') : null;
    }

    function apply() {
        const b = button();
        if (b) b.style.display = (enabled && hasUpdate) ? '' : 'none';
    }

    async function check() {
        if (!enabled || checking) return;
        checking = true;
        try {
            const run = deps.check || checkForUpdate;
            // 调用点必须写 `const result = await ...`（AGENTS.md 的不变量）
            const result = await run({ channel });
            hasUpdate = should_show_entry(result);
        } catch (_) {
            hasUpdate = false; // 检查失败静默，不弹横幅
        } finally {
            checking = false;
            apply();
        }
    }

    return {
        /** 启动时回放设置。只在显式 true 时才检查。 */
        start(settings) {
            enabled = settings?.autoCheckUpdate === true;
            channel = settings?.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
            hasUpdate = false;
            apply();
            if (enabled) check();
        },

        /** 设置变更：开关本身或通道变化都可能影响入口。 */
        on_settings_changed(settings) {
            const prevEnabled = enabled;
            const prevChannel = channel;
            if (typeof settings?.autoCheckUpdate === 'boolean') {
                enabled = settings.autoCheckUpdate === true;
                if (!enabled) hasUpdate = false;
            }
            if (settings?.updateChannel) {
                channel = settings.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
            }
            apply();
            if (enabled && (!prevEnabled || prevChannel !== channel)) check();
        },

        /** 点击入口：由 main.js 提供"打开设置并跳到更新页"的回调。 */
        bind() {
            const b = button();
            if (!b || b._bound) return;
            b._bound = true;
            b.addEventListener('click', () => deps.open_update_settings?.());
        },

        get_state() {
            return { enabled, hasUpdate, channel, checking };
        },
    };
}
