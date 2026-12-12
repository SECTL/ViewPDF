/**
 * stroke-batch-merge.mjs —— 禁止跨笔画合并的执行型守卫
 *
 * 用法：node tests/stroke-batch-merge.mjs
 *
 * 真跑 src/modules/canvas/stroke-renderer.js 的 renderStrokesToContext，
 * 断言每一笔都各走一次缓存 Path2D、各自用自己的颜色。
 *
 * 背景：`else` 分支曾是死代码。若有人像之前那样在 `if` 分支里置
 * `batchActive = true` 去"激活合并"，会同时引入两个看不见的渲染错误：
 *  1) 上一笔末点被 lineTo 连到本笔首点 → 两笔之间出现直线；
 *  2) 整批只在最后一次 stroke() 上色 → 换色的笔被最后一种颜色吞掉。
 * 静态正则看不见这些（lineTo 本身是合法调用），必须真跑。
 */
let pass = 0, fail = 0;
function eq(label, got, want) {
    const a = JSON.stringify(got), b = JSON.stringify(want);
    if (a === b) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + '\n  got=' + a + '\n want=' + b); }
}
function ok(label, cond) { eq(label, !!cond, true); }

globalThis.window = {
    DRAW_CONFIG: { penColor: '#000000', penWidth: 3, penEffectMode: 'off' },
};
globalThis.Path2D = class {
    constructor() { this.ops = []; }
    moveTo(...a) { this.ops.push(['moveTo', ...a]); }
    lineTo(...a) { this.ops.push(['lineTo', ...a]); }
};

const { renderStrokesToContext } = await import('../src/modules/canvas/stroke-renderer.js');

function recorder() {
    const ops = [];
    let style = null;
    const ctx = {
        set strokeStyle(v) { style = v; ops.push(['style', v]); },
        set fillStyle(v) { ops.push(['fillStyle', v]); },
        set lineWidth(v) { ops.push(['width', v]); },
        set lineCap(v) { ops.push(['lineCap', v]); },
        set lineJoin(v) { ops.push(['lineJoin', v]); },
        set globalCompositeOperation(v) { ops.push(['gco', v]); },
        beginPath() { ops.push(['beginPath']); },
        moveTo(x, y) { ops.push(['moveTo', x, y]); },
        lineTo(x, y) { ops.push(['lineTo', x, y]); },
        quadraticCurveTo(a, b, c, d) { ops.push(['quad', a, b, c, d]); },
        stroke(p) { ops.push(['stroke', p ? 'cached' : 'pending', style]); },
        fill() { ops.push(['fill']); },
        arc() {}, ellipse() {}, rect() {},
    };
    return {
        ctx, ops,
        pathOps: () => ops.filter(o => o[0] !== 'style' && o[0] !== 'width' &&
            o[0] !== 'lineCap' && o[0] !== 'lineJoin' && o[0] !== 'gco' && o[0] !== 'fillStyle'),
        strokes: () => ops.filter(o => o[0] === 'stroke'),
    };
}

function strokeAt(x, color = '#000000', width = 3) {
    return {
        color, type: 'draw', lineWidth: width,
        points: [
            { fromX: x, fromY: 100, toX: x + 10, toY: 100 },
            { fromX: x + 10, fromY: 100, toX: x + 20, toY: 110 },
        ],
    };
}

/* ── 1. 两笔同色同宽：两笔各自 stroke，绝不在 ctx 上建跨笔路径 ── */
{
    const r = recorder();
    await renderStrokesToContext(r.ctx, [strokeAt(10), strokeAt(100)]);
    eq('两笔各走缓存 Path2D', r.strokes(), [
        ['stroke', 'cached', '#000000'],
        ['stroke', 'cached', '#000000'],
    ]);
    eq('ctx 上没有 beginPath/moveTo/lineTo/quad', r.pathOps().filter(o => o[0] !== 'stroke'), []);
}

/* ── 2. 三笔同色：三笔各自 stroke（跨笔合并会让数量掉到 2） ── */
{
    const r = recorder();
    await renderStrokesToContext(r.ctx, [strokeAt(10), strokeAt(100), strokeAt(200)]);
    eq('三笔各自 stroke', r.strokes().length, 3);
    ok('三笔全是缓存路径', r.strokes().every(s => s[1] === 'cached'));
}

/* ── 3. 换色：每笔用自己的颜色（整批只在末尾上色会让前一笔串色） ── */
{
    const r = recorder();
    await renderStrokesToContext(r.ctx, [strokeAt(10, '#000000'), strokeAt(100, '#ff0000')]);
    eq('换色时各自上色', r.strokes(), [
        ['stroke', 'cached', '#000000'],
        ['stroke', 'cached', '#ff0000'],
    ]);
}

/* ── 4. 线宽不同：仍是两笔独立缓存路径 ── */
{
    const r = recorder();
    await renderStrokesToContext(r.ctx, [strokeAt(10, '#000000', 3), strokeAt(100, '#000000', 5)]);
    eq('不同线宽各自 stroke', r.strokes().length, 2);
    ok('不同线宽全是缓存路径', r.strokes().every(s => s[1] === 'cached'));
}

/* ── 5. 单笔 ── */
{
    const r = recorder();
    await renderStrokesToContext(r.ctx, [strokeAt(10)]);
    eq('单笔一次 stroke', r.strokes(), [['stroke', 'cached', '#000000']]);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
