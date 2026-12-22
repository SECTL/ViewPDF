/**
 * large-doc-tile-upgrade.mjs —— 批注瓦片「全网格 1x 起步、仅可见集升级」的执行式守卫
 *
 * large-doc-harness.mjs 只用 `const allocDpr = 1` 这条静态正则证明了「起步档是 1x」，
 * 但没有断言「升级条件里必须有 visibleKeys.has(key)」—— 把可见集门删掉，
 * 全网格都在 resize_grid 时直接升到目标 DPR，静态守卫依然全绿，
 * 而 N 页 × 全网格 × 高 DPR 会直接把显存峰值乘以页数（正是本组优化的动机）。
 *
 * 本文件把真实的 tile-renderer.js 抠进 vm sandbox，用 mock canvas 执行
 * init_tiles → resize_grid → _recreate_tile，直接数每块瓦片的 dpr。
 *
 * 用法：node tests/large-doc-tile-upgrade.mjs
 *       VP_APP_SRC=<临时 src> node tests/large-doc-tile-upgrade.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const APP = process.env.VP_APP_SRC || fileURLToPath(new URL('../src', import.meta.url));
const read = (f) => fs.readFileSync(path.join(APP, f).replace(/\\/g, '/'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function eq(label, got, want) {
    if (Object.is(got, want)) { pass++; console.log(`PASS  ${label}`); }
    else { fail++; failures.push(label); console.log(`FAIL  ${label}\n        got=${JSON.stringify(got)} want=${JSON.stringify(want)}`); }
}
function ok(label, cond, detail = '') {
    if (cond) { pass++; console.log(`PASS  ${label}`); }
    else { fail++; failures.push(label); console.log(`FAIL  ${label}${detail ? '  ' + detail : ''}`); }
}

const noop = () => {};
function make_canvas() {
    let _w = 300, _h = 150;
    const c = {
        className: '', style: {}, parentNode: null, dataset: {},
        getContext: () => ctx_stub, appendChild: noop, prepend: noop, removeChild: noop,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: _w, height: _h, right: _w, bottom: _h }),
        querySelector: () => null, querySelectorAll: () => [],
        setAttribute: noop, removeAttribute: noop, hasAttribute: () => false,
        remove: noop, closest: () => null, contains: () => false,
        addEventListener: noop, removeEventListener: noop,
    };
    Object.defineProperty(c, 'width', { get() { return _w; }, set(v) { _w = v | 0; } });
    Object.defineProperty(c, 'height', { get() { return _h; }, set(v) { _h = v | 0; } });
    return c;
}
const ctx_stub = {
    imageSmoothingEnabled: true, lineCap: '', lineJoin: '', globalCompositeOperation: '',
    strokeStyle: '', fillStyle: '', lineWidth: 1,
    save: noop, restore: noop, setTransform: noop, beginPath: noop, closePath: noop,
    moveTo: noop, lineTo: noop, quadraticCurveTo: noop, bezierCurveTo: noop, arc: noop,
    ellipse: noop, rect: noop, fill: noop, stroke: noop, clip: noop,
    drawImage: noop, clearRect: noop, fillRect: noop, translate: noop, rotate: noop, scale: noop,
    getImageData: () => ({ data: new Uint8ClampedArray(4) }),
};

const win = {
    DRAW_CONFIG: { baseDpr: 2, dpr: 2, dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25 },
    state: { strokeHistory: [] },
    // 目标档固定 2x，让「可见集升级」与「全网格升级」产生可观测差异
    ResolutionController: { calc_tile_dpr: () => 2 },
    requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
    requestIdleCallback: (fn) => { fn(); return 1; }, cancelIdleCallback: noop,
    devicePixelRatio: 2,
};
const doc = { createElement: (t) => (t === 'canvas' ? make_canvas() : { style: {} }) };
const sandbox = {
    window: win, document: doc, performance: { now: () => 1000 },
    console, Math, Date, Map, Set, Array, Object, Number, String, JSON,
    parseFloat, parseInt, isFinite,
    setTimeout: () => 1, clearTimeout: noop,
    requestAnimationFrame: () => 1, cancelAnimationFrame: noop,
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(read('modules/canvas/resolution-controller.js'), sandbox, { filename: 'resolution-controller.js' });
vm.runInContext(read('modules/canvas/tile-renderer.js'), sandbox, { filename: 'tile-renderer.js' });

// 2×2 网格（1024×1024 / TILE_SIZE 512），可见矩形只覆盖 '0_0' 一块。
const holder = make_canvas();
const tr = new win.TileRenderer({
    canvasW: 1024, canvasH: 1024, strokeHistoryRef: [], skipBaseCache: true,
    getVisibleRect: () => ({ x: 0, y: 0, width: 512, height: 512 }),
});
tr.init_tiles(holder, 1);

eq('网格为 2×2 共 4 块瓦片', tr.tileInfos.length, 4);
const upgraded = tr.tileInfos.filter((t) => t.dpr > 1);
eq('只有 1 块瓦片升到目标档（不是全网格）', upgraded.length, 1);
eq('升级的正是可见瓦片 0_0', upgraded[0] && upgraded[0].key, '0_0');
eq('其余 3 块保持 1x 起步', tr.tileInfos.filter((t) => t.dpr === 1).length, 3);

// ══════════════════════════════════════════════════════════════════════════
// 高压：4K/8K 网格 × DPR 2/4 × 字节硬预算
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 高压：网格 × DPR × 字节硬预算 ===');

function make_strict_env({ scale = 1, canvasW = 1024, canvasH = 1024, cfg = {} } = {}) {
    const rafs = new Map();
    let rafId = 0;
    const win = {
        DRAW_CONFIG: {
            baseDpr: 2, dpr: 2, dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            ...cfg,
        },
        state: { strokeHistory: [], baseImageObj: null, baseImageLoadId: 0 },
        requestAnimationFrame: (fn) => { rafs.set(++rafId, fn); return rafId; },
        cancelAnimationFrame: (id) => { rafs.delete(id); },
        requestIdleCallback: (fn) => { fn(); return 1; }, cancelIdleCallback: noop,
        devicePixelRatio: 2,
        main_render_strokes_to_context: noop,
        main_reset_context_state: noop,
        StrokeQuadTree: class {
            constructor(b) { this.boundary = b; this.items = []; }
            build(items) { this.items = [...(items || [])]; }
            insert(s) { this.items.push(s); }
            query(rect) {
                return new Set(this.items.filter((s) => !s.bounds ||
                    !(s.bounds.maxX < rect.x || s.bounds.minX > rect.x + rect.width ||
                        s.bounds.maxY < rect.y || s.bounds.minY > rect.y + rect.height)));
            }
        },
    };
    const doc = { createElement: (t) => (t === 'canvas' ? make_canvas() : { style: {} }) };
    const sandbox = {
        window: win, document: doc, performance: { now: () => 1000 },
        console, Math, Date, Map, Set, Array, Object, Number, String, JSON,
        parseFloat, parseInt, isFinite,
        setTimeout: () => 1, clearTimeout: noop,
        requestAnimationFrame: (fn) => { rafs.set(++rafId, fn); return rafId; },
        cancelAnimationFrame: (id) => { rafs.delete(id); },
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(read('modules/canvas/resolution-controller.js'), sandbox, { filename: 'resolution-controller.js' });
    vm.runInContext(read('modules/canvas/tile-renderer.js'), sandbox, { filename: 'tile-renderer.js' });
    const wrapper = make_canvas();
    wrapper.children = [];
    wrapper.appendChild = (c) => { c.parentNode = wrapper; wrapper.children.push(c); return c; };
    wrapper.removeChild = (c) => {
        const i = wrapper.children.indexOf(c);
        if (i >= 0) wrapper.children.splice(i, 1);
        c.parentNode = null;
        return c;
    };
    wrapper.querySelectorAll = (sel) => (sel === '.canvas-tile'
        ? wrapper.children.filter((c) => c.className === 'canvas-tile')
        : []);
    const pump = (limit = 50) => {
        let n = 0;
        while (rafs.size && n++ < limit) {
            const [id, fn] = rafs.entries().next().value;
            rafs.delete(id);
            fn();
        }
    };
    return { win, sandbox, doc, wrapper, pump, rafs, scale };
}

/** 独立复核：所有真正保留下来的画布字节之和（不含任何内部字段捷径）。 */
function retained_canvas_bytes(tr) {
    let bytes = 0;
    const add = (c) => { if (c && c.width > 0 && c.height > 0) bytes += c.width * c.height * 4; };
    for (const info of tr.tileInfos) add(info.canvas);
    for (const e of tr._baseCaches.values()) add(e?.canvas);
    for (const c of tr._snapshotPool) add(c);
    for (const c of tr._offscreen_pool) add(c);
    add(tr._diag_probe);
    bytes += tr._inflightSnapshotBytes + tr._inflightOffscreenBytes;
    return bytes;
}

const mk_stroke = (x, y) => ({
    type: 'draw', color: '#111111', lineWidth: 2, storedWidths: [2],
    points: [{ fromX: x + 20, fromY: y + 20, toX: x + 80, toY: y + 80 }],
    bounds: { minX: x + 10, minY: y + 10, maxX: x + 90, maxY: y + 90 },
});

for (const [label, W, H, dpr] of [
    ['4K@2', 3808, 5389, 2],
    ['4K@4', 3808, 5389, 4],
    ['8K@2', 7680, 4320, 2],
    ['8K@4', 7680, 4320, 4],
]) {
    const env = make_strict_env({ scale: dpr / 2, canvasW: W, canvasH: H });
    const { win, wrapper } = env;    const hist = win.state.strokeHistory;
    const vis = { x: 0, y: 0, width: 1024, height: 1024 };   // 2×2 块可见
    const visFloor = Math.ceil(1024 * dpr) * Math.ceil(1024 * dpr) * 4;
    const budget = visFloor + 4 * 1024 * 1024;
    const tr = new win.TileRenderer({
        canvasW: W, canvasH: H, strokeHistoryRef: hist,
        getVisibleRect: () => vis, skipBaseCache: true,
        lazyCanvasAlloc: true, maxBytes: budget,
    });
    tr.init_tiles(wrapper, dpr / 2);
    tr.get_visible_keys();                    // 生产路径由可见性扫描触达

    const grid = tr.tileInfos.length;
    let badAccounting = 0, badCap = 0;
    const touched = new Set();
    for (let i = 0; i < 30; i++) {
        const col = i % 6, row = Math.floor(i / 6);
        const s = mk_stroke(col * 512, row * 512);
        hist.push(s);
        tr.add_stroke(s);
        touched.add(`${col}_${row}`);
        if (tr.estimate_bytes() !== retained_canvas_bytes(tr)) badAccounting++;
        if (tr.estimate_bytes() > budget) badCap++;
    }
    // 「确实回收了」不能数整张网格：没碰过的空块本来就没有画布。
    // 只看真正落过笔的块，其中不可见的那些必须被降级或归还。
    const demotedTouched = [...touched].filter((k) => {
        const i = tr._tileMap.get(k);
        return !i.canvas || i.dpr < dpr;
    }).length;
    eq(`${label}: 网格 ${grid} 块（${W}×${H}）`, grid, Math.ceil(W / 512) * Math.ceil(H / 512));
    eq(`${label}: 每次落笔后 estimate_bytes == 实际保留画布之和`, badAccounting, 0);
    eq(`${label}: 每次落笔后常驻 ≤ 硬预算`, badCap, 0);
    ok(`${label}: 预算确实触发了回收（落过笔的不可见块被降级/归还）`, demotedTouched > 0,
        `demoted=${demotedTouched}/${touched.size}`);
    // 与上一条互为反面：可见块是「确定近期会用」，一块都不许被回收。
    const visibleTouched = [...touched].filter((k) => tr._lastVisibleKeys.has(k));
    ok(`${label}: 可见块全部保留在目标 DPR（近期确定复用者优先）`,
        visibleTouched.length > 0 && visibleTouched.every((k) => {
            const i = tr._tileMap.get(k);
            return i.canvas && i.dpr === dpr;
        }), `${visibleTouched.length} 块：` + visibleTouched.map((k) => {
            const i = tr._tileMap.get(k);
            return `${k}=${i.canvas ? i.dpr : 'null'}`;
        }).join(','));
    ok(`${label}: 单块瓦片不越物理上限`,
        tr.tileInfos.every((i) => !i.canvas ||
            (i.canvas.width < 16384 && i.canvas.height < 16384 && i.canvas.width * i.canvas.height <= 268435456)));

    // 回视补建：可见块被预算回收后，DPR 检查必须把它补回来（不白屏等待落笔）
    vis.width = 512; vis.height = 512;
    const target = tr._tileMap.get('0_0');
    tr._release_tile_pixels(target);          // 模拟预算回收：画布没了、标脏
    ok(`${label}: 场景有效：可见块已被回收`, !target.canvas && tr.dirty.has(target.key));
    tr._schedule_dpr_update(1, true);
    env.pump();
    ok(`${label}: 可见脏块在 DPR 检查时被补建（不依赖下一次落笔）`,
        !!target.canvas && !tr.dirty.has(target.key));

    tr.reclaim_to(0, { all: true });
    eq(`${label}: 全量回收后零常驻`, tr.estimate_bytes(), 0);
    tr.destroy();
    eq(`${label}: destroy 后零常驻`, tr.estimate_bytes(), 0);
    eq(`${label}: destroy 后画布池清空`, tr._snapshotPool.length + tr._offscreen_pool.length, 0);
    eq(`${label}: destroy 后四叉树释放`, tr._quadtree, null);
}

// ── 记账覆盖全部保留缓冲：底图缓存 / 画布池 / 诊断探针 / 在途 ─────────────
console.log('\n=== 高压：estimate_bytes 覆盖全部保留缓冲 ===');
{
    const { win, doc, wrapper } = make_strict_env({ scale: 1, canvasW: 1024, canvasH: 1024 });
    const hist = win.state.strokeHistory;
    win.state.baseImageObj = { width: 200, height: 200 };
    win.state.baseImageLoadId = 1;
    const tr = new win.TileRenderer({
        canvasW: 1024, canvasH: 1024, strokeHistoryRef: hist,
        getVisibleRect: () => ({ x: 0, y: 0, width: 512, height: 512 }),
        skipBaseCache: false,
    });
    tr.init_tiles(wrapper, 1);
    hist.push(mk_stroke(0, 0));
    tr.mark_all();
    tr.rebuild_all();
    ok('底图缓存非空（场景有效）', tr._baseCaches.size > 0);
    eq('estimate 含底图缓存', tr.estimate_bytes(), retained_canvas_bytes(tr));

    tr.diag_content_ratio(true);
    ok('诊断探针已建立', !!tr._diag_probe);
    eq('estimate 含诊断探针', tr.estimate_bytes(), retained_canvas_bytes(tr));

    const snap = tr._acquire_snapshot(30, 20);
    ok('在途快照计入 estimate', tr._inflightSnapshotBytes === 30 * 20 * 4 &&
        tr.estimate_bytes() === retained_canvas_bytes(tr));
    tr._release_snapshot(snap);
    ok('快照归还后进入池且仍被计入', tr._snapshotPool.length === 1 &&
        tr.estimate_bytes() === retained_canvas_bytes(tr));

    const off = doc.createElement('canvas');
    off.width = 16; off.height = 16;
    tr._rebuildQueue = [tr.tileInfos[0]];      // 有确定的下一轮重建才允许池化
    tr._release_offscreen(off);
    ok('离屏池只在排队重建时保留且计入 estimate', tr._offscreen_pool.length === 1 &&
        tr.estimate_bytes() === retained_canvas_bytes(tr));
    tr._rebuildQueue = null;
    tr._release_speculative_pools();
    ok('离屏池空闲后归还', tr._offscreen_pool.length === 0 &&
        tr.estimate_bytes() === retained_canvas_bytes(tr));

    // 优先级：只超 1 字节时，先丢底图缓存，瓦片一像素都不动。
    const baseCountBefore = tr._baseCaches.size;
    const dprBefore = new Map(tr.tileInfos.filter((i) => i.canvas).map((i) => [i.key, i.dpr]));
    const sizeBefore = new Map(tr.tileInfos.filter((i) => i.canvas).map((i) => [i.key, i.canvas.width]));
    tr.set_byte_budget(tr.estimate_bytes() - 1);
    ok('超预算先丢底图缓存（确实减少了）', tr._baseCaches.size < baseCountBefore,
        `${baseCountBefore} -> ${tr._baseCaches.size}`);
    eq('丢缓存阶段不动瓦片尺寸',
        tr.tileInfos.filter((i) => i.canvas).every((i) => sizeBefore.get(i.key) === i.canvas.width && dprBefore.get(i.key) === i.dpr),
        true);
    ok('回收后不超预算', tr.estimate_bytes() <= tr.get_byte_budget());

    tr.reclaim_to(0, { all: true });
    eq('reclaim_to(0, all) 后零常驻', tr.estimate_bytes(), 0);
    eq('reclaim_to(0, all) 后池清空', tr._snapshotPool.length + tr._offscreen_pool.length, 0);

    hist.push(mk_stroke(600, 600));
    tr.add_stroke(hist[hist.length - 1]);
    tr._build_quadtree();
    ok('销毁前四叉树存在', tr._quadtree != null);
    tr.destroy();
    eq('destroy 后 estimate 归零', tr.estimate_bytes(), 0);
    eq('destroy 后四叉树释放', tr._quadtree, null);
    eq('destroy 后池清空', tr._snapshotPool.length + tr._offscreen_pool.length, 0);
    ok('destroy 后所有瓦片画布 backing store 归零',
        tr.tileInfos.every((i) => !i.canvas || (i.canvas.width === 0 && i.canvas.height === 0)));
}

// ── 高分辨率健壮性：异常倍率必须被物理上限钳制，而不是分配黑画布 ──────────
console.log('\n=== 高压：异常倍率的物理上限钳制 ===');
{
    const { win, wrapper } = make_strict_env({ scale: 100, canvasW: 3808, canvasH: 5389, cfg: { dprMax: 10000 } });
    const tr = new win.TileRenderer({
        canvasW: 3808, canvasH: 5389, strokeHistoryRef: [],
        getVisibleRect: () => ({ x: 0, y: 0, width: 512, height: 512 }),
        skipBaseCache: true, lazyCanvasAlloc: true,
        maxBytes: 2 * 1024 * 1024 * 1024,      // 预算不是这道闸的判据
    });
    tr.init_tiles(wrapper, 100);
    tr.get_visible_keys();
    const info = tr._tileMap.get('0_0');
    tr._ensure_tile_canvas(info, 200);
    ok('异常倍率被钳制到物理上限内',
        info.canvas.width < 16384 && info.canvas.height < 16384 &&
        info.canvas.width * info.canvas.height <= 268435456,
        `${info.canvas.width}x${info.canvas.height} dpr=${info.dpr}`);
    ok('钳制后的 dpr 有限、为正、且确实低于请求值',
        Number.isFinite(info.dpr) && info.dpr > 0 && info.dpr < 200, String(info.dpr));
    eq('惰性块（无内容）不会被分配画布',
        tr.tileInfos.filter((i) => i.key !== '0_0' && i.canvas).length, 0);
    eq('非法倍率回落到 1x', tr._safe_tile_dpr(info.rect, NaN), 1);
    eq('负倍率回落到 1x', tr._safe_tile_dpr(info.rect, -5), 1);
    eq('Infinity 倍率回落到 1x', tr._safe_tile_dpr(info.rect, Infinity), 1);
    ok('合法倍率原样保留', tr._safe_tile_dpr(info.rect, 2) === 2);

    // 网格收缩：被移除的块必须归还 backing store（不是只摘 DOM 等 GC）
    const removed = tr._tileMap.get('7_10');
    ok('场景有效：边缘块存在', !!removed);
    tr._ensure_tile_canvas(removed, 2);          // 给它真实 backing store
    const removedCanvas = removed.canvas;
    ok('场景有效：边缘块已分配画布', !!removedCanvas && removedCanvas.width > 0);
    tr.set_canvas_size(1024, 1024);
    tr.resize_grid(wrapper);
    eq('网格收缩后被移除块的 backing store 归零',
        removedCanvas.width * removedCanvas.height, 0);

    // 换文档/清空重来：init_tiles 必须把旧画布也显式归还，而不是等 GC。
    const beforeReinit = wrapper.children.slice();
    ok('场景有效：重建前容器里还有旧画布', beforeReinit.length > 0);
    tr.init_tiles(wrapper, 1);
    ok('init_tiles 重建时旧画布 backing store 已归还',
        beforeReinit.every((c) => c.width === 0 && c.height === 0),
        beforeReinit.map((c) => c.width + 'x' + c.height).join(','));
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) for (const f of failures) console.log('  - ' + f);
process.exit(fail ? 1 : 0);
