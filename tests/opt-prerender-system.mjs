/**
 * opt-prerender-system.mjs —— 预渲染家族（idle 队列 / 紧急泵 / 翻页预暖 / 预取车道 /
 * 挂载门控）的 A/B 合理性探针
 *
 * 目的：对每个机制，在同一次运行里把「开」与「关」两种实现都跑一遍，量出各自的
 * 收益与成本，只做**结构性**断言（每条臂确实切换了机制；两条臂都没有预算越界或
 * 「空白且无写入者」），不判赢家。决策表由数字说话。
 *
 * 做法（与 flip-perf-probe / prerender-budget / flip-prerender-layout 同一套路）：
 *  - 把真实的 DocumentReaderManager 整段装进沙箱（stubs + 真实源码），对它 `new`
 *    出来的实例调用真实方法；只把机器外部（渲染线程、PDF 页、DOM 布局、计时器）换成
 *    计数桩。
 *  - 每条臂在独立子进程里跑（状态互不污染），arm B 的关闭只在内存里的源码副本上打
 *    补丁，不写任何文件。
 *  - Q4 用真实的 PdfRenderLaneManager + PdfRenderWorkerHost 配假 Worker。
 *
 * 用法：
 *   node tests/opt-prerender-system.mjs            # 跑全部 5 个机制 × 2 臂并打印决策表
 *   node tests/opt-prerender-system.mjs --arm=q1:A # （内部使用）单臂
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';
import { PdfRenderLaneManager, RENDER_LANE_BUDGETS, RENDER_LANE_GLOBAL_BUDGET }
    from '../src/modules/pdf/render-lanes.js';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';

const args = process.argv.slice(2);
const ARM_ARG = args.find((a) => a.startsWith('--arm='));
const ARM = ARM_ARG ? ARM_ARG.slice('--arm='.length) : null;   // e.g. "q1:A"
const ARM_MECH = ARM ? ARM.split(':')[0] : null;
const ARM_SIDE = ARM ? ARM.split(':')[1] : null;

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
let SRC = read_loadable_reader_source(ROOT);

/* ════════════════════════════════════════════════════════════════════════
 * A/B 臂：arm B 只在内存中的源码副本上打补丁（不写任何文件）
 *   - 每个锚点都是方法签名的完整一行，出现次数必须恰好 1；
 *   - 补丁后断言标记存在，防止「锚点没命中、静默变成空操作」；
 *   - arm A 不打补丁，用真实实现。
 * ════════════════════════════════════════════════════════════════════════ */
const ARM_SPECS = {
    q1: {
        name: 'idle 预渲染队列',
        anchor: '    _schedule_prerender(page_indices, active_page) {',
        off: '/* ARM_OFF:q1 */ return;',
    },
    q2: {
        name: '紧急预渲染泵',
        anchor: '    _dr_prerender_pump_tick() {',
        off: '/* ARM_OFF:q2 */ this._dr_prerender_pumping = false; return;',
    },
    q3: {
        name: '翻页 ±10 预暖',
        anchor: '    _prerender_for_navigation(target_index) {',
        off: '/* ARM_OFF:q3 */ return;',
    },
    q5: {
        name: '预渲染挂载门控',
        anchor: '    _mount_allowed_offscreen(page_index) {',
        off: '/* ARM_OFF:q5 */ return true;',
    },
};
if (ARM_MECH && ARM_MECH !== 'q4') {
    const spec = ARM_SPECS[ARM_MECH];
    if (!spec) throw new Error('未知机制 ' + ARM_MECH);
    if (ARM_SIDE === 'B') {
        const hits = SRC.split(spec.anchor).length - 1;
        if (hits !== 1) throw new Error('arm 锚点 ' + spec.anchor.trim() + ' 出现 ' + hits + ' 次（必须恰好 1）');
        SRC = SRC.replace(spec.anchor, spec.anchor + ' ' + spec.off);
        if (!SRC.includes(spec.off)) throw new Error('arm 补丁未生效');
    }
}

if (!ARM) {
    run_parent();
} else if (ARM_MECH === 'q4') {
    await run_q4_world();
} else {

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

/* A/B 指标账本（不进加权总分；每条臂独立，随子进程隔离） */
const M = {
    origin_dispatch: { idle: 0, pump: 0, nav: 0, other: 0 }, // _prerender_page 入口按来源
    origin_pages: { idle: new Set(), pump: new Set(), nav: new Set() },
    prerender_completed: 0,
    prerender_produced_bytes: 0,
    prerender_wasted_pages: 0,
    prerender_wasted_bytes: 0,
    prerender_inflight_max_pre: 0,      // 渲染线程里同时存在的预渲染任务峰值
    worker_render_frames_pre: 0,        // 预渲染任务占用的 worker 帧（槽位消耗）
    worker_render_frames_main: 0,
    offscreen_mounts_motion: 0,         // 运动窗口内挂载的视口外 DOM
    offscreen_mounts_idle: 0,
    wrapper_count_max: 0,
    bitmap_bytes_max: 0,
    budget_violations: [],
    flips: [],                          // { target, first_content_frames, blank_frames, no_writer_frames }
    blank_frames: 0,
    blank_no_writer: 0,
    visible_pages_seen: new Set(),
    prerender_visible_later: new Set(),  // 预渲染过的页后来真的可见
    nav_pages_all: new Set(),           // 翻页预暖派发过的页
    nav_page_flip: new Map(),           // page -> 派发时的翻页序号
    flip_seq: 0,
};
const PRERENDER_PRODUCED = new Map();   // pageIndex -> bytes
const PRERENDER_CONSUMED = new Set();
const PRERENDER_EVICTED = new Set();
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
let SCORING = true;

const FAKE = {
    now: 1000,
    timerSeq: 0,
    timers: [],           // { id, due, fn, cancelled }
    rafs: new Map(),      // id -> { cb, tag }
    rafSeq: 0,
    idles: [],            // { cb, tag }
};
// 当前同步执行栈所属的机制（用于给 rAF/rIC 回调归因）。只在包装过的机制方法
// 同步执行期间设置；回调在调度时捕获 tag，执行时恢复。
let CURRENT_TAG = null;
function with_tag(tag, fn) {
    const prev = CURRENT_TAG;
    CURRENT_TAG = tag;
    try { return fn(); } finally { CURRENT_TAG = prev; }
}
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
    FAKE.rafs.set(id, { cb, tag: CURRENT_TAG });
    return id;
}
function fakeCancelRAF(id) {
    FAKE.rafs.delete(id);
}
function fakeRIC(cb) {
    count('idle_arm');
    FAKE.idles.push({ cb, tag: CURRENT_TAG });
    return FAKE.idles.length;
}

/** 执行当前已排队的 rAF（快照：回调里新排的下一帧不在本批执行）。 */
function flushRafs() {
    if (FAKE.rafs.size === 0) return;
    const batch = [...FAKE.rafs.values()];
    FAKE.rafs.clear();
    for (const it of batch) {
        count('raf_callback');
        if (it.tag === 'pump') M.pump_raf_runs = (M.pump_raf_runs || 0) + 1;
        with_tag(it.tag, () => it.cb());
    }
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
const RENDER_FRAMES = 2;   // 单页栅格化占用的假帧数（见 workerRender）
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
    // 单页栅格化占 2 帧（假时钟）：让「预渲染是否赶在翻到之前完成」成为真问题，
    // 而不是每页一帧、永远提前就绪。
    const job = { id: ++WORKER.seq, pageNum, cssW, dpr, isPrerender, promise, resolve, reject, remaining: RENDER_FRAMES,
        // 翻页预暖派发、且该页当时还不可见：这条栅格化归因给 Q3 的「worker 槽位消耗」
        nav: isPrerender && M.nav_pages_all.has(pageNum - 1) && !pages[pageNum - 1]?.is_visible };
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
    {
        let pre = 0;
        let nav = 0;
        for (const j of WORKER.running) { if (j.isPrerender) pre++; if (j.nav) nav++; }
        if (pre > M.prerender_inflight_max_pre) M.prerender_inflight_max_pre = pre;
        if (nav > 0) { M.nav_slot_frames = (M.nav_slot_frames || 0) + nav; }
        if (nav > (M.nav_slot_max || 0)) M.nav_slot_max = nav;
    }
    for (let i = WORKER.running.length - 1; i >= 0; i--) {
        const job = WORKER.running[i];
        if (job.isPrerender) M.worker_render_frames_pre++; else M.worker_render_frames_main++;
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

// 预渲染产出的位图字节：完成时按页累计；该页之后上过屏就记为「被消费」，
// 否则这些字节就是纯内存增长（最终被驱逐或常驻）。
const P = { pages: 0, bytes: 0, evicted_unseen: 0 };
function notePrerenderProduced(pageIndex, bytes) {
    P.pages++;
    P.bytes += bytes;
    M.prerender_completed++;
    M.prerender_produced_bytes += bytes;
    PRERENDER_PRODUCED.set(pageIndex, (PRERENDER_PRODUCED.get(pageIndex) || 0) + bytes);
}
function notePrerenderConsumed(pageIndex) {
    if (PRERENDER_PRODUCED.has(pageIndex)) {
        PRERENDER_CONSUMED.add(pageIndex);
        M.prerender_visible_later.add(pageIndex);
    }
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
// 预渲染开发者总开关（settings.devPrerender 的 window 镜像，src/main.js / src/init.js
// 写入）：生产默认开启（_dr_prerender_switch_on / _prerender_switch_allows 都只认
// 显式 false 才为关）。沙箱显式钉到 true，把「开关开」固化为探针环境契约的一部分：
// 当前语义下 undefined 与 true 等价，但若未来收紧成 === true，未钉住的沙箱会
// 静默退化成「开关关」、整条预渲染家族被门控而 A/B 两臂同时观测不到机制。
// 开关本身的开/关行为由 flip-render-window.mjs 独立断言，不在本探针测量范围内。
windowMock.__devPrerender = true;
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
// 翻页分级渲染窗口（flip-window.js，独立提交的机制）在本探针沙箱里保持「未武装」。
// _dr_flip_window_begin 是它唯一的武装入口（navigation.js 的 _dr_note_flip 经
// ?.() 调用），实例级桩掉即让窗口恒处 stage 0 = 预渲染全放行。
//
// 为什么必须隔离它（2026-12-26 结构有效性修复）：本探针 A/B 对比的是预渲染家族
// 五个机制，而窗口契约规定每次程序化翻页同步把 stage 立回 1、挂起全部预渲染入口，
// stage 3（重开预渲染并复位回 0）要等翻页停止 60000ms。±10 预暖的派发恰好排在
// 翻页的下一帧 rAF——永远落在自己刚立起的 stage 1 窗口里，结构上不可能派发；
// idle 队列 / 紧急泵同样在每次翻页后 ≥560ms 内被挂起，而探针假时钟预算
// （翻页间隔 334ms、全程 ~10s）到不了 stage 3。于是两条臂都观测不到机制运转
// （q3:A observed=0 → 结构有效性 INVALID），A/B 对比退化为空转。
// 窗口自身的分级 / 复位 / 开关门控由 tests/flip-render-window.mjs 独立断言
// （含「开关关闭：即使 stage 0 也不得派发预渲染」），不属于本探针的测量对象；
// 这里隔离后两条臂环境完全一致，A/B 只差被测机制本身，对比语义不变。
reader._dr_flip_window_begin = () => {};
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
    M.visible_pages_seen.add(i);
    if (PRERENDER_PRODUCED.has(i)) {
        M.prerender_visible_later.add(i);
        if (M.nav_page_flip.has(i) && M.flip_seq - M.nav_page_flip.get(i) <= 3) {
            M.nav_displayed_within_3 = (M.nav_displayed_within_3 || new Set()).add(i);
        }
    }
    return realVisible(i);
};
const realHidden = reader._on_page_hidden.bind(reader);
reader._on_page_hidden = function (i) {
    count('page_hidden');
    return realHidden(i);
};
const realSchedulePrerender = reader._schedule_prerender.bind(reader);
reader._schedule_prerender = function (indices, active) {
    return with_tag('idle', () => {
        const out = realSchedulePrerender(indices, active);
        M.q1_queue_pages = (M.q1_queue_pages || 0) + (reader._prerender_queue?.length || 0);
        C.prerender_scheduled = (C.prerender_scheduled || 0) + (reader._prerender_queue?.length || 0);
        return out;
    });
};
const realPumpTick = reader._dr_prerender_pump_tick.bind(reader);
reader._dr_prerender_pump_tick = function () {
    M.pump_ticks = (M.pump_ticks || 0) + 1;
    return with_tag('pump', () => realPumpTick());
};
const realStartPump = reader._dr_start_prerender_pump.bind(reader);
reader._dr_start_prerender_pump = function () {
    M.pump_starts = (M.pump_starts || 0) + 1;
    return realStartPump();
};
const realStopPump = reader._dr_stop_prerender_pump.bind(reader);
reader._dr_stop_prerender_pump = function () {
    M.pump_stops = (M.pump_stops || 0) + 1;
    return realStopPump();
};
const realNavPrewarm = reader._prerender_for_navigation.bind(reader);
reader._prerender_for_navigation = function (target) {
    return with_tag('nav', () => realNavPrewarm(target));
};
const realPrerenderPage = reader._prerender_page.bind(reader);
reader._prerender_page = async function (i, skip, gen) {
    // 入口处同步归因（还没 await）：来源 tag 由机制方法的包装 / 调度时捕获。
    const tag = CURRENT_TAG;
    const bucket = (tag && M.origin_dispatch[tag] !== undefined) ? tag : 'other';
    M.origin_dispatch[bucket]++;
    if (bucket !== 'other') M.origin_pages[bucket].add(i);
    if (bucket === 'nav') {
        M.nav_pages_all.add(i);
        if (!M.nav_page_flip.has(i)) M.nav_page_flip.set(i, M.flip_seq);
    }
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
const realEnsurePageElement = reader._ensure_page_element.bind(reader);
reader._ensure_page_element = function (i) {
    const pd = pages[i];
    const before = pd ? !!pd.page_element : false;
    const out = realEnsurePageElement(i);
    if (!before && pages[i]?.page_element) {
        count('dom_mount');
        if (pages[i].is_visible) return out;
        if (performance.now() < (reader._dr_mount_block_until || 0)) {
            M.offscreen_mounts_motion++;
            if (CURRENT_TAG === 'pump') M.motion_mounts_pump = (M.motion_mounts_pump || 0) + 1;
            if (CURRENT_TAG === 'pump' || CURRENT_TAG === 'idle') {
                M.motion_mounts_gated = (M.motion_mounts_gated || 0) + 1;
            }
        } else M.offscreen_mounts_idle++;
    }
    return out;
};
const realRenderDirect = reader._render_pdf_page_direct.bind(reader);
reader._render_pdf_page_direct = function (i, force, isPre, isPh) {
    count('render_call');
    if (isPh) {
        M.q2_placeholder_renders = (M.q2_placeholder_renders || 0) + 1;
        const pd = pages[i];
        // 泵的专属路径：手势期泵直接派发占位（is_placeholder），目标页尚未可见。
        // 其它占位来源（_on_page_visible）只针对可见页，被 !pd.is_visible 排除。
        if (!pd?.is_visible && reader._dr_prerender_pumping) {
            M.q2_pump_placeholder_renders = (M.q2_pump_placeholder_renders || 0) + 1;
        }
        if (CURRENT_TAG === 'pump') M.pump_tagged_renders = (M.pump_tagged_renders || 0) + 1;
    }
    if (isPre) {
        M.render_call_pre = (M.render_call_pre || 0) + 1;
        const pd = pages[i];
        if (reader._dr_motion_active?.() === true) M.blk_motion = (M.blk_motion || 0) + 1;
        else if (pd?.pdf_render_promise) M.blk_promise = (M.blk_promise || 0) + 1;
        else if (reader._dr_has_pending_commit(i)) M.blk_pending = (M.blk_pending || 0) + 1;
        else if (!pd?.page_element) M.blk_no_el = (M.blk_no_el || 0) + 1;
        else M.pre_passed_entry = (M.pre_passed_entry || 0) + 1;
    }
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
    if (had && PRERENDER_PRODUCED.has(a[0]) && !PRERENDER_CONSUMED.has(a[0]) && !PRERENDER_EVICTED.has(a[0])) {
        PRERENDER_EVICTED.add(a[0]);
        M.prerender_wasted_pages++;
        M.prerender_wasted_bytes += PRERENDER_PRODUCED.get(a[0]);
        P.evicted_unseen += PRERENDER_PRODUCED.get(a[0]);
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

/* ════════════════════════════════════════════════════════════════════════
 * 指标跟踪：当前页跟踪 + 可见页空白账本
 * ════════════════════════════════════════════════════════════════════════ */
const TRACK_WINDOW = 24;
const TRACKS = [];
let CURRENT_TRACK = null;

function beginTrack(kind, target) {
    for (const t of TRACKS) if (!t.done) t.done = true;
    const t = { kind, target, frames: 0, firstContent: -1, blank: 0, noWriter: 0, done: false };
    TRACKS.push(t);
    CURRENT_TRACK = t;
    return t;
}

function pageHasWriter(i) {
    const pd = pages[i];
    return !!(pd?.pdf_render_promise) || reader._dr_has_pending_commit(i)
        || (reader._dr_flush_held_bytes || 0) > 0
        || WORKER.running.some((j) => j.pageNum === pd?.page_num)
        || WORKER.main.some((j) => j.pageNum === pd?.page_num)
        || WORKER.pre.some((j) => j.pageNum === pd?.page_num);
}

function trackFrame() {
    for (const t of TRACKS) {
        if (t.done) continue;
        if (t.target !== pageManagerMock.current_index) { t.done = true; continue; }
        t.frames++;
        const pd = pages[t.target];
        const hasContent = !!pd && ((pd.pdf_render_css_width > 0) || DRAW_STATS[t.target].draws > 0);
        if (hasContent) { if (t.firstContent < 0) t.firstContent = t.frames; }
        else {
            t.blank++;
            if (!pageHasWriter(t.target)) t.noWriter++;
        }
        if (t.frames >= TRACK_WINDOW) t.done = true;
    }
    for (let i = 0; i < DOC_PAGES; i++) {
        const pd = pages[i];
        if (!pd || !pd.is_visible) continue;
        M.visible_pages_seen.add(i);
        if ((pd.pdf_render_css_width > 0) || DRAW_STATS[i].draws > 0) {
            notePrerenderConsumed(i);
        } else {
            M.blank_frames++;
            if (!pageHasWriter(i)) {
                M.blank_no_writer++;
                M.blank_no_writer_log = M.blank_no_writer_log || [];
                if (M.blank_no_writer_log.length < 8) {
                    const pd2 = pages[i];
                    M.blank_no_writer_log.push({
                        frame: C.frame, page: i, vis: pd2?.is_visible,
                        el: !!pd2?.page_element, promise: !!pd2?.pdf_render_promise,
                        pending: reader._dr_has_pending_commit(i), cssW: pd2?.pdf_render_css_width,
                        dpr: pd2?.pdf_render_dpr, canvas: pd2?.pdf_canvas ? pd2.pdf_canvas.width + 'x' + pd2.pdf_canvas.height : 'null',
                        paused: reader._dr_renders_paused(), momentum: reader._dr_momentum_active,
                        inWorker: WORKER.running.map((j) => j.pageNum).join(','),
                    });
                }
            }
        }
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 有界 await：任何 promise 都必须带超时竞速
 * ════════════════════════════════════════════════════════════════════════ */
function await_bounded(p, label, ms = 5000) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timeout: ' + label)), ms);
        t.unref?.();
        Promise.resolve(p).then(
            (v) => { clearTimeout(t); resolve(v); },
            (e) => {
                clearTimeout(t);
                // 取消是预期路径（预渲染被可见页接管等）
                if (e && e.name === 'RenderingCancelledException') resolve(undefined);
                else reject(e);
            });
    });
}

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景搭建（200 页 A4，从第 21 页开始读）
 * ════════════════════════════════════════════════════════════════════════ */
for (let i = 0; i < DOC_PAGES; i++) {
    pages[i].page_width = 595;
    pages[i].page_height = 842;
}
for (let i = Math.max(0, START_PAGE - 12); i <= Math.min(DOC_PAGES - 1, START_PAGE + 12); i++) {
    reader._ensure_page_element(i);
}
reader._compute_page_layout();
reader._apply_page_positions();
reader.dr_canvas_y = VIEW_H / 2 - ((START_PAGE * (BASE_H + 16) + 16) + BASE_H / 2);
reader._dr_sync_transform(true);
reader.is_open = true;

/* ════════════════════════════════════════════════════════════════════════
 * 帧循环
 * ════════════════════════════════════════════════════════════════════════ */
async function frame() {
    FAKE.now += FRAME_MS;
    C.frame = (C.frame || 0) + 1;
    workerStep();
    runDueTimers();
    flushRafs();
    const idle = FAKE.idles.shift();
    if (idle) with_tag(idle.tag, () => idle.cb());
    trackFrame();
    // 预算守卫：预渲染不得超过并发闸门；位图缓存不得超过字节预算
    if (WORKER.running.filter((j) => j.isPrerender).length > WORKER.maxPre) {
        M.budget_violations.push('prerender_inflight > maxPre @frame ' + C.frame);
    }
    const bytes = reader._bitmap_cache_bytes || 0;
    if (bytes > M.bitmap_bytes_max) M.bitmap_bytes_max = bytes;
    if (reader._bitmap_cache_max_bytes > 0 && bytes > reader._bitmap_cache_max_bytes) {
        M.budget_violations.push('bitmap_cache ' + bytes + ' > ' + reader._bitmap_cache_max_bytes);
    }
    const wrappers = pages.filter((p) => p.page_element).length;
    if (wrappers > M.wrapper_count_max) M.wrapper_count_max = wrappers;
    await Promise.resolve();
    await Promise.resolve();
}
async function advanceFrames(n) { for (let i = 0; i < n; i++) await frame(); }

/* ════════════════════════════════════════════════════════════════════════
 * 预热：打开文档并读一会儿（不算轨迹）
 * ════════════════════════════════════════════════════════════════════════ */
reader._check_page_visibility();
await advanceFrames(40);
for (let guard = 0; guard < 20 &&
    (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length); guard++) {
    await advanceFrames(20);
}
reader._check_page_visibility();
await advanceFrames(10);

// 轨迹重新起算：清零加权计数与预渲染账本（预热成果不算被测轨迹）。
for (const k of Object.keys(C)) if (typeof C[k] === 'number') C[k] = 0;
C.frame = 0;
M.origin_dispatch = { idle: 0, pump: 0, nav: 0, other: 0 };
for (const k of Object.keys(M.origin_pages)) M.origin_pages[k].clear();
M.prerender_completed = 0;
M.prerender_produced_bytes = 0;
M.prerender_wasted_pages = 0;
M.prerender_wasted_bytes = 0;
M.prerender_inflight_max_pre = 0;
M.worker_render_frames_pre = 0;
M.worker_render_frames_main = 0;
M.nav_slot_frames = 0;
M.nav_slot_max = 0;
M.offscreen_mounts_motion = 0;
M.offscreen_mounts_idle = 0;
M.wrapper_count_max = 0;
M.bitmap_bytes_max = 0;
M.blank_frames = 0;
M.blank_no_writer = 0;
M.flip_seq = 0;
M.nav_pages_all.clear();
M.nav_page_flip.clear();
M.nav_displayed_within_3 = new Set();
TRACKS.length = 0;
PRERENDER_PRODUCED.clear();
PRERENDER_CONSUMED.clear();
PRERENDER_EVICTED.clear();
RENDERED_KEYS.clear();

/* ════════════════════════════════════════════════════════════════════════
 * 固定轨迹：翻页（连翻 + 停顿）后接连续拖拽 + 惯性
 * ════════════════════════════════════════════════════════════════════════ */
async function flipOnce(dir) {
    const before = pageManagerMock.current_index;
    const target = before + dir;
    if (target < 0 || target >= DOC_PAGES) return;
    M.flip_seq++;
    beginTrack('flip', target);
    const p = dir > 0 ? reader.handle_page_nav_next() : reader.handle_page_nav_prev();
    await await_bounded(p, 'flip ' + dir);
}

const FLIPS_EACH_WAY = 5;
const FLIP_GAP_FRAMES = 20;   // > 260ms 连点窗口：每次翻页后让预暖/补扫真正有机会跑
for (let k = 0; k < FLIPS_EACH_WAY; k++) { await flipOnce(1); await advanceFrames(FLIP_GAP_FRAMES); }
await advanceFrames(20);
for (let k = 0; k < FLIPS_EACH_WAY; k++) { await flipOnce(-1); await advanceFrames(FLIP_GAP_FRAMES); }
await advanceFrames(20);

// 连续拖拽（泵运行段）+ 惯性（泵被停掉段）。拖得足够远（≈18 页），
// 才能越过 idle 预热已覆盖的邻域，让紧急泵真的在前缘找到未渲染页。
reader.dr_scale = 0.25;
reader.dr_cached_inv_scale = 4;
reader._dr_apply_scale(true);
await advanceFrames(15);
// A2（motion.js 的 _dr_scan_redundant）：纯平移时若最近页/视口边界都没变，
// _dr_motion_scan 会整段跳过扫描，泵与挂载门控在探针的手势里就得不到输入
// （q2:A / q5:B 观察值为 0）。这里按 A2 之前的同一节奏（33ms）直接驱动真实
// 扫描，两条臂完全一致——A/B 只差被测机制本身，不差扫描频率。
let last_probe_scan = -Infinity;
for (let seg = 0; seg < 2; seg++) {
    for (let f = 0; f < 120; f++) {
        reader._dr_last_move_time = FAKE.now - 10;
        reader._dr_gesture_vy = -50;
        reader.dr_canvas_y -= 50;
        reader._dr_update_canvas_position();
        reader._dr_sync_transform();
        if (FAKE.now - last_probe_scan >= 33) {
            last_probe_scan = FAKE.now;
            reader._check_page_visibility({ visible_only: reader._dr_is_zooming === true });
        }
        M.moving_frames_max = Math.max(M.moving_frames_max || 0, reader._dr_moving_frames || 0);
        await frame();
    }
    reader._dr_last_move_time = FAKE.now - 10;
    reader._dr_gesture_vy = -90;
    reader._dr_start_momentum();
    await advanceFrames(50);
}
await advanceFrames(40);

// 收尾：跟踪窗口跑满
for (const t of TRACKS) t.done = true;

/* ════════════════════════════════════════════════════════════════════════
 * 汇总输出
 * ════════════════════════════════════════════════════════════════════════ */
let weighted = 0;
for (const u of UNITS) weighted += C[u] * WEIGHTS[u];
const flip_tracks = TRACKS.filter((t) => t.kind === 'flip');
const fc = flip_tracks.filter((t) => t.firstContent >= 0).map((t) => t.firstContent * FRAME_MS);
// 每条机制的结构性切换信号（精确到机制自身，不依赖来源归因）：
//   q1: 调度后队列里的页数（arm B 恒 0）
//   q2: 手势期泵派发的占位渲染（arm B 泵不运转）
//   q3: 翻页预暖入口的派发数（arm B 直接 return）
//   q5: 运动窗口内的视口外 DOM 挂载（arm A 必须挡成 0，arm B 必须放出）
const toggle_value = ARM_MECH === 'q1' ? (M.q1_queue_pages || 0)
    : ARM_MECH === 'q2' ? (M.q2_pump_placeholder_renders || 0)
    : ARM_MECH === 'q3' ? M.origin_dispatch.nav
    : (M.motion_mounts_gated || 0);
const toggle_ok = ARM_MECH === 'q5'
    ? (ARM_SIDE === 'A' ? toggle_value === 0 : toggle_value > 0)
    : (ARM_SIDE === 'A' ? toggle_value > 0 : toggle_value === 0);

const OUT = {
    arm: ARM,
    mech: ARM_MECH,
    side: ARM_SIDE,
    metrics: {
        prerender_dispatched: M.origin_dispatch.idle + M.origin_dispatch.pump + M.origin_dispatch.nav + M.origin_dispatch.other,
        prerender_dispatch_idle: M.origin_dispatch.idle,
        prerender_dispatch_pump: M.origin_dispatch.pump,
        prerender_dispatch_nav: M.origin_dispatch.nav,
        prerender_dispatch_other: M.origin_dispatch.other,
        q1_queue_pages: M.q1_queue_pages || 0,
        q2_pump_placeholder_renders: M.q2_pump_placeholder_renders || 0,
        pump_ticks: M.pump_ticks || 0,
        pump_starts: M.pump_starts || 0,
        pump_stops: M.pump_stops || 0,
        pump_raf_runs: M.pump_raf_runs || 0,
        pump_tagged_renders: M.pump_tagged_renders || 0,
        motion_mounts_pump: M.motion_mounts_pump || 0,
        motion_mounts_gated: M.motion_mounts_gated || 0,
        moving_frames_max: M.moving_frames_max || 0,
        end_active_page: pageManagerMock.current_index,
        prerender_completed: M.prerender_completed,
        prerender_wasted_pages: M.prerender_wasted_pages,
        prerender_wasted_bytes: M.prerender_wasted_bytes,
        prerender_unused_at_end: [...PRERENDER_PRODUCED.keys()]
            .filter((p) => !PRERENDER_CONSUMED.has(p) && !PRERENDER_EVICTED.has(p)).length,
        prerender_produced_bytes: M.prerender_produced_bytes,
        prerender_inflight_max: M.prerender_inflight_max_pre,
        worker_frames_pre: M.worker_render_frames_pre,
        worker_frames_main: M.worker_render_frames_main,
        nav_prewarmed: M.nav_pages_all.size,
        nav_displayed_within_3: M.nav_displayed_within_3 ? M.nav_displayed_within_3.size : 0,
        nav_slot_frames: M.nav_slot_frames || 0,
        nav_slot_max: M.nav_slot_max || 0,
        offscreen_mounts_motion: M.offscreen_mounts_motion,
        offscreen_mounts_idle: M.offscreen_mounts_idle,
        wrapper_count_max: M.wrapper_count_max,
        bitmap_bytes_max: M.bitmap_bytes_max,
        blank_frames: M.blank_frames,
        blank_no_writer: M.blank_no_writer,
        flip_count: flip_tracks.length,
        first_content_ms_max: fc.length ? Math.max(...fc) : 0,
        first_content_ms_mean: fc.length ? fc.reduce((a, b) => a + b, 0) / fc.length : 0,
        flip_blank_frames: flip_tracks.reduce((a, t) => a + t.blank, 0),
        flip_no_writer_frames: flip_tracks.reduce((a, t) => a + t.noWriter, 0),
        weighted_work: weighted,
        raster_page: C.raster_page,
        prerender_noop: C.prerender_noop || 0,
        prerender_rejected: C.prerender_rejected || 0,
        render_call_pre: M.render_call_pre || 0,
        pre_passed_entry: M.pre_passed_entry || 0,
        blk_motion: M.blk_motion || 0,
        blk_promise: M.blk_promise || 0,
        blk_pending: M.blk_pending || 0,
        blk_no_el: M.blk_no_el || 0,
        frames: C.frame,
    },
    validity: {
        budget_violations: M.budget_violations.slice(0, 5),
        budget_ok: M.budget_violations.length === 0,
        blank_no_writer_ok: M.blank_no_writer === 0,
        blank_no_writer_log: M.blank_no_writer_log || [],
        // 结构性：A 臂机制确有产出 / B 臂机制确无产出（q5 反过来：A 必须挡、B 必须放）
        toggle_ok,
        toggle_observed: toggle_value,
    },
};
console.log('__ARM_JSON__' + JSON.stringify(OUT));
}   // end of reader world (non-q4 arms)

/* ════════════════════════════════════════════════════════════════════════
 * Q4：预取车道（第二个 worker）A/B
 *   真实 PdfRenderLaneManager + PdfRenderWorkerHost + 假 Worker。
 *   arm A：文档走 loopback URL → 懒创建预取车道，预渲染进预取。
 *   arm B：文档无 loopback URL → 只有显示车道，预渲染与可见页同队。
 * ════════════════════════════════════════════════════════════════════════ */
async function run_q4_world() {
    const RENDER_FRAMES = 4;
    const FLIP_EVERY = 6;
    const TOTAL_FRAMES = 240;
    const PREWARM = 20;
    const MB = 1024 * 1024;
    const tick = () => new Promise((r) => setTimeout(r, 0));
    const Q4 = {
        completed: { display: { pre: 0, main: 0 }, prefetch: { pre: 0, main: 0 } },
        cancelled: { display: { pre: 0, main: 0 }, prefetch: { pre: 0, main: 0 } },
        busy_frames: { display: 0, prefetch: 0 },
        drains: { display: 0, prefetch: 0 },
    };

    // 单个 worker 是一条真实渲染线程：任务串行执行，取消也不能立刻腾空线程
    // （pdf.js 在 operator 边界才响应 cancel）。这里把「取消生效」建模为 1 帧，
    // 是保守下限：真实整页栅格化的取消往往更久。
    class LaneWorker {
        constructor(name) {
            this.name = name;
            this.posted = [];
            this.queue = [];
            this.active = null;
            this.onmessage = null;
            this.host = null;
        }
        postMessage(msg) {
            this.posted.push(msg);
            if (msg.type === 'render') {
                const meta = this.host?._inflight.get(msg.req);
                this.queue.push({ req: msg.req, pageNum: msg.pageNum, left: RENDER_FRAMES,
                    pre: !!meta?.is_prerender });
            } else if (msg.type === 'cancel') {
                const qi = this.queue.findIndex((j) => j.req === msg.req);
                if (qi >= 0) {
                    const j = this.queue.splice(qi, 1)[0];
                    Q4.cancelled[this.name][j.pre ? 'pre' : 'main']++;
                } else if (this.active && this.active.req === msg.req && this.active.cancelIn === undefined) {
                    this.active.cancelIn = 1;   // 已开跑：一帧后按取消结束
                }
            }
        }
        terminate() {}
        step() {
            if (!this.active && this.queue.length > 0) this.active = this.queue.shift();
            if (!this.active) return;
            Q4.busy_frames[this.name] = (Q4.busy_frames[this.name] || 0) + 1;
            const j = this.active;
            if (j.cancelIn !== undefined) {
                if (--j.cancelIn > 0) return;
                this.active = null;
                Q4.cancelled[this.name][j.pre ? 'pre' : 'main']++;
                this.onmessage?.({ data: { type: 'render-error', req: j.req, cancelled: true } });
                return;
            }
            if (--j.left > 0) return;
            this.active = null;
            Q4.completed[this.name][j.pre ? 'pre' : 'main']++;
            this.onmessage?.({ data: { type: 'render-done', req: j.req,
                bitmap: { width: 800, height: 1131, close() {} }, width: 800, height: 1131 } });
        }
    }

    const workers = [];
    const hosts = {};
    const idle = [];
    globalThis.Worker = LaneWorker;
    const mgr = new PdfRenderLaneManager({
        create_host: (lane, config) => {
            const h = new PdfRenderWorkerHost(config);
            h.available = true;
            const w = new LaneWorker(lane);
            w.host = h;
            w.onmessage = (e) => h._on_message(e.data);
            h._worker = w;
            hosts[lane] = h;
            workers.push(w);
            return h;
        },
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    const flush_idle = (n = 1) => {
        for (let k = 0; k < n; k++) { const cb = idle.shift(); if (cb) cb(); }
    };
    const reply_open = (w) => {
        const open = w.posted.filter((m) => m.type === 'open').pop();
        if (open) w.onmessage?.({ data: { type: 'opened', id: open.id } });
    };

    // 打开文档：arm A 走 loopback URL，arm B 无 URL（字节路径 → 不创建预取车道）
    const doc = ARM_SIDE === 'A'
        ? { _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 }
        : { _vpRangeChunk: 65536 };
    const opened = mgr.ensure_document(doc);
    await tick();
    reply_open(hosts.display._worker);
    const ok = await opened;
    flush_idle();
    await tick();
    if (hosts.prefetch) { reply_open(hosts.prefetch._worker); await tick(); await tick(); }
    mgr.set_inflight_byte_cap(96 * MB);

    // 每车道派发计数（真实 _dispatch 的包装）
    const disp = { display: { main: 0, pre: 0 }, prefetch: { main: 0, pre: 0 } };
    for (const [lane, h] of Object.entries(hosts)) {
        const orig = h._dispatch.bind(h);
        h._dispatch = (item) => {
            const r = orig(item);
            if (r) disp[lane][item.is_prerender ? 'pre' : 'main']++;
            return r;
        };
        const origNotify = h._notify_state.bind(h);
        h._notify_state = (ev) => { Q4.drains[lane]++; return origNotify(ev); };
    }

    // 固定负载：每 6 帧翻一页（可见页请求 + 20 页翻页预暖）
    const visible = [];   // { page, start, end }
    let active = null;
    let frameNow = 0;
    let blank = 0;
    const peak = { bytes: 0, count: 0 };
    for (let f = 1; f <= TOTAL_FRAMES; f++) {
        frameNow = f;
        if (f % FLIP_EVERY === 0) {
            const v = { page: (active ? active.page : 10) + 1, start: f, end: -1 };
            visible.push(v);
            active = v;
            const p = mgr.render(v.page, 800, 1, false, 0, { est_bytes: 2 * MB });
            p.then(() => { if (v.end < 0) v.end = frameNow; },
                () => { if (v.end < 0) v.end = frameNow; });
            for (let d = 1; d <= PREWARM; d++) mgr.render(v.page + d, 800, 1, true, 0, { est_bytes: 2 * MB });
        }
        for (const w of workers) w.step();
        flush_idle();
        await tick();
        if (active && active.end < 0) blank++;
        const rep = mgr.inflight_memory_report();
        if (rep.bytes > peak.bytes) peak.bytes = rep.bytes;
        if (rep.count > peak.count) peak.count = rep.count;
    }
    // 收尾：让最后一批请求完成（有界）
    for (let k = 0; k < 60; k++) {
        frameNow = TOTAL_FRAMES + k;
        for (const w of workers) w.step();
        flush_idle();
        await tick();
    }

    const lat = visible.filter((v) => v.end >= 0).map((v) => v.end - v.start);
    const report = mgr.inflight_memory_report();
    const budgets = {
        display: { canvas: RENDER_LANE_BUDGETS.display.canvas_bytes, parsed: RENDER_LANE_BUDGETS.display.parsed_bytes },
        prefetch: { canvas: RENDER_LANE_BUDGETS.prefetch.canvas_bytes, parsed: RENDER_LANE_BUDGETS.prefetch.parsed_bytes },
    };
    const OUT4 = {
        arm: ARM,
        mech: 'q4',
        side: ARM_SIDE,
        metrics: {
            opened: ok === true,
            prefetch_lane: !!hosts.prefetch,
            display_prerender_renders: disp.display.pre,
            prefetch_prerender_renders: disp.prefetch.pre,
            display_main_renders: disp.display.main,
            prefetch_main_renders: disp.prefetch.main,
            prerender_completed_display: Q4.completed.display.pre,
            prerender_completed_prefetch: Q4.completed.prefetch.pre,
            prerender_cancelled_display: Q4.cancelled.display.pre,
            prerender_cancelled_prefetch: Q4.cancelled.prefetch.pre,
            worker_busy_ops: disp.display.main + disp.display.pre + disp.prefetch.main + disp.prefetch.pre,
            worker_busy_frames: Q4.busy_frames.display + Q4.busy_frames.prefetch,
            worker_busy_frames_display: Q4.busy_frames.display,
            worker_busy_frames_prefetch: Q4.busy_frames.prefetch,
            drain_notifications: Q4.drains.display + Q4.drains.prefetch,
            main_thread_ops: visible.length + Q4.drains.display + Q4.drains.prefetch,
            visible_requests: visible.length,
            visible_latency_frames_max: lat.length ? Math.max(...lat) : 0,
            visible_latency_frames_mean: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : 0,
            visible_unsettled: visible.filter((v) => v.end < 0).length,
            blank_frames: blank,
            first_content_frames_max: lat.length ? Math.max(...lat) : 0,
            peak_inflight_bytes: peak.bytes,
            peak_inflight_count: peak.count,
            final_inflight_bytes: report.bytes,
            final_inflight_count: report.count,
            lane_caps: report.lanes.map((l) => l.lane + ':' + l.cap).join(','),
            cap_sum: report.lanes.reduce((a, l) => a + l.cap, 0),
            budget_sum_canvas: RENDER_LANE_BUDGETS.display.canvas_bytes + RENDER_LANE_BUDGETS.prefetch.canvas_bytes,
            budget_sum_parsed: RENDER_LANE_BUDGETS.display.parsed_bytes + RENDER_LANE_BUDGETS.prefetch.parsed_bytes,
            global_canvas: RENDER_LANE_GLOBAL_BUDGET.canvas_bytes,
            global_parsed: RENDER_LANE_GLOBAL_BUDGET.parsed_bytes,
        },
        validity: {
            toggle_ok: ARM_SIDE === 'A'
                ? (!!hosts.prefetch && disp.prefetch.pre > 0)
                : (!hosts.prefetch && disp.display.pre > 0),
            toggle_observed: ARM_SIDE === 'A' ? disp.prefetch.pre : disp.display.pre,
            ledger_ok: report.lanes.reduce((a, l) => a + l.cap, 0) <= 96 * MB
                && RENDER_LANE_BUDGETS.display.canvas_bytes + RENDER_LANE_BUDGETS.prefetch.canvas_bytes <= RENDER_LANE_GLOBAL_BUDGET.canvas_bytes
                && RENDER_LANE_BUDGETS.display.parsed_bytes + RENDER_LANE_BUDGETS.prefetch.parsed_bytes <= RENDER_LANE_GLOBAL_BUDGET.parsed_bytes,
        },
        budgets,
    };
    mgr.close_document();
    mgr.destroy();
    console.log('__ARM_JSON__' + JSON.stringify(OUT4));
}

/* ════════════════════════════════════════════════════════════════════════
 * 父进程：逐臂跑子进程，汇总决策表
 * ════════════════════════════════════════════════════════════════════════ */
function run_parent() {
    const MECHS = [
        ['q1', 'idle 预渲染队列'],
        ['q2', '紧急预渲染泵'],
        ['q3', '翻页 ±10 预暖'],
        ['q4', '预取车道（第二 worker）'],
        ['q5', '预渲染挂载门控'],
    ];
    const results = {};
    for (const [mech] of MECHS) {
        for (const side of ['A', 'B']) {
            const id = mech + ':' + side;
            const r = spawnSync(process.execPath, [process.argv[1], '--arm=' + id], {
                cwd: ROOT, encoding: 'utf8', timeout: 110000, maxBuffer: 64 * 1024 * 1024,
            });
            if (r.status !== 0) {
                console.error('arm ' + id + ' 失败（status=' + r.status + '）\n' + (r.stderr || '').slice(-3000));
                process.exitCode = 1;
                return;
            }
            const line = (r.stdout || '').split(/\r?\n/).find((l) => l.startsWith('__ARM_JSON__'));
            if (!line) {
                console.error('arm ' + id + ' 没有输出 JSON');
                process.exitCode = 1;
                return;
            }
            results[id] = JSON.parse(line.slice('__ARM_JSON__'.length));
        }
    }

    // ── 结构性有效性（只断言「测量有效」，不判赢家） ──
    const invalid = [];
    for (const [id, r] of Object.entries(results)) {
        if (!r.validity.toggle_ok) invalid.push(id + ': 机制未真正切换（observed=' + JSON.stringify(r.validity.toggle_observed) + '）');
        if (r.validity.budget_ok === false) invalid.push(id + ': 预算越界 ' + JSON.stringify(r.validity.budget_violations));
        if (r.validity.blank_no_writer_ok === false) invalid.push(id + ': 空白且无写入者 ' + r.metrics.blank_no_writer);
        if (r.validity.ledger_ok === false) invalid.push(id + ': 内存账本越界');
        if (r.metrics.visible_unsettled > 0) invalid.push(id + ': ' + r.metrics.visible_unsettled + ' 个可见页请求未结算');
    }

    const fmt = (n, d = 0) => (typeof n === 'number' ? (Object.is(n, -0) ? 0 : n).toFixed(d) : String(n));
    const delta = (n, d = 0) => {
        const v = (Object.is(n, -0) ? 0 : n);
        return (v > 0 ? '+' : '') + (typeof v === 'number' ? v.toFixed(d) : String(v));
    };
    const minus = (n, d = 0) => (n === 0 ? fmt(0, d) : '-' + fmt(n, d));
    const MB = 1048576;
    const rows = [];
    const verdicts = {};

    for (const [mech, name] of MECHS) {
        const A = results[mech + ':A'];
        const B = results[mech + ':B'];
        const a = A.metrics, b = B.metrics;
        let benefit, cost, both, verdict, reason;

        if (mech === 'q1' || mech === 'q2' || mech === 'q5') {
            const dBlank = b.blank_frames - a.blank_frames;              // >0 = 开机制减少空白
            const dFlipBlank = b.flip_blank_frames - a.flip_blank_frames;
            const dFc = b.first_content_ms_max - a.first_content_ms_max; // >0 = 开机制降低最坏首内容
            const dWork = a.weighted_work - b.weighted_work;             // >0 = 开机制更贵
            const dPre = a.prerender_completed - b.prerender_completed;
            const dWaste = a.prerender_wasted_pages - b.prerender_wasted_pages;
            const dUnused = a.prerender_unused_at_end - b.prerender_unused_at_end;
            benefit = '空白帧 ' + minus(dBlank) + '，翻页空白 ' + minus(dFlipBlank) + '，最坏首内容 ' + minus(dFc, 1) + 'ms';
            cost = '加权工作 ' + delta(dWork) + '，预渲染完成 ' + delta(dPre)
                + '，未上屏即驱逐 ' + delta(dWaste) + '，仍驻留未用 ' + delta(dUnused);
            if (mech === 'q5') {
                benefit += '，运动期挂载 ' + a.motion_mounts_gated + '→' + b.motion_mounts_gated;
                cost += '，包裹峰值 ' + a.wrapper_count_max + '→' + b.wrapper_count_max;
            }
            both = 'A: 空白 ' + a.blank_frames + ' / 翻页空白 ' + a.flip_blank_frames + ' / 首内容 ' + fmt(a.first_content_ms_max, 1)
                + 'ms / 工作 ' + a.weighted_work + ' / 预渲染 ' + a.prerender_completed + ' / 浪费 ' + a.prerender_wasted_pages
                + ' || B: ' + b.blank_frames + ' / ' + b.flip_blank_frames + ' / ' + fmt(b.first_content_ms_max, 1)
                + 'ms / ' + b.weighted_work + ' / ' + b.prerender_completed + ' / ' + b.prerender_wasted_pages;
            if (mech === 'q5') {
                verdict = (dBlank <= 0 && dFc <= 0) ? 'REMOVE-CANDIDATE' : 'KEEP';
                reason = verdict === 'REMOVE-CANDIDATE'
                    ? '关掉门控只多出 ' + (b.motion_mounts_gated - a.motion_mounts_gated) + ' 次运动期挂载，空白与首内容零差异'
                    : '减少空白 ' + dBlank + ' 帧';
            } else if (dBlank <= 0 && dFc <= 0) {
                verdict = 'REMOVE-CANDIDATE';
                reason = '空白与首内容均无改善（成本 ' + dWork + '）';
            } else if (dWork > 0 && dBlank < 5) {
                verdict = 'INVESTIGATE';
                reason = '收益仅 ' + dBlank + ' 空白帧 / ' + fmt(dFc, 1) + 'ms，成本 +' + dWork + ' 加权工作';
            } else {
                verdict = 'KEEP';
                reason = '空白 -' + dBlank + ' 帧、最坏首内容 ' + minus(dFc, 1) + 'ms，成本 +' + Math.max(0, dWork);
            }
        } else if (mech === 'q3') {
            const dBlank = b.blank_frames - a.blank_frames;
            const dFc = b.first_content_ms_max - a.first_content_ms_max;
            const dWork = a.weighted_work - b.weighted_work;
            const dDisp = a.prerender_dispatched - b.prerender_dispatched;
            benefit = '空白 ' + minus(dBlank) + '，最坏首内容 ' + minus(dFc, 1) + 'ms，预暖页 ' + a.nav_prewarmed
                + '（3 次翻页内上屏 ' + a.nav_displayed_within_3 + '）';
            cost = '加权工作 ' + delta(dWork) + '，预渲染派发 ' + delta(dDisp)
                + '，预暖占 worker ' + a.nav_slot_frames + ' 帧（峰值 ' + a.nav_slot_max + '）';
            both = 'A: 空白 ' + a.blank_frames + ' / 首内容 ' + fmt(a.first_content_ms_max, 1) + 'ms / 工作 ' + a.weighted_work
                + ' / 预暖 ' + a.nav_prewarmed + ' / 上屏 ' + a.nav_displayed_within_3 + ' / 槽位 ' + a.nav_slot_frames
                + ' || B: ' + b.blank_frames + ' / ' + fmt(b.first_content_ms_max, 1) + 'ms / ' + b.weighted_work
                + ' / 0 / 0 / 0';
            verdict = (dBlank <= 0 && dFc <= 0) ? 'REMOVE-CANDIDATE' : 'KEEP';
            reason = verdict === 'REMOVE-CANDIDATE'
                ? 'idle 队列已覆盖同一批页，±10 预暖没有边际收益'
                : '减少空白 ' + dBlank + ' 帧';
        } else {
            // q4
            const dBlank = b.blank_frames - a.blank_frames;
            const dLat = b.visible_latency_frames_mean - a.visible_latency_frames_mean;
            const dLatMax = b.visible_latency_frames_max - a.visible_latency_frames_max;
            benefit = '空白 ' + minus(dBlank) + '，可见页延迟均值 ' + minus(dLat, 2) + ' 帧，峰值 ' + minus(dLatMax) + ' 帧';
            cost = '多一个 worker（画布预算 +' + (RENDER_LANE_BUDGETS.prefetch.canvas_bytes / MB) + 'MiB），预取忙碌 '
                + a.worker_busy_frames_prefetch + ' 帧，主线程 drain ' + (a.drain_notifications - b.drain_notifications)
                + ' 次，峰值在途 ' + fmt(a.peak_inflight_bytes / MB, 1) + ' vs ' + fmt(b.peak_inflight_bytes / MB, 1) + 'MiB';
            both = 'A: 空白 ' + a.blank_frames + ' / 延迟 ' + fmt(a.visible_latency_frames_mean, 2) + '（max ' + a.visible_latency_frames_max
                + '） / 预取完成 ' + a.prerender_completed_prefetch + ' / 取消 ' + a.prerender_cancelled_prefetch
                + ' || B: ' + b.blank_frames + ' / ' + fmt(b.visible_latency_frames_mean, 2) + '（max ' + b.visible_latency_frames_max
                + '） / 显示完成 ' + b.prerender_completed_display + ' / 取消 ' + b.prerender_cancelled_display;
            if (dBlank <= 0 && dLat <= 0) {
                verdict = 'REMOVE-CANDIDATE';
                reason = '可见页指标没有改善';
            } else if (dLat < 1.5) {
                verdict = 'INVESTIGATE';
                reason = '有改善但很小（' + fmt(dLat, 2) + ' 帧），要多养一个 worker 和 128MiB 预算';
            } else {
                verdict = 'KEEP';
                reason = '可见页延迟 -' + fmt(dLat, 2) + ' 帧、空白 -' + dBlank + ' 帧';
            }
        }
        verdicts[mech] = verdict;
        rows.push({ mech, name, benefit, cost, both, verdict, reason });
    }

    // ── 决策表 ──
    console.log('');
    console.log('════════════════════ 预渲染家族 A/B 决策表 ════════════════════');
    for (const r of rows) {
        console.log('');
        console.log('[' + r.mech + '] ' + r.name + '  →  ' + r.verdict);
        console.log('  收益  ' + r.benefit);
        console.log('  成本  ' + r.cost);
        console.log('  两臂  ' + r.both);
        console.log('  理由  ' + r.reason);
    }
    console.log('');
    console.log('汇总: ' + MECHS.map(([m]) => m + '=' + verdicts[m]).join('  '));
    console.log('结构有效性: ' + (invalid.length === 0
        ? 'OK（10 条臂全部真正切换机制；无预算越界、无空白无写入者、无未结算请求）'
        : 'INVALID\n  - ' + invalid.join('\n  - ')));
    if (invalid.length) process.exitCode = 1;
}



