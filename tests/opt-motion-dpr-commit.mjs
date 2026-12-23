/**
 * opt-motion-dpr-commit.mjs —— 运动期 DPR / 提交节流 / 手势暂停 的**合理性探针**（A/B）
 *
 * 这不是回归守卫：它不判断哪一个 arm 更好。它把每个机制的两种（或三种）配置
 * 放进**同一个固定场景**里，用真实阅读器代码执行，打印每个 arm 的数字与差值，
 * 并只断言「测量本身有效」：
 *   1. arm 真的到达了被测代码（单元级 arm check 有差异）；
 *   2. 每一帧的空白页都有写入者（在途渲染 / 挂起提交 / 待恢复队列），
 *      没有「无人负责的空白」；
 *   3. 所有指标都是有限数。
 * 任一机制的场景里测不出差异时，探针照常输出 0 差值（这本身就是结论：
 * 该机制在该场景下收益 ~0 → REMOVE-CANDIDATE），不会因此判失败。
 *
 * 方法（与 tests/flip-perf.mjs / reader-momentum.mjs / zoom-perf-probe.mjs 同套路）：
 *  - 从快照里的真实 src/ 读拼接源码（tests/_reader-source.mjs），整段装进
 *    new Function 沙箱，对 new 出来的 DocumentReaderManager 实例调用**真实方法**；
 *  - 只把「外部世界」（渲染线程、画布、定时器、时钟、可见性扫描）换成 mock；
 *  - 同一机制的多个 arm 共用同一个场景输入与同一个成本模型，唯一变量是被测机制；
 *  - S3/S4 的 arm 差异是方法体里的常量，按需在**内存里的源码文本**上做一次
 *    精确替换（不写任何文件，仓库 src/ 自始至终只读）。
 *
 * 机制与 arm：
 *   S1 运动期 DPR 上限（_DR_MOTION_DPR_MAX，clamp_motion）
 *      A=0.75（balanced/high）  A'=0.5（low）  B=关闭（0 → 不设上限）
 *   S2 运动后低密度保持（_DR_MOTION_DPR_HOLD_MS）+ hold 到期升清补扫
 *      A=150ms  B=0ms
 *   S3 48ms 全局提交节流 + 活动页直通（_pdf_commit_render_result 1119-1157）
 *      A=现状  B=无节流  C=有节流无直通
 *   S4 手势期渲染暂停窗口（_render_pause_until = now + 120）
 *      A=120ms  B=0ms
 *
 * 成本模型（固定、与 arm 无关，改它必须同时改这里的理由）：
 *  - 栅格化吞吐 PX_PER_FRAME = 2.0e6 设备像素/帧：1080p A4 全量 5.04M px
 *    → 3 帧、0.75x 2.84M → 2 帧、0.5x 1.26M → 1 帧。数量级取自真机整页
 *    栅格化「百毫秒级」的记录，只用于把像素数折算成帧数，不参与 arm 选择。
 *  - 一次完成的渲染 = 一次换帧/上传（S3 里再叠加真实的节流门）。
 *  - S4 的「主线程长任务代理」= 手势期内启动的栅格化设备像素数 / 1e6
 *    （栅格化在 worker，但它与合成共用 GPU/内存带宽；这是该机制要压的量）。
 *
 * 用法：node tests/opt-motion-dpr-commit.mjs        （< 120s，无网络、无 cargo）
 */

import { read_loadable_reader_source } from './_reader-source.mjs';

/* ════════════════════════════════════════════════════════════════════════
 * 源码装载：整段真实阅读器源码 → new Function 沙箱
 * ════════════════════════════════════════════════════════════════════════ */
const SRC = read_loadable_reader_source();

/** 在内存源码文本上做「恰好一次」替换；0 次或多次都当场炸（锚点漂移不可静默）。 */
function patch_source(src, from, to, label) {
    const n = src.split(from).length - 1;
    if (n !== 1) throw new Error(`variant patch "${label}": anchor appears ${n} times (must be exactly 1)`);
    return src.replace(from, to);
}

const STUBS = `
const InputSource = class {}, PinchZoomSourceV2 = class {}, ZoomWallDamper = class {};
const PINCH_IGNORE_NEW_FINGER_AFTER_MS = 100;
const DocumentReaderPageManager = class {};
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class {}, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
const create_hybrid_pipeline = () => null;
const create_outline_controller = () => null;
const open_trace = () => {}, open_trace_is_enabled = () => false;
`;

/**
 * 编译一个 arm 的 DocumentReaderManager。
 * @param {string} src_text - 已按 arm 打过补丁的拼接源码
 * @param {object} clock - 假时钟（提供 setTimeout / rAF）
 * @param {object} document_mock
 * @param {object} opts - { calc_tile_dpr }
 * @returns {{ Reader: Function, ImageBitmap: Function }}
 */
function load_reader(src_text, clock, document_mock, opts = {}) {
    const start = src_text.indexOf('const PDF_DPR_LADDER');
    const end = src_text.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0 || end <= start) throw new Error('找不到阅读器类边界');
    const body = src_text.slice(start, end);
    const calc_tile_dpr = opts.calc_tile_dpr
        || ((scale, o = {}) => {
            const role = o.role || 'active';
            return role === 'active' ? 2 : role === 'neighbor' ? 1.5 : 1;
        });
    const window_mock = {
        state: { fileList: [] },
        DRAW_CONFIG: {},
        innerWidth: 1920, innerHeight: 1080, devicePixelRatio: 1,
        ResolutionController: { mark_interaction() {}, calc_tile_dpr },
        requestIdleCallback: (cb) => { clock.idles.push(cb); return clock.idles.length; },
        cancelIdleCallback() {},
    };
    const fn = new Function(
        'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
        'requestIdleCallback', 'cancelIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
        STUBS + body + '\nreturn { DocumentReaderManager, ImageBitmap };');
    return fn(
        window_mock, document_mock, { now: () => clock.now },
        (cb) => clock.requestAnimationFrame(cb), (id) => clock.cancelAnimationFrame(id),
        (cb) => { clock.idles.push(cb); return clock.idles.length; }, () => {},
        (fn2, ms) => clock.setTimeout(fn2, ms), (id) => clock.clearTimeout(id),
        class ImageBitmap {
            constructor(w, h) { this.width = w; this.height = h; }
            close() { this.closed = true; }
        },
        async () => ({}),
        { getItem: () => null, setItem() {} },
        () => ({ getPropertyValue: () => '' }),
        function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        console,
        function Worker() {});
}

/* ════════════════════════════════════════════════════════════════════════
 * 假时钟：帧驱动（每帧 16.7ms：先跑到期定时器，再执行一批 rAF）
 * ════════════════════════════════════════════════════════════════════════ */
function make_clock(start = 1000) {
    const c = {
        now: start, idles: [], raf_calls: 0, timer_calls: 0,
        _timer_seq: 0, timers: new Map(),
        _raf_seq: 0, rafs: new Map(),
        setTimeout(fn, ms) {
            const id = ++c._timer_seq;
            c.timers.set(id, { id, due: c.now + Math.max(0, Number(ms) || 0), fn });
            return id;
        },
        clearTimeout(id) { c.timers.delete(id); },
        requestAnimationFrame(fn) { const id = ++c._raf_seq; c.rafs.set(id, fn); return id; },
        cancelAnimationFrame(id) { c.rafs.delete(id); },
        /** 推进一帧：到期定时器（含自我续期，最多 1000 次）→ 一批 rAF。 */
        frame() {
            c.now += 16.7;
            let fired = 0;
            for (;;) {
                let next = null;
                for (const t of c.timers.values()) {
                    if (t.due > c.now) continue;
                    if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
                }
                if (!next) break;
                if (++fired > 1000) throw new Error('假时钟不收敛：定时器无界自我续期');
                c.timers.delete(next.id);
                c.timer_calls++;
                next.fn();
            }
            const batch = [...c.rafs.values()];
            c.rafs.clear();
            c.raf_calls += batch.length;
            for (const cb of batch) cb();
            return fired;
        },
        advance_ms(ms) {
            const target = c.now + ms;
            while (c.now + 16.7 <= target) c.frame();
            c.now = target;
        },
    };
    return c;
}

/* ════════════════════════════════════════════════════════════════════════
 * 画布 / DOM mock（只计数，不假装真实渲染）
 * ════════════════════════════════════════════════════════════════════════ */
function make_canvas(counters) {
    let w = 0, h = 0;
    const ctx = {
        setTransform() {}, fillRect() {}, clearRect() {},
        drawImage() { counters.uploads++; },
    };
    return {
        style: {}, className: '', parentNode: null, __pooled: false,
        getContext(type) { return type === 'bitmaprenderer' ? null : ctx; },
        get width() { return w; },
        set width(v) { if (v !== w) { counters.reallocs++; w = v; } },
        get height() { return h; },
        set height(v) { if (v !== h) { counters.reallocs++; h = v; } },
        getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
        appendChild() {}, removeChild() {}, remove() {},
    };
}

function make_document(counters) {
    return {
        getElementById: () => null,
        createElement: () => make_canvas(counters),
        addEventListener() {}, body: { appendChild() {} }, activeElement: null,
    };
}

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景几何
 * ════════════════════════════════════════════════════════════════════════ */
const PAGE_CSS_W = 1888;                    // 1920 视口 - 32（_get_page_base_width）
const PAGE_ASPECT = 0.70710678;             // A4 竖版
const PAGE_CSS_H = PAGE_CSS_W / PAGE_ASPECT; // 2670
const PAGE_GAP = 16;
const VIEW_W = 1920, VIEW_H = 1080;
const PX_PER_FRAME = 2.0e6;                 // 固定吞吐模型（见头注释）

const page_top = (i) => i * (PAGE_CSS_H + PAGE_GAP);

function make_page(i, counters) {
    return {
        index: i, page_num: i + 1, render_mode: 'pdfjs',
        page_element: {
            style: { width: PAGE_CSS_W + 'px', height: Math.round(PAGE_CSS_H) + 'px' },
            clientWidth: PAGE_CSS_W, clientHeight: Math.round(PAGE_CSS_H),
            querySelector: () => null, appendChild() {}, prepend() {},
            getBoundingClientRect: () => ({ left: 0, top: 0, right: PAGE_CSS_W, bottom: PAGE_CSS_H, width: PAGE_CSS_W, height: PAGE_CSS_H }),
        },
        page_width: 595, page_height: 842, aspect_ratio: PAGE_ASPECT,
        pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        pdf_render_promise: null, pdf_render_inflight: null,
        pdf_canvas: make_canvas(counters),
        is_visible: false, stroke_history: [],
        _dr_commit_pending: false, _dr_placeholder_done: false, _dr_blank_rearm: 0,
        _dr_canvas_painted: false,
    };
}

/** 页面在 scroll_y 下是否与 1080 视口相交。 */
function page_visible(i, scroll_y) {
    const top = page_top(i), bottom = top + PAGE_CSS_H;
    return top < scroll_y + VIEW_H && bottom > scroll_y;
}

/* ════════════════════════════════════════════════════════════════════════
 * 运动世界：S1 / S2 / S4 共用的「真实决策 + 成本模型」
 * ════════════════════════════════════════════════════════════════════════ */
function make_motion_rig(src_text, opts = {}) {
    const clock = make_clock();
    const counters = { uploads: 0, reallocs: 0 };
    const document_mock = make_document(counters);
    const { DocumentReaderManager: Reader } = load_reader(src_text, clock, document_mock, opts);
    const r = new Reader();
    const pages = [];
    for (let i = 0; i < 40; i++) pages.push(make_page(i, counters));
    r.page_manager = { pages_list: pages, current_index: 10, get_page_count: () => pages.length };
    r._scroll_container = {
        clientWidth: VIEW_W, clientHeight: VIEW_H,
        getBoundingClientRect: () => ({ left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H }),
    };
    r._zoom_wrapper = {
        style: {}, scrollWidth: VIEW_W, scrollHeight: 40 * (PAGE_CSS_H + PAGE_GAP),
        getBoundingClientRect: () => ({ left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H }),
    };
    r._base_width_cache = PAGE_CSS_W;
    r._raster_max_dev_w = 2048;
    r._zoom_headroom = 1.5;
    r._render_host = { available: true, set_throttled() {} };
    r.is_open = true;
    r.dr_scale = 1;
    r.dr_cached_inv_scale = 1;
    r.active_page_index = 10;
    r._dr_last_transform = { x: 0, y: 0, scale: 1 };
    r._dr_mb_dom_cache = null; r._dr_mb_dom_time = 0; r._dr_mb_dom_dirty = true;
    r.dr_move_bound = { min_x: -100000, max_x: 0, min_y: -100000, max_y: 0 };
    r.dr_canvas_x = 0; r.dr_canvas_y = 0;
    r._page_positions = { total: 40 * (PAGE_CSS_H + PAGE_GAP), stale: false };
    r._dr_prev_visible = new Set();
    r._dr_flip_recent_until = 0;
    r._dr_flip_target = -1;
    r._dr_flip_anim_timer = null;
    r._dr_motion_dpr_until = 0;
    r._dr_motion_upgrade_timer = null;
    r._dr_is_zooming = false;
    r._dr_tile_init_queue = new Set();
    r._dr_tile_init_draining = false;
    r._recycle_worklist = [];
    r._texture_pressure_deferred = false;
    r._dr_arm_blank_sweep = () => {};
    r._check_page_visibility = () => {};
    return { r, pages, clock, counters };
}

/**
 * 一个成本模型世界。每个 arm 独立：在途渲染 / 已提交内容 / 统计全部按实例。
 * 所有 arm 共用同一套规则（唯一变量是被测机制对真实决策的影响）。
 */
function make_motion_world(rig) {
    const { r, pages, clock } = rig;
    const world = {
        inflight: new Map(),          // page -> { dpr, frames, elapsed, pixels, kind }
        render_counts: new Map(),     // page -> 启动的栅格化次数
        first_content: new Map(),     // page -> 首次有内容的时刻
        starts: [],                   // { i, dpr, kind, t }
        raster_px: 0, wasted_px: 0,
        blank_frames: 0, blank_without_writer: 0, low_res_frames: 0,
        scans: 0, uploads: 0,
        scroll_y: 0,
        visible: new Set(),
        hidden: new Set(),            // 场景强制离场（不移动世界，避免连带新页）
        pending_resume: new Set(),    // 暂停期无可发起渲染、等恢复补扫的页
    };
    const full_target = (i) => {
        const saved = r._DR_MOTION_DPR_MAX;
        r._DR_MOTION_DPR_MAX = 0;
        const want = r._pdf_desired_render_params(i, pages[i], false);
        r._DR_MOTION_DPR_MAX = saved;
        return want.target_dpr;
    };
    world.full_target = full_target;

    const start = (i, dpr, kind) => {
        const px = (PAGE_CSS_W * dpr) * ((PAGE_CSS_W * dpr) / PAGE_ASPECT);
        const frames = Math.max(1, Math.ceil(px / PX_PER_FRAME));
        world.inflight.set(i, { dpr, frames, elapsed: 0, pixels: px, kind });
        world.raster_px += px;
        world.render_counts.set(i, (world.render_counts.get(i) || 0) + 1);
        world.starts.push({ i, dpr, kind, t: clock.now });
    };

    /** 一帧的请求决策：真实 _pdf_desired_render_params / _dr_renders_paused / _dr_flip_target。 */
    world.request_pass = () => {
        for (const i of world.visible) {
            const pd = pages[i];
            const want = r._pdf_desired_render_params(i, pd, false);
            const infl = world.inflight.get(i);
            const have_dpr = infl ? infl.dpr : (pd.pdf_render_dpr || 0);
            const have_w = infl ? PAGE_CSS_W : (pd.pdf_render_css_width || 0);
            const need_sharp = have_w !== want.css_w || have_dpr < want.target_dpr - 1e-3;
            if (!need_sharp) { world.pending_resume.delete(i); continue; }
            const paused = r._dr_renders_paused();
            if (infl) {
                if (paused) continue;
                // force 接管：真实代码取消旧任务，已投入的栅格化作废
                world.wasted_px += infl.pixels * (infl.elapsed / Math.max(1, infl.frames));
                world.inflight.delete(i);
                start(i, want.target_dpr, 'force');
                continue;
            }
            // 与 _on_page_visible 的占位分支同条件（简化：忽略挂起提交的额外守卫）
            const wants_quick_preview = paused || r._dr_flip_target === i;
            const prior_render = (pd.pdf_render_dpr || 0) > 0;
            if (wants_quick_preview && (!prior_render || paused) && !pd.pdf_render_css_width
                && !pd._dr_placeholder_done) {
                pd._dr_placeholder_done = true;
                start(i, 0.5, 'placeholder');
            } else if (!paused) {
                start(i, want.target_dpr, 'real');
            } else {
                world.pending_resume.add(i);   // 有写入者：恢复补扫
            }
        }
    };

    /** 每帧：推进在途渲染 → 更新可见性 → 请求 → 统计。 */
    world.frame = (scroll_y, opts = {}) => {
        if (scroll_y != null) world.scroll_y = scroll_y;
        if (opts.gesture) {
            r._dr_mark_render_gesture();
            r._pdf_motion_dpr_active();       // 手势帧会续期 hold（真实调用点）
        }
        for (const [i, job] of [...world.inflight]) {
            job.elapsed++;
            if (job.elapsed < job.frames) continue;
            world.inflight.delete(i);
            const pd = pages[i];
            pd.pdf_render_css_width = PAGE_CSS_W;
            pd.pdf_render_dpr = job.dpr;
            pd._dr_placeholder_done = false;
            if (!world.first_content.has(i)) world.first_content.set(i, clock.now);
            world.uploads++;
        }
        world.visible = new Set();
        for (let i = 0; i < pages.length; i++) {
            const vis = page_visible(i, world.scroll_y) && !world.hidden.has(i);
            pages[i].is_visible = vis;
            if (vis) world.visible.add(i);
        }
        r.active_page_index = Math.max(0, Math.floor((world.scroll_y + VIEW_H / 2) / (PAGE_CSS_H + PAGE_GAP)));
        world.request_pass();
        for (const i of world.visible) {
            const pd = pages[i];
            const has = (pd.pdf_render_dpr || 0) > 0;
            if (!has) {
                world.blank_frames++;
                if (!world.inflight.has(i) && !world.pending_resume.has(i)) world.blank_without_writer++;
            } else if (pd.pdf_render_dpr < full_target(i) - 1e-3) {
                world.low_res_frames++;
            }
        }
    };

    /** 恢复补扫（真实 _dr_on_render_resume 的调用点由场景决定）：计一次扫描。 */
    world.scan = () => { world.scans++; world.request_pass(); };

    world.summary = () => ({
        raster_px: Math.round(world.raster_px),
        wasted_px: Math.round(world.wasted_px),
        starts: world.starts.length,
        uploads: world.uploads,
        blank_frames: world.blank_frames,
        blank_without_writer: world.blank_without_writer,
        low_res_frames: world.low_res_frames,
        scans: world.scans,
        double_raster_pages: [...world.render_counts.values()].filter((n) => n >= 2).length,
        max_renders_one_page: Math.max(0, ...world.render_counts.values()),
    });
    return world;
}

/* ════════════════════════════════════════════════════════════════════════
 * 共享窗口场景（S1 用 cap 做变量，S2 用 hold 做变量）
 *
 * 时间线（固定输入）：
 *   0            第 10 页已清晰可见；第 11 页在视口下方
 *   10 帧手势     _dr_mark_render_gesture（真实）
 *   128ms 静默    恢复定时器到期 → _dr_on_render_resume（真实）
 *   恢复那一刻     第 11 页进入视口（此前从未可见 → 没有占位、没有内容）
 *   再 6 帧手势    hold 窗口被重新续期
 *   停稳 40 帧     期间可让第 11 页离场（leave 变体）
 *
 * 指标：第 11 页首次渲染的 DPR、渲染次数、总栅格化像素、低清帧、250/400ms
 *       清晰度、扫描次数。
 * ════════════════════════════════════════════════════════════════════════ */
function scenario_window({ cap, hold, page_leaves = false }) {
    const rig = make_motion_rig(SRC);
    const { r, clock, pages } = rig;
    r._DR_MOTION_DPR_MAX = cap;
    r._DR_MOTION_DPR_HOLD_MS = hold;
    const world = make_motion_world(rig);
    r._check_page_visibility = () => world.scan();
    r._dr_flush_deferred_commits = () => {};
    r._dr_drain_tile_init_queue = () => {};

    let scroll = page_top(10);
    world.scroll_y = scroll;
    pages[10].pdf_render_css_width = PAGE_CSS_W;
    pages[10].pdf_render_dpr = 1;
    world.frame(scroll);

    for (let f = 0; f < 10; f++) { world.frame(null, { gesture: true }); clock.frame(); }

    const resume_frame = Math.ceil(128 / 16.7);
    for (let f = 0; f < resume_frame; f++) { world.frame(null); clock.frame(); }
    scroll = page_top(11) - VIEW_H + 200;   // 第 11 页露出 200px
    const starts_before_resume = world.starts.length;
    // 先让这一帧的可见性/请求决策按新位置跑一遍（真实 transform rAF 同样会扫），
    // 再走真实的恢复入口（它负责武装 hold 到期的升清补扫）。
    world.frame(scroll);
    r._dr_on_render_resume();               // 真实恢复入口（内部调 scan）
    const t_resume = clock.now;
    const first_start = world.starts[starts_before_resume] || null;

    for (let f = 0; f < 6; f++) { world.frame(null, { gesture: true }); clock.frame(); }

    let sharp_250 = null, sharp_400 = null;
    for (let f = 0; f < 40; f++) {
        if (page_leaves && f === 6) world.hidden.add(11);
        world.frame(null);
        clock.frame();
        const ms = clock.now - t_resume;
        const snap = () => pages[11].is_visible === false ? null
            : +((pages[11].pdf_render_dpr || 0) / world.full_target(11)).toFixed(3);
        if (ms >= 250 && sharp_250 === null) sharp_250 = snap();
        if (ms >= 400 && sharp_400 === null) sharp_400 = snap();
    }
    const s = world.summary();
    return {
        ...s,
        cap, hold, page_leaves,
        raf_calls: clock.raf_calls,
        timer_calls: clock.timer_calls,
        first_content_ms: world.first_content.has(11) ? Math.round(world.first_content.get(11) - t_resume) : null,
        first_render_dpr: first_start ? +first_start.dpr.toFixed(3) : 0,
        first_render_kind: first_start ? first_start.kind : '-',
        page11_renders: world.render_counts.get(11) || 0,
        sharpness_250ms: sharp_250,
        sharpness_400ms: sharp_400,
    };
}

/* ════════════════════════════════════════════════════════════════════════
 * S3：48ms 全局提交节流 + 活动页直通
 *
 * 固定提交流：12 条渲染结果在 88ms 内完成（每 8ms 一条），5 个可见页
 * （活动页 5，邻页 3/4/6/7），同一页会重复完成（新结果取代旧结果）。
 * 每条都真实走 _pdf_commit_render_result；被挂起的任务由真实
 * _dr_flush_deferred_commits 按帧回贴。
 * 指标：100ms 窗口内最大上传数、活动页最大提交延迟、邻页最大延迟、空白帧。
 * ════════════════════════════════════════════════════════════════════════ */
function make_commit_arm(arm) {
    let src = SRC;
    if (arm === 'B') {
        src = patch_source(src,
            'now_ms - (this._dr_last_full_commit_at || 0) < 48',
            'now_ms - (this._dr_last_full_commit_at || 0) < 0', 'no throttle');
        src = patch_source(src,
            'static get _DR_COMMIT_THROTTLE_MS() { return 48; }',
            'static get _DR_COMMIT_THROTTLE_MS() { return 0; }', 'flush spacing');
    } else if (arm === 'C') {
        src = patch_source(src,
            'if (!is_active_real && now_ms - (this._dr_last_full_commit_at || 0) < 48) {',
            'if (now_ms - (this._dr_last_full_commit_at || 0) < 48) {', 'no active bypass');
    }
    const clock = make_clock();
    const counters = { uploads: 0, reallocs: 0, cache_puts: 0 };
    const document_mock = make_document(counters);
    const { DocumentReaderManager: Reader, ImageBitmap } = load_reader(src, clock, document_mock, { calc_tile_dpr: () => 1 });
    const r = new Reader();
    const pages = [];
    for (let i = 0; i < 24; i++) {
        const pd = make_page(i, counters);
        pd.page_element.style = { width: '800px', height: Math.round(800 / PAGE_ASPECT) + 'px' };
        pd.is_visible = i >= 3 && i <= 7;
        pages.push(pd);
    }
    r.page_manager = { pages_list: pages, current_index: 5, get_page_count: () => pages.length };
    r._scroll_container = { clientWidth: 1920, clientHeight: 1080 };
    r._base_width_cache = 800;
    r._raster_max_dev_w = 2048;
    r._zoom_headroom = 1.5;
    r._render_host = { available: true, set_throttled() {} };
    r.is_open = true;
    r.dr_scale = 1;
    r.active_page_index = 5;
    r._pending_first_render = false;
    r._open_prerender_locked = false;
    r._dr_last_full_commit_at = -1e9;
    r._bitmap_cache_max_bytes = 256 * 1024 * 1024;
    r._bitmap_cache_put = (i, bmp) => { counters.cache_puts++; try { bmp?.close?.(); } catch (_) {} return true; };
    r._bitmap_cache_get = () => null;
    r._bitmap_cache_peek = () => null;
    r._bitmap_cache_clear = () => {};
    r._note_render_success = () => {};
    r._resize_page_layout = () => {};
    return { r, pages, clock, counters, ImageBitmap };
}

/** 真实提交一次；返回是否当场上屏（drawImage 计数增加）。 */
function commit_once(rig, page, is_prerender) {
    const { r, pages, counters, ImageBitmap } = rig;
    const pd = pages[page];
    pd.pdf_render_seq = (pd.pdf_render_seq || 0) + 1;
    const bmp = new ImageBitmap(800, 1131);
    const before = counters.uploads;
    r._pdf_commit_render_result(page, pd, bmp, 800, 1131, 800, 1,
        pd.pdf_render_seq, is_prerender, true, false);
    return counters.uploads > before;
}

function scenario_s3(arm) {
    const rig = make_commit_arm(arm);
    const { r, pages, clock, counters } = rig;
    const order = [3, 4, 5, 6, 7, 3, 4, 5, 6, 7, 4, 6];
    const jobs = order.map((page, k) => ({ page, due: k * 8 }));
    const pending = new Map();          // page -> 到达时刻
    const uploads = [];                 // { page, t }
    let active_latency = 0, neighbour_latency = 0;
    const blank = { frames: 0, without_writer: 0 };

    const orig = r._pdf_commit_render_result.bind(r);
    r._pdf_commit_render_result = (...args) => {
        const page = args[0];
        const before = counters.uploads;
        const ret = orig(...args);
        if (counters.uploads > before) {
            const lat = clock.now - (pending.get(page) ?? clock.now);
            pending.delete(page);
            uploads.push({ page, t: clock.now });
            if (page === r.active_page_index) active_latency = Math.max(active_latency, lat);
            else neighbour_latency = Math.max(neighbour_latency, lat);
        } else {
            pending.set(page, clock.now);
        }
        return ret;
    };

    let j = 0;
    const frames = 60;
    for (let f = 0; f < frames; f++) {
        while (j < jobs.length && jobs[j].due <= f * 16.7) {
            const job = jobs[j++];
            commit_once(rig, job.page, job.page !== r.active_page_index);
        }
        clock.frame();
        for (let i = 3; i <= 7; i++) {
            const pd = pages[i];
            if ((pd.pdf_render_dpr || 0) > 0) continue;
            blank.frames++;
            const has_writer = pending.has(i) || jobs.slice(j).some((jb) => jb.page === i);
            if (!has_writer) blank.without_writer++;
        }
    }
    const buckets = new Map();
    for (const u of uploads) {
        const b = Math.floor(u.t / 100);
        buckets.set(b, (buckets.get(b) || 0) + 1);
    }
    return {
        arm,
        uploads: counters.uploads,
        uploads_per_100ms_max: Math.max(0, ...buckets.values()),
        active_max_latency_ms: Math.round(active_latency),
        neighbour_max_latency_ms: Math.round(neighbour_latency),
        blank_frames: blank.frames,
        blank_without_writer: blank.without_writer,
        reallocs: counters.reallocs,
        cache_puts: counters.cache_puts,
    };
}

/* ════════════════════════════════════════════════════════════════════════
 * S4：手势期渲染暂停窗口
 *
 * 30 帧拖拽手势（每帧 200px，第 11/12 页先后进入视口）；arm A 的窗口
 * 120ms（现状），arm B 为 0ms（源码常量在内存里替换）。
 * 指标：手势期内启动的真实渲染数、手势期内全部栅格化像素、
 *       手势结束后到全部清晰的时间、空白帧、长任务代理（Mpx）。
 * ════════════════════════════════════════════════════════════════════════ */
function scenario_s4(arm) {
    const src = arm === 'B'
        ? patch_source(SRC, 'this._render_pause_until = now + 120;',
            'this._render_pause_until = now + 0;', 'gesture pause window')
        : SRC;
    const rig = make_motion_rig(src);
    const { r, clock } = rig;
    r._DR_MOTION_DPR_MAX = 0.75;
    const world = make_motion_world(rig);
    r._check_page_visibility = () => world.scan();
    r._dr_flush_deferred_commits = () => {};
    r._dr_drain_tile_init_queue = () => {};
    let scroll = page_top(10);
    world.scroll_y = scroll;
    world.frame(scroll);

    const GESTURE_FRAMES = 30;
    let mid_gesture_real = 0, mid_gesture_px = 0;
    for (let f = 0; f < GESTURE_FRAMES; f++) {
        scroll += 200;
        const before = world.starts.length;
        world.frame(scroll, { gesture: true });
        for (const s of world.starts.slice(before)) {
            const px = (PAGE_CSS_W * s.dpr) * ((PAGE_CSS_W * s.dpr) / PAGE_ASPECT);
            mid_gesture_px += px;
            if (s.kind === 'real') mid_gesture_real++;
        }
        clock.frame();
    }
    const gesture_end = clock.now;
    let sharp_at = null;
    for (let f = 0; f < 40; f++) {
        world.frame(null);
        clock.frame();
        if (sharp_at === null && world.inflight.size === 0
            && [...world.visible].every((i) => rig.pages[i].pdf_render_dpr >= world.full_target(i) - 1e-3)) {
            sharp_at = clock.now - gesture_end;
        }
    }
    const s = world.summary();
    return {
        ...s,
        arm,
        mid_gesture_real_renders: mid_gesture_real,
        mid_gesture_raster_px: Math.round(mid_gesture_px),
        long_task_proxy_mpx: +(mid_gesture_px / 1e6).toFixed(2),
        time_to_sharp_ms: sharp_at === null ? null : Math.round(sharp_at),
    };
}

/* ════════════════════════════════════════════════════════════════════════
 * arm check：证明 arm 参数真的到达被测代码（与场景无关的单元级差异）
 * ════════════════════════════════════════════════════════════════════════ */
function arm_check_s1() {
    const out = {};
    for (const cap of [0.75, 0.5, 0]) {
        const rig = make_motion_rig(SRC);
        const { r, pages } = rig;
        r._DR_MOTION_DPR_MAX = cap;
        r._dr_mark_render_gesture();
        out[cap] = r._pdf_desired_render_params(10, pages[10], false).target_dpr;
    }
    return out;
}

function arm_check_s2() {
    const out = {};
    for (const hold of [150, 0]) {
        const rig = make_motion_rig(SRC);
        const { r, clock } = rig;
        r._DR_MOTION_DPR_HOLD_MS = hold;
        r._dr_mark_render_gesture();
        r._pdf_motion_dpr_active();   // 手势帧的续期调用（真实调用点）
        // 越过 120ms 暂停窗口 1ms：恢复定时器（~128ms）会按设计清掉 hold，
        // 再晚就只是在测恢复之后的状态，而不是 hold 本身。
        clock.advance_ms(121);
        out[hold] = r._pdf_motion_dpr_active();
    }
    return out;
}

function arm_check_s3() {
    const out = {};
    for (const arm of ['A', 'B', 'C']) {
        const rig = make_commit_arm(arm);
        const { r, clock } = rig;
        r._dr_last_full_commit_at = clock.now;
        commit_once(rig, 3, true);   // 邻页：A/C 挂起，B 直通
        out[arm] = r._deferred_commits.size;
    }
    return out;
}

function arm_check_s4() {
    const out = {};
    for (const arm of ['A', 'B']) {
        const src = arm === 'B'
            ? patch_source(SRC, 'this._render_pause_until = now + 120;',
                'this._render_pause_until = now + 0;', 'gesture pause window')
            : SRC;
        const rig = make_motion_rig(src);
        rig.r._dr_mark_render_gesture();
        out[arm] = rig.r._dr_renders_paused();
    }
    return out;
}

/* ════════════════════════════════════════════════════════════════════════
 * 汇总与决策表
 * ════════════════════════════════════════════════════════════════════════ */
function pct(a, b) {
    if (!(b > 0)) return a === b ? '0%' : 'n/a';
    const d = (a - b) / b * 100;
    return (d >= 0 ? '+' : '') + d.toFixed(1) + '%';
}

/** 两个可能为 null 的指标之差：任一缺失就输出 n/a（不伪造 0）。 */
function delta(a, b, unit = '') {
    if (typeof a !== 'number' || typeof b !== 'number') return 'n/a';
    return (a - b) + unit;
}

function main() {
    const t_start = Date.now();
    const validity = [];
    const check = (label, cond, detail = '') => validity.push({ label, ok: !!cond, detail });
    /** 结构有效性：所有数值型指标都是有限数（NaN/Infinity 会让差值失去意义）。 */
    const check_finite = (label, arms) => {
        const bad = [];
        for (const [arm, m] of Object.entries(arms)) {
            for (const [k, v] of Object.entries(m)) {
                if (typeof v === 'number' && !Number.isFinite(v)) bad.push(arm + '.' + k + '=' + v);
            }
        }
        check(label, bad.length === 0, bad.join(', '));
    };
    const rows = [];

    /* ---------------- S1 ---------------- */
    const s1 = { 0.75: scenario_window({ cap: 0.75, hold: 150 }), 0.5: scenario_window({ cap: 0.5, hold: 150 }), 0: scenario_window({ cap: 0, hold: 150 }) };
    const s1check = arm_check_s1();
    check('S1 arm 到达代码：0.75 / 0.5 / off 的目标 DPR 各不相同',
        s1check[0.75] === 0.75 && s1check[0.5] === 0.5 && s1check[0] === 1, JSON.stringify(s1check));
    check('S1 无无写入者的空白帧', Object.values(s1).every((x) => x.blank_without_writer === 0));
    check_finite('S1 指标均为有限数', s1);
    rows.push({
        mechanism: 'S1 运动期 DPR 上限（0.75x / 0.5x / off，hold 固定 150ms）',
        arms: Object.entries(s1).map(([cap, m]) =>
            `${cap === '0' ? 'off' : cap + 'x'}: firstRender=${m.first_render_dpr}(${m.first_render_kind}) renders=${m.page11_renders} raster=${m.raster_px}px lowRes=${m.low_res_frames} firstContent=${m.first_content_ms}ms sharp250=${m.sharpness_250ms} sharp400=${m.sharpness_400ms}`).join(' | '),
        benefit: '首次渲染像素 0.75x vs off = ' + pct(s1[0.75].first_render_dpr ** 2, s1[0].first_render_dpr ** 2)
            + '；总像素 0.75x vs off = ' + pct(s1[0.75].raster_px, s1[0].raster_px),
        cost: '双栅格页 0.75x=' + s1[0.75].double_raster_pages + ' off=' + s1[0].double_raster_pages
            + '；低清帧 0.75x=' + s1[0.75].low_res_frames + ' off=' + s1[0].low_res_frames,
        verdict: s1[0.75].raster_px > s1[0].raster_px
            ? 'REMOVE-CANDIDATE' : 'INVESTIGATE',
    });

    /* ---------------- S2 ---------------- */
    const s2 = {
        stay_A: scenario_window({ cap: 0.75, hold: 150 }), stay_B: scenario_window({ cap: 0.75, hold: 0 }),
        leave_A: scenario_window({ cap: 0.75, hold: 150, page_leaves: true }), leave_B: scenario_window({ cap: 0.75, hold: 0, page_leaves: true }),
    };
    const s2check = arm_check_s2();
    check('S2 arm 到达代码：+121ms（暂停窗口刚过）时 hold 150 仍运动、hold 0 已结束',
        s2check[150] === true && s2check[0] === false, JSON.stringify(s2check));
    check('S2 无无写入者的空白帧', Object.values(s2).every((x) => x.blank_without_writer === 0));
    check_finite('S2 指标均为有限数', s2);
    rows.push({
        mechanism: 'S2 低密度保持 hold（150ms / 0ms，cap 固定 0.75x）',
        arms: Object.entries(s2).map(([k, m]) =>
            `${k}: double=${m.double_raster_pages} raster=${m.raster_px}px firstContent=${m.first_content_ms}ms sharp250=${m.sharpness_250ms} sharp400=${m.sharpness_400ms} scans=${m.scans} raf=${m.raf_calls} timer=${m.timer_calls}`).join(' | '),
        benefit: 'leave 场景总像素 hold150 vs hold0 = ' + pct(s2.leave_A.raster_px, s2.leave_B.raster_px)
            + '；stay 场景 = ' + pct(s2.stay_A.raster_px, s2.stay_B.raster_px),
        cost: 'stay 双栅格页 hold150=' + s2.stay_A.double_raster_pages + ' hold0=' + s2.stay_B.double_raster_pages
            + '；250ms 清晰度 ' + s2.stay_A.sharpness_250ms + ' vs ' + s2.stay_B.sharpness_250ms
            + '；rAF 回调 hold150=' + s2.stay_A.raf_calls + ' hold0=' + s2.stay_B.raf_calls
            + '；定时器回调 hold150=' + s2.stay_A.timer_calls + ' hold0=' + s2.stay_B.timer_calls,
        verdict: (s2.leave_A.raster_px < s2.leave_B.raster_px * 0.9 && s2.stay_A.raster_px <= s2.stay_B.raster_px * 1.1)
            ? 'KEEP' : 'INVESTIGATE',
    });

    /* ---------------- S3 ---------------- */
    const s3 = { A: scenario_s3('A'), B: scenario_s3('B'), C: scenario_s3('C') };
    const s3check = arm_check_s3();
    check('S3 arm 到达代码：邻页在 A/C 挂起、B 直通',
        s3check.A === 1 && s3check.B === 0 && s3check.C === 1, JSON.stringify(s3check));
    check('S3 无无写入者的空白帧', Object.values(s3).every((x) => x.blank_without_writer === 0));
    check('S3 邻页节流确实生效：A 的邻页最大延迟 > 0',
        s3.A.neighbour_max_latency_ms > 0, String(s3.A.neighbour_max_latency_ms));
    check_finite('S3 指标均为有限数', s3);
    rows.push({
        mechanism: 'S3 48ms 提交节流 + 活动页直通（A 现状 / B 无节流 / C 无直通）',
        arms: Object.entries(s3).map(([k, m]) =>
            `${k}: uploads=${m.uploads} per100ms=${m.uploads_per_100ms_max} activeLat=${m.active_max_latency_ms}ms nbrLat=${m.neighbour_max_latency_ms}ms blank=${m.blank_frames}`).join(' | '),
        benefit: '活动页最大延迟 C−A = ' + (s3.C.active_max_latency_ms - s3.A.active_max_latency_ms) + 'ms'
            + '；100ms 上传峰值 A→B = ' + (s3.B.uploads_per_100ms_max - s3.A.uploads_per_100ms_max),
        cost: '邻页最大延迟 A−B = ' + (s3.A.neighbour_max_latency_ms - s3.B.neighbour_max_latency_ms) + 'ms',
        verdict: s3.A.active_max_latency_ms < s3.C.active_max_latency_ms
            && s3.B.uploads_per_100ms_max > s3.A.uploads_per_100ms_max ? 'KEEP' : 'INVESTIGATE',
    });

    /* ---------------- S4 ---------------- */
    const s4 = { A: scenario_s4('A'), B: scenario_s4('B') };
    const s4check = arm_check_s4();
    check('S4 arm 到达代码：手势帧后 120ms 窗口暂停、0ms 窗口不暂停',
        s4check.A === true && s4check.B === false, JSON.stringify(s4check));
    check('S4 无无写入者的空白帧', Object.values(s4).every((x) => x.blank_without_writer === 0));
    check_finite('S4 指标均为有限数', s4);
    rows.push({
        mechanism: 'S4 手势期渲染暂停窗口（120ms / 0ms）',
        arms: Object.entries(s4).map(([k, m]) =>
            `${k}: midRealRenders=${m.mid_gesture_real_renders} midPx=${m.mid_gesture_raster_px} blank=${m.blank_frames} timeToSharp=${m.time_to_sharp_ms}ms`).join(' | '),
        benefit: '手势期栅格化像素 A→B = ' + (s4.B.mid_gesture_raster_px - s4.A.mid_gesture_raster_px) + 'px',
        cost: '到全清晰时间 A−B = ' + delta(s4.A.time_to_sharp_ms, s4.B.time_to_sharp_ms, 'ms')
            + '；空白帧 A−B = ' + delta(s4.A.blank_frames, s4.B.blank_frames),
        verdict: 'INVESTIGATE',
    });

    /* ---------------- 输出 ---------------- */
    const failed = validity.filter((v) => !v.ok);
    console.log('\n=== opt-motion-dpr-commit：合理性探针（A/B）===');
    for (const v of validity) console.log((v.ok ? 'VALID   ' : 'INVALID ') + v.label + (v.detail ? '   ' + v.detail : ''));
    console.log('\n机制 | 各 arm 数字 | 收益差 | 成本差 | 判定');
    for (const row of rows) {
        console.log('\n' + row.mechanism);
        console.log('  arms   : ' + row.arms);
        console.log('  benefit: ' + row.benefit);
        console.log('  cost   : ' + row.cost);
        console.log('  verdict: ' + row.verdict);
    }
    console.log('\n耗时 ' + (Date.now() - t_start) + 'ms');
    if (failed.length) {
        console.log('测量无效 ' + failed.length + ' 项：' + failed.map((v) => v.label).join('；'));
        process.exit(1);
    }
    console.log('测量有效（只断言结构有效性，不判 winner）。');
}

main();
