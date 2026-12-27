/**
 * reader-blank-page.mjs —— 「缩放/翻页时白屏」的状态机执行型守卫
 *
 * 白屏的定义（本文件建模的对象）：一个可见页在有限帧内既没有已提交的内容、
 * 也没有任何写入者（在途渲染 / 挂起提交 / 可发起的占位），且没有任何后续
 * 路径会再驱动它。下面按真实代码逐段执行，而不是正则匹配：
 *
 *  A. 可见页重试：_on_page_visible 的 _vis_key 幂等早退只描述**输入**，
 *     不描述上一次的结局。渲染可能被手势门控跳过、在途承诺可能被取消、
 *     挂起提交可能被字节上限丢弃；此时页面空白且无写入者，早退会把它
 *     永久钉死。已有达标内容 / 在途 / 挂起时才允许早退。
 *  B. 离场留档：_archive_page_bitmap 的异步回调必须接受「刚离场」的快照，
 *     同时拒绝「离场后已重渲染」与「已换文档」的旧快照。
 *  C. 翻页动画：动画期间不得按落点回收起点可见页；动画结束/被手势取消后
 *     差集恰好回收一次，并集收敛。
 *  D. 缓存压力：可见/活动页的位图副本不被预算驱逐，占位优先，记账守恒。
 *  E. 画布池：字节记账与逐块求和恒等。
 *  F. worker 取消/失败：承诺、在途快照、worker 标志、并发计数全部归零。
 *  G. 关文档再开：预渲染闸门按代号复位，迟到释放作废。
 *
 * 用法：node tests/reader-blank-page.mjs
 */
import { read_reader_source_from_env, strip_module_syntax } from './_reader-source.mjs';

const SRC = strip_module_syntax(read_reader_source_from_env());

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

/* ─────────── 环境与类装载 ─────────── */
const timers = [];
let timerSeq = 0;
const setTimeoutFn = (fn, ms = 0) => { const id = ++timerSeq; timers.push({ id, fn, ms }); return id; };
const clearTimeoutFn = (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); };
const rafs = [];
const requestAnimationFrame = (fn) => { rafs.push(fn); return rafs.length; };
const cancelAnimationFrame = () => {};
let NOW = 1000;
const performanceStub = { now: () => NOW };

class ProbeBitmap {
    constructor(w = 1, h = 1) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}
let createImageBitmapImpl = async () => new ProbeBitmap();

function makeCanvas(w0 = 800, h0 = 1132) {
    let w = w0, h = h0;
    return {
        className: '', style: {}, parentNode: null, __pooled: false,
        get width() { return w; }, set width(v) { w = v; },
        get height() { return h; }, set height(v) { h = v; },
        getContext: () => ({ setTransform() {}, drawImage() {}, fillRect() {}, fillStyle: '#fff' }),
        removeChild() {},
    };
}

const documentStub = {
    getElementById: () => null,
    addEventListener() {},
    body: { appendChild() {} },
    activeElement: null,
    createElement(tag) {
        if (tag === 'canvas') return makeCanvas();
        return {
            className: '', style: {}, dataset: {},
            classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
            appendChild() {}, prepend() {}, removeChild() {}, replaceChild() {},
            querySelector: () => null, querySelectorAll: () => [],
            getBoundingClientRect: () => ({ top: 0, left: 0, right: 1600, bottom: 900, width: 1600, height: 900 }),
            setAttribute() {}, hasAttribute: () => false, removeAttribute() {},
            addEventListener() {}, removeEventListener() {},
        };
    },
};
const windowStub = { state: {}, DRAW_CONFIG: {}, innerWidth: 1600, innerHeight: 900 };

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
if (start < 0 || end < 0) throw new Error('找不到阅读器类边界');
const Reader = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'setTimeout', 'clearTimeout', 'ImageBitmap', 'createImageBitmap',
    'localStorage', 'getComputedStyle', 'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;',
)(windowStub, documentStub, performanceStub, requestAnimationFrame, cancelAnimationFrame,
  undefined, setTimeoutFn, clearTimeoutFn, ProbeBitmap,
  (...a) => createImageBitmapImpl(...a), { getItem: () => null }, () => ({}),
  function RO() {}, function IO() {}, { log() {}, warn() {}, error() {}, info() {}, debug() {} },
  function W() {});

function makePage(over = {}) {
    return {
        index: 0, page_num: 1, render_mode: 'pdfjs',
        is_visible: true, is_virtualized: false, loaded: true,
        page_element: { style: { width: '800px', height: '1132px' }, clientWidth: 800 },
        pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        pdf_render_promise: null, pdf_render_inflight: null,
        pdf_render_task: null, pdf_render_task_promise: null,
        _dr_placeholder_done: false, _dr_commit_pending: false,
        _dr_render_worker_active: false, _vis_key: null,
        _visible_cleanup_timeout_id: null, stroke_history: [],
        is_tiles_initialized: true, tile_renderer: null,
        aspect_ratio: 800 / 1132, page_width: 800, page_height: 1132,
        ...over,
    };
}

/* ═══════════ A2. resize 期间不启动新的栅格化 ═══════════ */
console.log('\n=== A2. resize 期间暂停渲染 ===');
{
    const r = new Reader();
    r._resize_light_raf = null;
    r._resize_heavy_timer = null;
    r._resize_retry_timer = null;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    eq('空闲时可渲染', r._dr_renders_paused(), false);
    r._resize_heavy_timer = 123;
    eq('180ms 防抖挂起时判定 resize 进行中', r._dr_resize_in_progress(), true);
    eq('resize 进行中暂停渲染', r._dr_renders_paused(), true);
    r._resize_heavy_timer = null;
    r._resize_light_raf = 7;
    eq('轻量 rAF 挂起时同样暂停', r._dr_renders_paused(), true);
    r._resize_light_raf = null;
    r._resize_retry_timer = 9;
    eq('窗口过渡重试期间同样暂停', r._dr_renders_paused(), true);
    r._resize_retry_timer = null;
    eq('全部结束后恢复', r._dr_renders_paused(), false);
}

/* ═══════════ A1. 可见页优先级：当前页最先 ═══════════ */
console.log('\n=== A1. 可见页优先级 ===');
{
    const r = new Reader();
    eq('按距当前页由近到远排序', r._order_visible_by_priority([5, 2, 9, 3], 3).join(','), '3,2,5,9');
    eq('没有中心时保持扫描顺序', r._order_visible_by_priority([5, 2, 9], -1).join(','), '5,2,9');
    const src = [5, 2, 9];
    r._order_visible_by_priority(src, 2);
    eq('排序不改原数组', src.join(','), '5,2,9');
}

/* ═══════════ A0. 页位置缓存刷新 ═══════════ */
console.log('\n=== A0. 页位置缓存刷新 ===');
{
    const r = new Reader();
    const pages = [makePage(), makePage({ index: 1, page_num: 2 })];
    r.page_manager = { pages_list: pages };
    r._page_positions = { tops: [0, 100], heights: [100, 100], total: 200, stale: true };
    r._dom_virtualize = () => true;
    let computed = 0, applied = 0, batched = 0;
    r._compute_page_layout = () => { computed++; r._page_positions.stale = false; };
    r._apply_page_positions = () => { applied++; };
    r._batch_read_page_positions = () => { batched++; };
    eq('虚拟化 stale：真正重算布局', r._refresh_stale_page_positions(), true);
    eq('虚拟化 stale：调用计算', computed, 1);
    eq('虚拟化 stale：应用坐标', applied, 1);
    eq('虚拟化 stale：不只重读缓存', batched, 0);

    r._page_positions.stale = true;
    r._dr_motion_active = () => true;
    eq('运动中：延后不重算', r._refresh_stale_page_positions(), false);
    eq('运动中：没有再次计算', computed, 1);
    eq('运动中：记下延后', r._page_positions_deferred, true);

    r._dr_motion_active = () => false;
    r._dom_virtualize = () => false;
    r._page_positions.stale = true;
    eq('非虚拟化：读真实 offset', r._refresh_stale_page_positions(), true);
    eq('非虚拟化：走批量读取', batched, 1);
}

/* ═══════════ A3. 渲染落地后的空白兜底 ═══════════ */
console.log('\n=== A3. 渲染落地后的空白兜底 ===');
{
    const r = new Reader();
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    r.page_manager = { pages_list: [pd] };
    r._deferred_commits = new Map();
    let armed = 0;
    r._dr_arm_blank_sweep = () => { armed++; };
    eq('空白可见页：重新武装补扫', r._dr_note_render_settled(0), true);
    eq('计数 +1', pd._dr_blank_rearm, 1);
    eq('补扫被武装', armed, 1);
    pd._dr_blank_rearm = 3;
    eq('超过 3 次不再武装', r._dr_note_render_settled(0), false);
    eq('不再武装补扫', armed, 1);
    // 2026-12-27 升级期豁免：strikes≥1（补扫已进入升级计数）时，阻尼由 strikes
    // 升级 + 软接管退避承担，rearm 上限不再拦截——否则「提交永远不成图」的页会
    // 在 strikes=6 之前把补扫驱动饿死（仿真反例：force 停在 4 次、无升级）。
    pd._dr_blank_strikes = 1;
    pd._dr_blank_rearm = 3;
    eq('升级期豁免：rearm 上限不再拦截', r._dr_note_render_settled(0), true);
    pd._dr_blank_strikes = 0;
    pd._dr_blank_rearm = 0;
    pd.pdf_canvas = { width: 10, height: 10 };
    pd._dr_canvas_painted = true;
    eq('已有成图不触发', r._dr_note_render_settled(0), false);
    pd.pdf_canvas = null;
    pd.is_visible = false;
    eq('不可见页不触发', r._dr_note_render_settled(0), false);
}

/* ═══════════ A4. 提交与升级计数（2026-12-27 现场根因守卫） ═══════════ */
console.log('\n=== A4. 空提交不复位升级计数 / 零尺寸位图被拒 ===');
{
    const r = new Reader();
    r.is_open = true;
    r.active_page_index = 0;
    r._deferred_commits = new Map();
    r._dr_renders_paused = () => false;
    r._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: 1 });
    r._resize_page_layout = () => {};
    r._get_page_base_width = () => 800;
    const pd = makePage({ pdf_canvas: makeCanvas(800, 1132) });
    pd.pdf_render_seq = 7;
    r.page_manager = { pages_list: [pd] };
    pd._dr_blank_strikes = 3;
    pd._dr_blank_force_at = 12345;
    pd._dr_blank_strike_key = 'k';

    // ① 空提交（2D 分支，src_w=0 → swap 成 0×0 画布）：不得复位升级计数。
    // 本 rig 的画布桩没有 bitmaprenderer，零拷贝分支恒回退 2D——对 P0 守卫
    // 语义等价。source 用普通对象（非 instanceof ImageBitmap）恰好绕过 C1，
    // 专测 2D 分支的成图判定守卫。
    const empty = { width: 0, height: 0 };
    eq('空提交返回已提交',
        r._pdf_commit_render_result(0, pd, empty, 0, 0, 800, 1, 7, false, true, false), true);
    eq('空提交不复位 strikes', pd._dr_blank_strikes, 3);
    eq('空提交不复位 force_at', pd._dr_blank_force_at, 12345);
    eq('空提交不复位 strike_key', pd._dr_blank_strike_key, 'k');
    eq('rearm（驱动通道）仍无条件复位', pd._dr_blank_rearm, 0);

    // ② 有效提交（src_w>0 → 画布有尺寸且 painted）：五项照常复位。
    pd.pdf_render_seq = 8;
    const good = makeCanvas(800, 1132);
    eq('有效提交返回 true',
        r._pdf_commit_render_result(0, pd, good, 800, 1132, 800, 1, 8, false, true, false), true);
    eq('有效提交复位 strikes', pd._dr_blank_strikes, 0);
    eq('有效提交复位 force_at', pd._dr_blank_force_at, 0);
    eq('有效提交复位 strike_key', pd._dr_blank_strike_key, null);
    eq('有效提交复位 soft_next', pd._dr_blank_soft_next, 0);

    // ③ C1：零尺寸 ImageBitmap 在提交入口被拒（不算「提交成功」）。
    pd._dr_blank_strikes = 2;
    pd.pdf_render_seq = 9;
    eq('零尺寸位图提交被拒',
        r._pdf_commit_render_result(0, pd, new ProbeBitmap(0, 0), 0, 0, 800, 1, 9, false, true, false),
        false);
    eq('被拒提交不复位 strikes', pd._dr_blank_strikes, 2);
    // 对照：有效尺寸 ImageBitmap 不被拒（本 rig 回退 2D 分支，提交成功）。
    pd.pdf_render_seq = 10;
    eq('有效尺寸位图提交不被拒',
        r._pdf_commit_render_result(0, pd, new ProbeBitmap(800, 1132), 800, 1132, 800, 1, 10, false, true, false),
        true);
    eq('有效尺寸位图提交复位 strikes（成图判定为真）', pd._dr_blank_strikes, 0);
}

/* ═══════════ A5. 软接管到点自排程（2026-12-27） ═══════════ */
console.log('\n=== A5. 软接管到点自排程 ===');
{
    timers.length = 0;
    NOW = 1000;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r._render_pdf_page_direct = (i, force) => r.render_calls.push({ i, force });
    // strike_key 与 vis_key 一致：否则 sweep 的复位分支每轮把 strikes 打回。
    pd._vis_key = 'k1';
    pd._dr_blank_strike_key = 'k1';
    pd._dr_blank_strikes = 6;                 // 直接进软接管分支
    pd._dr_blank_soft_at = 0;
    pd._dr_blank_soft_next = 0;

    // ① 未到点：tick 不派发、自排复查定时器；测试桩立即触发定时器（忽略
    //    延时），回调自带到点复查判未到点 → 空转，不死循环。
    r._dr_arm_blank_sweep();
    while (timers.length) timers.shift().fn();
    eq('未到点：不派发软接管', r.render_calls.length, 0);
    eq('未到点：复查定时器自清', pd._dr_blank_soft_check, null);

    // ② 复查定时器排程后，时间推进越过到点，定时器再触发 → 重新武装补扫 → tick 派发。
    pd._dr_blank_strikes = 6;
    pd._dr_blank_soft_at = 0;
    pd._dr_blank_soft_next = 0;
    pd._dr_blank_soft_check = null;
    NOW = 1000;                                // elapsed 1000 < 30000 → 未到点
    r._dr_arm_blank_sweep();
    timers.shift().fn();                       // tick：未到点 → 排复查定时器
    ok('未到点：复查定时器已排程', pd._dr_blank_soft_check != null);
    NOW += 30000;                              // 推进越过到点
    const chk = timers.shift();                // 取出复查定时器
    chk && chk.fn();                           // 触发：到点 → 重新武装
    ok('到点：复查定时器重新武装补扫', r._dr_blank_sweep_timer != null);
    while (timers.length) timers.shift().fn(); // tick：到点 → 软接管派发
    eq('到点：软接管派发', r.render_calls.length, 1);
    // 可选链取字段：变异/回归下 render_calls 可能为空，直接 [0].force 会 TypeError
    // 崩掉整个 harness（同 assertBlankSweepForceCapped 的既有模式）。
    eq('软接管不 force', r.render_calls[0]?.force, false);
    NOW = 1000;
}

/* ═══════════ A. 可见页重试：早退只在「有内容或有写入者」时成立 ═══════════ */
console.log('=== A. 可见页重试 ===');

function makeScanReader(page) {
    const r = new Reader();
    r.is_open = true;
    r.active_page_index = 0;
    r._open_prerender_locked = false;
    r._cache_ready = true;
    r._page_rotation = 0;
    r._pending_first_render = false;
    r._dr_tile_init_draining = false;
    r._dom_virtualize = () => false;
    r._get_page_base_width = () => 800;
    r._ensure_page_runtime_dom = () => {};
    r._resize_page_layout = () => {};
    r._init_page_tiles = () => {};
    r._update_overlay_size = () => {};
    r._dr_defer_tile_init = () => {};
    r._dr_flipping_rapidly = () => false;
    r._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: 1 });
    r.paused = false;
    r._dr_renders_paused = () => r.paused;
    r.render_calls = [];
    r._render_pdf_page_direct = (i, force, pre, ph) => r.render_calls.push({ i, force, pre, ph });
    r.page_manager = { pages_list: [page] };
    return r;
}

/** 空白页 + 一次被跳过的渲染 → 手势结束后必须重新驱动 */
function assertRetryAfterSkippedRender() {
    const pd = makePage();
    const r = makeScanReader(pd);
    r.paused = true;
    r._on_page_visible(0);                    // 占位分支发起一次
    eq('占位分支发起渲染', r.render_calls.length, 1);
    pd.pdf_render_promise = null;             // 结果丢失：无内容、无承诺、无挂起
    pd.pdf_render_css_width = 0;
    pd.pdf_canvas = null;
    r.paused = false;                         // 手势结束的恢复补扫
    r._on_page_visible(0);
    eq('空白可见页必须重新驱动渲染', r.render_calls.length, 2);
}

/** 0.5x 占位已完成，同 key 下也必须升清 */
function assertPlaceholderUpgrades() {
    const pd = makePage({ pdf_render_css_width: 800, pdf_render_dpr: 0.5,
        pdf_canvas: makeCanvas() });
    const r = makeScanReader(pd);
    r._on_page_visible(0);                    // 第一次：写下 _vis_key
    r._on_page_visible(0);                    // 第二次：同 key，但密度不达标
    eq('0.5x 占位必须继续升清', r.render_calls.length, 2);
}

/** 翻页到未渲染页：先低清占位（不等手势门），提交后由收敛检查升清 */
function assertFlipShowsQuickPreview() {
    const pd = makePage({ pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0 });
    const r = makeScanReader(pd);
    r.paused = false;                        // 程序化翻页不续期渲染暂停
    r._dr_flip_target = 0;                   // _scroll_to_page 期间等于落点页
    r._dr_placeholder_done = false;
    r._dr_has_pending_commit = () => false;
    r._render_pdf_page_direct = (i, force, pre, ph) => {
        r.render_calls.push({ i, force, pre, ph });
        pd.pdf_render_promise = {};          // 真实路径同步写下在途承诺
    };
    r._on_page_visible(0);
    eq('翻页到未渲染页先发低清占位', r.render_calls.length, 1);
    eq('占位渲染带 is_placeholder', r.render_calls[0]?.ph, true);
    r._on_page_visible(0);
    eq('占位只发一次（在途承诺挡住重复）', r.render_calls.length, 1);
}

/** 不是翻页、也不在暂停期：不发多余占位 */
function assertNoPlaceholderWhenIdle() {
    const pd = makePage({ pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0 });
    const r = makeScanReader(pd);
    r.paused = false;
    r._dr_flip_target = -1;
    r._dr_placeholder_done = false;
    r._dr_has_pending_commit = () => false;
    r._on_page_visible(0);
    eq('非翻页非手势不发占位', r.render_calls.length, 1);
    eq('直接请求真实渲染', r.render_calls[0]?.ph, undefined);
}

/** 停手后空白页补扫：空白可见页强制重渲一次，有在途承诺后不重复 */
function assertBlankSweepRecoversVisiblePage() {
    timers.length = 0;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r.is_open = true;
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r._render_pdf_page_direct = (i, force) => {
        r.render_calls.push({ i, force });
        // 真实路径会同步写下在途承诺，并在 worker 里留下可查询的请求。
        pd.pdf_render_promise = {};
        pd._dr_render_worker_active = true;
    };
    r._dr_arm_blank_sweep();
    eq('补扫已排程', timers.length, 1);
    timers.shift().fn();
    eq('空白可见页被强制重渲', r.render_calls.length, 1);
    eq('补扫用 force', r.render_calls[0]?.force, true);
    timers.shift()?.fn();
    eq('有在途承诺后不重复强渲', r.render_calls.length, 1);
}

/** 承诺挂着却没有任何真实任务：第二轮必须 force 接管，而不是永远等 */
function assertBlankSweepTakesOverStuckRender() {
    timers.length = 0;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r.is_open = true;
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r._render_pdf_page_direct = (i, force) => {
        r.render_calls.push({ i, force });
        pd.pdf_render_promise = {};          // 没有 task、没有 worker 请求的承诺
        pd.pdf_render_started_at = performance.now() - 5000;  // 挂了很久
        pd._dr_render_worker_active = false;
    };
    r._dr_arm_blank_sweep();
    timers.shift().fn();
    eq('第一轮先给写入者时间', r.render_calls.length, 1);
    timers.shift().fn();
    eq('第二轮接管卡死的承诺', r.render_calls.length, 2);
}

/** 刚发起的渲染不能被 force 掐死（慢页会永远画不完） */
function assertBlankSweepSparesYoungRender() {
    timers.length = 0;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r.is_open = true;
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r._render_pdf_page_direct = () => {
        r.render_calls.push({});
        pd.pdf_render_promise = {};
        pd.pdf_render_started_at = performance.now();   // 刚刚发起
        pd._dr_render_worker_active = false;
    };
    r._dr_arm_blank_sweep();
    timers.shift().fn();
    eq('先强制一次', r.render_calls.length, 1);
    timers.shift().fn();
    eq('年轻渲染不被再次掐死', r.render_calls.length, 1);
}

/** 同一页 3 秒内只 force 一次（force 会取消上一次） */
function assertBlankSweepForceThrottled() {
    timers.length = 0;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r.is_open = true;
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r._render_pdf_page_direct = () => r.render_calls.push({});  // 不产生 promise
    r._dr_arm_blank_sweep();
    timers.shift().fn();
    eq('第一轮 force', r.render_calls.length, 1);
    timers.shift().fn();
    eq('3 秒内不重复 force', r.render_calls.length, 1);
}

/** 同一页同一参数下反复 force 仍不成图：到上限必须停手（真机曾每 3 秒刷屏数分钟） */
function assertBlankSweepForceCapped() {
    timers.length = 0;
    NOW = 1000;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r.is_open = true;
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r._render_pdf_page_direct = (i, force) => r.render_calls.push({ i, force });  // 永不产生内容/承诺
    const run = () => {
        NOW += 3000;                        // 越过 3 秒节流
        r._dr_arm_blank_sweep();
        while (timers.length) timers.shift().fn();
    };
    for (let i = 0; i < 8; i++) run();
    eq('同一页反复强制重渲有上限', r.render_calls.length, 5);
    pd._vis_key = 'new-key';                 // 参数变化 = 一次新的、有意义的尝试
    run();
    eq('参数变化后重新允许', r.render_calls.length, 6);
    // 用尽之后不能永久停手（那就是「这页永远白，直到缩放/离场」）：
    // 每 30 秒一次**不取消**的软接管。
    pd._dr_blank_strikes = 6;
    pd._dr_blank_soft_at = 0;
    NOW += 30000;
    r._dr_arm_blank_sweep();
    while (timers.length) timers.shift().fn();
    eq('30 秒后软接管再试一次', r.render_calls.length, 7);
    // 显式断言调用存在后再取字段：上一条若不足 7 次，这里给出清楚的失败，
    // 而不是 TypeError 把整个 harness 打断在半个状态里。
    ok('软接管确实发起了一次渲染', r.render_calls.length >= 7, `calls=${r.render_calls.length}`);
    eq('软接管不 force（不取消旧任务）', r.render_calls[6]?.force, false);
    // 软接管间隔指数退避（2026-12 卡死事故 F2）：首次 30s 后间隔翻倍到 60s。
    // 尝试次数仍无界（不能永久停手），但持久失败不再每 30s 烧一次渲染。
    NOW += 30000;
    r._dr_arm_blank_sweep();
    while (timers.length) timers.shift().fn();
    eq('软接管退避：60s 间隔内不再重试', r.render_calls.length, 7);
    NOW += 30000;
    r._dr_arm_blank_sweep();
    while (timers.length) timers.shift().fn();
    eq('软接管退避：满 60s 再次接管', r.render_calls.length, 8);
    eq('软接管退避：间隔继续翻倍', pd._dr_blank_soft_next, 120000);
    NOW = 1000;
}

/** 运动中不补扫，停手后再补 */
function assertBlankSweepWaitsForMotion() {
    timers.length = 0;
    const pd = makePage({ pdf_canvas: null, _dr_bmp_active: false });
    const r = makeScanReader(pd);
    r.is_open = true;
    r._deferred_commits = new Map();
    r._dr_blank_sweep_timer = null;
    r.motion = true;
    r._dr_motion_active = () => r.motion;
    r._render_pdf_page_direct = (i, force) => r.render_calls.push({ i, force });
    r._dr_arm_blank_sweep();
    timers.shift().fn();
    eq('运动中不补扫', r.render_calls.length, 0);
    eq('运动中重新排程', timers.length, 1);
    r.motion = false;
    timers.shift().fn();
    eq('停手后补扫', r.render_calls.length, 1);
}

/** 挂起提交被上限丢弃后必须重试 */
function assertRetryAfterDeferredEvicted() {
    const pd = makePage();
    const r = makeScanReader(pd);
    r._on_page_visible(0);
    eq('基准扫描驱动一次渲染', r.render_calls.length, 1);

    const job = { page_index: 0, page_data: pd, source: new ProbeBitmap(), src_w: 3000, src_h: 3000,
        css_w: 800, target_dpr: 1, my_seq: 1, is_prerender: false, cacheable: true, is_placeholder: false };
    r._deferred_commits.set(0, job);
    pd._dr_commit_pending = true;
    r._bitmap_cache_put = () => {};
    r._dr_discard_commit_job(job);             // 字节上限丢弃的终态
    r._deferred_commits.delete(0);
    r._on_page_visible(0);
    eq('挂起被丢弃后必须重新驱动渲染', r.render_calls.length, 2);
}

/** 有内容 / 在途 / 挂起：保持幂等，不制造重复渲染 */
function assertNoDuplicateWork() {
    const mk = () => {
        const pd = makePage();
        const r = makeScanReader(pd);
        r._on_page_visible(0);
        return { r, pd, base: r.render_calls.length };
    };
    {
        const { r, pd, base } = mk();
        pd.pdf_canvas = makeCanvas();
        pd.pdf_render_css_width = 800;
        pd.pdf_render_dpr = 1;
        r._on_page_visible(0);
        eq('已有达标内容不重复渲染', r.render_calls.length, base);
    }
    {
        const { r, pd, base } = mk();
        pd.pdf_render_promise = Promise.resolve();
        r._on_page_visible(0);
        eq('在途页不重复渲染', r.render_calls.length, base);
    }
    {
        const { r, pd, base } = mk();
        r._deferred_commits.set(0, { page_data: pd });
        r._on_page_visible(0);
        eq('挂起提交的页不重复渲染', r.render_calls.length, base);
    }
    {
        // 有画布引用但尺寸为 0，painted 还是残留的 true：旧判据只看
        // 「画布存在 + painted !== false」就早退，这一页永远不再重渲染。
        const { r, pd, base } = mk();
        pd.pdf_canvas = makeCanvas(0, 0);
        pd._dr_canvas_painted = true;
        pd.pdf_render_css_width = 800;
        pd.pdf_render_dpr = 1;
        r._on_page_visible(0);
        ok('0x0 画布不算有内容（不得早退）', r.render_calls.length > base);
    }
    {
        // 在途渲染存在但参数快照缺失：不得 force。force 会取消这条渲染，
        // 每次扫描都判 need_sharp 就是「每帧取消一次、永远画不完」。
        // 必须在首次可见之前设好 promise：已可见且有承诺时早退，根本走不到判定。
        const pd = makePage();
        const r = makeScanReader(pd);
        pd.pdf_render_promise = Promise.resolve();
        pd.pdf_render_inflight = null;
        pd.pdf_render_css_width = 0;
        pd.pdf_render_dpr = 0;
        r._on_page_visible(0);
        const last = r.render_calls[r.render_calls.length - 1];
        eq('在途但快照缺失时不 force', last?.force, false);
    }
}
assertRetryAfterSkippedRender();
assertPlaceholderUpgrades();
assertFlipShowsQuickPreview();
assertNoPlaceholderWhenIdle();
assertBlankSweepRecoversVisiblePage();
assertBlankSweepTakesOverStuckRender();
assertBlankSweepSparesYoungRender();
assertBlankSweepForceThrottled();
assertBlankSweepForceCapped();
assertBlankSweepWaitsForMotion();
assertRetryAfterDeferredEvicted();
assertNoDuplicateWork();

/* ═══════════ A4. 预渲染在闸门等待期间的状态复查 ═══════════ */
// 闸门一次只放一页（4K 下前一页可达数百 ms），等待期间页可能已进入视口、
// 已有在途承诺、已达标、被虚拟化或滚出挂载窗口。不复查就会以
// is_prerender=true 进入渲染入口：把可见页的代次前移（它的结果被判过期丢弃），
// 或用邻页密度覆盖刚画好的活动页，表现为闪一下变糊 / 停在空白。
console.log('\n=== A4. 预渲染等闸门期间复查 ===');
async function assertPrerenderRechecksAfterGate() {
    const mk = () => {
        const pd = makePage({ is_visible: false });
        const r = new Reader();
        r.is_open = true;
        r.page_manager = { pages_list: [pd] };
        r.virtual = false;
        r._dom_virtualize = () => r.virtual;
        r.mountWindow = true;
        r._in_mount_window = () => r.mountWindow;
        r._mount_allowed_offscreen = () => true;
        r.adequate = false;
        r._prerender_already_adequate = () => r.adequate;
        r._ensure_page_element = () => null;
        r._ensure_page_runtime_dom = () => {};
        r.calls = [];
        r._render_pdf_page_direct = (...a) => { r.calls.push(a); return Promise.resolve(); };
        return { r, pd };
    };
    const run = async (during) => {
        const { r, pd } = mk();
        const held = await r._dr_prerender_acquire();   // 占住闸门
        const p = r._prerender_page(0);                 // 挂在闸门上
        during({ r, pd });
        r._dr_prerender_release(held);                  // 放行
        await p;
        return { r, pd };
    };
    {
        const { r } = await run(() => {});
        eq('闸门放行后正常预渲染', r.calls.length, 1);
        eq('预渲染以 is_prerender 进入渲染入口', r.calls[0]?.[2], true);
        eq('闸门用完即归还', r._dr_prerender_gate.busy, false);
    }
    {
        const { r } = await run(({ pd }) => { pd.is_visible = true; });
        eq('等闸门期间变可见：不再预渲染', r.calls.length, 0);
        eq('变可见后闸门仍归还', r._dr_prerender_gate.busy, false);
    }
    {
        const { r } = await run(({ pd }) => { pd.pdf_render_promise = Promise.resolve(); });
        eq('等闸门期间已有在途承诺：不再预渲染', r.calls.length, 0);
    }
    {
        const { r } = await run(({ r: rr }) => { rr.adequate = true; });
        eq('等闸门期间已达标：不再预渲染', r.calls.length, 0);
    }
    {
        const { r } = await run(({ pd }) => { pd.is_virtualized = true; });
        eq('等闸门期间被虚拟化：不再预渲染', r.calls.length, 0);
    }
    {
        const { r } = await run(({ r: rr }) => { rr.virtual = true; rr.mountWindow = false; });
        eq('等闸门期间滚出挂载窗口：不再预渲染', r.calls.length, 0);
    }
}
await assertPrerenderRechecksAfterGate();

/* ═══════════ B. 离场留档的异步快照 ═══════════ */
console.log('\n=== B. 离场留档 ===');

function makeArchiveReader(pd) {
    const r = new Reader();
    r.is_open = true;
    r.page_manager = { pages_list: [pd] };
    r._dr_renders_paused = () => false;
    r._dr_flip_anim_timer = null;
    r._bitmap_cache_peek = () => null;
    r.puts = [];
    r._bitmap_cache_put = (...a) => r.puts.push(a);
    r._gpu_cleanup_delay_ms = 800;
    r._dr_cancel_page_deferred_commit = () => false;
    r._release_display_canvas = () => {};
    return r;
}
function armSnapshot() {
    let resolveCb = null;
    createImageBitmapImpl = () => ({ then(cb) { resolveCb = cb; return { catch() {} }; } });
    return (bm) => resolveCb(bm);
}
const archivedPage = () => makePage({
    pdf_canvas: { width: 800, height: 1132 },
    pdf_render_css_width: 800, pdf_render_dpr: 1, pdf_render_seq: 7,
});

{
    const pd = archivedPage();
    const r = makeArchiveReader(pd);
    const settle = armSnapshot();
    r._on_page_hidden(0);
    ok('离场后守卫清零（前置）', pd.pdf_render_css_width === 0 && pd.pdf_canvas === null);
    settle(new ProbeBitmap(800, 1132));
    eq('离场留档入缓存（翻回零栅格化）', r.puts.length, 1);
}
{
    const pd = archivedPage();
    const r = makeArchiveReader(pd);
    const settle = armSnapshot();
    r._on_page_hidden(0);
    pd.pdf_render_seq = 8;                    // 回视后已启动新渲染
    settle(new ProbeBitmap(800, 1132));
    eq('旧快照不得覆盖新位图', r.puts.length, 0);
}
{
    const pd = archivedPage();
    const r = makeArchiveReader(pd);
    const settle = armSnapshot();
    r._on_page_hidden(0);
    r.page_manager = { pages_list: [makePage()] };  // 换文档
    settle(new ProbeBitmap(800, 1132));
    eq('跨文档快照不得入缓存', r.puts.length, 0);
}

/* ═══════════ C. 翻页动画的 hidden 差集 ═══════════ */
console.log('\n=== C. 翻页动画 ===');
function extractHiddenBlock() {
    const a = SRC.indexOf('const prev_visible = this._dr_prev_visible;');
    if (a < 0) return null;
    // 止点必须是 else 分支末尾的「赋值 + 闭合」组合：if 分支里也有一处
    // `= cur_visible;`（原地合并），只找赋值会把块截在 if 分支内部，
    // 差集与收敛就根本没被提取，断言却在「看似通过」的并集分支上。
    const tail = 'this._dr_prev_visible = cur_visible;\n        }';
    const b = SRC.indexOf(tail, a);
    if (b < 0) return null;
    return new Function('return function(cur_visible) {\n'
        + SRC.slice(a, b + tail.length) + '\n};')();
}
const hiddenBlock = extractHiddenBlock();
ok('抠出 hidden 差集块', typeof hiddenBlock === 'function');
if (typeof hiddenBlock !== 'function') process.exitCode = 1;
else {
    const mk = () => {
        const r = new Reader();
        r._dr_prev_visible = null;
        r.hidden = [];
        r._on_page_hidden = (i) => r.hidden.push(i);
        r._dr_enable_smooth_transform = () => {};
        r._dr_schedule_disable_smooth_transform = () => {};
        r._dr_flip_anim_ms = 360;
        r._zoom_wrapper = { style: {}, classList: { add() {}, remove() {} } };
        return r;
    };
    {
        const r = mk();
        hiddenBlock.call(r, new Set([0]));
        r._dr_flip_animate_start();
        const unionRef = r._dr_prev_visible;
        hiddenBlock.call(r, new Set([3]));
        eq('动画中不回收起点可见页', r.hidden.length, 0);
        eq('并集保留旧页', [...r._dr_prev_visible].sort((a, b) => a - b).join(), '0,3');
        // 原地合并：每帧 new Set([...old, ...new]) 在连点/缩放下是 O(n) 复制，
        // 而集合只增不减。内容不变的前提下复用同一个 Set。
        ok('并集原地合并（不重复分配）', r._dr_prev_visible === unionRef);
        r._dr_flip_animate_cancel();
        hiddenBlock.call(r, new Set([3]));
        eq('动画结束/取消后差集回收', r.hidden.join(), '0');
        hiddenBlock.call(r, new Set([3]));
        eq('不重复回收', r.hidden.length, 1);
        eq('并集收敛', [...r._dr_prev_visible].join(), '3');
    }
    {
        const r = mk();
        hiddenBlock.call(r, new Set([1]));
        r._dr_flip_animate_start();
        hiddenBlock.call(r, new Set([2]));
        hiddenBlock.call(r, new Set([1]));
        r._dr_flip_animate_cancel();
        hiddenBlock.call(r, new Set([1]));
        eq('回到先前经过的页不被回收', r.hidden.join(), '2');
    }
}

/* ═══════════ D. 缓存压力 ═══════════ */
console.log('\n=== D. 缓存压力 ===');
{
    const r = new Reader();
    const pages = [makePage({ index: 0 }), makePage({ index: 1 }), makePage({ index: 2 })];
    pages[0].is_visible = true;
    pages[1].is_visible = false;
    pages[2].is_visible = false;
    r.page_manager = { pages_list: pages };
    r.active_page_index = 0;
    r._bitmap_cache_max_bytes = 1000;
    r._bitmap_cache_max_entries = 10;
    r._enforce_canvas_budget = () => {};
    r._canvas_budget_last_at = 0;

    const b1 = new ProbeBitmap();
    r._bitmap_cache_put(0, new ProbeBitmap(), 800, 1, 10, 10);
    r._bitmap_cache_put(1, b1, 800, 1, 10, 10);
    r._bitmap_cache_put(2, new ProbeBitmap(), 800, 1, 10, 10);
    ok('可见页条目保留', r._page_bitmap_cache.has(0));
    ok('离屏旧条目被驱逐', !r._page_bitmap_cache.has(1));
    ok('被驱逐位图已 close', b1.closed === true);
    eq('字节记账守恒', r._bitmap_cache_bytes,
        [...r._page_bitmap_cache.values()].reduce((a, e) => a + e.bytes, 0));

    const r2 = new Reader();
    const q = [makePage({ index: 0 }), makePage({ index: 1 }), makePage({ index: 2 })];
    q.forEach((p) => { p.is_visible = false; });
    r2.page_manager = { pages_list: q };
    r2.active_page_index = 0;
    r2._bitmap_cache_max_bytes = 1000;
    r2._bitmap_cache_max_entries = 10;
    r2._enforce_canvas_budget = () => {};
    r2._canvas_budget_last_at = 0;
    r2._bitmap_cache_put(0, new ProbeBitmap(), 800, 1, 10, 10);
    r2._bitmap_cache_put(1, new ProbeBitmap(), 800, 1, 10, 10);
    const ph = new ProbeBitmap();
    r2._bitmap_cache_put(2, ph, 800, 0.5, 10, 10, true);
    r2._bitmap_cache_put(0, new ProbeBitmap(), 800, 1, 10, 10);
    ok('占位条目优先驱逐', !r2._page_bitmap_cache.has(2) && r2._page_bitmap_cache.has(1));
    ok('占位位图已 close', ph.closed === true);
}

/* ═══════════ E. 画布池记账 ═══════════ */
console.log('\n=== E. 画布池 ===');
{
    const r = new Reader();
    r._display_canvas_pool_max_bytes = 10_000_000;
    r._display_canvas_pool_max_count = 4;
    const sum = () => r._display_canvas_pool.reduce((a, c) => a + c.width * c.height * 4, 0);
    const a = r._acquire_display_canvas(100, 100);
    const b = r._acquire_display_canvas(100, 100);
    r._release_display_canvas(a);
    r._release_display_canvas(b);
    eq('池字节 = 逐块求和', r._display_canvas_pool_bytes, sum());
    const c = r._acquire_display_canvas(100, 100);
    eq('取用后仍守恒', r._display_canvas_pool_bytes, sum());
    r._release_display_canvas(c);
    const before = r._display_canvas_pool.length;
    r._release_display_canvas({ width: 0, height: 0, __pooled: false });
    eq('零尺寸画布不入池', r._display_canvas_pool.length, before);
    for (let i = 0; i < 8; i++) r._release_display_canvas({ width: 50, height: 50, __pooled: false });
    eq('数量封顶后仍守恒', r._display_canvas_pool_bytes, sum());
}

/* ═══════════ F. worker 取消/失败 ═══════════ */
console.log('\n=== F. worker 取消/失败 ===');
const cancelledError = () => { const e = new Error('cancelled'); e.name = 'RenderingCancelledException'; return e; };
function makeRenderReader(behaviour) {
    const r = new Reader();
    r.is_open = true;
    r._hybrid = null;
    r._dr_renders_paused = () => false;
    r._pending_first_render = false;
    r._render_in_flight = 0;
    r._RENDER_MAX = 2;
    r.failures = [];
    r.fallbacks = [];
    r._handle_render_failure = (i) => r.failures.push(i);
    r._note_render_fallback = (reason) => r.fallbacks.push(reason);
    r._bitmap_cache_get = () => null;
    r._bitmap_cache_peek = () => null;
    r._acquire_display_canvas = () => ({ width: 800, height: 1132, style: {}, parentNode: null,
        getContext: () => ({ setTransform() {}, drawImage() {} }) });
    r._release_display_canvas = () => {};
    r._create_pdf_page_layers = () => {};
    r._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: 1 });
    r._get_page_aspect = () => 800 / 1132;
    r._get_page_base_width = () => 800;
    r._invalidate_page_positions = () => {};
    r._open_prerender_locked = false;
    r._pdf_page_cache = new Map();
    r._pdf_page_cache_evict = () => {};
    r._render_host = {
        available: true,
        ensure_document: async () => true,
        render: async () => { throw behaviour(); },
        cancel_render() {},
    };
    r._ensure_render_host = async () => r._render_host;
    r._get_active_folder = () => ({
        pdfDoc: { getPage: async () => { throw new Error('main path unavailable'); } },
    });
    const pd = makePage({ pdf_canvas: { width: 800, height: 1132, style: {}, parentNode: null,
        getContext: () => ({ setTransform() {}, drawImage() {} }) } });
    r.page_manager = { pages_list: [pd] };
    r.active_page_index = 0;
    return { r, pd };
}
{
    const { r, pd } = makeRenderReader(cancelledError);
    await r._render_pdf_page_direct(0);
    eq('取消不触发失败恢复', r.failures.length, 0);
    eq('取消后承诺清零', pd.pdf_render_promise, null);
    eq('取消后在途快照清零', pd.pdf_render_inflight, null);
    eq('取消后 worker 标志清零', pd._dr_render_worker_active, false);
    eq('取消后并发计数归还', r._render_in_flight, 0);
}
{
    const { r, pd } = makeRenderReader(() => new Error('render blew up'));
    await r._render_pdf_page_direct(0);
    eq('失败交给恢复路径', r.failures.join(), '0');
    eq('失败后承诺清零', pd.pdf_render_promise, null);
    eq('失败后并发计数归还', r._render_in_flight, 0);
}

/* ═══════════ F3. 永不落地的外部等待 ═══════════ */
// 渲染线程不回复 / pdf.js 任务永不结束：await 永不返回 → finally 永不执行 →
// _render_in_flight 永不归还。几个之后整份文档都排在闸门前（真机日志：
// inflight 3 = cap 3，补扫反复接管同一页）。有界等待让这一次放弃并归还计数。
console.log('\n=== F3. 有界等待 ===');
// 本 harness 的 setTimeout 是手动推进的假定时器：等代码走到 await 后，
// 显式触发那条超时定时器。
const tickMicrotasks = async (n = 10) => { for (let i = 0; i < n; i++) await Promise.resolve(); };
{
    const { r, pd } = makeRenderReader(() => cancelledError());
    r._render_wait_max_ms = 20;
    let cancelled = 0;
    r._render_host.render = () => new Promise(() => {});   // 永不落地
    r._render_host.cancel_render = () => { cancelled++; };
    const p = r._render_pdf_page_direct(0);
    await tickMicrotasks(40);
    eq('等待期间登记了阶段', pd._dr_render_stage, 'worker-render');
    // 先把结算处理器挂上，再触发超时定时器：定时器回调若同步抛错，p 也不会
    // 变成无人认领的拒绝（Node 会把它升级成进程级 uncaught，堆栈指到下一个 await）。
    // 同时保留拒绝原因，失败时把诊断打出来，而不是只看到 pending/rejected 两个字。
    let outcome = 'pending';
    let outcomeErr = null;
    p.then(() => { outcome = 'done'; }, (e) => { outcome = 'rejected'; outcomeErr = e; });
    const t = timers.find((x) => x.ms === 20);
    ok('等待注册了超时定时器', !!t);
    if (t) {
        clearTimeoutFn(t.id);
        t.fn();                                        // 触发超时
    }
    // 之后全是微任务：多推进几轮即可确定性地看到结局（不依赖真实定时器）。
    await tickMicrotasks(40);
    ok('永不落地的请求最终被放弃', outcome !== 'pending',
        `outcome=${outcome} err=${outcomeErr?.name || ''}:${outcomeErr?.message || ''}`);
    eq('超时后并发计数归还', r._render_in_flight, 0);
    eq('超时后承诺清零', pd.pdf_render_promise, null);
    ok('超时后尽力取消宿主请求', cancelled >= 1);
    eq('阶段标记收尾', pd._dr_render_stage, 'done');
}
{
    const r = new Reader();
    const before = timers.length;
    eq('正常完成的等待不受影响', await r._await_bounded(Promise.resolve(7), 1000, 'probe'), 7);
    eq('正常完成后不残留定时器', timers.length, before);
    let err = null;
    const hung = r._await_bounded(new Promise(() => {}), 5, 'probe');
    await tickMicrotasks();
    const t = timers.find((x) => x.ms === 5);
    ok('超时等待注册了定时器', !!t);
    clearTimeoutFn(t.id);
    t.fn();
    await hung.catch((e) => { err = e; });
    eq('永不落地的等待超时', err?.name, 'RenderTimeoutError');
}

/* ═══════════ F2. 渲染槽位焊死时的逃生 ═══════════ */
// 并发计数只在每个渲染的 finally 里归还：一个在途渲染永不落地（渲染线程
// 无响应 / 旧 promise 卡死），计数就永远停在上限，此后整份文档每一页都排在
// 闸门前 → 整屏空白，且没有任何页面失败可重试。上限是性能参数，放行只多跑
// 一个栅格化；死等的代价是全部页面。
console.log('\n=== F2. 渲染槽位逃生 ===');
{
    NOW = 1000;
    rafs.length = 0;
    const { r } = makeRenderReader(() => cancelledError());
    r._render_in_flight = 99;                    // 槽位焊死：永远 >= 上限
    r.diags = [];
    r._dr_diag = (tag) => r.diags.push(tag);
    const escapes = () => r.diags.filter((t) => t === 'render-slot-wedge').length;
    const frame = async () => {
        const cb = rafs.shift();
        if (cb) cb();
        for (let i = 0; i < 5; i++) await Promise.resolve();
    };
    let rendered = 0;
    r._render_host.render = async () => { rendered++; throw cancelledError(); };
    r._render_pdf_page_direct(0);                // 不 await：它可能永远等下去
    for (let i = 0; i < 10; i++) await frame();
    eq('未到逃生上限前继续等待', rendered, 0);
    NOW += 8000;                                 // 超过槽位等待上限
    for (let i = 0; i < 5 && rendered === 0; i++) await frame();
    eq('槽位长时间不释放：放行本页渲染', rendered, 1);
    eq('逃生被记录', escapes(), 1);
    // 同一窗口里的第二个等待者不能一起冲出（峰值会放大数倍）：
    // 两个等待者同帧起跑、同时等够上限，只有一个拿到本次逃生名额。
    r._render_in_flight = 99;
    r._render_pdf_page_direct(0, true);
    r._render_pdf_page_direct(0, true);
    for (let i = 0; i < 3; i++) await frame();     // 让两个等待者都进入等待循环
    NOW += 8000;
    for (let i = 0; i < 6; i++) await frame();
    eq('同一窗口内只放行一个', escapes(), 2);
    NOW += 8000;                                 // 频率窗口过去
    for (let i = 0; i < 6; i++) await frame();
    eq('下一个窗口再放行一个', escapes(), 3);
    NOW = 1000;
}

/* ═══════════ G. 关文档再开：闸门代号 ═══════════ */
console.log('\n=== G. 预渲染闸门 ===');
{
    const r = new Reader();
    const g0 = await r._dr_prerender_acquire();
    eq('首个持有者代号', g0, 0);
    let rejected = null;
    r._dr_prerender_acquire().catch((e) => { rejected = e; });
    r._dr_prerender_reset();
    await Promise.resolve();
    ok('等待者按取消语义被拒绝', rejected?.name === 'RenderingCancelledException');
    eq('reset 后闸门复位', r._dr_prerender_gate.busy, false);
    r._dr_prerender_release(g0);
    const g1 = await r._dr_prerender_acquire();
    eq('下一次获取立即成功', g1, 1);
    r._dr_prerender_release(g0);               // 旧持有者的迟到释放
    eq('迟到释放不影响新持有者', r._dr_prerender_gate.busy, true);
    r._dr_prerender_release(g1);
    eq('正常释放归还闸门', r._dr_prerender_gate.busy, false);
}

/* ═══════════ H. 文档切换隔离（viewKeepAlive 不经过 close） ═══════════ */
console.log('\n=== H. 文档切换隔离 ===');
{
    const r = new Reader();
    const pmA = { pages_list: [makePage({ index: 0 })] };
    r.page_manager = pmA;
    r.active_page_index = 0;
    r._bitmap_cache_max_bytes = 1e9;
    r._bitmap_cache_max_entries = 10;
    r._enforce_canvas_budget = () => {};
    r._canvas_budget_last_at = 0;

    r._bitmap_cache_put(0, new ProbeBitmap(), 800, 1, 10, 10);
    ok('切换前可命中（前置）', r._bitmap_cache_get(0, 800, 1) !== null);

    r.page_manager = { pages_list: [makePage({ index: 0 })] };
    eq('切到新文档后精确命中作废', r._bitmap_cache_get(0, 800, 1), null);
    eq('切到新文档后宽松命中作废', r._bitmap_cache_peek(0, 800), null);

    r.page_manager = pmA;    // _restore_tab_view 恢复同一个 page_manager 对象
    ok('切回旧文档缓存仍可用', r._bitmap_cache_get(0, 800, 1) !== null);

    // 挂起提交归属：跨文档只释放，当前文档才入缓存
    const pdB = makePage({ index: 0, _dr_commit_pending: true });
    r.page_manager = { pages_list: [pdB] };
    r.puts = [];
    r._bitmap_cache_put = (...a) => r.puts.push(a[0]);
    const pdA = makePage({ index: 0, _dr_commit_pending: true });
    const stale = new ProbeBitmap();
    r._deferred_commits.set(0, { page_index: 0, page_data: pdA, source: stale,
        src_w: 10, src_h: 10, css_w: 800, target_dpr: 1, cacheable: true, is_placeholder: false });
    r._dr_cancel_page_deferred_commit(0);
    eq('跨文档挂起提交不入缓存', r.puts.length, 0);
    ok('跨文档位图已释放', stale.closed === true);

    const fresh = new ProbeBitmap();
    r._deferred_commits.set(0, { page_index: 0, page_data: pdB, source: fresh,
        src_w: 10, src_h: 10, css_w: 800, target_dpr: 1, cacheable: true, is_placeholder: false });
    r._dr_cancel_page_deferred_commit(0);
    eq('当前文档挂起提交入缓存', r.puts.join(), '0');

    // PDFPage LRU 同样是实例级、按页码索引的：标签切走时必须清空
    const r2 = new Reader();
    r2.page_manager = { pages_list: [makePage()] };
    r2._pdf_page_cache_max = 12;
    const pageA = { cleanup() {}, tag: 'A' };
    r2._pdf_page_cache_put(0, pageA);
    ok('切换前 PDFPage 可命中（前置）', r2._pdf_page_cache_get(0) === pageA);
    r2._sever_active_refs();
    ok('切换后 PDFPage 命中作废', !r2._pdf_page_cache_get(0));
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
