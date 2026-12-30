/**
 * cache-scroll-redundancy.mjs —— 快滑期间缓存/画布冗余工作的**执行型缺陷探针**
 *
 * 这不是回归守卫，而是「先量出来」的探针：每条 CLAIM 断言的是**正确行为**
 * （期望值），在当前代码上真实存在的缺陷会让断言失败，于是输出
 *   CLAIM <id> <name> | measured=… expected=… | CONFIRMED
 * CONFIRMED = 缺陷被实测确认（断言失败）；NOT-CONFIRMED = 该说法不成立
 * （当前代码已经满足期望）。
 *
 * 铁律：所有被测逻辑都从真实源码里抠出来执行（_reader-source.mjs 的
 * extract_reader_method / 真实 OverlayManager / 真实 ResolutionController），
 * 探针里不复制任何一份实现。mock 只提供画布、位图、DOM 这些宿主对象。
 *
 * 页尺寸取自源码注释（不是本探针自创）：
 *   1080p 页 ≈ 1888×2670 ≈ 20 MB；4K 页 ≈ 3808×5389 ≈ 78 MiB。
 *
 * 用法：node tests/cache-scroll-redundancy.mjs
 * 退出码：任一断言失败即非零（当前代码上正是预期结果）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_reader_source, extract_reader_method } from './_reader-source.mjs';

const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);

const MIB = 1024 * 1024;
// 源码注释里的参考页尺寸
const PAGE_1080 = { w: 1888, h: 2670 };   // ≈ 20 MB
const PAGE_4K = { w: 3808, h: 5389 };     // ≈ 78 MiB

/* ══════════════════════════════════════════════════════════════════════
 * 汇总 / 输出
 * ══════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const claims = [];
function check(cond) {
    if (cond) pass++; else fail++;
    return !!cond;
}
/**
 * @param {string} id
 * @param {string} name
 * @param {string} measured
 * @param {string} expected
 * @param {boolean} ok - 是否满足正确行为
 */
function claim(id, name, measured, expected, ok) {
    claims.push({ id, name, measured, expected, confirmed: !ok });
    console.log(`CLAIM ${id} ${name} | measured=${measured} expected=${expected} | ${ok ? 'NOT-CONFIRMED' : 'CONFIRMED'}`);
}

/* ══════════════════════════════════════════════════════════════════════
 * 通用工具
 * ══════════════════════════════════════════════════════════════════════ */

/** 任何 await 都必须带超时：永不 settle 的 promise 会让事件循环空转、Node 以 0 退出。 */
function with_timeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout: ${label} (${ms}ms)`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
/** 排空微任务 + 一个宏任务（异步回调落地）。 */
function settle(label = 'settle') {
    return with_timeout(new Promise((r) => setTimeout(r, 0)), 2000, label);
}

/** 源码里全部列 0 声明的数字常量（名字 → 值），用于给抠出的方法补上它引用的模块级常量。 */
function module_numeric_consts() {
    const out = {};
    const re = /(?:^|\n)(?:export )?const ([A-Z0-9_]+) = ([^;]+);/g;
    let m;
    while ((m = re.exec(RAW))) {
        const expr = m[2].trim();
        if (!/^[0-9\s*+().\/-]+$/.test(expr)) continue;
        out[m[1]] = Number(new Function('"use strict"; return (' + expr + ');')());
    }
    return out;
}

/**
 * 把真实方法（按名字从拼接源码里抠出）装进一个对象字面量并执行。
 * 方法体引用的模块级数字常量按名字从源码解析后注入（不手抄常量值）。
 */
function load_methods(names, globals = {}) {
    const parts = names.map((n) => extract_reader_method(n));
    const text = parts.join('\n');
    const consts = module_numeric_consts();
    const prelude = Object.keys(consts)
        .filter((n) => new RegExp('\\b' + n + '\\b').test(text))
        .map((n) => `const ${n} = ${consts[n]};`)
        .join('\n');
    const fn = new Function(
        'window', 'document', 'performance', 'createImageBitmap', 'OffscreenCanvas', 'console',
        `${prelude}\nreturn ({${parts.join(',\n')}});`
    );
    return fn(
        globals.window, globals.document, globals.performance,
        globals.createImageBitmap, globals.OffscreenCanvas, globals.console || console
    );
}

/** 计数的画布 mock：width/height 赋值、fillRect 抹除都记账。 */
function make_canvas(w = 0, h = 0) {
    let _w = w, _h = h;
    const stats = { widthWrites: 0, heightWrites: 0, fillRects: [] };
    const ctx = {
        setTransform() {}, drawImage() {}, save() {}, restore() {},
        clearRect() {},
        fillRect(x, y, fw, fh) { stats.fillRects.push([x, y, fw, fh]); },
    };
    const canvas = {
        __pooled: false, parentNode: null, style: {}, className: '',
        stats,
        getContext() { return ctx; },
        removeChild() {},
        getBoundingClientRect() {
            return { left: 0, top: 0, right: _w, bottom: _h, width: _w, height: _h };
        },
        get width() { return _w; },
        set width(v) { stats.widthWrites++; _w = v; },
        get height() { return _h; },
        set height(v) { stats.heightWrites++; _h = v; },
    };
    return canvas;
}

/** 计数的位图 mock：close 只有第一次生效。 */
function make_bitmap(w, h, tag = '') {
    const b = {
        width: w, height: h, tag, closed: false, closeCount: 0,
        close() {
            if (b.closed) return;
            b.closed = true;
            b.closeCount++;
            b.width = 0;
            b.height = 0;
        },
    };
    return b;
}

/** 加载真实 OverlayManager（不复制实现）。 */
function load_overlay_manager(windowMock = {}) {
    const OM_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/overlay-manager.js'), 'utf8');
    const documentMock = {
        createElement: () => make_canvas(),
        addEventListener() {}, body: { appendChild() {} }, activeElement: null,
    };
    return new Function('window', 'document', 'console',
        OM_SRC + '\nreturn OverlayManager;')(windowMock, documentMock, console);
}

/* ══════════════════════════════════════════════════════════════════════
 * C1. 4K 下显示画布池结构性失效：释放一块整页画布会把更小的池化画布一起清掉
 *
 * 代码位置：cache.js:250-323（先 push，再按 smallest() 淘汰；冷备关闭时
 * width=0），balanced 池上限 48MB（constants.js:282-284）。
 * 期望：池里已有 0.5x（≈19.5MB）时释放一块 4K 整页（≈78MB），0.5x 应当留下
 * （整页那块自己超预算，该被拒/进冷备，而不是把池清空）。
 * ══════════════════════════════════════════════════════════════════════ */
function probe_c1() {
    const inst = load_methods(['_release_display_canvas', '_spill_display_canvas']);
    inst._display_canvas_pool = [];
    inst._display_canvas_pool_bytes = 0;
    inst._display_canvas_pool_max_bytes = 48 * MIB;   // constants.js balanced
    inst._display_canvas_pool_max_count = 4;
    inst._display_canvas_spill = [];
    inst._display_canvas_spill_max_bytes = 0;          // 开发者冷备开关默认关闭

    const half = make_canvas(1904, 2695);              // 4K 的 0.5x ≈ 19.5MB
    inst._release_display_canvas(half);
    const pooledBefore = inst._display_canvas_pool.length;
    const full = make_canvas(PAGE_4K.w, PAGE_4K.h);    // 4K 整页 ≈ 78MiB
    inst._release_display_canvas(full);

    const measured = `poolBefore=${pooledBefore},poolAfter=${inst._display_canvas_pool.length}`
        + `,halfW=${half.width},fullW=${full.width},poolBytes=${inst._display_canvas_pool_bytes}`;
    const ok = check(pooledBefore === 1 && inst._display_canvas_pool.length >= 1 && half.width === 1904);
    claim('C1', '4k-pool-eviction-wipes-smaller-canvases', measured,
        'poolAfter>=1,halfW=1904 (整页超预算不得清空池)', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C2. 超预算位图先插入再被驱逐，顺带毁掉整个缓存
 *
 * 代码位置：cache.js:405-419（set 后才 _bitmap_cache_evict）、592-602
 * （第二轮连可见页/刚插入的也驱逐）。
 * 期望：镜像 _bitmap_l2_put（cache.js:775）的准入判断——单条超预算就当场
 * 拒绝并 close，已有 3 条（含一条可见页）原样保留。
 * 与 framebuffer-stress-8k-reader.mjs:1068-1076 钉住的既有结果一致：
 * 大位图最终不在表里、且已被 close。
 * ══════════════════════════════════════════════════════════════════════ */
function probe_c2() {
    const inst = load_methods(
        ['_bitmap_cache_put', '_bitmap_cache_evict', '_bitmap_cache_delete'],
        { performance: { now: () => 1000 } });
    inst._page_bitmap_cache = new Map();
    inst._bitmap_cache_bytes = 0;
    inst._bitmap_cache_max_bytes = 96 * MIB;           // balanced L1
    inst._bitmap_cache_max_entries = 8;
    inst.active_page_index = 0;
    inst.page_manager = {
        pages_list: Array.from({ length: 4 }, (_, i) => ({ index: i, is_visible: i === 0 })),
    };
    inst._bitmap_l2_max_bytes = 0;
    inst._bitmap_l2_capture = () => {};
    inst._canvas_budget_last_at = 1000;                // 跳过 1s 节流的像素预算
    inst._check_texture_pressure = undefined;

    for (const i of [0, 1, 2]) {
        inst._bitmap_cache_put(i, make_bitmap(1000, 1000), 800, 1, 1000, 1000, false, true);
    }
    const seeded = inst._page_bitmap_cache.size;
    const big = make_bitmap(5000, 6000);               // 114.4 MiB > 96 MiB
    inst._bitmap_cache_put(3, big, 800, 1, 5000, 6000, false, true);

    const survivors = [0, 1, 2].filter((i) => inst._page_bitmap_cache.has(i)).length;
    const bigRejected = !inst._page_bitmap_cache.has(3) && big.closed === true;
    const measured = `seeded=${seeded},survivors=${survivors}/3,bigRejected=${bigRejected}`
        + `,cacheBytes=${inst._bitmap_cache_bytes}`;
    const ok = check(seeded === 3 && survivors === 3 && bigRejected);
    claim('C2', 'over-budget-put-destroys-whole-cache', measured,
        'survivors=3/3,bigRejected=true', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C3. 留档回读超过容量：reach 是「距离」不是「容量」
 *
 * 代码位置：cache.js:983-991（reach 判据只看 |page-anchor|）、1001-1008
 * （异步回调无条件 put）。
 * 期望：1080p 下缓存刚好装 4 页（reach 4），一次隐藏 9 页最多回读 4 次，
 * 且先回读离活动页最近的页。
 * ══════════════════════════════════════════════════════════════════════ */
async function probe_c3() {
    const readbacks = [];
    const inst = load_methods(
        ['_archive_page_bitmap', '_bitmap_cache_put', '_bitmap_cache_evict',
            '_bitmap_cache_delete', '_bitmap_cache_peek'],
        {
            performance: { now: () => 1000 },
            createImageBitmap: (src) => {
                readbacks.push(src.page_index);
                return Promise.resolve(make_bitmap(src.width, src.height));
            },
        });
    const pageBytes = PAGE_1080.w * PAGE_1080.h * 4;
    inst._bitmap_cache_max_entries = 4;
    inst._bitmap_cache_max_bytes = 4 * pageBytes;      // 恰好装 4 页
    inst._page_bitmap_cache = new Map();
    inst._bitmap_cache_bytes = 0;
    inst._bitmap_l2_max_bytes = 0;
    inst._bitmap_l2_capture = () => {};
    inst._canvas_budget_last_at = 1000;
    inst._check_texture_pressure = undefined;
    inst.active_page_index = 5;
    inst._dr_flip_anim_timer = null;
    inst._dr_renders_paused = () => false;
    inst.page_manager = { pages_list: [] };
    for (let i = 0; i < 10; i++) {
        const canvas = make_canvas(PAGE_1080.w, PAGE_1080.h);
        canvas.page_index = i;
        inst.page_manager.pages_list[i] = {
            index: i, is_visible: false, pdf_render_seq: 7,
            pdf_render_css_width: 1000, pdf_render_dpr: 1, pdf_canvas: canvas,
        };
    }
    // 同一批：连续隐藏 9 页，回调尚未落地
    for (let i = 1; i <= 9; i++) inst._archive_page_bitmap(i);
    await settle('c3 readbacks');

    const n = readbacks.length;
    const dists = readbacks.map((i) => Math.abs(i - 5));
    const nearestFirst = dists.every((d, k) => k === 0 || d >= dists[k - 1]);
    const measured = `readbacks=${n},order=${readbacks.join(',')},nearestFirst=${nearestFirst}`;
    const ok = check(n <= 4 && nearestFirst);
    claim('C3', 'archive-readbacks-exceed-capacity', measured,
        'readbacks<=4,nearestFirst=true', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C4. 亚 1x（运动期降密度）留档被当作一等 L1 条目
 *
 * 代码位置：cache.js:410（placeholder: is_placeholder || dpr <= 0.5）vs
 * cache.js:676（L2 明确拒绝 dpr < 1）。
 * 期望：0.75x 的留档要么标 placeholder=true，要么根本不留档；
 * 另外按目标 1.0 精确取用时必须 miss（参数不匹配）。
 * ══════════════════════════════════════════════════════════════════════ */
async function probe_c4() {
    const inst = load_methods(
        ['_archive_page_bitmap', '_bitmap_cache_put', '_bitmap_cache_evict',
            '_bitmap_cache_delete', '_bitmap_cache_peek', '_bitmap_cache_get'],
        {
            performance: { now: () => 1000 },
            createImageBitmap: (src) => Promise.resolve(make_bitmap(src.width, src.height)),
        });
    inst._bitmap_cache_max_entries = 8;
    inst._bitmap_cache_max_bytes = 128 * MIB;
    inst._page_bitmap_cache = new Map();
    inst._bitmap_cache_bytes = 0;
    inst._bitmap_l2_max_bytes = 0;
    inst._bitmap_l2_capture = () => {};
    inst._canvas_budget_last_at = 1000;
    inst._check_texture_pressure = undefined;
    inst.active_page_index = 0;
    inst._dr_flip_anim_timer = null;
    inst._dr_renders_paused = () => false;
    const pd = {
        index: 0, is_visible: false, pdf_render_seq: 3,
        pdf_render_css_width: 800, pdf_render_dpr: 0.75,
        pdf_canvas: make_canvas(1200, 1700),
    };
    inst.page_manager = { pages_list: [pd] };
    inst._archive_page_bitmap(0);
    await settle('c4 readback');

    const entry = inst._page_bitmap_cache.get(0);
    const exactAt1 = inst._bitmap_cache_get(0, 800, 1);
    const placeholderOk = !entry || entry.placeholder === true;
    const measured = `archived=${!!entry},placeholder=${entry ? entry.placeholder : 'n/a'}`
        + `,dpr=${entry ? entry.dpr : 'n/a'},exactGetAt1=${exactAt1 === null ? 'miss' : 'hit'}`;
    const ok = check(placeholderOk && exactAt1 === null);
    claim('C4', 'sub-1x-archive-stored-first-class', measured,
        'placeholder=true-or-not-archived,exactGetAt1=miss', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C5. 池化显示画布在取用时就被抹一遍，即使调用方同一任务内立刻重画
 *
 * 代码位置：cache.js:148-157、175（_acquire_display_canvas 无条件
 * _wipe_display_canvas）；render.js:1789-1808 换入池化画布后，1210-1221
 * 在同一个任务里 drawImage 覆盖整张画布。
 * 期望：这条路径上的 fillRect 抹除次数为 0（drawImage 是不透明全幅覆盖）。
 * ══════════════════════════════════════════════════════════════════════ */
function probe_c5() {
    const fresh = make_canvas(800, 600);
    const inst = load_methods(
        ['_dr_swap_display_canvas', '_acquire_display_canvas', '_wipe_display_canvas',
            '_release_display_canvas', '_spill_display_canvas'],
        { document: { createElement: () => make_canvas() } });
    inst._display_canvas_pool = [fresh];
    inst._display_canvas_pool_bytes = 800 * 600 * 4;
    inst._display_canvas_pool_max_bytes = 48 * MIB;
    inst._display_canvas_pool_max_count = 4;
    inst._display_canvas_spill = [];
    inst._display_canvas_spill_max_bytes = 0;

    const old = make_canvas(400, 300);
    old.style.width = '100%';
    old.style.height = '100%';
    const pd = { pdf_canvas: old, page_element: { prepend() {} }, _dr_canvas_painted: true };
    const out = inst._dr_swap_display_canvas(pd, 800, 600);
    // 调用方同一任务内的同步重画（render.js:1210-1221 的 drawImage）
    out.getContext('2d', { alpha: false }).drawImage({ width: 800, height: 600 }, 0, 0);

    const wipes = fresh.stats.fillRects.length;
    const switched = out === fresh;
    const measured = `switchedToPooled=${switched},wipes=${wipes}`;
    const ok = check(switched && wipes === 0);
    claim('C5', 'pooled-canvas-wiped-before-sync-repaint', measured,
        'switchedToPooled=true,wipes=0', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C6. 活动页与缩放都没变，每个滚轮帧仍然让 overlay 变换失效
 *
 * 代码位置：motion.js:343-345（每帧 _update_overlay_size）→
 * layout.js:840-842（只是 invalidate_transform）→
 * overlay-manager.js:141-156（清掉锚点/自身矩形缓存）→ 465-472
 * （下一帧 sync_transform 重读 getBoundingClientRect）。
 * 期望：10 帧、页与 scale 不变 → 0 次失效、0 次矩形读取。
 * ══════════════════════════════════════════════════════════════════════ */
function probe_c6() {
    const OverlayManager = load_overlay_manager();
    let anchorReads = 0, selfReads = 0;
    const canvas = make_canvas(100, 100);
    canvas.getBoundingClientRect = () => {
        selfReads++;
        return { left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 };
    };
    const ctx = {
        setTransform() {}, save() {}, restore() {}, drawImage() {}, clearRect() {},
        imageSmoothingEnabled: false,
    };
    const res = {
        calc_overlay_dpr: () => 1,
        clamp_overlay_dpr: (d) => d,
        overlay_pixel_budget: () => Infinity,
        MAX_CANVAS_SIDE: 16384,
    };
    const ov = new OverlayManager({ resolution: res });
    ov.attach(canvas, ctx, 1920, 1080);
    ov.set_rect_anchor({
        get_rect: () => { anchorReads++; return { left: 10, top: 20 }; },
        get_scale: () => 1,
    });
    ov.sync_transform();                   // 预热缓存
    anchorReads = 0; selfReads = 0;

    // 真实 _update_overlay_size（layout.js:840-842）
    const holder = new Function('return ({' + extract_reader_method('_update_overlay_size') + '});')();
    holder.batch_draw = { overlay: ov };

    let invalidations = 0;
    for (let frame = 0; frame < 10; frame++) {
        holder._update_overlay_size(0);   // 与 motion.js:344 同一路径
        if (ov._transformScale === 0 && ov._anchorOrigin === null) invalidations++;
        ov.sync_transform();             // 同一帧的 flush 入口
    }
    const measured = `invalidations=${invalidations},anchorGetBoundingClientRect=${anchorReads}`
        + `,selfGetBoundingClientRect=${selfReads}`;
    const ok = check(invalidations === 0 && anchorReads === 0 && selfReads === 0);
    claim('C6', 'overlay-transform-invalidated-every-wheel-frame', measured,
        'invalidations=0,rectReads=0', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C7. _apply_geometry 对 DPR 夹两次，且无条件写两个画布维度
 *
 * 代码位置：overlay-manager.js:171-172 / 188-192（_calc_dpr 已夹过一次，
 * _apply_geometry 再夹一次）、235-237（第二次 clamp）、298-302（width 与
 * height 都无条件赋值）。
 * 期望：只有宽度变化的 resize → 1 次 clamp；只写变化的那一维（height 不写）。
 * ══════════════════════════════════════════════════════════════════════ */
function probe_c7() {
    // 真实 ResolutionController（DPR 的唯一事实来源）
    const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
    const windowMock = {
        DRAW_CONFIG: { baseDpr: 1, dprMin: 1, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true },
        devicePixelRatio: 1,
    };
    new Function('window', 'console', RC_SRC)(windowMock, console);
    const res = windowMock.ResolutionController;

    let clampCalls = 0;
    const realClamp = res._clamp_overlay_pixels.bind(res);
    res._clamp_overlay_pixels = function (...a) { clampCalls++; return realClamp(...a); };

    const OverlayManager = load_overlay_manager();
    const canvas = make_canvas();
    const ov = new OverlayManager({ resolution: res });
    ov.attach(canvas, canvas.getContext('2d'), 1000, 800);
    canvas.stats.widthWrites = 0;
    canvas.stats.heightWrites = 0;
    clampCalls = 0;

    ov.resize(1200, 800);                 // 只变宽

    const measured = `clampCalls=${clampCalls},widthWrites=${canvas.stats.widthWrites}`
        + `,heightWrites=${canvas.stats.heightWrites}`;
    const ok = check(clampCalls === 1 && canvas.stats.heightWrites === 0);
    claim('C7', 'double-dpr-clamp-and-unconditional-dim-writes', measured,
        'clampCalls=1,heightWrites=0', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C8. _enforce_live_page_canvas_cap 每次渲染派发都 O(N) 全表扫描
 *
 * 代码位置：render.js:415（每次 _render_pdf_page_direct 调一次）、
 * 950-975（for..of 全部页）。
 * 期望：工作量只与「持有画布的页」有关（集合化），与文档总页数无关。
 * 测量：同一状态（5 块在册画布、上限 4）分别在 400 页与 40 页文档上跑
 * 10 次派发，统计 pdf_canvas 读取次数。
 * ══════════════════════════════════════════════════════════════════════ */
function probe_c8() {
    const inst = load_methods(['_enforce_live_page_canvas_cap']);
    inst._dr_has_pending_commit = () => false;
    inst._dr_clear_display_bitmap = () => {};
    inst._release_display_canvas = () => {};

    const run = (pageCount) => {
        let reads = 0;
        const pages = [];
        for (let i = 0; i < pageCount; i++) {
            let c = i < 5 ? { width: 100, height: 100 } : null;
            const pd = { index: i, is_visible: false, pdf_render_promise: null };
            Object.defineProperty(pd, 'pdf_canvas', {
                get() { reads++; return c; },
                set(v) { c = v; },
            });
            pages.push(pd);
        }
        inst.page_manager = { pages_list: pages };
        inst.active_page_index = 2;
        inst._live_page_canvas_max = 4;
        reads = 0;
        for (let dispatch = 0; dispatch < 10; dispatch++) inst._enforce_live_page_canvas_cap();
        return reads;
    };
    const r400 = run(400);
    const r40 = run(40);
    const measured = `pageReads(400 pages)=${r400},pageReads(40 pages)=${r40},perDispatch=${r400 / 10}`;
    const ok = check(r400 === r40);
    claim('C8', 'live-canvas-cap-scans-all-pages-per-dispatch', measured,
        'pageReads 与文档总页数无关（集合化）', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C9. 异步留档回调能把位图插进「已经重新可见」的页
 *
 * 代码位置：cache.js:1001-1008（回调只校验文档/页身份与 seq，不查
 * is_visible）；提交路径则明确拒绝给可见页写缓存（render.js:1250-1264）。
 * 期望：回读期间页变可见 → 位图 close，且不插入缓存。
 * ══════════════════════════════════════════════════════════════════════ */
async function probe_c9() {
    let resolveRead;
    const deferred = new Promise((r) => { resolveRead = r; });
    const bm = make_bitmap(PAGE_1080.w, PAGE_1080.h);
    const inst = load_methods(
        ['_archive_page_bitmap', '_bitmap_cache_put', '_bitmap_cache_evict',
            '_bitmap_cache_delete', '_bitmap_cache_peek'],
        { performance: { now: () => 1000 }, createImageBitmap: () => deferred });
    inst._bitmap_cache_max_entries = 8;
    inst._bitmap_cache_max_bytes = 128 * MIB;
    inst._page_bitmap_cache = new Map();
    inst._bitmap_cache_bytes = 0;
    inst._bitmap_l2_max_bytes = 0;
    inst._bitmap_l2_capture = () => {};
    inst._canvas_budget_last_at = 1000;
    inst._check_texture_pressure = undefined;
    inst.active_page_index = 0;
    inst._dr_flip_anim_timer = null;
    inst._dr_renders_paused = () => false;
    const pd = {
        index: 0, is_visible: false, pdf_render_seq: 5,
        pdf_render_css_width: 1000, pdf_render_dpr: 1,
        pdf_canvas: make_canvas(PAGE_1080.w, PAGE_1080.h),
    };
    inst.page_manager = { pages_list: [pd] };

    inst._archive_page_bitmap(0);        // 回读在途
    pd.is_visible = true;                // 回读期间页重新可见
    resolveRead(bm);
    await with_timeout(deferred, 2000, 'c9 readback');
    await settle('c9 callback');

    const inserted = inst._page_bitmap_cache.has(0);
    const measured = `insertedWhileVisible=${inserted},bitmapClosed=${bm.closed}`;
    const ok = check(!inserted && bm.closed === true);
    claim('C9', 'archive-inserts-page-that-became-visible', measured,
        'insertedWhileVisible=false,bitmapClosed=true', ok);
}

/* ══════════════════════════════════════════════════════════════════════
 * C10. （仅 L2）_bitmap_l2_clear 把在途编码计数归零，第二份整页编码可在
 *      第一份仍存活时启动
 *
 * 代码位置：cache.js:641-646（clear 归零 _bitmap_l2_encoding）、690-691
 * （并发上限的判据）、892-894（解码侧同一模式）。
 * 期望：任何时刻至多 1 块在途编码画布。
 * ══════════════════════════════════════════════════════════════════════ */
async function probe_c10() {
    const encoders = [];
    const settleFns = [];
    class OffscreenCanvasMock {
        constructor(w, h) { this.width = w; this.height = h; encoders.push(this); }
        getContext() { return { setTransform() {}, drawImage() {} }; }
        convertToBlob() { return new Promise((r) => settleFns.push(() => r({ size: 100 }))); }
    }
    const inst = load_methods(
        ['_bitmap_l2_capture', '_bitmap_l2_clear'],
        {
            performance: { now: () => 1000 },
            OffscreenCanvas: OffscreenCanvasMock,
            createImageBitmap: async () => ({}),
        });
    inst.page_manager = {};
    inst._page_bitmap_l2 = new Map();
    inst._bitmap_l2_pending = new Map();
    inst._bitmap_l2_decoding = new Map();
    inst._bitmap_l2_decoding_bytes = new Map();
    inst._bitmap_l2_bytes = 0;
    inst._bitmap_l2_max_bytes = 48 * MIB;
    inst._bitmap_l2_epoch = 0;
    inst._bitmap_l2_encoding = 0;
    inst._bitmap_l2_encode_bytes = 0;
    inst._bitmap_l2_encode_token = null;
    inst._bitmap_l2_decode_cap_bytes = 0;
    inst._dr_flip_anim_timer = null;
    inst._dr_motion_active = () => false;
    inst._dr_renders_paused = () => false;
    inst._in_mount_window = () => true;
    inst._bitmap_l2_memory_pressured = () => false;
    inst._bitmap_l2_put = () => {};       // 不在本 claim 的考察范围
    inst._dr_pdf_canvas_reserve_slot = () => true;

    const entry = {
        bitmap: { width: 2000, height: 2800 },
        css_w: 1000, dpr: 1, placeholder: false, seen: true,
    };
    inst._bitmap_l2_capture(0, entry);
    const afterFirst = encoders.length;
    inst._bitmap_l2_clear();
    const encodingAfterClear = inst._bitmap_l2_encoding;
    inst._bitmap_l2_capture(0, entry);             // 第一份仍存活
    const activeEncodes = encoders.length;

    const measured = `activeEncodes=${activeEncodes},afterFirst=${afterFirst}`
        + `,encodingAfterClear=${encodingAfterClear}`;
    const ok = check(afterFirst === 1 && activeEncodes <= 1);
    claim('C10', 'l2-clear-resets-inflight-encode-limit', measured,
        'activeEncodes<=1', ok);

    // 收尾：让两份编码真正结束（旧令牌的 finally 应被钳制，不再断言）
    for (const s of settleFns) s();
    await settle('c10 encode 1');
    await settle('c10 encode 2');
}

/* ══════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════ */
async function main() {
    probe_c1();
    probe_c2();
    await probe_c3();
    await probe_c4();
    probe_c5();
    probe_c6();
    probe_c7();
    probe_c8();
    await probe_c9();
    await probe_c10();

    console.log('');
    console.log('==================== 汇总 ====================');
    const confirmed = claims.filter((c) => c.confirmed).length;
    console.log(`  断言通过 ${pass}，断言失败 ${fail}；CLAIM 确认缺陷 ${confirmed}/${claims.length}`);
    for (const c of claims) {
        console.log(`  ${c.id}  ${c.confirmed ? 'CONFIRMED ' : 'NOT-CONFIRMED'}  ${c.name}`);
    }
    if (fail) process.exitCode = 1;
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (30s)')), 30000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    console.log('FAIL  探针异常: ' + ((e && e.stack) || e));
    process.exitCode = 1;
}
