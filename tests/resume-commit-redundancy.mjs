/**
 * resume-commit-redundancy.mjs —— 手势恢复 / 挂起提交周边「重复渲染与提交」的执行型探针
 *
 * 目的：不是守卫，而是**测量**。每条 CLAIM 描述一处可疑的重复工作，探针把真实的
 * DocumentReaderManager 装进沙箱、调用真实方法，用一个「正确行为」的期望值对照实测：
 *
 *   CLAIM ... | measured=… expected=… | CONFIRMED      → 实测与正确行为不符，冗余成立
 *   CLAIM ... | measured=… expected=… | NOT-CONFIRMED  → 实测等于正确行为，冗余不成立
 *
 * 断言的是**正确行为**（expected），因此在当前代码上 CONFIRMED 的条目必然 FAIL；
 * 进程退出码非零当且仅当至少一条断言失败。测量的都是「操作次数」，不是墙钟时间。
 *
 * 本文件只读 src/：唯一输入是仓库里的真实源码，不修改任何产品源码。
 *
 * 用法：node tests/resume-commit-redundancy.mjs
 */
import { read_loadable_reader_source } from './_reader-source.mjs';

const SRC = read_loadable_reader_source();

console.log('legend: CONFIRMED = redundancy reproduced (measured != expected correct value); '
    + 'NOT-CONFIRMED = correct behaviour held');

/* ═══════════════════════ 结果记账 ═══════════════════════ */
let assertions = 0, failures = 0;

function fmt(v) {
    if (typeof v === 'string') return v;
    return JSON.stringify(v);
}

function section(title) {
    console.log('\n=== ' + title + ' ===');
}

function newChecks() {
    const list = [];
    list.add = (k, measured, expected) => {
        list.push({ k, measured, expected });
        assertions++;
        const ok = Object.is(measured, expected);
        if (!ok) failures++;
        console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${k}: measured=${fmt(measured)} expected=${fmt(expected)}`);
        return ok;
    };
    return list;
}

function reportClaim(id, name, checks) {
    const confirmed = checks.some((c) => !Object.is(c.measured, c.expected));
    console.log(
        `CLAIM ${id} ${name} | measured=${checks.map((c) => c.k + '=' + fmt(c.measured)).join(' ')}` +
        ` expected=${checks.map((c) => c.k + '=' + fmt(c.expected)).join(' ')}` +
        ` | ${confirmed ? 'CONFIRMED' : 'NOT-CONFIRMED'}`);
    return confirmed;
}

/** 有超时的等待：绝不让一个永不 settle 的 promise 把探针挂死（空事件循环会静默退出 0）。 */
function settle(promise, ms = 1500) {
    return Promise.race([
        Promise.resolve(promise),
        new Promise((_, reject) => setTimeout(() => reject(new Error('probe timeout after ' + ms + 'ms')), ms)),
    ]);
}

/** 有限次微任务让路：真实 async 方法在第一个 await 之后才会走到下一段同步代码
 *  （例如渲染线程的 ensure_document → render）。循环次数有界，不会挂死。 */
async function flushMicrotasks(times = 25) {
    for (let i = 0; i < times; i++) await Promise.resolve();
}

/* ═══════════════════════ 沙箱：真实类 + 外部世界桩 ═══════════════════════ */

class ProbeBitmap {
    constructor(w = 100, h = 100) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}

function makeCanvas({ width = 0, height = 0 } = {}) {
    return {
        className: '', style: {}, width, height, parentNode: null, __vp_default_canvas: false,
        getContext: () => ({
            setTransform() {}, drawImage() {}, fillRect() {},
            isContextLost: () => false,
        }),
        setAttribute() {}, appendChild() {}, remove() {},
        querySelector: () => null,
    };
}

function makePageElement({ width = '800px', height = '1132px' } = {}) {
    const children = [];
    const el = {
        style: { width, height },
        children,
        appendChild(c) { children.push(c); c.parentNode = el; return c; },
        prepend(c) { children.unshift(c); c.parentNode = el; return c; },
        replaceChild(n, o) {
            const i = children.indexOf(o);
            if (i >= 0) children[i] = n; else children.push(n);
            n.parentNode = el;
            return o;
        },
        removeChild(c) { const i = children.indexOf(c); if (i >= 0) children.splice(i, 1); },
        querySelector() { return null; },
    };
    return el;
}

function makePage(index, extra = {}) {
    return {
        index,
        page_num: index + 1,
        render_mode: 'pdfjs',
        is_visible: true,
        page_element: makePageElement(),
        pdf_canvas: makeCanvas({ width: 800, height: 1132 }),
        pdf_render_css_width: 0,
        pdf_render_dpr: 0,
        pdf_render_seq: 0,
        pdf_render_promise: null,
        pdf_render_inflight: null,
        pdf_render_task: null,
        pdf_render_task_promise: null,
        _dr_commit_pending: false,
        _dr_placeholder_done: false,
        _dr_render_worker_active: false,
        _dr_canvas_painted: true,
        _vis_key: null,
        stroke_history: [],
        is_tiles_initialized: true,
        tile_renderer: null,
        page_width: 595,
        page_height: 842,
        aspect_ratio: 595 / 842,
        ...extra,
    };
}

/**
 * 每个 claim 一套独立环境：真实 DocumentReaderManager 类 + 注入的时钟/定时器/rAF/rIC。
 * 时钟是手动的（clock.t），因此「128ms 后」「250ms 内」都可精确推进，不依赖墙钟。
 */
function makeEnv({ tile_dpr = 1.25 } = {}) {
    const clock = { t: 1000 };
    const perf = { now: () => clock.t };

    let timerSeq = 0;
    const timers = new Map();
    const setTimeoutFn = (fn, ms) => {
        const id = ++timerSeq;
        timers.set(id, { fn, at: clock.t + (Math.max(0, ms) || 0) });
        return id;
    };
    const clearTimeoutFn = (id) => { timers.delete(id); };

    let rafSeq = 0;
    const rafs = new Map();
    const raf = (fn) => { const id = ++rafSeq; rafs.set(id, fn); return id; };
    const cancelRaf = (id) => { rafs.delete(id); };

    const idles = [];
    const idleCb = (fn) => { idles.push(fn); return idles.length; };

    const windowObj = {
        state: { fileList: [] }, DRAW_CONFIG: {}, innerWidth: 1600, innerHeight: 900,
        ResolutionController: {
            mark_interaction() {},
            calc_tile_dpr: () => tile_dpr,
        },
        requestIdleCallback: idleCb,
    };

    const documentObj = {
        getElementById: () => null,
        createElement(tag) {
            if (tag === 'canvas') return makeCanvas();
            return { style: {}, appendChild() {}, getContext() { return {}; } };
        },
        addEventListener() {}, body: { appendChild() {} }, activeElement: null,
    };

    const readerConsole = {
        log() {}, info() {}, debug() {},
        warn: (...a) => console.warn('[src]', ...a),
        error: (...a) => console.error('[src]', ...a),
    };

    const stubs = `
const InputSource = class {}, PinchZoomSourceV2 = class {}, ZoomWallDamper = class {};
const DocumentReaderPageManager = class {};
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class {}, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
`;
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('resume-commit-redundancy: 找不到 reader 类边界');

    const Reader = new Function(
        'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
        'requestIdleCallback', 'setTimeout', 'clearTimeout', 'ImageBitmap', 'createImageBitmap',
        'localStorage', 'getComputedStyle', 'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
        stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;'
    )(
        windowObj, documentObj, perf, raf, cancelRaf, idleCb, setTimeoutFn, clearTimeoutFn,
        ProbeBitmap, async () => new ProbeBitmap(), { getItem: () => null, setItem() {} },
        () => ({}), function RO() { this.observe = () => {}; this.disconnect = () => {}; },
        function IO() { this.observe = () => {}; this.disconnect = () => {}; },
        readerConsole, function W() {}
    );

    const env = {
        Reader, window: windowObj, clock, perf, timers, rafs, idles,
        newReader() { return new Reader(); },
        runDueTimers() {
            let ran = 0;
            for (;;) {
                let nextId = null, next = null;
                for (const [id, entry] of timers) {
                    if (entry.at <= clock.t && (!next || entry.at < next.at)) { next = entry; nextId = id; }
                }
                if (!next) break;
                timers.delete(nextId);
                next.fn();
                if (++ran > 1000) throw new Error('timer storm');
            }
            return ran;
        },
        runNextRaf() {
            const it = rafs.entries().next();
            if (it.done) return false;
            const [id, fn] = it.value;
            rafs.delete(id);
            fn();
            return true;
        },
    };
    return env;
}

/* ═══════════════════════ 共用装置 ═══════════════════════ */

/** 让 _on_page_visible 能完整走一遍（除渲染入口外的协作者全部桩掉）。 */
function setupVisiblePath(env, r) {
    r._open_prerender_locked = false;
    r._cache_ready = true;
    r._page_rotation = 0;
    r._page_bitmap_cache = r._page_bitmap_cache || new Map();
    r._page_bitmap_l2 = r._page_bitmap_l2 || new Map();
    r._idle_canvas_swaps = r._idle_canvas_swaps || new Map();
    r._dom_virtualize = () => false;
    r._ensure_page_element = () => {};
    r._ensure_page_runtime_dom = () => {};
    r._init_page_tiles = () => {};
    r._update_overlay_size = () => {};
    r._resize_page_layout = () => {};
    r._dr_annotation_canvas_allowed = () => true;
    r._dr_defer_tile_init = () => {};
    r._dr_tile_init_draining = false;
    r._dr_flipping_rapidly = () => false;
    r._dr_preload_near_annotation_layers = () => {};
    r._dr_arm_doc_cleanup = () => {};
    r._dr_diag = () => {};
    r._dr_diag_sentinel = () => {};
    r._dr_settle_annotation_layers = () => {};
    r._dr_preload_nearby_images = () => {};
    r._schedule_prerender = () => {};
    r._dr_start_prerender_pump = () => {};
    r._update_page_indicator = () => {};
    r._sync_page_buttons = () => {};
    r._pending_far_target = -1;
    r._dr_moving_frames = 0;
    r.batch_draw = null;
    r._dr_momentum_active = false;
    r._dr_last_vis_y = r.dr_canvas_y ?? 0;
}

/** 让 _render_pdf_page_direct 能用真实渲染线程路径跑到 worker.render()。
 *  只桩掉「机器外部」：DOM、缓存、计时器与渲染线程宿主。 */
function setupRenderPipeline(env, r, pages, { renderImpl }) {
    r.is_open = true;
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 0;
    r.dr_scale = 1;
    r._raster_max_dev_w = 1e6;
    r._zoom_headroom = 2;
    r._render_host = {
        available: true,
        ensure_document: async () => true,
        has_document: () => true,
        render: renderImpl,
        cancel_render: () => {},
        set_inflight_byte_cap: () => {},
        set_throttled: () => {},
    };
    r._bitmap_cache_max_bytes = 0;
    r._pdf_page_cache = new Map();
    r._pdf_page_cache_max = 12;
    r._note_render_fallback = () => {};
    r._handle_render_failure = () => {};
    r._note_render_success = () => {};
    r._dr_note_render_settled = () => {};
    r._dr_arm_blank_sweep = () => {};
    r._bitmap_cache_put = () => {};
    r._bitmap_cache_get = () => null;
    r._bitmap_cache_peek = () => null;
    r._invalidate_page_positions = () => {};
    r._acquire_display_canvas = () => null;
    r._release_display_canvas = () => {};
    r._acquire_temp_canvas = () => makeCanvas();
    r._release_temp_canvas = () => {};
    r._dr_clear_display_bitmap = () => {};
    r._dr_transfer_to_display = () => false;
    r._dr_swap_display_canvas = (pd, w, h) => {
        const c = pd.pdf_canvas;
        if (c) { c.width = w; c.height = h; }
        return c;
    };
    r._dr_recover_lost_canvas = () => {};
    r._dr_annotation_canvas_allowed = () => true;
    r._dr_defer_tile_init = () => {};
    r._dr_tile_init_draining = false;
    r._dr_flipping_rapidly = () => false;
    r._dr_preload_near_annotation_layers = () => {};
    r._dr_arm_doc_cleanup = () => {};
    r._dr_diag = () => {};
    r._dr_diag_sentinel = () => {};
    r._dr_settle_annotation_layers = () => {};
    r._dr_preload_nearby_images = () => {};
    r._schedule_prerender = () => {};
    r._dr_start_prerender_pump = () => {};
    r._update_page_indicator = () => {};
    r._sync_page_buttons = () => {};
    r._pending_first_render = false;
    r._render_in_flight = 0;
    r._RENDER_MAX = 10;               // 本探针不研究并发闸门
    r._render_wait_max_ms = 500;
    r._hybrid = null;
    r._get_active_folder = () => ({
        pdfDoc: { getPage: async () => { throw new Error('main-thread path should not run'); } },
    });
}

/** 提交路径需要的最小协作者（不涉及被测量的收敛/可见性逻辑）。 */
function setupCommitEnv(env, r, pages) {
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 0;
    r.dr_scale = 1;
    r._raster_max_dev_w = 1e6;
    r._zoom_headroom = 2;
    r._render_host = { available: true };
    r._note_render_success = () => {};
    r._invalidate_page_positions = () => {};
    r._resize_page_layout = () => {};
    r._dr_clear_display_bitmap = () => {};
    r._dr_transfer_to_display = () => false;
    r._dr_last_full_commit_at = 0;
    r._dr_flushing_commits = false;
    r._dr_force_blank_commit = false;
    r.is_drawing = false;
    r.is_open = true;
    r._dr_is_zooming = false;
    r._dr_resize_in_progress = () => false;
}

/* ═══════════════════════════════════════════════════════════════════════
 * R1 · 恢复回贴的快照对 pending 守卫不可见 → 同一页被重新派发、快照任务被 seq 丢弃
 * ═══════════════════════════════════════════════════════════════════════ */
section('R1 resume flush snapshot invisible to pending guard');
{
    const env = makeEnv({ tile_dpr: 0.5 });
    const r = env.newReader();
    const pages = [0, 1, 2].map((i) => makePage(i, { pdf_render_seq: 1, _dr_commit_pending: true }));
    setupRenderPipeline(env, r, pages, {
        renderImpl: async (pageNum, cssW, dpr) =>
            new ProbeBitmap(Math.ceil(cssW * dpr), Math.ceil((cssW * dpr) / 0.70710678)),
    });
    setupVisiblePath(env, r);

    // 三个「渲染已完成、提交被手势期挂起」的任务，my_seq 与页的当前代次一致。
    for (const pd of pages) {
        r._deferred_commits.set(pd.index, {
            page_index: pd.index, page_data: pd, source: new ProbeBitmap(400, 566),
            src_w: 400, src_h: 566, css_w: 800, target_dpr: 0.5, my_seq: 1,
            is_prerender: false, cacheable: true, is_placeholder: false,
        });
    }
    // 48ms 全局提交门：恢复后的第一次 flush 只能让出，快照留在局部数组里。
    r._dr_last_full_commit_at = env.clock.t;

    let discards = 0;
    const realDiscard = r._dr_discard_commit_job.bind(r);
    r._dr_discard_commit_job = (job) => { discards++; return realDiscard(job); };
    r._bitmap_cache_put = () => {};

    let pendingAtScan = null;
    r._check_page_visibility = () => {
        // 真实扫描此刻要做的第一件事：对可见页调用 _on_page_visible。
        pendingAtScan = pages.map((_, i) => r._dr_has_pending_commit(i));
        for (let i = 0; i < pages.length; i++) r._on_page_visible(i);
    };
    r._dr_drain_tile_init_queue = () => {};
    r._dr_arm_motion_upgrade = () => {};
    r._dr_arm_blank_sweep = () => {};
    r._render_host.set_throttled = () => {};

    r._dr_on_render_resume();   // 真实恢复路径：flush → 补扫 → 升清补扫

    // 补扫期间真实渲染入口被重新派发（worker render 在微任务里完成）。
    const inflight = pages.map((pd) => pd.pdf_render_promise).filter(Boolean);
    await settle(Promise.all(inflight));

    const redispatch = pages.filter((pd) => pd.pdf_render_seq > 1).length;

    // 推进过 48ms 门，让快照里的剩余任务继续回贴。
    env.clock.t = 1100;
    env.runNextRaf();

    const checks = newChecks();
    checks.add('pagesVisibleToScanWithPending', pendingAtScan.filter(Boolean).length, 3);
    checks.add('redispatch', redispatch, 0);
    checks.add('discardedSnapshotJobs', discards, 0);
    reportClaim('R1', 'resume-flush-snapshot-invisible-to-pending-guard', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R2 · 运动期降密度的 hold 比手势活得更久：空白可见页先 0.75x，再被升清定时器
 *      强制全量重渲一次
 * ═══════════════════════════════════════════════════════════════════════ */
section('R2 motion-DPR hold outlives gesture');
{
    const env = makeEnv({ tile_dpr: 1.25 });
    const r = env.newReader();
    const pd = makePage(0, { is_visible: true });
    r.is_open = true;
    r.page_manager = { pages_list: [pd], current_index: 0 };
    r.active_page_index = 0;
    setupVisiblePath(env, r);

    const dispatches = [];
    r._render_pdf_page_direct = (i, force) => {
        dispatches.push(force);
        // 模型：本次栅格化在下一帧前完成（0.75x 或全量），提交成功。
        pd.pdf_render_css_width = 800;
        pd.pdf_render_dpr = force ? 1.25 : 0.75;
        pd.pdf_render_promise = null;
        pd._dr_canvas_painted = true;
    };

    env.clock.t = 1000;
    r._render_pause_until = 1120;          // 最后一帧手势 + 120ms 静默窗
    const motionDuringGesture = r._pdf_motion_dpr_active();   // 手势帧查询 → 续期 hold
    const holdUntil = r._dr_motion_dpr_until;

    env.clock.t = 1128;                   // 实测恢复时刻：最后一帧后约 128ms
    r._render_host = { set_throttled() {} };
    r._dr_drain_tile_init_queue = () => {};
    r._check_page_visibility = () => r._on_page_visible(0);
    r._dr_arm_blank_sweep = () => {};

    const wantAtResume = r._pdf_desired_render_params(0, pd, false).target_dpr;
    r._dr_on_render_resume();             // 真实恢复：补扫（0.75x 派发）+ 武装升清定时器

    env.clock.t = 1170;                   // hold 到期（1150）+ 20ms
    env.runDueTimers();

    const checks = newChecks();
    checks.add('motionActiveDuringGesture', motionDuringGesture, true);
    checks.add('holdMsAfterLastFrame', holdUntil - 1000, 150);
    checks.add('desiredDprAtResume', wantAtResume, 1.25);
    checks.add('rasterizationsWithin250ms', dispatches.length, 1);
    reportClaim('R2', 'motion-dpr-hold-outlives-gesture', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R3 · 离屏页的在途渲染：是否被取消？未被取消的那一次就是白做的栅格化
 *
 * 度量口径（不是 promise 解析次数）：mock 的 cancel_render 与真实渲染线程的
 * 取消回复一样**reject** 在途 promise；只有「没有被取消、真正落地」的栅格化
 * 才计入 producedRasterizations。取消后即使探针再 resolve 一次也已 reject，
 * 不计入。因此最小值是 1（回视后那一次），而不是结构上必然的 2。
 * ═══════════════════════════════════════════════════════════════════════ */
section('R3 in-flight render for a page that left the viewport: wasted rasterization');
{
    const env = makeEnv({ tile_dpr: 1.25 });
    const r = env.newReader();
    const pd = makePage(0, { is_visible: true });

    let pending = null;
    const renderCalls = [];
    let produced = 0;                 // 只有未被取消、真正落地的栅格化
    const renderImpl = (pageNum, cssW, dpr) => {
        renderCalls.push({ pageNum, cssW, dpr });
        return new Promise((resolve, reject) => {
            const entry = {
                cancelled: false,
                resolve: (bm) => {
                    if (entry.cancelled) return;   // 已 reject 的 promise 再 resolve 是空操作
                    produced++;
                    resolve(bm);
                },
                cancel: () => {
                    if (entry.cancelled) return;
                    entry.cancelled = true;
                    const e = new Error('cancelled');
                    e.name = 'RenderingCancelledException';
                    reject(e);
                },
            };
            pending = entry;
        });
    };
    setupRenderPipeline(env, r, [pd], { renderImpl });
    setupVisiblePath(env, r);

    let cancels = 0;
    r._render_host.cancel_render = () => { cancels++; pending?.cancel(); };
    r._archive_page_bitmap = () => {};
    r._release_display_canvas = () => {};
    r._cleanup_hidden_page_gpu = () => {};

    const p1 = r._render_pdf_page_direct(0, false, false, true);   // 占位在途
    await flushMicrotasks();
    const firstDispatch = renderCalls.length;

    r._on_page_hidden(0);                                          // 页离开视口
    const cancelsAtHide = cancels;
    const firstRenderCancelled = pending?.cancelled === true;

    pending?.resolve(new ProbeBitmap(400, 566));                   // 未被取消时才是真浪费
    await settle(p1.then(() => 'settled', (e) => e));

    r._on_page_visible(0);                                         // 页回到视口
    await flushMicrotasks();
    const secondDispatch = renderCalls.length;
    pending.resolve(new ProbeBitmap(1000, 1414));
    await settle(pd.pdf_render_promise);

    // 取消也存在于 _release_pdf_page_render（虚拟化卸载路径）。
    pd._dr_render_worker_active = true;
    r._release_pdf_page_render(0);
    const cancelsInRelease = cancels - cancelsAtHide;

    const checks = newChecks();
    checks.add('firstPlaceholderDispatched', firstDispatch, 1);
    checks.add('cancelRenderAtHide', cancelsAtHide, 1);
    checks.add('firstRenderCancelled', firstRenderCancelled, true);
    checks.add('producedRasterizations', produced, 1);
    checks.add('secondDispatchAfterReshow', secondDispatch, 2);
    checks.add('cancelRenderInReleasePath', cancelsInRelease, 1);
    reportClaim('R3', 'in-flight-render-not-cancelled-on-hide', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R4 · 收敛 rAF 重入渲染时不复查可见性
 * ═══════════════════════════════════════════════════════════════════════ */
section('R4 convergence rAF re-enters rendering without re-checking visibility');
{
    // 异步渲染期间缩放继续变化：提交时的 1.25 在收敛检查里已过期（目标 1.5）。
    const env = makeEnv({ tile_dpr: 1.5 });
    const r = env.newReader();
    const pd = makePage(0, { is_visible: true, pdf_render_seq: 1 });
    setupCommitEnv(env, r, [pd]);
    r._archive_page_bitmap = () => {};
    r._release_display_canvas = () => {};
    r._cleanup_hidden_page_gpu = () => {};

    let dispatches = 0;
    r._render_pdf_page_direct = () => { dispatches++; };

    env.clock.t = 1000;
    r._dr_motion_dpr_until = 1150;      // 运动期 hold 有效 → 期望 0.75 < 提交的 1.25
    const rafBefore = env.rafs.size;
    const committed = r._pdf_commit_render_result(
        0, pd, new ProbeBitmap(800, 1132), 800, 1132, 800, 1.25, 1, false, true, false);
    const rafScheduled = env.rafs.size - rafBefore;

    r._on_page_hidden(0);              // 收敛 rAF 已排队之后，页离开视口
    env.runNextRaf();                  // 执行那条收敛回调

    const checks = newChecks();
    checks.add('commitAccepted', committed, true);
    checks.add('convergenceRafScheduled', rafScheduled, 1);
    checks.add('renderCallsAfterHide', dispatches, 0);
    reportClaim('R4', 'convergence-raf-no-visibility-recheck', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R5 · 占位提交必然武装收敛 rAF（目标 0.5 vs 全量），而后续渲染又被手势门拒绝
 * ═══════════════════════════════════════════════════════════════════════ */
section('R5 placeholder commits always arm the convergence rAF');
{
    const env = makeEnv({ tile_dpr: 1.25 });
    const r = env.newReader();
    const pd = makePage(0, { is_visible: true, pdf_render_seq: 1 });
    setupCommitEnv(env, r, [pd]);

    env.clock.t = 1000;
    r._dr_motion_dpr_until = 1150;
    const rafBefore = env.rafs.size;
    const committed = r._pdf_commit_render_result(
        0, pd, new ProbeBitmap(400, 566), 400, 566, 800, 0.5, 1, false, true, true);
    const rafScheduled = env.rafs.size - rafBefore;

    // 后续那条 rAF 在真实代码里会撞上手势期暂停门：不做任何渲染。
    r._render_pause_until = env.clock.t + 120;
    const seqBefore = pd.pdf_render_seq;
    env.runNextRaf();

    const checks = newChecks();
    checks.add('placeholderCommitAccepted', committed, true);
    checks.add('convergenceRafScheduled', rafScheduled, 0);
    checks.add('followUpRenderStarted', pd.pdf_render_seq - seqBefore, 0);
    reportClaim('R5', 'placeholder-commit-arms-convergence-raf', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R6 · idle 换帧标记可以比它的 L1 条目活得更久：位图被 LRU 驱逐后标记才执行
 *
 * 真正要钉住的是**结果**：标记只要还在，这次离屏换帧就必须被补上（栅格化不丢），
 * 无论 L1 条目是否已被驱逐。entryPresentAtDrain 只是代理指标，两种走向分别断言：
 *  - 被驱逐：条目为 false，但标记自己持有位图引用 → 仍然提交一次；
 *  - 未驱逐：条目为 true，从 L1 条目回贴一次。
 * 两种情况都必须消费掉标记、释放它持有的位图引用（不额外常驻）。
 * ═══════════════════════════════════════════════════════════════════════ */
section('R6 idle-swap marker can outlive its L1 entry');
{
    const run = ({ evict }) => {
        const env = makeEnv();
        const r = env.newReader();
        const pages = Array.from({ length: 7 }, (_, i) => makePage(i, { is_visible: false }));
        const pd = pages[5];
        pd.pdf_render_seq = 7;
        r.page_manager = { pages_list: pages, current_index: 0 };
        r.active_page_index = 0;
        r._page_bitmap_cache = new Map();
        r._bitmap_cache_bytes = 0;
        r._bitmap_cache_max_bytes = 4 * 1024 * 1024;
        // 驱逐场景靠 1 条上限逼出旧缺陷；对照场景给足空间，条目必须存活。
        r._bitmap_cache_max_entries = evict ? 1 : 8;
        r._canvas_budget_last_at = env.clock.t;
        r._bitmap_l2_max_bytes = 0;
        r._check_texture_pressure = () => {};

        let commits = 0;
        r._pdf_commit_render_result = () => { commits++; return true; };

        const markerBitmap = new ProbeBitmap(1000, 1000);
        r._dr_defer_idle_swap({
            page_index: 5, page_data: pd, source: markerBitmap,
            src_w: 1000, src_h: 1000, css_w: 800, target_dpr: 1, my_seq: 7,
            is_prerender: true, cacheable: true, is_placeholder: false,
        });
        const entryAfterMarker = r._bitmap_cache_get(5, 800, 1) !== null;
        const marker = r._idle_canvas_swaps.get(5);

        if (evict) {
            // 另一次 put 触发 LRU：标记页从未上屏且远离活动页 → 投机条目最先被驱逐。
            r._bitmap_cache_put(1, new ProbeBitmap(1000, 1000), 800, 1, 1000, 1000, false, true);
        }
        const entryAtDrain = r._bitmap_cache_get(5, 800, 1) !== null;

        const idleQueued = env.idles.length;
        env.idles.shift()();               // 真实 _dr_drain_idle_swaps

        return {
            entryAfterMarker, entryAtDrain, idleQueued, commits,
            // 标记对象在排空后从表里删掉，但仍持有原对象：它的 source 必须已置空
            // （位图引用已交还，标记不再额外常驻一张整页位图）。
            markerReleased: marker?.source === null,
            markerGone: !r._idle_canvas_swaps.has(5),
        };
    };

    const evicted = run({ evict: true });
    const kept = run({ evict: false });

    const checks = newChecks();
    // 被驱逐：L1 条目确实没了（钉住旧的失败模式），但标记持有引用 → 仍然提交。
    checks.add('evicted/entryPresentAfterMarker', evicted.entryAfterMarker, true);
    checks.add('evicted/entryPresentAtDrain', evicted.entryAtDrain, false);
    checks.add('evicted/idleDrainQueued', evicted.idleQueued, 1);
    checks.add('evicted/commitsAtDrain', evicted.commits, 1);
    checks.add('evicted/markerReleased', evicted.markerReleased, true);
    checks.add('evicted/markerGone', evicted.markerGone, true);
    // 对照：条目未被驱逐时从 L1 回贴，同样只提交一次并释放标记。
    checks.add('kept/entryPresentAtDrain', kept.entryAtDrain, true);
    checks.add('kept/idleDrainQueued', kept.idleQueued, 1);
    checks.add('kept/commitsAtDrain', kept.commits, 1);
    checks.add('kept/markerReleased', kept.markerReleased, true);
    checks.add('kept/markerGone', kept.markerGone, true);
    reportClaim('R6', 'idle-swap-marker-outlives-l1-entry', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R7 · 挂起提交上限对预渲染任务同样生效（硬上限无例外）；手势开始取消排队
 *      的预渲染
 *
 * 旧版本这里期望 discardedJobs=0：那与 AGENTS.md「无例外：即使只剩最后一条，
 * 超上限也丢弃」以及 tests/scroll-stress-4k-framebuffer.mjs 的硬断言
 * （挂起表 ≤ 上限 + 一条）直接冲突。硬上限获胜：本段改为断言「表被裁回上限、
 * 被裁的位图交给 L1（有空间时不丢）、牺牲者只可能是远离活动页的预渲染页」，
 * 并保留手势开始取消排队预渲染的那条修复。
 * ═══════════════════════════════════════════════════════════════════════ */
section('R7 deferred-commit cap trims prerenders; gesture start cancels queued prerenders');
{
    const env = makeEnv();
    const r = env.newReader();
    const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { is_visible: false, pdf_render_seq: 1 }));
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 100;         // 所有任务页都远离活动页 → 投机条目
    r._page_bitmap_cache = new Map();
    r._bitmap_cache_bytes = 0;
    // L1 给足空间：上限裁掉的位图必须被收下（而不是被投机判据当场 close）。
    r._bitmap_cache_max_bytes = 64 * 1024 * 1024;
    r._bitmap_cache_max_entries = 16;
    r._canvas_budget_last_at = env.clock.t + 1e6;
    r._bitmap_l2_max_bytes = 0;
    r._check_texture_pressure = () => {};
    r._dr_renders_paused = () => true;  // 手势期：_dr_defer_commit 不调度回贴

    // L1 已有一条已上屏的整页位图。
    r._bitmap_cache_put(0, new ProbeBitmap(1000, 1000), 800, 1, 1000, 1000, false, true);

    let discards = 0;
    const discardedIndices = [];
    const discardedSources = [];
    const realDiscard = r._dr_discard_commit_job.bind(r);
    r._dr_discard_commit_job = (job) => {
        discards++;
        discardedIndices.push(job.page_index);
        discardedSources.push(job.source);
        return realDiscard(job);
    };

    const jobBytes = 1000 * 1000 * 4;
    for (let i = 1; i <= 9; i++) {
        r._dr_defer_commit({
            page_index: i, page_data: pages[i], source: new ProbeBitmap(1000, 1000),
            src_w: 1000, src_h: 1000, css_w: 800, target_dpr: 1, my_seq: 1,
            is_prerender: true, cacheable: true, is_placeholder: false,
        });
    }
    const tableBytes = r._dr_deferred_commit_bytes();
    const cap = r._dr_deferred_cap_bytes();
    const lostDiscardedBitmaps = discardedSources.filter((s) => s && s.closed === true).length;

    // 手势开始：排队中的预渲染是否被取消？（真实 _dr_mark_render_gesture）
    let prerenderCancels = 0;
    r._render_host = {
        set_throttled() {},
        cancel_queued_prerenders: () => { prerenderCancels++; },
    };
    r._zoom_wrapper = { style: {} };
    r._dr_flip_anim_timer = null;
    r._dr_flip_recent_until = 0;
    r._dr_flip_anim_ms = 360;
    r._dr_mark_render_gesture();

    const checks = newChecks();
    checks.add('tableWithinCap', tableBytes <= cap + jobBytes, true);
    checks.add('capTrimmedPrerenders', discards > 0, true);
    checks.add('victimsArePrerenderPages',
        discardedIndices.length > 0 && discardedIndices.every((i) => i >= 1), true);
    checks.add('lostDiscardedBitmaps', lostDiscardedBitmaps, 0);
    checks.add('cancelQueuedPrerendersAtGestureStart', prerenderCancels, 1);
    reportClaim('R7', 'deferred-cap-prerender-trim-and-gesture-cancel', checks);
}

/* ═══════════════════════════════════════════════════════════════════════
 * R8 · 顺序不变量：hidden 差集在 visible 循环之后
 * ═══════════════════════════════════════════════════════════════════════ */
section('R8 ordering invariant: hidden diff runs after the visible loop');
{
    const env = makeEnv();
    const r = env.newReader();
    const p0 = makePage(0, { is_visible: true });
    const p1 = makePage(1, { is_visible: false });
    r.page_manager = { pages_list: [p0, p1], current_index: 0 };
    r._scroll_container = { clientWidth: 1600, clientHeight: 900, scrollTop: 0 };
    r._zoom_wrapper = {};
    r.dr_scale = 1;
    r.dr_canvas_y = 0;
    r._dr_last_vis_y = 0;
    r._page_positions = { tops: [0, 1000], heights: [400, 400], stale: false };
    // 视口已滚到 500..1400：p0（0..400）离开，p1（1000..1400）进入。
    r._cached_container_rect = { top: 500, bottom: 1400, wrapperTop: 0 };
    r._dr_transform_changed = false;
    r._prerender_enabled = false;
    r._prerender_distance = 10;
    r._dr_prev_visible = new Set([0]);
    r._dr_scan_visible_only = false;
    r._dr_flip_anim_timer = null;
    r.active_page_index = 0;
    r._pending_far_target = -1;
    r._dr_moving_frames = 0;
    r._dr_momentum_active = false;
    r._dr_flipping_rapidly = () => false;
    r._dr_motion_active = () => false;
    r._dr_resize_in_progress = () => false;
    r._dr_diag_sentinel = () => {};
    r._dr_settle_annotation_layers = () => {};
    r._dr_diag = () => {};
    r._update_page_indicator = () => {};
    r._sync_page_buttons = () => {};
    r._dr_preload_near_annotation_layers = () => {};
    r._dr_arm_doc_cleanup = () => {};
    r._dom_virtualize = () => false;
    r.batch_draw = null;

    const order = [];
    r._on_page_visible = (i) => { order.push('visible:' + i); };
    r._on_page_hidden = (i) => { order.push('hidden:' + i); };

    r._check_page_visibility();

    const checks = newChecks();
    checks.add('callOrder', order.join(','), 'hidden:0,visible:1');
    checks.add('prevVisibleAfter', [...r._dr_prev_visible].join(','), '1');
    reportClaim('R8', 'hidden-diff-after-visible-loop', checks);
}

/* ═══════════════════════ 汇总 ═══════════════════════ */
console.log('\n==================== 汇总 ====================');
console.log(`  ASSERTIONS ${assertions}   FAILED ${failures}`);
if (failures) {
    console.log('  (非零退出：以上 FAIL 是「正确行为未达成」的实测证据)');
    process.exitCode = 1;
}
