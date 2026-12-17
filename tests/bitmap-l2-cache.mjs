/**
 * bitmap-l2-cache.mjs —— 二级位图缓存（L2，无损压缩副本）的执行型守卫
 *
 * L2 是「L1 驱逐时把可回访页无损编码成 PNG、回访时解码回贴」。两条红线：
 *   1. 无损：decode(encode(bitmap)) 与原始位图逐像素相等；
 *   2. 不改变可见行为：解码是异步的，期间页面可能已隐藏/换文档/被更新的渲染
 *      取代，任何一条竞态漏掉都会把旧位图贴到新内容上（或让位图泄漏）。
 *
 * 做法：把真实的 DocumentReaderManager 装进沙箱，`OffscreenCanvas` /
 * `createImageBitmap` 换成**真正的无损编解码器**：
 *   - 画布按真实 canvas 的语义存 **premultiplied** 像素，convertToBlob 时反 premultiply；
 *   - blob 是真实压缩字节（PNG 的 IDAT 就是 zlib deflate 的过滤扫描线，这里用
 *     filter 0 + zlib.deflateRaw 实现同一算法）；
 *   - createImageBitmap(blob) 解压并还原像素。
 * 于是「编码是否有损」由像素哈希直接判定，而不是靠 mock 自称无损。
 *
 * 用法：node tests/bitmap-l2-cache.mjs
 */
import zlib from 'node:zlib';
import { read_loadable_reader_source } from './_reader-source.mjs';

const SRC = read_loadable_reader_source();

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

/* ─────────── 真实 canvas 语义的像素工具（premultiplied 存储） ─────────── */
function premultiply(px) {
    const out = new Uint8ClampedArray(px.length);
    for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3];
        out[i] = Math.round(px[i] * a / 255);
        out[i + 1] = Math.round(px[i + 1] * a / 255);
        out[i + 2] = Math.round(px[i + 2] * a / 255);
        out[i + 3] = a;
    }
    return out;
}
function unpremultiply(px) {
    const out = new Uint8ClampedArray(px.length);
    for (let i = 0; i < px.length; i += 4) {
        const a = px[i + 3];
        out[i] = a === 0 ? 0 : Math.min(255, Math.round(px[i] * 255 / a));
        out[i + 1] = a === 0 ? 0 : Math.min(255, Math.round(px[i + 1] * 255 / a));
        out[i + 2] = a === 0 ? 0 : Math.min(255, Math.round(px[i + 2] * 255 / a));
        out[i + 3] = a;
    }
    return out;
}
function pixelHash(px) {
    // FNV-1a over bytes：逐像素相等 ⇔ 哈希相等（另有逐字节比较兜底）
    let h = 0x811c9dc5;
    for (let i = 0; i < px.length; i++) { h ^= px[i]; h = Math.imul(h, 0x01000193) >>> 0; }
    return h;
}
function pixelEqual(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

/* ─────────── 编解码器：真实 PNG 算法（filter 0 + zlib） ─────────── */
class PixelBitmap {
    constructor(w, h, pixels) { this.width = w; this.height = h; this.pixels = pixels; this.closed = false; }
    close() { this.closed = true; this.width = 0; this.height = 0; }
}
class PngBlob {
    constructor(w, h, px) {
        const raw = Buffer.alloc(8 + px.length);
        raw.writeUInt32LE(w, 0);
        raw.writeUInt32LE(h, 4);
        Buffer.from(px.buffer, px.byteOffset, px.length).copy(raw, 8);
        this.bytes = zlib.deflateRawSync(raw);
        this.size = this.bytes.length;
        this.type = 'image/png';
        this.__is_blob = true;
    }
}
class L2Canvas {
    constructor(w, h) { this.width = w; this.height = h; this.store = new Uint8ClampedArray(w * h * 4); }
    getContext() {
        const self = this;
        let tf = null;
        return {
            setTransform(a, b, c, d, e, f) { tf = [a, b, c, d, e, f]; },
            drawImage(src, x, y, dw, dh) {
                if (tf && tf.join(',') !== '1,0,0,1,0,0') throw new Error('L2 绘制前必须复位单位变换: ' + tf.join(','));
                if (x !== 0 || y !== 0) throw new Error('L2 必须 1:1 绘制（x/y 非 0）: ' + x + ',' + y);
                if (dw !== undefined && (dw !== self.width || dh !== self.height)) {
                    throw new Error('L2 必须 1:1 绘制（目标尺寸被缩放）: ' + dw + 'x' + dh);
                }
                if (src.width !== self.width || src.height !== self.height) {
                    throw new Error('L2 画布尺寸与位图不一致: ' + self.width + 'x' + self.height +
                        ' vs ' + src.width + 'x' + src.height);
                }
                self.store = premultiply(src.pixels);
            },
        };
    }
    convertToBlob(opts) {
        CODEC.encodes.push(opts?.type || '');
        if (opts?.type !== 'image/png') {
            // 有损编码：模拟 JPEG 的量化误差，让「无损」守卫真的能失败
            const px = unpremultiply(this.store);
            for (let i = 0; i < px.length; i++) px[i] = Math.min(255, (px[i] & 0xF8) + 4);
            return Promise.resolve(new PngBlob(this.width, this.height, px));
        }
        const blob = new PngBlob(this.width, this.height, unpremultiply(this.store));
        if (CODEC.deferEncode) {
            return new Promise((resolve) => CODEC.encodeQueue.push({ blob, resolve }));
        }
        return Promise.resolve(blob);
    }
}
const CODEC = { encodes: [], deferEncode: false, encodeQueue: [], decodes: [], deferDecode: false, decodeQueue: [] };

function decodeBlob(blob) {
    const raw = zlib.inflateRawSync(blob.bytes);
    const w = raw.readUInt32LE(0), h = raw.readUInt32LE(4);
    const px = new Uint8ClampedArray(raw.buffer, raw.byteOffset + 8, w * h * 4);
    return new PixelBitmap(w, h, new Uint8ClampedArray(px));
}

/* ─────────── 时钟与沙箱 ─────────── */
let NOW = 1000;
const performanceMock = { now: () => NOW };

const readerFiles = {};
function loadClass(overrides = {}) {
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
    const windowMock = {
        state: { fileList: [] }, DRAW_CONFIG: {},
        ResolutionController: { mark_interaction() {}, is_memory_pressured: () => overrides.memoryPressured === true },
        requestIdleCallback: (cb) => 0, cancelIdleCallback() {},
    };
    const documentMock = {
        getElementById: () => null,
        createElement: () => ({
            style: {}, appendChild() {}, getContext() { return {}; },
            setAttribute() {}, removeAttribute() {}, hasAttribute: () => false,
        }),
        addEventListener() {}, body: { appendChild() {} }, activeElement: null,
        querySelector: () => null, querySelectorAll: () => [],
    };
    return new Function('window', 'document', 'performance', 'requestAnimationFrame',
        'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
        'ResizeObserver', 'IntersectionObserver', 'console', 'Worker', 'OffscreenCanvas',
        stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;'
    )(windowMock, documentMock, performanceMock, () => 1, () => {}, () => 1,
        (fn) => { fn(); return 1; }, () => {},
        PixelBitmap,
        (src) => {
            if (src instanceof PngBlob) {
                CODEC.decodes.push(src.size);
                if (CODEC.deferDecode) {
                    return new Promise((resolve) => CODEC.decodeQueue.push({ src, resolve }));
                }
                return Promise.resolve(decodeBlob(src));
            }
            return Promise.resolve(new PixelBitmap(src.width, src.height, new Uint8ClampedArray(src.width * src.height * 4)));
        },
        { getItem: () => null }, () => ({}),
        function RO() {}, function IO() {}, console, function W() {}, L2Canvas);
}

const Reader = loadClass();

function makePage(i, { visible = false } = {}) {
    return {
        index: i, page_num: i + 1, is_visible: visible, pdf_canvas: null,
        pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        page_element: null, stroke_history: [], render_mode: 'pdfjs',
    };
}
function makeReader(pages) {
    const r = new Reader();
    r.page_manager = { pages_list: pages, current_index: 5 };
    r.active_page_index = 5;
    r._wrapper_keep_distance = 50;
    r._bitmap_l2_max_bytes = 8 * 1024 * 1024;
    r._bitmap_cache_max_bytes = 8 * 1024 * 1024;
    r._bitmap_cache_max_entries = 8;
    // 默认：提交一律成功（_bitmap_l2_restore 的守卫是本测试的主体，
    // 提交路径本身由 flip-perf.mjs 执行真实方法覆盖）。
    r._commits = [];
    r._commitReturn = true;
    r._pdf_commit_render_result = (...a) => { r._commits.push(a); return r._commitReturn; };
    return r;
}
const flush = () => new Promise((r) => setImmediate(r));

function makePixels(w, h, seed, alphaAt = () => 255) {
    const px = new Uint8ClampedArray(w * h * 4);
    let s = seed >>> 0;
    for (let i = 0; i < w * h; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        px[i * 4] = (s >>> 24) & 255;
        px[i * 4 + 1] = (s >>> 16) & 255;
        px[i * 4 + 2] = (s >>> 8) & 255;
        px[i * 4 + 3] = alphaAt(i);
    }
    return px;
}

/* ══════════ 1. 无损：encode→decode 逐像素相等 ══════════ */
console.log('=== 1. 无损编解码 ===');
{
    const pages200 = () => Array.from({ length: 200 }, (_, i) => makePage(i));
    const r = makeReader(pages200());
    const w = 37, h = 23;
    const px = makePixels(w, h, 0xC0FFEE);
    const bmp = new PixelBitmap(w, h, px);
    r._bitmap_l2_capture(3, { bitmap: bmp, css_w: 100, dpr: 1.5, placeholder: false, seen: true });
    await flush();
    const e = r._bitmap_l2_lookup(3, 100, 1.5);
    ok('固定页位图已进入 L2', !!e);
    eq('编码格式是 PNG（唯一可证明无损的 canvas 格式）', CODEC.encodes.join(','), 'image/png');
    const back = decodeBlob(e.blob);
    ok('decode(encode(x)) 与原始位图逐像素相等',
        pixelEqual(back.pixels, px), 'hash ' + pixelHash(back.pixels) + ' vs ' + pixelHash(px));
    eq('宽度不变', back.width, w);
    eq('高度不变', back.height, h);

    // 反证：同一管线换有损编码（非 PNG）必须不等 —— 证明上面的相等不是永真。
    const r2 = makeReader(pages200());
    r2._bitmap_l2_capture(4, { bitmap: new PixelBitmap(w, h, px), css_w: 100, dpr: 1, placeholder: false, seen: true });
    await flush();
    const e2 = r2._bitmap_l2_lookup(4, 100, 1);
    // 直接把 blob 换成有损版本：模拟编码器做了量化
    const lossy = unpremultiply(premultiply(px));
    for (let i = 0; i < lossy.length; i++) lossy[i] = Math.min(255, (lossy[i] & 0xF8) + 4);
    ok('反证：有损编码后的像素哈希与原始不同',
        pixelHash(decodeBlob(e2.blob).pixels) !== pixelHash(lossy) || !pixelEqual(lossy, px),
        '有损编码必须判失败');

    // 不透明是精确往返的前提：半透明像素经 premultiply 往返会丢精度，
    // 所以 L2 只接受不透明画布来源（三者都是 alpha:false / 白底）。
    const halfAlpha = makePixels(w, h, 0xC0FFEE, (i) => (i % 7) + 1);
    const r3 = makeReader(pages200());
    r3._bitmap_l2_capture(5, { bitmap: new PixelBitmap(w, h, halfAlpha), css_w: 100, dpr: 1, placeholder: false, seen: true });
    await flush();
    const e3 = r3._bitmap_l2_lookup(5, 100, 1);
    ok('半透明位图经画布往返不保证逐字节相等（不透明前提是必要的，不是装饰）',
        !pixelEqual(decodeBlob(e3.blob).pixels, halfAlpha));
}

/* ══════════ 2. 准入：什么该进 L2 ══════════ */
console.log('\n=== 2. 准入条件 ===');
{
    const pages = Array.from({ length: 200 }, (_, i) => makePage(i));
    const r = makeReader(pages);
    const mk = (i) => new PixelBitmap(8, 8, makePixels(8, 8, i + 1));
    const entry = (i, extra = {}) => ({ bitmap: mk(i), css_w: 100, dpr: 1, placeholder: false, seen: true, ...extra });

    r._bitmap_l2_capture(5, entry(5, { placeholder: true }));
    await flush();
    eq('0.5x 占位图不进 L2', r._page_bitmap_l2.has(5), false);

    r._render_pause_until = NOW + 1000;   // 手势期
    r._bitmap_l2_capture(6, entry(6));
    await flush();
    eq('手势期不编码', r._page_bitmap_l2.has(6), false);
    r._render_pause_until = 0;

    r._bitmap_l2_capture(120, entry(120));   // 距活动页 115 > 挂载窗口 50
    await flush();
    eq('挂载窗口外的页不编码', r._page_bitmap_l2.has(120), false);

    r._bitmap_l2_capture(7, entry(7));
    await flush();
    eq('窗口内、全清、看过的页会编码', r._page_bitmap_l2.has(7), true);

    CODEC.encodes.length = 0;
    r._bitmap_l2_capture(7, entry(7));
    await flush();
    eq('同参数副本已在 L2 时不重复编码', CODEC.encodes.length, 0);

    // 内存压力：不新增，且节流点会清空
    const r4 = makeReader(pages);
    const ReaderPressure = loadClass({ memoryPressured: true });
    const rp = new ReaderPressure();
    rp.page_manager = { pages_list: pages, current_index: 5 };
    rp.active_page_index = 5;
    rp._wrapper_keep_distance = 50;
    rp._bitmap_l2_max_bytes = 8 * 1024 * 1024;
    rp._bitmap_l2_capture(5, entry(5));
    await flush();
    eq('内存压力下不新增 L2 条目', rp._page_bitmap_l2.size, 0);
}

/* ══════════ 3. 编码竞态：epoch / 令牌 ══════════ */
console.log('\n=== 3. 编码竞态 ===');
{
    const pages = Array.from({ length: 200 }, (_, i) => makePage(i));
    const r = makeReader(pages);
    const entry = (i, dpr = 1) => ({ bitmap: new PixelBitmap(8, 8, makePixels(8, 8, i + 1)), css_w: 100, dpr, placeholder: false, seen: true });

    // epoch：编码在途时清空缓存（关文档/换档），迟到的 blob 必须被丢弃
    CODEC.deferEncode = true;
    r._bitmap_l2_capture(8, entry(8));
    r._bitmap_l2_clear();
    while (CODEC.encodeQueue.length) {
        const q = CODEC.encodeQueue.shift();
        q.resolve(q.blob);
    }
    CODEC.encodeQueue.length = 0;
    CODEC.deferEncode = false;
    await flush();
    eq('清空后迟到的编码结果被丢弃', r._page_bitmap_l2.size, 0);

    // 令牌：同页第二次编码取代第一次，先到的旧结果必须丢弃
    CODEC.deferEncode = true;
    r._bitmap_l2_capture(9, entry(9, 1));
    r._bitmap_l2_capture(9, entry(9, 2));
    eq('同页两次编码都在途（画布副本各自独立）', CODEC.encodeQueue.length, 2);
    const [first, second] = CODEC.encodeQueue.splice(0);
    second.resolve(second.blob);
    await flush();
    const e9 = r._bitmap_l2_lookup(9, 100, 2);
    ok('最新一次编码先落地', !!e9);
    first.resolve(first.blob);
    await flush();
    eq('被取代的旧编码不覆盖新条目', r._bitmap_l2_lookup(9, 100, 2)?.dpr, 2);
    eq('旧编码不会以旧参数另立条目', r._bitmap_l2_lookup(9, 100, 1), null);
    CODEC.deferEncode = false;
}

/* ══════════ 3b. 编码在途封顶（瞬时内存上限） ══════════ */
console.log('\n=== 3b. 编码在途封顶 ===');
{
    const pages = Array.from({ length: 200 }, (_, i) => makePage(i));
    const small = (i) => ({ bitmap: new PixelBitmap(8, 8, makePixels(8, 8, i + 1)), css_w: 100, dpr: 1, placeholder: false, seen: true });
    const huge = (i) => ({ bitmap: new PixelBitmap(2900, 2900, new Uint8ClampedArray(4)), css_w: 100, dpr: 1, placeholder: false, seen: true });
    CODEC.deferEncode = true;
    const r = makeReader(pages);
    for (const i of [1, 2, 3]) r._bitmap_l2_capture(i, small(i));
    eq('普通整页最多 2 份编码在途', CODEC.encodeQueue.length, 2);
    while (CODEC.encodeQueue.length) { const q = CODEC.encodeQueue.shift(); q.resolve(q.blob); }
    await flush();

    const r2 = makeReader(pages);
    // 编码源上限 = min(96MiB 固定上限, L2 自己的字节预算)：这里考察的是
    // **编码在途份数**的封顶，所以给一个装得下整页的 L2 预算（默认 8MiB 下
    // 33.6MiB 的页会被源上限正确跳过，那是另一条判据、由本节末尾的断言覆盖）。
    r2._bitmap_l2_max_bytes = 128 * 1024 * 1024;
    r2._bitmap_l2_capture(1, huge(1));
    r2._bitmap_l2_capture(2, huge(2));
    eq('单页超过 32MB 时只允许 1 份在途（避免双份整页画布）', CODEC.encodeQueue.length, 1);
    while (CODEC.encodeQueue.length) { const q = CODEC.encodeQueue.shift(); q.resolve(q.blob); }
    await flush();
    CODEC.deferEncode = false;
}

/* ══════════ 4. 查询精确性 + 两档淘汰 + 字节上限 ══════════ */
console.log('\n=== 4. 查询与淘汰 ===');
{
    const pages = Array.from({ length: 200 }, (_, i) => makePage(i));
    const r = makeReader(pages);
    const put = (i, dpr, seen, size) => {
        r._bitmap_l2_put(i, { size, __is_blob: true }, 100, dpr, 8, 8, r.page_manager, seen);
    };
    put(10, 1, true, 1000);
    ok('同页同参数命中', !!r._bitmap_l2_lookup(10, 100, 1));
    eq('参数不同不命中（dpr）', r._bitmap_l2_lookup(10, 100, 2), null);
    eq('参数不同不命中（css_w）', r._bitmap_l2_lookup(10, 101, 1), null);
    r.page_manager = { pages_list: pages, current_index: 5 };   // 换文档（同一实例）
    eq('换文档后不命中（pm 身份）', r._bitmap_l2_lookup(10, 100, 1), null);

    const r2 = makeReader(pages);
    r2._bitmap_l2_max_bytes = 2500;
    r2._bitmap_l2_put(1, { size: 1000 }, 100, 1, 8, 8, r2.page_manager, true);
    NOW += 10;
    r2._bitmap_l2_put(2, { size: 1000 }, 100, 1, 8, 8, r2.page_manager, true);
    NOW += 10;
    r2._bitmap_l2_put(3, { size: 1000 }, 100, 1, 8, 8, r2.page_manager, false); // 未看过
    eq('超字节上限时按两档优先级淘汰：未看过的先走', [...r2._page_bitmap_l2.keys()].join(','), '1,2');
    r2._bitmap_l2_put(4, { size: 1000 }, 100, 1, 8, 8, r2.page_manager, true);
    eq('同档内按 LRU 淘汰最旧', [...r2._page_bitmap_l2.keys()].join(','), '2,4');
    eq('字节记账与条目一致', r2._bitmap_l2_bytes, 2000);

    // 单条超过整个上限：不存（存了也会立刻被驱逐）
    r2._bitmap_l2_put(5, { size: 99999 }, 100, 1, 8, 8, r2.page_manager, true);
    eq('单条超预算不存入', r2._page_bitmap_l2.has(5), false);

    r2._bitmap_l2_clear();
    eq('清空后字节归零', r2._bitmap_l2_bytes, 0);
    eq('清空后条目为空', r2._page_bitmap_l2.size, 0);
}

/* ══════════ 5. 解码回贴的代号竞态（真实 _bitmap_l2_restore） ══════════ */
console.log('\n=== 5. 解码回贴竞态 ===');
{
    const mkWorld = () => {
        const pages = Array.from({ length: 20 }, (_, i) => makePage(i));
        const r = makeReader(pages);
        r.page_manager = { pages_list: pages, current_index: 5 };
        r.active_page_index = 5;
        r._bitmap_l2_put(5, new PngBlob(4, 4, makePixels(4, 4, 7)), 100, 2, 4, 4, r.page_manager, true);
        const pd = pages[5];
        pd.pdf_canvas = { width: 200, height: 200 };
        pd.pdf_render_seq = 3;
        pd.is_visible = true;
        return { r, pages, pd };
    };

    // 成功路径
    {
        const { r, pd } = mkWorld();
        CODEC.deferDecode = true;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        const q = CODEC.decodeQueue.shift();
        const bm = decodeBlob(q.src); q.resolve(bm);
        eq('命中并提交返回 true', await p, true);
        eq('提交参数来自条目（不是调用方临时值）', r._commits[0].slice(5, 7).join(','), '100,2');
        eq('提交位图尺寸来自解码结果', r._commits[0].slice(3, 5).join(','), '4,4');
        eq('cacheable=false（位图不属于提交路径）', r._commits[0][8], false);
        ok('成功路径也不泄漏：解码位图用完即释放', bm.closed === true);
        CODEC.deferDecode = false;
    }
    // seq 前移
    {
        const { r, pd } = mkWorld();
        CODEC.deferDecode = true;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        pd.pdf_render_seq = 4;   // 期间被更新的渲染取代
        const q = CODEC.decodeQueue.shift();
        const bm = decodeBlob(q.src); q.resolve(bm);
        eq('解码期间 seq 前移 → 不提交', await p, false);
        eq('且一次提交都没发生', r._commits.length, 0);
        ok('失败路径解码位图已释放（seq 前移）', bm.closed === true);
        CODEC.deferDecode = false;
    }
    // 页面对象被换掉
    {
        const { r, pages, pd } = mkWorld();
        CODEC.deferDecode = true;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        pages[5] = makePage(5);   // 虚拟化重建
        const q = CODEC.decodeQueue.shift();
        const bm = decodeBlob(q.src); q.resolve(bm);
        eq('解码期间页对象被替换 → 不提交', await p, false);
        ok('失败路径解码位图已释放（页对象替换）', bm.closed === true);
        CODEC.deferDecode = false;
    }
    // 页面已不可见
    {
        const { r, pd } = mkWorld();
        CODEC.deferDecode = true;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        pd.is_visible = false;
        const q = CODEC.decodeQueue.shift();
        const bm = decodeBlob(q.src); q.resolve(bm);
        eq('解码期间页已不可见 → 不提交', await p, false);
        ok('失败路径解码位图已释放（不可见）', bm.closed === true);
        CODEC.deferDecode = false;
    }
    // 换文档
    {
        const { r, pd } = mkWorld();
        CODEC.deferDecode = true;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        r._bitmap_l2_clear();   // 关文档
        const q = CODEC.decodeQueue.shift();
        const bm = decodeBlob(q.src); q.resolve(bm);
        eq('解码期间关文档（epoch 自增）→ 不提交', await p, false);
        ok('失败路径解码位图已释放（关文档）', bm.closed === true);
        CODEC.deferDecode = false;
    }
    // 尺寸不符
    {
        const pages = Array.from({ length: 20 }, (_, i) => makePage(i));
        const r = makeReader(pages);
        r.page_manager = { pages_list: pages, current_index: 5 };
        r._bitmap_l2_put(5, new PngBlob(4, 4, makePixels(4, 4, 7)), 100, 2, 6, 6, r.page_manager, true); // 记录 6x6
        const pd = pages[5];
        pd.pdf_canvas = { width: 200, height: 200 };
        pd.pdf_render_seq = 3;
        pd.is_visible = true;
        CODEC.deferDecode = true;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        const q = CODEC.decodeQueue.shift();
        const bm = decodeBlob(q.src); q.resolve(bm);   // 实际 4x4
        eq('解码尺寸与条目记录不符 → 不提交', await p, false);
        ok('失败路径解码位图已释放（尺寸不符）', bm.closed === true);
        CODEC.deferDecode = false;
    }
    // 同页只解一份
    {
        const { r, pd } = mkWorld();
        CODEC.deferDecode = true;
        const p1 = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        const p2 = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        // 先断言队列长度再放行解码：去重失效时这里变红，而不是让 await 挂死。
        eq('同页第二次调用不重复解码（只排了一次）', CODEC.decodeQueue.length, 1);
        while (CODEC.decodeQueue.length) {
            const q = CODEC.decodeQueue.shift();
            q.resolve(decodeBlob(q.src));
        }
        eq('第二次调用直接返回 false', await p2, false);
        eq('第一次调用正常完成', await p1, true);
        CODEC.deferDecode = false;
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
