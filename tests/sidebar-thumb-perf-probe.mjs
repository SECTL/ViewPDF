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
const ARCH_BYTES = Number(/const SIDEBAR_THUMB_ARCHIVE_MAX_BYTES = ([^;]+);/.exec(DR)?.[1]
    ?.replace(/\s/g, '').split('*').reduce((a, b) => a * Number(b), 1));
const ARCH_ENTRIES = Number(/const SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES = (\d+)/.exec(DR)?.[1]);
ok('高清/二级缓存常量可解析',
    CAP > 0 && DEFAULT_ASPECT > 0 && HD_MIN >= 2 && HD_MAX >= HD_MIN && ARCH_BYTES > 0 && ARCH_ENTRIES > 0,
    `cap=${CAP} hd=${HD_MIN}..${HD_MAX} arch=${ARCH_BYTES}B/${ARCH_ENTRIES}`);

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
function makeCanvas(world, { clientWidth = 0, cssW = null, itemWidth = 0 } = {}) {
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
        },
    });
    Object.defineProperty(canvas, 'height', {
        get: () => h,
        set: (v) => { h = v; world.canvas_bytes += w * h * 4; },
    });
    return canvas;
}

function makeWorld({ display_dpr = 2, hd = true, archive_max = ARCH_BYTES, blob_size = 60 * 1024 } = {}) {
    const world = {
        display_dpr, hd, archive_max, blob_size, null_blob: false,
        render_dispatches: 0, render_px: 0,
        draw_calls: 0, draw_px: 0,
        canvas_bytes: 0, max_canvas_w: 0,
        encode_count: 0, encode_px: 0,
        bitmap_closes: 0,
        resets: 0, src_set: 0,
        created: [], revoked: [],
    };
    world.RC = {
        calc_ui_dpr: (scale = 1, cap = 2) => Math.min(world.display_dpr * (scale || 1), cap),
        display_dpr: () => world.display_dpr,
    };
    world.win = { DRAW_CONFIG: { sidebarThumbHighRes: hd }, ResolutionController: world.RC };
    world.url = makeURL(world);
    return world;
}

/** 40 页文档（aspect 0.7），默认每 5 页有一张正文整页位图可复用 */
function makeReader(world, { pages = 40, cache_max = 30, bitmaps_every = 5 } = {}) {
    const host = {
        available: true, calls: [],
        async ensure_document() { return true; },
        async render(pageNum, cssW, dpr, isPrerender, rotation, opts) {
            world.render_dispatches++;
            const w = Math.ceil(cssW * dpr);
            const h = Math.ceil(cssW * dpr / 0.7);
            world.render_px += w * h;
            host.calls.push({ pageNum, cssW, dpr, opts });
            return { bitmap: makeBitmap(world, w, h), width: w, height: h };
        },
    };
    const pm = {
        pages_list: Array.from({ length: pages }, (_, i) => ({
            page_num: i + 1, render_mode: 'pdfjs', aspect_ratio: 0.7,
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
        SIDEBAR_THUMB_HD_MIN_DPR: HD_MIN,
        SIDEBAR_THUMB_HD_MAX_DPR: HD_MAX,
        SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO: 64,
        SIDEBAR_THUMB_ARCHIVE_MAX_BYTES: ARCH_BYTES,
        SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES: ARCH_ENTRIES,
        URL: world.url,
        window: world.win,
    };
    const M = (name, params = []) => methodFromSource(name, params, scope).bind(r);
    r._bitmap_cache_borrow = methodFromSource('_bitmap_cache_borrow', ['page_index']).bind(r);
    r._sidebar_thumb_dpr = M('_sidebar_thumb_dpr');
    r._sidebar_thumb_archive = M('_sidebar_thumb_archive');
    r._sidebar_thumb_archive_has = M('_sidebar_thumb_archive_has', ['page_index']);
    r._sidebar_thumb_archive_put = M('_sidebar_thumb_archive_put', ['page_index', 'url']);
    r._sidebar_thumb_archive_take = M('_sidebar_thumb_archive_take', ['page_index']);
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

async function single_entry({ display_dpr, hd, bitmap = false }) {
    const world = makeWorld({ display_dpr, hd });
    const r = makeReader(world, { pages: 1, bitmaps_every: bitmap ? 5 : 0 });
    const canvas = makeCanvas(world, { clientWidth: DISPLAY_W });
    await r._load_page_sidebar_thumbnail(0, canvas);
    return { world, r, canvas };
}

console.log('=== 1. 高清档分辨率（backing / 显示宽） ===');
{
    for (const dpr of [1, 2, 3]) {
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

async function run_session(archive_max) {
    const world = makeWorld({ archive_max });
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
    r2._sidebar_prefetch_idle = null;
    r2._sidebar_prefetch_window = null;
    r2._schedule_sidebar_thumb_prefetch = () => {};
    r2._sidebar_thumb_enqueue = (i) => { (w2.prefetch = w2.prefetch || []).push(i); };
    r2._sidebar_thumb_archive().entries.set(4, { url: 'blob:a', bytes: 1 });
    r2._sidebar_thumb_archive().entries.set(6, { url: 'blob:b', bytes: 1 });
    const pump = new Function('NAV_PRERENDER_DISTANCE', 'SIDEBAR_THUMB_MAX_W', 'document',
        'return function(){\n' + extractMethod(DR, '_pump_sidebar_thumb_prefetch') + '\n};')(
        10, CAP, { getElementById: () => null, createElement: () => ({ className: '', dataset: {} }) });
    pump.call(r2);
    ok('预取跳过二级缓存里已有的页',
        !(w2.prefetch || []).includes(4) && !(w2.prefetch || []).includes(6),
        JSON.stringify(w2.prefetch));
    ok('预取仍然入队没有缓存的页', (w2.prefetch || []).includes(5), JSON.stringify(w2.prefetch));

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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}
