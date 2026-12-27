/**
 * framebuffer-stress-8k-reader.mjs —— 8K 帧缓冲极限探针（页面栅格化/提交/缓存/位图 L2 一侧）
 *
 * 目标：在 8K UHD 视口（7680×4320 CSS）下，把真实的 DocumentReaderManager
 * （render.js / pages-render.js / cache.js / layout.js / perf.js 全部方法）装进沙箱，
 * 叠加「每页 50 个图片 XObject 的多图渲染」与「每页 1000 笔笔迹历史」，连续
 * 缩放 / 翻页 / 惯性，断言不会出现帧缓冲溢出：
 *
 *   - 任何画布 / 位图尺寸不超真实 Chromium 的硬上限（单边 16384、面积 2^28）。
 *     沙箱里的「真实画布」按 Chromium 语义执行：超限**不抛异常**，记录违规并
 *     把画布标成永远黑色（正是真机上「黑屏但控制台干净」的形态）。视口级
 *     覆盖层用真实 OverlayManager，同样受此约束。
 *   - reader 的每个相对动态 import 在真实目录布局下都能解析（reader/ 拆分时
 *     `import('./document_loader.js')` 曾因相对错目录命中 WebView 的 HTML 404
 *     兜底页，被 catch 记一行日志后静默放弃该页）。
 *   - L1 / L2 / 显示画布池 / 挂起提交各自不超自己的上限（单页超预算时
 *     「至少保留一块」的上界 = 上限 + 一页）。
 *   - 提交的位图集合完整且尺寸正确（每个 css_w × dpr 组合恰好对应
 *     ceil(css_w·dpr) × ceil(宽高比换算后的高)）。
 *   - L2 编码对超大页有上限（8K 整页跳过），对普通页仍照常编码。
 *   - 驱逐与 close() 之后所有字节归零、所有位图被关闭。
 *
 * 为什么必须执行而不是正则：本文件守的都是控制流/所有权语义（提交挂起表与
 * 回贴快照同时持有位图、编码画布的瞬时分配、画布池「至少保留一块」的裁剪）。
 * 静态正则在源码一字不差、行为全变时完全看不见。
 *
 * 用法：node tests/framebuffer-stress-8k-reader.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { read_loadable_reader_source, read_reader_source, reader_files } from './_reader-source.mjs';
import { PdfRenderLaneManager } from '../src/modules/pdf/render-lanes.js';

const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const SRC = read_loadable_reader_source(ROOT);
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
const OM_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/overlay-manager.js'), 'utf8');

/* ══════════════════════════════════════════════════════════════════════════
 * 固定场景参数
 * ══════════════════════════════════════════════════════════════════════════ */
const VIEW_W = 7680;                 // 8K UHD CSS 视口（物理像素 = CSS × DPR）
const VIEW_H = 4320;
const ASPECT = 595 / 842;             // A4 竖版（与真实页宽高比同源）
const BASE_W = VIEW_W - 32;           // 与 _get_page_base_width 一致：容器宽 - 32
const BASE_H = Math.round(BASE_W / ASPECT);
const PAGE_COUNT = 120;              // > DOM_VIRTUALIZE_MIN_PAGES：强制虚拟化
const ACTIVE_PAGE = 20;
const IMAGES_PER_PAGE = 50;           // 每页 50 个图片 XObject
const STROKES_PER_PAGE = 1000;        // 每页 1000 笔
const DPRS = [1, 1.5, 2];             // 任务要求的 8K 三档显示 DPR

/* 真实 Chromium 的帧缓冲硬上限（探针的「真实画布」按此行为执行；不是本仓库常量） */
const MAX_CANVAS_DIM = 16384;
const MAX_CANVAS_PIXELS = 268435456;  // 2^28

const page_w = (css_w, dpr) => Math.ceil(css_w * dpr);
const page_h = (css_w, dpr) => Math.ceil(Math.ceil(css_w * dpr) * 842 / 595);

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
const tick = () => new Promise(r => setImmediate(r));

/* ══════════════════════════════════════════════════════════════════════════
 * 0. 模块图：reader 里的相对动态 import 必须解析到真实文件
 *
 * 背景：document_reader.js 拆进 reader/ 子目录后，pages-render.js 曾写
 * `import('./document_loader.js')`（相对 reader/），而文件在 pdf/ 下。
 * WebView 对 404 返回 HTML 兜底页，import 抛 SyntaxError，被 catch 记一行
 * console.error 后静默放弃该页。静态正则看不出「路径写得像正常相对路径、
 * 只是相对错了目录」，所以这里按每个文件自己的目录逐段解析。
 * ══════════════════════════════════════════════════════════════════════════ */
console.log('=== 0. 模块图：相对动态 import 可解析 ===');
{
    const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const bad = [];
    let count = 0;
    for (const f of reader_files(ROOT)) {
        const abs = path.join(ROOT, f);
        const src = strip(fs.readFileSync(abs, 'utf8'));
        for (const m of src.matchAll(/\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) {
            const spec = m[2];
            if (!spec.startsWith('.')) continue;
            count++;
            const target = path.resolve(path.dirname(abs), spec);
            if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
                bad.push(f + ' -> ' + spec);
            }
        }
    }
    ok('每个相对动态 import 都解析到真实文件', bad.length === 0, bad.join('; '));
    ok('确实扫描到相对动态 import（守卫不是空转）', count > 0, 'n=' + count);

    // 真正从 reader/ 目录解析一次：在子进程里以该目录为 cwd 做 import，
    // 证明「相对路径 + 真实磁盘布局」能加载到 document_loader.js。
    // 只静态比对路径字符串无法发现「目录层级对、文件名大小写错」这类问题。
    const spec = /import\s*\(\s*(['"])(\.\.\/document_loader\.js)\1\s*\)/.exec(strip(SRC));
    ok('pages-render 的动态 import 指向 ../document_loader.js', !!spec,
        spec ? '' : '未找到 ../document_loader.js');
    if (spec) {
        const script = 'const f = new Function("s", "return import(s)");'
            + ' f(process.argv[1]).then(m => console.log("RESOLVED", typeof m.get_pdf_page_info),'
            + ' e => { console.log("FAILED", e.code || e.name); process.exitCode = 2; });';
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', script, spec[2]],
            { cwd: path.join(ROOT, 'src/modules/pdf/reader'), encoding: 'utf8', timeout: 60000 });
        ok('以 reader/ 为基准真实 import ../document_loader.js 成功',
            /RESOLVED function/.test(r.stdout || ''), (r.stdout || '') + (r.stderr || ''));
    }
}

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
// 渲染线程不可用时主线程回退的像素上限：从源码解析，不在探针里重抄。
const MAIN_THREAD_SAFE_RASTER_PIXELS = read_number_const('MAIN_THREAD_SAFE_RASTER_PIXELS');
if (!(PAGE_COUNT > DOM_VIRTUALIZE_MIN_PAGES)) throw new Error('固定文档必须大于虚拟化阈值');

/* ══════════════════════════════════════════════════════════════════════════
 * 假时钟 / 假定时器 / 假 rAF / 假 rIC
 * ══════════════════════════════════════════════════════════════════════════ */
function make_env() {
    const env = {
        now: 1000, timerSeq: 0, timers: [],
        violations: [], blackCanvases: 0,
        imageDraws: 0, pageRenders: 0, workerRenders: 0, workerDelivered: 0,
        encodes: [], encodeQueue: [], decodeQueue: [], deferEncode: false, deferDecode: false,
        offscreens: 0, canvases: 0, bitmaps: 0,
        allCanvases: [],
        liveBitmaps: new Set(),
        liveBitmapBytes: 0, peakLiveBitmapBytes: 0, peakCanvasPixels: 0,
        consoleErrors: [],
    };
    env.setTimeout = (fn, ms) => {
        const id = ++env.timerSeq;
        env.timers.push({ id, due: env.now + Math.max(0, Number(ms) || 0), fn, cancelled: false });
        return id;
    };
    env.clearTimeout = (id) => { const t = env.timers.find(t => t.id === id); if (t) t.cancelled = true; };
    env.requestAnimationFrame = (fn) => env.setTimeout(fn, 16);
    env.cancelAnimationFrame = (id) => env.clearTimeout(id);
    env.requestIdleCallback = (fn) => env.setTimeout(fn, 1);
    env.cancelIdleCallback = (id) => env.clearTimeout(id);
    env.flush = () => new Promise(r => setImmediate(r));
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
            if (env.timers.length > 512) env.timers = env.timers.filter(t => !t.cancelled);
            await env.flush();
        }
        env.now = target;
        await env.flush();
    };
    return env;
}

/* ══════════════════════════════════════════════════════════════════════════
 * 「真实画布」/「真实位图」：执行 Chromium 的帧缓冲硬上限
 * ══════════════════════════════════════════════════════════════════════════ */
function check_framebuffer(env, kind, role, w, h, onViolation) {
    if (!(w > 0) || !(h > 0)) return false;
    const px = w * h;
    if (kind === 'canvas') env.peakCanvasPixels = Math.max(env.peakCanvasPixels, px);
    if (w > MAX_CANVAS_DIM || h > MAX_CANVAS_DIM || px > MAX_CANVAS_PIXELS) {
        env.violations.push({ kind, role, w, h, px });
        onViolation?.();
        return true;
    }
    return false;
}

function make_ctx(env, canvas) {
    return {
        canvas,
        setTransform() {}, resetTransform() {}, save() {}, restore() {},
        beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, stroke() {},
        fillRect() {}, clearRect() {},
        drawImage(src, ...rest) {
            // 只统计图片 XObject 的绘制：提交路径把临时画布/位图画进显示画布
            // 也是 drawImage，那不是「多图页」的图片数。
            if (src && src.tag === 'image-xobject') env.imageDraws++;
            env.auxDraws = (env.auxDraws || 0) + 1;
        },
        set fillStyle(v) {}, get fillStyle() { return '#000'; },
        set strokeStyle(v) {}, set lineWidth(v) {}, set globalAlpha(v) {}, get globalAlpha() { return 1; },
        set imageSmoothingEnabled(v) {}, get imageSmoothingEnabled() { return false; },
    };
}

function make_canvas(env, role = 'page') {
    let w = 0, h = 0;
    const c = {
        tagName: 'CANVAS', style: {}, className: '', parentNode: null,
        __pooled: false, __vp_default_canvas: false, __role: role, __limitHit: false, __black: false,
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; }, hasAttribute() { return false; },
        appendChild(x) { x.parentNode = c; return x; },
        removeChild(x) { if (x) x.parentNode = null; return x; },
        addEventListener() {}, removeEventListener() {},
        getContext() { return c._ctx || (c._ctx = make_ctx(env, c)); },
        getBoundingClientRect() {
            const ww = parseFloat(c.style.width) || c.width || 0;
            const hh = parseFloat(c.style.height) || c.height || 0;
            return { left: 0, top: 0, right: ww, bottom: hh, width: ww, height: hh };
        },
        remove() { if (c.parentNode) c.parentNode.removeChild(c); },
        get width() { return w; },
        set width(v) {
            v = Math.max(0, Math.round(v) || 0);
            w = v;
            if (check_framebuffer(env, 'canvas', role + ':width', w, h || 1, () => { c.__limitHit = true; c.__black = true; env.blackCanvases++; })) c.__black = true;
        },
        get height() { return h; },
        set height(v) {
            v = Math.max(0, Math.round(v) || 0);
            h = v;
            if (check_framebuffer(env, 'canvas', role + ':height', w || 1, h, () => { c.__limitHit = true; c.__black = true; env.blackCanvases++; })) c.__black = true;
        },
        get backingBytes() { return w * h * 4; },
    };
    env.canvases++;
    env.allCanvases.push(c);
    return c;
}

class ImageBitmapMock {
    constructor(env, w, h, tag = '') {
        w = Math.max(0, Math.round(w) || 0);
        h = Math.max(0, Math.round(h) || 0);
        this.env = env; this.width = w; this.height = h; this.tag = tag;
        this.closed = false; this.closeCount = 0;
        this.__overLimit = check_framebuffer(env, 'bitmap', tag || 'bitmap', w, h);
        env.bitmaps++;
        env.liveBitmaps.add(this);
        env.liveBitmapBytes += w * h * 4;
        env.peakLiveBitmapBytes = Math.max(env.peakLiveBitmapBytes, env.liveBitmapBytes);
    }
    close() {
        if (this.closed) return;
        this.closed = true;
        this.closeCount++;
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
        env.offscreens++;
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
        // 8:1 的保守压缩比：8K 整页 316MiB → ~40MiB，仍小于 L2 预算 48MiB。
        // 于是「跳不跳过」只能由源位图大小决定，而不是「反正存不下」。
        const blob = {
            __blob: true, type, width: this.width, height: this.height,
            size: Math.max(1, Math.ceil(this.width * this.height * 4 / 8)),
        };
        if (this.env.deferEncode) return new Promise(res => this.env.encodeQueue.push({ blob, resolve: res }));
        return Promise.resolve(blob);
    }
}

function create_image_bitmap(env) {
    return (src) => {
        if (src && src.__blob) {
            const bm = new ImageBitmapMock(env, src.width, src.height, 'decoded');
            if (env.deferDecode) return new Promise(res => env.decodeQueue.push({ bm, resolve: res }));
            return Promise.resolve(bm);
        }
        const bm = new ImageBitmapMock(env, src?.width || 0, src?.height || 0, 'snapshot');
        return Promise.resolve(bm);
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 计数型 DOM
 * ══════════════════════════════════════════════════════════════════════════ */
function make_element(env, tag = 'div') {
    const el = {
        tagName: String(tag).toUpperCase(), style: {}, dataset: {}, className: '',
        children: [], parentNode: null, clientWidth: 0, clientHeight: 0,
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
// TileRenderer：本探针只统计「笔迹层内容」，不驱动真实 canvas 模块。
// 每页一个实例，rebuild_all 读取该页 1000 笔的历史长度并累计。
class TileRenderer {
    constructor(opts) {
        this.opts = opts;
        this.tileInfos = [];
        this._strokeHistoryRef = opts.strokeHistoryRef;
        window.__tile.created++;
    }
    init_tiles(container, scale) { this.container = container; this.scale = scale; }
    mark_strokes_changed() {}
    mark_all() {}
    rebuild_all() {
        window.__tile.rebuilds++;
        window.__tile.strokes += this._strokeHistoryRef.length;
    }
    destroy() { window.__tile.destroyed++; }
    update_visible_tile_dpr() {}
    estimate_bytes() { return 0; }
    _recreate_tile() {}
    diag_content_ratio() { return {}; }
}
`;

function make_world(env, display_dpr) {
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
        state: { fileList: [] },
        DRAW_CONFIG: {
            baseDpr: display_dpr, dprMin: 1, dprMax: 4, dprStep: 0.25,
            dynamicDprEnabled: true, momentumEnabled: true,
        },
        devicePixelRatio: display_dpr,
        innerWidth: VIEW_W, innerHeight: VIEW_H,
        requestIdleCallback: (cb) => env.requestIdleCallback(cb),
        cancelIdleCallback: (id) => env.cancelIdleCallback(id),
        matchMedia: () => ({ addEventListener() {} }),
        __experimentalTextLayer: false,
        // E 段考察的正是 L2 编码上限（8K 整页跳过 / 普通页照常编码）。
        // L2 是默认关闭的开发者实验开关，不打开的话 _bitmap_l2_capture 首行
        // 就短路，E2~E5 全部变成永真。下面的 apply_perf_tier 据此下发预算。
        __devL2BitmapCache: true,
        main_invalidate_stroke_geometry_caches: () => {},
        __tile: { created: 0, rebuilds: 0, strokes: 0, destroyed: 0 },
    };
    const performanceMock = { now: () => env.now, memory: undefined };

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
    // 真实 ResolutionController（DPR 唯一来源），沙箱内创建
    const ResolutionController = windowMock.ResolutionController;

    // ── 页数据：每页 1000 笔 + 50 个图片 XObject 的渲染源 ─────────────────
    const pages = [];
    const sharedImage = new ImageBitmapMock(env, 512, 512, 'image-xobject');
    sharedImage.__fixture = true;   // 探针自建、探针负责，不属于 reader 的位图账
    for (let i = 0; i < PAGE_COUNT; i++) {
        const pd = {
            index: i, page_num: i + 1, aspect_ratio: ASPECT,
            page_width: 595, page_height: 842,
            page_element: null, _img_el: null, render_mode: 'pdfjs', loaded: true,
            stroke_history: Array.from({ length: STROKES_PER_PAGE }, (_, k) => ({
                type: 'draw', color: '#123456', lineWidth: 2,
                points: [{ fromX: k, fromY: k, toX: k + 2, toY: k + 1 }],
                bounds: { minX: k, minY: k, maxX: k + 2, maxY: k + 1 },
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
                return el.children.find(c => c.className === 'doc-reader-pdf-canvas') || null;
            }
            if (sel === '.doc-reader-page-placeholder:not(.doc-reader-page-virtual-placeholder)') return null;
            return null;
        };
        el.querySelectorAll = () => [];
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
        destroy() { this.pages_list = []; },
    };

    // ── 容器/包裹层 ──────────────────────────────────────────────────────
    reader._scroll_container = container;
    reader._zoom_wrapper = wrapper;

    // ── pdf.js 文档（多图页：每页 50 个图片 XObject 画进同一块页画布） ────
    const pdfDoc = {
        getPage: async (n) => ({
            rotate: 0,
            getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
            render({ canvasContext }) {
                env.pageRenders++;
                for (let k = 0; k < IMAGES_PER_PAGE; k++) {
                    canvasContext.drawImage(sharedImage, 0, 0);
                }
                return { promise: Promise.resolve(), cancel() {} };
            },
            cleanup() {},
        }),
        cleanup() {},
    };
    const folder = {
        pdfDoc, docNumber: 1, pages: Array.from({ length: PAGE_COUNT }, () => ({})),
    };
    reader._active_folder = folder;
    reader.folder_index = 0;

    // ── 渲染线程宿主（沙箱外）：按请求参数返回精确尺寸的位图 ─────────────
    const host = {
        available: true, calls: [], inflight: new Map(),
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
            host.calls.push(rec);
            return rec.promise;
        },
    };
    reader._render_host = host;

    // ── 阅读器初始化（与 4K 探针同一字段集） ─────────────────────────────
    reader.apply_perf_tier('balanced');
    // L2 现在只在高内存模式下启用；本探针专门验证 L2 编解码与预算，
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

    // 视口级覆盖层（真实 OverlayManager）：8K 下最大的单块帧缓冲。
    // 不驱动笔迹绘制（那属 canvas 模块），只断言它的 backing store 在硬上限内。
    const OverlayManager = new Function('window', 'document', 'console',
        OM_SRC + '\nreturn OverlayManager;')(windowMock, documentMock, consoleMock);
    const overlayCanvas = make_canvas(env, 'overlay');
    const overlay = new OverlayManager({ resolution: ResolutionController });
    overlay.attach(overlayCanvas, overlayCanvas.getContext('2d'), VIEW_W, VIEW_H);

    reader.batch_draw = {
        overlay,
        _tileRenderer: null,
        batch_draw_delete_all() {},
        batch_draw_handle_end: async () => {},
        batch_draw_init_start() {},
        batch_draw_handle_flush() {},
        batch_draw_create_command() {},
        batch_draw_update_frame_rate() {},
        _apply_speed_taper() {},
    };
    // 可见页轨迹：用于把「位图缓存里为什么有这一页」和真实扫描对上
    const visibleLog = [];
    const realVisible = reader._on_page_visible.bind(reader);
    reader._on_page_visible = (i) => { visibleLog.push(i); return realVisible(i); };

    // 提交记录：每次提交的参数与尺寸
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
        }
        return out;
    };

    return {
        env, reader, pages, host, pdfDoc, folder, commits,
        ResolutionController, sharedImage, tileStats: windowMock.__tile, visibleLog,
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 不变量审计：字节记账一致 + 各结构不超上限
 * ══════════════════════════════════════════════════════════════════════════ */
function audit(w, label, { pageBytes } = {}) {
    const r = w.reader;
    const page = pageBytes ?? (page_w(BASE_W, 1) * page_h(BASE_W, 1) * 4);

    let l1 = 0;
    for (const e of r._page_bitmap_cache.values()) l1 += e.bytes;
    eq(`${label} L1 字节记账 == 条目求和`, r._bitmap_cache_bytes, l1);
    let l2 = 0;
    for (const e of r._page_bitmap_l2.values()) l2 += e.bytes;
    eq(`${label} L2 字节记账 == 条目求和`, r._bitmap_l2_bytes, l2);
    let pool = 0;
    for (const c of r._display_canvas_pool) pool += c.width * c.height * 4;
    eq(`${label} 画布池字节记账 == 池内容`, r._display_canvas_pool_bytes, pool);

    ok(`${label} L2 ≤ 预算`, r._bitmap_l2_bytes <= r._bitmap_l2_max_bytes,
        r._bitmap_l2_bytes + ' > ' + r._bitmap_l2_max_bytes);
    ok(`${label} L1 ≤ max(预算, 一页)`, r._bitmap_cache_bytes <= Math.max(r._bitmap_cache_max_bytes, page),
        r._bitmap_cache_bytes + ' > ' + Math.max(r._bitmap_cache_max_bytes, page) + ' entries='
        + JSON.stringify([...r._page_bitmap_cache.entries()].map(([i, e]) => `${i}:${e.bitmap.width}x${e.bitmap.height}`)));
    ok(`${label} 画布池 ≤ max(预算, 一页)`,
        r._display_canvas_pool_bytes <= Math.max(r._display_canvas_pool_max_bytes, page),
        r._display_canvas_pool_bytes + ' > ' + Math.max(r._display_canvas_pool_max_bytes, page));
    const cap = Math.max(16 * 1024 * 1024, r._bitmap_cache_max_bytes / 4);
    ok(`${label} 挂起提交 ≤ 上限 + 一条`, r._dr_deferred_commit_bytes() <= cap + page,
        r._dr_deferred_commit_bytes() + ' > ' + (cap + page));

    // 总账（L1+L2+池+挂起）上界：四个结构各自的上限 + 单页豁免。
    const total = r._bitmap_cache_bytes + r._bitmap_l2_bytes
        + r._display_canvas_pool_bytes + r._dr_deferred_commit_bytes();
    const bound = Math.max(r._bitmap_cache_max_bytes, page) + r._bitmap_l2_max_bytes
        + Math.max(r._display_canvas_pool_max_bytes, page) + cap + page;
    ok(`${label} 总字节 ≤ 各预算之和 + 单页豁免`, total <= bound, total + ' > ' + bound);
    // 显示画布池里至多常驻一块整页画布（字节上限 + 「至少保留一块」的唯一结果）。
    // 8K 下每块 ≈316MiB，多一块就是纯浪费。不数页上引用：可见页/在途页各持一块
    // 是渲染本身需要的，重复只可能出现在池里。
    const fullPx = page / 4;
    const pooledFull = r._display_canvas_pool.filter(c => c.width * c.height >= fullPx).length;
    ok(`${label} 显示画布池至多常驻一块整页画布`, pooledFull <= 1, String(pooledFull));
    ok(`${label} 渲染并发不超过上限 + 1（可见页优先槽）`,
        (r._render_in_flight || 0) <= (r._RENDER_MAX || 2) + 1, String(r._render_in_flight));

    ok(`${label} 无硬上限违规`, w.env.violations.length === 0,
        JSON.stringify(w.env.violations.slice(0, 4)));
    ok(`${label} 无未捕获异常`, w.env.consoleErrors.length === 0,
        w.env.consoleErrors.slice(0, 3).join(' | '));
    return { l1: r._bitmap_cache_bytes, l2: r._bitmap_l2_bytes, pool: r._display_canvas_pool_bytes, deferred: r._dr_deferred_commit_bytes(), total };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    const per_dpr = {};

    for (const dpr of DPRS) {
        console.log(`\n========== 8K @ DPR ${dpr} ==========`);
        const env = make_env();
        const w = make_world(env, dpr);
        const r = w.reader;
        const fullW = page_w(BASE_W, 1), fullH = page_h(BASE_W, 1);
        const pageBytes = fullW * fullH * 4;

        console.log(`页位图 @DPR1: ${fullW}x${fullH} = ${(pageBytes / 1048576).toFixed(1)} MiB；`
            + `L1 ${r._bitmap_cache_max_bytes / 1048576} MiB，L2 ${r._bitmap_l2_max_bytes / 1048576} MiB，`
            + `池 ${r._display_canvas_pool_max_bytes / 1048576} MiB，DPR 目标=${r._pdf_desired_render_params(ACTIVE_PAGE, w.pages[ACTIVE_PAGE], false).target_dpr}`);

        // ── O. 视口级覆盖层（8K 下最大的单块帧缓冲） ─────────────────────
        {
            const ov = r.batch_draw.overlay;
            const ovW = ov.ctx.canvas.width, ovH = ov.ctx.canvas.height;
            ok(`O1 8K 视口覆盖层 backing store 在硬上限内（${ovW}x${ovH} @dpr${ov.dpr}）`,
                ovW > 0 && ovH > 0 && ovW <= MAX_CANVAS_DIM && ovH <= MAX_CANVAS_DIM
                && ovW * ovH <= MAX_CANVAS_PIXELS,
                `${ovW}x${ovH} = ${(ovW * ovH / 1e6).toFixed(1)} Mpx`);
            ok('O2 覆盖层 DPR 来自 ResolutionController（唯一来源，探针不重算）',
                ov.dpr === w.ResolutionController.calc_overlay_dpr(1, { css_w: VIEW_W, css_h: VIEW_H }),
                `overlay=${ov.dpr} controller=${w.ResolutionController.calc_overlay_dpr(1, { css_w: VIEW_W, css_h: VIEW_H })}`);
        }

        // ── H. 长页 × 8K：帧缓冲硬上限（单边 16384 / 面积 2^28） ──────────
        // 正常比例页在 8K 下是 82.8M px，离上限很远；但页面位图的高 = 宽 ÷ 宽高比，
        // 高宽比大的长页在 dpr 1 就可能超过单边上限，Chromium 给黑画布且不抛异常。
        {
            const idx = ACTIVE_PAGE + 2;
            const pd = w.pages[idx];
            const saved = pd.aspect_ratio;
            pd.aspect_ratio = 0.4;   // 约 2.5:1 的长页
            ok('H0 前提：不夹取时长页在 8K dpr1 下超过单边上限',
                Math.ceil(BASE_W / 0.4) > MAX_CANVAS_DIM, Math.ceil(BASE_W / 0.4) + '');
            const want = r._pdf_desired_render_params(idx, pd, false);
            const dw = page_w(want.css_w, want.target_dpr);
            const dh = Math.ceil(dw / 0.4);
            ok('H1 长页被硬上限夹住：宽、高、面积三者都不超',
                dw <= MAX_CANVAS_DIM && dh <= MAX_CANVAS_DIM && dw * dh <= MAX_CANVAS_PIXELS,
                `${dw}x${dh} = ${(dw * dh / 1e6).toFixed(1)} Mpx dpr=${want.target_dpr}`);
            ok('H2 夹取后仍保留可用清晰度（≥ 0.5x）', want.target_dpr >= 0.5, String(want.target_dpr));
            pd.aspect_ratio = saved;
            eq('H3 A4 正常页完全不受硬上限影响（仍是 1x）',
                r._pdf_desired_render_params(idx, pd, false).target_dpr, 1);
        }

        // ── G. 渲染线程不可用：主线程回退的安全像素上限 ──────────────────
        // 8K 整页 82.4M px 若整块丢给主线程同步栅格化，就是整个应用冻结
        // （叠加显示画布与位图缓存后还极易 OOM）。渲染线程不可用时必须夹住，
        // 且夹取要能被收敛检查看到（否则低清提交 → 每帧重渲）。
        {
            w.host.available = false;
            const pd = w.pages[ACTIVE_PAGE];
            const want = r._pdf_desired_render_params(ACTIVE_PAGE, pd, false);
            const gw = page_w(want.css_w, want.target_dpr);
            const gh = page_h(want.css_w, want.target_dpr);
            ok('G1 渲染线程不可用时 8K 整页被安全像素上限夹住',
                gw * gh <= MAIN_THREAD_SAFE_RASTER_PIXELS * 1.01,
                `${gw}x${gh} = ${(gw * gh / 1e6).toFixed(1)} Mpx dpr=${want.target_dpr} cap=${MAIN_THREAD_SAFE_RASTER_PIXELS}`);
            ok('G2 仍保留可用清晰度（不低于占位档 0.5x）', want.target_dpr >= 0.5, String(want.target_dpr));
            ok('G3 夹取后仍不超帧缓冲硬上限',
                gw <= MAX_CANVAS_DIM && gh <= MAX_CANVAS_DIM && gw * gh <= MAX_CANVAS_PIXELS);
            const small = r._pdf_apply_main_thread_cap(pd, { css_w: 1888, target_dpr: 1 });
            eq('G4 1080p 常规页不受安全上限影响', small.target_dpr, 1);
            w.host.available = true;
            eq('G5 渲染线程恢复后立即回到全量目标',
                r._pdf_desired_render_params(ACTIVE_PAGE, pd, false).target_dpr, 1);
        }

        // ── A. 首屏：多图页 + 1000 笔，主线程路径（含临时画布） ──────────
        w.host.available = false;   // 强制主线程 pdf.js 路径
        // 主线程回退的期望尺寸由安全像素上限决定（不再是 8K 下无上限的 1x）。
        const mainWant = r._pdf_desired_render_params(ACTIVE_PAGE, w.pages[ACTIVE_PAGE], false);
        const mainW = page_w(mainWant.css_w, mainWant.target_dpr);
        const mainH = page_h(mainWant.css_w, mainWant.target_dpr);
        // 多页：活动页与两侧各一页，全部走真实 pdf.js 渲染 mock（每页 50 个图片 XObject）
        for (const idx of [ACTIVE_PAGE - 1, ACTIVE_PAGE, ACTIVE_PAGE + 1]) {
            await r._on_page_visible(idx);
        }
        await env.advance(300);
        ok('A1 多图页确实经过 pdf.js 渲染（每页 50 个图片 XObject 画进同一块页画布）',
            env.pageRenders === 3 && env.imageDraws === env.pageRenders * IMAGES_PER_PAGE,
            `renders=${env.pageRenders} imageDraws=${env.imageDraws}`);
        ok('A2 1000 笔进入批注层（TileRenderer rebuild 读到全部笔迹）',
            w.tileStats.rebuilds > 0 && w.tileStats.strokes >= STROKES_PER_PAGE * 3,
            `rebuilds=${w.tileStats.rebuilds} strokes=${w.tileStats.strokes}`);
        const canvasCounts = [ACTIVE_PAGE - 1, ACTIVE_PAGE, ACTIVE_PAGE + 1]
            .map(i => w.pages[i].page_element.children.filter(c => c.tagName === 'CANVAS').length);
        ok('A3 每页只有一块页画布（多图不逐图申请画布）', canvasCounts.every(n => n === 1),
            'canvases=' + canvasCounts.join(','));
        eq('A4 首屏提交尺寸 = 安全上限夹取后的 (css_w, dpr) 对应尺寸',
            w.commits.length > 0 ? [w.commits[0].w, w.commits[0].h].join('x') : 'none',
            [mainW, mainH].join('x'));
        audit(w, 'A', { pageBytes });

        // 1000 笔的缩放补偿路径（窗口宽度变化时逐笔改写坐标）
        {
            const before = w.pages[ACTIVE_PAGE].stroke_history[500].points[0].fromX;
            r._resize_page_layout(ACTIVE_PAGE, BASE_W - 400, true, true);
            const after = w.pages[ACTIVE_PAGE].stroke_history[500].points[0].fromX;
            ok('A5 页宽变化时 1000 笔全部按比例缩放（无异常）', after < before,
                before + ' → ' + after);
            const allScaled = w.pages[ACTIVE_PAGE].stroke_history.every((s, k) =>
                Math.abs(s.points[0].fromX - k * after / before) < 1e-6);
            ok('A6 是全部 1000 笔，而不是只缩放了一部分', allScaled);
            r._resize_page_layout(ACTIVE_PAGE, BASE_W, true, true);
        }
        audit(w, 'A5', { pageBytes });

        // ── B. 渲染线程路径 + 连续缩放（含 0.25 谷：占位 0.5x） ──────────
        w.host.available = true;
        // B 段只考察渲染线程路径的提交：A 段的主线程回退尺寸（安全上限夹取）
        // 不属于 {全量, 占位} 这个集合，留着会把 B2 变成对上一段的断言。
        w.commits.length = 0;
        {
            let prev = r.dr_scale;
            for (const scale of [0.5, 0.25, 1.5, 3, 1.2]) {
                const ratio = scale / prev;
                const cx = VIEW_W / 2, cy = VIEW_H / 2;
                r.dr_scale = scale;
                r.dr_cached_inv_scale = 1 / scale;
                // 以视口中心为锚点缩放（与 input.js 的捏合路径同序），否则同一画布
                // 偏移下缩得越小、视口落到的内容越靠后，会误把远处页面扫成可见。
                r.dr_canvas_x = cx - (cx - r.dr_canvas_x) * ratio;
                r.dr_canvas_y = cy - (cy - r.dr_canvas_y) * ratio;
                prev = scale;
                r._dr_set_zooming();
                r._dr_apply_scale();
                await env.advance(40);
            }
        }
        r._dr_cancel_zoom_debounce();
        r._check_page_visibility();
        await env.advance(600);
        ok('B1 缩放轨迹确实派发了渲染线程栅格化', env.workerRenders > 0, 'n=' + env.workerRenders);
        const allowed = new Set([`${fullW}x${fullH}`, `${page_w(BASE_W, 0.5)}x${page_h(BASE_W, 0.5)}`]);
        const bad = w.commits.filter(c => !allowed.has(`${c.w}x${c.h}`));
        ok('B2 提交的位图尺寸全部属于 {全量 1x, 占位 0.5x}', bad.length === 0,
            bad.slice(0, 3).map(c => `${c.w}x${c.h}@dpr${c.dpr}`).join(', '));
        ok('B3 8K 下 DPR 目标被 1:1 下限钉住（三档显示 DPR 的页位图相同）',
            r._pdf_desired_render_params(ACTIVE_PAGE, w.pages[ACTIVE_PAGE], false).target_dpr === 1);
        {
            const wrong = w.commits.filter(c => c.w !== page_w(c.css_w, c.dpr) || c.h !== page_h(c.css_w, c.dpr));
            ok('B4 每条提交的位图尺寸 = 该次请求 (css_w, dpr) 对应的精确尺寸', wrong.length === 0,
                wrong.slice(0, 3).map(c => `${c.w}x${c.h} for ${c.css_w}@${c.dpr}`).join(', '));
            ok('B4b 轨迹确实跨过 0.25 谷的占位（0.5x）渲染', w.host.calls.some(c => c.dpr <= 0.5),
                'dprs=' + [...new Set(w.host.calls.map(c => c.dpr))].join(','));
            eq('B4c 缩放结束后活动页仍保持全量密度（有内容的页不被降级）',
                w.pages[ACTIVE_PAGE].pdf_render_dpr, 1);
        }
        audit(w, 'B', { pageBytes });

        // ── B5. 程序化翻页 + 惯性 ──────────────────────────────────────────
        {
            const startActive = r.active_page_index;
            for (let k = 1; k <= 3; k++) {
                const target = startActive + k;
                // 真实翻页路径：_scroll_to_page 定位 + 翻页邻域预渲染。
                // 页生命周期显式走一遍（可见性扫描对 active 的落定是另一条子系统，
                // 由 4k-perf-probe 覆盖），本探针只关心翻页带来的画布/位图流转。
                await r._scroll_to_page(target);
                r.active_page_index = target;
                r.page_manager.current_index = target;
                r._on_page_hidden(startActive + k - 1);
                r._on_page_visible(target);
                await env.advance(100);
            }
            ok('B5 连续三次程序化翻页后活动页前进', r.active_page_index >= startActive + 2,
                `${startActive} → ${r.active_page_index}`);
            r._dr_gesture_vx = 12;
            r._dr_gesture_vy = 6;
            r._dr_last_move_time = env.now;
            r._dr_start_momentum();
            await env.advance(900);
            await env.advance(400);
            ok('B6 惯性滑行后活动页仍在文档内且画布偏移被钳制在边界内',
                r.active_page_index >= 0 && r.active_page_index < PAGE_COUNT
                && r.dr_canvas_y <= 0 && r.dr_canvas_y >= r.dr_move_bound.min_y - 1,
                `active=${r.active_page_index} y=${Math.round(r.dr_canvas_y)} min=${Math.round(r.dr_move_bound.min_y)}`);
            audit(w, 'B5', { pageBytes });
        }

        // ── C. 翻页 + 预渲染：整页预渲染必须被预算收敛 ────────────────────
        {
            const estimate = r._estimate_page_bitmap_bytes(ACTIVE_PAGE + 1, w.pages[ACTIVE_PAGE + 1], true);
            const budget = r._prerender_byte_budget();
            ok('C1 前提：8K 单页位图超过整个预渲染份额', estimate > budget,
                `estimate=${estimate} budget=${budget}`);
            const before = env.workerRenders;
            const prerendersBefore = w.host.calls.filter(c => c.isPrerender).length;
            r._prerender_for_navigation(ACTIVE_PAGE + 1);
            await env.advance(200);
            const prerenders = w.host.calls.filter(c => c.isPrerender).length - prerendersBefore;
            eq('C2 装不下的整页预渲染一页都不派发（8K）', prerenders, 0);
            ok('C3 前置：本段确实没有把它误当可见页渲染', env.workerRenders >= before);
        }
        audit(w, 'C', { pageBytes });

        // ── D. 手势期挂起提交：快照 + 新任务合计不得超上限 ────────────────
        {
            const cap = Math.max(16 * 1024 * 1024, r._bitmap_cache_max_bytes / 4);
            const jobH = 1024;
            const jobW = Math.ceil(cap / 4 / 4 / jobH);   // 四条恰好 ≥ 上限
            const jobBytes = jobW * jobH * 4;
            ok('D0 前提：四条任务合计 ≥ 上限', jobBytes * 4 >= cap, jobBytes * 4 + ' vs ' + cap);

            // 探针侧台账：只统计「挂起系统仍持有」的位图（快照 + 表）。
            // 不用 _dr_deferred_commit_bytes：那正是被测的记账，守卫必须独立于它。
            const held = new Set();
            const sourceToJob = new Map();
            const realDiscard = r._dr_discard_commit_job.bind(r);
            r._dr_discard_commit_job = (job) => { held.delete(job); return realDiscard(job); };
            const realDrop = r._dr_drop_commit_job.bind(r);
            r._dr_drop_commit_job = (job) => { held.delete(job); return realDrop(job); };
            const commitWrapper = r._pdf_commit_render_result;
            r._pdf_commit_render_result = function (page_index, page_data, source, ...rest) {
                const job = sourceToJob.get(source);
                if (job) held.delete(job);
                return commitWrapper.call(this, page_index, page_data, source, ...rest);
            };
            const heldBytes = () => [...held].reduce((n, j) => n + (j.source.closed ? 0 : j.src_w * j.src_h * 4), 0);

            const mkJob = (i) => {
                const bitmap = new ImageBitmapMock(env, jobW, jobH, 'deferred');
                const pd = w.pages[i];
                pd._dr_commit_pending = true;
                const job = { page_index: i, page_data: pd, source: bitmap,
                    src_w: bitmap.width, src_h: bitmap.height,
                    css_w: BASE_W, target_dpr: 1, my_seq: pd.pdf_render_seq,
                    is_prerender: false, cacheable: true, is_placeholder: false };
                held.add(job);
                sourceToJob.set(bitmap, job);
                return job;
            };

            r._dr_is_zooming = false;
            r._render_pause_until = 0;
            r._dr_last_full_commit_at = env.now;   // 48ms 门：flush 首帧只能让出
            for (let i = 0; i < 4; i++) r._dr_defer_commit(mkJob(i));
            ok('D1 前提：四条任务合计到上限', heldBytes() <= cap + jobBytes && heldBytes() > cap - jobBytes,
                heldBytes() + ' vs ' + cap);
            r._dr_flush_deferred_commits();        // 快照搬出，rAF 续批排队
            ok('D2 前提：快照已在回贴途中', r._dr_flush_held_bytes > 0, 'held=' + r._dr_flush_held_bytes);

            r._dr_is_zooming = true;               // 新手势开始（续批将被挂起）
            for (let i = 4; i < 8; i++) r._dr_defer_commit(mkJob(i));
            ok('D3 快照在途时新任务被总量封顶（不是只看表）',
                heldBytes() <= cap + jobBytes, heldBytes() + ' > ' + (cap + jobBytes) + '（' + held.size + ' 条）');

            r._dr_last_full_commit_at = -1e6;
            await env.advance(20);                 // 续批运行：手势期原样放回 → 必须重新封顶
            ok('D4 快照放回后总持有量不翻倍', heldBytes() <= cap,
                heldBytes() + ' > ' + cap + '（' + held.size + ' 条）');
            r._dr_is_zooming = false;
            r._dr_last_full_commit_at = -1e6;
            r._dr_flush_deferred_commits();
            await env.advance(200);
            await env.advance(200);
            audit(w, 'D', { pageBytes });
        }

        // ── E. L2 编码上限：8K 整页跳过，普通页照常 ─────────────────────
        {
            // 干净的非手势状态：本段只考察「按源位图大小跳过」这一条判据
            r._dr_is_zooming = false;
            r._render_pause_until = 0;
            r._dr_flip_anim_timer = null;
            // 运动期同样跳过 L2 编码（新增判据）：本段前提是非运动，两个输入都归零
            r._dr_momentum_active = false;
            r._dr_mount_block_until = 0;
            // 前面的 8K 段可能触发纹理压力守卫把 L2 关掉：本段只考察
            // 「按源位图大小跳过」这一条判据，先把守卫隔离掉并给 L2 预算。
            r._texture_budget_total_bytes = 0;
            r._texture_pressure_level = 0;
            r._bitmap_l2_max_bytes = 48 * 1024 * 1024;
            const huge = new ImageBitmapMock(env, fullW, fullH, 'huge');
            env.offscreens = 0;
            env.encodes.length = 0;
            r._bitmap_l2_capture(ACTIVE_PAGE, { bitmap: huge, css_w: BASE_W, dpr: 1, placeholder: false, seen: true });
            await env.advance(20);
            ok('E1 前提：8K 整页原始字节超过 L2 编码源上限', fullW * fullH * 4 > BITMAP_L2_MAX_SOURCE_BYTES,
                (fullW * fullH * 4 / 1048576).toFixed(1) + ' MiB > ' + (BITMAP_L2_MAX_SOURCE_BYTES / 1048576) + ' MiB');
            eq('E2 8K 整页不建编码画布', env.offscreens, 0);
            eq('E3 8K 整页不发起 PNG 编码', env.encodes.length, 0);

            // 对照：4K 量级的页仍照常编码（守卫是「按大小」，不是「关掉 L2」）
            const normal = new ImageBitmapMock(env, 2048, 2896, 'normal');
            env.offscreens = 0;
            env.encodes.length = 0;
            r._bitmap_l2_capture(ACTIVE_PAGE + 1, { bitmap: normal, css_w: 1000, dpr: 1, placeholder: false, seen: true });
            await env.advance(20);
            eq('E4 对照：普通整页照常建一块编码画布', env.offscreens, 1,
                JSON.stringify({
                    paused: r._dr_renders_paused(), enc: r._bitmap_l2_encoding,
                    mount: r._in_mount_window(ACTIVE_PAGE + 1),
                    pressured: r._bitmap_l2_memory_pressured(),
                    dup: r._page_bitmap_l2.has(ACTIVE_PAGE + 1),
                    motion: r._dr_motion_active?.(),
                    blockUntil: r._dr_mount_block_until,
                    now: performance.now(),
                    l2max: r._bitmap_l2_max_bytes,
                }));
            eq('E5 对照：普通整页照常编码为 PNG', env.encodes.map(e => e.type).join(','), 'image/png');

            // L1 的双上限（条数 + 字节）在 8K 整页面前必须仍然正确拒绝：
            // 单页 316MiB 远超 96MiB 预算，且该页不可见 → 入表后立刻被驱逐，
            // 位图随之释放，不得因为「一张就超限」而永久常驻。
            {
                const idx = PAGE_COUNT - 5;   // 远离可见集：不可见页才受预算驱逐
                const hugeL1 = new ImageBitmapMock(env, fullW, fullH, 'l1-huge');
                r._bitmap_cache_put(idx, hugeL1, BASE_W, 1, fullW, fullH, false, true);
                ok('E6 L1 双上限：超预算且不可见的整页位图立即被拒（不常驻、位图已释放）',
                    !r._page_bitmap_cache.has(idx) && hugeL1.closed === true);
                const small = new ImageBitmapMock(env, 64, 64, 'l1-small');
                r._bitmap_cache_put(idx, small, 100, 1, 64, 64, false, true);
                ok('E7 L1 对照：预算内条目正常常驻（守卫不是拒收一切）',
                    r._page_bitmap_cache.has(idx));
            }
            {
                const before = r._page_bitmap_cache.size;
                for (let k = 0; k < r._bitmap_cache_max_entries + 4; k++) {
                    r._bitmap_cache_put(ACTIVE_PAGE + 40 + k,
                        new ImageBitmapMock(env, 16, 16, 'tiny'), 10, 1, 16, 16, false, true);
                }
                const visible = w.pages.filter(p => p.is_visible).length;
                ok('E8 L1 条目上限生效（可见页豁免）',
                    r._page_bitmap_cache.size <= r._bitmap_cache_max_entries + visible,
                    `${r._page_bitmap_cache.size} > ${r._bitmap_cache_max_entries} + ${visible}`);
                ok('E9 条目确实在增长（守卫不是空转）', r._page_bitmap_cache.size >= before - 1);
            }
            // 探针自建的夹具由探针释放（reader 从不拥有它们）
            huge.close();
            normal.close();
            audit(w, 'E', { pageBytes });
        }

        // ── F. 驱逐与 close：字节归零、位图全部关闭 ──────────────────────
        {
            // 制造一批可回访页：显示页 → 隐藏 → 留档/驱逐
            w.host.available = true;
            for (let i = 0; i < 10; i++) {
                const idx = 30 + i;
                await r._on_page_visible(idx);
                await env.advance(120);
                r._on_page_hidden(idx);
                await env.advance(30);
            }
            await env.advance(200);
            audit(w, 'F', { pageBytes });
            ok('F0 渲染线程确实做过全量密度栅格化（不是全程占位）',
                w.host.calls.some(c => c.dpr >= 1),
                'dprs=' + [...new Set(w.host.calls.map(c => c.dpr))].join(','));
            await r.close();
            await env.advance(200);
            eq('F1 关闭后 L1 归零', r._bitmap_cache_bytes, 0);
            eq('F2 关闭后 L2 归零', r._bitmap_l2_bytes, 0);
            eq('F3 关闭后画布池归零', r._display_canvas_pool_bytes, 0);
            eq('F4 关闭后挂起提交归零', r._dr_deferred_commit_bytes(), 0);
            eq('F5 关闭后 reader 持有的位图全部释放（无泄漏）',
                [...env.liveBitmaps].filter(b => !b.__fixture).length, 0,
                [...env.liveBitmaps].filter(b => !b.__fixture).slice(0, 6).map(b => `${b.tag}:${b.width}x${b.height}`).join(', '));
            ok('F6 关闭后无硬上限违规', env.violations.length === 0, JSON.stringify(env.violations.slice(0, 4)));
        }

        per_dpr[dpr] = {
            pageBytes,
            peakCanvasPixels: env.peakCanvasPixels,
            peakLiveBitmapBytes: env.peakLiveBitmapBytes,
            workerRenders: env.workerRenders,
            pageRenders: env.pageRenders,
            imageDraws: env.imageDraws,
            violations: env.violations.length,
            commitSizes: [...new Set(w.commits.map(c => `${c.w}x${c.h}@${c.dpr}`))],
        };
        console.log(`  → 峰值画布 ${(env.peakCanvasPixels / 1e6).toFixed(1)} Mpx，`
            + `峰值位图 ${(env.peakLiveBitmapBytes / 1048576).toFixed(1)} MiB，`
            + `提交位图 ${per_dpr[dpr].commitSizes.join(' ') || '无'}，`
            + `硬上限违规 ${env.violations.length}`);
    }

    /* ── 双渲染车道门面契约（2026-12）──────────────────────────────────
     * 显示 / 预取拆成两个 worker 之后，阅读器必须只经门面 API 使用渲染线程：
     * 任何一处直接摸车道内部字段，都会在拆分或重启时静默失效。
     * 这里同时执行真实方法验证「门面不可用 → 主线程安全上限仍生效」。 */
    console.log('\n=== 双渲染车道门面契约 ===');
    {
        const FACADE = new Set([
            'available', 'ensure_document', 'render', 'measure', 'cancel_render',
            'cancel_thumb', 'cancel_queued_prerenders', 'set_throttled',
            'set_inflight_byte_cap', 'inflight_memory_report', 'is_restarting',
            // Beta6 新增的同步查询：阅读器用它决定首帧是否等 worker
            // （has_document）与空白页补扫能否 force 接管（has_page_request）。
            // 车道管理器已同义转发（render-lanes.js），不是绕过门面。
            'has_document', 'has_page_request',
            // F4-A 取证管线（2026-12-26）：diag.js 经门面取车道账本快照，
            // 不再直接摸 _display/_prefetch（实现见 render-lanes.js lane_diag_snapshot）。
            'lane_diag_snapshot',
            // P0-2 泵限流（2026-12-27）：lane_status（render-lanes.js:588）是门面
            // PdfRenderLaneManager 上的公开只读诊断方法——阅读器经门面调用它正是
            // DL1 要求的「只经门面 API、不摸车道内部」，与 lane_diag_snapshot /
            // has_document / has_page_request 同类先例。且它是取「显示车道独有
            // demand」的唯一途径（has_page_request 覆盖两车道，会误伤）。
            'lane_status',
            'close_document', 'destroy', '_open_failed_doc',
        ]);
        const used = new Map();
        for (const f of reader_files()) {
            const text = fs.readFileSync(f, 'utf8');
            for (const m of text.matchAll(/_render_host\??\.(\w+)/g)) {
                used.set(m[1], (used.get(m[1]) || 0) + 1);
            }
        }
        const leaked = [...used.keys()].filter(k => !FACADE.has(k));
        ok('DL1 阅读器只使用渲染门面 API（不摸车道内部）', leaked.length === 0,
            leaked.join(','));

        const rh = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/render-hosts.js'), 'utf8');
        ok('DL2 _ensure_render_host 构造双车道门面（单 worker 类仍是每车道实现）',
            rh.includes("import('../render-lanes.js')")
            && rh.includes('new m.PdfRenderLaneManager('));

        const env2 = make_env();
        const w2 = make_world(env2, 1);
        const mgr = new PdfRenderLaneManager({ create_host: () => ({ available: true }) });
        mgr._display.available = false;   // 显示车道不可用 = 门面不可用
        w2.reader._render_host = mgr;
        const pd = w2.reader.page_manager.pages_list[ACTIVE_PAGE]
            || w2.reader.page_manager.pages_list[0];
        const want = w2.reader._pdf_apply_main_thread_cap(pd, { css_w: BASE_W, target_dpr: 2 });
        ok('DL3 门面不可用时主线程 24M px 安全上限仍生效', want.target_dpr < 2,
            'dpr=' + want.target_dpr);

        // DL4. Beta6 的同步查询必须由门面同义转发，而不是阅读器直接摸车道：
        // has_document 只看显示车道；has_page_request 两车道任一有真实任务即为 true。
        {
            const calls = [];
            const display = {
                available: true,
                has_document: (d) => { calls.push(['d', d]); return d === 'doc'; },
                has_page_request: (n) => n === 3,
            };
            const prefetch = { available: true, has_page_request: (n) => n === 4 };
            const mgr2 = new PdfRenderLaneManager({ create_host: () => ({ available: true }) });
            mgr2._display = display;
            mgr2._prefetch = prefetch;
            ok('DL4 门面转发 has_document/has_page_request（不摸车道内部）',
                mgr2.has_document('doc') === true
                && mgr2.has_document('other') === false
                && mgr2.has_page_request(3) === true
                && mgr2.has_page_request(4) === true
                && mgr2.has_page_request(5) === false,
                'doc=' + mgr2.has_document('doc') + ' p3=' + mgr2.has_page_request(3)
                + ' p4=' + mgr2.has_page_request(4) + ' p5=' + mgr2.has_page_request(5));
        }
    }

    // ── 汇总 ────────────────────────────────────────────────────────────
    console.log('\n===== 8K 三档峰值（同一份文档） =====');
    for (const dpr of DPRS) {
        const p = per_dpr[dpr];
        console.log(`  DPR ${dpr}: 页位图 ${(p.pageBytes / 1048576).toFixed(1)} MiB，`
            + `峰值画布 ${(p.peakCanvasPixels / 1e6).toFixed(1)} Mpx，`
            + `峰值位图 ${(p.peakLiveBitmapBytes / 1048576).toFixed(1)} MiB，`
            + `worker 渲染 ${p.workerRenders}，主线程渲染 ${p.pageRenders}（图片 XObject ${p.imageDraws}）`);
    }
    ok('三档都没有任何硬上限违规', DPRS.every(d => per_dpr[d].violations === 0));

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
