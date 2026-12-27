/**
 * scroll-motion-redundancy.mjs
 *
 * 快滑/滚轮路径「每帧重复工作」的执行型探针（不是回归守卫，是测量器）。
 *
 * 每条断言都断言**正确（不重复）的行为**，因此在当前代码上 EXPECTED TO FAIL：
 * 失败行里的 measured 数字就是证据。输出每行一条：
 *   CLAIM <id> <name> | measured=… expected=… | CONFIRMED or NOT-CONFIRMED
 * CONFIRMED = 测到了该重复工作（断言失败）；NOT-CONFIRMED = 没测到（断言通过）。
 *
 * 方法：从真实源码按大括号配平抠出方法体，用 mock 的 this/依赖执行；
 * 只 mock 依赖与计数器，从不复刻被测逻辑。计数优先于计时。
 *
 * 用法：node tests/scroll-motion-redundancy.mjs
 * 退出码：任一断言失败（= 有 CONFIRMED 或执行出错）即非 0。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const read_src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/\r\n/g, '\n');

const MOTION = read_src('src/modules/pdf/reader/motion.js');
const RENDER = read_src('src/modules/pdf/reader/render.js');
const PAGES_RENDER = read_src('src/modules/pdf/reader/pages-render.js');
const PAGES_DOM = read_src('src/modules/pdf/reader/pages-dom.js');
const NAVIGATION = read_src('src/modules/pdf/reader/navigation.js');
const SIDEBAR = read_src('src/modules/pdf/reader/sidebar.js');
const TILE = read_src('src/modules/canvas/tile-renderer.js');
const CONSTANTS = read_src('src/modules/pdf/reader/constants.js');

/* ───────────────────────── 抽取 / 编译工具 ───────────────────────── */

/**
 * 从源码抠出 `    [async ]name(params) { ... }` 的方法体（大括号配平）。
 * 找不到或未配平当场抛错：切片失败必须可见，不能返回空串让断言恒真。
 */
function extract_block(src, re, label) {
    const m = re.exec(src);
    if (!m) throw new Error('not found: ' + label);
    const brace_start = m.index + m[0].length - 1;
    let depth = 0;
    for (let i = brace_start; i < src.length; i++) {
        const c = src[i];
        if (c === '{') depth++;
        else if (c === '}') {
            depth--;
            if (depth === 0) {
                return { match: m, body: src.slice(brace_start + 1, i) };
            }
        }
    }
    throw new Error('unbalanced braces for ' + label);
}

function extract_method(src, name) {
    const { match, body } = extract_block(src,
        new RegExp('(?:^|\\n)    (async )?' + name + '\\s*\\(([^)]*)\\)\\s*\\{'), name);
    return { params: match[2], is_async: !!match[1], body };
}

/** 模块级 `function name(...) { ... }`（二分工具）：真实代码，绝不复刻。 */
function extract_function(src, name) {
    const { match, body } = extract_block(src,
        new RegExp('(?:^|\\n)function ' + name + '\\s*\\(([^)]*)\\)\\s*\\{'), name);
    return { params: match[1], body };
}

function compile_function(src, name) {
    const { params, body } = extract_function(src, name);
    return new Function('return function(' + params + ') {\n' + body + '\n};')();
}

/**
 * 把方法体编译成可 `.call(self)` 的函数。
 * scope 注入方法体引用的模块级常量（切出的代码拿不到模块作用域）。
 */
function compile_method(src, name, scope = {}) {
    const { params, is_async, body } = extract_method(src, name);
    const keys = Object.keys(scope);
    const factory = new Function(...keys,
        'return ' + (is_async ? 'async ' : '') + 'function(' + params + ') {\n' + body + '\n};');
    return factory(...keys.map((k) => scope[k]));
}

/** 安装全局，返回还原函数（原来没有的键要删掉，而不是留 undefined）。 */
function install_globals(values) {
    const saved = new Map();
    for (const [k, v] of Object.entries(values)) {
        saved.set(k, { has: Object.prototype.hasOwnProperty.call(globalThis, k), value: globalThis[k] });
        globalThis[k] = v;
    }
    return () => {
        for (const [k, s] of saved) {
            if (s.has) globalThis[k] = s.value;
            else delete globalThis[k];
        }
    };
}

/** 假定时器：记录创建/清除次数，从不真正触发。 */
function fake_timers() {
    const timers = new Map();
    let seq = 0;
    const stats = { sets: 0, clears: 0 };
    const restore = install_globals({
        setTimeout: (fn) => { const id = ++seq; timers.set(id, fn); stats.sets++; return id; },
        clearTimeout: (id) => { if (timers.delete(id)) stats.clears++; },
    });
    return { timers, stats, restore, armed: () => timers.size };
}

/** 超时竞速：绝不裸 await（不 settle 的 promise 会让 Node 退出 0、断言被静默跳过）。 */
function race_timeout(promise, ms, label) {
    return Promise.race([
        promise,
        new Promise((_, reject) => {
            const t = setTimeout(() => reject(new Error('timeout waiting for ' + label)), ms);
            t.unref?.();
        }),
    ]);
}

/* ───────────────────────── 结果收集 ───────────────────────── */

const results = [];
async function run_claim(id, name, fn) {
    let r;
    try {
        r = await fn();
    } catch (e) {
        r = {
            ok: false, error: true,
            measured: 'not-executed', expected: '-',
            note: (e && e.message) ? e.message : String(e),
        };
    }
    results.push({ id, name, ...r });
    const verdict = r.error ? 'NOT-CONFIRMED (not executed)'
        : (r.ok ? 'NOT-CONFIRMED' : 'CONFIRMED');
    console.log('CLAIM ' + id + ' ' + name + ' | measured=' + r.measured +
        ' expected=' + r.expected + ' | ' + verdict);
    if (r.note) console.log('      note: ' + r.note);
}

/* ══════════════════════════════ M1 ══════════════════════════════
 * 普通滚轮平移的每一帧都走 _dr_apply_scale → 末尾无条件 _check_page_visibility，
 * 而惯性与拖拽走 _dr_motion_scan 的 33ms 限频。
 */
await run_claim('M1', 'wheel-pan-runs-full-visibility-scan-every-frame', () => {
    let NOW = 1000;
    const restore = install_globals({
        performance: { now: () => NOW },
        window: { ResolutionController: { mark_interaction() {} } },
    });
    try {
        const apply_scale = compile_method(MOTION, '_dr_apply_scale');
        const wheel_frame = compile_method(MOTION, '_dr_wheel_frame');
        const motion_scan = compile_method(MOTION, '_dr_motion_scan');
        // P0-3 起 _dr_apply_scale 经 _dr_refresh_tile_dpr 刷瓦片 DPR（原内联块外提）。
        const refresh_tile_dpr = compile_method(MOTION, '_dr_refresh_tile_dpr');
        let scans = 0;
        const self = {
            dr_scale: 1, dr_cached_inv_scale: 1, batch_draw: null,
            _pages_with_tiles: new Set(), page_manager: { pages_list: [] },
            _dr_is_zooming: false, _dr_tile_dpr_scale: 1, active_page_index: -1,
            _dr_resize_in_progress: () => false,
            // 运动进行中（惯性/手势窗口）：本场景就是「motion active」。
            _dr_motion_active: () => true, _dr_mount_block_until: Infinity,
            _wheel_raf_id: null, _dr_wheel_zoom_active: false,
            _dr_wheel_pan_dx: 0, _dr_wheel_pan_dy: 0, _dr_wheel_last_ts: null,
            _dr_wheel_vx: 0, _dr_wheel_vy: 0, _dr_wheel_momentum_timer: null,
            _dr_gesture_vx: 0, _dr_gesture_vy: 0, _dr_last_move_time: null,
            _dr_update_move_bound() {},
            _dr_update_canvas_position() {},
            _dr_sync_transform() {},
            _update_overlay_size() {},
            _check_texture_pressure() {},
            _check_page_visibility() { scans++; },
            // 扫描槽位执行体（按需闸门）：本 CLAIM 只测 33ms 限频，闸门本身在 M11/M12。
            _dr_scan_slot() { scans++; return true; },
            _dr_schedule_disable_smooth_transform() {},
            _dr_mark_render_gesture() {},
        };
        self._dr_apply_scale = (impulse) => apply_scale.call(self, impulse);
        self._dr_wheel_frame = () => wheel_frame.call(self);
        self._dr_motion_scan = () => motion_scan.call(self);
        self._dr_refresh_tile_dpr = () => refresh_tile_dpr.call(self);

        const FRAMES = 20, FRAME_MS = 16.7;
        for (let i = 0; i < FRAMES; i++) {
            NOW += FRAME_MS;
            self._dr_wheel_frame();   // 一帧一个滚轮 rAF 落点
        }
        // 33ms 限频下的上界：ceil(总时长 / 33) + 1
        const expected = Math.ceil(FRAMES * FRAME_MS / 33) + 1;
        return {
            ok: scans <= expected,
            measured: scans + ' visibility scans in ' + FRAMES + ' wheel frames',
            expected: '<= ' + expected + ' (33ms throttle bound)',
        };
    } finally {
        restore();
    }
});

/* ══════════════════════════════ M2 ══════════════════════════════
 * 每个滚轮事件都调 _dr_enable_smooth_transform，它先 clearTimeout；
 * 同一帧末尾 _dr_schedule_disable_smooth_transform 又把截止时间后移并重建。
 * 截止时间只会后移，清掉在途定时器没有任何收益。
 */
await run_claim('M2', 'smooth-transform-timer-rebuilt-per-wheel-event', () => {
    let NOW = 1000;
    const restore_perf = install_globals({ performance: { now: () => NOW } });
    const timers = fake_timers();
    try {
        const enable = compile_method(MOTION, '_dr_enable_smooth_transform');
        const schedule = compile_method(MOTION, '_dr_schedule_disable_smooth_transform');
        const wrapper = { classList: { add() {}, remove() {} } };
        const self = {
            _smooth_transform_timeout_id: null,
            _smooth_transform_deadline: 0,
            _zoom_wrapper: wrapper,
        };
        self._dr_enable_smooth_transform = () => enable.call(self);
        self._dr_schedule_disable_smooth_transform = () => schedule.call(self);

        const EVENTS = 10;
        for (let i = 0; i < EVENTS; i++) {
            NOW += 16.7;
            self._dr_enable_smooth_transform();        // 滚轮事件入口
            self._dr_schedule_disable_smooth_transform(); // 该帧落点
        }
        return {
            ok: timers.stats.clears === 0 && self._smooth_transform_timeout_id !== null,
            measured: timers.stats.sets + ' timer creations, ' + timers.stats.clears +
                ' clearTimeout, ' + timers.armed() + ' armed',
            expected: '1 creation, 0 clearTimeout, 1 armed (deadline only moves forward)',
        };
    } finally {
        timers.restore();
        restore_perf();
    }
});

/* ══════════════════════════════ M3 ══════════════════════════════
 * _schedule_prerender 只挡缩放与连点，不挡连续运动；滑行中每次扫描都重填队列，
 * 而每个 _prerender_page 又会被挂载门控丢掉。
 */
await run_claim('M3', 'prerender-queue-refilled-during-motion', () => {
    const schedule = compile_method(PAGES_RENDER, '_schedule_prerender');
    const window_has = compile_method(PAGES_RENDER, '_prerender_window_has');
    const candidate_ok = compile_method(PAGES_RENDER, '_prerender_candidate_ok');
    const tail_exempt = Number(/MOUNT_TAIL_EXEMPT_PAGES\s*=\s*(\d+)/.exec(CONSTANTS)?.[1] || 4);
    const mount_allowed = compile_method(PAGES_DOM, '_mount_allowed_offscreen',
        { MOUNT_TAIL_EXEMPT_PAGES: tail_exempt });

    // 40 页文档：active=5，滑行进行中（mount 窗口未到期）。
    const pages = Array.from({ length: 40 }, (_, i) => ({
        index: i, is_visible: false, is_virtualized: false,
        pdf_render_promise: null, page_element: {},
    }));
    let queue_starts = 0;
    const self = {
        page_manager: { pages_list: pages },
        active_page_index: 5,
        _dr_is_zooming: false,
        _dr_flipping_rapidly: () => false,
        _dr_motion_active: () => true,      // 惯性滑行
        _dr_mount_block_until: 1e12,        // 连续移动窗口仍在
        _dr_scroll_dir: 0,
        _prerender_urgent_span: 8,
        _prerender_queue: [],
        _is_prerendering: false,
        _prerender_already_adequate: () => false,
        _process_prerender_queue() { queue_starts++; },
    };
    self._prerender_window_has = (arr, idx) => window_has.call(self, arr, idx);
    self._prerender_candidate_ok = (i) => candidate_ok.call(self, i);
    self._mount_allowed_offscreen = (i) => mount_allowed.call(self, i);

    // 一次扫描的预渲染候选窗口（_check_page_visibility 的输出）。
    const scan_window = Array.from({ length: 11 }, (_, i) => i);
    schedule.call(self, scan_window, 5);

    const queued = self._prerender_queue.slice();
    const dropped = queued.filter((i) => !self._mount_allowed_offscreen(i)).length;
    return {
        ok: queued.length === 0,
        measured: queued.length + ' prerender dispatches queued (' + dropped +
            ' dropped by mount/motion gate, ' + queue_starts + ' queue start), pages=[' + queued.join(',') + ']',
        expected: '0 queued while moving',
    };
});

/* ══════════════════════════════ M4 ══════════════════════════════
 * 每可见页每扫描 update_visible_tile_dpr(scale,false,true)：
 * _cancel_dpr_settle 后 _schedule_dpr_update 在 is_interacting 时再 clear+set。
 */
await run_claim('M4', 'tile-dpr-settle-timer-churn', () => {
    const timers = fake_timers();
    const restore_window = install_globals({
        window: {
            ResolutionController: {
                is_interacting: true,
                interaction_remain_ms: () => 500,
            },
        },
    });
    try {
        const cancel = compile_method(TILE, '_cancel_dpr_settle');
        const schedule = compile_method(TILE, '_schedule_dpr_update');
        const update = compile_method(TILE, 'update_visible_tile_dpr');
        const self = {
            _dprSettleTimerId: null,
            _lastScale: 1,
            _lastCheckAt: 0,
            _calc_target_dpr: () => 1,
        };
        self._cancel_dpr_settle = () => cancel.call(self);
        self._schedule_dpr_update = (s, f) => schedule.call(self, s, f);
        self.update_visible_tile_dpr = (s, f, skip) => update.call(self, s, f, skip);

        // _dr_apply_scale 的瓦片循环：3 可见页 × 5 次扫描。
        for (let scan = 0; scan < 5; scan++) {
            for (let p = 0; p < 3; p++) self.update_visible_tile_dpr(1, false, true);
        }
        return {
            ok: timers.stats.sets === 1 && timers.stats.clears === 0,
            measured: timers.stats.sets + ' timer creations, ' + timers.stats.clears +
                ' clearTimeout, ' + timers.armed() + ' armed (3 pages x 5 scans)',
            expected: '1 creation, 0 clearTimeout, 1 armed',
        };
    } finally {
        restore_window();
        timers.restore();
    }
});

/* ══════════════════════════════ M5 ══════════════════════════════
 * 每个手势帧 _dr_mark_render_gesture → _dr_flip_animate_cancel 无条件写
 * transitionDuration=''（值本来就是空）。
 */
await run_claim('M5', 'flip-animate-cancel-writes-style-every-frame', () => {
    const mount_idle = Number(/MOUNT_IDLE_AFTER_MS\s*=\s*(\d+)/.exec(CONSTANTS)?.[1] || 100);
    const mark = compile_method(RENDER, '_dr_mark_render_gesture', { MOUNT_IDLE_AFTER_MS: mount_idle });
    const cancel = compile_method(MOTION, '_dr_flip_animate_cancel');
    let NOW = 1000;
    const perf_restore = install_globals({ performance: { now: () => NOW } });
    const timers = fake_timers();
    try {
        let writes = 0;
        const target = { transitionDuration: '' };
        const style = new Proxy(target, {
            set(t, k, v) {
                if (k === 'transitionDuration') writes++;
                t[k] = v;
                return true;
            },
        });
        const self = {
            _zoom_wrapper: { style },
            _dr_flip_anim_timer: null,
            _render_pause_until: 0,
            _dr_mount_block_until: 0,
            _render_resume_timer: null,
            _render_host: null,
        };
        self._dr_flip_animate_cancel = () => cancel.call(self);
        self._dr_mark_render_gesture = () => mark.call(self);

        for (let i = 0; i < 10; i++) {
            NOW += 16.7;
            self._dr_mark_render_gesture();   // 纯平移帧
        }
        return {
            ok: writes === 0,
            measured: writes + " transitionDuration writes (value was already '')",
            expected: '0 writes when nothing needs clearing',
        };
    } finally {
        timers.restore();
        perf_restore();
    }
});

/* ══════════════════════════════ M6 ══════════════════════════════
 * _dr_start_momentum 把 _dr_momentum_vis_t 置 0，于是拖拽最后一次扫描之后
 * 仅 16.7ms 的第一个惯性 tick 必定再扫一次。
 */
await run_claim('M6', 'first-momentum-tick-always-scans', () => {
    const friction_match = /const DR_MOMENTUM_FRICTION = \{([^}]+)\};/.exec(MOTION);
    if (!friction_match) throw new Error('DR_MOMENTUM_FRICTION not found');
    const FRICTION = new Function('return {' + friction_match[1] + '};')();
    let NOW = 10000;
    const raf_queue = new Map();
    let raf_seq = 0;
    const restore = install_globals({
        performance: { now: () => NOW },
        requestAnimationFrame: (cb) => { const id = ++raf_seq; raf_queue.set(id, cb); return id; },
        cancelAnimationFrame: (id) => raf_queue.delete(id),
        window: { DRAW_CONFIG: { momentumEnabled: true, momentumLevel: 'normal' } },
    });
    try {
        const start = compile_method(MOTION, '_dr_start_momentum');
        const tick = compile_method(MOTION, '_dr_momentum_tick', { DR_MOMENTUM_FRICTION: FRICTION });
        const cancel = compile_method(MOTION, '_dr_cancel_momentum');
        const position = compile_method(MOTION, '_dr_update_canvas_position');

        let scans = 0;
        const self = {
            _dr_multi_touch_active: false,
            _dr_last_move_time: NOW - 10,
            _dr_gesture_vx: -20, _dr_gesture_vy: 0,
            _dr_momentum_active: false, _dr_momentum_raf: null,
            _dr_momentum_last_ts: null, _dr_momentum_vis_t: 0,
            _dr_momentum_final_id: null, _dr_momentum_max_speed: 60,
            _dr_drag_vis_t: NOW,          // 拖拽最后一次扫描就在刚刚
            dr_canvas_x: 0, dr_canvas_y: 0,
            dr_move_bound: { min_x: -1e9, max_x: 1e9, min_y: -1e9, max_y: 1e9 },
            _dr_wheel_momentum_timer: null, _dr_wheel_zoom_active: false,
            _dr_wheel_last_ts: null, _dr_wheel_pan_dx: 0, _dr_wheel_pan_dy: 0,
            _dr_wheel_vx: 0, _dr_wheel_vy: 0,
            _dr_sync_transform() {},
            _check_page_visibility() { scans++; },
            // 扫描槽位执行体：首帧被 33ms 限频挡下时不会触达；变异版本（时间戳置 0）
            // 会触达它，于是 M6 仍能判红。
            _dr_scan_slot() { scans++; },
            _dr_stop_prerender_pump() {},
            _dr_schedule_disable_smooth_transform() {},
        };
        self._dr_update_canvas_position = () => position.call(self);
        self._dr_cancel_momentum = () => cancel.call(self);
        self._dr_start_momentum = () => start.call(self);
        self._dr_momentum_tick = () => tick.call(self);

        self._dr_start_momentum();
        const raf_id = self._dr_momentum_raf;
        const cb = raf_queue.get(raf_id);
        raf_queue.delete(raf_id);
        NOW += 16.7;
        cb();   // 第一个惯性 tick
        return {
            ok: scans === 0,
            measured: scans + ' visibility scans on the first tick (' +
                (NOW - self._dr_drag_vis_t).toFixed(1) + 'ms after the drag scan)',
            expected: '0 (seed the throttle from the drag scan)',
        };
    } finally {
        restore();
    }
});

/* ══════════════════════════════ M7 ══════════════════════════════
 * 惯性中 active 页变化 → _update_page_indicator 无条件下发：
 * 侧边栏跟随读 2 次 gBCR、缩略图预取、批注保存定时器。
 */
await run_claim('M7', 'page-change-during-fling-fans-out', () => {
    const indicator = compile_method(NAVIGATION, '_update_page_indicator');
    const sync = compile_method(SIDEBAR, '_sync_page_sidebar');

    let gbcr = 0;
    const classes = new Map();
    const items = Array.from({ length: 10 }, (_, i) => ({
        dataset: { page: String(i) },
        classList: {
            contains(n) { return (classes.get(i) || new Set()).has(n); },
            toggle(n, on) {
                const s = classes.get(i) || new Set();
                if (on) s.add(n); else s.delete(n);
                classes.set(i, s);
            },
        },
        getBoundingClientRect() { gbcr++; return { top: i * 100, bottom: i * 100 + 90 }; },
    }));
    const content = {
        scrollTop: 0,
        querySelectorAll: () => items,
        getBoundingClientRect() { gbcr++; return { top: 0, bottom: 200 }; },
    };
    const title = { textContent: '' };
    const sidebar_el = {
        querySelector: (sel) => sel === '.dr-page-sidebar-title' ? title
            : sel === '.dr-page-sidebar-content' ? content : null,
    };
    const indicator_el = { textContent: '' };
    const restore_doc = install_globals({
        document: {
            getElementById: (id) => id === 'drPageSidebar' ? sidebar_el
                : id === 'drPageIndicator' ? indicator_el : null,
        },
    });
    try {
        let prefetch = 0, save = 0;
        const self = {
            page_manager: {
                current_index: 0,
                get_page_count: () => 10,
            },
            _sidebar_last_synced_page: -1,
            _sidebar_offsets: [], _sidebar_heights: [],
            _dr_motion_active: () => true,   // 惯性滑行
            _schedule_sidebar_thumb_prefetch() { prefetch++; },
            _schedule_annotation_save() { save++; },
            // F3：陈旧预取窗口（停在旧页号）。运动期每次页变化都必须作废它，
            // 否则 drain/prune 判「仍新鲜」，用户早已离开的页还在被栅格化。
            _sidebar_prefetch_window: new Set([7]),
        };
        self._sync_page_sidebar = () => sync.call(self);
        self._update_page_indicator = () => indicator.call(self);

        const CHANGES = 5;
        for (let p = 0; p < CHANGES; p++) {
            self.page_manager.current_index = p;
            self._update_page_indicator();
        }
        const window_invalidated = self._sidebar_prefetch_window === null;
        return {
            ok: gbcr === 0 && window_invalidated,
            measured: gbcr + ' getBoundingClientRect reads over ' + CHANGES +
                ' page changes during fling (' + prefetch + ' prefetch calls, ' + save +
                ' save-timer arms, prefetch window invalidated=' + window_invalidated + ')',
            expected: '0 gBCR during motion (text indicator only) + prefetch window invalidated per page change',
        };
    } finally {
        restore_doc();
    }
});

/* ══════════════════════════════ M7b ═════════════════════════════
 * 停稳时的页变化同样立即作废预取窗口（F3）：idle 回调/泵重建窗口之前，
 * 旧窗口项不得继续占着渲染队列；侧边栏同步/预取调度/保存照常各下发一次。
 */
await run_claim('M7b', 'page-change-when-settled-invalidates-prefetch-window', () => {
    const indicator = compile_method(NAVIGATION, '_update_page_indicator');
    let sync = 0, prefetch = 0, save = 0;
    const indicator_el = { textContent: '' };
    const restore_doc = install_globals({
        document: {
            getElementById: (id) => id === 'drPageIndicator' ? indicator_el : null,
        },
    });
    try {
        const self = {
            page_manager: { current_index: 4, get_page_count: () => 10 },
            _dr_motion_active: () => false,     // 停稳
            _sync_page_sidebar() { sync++; },
            _schedule_sidebar_thumb_prefetch() { prefetch++; },
            _schedule_annotation_save() { save++; },
            _sidebar_prefetch_window: new Set([3]),
        };
        self._update_page_indicator = () => indicator.call(self);
        self._update_page_indicator();
        const invalidated = self._sidebar_prefetch_window === null;
        return {
            ok: invalidated && sync === 1 && prefetch === 1 && save === 1,
            measured: 'window_invalidated=' + invalidated + ' sync=' + sync +
                ' prefetch=' + prefetch + ' save=' + save,
            expected: 'window invalidated immediately; sidebar sync / prefetch schedule / save each once',
        };
    } finally {
        restore_doc();
    }
});

/* ══════════════════════════════ M8 ══════════════════════════════
 * 纯 PDF 文档，_preload_nearby_images 仍逐页走 ±keep_distance。
 */
await run_claim('M8', 'preload-nearby-images-walks-window-for-pure-pdf', () => {
    const preload = compile_method(PAGES_RENDER, '_preload_nearby_images');
    let page_visits = 0;
    const pages = Array.from({ length: 11 }, () => {
        const pd = { is_virtualized: false, loaded: true, _img_el: undefined };
        Object.defineProperty(pd, 'render_mode', {
            get() { page_visits++; return 'pdfjs'; },
        });
        return pd;
    });
    const self = {
        _image_keep_distance: 5,
        folder_index: 0,
        page_manager: { pages_list: pages },
        _load_pdf_page() {},
    };
    preload.call(self, 5);   // active=5，一次扫描
    return {
        ok: page_visits === 0,
        measured: page_visits + ' page iterations in the image-preload loop (pure PDF)',
        expected: '0 (early exit when the document has no image pages)',
    };
});

/* ══════════════════════════════ M9 ══════════════════════════════
 * 手势期紧急泵对离屏页派发 0.5x 占位：_render_pdf_page_direct(target,false,false,true)
 * → worker 前台队首（render.js:663 的 is_prerender && !is_placeholder 为 false）。
 * 这一段执行真实泵 tick 拿到真实参数，再执行真实渲染/提交，数前台派发与丢弃。
 */
await run_claim('M9', 'pump-offscreen-placeholder-priority-and-discard', async () => {
    /* ---- 阶段 A：执行真实泵 tick，捕获它派发的那一次调用 ---- */
    const pump_tick = compile_method(PAGES_RENDER, '_dr_prerender_pump_tick');
    const raf_queue = new Map();
    let raf_seq = 0;
    const restore_raf = install_globals({
        requestAnimationFrame: (cb) => { const id = ++raf_seq; raf_queue.set(id, cb); return id; },
        cancelAnimationFrame: (id) => raf_queue.delete(id),
    });
    let dispatched = null;
    try {
        const pump_pages = Array.from({ length: 40 }, (_, i) => ({
            index: i, is_visible: i <= 5, is_virtualized: false,
            pdf_render_promise: null, _dr_commit_pending: false,
            page_element: {}, render_mode: 'pdfjs', pdf_render_css_width: 0,
        }));
        const pump_self = {
            _dr_prerender_pumping: true,
            _prerender_enabled: true,
            _dr_last_scroll_t: performance.now(),
            _open_prerender_locked: false,
            page_manager: { pages_list: pump_pages },
            _dr_scroll_dir: 1,
            active_page_index: 5,
            _dr_pump_span_pages: () => 8,
            _dr_renders_paused: () => true,       // 手势期
            _dom_virtualize: () => false,
            _zoom_wrapper: null,
            _dr_prerender_pump_raf: null,
            _prerender_page: () => Promise.resolve(),
            _render_pdf_page_direct: (...a) => {
                dispatched = a;
                pump_self._dr_prerender_pumping = false;   // 一帧即停，避免 rAF 自链
                return Promise.resolve();
            },
        };
        pump_self._dr_prerender_pump_tick = () => pump_tick.call(pump_self);
        pump_self._dr_prerender_pump_tick();
        const raf_id = pump_self._dr_prerender_pump_raf;
        if (raf_id === null) throw new Error('pump tick did not schedule a rAF');
        const cb = raf_queue.get(raf_id);
        raf_queue.delete(raf_id);
        cb();
    } finally {
        restore_raf();
    }
    if (!dispatched) throw new Error('pump did not dispatch a render');
    const [target_page, force_arg, prerender_arg, placeholder_arg] = dispatched;

    /* ---- 阶段 B：用泵的真实参数执行真实 _render_pdf_page_direct ---- */
    const render_direct = compile_method(RENDER, '_render_pdf_page_direct');
    const commit = compile_method(RENDER, '_pdf_commit_render_result');
    const await_bounded = compile_method(RENDER, '_await_bounded');

    const restore_globals = install_globals({ window: {} });
    try {
        const ctx = {
            setTransform() {}, fillRect() {}, drawImage() {},
            isContextLost: () => false,
        };
        let worker_priority = null;
        let bitmap_closed = 0;
        const bitmap = { close() { bitmap_closed++; } };
        let commit_result = null;

        const page_data = {
            index: target_page, page_num: target_page + 1,
            render_mode: 'pdfjs', is_visible: false,
            page_element: { style: {} },
            pdf_canvas: {
                width: 0, height: 0, style: {},
                getContext: () => ctx,
            },
            pdf_render_css_width: 0, pdf_render_dpr: 0,
            pdf_render_promise: null, pdf_render_seq: 0,
            stroke_history: [],
            page_width: 595, page_height: 842,
        };
        const pages = Array.from({ length: target_page + 2 }, (_, i) => ({ index: i }));
        pages[target_page] = page_data;

        const self = {
            is_open: true,
            active_page_index: 5,
            page_manager: { pages_list: pages, current_index: 5 },
            _pending_first_render: false,
            _dr_is_zooming: false,
            _render_in_flight: 0,
            _RENDER_MAX: 2,
            _render_wait_max_ms: 2000,
            _bitmap_l2_max_bytes: 0,
            _idle_canvas_swaps: new Set(),
            _dr_renders_paused: () => true,
            _dr_motion_active: () => true,
            _dr_has_pending_commit: () => false,
            _get_active_folder: () => ({ pdfDoc: {} }),
            _create_pdf_page_layers() {},
            _pdf_desired_render_params: () => ({ css_w: 1000, target_dpr: 1 }),
            _enforce_live_page_canvas_cap() {},
            _acquire_display_canvas: () => null,
            _release_display_canvas() {},
            _bitmap_cache_get: () => null,
            _bitmap_cache_peek: () => null,
            _bitmap_cache_put() {},
            _get_page_aspect: () => 0.7,
            _get_page_base_width: () => 1000,
            _note_render_success() {},
            _dr_clear_display_bitmap() {},
            _dr_note_render_settled() {},
            _dr_swap_display_canvas() {},
            _resize_page_layout() {},
            _handle_render_failure() {},
            _dr_recover_lost_canvas() {},
            _render_host: {
                available: true,
                ensure_document: async () => true,
                set_inflight_byte_cap() {},
                render(page_num, css_w, dpr, is_prerender) {
                    worker_priority = is_prerender;
                    return Promise.resolve({ bitmap, width: 500, height: 700 });
                },
            },
        };
        self._await_bounded = (p, ms, label) => await_bounded.call(self, p, ms, label);
        self._pdf_commit_render_result = (...a) => (commit_result = commit.call(self, ...a));
        self._render_pdf_page_direct = (...a) => render_direct.call(self, ...a);

        await race_timeout(
            self._render_pdf_page_direct(target_page, force_arg, prerender_arg, placeholder_arg),
            5000, 'placeholder render');

        const discarded = commit_result === false ? 1 : 0;
        return {
            ok: discarded === 0,
            measured: 'pump args=(' + dispatched.join(',') + '), foregroundPriority=' +
                (worker_priority === false) + ', committed=' + (commit_result === true) +
                ', discarded=' + discarded + ', bitmapClosed=' + bitmap_closed,
            expected: 'discarded=0 (no rasterization thrown away)',
            note: worker_priority === false
                ? 'worker queue got is_prerender=false -> foreground unshift for an offscreen placeholder'
                : 'worker queue got prerender priority',
        };
    } finally {
        restore_globals();
    }
});

/* ══════════════════════════════ M10 ══════════════════════════════
 * 页已有 0.5x 成图（低于目标 DPR）时，_on_page_visible 的早退条件永远不成立：
 * 每次扫描都重跑 _ensure_page_runtime_dom，随后派发又被手势门控拒绝。
 */
await run_claim('M10', 'on-page-visible-preamble-every-scan-during-pause', () => {
    const on_visible = compile_method(PAGES_RENDER, '_on_page_visible');
    const render_direct = compile_method(RENDER, '_render_pdf_page_direct');
    const vis_key = compile_method(PAGES_RENDER, '_page_vis_key');

    let ensure_calls = 0;
    let dispatches = 0;
    let folder_calls = 0;
    const page_data = {
        index: 0, page_num: 1, render_mode: 'pdfjs', is_visible: false,
        page_element: { style: { width: '1000px' } },
        pdf_canvas: { width: 500, height: 700, style: {}, getContext: () => ({ isContextLost: () => false }) },
        pdf_render_css_width: 500, pdf_render_dpr: 0.5,   // 已上屏的 0.5x 内容
        pdf_render_promise: null, _vis_key: null,
        is_tiles_initialized: true, stroke_history: [],
    };
    const self = {
        page_manager: { pages_list: [page_data], current_index: 0 },
        _page_rotation: 0,
        _open_prerender_locked: false,
        _cache_ready: true,
        _page_bitmap_cache: new Map(),
        _idle_canvas_swaps: new Set(),
        _dr_annotation_pending: new Set(),
        _pending_first_render: false,
        _dom_virtualize: () => false,
        _get_page_base_width: () => 1000,
        _pdf_desired_render_params: () => ({ css_w: 1000, target_dpr: 1.5 }),
        _dr_page_has_display_content: () => true,
        _dr_renders_paused: () => true,       // 手势静默窗口内
        _dr_motion_active: () => true,
        _dr_flipping_rapidly: () => false,
        _dr_tile_init_draining: false,
        _dr_has_pending_commit: () => false,
        _dr_annotation_canvas_allowed: () => true,
        _dr_defer_tile_init() {},
        _ensure_page_runtime_dom() { ensure_calls++; },
        _init_page_tiles() {},
        _update_overlay_size() {},
        _resize_page_layout() {},
        _get_active_folder() { folder_calls++; return { pdfDoc: {} }; },
    };
    self._page_vis_key = (i, pd, want) => vis_key.call(self, i, pd, want);
    self._render_pdf_page_direct = (...a) => {
        dispatches++;
        const p = render_direct.call(self, ...a);
        p?.catch?.(() => {});
        return p;
    };
    self._on_page_visible = (i) => on_visible.call(self, i);

    const SCANS = 5;
    for (let i = 0; i < SCANS; i++) self._on_page_visible(0);

    // 门控拒绝的判据：过了门控才会走到 _get_active_folder（render.js 门控之后）。
    const gate_rejected = dispatches - folder_calls;
    return {
        ok: ensure_calls <= 1,
        measured: '_ensure_page_runtime_dom=' + ensure_calls + '/' + SCANS +
            ' scans, dispatches=' + dispatches + ', rejectedAtGate=' + gate_rejected,
        expected: '<= 1 _ensure_page_runtime_dom (idempotent preamble)',
    };
});

/* ══════════════════════════ M11 / M12 ══════════════════════════
 * 按需闸门（_dr_scan_redundant）的覆盖面：滚轮平移与惯性滑行各自绕过
 * _dr_motion_scan，每 33ms 槽位照常全量扫描。
 *
 * 量法：合成一份 200 页的虚拟化文档几何，真实执行扫描状态机
 * （_dr_scan_state_now / _dr_scan_redundant / _dr_note_scroll_motion），沿同一条
 * 轨迹统计「实际扫描次数」与「状态真正发生变化的次数」（runs：用真实
 * _dr_scan_redundant 逐槽比较相邻快照得出，不是复刻判据）。理想闸门下两者相等；
 * 无闸门时扫描次数 = 33ms 槽位数，远多于 runs。
 */
function build_scan_world({ page_count = 200, page_h = 1100, viewport_h = 1080,
    start_y = -3300, now = 1000, momentum_vy = 0 } = {}) {
    const clock = { now };
    const raf_queue = new Map();
    let raf_seq = 0;
    const restore = install_globals({
        performance: { now: () => clock.now },
        requestAnimationFrame: (cb) => { const id = ++raf_seq; raf_queue.set(id, cb); return id; },
        cancelAnimationFrame: (id) => raf_queue.delete(id),
        window: {
            DRAW_CONFIG: { momentumEnabled: true, momentumLevel: 'normal' },
            requestIdleCallback: () => 1,
            cancelIdleCallback: () => {},
        },
    });

    // 模块级二分工具：真实函数体，注入到 _dr_scan_state_now 的作用域。
    const helper_scope = {};
    for (const name of ['_first_page_bottom_ge', '_first_page_bottom_gt',
        '_first_page_top_gt', '_last_page_top_lt', '_last_page_mid_le']) {
        helper_scope[name] = compile_function(MOTION, name);
    }
    const friction_match = /const DR_MOMENTUM_FRICTION = \{([^}]+)\};/.exec(MOTION);
    if (!friction_match) throw new Error('DR_MOMENTUM_FRICTION not found');
    const FRICTION = new Function('return {' + friction_match[1] + '};')();

    const methods = {};
    for (const name of ['_dr_scan_state_now', '_dr_scan_redundant', '_dr_note_scroll_motion',
        '_dr_motion_scan', '_dr_apply_scale', '_dr_wheel_frame', '_dr_start_momentum',
        '_dr_cancel_momentum', '_dr_update_canvas_position', '_dr_refresh_tile_dpr']) {
        methods[name] = compile_method(MOTION, name, helper_scope);
    }
    methods._dr_momentum_tick = compile_method(MOTION, '_dr_momentum_tick',
        { DR_MOMENTUM_FRICTION: FRICTION });
    // 统一的槽位执行体：本轮新增。未打补丁的源码没有它，旧代码直接调
    // _check_page_visibility（下面同样计数）。
    if (MOTION.includes('\n    _dr_scan_slot(')) {
        methods._dr_scan_slot = compile_method(MOTION, '_dr_scan_slot');
    }

    const pages = Array.from({ length: page_count }, (_, i) => ({ index: i }));
    const tops = pages.map((_, i) => i * page_h);
    const heights = pages.map(() => page_h);
    const cr = { top: 0, bottom: viewport_h, left: 0, right: 1920 };
    let self;
    // 与真实 _ensure_container_rect 同口径：wrapper 屏幕位置由画布位移推导。
    Object.defineProperty(cr, 'wrapperTop', { get: () => self.dr_canvas_y });

    self = {
        dr_scale: 1, dr_canvas_x: 0, dr_canvas_y: start_y,
        dr_move_bound: { min_x: -1e9, max_x: 1e9, min_y: -1e9, max_y: 1e9 },
        dr_cached_inv_scale: 1,
        _page_positions: { tops, heights, total: page_count * page_h, stale: false },
        _cached_container_rect: cr,
        page_manager: { pages_list: pages, current_index: 0 },
        _dom_virtualize: () => true,
        _prerender_enabled: true, _prerender_distance: 10,
        _dr_flip_anim_timer: null, _dr_is_zooming: false,
        _dr_last_scroll_t: 0, _dr_scroll_vel: 0, _dr_scroll_dir: 1, _dr_last_vis_y: undefined,
        _dr_scan_state: null,
        _dr_motion_active: () => true,
        _dr_arm_doc_cleanup() {},
        // 扫描 stub 复现真实扫描开头的滚动簿记（_dr_note_scroll_motion 就是那一段的
        // 唯一来源），否则 mock 的扫描不推进时间戳、状态机会失真。
        scans: 0,
        _check_page_visibility() { self.scans++; self._dr_note_scroll_motion(clock.now); },
        advance(px) { clock.now += 16.7; self.dr_canvas_y -= px; },
        take_raf() {
            const id = raf_queue.keys().next().value;
            if (id === undefined) return null;
            const cb = raf_queue.get(id);
            raf_queue.delete(id);
            return cb;
        },
        state() { return self._dr_scan_state_now(); },
        restore() { restore(); },
        // 滚轮轨迹依赖（真实 _dr_wheel_frame / _dr_apply_scale）
        _wheel_raf_id: null, _dr_wheel_zoom_active: false,
        _dr_wheel_pan_dx: 0, _dr_wheel_pan_dy: 0, _dr_wheel_last_ts: null,
        _dr_wheel_vx: 0, _dr_wheel_vy: 0, _dr_wheel_momentum_timer: null,
        _dr_gesture_vx: 0, _dr_gesture_vy: -momentum_vy, _dr_last_move_time: now,
        draw_mode: 'move', _dr_multi_touch_active: false,
        batch_draw: null, active_page_index: -1,
        _dr_tile_dpr_scale: 1, _pages_with_tiles: new Set(), _tile_keep_distance: 3,
        _dr_resize_in_progress: () => false,
        _is_page_near_active: () => false,
        _dr_update_move_bound() {}, _dr_sync_transform() {},
        _update_overlay_size() {}, _check_texture_pressure() {},
        _dr_schedule_disable_smooth_transform() {},
        _nav_trace_start: () => null, _nav_trace_mark() {}, _nav_trace_end() {},
        // 惯性轨迹依赖（真实 _dr_start_momentum / _dr_momentum_tick）
        _dr_momentum_active: false, _dr_momentum_raf: null,
        _dr_momentum_last_ts: null, _dr_momentum_vis_t: 0,
        _dr_momentum_final_id: null, _dr_momentum_max_speed: 60,
        _dr_drag_vis_t: now,
        _dr_stop_prerender_pump() {},
    };
    for (const [name, fn] of Object.entries(methods)) self[name] = (...a) => fn.call(self, ...a);
    return self;
}

/**
 * 沿轨迹推进并统计：scans = 真实扫描次数；runs = 相邻槽位状态真正变化的次数
 * （用真实 `_dr_scan_redundant` 比较相邻快照，不另写判据）。
 */
function scan_trace(w, { frames, step, drive }) {
    let runs = 1;
    let prev = null;
    for (let i = 0; i < frames; i++) {
        w.advance(step);
        if (drive(w) === false) break;
        const cur = w.state();
        if (prev) {
            const saved = w._dr_scan_state;
            w._dr_scan_state = prev;
            if (!w._dr_scan_redundant()) runs++;
            w._dr_scan_state = saved;
        }
        prev = cur;
    }
    return { scans: w.scans, runs };
}

const wheel_trace = (px_per_frame, frames = 60) => {
    const w = build_scan_world();
    try {
        return scan_trace(w, {
            frames, step: px_per_frame,
            drive: (world) => world._dr_wheel_frame(),
        });
    } finally {
        w.restore();
    }
};

// 参考记录（不作为断言）：滚轮平移的槽位同样高度冗余，但这一项在真实轨迹上
// 没有可测的加权收益（4K 探针轨迹里滚轮帧极少），且会让 scroll-stress-4k 的
// 瓦片 DPR 上限（持久瓦片每帧刷新）超标，故本轮不采用。数字由 wheel_trace 给出：
console.log('NOTE  滚轮平移按需闸门（未采用）：慢滑 ' + JSON.stringify(wheel_trace(8)) +
    '，快滑 ' + JSON.stringify(wheel_trace(60)));

await run_claim('M12', 'momentum-fling-bypasses-on-demand-scan-gate', () => {
    const w = build_scan_world({ momentum_vy: 30 });
    try {
        w._dr_start_momentum();
        const r = scan_trace(w, {
            frames: 200, step: 0,
            drive: (world) => {
                const cb = world.take_raf();
                if (!cb) return false;
                cb();
                return true;
            },
        });
        return {
            ok: r.scans <= r.runs,
            measured: 'scans vs state-changes: ' + r.scans + '/' + r.runs,
            expected: 'scans <= state-changes (gate skips only unchanged slots)',
        };
    } finally {
        w.restore();
    }
});

/* ───────────────────────── 汇总 ───────────────────────── */

const confirmed = results.filter((r) => !r.ok && !r.error);
const not_confirmed = results.filter((r) => r.ok);
const not_executed = results.filter((r) => r.error);
console.log('');
console.log('==== ' + results.length + ' claims: ' + confirmed.length + ' CONFIRMED, ' +
    not_confirmed.length + ' NOT-CONFIRMED, ' + not_executed.length + ' NOT-EXECUTED ====');
if (not_executed.length) {
    console.log('     not executed: ' + not_executed.map((r) => r.id + ' (' + r.note + ')').join('; '));
}
if (results.some((r) => !r.ok)) process.exitCode = 1;
