/**
 * motion-hidden-retention.mjs -- measurement probe for the momentum-scan hidden policy.
 *
 * Question: during momentum/inertial scrolling, `_check_page_visibility()` runs a FULL scan
 * every ~33 ms (motion.js:878-881). Pages leaving the viewport go through `_on_page_hidden`
 * (pages-render.js:1836-1921): the display canvas is released immediately, but
 * `_archive_page_bitmap` is deliberately skipped while renders are paused (cache.js:964).
 * The bitmap is therefore lost, and since `_pdf_commit_render_result` never caches visible
 * pages (render.js:1250-1264), a page crossed during a fling must be rasterized again when
 * the user comes back. The comment at pages-render.js:290-294 says motion scans should keep
 * `visible_only` (as pinch-zoom does), so departing canvases survive until the post-motion
 * batch scan where archiving is enabled. Momentum currently does not pass it.
 *
 * This probe does NOT pick a winner. It runs the real DocumentReaderManager (loaded from
 * source, like scroll-stress-4k-framebuffer.mjs) in two sandboxes over the same mock
 * document (>= 60 pages), flings down ~30 pages and back, and measures:
 *
 *   A. today's full-scan behaviour:
 *      - hidden pages during motion, and how many carried a rendered bitmap
 *      - `_archive_page_bitmap` calls that actually put an L1 entry
 *      - hidden pages whose bitmap is lost (canvas released, no L1/L2 entry afterwards)
 *      - render dispatches (worker or main thread) when the pages come back
 *   B. the same fling with `_check_page_visibility({visible_only:true})`:
 *      - same counters, plus retained display canvases / bytes at the end of the fling
 *        (the memory trade-off bound)
 *      - post-fling convergence scan: wall ms, hidden pages, archives, GPU readbacks,
 *        canvas width/height zero writes, cleanup timers, recycle batches
 *   C. main-thread teardown per hidden page during motion: canvas width=0/height=0 writes,
 *      cleanup timers armed, recycle-drain batches started (pages-dom.js:429-458).
 *
 * The only pinned invariant is the unambiguous one: today every page hidden during motion
 * with a rendered bitmap is lost (no archive) and therefore has to be rasterized again
 * when it is revisited. The memory bound of the visible_only alternative is printed, not
 * asserted as a winner. Exit code is non-zero iff the pinned invariant fails.
 *
 * Everything heavy is real source: the reader class, the visibility scan, hidden/release,
 * archive, bitmap cache, recycle drain. Only pdf.js page objects, the render-thread host,
 * the clock and DOM measurement are mocked.
 *
 * Usage: node tests/motion-hidden-retention.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const SRC = read_loadable_reader_source(ROOT);
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
const TILE_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/tile-renderer.js'), 'utf8');

/* ══════════════════════════════════════════════════════════════════════════
 * Fixed scenario
 * ══════════════════════════════════════════════════════════════════════════ */
const VIEW_W = 1920;
const VIEW_H = 1080;
const DISPLAY_DPR = 1;
const ASPECT = 595 / 842;                 // A4 portrait
const BASE_W = VIEW_W - 32;               // same formula as _get_page_base_width
const BASE_H = Math.round(BASE_W / ASPECT);
const PAGE_GAP = 16;
const PAGE_COUNT = 120;                  // >= 60 required, > DOM_VIRTUALIZE_MIN_PAGES (100)
const START_PAGE = 20;
const FLING_PAGES = 30;
const FRAMES_PER_PAGE = 2;                // fast fling: two frames per page
const FRAME_MS = 16.7;

const page_w = (css_w, dpr) => Math.ceil(css_w * dpr);
const page_h = (css_w, dpr) => Math.ceil(Math.ceil(css_w * dpr) / ASPECT);
const PAGE_W = page_w(BASE_W, 1);
const PAGE_H = page_h(BASE_W, 1);
const PAGE_BYTES = PAGE_W * PAGE_H * 4;

/* Real Chromium framebuffer hard limits (the mock canvas enforces them). */
const MAX_CANVAS_DIM = 16384;
const MAX_CANVAS_PIXELS = 268435456;      // 2^28

/* ══════════════════════════════════════════════════════════════════════════
 * Harness bookkeeping
 * ══════════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const MiB = (n) => (n / 1048576).toFixed(1);
const tick = () => new Promise((r) => setImmediate(r));

/* ══════════════════════════════════════════════════════════════════════════
 * Fake clock / timers / rAF / rIC
 * ══════════════════════════════════════════════════════════════════════════ */
function make_env() {
    const env = {
        now: 1000, timerSeq: 0, timers: [],
        violations: [], blackCanvases: 0,
        // Instrumentation counters (wrapped by instrument()).
        zeroWrites: 0, releaseCalls: 0, snapshots: 0, snapshotWhilePaused: 0,
        workerRendersList: [], mainRendersList: [],
        archivePageContext: null,
        liveBitmaps: new Set(), liveBitmapBytes: 0,
        canvases: [], consoleErrors: [],
    };
    env.setTimeout = (fn, ms) => {
        const id = ++env.timerSeq;
        env.timers.push({ id, due: env.now + Math.max(0, Number(ms) || 0), fn, cancelled: false });
        return id;
    };
    env.clearTimeout = (id) => { const t = env.timers.find((t) => t.id === id); if (t) t.cancelled = true; };
    env.requestAnimationFrame = (fn) => env.setTimeout(fn, 16);
    env.cancelAnimationFrame = (id) => env.clearTimeout(id);
    env.requestIdleCallback = (fn) => env.setTimeout(fn, 1);
    env.cancelIdleCallback = (id) => env.clearTimeout(id);
    env.flush = () => new Promise((r) => setImmediate(r));
    env.advance = async (ms) => {
        await env.flush();
        const target = env.now + ms;
        let steps = 0;
        for (;;) {
            let next = null;
            for (const t of env.timers) {
                if (t.cancelled || t.due > target) continue;
                if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
            }
            if (!next) break;
            if (++steps > 20000) throw new Error('fake clock did not converge (unbounded timer chain)');
            env.now = Math.max(env.now, next.due);
            next.cancelled = true;
            next.fn();
            if (env.timers.length > 512) env.timers = env.timers.filter((t) => !t.cancelled);
            await env.flush();
        }
        env.now = target;
        await env.flush();
    };
    return env;
}

/* ══════════════════════════════════════════════════════════════════════════
 * Counting "real" canvas / bitmap mocks
 * ══════════════════════════════════════════════════════════════════════════ */
function check_framebuffer(env, kind, role, w, h, onViolation) {
    if (!(w > 0) || !(h > 0)) return false;
    const px = w * h;
    if (w > MAX_CANVAS_DIM || h > MAX_CANVAS_DIM || px > MAX_CANVAS_PIXELS) {
        env.violations.push({ kind, role, w, h, px: Math.round(px) });
        onViolation?.();
        return true;
    }
    return false;
}

function make_ctx(env, canvas) {
    const base = {
        canvas,
        setTransform() {}, resetTransform() {}, save() {}, restore() {},
        beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {},
        fill() {}, stroke() {}, fillRect() {}, clearRect() {},
        drawImage() {},
        set fillStyle(v) {}, get fillStyle() { return '#000'; },
        set strokeStyle(v) {}, set lineWidth(v) {}, set lineCap(v) {}, set lineJoin(v) {},
        set globalAlpha(v) {}, get globalAlpha() { return 1; },
        set imageSmoothingEnabled(v) {}, get imageSmoothingEnabled() { return false; },
    };
    return new Proxy(base, {
        get(target, prop) {
            if (prop in target) return target[prop];
            if (typeof prop === 'string') return () => {};
            return undefined;
        },
    });
}

function make_canvas(env, role = 'page') {
    let w = 0, h = 0;
    const c = {
        tagName: 'CANVAS', style: {}, className: '', parentNode: null,
        __id: (env.canvasSeq = (env.canvasSeq || 0) + 1),
        __pooled: false, __vp_default_canvas: false, __role: role, __limitHit: false, __black: false,
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
        appendChild(x) { x.parentNode = c; return x; },
        removeChild(x) { if (x) x.parentNode = null; return x; },
        replaceChild(n, o) { n.parentNode = c; if (o) o.parentNode = null; return o; },
        addEventListener() {}, removeEventListener() {},
        getContext(kind) {
            if (kind && kind !== '2d') return null;
            return c._ctx || (c._ctx = make_ctx(env, c));
        },
        getBoundingClientRect() {
            const ww = parseFloat(c.style.width) || c.width || 0;
            const hh = parseFloat(c.style.height) || c.height || 0;
            return { left: 0, top: 0, right: ww, bottom: hh, width: ww, height: hh };
        },
        remove() { if (c.parentNode) c.parentNode.removeChild(c); },
        get width() { return w; },
        set width(v) {
            v = Math.max(0, Math.round(v) || 0);
            // Count only a real backing-store release (>0 -> 0): that is the teardown write.
            if (v === 0 && w > 0) env.zeroWrites++;
            env.liveCanvasBytes = (env.liveCanvasBytes || 0) + (v - w) * (h || 0) * 4;
            w = v;
            if (check_framebuffer(env, 'canvas', role + ':width', w, h || 1, () => { c.__limitHit = true; c.__black = true; env.blackCanvases++; })) c.__black = true;
        },
        get height() { return h; },
        set height(v) {
            v = Math.max(0, Math.round(v) || 0);
            if (v === 0 && h > 0) env.zeroWrites++;
            env.liveCanvasBytes = (env.liveCanvasBytes || 0) + (v - h) * (w || 0) * 4;
            h = v;
            if (check_framebuffer(env, 'canvas', role + ':height', w || 1, h, () => { c.__limitHit = true; c.__black = true; env.blackCanvases++; })) c.__black = true;
        },
        get backingBytes() { return w * h * 4; },
    };
    env.canvases.push(c);
    return c;
}

class ImageBitmapMock {
    constructor(env, w, h, tag = '') {
        w = Math.max(0, Math.round(w) || 0);
        h = Math.max(0, Math.round(h) || 0);
        this.env = env; this.width = w; this.height = h; this.tag = tag;
        this.closed = false;
        this.__overLimit = check_framebuffer(env, 'bitmap', tag || 'bitmap', w, h);
        env.liveBitmaps.add(this);
        env.liveBitmapBytes += w * h * 4;
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.env.liveBitmaps.delete(this);
        this.env.liveBitmapBytes -= this.width * this.height * 4;
        this.width = 0;
        this.height = 0;
    }
}

class OffscreenCanvasMock {
    constructor(env, w, h) {
        this.env = env;
        this.width = Math.max(0, Math.round(w) || 0);
        this.height = Math.max(0, Math.round(h) || 0);
        this.__overLimit = check_framebuffer(env, 'canvas', 'l2-offscreen', this.width, this.height);
    }
    getContext() {
        const self = this;
        return {
            setTransform() {},
            drawImage(src, x, y) {
                if (x !== 0 || y !== 0) throw new Error('L2 must draw 1:1');
                if (src.width !== self.width || src.height !== self.height) {
                    throw new Error('L2 canvas size mismatch: ' + self.width + 'x' + self.height + ' vs ' + src.width + 'x' + src.height);
                }
            },
        };
    }
    convertToBlob(opts) {
        const type = opts?.type || '';
        const blob = {
            __blob: true, type, width: this.width, height: this.height,
            size: Math.max(1, Math.ceil(this.width * this.height * 4 / 8)),
        };
        return Promise.resolve(blob);
    }
}

function create_image_bitmap(env) {
    return (src) => {
        if (src && src.__blob) {
            const bm = new ImageBitmapMock(env, src.width, src.height, 'decoded');
            return Promise.resolve(bm);
        }
        // Canvas snapshot = the synchronous GPU->CPU readback of _archive_page_bitmap.
        env.snapshots++;
        if (env.readerRef?._dr_renders_paused?.()) env.snapshotWhilePaused++;
        const bm = new ImageBitmapMock(env, src?.width || 0, src?.height || 0, 'snapshot');
        if (env.archivePageContext != null) bm.__archivePage = env.archivePageContext;
        return Promise.resolve(bm);
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * Counting DOM
 * ══════════════════════════════════════════════════════════════════════════ */
function make_element(env, tag = 'div') {
    const el = {
        tagName: String(tag).toUpperCase(), style: {}, dataset: {}, className: '',
        children: [], parentNode: null, clientWidth: 0, clientHeight: 0,
        __id: (env.elSeq = (env.elSeq || 0) + 1),
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); },
            toggle(c, on) { if (on === undefined ? this._s.has(c) : !on) this._s.delete(c); else this._s.add(c); },
        },
        appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
        prepend(c) { c.parentNode = el; el.children.unshift(c); return c; },
        insertBefore(c) { return el.appendChild(c); },
        replaceChild(n, o) {
            const i = el.children.indexOf(o);
            if (i >= 0) el.children[i] = n;
            o.parentNode = null; n.parentNode = el;
            return o;
        },
        removeChild(c) {
            const i = el.children.indexOf(c);
            if (i >= 0) el.children.splice(i, 1);
            c.parentNode = null;
            return c;
        },
        replaceChildren(...nodes) {
            for (const c of el.children) c.parentNode = null;
            el.children = [];
            for (const n of nodes) el.appendChild(n);
        },
        remove() { if (el.parentNode) el.parentNode.removeChild(el); },
        addEventListener() {}, removeEventListener() {},
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
        querySelector() { return null; }, querySelectorAll() { return []; },
        getBoundingClientRect() {
            const r = env.readerRef;
            const s = r?.dr_scale || 1;
            const top = (r?.dr_canvas_y || 0) + (parseFloat(el.style.top) || 0) * s;
            const w = (parseFloat(el.style.width) || el.clientWidth || 0) * s;
            const h = (parseFloat(el.style.height) || el.clientHeight || 0) * s;
            return { left: 0, top, right: w, bottom: top + h, width: w, height: h };
        },
        get innerHTML() { return ''; }, set innerHTML(v) { el.children = []; },
    };
    return el;
}

/* ══════════════════════════════════════════════════════════════════════════
 * Sandbox load (same shape as scroll-stress-4k-framebuffer.mjs)
 * ══════════════════════════════════════════════════════════════════════════ */
const READER_STUBS = `
const InputSource = class {}, PinchZoomSourceV2 = class {}, ZoomWallDamper = class {};
const PINCH_IGNORE_NEW_FINGER_AFTER_MS = 100;
const PINCH_ANNOTATE_SCALE_ARM_PX = 40;
const DocumentReaderPageManager = class {};
const create_outline_controller = () => ({});
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class {}, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
const TileRenderer = window.TileRenderer;
`;

function make_world(env) {
    const container = make_element(env, 'div');
    let cw = VIEW_W, ch = VIEW_H;
    Object.defineProperty(container, 'clientWidth', { get() { return cw; }, set(v) { cw = v; } });
    Object.defineProperty(container, 'clientHeight', { get() { return ch; }, set(v) { ch = v; } });
    container.getBoundingClientRect = () => ({ left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H });
    const wrapper = make_element(env, 'div');
    wrapper.getBoundingClientRect = () => {
        const top = reader.dr_canvas_y;
        return { left: 0, top, right: VIEW_W, bottom: top + VIEW_H, width: VIEW_W, height: VIEW_H };
    };
    Object.defineProperty(wrapper, 'scrollHeight', { get() { return PAGE_COUNT * (BASE_H + PAGE_GAP); } });
    Object.defineProperty(wrapper, 'scrollWidth', { get() { return BASE_W; } });

    const documentMock = {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: (tag) => (tag === 'canvas' ? make_canvas(env) : make_element(env, tag)),
        createDocumentFragment: () => make_element(env, '#fragment'),
        addEventListener() {}, removeEventListener() {},
        body: make_element(env, 'body'),
        documentElement: make_element(env, 'html'),
        activeElement: null,
    };
    const consoleMock = {
        log() {}, info() {}, debug() {}, warn() {},
        error(...a) { env.consoleErrors.push(a.map(String).join(' ')); },
    };
    const windowMock = {
        state: { fileList: [], scale: 1, baseImageObj: null, baseImageLoadId: 0 },
        DRAW_CONFIG: {
            baseDpr: DISPLAY_DPR, dprMin: 1, dprMax: 4, dprStep: 0.25,
            dynamicDprEnabled: true, momentumEnabled: true, canvasW: BASE_W, canvasH: BASE_H,
        },
        devicePixelRatio: DISPLAY_DPR,
        innerWidth: VIEW_W, innerHeight: VIEW_H,
        requestIdleCallback: (cb) => env.requestIdleCallback(cb),
        cancelIdleCallback: (id) => env.cancelIdleCallback(id),
        matchMedia: () => ({ addEventListener() {} }),
        __experimentalTextLayer: false,
        main_invalidate_stroke_geometry_caches: () => {},
        main_fetch_visible_rect: () => ({ x: 0, y: 0, width: VIEW_W, height: VIEW_H }),
        main_render_strokes_to_context: () => {},
        main_reset_context_state: () => {},
        StrokeQuadTree: class {
            constructor(b) { this.boundary = b; this.items = []; }
            build(items) { this.items = [...(items || [])]; }
            insert(s) { this.items.push(s); }
            query() { return new Set(); }
            clear() { this.items = []; }
        },
    };
    const performanceMock = { now: () => env.now, memory: undefined };

    // Real ResolutionController + real TileRenderer first (the reader source expects them).
    {
        const RCClass = new Function('window', RC_SRC + '\nreturn ResolutionController;')(windowMock);
        windowMock.ResolutionController = new RCClass();
        const TileRenderer = new Function('window', 'document', 'performance',
            'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout',
            'clearTimeout', 'console',
            TILE_SRC + '\nreturn TileRenderer;')(
            windowMock, documentMock, performanceMock,
            env.requestAnimationFrame, env.cancelAnimationFrame,
            env.requestIdleCallback, env.setTimeout, env.clearTimeout, consoleMock);
        windowMock.TileRenderer = TileRenderer;
    }

    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('reader class boundaries not found');
    const combined = READER_STUBS + RC_SRC + '\n' + SRC.slice(start, end);
    const ReaderClass = new Function(
        'window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker', 'OffscreenCanvas',
        combined + '\nreturn DocumentReaderManager;'
    )(
        windowMock, documentMock, performanceMock,
        env.requestAnimationFrame, env.cancelAnimationFrame,
        env.requestIdleCallback, env.setTimeout, env.clearTimeout,
        ImageBitmapMock, create_image_bitmap(env),
        { getItem: () => null, setItem() {} },
        () => ({ paddingTop: '16px', rowGap: '16px', gap: '16px' }),
        function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        consoleMock,
        function Worker() {},
        function (w, h) { return new OffscreenCanvasMock(env, w, h); }
    );

    const reader = new ReaderClass();
    env.readerRef = reader;

    // ── pages ────────────────────────────────────────────────────────────
    const pages = [];
    for (let i = 0; i < PAGE_COUNT; i++) {
        const pd = {
            index: i, page_num: i + 1, aspect_ratio: ASPECT,
            page_width: 595, page_height: 842,
            page_element: null, _img_el: null, render_mode: 'pdfjs', loaded: true,
            stroke_history: [],
            is_visible: false, is_tiles_initialized: false, is_virtualized: false,
            tile_renderer: null, _tile_dpr: null,
            coord_width: BASE_W, coord_height: BASE_H,
            pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
            pdf_render_promise: null, pdf_render_inflight: null,
            pdf_render_task: null, pdf_render_task_promise: null,
            _dr_render_worker_active: false, _dr_placeholder_done: false,
            _dr_commit_pending: false, _render_retry_count: 0, _vis_key: null,
            _tiles_deferred: false, _visible_cleanup_timeout_id: null,
            _cached_top: 0, _cached_h: BASE_H,
        };
        const el = make_element(env, 'div');
        el.style.width = BASE_W + 'px';
        el.style.height = BASE_H + 'px';
        el.getBoundingClientRect = () => {
            const s = reader.dr_scale || 1;
            const top = reader.dr_canvas_y + (pd._cached_top || 0) * s;
            return { left: 0, top, right: BASE_W * s, bottom: top + BASE_H * s, width: BASE_W * s, height: BASE_H * s };
        };
        el.querySelector = (sel) => {
            if (sel === '.doc-reader-pdf-canvas') {
                return el.children.find((c) => c.tagName === 'CANVAS' && c.className === 'doc-reader-pdf-canvas') || null;
            }
            return null;
        };
        el.querySelectorAll = (sel) => (sel === 'canvas'
            ? el.children.filter((c) => c.tagName === 'CANVAS')
            : []);
        if (Math.abs(i - START_PAGE) <= 6) {
            pd.page_element = el;
            const canvas = make_canvas(env);
            canvas.className = 'doc-reader-pdf-canvas';
            canvas.__vp_default_canvas = true;
            canvas.width = 300;
            canvas.height = 150;
            el.appendChild(canvas);
            pd.pdf_canvas = canvas;
        }
        pages.push(pd);
    }
    reader.page_manager = {
        pages_list: pages,
        current_index: START_PAGE,
        get_current_page: () => pages[START_PAGE],
        get_page_count: () => PAGE_COUNT,
        destroy() {
            for (const page of this.pages_list) {
                if (page.pdf_canvas) { page.pdf_canvas.width = 0; page.pdf_canvas.height = 0; }
                page.pdf_canvas = null;
            }
            this.pages_list = [];
        },
    };

    reader._scroll_container = container;
    reader._zoom_wrapper = wrapper;

    // ── pdf.js document (main-thread fallback path) ──────────────────────
    const pdfDoc = {
        getPage: async (num) => ({
            rotate: 0,
            getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
            render({ canvasContext }) {
                env.mainRendersList.push(num - 1);
                canvasContext.drawImage(null, 0, 0);
                return { promise: Promise.resolve(), cancel() {} };
            },
            cleanup() {},
        }),
        cleanup() {},
    };
    const folder = { pdfDoc, docNumber: 1, pages: Array.from({ length: PAGE_COUNT }, () => ({})) };
    reader._active_folder = folder;
    reader.folder_index = 0;

    // ── render-thread host (outside the sandbox) ─────────────────────────
    const host = {
        available: true, max_inflight: 2, inflight: new Map(),
        ensure_document: async () => true,
        set_throttled() {},
        cancel_render(pageNum) {
            const rec = host.inflight.get(pageNum);
            if (!rec) return;
            host.inflight.delete(pageNum);
            rec.reject(Object.assign(new Error('render cancelled'), { name: 'RenderingCancelledException' }));
        },
        cancel_queued_prerenders() {},
        close_document() {},
        render(pageNum, cssW, dpr, isPrerender = false) {
            env.workerRendersList.push({ page: pageNum - 1, cssW, dpr, isPrerender });
            const rec = { pageNum, cssW, dpr, isPrerender };
            rec.promise = (async () => {
                await tick();
                host.inflight.delete(pageNum);
                const w = page_w(cssW, dpr), h = page_h(cssW, dpr);
                const bitmap = new ImageBitmapMock(env, w, h, 'worker');
                return { bitmap, width: w, height: h, pageW: 595, pageH: 842 };
            })();
            rec.promise.catch(() => {});
            host.inflight.set(pageNum, rec);
            return rec.promise;
        },
    };
    reader._render_host = host;
    reader._ensure_render_host = async () => host;

    // ── init (same field set as scroll-stress-4k-framebuffer.mjs) ────────
    reader.apply_perf_tier('balanced');
    // Isolation: no speculative background prerender. It would cache pages the
    // user is about to cross and blur the "hidden page is lost" accounting.
    reader._prerender_enabled = false;
    reader._dr_last_move_time = env.now - 10;
    reader._open_prerender_locked = false;
    reader._cache_ready = true;
    reader._pending_first_render = false;
    reader._dr_flip_target = -1;
    reader._dr_flip_recent_until = 0;
    reader._dr_flip_anim_timer = null;
    reader._dr_motion_dpr_until = 0;
    reader._dr_motion_upgrade_timer = null;
    reader._dr_prev_visible = null;
    reader._dr_moving_frames = 0;
    reader._dr_momentum_active = false;
    reader._dr_is_zooming = false;
    reader._zoom_complete_timer = null;
    reader._zoom_deadline = 0;
    reader._render_pause_until = 0;
    reader._render_resume_timer = null;
    reader._smooth_transform_timeout_id = null;
    reader._smooth_transform_deadline = 0;
    reader._dr_flush_scheduled = false;
    reader._dr_flushing_commits = false;
    reader._dr_last_full_commit_at = 0;
    reader._canvas_budget_last_at = 0;
    reader._dr_wheel_zoom_active = false;
    reader._dr_wheel_momentum_timer = null;
    reader._dr_multi_touch_active = false;
    reader._dr_nav_dir = 1;
    reader.is_open = true;
    reader.dr_scale = 1;
    reader.dr_cached_inv_scale = 1;
    reader.dr_canvas_x = 0;
    reader.dr_canvas_y = VIEW_H / 2 - ((START_PAGE * (BASE_H + PAGE_GAP) + PAGE_GAP) + BASE_H / 2);
    reader.dr_min_scale = 0.1;
    reader.dr_max_scale = 8;
    reader._dr_last_transform = { x: reader.dr_canvas_x, y: reader.dr_canvas_y, scale: 1 };
    reader._last_resize_base_w = -1;
    reader._last_resize_container_h = -1;
    reader._compute_page_layout();
    reader._apply_page_positions();
    reader._cached_container_rect = null;

    // ── outside-sandbox methods: only these are replaced ────────────────
    reader._dr_diag = () => {};
    reader._dr_diag_sentinel = () => {};
    reader._update_page_indicator = () => {};
    reader._sync_page_buttons = () => {};
    reader._hide_reader_loading = () => {};
    reader.batch_draw = {
        overlay: {
            invalidate_transform() {}, hide() {}, show() {}, sync_dpr_now() {}, destroy() {},
        },
        _tileRenderer: null,
        batch_draw_delete_all() {},
        batch_draw_handle_end: async () => {},
        batch_draw_init_start() {},
        batch_draw_handle_flush() {},
        batch_draw_create_command() {},
        batch_draw_update_frame_rate() {},
        _apply_speed_taper() {},
    };

    return { env, reader, pages, host, pdfDoc, folder };
}

/* ══════════════════════════════════════════════════════════════════════════
 * Instrumentation: wraps real methods, never re-implements them
 * ══════════════════════════════════════════════════════════════════════════ */
function instrument(env, r) {
    const counters = {
        scans: 0, scanMs: 0,
        hiddenEvents: 0, hiddenWithContentEvents: 0,
        archiveCalls: 0, archivePuts: 0,
        snapshots: 0, snapshotWhilePaused: 0,
        zeroWrites: 0, releaseCalls: 0, cleanupTimers: 0,
        recycleBatches: 0, recycleItems: 0,
        workerRenders: 0, mainRenders: 0,
        visibleEvents: 0,
    };
    const m = {
        counters,
        phases: {},
        _phaseSnapshot: null,
        pendingLost: new Map(),          // page -> { put }
        lostPages: new Set(),            // hidden with a bitmap, no archive, no L1/L2, no canvas
        lowCachePages: new Set(),        // survived only as a sub-1x late-commit placeholder
        fullCachePages: new Set(),       // survived with a full-quality cache entry (must stay 0)
        hiddenCanvasKept: 0,             // hidden pages that still had a canvas afterwards
        lostAt: new Map(),              // page -> { w: workerListIdx, m: mainListIdx }
        seenVisible: new Set(),
        cacheHitPages: new Set(),
        retainedPeak: { canvases: 0, nonVisible: 0, bytes: 0 },
        retainedAtEnd: null,
        snapshot() {
            // These two live on the sandbox env (the snapshot happens inside createImageBitmap).
            counters.snapshots = env.snapshots;
            counters.snapshotWhilePaused = env.snapshotWhilePaused;
            return { ...counters };
        },
        begin(name) { this._phaseName = name; this._phaseSnapshot = this.snapshot(); },
        end(name) {
            const a = this._phaseSnapshot, b = this.snapshot();
            const d = {};
            for (const k of Object.keys(b)) d[k] = b[k] - a[k];
            this.phases[name] = d;
            this._phaseSnapshot = null;
        },
    };

    const count = (k, n = 1) => { counters[k] += n; };

    // 1. scan: count calls and real wall time (the scan is synchronous)
    const realScan = r._check_page_visibility.bind(r);
    r._check_page_visibility = (opts) => {
        const t0 = process.hrtime.bigint();
        const out = realScan(opts);
        count('scans');
        counters.scanMs += Number(process.hrtime.bigint() - t0) / 1e6;
        return out;
    };

    // 2. visible / hidden lifecycle
    const realVisible = r._on_page_visible.bind(r);
    r._on_page_visible = (i) => {
        count('visibleEvents');
        m.seenVisible.add(i);
        return realVisible(i);
    };
    const realHidden = r._on_page_hidden.bind(r);
    r._on_page_hidden = (i) => {
        const pd = r.page_manager.pages_list[i];
        const canvas = pd?.pdf_canvas;
        const hadContent = !!canvas && canvas.width > 0 && canvas.height > 0 &&
            (pd.pdf_render_css_width > 0);
        count('hiddenEvents');
        if (hadContent) {
            count('hiddenWithContentEvents');
            m.pendingLost.set(i, { put: false });
        }
        const before = { zero: env.zeroWrites, rel: env.releaseCalls };
        realHidden(i);
        counters.zeroWrites += env.zeroWrites - before.zero;
        counters.releaseCalls += env.releaseCalls - before.rel;
        if (pd?.pdf_canvas && pd.pdf_canvas.width > 0) m.hiddenCanvasKept++;
        if (pd?._visible_cleanup_timeout_id != null) count('cleanupTimers');
    };

    // 3. archive: count attempts and the puts they actually produce
    const realArchive = r._archive_page_bitmap.bind(r);
    r._archive_page_bitmap = (i) => {
        count('archiveCalls');
        const prev = env.archivePageContext;
        env.archivePageContext = i;
        try { return realArchive(i); } finally { env.archivePageContext = prev; }
    };
    const realPut = r._bitmap_cache_put.bind(r);
    r._bitmap_cache_put = (i, bmp, ...rest) => {
        if (bmp?.__archivePage != null) {
            count('archivePuts');
            const rec = m.pendingLost.get(i);
            if (rec) rec.put = true;
        }
        return realPut(i, bmp, ...rest);
    };
    const realGet = r._bitmap_cache_get.bind(r);
    r._bitmap_cache_get = (...a) => {
        const e = realGet(...a);
        if (e) m.cacheHitPages.add(a[0]);
        return e;
    };

    // 4. display canvas release (inside hidden)
    const realRelease = r._release_display_canvas.bind(r);
    r._release_display_canvas = (c) => {
        env.releaseCalls++;
        return realRelease(c);
    };

    // 5. recycle drain: a "batch" is one drain call that executed >= 1 item
    const realExec = r._recycle_execute.bind(r);
    r._recycle_execute = (w) => {
        count('recycleItems');
        return realExec(w);
    };
    const realDrain = r._drain_recycle_worklist.bind(r);
    r._drain_recycle_worklist = () => {
        const before = counters.recycleItems;
        const out = realDrain();
        if (counters.recycleItems > before) count('recycleBatches');
        return out;
    };

    // 6. render dispatch: worker path and main-thread path, both with page identity
    const realHostRender = r._render_host.render.bind(r._render_host);
    r._render_host.render = (...a) => {
        count('workerRenders');
        return realHostRender(...a);
    };
    const realGetPage = r._active_folder.pdfDoc.getPage.bind(r._active_folder.pdfDoc);
    r._active_folder.pdfDoc.getPage = (...a) => {
        // the main path caches pages, so this is only a dispatch on a cold page;
        // the authoritative main-thread counter is the mock page's render().
        return realGetPage(...a);
    };

    // 7. classify pending hides at a phase boundary: lost iff no archive put and
    //    no L1/L2 entry and no canvas survives.
    m.finalize_lost = () => {
        for (const [i, rec] of m.pendingLost) {
            if (rec.put) continue;
            const pd = r.page_manager.pages_list[i];
            const cached = r._page_bitmap_cache.has(i) || (r._page_bitmap_l2?.has(i) ?? false);
            const hasCanvas = (pd?.pdf_canvas?.width > 0) || (pd?._dr_bmp_canvas?.width > 0);
            if (!cached && !hasCanvas) {
                m.lostPages.add(i);
                if (!m.lostAt.has(i)) {
                    m.lostAt.set(i, {
                        w: env.workerRendersList.length,
                        m: env.mainRendersList.length,
                    });
                }
            } else {
                // A page can dodge the loss through a late non-archive commit: a placeholder
                // result that lands after the page was hidden is cached because is_visible
                // is already false. That entry is 0.5x, so it never satisfies the sharp target.
                const dpr = r._page_bitmap_cache.get(i)?.dpr ?? r._page_bitmap_l2?.get(i)?.dpr ?? 0;
                if (dpr >= 0.999) m.fullCachePages.add(i);
                else m.lowCachePages.add(i);
            }
        }
        m.pendingLost.clear();
    };

    // 8. did page p dispatch a render after it was lost?
    m.reRasterFor = (p) => {
        const at = m.lostAt.get(p);
        if (!at) return false;
        return env.workerRendersList.slice(at.w).some((e) => e.page === p) ||
            env.mainRendersList.slice(at.m).some((i) => i === p);
    };
    // 9. retained display canvases (memory trade-off bound)
    m.sample_retained = () => {
        const st = retained_stats(r);
        m.retainedPeak.canvases = Math.max(m.retainedPeak.canvases, st.canvases);
        m.retainedPeak.nonVisible = Math.max(m.retainedPeak.nonVisible, st.nonVisible);
        m.retainedPeak.bytes = Math.max(m.retainedPeak.bytes, st.bytes);
        return st;
    };

    return m;
}

function retained_stats(r) {
    let canvases = 0, nonVisible = 0, bytes = 0;
    for (const pd of r.page_manager.pages_list) {
        const c = pd?.pdf_canvas;
        if (c && c.width > 0 && c.height > 0) {
            canvases++;
            bytes += c.width * c.height * 4;
            if (!pd.is_visible) nonVisible++;
        }
        const b = pd?._dr_bmp_canvas;
        if (pd?._dr_bmp_active && b && b.width > 0 && b.height > 0) {
            bytes += b.width * b.height * 4;
        }
    }
    return { canvases, nonVisible, bytes };
}

/* ══════════════════════════════════════════════════════════════════════════
 * Driving the fling (real momentum frame sequence: mark gesture, move, scan)
 * ══════════════════════════════════════════════════════════════════════════ */
async function fling(w, m, dir, visibleOnly) {
    const r = w.reader, env = w.env;
    const step = Math.round(BASE_H / FRAMES_PER_PAGE);
    const frames = FLING_PAGES * FRAMES_PER_PAGE;
    r._dr_update_move_bound();               // the tick reuses the cached bound, it does not re-read DOM
    r._dr_momentum_vis_t = 0;
    for (let f = 0; f < frames; f++) {
        env.now += FRAME_MS;
        r._dr_momentum_active = true;
        r.dr_canvas_y -= dir * step;
        r._dr_update_canvas_position();
        r._dr_sync_transform();              // exactly what _dr_momentum_tick does (no impulse)
        // _dr_momentum_tick's own ~33ms-limited visibility refresh (motion.js:878-881)
        if (env.now - (r._dr_momentum_vis_t || 0) >= 33) {
            r._dr_momentum_vis_t = env.now;
            if (visibleOnly) r._check_page_visibility({ visible_only: true });
            else r._check_page_visibility();
        }
        m.sample_retained();
        await env.advance(FRAME_MS);
    }
}

async function converge(w) {
    const r = w.reader, env = w.env;
    // Post-motion authoritative refresh, exactly what doFinal does: momentum
    // ends, the render pause expires, the batch scan runs with archiving enabled.
    r._dr_momentum_active = false;
    r._render_pause_until = 0;
    r._dr_is_zooming = false;
    r._check_page_visibility();
    await env.advance(900);                  // resume timer, deferred commits, GPU cleanup batches
}

/**
 * Bring one page into view with rendering allowed, and report what happened.
 * This is the executable form of "on return it must rasterize".
 */
async function revisit_pages(w, m, list) {
    const r = w.reader, env = w.env;
    const out = { kept: [], restored: [], rasterized: [], stuck: [] };
    for (const p of list) {
        const pd = r.page_manager.pages_list[p];
        if (pd?.pdf_canvas?.width > 0 && pd.pdf_render_css_width > 0) { out.kept.push(p); continue; }
        const wBefore = env.workerRendersList.length;
        const mBefore = env.mainRendersList.length;
        const hitBefore = m.cacheHitPages.has(p);
        r.dr_canvas_y = VIEW_H / 2 - ((p * (BASE_H + PAGE_GAP) + PAGE_GAP) + BASE_H / 2);
        r._dr_update_move_bound();
        r._dr_update_canvas_position();
        r._dr_sync_transform(true);          // impulse: do not renew the pause window
        r._render_pause_until = 0;
        r._dr_momentum_active = false;
        r._check_page_visibility();
        await env.advance(30);
        r._check_page_visibility();          // second sample so the far-jump guard applies
        await env.advance(200);
        const dispatched = env.workerRendersList.slice(wBefore).some((e) => e.page === p) ||
            env.mainRendersList.slice(mBefore).some((i) => i === p);
        if (dispatched) out.rasterized.push(p);
        else if (m.cacheHitPages.has(p) && !hitBefore) out.restored.push(p);
        else out.stuck.push(p);
    }
    return out;
}

/* ══════════════════════════════════════════════════════════════════════════
 * One scenario
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_scenario(visibleOnly) {
    const env = make_env();
    const w = make_world(env);
    const r = w.reader;
    const m = instrument(env, r);

    // Opening frame: scan + let the first screen render.
    m.begin('open');
    r._check_page_visibility();
    await env.advance(500);
    m.end('open');
    m.seenVisible.clear();                  // fling sample only

    // Down ~30 pages (full scan or visible_only), then immediately back.
    m.begin('down');
    await fling(w, m, 1, visibleOnly);
    m.end('down');
    m.finalize_lost();                     // classify before the return can re-render them

    m.begin('up');
    await fling(w, m, -1, visibleOnly);
    m.end('up');
    m.finalize_lost();

    m.retainedAtEnd = retained_stats(r);

    m.begin('conv');
    await converge(w);
    m.end('conv');
    m.finalize_lost();

    const cacheAfterConv = r._page_bitmap_cache.size;
    const l2AfterConv = r._page_bitmap_l2?.size || 0;

    // Revisit every page that was visible during the fling, one at a time.
    m.begin('revisit');
    const revisitList = [...m.seenVisible];
    const rv = await revisit_pages(w, m, revisitList);
    m.end('revisit');

    const l1Dpr = new Map();
    for (const e of r._page_bitmap_cache.values()) l1Dpr.set(e.dpr, (l1Dpr.get(e.dpr) || 0) + 1);

    return { m, rv, visibleOnly, cacheAfterConv, l2AfterConv, l1Dpr };
}

/* ══════════════════════════════════════════════════════════════════════════
 * Report
 * ══════════════════════════════════════════════════════════════════════════ */
function row(label, a, b, note = '') {
    console.log(`| ${label} | ${a} | ${b} |${note ? ' ' + note + ' |' : ''}`);
}

function phase(res, name) { return res.m.phases[name] || {}; }

function print_table(full, vis) {
    const f = (res, name, key) => (phase(res, name)[key] ?? 0);
    console.log('');
    console.log('## Measured table');
    console.log('');
    console.log('| Metric | full scan (today) | visible_only (simulated) |');
    console.log('|---|---|---|');

    row('pages hidden during motion (events)',
        f(full, 'down', 'hiddenEvents') + f(full, 'up', 'hiddenEvents'),
        f(vis, 'down', 'hiddenEvents') + f(vis, 'up', 'hiddenEvents'));
    row('... of those, with a rendered bitmap',
        f(full, 'down', 'hiddenWithContentEvents') + f(full, 'up', 'hiddenWithContentEvents'),
        f(vis, 'down', 'hiddenWithContentEvents') + f(vis, 'up', 'hiddenWithContentEvents'));
    row('_archive_page_bitmap calls during motion',
        f(full, 'down', 'archiveCalls') + f(full, 'up', 'archiveCalls'),
        f(vis, 'down', 'archiveCalls') + f(vis, 'up', 'archiveCalls'));
    row('... archives that really produced an L1 put',
        f(full, 'down', 'archivePuts') + f(full, 'up', 'archivePuts'),
        f(vis, 'down', 'archivePuts') + f(vis, 'up', 'archivePuts'));
    row('hidden pages that kept their canvas',
        full.m.hiddenCanvasKept, vis.m.hiddenCanvasKept);
    row('hidden pages whose bitmap was lost',
        full.m.lostPages.size, vis.m.lostPages.size);
    row('hidden pages kept only by a late 0.5x commit (no archive)',
        full.m.lowCachePages.size, vis.m.lowCachePages.size);
    row('hidden pages kept with a full-quality cache entry',
        full.m.fullCachePages.size, vis.m.fullCachePages.size);
    row('retained page canvases at end of fling',
        full.m.retainedAtEnd.canvases, vis.m.retainedAtEnd.canvases);
    row('retained bytes at end of fling',
        MiB(full.m.retainedAtEnd.bytes) + ' MiB', MiB(vis.m.retainedAtEnd.bytes) + ' MiB');
    row('retained bytes peak during fling',
        MiB(full.m.retainedPeak.bytes) + ' MiB', MiB(vis.m.retainedPeak.bytes) + ' MiB');
    row('motion teardown: canvas width/height=0 writes',
        f(full, 'down', 'zeroWrites') + f(full, 'up', 'zeroWrites'),
        f(vis, 'down', 'zeroWrites') + f(vis, 'up', 'zeroWrites'));
    row('motion teardown: display canvas releases',
        f(full, 'down', 'releaseCalls') + f(full, 'up', 'releaseCalls'),
        f(vis, 'down', 'releaseCalls') + f(vis, 'up', 'releaseCalls'));
    row('motion teardown: cleanup timers armed',
        f(full, 'down', 'cleanupTimers') + f(full, 'up', 'cleanupTimers'),
        f(vis, 'down', 'cleanupTimers') + f(vis, 'up', 'cleanupTimers'));
    row('motion teardown: recycle batches / items',
        (f(full, 'down', 'recycleBatches') + f(full, 'up', 'recycleBatches')) + ' / ' +
        (f(full, 'down', 'recycleItems') + f(full, 'up', 'recycleItems')),
        (f(vis, 'down', 'recycleBatches') + f(vis, 'up', 'recycleBatches')) + ' / ' +
        (f(vis, 'down', 'recycleItems') + f(vis, 'up', 'recycleItems')));
    row('convergence scan calls / wall ms',
        f(full, 'conv', 'scans') + ' / ' + f(full, 'conv', 'scanMs').toFixed(1),
        f(vis, 'conv', 'scans') + ' / ' + f(vis, 'conv', 'scanMs').toFixed(1));
    row('convergence hidden pages',
        f(full, 'conv', 'hiddenEvents'), f(vis, 'conv', 'hiddenEvents'));
    row('convergence archive calls / real archives',
        f(full, 'conv', 'archiveCalls') + ' / ' + f(full, 'conv', 'archivePuts'),
        f(vis, 'conv', 'archiveCalls') + ' / ' + f(vis, 'conv', 'archivePuts'));
    row('convergence archive calls dropped (reach / budget)',
        f(full, 'conv', 'archiveCalls') - f(full, 'conv', 'archivePuts'),
        f(vis, 'conv', 'archiveCalls') - f(vis, 'conv', 'archivePuts'));
    row('convergence GPU readbacks (canvas snapshots)',
        f(full, 'conv', 'snapshots'), f(vis, 'conv', 'snapshots'));
    row('convergence canvas width/height=0 writes',
        f(full, 'conv', 'zeroWrites'), f(vis, 'conv', 'zeroWrites'));
    row('convergence cleanup timers armed',
        f(full, 'conv', 'cleanupTimers'), f(vis, 'conv', 'cleanupTimers'));
    row('convergence recycle batches / items',
        f(full, 'conv', 'recycleBatches') + ' / ' + f(full, 'conv', 'recycleItems'),
        f(vis, 'conv', 'recycleBatches') + ' / ' + f(vis, 'conv', 'recycleItems'));
    row('render dispatches on the return trip',
        f(full, 'up', 'workerRenders') + f(full, 'up', 'mainRenders'),
        f(vis, 'up', 'workerRenders') + f(vis, 'up', 'mainRenders'));
    row('revisit: rasterized / restored / kept / stuck',
        `${full.rv.rasterized.length} / ${full.rv.restored.length} / ${full.rv.kept.length} / ${full.rv.stuck.length}`,
        `${vis.rv.rasterized.length} / ${vis.rv.restored.length} / ${vis.rv.kept.length} / ${vis.rv.stuck.length}`);
    const dprHist = (res) => [...res.l1Dpr.entries()]
        .map(([d, n]) => `dpr ${d}x: ${n}`).join(', ') || 'none';
    row('L1 / L2 entries after convergence',
        full.cacheAfterConv + ' / ' + full.l2AfterConv,
        vis.cacheAfterConv + ' / ' + vis.l2AfterConv);
    row('L1 density mix (why a revisit can still re-rasterize)',
        dprHist(full), dprHist(vis));
    console.log('');
    console.log('_Page bitmap: ' + PAGE_W + 'x' + PAGE_H + ' = ' + MiB(PAGE_BYTES) + ' MiB. ' +
        'The _live_page_canvas_max cap only reclaims canvases of pages marked non-visible; ' +
        'visible_only leaves departed pages marked visible, so it does not bound the retention above._');
}

/* ══════════════════════════════════════════════════════════════════════════
 * Main
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log('# momentum hidden-page retention probe');
    console.log('');
    console.log(`viewport ${VIEW_W}x${VIEW_H} @DPR${DISPLAY_DPR}; ${PAGE_COUNT} pages; start page ${START_PAGE + 1}; ` +
        `fling ${FLING_PAGES} pages down and back at ${FRAMES_PER_PAGE} frames/page`);

    const full = await run_scenario(false);
    const vis = await run_scenario(true);
    print_table(full, vis);

    console.log('');
    console.log('## Pinned invariant (the only assertions)');
    console.log('');

    // Non-vacuousness: the full-scan run must really have hidden pages with bitmaps.
    ok('full scan: motion really hid pages that carried a bitmap',
        full.m.phases.down.hiddenWithContentEvents > 0,
        'hiddenWithContent=' + full.m.phases.down.hiddenWithContentEvents);
    ok('full scan: _archive_page_bitmap was really reached during motion',
        full.m.phases.down.archiveCalls > 0,
        'archiveCalls=' + full.m.phases.down.archiveCalls);
    const archivePutsInMotion = full.m.phases.down.archivePuts + full.m.phases.up.archivePuts;
    ok('full scan: not one motion-hidden page was archived (archivePuts === 0)',
        archivePutsInMotion === 0, 'archivePuts=' + archivePutsInMotion);
    ok('full scan: no motion-hidden page kept its canvas',
        full.m.hiddenCanvasKept === 0, 'keptCanvas=' + full.m.hiddenCanvasKept);
    ok('full scan: no motion-hidden page ended with a full-quality L1/L2 entry',
        full.m.fullCachePages.size === 0,
        'fullQualityEntries=' + [...full.m.fullCachePages].join(','));
    const notReRasterized = [...full.m.lostPages].filter((p) => !full.m.reRasterFor(p));
    ok('full scan: every lost page really re-rasterized when it was revisited',
        notReRasterized.length === 0,
        'lost=' + full.m.lostPages.size + ' without a later render: ' + notReRasterized.join(','));
    ok('full scan: no page was restored from a full-quality cache entry on revisit',
        full.rv.restored.length === 0, 'restored=' + full.rv.restored.join(','));

    // Structural facts about the simulated alternative (not a winner assertion):
    // a broken simulation would otherwise silently report zeros.
    const hiddenInMotionVis = vis.m.phases.down.hiddenEvents + vis.m.phases.up.hiddenEvents;
    ok('visible_only: no page is hidden during motion', hiddenInMotionVis === 0,
        'hiddenEvents=' + hiddenInMotionVis);
    ok('visible_only: canvases really are retained to the end of the fling',
        vis.m.retainedAtEnd.canvases > 0,
        'canvases=' + vis.m.retainedAtEnd.canvases + ' bytes=' + MiB(vis.m.retainedAtEnd.bytes) + ' MiB');

    console.log('');
    console.log('==================== summary ====================');
    console.log(`  PASS ${pass}   FAIL ${fail}`);
    if (failures.length) console.log('  failed: ' + failures.join('; '));
    if (fail) process.exitCode = 1;
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (60s)')), 60000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    console.log('FAIL  probe crashed: ' + (e && e.stack || e));
    process.exitCode = 1;
}
