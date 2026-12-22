/**
 * sidebar-thumb-perf-probe.mjs —— 侧边栏缩略图的加权工作量探针（高清档）
 *
 * 口径与权重表完全沿用 sidebar-thumb-sharpness.mjs（以「一个目标像素」为 1 单位）：
 *  - render 2.0：worker 派发 = getPage + operator list + 矢量栅格化（每页 24~45ms）；
 *  - draw   1.0：一次带过滤的 drawImage，按目标像素；
 *  - canvas 1.0：backing store 每像素 4 字节，按像素面积；
 *  - encode 0.5：JPEG 编码按像素线性，常数远小于栅格化。
 *
 * 场景：40 页文档，侧边栏打开，用户来回滚动 5 遍（下→上→下→上→下）。
 * 缩略图 LRU 上限 30（DocumentReaderManager 构造默认值），每次进入窗口都按条目
 * 重建（虚拟列表在条目缓存上限之外的真实行为），所以同一页会被反复请进窗口。
 *
 * **基线不是另写一份旧逻辑**：它就是这条真实代码在
 * `_sidebar_thumb_archive().max_bytes = 0` 下的执行结果。预算为 0 时已编码 URL
 * 不保留，驱逐即撤销并复位条目，行为与改动前逐字节一致（见 sidebar.js 的
 * SIDEBAR_THUMB_ARCHIVE_* 注释）。两次运行只有这一个开关不同，场景、页序、
 * mock 完全相同。
 *
 * 同时钉住 A（高清档分辨率）：
 *  - 高清档 backing 宽 / 显示宽 ≥ 显示 DPR（DPR 1/2/3 三档）；
 *  - 不低于旧的 2x 超采样（DPR=1 时仍是 556）；
 *  - 普通档保持 1x；
 *  - 下采样质量 high、装入框与偏移在复用/渲染两条路径上等价。
 *
 * 用法：node tests/sidebar-thumb-perf-probe.mjs
 */
import fs from 'node:fs';
import { read_reader_source_from_env } from './_reader-source.mjs';

const DR = read_reader_source_from_env().replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

/* ══════════ 源码切片（仓库惯用：花括号配平） ══════════ */

function extractMethod(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    (?:async\\s+)?' + name + '\\s*\\(');
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法 ' + name);
    return lines.slice(start + 1, end).join('\n');
}

function methodFromSource(name, params = [], scope = {}) {
    const keys = Object.keys(scope);
    const is_async = new RegExp('^    async\\s+' + name + '\\s*\\(', 'm').test(DR);
    const outer = new Function(...keys,
        'return ' + (is_async ? 'async ' : '') + 'function(' + params.join(', ') + '){\n'
        + extractMethod(DR, name) + '\n}');
    return outer(...keys.map(k => scope[k]));
}

/* ══════════ 常量（从源码解析，改常量本身也会让下面的断言变红） ══════════ */

const CAP = Number(/const SIDEBAR_THUMB_MAX_W = (\d+)/.exec(DR)?.[1]);
const DEFAULT_ASPECT = Number(/const SIDEBAR_ITEM_DEFAULT_ASPECT = ([\d.]+)/.exec(DR)?.[1]);
const HD_MIN = Number(/const SIDEBAR_THUMB_HD_MIN_DPR = (\d+)/.exec(DR)?.[1]);
const HD_MAX = Number(/const SIDEBAR_THUMB_HD_MAX_DPR = (\d+)/.exec(DR)?.[1]);
const ITEM_MAX_H = Number(/const SIDEBAR_ITEM_MAX_H = (\d+)/.exec(DR)?.[1]);
const MAX_DEV_PX = Number(/const SIDEBAR_THUMB_MAX_DEV_PIXELS = ([^;]+);/.exec(DR)?.[1]
    ?.replace(/\s/g, '').split('*').reduce((a, b) => a * Number(b), 1));
const ARCH_BYTES = Number(/const SIDEBAR_THUMB_ARCHIVE_MAX_BYTES = ([^;]+);/.exec(DR)?.[1]
    ?.replace(/\s/g, '').split('*').reduce((a, b) => a * Number(b), 1));
const ARCH_ENTRIES = Number(/const SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES = (\d+)/.exec(DR)?.[1]);
// 预取/保留半径：只留可见或紧邻的页
const KEEP_R = Number(/const SIDEBAR_THUMB_KEEP_RADIUS = (\d+)/.exec(DR)?.[1]);
ok('高清/二级缓存/像素预算常量可解析',
    CAP > 0 && DEFAULT_ASPECT > 0 && HD_MIN >= 2 && HD_MAX >= HD_MIN &&
    ITEM_MAX_H > 0 && MAX_DEV_PX > 0 && ARCH_BYTES > 0 && ARCH_ENTRIES > 0 &&
    KEEP_R >= 1,
    `cap=${CAP} hd=${HD_MIN}..${HD_MAX} maxH=${ITEM_MAX_H} px=${MAX_DEV_PX} arch=${ARCH_BYTES}B/${ARCH_ENTRIES} keep=${KEEP_R}`);

/* ══════════ 显示宽度（CSS 只读推导，与 sharpness 同一口径） ══════════ */

const CSS = fs.readFileSync('src/styles.css', 'utf8').replace(/\r\n/g, '\n');
const THEME = fs.readFileSync('src/themes/theme.css', 'utf8').replace(/\r\n/g, '\n');
function cssRule(css, selector) {
    const i = css.indexOf('\n' + selector + ' {');
    if (i < 0) throw new Error('CSS 规则缺失: ' + selector);
    const j = css.indexOf('}', i);
    return css.slice(i, j + 1);
}
const sidebar_w = Number(/width:\s*(\d+)px/.exec(cssRule(CSS, '.dr-page-sidebar'))?.[1]);
const sidebar_border = Number(/border:\s*(\d+)px/.exec(cssRule(CSS, '.dr-page-sidebar'))?.[1]);
const item_border = Number(/border:\s*(\d+)px/.exec(cssRule(CSS, '.dr-page-sidebar-item'))?.[1]);
const SPACING_XS = Number(/--spacing-xs:\s*(\d+)px/.exec(THEME)?.[1]);
const DISPLAY_W = sidebar_w - 2 * sidebar_border - 2 * SPACING_XS - 2 * item_border;
ok('条目显示宽已量化', DISPLAY_W > 0 && DISPLAY_W <= CAP, `display=${DISPLAY_W} cap=${CAP}`);

/* ══════════ mock 世界 ══════════ */

function makeURL(world) {
    let n = 0;
    return {
        createObjectURL(blob) {
            const u = 'blob:mock-' + (++n);
            world.created.push(u);
            return u;
        },
        revokeObjectURL(u) { world.revoked.push(u); },
    };
}

function makeBitmap(world, w, h) {
    return { width: w, height: h, close() { world.bitmap_closes++; } };
}

/** 缩略图画布：width/height 是访问器，backing store 的每次真实（重）分配都记账 */
function makeCanvas(world, { clientWidth = 0, cssW = null, itemWidth = 0, defer_blob = false } = {}) {
    const ctx = {
        fillStyle: '', imageSmoothingEnabled: false, imageSmoothingQuality: 'low', calls: [],
        setTransform(...a) { this.calls.push(['setTransform', ...a]); },
        fillRect(...a) { this.calls.push(['fillRect', this.fillStyle, ...a]); },
        drawImage(bm, ...a) {
            this.calls.push(['drawImage', bm, ...a]);
            world.draw_calls++;
            world.draw_px += a.length >= 4 ? a[2] * a[3] : bm.width * bm.height;
        },
    };
    let w = 0, h = 0;
    const canvas = {
        tagName: 'CANVAS', style: {},
        dataset: cssW == null ? {} : { cssW: String(cssW) },
        clientWidth,
        classList: { add() {}, remove() {} },
        closest(sel) {
            return sel === '.dr-page-sidebar-item' && itemWidth > 0 ? { clientWidth: itemWidth } : null;
        },
        getContext() { return ctx; },
        replaceWith(el) { canvas.replacedWith = el; },
        toBlob(cb, type, quality) {
            world.encode_count++;
            world.encode_px += canvas.width * canvas.height;
            if (defer_blob) { canvas.pending_blob = cb; return; }
            cb(world.null_blob ? null : { tag: 'blob', size: world.blob_size });
        },
        ctx,
    };
    Object.defineProperty(canvas, 'width', {
        get: () => w,
        set: (v) => {
            w = v;
            world.canvas_bytes += w * h * 4;
            world.max_canvas_w = Math.max(world.max_canvas_w || 0, v);
            world.max_canvas_area = Math.max(world.max_canvas_area || 0, w * h);
        },
    });
    Object.defineProperty(canvas, 'height', {
        get: () => h,
        set: (v) => {
            h = v;
            world.canvas_bytes += w * h * 4;
            world.max_canvas_area = Math.max(world.max_canvas_area || 0, w * h);
        },
    });
    return canvas;
}

function makeWorld({ display_dpr = 2, hd = true, archive_max = ARCH_BYTES, blob_size = 60 * 1024 } = {}) {
    const world = {
        display_dpr, hd, archive_max, blob_size, null_blob: false,
        render_dispatches: 0, render_px: 0,
        draw_calls: 0, draw_px: 0,
        canvas_bytes: 0, max_canvas_w: 0, max_canvas_area: 0,
        encode_count: 0, encode_px: 0,
        bitmap_closes: 0,
        resets: 0, src_set: 0,
        created: [], revoked: [],
    };
    // 图片页缩略图路径的依赖：<img> 在 src 赋值后异步触发 onload，
    // document.createElement('canvas') 交出延迟编码的画布（便于在编码中途制造竞态）。
    world.Image = class MockImage {
        constructor() { this.naturalWidth = 800; this.naturalHeight = 1000; this.decoding = ''; }
        set src(v) { this._src = v; queueMicrotask(() => this.onload?.()); }
        get src() { return this._src; }
    };
    world.doc = {
        createElement(tag) {
            if (tag === 'canvas') return (world.last_canvas = makeCanvas(world, { defer_blob: true }));
            return { style: {}, dataset: {}, classList: { add() {}, remove() {} } };
        },
    };
    world.RC = {
        calc_ui_dpr: (scale = 1, cap = 2) => Math.min(world.display_dpr * (scale || 1), cap),
        display_dpr: () => world.display_dpr,
    };
    world.win = { DRAW_CONFIG: { sidebarThumbHighRes: hd }, ResolutionController: world.RC };
    world.url = makeURL(world);
    return world;
}

/** 40 页文档（默认 aspect 0.7），默认每 5 页有一张正文整页位图可复用 */
function makeReader(world, { pages = 40, cache_max = 30, bitmaps_every = 5, aspect = 0.7 } = {}) {
    const host = {
        available: true, calls: [],
        async ensure_document() { return true; },
        async render(pageNum, cssW, dpr, isPrerender, rotation, opts) {
            world.render_dispatches++;
            const w = Math.ceil(cssW * dpr);
            const h = Math.ceil(cssW * dpr / aspect);
            world.render_px += w * h;
            host.calls.push({ pageNum, cssW, dpr, opts });
            return { bitmap: makeBitmap(world, w, h), width: w, height: h };
        },
    };
    const pm = {
        pages_list: Array.from({ length: pages }, (_, i) => ({
            page_num: i + 1, render_mode: 'pdfjs', aspect_ratio: aspect,
            sidebar_thumbnail_loading: false, _thumb_retry: 0,
        })),
    };
    const r = {
        page_manager: pm,
        _page_bitmap_cache: new Map(),
        _sidebar_thumbnail_cache: new Map(),
        _sidebar_thumbnail_cache_max: cache_max,
        _sidebar_thumb_gen: 0,
        _sidebar_thumb_cancelled: new Set(),
        _sidebar_item_cache: new Map(),
        _sidebar_thumb_queued: new Set(),
        _sidebar_thumb_queue: [],
        _render_host: host,
        _page_rotation: 0,
        _pdf_page_cache: new Map(),
        _pdf_page_cache_evict() {},
        _page_view_rot: () => 0,
        _get_active_folder: () => ({ pdfDoc: {} }),
        _ensure_render_host: async () => host,
        _set_sidebar_thumbnail_src(el, i, src) { world.src_set++; el.src = src; },
        _set_page_canvas_src(el, i, src) { world.src_set++; el.src = src; },
        _sidebar_unobserve_thumb() {},
        _sidebar_observe_thumb() {},
        _sidebar_reset_thumb_for_reload(i) { world.resets++; },
        _sidebar_thumbnail_cache_evict: methodFromSource('_sidebar_thumbnail_cache_evict', [], {
            URL: world.url,
        }).bind(null),
    };
    // 正文位图：默认每 5 页一张（1600×2286，足以覆盖高清目标画布，复用守卫会接受）
    if (bitmaps_every > 0) {
        for (let i = 0; i < pages; i += bitmaps_every) {
            r._page_bitmap_cache.set(i, {
                bitmap: makeBitmap(world, 1600, 2286), css_w: 900, dpr: 2, bytes: 1,
                last_use: 1, pm, placeholder: false,
            });
        }
    }

    const scope = {
        SIDEBAR_THUMB_MAX_W: CAP,
        SIDEBAR_ITEM_DEFAULT_ASPECT: DEFAULT_ASPECT,
        SIDEBAR_ITEM_MAX_H: ITEM_MAX_H,
        SIDEBAR_THUMB_MAX_DEV_PIXELS: MAX_DEV_PX,
        SIDEBAR_THUMB_HD_MIN_DPR: HD_MIN,
        SIDEBAR_THUMB_HD_MAX_DPR: HD_MAX,
        SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO: 64,
        SIDEBAR_THUMB_ARCHIVE_MAX_BYTES: ARCH_BYTES,
        SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES: ARCH_ENTRIES,
        SIDEBAR_THUMB_KEEP_RADIUS: KEEP_R,
        URL: world.url,
        window: world.win,
        document: world.doc,
        Image: world.Image,
    };
    const M = (name, params = []) => methodFromSource(name, params, scope).bind(r);
    r._bitmap_cache_borrow = methodFromSource('_bitmap_cache_borrow', ['page_index']).bind(r);
    r._sidebar_thumb_dpr = M('_sidebar_thumb_dpr');
    r._sidebar_thumb_canvas_size = M('_sidebar_thumb_canvas_size', ['css_w', 'aspect']);
    r._sidebar_make_image_thumb = M('_sidebar_make_image_thumb', ['page_index', 'src', 'thumb_el']);
    r._sidebar_thumb_archive = M('_sidebar_thumb_archive');
    r._sidebar_thumb_archive_has = M('_sidebar_thumb_archive_has', ['page_index']);
    r._sidebar_thumb_archive_put = M('_sidebar_thumb_archive_put', ['page_index', 'url']);
    r._sidebar_thumb_archive_take = M('_sidebar_thumb_archive_take', ['page_index']);
    r._sidebar_thumb_keep_window = M('_sidebar_thumb_keep_window');
    r._sidebar_thumb_archive_prune = M('_sidebar_thumb_archive_prune', ['keep']);
    r._sidebar_revoke_thumb_url = M('_sidebar_revoke_thumb_url', ['url']);
    r._sidebar_thumbnail_cache_evict = M('_sidebar_thumbnail_cache_evict');
    r._release_sidebar_thumbnail_cache = M('_release_sidebar_thumbnail_cache');
    r._sidebar_paint_cached_bitmap = M('_sidebar_paint_cached_bitmap', ['page_index', 'thumb_el']);
    r._sidebar_apply_page_bitmap_thumb = M('_sidebar_apply_page_bitmap_thumb', ['page_index', 'thumb_el']);
    r._render_page_sidebar_pdf_thumbnail = M('_render_page_sidebar_pdf_thumbnail', ['page_index', 'canvas']);
    r._load_page_sidebar_thumbnail = M('_load_page_sidebar_thumbnail', ['page_index', 'img']);
    // 二级缓存预算：0 = 改动前行为（基线开关）
    r._sidebar_thumb_archive().max_bytes = world.archive_max;
    return r;
}

/* ══════════ 加权总分（与 sharpness 的权重表一致） ══════════ */

const WEIGHTS = { render: 2, draw: 1, canvas: 1, encode: 0.5 };
const weighted = (w) => w.render_px * WEIGHTS.render + w.draw_px * WEIGHTS.draw
    + (w.canvas_bytes / 4) * WEIGHTS.canvas + w.encode_px * WEIGHTS.encode;

/* ══════════ 1. A：高清档分辨率 ══════════ */

async function single_entry({ display_dpr, hd, bitmap = false, aspect }) {
    const world = makeWorld({ display_dpr, hd });
    const r = makeReader(world, { pages: 1, bitmaps_every: bitmap ? 5 : 0, aspect });
    const canvas = makeCanvas(world, { clientWidth: DISPLAY_W });
    await r._load_page_sidebar_thumbnail(0, canvas);
    return { world, r, canvas };
}

console.log('=== 1. 高清档分辨率（backing / 显示宽） ===');
{
    for (const dpr of [1, 2, 3, 4]) {
        const { canvas } = await single_entry({ display_dpr: dpr, hd: true });
        const want = Math.min(HD_MAX, Math.max(HD_MIN, dpr));
        ok(`显示 DPR=${dpr}：高清档 backing = 显示宽 × ${want}`,
            canvas.width === Math.ceil(DISPLAY_W * want),
            `backing=${canvas.width} want=${Math.ceil(DISPLAY_W * want)}`);
        ok(`显示 DPR=${dpr}：高清档 ≥ 设备像素 1:1`,
            dpr > HD_MAX || canvas.width / DISPLAY_W >= dpr - 1e-9,
            `ratio=${(canvas.width / DISPLAY_W).toFixed(2)} dpr=${dpr}`);
    }
    {
        // 高清档不得低于旧的 2x 超采样（画质只能升不能降）
        const { canvas } = await single_entry({ display_dpr: 1, hd: true });
        ok('DPR=1 时仍是 2x 超采样（不因改成 1:1 而变糊）',
            canvas.width === Math.ceil(DISPLAY_W * 2), `backing=${canvas.width}`);
    }
    {
        const { canvas } = await single_entry({ display_dpr: 2, hd: false });
        ok('普通档保持 1x（不受高清档改动影响）',
            canvas.width === DISPLAY_W, `backing=${canvas.width} display=${DISPLAY_W}`);
    }
    {
        // DPR 只来自 ResolutionController：换掉显示 DPR，倍率必须跟着变
        const a = await single_entry({ display_dpr: 3, hd: true });
        const b = await single_entry({ display_dpr: 2, hd: true });
        ok('倍率跟随 ResolutionController 的显示 DPR',
            a.canvas.width > b.canvas.width, `${a.canvas.width} vs ${b.canvas.width}`);
    }
}

/* ══════════ 1b. 设备像素预算与高度夹取 ══════════ */

console.log('\n=== 1b. 设备像素预算与高度夹取（DPR 4） ===');
{
    // DPR=2 时新旧倍率恰好相等，面积上限只有在高分屏上才量得到。
    // A4 在 DPR4 是 1120×1600 = 1.79M，仍在预算内：分辨率不得被压低。
    const a4 = await single_entry({ display_dpr: 4, hd: true });
    ok('DPR=4：A4 达到显示宽 ×4（预算内不压低）',
        a4.canvas.width === Math.ceil(DISPLAY_W * 4),
        `backing=${a4.canvas.width} want=${Math.ceil(DISPLAY_W * 4)}`);

    // 长页 aspect 0.2：不夹取时 CSS 高 1400，DPR4 就是 1120×5600 ≈ 6.2M px。
    const long = await single_entry({ display_dpr: 4, hd: true, aspect: 0.2 });
    ok('长页高度夹到条目上限（不再按 1400 CSS 高栅格化）',
        long.canvas.height <= Math.ceil(ITEM_MAX_H * 4) + 1,
        `h=${long.canvas.height} max=${Math.ceil(ITEM_MAX_H * 4)}`);
    ok('长页画布面积不超过设备像素预算（含取整余量）',
        long.canvas.width * long.canvas.height <= MAX_DEV_PX * 1.01,
        `area=${long.canvas.width * long.canvas.height} budget=${MAX_DEV_PX}`);
    ok('长页倍率仍不低于 1x（压低有下限）',
        long.canvas.width >= DISPLAY_W, `w=${long.canvas.width} display=${DISPLAY_W}`);

    // DPR=2：预算不触发，只有高度夹取生效（普通 A4 页一像素不变，见第 1 节）。
    const long2 = await single_entry({ display_dpr: 2, hd: true, aspect: 0.2 });
    ok('DPR=2：长页高度同样夹到条目上限',
        long2.canvas.height === Math.ceil(ITEM_MAX_H * 2),
        `h=${long2.canvas.height} want=${Math.ceil(ITEM_MAX_H * 2)}`);

    // 极低配置：即使设置里开着高清，画布也必须恒 1x（helper 不得绕过 _sidebar_thumb_dpr）
    const world_x = makeWorld({ display_dpr: 4, hd: true });
    const r_x = makeReader(world_x, { pages: 1 });
    r_x._extreme_low_spec = true;
    const c_x = makeCanvas(world_x, { clientWidth: DISPLAY_W });
    await r_x._load_page_sidebar_thumbnail(0, c_x);
    ok('极低配置：高清档被压回 1x', c_x.width === DISPLAY_W, `backing=${c_x.width}`);
}

/* ══════════ 2. 画质：平滑质量 / 装入框等价 ══════════ */

console.log('\n=== 2. 画质口径 ===');
{
    const via_reuse = await single_entry({ display_dpr: 2, hd: true, bitmap: true });
    const via_render = await single_entry({ display_dpr: 2, hd: true, bitmap: false });
    ok('复用路径：平滑开启且质量 high',
        via_reuse.canvas.ctx.imageSmoothingEnabled === true &&
        via_reuse.canvas.ctx.imageSmoothingQuality === 'high');
    ok('渲染线程路径：平滑开启且质量 high',
        via_render.canvas.ctx.imageSmoothingEnabled === true &&
        via_render.canvas.ctx.imageSmoothingQuality === 'high');

    const draw = (c) => c.ctx.calls.find(x => x[0] === 'drawImage');
    const dr = draw(via_reuse.canvas), dd = draw(via_render.canvas);
    ok('高清档：复用与渲染的装入框 dw/dh 一致（±1px）',
        !!dr && !!dd && Math.abs(dr[4] - dd[4]) <= 1 && Math.abs(dr[5] - dd[5]) <= 1,
        `reuse=${JSON.stringify(dr?.slice(2))} render=${JSON.stringify(dd?.slice(2))}`);
    ok('高清档：复用与渲染的偏移一致（±1px）',
        !!dr && !!dd && Math.abs(dr[2] - dd[2]) <= 1 && Math.abs(dr[3] - dd[3]) <= 1,
        `reuse=${JSON.stringify(dr?.slice(2))} render=${JSON.stringify(dd?.slice(2))}`);
    ok('渲染请求的 cssW 就是显示宽、dpr 就是高清倍率',
        via_render.world.render_dispatches === 1 &&
        via_render.r._render_host.calls.every(c => c.cssW === DISPLAY_W && c.dpr === 2),
        JSON.stringify(via_render.r._render_host.calls));

    // 装入框必须「装进去」：源位图比例与画布不一致时目标矩形不得越界/偏心。
    // 这两条专抓 min→max、去掉居中偏移之类的口径漂移。
    ok('高清档：装入框不越界',
        !!dr && dr[2] >= 0 && dr[3] >= 0 &&
        dr[2] + dr[4] <= via_reuse.canvas.width && dr[3] + dr[5] <= via_reuse.canvas.height,
        JSON.stringify(dr?.slice(2)) + ` canvas=${via_reuse.canvas.width}x${via_reuse.canvas.height}`);
    ok('高清档：装入框居中（偏移 = 剩余空间的一半）',
        !!dr &&
        Math.abs(dr[2] - (via_reuse.canvas.width - dr[4]) / 2) <= 1 &&
        Math.abs(dr[3] - (via_reuse.canvas.height - dr[5]) / 2) <= 1,
        JSON.stringify(dr?.slice(2)) + ` canvas=${via_reuse.canvas.width}x${via_reuse.canvas.height}`);

    // 源位图比例与画布不一致时（横版位图进竖版画布），装入框仍必须装得下：
    // 同比例时 min 与 max 恰好相等，min→max 的口径漂移只能靠这条抓到。
    const world_mis = makeWorld();
    const r_mis = makeReader(world_mis, { pages: 1, bitmaps_every: 0 });
    r_mis._page_bitmap_cache.set(0, {
        bitmap: makeBitmap(world_mis, 1600, 900), css_w: 900, dpr: 2, bytes: 1,
        last_use: 1, pm: r_mis.page_manager, placeholder: false,
    });
    const c_mis = makeCanvas(world_mis, { clientWidth: DISPLAY_W });
    await r_mis._load_page_sidebar_thumbnail(0, c_mis);
    const d_mis = draw(c_mis);
    ok('高清档：源比例不一致时装入框不越界',
        !!d_mis && d_mis[2] >= 0 && d_mis[3] >= 0 &&
        d_mis[2] + d_mis[4] <= c_mis.width && d_mis[3] + d_mis[5] <= c_mis.height,
        JSON.stringify(d_mis?.slice(2)) + ` canvas=${c_mis.width}x${c_mis.height}`);
    ok('高清档：源比例不一致时装入框居中',
        !!d_mis &&
        Math.abs(d_mis[2] - (c_mis.width - d_mis[4]) / 2) <= 1 &&
        Math.abs(d_mis[3] - (c_mis.height - d_mis[5]) / 2) <= 1,
        JSON.stringify(d_mis?.slice(2)));
}

/* ══════════ 3. 会话：滚动 5 遍的加权工作量 ══════════ */

console.log('\n=== 3. 会话加权工作量 ===');
const range = (a, b) => {
    const out = [];
    if (a <= b) for (let i = a; i <= b; i++) out.push(i);
    else for (let i = a; i >= b; i--) out.push(i);
    return out;
};
// 缩略图 LRU 上限取 balanced 档（默认档）的真实值，见 constants.js RENDER_PERF_TIERS
const TIER_CACHE_MAX = [...DR.matchAll(/sidebar_thumbnail_cache_max: (\d+)/g)].map(m => Number(m[1]));
const CACHE_MAX = TIER_CACHE_MAX.length === 3 ? TIER_CACHE_MAX[1] : 30;
// 下→上→下→上……：用户来回翻看一屏一屏的页，同一窗口被反复进入
const SESSION = [];
for (let s = 0; s < 7; s++) SESSION.push(...(s % 2 === 0 ? range(0, 39) : range(39, 0)));

async function run_session(archive_max, display_dpr = 2) {
    const world = makeWorld({ archive_max, display_dpr });
    const r = makeReader(world, { cache_max: CACHE_MAX });
    for (const i of SESSION) {
        const canvas = makeCanvas(world, { clientWidth: DISPLAY_W });
        await r._load_page_sidebar_thumbnail(i, canvas);
    }
    const score = weighted(world);
    r._release_sidebar_thumbnail_cache();
    return { world, r, score };
}

const baseline = await run_session(0);
const optimized = await run_session(ARCH_BYTES);

console.log(`  基线（archive 预算 0）：${Math.round(baseline.score).toLocaleString('en-US')}`);
console.log(`  优化后：              ${Math.round(optimized.score).toLocaleString('en-US')}`);
console.log(`  降幅：                ${((1 - optimized.score / baseline.score) * 100).toFixed(1)}%`);
console.log(`  台账 基线:  render=${baseline.world.render_dispatches}  draw=${baseline.world.draw_calls}  canvas=${Math.round(baseline.world.canvas_bytes / 1024)}KB  encode=${baseline.world.encode_count}  重置=${baseline.world.resets}`);
console.log(`  台账 优化后: render=${optimized.world.render_dispatches}  draw=${optimized.world.draw_calls}  canvas=${Math.round(optimized.world.canvas_bytes / 1024)}KB  encode=${optimized.world.encode_count}  重置=${optimized.world.resets}`);

{
    ok('场景足够长（基线确实发生驱逐，否则下面的比例没有意义）',
        baseline.world.resets > 0, `resets=${baseline.world.resets}`);
    ok('加权工作量 ≤ 基线的 50%', optimized.score <= baseline.score * 0.5,
        `optimized=${Math.round(optimized.score)} baseline=${Math.round(baseline.score)} ratio=${(optimized.score / baseline.score).toFixed(3)}`);
    ok('worker 派发次数 ≤ 50%（每页只栅格化一次）',
        optimized.world.render_dispatches <= baseline.world.render_dispatches * 0.5,
        `${optimized.world.render_dispatches} vs ${baseline.world.render_dispatches}`);
    ok('toBlob 编码次数 ≤ 50%', optimized.world.encode_count <= baseline.world.encode_count * 0.5,
        `${optimized.world.encode_count} vs ${baseline.world.encode_count}`);
    ok('画布 backing store 分配 ≤ 50%',
        optimized.world.canvas_bytes <= baseline.world.canvas_bytes * 0.5,
        `${optimized.world.canvas_bytes} vs ${baseline.world.canvas_bytes}`);
    ok('二级缓存命中确实发生（降幅不是来自别的路径）',
        optimized.world.created.length < baseline.world.created.length,
        `created ${optimized.world.created.length} vs ${baseline.world.created.length}`);
    ok('每次进入窗口都贴出缩略图（命中路径也没有静默空白）',
        optimized.world.src_set === SESSION.length && baseline.world.src_set === SESSION.length,
        `src_set ${optimized.world.src_set}/${baseline.world.src_set} visits=${SESSION.length}`);
    ok('URL 留在二级缓存里时条目不复位（不白清已解码的缩略图）',
        optimized.world.resets === 0, `resets=${optimized.world.resets}`);

    // 台账完整性：每一项都必须非零，否则加权分可能漏掉整类开销
    for (const [name, w] of [['基线', baseline.world], ['优化后', optimized.world]]) {
        ok(`${name}：台账各项都有记录（不静默漏记）`,
            w.render_px > 0 && w.draw_px > 0 && w.canvas_bytes > 0 && w.encode_px > 0,
            JSON.stringify({ render: w.render_px, draw: w.draw_px, canvas: w.canvas_bytes, encode: w.encode_px }));
        ok(`${name}：位图全部 close（无 GPU 纹理泄漏）`,
            w.bitmap_closes === w.render_dispatches,
            `closes=${w.bitmap_closes} dispatches=${w.render_dispatches}`);
        const created = new Set(w.created);
        const revoked = new Set(w.revoked);
        ok(`${name}：释放后所有 blob URL 都被撤销`,
            [...created].every(u => revoked.has(u)) && w.created.length > 0,
            `created=${created.size} revoked=${revoked.size}`);
    }

    // 高清质量在会话里的实际值：backing / 显示宽 = 显示 DPR
    ok('会话里每张画布都是高清 backing（backing / 显示宽 = 显示 DPR）',
        optimized.world.max_canvas_w === Math.ceil(DISPLAY_W * 2),
        `max=${optimized.world.max_canvas_w} want=${Math.ceil(DISPLAY_W * 2)}`);
    ok('会话的 LRU 上限是 balanced 档真实值', CACHE_MAX > 0 && CACHE_MAX <= 30, `cache_max=${CACHE_MAX}`);
}

{
    // DPR 2 时新旧倍率相等，分辨率/面积上限的提升只能在 DPR4 会话里量到。
    const baseline4 = await run_session(0, 4);
    const optimized4 = await run_session(ARCH_BYTES, 4);
    ok('DPR=4 会话：加权工作量仍 ≤ 基线的 50%',
        optimized4.score <= baseline4.score * 0.5,
        `optimized=${Math.round(optimized4.score)} baseline=${Math.round(baseline4.score)} ratio=${(optimized4.score / baseline4.score).toFixed(3)}`);
    ok('DPR=4 会话：画布达到显示宽 ×4（A4 不触发预算）',
        optimized4.world.max_canvas_w === Math.ceil(DISPLAY_W * 4),
        `max=${optimized4.world.max_canvas_w} want=${Math.ceil(DISPLAY_W * 4)}`);
    ok('DPR=4 会话：每张画布面积不超过设备像素预算',
        optimized4.world.max_canvas_area <= MAX_DEV_PX * 1.01,
        `maxArea=${optimized4.world.max_canvas_area} budget=${MAX_DEV_PX}`);
}

/* ══════════ 4. 二级缓存的字节预算 ══════════ */

console.log('\n=== 4. 二级缓存预算 ===');
{
    const world = makeWorld({ blob_size: 1024 * 1024 }); // 1MB / 张 → 8 张就满
    const r = makeReader(world, { pages: 2 });
    const arch = r._sidebar_thumb_archive();
    arch.max_bytes = 3 * 1024 * 1024;
    for (let i = 0; i < 6; i++) {
        const url = 'blob:big-' + i;
        r._sidebar_thumb_blob_bytes = r._sidebar_thumb_blob_bytes || new Map();
        r._sidebar_thumb_blob_bytes.set(url, 1024 * 1024);
        r._sidebar_thumb_archive_put(i, url);
    }
    ok('按字节预算驱逐最旧条目', arch.entries.size === 3, `entries=${arch.entries.size}`);
    ok('字节账本不超预算', arch.bytes <= arch.max_bytes, `bytes=${arch.bytes}`);
    ok('被驱逐的 URL 已撤销', [0, 1, 2].every(i => world.revoked.includes('blob:big-' + i)),
        JSON.stringify(world.revoked));
    ok('保留的 URL 未撤销', [3, 4, 5].every(i => !world.revoked.includes('blob:big-' + i)));

    const r0 = makeReader(world, { pages: 2 });
    r0._sidebar_thumb_archive().max_bytes = 0;
    const kept = r0._sidebar_thumb_archive_put(0, 'blob:off');
    ok('预算为 0 时不保留（基线开关语义）', kept === false && !r0._sidebar_thumb_archive_has(0));
}

/* ══════════ 4b. 极低配置关闭二级缓存 ══════════ */

console.log('\n=== 4b. 极低配置的二级缓存预算 ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 2 });
    r._extreme_low_spec = true;
    ok('极低配置：二级缓存预算为 0',
        r._sidebar_thumb_archive().max_bytes === 0, `max=${r._sidebar_thumb_archive().max_bytes}`);
    r._extreme_low_spec = false;
    ok('退出极低配置：恢复进入前的预算',
        r._sidebar_thumb_archive().max_bytes === ARCH_BYTES,
        `max=${r._sidebar_thumb_archive().max_bytes}`);
}

/* ══════════ 4c. 驱逐侧的 DOM 工作只在条目仍被缓存时发生 ══════════ */

console.log('\n=== 4c. 驱逐侧复位（滚动路径零查询） ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 2 });
    let queried = 0;
    const doc = {
        querySelector() { queried++; return null; },
        createElement() {
            return {
                className: '', dataset: {}, setAttribute() {},
                classList: { add() {} }, replaceWith() {},
            };
        },
    };
    r._sidebar_reset_thumb_for_reload = methodFromSource('_sidebar_reset_thumb_for_reload',
        ['page_index'], { document: doc }).bind(r);
    r._sidebar_reset_thumb_for_reload(0);
    ok('条目不在缓存：不做全侧边栏查询', queried === 0, `queried=${queried}`);

    let replaced = 0;
    const thumb = { replaceWith() { replaced++; }, classList: { add() {} } };
    const item = { dataset: { thumb_src: '1' }, querySelector: () => thumb, classList: { add() {} } };
    r._sidebar_item_cache.set(0, item);
    r._sidebar_reset_thumb_for_reload(0);
    ok('条目在缓存：照常复位（占位画布替换 + 清 thumb_src）',
        replaced === 1 && item.dataset.thumb_src === undefined, `replaced=${replaced}`);
}

/* ══════════ 5. 入队口与预取的二级缓存接线 ══════════ */

console.log('\n=== 5. 入队 / 预取接线 ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 3 });
    r._sidebar_thumb_archive().entries.set(1, { url: 'blob:pre', bytes: 10 });
    r._sidebar_thumbnail_cache_evict = () => {};
    r._sidebar_thumb_prune = () => {};
    r._sidebar_thumb_drain = () => { world.drained = (world.drained || 0) + 1; };
    r._sidebar_thumb_enqueue = methodFromSource('_sidebar_thumb_enqueue',
        ['page_index', 'img', 'prefetch']).bind(r);
    const img = { isConnected: true, dataset: {}, closest: () => null };
    r._sidebar_thumb_enqueue(1, img);
    ok('入队口：二级缓存命中直接回贴，不再排队',
        (world.drained || 0) === 0 && img.src === 'blob:pre',
        `drained=${world.drained} src=${img.src}`);
    ok('命中后交回 LRU 统一管理（不会双份持有）',
        !r._sidebar_thumb_archive().entries.has(1) && r._sidebar_thumbnail_cache.has(1));

    // 预取去重：二级缓存里已有的页不再重复栅格化
    const w2 = makeWorld();
    const r2 = makeReader(w2, { pages: 40 });
    r2.is_open = true;
    r2.active_page_index = 5;
    r2._dr_nav_dir = 1;
    r2._sidebar_prefetch_idle = null;
    r2._sidebar_prefetch_window = null;
    r2._schedule_sidebar_thumb_prefetch = () => {};
    r2._sidebar_prefetch_retry = () => {};
    r2._dr_renders_paused = () => false;
    r2._dr_flipping_rapidly = () => false;
    r2._dr_momentum_active = false;
    r2._sidebar_prefetch_should_yield = methodFromSource('_sidebar_prefetch_should_yield').bind(r2);
    r2._sidebar_thumb_item_stale = methodFromSource('_sidebar_thumb_item_stale', ['it']).bind(r2);
    r2._sidebar_thumb_enqueue = (i) => { (w2.prefetch = w2.prefetch || []).push(i); };
    r2._sidebar_thumb_archive().entries.set(4, { url: 'blob:a', bytes: 1 });
    r2._sidebar_thumb_archive().entries.set(6, { url: 'blob:b', bytes: 1 });
    // 半径从源码解析（不是本地再写一份）：改常量本测试必须能红
    const pump = new Function('SIDEBAR_THUMB_KEEP_RADIUS', 'SIDEBAR_THUMB_MAX_W', 'document',
        'return function(){\n' + extractMethod(DR, '_pump_sidebar_thumb_prefetch') + '\n};')(
        KEEP_R, CAP, { getElementById: () => null, createElement: () => ({ className: '', dataset: {} }) });
    pump.call(r2);
    ok('预取跳过二级缓存里已有的页',
        !(w2.prefetch || []).includes(4) && !(w2.prefetch || []).includes(6),
        JSON.stringify(w2.prefetch));
    ok('预取仍然入队没有缓存的页', (w2.prefetch || []).includes(5), JSON.stringify(w2.prefetch));
    ok('预取窗口只有当前页 ±1（不再 ±NAV_PRERENDER_DISTANCE）',
        [4, 5, 6].every(i => r2._sidebar_prefetch_window.has(i)) &&
        !r2._sidebar_prefetch_window.has(15),
        `window=${JSON.stringify([...r2._sidebar_prefetch_window])}`);
    ok('窗口外的旧预取项立即失效（不留在队列里空等）',
        r2._sidebar_thumb_item_stale({
            gen: r2._sidebar_thumb_gen, page_index: 15,
            page: r2.page_manager.pages_list[15], prefetch: true,
        }) === true);
    ok('窗口内的预取项仍有效',
        r2._sidebar_thumb_item_stale({
            gen: r2._sidebar_thumb_gen, page_index: 5,
            page: r2.page_manager.pages_list[5], prefetch: true,
        }) === false);
    // 连续翻页 20 次：窗口每次重建，队列不会累积（每次最多 3 页）
    let max_window = 0;
    for (let c = 6; c < 26; c++) {
        r2.active_page_index = c;
        pump.call(r2);
        max_window = Math.max(max_window, r2._sidebar_prefetch_window.size);
    }
    ok('翻页风暴中预取窗口始终有界（≤ 2×半径+1）', max_window <= 2 * KEEP_R + 1,
        `max_window=${max_window}`);

    // 预取总派发量：静止时整窗填满即停（不再自我续期）
    const w4 = makeWorld();
    const r4 = makeReader(w4, { pages: 40 });
    r4.is_open = true;
    r4.active_page_index = 5;
    r4._dr_nav_dir = 1;
    r4._sidebar_prefetch_idle = null;
    r4._schedule_sidebar_thumb_prefetch = () => {};
    r4._sidebar_prefetch_retry = () => {};
    r4._dr_renders_paused = () => false;
    r4._dr_flipping_rapidly = () => false;
    r4._dr_momentum_active = false;
    r4._sidebar_prefetch_should_yield = methodFromSource('_sidebar_prefetch_should_yield').bind(r4);
    r4._sidebar_thumb_enqueue = (i) => {
        r4._sidebar_thumb_queued.add(i);
        (w4.prefetch = w4.prefetch || []).push(i);
    };
    for (let k = 0; k < 10; k++) pump.call(r4);
    ok('静止预取只派发当前页 ±1（3 页）后停止',
        JSON.stringify(w4.prefetch) === JSON.stringify([5, 6, 4]),
        JSON.stringify(w4.prefetch));

    // 手势期不预取：预取窗口随 active 每帧移动，成果很快作废且与正文抢 GPU
    const w3 = makeWorld();
    const r3 = makeReader(w3, { pages: 40 });
    r3.is_open = true;
    r3.active_page_index = 5;
    r3._sidebar_prefetch_idle = null;
    r3._sidebar_prefetch_window = null;
    r3._schedule_sidebar_thumb_prefetch = () => {};
    r3._sidebar_thumb_enqueue = (i) => { (w3.prefetch = w3.prefetch || []).push(i); };
    r3._dr_renders_paused = () => true;
    pump.call(r3);
    ok('手势期不预取缩略图', (w3.prefetch || []).length === 0, JSON.stringify(w3.prefetch));
}

/* ══════════ 5b. 预取让路：正文渲染忙时不预取 ══════════ */

console.log('\n=== 5b. 预取让路于正文渲染 ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 40 });
    r.is_open = true;
    r.active_page_index = 5;
    r._dr_renders_paused = () => false;
    r._dr_flipping_rapidly = () => false;
    r._dr_momentum_active = false;
    r._sidebar_prefetch_should_yield = methodFromSource('_sidebar_prefetch_should_yield').bind(r);

    ok('静止且无在途渲染：不挡预取', r._sidebar_prefetch_should_yield() === false);
    r._dr_renders_paused = () => true;
    ok('滑动/缩放手势窗口内：预取让路', r._sidebar_prefetch_should_yield() === true);
    r._dr_renders_paused = () => false;
    r._dr_momentum_active = true;
    ok('惯性期：预取让路', r._sidebar_prefetch_should_yield() === true);
    r._dr_momentum_active = false;
    r._dr_flipping_rapidly = () => true;
    ok('连点翻页期：预取让路', r._sidebar_prefetch_should_yield() === true);
    r._dr_flipping_rapidly = () => false;
    const vis = r.page_manager.pages_list[5];
    vis.is_visible = true;
    vis.pdf_render_promise = Promise.resolve();
    ok('可见页渲染在途：预取让路', r._sidebar_prefetch_should_yield() === true);
    vis.pdf_render_promise = null;
    ok('可见页渲染完成后恢复', r._sidebar_prefetch_should_yield() === false);
}

/* ══════════ 5c. 保留策略：只留可见/紧邻 ══════════ */

console.log('\n=== 5c. 保留策略（二级缓存只留可见/紧邻） ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 40 });
    r.active_page_index = 20;
    r._sidebar_rendered_range = null;
    const arch = r._sidebar_thumb_archive();
    for (let i = 0; i < 40; i++) {
        const url = 'blob:keep-' + i;
        (r._sidebar_thumb_blob_bytes ??= new Map()).set(url, 1024);
        arch.entries.set(i, { url, bytes: 1024 });
        arch.bytes += 1024;
    }
    const keep = r._sidebar_thumb_keep_window();
    ok('保留窗口 = 当前页 ±1',
        keep.size === 3 && [19, 20, 21].every(i => keep.has(i)) &&
        !keep.has(18) && !keep.has(22),
        `keep=${JSON.stringify([...keep])}`);
    const dropped = r._sidebar_thumb_archive_prune(keep);
    ok('预算远未用满时也按窗口裁剪（不是只有超预算才丢）',
        dropped === 37 && arch.entries.size === 3,
        `dropped=${dropped} left=${arch.entries.size}`);
    ok('近处条目幸存', [19, 20, 21].every(i => arch.entries.has(i)));
    ok('窗口外 URL 全部撤销',
        [0, 5, 18, 22, 39].every(i => world.revoked.includes('blob:keep-' + i)) &&
        !world.revoked.includes('blob:keep-20'),
        JSON.stringify(world.revoked.slice(0, 5)));
    ok('窗口外条目全部复位成待加载（不留破图）', world.resets === 37, `resets=${world.resets}`);
    ok('字节账本同步扣减', arch.bytes === 3 * 1024, `bytes=${arch.bytes}`);

    // 冷回访：窗口外的页不再命中过大的缓存，必须重新渲染
    const cold = makeCanvas(world, { clientWidth: DISPLAY_W });
    const renders_before = world.render_dispatches;
    await r._load_page_sidebar_thumbnail(1, cold);
    ok('冷回访（窗口外）重新渲染，不命中残留缓存',
        world.render_dispatches === renders_before + 1,
        `renders=${renders_before} -> ${world.render_dispatches}`);

    // 近处回访：二级缓存命中，零渲染
    const near = makeCanvas(world, { clientWidth: DISPLAY_W });
    const srcs_before = world.src_set;
    await r._load_page_sidebar_thumbnail(21, near);
    ok('紧邻页回访命中二级缓存（零渲染、照常贴图）',
        world.render_dispatches === renders_before + 1 && world.src_set === srcs_before + 1,
        `renders=${world.render_dispatches} src_set=${world.src_set}`);

    // 正在显示的条目（connected + 已贴图）即使在窗口外也不能撤：撤了就是破图
    const w3 = makeWorld();
    const r3 = makeReader(w3, { pages: 40 });
    r3.active_page_index = 20;
    r3._sidebar_rendered_range = null;
    const shown = { isConnected: true, dataset: { thumb_src: '1' } };
    r3._sidebar_item_cache.set(35, shown);
    ok('仍在显示的条目被保留（不是投机）', r3._sidebar_thumb_keep_window().has(35));
    shown.isConnected = false;
    ok('条目摘除后不再保留', !r3._sidebar_thumb_keep_window().has(35));

    // 侧边栏渲染窗口（虚拟列表挂载范围）同样属于「可见」
    r3._sidebar_rendered_range = [28, 36];
    const kw = r3._sidebar_thumb_keep_window();
    ok('渲染窗口内的页被保留', kw.has(28) && kw.has(35) && !kw.has(27) && !kw.has(36),
        `keep=${JSON.stringify([...kw])}`);
}

/* ══════════ 6. 字节账本只有一个出口（源码计数） ══════════ */

console.log('\n=== 6. 字节账本接线 ===');
{
    const creates = (DR.match(/URL\.createObjectURL\(/g) || []).length;
    const records = (DR.match(/_sidebar_thumb_blob_bytes \?\?= new Map\(\)\)\.set\(/g) || []).length;
    ok('每个编码出口都记了真实字节（新增路径不能漏）', creates > 0 && creates === records,
        `create=${creates} record=${records}`);
    ok('撤销统一走 _sidebar_revoke_thumb_url（预算账本同步清）',
        /_sidebar_revoke_thumb_url\(url\) \{[\s\S]{0,200}revokeObjectURL\(url\);[\s\S]{0,100}delete\(url\);/.test(DR));
}

/* ══════════ 7. 竞态：编码期间同页被别的路径填充 ══════════ */

console.log('\n=== 7. 竞态写入（复用路径） ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 2, bitmaps_every: 5 });
    const canvas = makeCanvas(world, { clientWidth: DISPLAY_W, defer_blob: true });
    const p = r._sidebar_apply_page_bitmap_thumb(0, canvas);
    // 编码还没完成：worker 路径/入队口先为同页填了更新的 URL
    r._sidebar_thumbnail_cache.set(0, 'blob:newer');
    canvas.pending_blob({ tag: 'blob', size: 4096 });
    const handled = await p;
    ok('竞态：不覆盖更新的缓存',
        handled === true && r._sidebar_thumbnail_cache.get(0) === 'blob:newer',
        `handled=${handled} cache=${r._sidebar_thumbnail_cache.get(0)}`);
    ok('竞态：落后的 URL 被撤销（不泄漏）',
        world.created.length === 1 && world.revoked.includes(world.created[0]),
        `created=${JSON.stringify(world.created)} revoked=${JSON.stringify(world.revoked)}`);
    ok('竞态：字节账本同步清掉',
        !r._sidebar_thumb_blob_bytes?.has(world.created[0]),
        `ledger=${JSON.stringify([...(r._sidebar_thumb_blob_bytes || new Map()).keys()])}`);
    ok('竞态：条目贴的是更新的 URL', canvas.src === 'blob:newer', `src=${canvas.src}`);
}

console.log('\n=== 7b. 竞态写入（图片页缩略图路径） ===');
{
    const world = makeWorld();
    const r = makeReader(world, { pages: 2 });
    const thumb = makeCanvas(world, { clientWidth: DISPLAY_W });
    const p = r._sidebar_make_image_thumb(0, 'file:///scan.png', thumb);
    // 等 <img> onload 的微任务链走到 toBlob（延迟编码）
    for (let k = 0; k < 8 && !world.last_canvas?.pending_blob; k++) await Promise.resolve();
    ok('前置：图片页缩略图已进入编码阶段', !!world.last_canvas?.pending_blob);
    // 编码还没完成：worker 路径/入队口先为同页填了更新的 URL
    r._sidebar_thumbnail_cache.set(0, 'blob:newer');
    world.last_canvas.pending_blob({ tag: 'blob', size: 4096 });
    const url = await p;
    ok('图片页竞态：不覆盖更新的缓存',
        url === 'blob:newer' && r._sidebar_thumbnail_cache.get(0) === 'blob:newer',
        `url=${url} cache=${r._sidebar_thumbnail_cache.get(0)}`);
    ok('图片页竞态：落后的 URL 被撤销（不泄漏）',
        world.created.length === 1 && world.revoked.includes(world.created[0]),
        `created=${JSON.stringify(world.created)} revoked=${JSON.stringify(world.revoked)}`);
    ok('图片页竞态：字节账本同步清掉',
        !r._sidebar_thumb_blob_bytes?.has(world.created[0]),
        `ledger=${JSON.stringify([...(r._sidebar_thumb_blob_bytes || new Map()).keys()])}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}
