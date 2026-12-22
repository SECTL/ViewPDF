/**
 * sidebar-thumb-sharpness.mjs —— 侧边栏缩略图「不糊」的执行型守卫
 *
 * 「糊」有四个来源，本文件逐一钉死（前三条可执行，第四条只做静态契约）：
 *  1. **放大**：canvas 的 backing store 小于 CSS 拉开的显示宽时，浏览器会把整张位图
 *     插值放大。旧代码固定按常量（曾为 240）栅格化，而条目实际显示宽约 278。
 *  2. **下采样质量**：把整页高清位图压到 ~280px 时，drawImage 默认
 *     imageSmoothingQuality='low' 每输出像素只读 2×2 源像素，6~8 倍缩小会抹掉
 *     细笔画、出摩尔纹。
 *  3. **复用**：正文/预渲染已经栅格化过该页时，缩略图必须直接借位图，不再派发
 *     一次 worker 渲染（否则既慢又糊）。
 *  4. **JPEG 质量**：0.7 是编码损失，但抬高它只增字节与编码时间、不减栅格工作量，
 *     本次没有可抵消的省法，故保持不变（图片页路径本来就是 0.85）。
 *
 * 性能口径（加权工作量，权重依据见 WEIGHTS 处）必须 ≤ 基线：清晰度只能来自
 * 「同样的像素、更好的过滤/更准的尺寸」，不能靠偷偷加倍像素。
 *
 * 用法：node tests/sidebar-thumb-sharpness.mjs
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

/* ══════════ 常量与显示宽度（CSS 只读解析） ══════════ */

const CAP = Number(/const SIDEBAR_THUMB_MAX_W = (\d+)/.exec(DR)?.[1]);
const DEFAULT_ASPECT = Number(/const SIDEBAR_ITEM_DEFAULT_ASPECT = ([\d.]+)/.exec(DR)?.[1]);
// 尺寸入口执行的两道上限：条目高度上限在 constants.js，设备像素预算在 sidebar.js
// 的模块常量里（写成算式，按源码求值，改常量本身也会反映到执行断言）。
const ITEM_MAX_H = Number(/const SIDEBAR_ITEM_MAX_H = (\d+)/.exec(DR)?.[1]);
const DEV_PX_EXPR = /const SIDEBAR_THUMB_MAX_DEV_PIXELS = ([^;]+);/.exec(DR)?.[1];
const DEV_PX = DEV_PX_EXPR ? Function('return ' + DEV_PX_EXPR)() : NaN;
ok('栅格宽度上限常量可解析', CAP > 0 && DEFAULT_ASPECT > 0, `cap=${CAP} aspect=${DEFAULT_ASPECT}`);
ok('高度上限与设备像素预算可解析', ITEM_MAX_H > 0 && DEV_PX > 0, `maxH=${ITEM_MAX_H} devPx=${DEV_PX}`);

const CSS = fs.readFileSync('src/styles.css', 'utf8').replace(/\r\n/g, '\n');
const THEME = fs.readFileSync('src/themes/theme.css', 'utf8').replace(/\r\n/g, '\n');

function cssRule(css, selector) {
    const i = css.indexOf('\n' + selector + ' {');
    if (i < 0) throw new Error('CSS 规则缺失: ' + selector);
    const j = css.indexOf('}', i);
    return css.slice(i, j + 1);
}
const SIDEBAR_RULE = cssRule(CSS, '.dr-page-sidebar');
const CONTENT_RULE = cssRule(CSS, '.dr-page-sidebar-content');
const ITEM_RULE = cssRule(CSS, '.dr-page-sidebar-item');
const SPACING_XS = Number(/--spacing-xs:\s*(\d+)px/.exec(THEME)?.[1]);

const sidebar_w = Number(/width:\s*(\d+)px/.exec(SIDEBAR_RULE)?.[1]);
const sidebar_border = Number(/border:\s*(\d+)px/.exec(SIDEBAR_RULE)?.[1]);
const item_border = Number(/border:\s*(\d+)px/.exec(ITEM_RULE)?.[1]);
// 内容区内边距只认 --spacing-xs（改成别的写法就当场炸，而不是静默算错）
if (!/padding:\s*var\(--spacing-xs\)/.test(CONTENT_RULE) || !(SPACING_XS > 0)) {
    throw new Error('无法解析 .dr-page-sidebar-content 的内边距（应仍为 var(--spacing-xs)）');
}
// 全局 border-box 是下面这条减法的前提
if (!/:where\(body, body \*\)\s*\{[^}]*box-sizing:\s*border-box/s.test(CSS)) {
    throw new Error('全局 border-box 重置缺失，显示宽推导不成立');
}
// 条目实际显示宽 = 侧边栏宽 - 两侧边框 - 内容区左右内边距 - 条目两侧边框
const DISPLAY_W = sidebar_w - 2 * sidebar_border - 2 * SPACING_XS - 2 * item_border;

ok('侧边栏显示宽已量化', DISPLAY_W > 0, `display=${DISPLAY_W}`);
ok('显示宽 ≤ 栅格上限（否则 CSS 会把位图放大）', DISPLAY_W <= CAP,
    `display=${DISPLAY_W} cap=${CAP}`);

/* ══════════ mock 工具 ══════════ */

function makeURL() {
    let n = 0;
    return {
        created: [], revoked: [],
        createObjectURL(blob) {
            const u = 'blob:mock-' + (++n);
            this.created.push(u);
            return u;
        },
        revokeObjectURL(u) { this.revoked.push(u); },
    };
}

function makeBitmap(w, h) {
    return { width: w, height: h, closeCount: 0, close() { this.closeCount++; } };
}

/**
 * 缩略图画布 mock。
 * 2d 上下文记录：drawImage 的目标矩形（工作量台账）、fillRect 与当时的 fillStyle
 * （白底口径）、setTransform（坐标口径）、采样质量（清晰度守卫）。
 */
function makeCanvas({ clientWidth = 0, cssW = null, itemWidth = 0 } = {}) {
    const ctx = {
        fillStyle: '',
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        calls: [],
        setTransform(...a) { this.calls.push(['setTransform', ...a]); },
        fillRect(...a) { this.calls.push(['fillRect', this.fillStyle, ...a]); },
        drawImage(bm, ...a) { this.calls.push(['drawImage', bm, ...a]); },
    };
    const canvas = {
        tagName: 'CANVAS',
        width: 0, height: 0, style: {},
        dataset: cssW == null ? {} : { cssW: String(cssW) },
        clientWidth,
        classList: { add() {}, remove() {} },
        closest(sel) {
            return sel === '.dr-page-sidebar-item' && itemWidth > 0
                ? { clientWidth: itemWidth, classList: { remove() {} }, setAttribute() {} }
                : null;
        },
        getContext() { return ctx; },
        replaceWith(el) { canvas.replacedWith = el; },
        toBlob(cb, type, quality) {
            canvas.blobArgs = { type, quality };
            canvas.encodeCount = (canvas.encodeCount || 0) + 1;
            cb({ tag: 'blob' });
        },
        ctx,
    };
    return canvas;
}

const draw_calls = (canvas) => canvas.ctx.calls.filter(c => c[0] === 'drawImage');
/** drawImage 的目标像素面积（dw × dh）：calls 形如 ['drawImage', bitmap, dx, dy, dw, dh] */
const draw_px = (canvas) => draw_calls(canvas)
    .reduce((a, c) => a + c[4] * c[5], 0);
const canvas_px = (canvas) => canvas.width * canvas.height;

/**
 * 一个最小的「阅读器 + 页面缓存」世界。
 * 每个被实际执行的方法都来自真实源码；未执行的方法用显式 spy 顶替。
 */
function makeReader({ pages = 1, aspect = 0.7, url = makeURL(), real_render = false } = {}) {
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
        _sidebar_thumbnail_cache_max: 30,
        _sidebar_thumb_gen: 0,
        _sidebar_thumb_cancelled: new Set(),
        _render_host: null,
        _page_rotation: 0,
        _pdf_page_cache: new Map(),
        evicts: 0,
        renderCalls: [],
        srcCalls: [],
        _sidebar_thumbnail_cache_evict() { r.evicts++; },
        _render_page_sidebar_pdf_thumbnail: async (i, el) => { r.renderCalls.push(i); },
        _set_sidebar_thumbnail_src(el, i, src) { r.srcCalls.push({ el, i, src }); el.src = src; },
        _sidebar_thumb_dpr: () => 1,
        _get_active_folder: () => ({ pdfDoc: {} }),
        _ensure_render_host: async () => r._render_host,
        _pdf_page_cache_evict() {},
        _page_view_rot: () => 0,
        _sidebar_thumb_enqueue() {},
    };
    r._bitmap_cache_borrow = methodFromSource('_bitmap_cache_borrow', ['page_index']).bind(r);
    // 尺寸/倍率统一入口：所有画布尺寸都经过它（高度夹取 + 设备像素预算）
    r._sidebar_thumb_canvas_size = methodFromSource('_sidebar_thumb_canvas_size',
        ['css_w', 'aspect'],
        {
            SIDEBAR_ITEM_MAX_H: ITEM_MAX_H,
            SIDEBAR_ITEM_DEFAULT_ASPECT: DEFAULT_ASPECT,
            SIDEBAR_THUMB_MAX_DEV_PIXELS: DEV_PX,
        }).bind(r);
    // 竞争分支（编码期间同页已被别的路径填进缓存）要撤销手里的 URL
    r._sidebar_revoke_thumb_url = methodFromSource('_sidebar_revoke_thumb_url',
        ['url'], { URL: url }).bind(r);
    r._sidebar_paint_cached_bitmap = methodFromSource('_sidebar_paint_cached_bitmap',
        ['page_index', 'thumb_el'],
        { SIDEBAR_THUMB_MAX_W: CAP, SIDEBAR_ITEM_DEFAULT_ASPECT: DEFAULT_ASPECT, SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO: 64, URL: url }).bind(r);
    r._sidebar_apply_page_bitmap_thumb = methodFromSource('_sidebar_apply_page_bitmap_thumb',
        ['page_index', 'thumb_el'], { URL: url }).bind(r);
    r._load_page_sidebar_thumbnail = methodFromSource('_load_page_sidebar_thumbnail',
        ['page_index', 'img']).bind(r);
    if (real_render) {
        r._render_page_sidebar_pdf_thumbnail = methodFromSource('_render_page_sidebar_pdf_thumbnail',
            ['page_index', 'canvas'],
            { SIDEBAR_THUMB_MAX_W: CAP, SIDEBAR_ITEM_DEFAULT_ASPECT: DEFAULT_ASPECT, URL: url }).bind(r);
    }
    r._url = url;
    return r;
}

const put_bitmap = (r, i, bitmap, extra = {}) => r._page_bitmap_cache.set(i, {
    bitmap, css_w: 900, dpr: 2, bytes: 1, last_use: 1,
    pm: r.page_manager, placeholder: false, ...extra,
});

/** 渲染线程宿主 mock：记录请求，返回按请求尺寸栅格化的位图（面积即真实栅格像素） */
function attachHost(r, aspect) {
    const host = {
        available: true,
        opened: 0,
        calls: [],
        async ensure_document() { host.opened++; return true; },
        async render(pageNum, cssW, dpr, isPrerender, rotation, opts) {
            const w = Math.ceil(cssW * dpr);
            const h = Math.ceil(cssW * dpr / aspect);
            const bitmap = makeBitmap(w, h);
            host.calls.push({ pageNum, cssW, dpr, isPrerender, opts, bitmap });
            return { bitmap, width: w, height: h };
        },
    };
    r._render_host = host;
    return host;
}

/* ══════════ 1. 放大倍数：backing store ≥ 显示宽 ══════════ */
console.log('=== 1. 放大倍数 ===');
{
    const bm = makeBitmap(1600, 2286);
    // 1a. 已上屏条目：clientWidth 就是真实显示宽
    const r1 = makeReader();
    put_bitmap(r1, 0, bm);
    const c1 = makeCanvas({ clientWidth: DISPLAY_W });
    await r1._load_page_sidebar_thumbnail(0, c1);
    ok('复用路径 backing 不小于显示宽', c1.width >= DISPLAY_W, `backing=${c1.width} display=${DISPLAY_W}`);
    ok('复用路径有效放大倍数 ≤ 1', c1.width / DISPLAY_W <= 1, `scale=${c1.width / DISPLAY_W}`);

    // 1b. 游离画布（后台预取）：没有布局，按显式 dataset.cssW
    const r2 = makeReader();
    put_bitmap(r2, 0, bm);
    const c2 = makeCanvas({ cssW: CAP });
    await r2._load_page_sidebar_thumbnail(0, c2);
    ok('游离画布按 dataset.cssW 栅格化', c2.width === Math.ceil(CAP), `backing=${c2.width}`);
    ok('游离画布也不小于显示宽', c2.width >= DISPLAY_W);

    // 1c. 量不到显示宽（条目在隐藏的标签页里 / 未布局）：
    //     兜底必须是上限而不是旧的 180（180 < 278 就是放大）
    const r3 = makeReader();
    put_bitmap(r3, 0, bm);
    const c3 = makeCanvas({});
    await r3._load_page_sidebar_thumbnail(0, c3);
    ok('量不到显示宽时按上限栅格化', c3.width >= DISPLAY_W,
        `backing=${c3.width} display=${DISPLAY_W}`);

    // 1d. 条目已布局但 canvas 自身 clientWidth 为 0：读条目宽
    const r4 = makeReader();
    put_bitmap(r4, 0, bm);
    const c4 = makeCanvas({ clientWidth: 0, itemWidth: DISPLAY_W });
    await r4._load_page_sidebar_thumbnail(0, c4);
    ok('canvas 未布局时回退条目显示宽', c4.width === DISPLAY_W, `backing=${c4.width}`);
}

/* ══════════ 2. 下采样质量：四条绘制路径都 high ══════════ */
console.log('\n=== 2. 下采样质量 ===');
{
    // 2a. 复用路径
    const r = makeReader();
    put_bitmap(r, 0, makeBitmap(1600, 2286));
    const c = makeCanvas({ clientWidth: DISPLAY_W });
    await r._load_page_sidebar_thumbnail(0, c);
    ok('复用路径：平滑开启且质量 high',
        c.ctx.imageSmoothingEnabled === true && c.ctx.imageSmoothingQuality === 'high',
        `enabled=${c.ctx.imageSmoothingEnabled} quality=${c.ctx.imageSmoothingQuality}`);

    // 2b. 渲染线程路径
    const rw = makeReader({ real_render: true });
    attachHost(rw, 0.7);
    const cw = makeCanvas({ clientWidth: DISPLAY_W });
    await rw._render_page_sidebar_pdf_thumbnail(0, cw);
    ok('渲染线程路径：平滑开启且质量 high',
        cw.ctx.imageSmoothingEnabled === true && cw.ctx.imageSmoothingQuality === 'high',
        `enabled=${cw.ctx.imageSmoothingEnabled} quality=${cw.ctx.imageSmoothingQuality}`);

    // 2c. 主线程回退路径（渲染线程不可用）
    const rf = makeReader({ real_render: true });
    rf._get_active_folder = () => ({
        pdfDoc: {
            getPage: async () => ({
                getViewport: ({ scale = 1 } = {}) => ({ width: 600 * scale, height: 848 * scale }),
                render: () => ({ promise: Promise.resolve() }),
                cleanup() {},
            }),
        },
    });
    const cf = makeCanvas({ clientWidth: DISPLAY_W });
    await rf._render_page_sidebar_pdf_thumbnail(0, cf);
    ok('主线程回退路径：平滑开启且质量 high',
        cf.ctx.imageSmoothingEnabled === true && cf.ctx.imageSmoothingQuality === 'high',
        `enabled=${cf.ctx.imageSmoothingEnabled} quality=${cf.ctx.imageSmoothingQuality}`);

    // 2d. 图片页路径
    const ri = makeReader();
    const ci = makeCanvas({ clientWidth: DISPLAY_W });
    const image_doc = { createElement: () => ci };
    class FakeImage {
        constructor() { this.naturalWidth = 0; this.naturalHeight = 0; }
        set src(v) {
            this.naturalWidth = 4000;
            this.naturalHeight = 3000;
            this.onload?.();
        }
    }
    const make_image_thumb = methodFromSource('_sidebar_make_image_thumb',
        ['page_index', 'src', 'thumb_el'],
        { SIDEBAR_THUMB_MAX_W: CAP, SIDEBAR_ITEM_DEFAULT_ASPECT: DEFAULT_ASPECT, URL: r._url, document: image_doc, Image: FakeImage }).bind(ri);
    await make_image_thumb(0, 'file:///scan.png', ci);
    ok('图片页路径：平滑开启且质量 high',
        ci.ctx.imageSmoothingEnabled === true && ci.ctx.imageSmoothingQuality === 'high',
        `enabled=${ci.ctx.imageSmoothingEnabled} quality=${ci.ctx.imageSmoothingQuality}`);
    ok('图片页也按显示宽栅格化', ci.width === DISPLAY_W, `backing=${ci.width}`);

    // 源码计数：每条 drawImage 路径都必须显式设置，新增路径不能漏
    const high_sites = (DR.match(/imageSmoothingQuality = 'high'/g) || []).length;
    ok('四条绘制路径都显式设置了高质量采样', high_sites === 4, `sites=${high_sites}`);
    ok('不再出现低质量采样赋值', !/imageSmoothingQuality = 'low'/.test(DR));
    ok('旧 180 兜底已全部移除', !/\|\| 180/.test(DR));
}

/* ══════════ 3. 复用命中不再派发渲染 ══════════ */
console.log('\n=== 3. 复用优先 ===');
{
    const r = makeReader();
    put_bitmap(r, 0, makeBitmap(1600, 2286));
    await r._load_page_sidebar_thumbnail(0, makeCanvas({ clientWidth: DISPLAY_W }));
    ok('命中复用不再派发渲染', r.renderCalls.length === 0, `renderCalls=${JSON.stringify(r.renderCalls)}`);

    // 反证：没有位图时必须派发（证明上面的 0 不是 spy 失效）
    const r2 = makeReader();
    await r2._load_page_sidebar_thumbnail(0, makeCanvas({ clientWidth: DISPLAY_W }));
    ok('未命中时仍会派发渲染', r2.renderCalls.length === 1, `renderCalls=${r2.renderCalls.length}`);
}

/* ══════════ 4. 加权工作量 ≤ 基线 ══════════ */
console.log('\n=== 4. 加权工作量 ===');
{
    // 权重依据（以「一个目标像素」为 1 单位）：
    //  - render 2.0：worker 派发 = getPage + operator list + 矢量栅格化。
    //    源码注释记录的历史实测是每页 24~45ms，而一次 278px 画布的过滤 blit
    //    + JPEG 编码合计约 1~2ms，取 2 倍是保守下限。
    //  - draw 1.0：一次带过滤的 drawImage，按目标像素计。
    //  - canvas 1.0：backing store 每像素 4 字节；按像素面积计一次分配。
    //  - encode 0.5：JPEG 编码按像素线性，常数远小于栅格化，取一半。
    const WEIGHTS = { render: 2, draw: 1, canvas: 1, encode: 0.5 };
    const score = (l) => l.render_px * WEIGHTS.render + l.draw_px * WEIGHTS.draw
        + l.canvas_px * WEIGHTS.canvas + l.encode_px * WEIGHTS.encode;

    // 场景：两页（一页有位图可复用，一页必须走渲染线程），目标 278 × round(278/0.7)
    const TPX = DISPLAY_W * Math.round(DISPLAY_W / 0.7);
    // 基线 = 复用页(draw+canvas+encode) + 渲染页(render+draw+canvas+encode)
    //      = 2.5 TPX + 4.5 TPX = 7 TPX
    // 这是改动前后**同一套操作**的台账：本次优化只换过滤质量/尺寸口径，
    // 不增加任何像素、派发或画布分配；谁把 dpr 翻倍或重复绘制，这里立刻超线。
    const BASELINE_WORK = 7 * TPX;

    const url = makeURL();
    const r = makeReader({ pages: 2, url, real_render: true });
    put_bitmap(r, 0, makeBitmap(1600, 2286));
    const host = attachHost(r, 0.7);
    const c0 = makeCanvas({ clientWidth: DISPLAY_W });
    const c1 = makeCanvas({ clientWidth: DISPLAY_W });
    await r._load_page_sidebar_thumbnail(0, c0);
    await r._load_page_sidebar_thumbnail(1, c1);

    const ledger = {
        render_px: host.calls.reduce((a, c) => a + c.bitmap.width * c.bitmap.height, 0),
        draw_px: draw_px(c0) + draw_px(c1),
        canvas_px: canvas_px(c0) + canvas_px(c1),
        encode_px: (c0.encodeCount || 0) * canvas_px(c0) + (c1.encodeCount || 0) * canvas_px(c1),
    };
    const measured = score(ledger);
    ok('加权工作量不超过基线', measured <= BASELINE_WORK * 1.05,
        `measured=${Math.round(measured)} baseline=${BASELINE_WORK} (+${((measured / BASELINE_WORK - 1) * 100).toFixed(1)}%)`);
    // 双侧：台账若漏记（例如 drawImage 没被统计），单侧 ≤ 断言会静默通过
    ok('工作量台账没有漏记', measured >= BASELINE_WORK * 0.95,
        `measured=${Math.round(measured)} baseline=${BASELINE_WORK}`);
    ok('复用页确实没有产生渲染工作量', !host.calls.some(c => c.pageNum === 1));

    // 同样的页、同样的目标：render 请求的宽度就是显示宽（不是常量也不是 2x）
    ok('渲染请求宽度 = 显示宽 × 1x',
        host.calls.every(c => c.cssW === DISPLAY_W && c.dpr === 1),
        JSON.stringify(host.calls.map(c => ({ w: c.cssW, d: c.dpr }))));
    ok('缩略图走独立车道与合流通道',
        host.calls.every(c => c.opts?.lane === 'thumb' && c.opts?.coalesce_key === 'thumb'));
}

/* ══════════ 5. 与既有渲染路径同一口径 ══════════ */
console.log('\n=== 5. 口径一致 ===');
{
    // 同一页、同一目标：复用路径 vs 渲染线程路径
    const r_reuse = makeReader();
    put_bitmap(r_reuse, 0, makeBitmap(1600, 2286));
    const via_reuse = makeCanvas({ clientWidth: DISPLAY_W });
    await r_reuse._load_page_sidebar_thumbnail(0, via_reuse);

    const r_render = makeReader({ real_render: true });
    attachHost(r_render, 0.7);
    const via_render = makeCanvas({ clientWidth: DISPLAY_W });
    await r_render._render_page_sidebar_pdf_thumbnail(0, via_render);

    ok('复用与渲染画布尺寸一致（±1px 取整）',
        Math.abs(via_reuse.width - via_render.width) <= 1 &&
        Math.abs(via_reuse.height - via_render.height) <= 1,
        `${via_reuse.width}x${via_reuse.height} vs ${via_render.width}x${via_render.height}`);

    const d_reuse = draw_calls(via_reuse)[0];
    const d_render = draw_calls(via_render)[0];
    // drawImage(bitmap, dx, dy, dw, dh)
    ok('复用与渲染装入框/偏移一致（±1px 取整）',
        !!d_reuse && !!d_render &&
        Math.abs(d_reuse[2] - d_render[2]) <= 1 && Math.abs(d_reuse[3] - d_render[3]) <= 1 &&
        Math.abs(d_reuse[4] - d_render[4]) <= 1 && Math.abs(d_reuse[5] - d_render[5]) <= 1,
        `reuse=${JSON.stringify(d_reuse?.slice(2))} render=${JSON.stringify(d_render?.slice(2))}`);

    const fill = (c) => c.ctx.calls.find(x => x[0] === 'fillRect');
    ok('白底铺满整张画布',
        fill(via_reuse)?.[1] === '#fff' && fill(via_reuse)?.[2] === 0 && fill(via_reuse)?.[3] === 0 &&
        fill(via_reuse)?.[4] === via_reuse.width && fill(via_reuse)?.[5] === via_reuse.height,
        JSON.stringify(fill(via_reuse)));
    ok('复用路径显式复位变换矩阵',
        via_reuse.ctx.calls.some(x => x[0] === 'setTransform' && x.slice(1).join(',') === '1,0,0,1,0,0'));

    // 装入框必须「装进去」：源位图比例与画布不一致时目标矩形不得越界。
    // 这条专抓 min→max 之类的口径漂移（同比例时两者恰好相等，看不出来）。
    const r_mis = makeReader();
    put_bitmap(r_mis, 0, makeBitmap(1600, 400)); // 横版位图进竖版画布
    const c_mis = makeCanvas({ clientWidth: DISPLAY_W });
    await r_mis._load_page_sidebar_thumbnail(0, c_mis);
    const d_mis = draw_calls(c_mis)[0];
    ok('装入框不越界（源比例不一致时仍装得下）',
        !!d_mis && d_mis[2] >= 0 && d_mis[3] >= 0 &&
        d_mis[2] + d_mis[4] <= c_mis.width && d_mis[3] + d_mis[5] <= c_mis.height,
        JSON.stringify(d_mis?.slice(2)) + ` canvas=${c_mis.width}x${c_mis.height}`);
    ok('装入框居中（偏移 = 剩余空间的一半）',
        !!d_mis &&
        Math.abs(d_mis[2] - (c_mis.width - d_mis[4]) / 2) <= 1 &&
        Math.abs(d_mis[3] - (c_mis.height - d_mis[5]) / 2) <= 1,
        JSON.stringify(d_mis?.slice(2)) + ` canvas=${c_mis.width}x${c_mis.height}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}
