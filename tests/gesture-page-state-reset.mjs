/**
 * gesture-page-state-reset.mjs —— 缩放/移动偶发白屏的执行型回归守卫
 *
 * 根因：占位图资格（_dr_placeholder_done）与挂起提交标志（_dr_commit_pending）
 * 都是「页面当前可见」前提下的逐页状态。页面在手势期离开视口时，占位结果会被
 * commit 的 is_visible 守卫丢弃、挂起提交持的又是旧几何下的位图；但这两个标志
 * 此前没有被复位。页面在**同一段手势里**回到视口时：
 *   - _on_page_visible 的占位分支被 _dr_placeholder_done 残留挡住；
 *   - _render_pdf_page_direct 又被 _dr_renders_paused() 挡住；
 *   - pending 标志残留时连守卫也直接返回；
 * 结果：新挂上的空白画布整段手势期无人上屏 —— 即偶发白屏。
 *
 * 本测试从真实源码切出类体执行，验证隐藏/卸载路径复位了这些状态，
 * 并验证 pending 守卫以「挂起表」为权威（标志残留可自愈）。
 *
 * 用法：node tests/gesture-page-state-reset.mjs
 */
import fs from 'node:fs';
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
if (start < 0 || end < 0) throw new Error('找不到类边界');

class ProbeBitmap {
    constructor(w = 100, h = 100) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}

const timers = [];
const window = { state: {}, DRAW_CONFIG: {}, innerWidth: 1600, innerHeight: 900 };
const document = {
    getElementById: () => null,
    createElement(tag) {
        if (tag !== 'canvas') return { style: {}, appendChild() {}, getContext() { return {}; } };
        let w = 0, h = 0;
        return {
            className: '', style: {}, parentNode: null, __pooled: false,
            get width() { return w; },
            set width(v) { w = v; },
            get height() { return h; },
            set height(v) { h = v; },
            getContext() { return { setTransform() {}, drawImage() {} }; },
            removeChild() {},
        };
    },
    addEventListener() {}, body: { appendChild() {} }, activeElement: null,
};
const quietConsole = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
const R = new Function('window', 'document', 'performance', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;'
)(window, document, { now: () => 1000 }, (fn) => { timers.push(fn); return timers.length; },
  () => {}, undefined, (fn) => { timers.push(fn); return timers.length; }, () => {},
  ProbeBitmap, async () => new ProbeBitmap(), { getItem: () => null }, () => ({}),
  function RO() {}, function IO() {}, quietConsole, function W() {});

function makePage() {
    return {
        is_visible: true,
        page_element: { style: { width: '800px', height: '1132px' } },
        pdf_canvas: { width: 800, height: 1132, __pooled: false, parentNode: null, style: {},
            getContext: () => ({ setTransform() {}, drawImage() {} }) },
        pdf_render_css_width: 800,
        pdf_render_dpr: 1,
        pdf_render_seq: 7,
        pdf_render_promise: null,
        pdf_render_inflight: { css_w: 800, dpr: 1 },
        _dr_placeholder_done: true,
        _dr_commit_pending: true,
        _visible_cleanup_timeout_id: 99,
        render_mode: 'pdfjs',
    };
}

/* ══════════ 1. _on_page_hidden 复位手势期逐页状态 ══════════ */
console.log('=== 1. _on_page_hidden 复位（手势期离屏） ===');
{
    const r = new R();
    const pd = makePage();
    r.page_manager = { pages_list: [pd] };
    let cached = 0;
    r._bitmap_cache_put = () => { cached++; };

    const bm = new ProbeBitmap(800, 1132);
    r._deferred_commits.set(0, {
        page_index: 0, page_data: pd, source: bm, src_w: 800, src_h: 1132,
        css_w: 800, target_dpr: 1, my_seq: 7, is_prerender: false, cacheable: true,
        is_placeholder: false,
    });

    r._on_page_hidden(0);

    eq('可见性已清除', pd.is_visible, false);
    ok('占位资格复位（回视可重新发起 0.5x 占位）', pd._dr_placeholder_done === false);
    ok('pending 标志清除', pd._dr_commit_pending === false);
    ok('在途参数快照清除', pd.pdf_render_inflight === null);
    ok('画布已归还且引用清空', pd.pdf_canvas === null && pd.pdf_render_css_width === 0);
    eq('挂起表已清空', r._deferred_commits.size, 0);
    eq('旧位图按归属入缓存（没有白做栅格化）', cached, 1);
}

/* ══════════ 2. _release_pdf_page_render 同样复位 ══════════ */
console.log('\n=== 2. 虚拟化卸载同样复位 ===');
{
    const r = new R();
    const pd = makePage();
    pd.pdf_canvas = null;
    pd.pdf_render_css_width = 0;
    r.page_manager = { pages_list: [pd] };
    let cached = 0;
    r._bitmap_cache_put = () => { cached++; };
    r._bitmap_cache_peek = () => null;
    r._pdf_motion_dpr_active = () => false;
    r._deferred_commits.set(0, {
        page_index: 0, page_data: pd, source: new ProbeBitmap(), src_w: 100, src_h: 100,
        css_w: 800, target_dpr: 1, my_seq: 7, is_prerender: false, cacheable: true,
        is_placeholder: false,
    });

    r._release_pdf_page_render(0);

    ok('卸载后 pending 标志清除', pd._dr_commit_pending === false);
    ok('卸载后占位资格复位', pd._dr_placeholder_done === false);
    ok('卸载后在途参数快照清除', pd.pdf_render_inflight === null);
    eq('卸载后挂起表已清空', r._deferred_commits.size, 0);
    eq('卸载后位图入缓存', cached, 1);
}

/* ══════════ 3. pending 守卫以挂起表为权威（执行真实 _render_pdf_page_direct） ══════════ */
console.log('\n=== 3. 标志残留不挡渲染（自愈） ===');
{
    const r = new R();
    ok('标志 true 但无任务 → 不视为挂起', r._dr_has_pending_commit(0) === false);
    r._deferred_commits.set(0, { page_data: {} });
    ok('挂起表有任务 → 视为挂起', r._dr_has_pending_commit(0) === true);
    r._deferred_commits.clear();

    // 页面回视、手势已结束：即使旧标志残留，也必须真正进入渲染管线
    const pd = makePage();
    pd.pdf_canvas = null;
    pd.pdf_render_css_width = 0;
    pd._dr_commit_pending = true; // 残留标志，挂起表为空
    pd.page_element = { style: { width: '800px' }, prepend() {} };
    r.page_manager = { pages_list: [pd] };
    r.is_open = true;
    r._dr_renders_paused = () => false;
    r._hybrid = null;
    r._pending_first_render = false;
    r._render_host = null;
    r._ensure_render_host = async () => null;
    r._create_pdf_page_layers = () => {};
    r._bitmap_cache_get = () => null;
    r._bitmap_cache_peek = () => null;
    r._acquire_display_canvas = () => ({ width: 0, height: 0, style: {}, parentNode: null,
        getContext: () => ({ setTransform() {}, drawImage() {} }) });
    r._release_display_canvas = () => {};
    r._get_active_folder = () => ({ pdfDoc: { getPage: async () => { throw new Error('stop-here'); } } });
    r._handle_render_failure = () => {};
    let desiredCalls = 0;
    r._pdf_desired_render_params = () => { desiredCalls++; throw new Error('stop-here'); };

    // force=false：旧实现的 pending 守卫会在这里直接 return，desiredCalls 保持 0
    try {
        await r._render_pdf_page_direct(0, false);
    } catch (_) { /* 哨兵异常：证明已走过守卫进入渲染管线 */ }
    eq('残留 pending 标志没有挡住回视后的渲染', desiredCalls, 1);
}

/* ══════════ 4. 源码位置守卫（去注释后匹配，避免注释里的标识符误命中） ══════════ */
console.log('\n=== 4. 源码守卫 ===');
{
    const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const src = strip(SRC);
    const body = (name, next) => {
        const i = src.indexOf(name);
        const j = src.indexOf(next, i);
        return src.slice(i, j < 0 ? src.length : j);
    };
    const hidden = body('_on_page_hidden(page_index)', '_on_page_hidden');
    // 用下一个方法名定位更稳：_on_page_hidden 后面是 _load_pdf_page
    const hiddenBody = src.slice(src.indexOf('_on_page_hidden(page_index)'), src.indexOf('async _load_pdf_page'));
    ok('_on_page_hidden 复位占位资格', /_dr_placeholder_done\s*=\s*false/.test(hiddenBody));
    ok('_on_page_hidden 丢弃挂起提交', hiddenBody.includes('_dr_cancel_page_deferred_commit(page_index)'));

    const releaseStart = src.indexOf('_release_pdf_page_render(page_index) {');
    const releaseBody = src.slice(releaseStart,
        src.indexOf('_pdf_page_cache_evict()', releaseStart));
    ok('_release_pdf_page_render 丢弃挂起提交', releaseBody.includes('_dr_cancel_page_deferred_commit(page_index)'));

    const visibleBody = src.slice(src.indexOf('_on_page_visible(page_index)'), src.indexOf('_on_page_hidden(page_index)'));
    ok('占位分支以挂起表为权威', visibleBody.includes('!this._dr_has_pending_commit(page_index)'));

    const renderBody = src.slice(src.indexOf('async _render_pdf_page_direct('), src.indexOf('_pdf_commit_render_result(page_index'));
    ok('渲染入口以挂起表为权威', renderBody.includes('if (!force && this._dr_has_pending_commit(page_index)) return;'));
    void hidden;
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
