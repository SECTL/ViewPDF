/**
 * zoom-perf-probe.mjs —— 缩放（Ctrl+滚轮 / 两指捏合）开销的可执行基线探针
 *
 * 目标：给「缩放」手势定一份**可复现**的开销基线，让后续优化能证明「再降 20%」，
 * 并且任何回退都会当场变红。
 *
 * 做法（与 reader-momentum / mount-gate / display-canvas-pool 同一套路）：
 *  - 不做源码文本断言，而是把真实的 DocumentReaderManager 类整段装进 vm 沙箱
 *    （stubs + 真实源码），对它 `new` 出来的实例调用**真实方法**；
 *  - 固定文档（200 页、视口附近多页可见）与固定缩放轨迹（12 帧，
 *    1 → 4 → 0.25 → 3），每段之后按真实时序（150ms 缩放收尾 + ~128ms 渲染恢复）
 *    推进假时钟；
 *  - 用计数型 DOM / 画布 / worker 依赖统计每类昂贵工作的次数，再乘
 *    WEIGHTS 表里**写死并注明依据**的单位权重，得到总分（work units）。
 *
 * 只读 src/：本文件不修改任何产品源码；它唯一的输入是仓库里的真实源码。
 *
 * 用法：
 *   node tests/zoom-perf-probe.mjs               # 跑一遍 + 与 BASELINE 对比 + 防回退断言
 *   node tests/zoom-perf-probe.mjs --baseline    # 同上（显式写出来而已）
 *   node tests/zoom-perf-probe.mjs --print-baseline  # 打印可直接粘回本文件的 BASELINE 块
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

const args = process.argv.slice(2);
const PRINT_BASELINE = args.includes('--print-baseline');
// 对比是默认模式；--baseline 只是把它显式写出来（无额外行为）。

/* ════════════════════════════════════════════════════════════════════════
 * 单位权重表
 *
 * 参照单位 page_visit = 1：一次页级循环迭代（数组读 + 几个比较），约 1µs。
 * 其余权重都是「这类工作大约等于多少次 page_visit」的数量级估计，
 * 依据写在每一项后面。它们是**先验估计**，不随实测结果调整；
 * 改权重必须同时改这里的理由，否则基线就不再可比。
 * ════════════════════════════════════════════════════════════════════════ */
const WEIGHTS = {
    // 一次强制同步布局（读 clientWidth/offsetTop/getBoundingClientRect 触发
    // style+layout 刷新）按 ~1ms 估：1ms / 1µs = 1000。这是保守值，真机上
    // 布局范围越大越贵；reader-momentum 记录的「每帧 3 次强制布局读」就是这条。
    layout_read: 1000,
    // 参照单位。
    page_visit: 1,
    // _compute_page_layout：分配 2×N 数组 + 逐页写 _cached_top/_cached_h +
    // wrapper 样式写。固定成本取 50（几十次页级工作的量级）。
    layout_recompute: 50,
    // canvas.width/height 赋新值 = 丢弃旧 backing store + 重建合成器纹理。
    // AGENTS.md 记录单次重分配 ≈ 200ms rAF 帧饿（200ms / 1µs 已是 2×10^5，
    // 这里取 10^4 表示「只按一半的可感阻塞计」）。
    canvas_realloc_dim: 10000,
    // 位图缓存 miss = 一次整页栅格化 + GPU 上传。
    bitmap_miss: 5000,
    // worker 渲染派发：参数计算 + 队列 + 画布取用（栅格化本身在 worker）。
    render_dispatch: 2000,
    // 后台预渲染入队：可被虚拟化/新目标取消或驱逐，权重低于可见页派发。
    prerender_scheduled: 200,
    // 可见页进入（真实实现会建层/建 tile/派发渲染）。
    page_visible: 200,
    // 可见页离开（真实实现会销毁 tile、归还画布、卸载 DOM，单页最重 ~6ms）。
    page_hidden: 300,
    // 全视口 clearRect（1920×1080 @2x ≈ 8.3M 像素）。
    overlay_clear: 2000,
    // 全幅快照拷贝 / 全幅 drawImage。
    overlay_redraw: 1500,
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
    // 同步提交一帧位图（8~20MB 纹理上传；48ms 全局节流就是按 300~600ms
    // 帧饿标定的）。取 3000 表示「远大于一次布局、小于一次画布重分配」。
    sync_commit: 3000,
    // update_visible_tile_dpr：DPR 重算 + 延迟重建调度（重建里的重分配另计）。
    tile_dpr_update: 100,
    // 边界重算（纯数学）。
    move_bound_compute: 5,
    // wrapper transform 样式写（样式失效 + 合成）。
    transform_write: 10,
    // ResolutionController.mark_interaction：时间戳写。
    mark_interaction: 1,
    // _dr_mark_render_gesture：期限字段 + 限流调用。
    gesture_mark: 2,
    // setTimeout 分配/清理。
    timer_arm: 5,
    // 一次可见性扫描的固定开销（二分 + 差集 + 状态机）。
    visibility_scan: 20,
    // 视口外真实 DOM 建层。
    mount_attempt: 500,
};

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景参数（输入轨迹，不是测出来的结果）
 * ════════════════════════════════════════════════════════════════════════ */
const DOC_PAGES = 200;          // ≥200 页：强制走 DOM 虚拟化（阈值从源码解析后断言）
const ACTIVE_PAGE = 20;         // 首屏活动页
const VIEW_W = 1920;
const VIEW_H = 1080;
const ASPECT = 0.70710678;      // A4 竖版
const PAGE_GAP = 16;
const PAGE_PAD = 16;

// 12 帧缩放轨迹：1 → 4 → 0.25 → 3。0.25 那一档让视口里同时出现多页（页高
// 667 CSS px < 1080 视口），覆盖「多可见页」的 hidden/visible 差集。三段之间
// 插入「停顿」（真实用户会停一下），每段停顿触发一次真实的缩放收尾 + 渲染恢复。
const TRAJECTORY = [1.2, 1.6, 2.0, 2.5, 3.2, 4.0, 3.2, 2.0, 0.5, 0.25, 1.4, 3.0];
const PAUSE_AFTER = new Set([6, 10, 12]);
// 这两帧走滚轮路径（_dr_wheel_frame → _dr_apply_scale），其余走捏合路径
// （_dr_sync_transform_schedule）。两条路径的每帧落点不同，都要覆盖。
const WHEEL_FRAMES = new Set([6, 11]);

/* ════════════════════════════════════════════════════════════════════════
 * 源码读取与常量解析
 * ════════════════════════════════════════════════════════════════════════ */
const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const SRC = read_loadable_reader_source(ROOT);

function read_const(name, pattern) {
    const re = pattern || new RegExp('(?:^|\\n)(?:export )?const ' + name + ' = ([0-9.]+);');
    const m = re.exec(RAW);
    if (!m) throw new Error('从源码解析不到常量 ' + name + '（探针不能本地重抄）');
    return Number(m[1]);
}
const MOUNT_IDLE_AFTER_MS = read_const('MOUNT_IDLE_AFTER_MS');
const DOM_VIRTUALIZE_MIN_PAGES = read_const('DOM_VIRTUALIZE_MIN_PAGES');
const PREMOUNT_NEAR_PAGES = read_const('PREMOUNT_NEAR_PAGES');
const COMMIT_THROTTLE_MS = read_const('_DR_COMMIT_THROTTLE_MS',
    /static get _DR_COMMIT_THROTTLE_MS\(\) \{ return (\d+); \}/);
const MOTION_DPR_HOLD_MS = read_const('_DR_MOTION_DPR_HOLD_MS',
    /this\._DR_MOTION_DPR_HOLD_MS = (\d+);/);
// balanced 档的预渲染距离：从 RENDER_PERF_TIERS 源码里切出来，不本地重抄。
const BALANCED_SRC = RAW.slice(RAW.indexOf('balanced: {'), RAW.indexOf('high: {'));
const BALANCED_PRERENDER_DISTANCE = Number(/prerender_distance: (\d+)/.exec(BALANCED_SRC)?.[1]);

if (!(DOC_PAGES > DOM_VIRTUALIZE_MIN_PAGES)) {
    throw new Error(`固定文档 ${DOC_PAGES} 页必须大于虚拟化阈值 ${DOM_VIRTUALIZE_MIN_PAGES}`);
}

/* ════════════════════════════════════════════════════════════════════════
 * 计数与假时钟
 * ════════════════════════════════════════════════════════════════════════ */
const C = {};
const UNITS = Object.keys(WEIGHTS);
for (const u of UNITS) C[u] = 0;
// 只用于报告、不进总分的辅助计数
C.page_load = 0;
C.render_host_throttle = 0;
C.layout_pages = 0;      // _compute_page_layout 遍历的页数（归因，不重复计分）
C.scan_pages = 0;        // _check_page_visibility 扫描的页数（归因，不重复计分）

const count = (unit, n = 1) => { C[unit] += n; };
// 布局读的来源分解（只用于 --debug 报告；总分只认 layout_read）。
const READ_SRC = {};
const readLayout = (src) => { count('layout_read'); READ_SRC[src] = (READ_SRC[src] || 0) + 1; };

const FAKE = {
    now: 1000,
    timerSeq: 0,
    timers: [],           // { id, due, fn, cancelled }
    rafs: new Map(),      // id -> cb
    rafSeq: 0,
    idles: [],
};

function fakeSetTimeout(fn, ms) {
    count('timer_arm');
    const id = ++FAKE.timerSeq;
    FAKE.timers.push({ id, due: FAKE.now + (Number(ms) || 0), fn, cancelled: false });
    return id;
}
function fakeClearTimeout(id) {
    count('timer_arm');
    const t = FAKE.timers.find((t) => t.id === id);
    if (t) t.cancelled = true;
}
function fakeRAF(cb) {
    const id = ++FAKE.rafSeq;
    FAKE.rafs.set(id, cb);
    return id;
}
function fakeCancelRAF(id) { FAKE.rafs.delete(id); }
/** 执行当前已排队的 rAF（快照：回调里新排的下一帧不在本批执行）。
 *  每批视为一帧：推进 16.7ms，这样 48ms 提交节流、150ms 收尾等按帧决策的逻辑
 *  才和真实时间轴一致（时间不推进时，节流门会在同一批里挡住后续提交）。 */
function flushRafs() {
    if (FAKE.rafs.size === 0) return;
    const batch = [...FAKE.rafs.values()];
    FAKE.rafs.clear();
    for (const cb of batch) { FAKE.now += 16.7; count('raf_callback'); cb(); }
}
/** 推进假时钟：按到期顺序跑定时器，每个回调后执行一批 rAF。 */
function advance(ms) {
    const target = FAKE.now + ms;
    let steps = 0;
    for (; steps < 1000; steps++) {
        let next = null;
        for (const t of FAKE.timers) {
            if (t.cancelled || t.due > target) continue;
            if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
        }
        if (!next) break;
        FAKE.now = next.due;
        next.cancelled = true;
        next.fn();
        flushRafs();
    }
    if (steps === 1000) throw new Error('假时钟推进不收敛（定时器自我续期无界）');
    FAKE.now = target;
    flushRafs();
}

/* ════════════════════════════════════════════════════════════════════════
 * 计数型 DOM
 * ════════════════════════════════════════════════════════════════════════ */
function makeCtx(counter = null) {
    const ctx = {
        setTransform() {}, clearRect() { if (counter) count(counter); },
        drawImage() { if (counter) count(counter); },
        save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
        quadraticCurveTo() {}, arc() {}, ellipse() {}, fill() {},
        stroke() { count('stroke_flush'); }, closePath() {},
    };
    return ctx;
}

/**
 * 通用元素 mock。布局属性读取一律计数：它们是 forced layout 的唯一来源。
 */
function makeElement(tag = 'div') {
    let offsetTop = 0;
    let offsetHeight = 0;
    const el = {
        tagName: tag.toUpperCase(),
        style: {},
        dataset: {},
        className: '',
        children: [],
        parentNode: null,
        clientWidth: 0,
        clientHeight: 0,
        scrollWidth: 0,
        scrollHeight: 0,
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); },
            remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); },
            toggle(c, on) { if (on === undefined ? this._s.has(c) : !on) this._s.delete(c); else this._s.add(c); },
        },
        appendChild(c) { c.parentNode = el; el.children.push(c); return c; },
        removeChild(c) { const i = el.children.indexOf(c); if (i >= 0) el.children.splice(i, 1); c.parentNode = null; return c; },
        insertBefore(c) { return el.appendChild(c); },
        addEventListener() {}, removeEventListener() {},
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        querySelector() { return null; },
        querySelectorAll() { return []; },
        getContext() { return makeCtx(); },
        getBoundingClientRect() {
            readLayout('element.rect');
            return { left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
        },
        get offsetTop() { readLayout('page.offsetTop'); return offsetTop; },
        set offsetTop(v) { offsetTop = v; },
        get offsetHeight() { readLayout('page.offsetHeight'); return offsetHeight; },
        set offsetHeight(v) { offsetHeight = v; },
    };
    return el;
}

/** 画布 mock：width/height 的**真实变化**计一次 backing-store 重分配。 */
function makeCanvas() {
    let w = 0, h = 0;
    const ctx = makeCtx();
    const canvas = {
        tagName: 'CANVAS',
        style: {},
        className: '',
        parentNode: null,
        __pooled: false,
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        appendChild(c) { c.parentNode = canvas; return c; },
        removeChild(c) { if (c) c.parentNode = null; return c; },
        addEventListener() {}, removeEventListener() {},
        getContext() { return ctx; },
        getBoundingClientRect() {
            readLayout('canvas.rect');
            return { left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
        },
        get width() { return w; },
        set width(v) { if (v !== w) { w = v; count('canvas_realloc_dim'); } },
        get height() { return h; },
        set height(v) { if (v !== h) { h = v; count('canvas_realloc_dim'); } },
        remove() { if (canvas.parentNode) canvas.parentNode.removeChild(canvas); },
    };
    return canvas;
}

/* ════════════════════════════════════════════════════════════════════════
 * 沙箱：真实 OverlayManager + ResolutionController + DocumentReaderManager
 * ════════════════════════════════════════════════════════════════════════ */
const quietConsole = {
    log() {}, info() {}, debug() {}, warn: (...a) => console.warn(...a), error: (...a) => console.error(...a),
};

const documentMock = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : makeElement(tag)),
    createDocumentFragment: () => makeElement('#fragment'),
    addEventListener() {}, removeEventListener() {},
    body: makeElement('body'),
    documentElement: makeElement('html'),
    activeElement: null,
};

const windowMock = {
    state: {},
    DRAW_CONFIG: {
        baseDpr: 2, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true,
        penEffectMode: 'off', penColor: '#123456', penWidth: 5,
        momentumEnabled: true,
    },
    devicePixelRatio: 2,
    innerWidth: VIEW_W,
    innerHeight: VIEW_H,
    requestIdleCallback: (cb) => { FAKE.idles.push(cb); return FAKE.idles.length; },
    cancelIdleCallback() {},
    matchMedia: () => ({ addEventListener() {} }),
};
const performanceMock = { now: () => FAKE.now, memory: undefined };

// 1) 真实 ResolutionController（DPR 唯一事实来源）
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
new Function('window', 'performance', 'console', RC_SRC)(windowMock, performanceMock, quietConsole);
const ResolutionController = windowMock.ResolutionController;
// 计数包装：真实方法照常执行
const realMarkInteraction = ResolutionController.mark_interaction.bind(ResolutionController);
ResolutionController.mark_interaction = function () { count('mark_interaction'); return realMarkInteraction(); };

// 2) 真实 OverlayManager
const OM_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/overlay-manager.js'), 'utf8');
const OverlayManager = new Function('window', 'document', 'console',
    OM_SRC + '\nreturn OverlayManager;')(windowMock, documentMock, quietConsole);

// 3) 真实 DocumentReaderManager（整段类，stubs 与 display-canvas-pool 同源）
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
if (start < 0 || end < 0) throw new Error('找不到 DocumentReaderManager 的类边界');
// 真实 ImageBitmap 恒暴露 width/height（close 后归零——提交入口 C1 守卫与
// idle-swap 排空守卫依赖的正是这个语义）。旧 mock 无尺寸属性，C1（2026-12-27）
// 引入后种下的挂起提交全被误拒。构造传入维度，与调用侧 src_w/src_h 一致。
class ImageBitmapMock {
    constructor(w = 0, h = 0) { this.width = w; this.height = h; }
    close() { this.width = 0; this.height = 0; }
}
const ReaderClass = new Function('window', 'document', 'performance', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;')(
    windowMock, documentMock, performanceMock, fakeRAF, fakeCancelRAF,
    (cb) => { FAKE.idles.push(cb); return FAKE.idles.length; }, fakeSetTimeout, fakeClearTimeout,
    ImageBitmapMock, async () => ({}), { getItem: () => null, setItem() {} },
    () => ({ paddingTop: PAGE_PAD + 'px', rowGap: PAGE_GAP + 'px', gap: PAGE_GAP + 'px' }),
    function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    quietConsole, function Worker() {});

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景
 * ════════════════════════════════════════════════════════════════════════ */
const reader = new ReaderClass();
const overlayCanvas = makeCanvas();
const overlay = new OverlayManager({ resolution: ResolutionController });
overlay.attach(overlayCanvas, makeCtx('overlay_clear'), VIEW_W, VIEW_H);
// 覆盖层锚点：活动页的实时矩形（真实阅读器的 set_rect_anchor 写法）
overlay.set_rect_anchor({
    get_rect: () => pages[ACTIVE_PAGE].page_element.getBoundingClientRect(),
    get_scale: () => reader.dr_scale,
    fallback_origin: () => ({ x: 0, y: 0 }),
});
// 计数包装：真实 invalidate_transform 照常执行
const realOverlayInvalidate = overlay.invalidate_transform.bind(overlay);
overlay.invalidate_transform = function () { count('overlay_invalidate'); return realOverlayInvalidate(); };
const realApplyGeometry = overlay._apply_geometry.bind(overlay);
overlay._apply_geometry = function (...a) { const changed = realApplyGeometry(...a); if (changed) count('overlay_redraw'); return changed; };

// 容器 / 包裹层
// 页盒尺寸（与 _set_page_box_size 的权威公式一致）
const BASE_W = Math.max(200, VIEW_W - 32);
const BASE_H = Math.max(200, Math.round(BASE_W / ASPECT));
const container = makeElement('div');
{
    let cw = VIEW_W, ch = VIEW_H;
    Object.defineProperty(container, 'clientWidth', { get() { readLayout('container.clientWidth'); return cw; }, set: (v) => { cw = v; } });
    Object.defineProperty(container, 'clientHeight', { get() { readLayout('container.clientHeight'); return ch; }, set: (v) => { ch = v; } });
}
const wrapper = makeElement('div');
const TOTAL_H = PAGE_PAD * 2 + DOC_PAGES * BASE_H + (DOC_PAGES - 1) * PAGE_GAP;
{
    let sh = TOTAL_H;
    Object.defineProperty(wrapper, 'scrollHeight', { get() { readLayout('wrapper.scrollHeight'); return sh; }, set: (v) => { sh = v; } });
    wrapper.getBoundingClientRect = () => {
        readLayout('wrapper.rect');
        return { left: 0, top: reader.dr_canvas_y, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
    };
}
// 页盒尺寸（与 _set_page_box_size 的权威公式一致）
const STROKES = [0, 1].map((seed) => ({
    type: 'draw', color: '#123456', lineWidth: 3,
    points: Array.from({ length: 40 }, (_, i) => ({
        fromX: i * 3, fromY: seed * 10 + i, toX: i * 3 + 2, toY: seed * 10 + i + 1,
    })),
}));

const mkTileRenderer = () => ({
    estimate_bytes: () => 0,
    tileInfos: [],
    update_visible_tile_dpr() { count('tile_dpr_update'); },
});

const pages = [];
for (let i = 0; i < DOC_PAGES; i++) {
    const el = makeElement('div');
    el.style.width = BASE_W + 'px';
    el.style.height = BASE_H + 'px';
    const near = Math.abs(i - ACTIVE_PAGE) <= 2;
    pages.push({
        index: i, page_num: i + 1, aspect_ratio: ASPECT,
        page_element: el, _img_el: null, render_mode: 'pdfjs',
        stroke_history: i === ACTIVE_PAGE ? STROKES : [],
        is_visible: false, is_tiles_initialized: true, is_virtualized: false,
        tile_renderer: near ? mkTileRenderer() : null,
        coord_width: BASE_W, coord_height: BASE_H,
        pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        _dr_commit_pending: false,
    });
}
// 页级循环迭代计数（Proxy 只计数，不改变语义）
const pagesProxy = new Proxy(pages, {
    get(target, prop, recv) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) count('page_visit');
        return Reflect.get(target, prop, recv);
    },
});
reader.page_manager = {
    pages_list: pagesProxy,
    current_index: ACTIVE_PAGE,
    get_current_page: () => pages[ACTIVE_PAGE],
    get_page_count: () => DOC_PAGES,
};

// 先保持关闭态调用 apply_perf_tier：真实方法在 is_open 时会立刻跑一遍
// 可见性扫描 + 回收，那属于打开成本，不属于缩放轨迹。
reader._scroll_container = container;
reader._zoom_wrapper = wrapper;
reader._cached_container_rect = null;
reader._dr_transform_changed = true;
reader.active_page_index = ACTIVE_PAGE;
reader.batch_draw = { overlay, _tileRenderer: null };
reader._pages_with_tiles = new Set([ACTIVE_PAGE - 2, ACTIVE_PAGE - 1, ACTIVE_PAGE, ACTIVE_PAGE + 1, ACTIVE_PAGE + 2]);
reader._render_host = { set_throttled() { C.render_host_throttle++; } };
reader._active_folder = null;
reader._pending_first_render = false;
reader.apply_perf_tier('balanced');   // 真实方法：13 个字段 + 缓存/池清理
reader._dr_last_move_time = FAKE.now - 10;

// dr_scale = 1 时把活动页放在视口中央
reader.dr_scale = 1;
reader.dr_cached_inv_scale = 1;
reader.dr_canvas_x = 0;
reader.dr_canvas_y = VIEW_H / 2 - ((ACTIVE_PAGE * (BASE_H + PAGE_GAP) + PAGE_PAD) + BASE_H / 2);
reader.dr_move_bound = { min_x: 0, max_x: 0, min_y: 0, max_y: 0 };
reader.dr_min_scale = 0.25;
reader.dr_max_scale = 8;

// 被 mock 的依赖：真实方法决定何时调用它们，它们只计数 / 维持状态。
reader._on_page_visible = (i) => {
    count('page_visible');
    const pd = pages[i];
    if (!pd) return;
    pd.is_visible = true;
    reader._resize_page_layout(i, reader._get_page_base_width());   // 真实：稳态下幂等早退
};
reader._on_page_hidden = (i) => {
    count('page_hidden');
    const pd = pages[i];
    if (pd) pd.is_visible = false;
};
reader._render_pdf_page_direct = (i, force, _a, is_prerender) => {
    count('render_dispatch');
    const pd = pages[i];
    if (!pd?.page_element) return Promise.resolve();
    const want = reader._pdf_desired_render_params(i, pd, !!is_prerender);   // 真实
    if (!reader._bitmap_cache_get(i, want.css_w, want.target_dpr)) count('bitmap_miss'); // 真实缓存判定
    return Promise.resolve();
};
reader._prerender_page = async () => {};
reader._load_pdf_page = () => { C.page_load++; };
reader._ensure_page_element = (i) => {
    count('mount_attempt');
    const pd = pages[i];
    if (pd && !pd.page_element) pd.page_element = makeElement('div');
    return pd?.page_element || null;
};

// 计数包装：真实方法照常执行，只统计调用次数与归因页数。
const realMoveBound = reader._dr_update_move_bound.bind(reader);
reader._dr_update_move_bound = function () { count('move_bound_compute'); return realMoveBound(); };
const realMarkGesture = reader._dr_mark_render_gesture.bind(reader);
reader._dr_mark_render_gesture = function () { count('gesture_mark'); return realMarkGesture(); };
const realComputeLayout = reader._compute_page_layout.bind(reader);
reader._compute_page_layout = function () {
    count('layout_recompute');
    const before = C.page_visit;
    const out = realComputeLayout();
    C.layout_pages += C.page_visit - before;
    return out;
};
// 缩放期的可见性补扫：按调用时刻的 _dr_is_zooming 分类，并记录 visible_only。
// 新行为不再是「缩放帧内零扫描」，而是「缩放中只做限频的 visible-only 补扫，
// 绝不全量」：全量扫描会做 hidden 差集（运动中摘画布 → 反向缩放白屏），
// 且要走完整个预渲染窗口。
const zoomScans = { calls: 0, visibleOnly: 0, full: 0 };
const realScan = reader._check_page_visibility.bind(reader);
reader._check_page_visibility = function (options) {
    count('visibility_scan');
    if (reader._dr_is_zooming) {
        zoomScans.calls++;
        if (options?.visible_only === true) zoomScans.visibleOnly++;
        else zoomScans.full++;
    }
    const before = C.page_visit;
    const out = realScan(options);
    C.scan_pages += C.page_visit - before;
    return out;
};
// 预渲染调度：缩放中必须整段让路（_schedule_prerender 的 _dr_is_zooming 守卫）。
// 该路径由 zoom-raster-probe 的 D 场景（缩放中派发 < 恢复后）覆盖到这里不重复。
const realCommit = reader._pdf_commit_render_result.bind(reader);
const committedSizes = new Set();
reader._pdf_commit_render_result = function (...a) {
    const committed = realCommit(...a);
    if (committed) {
        count('sync_commit');   // 只计真正接管的提交，不计被守卫挡回的尝试
        committedSizes.add((a[3] | 0) + 'x' + (a[4] | 0));
    }
    return committed;
};

// 真实笔画渲染模块（缩放停顿时的瓦片重建末端就是它）。
const strokeSrc = [
    'src/modules/canvas/context-state.js',
    'src/modules/canvas/stroke-cache.js',
    'src/modules/canvas/stroke-renderer.js',
].map((f) => fs.readFileSync(path.join(ROOT, f), 'utf8')).join('\n')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*$/gm, '')
    .replace(/^export\s+/gm, '');
class CountingPath2D {
    constructor() { count('path2d_build'); }
    moveTo() {} lineTo() { count('stroke_segment'); } quadraticCurveTo() { count('stroke_segment'); }
    arc() {} ellipse() {}
}
const renderStrokesToContext = new Function('window', 'Path2D', 'console',
    strokeSrc + '\nreturn renderStrokesToContext;')(windowMock, CountingPath2D, quietConsole);

/* ════════════════════════════════════════════════════════════════════════
 * 轨迹执行
 * ════════════════════════════════════════════════════════════════════════ */
// 场景搭建完成后清零：只测轨迹本身。
// 挂起提交用的显示画布也在计数窗口之前分配好（画布初始化属于场景搭建）。
const seedCanvases = new Map();
for (const i of [ACTIVE_PAGE - 1, ACTIVE_PAGE, ACTIVE_PAGE + 1, ACTIVE_PAGE + 2]) {
    const canvas = makeCanvas();
    canvas.width = i === ACTIVE_PAGE ? 944 : 900;   // 活动页尺寸已匹配 → 提交时不重分配
    canvas.height = i === ACTIVE_PAGE ? 1335 : 1300;
    seedCanvases.set(i, canvas);
}

for (const u of UNITS) C[u] = 0;

let prevScale = reader.dr_scale;
let fingerPhase = 0;

function zoomFrame(frameNo, scale) {
    FAKE.now += 16.7;                            // 一帧的真实时长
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
    reader._dr_update_move_bound();             // 真实
    reader._dr_update_canvas_position();         // 真实
    reader._dr_set_zooming();                    // 真实 → _dr_mark_render_gesture（真实）
    fingerPhase++;
    reader._dr_update_pinch_velocity(             // 真实
        { x: 500 + fingerPhase, y: 500 },
        { x: 900 - fingerPhase, y: 520 });
    reader._dr_last_move_time = FAKE.now - 10;

    if (WHEEL_FRAMES.has(frameNo)) {
        reader._dr_wheel_frame();               // 真实 → _dr_apply_scale（缩放中提前返回）
    } else {
        reader._dr_sync_transform_schedule(     // 真实
            reader.dr_canvas_x, reader.dr_canvas_y, reader.dr_scale);
    }
    flushRafs();
}

/** 真实收尾：150ms 缩放收尾 + ~128ms 渲染恢复，都靠假时钟自然到期。 */
function settle() {
    // 260ms 覆盖两个定时器（150 / ~128）；运动期 hold 已缩短为 150ms，
    // 因此这 260ms 也会覆盖到 hold 到期后的升清补扫（计数里已包含它）。
    advance(260);
    if (process.env.ZOOM_PROBE_DEBUG) {
        console.error('[settle] scale=' + reader.dr_scale.toFixed(2) +
            ' active=' + reader.active_page_index +
            ' visible=' + pages.filter((p) => p.is_visible).length +
            ' prevVisible=' + (reader._dr_prev_visible ? reader._dr_prev_visible.size : -1) +
            ' queue=' + reader._prerender_queue.length +
            ' scans=' + C.visibility_scan +
            ' dispatch=' + C.render_dispatch +
            ' commits=' + C.sync_commit +
            ' reallocs=' + C.canvas_realloc_dim +
            ' reads=' + JSON.stringify(READ_SRC));
    }
    // 预渲染队列长度 = 本轮真实调度入队的页数（rIC 不执行，避免无界级联）。
    C.prerender_scheduled += reader._prerender_queue.length;
    // 真实笔画重绘 + 覆盖层清理：缩放停顿后可见页瓦片重建的末端。
    overlay.sync_transform();
    renderStrokesToContext(overlay.ctx, pages[ACTIVE_PAGE].stroke_history, {});
    overlay.clear({ x: 0, y: 0, x2: 100, y2: 100 });
}

// 挂起提交：缩放期真实完成的渲染结果会进 _deferred_commits，停顿后统一回贴。
// 在轨迹第 1 帧（已是手势期）种 4 条，由真实 _dr_defer_commit 负责上限/字节裁剪。
function seedDeferredCommits() {
    for (const i of [ACTIVE_PAGE - 1, ACTIVE_PAGE, ACTIVE_PAGE + 1, ACTIVE_PAGE + 2]) {
        const pd = pages[i];
        pd.pdf_canvas = seedCanvases.get(i);
        pd.pdf_render_seq = 7;
        reader._dr_defer_commit({
            page_index: i, page_data: pd,
            source: new ImageBitmapMock(944, 1335), src_w: 944, src_h: 1335,
            css_w: BASE_W, target_dpr: 1, my_seq: 7,
            is_prerender: true, cacheable: true, is_placeholder: false,
        });
    }
}

reader.is_open = true;
for (let f = 1; f <= TRAJECTORY.length; f++) {
    zoomFrame(f, TRAJECTORY[f - 1]);
    if (f === 1) seedDeferredCommits();
    if (PAUSE_AFTER.has(f)) settle();
}

/* ════════════════════════════════════════════════════════════════════════
 * 行为守卫（不是分数，是「这条路径的语义没被改坏」）
 * ════════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
    Object.is(got, want));

// 常量必须来自源码：这几个断言让「本地重抄副本」立刻露馅。
eq('MOUNT_IDLE_AFTER_MS 从源码解析', typeof MOUNT_IDLE_AFTER_MS, 'number');
eq('虚拟化阈值从源码解析后，固定文档确实走虚拟化', reader._dom_virtualize(), true);
eq('apply_perf_tier 后 prerender_distance = balanced 档源码值',
    reader._prerender_distance, BALANCED_PRERENDER_DISTANCE);
eq('提交节流常量从源码解析', COMMIT_THROTTLE_MS, 48);
eq('运动期 hold 常量从源码解析', MOTION_DPR_HOLD_MS, 150);
eq('近邻预挂载页数从源码解析', reader._premount_near_pages, PREMOUNT_NEAR_PAGES);

ok('12 帧轨迹全部执行', C.raf_callback > 0 && TRAJECTORY.length === 12);
// 缩放期的可见性补扫（2026-12 白屏修复）：不再禁止扫描，而是
//  1) 只允许 visible_only（全量扫描的 hidden 差集会摘掉运动中离场页的画布，
//     反向缩放时整页白屏）；
//  2) 必须被 33ms 限频（_dr_motion_scan 的唯一闸门），不能每个 rAF 回调都扫。
ok('缩放帧内确有 visible-only 补扫（白屏修复的路径真的在跑）',
    zoomScans.visibleOnly > 0, JSON.stringify(zoomScans));
eq('缩放帧内不得出现全量扫描（visible_only 门控生效）', zoomScans.full, 0);
ok('停顿收尾确实补扫（恢复通道真的跑过）', C.visibility_scan > 0, 'scans=' + C.visibility_scan);
// 移动边界几何缓存：12 帧只允许首帧读 DOM（3 个值），不得随帧数线性增长。
ok('12 帧内移动边界 DOM 读不随帧数增长（缓存生效）', C.layout_read < 12 * 3,
    'layout_read=' + C.layout_read);
ok('_compute_page_layout 只跑有限次（不是每帧 O(N)）', C.layout_recompute <= 2,
    'recompute=' + C.layout_recompute);
ok('挂起提交全部回贴（至少种下的 4 条都提交了）', C.sync_commit >= 4, 'commits=' + C.sync_commit);
ok('第 1 帧之后没有无穷续期的 rAF 链', FAKE.rafs.size <= 2, 'pending_rafs=' + FAKE.rafs.size);
ok('假时钟推进后没有未到期的缩放收尾定时器', reader._zoom_complete_timer === null);

/* ── 可见输出等价（硬约束）：优化只允许减少离屏/重复工作，绝不允许降低
 *    可见页的清晰度、移动像素或让可见页空白。与总分无关，单独钉住
 *    「用户看到的东西」：任何一项变化都必须显式改基线并说明。 ────────── */
const visibleNow = pages.filter((p) => p.is_visible);
ok('可见输出等价：轨迹覆盖了可见集（至少一页可见）', visibleNow.length > 0);
ok('可见输出等价：每个可见页都有已提交内容（不空白）',
    visibleNow.every((p) => p.pdf_render_css_width > 0 && p.pdf_render_dpr > 0 &&
        p.pdf_canvas && p.pdf_canvas.width > 0 && p.pdf_canvas.height > 0),
    visibleNow.map((p) => p.index + ':' + p.pdf_render_css_width + '/' + p.pdf_render_dpr).join(' '));
ok('可见输出等价：活动页画布 = 种子位图原始尺寸（1:1，不拉伸、不降密度）',
    pages[ACTIVE_PAGE].pdf_canvas?.width === 944 && pages[ACTIVE_PAGE].pdf_canvas?.height === 1335,
    'canvas=' + pages[ACTIVE_PAGE].pdf_canvas?.width + 'x' + pages[ACTIVE_PAGE].pdf_canvas?.height);
eq('可见输出等价：提交的位图尺寸集合', [...committedSizes].sort().join(','), '944x1335');
ok('离屏延后的换帧仍持有可回贴的缓存位图（结果不丢）',
    [...(reader._idle_canvas_swaps?.entries() || [])].every(([i, m]) =>
        !!reader._bitmap_cache_peek(i, m.css_w, m.target_dpr)),
    'pending=' + [...(reader._idle_canvas_swaps?.keys() || [])].join(','));

/* ── 布局等价（硬约束）：基准页宽缓存只允许少读 DOM，不允许改变布局结果 ──
 * 同一 reader、同一容器尺寸下，把 _get_page_base_width 临时换回未缓存的原始
 * 公式，再跑一遍布局三件套（计算坐标 / 应用坐标 / 重算移动边界），逐项比对
 * 页位置、页盒尺寸与位置、文档总高、移动边界。重算产生的计数整体回滚，
 * 不进入总分。 */
{
    const snapPositions = () => (reader._page_positions?.tops || [])
        .map((t, i) => t + ':' + reader._page_positions.heights[i]).join(',');
    const snapBoxes = () => pages.filter((p) => p.page_element)
        .map((p) => p.index + ':' + p.page_element.style.width + 'x' +
            p.page_element.style.height + '@' + p.page_element.style.top).join(',');
    const snapBound = () => [reader.dr_move_bound.min_x, reader.dr_move_bound.max_x,
        reader.dr_move_bound.min_y, reader.dr_move_bound.max_y].join(',');
    const beforePos = snapPositions();
    const beforeBoxes = snapBoxes();
    const beforeBound = snapBound();
    const beforeTotal = reader._page_positions.total;

    const savedCounters = { ...C };
    const savedDirty = reader._dr_mb_dom_dirty;
    const realBaseWidth = reader._get_page_base_width;
    reader._get_page_base_width = function () {
        return this._scroll_container ? Math.max(200, this._scroll_container.clientWidth - 32) : 800;
    };
    reader._dr_mb_dom_dirty = true;      // 强制移动边界重读，确保走真实公式
    reader._compute_page_layout();
    reader._apply_page_positions();
    reader._dr_update_move_bound();
    reader._get_page_base_width = realBaseWidth;
    reader._dr_mb_dom_dirty = savedDirty;
    Object.assign(C, savedCounters);

    eq('布局等价：页位置/高度逐项一致（缓存不改变布局结果）', snapPositions(), beforePos);
    eq('布局等价：页盒尺寸/位置逐项一致', snapBoxes(), beforeBoxes);
    eq('布局等价：文档总高一致', reader._page_positions.total, beforeTotal);
    eq('布局等价：移动边界逐项一致', snapBound(), beforeBound);
}

/* ════════════════════════════════════════════════════════════════════════
 * 加权总分
 * ════════════════════════════════════════════════════════════════════════ */
const scored = {};
let total = 0;
for (const u of UNITS) {
    const weighted = C[u] * WEIGHTS[u];
    scored[u] = weighted;
    total += weighted;
}

// 基线：由 `--print-baseline` 首次生成后粘贴于此。默认对比模式逐项打印增减。
// 权重不变时，这组数字就是「当前缩放路径的可复现开销」；优化后用 --print-baseline
// 重新生成并下调上限，即可证明「再降 20%」。
//
// 2026-12 重新生成：缩放中的限频 visible-only 补扫（白屏修复）让扫描、可见页
// 进入与占位派发重新出现在手势期内，以下增量全部来自那条路径：
//   visibility_scan 9→20、page_visit 2141→4115、page_visible 15→28、
//   render_dispatch 5→6、bitmap_miss 2→3、prerender_scheduled 16→32。
// 同一轮优化把 canvas_realloc_dim 6→2、layout_read 32→14、sync_commit 6→4。
// 旧 BASELINE.total（99534）与其 units 之和并不一致（在 HEAD 源码上实测
// 148712），说明 units 与 total 曾分别更新；这次两者一起重生成，逐项守卫
// 才有意义。prerender_scheduled 的变化不是缩放期派发（_schedule_prerender
// 在缩放中整段返回，见 zoom-raster-probe 的 D 场景），而是补扫更新滚动状态后
// 停稳时队列能填满 prerender_urgent_span（16）。
//
// timer_arm 24→29（2026-12 批注捏合白屏修复后重测，只改本项、total 不动）：
// 收尾方法 _dr_finish_zooming 末尾新增 _dr_schedule_disable_smooth_transform()，
// 手势结束后释放 will-change 合成层。12 帧轨迹有 3 次停顿收尾 → 3 次真实
// setTimeout；其中前两次在下一次缩放帧被 _dr_enable_smooth_transform 清掉
// （新手势接管 will-change 窗口，不清就会在用户还在缩放时摘掉合成层），
// clearTimeout 与 setTimeout 同样计入 timer_arm（计数口径），故合计 +5。
// 这不是重复排定时器：_dr_schedule_disable_smooth_transform 已有「id 非空
// 只后移截止时间、不重建」的合并逻辑；且批注模式只剩一指按住时，
// onPinchCompleted 的收尾分支不会执行，收尾里的这一次调度是唯一的释放点。
//
// timer_arm 29→41（2026-12 有界等待）：_await_bounded 给每个外部 await
// （渲染线程 open/render、主线程 getPage/render）注册一个超时定时器，完成时
// 清除；arm 与 clear 各计一次，故每个等待 +2（本轨迹 6 个）。换的是「promise
// 永不落地时 finally 仍会执行、_render_in_flight 归还」，没有它几个卡死请求
// 之后整份文档都排在槽位闸门前（整屏空白）。只改本项、total 不动。
const BASELINE = {
    total: 99671,
    units: {
        layout_read: 14,
        page_visit: 4115,
        layout_recompute: 1,
        canvas_realloc_dim: 2,
        bitmap_miss: 3,
        render_dispatch: 6,
        prerender_scheduled: 32,
        page_visible: 28,
        page_hidden: 2,
        overlay_clear: 3,
        overlay_invalidate: 14,
        path2d_build: 2,
        stroke_segment: 158,
        stroke_flush: 6,
        raf_callback: 21,
        sync_commit: 4,
        tile_dpr_update: 15,
        move_bound_compute: 14,
        mark_interaction: 12,
        gesture_mark: 12,
        timer_arm: 41,
        visibility_scan: 20,
    },
};
// 钉死的上限：基线总分。任何让开销变大的改动都会在这里变红。
const MAX_SCORE = BASELINE.total;
// 优化目标：在基线上再降 20%（只打印，不参与通过判定）。
const TARGET_REDUCTION = 0.2;

// 当前基线的 Top 3（由本文件运行时打印，这里只记录方向，数字以运行为准）：
//  1. canvas_realloc_dim —— 挂起提交回贴时 display canvas 的 width/height 重分配。
//     可削减：提交前按结果尺寸从显示画布池取精确尺寸（池已存在），或把同一页的
//     重复提交（见 sync_commit 的重复项）去重。预计可省该项 50%~100%。
//  2. layout_read —— _dr_update_move_bound 的 500ms 兜底重读 + 覆盖层锚点/自身
//     矩形每段重读一次。可削减：兜底改为「只由明确失效源置脏」，锚点矩形在
//     transform 未变时复用。预计可省 30%~50%。
//  3. sync_commit —— 其中约 1/3 是同一挂起任务的重复提交（flush 快照 + 节流重新
//     挂起 + 恢复补扫）。修掉重复即可省三分之一。

if (PRINT_BASELINE) {
    console.log('const BASELINE = {');
    console.log('    total: ' + total + ',');
    console.log('    units: {');
    for (const u of UNITS) {
        if (C[u]) console.log(`        ${u}: ${C[u]},`);
    }
    console.log('    },');
    console.log('};');
    process.exit(fail ? 1 : 0);
}

const rows = UNITS
    .map((u) => ({ unit: u, n: C[u], weight: WEIGHTS[u], score: scored[u] }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.score - a.score);

console.log('==== 缩放性能基线（' + TRAJECTORY.length + ' 帧, ' + DOC_PAGES + ' 页文档） ====');
console.log('单位'.padEnd(22) + '次数'.padStart(10) + '权重'.padStart(10) + '得分'.padStart(12) + '占比'.padStart(9) + '   Δ 基线');
for (const r of rows) {
    const pct = total > 0 ? (r.score / total * 100) : 0;
    const base = BASELINE.units?.[r.unit];
    const delta = base === undefined ? '' : (r.n - base >= 0 ? '+' : '') + (r.n - base);
    console.log(
        r.unit.padEnd(22) +
        String(r.n).padStart(10) +
        String(r.weight).padStart(10) +
        String(r.score).padStart(12) +
        (pct.toFixed(1) + '%').padStart(9) +
        '   ' + delta);
}
console.log('-'.repeat(78));
console.log('总分'.padEnd(22) + String(total).padStart(10) + ''.padStart(10) + String(total).padStart(12));
console.log('基线'.padEnd(22) + ''.padStart(10) + ''.padStart(10) + String(BASELINE.total).padStart(12) +
    '   差 ' + (total - BASELINE.total >= 0 ? '+' : '') + (total - BASELINE.total) +
    (BASELINE.total > 0 ? '（' + ((total - BASELINE.total) / BASELINE.total * 100).toFixed(1) + '%）' : ''));

console.log('\nTop 3 开销：');
rows.slice(0, 3).forEach((r, i) => {
    console.log(`  ${i + 1}. ${r.unit}  ${r.score} 分（${(r.score / total * 100).toFixed(1)}%）  ` +
        `次数 ${r.n} × 权重 ${r.weight}`);
});
if (BASELINE.total > 0) {
    const target = Math.round(BASELINE.total * (1 - TARGET_REDUCTION));
    console.log('\n目标（-20%）：总分 ≤ ' + target + '（当前 ' + total + '，还需再省 ' +
        Math.max(0, total - target) + ' 分）');
}

// 归因（只打印，不进总分，避免同一页被计两次）
console.log('\n归因：_compute_page_layout 遍历 ' + C.layout_pages + ' 页；' +
    '_check_page_visibility 扫描 ' + C.scan_pages + ' 页；' +
    '渲染宿主限流调用 ' + C.render_host_throttle + ' 次。');

if (BASELINE.total > 0) {
    ok('总分不高于钉死的基线上限（防性能回退）', total <= MAX_SCORE,
        'total=' + total + ' max=' + MAX_SCORE);
}
// 同样的对比也适用于逐项：任何一项比基线高都会单独点名（总分可能被别项抵消）。
const regressed = rows.filter((r) => {
    const base = BASELINE.units?.[r.unit] ?? 0;
    return r.n > base;
});
ok('没有单项比基线更高（逐项防回退）', regressed.length === 0,
    regressed.map((r) => r.unit + ' ' + r.n + '>' + (BASELINE.units[r.unit] ?? 0)).join('; '));

// 33ms 限频（执行型）：同一假时刻连续两次调用，第二次必须被闸门挡回。
// 放在计分之后：这次调用会产生真实扫描副作用，不能再影响上面的基线。
{
    reader._dr_drag_vis_t = 0;
    const first = reader._dr_motion_scan();
    const second = reader._dr_motion_scan();
    ok('_dr_motion_scan 被 33ms 限频（同一时刻第二次调用被节流）',
        first === true && second === false, 'first=' + first + ' second=' + second);
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
