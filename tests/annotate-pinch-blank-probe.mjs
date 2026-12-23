/**
 * annotate-pinch-blank-probe.mjs —— 「批注模式两指捏合松手后白屏/笔迹层不恢复」的执行型探针
 *
 * 与 zoom-blank-probe.mjs 的分工：那份走的是「阅读器方法 + 模拟缩放帧」，本文件把
 * **完整的真实输入链**跑起来：
 *
 *   pointerdown/move/up（容器）
 *     → 真实 InputSource（src/modules/gesture/input-source.js）
 *     → 真实阅读器 _setup_events 里的 inputDown / inputMove / inputUp
 *     → 真实 PinchZoomSourceV2（含 PINCH_ANNOTATE_SCALE_ARM_PX 启动距离）
 *     → 真实 onPinchStarted / onPinchDelta / onPinchCompleted
 *     → 真实 _dr_set_zooming / _dr_sync_transform_schedule / _dr_cancel_zoom_debounce
 *       / _dr_start_momentum / _check_page_visibility / _on_page_visible
 *       / _on_page_hidden / _render_pdf_page_direct / _pdf_commit_render_result …
 *
 * 配 mock 的 DOM、渲染线程宿主与虚拟时钟，逐帧记录两条通道：
 *   - PDF 背景：页画布是否真有像素 / 是否有在途渲染或挂起提交；
 *   - 笔迹层与 overlay：tile 是否就绪或已排队、overlay 是否隐藏 / DPR 是否同步。
 *
 * 白屏判据：页在视口内（独立几何 oracle）且该通道既无内容也无写入者。
 *
 * 用法：node tests/annotate-pinch-blank-probe.mjs
 * READER_SRC 可指向变异后的拼接源码（annotate-pinch-blank-probe-mutation.mjs 用）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_reader_source_from_env, strip_module_syntax } from './_reader-source.mjs';

const SRC = strip_module_syntax(read_reader_source_from_env());
const RC_SRC = fs.readFileSync(
    path.join('src', 'modules', 'canvas', 'resolution-controller.js'), 'utf8')
    .replace(/window\.ResolutionController = new ResolutionController\(\);\s*$/, '');
// 真实手势层源码：类型/容差/阻尼/pinch 识别器/输入抽象。与阅读器源码拼在同一
// 函数作用域里执行，_setup_events 拿到的就是这些真实类，而不是空壳。
const GESTURE_SRC = ['types.js', 'tolerance.js', 'zoom-wall-damper.js', 'pinch-zoom-v2.js', 'input-source.js']
    .map((f) => strip_module_syntax(fs.readFileSync(path.join('src', 'modules', 'gesture', f), 'utf8')))
    .join('\n');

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
    // 定时器必须保持 ref'd：await 的 promise 永挂时若它被 unref，
    // 空事件循环会让 Node 直接退出 0，断言被静默跳过。
    const timeout = new Promise((_, reject) => {
        timer = realSetTimeout(() => reject(new Error(`TIMEOUT ${ms}ms: ${label}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/* ───────────── 未处理拒绝收集：探针自身不得制造/遗留 ───────────── */
const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(e); });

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
        if (++guard > 200000) throw new Error(`advance(${ms}) did not converge at clock=${clock}`);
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
        set width(v) { v = v | 0; if (v !== w) { w = v; canvas.painted = false; } },
        get height() { return h; },
        set height(v) { v = v | 0; if (v !== h) { h = v; canvas.painted = false; } },
        getContext() { return canvas._ctx; },
    };
    canvas._ctx = {
        setTransform() {}, save() {}, restore() {}, beginPath() {}, moveTo() {},
        quadraticCurveTo() {}, lineTo() {}, stroke() {}, fill() {}, arc() {}, ellipse() {},
        fillRect() {}, clearRect() {},
        drawImage(src) {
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
    el.closest = (sel) => (sel === '.doc-reader-page' ? el : null);
    el.setPointerCapture = () => {};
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
    state: {},
    DRAW_CONFIG: {
        dynamicDprEnabled: true, dprMax: 4, dprMin: 1, dprStep: 0.25,
        momentumEnabled: true, pinchMomentumEnabled: false,
        baseDpr: 1.5, dprLimit: 0,
        penColor: '#000000', penWidth: 5, eraserSize: 20,
    },
    innerWidth: 832, innerHeight: 900, devicePixelRatio: 1.5,
    // InputSource.attach() 据此走 PointerEvent 路径（探针用指针事件驱动）
    PointerEvent: class {},
    TouchEvent: class {},
    requestIdleCallback: (fn) => vSetTimeout(fn, 1),
    cancelIdleCallback: (id) => vClearTimeout(id),
    matchMedia: () => ({ matches: false, addEventListener() {} }),
};

/* ───────────── 类装载：真实手势层 + 真实 resolution-controller + 真实阅读器类体 ───────────── */
const stubs = `
const DocumentReaderPageManager = class {
    constructor() { this.pages_list = []; this.current_index = -1; }
};
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class { constructor(o) { Object.assign(this, o); } }, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
`;
const start = SRC.indexOf('const PDF_DPR_LADDER');
const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
const loaded = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'cancelIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
    GESTURE_SRC + '\n' + RC_SRC + '\n' + stubs + SRC.slice(start, end) +
    '\nreturn { DocumentReaderManager, ResolutionController, PinchZoomSourceV2, TOLERANCE };',
)(windowStub, documentStub, { now: () => clock }, vRaf, vCancelRaf,
  (fn) => vSetTimeout(fn, 1), (id) => vClearTimeout(id), vSetTimeout, vClearTimeout,
  ProbeBitmap, async () => new ProbeBitmap(), { getItem: () => null },
  () => ({ paddingTop: '16px', rowGap: '16px' }), function RO() {}, function IO() {},
  { log() {}, warn() {}, error() {}, info() {}, debug() {} }, function W() {});
const Reader = loaded.DocumentReaderManager;
const RealPinch = loaded.PinchZoomSourceV2;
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
        hidden: false, shown: 0, hides: 0, syncs: [], invalidates: 0, preview: [],
        hide() { this.hidden = true; this.hides++; },
        show() { this.hidden = false; this.shown++; },
        sync_dpr_now(s) { this.syncs.push(s); },
        invalidate_transform() { this.invalidates++; },
        // 建模一笔实时预览写进覆盖层：隐藏期间写入的内容不会自己消失，
        // 恢复显示后必须仍然可见（内容丢失才是缺陷）。
        mark_preview(x) { this.preview.push(x); },
    };
}
function makeTileRenderer(rec, index) {
    return {
        tileInfos: [], estimate_bytes: () => 0, destroy() {},
        update_visible_tile_dpr(...args) { rec.push({ page: index, args }); },
        rebuild_all() {}, mark_all() {}, mark_strokes_changed() {}, add_stroke() {},
        get_visible_keys: () => new Set(), infos_for_segment: () => [],
        diag_content_ratio: () => ({}), _strokeHistoryRef: null, _recreate_tile() {},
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
            is_tiles_initialized: true, tile_renderer: null,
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
function makeRenderHost(rec) {
    const pending = [];
    const cancelled = (from) => {
        const e = new Error('cancelled'); e.name = 'RenderingCancelledException'; e.__from = from; return e;
    };
    const host = {
        available: true, pending, throttled: [], renders: [],
        ensure_document: async () => true,
        render(pageNum, cssW, dpr, isPrerender) {
            host.renders.push({ pageNum, cssW, dpr, isPrerender });
            const old_i = pending.map((p) => p.pageNum).lastIndexOf(pageNum);
            if (old_i >= 0) {
                const [old] = pending.splice(old_i, 1);
                old.reject(cancelled('coalesce:' + pageNum));
            }
            const promise = new Promise((resolve, reject) => {
                pending.push({ pageNum, cssW, dpr, isPrerender, resolve, reject });
            });
            promise.__page = pageNum;
            promise.catch(() => {});
            return promise;
        },
        cancel_render(pageNum) {
            const i = pending.map((p) => p.pageNum).lastIndexOf(pageNum);
            if (i < 0) return;
            const [p] = pending.splice(i, 1);
            p.reject(cancelled('cancel_render:' + pageNum));
        },
        set_throttled(on) { this.throttled.push(on); },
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
    return host;
}

function makeContainer() {
    const listeners = new Map();
    return {
        clientWidth: CONTAINER_W, clientHeight: CONTAINER_H, style: {},
        _listeners: listeners,
        addEventListener(type, fn) {
            if (!listeners.has(type)) listeners.set(type, []);
            listeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
            const a = listeners.get(type);
            if (!a) return;
            const i = a.indexOf(fn);
            if (i >= 0) a.splice(i, 1);
        },
        getBoundingClientRect: () => ({ top: 0, bottom: CONTAINER_H, left: 0, right: CONTAINER_W, width: CONTAINER_W, height: CONTAINER_H }),
        appendChild() {},
        dispatch(type, ev) {
            const a = listeners.get(type) || [];
            const full = Object.assign({ currentTarget: this, preventDefault() {} }, ev);
            for (const fn of [...a]) fn(full);
        },
    };
}

/**
 * 组装一个「真实方法 + mock 环境」的阅读器，并把真实 _setup_events 跑起来
 * （因此 _pinch_source / _input_source 都是真实手势类）。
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
    r.draw_mode = opts.mode || 'comment';

    const tileUpdates = [];
    r.__tileUpdates = tileUpdates;
    for (let i = 0; i < n; i++) {
        // 前两页是「已经挂载过」的页；其余页像真实远页一样没有瓦片。
        if (i < 2) {
            const pd = r.page_manager.pages_list[i];
            pd.tile_renderer = makeTileRenderer(tileUpdates, i);
        } else {
            const pd = r.page_manager.pages_list[i];
            pd.is_tiles_initialized = false;
            pd.tile_renderer = null;
            // 有批注的页：可见时进错峰队列（无批注的页会直接标记 deferred）。
            pd.stroke_history = [{ fake: true }];
        }
    }

    r.batch_draw = {
        overlay: makeOverlay(), _tileRenderer: null,
        _storedWidths: [],
        batch_draw_init_start() {}, batch_draw_handle_flush() {},
        async batch_draw_handle_end() {}, batch_draw_delete_all() {},
        batch_draw_create_command() {}, _apply_speed_taper() {},
    };
    r._render_host = makeRenderHost();
    r._prerender_enabled = false;
    r._pages_with_tiles = new Set([0, 1]);
    r._active_folder = {
        pdfDoc: {
            cleanup: null,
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
    r._trim_undo_stack = () => {};
    r._update_button_status = () => {};
    r._pages_with_strokes = new Set();
    r._init_page_tiles = (i) => {
        const pd = r.page_manager.pages_list[i];
        if (!pd) return;
        pd.is_tiles_initialized = true;
        pd.tile_renderer = pd.tile_renderer || makeTileRenderer(tileUpdates, i);
        r._pages_with_tiles.add(i);
        r.__log.push(['tile-init', i]);
    };
    // 页位置：按真实布局赋值（非虚拟化路径读 offsetTop/offsetHeight）
    for (let i = 0; i < n; i++) {
        const pd = r.page_manager.pages_list[i];
        pd.page_element.offsetTop = PAD + i * (PAGE_H + GAP);
        pd.page_element.offsetHeight = PAGE_H;
        pd.page_element.getBoundingClientRect = () => pageRect(r, i);
    }
    // 真实事件接线：InputSource + PinchZoomSourceV2 + 阅读器回调全部来自源码
    r._setup_events();
    return r;
}

/** 页 i 的屏幕矩形（含 wrapper 的 translate + scale）。 */
function pageRect(r, i) {
    const s = r.dr_scale || 1;
    const top = (PAD + r.dr_canvas_y) + (PAD + i * (PAGE_H + GAP)) * s;
    const left = r.dr_canvas_x;
    return {
        top, bottom: top + PAGE_H * s,
        left, right: left + PAGE_W * s,
        width: PAGE_W * s, height: PAGE_H * s,
    };
}

/** 独立的几何 oracle：页 i 在视口内吗？（与 _check_page_visibility 同一数学模型，独立实现） */
function oracleIntersects(r, i) {
    const wrapperTop = PAD + r.dr_canvas_y;
    const top = PAD + i * (PAGE_H + GAP);
    const visualTop = wrapperTop + top * r.dr_scale;
    const visualBottom = visualTop + PAGE_H * r.dr_scale;
    return visualBottom > 0 && visualTop < CONTAINER_H;
}

/** PDF 背景通道：画布真有像素 / 有写入者。 */
function bgState(r, i) {
    const pd = r.page_manager.pages_list[i];
    const painted = !!(pd.pdf_canvas && pd.pdf_canvas.painted);
    const writer = !!pd.pdf_render_promise || r._deferred_commits.has(i) || pd.pdf_render_task != null;
    return { pd, painted, writer };
}

/** 笔迹层通道：瓦片就绪（或空页 deferred）/ 错峰队列已接住。 */
function strokeState(r, i) {
    const pd = r.page_manager.pages_list[i];
    return {
        pd,
        ready: !!pd.tile_renderer || pd._tiles_deferred === true,
        writer: r._dr_tile_init_queue.has(i),
    };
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

/** 手指事件：真实 InputSource 的 PointerEvent 路径。 */
function pdown(r, id, x, y, target) {
    r._scroll_container.dispatch('pointerdown', {
        pointerId: id, clientX: x, clientY: y, pointerType: 'touch',
        button: 0, buttons: 1, target,
    });
}
function pmove(r, id, x, y) {
    r._scroll_container.dispatch('pointermove', {
        pointerId: id, clientX: x, clientY: y, pointerType: 'touch', buttons: 1,
    });
}
function pup(r, id, x, y) {
    r._scroll_container.dispatch('pointerup', {
        pointerId: id, clientX: x, clientY: y, pointerType: 'touch', button: 0, buttons: 0,
    });
}

/** 推进一帧：跑虚拟 rAF/定时器 + 微任务。
 *  默认 17ms 而非 16.7：虚拟时钟可能恰好停在帧边界上（浮点误差让
 *  clock+16.7 略小于下一个 16.7 的倍数），advance 就一帧都跑不到。 */
async function frame(ms = 17) {
    advance(ms);
    await flush();
}

/** 把在途渲染全部完成、帧跑几轮，世界进入静止。 */
async function settleAll(r, frames = 4) {
    for (let k = 0; k < frames; k++) {
        await flush();
        while (r._render_host.pending.length) {
            r._render_host.settle(r._render_host.pending[0].pageNum);
            await flush();
        }
        advance(16.7);
        await flush();
    }
}

/* ═══════════════════════════════════════════════════════════════════
 * S0. 基线：真实扫描按几何标记可见页；内容页有像素
 * ═══════════════════════════════════════════════════════════════════ */
async function main() {
console.log('=== S0. 基线 ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    contentPage(r, 1, 1);
    r._check_page_visibility();
    await flush();
    eq('S0 scale=1 时页 0 可见', r.page_manager.pages_list[0].is_visible, true);
    eq('S0 scale=1 时页 1 可见（部分）', r.page_manager.pages_list[1].is_visible, true);
    eq('S0 scale=1 时页 2 不可见', r.page_manager.pages_list[2].is_visible, false);
    ok('S0 prev_visible 已记录', [...r._dr_prev_visible].sort().join() === '0,1');
    ok('S0 真实 _setup_events 建出了真实 pinch 源', r._pinch_source instanceof RealPinch);
    eq('S0 批注模式启动距离 40px（真实 _apply_pinch_mode）', r._pinch_source.scaleArmDistance, 40);
    eq('S0 批注模式启动延迟 200ms', r._pinch_source.startDelayMs, 200);
}

/* ═══════════════════════════════════════════════════════════════════
 * S1. 40px 启动距离：未越过阈值只平移、不缩放；越过后从当前间距平滑开始
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S1. 批注模式 40px 启动距离 ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    contentPage(r, 1, 1);
    r._check_page_visibility();
    await flush();
    const p0 = r.page_manager.pages_list[0];
    const target = p0.page_element;

    // 一指落页（起笔），二指落下（100ms 内 → 立即进入 pinch）
    pdown(r, 1, 300, 300, target);
    pdown(r, 2, 500, 300, target);
    await flush();
    ok('S1 第二指落下即进入 pinch（200ms 延迟前）', r.dr_is_scaling === true);
    ok('S1 pinch 起手即进入缩放态（未越过 40px 也一样）', r._dr_is_zooming === true);
    eq('S1 overlay 已隐藏', r.batch_draw.overlay.hidden, true);

    // 第一帧超过容差：只建立参考距离，不发射
    pmove(r, 1, 300, 280);
    pmove(r, 2, 500, 280);
    await frame();
    eq('S1 首帧超容差不发射（仅建参考）', r.dr_scale, 1);

    // 两指同向平移 10px：间距不变 → 只平移
    pmove(r, 1, 300, 270);
    pmove(r, 2, 500, 270);
    await frame();
    eq('S1 未越过阈值：缩放比保持 1', r.dr_scale, 1);
    // 第一个真正的 delta 会以当时中点为锚重新起算（_pinchProcessedFirstDelta），
    // 所以 280→270 这 10px 平移完整落在画布上。
    eq('S1 未越过阈值：中点平移仍生效', r.dr_canvas_y, -10);

    // 缩小间距但变化 < 40px：仍不缩放
    pmove(r, 1, 304, 270);
    pmove(r, 2, 496, 270);
    await frame();
    eq('S1 间距变化 8px（<40）：仍不缩放', r.dr_scale, 1);

    // 间距变化越过 40px：这一帧开始缩放，比值从上一帧间距起算
    pmove(r, 1, 321, 270);
    pmove(r, 2, 479, 270);
    await frame();
    ok('S1 越过 40px 后开始缩放', r.dr_scale < 1, `scale=${r.dr_scale}`);
    ok('S1 首帧比值从当前间距平滑开始（158/192，而不是 158/200）',
        Math.abs(r.dr_scale - 158 / 192) < 1e-6, `scale=${r.dr_scale} want=${158 / 192}`);
}

/* ═══════════════════════════════════════════════════════════════════
 * S2. 完整批注捏合时间线：缩小 → 新页进入视口 → 松手
 *
 * 关键时序：在某一帧的可见性补扫**刚跑完**之后，再送最后一帧几何变化并立即
 * 抬手。此时 transform rAF 在 16.7ms 后运行，落在 _dr_motion_scan 的 33ms
 * 限频窗口内 —— 这正是真机上最常见的「最后一帧没补扫」。
 * 修复前：onPinchCompleted 只取消 150ms 收尾，批注模式又没有移动模式的
 * 拖拽/惯性续接 → 无批量刷新、无补扫、overlay DPR 不同步。
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S2. 批注捏合时间线（缩小 → 新页进入 → 松手） ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    contentPage(r, 1, 1);
    const tileUpdatesBefore = r.__tileUpdates.length;
    const p2 = r.page_manager.pages_list[2];
    r._check_page_visibility();
    await flush();
    await settleAll(r);

    const target = r.page_manager.pages_list[0].page_element;
    const overlay = r.batch_draw.overlay;

    pdown(r, 1, 300, 300, target);
    pdown(r, 2, 500, 300, target);
    await flush();
    ok('S2 pinch 已开始且笔迹预览层被隐藏', r.dr_is_scaling && overlay.hidden);

    // 隐藏期间写入一笔预览：恢复显示后必须还在（内容不能丢）
    overlay.mark_preview('stroke-1');

    // 预先记下「松手后」的观测点
    const obs = { pdfRenders: 0 };
    const realRender = r._render_pdf_page_direct.bind(r);
    r._render_pdf_page_direct = (...a) => { obs.pdfRenders++; return realRender(...a); };

    // 第一帧超过容差：建立参考距离，不发射
    pmove(r, 1, 300, 280);
    pmove(r, 2, 500, 280);
    await frame();
    // 第二帧：纯平移，发射一帧 scale=1 的 delta 并排上 transform rAF
    pmove(r, 1, 300, 270);
    pmove(r, 2, 500, 270);
    await frame();
    await frame();   // transform rAF：补扫（限频时间戳在此写入）

    // 逐帧缩小间距；一旦本帧刚跑过补扫就收网（保持页 2 仍在视口外）。
    let scannedFrame = false;
    for (const [x0, x1] of [[304, 496], [312, 488], [321, 479], [326, 478]]) {
        pmove(r, 1, x0, 270);
        pmove(r, 2, x1, 270);
        await frame();
        // 下一帧的 transform rAF 必须仍落在 33ms 限频窗口内：
        // 距上次补扫 < 16ms 才能保证 +17ms 后仍 < 33ms。
        if (r._dr_drag_vis_t > 0 && clock - r._dr_drag_vis_t < 16) { scannedFrame = true; break; }
    }
    ok('S2 时序前置：确实等到了一帧刚跑完补扫', scannedFrame, `clock=${clock} lastScan=${r._dr_drag_vis_t}`);
    ok('S2 时序前置：页 2 此刻仍不可见', !oracleIntersects(r, 2), `scale=${r.dr_scale.toFixed(3)}`);
    eq('S2 时序前置：页 2 尚未被标记', p2.is_visible, false);

    // 最后一帧：把缩放压到 0.8 以下，页 2 进入视口；同一时刻立即抬手。
    const markedDuringGesture = p2.is_visible;
    pmove(r, 1, 330, 270);
    pmove(r, 2, 470, 270);
    pup(r, 1, 330, 270);
    pup(r, 2, 470, 270);
    await flush();

    ok('S2 时序前置：页 2 此刻几何上可见', oracleIntersects(r, 2), `scale=${r.dr_scale.toFixed(3)} canvasY=${r.dr_canvas_y}`);
    ok('S2 时序前置：旧代码下页 2 在松手瞬间尚未被补扫标记（限频窗口）',
        markedDuringGesture === false);

    // ---- 松手瞬间（只跑微任务，不推进帧）必须成立的不变式 ----
    // 帧一推进，120ms 的 _dr_on_render_resume 兜底就可能补扫，把真正的缺口盖住；
    // 缺口本身就是「松手后到兜底补扫之间」的白窗口。
    const b2 = bgState(r, 2);
    ok('S2-BG 松手瞬间页 2 被标记可见', p2.is_visible === true, `marked=${p2.is_visible}`);
    ok('S2-BG 松手瞬间可见新页不处于「空白且无写入者」',
        b2.painted || b2.writer,
        `painted=${b2.painted} writer=${b2.writer} promise=${!!p2.pdf_render_promise} pending=${r._deferred_commits.has(2)}`);
    const s2 = strokeState(r, 2);
    ok('S2-STROKE 松手瞬间可见新页的笔迹层已就绪或已排队',
        s2.ready || s2.writer,
        `ready=${s2.ready} writer=${s2.writer} deferred=${p2._tiles_deferred} queue=${[...r._dr_tile_init_queue].join(',')}`);
    ok('S2-OVL 松手瞬间 overlay 已恢复显示', overlay.hidden === false);
    ok('S2-OVL 松手瞬间 overlay DPR 已按最终比例同步',
        overlay.syncs.length > 0 && Math.abs(overlay.syncs[overlay.syncs.length - 1] - r.dr_scale) < 1e-9,
        `syncs=${JSON.stringify(overlay.syncs)} scale=${r.dr_scale}`);
    ok('S2-OVL 隐藏期间写入的预览没有丢', overlay.preview.length === 1 && overlay.preview[0] === 'stroke-1');
    ok('S2-TILE 松手瞬间可见页瓦片 DPR 被批量刷新',
        r.__tileUpdates.length > tileUpdatesBefore,
        `before=${tileUpdatesBefore} after=${r.__tileUpdates.length}`);
    ok('S2-RENDER 松手瞬间可见页被重新派发 PDF 渲染', obs.pdfRenders > 0, `n=${obs.pdfRenders}`);
    const visSet = [];
    for (let i = 0; i < r.page_manager.pages_list.length; i++) if (oracleIntersects(r, i)) visSet.push(i);
    ok('S2-PREV 松手瞬间 _dr_prev_visible 已收敛到真实可见集',
        r._dr_prev_visible && [...r._dr_prev_visible].sort().join() === visSet.join(),
        `prev=${r._dr_prev_visible ? [...r._dr_prev_visible].sort().join() : 'null'} want=${visSet.join()}`);
    ok('S2-PAUSE 松手瞬间渲染暂停窗口已清零', r._dr_renders_paused() === false,
        `zooming=${r._dr_is_zooming} pauseUntil=${r._render_pause_until}`);

    // 让恢复补扫留下的渲染完成：新页必须真的有像素
    await settleAll(r);
    ok('S2-BG 完成渲染后新页画布有像素',
        !!(p2.pdf_canvas && p2.pdf_canvas.painted),
        `canvas=${p2.pdf_canvas ? p2.pdf_canvas.width + 'x' + p2.pdf_canvas.height + ' painted=' + p2.pdf_canvas.painted : 'null'}`);
}

/* ═══════════════════════════════════════════════════════════════════
 * S3. 捏合放大：离场页画布留到手势结束，结束后恰好回收一次并收敛
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S3. 捏合放大：离场页留到结束、结束后恰好回收一次 ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    contentPage(r, 1, 1);
    r._check_page_visibility();
    await flush();
    await settleAll(r);
    const p0 = r.page_manager.pages_list[0];
    const hadCanvas = !!p0.pdf_canvas;
    const hidden = [];
    const realHidden = r._on_page_hidden.bind(r);
    r._on_page_hidden = (i) => { hidden.push(i); return realHidden(i); };

    const target = r.page_manager.pages_list[0].page_element;
    pdown(r, 1, 300, 300, target);
    pdown(r, 2, 500, 300, target);
    await flush();
    // 第一帧超过容差：建立参考距离（锚点定在视口底部，后续缩放以它为锚）
    pmove(r, 1, 300, 850);
    pmove(r, 2, 500, 850);
    await frame();
    // 放大（锚点在视口底部）：页 0 被推出视口
    for (const [x0, x1] of [[280, 520], [250, 550], [220, 580], [180, 620], [140, 660], [100, 700], [60, 740]]) {
        pmove(r, 1, x0, 850);
        pmove(r, 2, x1, 850);
        await frame();
    }
    ok('S3 前置：页 0 已离开视口', !oracleIntersects(r, 0), `scale=${r.dr_scale.toFixed(2)}`);
    eq('S3 手势期间离场页不被提前回收（hidden 差集被 visible_only 抑制）', hidden.filter((i) => i === 0).length, 0);
    ok('S3 手势期间离场页画布仍在', !hadCanvas || !!p0.pdf_canvas);

    pup(r, 1, 140, 850);
    pup(r, 2, 660, 850);
    await flush();
    eq('S3 松手瞬间离场页恰好回收一次', hidden.filter((i) => i === 0).length, 1);
    r._check_page_visibility();
    await flush();
    eq('S3 再扫描一次不重复回收', hidden.filter((i) => i === 0).length, 1);

    const visSet = [];
    for (let i = 0; i < r.page_manager.pages_list.length; i++) if (oracleIntersects(r, i)) visSet.push(i);
    ok('S3 松手后 _dr_prev_visible 已收敛',
        r._dr_prev_visible && [...r._dr_prev_visible].sort().join() === visSet.join(),
        `prev=${r._dr_prev_visible ? [...r._dr_prev_visible].sort().join() : 'null'} want=${visSet.join()}`);
}

/* ═══════════════════════════════════════════════════════════════════
 * S4. 取消路径（翻页/撤销/Ctrl+0）：结束缩放时 overlay DPR 也必须同步
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S4. 取消缩放路径的 overlay DPR ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    r._check_page_visibility();
    await flush();
    r.dr_scale = 1.7;
    r._dr_set_zooming();          // 真实：隐藏 overlay、武装 150ms 收尾
    eq('S4 缩放中 overlay 隐藏', r.batch_draw.overlay.hidden, true);
    r._dr_cancel_zoom_debounce(); // 翻页/撤销等强制路径
    eq('S4 取消后 overlay 恢复显示', r.batch_draw.overlay.hidden, false);
    ok('S4 取消后 overlay DPR 已同步到当前比例',
        r.batch_draw.overlay.syncs.includes(1.7),
        `syncs=${JSON.stringify(r.batch_draw.overlay.syncs)}`);
    eq('S4 取消后不再处于缩放态', r._dr_is_zooming, false);
}

/* ═══════════════════════════════════════════════════════════════════
 * S5. 挂在手势期的提交：松手时回贴，不留在挂起表里
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S5. 松手时回贴挂起提交 ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    r._check_page_visibility();
    await flush();
    await settleAll(r);
    const p0 = r.page_manager.pages_list[0];

    const target = p0.page_element;
    pdown(r, 1, 300, 300, target);
    pdown(r, 2, 500, 300, target);
    await flush();
    // 手势期完成一条真实渲染 → 提交被挂起
    p0._dr_commit_pending = true;
    r._deferred_commits.set(0, {
        page_index: 0, page_data: p0, source: new ProbeBitmap(800, 500), src_w: 800, src_h: 500,
        css_w: 800, target_dpr: 1, my_seq: p0.pdf_render_seq, is_prerender: false,
        cacheable: true, is_placeholder: false,
    });
    pup(r, 1, 500, 300);
    pup(r, 2, 300, 300);
    await flush();
    await frame();
    await flush();
    eq('S5 松手后挂起提交已回贴（挂起表清空）', r._deferred_commits.size, 0);
    // pending 守卫的权威 = 挂起表 + 回贴快照：快照还在局部数组里时，
    // 这一页仍有写入者，守卫必须为 true（旧实现只认表，会在快照在途的
    // 那一两帧被误判成「无写入者」→ 恢复补扫重派同一页、快照成果按代次丢弃）。
    eq('S5 快照在途时 pending 守卫仍视为有写入者', r._dr_has_pending_commit(0), true);
    // 越过 48ms 提交间距，让快照续批把任务提交/丢弃并释放。
    await frame(200);
    await flush();
    eq('S5 快照排空后 pending 守卫已无任务支撑', r._dr_has_pending_commit(0), false);
    ok('S5 松手后页 0 画布有像素', !!(p0.pdf_canvas && p0.pdf_canvas.painted));
}

/* ═══════════════════════════════════════════════════════════════════
 * S6. 手势结束后释放 will-change
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S6. 手势结束后释放 smooth-transform ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    r._check_page_visibility();
    await flush();
    const target = r.page_manager.pages_list[0].page_element;
    pdown(r, 1, 300, 300, target);
    pdown(r, 2, 500, 300, target);
    await flush();
    eq('S6 手势中 will-change 已启用', r._zoom_wrapper.classList.contains('smooth-transform'), true);
    pup(r, 1, 500, 300);
    pup(r, 2, 300, 300);
    await flush();
    advance(160);
    await flush();
    eq('S6 松手后 will-change 已释放', r._zoom_wrapper.classList.contains('smooth-transform'), false);
}

/* ═══════════════════════════════════════════════════════════════════
 * S7. 捏合风暴：识别器内部状态有界、每次抬手后无残留 rAF
 * ═══════════════════════════════════════════════════════════════════ */
console.log('\n=== S7. 捏合风暴（状态有界） ===');
{
    const r = makeReader();
    contentPage(r, 0, 1);
    r._check_page_visibility();
    await flush();
    const target = r.page_manager.pages_list[0].page_element;
    let maxIds = 0, maxPending = 0, maxEligible = 0, leftoverRaf = 0, leftoverPinch = 0;
    for (let round = 0; round < 20; round++) {
        pdown(r, 1, 300, 300, target);
        pdown(r, 2, 500, 300, target);
        await flush();
        for (let k = 0; k < 10; k++) {
            pmove(r, 1, 300 + (k % 3), 300);
            pmove(r, 2, 500 - (k % 3), 300);
            await frame();
        }
        pup(r, 1, 300, 300);
        pup(r, 2, 500, 300);
        await flush();
        const p = r._pinch_source;
        maxIds = Math.max(maxIds, p._pinchIds.length);
        maxPending = Math.max(maxPending, p._pendingPinchIds.length);
        maxEligible = Math.max(maxEligible, p._eligibleCache.length);
        if (p._emitRafId !== null) leftoverRaf++;
        if (p._isPinching) leftoverPinch++;
    }
    ok('S7 pinchIds 恒有界（≤2）', maxIds <= 2, `max=${maxIds}`);
    ok('S7 pendingIds 恒有界（≤2）', maxPending <= 2, `max=${maxPending}`);
    ok('S7 过滤缓存不随轮数增长（≤ 在屏手指数）', maxEligible <= 2, `max=${maxEligible}`);
    eq('S7 每轮抬手后无残留 rAF', leftoverRaf, 0);
    eq('S7 每轮抬手后不残留 pinch', leftoverPinch, 0);
    r._teardown_gesture(); // 与真实关文档同一路径：必须能把手势资源收干净
    eq('S7 teardown 后 pinch 源已销毁', r._pinch_source, null);
    eq('S7 teardown 后输入源已销毁', r._input_source, null);
}
}

// 整段探针与真实超时竞速：任何永挂 promise 都以 TIMEOUT FAIL 结束，
// 而不是空事件循环静默退出 0（AGENTS.md 的测试约定）。
await settle(main(), 'annotate pinch probe body', 60000).catch((e) => {
    ok('探针在超时前完成（永挂 promise 必须 TIMEOUT FAIL）', false, String(e?.message || e));
});

console.log('');
console.log('==================== 汇总 ====================');
await new Promise((resolve) => realSetTimeout(resolve, 50));
const unexpectedRejections = unhandled.filter((e) => e?.name !== 'RenderingCancelledException');
ok('探针全程无未处理的非取消 promise 拒绝', unexpectedRejections.length === 0,
    unexpectedRejections.map((e) => `${e?.name}:${e?.message}`).join(' | '));
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
