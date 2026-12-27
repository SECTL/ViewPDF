/**
 * flip-perf.mjs —— 翻页卡顿修复的执行型守卫（对应 2026-11-21 的两项改动）
 *
 * 静态正则看不出「期望参数在哪个分支算出」「节流门先于仍谁占槽」这类控制流问题。
 * 本文件把真实的 document_reader.js 装进 vm，直接执行：
 *   1. _pdf_desired_render_params：翻页目标页（_dr_flip_target）豁免运动期降密度，
 *      非目标页仍降到运动期上限；目标页参数在首个 await 前同步算出。
 *   2. _scroll_to_page：_dr_flip_target 有效至收尾扫描（P0-3）之后；异常路径同步复位。
 *   3. _pdf_commit_render_result：可见活动页的真实提交直通 48ms 全局节流；
 *      预渲染提交仍被节流；手势期挂起优先级不变。
 *
 * 用法：node tests/flip-perf.mjs
 */
import { read_loadable_reader_source } from './_reader-source.mjs';

const SRC = read_loadable_reader_source();

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) { ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want)); }

/* ─────────── 装载真实类 ─────────── */
function loadClass(window, perf, raf, setTimeoutFn) {
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('找不到 document_reader.js 类边界');
    const body = SRC.slice(start, end);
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
    return new Function('window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
        stubs + body + '\nreturn DocumentReaderManager;'
    )(window,
      { getElementById: () => null, createElement: () => ({ style: {}, appendChild() {}, getContext() { return {}; } }),
        addEventListener() {}, body: { appendChild() {} }, activeElement: null },
      perf, raf, () => {}, (fn) => raf(fn), setTimeoutFn, () => {},
      class ImageBitmap { constructor(w, h) { this.width = w; this.height = h; } close() {} },
      async () => ({}), { getItem: () => null }, () => ({}),
      function RO() {}, function IO() {}, console, function W() {});
}

const perf = { now: () => 1000 };
let rafSeq = 0;
const rafQueue = new Map();
const raf = (fn) => { const id = ++rafSeq; rafQueue.set(id, fn); return id; };
const timers = new Map();
let timerSeq = 0;
const setTimeoutFn = (fn, ms) => { const id = ++timerSeq; timers.set(id, fn); return id; };
const window = {
    state: { fileList: [] }, DRAW_CONFIG: {}, innerWidth: 1600, innerHeight: 900,
    ResolutionController: {
        mark_interaction() {},
        // scale=1 → 2x，经阶梯量化 + 2048 位图宽上限 → 1.25
        calc_tile_dpr: () => 2,
    },
};
const Reader = loadClass(window, perf, raf, setTimeoutFn);

/* ══════════ 1. 翻页目标豁免运动期降密度 ══════════ */
console.log('=== 1. _pdf_desired_render_params：翻页目标豁免 ===');
{
    const r = new Reader();
    r.dr_scale = 1;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_flip_recent_until = 2000;   // 连点窗口生效 → 运动期降密度激活
    r._DR_MOTION_DPR_MAX = 0.75;
    r.active_page_index = 0;
    const pd = {
        page_element: { style: { width: '1568px' } },
        page_width: 595, page_height: 842,
        pdf_render_css_width: 0, is_visible: true,
    };
    r.page_manager = { pages_list: [pd] };

    ok('前置：连点窗口确实激活了运动期降密度', r._pdf_motion_dpr_active() === true);
    r._dr_flip_target = 0;
    const asTarget = r._pdf_desired_render_params(0, pd, false);
    r._dr_flip_target = -1;
    const asPlain = r._pdf_desired_render_params(0, pd, false);
    eq('翻页目标 target_dpr 不降密度', asTarget.target_dpr, 1.25);
    eq('非目标页仍降到 0.75 上限', asPlain.target_dpr, 0.75);
    r._dr_flip_target = 0;
    r.active_page_index = 5;   // dist=5 仍在 ±10 窗口内 → 全量 DPR
    eq('窗口内（dist<=10）预渲染也按全量 DPR，翻页直接上屏',
        r._pdf_desired_render_params(0, pd, true).target_dpr, 1.25);
    r.active_page_index = 20;  // dist=20 超出窗口 → 1x 省资源
    eq('窗口外（dist>10）预渲染仍按 1x',
        r._pdf_desired_render_params(0, pd, true).target_dpr, 1);
    r._dr_flip_target = -1;
    r.active_page_index = 0;

    // 已有内容的页本来就不降密度：豁免不得改变它（避免误升档引起重渲染）
    pd.pdf_render_css_width = 1568; pd.pdf_render_dpr = 1.25;
    const withContent = r._pdf_desired_render_params(0, pd, false);
    eq('已有内容页不受影响', withContent.target_dpr, 1.25);
}

/* ══════════ 2. _scroll_to_page 的瞬时标记（P0-3：清除延后到收尾段） ══════════ */
console.log('\n=== 2. _scroll_to_page：_dr_flip_target 有效至收尾扫描之后 ===');
{
    const r = new Reader();
    r.is_open = true;
    r.dr_scale = 1;
    const pd = { page_element: {}, _cached_top: 100, _cached_h: 1000, tile_renderer: null };
    r.page_manager = { pages_list: [pd], current_index: 0, get_page_count: () => 1 };
    r._dom_virtualize = () => false;
    r._scroll_container = { clientHeight: 900, clientWidth: 1600 };
    r._zoom_wrapper = { style: {} };
    const seen = [];
    r._dr_apply_scale = () => { seen.push(r._dr_flip_target); };
    r._dr_note_flip = () => {};
    r._prerender_for_navigation = () => {};
    // 收尾段依赖的 mock：空瓦片集（P0-3 延后段的 _dr_refresh_tile_dpr）+ 扫描计数。
    // 顺序断言：扫描执行时记录 _dr_flip_target——目标页的渲染派发在首个 await 前
    // 同步算期望参数，clamp_motion 的豁免在扫描时刻必须仍生效（P0-3 硬约束，
    // 提前清除 = 目标页被钉 0.75x + 升清补扫双栅格化）。
    r._pages_with_tiles = new Set();
    let scans = 0;
    const seenAtScan = [];
    r._check_page_visibility = () => { scans++; seenAtScan.push(r._dr_flip_target); };

    await r._scroll_to_page(0);
    eq('apply_scale 期间标记为目标页', seen.join(','), '0');
    eq('同步段不清标记（P0-3：清除延后到收尾 rAF）', r._dr_flip_target, 0);
    // 排空收尾 rAF（快照 + 清空 + 逐个调用，同 annotate-pinch-blank-probe 的批处理）
    {
        const batch = [...rafQueue.values()];
        rafQueue.clear();
        for (const fn of batch) fn();
    }
    eq('收尾扫描执行一次', scans, 1);
    eq('收尾扫描执行时目标页豁免仍生效', seenAtScan.join(','), '0');
    eq('收尾扫描后标记已复位', r._dr_flip_target, -1);

    // 异常路径同样复位（残留会让后续滚动中的远页永久走全量 DPR）
    r._dr_apply_scale = () => { throw new Error('boom'); };
    let caught = false;
    try { await r._scroll_to_page(0); } catch (_) { caught = true; }
    ok('apply_scale 抛错时异常向外传播（不被吞掉）', caught);
    eq('异常路径也复位 _dr_flip_target', r._dr_flip_target, -1);
}

/* ══════════ 2b. _scroll_to_page：预渲染先于连点窗口（P0-3：两者移入收尾段） ══════════ */
// 执行真实 _prerender_for_navigation 的守卫：它第一行就是「连点期间不预渲染」。
// 若 _dr_note_flip 先跑，窗口在调用前几微秒刚立起，每次翻页都被自己挡掉。
// P0-3：预渲染/连点窗口经 _dr_finalize_navigation 延后到收尾 rAF——顺序约束不变，
// 故每次翻页后排空 rafQueue 再断言（M[8] 换序变异仍被本节抓到：换序 → note_flip
// 先立窗口 → 预渲染被挡 → cancels 停在 0）。
console.log('\n=== 2b. _scroll_to_page：预渲染看到的是上一轮翻页状态 ===');
{
    const r = new Reader();
    r.is_open = true;
    r.dr_scale = 1;
    r._prerender_enabled = true;
    r._dr_prev_visible = new Set();
    r._dr_nav_dir = 1;
    r._dr_flip_recent_until = 0;
    r._dr_flip_rapid_window_ms = 260;
    r._dr_flip_drain_timer = null;
    r._dr_arm_motion_upgrade = () => {};
    r._dr_drain_tile_init_queue = () => {};
    const pd = { page_element: {}, _cached_top: 100, _cached_h: 1000, tile_renderer: null };
    r.page_manager = { pages_list: [pd], current_index: 0, get_page_count: () => 1 };
    r._dom_virtualize = () => false;
    r._scroll_container = { clientHeight: 900, clientWidth: 1600 };
    r._zoom_wrapper = { style: {} };
    r._dr_apply_scale = () => {};
    // 收尾段依赖的 mock：空瓦片集 + 扫描 no-op（真实预渲染在收尾 rAF 里执行）。
    r._pages_with_tiles = new Set();
    r._check_page_visibility = () => {};
    const cancels = [];
    r._render_host = { cancel_queued_prerenders(keep) { cancels.push(keep.size); } };

    const drainRaf = () => {
        const batch = [...rafQueue.values()];
        rafQueue.clear();
        for (const fn of batch) fn();
    };

    await r._scroll_to_page(0);
    drainRaf();
    eq('首次翻页真的走到预渲染（连点窗口未开启）', cancels.length, 1);
    await r._scroll_to_page(0);
    drainRaf();
    eq('紧接着的第二翻被连点守卫挡下（窗口由第一翻开启）', cancels.length, 1);
}

/* ══════════ 3. 提交节流：活动页直通、预渲染仍被节流 ══════════ */
console.log('\n=== 3. _pdf_commit_render_result：活动页提交直通 ===');
// ImageBitmap instanceof 判定用的是 vm 工厂注入的类，故用同一个 ProbeBitmap 重新装载
{
    class ProbeBitmap { constructor() { this.width = 1960; this.height = 2774; } close() {} }
    // 重新装载，把 ImageBitmap 换成 ProbeBitmap
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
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
    const PReader = new Function('window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
        stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;'
    )(window,
      { getElementById: () => null, createElement: () => ({ style: {}, appendChild() {}, getContext() { return {}; } }),
        addEventListener() {}, body: { appendChild() {} }, activeElement: null },
      perf, raf, () => {}, (fn) => raf(fn), setTimeoutFn, () => {},
      ProbeBitmap, async () => ({}), { getItem: () => null }, () => ({}),
      function RO() {}, function IO() {}, console, function W() {});

    const r = new PReader();
    r.is_open = false;
    r._render_pause_until = 0;
    r._dr_is_zooming = false;
    r.active_page_index = 0;
    r._dr_flushing_commits = false;
    r._dr_last_full_commit_at = 1000;
    r._note_render_success = () => {};
    r._bitmap_cache_put = () => {};
    r._get_page_aspect = () => 595 / 842;
    r._get_page_base_width = () => 1568;
    r._invalidate_page_positions = () => {};
    let deferred = 0;
    r._dr_defer_commit = () => { deferred++; };
    r._dr_schedule_deferred_flush = () => {};
    const mkPd = () => ({
        pdf_render_seq: 7, is_visible: true,
        page_element: { style: { width: '1568px' } },
        pdf_canvas: { width: 0, height: 0, style: {}, getContext() { return { setTransform() {}, drawImage() {} }; } },
    });
    const mkSrc = () => new ProbeBitmap();

    // ① 活动页真实渲染：48ms 门关闭时仍直通
    const pdActive = mkPd();
    const activeCommitted = r._pdf_commit_render_result(0, pdActive, mkSrc(), 1960, 2774, 1568, 1.25, 7, false, true, false);
    ok('可见活动页的真实提交在 48ms 门内直通', activeCommitted === true && deferred === 0);
    eq('直通仍占用全局提交节奏（_dr_last_full_commit_at 已更新）', r._dr_last_full_commit_at, 1000);

    // ② 预渲染（非活动页）：同样条件下被节流挂起
    const pdPre = mkPd();
    r._dr_last_full_commit_at = 1000;
    const preCommitted = r._pdf_commit_render_result(1, pdPre, mkSrc(), 1960, 2774, 1568, 1, 7, true, true, false);
    ok('预渲染提交在 48ms 门内被挂起', preCommitted === true && deferred === 1);
    ok('被挂起页打上 _dr_commit_pending', pdPre._dr_commit_pending === true);

    // ③ 手势期挂起优先级不变：活动页也不能在 _dr_renders_paused 时直通
    r._dr_renders_paused = () => true;
    r._dr_last_full_commit_at = 0;
    const pdGesture = mkPd();
    r._pdf_commit_render_result(0, pdGesture, mkSrc(), 1960, 2774, 1568, 1.25, 7, false, true, false);
    eq('手势期挂起优先级高于活动页直通', deferred, 2);

    // ④ 非活动页的真实提交不直通：「可见」不是通行证，必须是用户正盯着的活动页
    r._dr_renders_paused = () => false;
    r._dr_last_full_commit_at = 1000;
    const pdNeighbor = mkPd();
    r._pdf_commit_render_result(2, pdNeighbor, mkSrc(), 1960, 2774, 1568, 1.25, 7, false, true, false);
    eq('非活动可见页的真实提交仍被节流', deferred, 3);
}

/* ══════════ 4. _dr_apply_scale 的瓦片 DPR 刷新：只刷真正需要的位置 ══════════ */
console.log('\n=== 4. _dr_apply_scale：瓦片 DPR 刷新不空转 ===');
{
    const r = new Reader();
    r.dr_scale = 1;
    r.dr_cached_inv_scale = 1;
    r._dr_flip_target = -1;
    r._dr_is_zooming = false;
    r.batch_draw = null;
    r._dr_update_move_bound = () => {};
    r._dr_update_canvas_position = () => {};
    r._dr_sync_transform = () => {};
    r._update_overlay_size = () => {};
    r._check_page_visibility = () => {};
    r._tile_keep_distance = 2;
    // 活动页 4；2..6 为邻近页，0/8 为远页
    r._is_page_near_active = (i) => Math.abs(i - 4) <= r._tile_keep_distance;
    const pages = Array.from({ length: 9 }, (_, i) => ({
        index: i, is_visible: i === 4, tile_renderer: null,
    }));
    const calls = [];
    for (const pd of pages) {
        pd.tile_renderer = { update_visible_tile_dpr(scale) { calls.push(pd.index + '@' + scale); } };
    }
    r.page_manager = { pages_list: pages };
    r._pages_with_tiles = new Set(pages.map((_, i) => i));

    r._dr_apply_scale(true);   // 首次：缩放视为变化 → 邻近页 + 可见页都要刷新
    ok('首次（缩放未知→视为变化）刷新邻近页与可见页',
        [2, 3, 4, 5, 6].every((i) => calls.includes(i + '@1')),
        calls.join(' '));
    ok('首次不碰远页', !calls.some((c) => c.startsWith('0@') || c.startsWith('8@')), calls.join(' '));

    calls.length = 0;
    r._dr_apply_scale(true);   // 同一缩放：只该刷新可见页
    eq('缩放未变时只刷新可见页', calls.join(' '), '4@1');

    calls.length = 0;
    r.dr_scale = 2;
    r._dr_apply_scale(true);   // 缩放变化：邻近页重新纳入（滚入前就绪）
    ok('缩放变化时邻近页重新刷新',
        [2, 3, 4, 5, 6].every((i) => calls.includes(i + '@2')),
        calls.join(' '));

    calls.length = 0;
    r.dr_scale = 2;
    pages[4].is_visible = false;   // 无可见页：同一缩放下一次都不该刷
    r._dr_apply_scale(true);
    eq('无可见页且缩放未变时不刷新任何瓦片', calls.length, 0);
}

/* ══════════ 5. 预渲染闸门：等待链有硬上限 ══════════ */
// 每次 _prerender_page 派发都在闸门上占一个等待位（翻页邻域一次 ±10 = 21 页）。
// 渲染线程每页数十到数百毫秒，长翻页 burst 里旧批未排空、新批又进来时等待链
// 会无界增长，且绝大多数轮到时早已过期。上限按取消语义拒绝，调用方全部 catch。
console.log('\n=== 5. 预渲染闸门等待链的硬上限 ===');
{
    const r = new Reader();
    const cap = r._dr_prerender_waiters_max;
    const parsed = Number(/PRERENDER_GATE_MAX_WAITERS = (\d+)/.exec(SRC)?.[1] || 0);
    ok('闸门等待上限已定义且在合理范围', Number.isInteger(cap) && cap > 0 && cap <= 64, `cap=${cap}`);
    eq('实例上限与源码常量一致（单一来源）', cap, parsed);

    const held = await r._dr_prerender_acquire();
    const pending = [];
    for (let i = 0; i < parsed; i++) pending.push(r._dr_prerender_acquire());
    eq('等待链装到上限为止', r._dr_prerender_gate.waiters.length, parsed);

    // 竞速而非裸 await：上限被改坏时第 parsed+1 个请求会永远 pending，
    // 裸 await 会让整个探针挂死（超时被杀 ≠ 守卫变红）。
    // 兜底分支必须用真定时器：已 resolve 的哨兵 Promise 会靠一次微任务抢先
    // 于「拒绝 → then 回调 → 再 resolve」两步链，正确实现也会被误判成 pending。
    const extra = await Promise.race([
        r._dr_prerender_acquire().then(() => 'acquired', (e) => e),
        new Promise((res) => setTimeout(() => res('pending'), 50)),
    ]);
    ok('超过上限的请求按取消语义拒绝（不再增长等待链）',
        extra?.name === 'RenderingCancelledException' &&
        r._dr_prerender_gate.waiters.length === parsed,
        `extra=${extra?.name || extra} waiters=${r._dr_prerender_gate.waiters.length}`);

    r._dr_prerender_release(held);
    eq('释放后等待链少一个', r._dr_prerender_gate.waiters.length, parsed - 1);
    eq('FIFO：最早的等待者拿到许可', await pending[0], held);

    r._dr_prerender_reset();
    const settled = await Promise.allSettled(pending.slice(1));
    ok('reset 拒绝所有剩余等待者',
        settled.every((x) => x.status === 'rejected' && x.reason?.name === 'RenderingCancelledException'));
    eq('reset 后闸门复位', r._dr_prerender_gate.busy, false);
    eq('reset 后可以立即再进入', await r._dr_prerender_acquire(), r._dr_prerender_gate.gen);
}

/* ══════════ 6. 文档级 cleanup 去抖：热路径不重建定时器 ══════════ */
// _check_page_visibility 在滚动手势里 33ms 一次。旧实现每次 clear+set 一个新
// Timer；现在只后移截止时间，定时器只在没有在途时创建一次。
console.log('\n=== 6. 文档级 cleanup 去抖不逐帧重建定时器 ===');
{
    const r = new Reader();
    let cleanups = 0;
    let has_doc = true;
    r._get_active_folder = () => has_doc
        ? { pdfDoc: { cleanup: () => { cleanups++; return { catch() {} }; } } }
        : null;
    r._doc_cleanup_timer = null;
    r._doc_cleanup_deadline = 0;
    perf.now = () => 1000;

    const before = timers.size;
    for (let i = 0; i < 100; i++) r._dr_arm_doc_cleanup();
    eq('连续 100 次扫描只建一个定时器（不是 clear+rebuild）', timers.size - before, 1);

    const id1 = r._doc_cleanup_timer;
    perf.now = () => 2000;          // 截止时间（4000）尚未到
    timers.get(id1)();
    eq('未到截止时间不 cleanup', cleanups, 0);
    const id2 = r._doc_cleanup_timer;
    ok('到期但被推后：续排而不是提前执行', id2 != null && id2 !== id1);
    perf.now = () => 100000;        // 越过截止点
    timers.get(id2)?.();
    eq('越过截止时间后 cleanup 恰好一次', cleanups, 1);
    eq('cleanup 后定时器字段清空', r._doc_cleanup_timer, null);

    has_doc = false;
    const before2 = timers.size;
    r._dr_arm_doc_cleanup();
    eq('无活动文档时不武装定时器', timers.size - before2, 0);
}

/* ══════════ 7. _on_page_visible：期望渲染参数一次进入只算一次 ══════════ */
// 同一次可见页进入里，期望参数只在页盒宽变化时才需要重算：入口为幂等 key 算
// 一遍，升清判定再算一遍就是同一组输入白算。执行真实 _on_page_visible。
console.log('\n=== 7. _on_page_visible：期望参数不重复计算 ===');
{
    const mkReader = (boxAfterResize) => {
        const r = new Reader();
        const pd = {
            index: 0, page_num: 1, render_mode: 'pdfjs', is_visible: false,
            page_element: { style: { width: '1000px' } },
            pdf_canvas: {}, pdf_render_css_width: 0, pdf_render_dpr: 0,
            stroke_history: [], is_tiles_initialized: false, _vis_key: null,
        };
        r.page_manager = { pages_list: [pd], current_index: 0 };
        r._open_prerender_locked = false;
        r._cache_ready = true;
        r._page_rotation = 0;
        r._get_page_base_width = () => 1000;
        r._page_bitmap_cache = new Map();
        r._idle_canvas_swaps = new Set();
        r._dom_virtualize = () => false;
        r._ensure_page_runtime_dom = () => {};
        r._init_page_tiles = () => {};
        r._update_overlay_size = () => {};
        r._render_pdf_page_direct = () => {};
        r._dr_renders_paused = () => false;
        r._dr_flipping_rapidly = () => false;
        r._dr_tile_init_draining = false;
        r._dr_has_pending_commit = () => false;
        r._dr_annotation_canvas_allowed = () => true;
        r._dr_defer_tile_init = () => {};
        r._resize_page_layout = () => { if (boxAfterResize) pd.page_element.style.width = boxAfterResize; };
        let calls = 0;
        r._pdf_desired_render_params = () => { calls++; return { css_w: 1000, target_dpr: 1.5 }; };
        return { r, calls: () => calls };
    };

    {
        const { r, calls } = mkReader(null);
        r._on_page_visible(0);
        eq('页盒未变：一次进入只算一次期望参数', calls(), 1);
    }
    {
        // 页盒被 _ensure_page_runtime_dom / _resize_page_layout 改写时，入口那次
        // 计算已过期，必须按新宽度重算 —— 复用不得越过这个前提。
        const { r, calls } = mkReader('900px');
        r._on_page_visible(0);
        eq('页盒被改写：按新宽度重算（复用不越过它）', calls(), 2);
    }
}

/* ══════════ 8. 笔迹瓦片分配后立即收敛画布预算 ══════════ */
// 预算此前只在 _bitmap_cache_put（1s 节流）与 apply_perf_tier 里执行，而瓦片
// backing store 是在 _render_page_strokes（_init_page_tiles 的两条出口、批注
// 恢复的共同落点）申请的：两次执行之间可超出预算。执行真实方法，断言两条
// 出口都在分配之后立刻调用了 _enforce_canvas_budget。
console.log('\n=== 8. 笔迹瓦片分配后立即收敛画布预算 ===');
{
    const r = new Reader();
    const pd = {
        index: 0, page_element: { style: { width: '800px', height: '1132px' } },
        stroke_history: [{ id: 's1' }],
        tile_renderer: {
            _strokeHistoryRef: null,
            mark_strokes_changed() {}, mark_all() {}, rebuild_all() {},
            diag_content_ratio: () => ({}),
        },
    };
    r.page_manager = { pages_list: [pd] };
    r._dr_diag = () => {};
    r._enforce_annotation_canvas_budget = () => {};
    let budgetCalls = 0;
    r._enforce_canvas_budget = () => { budgetCalls++; };

    r._render_page_strokes(0);
    eq('重建笔迹后立即收敛画布预算', budgetCalls, 1);

    budgetCalls = 0;
    pd.stroke_history = [];
    r._render_page_strokes(0);
    eq('空笔迹早退路径也收敛预算', budgetCalls, 1);

    // 未定义时必须安全（局部测试/尚未安装 cache 方法的切片）
    budgetCalls = 0;
    r._enforce_canvas_budget = undefined;
    let threw = false;
    try { pd.stroke_history = [{ id: 's2' }]; r._render_page_strokes(0); } catch (_) { threw = true; }
    ok('未安装预算方法时不抛错（可选调用）', !threw);
}

/* ══════════ 9. 连点翻页的合并 ══════════ */
console.log('\n=== 5. 连点翻页：不做 CSS 插值、不重派预渲染 ===');
{
    const r = new Reader();
    const cls = [];
    r._zoom_wrapper = {
        style: {},
        classList: { add: (c) => cls.push(c), remove: () => {} },
    };
    r._dr_flip_anim_ms = 360;
    r._dr_flip_recent_until = 0;
    r._check_page_visibility = () => {};
    r._dr_transform_changed = false;

    r._dr_flip_animate_start();
    eq('单次翻页有 CSS 动画', r._zoom_wrapper.style.transitionDuration, '360ms');
    ok('单次翻页建立收尾定时器', r._dr_flip_anim_timer !== null);
    ok('单次翻页启用 smooth-transform', cls.includes('smooth-transform'));
    r._dr_flip_animate_cancel();

    // 连点窗口内（30Hz 连按的常态）：直接落位。用注入的时钟（类内看到的就是它）。
    r._dr_flip_recent_until = perf.now() + 100;
    r._dr_flip_animate_start();
    eq('连点不做 CSS 插值', r._zoom_wrapper.style.transitionDuration, '');
    ok('连点仍建立收尾定时器（停手后重扫）', r._dr_flip_anim_timer !== null);
    r._dr_flip_animate_cancel();

    // 连点期间不调度预渲染：目标每按一次就移动，刚排出的窗口立即过期
    r._dr_is_zooming = false;
    r._prerender_enabled = true;
    r._prerender_queue = ['sentinel'];
    // 若守卫被移除，下面会走完整调度；这些桩让它能跑完并留下可断言的痕迹，
    // 而不是抛错让整个 harness 崩掉（崩溃不是「守卫失败」）。
    r._prerender_window_has = () => true;
    r._prerender_candidate_ok = () => true;
    r._process_prerender_queue = () => {};
    r._schedule_prerender([0], 0);
    eq('连点期间不重排预渲染队列', r._prerender_queue.join(), 'sentinel');
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
