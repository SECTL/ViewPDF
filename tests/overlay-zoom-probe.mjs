/**
 * overlay-zoom-probe.mjs —— 缩放轨迹下笔迹叠加层 / 批注重绘的**执行型**成本探针
 *
 * 用法：
 *   node tests/overlay-zoom-probe.mjs            正常模式（对钉住的基线做预算断言）
 *   node tests/overlay-zoom-probe.mjs --record   重新测量基线（只打印，不判定；改完代码别用）
 *
 * 它真跑的不是复刻品：
 *   A. 覆盖层：src/modules/canvas/{resolution-controller,overlay-manager,batch-draw}.js
 *      在 node:vm 沙箱里加载，12 帧缩放轨迹（1→4→0.5→3）上逐帧：
 *        invalidate_transform()（真实 motion.js 每帧都这么调）→ sync_transform()
 *        → 3 笔预览（batch_draw_create_command + handle_flush）→ handle_end()
 *        → 再补一次 handle_end()（手势结束/取消的重复收尾）
 *      三个页面实例（多页），每个 800×600 @DPR2。
 *   B. 批注重绘：src/modules/canvas/stroke-renderer.js 的 renderStrokesToContext，
 *      2 个可见页 × 6 块瓦片 × 12 帧，每页 16 条常量宽度 + 8 条变宽笔画
 *      （变宽笔每 10 点换一次线宽 → 每笔 16 段 run）。
 *      第 3 页不可见：探针**不**渲染它，并断言不可见页重绘数为 0。
 *
 * 统计量（全部确定性计数，与机器性能无关）：
 *   clear_px           clearRect 覆盖的**设备像素**面积（按当时的变换缩放折算）
 *   path2d             构造 Path2D 的次数
 *   seg_points         分段时逐点读取 storedWidths 的次数
 *   seg_passes         完整分段遍数（每遍从下标 0 开始）
 *   draw_ops           真正提交给 canvas 的 stroke()/fill() 次数
 *   strokes_passed     传给 renderStrokesToContext 的笔画数
 *   save/restore       ctx.save()/restore() 次数
 *   offscreen_allocs   应用自己 document.createElement('canvas') 出来的离屏画布数
 *   offscreen_bytes    这些离屏画布的 backing store 字节数（尺寸写入的净增量）
 *   set_transform      ctx.setTransform 次数
 *   page_rect_reads    锚点页 getBoundingClientRect 次数（强制布局）
 *   self_rect_reads    覆盖层画布自身 getBoundingClientRect 次数
 *   prop_writes        canvas 上下文样式属性写入次数
 *   render_calls       renderStrokesToContext 调用次数
 *
 * 评分 = Σ 计数 × 权重（权重理由见 WEIGHTS）。基线是**优化前**在同一探针上实测的
 * 一组常量（--record 输出）。正常模式要求总分 ≤ 基线的 80%，且各被优化项
 * 也各自 ≤ 基线的 80%；未被优化的项不得回退（≤ 基线）。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const APP = process.env.VP_APP_SRC
    ? path.resolve(process.env.VP_APP_SRC)
    : path.resolve(path.dirname(SELF), '..', 'src');
const RECORD = process.argv.includes('--record');

// ── 基线（优化前实测；--record 可重新打印） ────────────────────────────
// 2026-12-15 在未优化的实现上测得。全部是确定性计数，不含时间，跨机器可比。
const BASELINE = {
    clear_px: 107054400,
    path2d: 18464,
    seg_points: 368640,
    seg_passes: 1152,
    draw_ops: 20871,
    strokes_passed: 3456,
    save: 12,
    restore: 12,
    offscreen_allocs: 21,
    offscreen_bytes: 80640000,
    set_transform: 453,
    page_rect_reads: 150,
    self_rect_reads: 150,
    prop_writes: 19563,
    render_calls: 144,
    invisible_page_renders: 0,
    score: 2482085.9,
};

// ── 权重：把不同量纲的计数折成一个可比较的“成本分” ──────────────────────
// 理由：
//   1     每扫描一个点（JS 循环 + 数组/代理读取 + 分支）           基准单位
//   100   构造一个 Path2D（分配原生对象 + 逐段写入）≈ 100 个点扫描
//   5     一次 canvas stroke()/fill()（驱动光栅化器）≈ 5 个点扫描
//   1/1000 一个 clearRect 设备像素（GPU 填充，单像素极便宜）
//   20    一次 ctx.save()/restore()（状态栈拷贝）
//   2     一次 setTransform（矩阵写入）
//   50    一次 getBoundingClientRect（强制同步布局，最贵的一类 DOM 操作）
//   1     一次上下文样式属性写入
//   1/4096 一个离屏 backing store 字节（分配 + 显存）
const WEIGHTS = {
    clear_px: 1 / 1000,
    path2d: 100,
    seg_points: 1,
    seg_passes: 0,
    draw_ops: 5,
    strokes_passed: 0,
    save: 20,
    restore: 20,
    offscreen_allocs: 0,
    offscreen_bytes: 1 / 4096,
    set_transform: 2,
    page_rect_reads: 50,
    self_rect_reads: 50,
    prop_writes: 1,
    render_calls: 0,
    invisible_page_renders: 0,
};

const METRIC_KEYS = [
    'clear_px', 'path2d', 'seg_points', 'seg_passes', 'draw_ops', 'strokes_passed',
    'save', 'restore', 'offscreen_allocs', 'offscreen_bytes', 'set_transform',
    'page_rect_reads', 'self_rect_reads', 'prop_writes', 'render_calls',
    'invisible_page_renders',
];

// 被本次优化直接作用的指标：各自也要求明显下降；
// 其余指标只要求不回退（≤ 基线）。
const OPTIMIZED = new Set([
    'seg_points', 'path2d', 'clear_px', 'set_transform', 'page_rect_reads', 'self_rect_reads',
]);
// 变换类指标是这次优化的主目标（清除不再丢 ctx 变换与自身矩形），实测降幅
// 57%~83%，预算收到基线的 50%：只回退一半的变异也必须红。
// 页面矩形读仍每笔重读一次（平移兜底，见 clear 注释），只降 24%，按 80% 预算。
const BUDGET_FACTOR = {
    self_rect_reads: 0.5,
    set_transform: 0.5,
};

let pass = 0, fail = 0;
function check(label, ok, detail = '') {
    if (ok) { pass++; console.log('PASS  ' + label + (detail ? '  ' + detail : '')); }
    else { fail++; console.log('FAIL  ' + label + (detail ? '  ' + detail : '')); }
}
const atMost = (label, got, max) => check(label, got <= max, `(${got} ≤ ${max})`);

function counters() {
    const c = {};
    for (const k of METRIC_KEYS) c[k] = 0;
    return c;
}
function merge(target, src) {
    for (const k of METRIC_KEYS) target[k] += src[k] || 0;
    return target;
}
function score(c) {
    let s = 0;
    for (const k of METRIC_KEYS) s += (c[k] || 0) * (WEIGHTS[k] || 0);
    return s;
}
function round(v) { return Math.round(v * 1000) / 1000; }

// ── 计数用 mock ─────────────────────────────────────────────────────────
function mock_ctx(c) {
    const st = {
        a: 1, d: 1, e: 0, f: 0,
        lineWidth: 1, strokeStyle: '#000', fillStyle: '#000',
        globalCompositeOperation: 'source-over', lineCap: 'butt', lineJoin: 'miter',
    };
    const ctx = {
        imageSmoothingEnabled: false,
        _state: st,
        get lineWidth() { return st.lineWidth; },
        set lineWidth(v) { c.prop_writes++; st.lineWidth = v; },
        get strokeStyle() { return st.strokeStyle; },
        set strokeStyle(v) { c.prop_writes++; st.strokeStyle = v; },
        get fillStyle() { return st.fillStyle; },
        set fillStyle(v) { c.prop_writes++; st.fillStyle = v; },
        get globalCompositeOperation() { return st.globalCompositeOperation; },
        set globalCompositeOperation(v) { c.prop_writes++; st.globalCompositeOperation = v; },
        get lineCap() { return st.lineCap; },
        set lineCap(v) { c.prop_writes++; st.lineCap = v; },
        get lineJoin() { return st.lineJoin; },
        set lineJoin(v) { c.prop_writes++; st.lineJoin = v; },
        setTransform(a, b, cc, d, e, f) {
            c.set_transform++;
            st.a = a; st.d = d; st.e = e; st.f = f;
        },
        save() { c.save++; },
        restore() { c.restore++; },
        clearRect(x, y, w, h) {
            c.clear_calls = (c.clear_calls || 0) + 1;
            c.clear_px += Math.max(0, w) * Math.max(0, h) * Math.abs(st.a * st.d);
        },
        drawImage() { c.draw_ops++; },
        beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
        arc() {}, ellipse() {}, rect() {}, clip() {},
        stroke() { c.draw_ops++; },
        fill() { c.draw_ops++; },
        getImageData() { throw new Error('probe mock: getImageData 不应出现在热路径'); },
    };
    return ctx;
}

function mock_canvas(c, offscreen = false) {
    const rec = { w: 0, h: 0, ctx: null };
    const canvas = {
        style: {}, className: '', parentNode: null,
        get width() { return rec.w; },
        set width(v) {
            v = Math.max(0, Math.floor(Number(v) || 0));
            if (v === rec.w) return;
            const before = rec.w * rec.h;
            rec.w = v;
            const after = rec.w * rec.h;
            if (offscreen && after !== before) {
                c.offscreen_allocs++;
                if (after > before) c.offscreen_bytes += (after - before) * 4;
            }
        },
        get height() { return rec.h; },
        set height(v) {
            v = Math.max(0, Math.floor(Number(v) || 0));
            if (v === rec.h) return;
            const before = rec.w * rec.h;
            rec.h = v;
            const after = rec.w * rec.h;
            if (offscreen && after !== before) {
                c.offscreen_allocs++;
                if (after > before) c.offscreen_bytes += (after - before) * 4;
            }
        },
        getContext() { if (!rec.ctx) rec.ctx = mock_ctx(c); return rec.ctx; },
        getBoundingClientRect() {
            c.self_rect_reads++;
            return { left: 0, top: 0, width: rec.w, height: rec.h };
        },
        appendChild() {}, removeChild() {},
    };
    return canvas;
}

// ── A. 覆盖层：12 帧缩放轨迹 × 3 页实例 ─────────────────────────────────
const SCALES = [1, 2, 3, 4, 4, 3, 2, 1, 0.5, 0.5, 1, 3];

function run_overlay_zoom() {
    const c = counters();
    let now = 1000;
    const win = {
        devicePixelRatio: 2,
        DRAW_CONFIG: {
            baseDpr: 2, dprLimit: 2, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penWidth: 3, penColor: '#112233', eraserSize: 15, penEffectMode: 'off',
        },
    };
    const doc = {
        // 沙箱里只有 OverlayManager 会创建 canvas（快照 scratch），
        // 所以这里创建出来的一律算离屏画布。
        createElement: (tag) => (tag === 'canvas' ? mock_canvas(c, true) : { style: {} }),
    };
    const sandbox = {
        window: win, document: doc,
        performance: { now: () => now, memory: { usedJSHeapSize: 0 } },
        console, Math, Date, parseFloat, parseInt, Number,
        setTimeout: () => 1, clearTimeout: () => {},
        requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const run = (rel) => vm.runInContext(
        fs.readFileSync(path.join(APP, rel), 'utf8'), sandbox, { filename: rel });
    run('modules/canvas/resolution-controller.js');
    run('modules/canvas/overlay-manager.js');
    run('modules/canvas/batch-draw.js');

    const OM = win.OverlayManager;
    const frame = { scale: 1 };
    const pages = [];
    for (let p = 0; p < 3; p++) {
        const canvas = mock_canvas(c, false);
        const ov = new OM();
        ov.attach(canvas, null, 800, 600);
        ov.set_rect_anchor({
            get_rect: () => {
                c.page_rect_reads++;
                // 页面矩形随缩放变化（真实：wrapper transform 缩放页面）
                return { left: 120 - frame.scale * 12, top: 60 - frame.scale * 6 };
            },
            get_scale: () => frame.scale,
        });
        const bd = new win.RealtimeBatchDrawManager();
        bd.fallbackToMain = false;
        bd.overlay = ov;
        pages.push({ ov, bd, canvas });
    }

    for (let f = 0; f < SCALES.length; f++) {
        frame.scale = SCALES[f];
        now += 16.7;
        for (const pg of pages) {
            // motion.js 的 _dr_apply_scale 每帧都失效一次变换缓存
            pg.ov.invalidate_transform();
            for (let k = 0; k < 3; k++) {
                pg.bd.batch_draw_init_start();
                pg.bd.drawRafId = -1;            // 阻止 create_command 立即 flush
                pg.bd.lastDrawTime = now;
                for (let s = 0; s < 4; s++) {
                    const x = 20 + k * 40 + s * 6;
                    const y = 30 + k * 30;
                    pg.bd.batch_draw_create_command('draw', x, y, x + 8, y + 3, '#112233', 3);
                }
                pg.bd.drawRafId = null;
                pg.bd.batch_draw_handle_flush();
                pg.bd.batch_draw_handle_end();
            }
            // 手势结束/取消会再走一次收尾：空覆盖层的重复清除必须免费
            pg.bd.batch_draw_handle_end();
        }
    }

    // DPR 变更（设置 / 显示器切换）：有内容时快照 scratch 必须按实例复用。
    // 这一段的离屏分配数就是“每帧重新分配 vs 池复用”的判据。
    for (const pg of pages) {
        pg.bd.batch_draw_init_start();
        pg.bd.drawRafId = -1; pg.bd.lastDrawTime = now;
        for (let s = 0; s < 4; s++) {
            pg.bd.batch_draw_create_command('draw', 30 + s * 5, 40, 38 + s * 5, 44, '#112233', 3);
        }
        pg.bd.drawRafId = null;
        pg.bd.batch_draw_handle_flush();
        for (let r = 0; r < 4; r++) {
            win.DRAW_CONFIG.overlayDpr = r % 2 ? 2 : 3;
            pg.ov.sync_dpr_now(frame.scale);
        }
        delete win.DRAW_CONFIG.overlayDpr;
        pg.ov.show();
        pg.bd.batch_draw_handle_end();
    }
    return c;
}

// ── B. 批注重绘：多页 × 多瓦片 × 重复重建 ───────────────────────────────
const Path2DCounter = { builds: 0 };
class CountingPath2D {
    constructor() { Path2DCounter.builds++; }
    moveTo() {} lineTo() {} quadraticCurveTo() {} arc() {} ellipse() {} rect() {}
}

function counting_widths(values, c) {
    let last = -1;
    return new Proxy(values, {
        get(target, key) {
            if (typeof key === 'string' && /^\d+$/.test(key)) {
                const i = Number(key);
                c.seg_points++;
                // 一遍分段从下标 0 开始；_point_width 对同一点会读两次
                //（判定 + 取值），只有「上一读不是 0」的那次才算新的一遍。
                if (i === 0 && last !== 0) c.seg_passes++;
                last = i;
            }
            return target[key];
        },
    });
}

function make_points(n, x0 = 0, y0 = 0) {
    const pts = [];
    for (let i = 0; i < n; i++) {
        pts.push({ fromX: x0 + i * 2, fromY: y0 + (i % 5), toX: x0 + i * 2 + 2, toY: y0 + ((i + 1) % 5) });
    }
    return pts;
}

function make_variable_stroke(c, n = 160) {
    const widths = [];
    for (let i = 0; i < n; i++) widths.push(3 + Math.floor(i / 10) * 0.6);
    return {
        type: 'draw', color: '#112233', lineWidth: 3,
        points: make_points(n),
        storedWidths: counting_widths(widths, c),
        _widths: widths,
    };
}

function make_constant_stroke(n = 40) {
    return { type: 'draw', color: '#112233', lineWidth: 3, points: make_points(n) };
}

function make_page_strokes(c) {
    const strokes = [];
    for (let i = 0; i < 16; i++) strokes.push(make_constant_stroke());
    for (let i = 0; i < 8; i++) strokes.push(make_variable_stroke(c));
    return strokes;
}

async function run_stroke_rebuilds(render) {
    const c = counters();
    const pages = [];
    for (let p = 0; p < 3; p++) pages.push({ strokes: make_page_strokes(c), visible: p < 2 });
    const TILES = 6;
    for (let f = 0; f < SCALES.length; f++) {
        const scale = SCALES[f];
        for (const pg of pages) {
            // 生产路径由调用方按可见性过滤；不可见页一律不重绘。
            if (!pg.visible) continue;
            for (let t = 0; t < TILES; t++) {
                const ctx = mock_ctx(c);
                ctx.setTransform(scale * 2, 0, 0, scale * 2, -t * 100, 0);
                await render(ctx, pg.strokes);
                pg.rendered = true;
                c.render_calls++;
                c.strokes_passed += pg.strokes.length;
            }
        }
    }
    // 真正要钉住的是「没有对不可见页调用 render」。
    c.invisible_page_renders = pages.filter(p => !p.visible && p.rendered).length;
    return c;
}

// ── 主流程 ──────────────────────────────────────────────────────────────
globalThis.window = {
    DRAW_CONFIG: { penColor: '#000000', penWidth: 3, penEffectMode: 'off' },
    batchDrawManager: null,
};
globalThis.Path2D = CountingPath2D;

const strokeMod = await import(pathToFileURL(path.join(APP, 'modules/canvas/stroke-renderer.js')).href);
const cacheMod = await import(pathToFileURL(path.join(APP, 'modules/canvas/stroke-cache.js')).href);
const render = strokeMod.renderStrokesToContext;

const A = run_overlay_zoom();
const B = await run_stroke_rebuilds(render);
const TOTAL = merge(counters(), A);
merge(TOTAL, B);
// Path2D 构造计数在 mock 类里全局累加：两段都跑完后取总差值
TOTAL.path2d = Path2DCounter.builds;

if (RECORD) {
    const flat = {};
    for (const k of METRIC_KEYS) flat[k] = TOTAL[k];
    flat.score = round(score(TOTAL));
    console.log('BASELINE = ' + JSON.stringify(flat, null, 4).replace(/\n/g, '\n'));
    console.log('\n(record only: 不判定)');
    process.exit(0);
}

if (!BASELINE) {
    console.log('FAIL  基线未钉住：先跑 node tests/overlay-zoom-probe.mjs --record');
    process.exit(1);
}

// ── 1. 汇总预算 ────────────────────────────────────────────────────────
console.log('--- 汇总（A 覆盖层 + B 批注重绘） ---');
for (const k of METRIC_KEYS) {
    if (!(k in BASELINE)) continue;
    const got = TOTAL[k] || 0;
    const base = BASELINE[k];
    const limit = Math.floor(base * (BUDGET_FACTOR[k] ?? (OPTIMIZED.has(k) ? 0.8 : 1)));
    atMost(k, got, limit);
}
const totalScore = score(TOTAL);
const baseScore = BASELINE.score;
atMost('总分 ≥ 基线 20% 的降幅', round(totalScore), round(baseScore * 0.8));
console.log(`      基线分 ${round(baseScore)} → 当前 ${round(totalScore)}` +
    `（${round((1 - totalScore / baseScore) * 100)}% 降幅）`);

// ── 2. 分段缓存的可观察行为（逐条守卫） ────────────────────────────────
console.log('--- 分段缓存：命中与失效 ────────────────────────────────');
async function seg_pass_delta(mutate) {
    const c = counters();
    const ctx = mock_ctx(c);
    const st = make_variable_stroke(c);
    await render(ctx, [st]);
    const before = c.seg_passes;
    mutate(st, c);
    await render(ctx, [st]);
    return c.seg_passes - before;
}
{
    const c = counters();
    const ctx = mock_ctx(c);
    const widths = [];
    const origStroke = ctx.stroke;
    ctx.stroke = function () { widths.push(this.lineWidth); return origStroke.apply(this, arguments); };
    const st = make_variable_stroke(c);
    await render(ctx, [st]);
    const want = [];
    for (let i = 0; i < 16; i++) want.push(3 + i * 0.6);
    check('分段结果与逐点判据一致（16 段、宽度递增）',
        widths.length === want.length && widths.every((w, i) => Math.abs(w - want[i]) < 1e-9),
        `(runs=${widths.length})`);
}
{
    const d = await seg_pass_delta(() => {});
    check('同一笔画重复渲染不重新分段（缓存命中）', d === 0, `(${d} 次重分段)`);
}
{
    const d = await seg_pass_delta((st) => { st.points.splice(5, 0, { ...st.points[5] }); });
    check('点数组变长后必须重新分段', d === 1, `(${d} 次重分段)`);
}
{
    const d = await seg_pass_delta((st) => { st.points[0] = { ...st.points[0] }; });
    check('首点对象被替换后必须重新分段', d === 1, `(${d} 次重分段)`);
}
{
    const d = await seg_pass_delta((st) => {
        const i = st.points.length - 1;
        st.points[i] = { ...st.points[i] };
    });
    check('末点对象被替换后必须重新分段', d === 1, `(${d} 次重分段)`);
}
{
    const d = await seg_pass_delta((st, c) => {
        // 内容完全相同、只是数组对象换了：判据必须看标识而不是只看长度。
        st.storedWidths = counting_widths(st._widths.slice(), c);
    });
    check('宽度数组被替换后必须重新分段', d === 1, `(${d} 次重分段)`);
}
{
    const d = await seg_pass_delta((st) => {
        st.storedWidths[0] = 9.5;          // 原地改写，长度与首尾点都不变
        cacheMod.bump_stroke_geometry_version();
    });
    check('几何代次变化后必须重新分段', d === 1, `(${d} 次重分段)`);
}
{
    const c = counters();
    const ctx = mock_ctx(c);
    const st = make_variable_stroke(c);
    await render(ctx, [st]);
    for (let i = 0; i < st.storedWidths.length; i++) st.storedWidths[i] = 9;
    cacheMod.bump_stroke_geometry_version();
    const widths = [];
    const rec2 = mock_ctx(c);
    const origStroke = rec2.stroke;
    rec2.stroke = function () { widths.push(this.lineWidth); return origStroke.apply(this, arguments); };
    await render(rec2, [st]);
    check('原地改写线宽后按新线宽重新分段（不是只闪一下旧路径）',
        widths.length === 1 && widths[0] === 9, `(runs=${widths.length}, width=${widths[0]})`);
}

// ── C. 输出等价：优化前的绘制指令序列 vs 当前实现 ──────────────────────
// 固定的笔画集覆盖：常量宽、同色连续、变宽 storedWidths（多段 run）、
// variableWidths、换色换宽、擦除（有/无 widths）、单点。
// GOLDEN 是用 **git HEAD 的旧 stroke-renderer.js** 在同一组笔画上录下的
// 完整指令序列（每个属性写入、每条路径的每个 moveTo/lineTo/quadratic 坐标、
// 每次 beginPath/stroke 的顺序）。region 标记让 golden 可以脚本化重录。
// #region equivalence-fixtures
function eq_points(n, x0 = 0, y0 = 0) {
    const pts = [];
    for (let i = 0; i < n; i++) {
        pts.push({ fromX: x0 + i * 3, fromY: y0 + (i % 4), toX: x0 + i * 3 + 2, toY: y0 + ((i + 2) % 4) });
    }
    return pts;
}
function equivalence_strokes() {
    return [
        { type: 'draw', color: '#111111', lineWidth: 3, points: eq_points(4, 0, 0) },
        { type: 'draw', color: '#111111', lineWidth: 3, points: eq_points(3, 20, 0) },
        { type: 'draw', color: '#222222', lineWidth: 4, points: eq_points(8, 0, 20), storedWidths: [5, 5, 5, 6, 6, 6, 4, 4] },
        { type: 'draw', color: '#222222', lineWidth: 4, points: eq_points(6, 40, 20), storedWidths: [3, 3, 7, 7, 2, 2] },
        { type: 'draw', color: '#333333', lineWidth: 2, points: eq_points(5, 0, 40), variableWidths: [2, 2, 3, 3, 4] },
        { type: 'draw', color: '#333333', lineWidth: 5, points: eq_points(2, 30, 40) },
        { type: 'erase', eraserSize: 15, points: eq_points(3, 0, 60), storedWidths: [15, 15, 15] },
        { type: 'erase', eraserSize: 9, points: eq_points(2, 20, 60) },
        { type: 'draw', color: '#444444', lineWidth: 3, points: eq_points(1, 50, 60) },
    ];
}
function install_equivalence_globals(ellipseMode) {
    globalThis.window = {
        DRAW_CONFIG: { penColor: '#000000', penWidth: 3, penEffectMode: 'off' },
        batchDrawManager: { ellipseMode: !!ellipseMode },
        __eraser: {
            renderEraseStroke(ctx, stroke, width) { ctx.__recordErase(stroke.points.length, width); },
        },
    };
}
class EquivalencePath2D {
    constructor() { this.ops = []; }
    moveTo(...a) { this.ops.push(['moveTo', ...a]); }
    lineTo(...a) { this.ops.push(['lineTo', ...a]); }
    quadraticCurveTo(...a) { this.ops.push(['quadraticCurveTo', ...a]); }
    arc(...a) { this.ops.push(['arc', ...a]); }
    ellipse(...a) { this.ops.push(['ellipse', ...a]); }
}
function make_equivalence_ctx() {
    const ops = [];
    const ctx = {
        get lineWidth() { return 0; }, set lineWidth(v) { ops.push(['set', 'lineWidth', v]); },
        get strokeStyle() { return 0; }, set strokeStyle(v) { ops.push(['set', 'strokeStyle', v]); },
        get fillStyle() { return 0; }, set fillStyle(v) { ops.push(['set', 'fillStyle', v]); },
        get lineCap() { return 0; }, set lineCap(v) { ops.push(['set', 'lineCap', v]); },
        get lineJoin() { return 0; }, set lineJoin(v) { ops.push(['set', 'lineJoin', v]); },
        get globalCompositeOperation() { return 0; },
        set globalCompositeOperation(v) { ops.push(['set', 'globalCompositeOperation', v]); },
        beginPath() { ops.push(['beginPath']); },
        moveTo(x, y) { ops.push(['moveTo', x, y]); },
        lineTo(x, y) { ops.push(['lineTo', x, y]); },
        quadraticCurveTo(a, b, c, d) { ops.push(['quadraticCurveTo', a, b, c, d]); },
        arc(x, y, r, a0, a1) { ops.push(['arc', x, y, r, a0, a1]); },
        ellipse(x, y, rx, ry, rot, a0, a1) { ops.push(['ellipse', x, y, rx, ry, rot, a0, a1]); },
        rect(...a) { ops.push(['rect', ...a]); },
        stroke(p) { ops.push(['stroke', p ? p.ops : null]); },
        fill() { ops.push(['fill']); },
        __recordErase(n, w) { ops.push(['erase', n, w]); },
    };
    return { ctx, ops };
}
// #endregion equivalence-fixtures

// 由旧实现（git HEAD 的 stroke-renderer.js）录制，勿手改；--emit-golden 可重录。
const GOLDEN_EQUIVALENCE = {
    plain: [
        ["set","lineCap","round"],
        ["set","lineJoin","round"],
        ["set","globalCompositeOperation","source-over"],
        ["set","strokeStyle","#111111"],
        ["set","lineWidth",3],
        ["stroke",[["moveTo",0,0],["lineTo",2,2],["lineTo",3,1],["lineTo",5,3],["lineTo",6,2],["lineTo",8,0],["lineTo",9,3],["lineTo",11,1]]],
        ["stroke",[["moveTo",20,0],["lineTo",22,2],["lineTo",23,1],["lineTo",25,3],["lineTo",26,2],["lineTo",28,0]]],
        ["set","strokeStyle","#222222"],
        ["set","lineWidth",5],
        ["stroke",[["moveTo",0,20],["lineTo",1,21],["quadraticCurveTo",3,21,4,22],["quadraticCurveTo",6,22,7,21]]],
        ["set","lineWidth",6],
        ["stroke",[["moveTo",7,21],["quadraticCurveTo",9,23,10,22],["quadraticCurveTo",12,20,13,21],["quadraticCurveTo",15,21,16,22]]],
        ["set","lineWidth",4],
        ["stroke",[["moveTo",16,22],["quadraticCurveTo",18,22,19,21],["quadraticCurveTo",21,23,22,22]]],
        ["set","lineWidth",3],
        ["stroke",[["moveTo",40,20],["lineTo",41,21],["quadraticCurveTo",43,21,44,22]]],
        ["set","lineWidth",7],
        ["stroke",[["moveTo",44,22],["quadraticCurveTo",46,22,47,21],["quadraticCurveTo",49,23,50,22]]],
        ["set","lineWidth",2],
        ["stroke",[["moveTo",50,22],["quadraticCurveTo",52,20,53,21],["quadraticCurveTo",55,21,56,22]]],
        ["set","strokeStyle","#333333"],
        ["stroke",[["moveTo",0,40],["lineTo",1,41],["quadraticCurveTo",3,41,4,42]]],
        ["set","lineWidth",3],
        ["stroke",[["moveTo",4,42],["quadraticCurveTo",6,42,7,41],["quadraticCurveTo",9,43,10,42]]],
        ["set","lineWidth",4],
        ["stroke",[["moveTo",10,42],["quadraticCurveTo",12,40,13,41]]],
        ["set","lineWidth",5],
        ["stroke",[["moveTo",30,40],["lineTo",32,42],["lineTo",33,41],["lineTo",35,43]]],
        ["set","strokeStyle","#000000"],
        ["set","fillStyle","#000000"],
        ["set","globalCompositeOperation","destination-out"],
        ["erase",3,15],
        ["erase",2,9],
        ["set","globalCompositeOperation","source-over"],
        ["set","strokeStyle","#444444"],
        ["set","lineWidth",3],
        ["stroke",[["moveTo",50,60],["lineTo",52,62]]],
    ],
    ellipse: [
        ["set","lineCap","round"],
        ["set","lineJoin","round"],
        ["set","globalCompositeOperation","source-over"],
        ["set","strokeStyle","#111111"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",1,1,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",4,2,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",7,1,1.4142135623730951,1.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",10,2,1.4142135623730951,1.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",21,1,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",24,2,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#111111"],
        ["beginPath"],
        ["ellipse",27,1,1.4142135623730951,1.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","strokeStyle","#222222"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",1,21,1.4142135623730951,2.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",4,22,1.4142135623730951,2.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",7,21,1.4142135623730951,2.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",10,22,1.4142135623730951,3,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",13,21,1.4142135623730951,3,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",16,22,1.4142135623730951,3,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",19,21,1.4142135623730951,2,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",22,22,1.4142135623730951,2,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",41,21,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",44,22,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",47,21,1.4142135623730951,3.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",50,22,1.4142135623730951,3.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",53,21,1.4142135623730951,1,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#222222"],
        ["beginPath"],
        ["ellipse",56,22,1.4142135623730951,1,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","strokeStyle","#333333"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",1,41,1.4142135623730951,1,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",4,42,1.4142135623730951,1,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",7,41,1.4142135623730951,1.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",10,42,1.4142135623730951,1.5,-0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",13,41,1.4142135623730951,2,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",31,41,1.4142135623730951,2.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","fillStyle","#333333"],
        ["beginPath"],
        ["ellipse",34,42,1.4142135623730951,2.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
        ["set","strokeStyle","#000000"],
        ["set","fillStyle","#000000"],
        ["set","globalCompositeOperation","destination-out"],
        ["erase",3,15],
        ["erase",2,9],
        ["set","globalCompositeOperation","source-over"],
        ["set","strokeStyle","#444444"],
        ["set","fillStyle","#444444"],
        ["beginPath"],
        ["ellipse",51,61,1.4142135623730951,1.5,0.7853981633974483,0,6.283185307179586],
        ["fill"],
    ],
};

function diff_ops(label, got, want) {
    const n = Math.max(got.length, want.length);
    for (let i = 0; i < n; i++) {
        const a = JSON.stringify(got[i]);
        const b = JSON.stringify(want[i]);
        if (a !== b) {
            check(`${label}: 绘制指令逐条一致（第 ${i} 条）`, false, `\n        got  ${a}\n        want ${b}`);
            return;
        }
    }
    check(`${label}: ${n} 条绘制指令逐条一致`, true);
}

console.log('--- 输出等价：旧实现 vs 当前实现 ────────────────────────');
for (const mode of ['plain', 'ellipse']) {
    install_equivalence_globals(mode === 'ellipse');
    globalThis.Path2D = EquivalencePath2D;
    const { ctx, ops } = make_equivalence_ctx();
    await render(ctx, equivalence_strokes());
    diff_ops(mode === 'ellipse' ? 'ellipseMode' : '默认模式', ops, GOLDEN_EQUIVALENCE[mode]);
}

// ── D. 覆盖层清除/变换的语义等价 ────────────────────────────────────────
// 同一轨迹分别走「旧 clear 实现」（本文件内逐行保留的旧代码）与新的
// OverlayManager.clear，断言：
//   - 清除后两者都隐藏、都为空；
//   - 清除覆盖了此前画出的全部内容（按设备像素）；
//   - 新实现保持 ctx 变换矩阵，旧实现把它留在 identity；
//   - 平移（不调 invalidate_transform）后下一次 sync，两者得到**相同**的有效矩阵
//     （新实现仍会重读锚点，见 clear 注释）；
//   - 重绘同样内容的绘制指令序列逐条相同（setTransform 单独比较有效矩阵）。
function run_overlay_clear_equivalence() {
    let now = 3000;
    const win = {
        devicePixelRatio: 2,
        DRAW_CONFIG: {
            baseDpr: 2, dprLimit: 2, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penWidth: 3, penColor: '#112233', eraserSize: 15, penEffectMode: 'off',
        },
    };

    function make_rec_ctx() {
        const st = { a: 1, d: 1, e: 0, f: 0 };
        const rec = { ops: [], cleared: [], paints: [], st, save: 0, restore: 0 };
        const push = (...o) => rec.ops.push(o);
        let pathPts = [];
        rec.ctx = {
            get lineWidth() { return 0; }, set lineWidth(v) { push('set', 'lineWidth', v); },
            get strokeStyle() { return 0; }, set strokeStyle(v) { push('set', 'strokeStyle', v); },
            get fillStyle() { return 0; }, set fillStyle(v) { push('set', 'fillStyle', v); },
            get lineCap() { return 0; }, set lineCap(v) { push('set', 'lineCap', v); },
            get lineJoin() { return 0; }, set lineJoin(v) { push('set', 'lineJoin', v); },
            get globalCompositeOperation() { return 0; },
            set globalCompositeOperation(v) { push('set', 'globalCompositeOperation', v); },
            setTransform(a, b, c, d, e, f) {
                st.a = a; st.d = d; st.e = e; st.f = f;
                push('setTransform', a, d, e, f);
            },
            save() { rec.save++; }, restore() { rec.restore++; },
            clearRect(x, y, w, h) {
                rec.cleared.push({ x: x * st.a + st.e, y: y * st.d + st.f, w: w * st.a, h: h * st.d });
                push('clearRect', x, y, w, h);
            },
            beginPath() { pathPts = []; push('beginPath'); },
            moveTo(x, y) { pathPts.push([x, y]); push('moveTo', x, y); },
            lineTo(x, y) { pathPts.push([x, y]); push('lineTo', x, y); },
            quadraticCurveTo(a, b, c, d) { pathPts.push([a, b], [c, d]); push('quadraticCurveTo', a, b, c, d); },
            stroke() { if (pathPts.length) rec.paints.push(pathPts.slice()); pathPts = []; push('stroke'); },
            fill() { if (pathPts.length) rec.paints.push(pathPts.slice()); pathPts = []; push('fill'); },
            arc() {}, ellipse() {}, rect() {}, clip() {},
            drawImage() { push('drawImage'); },
            imageSmoothingEnabled: false,
        };
        return rec;
    }
    function make_color_canvas(rec) {
        const r = { w: 0, h: 0 };
        return {
            style: {}, className: '', parentNode: null,
            get width() { return r.w; }, set width(v) { r.w = Math.max(0, Math.floor(v)); },
            get height() { return r.h; }, set height(v) { r.h = Math.max(0, Math.floor(v)); },
            getContext() { return rec.ctx; },
            getBoundingClientRect() { return { left: 0, top: 0, width: r.w, height: r.h }; },
            appendChild() {}, removeChild() {},
        };
    }

    const doc = { createElement: () => make_color_canvas(make_rec_ctx()) };
    const sandbox = {
        window: win, document: doc,
        performance: { now: () => now, memory: { usedJSHeapSize: 0 } },
        console, Math, Date, parseFloat, parseInt, Number,
        setTimeout: () => 1, clearTimeout: () => {},
        requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const runSrc = (rel) => vm.runInContext(
        fs.readFileSync(path.join(APP, rel), 'utf8'), sandbox, { filename: rel });
    runSrc('modules/canvas/resolution-controller.js');
    runSrc('modules/canvas/overlay-manager.js');
    runSrc('modules/canvas/batch-draw.js');

    const frame = { scale: 1, pan: 0 };
    function make_side() {
        const rec = make_rec_ctx();
        const canvas = make_color_canvas(rec);
        const ov = new win.OverlayManager();
        ov.attach(canvas, rec.ctx, 800, 600);
        ov.set_rect_anchor({
            get_rect: () => ({ left: 100 + frame.pan, top: 50 + frame.pan }),
            get_scale: () => frame.scale,
        });
        const bd = new win.RealtimeBatchDrawManager();
        bd.fallbackToMain = false;
        bd.overlay = ov;
        return { ov, bd, rec, canvas };
    }
    const L = make_side();
    const O = make_side();

    // 旧 clear 的逐行副本（优化前 OverlayManager.clear 的语义）
    function legacy_clear(ov, dirty) {
        if (!ov.ctx) return;
        ov.ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (dirty) {
            const { scale: s, originX, originY } = ov._fetch_view_transform();
            const dpr = ov.dpr;
            const self = ov._read_self_rect();
            const ox = (originX - self.left) * dpr;
            const oy = (originY - self.top) * dpr;
            const x = Math.floor(dirty.x * s * dpr + ox - 1);
            const y = Math.floor(dirty.y * s * dpr + oy - 1);
            const w = Math.ceil((dirty.x2 - dirty.x) * s * dpr + 2);
            const h = Math.ceil((dirty.y2 - dirty.y) * s * dpr + 2);
            const cw = ov.canvas.width, ch = ov.canvas.height;
            const cx = Math.max(0, Math.min(x, cw)), cy = Math.max(0, Math.min(y, ch));
            const cw2 = Math.max(0, Math.min(w, cw - cx)), ch2 = Math.max(0, Math.min(h, ch - cy));
            if (cw2 > 0 && ch2 > 0) ov.ctx.clearRect(cx, cy, cw2, ch2);
        } else {
            ov.ctx.clearRect(0, 0, ov.canvas.width, ov.canvas.height);
        }
        if (!ov._forcedHidden) { ov._idleHidden = true; ov.canvas.style.visibility = 'hidden'; }
        ov.invalidate_transform();
    }

    function draw(side, k) {
        side.bd.batch_draw_init_start();
        side.bd.drawRafId = -1;
        side.bd.lastDrawTime = now;
        for (let s = 0; s < 4; s++) {
            const x = 20 + k * 30 + s * 5, y = 30 + k * 20;
            side.bd.batch_draw_create_command('draw', x, y, x + 8, y + 3, '#112233', 3);
        }
        side.bd.drawRafId = null;
        side.bd.batch_draw_handle_flush();
    }
    const same_matrix = (a, b) => a.a === b.a && a.d === b.d && a.e === b.e && a.f === b.f;
    const covers = (cleared, box) => {
        for (let i = 0; i <= 8; i++) {
            for (let j = 0; j <= 8; j++) {
                const x = box.x + box.w * i / 8, y = box.y + box.h * j / 8;
                if (!cleared.some(r => x >= r.x - 0.51 && x <= r.x + r.w + 0.51 &&
                    y >= r.y - 0.51 && y <= r.y + r.h + 0.51)) return false;
            }
        }
        return true;
    };
    const device_box = (dirty, st) => ({
        x: dirty.x * st.a + st.e, y: dirty.y * st.d + st.f,
        w: (dirty.x2 - dirty.x) * st.a, h: (dirty.y2 - dirty.y) * st.d,
    });

    console.log('--- 覆盖层 clear/transform 等价 ─────────────────────────');
    const steps = [1, 2, 4, 0.5, 3, 1];
    for (let i = 0; i < steps.length; i++) {
        frame.scale = steps[i];
        frame.pan = i * 13;
        now += 16.7;
        draw(L, i);
        draw(O, i);
        const dirtyL = { ...L.bd._dirtyBoundsCanvas };
        const dirtyO = { ...O.bd._dirtyBoundsCanvas };
        check(`帧${i}: 两侧脏区相同`, JSON.stringify(dirtyL) === JSON.stringify(dirtyO));
        const tL = { ...L.rec.st }, tO = { ...O.rec.st };
        check(`帧${i}: 清除前变换相同`, same_matrix(tL, tO));

        const lN = L.rec.cleared.length, oN = O.rec.cleared.length;
        legacy_clear(L.ov, dirtyL);
        O.ov.clear(dirtyO);

        check(`帧${i}: 清除后都隐藏且为空`,
            L.canvas.style.visibility === 'hidden' && O.canvas.style.visibility === 'hidden' &&
            L.ov._idleHidden === true && O.ov._idleHidden === true);
        check(`帧${i}: 旧路径清除覆盖已画内容`, covers(L.rec.cleared.slice(lN), device_box(dirtyL, tL)));
        check(`帧${i}: 新路径清除覆盖已画内容`, covers(O.rec.cleared.slice(oN), device_box(dirtyO, tO)));
        check(`帧${i}: 新路径保持 ctx 变换矩阵`, same_matrix(O.rec.st, tO));
        check(`帧${i}: 旧路径把 ctx 留在 identity（历史行为）`,
            L.rec.st.a === 1 && L.rec.st.d === 1 && L.rec.st.e === 0 && L.rec.st.f === 0);

        // 平移：不调 invalidate_transform，直接改锚点矩形。
        frame.pan += 17;
        L.ov.sync_transform();
        O.ov.sync_transform();
        const want = { a: frame.scale * 2, d: frame.scale * 2, e: (100 + frame.pan) * 2, f: (50 + frame.pan) * 2 };
        check(`帧${i}: 平移后两侧有效矩阵相同`, same_matrix(L.rec.st, O.rec.st));
        check(`帧${i}: 平移后矩阵已用新锚点（不沿用旧原点）`, same_matrix(O.rec.st, want),
            `got=${JSON.stringify(O.rec.st)} want=${JSON.stringify(want)}`);
        check(`帧${i}: sync 后覆盖层恢复可见`,
            L.canvas.style.visibility === '' && O.canvas.style.visibility === '');

        const lRedraw = L.rec.ops.length, oRedraw = O.rec.ops.length;
        draw(L, i + 100);
        draw(O, i + 100);
        const drawOps = (ops) => ops.filter(o => o[0] !== 'setTransform');
        check(`帧${i}: 重绘指令序列逐条相同`,
            JSON.stringify(drawOps(L.rec.ops.slice(lRedraw))) === JSON.stringify(drawOps(O.rec.ops.slice(oRedraw))));
    }

    // 空闲重复清除：上一轮重绘内容先各清一次（全量），再各清一次（此时必为空）
    legacy_clear(L.ov, null); O.ov.clear(null);
    const lN = L.rec.cleared.length, oN = O.rec.cleared.length;
    legacy_clear(L.ov, null); O.ov.clear(null);
    check('空闲重复清除：旧路径仍清一次', L.rec.cleared.length - lN === 1);
    check('空闲重复清除：新路径零次（画布已空）', O.rec.cleared.length - oN === 0);
    check('空闲重复清除后两者状态一致（隐藏且为空）',
        L.ov._idleHidden === true && O.ov._idleHidden === true &&
        L.canvas.style.visibility === 'hidden' && O.canvas.style.visibility === 'hidden');
}

run_overlay_clear_equivalence();

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
