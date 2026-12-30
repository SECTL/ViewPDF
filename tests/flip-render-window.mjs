/**
 * flip-render-window.mjs —— 翻页分级渲染窗口 + 预渲染总开关的执行型守卫
 *
 * 被测对象（全部是真源码里的真方法，机器外部才用桩）：
 *   - flip-window.js：_dr_flip_window_begin / reset / _dr_flip_window_blocks_render /
 *     _prerender_allowed / _dr_on_prerender_switch 以及 200ms / 60000ms 两级定时器；
 *   - navigation.js 的 _dr_note_flip（翻页必须开启窗口，且连点只重置不叠加）；
 *   - motion.js 的 _dr_abort_gesture（切标签 / 旋转 / 关文档必须复位）；
 *   - render.js 的 _render_pdf_page_direct 入口门控（占位放行、整页/预渲染分级）；
 *   - pages-render.js 的四条预渲染入口（idle 队列 / ±10 预暖 / 紧急泵 / _prerender_page）；
 *   - render-lanes.js 的预取车道派发与双车道预渲染并发上限；
 *   - document_reader.js 的状态字段 + developer-options.js 的开关构造/保存。
 *
 * 时间轴用假时钟（timers 按 due 顺序执行），因此「翻页停止后 200ms / 60000ms」
 * 是实测的到期时刻，不是本地重抄的常数。
 *
 * 用法：node tests/flip-render-window.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { read_loadable_reader_source, read_reader_source } from './_reader-source.mjs';

const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const SRC = read_loadable_reader_source(ROOT);

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const stripComments = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const settle = (p, label, ms = 500) => Promise.race([
    Promise.resolve(p).then((v) => ({ v }), (e) => ({ e })),
    new Promise((r) => setTimeout(() => r({ timeout: label }), ms)),
]);

/* ════════════════════════════════════════════════════════════════════════
 * 假时钟：单个 timers 表，按 due/id 顺序执行（允许回调内再排到期任务）
 * ════════════════════════════════════════════════════════════════════════ */
const FAKE = { now: 1000, seq: 0, timers: new Map(), rafs: [], idles: [] };
function fakeSetTimeout(fn, ms) {
    const id = ++FAKE.seq;
    FAKE.timers.set(id, { due: FAKE.now + (Number(ms) || 0), fn });
    return id;
}
function fakeClearTimeout(id) { FAKE.timers.delete(id); }
function fakeRAF(cb) { FAKE.rafs.push(cb); return FAKE.rafs.length; }
function fakeCancelRAF() {}
function fakeRIC(cb) { FAKE.idles.push(cb); return FAKE.idles.length; }
function advance(ms) {
    const target = FAKE.now + ms;
    for (;;) {
        let next = null;
        for (const [id, t] of FAKE.timers) {
            if (t.due > target) continue;
            if (!next || t.due < next[1].due || (t.due === next[1].due && id < next[0])) next = [id, t];
        }
        if (!next) break;
        FAKE.timers.delete(next[0]);
        FAKE.now = next[1].due;
        next[1].fn();
    }
    FAKE.now = target;
}
function flushRafs() {
    const batch = FAKE.rafs.splice(0);
    for (const cb of batch) cb();
}
function flushIdles() {
    const batch = FAKE.idles.splice(0);
    for (const cb of batch) cb({ timeRemaining: () => 8 });
}
const tick = () => new Promise((r) => setImmediate(r));

/* ════════════════════════════════════════════════════════════════════════
 * 真实 DocumentReaderManager 装载器（与 flip-prerender-layout 同一套路）
 * ════════════════════════════════════════════════════════════════════════ */
const WIN = {
    state: { fileList: [] },
    DRAW_CONFIG: {},
    innerWidth: 1600,
    innerHeight: 900,
    ResolutionController: { mark_interaction() {}, calc_tile_dpr: () => 2 },
    requestIdleCallback: fakeRIC,
};

function makeDocumentMock() {
    const el = () => ({
        style: {}, appendChild() {}, prepend() {}, replaceChild() {},
        getContext() { return {}; }, classList: { add() {}, remove() {}, contains() { return false; } },
        addEventListener() {}, removeEventListener() {},
    });
    return {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => el(),
        createDocumentFragment: () => el(),
        addEventListener() {}, removeEventListener() {},
        body: el(), documentElement: el(), activeElement: null,
    };
}

function loadClass(win = WIN) {
    const start = SRC.indexOf('const PDF_DPR_LADDER');
    const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
    if (start < 0 || end < 0) throw new Error('找不到 DocumentReaderManager 的类边界');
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
        stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;'
    )(win, makeDocumentMock(), { now: () => FAKE.now }, fakeRAF, fakeCancelRAF, fakeRIC,
        fakeSetTimeout, fakeClearTimeout, class ImageBitmap {}, async () => ({}),
        { getItem: () => null, setItem() {} }, () => ({}), function RO() {}, function IO() {},
        { log() {}, info() {}, warn() {}, error() {} }, function W() {});
}

/** 一个只装翻页窗口所需字段的阅读器实例。 */
function makeReader(win = WIN) {
    const R = loadClass(win);
    const r = new R();
    r.is_open = true;
    r._dr_view_generation = 7;
    r._dr_flip_anim_ms = 360;
    r._dr_flip_rapid_window_ms = 260;
    r._dr_flip_recent_until = 0;
    r._dr_flip_drain_timer = null;
    r._dr_flip_anim_timer = null;
    r._dr_flip_target = -1;
    r._dr_prev_visible = null;
    r._dr_motion_dpr_until = 0;
    r._dr_motion_upgrade_timer = null;
    r._zoom_complete_timer = null;
    r._smooth_transform_timeout_id = null;
    r._dr_transform_raf_id = null;
    r._wheel_raf_id = null;
    r._dr_momentum_raf = null;
    r._dr_momentum_final_id = null;
    r._dr_overscroll_timer = null;
    r._ignoredFingerIds = new Set();
    r._zoom_wrapper = null;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_resize_in_progress = () => false;
    r._dr_arm_motion_upgrade = () => {};
    r._dr_drain_tile_init_queue = () => {};
    r._check_page_visibility = () => { r._scan_calls = (r._scan_calls || 0) + 1; };
    return r;
}

/* ════════════════════════════════════════════════════════════════════════
 * 1. 分级定时器：翻页停止后 200ms 主渲染、60000ms 其余渲染（并在此时复位窗口）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 1. 分级定时器（真方法 + 假时钟）===');
{
    FAKE.now = 1000; FAKE.timers.clear();
    const r = makeReader();
    const t0 = FAKE.now;
    r._dr_note_flip();   // 真方法：开连点窗口 + 分级窗口
    eq('翻页后进入 stage 1', r._dr_flip_win_stage, 1);
    eq('翻页后非主页面整页渲染被挂起', r._dr_flip_window_blocks_render(false, 2), true);
    eq('翻页后预渲染被挂起', r._dr_flip_window_blocks_render(true, 2), true);
    advance(360);        // 翻页停止 = max(360, 260)
    eq('翻页停止时刻仍是 stage 1（主渲染还没恢复）', r._dr_flip_win_stage, 1);
    advance(199);
    eq('停止 + 199ms 仍 stage 1', r._dr_flip_win_stage, 1);
    advance(1);
    eq('停止 + 200ms 进入 stage 2', r._dr_flip_win_stage, 2);
    eq('stage 2：整页渲染放行', r._dr_flip_window_blocks_render(false, 2), false);
    eq('stage 2：预渲染仍挂起', r._dr_flip_window_blocks_render(true, 2), true);
    advance(59799);
    eq('停止 + 59999ms 仍 stage 2', r._dr_flip_win_stage, 2);
    // stage 3 必须在预渲染恢复那一刻真的重新启动一次，证明复位发生在 resume_other 之后
    let resumed = 0;
    const origResume = r._dr_flip_window_resume_other.bind(r);
    r._dr_flip_window_resume_other = () => { resumed++; origResume(); };
    advance(1);
    eq('停止 + 60000ms 预渲染重新启动', resumed, 1);
    eq('预渲染恢复后窗口复位到 stage 0（只在此时重置）', r._dr_flip_win_stage, 0);
    eq('复位后两个定时器都已清掉',
        r._dr_flip_win_main_timer === null && r._dr_flip_win_other_timer === null, true);
    eq('复位后预渲染放行', r._dr_flip_window_blocks_render(true, 2), false);
    eq('窗口总耗时（从翻页开始）', FAKE.now - t0, 360 + 60000);
    r._dr_flip_window_reset();
}

/* ════════════════════════════════════════════════════════════════════════
 * 2. 连点只重置、不叠加：旧定时器必须被清掉
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 2. 连点重置（不叠加两轮窗口）===');
{
    FAKE.now = 5000; FAKE.timers.clear();
    const r = makeReader();
    r._dr_note_flip();
    const old_main = r._dr_flip_win_main_timer;
    advance(100);                       // 仍在 stage 1，旧定时器还在等
    eq('100ms 后仍 stage 1', r._dr_flip_win_stage, 1);
    r._dr_note_flip();                  // 新翻页：必须回到 stage 1 并清旧定时器
    eq('新翻页回到 stage 1', r._dr_flip_win_stage, 1);
    ok('旧的主渲染定时器已被清掉', !FAKE.timers.has(old_main));
    const new_main = r._dr_flip_win_main_timer;
    const mt = FAKE.timers.get(new_main);
    ok('新窗口的主渲染定时器仍在', !!mt);
    if (mt) {
        const remain = mt.due - FAKE.now;
        eq('新窗口从新翻页重新计时（停止 360 + 200）', remain, 360 + 200);
        advance(remain - 1);
        eq('新窗口差 1ms 仍是 stage 1', r._dr_flip_win_stage, 1);
        advance(1);
        eq('新窗口按自己的时刻进入 stage 2', r._dr_flip_win_stage, 2);
    }
    // stage 2 里再来一次翻页：必须退回 stage 1（不是两轮叠加）
    r._dr_note_flip();
    eq('stage 2 的新翻页退回 stage 1', r._dr_flip_win_stage, 1);
    r._dr_flip_window_reset();
}

/* ════════════════════════════════════════════════════════════════════════
 * 3. 切标签 / 旋转 / 关文档：视图代号变化 + 定时器复位
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 3. 视图切换复位（_dr_abort_gesture）===');
for (const what of ['切标签', '旋转', '关文档']) {
    FAKE.now = 9000; FAKE.timers.clear();
    const r = makeReader();
    r._dr_note_flip();
    const gen = r._dr_view_generation;
    r._dr_abort_gesture();               // 三个场景共用同一入口（真方法）
    eq(what + '：视图代号自增', r._dr_view_generation, gen + 1);
    eq(what + '：窗口复位到 stage 0', r._dr_flip_win_stage, 0);
    eq(what + '：主渲染定时器被清', r._dr_flip_win_main_timer, null);
    eq(what + '：其余渲染定时器被清', r._dr_flip_win_other_timer, null);
    eq(what + '：不再有挂起的窗口定时器',
        [...FAKE.timers.values()].filter((t) => String(t.fn).includes('_dr_flip_win')).length, 0);
}
{
    // 迟到的回调：代号不匹配时必须原地作废（即便 reset 没被调用）
    FAKE.now = 12000; FAKE.timers.clear();
    const r = makeReader();
    r._dr_note_flip();
    r._dr_view_generation += 1;          // 模拟视图已切走、但定时器已入队
    advance(360 + 200 + 1000);
    eq('迟到回调不敢推进新视图的阶段', r._dr_flip_win_stage, 1);
    r._dr_flip_window_reset();
}

/* ════════════════════════════════════════════════════════════════════════
 * 4. 渲染入口：按 kind 统计派发（真 _render_pdf_page_direct 门控）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 4. 渲染入口分级（占位 / 整页 / 预渲染）===');
function setupRenderProbe(r, pageCount = 6) {
    const pages = [];
    for (let i = 0; i < pageCount; i++) {
        pages.push({
            index: i, page_num: i + 1, render_mode: 'pdfjs',
            page_element: { style: { width: '800px' }, clientWidth: 800 },
            is_visible: false, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
            pdf_render_promise: null, stroke_history: [], loaded: true,
        });
    }
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 0;
    r.dr_scale = 1;
    r._dr_flip_target = -1;
    r._get_page_aspect = () => 595 / 842;
    r._render_host = { available: true };
    r._ensure_render_host = async () => r._render_host;
    r._get_active_folder = () => ({ pdfDoc: {} });
    r._dr_recover_lost_canvas = () => {};
    r._create_pdf_page_layers = () => {};
    r._dr_page_has_display_content = () => false;
    r._deferred_commits = new Map();
    r._hybrid = null;
    r._pending_first_render = false;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_motion_active = () => false;
    r._RENDER_MAX = 2;
    r._render_in_flight = 0;
    const fired = [];
    r._pdf_desired_render_params = (i, pd, is_pre, is_ph) => {
        fired.push(is_pre ? 'prerender' : is_ph ? 'placeholder' : ('full:' + i));
        throw new Error('__probe_stop__');
    };
    return { pages, fired };
}
async function callRender(r, i, force = false, isPre = false, isPh = false) {
    try { await r._render_pdf_page_direct(i, force, isPre, isPh); }
    catch (e) { if (e.message !== '__probe_stop__') throw e; }
}
{
    FAKE.now = 20000; FAKE.timers.clear();
    const r = makeReader();
    const { fired } = setupRenderProbe(r);
    r._dr_note_flip();
    await callRender(r, 2, false, false, false);        // 非主页面整页
    await callRender(r, 2, false, false, true);         // 占位
    await callRender(r, 2, false, true, false);         // 预渲染
    await callRender(r, 0, false, false, false);        // 主页面（active）整页
    eq('stage 1：只派发占位与主页面整页', JSON.stringify(fired),
        JSON.stringify(['placeholder', 'full:0']));
    fired.length = 0;
    advance(360 + 200);                                 // stage 2
    await callRender(r, 2, false, true, false);
    await callRender(r, 2, false, false, false);
    eq('stage 2：预渲染仍被挡，整页放行', JSON.stringify(fired), JSON.stringify(['full:2']));
    fired.length = 0;
    advance(59800);                                     // stage 3
    await callRender(r, 2, false, true, false);
    eq('stage 3：预渲染放行', JSON.stringify(fired), JSON.stringify(['prerender']));
    r._dr_flip_window_reset();

    // 开发者总开关关闭：即使 stage 0 也不得派发预渲染
    const r2 = makeReader();
    WIN.__devPrerenderScroll = false;
    try {
        const p2 = setupRenderProbe(r2);
        await callRender(r2, 2, false, true, false);
        eq('开关关闭：预渲染入口直接拒绝', p2.fired.length, 0);
        await callRender(r2, 2, false, false, true);
        eq('开关关闭：占位不受影响', JSON.stringify(p2.fired), JSON.stringify(['placeholder']));
        await callRender(r2, 2, false, false, false);
        eq('开关关闭：整页主渲染不受影响', JSON.stringify(p2.fired),
            JSON.stringify(['placeholder', 'full:2']));
    } finally { delete WIN.__devPrerenderScroll; }
}

/* ════════════════════════════════════════════════════════════════════════
 * 5. 防白屏：stage 1 中新进入视口的页必须拿到 0.5x 占位（真 _on_page_visible）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 5. 防白屏：stage 1 仍派发占位 ===');
{
    FAKE.now = 30000; FAKE.timers.clear();
    const r = makeReader();
    const { pages } = setupRenderProbe(r);
    r._dom_virtualize = () => false;
    r._ensure_page_runtime_dom = () => {};
    r._resize_page_layout = () => {};
    r._init_page_tiles = () => {};
    r._update_overlay_size = () => {};
    r._dr_annotation_canvas_allowed = () => true;
    r._dr_flipping_rapidly = () => false;
    r._dr_has_pending_commit = () => false;
    r._page_vis_key = () => 'k';
    r._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: 2 });
    const dispatched = [];
    r._render_pdf_page_direct = (i, force, isPre, isPh) => { dispatched.push({ i, isPre, isPh }); };
    const pd = pages[3];
    pd.is_tiles_initialized = true;
    r._dr_note_flip();
    r._on_page_visible(3);
    eq('stage 1：新进入视口的页立刻派发 0.5x 占位',
        JSON.stringify(dispatched), JSON.stringify([{ i: 3, isPre: false, isPh: true }]));
    // 占位完成后（stage 2）同一页转真实渲染
    pd._dr_placeholder_done = true;
    dispatched.length = 0;
    advance(360 + 200);
    r._on_page_visible(3);
    ok('stage 2：占位完成后转真实渲染',
        dispatched.length === 1 && !dispatched[0].isPh, JSON.stringify(dispatched));
    r._dr_flip_window_reset();
}

/* ════════════════════════════════════════════════════════════════════════
 * 6. 预渲染四条入口 + 开发者总开关（执行型）
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 6. 预渲染入口总开关 ===');
function setupPrerenderEntry(r) {
    const pages = [];
    for (let i = 0; i < 12; i++) {
        pages.push({
            index: i, page_num: i + 1, render_mode: 'pdfjs',
            page_element: { style: { width: '800px' }, clientWidth: 800 },
            is_visible: false, is_virtualized: false, pdf_render_promise: null,
            pdf_render_css_width: 0, pdf_render_dpr: 0, stroke_history: [], loaded: false,
        });
    }
    r.page_manager = { pages_list: pages, current_index: 5, get_page_count: () => pages.length };
    r.active_page_index = 5;
    r.dr_scale = 1;
    r._dr_flip_target = -1;
    r._dom_virtualize = () => false;
    r._mount_allowed_offscreen = () => true;
    r._ensure_page_runtime_dom = () => {};
    r._ensure_page_element = () => {};
    r._get_page_aspect = () => 595 / 842;
    r._render_host = { available: true };
    r._ensure_render_host = async () => r._render_host;
    r._get_active_folder = () => ({ pdfDoc: {} });
    r._dr_recover_lost_canvas = () => {};
    r._create_pdf_page_layers = () => {};
    r._dr_page_has_display_content = () => false;
    r._deferred_commits = new Map();
    r._hybrid = null;
    r._pending_first_render = false;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_motion_active = () => false;
    r._dr_resize_in_progress = () => false;
    r._prerender_enabled = true;
    r._bitmap_cache_max_bytes = 0;     // 预算未知 → Infinity，不因预算少渲染
    r._dr_last_scroll_t = FAKE.now;
    r._dr_scroll_dir = 1;
    r._cached_container_rect = { top: 0, bottom: 900 };
    r._wrapper_keep_distance = 50;
    r._prerender_urgent_span = 8;
    r._prerender_distance = 10;
    r._prerender_candidate_ok = () => true;
    // 本节单独验证「各入口自己的总闸」：渲染入口门控已在第 4 节单独验证，
    // 这里关掉它，否则任何入口的变异都会被最后一道门挡住、看不出差别。
    r._dr_flip_window_blocks_render = () => false;
    const fired = [];
    r._pdf_desired_render_params = (i, pd, is_pre, is_ph) => {
        fired.push(is_pre ? 'prerender' : is_ph ? 'placeholder' : ('full:' + i));
        throw new Error('__probe_stop__');
    };
    return { pages, fired };
}
async function runEntryPoints(r) {
    const { fired } = setupPrerenderEntry(r);
    const out = {};
    // idle 队列：开关关闭时队列必须保持空（不看下游派发，避免被下一道门掩盖）
    r._schedule_prerender([5, 6, 7], 5);
    out.idle_queue = r._prerender_queue.length;
    flushIdles();
    await tick(); await tick();
    out.idle_dispatch = fired.length;
    // ±10 预暖：开关关闭时连 rAF 都不该排
    r._dr_flip_recent_until = 0;
    const realPrerenderPage = r._prerender_page.bind(r);
    r._prerender_page = (idx) => { fired.push('pre:' + idx); };
    const rafBefore = FAKE.rafs.length;
    r._prerender_for_navigation(5);
    out.nav_raf = FAKE.rafs.length > rafBefore;
    flushRafs();
    out.nav_dispatch = fired.filter((x) => String(x).startsWith('pre:')).length;
    r._prerender_page = realPrerenderPage;
    // 紧急泵：开关关闭时不得启动（把 tick 换成记录桩，隔离「启动闸门」本身）
    r._dr_prerender_pumping = false;
    r._dr_prerender_pump_tick = () => {};
    r._dr_start_prerender_pump();
    out.pump_started = r._dr_prerender_pumping === true;
    r._dr_stop_prerender_pump();
    // 直接 _prerender_page
    const beforeDirect = fired.length;
    await Promise.resolve(r._prerender_page(7)).catch(() => {});
    out.direct = fired.length - beforeDirect;
    // idle 队列消费：队列里已有条目时，开关关闭不得调用 _prerender_page
    r._prerender_queue = [6];
    r._is_prerendering = false;
    r._prerender_page = async (idx) => { fired.push('pq:' + idx); };
    const beforePq = fired.length;
    r._process_prerender_queue();
    flushIdles();
    await tick(); await tick();
    out.pq_dispatch = fired.slice(beforePq).filter((x) => String(x).startsWith('pq:')).length;
    r._dr_stop_prerender_pump();
    r._prerender_queue = [];
    r._is_prerendering = false;
    return out;
}
{
    FAKE.now = 40000; FAKE.timers.clear(); FAKE.rafs.length = 0; FAKE.idles.length = 0;
    const rOn = makeReader();
    const on = await runEntryPoints(rOn);
    ok('默认（缺省）行为：idle 队列有排队', on.idle_queue > 0, JSON.stringify(on));
    ok('默认（缺省）行为：idle 队列派发 > 0', on.idle_dispatch > 0, JSON.stringify(on));
    ok('默认（缺省）行为：±10 预暖排 rAF 并派发 > 0', on.nav_raf && on.nav_dispatch > 0, JSON.stringify(on));
    ok('默认（缺省）行为：紧急泵启动', on.pump_started, JSON.stringify(on));
    ok('默认（缺省）行为：_prerender_page 派发 > 0', on.direct > 0, JSON.stringify(on));
    ok('默认（缺省）行为：idle 队列消费派发 > 0', on.pq_dispatch > 0, JSON.stringify(on));
    FAKE.now = 40000; FAKE.rafs.length = 0; FAKE.idles.length = 0;
    WIN.__devPrerenderNav = true; WIN.__devPrerenderScroll = true; WIN.__devPrerenderPrefetch = true;
    const rTrue = makeReader();
    const tr = await runEntryPoints(rTrue);
    delete WIN.__devPrerenderNav; delete WIN.__devPrerenderScroll; delete WIN.__devPrerenderPrefetch;
    eq('显式 true 与缺省逐项一致', JSON.stringify(tr), JSON.stringify(on));
    FAKE.now = 40000; FAKE.rafs.length = 0; FAKE.idles.length = 0;
    WIN.__devPrerenderNav = false; WIN.__devPrerenderScroll = false; WIN.__devPrerenderPrefetch = false;
    const rOff = makeReader();
    const off = await runEntryPoints(rOff);
    delete WIN.__devPrerenderNav; delete WIN.__devPrerenderScroll; delete WIN.__devPrerenderPrefetch;
    eq('开关关闭：idle 队列保持空', off.idle_queue, 0);
    eq('开关关闭：idle 队列零派发', off.idle_dispatch, 0);
    eq('开关关闭：±10 预暖不排 rAF', off.nav_raf, false);
    eq('开关关闭：±10 预暖零派发', off.nav_dispatch, 0);
    eq('开关关闭：紧急泵不启动', off.pump_started, false);
    eq('开关关闭：_prerender_page 零派发', off.direct, 0);
    eq('开关关闭：idle 队列消费零派发', off.pq_dispatch, 0);
    // 1 分钟恢复段也必须服从开关
    FAKE.now = 50000; FAKE.timers.clear();
    WIN.__devPrerenderScroll = false;
    const rStage = makeReader();
    setupPrerenderEntry(rStage);
    let processed = 0;
    rStage._process_prerender_queue = () => { processed++; };
    rStage._dr_flip_window_begin();
    advance(360 + 200 + 59800);
    eq('开关关闭时，60s 恢复段不驱动预渲染', processed, 0);
    delete WIN.__devPrerenderScroll;
    // 运行时收尾：关 → 清队/停泵/撤销排队；开 → 在窗口允许时续跑
    FAKE.now = 60000; FAKE.timers.clear();
    WIN.__devPrerenderScroll = false;
    const rSwitch = makeReader();
    setupPrerenderEntry(rSwitch);
    rSwitch._prerender_queue = [6, 7];
    rSwitch._dr_prerender_pumping = true;
    let cancelled = 0;
    rSwitch._render_host = { available: true, cancel_queued_prerenders: () => { cancelled++; } };
    rSwitch._dr_on_prerender_switch();
    eq('运行时关闭：清空 idle 队列', rSwitch._prerender_queue.length, 0);
    eq('运行时关闭：停泵', rSwitch._dr_prerender_pumping, false);
    eq('运行时关闭：撤销渲染线程里排队的预渲染', cancelled, 1);
    WIN.__devPrerenderScroll = true;
    rSwitch._prerender_queue = [6];
    let processed2 = 0;
    rSwitch._process_prerender_queue = () => { processed2++; };
    rSwitch._dr_on_prerender_switch();
    eq('运行时打开：续跑 idle 队列', processed2, 1);
    delete WIN.__devPrerenderScroll;
}

/* ════════════════════════════════════════════════════════════════════════
 * 7. 双车道：非必要预渲染总并发 <= 2，显示车道优先不变
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 7. 双车道预渲染并发 ===');
class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
const posted = (w, type) => w.posted.filter((x) => x.msg.type === type);
{
    const { PdfRenderLaneManager } = await import('../src/modules/pdf/render-lanes.js');
    const { PdfRenderWorkerHost } = await import('../src/modules/pdf/render-worker-host.js');
    globalThis.Worker = FakeWorker;
    const idle = [];
    const hosts = {};
    const mgr = new PdfRenderLaneManager({
        create_host: (lane, config) => {
            const h = new PdfRenderWorkerHost(config);
            h.available = true;
            const w = new FakeWorker();
            w.onmessage = (e) => h._on_message(e.data);
            h._worker = w;
            hosts[lane] = h;
            return h;
        },
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    const flushIdle = () => { let n = 0; while (idle.length && n++ < 200) idle.shift()(); };
    const doc = { _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 };
    const opening = mgr.ensure_document(doc);
    await tick();
    hosts.display._worker.reply({ type: 'opened', id: posted(hosts.display._worker, 'open').pop().msg.id });
    eq('显示车道打开', await opening, true);
    flushIdle(); await tick();
    hosts.prefetch._worker.reply({ type: 'opened', id: posted(hosts.prefetch._worker, 'open').pop().msg.id });
    await tick(); await tick();

    eq('显示车道预渲染并发上限 1', hosts.display._prerender_max_inflight, 1);
    eq('预取车道预渲染并发上限 1', hosts.prefetch._prerender_max_inflight, 1);
    ok('两条车道合计不超过 2',
        hosts.display._prerender_max_inflight + hosts.prefetch._prerender_max_inflight <= 2);
    ok('显示车道仍给自己留正文槽位', hosts.display._max_inflight > hosts.display._prerender_max_inflight);

    const pending = [];
    for (let i = 1; i <= 4; i++) pending.push(mgr.render(100 + i, 800, 1, true).catch(() => {}));
    flushIdle(); await tick();
    const inflightPre = (h) => [...h._inflight.values()].filter((x) => x.is_prerender).length;
    const dPre = inflightPre(hosts.display), pPre = inflightPre(hosts.prefetch);
    ok('实际在途非必要预渲染 <= 2（实测 ' + (dPre + pPre) + '）', dPre + pPre <= 2);
    // 显示车道有需求时不派发预取（优先级不因开关/窗口变化）
    const visible = mgr.render(200, 800, 1);
    flushIdle(); await tick();
    const pBefore = posted(hosts.prefetch._worker, 'render').length;
    mgr.render(201, 800, 1, true).catch(() => {});
    flushIdle(); await tick();
    eq('显示车道有需求时不派发预取', posted(hosts.prefetch._worker, 'render').length, pBefore);
    hosts.display._worker.reply({
        type: 'render-done', req: posted(hosts.display._worker, 'render').pop().msg.req,
        bitmap: { close() {} }, width: 8, height: 8,
    });
    const vs = await settle(visible, 'display-visible');
    ok('可见页请求在超时前结清', !('timeout' in vs));
    // 开发者开关关闭：预取车道不派发
    // 先把之前排队的预渲染全部排空：否则「关掉开关后还派发了一条」分不清
    // 是新请求漏过闸门，还是旧队列在继续消费。
    for (let guard = 0; guard < 12; guard++) {
        flushIdle(); await tick();
        const id = [...hosts.prefetch._inflight.keys()][0];
        if (id === undefined) {
            if (hosts.prefetch._queue.length === 0) break;
            continue;
        }
        hosts.prefetch._worker.reply({ type: 'render-done', req: id, bitmap: { close() {} }, width: 8, height: 8 });
        await tick();
    }
    globalThis.window = { __devPrerenderPrefetch: false };
    const wantedOrig = mgr._prefetch_wanted.bind(mgr);
    mgr._prefetch_wanted = () => true;   // 让预取窗口排队的判定不影响本项：只看派发闸门
    try {
        const before = posted(hosts.prefetch._worker, 'render').length;
        const pOff = mgr.render(300, 800, 1, true);
        mgr._maybe_schedule_prefetch();
        flushIdle(); await tick();
        eq('开关关闭：预取车道零派发', posted(hosts.prefetch._worker, 'render').length, before);
        const ps = await settle(pOff, 'prefetch-off');
        eq('开关关闭：按取消语义静默结束', ps.e?.name, 'RenderingCancelledException');
    } finally {
        mgr._prefetch_wanted = wantedOrig;
        delete globalThis.window;
    }
    mgr.destroy();
}

/* ════════════════════════════════════════════════════════════════════════
 * 8. 开发者开关：设置接线 / Rust 默认 / 9 语言包
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 8. 开发者开关接线 ===');
{
    const rs = read('src-tauri/src/lib.rs');
    const defaults = /fn config_fetch_default\(\)[\s\S]*?\n\}/.exec(rs);
    ok('Rust 默认值表存在', !!defaults);
    ok('Rust 默认 devPrerender = true（保持现有行为）',
        !!defaults && /"devPrerender":\s*true/.test(defaults[0]));
    const init = stripComments(read('src/init.js'));
    ok('init.js 镜像：正向键，缺省为开',
        init.includes('window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) !== false;')
        && init.includes('window.__devPrerenderScroll = (settings.devPrerenderScroll ?? _devPrerenderMaster) !== false;'));
    const main = stripComments(read('src/main.js'));
    ok('main.js settings-changed 同步镜像',
        main.includes('window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) !== false;')
        && main.includes('window.__devPrerenderScroll = (settings.devPrerenderScroll ?? _devPrerenderMaster) !== false;')
        && main.includes('window.__devPrerenderPrefetch = (settings.devPrerenderPrefetch ?? _devPrerenderMaster) !== false;'));
    ok('main.js settings-changed 调用阅读器即时收尾',
        /settings\.devPrerenderNav !== undefined[\s\S]{0,900}?_dr_on_prerender_switch\?\.\(\)/.test(main)
        && /devPrerenderScroll/.test(main) && /devPrerenderPrefetch/.test(main));
    const dev = stripComments(read('src/modules/developer/developer-options.js'));
    ok('开发者页登记拆分后的预渲染开关（键名即 Rust 键）',
        /key: 'devPrerenderNav', id: 'devPrerenderNavToggle'/.test(dev)
        && /key: 'devPrerenderScroll', id: 'devPrerenderScrollToggle'/.test(dev)
        && /key: 'devPrerenderPrefetch', id: 'devPrerenderPrefetchToggle'/.test(dev));
    ok('开发者页回显兼容旧 devPrerender 默认开',
        /devPrerenderNav:\s*\(s\.devPrerenderNav \?\? \(s\.devPrerender !== false\)\) !== false/.test(dev)
        && /devPrerenderScroll:\s*\(s\.devPrerenderScroll \?\? \(s\.devPrerender !== false\)\) !== false/.test(dev)
        && /devPrerenderPrefetch:\s*\(s\.devPrerenderPrefetch \?\? \(s\.devPrerender !== false\)\) !== false/.test(dev));
    const localeDir = path.join(ROOT, 'src/locales');
    const files = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json')).sort();
    eq('语言包数量', files.length, 9);
    const missing = [];
    for (const f of files) {
        const j = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
        if (typeof j.developer?.prerender !== 'string' || !j.developer.prerender) missing.push(f + ':prerender');
        if (typeof j.developer?.prerenderHint !== 'string' || !j.developer.prerenderHint) missing.push(f + ':prerenderHint');
    }
    eq('9 个语言包都有 prerender / prerenderHint', missing.join(','), '');
}

/* ════════════════════════════════════════════════════════════════════════
 * 9. 开发者面板执行：默认勾选、关闭后保存到自己的键
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 9. 开发者面板（执行型）===');
{
    class MockEl {
        constructor(tag) {
            this.tagName = String(tag).toUpperCase();
            this.children = []; this.listeners = {}; this.style = {}; this.attrs = {};
            this.id = ''; this.className = ''; this.textContent = ''; this.checked = false; this.value = '';
        }
        appendChild(c) { this.children.push(c); return c; }
        replaceChildren(...nodes) { this.children = nodes; }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
        dispatch(type) { (this.listeners[type] || []).forEach((fn) => fn()); }
        walk(out = []) { out.push(this); for (const c of this.children) if (c instanceof MockEl) c.walk(out); return out; }
    }
    const page = new MockEl('div');
    page.id = 'pageDevOptions';
    const doc = {
        createElement: (tag) => new MockEl(tag),
        createTextNode: (t) => ({ text: String(t) }),
        getElementById: (id) => page.walk().find((n) => n.id === id) || null,
    };
    const saved = [];
    const win = {
        i18n: { format_translate: (k) => k },
        settings_save_all_local: (patch) => { saved.push(patch); return Promise.resolve(true); },
    };
    const sandbox = { window: win, document: doc, console, setTimeout, clearTimeout };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(read('src/modules/developer/developer-options.js'), sandbox, { filename: 'developer-options.js' });
    const show = sandbox.developer_options_show_main;
    show(0.4, 4, true, 60, 30, false, false, {});
    const navToggle = doc.getElementById('devPrerenderNavToggle');
    const scrollToggle = doc.getElementById('devPrerenderScrollToggle');
    const prefetchToggle = doc.getElementById('devPrerenderPrefetchToggle');
    ok('面板构造出拆分后的预渲染开关', !!(navToggle && scrollToggle && prefetchToggle));
    eq('缺省时回显为开（正向键）', [navToggle?.checked, scrollToggle?.checked, prefetchToggle?.checked].join(','), 'true,true,true');
    doc.getElementById('devPrerenderScrollToggle').checked = false;
    doc.getElementById('devPrerenderScrollToggle').dispatch('change');
    eq('关闭后保存到 devPrerenderScroll', JSON.stringify(saved), JSON.stringify([{ devPrerenderScroll: false }]));
    show(0.4, 4, true, 60, 30, false, false, { devPrerender: false });
    eq('旧 devPrerender=false 兼容回显为关',
        [doc.getElementById('devPrerenderNavToggle').checked,
         doc.getElementById('devPrerenderScrollToggle').checked,
         doc.getElementById('devPrerenderPrefetchToggle').checked].join(','), 'false,false,false');
}

/* ════════════════════════════════════════════════════════════════════════
 * 10. 常驻源码不变式
 * ════════════════════════════════════════════════════════════════════════ */
console.log('\n=== 10. 源码不变式 ===');
{
    const clean = stripComments(RAW);
    eq('预渲染总闸只在 flip-window.js 定义一次', (clean.match(/_prerender_allowed\(\)\s*\{/g) || []).length, 1);
    ok('预取车道也读同一个正向开关',
        /_prerender_switch_allows/.test(stripComments(read('src/modules/pdf/render-lanes.js'))));
    ok('预渲染入口都经过总闸', (() => {
        const pr = stripComments(read('src/modules/pdf/reader/pages-render.js'));
        return /_schedule_prerender\(page_indices, active_page\) \{[\s\S]{0,400}?_prerender_allowed/.test(pr) &&
            /_prerender_for_navigation\(target_index\) \{[\s\S]{0,400}?_prerender_nav_allowed/.test(pr) &&
            /_dr_start_prerender_pump\(\) \{[\s\S]{0,400}?_prerender_allowed/.test(pr) &&
            /_dr_prerender_pump_tick\(\) \{[\s\S]{0,600}?_prerender_allowed/.test(pr) &&
            /async _prerender_page\(page_index, skip_mount_gate = false\) \{[\s\S]{0,400}?_prerender_allowed/.test(pr) &&
            /_process_prerender_queue\(\) \{[\s\S]{0,700}?_prerender_allowed/.test(pr);
    })());
}

console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
