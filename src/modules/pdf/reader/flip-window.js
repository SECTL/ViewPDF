/**
 * 文档阅读器 · 翻页分级渲染窗口（flip-window）
 *
 * 翻页（工具栏上一页/下一页、键盘、侧边栏、跳页、撤销落点）是离散冲量：
 * 目标页在一帧内移动到位，随后由 360ms 的 CSS 插值把位移画完。这段时间里
 * 真正需要的只有「即将进入视口的页先有一张 0.5x 占位」——整页升清、预渲染、
 * 预暖都只会和它抢渲染线程，并在窗口结束后立刻过期。
 *
 * 分级（从**最后一次**翻页起算，翻页仍在进行时持续退回第一级）：
 *   stage 1  翻页窗口内（max(动画时长, 连点窗口)）：防白屏的 0.5x 占位与
 *            **主页面**（active / 翻页落点）的整页渲染放行，其余整页 /
 *            预渲染 / 预暖一律挂起；
 *   stage 2  翻页停止 + 200ms：其余可见页的整页渲染放行（有被挂起的可见页
 *            时才补扫一次）；
 *   stage 3  翻页停止 + 60000ms（1 分钟）：恢复其余渲染（预渲染 / idle 队列 /
 *            预暖 / 紧急泵），并在此刻才把窗口复位回 stage 0（清定时器）。
 *
 * 每次新翻页都先清掉两级的定时器再从 stage 1 重新计时：绝不允许两轮窗口叠加。
 * 窗口的 reset（stage -> 0）只在预渲染重新启动的 stage 3 发生；翻页进行中只
 * 重新武装 stage 1，不提前复位。切标签 / 旋转 / 关文档会经 _dr_abort_gesture
 * 走到 _dr_flip_window_reset，定时器回调本身再校验 _dr_view_generation，
 * 迟到的回调不会落到新视图上。
 *
 * 预渲染总开关（开发者排查用，settings.devPrerender，默认开启）也在这里：
 * 只关预渲染，可见页 / 占位 / 主渲染完全不受影响；档位策略照常生效
 * （低档位不建预取车道等），开关不覆盖档位。
 */

/** 翻页停止后多久恢复主渲染（200ms）。 */
export const FLIP_STAGE_MAIN_RESUME_MS = 200;
/** 翻页停止后多久恢复其余渲染（60000ms = 1 分钟）。 */
export const FLIP_STAGE_OTHER_RESUME_MS = 60000;

const flip_window_methods = {
    /* ===== 阶段状态机 ===== */

    /** 清掉两级定时器（幂等）。 */
    _dr_flip_window_clear_timers() {
        if (this._dr_flip_win_main_timer != null) {
            clearTimeout(this._dr_flip_win_main_timer);
            this._dr_flip_win_main_timer = null;
        }
        if (this._dr_flip_win_other_timer != null) {
            clearTimeout(this._dr_flip_win_other_timer);
            this._dr_flip_win_other_timer = null;
        }
    },

    /** 一次翻页开始：重置窗口并重新计时（同一时刻最多一轮窗口）。 */
    _dr_flip_window_begin() {
        this._dr_flip_win_gen = this._dr_view_generation || 0;
        this._dr_flip_win_stage = 1;
        this._dr_flip_window_clear_timers();
        // 「翻页停止」= 最后一次翻页后动画与连点窗口都结束。两者取大：
        // 连点窗口（260ms）管预渲染/批注错峰，动画（360ms）管 transform 插值。
        const stop_ms = Math.max(this._dr_flip_anim_ms || 0, this._dr_flip_rapid_window_ms || 0);
        this._dr_flip_win_main_timer = setTimeout(() => {
            this._dr_flip_win_main_timer = null;
            if (!this.is_open || this._dr_flip_win_gen !== (this._dr_view_generation || 0)) return;
            if (this._dr_flip_win_stage !== 1) return;
            this._dr_flip_win_stage = 2;
            this._dr_flip_window_resume_main();
            this._dr_flip_win_other_timer = setTimeout(() => {
                this._dr_flip_win_other_timer = null;
                if (!this.is_open || this._dr_flip_win_gen !== (this._dr_view_generation || 0)) return;
                if (this._dr_flip_win_stage !== 2) return;
                this._dr_flip_win_stage = 3;
                this._dr_flip_window_resume_other();
                // 窗口复位只在预渲染重新启动（stage 3）这一刻发生：翻页期间
                // 只不断退回 stage 1 续时，不提前复位。
                this._dr_flip_window_reset();
            }, FLIP_STAGE_OTHER_RESUME_MS - FLIP_STAGE_MAIN_RESUME_MS);
        }, stop_ms + FLIP_STAGE_MAIN_RESUME_MS);
    },

    /**
     * 复位：清定时器、回到空闲（不经过任何阶段）。
     * 正常流程只在 stage 3（翻页停止 1 分钟后预渲染重新启动）调用；
     * 另外用于视图切换（_dr_abort_gesture：切标签 / 旋转 / 关文档）与
     * 手势接管（_dr_flip_animate_cancel）的强制清理。
     */
    _dr_flip_window_reset() {
        this._dr_flip_window_clear_timers();
        this._dr_flip_win_stage = 0;
        this._dr_flip_win_gen = this._dr_view_generation || 0;
    },

    /**
     * 主渲染恢复：只有确实有「非主页面」的可见页被挂起时才补扫。
     *
     * 翻页落点页（active / _dr_flip_target）本来就是主渲染，窗口从不挂它；
     * 单页视口下可见集只有它，补扫纯属白跑（探针里就是一次完整扫描）。
     * 可见集取 _dr_prev_visible（扫描维护的权威集合），不遍历 pages_list：
     * 后者在长文档上是 O(N)，且探针把每次页数组访问都记成一次 page_visit。
     */
    _dr_flip_window_resume_main() {
        this._dr_transform_changed = true;
        if (!this._dr_flip_window_has_blocked_main()) return;
        this._check_page_visibility();
    },

    /** 可见集里是否还有被 stage 1 挂起的整页渲染（主页面除外）。 */
    _dr_flip_window_has_blocked_main() {
        const vis = this._dr_prev_visible;
        if (!(vis instanceof Set)) return false;
        for (const i of vis) {
            if (i === this.active_page_index || i === this._dr_flip_target) continue;
            return true;
        }
        return false;
    },

    /** stage 3：恢复其余渲染（预渲染 / idle 队列 / 泵），随后调用方立即复位窗口。开关关闭时什么都不做。 */
    _dr_flip_window_resume_other() {
        if (!this._dr_prerender_switch_on()) return;
        if (!this._prerender_enabled) return;
        if (this._prerender_queue?.length > 0 && !this._is_prerendering) {
            this._process_prerender_queue?.();
        }
    },

    /* ===== 判定 ===== */

    /** 翻页窗口是否仍在第一级（只放占位）。 */
    _dr_flip_window_active() {
        return this._dr_flip_win_stage === 1;
    },

    /** 主渲染是否放行（空闲或已过 stage 2）。 */
    _dr_flip_window_main_open() {
        const s = this._dr_flip_win_stage || 0;
        return s === 0 || s >= 2;
    },

    /** 其余渲染（预渲染等）是否放行（空闲或已到 stage 3）。 */
    _dr_flip_window_other_open() {
        const s = this._dr_flip_win_stage || 0;
        return s === 0 || s === 3;
    },

    /**
     * 渲染入口的翻页窗口判定：该挂起就返回 true。
     * 占位（0.5x 防白屏）永远放行；主页面（active / 翻页落点）不受窗口限制
     * （AGENTS.md：程序化翻页目标页绝不按运动期降密度，且它是用户正要看的那页）；
     * 其余整页要等 stage 2，预渲染要等 stage 3 且开发者总开关为开。
     */
    _dr_flip_window_blocks_render(is_prerender, page_index) {
        if (is_prerender) {
            return !this._dr_flip_window_other_open() || !this._dr_prerender_switch_on();
        }
        if (page_index === this.active_page_index || page_index === this._dr_flip_target) return false;
        return !this._dr_flip_window_main_open();
    },

    /* ===== 预渲染开关（开发者实验，默认开启，按功能拆分） ===== */

    /** 翻页邻页预热开关：只认显式 false（缺省/undefined = 开）。 */
    _dr_prerender_nav_switch_on() {
        return typeof window === 'undefined' || window.__devPrerenderNav !== false;
    },

    /** 滚动/空闲预渲染（队列 + 紧急泵）开关：只认显式 false。 */
    _dr_prerender_scroll_switch_on() {
        return typeof window === 'undefined' || window.__devPrerenderScroll !== false;
    },

    /** 兼容旧调用：默认指滚动/空闲预渲染开关。 */
    _dr_prerender_switch_on() {
        return this._dr_prerender_scroll_switch_on();
    },

    /**
     * 滚动/空闲预渲染总闸：档位开关 + 开发者开关 + 翻页窗口 stage 3。
     * idle 队列 / 紧急泵 / 预渲染执行都经过它。
     */
    _prerender_allowed() {
        return this._prerender_enabled === true
            && this._dr_prerender_scroll_switch_on()
            && this._dr_flip_window_other_open();
    },

    /**
     * 翻页邻页预热总闸：档位开关 + 开发者开关 + 翻页窗口 stage 3。
     * 仅 _prerender_for_navigation 使用。
     */
    _prerender_nav_allowed() {
        return this._prerender_enabled === true
            && this._dr_prerender_nav_switch_on()
            && this._dr_flip_window_other_open();
    },

    /**
     * 开发者开关在运行时变化（main.js settings-changed）后的即时收尾。
     * 关闭滚动/空闲预渲染：清掉待派发队列、停泵、撤销排队中的预渲染。
     * 开启：在当前窗口允许时补扫一次并续跑 idle 队列。
     */
    _dr_on_prerender_switch() {
        if (!this._dr_prerender_scroll_switch_on()) {
            this._prerender_queue = [];
            this._is_prerendering = false;
            this._dr_stop_prerender_pump?.();
            this._render_host?.cancel_queued_prerenders?.();
        } else if (this._dr_flip_window_other_open()) {
            this._check_page_visibility();
            if (this._prerender_queue?.length > 0 && !this._is_prerendering) {
                this._process_prerender_queue?.();
            }
        }

        // 翻页预热开关关闭时仅撤销已排队的预渲染请求；不清空 scroll 队列状态。
        if (!this._dr_prerender_nav_switch_on()) {
            this._render_host?.cancel_queued_prerenders?.();
        }
    },
};

/**
 * 安装到 DocumentReaderManager 原型。
 * 字段（_dr_flip_win_stage / _dr_flip_win_gen / 两个定时器）在
 * document_reader.js 的构造函数里初始化。
 */
export function install_flip_window(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, flip_window_methods);
}
