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

    // 反例：530MB 出自 8K CSS @ DPR2（7680 CSS 宽再乘 2），不是 4K 的数字。
    const rc8 = load(2);
    const out8k2 = rc8.calc_overlay_dpr(1, { css_w: 7680, css_h: 4320 });
    const b8 = count_canvas_bytes(Math.ceil(7680 * out8k2), Math.ceil(4320 * out8k2));
    console.log(`  反例：8K CSS 7680x4320 @ 显示DPR 2 → overlay DPR ${out8k2}，` +
        `${Math.ceil(7680 * out8k2)}x${Math.ceil(4320 * out8k2)} = ${MiB(b8)} MiB`);
    eq('530MB 对应 8K@2（清晰度下限顶回显示 DPR，预算让位）', out8k2, 2);
    ok('8K@2 覆盖层 ≈ 530MB（这才是 530 的来源，4K 只有 132.7MB）',
        b8 === 15360 * 8640 * 4, MiB(b8) + ' MiB');

    // 物理上限优先于清晰度：8K@3 是 23040×12960，Chromium 只会给黑画布。
    const rc8b = load(3);
    const out8k3 = rc8b.calc_overlay_dpr(1, { css_w: 7680, css_h: 4320 });
    const bw3 = Math.ceil(7680 * out8k3), bh3 = Math.ceil(4320 * out8k3);
    console.log(`  物理上限：8K CSS @ 显示DPR 3 → overlay DPR ${out8k3}，backing ${bw3}x${bh3}`);
    ok('8K@3 被物理上限压到 2（不是 3）', out8k3 === 2);
    ok('8K@3 的最终 backing 不超过单边 / 面积硬上限',
        bw3 <= 16384 && bh3 <= 16384 && bw3 * bh3 <= 268435456, `${bw3}x${bh3}`);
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
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log(`4K 视口 ${VIEW_W}x${VIEW_H}；A4 fit-width 页 ${Math.ceil(PAGE_W)}x${Math.ceil(PAGE_H)} = ${MiB(PAGE_BYTES)} MiB`);
    run_overlay();
    run_tiles();
    await run_worker_host();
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
