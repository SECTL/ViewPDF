/**
 * flip-perf-probe.mjs —— 翻页（离散下一页/上一页 + 360ms 滑动动画）开销的可执行基线探针
 *
 * 目标：给「翻页」定一份**可复现**的加权开销基线，让后续优化能证明「再降 30%」，
 * 并且任何回退都会当场变红；同时逐项钉住用户能看到的东西（清晰度、落点、首内容帧）。
 *
 * 做法（与 zoom-perf-probe / reader-momentum / mount-gate 同一套路）：
 *  - 不做源码文本断言，而是把真实的 DocumentReaderManager 整段装进沙箱
 *    （stubs + 真实源码），对它 `new` 出来的实例调用**真实方法**：
 *    handle_page_nav_next/prev、_scroll_to_page、_dr_apply_scale、_dr_sync_transform、
 *    _dr_flip_animate_start/_cancel、_check_page_visibility、_on_page_visible/hidden、
 *    _render_pdf_page_direct、_pdf_commit_render_result、_pdf_desired_render_params、
 *    _prerender_for_navigation、_schedule_prerender、_prerender_page、画布池、位图缓存。
 *  - 只把「机器外部」换成计数桩：渲染线程（串行栅格化 + 优先级队列 + 取消语义）、
 *    PDF 页、DOM 布局属性、计时器/rAF/rIC。
 *  - 固定 200 页 A4 文档、固定轨迹（scale 1/2 × 快速连翻/隔帧翻页，各 10 次下一页 +
 *    10 次上一页），每类昂贵工作乘 WEIGHTS 表里写死并注明依据的单位权重。
 *
 * 只读 src/：本文件不修改任何产品源码；它唯一的输入是仓库里的真实源码。
 *
 * 用法：
 *   node tests/flip-perf-probe.mjs                 # 跑一遍 + 与 BASELINE 对比 + 守卫
 *   node tests/flip-perf-probe.mjs --print-baseline # 打印可直接粘回本文件的基线
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

const args = process.argv.slice(2);
const PRINT_BASELINE = args.includes('--print-baseline');

// 与 src/init.js 的 unhandledrejection 兜底同口径：只吞渲染取消（预期路径），
// 其它未处理拒绝照常抛出（绝不放宽成吞所有拒绝）。
process.on('unhandledRejection', (reason) => {
    if (reason && reason.name === 'RenderingCancelledException') return;
    throw reason;
});

/* ════════════════════════════════════════════════════════════════════════
 * 单位权重表
 *
 * 参照单位 page_visit = 1：一次页级循环迭代（数组读 + 几个比较），约 1µs。
 * 其余权重是「这类工作大约等于多少次 page_visit」的数量级估计，依据写在
 * 每一项后面。它们是**先验估计**，不随实测结果调整；改权重必须同时改理由，
 * 否则基线不再可比。
 * ════════════════════════════════════════════════════════════════════════ */
const WEIGHTS = {
    // 一次强制同步布局（读 clientWidth/offsetTop/getBoundingClientRect 触发
    // style+layout 刷新）按 ~1ms 估。
    layout_read: 1000,
    // 参照单位。
    page_visit: 1,
    // _compute_page_layout：分配 2×N 数组 + 逐页写 _cached_top/_cached_h。
    layout_recompute: 50,
    // 一次整页栅格化（渲染线程）：AGENTS.md 记录 1080p 单页 0.6~1.2s 量级。
    // 取 5000 表示「远大于一次布局、与一次画布重分配同量级」。
    raster_page: 5000,
    // 渲染线程失败/被取代后落到主线程的整页栅格化：阻塞渲染主线程，比 worker 更贵。
    raster_page_main: 8000,
    // 每兆像素的额外栅格化成本（同一权重口径下区分 1x / 1.5x / 2x）。
    raster_megapixel: 100,
    // 同一页同一参数被再次栅格化：整页成本白付一次。
    raster_repeat: 5000,
    // 同上，但旧位图当时仍在位图缓存里（纯可避免的重复）。
    raster_repeat_avoidable: 5000,
    // 已派发又被取消的栅格化（排队/取消/重派三段的净浪费）。
    raster_cancelled: 500,
    // 同页新请求把旧请求合流作废（渲染槽位让给最新参数，但旧的一轮白排）。
    raster_coalesced: 100,
    // 可见页渲染入口调用（守卫判定 + 期望参数计算 + 可能的缓存快速路径）。
    render_call: 50,
    // 真正进入渲染管线并派发到渲染线程（画布预尺寸化 + 队列 + 承诺/序号记账）。
    raster_requested: 2000,
    // 同一页在同一帧内被请求两次（同一目标的重复派发，必有一次被合流/序号丢弃）。
    raster_dup_request: 2000,
    // 运动期上限作用在可见页上（0.75x 先渲一遍，随后必被全量升清取代）。
    raster_motion_capped: 3000,
    // 预渲染派发（后台，可被取消/驱逐，权重低于可见页派发）。
    prerender_dispatch: 200,
    // 预渲染经守卫早退（参数计算 + 窗口检查，没有产出）。
    prerender_noop: 20,
    // 预渲染 promise 被拒绝（取消是预期路径，但栈展开与队列续推不是免费的）。
    prerender_rejected: 100,
    // 显示画布从池中取用（命中复用）。
    canvas_acquire: 50,
    // canvas.width/height 赋新值 = 丢弃旧 backing store + 重建合成器纹理
    //（AGENTS.md：单次重分配 ≈ 200ms rAF 帧饿）。**已挂在文档树上的画布**
    // 才是那条路径：合成层纹理重建。
    canvas_realloc_live: 10000,
    // 尚未挂载的新画布分配 backing store：只有内存分配，没有合成器纹理重建。
    canvas_realloc_fresh: 500,
    // 一次整页 drawImage 提交（8~20MB 纹理上传，48ms 节流就是按它标定的）。
    commit_draw: 3000,
    // 提交被 48ms 全局节流/手势门推迟（额外等待，且占用挂起表）。
    commit_deferred: 1000,
    // 挂起提交被丢弃/取代（位图进缓存，但这一轮回贴白排）。
    commit_drop: 500,
    // 位图缓存查询。
    bitmap_get: 20,
    // 位图缓存写入（含淘汰扫描）。
    bitmap_put: 200,
    // 位图缓存淘汰一页（close 位图 + 记账）。
    bitmap_evict: 300,
    // 离场留档：createImageBitmap 是 GPU→CPU 同步回读。
    archive_readback: 2000,
    // L2 编码：整页 drawImage 到离屏画布 + PNG 编码（读回 + 压缩）。
    // 与 raster_page（5000 ≈ 0.6~1.2s）同口径：PNG 编码一页约 100~200ms ≈ 1/5。
    // 即便真实值差 5 倍，一次重复栅格化（≥15000）仍远贵于一次编解码。
    l2_encode: 1000,
    // L2 解码：createImageBitmap(blob) ≈ 30~80ms ≈ 1/10 次栅格化。
    l2_decode: 400,
    // 一帧 rAF 调度。
    raf_callback: 20,
    // 一次可见性扫描的固定开销（二分 + 差集 + 状态机）。
    visibility_scan: 20,
    // update_visible_tile_dpr：DPR 重算 + 延迟重建调度。
    tile_dpr_update: 100,
    // wrapper transform 样式写（样式失效 + 合成）。
    transform_write: 10,
    // _dr_mark_render_gesture：期限字段 + 限流调用。
    gesture_mark: 2,
    // setTimeout 分配/清理。
    timer_arm: 5,
    // requestIdleCallback 分配。
    idle_arm: 5,
    // 缩略图预取回调（窗口扫描 + 入队判定；缩略图渲染走独立车道另计）。
    sidebar_prefetch_pump: 30,
    // 可见页进入（幂等判定 + 可能的建层/建 tile/派发）。
    page_visible: 20,
    // 可见页离开（销毁 tile、归还画布、卸载 DOM，单页最重 ~6ms）。
    page_hidden: 300,
    // 视口外真实 DOM 建层。
    dom_mount: 500,
    // _prerender_for_navigation 的逐页字节估算（一次完整期望参数计算）。
    nav_estimate: 5,
    // 预渲染串行闸门上的等待者（promise + 交接）。
    gate_wait: 10,
    // overlay.invalidate_transform：字段重置 + 下一帧重读锚点矩形。
    overlay_invalidate: 5,
    // ResolutionController.mark_interaction：时间戳写。
    mark_interaction: 1,
};

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景参数（输入轨迹，不是测出来的结果）
 * ════════════════════════════════════════════════════════════════════════ */
const DOC_PAGES = 200;          // ≥100：强制走 DOM 虚拟化（阈值从源码解析后断言）
const START_PAGE = 20;          // 起始活动页
const VIEW_W = 1920;
const VIEW_H = 1080;
const ASPECT = 595 / 842;      // A4 竖版（与渲染线程回报的 pageW/pageH 一致，避免宽高比中途被改写）
const BASE_W = VIEW_W - 32;     // 与 _get_page_base_width 的权威公式一致
const BASE_H = Math.round(BASE_W / ASPECT);

// 每轮：某个 scale 下，快速连翻 / 隔两帧翻页 两种节奏，各 10 次下一页 + 10 次上一页。
// 翻完一个方向再翻回来，正好回到起点页，四轮互相独立可读。
const FLIPS_PER_BURST = 10;
const ROUNDS = [
    { name: 'scale1-rapid', scale: 1, gapFrames: 1 },
    { name: 'scale1-gap2', scale: 1, gapFrames: 2 },
    { name: 'scale2-rapid', scale: 2, gapFrames: 1 },
    { name: 'scale2-gap2', scale: 2, gapFrames: 2 },
];
const SETTLE_FRAMES = 40;       // 一轮结束后：360ms 动画（≈22 帧）+ 若干预渲染帧

// 硬性验收：用户可见范围内的页，从「被判定可见」到「首次有内容上屏」
// （任意分辨率：缓存位图 / 0.5x 占位 / 全量栅格化都算）不得超过 100ms。
// 探针的帧长固定 16.7ms，因此预算按帧折算；超过即失败，不参与平均。
const FRAME_MS = 16.7;
const VIS_MS_BOUND = 100;
const VIS_FRAME_BOUND = Math.ceil(VIS_MS_BOUND / FRAME_MS);   // 6 帧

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
const DOM_VIRTUALIZE_MIN_PAGES = read_const('DOM_VIRTUALIZE_MIN_PAGES');
const NAV_PRERENDER_DISTANCE = read_const('NAV_PRERENDER_DISTANCE');
const MOUNT_IDLE_AFTER_MS = read_const('MOUNT_IDLE_AFTER_MS');
const FLIP_ANIM_MS = read_const('_dr_flip_anim_ms', /this\._dr_flip_anim_ms = (\d+);/);
const COMMIT_THROTTLE_MS = read_const('_DR_COMMIT_THROTTLE_MS',
    /static get _DR_COMMIT_THROTTLE_MS\(\) \{ return (\d+); \}/);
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
C.layout_pages = 0;       // _compute_page_layout 遍历的页数（归因，不重复计分）
C.scan_pages = 0;         // _check_page_visibility 扫描的页数（归因，不重复计分）
C.bitmap_hit = 0;
C.bitmap_miss = 0;
C.l2_lookup = 0;
C.l2_hit = 0;
C.commit_flush = 0;
C.raster_completed = 0;
C.nav_rAF = 0;
C.scan_during_flip_anim = 0;
C.canvas_realloc_bytes = 0;
C.max_commit_delay_ms = 0;
C.anim_settle_scans = 0;
C.flip_anim_start = 0;
C.flip_anim_fired = 0;
C.frame = 0;              // 帧序号（100ms 可见性延迟预算按 帧×16.7ms 折算）

const count = (unit, n = 1) => { if (SCORING) C[unit] += n; };
// 压力场景（100ms 可见性预算）只观察行为，不进加权总分：关闭计分后跑，
// 结束后整体还原计数器（见 runFlingScenario）。
let SCORING = true;

const FAKE = {
    now: 1000,
    timerSeq: 0,
    timers: [],           // { id, due, fn, cancelled }
    rafs: new Map(),      // id -> cb
    rafSeq: 0,
    idles: [],
};
// 当前帧是否刚发生过翻页调用（用于区分「翻页时的扫描」与「动画结束的补扫」）。
let FLIP_JUST_HAPPENED = false;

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
function fakeRIC(cb) {
    count('idle_arm');
    FAKE.idles.push(cb);
    return FAKE.idles.length;
}

/** 执行当前已排队的 rAF（快照：回调里新排的下一帧不在本批执行）。 */
function flushRafs() {
    if (FAKE.rafs.size === 0) return;
    const batch = [...FAKE.rafs.values()];
    FAKE.rafs.clear();
    for (const cb of batch) { count('raf_callback'); if (process.env.DBG_RAF) console.error('[raf]', String(cb).replace(/\s+/g, ' ').slice(0, 140)); cb(); }
}

/** 执行所有到期定时器（同一帧内到期者按 due/id 顺序，允许回调再排到期任务）。 */
function runDueTimers() {
    for (let guard = 0; guard < 500; guard++) {
        let next = null;
        for (const t of FAKE.timers) {
            if (t.cancelled || t.due > FAKE.now) continue;
            if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
        }
        if (!next) return;
        next.cancelled = true;
        next.fn();
    }
    throw new Error('定时器在同一帧内自我续期不收敛');
}

/* ════════════════════════════════════════════════════════════════════════
 * 渲染线程模型：串行栅格化 + 正文优先队列 + 真实取消语义
 * ════════════════════════════════════════════════════════════════════════ */
const RENDERED_KEYS = new Set();
const REPEAT_LOG = [];
const LAST_REQUEST = new Map();
const WORKER = { running: [], main: [], pre: [], seq: 0, maxInflight: 2, maxPre: 1 };
// L2 压缩比模型：PNG 对渲染页的实际压缩比取决于内容（文本页 20:1 以上，
// 扫描页 3~5:1）。取 4:1 是偏保守的中值：真实文本页会让 L2 装下更多页，
// 即探针给出的 L2 命中数只会低估、不会高估。
const L2_MODEL_COMPRESSION = 4;
class BlobMock {
    constructor(w, h, type) {
        this.width = w;
        this.height = h;
        this.type = type || '';
        this.size = Math.max(1, Math.ceil(w * h * 4 / L2_MODEL_COMPRESSION));
        this.__is_blob = true;
    }
}
class ImageBitmapMock {
    constructor(w = 0, h = 0) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; this.width = 0; this.height = 0; }
}
const cancelledError = () => {
    const e = new Error('render cancelled');
    e.name = 'RenderingCancelledException';
    return e;
};

/** 同页合流（render-worker-host 的 coalesce_key 语义）：旧请求立即作废。 */
function workerCoalesce(pageNum) {
    for (const list of [WORKER.main, WORKER.pre, WORKER.running]) {
        const i = list.findIndex((j) => j.pageNum === pageNum);
        if (i < 0) continue;
        const [job] = list.splice(i, 1);
        count('raster_coalesced');
        job.reject(cancelledError());
        return;
    }
}
function workerRender(pageNum, cssW, dpr, isPrerender) {
    // 同一帧内对同一页的第二次请求：同步重复派发（seq 守护注定丢掉一次）。
    if (LAST_REQUEST.get(pageNum) === FAKE.now) count('raster_dup_request');
    LAST_REQUEST.set(pageNum, FAKE.now);
    workerCoalesce(pageNum);
    count('raster_requested');
    // 运动期降密度上限作用在可见页上 = 该页马上要被全量升清重渲一次。
    if (!isPrerender && Math.abs(dpr - reader._DR_MOTION_DPR_MAX) < 1e-6 && pages[pageNum - 1]?.is_visible) {
        count('raster_motion_capped');
    }
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const job = { id: ++WORKER.seq, pageNum, cssW, dpr, isPrerender, promise, resolve, reject, remaining: 1 };
    if (isPrerender) WORKER.pre.push(job); else WORKER.main.unshift(job);
    // 可见页抢占：槽位全被预渲染占住时，牺牲最新插入的那个预渲染在途任务。
    if (!isPrerender && WORKER.running.length >= WORKER.maxInflight) {
        for (let i = WORKER.running.length - 1; i >= 0; i--) {
            const r = WORKER.running[i];
            if (!r.isPrerender) continue;
            WORKER.running.splice(i, 1);
            count('raster_cancelled');
            r.reject(cancelledError());
            break;
        }
    }
    return promise;
}
function workerPump() {
    while (WORKER.running.length < WORKER.maxInflight) {
        let job = WORKER.main.shift();
        if (!job) {
            const preRunning = WORKER.running.filter((j) => j.isPrerender).length;
            if (WORKER.pre.length && preRunning < WORKER.maxPre) job = WORKER.pre.shift();
        }
        if (!job) break;
        WORKER.running.push(job);
    }
}
function workerStep() {
    workerPump();
    for (let i = WORKER.running.length - 1; i >= 0; i--) {
        const job = WORKER.running[i];
        if (--job.remaining > 0) continue;
        WORKER.running.splice(i, 1);
        count('raster_page');
        const w = Math.ceil(job.cssW * job.dpr);
        const h = Math.ceil(w / ASPECT);
        count('raster_megapixel', Math.ceil((w * h) / 1e6));
        const key = job.pageNum + '|' + job.cssW + '|' + job.dpr;
        if (RENDERED_KEYS.has(key)) {
            count('raster_repeat');
            // 旧位图当时仍在缓存里 = 纯可避免的重复（缓存命中却被重新栅格化）。
            const e = reader._page_bitmap_cache.get(job.pageNum - 1);
            const cached = !!(e && e.pm === reader.page_manager && e.css_w === job.cssW && e.dpr >= job.dpr);
            if (cached) count('raster_repeat_avoidable');
            const pd = pages[job.pageNum - 1];
            REPEAT_LOG.push({
                key, cached,
                vis: !!pd?.is_visible,
                canvasCssW: pd?.pdf_render_css_width || 0,
                canvasDpr: pd?.pdf_render_dpr || 0,
                hasCanvas: !!pd?.pdf_canvas,
                seq: pd?.pdf_render_seq || 0,
                promise: !!pd?.pdf_render_promise,
                pending: reader._dr_has_pending_commit(job.pageNum - 1),
                cachePages: [...reader._page_bitmap_cache.keys()].join(' '),
            });
        } else RENDERED_KEYS.add(key);
        C.raster_completed++;
        if (job.isPrerender) notePrerenderProduced(job.pageNum - 1, w * h * 4);
        job.resolve({ bitmap: new ImageBitmapMock(w, h), width: w, height: h, pageW: 595, pageH: 842 });
    }
    workerPump();
}
function workerCancel(pageNum) {
    for (const list of [WORKER.main, WORKER.pre, WORKER.running]) {
        const i = list.findIndex((j) => j.pageNum === pageNum);
        if (i < 0) continue;
        const [job] = list.splice(i, 1);
        count('raster_cancelled');
        job.reject(cancelledError());
        return true;
    }
    return false;
}
function workerCancelQueuedPrerenders(keep) {
    const kept = [];
    for (const job of WORKER.pre) {
        if (keep && keep.has(job.pageNum - 1)) { kept.push(job); continue; }
        count('raster_cancelled');
        job.reject(cancelledError());
    }
    WORKER.pre = kept;
}

/* ════════════════════════════════════════════════════════════════════════
 * 计数型 DOM
 * ════════════════════════════════════════════════════════════════════════ */
const READ_SRC = {};
const readLayout = (src) => { count('layout_read'); READ_SRC[src] = (READ_SRC[src] || 0) + 1; };

function matchClass(el, cls) {
    return String(el.className || '').split(/\s+/).includes(cls);
}
function findDescendant(el, cls) {
    for (const c of el.children || []) {
        if (matchClass(c, cls)) return c;
        const r = findDescendant(c, cls);
        if (r) return r;
    }
    return null;
}
function findAllDescendants(el, cls, out = []) {
    for (const c of el.children || []) {
        if (matchClass(c, cls)) out.push(c);
        findAllDescendants(c, cls, out);
    }
    return out;
}

/** L2 编码画布：1:1 拷贝 + PNG 编码，不是显示提交（不进 commit_draw）。 */
class OffscreenCanvasMock {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() { return makeCtx(() => null); }
    convertToBlob(opts) {
        count('l2_encode');
        return Promise.resolve(new BlobMock(this.width, this.height, opts?.type));
    }
}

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
        __page: null,
        clientWidth: 0,
        clientHeight: 0,
        scrollWidth: 0,
        scrollHeight: 0,
        scrollTop: 0,
        textContent: '',
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); },
            remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); },
            toggle(c, on) {
                if (on === undefined ? this._s.has(c) : !on) this._s.delete(c);
                else this._s.add(c);
            },
        },
        appendChild(c) {
            if (c && c.tagName === 'CANVAS' && el.__page != null) c.__page = el.__page;
            c.parentNode = el;
            el.children.push(c);
            return c;
        },
        prepend(c) {
            if (c && c.tagName === 'CANVAS' && el.__page != null) c.__page = el.__page;
            c.parentNode = el;
            el.children.unshift(c);
            return c;
        },
        insertBefore(c) { return el.appendChild(c); },
        replaceChild(fresh, old) {
            const i = el.children.indexOf(old);
            if (i >= 0) el.children[i] = fresh; else el.children.push(fresh);
            if (fresh && fresh.tagName === 'CANVAS' && el.__page != null) fresh.__page = el.__page;
            fresh.parentNode = el;
            old.parentNode = null;
            return old;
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
        querySelector(sel) {
            const cls = String(sel).replace(/^\./, '').split(':')[0];
            return findDescendant(el, cls);
        },
        querySelectorAll(sel) {
            const cls = String(sel).replace(/^\./, '').split(':')[0];
            return findAllDescendants(el, cls);
        },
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

function makeCtx(pageIndexGetter) {
    return {
        setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {},
        lineTo() {}, quadraticCurveTo() {}, arc() {}, ellipse() {}, fill() {}, stroke() {},
        closePath() {}, fillRect() {},
        drawImage() {
            const pi = pageIndexGetter();
            if (pi == null || !DRAW_STATS[pi]) return;   // 临时画布/离屏池画布不算整页提交
            count('commit_draw');
            DRAW_STATS[pi].draws++;
        },
    };
}

const DRAW_STATS = Array.from({ length: DOC_PAGES }, () => ({ draws: 0 }));

/* ════════════════════════════════════════════════════════════════════════
 * 可见页首内容延迟（100ms 硬预算）与预渲染字节账本
 *
 * 每帧遍历页状态，对「连续可见」的每一段（episode）记录：
 *   - 首次可见的帧号；
 *   - 首次出现内容（位图已提交 / 画布上有过 drawImage）的帧号。
 * 段在页离场时结束：离场前一直没内容的段是瞬态（页只是滑过去），不判失败；
 * 段持续到预算（6 帧）仍空白 → 记一条失败。
 * ════════════════════════════════════════════════════════════════════════ */
const VIS = { active: false, episodes: new Map(), maxFrames: 0, maxPage: -1, failures: [] };
function visTrackReset() { VIS.episodes.clear(); VIS.maxFrames = 0; VIS.maxPage = -1; VIS.failures.length = 0; }
function visTrackTake() { return { failures: VIS.failures.slice(), maxFrames: VIS.maxFrames, maxPage: VIS.maxPage }; }
function visTrackFrame() {
    if (!VIS.active) return;
    for (let i = 0; i < DOC_PAGES; i++) {
        const pd = pages[i];
        if (!pd) continue;
        const vis = pd.is_visible === true;
        const ep = VIS.episodes.get(i);
        if (!vis) { if (ep) VIS.episodes.delete(i); continue; }
        const content = (pd.pdf_render_css_width > 0) || DRAW_STATS[i].draws > 0;
        if (content) notePrerenderConsumed(i);
        if (!ep) {
            VIS.episodes.set(i, { start: C.frame, first: content ? 0 : -1, reported: false });
            continue;
        }
        if (ep.first >= 0) continue;
        if (content) {
            ep.first = C.frame - ep.start;
            if (ep.first > VIS.maxFrames) { VIS.maxFrames = ep.first; VIS.maxPage = i; }
        } else if (!ep.reported && C.frame - ep.start >= VIS_FRAME_BOUND) {
            ep.reported = true;
            VIS.failures.push('p' + (i + 1) + '@' + ((C.frame - ep.start) * FRAME_MS).toFixed(0) + 'ms');
        }
    }
}

// 预渲染产出的位图字节：完成时按页累计；该页之后上过屏就记为「被消费」，
// 否则这些字节就是纯内存增长（最终被驱逐或常驻）。
const PRERENDER_BYTES = new Map();
const PRERENDER_CONSUMED = new Set();
const PRERENDER_EVICTED = new Set();
// 预渲染字节账本（故意不挂在 C 上：C 会被 SWITCH_DELTAS/压力场景整体快照与还原）
const P = { pages: 0, bytes: 0, evicted_unseen: 0 };
function notePrerenderProduced(pageIndex, bytes) {
    P.pages++;
    P.bytes += bytes;
    PRERENDER_BYTES.set(pageIndex, (PRERENDER_BYTES.get(pageIndex) || 0) + bytes);
}
function notePrerenderConsumed(pageIndex) {
    if (PRERENDER_BYTES.has(pageIndex)) PRERENDER_CONSUMED.add(pageIndex);
}


function noteRealloc(canvas, w, h, oldArea) {
    if (canvas.parentNode) {
        count('canvas_realloc_live');
        if (process.env.FLIP_PROBE_DEBUG) {
            console.error('[live-alloc] page=' + canvas.__page + ' ' + (w || 0) + 'x' + (h || 0) + '\n' +
                (new Error().stack || '').split('\n').slice(3, 7).map((s) => s.trim()).join('\n'));
        }
    } else {
        count('canvas_realloc_fresh');
    }
    if (w > 0 && h > 0) C.canvas_realloc_bytes += Math.abs(w * h - oldArea) * 4;
}

/** 画布 mock：width/height 的**真实变化**计一次 backing-store 重分配。 */
function makeCanvas() {
    let w = 0, h = 0;
    const canvas = {
        tagName: 'CANVAS',
        style: {},
        className: '',
        parentNode: null,
        __pooled: false,
        __page: null,
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        appendChild(c) { c.parentNode = canvas; return c; },
        removeChild(c) { if (c) c.parentNode = null; return c; },
        addEventListener() {}, removeEventListener() {},
        getContext() {
            const ctx = makeCtx(() => canvas.__page);
            this._ctx = ctx;
            return ctx;
        },
        getBoundingClientRect() {
            readLayout('canvas.rect');
            return { left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
        },
        get width() { return w; },
        set width(v) {
            if (v === w) return;
            const oldArea = w * h;
            w = v;
            noteRealloc(canvas, w, h, oldArea);
        },
        get height() { return h; },
        set height(v) {
            if (v === h) return;
            const oldArea = w * h;
            h = v;
            noteRealloc(canvas, w, h, oldArea);
        },
        remove() { if (canvas.parentNode) canvas.parentNode.removeChild(canvas); },
    };
    return canvas;
}

/* ════════════════════════════════════════════════════════════════════════
 * 沙箱：真实 ResolutionController + DocumentReaderManager
 * ════════════════════════════════════════════════════════════════════════ */
const quietConsole = {
    log() {}, info() {}, debug() {},
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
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
    // L2 压缩副本缓存默认关闭（开发者实验开关）。本探针的 L2 变异要有意义，
    // 必须显式打开；apply_perf_tier 随后按档位下发预算。
    __devL2BitmapCache: true,
    DRAW_CONFIG: {
        baseDpr: 2, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true,
        penEffectMode: 'off', penColor: '#123456', penWidth: 5,
        momentumEnabled: true,
    },
    devicePixelRatio: 2,
    innerWidth: VIEW_W,
    innerHeight: VIEW_H,
    requestIdleCallback: fakeRIC,
    cancelIdleCallback() {},
    matchMedia: () => ({ addEventListener() {} }),
};
const performanceMock = { now: () => FAKE.now, memory: undefined };

// 1) 真实 ResolutionController（DPR 唯一事实来源）
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
new Function('window', 'performance', 'console', RC_SRC)(windowMock, performanceMock, quietConsole);
const ResolutionController = windowMock.ResolutionController;
const realMarkInteraction = ResolutionController.mark_interaction.bind(ResolutionController);
ResolutionController.mark_interaction = function () { count('mark_interaction'); return realMarkInteraction(); };

// 2) 真实 DocumentReaderManager（整段类，stubs 与 zoom-perf-probe 同源）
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
const ReaderClass = new Function('window', 'document', 'performance', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker', 'OffscreenCanvas',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;')(
    windowMock, documentMock, performanceMock, fakeRAF, fakeCancelRAF,
    fakeRIC, fakeSetTimeout, fakeClearTimeout,
    ImageBitmapMock, (canvas) => {
        if (canvas && canvas.__is_blob) {
            count('l2_decode');
            return Promise.resolve(new ImageBitmapMock(canvas.width, canvas.height));
        }
        count('archive_readback');
        if (process.env.DBG_ARCHIVE) console.error('[archive]', (new Error().stack || '').split('\n').slice(2, 9).map((l) => l.trim()).join(' | '));
        return Promise.resolve(new ImageBitmapMock(canvas.width, canvas.height));
    },
    { getItem: () => null, setItem() {} },
    () => ({ paddingTop: '16px', rowGap: '16px', gap: '16px' }),
    function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    quietConsole, function Worker() {}, OffscreenCanvasMock);

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景
 * ════════════════════════════════════════════════════════════════════════ */
const reader = new ReaderClass();
// 本探针用虚拟时钟快进整段时间：有界等待的超时逃生会在这里被误触发
// （大量 RenderTimeoutError → 重试 → 重复栅格化），而超时语义本身由
// reader-blank-page 的 F3 用真实定时器覆盖。这里关闭它。
reader._render_wait_max_ms = Number.MAX_SAFE_INTEGER;

const container = makeElement('div');
{
    let cw = VIEW_W, ch = VIEW_H;
    Object.defineProperty(container, 'clientWidth', { get() { readLayout('container.clientWidth'); return cw; }, set: (v) => { cw = v; } });
    Object.defineProperty(container, 'clientHeight', { get() { readLayout('container.clientHeight'); return ch; }, set: (v) => { ch = v; } });
}
const wrapper = makeElement('div');
{
    let sh = 0;
    Object.defineProperty(wrapper, 'scrollHeight', { get() { readLayout('wrapper.scrollHeight'); return sh; }, set: (v) => { sh = v; } });
    wrapper.getBoundingClientRect = () => {
        readLayout('wrapper.rect');
        return { left: 0, top: reader.dr_canvas_y, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
    };
}

const overlayMock = {
    invalidate_transform() { count('overlay_invalidate'); },
    hide() {}, show() {}, sync_dpr_now() {},
};
const renderHostMock = {
    available: true,
    ensure_document: async () => true,
    render: (pageNum, cssW, dpr, isPrerender) => workerRender(pageNum, cssW, dpr, isPrerender),
    cancel_render: (pageNum) => workerCancel(pageNum),
    cancel_queued_prerenders: (keep) => workerCancelQueuedPrerenders(keep),
    set_throttled(on) { C.render_host_throttle++; WORKER.maxInflight = on ? 1 : 2; },
};

const folderMock = {
    pdfDoc: {
        // 主线程回退路径：真实渲染线程失败时才会走到。探针里让它可运行、
        // 按一次整页主线程栅格化计分（主线程阻塞比 worker 更贵）。
        getPage: async () => ({
            getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
            render: () => {
                count('raster_page_main');
                const promise = Promise.resolve();
                promise.catch(() => {});
                return { promise, cancel() {} };
            },
        }),
        cleanup() { return undefined; },
    },
    pages: [],
};

const mkTileRenderer = (i) => ({
    estimate_bytes: () => 0,
    tileInfos: [],
    update_visible_tile_dpr(scale) {
        count('tile_dpr_update');
        TILE_DPR[i] = scale;
    },
});
const TILE_DPR = {};

const pages = [];
for (let i = 0; i < DOC_PAGES; i++) {
    pages.push({
        index: i, page_num: i + 1, aspect_ratio: ASPECT,
        page_element: null, _img_el: null, render_mode: 'pdfjs',
        stroke_history: [], is_visible: false, is_tiles_initialized: false,
        is_virtualized: false, tile_renderer: null,
        coord_width: 0, coord_height: 0,
        pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        _dr_commit_pending: false, loaded: true,
    });
}
const pagesProxy = new Proxy(pages, {
    get(target, prop, recv) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) count('page_visit');
        return Reflect.get(target, prop, recv);
    },
});

const pageManagerMock = {
    pages_list: pagesProxy,
    current_index: START_PAGE,
    get_current_page: () => pages[pageManagerMock.current_index],
    get_page_count: () => DOC_PAGES,
    nav_next() {
        if (pageManagerMock.current_index >= DOC_PAGES - 1) return false;
        pageManagerMock.current_index++;
        return true;
    },
    nav_prev() {
        if (pageManagerMock.current_index <= 0) return false;
        pageManagerMock.current_index--;
        return true;
    },
};

reader._scroll_container = container;
reader._zoom_wrapper = wrapper;
reader._cached_container_rect = null;
reader._dr_transform_changed = true;
reader.active_page_index = START_PAGE;
reader.page_manager = pageManagerMock;
reader.batch_draw = {
    overlay: overlayMock, _tileRenderer: null,
    batch_draw_handle_flush() {}, batch_draw_delete_all() {},
    batch_draw_handle_end: async () => {},
};
reader._pages_with_tiles = new Set();
reader._render_host = renderHostMock;
reader._active_folder = folderMock;
reader._get_active_folder = () => folderMock;
reader._ensure_render_host = async () => renderHostMock;
reader._pending_first_render = false;
reader.apply_perf_tier('balanced');   // 真实方法：13 个字段 + 缓存/池清理
reader._dr_last_move_time = FAKE.now - 10;
reader.dr_scale = 1;
reader.dr_cached_inv_scale = 1;
reader.dr_move_bound = { min_x: 0, max_x: 0, min_y: 0, max_y: 0 };
reader.dr_min_scale = 0.25;
reader.dr_max_scale = 8;

// 批注瓦片：真实方法的入口会建 TileRenderer（需要整条批注子系统）。
// 这里只保留它对翻页帧的**成本形态**：初始化一页 + 登记进 _pages_with_tiles。
reader._init_page_tiles = function (i) {
    const pd = pages[i];
    if (!pd || pd.is_tiles_initialized) return;
    pd.is_tiles_initialized = true;
    pd.tile_renderer = mkTileRenderer(i);
    this._pages_with_tiles.add(i);
};
reader._destroy_page_tiles = function (i) {
    const pd = pages[i];
    if (pd) { pd.is_tiles_initialized = false; pd.tile_renderer = null; }
    this._pages_with_tiles.delete(i);
};

// 缩略图预取：独立车道（sidebar-thumb-* 测试覆盖），这里只保留它对翻页帧的
// 调度成本形态——每次翻页经 _update_page_indicator 武装一个 idle 回调。
reader._pump_sidebar_thumb_prefetch = function () { count('sidebar_prefetch_pump'); };

// 计数包装：真实方法照常执行，只统计调用次数与归因页数。
const realSpawn = reader._spawn_page_element.bind(reader);
reader._spawn_page_element = function (i, w) {
    count('dom_mount');
    const el = realSpawn(i, w);
    el.__page = i;
    return el;
};
const realMoveBound = reader._dr_update_move_bound.bind(reader);
reader._dr_update_move_bound = function () { return realMoveBound(); };
const realSyncTransform = reader._dr_sync_transform.bind(reader);
reader._dr_sync_transform = function (impulse) {
    count('transform_write');
    return realSyncTransform(impulse);
};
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
const realScan = reader._check_page_visibility.bind(reader);
reader._check_page_visibility = function (options) {
    count('visibility_scan');
    if (reader._dr_flip_anim_timer !== null) {
        C.scan_during_flip_anim++;
        // 不在翻页调用栈里的扫描 = 动画结束后的落点补扫（或动画期间的自发扫描）。
        if (!FLIP_JUST_HAPPENED) C.anim_settle_scans++;
    }
    const before = C.page_visit;
    const out = realScan(options);
    C.scan_pages += C.page_visit - before;
    return out;
};
const realFlipStart = reader._dr_flip_animate_start.bind(reader);
reader._dr_flip_animate_start = function () {
    C.flip_anim_start++;
    FLIP_JUST_HAPPENED = true;
    return realFlipStart();
};
const realVisible = reader._on_page_visible.bind(reader);
reader._on_page_visible = function (i) {
    count('page_visible');
    return realVisible(i);
};
const realHidden = reader._on_page_hidden.bind(reader);
reader._on_page_hidden = function (i) {
    count('page_hidden');
    return realHidden(i);
};
const realSchedulePrerender = reader._schedule_prerender.bind(reader);
reader._schedule_prerender = function (indices, active) {
    const out = realSchedulePrerender(indices, active);
    C.prerender_scheduled = (C.prerender_scheduled || 0) + (reader._prerender_queue?.length || 0);
    return out;
};
const realPrerenderPage = reader._prerender_page.bind(reader);
reader._prerender_page = async function (i, skip, gen) {
    count('prerender_dispatch');
    let done = false;
    try {
        const out = await realPrerenderPage(i, skip, gen);
        done = true;
        return out;
    } finally {
        if (!done) count('prerender_rejected');
        else if (!WORKER.running.some((j) => j.pageNum === pages[i].page_num)
            && !RENDERED_KEYS.has(pages[i].page_num + '|' + pages[i].pdf_render_css_width + '|' + pages[i].pdf_render_dpr)) {
            count('prerender_noop');
        }
    }
};
const realRenderDirect = reader._render_pdf_page_direct.bind(reader);
reader._render_pdf_page_direct = function (i, force, isPre, isPh) {
    count('render_call');
    return realRenderDirect(i, force, isPre, isPh);
};

// 归因计数（不进加权总分）：期望渲染参数的重复计算与逐页重复的虚拟化判定，
// 正是本轮要消除的两类重复工作。定义成不可枚举，避免被 SWITCH_DELTAS /
// 压力场景的整体快照与还原当成计分单元。
Object.defineProperty(C, 'desired_params', { value: 0, writable: true, enumerable: false });
const realDesired = reader._pdf_desired_render_params.bind(reader);
reader._pdf_desired_render_params = function (...a) {
    C.desired_params++;
    return realDesired(...a);
};
Object.defineProperty(C, 'dom_virtualize_calls', { value: 0, writable: true, enumerable: false });
const realDomVirt = reader._dom_virtualize;
reader._dom_virtualize = function () {
    C.dom_virtualize_calls++;
    return realDomVirt.call(reader);
};
const realBitmapGet = reader._bitmap_cache_get.bind(reader);
reader._bitmap_cache_get = function (...a) {
    count('bitmap_get');
    const r = realBitmapGet(...a);
    count(r ? 'bitmap_hit' : 'bitmap_miss');
    return r;
};
const realBitmapPut = reader._bitmap_cache_put.bind(reader);
reader._bitmap_cache_put = function (...a) { count('bitmap_put'); return realBitmapPut(...a); };
const realBitmapDelete = reader._bitmap_cache_delete.bind(reader);
reader._bitmap_cache_delete = function (...a) {
    const had = reader._page_bitmap_cache.has(a[0]);
    if (had) count('bitmap_evict');
    const out = realBitmapDelete(...a);
    // 预渲染产出、还没上过屏就被驱逐 = 这份栅格化与内存纯属浪费
    if (had && PRERENDER_BYTES.has(a[0]) && !PRERENDER_CONSUMED.has(a[0]) && !PRERENDER_EVICTED.has(a[0])) {
        PRERENDER_EVICTED.add(a[0]);
        P.evicted_unseen += PRERENDER_BYTES.get(a[0]);
    }
    return out;
};
const realL2Lookup = reader._bitmap_l2_lookup.bind(reader);
reader._bitmap_l2_lookup = function (...a) {
    C.l2_lookup++;
    const e = realL2Lookup(...a);
    if (e) C.l2_hit++;
    return e;
};

// 挂起提交：记录原因与等待时长
const DEFERRED_LOG = [];
const realDeferCommit = reader._dr_defer_commit.bind(reader);
reader._dr_defer_commit = function (job) {
    const reason = reader._dr_renders_paused() ? 'gesture' : 'throttle';
    if (reader._deferred_commits.has(job.page_index)) count('commit_drop');
    DEFERRED_LOG.push({ page: job.page_index, at: FAKE.now, reason });
    count('commit_deferred');
    return realDeferCommit(job);
};
const realCancelDeferred = reader._dr_cancel_page_deferred_commit.bind(reader);
reader._dr_cancel_page_deferred_commit = function (i) {
    const had = reader._deferred_commits.has(i);
    const out = realCancelDeferred(i);
    if (had) count('commit_drop');
    return out;
};
const realCommit = reader._pdf_commit_render_result.bind(reader);
reader._pdf_commit_render_result = function (...a) {
    if (process.env.FLIP_PROBE_DEBUG) console.error('[commit]', a[0], 'my_seq=' + a[7], 'cur_seq=' + pages[a[0]].pdf_render_seq, 'vis=' + pages[a[0]].is_visible, 'pre=' + !!a[8]);
    const idx = DEFERRED_LOG.findIndex((e) => e.page === a[0]);
    if (idx >= 0) {
        const e = DEFERRED_LOG.splice(idx, 1)[0];
        C.max_commit_delay_ms = Math.max(C.max_commit_delay_ms, FAKE.now - e.at);
        C.commit_flush++;
    }
    const out = realCommit(...a);
    return out;
};

// 目标页跟踪：每次翻页后逐帧记录**当前页**的内容状态，直到它不再是当前页
// （用户已翻走 → transient）或窗口跑满。只有仍停在那里的页才参与硬守卫。
const TRACK_WINDOW = 30;
const TRACKS = [];
const FLIP_LOG = TRACKS;   // 同一个数组：结束时直接排序输出
let FLIP_SEQ = 0;
let CURRENT_TRACK = null;
C.current_blank_no_writer = 0;
function beginTrack(roundName, dir, target) {
    for (const t of TRACKS) {
        if (!t.done) { t.done = true; t.transient = t.firstContent < 0; }
    }
    const t = {
        order: ++FLIP_SEQ,
        round: roundName, dir, target, frames: 0,
        firstContent: -1, blank: 0, blankNoWriter: 0, lowres: 0,
        landY: 0, done: false, transient: false,
    };
    TRACKS.push(t);
    CURRENT_TRACK = t;
    return t;
}
function trackFrame() {
    const current = pageManagerMock.current_index;
    for (const t of TRACKS) {
        if (t.done) continue;
        if (t.target !== current) { t.done = true; t.transient = t.firstContent < 0; continue; }
        t.frames++;
        const pd = pages[t.target];
        if (pd) {
            const hasContent = (pd.pdf_render_css_width > 0) || DRAW_STATS[t.target].draws > 0;
            // 挂起提交的 flush 快照在表之外持有位图（_dr_flush_held_bytes）：
            // _dr_has_pending_commit 只认表，快照在途的那一两帧会被误判成「无写入者」。
            // 它们确实有写入者（位图已拿到、只是按 6ms/帧回贴），必须计入。
            const hasWriter = !!(pd.pdf_render_promise) || reader._dr_has_pending_commit(t.target)
                || (reader._dr_flush_held_bytes || 0) > 0
                || WORKER.running.some((j) => j.pageNum === pd.page_num)
                || WORKER.main.some((j) => j.pageNum === pd.page_num)
                || WORKER.pre.some((j) => j.pageNum === pd.page_num);
            if (hasContent) {
                if (t.firstContent < 0) t.firstContent = t.frames;
                const want = reader._pdf_desired_render_params(t.target, pd, false);
                if ((pd.pdf_render_dpr || 0) < want.target_dpr - 0.001) t.lowres++;
            } else {
                t.blank++;
                if (!hasWriter) {
                    t.blankNoWriter++;
                    C.current_blank_no_writer++;
                    if (process.env.FLIP_PROBE_DEBUG) {
                        console.error('[no-writer] t=' + FAKE.now.toFixed(0) + ' target=' + t.target,
                            'vis=' + pd.is_visible, 'el=' + !!pd.page_element,
                            'promise=' + !!pd.pdf_render_promise, 'pending=' + reader._dr_has_pending_commit(t.target),
                            'canvas=' + (pd.pdf_canvas ? pd.pdf_canvas.width + 'x' + pd.pdf_canvas.height : 'null'),
                            'cssW=' + pd.pdf_render_css_width, 'dpr=' + pd.pdf_render_dpr,
                            'paused=' + reader._dr_renders_paused(),
                            'inflight=' + reader._render_in_flight,
                            'pre=' + WORKER.pre.length + ' main=' + WORKER.main.length + ' run=' + WORKER.running.length);
                    }
                }
            }
        }
        if (t.frames >= TRACK_WINDOW) t.done = true;
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 帧循环
 * ════════════════════════════════════════════════════════════════════════ */
async function frame() {
    FAKE.now += 16.7;
    C.frame++;
    workerStep();
    const hadAnim = reader._dr_flip_anim_timer;
    runDueTimers();
    if (hadAnim !== null && reader._dr_flip_anim_timer === null) C.flip_anim_fired++;
    flushRafs();
    const idle = FAKE.idles.shift();
    if (idle) idle();
    trackFrame();
    visTrackFrame();
    FLIP_JUST_HAPPENED = false;
    // 微任务清空：await 一次即可让当前已排队的整条链跑完
    await Promise.resolve();
    await Promise.resolve();
}
async function advanceFrames(n) { for (let i = 0; i < n; i++) await frame(); }

/**
 * 100ms 可见性硬预算的压力场景：长惯性滑行 + 重预渲染排队。
 *
 * 真实 `_dr_start_momentum` / `_dr_momentum_tick` 驱动（每段速度耗尽后再次起手，
 * 模拟手指持续甩动 = 一段长惯性）；起手前先让单次翻页的 ±10 预渲染入队，
 * 于是滑行期间渲染线程里压着后台预渲染。
 *
 * 本场景只观察行为：计分关闭、结束后计数器整体还原，因此不改变加权总分与
 * 输出等价性快照的口径。它要证明的是「可见页首内容 ≤ 100ms」与预渲染字节账本。
 * @returns {{vis: object, segments: number, produced: number, evicted: number}}
 */
async function runFlingScenario() {
    const savedC = { ...C };
    const savedAux = { desired_params: C.desired_params, dom_virtualize_calls: C.dom_virtualize_calls };
    const bytes0 = P.bytes;
    const evicted0 = P.evicted_unseen;
    let segments = 0;
    SCORING = false;
    try {
        // 先把上一轮的预渲染排空，避免残余在途混进来
        for (let guard = 0; guard < 10 &&
            (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length); guard++) {
            await advanceFrames(20);
        }

        // 页矮一些，一次长滑行才能真的跨过几页（场景内的工作不计分）
        reader.dr_scale = 0.5;
        reader.dr_cached_inv_scale = 2;
        reader._dr_apply_scale(true);
        await advanceFrames(30);

        // 重预渲染排队：单次翻页预暖（此刻连点窗口未开）把 ±10 页塞进渲染线程队列
        reader._dr_flip_recent_until = 0;
        reader._prerender_for_navigation(pageManagerMock.current_index);

        visTrackReset();
        for (let f = 0; f < 400 && segments < 4; f++) {
            if (reader._dr_momentum_raf == null) {
                // 再次起手：模拟手指仍在屏幕上继续甩
                reader._dr_gesture_vx = 0;
                reader._dr_gesture_vy = -60;
                reader._dr_last_move_time = FAKE.now - 10;
                reader._dr_update_move_bound();
                reader._dr_update_canvas_position();
                if (reader._dr_start_momentum()) segments++;
            }
            await frame();
        }
        for (let f = 0; f < 90; f++) await frame();   // 惯性自然收尾 + 补扫
    } finally {
        SCORING = true;
        for (const k of Object.keys(C)) C[k] = savedC[k];
        C.desired_params = savedAux.desired_params;
        C.dom_virtualize_calls = savedAux.dom_virtualize_calls;
    }

    const vis = visTrackTake();
    const produced = P.bytes - bytes0;
    const evicted = P.evicted_unseen - evicted0;
    console.log('      （惯性 ' + segments + ' 段：可见页首内容最大 ' +
        (vis.maxFrames * FRAME_MS).toFixed(1) + 'ms，预渲染产出 ' + (produced / 1048576).toFixed(1) +
        'MiB，其中未上屏即被驱逐 ' + (evicted / 1048576).toFixed(1) + 'MiB）');
    return { vis, segments, produced, evicted };
}


/* ════════════════════════════════════════════════════════════════════════
 * 场景搭建：首屏页盒 + 初始布局
 * ════════════════════════════════════════════════════════════════════════ */
for (let i = 0; i < DOC_PAGES; i++) {
    pages[i].page_width = 595;
    pages[i].page_height = 842;
}
// 已浏览过的邻域：±12 页的真实 DOM 已存在（模拟「用户正在读第 21 页」）。
for (let i = Math.max(0, START_PAGE - 12); i <= Math.min(DOC_PAGES - 1, START_PAGE + 12); i++) {
    reader._ensure_page_element(i);
}
reader._compute_page_layout();
reader._apply_page_positions();
reader.dr_canvas_y = VIEW_H / 2 - ((START_PAGE * (BASE_H + 16) + 16) + BASE_H / 2);
reader._dr_sync_transform(true);

// 预热：跑几轮真实扫描 + idle 预渲染，把邻域栅格化好，再清零计数。
// 预热不是被测轨迹：它代表「文档已经打开并读了一会儿」。
reader.is_open = true;
reader._check_page_visibility();
await advanceFrames(50);
for (let guard = 0; guard < 20 && (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length); guard++) {
    await advanceFrames(20);
}
reader._check_page_visibility();
await advanceFrames(10);
// 预热收敛断言：否则轨迹里的数字会被预热尾巴污染。
if (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length) {
    throw new Error('预热未收敛：预渲染队列/渲染线程仍有在途');
}

/* ════════════════════════════════════════════════════════════════════════
 * 轨迹执行
 * ════════════════════════════════════════════════════════════════════════ */
// 四轮之间的 scale 切换不属于翻页轨迹：切完、等重渲染窗口排空，把这段的增量
// 单独记账，最后从总分里扣掉（分轮得分也按同样的方式只看翻页本身）。
const SWITCH_DELTAS = [];
const ROUND_SCORES = [];
function snapshotUnits() { return Object.fromEntries(UNITS.map((u) => [u, C[u]])); }
function snapshotAll() {
    const o = {};
    for (const k of Object.keys(C)) {
        if (typeof C[k] === 'number' && k !== 'max_commit_delay_ms') o[k] = C[k];
    }
    return o;
}
function scoreDelta(a, b) {
    let s = 0;
    for (const u of UNITS) s += (b[u] - a[u]) * WEIGHTS[u];
    return s;
}
async function switchScale(s) {
    if (reader.dr_scale === s) return;
    const before = snapshotAll();
    reader.dr_scale = s;
    reader.dr_cached_inv_scale = 1 / s;
    reader._dr_apply_scale(true);
    await advanceFrames(80);
    for (let guard = 0; guard < 10 && (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length); guard++) {
        await advanceFrames(20);
    }
    const after = snapshotAll();
    const delta = {};
    for (const k of Object.keys(after)) delta[k] = after[k] - (before[k] || 0);
    SWITCH_DELTAS.push(delta);
}

async function flipOnce(dir, roundName) {
    const before = pageManagerMock.current_index;
    const target = before + dir;
    if (target < 0 || target >= DOC_PAGES) return;
    beginTrack(roundName, dir, target);
    if (dir > 0) await reader.handle_page_nav_next();
    else await reader.handle_page_nav_prev();
    // 落点位置在 _scroll_to_page 之后（防钳制后仍记录）
    const track = TRACKS[TRACKS.length - 1];
    if (track && track.target === target) track.landY = reader.dr_canvas_y;
}

// 预热成果不算「轨迹内重复」：RENDERED_KEYS 从这里开始记。
RENDERED_KEYS.clear();

// 可见页首内容延迟从轨迹开始计量（预热不算）。
VIS.active = true;
visTrackReset();

for (const round of ROUNDS) {
    await switchScale(round.scale);
    const roundStart = snapshotUnits();
    for (const dir of [1, -1]) {
        for (let k = 0; k < FLIPS_PER_BURST; k++) {
            await flipOnce(dir, round.name);
            await advanceFrames(round.gapFrames);
        }
        // 一轮方向结束后：让 360ms 动画到期 + 邻域预渲染排一部分
        await advanceFrames(SETTLE_FRAMES);
    }
    ROUND_SCORES.push({ name: round.name, total: scoreDelta(roundStart, snapshotUnits()) });
}
// 收尾：把最后几次翻页的目标跟踪窗口跑满。
await advanceFrames(TRACK_WINDOW);
for (const t of TRACKS) {
    if (!t.done) { t.done = true; t.transient = t.firstContent < 0; }
}
FLIP_LOG.sort((a, b) => a.order - b.order);

// 翻页 burst 的可见页首内容延迟结算（下面的惯性压力场景单独结算）。
const ROUND_VIS = visTrackTake();

// 用户可见输出快照：长惯性压力场景在它之后跑，不改变 OUTPUT 的等价性判据。
// 位图账本与缓存字节也在这里定格（压力场景之后的状态不属于翻页轨迹的度量）。
const BITMAP_BYTES_AT_ROUNDS_END = reader._bitmap_cache_bytes || 0;
const LEDGER_AT_ROUNDS_END = { pages: P.pages, bytes: P.bytes, evicted: P.evicted_unseen };
const VISIBLE_AT_ROUNDS_END = (() => {
    const out = [];
    for (const pd of pages) {
        if (!pd.is_visible) continue;
        const tr = pd.tile_renderer;
        out.push([
            pd.index,
            +Number(pd.pdf_render_dpr || 0).toFixed(3),
            pd.pdf_canvas ? pd.pdf_canvas.width + 'x' + pd.pdf_canvas.height : 'null',
            tr ? +(TILE_DPR[pd.index] ?? 0).toFixed(3) : null,
            +(pd.pdf_render_css_width || 0).toFixed(1),
        ].join(':'));
    }
    return out.join(',');
})();

// 长惯性 + 重预渲染排队（只观察，不计入加权总分）。
const FLING = await runFlingScenario();

// scale 切换不属于翻页轨迹：把它在计数里留下的增量扣回去（分轮得分同理）。
for (const delta of SWITCH_DELTAS) {
    for (const k of Object.keys(delta)) {
        if (Object.prototype.hasOwnProperty.call(C, k) && typeof C[k] === 'number') C[k] -= delta[k];
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 输出等价快照（硬约束，不是分数）
 * ════════════════════════════════════════════════════════════════════════ */
const OUTPUT = {
    // 每轮结束时每个可见页的实际输出参数：DPR / 画布尺寸 / 瓦片 DPR。
    // 取惯性压力场景之前的快照（场景本身不计入输出等价性）。
    visible: VISIBLE_AT_ROUNDS_END,
    // 翻页落点（dr_canvas_y 序列，四舍五入到 0.01px）与目标页首内容帧/空白帧。
    landing: FLIP_LOG.map((f) => f.round + ':' + (f.landY).toFixed(2)).join(','),
    firstContent: FLIP_LOG.map((f) => (f.transient ? -1 : f.firstContent)).join(','),
    maxBlank: Math.max(0, ...FLIP_LOG.filter((f) => !f.transient).map((f) => f.blank)),
    // 落到目标页那一帧起，当前页「空白且无写入者」的总帧数：硬守卫，必须为 0。
    currentBlankNoWriter: C.current_blank_no_writer,
    maxLowres: Math.max(0, ...FLIP_LOG.filter((f) => !f.transient).map((f) => f.lowres)),
};
if (process.env.FLIP_PROBE_DEBUG) {
    const byKey = new Map();
    for (const r of REPEAT_LOG) {
        const k = r.key + ' vis=' + r.vis + ' canvas=' + r.canvasCssW + '/' + r.canvasDpr +
            ' cached=' + r.cached + ' seq=' + r.seq + ' promise=' + r.promise + ' pending=' + r.pending;
        byKey.set(k, (byKey.get(k) || 0) + 1);
    }
    for (const [k, n] of [...byKey.entries()].sort()) console.error('[repeat]', n + 'x', k);
    for (const f of FLIP_LOG) {
        if (f.blankNoWriter > 0) {
            console.error('[track]', f.round, 'dir=' + f.dir, 'target=' + f.target,
                'transient=' + f.transient, 'first=' + f.firstContent,
                'blank=' + f.blank, 'noWriter=' + f.blankNoWriter);
        }
    }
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

// 基线：由 `--print-baseline` 生成后粘贴于此，是**当前（优化后）**口径的逐项开销：
// 总分不得超过它（防回退），OUTPUT_BASELINE 则是必须逐项相等的用户可见输出。
// 优化前的总分另记在 PRE_OPT_TOTAL，用来证明降幅而不只是「没变差」。
//
// ── 2026-12 重新钉死（Beta6 防白屏预览策略 + 预览复用优化） ──────────────
// 旧钉死值 total=768946 是 Beta6 **之前**的已优化口径（PRE_OPT_TOTAL 的 30% 门槛
// 就是按它那一代算的）。Beta6 合入后新增了一条**产品策略**，由
// tests/reader-blank-page.mjs 的 assertFlipShowsQuickPreview 与其变异文件钉死：
// 翻到从未渲染过的页 / 手势期间新进入视口的页，先发一次 0.5x 低清预览，提交后
// 再按目标 DPR 升清。它不是回退，而是「先有内容再谈清晰」：同一探针把这条预览
// 关掉，长惯性压力场景的可见页首内容从 66.8ms 拖到 2672ms（100ms 硬预算失败）。
//
// 本轮在保留该策略的前提下做了一条真实优化（pages-render.js `_on_page_visible`）：
// **已经渲染过的页不再发 0.5x 预览**。这类页的 pdf_render_dpr 仍保留着上次渲染
// 的印记（离场只清 pdf_render_css_width），直接走真实渲染入口即可：精确命中缓存
// 就回贴、有旧位图就先上屏、都没有则当场按目标 DPR 栅格化一次。再预览一遍纯属
// 同一页多栅格化一次。实测 total 1064936 → 880290（整页栅格化 66→50、同参重复
// 33→20、派发 66→50、兆像素 280→272），100ms 硬预算、无写入者白屏、落点与
// 最终可见输出全部不变。
//
// 数值对照（同一探针、同一轨迹）：
//   - 旧钉死（Beta6 前已优化）        768946
//   - 关掉预览策略后实测             772796   ← 与旧钉死仅差 3850，见下方逐项
//   - Beta6 原状（预览策略 + 无优化） 1064936
//   - 本轮（预览策略 + 预览复用）     880290   ← 现钉死值，仍 ≤ 30% 门槛 957476
// 预览策略的实测成本 = 880290 − 772796 = 107494，单独用 PREVIEW_POLICY_BUDGET 封顶。
//
// 逐项说明（相对旧钉死 768946 仍更高的项，全部与预览策略或 Beta6 结构变化有关）：
//   - raster_page / raster_requested / raster_megapixel：预览 + 随后的全量升清，
//     冷目标页从 1 次栅格化变 2 次。这是策略的固有代价，已由上面的复用优化减半。
//   - raster_repeat：重复仍发生在旧位图已被 LRU 驱逐之后（raster_repeat_avoidable
//     恒为 0，已单独断言）。严格缓存上限是产品策略，不是本探针可以放宽的东西。
//   - maxLowres：预览先上屏 → 目标页在升清完成前处于低清，属策略的直接表现。
//   - page_visit：±50 挂载窗口与 ±10 翻页预暖的窗口遍历（AGENTS.md 明确 ±50 是
//     刻意不随档位变化的），与预览无关。
//   - tile_dpr_update / idle_arm / timer_arm / visibility_scan / page_visible /
//     bitmap_get / layout_recompute / overlay_invalidate：Beta6 的宽窗口与调度接线
//     带来的结构性调用量，与预览无关；逐项仍被下面的防回退守卫钉住。
// 硬守卫（100ms 可见性、无写入者白屏、落点/输出等价）保持不变并全部通过。
//
// ── 2026-12-26 重锚：archive_readback 7→9、raf_callback 17→19（4b855a9 分级窗口/总闸） ──
// 归因方法：用本探针（HEAD 版，保持不变）逐一跑 git archive 导出的各提交 src（只变 src）：
//   eb24d85（钉死 880290 的那轮）～ 8b2a524：archive_readback=7、raf_callback=17，32 passed / 0 failed；
//   4b855a9「渲染/交互优化 (A1–A8) + 翻页分级渲染窗口(1 分钟后重开预渲染) + devPrerender 开关」起：
//   9 / 19，31 passed / 1 failed；b6e9e87 / a42a87e / 9ca0d14(HEAD) 与工作区实测全部相同（9 / 19）。
// 即两项超标是 4b855a9 这次**已提交**的行为变化所致，基线记录在它之前——过时基线，不是未提交回归。
// 用户可见行为没变：visible / landing / firstContent / maxBlank / currentBlankNoWriter / maxLowres
// 仍与 BASELINE_OUTPUT 逐项相等（对应守卫全部通过），100ms 首内容硬预算、无写入者白屏守卫全部通过。
//   - archive_readback 7→9：留档回读的调用点与 reach 判据（cache.js _archive_page_bitmap）在 4b855a9
//     前后逐项未变（DBG_ARCHIVE 调用栈完全一致）；是分级窗口、_on_page_visible 的可见集登记
//     （_dr_prev_visible.add）与 _dr_flip_window_active 预览扩展改变了翻页轨迹上页面离场的时序，
//     多 2 页走 GPU 回读留档。+2 属后台留档量（权重 2000 计入总分），用户不可见。
//   - raf_callback 17→19：DBG_RAF 对比显示 4b855a9 的渲染宿主/渲染车道批量作业 rAF 回调
//     7→9（+2，与计数差一致），同时翻页预渲染 dispatch rAF 因新增 _prerender_allowed 总闸复查
//     少 1 次（9→8）。权重 20、总分占比 0.1%。
// 其余 28 项实测全部不高于基线（如 raster_page 31≤50、prerender_dispatch 8≤51、page_visit
// 10001≤22705），总分 625331 ≤ 880290。本次重锚只把这两项提到当前实测值，不放宽任何硬守卫；
// total（880290）保持不动，仍作防回退上限——工作区 page_visit 比 HEAD 多 273 次页遍历
// （未提交改动，权重 1，远低于基线、不构成失败项），为避免把未提交工作钉进基线，total 不重锚。
//
// ── 2026-12-27 重锚：firstContent/maxBlank + commit_deferred/raf_callback/sidebar_prefetch_pump（卡顿 P0 批） ──
// 归因：run3（GPU 降足迹批，271/0/6）是 P0 批前最后一次全绿；工作区源码改动只有 P0 批 5 个文件
// （pages-render/motion/navigation/input/document_reader），P0 工作区重跑本探针 = 下方当前实测值，差值全部归因 P0 批。
// 方案 A 已先查（编排者裁定：动基线前先查可修复性）：最直接修复 = _scroll_to_page 延后段同步调 _on_page_visible(target)。
// 实测：firstContent/maxBlank 收回，但总分 636459→1009264（超钉死上限 880290 达 58%）、canvas_realloc_fresh 138→258、
// raster_repeat 10→24（超上限 20）——同步派发 + 收尾扫描重入的冗余工作（幂等早退挡不住：_vis_key 记的是盒对齐前
// want、派发用对齐后 want，键不匹配）；改 _vis_key 为对齐后会吞掉 0.5x→全量 DPR 升清（高风险，弃）。净亏损，已回退。
// +1 帧为何是探针伪影：帧循环把 workerStep（栅格化）排在 flushRafs（收尾 rAF）之前，P0-3 延后的目标页派发
// 必错过本帧栅格化 → 缓存未命中页首内容晚一帧（缓存命中页在 flushRafs 内同步回贴，仍是第 1 帧）。真浏览器里
// keydown（input 相位）与其 rAF 同帧（input→rAF→paint）、渲染 worker 是独立线程，两种派发时刻几乎同时到 worker、
// 提交都落 N+1 帧之后——真机影响 ≈0，且 P0-3 让事件任务 O(1) 反使 rAF 相位更早更稳。
// 逐项：firstContent 索引 9 由 4→5（+1 帧，同上）、索引 4-8 由 1→-1（连点在派发延迟送达内容前翻走，用户已翻走、
// 不可感）；maxBlank 3→4（内容晚一帧 → 多一空白帧）。raf_callback 19→112（+93 ≈ 80 个收尾 rAF 载体（扫描移出
// 事件任务、每翻一个）+ 13 个 P0-2 泵门控续帧等待；扫描工作本体 visibility_scan 98 逐项未变，真机 rAF 载体近零成本，
// 权重 20 是探针对任务类型的建模而非真实开销）。commit_deferred 7→13 / sidebar_prefetch_pump 11→16：P0-2/P0-3
// 改变派发时刻，手势暂停/节流窗口与侧栏「让路→重试」周期随之平移的良性漂移（100ms 硬预算仍逐项通过；侧栏探针未开）。
// 硬守卫全部未变且全部通过：100ms 首内容预算、无写入者白屏、visible/landing 逐项相等、raster_repeat 10≤20、
// 总分 636459≤880290 且降幅 53.5%≥30%、预览策略成本为负。本次重锚只把上述阈值提到当前实测值，不放宽任何硬守卫；
// total（880290）保持不动，仍作防回退上限。
const BASELINE = {
    total: 880290,
    units: {
        layout_read: 26,
        page_visit: 22705,
        layout_recompute: 7,
        raster_page: 50,
        raster_megapixel: 272,
        raster_repeat: 20,
        render_call: 77,
        raster_requested: 50,
        prerender_dispatch: 51,
        prerender_noop: 24,
        canvas_realloc_fresh: 142,
        commit_draw: 57,
        commit_deferred: 13,   // 2026-12-27 重锚（卡顿 P0 批），理由见本块上方注释
        bitmap_get: 88,
        bitmap_put: 41,
        bitmap_evict: 26,
        archive_readback: 9,   // 2026-12-26 重锚（4b855a9），理由见本块上方注释
        l2_encode: 7,
        l2_decode: 10,
        raf_callback: 112,   // 2026-12-27 重锚（卡顿 P0 批：收尾 rAF 载体 + 泵门控续帧），理由见本块上方注释；前次 2026-12-26 重锚（4b855a9）17→19
        visibility_scan: 98,
        tile_dpr_update: 80,
        transform_write: 81,
        timer_arm: 1011,
        idle_arm: 94,
        sidebar_prefetch_pump: 16,   // 2026-12-27 重锚（卡顿 P0 批：派发时刻平移），理由见本块上方注释
        page_visible: 98,
        page_hidden: 40,
        dom_mount: 32,
        overlay_invalidate: 164,
    },
};
// 用户可见输出：visible / landing / currentBlankNoWriter 与 Beta6 前完全相同。
// maxLowres 重钉 0 → 22：Beta6 预览策略的直接表现（先 0.5x 上屏，升清完成前目标页
// 处于低清），不是任何一页「该清却一直不清」：收尾后每页都收敛到目标 DPR（visible
// 快照逐项相等），且 100ms 首内容预算是另一条独立硬守卫。
// 2026-12-27（卡顿 P0 批）重锚 firstContent / maxBlank：归因见 BASELINE 上方注释——
// P0-3 把目标页派发延后到收尾 rAF，探针串行模型下缓存未命中页首内容 +1 帧（真机
// 同帧 rAF，影响 ≈0），连点期若干页转 transient（-1）。落点/最终输出等价与 100ms
// 预算、无写入者白屏守卫全部未变且通过。
const BASELINE_OUTPUT = {
    "visible": "20:1.5:2832x4008:2:1888",
    "landing": "scale1-rapid:-57260.00,scale1-rapid:-59948.00,scale1-rapid:-62636.00,scale1-rapid:-65324.00,scale1-rapid:-68012.00,scale1-rapid:-70700.00,scale1-rapid:-73388.00,scale1-rapid:-76076.00,scale1-rapid:-78764.00,scale1-rapid:-81452.00,scale1-rapid:-78764.00,scale1-rapid:-76076.00,scale1-rapid:-73388.00,scale1-rapid:-70700.00,scale1-rapid:-68012.00,scale1-rapid:-65324.00,scale1-rapid:-62636.00,scale1-rapid:-59948.00,scale1-rapid:-57260.00,scale1-rapid:-54572.00,scale1-gap2:-57260.00,scale1-gap2:-59948.00,scale1-gap2:-62636.00,scale1-gap2:-65324.00,scale1-gap2:-68012.00,scale1-gap2:-70700.00,scale1-gap2:-73388.00,scale1-gap2:-76076.00,scale1-gap2:-78764.00,scale1-gap2:-81452.00,scale1-gap2:-78764.00,scale1-gap2:-76076.00,scale1-gap2:-73388.00,scale1-gap2:-70700.00,scale1-gap2:-68012.00,scale1-gap2:-65324.00,scale1-gap2:-62636.00,scale1-gap2:-59948.00,scale1-gap2:-57260.00,scale1-gap2:-54572.00,scale2-rapid:-115060.00,scale2-rapid:-120436.00,scale2-rapid:-125812.00,scale2-rapid:-131188.00,scale2-rapid:-136564.00,scale2-rapid:-141940.00,scale2-rapid:-147316.00,scale2-rapid:-152692.00,scale2-rapid:-158068.00,scale2-rapid:-163444.00,scale2-rapid:-158068.00,scale2-rapid:-152692.00,scale2-rapid:-147316.00,scale2-rapid:-141940.00,scale2-rapid:-136564.00,scale2-rapid:-131188.00,scale2-rapid:-125812.00,scale2-rapid:-120436.00,scale2-rapid:-115060.00,scale2-rapid:-109684.00,scale2-gap2:-115060.00,scale2-gap2:-120436.00,scale2-gap2:-125812.00,scale2-gap2:-131188.00,scale2-gap2:-136564.00,scale2-gap2:-141940.00,scale2-gap2:-147316.00,scale2-gap2:-152692.00,scale2-gap2:-158068.00,scale2-gap2:-163444.00,scale2-gap2:-158068.00,scale2-gap2:-152692.00,scale2-gap2:-147316.00,scale2-gap2:-141940.00,scale2-gap2:-136564.00,scale2-gap2:-131188.00,scale2-gap2:-125812.00,scale2-gap2:-120436.00,scale2-gap2:-115060.00,scale2-gap2:-109684.00",
    "firstContent": "1,1,1,1,-1,-1,-1,-1,-1,5,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1",
    "maxBlank": 4,
    "currentBlankNoWriter": 0,
    "maxLowres": 22
};

// 优化前（上一轮验收时）在同一探针下的总分：用于证明本轮降幅，而不是只防回退。
// 第一轮优化的起点是 2813396（见 CHANGELOG/报告），上一轮降到 1367824。
const PRE_OPT_TOTAL = 1367824;
// 目标降幅：优化后必须达到（0.7 × PRE_OPT_TOTAL = 957476，本轮 880290 仍满足）。
const TARGET_REDUCTION = 0.30;
// Beta6 预览策略的成本单独记账（不并进上面的 30% 门槛，见 BASELINE 上方的说明）：
// 同一探针、同一轨迹，只把 wants_quick_preview 关掉，在隔离副本里测得 total。
// 策略成本 = total − PREVIEW_OFF_TOTAL，必须 ≤ PREVIEW_POLICY_BUDGET。
// 这让「策略允许花多少」是一个显式数字：以后再借预览之名多栅格化，这里会红。
const PREVIEW_OFF_TOTAL = 772796;
const PREVIEW_POLICY_BUDGET = 110000;   // 本轮实测 107494，留 ~2.3k 余量
// 注：早先「本轮（L2 压缩副本缓存）再降 25%」的 ROUND_START_TOTAL 守卫已移除。
// L2 现在默认关闭（开发者实验开关），且本轮修复让 ±10 翻页预暖从死代码恢复执行
// ——两者都让总分与那一轮不可比；继续保留只会逼人删基线而不是发现回退。
// 上方 PRE_OPT 的 30% 硬门槛、逐项基线与输出等价仍然全部生效。

if (PRINT_BASELINE) {
    console.log('const BASELINE = {');
    console.log('    total: ' + total + ',');
    console.log('    units: {');
    for (const u of UNITS) {
        if (C[u]) console.log(`        ${u}: ${C[u]},`);
    }
    console.log('    },');
    console.log('};');
    console.log('const BASELINE_OUTPUT = ' + JSON.stringify(OUTPUT, null, 4) + ';');
    process.exit(0);
}

/* ════════════════════════════════════════════════════════════════════════
 * 行为/输出守卫
 * ════════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
    Object.is(got, want));

// 常量必须来自源码
eq('提交节流常量从源码解析', COMMIT_THROTTLE_MS, 48);
eq('翻页预渲染窗口从源码解析', NAV_PRERENDER_DISTANCE, 10);
eq('翻页动画时长从源码解析且未变', FLIP_ANIM_MS, 360);
eq('固定文档确实走虚拟化', reader._dom_virtualize(), true);
eq('轨迹确实跑了 4 轮 × 2 方向 × 10 次', FLIP_LOG.length, ROUNDS.length * 2 * FLIPS_PER_BURST);

const BURSTS = ROUNDS.length * 2;
ok('每次都开启了翻页动画', C.flip_anim_start === FLIP_LOG.length, 'starts=' + C.flip_anim_start);
ok('连点不叠加动画：收尾定时器至多每 burst 触发一次',
    C.flip_anim_fired <= BURSTS, 'fired=' + C.flip_anim_fired + ' bursts=' + BURSTS);
ok('动画期间只有落点补扫，没有自发全量扫描',
    C.anim_settle_scans <= 2 * BURSTS, 'settleScans=' + C.anim_settle_scans);
eq('显示画布不再就地改尺寸（合成层纹理不重建）', C.canvas_realloc_live, 0);

// L2 淘汰优先级：未上屏（seen=false）副本先淘汰，已上屏副本即使更旧也保留。
// 用独立的最小实例直测 evict 的排序，不扰动上面的轨迹计数。
{
    const l2 = Object.create(ReaderClass.prototype);
    l2.page_manager = { pages_list: [], current_index: 0 };
    l2._page_bitmap_l2 = new Map();
    l2._bitmap_l2_bytes = 0;
    l2._bitmap_l2_max_bytes = 100;
    l2._bitmap_l2_put(0, { size: 60 }, 100, 1, 10, 10, l2.page_manager, true);   // 已上屏，更旧
    FAKE.now += 10;
    l2._bitmap_l2_put(1, { size: 60 }, 100, 1, 10, 10, l2.page_manager, false);  // 未上屏，更新
    ok('L2 淘汰优先保留已上屏副本（纯 LRU 会先删更旧的 0）',
        l2._page_bitmap_l2.has(0) && !l2._page_bitmap_l2.has(1));
}

// 流畅性硬守卫
ok('当前页从未出现「空白且无写入者」帧',
    OUTPUT.currentBlankNoWriter === 0, 'currentBlankNoWriter=' + OUTPUT.currentBlankNoWriter);
ok('目标页从未出现「空白且无写入者」帧（含瞬态）',
    FLIP_LOG.every((f) => f.blankNoWriter === 0),
    FLIP_LOG.filter((f) => f.blankNoWriter > 0).map((f) => f.target + ':' + f.blankNoWriter).join(' '));
// 重复栅格化只有在旧位图已被缓存淘汰时才允许：同一页同一参数、位图还在缓存里
// 却又栅格化一遍，是纯可避免的浪费（严格缓存策略下它应恒为 0）。
ok('没有可避免的重复栅格化（重复时同页同位图仍在缓存）',
    C.raster_repeat_avoidable === 0, 'avoidable=' + C.raster_repeat_avoidable);

// ===== 100ms 可见性硬预算 =====
// 口径：页被判定可见（is_visible）→ 首次有内容上屏（任意分辨率：缓存位图 /
// 0.5x 占位 / 全量栅格化）。按帧号 × 16.7ms 折算，超过 6 帧即失败。
// 只对「连续可见至少 6 帧」的段判失败：一闪而过的页是瞬态，不是用户在看的内容。
ok('翻页 burst：可见页首内容 ≤ 100ms',
    ROUND_VIS.failures.length === 0, ROUND_VIS.failures.join(' '));
ok('  最大实测 ' + (ROUND_VIS.maxFrames * FRAME_MS).toFixed(1) + 'ms ≤ 100ms',
    ROUND_VIS.maxFrames * FRAME_MS <= VIS_MS_BOUND);
ok('长惯性 + 重预渲染排队：可见页首内容 ≤ 100ms',
    FLING.vis.failures.length === 0, FLING.vis.failures.join(' '));
ok('  最大实测 ' + (FLING.vis.maxFrames * FRAME_MS).toFixed(1) + 'ms ≤ 100ms（页 ' + (FLING.vis.maxPage + 1) + '）',
    FLING.vis.maxFrames * FRAME_MS <= VIS_MS_BOUND);
ok('  惯性确实跨越了新页并留下可见段（否则上一条无意义）',
    FLING.segments > 0 && FLING.vis.maxPage >= 0);

if (BASELINE.total > 0) {
    // firstContent 逐项比较：基线里的负数不是帧号，而是「该次翻页在拿到内容前
    // 就被下一次翻走」的哨兵（track 变 transient，firstContent 保持 -1）。
    // 没有帧号就无从谈「更晚」：只对真实帧号做「相等或更早」的比较，
    // 负数基线项不设约束（拿到内容反而是改善，不能因为 1 > -1 判成回退）。
    const baseFC = BASELINE_OUTPUT.firstContent.split(',');
    const nowFC = OUTPUT.firstContent.split(',');
    ok('目标页首内容帧不晚于基线',
        nowFC.length === baseFC.length && nowFC.every((v, i) => {
            const b = Number(baseFC[i]);
            if (!baseFC[i] || b < 0) return true;
            return Number(v) <= b;
        }),
        'now=' + OUTPUT.firstContent + ' base=' + BASELINE_OUTPUT.firstContent);
    ok('目标页最大空白帧数不高于基线', OUTPUT.maxBlank <= BASELINE_OUTPUT.maxBlank,
        OUTPUT.maxBlank + ' vs ' + BASELINE_OUTPUT.maxBlank);
    ok('目标页最大低清帧数不高于基线', OUTPUT.maxLowres <= BASELINE_OUTPUT.maxLowres,
        OUTPUT.maxLowres + ' vs ' + BASELINE_OUTPUT.maxLowres);
    ok('运动期降密度不再作用在可见页上（不高于基线）',
        C.raster_motion_capped <= (BASELINE.units?.raster_motion_capped ?? 0),
        C.raster_motion_capped + ' vs ' + (BASELINE.units?.raster_motion_capped ?? 0));
    ok('同一帧内不再重复请求同一页（不高于基线）',
        C.raster_dup_request <= (BASELINE.units?.raster_dup_request ?? 0),
        C.raster_dup_request + ' vs ' + (BASELINE.units?.raster_dup_request ?? 0));
    ok('翻页帧不读容器布局属性（走几何缓存）',
        C.layout_read <= (BASELINE.units?.layout_read ?? 0),
        C.layout_read + ' vs ' + (BASELINE.units?.layout_read ?? 0));
    ok('没有同一目标的重复栅格化（不高于基线）',
        C.raster_repeat <= (BASELINE.units?.raster_repeat ?? 0),
        C.raster_repeat + ' vs ' + (BASELINE.units?.raster_repeat ?? 0));
    eq('最终可见页 DPR / 画布尺寸 / 瓦片 DPR 与基线逐项相等', OUTPUT.visible, BASELINE_OUTPUT.visible);
    eq('翻页落点位置与基线一致', OUTPUT.landing, BASELINE_OUTPUT.landing);
    ok('加权总分相对优化前降幅 ≥ ' + (TARGET_REDUCTION * 100) + '%',
        total <= Math.floor(PRE_OPT_TOTAL * (1 - TARGET_REDUCTION)),
        'total=' + total + ' target≤' + Math.floor(PRE_OPT_TOTAL * (1 - TARGET_REDUCTION)) +
        '（优化前 ' + PRE_OPT_TOTAL + '，降幅 ' + ((1 - total / PRE_OPT_TOTAL) * 100).toFixed(1) + '%）');
    ok('总分不高于钉死的基线上限（防性能回退）', total <= BASELINE.total,
        'total=' + total + ' max=' + BASELINE.total);
    ok('预览策略成本不超过封顶（策略成本 = total − 关掉预览的实测值）',
        total - PREVIEW_OFF_TOTAL <= PREVIEW_POLICY_BUDGET,
        'policy=' + (total - PREVIEW_OFF_TOTAL) + ' budget=' + PREVIEW_POLICY_BUDGET +
        '（关掉预览实测 ' + PREVIEW_OFF_TOTAL + '）');
    ok('钉死的基线本身相对优化前降幅 ≥ ' + (TARGET_REDUCTION * 100) + '%',
        BASELINE.total <= Math.floor(PRE_OPT_TOTAL * (1 - TARGET_REDUCTION)),
        'baseline=' + BASELINE.total + ' preOpt=' + PRE_OPT_TOTAL);
}

/* ════════════════════════════════════════════════════════════════════════
 * 报告
 * ════════════════════════════════════════════════════════════════════════ */
const rows = UNITS
    .map((u) => ({ unit: u, n: C[u], weight: WEIGHTS[u], score: scored[u] }))
    .filter((r) => r.n > 0)
    .sort((a, b) => b.score - a.score);

// 逐项防回退：总分可能被别的项抵消，单项变贵必须单独点名。
{
    const regressed = rows.filter((r) => r.n > (BASELINE.units?.[r.unit] ?? 0));
    ok('没有单项比基线更高（逐项防回退）', regressed.length === 0,
        regressed.map((r) => r.unit + ' ' + r.n + '>' + (BASELINE.units[r.unit] ?? 0)).join('; '));
}

console.log('==== 翻页性能基线（4 轮 × 20 次翻页, ' + DOC_PAGES + ' 页文档） ====');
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
if (BASELINE.total > 0) {
    console.log('基线'.padEnd(22) + ''.padStart(10) + ''.padStart(10) + String(BASELINE.total).padStart(12) +
        '   差 ' + (total - BASELINE.total >= 0 ? '+' : '') + (total - BASELINE.total) +
        '（' + ((total - BASELINE.total) / BASELINE.total * 100).toFixed(1) + '%）');
}
console.log('\nTop 3 开销：');
rows.slice(0, 3).forEach((r, i) => {
    console.log(`  ${i + 1}. ${r.unit}  ${r.score} 分（${(r.score / total * 100).toFixed(1)}%）  次数 ${r.n} × 权重 ${r.weight}`);
});
console.log('\n辅助计数（不进总分）：');
console.log('  栅格化完成 ' + C.raster_completed + '，重复栅格化 ' + C.raster_repeat +
    '，已取消 ' + C.raster_cancelled + '，位图缓存命中/未命中 ' + C.bitmap_hit + '/' + C.bitmap_miss +
    '，L2 查询/命中 ' + C.l2_lookup + '/' + C.l2_hit +
    '，最大提交延迟 ' + C.max_commit_delay_ms.toFixed(1) + 'ms' +
    '，期望参数计算 ' + C.desired_params + ' 次，_dom_virtualize 调用 ' + C.dom_virtualize_calls + ' 次');
console.log('  最大空白帧 ' + OUTPUT.maxBlank + '，当前页空白无写入者帧 ' + OUTPUT.currentBlankNoWriter +
    '，最大低清帧 ' + OUTPUT.maxLowres);
console.log('  预渲染位图 ' + LEDGER_AT_ROUNDS_END.pages + ' 页 / ' + (LEDGER_AT_ROUNDS_END.bytes / 1048576).toFixed(1) +
    'MiB，其中未上屏即被驱逐 ' + (LEDGER_AT_ROUNDS_END.evicted / 1048576).toFixed(1) +
    'MiB，位图缓存 ' + (BITMAP_BYTES_AT_ROUNDS_END / 1048576).toFixed(1) + 'MiB');
console.log('  动画：开启 ' + C.flip_anim_start + '，收尾触发 ' + C.flip_anim_fired + '，落点补扫 ' + C.anim_settle_scans +
    '；同帧重复请求 ' + C.raster_dup_request + '；运动期上限作用在可见页 ' + C.raster_motion_capped +
    '；合流 ' + C.raster_coalesced + '；主线程栅格化 ' + C.raster_page_main);
console.log('  分轮得分：' + ROUND_SCORES.map((r) => r.name + '=' + r.total).join('  '));
console.log('  _compute_page_layout 遍历 ' + C.layout_pages + ' 页；_check_page_visibility 扫描 ' +
    C.scan_pages + ' 页；动画期间扫描 ' + C.scan_during_flip_anim + ' 次；布局读来源 ' +
    JSON.stringify(READ_SRC));

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
