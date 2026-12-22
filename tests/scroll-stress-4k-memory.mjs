/**
 * scroll-stress-4k-memory.mjs —— 4K 视口下「每页位图 78.3MiB」时的常驻结构预算探针
 *
 * 与 scroll-stress-4k-framebuffer.mjs 的分工：那个探针跑完整的阅读器快滑轨迹，
 * 本探针逐项坐实 4K 的内存结构，每项都**执行真实源码**而不是复述公式：
 *
 *   A. 覆盖层像素预算（真实 ResolutionController.calc_overlay_dpr）
 *      - 4K 视口 × DPR 1 / 1.5 / 2 的 DPR、backing 尺寸、字节与软预算
 *      - 反例：530MB 是 8K CSS @ DPR2，不是 4K；4K@2 只有 132.7MB
 *      - 物理上限（单边 16384 / 面积 2^28）确实优先于清晰度下限
 *
 *   B. 瓦片网格（真实 TileRenderer，4K 页 3808×5389）
 *      - 修复前：8×11 网格 88 块 × 512×512×4 = 78.3MiB / 页（哪怕只有 2 笔批注）
 *      - 修复后：初始 0；rebuild_all 只为命中笔迹的块分配；落笔到空白块按需补建；
 *        可见块 DPR 升级、idle 回收、销毁归还全部照旧
 *
 *   C. 渲染线程在途位图字节上限（真实 PdfRenderWorkerHost + mock Worker）
 *      - 条数上限（2）不懂位图大小：4K 两条在途 = 156.6MiB
 *      - 注入字节上限后：4K 只允许一条在途，1080p 仍是两条（p60 页 20MB）
 *      - 单页超过上限仍放行一条（不饿死）；完成/取消/线程崩溃都释放字节
 *
 * 用法：node tests/scroll-stress-4k-memory.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { install_cache } from '../src/modules/pdf/reader/cache.js';

const ROOT = process.cwd();
const MiB = (n) => (n / 1048576).toFixed(1);

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want, extra = '') {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want), extra);
}
const tick = () => new Promise((r) => setImmediate(r));

/* ══════════════════════════════════════════════════════════════════════════
 * 固定场景（与 scroll-stress-4k-framebuffer 同口径）
 * ══════════════════════════════════════════════════════════════════════════ */
const VIEW_W = 3840, VIEW_H = 2160;        // 4K UHD CSS 视口
const ASPECT = 595 / 842;
const PAGE_W = VIEW_W - 32;                // fit-width：容器宽 - 32
const PAGE_H = Math.round(PAGE_W / ASPECT);
const PAGE_BYTES = Math.ceil(PAGE_W) * Math.ceil(PAGE_H) * 4;
const TILE = 512;

/* ══════════════════════════════════════════════════════════════════════════
 * A. 覆盖层：执行真实 ResolutionController
 * ══════════════════════════════════════════════════════════════════════════ */
function count_canvas_bytes(w, h) { return w * h * 4; }

function run_overlay() {
    console.log('\n── A. 覆盖层像素预算（真实 ResolutionController） ──');
    const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
    const load = (displayDpr) => {
        const windowMock = {
            DRAW_CONFIG: { baseDpr: displayDpr, dprMin: 1, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true },
            devicePixelRatio: displayDpr,
        };
        new Function('window', RC_SRC)(windowMock);
        return windowMock.ResolutionController;
    };

    const rows = [];
    for (const dpr of [1, 1.5, 2]) {
        const rc = load(dpr);
        const out = rc.calc_overlay_dpr(1, { css_w: VIEW_W, css_h: VIEW_H });
        const bw = Math.ceil(VIEW_W * out), bh = Math.ceil(VIEW_H * out);
        rows.push({ dpr, out, bw, bh, bytes: count_canvas_bytes(bw, bh) });
        console.log(`  4K CSS ${VIEW_W}x${VIEW_H} @ 显示DPR ${dpr} → overlay DPR ${out}，` +
            `backing ${bw}x${bh} = ${MiB(count_canvas_bytes(bw, bh))} MiB`);
    }
    // 软预算 1920*1080*6*6 = 74.6M px；4K 面积 8.29M → 预算允许的最高 DPR = 3
    const rc4 = load(1);
    ok('4K 软预算允许的最高倍率 = 3（74.6Mpx / 8.29Mpx 开方）',
        Math.abs(Math.sqrt(rc4.MAX_OVERLAY_PIXELS / (VIEW_W * VIEW_H)) - 3) < 1e-9);
    eq('4K@DPR1 覆盖层 = 显示 DPR（预算不压它）', rows[0].out, 1);
    eq('4K@DPR1 覆盖层 backing = 3840x2160（31.6 MiB）',
        rows[0].bw + 'x' + rows[0].bh + '/' + rows[0].bytes, '3840x2160/' + (3840 * 2160 * 4));
    eq('4K@DPR1.5 覆盖层 = 1.5（预算不压它）', rows[1].out, 1.5);
    eq('4K@DPR1.5 覆盖层 backing bytes', rows[1].bytes, Math.ceil(VIEW_W * 1.5) * Math.ceil(VIEW_H * 1.5) * 4);
    eq('4K@DPR2 覆盖层 = 2（预算不压它）', rows[2].out, 2);
    eq('4K@DPR2 覆盖层 backing = 7680x4320（126.6 MiB / 132.7 MB）',
        rows[2].bw + 'x' + rows[2].bh + '/' + rows[2].bytes, '7680x4320/' + (7680 * 4320 * 4));

    // 8K：软预算即硬上限（宁可降清晰度，也不得溢出）。
    // 530MB（8K CSS × DPR2）是「清晰度下限顶回预算」时代的数字，现在不得再出现。
    const rc8 = load(2);
    const out8k2 = rc8.calc_overlay_dpr(1, { css_w: 7680, css_h: 4320 });
    const b8 = count_canvas_bytes(Math.ceil(7680 * out8k2), Math.ceil(4320 * out8k2));
    console.log(`  8K CSS 7680x4320 @ 显示DPR 2 → overlay DPR ${out8k2}，` +
        `${Math.ceil(7680 * out8k2)}x${Math.ceil(4320 * out8k2)} = ${MiB(b8)} MiB` +
        `（软预算 ${MiB(rc8.MAX_OVERLAY_PIXELS * 4)} MiB）`);
    ok('8K@2 不再达到显示 DPR 2（软预算压过清晰度下限）', out8k2 < 2, String(out8k2));
    ok('8K@2 的实际像素 ≤ 软预算（530MB 不再可能出现）',
        b8 <= rc8.MAX_OVERLAY_PIXELS * 4, MiB(b8) + ' MiB');

    // 物理上限同样优先于清晰度：8K@3 若按 3 是 23040×12960，Chromium 只会给黑画布。
    const rc8b = load(3);
    const out8k3 = rc8b.calc_overlay_dpr(1, { css_w: 7680, css_h: 4320 });
    const bw3 = Math.ceil(7680 * out8k3), bh3 = Math.ceil(4320 * out8k3);
    console.log(`  物理上限：8K CSS @ 显示DPR 3 → overlay DPR ${out8k3}，backing ${bw3}x${bh3}`);
    ok('8K@3 被压到不超过 2（不是 3）', out8k3 <= 2);
    ok('8K@3 的最终 backing 不超过单边 / 面积硬上限',
        bw3 <= 16384 && bh3 <= 16384 && bw3 * bh3 <= 268435456, `${bw3}x${bh3}`);

    // 超宽视口：单边上限必须先于预算生效（15000 CSS 宽 @ 显示 DPR2 若按预算
    // 可以到 3x，就是 45000px 的黑画布）。
    const rcWide = load(2);
    const outWide = rcWide.calc_overlay_dpr(1, { css_w: 15000, css_h: 500 });
    const bwW = Math.ceil(15000 * outWide), bhW = Math.ceil(500 * outWide);
    console.log(`  超宽视口 15000x500 → overlay DPR ${outWide}，backing ${bwW}x${bhW}`);
    ok('超宽视口被单边上限压住（≤ 16384）', bwW <= 16384 && bhW <= 16384, `${bwW}x${bhW}`);
    const wideMax = rcWide._max_dpr_fitting(15000, 500, rcWide.MAX_CANVAS_AREA);
    ok('单边上限直接约束最大可容纳倍率（15000 宽 ≤ 16384px）',
        wideMax * 15000 <= 16384, String(wideMax * 15000));
    return rows;
}

/* ══════════════════════════════════════════════════════════════════════════
 * B. 瓦片网格：执行真实 TileRenderer
 * ══════════════════════════════════════════════════════════════════════════ */
function make_canvas_mock() {
    let w = 0, h = 0;
    const c = {
        tagName: 'CANVAS', style: {}, className: '', parentNode: null,
        appendChild(x) { x.parentNode = c; return x; },
        removeChild(x) { x.parentNode = null; return x; },
    };
    const ctx = {
        canvas: c,
        save() {}, restore() {}, setTransform() {}, clearRect() {}, drawImage() {},
        beginPath() {}, rect() {}, clip() {},
        set imageSmoothingEnabled(v) {}, get imageSmoothingEnabled() { return false; },
        set lineCap(v) {}, set lineJoin(v) {},
    };
    c.getContext = () => ctx;
    Object.defineProperty(c, 'width', { get: () => w, set: (v) => { w = Math.max(0, v | 0); } });
    Object.defineProperty(c, 'height', { get: () => h, set: (v) => { h = Math.max(0, v | 0); } });
    return c;
}

function run_tiles() {
    console.log('\n── B. 瓦片网格（真实 TileRenderer，4K 页） ──');
    const TILE_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/tile-renderer.js'), 'utf8');
    const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');

    const strokes = [
        // 两笔都落在 0_0 块（内容坐标 100..260 × 100..200）
        { type: 'draw', lineWidth: 2, storedWidths: [2],
          bounds: { minX: 100, minY: 100, maxX: 200, maxY: 200 }, points: [{ fromX: 100, fromY: 100, toX: 200, toY: 200 }] },
        { type: 'draw', lineWidth: 2, storedWidths: [2],
          bounds: { minX: 120, minY: 120, maxX: 260, maxY: 260 }, points: [{ fromX: 120, fromY: 120, toX: 260, toY: 260 }] },
    ];
    const windowMock = {
        DRAW_CONFIG: { baseDpr: 1, dprMin: 1, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true,
            canvasW: PAGE_W, canvasH: PAGE_H },
        devicePixelRatio: 1,
        state: { strokeHistory: strokes, scale: 1, baseImageObj: null, baseImageLoadId: 0 },
        main_render_strokes_to_context() { windowMock.__rendered = (windowMock.__rendered || 0) + 1; },
        main_reset_context_state() {},
        StrokeQuadTree: class {
            constructor(b) { this.boundary = b; this.items = []; }
            build(items) { this.items = [...(items || [])]; }
            insert(s) { this.items.push(s); }
            query(r) {
                return new Set(this.items.filter((s) => s.bounds.minX <= r.x + r.width && s.bounds.maxX >= r.x
                    && s.bounds.minY <= r.y + r.height && s.bounds.maxY >= r.y));
            }
            clear() { this.items = []; }
        },
    };
    new Function('window', RC_SRC)(windowMock);
    const documentMock = { createElement: () => make_canvas_mock() };
    const TileRenderer = new Function('window', 'document', 'performance',
        'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
        TILE_SRC + '\nreturn TileRenderer;')(
        windowMock, documentMock, { now: () => 0 }, () => 0, () => {}, () => 0, () => 0, () => {});

    const wrapper = {
        children: [],
        appendChild(c) { c.parentNode = wrapper; wrapper.children.push(c); },
        removeChild(c) { const i = wrapper.children.indexOf(c); if (i >= 0) wrapper.children.splice(i, 1); c.parentNode = null; return c; },
        querySelectorAll() { return []; },
    };
    const tr = new TileRenderer({
        canvasW: PAGE_W, canvasH: PAGE_H, strokeHistoryRef: strokes,
        getVisibleRect: () => ({ x: 0, y: 0, width: VIEW_W, height: VIEW_H }),
        skipBaseCache: true,
        // 与阅读器 layout.js 的构造参数同口径（透明批注层开启懒分配）
        lazyCanvasAlloc: true,
    });
    tr.init_tiles(wrapper, 1);
    // 接线守卫：阅读器必须真的开启它，否则本探针测的只是一个没人用的开关。
    const layoutSrc = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/layout.js'), 'utf8');
    eq('阅读器批注层确实开启懒分配（layout.js 唯一一处）',
        (layoutSrc.match(/lazyCanvasAlloc:\s*true/g) || []).length, 1);
    const cols = Math.ceil(PAGE_W / TILE), rows = Math.ceil(PAGE_H / TILE);

    // 修复前的基线：旧实现 resize_grid 为每个网格块建一块 512×512 画布
    //（边缘块按实际矩形裁剪，故总面积 = 页面积）。
    const legacyBytes = Math.ceil(PAGE_W) * Math.ceil(PAGE_H) * 4;
    console.log(`  网格 ${cols}x${rows} = ${cols * rows} 块；修复前基线 ${MiB(legacyBytes)} MiB/页`);
    eq('网格块数 = ceil(3808/512) × ceil(5389/512)', cols + 'x' + rows, '8x11');
    ok('修复前基线确实是 78.3MiB（与页位图同量级，证明问题量级）',
        legacyBytes === Math.ceil(PAGE_W) * Math.ceil(PAGE_H) * 4 && MiB(legacyBytes) === '78.3', MiB(legacyBytes));

    eq('init_tiles 后零 backing store（空块不分配）', tr.estimate_bytes(), 0);
    eq('init_tiles 后没有任何画布挂在容器里', wrapper.children.length, 0);

    tr.mark_all();
    tr.rebuild_all();
    const after = tr.estimate_bytes();
    const withCanvas = tr.tileInfos.filter((i) => i.canvas);
    console.log(`  2 笔批注全部落在 0_0：分配 ${withCanvas.length} 块 = ${MiB(after)} MiB`);
    eq('只有命中笔迹的块分配画布（0_0）', withCanvas.map((i) => i.key).join(','), '0_0');
    eq('每块画布 = 512×512（dpr1，尺寸不变）', withCanvas[0].canvas.width + 'x' + withCanvas[0].canvas.height, '512x512');
    ok('修复后 ≤ 修复前基线的 1/50', after * 50 <= legacyBytes, `${MiB(after)} vs ${MiB(legacyBytes)}`);
    ok('有内容的块确实执行了笔迹渲染', (windowMock.__rendered || 0) > 0);

    // 落笔到空白块：按需补建（懒分配不能丢笔迹）
    const stroke2 = {
        type: 'draw', lineWidth: 2, storedWidths: [2],
        bounds: { minX: 2000, minY: 3000, maxX: 2100, maxY: 3100 },
        points: [{ fromX: 2000, fromY: 3000, toX: 2100, toY: 3100 }],
    };
    strokes.push(stroke2);
    const hitKeys = tr.infos_for_segment(2000, 3000, 2100, 3100, 1, true).map((i) => i.key);
    tr.add_stroke(stroke2);
    ok('落笔到空白块：命中的每一块都按需补建画布并绘制（≥1 块）',
        hitKeys.length >= 1 && hitKeys.every((k) => {
            const info = tr._tileMap.get(k);
            return !!info?.canvas && info.canvas.width > 0;
        }), 'hits=' + hitKeys.join(','));
    const allocatedAfter2 = tr.tileInfos.filter((i) => i.canvas).length;
    ok('落笔只新增命中块（不是整网格）', allocatedAfter2 === 1 + hitKeys.length,
        allocatedAfter2 + ' vs ' + (1 + hitKeys.length));

    // 可见块 DPR 升级：有画布的可见块升到目标，空块仍不分配
    tr.update_visible_tile_dpr(2, true, true);
    tr._apply_dpr_update();
    const upgraded = tr.tileInfos.filter((i) => i.canvas && i.dpr === 2);
    ok('可见有内容块升到目标 DPR 2（清晰度路径不变）', upgraded.length >= 1, 'n=' + upgraded.length);
    eq('空块不因升级而分配', tr.tileInfos.filter((i) => i.canvas).length, allocatedAfter2);

    // 默认的 infos_for_segment 过滤空块；落笔路径 includeEmpty 才能拿到
    eq('infos_for_segment 默认只返回有画布的块',
        tr.infos_for_segment(0, 0, PAGE_W, PAGE_H).every((i) => i.canvas), true);
    ok('infos_for_segment(includeEmpty) 返回整块网格',
        tr.infos_for_segment(0, 0, PAGE_W, PAGE_H, 0, true).length === cols * rows);
    eq('for_each 跳过无画布块（main.js 清空路径不会读到 null ctx）',
        (() => { let n = 0; tr.for_each(() => n++); return n; })(), allocatedAfter2);

    // 销毁：全部 backing store 归还
    tr.destroy();
    eq('destroy 后瓦片 backing store 归零', tr.estimate_bytes(), 0);
    eq('destroy 后所有 canvas 引用清空', tr.tileInfos.every((i) => !i.canvas && !i.ctx), true);

    return { legacyBytes, after };
}

/* ══════════════════════════════════════════════════════════════════════════
 * C. 渲染线程在途位图字节上限：执行真实 PdfRenderWorkerHost
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_worker_host() {
    console.log('\n── C. 渲染线程在途位图字节上限（真实 PdfRenderWorkerHost） ──');
    const sent = [];
    class MockWorker {
        constructor() { this.onmessage = null; this.onerror = null; this.onmessageerror = null; }
        postMessage(msg) { sent.push(msg); }
        terminate() {}
    }
    const prevWorker = globalThis.Worker;
    globalThis.Worker = MockWorker;
    let HostClass, host;
    try {
        const mod = await import('../src/modules/pdf/render-worker-host.js?memory-probe=' + Date.now());
        HostClass = mod.PdfRenderWorkerHost;
        // 构造必须在 Worker 仍被 mock 时（available = typeof Worker !== 'undefined'）
        host = new HostClass();
    } finally {
        globalThis.Worker = prevWorker;
    }
    ok('宿主可用（Worker 被 mock）', host.available === true);
    host._worker = new MockWorker();

    const page4k = Math.ceil(PAGE_W) * Math.ceil(PAGE_H) * 4;   // 78.3MiB
    const page1080 = Math.ceil(1888) * Math.ceil(1888 / ASPECT) * 4; // 1080p fit-width ≈ 20.5MiB
    console.log(`  4K 一页 ${MiB(page4k)} MiB；1080p 一页 ${MiB(page1080)} MiB`);

    const mk = (page, est, prerender = false) =>
        host.render(page, PAGE_W, 1, prerender, 0, { est_bytes: est });

    // C1：未注入上限 = 旧行为，两条同时在途
    const p1 = mk(1, page4k), p2 = mk(2, page4k);
    await tick();
    eq('未注入字节上限：条数上限 2 → 两条在途（旧行为，156.6MiB）', host._inflight.size, 2);
    eq('未注入字节上限：在途字节账本 = 2 页', host._inflight_bytes, page4k * 2);
    // 收尾两条
    for (const msg of sent.filter((m) => m.type === 'render')) {
        host._on_message({ type: 'render-done', req: msg.req, bitmap: { close() {} }, width: 1, height: 1 });
    }
    await Promise.all([p1, p2]).catch(() => {});
    eq('两条完成后字节归零', host._inflight_bytes, 0);

    // C2：注入 96MiB 上限（= balanced 位图缓存预算）
    sent.length = 0;
    host.set_inflight_byte_cap(96 * 1024 * 1024);
    const q1 = mk(11, page4k), q2 = mk(12, page4k), q3 = mk(13, page4k);
    await tick();
    eq('4K：字节闸门把在途压到 1 条', host._inflight.size, 1);
    ok('4K：在途字节 ≤ 上限', host._inflight_bytes <= 96 * 1024 * 1024, MiB(host._inflight_bytes));
    eq('4K：排队 2 条', host._queue.length, 2);
    const first = sent.find((m) => m.type === 'render');
    host._on_message({ type: 'render-done', req: first.req, bitmap: { close() {} }, width: 1, height: 1 });
    await q1;
    await tick();
    eq('第一条完成后，队首（最新可见页，unshift 语义）立即派发', host._inflight.size, 1);
    eq('排队剩 1 条', host._queue.length, 1);
    // 取消排队的一条：队列立即清空（在途不受影响）
    const queuedPage = host._queue[0]?.pageNum;
    if (queuedPage != null) host.cancel_render(queuedPage);
    await tick();
    eq('取消排队请求后队列清空', host._queue.length, 0);
    // 完成在途的最后一条
    for (const msg of sent.filter((m) => m.type === 'render').slice(1)) {
        host._on_message({ type: 'render-done', req: msg.req, bitmap: { close() {} }, width: 1, height: 1 });
    }
    // 不 await q2/q3：q2 已被取消、q3 的完成消息可能因变异未派发；两者都挂了 noop catch，
    // 这里只让微任务跑完，避免变异运行时挂在永不 settle 的 await 上。
    await tick();
    await tick();
    eq('全部完成后字节归零', host._inflight_bytes, 0);

    // C3：1080p 下行为与旧版一致（两条在途）
    sent.length = 0;
    const s1 = mk(21, page1080), s2 = mk(22, page1080);
    await tick();
    eq('1080p：19.2MiB × 2 ≤ 96MiB → 仍是两条在途（行为不变）', host._inflight.size, 2);
    for (const msg of sent.filter((m) => m.type === 'render')) {
        host._on_message({ type: 'render-done', req: msg.req, bitmap: { close() {} }, width: 1, height: 1 });
    }
    // 不 await s1/s2：变异运行时第二条可能被字节账本挡住、永不 settle。
    await tick();
    await tick();
    eq('1080p 完成后字节归零', host._inflight_bytes, 0);

    // C4：单页超过上限 → 至少放行一条（否则超大页永远不渲染）
    sent.length = 0;
    const huge = mk(31, page4k * 3);
    await tick();
    eq('单页超过字节上限仍放行一条', host._inflight.size, 1);
    const hugeMsg = sent.find((m) => m.type === 'render');
    host._on_message({ type: 'render-done', req: hugeMsg.req, bitmap: { close() {} }, width: 1, height: 1 });
    await huge;

    // C5：线程崩溃 → 在途字节必须归零（否则闸门永久卡死）
    sent.length = 0;
    const c1 = mk(41, page4k), c2 = mk(42, page4k);
    await tick();
    eq('崩溃前 1 条在途', host._inflight.size, 1);
    host._on_worker_down('probe: crash');
    await Promise.allSettled([c1, c2]);
    eq('线程崩溃后在途字节归零', host._inflight_bytes, 0);
    eq('线程崩溃后在途表清空', host._inflight.size, 0);
}

/* ══════════════════════════════════════════════════════════════════════════
 * D. 严格缓存上限矩阵：1080p / 4K / 8K × DPR 1/2/4 × 开关组合
 *
 * 规则只有一条：**任何结构的已记账字节都不得超过它的上限**（计数型等价于
 * 条数 ≤ 上限），且各项上限之和是总字节的上限。每一步操作后都查一遍总账
 * （memory_structure_report），不是只在收尾查。
 *
 * 这里直接 import 真实的 cache.js：矩阵覆盖的是它的记账/淘汰代码本身，
 * 任何「至少保留一块 / 一条」的例外都会让某一行越界。
 * ══════════════════════════════════════════════════════════════════════════ */
class CacheHost {}
install_cache(CacheHost);

const MIB = 1024 * 1024;

/** 与档位表同量纲的上限组合（不 import 常量：矩阵要覆盖任意组合，不只当前表）。 */
const MATRIX_CAPS = [
    { name: 'extreme', l1: 16 * MIB, entries: 2, l2: 8 * MIB, pool: 8 * MIB, pool_count: 1, spill: 32 * MIB, temp_count: 1, tiles: 48 * MIB },
    { name: 'low', l1: 32 * MIB, entries: 4, l2: 8 * MIB, pool: 24 * MIB, pool_count: 2, spill: 32 * MIB, temp_count: 1, tiles: 96 * MIB },
    { name: 'balanced', l1: 96 * MIB, entries: 8, l2: 48 * MIB, pool: 48 * MIB, pool_count: 4, spill: 128 * MIB, temp_count: 2, tiles: 192 * MIB },
    { name: 'high', l1: 128 * MIB, entries: 10, l2: 48 * MIB, pool: 64 * MIB, pool_count: 6, spill: 128 * MIB, temp_count: 3, tiles: 256 * MIB },
    { name: 'highmem', l1: 384 * MIB, entries: 24, l2: 144 * MIB, pool: 192 * MIB, pool_count: 6, spill: 384 * MIB, temp_count: 3, tiles: 768 * MIB },
];
const MATRIX_RES = [['1080p', 1888], ['4K', 3808], ['8K', 7648]];
const MATRIX_DPRS = [1, 2, 4];

const mkBitmap = (w, h) => ({
    width: w, height: h, closed: false,
    close() { this.closed = true; this.width = 0; this.height = 0; },
});
const mkMatrixPages = (n, visible) => Array.from({ length: n }, (_, i) => ({
    index: i, is_visible: visible.includes(i), tile_renderer: null,
    pdf_canvas: { width: 8, height: 8 }, pdf_render_seq: 1,
}));

async function run_strict_cache_matrix() {
    console.log('\n── D. 严格缓存上限矩阵（真实 cache.js） ──');
    const prevDoc = globalThis.document;
    const prevCIB = globalThis.createImageBitmap;
    globalThis.document = {
        createElement: () => ({ style: {}, width: 0, height: 0, className: '', getContext: () => ({}) }),
    };
    globalThis.createImageBitmap = async (blob) => ({
        width: blob.w || 0, height: blob.h || 0, close() {},
    });

    let scenarios = 0, ops = 0;
    const failures = [];
    const maxSeen = new Map();
    const check = (r, label) => {
        ops++;
        const rep = r.memory_structure_report();
        for (const row of rep.rows) maxSeen.set(row.id, Math.max(maxSeen.get(row.id) || 0, row.bytes));
        const problems = [];
        for (const row of rep.rows) {
            if (row.kind !== 'cache' && row.kind !== 'transient' && row.kind !== 'count') continue;
            if (row.bytes > row.cap) problems.push(`${row.id}:${row.bytes}>${row.cap}`);
        }
        if (rep.cache_bytes > rep.cache_cap) problems.push(`cache:${rep.cache_bytes}>${rep.cache_cap}`);
        if (rep.transient_bytes > rep.transient_cap) problems.push(`transient:${rep.transient_bytes}>${rep.transient_cap}`);
        if (rep.total_bytes > rep.total_cap) problems.push(`total:${rep.total_bytes}>${rep.total_cap}`);
        if (rep.count_over.length) problems.push('count:' + rep.count_over.join(','));
        if (problems.length) failures.push(label + ' → ' + problems.join(' '));
    };

    try {
        for (const [resName, css_w] of MATRIX_RES) {
            for (const dpr of MATRIX_DPRS) {
                const pw = Math.ceil(css_w * dpr);
                const ph = Math.ceil(pw / ASPECT);
                const pageBytes = pw * ph * 4;
                for (const caps of MATRIX_CAPS) {
                    for (const l2_on of [false, true]) {
                        for (const spill_on of [false, true]) {
                            const label = `${resName}@${dpr} ${caps.name} L2=${l2_on ? 'on' : 'off'} spill=${spill_on ? 'on' : 'off'}`;
                            scenarios++;
                            const r = new CacheHost();
                            Object.assign(r, {
                                page_manager: { pages_list: mkMatrixPages(12, [2, 3]) },
                                active_page_index: 2,
                                _wrapper_keep_distance: 50,
                                _page_bitmap_cache: new Map(), _bitmap_cache_bytes: 0,
                                _bitmap_cache_max_bytes: caps.l1, _bitmap_cache_max_entries: caps.entries,
                                _page_bitmap_l2: new Map(), _bitmap_l2_bytes: 0,
                                _bitmap_l2_max_bytes: l2_on ? caps.l2 : 0,
                                _bitmap_l2_pending: new Map(), _bitmap_l2_decoding: new Map(),
                                _bitmap_l2_decoding_bytes: new Map(), _bitmap_l2_encoding: 0,
                                _bitmap_l2_encode_bytes: 0, _bitmap_l2_encode_token: null,
                                _bitmap_l2_decode_cap_bytes: 0,
                                _display_canvas_pool: [], _display_canvas_pool_bytes: 0,
                                _display_canvas_pool_max_bytes: caps.pool,
                                _display_canvas_pool_max_count: caps.pool_count,
                                _display_canvas_spill: [],
                                _display_canvas_spill_max_bytes: spill_on ? caps.spill : 0,
                                _canvas_pool: [], _canvas_pool_max: caps.temp_count,
                                _canvas_budget_bytes: caps.tiles,
                                _deferred_commits: new Map(), _dr_flush_held_bytes: 0,
                                _pdf_page_cache: new Map(), _pdf_page_cache_max: 12,
                                _sidebar_thumbnail_cache: new Map(), _sidebar_thumbnail_cache_max: 30,
                                _sidebar_item_cache: new Map(), _sidebar_item_cache_max: 200,
                                _pdf_commit_render_result: () => false,
                            });
                            check(r, label + ' init');
                            // 1) L1：交替「已上屏 / 离屏」的整页位图
                            for (let i = 0; i < 12; i++) {
                                r._bitmap_cache_put(i, mkBitmap(pw, ph), css_w, dpr, pw, ph, false, i % 3 === 0);
                                check(r, label + ` L1 put ${i}`);
                            }
                            // 2) L2：压缩副本（按 8:1 估）与一次解码
                            if (l2_on) {
                                const blobBytes = Math.max(1, Math.min(caps.l2, Math.round(pageBytes / 8)));
                                for (let i = 0; i < 12; i++) {
                                    r._bitmap_l2_put(i, { size: blobBytes, w: pw, h: ph }, css_w, dpr, pw, ph, r.page_manager, true);
                                    check(r, label + ` L2 put ${i}`);
                                }
                                const pd = r.page_manager.pages_list[2];
                                const entry = r._bitmap_l2_peek(2, css_w, dpr);
                                if (entry) {
                                    await r._bitmap_l2_restore(2, pd, css_w, dpr, pd.pdf_render_seq, false, entry);
                                    check(r, label + ' L2 decode');
                                }
                            }
                            // 3) 显示画布：连放 6 块整页
                            for (let i = 0; i < 6; i++) {
                                r._release_display_canvas({ width: pw, height: ph, __pooled: false, parentNode: null });
                                check(r, label + ` pool ${i}`);
                            }
                            // 4) 临时画布
                            r._release_temp_canvas({ width: pw, height: ph });
                            check(r, label + ' temp');
                        }
                    }
                }
            }
        }
    } finally {
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
        if (prevCIB === undefined) delete globalThis.createImageBitmap; else globalThis.createImageBitmap = prevCIB;
    }

    ok(`矩阵：${scenarios} 组场景 × ${ops} 次操作，每一行的字节都 ≤ 上限`, failures.length === 0,
        failures.slice(0, 3).join(' | '));
    ok('矩阵：合计字节 ≤ 各项上限之和（每次操作后都成立）',
        failures.every((f) => !f.includes('total:')));
    const coverage = ['l1_bitmap', 'l2_bitmap', 'display_pool', 'display_spill', 'temp_canvas_pool']
        .filter((id) => (maxSeen.get(id) || 0) > 0);
    ok('矩阵不是空转：L1 / L2 / 显示池 / 冷备 / 临时画布都真的装过东西',
        coverage.length === 5, 'covered=' + coverage.join(',') + ' max=' +
        JSON.stringify(Object.fromEntries([...maxSeen].filter(([k]) =>
            ['l1_bitmap', 'l2_bitmap', 'display_pool', 'display_spill', 'temp_canvas_pool'].includes(k)))));

    // 上限 0 = 全部关闭：一条都不留（宁可关掉）
    {
        const r = new CacheHost();
        Object.assign(r, {
            page_manager: { pages_list: mkMatrixPages(4, []) }, active_page_index: 0,
            _wrapper_keep_distance: 50,
            _page_bitmap_cache: new Map(), _bitmap_cache_bytes: 0,
            _bitmap_cache_max_bytes: 96 * MIB, _bitmap_cache_max_entries: 8,
            _page_bitmap_l2: new Map(), _bitmap_l2_bytes: 0, _bitmap_l2_max_bytes: 48 * MIB,
            _bitmap_l2_pending: new Map(), _bitmap_l2_decoding: new Map(),
            _bitmap_l2_decoding_bytes: new Map(), _bitmap_l2_encoding: 0,
            _bitmap_l2_encode_bytes: 0, _bitmap_l2_encode_token: null, _bitmap_l2_decode_cap_bytes: 0,
            _display_canvas_pool: [], _display_canvas_pool_bytes: 0,
            _display_canvas_pool_max_bytes: 48 * MIB, _display_canvas_pool_max_count: 4,
            _display_canvas_spill: [], _display_canvas_spill_max_bytes: 0,
            _canvas_pool: [], _canvas_pool_max: 3, _canvas_budget_bytes: 192 * MIB,
            _deferred_commits: new Map(), _dr_flush_held_bytes: 0,
            _pdf_page_cache: new Map(), _pdf_page_cache_max: 12,
            _sidebar_thumbnail_cache: new Map(), _sidebar_thumbnail_cache_max: 30,
            _sidebar_item_cache: new Map(), _sidebar_item_cache_max: 200,
        });
        // 先按正常上限装一点
        r._bitmap_cache_put(0, mkBitmap(10, 10), 10, 1, 10, 10);
        r._bitmap_l2_put(0, { size: 10 }, 10, 1, 10, 10, r.page_manager, true);
        r._release_display_canvas({ width: 100, height: 100, __pooled: false, parentNode: null });
        r._release_temp_canvas({ width: 100, height: 100 });
        ok('上限 0 之前：确实装过东西（守卫不是空转）',
            r._page_bitmap_cache.size === 1 && r._page_bitmap_l2.size === 1 &&
            r._display_canvas_pool.length === 1 && r._canvas_pool.length === 1);
        // 全部上限归零
        r._bitmap_cache_max_bytes = 0; r._bitmap_cache_max_entries = 0;
        r._bitmap_l2_max_bytes = 0;
        r._display_canvas_pool_max_bytes = 0; r._display_canvas_pool_max_count = 0;
        r._display_canvas_spill_max_bytes = 0;
        r._canvas_pool_max = 0;
        // 每个结构各触发一次操作：必须按新上限收敛
        r._bitmap_cache_put(1, mkBitmap(10, 10), 10, 1, 10, 10);
        r._bitmap_l2_put(1, { size: 10 }, 10, 1, 10, 10, r.page_manager, true);
        r._release_display_canvas({ width: 100, height: 100, __pooled: false, parentNode: null });
        r._release_temp_canvas({ width: 100, height: 100 });
        eq('上限 0：L1 一条都不留', r._page_bitmap_cache.size, 0);
        eq('上限 0：L2 一条都不留', r._page_bitmap_l2.size, 0);
        eq('上限 0：显示池为空（旧画布也被归还）', r._display_canvas_pool.length, 0);
        eq('上限 0：临时画布池为空（旧画布也被归还）', r._canvas_pool.length, 0);
        const rep = r.memory_structure_report();
        ok('上限 0：总账没有任何超限行', rep.over.length === 0, rep.over.join(','));
    }
}

/* ══════════════════════════════════════════════════════════════════════════
 * E. 瓦片像素预算：装不下就一块不留（真实 _enforce_canvas_budget）
 * ══════════════════════════════════════════════════════════════════════════ */
function run_strict_tile_budget() {
    console.log('\n── E. 瓦片像素预算（严格） ──');
    const mkCanvas = (bytes, dpr) => {
        const px = Math.max(1, Math.round(bytes / 4));
        const side = Math.max(1, Math.round(Math.sqrt(px)));
        return { canvas: { width: side, height: side }, dpr };
    };
    const mkTR = (tiles) => ({
        tileInfos: tiles,
        estimate_bytes() {
            let n = 0;
            for (const i of this.tileInfos) if (i.canvas) n += i.canvas.width * i.canvas.height * 4;
            return n;
        },
        _recreate_tile(info, dpr) {
            if (!(info.dpr > dpr)) return;
            const ratio = dpr / info.dpr;
            info.canvas.width = Math.max(1, Math.round(info.canvas.width * ratio));
            info.canvas.height = Math.max(1, Math.round(info.canvas.height * ratio));
            info.dpr = dpr;
        },
        destroy() {
            for (const i of this.tileInfos) if (i.canvas) { i.canvas.width = 0; i.canvas.height = 0; }
            this.tileInfos = [];
        },
    });
    const mkPage = (i, visible, tiles) => ({ index: i, is_visible: visible, tile_renderer: mkTR(tiles) });
    const mkReader = (pages, budget) => {
        const r = new CacheHost();
        r.page_manager = { pages_list: pages };
        r.active_page_index = 0;
        r._wrapper_keep_distance = 50;
        r._canvas_budget_bytes = budget;
        r._destroy_page_tiles = (i) => {
            const pd = r.page_manager.pages_list[i];
            pd.tile_renderer?.destroy();
            pd.tile_renderer = null;
        };
        return r;
    };
    const retained = (r) => {
        const t = r._collect_tile_bytes();
        return t.retained.reduce((n, c) => n + c.bytes, 0);
    };
    const live = (r) => r._collect_tile_bytes().live;

    // E1 预算内：原样不动
    {
        const pages = [mkPage(0, true, [mkCanvas(20 * MIB, 1)]),
            mkPage(1, false, [mkCanvas(20 * MIB, 1)]), mkPage(2, false, [mkCanvas(20 * MIB, 1)])];
        const r = mkReader(pages, 192 * MIB);
        const out = r._enforce_canvas_budget();
        eq('预算内：不释放任何字节', out.released, 0);
        eq('预算内：三页瓦片都在', pages.filter((p) => p.tile_renderer).length, 3);
    }
    // E2 先降 DPR，不销毁
    {
        const pages = [mkPage(0, true, []), mkPage(1, false, [mkCanvas(40 * MIB, 2)]),
            mkPage(2, false, [mkCanvas(40 * MIB, 2)]), mkPage(3, false, [mkCanvas(40 * MIB, 2)])];
        const r = mkReader(pages, 100 * MIB);
        const out = r._enforce_canvas_budget();
        ok('超预算：保留瓦片 ≤ max(0, 预算 − 可见)',
            retained(r) <= out.cap, retained(r) + ' > ' + out.cap);
        eq('先降 DPR：没有销毁任何页', pages.filter((p) => p.tile_renderer).length, 4);
        ok('确实降过 DPR（不是空转）', pages.slice(1).some((p) =>
            p.tile_renderer.tileInfos.every((i) => i.dpr === 1)));
    }
    // E3 降无可降 → 整体销毁
    {
        const pages = [mkPage(0, true, []),
            ...[1, 2, 3, 4, 5, 6].map((i) => mkPage(i, false, [mkCanvas(40 * MIB, 1)]))];
        const r = mkReader(pages, 100 * MIB);
        const out = r._enforce_canvas_budget();
        ok('降无可降：保留瓦片 ≤ 上限', retained(r) <= out.cap, retained(r) + ' > ' + out.cap);
        ok('降无可降：确实销毁了页（不是放弃）', pages.filter((p) => p.tile_renderer).length < 7,
            'kept=' + pages.filter((p) => p.tile_renderer).length);
    }
    // E4 可见页超预算：保留瓦片必须全部让路，可显示瓦片一块不动
    {
        const pages = [mkPage(0, true, [mkCanvas(120 * MIB, 1)]), mkPage(1, false, [mkCanvas(40 * MIB, 1)])];
        const r = mkReader(pages, 100 * MIB);
        const liveBefore = live(r);
        const out = r._enforce_canvas_budget();
        eq('可见页超预算：可保留瓦片清零', retained(r), 0);
        eq('可见页超预算：可显示瓦片一块不动', live(r), liveBefore);
        eq('可见页超预算：上限为 0', out.cap, 0);
        ok('可见页超预算：离屏页被销毁', pages[1].tile_renderer === null);
    }
    // E5 窗口外优先销毁
    {
        const pages = [mkPage(0, true, [])];
        for (let i = 1; i <= 3; i++) pages.push(mkPage(i, false, [mkCanvas(20 * MIB, 1)]));
        pages.push(mkPage(4, false, []));
        const far = mkPage(5, false, [mkCanvas(30 * MIB, 1)]);   // 窗口外（keep=3）
        pages.push(far);
        const r = mkReader(pages, 60 * MIB);
        r._wrapper_keep_distance = 3;
        r._enforce_canvas_budget();
        ok('先销毁窗口外的瓦片', far.tile_renderer === null);
        ok('窗口内的尽量保留', pages.slice(1, 4).filter((p) => p.tile_renderer).length >= 1);
    }
    // E6 预算 0：保留的一块不留
    {
        const pages = [mkPage(0, true, [mkCanvas(10 * MIB, 1)]), mkPage(1, false, [mkCanvas(10 * MIB, 1)])];
        const r = mkReader(pages, 0);
        const out = r._enforce_canvas_budget();
        eq('预算 0：可保留瓦片清零', retained(r), 0);
        eq('预算 0：可显示瓦片仍保留（显示内容不是缓存）', live(r), pages[0].tile_renderer.estimate_bytes());
        eq('预算 0：over = 0', out.over, 0);
    }
    // E7 8K 整页（316MB）单页就超预算：销毁而不是「反正已经超了」
    {
        const pages = [mkPage(0, true, []), mkPage(1, false, [mkCanvas(316 * MIB, 1)])];
        const r = mkReader(pages, 48 * MIB);
        r._enforce_canvas_budget();
        eq('8K 整页超 48MB 预算：销毁', pages[1].tile_renderer, null);
    }
    // E8 没有 _destroy_page_tiles 时按同一语义就地归还
    {
        const r = new CacheHost();
        const pd = mkPage(1, false, [mkCanvas(10 * MIB, 1)]);
        r.page_manager = { pages_list: [mkPage(0, true, []), pd] };
        r.active_page_index = 0;
        r._wrapper_keep_distance = 50;
        r._canvas_budget_bytes = 0;
        r._enforce_canvas_budget();
        eq('无 _destroy_page_tiles：瓦片引用已清', pd.tile_renderer, null);
    }
    // E9 有索引时只遍历索引里的页（长文档热路径不是 O(N)）
    {
        let touched = 0;
        const r = new CacheHost();
        const pd1 = mkPage(1, false, []);
        pd1.tile_renderer.estimate_bytes = () => { touched++; return 0; };
        const pd2 = mkPage(2, false, []);
        pd2.tile_renderer.estimate_bytes = () => { throw new Error('索引外的页不得被访问'); };
        r.page_manager = { pages_list: [mkPage(0, true, []), pd1, pd2] };
        r.active_page_index = 0;
        r._pages_with_tiles = new Set([1]);
        r._collect_tile_bytes();
        eq('有索引时只遍历索引里的页（O(挂载页) 而非 O(N)）', touched, 1);
    }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log(`4K 视口 ${VIEW_W}x${VIEW_H}；A4 fit-width 页 ${Math.ceil(PAGE_W)}x${Math.ceil(PAGE_H)} = ${MiB(PAGE_BYTES)} MiB`);
    run_overlay();
    run_tiles();
    await run_worker_host();
    await run_strict_cache_matrix();
    run_strict_tile_budget();
    console.log('');
    console.log('==================== 汇总 ====================');
    console.log(`  PASS ${pass}   FAIL ${fail}`);
    if (failures.length) console.log('  失败: ' + failures.join('; '));
    if (fail) process.exitCode = 1;
}

const watchdog = new Promise((_, reject) => {
    const t = setTimeout(() => reject(new Error('probe timeout (120s)')), 120000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    console.log('FAIL  探针异常: ' + (e && e.stack || e));
    process.exitCode = 1;
}
