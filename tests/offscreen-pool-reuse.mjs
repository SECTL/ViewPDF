/**
 * offscreen-pool-reuse.mjs —— 离屏画布池必须真正复用、不许"找到再重分配"
 *
 * 用法：node tests/offscreen-pool-reuse.mjs
 *
 * 真跑 main.js 的 main_fetch_offscreen_canvas：原实现按「>=」找池里的画布，
 * 找到后又赋值 width/height 改成精确尺寸 —— 赋值必然重分配 backing store，
 * 池一次也没省到分配，还白扫一遍。现在只有完全相同才复用，复用时只 clearRect。
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
function eq(label, got, want) {
    const a = JSON.stringify(got), b = JSON.stringify(want);
    if (a === b) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + '  got=' + a + ' want=' + b); }
}
function ok(label, cond) { eq(label, !!cond, true); }

const SRC = fs.readFileSync('src/main.js', 'utf8');
const start = SRC.indexOf('function main_fetch_offscreen_canvas() {');
if (start < 0) throw new Error('未找到 main_fetch_offscreen_canvas');
let depth = 0, end = -1;
for (let i = SRC.indexOf('{', start); i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
}
const BODY = SRC.slice(start, end);

function makeCanvas(w = 0, h = 0) {
    const rec = { sizeWrites: 0, clears: [], ctx: null };
    let _w = w, _h = h;
    const canvas = {
        get width() { return _w; },
        set width(v) { rec.sizeWrites++; _w = v; },
        get height() { return _h; },
        set height(v) { rec.sizeWrites++; _h = v; },
        getContext() {
            if (!rec.ctx) rec.ctx = {
                setTransform: () => {},
                clearRect: (x, y, cw, ch) => rec.clears.push([x, y, cw, ch]),
                scale: () => {},
            };
            return rec.ctx;
        },
    };
    return { canvas, rec };
}

function run(pool) {
    let created = 0;
    const doc = { createElement: () => { created++; return makeCanvas().canvas; } };
    const fn = new Function('document', 'window', 'state', 'DRAW_CONFIG',
        'OFFSCREEN_MAX_PHYSICAL', '_offscreenPool', '_offscreenPoolTimer', 'clearTimeout',
        `${BODY}\nreturn main_fetch_offscreen_canvas;`)(
        doc, {}, { scale: 1 }, { canvasW: 300, canvasH: 150, dpr: 2 }, 8192, pool, null, () => {},
    );
    return { entry: fn(), created, pool };
}

/* ── 1. 池里只有更大的画布：不复用，也不许偷偷缩小它 ── */
{
    const big = makeCanvas(800, 400);
    const pool = [{ canvas: big.canvas, ctx: big.canvas.getContext() }];
    const { entry, created } = run(pool);
    eq('更大的画布不被复用', created, 1);
    eq('原画布仍在池中', pool.length, 1);
    eq('原画布尺寸未被改写', [big.canvas.width, big.canvas.height], [800, 400]);
    eq('新画布是精确尺寸', [entry.canvas.width, entry.canvas.height], [600, 300]);
}

/* ── 2. 池里有精确尺寸的画布：真正复用，不写 width/height，只清屏 ── */
{
    const exact = makeCanvas(600, 300);
    const pool = [{ canvas: exact.canvas, ctx: exact.canvas.getContext() }];
    const { entry, created } = run(pool);
    eq('精确尺寸命中：不新建', created, 0);
    ok('返回的就是池里的那张', entry.canvas === exact.canvas);
    eq('复用时不重分配 backing store（无 width/height 写入）', exact.rec.sizeWrites, 0);
    eq('复用时清空上一笔的像素', exact.rec.clears, [[0, 0, 600, 300]]);
    eq('命中后从池里摘出', pool.length, 0);
}

/* ── 3. 瓦片离屏池同口径：按完全相同匹配，不再用 >= ── */
{
    const tileSrc = fs.readFileSync('src/modules/canvas/tile-renderer.js', 'utf8');
    ok('瓦片池按尺寸完全相同复用',
        /c\.width === offscreen_w && c\.height === offscreen_h/.test(tileSrc));
    ok('瓦片池不再用 >= 匹配', !/c\.width >= offscreen_w/.test(tileSrc));
    ok('复用时 clearRect 而不是改尺寸', /offCtx\.clearRect\(0, 0, offscreen_w, offscreen_h\)/.test(tileSrc));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
