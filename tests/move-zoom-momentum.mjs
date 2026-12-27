/**
 * move-zoom-momentum.mjs —— 移动模式下「捏合缩放 / Ctrl+滚轮缩放」的惯性
 * 与惯性速度上限的执行型守卫。
 *
 * 为什么必须执行：这些都是控制流。`_dr_start_momentum` 早退时后续的
 * `_dr_apply_scale` / 可见性扫描 / smooth-transform 释放是否还执行、
 * 纯缩放（两指反向、平均速度 0）到底会不会被甩出去、滚轮估速用的是
 * 「锚点平移分量」还是「画布总位移」—— 静态正则一个字都判断不了。
 *
 * 方法体从真实源码按大括号配平切出，配 mock 用 .call 执行；常量
 * DR_MOMENTUM_MAX_SPEED 从源码解析后注入，测试里不重抄。
 * 所有 await 都套了超时竞速（见 settle）。
 *
 * 用法：node tests/move-zoom-momentum.mjs
 */
import { read_reader_source_from_env } from './_reader-source.mjs';

const SRC = read_reader_source_from_env().replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label + (extra ? '  ' + extra : '')); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
        JSON.stringify(got) === JSON.stringify(want));
}

/** 所有 await 的超时竞速：永不 settle 的 promise 必须判失败，而不是让 Node 空转退出 0。 */
function settle(promise, ms, label) {
    let timer = null;
    // 用真实定时器：测试里把全局 setTimeout 换成了假时钟，假定时器永远不会被
    // 事件循环推进，超时竞速就成了空承诺。
    const timeout = new Promise((_, reject) => {
        timer = real_set_timeout(() => reject(new Error('超时：' + label)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => real_clear_timeout(timer));
}

/* ══════════ 源码切片（大括号配平） ══════════ */
function slice_braced(src, from, label) {
    const open = src.indexOf('{', from);
    if (open < 0) throw new Error(label + '：找不到方法体');
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(from, i + 1);
        }
    }
    throw new Error(label + '：大括号未配平');
}

function extract_method(name) {
    const re = new RegExp('(?:^|\\n)    (?:async )?' + name + '\\s*\\([^)]*\\)\\s*\\{', 'm');
    const m = re.exec(SRC);
    if (!m) throw new Error('找不到方法 ' + name);
    const from = src_line_start(SRC, m.index);
    return slice_braced(SRC, from, name);
}
function src_line_start(src, i) { return src[i] === '\n' ? i + 1 : i; }

/* 惯性阻力表：模块级常量，切出的方法体拿不到作用域，必须显式注入 */
const FRICTION = (() => {
    const m = /const DR_MOMENTUM_FRICTION = \{([^}]+)\};/.exec(SRC);
    if (!m) throw new Error('源码里找不到 DR_MOMENTUM_FRICTION');
    return new Function('return {' + m[1] + '};')();
})();

/** 把切出的方法体编成真正可调用的函数。 */
function method_with(name) {
    const body = extract_method(name).trim();
    if (name === '_dr_momentum_tick') {
        return new Function('DR_MOMENTUM_FRICTION', 'return function ' + body + ';')(FRICTION);
    }
    return new Function('return function ' + body + ';')();
}

/* ══════════ 速度上限：从源码解析，绝不本地重抄 ══════════ */
const CAP = (() => {
    const m = /const DR_MOMENTUM_MAX_SPEED = (\d+(?:\.\d+)?);/.exec(SRC);
    if (!m) throw new Error('源码里找不到 DR_MOMENTUM_MAX_SPEED');
    return Number(m[1]);
})();

/* ══════════ 可控时钟 / rAF / 定时器 / idle ══════════ */
let NOW = 1000;
globalThis.performance = { now: () => NOW };

const rafs = new Map();
let raf_seq = 0;
globalThis.requestAnimationFrame = (cb) => { const id = ++raf_seq; rafs.set(id, cb); return id; };
globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };

const timers = new Map();
let timer_seq = 0;
const real_set_timeout = globalThis.setTimeout;
const real_clear_timeout = globalThis.clearTimeout;
globalThis.setTimeout = (cb, ms = 0) => {
    const id = ++timer_seq;
    timers.set(id, { cb, at: NOW + ms });
    return id;
};
globalThis.clearTimeout = (id) => { timers.delete(id); };

function advance(ms) {
    const target = NOW + ms;
    for (;;) {
        let due = null, due_id = null;
        for (const [id, t] of timers) {
            if (t.at <= target && (!due || t.at < due.at)) { due = t; due_id = id; }
        }
        if (!due) break;
        timers.delete(due_id);
        NOW = Math.max(NOW, due.at);
        due.cb();
    }
    NOW = target;
}

let idle_cb = null;
globalThis.window = {
    DRAW_CONFIG: { momentumEnabled: true, pinchMomentumEnabled: false },
    requestIdleCallback: (cb) => { idle_cb = cb; return 1; },
    cancelIdleCallback: () => { idle_cb = null; },
};

function flush_raf() {
    if (rafs.size === 0) return false;
    const [id, cb] = [...rafs.entries()][0];
    rafs.delete(id);
    NOW += 16.7;
    cb();
    return true;
}

/** 排空全部排队 rAF（快照 + 清空 + 逐个调用，仿 flip-perf.mjs §2 的批处理）。
 *  P0-1 的收尾扫描延后一帧（settle rAF）——涉及扫描计数的断言必须先排空。 */
function drain_rafs() {
    const batch = [...rafs.values()];
    rafs.clear();
    for (const cb of batch) cb();
}

function run_momentum(self, max_frames = 2000) {
    let frames = 0;
    while (self._dr_momentum_raf != null && frames < max_frames) {
        const id = self._dr_momentum_raf;
        const cb = rafs.get(id);
        rafs.delete(id);
        NOW += 16.7;
        cb();
        frames++;
    }
    return frames;
}

/* ══════════ mock 阅读器 ══════════ */
function make(over = {}) {
    rafs.clear();
    timers.clear();
    idle_cb = null;

    const self = {
        draw_mode: 'move',
        is_open: true,
        is_drawing: false,
        dr_scale: 1,
        dr_min_scale: 0.25,
        dr_max_scale: 4,
        dr_canvas_x: -1000,
        dr_canvas_y: -2000,
        dr_cached_inv_scale: 1,
        dr_move_bound: { min_x: -100000, max_x: 100000, min_y: -100000, max_y: 100000 },

        _dr_momentum_max_speed: CAP,
        _dr_momentum_raf: null,
        _dr_momentum_active: false,
        _dr_momentum_last_ts: null,
        _dr_momentum_vis_t: 0,
        _dr_momentum_final_id: null,
        _dr_gesture_vx: 0,
        _dr_gesture_vy: 0,
        _dr_multi_touch_active: false,
        _dr_last_move_time: NOW - 5,
        _dr_pinch_last0: null,
        _dr_pinch_last1: null,
        _dr_pinch_v0x: 0,
        _dr_pinch_v0y: 0,
        _dr_pinch_v1x: 0,
        _dr_pinch_v1y: 0,

        _dr_wheel_momentum_timer: null,
        _dr_wheel_zoom_active: false,
        _dr_wheel_last_ts: null,
        _dr_wheel_pan_dx: 0,
        _dr_wheel_pan_dy: 0,
        _dr_wheel_vx: 0,
        _dr_wheel_vy: 0,
        _dr_wheel_mouse_x: undefined,
        _dr_wheel_mouse_y: undefined,
        _wheel_raf_id: null,

        _cached_container_rect: { left: 0, top: 0 },
        _dr_is_zooming: false,
        _zoom_complete_timer: null,
        _render_pause_until: 0,
        _render_host: null,

        vis_calls: 0,
        transforms: 0,
        apply_calls: [],
        schedule_calls: 0,
        pump_stops: 0,
        overlay_show: 0,
        overlay_inv: 0,

        batch_draw: {
            overlay: {
                invalidate_transform() { self.overlay_inv++; },
                show() { self.overlay_show++; },
                hide() {},
                // 真实 OverlayManager 的 API：缩放收尾必须按最终比例重算 DPR
                sync_dpr_now(scale) { self.overlay_sync = scale; },
            },
        },
        _dr_stop_prerender_pump() { self.pump_stops++; },
        _dr_sync_transform() { self.transforms++; },
        _dr_update_move_bound() {},
        _dr_update_canvas_position() {
            const eps = 0.001;
            const mb = self.dr_move_bound;
            self.dr_canvas_x = Math.max(mb.min_x - eps, Math.min(mb.max_x + eps, self.dr_canvas_x));
            self.dr_canvas_y = Math.max(mb.min_y - eps, Math.min(mb.max_y + eps, self.dr_canvas_y));
        },
        _dr_schedule_disable_smooth_transform() { self.schedule_calls++; },
        _check_page_visibility() { self.vis_calls++; },
        // 扫描槽位执行体（按需闸门）：本探针测惯性/缩放收尾语义，闸门由
        // scroll-motion-redundancy 的 M11/M12 覆盖，这里保持每次调用即扫描。
        _dr_scan_slot() { self.vis_calls++; return true; },
        _dr_apply_scale(impulse = false) { self.apply_calls.push(impulse); if (impulse) self.vis_calls++; },
        _dr_mark_render_gesture() {},
        _dr_enable_smooth_transform() {},
        _dr_set_zooming() { self._dr_is_zooming = true; },
        // 批注模式的立即收尾：完整行为（overlay DPR / 批量升清）由
        // annotate-pinch-blank-probe.mjs 执行真实方法覆盖；这里只保留本文件
        // 断言需要的收尾语义。
        _dr_finish_zooming_now() {
            self._dr_cancel_zoom_debounce();
            self._check_page_visibility();
            self._dr_schedule_disable_smooth_transform();
        },
        _ensure_container_rect() {},
        _dr_flush_deferred_commits() {},
        ...over,
    };

    for (const name of [
        '_dr_cancel_momentum', '_dr_cancel_wheel_momentum', '_dr_start_momentum',
        '_dr_momentum_tick', '_dr_update_pinch_velocity', '_dr_handle_wheel',
        '_dr_wheel_frame', '_dr_cancel_zoom_debounce',
        // P0-1：onPinchCompleted 的落盘扫描改经 settle 预约（延后一帧）。装真实
        // 方法体——rAF 已由本文件注入（rafs），排空队列即执行真实 _dr_run_settle。
        '_dr_schedule_settle_scan', '_dr_run_settle',
    ]) {
        self[name] = method_with(name);
    }
    return self;
}

/* ══════════ onPinchCompleted：从 input.js 切片执行 ══════════ */
const PINCH_COMPLETED_BLOCK = (() => {
    const m = /pinch\.onPinchCompleted = \(\) => \{/.exec(SRC);
    if (!m) throw new Error('找不到 pinch.onPinchCompleted');
    return slice_braced(SRC, m.index + m[0].length - 1, 'onPinchCompleted');
})();
const input_stub = { activeCount: 0, activeEvents: [] };
const on_pinch_completed = new Function('input',
    'return function() ' + PINCH_COMPLETED_BLOCK + ';')(input_stub);

function pinch_complete(self, { count = 0, vx = 0, vy = 0 } = {}) {
    input_stub.activeCount = count;
    input_stub.activeEvents = [];
    self._pinchProcessedFirstDelta = true;
    self._dr_is_overscrolling = false;
    self._dr_multi_touch_active = true;
    self._dr_gesture_vx = vx;
    self._dr_gesture_vy = vy;
    self._dr_last_move_time = NOW - 5;
    self._dr_is_zooming = true;
    self._zoom_complete_timer = 999;
    on_pinch_completed.call(self);
}

console.log('=== 0. 速度上限常量（从源码解析） ===');
{
    ok('源码里能解析出速度上限', Number.isFinite(CAP), 'cap=' + CAP);
    ok('上限在合理区间（保留甩动手感、不至于过快）', CAP >= 30 && CAP <= 90, 'cap=' + CAP);
    ok('上限随方法安装到原型（单一来源，不在方法体里重抄）',
        /_dr_momentum_max_speed: DR_MOMENTUM_MAX_SPEED,/.test(SRC));
}

console.log('\n=== 1. 双指守卫：批注模式语义不变（移动模式见第 5 节） ===');
window.DRAW_CONFIG.momentumEnabled = true;
window.DRAW_CONFIG.pinchMomentumEnabled = false;
{
    const s = make();
    s.draw_mode = 'comment';
    s._dr_multi_touch_active = true;
    s._dr_gesture_vx = 10;
    window.DRAW_CONFIG.pinchMomentumEnabled = false;
    const started = s._dr_start_momentum();
    ok('批注模式默认不启动双指惯性', !started && s._dr_momentum_raf === null);
}
{
    const s = make();
    s.draw_mode = 'comment';
    s._dr_multi_touch_active = true;
    s._dr_gesture_vx = 10;
    window.DRAW_CONFIG.pinchMomentumEnabled = true;
    const started = s._dr_start_momentum();
    ok('批注模式开启 pinchMomentumEnabled 后启动双指惯性',
        started === true && s._dr_momentum_raf !== null);
    window.DRAW_CONFIG.pinchMomentumEnabled = false;
}
{
    const s = make();
    window.DRAW_CONFIG.momentumEnabled = false;
    s._dr_gesture_vx = 10;
    const started = s._dr_start_momentum();
    ok('总开关关闭时任何模式都不启动', !started && s._dr_momentum_raf === null);
    window.DRAW_CONFIG.momentumEnabled = true;
}

console.log('\n=== 2. 真实双指取样喂给惯性 ===');
{
    const s = make();
    s._dr_multi_touch_active = true;
    s._dr_last_move_time = NOW;
    s._dr_pinch_last0 = { x: 0, y: 0 };
    s._dr_pinch_last1 = { x: 100, y: 0 };
    NOW += 16.7;
    s._dr_update_pinch_velocity({ x: 20, y: 0 }, { x: 120, y: 0 });
    ok('两指同向：平均速度 = 单指速度', Math.abs(s._dr_gesture_vx - 10) < 1e-9,
        'vx=' + s._dr_gesture_vx);
    // onPinchCompleted 在移动模式结束时清掉双指标记，随后才允许惯性
    s._dr_multi_touch_active = false;
    ok('该速度能启动惯性', s._dr_start_momentum() === true && s._dr_momentum_raf !== null);
}
{
    const s = make();
    s._dr_multi_touch_active = true;
    s._dr_last_move_time = NOW;
    s._dr_pinch_last0 = { x: 0, y: 0 };
    s._dr_pinch_last1 = { x: 100, y: 0 };
    NOW += 16.7;
    s._dr_update_pinch_velocity({ x: 20, y: 0 }, { x: 80, y: 0 });  // 反向张开
    eq('两指反向：平均速度为 0（纯缩放不甩，见第 5 节 onPinchCompleted）', s._dr_gesture_vx, 0);
}

console.log('\n=== 3. 速度上限：矢量钳制 ===');
{
    const s = make();
    s._dr_gesture_vx = 800;
    s._dr_gesture_vy = 600;
    const started = s._dr_start_momentum();
    const speed = Math.hypot(s._dr_gesture_vx, s._dr_gesture_vy);
    ok('启动时速度被钳到上限', started === true && Math.abs(speed - CAP) < 1e-9,
        'speed=' + speed + ' cap=' + CAP);
    ok('钳制保持方向（vx:vy 不变）',
        Math.abs(s._dr_gesture_vx / s._dr_gesture_vy - 800 / 600) < 1e-9,
        'vx=' + s._dr_gesture_vx + ' vy=' + s._dr_gesture_vy);
}
{
    const s = make();
    s._dr_gesture_vx = -CAP * 10;
    s._dr_gesture_vy = 0;
    s._dr_start_momentum();
    ok('负方向同样被钳制且符号保留', Math.abs(s._dr_gesture_vx + CAP) < 1e-9,
        'vx=' + s._dr_gesture_vx);
}
{
    const s = make();
    s._dr_gesture_vx = 10;
    s._dr_start_momentum();
    s._dr_gesture_vx = 10000;   // 模拟外部直接叠加/边界反弹放大
    const cb = rafs.get(s._dr_momentum_raf);
    rafs.delete(s._dr_momentum_raf);
    NOW += 16.7;
    cb();
    ok('惯性帧内速度不超过上限',
        Math.hypot(s._dr_gesture_vx, s._dr_gesture_vy) <= CAP + 1e-9,
        'speed=' + Math.hypot(s._dr_gesture_vx, s._dr_gesture_vy));
}

console.log('\n=== 4. 惯性生命周期（既有语义不得破坏） ===');
{
    const s = make();
    s._dr_gesture_vy = -30;
    s._dr_last_move_time = NOW - 5;
    s._dr_start_momentum();
    const frames = run_momentum(s);
    ok('惯性自驱若干帧后停止', frames > 10 && s._dr_momentum_raf === null, 'frames=' + frames);
    ok('滑行途中持续写 transform', s.transforms > 0);
    ok('惯性期刷新可见性且被 ~33ms 限频',
        s.vis_calls > 0 && s.vis_calls / frames <= 0.55,
        s.vis_calls + ' 次 / ' + frames + ' 帧');
    ok('收尾已排入 idle（未同步执行）', typeof idle_cb === 'function');
    eq('排入瞬间尚未应用几何', s.apply_calls.length, 0);
    idle_cb();
    eq('收尾只应用一次缩放/几何', s.apply_calls.length, 1);
    eq('  且以冲量方式（_dr_apply_scale(true)）', s.apply_calls[0], true);
}
{
    const s = make();
    s.dr_move_bound = { min_x: 0, max_x: 0, min_y: 0, max_y: 0 };
    // 钳制允许 ±eps 余量：先停在边界上（max+eps），第一步位移被钳回原值才算碰撞。
    s.dr_canvas_x = 0.001;
    s.dr_canvas_y = 0.001;
    s._dr_gesture_vx = 40;
    s._dr_start_momentum();
    const cb = rafs.get(s._dr_momentum_raf);
    rafs.delete(s._dr_momentum_raf);
    NOW += 16.7;
    cb();
    eq('边界碰撞速度归零（不贴边滑行）', s._dr_gesture_vx, 0);
}

console.log('\n=== 5. onPinchCompleted：早退也必须收尾 ===');
{
    const s = make();
    window.DRAW_CONFIG.momentumEnabled = true;
    pinch_complete(s, { count: 0, vx: 10, vy: 0 });
    ok('移动模式快速捏合 → 启动惯性', s._dr_momentum_raf !== null);
    ok('  _dr_is_zooming 被 _dr_cancel_zoom_debounce 收尾', s._dr_is_zooming === false);
    ok('  覆盖层恢复显示', s.overlay_show >= 1);
}
{
    const s = make();
    pinch_complete(s, { count: 0, vx: 0, vy: 0 });
    ok('移动模式纯缩放 → 不启动惯性', s._dr_momentum_raf === null);
    // P0-1：落盘扫描延后一帧（settle rAF）——事件任务只预约不扫描。
    // 排空 rafQueue（快照 + 清空 + 逐个调用，仿 flip-perf.mjs §2 的批处理）后再断言扫描确已发生。
    drain_rafs();
    ok('  仍然补扫可见性（P0-1：延后到收尾 rAF，排空后）', s.vis_calls >= 1);
    ok('  仍然释放 smooth-transform', s.schedule_calls >= 1);
    ok('  _dr_is_zooming 同样被收尾', s._dr_is_zooming === false);
}
{
    const s = make();
    s.draw_mode = 'comment';
    window.DRAW_CONFIG.pinchMomentumEnabled = false;
    pinch_complete(s, { count: 0, vx: 10, vy: 0 });
    ok('批注模式默认：快速捏合也不甩', s._dr_momentum_raf === null);
    ok('  惯性没启动也必须补扫可见性（否则最终几何不落盘）', s.vis_calls >= 1);
    ok('  并释放 smooth-transform', s.schedule_calls >= 1);
    ok('  _dr_is_zooming 不残留', s._dr_is_zooming === false);
}
{
    const s = make();
    s.draw_mode = 'comment';
    window.DRAW_CONFIG.pinchMomentumEnabled = true;
    pinch_complete(s, { count: 0, vx: 10, vy: 0 });
    ok('批注模式开启设置：捏合可以甩', s._dr_momentum_raf !== null);
    window.DRAW_CONFIG.pinchMomentumEnabled = false;
}

console.log('\n=== 6. 滚轮缩放惯性（只作用于平移） ===');
function wheel(self, { x = 500, y = 300, deltaY = -100, ctrl = true } = {}) {
    self._dr_handle_wheel({
        ctrlKey: ctrl, deltaY, clientX: x, clientY: y,
        preventDefault() {},
    });
    flush_raf();
}
{
    const s = make();
    for (let i = 0; i < 4; i++) wheel(s, { x: 500 + i * 30 });
    ok('滚轮缩放 burst 积累平移速度', Math.abs(s._dr_wheel_vx) > 2, 'vx=' + s._dr_wheel_vx);
    ok('  速度已交给惯性通道', Math.abs(s._dr_gesture_vx - s._dr_wheel_vx) < 1e-9);
    advance(110);
    ok('停手约 110ms 后启动惯性', s._dr_momentum_raf !== null);
}
{
    const s = make();
    const start_x = s.dr_canvas_x;
    for (let i = 0; i < 4; i++) wheel(s, { x: 500 });
    ok('纯缩放确实移动了画布（锚点补偿，不是没生效）', s.dr_canvas_x !== start_x,
        'x ' + start_x + ' → ' + s.dr_canvas_x);
    ok('纯缩放（锚点不动）不积累平移速度', Math.abs(s._dr_wheel_vx) < 1e-9 &&
        Math.abs(s._dr_wheel_vy) < 1e-9, 'vx=' + s._dr_wheel_vx);
    advance(110);
    ok('纯缩放停手后不启动惯性', s._dr_momentum_raf === null);
}
{
    const s = make();
    for (let i = 0; i < 3; i++) wheel(s, { x: 500 + i * 400 });
    advance(110);
    ok('滚轮估出的过大速度同样被钳到上限',
        s._dr_momentum_raf !== null &&
        Math.hypot(s._dr_gesture_vx, s._dr_gesture_vy) <= CAP + 1e-9,
        'speed=' + Math.hypot(s._dr_gesture_vx, s._dr_gesture_vy));
}
{
    const s = make();
    s.draw_mode = 'comment';
    for (let i = 0; i < 4; i++) wheel(s, { x: 500 + i * 30 });
    advance(110);
    ok('批注模式滚轮缩放不启动惯性（本需求只覆盖移动模式）', s._dr_momentum_raf === null);
}
{
    const s = make();
    wheel(s, { x: 500 });
    wheel(s, { x: 530 });
    ok('待定的滚轮惯性已排期', s._dr_wheel_momentum_timer != null);
    s._dr_handle_wheel({ ctrlKey: false, deltaY: -100, preventDefault() {} });
    flush_raf();
    advance(110);
    ok('普通滚轮接管后不再启动缩放惯性', s._dr_momentum_raf === null);
}
{
    const s = make();
    wheel(s, { x: 500 });
    wheel(s, { x: 530 });
    s._dr_cancel_momentum();   // 新手势（起笔/捏合）会走到这里
    advance(110);
    ok('新手势取消后不再启动滚轮惯性', s._dr_momentum_raf === null);
}

/* ══════════ 汇总 ══════════ */
console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;

// 交给进程退出的异步路径也要有超时竞速（当前没有 await，保留出口语义）。
await settle(Promise.resolve(), 1000, '测试收尾');
