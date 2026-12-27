/**
 * 4k-perf-probe.mjs —— 4K 高分辨率下阅读器渲染开销的可执行基线探针
 *
 * 目标：给「4K 视口下的阅读器渲染」定一份**可复现**的加权开销基线，并证明
 * 「分辨率/清晰度一点不降」：任何优化都必须让总分下降，同时清晰度快照逐项相等。
 *
 * 做法（与 zoom-perf-probe / zoom-raster-probe 同一套路）：
 *  - 不做源码文本断言，而是把真实的 DocumentReaderManager（含 reader/*.js 全部方法）、
 *    真实的 ResolutionController 与真实的 OverlayManager 装进 vm 沙箱，对它 new 出来的
 *    实例调用**真实方法**：可见性扫描、页可见/隐藏生命周期、_render_pdf_page_direct、
 *    _pdf_commit_render_result（48ms 节流 + 挂起回贴）、位图缓存、显示画布池、
 *    预渲染队列/泵、缩放状态机、惯性平移。
 *  - 只 mock 沙箱外的依赖：worker 渲染（按像素量耗时的假时钟任务）、pdf.js 页对象、
 *    DOM 测量（计数但不真布局）、TileRenderer（未装载）。
 *  - 固定文档（200 页 A4、活动页居中）、固定视口与固定 12 帧轨迹
 *    （1 → 4 → 0.5（含 0.25 谷）→ 3，两次停靠）+ 惯性平移尾。
 *
 * 三个场景（同一轨迹）：
 *   4k     3840×2160 CSS @ DPR 1   —— 4K 窗口 100% 缩放
 *   fhd2   1920×1080 CSS @ DPR 2   —— 同样的**设备像素**数
 *   fhd1   1920×1080 CSS @ DPR 1   —— 对照
 * 4k 与 fhd2 的设备像素相同：覆盖层 backing store 必须逐项相等，瓦片设备像素
 * 在 2% 内相等（页宽 = 视口宽 - 32，DPR 乘法会放大那 32px 的差）。
 *
 * 用法：
 *   node tests/4k-perf-probe.mjs                  # 跑三场景 + 与基线对比 + 守卫
 *   node tests/4k-perf-probe.mjs --print-baseline # 打印可粘回本文件的 BASELINE 块
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

const PRINT_BASELINE = process.argv.slice(2).includes('--print-baseline');

/* ════════════════════════════════════════════════════════════════════════
 * 单位权重表
 *
 * 参照单位 page_visit = 1：一次页级循环迭代（数组读 + 几个比较），约 1µs。
 * 其余权重是「这类工作大约等于多少次 page_visit」的数量级估计，依据写在
 * 每一项后面。它们是**先验估计**，不随实测结果调整；改权重必须同时改理由，
 * 否则基线不再可比（与 zoom-perf-probe 的约定一致）。
 * ════════════════════════════════════════════════════════════════════════ */
const WEIGHTS = {
    // 一次强制同步布局（读 clientWidth / offsetTop / getBoundingClientRect 触发
    // style+layout 刷新）按 ~1ms 估：1ms / 1µs = 1000。
    layout_read: 1000,
    // 参照单位。
    page_visit: 1,
    // _compute_page_layout：分配 2×N 数组 + 逐页写 _cached_top/_cached_h（几十次页级工作）。
    layout_recompute: 50,
    // canvas.width/height 赋值 = 丢弃旧 backing store + 重建合成器纹理。
    // AGENTS.md 记录单次重分配 ≈ 200ms rAF 帧饿；取 10^4 表示「只按一半的可感阻塞计」。
    canvas_realloc_dim: 10000,
    // 释放 backing store（宽/高置 0）：没有重建纹理，但仍是一次显存归还 + 合成层更新。
    canvas_release: 500,
    // 每栅格化一个百万像素（worker 内）：4K 整页 20.5Mpx、1080p 整页 5.0Mpx。
    // pdf.js 整页栅格化在真机上是数百 ms 量级（AGENTS.md：2048 宽 A4 570~1240ms
    // ≈ 5.9Mpx），即 ~100ms/Mpx；这里取 1.5ms/Mpx 是**只计主线程可感的那一部分**
    // （派发、内存带宽与提交等待），完整栅格化在渲染线程、不阻塞交互。
    raster_mpx: 1500,
    // worker 渲染派发：参数计算 + 队列 + 画布取用 + 合流判定（栅格化本身另计）。
    render_dispatch: 2000,
    // 位图缓存 miss = 一次整页栅格化 + GPU 上传的**因果代价**（不含栅格化像素本身）。
    bitmap_miss: 5000,
    // 位图入缓存：Map 写入 + 全表排序（_bitmap_cache_evict 每次 put 都排序）+ 预算扫描。
    bitmap_put: 200,
    // 位图被驱逐/作废：已付的栅格化成果丢失，回访时就是一次未来的 miss。
    bitmap_evict: 2500,
    // 同步提交一帧位图（全幅纹理上传）。
    commit_sync: 3000,
    // 挂起一条提交（手势/48ms 节流）：分配 job、写表、做字节裁剪。
    commit_deferred: 800,
    // 提交被推迟的每一帧（16.7ms）：升清结果晚一帧上屏，用户多一帧模糊。
    commit_delay_frame: 400,
    // 覆盖层清除，按百万设备像素计。全视口 8.3Mpx 一次 ≈ 1000 分，与旧
    // overlay_clear(2000/次) 同量级（旧值按整次调用计，这里按面积，4K 才有区分度）。
    overlay_clear_mpx: 120,
    // 覆盖层整幅快照回写 / 全幅 drawImage，按百万设备像素计（比清除贵：读+写）。
    overlay_redraw_mpx: 180,
    // overlay.invalidate_transform()：字段重置 + 下一帧重读锚点矩形。
    overlay_invalidate: 5,
    // 一次 Path2D 逐点构建。
    path2d_build: 100,
    // 一次 lineTo / quadraticCurveTo。
    stroke_segment: 5,
    // 一次 ctx.stroke()（提交一条路径）。
    stroke_flush: 50,
    // 一帧 rAF 调度。
    raf_callback: 20,
    // 预渲染入队（可被新目标取消/替换）。
    prerender_scheduled: 200,
    // 预渲染真正进入渲染（闸门 + 守卫 + 画布申请）。
    prerender_dispatch: 500,
    // 可见页进入（建层/建 tile/派发渲染）。
    page_visible: 200,
    // 可见页离开（销毁 tile、归还画布、卸载 DOM）。
    page_hidden: 300,
    // 一次可见性扫描的固定开销（二分 + 差集 + 状态机）。
    visibility_scan: 20,
    // 视口外真实 DOM 建层。
    mount_attempt: 500,
    // update_visible_tile_dpr：DPR 重算 + 延迟重建调度（重建里的重分配另计）。
    tile_dpr_update: 100,
    // 边界重算（纯数学）。
    move_bound_compute: 5,
    // ResolutionController.mark_interaction：时间戳写。
    mark_interaction: 1,
    // _dr_mark_render_gesture：期限字段 + 限流调用。
    gesture_mark: 2,
    // setTimeout 分配/清理。
    timer_arm: 5,
    // wrapper transform 样式写（样式失效 + 合成）。
    transform_write: 10,
};

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景参数（输入，不是测出来的结果）
 * ════════════════════════════════════════════════════════════════════════ */
const DOC_PAGES = 200;          // ≥200 页：强制走 DOM 虚拟化（阈值从源码解析后断言）
const ACTIVE_PAGE = 20;         // 首屏活动页
const ASPECT = 595 / 842;       // A4 竖版
const PAGE_GAP = 16;
const PAGE_PAD = 16;
const FRAME_MS = 16.7;
const STOP_SETTLE_MS = 600;     // 停靠静默（覆盖 150ms 缩放收尾 + 一次预渲染）
const FINAL_DRAIN_MS = 4000;    // 末尾排空：让已派发的预渲染/挂起提交全部结算
// 12 帧轨迹：1 → 4 → 0.5（含 0.25 谷）→ 3。两次停靠。
const TRAJECTORY = [1.2, 1.6, 2.0, 2.5, 3.2, 4.0, 3.2, 2.0, 0.5, 0.25, 1.4, 3.0];
const PAUSE_AFTER = new Set([6, 10, 12]);
// 这两帧走滚轮路径（_dr_wheel_frame → _dr_apply_scale），其余走捏合路径。
const WHEEL_FRAMES = new Set([6, 11]);

const SCENES = [
    { id: '4k', label: '3840×2160 CSS @ DPR1（4K 视口）', w: 3840, h: 2160, dpr: 1 },
    { id: 'fhd2', label: '1920×1080 CSS @ DPR2（同设备像素）', w: 1920, h: 1080, dpr: 2 },
    { id: 'fhd1', label: '1920×1080 CSS @ DPR1（对照）', w: 1920, h: 1080, dpr: 1 },
];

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
const DOM_VIRTUALIZE_MIN_PAGES = read_const('DOM_VIRTUALIZE_MIN_PAGES');
const PREMOUNT_NEAR_PAGES = read_const('PREMOUNT_NEAR_PAGES');
const COMMIT_THROTTLE_MS = read_const('_DR_COMMIT_THROTTLE_MS',
    /static get _DR_COMMIT_THROTTLE_MS\(\) \{ return (\d+); \}/);
if (!(DOC_PAGES > DOM_VIRTUALIZE_MIN_PAGES)) {
    throw new Error(`固定文档 ${DOC_PAGES} 页必须大于虚拟化阈值 ${DOM_VIRTUALIZE_MIN_PAGES}`);
}

const quietConsole = {
    log() {}, info() {}, debug() {},
    warn(...a) { if (process.env.K4_DEBUG) console.warn('[warn]', ...a); },
    error(...a) { if (process.env.K4_DEBUG) console.error('[error]', ...a); },
};

/* ════════════════════════════════════════════════════════════════════════
 * 假时钟 / 假定时器 / 假 rAF / 假 rIC
 *
 * 与 zoom-raster-probe 同口径：rAF 是 16ms 的定时器、rIC 是 1ms 的定时器，
 * 全部按到期顺序确定性地执行；每次回调后让微任务跑完（async 渲染的后续步骤
 * 必须落在正确的假时刻上，否则同一页会在 promise 未挂上的窗口里被重复派发）。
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
    for (const u of Object.keys(WEIGHTS)) env.C[u] = 0;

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
    const role = () => canvas.__ctxRole;
    return {
        canvas,
        setTransform(a, b, c, d) { ta = a; td = d; },
        resetTransform() { ta = 1; td = 1; },
        save() {}, restore() {},
        beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
        arc() {}, ellipse() {}, closePath() {}, fill() {},
        stroke() { env.count('stroke_flush'); },
        fillRect() {},
        clearRect(x, y, w, h) {
            if (role() === 'overlay') {
                // 用户空间面积 × 当前变换 = 设备像素面积，再按画布裁剪
                // （真实 clearRect 超出画布的部分是无操作，不能虚报面积）。
                const dw = Math.min(Math.abs(w) * ta, canvas.width || 0);
                const dh = Math.min(Math.abs(h) * td, canvas.height || 0);
                env.count('overlay_clear_mpx', dw * dh / 1e6);
            }
        },
        drawImage(src, ...rest) {
            if (role() === 'overlay') {
                const w = (src && src.width) || canvas.width || 0;
                const h = (src && src.height) || canvas.height || 0;
                env.count('overlay_redraw_mpx', (w * h) / 1e6);
            } else {
                env.aux.page_draw = (env.aux.page_draw || 0) + 1;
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

function load_class(env, windowMock, documentMock, performanceMock) {
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
    const body = SRC.slice(start, end);
    const combined = READER_STUBS + RC_SRC + '\n' + body;
    return new Function(
        'window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
        combined + '\nreturn DocumentReaderManager;'
    )(
        windowMock, documentMock, performanceMock,
        env.requestAnimationFrame, env.cancelAnimationFrame,
        env.requestIdleCallback, env.setTimeout, env.clearTimeout,
        FakeBitmap,
        async (canvas) => new FakeBitmap(canvas?.width || 0, canvas?.height || 0),
        { getItem: () => null, setItem() {} },
        () => ({ paddingTop: PAGE_PAD + 'px', rowGap: PAGE_GAP + 'px', gap: PAGE_GAP + 'px' }),
        function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
        quietConsole,
        function Worker() {}
    );
}

/* ════════════════════════════════════════════════════════════════════════
 * 一个完整场景
 * ════════════════════════════════════════════════════════════════════════ */
async function run_scene(scene) {
    const env = make_env();
    const VIEW_W = scene.w;
    const VIEW_H = scene.h;
    const DISPLAY_DPR = scene.dpr;
    const BASE_W = Math.max(200, VIEW_W - 32);
    const BASE_H = Math.max(200, Math.round(BASE_W / ASPECT));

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
        main_invalidate_stroke_geometry_caches: () => {},
    };
    const performanceMock = { now: () => env.now, memory: undefined };

    const ReaderClass = load_class(env, windowMock, documentMock, performanceMock);
    const ResolutionController = windowMock.ResolutionController;
    // 计数包装：真实 mark_interaction 照常执行
    const realMarkInteraction = ResolutionController.mark_interaction.bind(ResolutionController);
    ResolutionController.mark_interaction = function () {
        env.count('mark_interaction');
        return realMarkInteraction();
    };

    const OverlayManager = new Function('window', 'document', 'console',
        OM_SRC + '\nreturn OverlayManager;')(windowMock, documentMock, quietConsole);

    // 真实笔画渲染模块（覆盖层路径重建的末端）：与 zoom-perf-probe 同一装载方式。
    const strokeSrc = [
        'src/modules/canvas/context-state.js',
        'src/modules/canvas/stroke-cache.js',
        'src/modules/canvas/stroke-renderer.js',
    ].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
        .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*$/gm, '')
        .replace(/^export\s+/gm, '');
    class CountingPath2D {
        constructor() { env.count('path2d_build'); }
        moveTo() {}
        lineTo() { env.count('stroke_segment'); }
        quadraticCurveTo() { env.count('stroke_segment'); }
        arc() {}
        ellipse() {}
    }
    const renderStrokesToContext = new Function('window', 'Path2D', 'console',
        strokeSrc + '\nreturn renderStrokesToContext;')(windowMock, CountingPath2D, quietConsole);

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
        get() { env.read_layout('wrapper.scrollHeight'); return DOC_PAGES * (BASE_H + PAGE_GAP); },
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
            stroke_history: i === ACTIVE_PAGE ? [{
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
        const el = make_element(env, 'div');
        el.style.width = BASE_W + 'px';
        el.style.height = BASE_H + 'px';
        el.getBoundingClientRect = () => {
            env.read_layout('page.rect');
            const s = reader.dr_scale || 1;
            const top = reader.dr_canvas_y + (pd._cached_top || 0) * s;
            return { left: 0, top, right: BASE_W * s, bottom: top + BASE_H * s, width: BASE_W * s, height: BASE_H * s };
        };
        el.querySelector = (sel) => {
            if (sel === '.doc-reader-pdf-canvas') {
                return el.children.find((c) => c.className === 'doc-reader-pdf-canvas') || null;
            }
            return null;
        };
        el.querySelectorAll = () => [];
        // 与真实 _build_page_dom 一致：虚拟化时只给活动页邻域建 DOM，其余
        // page_element=null，由 _ensure_page_element 在进入视口/预挂载时懒建。
        // 全部预先挂好的话，泵的「向前找一个未挂载页」会白扫满整个 keep 窗口，
        // 那是探针自己制造的假开销。
        if (Math.abs(i - ACTIVE_PAGE) <= PREMOUNT_NEAR_PAGES) {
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

    const pagesProxy = new Proxy(pages, {
        get(target, prop, recv) {
            if (typeof prop === 'string' && /^\d+$/.test(prop)) {
                env.count('page_visit');
                const src = env.aux.visit_src || 'other';
                env.aux.visit_by = env.aux.visit_by || {};
                env.aux.visit_by[src] = (env.aux.visit_by[src] || 0) + 1;
            }
            return Reflect.get(target, prop, recv);
        },
    });
    env.visit = (src, fn) => {
        const prev = env.aux.visit_src;
        env.aux.visit_src = src;
        try { return fn(); } finally { env.aux.visit_src = prev; }
    };
    reader.page_manager = {
        pages_list: pagesProxy,
        current_index: ACTIVE_PAGE,
        get_current_page: () => pages[ACTIVE_PAGE],
        get_page_count: () => DOC_PAGES,
        destroy() {},
    };

    // ── 阅读器依赖：真实的留下，沙箱外的 mock 掉 ───────────────────────
    reader._scroll_container = container;
    reader._zoom_wrapper = wrapper;
    reader._active_folder = {
        pdfDoc: {
            getPage: async (n) => ({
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
    reader.apply_perf_tier('balanced');       // 关闭态：不触发扫描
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

    // 布局：初始 scale=1，把活动页放在视口中央
    reader.dr_scale = 1;
    reader.dr_cached_inv_scale = 1;
    reader.dr_canvas_x = 0;
    reader.dr_canvas_y = VIEW_H / 2 - ((ACTIVE_PAGE * (BASE_H + PAGE_GAP) + PAGE_PAD) + BASE_H / 2);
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
        pd.is_tiles_initialized = true;
        pd.tile_renderer = {
            tileInfos: [{ dpr: 1, canvas: make_canvas(env) }],
            estimate_bytes() { return BASE_W * BASE_H * 4; },
            update_visible_tile_dpr(scale) {
                env.count('tile_dpr_update');
                pd._tile_updates++;
                pd._tile_dpr = ResolutionController.calc_tile_dpr(scale);
            },
            mark_strokes_changed() {}, mark_all() {}, rebuild_all() {}, destroy() {},
            _recreate_tile(info, dpr) { info.dpr = dpr; },
            diag_content_ratio: () => ({}),
        };
        reader._pages_with_tiles.add(i);
    };

    // ── 渲染线程宿主（沙箱外）：按像素量耗时的假栅格化 ────────────────
    const host = {
        available: true,
        calls: [], completed: [], cancelled: [], inflight: new Map(),
        ensure_document: async () => true,
        set_throttled() {},
        render(pageNum, cssW, dpr, isPrerender = false, rotation = 0) {
            env.count('render_dispatch');
            const prev = host.inflight.get(pageNum);
            if (prev) host._cancel(prev, 'coalesced');
            const rec = {
                pageNum, cssW, dpr, isPrerender, rotation,
                started: env.now, scaleAtStart: reader.dr_scale,
                zoomingAtStart: reader._dr_is_zooming === true,
            };
            rec.promise = new Promise((resolve, reject) => {
                rec.resolve = resolve;
                rec.reject = reject;
                const w = Math.ceil(cssW * dpr);
                const h = Math.ceil(w / ASPECT);
                const mpx = (w * h) / 1e6;
                env.aux.raster_dispatched_mpx = (env.aux.raster_dispatched_mpx || 0) + mpx;
                if (dpr <= 0.5 + 1e-6) {
                    // 占位渲染离活动页多远：泵的前瞻窗口若按页数（而非屏）会在这里露馅。
                    const dist = Math.abs(pageNum - 1 - reader.active_page_index);
                    if (dist > (env.aux.max_placeholder_dist || 0)) env.aux.max_placeholder_dist = dist;
                }
                if (isPrerender) env.aux.raster_prerender_mpx = (env.aux.raster_prerender_mpx || 0) + mpx;
                else env.aux.raster_visible_mpx = (env.aux.raster_visible_mpx || 0) + mpx;
                if (dpr <= 0.5 + 1e-6) env.aux.raster_placeholder_mpx = (env.aux.raster_placeholder_mpx || 0) + mpx;
                else env.aux.raster_full_mpx = (env.aux.raster_full_mpx || 0) + mpx;
                const delay = 20 + Math.round(mpx * 8);   // 像素越多越慢（4K 整页 ≈ 184ms）
                rec.timer = env.setTimeout(() => {
                    host.inflight.delete(pageNum);
                    rec.done = env.now;
                    rec.stale = rec.scaleAtStart !== reader.dr_scale;
                    env.count('raster_mpx', mpx);
                    if (rec.stale) env.aux.raster_stale_mpx = (env.aux.raster_stale_mpx || 0) + mpx;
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
            env.aux.raster_cancelled_mpx = (env.aux.raster_cancelled_mpx || 0) +
                (Math.ceil(rec.cssW * rec.dpr) * Math.ceil(Math.ceil(rec.cssW * rec.dpr) / ASPECT)) / 1e6;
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

    // ── 覆盖层（真实类） ────────────────────────────────────────────────
    const overlayCanvas = make_canvas(env);
    overlayCanvas.__ctxRole = 'overlay';
    const overlay = new OverlayManager({ resolution: ResolutionController });
    const overlayCtx = overlayCanvas.getContext('2d');
    overlay.attach(overlayCanvas, overlayCtx, VIEW_W, VIEW_H);
    overlay.set_rect_anchor({
        get_rect: () => pages[ACTIVE_PAGE].page_element.getBoundingClientRect(),
        get_scale: () => reader.dr_scale,
        fallback_origin: () => ({ x: 0, y: 0 }),
    });
    const realOverlayInvalidate = overlay.invalidate_transform.bind(overlay);
    overlay.invalidate_transform = function () {
        env.count('overlay_invalidate');
        return realOverlayInvalidate();
    };
    // 每帧真实 flush 一次覆盖层变换（阅读器在 sync_transform 的下一帧做这件事）
    const realSyncTransform = overlay.sync_transform.bind(overlay);
    overlay.sync_transform = function (...a) {
        env.count('raf_callback');
        return realSyncTransform(...a);
    };
    reader.batch_draw = { overlay, _tileRenderer: null };

    // ── 统计包装（真实方法照常执行） ─────────────────────────────────────
    const committedVisibleSizes = new Set();
    const committedSizes = new Set();
    const deferredRecs = [];
    const maxVisible = { n: 0 };

    const realScan = reader._check_page_visibility.bind(reader);
    reader._check_page_visibility = function (options) {
        env.count('visibility_scan');
        const pv = env.C.page_visit;
        const out = env.visit('scan', () => realScan(options));
        env.aux.scan_pages = (env.aux.scan_pages || 0) + (env.C.page_visit - pv);
        env.aux.scan_calls = (env.aux.scan_calls || 0) + 1;
        const n = pages.filter((p) => p.is_visible).length;
        if (n > maxVisible.n) maxVisible.n = n;
        return out;
    };
    const realPreload = reader._preload_nearby_images.bind(reader);
    reader._preload_nearby_images = function (i) {
        return env.visit('preload', () => realPreload(i));
    };
    const realPumpTick = reader._dr_prerender_pump_tick.bind(reader);
    reader._dr_prerender_pump_tick = function () {
        return env.visit('pump', () => realPumpTick());
    };
    const realApplyScale = reader._dr_apply_scale.bind(reader);
    reader._dr_apply_scale = function (...a) {
        return env.visit('apply_scale', () => realApplyScale(...a));
    };

    const realCommit = reader._pdf_commit_render_result.bind(reader);
    reader._pdf_commit_render_result = function (page_index, page_data, source, src_w, src_h,
        css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder = false) {
        const size = src_w + 'x' + src_h;
        const before = env.C.canvas_realloc_dim;
        const out = realCommit(page_index, page_data, source, src_w, src_h,
            css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder);
        env.aux.realloc_by = env.aux.realloc_by || {};
        const phase = env.aux.phase || 'commit';
        env.aux.realloc_by[phase] = (env.aux.realloc_by[phase] || 0) + (env.C.canvas_realloc_dim - before);
        if (out) {
            committedSizes.add(size);
            if (page_data.is_visible) committedVisibleSizes.add(size);
            if (env.aux.commit_draw === undefined) env.aux.commit_draw = 0;
            env.aux.commit_draw++;
            if (target_dpr <= 0.5 + 1e-6) env.aux.placeholder_commits = (env.aux.placeholder_commits || 0) + 1;
            if (is_prerender) env.aux.prerender_commits = (env.aux.prerender_commits || 0) + 1;
        }
        return out;
    };

    const realDefer = reader._dr_defer_commit.bind(reader);
    reader._dr_defer_commit = function (job) {
        env.count('commit_deferred');
        deferredRecs.push({ page: job.page_index, seq: job.my_seq, dpr: job.target_dpr, at: env.now, done: false });
        return realDefer(job);
    };
    const realFlush = reader._dr_flush_deferred_commits.bind(reader);
    reader._dr_flush_deferred_commits = function () {
        const prev = env.aux.phase;
        env.aux.phase = 'flush';
        const out = realFlush();
        env.aux.phase = prev;
        for (const d of deferredRecs) {
            if (!d.done && !reader._deferred_commits.has(d.page)) {
                d.done = true; d.delay = env.now - d.at;
            }
        }
        if (deferredRecs.some((d) => d.done && d.delay != null && d.delay > (env.aux.max_defer_delay || 0))) {
            env.aux.max_defer_delay = Math.max(...deferredRecs.filter((d) => d.delay != null).map((d) => d.delay));
        }
        return out;
    };

    const realGet = reader._bitmap_cache_get.bind(reader);
    reader._bitmap_cache_get = function (...a) {
        const e = realGet(...a);
        if (!e) env.count('bitmap_miss');
        env.aux.cache_get = (env.aux.cache_get || 0) + 1;
        return e;
    };
    const realPut = reader._bitmap_cache_put.bind(reader);
    reader._bitmap_cache_put = function (...a) {
        env.count('bitmap_put');
        return realPut(...a);
    };
    const realDelete = reader._bitmap_cache_delete.bind(reader);
    reader._bitmap_cache_delete = function (i) {
        if (reader._page_bitmap_cache.has(i)) env.count('bitmap_evict');
        return realDelete(i);
    };
    const realAcquire = reader._acquire_display_canvas.bind(reader);
    reader._acquire_display_canvas = function (w, h) {
        const hit = reader._display_canvas_pool.some((c) => c.width === w && c.height === h);
        if (hit) env.aux.pool_hits = (env.aux.pool_hits || 0) + 1;
        else env.aux.pool_misses = (env.aux.pool_misses || 0) + 1;
        const before = env.C.canvas_realloc_dim;
        const out = realAcquire(w, h);
        env.aux.realloc_by = env.aux.realloc_by || {};
        env.aux.realloc_by.acquire = (env.aux.realloc_by.acquire || 0) + (env.C.canvas_realloc_dim - before);
        if (process.env.K4_DEBUG) {
            console.log('  acquire ' + w + 'x' + h + ' hit=' + hit + ' pool=' +
                reader._display_canvas_pool.map((c) => c.width + 'x' + c.height).join('|') +
                ' realloc=' + (env.C.canvas_realloc_dim - before));
        }
        return out;
    };
    const realRelease = reader._release_display_canvas.bind(reader);
    reader._release_display_canvas = function (c) {
        if (c && c.width > 0 && c.height > 0) env.aux.released_canvas = (env.aux.released_canvas || 0) + 1;
        const before = reader._display_canvas_pool.length;
        const out = realRelease(c);
        if (process.env.K4_DEBUG) {
            console.log('  release ' + (c ? c.width + 'x' + c.height : 'null') +
                ' pool ' + before + '→' + reader._display_canvas_pool.length);
        }
        return out;
    };
    const realInitTiles = reader._init_page_tiles;
    reader._init_page_tiles = function (i) {
        env.count('mount_attempt');
        return realInitTiles(i);
    };
    const realDestroyTiles = reader._destroy_page_tiles.bind(reader);
    reader._destroy_page_tiles = function (i) {
        const prev = env.aux.phase;
        env.aux.phase = 'tiles';
        const out = realDestroyTiles(i);
        env.aux.phase = prev;
        return out;
    };
    const realIdleDrain = reader._dr_drain_idle_swaps.bind(reader);
    reader._dr_drain_idle_swaps = function (...a) {
        const prev = env.aux.phase;
        env.aux.phase = 'idle_swap';
        const out = realIdleDrain(...a);
        env.aux.phase = prev;
        return out;
    };
    const realEnforce = reader._enforce_canvas_budget.bind(reader);
    reader._enforce_canvas_budget = function () {
        env.aux.canvas_budget_runs = (env.aux.canvas_budget_runs || 0) + 1;
        return env.visit('canvas_budget', () => realEnforce());
    };
    const realPrerenderPage = reader._prerender_page.bind(reader);
    reader._prerender_page = function (...a) {
        env.count('prerender_dispatch');
        return env.visit('prerender_page', () => realPrerenderPage(...a));
    };
    const realSchedulePrerender = reader._schedule_prerender.bind(reader);
    reader._schedule_prerender = function (indices, active) {
        const out = env.visit('schedule_prerender', () => realSchedulePrerender(indices, active));
        env.count('prerender_scheduled', reader._prerender_queue.length);
        return out;
    };
    const realVisible = reader._on_page_visible.bind(reader);
    reader._on_page_visible = function (i) {
        env.count('page_visible');
        return env.visit('page_visible', () => realVisible(i));
    };
    const realHidden = reader._on_page_hidden.bind(reader);
    reader._on_page_hidden = function (i) {
        env.count('page_hidden');
        return env.visit('page_hidden', () => realHidden(i));
    };
    const realBatch = reader._batch_read_page_positions.bind(reader);
    reader._batch_read_page_positions = function () {
        env.aux.batch_reads = (env.aux.batch_reads || 0) + 1;
        return env.visit('batch_read', () => realBatch());
    };
    const realInvalidate = reader._invalidate_page_positions.bind(reader);
    reader._invalidate_page_positions = function () {
        env.aux.position_invalidations = (env.aux.position_invalidations || 0) + 1;
        return realInvalidate();
    };
    const realSync = reader._dr_sync_transform.bind(reader);
    reader._dr_sync_transform = function (...a) {
        env.count('transform_write');
        return realSync(...a);
    };
    const realRenderDirect = reader._render_pdf_page_direct.bind(reader);
    reader._render_pdf_page_direct = function (...a) {
        return env.visit('render_direct', () => realRenderDirect(...a));
    };
    const realMoveBound = reader._dr_update_move_bound.bind(reader);
    reader._dr_update_move_bound = function () {
        env.count('move_bound_compute');
        return realMoveBound();
    };
    const realMarkGesture = reader._dr_mark_render_gesture.bind(reader);
    reader._dr_mark_render_gesture = function () {
        env.count('gesture_mark');
        return realMarkGesture();
    };
    const realComputeLayout = reader._compute_page_layout.bind(reader);
    reader._compute_page_layout = function () {
        env.count('layout_recompute');
        const before = env.C.page_visit;
        const out = realComputeLayout();
        env.aux.layout_pages = (env.aux.layout_pages || 0) + (env.C.page_visit - before);
        return out;
    };

    /* ── 轨迹执行 ─────────────────────────────────────────────────────── */
    // 场景搭建清零：只测轨迹本身（画布初始化、覆盖层 attach 属于打开成本）。
    for (const u of Object.keys(WEIGHTS)) env.C[u] = 0;
    env.timers = env.timers.filter((t) => !t.cancelled);
    env.aux.canvas_churn_bytes = 0;

    reader.is_open = true;
    let prevScale = reader.dr_scale;
    let fingerPhase = 0;

    for (let f = 1; f <= TRAJECTORY.length; f++) {
        const scale = TRAJECTORY[f - 1];
        env.now += FRAME_MS;
        // 与 pinch.onPinchDelta（input.js）逐行同序；轨迹值就是 damper 的输出。
        overlay.invalidate_transform();
        reader.dr_scale = scale;
        reader.dr_cached_inv_scale = 1 / scale;
        const ratio = scale / prevScale;
        const cx = VIEW_W / 2, cy = VIEW_H / 2;      // 以视口中心为缩放中心
        reader.dr_canvas_x = cx - (cx - reader.dr_canvas_x) * ratio;
        reader.dr_canvas_y = cy - (cy - reader.dr_canvas_y) * ratio;
        prevScale = scale;

        reader._dr_enable_smooth_transform();
        reader._dr_update_move_bound();            // 真实
        reader._dr_update_canvas_position();        // 真实
        reader._dr_set_zooming();                   // 真实 → _dr_mark_render_gesture（真实）
        fingerPhase++;
        reader._dr_update_pinch_velocity(            // 真实
            { x: 500 + fingerPhase, y: 500 },
            { x: 900 - fingerPhase, y: 520 });
        reader._dr_last_move_time = env.now - 10;

        if (WHEEL_FRAMES.has(f)) {
            reader._dr_wheel_frame();              // 真实 → _dr_apply_scale（缩放中提前返回）
        } else {
            reader._dr_sync_transform_schedule(    // 真实
                reader.dr_canvas_x, reader.dr_canvas_y, reader.dr_scale);
        }
        await env.advance(FRAME_MS);
        if (PAUSE_AFTER.has(f)) {
            reader._dr_cancel_zoom_debounce();
            reader._check_page_visibility();
            // 停靠后的一次覆盖层路径重建 + 局部清除（4K 下清除面积按设备像素算）
            overlay.sync_transform();
            renderStrokesToContext(overlay.ctx, pages[ACTIVE_PAGE].stroke_history, {});
            overlay.clear({ x: 0, y: 0, x2: BASE_W / 2, y2: BASE_H / 2 });
            await env.advance(STOP_SETTLE_MS);
        }
    }
    overlay.sync_transform();
    overlay.clear();          // 整幅清除：面积 = 覆盖层设备像素
    const sharpnessAfterZoom = take_sharpness();

    // ── 阅读平移段（任务里的「一段平移」） ────────────────────────────────
    // 缩放轨迹围绕活动页，页面几乎不离场；而真实 4K 阅读的主体是跨页平移：
    // 画布归还/复用、位图留档、hidden 差集、预渲染换目标都只在这条路径上发生。
    // 700 帧 × 40px ≈ 28000 内容像素（scale=3 下约 1.7 个整页）。
    for (let f = 0; f < 700; f++) {
        env.now += FRAME_MS;
        reader.dr_canvas_y -= 40;
        reader._dr_update_canvas_position();       // 真实：只做钳制
        reader._dr_sync_transform_schedule(       // 真实：rAF 合并 + 33ms 限频补扫
            reader.dr_canvas_x, reader.dr_canvas_y, reader.dr_scale);
        await env.advance(FRAME_MS);
    }

    // 一段惯性平移（真实 momentum 路径：每帧 sync + 33ms 限频扫描 + idle 收尾）
    reader._dr_gesture_vx = 18;
    reader._dr_gesture_vy = 9;
    reader._dr_last_move_time = env.now;
    reader._dr_start_momentum();
    await env.advance(1400);
    await env.advance(FINAL_DRAIN_MS);

    const sharpnessFinal = take_sharpness();

    /* ── 度量汇总 ─────────────────────────────────────────────────────── */
    const units = {};
    let total = 0;
    for (const u of Object.keys(WEIGHTS)) {
        const n = env.C[u] || 0;
        if (u === 'raster_mpx' || u === 'overlay_clear_mpx' || u === 'overlay_redraw_mpx') {
            units[u] = +n.toFixed(3);
        } else {
            units[u] = n;
        }
        total += n * WEIGHTS[u];
    }

    // ── 显示画布池策略（定向执行，不计分）────────────────────────────────
    // 内存硬规则（2026-12）：池的记账字节任何时刻都不得超过上限，没有
    // 「至少保留一块」的例外。4K 整页（≈78MB）> balanced 热池（48MiB），
    // 所以热池里一块都不留；开发者冷备开关打开时由冷备承接，而不是被两块
    // 占位（≈20MB）挤掉后丢弃。面积优先（淘汰最小者）只在预算内仍然生效。
    // 计数整体回滚，不进入总分。
    {
        const savedC = { ...env.C };
        const savedAux = env.aux;
        const savedPool = reader._display_canvas_pool;
        const savedPoolBytes = reader._display_canvas_pool_bytes;
        const savedSpill = reader._display_canvas_spill;
        const savedSpillCap = reader._display_canvas_spill_max_bytes;
        const savedPoolCap = reader._display_canvas_pool_max_bytes;
        reader._display_canvas_pool = [];
        reader._display_canvas_pool_bytes = 0;
        reader._display_canvas_spill = [];
        reader._display_canvas_spill_max_bytes = 128 * 1024 * 1024;
        const mk = (w, h) => { const c = make_canvas(env); c.width = w; c.height = h; return c; };
        const small1 = mk(1904, 2695);
        const small2 = mk(1904, 2695);
        const big = mk(3808, 5389);
        // 顺序关键：先归还整页、再归还占位。FIFO/先入先出会为腾预算把整页丢掉。
        reader._release_display_canvas(big);
        reader._release_display_canvas(small1);
        reader._release_display_canvas(small2);
        const kept = reader._display_canvas_pool.map((c) => c.width + 'x' + c.height);
        ok('显示画布池：4K 整页超过热池上限时热池不留（无「至少一块」例外）',
            reader._display_canvas_pool_bytes <= reader._display_canvas_pool_max_bytes &&
            !kept.includes('3808x5389'), 'kept=' + JSON.stringify(kept));
        ok('显示画布池：被热池挤出的整页画布进入冷备（不被两块占位挤丢）',
            (reader._display_canvas_spill || []).some((c) => c.width === 3808 && c.height === 5389),
            'spill=' + JSON.stringify((reader._display_canvas_spill || []).map((c) => c.width + 'x' + c.height)));
        // 预算内的面积优先：上限调到能装下两块时，仍淘汰最小者而不是 FIFO。
        reader._display_canvas_pool_max_bytes = 20 * 1024 * 1024;
        reader._display_canvas_pool = [];
        reader._display_canvas_pool_bytes = 0;
        const med = mk(2000, 2000);      // 15.26MB
        const s1 = mk(1000, 1000);       // 3.81MB
        const s2 = mk(1000, 1000);       // 3.81MB
        reader._release_display_canvas(med);
        reader._release_display_canvas(s1);
        reader._release_display_canvas(s2);   // 合计 22.9MB > 20MB → 淘汰最小者
        ok('显示画布池：预算内按面积淘汰最小者（不是先入先出丢最大的）',
            reader._display_canvas_pool.includes(med) && reader._display_canvas_pool.length === 2,
            'kept=' + JSON.stringify(reader._display_canvas_pool.map((c) => c.width + 'x' + c.height)));
        reader._display_canvas_pool_max_bytes = savedPoolCap;
        reader._display_canvas_pool = savedPool;
        reader._display_canvas_pool_bytes = savedPoolBytes;
        reader._display_canvas_spill = savedSpill;
        reader._display_canvas_spill_max_bytes = savedSpillCap;
        for (const c of [small1, small2, big, med, s1, s2]) { c.width = 0; c.height = 0; }
        Object.assign(env.C, savedC);
        env.aux = savedAux;
    }

    // 设备像素等价性取证
    const overlayBacking = [overlayCanvas.width, overlayCanvas.height];
    const tileDevW = sharpnessAfterZoom.visible
        .filter((p) => p.tile_dpr != null)
        .map((p) => p.tile_dev_w);

    return {
        id: scene.id,
        label: scene.label,
        total: Math.round(total),
        units,
        aux: {
            ...env.aux,
            layout_src: env.layout_src,
            visit_by: env.aux.visit_by,
            final_positions_stale: reader._page_positions?.stale,
            max_visible_pages: maxVisible.n,
            committed_sizes: [...committedSizes].sort(),
            render_log: host.calls.map((c) => 'p' + c.pageNum + '@' + c.scaleAtStart.toFixed(2) +
                (c.isPrerender ? 'P' : 'V') + 'dpr' + c.dpr + (c.cancelled ? '(x:' + c.cancelled + ')' : '')),
            overlay_backing: overlayBacking,
            overlay_dpr: overlay.dpr,
            // scale=1 时瓦片层的设备像素宽（内容空间瓦片 DPR × 页 CSS 宽）。
            // 只在 1x 有意义：放大后 calc_tile_dpr 会被 dprMax 夹住，两者不再同比例。
            tile_dev_w_at_scale1: Math.round(BASE_W * ResolutionController.calc_tile_dpr(1)),
            tile_dev_w: tileDevW,
            prerender_budget: reader._prerender_byte_budget(),
            pending_rafs: env.timers.filter((t) => !t.cancelled).length,
        },
        sharpnessAfterZoom,
        sharpnessFinal,
    };

    function take_sharpness() {
        const visible = [];
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd.is_visible) continue;
            visible.push({
                page: i,
                dpr: pd.pdf_render_dpr,
                css_w: pd.pdf_render_css_width,
                canvas: pd.pdf_canvas ? [pd.pdf_canvas.width, pd.pdf_canvas.height] : null,
                tile_dpr: pd.tile_renderer ? pd._tile_dpr : null,
                tile_dev_w: pd.tile_renderer && pd._tile_dpr != null
                    ? Math.round(BASE_W * pd._tile_dpr) : null,
            });
        }
        return {
            visible,
            overlay: { dpr: overlay.dpr, canvas: [overlayCanvas.width, overlayCanvas.height] },
            committed_visible_sizes: [...committedVisibleSizes].sort(),
        };
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 基线（由 `--print-baseline` 在**优化前**的源码上生成后粘贴于此）
 *
 * 来源：2026-12-15，把 src/ 与 tests/ 复制到 os.tmpdir() 的隔离副本，在副本里
 * 逐条还原本轮的 4 项优化（预渲染字节预算、紧急泵按屏换算、退化重试按需重读、
 * 显示画布池按面积保留），再用**本文件**跑 `--print-baseline` 得到下面的数字。
 * 仓库源码全程只读；基线因此可复现，且与优化后的对比是同一探针、同一场景。
 * units 是各单位的原始次数（raster/overlay 三项是百万像素）。
 * sharpness 是轨迹结束（afterZoom）与全部排空（final）时的清晰度快照：
 *   可见页每页 {dpr, css_w, 画布 backing store, 瓦片 DPR/设备宽}、
 *   覆盖层 {dpr, canvas}, 以及「提交时可见」的位图尺寸集合。
 * 任何一项变化都意味着用户看到的东西变了，必须显式改基线并说明。
 * ════════════════════════════════════════════════════════════════════════ */
const BASELINE = {
    '4k': {
        total: 908574,
        units: {
            layout_read: 17,
            page_visit: 184760,
            canvas_realloc_dim: 18,
            // 新增（2026-12 GPU 黑屏治理 P0）：零拷贝页离场时 _on_page_hidden
            // 立即归还 backing store（旧实现等 400ms 回收窗口，手势期甚至不回收）。
            // 4k 场景滑动段有 4 页走过 hidden，各计一次；fhd 场景为 0（未发生零拷贝上屏）。
            canvas_release: 4,
            raster_mpx: 107.745,
            render_dispatch: 12,
            bitmap_miss: 11,
            bitmap_put: 11,
            bitmap_evict: 7,
            overlay_clear_mpx: 25.209,
            overlay_invalidate: 17,
            path2d_build: 1,
            stroke_segment: 79,
            stroke_flush: 3,
            raf_callback: 4,
            prerender_scheduled: 8,
            prerender_dispatch: 20,
            page_visible: 741,
            page_hidden: 2,
            visibility_scan: 743,
            mount_attempt: 1,
            tile_dpr_update: 701,
            move_bound_compute: 15,
            mark_interaction: 772,
            gesture_mark: 772,
            // 2765 = 原 2756 + 9：_await_bounded 每次等待注册并清除一个超时定时器
            // （arm 与 clear 各计一次）。这是有界等待的固定成本，换的是「外部
            // promise 永不落地时并发计数仍能归还」；没有它，几个卡死请求之后
            // 整份文档都排在槽位闸门前（整屏空白）。
            // 2875 = 2765 + 110（2026-12 GPU 黑屏治理 P0）：GPU 掉线探针（1×1
            // WebGL 上下文）每 1.5s 轮询 isContextLost，假时钟下每轮到期计一次
            // 续期；4k 场景模拟会话 ≈165s → +110。探针是「滑动后画布全黑」根治
            // 的唯一检测手段（部分驱动重置不发 webglcontextlost 事件），代价有意。
            timer_arm: 2875,
            transform_write: 63,
            // 挂载新页会使坐标失效：必须真正重算（旧实现只重读缓存并清 stale，
            // 会把错误布局一直用到下次缩放）。两次，计入基线。
            layout_recompute: 2,
        },
    },
    'fhd2': {
        total: 928212,
        units: {
            layout_read: 17,
            page_visit: 185952,
            canvas_realloc_dim: 28,
            raster_mpx: 49.186,
            render_dispatch: 16,
            bitmap_miss: 10,
            bitmap_put: 14,
            bitmap_evict: 7,
            commit_deferred: 2,
            overlay_clear_mpx: 25.203,
            overlay_invalidate: 17,
            path2d_build: 1,
            stroke_segment: 79,
            stroke_flush: 3,
            raf_callback: 4,
            prerender_scheduled: 8,
            prerender_dispatch: 22,
            page_visible: 741,
            page_hidden: 2,
            visibility_scan: 743,
            mount_attempt: 1,
            tile_dpr_update: 701,
            move_bound_compute: 15,
            mark_interaction: 772,
            gesture_mark: 772,
            timer_arm: 2818, // +45：同 4k 场景，GPU 探针 1.5s 轮询在假时钟下续期（fhd 会话较短）
            transform_write: 63,
            // 挂载新页会使坐标失效：必须真正重算（旧实现只重读缓存并清 stale，
            // 会把错误布局一直用到下次缩放）。两次，计入基线。
            layout_recompute: 2,
        },
    },
    'fhd1': {
        total: 925943,
        units: {
            layout_read: 17,
            page_visit: 185952,
            canvas_realloc_dim: 28,
            raster_mpx: 49.186,
            render_dispatch: 16,
            bitmap_miss: 10,
            bitmap_put: 14,
            bitmap_evict: 7,
            commit_deferred: 2,
            overlay_clear_mpx: 6.302,
            overlay_invalidate: 17,
            path2d_build: 1,
            stroke_segment: 79,
            stroke_flush: 3,
            raf_callback: 4,
            prerender_scheduled: 8,
            prerender_dispatch: 22,
            page_visible: 741,
            page_hidden: 2,
            visibility_scan: 743,
            mount_attempt: 1,
            tile_dpr_update: 701,
            move_bound_compute: 15,
            mark_interaction: 772,
            gesture_mark: 772,
            timer_arm: 2818, // +45：同 4k 场景，GPU 探针 1.5s 轮询在假时钟下续期（fhd 会话较短）
            transform_write: 63,
            // 挂载新页会使坐标失效：必须真正重算（旧实现只重读缓存并清 stale，
            // 会把错误布局一直用到下次缩放）。两次，计入基线。
            layout_recompute: 2,
        },
    },
};
const SHARPNESS_BASELINE = {
    "4k": {
        "afterZoom": {
            "visible": [
                {
                    "page": 20,
                    "dpr": 1,
                    "css_w": 3808,
                    "canvas": [
                        3808,
                        5389
                    ],
                    "tile_dpr": null,
                    "tile_dev_w": null
                }
            ],
            "overlay": {
                "dpr": 1,
                "canvas": [
                    3840,
                    2160
                ]
            },
            "committed_visible_sizes": [
                "1904x2695",
                "3808x5389"
            ]
        },
        "final": {
            "visible": [
                {
                    "page": 20,
                    "dpr": 1,
                    "css_w": 3808,
                    "canvas": [
                        3808,
                        5389
                    ],
                    "tile_dpr": 3,
                    "tile_dev_w": 11424
                }
            ],
            "overlay": {
                "dpr": 1,
                "canvas": [
                    3840,
                    2160
                ]
            },
            "committed_visible_sizes": [
                "1904x2695",
                "3808x5389"
            ]
        }
    },
    "fhd2": {
        "afterZoom": {
            "visible": [
                {
                    "page": 20,
                    "dpr": 1.5,
                    "css_w": 1888,
                    "canvas": [
                        2832,
                        4008
                    ],
                    "tile_dpr": null,
                    "tile_dev_w": null
                }
            ],
            "overlay": {
                "dpr": 2,
                "canvas": [
                    3840,
                    2160
                ]
            },
            "committed_visible_sizes": [
                "1888x2672",
                "2832x4008",
                "944x1336"
            ]
        },
        "final": {
            "visible": [
                {
                    "page": 20,
                    "dpr": 1.5,
                    "css_w": 1888,
                    "canvas": [
                        2832,
                        4008
                    ],
                    "tile_dpr": 4,
                    "tile_dev_w": 7552
                }
            ],
            "overlay": {
                "dpr": 2,
                "canvas": [
                    3840,
                    2160
                ]
            },
            "committed_visible_sizes": [
                "1888x2672",
                "2832x4008",
                "944x1336"
            ]
        }
    },
    "fhd1": {
        "afterZoom": {
            "visible": [
                {
                    "page": 20,
                    "dpr": 1.5,
                    "css_w": 1888,
                    "canvas": [
                        2832,
                        4008
                    ],
                    "tile_dpr": null,
                    "tile_dev_w": null
                }
            ],
            "overlay": {
                "dpr": 1,
                "canvas": [
                    1920,
                    1080
                ]
            },
            "committed_visible_sizes": [
                "1888x2672",
                "2832x4008",
                "944x1336"
            ]
        },
        "final": {
            "visible": [
                {
                    "page": 20,
                    "dpr": 1.5,
                    "css_w": 1888,
                    "canvas": [
                        2832,
                        4008
                    ],
                    "tile_dpr": 3,
                    "tile_dev_w": 5664
                }
            ],
            "overlay": {
                "dpr": 1,
                "canvas": [
                    1920,
                    1080
                ]
            },
            "committed_visible_sizes": [
                "1888x2672",
                "2832x4008",
                "944x1336"
            ]
        }
    }
};

/* ════════════════════════════════════════════════════════════════════════
 * 主流程
 * ════════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
/** 逐项相等：数字允许绝对误差 tol，数组逐项允许 tol，其余按 JSON 严格相等。 */
function eq(label, got, want, tol = 0) {
    let same;
    if (typeof got === 'number' && typeof want === 'number') {
        same = Math.abs(got - want) <= tol;
    } else if (Array.isArray(got) && Array.isArray(want)) {
        same = got.length === want.length && got.every((v, i) => Math.abs(v - want[i]) <= tol);
    } else {
        same = JSON.stringify(got) === JSON.stringify(want);
    }
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want) +
        (tol ? ' (±' + tol + ')' : ''), same);
}

async function main() {
    const results = {};
    for (const scene of SCENES) {
        results[scene.id] = await run_scene(scene);
    }

    // ── 分项表 ──────────────────────────────────────────────────────────
    const UNITS = Object.keys(WEIGHTS);
    const base = (id, u) => BASELINE?.[id]?.units?.[u] ?? 0;
    for (const scene of SCENES) {
        const r = results[scene.id];
        console.log('\n===== ' + scene.id + '  ' + scene.label + ' =====');
        console.log('单位'.padEnd(22) + '次数'.padStart(12) + '权重'.padStart(9) + '得分'.padStart(12) + '占比'.padStart(8));
        const rows = UNITS.map((u) => ({ u, n: r.units[u] || 0, w: WEIGHTS[u], score: (r.units[u] || 0) * WEIGHTS[u] }))
            .filter((row) => row.n > 0)
            .sort((a, b) => b.score - a.score);
        for (const row of rows) {
            const pct = r.total > 0 ? (row.score / r.total * 100) : 0;
            const b = base(scene.id, row.u);
            const delta = BASELINE ? ((row.n - b >= 0 ? '+' : '') + (Math.round((row.n - b) * 100) / 100)) : '';
            console.log(row.u.padEnd(22) + String(Math.round(row.n * 100) / 100).padStart(12) +
                String(row.w).padStart(9) + String(Math.round(row.score)).padStart(12) +
                (pct.toFixed(1) + '%').padStart(8) + '   ' + delta);
        }
        console.log('-'.repeat(76));
        console.log('总分'.padEnd(22) + ''.padStart(12) + ''.padStart(9) + String(r.total).padStart(12));
        if (BASELINE?.[scene.id]) {
            const b = BASELINE[scene.id].total;
            console.log('基线'.padEnd(22) + ''.padStart(12) + ''.padStart(9) + String(b).padStart(12) +
                '   ' + ((r.total - b) / b * 100).toFixed(1) + '%');
        }
        const a = r.aux;
        console.log('  辅助: 池命中/未命中 ' + (a.pool_hits || 0) + '/' + (a.pool_misses || 0) +
            '  重分配归因 ' + JSON.stringify(a.realloc_by || {}) +
            '  栅格化 派发/完成/取消 ' + (a.raster_dispatched_mpx || 0).toFixed(1) + '/' +
            (r.units.raster_mpx || 0).toFixed(1) + '/' + (a.raster_cancelled_mpx || 0).toFixed(1) + ' Mpx' +
            '  完成时已过期 ' + (a.raster_stale_mpx || 0).toFixed(1) + ' Mpx');
        console.log('  辅助: 栅格化分类 可见 ' + (a.raster_visible_mpx || 0).toFixed(1) +
            ' / 预渲染 ' + (a.raster_prerender_mpx || 0).toFixed(1) +
            ' ；全量 ' + (a.raster_full_mpx || 0).toFixed(1) +
            ' / 占位 ' + (a.raster_placeholder_mpx || 0).toFixed(1) + ' Mpx');
        console.log('  辅助: 提交 ' + (a.commit_draw || 0) + '（预渲染 ' + (a.prerender_commits || 0) +
            '，占位 ' + (a.placeholder_commits || 0) + '）  延迟提交峰值 ' + (a.max_defer_delay || 0) +
            'ms  最大可见页 ' + a.max_visible_pages + '  画布预算扫描 ' + (a.canvas_budget_runs || 0) +
            '  布局遍历 ' + (a.layout_pages || 0) + ' 页  提交位图 ' + JSON.stringify(a.committed_sizes));
        console.log('  辅助: 页访问归因 ' + JSON.stringify(a.visit_by || {}));
        console.log('  辅助: 位置批量读 ' + (a.batch_reads || 0) + ' 次  位置失效 ' +
            (a.position_invalidations || 0) + ' 次  末尾 stale=' + a.final_positions_stale);
        console.log('  辅助: 扫描 ' + (a.scan_calls || 0) + ' 次 / 遍历 ' + (a.scan_pages || 0) +
            ' 页（均 ' + ((a.scan_pages || 0) / Math.max(1, a.scan_calls || 0)).toFixed(1) + ' 页/次）');
        if (process.env.K4_DEBUG) console.log('  渲染序列: ' + (a.render_log || []).join(' '));
        console.log('  辅助: 布局读归因 ' + JSON.stringify(a.layout_src || {}));
    }

    // ── 4K 相对其它场景的放大倍数（找出 4K 特有的大头） ───────────────
    console.log('\n===== 4k / fhd2 / fhd1 每单位次数对比（只列 4k 有值的） =====');
    console.log('单位'.padEnd(22) + '4k'.padStart(11) + 'fhd2'.padStart(11) + 'fhd1'.padStart(11) + '  4k/fhd2');
    for (const u of UNITS) {
        const a = results['4k'].units[u] || 0;
        if (!a) continue;
        const b = results['fhd2'].units[u] || 0;
        const c = results['fhd1'].units[u] || 0;
        const ratio = b > 0 ? (a / b) : (a > 0 ? Infinity : 0);
        console.log(u.padEnd(22) + String(a).padStart(11) + String(b).padStart(11) + String(c).padStart(11) +
            '  ' + (Number.isFinite(ratio) ? ratio.toFixed(2) : '∞'));
    }

    // ── 基线输出 / 对比 ────────────────────────────────────────────────
    if (PRINT_BASELINE) {
        console.log('\n/* ====== 粘回本文件的基线 ====== */');
        console.log('const BASELINE = {');
        for (const scene of SCENES) {
            const r = results[scene.id];
            console.log(`    '${scene.id}': {`);
            console.log(`        total: ${r.total},`);
            console.log('        units: {');
            for (const u of UNITS) {
                const n = r.units[u];
                if (!n) continue;
                console.log(`            ${u}: ${typeof n === 'number' ? +n.toFixed(3) : n},`);
            }
            console.log('        },');
            console.log('    },');
        }
        console.log('};');
        console.log('const SHARPNESS_BASELINE = ' + JSON.stringify({
            '4k': { afterZoom: results['4k'].sharpnessAfterZoom, final: results['4k'].sharpnessFinal },
            fhd2: { afterZoom: results['fhd2'].sharpnessAfterZoom, final: results['fhd2'].sharpnessFinal },
            fhd1: { afterZoom: results['fhd1'].sharpnessAfterZoom, final: results['fhd1'].sharpnessFinal },
        }, null, 4) + ';');
        return;
    }

    // ── 行为守卫 ────────────────────────────────────────────────────────
    const r4 = results['4k'];
    ok('4K 场景覆盖多可见页（至少一帧 ≥2 页同时可见）', r4.aux.max_visible_pages >= 2,
        'maxVisible=' + r4.aux.max_visible_pages);
    ok('4K 场景文档走 DOM 虚拟化', DOC_PAGES > DOM_VIRTUALIZE_MIN_PAGES);
    ok('4K 场景确实发生缩放 + 惯性（transform 写入 > 0）', r4.units.transform_write > 0,
        'transform=' + r4.units.transform_write);
    // 4K 单页位图（3808×5389×4 ≈78MB）超过预渲染份额（位图缓存的一半），整页预渲染
    // 必须收敛；1080p 单页 ≈20MB，正常派发。份额取自实例，不在探针里重抄档位表。
    const page4kBytes = 3808 * 5389 * 4;
    ok('4K 单页位图确实超过预渲染份额（这是收敛的前提）',
        page4kBytes > r4.aux.prerender_budget,
        'page=' + page4kBytes + ' share=' + r4.aux.prerender_budget);
    ok('4K：整页预渲染被字节预算收敛（不派发注定被驱逐的页）',
        (r4.units.prerender_dispatch || 0) === 0, 'dispatch=' + r4.units.prerender_dispatch);
    ok('1080p：正常分辨率下预渲染照常派发', (results['fhd2'].units.prerender_dispatch || 0) > 0,
        'dispatch=' + results['fhd2'].units.prerender_dispatch);
    ok('4K 场景提交节流常量来自源码', COMMIT_THROTTLE_MS === 48);
    ok('轨迹结束后没有无穷续期的 rAF 链', r4.aux.pending_rafs <= 4, 'pending=' + r4.aux.pending_rafs);
    // 退化防御的重试不再无条件全量重读：位置缓存没脏时重读不可能改变结果。
    // 未优化时每个扫描帧读 200 页（基线 740 次批量读）。
    ok('退化重试不再每次全量重读页位置（批量读 ≤ 10）',
        (r4.aux.batch_reads || 0) <= 10, 'batch_reads=' + r4.aux.batch_reads);

    // ── 设备像素等价性（4k vs fhd2：同设备像素、不同窗口尺寸） ──────────
    eq('等价性：覆盖层 backing store 由设备像素决定（4k = fhd2）',
        r4.aux.overlay_backing, results['fhd2'].aux.overlay_backing);
    eq('等价性：覆盖层清除面积（百万设备像素，4k = fhd2）',
        r4.units.overlay_clear_mpx, results['fhd2'].units.overlay_clear_mpx, 0.05);
    ok('等价性：瓦片设备宽度在 2% 内相等（scale=1；页宽 = 视口 - 32，DPR 乘法放大 32px 差）',
        Math.abs(r4.aux.tile_dev_w_at_scale1 - results['fhd2'].aux.tile_dev_w_at_scale1) /
            Math.max(1, r4.aux.tile_dev_w_at_scale1) <= 0.02,
        '4k=' + r4.aux.tile_dev_w_at_scale1 + ' fhd2=' + results['fhd2'].aux.tile_dev_w_at_scale1);
    // 明确记录（不是断言「相等」）：页面位图不随设备像素等价，因为
    // _pdf_cap_render_dpr 的 1:1 下限让「CSS 宽 > 位图宽上限」的窗口按 CSS 1:1
    // 栅格化。4K 视口下 css_w=3808 → 位图 3808 宽；1080p@DPR2 下 css_w=1888 → 位图
    // 1888 宽（DPR 被上限夹到 1）。前者是真正的 1:1 设备像素，后者是半密度，
    // 所以 4K 场景的栅格化像素是 fhd2 的 4 倍——这是清晰度差，不是浪费。
    console.log('\n归因：4K 整页栅格化 ' + (r4.aux.raster_mpx || 0) + ' Mpx，fhd2 ' +
        (results['fhd2'].aux.raster_mpx || 0) + ' Mpx（1:1 下限使 4K 视口按 CSS 宽度满密度栅格化）');

    // ── 清晰度守卫（硬性）：逐项与基线完全相等 ─────────────────────────
    if (SHARPNESS_BASELINE) {
        for (const scene of SCENES) {
            const want = SHARPNESS_BASELINE[scene.id];
            const got = {
                afterZoom: results[scene.id].sharpnessAfterZoom,
                final: results[scene.id].sharpnessFinal,
            };
            for (const phase of ['afterZoom', 'final']) {
                const g = JSON.stringify(got[phase]);
                const w = JSON.stringify(want[phase]);
                ok(`清晰度守卫[${scene.id}.${phase}]：可见页 DPR / 画布 backing store / 瓦片 DPR / 覆盖层 DPR / 提交位图尺寸 逐项相等`,
                    g === w, g === w ? '' : '\n  got  ' + g + '\n  want ' + w);
            }
        }
    }

    // ── 加权守卫 ────────────────────────────────────────────────────────
    const TARGET_REDUCTION = 0.30;
    if (BASELINE) {
        // 逐项防回退只钉 4K（主场景）：1080p 两个场景是对照，分辨率无关的修复
        // 会改变它们的单位构成（例如泵的前瞻页数按屏换算后减少占位栅格化），
        // 那里只守住总分与清晰度。
        {
            const r = results['4k'];
            const b = BASELINE['4k'];
            const regressed = Object.keys(WEIGHTS).filter((u) => (r.units[u] || 0) > (b.units[u] ?? 0) + 1e-6);
            ok('[4k] 没有单项高于基线（逐项防回退）', regressed.length === 0,
                regressed.map((u) => u + ' ' + r.units[u] + '>' + (b.units[u] ?? 0)).join('; '));
        }
        ok('4K 总分相对基线下降 ≥30%（加权）',
            r4.total <= Math.round(BASELINE['4k'].total * (1 - TARGET_REDUCTION)),
            'total=' + r4.total + ' baseline=' + BASELINE['4k'].total +
            ' target<=' + Math.round(BASELINE['4k'].total * (1 - TARGET_REDUCTION)));
        for (const id of ['fhd2', 'fhd1']) {
            ok(`[${id}] 总分不高于基线（其它分辨率不得回退）`,
                results[id].total <= BASELINE[id].total,
                'total=' + results[id].total + ' baseline=' + BASELINE[id].total);
        }
    }

    console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
    if (failures.length) console.log('失败: ' + failures.join('; '));
    if (fail) process.exitCode = 1;
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (55s)')), 55000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    console.log('FAIL  探针异常: ' + (e && e.stack || e));
    process.exitCode = 1;
}
