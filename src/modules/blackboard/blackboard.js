/**
 * ViewPDF 小黑板模块
 * 从顶部弹出的独立绘制面板，支持多页绘制
 * 使用 DrawingEngine 管理绘制管线
 */

import { InputSource, PinchZoomSourceV2, VirtualDeviceType, ZoomWallDamper, PINCH_IGNORE_NEW_FINGER_AFTER_MS, PINCH_ANNOTATE_SCALE_ARM_PX } from '../gesture/index.js';
import { BlackboardPageManager } from './blackboard-page.js';
import { DrawingEngine } from './drawing-engine.js';
import { history_state, history_validate_undo, history_reset_executing } from '../history.js';

class BlackboardManager {
    constructor() {
        this.is_open = false;
        this.canvas = null;
        this.ctx = null;
        // 覆盖层画布不在此持有：创建后即交给 OverlayManager 托管（含像素释放与
        // DOM 摘除）。黑板再存一份引用只会形成双所有者，容易出现一方已销毁、
        // 另一方还在用的错配。
        this.page_manager = new BlackboardPageManager();

        // DOM 元素引用（由 _create_panel / _create_toolbar 创建）
        this._el = {
            panel: null,
            canvasWrap: null,
            canvas: null,
            toolbar: null,
            btnMove: null,
            btnComment: null,
            btnEraser: null,
            btnUndo: null,
            pagePrev: null,
            pageNext: null,
            pageAdd: null,
            pageIndicator: null,
            btnClose: null
        };

        this.tile_renderer = null;
        this.bb_wrapper = null;

        this.bb_state = {
            canvas_x: 0,
            canvas_y: 0,
            canvas_w: 0,
            canvas_h: 0,
            scale: 1,
            move_bound: { min_x: 0, max_x: 0, min_y: 0, max_y: 0 },
            is_dragging: false,
            last_transform: { x: null, y: null, scale: null },
            start_drag_x: 0,
            start_drag_y: 0,
            start_scale: 1,
            start_finger0_cx: 0,
            start_finger0_cy: 0,
            start_canvas_x: 0,
            start_canvas_y: 0,
            is_scaling: false,
            is_zooming: false,
            start_distance_sq: 0,
            cached_inv_scale: 1
        };
        this._cached_move_bound_scale = null;
        this._cached_visible_rect = null;
        this._cached_visible_rect_scale = null;
        this._cached_visible_rect_x = null;
        this._cached_visible_rect_y = null;
        this._animate_timer_id = null;

        // 关闭进行中闩 + 复用同一次关闭的 promise。
        // close() 中间有 await（提交未完成笔画），没有这两个字段时 open() 能插空进来，
        // 会把 saved_history_state 覆盖成黑板自己的历史 → 全局撤销历史永久丢失。
        this._closing = false;
        this._close_promise = null;

        // 触摸手势优化
        this._touch_raf_id = null;               // 捏合缩放 rAF 节流 ID
        this._touch_pending_data = null;          // 待处理的触摸数据 { t0, t1 }

        // transform rAF 节流（拖拽/捏合共用）
        this._pending_bb_transform = null;
        this._bb_transform_raf_id = null;
        // 拖拽脏检查统一用 bb_state.last_transform（记录 DOM 当前实际变换）。
        // 曾有一份独立的 _bb_last_transform 只在此初始化、从不更新，导致脏检查
        // 恒为真、每个 inputMove 都排队 rAF，放大「起笔时 DOM 仍是中间态」的窗口。
        // 拖拽 rAF 帧里瓦片 DPR 决策的限频时间戳（与阅读器同为 33ms）
        this._last_tile_dpr_sync = 0;
        // 滚轮缩放的帧级合并（高分辨率滚轮一次手势可发上百个事件）
        this._wheel_raf_id = null;
        this._wheel_pending_delta = 0;
        this._wheel_pending_x = 0;
        this._wheel_pending_y = 0;

        this._smooth_transform_timeout_id = null; // will-change 延迟移除定时器
        this._zoom_complete_timer_id = null;       // 缩放完成延迟重绘定时器
        this._zoom_complete_deadline = 0;          // 缩放完成截止时间戳（定时器只在到点后重排）

        // 惯性（动量）
        this._momentum_raf = null;
        // 面板几何响应（ResizeObserver 双通道，见 _setup_panel_resize_observer）
        this._panel_resize_observer = null;   // 面板几何观测器
        this._legacy_resize_handler = null;   // 无 ResizeObserver 环境的 window resize 回退
        this._on_keydown = null;              // document 级键盘监听（destroy 时必须摘除）
        this._bb_resize_timer = null;         // 重量通道防抖（resize() 全量对齐）
        this._bb_resize_retry_timer = null;   // 最大化/最小化过渡期的延后重试定时器
        // 变换停止后确定性补绘当前可视区脏块的 debounce 定时器
        this._bb_dirty_refresh_timer = null;
        this._gesture_vx = 0;
        this._gesture_vy = 0;
        this._last_canvas_x = 0;
        this._last_canvas_y = 0;
        this._last_move_time = null;         // 最后一次拖拽位移的事件时间戳（停顿检测用）
        this._momentum_last_ts = null;       // 上一惯性帧时间戳（帧率无关衰减用）
        this._multi_touch_active = false;     // 本轮手势是否用过双指（双指不触发惯性）
        this._dragFingerId = null;            // 当前拖拽的归属指针
        this._ignoredFingerIds = new Set();   // 本次手势内被忽略的误触手指（见 inputDown）

        this.draw_mode = 'comment';

        this.screen_w = 0;
        this.screen_h = 0;
        this._last_loaded_index = -1;
        // 页面加载令牌：_load_page_strokes 是 async，快速连续翻页/切文档时
        // 两次加载可能交错，令牌让被取代的加载在恢复点提前退出
        this._page_load_token = 0;

        // 弹性 overscroll 状态
        this._is_overscrolling = false;
        this._overscroll_display_x = 0;
        this._overscroll_display_y = 0;

        // gesture 模块实例
        this._input_source = null;
        this._pinch_source = null;

        /** @type {DrawingEngine|null} */
        this.drawing_engine = null;

        // 小黑板按文档（PDF 标签）隔离：md5 -> 板状态快照。
        // 默认即隔离，无开关/按钮（用户明确"不要按钮，默认隔离"）。
        // 会话内每个 PDF 文档拥有独立小黑板，随文档切换；跨重启不保留（现状亦不落盘）。
        this._per_doc_bb = new Map();
        this._bb_current_md5 = null;
        this._bb_per_doc = () => true;
        // 按文档快照 LRU 上限：超出后丢弃最旧文档的板（不落盘，无副作用），
        // 避免多文档会话后内存无界增长 + 每次切换都深拷贝全部笔画
        this._per_doc_bb_cap = 8;
    }

    /** 创建黑板面板 DOM（panel + canvasWrap + canvas） */
    _create_panel() {
        const panel = document.createElement('div');
        panel.className = 'blackboard-panel';
        panel.id = 'blackboardPanel';

        const canvasWrap = document.createElement('div');
        canvasWrap.className = 'blackboard-canvas-wrap';
        canvasWrap.id = 'blackboardCanvasWrap';

        const canvas = document.createElement('canvas');
        canvas.id = 'blackboardCanvas';
        canvasWrap.appendChild(canvas);

        panel.appendChild(canvasWrap);
        document.body.appendChild(panel);

        this._el.panel = panel;
        this._el.canvasWrap = canvasWrap;
        this._el.canvas = canvas;
    }

    /** 创建黑板工具栏 DOM，prepend 到 panel */
    _create_toolbar() {
        const _t = (key) => window.i18n?.format_translate(key) ?? key;

        const toolbar = document.createElement('div');
        toolbar.className = 'bb-toolbar';
        toolbar.id = 'bbToolbar';

        const g = document.createElement('div');
        g.className = 'bb-mode-group';

        const add = (tag, attrs, ...children) => {
            const el = document.createElement(tag);
            for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
            for (const c of children) el.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
            return el;
        };
        const btn = (id, cls, ...children) => {
            const b = add('button', { id, class: cls }, ...children);
            g.appendChild(b);
            return b;
        };
        const img = (icon, alt) => add('img', { 'data-icon': icon, width: '16', height: '16', alt });
        const span = (text) => add('span', {}, text);
        const sep = () => g.appendChild(add('div', { class: 'toolbar-separator' }));

        // 模式按钮
        const bMove = btn('bbBtnMove', 'toolbar-btn function-btn', img('move', '移动'), span(_t('toolbar.move')));
        bMove.dataset.bbMode = 'move';
        this._el.btnMove = bMove;

        const bComment = btn('bbBtnComment', 'toolbar-btn function-btn active', img('pen', '批注'), span(_t('toolbar.comment')));
        bComment.dataset.bbMode = 'comment';
        this._el.btnComment = bComment;

        const bEraser = btn('bbBtnEraser', 'toolbar-btn function-btn', img('eraser', '橡皮'), span(_t('toolbar.eraser')));
        bEraser.dataset.bbMode = 'eraser';
        this._el.btnEraser = bEraser;

        // 撤销
        const bUndo = btn('bbUndo', 'toolbar-btn', img('undo', '撤销'), span(_t('toolbar.undo')));
        this._el.btnUndo = bUndo;

        sep();

        // 翻页
        const bPrev = btn('bbPagePrev', 'toolbar-btn', img('chevron-left', '上一页'), span(_t('common.prevPage')));
        bPrev.disabled = true;
        this._el.pagePrev = bPrev;

        const pi = add('span', { class: 'dr-page-indicator', id: 'bbPageIndicator' }, '1 / 1');
        g.appendChild(pi);
        this._el.pageIndicator = pi;

        const bNext = btn('bbPageNext', 'toolbar-btn', img('chevron-right', '下一页'), span(_t('common.nextPage')));
        this._el.pageNext = bNext;

        const bAdd = btn('bbPageAdd', 'toolbar-btn', img('add', _t('common.addPage')), span(_t('common.addPage')));
        this._el.pageAdd = bAdd;

        sep();

        // 关闭
        const bClose = btn('bbClose', 'toolbar-btn', img('dismiss', '关闭'), span(_t('common.close')));
        bClose.style.color = 'var(--color-error)';
        this._el.btnClose = bClose;

        toolbar.appendChild(g);
        this._el.panel.prepend(toolbar);
        this._el.toolbar = toolbar;

        if (window.ThemeManager?.theme_load_icons) {
            window.ThemeManager.theme_load_icons();
        }
        this._apply_text_visibility();
    }

    _fetch_safe_scale() {
        return Math.max(0.001, this.bb_state.scale || 1);
    }


    _update_move_bound() {
        if (this._cached_move_bound_scale === this.bb_state.scale) return;
        this._cached_move_bound_scale = this.bb_state.scale;

        const screen_w = this.screen_w;
        const screen_h = this.screen_h;
        const canvas_w = this.bb_state.canvas_w;
        const canvas_h = this.bb_state.canvas_h;
        const scaled_w = canvas_w * this.bb_state.scale;
        const scaled_h = canvas_h * this.bb_state.scale;
        const mb = this.bb_state.move_bound;

        if (scaled_w >= screen_w) {
            mb.min_x = -(scaled_w - screen_w);
            mb.max_x = 0;
        } else {
            mb.min_x = (screen_w - scaled_w) / 2;
            mb.max_x = (screen_w - scaled_w) / 2;
        }

        if (scaled_h >= screen_h) {
            mb.min_y = -(scaled_h - screen_h);
            mb.max_y = 0;
        } else {
            mb.min_y = (screen_h - scaled_h) / 2;
            mb.max_y = (screen_h - scaled_h) / 2;
        }
    }

    _update_canvas_position() {
        const eps = 0.001;
        const mb = this.bb_state.move_bound;
        this.bb_state.canvas_x = Math.max(mb.min_x - eps, Math.min(mb.max_x + eps, this.bb_state.canvas_x));
        this.bb_state.canvas_y = Math.max(mb.min_y - eps, Math.min(mb.max_y + eps, this.bb_state.canvas_y));
    }

    /**
     * @param {boolean} [skipHeavy] - 惯性滑行帧专用：只更新脏检查基准与 DOM transform，
     *   不在逐帧里做瓦片 DPR 调度与脏块刷新。那两件事在收尾的
     *   _sync_bb_transform_smooth() 里各做一次即可；每帧调用只会cancel/reschedule
     *   同一批任务，既无收益又把重活压在滑行帧上造成顿挫。
     */
    _sync_bb_transform(skipHeavy = false) {
        const s = this.bb_state;
        const lt = s.last_transform;
        if (lt.x === s.canvas_x && lt.y === s.canvas_y && lt.scale === s.scale) return;

        const scaleChanged = lt.scale !== s.scale;
        lt.x = s.canvas_x;
        lt.y = s.canvas_y;
        lt.scale = s.scale;

        // 仅缩放标记交互：冻结的目的是"缩放中目标 DPR 每帧都在变"；
        // 纯平移不冻结，平移中新进入视野的瓦片按可见块立即补齐分辨率
        if (scaleChanged) {
            window.ResolutionController?.mark_interaction();
        }
        this.bb_wrapper.style.transform = 'translate3d(' + s.canvas_x + 'px, ' + s.canvas_y + 'px, 0) scale(' + s.scale + ')';

        // 缩放进行中 / 惯性逐帧：跳过 tile 更新，由收尾路径批量刷新
        if (s.is_zooming || skipHeavy) return;

        // 单指平移的 rAF 帧：目标 DPR 只随 scale 变化，纯平移帧里每帧重跑完整
        // DPR 决策（_calc_target_dpr + get_visible_keys + 全瓦片遍历，还会反复
        // cancel/settle 重建队列）纯属浪费。与阅读器一致按 33ms 限频；收尾帧
        // （is_dragging=false）不受限，最后一帧必定执行。
        if (s.is_dragging) {
            const now = performance.now();
            if (now - this._last_tile_dpr_sync < 33) return;
            this._last_tile_dpr_sync = now;
        }

        if (this.tile_renderer) {
            this.tile_renderer.update_visible_tile_dpr(s.scale, false, true);
        }
        // 变换停止后确定性补绘当前可视区的脏块（首开未画的块进入视野时立即补全，
        // 不再纯依赖 idle 兜底，消除缩放/平移后的边角空白延迟）。
        // 拖拽期间不排：140ms debounce 在持续手势里永远等不到执行，每帧重建毫无
        // 收益；松手后的收尾帧会排一次。
        if (!s.is_dragging) {
            this._bb_schedule_dirty_refresh();
        }
    }

    /** rAF 节流版 sync_transform：合并多帧调用，每帧最多一次 DOM 写入 */
    _sync_bb_transform_schedule(x, y, scale) {
        // 同一显示帧内的多个事件只消费最后一个 pending 值：复用同一个对象，
        // 不再每个事件都分配一个三字段对象再丢掉（120–240Hz 下每秒数百个短命对象）。
        const pt = this._pending_bb_transform;
        if (pt === null) {
            this._pending_bb_transform = { x, y, scale };
        } else {
            pt.x = x;
            pt.y = y;
            pt.scale = scale;
        }
        if (this._bb_transform_raf_id === null) {
            this._bb_transform_raf_id = requestAnimationFrame(() => {
                this._bb_transform_raf_id = null;
                // pending 对象由下一次 schedule 原地复用；只在取消路径（flush/
                // snap/close）置 null，因此这里读到的就是最新值。
                const p = this._pending_bb_transform;
                if (p) {
                    const s = this.bb_state;
                    const saved_x = s.canvas_x;
                    const saved_y = s.canvas_y;
                    s.canvas_x = p.x;
                    s.canvas_y = p.y;
                    this._sync_bb_transform();
                    s.canvas_x = saved_x;
                    s.canvas_y = saved_y;
                }
            });
        }
    }

    /** 立即取消 rAF 节流并 flush 最终位置（手势结束时调用） */
    _flush_bb_transform(x, y, scale) {
        if (this._bb_transform_raf_id !== null) {
            cancelAnimationFrame(this._bb_transform_raf_id);
            this._bb_transform_raf_id = null;
        }
        this._pending_bb_transform = null;
        const s = this.bb_state;
        const saved_x = s.canvas_x;
        const saved_y = s.canvas_y;
        s.canvas_x = x;
        s.canvas_y = y;
        this._sync_bb_transform();
        s.canvas_x = saved_x;
        s.canvas_y = saved_y;
    }

    /** 标记缩放进行中，延迟 300ms 后触发批量重绘 */
    _set_zooming() {
        const s = this.bb_state;
        if (!s.is_zooming) s.is_zooming = true;
        // 语义是「最后一帧之后 300ms」：每个手势帧只把截止时间后推，
        // 定时器只在到点后重排（不逐帧 clearTimeout + setTimeout）。
        this._zoom_complete_deadline = performance.now() + 300;
        if (this._zoom_complete_timer_id !== null) return;
        this._arm_zoom_complete_timer();
    }

    _arm_zoom_complete_timer() {
        const tick = () => {
            const remain = this._zoom_complete_deadline - performance.now();
            if (remain > 0) {
                this._zoom_complete_timer_id = setTimeout(tick, remain);
                return;
            }
            this._zoom_complete_timer_id = null;
            this._zoom_complete_deadline = 0;
            const s = this.bb_state;
            s.is_zooming = false;
            if (this.tile_renderer) {
                this.tile_renderer.update_visible_tile_dpr(s.scale, false, true);
                // 缩放结束：补绘当前可视区的脏块（首开未画块进入视野时立即补全）
                this._bb_refresh_dirty_visible();
            }
        };
        this._zoom_complete_timer_id = setTimeout(tick, 300);
    }

    /** 缩放/平移停止后确定性补绘当前可视区的脏块（不纯靠 idle 兜底） */
    _bb_refresh_dirty_visible() {
        if (!this.tile_renderer || !this.is_open) return;
        const keys = this.tile_renderer.get_visible_keys();
        this.tile_renderer.rebuild_visible(keys);
        this.tile_renderer._drain_dirty_tiles(keys);
    }

    /** 变换停止（140ms 无新 transform）后触发一次脏块补绘 */
    _bb_schedule_dirty_refresh() {
        if (this._bb_dirty_refresh_timer !== null) clearTimeout(this._bb_dirty_refresh_timer);
        this._bb_dirty_refresh_timer = setTimeout(() => {
            this._bb_dirty_refresh_timer = null;
            this._bb_refresh_dirty_visible();
        }, 140);
    }

    /** 取消缩放延迟更新（缩放结束时立即更新） */
    _cancel_zoom_debounce() {
        const s = this.bb_state;
        if (this._zoom_complete_timer_id !== null) {
            clearTimeout(this._zoom_complete_timer_id);
            this._zoom_complete_timer_id = null;
        }
        this._zoom_complete_deadline = 0;
        s.is_zooming = false;
    }

    _sync_bb_transform_smooth(target_x, target_y, target_scale, duration = 200) {
        if (this._animate_timer_id !== null) {
            clearTimeout(this._animate_timer_id);
            this._animate_timer_id = null;
        }

        const s = this.bb_state;
        s.canvas_x = target_x;
        s.canvas_y = target_y;
        s.scale = target_scale;

        this._update_move_bound();
        this._update_canvas_position();

        const lt = s.last_transform;
        lt.x = s.canvas_x;
        lt.y = s.canvas_y;
        lt.scale = s.scale;

        // 标记为交互中：缩放动画期间冻结瓦片 DPR 重建
        window.ResolutionController?.mark_interaction();
        this.bb_wrapper.style.transitionDuration = duration + 'ms';
        this.bb_wrapper.classList.add('smooth-transform');
        this.bb_wrapper.style.transform = `translate3d(${s.canvas_x}px, ${s.canvas_y}px, 0) scale(${s.scale})`;

        if (this.tile_renderer) {
            this.tile_renderer.update_visible_tile_dpr(s.scale, false, true);
        }

        this._animate_timer_id = setTimeout(() => {
            this._animate_timer_id = null;
            this.bb_wrapper.classList.remove('smooth-transform');
            this.bb_wrapper.style.transitionDuration = '';
        }, duration);
    }

    /**
     * 立即结束 bb_wrapper 的平滑变换过渡（快进到终态）。
     *
     * _sync_bb_transform_smooth 先写 bb_state（终态）再靠 CSS transition
     * 把 DOM 从旧变换过渡过去 —— 过渡期间 gBCR 是中间态而 bb_state 是终态。
     * 此刻起笔，笔画坐标按「终态缩放 × 中间态 rect」折算，落点整体偏移，
     * 且偏移被烘焙进 stroke.points（提交后永久错位）。滚轮缩放后立即书写
     * 即触发。故在起笔入口无条件快进：清除过渡、DOM 直接落到终态。
     */
    _bb_snap_smooth_transform() {
        const w = this.bb_wrapper;
        if (!w) return;
        // 无条件快进：任何可能造成「gBCR 中间态 × 终态 scale」错位的过渡都要在此消除，
        // 不只限于 .smooth-transform 类。此前用 classList 守卫，意味着只要过渡来源
        // 没挂这个 class（未来新增的过渡路径、或 class 因时序问题尚未挂上）就会漏过，
        // 起笔坐标按中间态 rect 折算并被烘焙进 stroke.points，提交后永久错位。
        // 无条件执行是安全的：无过渡时 transform 已是终态、transitionDuration 已是空，
        // 这些写入都是 no-op，不会扰动视图。
        if (this._animate_timer_id !== null) {
            clearTimeout(this._animate_timer_id);
            this._animate_timer_id = null;
        }
        // 同时取消尚未执行的 rAF 节流变换（拖拽平移排队，见
        // _sync_bb_transform_schedule）。若它在起笔后才落地，会把 DOM transform
        // 写回旧位置、而 bb_state 已是终态，起笔坐标按旧 rect 折算后偏移被烘焙进
        // stroke.points —— 表现正是「绘制中跟手、抬笔后笔迹移位」。
        if (this._bb_transform_raf_id !== null) {
            cancelAnimationFrame(this._bb_transform_raf_id);
            this._bb_transform_raf_id = null;
        }
        this._pending_bb_transform = null;
        w.classList.remove('smooth-transform');
        w.style.transitionDuration = '';
        const s = this.bb_state;
        w.style.transform = 'translate3d(' + s.canvas_x + 'px, ' + s.canvas_y + 'px, 0) scale(' + s.scale + ')';
        s.last_transform = { x: s.canvas_x, y: s.canvas_y, scale: s.scale };
    }

    // ====== 惯性系统 ======

    _cancel_momentum() {
        if (this._momentum_raf !== null) {
            cancelAnimationFrame(this._momentum_raf);
            this._momentum_raf = null;
        }
    }

    _start_momentum() {
        if (window.DRAW_CONFIG && !window.DRAW_CONFIG.momentumEnabled) return;
        // 双指（缩放/平移）手势松手不触发惯性，仅单指拖拽允许惯性滑行
        if (this._multi_touch_active) return;
        // 手指松开前已停顿（>120ms 无位移）：旧速度不再代表手势意图，不触发惯性
        if (this._last_move_time !== null && performance.now() - this._last_move_time > 120) {
            this._gesture_vx = 0;
            this._gesture_vy = 0;
            return;
        }
        this._cancel_momentum();
        if (this._momentum_raf !== null) return;
        this._momentum_last_ts = null;   // 首帧用参考帧长
        this._momentum_raf = requestAnimationFrame(() => this._momentum_tick());
    }

    _momentum_tick() {
        const now = performance.now();
        const dt = this._momentum_last_ts === null
            ? 16.7
            : Math.min(64, Math.max(1, now - this._momentum_last_ts));
        this._momentum_last_ts = now;

        // 指数衰减、帧率无关：每 16.7ms 保留 94%（≈3.7/s），猛甩约滑行 1s、轻抛约 0.6s
        const friction = Math.pow(0.94, dt / 16.7);
        let vx = this._gesture_vx * friction;
        let vy = this._gesture_vy * friction;
        this._gesture_vx = vx;
        this._gesture_vy = vy;

        // 位移同样按 dt 缩放（速度单位是「每 16.7ms 的像素」）
        const step = dt / 16.7;
        const s = this.bb_state;
        const prevX = s.canvas_x;
        const prevY = s.canvas_y;
        s.canvas_x += vx * step;
        s.canvas_y += vy * step;

        this._update_move_bound();
        this._update_canvas_position();

        // 边界碰撞处理：速度归零（防止贴边滑行）
        if (s.canvas_x === prevX && vx !== 0) {
            this._gesture_vx = 0;
            vx = 0;
        }
        if (s.canvas_y === prevY && vy !== 0) {
            this._gesture_vy = 0;
            vy = 0;
        }

        // 惯性逐帧只做合成层位移；瓦片/脏块重活交给收尾的 _sync_bb_transform_smooth
        this._sync_bb_transform(true);

        if (Math.abs(vx) > 0.5 || Math.abs(vy) > 0.5) {
            this._momentum_raf = requestAnimationFrame(() => this._momentum_tick());
        } else {
            this._momentum_raf = null;
            this._sync_bb_transform_smooth(s.canvas_x, s.canvas_y, s.scale, 150);
        }
    }

    _update_bb_gesture_velocity() {
        const s = this.bb_state;
        const now = performance.now();
        const dt = now - this._last_move_time;
        this._last_move_time = now;
        const dx = s.canvas_x - this._last_canvas_x;
        const dy = s.canvas_y - this._last_canvas_y;
        this._last_canvas_x = s.canvas_x;
        this._last_canvas_y = s.canvas_y;
        // 停顿 >200ms（拖住不动再继续）：旧速度作废，从零重新估计
        if (!(dt > 0) || dt > 200) {
            this._gesture_vx = 0;
            this._gesture_vy = 0;
            return;
        }
        // 事件频率归一化：折算成「每 16.7ms 的位移」，鼠标/触屏/手写笔事件率不同但手感一致
        const k = 16.7 / dt;
        const alpha = 0.5;
        this._gesture_vx = this._gesture_vx * (1 - alpha) + dx * k * alpha;
        this._gesture_vy = this._gesture_vy * (1 - alpha) + dy * k * alpha;
    }

    /** 触控交互时启用 GPU 合成层（will-change: transform 内联样式，不使用带 transition 的 class） */
    _touch_enable_gpu() {
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
            this._smooth_transform_timeout_id = null;
        }
        if (this.bb_wrapper) {
            this.bb_wrapper.style.willChange = 'transform';
        }
    }

    /** 触控交互结束后延迟释放 GPU 合成层 */
    _touch_schedule_disable_gpu() {
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
        }
        this._smooth_transform_timeout_id = setTimeout(() => {
            this._smooth_transform_timeout_id = null;
            if (this.bb_wrapper) {
                this.bb_wrapper.style.willChange = '';
            }
        }, 150);
    }

    _fetch_visible_rect() {
        const s = this.bb_state;
        if (this._cached_visible_rect_scale === s.scale &&
            this._cached_visible_rect_x === s.canvas_x &&
            this._cached_visible_rect_y === s.canvas_y &&
            this._cached_visible_rect) {
            return this._cached_visible_rect;
        }

        this._cached_visible_rect_scale = s.scale;
        this._cached_visible_rect_x = s.canvas_x;
        this._cached_visible_rect_y = s.canvas_y;

        const scale = s.scale || 1;
        const canvas_w = this.bb_state.canvas_w;
        const canvas_h = this.bb_state.canvas_h;

        let visible_x = Math.max(0, -s.canvas_x / scale);
        let visible_y = Math.max(0, -s.canvas_y / scale);
        let visible_w = Math.min(canvas_w - visible_x, this.screen_w / scale);
        let visible_h = Math.min(canvas_h - visible_y, this.screen_h / scale);

        const padding = 10;
        visible_x = Math.max(0, visible_x - padding);
        visible_y = Math.max(0, visible_y - padding);
        visible_w = Math.min(canvas_w - visible_x, visible_w + padding * 2);
        visible_h = Math.min(canvas_h - visible_y, visible_h + padding * 2);

        this._cached_visible_rect = {
            x: visible_x,
            y: visible_y,
            width: visible_w,
            height: visible_h
        };
        return this._cached_visible_rect;
    }

    init(container) {
        if (this.bb_wrapper) return; // 防止重复初始化

        // 动态加载 blackboard.css（启动时不阻塞渲染）
        if (!document.querySelector('link[href*="blackboard.css"]')) {
            const link = document.createElement('link');
            link.rel = 'stylesheet';
            link.href = 'blackboard.css';
            // 记录样式表就绪 promise：open() 必须等它 resolve 后再添加 .active，
            // 否则首次打开时初始态 translateY(-100%) 与 transition 尚未定义，
            // 面板会直接跳到终态（无滑入动画）
            this._bb_css_ready = new Promise(resolve => {
                link.addEventListener('load', () => resolve(), { once: true });
                link.addEventListener('error', () => resolve(), { once: true });
            });
            document.head.appendChild(link);
        } else {
            this._bb_css_ready = Promise.resolve();
        }

        // 创建面板和工具栏 DOM
        this._create_panel();
        this._create_toolbar();

        const panel = this._el.panel;
        if (!panel) return;

        // 板面几何唯一写入者（视口尺寸 → screen/canvas/缓存失效）
        this._apply_viewport_geometry(window.innerWidth, window.innerHeight);

        const canvas_wrap = this._el.canvasWrap;

        // 创建分块包装器（CSS transform 目标）
        this.bb_wrapper = document.createElement('div');
        this.bb_wrapper.className = 'bb-canvas-wrapper';
        this.bb_wrapper.style.width = this.bb_state.canvas_w + 'px';
        this.bb_wrapper.style.height = this.bb_state.canvas_h + 'px';
        canvas_wrap.appendChild(this.bb_wrapper);

        // tile_renderer / 覆盖层 / DrawingEngine 子模块
        // 延迟到首次 open() 中初始化，减少应用启动时不必要的 canvas 创建
        this.tile_renderer = null;

        // 初始位置：板面居中（板面为视口 2 倍大，居中即显示板面中央区域）
        const s = this.bb_state;
        s.canvas_x = (this.screen_w - s.canvas_w * s.scale) / 2;
        s.canvas_y = (this.screen_h - s.canvas_h * s.scale) / 2;
        this._update_move_bound();
        this._update_canvas_position();
        this._sync_bb_transform();

        // 初始化 DrawingEngine（仅构造函数，子模块延迟初始化）
        this.drawing_engine = new DrawingEngine({
            get_rect: () => this.bb_wrapper?.getBoundingClientRect() || null,
            get_scale: () => this.bb_state.scale,
            get_origin: () => ({ x: this.bb_state.canvas_x, y: this.bb_state.canvas_y }),
            set_origin: (x, y) => {
                this.bb_state.canvas_x = x;
                this.bb_state.canvas_y = y;
                this._update_canvas_position();
                this._sync_bb_transform();
            },
            get_stroke_history: () => this.page_manager.get_current_page()?.stroke_history || null,
            get_eraser_hint_rect: () => this.bb_wrapper?.parentElement?.getBoundingClientRect() || null,
            render_all_strokes: (bounds) => this._render_all_strokes(bounds),
            on_stroke_finalized: (stroke, bounds) => {
                if (this.tile_renderer) {
                    const page = this.page_manager.get_current_page();
                    if (page) {
                        this.tile_renderer._strokeHistoryRef = page.stroke_history;
                        this.tile_renderer.add_stroke?.(stroke);
                    }
                }
                // 笔画已提交到**旧**文档的历史：此刻才安全切换到等待中的新文档。
                // 若在笔画进行中切换，未提交的 strokeHistoryRef 会落进新板。
                if (this._bb_pending_md5 !== undefined) {
                    const target = this._bb_pending_md5;
                    this._bb_pending_md5 = undefined;
                    this._bb_switch_md5(target);
                }
            }
        });

        this.page_manager.init();

        // 隐藏 #blackboardCanvas（使用 tile_renderer + overlay canvas 代替）
        if (this._el.canvas) {
            this._el.canvas.style.display = 'none';
        }

        // 缓存标题栏和阅读器工具栏 DOM 引用，黑板打开时隐藏/恢复
        this._cached_titlebar = document.querySelector('.titlebar');
        this._cached_titlebar_display = null;
        this._cached_dr_toolbar = document.getElementById('drToolbar');
        this._cached_dr_toolbar_display = null;

        // 面板几何变化响应：观测黑板面板本身（窗口拖拽/最大化/贴靠等所有几何
        // 来源统一覆盖）。rect 缓存立即失效，避免下一次 _handle_wheel 读到过期
        // rect；重量级 resize() 对齐防抖到尺寸稳定后执行。
        // 板关闭期间发生的窗口 resize 无人处理（重量通道有 is_open 门控），
        // 由 open() 的尺寸自检走 resize() 完整对齐补上
        this._setup_panel_resize_observer();

        this._setup_events();
        this._setup_keyboard_events();
        this.setup_toolbar_events();
        this._sync_page_buttons();
        this._update_page_indicator();
    }

    /**
     * 延迟创建画布层（首次 open 时调用一次）：tile_renderer、overlay、
     * DrawingEngine 子模块、分辨率上下文注册。
     * 关键点：瓦片网格按「当前缩放」建 —— 初建即拿到正确的目标 DPR，
     * 不依赖后续 transform 事件自愈（旧实现硬编码初始缩放 1，若板在
     * 非 1 缩放下首次建层，首屏全部按错误 DPR 光栅化）。
     */
    _ensure_canvas_layers() {
        if (this.tile_renderer) return; // 已初始化

        const canvas_wrap = this._el.canvasWrap;
        const s = this.bb_state;
        const scale = s.scale || 1;

        // 分块渲染器（多页架构：strokeHistoryRef 随页切换在
        // _activate_page_strokes 中绑定，此处先绑当前页）
        this.tile_renderer = new window.TileRenderer({
            strokeHistoryRef: this.page_manager.get_current_page()?.stroke_history || null,
            getVisibleRect: () => this._fetch_visible_rect(),
            canvasW: s.canvas_w,
            canvasH: s.canvas_h,
            skipBaseCache: true
        });
        this.tile_renderer.init_tiles(this.bb_wrapper, scale);

        // 覆盖层（实时预览，独立于分块包装器之外）。
        // 创建后立即交给 OverlayManager 托管：CSS/像素尺寸与 DPR 都在 attach 内
        // 一次落地（外层再写一遍只会白清空一次画布），此后黑板不再持有该画布引用。
        const overlay_canvas = document.createElement('canvas');
        overlay_canvas.className = 'blackboard-overlay';
        canvas_wrap.appendChild(overlay_canvas);

        // batch_draw 使用覆盖层（attach 同时登记展示尺寸，供动态 DPR 调整使用）
        this.drawing_engine.init_batch_draw(overlay_canvas, this.screen_w, this.screen_h);
        this.drawing_engine.batch_draw._tileRenderer = this.tile_renderer;
        // 预览层变换以「内容原点的实时屏幕位置」为锚（bb_wrapper 的 rect），
        // 自动包含工具栏高度、容器 padding、平移与缩放。统一走 set_rect_anchor：
        // 任何基于状态值的推算都会因基础偏移/状态滞后产生笔迹偏移（曾偏移 ~112px）。
        this.drawing_engine.batch_draw.overlay.set_rect_anchor({
            get_rect: () => this.bb_wrapper?.getBoundingClientRect() || null,
            get_scale: () => this.bb_state.scale || 1,
            fallback_origin: () => ({ x: this.bb_state.canvas_x || 0, y: this.bb_state.canvas_y || 0 })
        });

        // 注册到统一分辨率控制器：DPR 设置变更时自动刷新瓦片层与覆盖层
        if (window.ResolutionController && !this._res_ctx) {
            this._res_ctx = {
                id: 'blackboard',
                get_scale: () => this.bb_state.scale || 1,
                on_dpr_change: (scale) => {
                    this.tile_renderer?.update_visible_tile_dpr(scale, true, true);
                    this.drawing_engine?.batch_draw?.overlay?.sync_dpr_now(scale);
                }
            };
            window.ResolutionController.register_context(this._res_ctx);
        }

        // 橡皮擦提示
        this.drawing_engine.init_eraser_hint(canvas_wrap);

        // 建层完成后立即按当前缩放收敛一次瓦片 DPR 与覆盖层变换：
        // 旧实现在此之前调用的 _sync_bb_transform（tile_renderer 尚为 null）
        // 不会触达任何一层，首次变换事件到来前瓦片停留在初建 DPR。
        this.tile_renderer.update_visible_tile_dpr(scale, true, true);

        // 历史管理器由 open() 中 push_history_isolate 负责初始化，此处不重复调用
    }

    _setup_keyboard_events() {
        // 监听挂在 document 上，面板销毁不会带走它：重复 init 前先摘旧的，
        // 否则每 init 一次就多一个永生的闭包（destroy 里也按这个引用摘除）。
        if (this._on_keydown) document.removeEventListener('keydown', this._on_keydown);
        this._on_keydown = (e) => {
            if (!this.is_open) return;
            // 正在关闭（面板动画中）时不再响应，避免与收尾竞争
            if (this._closing) return;

            if (e.key === 'Escape') {
                e.preventDefault();
                this.close();
                return;
            }

            // Ctrl+Z 撤销 / Ctrl+Y 或 Ctrl+Shift+Z 重做
            if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
                e.preventDefault();
                if (e.shiftKey) {
                    this.handle_redo();
                } else {
                    this.handle_undo();
                }
                return;
            }
            if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
                e.preventDefault();
                this.handle_redo();
                return;
            }

            if (e.key === 'ArrowUp' || e.key === 'PageUp') {
                e.preventDefault();
                this.handle_page_nav_prev();
                return;
            }
            if (e.key === 'ArrowDown' || e.key === 'PageDown') {
                e.preventDefault();
                this.handle_page_nav_next();
                return;
            }
        };
        document.addEventListener('keydown', this._on_keydown);
    }

    /** 同步捏合起手延迟：非平移模式下需要手掌搭扶容错（与阅读器规则一致）。 */
    _sync_pinch_start_delay() {
        if (!this._pinch_source) return;
        const mode = this.drawing_engine.draw_mode;
        // 0 表示第二指一落就进入捏合；200ms 让"手掌先搭上、手指再落笔"不被当成捏合
        this._pinch_source.startDelayMs = mode !== 'move' ? 200 : 0;
        // 批注模式：两指间距变化不足 40px 前只平移不缩放；移动模式保持即时缩放
        this._pinch_source.scaleArmDistance = mode !== 'move' ? PINCH_ANNOTATE_SCALE_ARM_PX : 0;
    }

    _update_button_status() {
        const can_undo = history_validate_undo();
        // 黑板自己的撤销按钮
        if (this._el.btnUndo) this._el.btnUndo.disabled = !can_undo;
        // 主工具栏撤销按钮（黑板开着时被隐藏，但保留状态同步）
        const dom = window.dom;
        if (dom.btnUndo) dom.btnUndo.disabled = !can_undo;
    }

    /** 同步黑板模式按钮激活态（复用主题 .active 类） */
    _update_mode_buttons(mode) {
        const btns = this._el.toolbar?.querySelectorAll('.function-btn') || [];
        for (const btn of btns) {
            btn.classList.toggle('active', btn.dataset.bbMode === mode);
        }
    }

    /** 根据主题配置控制工具栏文字显隐 */
    _apply_text_visibility() {
        const show = window.ThemeManager?.theme_fetch_toolbar_text?.() ?? true;
        const tb = this._el.toolbar;
        if (!tb) return;
        tb.querySelectorAll('.toolbar-btn span').forEach(span => {
            span.style.display = show ? '' : 'none';
        });
        tb.classList.toggle('hide-text', !show);
    }

    // ===== 小黑板按文档（PDF 标签）隔离：快照/恢复/切换 =====
    _bb_current_pdf_md5() {
        return window.documentReaderManager?._active_folder?.fileMd5 || null;
    }

    _bb_snapshot_state() {
        // 快照前先把当前页最新的 undo/redo 从活跃历史栈落到 page 对象：
        // 关闭流程里本函数先于「保存当前页历史」执行（见 _do_close），不在此同步
        // 就会把上一次翻页/关闭时的旧历史存进快照。
        // 门控用历史隔离标志而不是 is_open：close() 在调用 _do_close() 之前就把
        // is_open 置 false 了，用 is_open 会让关闭路径的同步整个失效；而
        // __HISTORY_ISOLATED 直到 pop_history_isolate() 才复位，此时仍为 true。
        // 板未打开时它为假，也不会把全局历史写进文档板。
        if (window.__HISTORY_ISOLATED) {
            const cur = this.page_manager.get_current_page();
            if (cur) {
                cur.undo_list = [...history_state.undo_list];
                cur.redo_list = [...history_state.redo_list];
            }
        }
        return {
            pageCount: this.page_manager.get_page_count(),
            // 引用共享：stroke_history 为 append-only 不可变数组，切换时直接共享引用，
            // 不再深拷贝每个笔画（多页多笔时深拷贝是切换卡顿 + 内存膨胀主因）
            histories: this.page_manager.pages_list.map(p => p.stroke_history || []),
            // 撤销/重做栈与笔画同源，必须一起按文档快照/恢复，否则切回来后 Ctrl+Z
            // 执行的是别的文档的命令（命令对象自带 strokeHistoryRef，引用共享即可）
            undos: this.page_manager.pages_list.map(p => p.undo_list || []),
            redos: this.page_manager.pages_list.map(p => p.redo_list || []),
            bb_state: {
                canvas_x: this.bb_state.canvas_x,
                canvas_y: this.bb_state.canvas_y,
                scale: this.bb_state.scale,
                last_transform: { ...this.bb_state.last_transform }
            },
            // 偏移的坐标基准：窗口尺寸在快照后变化时按视口中心内容点重映射
            screenW: this.screen_w,
            screenH: this.screen_h,
            current_index: this.page_manager.current_index
        };
    }

    /** 按文档快照 LRU 淘汰：Map 保序，超上限时丢弃最旧（插入最早）的文档板 */
    _bb_evict_lru() {
        const cap = this._per_doc_bb_cap || 8;
        while (this._per_doc_bb.size > cap) {
            const oldest = this._per_doc_bb.keys().next().value;
            this._per_doc_bb.delete(oldest);
        }
    }

    _bb_restore_state(snap) {
        if (!snap) return;
        const target = snap.pageCount || 1;
        while (this.page_manager.get_page_count() < target) this.page_manager.add_page();
        while (this.page_manager.get_page_count() > target) this.page_manager.delete_page(this.page_manager.get_page_count() - 1);
        for (let i = 0; i < target; i++) {
            const pd = this.page_manager.pages_list[i];
            if (pd) {
                pd.stroke_history = snap.histories[i] ? snap.histories[i] : [];
                pd.undo_list = snap.undos?.[i] ? [...snap.undos[i]] : [];
                pd.redo_list = snap.redos?.[i] ? [...snap.redos[i]] : [];
            }
        }
        this.bb_state.canvas_x = snap.bb_state.canvas_x;
        this.bb_state.canvas_y = snap.bb_state.canvas_y;
        this.bb_state.scale = snap.bb_state.scale;
        this.bb_state.last_transform = { ...snap.bb_state.last_transform };
        // 窗口尺寸与快照基准不一致：绝对偏移是旧几何下的值，直接恢复会错位，
        // 按视口中心内容点重映射到当前几何（与 resize() 同一映射规则）
        if (snap.screenW && (snap.screenW !== this.screen_w || snap.screenH !== this.screen_h)) {
            const scale = snap.bb_state.scale || 1;
            const center_cx = (snap.screenW / 2 - snap.bb_state.canvas_x) / scale;
            const center_cy = (snap.screenH / 2 - snap.bb_state.canvas_y) / scale;
            this.bb_state.canvas_x = this.screen_w / 2 - center_cx * scale;
            this.bb_state.canvas_y = this.screen_h / 2 - center_cy * scale;
        }
        this.page_manager.current_index = Math.max(0, Math.min(snap.current_index || 0, target - 1));
    }

    _bb_clear_all() {
        for (const p of this.page_manager.pages_list) {
            p.stroke_history = [];
            p.undo_list = [];
            p.redo_list = [];
        }
        this.bb_state.canvas_x = 0;
        this.bb_state.canvas_y = 0;
        this.bb_state.scale = 1;
        this.bb_state.last_transform = { x: null, y: null, scale: null };
    }

    /** 切换当前板到指定 md5（先快照旧 md5，再恢复/清空新 md5） */
    _bb_switch_md5(md5) {
        if (this._bb_current_md5 && this._bb_current_md5 !== md5) {
            // Map.set 对已存在的键不改变插入顺序。先删再插才刷新新近度，
            // 否则反复回看的文档反而是最早被 _bb_evict_lru 淘汰的那一个。
            this._per_doc_bb.delete(this._bb_current_md5);
            this._per_doc_bb.set(this._bb_current_md5, this._bb_snapshot_state());
            this._bb_evict_lru();
        }
        if (md5 && this._per_doc_bb.has(md5)) {
            this._bb_restore_state(this._per_doc_bb.get(md5));
        } else if (md5) {
            this._bb_clear_all();
        }
        this._bb_current_md5 = md5;
        // 板已打开时，切换后重绘当前页以反映新内容
        if (this.is_open) {
            this._load_page_strokes(this.page_manager.current_index).catch(() => {});
        }
    }

    /** 由 PDF 标签切换钩子调用：板打开则即时切换，关闭则仅记录目标 md5 */
    _bb_set_active_md5(md5) {
        if (!this._bb_per_doc()) return;
        if (!this.is_open) {
            this._bb_pending_md5 = undefined;
            this._bb_current_md5 = md5;
        } else if (this.drawing_engine?.is_drawing) {
            // 笔画还没提交：等 on_stroke_finalized 落定到旧板后再切，
            // 否则新笔的 strokeHistoryRef 指向旧页、undo 栈却被换成新页的。
            this._bb_pending_md5 = md5;
        } else {
            this._bb_pending_md5 = undefined;
            this._bb_switch_md5(md5);
        }
    }

    /**
     * 打开黑板。重写后的加载时序（各阶段职责单一、顺序固定）：
     *   0 串行化：等上一次 close 收尾，防历史隔离快照被覆盖
     *   1 切板：按文档恢复板状态 + 主画布收尾 + 历史隔离
     *   2 滑入：CSS 就绪 → 提交初始态 → .active → 让出一帧
     *   3 几何对齐：视口尺寸自检 + 板面居中（先于一切画布层工作）
     *   4 画布层：瓦片网格（按当前缩放）+ 覆盖层 + DPR 收敛
     *   5 并发收尾：笔画加载与面板过渡并行，绘制解禁前两者都就绪
     */
    async open() {
        // ---- 阶段 0：正在关闭（面板滑出动画 + 提交未完成笔画）时等它收尾。
        // 不等的话 open() 会在 close() 的 await 处插进去 push_history_isolate，
        // 覆盖掉 close() 待恢复的全局历史快照。
        if (this._closing && this._close_promise) {
            try { await this._close_promise; } catch (_) { /* close 内部已兜底 */ }
        }
        if (this.is_open) return;
        // destroy() 之后面板/画布层已不存在：再 open 只会在 null 上写样式
        if (!this._el?.panel || !this.bb_wrapper) return;

        // ---- 阶段 1：按文档隔离切板 + 主画布收尾 + 历史隔离
        if (this._bb_per_doc()) {
            this._bb_switch_md5(this._bb_current_pdf_md5());
        }

        if (window.main_submit_stroke) {
            await window.main_submit_stroke();
        }
        if (window.batchDrawManager) {
            window.batchDrawManager.batch_draw_delete_all();
        }
        this.drawing_engine.set_draw_mode('move');
        this._sync_pinch_start_delay();
        this._update_mode_buttons('move');

        // 使用 DrawingEngine 隔离历史
        this.drawing_engine.push_history_isolate(() => {
            this._update_button_status();
        });

        // 面板弹出过渡期间禁止绘制（修复 getBoundingClientRect 过渡中偏移 bug）
        this.drawing_engine.set_painting_allowed(false);

        this.is_open = true;

        // ---- 阶段 2：滑入。首次打开时 blackboard.css 可能仍在加载：滑入动画的
        // 初始态与 transition 都由它定义，就绪前添加 .active 会直接跳到终态。
        if (this._bb_css_ready) {
            await this._bb_css_ready;
        }

        const panel = this._el.panel;
        // 强制回流，提交面板的初始 translateY(-100%) 状态，
        // 否则首次打开时 init() 创建面板与 open() 添加 active 在同一任务内，
        // 浏览器从未绘制初始态而直接跳到 translateY(0)，无滑入动画。
        void panel.offsetHeight;
        panel.classList.add('active');

        // 让出一帧：浏览器先绘制面板滑入起点，再对齐几何/建瓦片，
        // 避免 16 瓦片构建阻塞动画首帧（首笔延迟↓）
        await new Promise(r => requestAnimationFrame(r));

        // ---- 阶段 3：几何对齐（面板 fixed inset:0 全屏，几何基准 = 视口尺寸，
        // 与 CSS 加载时序无关）
        this._align_geometry_on_open();

        // ---- 阶段 4：面板已激活、几何对齐后再建瓦片/overlay
        this._ensure_canvas_layers();

        // ---- 阶段 5：并发收尾
        // 监听 CSS transition 实际结束，替代固定 400ms 等待
        const transition_promise = new Promise(resolve => {
            let resolved = false;
            const on_end = (e) => {
                if (e.propertyName === 'transform') {
                    panel.removeEventListener('transitionend', on_end);
                    resolved = true;
                    resolve();
                }
            };
            panel.addEventListener('transitionend', on_end);
            // 安全兜底：防止 transitionend 因故未触发
            setTimeout(() => {
                if (!resolved) {
                    panel.removeEventListener('transitionend', on_end);
                    resolve();
                }
            }, 600);
        });

        this._switch_toolbar(true);
        this._apply_text_visibility();

        this.draw_mode = 'comment';
        this.drawing_engine.set_draw_mode('comment');
        this._sync_pinch_start_delay();
        this._update_mode_buttons('comment');

        // 笔画加载与面板过渡并发：瓦片重绘不依赖面板可见性，
        // 仅需在绘制解禁前完成即可（首笔延迟↓）
        this._last_loaded_index = -1;
        const load_promise = this._load_page_strokes(this.page_manager.current_index);

        // 等待面板过渡完成
        await transition_promise;
        // 面板滑入期间 overlay 的自身 rect 缓存可能停留在中间态，滑入完成后必须
        // 失效，否则后续预览以旧基准折算、相对已提交笔迹整体偏移。
        this.drawing_engine?.batch_draw?.overlay?.invalidate_transform?.();
        // 确保绘制解禁前笔画已就位
        await load_promise;
        this.drawing_engine.set_painting_allowed(true);

        this._update_page_indicator();
        this._update_button_status();
    }

    /**
     * 打开时的几何对齐（阶段 3）：
     *   - 视口尺寸自检：板关闭期间的窗口 resize 无人处理（重量通道有
     *     is_open 门控），在此补一次完整对齐；
     *   - 板面定位：打开时始终居中（内容/页数/缩放按文档记忆，位置不记忆）。
     */
    _align_geometry_on_open() {
        const w = Math.max(1, window.innerWidth);
        const h = Math.max(1, window.innerHeight);
        if (w !== this.screen_w || h !== this.screen_h) {
            this.resize(w, h);
        }

        const s = this.bb_state;
        s.canvas_x = (this.screen_w - s.canvas_w * s.scale) / 2;
        s.canvas_y = (this.screen_h - s.canvas_h * s.scale) / 2;
        this._cached_move_bound_scale = null;
        this._update_move_bound();
        this._update_canvas_position();
        s.last_transform = { x: null, y: null, scale: null };
        this._sync_bb_transform();
    }

    async close() {
        // 关闭中：复用同一次关闭（重复点击/动画期间再点不会重跑一遍，
        // 否则第二次 pop_history_isolate 会在 saved_history_state 已置空后再恢复一次）
        if (this._closing) return this._close_promise;
        if (!this.is_open) return;

        this._closing = true;
        this.is_open = false;

        this._close_promise = this._do_close()
            .finally(() => {
                this._closing = false;
                this._close_promise = null;
            })
            // 调用方（按钮点击 / Esc）都不 await，这里兜底避免未处理的 rejection
            .catch((err) => {
                console.error('[blackboard] 关闭时发生错误:', err);
            });

        return this._close_promise;
    }

    /**
     * close() 的实际工作体。
     *
     * 收尾三件事（恢复全局历史 / 收起面板 / 还原工具栏）放在 finally：
     * 中间任何一步抛错都不能跳过它们 —— 跳过 pop_history_isolate 会让
     * `__HISTORY_ISOLATED` 永久停在 true，且面板再也关不掉。
     */
    async _do_close() {
        try {
            // 小黑板按文档隔离：关闭前把当前板状态快照到当前 md5，
            // 否则同一文档重开板会因 _per_doc_bb 无记录而被误清空
            if (this._bb_per_doc() && this._bb_current_md5) {
                this._per_doc_bb.set(this._bb_current_md5, this._bb_snapshot_state());
                this._bb_evict_lru();
            }

            if (this._animate_timer_id !== null) {
                clearTimeout(this._animate_timer_id);
                this._animate_timer_id = null;
            }
            // 与 _cleanup_touch_gesture 一致的完整定时器/rAF 清理：
            // 面板已收起却还有动量滚动或缩放补绘在跑，会继续写 bb_wrapper 变换
            this._cancel_pending_timers();

            if (this.bb_wrapper) {
                this.bb_wrapper.classList.remove('smooth-transform');
                this.bb_wrapper.style.willChange = '';
            }
            // 清理 gesture 模块 — 仅重置状态，不销毁 InputSource/PinchZoomSourceV2。
            // 两者保持附着但不会收到事件（面板关闭时 transform 移出屏幕）。
            // 防止下次 open() 时手势事件丢失导致无法批注/缩放。
            if (this._input_source) {
                // 重置活跃指针状态（防止残留状态污染下次 open）
                this._input_source._emitAllUp(VirtualDeviceType.LostCapture);
                // 重新 attach 确保状态干净
                this._input_source.detach();
                this._input_source.attach();
            }
            // 重置捏合缩放内部状态：cancelPinch 会补射最后一帧、取消排队的 rAF，
            // 直接写 _isPinching 会留下已排队的 rAF 和未结算的手势。
            if (this._pinch_source) {
                this._pinch_source.cancelPinch();
            }
            // 误触手指集合只在手势内有效：抬起事件可能在关板之后才到，
            // 不清空会带着旧 id 进入下一次打开。
            this._ignoredFingerIds.clear();
            this._multi_touch_active = false;
            this._dragFingerId = null;
            // 拖动/笔画归属状态随关闭收尾：残留的 _move_state 会让下次打开
            // 把新的指针当成「第二指」拒掉。
            if (this.drawing_engine) {
                this.drawing_engine._move_state = null;
                this.drawing_engine._move_pointer_id = null;
            }
            this.bb_state.is_scaling = false;
            this.bb_state.is_dragging = false;

            // 通过 DrawingEngine 提交未完成的笔画
            if (this.drawing_engine.is_drawing || this.drawing_engine.current_stroke) {
                // 提交失败不能让下面的历史保存/隔离恢复被跳过
                try {
                    await this.drawing_engine._submit_stroke();
                } catch (err) {
                    console.error('[blackboard] 关闭时提交笔画失败:', err);
                }
            }
            // 归属状态必须随笔画一起收尾：残留的 _stroke_pointer_id 会让下一次
            // 打开时新的指针被 handle_pointer_down 当成「第二指」拒掉。
            this.drawing_engine.is_drawing = false;
            this.drawing_engine._stroke_pointer_id = null;
            this.drawing_engine._hide_eraser_hint();

            // 关闭前保存当前页的 undo/redo 历史（笔画源数据随 stroke_history 保留，无需 tile 像素快照）
            const cur_page = this.page_manager.get_current_page();
            if (cur_page) {
                cur_page.undo_list = [...history_state.undo_list];
                cur_page.redo_list = [...history_state.redo_list];
            }
        } finally {
            // DrawingEngine 恢复全局历史
            this.drawing_engine.pop_history_isolate();

            this._el.panel.classList.remove('active');

            this._switch_toolbar(false);

            // 关闭后按钮状态已无意义；重开时 open() 会重新调用
            this.bb_state.is_scaling = false;
            this.bb_state.is_dragging = false;
        }
    }

    /** 取消所有待执行的 rAF / 定时器（关闭路径复用） */
    _cancel_pending_timers() {
        if (this._touch_raf_id !== null) {
            cancelAnimationFrame(this._touch_raf_id);
            this._touch_raf_id = null;
        }
        this._touch_pending_data = null;
        if (this._momentum_raf !== null) {
            cancelAnimationFrame(this._momentum_raf);
            this._momentum_raf = null;
        }
        if (this._bb_transform_raf_id !== null) {
            cancelAnimationFrame(this._bb_transform_raf_id);
            this._bb_transform_raf_id = null;
        }
        this._pending_bb_transform = null;
        if (this._zoom_complete_timer_id !== null) {
            clearTimeout(this._zoom_complete_timer_id);
            this._zoom_complete_timer_id = null;
        }
        this._zoom_complete_deadline = 0;
        if (this._animate_timer_id !== null) {
            clearTimeout(this._animate_timer_id);
            this._animate_timer_id = null;
        }
        this._cancel_pending_wheel_zoom();
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
            this._smooth_transform_timeout_id = null;
        }
        if (this._bb_dirty_refresh_timer !== null) {
            clearTimeout(this._bb_dirty_refresh_timer);
            this._bb_dirty_refresh_timer = null;
        }
        if (this._bb_resize_timer !== null) {
            clearTimeout(this._bb_resize_timer);
            this._bb_resize_timer = null;
        }
        if (this._bb_resize_retry_timer !== null) {
            clearTimeout(this._bb_resize_retry_timer);
            this._bb_resize_retry_timer = null;
        }
    }

    _switch_toolbar(bb_active) {
        // 隐藏/恢复标题栏
        if (this._cached_titlebar) {
            if (bb_active) {
                this._cached_titlebar_display = this._cached_titlebar.style.display;
                this._cached_titlebar.style.display = 'none';
            } else {
                if (this._cached_titlebar_display !== undefined) {
                    this._cached_titlebar.style.display = this._cached_titlebar_display || '';
                }
                this._cached_titlebar_display = null;
            }
        }
        // 隐藏/恢复阅读器工具栏（z-index 100 > 黑板面板 z-index 10）
        if (this._cached_dr_toolbar) {
            if (bb_active) {
                this._cached_dr_toolbar_display = this._cached_dr_toolbar.style.display;
                this._cached_dr_toolbar.style.display = 'none';
            } else {
                if (this._cached_dr_toolbar_display !== undefined) {
                    this._cached_dr_toolbar.style.display = this._cached_dr_toolbar_display || '';
                }
                this._cached_dr_toolbar_display = null;
            }
        }
        if (!bb_active) {
            // 不回置阅读器鼠标模式：黑板与阅读器鼠标状态完全独立，
            // 阅读器保持打开黑板之前的模式
            if (window.main_update_tabs) {
                window.main_update_tabs();
            }
        }
    }

    _setup_events() {
        const wrap = this._el.canvasWrap;
        if (!wrap) return;

        const input = new InputSource(wrap);
        this._input_source = input;
        input.attach();

        // ====== 输入事件（绘制、手掌擦除、拖拽平移） ======
        input.on('inputDown', (ev) => {
            if (!this.is_open) return;
            this._cancel_momentum();
            // 滚动缩放排队的 rAF 若在起笔后落地，会把页面在笔画中途缩放/移位
            this._cancel_pending_wheel_zoom();
            this.bb_state.cached_inv_scale = 1 / this._fetch_safe_scale();
            // 平滑缩放过渡中起笔：快进到终态，防止笔画坐标按中间态 rect 折算错位
            this._bb_snap_smooth_transform();

            // 起笔即收纳笔工具面板（与阅读器一致；触屏/手写笔无兼容 mousedown）
            window.main_hide_pen_control_panel?.();

            // 缩放中不处理任何状态切换，直到手势结束重置
            if (this.bb_state.is_zooming) return;

            // 多指：除本次手势内已被忽略的误触手指外，其余在屏手指都要让路
            // （后续手指留给 PinchZoomSourceV2）。
            if (input.activeCount > 1) {
                const others = [];
                for (const e of input.activeEvents) {
                    if (e.id !== ev.id && !this._ignoredFingerIds.has(e.id)) others.push(e);
                }
                // 起笔已超过 100ms：新手指是掌托/误触，本轮手势内忽略它。
                // 本 handler 先于 pinch 注册，标记必须赶在它的 inputDown 之前。
                if (this.drawing_engine?.is_drawing &&
                    performance.now() - this.drawing_engine._stroke_started_at > PINCH_IGNORE_NEW_FINGER_AFTER_MS) {
                    this._ignoredFingerIds.add(ev.id);
                }
                if (others.length > 0) return;
            }

            // 拖拽平移（move 模式）
            if (this.draw_mode === 'move') {
                this.bb_state.is_dragging = true;
                this._dragFingerId = ev.id;
                this._last_tile_dpr_sync = 0;      // 新拖拽首帧必定同步一次瓦片 DPR
                this._multi_touch_active = false;  // 全新单指拖拽：允许惯性
                this.bb_state.start_drag_x = ev.position.x - this.bb_state.canvas_x;
                this.bb_state.start_drag_y = ev.position.y - this.bb_state.canvas_y;
                this._last_canvas_x = this.bb_state.canvas_x;
                this._last_canvas_y = this.bb_state.canvas_y;
                this._gesture_vx = 0;
                this._gesture_vy = 0;
                this._last_move_time = performance.now();
                this._touch_enable_gpu();
                return;
            }

            // PointerEvent / MouseEvent 路径 → 委托 DrawingEngine
            if (window.PointerEvent || ev.originEvent?.type === 'mousedown') {
                this.drawing_engine.handle_pointer_down(ev.originEvent);
                return;
            }

            // TouchEvent 路径（非 PointerEvent）：单指绘制
            if (!window.PointerEvent && ev.originEvent?.touches?.length === 1) {
                this.drawing_engine.draw_canvas_rect = this._get_canvas_rect();
                if (!this.drawing_engine.draw_canvas_rect) return;
                this.drawing_engine.is_drawing = true;
                this.drawing_engine._stroke_pointer_id = ev.id;
                this.drawing_engine._stroke_started_at = performance.now();
                const inv = this.bb_state.cached_inv_scale;
                const touch = ev.originEvent.touches[0];
                this.drawing_engine.last_x = (touch.clientX - this.drawing_engine.draw_canvas_rect.left) * inv;
                this.drawing_engine.last_y = (touch.clientY - this.drawing_engine.draw_canvas_rect.top) * inv;
                this.drawing_engine._start_stroke(this.draw_mode === 'comment' ? 'draw' : 'erase');
            }
        });

        input.on('inputMove', (ev) => {
            if (!this.is_open) return;

            const s = this.bb_state;

            // 拖拽平移
            if (s.is_dragging) {
                // 只认起手的那根手指：第二指（掌托/误触）的 move 不能把画布拽走
                if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;
                s.canvas_x = ev.position.x - s.start_drag_x;
                s.canvas_y = ev.position.y - s.start_drag_y;
                this._update_canvas_position();
                this._update_bb_gesture_velocity();
                // 脏检查 + rAF 节流：s.last_transform 记录 DOM 当前的实际变换，
                // 与 s.canvas_x/y（手势目标）比较，只在两者不一致时才排队写 DOM。
                if (s.last_transform.x !== s.canvas_x ||
                    s.last_transform.y !== s.canvas_y ||
                    s.last_transform.scale !== s.scale) {
                    this._sync_bb_transform_schedule(s.canvas_x, s.canvas_y, s.scale);
                }
                return;
            }

            // PointerEvent / MouseEvent 路径（橡皮提示由 handle_pointer_move 统一更新，
            // 此处不再先写一次，否则同一 move 事件做两倍工作）
            if (window.PointerEvent || ev.originEvent?.type === 'mousemove') {
                this.drawing_engine.handle_pointer_move(ev.originEvent);
                return;
            }

            // TouchEvent 路径（降级路径没有 handle_pointer_move，提示在这里更新）
            if (!window.PointerEvent && ev.originEvent?.touches?.length === 1 && this.drawing_engine.is_drawing) {
                if (this.draw_mode === 'eraser') {
                    this.drawing_engine._update_eraser_hint_position(ev.position.x, ev.position.y);
                }
                this.drawing_engine._handle_single_touch_draw(ev.originEvent.touches[0]);
            }
        });

        input.on('inputUp', async (ev) => {
            if (!this.is_open) return;

            // 该误触手指离场：后续手势不再需要忽略它
            this._ignoredFingerIds.delete(ev.id);

            const s = this.bb_state;

            // 拖拽结束
            if (s.is_dragging) {
                // 只认起手的那根手指：第二指抬起不能结束拖拽
                if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;
                s.is_dragging = false;
                this._dragFingerId = null;
                // 立即 flush 最终位置（取消 rAF 节流）
                this._flush_bb_transform(s.canvas_x, s.canvas_y, s.scale);
                this._touch_schedule_disable_gpu();
                if (this.draw_mode === 'move' && (Math.abs(this._gesture_vx) > 2 || Math.abs(this._gesture_vy) > 2)) {
                    this._update_move_bound();
                    this._update_canvas_position();
                    this._start_momentum();
                }
                return;
            }

            // PointerEvent / MouseEvent 路径
            if (window.PointerEvent || ev.originEvent?.type === 'mouseup') {
                await this.drawing_engine.handle_pointer_up(ev.originEvent);
                return;
            }

            // TouchEvent 路径
            if (!window.PointerEvent) {
                // 只认起笔的那根手指：第二指（掌托/误触）抬起不得收笔
                if (this.drawing_engine._stroke_pointer_id !== null &&
                    ev.id !== this.drawing_engine._stroke_pointer_id) return;
                if (this.drawing_engine.is_drawing || this.drawing_engine.current_stroke) {
                    this.drawing_engine.is_drawing = false;
                    this.drawing_engine._stroke_pointer_id = null;
                    this.drawing_engine.draw_canvas_rect = null;
                    await this.drawing_engine._submit_stroke();
                }
            }
        });

        // ====== 两指捏合缩放（V2 增量式算法，中点锚点） ======
        const pinch = new PinchZoomSourceV2(input);
        this._pinch_source = pinch;
        this._sync_pinch_start_delay();

        // 误触防护（与阅读器同一套口径）：
        // - blockStart：起笔超过 100ms 后落下的手指不启动 pinch；
        // - pointerFilter：被忽略的手指不参与 pinch 配对。
        pinch.blockStart = () => !!this.drawing_engine?.is_drawing &&
            performance.now() - this.drawing_engine._stroke_started_at > PINCH_IGNORE_NEW_FINGER_AFTER_MS;
        pinch.setPointerFilter((id) => !this._ignoredFingerIds.has(id));

        pinch.onPinchStarted = async (ev) => {
            if (!this.is_open) return;
            this._multi_touch_active = true;  // 双指手势：松手不触发惯性
            this._cancel_momentum();
            // 取消任何 pending 的 transform rAF，避免残留覆盖新位置
            if (this._bb_transform_raf_id !== null) {
                cancelAnimationFrame(this._bb_transform_raf_id);
                this._bb_transform_raf_id = null;
            }
            this._pending_bb_transform = null;

            // 清除上一轮缩放残留状态
            this._is_overscrolling = false;

            const s = this.bb_state;
            s.cached_inv_scale = 1 / this._fetch_safe_scale();

            // 取消当前笔画
            if (this.drawing_engine.is_drawing || this.drawing_engine.current_stroke) {
                this.drawing_engine.is_drawing = false;
                this.drawing_engine._stroke_pointer_id = null;
                if (this.drawing_engine.current_stroke) {
                    try {
                        // 必须等提交读取完 _storedWidths 再清空 batch_draw，否则收笔宽度
                        // 轮廓丢失（预览≠成品），未捕获的 rejection 还会变成全局错误。
                        await this.drawing_engine._submit_stroke();
                    } catch (err) {
                        console.error('[blackboard] 捏合起手提交笔画失败:', err);
                    }
                }
                if (this.drawing_engine.batch_draw) {
                    this.drawing_engine.batch_draw.batch_draw_delete_all();
                }
            }

            s.is_dragging = false;
            s.is_scaling = true;
            s.start_scale = s.scale;

            // 缩放边界阻尼器：消除贴墙时的触控噪声"呼吸"抖动
            this._bb_zoom_damper ??= new ZoomWallDamper();
            this._bb_zoom_damper.reset(
                s.scale,
                window.DRAW_CONFIG?.minScale || 0.5,
                window.DRAW_CONFIG ? window.DRAW_CONFIG.maxScaleImage : 3
            );

            if (ev.finger0) {
                s.start_finger0_cx = (ev.finger0.x - s.canvas_x) / s.scale;
                s.start_finger0_cy = (ev.finger0.y - s.canvas_y) / s.scale;
            }
            // V2 中点锚点
            s.start_mid_cx = (ev.centerX - s.canvas_x) / s.scale;
            s.start_mid_cy = (ev.centerY - s.canvas_y) / s.scale;
            s.start_canvas_x = s.canvas_x;
            s.start_canvas_y = s.canvas_y;
            this._last_canvas_x = s.canvas_x;
            this._last_canvas_y = s.canvas_y;
            this._gesture_vx = 0;
            this._gesture_vy = 0;
            this._last_move_time = performance.now();
            this._touch_enable_gpu();
        };

        pinch.onPinchDelta = (ev) => {
            if (!this.is_open) return;
            const s = this.bb_state;
            if (!s.is_scaling) return;

            // V2: 增量式缩放 + 中点锚点 + 边界阻尼（贴墙吸收噪声，累计越界 2% 才脱离）
            s.scale = this._bb_zoom_damper.update(ev.scale);
            s.canvas_x = ev.centerX - s.start_mid_cx * s.scale;
            s.canvas_y = ev.centerY - s.start_mid_cy * s.scale;

            this._update_move_bound();
            this._update_canvas_position();

            // 弹性 overscroll（仅显示层）
            const mb = s.move_bound;
            this._is_overscrolling = false;
            let display_x = s.canvas_x;
            let display_y = s.canvas_y;

            if (s.canvas_x < mb.min_x) {
                const excess = s.canvas_x - mb.min_x;
                this._is_overscrolling = true;
                display_x = mb.min_x + excess * 0.3;
                this._overscroll_display_x = display_x;
                this._overscroll_display_y = display_y;
            } else if (s.canvas_x > mb.max_x) {
                const excess = s.canvas_x - mb.max_x;
                this._is_overscrolling = true;
                display_x = mb.max_x + excess * 0.3;
                this._overscroll_display_x = display_x;
                this._overscroll_display_y = display_y;
            }

            if (s.canvas_y < mb.min_y) {
                const excess = s.canvas_y - mb.min_y;
                this._is_overscrolling = true;
                display_y = mb.min_y + excess * 0.3;
                this._overscroll_display_x = display_x;
                this._overscroll_display_y = display_y;
            } else if (s.canvas_y > mb.max_y) {
                const excess = s.canvas_y - mb.max_y;
                this._is_overscrolling = true;
                display_y = mb.max_y + excess * 0.3;
                this._overscroll_display_x = display_x;
                this._overscroll_display_y = display_y;
            }

            this._set_zooming();
            this._update_bb_gesture_velocity();

            // rAF 节流更新 transform
            this._sync_bb_transform_schedule(display_x, display_y, s.scale);
        };

        pinch.onPinchCompleted = () => {
            if (!this.is_open) return;
            const s = this.bb_state;
            s.is_scaling = false;
            // 取消 rAF 节流，避免回调覆盖后续 smooth transition
            if (this._bb_transform_raf_id !== null) {
                cancelAnimationFrame(this._bb_transform_raf_id);
                this._bb_transform_raf_id = null;
            }
            this._pending_bb_transform = null;
            this._cancel_zoom_debounce();

            if (input.activeCount === 1 && this.draw_mode === 'move') {
                const ev = input.activeEvents[0];
                if (ev) {
                    s.is_dragging = true;
                    this._dragFingerId = ev.id;
                    s.start_drag_x = ev.position.x - s.canvas_x;
                    s.start_drag_y = ev.position.y - s.canvas_y;
                }
            } else if (input.activeCount === 0) {
                if (this._is_overscrolling) {
                    this._is_overscrolling = false;
                    const mb = this.bb_state.move_bound;
                    const snap_x = Math.max(mb.min_x, Math.min(mb.max_x, this._overscroll_display_x));
                    const snap_y = Math.max(mb.min_y, Math.min(mb.max_y, this._overscroll_display_y));
                    this._sync_bb_transform_smooth(snap_x, snap_y, this.bb_state.scale, 250);
                } else {
                    this._update_move_bound();
                    this._update_canvas_position();
                    this._sync_bb_transform();
                    if (this.draw_mode === 'move' && (Math.abs(this._gesture_vx) > 2 || Math.abs(this._gesture_vy) > 2)) {
                        this._start_momentum();
                    }
                }
                this._touch_schedule_disable_gpu();
            }
        };

        // ====== 滚轮缩放（独立于 gesture 模块） ======
        wrap.addEventListener('wheel', (e) => this._handle_wheel(e), { passive: false });
    }

    _teardown_gesture() {
        if (this._pinch_source) {
            this._pinch_source.destroy();
            this._pinch_source = null;
        }
        if (this._input_source) {
            this._input_source.detach();
            this._input_source = null;
        }
        this._dragFingerId = null;
        this._ignoredFingerIds.clear();
    }

    /** 窗口 resize 时失效 container rect 缓存 */
    _invalidate_cached_container_rect() {
        this._cached_container_rect = null;
    }

    // ===== 面板几何响应（ResizeObserver，窗口拖拽/最大化/贴靠等统一覆盖） =====

    _setup_panel_resize_observer() {
        this._teardown_panel_resize_observer();
        const panel = this._el?.panel;
        if (!panel) return;
        if (typeof ResizeObserver !== 'undefined') {
            this._panel_resize_observer = new ResizeObserver(() => {
                if (!this.is_open) return;
                // rect 缓存立即失效（_handle_wheel 缩放锚点依赖它，读到过期值
                // 会导致缩放跳变）；observe() 首次回调尺寸未变时到此为止
                this._invalidate_cached_container_rect();
                if (panel.clientWidth === this.screen_w
                    && panel.clientHeight === this.screen_h) return;
                this._on_panel_geometry_changed();
            });
            this._panel_resize_observer.observe(panel);
        } else {
            // 极旧 WebView 回退：window resize 事件近似覆盖
            this._legacy_resize_handler = () => {
                if (!this.is_open) return;
                this._invalidate_cached_container_rect();
                this._on_panel_geometry_changed();
            };
            window.addEventListener('resize', this._legacy_resize_handler, { passive: true });
        }
    }

    _teardown_panel_resize_observer() {
        if (this._panel_resize_observer) {
            try { this._panel_resize_observer.disconnect(); } catch (_) {}
            this._panel_resize_observer = null;
        }
        if (this._legacy_resize_handler) {
            window.removeEventListener('resize', this._legacy_resize_handler);
            this._legacy_resize_handler = null;
        }
        if (this._bb_resize_timer !== null) {
            clearTimeout(this._bb_resize_timer);
            this._bb_resize_timer = null;
        }
        if (this._bb_resize_retry_timer !== null) {
            clearTimeout(this._bb_resize_retry_timer);
            this._bb_resize_retry_timer = null;
        }
    }

    _on_panel_geometry_changed() {
        // 窗口拖动（位置变、尺寸不变）时面板整体位移，但 resize() 的 w/h 判定
        // 会被跳过；此时仍需失效 overlay 自身 rect 缓存，否则预览偏移。
        this.drawing_engine?.batch_draw?.overlay?.invalidate_transform?.();
        // 黑板画布是屏幕 2 倍的居中大画布，拖拽中间态下视觉不受影响（无需
        // 逐帧轻量校正），重量级 resize() 防抖到尺寸稳定后一次执行：
        // tile 网格重建 + overlay 重分配 + 视口中心保持，一次到位
        if (this._bb_resize_timer !== null) clearTimeout(this._bb_resize_timer);
        this._bb_resize_timer = setTimeout(() => {
            this._bb_resize_timer = null;
            this._run_heavy_bb_resize();
        }, 150);
    }

    _run_heavy_bb_resize() {
        if (!this.is_open) return;
        // 最大化/最小化过渡（~300ms 动画）期间尺寸是中间态，跳过并延后重试，
        // 过渡结束后（_windowTransitioning 复位）必定补一次对齐
        if (window.main_is_window_transitioning?.()) {
            if (this._bb_resize_retry_timer !== null) clearTimeout(this._bb_resize_retry_timer);
            this._bb_resize_retry_timer = setTimeout(() => {
                this._bb_resize_retry_timer = null;
                this._run_heavy_bb_resize();
            }, 250);
            return;
        }
        const p = this._el?.panel;
        const w = Math.max(1, p?.clientWidth || window.innerWidth);
        const h = Math.max(1, p?.clientHeight || window.innerHeight);
        if (w !== this.screen_w || h !== this.screen_h) {
            this.resize(w, h);
        }
    }

    _handle_wheel(e) {
        if (!this.is_open) return;
        if (this.drawing_engine?.is_drawing) return;
        if (this.tile_renderer) this.tile_renderer.cancel_idle_shrink();

        // 滚轮（含 Ctrl+滚轮）= 以鼠标位置为锚点缩放
        e.preventDefault();

        // 帧级合并：高分辨率滚轮/触控板一次手势可发上百个事件，逐个跑边界
        // 重算 + DOM 写 + 200ms 过渡重建纯属浪费，同一帧只应用一次最终值。
        this._wheel_pending_delta += e.deltaY > 0 ? -0.1 : 0.1;
        this._wheel_pending_x = e.clientX;
        this._wheel_pending_y = e.clientY;
        if (this._wheel_raf_id !== null) return;
        this._wheel_raf_id = requestAnimationFrame(() => {
            this._wheel_raf_id = null;
            const delta = this._wheel_pending_delta;
            this._wheel_pending_delta = 0;
            // 排队期间可能已经关板/起笔：此时应用缩放会破坏笔画坐标系
            if (!this.is_open || this.drawing_engine?.is_drawing) return;
            this._apply_wheel_zoom(this._wheel_pending_x, this._wheel_pending_y, delta);
        });
    }

    /** 应用合并后的一帧滚轮缩放（调用方已做帧级合并） */
    _apply_wheel_zoom(clientX, clientY, delta) {
        const s = this.bb_state;
        const max_scale = window.DRAW_CONFIG ? window.DRAW_CONFIG.maxScaleImage : 3;
        const min_scale = window.DRAW_CONFIG ? window.DRAW_CONFIG.minScale : 0.5;
        const new_scale = Math.max(min_scale, Math.min(max_scale, s.scale + delta));

        if (new_scale === s.scale) return;

        // 锚点以黑板自身画布面为基准（面板 fixed 全屏，缩放跟随光标）
        if (!this._cached_container_rect) {
            this._cached_container_rect = this._el.canvasWrap.getBoundingClientRect();
        }
        const wrap_rect = this._cached_container_rect;
        const mouse_x = clientX - wrap_rect.left;
        const mouse_y = clientY - wrap_rect.top;

        const old_scale = s.scale;
        const scale_ratio = new_scale / old_scale;
        const target_x = mouse_x - (mouse_x - s.canvas_x) * scale_ratio;
        const target_y = mouse_y - (mouse_y - s.canvas_y) * scale_ratio;

        s.scale = new_scale;
        s.canvas_x = target_x;
        s.canvas_y = target_y;

        this._update_move_bound();
        this._update_canvas_position();
        this._sync_bb_transform_smooth(s.canvas_x, s.canvas_y, s.scale, 200);
    }

    /** 丢弃尚未应用的滚轮缩放（关板 / 起笔时） */
    _cancel_pending_wheel_zoom() {
        if (this._wheel_raf_id !== null) {
            cancelAnimationFrame(this._wheel_raf_id);
            this._wheel_raf_id = null;
        }
        this._wheel_pending_delta = 0;
    }

    setup_toolbar_events() {
        // 关闭
        if (this._el.btnClose) {
            this._el.btnClose.addEventListener('click', () => this.close());
        }

        // 模式按钮 — 仅同步黑板自身状态（draw_mode / 按钮视觉），
        // 不联动阅读器全局鼠标模式（window.main_update_mode）
        const handle_mode_click = (btn) => {
            const mode = btn.dataset.bbMode;
            if (this.draw_mode === mode) {
                // 已激活的按钮再次点击 → 唤出笔控制面板（move 无面板）
                if (mode === 'move') {
                    this.drawing_engine.set_draw_mode('move');
                    this._sync_pinch_start_delay();
                    this._update_mode_buttons('move');
                    return;
                }
                window.main_show_pen_control_panel?.(btn, mode);
            } else {
                this.draw_mode = mode;
                this.drawing_engine.set_draw_mode(mode);
                this._sync_pinch_start_delay();
                this._update_mode_buttons(mode);
            }
        };
        const mode_btns = this._el.toolbar?.querySelectorAll('.function-btn') || [];
        for (const btn of mode_btns) {
            btn.addEventListener('click', () => handle_mode_click(btn));
        }

        // 撤销
        if (this._el.btnUndo) {
            this._el.btnUndo.addEventListener('click', () => this.handle_undo());
        }
        
        // 翻页
        if (this._el.pagePrev) {
            this._el.pagePrev.addEventListener('click', () => this.handle_page_nav_prev());
        }
        if (this._el.pageNext) {
            this._el.pageNext.addEventListener('click', () => this.handle_page_nav_next());
        }
        if (this._el.pageAdd) {
            this._el.pageAdd.addEventListener('click', () => this.handle_page_add());
        }
    }

    _get_canvas_rect() {
        return this.bb_wrapper ? this.bb_wrapper.getBoundingClientRect() : null;
    }

    /** 清理触摸手势的 rAF 节流和 GPU 合成层 */
    _cleanup_touch_gesture() {
        if (this._touch_raf_id !== null) {
            cancelAnimationFrame(this._touch_raf_id);
            this._touch_raf_id = null;
        }
        this._touch_pending_data = null;
        // 标记缩放结束，让后续 _sync_bb_transform 可以更新 tile
        // 注意：不取消 debounce 定时器，由定时器完成最终 tile 刷新
        this.bb_state.is_zooming = false;
        this._touch_schedule_disable_gpu();
    }

    // ====== 渲染 — 使用主渲染管线 ======
    //
    // 坐标约定：笔画 points/bounds 全部是「板面内容坐标」，瓦片重建
    // （rebuild_tile）按各块自己的 dpr 做变换，渲染函数
    // （main_render_strokes_to_context）不读取任何全局缩放 —— 因此这里
    // **不需要也不允许**临时改写 window.state.scale（旧实现的交换 hack
    // 会泄漏进 idle 分片回调，是潜在的全局渲染污染源）。

    /** 笔画提交 / 撤销 / 重做 / 清空后的重绘入口（DrawingEngine 回调） */
    async _render_all_strokes(bounds) {
        const page = this.page_manager.get_current_page();
        const tr = this.tile_renderer;
        if (!page || !tr) return;

        tr._strokeHistoryRef = page.stroke_history;
        tr.mark_strokes_changed();

        if (bounds && isFinite(bounds.minX) && isFinite(bounds.minY) &&
                      isFinite(bounds.maxX) && isFinite(bounds.maxY)) {
            const infos = tr.infos_for_segment(
                bounds.minX, bounds.minY,
                bounds.maxX, bounds.maxY
            );
            for (const info of infos) {
                tr.dirty.add(info.key);
            }
        } else {
            tr.mark_all();
        }

        // 仅重建可视区瓦片，其余 dirty 块由 idle 兜底补建（避免全量重绘 16 块）
        const keys = tr.get_visible_keys();
        tr.rebuild_visible(keys);
        tr._drain_dirty_tiles(keys);
    }

    /**
     * 把 tile_renderer 切换到目标页并重建内容。
     * 加载 / 翻页 / 按文档切板的唯一渲染入口。
     *
     * 顺序敏感：先 force 对齐可见瓦片 DPR（越过交互冻结），再 mark_all +
     * 重建 —— 旧实现既不对齐 DPR 也不复位变换，靠 settle 定时器事后自愈，
     * 期间可视内容停留在旧分辨率 / 旧页内容上。
     *
     * @param {object} page 目标页
     * @param {number} token 加载令牌（_load_page_strokes 传入，被更新的加载取代时提前退出）
     */
    async _activate_page_strokes(page, token) {
        const tr = this.tile_renderer;
        if (!tr || !page) return;
        if (token !== undefined && token !== this._page_load_token) return;

        tr._strokeHistoryRef = page.stroke_history;
        tr.mark_strokes_changed();
        tr.update_visible_tile_dpr(this.bb_state.scale || 1, true, true);
        tr.mark_all();

        if (token !== undefined && token !== this._page_load_token) return;

        // 仅重建与可视区相交的瓦片（首开/翻页不必全量重绘 16 块）；
        // 其余块保持 dirty，由 tile_renderer 的 idle 兜底（_drain_dirty_tiles）分片补建
        const keys = tr.get_visible_keys();
        tr.rebuild_visible(keys);
        tr._drain_dirty_tiles(keys);
    }

    /**
     * 加载指定页：交接 undo/redo 历史 → 激活该页笔画。
     * async 入口配 _page_load_token 令牌：快速连续翻页 / 翻页与切文档并发时，
     * 被取代的加载在检查点提前退出，避免旧页的历史/内容晚到覆盖新页。
     */
    async _load_page_strokes(index) {
        const token = ++this._page_load_token;

        // 保存当前页的 undo/redo 历史（笔画源数据在 stroke_history，无需 tile 像素快照）
        if (this._last_loaded_index >= 0 && this._last_loaded_index < this.page_manager.pages_list.length) {
            const prev_page = this.page_manager.pages_list[this._last_loaded_index];
            prev_page.undo_list = history_state.undo_list;
            prev_page.redo_list = history_state.redo_list;
        }
        this._last_loaded_index = index;

        const page = this.page_manager.pages_list[index];
        if (!page) return;

        // 恢复目标页的 undo/redo 历史
        history_state.undo_list = page.undo_list || [];
        history_state.redo_list = page.redo_list || [];
        history_reset_executing();

        await this._activate_page_strokes(page, token);
        if (token !== this._page_load_token) return;
        this._update_button_status();
    }

    // ====== 撤销与清空 — 委托 DrawingEngine ======

    async handle_undo() {
        await this.drawing_engine.handle_undo();
        this._update_button_status();
    }

    async handle_redo() {
        await this.drawing_engine.handle_redo();
        this._update_button_status();
    }

    async handle_clear() {
        const page = this.page_manager.get_current_page();
        await this.drawing_engine.handle_clear(page?.stroke_history);
        this._update_button_status();
    }

    // ====== 多页导航 ======

    async handle_page_nav_prev() {
        if (this.drawing_engine.is_drawing) return;
        if (this.drawing_engine.current_stroke) {
            await this.drawing_engine._submit_stroke();
        }
        const moved = this.page_manager.nav_prev();
        if (moved) {
            await this._load_page_strokes(this.page_manager.current_index);
            this._update_page_indicator();
            this._sync_page_buttons();
            this._update_button_status();
        }
    }

    async handle_page_nav_next() {
        if (this.drawing_engine.is_drawing) return;
        if (this.drawing_engine.current_stroke) {
            await this.drawing_engine._submit_stroke();
        }
        const moved = this.page_manager.nav_next();
        if (moved) {
            await this._load_page_strokes(this.page_manager.current_index);
            this._update_page_indicator();
            this._sync_page_buttons();
            this._update_button_status();
        }
    }

    async handle_page_add() {
        if (this.drawing_engine.is_drawing) return;
        if (this.drawing_engine.current_stroke) {
            await this.drawing_engine._submit_stroke();
        }
        this.page_manager.add_page();
        const new_idx = this.page_manager.current_index;
        await this._load_page_strokes(new_idx);
        this._update_page_indicator();
        this._sync_page_buttons();
        this._update_button_status();
    }


    _update_page_indicator() {
        if (this._el.pageIndicator) {
            this._el.pageIndicator.textContent = `${this.page_manager.current_index + 1} / ${this.page_manager.get_page_count()}`;
        }
    }

    _sync_page_buttons() {
        if (this._el.pagePrev) this._el.pagePrev.disabled = this.page_manager.current_index <= 0;
        if (this._el.pageNext) this._el.pageNext.disabled = this.page_manager.current_index >= this.page_manager.get_page_count() - 1;
        if (this._el.pageAdd) this._el.pageAdd.disabled = false;
    }

    /** 视口尺寸 → 板面几何的唯一写入者（screen/canvas 尺寸、包装器盒、缓存失效） */
    _apply_viewport_geometry(w, h) {
        this.screen_w = Math.max(1, w);
        this.screen_h = Math.max(1, h);

        // 黑板画布大小为屏幕两倍
        const s = this.bb_state;
        s.canvas_w = Math.floor(this.screen_w * 2);
        s.canvas_h = Math.floor(this.screen_h * 2);

        // 同步包装器盒尺寸（瓦片网格按新画布尺寸对齐，盒子必须一致）
        if (this.bb_wrapper) {
            this.bb_wrapper.style.width = s.canvas_w + 'px';
            this.bb_wrapper.style.height = s.canvas_h + 'px';
        }

        this._cached_move_bound_scale = null;
        this._cached_visible_rect = null;
        this._cached_visible_rect_scale = null;
        this._cached_visible_rect_x = null;
        this._cached_visible_rect_y = null;
        this._cached_container_rect = null;
    }

    resize(screen_w, screen_h) {
        const s = this.bb_state;
        const old_sw = this.screen_w;
        const old_sh = this.screen_h;
        const old_cx = s.canvas_x;
        const old_cy = s.canvas_y;
        const scale = s.scale || 1;

        // 保持视口中心对应的内容点不变：否则既有批注会因重新居中产生"位移"
        const center_cx = (old_sw / 2 - old_cx) / scale;
        const center_cy = (old_sh / 2 - old_cy) / scale;

        // 几何唯一写入者：screen/canvas 尺寸 + 包装器盒 + 缓存失效
        this._apply_viewport_geometry(screen_w, screen_h);

        s.canvas_x = screen_w / 2 - center_cx * scale;
        s.canvas_y = screen_h / 2 - center_cy * scale;

        // 固定内容尺寸瓦片（512×512）：画布尺寸变化只增删边缘块，
        // 既有瓦片的矩形与内容保持有效、零重光栅化。旧实现 destroy + new +
        // init_tiles 全量重建，是 512 瓦片重构前（主画布 resize 冻结 ~700ms）
        // 的老路径，黑板这里是对应的最后残留。
        if (this.tile_renderer && this.bb_wrapper) {
            this.tile_renderer.set_canvas_size(s.canvas_w, s.canvas_h);
            this.tile_renderer.resize_grid(this.bb_wrapper);
        }

        // 覆盖层在首次 open() 前不存在，首次 open 时才会创建。
        // 尺寸与 DPR 一律交给 OverlayManager.resize：它会按 ResolutionController
        // 重算 DPR、保留旧内容快照，并把展示尺寸记回自身。
        if (this.drawing_engine?.batch_draw?.overlay?.canvas) {
            this.drawing_engine.batch_draw.overlay.resize(screen_w, screen_h);
        }

        this._update_move_bound();
        this._update_canvas_position();
        this._sync_bb_transform();

        if (this.tile_renderer) {
            const page = this.page_manager.get_current_page();
            if (page) this.tile_renderer._strokeHistoryRef = page.stroke_history;

            // 网格增删产生的边缘脏块：可见区同步补齐，其余 idle 分片；
            // 屏幕尺寸变化可能改变目标 DPR，交由渐进队列分帧对齐
            const keys = this.tile_renderer.get_visible_keys();
            this.tile_renderer.rebuild_visible(keys);
            this.tile_renderer._drain_dirty_tiles(keys);
            this.tile_renderer.update_visible_tile_dpr(scale, false, false);
        }
    }

    async destroy() {
        // document 级键盘监听不随面板销毁：显式摘除（否则 destroy 后每按一次键
        // 仍会跑进一个引用着整个黑板闭包的回调）
        if (this._on_keydown) {
            document.removeEventListener('keydown', this._on_keydown);
            this._on_keydown = null;
        }
        // 清理面板几何响应管线（观测器 + 回退监听 + 防抖/重试定时器）
        this._teardown_panel_resize_observer();
        // 取消所有待执行的 rAF / 定时器（动量、缩放补绘、滚轮、平滑过渡…），
        // 否则 destroy 后它们仍会触发并写到已置 null 的画布/包装器上
        this._cancel_pending_timers();
        if (this._bb_dirty_refresh_timer !== null) {
            clearTimeout(this._bb_dirty_refresh_timer);
            this._bb_dirty_refresh_timer = null;
        }
        this._cached_container_rect = null;
        this._cached_titlebar = null;
        this._cached_dr_toolbar = null;

        // 清理手势资源
        this._teardown_gesture();

        if (this.drawing_engine) {
            if (this.drawing_engine.is_drawing || this.drawing_engine.current_stroke) {
                try { await this.drawing_engine._submit_stroke(); } catch (_) {}
            }
            // destroy 不经过 close()：历史隔离快照必须在这里恢复，
            // 否则全局撤销/重做历史被黑板栈永久替换
            try { this.drawing_engine.pop_history_isolate(); } catch (_) {}
            this.drawing_engine.destroy();
        }
        // 注销分辨率上下文，避免控制器继续刷新已销毁的黑板
        if (window.ResolutionController && this._res_ctx) {
            window.ResolutionController.unregister_context(this._res_ctx);
            this._res_ctx = null;
        }
        window.__HISTORY_ISOLATED = false;
        this._last_loaded_index = -1;
        // 按文档快照是 LRU 有界的缓存，但 destroy 之后它不会再被用到：
        // 主动清空，别让 8 份完整笔画历史跟着单例活到进程结束
        this._per_doc_bb.clear();
        this._bb_current_md5 = null;
        this._bb_pending_md5 = undefined;
        this.page_manager.destroy();

        if (this.tile_renderer) {
            this.tile_renderer.destroy();
            this.tile_renderer = null;
        }

        if (this.bb_wrapper && this.bb_wrapper.parentNode) {
            this.bb_wrapper.parentNode.removeChild(this.bb_wrapper);
            this.bb_wrapper = null;
        }

        // 覆盖层画布不必在此摘除：drawing_engine.destroy() 内已交给
        // OverlayManager.destroy() 完成像素释放 + DOM 摘除

        // 清理面板 DOM
        if (this._el.panel && this._el.panel.parentNode) {
            this._el.panel.parentNode.removeChild(this._el.panel);
        }
        this._el = {
            panel: null, canvasWrap: null, canvas: null,
            toolbar: null, btnMove: null, btnComment: null, btnEraser: null,
            btnUndo: null, pagePrev: null, pageNext: null, pageAdd: null,
            pageIndicator: null, btnClose: null
        };

        this.drawing_engine = null;
        this.is_open = false;
    }
}

const blackboardManager = new BlackboardManager();
window.blackboardManager = blackboardManager;
export default blackboardManager;
