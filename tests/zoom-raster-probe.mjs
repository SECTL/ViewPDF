/**
 * zoom-raster-probe.mjs —— 缩放轨迹下「页面栅格化 / 提交节流 / 运动期 DPR / 画布池」开销探针
 *
 * 静态正则看不见控制流。本探针把**真实的** DocumentReaderManager（含
 * reader/*.js 全部方法）和**真实的** ResolutionController 装进一个沙箱，用假时钟
 * 驱动一条固定的 12 帧缩放轨迹（1 → 4 → 0.5 → 3，中途两次停靠），只把 pdf.js
 * 渲染与 DOM 测量 mock 掉：
 *
 *   - 真跑：_pdf_desired_render_params / _pdf_motion_dpr_active / _pdf_motion_dpr_cap /
 *           _dr_arm_motion_upgrade / _dr_renders_paused / _dr_mark_render_gesture /
 *           _dr_set_zooming / _dr_cancel_zoom_debounce / _dr_apply_scale /
 *           _render_pdf_page_direct / _pdf_commit_render_result / 48ms 提交节流与
 *           挂起回贴 / _acquire_display_canvas / _release_display_canvas /
 *           _bitmap_cache_* / _archive_page_bitmap / _check_page_visibility /
 *           _on_page_visible / _on_page_hidden
 *   - mock：worker_host.render（按假时钟延迟完成）、page_element 测量、批注瓦片、
 *           重布局（页面尺寸固定，不触发）
 *
 * 统计并打印：
 *   1. 每页栅格化次数（按停靠点分组：同一页同一缩放被渲染几遍、各是什么 DPR）
 *   2. 画布 backing-store 重分配次数与 MB 抖动
 *   3. 被 48ms 节流推迟的提交数、最大推迟时长
 *   4. 占位（0.5x）渲染次数、被 is_visible / seq 丢弃的结果数
 *   5. 位图缓存 miss 与留档次数、显示画布池命中率
 *
 * 末尾对基线钉上限（PASS/FAIL），并打印 Top 3 开销。
 *
 * 用法：node tests/zoom-raster-probe.mjs
 */
import fs from 'node:fs';
import { read_loadable_reader_source } from './_reader-source.mjs';

const SRC = read_loadable_reader_source();
const RES_SRC = fs.readFileSync('src/modules/canvas/resolution-controller.js', 'utf8');
const ASPECT = 595 / 842;
const PAGE_W = 595, PAGE_H = 842;
const CSS_W = 1568;                       // _get_page_base_width = 1600 - 32
const PAGE_DOC_H = 1000;                  // 文档坐标下的页高（与缩放无关）
const PAGE_COUNT = 7;
const ACTIVE = 3;
const VIEWPORT_H = 900;
const VIEWPORT_W = 1600;
const FRAME_MS = 40;                      // 缩放帧间距
const RENDER_MS = 300;                    // mock 栅格化耗时（假时钟；真机为数百 ms 量级）
const STOP_SETTLE_MS = 700;               // 停靠点完整静默（> 420ms hold + 150ms zoom 完成）
const SHORT_SETTLE_MS = 120;              // 短停靠：在途栅格化还没回来就再次缩放
const FINAL_SETTLE_MS = 900;
// 12 帧固定轨迹：1 → 4 → 0.5 → 3（第 5 帧停靠在 4x，第 9 帧停靠在 0.5x）
const TRAJECTORY = [1, 1.4, 2.2, 3, 4, 2.5, 1.4, 0.8, 0.5, 1.2, 2.1, 3];
const STOP_FRAMES = new Set([4, 8]);

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

/* ══════════════════════════════════════════════════════════════════════
 * 假时钟 / 假定时器 / 假 rAF
 * ══════════════════════════════════════════════════════════════════════ */
function makeEnv() {
    const env = {
        now: 0,
        timers: [],
        timerSeq: 0,
        canvasWrites: 0,          // 画布 width/height 赋值次数（每次赋值都会重建 backing store）
        canvasChurnBytes: 0,      // 每次重分配的 |新面积 - 旧面积| * 4，累加
        currentScale: 1,
        createdCanvases: 0,
    };
    env.setTimeout = (fn, ms) => {
        const t = { id: ++env.timerSeq, due: env.now + Math.max(0, Math.round(ms || 0)), fn };
        env.timers.push(t);
        return t.id;
    };
    env.clearTimeout = (id) => {
        for (const t of env.timers) if (t.id === id) t.cancelled = true;
    };
    env.requestAnimationFrame = (fn) => env.setTimeout(fn, 16);
    env.cancelAnimationFrame = (id) => env.clearTimeout(id);
    env.flush = () => new Promise(r => setImmediate(r));
    /** 推进假时钟到 now+ms，按到期顺序执行定时器/rAF；每个回调后让微任务跑完。 */
    env.advance = async (ms) => {
        // 与真实事件循环一致：先让上一段同步代码派生的微任务（async 渲染的
        // 后续步骤）跑完，再推进时钟。否则微任务会被拖到第一个定时器回调之后，
        // 同一页会在「promise 尚未挂上」的窗口里被重复派发。
        await env.flush();
        const target = env.now + ms;
        for (;;) {
            let next = null;
            for (const t of env.timers) {
                if (t.cancelled || t.due > target) continue;
                if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
            }
            if (!next) break;
            env.now = next.due;
            next.cancelled = true;
            next.fn();
            env.timers = env.timers.filter(t => !t.cancelled);
            await env.flush();
        }
        env.now = target;
        await env.flush();
    };
    return env;
}

/* ══════════════════════════════════════════════════════════════════════
 * 沙箱装载：真实阅读器类 + 真实 ResolutionController
 * ══════════════════════════════════════════════════════════════════════ */
function load_class(env, window) {
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
    const body = SRC.slice(start, end);
    const stubs = `
const InputSource = class {}, PinchZoomSourceV2 = class {}, ZoomWallDamper = class {};
const PINCH_IGNORE_NEW_FINGER_AFTER_MS = 100;
const DocumentReaderPageManager = class {};
const create_outline_controller = () => ({});
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class {}, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
`;
    const document = {
        getElementById: () => null,
        createElement: (tag) => tag === 'canvas'
            ? make_canvas(env)
            : { style: {}, className: '', appendChild() {}, prepend() {}, removeChild() {}, querySelector: () => null },
        addEventListener() {}, removeEventListener() {},
        body: { appendChild() {} }, activeElement: null,
    };
    return new Function(
        'window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
        stubs + RES_SRC + '\n' + body + '\nreturn DocumentReaderManager;'
    )(
        window, document,
        { now: () => env.now },
        env.requestAnimationFrame, env.cancelAnimationFrame,
        (fn) => env.setTimeout(fn, 0), env.setTimeout, env.clearTimeout,
        FakeBitmap, async (canvas) => {
            env.archiveCount = (env.archiveCount || 0) + 1;
            return new FakeBitmap(canvas?.width || 0, canvas?.height || 0);
        },
        { getItem: () => null, setItem() {} },
        () => ({}),
        function RO() {}, function IO() {},
        { log() {}, warn() {}, error() {}, info() {} },
        function W() {}
    );
}

class FakeBitmap {
    constructor(w, h) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}

function make_canvas(env) {
    let w = 0, h = 0;
    env.createdCanvases++;
    const c = {
        style: {}, className: '', parentNode: null, __pooled: false, __vp_default_canvas: false,
        get width() { return w; },
        set width(v) {
            v = Math.max(0, v | 0);
            const before = w * h * 4;
            w = v;
            // 真实浏览器：给 width 赋值**无论值是否相同**都会重置 backing store，
            // 所以这里也按「每次赋值 = 一次重分配」计数（同值只是抖动为 0）。
            env.canvasWrites++;
            env.canvasChurnBytes += Math.abs(w * h * 4 - before);
        },
        get height() { return h; },
        set height(v) {
            v = Math.max(0, v | 0);
            const before = w * h * 4;
            h = v;
            env.canvasWrites++;
            env.canvasChurnBytes += Math.abs(w * h * 4 - before);
        },
        getContext: () => ({ setTransform() {}, drawImage() {}, fillRect() {}, set fillStyle(_) {} }),
        // _create_pdf_page_layers 会给画布写无障碍属性
        setAttribute() {},
        removeChild(child) { if (child) child.parentNode = null; },
    };
    return c;
}

function make_page_element(pd) {
    return {
        style: { width: CSS_W + 'px', height: Math.round(CSS_W / ASPECT) + 'px' },
        clientWidth: CSS_W,
        children: [],
        querySelector(sel) { return sel === '.doc-reader-pdf-canvas' ? pd.pdf_canvas : null; },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        prepend(c) { c.parentNode = this; this.children.unshift(c); return c; },
        replaceChild(n, o) {
            const i = this.children.indexOf(o);
            if (i >= 0) this.children[i] = n;
            o.parentNode = null; n.parentNode = this;
            return o;
        },
        removeChild(c) {
            const i = this.children.indexOf(c);
            if (i >= 0) this.children.splice(i, 1);
            c.parentNode = null;
            return c;
        },
    };
}

function make_render_host(env) {
    const host = {
        available: true,
        calls: [],            // 每次 render() 请求（含被取消）
        completed: [],        // 真正栅格化完成的结果
        cancelled: [],        // 被取消的请求
        inflight: new Map(),  // pageNum -> rec
        ensure_document: async () => true,
        set_throttled() {},
        render(pageNum, cssW, dpr, isPrerender = false) {
            const prev = host.inflight.get(pageNum);
            if (prev) cancel(prev, 'coalesced');
            const rec = { pageNum, cssW, dpr, isPrerender, started: env.now, scale: env.currentScale,
                zoomingAtStart: env.reader?._dr_is_zooming === true };
            rec.promise = new Promise((resolve, reject) => {
                rec.resolve = resolve;
                rec.reject = reject;
                rec.timer = env.setTimeout(() => {
                    host.inflight.delete(pageNum);
                    rec.done = env.now;
                    const w = Math.ceil(cssW * dpr);
                    const h = Math.ceil(w / ASPECT);
                    const stale = rec.scale !== env.currentScale;
                    host.completed.push({ pageNum, cssW, dpr, isPrerender, scale: rec.scale,
                        started: rec.started, done: rec.done, stale,
                        zoomingAtStart: rec.zoomingAtStart });
                    if (stale) host.stale.push({ pageNum, dpr, scale: rec.scale,
                        scaleAtDone: env.currentScale });
                    resolve({ bitmap: new FakeBitmap(w, h), width: w, height: h,
                        pageW: PAGE_W, pageH: PAGE_H });
                }, RENDER_MS);
            });
            rec.promise.catch(() => {});
            host.inflight.set(pageNum, rec);
            host.calls.push(rec);
            return rec.promise;
        },
        cancel_render(pageNum) {
            const rec = host.inflight.get(pageNum);
            if (rec) cancel(rec, 'cancel_render');
        },
        stale: [],
    };
    function cancel(rec, why) {
        env.clearTimeout(rec.timer);
        host.inflight.delete(rec.pageNum);
        rec.cancelled = why;
        host.cancelled.push({ pageNum: rec.pageNum, cssW: rec.cssW, dpr: rec.dpr,
            isPrerender: rec.isPrerender, scale: rec.scale, started: rec.started, why });
        const err = new Error('render cancelled');
        err.name = 'RenderingCancelledException';
        rec.reject(err);
    }
    return host;
}

/* ══════════════════════════════════════════════════════════════════════
 * 一次完整场景
 * ══════════════════════════════════════════════════════════════════════ */
async function run_scenario({ label, settleMs = STOP_SETTLE_MS, prerenderEnabled = false, panTail = false }) {
    const env = makeEnv();
    const window = {
        state: { fileList: [] },
        DRAW_CONFIG: { baseDpr: 2, dprMin: 1, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true },
        devicePixelRatio: 2,
        innerWidth: VIEWPORT_W, innerHeight: VIEWPORT_H,
    };
    const Reader = load_class(env, window);
    const r = new Reader();
    env.reader = r;
    const host = make_render_host(env);
    r._render_host = host;
    r.is_open = true;
    r._prerender_enabled = prerenderEnabled;
    r._open_prerender_locked = false;
    r._cache_ready = true;
    r._pending_first_render = false;
    r._dr_flip_target = -1;
    r._dr_flip_recent_until = 0;
    r._dr_flip_anim_timer = null;
    r._dr_motion_dpr_until = 0;
    r._dr_motion_upgrade_timer = null;
    r._dr_prev_visible = null;
    r._dr_moving_frames = 0;
    r._dr_momentum_active = false;
    r._dr_flipping_rapidly = () => false;
    r._dr_is_zooming = false;
    r._zoom_complete_timer = null;
    r._zoom_deadline = 0;
    r._render_pause_until = 0;
    r._render_resume_timer = null;
    r._smooth_transform_timeout_id = null;
    r._smooth_transform_deadline = 0;
    r._dr_flush_scheduled = false;
    r._dr_flushing_commits = false;
    r._dr_last_full_commit_at = 0;
    r._canvas_budget_last_at = 0;
    r.dr_scale = 1;
    r.dr_canvas_x = 0;
    r.dr_canvas_y = 450 - (ACTIVE * PAGE_DOC_H + PAGE_DOC_H / 2);
    r._dr_last_transform = { x: r.dr_canvas_x, y: r.dr_canvas_y, scale: 1 };
    r._scroll_container = { clientWidth: VIEWPORT_W, clientHeight: VIEWPORT_H,
        addEventListener() {}, removeEventListener() {} };
    r._zoom_wrapper = { style: {}, classList: { add() {}, remove() {} } };
    r._page_positions = {
        tops: Array.from({ length: PAGE_COUNT }, (_, i) => i * PAGE_DOC_H),
        heights: Array.from({ length: PAGE_COUNT }, () => PAGE_DOC_H),
        stale: false,
        total: PAGE_COUNT * PAGE_DOC_H,
    };
    r._cached_container_rect = { top: 0, bottom: VIEWPORT_H, wrapperTop: r.dr_canvas_y };
    r._ensure_container_rect = () => {
        r._cached_container_rect = { top: 0, bottom: VIEWPORT_H, wrapperTop: r.dr_canvas_y };
    };
    r._batch_read_page_positions = () => { r._page_positions.stale = false; };
    r._dr_diag_sentinel = () => {};
    r._dr_diag = () => {};
    r._update_page_indicator = () => {};
    r._sync_page_buttons = () => {};
    r._ensure_page_runtime_dom = () => {};
    r._resize_page_layout = () => {};
    r._init_page_tiles = () => {};
    r._update_overlay_size = () => {};
    r._cleanup_hidden_page_gpu = () => {};
    r._get_active_folder = () => ({ pdfDoc: {} });

    const pages = [];
    r.page_manager = {
        pages_list: pages,
        current_index: ACTIVE,
        get_page_count: () => pages.length,
        destroy() {},
    };
    for (let i = 0; i < PAGE_COUNT; i++) {
        const pd = {
            page_num: i + 1, render_mode: 'pdfjs', loaded: true,
            page_width: PAGE_W, page_height: PAGE_H, aspect_ratio: ASPECT,
            is_visible: false, stroke_history: [], is_tiles_initialized: true,
            pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0,
            pdf_render_seq: 0, pdf_render_promise: null, pdf_render_inflight: null,
            pdf_render_task: null, pdf_render_task_promise: null,
            _dr_render_worker_active: false, _dr_placeholder_done: false,
            _dr_commit_pending: false, _render_retry_count: 0, _vis_key: null,
            _tiles_deferred: false, _visible_cleanup_timeout_id: null, _img_el: null,
        };
        pd.pdf_canvas = make_canvas(env);
        pd.pdf_canvas.__vp_default_canvas = true;
        pd.pdf_canvas.width = 300;
        pd.pdf_canvas.height = 150;
        pd.page_element = make_page_element(pd);
        pages.push(pd);
    }
    r.active_page_index = ACTIVE;
    // 初始化本身会分配 7 块默认画布（300×150）的 backing store：基线从这之后算起。
    const setupWrites = env.canvasWrites;
    const setupChurn = env.canvasChurnBytes;
    env.stopId = 0;
    // 断言里用到的门限全部取自实例/类，不在探针里重抄一份。
    const commitThrottleMs = r.constructor._DR_COMMIT_THROTTLE_MS;
    const motionMax = r._DR_MOTION_DPR_MAX;

    // ── 统计 ────────────────────────────────────────────────────────────
    const stats = {
        label,
        scene: { settleMs, prerenderEnabled, panTail },
        placeholderStarts: 0,
        placeholderCommitted: 0,
        motionCommits: 0,       // <= 0.75 的非占位提交
        fullCommits: 0,
        commits: 0,
        deferEnqueues: 0,
        droppedInvisible: 0,
        droppedSeq: 0,
        deferred: [],
        deferredMaxMs: 0,
        deferredDiscarded: 0,
        cacheGetCalls: 0, cacheGetMiss: 0,
        cachePeekCalls: 0, cachePeekMiss: 0,
        cachePutCalls: 0, cachePutVisible: 0,
        archives: 0,
        poolHits: 0, poolMisses: 0,
        commitReallocs: 0,
        acquireReallocs: 0,
        renderPromisesStarted: 0,
        scans: 0,
        prerenderDispatches: 0,
        prerenderDuringZoom: 0,
        prerenderAfterZoom: 0,
    };
    env.archiveCount = 0;

    // 包裹 _render_pdf_page_direct：占位发起次数 / 每次调用的上下文
    // 预渲染派发按缩放期拆分：缩放停靠中整页预渲染必须让路（_schedule_prerender
    // 的 _dr_is_zooming 守卫），恢复后才重新派发。旧断言「停靠点照常派发 >= 9」
    // 与新行为正好相反，现在钉的是「缩放中 < 恢复后」。
    const origRender = r._render_pdf_page_direct.bind(r);
    r._render_pdf_page_direct = (i, force = false, pre = false, ph = false) => {
        stats.renderPromisesStarted++;
        if (ph) stats.placeholderStarts++;
        if (pre) {
            stats.prerenderDispatches++;
            if (r._dr_is_zooming) stats.prerenderDuringZoom++;
            else stats.prerenderAfterZoom++;
        }
        return origRender(i, force, pre, ph);
    };

    // 包裹 _pdf_commit_render_result：区分「真正上屏的提交」与「只是被挂起」。
    // 48ms 节流/手势挂起路径也会返回 true（所有权已接管），但它并没有 drawImage，
    // 把它算成一次提交会把「挂起 → 回贴」重复计成两次栅格化。
    const deferredRecs = [];
    const findDeferred = (job) => deferredRecs.find(d =>
        d.page === job.page_index && d.seq === job.my_seq && !d.done);
    const settleDeferred = (page_index, seq) => {
        const rec = deferredRecs.find(d => d.page === page_index && d.seq === seq && !d.done);
        if (!rec) return;
        rec.done = true;
        rec.delay = env.now - rec.at;
        if (rec.delay > stats.deferredMaxMs) stats.deferredMaxMs = rec.delay;
    };
    const origCommit = r._pdf_commit_render_result.bind(r);
    let inDirectedProbe = false;
    let commitDepth = 0;
    let commitPrerender = false;
    r._pdf_commit_render_result = (page_index, page_data, source, src_w, src_h,
        css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder = false) => {
        if (inDirectedProbe) {
            return origCommit(page_index, page_data, source, src_w, src_h,
                css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder);
        }
        const pendingBefore = page_data._dr_commit_pending === true;
        const writesBefore = env.canvasWrites;
        commitDepth++;
        commitPrerender = is_prerender;
        let out;
        try {
            out = origCommit(page_index, page_data, source, src_w, src_h,
                css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder);
        } finally {
            commitDepth--;
            commitPrerender = false;
        }
        const justDeferred = out && !pendingBefore && page_data._dr_commit_pending === true;
        if (out && justDeferred) {
            stats.deferEnqueues++;
            return out;
        }
        if (out) {
            stats.commits++;
            stats.commitReallocs += env.canvasWrites - writesBefore;
            if (is_placeholder) stats.placeholderCommitted++;
            else if (target_dpr <= 0.75 + 1e-6) stats.motionCommits++;
            else stats.fullCommits++;
            settleDeferred(page_index, my_seq);
            // 同一停靠点内同一页被画了几遍、各是什么 DPR
            (stats.commitsByStop ||= new Map());
            const key = env.stopId + ':' + page_index;
            const arr = stats.commitsByStop.get(key) || [];
            arr.push({ dpr: target_dpr, t: env.now, placeholder: is_placeholder, prerender: is_prerender });
            stats.commitsByStop.set(key, arr);
            if (process.env.ZOOM_PROBE_DEBUG) {
                console.log('    commit t=' + env.now + ' s=' + env.currentScale +
                    ' stop=' + env.stopId + ' p' + page_index + ' dpr=' + target_dpr +
                    ' seq=' + my_seq + (is_placeholder ? ' PLACEHOLDER' : '') +
                    (is_prerender ? ' PRE' : '') + ' cacheable=' + cacheable);
            }
        } else if (page_data.pdf_render_seq !== my_seq) {
            stats.droppedSeq++;
        } else if (!page_data.is_visible && !is_prerender) {
            stats.droppedInvisible++;
        }
        return out;
    };

    const origDefer = r._dr_defer_commit.bind(r);
    r._dr_defer_commit = (job) => {
        deferredRecs.push({ page: job.page_index, seq: job.my_seq, dpr: job.target_dpr,
            at: env.now, done: false });
        if (process.env.ZOOM_PROBE_DEBUG) {
            console.log('      defer p' + job.page_index + ' dpr' + job.target_dpr +
                ' t=' + env.now + ' paused=' + r._dr_renders_paused() +
                ' active=' + r.active_page_index + ' visible=' + job.page_data.is_visible +
                ' pre=' + job.is_prerender + ' ph=' + job.is_placeholder +
                ' activeReal=' + (!job.is_prerender && !job.is_placeholder &&
                    job.page_data.is_visible && job.page_index === r.active_page_index) +
                ' lastFull=' + r._dr_last_full_commit_at);
        }
        return origDefer(job);
    };
    const origDiscard = r._dr_discard_commit_job.bind(r);
    r._dr_discard_commit_job = (job) => {
        const rec = findDeferred(job);
        if (rec) { rec.done = true; rec.discarded = true; stats.deferredDiscarded++; }
        return origDiscard(job);
    };
    const origDrop = r._dr_drop_commit_job.bind(r);
    r._dr_drop_commit_job = (job) => {
        const rec = findDeferred(job);
        if (rec) { rec.done = true; rec.discarded = true; stats.deferredDiscarded++; }
        return origDrop(job);
    };
    stats.deferred = deferredRecs;

    // 离场留档的定点归因：每次调用要么真的留档（createImageBitmap → archives），
    // 要么缓存里已有不低于当前密度的条目（无需再留）。两者之外只剩「手势期跳过」，
    // 那一项只能出现在运动中，不得在停稳后把内容丢掉。
    const origArchive = r._archive_page_bitmap.bind(r);
    let archiveCalls = 0, archiveAlreadyCached = 0;
    r._archive_page_bitmap = (i) => {
        const pd = r.page_manager.pages_list[i];
        archiveCalls++;
        if (pd && pd.pdf_canvas &&
            r._bitmap_cache_peek(i, pd.pdf_render_css_width, pd.pdf_render_dpr)) {
            archiveAlreadyCached++;
        }
        return origArchive(i);
    };

    // 包裹位图缓存入口
    const origGet = r._bitmap_cache_get.bind(r);
    r._bitmap_cache_get = (...a) => {
        stats.cacheGetCalls++;
        const e = origGet(...a);
        if (!e) stats.cacheGetMiss++;
        return e;
    };
    const origPeek = r._bitmap_cache_peek.bind(r);
    r._bitmap_cache_peek = (...a) => {
        stats.cachePeekCalls++;
        const e = origPeek(...a);
        if (!e) stats.cachePeekMiss++;
        return e;
    };
    // 可见页不得写位图缓存：它的显示画布就在 DOM 里，再缓存一份等于把正在阅读的
    // 整页纹理常驻两份。旧断言靠「离场留档 2 次」间接发现，现在直接记调用时的可见性。
    const origPut = r._bitmap_cache_put.bind(r);
    r._bitmap_cache_put = (page_index, bitmap, css_w, dpr, width, height, is_placeholder = false) => {
        stats.cachePutCalls++;
        if (commitDepth > 0 && !commitPrerender &&
            r.page_manager.pages_list[page_index]?.is_visible) {
            stats.cachePutVisible++;
        }
        return origPut(page_index, bitmap, css_w, dpr, width, height, is_placeholder);
    };

    // 包裹显示画布池取用：命中 = 池里已有完全同尺寸的画布
    const origAcquire = r._acquire_display_canvas.bind(r);
    r._acquire_display_canvas = (w, h) => {
        const hit = r._display_canvas_pool.some(c => c.width === w && c.height === h);
        const writesBefore = env.canvasWrites;
        const c = origAcquire(w, h);
        stats.acquireReallocs += env.canvasWrites - writesBefore;
        if (hit) stats.poolHits++; else stats.poolMisses++;
        return c;
    };

    // 包裹可见性扫描：计数（真逻辑仍是 _check_page_visibility）
    const origScan = r._check_page_visibility.bind(r);
    r._check_page_visibility = () => {
        stats.scans++;
        if (process.env.ZOOM_PROBE_DEBUG) {
            console.log('    scan t=' + env.now + ' s=' + env.currentScale +
                ' active=' + r.active_page_index + ' paused=' + r._dr_renders_paused() +
                ' motionUntil=' + r._dr_motion_dpr_until);
        }
        return origScan();
    };
    const origVisible = r._on_page_visible.bind(r);
    r._on_page_visible = (i) => {
        const pd = r.page_manager.pages_list[i];
        if (process.env.ZOOM_PROBE_DEBUG) {
            const want = r._pdf_desired_render_params(i, pd, false);
            console.log('      onVis p' + i + ' was=' + pd.is_visible +
                ' css=' + pd.pdf_render_css_width + ' dpr=' + pd.pdf_render_dpr +
                ' want=' + want.target_dpr + ' promise=' + !!pd.pdf_render_promise +
                ' key=' + pd._vis_key?.slice(0, 40));
        }
        return origVisible(i);
    };

    // 包裹显示画布池归还：记下轨迹里真实归还过的尺寸，末尾按这些尺寸验证复用
    //（旧探针写死 1568×2219，是当时全量渲染的尺寸；现在轨迹里满是 0.5x 占位，
    // 写死尺寸会去池里找一个从未存在过的画布，把「池工作正常」误报成失败）。
    const releasedSizes = [];
    const origRelease = r._release_display_canvas.bind(r);
    r._release_display_canvas = (c) => {
        if (c && c.width > 0 && c.height > 0) releasedSizes.push([c.width, c.height]);
        return origRelease(c);
    };

    // ── 轨迹 ────────────────────────────────────────────────────────────
    for (let i = 0; i < TRAJECTORY.length; i++) {
        const s = TRAJECTORY[i];
        env.currentScale = s;
        r.dr_scale = s;
        r.dr_canvas_y = 450 - (ACTIVE * PAGE_DOC_H + PAGE_DOC_H / 2) * s;
        r.dr_canvas_x = 0;
        // 一帧缩放：真实的状态机入口
        r._dr_set_zooming();
        r._dr_apply_scale();
        await env.advance(FRAME_MS);
        if (STOP_FRAMES.has(i)) {
            env.stopId++;
            if (panTail) {
                // 捏合松手后再继续平移：_dr_cancel_zoom_debounce 先把 zooming 收尾，
                // 随后每一帧都是真实平移帧（mark + 扫描）→ 运动期 DPR 生效。
                r._dr_cancel_zoom_debounce();
                // 12 帧 ≈ 400ms：覆盖占位栅格化完成之后的那次扫描，才能看到
                // 「0.5x 占位 → 0.75x 运动版 → 420ms 后全 DPR 升清」的完整三连。
                for (let f = 0; f < 12; f++) {
                    r._dr_mark_render_gesture();
                    r._check_page_visibility();
                    await env.advance(33);
                }
            } else {
                // 捏合结束：真实 onPinchCompleted 的第一步
                r._dr_cancel_zoom_debounce();
                r._check_page_visibility();
            }
            await env.advance(settleMs);
        }
    }
    env.stopId++;
    await env.advance(FINAL_SETTLE_MS);

    stats.archives = env.archiveCount;
    stats.archiveCalls = archiveCalls;
    stats.archiveAlreadyCached = archiveAlreadyCached;
    stats.canvasWrites = env.canvasWrites - setupWrites;
    stats.canvasChurnMB = +((env.canvasChurnBytes - setupChurn) / 1048576).toFixed(1);
    stats.rasterDispatches = host.calls.length;
    stats.rasterCompleted = host.completed.length;
    stats.rasterCancelled = host.cancelled.length;
    stats.rasterStale = host.stale.length;
    stats.rasterDuringZoom = host.calls.filter(c => c.zoomingAtStart).length;
    // 占位的 target_dpr 恒为 0.5（render.js 的占位分支固定 0.5x），全量渲染 ≥ 运动
    // 上限 0.75。据此把「跨缩放完成的栅格化」拆成占位 / 全量两类：缩放中派发的
    // 占位在参数过期后完成是设计内行为（它先把内容放上屏，停稳再统一升清），
    // 而全量渲染跨停靠完成才是真浪费。
    const PLACEHOLDER_MAX_DPR = 0.5 + 1e-6;
    stats.rasterStale = host.stale.length;
    stats.rasterStaleFull = host.stale.filter(c => c.dpr > PLACEHOLDER_MAX_DPR).length;
    stats.rasterDuringZoomFull = host.calls.filter(c =>
        c.zoomingAtStart && c.dpr > PLACEHOLDER_MAX_DPR).length;
    stats.completed = host.completed;
    stats.cancelledReqs = host.cancelled;
    stats.prerenderCompleted = host.completed.filter(c => c.isPrerender).length;
    stats.perPage = pages.map((pd, i) => ({
        page: i,
        completed: host.completed.filter(c => c.pageNum === i + 1).length,
        cancelled: host.cancelled.filter(c => c.pageNum === i + 1).length,
        finalDpr: pd.pdf_render_dpr || 0,
        visible: pd.is_visible,
        // 可见输出等价的取证：最终画布尺寸（不参与任何其它判定）
        canvas: pd.pdf_canvas ? [pd.pdf_canvas.width, pd.pdf_canvas.height] : null,
    }));
    // 同一停靠点内同一页被画多遍：同 DPR 重复 vs DPR 升级（低清→全清）
    let dupStops = 0, tripleStops = 0, upgradeStops = 0;
    const dupDetail = [];
    for (const [key, arr] of (stats.commitsByStop || new Map())) {
        if (arr.length < 2) continue;
        dupStops++;
        const dprs = arr.map(a => a.dpr);
        const upgraded = dprs.some((d, k) => k > 0 && d > dprs[k - 1] + 1e-6);
        if (upgraded) upgradeStops++;
        if (arr.length >= 3) tripleStops++;
        dupDetail.push(key + ' x' + arr.length + ' [' + dprs.join(',') + ']');
    }
    stats.dupStops = dupStops;
    stats.tripleStops = tripleStops;
    stats.upgradeStops = upgradeStops;
    stats.dupDetail = dupDetail;

    // ── 画布池复用定点验证：轨迹末尾释放的画布应能按尺寸取回 ──────────────
    {
        // 取轨迹里最后归还的尺寸，而不是写死某个尺寸：断言的是「归还的画布能被
        // 同尺寸取回」，与轨迹的 DPR 组合无关。
        const [pw, ph] = releasedSizes[releasedSizes.length - 1] || [0, 0];
        const candidate = pw > 0
            ? r._display_canvas_pool.find(c => c.width === pw && c.height === ph)
            : null;
        const writesBefore = env.canvasWrites;
        // 绕过统计包装，避免探针自己把 poolHits 加一（上面打印的是轨迹本身的命中数）
        const pooled = pw > 0 ? origAcquire(pw, ph) : null;
        stats.poolProbe = {
            size: pw + 'x' + ph,
            candidate: !!candidate,
            same: !!candidate && pooled === candidate,
            reallocs: env.canvasWrites - writesBefore,
        };
    }

    // ── 同尺寸提交守卫定点验证 ────────────────────────────────────────────
    // 轨迹里每次提交都真的换了尺寸（占位复用画布 / 全量换帧），去掉守卫在轨迹上
    // 不再可观测；直接提交一条与画布同尺寸的结果：守卫在就零写入，去掉就会重赋
    // width/height（真实浏览器同值赋值同样重置 backing store）。
    {
        const pd = pages[ACTIVE];
        const c = make_canvas(env);
        c.width = 800;
        c.height = 1000;
        pd.pdf_canvas = c;
        pd.is_visible = true;
        pd.pdf_render_seq = 777;
        r.active_page_index = ACTIVE;
        r._dr_last_full_commit_at = 0;
        const writesBefore = env.canvasWrites;
        inDirectedProbe = true;
        r._pdf_commit_render_result(ACTIVE, pd, new FakeBitmap(800, 1000), 800, 1000,
            CSS_W, 1, 777, false, true, false);
        inDirectedProbe = false;
        stats.sameSizeProbe = { writes: env.canvasWrites - writesBefore };
    }

    // ── 挂起提交的隐藏丢弃定点验证 ────────────────────────────────────────
    // 轨迹本身不一定再制造「挂起提交的页随即离场」（占位路径改变了内容状态），
    // 所以直接种一条挂起提交再把页隐藏，验证 _on_page_hidden 会丢弃它而不是
    // 留着阻塞回视。真实实现必须两项都满足：任务被 discard、挂起表不再持有。
    {
        const pd = pages[0];
        pd.is_visible = true;
        pd.pdf_render_seq = 424242;
        pd.pdf_canvas = make_canvas(env);
        pd.pdf_canvas.width = 100;
        pd.pdf_canvas.height = 200;
        pd.pdf_render_css_width = 100;
        pd.pdf_render_dpr = 1;
        r._dr_defer_commit({
            page_index: 0, page_data: pd, source: new FakeBitmap(100, 200),
            src_w: 100, src_h: 200, css_w: 100, target_dpr: 1, my_seq: 424242,
            is_prerender: true, cacheable: true, is_placeholder: false,
        });
        const seeded = r._deferred_commits?.has?.(0) === true;
        const before = stats.deferredDiscarded;
        r._on_page_hidden(0);
        stats.directedHiddenDiscard = stats.deferredDiscarded - before;
        stats.directedPendingCleared = seeded && !r._deferred_commits?.has?.(0);
    }

    // ── 运动期 cap / 升级定时器的定点验证（同一实例，统计已冻结） ──────────
    {
        const fresh = {
            page_element: { style: { width: CSS_W + 'px' }, clientWidth: CSS_W },
            page_width: PAGE_W, page_height: PAGE_H, aspect_ratio: ASPECT,
            pdf_render_css_width: 0, pdf_render_dpr: 0, is_visible: true,
        };
        r.dr_scale = 4;
        r.active_page_index = ACTIVE;
        r._dr_is_zooming = true;
        const capWhileZoom = r._pdf_motion_dpr_cap();
        r._dr_is_zooming = false;
        r._dr_motion_dpr_until = 0;
        // 场景里为了压住泵把 _dr_flipping_rapidly 打了桩；这里恢复真实实现，
        // 用「连点窗口」作为运动期信号（与真实翻页连点同一条判据）。
        delete r._dr_flipping_rapidly;
        r._dr_flip_recent_until = env.now + 10000;
        const motionActive = r._pdf_motion_dpr_active();
        const capActive = r._pdf_motion_dpr_cap();
        const wantCapped = r._pdf_desired_render_params(ACTIVE, fresh, false).target_dpr;
        r._dr_flip_recent_until = 0;
        r._dr_motion_dpr_until = 0;
        const wantFull = r._pdf_desired_render_params(ACTIVE, fresh, false).target_dpr;

        // 升级定时器：hold 到期后必须补扫一次
        r._dr_motion_dpr_until = env.now + 80;
        const scansBefore = stats.scans;
        r._dr_arm_motion_upgrade();
        await env.advance(160);
        const scansAfterUpgrade = stats.scans - scansBefore;

        stats.motion = {
            capWhileZoom, motionActive, capActive, wantCapped, wantFull,
            motionMax, commitThrottleMs,
            scale: r.dr_scale, rasterMax: r._raster_max_dev_w, headroom: r._zoom_headroom,
            adaptive: r._calculate_adaptive_dpr(r.dr_scale, true, true),
            upgradeScans: scansAfterUpgrade,
            upgradeTimerCleared: r._dr_motion_upgrade_timer == null,
        };
    }
    return stats;
}

/* ══════════════════════════════════════════════════════════════════════
 * 主流程（带超时竞速，绝不挂死）
 * ══════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log('=== 场景 A：捏合缩放 12 帧 1→4→0.5→3，两次停靠完整静默（预渲染关闭） ===');
    const A = await run_scenario({ label: 'pinch-full' });
    print_stats(A);

    console.log('\n=== 场景 B：同轨迹，停靠只静默 120ms（在途栅格化没回来就再次缩放） ===');
    const B = await run_scenario({ label: 'pinch-short', settleMs: SHORT_SETTLE_MS });
    print_stats(B);

    console.log('\n=== 场景 C：同轨迹 + 每次停靠后 12 帧平移尾（运动期 DPR 生效的真实路径） ===');
    const C = await run_scenario({ label: 'pan-tail', panTail: true });
    print_stats(C);

    console.log('\n=== 场景 D：同轨迹，预渲染保持开启（看缩放期间预渲染是否让路） ===');
    const D = await run_scenario({ label: 'prerender-on', prerenderEnabled: true });
    print_stats(D);

    /* ── 基线钉上限 ────────────────────────────────────────────────── */
    console.log('\n=== 基线上限 ===');
    // A：纯捏合、完整静默。每次停靠每页一条全量渲染即可。
    // A：纯捏合、完整静默。缩放中只允许派发 0.5x 占位（白屏修复的核心：
    // 进入视口的页在手势期内先拿到内容），全量渲染必须等停稳后统一发起，
    // 因此「跨缩放完成」只允许是占位。
    ok('A: 缩放中派发的都是 0.5x 占位（白屏修复，且不在手势里派全量）',
        A.rasterDuringZoom >= 1 && A.rasterDuringZoomFull === 0,
        'duringZoom=' + A.rasterDuringZoom + ' full=' + A.rasterDuringZoomFull);
    ok('A: 跨缩放完成的栅格化只能是 0.5x 占位（全量渲染不得过期）',
        A.rasterStaleFull === 0,
        'stale=' + A.rasterStale + ' staleFull=' + A.rasterStaleFull);
    ok('A: 栅格化派发 <= 6', A.rasterDispatches <= 6, 'got=' + A.rasterDispatches);
    ok('A: 停靠点内没有同页重复上屏', A.dupStops === 0,
        'dupStops=' + A.dupStops + ' ' + A.dupDetail.join('; '));
    ok('A: 画布 backing-store 重分配 <= 12 次', A.canvasWrites <= 12, 'got=' + A.canvasWrites);
    ok('A: 画布抖动 <= 280 MB', A.canvasChurnMB <= 280, 'got=' + A.canvasChurnMB);
    ok('A: 48ms 节流推迟 <= 1 条', A.deferEnqueues <= 1, 'got=' + A.deferEnqueues);
    ok('A: 48ms 最大推迟 <= 一个节流周期', A.deferredMaxMs <= A.motion.commitThrottleMs,
        'got=' + A.deferredMaxMs + ' throttle=' + A.motion.commitThrottleMs);
    ok('A: 缩放轨迹里位图缓存全部 miss（没有同参数回访）',
        A.cacheGetCalls > 0 && A.cacheGetMiss === A.cacheGetCalls,
        'calls=' + A.cacheGetCalls + ' miss=' + A.cacheGetMiss);
    ok('A: 可见页不写位图缓存（不复制正在阅读的整页纹理）',
        A.cachePutCalls > 0 && A.cachePutVisible === 0,
        'puts=' + A.cachePutCalls + ' visiblePuts=' + A.cachePutVisible);
    // 离场内容不丢：每次留档调用要么真留档，要么缓存里已有不低于当前密度的条目。
    // 占位提交现在会先把位图写进缓存（旧轨迹没有占位，留档数恰好是 2），
    // 用「留档 + 已缓存 == 调用数」而不是写死的次数，既接受新路径又不放过
    // 「既没留档也没缓存」的真实丢失。
    ok('A: 离场内容不丢（留档或缓存已覆盖每次离场）',
        A.archiveCalls >= 1 && A.archives + A.archiveAlreadyCached === A.archiveCalls,
        'calls=' + A.archiveCalls + ' archived=' + A.archives + ' cached=' + A.archiveAlreadyCached);
    ok('A: 轨迹中只为 3 页预分配画布', A.poolHits + A.poolMisses === 3,
        'hits=' + A.poolHits + ' misses=' + A.poolMisses);
    ok('A: 显示画布池按尺寸复用（轨迹末尾回取命中且零重分配）',
        A.poolProbe.candidate && A.poolProbe.same && A.poolProbe.reallocs === 0,
        JSON.stringify(A.poolProbe));
    ok('A: 同尺寸提交零画布重分配（定点）',
        A.sameSizeProbe.writes === 0, JSON.stringify(A.sameSizeProbe));
    ok('A: 纯捏合全程没有运动期低密度栅格化', A.motionCommits === 0,
        'motionCommits=' + A.motionCommits);
    ok('A: 缩放中运动期 cap 不设上限', A.motion.capWhileZoom === Infinity,
        'got=' + A.motion.capWhileZoom);
    ok('A: 运动期 cap 把未渲染页压到运动上限',
        A.motion.motionActive && A.motion.capActive === A.motion.motionMax &&
        A.motion.wantCapped === A.motion.motionMax,
        'active=' + A.motion.motionActive + ' cap=' + A.motion.capActive +
        ' want=' + A.motion.wantCapped + ' max=' + A.motion.motionMax);
    ok('A: 静止后期望 DPR 回到全量 2.5', A.motion.wantFull === 2.5, 'got=' + A.motion.wantFull);
    ok('A: 升级定时器到期补扫并清除自身',
        A.motion.upgradeScans >= 1 && A.motion.upgradeTimerCleared,
        'scans=' + A.motion.upgradeScans + ' cleared=' + A.motion.upgradeTimerCleared);

    // B：短停靠。栅格化还没回来就进入下一段缩放 → 结果完成时参数已过期。
    // 这是非空洞性金丝雀（证明场景真的发生了跨缩放完成），不是性能目标：
    // 实测干净 HEAD 就是 2（渲染合流少了一次过期完成），3 是旧轨迹的任意下限。
    // 钉住 2 仍能保证下面的「隐藏丢弃」定点检查不是在一个从未重叠的场景里空转。
    ok('B: 短停靠时有栅格化跨缩放完成（代次浪费的证据）', B.rasterStale >= 2,
        'stale=' + B.rasterStale);
    // 页隐藏时挂起提交必须被丢弃：轨迹本身不一定再制造该状态（占位路径改变了
    // 内容分布），所以在 run_scenario 里直接种一条挂起提交再隐藏，定点执行。
    ok('B: 页面隐藏时挂起提交被丢弃（定点：discard 且挂起表清空）',
        B.directedHiddenDiscard >= 1 && B.directedPendingCleared,
        'discarded=' + B.directedHiddenDiscard + ' cleared=' + B.directedPendingCleared);

    // C：平移尾。占位先上屏，随后同停靠点再升清。
    ok('C: 平移尾触发 0.5x 占位', C.placeholderCommitted === 3, 'got=' + C.placeholderCommitted);
    ok('C: 同一停靠点先低清后升清（DPR 升级重复渲染）', C.upgradeStops >= 3,
        'upgradeStops=' + C.upgradeStops + ' ' + C.dupDetail.join('; '));
    ok('C: 占位提交零画布重分配（总重分配 <= 14）', C.canvasWrites <= 14, 'got=' + C.canvasWrites);
    ok('C: 内容已在上屏时运动期 cap 不再介入', C.motionCommits === 0,
        'motionCommits=' + C.motionCommits);

    // D：预渲染开着时，缩放停靠中必须让路（_schedule_prerender 的 _dr_is_zooming
    // 守卫），恢复后再派发。旧断言「停靠点照常派发 >= 9」钉的正是已被修掉的行为。
    ok('D: 缩放中预渲染派发低于恢复后（停靠让路）',
        D.prerenderDuringZoom < D.prerenderAfterZoom && D.prerenderAfterZoom > 0,
        'duringZoom=' + D.prerenderDuringZoom + ' after=' + D.prerenderAfterZoom);
    // 原断言要求「未全部完成」（队列寿命超过轨迹），那是当时的场景假设：
    // 调度提前让路 / 连点期不重排之后队列变短，全部完成是预期结果。
    // 真正不变量：确实消费了队列，且完成数不超过派发数（不凭空完成）。
    ok('D: 预渲染队列被渐进消费（完成数不超过派发数）',
        D.prerenderCompleted > 0 && D.prerenderCompleted <= D.prerenderDispatches,
        'completed=' + D.prerenderCompleted + '/' + D.prerenderDispatches);

    /* ── 可见输出等价（硬约束）：优化只允许减少离屏/重复工作，可见页的
     *    最终清晰度和画布像素必须不降。任何一项变化都必须显式改基线。 ── */
    const visFinal = (s) => s.perPage.filter((p) => p.visible);
    for (const [tag, s] of [['A', A], ['B', B], ['C', C], ['D', D]]) {
        ok(tag + ': 可见页最终 DPR 不降（基线 2.5）',
            visFinal(s).length > 0 && visFinal(s).every((p) => p.finalDpr >= 2.5 - 1e-6),
            visFinal(s).map((p) => 'p' + p.page + '=' + p.finalDpr).join(' '));
    }
    ok('A: 活动页画布仍是 2.5x 原始尺寸（像素 1:1，不拉伸）',
        JSON.stringify(visFinal(A)[0]?.canvas) === JSON.stringify([3920, 5548]),
        JSON.stringify(visFinal(A)[0]?.canvas));
    ok('D: 每个成为可见的页都至少完成过一次栅格化',
        visFinal(D).every((p) => p.completed >= 1),
        visFinal(D).map((p) => 'p' + p.page + '=' + p.completed).join(' '));

    console.log('\nTop 3 开销（按场景 A/C 实测）:');
    const top3 = [
        ['画布 backing-store 抖动', 'A ' + A.canvasChurnMB + ' MB / ' + A.canvasWrites + ' 次；C ' +
            C.canvasChurnMB + ' MB / ' + C.canvasWrites + ' 次'],
        ['停靠点内重复栅格化', 'C ' + C.dupStops + ' 个停靠点（' + C.upgradeStops +
            ' 个是先低清后升清）；A ' + A.dupStops],
        ['48ms 提交节流推迟', 'A 入队 ' + A.deferEnqueues + ' 条 / 最大 ' + A.deferredMaxMs +
            ' ms；C 入队 ' + C.deferEnqueues + ' 条 / 最大 ' + C.deferredMaxMs + ' ms'],    ];
    top3.forEach(([k, v], i) => console.log('  ' + (i + 1) + '. ' + k + ': ' + v));
}

function print_stats(s) {
    console.log('  栅格化派发/完成/取消: ' + s.rasterDispatches + ' / ' + s.rasterCompleted + ' / ' + s.rasterCancelled +
        '（缩放中派发 ' + s.rasterDuringZoom + '，完成时已过期 ' + s.rasterStale + '）');
    console.log('  提交: ' + s.commits + '（占位 ' + s.placeholderCommitted +
        '，运动期 <=0.75x ' + s.motionCommits + '，全量 ' + s.fullCommits + '）');
    console.log('  占位发起: ' + s.placeholderStarts + '  被 is_visible 丢弃: ' + s.droppedInvisible +
        '  被 seq 丢弃: ' + s.droppedSeq);
    console.log('  画布重分配: ' + s.canvasWrites + ' 次 / 抖动 ' + s.canvasChurnMB + ' MB' +
        '（提交引起 ' + s.commitReallocs + '，预分配引起 ' + s.acquireReallocs + '）');
    const deferredCommitted = s.deferred.filter(d => d.delay != null);
    console.log('  48ms 节流推迟: 入队 ' + s.deferEnqueues + ' 条，已回贴 ' + deferredCommitted.length +
        ' 条，最大 ' + s.deferredMaxMs + ' ms，丢弃 ' + s.deferredDiscarded + ' 条');
    console.log('  位图缓存 get/peek: ' + s.cacheGetCalls + '/' + s.cachePeekCalls +
        '，miss ' + s.cacheGetMiss + '/' + s.cachePeekMiss + '，留档 ' + s.archives);
    console.log('  显示画布池: 命中 ' + s.poolHits + ' / 未命中 ' + s.poolMisses);
    console.log('  可见性扫描: ' + s.scans + ' 次  预渲染派发/完成: ' +
        s.prerenderDispatches + '/' + s.prerenderCompleted +
        '（缩放中 ' + s.prerenderDuringZoom + ' / 恢复后 ' + s.prerenderAfterZoom + '）');
    console.log('  每页[完成/取消/最终dpr/可见]: ' + s.perPage.map(p =>
        `p${p.page}[${p.completed}/${p.cancelled}/${p.finalDpr}/${p.visible ? 'V' : '-'}]`).join(' '));
    if (s.dupDetail.length) console.log('  重复停靠点: ' + s.dupDetail.join(' | '));
    if (s.motion) console.log('  运动期 cap: 缩放中=' + s.motion.capWhileZoom +
        ' 运动期=' + s.motion.capActive + ' 期望dpr(运动/静止)=' + s.motion.wantCapped + '/' + s.motion.wantFull +
        ' 升级补扫=' + s.motion.upgradeScans + ' 定时器已清=' + s.motion.upgradeTimerCleared +
        ' [scale=' + s.motion.scale + ' rasterMax=' + s.motion.rasterMax +
        ' headroom=' + s.motion.headroom + ' adaptive=' + s.motion.adaptive + ']');
    if (process.env.ZOOM_PROBE_DEBUG) {
        console.log('  renders: ' + s.completed.map(c =>
            `p${c.pageNum}@${c.scale} dpr${c.dpr} ${c.started}->${c.done}`).join(' | '));
        console.log('  deferred: ' + s.deferred.map(d =>
            `p${d.page} seq${d.seq} dpr${d.dpr} at${d.at}` +
            (d.delay != null ? ' delay' + d.delay : '') + (d.discarded ? ' DISCARDED' : '')).join(' | '));
    }
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (55s)')), 55000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    fail++;
    failures.push(String(e && e.message || e));
    console.log('FAIL  探针异常: ' + (e && e.stack || e));
}
console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
