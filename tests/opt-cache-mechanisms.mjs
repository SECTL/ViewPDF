/**
 * opt-cache-mechanisms.mjs —— 缓存家族 A/B 理性探针（不是回归测试）
 *
 * 目的：对六个缓存机制各跑两到三个「臂」，用**真实阅读器代码**测量收益与成本，
 * 产出一张决策表（KEEP / REMOVE-CANDIDATE / INVESTIGATE）。它**只断言结构有效性**：
 *  - 各臂确实在跑同一份快照、同一段轨迹，且臂之间行为确实不同；
 *  - 任何硬预算（字节上限/条目上限/并发上限）从未被越过。
 * 它**不断言赢家**：谁该留谁该删是报告里的人工判断，数字由本脚本打印。
 *
 * 被测机制（全部从 src/modules/pdf/reader/ 的真实源码切片执行）：
 *  K1 L2 位图缓存          cache.js   _bitmap_l2_capture / _restore / _put / _evict
 *  K2 显示画布冷备        cache.js   _spill_display_canvas / _release / _acquire
 *  K3 批注层临近预加载    pages-render.js _dr_preload_near_annotation_layers +
 *                         layout.js _dr_preload_annotation_layer / pool_take / pool_put
 *  K4 离场留档 reach 策略 cache.js   _archive_page_bitmap（983-1008 的 reach 判据）
 *  K5 挂起提交上限        render.js  _dr_defer_commit / _dr_enforce_deferred_cap
 *  K6 显示画布池字节上限  constants.js 档位表 display_canvas_pool_bytes/count
 *
 * 做法：开始时把 src/ 与 tests/ 复制到 os.tmpdir() 的新目录，全部源码读取/切片/
 * 打补丁都发生在快照上（两个臂共享同一快照）；随后按 tests/bitmap-l2-cache.mjs
 * 的沙箱方式把真实 DocumentReaderManager 装进 new Function，用真实无损 PNG
 * 编解码器、真实 LRU/预算/池代码执行轨迹。任何会改文件的变异都只存在于内存字符串。
 *
 * 用法：node tests/opt-cache-mechanisms.mjs           （< 120s，无网络、无 cargo）
 * 环境：KEEP_SNAPSHOT=1 保留临时快照目录以便排查。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';

/* ═══════════════════════ 0. 仓库快照（并发编辑隔离） ═══════════════════════ */
const ROOT = process.cwd();
const SNAPSHOT = fs.mkdtempSync(path.join(os.tmpdir(), 'viewpdf-opt-cache-'));
function copy_tree(from, to) {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
        const a = path.join(from, e.name), b = path.join(to, e.name);
        if (e.isDirectory()) copy_tree(a, b);
        else if (e.isFile()) fs.copyFileSync(a, b);
    }
}
copy_tree(path.join(ROOT, 'src'), path.join(SNAPSHOT, 'src'));
copy_tree(path.join(ROOT, 'tests'), path.join(SNAPSHOT, 'tests'));
process.on('exit', () => {
    if (process.env.KEEP_SNAPSHOT === '1') { console.log('snapshot kept: ' + SNAPSHOT); return; }
    try { fs.rmSync(SNAPSHOT, { recursive: true, force: true }); } catch (_) {}
});

const { read_loadable_reader_source, extract_reader_method } = await import(
    pathToFileURL(path.join(SNAPSHOT, 'tests', '_reader-source.mjs')).href);
const SRC = read_loadable_reader_source(SNAPSHOT);

/* ═══════════════════════ 1. 断言工具 ═══════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}
const mb = (b) => (b / (1024 * 1024)).toFixed(2) + 'MB';

/* ═══════════════════════ 2. 共享 mock（按真实语义，不按测试方便） ═══════════════════════ */
let NOW = 1000;
const performanceMock = { now: () => (NOW += 1) };

// 分配计数器：每臂开始时清零。CanvasMock 的 width/height 赋值是唯一的分配来源
// （与真实 canvas 一致：赋值即重建 backing store，池的价值就是避免它）。
const ENV = { allocCount: 0, allocPixels: 0, canvases: 0 };
function reset_env() { ENV.allocCount = 0; ENV.allocPixels = 0; ENV.canvases = 0; }

class CanvasMock {
    constructor() {
        this.tagName = 'CANVAS';
        this.className = '';
        this.style = {};
        this.parentNode = null;
        this._w = 300;
        this._h = 150;
        this.__pooled = false;
        ENV.canvases++;
    }
    get width() { return this._w; }
    set width(v) { this._resize(v, this._h); }
    get height() { return this._h; }
    set height(v) { this._resize(this._w, v); }
    _resize(w, h) {
        w = Math.max(0, w | 0); h = Math.max(0, h | 0);
        if (w === this._w && h === this._h) return;
        this._w = w; this._h = h;
        if (w > 0 && h > 0) { ENV.allocCount++; ENV.allocPixels += w * h; }
    }
    getContext() {
        return { setTransform() {}, fillRect() {}, drawImage() {}, fillStyle: '' };
    }
}

class PixelBitmap {
    constructor(w, h, pixels = null) {
        this.width = w; this.height = h; this.pixels = pixels; this.closed = false;
    }
    close() { this.closed = true; this.width = 0; this.height = 0; }
}

const READBACKS = { n: 0 };   // createImageBitmap(canvas) 次数 = GPU→CPU 回读

/* ── 真实 PNG 编解码器（filter 0 + zlib，与 bitmap-l2-cache.mjs 同一算法） ── */
const CODEC = { encodes: [], decodes: [], encodeMs: 0, decodeMs: 0 };
class PngBlob {
    constructor(w, h, px) {
        const raw = Buffer.alloc(8 + px.length);
        raw.writeUInt32LE(w, 0);
        raw.writeUInt32LE(h, 4);
        Buffer.from(px.buffer, px.byteOffset, px.length).copy(raw, 8);
        this.bytes = zlib.deflateRawSync(raw);
        this.size = this.bytes.length;
        this.type = 'image/png';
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
                if (tf && tf.join(',') !== '1,0,0,1,0,0') throw new Error('L2 绘制前必须复位单位变换');
                if (x !== 0 || y !== 0) throw new Error('L2 必须 1:1 绘制（x/y 非 0）');
                if (dw !== undefined && (dw !== self.width || dh !== self.height)) throw new Error('L2 必须 1:1 绘制（目标尺寸被缩放）');
                if (src.width !== self.width || src.height !== self.height) throw new Error('L2 画布尺寸与位图不一致');
                const px = src.pixels || new Uint8ClampedArray(self.width * self.height * 4);
                self.store.set(px);
            },
        };
    }
    convertToBlob(opts) {
        CODEC.encodes.push(opts?.type || '');
        const t0 = performance.now();
        const blob = new PngBlob(this.width, this.height, this.store);
        CODEC.encodeMs += performance.now() - t0;
        return Promise.resolve(blob);
    }
}
function decode_blob(blob) {
    const raw = zlib.inflateRawSync(blob.bytes);
    const w = raw.readUInt32LE(0), h = raw.readUInt32LE(4);
    const px = new Uint8ClampedArray(raw.buffer, raw.byteOffset + 8, w * h * 4);
    return new PixelBitmap(w, h, new Uint8ClampedArray(px));
}
const createImageBitmapMock = (src) => {
    if (src instanceof PngBlob) {
        const t0 = performance.now();
        const bm = decode_blob(src);
        CODEC.decodeMs += performance.now() - t0;
        CODEC.decodes.push(src.size);
        return Promise.resolve(bm);
    }
    if (src instanceof CanvasMock) READBACKS.n++;
    const w = src?.width | 0, h = src?.height | 0;
    return Promise.resolve(new PixelBitmap(w, h, new Uint8ClampedArray(Math.max(0, w * h * 4))));
};

function make_pixels(w, h, seed) {
    const px = new Uint8ClampedArray(w * h * 4);
    let s = (seed >>> 0) || 1;
    for (let i = 0; i < w * h; i++) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        px[i * 4] = (s >>> 24) & 255;
        px[i * 4 + 1] = (s >>> 16) & 255;
        px[i * 4 + 2] = (s >>> 8) & 255;
        px[i * 4 + 3] = 255;
    }
    return px;
}
const PIXEL_CACHE = new Map();
function cached_pixels(w, h, seed) {
    const k = w + 'x' + h + ':' + seed;
    if (!PIXEL_CACHE.has(k)) PIXEL_CACHE.set(k, make_pixels(w, h, seed));
    return PIXEL_CACHE.get(k);
}

const WIN = {
    state: { fileList: [] }, DRAW_CONFIG: {},
    __devL2BitmapCache: false, __devCanvasSpill: false, __devAnnotationPreload: false,
    ResolutionController: { mark_interaction() {}, is_memory_pressured: () => false },
    requestIdleCallback: () => 0, cancelIdleCallback() {},
};
const documentMock = {
    getElementById: () => null,
    createElement: (tag) => tag === 'canvas'
        ? new CanvasMock()
        : { style: {}, appendChild() {}, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false },
    addEventListener() {}, body: { appendChild() {} }, activeElement: null,
    querySelector: () => null, querySelectorAll: () => [],
};

/* ═══════════════════════ 3. 真实 DocumentReaderManager 沙箱 ═══════════════════════ */
const START = SRC.indexOf('const PDF_DPR_LADDER');
const END = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
if (START < 0 || END < 0) {
    console.error('FAIL  找不到 DocumentReaderManager 的源码边界');
    process.exit(1);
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
const setTimeoutMock = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; };
const Reader = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'setTimeout', 'clearTimeout', 'ImageBitmap', 'createImageBitmap',
    'localStorage', 'getComputedStyle', 'ResizeObserver', 'IntersectionObserver', 'console',
    'Worker', 'OffscreenCanvas',
    stubs + SRC.slice(START, END) + '\nreturn DocumentReaderManager;'
)(WIN, documentMock, performanceMock, () => 1, () => {}, () => 1, setTimeoutMock, clearTimeout,
    PixelBitmap, createImageBitmapMock, { getItem: () => null }, () => ({}),
    function RO() {}, function IO() {}, console, function W() {}, L2Canvas);

const make_reader = () => new Reader();
const flush = () => new Promise((r) => setImmediate(r));
function settle(p, ms = 250) {
    return new Promise((resolve) => {
        const t = setTimeout(() => resolve('__timeout__'), ms);
        Promise.resolve(p).then(
            (v) => { clearTimeout(t); resolve(v); },
            (e) => { clearTimeout(t); resolve('__error__:' + (e?.message || e)); });
    });
}
function make_page(i, extra = {}) {
    return {
        index: i, page_num: i + 1, is_visible: false, pdf_canvas: null,
        pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        page_element: null, stroke_history: [], render_mode: 'pdfjs',
        ...extra,
    };
}
const DECISIONS = [];
function decision(mech, benefit, cost, verdict, reason) {
    DECISIONS.push({ mech, benefit, cost, verdict, reason });
}

/* ═══════════════════════ K1 · L2 位图缓存 ═══════════════════════ */
const K1 = { W: 320, H: 452 };
K1.PAGE_BYTES = K1.W * K1.H * 4;
K1.L1_BYTES = K1.PAGE_BYTES * 3;
K1.L2_BYTES = 8 * 1024 * 1024;

async function run_k1(arm) {
    reset_env(); CODEC.encodes.length = 0; CODEC.decodes.length = 0; CODEC.encodeMs = 0; CODEC.decodeMs = 0;
    const stats = {
        returnMisses: 0, returnL1Hits: 0, l2Served: 0, reraster: 0, encodes: 0, decodes: 0,
        encodeMs: 0, decodeMs: 0, peak: 0, maxL1: 0, maxL2: 0,
        encodesDuringMotion: 0, decodesDuringMotion: 0,
    };
    const r = make_reader();
    const pages = Array.from({ length: 40 }, (_, i) => make_page(i));
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 0;
    r._bitmap_cache_max_bytes = K1.L1_BYTES;
    r._bitmap_cache_max_entries = 3;
    r._bitmap_l2_max_bytes = arm === 'A' ? K1.L2_BYTES : 0;
    let motion = false;
    r._dr_motion_active = () => motion;
    r._dr_renders_paused = () => false;
    r._dr_flip_anim_timer = null;
    r._in_mount_window = () => true;
    r._enforce_canvas_budget = () => ({ live: 0, retained: 0, cap: 0, released: 0, over: 0 });
    r._pdf_commit_render_result = (i, pd, bm, w, h, css, dpr) => {
        pd.pdf_render_css_width = css; pd.pdf_render_dpr = dpr;
        pd.pdf_canvas = pd.pdf_canvas || new CanvasMock();
        bm.committed = true;
        return true;
    };
    let seq = 0;
    const sample = () => {
        let dec = 0;
        for (const b of r._bitmap_l2_decoding_bytes.values()) dec += b;
        stats.peak = Math.max(stats.peak, (r._bitmap_l2_bytes || 0) + (r._bitmap_l2_encode_bytes || 0) + dec);
        stats.maxL2 = Math.max(stats.maxL2, r._bitmap_l2_bytes || 0);
        stats.maxL1 = Math.max(stats.maxL1, r._bitmap_cache_bytes || 0);
    };
    const view = (i, put = true) => {
        pages[i].is_visible = true; r.active_page_index = i;
        if (put) {
            r._bitmap_cache_put(i, new PixelBitmap(K1.W, K1.H, cached_pixels(K1.W, K1.H, i + 1)),
                K1.W, 1, K1.W, K1.H, false, true);
        }
        sample();
        pages[i].is_visible = false;
    };
    const enc0 = () => CODEC.encodes.length, dec0 = () => CODEC.decodes.length;
    // 轨迹（固定）：快速滑过 0..7（连续运动）→ 慢读 8..20（停稳）→ 回翻 20..0。
    motion = true;
    r._dr_scroll_crossed_page = true;      // 快速滑过 0..7 属于跨页滑动
    const e0 = enc0(), d0 = dec0();
    for (let i = 0; i < 8; i++) view(i);
    await flush();
    stats.encodesDuringMotion += enc0() - e0;
    stats.decodesDuringMotion += dec0() - d0;
    motion = false;
    r._dr_scroll_crossed_page = false;
    for (let i = 8; i <= 20; i++) { view(i); await flush(); }
    await flush();
    for (let i = 20; i >= 0; i--) {
        motion = i >= 15;   // 回翻头几页仍在滑动：解码不受运动门控，编码受
        r._dr_scroll_crossed_page = motion;
        const e1 = enc0(), d1 = dec0();
        pages[i].is_visible = true; r.active_page_index = i;
        const hit = r._bitmap_cache_get(i, K1.W, 1);
        if (hit) stats.returnL1Hits++;
        else {
            stats.returnMisses++;
            const entry = r._bitmap_l2_lookup(i, K1.W, 1);
            let served = false;
            if (entry) {
                pages[i].pdf_canvas = new CanvasMock();
                pages[i].pdf_render_seq = ++seq;
                sample();
                served = (await settle(r._bitmap_l2_restore(i, pages[i], K1.W, 1, pages[i].pdf_render_seq, false, entry))) === true;
                sample();
            }
            if (served) stats.l2Served++;
            else {
                stats.reraster++;
                // 回访页重新栅格化后直接上屏（可见页不写位图缓存），不扰动 L1/L2。
                view(i, false);
            }
        }
        pages[i].is_visible = false;
        await flush();
        if (motion) {
            stats.encodesDuringMotion += enc0() - e1;
            stats.decodesDuringMotion += dec0() - d1;
        }
    }
    stats.encodes = CODEC.encodes.length;
    stats.decodes = CODEC.decodes.length;
    stats.encodeMs = CODEC.encodeMs;
    stats.decodeMs = CODEC.decodeMs;
    return stats;
}

function report_k1(a, b) {
    console.log('\n── K1 · L2 位图缓存（devL2BitmapCache 默认关） ──');
    const rows = [
        ['L1 misses on return', a.returnMisses, b.returnMisses],
        ['L1 hits on return', a.returnL1Hits, b.returnL1Hits],
        ['L1 misses served by L2', a.l2Served, b.l2Served],
        ['re-rasterizations avoided', a.l2Served, b.l2Served],
        ['re-rasterizations performed', a.reraster, b.reraster],
        ['encode ops', a.encodes, b.encodes],
        ['encode time ms', a.encodeMs.toFixed(2), b.encodeMs.toFixed(2)],
        ['decode ops', a.decodes, b.decodes],
        ['decode time ms', a.decodeMs.toFixed(2), b.decodeMs.toFixed(2)],
        ['encodes during motion', a.encodesDuringMotion, b.encodesDuringMotion],
        ['decodes during motion', a.decodesDuringMotion, b.decodesDuringMotion],
        ['peak bytes (blob+enc canvas+dec bitmap)', mb(a.peak), mb(b.peak)],
        ['peak L2 blob table', mb(a.maxL2), mb(b.maxL2)],
        ['peak L1', mb(a.maxL1), mb(b.maxL1)],
    ];
    for (const [m, x, y] of rows) console.log('  ' + m.padEnd(42) + ' A=' + String(x).padStart(10) + '   B=' + String(y).padStart(10));

    ok('K1 两臂跑在同一个 L1 轨迹上（回翻 miss 数相同）', a.returnMisses === b.returnMisses,
        a.returnMisses + ' vs ' + b.returnMisses);
    ok('K1 两臂确实不同：A 有编码、B 从不编码', a.encodes > 0 && b.encodes === 0);
    ok('K1 A：L2 真的接住了至少一次 L1 miss', a.l2Served > 0);
    eq('K1 B：L2 一次也没接住', b.l2Served, 0);
    ok('K1 A：L2 blob 表从未越过预算', a.maxL2 <= K1.L2_BYTES, mb(a.maxL2));
    ok('K1 两臂：L1 从未越过预算', a.maxL1 <= K1.L1_BYTES && b.maxL1 <= K1.L1_BYTES);
    eq('K1 A：连续运动期编码数（运动门控）', a.encodesDuringMotion, 0);

    const verdict = a.l2Served > 0 ? 'KEEP' : 'REMOVE-CANDIDATE';
    decision('K1 L2 位图缓存', `+${a.l2Served} 次免栅格化（A）vs 0（B）`,
        `峰值 ${mb(a.peak)}、编码 ${a.encodeMs.toFixed(1)}ms（A）`,
        verdict, verdict === 'KEEP'
            ? 'L2 把 ' + a.l2Served + ' 次必然重渲换成了解码回贴，blob 表有硬预算'
            : 'L2 没接住任何 L1 miss');
}

/* ═══════════════════════ K2 · 显示画布冷备 ═══════════════════════ */
function run_k2(arm) {
    reset_env();
    const stats = { freshAllocs: 0, acquires: 0, peakPool: 0, peakSpill: 0, retainedPool: 0, retainedSpill: 0 };
    const r = make_reader();
    const W = 1024, H = 1448;
    r._display_canvas_pool = [];
    r._display_canvas_pool_bytes = 0;
    r._display_canvas_spill = [];
    r._display_canvas_pool_max_bytes = 8 * 1024 * 1024;
    r._display_canvas_pool_max_count = 2;
    r._display_canvas_spill_max_bytes = arm === 'A' ? 32 * 1024 * 1024 : 0;
    const full_canvas = () => { const c = new CanvasMock(); c._w = W; c._h = H; return c; };
    const sample = () => {
        stats.peakPool = Math.max(stats.peakPool, r._display_canvas_pool_bytes || 0);
        let spill = 0;
        for (const s of r._display_canvas_spill || []) spill += s.width * s.height * 4;
        stats.peakSpill = Math.max(stats.peakSpill, spill);
    };
    // 30 次翻页（每 5 步一次 3 页 burst）：先离场 N 块，再进场 N 块。
    for (let step = 0; step < 30; step++) {
        const n = step % 5 === 0 ? 3 : 1;
        for (let k = 0; k < n; k++) { r._release_display_canvas(full_canvas()); sample(); }
        for (let k = 0; k < n; k++) {
            const before = ENV.allocCount;
            r._acquire_display_canvas(W, H);
            stats.acquires++;
            if (ENV.allocCount > before) stats.freshAllocs++;
        }
        sample();
    }
    stats.retainedPool = r._display_canvas_pool_bytes || 0;
    for (const s of r._display_canvas_spill || []) stats.retainedSpill += s.width * s.height * 4;
    return stats;
}

function report_k2(a, b) {
    console.log('\n── K2 · 显示画布冷备（devCanvasSpill 默认关） ──');
    const rows = [
        ['canvas acquires', a.acquires, b.acquires],
        ['acquires that had to allocate', a.freshAllocs, b.freshAllocs],
        ['allocations avoided vs no spill', b.freshAllocs - a.freshAllocs, 0],
        ['peak hot-pool bytes', mb(a.peakPool), mb(b.peakPool)],
        ['peak spill bytes (retained)', mb(a.peakSpill), mb(b.peakSpill)],
        ['retained spill at end', mb(a.retainedSpill), mb(b.retainedSpill)],
    ];
    for (const [m, x, y] of rows) console.log('  ' + m.padEnd(42) + ' A=' + String(x).padStart(10) + '   B=' + String(y).padStart(10));

    ok('K2 两臂轨迹相同（取用次数相同）', a.acquires === b.acquires);
    ok('K2 两臂确实不同：A 有冷备、B 没有', a.peakSpill > 0 && b.peakSpill === 0);
    eq('K2 B：冷备关闭时冷备字节恒为 0', b.peakSpill, 0);
    ok('K2 A：冷备确实减少了重分配', a.freshAllocs < b.freshAllocs,
        a.freshAllocs + ' vs ' + b.freshAllocs);
    ok('K2 A：冷备从未越过 32MB 上限', a.peakSpill <= 32 * 1024 * 1024, mb(a.peakSpill));
    ok('K2 A：热池从未越过 8MB 上限', a.peakPool <= 8 * 1024 * 1024, mb(a.peakPool));

    const avoided = b.freshAllocs - a.freshAllocs;
    decision('K2 显示画布冷备', `+${avoided} 次 backstore 重分配避免（A）`,
        `常驻 ${mb(a.peakSpill)} 冷备（A）`, avoided > 0 ? 'KEEP' : 'REMOVE-CANDIDATE',
        avoided > 0 ? '冷备用有上限的常驻字节换掉了 ' + avoided + ' 次整页重分配' : '冷备没有减少任何一次重分配');
}

/* ═══════════════════════ K3 · 批注层临近预加载 ═══════════════════════ */
function run_k3(arm) {
    WIN.__devAnnotationPreload = arm === 'A';
    const GRID_INFOS = 88, INFO_BYTES = 48, GRID_BYTES = GRID_INFOS * INFO_BYTES;
    const FULL = 1, REUSE = 0.2;
    const stats = {
        builds: 0, fullBuilds: 0, destroys: 0, rebases: 0, entryFull: 0, entryReuse: 0, avoided: 0,
        peakMem: 0, preloadPeak: 0, poolPeak: 0, setAtEnd: 0, poolAtEnd: 0,
        entryWork: 0,
    };
    const r = make_reader();
    const pages = Array.from({ length: 30 }, (_, i) => make_page(i, {
        stroke_history: [{ x: i }],
        page_element: { style: { width: '800px', height: '1000px' } },
        _tiles_container: {},
    }));
    r.page_manager = { pages_list: pages, current_index: 5 };
    r.active_page_index = 5;
    r._dr_annotation_preload_set = new Set();
    r._dr_preload_pool = new Map();
    r._dr_preload_epoch = 0;
    r._dr_preload_sig = null;
    r._dr_preload_sig_epoch = -1;
    r._cache_ready = true;
    r._open_prerender_locked = false;
    r._dr_scan_visible_only = false;
    r.dr_scale = 1;
    let motion = false;
    r._dr_annotation_motion_active = () => motion;
    r._get_page_aspect = () => 0.8;
    r._get_page_visible_rect = () => ({ x: 0, y: 0, w: 800, h: 1000 });
    r._init_page_tiles = (i) => {
        const preloading = r._dr_preloading_annotation === true;
        if (preloading) stats.builds++; else stats.fullBuilds++;
        const pd = pages[i];
        pd.tile_renderer = {
            tileInfos: Array.from({ length: GRID_INFOS }, () => ({ canvas: null })),
            rebase_preload() { stats.rebases++; return true; },
            destroy() {},
        };
        pd._dr_annotation_preloaded = true;
        pd._dr_preload_grid_w = 800;
        pd._dr_preload_grid_h = 1000;
    };
    r._destroy_page_tiles = (i) => {
        stats.destroys++;
        const pd = pages[i];
        pd.tile_renderer?.destroy?.();
        pd.tile_renderer = null;
        pd._dr_annotation_preloaded = false;
    };
    const step = (center, dir) => {
        const pd = pages[center];
        // 与真实可见性扫描同序：先更新可见性，再收敛预加载窗口
        //（可见页不会被让路释放，进入时直接复用已有骨架）。
        pd.is_visible = true;
        r._dr_preload_near_annotation_layers(center, dir);
        if (pd._dr_annotation_preloaded && pd.tile_renderer) {
            stats.entryReuse++;
            stats.avoided += FULL - REUSE;
            stats.entryWork += REUSE;
            pd._dr_annotation_preloaded = false;
            r._dr_annotation_preload_set.delete(center);
            r._dr_preload_epoch++;
            r._destroy_page_tiles(center);   // 快速滑过：离场即销毁（有内容的骨架不进池）
        } else if (!pd.is_tiles_initialized) {
            stats.entryFull++;
            stats.entryWork += FULL;
            pd.is_tiles_initialized = true;
            r._init_page_tiles(center);      // 完整初始化（不是预加载路径）
            r._destroy_page_tiles(center);
        }
        pd.is_visible = false;
        pd.is_tiles_initialized = false;      // 快速滑过：离场即卸载
        const mem = ((r._dr_annotation_preload_set?.size || 0) + (r._dr_preload_pool?.size || 0)) * GRID_BYTES;
        stats.peakMem = Math.max(stats.peakMem, mem);
        stats.preloadPeak = Math.max(stats.preloadPeak, r._dr_annotation_preload_set?.size || 0);
        stats.poolPeak = Math.max(stats.poolPeak, r._dr_preload_pool?.size || 0);
    };
    for (let c = 5; c <= 20; c++) step(c, 1);
    motion = true;
    for (let c = 19; c >= 16; c--) step(c, -1);   // 运动期：不收敛窗口
    motion = false;
    for (let c = 15; c >= 4; c--) step(c, -1);    // 方向反转：旧侧进池
    for (let c = 5; c <= 20; c++) step(c, 1);     // 再反转：池命中
    stats.setAtEnd = r._dr_annotation_preload_set?.size || 0;
    stats.poolAtEnd = r._dr_preload_pool?.size || 0;
    return stats;
}

function report_k3(a, b) {
    const GRID_BYTES = 88 * 48;
    console.log('\n── K3 · 批注层临近预加载（devAnnotationPreload 默认关） ──');
    const rows = [
        ['skeleton builds (speculative)', a.builds, b.builds],
        ['full init builds (entry path)', a.fullBuilds, b.fullBuilds],
        ['skeleton rebases / pool hits', a.rebases, b.rebases],
        ['entries with skeleton ready (reuse)', a.entryReuse, b.entryReuse],
        ['entries needing full init', a.entryFull, b.entryFull],
        ['entry-path work units (1 = full)', a.entryWork.toFixed(1), b.entryWork.toFixed(1)],
        ['entry-path work avoided', a.avoided.toFixed(1), b.avoided.toFixed(1)],
        ['peak skeleton memory', (a.peakMem / 1024).toFixed(1) + 'KB', (b.peakMem / 1024).toFixed(1) + 'KB'],
        ['peak preload set size', a.preloadPeak, b.preloadPeak],
        ['peak pool size', a.poolPeak, b.poolPeak],
        ['set / pool at end', a.setAtEnd + '/' + a.poolAtEnd, b.setAtEnd + '/' + b.poolAtEnd],
        ['skeletons destroyed (incl. shutdown)', a.destroys, b.destroys],
    ];
    for (const [m, x, y] of rows) console.log('  ' + m.padEnd(42) + ' A=' + String(x).padStart(10) + '   B=' + String(y).padStart(10));

    ok('K3 两臂走同一条滚动轨迹（进入次数相同）', a.entryFull + a.entryReuse === b.entryFull + b.entryReuse);
    ok('K3 两臂确实不同：A 建了预加载骨架、B 一个也没有', a.builds > 0 && b.builds === 0);
    ok('K3 A：预加载集合从未越过 ANNOTATION_PRELOAD_MAX', a.preloadPeak <= 3, String(a.preloadPeak));
    ok('K3 A：骨架池从未越过 ANNOTATION_PRELOAD_MAX', a.poolPeak <= 3, String(a.poolPeak));
    eq('K3 B：开关关闭时集合已清空', b.setAtEnd, 0);
    eq('K3 B：开关关闭时骨架池已清空', b.poolAtEnd, 0);
    ok('K3 A：进入路径的工作量低于 B（预加载确实提前付了成本）', a.entryWork < b.entryWork,
        a.entryWork.toFixed(1) + ' vs ' + b.entryWork.toFixed(1));

    const verdict = a.avoided > 0 && a.builds <= (a.entryReuse + a.entryFull) * 2 ? 'KEEP' : 'INVESTIGATE';
    decision('K3 批注层预加载', `进入路径少 ${a.avoided.toFixed(1)} 工作单元（A）`,
        `投机骨架 ${a.builds} 次、峰值 ${(a.peakMem / 1024).toFixed(1)}KB（A）`,
        verdict, verdict === 'KEEP'
            ? '预加载把 ' + a.entryReuse + ' 次进入的建层工作挪到空闲期，投机建造量可控'
            : '投机建造 ' + a.builds + ' 次只换来 ' + a.entryReuse + ' 次复用，需权衡');
}

/* ═══════════════════════ K4 · 离场留档 reach 策略 ═══════════════════════ */
async function run_k4(arm) {
    reset_env(); READBACKS.n = 0;
    const W = 320, H = 452, PAGE_BYTES = W * H * 4;
    const stats = { archives: 0, readbacks: 0, returnHits: 0, returnMisses: 0, peakBytes: 0, maxEntries: 0 };
    const r = make_reader();
    const pages = Array.from({ length: 40 }, (_, i) => make_page(i));
    r.page_manager = { pages_list: pages, current_index: 0 };
    r._bitmap_cache_max_bytes = PAGE_BYTES * 6;
    r._bitmap_cache_max_entries = 6;
    r._bitmap_l2_max_bytes = 0;
    r._dr_renders_paused = () => false;
    r._dr_flip_anim_timer = null;
    let archive;
    if (arm === 'B') {
        archive = () => {};
    } else if (arm === 'C') {
        // 臂 C 的源码补丁只存在于内存字符串：从快照取出真实方法，把「按页距」换成
        // 「按剩余容量」（装不下就不回读）。快照本身不写任何文件。
        const src = extract_reader_method('_archive_page_bitmap', SNAPSHOT);
        const reachBlock = `        {
            const anchor = this.active_page_index >= 0 ? this.active_page_index : page_index;
            const reach = Math.min(this._bitmap_cache_max_entries || 1,
                Math.floor((this._bitmap_cache_max_bytes || 0) / Math.max(1, w * h * 4)));
            // reach = 0：单页位图就超过整个缓存预算，留档后必然被下一次 put 驱逐
            // （极低配置 / 8K 整页）。同步 GPU 回读不白付。
            if (reach < 1) return;
            if (Math.abs(page_index - anchor) > reach) return;
        }`;
        const capacityBlock = `        {
            // 臂 C：按剩余容量而不是页距设限——装不下就不付同步回读。
            if (this._page_bitmap_cache.size >= (this._bitmap_cache_max_entries || 0)) return;
            if (this._bitmap_cache_bytes + w * h * 4 > (this._bitmap_cache_max_bytes || 0)) return;
        }`;
        if (!src.includes(reachBlock)) throw new Error('K4 臂 C：reach 判据锚点未找到（源码已移动，probe 必须跟着改）');
        const patched = src.replace(reachBlock, capacityBlock);
        const factory = new Function('createImageBitmap',
            'const o = { ' + patched.trim() + ' }; return o._archive_page_bitmap;');
        const fn = factory(createImageBitmapMock);
        archive = (i) => fn.call(r, i);
    } else {
        archive = (i) => r._archive_page_bitmap(i);
    }
    const origPut = r._bitmap_cache_put.bind(r);
    r._bitmap_cache_put = (...args) => {
        stats.archives++;
        return origPut(...args);
    };
    let seq = 0;
    const show = (i) => {
        r.active_page_index = i;
        pages[i].is_visible = true;
        const c = new CanvasMock(); c._w = W; c._h = H;
        pages[i].pdf_canvas = c;
        pages[i].pdf_render_css_width = W;
        pages[i].pdf_render_dpr = 1;
        pages[i].pdf_render_seq = ++seq;
    };
    for (let i = 0; i < 30; i++) {
        show(i);
        if (i > 0) {
            pages[i - 1].is_visible = false; archive(i - 1);
        }
        await flush();
        stats.peakBytes = Math.max(stats.peakBytes, r._bitmap_cache_bytes || 0);
        stats.maxEntries = Math.max(stats.maxEntries, r._page_bitmap_cache.size);
    }
    if (process.env.DBG_K4) console.error('K4 forward end L1=', [...r._page_bitmap_cache.keys()].join(','), 'bytes=', r._bitmap_cache_bytes);
    for (let i = 29; i >= 0; i--) {
        const hit = r._bitmap_cache_get(i, W, 1);
        if (hit) stats.returnHits++;
        else {
            // 回访页重新栅格化后直接上屏：可见页不写位图缓存，L1 不被扰动。
            stats.returnMisses++;
        }
        stats.peakBytes = Math.max(stats.peakBytes, r._bitmap_cache_bytes || 0);
    }
    stats.readbacks = READBACKS.n;
    return stats;
}

function report_k4(a, b, c) {
    const PAGE_BYTES = 320 * 452 * 4;
    console.log('\n── K4 · 离场留档 reach 策略（A=现行按页距 / B=不留档 / C=按剩余容量） ──');
    const rows = [
        ['archives performed', a.archives, b.archives, c.archives],
        ['GPU readbacks (createImageBitmap)', a.readbacks, b.readbacks, c.readbacks],
        ['L1 hits on return', a.returnHits, b.returnHits, c.returnHits],
        ['re-rasterizations on return', a.returnMisses, b.returnMisses, c.returnMisses],
        ['peak L1 bytes', mb(a.peakBytes), mb(b.peakBytes), mb(c.peakBytes)],
        ['peak L1 entries', a.maxEntries, b.maxEntries, c.maxEntries],
    ];
    for (const [m, x, y, z] of rows) {
        console.log('  ' + m.padEnd(38) + ' A=' + String(x).padStart(8) + '  B=' + String(y).padStart(8) + '  C=' + String(z).padStart(8));
    }
    ok('K4 三臂同一轨迹', a.returnMisses + a.returnHits === b.returnMisses + b.returnHits &&
        b.returnMisses + b.returnHits === c.returnMisses + c.returnHits);
    ok('K4 臂确实不同：A/C 有回读，B 没有', a.readbacks > 0 && c.readbacks > 0 && b.readbacks === 0);
    ok('K4 留档确实带来回访命中：A/C 命中多于 B', a.returnHits > b.returnHits && c.returnHits > b.returnHits);
    ok('K4 所有臂：L1 从未越过预算',
        a.peakBytes <= PAGE_BYTES * 6 && b.peakBytes <= PAGE_BYTES * 6 && c.peakBytes <= PAGE_BYTES * 6);
    ok('K4 所有臂：L1 条目从未越过上限',
        a.maxEntries <= 6 && b.maxEntries <= 6 && c.maxEntries <= 6);

    const verdict = (a.returnHits === c.returnHits && a.readbacks > c.readbacks * 2) ? 'INVESTIGATE' : 'KEEP';
    decision('K4 离场留档 reach', `回访命中 A=${a.returnHits} / C=${c.returnHits}（B=${b.returnHits} 基准）`,
        `GPU 回读 A=${a.readbacks} / C=${c.readbacks}`,
        verdict, verdict === 'INVESTIGATE'
            ? '同样命中下现行策略多付 ' + (a.readbacks - c.readbacks) + ' 次同步回读，按容量设限更省'
            : '留档换到了回访命中，回读量没有明显浪费');
    // reach 距离判据本身：本轨迹里 A 与 C 逐项相等，说明容量判据先截断，
    // reach 没有测出独立收益。不能据此判删（它的独特场景是页距 > reach），
    // 但也说明它目前只是防御性代码。
    decision('K4b reach 距离判据', `A−C 命中差 ${a.returnHits - c.returnHits}、回读差 ${a.readbacks - c.readbacks}`,
        '0 常驻字节（一次比较）', 'INVESTIGATE',
        a.returnHits === c.returnHits && a.readbacks === c.readbacks
            ? '与纯容量判据完全等价：本轨迹未触发页距 > reach，需专门轨迹才能判定'
            : 'reach 与容量判据产生了不同的留档选择');
}

/* ═══════════════════════ K5 · 挂起提交上限 ═══════════════════════ */
class JobBitmap extends PixelBitmap {
    constructor(w, h) { super(w, h); this.disposition = null; }
    close() {
        if (!this.disposition) this.disposition = 'lost';
        super.close();
    }
}

function run_k5(arm) {
    reset_env();
    const stats = { discarded: 0, dropped: 0, committed: 0, peakHeld: 0, maxCount: 0, l1Puts: 0, lost: 0, blankFrames: 0 };
    const r = make_reader();
    const pages = Array.from({ length: 24 }, (_, i) => make_page(i, { is_visible: i % 4 === 0 }));
    r.page_manager = { pages_list: pages, current_index: 0 };
    r.active_page_index = 0;
    r._bitmap_cache_max_bytes = 96 * 1024 * 1024;
    r._bitmap_cache_max_entries = 8;
    r._bitmap_l2_max_bytes = 0;
    // 非手势态：上限只在非手势期执行（手势期刻意不封顶，见 _dr_defer_commit 注释）。
    r._dr_renders_paused = () => false;
    r._dr_schedule_deferred_flush = () => {};   // 探针里不跑回贴，语义不受影响
    const committed = new Set();
    r._pdf_commit_render_result = (i, pd, bm) => {
        stats.committed++; committed.add(i);
        bm.disposition = 'commit';
        pd.pdf_render_css_width = 512;
        pd._dr_commit_pending = false;
        return true;
    };
    if (arm === 'B') r._dr_enforce_deferred_cap = () => {};
    if (arm === 'C') {
        r._dr_deferred_cap_bytes = () => Math.max(8 * 1024 * 1024, r._bitmap_cache_max_bytes / 8);
        const src = extract_reader_method('_dr_enforce_deferred_cap', SNAPSHOT);
        const patched = src.replace('this._deferred_commits.size > 8', 'this._deferred_commits.size > 4');
        if (patched === src) throw new Error('K5 臂 C：条数上限锚点未找到');
        const factory = new Function('const o = { ' + patched.trim() + ' }; return o._dr_enforce_deferred_cap;');
        r._dr_enforce_deferred_cap = factory();
    }
    const origDiscard = r._dr_discard_commit_job.bind(r);
    r._dr_discard_commit_job = (job) => { stats.discarded++; origDiscard(job); };
    const origDrop = r._dr_drop_commit_job.bind(r);
    r._dr_drop_commit_job = (job) => { stats.dropped++; origDrop(job); };
    const origPut = r._bitmap_cache_put.bind(r);
    r._bitmap_cache_put = (...args) => { stats.l1Puts++; args[1].disposition = 'cache'; return origPut(...args); };
    const violations = [];
    const jobs = [];
    for (let i = 0; i < 16; i++) {
        const pd = pages[i];
        const big = i % 4 === 0;
        const w = big ? 2048 : 1024, h = big ? 2048 : 1024;
        const job = {
            page_index: i, page_data: pd, source: new JobBitmap(w, h), src_w: w, src_h: h,
            css_w: 512, target_dpr: 1, my_seq: pd.pdf_render_seq,
            is_prerender: i >= 12, cacheable: true, is_placeholder: false,
        };
        jobs.push(job);
        pd._dr_commit_pending = true;
        r._dr_defer_commit(job);
        const held = r._dr_deferred_commit_bytes();
        stats.peakHeld = Math.max(stats.peakHeld, held);
        stats.maxCount = Math.max(stats.maxCount, r._deferred_commits.size);
        if (arm !== 'B') {
            if (held > r._dr_deferred_cap_bytes() + 1) violations.push(`job ${i}: held ${mb(held)} > ${mb(r._dr_deferred_cap_bytes())}`);
            if (r._deferred_commits.size > (arm === 'C' ? 4 : 8)) violations.push(`job ${i}: entries ${r._deferred_commits.size}`);
        }
    }
    if (arm !== 'B') eq(`K5 ${arm}: 上限从未被越过（逐条检查）`, violations.length, 0, violations.join('; '));
    // 位图归宿：缓存（可复用）/ 上屏 / 丢失（close 且从未进任何一方）/ 仍在挂起表。
    for (const job of jobs) {
        if (!job.source.disposition) job.source.disposition = 'pending';
        if (job.source.disposition === 'lost') stats.lost++;
        else if (job.source.disposition === 'cache') stats.cached = (stats.cached || 0) + 1;
        else if (job.source.disposition === 'commit') stats.committedToScreen = (stats.committedToScreen || 0) + 1;
        else stats.pending = (stats.pending || 0) + 1;
    }
    for (let i = 0; i < 16; i++) {
        const pd = pages[i];
        if (!pd.is_visible || pd.pdf_render_css_width > 0) continue;
        const pending = r._deferred_commits.has(pd.index);
        if (!pending && !committed.has(pd.index)) stats.blankFrames++;
    }
    return stats;
}

function report_k5(a, b, c) {
    console.log('\n── K5 · 挂起提交上限（A=现行 8 条 / 字节 L1÷4，B=无上限，C=上限减半） ──');
    const rows = [
        ['discarded commits', a.discarded, b.discarded, c.discarded],
        ['dropped bitmaps (cross-doc)', a.dropped, b.dropped, c.dropped],
        ['force-committed blank visible', a.committed, b.committed, c.committed],
        ['bitmaps handed to L1', a.l1Puts, b.l1Puts, c.l1Puts],
        ['bitmaps cached / on-screen / lost / pending',
            `${a.cached || 0}/${a.committedToScreen || 0}/${a.lost}/${a.pending || 0}`,
            `${b.cached || 0}/${b.committedToScreen || 0}/${b.lost}/${b.pending || 0}`,
            `${c.cached || 0}/${c.committedToScreen || 0}/${c.lost}/${c.pending || 0}`],
        ['peak held bytes', mb(a.peakHeld), mb(b.peakHeld), mb(c.peakHeld)],
        ['peak held entries', a.maxCount, b.maxCount, c.maxCount],
        ['blank frames', a.blankFrames, b.blankFrames, c.blankFrames],
    ];
    for (const [m, x, y, z] of rows) {
        console.log('  ' + m.padEnd(38) + ' A=' + String(x).padStart(10) + '  B=' + String(y).padStart(10) + '  C=' + String(z).padStart(10));
    }
    ok('K5 三臂确实不同：无上限臂持有量高于上限臂', b.peakHeld > a.peakHeld && b.peakHeld > c.peakHeld,
        mb(b.peakHeld) + ' vs ' + mb(a.peakHeld) + ' / ' + mb(c.peakHeld));
    ok('K5 上限减半后持有量不高于现行上限', c.peakHeld <= a.peakHeld, mb(c.peakHeld) + ' vs ' + mb(a.peakHeld));
    eq('K5 所有臂：空白可见页没有变成空白帧', a.blankFrames + b.blankFrames + c.blankFrames, 0);

    const verdict = (a.lost + b.lost + c.lost) === 0 && a.blankFrames === 0 ? 'KEEP' : 'INVESTIGATE';
    const countInert = a.maxCount <= 4 && c.maxCount <= 4;
    decision('K5 挂起提交上限', `有上限峰值 ${mb(a.peakHeld)} vs 无上限 ${mb(b.peakHeld)}`,
        `丢弃 A=${a.discarded} / C=${c.discarded}，丢失位图 ${a.lost + b.lost + c.lost}`,
        verdict, verdict === 'KEEP'
            ? '上限把持有量压住，被丢的位图全部按归属进了缓存、无空白帧'
                + (countInert ? '；字节上限先到，条数上限 8 在本轨迹是惰性的' : '')
            : '上限丢弃造成了位图丢失或空白帧');
}

/* ═══════════════════════ K6 · 显示画布池字节上限 ═══════════════════════ */
function run_k6(arm) {
    reset_env();
    const W = 2048, H = 2896;   // 23.7MB/页：4K 档整页量级
    const stats = { freshAllocs: 0, acquires: 0, allocs: 0, allocPixels: 0, peakPool: 0, retainedPool: 0 };
    const r = make_reader();
    r._display_canvas_pool = [];
    r._display_canvas_pool_bytes = 0;
    r._display_canvas_spill = [];
    r._display_canvas_spill_max_bytes = 0;   // 隔离 K6：冷备不参与
    r._display_canvas_pool_max_count = 4;
    r._display_canvas_pool_max_bytes = arm === 'A' ? 48 * 1024 * 1024
        : arm === 'C' ? 96 * 1024 * 1024 : 0;
    const full_canvas = () => { const c = new CanvasMock(); c._w = W; c._h = H; return c; };
    const sample = () => { stats.peakPool = Math.max(stats.peakPool, r._display_canvas_pool_bytes || 0); };
    // 60 页滚动：每步 1 页进出，每 5 步一次 3 页 burst。
    for (let step = 0; stats.acquires < 60; step++) {
        const n = Math.min(step % 5 === 0 ? 3 : 1, 60 - stats.acquires);
        for (let k = 0; k < n; k++) { r._release_display_canvas(full_canvas()); sample(); }
        for (let k = 0; k < n; k++) {
            const before = ENV.allocCount;
            r._acquire_display_canvas(W, H);
            stats.acquires++;
            if (ENV.allocCount > before) stats.freshAllocs++;
            sample();
        }
    }
    stats.allocs = ENV.allocCount;
    stats.allocPixels = ENV.allocPixels;
    stats.retainedPool = r._display_canvas_pool_bytes || 0;
    return stats;
}

function report_k6(a, b, c) {
    const MB = 1024 * 1024;
    console.log('\n── K6 · 显示画布池字节上限（A=档位 48MB/4，B=0 不池化，C=2x 96MB/4） ──');
    const rows = [
        ['canvas acquires', a.acquires, b.acquires, c.acquires],
        ['acquires that had to allocate', a.freshAllocs, b.freshAllocs, c.freshAllocs],
        ['backing-store allocation events', a.allocs, b.allocs, c.allocs],
        ['allocation time proxy (px)', a.allocPixels, b.allocPixels, c.allocPixels],
        ['peak pooled bytes', mb(a.peakPool), mb(b.peakPool), mb(c.peakPool)],
        ['retained at end', mb(a.retainedPool), mb(b.retainedPool), mb(c.retainedPool)],
    ];
    for (const [m, x, y, z] of rows) {
        console.log('  ' + m.padEnd(38) + ' A=' + String(x).padStart(12) + '  B=' + String(y).padStart(12) + '  C=' + String(z).padStart(12));
    }
    ok('K6 三臂同一轨迹', a.acquires === b.acquires && b.acquires === c.acquires);
    ok('K6 池化确实减少分配：A 少于 B', a.freshAllocs < b.freshAllocs, a.freshAllocs + ' vs ' + b.freshAllocs);
    ok('K6 2x 上限确实多留画布：C 不多于 A', c.freshAllocs <= a.freshAllocs, c.freshAllocs + ' vs ' + a.freshAllocs);
    ok('K6 A：池字节从未越过 48MB', a.peakPool <= 48 * MB, mb(a.peakPool));
    ok('K6 B：不池化时池字节恒为 0', b.peakPool === 0);
    ok('K6 C：池字节从未越过 96MB', c.peakPool <= 96 * MB, mb(c.peakPool));

    const verdict = a.freshAllocs < b.freshAllocs
        ? (c.freshAllocs < a.freshAllocs ? 'INVESTIGATE' : 'KEEP')
        : 'REMOVE-CANDIDATE';
    decision('K6 显示画布池字节上限', `避免 ${b.freshAllocs - a.freshAllocs} 次分配（A vs B），2x 再多 ${a.freshAllocs - c.freshAllocs}`,
        `常驻峰值 ${mb(a.peakPool)}（A）/ ${mb(c.peakPool)}（C）`, verdict,
        verdict === 'KEEP' ? '现行上限已吃掉大部分可复用画布，2x 收益很小'
            : verdict === 'INVESTIGATE' ? '现行上限已避免 ' + (b.freshAllocs - a.freshAllocs) + '/' + b.freshAllocs
                + ' 次分配；2x 只再省 ' + (a.freshAllocs - c.freshAllocs) + ' 次、峰值多 '
                + mb(c.peakPool - a.peakPool) + '，是调参问题'
                : '池化没有减少分配');
}

/* ═══════════════════════ 4. 执行 + 决策表 ═══════════════════════ */
const t0 = Date.now();
const k1a = await run_k1('A'), k1b = await run_k1('B');
report_k1(k1a, k1b);
const k2a = run_k2('A'), k2b = run_k2('B');
report_k2(k2a, k2b);
const k3a = run_k3('A'), k3b = run_k3('B');
report_k3(k3a, k3b);
const k4a = await run_k4('A'), k4b = await run_k4('B'), k4c = await run_k4('C');
report_k4(k4a, k4b, k4c);
const k5a = run_k5('A'), k5b = run_k5('B'), k5c = run_k5('C');
report_k5(k5a, k5b, k5c);
const k6a = run_k6('A'), k6b = run_k6('B'), k6c = run_k6('C');
report_k6(k6a, k6b, k6c);

console.log('\n════════════════════ 决策表（probe 不断言赢家） ════════════════════');
console.log('| mechanism | benefit deltas | cost deltas | verdict |');
console.log('|---|---|---|---|');
for (const d of DECISIONS) {
    console.log(`| ${d.mech} | ${d.benefit} | ${d.cost} | **${d.verdict}** · ${d.reason} |`);
}

console.log(`\n${pass} passed, ${fail} failed  (${((Date.now() - t0) / 1000).toFixed(1)}s, snapshot ${SNAPSHOT})`);
if (fail) {
    console.log('failed structural checks:');
    for (const f of failures) console.log('  - ' + f);
}
process.exitCode = fail ? 1 : 0;
