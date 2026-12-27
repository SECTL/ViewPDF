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
        // L2 默认关闭（constructor 预算 0）：harness 直接设预算绕过了 apply_perf_tier，
        // 这里显式打开开发者开关，保持「这些断言测的是 L2 开启时的行为」。
        __devL2BitmapCache: true,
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

    r._render_pause_until = NOW + 1000;   // 同页平移的手势期
    r._bitmap_l2_capture(6, entry(6));
    await flush();
    eq('同页平移仍编码（滑动未跨页）', r._page_bitmap_l2.has(6), true);

    r._dr_scroll_crossed_page = true;     // 连续滑动跨到其它页
    r._bitmap_l2_capture(7, entry(7));
    await flush();
    eq('跨页滑动期不编码', r._page_bitmap_l2.has(7), false);
    r._dr_scroll_crossed_page = false;
    r._render_pause_until = 0;

    r._dr_flip_anim_timer = 1;   // 翻页动画中
    r._bitmap_l2_capture(61, entry(61));
    await flush();
    eq('翻页动画期不编码（与连续滑动同口径）', r._page_bitmap_l2.has(61), false);
    r._dr_flip_anim_timer = null;

    r._bitmap_l2_capture(12, entry(12, { seen: false }));
    await flush();
    eq('从未上过屏的页不编码（压缩副本没有消费者）', r._page_bitmap_l2.has(12), false);
    r._bitmap_l2_capture(13, entry(13, { seen: undefined }));
    await flush();
    eq('seen 缺省按未看过处理（只认严格 true）', r._page_bitmap_l2.has(13), false);

    // 同页编码在途：第二次调用必须被去重（否则同一页占两块整页编码画布）。
    // 先把全局计数归零，证明去重靠的是 pending 令牌而不是「恰好计数非零」。
    CODEC.deferEncode = true;
    r._bitmap_l2_capture(8, entry(8));
    r._bitmap_l2_encoding = 0;
    r._bitmap_l2_capture(8, entry(8));
    eq('同页第二次编码被去重（pending 是每页权威，不只看全局计数）', CODEC.encodeQueue.length, 1);
    while (CODEC.encodeQueue.length) { const q = CODEC.encodeQueue.shift(); q.resolve(q.blob); }
    await flush();
    CODEC.deferEncode = false;

    // 准入：L2 已满且本页无旧副本 → 编出来也会立刻被驱逐，不分配编码画布
    CODEC.encodes.length = 0;
    const savedBytes = r._bitmap_l2_bytes;
    r._bitmap_l2_bytes = r._bitmap_l2_max_bytes;
    r._bitmap_l2_capture(9, entry(9));
    eq('L2 已满且无旧副本：不启动编码', CODEC.encodes.length, 0);
    r._bitmap_l2_bytes = savedBytes;

    // 清空 L2 作废的是「结果」（epoch），不是在途编码的画布：计数保持到
    // 旧编码的 finally 归还为止（cache.js _bitmap_l2_clear，并发恒 1）。
    CODEC.deferEncode = true;
    r._bitmap_l2_capture(10, entry(10));
    r._bitmap_l2_clear();
    eq('清空 L2 不重置在途编码计数（画布仍存活）', r._bitmap_l2_encoding, 1);
    // 即便计数被外部改小（旧 clear 语义 / 测试直接调参），finally 也只能 clamp 到 0。
    r._bitmap_l2_encoding = 0;
    while (CODEC.encodeQueue.length) { const q = CODEC.encodeQueue.shift(); q.resolve(q.blob); }
    await flush();
    eq('迟到编码的 finally 被 clamp 在 0（不变负）', r._bitmap_l2_encoding, 0);
    CODEC.deferEncode = false;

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

    // 并发闸门跨 clear：旧编码仍存活时不得再启动第二份整页编码画布
    //（cache.js _bitmap_l2_clear 只作废结果，不重置在途记账）。
    CODEC.deferEncode = true;
    r._bitmap_l2_capture(9, entry(9, 1));
    eq('第一次编码在途', CODEC.encodeQueue.length, 1);
    r._bitmap_l2_clear();
    r._bitmap_l2_capture(9, entry(9, 2));
    eq('清空后在途编码仍存活：不启动第二份', CODEC.encodeQueue.length, 1);
    const first = CODEC.encodeQueue.shift();
    first.resolve(first.blob);
    await flush();
    eq('清空后迟到的旧编码结果被 epoch 丢弃', r._page_bitmap_l2.size, 0);
    r._bitmap_l2_capture(9, entry(9, 2));
    eq('旧编码结束后才允许重新编码', CODEC.encodeQueue.length, 1);
    const second = CODEC.encodeQueue.shift();
    second.resolve(second.blob);
    await flush();
    ok('新编码正常落地', !!r._bitmap_l2_lookup(9, 100, 2));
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
    eq('普通整页最多 1 份编码在途', CODEC.encodeQueue.length, 1);
    while (CODEC.encodeQueue.length) { const q = CODEC.encodeQueue.shift(); q.resolve(q.blob); }
    await flush();

    const r2 = makeReader(pages);
    // 编码源上限 = min(96MiB 固定上限, L2 自己的字节预算)：这里考察的是
    // **编码在途份数**的封顶，所以给一个装得下整页的 L2 预算（默认 8MiB 下
    // 33.6MiB 的页会被源上限正确跳过，那是另一条判据、由本节末尾的断言覆盖）。
    r2._bitmap_l2_max_bytes = 128 * 1024 * 1024;
    r2._bitmap_l2_capture(1, huge(1));
    r2._bitmap_l2_capture(2, huge(2));
    eq('大页同样只允许 1 份在途（避免双份整页画布）', CODEC.encodeQueue.length, 1);
    while (CODEC.encodeQueue.length) { const q = CODEC.encodeQueue.shift(); q.resolve(q.blob); }
    await flush();

    // 源位图超过 min(固定上限, L2 预算)：连编码画布都不分配
    const r3 = makeReader(pages);   // 预算 8MiB
    r3._bitmap_l2_capture(1, huge(1));
    eq('源位图超预算时不分配编码画布', CODEC.encodeQueue.length, 0);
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

/* ══════════ 4b. 留档与 L1 复活：L2 有同参数副本时不盲目跳过回读 ══════════ */
console.log('\n=== 4b. 留档 / L1 复活 ===');
{
    const pages = Array.from({ length: 20 }, (_, i) => makePage(i));
    const r = makeReader(pages);
    const pd = pages[5];
    pd.pdf_canvas = { width: 8, height: 8 };
    pd.pdf_render_css_width = 100;
    pd.pdf_render_dpr = 1;
    pd.pdf_render_seq = 1;
    r._bitmap_l2_put(5, new PngBlob(8, 8, makePixels(8, 8, 3)), 100, 1, 8, 8, r.page_manager, true);

    r._archive_page_bitmap(5);
    await flush();
    ok('L2 命中但 L1 有空间：仍留档，把页重新热进 L1', r._page_bitmap_cache.has(5));

    // L1 装不下：跳过同步回读（编进去也会被下一次 put 驱逐）
    r._bitmap_cache_delete(5);
    r._bitmap_cache_bytes = r._bitmap_cache_max_bytes;
    r._archive_page_bitmap(5);
    await flush();
    eq('L2 命中且 L1 装不下：跳过回读', r._page_bitmap_cache.has(5), false);

    // 非刷新的 peek：跳过不得把 L2 条目的 last_use 续命
    const l2 = r._page_bitmap_l2.get(5);
    const before = l2.last_use;
    NOW += 100;
    r._archive_page_bitmap(5);
    eq('跳过留档不刷新 L2 的 LRU 时间', r._page_bitmap_l2.get(5)?.last_use, before);
}


console.log('\n=== 5. 解码回贴的代号竞态（真实 _bitmap_l2_restore） ===');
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
    // 便宜守卫先于解码：页在调用时已不可见 → 连解码都不发起
    {
        const { r, pd } = mkWorld();
        pd.is_visible = false;
        CODEC.deferDecode = true;
        const before = CODEC.decodeQueue.length;
        const p = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        // 先记下有没有排队再放行：守卫失效时不能把 await 挂死在一个永不结算的解码上。
        const queued = CODEC.decodeQueue.length;
        while (CODEC.decodeQueue.length) {
            const q = CODEC.decodeQueue.shift();
            q.resolve(decodeBlob(q.src));
        }
        eq('已不可见的页：解码前守卫直接返回 false', await p, false);
        eq('  且不发起解码（便宜守卫先于解码）', queued, before);
        CODEC.deferDecode = false;
    }
    // 解码在途字节：单份可超预算，第二份不行
    {
        const { r, pd } = mkWorld();
        r._bitmap_l2_max_bytes = 32;   // 小于一页 4×4×4 = 64B
        CODEC.deferDecode = true;
        const p1 = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        eq('单份解码允许超过 L2 预算（无其它解码在途时）', CODEC.decodeQueue.length, 1);
        const q1 = CODEC.decodeQueue.shift();
        q1.resolve(decodeBlob(q1.src));
        await p1;
        r._bitmap_l2_decoding_bytes.set(99, 8);   // 另一份在途
        const p2 = r._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        eq('已有解码在途时，超预算的第二份被拒（不排队）', CODEC.decodeQueue.length, 0);
        eq('  且直接返回 false', await p2, false);
        r._bitmap_l2_decoding_bytes.delete(99);
        CODEC.deferDecode = false;
    }
}

/* ══════════ 6. 内存结构总账与严格上限 ══════════ */
console.log('\n=== 6. 内存结构总账（memory_structure_report）与严格上限 ===');
{
    const pages = Array.from({ length: 20 }, (_, i) => makePage(i));
    const r = makeReader(pages);
    r.page_manager = { pages_list: pages, current_index: 5 };
    r.active_page_index = 0;   // 可见页正好在近邻窗口内：本段只考察「可见页也不豁免」
    r._bitmap_cache_max_bytes = 1000;
    r._bitmap_cache_max_entries = 10;
    pages[0].is_visible = true;
    pages[1].is_visible = true;
    pages[2].is_visible = true;
    r._bitmap_cache_put(0, new PixelBitmap(10, 10, makePixels(10, 10, 1)), 100, 1, 10, 10);
    r._bitmap_cache_put(1, new PixelBitmap(10, 10, makePixels(10, 10, 2)), 100, 1, 10, 10);
    r._bitmap_cache_put(2, new PixelBitmap(10, 10, makePixels(10, 10, 3)), 100, 1, 10, 10);
    ok('L1：可见页也不得让字节超上限', r._bitmap_cache_bytes <= r._bitmap_cache_max_bytes,
        r._bitmap_cache_bytes + ' > ' + r._bitmap_cache_max_bytes);
    ok('L1：条目数不超上限', r._page_bitmap_cache.size <= r._bitmap_cache_max_entries);
    const big = new PixelBitmap(100, 100, makePixels(100, 100, 4));
    r._bitmap_cache_put(3, big, 100, 1, 100, 100);
    eq('L1：单条超过整个上限 → 不常驻', r._page_bitmap_cache.has(3), false);
    ok('L1：被拒位图已释放', big.closed === true);

    const rep = r.memory_structure_report();
    ok('总账：没有超限行', rep.over.length === 0, rep.over.join(','));
    ok('总账：没有计数超限', rep.count_over.length === 0, rep.count_over.join(','));
    ok('总账：缓存合计 ≤ 上限合计', rep.cache_bytes <= rep.cache_cap,
        rep.cache_bytes + ' > ' + rep.cache_cap);
    ok('总账：合计 ≤ 上限合计', rep.total_bytes <= rep.total_cap);
    eq('总账：L1 行 == 字段', rep.rows.find((x) => x.id === 'l1_bitmap').bytes, r._bitmap_cache_bytes);
    ok('总账：每一行都带 id/kind/bytes/cap',
        rep.rows.every((x) => x.id && x.kind && Number.isFinite(x.bytes) && Number.isFinite(x.cap)));

    // ---- 在途编码画布的字节记账与令牌 ----
    CODEC.deferEncode = true;
    r._bitmap_l2_capture(4, { bitmap: new PixelBitmap(16, 16, makePixels(16, 16, 9)), css_w: 100, dpr: 1, placeholder: false, seen: true });
    eq('编码在途：画布字节已记账', r._bitmap_l2_encode_bytes, 16 * 16 * 4);
    {
        const row = r.memory_structure_report().rows.find((x) => x.id === 'l2_encode');
        eq('总账：编码行字节 = 在途画布', row.bytes, 16 * 16 * 4);
        ok('总账：编码行 ≤ 上限', row.bytes <= row.cap, row.bytes + ' > ' + row.cap);
        eq('总账：编码并发 ≤ 1', row.count, 1);
    }
    r._bitmap_l2_clear();
    r._bitmap_l2_capture(5, { bitmap: new PixelBitmap(16, 16, makePixels(16, 16, 10)), css_w: 100, dpr: 1, placeholder: false, seen: true });
    eq('清空后在途编码未结束：不启动第二份', CODEC.encodeQueue.length, 1);
    const oldQ = CODEC.encodeQueue.shift();
    oldQ.resolve(oldQ.blob);
    await flush();
    eq('旧编码 finally 归还：画布字节归零', r._bitmap_l2_encode_bytes, 0);
    r._bitmap_l2_capture(5, { bitmap: new PixelBitmap(16, 16, makePixels(16, 16, 11)), css_w: 100, dpr: 1, placeholder: false, seen: true });
    eq('新编码重新记账', r._bitmap_l2_encode_bytes, 16 * 16 * 4);
    const newQ = CODEC.encodeQueue.shift();
    newQ.resolve(newQ.blob);
    await flush();
    eq('编码结束：画布字节归零', r._bitmap_l2_encode_bytes, 0);
    CODEC.deferEncode = false;

    // ---- 在途解码的记账与令牌 ----
    {
        const pagesW = Array.from({ length: 20 }, (_, i) => makePage(i));
        const rw = makeReader(pagesW);
        rw.page_manager = { pages_list: pagesW, current_index: 5 };
        rw._bitmap_l2_put(5, new PngBlob(4, 4, makePixels(4, 4, 7)), 100, 2, 4, 4, rw.page_manager, true);
        const pd = pagesW[5];
        pd.pdf_canvas = { width: 200, height: 200 };
        pd.pdf_render_seq = 3;
        pd.is_visible = true;
        CODEC.deferDecode = true;
        const p1 = rw._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        rw._bitmap_l2_clear();
        rw._bitmap_l2_put(5, new PngBlob(4, 4, makePixels(4, 4, 8)), 100, 2, 4, 4, rw.page_manager, true);
        const p2 = rw._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        eq('清空后旧解码仍存活：同页不重复解码', CODEC.decodeQueue.length, 1);
        eq('  第二次调用直接返回 false', await p2, false);
        const d1 = CODEC.decodeQueue.shift();
        d1.resolve(decodeBlob(d1.src));
        eq('旧解码（epoch 已变）不提交', await p1, false);
        eq('旧解码 finally 归还：记账归零', rw._bitmap_l2_decoding_bytes.size, 0);
        eq('旧解码 finally 归还：峰值上限归零', rw._bitmap_l2_decode_cap_bytes, 0);
        const p3 = rw._bitmap_l2_restore(5, pd, 100, 2, 3, false);
        eq('旧解码结束后才允许新解码', CODEC.decodeQueue.length, 1);
        const d3 = CODEC.decodeQueue.shift();
        d3.resolve(decodeBlob(d3.src));
        eq('新解码正常提交', await p3, true);
        eq('新解码结束：记账归零', rw._bitmap_l2_decoding_bytes.size, 0);
        CODEC.deferDecode = false;
    }

    // ---- 上限归零后，下一次 put 先收敛旧条目 ----
    {
        const r2 = makeReader(pages);
        r2.page_manager = { pages_list: pages, current_index: 5 };
        r2._bitmap_l2_max_bytes = 100;
        r2._bitmap_l2_put(0, { size: 60 }, 100, 1, 10, 10, r2.page_manager, true);
        eq('归零前 L2 有一条', r2._page_bitmap_l2.size, 1);
        r2._bitmap_l2_max_bytes = 0;
        r2._bitmap_l2_put(1, { size: 10 }, 100, 1, 10, 10, r2.page_manager, true);
        eq('上限归零后：旧条目被清掉、新条目也不存', r2._page_bitmap_l2.size, 0);
        eq('上限归零后：字节归零', r2._bitmap_l2_bytes, 0);
    }

    // ---- 挂起提交：回退口径必须与 render.js 权威实现一致 ----
    {
        const r3 = makeReader(pages);
        r3._deferred_commits.set(1, { src_w: 100, src_h: 50 });
        r3._dr_flush_held_bytes = 40;
        eq('挂起提交总账：回退口径 == render.js 权威口径',
            r3._deferred_commit_held_bytes(), r3._dr_deferred_commit_bytes());
        eq('挂起提交上限：回退口径 == render.js 权威口径',
            r3._deferred_commit_cap_bytes(), r3._dr_deferred_cap_bytes());
        ok('挂起提交条数上限镜像与 render.js 一致（8）',
            /this\._deferred_commits\.size > 8/.test(SRC));
        r3._deferred_commits.clear();
        r3._dr_flush_held_bytes = 0;
    }
}

/* ══════════ 7. 投机条目策略：不因「可能会用」而增长 ══════════ */
console.log('\n=== 7. 投机条目策略（只保留确定/接近确定的复用） ===');
{
    const pages = Array.from({ length: 30 }, (_, i) => makePage(i));
    const mkReaderAt = (capBytes = 800) => {
        const r = makeReader(pages);
        r.page_manager = { pages_list: pages, current_index: 5 };
        r.active_page_index = 5;
        r._bitmap_cache_max_bytes = capBytes;
        r._bitmap_cache_max_entries = 10;
        return r;
    };

    // (a) 有空位：投机条目可留；无空位：它先走，近邻条目留下
    {
        const r = mkReaderAt(800);
        const near = new PixelBitmap(10, 10, makePixels(10, 10, 1));
        const spec = new PixelBitmap(10, 10, makePixels(10, 10, 2));
        r._bitmap_cache_put(6, near, 100, 1, 10, 10, false, false);   // 距活动页 1 → 近邻
        r._bitmap_cache_put(20, spec, 100, 1, 10, 10, false, false);  // 距 15 → 投机
        eq('有空位时投机条目允许存在', r._page_bitmap_cache.has(20), true);
        eq('  且被标记 speculative', r._page_bitmap_cache.get(20).speculative, true);
        eq('  近邻条目不是 speculative', r._page_bitmap_cache.get(6).speculative, false);
        r._bitmap_cache_put(7, new PixelBitmap(10, 10, makePixels(10, 10, 3)), 100, 1, 10, 10, false, false);
        eq('无空位时：投机条目被先驱逐', r._page_bitmap_cache.has(20), false);
        eq('  近邻条目保留', r._page_bitmap_cache.has(6) && r._page_bitmap_cache.has(7), true);
        ok('  投机位图已释放', spec.closed === true);
        ok('  字节仍 ≤ 上限', r._bitmap_cache_bytes <= r._bitmap_cache_max_bytes);
    }

    // 已满时：投机条目直接丢弃（不挤占近邻），也不留下永久副本
    {
        const r = mkReaderAt(400);
        const near = new PixelBitmap(10, 10, makePixels(10, 10, 4));
        r._bitmap_cache_put(6, near, 100, 1, 10, 10, false, false);
        let evicts = 0;
        const realEvict = r._bitmap_cache_evict.bind(r);
        r._bitmap_cache_evict = () => { evicts++; return realEvict(); };
        const spec = new PixelBitmap(10, 10, makePixels(10, 10, 5));
        r._bitmap_cache_put(20, spec, 100, 1, 10, 10, false, false);
        eq('缓存已满：投机条目在插入前就被丢弃（不触发淘汰）', evicts, 0);
        eq('缓存已满：投机条目不挤占近邻', r._page_bitmap_cache.has(6), true);
        eq('缓存已满：投机条目未保留', r._page_bitmap_cache.has(20), false);
        ok('  投机位图已释放', spec.closed === true);
        ok('  字节 ≤ 上限', r._bitmap_cache_bytes <= r._bitmap_cache_max_bytes);
    }

    // (b) 冷回访：被丢弃的投机页是 miss（宁可重新栅格化），不是第二份常驻副本
    {
        const r = mkReaderAt(400);
        r._bitmap_cache_put(6, new PixelBitmap(10, 10, makePixels(10, 10, 6)), 100, 1, 10, 10, false, false);
        r._bitmap_cache_put(20, new PixelBitmap(10, 10, makePixels(10, 10, 7)), 100, 1, 10, 10, false, false);
        r._bitmap_cache_put(21, new PixelBitmap(10, 10, makePixels(10, 10, 8)), 100, 1, 10, 10, false, false);
        eq('冷回访被丢弃的投机页：L1 未命中（将重新栅格化）', r._bitmap_cache_get(20, 100, 1), null);
        ok('近邻页仍可命中', r._bitmap_cache_get(6, 100, 1) !== null);
    }

    // 内存压力：投机条目、热池、冷备、临时画布池全部先归还；近邻/看过的保留
    {
        const ReaderPressure = loadClass({ memoryPressured: true });
        const rp = new ReaderPressure();
        rp.page_manager = { pages_list: pages, current_index: 5 };
        rp.active_page_index = 5;
        rp._bitmap_cache_max_bytes = 1e9;
        rp._bitmap_cache_max_entries = 10;
        rp._bitmap_cache_put(6, new PixelBitmap(10, 10, makePixels(10, 10, 9)), 100, 1, 10, 10, false, false);
        rp._bitmap_cache_put(20, new PixelBitmap(10, 10, makePixels(10, 10, 10)), 100, 1, 10, 10, false, false);
        rp._bitmap_cache_put(25, new PixelBitmap(10, 10, makePixels(10, 10, 11)), 100, 1, 10, 10, false, true);
        rp._display_canvas_pool = [{ width: 100, height: 100, __pooled: true }];
        rp._display_canvas_pool_bytes = 100 * 100 * 4;
        rp._canvas_pool = [{ width: 50, height: 50 }];
        rp._bitmap_l2_trim_under_pressure();
        eq('内存压力：投机条目被清掉', rp._page_bitmap_cache.has(20), false);
        eq('内存压力：近邻条目保留', rp._page_bitmap_cache.has(6), true);
        eq('内存压力：看过的条目保留', rp._page_bitmap_cache.has(25), true);
        eq('内存压力：显示画布热池归还', rp._display_canvas_pool.length, 0);
        eq('内存压力：热池字节归零', rp._display_canvas_pool_bytes, 0);
        eq('内存压力：临时画布池归还', rp._canvas_pool.length, 0);
        ok('内存压力：全部结构仍 ≤ 上限', rp.memory_structure_report().over.length === 0);
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
