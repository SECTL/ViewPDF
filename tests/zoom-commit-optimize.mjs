/**
 * zoom-commit-optimize.mjs —— 缩放期提交路径三项优化的执行型守卫
 *
 * 1) 提交换帧：目标尺寸与画布不符时，池里有精确尺寸就整块交换（像素 1:1、
 *    CSS 尺寸继承、旧画布归还池）；池里没有才就地重分配（旧行为）。
 *    非可见页的整帧延到 idle（位图先入缓存），可见页永不延后。
 * 2) 挂起回贴不重复提交：flush 撞上手势门时留在本批重试，不重新挂起。
 * 3) 缩放停靠中暂停预渲染：idle 队列/紧急泵不派发整页预渲染；
 *    _dr_arm_motion_upgrade 在缩放中不武装；运动中补扫只走到视口下沿。
 *
 * 做法与 display-canvas-pool / zoom-perf-probe 同一套路：把真实的
 * DocumentReaderManager 类装进 vm（stubs + 真实源码），对实例调用真实方法，
 * 用计数型 DOM / 假时钟断言行为。只读 src/，不修改任何产品源码。
 *
 * 用法：node tests/zoom-commit-optimize.mjs
 */
import { read_loadable_reader_source } from './_reader-source.mjs';

const SRC = read_loadable_reader_source();
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

/* ══════════════════════════════════════════════════════════════════════
 * 沙箱装载：真实的 DocumentReaderManager 类
 * ══════════════════════════════════════════════════════════════════════ */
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

let reallocs = 0;          // width/height 的真实变化次数
let created = 0;           // 新建画布数
let draws = [];            // drawImage 调用记录
let drawCanvases = [];      // 每次 drawImage 落在哪块画布上
function make_canvas() {
    let w = 0, h = 0;
    created++;
    let c = null;   // 先声明：ctx.drawImage 要记录目标画布
    const ctx = {
        setTransform() {},
        drawImage(...a) { draws.push(a); drawCanvases.push(c); },
        fillRect() {}, set fillStyle(_) {},
    };
    c = {
        className: '', style: {}, parentNode: null, __pooled: false,
        get width() { return w; },
        set width(v) { v = Math.max(0, v | 0); if (v !== w) reallocs++; w = v; },
        get height() { return h; },
        set height(v) { v = Math.max(0, v | 0); if (v !== h) reallocs++; h = v; },
        getContext() { return ctx; },
        removeChild(child) { if (child) child.parentNode = null; },
    };
    return c;
}
const document = {
    getElementById: () => null,
    createElement: (tag) => (tag === 'canvas' ? make_canvas() : { style: {}, appendChild() {} }),
    addEventListener() {}, removeEventListener() {},
    body: { appendChild() {} }, activeElement: null,
};

const FAKE = { now: 0, timers: [], seq: 0, rafs: [], idles: [] };
const fakeSetTimeout = (fn, ms) => { const t = { id: ++FAKE.seq, due: FAKE.now + (ms || 0), fn }; FAKE.timers.push(t); return t.id; };
const fakeClearTimeout = (id) => { const t = FAKE.timers.find((t) => t.id === id); if (t) t.cancelled = true; };
const fakeRAF = (cb) => { FAKE.rafs.push(cb); return FAKE.rafs.length; };
const runRafs = () => {
    FAKE.now += 60;   // 一帧：让 48ms 提交节流按真实时间轴放行
    const batch = FAKE.rafs.splice(0);
    for (const cb of batch) cb();
};

const windowMock = {
    state: {}, DRAW_CONFIG: { baseDpr: 2, dprMax: 4, dynamicDprEnabled: true },
    innerWidth: 1600, innerHeight: 900,
    requestIdleCallback: (cb) => { FAKE.idles.push(cb); return FAKE.idles.length; },
    cancelIdleCallback() {},
};
const start = SRC.indexOf('const PDF_DPR_LADDER');
const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
if (start < 0 || end < 0) throw new Error('找不到 DocumentReaderManager 的类边界');
class ImageBitmapMock {
    constructor(w = 1, h = 1) { this.width = w; this.height = h; this.closed = false; }
    // 与真实 ImageBitmap 同语义：close 之后尺寸归零，任何绘制都是无效的。
    close() { this.closed = true; this.width = 0; this.height = 0; }
}
const R = new Function('window', 'document', 'performance', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;')(
    windowMock, document, { now: () => FAKE.now }, fakeRAF, () => {},
    (cb) => { FAKE.idles.push(cb); return FAKE.idles.length; }, fakeSetTimeout, fakeClearTimeout,
    ImageBitmapMock, async () => new ImageBitmapMock(), { getItem: () => null, setItem() {} },
    () => ({ paddingTop: '0px', rowGap: '0px' }),
    function RO() {}, function IO() {}, { log() {}, warn() {}, error() {} }, function W() {});

/** 建一个最小可提交的 reader：单页、画布、守卫齐全。 */
function make_reader(setup) {
    const r = new R();
    r.is_open = true;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_flushing_commits = false;
    r._dr_last_full_commit_at = -1e6;   // 假时钟从 0 起：先让 48ms 节流门放行
    r._open_prerender_locked = false;
    r._dr_prev_visible = null;
    r._dr_flip_anim_timer = null;
    r._dr_scan_visible_only = false;
    r._dr_motion_dpr_until = 0;
    r._dr_motion_upgrade_timer = null;
    r._prerender_enabled = true;
    r._prerender_queue = [];
    r._is_prerendering = false;
    r._prerender_urgent_span = 16;
    r._resize_page_layout = () => {};
    const pd = {
        page_num: 1, render_mode: 'pdfjs', is_visible: false, pdf_canvas: make_canvas(),
        pdf_render_seq: 5, pdf_render_css_width: 0, pdf_render_dpr: 0,
        pdf_render_promise: null, _dr_commit_pending: false, stroke_history: [],
        page_element: { style: { width: '800px', height: '600px' }, clientWidth: 800, prepend() {} },
        aspect_ratio: 0.707,
    };
    r.page_manager = { pages_list: [pd], current_index: 0, get_page_count: () => 1 };
    if (setup) setup(r, pd);
    return { r, pd };
}

const mk_source = (w, h) => new ImageBitmapMock(w, h);

/* ══════════════════════════════════════════════════════════════════════
 * 1. 提交换帧
 * ══════════════════════════════════════════════════════════════════════ */
console.log('=== 1. 提交换帧：池命中整块交换，池未命中就地重分配 ===');
{
    // 池命中：旧画布 100x100，目标 200x300，池里已有 200x300
    reallocs = 0; created = 0; draws = []; drawCanvases = [];
    const { r, pd } = make_reader((r, pd) => { pd.is_visible = true; });
    const old = pd.pdf_canvas;
    old.width = 100; old.height = 100;
    old.style.width = '800px'; old.style.height = '565px';
    const pooled = r._acquire_display_canvas(200, 300);      // 池外新建一块精确尺寸
    r._release_display_canvas(pooled);                       // 放入池
    const reallocsBefore = reallocs;
    const okCommit = r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300,
        800, 1, 5, false, false, false);
    eq('提交成功', okCommit, true);
    ok('换入的是池里那块精确尺寸画布', pd.pdf_canvas === pooled, 'same=' + (pd.pdf_canvas === pooled));
    eq('换帧不再重分配（0 次尺寸写）', reallocs - reallocsBefore, 0);
    ok('旧画布已归还池', r._display_canvas_pool.includes(old));
    eq('drawImage 仍是 1:1 原尺寸（像素内容不变）', JSON.stringify(draws.map((d) => d.slice(1))), '[[0,0]]');
    ok('绘制落在换帧后的显示画布上（不是被换下的旧画布）',
        drawCanvases.length === 1 && drawCanvases[0] === pd.pdf_canvas,
        'target=' + (drawCanvases[0] === pooled ? 'pooled' : 'other'));
    eq('CSS 尺寸原样继承', pd.pdf_canvas.style.width, '800px');
    eq('守卫参数照常写入', [pd.pdf_render_css_width, pd.pdf_render_dpr].join(','), '800,1');
}
{
    // 池未命中：不得新建画布，退回就地重分配（与旧行为逐位一致）
    const { r, pd } = make_reader((r, pd) => { pd.is_visible = true; });
    const old = pd.pdf_canvas;
    old.width = 100; old.height = 100;
    reallocs = 0; created = 0; draws = []; drawCanvases = [];
    const createdBefore = created;
    r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300, 800, 1, 5, false, false, false);
    ok('池未命中时不新建画布', pd.pdf_canvas === old && created === createdBefore,
        'same=' + (pd.pdf_canvas === old) + ' created=' + (created - createdBefore));
    eq('就地重分配仍是两次尺寸写', reallocs, 2);
    eq('目标尺寸正确', [old.width, old.height].join('x'), '200x300');
    eq('1:1 绘制', JSON.stringify(draws.map((d) => d.slice(1))), '[[0,0]]');
}

/* ══════════════════════════════════════════════════════════════════════
 * 2. 离屏 idle 换帧
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 2. 离屏 idle 换帧：不碰画布、位图入缓存、可见页不延后 ===');
{
    const { r, pd } = make_reader();
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    reallocs = 0; draws = []; drawCanvases = [];
    const okCommit = r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300,
        800, 1, 5, true, true, false);
    eq('离屏预渲染提交被接管', okCommit, true);
    eq('画布完全没动（零重分配）', reallocs, 0);
    eq('没有在离屏画布上绘制', draws.length, 0);
    ok('位图已进位图缓存', !!r._bitmap_cache_get(0, 800, 1));
    ok('留下 idle 换帧标记', r._idle_canvas_swaps?.has(0) === true);
    ok('已排 idle 回调', FAKE.idles.length > 0);
    // idle 回调执行：画布换帧补上，缓存位图 1:1 画入
    const idle = FAKE.idles.shift();
    idle();
    eq('idle 回填后画布尺寸正确', [pd.pdf_canvas.width, pd.pdf_canvas.height].join('x'), '200x300');
    eq('idle 回填绘制一次且 1:1', JSON.stringify(draws.map((d) => d.slice(1))), '[[0,0]]');
    eq('守卫参数在回填时写入', [pd.pdf_render_css_width, pd.pdf_render_dpr].join(','), '800,1');
    ok('标记已消费', !r._idle_canvas_swaps.has(0));
}
{
    // 位图被 LRU 驱逐（cache 的驱逐会 close 它）：idle 回填必须放弃。
    // close 之后宽高归零（与真实 ImageBitmap 一致），标记虽持有同一个引用也画不出东西。
    const { r, pd } = make_reader();
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    reallocs = 0; draws = []; drawCanvases = [];
    r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300, 800, 1, 5, true, true, false);
    r._bitmap_cache_delete(0);
    FAKE.idles.shift()();
    eq('位图被驱逐并 close 后不绘制', draws.length, 0);
    eq('画布保持原样', [pd.pdf_canvas.width, pd.pdf_canvas.height].join('x'), '100x100');
    ok('标记已丢弃', !r._idle_canvas_swaps.has(0));
}
{
    // L1 条目消失但位图未被 close（条目被替换/记账清理）：标记自己持有引用，
    // 这次离屏换帧不得静默丢失，必须照常补画。
    const { r, pd } = make_reader();
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    reallocs = 0; draws = []; drawCanvases = [];
    r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300, 800, 1, 5, true, true, false);
    r._page_bitmap_cache.delete(0);       // 只摘条目，不 close 位图
    r._bitmap_cache_bytes = 0;
    eq('前提：L1 条目确实不在', r._bitmap_cache_get(0, 800, 1), null);
    FAKE.idles.shift()();
    eq('L1 条目消失但位图仍有效时 idle 回填照常绘制', draws.length, 1);
    ok('绘制落在显示画布上', drawCanvases[0] === pd.pdf_canvas);
    ok('标记已消费', !r._idle_canvas_swaps.has(0));
}
{
    // 可见页绝不延后：is_visible 时即使有标记也不会走 idle 分支
    const { r, pd } = make_reader((r, pd) => { pd.is_visible = true; });
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    reallocs = 0; draws = []; drawCanvases = [];
    r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300, 800, 1, 5, true, true, false);
    eq('可见页立即换帧（两次尺寸写）', reallocs, 2);
    ok('可见页不留 idle 标记', !r._idle_canvas_swaps?.has(0));
    eq('可见页立即绘制', draws.length, 1);
}
{
    // 标记还没回填就变可见：可见路径会从缓存回贴，idle 回填必须让位
    const { r, pd } = make_reader();
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    reallocs = 0; draws = []; drawCanvases = [];
    r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300, 800, 1, 5, true, true, false);
    pd.is_visible = true;
    FAKE.idles.shift()();
    eq('页已可见时 idle 回填不再画', draws.length, 0);
    ok('标记已丢弃', !r._idle_canvas_swaps.has(0));
}
{
    // 手势期挂起 → 恢复后离屏换帧仍延到 idle → idle 回填
    const { r, pd } = make_reader((r) => { r._dr_is_zooming = true; });
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    reallocs = 0; draws = []; drawCanvases = [];
    r._pdf_commit_render_result(0, pd, mk_source(200, 300), 200, 300, 800, 1, 5, true, true, false);
    eq('手势期零画布写入', reallocs, 0);
    eq('手势期进入挂起表', r._deferred_commits.size, 1);
    r._dr_is_zooming = false;
    r._dr_flush_deferred_commits();
    eq('恢复后仍不在离屏页上就地换帧', reallocs, 0);
    ok('转为 idle 换帧标记', r._idle_canvas_swaps?.has(0) === true);
    FAKE.idles.shift()();
    eq('idle 回填完成换帧', reallocs, 2);
    eq('idle 回填绘制一次', draws.length, 1);
}

/* ══════════════════════════════════════════════════════════════════════
 * 3. 挂起回贴：不重复提交
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 3. 挂起回贴：同一任务只提交一次 ===');
{
    FAKE.rafs.length = 0;   // 清掉前面小节遗留的收敛 rAF，只跑本节的 flush 续批
    const { r, pd } = make_reader();
    const pd2 = make_reader().pd;
    pd.pdf_render_seq = 6; pd.pdf_canvas.width = 500; pd.pdf_canvas.height = 700;
    pd2.pdf_render_seq = 8; pd2.pdf_canvas.width = 500; pd2.pdf_canvas.height = 700;
    pd2.page_num = 2;
    r.page_manager.pages_list = [pd, pd2];
    const seen = [];
    const realCommit = r._pdf_commit_render_result.bind(r);
    r._pdf_commit_render_result = function (...a) {
        const out = realCommit(...a);
        if (out) seen.push(a[0] + ':' + a[7]);
        return out;
    };
    const mkjob = (i, data, seq) => ({
        page_index: i, page_data: data, source: mk_source(500, 700), src_w: 500, src_h: 700,
        css_w: 800, target_dpr: 1, my_seq: seq, is_prerender: true, cacheable: true,
        is_placeholder: false,
    });
    r._deferred_commits.set(0, mkjob(0, pd, 6));
    r._deferred_commits.set(1, mkjob(1, pd2, 8));

    r._dr_is_zooming = true;                    // 手势门挡回
    r._dr_flush_deferred_commits();
    eq('手势期不提交', seen.length, 0);
    // 同一任务不得被第二次 flush 再提交：跑几次额外的 flush 也不增加
    r._dr_flush_deferred_commits();
    r._dr_flush_deferred_commits();
    eq('手势期重复 flush 也不提交', seen.length, 0);
    r._dr_is_zooming = false;
    r._dr_flush_deferred_commits();              // 恢复后回贴（第一页）
    runRafs();                                  // 48ms 节流后的剩余页
    runRafs();
    eq('每个唯一任务恰好提交一次', seen.sort().join(','), '0:6,1:8');
    eq('挂起表已空', r._deferred_commits.size, 0);
}

/* ══════════════════════════════════════════════════════════════════════
 * 4. 缩放中暂停预渲染 / 升级补扫 / 视口外扫描
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 4. 缩放停靠中暂停预渲染与补扫 ===');
{
    const { r } = make_reader();
    r._dr_is_zooming = true;
    r._prerender_queue = ['sentinel'];
    let processed = 0;
    r._process_prerender_queue = () => { processed++; };
    r._schedule_prerender([1, 2, 3], 0);
    eq('缩放中不重排预渲染队列', JSON.stringify(r._prerender_queue), '["sentinel"]');
    eq('缩放中不启动预渲染处理', processed, 0);

    // _process_prerender_queue 的真实方法在缩放中直接收手
    const r2 = new R();
    r2._dr_is_zooming = true;
    r2._prerender_queue = [0];
    r2._prerender_enabled = true;
    r2._is_prerendering = true;
    r2.page_manager = { pages_list: [{ is_visible: false, pdf_render_promise: null }] };
    let dispatched = 0;
    r2._prerender_page = () => { dispatched++; return Promise.resolve(); };
    const idlesBefore = FAKE.idles.length;
    r2._process_prerender_queue();
    while (FAKE.idles.length > idlesBefore) FAKE.idles.shift()();
    eq('缩放中不派发整页预渲染', dispatched, 0);
    eq('在途标志复位（缩放后可再启动）', r2._is_prerendering, false);
}
{
    // 缩放结束后恢复调度：按距离排序，±2 页天然排在队首
    const { r } = make_reader();
    r._prerender_enabled = true;
    r._is_prerendering = false;
    r._prerender_urgent_span = 8;
    r._prerender_candidate_ok = () => true;
    r._process_prerender_queue = () => {};
    r._schedule_prerender([10, 11, 12, 13, 14, 15, 16, 17, 18], 14);
    eq('恢复后按距离排序（±2 页优先）', r._prerender_queue.slice(0, 4).join(','), '14,13,15,12');
}
{
    const { r } = make_reader();
    r._dr_motion_upgrade_timer = null;
    r._dr_motion_dpr_until = FAKE.now + 100;
    r._dr_is_zooming = true;
    r._dr_arm_motion_upgrade();
    eq('缩放中不武装升级补扫', r._dr_motion_upgrade_timer, null);
    r._dr_is_zooming = false;
    r._dr_arm_motion_upgrade();
    ok('非缩放期照常武装升级补扫', r._dr_motion_upgrade_timer != null);
    fakeClearTimeout(r._dr_motion_upgrade_timer);
}
{
    // 运动中补扫：只扫到视口下沿，不走完整个预渲染窗口
    const r = new R();
    const N = 60, PH = 100;
    const pages = [];
    for (let i = 0; i < N; i++) {
        pages.push({
            page_num: i + 1, render_mode: 'pdfjs', is_visible: false, page_element: {},
            pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_promise: null,
        });
    }
    let visits = 0;
    const proxied = new Proxy(pages, {
        get(t, p, recv) { if (typeof p === 'string' && /^\d+$/.test(p)) visits++; return Reflect.get(t, p, recv); },
    });
    r.page_manager = { pages_list: proxied, current_index: 0, get_page_count: () => N };
    r._scroll_container = { clientWidth: 1000, clientHeight: 500 };
    r._zoom_wrapper = {};
    r._cached_container_rect = { top: 0, bottom: 500, wrapperTop: 0 };
    r._ensure_container_rect = () => {};
    r._page_positions = {
        tops: Array.from({ length: N }, (_, i) => i * PH),
        heights: Array.from({ length: N }, () => PH),
        stale: false, total: N * PH,
    };
    r._batch_read_page_positions = () => {};
    r._prerender_distance = 10;
    r._dr_transform_changed = false;
    r.dr_scale = 1;
    r.dr_canvas_y = 0;
    r._dr_last_vis_y = 0;
    r._dom_virtualize = () => false;
    r._on_page_visible = (i) => { pages[i].is_visible = true; };
    r._dr_diag_sentinel = () => {};
    r._dr_diag = () => {};
    r._preload_nearby_images = () => {};
    r._dr_mark_render_gesture = () => {};
    r._get_page_base_width = () => 1000;
    r._update_page_indicator = () => {};
    r._sync_page_buttons = () => {};
    r._get_active_folder = () => null;
    r._prerender_already_adequate = () => true;

    visits = 0;
    r._check_page_visibility();
    const fullVisits = visits;
    visits = 0;
    r._check_page_visibility({ visible_only: true });
    const motionVisits = visits;
    ok('运动中补扫显著少于完整扫描', motionVisits < fullVisits / 2,
        'motion=' + motionVisits + ' full=' + fullVisits);
    ok('运动中补扫只覆盖视口附近', motionVisits <= 15, 'motion=' + motionVisits);
    eq('补扫结束后标志复位（下一次正常扫描）', (() => {
        visits = 0; r._check_page_visibility(); return r._dr_scan_visible_only;
    })(), false);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
