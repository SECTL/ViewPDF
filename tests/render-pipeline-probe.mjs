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
    ok('3.11 可见页不被预算驱逐（缓存副本删了也不释放正显示的内容）',
        rv._page_bitmap_cache.has(3) && !vb.closed);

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
    r._bitmap_l2_max_bytes = 0;
    ENV.offscreenCreated = 0; ENV.encodes.length = 0;
    r._bitmap_l2_capture(3, { bitmap: new ImageBitmapMock(8, 8), css_w: 100, dpr: 1, placeholder: false, seen: true });
    eq('4.1 预算 0：不建编码画布', ENV.offscreenCreated, 0);
    eq('4.2 预算 0：零编码', ENV.encodes.length, 0);
}
{
    // 4b. 编码令牌：同页第二次编码取代第一次，迟到的旧结果必须丢弃
    const r = make_reader(pagesN(200));
    const entry = (i, dpr) => ({ bitmap: new ImageBitmapMock(8, 8), css_w: 100, dpr, placeholder: false, seen: true });
    ENV.deferEncode = true;
    ENV.encodeQueue.length = 0;
    r._bitmap_l2_capture(9, entry(9, 1));
    r._bitmap_l2_capture(9, entry(9, 2));
    eq('4.3 同页两次编码各自在途', ENV.encodeQueue.length, 2);
    const [first, second] = ENV.encodeQueue.splice(0);
    second.resolve(second.blob);
    await settle(tick(), 'encode-2');
    ok('4.4 最新编码先落地', !!r._bitmap_l2_lookup(9, 100, 2));
    first.resolve(first.blob);
    await settle(tick(), 'encode-1');
    eq('4.5 迟到的旧编码不覆盖新条目', r._bitmap_l2_lookup(9, 100, 2)?.dpr, 2);
    eq('4.6 旧编码不另立条目', r._bitmap_l2_lookup(9, 100, 1), null);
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
    // 6c. 字节上限至少保留一条（4K 单张就可能超过上限）
    const r = make_reader(pagesN(20));
    r._dr_is_zooming = true;
    r._bitmap_cache_max_bytes = 0;   // max_bytes 取下限 16MB
    const huge = new ImageBitmapMock(3000, 3000);   // 36MB
    r._dr_defer_commit(mkJob(0, r.page_manager.pages_list[0], huge, 1));
    eq('6.7 单条超上限仍保留（否则两次渲染只换来一次可见结果）', r._deferred_commits.size, 1);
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

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
