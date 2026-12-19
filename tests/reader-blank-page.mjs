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
const NOW = 1000;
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
}
assertRetryAfterSkippedRender();
assertPlaceholderUpgrades();
assertRetryAfterDeferredEvicted();
assertNoDuplicateWork();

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
    const b = SRC.indexOf('this._dr_prev_visible = cur_visible;', a);
    if (b < 0) return null;
    const c = SRC.indexOf('\n        }', b);
    if (c < 0) return null;
    return new Function('return function(cur_visible) {\n' + SRC.slice(a, c + '\n        }'.length) + '\n};')();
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
        hiddenBlock.call(r, new Set([3]));
        eq('动画中不回收起点可见页', r.hidden.length, 0);
        eq('并集保留旧页', [...r._dr_prev_visible].sort((a, b) => a - b).join(), '0,3');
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
