/**
 * scroll-stress-4k-real-doc.mjs —— 用**真实文档剖面**驱动的 4K 快速滑动压力探针
 *
 * 症状（真机）：4K 窗口里快速滑动超过 50 页后整个窗口黑屏，滑动明显卡顿。
 * 黑屏在 Chromium 里通常不是异常，而是「画布/纹理申请失败或 GPU 进程内存耗尽」
 * 的静默结果。本探针不测「有没有抛错」，而是把真实的 DocumentReaderManager
 * （render / pages-render / cache / layout / perf，含真实 TileRenderer、显示画布池、
 * 位图 L1/L2、挂起提交账本）装进沙箱，在 4K 视口下执行一次**真实的快速滑动**。
 *
 * 与合成探针（scroll-stress-4k-framebuffer）的区别：场景参数全部来自
 * tests/fixtures/real-doc-4k-profile.json —— 那是用户报告的 105MiB / 908 页文档
 * 用仓库 vendored pdf.js 实测出的剖面（A4 单页尺寸、每页图片数与固有尺寸、
 * 4K 下单页位图字节）。合成探针用的是固定的 A4 与 50 张图；这里用的是这份文档
 * 真实的最大图片数、最大图片尺寸和真实页宽高比。
 *
 * 断言：
 *   - 任何画布/位图不超物理上限（单边 16384 / 面积 2^28）；
 *   - 各结构峰值（L1、L2、解码在途、显示池、冷备、瓦片、挂起提交、worker 在途）
 *     都有从实例预算推导的上限；
 *   - 60 页后的峰值相对 10 页后不增长（无随页数增长的无界项）；
 *   - 最终可见页的 DPR / 画布尺寸 / 瓦片 DPR 与基线逐项相等（清晰度不变）；
 *   - 多图页在主线程 pdf.js 路径真实渲染；
 *   - 关闭后各结构归零。
 *
 * 只 mock 沙箱外的东西：pdf.js 页对象（按剖面尺寸/图片数返回）、渲染线程宿主
 * （按参数返回精确尺寸位图）、假时钟、假 DOM 测量。L2 的编解码是真实的
 * 「压缩副本」语义：blob 只记录压缩后字节数，解码产出整页位图并计入存活位图账本。
 *
 * 用法：node tests/scroll-stress-4k-real-doc.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

/* ══════════════════════════════════════════════════════════════════════════
 * 真实文档剖面（tests/fixtures/real-doc-4k-profile.json）
 * ══════════════════════════════════════════════════════════════════════════ */
const PROFILE = JSON.parse(fs.readFileSync(
    new URL('./fixtures/real-doc-4k-profile.json', import.meta.url), 'utf8'));
const DOC_PAGES_REAL = PROFILE.document.pages;
const ASPECT = PROFILE.viewport.aspect.median;          // 真实页宽高比（A4 竖版）
const PDF_PAGE_W = PROFILE.viewport.width.median;
const PDF_PAGE_H = PROFILE.viewport.height.median;
const PROFILE_ROW = PROFILE.bitmap_4k.tiers.balanced.rows.dpr1;
const IMAGES_PER_PAGE = Math.max(...PROFILE.sampled_pages.map((s) => s.image_ops));
const IMAGE_SIZES = PROFILE.sampled_pages.flatMap((s) => s.image_sizes)
    .sort((a, b) => (b.w * b.h) - (a.w * a.h));   // 最大的在前：多图页用真实最大图
const LARGEST_IMAGE = IMAGE_SIZES[0] || { w: 1, h: 1 };

/* ══════════════════════════════════════════════════════════════════════════
 * 固定场景参数
 * ══════════════════════════════════════════════════════════════════════════ */
const VIEW_W = 3840;                  // 4K UHD CSS 视口（DPR 1）
const VIEW_H = 2160;
const DISPLAY_DPR = 1;
const BASE_W = VIEW_W - 32;            // 与 _get_page_base_width 一致
const BASE_H = Math.round(BASE_W / ASPECT);
const PAGE_COUNT = Math.min(DOC_PAGES_REAL, 200);  // 908 页真实文档，仿真取前 200 页
const ACTIVE_PAGE = 20;
const STROKES_PER_PAGE = 2;            // 有笔迹的页才会真正建瓦片网格
const SCROLL_PAGES = 60;               // 快速滑动 60 页（用户症状是「超过 50 页」）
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
const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const SRC = read_loadable_reader_source(ROOT);
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
const TILE_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/tile-renderer.js'), 'utf8');

function read_number_const(name) {
    const re = new RegExp('(?:^|\\n)(?:export )?const ' + name + ' = ([^;]+);');
    const m = re.exec(RAW);
    if (!m) throw new Error('从源码解析不到常量 ' + name);
    const expr = m[1].trim();
    if (!/^[0-9\s*+().\/-]+$/.test(expr)) throw new Error('常量表达式不可安全求值: ' + expr);
    return Number(new Function('"use strict"; return (' + expr + ');')());
}
const DOM_VIRTUALIZE_MIN_PAGES = read_number_const('DOM_VIRTUALIZE_MIN_PAGES');
// 冷备字节上限在性能档位表里（display_canvas_spill_bytes），实例字段即生效值；
// 条数上限仍是模块常量。
const DISPLAY_CANVAS_SPILL_MAX_COUNT = read_number_const('DISPLAY_CANVAS_SPILL_MAX_COUNT');
if (!(PAGE_COUNT > DOM_VIRTUALIZE_MIN_PAGES)) throw new Error('固定文档必须大于虚拟化阈值');

/* ══════════════════════════════════════════════════════════════════════════
 * 假时钟 / 假定时器 / 假 rAF / 假 rIC
 * ══════════════════════════════════════════════════════════════════════════ */
function make_env() {
    const env = {
        now: 1000, timerSeq: 0, timers: [],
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

function detach_node(node) {
    const p = node?.parentNode;
    if (!p) return;
    const arr = p.children;
    if (Array.isArray(arr)) {
        const i = arr.indexOf(node);
        if (i >= 0) arr.splice(i, 1);
    }
    node.parentNode = null;
}

function make_canvas(env, role = 'page') {
    let w = 0, h = 0;
    const c = {
        tagName: 'CANVAS', style: {}, className: '', parentNode: null,
        __id: (env.canvasSeq = (env.canvasSeq || 0) + 1),
        __pooled: false, __vp_default_canvas: false, __role: role, __limitHit: false, __black: false,
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
        appendChild(x) { detach_node(x); x.parentNode = c; return x; },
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
        // 1/8 保守压缩比：4K 整页 82MiB → ~10MiB。存不存得下由 L2 预算决定。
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
        appendChild(c) { detach_node(c); c.parentNode = el; el.children.push(c); return c; },
        prepend(c) { detach_node(c); c.parentNode = el; el.children.unshift(c); return c; },
        insertBefore(c, ref) { detach_node(c); c.parentNode = el; const i = ref ? el.children.indexOf(ref) : -1; if (i >= 0) el.children.splice(i, 0, c); else el.children.push(c); return c; },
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
        querySelector(sel) {
            if (sel === '.doc-reader-pdf-canvas') {
                return el.children.find((c) => c.tagName === 'CANVAS' && c.className === 'doc-reader-pdf-canvas') || null;
            }
            return null;
        },
        querySelectorAll(sel) {
            return sel === 'canvas' ? el.children.filter((c) => c.tagName === 'CANVAS') : [];
        },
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
        // 本探针要计量的正是 L2 与显示画布冷备的结构峰值：两者都是默认关闭的
        // 开发者实验开关，不打开的话相关结构恒为空、断言永真。档位预算由
        // make_world 里的 apply_perf_tier 据此下发。
        __devL2BitmapCache: true,
        __devCanvasSpill: true,
        main_invalidate_stroke_geometry_caches: () => {},
        main_fetch_visible_rect: () => ({ x: 0, y: 0, width: VIEW_W, height: VIEW_H }),
        main_render_strokes_to_context: () => {},
        main_reset_context_state: () => {},
        // 四叉树只做「持有笔画」的容器：本探针不测命中判定，只测内存结构。
        StrokeQuadTree: class {
            constructor(b) { this.boundary = b; this.items = []; }
            build(items) { this.items = [...(items || [])]; }
            insert(s) { this.items.push(s); }
            query() { return new Set(this.items); }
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

    // 多图页夹具：图片数与固有尺寸来自真实文档剖面（不是 50 张合成图）。
    const sharedImages = IMAGE_SIZES.slice(0, Math.max(1, IMAGES_PER_PAGE)).map((s) => ({
        width: s.w, height: s.h, tag: 'image-xobject', __fixture: true, close() {},
    }));

    const pages = [];
    for (let i = 0; i < PAGE_COUNT; i++) {
        const pd = {
            index: i, page_num: i + 1, aspect_ratio: ASPECT,
            page_width: PDF_PAGE_W, page_height: PDF_PAGE_H,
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

    // pdf.js 文档：页尺寸与图片数来自真实剖面（多图页按最大图片数绘制）。
    const pdfDoc = {
        getPage: async () => ({
            rotate: 0,
            getViewport: ({ scale }) => ({ width: PDF_PAGE_W * scale, height: PDF_PAGE_H * scale }),
            render({ canvasContext }) {
                env.pageRenders++;
                for (let k = 0; k < IMAGES_PER_PAGE; k++) canvasContext.drawImage(sharedImages[k % sharedImages.length], 0, 0);
                return { promise: Promise.resolve(), cancel() {} };
            },
            cleanup() {},
        }),
        cleanup() {},
    };
    const folder = { pdfDoc, docNumber: 1, pages: Array.from({ length: PAGE_COUNT }, () => ({})) };
    reader._active_folder = folder;
    reader.folder_index = 0;

    // 渲染线程宿主（沙箱外）：按请求参数返回精确尺寸位图；在途位图即真实内存。
    // 取消语义与真实 render-worker-host 一致：close_document / cancel_queued_prerenders
    // 会 reject 在途请求（真实宿主靠 _fail_all 做同一件事），迟到的 worker 回包被丢弃。
    const host = {
        available: true, max_inflight: 2, calls: [], inflight: new Map(), peakInflight: 0,
        ensure_document: async () => true,
        set_throttled() {},
        _cancel(rec, why) {
            if (!rec || rec.cancelled) return;
            rec.cancelled = why;
            host.inflight.delete(rec.pageNum);
            rec.reject(Object.assign(new Error('render cancelled'), { name: 'RenderingCancelledException' }));
        },
        cancel_render(pageNum) {
            host._cancel(host.inflight.get(pageNum), 'cancel_render');
        },
        cancel_queued_prerenders(keep_page_indices = null) {
            for (const rec of [...host.inflight.values()]) {
                if (!rec.isPrerender) continue;
                if (keep_page_indices && keep_page_indices.has(rec.pageNum)) continue;
                host._cancel(rec, 'cancel_queued_prerenders');
            }
        },
        close_document() {
            for (const rec of [...host.inflight.values()]) host._cancel(rec, 'close_document');
        },
        render(pageNum, cssW, dpr, isPrerender = false) {
            env.workerRenders++;
            const rec = { pageNum, cssW, dpr, isPrerender, cancelled: null };
            rec.promise = (async () => {
                await tick();
                if (rec.cancelled) throw Object.assign(new Error('render cancelled'), { name: 'RenderingCancelledException' });
                host.inflight.delete(pageNum);
                const w = page_w(cssW, dpr), h = page_h(cssW, dpr);
                const bitmap = new ImageBitmapMock(env, w, h, 'worker');
                env.workerDelivered++;
                return { bitmap, width: w, height: h, pageW: PDF_PAGE_W, pageH: PDF_PAGE_H };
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
        ResolutionController, sharedImages, windowMock,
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
        peakTotal: 0, peakTotalAt: 0, frames: 0,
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

/** 可见输出的三元组：DPR / 画布尺寸 / 瓦片 DPR（取瓦片渲染器实际档位，不是延迟更新标记）。 */
function output_tuple(pd) {
    const c = pd?.pdf_canvas;
    const tileInfos = pd?.tile_renderer?.tileInfos;
    return {
        dpr: pd?.pdf_render_dpr ?? 0,
        canvas: c && c.width > 0 ? c.width + 'x' + c.height : 'none',
        tile: tileInfos && tileInfos.length ? [...new Set(tileInfos.map((t) => t.dpr))].sort().join(',') : null,
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log(`真实文档剖面：${DOC_PAGES_REAL} 页 / ${PROFILE.document.size_mib} MiB / ` +
        `加密=${PROFILE.document.encrypted} / ${PROFILE.classification.verdict}`);
    console.log(`4K 视口 ${VIEW_W}x${VIEW_H} @DPR${DISPLAY_DPR}；页 ${BASE_W}x${BASE_H} = ${MiB(PAGE_BYTES)} MiB；` +
        `最大图片 ${LARGEST_IMAGE.w}x${LARGEST_IMAGE.h}，每页最多 ${IMAGES_PER_PAGE} 张`);

    ok('剖面：真实文档页数超过虚拟化阈值（DOM 虚拟化生效）',
        DOC_PAGES_REAL > DOM_VIRTUALIZE_MIN_PAGES, `${DOC_PAGES_REAL} > ${DOM_VIRTUALIZE_MIN_PAGES}`);
    ok('剖面：该文档是文字版而非扫描件（场景代表真实加载路径）',
        PROFILE.classification.is_scanned === false, PROFILE.classification.verdict);
    ok('剖面：4K 单页位图超过 64MiB（4K 是超大位图场景）',
        PROFILE_ROW.bytes > 64 * 1024 * 1024, MiB(PROFILE_ROW.bytes) + ' MiB');

    const env = make_env();
    const w = make_world(env);
    const r = w.reader;
    // 冷备字节上限来自性能档位表（display_canvas_spill_bytes），实例字段即生效值。
    const spillCapBytes = r._display_canvas_spill_max_bytes;

    const fullW = page_w(BASE_W, 1), fullH = page_h(BASE_W, 1);
    const pageBytes = fullW * fullH * 4;
    console.log(`L1 ${MiB(r._bitmap_cache_max_bytes)} MiB，L2 ${MiB(r._bitmap_l2_max_bytes)} MiB，` +
        `池 ${MiB(r._display_canvas_pool_max_bytes)} MiB，挂起上限 ${MiB(r._dr_deferred_cap_bytes())} MiB，` +
        `瓦片预算 ${MiB(r._canvas_budget_bytes)} MiB，冷备 ${MiB(spillCapBytes)} MiB`);
    ok('开发者实验开关打开后冷备有字节预算（守卫不是空转）', spillCapBytes > 0, MiB(spillCapBytes) + ' MiB');

    // 先让首屏真正渲染一页，建立基线（打开文档的那一帧）
    await r._on_page_visible(ACTIVE_PAGE);
    await env.advance(400);
    const baseline = output_tuple(w.pages[ACTIVE_PAGE]);
    console.log('基线（活动页静止）: ' + JSON.stringify(baseline));
    ok('基线含瓦片 DPR（最终对比不是空转）', baseline.tile !== null, 'tile=' + baseline.tile);
    eq('基线瓦片 DPR = ResolutionController.calc_tile_dpr(1)',
        baseline.tile, String(w.ResolutionController.calc_tile_dpr(1)));

    // 剖面 ↔ 真实代码路径：4K 下目标 DPR 与单页位图字节必须与剖面一致。
    {
        const want = r._pdf_desired_render_params(ACTIVE_PAGE, w.pages[ACTIVE_PAGE], false);
        eq('4K 目标 DPR 与真实文档剖面一致', want.target_dpr, PROFILE_ROW.effective_dpr);
        eq('4K 单页位图字节与真实文档剖面一致',
            r._estimate_page_bitmap_bytes(ACTIVE_PAGE, w.pages[ACTIVE_PAGE], false), PROFILE_ROW.bytes);
        eq('单页位图尺寸与剖面一致', fullW + 'x' + fullH, PROFILE_ROW.w + 'x' + PROFILE_ROW.h);
    }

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

    // ── 多图页：主线程 pdf.js 路径（关闭渲染宿主，强制回主线程） ─────────
    let mainThreadRenders = 0;
    {
        const rendersBefore = env.pageRenders;
        w.host.available = false;
        for (let k = 0; k < 3; k++) {
            r.dr_canvas_y -= BASE_H;
            r._dr_update_move_bound();
            r._dr_update_canvas_position();
            r._dr_sync_transform(true);       // 冲量：不续期手势窗口，主线程渲染不被挂起
            r._check_page_visibility();
            await env.advance(400);
        }
        w.host.available = true;
        mainThreadRenders = env.pageRenders - rendersBefore;
        await env.advance(600);
    }
    ok('多图页在主线程 pdf.js 路径真实渲染（每页 ≥ 剖面最大图片数）',
        mainThreadRenders >= 3 && env.imageDraws >= IMAGES_PER_PAGE * 3,
        `renders=${mainThreadRenders} imageDraws=${env.imageDraws} want>=${IMAGES_PER_PAGE * 3}`);

    // ── 最终可见输出：与基线逐项相等 ───────────────────────────────────
    const visibleFinal = w.pages.filter((pd) => pd.is_visible);
    ok('最终仍有可见页（守卫不是空转）', visibleFinal.length >= 1, 'visible=' + visibleFinal.length);
    let tupleMismatch = 0;
    const tupleRows = [];
    for (const pd of visibleFinal) {
        const t = output_tuple(pd);
        tupleRows.push(`${pd.index}:${JSON.stringify(t)}`);
        if (t.dpr !== baseline.dpr || t.canvas !== baseline.canvas || (t.tile !== null && t.tile !== baseline.tile)) {
            tupleMismatch++;
        }
    }
    eq('最终可见页的 DPR / 画布尺寸 / 瓦片 DPR 与基线逐项相等', tupleMismatch, 0);
    console.log('  可见页输出: ' + tupleRows.join(' '));
    if (tupleMismatch) console.log('  可见页: ' + tupleRows.join(' '));

    const settled = structure_bytes(r);
    const settledLive = { bitmap: env.liveBitmapBytes, canvas: env.liveCanvasBytes };

    console.log('\n--- 滑动峰值（MiB） ---');
    for (const [k, label] of [
        ['total', '结构合计'], ['liveBitmap', '存活位图'], ['liveCanvas', '存活画布'],
        ['l1', 'L1'], ['l2', 'L2'], ['pool', '显示池'], ['spill', '冷备'], ['deferred', '挂起提交'], ['tiles', '瓦片层'],
    ]) {
        console.log(`  ${label.padEnd(10)} 10页后 ${MiB(peakAt10[k])}   60页后 ${MiB(peakAt60[k])}   增长 ${MiB(peakAt60[k] - peakAt10[k])}`);
    }
    console.log(`  停稳后 L1/L2/池/挂起/瓦片 = ${MiB(settled.l1)}/${MiB(settled.l2)}/${MiB(settled.pool)}/` +
        `${MiB(settled.deferred)}/${MiB(settled.tiles)} MiB；存活位图/画布 = ${MiB(settledLive.bitmap)}/${MiB(settledLive.canvas)} MiB`);

    /* ── 断言 ──────────────────────────────────────────────────────────── */

    // 1. 物理上限
    ok('任何画布/位图都不超物理上限（单边 16384、面积 2^28）', env.violations.length === 0,
        JSON.stringify(env.violations.slice(0, 4)));
    eq('黑画布数（超限被 Chromium 静默涂黑）', env.blackCanvases, 0);

    // 2. 各结构峰值不超自己的上限（从实例预算推导）
    ok('L1 位图峰值 ≤ max(档位预算, 一页)',
        peakAt60.l1 <= Math.max(r._bitmap_cache_max_bytes, pageBytes),
        `${MiB(peakAt60.l1)} > ${MiB(Math.max(r._bitmap_cache_max_bytes, pageBytes))} MiB`);
    ok('L2 压缩副本峰值 ≤ 档位预算',
        peakAt60.l2 <= r._bitmap_l2_max_bytes,
        `${MiB(peakAt60.l2)} > ${MiB(r._bitmap_l2_max_bytes)} MiB`);
    ok('显示画布池峰值 ≤ max(档位预算, 一页)',
        peakAt60.pool <= Math.max(r._display_canvas_pool_max_bytes, pageBytes),
        `${MiB(peakAt60.pool)} > ${MiB(Math.max(r._display_canvas_pool_max_bytes, pageBytes))} MiB`);
    ok('冷备字节峰值 ≤ 冷备字节上限',
        peakAt60.spill <= spillCapBytes,
        `${MiB(peakAt60.spill)} > ${MiB(spillCapBytes)} MiB`);
    ok('冷备条数 ≤ 冷备条数上限',
        (r._display_canvas_spill || []).length <= DISPLAY_CANVAS_SPILL_MAX_COUNT,
        `${(r._display_canvas_spill || []).length} > ${DISPLAY_CANVAS_SPILL_MAX_COUNT}`);
    ok('挂起提交峰值 ≤ 上限 + 一条',
        peakAt60.deferred <= r._dr_deferred_cap_bytes() + pageBytes,
        `${peakAt60.deferred} > ${r._dr_deferred_cap_bytes() + pageBytes}`);
    ok('瓦片层峰值 ≤ 瓦片像素预算',
        peakAt60.tiles <= r._canvas_budget_bytes,
        `${MiB(peakAt60.tiles)} > ${MiB(r._canvas_budget_bytes)} MiB`);
    ok('L2 解码在途峰值 ≤ max(一页, L2 预算)',
        env.peakDecodedBitmapBytes <= Math.max(pageBytes, r._bitmap_l2_max_bytes),
        `${MiB(env.peakDecodedBitmapBytes)} MiB`);
    ok('worker 在途位图 ≤ 宿主并发上限',
        w.host.peakInflight <= w.host.max_inflight,
        `peak=${w.host.peakInflight} max=${w.host.max_inflight}`);
    ok('存活位图峰值 ≤ L1 + L2 + 挂起 + 在途上限',
        peakAt60.liveBitmap <= r._bitmap_cache_max_bytes + r._bitmap_l2_max_bytes +
            r._dr_deferred_cap_bytes() + pageBytes * (w.host.max_inflight + 2),
        `${MiB(peakAt60.liveBitmap)} MiB`);

    // 3. 无无界增长：60 页相对 10 页只允许再涨一页
    const PAGE_ALLOWANCE = pageBytes;
    for (const k of ['total', 'liveBitmap', 'liveCanvas', 'l1', 'l2', 'pool', 'spill', 'deferred', 'tiles']) {
        ok(`峰值不随页数无界增长[${k}]：60 页峰值 ≤ 10 页峰值 + 一页`,
            peakAt60[k] <= peakAt10[k] + PAGE_ALLOWANCE,
            `${MiB(peakAt10[k])} → ${MiB(peakAt60[k])} MiB（+${MiB(peakAt60[k] - peakAt10[k])} > 一页 ${MiB(PAGE_ALLOWANCE)}）`);
    }

    // 4. 运动期不发起 L2 整页编码 / 不留档回读
    ok('运动期不分配 L2 编码画布（暂停 ≠ 放弃）', env.encodeCanvasWhilePaused === 0,
        'n=' + env.encodeCanvasWhilePaused);
    ok('运动期不做离场留档回读（GPU→CPU 同步）', env.snapshotWhilePaused === 0,
        'n=' + env.snapshotWhilePaused);

    // 5. 停稳后所有字节回到各自结构里
    ok('停稳后存活位图字节 ≤ L1 + L2 + 挂起 + 在途宿主位图',
        settledLive.bitmap >= settled.l1 && settledLive.bitmap <= settled.l1 + settled.l2 + settled.deferred + pageBytes * w.host.max_inflight,
        `${MiB(settledLive.bitmap)} vs L1 ${MiB(settled.l1)} + L2 ${MiB(settled.l2)} + 挂起 ${MiB(settled.deferred)}`);

    // 6. 关闭后归零
    await r.close();
    await env.advance(300);
    eq('关闭后 L1 归零', r._bitmap_cache_bytes, 0);
    eq('关闭后 L2 归零', r._bitmap_l2_bytes, 0);
    eq('关闭后显示池归零', r._display_canvas_pool_bytes, 0);
    eq('关闭后冷备整体归还', (r._display_canvas_spill || []).length, 0);
    eq('关闭后挂起提交归零', r._dr_deferred_commit_bytes(), 0);
    eq('关闭后 reader 持有的位图全部释放', [...env.liveBitmaps].filter((b) => !b.__fixture).length, 0,
        [...env.liveBitmaps].filter((b) => !b.__fixture).slice(0, 5).map((b) => `${b.tag}:${b.width}x${b.height}`).join(', '));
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
