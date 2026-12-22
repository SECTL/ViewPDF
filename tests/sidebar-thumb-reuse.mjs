/**
 * sidebar-thumb-reuse.mjs —— 侧边栏复用正文/预渲染位图的执行型守卫
 *
 * 需求：阅读器已经合成（或只是预加载）了某页的整页位图时，侧边栏缩略图直接
 * 复用它，不再派发一次 worker 渲染；只有缓存里根本没有该页时才走原渲染链路。
 *
 * 本文件把真实源码切出来配 mock 执行，证明：
 *   1. 命中时 _render_page_sidebar_pdf_thumbnail 一次都不被调用，画布内容来自
 *      缓存位图，blob URL 照常写入 _sidebar_thumbnail_cache 并贴到条目上；
 *   2. 预取（游离 canvas，不在 DOM 上）与未上屏的预加载页同样复用；
 *   3. 未命中/无效位图/占位半成品/位图小于目标画布时才派发渲染；
 *   4. 复用**绝不 close** 缓存位图（计数为 0），自建位图仍在 finally 里 close；
 *   5. 复用与渲染两条路径对同一页产出的画布尺寸、装入框 dw/dh/偏移、drawImage
 *      源矩形、JPEG 参数完全一致（外观等价）；
 *   6. 仍在单飞队列里：同页并发入队只消费一次；
 *   7. 代号变更（关侧边栏/旋转/换文档）后旧缩略图不写回，已生成的 URL 被释放。
 *
 * 用法：node tests/sidebar-thumb-reuse.mjs
 */
import { read_reader_source_from_env } from './_reader-source.mjs';

const DR = read_reader_source_from_env().replace(/\r\n/g, '\n');

const ITEM_MAX_H = Number(/const SIDEBAR_ITEM_MAX_H = (\d+)/.exec(DR)?.[1]);
const MAX_DEV_PX = Number(/const SIDEBAR_THUMB_MAX_DEV_PIXELS = ([^;]+);/.exec(DR)?.[1]
    ?.replace(/\s/g, '').split('*').reduce((a, b) => a * Number(b), 1));

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const tick = () => new Promise(r => setTimeout(r, 0));

/** 花括号配平切方法体（仓库惯用） */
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

/** 从拼接源码里取方法体，配 scope 里的名字重新编译成函数（未 bind） */
function methodFromSource(name, params = [], scope = {}) {
    const keys = Object.keys(scope);
    const is_async = new RegExp('^    async\\s+' + name + '\\s*\\(', 'm').test(DR);
    const outer = new Function(...keys,
        'return ' + (is_async ? 'async ' : '') + 'function(' + params.join(', ') + '){\n'
        + extractMethod(DR, name) + '\n}');
    return outer(...keys.map(k => scope[k]));
}

/* ══════════ mock 工具 ══════════ */

function makeURL() {
    let n = 0;
    return {
        created: [], revoked: [],
        createObjectURL(blob) {
            const u = 'blob:mock-' + (++n) + '-' + (blob?.tag || 'x');
            this.created.push(u);
            return u;
        },
        revokeObjectURL(u) { this.revoked.push(u); },
    };
}

function makeBitmap(w, h) {
    return { width: w, height: h, closeCount: 0, close() { this.closeCount++; } };
}

/** 缩略图画布 mock：记录 2d 上下文调用，toBlob 可同步或延迟回调 */
function makeCanvas({ clientWidth = 0, cssW = null, connected = true } = {}) {
    const ctx = {
        fillStyle: '', calls: [],
        setTransform(...a) { this.calls.push(['setTransform', ...a]); },
        fillRect(...a) { this.calls.push(['fillRect', ...a]); },
        drawImage(bm, ...a) { this.calls.push(['drawImage', bm, ...a]); },
    };
    const canvas = {
        tagName: 'CANVAS', isConnected: connected,
        width: 0, height: 0, style: {},
        dataset: cssW == null ? {} : { cssW: String(cssW) },
        clientWidth,
        classList: { add() {}, remove() {} },
        closest() { return null; },
        getContext() { return ctx; },
        replaceWith(el) { canvas.replacedWith = el; },
        toBlob(cb, type, quality) {
            canvas.blobArgs = { type, quality };
            if (canvas.deferBlob) { canvas.pendingBlob = cb; return; }
            cb(canvas.nullBlob ? null : { tag: 'blob' });
        },
        ctx,
    };
    return canvas;
}

function makeReader({ pages = 1, url = makeURL(), real_render = false } = {}) {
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
        _sidebar_thumbnail_cache_max: 30,
        _sidebar_thumb_gen: 0,
        _sidebar_thumb_cancelled: new Set(),
        evicts: 0,
        renderCalls: [],
        srcCalls: [],
        draws: [],
        _render_host: null,
        _page_rotation: 0,
        _pdf_page_cache: new Map(),
        _sidebar_thumbnail_cache_evict() { r.evicts++; },
        _render_page_sidebar_pdf_thumbnail: async (i, el) => { r.renderCalls.push(i); },
        _set_sidebar_thumbnail_src(el, i, src) { r.srcCalls.push({ el, i, src }); el.src = src; },
        _sidebar_thumb_dpr: () => 1,
        _sidebar_revoke_thumb_url(u) { url.revokeObjectURL(u); },
        _get_active_folder: () => ({ pdfDoc: {} }),
        _ensure_render_host: async () => r._render_host,
        _pdf_page_cache_evict() {},
        _page_view_rot: () => 0,
    };
    r._bitmap_cache_borrow = methodFromSource('_bitmap_cache_borrow', ['page_index']).bind(r);
    r._sidebar_thumb_canvas_size = methodFromSource('_sidebar_thumb_canvas_size', ['css_w', 'aspect'], {
        SIDEBAR_ITEM_MAX_H: ITEM_MAX_H,
        SIDEBAR_THUMB_MAX_DEV_PIXELS: MAX_DEV_PX,
        SIDEBAR_ITEM_DEFAULT_ASPECT: 0.707,
    }).bind(r);
    r._sidebar_paint_cached_bitmap = methodFromSource('_sidebar_paint_cached_bitmap',
        ['page_index', 'thumb_el'],
        { SIDEBAR_THUMB_MAX_W: 240, SIDEBAR_ITEM_DEFAULT_ASPECT: 0.707, SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO: 64, URL: url }).bind(r);
    r._sidebar_apply_page_bitmap_thumb = methodFromSource('_sidebar_apply_page_bitmap_thumb',
        ['page_index', 'thumb_el'], { URL: url }).bind(r);
    r._load_page_sidebar_thumbnail = methodFromSource('_load_page_sidebar_thumbnail',
        ['page_index', 'img']).bind(r);
    if (real_render) {
        r._render_page_sidebar_pdf_thumbnail = methodFromSource('_render_page_sidebar_pdf_thumbnail',
            ['page_index', 'canvas'],
            { SIDEBAR_THUMB_MAX_W: 240, SIDEBAR_ITEM_DEFAULT_ASPECT: 0.707, URL: url }).bind(r);
    }
    r._url = url;
    return r;
}

const put = (r, i, bitmap, extra = {}) => r._page_bitmap_cache.set(i, {
    bitmap, css_w: 900, dpr: 2, bytes: 1, last_use: 1,
    pm: r.page_manager, placeholder: false, ...extra,
});

const drawCalls = (canvas) => canvas.ctx.calls.filter(c => c[0] === 'drawImage');

/** 侧边栏条目/子节点的极简 DOM 替身：只为条目缓存的 LRU 压力测试服务。 */
function makeItemEl(tag) {
    const el = {
        tagName: String(tag).toUpperCase(), children: [], parentNode: null,
        dataset: {}, style: {}, className: '', textContent: '', isConnected: true,
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
            toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); },
            contains(c) { return this._s.has(c); },
        },
        appendChild(c) { this.children.push(c); c.parentNode = this; return c; },
        querySelector() { return null; },
        contains(x) { return x === this || this.children.includes(x); },
        setAttribute() {},
    };
    return el;
}

/* ══════════ 1. 只读借用访问器 ══════════ */
console.log('=== 1. _bitmap_cache_borrow ===');
{
    const r = makeReader();
    const bm = makeBitmap(800, 1000);
    put(r, 0, bm, { last_use: 123 });
    const e = r._bitmap_cache_borrow(0);
    ok('同文档条目可借用', e && e.bitmap === bm);
    ok('借用不刷新 LRU 顺序（last_use 不变）', e.last_use === 123, `last_use=${e.last_use}`);

    put(r, 1, makeBitmap(10, 10), { pm: {} });
    ok('跨文档条目不复用', r._bitmap_cache_borrow(1) === null);

    put(r, 2, makeBitmap(0, 0));
    ok('零尺寸位图视为未命中', r._bitmap_cache_borrow(2) === null);

    ok('没有条目时返回 null', r._bitmap_cache_borrow(9) === null);
}

/* ══════════ 2. 命中：不派发 worker，画布来自缓存位图 ══════════ */
console.log('\n=== 2. 命中路径 ===');
{
    const r = makeReader();
    const bm = makeBitmap(800, 1000);
    put(r, 0, bm);
    const canvas = makeCanvas({ clientWidth: 180 });
    await r._load_page_sidebar_thumbnail(0, canvas);

    ok('缓存命中时不派发 worker 渲染', r.renderCalls.length === 0,
        `renderCalls=${JSON.stringify(r.renderCalls)}`);
    const dc = drawCalls(canvas);
    ok('画布内容来自缓存位图', dc.length === 1 && dc[0][1] === bm);
    ok('缩略图按 JPEG 0.7 编码',
        canvas.blobArgs?.type === 'image/jpeg' && canvas.blobArgs?.quality === 0.7,
        JSON.stringify(canvas.blobArgs));
    ok('结果写入缩略图缓存并贴到条目上',
        r._sidebar_thumbnail_cache.get(0) === r.srcCalls[0]?.src &&
        r.srcCalls[0]?.src === r._url.created[0], `src=${r.srcCalls[0]?.src}`);
    ok('复用不 close 缓存位图', bm.closeCount === 0, `close=${bm.closeCount}`);
    ok('命中路径也不重置页面缓存结构', r._sidebar_thumbnail_cache.size === 1);
}

/* ══════════ 3. 预取（游离 canvas）/ 未上屏页同样复用 ══════════ */
console.log('\n=== 3. 预取与预加载 ===');
{
    const r = makeReader();
    const bm = makeBitmap(800, 1000);
    put(r, 0, bm);
    const page = r.page_manager.pages_list[0];
    page.is_visible = false; // 只有缓存，没有上屏
    const detached = makeCanvas({ connected: false, cssW: 240 });
    await r._load_page_sidebar_thumbnail(0, detached);
    ok('预取路径（游离 canvas）同样复用',
        r.renderCalls.length === 0 && drawCalls(detached).length === 1);
    ok('预加载页（未上屏）同样复用', page.is_visible === false && r._sidebar_thumbnail_cache.has(0));
    ok('预取复用也不 close 缓存位图', bm.closeCount === 0);
}

/* ══════════ 4. 未命中 / 质量不达标时回退渲染 ══════════ */
console.log('\n=== 4. 回退路径 ===');
{
    const r = makeReader();
    const canvas = makeCanvas({ clientWidth: 180 });
    await r._load_page_sidebar_thumbnail(0, canvas);
    ok('缓存未命中时才派发 worker', r.renderCalls.length === 1, `renderCalls=${r.renderCalls.length}`);

    const r2 = makeReader();
    put(r2, 0, makeBitmap(0, 0));
    await r2._load_page_sidebar_thumbnail(0, makeCanvas({ clientWidth: 180 }));
    ok('无效位图（宽高 0）回退渲染', r2.renderCalls.length === 1);

    const r3 = makeReader();
    put(r3, 0, makeBitmap(800, 1000), { placeholder: true });
    const c3 = makeCanvas({ clientWidth: 180 });
    await r3._load_page_sidebar_thumbnail(0, c3);
    ok('占位（0.5x 半成品）不复用', r3.renderCalls.length === 1 && drawCalls(c3).length === 0);

    const r4 = makeReader();
    put(r4, 0, makeBitmap(100, 100));
    const c4 = makeCanvas({ clientWidth: 180 });
    await r4._load_page_sidebar_thumbnail(0, c4);
    ok('位图小于目标画布时不放大（回退渲染）',
        r4.renderCalls.length === 1 && drawCalls(c4).length === 0);

    const r5 = makeReader();
    put(r5, 0, makeBitmap(800, 1000));
    const c5 = makeCanvas({ clientWidth: 180 });
    c5.nullBlob = true;
    await r5._load_page_sidebar_thumbnail(0, c5);
    ok('编码失败（toBlob 空）回退渲染',
        r5.renderCalls.length === 1 && r5._sidebar_thumbnail_cache.size === 0);

    // 源位图远大于目标：高质量下采样的 mipmap 成本 ∝ 源像素，已超过重渲染成本
    const r6 = makeReader();
    put(r6, 0, makeBitmap(8000, 10000));
    const c6 = makeCanvas({ clientWidth: 180 });
    await r6._load_page_sidebar_thumbnail(0, c6);
    ok('源位图远大于目标时放弃复用（回退渲染）',
        r6.renderCalls.length === 1 && drawCalls(c6).length === 0);
}

/* ══════════ 5. 等价性：复用路径 vs 渲染路径 ══════════ */
console.log('\n=== 5. 外观等价 ===');
{
    // 两条路径各用一份同尺寸位图/独立文档：渲染路径会把位图所有权转移给缓存，
    // 再用同一份位图做复用比较就分不清是谁画的。
    const r_render = makeReader({ real_render: true });
    r_render._render_host = {
        available: true,
        ensure_document: async () => true,
        render: async () => ({ bitmap: makeBitmap(800, 1000), width: 800, height: 1000 }),
    };
    const via_render = makeCanvas({ clientWidth: 180 });
    await r_render._render_page_sidebar_pdf_thumbnail(0, via_render);

    const r_reuse = makeReader();
    put(r_reuse, 0, makeBitmap(800, 1000));
    const via_reuse = makeCanvas({ clientWidth: 180 });
    await r_reuse._load_page_sidebar_thumbnail(0, via_reuse);

    ok('复用与渲染路径画布尺寸一致',
        via_render.width === via_reuse.width && via_render.height === via_reuse.height,
        `${via_render.width}x${via_render.height} vs ${via_reuse.width}x${via_reuse.height}`);

    const norm = (c) => c.ctx.calls.map(([name, first, ...rest]) =>
        name === 'drawImage' ? [name, '<bitmap>', ...rest] : [name, first, ...rest]);
    const rd = drawCalls(via_render)[0], ud = drawCalls(via_reuse)[0];
    // drawImage(bitmap, dx, dy, dw, dh)：源矩形都是整张位图（5 参数形式），
    // 位图宽高相同 → 源矩形相同；比较的是装入框的 dw/dh 与偏移。
    ok('复用与渲染路径装入框（dw/dh/偏移）一致',
        JSON.stringify(rd.slice(2)) === JSON.stringify(ud.slice(2)),
        `${JSON.stringify(rd.slice(2))} vs ${JSON.stringify(ud.slice(2))}`);
    ok('复用与渲染路径 drawImage 源矩形一致',
        rd[1].width === ud[1].width && rd[1].height === ud[1].height &&
        JSON.stringify(norm(via_render)) === JSON.stringify(norm(via_reuse)));
    ok('复用与渲染路径编码参数一致',
        JSON.stringify(via_render.blobArgs) === JSON.stringify(via_reuse.blobArgs),
        `${JSON.stringify(via_render.blobArgs)} vs ${JSON.stringify(via_reuse.blobArgs)}`);
}

/* ══════════ 6. 位图生命周期：自建位图仍 close ══════════ */
console.log('\n=== 6. 生命周期 ===');
{
    const r = makeReader({ real_render: true });
    const self_bm = makeBitmap(800, 1000);
    r._render_host = {
        available: true,
        ensure_document: async () => true,
        render: async () => ({ bitmap: self_bm, width: 800, height: 1000 }),
    };
    await r._render_page_sidebar_pdf_thumbnail(0, makeCanvas({ clientWidth: 180 }));
    ok('自建位图仍在 finally 里 close', self_bm.closeCount === 1, `close=${self_bm.closeCount}`);
}

/* ══════════ 7. 单飞：同页并发只消费一次 ══════════ */
console.log('\n=== 7. 单飞队列 ===');
{
    const r = makeReader();
    put(r, 0, makeBitmap(800, 1000));
    r._sidebar_thumb_queue = [];
    r._sidebar_thumb_queued = new Set();
    r._sidebar_thumb_draining = false;
    r._sidebar_thumb_active = null;
    r._sidebar_thumb_exit_timers = new Map();
    r._sidebar_thumb_root = { isConnected: true, contains: () => true };
    r._sidebar_prefetch_window = null;
    r._thumbnail_observer = null;
    r._observed_thumbs = new Set();
    r._sidebar_thumb_item_stale = methodFromSource('_sidebar_thumb_item_stale', ['it']).bind(r);
    r._sidebar_thumb_cancel_render = methodFromSource('_sidebar_thumb_cancel_render', ['page_index', 'page']).bind(r);
    r._sidebar_thumb_prune = methodFromSource('_sidebar_thumb_prune').bind(r);
    r._sidebar_thumb_drain = methodFromSource('_sidebar_thumb_drain', [], { window: {} }).bind(r);
    r._sidebar_thumb_enqueue = methodFromSource('_sidebar_thumb_enqueue', ['page_index', 'img', 'prefetch']).bind(r);
    const real_load = r._load_page_sidebar_thumbnail;
    r.loadCount = 0;
    r._load_page_sidebar_thumbnail = (...a) => { r.loadCount++; return real_load(...a); };

    const a = makeCanvas({ connected: true }); a.deferBlob = true;
    const b = makeCanvas({ connected: true }); b.deferBlob = true;
    r._sidebar_thumb_enqueue(0, a);
    r._sidebar_thumb_enqueue(0, b);
    ok('同页并发只消费一次（仍在单飞队列里）',
        r._sidebar_thumb_queue.length === 0 && r.loadCount === 1,
        `queue=${r._sidebar_thumb_queue.length} loads=${r.loadCount}`);
    ok('复用命中后不再为同页派发渲染', r.renderCalls.length === 0);

    a.pendingBlob({ tag: 'blob' });
    await tick(); await tick(); await tick();
    ok('首条完成后队列排空、第二条未被消费',
        r._sidebar_thumb_queue.length === 0 && r.loadCount === 1 && drawCalls(b).length === 0,
        `queue=${r._sidebar_thumb_queue.length} loads=${r.loadCount} bDraws=${drawCalls(b).length}`);
}

/* ══════════ 8. 代号竞态：旧缩略图不写回 ══════════ */
console.log('\n=== 8. 代号竞态 ===');
{
    const r = makeReader();
    put(r, 0, makeBitmap(800, 1000));
    const canvas = makeCanvas({ clientWidth: 180 });
    canvas.deferBlob = true;
    const p = r._load_page_sidebar_thumbnail(0, canvas);
    r._sidebar_thumb_gen++; // 关侧边栏/换文档/旋转
    canvas.pendingBlob({ tag: 'blob' });
    await p;
    ok('代号变更后旧缩略图不写回缓存', !r._sidebar_thumbnail_cache.has(0));
    ok('代号变更后释放已生成的 blob URL',
        r._url.created.length === 1 && r._url.revoked.includes(r._url.created[0]),
        `created=${JSON.stringify(r._url.created)} revoked=${JSON.stringify(r._url.revoked)}`);
    ok('代号变更后不再派发渲染', r.renderCalls.length === 0);
}

/* ══════════ 9. 条目缓存 LRU 上限（500 页压力） ══════════ */
// 条目 DOM 缓存是「近期会滚回来的页」的优化，必须有硬上限，且淘汰时必须把
// 缩略图从 IntersectionObserver 的观察集合里摘掉（集合只增不减 = 越滚越涨）。
console.log('\n=== 9. 条目缓存 LRU 上限（500 页压力） ===');
{
    const r = makeReader({ pages: 500 });
    r.page_manager.current_index = 0;
    r._sidebar_item_cache = new Map();
    r._sidebar_item_cache_max = 50;
    r._observed_thumbs = new Set();
    r._thumbnail_observer = { unobserve(el) { r._observed_thumbs.delete(el); } };
    r._sidebar_unobserve_thumb = methodFromSource('_sidebar_unobserve_thumb', ['el']).bind(r);
    r._sidebar_forget_thumb_observers = methodFromSource('_sidebar_forget_thumb_observers', ['item']).bind(r);
    r._prune_sidebar_item_cache = methodFromSource('_prune_sidebar_item_cache').bind(r);
    r._create_page_sidebar_item = methodFromSource('_create_page_sidebar_item',
        ['page', 'index', 'current_index'],
        { document: { createElement: (tag) => makeItemEl(tag) } }).bind(r);
    r._sidebar_item_height_for = methodFromSource('_sidebar_item_height_for', ['page'], {
        SIDEBAR_ITEM_CONTENT_W: 280, SIDEBAR_ITEM_DEFAULT_ASPECT: 0.70710678,
        SIDEBAR_ITEM_MIN_H: 96, SIDEBAR_ITEM_MAX_H: 720,
    }).bind(r);
    r._sidebar_acquire_item = methodFromSource('_sidebar_acquire_item', ['pages', 'i']).bind(r);

    const pages = r.page_manager.pages_list;
    let max_seen = 0;
    for (let i = 0; i < pages.length; i++) {
        const item = r._sidebar_acquire_item(pages, i);
        const thumb = item.children[0];   // 真实流程：建项后 thumb 交给 observer
        thumb.isConnected = true;
        r._observed_thumbs.add(thumb);
        max_seen = Math.max(max_seen, r._sidebar_item_cache.size);
    }
    ok('滚过 500 页，条目缓存从不超过上限', max_seen <= 50, `max=${max_seen} cap=50`);
    ok('滚完恰好填满（不是无界增长）', r._sidebar_item_cache.size === 50,
        `size=${r._sidebar_item_cache.size}`);
    ok('被淘汰条目的缩略图已从观察集合摘除', r._observed_thumbs.size <= 50,
        `observed=${r._observed_thumbs.size}`);

    // 真 LRU：重访一页后刷新到队尾，下一轮淘汰不会先清它
    r._sidebar_acquire_item(pages, 480);
    ok('重访页刷新为最近使用', [...r._sidebar_item_cache.keys()].pop() === 480);
    for (let i = 0; i < 49; i++) r._sidebar_acquire_item(pages, i);
    ok('LRU 语义：刚重访的页仍在缓存', r._sidebar_item_cache.has(480));
    ok('压力下仍不超上限', r._sidebar_item_cache.size <= 50, `size=${r._sidebar_item_cache.size}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}
