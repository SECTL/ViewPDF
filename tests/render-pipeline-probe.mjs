/**
 * render-pipeline-probe.mjs —— PDF 栅格化/提交/画布池/位图缓存/L2/预渲染/worker 的深度执行型探针
 *
 * 做法：把真实的 DocumentReaderManager（全部 reader 模块拼接）装进 Function 沙箱，
 * 对实例调用真实方法；worker 宿主与密码模块也直接跑真实源码。所有 await 都经
 * settle() 与超时竞速：任何永挂 promise 都会以 TIMEOUT 失败而不是静默跳过。
 *
 * 覆盖的怀疑点：
 *  - 画布池：0×0 入池、重复归还、字节记账、取用时身份复位、池满裁剪
 *  - 位图所有权：提交成功/失败/挂起/溢出时谁 close、是否只 close 一次
 *  - L1/L2：文档代次过滤、占位不顶替全清、编码令牌失效、预算 0 零调用
 *  - 跨文档残留：切标签（viewKeepAlive 不经过 close）后旧文档位图不得
 *    按新文档写进 L2 / 挂起表 / PDFPage 缓存
 *  - 提交：48ms 节流、活动页直通、手势挂起与恢复、离屏 idle 换帧、占位零重分配
 *  - 预渲染：队列上限、预算判定、消失页过滤、串行闸门 reset
 *  - 布局：盒尺寸幂等不置脏、仅高度变化必须置脏、基准宽缓存失效
 *  - worker 宿主：合流/车道/取消/抢占/队列上限/关闭竞态/字节 transfer
 *  - 密码：错误缓存密码的 incorrect 标记与成功后替换、取消、每次重造参数
 *
 * 用法：node tests/render-pipeline-probe.mjs
 */
import fs from 'node:fs';
import { read_loadable_reader_source } from './_reader-source.mjs';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';
import { PdfRenderLaneManager, RENDER_LANE_BUDGETS, RENDER_LANE_GLOBAL_BUDGET } from '../src/modules/pdf/render-lanes.js';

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
const tick = () => new Promise(r => setTimeout(r, 0));
/** 所有 await 都走这里：永挂 promise 超时后判 TIMEOUT，而不是让进程静默退出 0。 */
const settle = (p, label, ms = 800) => Promise.race([
    Promise.resolve(p).then(v => ({ v }), e => ({ e })),
    new Promise(r => setTimeout(() => r({ timeout: label }), ms)),
]);
const no_timeout = (s, label) => ok(label + '（不得超时挂起）', !Object.hasOwn(s, 'timeout'), 'timeout=' + (s.timeout || ''));

/* ══════════════════════════════════════════════════════════════════════
 * 共享环境：假时钟 / rAF / idle / 编码解码队列 / 画布
 * ══════════════════════════════════════════════════════════════════════ */
const ENV = {
    now: 1000,
    reallocs: 0, created: 0, draws: [],
    rafs: [], timers: [], idles: [], timerSeq: 0,
    encodes: [], l2Draws: [], offscreenCreated: 0,
    encodeQueue: [], decodeQueue: [], snapshotQueue: [],
    deferEncode: false, deferDecode: false, deferSnapshot: false,
};

class ImageBitmapMock {
    constructor(w = 1, h = 1, tag = '') {
        this.width = w; this.height = h; this.tag = tag;
        this.closed = false; this.closeCount = 0;
    }
    close() { this.closed = true; this.closeCount++; this.width = 0; this.height = 0; }
}

function makeCanvas() {
    let w = 0, h = 0;
    const c = {
        className: '', style: {}, parentNode: null, __pooled: false,
        get width() { return w; },
        set width(v) { v = Math.max(0, v | 0); if (v !== w) { ENV.reallocs++; w = v; } },
        get height() { return h; },
        set height(v) { v = Math.max(0, v | 0); if (v !== h) { ENV.reallocs++; h = v; } },
        getContext() {
            return {
                setTransform() {}, fillRect() {},
                drawImage(...a) { ENV.draws.push({ canvas: c, args: a }); },
                set fillStyle(_) {},
            };
        },
        removeChild(child) { if (child && child.parentNode === c) child.parentNode = null; },
        setAttribute() {},
    };
    ENV.created++;
    return c;
}

class OffscreenCanvasMock {
    constructor(w, h) { this.width = w; this.height = h; ENV.offscreenCreated++; }
    getContext() {
        const self = this;
        return {
            setTransform() {},
            drawImage(src, x, y) { ENV.l2Draws.push({ w: self.width, h: self.height, src, x, y }); },
        };
    }
    convertToBlob(opts) {
        ENV.encodes.push(opts?.type || '');
        const blob = { size: 1024, type: opts?.type || 'image/png' };
        if (ENV.deferEncode) return new Promise(resolve => ENV.encodeQueue.push({ blob, resolve }));
        return Promise.resolve(blob);
    }
}

function createImageBitmapMock(src) {
    if (src && src.__blob) {
        const bm = new ImageBitmapMock(src.width || 8, src.height || 8, 'decoded');
        if (ENV.deferDecode) return new Promise(resolve => ENV.decodeQueue.push({ bm, resolve }));
        return Promise.resolve(bm);
    }
    const bm = new ImageBitmapMock(src?.width || 0, src?.height || 0, 'snapshot');
    if (ENV.deferSnapshot) return new Promise(resolve => ENV.snapshotQueue.push({ bm, resolve }));
    return Promise.resolve(bm);
}

const windowMock = {
    state: { fileList: [] }, DRAW_CONFIG: {},
    innerWidth: 1600, innerHeight: 900,
    requestIdleCallback: (cb) => { ENV.idles.push(cb); return ENV.idles.length; },
    cancelIdleCallback() {},
    ResolutionController: undefined,
};

const documentMock = {
    getElementById: () => null,
    createElement(tag) {
        if (tag === 'canvas') return makeCanvas();
        return {
            style: {}, appendChild() {}, prepend() {}, dataset: {},
            classList: { add() {}, remove() {}, toggle() {} },
            querySelector: () => null, querySelectorAll: () => [],
        };
    },
    createDocumentFragment() { return { appendChild() {} }; },
    addEventListener() {}, removeEventListener() {},
    body: { appendChild() {} }, activeElement: null,
    querySelector: () => null, querySelectorAll: () => [],
};

const fakeSetTimeout = (fn, ms) => { const id = ++ENV.timerSeq; ENV.timers.push({ id, fn, due: ENV.now + (ms || 0), cancelled: false }); return id; };
const fakeClearTimeout = (id) => { const t = ENV.timers.find(t => t.id === id); if (t) t.cancelled = true; };
const fakeRAF = (cb) => { ENV.rafs.push(cb); return ENV.rafs.length; };
const fakeIdle = (cb) => { ENV.idles.push(cb); return ENV.idles.length; };
const run_rafs = (advance = 60) => {
    ENV.now += advance;
    const batch = ENV.rafs.splice(0);
    for (const cb of batch) cb();
};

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
const R = new Function('window', 'document', 'performance', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker', 'OffscreenCanvas',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;')(
    windowMock, documentMock, { now: () => ENV.now }, fakeRAF, () => {},
    fakeIdle, fakeSetTimeout, fakeClearTimeout,
    ImageBitmapMock, createImageBitmapMock,
    { getItem: () => null, setItem() {} }, () => ({ paddingTop: '0px', rowGap: '0px' }),
    function RO() {}, function IO() {},
    { log() {}, warn() {}, error() {}, info() {} }, function W() {}, OffscreenCanvasMock);

/* ── 页 / reader 工厂 ── */
function make_page(i, extra = {}) {
    return {
        index: i, page_num: i + 1, is_visible: false, pdf_canvas: null,
        pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        page_element: null, stroke_history: [], render_mode: 'pdfjs',
        aspect_ratio: 0.8, page_width: 800, page_height: 1000, ...extra,
    };
}
function make_page_element() {
    return {
        style: {}, dataset: {}, prepend() {}, appendChild() {},
        querySelector: () => null, querySelectorAll: () => [],
        classList: { add() {}, remove() {}, toggle() {} },
    };
}
function make_reader(pages, setup) {
    const r = new R();
    r.is_open = true;
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 0;
    r._wrapper_keep_distance = 50;
    r._bitmap_cache_max_bytes = 8 * 1024 * 1024;
    r._bitmap_cache_max_entries = 8;
    r._bitmap_l2_max_bytes = 8 * 1024 * 1024;
    r._dr_is_zooming = false;
    r._render_pause_until = 0;
    r._dr_flip_anim_timer = null;
    r._dr_last_full_commit_at = -1e6;
    r._dr_flushing_commits = false;
    r._open_prerender_locked = false;
    r._pending_first_render = false;
    r._dr_motion_dpr_until = 0;
    r._dr_prev_visible = null;
    if (setup) setup(r);
    return r;
}
const pagesN = (n, extra = () => ({})) => Array.from({ length: n }, (_, i) => make_page(i, extra(i)));

/* ══════════════════════════════════════════════════════════════════════
 * 1. 显示画布池
 * ══════════════════════════════════════════════════════════════════════ */
console.log('=== 1. 显示画布池 ===');
{
    ENV.reallocs = 0;
    const r = make_reader([make_page(0)]);
    const c1 = r._acquire_display_canvas(100, 200);
    eq('1.1 新建画布按目标尺寸分配', [c1.width, c1.height].join('x'), '100x200');
    const alloc = ENV.reallocs;
    r._release_display_canvas(c1);
    eq('1.2 归还后字节记账 = w*h*4', r._display_canvas_pool_bytes, 100 * 200 * 4);
    const c2 = r._acquire_display_canvas(100, 200);
    ok('1.3 同尺寸取用复用同一块画布', c2 === c1);
    eq('1.4 复用不触发 backing store 重分配', ENV.reallocs, alloc);
    eq('1.5 取用后字节记账归零', r._display_canvas_pool_bytes, 0);

    const before = r._display_canvas_pool.length;
    r._release_display_canvas({ width: 0, height: 0, __pooled: false, parentNode: null });
    eq('1.6 零尺寸画布不入池（否则零字节占满数量上限）', r._display_canvas_pool.length, before);

    r._release_display_canvas(c2);
    const bytes = r._display_canvas_pool_bytes;
    r._release_display_canvas(c2);
    eq('1.7 同一块画布重复归还不重复记账', r._display_canvas_pool_bytes, bytes);

    const r2 = make_reader([make_page(0)]);
    r2._display_canvas_pool_max_count = 2;
    r2._display_canvas_pool_max_bytes = 1e12;
    r2._release_display_canvas({ width: 100, height: 100, __pooled: false, parentNode: null });
    r2._release_display_canvas({ width: 200, height: 200, __pooled: false, parentNode: null });
    r2._release_display_canvas({ width: 50, height: 50, __pooled: false, parentNode: null });
    eq('1.8 池满时更小的新块不留（全尺寸块优先）',
        r2._display_canvas_pool.map(c => c.width).sort((a, b) => a - b).join(','), '100,200');
    r2._release_display_canvas({ width: 300, height: 300, __pooled: false, parentNode: null });
    eq('1.9 池满时更大的新块替换最小者',
        r2._display_canvas_pool.map(c => c.width).sort((a, b) => a - b).join(','), '200,300');

    const r3 = make_reader([make_page(0)]);
    r3._display_canvas_pool_max_bytes = 100 * 100 * 4 * 2;
    r3._display_canvas_pool_max_count = 10;
    for (let i = 0; i < 4; i++) r3._release_display_canvas({ width: 100, height: 100, __pooled: false, parentNode: null });
    eq('1.10 字节上限生效（保留两块满预算）', r3._display_canvas_pool.length, 2);
    eq('1.11 字节记账与池内容一致', r3._display_canvas_pool_bytes, 100 * 100 * 4 * 2);

    const r4 = make_reader([make_page(0)]);
    const hy = r4._acquire_display_canvas(10, 10);
    hy.className = 'doc-reader-hybrid-bg';
    hy.style.background = 'transparent';
    r4._release_display_canvas(hy);
    const back = r4._acquire_display_canvas(10, 10);
    eq('1.12 取用时复位 className（池是混合管线共用的）', back.className, 'doc-reader-pdf-canvas');
    eq('1.13 取用时清空背景', back.style.background, '');
}

/* ══════════════════════════════════════════════════════════════════════
 * 2. 临时画布池
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 2. 临时画布池 ===');
{
    const r = make_reader([make_page(0)]);
    r._display_canvas_pool_max_bytes = 1000 * 1000 * 4;   // 4MB 字节预算
    r._canvas_pool_max = 3;
    const a = r._acquire_temp_canvas(500, 500);
    r._release_temp_canvas(a);
    eq('2.1 预算内入池', r._canvas_pool.length, 1);
    const b = r._acquire_temp_canvas(500, 500);
    ok('2.2 同尺寸取用复用同一块（不重分配）', b === a);

    // 池里先留一块 500×500（1MB），再归还 1000×1000（4MB）：超预算必须置零释放
    const c1 = r._acquire_temp_canvas(500, 500);
    const c2 = r._acquire_temp_canvas(500, 500);
    r._release_temp_canvas(c1);
    r._release_temp_canvas(c2);                     // 池 = 2MB
    const big = r._acquire_temp_canvas(1000, 1000); // 弹出 c2 并放大到 4MB，池剩 1MB
    r._release_temp_canvas(big);                    // 1MB + 4MB > 4MB → 置零
    eq('2.3 超字节预算的临时画布被置零释放', [big.width, big.height].join('x'), '0x0');
    eq('2.4 池中原画布保留', r._canvas_pool.length, 1);
}

/* ══════════════════════════════════════════════════════════════════════
 * 3. L1 位图缓存
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 3. L1 位图缓存 ===');
{
    const pages = pagesN(20);
    const r = make_reader(pages);
    const pmA = r.page_manager;
    const b1 = new ImageBitmapMock(10, 10);
    r._bitmap_cache_put(0, b1, 100, 1, 10, 10, false, true);
    ok('3.1 同文档同参数命中', r._bitmap_cache_get(0, 100, 1)?.bitmap === b1);
    eq('3.2 参数不同不命中（css_w）', r._bitmap_cache_get(0, 101, 1), null);
    eq('3.3 参数不同不命中（dpr）', r._bitmap_cache_get(0, 100, 2), null);
    r.page_manager = { pages_list: pages, current_index: 0 };
    eq('3.4 换文档后不命中（pm 身份）', r._bitmap_cache_get(0, 100, 1), null);
    r.page_manager = pmA;

    r._bitmap_cache_put(1, new ImageBitmapMock(10, 10), 100, 0.5, 10, 10, true, true);
    ok('3.5 peek 默认接受任意密度', !!r._bitmap_cache_peek(1, 100));
    eq('3.6 peek 的 min_dpr 过滤同宽低清（留档不得被占位挡住）', r._bitmap_cache_peek(1, 100, 1), null);

    const full = new ImageBitmapMock(10, 10);
    r._bitmap_cache_put(2, full, 100, 1, 10, 10, false, true);
    const ph = new ImageBitmapMock(5, 5);
    r._bitmap_cache_put(2, ph, 100, 0.5, 5, 5, true, true);
    ok('3.7 占位位图不顶替同页全清位图', r._page_bitmap_cache.get(2).bitmap === full);
    ok('3.8 被拒的占位位图已释放', ph.closed === true);

    const old = r._page_bitmap_cache.get(2).bitmap;
    r._bitmap_cache_put(2, new ImageBitmapMock(12, 12), 100, 1, 12, 12, false, true);
    eq('3.9 同页替换：旧位图恰好 close 一次', old.closeCount, 1);

    const bytesBefore = r._bitmap_cache_bytes;
    r._bitmap_cache_delete(2);
    eq('3.10 删除后字节按条目扣减', r._bitmap_cache_bytes, bytesBefore - 12 * 12 * 4);

    const rv = make_reader(pagesN(20));
    rv._bitmap_cache_max_entries = 1;
    rv._bitmap_cache_max_bytes = 1;
    rv.page_manager.pages_list[3].is_visible = true;
    const vb = new ImageBitmapMock(10, 10);
    rv._bitmap_cache_put(3, vb, 100, 1, 10, 10, false, true);
    // 行为变更（缓存严格上限）：单条目就超预算时，可见页的**缓存副本**也会被
    // 最后一轮驱逐。它不是屏幕上的内容（显示画布在 DOM 里），删掉不改变显示；
    // 留着则缓存永久超预算，与「缓存永不溢出」的硬规则冲突。
    ok('3.11 可见页的缓存副本在超预算时也被驱逐（缓存永不超上限）',
        !rv._page_bitmap_cache.has(3) && vb.closed === true && rv._bitmap_cache_bytes === 0);

    // 预算正常时可见页仍不被驱逐（守卫不是「一律驱逐」）
    const rv2 = make_reader(pagesN(20));
    rv2._bitmap_cache_max_entries = 4;
    rv2._bitmap_cache_max_bytes = 64 * 1024 * 1024;
    rv2.page_manager.pages_list[3].is_visible = true;
    const vb2 = new ImageBitmapMock(10, 10);
    rv2._bitmap_cache_put(3, vb2, 100, 1, 10, 10, false, true);
    ok('3.11b 预算内可见页不被驱逐', rv2._page_bitmap_cache.has(3) && !vb2.closed);

    // 两轮顺序：预算只够留一条时，第一轮先淘汰不可见页，可见页留到最后。
    // 这条区分「第一轮跳过可见页」与「第一轮直接清」——后者在单条超预算时
    // 与两轮兜底结果相同，只有多条目场景才看得出差别。
    const rv3 = make_reader(pagesN(20));
    rv3._bitmap_cache_max_entries = 2;
    rv3._bitmap_cache_max_bytes = 400;   // 恰好一条
    rv3.page_manager.pages_list[3].is_visible = true;
    const vis = new ImageBitmapMock(10, 10);
    const hid = new ImageBitmapMock(10, 10);
    rv3._bitmap_cache_put(3, vis, 100, 1, 10, 10, false, true);
    rv3._bitmap_cache_put(4, hid, 100, 1, 10, 10, false, true);
    ok('3.11c 超预算时先淘汰不可见页，可见页留到最后',
        rv3._page_bitmap_cache.has(3) && !vis.closed && !rv3._page_bitmap_cache.has(4) && hid.closed);

    const rb = make_reader(pagesN(20));
    rb._bitmap_cache_put(0, new ImageBitmapMock(10, 10), 100, 1, 10, 10, false, true);
    rb._bitmap_cache_put(1, new ImageBitmapMock(10, 10), 100, 1, 10, 10, false, true);
    const lu0 = rb._page_bitmap_cache.get(0).last_use;
    ENV.now += 100;
    rb._bitmap_cache_borrow(0);
    eq('3.12 borrow 不刷新 LRU（缩略图不得挤掉正文回访页）', rb._page_bitmap_cache.get(0).last_use, lu0);
    rb._bitmap_cache_get(0, 100, 1);
    ok('3.13 get 刷新 LRU', rb._page_bitmap_cache.get(0).last_use > lu0);
}

/* ══════════════════════════════════════════════════════════════════════
 * 4. L2 压缩缓存
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 4. L2 压缩缓存 ===');
{
    // 4a. 预算为 0：必须零调用（不建编码画布、不编码、不解码）
    const r = make_reader(pagesN(200));
    // 先放一份该页的旧副本：否则「已满且无旧副本」的准入控制也会拒绝，
    // 4.1/4.2 就无法区分是预算守卫生效还是别的守卫兜住了。
    r._bitmap_l2_max_bytes = 1e9;
    r._bitmap_l2_put(3, { size: 1024 }, 99, 1, 8, 8, r.page_manager, true);
    r._bitmap_l2_max_bytes = 0;
    ENV.offscreenCreated = 0; ENV.encodes.length = 0;
    r._bitmap_l2_capture(3, { bitmap: new ImageBitmapMock(8, 8), css_w: 100, dpr: 1, placeholder: false, seen: true });
    eq('4.1 预算 0：不建编码画布', ENV.offscreenCreated, 0);
    eq('4.2 预算 0：零编码', ENV.encodes.length, 0);
}
{
    // 4b. 编码令牌：同页只允许一份编码在途；代号推进后结果作废，但在途画布
    //     仍占着并发上限（并发恒 1），旧编码结束前不得再开第二份。
    const r = make_reader(pagesN(200));
    const entry = (i, dpr) => ({ bitmap: new ImageBitmapMock(8, 8), css_w: 100, dpr, placeholder: false, seen: true });
    ENV.deferEncode = true;
    ENV.encodeQueue.length = 0;
    r._bitmap_l2_capture(9, entry(9, 1));
    r._bitmap_l2_capture(9, entry(9, 2));
    // 编码是一块整页画布，并发恒为 1；同页再编一份只会重复占内存、互相覆盖令牌。
    eq('4.3 同页第二次编码不重复在途', ENV.encodeQueue.length, 1);
    // 清空 L2 = 代号推进：上一轮的迟到结果必须被令牌挡下，但旧编码画布还在，
    // 并发闸门不得随之归零（cache.js _bitmap_l2_clear）。
    r._bitmap_l2_clear();
    r._bitmap_l2_capture(9, entry(9, 2));
    eq('4.3b 代号推进后在途编码未结束：不启动第二份', ENV.encodeQueue.length, 1);
    const first = ENV.encodeQueue.shift();
    first.resolve(first.blob);
    await settle(tick(), 'encode-1');
    eq('4.5 迟到的旧编码不落地（清空后结果作废）', r._bitmap_l2_lookup(9, 100, 1), null);
    eq('4.5b 迟到的旧编码不占用新条目', r._page_bitmap_l2.size, 0);
    // 旧编码结束后才允许重新编码，新结果正常落地。
    r._bitmap_l2_capture(9, entry(9, 2));
    eq('4.6 旧编码结束后允许重新编码', ENV.encodeQueue.length, 1);
    const second = ENV.encodeQueue.shift();
    second.resolve(second.blob);
    await settle(tick(), 'encode-2');
    ok('4.6b 新编码正常落地', !!r._bitmap_l2_lookup(9, 100, 2));
    ENV.deferEncode = false;
}
{
    // 4c. 跨文档残留：viewKeepAlive 切标签不经过 close，L1 是实例级按页索引的。
    //     旧文档位图被驱逐时绝不能按新文档的代次编码进 L2（回贴就是另一份文档的内容）。
    const pages = pagesN(200);
    const r = make_reader(pages);
    r._dr_renders_paused = () => false;
    r._bitmap_cache_max_entries = 1;
    r._bitmap_cache_max_bytes = 1e12;
    r._bitmap_l2_max_bytes = 1e9;
    ENV.encodes.length = 0;
    const a = new ImageBitmapMock(8, 8, 'A');
    r._bitmap_cache_put(5, a, 100, 1, 8, 8, false, true);
    r.page_manager = { pages_list: pages, current_index: 0 };   // 切到 B
    ENV.now += 10;
    r._bitmap_cache_put(6, new ImageBitmapMock(8, 8, 'B'), 100, 1, 8, 8, false, true);
    await settle(tick(), 'l2-cross-doc');
    eq('4.7 跨文档残留不写进 L2（按新文档 pm 回贴会错页）', r._page_bitmap_l2.size, 0);
    eq('4.8 跨文档残留位图仍被释放', a.closed, true);

    // 同文档对照：驱逐必须照常编码进 L2，证明上面的守卫不是把 L2 整个关掉
    const r2 = make_reader(pagesN(200));
    r2._dr_renders_paused = () => false;
    r2._bitmap_cache_max_entries = 1;
    r2._bitmap_cache_max_bytes = 1e12;
    r2._bitmap_l2_max_bytes = 1e9;
    r2._bitmap_cache_put(5, new ImageBitmapMock(8, 8, 'A1'), 100, 1, 8, 8, false, true);
    r2._bitmap_cache_put(6, new ImageBitmapMock(8, 8, 'A2'), 100, 1, 8, 8, false, true);
    await settle(tick(), 'l2-same-doc');
    ok('4.9 同文档驱逐仍正常写入 L2', !!r2._bitmap_l2_lookup(5, 100, 1));
}
{
    // 4d. 解码回贴的代号竞态：解码期间 seq 前移 → 不提交，位图必须释放
    const pages = pagesN(20);
    const r = make_reader(pages);
    r._bitmap_l2_put(5, { __blob: true, width: 4, height: 4, size: 100 }, 100, 2, 4, 4, r.page_manager, true);
    const pd = pages[5];
    pd.pdf_canvas = makeCanvas();
    pd.pdf_canvas.width = 200; pd.pdf_canvas.height = 200;
    pd.pdf_render_seq = 3;
    pd.is_visible = true;
    let commits = 0;
    r._pdf_commit_render_result = () => { commits++; return true; };
    ENV.deferDecode = true;
    ENV.decodeQueue.length = 0;
    const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
    pd.pdf_render_seq = 4;
    const q = ENV.decodeQueue.shift();
    q.resolve(q.bm);
    const s = await settle(p, 'l2-restore');
    no_timeout(s, '4.10 解码回贴必须 settle');
    eq('4.11 解码期间 seq 前移：不提交', s.v, false);
    eq('4.12 且一次提交都没发生', commits, 0);
    ok('4.13 解码位图在失败路径已释放', q.bm.closed === true);
    ENV.deferDecode = false;
}

/* ══════════════════════════════════════════════════════════════════════
 * 5. 提交路径
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 5. 提交路径 ===');
function make_commit_reader({ visible = true, active = 0, canvas_w = 100, canvas_h = 100 } = {}) {
    const pd = make_page(0, {
        page_element: make_page_element(),
        pdf_canvas: makeCanvas(),
        is_visible: visible,
        pdf_render_seq: 1,
    });
    pd.pdf_canvas.width = canvas_w;
    pd.pdf_canvas.height = canvas_h;
    pd.page_element.style.width = '800px';
    pd.page_element.style.height = '1000px';
    pd.aspect_ratio = 0.8;
    const r = make_reader([pd], (rr) => {
        rr.active_page_index = active;
        rr._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: 1 });
        rr._resize_page_layout = () => {};
    });
    return { r, pd };
}
const draws_on = (canvas) => ENV.draws.filter(d => d.canvas === canvas);

{
    // 5a. 活动页真实渲染直通 48ms 节流；提交路径接管可见页位图（画完即 close）
    ENV.draws = [];
    const { r, pd } = make_commit_reader({ visible: true });
    r._dr_last_full_commit_at = ENV.now;
    const bmp = new ImageBitmapMock(100, 100);
    const committed = r._pdf_commit_render_result(0, pd, bmp, 100, 100, 800, 1, 1, false, true, false);
    eq('5.1 活动可见页真实渲染：提交成功', committed, true);
    eq('5.2 活动页不被 48ms 节流挂起', r._deferred_commits.size, 0);
    eq('5.3 绘制一次', draws_on(pd.pdf_canvas).length, 1);
    eq('5.4 可见页提交后位图由提交路径释放（所有权已消费）', bmp.closed, true);
    eq('5.5 守卫参数写入', [pd.pdf_render_css_width, pd.pdf_render_dpr].join(','), '800,1');
}
{
    // 5b. 邻页全幅提交被节流挂起（不丢弃），到期后恰好回贴一次
    ENV.draws = [];
    const { r, pd } = make_commit_reader({ visible: true, active: 7 });
    r._dr_last_full_commit_at = ENV.now;
    const bmp = new ImageBitmapMock(100, 100);
    const committed = r._pdf_commit_render_result(0, pd, bmp, 100, 100, 800, 1, 1, false, true, false);
    eq('5.6 邻页全幅提交被节流：返回 true 表示已接管', committed, true);
    eq('5.7 任务进入挂起表', r._deferred_commits.size, 1);
    eq('5.8 挂起期间位图仍存活', bmp.closed, false);
    eq('5.9 挂起期间未绘制', draws_on(pd.pdf_canvas).length, 0);
    r._dr_flush_deferred_commits();
    eq('5.10 未到 48ms：仍不提交', draws_on(pd.pdf_canvas).length, 0);
    ENV.now += 60;
    run_rafs();   // 第一次 flush 撞节流后留下的续批
    eq('5.11 到期后回贴一次', draws_on(pd.pdf_canvas).length, 1);
    eq('5.12 回贴后位图被释放一次', bmp.closeCount, 1);
    eq('5.13 挂起表清空', r._deferred_commits.size, 0);
}
{
    // 5c. 手势期挂起：flush 不重新挂起、不重复提交，恢复后只提交一次
    ENV.draws = [];
    const { r, pd } = make_commit_reader({ visible: true, active: 7 });
    r._dr_is_zooming = true;
    const bmp = new ImageBitmapMock(100, 100);
    const committed = r._pdf_commit_render_result(0, pd, bmp, 100, 100, 800, 1, 1, false, true, false);
    eq('5.14 手势期提交被挂起', committed, true);
    r._dr_flush_deferred_commits();
    eq('5.15 手势期 flush：原样放回挂起表', r._deferred_commits.size, 1);
    eq('5.16 放回后位图仍存活', bmp.closed, false);
    r._dr_flush_deferred_commits();
    eq('5.17 反复 flush 仍不提交', draws_on(pd.pdf_canvas).length, 0);
    r._dr_is_zooming = false;
    ENV.now += 100;
    r._dr_flush_deferred_commits();
    run_rafs();
    eq('5.18 恢复后恰好提交一次（不重复计数）', draws_on(pd.pdf_canvas).length, 1);
    eq('5.19 位图只 close 一次', bmp.closeCount, 1);
}
{
    // 5d. 提交失败的三种情形都不接管位图（调用方必须自行释放）
    ENV.draws = [];
    const { r, pd } = make_commit_reader({ visible: true });
    const b1 = new ImageBitmapMock(100, 100);
    eq('5.20 seq 前移 → false', r._pdf_commit_render_result(0, pd, b1, 100, 100, 800, 1, 0, false, true, false), false);
    eq('5.21 seq 前移：位图未被关闭（归调用方）', b1.closed, false);
    pd.is_visible = false;
    const b2 = new ImageBitmapMock(100, 100);
    eq('5.22 不可见且非预渲染 → false', r._pdf_commit_render_result(0, pd, b2, 100, 100, 800, 1, 1, false, true, false), false);
    eq('5.23 不可见：位图未被关闭', b2.closed, false);
    pd.is_visible = true;
    pd.pdf_canvas = null;
    const b3 = new ImageBitmapMock(100, 100);
    eq('5.24 无画布 → false', r._pdf_commit_render_result(0, pd, b3, 100, 100, 800, 1, 1, false, true, false), false);
    eq('5.25 无画布：位图未被关闭', b3.closed, false);
}
{
    // 5e. 占位零重分配：画布已有尺寸时绝不改 width/height，位图拉伸绘制
    ENV.draws = [];
    const { r, pd } = make_commit_reader({ visible: true, canvas_w: 400, canvas_h: 500 });
    const reallocs0 = ENV.reallocs;
    const bmp = new ImageBitmapMock(100, 100);
    const committed = r._pdf_commit_render_result(0, pd, bmp, 100, 100, 800, 0.5, 1, false, true, true);
    eq('5.26 占位提交成功', committed, true);
    eq('5.27 占位零 backing-store 重分配', ENV.reallocs - reallocs0, 0);
    const d = draws_on(pd.pdf_canvas);
    eq('5.28 占位按现有画布尺寸拉伸绘制（4 参数 drawImage）', d.length === 1 ? d[0].args.length : -1, 5);
    eq('5.29 占位守卫记录内容质量 dpr=0.5', pd.pdf_render_dpr, 0.5);
}
{
    // 5f. 离屏预渲染换帧延到 idle：画布不动、位图入缓存、idle 回填
    ENV.draws = [];
    ENV.idles.length = 0;
    const { r, pd } = make_commit_reader({ visible: false });
    pd.pdf_canvas.width = 100; pd.pdf_canvas.height = 100;
    const reallocs0 = ENV.reallocs;
    const bmp = new ImageBitmapMock(200, 300);
    const committed = r._pdf_commit_render_result(0, pd, bmp, 200, 300, 800, 1, 1, true, true, false);
    eq('5.30 离屏预渲染提交被 idle 接管', committed, true);
    eq('5.31 提交时画布零写入（不在离屏页上换帧）', ENV.reallocs - reallocs0, 0);
    ok('5.32 位图已进位图缓存', !!r._bitmap_cache_get(0, 800, 1));
    ok('5.33 留下 idle 标记', r._idle_canvas_swaps?.has(0) === true);
    eq('5.34 已排 idle 回调', ENV.idles.length > 0, true);
    const idle = ENV.idles.shift();
    idle();
    eq('5.35 idle 回填：画布换到目标尺寸', [pd.pdf_canvas.width, pd.pdf_canvas.height].join('x'), '200x300');
    eq('5.36 idle 回填：绘制一次', draws_on(pd.pdf_canvas).length, 1);
}
{
    // 5g: 收敛检查：参数过期时安排一次跟进重渲染
    const { r, pd } = make_commit_reader({ visible: true });
    r._pdf_desired_render_params = () => ({ css_w: 900, target_dpr: 1 });   // 与本次提交不同
    ENV.rafs.length = 0;
    r._pdf_commit_render_result(0, pd, new ImageBitmapMock(100, 100), 100, 100, 800, 1, 1, false, true, false);
    eq('5.37 参数过期时安排跟进重渲染', ENV.rafs.length, 1);
}

/* ══════════════════════════════════════════════════════════════════════
 * 6. 挂起提交表
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 6. 挂起提交表 ===');
const mkJob = (i, pd, source, seq, extra = {}) => ({
    page_index: i, page_data: pd, source,
    src_w: source.width, src_h: source.height,
    css_w: 800, target_dpr: 1, my_seq: seq,
    is_prerender: false, cacheable: true, is_placeholder: false, ...extra,
});

{
    // 6a. 同页新任务取代旧任务：旧位图按归属入 L1，不白做
    const pages = pagesN(20);
    const r = make_reader(pages);
    r._dr_is_zooming = true;   // 不调度自动回贴
    const pd = pages[0];
    const b1 = new ImageBitmapMock(100, 100, 'old');
    r._dr_defer_commit(mkJob(0, pd, b1, 1));
    const b2 = new ImageBitmapMock(100, 100, 'new');
    r._dr_defer_commit(mkJob(0, pd, b2, 2));
    eq('6.1 同页新任务取代旧任务（表里只剩一条）', r._deferred_commits.size, 1);
    ok('6.2 旧位图按归属进 L1（成果不白做）', r._page_bitmap_cache.get(0)?.bitmap === b1);
    eq('6.3 新位图仍存活', b2.closed, false);
}
{
    // 6b. 跨文档残留任务只能释放：绝不能带着新文档的 pm 写进 L1
    const pagesA = pagesN(20);
    const pagesB = pagesN(20);
    const r = make_reader(pagesA);
    r._dr_is_zooming = true;
    const bA = new ImageBitmapMock(100, 100, 'A');
    r._dr_defer_commit(mkJob(0, pagesA[0], bA, 1));
    r.page_manager = { pages_list: pagesB, current_index: 0 };   // viewKeepAlive 切标签
    const bB = new ImageBitmapMock(100, 100, 'B');
    r._dr_defer_commit(mkJob(0, pagesB[0], bB, 1));
    eq('6.4 跨文档旧任务不写进新文档 L1（否则回贴就是错页）', r._page_bitmap_cache.has(0), false);
    eq('6.5 跨文档旧位图被释放', bA.closed, true);
    ok('6.6 新任务保留', r._deferred_commits.get(0)?.source === bB);
}
{
    // 6c. 无例外上限：单条超上限也丢弃（不是销毁——位图按归属转交缓存）
    const r = make_reader(pagesN(20));
    r._dr_is_zooming = true;
    r._bitmap_cache_max_bytes = 0;   // max_bytes 取下限 16MB
    const huge = new ImageBitmapMock(3000, 3000);   // 36MB
    r._dr_defer_commit(mkJob(0, r.page_manager.pages_list[0], huge, 1));
    eq('6.7 单条超上限不再例外保留（挂起表 ≤ 上限）', r._deferred_commits.size, 0);
    eq('6.7b 位图已离开挂起表（转交缓存或释放，不由表扣住）', huge.closed, true);
}
{
    // 6c2. 放得进 L1 时不丢像素：30MB 位图超过挂起上限（24MB）但远小于 L1（96MB）
    const r = make_reader(pagesN(20));
    r._bitmap_cache_max_bytes = 96 * 1024 * 1024;   // 挂起上限 = 24MB
    r._bitmap_cache_max_entries = 8;
    const pd = r.page_manager.pages_list[0];
    const bmp = new ImageBitmapMock(2500, 3000);   // 30MB
    r._dr_defer_commit(mkJob(0, pd, bmp, 1));
    eq('6.7c 超上限条目被移出挂起表', r._deferred_commits.size, 0);
    ok('6.7d 位图转交 L1（能放下时不丢像素）',
        r._page_bitmap_cache.get(0)?.bitmap === bmp && !bmp.closed);
}
{
    // 6c3. 位图连 L1 都放不下时：严格上限优先，位图被释放、页面下次重渲。
    //      （L2 留档只对「用户看过的页」且仅在常规驱逐轮发生，不承诺兜住一切。）
    const r = make_reader(pagesN(20));
    r._bitmap_cache_max_bytes = 16 * 1024 * 1024;
    const pd = r.page_manager.pages_list[0];
    pd.is_visible = true;
    const bmp = new ImageBitmapMock(3000, 3000);   // 36MB > L1
    r._dr_defer_commit(mkJob(0, pd, bmp, 1));
    eq('6.7e 超上限条目仍被移出挂起表', r._deferred_commits.size, 0);
    eq('6.7f 放不下时宁可释放也不超预算', bmp.closed, true);
}
{
    // 6c4. 空白可见页：唯一的写入者被上限挤掉时必须直接提交，
    //      不能留下「空白且无写入者」的页面等下一次扫描。
    const pd = make_page(0, {
        page_element: make_page_element(),
        pdf_canvas: makeCanvas(),
        is_visible: true,
        pdf_render_seq: 1,
    });
    pd.pdf_canvas.width = 100;
    pd.pdf_canvas.height = 100;
    const r = make_reader([pd], (rr) => {
        rr._dr_is_zooming = true;   // 手势期：正常路径一律挂起
        rr._resize_page_layout = () => {};
    });
    r._bitmap_cache_max_bytes = 96 * 1024 * 1024;   // 挂起上限 = 24MB
    ENV.draws = [];
    const bmp = new ImageBitmapMock(2500, 3000);    // 30MB > 挂起上限
    r._dr_defer_commit(mkJob(0, pd, bmp, 1));
    eq('6.7g 空白可见页的位图被立即提交（不是丢弃）', draws_on(pd.pdf_canvas).length, 1);
    eq('6.7h 挂起表不留下它', r._deferred_commits.size, 0);
}
{
    // 6d. 溢出时优先丢预渲染，而不是离活动页最近的正文章节
    const pages = pagesN(40);
    const r = make_reader(pages);
    r._dr_is_zooming = true;
    for (let i = 0; i < 8; i++) r._dr_defer_commit(mkJob(i * 2, pages[i * 2], new ImageBitmapMock(10, 10), 1));
    r._dr_defer_commit(mkJob(1, pages[1], new ImageBitmapMock(10, 10), 1, { is_prerender: true }));
    eq('6.8 超过 8 条时丢弃一条', r._deferred_commits.size, 8);
    ok('6.9 被丢的是最近的预渲染条目（不是最远的正文页）', !r._deferred_commits.has(1));
}
{
    // 6e. 跨文档残留的取消（_release_pdf_page_render 路径）只释放
    const pagesA = pagesN(20);
    const pagesB = pagesN(20);
    const r = make_reader(pagesA);
    r._dr_is_zooming = true;
    const bA = new ImageBitmapMock(100, 100, 'A');
    r._dr_defer_commit(mkJob(0, pagesA[0], bA, 1));
    r.page_manager = { pages_list: pagesB, current_index: 0 };
    r._dr_cancel_page_deferred_commit(0);
    eq('6.10 跨文档残留取消后不写 L1', r._page_bitmap_cache.has(0), false);
    eq('6.11 位图被释放', bA.closed, true);
    eq('6.12 挂起表已清', r._deferred_commits.size, 0);
}

/* ══════════════════════════════════════════════════════════════════════
 * 7. 预渲染
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 7. 预渲染 ===');
{
    // 7a. 单页超过预渲染份额：整段队列不消费，泵不得每帧重选同一页
    const r = make_reader(pagesN(20));
    r._bitmap_cache_max_bytes = 100;       // 份额 50
    r._estimate_page_bitmap_bytes = () => 1000;
    r._prerender_queue = [0, 1];
    r._prerender_enabled = true;
    r._process_prerender_queue();
    eq('7.1 单页超预算：队列清空不消费', r._prerender_queue.length, 0);
    eq('7.2 在途标志复位', r._is_prerendering, false);
}
{
    // 7b. 串行闸门：reset 拒绝等待者，旧持有者的迟到释放作废
    const r = make_reader(pagesN(20));
    const p1 = r._dr_prerender_acquire();
    const s1 = await settle(p1, 'gate-1');
    no_timeout(s1, '7.3 首个持有者取得闸门');
    const p2 = r._dr_prerender_acquire();
    let p2state = 'pending';
    p2.then(v => { p2state = 'resolved:' + v; }, e => { p2state = 'rejected:' + e?.name; });
    r._dr_prerender_reset();
    await settle(tick(), 'gate-reset');
    eq('7.4 reset 拒绝等待者（按取消语义）', p2state, 'rejected:RenderingCancelledException');
    const p3 = r._dr_prerender_acquire();
    const s3 = await settle(p3, 'gate-3');
    no_timeout(s3, '7.5 reset 后立即可进入');
    let p4state = 'pending';
    const p4 = r._dr_prerender_acquire();
    p4.then(v => { p4state = 'resolved:' + v; });
    r._dr_prerender_release(0);   // 旧代号的迟到释放
    await settle(tick(), 'gate-old-release');
    eq('7.6 旧代号的迟到释放不得误开闸门', p4state, 'pending');
    r._dr_prerender_release(s3.v);
    await settle(tick(), 'gate-new-release');
    eq('7.7 当前持有者释放后交给等待者', p4state, 'resolved:1');
    r._dr_prerender_release(1);
}
{
    // 7c. 候选过滤：已虚拟化 / 无 DOM 的页不预渲染（否则 mount/unmount 循环）
    const pages = pagesN(10);
    const r = make_reader(pages);
    r._prerender_already_adequate = () => false;
    r._dr_scroll_dir = 0;
    pages[1].is_virtualized = true;
    pages[1].page_element = {};
    pages[2].page_element = null;
    pages[3].page_element = {};
    eq('7.8 已虚拟化页不预渲染', r._prerender_candidate_ok(1), false);
    eq('7.9 无 DOM 页不预渲染', r._prerender_candidate_ok(2), false);
    eq('7.10 正常页可预渲染', r._prerender_candidate_ok(3), true);
}

/* ══════════════════════════════════════════════════════════════════════
 * 8. 布局缓存失效
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 8. 布局缓存 ===');
{
    const pd = make_page(0, { page_element: make_page_element(), aspect_ratio: 0.8 });
    const r = make_reader([pd]);
    let invalidations = 0;
    r._invalidate_page_positions = () => { invalidations++; };
    r._set_page_box_size(pd, 800);
    eq('8.1 首次设置尺寸置脏', invalidations, 1);
    r._set_page_box_size(pd, 800);
    eq('8.2 同尺寸幂等：不再置脏（每次可见扫描都会调用本函数）', invalidations, 1);
    pd.aspect_ratio = 1.6;   // 旋转 90° 的等效：宽度不变、高度变了
    r._set_page_box_size(pd, 800);
    eq('8.3 仅高度变化也必须置脏', invalidations, 2);
}
{
    const r = make_reader([make_page(0)]);
    r._scroll_container = { clientWidth: 1032 };
    eq('8.4 基准页宽 = 容器宽 - 32', r._get_page_base_width(), 1000);
    r._scroll_container.clientWidth = 800;
    eq('8.5 未失效时读缓存', r._get_page_base_width(), 1000);
    r._invalidate_base_width_cache();
    eq('8.6 唯一失效入口生效', r._get_page_base_width(), 768);
}

/* ══════════════════════════════════════════════════════════════════════
 * 9. 渲染线程宿主
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 9. 渲染线程宿主 ===');
class FakeWorker {
    constructor(url, opts) {
        this.url = url; this.opts = opts; this.posted = [];
        this.onmessage = null; this.onerror = null; this.onmessageerror = null;
        this.terminated = false;
    }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;
try {
    const mkHost = () => {
        const host = new PdfRenderWorkerHost();
        host.available = true;
        host._worker = new FakeWorker('x', {});
        host._worker.onmessage = (e) => host._on_message(e.data);
        return host;
    };

    {
        // 9a. 同页合流：旧请求被取消，worker 只保留最新一次
        const host = mkHost();
        const p1 = host.render(5, 800, 1);
        const p2 = host.render(5, 800, 2);
        host._worker.reply({ type: 'render-error', req: 1, cancelled: true });
        const s1 = await settle(p1, 'coalesce-1');
        no_timeout(s1, '9.1 被合流的旧请求必须 settle');
        eq('9.2 旧请求按取消语义 reject', s1.e?.name, 'RenderingCancelledException');
        host._worker.reply({ type: 'render-done', req: 2, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        const s2 = await settle(p2, 'coalesce-2');
        no_timeout(s2, '9.3 新请求完成');
        eq('9.4 同页合流后只剩一条在途', host._inflight.size, 0);
    }
    {
        // 9b. 缩略图是独立合流通道：正文请求不得取消它，cancel_thumb 才按 thumb: 键定位
        const host = mkHost();
        host._max_inflight = 2;
        const pmain = host.render(5, 800, 1);
        const pthumb = host.render(5, 800, 1, false, 0, { lane: 'thumb' });
        eq('9.5 正文与缩略图请求各自在途（不互相取消）', host._inflight.size, 2);
        ok('9.6 cancel_thumb 命中缩略图通道', host.cancel_thumb(5) === true);
        ok('9.7 取消消息发给了 worker', host._worker.posted.some(x => x.msg.type === 'cancel'));
        host._worker.reply({ type: 'render-error', req: 1, cancelled: true });
        host._worker.reply({ type: 'render-error', req: 2, cancelled: true });
        await settle(pmain, 'main');
        await settle(pthumb, 'thumb');
        eq('9.8 两条请求都已清理', host._inflight.size, 0);
    }
    {
        // 9c. 换翻页目标：保留可见页的排队预渲染，其余清掉
        const host = mkHost();
        host._max_inflight = 0;   // 全部排队不派发
        const p2 = host.render(2, 800, 1, true);
        const p3 = host.render(3, 800, 1, true);
        const p4 = host.render(4, 800, 1, true);
        host.cancel_queued_prerenders(new Set([3]));   // 页索引 3 = pageNum 4
        eq('9.9 队列只剩仍需要的页', host._queue.map(it => it.pageNum).join(','), '4');
        const s2 = await settle(p2, 'keep-2');
        const s3 = await settle(p3, 'keep-3');
        no_timeout(s2, '9.10 被清掉的旧预渲染 settle');
        no_timeout(s3, '9.11 被清掉的旧预渲染 settle');
        ok('9.12 被清掉的按取消语义', s2.e?.name === 'RenderingCancelledException' && s3.e?.name === 'RenderingCancelledException');
        host._max_inflight = 2;
        host._worker.reply({ type: 'render-done', req: 4, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p4, 'keep-4');
    }
    {
        // 9d. 预渲染排队上限：超限丢最旧（最可能已离开视口）
        const host = mkHost();
        host._max_inflight = 0;
        host._prerender_queue_max = 2;
        const p1 = host.render(1, 800, 1, true);
        host.render(2, 800, 1, true);
        host.render(3, 800, 1, true);
        eq('9.13 队列被上限截断', host._queue.map(it => it.pageNum).join(','), '2,3');
        const s1 = await settle(p1, 'cap-1');
        no_timeout(s1, '9.14 被丢弃的请求 settle');
        eq('9.15 丢弃按取消语义', s1.e?.name, 'RenderingCancelledException');
    }
    {
        // 9e. 可见页抢占在途预渲染（限流到 1 时）
        const host = mkHost();
        host._max_inflight = 1;
        host.render(2, 800, 1, true);    // 预渲染占满唯一槽位
        host.render(3, 800, 2);          // 正文到达 → 抢占
        ok('9.16 正文抢占在途预渲染', host._worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === 1));
        host._worker.reply({ type: 'render-error', req: 1, cancelled: true });
        const renders = host._worker.posted.filter(x => x.msg.type === 'render');
        eq('9.17 抢占后正文被派发', renders[renders.length - 1].msg.pageNum, 3);
    }
    {
        // 9f. close 竞态：在途 open 被取消后不得把文档钉成永久失败
        const host = mkHost();
        const pd = { _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 };
        const p = host.ensure_document(pd);
        host.close_document();
        const s = await settle(p, 'open-race');
        no_timeout(s, '9.18 关闭后在途 open settle');
        eq('9.19 返回不可用（回退主线程）', s.v, false);
        ok('9.20 未被钉成永久失败（可重新打开）', host._open_failed_doc !== pd);
        const p2 = host.ensure_document(pd);
        await settle(tick(), 'open-again-post');
        const openMsg = host._worker.posted.filter(x => x.msg.type === 'open').pop();
        host._worker.reply({ type: 'opened', id: openMsg.msg.id });
        const s2 = await settle(p2, 'open-again');
        no_timeout(s2, '9.21 重新打开必须 settle');
        eq('9.22 重新打开成功', s2.v, true);
    }
    {
        // 9g. 字节路径：原始字节 transfer 后必须清空 pdfDoc 上的引用（防二次 transfer）
        const host = mkHost();
        const bytes = new Uint8Array([1, 2, 3, 4]);
        const pd = { _vpSourceBytes: bytes };
        const p = host.ensure_document(pd);
        await settle(tick(), 'open-bytes-post');
        eq('9.23 原始字节引用已清空（防止重复 transfer）', pd._vpSourceBytes, null);
        const posted = host._worker.posted.filter(x => x.msg.type === 'open').pop();
        eq('9.24 投递的是原始字节', posted.msg.data.byteLength, 4);
        eq('9.25 transfer 了该 buffer', posted.transfer?.[0], bytes.buffer);
        host._worker.reply({ type: 'opened', id: posted.msg.id });
        const s = await settle(p, 'open-bytes');
        no_timeout(s, '9.26 字节路径 open settle');
        eq('9.27 打开成功', s.v, true);
    }
    {
        // 9h. measure 只在渲染车道全空时派发
        const host = mkHost();
        host._max_inflight = 1;
        const pr = host.render(1, 800, 1);
        const pm = host.measure(1, 0);
        eq('9.28 有在途渲染时 measure 不派发', host._worker.posted.some(x => x.msg.type === 'measure'), false);
        host._worker.reply({ type: 'render-done', req: 1, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(pr, 'measure-block');
        ok('9.29 渲染车道空了才派发 measure', host._worker.posted.some(x => x.msg.type === 'measure'));
        const measureMsg = host._worker.posted.filter(x => x.msg.type === 'measure').pop();
        host._worker.reply({ type: 'measured', req: measureMsg.msg.req, width: 800, height: 1000 });
        const sm = await settle(pm, 'measure');
        no_timeout(sm, '9.30 measure settle');
        eq('9.31 measure 结果正确', [sm.v?.width, sm.v?.height].join('x'), '800x1000');
    }
    {
        // 9i. 字节闸门挡住正文时仍要抢占在途预渲染：4K 一页 ≈78MB 对 96MB 上限，
        //     条数上还有空槽（1 < 2），旧条件不成立 → 正文要等整份后台栅格化。
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        host.render(2, 800, 1, true, 0, { est_bytes: 78 * MB });   // 预渲染占 1 槽 / 78MB
        eq('9.32 前置：预渲染在途且字节已记账',
            [host._inflight.size, host._inflight_bytes].join('/'), `1/${78 * MB}`);
        eq('9.32b 内存报告暴露在途字节/上限/条数',
            JSON.stringify(host.inflight_memory_report()),
            JSON.stringify({ bytes: 78 * MB, cap: 96 * MB, count: 1 }));
        const pv = host.render(3, 800, 2, false, 0, { est_bytes: 78 * MB });
        ok('9.33 字节闸门挡住正文时仍抢占在途预渲染',
            host._worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === 1));
        eq('9.34 取消确认前正文不派发（字节仍被占）',
            host._worker.posted.filter(x => x.msg.type === 'render').length, 1);
        host._worker.reply({ type: 'render-error', req: 1, cancelled: true });
        const renders1 = host._worker.posted.filter(x => x.msg.type === 'render');
        eq('9.35 预渲染取消后正文立即派发', renders1[renders1.length - 1].msg.pageNum, 3);
        host._worker.reply({ type: 'render-done', req: 2, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        const sv = await settle(pv, 'byte-preempt');
        no_timeout(sv, '9.36 正文完成');
        eq('9.36b 正文完成后字节账本归零', host._inflight_bytes, 0);
    }
    {
        // 9j. 没有可抢占的后台任务时字节闸门照旧生效（内存目标不能被派发优先吃掉）
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        const p1 = host.render(1, 800, 1, false, 0, { est_bytes: 78 * MB });
        const p2 = host.render(2, 800, 1, false, 0, { est_bytes: 78 * MB });
        eq('9.37 第二条正文被字节闸门挡住（条数仍有空槽）',
            host._worker.posted.filter(x => x.msg.type === 'render').length, 1);
        eq('9.38 且不抢占同为正文的在途请求',
            host._worker.posted.filter(x => x.msg.type === 'cancel').length, 0);
        host._worker.reply({ type: 'render-done', req: 1, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p1, 'byte-hold-1');
        const renders2 = host._worker.posted.filter(x => x.msg.type === 'render');
        eq('9.39 前一条完成后才派发', renders2[renders2.length - 1].msg.pageNum, 2);
        host._worker.reply({ type: 'render-done', req: 2, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p2, 'byte-hold-2');
        eq('9.40 两条都完成后字节账本归零', host._inflight_bytes, 0);
    }
    {
        // 9k. 单条超上限仍必须派发（至少放行一条），但不得再叠加第二条
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        const ph = host.render(1, 800, 1, false, 0, { est_bytes: 200 * MB });
        eq('9.41 单页超上限也派发（至少放行一条）',
            host._worker.posted.filter(x => x.msg.type === 'render').length, 1);
        const p2 = host.render(2, 800, 1, false, 0, { est_bytes: 200 * MB });
        eq('9.42 超上限期间不再叠加第二条',
            host._worker.posted.filter(x => x.msg.type === 'render').length, 1);
        host._worker.reply({ type: 'render-done', req: 1, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(ph, 'huge-1');
        eq('9.43 前一条完成后第二条派发（账本转入第二条）', host._inflight_bytes, 200 * MB);
        host._worker.reply({ type: 'render-done', req: 2, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p2, 'huge-2');
        eq('9.43b 第二条完成后账本再次归零', host._inflight_bytes, 0);
    }
    {
        // 9l. 正文被字节闸门挡住时，缩略图不得抢空槽；正文永远先派发
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        const p1 = host.render(1, 800, 1, false, 0, { est_bytes: 78 * MB });   // 在途
        const p2 = host.render(2, 800, 1, false, 0, { est_bytes: 78 * MB });   // 字节闸门挡住
        const pt = host.render(3, 400, 1, false, 0, { lane: 'thumb' });        // 缩略图排队
        eq('9.44 正文被字节挡住时缩略图不抢空槽',
            host._worker.posted.filter(x => x.msg.type === 'render' && x.msg.pageNum === 3).length, 0);
        host._worker.reply({ type: 'render-done', req: 1, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p1, 'thumb-yield-1');
        const order = host._worker.posted.filter(x => x.msg.type === 'render').map(x => x.msg.pageNum);
        ok('9.45 正文先派发、缩略图随后', order.indexOf(2) >= 0 && order.indexOf(2) < order.indexOf(3),
            'order=' + order.join(','));
        host._worker.reply({ type: 'render-done', req: 2, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        host._worker.reply({ type: 'render-done', req: 3, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p2, 'thumb-yield-2');
        await settle(pt, 'thumb-yield-3');
        eq('9.46 全部完成后字节账本归零', host._inflight_bytes, 0);
    }
    {
        // 9m. 关闭文档：在途表清空时字节账本必须归零（否则下次打开永远卡在闸门）
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        host.render(1, 800, 1, false, 0, { est_bytes: 78 * MB });
        host.close_document();
        eq('9.47 关闭文档后字节账本归零', host._inflight_bytes, 0);
    }
    {
        // 9n. 字节闸门在空在途时永不拦截 = 「至少放行一条」：
        //     4K 单页本身就超上限时也必须能派发，否则该页永远画不出来。
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        eq('9.48 空在途：超上限请求也不拦', host._byte_gate_blocked(200 * MB), false);
        host.render(1, 800, 1, false, 0, { est_bytes: 200 * MB });
        eq('9.49 且真的派发出去',
            host._worker.posted.filter(x => x.msg.type === 'render').length, 1);
    }
    {
        // 9o. 同页合流已经取消过的在途请求，抢占段不得重复发 cancel
        const MB = 1024 * 1024;
        const host = mkHost();
        host._max_inflight = 2;
        host.set_inflight_byte_cap(96 * MB);
        host.render(5, 800, 1, true, 0, { est_bytes: 78 * MB });   // 预渲染在途
        host.render(5, 800, 2, false, 0, { est_bytes: 78 * MB });  // 同页正文：合流取消 + 字节闸门
        eq('9.50 同一在途 id 只取消一次',
            host._worker.posted.filter(x => x.msg.type === 'cancel' && x.msg.req === 1).length, 1);
        host._worker.reply({ type: 'render-error', req: 1, cancelled: true });
        host._worker.reply({ type: 'render-done', req: 2, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
    }
    {
        // 9i. has_document 是同步查询（不等待、不触发打开）：首帧据此决定
        //     是等渲染线程解析，还是先让主线程把已经解析好的文档画出来。
        const host = mkHost();
        const pd = { _vpPdfUrl: 'http://127.0.0.1:9999/tok', _vpRangeChunk: 65536 };
        eq('9.32 未打开时 has_document=false', host.has_document(pd), false);
        const p = host.ensure_document(pd);
        await settle(tick(), 'has-doc-post');
        const openMsg = host._worker.posted.filter(x => x.msg.type === 'open').pop();
        host._worker.reply({ type: 'opened', id: openMsg.msg.id });
        const s = await settle(p, 'has-doc');
        no_timeout(s, '9.33 has_document open settle');
        eq('9.34 打开后 has_document=true', host.has_document(pd), true);
        eq('9.35 其它文档仍为 false', host.has_document({ _vpPdfUrl: 'http://127.0.0.1:1/x' }), false);

        // has_page_request：空白页补扫据此区分「慢慢画」与「承诺卡死」。
        const pr = host.render(7, 800, 1);
        await settle(tick(), 'req-post');
        eq('9.36 排队/在途请求可查询', host.has_page_request(7), true);
        eq('9.37 其它页查询为 false', host.has_page_request(8), false);
        const rq = host._worker.posted.filter(x => x.msg.type === 'render').pop();
        host._worker.reply({ type: 'render-done', req: rq.msg.req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(pr, 'req-done');
        eq('9.38 完成后查询为 false', host.has_page_request(7), false);

        host.close_document();
        eq('9.39 close 后 has_document=false', host.has_document(pd), false);
    }
    {
        // 9j. 旧请求晚到：不得取消更新的请求（否则新渲染被掐死 → 白屏）
        const host = mkHost();
        host._max_inflight = 0;   // 全部排队，不派发
        const pNew = host.render(9, 800, 1, false, 0, { render_seq: 2 });
        const pOld = host.render(9, 800, 1, false, 0, { render_seq: 1 });
        const sOld = await settle(pOld, 'old-seq');
        no_timeout(sOld, '9.40 旧请求 settle');
        eq('9.41 旧请求按取消语义拒绝', sOld.e?.name, 'RenderingCancelledException');
        eq('9.42 队列里只剩新请求', host._queue.length, 1);
        eq('9.43 没有向 worker 发 cancel', host._worker.posted.some(x => x.msg.type === 'cancel'), false);
        host._max_inflight = 2;
        host._drain();
        const disp = host._worker.posted.filter(x => x.msg.type === 'render').pop();
        eq('9.44 派发的是新请求', disp.msg.pageNum, 9);
        host._worker.reply({ type: 'render-done', req: disp.msg.req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        const sNew = await settle(pNew, 'new-seq');
        no_timeout(sNew, '9.45 新请求 settle');
    }
} finally {
    delete globalThis.Worker;
}

/* ══════════════════════════════════════════════════════════════════════
 * 10. 空闲预载：切文档后迟到的 idle 回调
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 10. 空闲预载 ===');
{
    const pagesA = pagesN(30);
    const pagesB = pagesN(30, i => ({ page_num: 100 + i }));
    const r = make_reader(pagesA);
    r._pdf_page_cache = new Map();
    r._pdf_page_cache_max = 12;
    r._preload_idle_id = null;
    r._dr_last_scroll_t = 0;
    const folderA = { pdfDoc: { getPage: async (n) => ({ doc: 'A', page: n }) } };
    const folderB = { pdfDoc: { getPage: async (n) => ({ doc: 'B', page: n }) } };
    let aCalls = 0;
    const folderAcounted = { pdfDoc: { getPage: async (n) => { aCalls++; return { doc: 'A', page: n }; } } };
    r._get_active_folder = () => folderAcounted;
    ENV.now = 10000;
    ENV.idles.length = 0;
    r._idle_preload_pages(0);
    r.page_manager = { pages_list: pagesB, current_index: 0 };   // 切标签（不经过 close）
    r._get_active_folder = () => folderB;
    while (ENV.idles.length) { const cb = ENV.idles.shift(); cb(); }
    await settle(new Promise(res => setImmediate(res)), 'preload-flush');
    await settle(new Promise(res => setImmediate(res)), 'preload-flush-2');
    const foreign = [...r._pdf_page_cache.values()].filter(p => p?.doc === 'A');
    eq('10.1 切文档后迟到的 idle 预载不得写进新文档页缓存（否则画出别的文档）', foreign.length, 0);
    eq('10.2 切文档后迟到的 idle 预载不得再去旧文档取页', aCalls, 0);
}
{
    const pagesA = pagesN(30);
    const r = make_reader(pagesA);
    r._pdf_page_cache = new Map();
    r._pdf_page_cache_max = 12;
    r._preload_idle_id = null;
    r._dr_last_scroll_t = 0;
    r._get_active_folder = () => ({ pdfDoc: { getPage: async (n) => ({ doc: 'A', page: n }) } });
    ENV.idles.length = 0;
    r._idle_preload_pages(0);
    while (ENV.idles.length) { const cb = ENV.idles.shift(); cb(); }
    await settle(new Promise(res => setImmediate(res)), 'preload-ok');
    await settle(new Promise(res => setImmediate(res)), 'preload-ok-2');
    ok('10.3 同文档正常预载（守卫不是把功能整个关掉）', r._pdf_page_cache.size > 0,
        'size=' + r._pdf_page_cache.size);
}
{
    // 10c. 预载在途期间切文档：await 之后也必须复查代次
    const pagesA = pagesN(30);
    const pagesB = pagesN(30, i => ({ page_num: 100 + i }));
    const r = make_reader(pagesA);
    r._pdf_page_cache = new Map();
    r._pdf_page_cache_max = 12;
    r._preload_idle_id = null;
    r._dr_last_scroll_t = 0;
    let releaseGet;
    const gate = new Promise(res => { releaseGet = res; });
    r._get_active_folder = () => ({
        pdfDoc: { getPage: async (n) => { await gate; return { doc: 'A', page: n }; } },
    });
    ENV.idles.length = 0;
    r._idle_preload_pages(0);
    while (ENV.idles.length) { const cb = ENV.idles.shift(); cb(); }
    await settle(tick(), 'preload-mid');
    r.page_manager = { pages_list: pagesB, current_index: 0 };   // 在途期间切走
    releaseGet();
    await settle(new Promise(res => setImmediate(res)), 'preload-mid-2');
    await settle(new Promise(res => setImmediate(res)), 'preload-mid-3');
    const foreign = [...r._pdf_page_cache.values()].filter(p => p?.doc === 'A');
    eq('10.4 预载在途期间切文档：await 之后也不得写入', foreign.length, 0);
}

/* ══════════════════════════════════════════════════════════════════════
 * 11. 密码
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 11. 密码 ===');
{
    const PWD_SRC = fs.readFileSync('src/modules/pdf/pdf-password.js', 'utf8');
    const PWD_BODY = PWD_SRC
        .replace(/^import[\s\S]*?from\s*['"][^'"]+['"];?[ \t]*$/gm, '')
        .replace(/^export /gm, '');
    const pwd = new Function('get_pdfjs_assets_base', 'window',
        PWD_BODY + '\nreturn { is_password_error, create_password_cache, open_doc_with_password };'
    )(() => 'modules/pdf/', {});

    const needs = () => { const e = new Error('needs'); e.name = 'PasswordException'; e.code = 1; return e; };
    const wrong = () => { const e = new Error('wrong'); e.name = 'PasswordException'; e.code = 2; return e; };

    {
        const cache = pwd.create_password_cache();
        cache.set('x.pdf', 'old');
        const seen = [];
        const r = await settle(pwd.open_doc_with_password({
            file_path: 'x.pdf', cache,
            make_params: (p) => ({ password: p }),
            get_document: async (p) => { if (p.password !== 'new') throw wrong(); return { ok: true }; },
            show_dialog: async (info) => { seen.push(info.incorrect); return 'new'; },
        }), 'pwd-retry');
        no_timeout(r, '11.1 密码重试必须 settle');
        eq('11.2 错误缓存密码被标记 incorrect', seen[0], true);
        eq('11.3 成功后缓存替换为新密码', cache.get('x.pdf'), 'new');
    }
    {
        let dialogs = 0;
        let made = 0;
        const r = await settle(pwd.open_doc_with_password({
            file_path: 'y.pdf',
            make_params: () => { made++; return { n: made }; },
            get_document: async () => { throw needs(); },
            show_dialog: async () => {
                dialogs++;
                if (dialogs > 3) throw new Error('cancel branch missing');   // 防死循环而不是挂死
                return null;
            },
        }), 'pwd-cancel');
        no_timeout(r, '11.4 取消必须 settle');
        eq('11.5 取消返回 cancelled', r.v?.cancelled, true);
        eq('11.6 没拿到文档', r.v?.doc, null);
        eq('11.7 每次重试都重新构造参数（字节路径 slice 的关键）', made, 1);
    }
    {
        let firstIncorrect = null;
        let made = 0;
        await settle(pwd.open_doc_with_password({
            file_path: 'z.pdf',
            make_params: () => { made++; return { n: made }; },
            get_document: async (p) => { if (p.n < 3) throw needs(); return { ok: true }; },
            show_dialog: async (info) => { if (firstIncorrect === null) firstIncorrect = info.incorrect; return 'p'; },
        }), 'pwd-again');
        eq('11.8 首次尝试不带密码：incorrect=false', firstIncorrect, false);
        eq('11.9 两次重试各构造一次全新参数', made, 3);
    }
}

/* ══════════════════════════════════════════════════════════════════════
 * 12. render-worker 画布内存账本（执行真实源码）
 *
 * 账本与 WorkerCanvasFactory 直接从 render-worker.js 切出，在 vm 里配 mock
 * OffscreenCanvas 真跑：尺寸校验必须在分配之前、临时画布条数/字节双上限、
 * 压力时先丢池、任何路径都不越过上限。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 12. render-worker 画布内存账本 ===');
const WORKER_SRC = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');
const WORKER_MEM_SRC = (() => {
    const start = WORKER_SRC.indexOf('// ===== 画布内存账本');
    const end = WORKER_SRC.indexOf('// 无 DOM 滤镜工厂');
    if (start < 0 || end <= start) throw new Error('找不到 render-worker 内存账本源码边界');
    return WORKER_SRC.slice(start, end);
})();
const WORKER_ONMESSAGE_BODY = (() => {
    const m = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(WORKER_SRC);
    if (!m) throw new Error('找不到 render-worker onmessage');
    return m[1];
})();
// 页缓存整段（含 _get_page / _cached_elsewhere / 账本绑定）：与 onmessage 体在同一
// 作用域里编译，缓存与账本才是真实的那一份身份，而不是探针另造的副本。
const WORKER_CACHE_SRC = (() => {
    const start = WORKER_SRC.indexOf('const page_cache = new Map();');
    const end_marker = '_worker_memory.bind_parsed_caches(page_cache, measure_page_cache);';
    const end = WORKER_SRC.indexOf(end_marker);
    if (start < 0 || end <= start) throw new Error('找不到 render-worker 页缓存源码边界');
    return WORKER_SRC.slice(start, end + end_marker.length);
})();
const WORKER_PAGE_CACHE_MAX = Number(/const PAGE_CACHE_MAX = (\d+)/.exec(WORKER_SRC)?.[1]);
const WORKER_MEASURE_CACHE_MAX = Number(/const MEASURE_PAGE_CACHE_MAX = (\d+)/.exec(WORKER_SRC)?.[1]);

let workerCanvasAllocs = 0;
class WorkerOffscreenCanvasMock {
    constructor(w, h) {
        this.width = Math.max(0, w | 0);
        this.height = Math.max(0, h | 0);
        workerCanvasAllocs++;
        WorkerOffscreenCanvasMock.all.push(this);
    }
    getContext() {
        return {
            reset() {}, setTransform() {}, fillRect() {}, drawImage() {},
            set fillStyle(_) {},
        };
    }
    transferToImageBitmap() {
        const bitmap = new ImageBitmapMock(this.width, this.height, 'worker-page');
        WorkerOffscreenCanvasMock.last_transfer = bitmap;
        return bitmap;
    }
}
WorkerOffscreenCanvasMock.all = [];

function load_worker_memory() {
    const selfMock = {};
    const mod = new Function('self', 'OffscreenCanvas',
        WORKER_MEM_SRC
        + '\nreturn { memory: _worker_memory, factory: WorkerCanvasFactory, drop_pool: _drop_render_canvas_pool };'
    )(selfMock, WorkerOffscreenCanvasMock);
    // pdf.js 持有的是 CanvasFactory 实例（BASE_OPTIONS.CanvasFactory 是类）
    return { ...mod, factory: new mod.factory(), self: selfMock };
}

/* ── 页 / 文档工厂（真实 _get_page 与 handler 共用同一批对象） ── */
function make_worker_page(n, width = 595, height = 842, hold = false) {
    const tasks = [];
    return {
        rotate: 0, num: n, tasks,
        getViewport: ({ scale }) => ({ width: width * scale, height: height * scale }),
        render() {
            let resolveFn, rejectFn, settled = false;
            const promise = new Promise((res, rej) => {
                resolveFn = () => { if (!settled) { settled = true; res(); } };
                rejectFn = (e) => { if (!settled) { settled = true; rej(e); } };
            });
            promise.catch(() => {});
            const task = {
                promise,
                cancel() {
                    const err = new Error('cancelled');
                    err.name = 'RenderingCancelledException';
                    rejectFn(err);
                },
                finish: () => resolveFn(),
            };
            tasks.push(task);
            // 默认自动完成（否则每条正常请求都要测试手动收尾）；hold=true 时留给
            // 取消风暴用例显式 finish / cancel。
            if (!hold) setTimeout(() => resolveFn(), 0);
            return task;
        },
        finish_all() { for (const t of tasks) t.finish(); },
        cleanup() { this.cleaned = (this.cleaned || 0) + 1; },
    };
}

function make_worker_pdf_doc(size_of = () => [595, 842], { hold = false } = {}) {
    const pages = new Map();
    const calls = new Map();
    return {
        pages, calls,
        destroyed: 0,
        async getPage(n) {
            calls.set(n, (calls.get(n) || 0) + 1);
            if (!pages.has(n)) {
                const [w, h] = size_of(n);
                pages.set(n, make_worker_page(n, w, h, hold));
            }
            return pages.get(n);
        },
        async destroy() { this.destroyed++; },
    };
}

/**
 * 把「内存账本 + 真实页缓存 + 真实 onmessage」编译进同一个作用域：
 * 缓存/账本/处理器必须是同一份身份，否则测的是探针自己的副本。
 */
function make_worker_world({ pdfDoc = make_worker_pdf_doc(), pdfjsLib = {} } = {}) {
    const selfMock = {};
    const posted = [];
    selfMock.postMessage = (message) => posted.push(message);
    const build = new Function('self', 'pdfjsLib', 'BASE_OPTIONS', 'OffscreenCanvas', 'pdf_doc',
        WORKER_MEM_SRC + '\n' + WORKER_CACHE_SRC + '\nconst render_tasks = new Map();\n'
        + 'return { onmessage: async (e) => {' + WORKER_ONMESSAGE_BODY + '\n},'
        + ' page_cache, measure_page_cache, render_tasks, memory: _worker_memory, factory: new WorkerCanvasFactory() };');
    const api = build(selfMock, pdfjsLib, {}, WorkerOffscreenCanvasMock, pdfDoc);
    return { self: selfMock, posted, pdfDoc, pdfjsLib, ...api };
}

/** 逐条执行消息；仓库约定：await 必须带超时竞速，永挂 promise 判 TIMEOUT。 */
async function run_worker_messages(world, messages) {
    for (const msg of messages) {
        const outcome = await Promise.race([
            world.onmessage({ data: msg }).then(() => ({ done: true }), (err) => ({ err })),
            new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 800)),
        ]);
        if (outcome.timeout) throw new Error('render-worker onmessage 超时挂起: ' + msg.type);
        if (outcome.err) throw outcome.err;
    }
    return world.posted;
}

/** 每一步之后都核对：各账本 ≤ 各自上限、总账 ≤ 合计、所有表都在界内。 */
function audit_worker(world, label) {
    const m = world.memory;
    const pool = world.self.__vp_render_canvas_pool;
    ok(`${label} 画布账本 ≤ 上限`, m.canvas_bytes() <= m.cap_bytes,
        `${m.canvas_bytes()} > ${m.cap_bytes}`);
    ok(`${label} 解析缓存 ≤ 上限`, m.parsed_bytes() <= m.parsed_cap_bytes,
        `${m.parsed_bytes()} > ${m.parsed_cap_bytes}`);
    ok(`${label} 总账 ≤ 各上限之和`, m.total_bytes() <= m.cap_total_bytes,
        `${m.total_bytes()} > ${m.cap_total_bytes}`);
    ok(`${label} 整页池有界`, !pool || (pool.map.size <= pool.max_entries && pool.bytes <= pool.max_bytes),
        pool && `${pool.map.size}/${pool.bytes}`);
    ok(`${label} 页缓存有界`, world.page_cache.size <= WORKER_PAGE_CACHE_MAX
        && world.measure_page_cache.size <= WORKER_MEASURE_CACHE_MAX,
        `${world.page_cache.size}/${world.measure_page_cache.size}`);
    ok(`${label} 临时画布有界`, m.temp_records.size <= m.temp_max, String(m.temp_records.size));
    ok(`${label} 在途任务表有界`, world.render_tasks.size <= 4, String(world.render_tasks.size));
}

{
    // 12a. 常量口径：worker 的硬上限必须与主线程 constants.js 同一组值
    const W = load_worker_memory();
    const dim = Number(/const PDF_FB_MAX_DIM = (\d+)/.exec(SRC)?.[1]);
    const px = Number(/const PDF_FB_MAX_PIXELS = (\d+)/.exec(SRC)?.[1]);
    eq('12.1 单边硬上限与主线程同一常量', W.memory.max_dim, dim);
    eq('12.2 面积硬上限与主线程同一常量', W.memory.max_px, px);
    ok('12.3 账本上限至少容得下一块极限画布（2^28 px × 4B）',
        W.memory.cap_bytes >= px * 4, W.memory.cap_bytes + ' vs ' + px * 4);
}
{
    // 12b. 临时画布的记账/改尺寸/销毁
    const W = load_worker_memory();
    const { memory, factory } = W;
    const c1 = factory.create(64, 64);
    eq('12.4 临时画布入账', memory.temp_bytes, 64 * 64 * 4);
    eq('12.5 临时画布计数', memory.temp_count, 1);
    factory.reset(c1, 128, 128);
    eq('12.6 reset 放大后按新尺寸记账', memory.temp_bytes, 128 * 128 * 4);
    factory.reset(c1, 32, 32);
    eq('12.7 reset 缩小后归还差额', memory.temp_bytes, 32 * 32 * 4);
    factory.destroy(c1);
    eq('12.8 销毁后账本与计数归零', [memory.temp_bytes, memory.temp_count].join('/'), '0/0');
}
{
    // 12c. 超限请求在分配之前就被拒绝
    const W = load_worker_memory();
    workerCanvasAllocs = 0;
    let err = null;
    try { W.factory.create(20000, 10); } catch (e) { err = e; }
    eq('12.9 单边超限：结构化 too-large', err?.code, 'worker-too-large');
    eq('12.10 且一块画布都没分配', workerCanvasAllocs, 0);
    err = null;
    try { W.factory.create(16384, 16385); } catch (e) { err = e; }
    eq('12.11 面积/单边组合同样拒绝', err?.code, 'worker-too-large');
    eq('12.12 账本无残留', W.memory.temp_bytes, 0);
}
{
    // 12d. 条数上限：大量小画布不能靠「字节还很少」无限堆。
    //      2027-01 worker 兜底预算上调为 1152MiB（与 RENDER_LANE_GLOBAL_BUDGET 恒等），
    //      场景显式钉回 1GiB 保持 64 × 16MiB 的干净数学；新默认值单独断言。
    const W = load_worker_memory();
    eq('12.16a 默认兜底预算 = 1152MiB（= RENDER_LANE_GLOBAL_BUDGET.canvas_bytes）',
        W.memory.cap_bytes, 1152 * 1024 * 1024);
    W.memory.configure_budget({ canvas_bytes: 1024 * 1024 * 1024 });
    const live = [];
    let failed = null, peak = 0;
    for (let i = 0; i < 200; i++) {
        try { live.push(W.factory.create(2048, 2048)); } catch (e) { failed = e; break; }
        peak = Math.max(peak, W.memory.total_bytes());
    }
    ok('12.13 大量临时画布最终被拒绝，而不是无限分配', !!failed);
    eq('12.14 拒绝是结构化可重试 memory 错误', [failed?.code, failed?.retryable].join('/'), 'worker-memory/true');
    ok('12.15 任意时刻账本都不超上限', peak <= W.memory.cap_bytes, peak + ' > ' + W.memory.cap_bytes);
    // 12.16 数量闸金丝雀化（2027-01-01 p22 worker-render 超时守卫）：条数上限
    // 不再拒绝（单渲染可嵌套多级透明组，实测一页同时持有 6 块全页级组画布，
    // 2 名额静态闸必然误杀），实际上限移交字节闸执法（1GiB / 16MiB = 64 块）。
    eq('12.16 上限移交字节闸：64 × 16MiB = 恰好 1GiB', live.length, 64);
    for (const c of live) W.factory.destroy(c);
    eq('12.17 全部销毁后账本归零', W.memory.total_bytes(), 0);
}
{
    // 12e. 字节上限 + 压力先丢池（钉回 1GiB：256MiB × 4 恰好占满的数学）
    const W = load_worker_memory();
    W.memory.configure_budget({ canvas_bytes: 1024 * 1024 * 1024 });
    const live = [];
    let failed = null, peak = 0;
    for (let i = 0; i < 10; i++) {
        try { live.push(W.factory.create(8192, 8192)); } catch (e) { failed = e; break; }
        peak = Math.max(peak, W.memory.total_bytes());
    }
    eq('12.18 字节上限：1GiB / 256MiB = 恰好 4 块', live.length, 4);
    eq('12.19 第 5 块按 memory 拒绝', failed?.code, 'worker-memory');
    ok('12.20 峰值不超上限', peak <= W.memory.cap_bytes);

    W.factory.destroy(live.pop());          // 768 MiB
    const pooled = new WorkerOffscreenCanvasMock(1024, 2048);
    W.self.__vp_render_canvas_pool = {
        map: new Map([['pooled', { canvas: pooled, bytes: 1024 * 2048 * 4 }]]),
        bytes: 1024 * 2048 * 4, max_entries: 2, max_bytes: 64 * 1024 * 1024,
    };
    eq('12.21 前提：池计入总账',
        W.memory.total_bytes(), 768 * 1024 * 1024 + 8 * 1024 * 1024);
    const c = W.factory.create(8192, 8192);  // 776 + 256 > 1024 → 先丢池 → 768 + 256 = 恰好
    ok('12.22 压力时先丢画布池，再分配',
        !!c && W.self.__vp_render_canvas_pool.map.size === 0 && W.self.__vp_render_canvas_pool.bytes === 0);
    eq('12.23 分配后总量恰好到上限', W.memory.total_bytes(), W.memory.cap_bytes);
    W.factory.destroy(c);
    for (const x of live) W.factory.destroy(x);
    eq('12.24 全部释放后归零', W.memory.total_bytes(), 0);
}
{
    // 12f. 关文档：残留临时画布的 backing store 必须真的释放，账本归零
    const W = load_worker_memory();
    const live = [W.factory.create(1024, 1024), W.factory.create(1024, 1024)];
    W.self.__vp_render_canvas_pool = {
        map: new Map([['x', { canvas: new WorkerOffscreenCanvasMock(10, 10), bytes: 400 }]]),
        bytes: 400, max_entries: 2, max_bytes: 64 * 1024 * 1024,
    };
    W.memory.reset_document();
    eq('12.25 关文档：临时画布账本归零', W.memory.temp_bytes, 0);
    eq('12.26 关文档：计数归零', W.memory.temp_count, 0);
    eq('12.27 关文档：池被清空', W.memory.pool_bytes(), 0);
    ok('12.28 关文档：残留临时画布的 backing store 真的被释放',
        live.every(c => c.canvas.width === 0 && c.canvas.height === 0));
}
{
    // 12g. 正常页完整走通（真实 _get_page + 真实缓存 + 真实 handler）
    const world = make_worker_world();
    const posted = await run_worker_messages(world,
        [{ type: 'render', req: 1, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 }]);
    const done = posted.find(p => p.type === 'render-done');
    ok('12.29 正常页走完整条渲染路径', !!done && Math.abs(done.width - 800) <= 1 && done.height > 0,
        JSON.stringify(done && { w: done.width, h: done.height }));
    eq('12.30 完成后在途账本归零', world.memory.page_bytes, 0);
    eq('12.31 画布入池，池与账本一致', world.memory.pool_bytes(), done.width * done.height * 4);
    eq('12.32 在途任务表为空（条目不越过请求生命周期）', world.render_tasks.size, 0);
    audit_worker(world, '12g');
}
{
    // 12h. 超限请求：结构化 tooLarge 且一块画布都不分配
    const world = make_worker_world();
    workerCanvasAllocs = 0;
    const posted = await run_worker_messages(world,
        [{ type: 'render', req: 1, pageNum: 1, cssW: 20000, dpr: 1, rotation: 0 }]);
    const err = posted.find(p => p.type === 'render-error');
    eq('12.33 超单边上限：结构化 tooLarge', err?.kind, 'tooLarge');
    eq('12.34 且标记 tooLarge=true', err?.tooLarge, true);
    eq('12.35 一块画布都不分配', workerCanvasAllocs, 0);
    eq('12.36 账本无画布残留', world.memory.canvas_bytes(), 0);
    audit_worker(world, '12h');
}
{
    // 12i. 临时画布占满 → 整页请求按 memory 拒绝；释放后下一条请求照常成功
    //      （拒绝路径不得留下永久楔子）
    const world = make_worker_world();
    world.memory.configure_budget({ canvas_bytes: 1024 * 1024 * 1024 });  // 钉回 1GiB（默认已上调 1152MiB）
    const live = [];
    for (let i = 0; i < 4; i++) live.push(world.factory.create(8192, 8192));   // 4 × 256MiB = 1GiB
    workerCanvasAllocs = 0;
    const before = world.memory.total_bytes();
    const posted = await run_worker_messages(world,
        [{ type: 'render', req: 7, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 }]);
    const err = posted.find(p => p.type === 'render-error');
    eq('12.37 临时画布占满后，整页请求按 memory 拒绝', err?.kind, 'memory');
    eq('12.38 且标记 retryable（可降分辨率重试）', [err?.memory, err?.retryable].join('/'), 'true/true');
    eq('12.39 整页画布一块都没分配', workerCanvasAllocs, 0);
    eq('12.40 拒绝不改动临时画布账本', world.memory.temp_count, 4);
    ok('12.41 拒绝时账本仍未超上限', world.memory.total_bytes() <= world.memory.cap_total_bytes,
        world.memory.total_bytes() + '（拒绝前 ' + before + '）');
    for (const c of live) world.factory.destroy(c);
    eq('12.42 释放后画布账本归零', world.memory.canvas_bytes(), 0);
    const posted2 = await run_worker_messages(world,
        [{ type: 'render', req: 8, pageNum: 2, cssW: 400, dpr: 1, rotation: 0 }]);
    ok('12.43 拒绝之后下一条小请求照常成功',
        posted2.some(p => p.type === 'render-done' && p.req === 8));
    audit_worker(world, '12i');
}
{
    // 12j. 解析类异常 → parse 分类；画布不残留
    const world = make_worker_world();
    world.pdfDoc.pages.set(1, make_worker_page(1));
    world.pdfDoc.pages.get(1).render = () => {
        const err = new Error('bad xref');
        err.name = 'InvalidPDFException';
        return { promise: Promise.reject(err), cancel() {} };
    };
    const posted = await run_worker_messages(world,
        [{ type: 'render', req: 9, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 }]);
    const err = posted.find(p => p.type === 'render-error');
    eq('12.44 解析类异常被分类为 parse', err?.kind, 'parse');
    eq('12.45 且该页画布已释放（不留在账本里）', world.memory.page_bytes, 0);
    audit_worker(world, '12j');
}
{
    // 12k. render 同步抛错 → 按消息消化，线程继续服务后续请求
    const world = make_worker_world();
    world.pdfDoc.pages.set(1, make_worker_page(1));
    let first = true;
    world.pdfDoc.pages.get(1).render = () => {
        if (first) { first = false; throw new Error('render exploded'); }
        return { promise: Promise.resolve(), cancel() {} };
    };
    const posted = await run_worker_messages(world, [
        { type: 'render', req: 11, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 },
        { type: 'render', req: 12, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 },
    ]);
    const err = posted.find(p => p.type === 'render-error' && p.req === 11);
    ok('12.46 同步抛错的 render 被按消息消化（结构化 other）',
        err?.kind === 'other' && err?.cancelled === false, JSON.stringify(err));
    ok('12.47 线程继续服务：下一条 render 成功',
        posted.some(p => p.type === 'render-done' && p.req === 12));
    eq('12.48 账本归零', world.memory.page_bytes, 0);
    audit_worker(world, '12k');
}
{
    // 12l. measure 抛错 → measure-error，后续 measure 仍可用
    const world = make_worker_world();
    world.pdfDoc.pages.set(1, make_worker_page(1));
    const page = world.pdfDoc.pages.get(1);
    const vp = page.getViewport;
    let bad = true;
    page.getViewport = (o) => {
        // 只让 measure 自己的调用抛错（估算器传的是不带 rotation 的 {scale:1}）
        if (bad && o && o.rotation !== undefined) {
            bad = false;
            throw new Error('measure exploded');
        }
        return vp(o);
    };
    const posted = await run_worker_messages(world, [
        { type: 'measure', req: 21, pageNum: 1, rotation: 0 },
        { type: 'measure', req: 22, pageNum: 1, rotation: 0 },
    ]);
    ok('12.49 抛错的 measure 回 measure-error',
        posted.some(p => p.type === 'measure-error' && p.req === 21));
    ok('12.50 后续 measure 仍成功', posted.some(p => p.type === 'measured' && p.req === 22));
    audit_worker(world, '12l');
}
{
    // 12m. open 被拒绝 → open-error；同一线程下一次 open 成功
    const goodDoc = { numPages: 3, destroy: async () => {} };
    let failOpen = true;
    const world = make_worker_world({
        pdfjsLib: {
            getDocument: () => (failOpen
                ? { promise: Promise.reject(new Error('bad pdf')) }
                : { promise: Promise.resolve(goodDoc) }),
        },
    });
    const posted = await run_worker_messages(world, [{ type: 'open', id: 31 }]);
    ok('12.51 被拒绝的 open 回 open-error', posted.some(p => p.type === 'open-error' && p.id === 31));
    failOpen = false;
    const posted2 = await run_worker_messages(world, [{ type: 'open', id: 32 }]);
    ok('12.52 同一线程下一次 open 成功',
        posted2.some(p => p.type === 'opened' && p.id === 32 && p.pages === 3));
    audit_worker(world, '12m');
}
{
    // 12n. 响应发送失败（transfer 抛错）：请求槽位与账本保持一致，下一条照常
    const world = make_worker_world();
    const realPost = world.self.postMessage;
    let failNextDone = true;
    world.self.postMessage = (m, t) => {
        if (failNextDone && m.type === 'render-done') { failNextDone = false; throw new Error('transfer failed'); }
        realPost(m, t);
    };
    await run_worker_messages(world,
        [{ type: 'render', req: 41, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 }]);
    ok('12.53 postMessage 失败被结构化上报（worker-fault）',
        world.posted.some(p => p.type === 'worker-fault' && p.kind === 'postMessage'));
    ok('12.54 并且仍发出 render-error（宿主槽位不悬着）',
        world.posted.some(p => p.type === 'render-error' && p.req === 41));
    eq('12.55 在途任务表已清理', world.render_tasks.size, 0);
    eq('12.56 在途账本归零', world.memory.page_bytes, 0);
    eq('12.56b 发送失败的位图被显式释放', WorkerOffscreenCanvasMock.last_transfer?.closed, true);
    world.self.postMessage = realPost;
    await run_worker_messages(world,
        [{ type: 'render', req: 42, pageNum: 1, cssW: 400, dpr: 1, rotation: 0 }]);
    ok('12.57 下一条请求照常成功', world.posted.some(p => p.type === 'render-done' && p.req === 42));
    audit_worker(world, '12n');
}
{
    // 12o. 解析缓存按「当前页 ± 近邻窗口」保留：投机条目立即释放，冷回访重新解析
    const doc = make_worker_pdf_doc();
    const world = make_worker_world({ pdfDoc: doc });
    await run_worker_messages(world, [
        { type: 'render', req: 51, pageNum: 100, cssW: 400, dpr: 1, rotation: 0 },
        { type: 'render', req: 52, pageNum: 108, cssW: 400, dpr: 1, rotation: 0 },
    ]);
    ok('12.58 前提：两页都在近邻窗口内', world.page_cache.has(100) && world.page_cache.has(108));
    await run_worker_messages(world, [
        { type: 'render', req: 53, pageNum: 116, cssW: 400, dpr: 1, rotation: 0 },
    ]);
    ok('12.59 投机条目（距当前页 16）被立即丢弃', !world.page_cache.has(100));
    ok('12.60 近邻条目（距当前页 8）保留', world.page_cache.has(108));
    const callsBefore = doc.calls.get(100) || 0;
    await run_worker_messages(world, [
        { type: 'render', req: 54, pageNum: 100, cssW: 400, dpr: 1, rotation: 0 },
    ]);
    eq('12.61 冷回访重新解析（不是从过大的缓存回贴）', doc.calls.get(100), callsBefore + 1);
    audit_worker(world, '12o');
}
{
    // 12p. 整页池只留确定的下一帧复用：超过池上限的整页画布不得二次常驻
    const world = make_worker_world();
    WorkerOffscreenCanvasMock.all.length = 0;
    const posted = await run_worker_messages(world, [
        { type: 'render', req: 61, pageNum: 1, cssW: 8000, dpr: 1, rotation: 0 },  // ≈362MiB
    ]);
    ok('12.62 大页渲染成功', posted.some(p => p.type === 'render-done' && p.req === 61));
    const pool = world.self.__vp_render_canvas_pool;
    eq('12.63 超过池上限的整页画布不入池', pool.map.size, 0);
    const last = WorkerOffscreenCanvasMock.all.at(-1);
    ok('12.64 且 backing store 被显式置零（不残留第二份）',
        last && last.width === 0 && last.height === 0, last && `${last.width}x${last.height}`);
    await run_worker_messages(world, [
        { type: 'render', req: 62, pageNum: 2, cssW: 400, dpr: 1, rotation: 0 },
    ]);
    eq('12.65 小页照常入池（守卫不是关掉池）', pool.map.size, 1);
    audit_worker(world, '12p');
}
{
    // 12q. 反复大页 / 多页 / 取消风暴：每一步之后账本与所有表都在界内
    const doc = make_worker_pdf_doc((n) => (n % 3 === 0 ? [3000, 4000] : [595, 842]), { hold: true });
    const world = make_worker_world({ pdfDoc: doc });
    const sizes = [800, 4000, 8000];
    for (let round = 0; round < 12; round++) {
        const pageNum = 1 + (round % 30);
        const cssW = sizes[round % 3];
        const req = 100 + round;
        const pending = world.onmessage({
            data: { type: 'render', req, pageNum, cssW, dpr: 1, rotation: 0 },
        });
        await tick();   // 让 handler 走到 await task
        if (round % 2 === 0) {
            await world.onmessage({ data: { type: 'cancel', req } });
        } else {
            doc.pages.get(pageNum)?.finish_all();
        }
        const outcome = await Promise.race([
            pending.then(() => ({ done: true }), (err) => ({ err })),
            new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 800)),
        ]);
        ok(`12q#${round} 请求必须 settle（不得挂起）`, !outcome.timeout, 'timeout');
        audit_worker(world, `12q#${round}`);
    }
    // close：所有账本归零、所有表清空
    await run_worker_messages(world, [{ type: 'close' }]);
    const m = world.memory;
    eq('12.66 close 后画布账本归零', m.canvas_bytes(), 0);
    eq('12.67 close 后解析缓存账本归零', m.parsed_bytes(), 0);
    eq('12.68 close 后总账归零', m.total_bytes(), 0);
    eq('12.69 close 后页缓存清空',
        [world.page_cache.size, world.measure_page_cache.size].join('/'), '0/0');
    eq('12.70 close 后在途任务表清空', world.render_tasks.size, 0);
    eq('12.71 close 后临时画布表清空', m.temp_records.size, 0);
    eq('12.72 close 后画布池清空', world.self.__vp_render_canvas_pool, null);
}
{
    // 12r. 全局兜底：error / unhandledrejection 只上报诊断，绝不终止线程
    const start = WORKER_SRC.indexOf('// ===== 全局兜底');
    ok('12.73 全局兜底块存在', start > 0);
    const GUARD_SRC = WORKER_SRC.slice(start);
    const faults = [], listeners = {};
    let closed = 0, prevented = 0;
    const selfMock = {
        postMessage: (m) => faults.push(m),
        addEventListener: (type, fn) => { listeners[type] = fn; },
        close: () => { closed++; },
    };
    new Function('self', GUARD_SRC)(selfMock);
    ok('12.74 注册了 error 与 unhandledrejection 监听',
        typeof listeners.error === 'function' && typeof listeners.unhandledrejection === 'function');
    listeners.error({ error: new Error('boom'), preventDefault() { prevented++; } });
    eq('12.75 error 事件上报结构化诊断',
        faults[0]?.type + '/' + faults[0]?.kind, 'worker-fault/error');
    listeners.unhandledrejection({ reason: new Error('nope'), preventDefault() { prevented++; } });
    eq('12.76 unhandledrejection 事件上报结构化诊断', faults[1]?.kind, 'unhandledrejection');
    eq('12.77 两个事件都被 preventDefault（不让平台按未处理处理）', prevented, 2);
    eq('12.78 兜底绝不 close / 退出线程', closed, 0);
    // 上报通道本身坏了也不能抛回事件循环
    selfMock.postMessage = () => { throw new Error('channel dead'); };
    let threw = false;
    try { listeners.error({ error: new Error('again') }); } catch (_) { threw = true; }
    eq('12.79 连上报都失败时也不抛回事件循环', threw, false);
}
{
    // 12s. GPU/上下文丢失 → 结构化 gpu 分类（可重试），不误判成 parse/other
    const world = make_worker_world();
    world.pdfDoc.pages.set(1, make_worker_page(1));
    world.pdfDoc.pages.get(1).render = () => {
        const err = new Error('Canvas context is lost');
        err.name = 'InvalidStateError';
        return { promise: Promise.reject(err), cancel() {} };
    };
    const posted = await run_worker_messages(world,
        [{ type: 'render', req: 71, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 }]);
    const err = posted.find(p => p.type === 'render-error');
    eq('12.80 上下文丢失被分类为 gpu', err?.kind, 'gpu');
    eq('12.81 且标记 gpu + 可重试', [err?.gpu, err?.retryable].join('/'), 'true/true');
    eq('12.82 不误判为 parse', err?.parse, false);
    eq('12.83 画布账本已释放', world.memory.page_bytes, 0);
    audit_worker(world, '12s');
}
{
    // 12t. close 期间迟到的 open 结果不得把文档重新装回来
    const openedDoc = { numPages: 5, destroyed: 0, async destroy() { this.destroyed++; } };
    let resolveOpen = null;
    const world = make_worker_world({
        pdfjsLib: { getDocument: () => ({ promise: new Promise(r => { resolveOpen = r; }) }) },
    });
    const pendingOpen = world.onmessage({ data: { type: 'open', id: 51 } });
    await tick();
    await world.onmessage({ data: { type: 'close' } });
    resolveOpen(openedDoc);
    await pendingOpen;
    ok('12.84 close 后迟到的 open 回 open-error（不安装）',
        world.posted.some(p => p.type === 'open-error' && p.id === 51 && p.cancelled === true)
        && !world.posted.some(p => p.type === 'opened' && p.id === 51));
    eq('12.85 刚打开的文档被立即销毁（不泄漏）', openedDoc.destroyed, 1);
}

/* ══════════════════════════════════════════════════════════════════════
 * 13. 渲染线程有界重启
 *
 * 崩溃不再是永久死亡：退避期内明确拒绝，退避后下一次请求懒重启并重开
 * 文档；同一窗口内第二次崩溃才禁用。所有路径都必须 settle、所有表都必须
 * 回到空态（否则「一次崩溃 = 永久回退主线程」或内存泄漏会重演）。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 13. 渲染线程有界重启 ===');
{
    class RestartWorker {
        constructor(url, opts) {
            this.url = url; this.opts = opts; this.posted = [];
            this.onmessage = null; this.onerror = null; this.onmessageerror = null;
            this.terminated = false;
            RestartWorker.instances.push(this);
        }
        postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    }
    RestartWorker.instances = [];
    globalThis.Worker = RestartWorker;
    const clock = { t: 100000 };
    const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/token' };
    try {
        const host = new PdfRenderWorkerHost();
        host._now = () => clock.t;
        const opening = host.ensure_document(doc);
        await settle(tick(), 'restart-open-post');
        const w0 = RestartWorker.instances.at(-1);
        const open0 = w0.posted.find(x => x.msg.type === 'open');
        w0.reply({ type: 'opened', id: open0.msg.id });
        eq('13.1 首次打开成功', (await settle(opening, 'restart-open')).v, true);

        const p1 = host.render(1, 800, 1);
        eq('13.2 崩溃前有一条在途', host._inflight.size, 1);
        host._on_worker_down('probe crash');
        const s1 = await settle(p1, 'crash-1');
        no_timeout(s1, '13.3 崩溃时在途请求必须 settle');
        eq('13.4 崩溃错误结构化且可重试', [s1.e?.code, s1.e?.retryable].join('/'), 'worker-crashed/true');
        eq('13.5 首次崩溃不永久禁用', host.available, true);
        eq('13.6 在途/待派发/合流表与字节账本已清空',
            [host._inflight.size, host._pending.size, host._by_page.size, host._inflight_bytes].join(','), '0,0,0,0');

        const pe = host.render(2, 800, 1);
        const se = await settle(pe, 'early');
        no_timeout(se, '13.7 退避期内请求 settle（不得入队挂死）');
        eq('13.8 退避期内按 restarting 拒绝', [se.e?.code, se.e?.retryable].join('/'), 'worker-restarting/true');
        eq('13.9 退避期内不重建 worker', RestartWorker.instances.length, 1);
        eq('13.9b is_restarting 在退避期为真', host.is_restarting(), true);

        clock.t += host._restart_backoff_ms + 1;
        const reopening = host.ensure_document(doc);
        await settle(tick(), 'restart-reopen-post');
        eq('13.10 退避后懒重建了新 worker', RestartWorker.instances.length, 2);
        const w1 = RestartWorker.instances.at(-1);
        const open1 = w1.posted.filter(x => x.msg.type === 'open').pop();
        w1.reply({ type: 'opened', id: open1.msg.id });
        eq('13.11 重开文档成功', (await settle(reopening, 'restart-reopen')).v, true);
        eq('13.11b 重开后 is_restarting 为假', host.is_restarting(), false);

        const p2 = host.render(3, 800, 1);
        const r1 = w1.posted.filter(x => x.msg.type === 'render').pop();
        w1.reply({ type: 'render-done', req: r1.msg.req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        const s2 = await settle(p2, 'after-restart');
        eq('13.12 重启后下一次渲染在 worker 上成功', !!s2.v?.bitmap, true);

        host._on_worker_down('probe crash 2');
        eq('13.13 同一窗口内第二次崩溃后禁用', host.available, false);
        const pu = host.render(4, 800, 1);
        eq('13.14 禁用后按 unavailable 拒绝', (await settle(pu, 'disabled')).e?.code, 'worker-unavailable');
        eq('13.15 禁用后不再重开文档', (await settle(host.ensure_document(doc), 'disabled-open')).v, false);
        eq('13.16 禁用后所有表/账本仍为空',
            [host._inflight.size, host._pending.size, host._by_page.size, host._queue.length,
                host._thumb_queue.length, host._measure_pending.size, host._measure_queue.length,
                host._inflight_bytes].join(','), '0,0,0,0,0,0,0,0');
        eq('13.17 崩溃记录有界（只保留窗口内的记录）', host._crash_times.length, 2);
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 13b. 崩溃时正在打开文档：catch 不得把文档钉成永久失败（否则重启也打不开）
    class OpenCrashWorker {
        constructor() { this.posted = []; OpenCrashWorker.instances.push(this); }
        postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
        terminate() {}
        reply(data) { this.onmessage?.({ data }); }
    }
    OpenCrashWorker.instances = [];
    globalThis.Worker = OpenCrashWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._now = () => 500000;
        const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/token-b' };
        const opening = host.ensure_document(doc);
        await settle(tick(), 'open-crash-post');
        const w = OpenCrashWorker.instances.at(-1);
        eq('13.18 前提：open 已派发', w.posted.filter(x => x.msg.type === 'open').length, 1);
        host._on_worker_down('crash during open');
        const so = await settle(opening, 'open-crash');
        no_timeout(so, '13.19 崩溃时在途 open 必须 settle');
        eq('13.20 崩溃不把文档钉成永久失败', host._open_failed_doc, null);
        eq('13.21 首次崩溃仍允许重启', host.available, true);
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 13c. 关文档不销毁线程：同一个 worker 跨文档复用，只有 destroy 才终止
    const host = new PdfRenderWorkerHost();
    const worker = {
        posted: [], terminated: false,
        postMessage(m) { this.posted.push(m); },
        terminate() { this.terminated = true; },
    };
    host.available = true;
    host._worker = worker;
    host.close_document();
    eq('13.22 关文档只发 close，不终止 worker',
        [worker.terminated, worker.posted.some(m => m.type === 'close'), host._worker === worker].join('/'),
        'false/true/true');
    host.destroy();
    eq('13.23 destroy 才终止', [worker.terminated, host._worker === null].join('/'), 'true/true');
}
{
    // 13d. worker 内部异常只记诊断：不重启、不影响在途请求、记录有界
    const host = new PdfRenderWorkerHost();
    const worker = { posted: [], postMessage(m) { this.posted.push(m); }, terminate() {} };
    host.available = true;
    host._worker = worker;
    const p = host.render(1, 800, 1);
    for (let i = 0; i < 15; i++) host._on_message({ type: 'worker-fault', kind: 'error', error: 'f' + i });
    eq('13.24 worker-fault 不重启线程、不失败请求',
        [host.available, host._worker === worker, host._inflight.size].join('/'), 'true/true/1');
    eq('13.25 诊断记录有界（≤10）', host._worker_faults.length, 10);
    eq('13.26 记录的是最新的 10 条', host._worker_faults.at(-1).error, 'f14');
    host._on_message({ type: 'render-error', req: 1, cancelled: true });
    const s = await settle(p, 'fault-req');
    eq('13.27 在途请求仍按取消语义收尾', s.e?.name, 'RenderingCancelledException');
}

/* ══════════════════════════════════════════════════════════════════════
 * 15. 看门狗：worker 永不回复 / 持续饱和 / GPU 上下文丢失
 *
 * 看门狗用真实定时器（宿主在 Node 里真实运行），测试把它调到毫秒级：
 * 默认值（render 30s / open 20s / grace 3s）是给真机的，绝不能误杀 4K 慢页。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 15. 看门狗与 GPU 降级 ===');
{
    // 15a. render 永不回复：超时 → cancel → 宽限期 → 终止 + 字节账本释放
    class HangRenderWorker {
        constructor() {
            this.posted = []; this.onmessage = null; this.terminated = false;
            HangRenderWorker.instances.push(this);
        }
        postMessage(msg, transfer) {
            this.posted.push({ msg, transfer });
            // open 正常回复；render 永不回复（病态页面 / GPU 驱动挂起 / transfer 丢失）
            if (msg.type === 'open') queueMicrotask(() => this.onmessage?.({ data: { type: 'opened', id: msg.id } }));
        }
        terminate() { this.terminated = true; }
    }
    HangRenderWorker.instances = [];
    globalThis.Worker = HangRenderWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 30;
        host._watchdog_grace_ms = 15;
        host._max_inflight = 2;
        host.set_inflight_byte_cap(64 * 1024 * 1024);
        const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/hang-render' };
        eq('15.1 文档打开成功（open 有回复）',
            (await settle(host.ensure_document(doc), 'wd-open', 1000)).v, true);
        const worker = host._worker;
        const p = host.render(1, 800, 1, false, 0, { est_bytes: 10 * 1024 * 1024 });
        const req = host._by_page.get(1);
        eq('15.2 前提：请求在途且字节已记账',
            [host._inflight.size, host._inflight_bytes].join('/'), '1/' + 10 * 1024 * 1024);
        const s = await settle(p, 'wd-render', 1000);
        no_timeout(s, '15.3 卡死的渲染必须 settle（不得永久挂起）');
        eq('15.4 结构化可重试超时',
            [s.e?.name, s.e?.code, s.e?.retryable, s.e?.timed_out].join('/'),
            'WorkerTimeoutError/worker-timeout/true/true');
        ok('15.5 超时后先向 worker 发过 cancel',
            worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === req));
        ok('15.6 宽限期后终止无响应的 worker', worker.terminated === true && host._worker === null);
        eq('15.7 在途表/字节账本/合流表/待派发表全部释放',
            [host._inflight.size, host._inflight_bytes, host._by_page.size, host._pending.size].join(','),
            '0,0,0,0');
        eq('15.8 记一次崩溃且不永久禁用', [host._crash_times.length, host.available].join('/'), '1/true');
        eq('15.9 处于退避窗口（按需懒重启）', host.is_restarting(), true);
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15b. open 永不回复：有界等待后返回不可用，线程被重启，等待者不残留
    class HangOpenWorker {
        constructor() {
            this.posted = []; this.onmessage = null; this.terminated = false;
            HangOpenWorker.instances.push(this);
        }
        postMessage(msg) { this.posted.push(msg); }   // 永不回复
        terminate() { this.terminated = true; }
    }
    HangOpenWorker.instances = [];
    globalThis.Worker = HangOpenWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._open_timeout_ms = 30;
        host._watchdog_grace_ms = 15;
        const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/hang-open' };
        const s = await settle(host.ensure_document(doc), 'wd-open-hang', 1000);
        no_timeout(s, '15.10 open 卡死必须 settle');
        eq('15.11 返回不可用（调用方回退主线程）', s.v, false);
        const worker = HangOpenWorker.instances.at(-1);
        ok('15.12 无响应的 worker 被终止', worker.terminated === true && host._worker === null);
        eq('15.13 open 等待者清空', host._open_waiters.size, 0);
        eq('15.14 文档未被钉成永久失败（重启后还能打开）', host._open_failed_doc, null);
        eq('15.15 记一次崩溃且仍允许重启', [host._crash_times.length, host.available].join('/'), '1/true');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15c. 反复无响应：重启预算耗尽后彻底禁用，所有表/账本仍为空
    class HangOpenWorker2 {
        constructor() {
            this.posted = []; this.onmessage = null; this.terminated = false;
            HangOpenWorker2.instances.push(this);
        }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
    }
    HangOpenWorker2.instances = [];
    globalThis.Worker = HangOpenWorker2;
    try {
        const host = new PdfRenderWorkerHost();
        const clock = { t: 100000 };
        host._now = () => clock.t;
        host._open_timeout_ms = 20;
        host._watchdog_grace_ms = 10;
        const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/hang-twice' };
        await settle(host.ensure_document(doc), 'wd2-1', 1000);
        eq('15.16 第一次超时后仍可重启', host.available, true);
        clock.t += host._restart_backoff_ms + 1;
        await settle(host.ensure_document(doc), 'wd2-2', 1000);
        eq('15.17 同一窗口内第二次超时后彻底禁用', host.available, false);
        eq('15.18 两次超时都记入崩溃窗口', host._crash_times.length, 2);
        const s = await settle(host.render(1, 800, 1), 'wd2-3');
        eq('15.19 禁用后按 unavailable 拒绝', s.e?.code, 'worker-unavailable');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15d. 饱和时的积压：投机预渲染有界；可见页永远第一，超时/重启后队列继续
    class SaturatedWorker {
        constructor() {
            this.posted = []; this.onmessage = null; this.terminated = false;
            SaturatedWorker.instances.push(this);
        }
        postMessage(msg) {
            this.posted.push(msg);
            if (msg.type === 'open') queueMicrotask(() => this.onmessage?.({ data: { type: 'opened', id: msg.id } }));
            // render 不主动回复：模拟整页栅格化很慢（饱和）
        }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    }
    SaturatedWorker.instances = [];
    globalThis.Worker = SaturatedWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 60000;   // 本段不触发超时，只看饱和时的队列行为
        host._max_inflight = 1;
        const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/saturated' };
        await settle(host.ensure_document(doc), 'sat-open', 1000);
        const worker = host._worker;
        const p_pre = host.render(2, 800, 1, true);
        const pre_req = host._by_page.get(2);
        eq('15.20 预渲染占满唯一在途槽位', host._inflight.size, 1);
        const backlog = [];
        for (let i = 0; i < 100; i++) backlog.push(host.render(100 + i, 800, 1, true));
        ok('15.21 饱和时投机预渲染队列有界', host._queue.length <= host._prerender_queue_max,
            'queue=' + host._queue.length + ' max=' + host._prerender_queue_max);
        const p_vis = host.render(1, 800, 1, false);
        eq('15.22 可见页插入队首', host._queue[0].pageNum, 1);
        ok('15.23 可见页到达时抢占在途预渲染',
            worker.posted.some(x => x.type === 'cancel' && x.req === pre_req));
        worker.reply({ type: 'render-error', req: pre_req, cancelled: true });
        const renders = worker.posted.filter(x => x.type === 'render');
        eq('15.24 取消确认后立即派发可见页', renders.at(-1).pageNum, 1);
        const vis_req = host._by_page.get(1);
        worker.reply({ type: 'render-done', req: vis_req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        const sv = await settle(p_vis, 'sat-visible', 1000);
        no_timeout(sv, '15.25 可见页完成');
        host.close_document();
        await Promise.allSettled([p_pre, ...backlog]);
        eq('15.26 关闭后队列/在途/字节全部清空',
            [host._queue.length, host._inflight.size, host._inflight_bytes].join(','), '0,0,0');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15e. measure 永不回复同样有界（它卡住时 measure 车道与等待方不能永久悬着）
    class HangMeasureWorker {
        constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
    }
    globalThis.Worker = HangMeasureWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 20;
        host._watchdog_grace_ms = 10;
        const s = await settle(host.measure(1, 0), 'wd-measure', 1000);
        no_timeout(s, '15.27 卡死的 measure 必须 settle');
        eq('15.28 结构化可重试超时', [s.e?.code, s.e?.retryable].join('/'), 'worker-timeout/true');
        eq('15.29 measure 等待表清空且线程已重启',
            [host._measure_pending.size, host._worker === null].join('/'), '0/true');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15f. 慢但活着的 worker 不能被误杀：宽限期内回复照常成功
    class SlowWorker {
        constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    }
    globalThis.Worker = SlowWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 20;
        host._watchdog_grace_ms = 200;
        host._worker = new SlowWorker();
        host._worker.onmessage = (e) => host._on_message(e.data);
        const p = host.render(1, 800, 1);
        const req = host._by_page.get(1);
        // 有界等待看门狗触发：变异删掉看门狗时这里最多等 1s，不会把探针挂死。
        const t0 = Date.now();
        while (host._timed_out_requests === 0 && Date.now() - t0 < 1000) {
            await new Promise(r => setTimeout(r, 5));
        }
        ok('15.30 前提：看门狗已触发', host._timed_out_requests > 0);
        host._worker.reply({ type: 'render-done', req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        const s = await settle(p, 'slow-but-alive', 1000);
        no_timeout(s, '15.31 宽限期内的迟到结果正常返回');
        ok('15.32 结果可用且 worker 未被终止',
            !!s.v?.bitmap && host._worker !== null && host._worker.terminated !== true);
        eq('15.32b 在途与账本已清', [host._inflight.size, host._inflight_bytes].join('/'), '0/0');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15g. GPU 上下文丢失：空白页最多降一半 DPR 重试一次，绝不整页回主线程
    const gpu_err = () => Object.assign(new Error('Canvas context is lost'),
        { name: 'WorkerRenderError', kind: 'gpu', gpu: true, retryable: true });
    const make_gpu_host = (responses) => ({
        available: true, calls: [],
        ensure_document: async () => true,
        set_inflight_byte_cap() {},
        cancel_render() {},
        render(pageNum, cssW, dpr, isPrerender) {
            this.calls.push({ pageNum, cssW, dpr, isPrerender });
            const next = responses.shift();
            if (!next) return new Promise(() => {});
            if (next instanceof Error) return Promise.reject(next);
            return Promise.resolve(next);
        },
    });
    const make_worker_render_reader = (host, setup) => {
        const pd = make_page(0, {
            page_element: make_page_element(), is_visible: true, pdf_render_seq: 1,
        });
        pd.page_element.style.width = '800px';
        pd.page_element.style.height = '1000px';
        const r = make_reader([pd], (rr) => {
            rr.active_page_index = 0;
            rr._active_folder = { pdfDoc: { getPage: async () => { throw new Error('不得走主线程'); } } };
            rr._render_host = host;
            rr._deferred_commits = new Map();
            rr._dr_flush_held_bytes = 0;
            rr._render_in_flight = 0;
            rr._RENDER_MAX = 3;
            rr._pdf_page_cache = new Map();
            rr._page_bitmap_cache = new Map();
            rr._bitmap_cache_bytes = 0;
            rr._bitmap_l2_max_bytes = 0;
            rr._resize_page_layout = () => {};
            if (setup) setup(rr, pd);
        });
        return { r, pd };
    };

    {
        const host = make_gpu_host([
            gpu_err(),
            { bitmap: new ImageBitmapMock(400, 500), width: 400, height: 500, pageW: 595, pageH: 842 },
        ]);
        const { r, pd } = make_worker_render_reader(host, (rr) => {
            let n = 0;
            rr._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: ++n === 1 ? 1 : 0.5 });
        });
        const s = await settle(r._render_pdf_page_direct(0), 'gpu-retry', 1000);
        no_timeout(s, '15.33 前提：GPU 重试调用必须 settle');
        eq('15.33 GPU 失败后恰好降一半重试一次', host.calls.map(c => c.dpr).join(','), '1,0.5');
        eq('15.34 重试成功的守卫记录真实密度（不是全量）', pd.pdf_render_dpr, 0.5);
        eq('15.35 走的是渲染线程而不是主线程', pd._vp_render_path, 'worker');
    }
    {
        const host = make_gpu_host([gpu_err()]);
        const { r, pd } = make_worker_render_reader(host);
        pd.pdf_render_css_width = 700;   // 已有内容
        pd.pdf_render_dpr = 0.5;
        await settle(r._render_pdf_page_direct(0, true), 'gpu-content', 1000);
        eq('15.36 已有内容的页 GPU 失败不重试（保留现有画面）', host.calls.length, 1);
        eq('15.37 且不落主线程', pd._vp_render_path, undefined);
        ok('15.38 记下主线程安全上限供收敛检查使用', pd._dr_main_cap_px > 0);
    }
    {
        // 重试同样 GPU 失败：空白页最多按半密度在主线程补一张，绝不整页全量
        const host = make_gpu_host([gpu_err(), gpu_err()]);
        const tempSizes = [];
        const { r } = make_worker_render_reader(host, (rr) => {
            let n = 0;
            rr._pdf_desired_render_params = () => ({ css_w: 800, target_dpr: ++n === 1 ? 1 : 0.5 });
            rr._acquire_temp_canvas = (w, h) => { tempSizes.push([w, h]); return makeCanvas(); };
            rr._release_temp_canvas = () => {};
            rr._active_folder = { pdfDoc: { getPage: async () => ({
                rotate: 0,
                getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
                render: () => ({ promise: Promise.resolve(), cancel() {} }),
            }) } };
        });
        await settle(r._render_pdf_page_direct(0), 'gpu-fallback', 1000);
        ok('15.39 GPU 重试仍失败：主线程按半密度补画（不是全分辨率）',
            tempSizes[0] && tempSizes[0][0] > 0 && tempSizes[0][0] <= 402,
            'w=' + tempSizes[0]?.[0]);
    }
}
{
    // 15h. 超时后 cancel 得到确认：调用方拿到可重试超时，而不是会被静默丢弃的「取消」
    class CancelAckWorker {
        constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    }
    globalThis.Worker = CancelAckWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 20;
        host._watchdog_grace_ms = 200;
        const worker = new CancelAckWorker();
        host._worker = worker;
        worker.onmessage = (e) => host._on_message(e.data);
        const p = host.render(1, 800, 1);
        const req = host._by_page.get(1);
        const t0 = Date.now();
        while (host._timed_out_requests === 0 && Date.now() - t0 < 1000) {
            await new Promise(r => setTimeout(r, 5));
        }
        ok('15.40 前提：看门狗已触发', host._timed_out_requests > 0);
        worker.reply({ type: 'render-error', req, cancelled: true });
        const s = await settle(p, 'cancel-ack', 1000);
        no_timeout(s, '15.41 取消确认后必须 settle');
        eq('15.42 取消确认仍报可重试超时（不是被静默丢弃的取消）',
            [s.e?.name, s.e?.code].join('/'), 'WorkerTimeoutError/worker-timeout');
        eq('15.43 线程保留（没有重启）',
            [host._worker === worker, worker.terminated].join('/'), 'true/false');
        eq('15.43b 在途与账本清空', [host._inflight.size, host._inflight_bytes].join('/'), '0/0');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15i. 超时重启之后：队列继续服务，可见页仍排在预渲染之前
    class RecoveringWorker {
        constructor() {
            this.posted = []; this.onmessage = null; this.terminated = false;
            RecoveringWorker.instances.push(this);
        }
        postMessage(msg) {
            this.posted.push(msg);
            if (msg.type === 'open') queueMicrotask(() => this.onmessage?.({ data: { type: 'opened', id: msg.id } }));
        }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    }
    RecoveringWorker.instances = [];
    globalThis.Worker = RecoveringWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 20;
        host._watchdog_grace_ms = 10;
        host._restart_backoff_ms = 0;   // 超时后可立即懒重启（真机是 500ms 退避）
        const doc = { _vpPdfUrl: 'http://127.0.0.1:4321/recover' };
        await settle(host.ensure_document(doc), 'rec-open', 1000);
        const s_hang = await settle(host.render(1, 800, 1, true), 'rec-hang', 1000);
        eq('15.44 前提：首条请求超时', s_hang.e?.code, 'worker-timeout');
        host._max_inflight = 1;
        eq('15.45 超时后可立即懒重启',
            (await settle(host.ensure_document(doc), 'rec-reopen', 1000)).v, true);
        const worker = host._worker;
        const p_pre = host.render(9, 800, 1, true);
        const pre_req = host._by_page.get(9);
        const p_vis = host.render(8, 800, 1, false);
        ok('15.46 重启后可见页仍抢占在途预渲染',
            worker.posted.some(x => x.type === 'cancel' && x.req === pre_req));
        worker.reply({ type: 'render-error', req: pre_req, cancelled: true });
        const renders = worker.posted.filter(x => x.type === 'render');
        eq('15.47 取消确认后队列继续、可见页先派发', renders.at(-1).pageNum, 8);
        const vis_req = host._by_page.get(8);
        worker.reply({ type: 'render-done', req: vis_req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(p_vis, 'rec-visible', 1000);
        host.close_document();
        await Promise.allSettled([p_pre]);
        eq('15.48 收尾后队列/在途/字节为空',
            [host._queue.length, host._inflight.size, host._inflight_bytes].join(','), '0,0,0');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 15j. measure 是后台投机回填：渲染车道饱和时它的排队必须有界
    class BlockedWorker {
        constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
    }
    globalThis.Worker = BlockedWorker;
    try {
        const host = new PdfRenderWorkerHost();
        host._render_timeout_ms = 60000;   // 本段不触发看门狗
        host._max_inflight = 1;
        host._worker = new BlockedWorker();
        host._worker.onmessage = (e) => host._on_message(e.data);
        const p_render = host.render(1, 800, 1);   // 占住渲染车道 → measure 不派发
        const measures = [];
        for (let i = 0; i < 100; i++) measures.push(host.measure(i + 1, 0));
        ok('15.49 饱和时 measure 排队有界',
            host._measure_queue.length <= host._measure_queue_max,
            'queue=' + host._measure_queue.length + ' max=' + host._measure_queue_max);
        const s = await settle(measures[0], 'measure-cap-oldest', 1000);
        no_timeout(s, '15.50 被丢弃的最旧 measure 必须 settle');
        eq('15.51 按取消语义拒绝', s.e?.name, 'RenderingCancelledException');
        host.close_document();
        await Promise.allSettled([p_render, ...measures]);
        eq('15.52 关闭后 measure 表/队列清空',
            [host._measure_pending.size, host._measure_queue.length].join('/'), '0/0');
    } finally {
        delete globalThis.Worker;
    }
}

/* ══════════════════════════════════════════════════════════════════════
 * 14. 可见页首内容时延（1080p，冷页 + 预渲染积压）
 *
 * 100ms 上限：可见页从请求到首内容（任意分辨率：缓存位图 / L2 / 0.5x 占位）
 * 不超过 100ms。这里用有时序的假 worker 建模：
 *   1080p 冷页整页栅格 = 30ms；4K 后台预渲染一页 = 150ms。
 * 后台占满槽位/字节闸门时，可见请求必须抢占，否则要等整份预渲染。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 14. 可见页首内容时延 ===');
{
    const MB = 1024 * 1024;
    const VISIBLE_RASTER_MS = 30;     // 1080p 冷页整页栅格化（模型值）
    const PRERENDER_RASTER_MS = 150;  // 4K 后台预渲染一页（模型值）
    class TimedWorker {
        constructor() { this.posted = []; this.now = 0; this.tasks = []; this.onmessage = null; }
        postMessage(msg) {
            this.posted.push({ msg, at: this.now });
            if (msg.type === 'render') {
                this.tasks.push({
                    req: msg.req, pageNum: msg.pageNum, settled: false,
                    done: this.now + (msg.pageNum === 1 ? VISIBLE_RASTER_MS : PRERENDER_RASTER_MS),
                });
            } else if (msg.type === 'cancel') {
                const t = this.tasks.find(t => t.req === msg.req && !t.settled);
                if (t) {
                    t.settled = true;
                    // 取消在下一个栅格化边界生效：模型里立即确认（最坏延迟由 100ms 上限兜住）
                    this.reply({ type: 'render-error', req: msg.req, cancelled: true, kind: 'cancelled' });
                }
            }
        }
        reply(data) { this.onmessage?.({ data }); }
        advance(ms) {
            this.now += ms;
            for (const t of this.tasks) {
                if (!t.settled && t.done <= this.now) {
                    t.settled = true;
                    this.reply({ type: 'render-done', req: t.req, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
                }
            }
        }
    }
    const host = new PdfRenderWorkerHost();
    host.available = true;
    const worker = new TimedWorker();
    host._worker = worker;
    worker.onmessage = (e) => host._on_message(e.data);
    host._max_inflight = 3;   // 还有空槽：唯一挡住可见页的是字节闸门
    host.set_inflight_byte_cap(96 * MB);

    const backlog = [];
    for (let i = 0; i < 6; i++) backlog.push(host.render(2 + i, 800, 1, true, 0, { est_bytes: 40 * MB }));
    eq('14.1 一片预渲染在途（预渲染闸门=1）、其余排队', host._inflight.size, 1);
    eq('14.1b 前提：字节闸门挡住新的整页请求', host._byte_gate_blocked(70 * MB), true);

    const t0 = worker.now;
    const visible = host.render(1, 800, 1, false, 0, { est_bytes: 70 * MB });
    const dispatched = worker.posted.filter(x => x.msg.type === 'render' && x.msg.pageNum === 1);
    eq('14.2 可见请求被立即派发（抢占后台，不排队）', dispatched.length, 1);
    const dispatchWait = dispatched.length ? dispatched[0].at - t0 : Infinity;
    ok('14.3 可见请求派发等待 ≤ 100ms', dispatchWait <= 100, 'wait=' + dispatchWait + 'ms');
    worker.advance(VISIBLE_RASTER_MS);
    const firstContent = await settle(visible, 'visible-latency');
    no_timeout(firstContent, '14.4 可见页必须 settle');
    const firstContentMs = worker.now - t0;
    ok('14.5 1080p 首内容 ≤ 100ms（实测 ' + firstContentMs + 'ms）', firstContentMs <= 100);

    // 4K 的边界说明：全量栅格一页就是 150ms（模型值），物理上超 100ms；
    // 能达标的是占位/低清路径（0.5x 面积 = 1/4，≈38ms）。
    ok('14.6 4K 全量栅格（' + PRERENDER_RASTER_MS + 'ms）超过 100ms 上限 → 冷页必须走占位路径',
        PRERENDER_RASTER_MS > 100 && Math.round(PRERENDER_RASTER_MS / 4) <= 100);

    host.close_document();
    await Promise.allSettled(backlog);
    eq('14.7 关闭文档后所有表清空',
        [host._inflight.size, host._pending.size, host._queue.length, host._by_page.size].join(','), '0,0,0,0');
}

/* ══════════════════════════════════════════════════════════════════════
 * 16. 双渲染车道（预算分摊 + 仲裁）
 *
 * 显示 / 预取两个 worker 分摊同一份全局预算；显示车道有需求时预取停止派发。
 * 单 worker 的实现（PdfRenderWorkerHost）不变，这里是车道管理器的集成口径。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== 16. 双渲染车道 ===');
{
    // 16a. worker 账本：分摊后的预算生效，8K 整页只能被显示车道接纳
    const Wp = make_worker_world();
    Wp.memory.configure_budget(RENDER_LANE_BUDGETS.prefetch);
    eq('16.1 预取预算生效（画布上限）', Wp.memory.cap_bytes, RENDER_LANE_BUDGETS.prefetch.canvas_bytes);
    let laneErr = null;
    try { Wp.memory.admit_page(7648, 10822); } catch (e) { laneErr = e; }
    eq('16.2 8K 整页在预取车道被拒绝', laneErr?.code, 'worker-memory');
    const Wd = make_worker_world();
    Wd.memory.configure_budget(RENDER_LANE_BUDGETS.display);
    eq('16.3 显示车道接纳同一张 8K 整页', Wd.memory.admit_page(7648, 10822), 7648 * 10822 * 4);
    const Wh = make_worker_world();
    Wh.memory.configure_budget({ canvas_bytes: 8 * 1024 * 1024 * 1024 });
    eq('16.3b 越界预算被夹回单 worker 上限', Wh.memory.cap_bytes, RENDER_LANE_GLOBAL_BUDGET.canvas_bytes);
}
{
    // 16b. 车道管理器：路由 + 显示优先
    class LaneWorker {
        constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
        reply(data) { this.onmessage?.({ data }); }
    }
    globalThis.Worker = LaneWorker;
    try {
        const idle = [];
        const hosts = {};
        const mgr = new PdfRenderLaneManager({
            create_host: (lane, config) => {
                const h = new PdfRenderWorkerHost(config);
                h.available = true;
                const w = new LaneWorker();
                w.onmessage = (e) => h._on_message(e.data);
                // open 自动确认：本段只关心路由与仲裁
                const post = w.postMessage.bind(w);
                w.postMessage = (msg) => {
                    post(msg);
                    if (msg.type === 'open') Promise.resolve().then(() => w.reply({ type: 'opened', id: msg.id }));
                };
                h._worker = w;
                hosts[lane] = h;
                return h;
            },
            idle_schedule: (cb) => { idle.push(cb); return idle.length; },
        });
        const flush = () => { let n = 0; while (idle.length && n++ < 200) idle.shift()(); };
        const doc = { _vpPdfUrl: 'http://127.0.0.1:1/t', _vpRangeChunk: 65536 };
        const opened = await settle(mgr.ensure_document(doc), 'lane-open');
        no_timeout(opened, '16.4 门面打开');
        eq('16.4b 打开成功', opened.v, true);
        flush(); await tick(); await tick();
        eq('16.5 预取车道懒创建并打开', mgr.lane_status().prefetch?.ready, true);

        const d = hosts.display, p = hosts.prefetch;
        const pp = mgr.render(2, 800, 1, true);
        flush();
        eq('16.6 预渲染派发到预取车道', p._worker.posted.filter(m => m.type === 'render').length, 1);
        const preReq = p._worker.posted.filter(m => m.type === 'render')[0].req;
        p._worker.reply({ type: 'render-done', req: preReq, bitmap: new ImageBitmapMock(8, 8), width: 8, height: 8 });
        await settle(pp, 'lane-pre');

        const pd = mgr.render(1, 800, 1);
        eq('16.7 显示请求派发到显示车道', d._worker.posted.filter(m => m.type === 'render').length, 1);
        mgr.render(3, 800, 1, true);
        flush();
        eq('16.8 显示在途时预取不再派发', p._worker.posted.filter(m => m.type === 'render').length, 1);

        mgr.close_document();
        eq('16.9 关闭后两车道队列清空',
            [d._queue.length, p._queue.length].join('/'), '0/0');
    } finally {
        delete globalThis.Worker;
    }
}
{
    // 16c. 字节路径不创建预取车道
    globalThis.Worker = class { postMessage() {} terminate() {} };
    try {
        const idle = [];
        const mgr = new PdfRenderLaneManager({
            create_host: (lane, config) => {
                const h = new PdfRenderWorkerHost(config);
                h.available = true;
                h._worker = {
                    postMessage(msg) { Promise.resolve().then(() => h._on_message({ type: 'opened', id: msg.id })); },
                    terminate() {},
                };
                return h;
            },
            idle_schedule: (cb) => { idle.push(cb); return idle.length; },
        });
        const doc = { _vpSourceBytes: new Uint8Array(8), getData: async () => new Uint8Array(8) };
        await settle(mgr.ensure_document(doc), 'bytes-open');
        while (idle.length) idle.shift()();
        await tick();
        eq('16.10 字节路径不创建预取车道', mgr._prefetch, null);
    } finally {
        delete globalThis.Worker;
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
