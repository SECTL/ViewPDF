/**
 * zoom-blank-probe.mjs —— 「缩放时笔迹和页面白屏、随后恢复」的执行型探针
 *
 * 与 reader-blank-page.mjs 的区别：那份测的是单个方法的**状态机**，本文件跑的是
 * 一条完整的缩放时间线——真实方法（_dr_set_zooming / _dr_apply_scale /
 * _dr_sync_transform / _check_page_visibility / _on_page_visible /
 * _on_page_hidden / _render_pdf_page_direct / _pdf_commit_render_result /
 * _dr_flush_deferred_commits / _archive_page_bitmap / _set_page_box_size …）
 * 配 mock 的 DOM、渲染线程宿主与虚拟时钟，逐帧记录每页的**物理状态**
 * （画布像素是否真的存在）与**写入者**（在途渲染 / 挂起提交 / 占位）。
 *
 * 白屏的判据不是「守卫值是否为零」，而是：
 *   页在视口内（由本文件独立的几何 oracle 判定） &&
 *   画布没有像素 &&
 *   没有任何写入者能在有限帧内把它画回来
 * 三者同时成立即 BLANK。守卫与像素不一致本身就是缺陷（无论哪边撒谎）。
 *
 * 每条怀疑点一节，输出 PASS（排除）/ FAIL（坐实）与证据。
 * 所有异步等待都经 settle() 与真实超时竞速：永不 settle 的 promise 让本探针
 * 以「超时 FAIL」退出，而不是空事件循环静默退出 0。
 *
 * 用法：node tests/zoom-blank-probe.mjs
 * READER_SRC 可指向变异后的拼接源码（zoom-blank-probe-mutation.mjs 用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_reader_source_from_env, strip_module_syntax } from './_reader-source.mjs';

const SRC = strip_module_syntax(read_reader_source_from_env());
const RC_SRC = fs.readFileSync(
    path.join('src', 'modules', 'canvas', 'resolution-controller.js'), 'utf8')
    .replace(/window\.ResolutionController = new ResolutionController\(\);\s*$/, '');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
        Object.is(got, want));
}

/* ───────────── 真实超时竞速：虚拟时钟永不走 => 探针必须自己报超时 ───────────── */
const realSetTimeout = globalThis.setTimeout;
function settle(promise, label, ms = 5000) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = realSetTimeout(() => reject(new Error(`TIMEOUT ${ms}ms: ${label}`)), ms);
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* ───────────── 未处理拒绝收集：探针自身不得制造/遗留 ───────────── */
const unhandled = [];
process.on('unhandledRejection', (e, p) => { unhandled.push(e); console.log('UNHANDLED', e?.__from, 'promise', p?.__id, 'page', p?.__page); });

/* ───────────── 虚拟时钟 / 定时器 / rAF ───────────── */
let clock = 0;
let timerSeq = 0;
const timers = new Map();     // id -> { due, fn }
let rafSeq = 0;
const rafs = new Map();       // id -> fn
function vSetTimeout(fn, ms = 0) {
    const id = ++timerSeq;
    timers.set(id, { due: clock + Math.max(0, ms || 0), fn });
    return id;
}
function vClearTimeout(id) { timers.delete(id); }
function vRaf(fn) { const id = ++rafSeq; rafs.set(id, fn); return id; }
function vCancelRaf(id) { rafs.delete(id); }
function frameAt() {
    // 用 epsilon 避开浮点边界：16.7*31 与 517.6999999999999 相等时，
    // 朴素的 floor+1 会反复返回同一时刻，advance 永远推进不了。
    const k = Math.floor(clock / 16.7 + 1e-7);
    return (k + 1) * 16.7;
}
function nextTimer() {
    let best = null;
    for (const [id, t] of timers) {
        if (!best || t.due < best.due || (t.due === best.due && id < best.id)) best = { id, due: t.due, fn: t.fn };
    }
    return best;
}
/** 推进虚拟时间：先跑到期的定时器/rAF，保持帧节奏。 */
function advance(ms) {
    const end = clock + ms;
    let guard = 0;
    for (;;) {
        if (++guard > 200000) throw new Error(`advance(${ms}) did not converge at clock=${clock}; timers=` +
            [...timers.entries()].slice(0, 6).map(([id, t]) => `${id}@${t.due}`).join(',') +
            `; rafs=${rafs.size}`);
        const t = nextTimer();
        const f = frameAt();
        const timerDue = t ? t.due : Infinity;
        if (timerDue <= Math.min(end, f)) {
            clock = Math.max(clock, timerDue);
            timers.delete(t.id);
            t.fn();
            continue;
        }
        if (f <= end) {
            clock = f;
            if (rafs.size) {
                const batch = [...rafs.entries()];
                rafs.clear();
                for (const [, fn] of batch) fn(clock);
            }
            continue;
        }
        break;
    }
    clock = end;
}
/** 清空微任务队列（异步方法链的每一层 await 各占一跳）。 */
async function flush(n = 80) {
    for (let i = 0; i < n; i++) await Promise.resolve();
}

/* ───────────── 画布 / 位图 / DOM ───────────── */
class ProbeBitmap {
    constructor(w = 1, h = 1) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}
let canvasReallocs = 0;
let drawImageThrows = 0;
function makeCanvas() {
    let w = 0, h = 0;
    const canvas = {
        className: '', style: {}, parentNode: null, __pooled: false, painted: false,
        dataset: {}, classList: {
            _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); }, toggle(c, on) { if (on) this._s.add(c); else this._s.delete(c); },
        },
        setAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
        removeAttribute() {}, addEventListener() {}, removeEventListener() {},
        appendChild(c) { c.parentNode = this; return c; },
        removeChild(c) { c.parentNode = null; return c; },
        replaceChild(n) { n.parentNode = this; return n; },
        remove() { if (this.parentNode) this.parentNode.removeChild(this); },
        get width() { return w; },
        set width(v) { v = v | 0; if (v !== w) { w = v; canvas.painted = false; canvasReallocs++; } },
        get height() { return h; },
        set height(v) { v = v | 0; if (v !== h) { h = v; canvas.painted = false; canvasReallocs++; } },
        getContext() { return canvas._ctx; },
    };
    canvas._ctx = {
        setTransform() {}, save() {}, restore() {}, beginPath() {}, moveTo() {},
        quadraticCurveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() {}, ellipse() {},
        fillRect() {}, clearRect() {},
        drawImage(src) {
            if (drawImageThrows > 0) { drawImageThrows--; throw new Error('drawImage failed'); }
            if (src && src.closed) throw new Error('drawImage on a closed bitmap');
            if (src && (src.width | 0) > 0 && (src.height | 0) > 0) canvas.painted = true;
        },
    };
    return canvas;
}
function makeGenericElement(tag = 'div') {
    const el = {
        tagName: String(tag).toUpperCase(), className: '', style: {}, dataset: {},
        children: [], parentNode: null, innerHTML: '', textContent: '',
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); },
            toggle(c, on) { if (on === undefined ? this._s.has(c) : !on) this._s.delete(c); else this._s.add(c); },
        },
        appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
        prepend(c) { this.children.unshift(c); c.parentNode = this; return c; },
        insertBefore(c) { this.children.unshift(c); c.parentNode = this; return c; },
        removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
        replaceChild(n, o) { const i = this.children.indexOf(o); if (i >= 0) this.children[i] = n; n.parentNode = this; o.parentNode = null; return o; },
        replaceChildren(...cs) { this.children = cs; for (const c of cs) c.parentNode = this; },
        remove() { if (this.parentNode) this.parentNode.removeChild(this); },
        querySelector() { return null; }, querySelectorAll() { return []; },
        setAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
        removeAttribute() {}, addEventListener() {}, removeEventListener() {},
        getBoundingClientRect() { return { top: 0, left: 0, right: 100, bottom: 100, width: 100, height: 100 }; },
        focus() {}, select() {}, closest() { return null; },
    };
    return el;
}
function matchesClass(el, cls) {
    const want = cls.replace(/^\./, '');
    if (!el) return false;
    if (String(el.className || '').split(/\s+/).includes(want)) return true;
    return !!(el.classList && el.classList.contains && el.classList.contains(want));
}
function findIn(el, selector, all = false) {
    const out = [];
    const walk = (node) => {
        for (const c of node.children || []) {
            if (selector.startsWith('.') && matchesClass(c, selector)) out.push(c);
            walk(c);
        }
    };
    walk(el);
    return all ? out : (out[0] || null);
}
function makePageElement(i) {
    const el = makeGenericElement('div');
    el.className = 'doc-reader-page';
    el.dataset.page = String(i);
    el.style.width = '800px';
    el.style.height = '500px';
    el.offsetTop = 0;
    el.offsetHeight = 500;
    el.querySelector = (sel) => findIn(el, sel);
    el.querySelectorAll = (sel) => findIn(el, sel, true);
    return el;
}

const documentStub = {
    getElementById: () => null,
    addEventListener() {}, removeEventListener() {},
    body: { appendChild() {} }, activeElement: null,
    createElement(tag) {
        if (tag === 'canvas') return makeCanvas();
        return makeGenericElement(tag);
    },
    createDocumentFragment() {
        const frag = makeGenericElement('fragment');
        frag.appendChild = function (c) { this.children.push(c); c.parentNode = this; return c; };
        return frag;
    },
    querySelector: () => null, querySelectorAll: () => [],
};
const windowStub = {
    state: {}, DRAW_CONFIG: {
        dynamicDprEnabled: true, dprMax: 4, dprMin: 1, dprStep: 0.25,
        momentumEnabled: true, baseDpr: 1.5, dprLimit: 0,
    },
    innerWidth: 832, innerHeight: 900, devicePixelRatio: 1.5,
    requestIdleCallback: (fn) => vSetTimeout(fn, 1),
    cancelIdleCallback: (id) => vClearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
};

/* ───────────── 类装载：真实 resolution-controller + 真实阅读器类体 ───────────── */
const stubs = `
const InputSource = class {}, PinchZoomSourceV2 = class {}, ZoomWallDamper = class {};
const DocumentReaderPageManager = class { constructor() { this.pages_list = []; this.current_index = -1; } };
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class {}, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
const PINCH_ANNOTATE_SCALE_ARM_PX = 40;
`;
const start = SRC.indexOf('const PDF_DPR_LADDER');
const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
const loaded = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'cancelIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
    RC_SRC + '\n' + stubs + SRC.slice(start, end) +
    '\nreturn { DocumentReaderManager, ResolutionController };',
)(windowStub, documentStub, { now: () => clock }, vRaf, vCancelRaf,
  (fn) => vSetTimeout(fn, 1), (id) => vClearTimeout(id), vSetTimeout, vClearTimeout,
  ProbeBitmap, async () => new ProbeBitmap(), { getItem: () => null },
  () => ({ paddingTop: '16px', rowGap: '16px' }), function RO() {}, function IO() {},
  { log() {}, warn() {}, error() {}, info() {}, debug() {} }, function W() {});
const Reader = loaded.DocumentReaderManager;
windowStub.ResolutionController = new loaded.ResolutionController();

/* ───────────── 世界模型 ───────────── */
const PAGE_W = 800;
const PAGE_H = 500;
const GAP = 16;
const PAD = 16;
const CONTAINER_H = 900;
const CONTAINER_W = 832;   // _get_page_base_width = 832 - 32 = 800

function makeOverlay() {
    return {
        hidden: false, shown: 0, hides: 0, syncs: [], invalidates: 0,
        hide() { this.hidden = true; this.hides++; },
        show() { this.hidden = false; this.shown++; },
        sync_dpr_now(s) { this.syncs.push(s); },
        invalidate_transform() { this.invalidates++; },
    };
}
function makeTileRenderer() {
    return {
        tileInfos: [], estimate_bytes: () => 0, destroy() {},
        update_visible_tile_dpr() {}, rebuild_all() {}, mark_all() {},
        mark_strokes_changed() {}, add_stroke() {}, get_visible_keys: () => new Set(),
        infos_for_segment: () => [], diag_content_ratio: () => ({}),
        _strokeHistoryRef: null, _recreate_tile() {},
    };
}
function makePageManager(n) {
    const pages = [];
    for (let i = 0; i < n; i++) {
        const el = makePageElement(i);
        el.offsetTop = PAD + i * (PAGE_H + GAP);
        pages.push({
            index: i, page_num: i + 1, render_mode: 'pdfjs',
            is_visible: false, is_virtualized: false, loaded: true,
            page_element: el,
            pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
            pdf_render_promise: null, pdf_render_inflight: null,
            pdf_render_task: null, pdf_render_task_promise: null,
            _dr_placeholder_done: false, _dr_commit_pending: false,
            _dr_render_worker_active: false, _vis_key: null,
            _visible_cleanup_timeout_id: null, stroke_history: [],
            is_tiles_initialized: true, tile_renderer: makeTileRenderer(),
            _tiles_container: null, _img_el: null,
            aspect_ratio: PAGE_W / PAGE_H, page_width: PAGE_W, page_height: PAGE_H,
            coord_width: PAGE_W, coord_height: PAGE_H,
        });
    }
    return {
        pages_list: pages, current_index: 0,
        get_current_page() { return pages[this.current_index] || null; },
        switch_page(i) { if (i === this.current_index) return false; this.current_index = i; return true; },
        get_page_count() { return pages.length; },
    };
}
function makeRenderHost() {
    const pending = [];
    const cancelled = (from) => {
        const e = new Error('cancelled'); e.name = 'RenderingCancelledException'; e.__from = from; return e;
    };
    const host = {
        available: true, pending, throttled: [],
        ensure_document: async () => true,
        // 渲染线程已持有本文档：首帧豁免（_render_pdf_page_direct 的
        // skip_worker_for_first）不生效，本探针继续验证 worker 路径。
        // 缺这个方法会被当成「worker 还没解析完」，首帧径直流向主线程。
        has_document: () => true,
        render(pageNum, cssW, dpr, isPrerender) {
            // 与真实宿主一致：按页合流，同页旧请求立即作废（调用方的 seq 守卫
            // 本就会丢弃过期结果）。取消/替换的 promise 一律挂 noop catch，
            // 与 render-worker-host.js 相同，避免探针本身制造未处理拒绝。
            const old_i = pending.map((p) => p.pageNum).lastIndexOf(pageNum);
            if (old_i >= 0) {
                const [old] = pending.splice(old_i, 1);
                old.reject(cancelled('coalesce:' + pageNum));
            }
            const promise = new Promise((resolve, reject) => {
                pending.push({ pageNum, cssW, dpr, isPrerender, resolve, reject });
            });
            promise.__id = ++host.__seq;
            promise.__page = pageNum;
            promise.catch(() => {});
            return promise;
        },
        cancel_render(pageNum) {
            // 真实宿主按 _by_page 取消**最新**一条请求
            const i = pending.map((p) => p.pageNum).lastIndexOf(pageNum);
            if (i < 0) return;
            const [p] = pending.splice(i, 1);
            p.reject(cancelled('cancel_render:' + pageNum));
        },
        set_throttled(on) { this.throttled.push(on); },
        /** 完成某页在途渲染（渲染线程结果）。 */
        settle(pageNum, opts = {}) {
            const i = pending.findIndex((p) => p.pageNum === pageNum);
            if (i < 0) throw new Error('没有在途渲染: page ' + pageNum);
            const [p] = pending.splice(i, 1);
            const w = opts.width || Math.ceil(p.cssW * p.dpr);
            const h = opts.height || Math.ceil(w / (PAGE_W / PAGE_H));
            p.resolve({ bitmap: new ProbeBitmap(w, h), width: w, height: h, pageW: PAGE_W, pageH: PAGE_H });
        },
        fail(pageNum, err = new Error('render blew up')) {
            const i = pending.findIndex((p) => p.pageNum === pageNum);
            if (i < 0) throw new Error('没有在途渲染: page ' + pageNum);
            const [p] = pending.splice(i, 1);
            p.reject(err);
        },
    };
    host.set_throttled = host.set_throttled.bind(host);
    return host;
}

function makeContainer() {
    return {
        clientWidth: CONTAINER_W, clientHeight: CONTAINER_H,
        getBoundingClientRect: () => ({ top: 0, bottom: CONTAINER_H, left: 0, right: CONTAINER_W, width: CONTAINER_W, height: CONTAINER_H }),
        addEventListener() {}, removeEventListener() {}, appendChild() {},
    };
}

/**
 * 组装一个「真实方法 + mock 环境」的阅读器。
 * @param {{pages?:number, virtualize?:boolean, prerender?:boolean}} opts
 */
function makeReader(opts = {}) {
    const n = opts.pages ?? 6;
    const r = new Reader();
    r.is_open = true;
    r._scroll_container = makeContainer();
    r._zoom_wrapper = makeGenericElement('div');
    r._zoom_wrapper.className = 'dr-zoom-wrapper';
    r._zoom_wrapper.getBoundingClientRect = () => ({
        top: PAD + r.dr_canvas_y, left: r.dr_canvas_x,
        width: PAGE_W, height: 4000,
    });
    r.page_manager = makePageManager(n);
    r.active_page_index = 0;
    r.page_manager.current_index = 0;
    // 本探针用虚拟时钟快进：有界等待的超时会在这里被误触发（getPage 故意
    // 永不完成），刷出成百上千条 RenderTimeoutError。超时语义本身由
    // reader-blank-page 的 F3 用真实定时器覆盖，这里关闭它。
    r._render_wait_max_ms = Number.MAX_SAFE_INTEGER;
    r.batch_draw = { overlay: makeOverlay(), _tileRenderer: null };
    r._render_host = makeRenderHost();
    r._dom_virtualize = opts.virtualize
        ? () => (r.page_manager?.pages_list?.length || 0) > 2
        : () => false;
    r._prerender_enabled = opts.prerender === true;
    r._pages_with_tiles = new Set(r.page_manager.pages_list.map((_, i) => i));
    r._active_folder = {
        pdfDoc: {
            cleanup: null,
            // 主线程路径在探针里永不完成：只验证「结果被门控/挂起」的时序，
            // 不让一个真实的 getPage 失败打断探针（也不制造未处理拒绝）。
            getPage: () => new Promise(() => {}),
        },
        pages: [], reloadPath: 'x.pdf',
    };
    r._get_active_folder = () => r._active_folder;
    r._pdf_page_cache = new Map();
    r._dr_prev_visible = null;
    r._dr_flip_target = -1;
    r._dr_flip_recent_until = 0;
    r._dr_motion_dpr_until = 0;
    r._dr_motion_upgrade_timer = null;
    r._dr_zoom_deadline = 0;
    r._dr_wheel_frame_bound = null;
    r._wheel_raf_id = null;

    // 记录型探针
    r.__log = [];
    r._dr_diag = (k, d) => r.__log.push(['diag', k, d]);
    r._dr_diag_sentinel = () => {};
    r._dr_diag_dump = () => {};
    r._preload_nearby_images = () => {};
    r._update_page_indicator = () => {};
    r._sync_page_buttons = () => {};
    r._schedule_prerender = (...a) => r.__log.push(['prerender', a]);
    r._dr_start_prerender_pump = () => {};
    r._handle_render_failure = (i) => r.__log.push(['render-fail', i]);
    r._init_page_tiles = (i) => {
        const pd = r.page_manager.pages_list[i];
        if (!pd) return;
        pd.is_tiles_initialized = true;
        pd.tile_renderer = pd.tile_renderer || makeTileRenderer();
        r._pages_with_tiles.add(i);
        r.__log.push(['tile-init', i]);
    };
    // 页位置：按真实布局赋值（非虚拟化路径读 offsetTop/offsetHeight）
    for (let i = 0; i < n; i++) {
        const pd = r.page_manager.pages_list[i];
        pd.page_element.offsetTop = PAD + i * (PAGE_H + GAP);
        pd.page_element.offsetHeight = PAGE_H;
    }
    return r;
}

/** 独立的几何 oracle：页 i 在视口内吗？（与 _check_page_visibility 同一数学模型，但独立实现） */
function oracleIntersects(r, i) {
    const wrapperTop = PAD + r.dr_canvas_y;   // 容器 top(0) + 容器 padding + translate
    const top = PAD + i * (PAGE_H + GAP);
    const visualTop = wrapperTop + top * r.dr_scale;
    const visualBottom = visualTop + PAGE_H * r.dr_scale;
    return visualBottom > 0 && visualTop < CONTAINER_H;
}

/** 物理状态：画布真有像素 / 有写入者 / 被标记可见 */
function pageState(r, i) {
    const pd = r.page_manager.pages_list[i];
    const painted = !!(pd.pdf_canvas && pd.pdf_canvas.painted);
    // 写入者 = 真能把内容送进这块画布的异步路径。占位标志本身**不算**写入者：
    // 它的 promise 一旦结束却没有内容，标志残留就是死锁（这正是要抓的）。
    const writer = !!pd.pdf_render_promise || r._deferred_commits.has(i) ||
        pd.pdf_render_task != null;
    return { pd, painted, writer, marked: pd.is_visible === true, truly: oracleIntersects(r, i) };
}

/**
 * 检查一整帧的不变式：
 *  - 视口内的页不得「无像素且无写入者」；
 *  - 标记可见的集合必须与几何 oracle 一致（误判 hidden/visible）。
 */
function checkFrame(r, label, opts = {}) {
    const bad = [];
    for (let i = 0; i < r.page_manager.pages_list.length; i++) {
        const st = pageState(r, i);
        if (st.truly && !st.painted && !st.writer) bad.push({ i, kind: 'blank-no-writer', st });
        if (st.truly !== st.marked && !opts.allowMarkMismatch) bad.push({ i, kind: 'vis-mismatch', st });
    }
    return bad;
}

function contentPage(r, i, dpr = 1) {
    const pd = r.page_manager.pages_list[i];
    const c = makeCanvas();
    c.width = Math.ceil(800 * dpr);
    c.height = Math.ceil(500 * dpr);
    c.painted = true;
    c.className = 'doc-reader-pdf-canvas';
    pd.page_element.appendChild(c);
    pd.pdf_canvas = c;
    pd.pdf_render_css_width = 800;
    pd.pdf_render_dpr = dpr;
    pd.pdf_render_seq = (pd.pdf_render_seq || 0) + 1;
    return pd;
}

/** 把手头所有在途渲染都完成掉，并让帧跑几轮（flush/节流回贴都是 rAF 驱动的），
 *  世界进入静止。 */
async function settleAll(r, frames = 4) {
    for (let k = 0; k < frames; k++) {
        await flush();
        while (r._render_host.pending.length) {
            r._render_host.settle(r._render_host.pending[0].pageNum);
            await flush();
        }
        advance(16.7);
    }
    await flush();
}

/* ═══════════════════════════════════════════════════════════════════
 * S0. 基线：真实 _check_page_visibility 在几何上标记可见页
 * ═══════════════════════════════════════════════════════════════════ */
console.log('=== S0. 基线 ===');
{
    const r = makeReader();
    r._check_page_visibility();
    await flush();
    eq('scale=1 时页 0 可见', r.page_manager.pages_list[0].is_visible, true);
    eq('scale=1 时页 1 可见（部分）', r.page_manager.pages_list[1].is_visible, true);
    eq('scale=1 时页 2 不可见', r.page_manager.pages_list[2].is_visible, false);
    ok('prev_visible 已记录', [...r._dr_prev_visible].sort().join() === '0,1');
    // 页 0 已有内容：后续帧的基础
    contentPage(r, 0, 1);
    const bad = checkFrame(r, 'baseline');
    if (bad.length) console.log('      bad:', bad.map((b) => `${b.i}:${b.kind} truly=${b.st.truly} marked=${b.st.marked} painted=${b.st.painted} writer=${b.st.writer}`).join(' | '));
    eq('基线帧无 BLANK 且可见集一致', bad.length, 0);
}

/* ═══════════════════════════════════════════════════════════════════
 * S1. 手势期逐页状态：_dr_apply_scale 使守卫失效后，
 *     占位/挂起提交的生命周期是否留下「空白且无写入者」
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S1. 手势期逐页状态 ===');

/** 缩放期间真实 _dr_set_zooming + _dr_apply_scale（pinch 每帧做的事：
 *  更新 scale/位置 → 手势门控 → 写 transform；_dr_apply_scale 内含 overlay 失效）。 */
function zoomFrame(r, newScale, anchorY) {
    const ratio = newScale / r.dr_scale;
    r.dr_canvas_y = anchorY - (anchorY - r.dr_canvas_y) * ratio;
    r.dr_scale = newScale;
    r.dr_cached_inv_scale = 1 / newScale;
    r._dr_set_zooming();
    r._dr_apply_scale();
}

// S1a：占位在途 → 页面离屏（hidden 复位）→ 同一手势内回视：必须有写入者
async function s1a() {
    const r = makeReader();
    r._check_page_visibility();
    await settleAll(r);
    const pd = r.page_manager.pages_list[2];
    pd.pdf_canvas = null;
    pd.pdf_render_css_width = 0;
    // 手势期：占位分支发起 0.5x 占位
    r._render_pause_until = clock + 120;
    r._dr_is_zooming = true;
    r._on_page_visible(2);
    await flush();
    ok('S1a 占位分支发起渲染', !!pd.pdf_render_promise && pd._dr_placeholder_done === true);
    // 占位在途时离屏
    r._on_page_hidden(2);
    ok('S1a 离屏复位占位资格', pd._dr_placeholder_done === false);
    // 同一手势内回视（缩放补扫）
    r._on_page_visible(2);
    ok('S1a 回视后仍有写入者（新占位或真实渲染）',
        !!pd.pdf_render_promise || r._deferred_commits.has(2) || !!pd.pdf_canvas);
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
}

// S1b：挂起提交 → 离屏：位图进缓存、pending 清空；回视走缓存回贴（零栅格化）
async function s1b() {
    const r = makeReader();
    r._check_page_visibility();
    await settleAll(r);
    const pd = r.page_manager.pages_list[0];
    ok('S1b 前置：页 0 已有内容', !!pd.pdf_canvas && pd.pdf_canvas.painted);
    // 手势期一个真实渲染完成 → 挂起提交
    r._dr_is_zooming = true;
    const bm = new ProbeBitmap(800, 500);
    pd._dr_commit_pending = true;
    r._deferred_commits.set(0, {
        page_index: 0, page_data: pd, source: bm, src_w: 800, src_h: 500,
        css_w: 800, target_dpr: 1.5, my_seq: pd.pdf_render_seq, is_prerender: false,
        cacheable: true, is_placeholder: false,
    });
    // 离屏：挂起提交被取消（位图按归属入缓存）
    r._on_page_hidden(0);
    eq('S1b 离屏清空本页挂起项', r._deferred_commits.has(0), false);
    eq('S1b 离屏复位 pending 标志', pd._dr_commit_pending, false);
    ok('S1b 离屏位图已入缓存', r._page_bitmap_cache.has(0));
    // 回视：位图缓存快速路径，零渲染请求
    const pendingBefore = r._render_host.pending.length;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._on_page_visible(0);
    await flush();
    eq('S1b 回视走缓存回贴（无新渲染请求）', r._render_host.pending.length, pendingBefore);
    ok('S1b 回视后画布有像素', !!pd.pdf_canvas && pd.pdf_canvas.painted);
}

// S1c：手势期 _dr_apply_scale 使目标 DPR 失效 → 渲染被门控 → 停手后必须有人补
async function s1c() {
    const r = makeReader();
    r._check_page_visibility();
    await settleAll(r);
    const pd = r.page_manager.pages_list[0];
    const dprBefore = pd.pdf_render_dpr;
    // 手势中放大：目标 DPR 上升，但渲染被门控
    r._dr_is_zooming = true;
    r._render_pause_until = clock + 120;
    r.dr_scale = 2;
    r._on_page_visible(0);
    await flush();
    eq('S1c 手势期不启动真实升清', r._render_host.pending.filter((p) => p.pageNum === 1).length, 0);
    ok('S1c 旧内容仍在（画布有像素）', pd.pdf_canvas.painted);
    // 停手：_dr_set_zooming 的 finish 路径（真实）
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_set_zooming();
    advance(150);
    await flush();
    ok('S1c 停手后启动升清渲染', r._render_host.pending.some((p) => p.pageNum === 1));
    r._render_host.settle(1);
    await flush();
    ok('S1c 升清提交后 dpr 提升', (pd.pdf_render_dpr || 0) > dprBefore,
        `before=${dprBefore} after=${pd.pdf_render_dpr}`);
}

// S1d：占位渲染结果被 seq 取代后，标志是否残留成「无人写入」（可达性检查）
async function s1d() {
    const r = makeReader();
    r._check_page_visibility();
    const pd = r.page_manager.pages_list[0];
    pd.pdf_canvas = null; pd.pdf_render_css_width = 0;
    r._dr_is_zooming = true;
    r._render_pause_until = clock + 120;
    r._on_page_visible(0);                 // 占位 1
    const p1 = r._render_host.pending.find((p) => p.pageNum === 1);
    // 首屏豁免路径启动真实渲染（同一页），seq 前移
    r._pending_first_render = true;
    r._render_pdf_page_direct(0, true);
    await flush();
    ok('S1d 真实渲染已接管（seq 前移）', r._render_host.pending.filter((p) => p.pageNum === 1).length >= 1);
    r._render_host.settle(1);               // 完成新渲染
    await flush();
    if (p1) { try { p1.reject(Object.assign(new Error('cancelled'), { name: 'RenderingCancelledException' })); } catch (_) {} }
    await flush();
    const st = pageState(r, 0);
    ok('S1d 被接管后页面仍有像素或写入者', st.painted || st.writer,
        `painted=${st.painted} writer=${st.writer} placeholder=${pd._dr_placeholder_done}`);
}

await settle(s1a(), 'S1a');
await settle(s1b(), 'S1b');
await settle(s1c(), 'S1c');
await settle(s1d(), 'S1d');

/* ═══════════════════════════════════════════════════════════════════
 * S2. 缩放中 hidden 差集是否误判（按落点逻辑位置 vs 屏幕真实位置）
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S2. 缩放中的 hidden 差集 ===');
{
    const r = makeReader();
    r._check_page_visibility();
    await settleAll(r);
    // 事件日志：定位「占位标志残留但无写入者」的成因
    r.__ev = [];
    const realRender = r._render_pdf_page_direct.bind(r);
    r._render_pdf_page_direct = (i, force, pre, ph) => {
        r.__ev.push(`render p${i} force=${force ? 1 : 0} pre=${pre ? 1 : 0} ph=${ph ? 1 : 0}`);
        return realRender(i, force, pre, ph);
    };
    const realCommit = r._pdf_commit_render_result.bind(r);
    r._pdf_commit_render_result = (pi, pd, src, sw, sh, cw, td, seq, pre, cacheable, ph) => {
        const res = realCommit(pi, pd, src, sw, sh, cw, td, seq, pre, cacheable, ph);
        r.__ev.push(`commit p${pi} seq=${seq} ph=${ph ? 1 : 0} pre=${pre ? 1 : 0} -> ${res}`);
        return res;
    };
    const realHidden = r._on_page_hidden.bind(r);
    r._on_page_hidden = (i) => { r.__ev.push(`hidden p${i}`); hiddenCalls.push(i); return realHidden(i); };
    r._handle_render_failure = (i) => r.__ev.push(`render-fail p${i}`);
    let mismatches = 0;
    const hiddenCalls = [];

    // 连续放大：每帧都真实走 _dr_set_zooming + _dr_apply_scale + 帧末 _check_page_visibility
    // 锚点取视口底部：放大时页 0 会被推出视口上方，逼出 hidden 差集。
    for (let s = 1.2; s <= 3.01; s += 0.2) {
        zoomFrame(r, s, 850);
        advance(16.7);
        r._check_page_visibility();      // 模拟手势中其它路径触发的扫描
        const bad = checkFrame(r, 'zoom-in', { allowMarkMismatch: false });
        mismatches += bad.filter((b) => b.kind === 'vis-mismatch').length;
    }
    ok('S2 放大全程 is_visible 与几何 oracle 一致', mismatches === 0, `mismatches=${mismatches}`);
    ok('S2 放大确实隐藏过页（前置，证明差集在跑）', hiddenCalls.length > 0);

    // 缩回：离场的页必须重新可见，且不得「空白无写入者」
    hiddenCalls.length = 0;
    let blanks = 0;
    const blankRun = new Map();
    for (let s = 3; s >= 1.0; s -= 0.2) {
        zoomFrame(r, s, 450);
        advance(16.7);
        r._check_page_visibility();
        await flush();      // 渲染入口在首个 await 之后才登记 promise
        // 连续 3 帧成立才算：33ms 限频的补扫可能刚好错过一帧。
        for (let i = 0; i < r.page_manager.pages_list.length; i++) {
            const st = pageState(r, i);
            if (st.truly && !st.painted && !st.writer) {
                const n = (blankRun.get(i) || 0) + 1;
                blankRun.set(i, n);
                if (n === 3) {
                    blanks++;
                    console.log(`      S2 blank p${i} s=${s.toFixed(2)} marked=${st.marked} pr=${st.pd.pdf_render_promise ? 1 : 0} map=${r._deferred_commits.has(i) ? 1 : 0} ph=${st.pd._dr_placeholder_done ? 1 : 0} css=${st.pd.pdf_render_css_width || 0} cv=${st.pd.pdf_canvas ? 1 : 0}`);
                    console.log('        events: ' + r.__ev.filter((e) => e.includes(` p${i}`)).slice(-8).join(' | '));
                }
            } else blankRun.set(i, 0);
        }
    }
    eq('S2 缩回全程无「空白且无写入者」', blanks, 0);
}

/* ═══════════════════════════════════════════════════════════════════
 * S3. 位图留档在运动期被跳过后的恢复通道
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S3. 运动期留档门控 ===');
{
    const r = makeReader();
    r._check_page_visibility();
    const pd = contentPage(r, 0, 1);
    r._dr_is_zooming = true;             // 运动期（缩放）
    r._dr_flip_anim_timer = null;
    // 留档只发生在「页正在离开视口」时：先标隐藏，否则可见页守卫会在异步回调里
    // 丢掉快照（cache.js _archive_page_bitmap），运动期门控就观测不到了。
    pd.is_visible = false;
    r._archive_page_bitmap(0);
    await flush();                       // createImageBitmap().then 是异步的
    eq('S3 连续缩放期不留档（避免 GPU 回读）', r._page_bitmap_cache.size, 0);
    // 恢复通道 1：回到可见 + 位图缓存未命中 → _on_page_visible 必须给出写入者
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    pd.pdf_canvas.painted = true;        // 旧画布内容仍在（离场前未释放）
    r._on_page_visible(0);
    const st = pageState(r, 0);
    ok('S3 恢复后有内容或写入者', st.painted || st.writer);
    // 恢复通道 2：离场（缓存未命中）→ 回视必须有写入者
    r._on_page_hidden(0);
    await flush();                       // 留档快照是异步的
    r._on_page_visible(0);
    await flush();                       // 渲染入口在首个 await 之后才登记 promise
    const st2 = pageState(r, 0);
    ok('S3 回视后有内容或写入者', st2.painted || st2.writer,
        `painted=${st2.painted} writer=${st2.writer}`);
}

/* ═══════════════════════════════════════════════════════════════════
 * S4. 叠加层（笔迹预览）：缩放中 hide/show 与 transform 失效
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S4. 叠加层生命周期 ===');
{
    const r = makeReader();
    const ov = r.batch_draw.overlay;
    r._check_page_visibility();
    eq('S4 初始可见', ov.hidden, false);
    zoomFrame(r, 1.5, 450);
    eq('S4 缩放开始即隐藏预览层', ov.hidden, true);
    eq('S4 缩放第一帧只隐藏一次', ov.hides, 1);
    zoomFrame(r, 1.8, 450);
    eq('S4 连续缩放不重复 hide', ov.hides, 1);
    ok('S4 每帧都使变换缓存失效', ov.invalidates > 0);
    advance(150);                        // 真实 finish 定时器
    eq('S4 缩放结束恢复显示', ov.hidden, false);
    ok('S4 缩放结束同步 overlay DPR', ov.syncs.length === 1);
}

/* ═══════════════════════════════════════════════════════════════════
 * S5. 显示画布池：取用时复位身份，且绝不把仍被页持有的画布发出去
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S5. 显示画布池 ===');
{
    const r = makeReader();
    const c = r._acquire_display_canvas(800, 500);
    c.className = 'doc-reader-hybrid-bg';
    c.style.background = 'transparent';
    r._release_display_canvas(c);
    const c2 = r._acquire_display_canvas(800, 500);
    ok('S5 同尺寸复用同一块画布', c2 === c);
    eq('S5 className 复位', c2.className, 'doc-reader-pdf-canvas');
    eq('S5 background 复位', c2.style.background, '');
    eq('S5 取用后池为空', r._display_canvas_pool.length, 0);
    eq('S5 池字节 = 逐块求和', r._display_canvas_pool_bytes,
        r._display_canvas_pool.reduce((a, x) => a + x.width * x.height * 4, 0));

    // 预尺寸化换画布：旧画布必须从 DOM 摘除后才可入池
    const pd = r.page_manager.pages_list[0];
    const oldC = makeCanvas();
    oldC.className = 'doc-reader-pdf-canvas';
    oldC.width = 999; oldC.height = 999;
    pd.page_element.appendChild(oldC);
    pd.pdf_canvas = oldC;
    pd.pdf_render_css_width = 0;
    r._render_host.pending.length = 0;
    // 只跑 _render_pdf_page_direct 的同步段（后续渲染挂起）
    r._render_pdf_page_direct(0);
    await flush();
    ok('S5 预尺寸化后画布已更换', pd.pdf_canvas !== oldC);
    if (pd.page_element.children.includes(oldC) || !(r._display_canvas_pool.includes(oldC) || oldC.width === 0 || oldC.__pooled)) {
        console.log('      dbg children=', pd.page_element.children.map((c) => c.className + ':' + c.width),
            'pool=', r._display_canvas_pool.map((c) => c.width + 'x' + c.height),
            'oldC=', oldC.width + 'x' + oldC.height, 'pooled=', oldC.__pooled, 'parent=', !!oldC.parentNode);
    }
    ok('S5 旧画布不在页 DOM 里', !pd.page_element.children.includes(oldC));
    ok('S5 旧画布在池中或已释放', r._display_canvas_pool.includes(oldC) || oldC.width === 0 || oldC.__pooled);
    // 池中的画布不得同时被任何页引用
    let shared = 0;
    for (const p of r.page_manager.pages_list) if (p.pdf_canvas && r._display_canvas_pool.includes(p.pdf_canvas)) shared++;
    eq('S5 池中的画布不被任何页引用', shared, 0);
}

/* ═══════════════════════════════════════════════════════════════════
 * S6. 翻页动画与缩放叠加：动画期并集、取消后恰好回收一次
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S6. 翻页动画 + 缩放 ===');
{
    const r = makeReader();
    r._check_page_visibility();
    const hidden = [];
    r._on_page_hidden = (i) => hidden.push(i);
    r._dr_flip_animate_start();          // 真实：arm 360ms 定时器
    ok('S6 动画定时器已武装', r._dr_flip_anim_timer !== null);
    r._check_page_visibility();          // 动画中的扫描：并集，不回收
    eq('S6 动画中不回收', hidden.length, 0);
    // 缩放开始：_dr_mark_render_gesture → _dr_flip_animate_cancel
    zoomFrame(r, 1.5, 450);
    eq('S6 缩放接管后动画定时器已取消', r._dr_flip_anim_timer, null);
    // 下一次扫描：并集里的旧页必须恰好回收一次
    r._check_page_visibility();
    const once = hidden.length;
    r._check_page_visibility();
    eq('S6 取消后差集收敛（不重复回收）', hidden.length, once);
}

/* ═══════════════════════════════════════════════════════════════════
 * S7. _set_page_box_size：只有尺寸真变才失效位置缓存
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S7. _set_page_box_size 的失效判定 ===');
{
    const r = makeReader();
    const pd = r.page_manager.pages_list[0];
    let invalidated = 0;
    r._invalidate_page_positions = () => { invalidated++; };
    r._set_page_box_size(pd, 800);
    eq('S7 尺寸未变不失效', invalidated, 0);
    // 只变高度：宽不变，但宽高比变了（窗口高度变化/比例回填）
    pd.aspect_ratio = 800 / 600;
    r._set_page_box_size(pd, 800);
    eq('S7 高度变化必须失效', invalidated, 1);
    r._set_page_box_size(pd, 900);
    eq('S7 宽度变化必须失效', invalidated, 2);
}

/* ═══════════════════════════════════════════════════════════════════
 * S8. DPR 变化 + 提交原子性：canvas 重分配与 drawImage 之间不得留下空窗
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S8. DPR 重分配与提交原子性 ===');
{
    const r = makeReader();
    r._check_page_visibility();
    const pd = contentPage(r, 0, 1);
    // 让一次提交的 drawImage 失败：画布已被 resize 清空
    drawImageThrows = 1;
    let threw = false;
    try {
        r._pdf_commit_render_result(0, pd, new ProbeBitmap(1200, 750), 1200, 750, 800, 1.5,
            pd.pdf_render_seq, false, false, false);
    } catch (e) { threw = true; }
    drawImageThrows = 0;
    ok('S8 drawImage 失败会抛出（前置）', threw);
    ok('S8 失败时画布确实被清空（建模真实性）', pd.pdf_canvas.painted === false);
    // 真实调用方（_render_pdf_page_direct 的 worker 路径 catch）会回退主线程路径。
    // 这里验证守卫没有被写坏：失败提交不得写入「已达标」参数。
    ok('S8 失败提交不得写入达标守卫',
        !(pd.pdf_render_dpr === 1.5 && pd.pdf_render_css_width === 800));
}

/* ═══════════════════════════════════════════════════════════════════
 * S9. 完整缩放时间线：逐帧记录「页在视口内却没有像素」的空白区间
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S9. 缩放时间线 ===');
{
    const r = makeReader({ pages: 6, virtualize: true, prerender: false });
    r._compute_page_layout();
    r._apply_page_positions();
    r._check_page_visibility();
    await flush();
    await settleAll(r);

    /** 每页的空白区间记录：{ start, end, hadWriter, why } */
    const episodes = new Map();
    const openEp = new Map();
    const track = (phase) => {
        for (let i = 0; i < r.page_manager.pages_list.length; i++) {
            const st = pageState(r, i);
            const key = i;
            if (st.truly && !st.painted) {
                if (!openEp.has(key)) openEp.set(key, { start: phase, hadWriter: st.writer, why: [] });
                const ep = openEp.get(key);
                ep.hadWriter ||= st.writer;
                if (ep.why.length < 6) {
                    ep.why.push(`f${phase}:${st.writer ? 'W' : '-'}` +
                        `pr${st.pd.pdf_render_promise ? 1 : 0}` +
                        `fl${st.pd._dr_commit_pending ? 1 : 0}` +
                        `mp${r._deferred_commits.has(i) ? 1 : 0}` +
                        `ph${st.pd._dr_placeholder_done ? 1 : 0}` +
                        `css${st.pd.pdf_render_css_width || 0}` +
                        `cv${st.pd.pdf_canvas ? 1 : 0}` +
                        `vk${st.pd._vis_key ? 'y' : 'n'}`);
                }
            } else if (openEp.has(key)) {
                const ep = openEp.get(key);
                ep.end = phase;
                openEp.delete(key);
                if (!episodes.has(key)) episodes.set(key, []);
                episodes.get(key).push(ep);
            }
        }
    };
    track(0);

    let phase = 0;
    const zoomRun = async (from, to, anchorY, steps) => {
        for (let k = 1; k <= steps; k++) {
            const s = from + (to - from) * (k / steps);
            zoomFrame(r, s, anchorY);
            advance(16.7);
            phase++;
            // 手势中每 3 帧完成一条在途渲染：提交会撞手势门 → 挂起
            if (k % 3 === 0 && r._render_host.pending.length) {
                r._render_host.settle(r._render_host.pending[0].pageNum);
            }
            await flush();
            track(phase);
        }
    };
    // 放大（锚点靠下：页 0 被推出视口）
    await zoomRun(1, 2.6, 850, 8);
    // 停手：真实 finish 定时器
    advance(150);
    await flush();
    await settleAll(r);
    track(++phase);
    // 缩小回来：刚才离场的页重新进入
    await zoomRun(2.6, 1, 850, 8);
    advance(150);
    await flush();
    await settleAll(r);
    track(++phase);

    const blankNoWriter = [...openEp.entries()].filter(([, e]) => !e.hadWriter);
    ok('S9 缩放全程：视口内的页从未「空白且无写入者」', blankNoWriter.length === 0,
        blankNoWriter.map(([i, e]) => `page${i} from phase ${e.start}`).join(','));
    const allEpisodes = [...episodes.values()].flat();
    const closedNoWriter = allEpisodes.filter((e) => e.end != null && !e.hadWriter);
    ok('S9 所有出现过的空白区间都曾有写入者（否则就是「空白且无人写」）',
        closedNoWriter.length === 0,
        closedNoWriter.map((e) => `[${e.start}..${e.end}] ` + e.why.join(' ')).join(' | '));
    // 空白后必须恢复（有始有终），记录最长空白帧数
    let maxLen = 0;
    for (const eps of episodes.values()) for (const ep of eps) if (ep.end != null) maxLen = Math.max(maxLen, ep.end - ep.start);
    ok('S9 所有空白区间都在有限帧内恢复', [...openEp.keys()].length === 0,
        `unrecovered=${[...openEp.keys()].join(',')}`);
    for (const [i, eps] of episodes) {
        console.log(`      page ${i}: ` + eps.map((e) => `[${e.start}..${e.end}${e.hadWriter ? ',writer' : ',NO-WRITER'}]`).join(' '));
    }
    for (const e of closedNoWriter) console.log('      NO-WRITER 细节: ' + e.why.join(' '));
    console.log(`      timeline: ${episodes.size} 页出现过空白，最长 ${maxLen} 个采样点`);
}
/* ═══════════════════════════════════════════════════════════════════
 * S11. 捏合期间进入视口的页：必须拿到写入者，且离场页不得提前回收
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S11. 捏合期间进入视口的页 ===');
{
    const r = makeReader({ pages: 6, virtualize: false, prerender: false });
    r._check_page_visibility();
    await flush();
    await settleAll(r);
    const p2 = r.page_manager.pages_list[2];
    ok('S11 前置：页 2 在 scale=1 时不在视口内', !oracleIntersects(r, 2));
    ok('S11 前置：页 2 无画布内容', !p2.pdf_canvas || !p2.pdf_canvas.painted);

    // 捏合缩小到 0.5：页 2 进入视口。逐帧走真实的 pinch 路径
    // （_dr_set_zooming + _dr_sync_transform_schedule + rAF）。
    for (let k = 1; k <= 6; k++) {
        const s = 1 - 0.5 * (k / 6);
        r.dr_scale = s;
        r.dr_cached_inv_scale = 1 / s;
        r.dr_canvas_y = Math.min(0, Math.max(-(3112 * s - CONTAINER_H), r.dr_canvas_y));
        r._dr_set_zooming();
        r._dr_sync_transform_schedule(r.dr_canvas_x, r.dr_canvas_y, s);
        advance(16.7);
        await flush();
    }
    ok('S11 前置：页 2 此刻几何上可见', oracleIntersects(r, 2), `scale=${r.dr_scale.toFixed(2)}`);
    const st2 = pageState(r, 2);
    ok('S11 捏合中进入视口的页被标记可见', st2.marked);
    ok('S11 捏合中进入视口的页有内容或写入者', st2.painted || st2.writer,
        `painted=${st2.painted} writer=${st2.writer} marked=${st2.marked}`);
    // 反向守卫：捏合放大时离场的页必须保留画布到缩放结束（届时统一留档回收）。
    // 用真实锚点公式（锚在视口底部）：放大时页 0 会被推出视口上方。
    const p0 = r.page_manager.pages_list[0];
    const had = !!p0.pdf_canvas;
    for (let k = 1; k <= 6; k++) {
        const s = 0.5 + 3.0 * (k / 6);
        const ratio = s / r.dr_scale;
        r.dr_canvas_y = 850 - (850 - r.dr_canvas_y) * ratio;
        r.dr_scale = s;
        r.dr_cached_inv_scale = 1 / s;
        r._dr_update_move_bound();
        r._dr_update_canvas_position();
        r._dr_set_zooming();
        r._dr_sync_transform_schedule(r.dr_canvas_x, r.dr_canvas_y, s);
        advance(16.7);
        await flush();
    }
    ok('S11 前置：页 0 此刻几何上不可见', !oracleIntersects(r, 0));
    ok('S11 捏合中离场的页仍标记可见（画布留到结束统一回收）',
        !had || p0.is_visible === true, `is_visible=${p0.is_visible}`);
}
/* ═══════════════════════════════════════════════════════════════════
 * S10. 随机事件序列（固定种子、可复现）：缩放 / 停手 / 抬指 / 回贴 /
 *      渲染完成 / 翻页动画 任意组合下，「阅读器自己标记为可见、
 *      却既无像素又无写入者」的页不得出现
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S10. 随机序列（固定种子） ===');
{
    function mulberry32(a) {
        return () => {
            a |= 0; a = (a + 0x6D2B79F5) | 0;
            let t = Math.imul(a ^ (a >>> 15), 1 | a);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }
    const compact = (r, i) => {
        const pd = r.page_manager.pages_list[i];
        return `p${i}{paint:${pd.pdf_canvas ? (pd.pdf_canvas.painted ? 1 : 0) : '-'} pr:${pd.pdf_render_promise ? 1 : 0}` +
            ` flag:${pd._dr_commit_pending ? 1 : 0} map:${r._deferred_commits.has(i) ? 1 : 0}` +
            ` ph:${pd._dr_placeholder_done ? 1 : 0} css:${pd.pdf_render_css_width || 0}` +
            ` dpr:${pd.pdf_render_dpr || 0} seq:${pd.pdf_render_seq || 0} vis:${pd.is_visible ? 1 : 0}` +
            ` cv:${pd.pdf_canvas ? 1 : 0} el:${pd.page_element ? 1 : 0} vz:${pd.is_virtualized ? 1 : 0}}`;
    };
    let found = null;
    let firstLongBlank = null;
    const SEEDS = 24, OPS = 140;
    for (let seed = 1; seed <= SEEDS && !found; seed++) {
        const rnd = mulberry32(seed);
        const r = makeReader({ pages: 6, virtualize: true, prerender: true });
        r._compute_page_layout();
        r._apply_page_positions();
        r._check_page_visibility();
        await flush();
        await settleAll(r);
        const log = [];
        const ring = [];
        const blankRun = new Map();
        const noWriterRun = new Map();
        let longBlank = null;
        for (let op = 0; op < OPS && !found; op++) {
            const pick = rnd();
            if (pick < 0.30) {
                const s = Math.max(0.3, Math.min(4, r.dr_scale * (0.8 + rnd() * 0.45)));
                const anchor = rnd() * CONTAINER_H;
                zoomFrame(r, s, anchor);
                log.push(`zoom(${s.toFixed(2)},${anchor | 0})`);
            } else if (pick < 0.44) {
                advance(16.7); log.push('frame');
            } else if (pick < 0.54 && r._render_host.pending.length) {
                const p = r._render_host.pending[Math.floor(rnd() * r._render_host.pending.length)];
                r._render_host.settle(p.pageNum); log.push('settle#' + p.pageNum);
            } else if (pick < 0.58 && r._render_host.pending.length) {
                const p = r._render_host.pending[Math.floor(rnd() * r._render_host.pending.length)];
                r._render_host.fail(p.pageNum); log.push('render-fail#' + p.pageNum);
            } else if (pick < 0.61) {
                advance(150); log.push('finish');
            } else if (pick < 0.66) {
                // 后台回填页尺寸：宽高比修正 → 页盒高度变化（宽度不变）
                const i = Math.floor(rnd() * r.page_manager.pages_list.length);
                const pd = r.page_manager.pages_list[i];
                pd.aspect_ratio = (rnd() < 0.5 ? 800 / 300 : 800 / 900);
                r._resize_page_layout(i, r._get_page_base_width(), true);
                log.push('aspect#' + i);
            } else if (pick < 0.70) {
                advance(900); log.push('advance900');
            } else if (pick < 0.76) {
                r._dr_cancel_zoom_debounce(); r._check_page_visibility(); log.push('lift');
            } else if (pick < 0.81) {
                r._check_page_visibility(); log.push('scan');
            } else if (pick < 0.86) {
                r._dr_on_render_resume(); log.push('resume');
            } else if (pick < 0.91) {
                r._dr_flip_animate_start(); log.push('flip-start');
            } else if (pick < 0.95) {
                r._dr_flip_animate_cancel(); log.push('flip-cancel');
            } else {
                advance(32); log.push('advance32');
            }
            // 每个操作后都推进一帧：rAF 驱动的回贴/续批/补扫在真实环境里
            // 下一帧就会跑，不推进会把「闭包持有的挂起任务」误判成无写入者。
            advance(16.7);
            await flush();
            // 真实渲染总会在有限帧内完成：在途超过 10 帧的请求自动结算
            // （探针可以主动 settle/fail 一部分，剩下的由这里兜底），
            // 这样「空白」才反映代码路径，而不是探针忘了喂 promise。
            for (const p of [...r._render_host.pending]) {
                p.age = (p.age || 0) + 1;
                if (p.age >= 10) r._render_host.settle(p.pageNum);
            }
            await flush();
            ring.push(`op${op} ${log[log.length - 1]} :: ` +
                Array.from({ length: r.page_manager.pages_list.length }, (_, i) => compact(r, i)).join(' '));
            if (ring.length > 15) ring.shift();
            // 不变式 1：阅读器标记可见的页，必须「有像素」或「有写入者」。
            // 连续 3 个操作成立才判失败：回贴循环把任务快照进 rAF 续批时，
            // 挂起表会短暂为空（任务在闭包里），一帧后就回贴。
            const bad = [];
            for (let i = 0; i < r.page_manager.pages_list.length; i++) {
                const st = pageState(r, i);
                if (st.marked && !st.painted && !st.writer) {
                    const n = (noWriterRun.get(i) || 0) + 1;
                    noWriterRun.set(i, n);
                    if (n >= 3) bad.push(i);
                } else noWriterRun.set(i, 0);
                // 不变式 2：已完成的提交被挂起时，不得长时间（>8 个操作）不落屏。
                // 手势期挂起是设计（白窗口），不在此列；这里只抓「手势已结束、
                // 回贴循环却没有把位图送上屏」。
                if (st.marked && !st.painted && r._deferred_commits.has(i)
                    && !r._dr_renders_paused()) {
                    const n = (blankRun.get(i) || 0) + 1;
                    blankRun.set(i, n);
                    if (n === 9 && !longBlank) {
                        longBlank = {
                            seed, op, page: i,
                            state: `pr:${st.pd.pdf_render_promise ? 1 : 0} map:${r._deferred_commits.has(i) ? 1 : 0}` +
                                ` ph:${st.pd._dr_placeholder_done ? 1 : 0} css:${st.pd.pdf_render_css_width || 0}` +
                                ` dpr:${st.pd.pdf_render_dpr || 0} zooming:${r._dr_is_zooming ? 1 : 0}` +
                                ` scale:${r.dr_scale.toFixed(2)}`,
                        };
                    }
                } else blankRun.set(i, 0);
            }
            if (bad.length) {
                const pd = r.page_manager.pages_list[bad[0]];
                found = {
                    seed, op, bad, log: log.slice(-10).join(' '),
                    full: log.join(' '),
                    ring: ring.slice(-12).join('\n'),
                    state: {
                        canvas: pd.pdf_canvas && { w: pd.pdf_canvas.width, h: pd.pdf_canvas.height, painted: pd.pdf_canvas.painted, pooled: pd.pdf_canvas.__pooled },
                        css_w: pd.pdf_render_css_width, dpr: pd.pdf_render_dpr, seq: pd.pdf_render_seq,
                        promise: !!pd.pdf_render_promise, inflight: pd.pdf_render_inflight,
                        pendingFlag: pd._dr_commit_pending, deferredMap: r._deferred_commits.has(bad[0]),
                        placeholder: pd._dr_placeholder_done, workerActive: pd._dr_render_worker_active,
                        visKey: pd._vis_key, tiles: pd.is_tiles_initialized, tileRenderer: !!pd.tile_renderer,
                        pageEl: !!pd.page_element, virtualized: pd.is_virtualized,
                        marked: pd.is_visible, truly: oracleIntersects(r, bad[0]),
                        deferredSize: r._deferred_commits.size, zooming: r._dr_is_zooming,
                        pauseUntil: r._render_pause_until, scale: r.dr_scale, canvasY: r.dr_canvas_y,
                    },
                };
            }
        }
        if (!firstLongBlank && longBlank) firstLongBlank = longBlank;
    }
    ok('S10 可见页空白不超过 8 个操作（不闪白）', !firstLongBlank,
        firstLongBlank ? `seed=${firstLongBlank.seed} op=${firstLongBlank.op} page=${firstLongBlank.page} ${firstLongBlank.state}` : '');
    ok('S10 24×140 步随机序列无「标记可见但空白且无写入者」', !found,
        found ? `seed=${found.seed} op=${found.op} pages=${found.bad.join(',')} 最近: ${found.log}` : '');
    if (found) {
        console.log('      最后一次命中时的页状态: ' + JSON.stringify(found.state));
        console.log('      最近 12 步逐页状态:\n' + found.ring);
        console.log('      完整操作序列: ' + found.full);
    }
}

/* ═══════════════════════════════════════════════════════════════════
 * S12. 占位资格残留的自愈 + 滚轮缩放路径的补扫
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S12. 占位资格自愈 / 滚轮缩放补扫 ===');
{
    const r = makeReader();
    r._check_page_visibility();
    await flush();
    await settleAll(r);
    const pd = r.page_manager.pages_list[0];
    // 真实可达的残留（S2 在修复前就是从真实缩放路径走到过这个状态）：
    // 占位已结束、无 promise、无内容，标志却为真。下一次扫描必须自愈并重发。
    pd._dr_placeholder_done = true;
    pd.pdf_render_css_width = 0;
    pd.pdf_render_dpr = 0;
    pd.pdf_render_promise = null;
    r._dr_is_zooming = true;
    r._render_pause_until = clock + 120;
    const before = r._render_host.pending.length;
    r._on_page_visible(0);
    await flush();
    ok('S12 残留占位资格被自愈并重新发起占位', r._render_host.pending.length > before,
        `pending ${before} -> ${r._render_host.pending.length} ph=${pd._dr_placeholder_done}`);

    // 滚轮缩放：_dr_apply_scale 在缩放中也要补扫（不能只靠 pinch 的 rAF）。
    let scans = 0;
    const realScan = r._check_page_visibility.bind(r);
    r._check_page_visibility = (o) => { scans++; return realScan(o); };
    r._dr_drag_vis_t = 0;         // 解除 33ms 限频
    r.dr_scale = 1.3;
    r._dr_apply_scale();
    ok('S12 滚轮缩放（_dr_apply_scale）也做可见性补扫', scans > 0);
    r._check_page_visibility = realScan;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
}

console.log('');
console.log('==================== 汇总 ====================');
// 未处理拒绝只在事件循环末尾才会派发：先让出一次宏任务再断言。
await new Promise((resolve) => realSetTimeout(resolve, 50));
// 渲染取消（RenderingCancelledException）是应用的预期路径：init.js 的
// unhandledrejection 只兜这一种。其余拒绝一律视为缺陷。
const unexpectedRejections = unhandled.filter((e) => e?.name !== 'RenderingCancelledException');
ok('探针全程无未处理的非取消 promise 拒绝', unexpectedRejections.length === 0,
    unexpectedRejections.map((e) => `${e?.name}:${e?.message}`).join(' | '));
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
