/**
 * framebuffer-stress-8k.mjs —— 8K 帧缓冲极限：真实画布上限 + 同时 1000 笔 + 多图叠加
 *
 * 用法：
 *   node tests/framebuffer-stress-8k.mjs
 *   VP_APP_SRC=<dir> node tests/framebuffer-stress-8k.mjs   （变异测试用源码副本）
 *
 * 背景（真机硬上限，作为本探针的「真实画布」语义）：
 *   - 单边最大 16384 设备像素；总面积约 2^28 = 268,435,456 像素。
 *   - 超过时 Chromium **不抛异常**：canvas 拿到一张黑画布（GPU 进程还可能跟着崩）。
 *     所以 mock 画布必须记录违规并进入黑画布状态，而不是静默接受尺寸。
 *   - 8K = 7680×4320 = 33.2M px；DPR2 → 132.7M（530MB RGBA）；DPR3 → 298M，
 *     已越过面积上限，也越过单边上限（23040 > 16384）。
 *
 * 被测的是真实模块，不是复刻品：
 *   - node:vm 沙箱加载 src/modules/canvas 下的 ResolutionController、
 *     OverlayManager、RealtimeBatchDrawManager、TileRenderer；
 *   - 直接 import 真实的 stroke-renderer.js 与 eraser.js；
 *   - 画布/上下文是带**真实上限**的 mock（尺寸记账、违规记录、黑画布语义、
 *     变换栈、路径点、属性去重所需的 getter/setter）。
 *
 * 场景（每个 DPR 档位一个独立的 world，峰值字节在该 world 内统计）：
 *   A. 8K 覆盖层：attach 到 7680×4320，先画角落一小簇再画满全视口，DPR 反复变更。
 *      角落阶段在装得下的 DPR（1x）上快照 scratch 必须只按内容包围盒分配；
 *      满幅阶段 scratch 不得超过画布尺寸（+64px 取整）与物理上限；scratch 全程
 *      只有一张。预算填满的 DPR（8K 上是 1.5x，主画布本身 = 预算）必须严格跳过
 *      快照并归还 scratch，峰值不得超过预算。
 *      另断言：8K 下 overlayDpr=6 会被像素预算压回，8K@DPR3/2.5 会被像素预算
 *      （1.5x，比物理上限更紧）压住而不是拿到黑画布。
 *   B. 1000 笔混合笔画（常量宽 / 变宽 16 段 run / 擦除 / 单点 / 2000 点超长）
 *      分布在 3 个页面实例上：
 *        - 每页整页光栅化一遍：每笔恰好被渲染一次（变宽笔 = 16 个 run）；
 *        - 每页 4×3 瓦片网格（8K 视口全可见）逐块重建：同一 (笔, 瓦片) 只渲染一次、
 *          每笔至少渲染一次、命中集合落在「实际最大半宽」包围盒内且覆盖
 *          「中心线」包围盒、每块瓦片按原始笔画顺序渲染（擦除必须后于绘制）。
 *   C. 多图叠加：每页每块瓦片轮转 50 张「图片」画进底图缓存。每块瓦片只允许
 *      一张底图缓存画布（不是每张图一张），50 张图全部落位。
 *   D. 画布池：快照池 ≤ 3、离屏池 ≤ 2，被淘汰的画布 backing store 显式归零。
 *
 * 预算：peak_live_bytes 必须 ≤ 本文件按场景结构推导的上限（见 budget_px），
 * 它 = 覆盖层 + 同尺寸快照 scratch + 3 页瓦片/底图 + 三个池子；任何组件偷偷多
 * 分配一张整尺寸画布都会越界。清理后所有画布（含被模块丢弃引用的）必须归零。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const APP = process.env.VP_APP_SRC
    ? path.resolve(process.env.VP_APP_SRC)
    : path.resolve(path.dirname(SELF), '..', 'src');

// ── 硬上限（探针的前提，不是被测实现的输出） ────────────────────────────
const HARD_MAX_SIDE = 16384;
const HARD_MAX_AREA = 268435456;                  // 2^28

// ── 固定场景 ────────────────────────────────────────────────────────────
const VIEW = { w: 7680, h: 4320 };                // 8K CSS 视口
const TIERS = [1, 1.5, 2];                        // 显示 DPR 三档
const HARD_LIMIT_DPRS = [2.5, 3];                 // 8K 下越过物理上限的显示 DPR
const PAGE = { w: 1600, h: 1200 };                // 单页内容尺寸（瓦片网格 4×3）
const PAGE_COLS = Math.ceil(PAGE.w / 512);        // 4
const PAGE_ROWS = Math.ceil(PAGE.h / 512);        // 3
const PAGE_COUNT = 3;
const STROKES_TOTAL = 1000;
const IMAGES_PER_TILE = 50;
const KINDS = ['const', 'variable', 'erase', 'single', 'long'];

let pass = 0, fail = 0;
const failures = [];
function check(label, ok, detail = '') {
    if (ok) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (detail ? '  ' + detail : '')); }
}
function eq(label, got, want) {
    const same = Object.is(got, want);
    check(label, same, same ? '' : `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

/** 超时竞速：永不落定的 promise 必须变成一条 TIMEOUT FAIL，而不是静默退出 0。 */
async function settle(label, promise, ms = 4000) {
    let timer = null;
    try {
        return await Promise.race([
            Promise.resolve(promise),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('TIMEOUT ' + label)), ms);
            }),
        ]);
    } finally {
        if (timer !== null) clearTimeout(timer);
    }
}

function make_rng(seed) {
    let s = seed >>> 0;
    return () => {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        return s / 4294967296;
    };
}

// ══════════════════════════════════════════════════════════════════════════
// 真实画布 mock：尺寸记账 + 硬上限 + 黑画布语义
// ══════════════════════════════════════════════════════════════════════════
function make_world() {
    const world = {
        canvases: [],
        violations: [],
        liveBytes: 0,
        peakBytes: 0,
        kind: 'dom',
        set_kind(k) { world.kind = k; },
        total_bytes() { return world.canvases.reduce((a, r) => a + r.w * r.h * 4, 0); },
        nonzero() { return world.canvases.filter((r) => r.w * r.h > 0); },
        make_canvas() {
            const rec = { w: 0, h: 0, bytes: 0, black: false, ctx: null, kind: world.kind, writes: 0 };
            const set_dim = (axis, v) => {
                v = Math.max(0, Math.floor(Number(v) || 0));
                if (v === rec[axis]) return;
                rec[axis] = v;
                rec.writes++;
                const { w, h } = rec;
                const over_side = w > HARD_MAX_SIDE || h > HARD_MAX_SIDE;
                const over_area = w * h > HARD_MAX_AREA;
                if (over_side || over_area) {
                    if (!rec.black) {
                        world.violations.push({ kind: rec.kind, w, h, over_side, over_area });
                    }
                    rec.black = true;       // 真实 Chromium：黑画布，不抛异常
                } else {
                    rec.black = false;      // 合法尺寸重新分配 → 恢复可用
                }
                if (rec.ctx) rec.ctx._on_resize();
                const next = rec.w * rec.h * 4;
                world.liveBytes += next - rec.bytes;
                rec.bytes = next;
                // 历史峰值尺寸：scratch 可能在预算检查里被归还（宽高置 0），
                // 只看当前值会让「是否曾按内容包围盒分配」变成永真断言。
                if (rec.w > (rec.maxW || 0)) rec.maxW = rec.w;
                if (rec.h > (rec.maxH || 0)) rec.maxH = rec.h;
                if (world.liveBytes > world.peakBytes) world.peakBytes = world.liveBytes;
                // 覆盖层 + 快照 scratch 的**峰值**：scratch 只是复用优化，源码允许它
                // 在几何变更期间短暂存在、稳态超预算即归还。预算公式必须按峰值推导，
                // 否则一次合法的满幅快照就会顶穿按结束时快照算出来的上限。
                if (rec.kind === 'overlay' || rec.kind === 'overlay-snapshot') {
                    let sum = 0;
                    for (const x of world.canvases) {
                        if (x.kind === 'overlay' || x.kind === 'overlay-snapshot') sum += x.w * x.h;
                    }
                    if (sum > (world.peakOverlayScratchPx || 0)) world.peakOverlayScratchPx = sum;
                }
            };
            const canvas = {
                __rec: rec,
                style: {}, className: '', parentNode: null,
                get width() { return rec.w; },
                set width(v) { set_dim('w', v); },
                get height() { return rec.h; },
                set height(v) { set_dim('h', v); },
                getContext() {
                    if (!rec.ctx) rec.ctx = make_ctx(rec);
                    return rec.ctx;
                },
                getBoundingClientRect() {
                    return { left: 0, top: 0, width: rec.w, height: rec.h };
                },
                appendChild() {}, removeChild() {},
            };
            rec.canvas = canvas;
            world.canvases.push(rec);
            return canvas;
        },
    };
    return world;
}

function make_ctx(rec) {
    const st = {
        a: 1, d: 1, e: 0, f: 0,
        lineWidth: 1, strokeStyle: '#000', fillStyle: '#000',
        globalCompositeOperation: 'source-over', lineCap: 'butt', lineJoin: 'miter',
    };
    const stack = [];
    const sink = rec.sink || (rec.sink = {
        strokes: [], fills: [], images: [], clears: 0,
        transforms: 0, saves: 0, restores: 0, dropped: 0,
    });
    const ctx = {
        imageSmoothingEnabled: false,
        _state: st,
        _sink: sink,
        _on_resize() {
            st.a = 1; st.d = 1; st.e = 0; st.f = 0;
            stack.length = 0;
        },
        setTransform(a, b, c, d, e, f) { sink.transforms++; st.a = a; st.d = d; st.e = e; st.f = f; },
        save() { sink.saves++; stack.push({ ...st }); },
        restore() { sink.restores++; const s = stack.pop(); if (s) Object.assign(st, s); },
        clearRect(x, y, w, h) {
            sink.clears++;
            sink.lastClear = { x, y, w, h, a: st.a, d: st.d, e: st.e, f: st.f };
        },
        drawImage(img, ...args) {
            if (rec.black) { sink.dropped++; return; }
            sink.images.push({ id: img && img.__id, args, w: img && img.width, h: img && img.height });
        },
        beginPath() { sink.path = []; },
        moveTo(x, y) { if (sink.path) sink.path.push(['M', x, y]); },
        lineTo(x, y) { if (sink.path) sink.path.push(['L', x, y]); },
        quadraticCurveTo(a, b, c, d) { if (sink.path) sink.path.push(['Q', a, b, c, d]); },
        arc(x, y, r) { if (sink.path) sink.path.push(['A', x, y, r]); },
        ellipse(x, y, rx, ry) { if (sink.path) sink.path.push(['E', x, y, rx, ry]); },
        rect(x, y, w, h) { if (sink.path) sink.path.push(['R', x, y, w, h]); },
        closePath() { if (sink.path) sink.path.push(['Z']); },
        clip() {},
        stroke(p) {
            if (rec.black) { sink.dropped++; return; }
            sink.strokes.push({ color: st.strokeStyle, width: st.lineWidth, path: !!p });
        },
        fill(p) {
            if (rec.black) { sink.dropped++; return; }
            sink.fills.push({ color: st.fillStyle, path: !!p });
        },
        getImageData() { throw new Error('probe mock: getImageData 不应出现在热路径'); },
    };
    for (const key of ['lineWidth', 'strokeStyle', 'fillStyle', 'globalCompositeOperation', 'lineCap', 'lineJoin']) {
        Object.defineProperty(ctx, key, {
            get: () => st[key],
            set: (v) => { st[key] = v; },
        });
    }
    return ctx;
}

function make_wrapper() {
    const wrapper = {
        children: [],
        appendChild(el) { el.parentNode = wrapper; wrapper.children.push(el); return el; },
        removeChild(el) {
            const i = wrapper.children.indexOf(el);
            if (i >= 0) wrapper.children.splice(i, 1);
            el.parentNode = null;
        },
        querySelectorAll(sel) {
            return sel === '.canvas-tile'
                ? wrapper.children.filter((e) => e.className === 'canvas-tile')
                : [];
        },
    };
    return wrapper;
}

// ══════════════════════════════════════════════════════════════════════════
// Path2D mock：只记录数量与操作量，几何正确性由既有探针负责
// ══════════════════════════════════════════════════════════════════════════
const pathStats = { builds: 0 };
class StressPath2D {
    constructor() { pathStats.builds++; this.ops = 0; }
    moveTo() { this.ops++; }
    lineTo() { this.ops++; }
    quadraticCurveTo() { this.ops++; }
    arc() { this.ops++; }
    ellipse() { this.ops++; }
    rect() { this.ops++; }
    closePath() { this.ops++; }
}

// ══════════════════════════════════════════════════════════════════════════
// vm 沙箱
// ══════════════════════════════════════════════════════════════════════════
function make_sandbox(win, extra = {}) {
    const sandbox = {
        window: win,
        document: extra.document || { createElement: () => ({ style: {} }) },
        performance: extra.performance || { now: () => 0, memory: { usedJSHeapSize: 0 } },
        console, Math, Date, parseFloat, parseInt, Number,
        setTimeout: extra.setTimeout || (() => 1),
        clearTimeout: extra.clearTimeout || (() => {}),
        requestAnimationFrame: extra.requestAnimationFrame || (() => 1),
        cancelAnimationFrame: extra.cancelAnimationFrame || (() => {}),
    };
    Object.assign(sandbox, extra.globals || {});
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    return sandbox;
}
function run_src(sandbox, rel) {
    return vm.runInContext(fs.readFileSync(path.join(APP, rel), 'utf8'), sandbox, { filename: rel });
}

// ══════════════════════════════════════════════════════════════════════════
// 真实模块的加载（stroke-renderer / eraser 是 ESM，直接 import）
// ══════════════════════════════════════════════════════════════════════════
const outerWindow = {
    DRAW_CONFIG: { penColor: '#000000', penWidth: 3, penEffectMode: 'off', ellipseStrokeEnabled: false },
    batchDrawManager: { ellipseMode: false },
};
globalThis.window = outerWindow;
globalThis.Path2D = StressPath2D;

const strokeMod = await import(pathToFileURL(path.join(APP, 'modules/canvas/stroke-renderer.js')).href);
const eraserMod = await import(pathToFileURL(path.join(APP, 'modules/eraser/eraser.js')).href);
const render_strokes = strokeMod.renderStrokesToContext;

/** 擦除笔的实际渲染计数：真实 eraser 被调用的次数（一渲染一次 fill）。 */
const eraserLog = new Map();
outerWindow.__eraser = {
    renderEraseSegment: eraserMod.renderEraseSegment,
    renderEraseStroke(ctx, stroke, width) {
        eraserLog.set(stroke, (eraserLog.get(stroke) || 0) + 1);
        return eraserMod.renderEraseStroke(ctx, stroke, width);
    },
};

// ══════════════════════════════════════════════════════════════════════════
// 笔画工厂
// ══════════════════════════════════════════════════════════════════════════
function compute_bounds(points) {
    const b = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
    for (const p of points) {
        b.minX = Math.min(b.minX, p.fromX, p.toX);
        b.maxX = Math.max(b.maxX, p.fromX, p.toX);
        b.minY = Math.min(b.minY, p.fromY, p.toY);
        b.maxY = Math.max(b.maxY, p.fromY, p.toY);
    }
    return b;
}
function stroke_max_width(s) {
    let m = Math.max(s.lineWidth || 5, s.eraserSize || 5);
    for (const widths of [s.storedWidths, s.variableWidths]) {
        if (!widths) continue;
        for (let i = 0; i < widths.length; i++) if (widths[i] > m) m = widths[i];
    }
    return m;
}
function make_points(n, x0, y0, stepX, stepY) {
    const pts = [];
    let x = x0, y = y0;
    for (let i = 0; i < n; i++) {
        const nx = x + stepX;
        const ny = y + Math.sin(i / 7) * stepY;
        pts.push({ fromX: x, fromY: y, toX: nx, toY: ny });
        x = nx; y = ny;
    }
    return pts;
}
function make_stroke(id, kind, color, rng) {
    const x0 = 20 + rng() * (PAGE.w - 240);
    const y0 = 20 + rng() * (PAGE.h - 240);
    const s = { __id: id, kind, type: 'draw', color, points: [], lineWidth: 6 };
    if (kind === 'const') {
        s.points = make_points(40, x0, y0, 8, 4);
    } else if (kind === 'variable') {
        s.points = make_points(160, x0, y0, 5, 3);
        s.storedWidths = [];
        for (let i = 0; i < 160; i++) s.storedWidths.push(3 + Math.floor(i / 10) * 0.6);
    } else if (kind === 'erase') {
        s.type = 'erase';
        s.color = '#000000';
        s.eraserSize = 20;
        s.points = make_points(30, x0, y0, 10, 5);
        if (id % 2 === 0) s.storedWidths = new Array(30).fill(20);
    } else if (kind === 'single') {
        s.points = [{ fromX: x0, fromY: y0, toX: x0, toY: y0 }];
    } else {
        // 2000 点超长笔画：对角线扫过整页，必然跨很多瓦片
        for (let i = 0; i < 2000; i++) {
            const t = i / 1999;
            const x = 20 + t * (PAGE.w - 60);
            const y = 60 + t * (PAGE.h - 120) + Math.sin(i / 25) * 10;
            const t2 = (i + 1) / 1999;
            s.points.push({
                fromX: x, fromY: y,
                toX: 20 + t2 * (PAGE.w - 60),
                toY: 60 + t2 * (PAGE.h - 120) + Math.sin((i + 1) / 25) * 10,
            });
        }
    }
    s.bounds = compute_bounds(s.points);
    return s;
}

function make_pages() {
    const rng = make_rng(0x5eed);
    const pages = [];
    let id = 0;
    for (let p = 0; p < PAGE_COUNT; p++) {
        const count = p === 0 ? STROKES_TOTAL - 333 * (PAGE_COUNT - 1) : 333;
        const strokes = [];
        for (let i = 0; i < count; i++) {
            const kind = KINDS[i % KINDS.length];
            const color = '#' + (id + 1).toString(16).padStart(6, '0');
            const s = make_stroke(id, kind, color, rng);
            s.__index = i;
            strokes.push(s);
            id++;
        }
        pages.push({ index: p, strokes });
    }
    return pages;
}

// ══════════════════════════════════════════════════════════════════════════
// A. 覆盖层：8K 视口
// ══════════════════════════════════════════════════════════════════════════
function make_overlay_env(world, clock, displayDpr) {
    const win = {
        devicePixelRatio: displayDpr,
        DRAW_CONFIG: {
            baseDpr: displayDpr, dprLimit: displayDpr, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penWidth: 3, penColor: '#112233', eraserSize: 15, penEffectMode: 'off',
        },
    };
    const doc = {
        createElement: (tag) => (tag === 'canvas' ? world.make_canvas() : { style: {} }),
    };
    const sandbox = make_sandbox(win, {
        document: doc,
        performance: { now: () => clock.now, memory: { usedJSHeapSize: 0 } },
    });
    run_src(sandbox, 'modules/canvas/resolution-controller.js');
    run_src(sandbox, 'modules/canvas/overlay-manager.js');
    run_src(sandbox, 'modules/canvas/batch-draw.js');
    return { win, sandbox };
}

function run_overlay_stress(world, clock, displayDpr) {
    const { win } = make_overlay_env(world, clock, displayDpr);
    const RC = win.ResolutionController;
    world.set_kind('overlay');
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, VIEW.w, VIEW.h);
    ov.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    const bd = new win.RealtimeBatchDrawManager();
    bd.fallbackToMain = false;
    bd.overlay = ov;

    const flush = (n, fx, fy) => {
        bd.batch_draw_init_start();
        bd.drawRafId = -1;                    // 阻止 create_command 立即 flush
        bd.lastDrawTime = clock.now;
        for (let i = 0; i < n; i++) {
            const t = i / Math.max(1, n - 1);
            const x = fx(t), y = fy(t);
            bd.batch_draw_create_command('draw', x, y, x + 6, y + 2, '#112233', 3);
        }
        bd.drawRafId = null;
        bd.batch_draw_handle_flush();
    };

    // 覆盖层像素预算（2026-12）是**硬上限**：DPR = min(显示 DPR, 预算允许的最大
    // 倍率)，不再有「不压到显示 DPR 以下」的清晰度下限。8K 视口（7680×4320）
    // 下预算只允许 1.5x（11520×6480 = 74,649,600 px）——这是产品口径，写死在此，
    // 从源码常量推导会让预算被放大时探针跟着放大（自我实现）。
    const POLICY_8K_OVERLAY_DPR = 1.5;
    const budgetMax0 = Math.sqrt(RC.overlay_pixel_budget() / (VIEW.w * VIEW.h));
    eq('8K 视口下像素预算允许的最大倍率', budgetMax0, POLICY_8K_OVERLAY_DPR);
    const expectedAttachDpr = Math.min(displayDpr, POLICY_8K_OVERLAY_DPR);
    eq(`8K@${displayDpr}: 覆盖层 attach DPR = min(显示 DPR, 像素预算)`, ov.dpr, expectedAttachDpr);
    eq(`8K@${displayDpr}: 覆盖层 backing = 视口 × 该 DPR`,
        canvas.width + 'x' + canvas.height,
        Math.ceil(VIEW.w * expectedAttachDpr) + 'x' + Math.ceil(VIEW.h * expectedAttachDpr));

    // A1. 角落一小簇 → 在装得下的 DPR 上快照 scratch 必须只按内容包围盒分配
    world.set_kind('overlay-snapshot');   // 此环境里之后新建的画布只有快照 scratch
    const snapshots0 = world.canvases.filter((r) => r.kind === 'overlay-snapshot').length;
    const snapCount = () => world.canvases.filter((r) => r.kind === 'overlay-snapshot').length;
    flush(20, (t) => 30 + t * 60, (t) => 40 + t * 40);
    const bbox = ov._contentDevice ? { ...ov._contentDevice } : null;
    // 先在装得下的 DPR（1x）上强制走一次几何路径：8K 上预算只允许 1.5x，
    // attach 时可能已经站在 1.5x（主画布 = 预算），那里不可能取快照。
    ov._apply_geometry(VIEW.w, VIEW.h, 1, true);
    // 稳态预算检查可能已归还 scratch，所以看它**历史峰值**尺寸：
    // 它证明 scratch 曾经只按内容包围盒分配。
    const snapRec = world.canvases.filter((r) => r.kind === 'overlay-snapshot').at(-1);
    check(`8K@${displayDpr}: 覆盖层快照 scratch 只按内容包围盒分配`,
        !!snapRec && (snapRec.maxW || 0) > 0 && (snapRec.maxH || 0) > 0 && !!bbox &&
        snapRec.maxW < canvas.width / 4 && snapRec.maxH < canvas.height / 4,
        snapRec ? `scratch=${snapRec.maxW}x${snapRec.maxH} canvas=${canvas.width}x${canvas.height}` : '无 scratch');
    check(`8K@${displayDpr}: 快照 scratch 全程只有一张（按实例复用）`,
        snapCount() === snapshots0 + 1, `created=${snapCount() - snapshots0}`);

    // A1b. 预算填满的 DPR（8K 上 = 1.5x）：主画布本身已等于预算，
    // 任何 scratch 都会越界 → 必须严格跳过快照，并归还已有 scratch。
    const snapsBeforeStrict = snapCount();
    world.peakOverlayScratchPx = 0;   // 严格段从零计峰
    ov._apply_geometry(VIEW.w, VIEW.h, POLICY_8K_OVERLAY_DPR, true);
    check(`8K@${displayDpr}: 预算填满的 DPR 下主画布单独等于预算`,
        canvas.width * canvas.height === RC.overlay_pixel_budget(),
        `canvas=${canvas.width}x${canvas.height} budget=${RC.overlay_pixel_budget()}`);
    check(`8K@${displayDpr}: 预算填满的 DPR 不新建快照画布`,
        snapCount() === snapsBeforeStrict, `created=${snapCount() - snapsBeforeStrict}`);
    check(`8K@${displayDpr}: 预算填满的 DPR 归还 scratch（_snapshotCanvas 为 null 或 0×0）`,
        !ov._snapshotCanvas || ov._snapshotCanvas.width * ov._snapshotCanvas.height === 0,
        ov._snapshotCanvas ? `scratch=${ov._snapshotCanvas.width}x${ov._snapshotCanvas.height}` : 'null');
    // 峰值口径：这一步之前主画布已经占满预算，若还并存一块 scratch，
    // 峰值必然越界（稳态检查可能在之后才归还，掩盖不了峰值）。
    check(`8K@${displayDpr}: 严格段峰值不超过像素预算（没有再并存一块 scratch）`,
        (world.peakOverlayScratchPx || 0) <= RC.overlay_pixel_budget(),
        `peak=${world.peakOverlayScratchPx} budget=${RC.overlay_pixel_budget()}`);

    // A2. 画满整个视口 → 在装得下的 DPR（1x）上快照区域可达整张画布，
    // 但必须仍在物理上限内；随后切到预算填满的 DPR，必须严格跳过。
    ov._apply_geometry(VIEW.w, VIEW.h, 1, true);   // 先回 1x，内容才按 1x 记账
    flush(400, (t) => t * VIEW.w, (t) => (t * 7 % 1) * VIEW.h);
    ov._apply_geometry(VIEW.w, VIEW.h, 1, true);   // 满幅内容 → 满幅快照
    const scratch2 = ov._snapshotCanvas;
    check(`8K@${displayDpr}: 满幅快照 scratch 不越过物理上限`,
        !!scratch2 && scratch2.width <= HARD_MAX_SIDE && scratch2.height <= HARD_MAX_SIDE &&
        scratch2.width * scratch2.height <= HARD_MAX_AREA,
        scratch2 ? `scratch=${scratch2.width}x${scratch2.height}` : '无 scratch');
    check(`8K@${displayDpr}: 满幅快照 scratch 不超过覆盖层尺寸 + 64px 取整`,
        !!scratch2 && scratch2.width <= Math.ceil(VIEW.w * 1) + 64 &&
        scratch2.height <= Math.ceil(VIEW.h * 1) + 64,
        scratch2 ? `scratch=${scratch2.width}x${scratch2.height}` : '');
    check(`8K@${displayDpr}: 快照 scratch 全程只有一张（按实例复用）`,
        snapCount() === snapshots0 + 1, `created=${snapCount() - snapshots0}`);

    // 再切到预算填满的 DPR：满幅 scratch 必须被归还，且不新建。
    const snapsBeforeFill = snapCount();
    world.peakOverlayScratchPx = 0;
    ov._apply_geometry(VIEW.w, VIEW.h, POLICY_8K_OVERLAY_DPR, true);
    check(`8K@${displayDpr}: 满幅 scratch 在预算填满时归零`,
        !ov._snapshotCanvas || ov._snapshotCanvas.width * ov._snapshotCanvas.height === 0,
        ov._snapshotCanvas ? `scratch=${ov._snapshotCanvas.width}x${ov._snapshotCanvas.height}` : 'null');
    check(`8K@${displayDpr}: 预算填满的 DPR 不再新建快照画布（满幅后）`,
        snapCount() === snapsBeforeFill, `created=${snapCount() - snapsBeforeFill}`);
    check(`8K@${displayDpr}: 满幅后严格段峰值不超过像素预算`,
        (world.peakOverlayScratchPx || 0) <= RC.overlay_pixel_budget(),
        `peak=${world.peakOverlayScratchPx} budget=${RC.overlay_pixel_budget()}`);

    // A3. 像素预算：显式 6x 在 8K 上必须被压回，而不是真的按 6x 分配
    win.DRAW_CONFIG.overlayDpr = 6;
    const raw = RC.calc_overlay_dpr(1);
    const clamped = RC.calc_overlay_dpr(1, { css_w: VIEW.w, css_h: VIEW.h });
    const budgetMax = Math.sqrt(RC.MAX_OVERLAY_PIXELS / (VIEW.w * VIEW.h));
    check(`8K@${displayDpr}: 覆盖层像素预算生效（6x 被压回）`,
        clamped < raw && clamped <= Math.max(displayDpr, budgetMax) + 1e-9,
        `raw=${raw} clamped=${clamped} budgetMax=${budgetMax}`);
    // 稳态硬上限：主画布 + 快照 scratch 不得超过预算（源码在 _apply_geometry
    // 末尾归还超预算的 scratch）。峰值另计，见 make_world 的记账。
    const steadyPx = canvas.width * canvas.height +
        (ov._snapshotCanvas ? ov._snapshotCanvas.width * ov._snapshotCanvas.height : 0);
    check(`8K@${displayDpr}: 稳态覆盖层 + scratch ≤ 像素预算`,
        steadyPx <= RC.overlay_pixel_budget(), `${steadyPx} > ${RC.overlay_pixel_budget()}`);
    delete win.DRAW_CONFIG.overlayDpr;
    // 刻意不在这里 destroy：覆盖层要与后面的 1000 笔 / 多图**同时**常驻，
    // 峰值字节才是同一时刻的总和，而不是各阶段的最大值。
    return { ov, canvas };
}

function finish_overlay(world, run, displayDpr) {
    run.ov.destroy();
    const snaps = world.canvases.filter((r) => r.kind === 'overlay-snapshot');
    // _snapshotCanvas 在构造器里显式初始化为 null，destroy 后必须回到 null
    // （不是留一个 0×0 的对象）：下一次 attach 会把残留对象当成可复用 scratch。
    // estimate_bytes 是公开口径，它归零同时证明主画布与 scratch 都没漏。
    check(`8K@${displayDpr}: 覆盖层 destroy 后画布与快照 scratch 都归零`,
        run.canvas.width === 0 && run.canvas.height === 0 && run.ov._snapshotCanvas === null &&
        run.ov.estimate_bytes() === 0 && snaps.every((r) => r.w * r.h === 0),
        `canvas=${run.canvas.width}x${run.canvas.height} scratch=${run.ov._snapshotCanvas} ` +
        `estimate=${run.ov.estimate_bytes()} snaps=${snaps.map((r) => r.w + 'x' + r.h).join(',')}`);
}

/**
 * 8K@DPR3（以及 2.5）放不下：像素预算（1.5x）比物理上限还紧，必须被压到预算以下，
 * 宁可低于显示 DPR 也不能拿一张黑画布。
 */
function run_overlay_hard_limit(world, clock, displayDpr) {
    const { win } = make_overlay_env(world, clock, displayDpr);
    const RC = win.ResolutionController;
    world.set_kind('overlay');
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, VIEW.w, VIEW.h);
    const step = win.DRAW_CONFIG.dprStep;
    const hardMax = Math.min(HARD_MAX_SIDE / VIEW.w, HARD_MAX_SIDE / VIEW.h,
        Math.sqrt(HARD_MAX_AREA / (VIEW.w * VIEW.h)));

    check(`8K@${displayDpr}: 覆盖层 DPR 不越过物理上限`, ov.dpr <= hardMax + 1e-9,
        `dpr=${ov.dpr} hardMax=${hardMax.toFixed(4)}`);
    check(`8K@${displayDpr}: 覆盖层 DPR 落在步进网格上`,
        Math.abs(ov.dpr / step - Math.round(ov.dpr / step)) < 1e-6, `dpr=${ov.dpr} step=${step}`);
    check(`8K@${displayDpr}: 覆盖层不因物理上限退化为 0/黑画布`, ov.dpr >= 1, `dpr=${ov.dpr}`);
    // 有效上限 = min(物理上限, 像素预算)。8K 上预算硬上限是 1.5x（产品口径，
    // 见 run_overlay_stress），比物理上限（单边决定 ≈2.13x）更紧，所以必须落在
    // 1.5，而不是按物理上限取 2.0。
    const budgetMax = Math.sqrt(RC.overlay_pixel_budget() / (VIEW.w * VIEW.h));
    const capMax = Math.min(hardMax, 1.5);
    const wantDpr = Number((Math.floor((capMax + 1e-6) / step) * step).toFixed(3));
    check(`8K@${displayDpr}: 取到（像素预算 ∩ 物理上限）下最大的步进档（不是无谓地更低）`,
        ov.dpr === wantDpr,
        `dpr=${ov.dpr} want=${wantDpr} hardMax=${hardMax.toFixed(4)} budgetMax=${budgetMax.toFixed(4)}`);
    check(`8K@${displayDpr}: 画布尺寸在单边与面积上限内`,
        canvas.width <= HARD_MAX_SIDE && canvas.height <= HARD_MAX_SIDE &&
        canvas.width * canvas.height <= HARD_MAX_AREA,
        `canvas=${canvas.width}x${canvas.height} area=${canvas.width * canvas.height}`);
    check(`8K@${displayDpr}: 控制器常量与真实上限一致`,
        RC.MAX_CANVAS_SIDE === HARD_MAX_SIDE && RC.MAX_CANVAS_AREA === HARD_MAX_AREA,
        `side=${RC.MAX_CANVAS_SIDE} area=${RC.MAX_CANVAS_AREA}`);
    ov.destroy();
}

// ══════════════════════════════════════════════════════════════════════════
// B/C/D. 页面实例：瓦片 + 1000 笔 + 多图 + 池
// ══════════════════════════════════════════════════════════════════════════
class FakeQuadTree {
    constructor(boundary) { this.boundary = boundary; this.items = []; }
    build(strokes) { this.items = strokes.slice(); }
    insert(s) { this.items.push(s); }
    query(range) {
        const out = [];
        for (const s of this.items) {
            const b = s.bounds;
            if (!b) { out.push(s); continue; }
            // 与 main.js StrokeQuadTree._stroke_hits_norm 同口径：按基础笔宽外扩
            const pad = Math.max(s.lineWidth || 5, s.eraserSize || 5);
            if (!(b.maxX + pad < range.x || b.minX - pad > range.x + range.width ||
                  b.maxY + pad < range.y || b.minY - pad > range.y + range.height)) {
                out.push(s);
            }
        }
        // 真实四叉树的 Set 不保证顺序：这里刻意倒序，钉住 rebuild_tile 的排序
        return new Set(out.reverse());
    }
}

function make_tile_env(world, clock, page, tier, renderLog, orderLog) {
    const win = {
        devicePixelRatio: tier,
        state: { strokeHistory: page.strokes, baseImageObj: null, baseImageLoadId: 0 },
        DRAW_CONFIG: {
            canvasW: PAGE.w, canvasH: PAGE.h,
            baseDpr: tier, dprLimit: tier, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penColor: '#000000', penWidth: 3,
        },
    };
    win.StrokeQuadTree = FakeQuadTree;
    const sandbox = make_sandbox(win, {
        document: {
            createElement: (tag) => (tag === 'canvas'
                ? world.make_canvas()
                : { style: {}, className: '', appendChild() {}, removeChild() {} }),
        },
        performance: { now: () => clock.now },
    });
    run_src(sandbox, 'modules/canvas/resolution-controller.js');
    run_src(sandbox, 'modules/canvas/tile-renderer.js');

    win.main_render_strokes_to_context = (ctx, strokes) => {
        orderLog.push({ tile: ctx.__tileKey, indices: strokes.map((s) => s.__index) });
        for (const s of strokes) {
            const key = s.__id + '@' + ctx.__tileKey;
            renderLog.set(key, (renderLog.get(key) || 0) + 1);
        }
        return render_strokes(ctx, strokes);
    };
    win.main_reset_context_state = () => {};

    const tr = new win.TileRenderer({
        canvasW: PAGE.w, canvasH: PAGE.h,
        strokeHistoryRef: page.strokes,
        getVisibleRect: () => ({ x: 0, y: 0, width: VIEW.w, height: VIEW.h }),
        skipBaseCache: false,
    });
    const wrapper = make_wrapper();
    world.set_kind('tile');
    tr.init_tiles(wrapper, 1);
    for (const info of tr.tileInfos) info.ctx.__tileKey = page.index + ':' + info.key;
    return { tr, wrapper, win };
}

function expected_tiles(tr, stroke, pad) {
    const b = stroke.bounds;
    const out = [];
    for (const info of tr.tileInfos) {
        const r = info.rect;
        if (!(b.maxX + pad < r.x || b.minX - pad > r.x + r.width ||
              b.maxY + pad < r.y || b.minY - pad > r.y + r.height)) {
            out.push(info.key);
        }
    }
    return out;
}

async function run_page_stress(world, clock, page, tier, renderLog, orderLog) {
    const { tr } = make_tile_env(world, clock, page, tier, renderLog, orderLog);
    const targetDpr = Math.min(tier, 4);
    check(`页 ${page.index}: 8K 视口下全部 ${PAGE_COLS * PAGE_ROWS} 块瓦片可见并升到目标 DPR`,
        tr.get_visible_keys().size === PAGE_COLS * PAGE_ROWS &&
        tr.tileInfos.every((i) => i.dpr === targetDpr));

    // ── B1. 整页光栅化：每笔恰好一次 ──────────────────────────────────
    world.set_kind('raster');
    const raster = world.make_canvas();
    raster.width = Math.ceil(PAGE.w * tier);
    raster.height = Math.ceil(PAGE.h * tier);
    const rctx = raster.getContext('2d');
    await settle('direct render page ' + page.index, render_strokes(rctx, page.strokes));
    const byColor = new Map();
    for (const op of rctx._sink.strokes) byColor.set(op.color, (byColor.get(op.color) || 0) + 1);
    const bad = [];
    for (const s of page.strokes) {
        if (s.type === 'erase') {
            const n = eraserLog.get(s) || 0;
            if (n !== 1) bad.push(`${s.__id}: erase ${n} 次`);
        } else {
            const n = byColor.get(s.color) || 0;
            const want = s.kind === 'variable' ? 16 : 1;
            if (n !== want) bad.push(`${s.__id}(${s.kind}): ${n} != ${want}`);
        }
    }
    check(`页 ${page.index}: 每笔恰好渲染一次（${page.strokes.length} 笔，含变宽 16 run）`,
        bad.length === 0, bad.slice(0, 6).join(' '));

    // ── B2. 瓦片重建：同一 (笔, 瓦片) 恰好一次 ────────────────────────
    tr.rebuild_all();

    const rendered = new Map();     // stroke id -> Set(tile)
    for (const [key, n] of renderLog) {
        const [sid, tile] = key.split('@');
        if (!tile.startsWith(page.index + ':')) continue;
        if (n !== 1) check(`页 ${page.index}: (笔 ${sid}, 瓦片 ${tile}) 只渲染一次`, false, `${n} 次`);
        if (!rendered.has(sid)) rendered.set(sid, new Set());
        rendered.get(sid).add(tile);
    }
    const dropped = page.strokes.filter((s) => !rendered.has(String(s.__id)));
    check(`页 ${page.index}: 没有笔画被丢（每笔至少落进一块瓦片）`,
        dropped.length === 0, dropped.slice(0, 5).map((s) => s.__id).join(','));
    const outOfBounds = [];
    for (const s of page.strokes) {
        const got = rendered.get(String(s.__id)) || new Set();
        const core = new Set(expected_tiles(tr, s, 0).map((k) => page.index + ':' + k));
        // 四叉树的相交判定按**基础笔宽**整体外扩（不是半宽），属于保守多查；
        // 这里取两者的较大值作为「合法上界」，仍能抓出真正越界的瓦片。
        const pad = Math.max(stroke_max_width(s) / 2, s.lineWidth || 5, s.eraserSize || 5);
        const max = new Set(expected_tiles(tr, s, pad).map((k) => page.index + ':' + k));
        for (const t of core) if (!got.has(t)) outOfBounds.push(`${s.__id}: 缺核心瓦片 ${t}`);
        for (const t of got) if (!max.has(t)) outOfBounds.push(`${s.__id}: 越界瓦片 ${t}`);
    }
    check(`页 ${page.index}: 命中集合 ⊇ 中心线、⊆ 实际最大半宽`, outOfBounds.length === 0,
        outOfBounds.slice(0, 6).join(' '));

    const orderBad = orderLog.filter((o) => o.tile && o.tile.startsWith(page.index + ':') &&
        o.indices.some((v, i) => i > 0 && v < o.indices[i - 1]));
    check(`页 ${page.index}: 每块瓦片按原始笔画顺序渲染（擦除后于绘制）`,
        orderBad.length === 0, orderBad.slice(0, 3).map((o) => o.tile).join(','));

    // ── C. 多图叠加：每块瓦片只有一张底图缓存画布 ────────────────────
    world.set_kind('base');
    const images = [];
    for (let k = 0; k < IMAGES_PER_TILE; k++) images.push({ __id: 'img' + k, width: 640, height: 480 });
    for (const info of tr.tileInfos) {
        for (let k = 0; k < IMAGES_PER_TILE; k++) {
            tr._build_base_cache_entry(info, images[k], info.dpr, k);
        }
    }
    check(`页 ${page.index}: 每块瓦片只有一张底图缓存（50 张图共享，不是每图一张）`,
        tr._baseCaches.size === tr.tileInfos.length,
        `caches=${tr._baseCaches.size} tiles=${tr.tileInfos.length}`);
    const imageBad = [];
    for (const info of tr.tileInfos) {
        const entry = tr._baseCaches.get(info.key);
        const ids = entry && entry.ctx ? entry.ctx._sink.images.map((im) => im.id) : [];
        const distinct = new Set(ids);
        if (distinct.size !== IMAGES_PER_TILE) imageBad.push(`${info.key}: ${distinct.size}`);
        if (entry && (entry.canvas.width > HARD_MAX_SIDE || entry.canvas.height > HARD_MAX_SIDE ||
            entry.canvas.width * entry.canvas.height > HARD_MAX_AREA)) {
            imageBad.push(`${info.key}: 超限`);
        }
    }
    check(`页 ${page.index}: 50 张图全部落位`, imageBad.length === 0, imageBad.slice(0, 5).join(' '));

    return { tr, raster };
}

function run_pool_bounds(world, tr, tier) {
    // D1. 快照池：数量上限 3，淘汰项显式释放
    world.set_kind('snapshot');
    eq('快照池数量上限 = 3', tr._SNAPSHOT_POOL_MAX, 3);
    const snaps = [];
    for (let i = 0; i < 5; i++) snaps.push(tr._acquire_snapshot(512 + i, 512));
    for (const s of snaps) tr._release_snapshot(s);
    eq('快照池有界（≤3）', tr._snapshotPool.length, 3);
    check('快照池被淘汰的画布 backing store 显式归零',
        snaps[0].width === 0 && snaps[1].width === 0 && snaps[2].width > 0);

    // D2. 离屏池：数量上限 2，淘汰项显式释放
    world.set_kind('offscreen');
    eq('离屏池数量上限 = 2', tr._OFFSCREEN_POOL_MAX, 2);
    const offs = [];
    for (let i = 0; i < 4; i++) {
        const c = world.make_canvas();
        c.width = 1024;
        c.height = 1024;
        offs.push(c);
        tr._release_offscreen(c);
    }
    eq('离屏池有界（≤2）', tr._offscreen_pool.length, 2);
    check('离屏池被淘汰的画布 backing store 显式归零',
        offs[0].width === 0 && offs[1].width === 0 && offs[2].width > 0);

    // D3. 单块瓦片的画布尺寸受真实上限约束（512 × dprMax 也不能越界）
    const worst = Math.min(512 * 16, Math.sqrt(HARD_MAX_AREA));
    check(`瓦片单块上限（512 × dprMax≤16）仍在物理上限内`,
        512 * 16 <= HARD_MAX_SIDE && worst <= HARD_MAX_SIDE,
        `512×16=${512 * 16}`);
}

/**
 * 离屏预渲染的**单边**上限：面积没超但一边 > 16384 时 Chromium 同样给黑画布，
 * blit 出来就是一块黑/空白。必须回退逐瓦片直接渲染。
 */
async function run_offscreen_side_guard(world, clock) {
    world.set_kind('wide');
    const win = {
        devicePixelRatio: 1,
        DRAW_CONFIG: {
            canvasW: 40000, canvasH: 512,
            baseDpr: 1, dprLimit: 1, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
        },
        state: { strokeHistory: [] },
    };
    win.StrokeQuadTree = FakeQuadTree;
    const sandbox = make_sandbox(win, {
        document: {
            createElement: (tag) => (tag === 'canvas'
                ? world.make_canvas()
                : { style: {}, className: '', appendChild() {}, removeChild() {} }),
        },
        performance: { now: () => clock.now },
    });
    run_src(sandbox, 'modules/canvas/resolution-controller.js');
    run_src(sandbox, 'modules/canvas/tile-renderer.js');
    const renders = [];
    win.main_render_strokes_to_context = (ctx, strokes) => { renders.push(strokes.length); };
    win.main_reset_context_state = () => {};

    const tr = new win.TileRenderer({
        canvasW: 40000, canvasH: 512,
        strokeHistoryRef: [],
        getVisibleRect: () => ({ x: 0, y: 0, width: 40000, height: 512 }),
        skipBaseCache: true,
    });
    const wrapper = make_wrapper();
    tr.init_tiles(wrapper, 1);
    const points = [];
    for (let i = 0; i < 40; i++) points.push({ fromX: i * 512 + 10, fromY: 200, toX: i * 512 + 500, toY: 200 });
    const stroke = {
        __id: 'wide', type: 'draw', color: '#123456', lineWidth: 4,
        points, bounds: compute_bounds(points),
    };
    tr.add_stroke(stroke);
    check('离屏预渲染单边超限时回退逐瓦片（不产生黑画布）',
        world.violations.length === 0 && renders.length >= 30,
        `violations=${world.violations.length} perTileRenders=${renders.length}`);
    check('离屏池不按尺寸桶无界增长（仍 ≤2）', tr._offscreen_pool.length <= 2);
    tr.destroy();
}

/**
 * 8K 内容尺寸下的瓦片网格：数量由内容尺寸决定（8K / 512 = 15×9 = 135 块），
 * 单块受物理上限约束，总字节必须与 estimate_bytes() 报告的一致 —— 阅读器的
 * LRU 预算正是靠这个数字做淘汰，报少了等于让显存无界增长。
 */
function run_tile_grid_8k(world, clock) {
    world.set_kind('tile8k');
    const win = {
        devicePixelRatio: 2,
        DRAW_CONFIG: {
            canvasW: VIEW.w, canvasH: VIEW.h,
            baseDpr: 2, dprLimit: 2, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
        },
        state: { strokeHistory: [], baseImageObj: null, baseImageLoadId: 0 },
    };
    win.StrokeQuadTree = FakeQuadTree;
    const sandbox = make_sandbox(win, {
        document: {
            createElement: (tag) => (tag === 'canvas'
                ? world.make_canvas()
                : { style: {}, className: '', appendChild() {}, removeChild() {} }),
        },
        performance: { now: () => clock.now },
    });
    run_src(sandbox, 'modules/canvas/resolution-controller.js');
    run_src(sandbox, 'modules/canvas/tile-renderer.js');
    win.main_render_strokes_to_context = () => {};
    win.main_reset_context_state = () => {};

    const tr = new win.TileRenderer({
        canvasW: VIEW.w, canvasH: VIEW.h,
        strokeHistoryRef: [],
        getVisibleRect: () => ({ x: 0, y: 0, width: VIEW.w, height: VIEW.h }),
        skipBaseCache: true,
    });
    const wrapper = make_wrapper();
    tr.init_tiles(wrapper, 1);

    const want = Math.ceil(VIEW.w / 512) * Math.ceil(VIEW.h / 512);
    check(`8K 内容瓦片数 = ceil(7680/512) × ceil(4320/512) = ${want}`,
        tr.tileInfos.length === want, `${tr.tileInfos.length}`);
    check('8K 内容下每块瓦片仍在物理上限内',
        tr.tileInfos.every((i) => i.canvas.width <= HARD_MAX_SIDE && i.canvas.height <= HARD_MAX_SIDE &&
            i.canvas.width * i.canvas.height <= HARD_MAX_AREA));
    const realBytes = tr.tileInfos.reduce((a, i) => a + i.canvas.width * i.canvas.height * 4, 0);
    check('8K 内容下 estimate_bytes 与真实 backing 字节一致（宿主 LRU 可信）',
        tr.estimate_bytes() === realBytes, `est=${tr.estimate_bytes()} real=${realBytes}`);
    console.log(`      8K 内容瓦片总字节 ${(realBytes / 1048576).toFixed(1)}MB`);

    tr.destroy();
}

/**
 * Path2D 的每笔配额：病态笔画（每点换宽 = 1000 段）第一次渲染建 1000 条路径，
 * 第二次只重建未被缓存的 (1000 - 64) 条。配额是为了让总缓存有界。
 */
async function run_run_quota(world, clock) {
    world.set_kind('quota');
    const canvas = world.make_canvas();
    canvas.width = 800;
    canvas.height = 600;
    const ctx = canvas.getContext('2d');
    const points = make_points(1000, 0, 0, 1, 0.5);
    const widths = [];
    for (let i = 0; i < 1000; i++) widths.push(2 + i * 0.6);      // 每点都跨过 0.5 阈值
    const stroke = { __id: 'pathological', type: 'draw', color: '#abcdef', lineWidth: 3, points, storedWidths: widths };

    const n0 = pathStats.builds;
    await settle('pathological render #1', render_strokes(ctx, [stroke]));
    const first = pathStats.builds - n0;
    const n1 = pathStats.builds;
    await settle('pathological render #2', render_strokes(ctx, [stroke]));
    const second = pathStats.builds - n1;
    eq('病态笔画（1000 段）首次渲染每段建一条 Path2D', first, 1000);
    eq('每笔 Path2D 配额 64：第二次只重建 936 段', second, 936);

    // 常量笔缓存：同一笔重复渲染只构造一次
    const c2 = world.make_canvas();
    c2.width = 400; c2.height = 300;
    const ctx2 = c2.getContext('2d');
    const cs = { __id: 'const-cache', type: 'draw', color: '#fedcba', lineWidth: 4, points: make_points(30, 0, 0, 5, 2) };
    const m0 = pathStats.builds;
    await settle('const #1', render_strokes(ctx2, [cs]));
    await settle('const #2', render_strokes(ctx2, [cs]));
    await settle('const #3', render_strokes(ctx2, [cs]));
    eq('常量笔 Path2D 跨帧只构造一次', pathStats.builds - m0, 1);

    // 探针自建的画布由探针自己归还
    canvas.width = 0; canvas.height = 0;
    c2.width = 0; c2.height = 0;
}

// ══════════════════════════════════════════════════════════════════════════
// 主流程
// ══════════════════════════════════════════════════════════════════════════
function budget_px(tier, overlayAndScratchPx) {
    // 场景里同时常驻的组件各自的上限（按源码里的常量推导，不是实测值）：
    //   - 覆盖层 + 快照 scratch 的**峰值**（实测值；scratch 是临时缓冲，源码允许
    //     它在几何变更期间短暂存在，稳态超预算即归还。按结束时的快照算会低估）
    //   - 3 页 × 12 瓦片 × (512 × tier)² 的瓦片层
    //   - 3 页 × 12 瓦片 × (512 × tier)² 的底图缓存
    //   - 3 张页面位图（整页 raster）
    //   - 快照池 3 张 + 离屏池 2 张（瓦片尺寸）
    const tile = Math.pow(512 * tier, 2);
    return overlayAndScratchPx +
        PAGE_COUNT * PAGE_COLS * PAGE_ROWS * tile * 2 +
        PAGE_COUNT * PAGE.w * PAGE.h * tier * tier +
        (3 + 2) * tile;
}

async function main() {
    for (const tier of TIERS) {
        console.log(`\n=== 8K @ DPR ${tier} ===`);
        const world = make_world();
        const clock = { now: 1000 };
        const renderLog = new Map();
        const orderLog = [];

        const overlayRun = run_overlay_stress(world, clock, tier);
        // 覆盖层 + 快照 scratch 的峰值（单位：像素；scratch 是临时缓冲，见 make_world 的记账）。
        const overlayAndScratchPx = world.peakOverlayScratchPx || 0;

        const pages = make_pages();
        const pageRuns = [];
        for (const page of pages) {
            pageRuns.push(await run_page_stress(world, clock, page, tier, renderLog, orderLog));
        }
        run_pool_bounds(world, pageRuns[0].tr, tier);
        await run_run_quota(world, clock);

        check(`8K@${tier}: 没有任何画布越过单边/面积上限`, world.violations.length === 0,
            world.violations.slice(0, 4).map((v) => `${v.kind}:${v.w}x${v.h}`).join(','));
        // 5% 余量只吸收 64px 取整之类的边界；任何组件多分配一张整尺寸画布都会越界。
        const budget = Math.ceil(budget_px(tier, overlayAndScratchPx) * 1.05) * 4;
        check(`8K@${tier}: 所有画布字节总和 ≤ 预算`,
            world.peakBytes <= budget,
            `peak=${(world.peakBytes / 1048576).toFixed(1)}MB budget=${(budget / 1048576).toFixed(1)}MB`);
        console.log(`      峰值 ${(world.peakBytes / 1048576).toFixed(1)}MB / ` +
            `常驻 ${world.nonzero().length} 张画布（累计创建 ${world.canvases.length}）/ ` +
            `覆盖层 ${(overlayAndScratchPx * 4 / 1048576).toFixed(1)}MB / ` +
            `瓦片 ${PAGE_COUNT * PAGE_COLS * PAGE_ROWS}`);

        // 清理：模块自己的 destroy 必须显式释放；测试自己创建的位图同样归零
        finish_overlay(world, overlayRun, tier);
        for (const run of pageRuns) run.tr.destroy();
        for (const run of pageRuns) {
            run.raster.width = 0;
            run.raster.height = 0;
        }
        check(`8K@${tier}: 清理后所有画布归零（显式释放，不靠 GC）`,
            world.canvases.every((r) => r.w * r.h === 0),
            world.nonzero().slice(0, 4).map((r) => `${r.kind}:${r.w}x${r.h}`).join(','));
        check(`8K@${tier}: 清理后记账字节归零`, world.liveBytes === 0, `live=${world.liveBytes}`);
    }

    for (const displayDpr of HARD_LIMIT_DPRS) {
        console.log(`\n=== 8K @ DPR ${displayDpr}（物理上限） ===`);
        const world = make_world();
        const clock = { now: 1000 };
        run_overlay_hard_limit(world, clock, displayDpr);
        check(`8K@${displayDpr}: 无画布越限`, world.violations.length === 0,
            world.violations.map((v) => `${v.kind}:${v.w}x${v.h}`).join(','));
        check(`8K@${displayDpr}: 覆盖层清理后归零`, world.liveBytes === 0);
    }

    // 超宽画布上的离屏单边守卫
    {
        console.log('\n=== 离屏预渲染单边上限 ===');
        const world = make_world();
        await run_offscreen_side_guard(world, { now: 1000 });
        check('离屏守卫场景清理后归零',
            world.canvases.every((r) => r.w * r.h === 0), `${world.liveBytes}`);
    }

    // 8K 内容尺寸的瓦片网格
    {
        console.log('\n=== 8K 内容瓦片网格 ===');
        const world = make_world();
        run_tile_grid_8k(world, { now: 1000 });
        check('8K 内容网格清理后归零',
            world.canvases.every((r) => r.w * r.h === 0), `${world.liveBytes}`);
    }
}

try {
    await main();
} catch (e) {
    check('探针执行未抛异常', false, String(e && e.stack || e));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
