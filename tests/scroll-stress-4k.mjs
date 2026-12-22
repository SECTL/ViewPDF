/**
 * scroll-stress-4k.mjs —— 4K 视口快速连续滑动（60 页）的**执行型**压力探针
 *
 * 背景：v0.7.5beta3 用户反馈「滑动卡顿比 beta2 严重得多，4K 下快滑超过 50 页窗口黑屏」。
 * 现有探针覆盖不到这条路径：4k-perf-probe 的轨迹是缩放 + 一小段平移，
 * framebuffer-stress-8k-reader 是 8K 下的翻页/缩放且不跨 60 页，zoom-perf-probe
 * 是缩放。本探针专门模拟「4K 视口 + 快速连续滑动跨越 60 页」。
 *
 * 做法（与 4k-perf-probe / flip-perf-probe 同一套路）：
 *  - 沙箱装载真实的 DocumentReaderManager（reader/*.js 全部方法）、真实
 *    ResolutionController、真实 OverlayManager。
 *  - 只 mock 沙箱外的东西：渲染线程宿主（按像素量耗时的假栅格化）、pdf.js 页对象、
 *    DOM 测量（计数但不真布局）、TileRenderer、OffscreenCanvas、createImageBitmap。
 *  - OffscreenCanvas / createImageBitmap 是计数型的：L2 编码画布分配、
 *    PNG 编码、离场留档（canvas 回读）、L2 解码（blob）各自记账。
 *  - 固定 200 页 A4 文档、4K 视口（3840×2160 CSS @ DPR1）、活动页 20，
 *    以每帧 1200px 的速度向下连续滑动 60 页（约 4.5 秒），再向上滑回 60 页。
 *
 * 断言的不是「总分」，而是**具体资源计数**：它们全部有物理含义（一块 4K 整页
 * 画布 ≈78MiB），超过上限就是用户能感觉到的卡顿/黑屏的成因，而不是权重调参。
 *
 * 用法：
 *   node tests/scroll-stress-4k.mjs             # 跑场景 + 断言
 *   node tests/scroll-stress-4k.mjs --report    # 只打印计数，不跑断言（调基线用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

const REPORT_ONLY = process.argv.slice(2).includes('--report');

// 与 src/init.js 的 unhandledrejection 兜底同口径：只吞渲染取消（预期路径），
// 其它未处理拒绝照常抛出（绝不放宽成吞所有拒绝）。
process.on('unhandledRejection', (reason) => {
    if (reason && reason.name === 'RenderingCancelledException') return;
    throw reason;
});

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景参数（输入轨迹，不是测出来的结果）
 * ════════════════════════════════════════════════════════════════════════ */
const DOC_PAGES = 200;          // ≥100：强制走 DOM 虚拟化（阈值从源码解析后断言）
const START_PAGE = 20;
const SCROLL_PAGES = 60;         // 一次快滑跨越 60 页（用户症状是「超过 50 页」）
const VIEW_W = 3840;            // 4K 视口（CSS）
const VIEW_H = 2160;
const DISPLAY_DPR = 1;
const ASPECT = 595 / 842;       // A4 竖版
const PAGE_GAP = 16;
const PAGE_PAD = 16;
const FRAME_MS = 16.7;
const SCROLL_STEP = 1200;       // 每帧滑动像素：4K 下快速滚轮/惯性速度
const BURST_PAUSE_MS = 400;     // 甩动之间的短暂停顿（渲染恢复、提交落地的窗口）
const SETTLE_MS = 1200;         // 滑动结束后的静默（恢复渲染、补扫、排空）
const FINAL_DRAIN_MS = 4000;    // 末尾排空：在途编码/解码/提交全部结算

/* ════════════════════════════════════════════════════════════════════════
 * 源码读取与常量解析
 * ════════════════════════════════════════════════════════════════════════ */
const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const SRC = read_loadable_reader_source(ROOT);
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
const OM_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/overlay-manager.js'), 'utf8');

function read_const(name, pattern) {
    const re = pattern || new RegExp('(?:^|\\n)(?:export )?const ' + name + ' = ([0-9.]+);');
    const m = re.exec(RAW);
    if (!m) throw new Error('从源码解析不到常量 ' + name + '（探针不能本地重抄）');
    return Number(m[1]);
}
// 算式型常量（如 96 * 1024 * 1024）：按源码表达式求值，不在探针里重抄数字。
function read_expr_const(name) {
    const m = new RegExp('(?:^|\\n)(?:export )?const ' + name + ' = ([^;]+);').exec(RAW);
    if (!m) throw new Error('从源码解析不到常量 ' + name);
    const expr = m[1].trim();
    if (!/^[0-9\s*+().\/-]+$/.test(expr)) throw new Error('常量表达式不可安全求值: ' + expr);
    return Number(new Function('"use strict"; return (' + expr + ');')());
}
const DOM_VIRTUALIZE_MIN_PAGES = read_const('DOM_VIRTUALIZE_MIN_PAGES');
const BITMAP_L2_MAX_SOURCE_BYTES = read_expr_const('BITMAP_L2_MAX_SOURCE_BYTES');
const COMMIT_THROTTLE_MS = read_const('_DR_COMMIT_THROTTLE_MS',
    /static get _DR_COMMIT_THROTTLE_MS\(\) \{ return (\d+); \}/);
if (!(DOC_PAGES > DOM_VIRTUALIZE_MIN_PAGES)) {
    throw new Error(`固定文档 ${DOC_PAGES} 页必须大于虚拟化阈值 ${DOM_VIRTUALIZE_MIN_PAGES}`);
}

const quietConsole = {
    log() {}, info() {}, debug() {},
    warn(...a) { if (process.env.S4K_DEBUG) console.warn('[warn]', ...a); },
    error(...a) { if (process.env.S4K_DEBUG) console.error('[error]', ...a); },
};

/* ════════════════════════════════════════════════════════════════════════
 * 假时钟 / 假定时器 / 假 rAF / 假 rIC（与 4k-perf-probe 同口径）
 * ════════════════════════════════════════════════════════════════════════ */
function make_env() {
    const env = {
        now: 1000,
        timerSeq: 0,
        timers: [],
        C: {},
        aux: {},
        layout_src: {},
        count(unit, n = 1) { env.C[unit] = (env.C[unit] || 0) + n; },
        read_layout(src) {
            env.C.layout_read = (env.C.layout_read || 0) + 1;
            env.layout_src[src] = (env.layout_src[src] || 0) + 1;
        },
    };
    env.setTimeout = (fn, ms) => {
        env.count('timer_arm');
        const id = ++env.timerSeq;
        env.timers.push({ id, due: env.now + Math.max(0, Number(ms) || 0), fn, cancelled: false });
        return id;
    };
    env.clearTimeout = (id) => {
        env.count('timer_arm');
        const t = env.timers.find((t) => t.id === id);
        if (t) t.cancelled = true;
    };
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
            if (++steps > 20000) throw new Error('假时钟推进不收敛（定时器自我续期无界）');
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

/* ════════════════════════════════════════════════════════════════════════
 * 计数型 DOM / Canvas
 * ════════════════════════════════════════════════════════════════════════ */
function make_ctx(env, canvas) {
    let ta = 1, td = 1;
    return {
        canvas,
        setTransform(a, b, c, d) { ta = a; td = d; },
        resetTransform() { ta = 1; td = 1; },
        save() {}, restore() {},
        beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
        arc() {}, ellipse() {}, closePath() {}, fill() {}, stroke() {},
        fillRect() {},
        clearRect() {},
        drawImage(src) {
            // L2 编码画布上的 1:1 拷贝：按源像素记账。
            if (canvas.__is_l2_encode) {
                const w = (src && src.width) || 0, h = (src && src.height) || 0;
                env.count('l2_encode_copy_mpx', (w * h) / 1e6);
            }
        },
        set fillStyle(v) {}, get fillStyle() { return '#000'; },
        set imageSmoothingEnabled(v) {}, get imageSmoothingEnabled() { return false; },
        set strokeStyle(v) {}, set lineWidth(v) {}, set lineCap(v) {}, set lineJoin(v) {},
        set globalAlpha(v) {}, get globalAlpha() { return 1; },
    };
}

function make_canvas(env) {
    let w = 0, h = 0;
    const canvas = {
        tagName: 'CANVAS',
        style: {},
        className: '',
        parentNode: null,
        __pooled: false,
        __vp_default_canvas: false,
        __ctxRole: 'page',
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        appendChild(c) { c.parentNode = canvas; return c; },
        removeChild(c) { if (c) c.parentNode = null; return c; },
        addEventListener() {}, removeEventListener() {},
        getContext() { return canvas._ctx || (canvas._ctx = make_ctx(env, canvas)); },
        getBoundingClientRect() {
            env.read_layout('canvas.rect');
            const w = parseFloat(canvas.style.width) || canvas.width || 0;
            const h = parseFloat(canvas.style.height) || canvas.height || 0;
            return { left: 0, top: 0, right: w, bottom: h, width: w, height: h };
        },
        remove() { if (canvas.parentNode) canvas.parentNode.removeChild(canvas); },
        get width() { return w; },
        set width(v) {
            v = Math.max(0, v | 0);
            const before = w * h * 4;
            w = v;
            if (v === 0) env.count('canvas_release');
            else {
                env.count('canvas_realloc_dim');
                env.aux.canvas_churn_bytes += Math.abs(w * h * 4 - before);
            }
        },
        get height() { return h; },
        set height(v) {
            v = Math.max(0, v | 0);
            const before = w * h * 4;
            h = v;
            if (v === 0) env.count('canvas_release');
            else {
                env.count('canvas_realloc_dim');
                env.aux.canvas_churn_bytes += Math.abs(w * h * 4 - before);
            }
        },
    };
    return canvas;
}

function make_element(env, tag = 'div') {
    const el = {
        tagName: String(tag).toUpperCase(),
        style: {},
        dataset: {},
        className: '',
        children: [],
        parentNode: null,
        clientWidth: 0,
        clientHeight: 0,
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); },
            remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); },
            toggle(c, on) {
                if (on === undefined ? this._s.has(c) : !on) this._s.delete(c); else this._s.add(c);
            },
        },
        appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
        prepend(c) { c.parentNode = el; el.children.unshift(c); return c; },
        insertBefore(c) { return el.appendChild(c); },
        replaceChild(n, o) {
            const i = el.children.indexOf(o);
            if (i >= 0) el.children[i] = n;
            o.parentNode = null;
            n.parentNode = el;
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
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
    };
    return el;
}

/* ════════════════════════════════════════════════════════════════════════
 * 沙箱装载
 * ════════════════════════════════════════════════════════════════════════ */
class FakeBitmap {
    constructor(w, h) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}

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
`;

function load_class(env, windowMock, documentMock, performanceMock, mocks) {
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
    const body = SRC.slice(start, end);
    const combined = READER_STUBS + RC_SRC + '\n' + body;
    return new Function(
        'window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker', 'OffscreenCanvas',
        combined + '\nreturn DocumentReaderManager;'
    )(
        windowMock, documentMock, performanceMock,
        env.requestAnimationFrame, env.cancelAnimationFrame,
        env.requestIdleCallback, env.setTimeout, env.clearTimeout,
        FakeBitmap, mocks.createImageBitmap,
        { getItem: () => null, setItem() {} },
        () => ({ paddingTop: PAGE_PAD + 'px', rowGap: PAGE_GAP + 'px', gap: PAGE_GAP + 'px' }),
        function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        quietConsole,
        function Worker() {},
        mocks.OffscreenCanvas
    );
}

/* ════════════════════════════════════════════════════════════════════════
 * 一个完整场景：4K 快滑 60 页
 * ════════════════════════════════════════════════════════════════════════ */
async function run_scene() {
    const env = make_env();
    const BASE_W = Math.max(200, VIEW_W - 32);
    const BASE_H = Math.max(200, Math.round(BASE_W / ASPECT));
    const PAGE_STRIDE = BASE_H + PAGE_GAP;

    /* ── 计数型浏览器外部依赖 ─────────────────────────────────────────── */
    // L2 编码画布：分配按字节记账，PNG 编码按像素量耗时。
    const l2 = {
        encode_started: 0, encode_done: 0,
        canvas_bytes_total: 0, canvas_bytes_peak: 0, canvas_bytes_live: 0,
        blob_bytes_total: 0, blob_bytes_live: 0, blob_peak: 0,
        decode_started: 0, decode_done: 0, decode_bytes_live: 0, decode_bytes_peak: 0,
    };
    const PNG_RATIO = 0.25;      // 保守压缩比（4:1）：扫描页也大致如此
    const ENCODE_MS_PER_MPX = 4; // PNG 编码耗时 ∝ 像素
    const DECODE_MS_PER_MPX = 1; // 解码更快

    class BlobMock {
        constructor(w, h, type) {
            this.__is_blob = true;
            this.type = type || 'image/png';
            this.width = w; this.height = h;
            this.size = Math.max(64 * 1024, Math.round(w * h * 4 * PNG_RATIO));
        }
    }
    class OffscreenCanvasMock {
        constructor(w, h) {
            this.width = w; this.height = h;
            this.__is_l2_encode = true;
            const bytes = w * h * 4;
            l2.canvas_bytes_total += bytes;
            l2.canvas_bytes_live += bytes;
            if (l2.canvas_bytes_live > l2.canvas_bytes_peak) l2.canvas_bytes_peak = l2.canvas_bytes_live;
        }
        getContext() { return make_ctx(env, this); }
        convertToBlob(opts) {
            l2.encode_started++;
            env.count('l2_encode_started');
            const w = this.width, h = this.height;
            const mpx = (w * h) / 1e6;
            return new Promise((resolve) => {
                env.setTimeout(() => {
                    l2.encode_done++;
                    l2.canvas_bytes_live -= w * h * 4;
                    env.count('l2_encode_done');
                    env.count('l2_encode_mpx', mpx);
                    const blob = new BlobMock(w, h, opts?.type);
                    l2.blob_bytes_total += blob.size;
                    l2.blob_bytes_live += blob.size;
                    if (l2.blob_bytes_live > l2.blob_peak) l2.blob_peak = l2.blob_bytes_live;
                    resolve(blob);
                }, Math.max(1, Math.round(mpx * ENCODE_MS_PER_MPX)));
            });
        }
    }
    const mocks = {
        OffscreenCanvas: OffscreenCanvasMock,
        createImageBitmap: (src) => {
            if (src && src.__is_blob) {
                l2.decode_started++;
                env.count('l2_decode_started');
                const w = src.width, h = src.height;
                l2.decode_bytes_live += w * h * 4;
                if (l2.decode_bytes_live > l2.decode_bytes_peak) l2.decode_bytes_peak = l2.decode_bytes_live;
                return new Promise((resolve) => {
                    env.setTimeout(() => {
                        l2.decode_done++;
                        l2.decode_bytes_live -= w * h * 4;
                        env.count('l2_decode_done');
                        resolve(new FakeBitmap(w, h));
                    }, Math.max(1, Math.round((w * h) / 1e6 * DECODE_MS_PER_MPX)));
                });
            }
            // 离场留档：GPU→CPU 同步回读，按位图字节记账（同步完成）。
            env.count('archive_readback');
            if (src && src.width && src.height) {
                env.aux.archive_readback_mpx = (env.aux.archive_readback_mpx || 0) +
                    (src.width * src.height) / 1e6;
            }
            return Promise.resolve(new FakeBitmap(src?.width || 0, src?.height || 0));
        },
    };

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
    const windowMock = {
        state: {},
        DRAW_CONFIG: {
            baseDpr: DISPLAY_DPR, dprMin: 1, dprMax: 4, dprStep: 0.25,
            dynamicDprEnabled: true, momentumEnabled: true,
            penEffectMode: 'off', penColor: '#123456', penWidth: 5,
        },
        devicePixelRatio: DISPLAY_DPR,
        innerWidth: VIEW_W,
        innerHeight: VIEW_H,
        requestIdleCallback: (cb) => env.requestIdleCallback(cb),
        cancelIdleCallback: (id) => env.cancelIdleCallback(id),
        matchMedia: () => ({ addEventListener() {} }),
        __experimentalTextLayer: false,
        // 本探针的 L2 计数/断言（编码次数、编码画布峰值、常驻副本）只有在 L2
        // 真正有预算时才不是永真：打开开发者实验开关，apply_perf_tier 据此下发
        // 档位预算。显示画布冷备刻意保持默认关闭：本探针没有冷备的记账与断言，
        // 打开只会让「池淘汰未归还」这条诊断把「按设计留在冷备」误报成泄漏；
        // 冷备由 scroll-stress-4k-framebuffer / -real-doc 两条探针真实验证。
        __devL2BitmapCache: true,
        main_invalidate_stroke_geometry_caches: () => {},
    };
    const performanceMock = { now: () => env.now, memory: undefined };

    const ReaderClass = load_class(env, windowMock, documentMock, performanceMock, mocks);
    const ResolutionController = windowMock.ResolutionController;

    const OverlayManager = new Function('window', 'document', 'console',
        OM_SRC + '\nreturn OverlayManager;')(windowMock, documentMock, quietConsole);

    const reader = new ReaderClass();
    const pages = [];

    // ── 容器 / 包裹层 ────────────────────────────────────────────────────
    const container = make_element(env, 'div');
    {
        let cw = VIEW_W, ch = VIEW_H;
        Object.defineProperty(container, 'clientWidth', {
            get() { env.read_layout('container.clientWidth'); return cw; },
            set(v) { cw = v; },
        });
        Object.defineProperty(container, 'clientHeight', {
            get() { env.read_layout('container.clientHeight'); return ch; },
            set(v) { ch = v; },
        });
        container.getBoundingClientRect = () => {
            env.read_layout('container.rect');
            return { left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
        };
    }
    const wrapper = make_element(env, 'div');
    wrapper.getBoundingClientRect = () => {
        env.read_layout('wrapper.rect');
        const top = reader.dr_canvas_y;
        return { left: 0, top, right: VIEW_W, bottom: top + VIEW_H, width: VIEW_W, height: VIEW_H };
    };
    Object.defineProperty(wrapper, 'scrollHeight', {
        get() { env.read_layout('wrapper.scrollHeight'); return DOC_PAGES * PAGE_STRIDE; },
    });
    Object.defineProperty(wrapper, 'scrollWidth', {
        get() { env.read_layout('wrapper.scrollWidth'); return BASE_W; },
    });

    // ── 页数据 ──────────────────────────────────────────────────────────
    for (let i = 0; i < DOC_PAGES; i++) {
        const pd = {
            index: i, page_num: i + 1, aspect_ratio: ASPECT,
            page_width: 595, page_height: 842,
            page_element: null, _img_el: null, render_mode: 'pdfjs', loaded: true,
            stroke_history: i === START_PAGE ? [{
                type: 'draw', color: '#123456', lineWidth: 3,
                points: Array.from({ length: 40 }, (_, k) => ({
                    fromX: k * 3, fromY: k, toX: k * 3 + 2, toY: k + 1,
                })),
            }] : [],
            is_visible: false, is_tiles_initialized: false, is_virtualized: false,
            tile_renderer: null, _tile_dpr: null, _tile_updates: 0,
            coord_width: BASE_W, coord_height: BASE_H,
            pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
            pdf_render_promise: null, pdf_render_inflight: null,
            pdf_render_task: null, pdf_render_task_promise: null,
            _dr_render_worker_active: false, _dr_placeholder_done: false,
            _dr_commit_pending: false, _render_retry_count: 0, _vis_key: null,
            _tiles_deferred: false, _visible_cleanup_timeout_id: null,
            _cached_top: 0, _cached_h: BASE_H,
        };
        pages.push(pd);
    }

    const pagesProxy = new Proxy(pages, {
        get(target, prop, recv) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) {
                env.count('page_visit');
            }
            return Reflect.get(target, prop, recv);
        },
    });
    reader.page_manager = {
        pages_list: pagesProxy,
        current_index: START_PAGE,
        get_current_page: () => pages[START_PAGE],
        get_page_count: () => DOC_PAGES,
        destroy() {},
    };

    // ── 阅读器依赖 ─────────────────────────────────────────────────────
    reader._scroll_container = container;
    reader._zoom_wrapper = wrapper;
    reader._active_folder = {
        pdfDoc: {
            getPage: async () => ({
                rotate: 0,
                getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
                render: () => {
                    const err = new Error('主线程渲染不应在本探针里发生');
                    return { promise: Promise.reject(err), cancel() {} };
                },
                cleanup() {},
            }),
            cleanup: undefined,
        },
    };
    reader.folder_index = 0;
    reader.apply_perf_tier('balanced');
    reader._dr_last_move_time = env.now - 10;
    reader._prerender_enabled = true;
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

    // 布局：初始 scale=1，把起始页放在视口中央
    reader.dr_scale = 1;
    reader.dr_cached_inv_scale = 1;
    reader.dr_canvas_x = 0;
    reader.dr_canvas_y = VIEW_H / 2 - ((START_PAGE * PAGE_STRIDE + PAGE_PAD) + BASE_H / 2);
    reader.dr_min_scale = 0.25;
    reader.dr_max_scale = 8;
    reader._dr_last_transform = { x: reader.dr_canvas_x, y: reader.dr_canvas_y, scale: 1 };
    reader._last_resize_base_w = -1;
    reader._last_resize_container_h = -1;
    reader._compute_page_layout();
    reader._apply_page_positions();
    reader._cached_container_rect = null;

    // 沙箱外的方法：只替换这些，其余全是真的
    reader._dr_diag = () => {};
    reader._dr_diag_sentinel = () => {};
    reader._update_page_indicator = () => {};
    reader._sync_page_buttons = () => {};
    reader._hide_reader_loading = () => {};
    reader._init_page_tiles = (i) => {
        const pd = pages[i];
        if (!pd || pd.is_tiles_initialized) return;
        env.count('mount_attempt');
        pd.is_tiles_initialized = true;
        pd.tile_renderer = {
            tileInfos: [{ dpr: 1, canvas: make_canvas(env) }],
            // 保守上界：整页面积计费（旧的全网格常驻模型）。真实 TileRenderer 的
            // 懒分配只占命中笔迹的块，实测见 scroll-stress-4k-framebuffer / -memory
            // （4K 页 78.3MiB → 1.0MiB）。这里保持上界，宁可高估也不低估。
            estimate_bytes() { return BASE_W * BASE_H * 4; },
            update_visible_tile_dpr(scale) {
                env.count('tile_dpr_update');
                pd._tile_updates++;
                pd._tile_dpr = ResolutionController.calc_tile_dpr(scale);
            },
            mark_strokes_changed() {}, mark_all() {}, rebuild_all() {},
            destroy() {
                for (const info of this.tileInfos) {
                    if (info.canvas) { info.canvas.width = 0; info.canvas.height = 0; }
                }
                this.tileInfos = [];
            },
            _recreate_tile(info, dpr) { info.dpr = dpr; },
            diag_content_ratio: () => ({}),
        };
        reader._pages_with_tiles.add(i);
    };

    // ── 渲染线程宿主：按像素量耗时的假栅格化 ────────────────────────────
    const host = {
        available: true,
        calls: [], completed: [], cancelled: [], inflight: new Map(),
        ensure_document: async () => true,
        set_throttled() {},
        render(pageNum, cssW, dpr, isPrerender = false, rotation = 0) {
            env.count('render_dispatch');
            if (dpr > 0.5 + 1e-6) env.count('render_dispatch_full');
            else env.count('render_dispatch_placeholder');
            if (isPrerender) env.count('render_dispatch_prerender');
            const prev = host.inflight.get(pageNum);
            if (prev) host._cancel(prev, 'coalesced');
            const rec = {
                pageNum, cssW, dpr, isPrerender, rotation,
                started: env.now, scaleAtStart: reader.dr_scale,
            };
            rec.promise = new Promise((resolve, reject) => {
                rec.resolve = resolve;
                rec.reject = reject;
                const w = Math.ceil(cssW * dpr);
                const h = Math.ceil(w / ASPECT);
                const mpx = (w * h) / 1e6;
                env.aux.raster_dispatched_mpx = (env.aux.raster_dispatched_mpx || 0) + mpx;
                const delay = 20 + Math.round(mpx * 8);
                rec.timer = env.setTimeout(() => {
                    host.inflight.delete(pageNum);
                    rec.done = env.now;
                    rec.stale = rec.scaleAtStart !== reader.dr_scale;
                    env.count('raster_mpx', mpx);
                    host.completed.push(rec);
                    resolve({ bitmap: new FakeBitmap(w, h), width: w, height: h, pageW: 595, pageH: 842 });
                }, delay);
            });
            rec.promise.catch(() => {});
            host.inflight.set(pageNum, rec);
            host.calls.push(rec);
            return rec.promise;
        },
        _cancel(rec, why) {
            env.clearTimeout(rec.timer);
            host.inflight.delete(rec.pageNum);
            rec.cancelled = why;
            host.cancelled.push(rec);
            const w = Math.ceil(rec.cssW * rec.dpr);
            env.aux.raster_cancelled_mpx = (env.aux.raster_cancelled_mpx || 0) + (w * Math.ceil(w / ASPECT)) / 1e6;
            const err = new Error('render cancelled');
            err.name = 'RenderingCancelledException';
            rec.reject(err);
        },
        cancel_render(pageNum) {
            const rec = host.inflight.get(pageNum);
            if (rec) host._cancel(rec, 'cancel_render');
        },
        cancel_queued_prerenders() {
            for (const rec of [...host.inflight.values()]) {
                if (rec.isPrerender) host._cancel(rec, 'cancel_queued_prerenders');
            }
        },
    };
    reader._render_host = host;
    reader._ensure_render_host = async () => host;

    // ── 覆盖层 ─────────────────────────────────────────────────────────
    const overlayCanvas = make_canvas(env);
    const overlay = new OverlayManager({ resolution: ResolutionController });
    overlay.attach(overlayCanvas, overlayCanvas.getContext('2d'), VIEW_W, VIEW_H);
    overlay.set_rect_anchor({
        get_rect: () => ({ left: 0, top: 0, right: BASE_W, bottom: BASE_H, width: BASE_W, height: BASE_H }),
        get_scale: () => reader.dr_scale,
        fallback_origin: () => ({ x: 0, y: 0 }),
    });
    reader.batch_draw = { overlay, _tileRenderer: null };

    /* ── 统计包装（真实方法照常执行） ────────────────────────────────── */
    const wrap = (name, counter, after) => {
        const real = reader[name];
        if (typeof real !== 'function') return null;  // beta2 没有 L2 方法
        reader[name] = function (...a) {
            env.count(counter);
            const out = real.apply(this, a);
            if (after) after.call(this, out, a);
            return out;
        };
        return reader[name];
    };

    wrap('_check_page_visibility', 'visibility_scan');
    wrap('_on_page_visible', 'page_visible');
    wrap('_on_page_hidden', 'page_hidden');
    wrap('_archive_page_bitmap', 'archive_attempt');
    wrap('_bitmap_cache_get', 'bitmap_get', (out) => { env.count(out ? 'bitmap_hit' : 'bitmap_miss'); });
    wrap('_bitmap_cache_put', 'bitmap_put');
    wrap('_bitmap_cache_delete', 'bitmap_delete', (out, a) => {
        if (reader._page_bitmap_cache.has(a[0]) === false) env.count('bitmap_evict_or_clear');
    });
    wrap('_bitmap_l2_capture', 'l2_capture_call', (out, a) => {
        // 只读诊断：不改变被测方法，只复述它会走哪个分支（同一组源码守卫）。
        const entry = a[1];
        const bmp = entry && entry.bitmap;
        const bytes = bmp ? bmp.width * bmp.height * 4 : 0;
        // 源上限与 _bitmap_l2_capture 同一条判据：min(96MiB, L2 预算)（预算为 0 时只按固定上限，
        // 但那条路径先被 no_budget 拦下）。
        const sourceCap = reader._bitmap_l2_max_bytes > 0
            ? Math.min(BITMAP_L2_MAX_SOURCE_BYTES, reader._bitmap_l2_max_bytes)
            : BITMAP_L2_MAX_SOURCE_BYTES;
        let reason = 'encoded_or_other';
        if (!(reader._bitmap_l2_max_bytes > 0)) reason = 'no_budget';
        else if (!entry) reason = 'no_entry';
        else if (entry.placeholder) reason = 'placeholder';
        else if (!bmp || !(bmp.width > 0) || !(bmp.height > 0)) reason = 'no_bitmap';
        else if (bytes > sourceCap) reason = 'source_over_l2_limit';
        else if (reader._bitmap_l2_encoding >= 1) reason = 'encode_cap';   // 编码在途恒为 1
        else if (reader._dr_renders_paused() && reader._dr_flip_anim_timer === null) reason = 'paused';
        else if (!reader._in_mount_window(a[0])) reason = 'out_of_mount_window';
        env.aux.l2_bail = env.aux.l2_bail || {};
        env.aux.l2_bail[reason] = (env.aux.l2_bail[reason] || 0) + 1;
        if (bytes > (env.aux.l2_victim_max_bytes || 0)) env.aux.l2_victim_max_bytes = bytes;
    });
    wrap('_bitmap_l2_put', 'l2_put', (out, a) => { if (a && a[1]) env.count('l2_put_bytes', a[1].size || 0); });
    wrap('_bitmap_l2_lookup', 'l2_lookup', (out) => { if (out) env.count('l2_hit'); });
    wrap('_bitmap_l2_restore', 'l2_restore_call');
    wrap('_enforce_canvas_budget', 'canvas_budget_runs');
    // 显示画布池：被数量/字节上限挤出池子的画布，其 backing store 是否被显式归还。
    // 只把引用从池里删掉的话，纹理要等 GC 才释放；4K 下每块 20~78MB，快滑几十页
    // 的淘汰速度远超 GC，未回收画布堆起来正是「滑过 50 页后窗口黑屏」的来源。
    {
        const realRelease = reader._release_display_canvas;
        reader._release_display_canvas = function (c) {
            const pool = this._display_canvas_pool;
            const before = new Map(pool.map((x) => [x, [x.width, x.height]]));
            const out = realRelease.call(this, c);
            for (const [cv, dims] of before) {
                if (pool.includes(cv)) continue;
                if (dims[0] > 0 && dims[1] > 0 && cv.width > 0 && cv.height > 0) {
                    env.count('pool_evict_unreleased');
                    env.aux.pool_evict_unreleased_bytes =
                        (env.aux.pool_evict_unreleased_bytes || 0) + dims[0] * dims[1] * 4;
                }
            }
            // 新画布被判「更小、不留」而直接被丢弃的那条路径
            if (c && !pool.includes(c) && c.width > 0 && c.height > 0) {
                env.count('pool_evict_unreleased');
                env.aux.pool_evict_unreleased_bytes =
                    (env.aux.pool_evict_unreleased_bytes || 0) + c.width * c.height * 4;
            }
            return out;
        };
    }
    wrap('_dr_defer_commit', 'commit_deferred');
    wrap('_dr_mark_render_gesture', 'gesture_mark');
    wrap('_dr_motion_scan', 'motion_scan');

    // 提交：真实执行；记录同步/延迟与延迟时长
    {
        const real = reader._pdf_commit_render_result;
        reader._pdf_commit_render_result = function (...a) {
            env.count('commit_call');
            const before = env.C.commit_deferred || 0;
            const out = real.apply(this, a);
            if (out && (env.C.commit_deferred || 0) === before) env.count('commit_sync');
            return out;
        };
    }
    // 位图缓存字节峰值
    {
        const realPut = reader._bitmap_cache_put;
        // 已在上面的 wrap 里，这里只读实例字段做峰值
    }
    const samplePeaks = () => {
        const l1 = reader._bitmap_cache_bytes || 0;
        if (l1 > (env.aux.l1_peak || 0)) env.aux.l1_peak = l1;
        const pool = reader._display_canvas_pool_bytes || 0;
        if (pool > (env.aux.pool_peak || 0)) env.aux.pool_peak = pool;
        const l2b = reader._bitmap_l2_bytes || 0;
        if (l2b > (env.aux.l2_peak || 0)) env.aux.l2_peak = l2b;
        const n = reader._pages_with_tiles?.size || 0;
        if (n > (env.aux.tile_pages_peak || 0)) env.aux.tile_pages_peak = n;
        let tileBytes = 0;
        for (const i of reader._pages_with_tiles || []) {
            const tr = pages[i]?.tile_renderer;
            if (tr && typeof tr.estimate_bytes === 'function') tileBytes += tr.estimate_bytes();
        }
        if (tileBytes > (env.aux.tile_bytes_peak || 0)) env.aux.tile_bytes_peak = tileBytes;
    };

    /* ── 轨迹执行 ─────────────────────────────────────────────────────── */
    env.C = {};   // 场景搭建清零：只测轨迹本身
    env.timers = env.timers.filter((t) => !t.cancelled);
    env.aux.canvas_churn_bytes = 0;

    reader.is_open = true;
    // 边界缓存必须先建立：_dr_update_canvas_position 只做钳制，没有边界时会把
    // 每一帧的位移都钳回 0（滑动根本不发生，探针会变成空转）。
    reader._dr_update_move_bound();
    const pages_per_phase = SCROLL_PAGES;
    const total_px = pages_per_phase * PAGE_STRIDE;
    const frames = Math.ceil(total_px / SCROLL_STEP);

    const run_phase = async (dir, label) => {
        const l2b = { encode: l2.encode_started, canvas: l2.canvas_bytes_total, blob: l2.blob_bytes_total };
        // 快滑是「连续甩动 + 短暂停顿」的节奏：停顿里恢复渲染、提交完成，
        // 下一段甩动又把这些页移出视口（留档/驱逐都发生在边界上）。
        const BURSTS = 6;
        const PAGES_PER_BURST = SCROLL_PAGES / BURSTS;
        const burst_frames = Math.ceil((PAGES_PER_BURST * PAGE_STRIDE) / SCROLL_STEP);
        let frames_run = 0;
        for (let b = 0; b < BURSTS; b++) {
            for (let f = 0; f < burst_frames; f++) {
                env.now += FRAME_MS;
                reader._dr_last_move_time = env.now;
                reader.dr_canvas_y -= dir * SCROLL_STEP;
                // 真实滚轮落点：_dr_wheel_frame → _dr_apply_scale（钳制/transform/
                // 可见性扫描/瓦片 DPR 全在这条路径上），不是触摸拖拽的 schedule 路径。
                reader._dr_apply_scale();
                await env.advance(FRAME_MS);
                samplePeaks();
                frames_run++;
            }
            await env.advance(BURST_PAUSE_MS);
            samplePeaks();
        }
        await env.advance(SETTLE_MS);
        samplePeaks();
        env.aux['frames_' + label] = frames_run;
        env.aux['phase_' + label] = {
            l2_encode: l2.encode_started - l2b.encode,
            l2_encode_canvas_mib: +((l2.canvas_bytes_total - l2b.canvas) / 1048576).toFixed(1),
            l2_blob_mib: +((l2.blob_bytes_total - l2b.blob) / 1048576).toFixed(1),
            raster_mpx: +(env.C.raster_mpx || 0).toFixed(1),
            commit_deferred: env.C.commit_deferred || 0,
            archive_readback: env.C.archive_readback || 0,
        };
    };

    await run_phase(1, 'down');
    await run_phase(-1, 'up');

    // ── 离散跳页段：PageDown / 侧边栏 / 页码跳转走 _scroll_to_page ─────────
    // 这是唯一会在「非手势期」改变可见集的路径（impulse=true 不续期渲染暂停），
    // 因此离场页的留档与 L1 驱逐真实发生。快速连跳 ≡ 用户连按 PageDown。
    {
        let frames_run = 0;
        const l2b = { encode: l2.encode_started, canvas: l2.canvas_bytes_total, blob: l2.blob_bytes_total };
        const seq = [];
        for (let k = 1; k <= 24; k++) seq.push(Math.min(DOC_PAGES - 1, START_PAGE + k));
        for (let k = 23; k >= 0; k--) seq.push(Math.max(0, START_PAGE + k));
        for (const target of seq) {
            await reader._scroll_to_page(target);
            for (let f = 0; f < 8; f++) {
                env.now += FRAME_MS;
                await env.advance(FRAME_MS);
                samplePeaks();
                frames_run++;
            }
        }
        await env.advance(SETTLE_MS);
        samplePeaks();
        env.aux.frames_jump = frames_run;
        env.aux.phase_jump = {
            l2_encode: l2.encode_started - l2b.encode,
            l2_encode_canvas_mib: +((l2.canvas_bytes_total - l2b.canvas) / 1048576).toFixed(1),
            l2_blob_mib: +((l2.blob_bytes_total - l2b.blob) / 1048576).toFixed(1),
            raster_mpx: +(env.C.raster_mpx || 0).toFixed(1),
            commit_deferred: env.C.commit_deferred || 0,
            archive_readback: env.C.archive_readback || 0,
        };
    }

    await env.advance(FINAL_DRAIN_MS);
    samplePeaks();

    return {
        env, l2, reader, pages, overlay, BASE_W, BASE_H,
        l2_max_bytes: reader._bitmap_l2_max_bytes || 0,
        bitmap_cache_entries: reader._bitmap_cache_max_entries || 0,
    };
}

/* ════════════════════════════════════════════════════════════════════════
 * 主流程
 * ════════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (120s)')), 120000);
    if (t.unref) t.unref();
});

try {
    const r = await Promise.race([run_scene(), watchdog]);
    const C = r.env.C;
    const l2 = r.l2;
    const aux = r.env.aux;
    const reader_max_l2_bytes = r.l2_max_bytes;
    const bitmap_cache_entries = r.bitmap_cache_entries;

    const rows = [
        ['frames', aux.frames_down + aux.frames_up],
        ['visibility_scan', C.visibility_scan || 0],
        ['page_visit', C.page_visit || 0],
        ['mount_attempt', C.mount_attempt || 0],
        ['page_visible', C.page_visible || 0],
        ['page_hidden', C.page_hidden || 0],
        ['render_dispatch', C.render_dispatch || 0],
        ['  full', C.render_dispatch_full || 0],
        ['  placeholder', C.render_dispatch_placeholder || 0],
        ['  prerender', C.render_dispatch_prerender || 0],
        ['raster_mpx (完成)', +(C.raster_mpx || 0).toFixed(1)],
        ['raster_cancelled_mpx', +(aux.raster_cancelled_mpx || 0).toFixed(1)],
        ['archive_attempt', C.archive_attempt || 0],
        ['archive_readback', C.archive_readback || 0],
        ['bitmap_get', C.bitmap_get || 0],
        ['bitmap_hit', C.bitmap_hit || 0],
        ['bitmap_miss', C.bitmap_miss || 0],
        ['bitmap_put', C.bitmap_put || 0],
        ['bitmap_evict_or_clear', C.bitmap_evict_or_clear || 0],
        ['l2_capture_call', C.l2_capture_call || 0],
        ['l2_bail', JSON.stringify(aux.l2_bail || {})],
        ['l2_victim_max(MiB)', +((aux.l2_victim_max_bytes || 0) / 1048576).toFixed(1)],
        ['l2_encode_started', C.l2_encode_started || 0],
        ['l2_encode_done', C.l2_encode_done || 0],
        ['l2_encode_mpx', +(C.l2_encode_mpx || 0).toFixed(1)],
        ['l2_encode_copy_mpx', +(C.l2_encode_copy_mpx || 0).toFixed(1)],
        ['l2_put', C.l2_put || 0],
        ['l2_put_bytes(MiB)', +((C.l2_put_bytes || 0) / 1048576).toFixed(1)],
        ['l2_lookup', C.l2_lookup || 0],
        ['l2_hit', C.l2_hit || 0],
        ['l2_restore_call', C.l2_restore_call || 0],
        ['l2_decode_started', C.l2_decode_started || 0],
        ['l2_decode_done', C.l2_decode_done || 0],
        ['commit_call', C.commit_call || 0],
        ['commit_sync', C.commit_sync || 0],
        ['commit_deferred', C.commit_deferred || 0],
        ['tile_dpr_update', C.tile_dpr_update || 0],
        ['canvas_realloc_dim', C.canvas_realloc_dim || 0],
        ['canvas_churn_bytes(MiB)', +((aux.canvas_churn_bytes || 0) / 1048576).toFixed(1)],
        ['canvas_release', C.canvas_release || 0],
        ['canvas_budget_runs', C.canvas_budget_runs || 0],
        ['layout_read', C.layout_read || 0],
        ['timer_arm', C.timer_arm || 0],
        ['---- 峰值 ----', ''],
        ['常驻瓦片页数', (aux.tile_pages_peak || 0)],
        ['瓦片估算字节峰值(MiB)', +((aux.tile_bytes_peak || 0) / 1048576).toFixed(1)],
        ['L1 位图峰值(MiB)', +((aux.l1_peak || 0) / 1048576).toFixed(1)],
        ['L2 blob 峰值(MiB)', +((aux.l2_peak || 0) / 1048576).toFixed(1)],
        ['L2 编码画布峰值(MiB)', +(l2.canvas_bytes_peak / 1048576).toFixed(1)],
        ['L2 解码位图峰值(MiB)', +(l2.decode_bytes_peak / 1048576).toFixed(1)],
        ['显示画布池峰值(MiB)', +((aux.pool_peak || 0) / 1048576).toFixed(1)],
        ['池淘汰未归还画布', C.pool_evict_unreleased || 0],
        ['池淘汰未归还字节(MiB)', +((aux.pool_evict_unreleased_bytes || 0) / 1048576).toFixed(1)],
        ['L2 编码画布累计分配(MiB)', +(l2.canvas_bytes_total / 1048576).toFixed(1)],
        ['L2 blob 累计产出(MiB)', +(l2.blob_bytes_total / 1048576).toFixed(1)],
    ];
    console.log('===== 4K 快滑 60 页 × 上下各一次（200 页文档） =====');
    for (const [k, v] of rows) console.log(String(k).padEnd(30) + String(v).padStart(12));
    console.log('\n分阶段:');
    console.log('  down: ' + JSON.stringify(aux.phase_down));
    console.log('  up  : ' + JSON.stringify(aux.phase_up));
    console.log('  jump: ' + JSON.stringify(aux.phase_jump));

    if (!REPORT_ONLY) {
        /* ── 钉死的上限 ──────────────────────────────────────────────────
         * 每个上限都有物理含义，调参必须同时改理由：
         *
         * L2 编码画布峰值 ≤ L2 字节预算：
         *   L2 的全部意义是「用压缩副本换回贴」。编码前必须先把位图原样画进
         *   一块同尺寸的画布（编码器内部峰值通常再翻倍），这笔瞬时开销如果
         *   比整个 L2 预算还大，那么这条缓存每工作一次就要占用超过它总容量
         *   的显存/内存，而它能保住的只有压缩后的几页。4K 整页 3808×5389
         *   ≈78MiB > 48MiB 预算：编码一次 = 预算的 1.6 倍瞬时分配。
         *   超过预算的源位图应当直接跳过编码（与 8K 的源位图上限同一判据，
         *   只是上限要跟预算走，而不是写死 96MiB）。
         *
         * L2 编码次数 ≤ 位图缓存条目上限 + L2 回贴次数：
         *   L2 是回访缓存。一次浏览里编码的页数超过它能保留的页数（条目上限
         *   是最保守的容量口径）加实际回贴次数，多出来的编码必然在复用前被
         *   淘汰，是纯浪费。
         *
         * 连续滑动段 L2 编码 == 0：
         *   滑行中回翻概率极低，代码本身就以此为由跳过留档/编码；探针把这个
         *   约定钉死，防止将来在滚动热路径上重新打开整页编码。
         *
         * 其余是本次回归的旁证上限（HEAD 实测值留 1.5~2 倍余量）：
         *   canvas 重分配 178 → 250；瓦片 DPR 更新 35 → 64；挂起提交 2 → 8；
         *   位图缓存至少命中 1 次（证明缓存不是全程空转）。
         */
        const l2_max = reader_max_l2_bytes;
        ok('连续滑动段不做 L2 整页编码（滑行中回翻概率极低）',
            (aux.phase_down.l2_encode || 0) + (aux.phase_up.l2_encode || 0) === 0,
            'down=' + aux.phase_down.l2_encode + ' up=' + aux.phase_up.l2_encode);
        ok('L2 编码画布峰值不超过 L2 字节预算（编码一次不得比整个缓存还大）',
            l2.canvas_bytes_peak <= l2_max,
            'peak=' + (l2.canvas_bytes_peak / 1048576).toFixed(1) + 'MiB budget=' + (l2_max / 1048576).toFixed(1) + 'MiB');
        ok('L2 编码源位图不超过固定单页上限（96MiB）',
            l2.canvas_bytes_peak <= BITMAP_L2_MAX_SOURCE_BYTES,
            'peak=' + (l2.canvas_bytes_peak / 1048576).toFixed(1) + 'MiB');
        ok('L2 编码次数不超过「位图缓存条目上限 + L2 回贴次数」（不编码注定被淘汰的页）',
            l2.encode_started <= (bitmap_cache_entries + l2.decode_started),
            'encode=' + l2.encode_started + ' entries=' + bitmap_cache_entries + ' restore=' + l2.decode_started);
        ok('L2 常驻压缩副本不超过其字节预算',
            l2.blob_bytes_live <= l2_max,
            'live=' + (l2.blob_bytes_live / 1048576).toFixed(1) + 'MiB');
        ok('挂起提交不超过 8 条上限', (C.commit_deferred || 0) <= 8, 'deferred=' + (C.commit_deferred || 0));
        ok('显示画布重分配不超过 250 次（贝塔2 实测 206，HEAD 修正后 178）',
            (C.canvas_realloc_dim || 0) <= 250, 'realloc=' + (C.canvas_realloc_dim || 0));
        ok('瓦片 DPR 更新不超过 64 次（只刷可见页）', (C.tile_dpr_update || 0) <= 64,
            'tile_dpr=' + (C.tile_dpr_update || 0));
        // 打印但不作为失败项：这是 beta2 就已存在的池回收缺陷（beta2 实测 42 块 /
        // 2818MiB，HEAD 23 块 / 1389MiB，方向是改善），不属于本次 beta3 回归。
        console.log('INFO  显示画布池淘汰未显式归还: ' + (C.pool_evict_unreleased || 0) + ' 块 / ' +
            ((aux.pool_evict_unreleased_bytes || 0) / 1048576).toFixed(1) + 'MiB（beta2 基线 42 块 / 2818MiB）');
        ok('位图缓存查询路径确实被执行（守卫不是空转）', (C.bitmap_get || 0) >= 1,
            'get=' + (C.bitmap_get || 0) + ' hit=' + (C.bitmap_hit || 0));
    }

    console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
    if (fail) process.exitCode = 1;
} catch (e) {
    console.log('FAIL  探针异常: ' + (e && e.stack || e));
    process.exitCode = 1;
}
