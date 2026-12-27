/**
 * scroll-stress-4k-framebuffer.mjs —— 4K 视口快速滑动 60 页的帧缓冲/内存压力探针
 *
 * 症状（真机）：4K 窗口里快速滑动超过 50 页后整个窗口黑屏（v0.7.5beta3 比 beta2 重）。
 * 黑屏在 Chromium 里通常不是异常，而是「画布/纹理申请失败或 GPU 进程内存耗尽」的
 * 静默结果——控制台干净、页面还在，只是不再有可见输出。所以本探针不测「有没有抛错」，
 * 而是把真实的 DocumentReaderManager（render / pages-render / cache / layout / perf，
 * 含真实 TileRenderer、显示画布池、位图 L1/L2、挂起提交账本）装进沙箱，
 * 在 4K 视口下执行一次**真实的快速滑动**，逐帧记录所有存活画布/位图的字节数：
 *
 *   - 任何画布/位图不超物理上限（单边 16384、面积 2^28）；
 *   - 存活画布字节、L1+L2+池+挂起+在途位图的峰值有界（从实例参数推导的硬上限）；
 *   - L2 不同时持有 blob 与解码后的整页位图两份（解码位图用完即关）；
 *   - 无随滚动页数增长的无界项：滑过 60 页后的峰值相对 10 页只允许再涨一页；
 *   - 停稳后各结构回到预算内；关闭后全部归零。
 *
 * 4K 专项（2026-12-18 内存结构轮）：
 *   - 批注瓦片懒分配：4K 页整网格 78.3MiB，实际只占命中笔迹的块（≤ 一页的 1/20）；
 *   - 多图页渲染的存活画布增量 ≤ 显示画布 + 临时画布 + 一页瓦片；
 *   - 显示画布池在 4K 下的尺寸桶命中与「最小者先出」（整页不被占位挤掉）；
 *   - 亚 1x 位图不进 L2（停稳后的目标 DPR 恒 ≥ 1，副本永远匹配不上）。
 *
 * 只 mock 沙箱外的东西：pdf.js 页对象（每页 50 个图片 XObject）、渲染线程宿主
 * （按参数返回精确尺寸位图）、假时钟、假 DOM 测量。L2 的编解码是真实的「压缩副本」
 * 语义：blob 只记录压缩后字节数，解码产出整页位图并计入存活位图账本。
 *
 * 用法：node tests/scroll-stress-4k-framebuffer.mjs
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
 * 固定场景参数
 * ══════════════════════════════════════════════════════════════════════════ */
const VIEW_W = 3840;                  // 4K UHD CSS 视口（DPR 1）
const VIEW_H = 2160;
const DISPLAY_DPR = 1;
const ASPECT = 595 / 842;              // A4 竖版
const BASE_W = VIEW_W - 32;            // 与 _get_page_base_width 一致
const BASE_H = Math.round(BASE_W / ASPECT);
const PAGE_COUNT = 160;               // > DOM_VIRTUALIZE_MIN_PAGES：强制虚拟化
const ACTIVE_PAGE = 20;
const IMAGES_PER_PAGE = 50;            // 每页 50 个图片 XObject（多图页）
const STROKES_PER_PAGE = 2;            // 有笔迹的页才会真正建瓦片网格
const SCROLL_PAGES = 60;               // 快速滑动 60 页
const EARLY_MARK = 10;                 // 10 页处的早期峰值（用于证明不随页数增长）
const FRAMES_PER_PAGE = 2;             // 每两帧滑过一页 = 快速滑动
const FRAME_MS = 16.7;

const page_w = (css_w, dpr) => Math.ceil(css_w * dpr);
const page_h = (css_w, dpr) => Math.ceil(Math.ceil(css_w * dpr) / ASPECT);
const PAGE_BYTES = page_w(BASE_W, 1) * page_h(BASE_W, 1) * 4;

/* 真实 Chromium 的帧缓冲硬上限（探针的「真实画布」按此行为执行） */
const MAX_CANVAS_DIM = 16384;
const MAX_CANVAS_PIXELS = 268435456;   // 2^28

/* ══════════════════════════════════════════════════════════════════════════
 * 汇总
 * ══════════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want, extra = '') {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want), extra);
}
const tick = () => new Promise((r) => setImmediate(r));
const MiB = (n) => (n / 1048576).toFixed(1);

/* ══════════════════════════════════════════════════════════════════════════
 * 源码常量（从源码解析，不在探针里重抄）
 * ══════════════════════════════════════════════════════════════════════════ */
function read_number_const(name) {
    const re = new RegExp('(?:^|\\n)(?:export )?const ' + name + ' = ([^;]+);');
    const m = re.exec(RAW);
    if (!m) throw new Error('从源码解析不到常量 ' + name);
    const expr = m[1].trim();
    if (!/^[0-9\s*+().\/-]+$/.test(expr)) throw new Error('常量表达式不可安全求值: ' + expr);
    return Number(new Function('"use strict"; return (' + expr + ');')());
}
const DOM_VIRTUALIZE_MIN_PAGES = read_number_const('DOM_VIRTUALIZE_MIN_PAGES');
const BITMAP_L2_MAX_SOURCE_BYTES = read_number_const('BITMAP_L2_MAX_SOURCE_BYTES');
// 冷备的字节上限已从模块常量搬进性能档位表（display_canvas_spill_bytes），
// 生效值就是实例字段 _display_canvas_spill_max_bytes（由 apply_perf_tier 写入），
// 运行时读取它比在探针里重抄一份档位表更可靠。条数上限仍是模块常量。
const DISPLAY_CANVAS_SPILL_MAX_COUNT = read_number_const('DISPLAY_CANVAS_SPILL_MAX_COUNT');
if (!(PAGE_COUNT > DOM_VIRTUALIZE_MIN_PAGES)) throw new Error('固定文档必须大于虚拟化阈值');

/* ══════════════════════════════════════════════════════════════════════════
 * 假时钟 / 假定时器 / 假 rAF / 假 rIC
 * ══════════════════════════════════════════════════════════════════════════ */
function make_env() {
    const env = {
        now: 1000, timerSeq: 0, timers: [],
        traceCanvas: process.env.TRACE_CANVAS === '1',
        violations: [], blackCanvases: 0,
        imageDraws: 0, pageRenders: 0, workerRenders: 0, workerDelivered: 0,
        encodeQueue: [], decodeQueue: [], deferEncode: false, deferDecode: false,
        encodes: [], decodes: [],
        encodeCanvasWhilePaused: 0, snapshotWhilePaused: 0,
        liveBitmaps: new Set(), liveBitmapBytes: 0,
        peakLiveBitmapBytes: 0, peakDecodedBitmapBytes: 0, decodedBitmapBytes: 0,
        liveCanvasBytes: 0, peakLiveCanvasBytes: 0, peakCanvasPixels: 0,
        canvases: [], consoleErrors: [], offscreens: 0,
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

/* ══════════════════════════════════════════════════════════════════════════
 * 计数型「真实画布 / 位图」：执行 Chromium 的帧缓冲硬上限并累计存活字节
 * ══════════════════════════════════════════════════════════════════════════ */
function check_framebuffer(env, kind, role, w, h, onViolation) {
    if (!(w > 0) || !(h > 0)) return false;
    const px = w * h;
    if (kind === 'canvas') env.peakCanvasPixels = Math.max(env.peakCanvasPixels, px);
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
        drawImage(src, ...rest) {
            if (src && src.tag === 'image-xobject') env.imageDraws++;
        },
        set fillStyle(v) {}, get fillStyle() { return '#000'; },
        set strokeStyle(v) {}, set lineWidth(v) {}, set lineCap(v) {}, set lineJoin(v) {},
        set globalAlpha(v) {}, get globalAlpha() { return 1; },
        set imageSmoothingEnabled(v) {}, get imageSmoothingEnabled() { return false; },
    };
    // 未知的 2D 上下文方法一律按无操作处理（本探针只关心内存与尺寸语义）。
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
        // 本探针的画布是 2D 上下文：其它上下文类型如实返回 null，
        // 否则 Proxy 的「未知方法一律无操作」会把 bitmaprenderer 也伪装成可用。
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
            env.liveCanvasBytes += (v - w) * (h || 0) * 4;
            w = v;
            env.peakLiveCanvasBytes = Math.max(env.peakLiveCanvasBytes, env.liveCanvasBytes);
            if (check_framebuffer(env, 'canvas', role + ':width', w, h || 1, () => { c.__limitHit = true; c.__black = true; env.blackCanvases++; })) c.__black = true;
        },
        get height() { return h; },
        set height(v) {
            v = Math.max(0, Math.round(v) || 0);
            env.liveCanvasBytes += (v - h) * (w || 0) * 4;
            h = v;
            env.peakLiveCanvasBytes = Math.max(env.peakLiveCanvasBytes, env.liveCanvasBytes);
            if (check_framebuffer(env, 'canvas', role + ':height', w || 1, h, () => { c.__limitHit = true; c.__black = true; env.blackCanvases++; })) c.__black = true;
        },
        get backingBytes() { return w * h * 4; },
    };
    if (env.traceCanvas) c.__stack = new Error().stack;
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
        env.peakLiveBitmapBytes = Math.max(env.peakLiveBitmapBytes, env.liveBitmapBytes);
        if (tag === 'decoded') {
            env.decodedBitmapBytes += w * h * 4;
            env.peakDecodedBitmapBytes = Math.max(env.peakDecodedBitmapBytes, env.decodedBitmapBytes);
        }
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.env.liveBitmaps.delete(this);
        this.env.liveBitmapBytes -= this.width * this.height * 4;
        if (this.tag === 'decoded') this.env.decodedBitmapBytes -= this.width * this.height * 4;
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
        env.offscreens++;
        // 编码画布本身就是一整页：运动期若仍分配它，内存尖峰与 CPU 编码都会回到手势帧里。
        if (env.readerRef?._dr_renders_paused()) env.encodeCanvasWhilePaused++;
        env.offscreenPixels = Math.max(env.offscreenPixels || 0, this.width * this.height);
    }
    getContext() {
        const self = this;
        return {
            setTransform() {},
            drawImage(src, x, y) {
                if (x !== 0 || y !== 0) throw new Error('L2 必须 1:1 绘制');
                if (src.width !== self.width || src.height !== self.height) {
                    throw new Error('L2 画布尺寸与位图不一致: ' + self.width + 'x' + self.height + ' vs ' + src.width + 'x' + src.height);
                }
            },
        };
    }
    convertToBlob(opts) {
        const type = opts?.type || '';
        this.env.encodes.push({ type, w: this.width, h: this.height });
        // 1/8 保守压缩比：4K 整页 78MiB → ~10MiB。存不存得下由 L2 预算决定。
        const blob = {
            __blob: true, type, width: this.width, height: this.height,
            size: Math.max(1, Math.ceil(this.width * this.height * 4 / 8)),
        };
        if (this.env.deferEncode) return new Promise((res) => this.env.encodeQueue.push({ blob, resolve: res }));
        return Promise.resolve(blob);
    }
}

function create_image_bitmap(env) {
    return (src) => {
        if (src && src.__blob) {
            env.decodes.push(src.size);
            const bm = new ImageBitmapMock(env, src.width, src.height, 'decoded');
            if (env.deferDecode) return new Promise((res) => env.decodeQueue.push({ bm, resolve: res }));
            return Promise.resolve(bm);
        }
        // 画布快照（离场留档）：GPU→CPU 同步回读，运动期不应发生。
        if (env.readerRef?._dr_renders_paused()) env.snapshotWhilePaused++;
        return Promise.resolve(new ImageBitmapMock(env, src?.width || 0, src?.height || 0, 'snapshot'));
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 计数型 DOM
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
        appendChild(c) { if (env.domLog && c?.tagName === 'CANVAS') env.domLog.push(`el${el.__id}.append ${c.__id}:${c.width}x${c.height}`); c.parentNode = el; el.children.push(c); return c; },
        prepend(c) { if (env.domLog && c?.tagName === 'CANVAS') env.domLog.push(`el${el.__id}.prepend ${c.__id}:${c.width}x${c.height}`); c.parentNode = el; el.children.unshift(c); return c; },
        insertBefore(c) { return el.appendChild(c); },
        replaceChild(n, o) {
            if (env.domLog && (n?.tagName === 'CANVAS' || o?.tagName === 'CANVAS')) {
                env.domLog.push(`el${el.__id}.replace ${o?.__id}:${o?.width}x${o?.height} -> ${n?.__id}:${n?.width}x${n?.height} idx=${el.children.indexOf(o)}`);
            }
            const i = el.children.indexOf(o);
            if (i >= 0) el.children[i] = n;
            o.parentNode = null; n.parentNode = el;
            return o;
        },
        removeChild(c) {
            if (env.domLog && c?.tagName === 'CANVAS') env.domLog.push(`el${el.__id}.remove ${c.__id}:${c.width}x${c.height}`);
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
            // 与真实 wrapper transform 同语义：视觉位置 = dr_canvas_y + 内容 top × 缩放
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
 * 沙箱装载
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

function make_world(env, opts = {}) {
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
    Object.defineProperty(wrapper, 'scrollHeight', { get() { return PAGE_COUNT * (BASE_H + 16); } });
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
        // 本探针考察的正是 L2 与显示画布冷备：两者都是默认关闭的开发者实验
        // 开关，不打开的话 _bitmap_l2_capture / _spill_display_canvas 首行就短路，
        // 相关断言全部变成永真。apply_perf_tier 据此下发档位预算。
        __devL2BitmapCache: true,
        __devCanvasSpill: true,
        main_invalidate_stroke_geometry_caches: () => {},
        main_fetch_visible_rect: () => ({ x: 0, y: 0, width: VIEW_W, height: VIEW_H }),
        main_render_strokes_to_context: () => {},
        main_reset_context_state: () => {},
        // 四叉树只做「持有笔画」的容器：本探针不测命中判定，只测内存结构。
        // 但 query 必须按矩形过滤（与真实 StrokeQuadTree 同语义）：无条件返回全部
        // 笔画会让每一块瓦片都被判成「有内容」，懒分配的收益被探针自己吃掉。
        StrokeQuadTree: class {
            constructor(b) { this.boundary = b; this.items = []; }
            build(items) { this.items = [...(items || [])]; }
            insert(s) { this.items.push(s); }
            query(r) {
                return new Set(this.items.filter((s) => s.bounds.minX <= r.x + r.width && s.bounds.maxX >= r.x
                    && s.bounds.minY <= r.y + r.height && s.bounds.maxY >= r.y));
            }
            clear() { this.items = []; }
        },
    };
    const performanceMock = { now: () => env.now, memory: undefined };

    // 真实 TileRenderer（canvas 模块）先装好：它只在使用时读
    // window.ResolutionController，所以可以先建实例、稍后由阅读器源码里的
    // 单例覆盖。阅读器源码内部以 `TileRenderer` 全名引用它（与真实页面一致）。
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
    if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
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
    const ResolutionController = windowMock.ResolutionController;
    env.readerRef = reader;

    // 页数据：多图页（渲染 mock 里画 50 个图片 XObject），带少量笔迹以初始化瓦片层
    const pages = [];
    const sharedImage = new ImageBitmapMock(env, 512, 512, 'image-xobject');
    sharedImage.__fixture = true;
    for (let i = 0; i < PAGE_COUNT; i++) {
        const pd = {
            index: i, page_num: i + 1, aspect_ratio: ASPECT,
            page_width: 595, page_height: 842,
            page_element: null, _img_el: null, render_mode: 'pdfjs', loaded: true,
            stroke_history: Array.from({ length: STROKES_PER_PAGE }, (_, k) => ({
                type: 'draw', color: '#123456', lineWidth: 2,
                points: [
                    { fromX: 10 + k * 40, fromY: 10, toX: 60 + k * 40, toY: 80 },
                    { fromX: 60 + k * 40, fromY: 80, toX: 120 + k * 40, toY: 30 },
                ],
                bounds: { minX: 10 + k * 40, minY: 10, maxX: 120 + k * 40, maxY: 80 },
                storedWidths: [2],
            })),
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
        if (Math.abs(i - ACTIVE_PAGE) <= 6) {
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
        current_index: ACTIVE_PAGE,
        get_current_page: () => pages[ACTIVE_PAGE],
        get_page_count: () => PAGE_COUNT,
        // 与真实 DocumentReaderPageManager.destroy 同口径：逐页归还 pdf_canvas。
        destroy() {
            for (const page of this.pages_list) {
                if (page.pdf_canvas) {
                    page.pdf_canvas.width = 0;
                    page.pdf_canvas.height = 0;
                }
                page.pdf_canvas = null;
            }
            this.pages_list = [];
        },
    };

    reader._scroll_container = container;
    reader._zoom_wrapper = wrapper;

    // pdf.js 文档：每页 50 个图片 XObject 画进同一块页画布（多图页）
    const pdfDoc = {
        getPage: async () => ({
            rotate: 0,
            getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
            render({ canvasContext }) {
                env.pageRenders++;
                for (let k = 0; k < IMAGES_PER_PAGE; k++) canvasContext.drawImage(sharedImage, 0, 0);
                return { promise: Promise.resolve(), cancel() {} };
            },
            cleanup() {},
        }),
        cleanup() {},
    };
    const folder = { pdfDoc, docNumber: 1, pages: Array.from({ length: PAGE_COUNT }, () => ({})) };
    reader._active_folder = folder;
    reader.folder_index = 0;

    // 渲染线程宿主（沙箱外）：按请求参数返回精确尺寸位图；在途位图即真实内存
    const host = {
        available: true, max_inflight: 2, calls: [], inflight: new Map(), peakInflight: 0,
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
            env.workerRenders++;
            const rec = { pageNum, cssW, dpr, isPrerender };
            rec.promise = (async () => {
                await tick();
                host.inflight.delete(pageNum);
                const w = page_w(cssW, dpr), h = page_h(cssW, dpr);
                const bitmap = new ImageBitmapMock(env, w, h, 'worker');
                env.workerDelivered++;
                return { bitmap, width: w, height: h, pageW: 595, pageH: 842 };
            })();
            rec.promise.catch(() => {});
            host.inflight.set(pageNum, rec);
            host.peakInflight = Math.max(host.peakInflight, host.inflight.size);
            return rec.promise;
        },
    };
    reader._render_host = host;
    reader._ensure_render_host = async () => (host.available ? host : null);

    // 初始化（与 framebuffer-stress-8k-reader 同一字段集）
    reader.apply_perf_tier('balanced');
    // L2 现在只在高内存模式下启用；本探针专门验证 L2 编解码与峰值，
    // 单独把它打开到旧默认值（48MB），其余预算保持 balanced 基线。
    reader._bitmap_l2_max_bytes = 48 * 1024 * 1024;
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
    reader._dr_nav_dir = 1;
    reader.is_open = true;
    reader.dr_scale = 1;
    reader.dr_cached_inv_scale = 1;
    reader.dr_canvas_x = 0;
    reader.dr_canvas_y = VIEW_H / 2 - ((ACTIVE_PAGE * (BASE_H + 16) + 16) + BASE_H / 2);
    reader.dr_min_scale = 0.1;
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

    const commits = [];
    const realCommit = reader._pdf_commit_render_result.bind(reader);
    reader._pdf_commit_render_result = function (page_index, page_data, source, src_w, src_h,
        css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder = false) {
        const out = realCommit(page_index, page_data, source, src_w, src_h,
            css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder);
        if (out) {
            commits.push({
                page: page_index, w: src_w, h: src_h, css_w, dpr: target_dpr,
                prerender: !!is_prerender, placeholder: !!is_placeholder, cacheable: !!cacheable,
            });
            env.commitCount = (env.commitCount || 0) + 1;
        }
        return out;
    };

    return {
        env, reader, pages, host, pdfDoc, folder, commits,
        ResolutionController, sharedImage, windowMock,
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 快照与审计
 * ══════════════════════════════════════════════════════════════════════════ */
function structure_bytes(r) {
    let l1 = 0;
    for (const e of r._page_bitmap_cache.values()) l1 += e.bytes;
    let l2 = 0;
    for (const e of r._page_bitmap_l2.values()) l2 += e.bytes;
    let pool = 0;
    for (const c of r._display_canvas_pool) pool += c.width * c.height * 4;
    let temp = 0;
    for (const c of r._canvas_pool) temp += c.width * c.height * 4;
    let spill = 0;
    for (const c of r._display_canvas_spill || []) spill += c.width * c.height * 4;
    let pageCanvas = 0;
    for (const pd of r.page_manager.pages_list) {
        if (pd?.pdf_canvas) pageCanvas += pd.pdf_canvas.width * pd.pdf_canvas.height * 4;
    }
    let tiles = 0;
    for (const pd of r.page_manager.pages_list) {
        if (pd?.tile_renderer?.estimate_bytes) tiles += pd.tile_renderer.estimate_bytes();
    }
    return {
        l1, l2, pool, temp, pageCanvas, tiles, spill,
        deferred: r._dr_deferred_commit_bytes(),
    };
}

function make_meter(w) {
    const m = {
        peak: { l1: 0, l2: 0, pool: 0, temp: 0, pageCanvas: 0, tiles: 0, deferred: 0, liveBitmap: 0, liveCanvas: 0, spill: 0 },
        peakTotal: 0, peakTotalAt: 0, at10: null, frames: 0,
        sample() {
            const s = structure_bytes(w.reader);
            s.liveBitmap = w.env.liveBitmapBytes;
            s.liveCanvas = w.env.liveCanvasBytes;
            for (const k of Object.keys(m.peak)) m.peak[k] = Math.max(m.peak[k], s[k]);
            const total = s.l1 + s.l2 + s.pool + s.temp + s.pageCanvas + s.tiles + s.deferred + s.spill;
            if (total > m.peakTotal) { m.peakTotal = total; m.peakTotalAt = w.env.now; }
            m.frames++;
            return s;
        },
    };
    return m;
}

/* ══════════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    const env = make_env();
    const w = make_world(env);
    const r = w.reader;
    // 冷备字节上限来自性能档位表（display_canvas_spill_bytes），实例字段即生效值。
    const spillCapBytes = r._display_canvas_spill_max_bytes;
    ok('开发者实验开关打开后冷备有字节预算（守卫不是空转）', spillCapBytes > 0, MiB(spillCapBytes) + ' MiB');
    if (env.traceCanvas) {
        env.domLog = [];
        const realAcquire = r._acquire_display_canvas.bind(r);
        r._acquire_display_canvas = (ww, hh) => { const c = realAcquire(ww, hh); env.domLog.push(`acquire ${c.__id}:${ww}x${hh}`); return c; };
        const realRelease = r._release_display_canvas.bind(r);
        r._release_display_canvas = (c) => { env.domLog.push(`release ${c?.__id}:${c?.width}x${c?.height}`); return realRelease(c); };
    }

    const fullW = page_w(BASE_W, 1), fullH = page_h(BASE_W, 1);
    const pageBytes = fullW * fullH * 4;
    console.log(`4K 视口 ${VIEW_W}x${VIEW_H} @DPR${DISPLAY_DPR}；页位图 ${fullW}x${fullH} = ${MiB(pageBytes)} MiB`);
    console.log(`L1 ${MiB(r._bitmap_cache_max_bytes)} MiB，L2 ${MiB(r._bitmap_l2_max_bytes)} MiB，` +
        `池 ${MiB(r._display_canvas_pool_max_bytes)} MiB，挂起上限 ${MiB(r._dr_deferred_cap_bytes())} MiB，` +
        `瓦片预算 ${MiB(r._canvas_budget_bytes)} MiB`);

    // 先让首屏真正渲染一页，建立基准（打开文档的那一帧）
    await r._on_page_visible(ACTIVE_PAGE);
    await env.advance(400);
    // 滑动阶段从零开始计量（首屏打开成本不属于「滑动」）
    const meter = make_meter(w);
    env.peakLiveBitmapBytes = env.liveBitmapBytes;
    env.peakLiveCanvasBytes = env.liveCanvasBytes;

    // ── 快速滑动：每两帧一页，共 60 页 ─────────────────────────────────
    const activeBefore = r.active_page_index;
    const stepPerFrame = Math.round(BASE_H / FRAMES_PER_PAGE);
    const meter10 = make_meter(w);   // 10 页处的独立测量器：之后的增长与它比
    let peakAt10 = null;
    const frames = SCROLL_PAGES * FRAMES_PER_PAGE;
    for (let f = 0; f < frames; f++) {
        env.now += FRAME_MS;
        r._dr_mark_render_gesture();
        r.dr_canvas_y -= stepPerFrame;
        r._dr_update_move_bound();
        r._dr_update_canvas_position();
        r._dr_sync_transform_schedule(r.dr_canvas_x, r.dr_canvas_y, r.dr_scale);
        r._check_page_visibility();
        meter.sample();
        if (f < EARLY_MARK * FRAMES_PER_PAGE) meter10.sample();
        if (f === EARLY_MARK * FRAMES_PER_PAGE - 1) {
            peakAt10 = {
                total: meter10.peakTotal,
                liveBitmap: meter10.peak.liveBitmap,
                liveCanvas: meter10.peak.liveCanvas,
                l1: meter10.peak.l1, l2: meter10.peak.l2, pool: meter10.peak.pool,
                deferred: meter10.peak.deferred, tiles: meter10.peak.tiles, spill: meter10.peak.spill,
            };
        }
        await env.advance(FRAME_MS);
        meter.sample();
    }
    const activeAfter = r.active_page_index;
    ok('快速滑动确实推进了活动页（≥ 50 页）', activeAfter - activeBefore >= 50,
        `${activeBefore} → ${activeAfter}`);

    // ── L2 编码：运动期暂停，只保留已有条目；停稳后恢复 ────────────────
    // 用小块位图（4K 整页已按源上限被正确跳过，见下方断言），只考察暂停语义。
    {
        const near = Math.min(PAGE_COUNT - 2, r.active_page_index + 1);
        const small = () => new ImageBitmapMock(env, 512, 512, 'seed');
        r._bitmap_l2_put(near, { size: 1 << 20, __blob: true, width: 512, height: 512 },
            BASE_W, 1, 512, 512, r.page_manager, true);
        const keptBefore = r._page_bitmap_l2.size;
        const offBefore = env.offscreens;
        r._dr_mark_render_gesture();          // 仍在手势窗口内
        ok('前提：此刻处于手势暂停窗口', r._dr_renders_paused());
        // L2 门控看的是 _dr_motion_active（连续运动），不是 _dr_renders_paused：
        // 前提不成立时下面的“运动期不编码”断言永远绿，变异也就永远抓不到。
        ok('前提：此刻处于连续运动中', r._dr_motion_active() === true);
        const seed1 = small();
        r._bitmap_l2_capture(near + 1, {
            bitmap: seed1, css_w: BASE_W, dpr: 1, placeholder: false, seen: true,
        });
        seed1.close();                        // 探针自建夹具：编码已同步 drawImage 完
        await env.advance(20);
        eq('运动期不发起 L2 编码（不分配编码画布）', env.offscreens, offBefore);
        eq('运动期不丢弃已有 L2 条目（暂停 ≠ 放弃）', r._page_bitmap_l2.size, keptBefore);
        await env.advance(300);               // 静默窗口过期
        const seed2 = small();
        r._bitmap_l2_capture(near + 1, {
            bitmap: seed2, css_w: BASE_W, dpr: 1, placeholder: false, seen: true,
        });
        seed2.close();
        await env.advance(20);
        ok('停稳后 L2 编码恢复（暂停不是关闭）', env.offscreens > offBefore,
            `offscreens ${offBefore} → ${env.offscreens}`);
        // 4K 整页超过 L2 预算：编码画布（=整页）不得分配。
        const huge = new ImageBitmapMock(env, fullW, fullH, 'huge');
        const offBeforeHuge = env.offscreens;
        r._bitmap_l2_capture(near + 2, {
            bitmap: huge, css_w: BASE_W, dpr: 1, placeholder: false, seen: true,
        });
        huge.close();
        await env.advance(20);
        eq('4K 整页超过 L2 预算：不建编码画布', env.offscreens, offBeforeHuge);
        // 亚 1x 的运动位图：停稳后的目标 DPR 恒 ≥ 1，副本永远匹配不上，不该编码。
        const sub = new ImageBitmapMock(env, 512, 512, 'seed');
        const offBeforeSub = env.offscreens;
        r._bitmap_l2_capture(near + 3, {
            bitmap: sub, css_w: BASE_W, dpr: 0.75, placeholder: false, seen: true,
        });
        sub.close();
        await env.advance(20);
        eq('亚 1x 位图不进 L2（回访参数必然不匹配）', env.offscreens, offBeforeSub);

        // 两道门控分别保护，避免只测到其中一道：
        // 1) 惯性期：motion_active=true 但手势暂停窗口已过期（paused=false）。
        r._render_pause_until = 0;
        r._dr_momentum_active = true;
        // 惯性滑行已跨到其它页：跨页标记置位，缓存暂停（同页滑行不暂停）。
        r._dr_scroll_crossed_page = true;
        ok('前提：惯性期 renders_paused=false 但 motion=true',
            !r._dr_renders_paused() && r._dr_motion_active() === true);
        const offMomentum = env.offscreens;
        const seedM = small();
        r._bitmap_l2_capture(near + 4, {
            bitmap: seedM, css_w: BASE_W, dpr: 1, placeholder: false, seen: true,
        });
        seedM.close();
        await env.advance(20);
        eq('惯性期同样不发起 L2 编码（按 motion 判定）', env.offscreens, offMomentum);
        r._dr_momentum_active = false;
        r._dr_scroll_crossed_page = false;
    }
    const peakAt60 = {
        total: meter.peakTotal,
        liveBitmap: meter.peak.liveBitmap,
        liveCanvas: meter.peak.liveCanvas,
        l1: meter.peak.l1, l2: meter.peak.l2, pool: meter.peak.pool,
        deferred: meter.peak.deferred, tiles: meter.peak.tiles, spill: meter.peak.spill,
    };

    // ── 停稳：让恢复补扫、挂起回贴、回收、L2 编码全部结算 ──────────────
    for (let t = 0; t < 4000; t += 100) {
        if (t % 200 === 0) r._check_page_visibility();
        await env.advance(100);
        meter.sample();
    }
    const settled = structure_bytes(r);
    const settledLive = { bitmap: env.liveBitmapBytes, canvas: env.liveCanvasBytes };

    // 没有任何 reader 结构持有的存活画布（游离 backing store）：
    // 池 / 页画布 / 瓦片层 / 底图缓存 / 两个瓦片池之外还有非零 backing 的，
    // 就是「只丢了引用、没释放显存」的块。
    const orphanCanvasBytes = (() => {
        const owned = new Set();
        for (const c of r._display_canvas_pool) owned.add(c);
        for (const c of r._display_canvas_spill || []) owned.add(c);
        for (const c of r._canvas_pool) owned.add(c);
        for (const pd of w.pages) {
            if (pd.pdf_canvas) owned.add(pd.pdf_canvas);
            const tr = pd.tile_renderer;
            if (!tr) continue;
            for (const info of tr.tileInfos || []) if (info.canvas) owned.add(info.canvas);
            for (const e of tr._baseCaches?.values?.() || []) if (e?.canvas) owned.add(e.canvas);
            for (const c of tr._snapshotPool || []) owned.add(c);
            for (const c of tr._offscreen_pool || []) owned.add(c);
        }
        // 300×150 的 pdf.js 默认画布没有有效 backing store，不计。
        return env.canvases
            .filter((c) => c.width * c.height > 300 * 150 && !owned.has(c))
            .reduce((n, c) => n + c.width * c.height * 4, 0);
    })();

    // ── 主线程 pdf.js 路径：多图页渲染 + 临时画布池（必须在 L2 回访之前：
    //    L2 命中会直接回贴，主线程栅格化路径就整段不执行） ─────────────
    let mainThreadRenders = 0;
    let multiImageCanvasPeakDelta = 0;
    {
        // 隔离：停稳后 L1 驱逐已把部分页编码进 L2，回访会直接解码回贴而绕过
        // 主线程路径。这里按「换档/重开」的既有语义清空 L2，只为主线程路径
        // 取证；后面的 L2 回访段会重新放入副本。
        r._bitmap_l2_clear();
        const rendersBefore = env.pageRenders;
        const liveBefore = env.liveCanvasBytes;
        let liveMax = liveBefore;
        w.host.available = false;
        for (let k = 0; k < 3; k++) {
            r.dr_canvas_y -= BASE_H;
            r._dr_update_move_bound();
            r._dr_update_canvas_position();
            r._dr_sync_transform(true);       // 冲量：不续期手势窗口，主线程渲染不被挂起
            r._check_page_visibility();
            await env.advance(400);
            liveMax = Math.max(liveMax, env.liveCanvasBytes);
            if (process.env.K4_DEBUG) {
                const pd = w.pages[r.active_page_index];
                console.log(`  [主线程 ${k}] active=${r.active_page_index} paused=${r._dr_renders_paused()} ` +
                    `css=${pd?.pdf_render_css_width} dpr=${pd?.pdf_render_dpr} promise=${!!pd?.pdf_render_promise} ` +
                    `pending=${r._dr_has_pending_commit(r.active_page_index)} inflight=${r._render_in_flight} ` +
                    `renders=${env.pageRenders}`);
            }
        }
        w.host.available = true;
        mainThreadRenders = env.pageRenders - rendersBefore;
        multiImageCanvasPeakDelta = liveMax - liveBefore;
    }
    // 清晰度守卫只看真实渲染路径的提交；后面的定点段用人工小位图，不在其列。
    const sharpCommits = w.commits.slice();

    /* ── L2 回访：先放几份压缩副本，再往回滑，断言走真实解码回贴 ──────── */
    let l2Decodes = 0;
    let decodedIntoL1 = 0;
    {
        const back = 8;
        const base = Math.max(0, r.active_page_index - back);
        for (let k = 0; k < 4; k++) {
            const idx = base + k;
            r._bitmap_l2_put(idx, { size: Math.ceil(pageBytes / 8), __blob: true, width: fullW, height: fullH },
                BASE_W, 1, fullW, fullH, r.page_manager, true);
        }
        const decodesBefore = env.decodes.length;
        let lookupHits = 0, restoreCalls = 0;
        const realLookup = r._bitmap_l2_lookup.bind(r);
        r._bitmap_l2_lookup = (...a) => { const e = realLookup(...a); if (e) lookupHits++; return e; };
        const realRestore = r._bitmap_l2_restore.bind(r);
        r._bitmap_l2_restore = (...a) => { restoreCalls++; return realRestore(...a); };
        const realPut = r._bitmap_cache_put.bind(r);
        r._bitmap_cache_put = (pi, bmp, ...rest) => {
            if (bmp?.tag === 'decoded') decodedIntoL1++;
            return realPut(pi, bmp, ...rest);
        };
        for (let k = 0; k < 12; k++) {
            r.dr_canvas_y += Math.round(BASE_H / 2);
            r._dr_update_move_bound();
            r._dr_update_canvas_position();
            r._dr_sync_transform(true);   // 冲量位移：刷新 wrapper 位置缓存，不续期手势窗口
            r._check_page_visibility();
            if (process.env.K4_DEBUG && k % 4 === 0) {
                console.log(`  [L2 回访帧 ${k}] y=${Math.round(r.dr_canvas_y)} active=${r.active_page_index} ` +
                    `mb=${Math.round(r.dr_move_bound.min_y)}..${Math.round(r.dr_move_bound.max_y)} ` +
                    `prev=${[...(r._dr_prev_visible || [])].join(',')} tops75=${r._page_positions.tops[75]} h75=${r._page_positions.heights[75]} stale=${r._page_positions.stale}`);
            }
            await env.advance(250);
        }
        r._bitmap_cache_put = realPut;
        r._bitmap_l2_lookup = realLookup;
        r._bitmap_l2_restore = realRestore;
        l2Decodes = env.decodes.length - decodesBefore;
        if (process.env.K4_DEBUG) {
            console.log(`  [L2 回访] active=${r.active_page_index} base=${base} hits=${lookupHits} restores=${restoreCalls} ` +
                `decodes=${l2Decodes} paused=${r._dr_renders_paused()} l2size=${r._page_bitmap_l2.size}`);
        }
    }

    // ── 定点：两页同帧回访，解码并发必须按字节封顶（4K 一份就是整页） ────
    let decodePeak = null;
    {
        const a = 4, b = 5;
        const saved = [a, b].map((i) => ({ i, vis: w.pages[i].is_visible }));
        for (const i of [a, b]) {
            r._ensure_page_element(i);
            const pd = w.pages[i];
            pd.is_visible = true;
            pd.pdf_render_css_width = 0;
            pd.pdf_render_dpr = 0;
            pd.pdf_render_seq = 0;
            pd._dr_commit_pending = false;
            r._bitmap_l2_put(i, { size: 1 << 20, __blob: true, width: fullW, height: fullH },
                BASE_W, 1, fullW, fullH, r.page_manager, true);
        }
        const pkBefore = env.peakDecodedBitmapBytes;
        const decodesBefore = env.decodes.length;
        await Promise.all([
            r._render_pdf_page_direct(a, true),
            r._render_pdf_page_direct(b, true),
        ]);
        decodePeak = {
            before: pkBefore, after: env.peakDecodedBitmapBytes,
            decodes: env.decodes.length - decodesBefore,
            leftover: env.decodedBitmapBytes,
        };
        for (const s of saved) {
            w.pages[s.i].is_visible = s.vis;
            r._on_page_hidden(s.i);
        }
        await env.advance(300);
    }

    // ── 定点：预渲染页的 L2 回访不得把解码位图写进 L1 ──────────────────
    {
        const idx = 7;
        r._ensure_page_element(idx);
        const pd = w.pages[idx];
        pd.is_visible = false;
        pd.pdf_render_css_width = 0;
        pd.pdf_render_dpr = 0;
        pd.pdf_render_seq = 0;
        pd._dr_commit_pending = false;
        r._bitmap_l2_put(idx, { size: 1 << 20, __blob: true, width: fullW, height: fullH },
            BASE_W, 1, fullW, fullH, r.page_manager, true);
        const realPut = r._bitmap_cache_put.bind(r);
        r._bitmap_cache_put = (pi, bmp, ...rest) => {
            if (bmp?.tag === 'decoded') decodedIntoL1++;
            return realPut(pi, bmp, ...rest);
        };
        await r._render_pdf_page_direct(idx, true, true);   // 预渲染：不可见但允许提交
        r._bitmap_cache_put = realPut;
        r._release_pdf_page_render(idx);
    }

    // ── 定点：L2 预算加压（多份副本合计超预算，必须被淘汰） ─────────────
    {
        const each = Math.ceil(r._bitmap_l2_max_bytes / 3);
        for (let k = 0; k < 6; k++) {
            r._bitmap_l2_put(100 + k, { size: each, __blob: true, width: 8, height: 8 },
                BASE_W, 1, 8, 8, r.page_manager, true);
        }
        // 淘汰必须当场收敛，断言不能等到末尾：本块之后的挂起提交段会把
        // 12 份大位图压进纹理占用（挂起位图计入占用是 2026-12 的有意改动），
        // 占用过 90% 即触发纹理压力档 2 —— 它会整体 clear L2 并把上限压到 0。
        // 末尾的「L2 ≤ 预算」于是对加压结果失明，「L2 不按字节预算淘汰」
        // 变异曾被这样隐身（实测：加压后 138MiB/48MiB，末尾却 0 ≤ 预算）。
        // 断言名保留「L2 ≤ 预算」前缀：变异守卫按该模式匹配失败断言。
        ok('L2 ≤ 预算（加压块即时收敛）', r._bitmap_l2_bytes <= r._bitmap_l2_max_bytes,
            r._bitmap_l2_bytes + ' > ' + r._bitmap_l2_max_bytes);
    }

    // ── 定点：数量上限路径淘汰的画布同样显式归还 backing store ──────────
    let countCapReleased = null;
    {
        const savedPool = r._display_canvas_pool;
        const savedBytes = r._display_canvas_pool_bytes;
        r._display_canvas_pool = [];
        r._display_canvas_pool_bytes = 0;
        const made = [];
        for (let i = 0; i < r._display_canvas_pool_max_count; i++) {
            const c = make_canvas(env);
            c.width = 100;
            c.height = 100;
            r._release_display_canvas(c);
            made.push(c);
        }
        const smallest = made[0];
        const big = make_canvas(env);
        big.width = 1000;
        big.height = 1000;
        r._release_display_canvas(big);        // 池满且新块更大：淘汰最小块
        countCapReleased = {
            w: smallest.width, h: smallest.height,
            inSpill: (r._display_canvas_spill || []).includes(smallest),
        };
        // 还原：本段自建的画布全部归还
        for (const c of r._display_canvas_pool) { c.width = 0; c.height = 0; }
        r._display_canvas_pool = savedPool;
        r._display_canvas_pool_bytes = savedBytes;
    }

    // ── 定点：挂起提交表 + flush 快照的总持有量封顶 ──────────────────────
    let deferredHeld = null;
    {
        r._dr_mark_render_gesture();           // 手势期：flush 不会真正回贴
        r._dr_last_full_commit_at = env.now;
        const cap = r._dr_deferred_cap_bytes();
        const jobH = 1024;
        const jobW = Math.ceil(cap / 4 / 4 / jobH);
        const jobBytes = jobW * jobH * 4;
        const mkJob = (i) => {
            const idx = Math.min(PAGE_COUNT - 1, r.active_page_index + i);
            const pd = w.pages[idx];
            const bmp = new ImageBitmapMock(env, jobW, jobH, 'deferred');
            pd._dr_commit_pending = true;
            return {
                page_index: idx, page_data: pd, source: bmp,
                src_w: jobW, src_h: jobH, css_w: BASE_W, target_dpr: 1,
                my_seq: pd.pdf_render_seq, is_prerender: true, cacheable: true,
                is_placeholder: false,
            };
        };
        for (let i = 0; i < 4; i++) r._dr_defer_commit(mkJob(i));
        r._dr_flush_deferred_commits();        // 整表搬进快照
        const snapshotHeld = r._dr_flush_held_bytes;
        // 8 条新任务：若总账漏算快照，表自己就能填到 8 条（条数上限），
        // 合计 48MB；正确记账时每条都会被裁回 1 条，合计 ≤ 上限 + 一条。
        for (let i = 4; i < 12; i++) r._dr_defer_commit(mkJob(i));
        deferredHeld = {
            snapshot: snapshotHeld,
            total: r._dr_deferred_commit_bytes(),
            tableSize: r._deferred_commits.size,
            cap, jobBytes,
        };
        // 收尾：让快照在停稳后正常回贴/丢弃，不留挂起状态
        r._render_pause_until = 0;
        await env.advance(2500);
        r._dr_flush_deferred_commits();
        await env.advance(2500);
    }

    console.log('\n--- 滑动峰值（MiB） ---');
    for (const [k, label] of [
        ['total', '结构合计'], ['liveBitmap', '存活位图'], ['liveCanvas', '存活画布'],
        ['l1', 'L1'], ['l2', 'L2'], ['pool', '显示池'], ['spill', '冷备'], ['deferred', '挂起提交'], ['tiles', '瓦片层'],
    ]) {
        console.log(`  ${label.padEnd(10)} 10页后 ${MiB(peakAt10[k])}   60页后 ${MiB(peakAt60[k])}   增长 ${MiB(peakAt60[k] - peakAt10[k])}`);
    }
    console.log(`  停稳后 L1/L2/池/挂起/瓦片 = ${MiB(settled.l1)}/${MiB(settled.l2)}/${MiB(settled.pool)}/` +
        `${MiB(settled.deferred)}/${MiB(settled.tiles)} MiB；存活位图/画布 = ${MiB(settledLive.bitmap)}/${MiB(settledLive.canvas)} MiB`);
    if (process.env.K4_DEBUG) console.log('  峰值(字节): ' + JSON.stringify(peakAt60));

    /* ── 断言 ──────────────────────────────────────────────────────────── */

    // 1. 物理上限
    ok('任何画布/位图都不超物理上限（单边 16384、面积 2^28）', env.violations.length === 0,
        JSON.stringify(env.violations.slice(0, 4)));
    eq('黑画布数（超限被 Chromium 静默涂黑）', env.blackCanvases, 0);

    // 2. 各结构不超自己的上限（记账 == 内容求和）
    ok('L1 字节记账 == 条目求和', r._bitmap_cache_bytes === structure_bytes(r).l1);
    ok('L2 字节记账 == 条目求和', r._bitmap_l2_bytes === structure_bytes(r).l2);
    ok('显示池字节记账 == 池内容', r._display_canvas_pool_bytes === structure_bytes(r).pool);
    ok('L2 ≤ 预算', r._bitmap_l2_bytes <= r._bitmap_l2_max_bytes);
    ok('L1 ≤ max(预算, 一页)', r._bitmap_cache_bytes <= Math.max(r._bitmap_cache_max_bytes, pageBytes),
        r._bitmap_cache_bytes + ' > ' + Math.max(r._bitmap_cache_max_bytes, pageBytes));
    ok('显示池 ≤ max(预算, 一页)', r._display_canvas_pool_bytes <= Math.max(r._display_canvas_pool_max_bytes, pageBytes),
        r._display_canvas_pool_bytes + ' > ' + Math.max(r._display_canvas_pool_max_bytes, pageBytes));
    ok('挂起提交 ≤ 上限 + 一条', r._dr_deferred_commit_bytes() <= r._dr_deferred_cap_bytes() + pageBytes,
        r._dr_deferred_commit_bytes() + ' > ' + (r._dr_deferred_cap_bytes() + pageBytes));

    // 3. 无无界增长：60 页相对 10 页只允许再涨一页（L2 预热条目在早期已命中）
    const PAGE_ALLOWANCE = pageBytes;
    for (const k of ['total', 'liveBitmap', 'liveCanvas', 'l1', 'l2', 'pool', 'spill', 'deferred', 'tiles']) {
        ok(`峰值不随页数无界增长[${k}]：60 页峰值 ≤ 10 页峰值 + 一页`,
            peakAt60[k] <= peakAt10[k] + PAGE_ALLOWANCE,
            `${MiB(peakAt10[k])} → ${MiB(peakAt60[k])} MiB（+${MiB(peakAt60[k] - peakAt10[k])} > 一页 ${MiB(PAGE_ALLOWANCE)}）`);
    }
    ok('停稳后存活位图 ≤ L1+L2+挂起+在途的预算上界',
        settledLive.bitmap <= r._bitmap_cache_max_bytes + r._bitmap_l2_max_bytes +
            r._dr_deferred_cap_bytes() + pageBytes * (w.host.max_inflight + 2),
        MiB(settledLive.bitmap) + ' MiB');

    // 3b. 峰值钉死：60 页滑动中各结构的绝对上限（= 当前实测值，任何上浮都是回归）。
    // 这些数字是同一探针在同一场景下的可复现值；有意改小（优化）时必须显式改基线
    // 并说明原因，改大则直接判失败。
    //
    // 2026-12-18（4K 内存结构轮）：瓦片层懒分配 + 渲染线程在途字节上限之后，
    // 实测 total 353.3 → 276.1 MiB、瓦片层 78.3 → 1.0 MiB、存活画布 276.2 → 199.0 MiB。
    // 下面的数字是修复后的实测值，瓦片层这一条同时由下方「≤ 一页的 1/20」正面断言。
    //
    // 2026-12（严格内存策略）：热池记账字节任何时刻 ≤ 上限，没有「至少一块」例外。
    // 4K 整页（78.3MiB）> 热池（48MiB），于是整页从热池挪进冷备：pool 82.1 → 41.0 MiB、
    // spill 41.0 → 82.1 MiB，两者之和逐字节不变（123135488）。这不是放松：下面
    // 另有一条断言钉住 pool+spill 合计不超过旧的合计基线。
    const PEAK_BASELINE = {
        total: 289465024, liveBitmap: 83149056, liveCanvas: 208624544,
        l1: 82100480, l2: 0, pool: 41050240, deferred: 0, tiles: 1048576, spill: 82085248,
    };
    for (const k of Object.keys(PEAK_BASELINE)) {
        ok(`峰值钉死[${k}]：不超过基线`, peakAt60[k] <= PEAK_BASELINE[k],
            `${peakAt60[k]} > ${PEAK_BASELINE[k]}`);
    }
    ok('峰值钉死[pool+spill]：合计不超过基线（整页只是换了归属，没有多留）',
        peakAt60.pool + peakAt60.spill <= 41050240 + 82085248,
        `${peakAt60.pool + peakAt60.spill} > ${41050240 + 82085248}`);
    ok('峰值确实非零（守卫不是空转）', peakAt60.total > pageBytes * 2,
        MiB(peakAt60.total) + ' MiB');
    // 瓦片层：4K 页整网格是 78.3MiB（8×11 块），懒分配后只剩命中笔迹的块。
    // 这一条是正面的，不只靠基线：回到整网格分配会直接越过它。
    ok('瓦片层峰值 ≤ 一页的 1/20（懒分配：空块不占 backing store）',
        peakAt60.tiles <= pageBytes / 20,
        `${MiB(peakAt60.tiles)} MiB > ${MiB(pageBytes / 20)} MiB`);

    // 3c. 可见输出不变：提交位图的 (css_w × dpr) 与尺寸集合逐项相等。
    // 任何内存修复都不得以降低分辨率为代价。
    {
        const wantSizes = [fullW + 'x' + fullH, page_w(BASE_W, 0.5) + 'x' + page_h(BASE_W, 0.5)].sort();
        const gotSizes = [...new Set(sharpCommits.map((c) => c.w + 'x' + c.h))].sort();
        eq('提交位图尺寸集合（清晰度不变）', gotSizes.join(','), wantSizes.join(','));
        const wrong = sharpCommits.filter((c) => c.w !== Math.ceil(c.css_w * c.dpr) || c.h !== Math.ceil(c.w / ASPECT));
        ok('每条提交的位图尺寸 = 该次请求 (css_w,dpr) 的精确尺寸', wrong.length === 0,
            wrong.slice(0, 3).map((c) => `${c.w}x${c.h} for ${c.css_w}@${c.dpr}`).join(', '));
        ok('提交确实发生过（守卫不是空转）', sharpCommits.length > 0, 'n=' + sharpCommits.length);
    }

    // 4. L2 回访：解码回贴真实发生；解码位图用完即关、不再写进 L1
    ok('L2 回访条目确实被解码回贴（解码次数 > 0）', l2Decodes > 0, 'decodes=' + l2Decodes);
    ok('L2 条目只存压缩副本（blob），不持有解码位图',
        [...r._page_bitmap_l2.values()].every((e) => e.blob && !e.bitmap));
    eq('解码出来的位图不会再被写进 L1（blob 与整页位图不同时常驻）', decodedIntoL1, 0);
    eq('停稳后没有遗留的解码位图（用完即关）', env.decodedBitmapBytes, 0);
    ok('解码位图峰值不超过 max(一页, L2 预算)',
        env.peakDecodedBitmapBytes <= Math.max(pageBytes, r._bitmap_l2_max_bytes),
        MiB(env.peakDecodedBitmapBytes) + ' MiB');
    ok('两页同帧回访时解码并发被字节上限压到一份整页',
        (decodePeak?.after || 0) <= Math.max(pageBytes, r._bitmap_l2_max_bytes),
        `peak=${MiB(decodePeak?.after || 0)} MiB cap=${MiB(Math.max(pageBytes, r._bitmap_l2_max_bytes))}`);
    eq('定点回访结束后解码位图全部关闭', decodePeak?.leftover, 0);
    ok('定点回访确实发生了解码（守卫不是空转）', (decodePeak?.decodes || 0) > 0,
        'decodes=' + (decodePeak?.decodes || 0));

    // 5. 停稳后所有字节回到各自结构里（没有游离的位图/画布）
    ok('停稳后存活位图字节 == L1 + L2 + 挂起（+ 在途宿主位图）',
        settledLive.bitmap >= settled.l1 && settledLive.bitmap <= settled.l1 + settled.l2 + settled.deferred + pageBytes * w.host.max_inflight,
        `${MiB(settledLive.bitmap)} vs L1 ${MiB(settled.l1)} + L2 ${MiB(settled.l2)} + 挂起 ${MiB(settled.deferred)}`);
    ok('没有任何结构持有的游离画布 ≤ 一页（显存只许由结构持有）',
        orphanCanvasBytes <= pageBytes, MiB(orphanCanvasBytes) + ' MiB > 一页');
    // 冷备：有界（字节 + 条数），且真的被用过
    {
        const spill = r._display_canvas_spill || [];
        const spillBytes = spill.reduce((n, c) => n + c.width * c.height * 4, 0);
        ok('冷备字节不超过上限', spillBytes <= spillCapBytes,
            MiB(spillBytes) + ' > ' + MiB(spillCapBytes));
        ok('冷备条数不超过上限', spill.length <= DISPLAY_CANVAS_SPILL_MAX_COUNT,
            spill.length + ' > ' + DISPLAY_CANVAS_SPILL_MAX_COUNT);
        ok('冷备确实被使用过（守卫不是空转）', meter.peak.spill > 0, MiB(meter.peak.spill) + ' MiB');
    }
    if (env.traceCanvas && env.domLog) {
        const ownedSet = new Set(r._display_canvas_pool);
        const orphanIds = env.canvases
            .filter((c) => c.width * c.height > 300 * 150 && !ownedSet.has(c) &&
                !w.pages.some((pd) => pd.pdf_canvas === c))
            .map((c) => c.__id);
        console.log('  诊断 domLog（游离画布 ' + orphanIds.join(',') + '）:');
        for (const line of env.domLog) {
            if (orphanIds.some((id) => line.includes(' ' + id + ':'))) console.log('    ' + line);
        }
    }

    // 5. 主线程 pdf.js 路径 + 临时画布池
    ok('主线程 pdf.js 路径确实渲染了多图页（每页 50 个图片 XObject）',
        mainThreadRenders >= 3 && env.imageDraws >= IMAGES_PER_PAGE * 3,
        `renders=${mainThreadRenders} imageDraws=${env.imageDraws}`);
    // 多图页的峰值不随「图数」叠加：50 个图片 XObject 全部画进同一块临时画布，
    // 整页路径同时持有的画布只有显示画布 + 临时画布（+ 一页瓦片）。
    ok('多图页渲染的存活画布增量 ≤ 显示画布 + 临时画布 + 一页瓦片',
        multiImageCanvasPeakDelta <= pageBytes * 2 + pageBytes / 20,
        MiB(multiImageCanvasPeakDelta) + ' MiB');
    {
        const tempBytes = r._canvas_pool.reduce((n, c) => n + c.width * c.height * 4, 0);
        ok('临时画布池 ≤ 档位字节预算（4K 整页超预算即归还）',
            tempBytes <= r._display_canvas_pool_max_bytes, MiB(tempBytes) + ' MiB');
    }

    // 5b. 显示画布池的尺寸桶在 4K 下的命中率
    //
    // 严格内存策略（2026-12）：热池记账字节任何时刻 ≤ 上限，没有「至少一块」
    // 的例外。4K 整页（78.3MiB）> balanced 热池（48MiB）→ 热池为空；本探针
    // 打开了开发者冷备开关，整页由冷备承接，同尺寸取用仍然零重分配。
    // 预算内的「按面积淘汰最小者」另行用小块验证。
    {
        const savedPool = r._display_canvas_pool;
        const savedBytes = r._display_canvas_pool_bytes;
        const savedSpill = r._display_canvas_spill;
        const savedCap = r._display_canvas_pool_max_bytes;
        r._display_canvas_pool = [];
        r._display_canvas_pool_bytes = 0;
        const full = make_canvas(env);
        full.width = fullW;
        full.height = fullH;
        r._release_display_canvas(full);
        eq('4K 整页超过热池上限：热池一块都不留（无「至少一块」例外）',
            r._display_canvas_pool.length, 0);
        ok('4K 整页被冷备承接（不是淘汰后丢弃）',
            (r._display_canvas_spill || []).includes(full));
        const got = r._acquire_display_canvas(fullW, fullH);
        ok('同尺寸取用命中冷备（零重分配）', got === full && got.width === fullW,
            `got=${got?.width}x${got?.height}`);
        r._release_display_canvas(got);
        const half = make_canvas(env);
        half.width = Math.ceil(fullW / 2);
        half.height = Math.ceil(fullH / 2);
        r._release_display_canvas(half);
        ok('0.5x 占位进热池、整页留在冷备（热池不再被整页占满）',
            r._display_canvas_pool.includes(half) && (r._display_canvas_spill || []).includes(full),
            'pool=' + r._display_canvas_pool.map((c) => `${c.width}x${c.height}`).join(','));
        // 预算内仍是「淘汰最小者」而不是 FIFO：20MiB 上限下 15.3+3.8+3.8 超限，
        // 必须丢掉两块 3.8 中的一块、留下 15.3 那块。
        r._display_canvas_pool_max_bytes = 20 * 1024 * 1024;
        r._display_canvas_pool = [];
        r._display_canvas_pool_bytes = 0;
        const med = make_canvas(env);
        med.width = 2000; med.height = 2000;
        const s1 = make_canvas(env);
        s1.width = 1000; s1.height = 1000;
        const s2 = make_canvas(env);
        s2.width = 1000; s2.height = 1000;
        r._release_display_canvas(med);
        r._release_display_canvas(s1);
        r._release_display_canvas(s2);
        ok('预算内按面积淘汰最小者（不是先入先出丢最大的）',
            r._display_canvas_pool.includes(med) && r._display_canvas_pool.length === 2,
            'pool=' + r._display_canvas_pool.map((c) => `${c.width}x${c.height}`).join(','));
        r._display_canvas_pool_max_bytes = savedCap;
        // 还原：本段自建画布全部归还
        for (const c of [full, half, med, s1, s2]) { c.width = 0; c.height = 0; }
        for (const c of r._display_canvas_pool) { c.width = 0; c.height = 0; }
        r._display_canvas_pool = savedPool;
        r._display_canvas_pool_bytes = savedBytes;
        r._display_canvas_spill = savedSpill;
    }

    // 6. 定点：池的数量上限路径把画布交给冷备（不丢引用、也不在热路径归还）
    eq('数量上限淘汰的画布未被就地归零', countCapReleased?.w, 100);
    ok('数量上限淘汰的画布进入冷备（由冷备上限统一归还）', countCapReleased?.inSpill === true,
        'inSpill=' + countCapReleased?.inSpill);

    // 7. 定点：挂起提交表 + flush 快照合计封顶
    ok('flush 快照持有的位图计入挂起总账', (deferredHeld?.snapshot || 0) > 0,
        'snapshot=' + MiB(deferredHeld?.snapshot || 0) + ' MiB');
    ok('快照在途时新任务受总量封顶（不是只看表）',
        (deferredHeld?.total || 0) <= (deferredHeld?.cap || 0) + (deferredHeld?.jobBytes || 0),
        `${deferredHeld?.total} > ${deferredHeld?.cap} + ${deferredHeld?.jobBytes}`);
    ok('快照计入总账：新表被裁到 1 条（只看表会留下多条）',
        (deferredHeld?.tableSize || 0) <= 1, 'tableSize=' + deferredHeld?.tableSize);

    // 8. 关闭后归零
    await r.close();
    await env.advance(300);
    eq('关闭后 L1 归零', r._bitmap_cache_bytes, 0);
    eq('关闭后 L2 归零', r._bitmap_l2_bytes, 0);
    eq('关闭后显示池归零', r._display_canvas_pool_bytes, 0);
    eq('关闭后冷备整体归还', (r._display_canvas_spill || []).length, 0);
    eq('关闭后挂起提交归零', r._dr_deferred_commit_bytes(), 0);
    eq('关闭后 reader 持有的位图全部释放', [...env.liveBitmaps].filter((b) => !b.__fixture).length, 0,
        [...env.liveBitmaps].filter((b) => !b.__fixture).slice(0, 5).map((b) => `${b.tag}:${b.width}x${b.height}`).join(', '));
    // pdf.js 默认 300×150 画布（无有效 backing store，由 GC 回收）不计。
    eq('关闭后没有大块画布 backing store',
        env.canvases.filter((c) => c.width * c.height > 300 * 150).length, 0,
        env.canvases.filter((c) => c.width * c.height > 300 * 150)
            .slice(0, 4).map((c) => `${c.__role}:${c.width}x${c.height}`).join(', '));
    ok('关闭后无硬上限违规', env.violations.length === 0, JSON.stringify(env.violations.slice(0, 4)));

    console.log('');
    console.log('==================== 汇总 ====================');
    console.log(`  PASS ${pass}   FAIL ${fail}`);
    if (failures.length) console.log('  失败: ' + failures.join('; '));
    if (fail) process.exitCode = 1;
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (300s)')), 300000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    console.log('FAIL  探针异常: ' + (e && e.stack || e));
    process.exitCode = 1;
}
