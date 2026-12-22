/**
 * canvas-hybrid-probe.mjs —— 画布 / 覆盖层 / 笔迹渲染 / 文字层 / 分辨率控制的执行型深探
 *
 * 与既有探针的分工：
 *   - overlay-zoom-probe / 4k-overlay-probe 钉的是**成本计数**与基线预算；
 *     本探针钉的是**语义正确性**（像素等价、几何映射、池记账、缓存失效），
 *     代价数字不作断言。
 *   - hybrid-text-overflow / experimental-text-layer 已覆盖并发合并、几何上限、
 *     异常隔离；本探针补的是它们的**边界与生命周期缺口**（开关关闭时的在途
 *     构建、精确上限、release/newer-token 竞争）。
 *
 * 全部用真实模块：node:vm 沙箱加载 canvas 下的类文件，node ESM 直接 import
 * hybrid 管线与 stroke-renderer。所有 await 都经 settle() 与超时竞速：永不落定
 * 的 promise 必须变成一条 TIMEOUT FAIL，而不是让事件循环空转后静默退出 0。
 *
 * 用法：node tests/canvas-hybrid-probe.mjs
 *      VP_APP_SRC=<dir> node tests/canvas-hybrid-probe.mjs   （变异测试用源码副本）
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const APP = process.env.VP_APP_SRC
    ? path.resolve(process.env.VP_APP_SRC)
    : path.resolve(path.dirname(SELF), '..', 'src');

let pass = 0, fail = 0;
const failures = [];
function check(label, ok, detail = '') {
    if (ok) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (detail ? '  ' + detail : '')); }
}
function eq(label, got, want) {
    const same = Object.is(got, want) ||
        (got !== null && want !== null && typeof got === 'object' && typeof want === 'object' &&
            JSON.stringify(got) === JSON.stringify(want));
    check(label, same, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`);
}

/**
 * 超时竞速：永不落定的 promise 必须以 TIMEOUT FAIL 的形式暴露。
 * 定时器在落定后清除，不会拖住进程。
 */
async function settle(label, promise, ms = 2000) {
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

const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');
const imp = (rel) => import(pathToFileURL(path.join(APP, rel)).href);

// ── node:vm 沙箱 ─────────────────────────────────────────────────────────
function make_sandbox(win, extra = {}) {
    const sandbox = {
        window: win,
        document: extra.document || { createElement: () => ({ style: {} }) },
        performance: extra.performance || { now: () => 0 },
        console,
        setTimeout: extra.setTimeout || (() => 0),
        clearTimeout: extra.clearTimeout || (() => {}),
        requestAnimationFrame: extra.requestAnimationFrame || (() => 0),
        cancelAnimationFrame: extra.cancelAnimationFrame || (() => {}),
    };
    Object.assign(sandbox, extra.globals || {});
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    return sandbox;
}
function run_src(sandbox, rel) {
    return vm.runInContext(read(rel), sandbox, { filename: rel });
}

// ══════════════════════════════════════════════════════════════════════════
// 1. OverlayManager：几何 / 像素等价 / 清除 / 空闲隐藏 / 锚点缓存
// ══════════════════════════════════════════════════════════════════════════

/**
 * 像素模型画布：width/height 赋值 = 清像素 + 重分配计数 + 上下文状态复位
 * （与浏览器语义一致）。stroke/fill 把路径点按当前变换落成设备像素；
 * clearRect 按当前变换反推设备矩形删像素；drawImage 把源画布的像素按
 * 源/目标矩形映射过来。这样「快照 → 改尺寸 → 回写」是否真的保住了内容、
 * 映射是否错位，都由像素集合本身判定，而不是靠计数推断。
 */
function make_pixel_world() {
    const c = {
        reallocs: 0, set_transform: 0, clear_calls: 0, draw_ops: 0,
        drawimage_calls: 0, saves: 0, restores: 0, creates: 0,
    };
    const canvases = [];
    const paint = (rec, x, y) => {
        const px = Math.round(x), py = Math.round(y);
        if (px >= 0 && py >= 0 && px < rec.w && py < rec.h) rec.pixels.set(px + ',' + py, 1);
    };
    const make_ctx = (rec) => {
        const st = { a: 1, d: 1, e: 0, f: 0 };
        const stack = [];
        let p = [];
        const ctx = {
            imageSmoothingEnabled: false,
            _state: st,
            _reset_state() { st.a = 1; st.d = 1; st.e = 0; st.f = 0; stack.length = 0; },
            setTransform(a, b, cc, d, e, f) { c.set_transform++; st.a = a; st.d = d; st.e = e; st.f = f; },
            save() { c.saves++; stack.push({ ...st }); },
            restore() { c.restores++; const s = stack.pop(); if (s) Object.assign(st, s); },
            beginPath() { p = []; },
            moveTo(x, y) { p.push([x, y]); },
            lineTo(x, y) { p.push([x, y]); },
            quadraticCurveTo(a, b, cc, d) { p.push([a, b], [cc, d]); },
            arc(x, y) { p.push([x, y]); },
            ellipse(x, y) { p.push([x, y]); },
            rect(x, y, w, h) { p.push([x, y], [x + w, y + h]); },
            clip() {},
            stroke() {
                c.draw_ops++;
                for (const [x, y] of p) paint(rec, x * st.a + st.e, y * st.d + st.f);
                p = [];
            },
            fill() {
                c.draw_ops++;
                for (const [x, y] of p) paint(rec, x * st.a + st.e, y * st.d + st.f);
                p = [];
            },
            clearRect(x, y, w, h) {
                c.clear_calls++;
                const dx = x * st.a + st.e, dy = y * st.d + st.f;
                const dw = w * st.a, dh = h * st.d;
                for (const key of [...rec.pixels.keys()]) {
                    const [px, py] = key.split(',').map(Number);
                    if (px >= dx - 0.5 && px <= dx + dw + 0.5 && py >= dy - 0.5 && py <= dy + dh + 0.5) {
                        rec.pixels.delete(key);
                    }
                }
            },
            drawImage(img, ...args) {
                c.drawimage_calls++;
                const src = img && img.__rec;
                if (!src) return;
                let sx = 0, sy = 0, sw = src.w, sh = src.h, dx, dy, dw, dh;
                if (args.length === 2) { dx = args[0]; dy = args[1]; dw = sw; dh = sh; }
                else if (args.length === 4) { dx = args[0]; dy = args[1]; dw = args[2]; dh = args[3]; }
                else { [sx, sy, sw, sh, dx, dy, dw, dh] = args; }
                // 源矩形越界时按规范裁剪（这里只断言合法用法，裁剪只为语义完整）
                sx = Math.max(0, sx); sy = Math.max(0, sy);
                sw = Math.min(sw, src.w - sx); sh = Math.min(sh, src.h - sy);
                if (!(sw > 0) || !(sh > 0)) return;
                const dxd = dx * st.a + st.e, dyd = dy * st.d + st.f;
                const dwd = dw * st.a, dhd = dh * st.d;
                const kx = dwd / sw, ky = dhd / sh;
                for (const key of src.pixels.keys()) {
                    const [px, py] = key.split(',').map(Number);
                    if (px < sx || py < sy || px >= sx + sw || py >= sy + sh) continue;
                    paint(rec, dxd + (px - sx) * kx, dyd + (py - sy) * ky);
                }
            },
        };
        return ctx;
    };
    const make_canvas = () => {
        c.creates++;
        const rec = { w: 0, h: 0, pixels: new Map(), ctx: null };
        const canvas = {
            __rec: rec,
            style: {}, className: '', parentNode: null,
            get width() { return rec.w; },
            set width(v) {
                v = Math.max(0, Math.floor(Number(v) || 0));
                if (v === rec.w) return;
                rec.w = v; c.reallocs++; rec.pixels.clear(); rec.ctx?._reset_state();
            },
            get height() { return rec.h; },
            set height(v) {
                v = Math.max(0, Math.floor(Number(v) || 0));
                if (v === rec.h) return;
                rec.h = v; c.reallocs++; rec.pixels.clear(); rec.ctx?._reset_state();
            },
            getContext() { if (!rec.ctx) rec.ctx = make_ctx(rec); return rec.ctx; },
            getBoundingClientRect() { return { left: 0, top: 0, width: rec.w, height: rec.h }; },
            appendChild() {}, removeChild() {},
        };
        rec.canvas = canvas;
        canvases.push(rec);
        return canvas;
    };
    return { c, canvases, make_canvas };
}

function pixels_of(canvas) {
    return [...canvas.__rec.pixels.keys()].sort();
}

function make_overlay_env({ displayDpr = 2, config = {} } = {}) {
    const world = make_pixel_world();
    const clock = { now: 1000 };
    const win = {
        devicePixelRatio: displayDpr,
        DRAW_CONFIG: {
            baseDpr: displayDpr, dprLimit: displayDpr, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penWidth: 3, penColor: '#112233', eraserSize: 15, penEffectMode: 'off',
            ...config,
        },
    };
    const sandbox = make_sandbox(win, {
        document: { createElement: (tag) => (tag === 'canvas' ? world.make_canvas() : { style: {} }) },
        performance: { now: () => clock.now, memory: { usedJSHeapSize: 0 } },
        setTimeout: () => 1, clearTimeout: () => {},
        requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    });
    run_src(sandbox, 'modules/canvas/resolution-controller.js');
    run_src(sandbox, 'modules/canvas/overlay-manager.js');
    run_src(sandbox, 'modules/canvas/batch-draw.js');
    return { world, win, sandbox, clock };
}

// ── 1.1 attach / 同尺寸 resize / DPR 变化的内容保持 ─────────────────────
console.log('=== 1. OverlayManager 几何与像素等价 ===');
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    check('overlay attach: backing store = viewport × overlay dpr',
        canvas.width === 1600 && canvas.height === 1200 && ov.dpr === 2,
        `${canvas.width}x${canvas.height} dpr=${ov.dpr}`);

    const before = world.c.reallocs;
    ov.resize(800, 600);
    check('overlay same-size resize: 不重分配画布', world.c.reallocs === before,
        `reallocs ${before} -> ${world.c.reallocs}`);

    // 直接画两笔（不经 batch-draw：_contentDevice 未知 → 快照必须退回整张画布）
    const rect = { left: 100, top: 50 };
    const frame = { scale: 1 };
    ov.set_rect_anchor({ get_rect: () => rect, get_scale: () => frame.scale });
    const paint_direct = () => {
        ov.sync_transform();
        ov.ctx.beginPath();
        ov.ctx.moveTo(10.5, 20.5);
        ov.ctx.lineTo(30.5, 20.5);
        ov.ctx.stroke();
    };
    paint_direct();
    eq('overlay 直接绘制落点 = (user × scale + origin) × dpr',
        pixels_of(canvas), ['221,141', '261,141']);

    win.DRAW_CONFIG.overlayDpr = 4;
    ov.sync_dpr_now(1);
    eq('overlay DPR 2→4：backing store 随 dpr', canvas.width, 3200);
    eq('overlay DPR 2→4：内容按缩放比无损保持（全画布快照兜底）',
        pixels_of(canvas), ['442,282', '522,282']);

    delete win.DRAW_CONFIG.overlayDpr;
    ov.resize(400, 300);
    const shrunk = canvas.__rec.pixels;
    check('overlay 视口缩小：1:1 回写，内容仍在（落在新画布范围内）',
        shrunk.has('442,282') && shrunk.has('522,282') && canvas.width === 800 && canvas.height === 600,
        `size=${canvas.width}x${canvas.height} px=${pixels_of(canvas)}`);

    ov.clear(null);
    check('overlay 全量 clear：画布为空且隐藏',
        pixels_of(canvas).length === 0 && ov._idleHidden === true && canvas.style.visibility === 'hidden');

    const clears = world.c.clear_calls;
    ov.clear(null);
    eq('overlay 空闲重复 clear：零 clearRect（短路）', world.c.clear_calls, clears);

    ov.sync_transform();
    eq('overlay sync_transform 解除空闲隐藏', canvas.style.visibility, '');
}

// ── 1.2 有内容时 resize（尺寸变化）也必须保住内容 ───────────────────────
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    ov.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    ov.sync_transform();
    ov.ctx.beginPath(); ov.ctx.moveTo(100, 100); ov.ctx.lineTo(120, 100); ov.ctx.stroke();
    const before = pixels_of(canvas);
    ov.resize(600, 500);   // 视口变小：内容在设备空间 1:1 回写
    const after = canvas.__rec.pixels;
    check('overlay resize（有未提交内容）：旧像素全部保留',
        before.every((k) => after.has(k)), `before=${before} after=${pixels_of(canvas)}`);
}

// ── 1.3 局部 clear：只清脏区，绝不误伤区域外 ────────────────────────────
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    ov.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    ov.sync_transform();
    ov.ctx.beginPath(); ov.ctx.moveTo(10, 10); ov.ctx.lineTo(20, 10); ov.ctx.stroke();   // 设备 20,20 .. 40,20
    ov.ctx.beginPath(); ov.ctx.moveTo(300, 200); ov.ctx.lineTo(310, 200); ov.ctx.stroke(); // 设备 600,400 ..
    ov.clear({ x: 5, y: 5, x2: 25, y2: 15 });   // 只覆盖第一笔
    const px = canvas.__rec.pixels;
    check('overlay 局部 clear：脏区内像素已清', !px.has('20,20') && !px.has('40,20'));
    check('overlay 局部 clear：脏区外像素保留', px.has('600,400') && px.has('620,400'),
        `px=${pixels_of(canvas)}`);
}

// ── 1.4 缩放期 hide() 不被 flush 提前解除 ───────────────────────────────
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    ov.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    const bd = new win.RealtimeBatchDrawManager();
    bd.fallbackToMain = false;
    bd.overlay = ov;
    ov.clear(null);          // 进入空闲隐藏态（_idleHidden = true）
    ov.hide();               // 缩放期强制隐藏（_forcedHidden = true）
    bd.batch_draw_init_start();
    bd.drawRafId = -1;
    bd.batch_draw_create_command('draw', 10, 10, 20, 12, '#112233', 3);
    bd.drawRafId = null;
    bd.batch_draw_handle_flush();
    eq('overlay hide() 后 flush：仍保持隐藏（_forcedHidden 不被 sync 解除）',
        canvas.style.visibility, 'hidden');
    bd.batch_draw_handle_end();
    ov.show();
    eq('overlay show() 恢复可见', canvas.style.visibility, '');
}

// ── 1.5 batch-draw 内容包围盒 → DPR 变化只快照内容区 ───────────────────
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    ov.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    const bd = new win.RealtimeBatchDrawManager();
    bd.fallbackToMain = false;
    bd.overlay = ov;
    bd.batch_draw_init_start();
    bd.drawRafId = -1;
    for (let i = 0; i < 4; i++) bd.batch_draw_create_command('draw', 10 + i * 10, 20, 18 + i * 10, 24, '#112233', 3);
    bd.drawRafId = null;
    bd.batch_draw_handle_flush();
    const painted = pixels_of(canvas);
    check('overlay batch-draw：有预览像素', painted.length > 0, `n=${painted.length}`);
    check('overlay batch-draw：内容包围盒已登记', !!ov._contentDevice);

    win.DRAW_CONFIG.overlayDpr = 4;
    ov.sync_dpr_now(1);
    const scaled = new Set(painted.map((k) => {
        const [x, y] = k.split(',').map(Number);
        return (x * 2) + ',' + (y * 2);
    }));
    const now = new Set(pixels_of(canvas));
    let missing = 0, extra = 0;
    for (const k of scaled) if (!now.has(k)) missing++;
    for (const k of now) if (!scaled.has(k)) extra++;
    check('overlay DPR 变化（内容区快照）：每个像素精确落在 ×2 位置',
        missing === 0 && extra === 0, `missing=${missing} extra=${extra}`);

    // 快照 scratch 必须按实例复用：再来一次 DPR 变化，不新建画布
    const creates = world.c.creates;
    win.DRAW_CONFIG.overlayDpr = 2;
    ov.sync_dpr_now(1);
    win.DRAW_CONFIG.overlayDpr = 4;
    ov.sync_dpr_now(1);
    eq('overlay 连续 DPR 变化复用同一张快照 scratch', world.c.creates, creates);
    bd.batch_draw_handle_end();
}

// ── 1.6 锚点矩形缓存：同缩放不重读，缩放变化/显式失效才重读 ─────────────
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    const frame = { scale: 1, reads: 0 };
    ov.set_rect_anchor({
        get_rect: () => { frame.reads++; return { left: 10, top: 20 }; },
        get_scale: () => frame.scale,
    });
    ov.sync_transform();
    const r1 = frame.reads;
    ov.sync_transform();
    eq('overlay 锚点：同缩放同几何不重读矩形', frame.reads, r1);
    frame.scale = 2;
    ov.sync_transform();
    eq('overlay 锚点：缩放变化必须重读矩形', frame.reads, r1 + 1);
    const r2 = frame.reads;
    ov.invalidate_transform();
    ov.sync_transform();
    eq('overlay 锚点：invalidate_transform 后必须重读', frame.reads, r2 + 1);
}

// ── 1.7 覆盖层像素硬预算：estimate 与快照 scratch 都不得越界 ────────────
console.log('\n=== 1.7 覆盖层像素硬预算 ===');
{
    const { world, win } = make_overlay_env({ displayDpr: 2 });
    const RC = win.ResolutionController;
    const budget_bytes = RC.overlay_pixel_budget() * 4;

    // 8K@显示2：预算把 2x 压到 1.5x，backing 恰好等于预算。
    const c8 = world.make_canvas();
    const ov8 = new win.OverlayManager();
    ov8.attach(c8, null, 7680, 4320);
    eq('8K 覆盖层 DPR 严格压到 1.5', ov8.dpr, 1.5);
    eq('8K 覆盖层 backing 恰好等于预算', c8.width * c8.height, RC.overlay_pixel_budget());

    // 有内容后降 DPR：8K 主画布已占满预算，快照 scratch 用完必须归还。
    ov8.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    const bd8 = new win.RealtimeBatchDrawManager();
    bd8.fallbackToMain = false;
    bd8.overlay = ov8;
    bd8.batch_draw_init_start();
    bd8.drawRafId = -1;
    for (let i = 0; i < 4; i++) bd8.batch_draw_create_command('draw', 100 + i * 10, 100, 108 + i * 10, 104, '#112233', 3);
    bd8.drawRafId = null;
    bd8.batch_draw_handle_flush();
    win.DRAW_CONFIG.overlayDpr = 1;
    ov8.sync_dpr_now(1);
    check('8K 降到 1x：预算有余量时快照 scratch 保留',
        !!ov8._snapshotCanvas && ov8._snapshotCanvas.width > 0);
    eq('8K 1x estimate = 主画布 + scratch', ov8.estimate_bytes(),
        c8.width * c8.height * 4 + ov8._snapshotCanvas.width * ov8._snapshotCanvas.height * 4);
    eq('8K 1x estimate ≤ 预算', ov8.estimate_bytes() <= budget_bytes, true);
    win.DRAW_CONFIG.overlayDpr = 6;
    ov8.sync_dpr_now(1);
    eq('8K 回到 1.5x（画布占满预算）后快照 scratch 已归还',
        ov8._snapshotCanvas ? ov8._snapshotCanvas.width : -1, 0);
    eq('8K estimate ≤ 预算', ov8.estimate_bytes() <= budget_bytes, true);
    eq('8K estimate = 主画布实际字节', ov8.estimate_bytes(), c8.width * c8.height * 4);
    delete win.DRAW_CONFIG.overlayDpr;

    // 4K：预算有余量，scratch 保留且被 estimate 计入。
    const c4 = world.make_canvas();
    const ov4 = new win.OverlayManager();
    ov4.attach(c4, null, 3840, 2160);
    ov4.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    const bd4 = new win.RealtimeBatchDrawManager();
    bd4.fallbackToMain = false;
    bd4.overlay = ov4;
    bd4.batch_draw_init_start();
    bd4.drawRafId = -1;
    for (let i = 0; i < 4; i++) bd4.batch_draw_create_command('draw', 100 + i * 10, 100, 108 + i * 10, 104, '#112233', 3);
    bd4.drawRafId = null;
    bd4.batch_draw_handle_flush();
    win.DRAW_CONFIG.overlayDpr = 1;
    ov4.sync_dpr_now(1);
    check('4K 快照 scratch 保留', !!ov4._snapshotCanvas && ov4._snapshotCanvas.width > 0);
    eq('4K estimate = 主画布 + scratch', ov4.estimate_bytes(),
        c4.width * c4.height * 4 + ov4._snapshotCanvas.width * ov4._snapshotCanvas.height * 4);
    eq('4K estimate ≤ 预算', ov4.estimate_bytes() <= budget_bytes, true);
    delete win.DRAW_CONFIG.overlayDpr;

    // 健壮性：NaN / Infinity / 负数不得写进 canvas 尺寸。
    const cBad = world.make_canvas();
    const ovBad = new win.OverlayManager();
    ovBad.attach(cBad, null, 100, 100);
    let threw = false;
    try { ovBad.resize(NaN, Infinity); } catch (_) { threw = true; }
    check('非法视口尺寸不抛异常', !threw);
    check('NaN/Infinity 视口被钳到有限正数',
        Number.isFinite(cBad.width) && Number.isFinite(cBad.height) && cBad.width > 0 && cBad.height > 0,
        `${cBad.width}x${cBad.height}`);
    try { ovBad.resize(-1, 0); } catch (_) { threw = true; }
    check('负数/零视口被钳到有限正数',
        Number.isFinite(cBad.width) && Number.isFinite(cBad.height) && cBad.width > 0 && cBad.height > 0,
        `${cBad.width}x${cBad.height}`);

    ov8.destroy(); ov4.destroy(); ovBad.destroy();
}

// ── 1.8 稳态硬上限：scratch 逐轴取大后只剩末尾的预算检查能发现 ────────────
console.log('\n=== 1.8 稳态硬上限（快照逐轴增长） ===');
{
    // 快照 scratch 只增不减、且长宽各自取大：先要一张宽而矮的快照，再要一张
    // 窄而高的，得到的是比两者都大的方块。改尺寸前的预检查与取快照的门都只看
    // 「新主画布 + 本次 need」，两者都会放行；逐轴取大后的真实占用只有方法
    // 末尾的稳态检查能看到。
    const { world, win } = make_overlay_env({ displayDpr: 1 });
    const RC = win.ResolutionController;
    const budget = RC.overlay_pixel_budget();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 12000, 6000);
    ov.set_rect_anchor({ get_rect: () => ({ left: 0, top: 0 }), get_scale: () => 1 });
    ov.sync_transform();

    ov.note_content_bounds({ x: 0, y: 0, x2: 11000, y2: 0 });
    ov.resize(12001, 6000);
    check('稳态场景有效：旧 scratch 是宽而矮的 11008x64',
        !!ov._snapshotCanvas && ov._snapshotCanvas.width === 11008 && ov._snapshotCanvas.height === 64,
        ov._snapshotCanvas ? `${ov._snapshotCanvas.width}x${ov._snapshotCanvas.height}` : 'null');

    ov.clear();
    ov.show();
    ov.sync_transform();
    ov.note_content_bounds({ x: 0, y: 0, x2: 0, y2: 5900 });
    ov.resize(12001, 5999);
    check('稳态硬上限：逐轴增长后快照 scratch 已归还',
        ov._snapshotCanvas.width === 0 && ov._snapshotCanvas.height === 0,
        `${ov._snapshotCanvas.width}x${ov._snapshotCanvas.height}`);
    eq('稳态硬上限：estimate ≤ 预算', ov.estimate_bytes() <= budget * 4, true);
    ov.destroy();
}

// ══════════════════════════════════════════════════════════════════════════
// 2. ResolutionController：DPR 数学 / 像素预算 / 上下文注册
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 2. ResolutionController ===');
{
    const { world, win, sandbox } = make_overlay_env();
    const RC = win.ResolutionController;

    // 基准 DPR 自愈：baseDpr 漂移后读取处立即对齐，派生值同步
    win.DRAW_CONFIG.baseDpr = 1;
    win.DRAW_CONFIG.dprLimit = 1.5;
    eq('RC base_dpr 自愈到显示 DPR', RC.base_dpr(), 2);
    eq('RC 自愈后 baseDpr 已回写', win.DRAW_CONFIG.baseDpr, 2);
    eq('RC 自愈后派生静态倍率同步', win.DRAW_CONFIG.dpr, 1.5);

    // 瓦片 DPR：随缩放线性、封顶、分角色
    win.DRAW_CONFIG.dprMax = 4;
    eq('RC calc_tile_dpr(1) 基础', RC.calc_tile_dpr(1), 2);
    eq('RC calc_tile_dpr(2) 随缩放提升', RC.calc_tile_dpr(2), 4);
    eq('RC calc_tile_dpr 封顶 dprMax', RC.calc_tile_dpr(10), 4);
    eq('RC calc_tile_dpr neighbor 封顶 2', RC.calc_tile_dpr(3, { role: 'neighbor' }), 2);
    eq('RC calc_tile_dpr offscreen 大幅放大降 1', RC.calc_tile_dpr(4, { role: 'offscreen' }), 1);
    eq('RC calc_tile_dpr offscreen 小缩放不降', RC.calc_tile_dpr(2, { role: 'offscreen' }), 4);
    win.DRAW_CONFIG.dynamicDprEnabled = false;
    eq('RC 动态关闭：瓦片 DPR = 静态倍率', RC.calc_tile_dpr(3), 1.5);
    win.DRAW_CONFIG.dynamicDprEnabled = true;
    sandbox.performance.memory.usedJSHeapSize = 600 * 1024 * 1024;
    eq('RC 内存压力：开启 memoryGuard 的调用降级 1x', RC.calc_tile_dpr(2, { memoryGuard: true }), 1);
    eq('RC 内存压力：未开启 memoryGuard 的调用不受影响', RC.calc_tile_dpr(2), 4);
    sandbox.performance.memory.usedJSHeapSize = 0;
    eq('RC 无内存压力：memoryGuard 不降级', RC.calc_tile_dpr(2, { memoryGuard: true }), 4);

    // 覆盖层像素预算：1080p@6x 不变；4K@6x 收到 3（面积预算）
    win.DRAW_CONFIG.overlayDpr = 6;
    eq('RC 1080p 6x 不触发预算', RC.calc_overlay_dpr(1, { css_w: 1920, css_h: 1080 }), 6);
    eq('RC 4K 6x 收到 3（1080p 6x 的像素面积）', RC.calc_overlay_dpr(1, { css_w: 3840, css_h: 2160 }), 3);
    win.DRAW_CONFIG.overlayDpr = 1.5;
    eq('RC 1.5x 不受预算影响', RC.calc_overlay_dpr(1, { css_w: 3840, css_h: 2160 }), 1.5);
    win.DRAW_CONFIG.overlayDpr = 6;
    const d8k = RC.calc_overlay_dpr(1, { css_w: 7680, css_h: 4320 });
    eq('RC 8K 预算严格：8K@2 被压到 1.5（宁降清晰度不溢出）', d8k, 1.5);
    eq('RC 8K 预算严格：backing 不超过预算',
        Math.ceil(7680 * d8k) * Math.ceil(4320 * d8k) <= RC.overlay_pixel_budget(), true);
    const tall = RC.calc_overlay_dpr(1, { css_w: 800, css_h: 20000 });
    eq('RC 超高视口受单边物理上限约束（不分配黑画布）',
        Math.ceil(20000 * tall) < 16384 && Math.ceil(800 * tall) < 16384, true);    eq('RC 未给尺寸：与旧口径逐值一致', RC.calc_overlay_dpr(1), 6);
    delete win.DRAW_CONFIG.overlayDpr;

    // 上下文注册：Set 去重、注销生效、单个抛错不影响其余
    let hits = 0;
    const ctxA = { id: 'a', get_scale: () => 2, on_dpr_change: () => { hits++; } };
    RC.register_context(ctxA);
    RC.register_context(ctxA);
    RC.refresh_all(true);
    eq('RC 同一上下文重复注册只刷新一次', hits, 1);
    let hitsB = 0;
    const ctxBad = { id: 'bad', get_scale: () => { throw new Error('boom'); }, on_dpr_change: () => {} };
    RC.register_context(ctxBad);
    const ctxB = { id: 'b', get_scale: () => 1, on_dpr_change: () => { hitsB++; } };
    RC.register_context(ctxB);
    RC.refresh_all(true);
    eq('RC 一个上下文抛错不阻断其余上下文', hitsB, 1);
    RC.unregister_context(ctxA);
    RC.unregister_context(ctxBad);
    const hitsBefore = hits;
    RC.refresh_all(true);
    eq('RC 注销后不再刷新', hits, hitsBefore);

    // update_settings：不写 baseDpr（它是派生缓存），返回变化键
    const changed = RC.update_settings({ baseDpr: 1, dprMax: 3, dprMin: 1 });
    eq('RC update_settings 忽略 baseDpr', win.DRAW_CONFIG.baseDpr, 2);
    eq('RC update_settings 返回实际变化的键', changed.join(','), 'dprMax');
}

// ══════════════════════════════════════════════════════════════════════════
// 3. batch-draw：擦除段 → 瓦片路由（几何可达性）与命令池
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 3. batch-draw 擦除路由 / 命令池 ===');
{
    const { world, win } = make_overlay_env();
    const canvas = world.make_canvas();
    const ov = new win.OverlayManager();
    ov.attach(canvas, null, 800, 600);
    const bd = new win.RealtimeBatchDrawManager();
    bd.fallbackToMain = false;
    bd.overlay = ov;

    // 参考几何：橡皮擦 = 两端轴对齐方块（边长 w）+ 连接四边形。
    // 对其稠密采样得到点到矩形的真实最小距离，用来判定 _segment_reaches_rect
    // 是否漏块（漏块 = 擦除残影，这是唯一有视觉后果的方向）。
    const eraser_points = (x1, y1, x2, y2, hw) => {
        const pts = [];
        const grid = 9;
        for (let i = 0; i <= grid; i++) {
            for (let j = 0; j <= grid; j++) {
                const u = i / grid, v = j / grid;
                pts.push([x1 - hw + u * 2 * hw, y1 - hw + v * 2 * hw]);
                pts.push([x2 - hw + u * 2 * hw, y2 - hw + v * 2 * hw]);
                pts.push([x1 - hw + (x2 - x1) * u + (v * 2 - 1) * hw,
                    y1 - hw + (y2 - y1) * u - (v * 2 - 1) * hw]);
            }
        }
        return pts;
    };
    const dist_to_rect = (px, py, r) => {
        const dx = Math.max(r.x - px, 0, px - (r.x + r.width));
        const dy = Math.max(r.y - py, 0, py - (r.y + r.height));
        return Math.sqrt(dx * dx + dy * dy);
    };
    let seed = 12345;
    const rnd = () => {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
    };
    let falseNeg = 0, worst = null;
    let checked = 0;
    for (let t = 0; t < 300; t++) {
        const x1 = rnd() * 400, y1 = rnd() * 300;
        const x2 = x1 + (rnd() - 0.5) * 120, y2 = y1 + (rnd() - 0.5) * 120;
        const hw = 2 + rnd() * 14;
        // 故意让矩形贴边 / 部分相交
        const px = Math.min(x1, x2) - hw + rnd() * (Math.abs(x2 - x1) + 2 * hw);
        const py = Math.min(y1, y2) - hw + rnd() * (Math.abs(y2 - y1) + 2 * hw);
        const rect = { x: px, y: py, width: 20 + rnd() * 80, height: 20 + rnd() * 80 };
        const pts = eraser_points(x1, y1, x2, y2, hw);
        const touches = pts.some(([px2, py2]) => dist_to_rect(px2, py2, rect) <= 0.51);
        const reaches = bd._segment_reaches_rect(x1, y1, x2, y2, rect, hw * Math.SQRT2);
        checked++;
        if (touches && !reaches) { falseNeg++; worst = { x1, y1, x2, y2, hw, rect }; }
    }
    check('擦除可达性：凡擦除几何真正触到瓦片，必被判定可达（无漏块）',
        falseNeg === 0, `${falseNeg}/${checked} 漏判 ${worst ? JSON.stringify(worst) : ''}`);

    // 明确的反例：对角段 + 恰好在对角外侧的瓦片。距离 = hw√2 的边界内必须命中。
    {
        const hw = 10;
        const rect = { x: 100, y: 0, width: 50, height: 50 };
        // 段 (80,20)-(120,20)：距矩形最近点 = (100, 20) → 距离 20 > 10 但 < 14.14
        const near = bd._segment_reaches_rect(80, 20, 120, 20, rect, hw * Math.SQRT2);
        const far = bd._segment_reaches_rect(80, 20, 120, 20, { x: 200, y: 0, width: 50, height: 50 }, hw * Math.SQRT2);
        check('擦除可达性：pad 内的瓦片命中、pad 外的瓦片拒绝', near === true && far === false,
            `near=${near} far=${far}`);
    }

    // 路由：stub 瓦片表返回所有瓦片，真实擦除几何触到的每块都必须收到对应段。
    const make_tile = (key, x, y) => {
        const calls = [];
        const ctx = {
            _key: key, _calls: calls,
            save() {}, restore() {}, setTransform() {},
            beginPath() {}, fill() {},
            set globalCompositeOperation(v) { this._gco = v; },
            get globalCompositeOperation() { return this._gco; },
            set strokeStyle(v) { this._ss = v; },
            get strokeStyle() { return this._ss; },
        };
        return { key, rect: { x, y, width: 100, height: 100 }, ctx, dpr: 1, calls };
    };
    const tiles = [
        make_tile('a', 0, 0), make_tile('b', 100, 0),
        make_tile('c', 0, 100), make_tile('d', 100, 100),
        make_tile('e', 200, 108),
        make_tile('far', 600, 600),
    ];
    const tr = {
        tileInfos: tiles,
        get_visible_keys: () => new Set(tiles.map((t) => t.key)),
        infos_for_segment: (x1, y1, x2, y2, pad = 0) => tiles.filter((t) => {
            const r = t.rect;
            return !(Math.max(x1, x2) + pad < r.x || Math.min(x1, x2) - pad > r.x + r.width ||
                Math.max(y1, y2) + pad < r.y || Math.min(y1, y2) - pad > r.y + r.height);
        }),
    };
    bd._tileRenderer = tr;
    const segLog = [];
    win.__eraser = {
        renderEraseSegment(ctx, x1, y1, x2, y2, w) {
            segLog.push({ tile: ctx._key, x1, y1, x2, y2, w });
        },
    };
    // 两段：一段沿 y=100 横穿，一段只在 a。
    // e(200,108) 与第一段的距离是 8：在 hw√2≈14.14 之内、但远于 hw/2=5，
    // 正是「padding 只用半个笔宽」会漏掉的那类瓦片。
    bd.batch_draw_init_start();
    bd.drawRafId = -1;
    bd.batch_draw_create_command('erase', 100, 100, 200, 100, '#000', 20);
    bd.batch_draw_create_command('erase', 10, 10, 30, 10, '#000', 20);
    bd.drawRafId = null;
    bd.batch_draw_handle_flush();
    const hw = 10;
    const touched = (t, x1, y1, x2, y2) => eraser_points(x1, y1, x2, y2, hw)
        .some(([px, py]) => dist_to_rect(px, py, t.rect) <= 0.51);
    const missing = tiles.filter((t) => t.key !== 'far' &&
        (touched(t, 100, 100, 200, 100) || touched(t, 10, 10, 30, 10)) &&
        !segLog.some((s) => s.tile === t.key));
    check('擦除路由：几何触到的每块瓦片都收到擦除段', missing.length === 0,
        `缺 ${missing.map((t) => t.key).join(',')}`);
    check('擦除路由：远处的瓦片被跳过（不白做光栅化）',
        !segLog.some((s) => s.tile === 'far'));
    check('擦除路由：段坐标按段下标正确回放（无错位）',
        segLog.every((s) => (s.x1 === 100 && s.x2 === 200) || (s.x1 === 10 && s.x2 === 30)) &&
        segLog.some((s) => s.x1 === 100) && segLog.some((s) => s.x1 === 10),
        JSON.stringify(segLog.slice(0, 3)));

    // 命令对象池：长笔画后数组有界，且下一条命令复用同一批对象
    bd.batch_draw_init_start();
    bd.drawRafId = -1;
    for (let i = 0; i < 400; i++) bd.batch_draw_create_command('draw', i, i, i + 1, i + 1, '#112233', 3);
    bd.drawRafId = null;
    bd.batch_draw_handle_flush();
    check('batch-draw 命令池：一场长笔画后数组有界（≤256）',
        bd.pendingCommands.length <= 256, `len=${bd.pendingCommands.length}`);
    const obj0 = bd.pendingCommands[0];
    bd.drawRafId = -1;
    bd.batch_draw_create_command('draw', 1, 2, 3, 4, '#112233', 3);
    bd.drawRafId = null;
    check('batch-draw 命令池：新命令复用已有对象', bd.pendingCommands[0] === obj0);
    eq('batch-draw 命令池：复用对象字段被完整覆盖',
        [obj0.fromX, obj0.fromY, obj0.toX, obj0.toY, obj0.originalLineWidth], [1, 2, 3, 4, 3]);
    bd.batch_draw_handle_end();

    // 每段实际宽度都进 _storedWidths（收笔烘焙与预览一致的前提）
    bd.batch_draw_init_start();
    bd.drawRafId = -1;
    for (let i = 0; i < 5; i++) bd.batch_draw_create_command('draw', i, 0, i + 1, 1, '#112233', 3);
    bd.drawRafId = null;
    bd.batch_draw_handle_flush();
    eq('batch-draw 每段宽度都记录（5 段）', bd._storedWidths.length, 5);
    bd.batch_draw_handle_end();
}

// ══════════════════════════════════════════════════════════════════════════
// 4. stroke-renderer：Path2D / run 分段缓存、颜色顺序、单点笔画
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 4. stroke-renderer ===');
const Path2DCount = { n: 0 };
class RecordingPath2D {
    constructor() { this.ops = []; Path2DCount.n++; }
    moveTo(...a) { this.ops.push(['moveTo', ...a]); }
    lineTo(...a) { this.ops.push(['lineTo', ...a]); }
    quadraticCurveTo(...a) { this.ops.push(['quadraticCurveTo', ...a]); }
    arc(...a) { this.ops.push(['arc', ...a]); }
    ellipse(...a) { this.ops.push(['ellipse', ...a]); }
    rect(...a) { this.ops.push(['rect', ...a]); }
}
globalThis.Path2D = RecordingPath2D;

function make_stroke_ctx() {
    const rec = { strokes: [], fills: [], erases: [], ops: [] };
    const state = {
        strokeStyle: '#000000', fillStyle: '#000000', lineWidth: 1,
        lineCap: 'butt', lineJoin: 'miter', globalCompositeOperation: 'source-over',
    };
    const ctx = {};
    for (const key of Object.keys(state)) {
        Object.defineProperty(ctx, key, { get: () => state[key], set: (v) => { state[key] = v; } });
    }
    ctx.beginPath = () => {};
    ctx.moveTo = (...a) => rec.ops.push(['moveTo', ...a]);
    ctx.lineTo = (...a) => rec.ops.push(['lineTo', ...a]);
    ctx.quadraticCurveTo = (...a) => rec.ops.push(['quadraticCurveTo', ...a]);
    ctx.stroke = (p) => rec.strokes.push({
        style: state.strokeStyle, width: state.lineWidth,
        gco: state.globalCompositeOperation, ops: p ? p.ops : null,
    });
    ctx.fill = (p) => rec.fills.push({
        style: state.fillStyle, gco: state.globalCompositeOperation, ops: p ? p.ops : null,
    });
    return { ctx, rec };
}
const make_pts = (n, x0 = 0, y0 = 0) => Array.from({ length: n }, (_, i) => ({
    fromX: x0 + i * 3, fromY: y0 + (i % 4), toX: x0 + i * 3 + 2, toY: y0 + ((i + 2) % 4),
}));

{
    const strokeMod = await imp('modules/canvas/stroke-renderer.js');
    const render = strokeMod.renderStrokesToContext;
    const win = { DRAW_CONFIG: { penColor: '#000000', penWidth: 3, penEffectMode: 'off' }, batchDrawManager: { ellipseMode: false } };
    const prevWindow = globalThis.window;
    globalThis.window = win;

    // 常量宽笔画：同一笔重复渲染只建一次 Path2D
    {
        Path2DCount.n = 0;
        const st = { type: 'draw', color: '#111111', lineWidth: 3, points: make_pts(6) };
        const { ctx } = make_stroke_ctx();
        await settle('render constant #1', render(ctx, [st]));
        const afterFirst = Path2DCount.n;
        await settle('render constant #2', render(ctx, [st]));
        eq('stroke-renderer 常量笔：首次建 1 条 Path2D', afterFirst, 1);
        eq('stroke-renderer 常量笔：重复渲染复用缓存', Path2DCount.n, afterFirst);
        st.points[0] = { ...st.points[0] };
        await settle('render constant #3', render(ctx, [st]));
        eq('stroke-renderer 常量笔：首点对象被替换后重建', Path2DCount.n, afterFirst + 1);
        strokeMod.invalidate_stroke_path_cache();
        await settle('render constant #4', render(ctx, [st]));
        eq('stroke-renderer 常量笔：几何缓存作废入口调用后重建', Path2DCount.n, afterFirst + 2);

        // 单点笔画必须真的画出一个点（不能因 points<2 被丢弃）
        Path2DCount.n = 0;
        const dot = { type: 'draw', color: '#111111', lineWidth: 3, points: [{ fromX: 5, fromY: 5, toX: 5, toY: 5 }] };
        const { ctx: dctx, rec: drec } = make_stroke_ctx();
        await settle('render single point', render(dctx, [dot]));
        eq('stroke-renderer 单点笔画：提交一次 stroke', drec.strokes.length, 1);
        eq('stroke-renderer 单点笔画：路径含 moveTo+lineTo 同点',
            JSON.stringify(drec.strokes[0].ops), JSON.stringify([['moveTo', 5, 5], ['lineTo', 5, 5]]));
    }

    // 变宽笔画：run 数与宽度序列；重复渲染零重分段
    {
        Path2DCount.n = 0;
        const widths = [];
        for (let i = 0; i < 160; i++) widths.push(3 + Math.floor(i / 10) * 0.6);
        const st = { type: 'draw', color: '#222222', lineWidth: 3, points: make_pts(160), storedWidths: widths.slice() };
        const { ctx, rec } = make_stroke_ctx();
        await settle('render variable #1', render(ctx, [st]));
        const runs = rec.strokes.map((s) => s.width);
        eq('stroke-renderer 变宽笔：每 10 点一段 → 16 段 run', runs.length, 16);
        eq('stroke-renderer 变宽笔：run 宽度序列', runs[0] + ',' + runs[15], '3,12');
        const afterFirst = Path2DCount.n;
        await settle('render variable #2', render(ctx, [st]));
        eq('stroke-renderer 变宽笔：重复渲染零重建', Path2DCount.n, afterFirst);
        st.storedWidths = widths.slice();
        await settle('render variable #3', render(ctx, [st]));
        eq('stroke-renderer 变宽笔：宽度数组被替换后重分段', Path2DCount.n, afterFirst + 16);
    }

    // storedWidths 优先于 variableWidths（逐点）
    {
        const st = {
            type: 'draw', color: '#333333', lineWidth: 5,
            points: make_pts(4),
            storedWidths: [1, 2, 3, 4],
            variableWidths: [9, 9, 9, 9],
        };
        const { ctx, rec } = make_stroke_ctx();
        await settle('render precedence', render(ctx, [st]));
        eq('stroke-renderer 宽度优先级：storedWidths 逐点优先',
            rec.strokes.map((s) => s.width).join(','), '1,2,3,4');
    }

    // 颜色切换：每次 stroke() 时的 strokeStyle 必须是该笔自己的颜色
    {
        const strokes = [
            { type: 'draw', color: '#aa0000', lineWidth: 3, points: make_pts(3) },
            { type: 'draw', color: '#00bb00', lineWidth: 3, points: make_pts(3, 50) },
            { type: 'draw', color: '#aa0000', lineWidth: 3, points: make_pts(3, 100) },
        ];
        const { ctx, rec } = make_stroke_ctx();
        await settle('render colors', render(ctx, strokes));
        eq('stroke-renderer 颜色切换：每次 stroke 用对应颜色',
            rec.strokes.map((s) => s.style).join(','), '#aa0000,#00bb00,#aa0000');
    }

    // 擦除：destination-out、黑填充，结束后恢复 source-over
    {
        const { ctx, rec } = make_stroke_ctx();
        win.__eraser = {
            renderEraseStroke(c) { rec.erases.push(c.globalCompositeOperation); },
            renderEraseSegment() {},
        };
        const strokes = [
            { type: 'draw', color: '#123456', lineWidth: 3, points: make_pts(3) },
            { type: 'erase', eraserSize: 12, points: make_pts(3), storedWidths: [12, 12, 12] },
        ];
        await settle('render erase', render(ctx, strokes));
        eq('stroke-renderer 擦除：以 destination-out 执行', rec.erases.join(','), 'destination-out');
        eq('stroke-renderer 擦除后恢复 source-over', ctx.globalCompositeOperation, 'source-over');
        delete win.__eraser;
    }

    // pen effect：经 penManager 渲染细分笔，而不是再走一遍普通路径
    {
        win.DRAW_CONFIG.penEffectMode = 'full';
        const calls = [];
        const penManager = {
            build_tessellated_stroke(stroke, mode) { calls.push(['build', mode]); return { segments: [], color: stroke.color, id: 1 }; },
            render_tessellated_stroke(c, ts, ratio) { calls.push(['render', ratio]); },
        };
        const { ctx, rec } = make_stroke_ctx();
        await settle('render pen effect', render(ctx, [
            { type: 'draw', color: '#654321', lineWidth: 3, points: make_pts(3) },
        ], { penManager }));
        eq('stroke-renderer 笔锋：交给 penManager 且 scaleRatio=1',
            JSON.stringify(calls), JSON.stringify([['build', 'full'], ['render', 1]]));
        eq('stroke-renderer 笔锋：普通路径不再重复绘制', rec.strokes.length, 0);
        win.DRAW_CONFIG.penEffectMode = 'off';
    }

    // 病态笔画（每点换宽）：run 数 > _RUN_PATH_KEEP_MAX 也只影响缓存，不影响正确性
    {
        const widths = Array.from({ length: 80 }, (_, i) => 2 + (i % 2));
        const st = { type: 'draw', color: '#444444', lineWidth: 3, points: make_pts(80), storedWidths: widths };
        const r1 = make_stroke_ctx();
        await settle('render pathological #1', render(r1.ctx, [st]));
        const r2 = make_stroke_ctx();
        await settle('render pathological #2', render(r2.ctx, [st]));
        eq('stroke-renderer 病态笔画：两次渲染的宽度序列完全一致',
            r1.rec.strokes.map((s) => s.width).join(','), r2.rec.strokes.map((s) => s.width).join(','));
    }

    globalThis.window = prevWindow;
}

// ══════════════════════════════════════════════════════════════════════════
// 5. TileRenderer：网格 / DPR 调度 / 底图缓存 / 画布池 / 销毁闩锁
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 5. TileRenderer ===');
function make_tile_env({ canvasW = 1200, canvasH = 900, config = {} } = {}) {
    const c = {
        reallocs: 0, creates: 0, render_calls: 0, renders: [], drawImages: 0,
        rafId: 0, timerId: 0,
    };
    const rafs = new Map();
    const timers = new Map();
    const clock = { now: 1000 };
    const hist = [];
    const win = {
        devicePixelRatio: 2,
        state: { strokeHistory: hist, baseImageObj: null, baseImageLoadId: 0 },
        DRAW_CONFIG: {
            canvasW, canvasH,
            baseDpr: 2, dprLimit: 2, dpr: 2,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penColor: '#000000', penWidth: 3,
            ...config,
        },
    };
    class FakeQuadTree {
        constructor(boundary) { this.boundary = boundary; this.items = []; }
        build(strokes) { this.items = strokes.slice(); }
        insert(s) { this.items.push(s); }
        query(rect) {
            return new Set(this.items.filter((s) => {
                const b = s.bounds;
                if (!b) return true;
                return !(b.maxX < rect.x || b.minX > rect.x + rect.width ||
                    b.maxY < rect.y || b.minY > rect.y + rect.height);
            }));
        }
    }
    win.StrokeQuadTree = FakeQuadTree;
    const doc = {
        createElement(tag) {
            if (tag === 'canvas') { c.creates++; return make_tile_canvas(c).canvas; }
            return { style: {}, className: '', appendChild() {}, removeChild() {} };
        },
    };
    const sandbox = make_sandbox(win, {
        document: doc,
        performance: { now: () => clock.now },
        requestAnimationFrame: (fn) => { rafs.set(++c.rafId, fn); return c.rafId; },
        cancelAnimationFrame: (id) => { rafs.delete(id); },
        setTimeout: (fn) => { timers.set(++c.timerId, fn); return c.timerId; },
        clearTimeout: (id) => { timers.delete(id); },
    });
    sandbox.requestIdleCallback = undefined;
    run_src(sandbox, 'modules/canvas/resolution-controller.js');
    run_src(sandbox, 'modules/canvas/tile-renderer.js');
    win.main_render_strokes_to_context = (ctx, strokes) => {
        c.render_calls++;
        c.renders.push({ ctx, strokes: strokes.slice() });
    };
    win.main_reset_context_state = () => {};
    const pump_raf = (limit = 200) => {
        let n = 0;
        while (rafs.size && n++ < limit) {
            const [id, fn] = rafs.entries().next().value;
            rafs.delete(id);
            fn();
        }
    };
    const run_timers = (limit = 50) => {
        let n = 0;
        while (timers.size && n++ < limit) {
            const [id, fn] = timers.entries().next().value;
            timers.delete(id);
            fn();
        }
    };
    return { c, win, sandbox, rafs, timers, clock, hist, pump_raf, run_timers };
}
function make_tile_canvas(c) {
    const rec = { w: 0, h: 0, clears: 0, drawImages: 0, transforms: [], sizeWrites: 0 };
    const ctx = {
        imageSmoothingEnabled: false, lineCap: 'butt', lineJoin: 'miter',
        setTransform(a, b, cc, d, e, f) { rec.transforms.push([a, d, e, f]); },
        save() {}, restore() {},
        clearRect() { rec.clears++; },
        drawImage() { rec.drawImages++; c.drawImages++; },
        beginPath() {}, rect() {}, clip() {}, stroke() {}, fill() {},
    };
    const canvas = {
        __rec: rec,
        style: {}, className: '', parentNode: null,
        // destroy() 通过 el.remove() 清空 DOM：必须真的从父节点摘掉自己，
        // 否则 wrapper.children 永远不收敛（同一实例复用路径的闩锁断言）。
        remove() {
            const p = this.parentNode;
            if (p?.removeChild) p.removeChild(this);
            else this.parentNode = null;
        },
        get width() { return rec.w; },
        set width(v) { rec.sizeWrites++; v = Math.max(0, Math.floor(Number(v) || 0)); if (v !== rec.w) { rec.w = v; c.reallocs++; } },
        get height() { return rec.h; },
        set height(v) { rec.sizeWrites++; v = Math.max(0, Math.floor(Number(v) || 0)); if (v !== rec.h) { rec.h = v; c.reallocs++; } },
        getContext() { return ctx; },
    };
    rec.canvas = canvas;
    return { canvas, rec, ctx };
}
function make_wrapper() {
    return {
        children: [],
        appendChild(el) { el.parentNode = this; this.children.push(el); return el; },
        removeChild(el) {
            const i = this.children.indexOf(el);
            if (i >= 0) this.children.splice(i, 1);
            el.parentNode = null;
        },
        querySelectorAll(sel) {
            return sel === '.canvas-tile' ? this.children.filter((e) => e.className === 'canvas-tile') : [];
        },
    };
}
{
    const env = make_tile_env();
    const { win, c, pump_raf, rafs, timers, run_timers, clock, hist } = env;
    const TR = win.TileRenderer;
    const wrapper = make_wrapper();
    const vr = { x: 0, y: 0, width: 512, height: 512 };
    const tr = new TR({ canvasW: 1200, canvasH: 900, strokeHistoryRef: hist, getVisibleRect: () => vr, skipBaseCache: true });
    tr.init_tiles(wrapper, 1);

    eq('tile-renderer 网格：3×2 块', wrapper.children.length, 6);
    eq('tile-renderer 边缘块宽 = 画布宽 % 512', tr._tileMap.get('2_0').rect.width, 176);
    eq('tile-renderer 边缘块高 = 画布高 % 512', tr._tileMap.get('0_1').rect.height, 388);
    eq('tile-renderer 可见块立即升到目标 DPR', tr._tileMap.get('0_0').dpr, 2);
    eq('tile-renderer 不可见块保持 1x（不预分配显存）', tr._tileMap.get('1_0').dpr, 1);
    eq('tile-renderer init 后全网格标脏', tr.dirty.size, 6);

    vr.x = 511; vr.y = 511; vr.width = 2; vr.height = 2;
    eq('tile-renderer 可见键：跨边界矩形覆盖 4 块',
        [...tr.get_visible_keys()].sort().join(','), '0_0,0_1,1_0,1_1');
    vr.x = -100; vr.y = -100; vr.width = 50; vr.height = 50;
    eq('tile-renderer 可见键：完全在画布左上方之外为空', tr.get_visible_keys().size, 0);
    vr.x = 5000; vr.y = 5000; vr.width = 10; vr.height = 10;
    eq('tile-renderer 可见键：完全在画布外为空', tr.get_visible_keys().size, 0);
    vr.x = 0; vr.y = 0; vr.width = 512; vr.height = 512;

    // 段命中集合 = 暴力包围盒遍历
    const brute = (x1, y1, x2, y2, pad) => {
        const minX = Math.min(x1, x2) - pad, maxX = Math.max(x1, x2) + pad;
        const minY = Math.min(y1, y2) - pad, maxY = Math.max(y1, y2) + pad;
        return tr.tileInfos.filter((t) => {
            const r = t.rect;
            return !(maxX < r.x || minX > r.x + r.width || maxY < r.y || minY > r.y + r.height);
        }).map((t) => t.key).sort();
    };
    const got = tr.infos_for_segment(400, 300, 900, 700, 10).map((t) => t.key).sort();
    eq('tile-renderer infos_for_segment = 暴力遍历', got.join(','), brute(400, 300, 900, 700, 10).join(','));

    // resize_grid：保留同矩形块，裁剪块重分配，越界块移除并清底图缓存
    const t00 = tr._tileMap.get('0_0');
    const t10 = tr._tileMap.get('1_0');
    const t20 = tr._tileMap.get('2_0');
    const w10 = t10.canvas.width;
    const writes00 = t00.canvas.__rec.sizeWrites;
    tr._baseCaches.set('2_0', { canvas: { width: 1, height: 1 }, ctx: {}, dpr: 1, loadId: 0 });
    tr.set_canvas_size(1000, 900);
    tr.resize_grid(wrapper);
    check('tile-renderer resize_grid：同矩形块原样保留（同一对象）', tr._tileMap.get('0_0') === t00);
    eq('tile-renderer resize_grid：同矩形块不重写画布尺寸', t00.canvas.__rec.sizeWrites, writes00);
    check('tile-renderer resize_grid：裁剪块保留对象但重分配画布',
        tr._tileMap.get('1_0') === t10 && t10.canvas.width !== w10 && t10.rect.width === 488,
        `w ${w10} -> ${t10.canvas.width}`);
    check('tile-renderer resize_grid：裁剪块标脏', tr.dirty.has('1_0'));
    check('tile-renderer resize_grid：越界块从表与 DOM 移除',
        !tr._tileMap.has('2_0') && !wrapper.children.includes(t20.canvas) && wrapper.children.length === 4);
    check('tile-renderer resize_grid：越界块的底图缓存一并清掉', !tr._baseCaches.has('2_0'));

    tr.set_canvas_size(1200, 900);
    tr.resize_grid(wrapper);
    check('tile-renderer resize_grid：画布变回后重新生成边缘块',
        tr._tileMap.has('2_0') && tr._tileMap.get('1_0').rect.width === 512);

    // 快照池 / 离屏池：上限与显式释放
    const snaps = [0, 1, 2, 3].map(() => tr._acquire_snapshot(10, 10));
    for (const s of snaps) tr._release_snapshot(s);
    eq('tile-renderer 快照池：数量上限 3', tr._snapshotPool.length, 3);
    eq('tile-renderer 快照池：被淘汰的画布显式释放 backing store', snaps[0].width, 0);
    // 用真实 mock 画布填离屏池（只有排队重建时池才被保留）
    const mk = () => { const x = make_tile_canvas(c); x.canvas.width = 32; x.canvas.height = 32; return x.canvas; };
    const o0 = mk();
    tr._release_offscreen(o0);
    eq('tile-renderer 离屏池：底层入池', tr._offscreen_pool.length, 1);
    tr._release_speculative_pools();
    eq('tile-renderer 离屏池：无排队工作时投机池已归还', tr._offscreen_pool.length, 0);
    eq('tile-renderer 离屏池：归还即释放 backing store', o0.width, 0);
    tr._rebuildQueue = [tr.tileInfos[0]];
    const o1 = mk(), o2 = mk(), o3 = mk();
    tr._release_offscreen(o1);
    tr._release_offscreen(o2);
    tr._release_offscreen(o3);
    eq('tile-renderer 离屏池：数量上限 2', tr._offscreen_pool.length, 2);
    eq('tile-renderer 离屏池：被淘汰的画布显式释放 backing store', o1.width, 0);
    tr._rebuildQueue = null;
    tr._release_speculative_pools();
    eq('tile-renderer 离屏池：空闲后归还', tr._offscreen_pool.length, 0);

    // DPR 调度：交互期冻结、定时重试，结束后才排 rAF
    // （scale=2：baseDpr 恒等于显示 DPR 2，目标 4 只能靠缩放得到）
    win.ResolutionController._lastInteractionAt = clock.now;
    tr.update_visible_tile_dpr(2, false, true);
    eq('tile-renderer 交互期：不排 rAF 重建', rafs.size, 0);
    check('tile-renderer 交互期：改为定时重试', timers.size >= 1);
    clock.now += 1000;   // 手势保持期过去
    run_timers();
    check('tile-renderer 定时器到点后补排 rAF', rafs.size >= 1);
    pump_raf();
    eq('tile-renderer 重建后可见块达到目标 DPR', tr._tileMap.get('0_0').dpr, 4);
    eq('tile-renderer 重建不波及不可见块', tr._tileMap.get('2_1').dpr, 1);

    // force 绕过交互冻结
    win.ResolutionController._lastInteractionAt = clock.now;
    tr.update_visible_tile_dpr(1, true, true);
    check('tile-renderer force：交互期也立即排 rAF', rafs.size >= 1);
    pump_raf();

    // 销毁闩锁：destroy 置位，init_tiles 复位（复用同一实例的主画布路径）
    tr.destroy();
    check('tile-renderer destroy：闩锁置位且 DOM 清空', tr._destroyed === true && wrapper.children.length === 0);
    tr.init_tiles(wrapper, 1);
    check('tile-renderer init_tiles：复位销毁闩锁并重建网格',
        tr._destroyed === false && wrapper.children.length === 6);
}
{
    // 底图缓存：同代次零重绘、换代重建、invalidate 后必须失效、按块 dpr 补建
    const env = make_tile_env();
    const { win, c } = env;
    const TR = win.TileRenderer;
    const wrapper = make_wrapper();
    const vr = { x: 0, y: 0, width: 512, height: 512 };
    win.state.baseImageObj = { width: 300, height: 200 };
    win.state.baseImageLoadId = 7;
    const tr = new TR({ canvasW: 600, canvasH: 400, strokeHistoryRef: env.hist, getVisibleRect: () => vr, skipBaseCache: false });
    tr.init_tiles(wrapper, 1);
    const draws = () => c.drawImages;
    tr._update_base_cache();
    const d1 = draws();
    check('tile-renderer 底图缓存：首次全表建缓存', d1 > 0, `draws=${d1}`);
    tr._update_base_cache();
    eq('tile-renderer 底图缓存：同代次零重绘', draws(), d1);
    win.state.baseImageLoadId = 8;
    tr._update_base_cache();
    check('tile-renderer 底图缓存：底图换代后重建', draws() > d1);
    const d2 = draws();
    tr.invalidate_base_cache();
    tr._update_base_cache();
    check('tile-renderer 底图缓存：invalidate 后即使 loadId 不变也必须重建', draws() > d2,
        `${d2} -> ${draws()}`);
    const info = tr.tileInfos[0];
    const entry = tr._ensure_base_cache(info, info.dpr);
    const before = entry.canvas.__rec.drawImages;
    tr._ensure_base_cache(info, info.dpr + 1);
    eq('tile-renderer 底图缓存：块 dpr 变化时按块补建', entry.canvas.__rec.drawImages, before + 1);

    // 保留口径（2026-12）：只缓存近期**确定**会读的块（可见/脏/队列）。
    // 投机块必须丢弃；冷回访走重建而不是命中一份过度生长的缓存。
    tr.dirty.clear();
    tr._update_base_cache();          // 可见集 = {0_0}
    check('tile-renderer 底图缓存：近期块保留', tr._baseCaches.has('0_0'));
    check('tile-renderer 底图缓存：投机块已丢弃', !tr._baseCaches.has('1_0'));
    const dCold = draws();
    vr.x = 512;                       // 1_0 进入视野
    tr.get_visible_keys();            // 真实可见性扫描刷新近期集合
    tr._update_base_cache();
    check('tile-renderer 底图缓存：切走后旧可见块也被丢弃', !tr._baseCaches.has('0_0'));
    check('tile-renderer 底图缓存：冷回访重建（不是命中旧缓存）', draws() > dCold,
        `${dCold} -> ${draws()}`);
}
{
    // add_stroke：单块直绘、多块离屏复用、超面积回退逐块
    const env = make_tile_env();
    const { win, c } = env;
    const TR = win.TileRenderer;
    const wrapper = make_wrapper();
    const vr = { x: 0, y: 0, width: 1200, height: 900 };
    const tr = new TR({ canvasW: 1200, canvasH: 900, strokeHistoryRef: env.hist, getVisibleRect: () => vr, skipBaseCache: true });
    tr.init_tiles(wrapper, 1);

    const mk_stroke = (minX, minY, maxX, maxY) => ({
        type: 'draw', color: '#111111', lineWidth: 3,
        points: [{ fromX: minX, fromY: minY, toX: maxX, toY: maxY }],
        bounds: { minX, minY, maxX, maxY },
    });
    const s1 = mk_stroke(10, 10, 100, 100);
    env.hist.push(s1);
    const calls0 = c.render_calls;
    tr.add_stroke(s1);
    eq('tile-renderer add_stroke：单块只渲染一次', c.render_calls - calls0, 1);
    const info00 = tr._tileMap.get('0_0');
    eq('tile-renderer add_stroke：单块变换 = dpr + 瓦片原点',
        JSON.stringify(info00.canvas.__rec.transforms.at(-1)),
        JSON.stringify([info00.dpr, info00.dpr, -info00.rect.x * info00.dpr, -info00.rect.y * info00.dpr]));

    const s2 = mk_stroke(400, 100, 700, 200); // 跨 0_0 与 1_0
    env.hist.push(s2);
    const creates0 = c.creates;
    tr.add_stroke(s2);
    eq('tile-renderer add_stroke：多块预渲染新建一张离屏画布', c.creates - creates0, 1);
    eq('tile-renderer add_stroke：空闲时离屏画布当场归还（不投机保留）',
        tr._offscreen_pool.length, 0);
    // 只有「确定的下一轮重建」在跑时才允许池化复用
    tr._rebuildQueue = [tr.tileInfos[0]];
    const createsR = c.creates;
    tr.add_stroke(s2);
    eq('tile-renderer 有排队重建：离屏画布入池', tr._offscreen_pool.length, 1);
    const pooled = tr._offscreen_pool[0];
    const clears0 = pooled.__rec.clears;
    tr.add_stroke(s2);
    eq('tile-renderer 有排队重建：同尺寸离屏画布复用（不新建）', c.creates - createsR, 1);
    eq('tile-renderer 有排队重建：复用前清空上一笔像素', pooled.__rec.clears - clears0, 1);
    tr._rebuildQueue = null;
    tr._release_speculative_pools();
    eq('tile-renderer 空闲后投机池全部归还', tr._offscreen_pool.length + tr._snapshotPool.length, 0);

    // 超面积：整笔离屏超过 16M 像素 → 逐瓦片
    tr.set_canvas_size(4000, 4000);
    vr.width = 4000; vr.height = 4000;
    tr.resize_grid(wrapper);
    const big = mk_stroke(0, 0, 4000, 4000);
    env.hist.push(big);
    const creates1 = c.creates;
    const calls1 = c.render_calls;
    tr.add_stroke(big);
    eq('tile-renderer add_stroke：超面积不回退分配巨型离屏画布', c.creates - creates1, 0);
    eq('tile-renderer add_stroke：超面积逐块直绘（8×8 块）', c.render_calls - calls1, 64);
}
{
    // 清空重画：destroy + init_tiles 复用同一实例后，旧四叉树仍在。
    // add_stroke 会插进旧树并"同步版本号"，下次重建就命中旧树 → 旧笔画复活。
    const env = make_tile_env();
    const { win, c, hist, pump_raf } = env;
    const TR = win.TileRenderer;
    const wrapper = make_wrapper();
    const vr = { x: 0, y: 0, width: 1200, height: 900 };
    const tr = new TR({ canvasW: 1200, canvasH: 900, strokeHistoryRef: hist, getVisibleRect: () => vr, skipBaseCache: true });
    const mk = (id, x) => ({
        id, type: 'draw', color: '#111111', lineWidth: 3,
        points: [{ fromX: x, fromY: 10, toX: x + 10, toY: 12 }],
        bounds: { minX: x, minY: 10, maxX: x + 10, maxY: 12 },
    });
    const oldStroke = mk('old', 20);
    hist.push(oldStroke);
    tr.init_tiles(wrapper, 1);
    tr._build_quadtree();
    check('tile-renderer 生命周期：旧文档四叉树已建立', tr._quadtree != null && tr._quadtree.query({ x: 0, y: 0, width: 100, height: 100 }).has(oldStroke));

    // 清空画布（ClearCommand 已清空 history）→ destroy + init_tiles 复用实例
    hist.length = 0;
    tr.destroy();
    tr.init_tiles(wrapper, 1);

    const newStroke = mk('new', 40);
    hist.push(newStroke);
    tr.add_stroke(newStroke);
    c.renders.length = 0;
    tr.mark_all();
    tr.rebuild_all();
    const resurrected = c.renders.some((r) => r.strokes.includes(oldStroke));
    check('tile-renderer 生命周期：清空重画后旧笔画不复活', !resurrected,
        `renders=${c.renders.map((r) => r.strokes.map((s) => s.id).join('+')).join('|')}`);
    check('tile-renderer 生命周期：新笔画正常渲染',
        c.renders.some((r) => r.strokes.includes(newStroke)));
    pump_raf();
}
{
    // 粗笔的实际笔宽来自 storedWidths/variableWidths（压力可到 lineWidth × 1.1），
    // 命中瓦片的 padding 必须按**实际最大笔宽**算，否则跨越瓦片边界的那半边
    // 会被漏掉（单块路径没有 clip，直接画进错误的瓦片然后被画布边界裁掉）。
    const env = make_tile_env();
    const { win, c } = env;
    const TR = win.TileRenderer;
    const wrapper = make_wrapper();
    const vr = { x: 0, y: 0, width: 1200, height: 900 };
    const tr = new TR({ canvasW: 1200, canvasH: 900, strokeHistoryRef: env.hist, getVisibleRect: () => vr, skipBaseCache: true });
    tr.init_tiles(wrapper, 1);
    const stroke = {
        type: 'draw', color: '#111111', lineWidth: 3,
        points: [
            { fromX: 500, fromY: 200, toX: 502, toY: 200 },
            { fromX: 502, fromY: 200, toX: 505, toY: 200 },
        ],
        storedWidths: [30, 30],
        bounds: { minX: 500, minY: 200, maxX: 505, maxY: 200 },
    };
    env.hist.push(stroke);
    tr.add_stroke(stroke);
    const tile00 = tr._tileMap.get('0_0');
    const tile10 = tr._tileMap.get('1_0');
    const touched = (tile) =>
        c.renders.some((r) => r.ctx === tile.ctx) || tile.canvas.__rec.drawImages > 0;
    check('tile-renderer add_stroke：按实际最大笔宽命中相邻瓦片（0_0）', touched(tile00));
    check('tile-renderer add_stroke：按实际最大笔宽命中相邻瓦片（1_0）', touched(tile10),
        `width=${stroke.lineWidth} stored=${stroke.storedWidths[0]}`);
}

// ══════════════════════════════════════════════════════════════════════════
// 5b. TileRenderer：硬预算回收顺序与异常倍率的物理钳制
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 5b. TileRenderer 硬预算 / 物理钳制 ===');
{
    const env = make_tile_env({ canvasW: 2048, canvasH: 2048 });
    const { win } = env;
    const TR = win.TileRenderer;
    const wrapper = make_wrapper();
    const vr = { x: 0, y: 0, width: 1024, height: 1024 };
    win.state.baseImageObj = { width: 100, height: 100 };
    win.state.baseImageLoadId = 1;
    const tr = new TR({
        canvasW: 2048, canvasH: 2048, strokeHistoryRef: env.hist,
        getVisibleRect: () => vr, skipBaseCache: false,
        maxBytes: 1024 * 1024 * 1024,
    });
    tr.init_tiles(wrapper, 1);
    tr._update_base_cache();
    const retained = () => {
        let n = 0;
        const add = (c) => { if (c && c.width > 0 && c.height > 0) n += c.width * c.height * 4; };
        for (const i of tr.tileInfos) add(i.canvas);
        for (const e of tr._baseCaches.values()) add(e?.canvas);
        for (const c of tr._snapshotPool) add(c);
        for (const c of tr._offscreen_pool) add(c);
        add(tr._diag_probe);
        return n + tr._inflightSnapshotBytes + tr._inflightOffscreenBytes;
    };
    eq('tile-renderer estimate_bytes = 实际保留画布之和', tr.estimate_bytes(), retained());
    const baseBefore = tr._baseCaches.size;
    const sizesBefore = JSON.stringify(tr.tileInfos.filter((i) => i.canvas).map((i) => i.key + ':' + i.canvas.width));
    tr.set_byte_budget(tr.estimate_bytes() - 1);
    check('tile-renderer 超预算先丢底图缓存', tr._baseCaches.size < baseBefore,
        `${baseBefore} -> ${tr._baseCaches.size}`);
    eq('tile-renderer 丢缓存阶段不动瓦片',
        JSON.stringify(tr.tileInfos.filter((i) => i.canvas).map((i) => i.key + ':' + i.canvas.width)),
        sizesBefore);
    tr.reclaim_to(0, { all: true });
    eq('tile-renderer reclaim_to(0, all) 零常驻', tr.estimate_bytes(), 0);
    tr.destroy();

    // 异常倍率（可导入的 dprLimit / 高压模式叠加）必须被物理上限钳制，
    // 而不是分配一张 Chromium 只会涂黑的超大画布。
    const env2 = make_tile_env({ canvasW: 1024, canvasH: 1024 });
    const tr2 = new env2.win.TileRenderer({
        canvasW: 1024, canvasH: 1024, strokeHistoryRef: env2.hist,
        getVisibleRect: () => ({ x: 0, y: 0, width: 512, height: 512 }),
        skipBaseCache: true, lazyCanvasAlloc: true,
        maxBytes: 2 * 1024 * 1024 * 1024,
    });
    const wrapper2 = make_wrapper();
    tr2.init_tiles(wrapper2, 1);
    tr2.get_visible_keys();
    const info2 = tr2._tileMap.get('0_0');
    tr2._ensure_tile_canvas(info2, 500);
    check('tile-renderer 异常倍率被物理上限钳制',
        info2.canvas.width < 16384 && info2.canvas.height < 16384 &&
        info2.canvas.width * info2.canvas.height <= 268435456,
        `${info2.canvas.width}x${info2.canvas.height} dpr=${info2.dpr}`);
    eq('tile-renderer 非法倍率回落到 1x', tr2._safe_tile_dpr(info2.rect, NaN), 1);
    tr2.destroy();
}

// ══════════════════════════════════════════════════════════════════════════
// 6. PenTessellator：采样点数 / run 切分连续 / 缓存身份 / 配额重置
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 6. PenTessellator ===');
{
    class TessPath2D {
        constructor() { this.ops = []; }
        moveTo(...a) { this.ops.push(['moveTo', ...a]); }
        lineTo(...a) { this.ops.push(['lineTo', ...a]); }
    }
    const win = { DRAW_CONFIG: { penMinWidthRatio: 0.4 } };
    const sandbox = make_sandbox(win, { globals: { Path2D: TessPath2D } });
    run_src(sandbox, 'modules/canvas/pen_tessellator.js');
    const t = win.penTessellator;
    const make_ts = (widths) => ({
        color: '#123456',
        segments: widths.map((w, i) => ({ x1: i * 10, y1: i, x2: (i + 1) * 10, y2: i + 1, line_width: w })),
    });

    const ts = make_ts([5, 5, 5]);
    const data = t._build_sample_points(ts, 1);
    eq('pen-tessellator 采样点数 = 8×段数 + 5', data.length, (3 * 8 + 5) * 3);

    const runs = t._runs(make_ts([5, 5, 5]), 1);
    eq('pen-tessellator 恒宽笔只有 1 段 run', runs.length, 1);
    eq('pen-tessellator 单 run 从首采样点起', JSON.stringify(runs[0].path.ops[0]), JSON.stringify(['moveTo', data[0], data[1]]));

    const vary = make_ts([3, 4, 5, 6, 7, 8, 9, 10]);
    const rv = t._runs(vary, 1);
    check('pen-tessellator 变宽笔切成多段 run', rv.length > 1, `runs=${rv.length}`);
    let gaps = 0;
    for (let i = 1; i < rv.length; i++) {
        const prev = rv[i - 1].path.ops.at(-1);
        const cur = rv[i].path.ops[0];
        if (prev[1] !== cur[1] || prev[2] !== cur[2]) gaps++;
    }
    eq('pen-tessellator run 交界处连续（共用采样点，无缺口）', gaps, 0);
    const vdata = t._build_sample_points(vary, 1);
    const n = vdata.length / 3;
    eq('pen-tessellator run 覆盖到最后一个采样点',
        JSON.stringify(rv.at(-1).path.ops.at(-1).slice(1)),
        JSON.stringify([vdata[(n - 1) * 3], vdata[(n - 1) * 3 + 1]]));

    check('pen-tessellator runs 缓存命中（同一数组对象）', t._runs(vary, 1) === rv);

    // 配额：满后整体重置，而不是永久拒收
    t._MAX_CACHED_RUNS = 5;
    t.reset_runs_cache();
    const smallA = make_ts([5, 5, 5]);
    t._runs(smallA, 1);           // 1 段
    eq('pen-tessellator 配额计数：缓存 1 段', t._cachedRunCount, 1);
    const big = make_ts([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const bigRuns = t._runs(big, 1).length;
    eq('pen-tessellator 配额满后重置为新条目数（不永久拒收）', t._cachedRunCount, bigRuns);
    eq('pen-tessellator 配额重置后旧笔仍可正确重建', t._runs(smallA, 1).length, 1);

    // 渲染：每段 run 设一次 lineWidth 并 stroke 同一 Path2D
    const ctx = {
        lineWidth: 0, strokeStyle: '', lineCap: '', lineJoin: '', globalCompositeOperation: '',
        strokes: [],
        stroke(p) { this.strokes.push({ w: this.lineWidth, p }); },
    };
    t.reset_runs_cache();
    const renderTs = make_ts([3, 4, 5, 6, 7, 8]);
    t.tessellator_render_stroke(ctx, renderTs, 1);
    const renderRuns = t._runs(renderTs, 1);
    eq('pen-tessellator 渲染：每段 run 一次 stroke', ctx.strokes.length, renderRuns.length);
    eq('pen-tessellator 渲染：线宽按 run 设置',
        ctx.strokes.map((s) => s.w).join(','), renderRuns.map((r) => r.w).join(','));
    check('pen-tessellator 渲染：Path2D 与缓存段同一对象',
        ctx.strokes.every((s, i) => s.p === renderRuns[i].path));
}

// ══════════════════════════════════════════════════════════════════════════
// 7. Hybrid 文字层：开关关闭时的在途构建 / 生命周期 / 边界
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 7. Hybrid 文字层 ===');
function deferred() {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}
function make_hybrid_el(tag) {
    const el = {
        tagName: String(tag).toUpperCase(), className: '', textContent: '',
        parentNode: null, children: [], attrs: {},
        style: {
            _p: {},
            setProperty(k, v) { this._p[k] = String(v); },
            getPropertyValue(k) { return this._p[k] ?? ''; },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        insertBefore(c, ref) {
            c.parentNode = this;
            const i = ref ? this.children.indexOf(ref) : -1;
            if (i >= 0) this.children.splice(i, 0, c); else this.children.unshift(c);
            return c;
        },
        remove() {
            if (!this.parentNode) return;
            const i = this.parentNode.children.indexOf(this);
            if (i >= 0) this.parentNode.children.splice(i, 1);
            this.parentNode = null;
        },
    };
    return el;
}
{
    globalThis.document = globalThis.document || {};
    const prevCreate = globalThis.document.createElement;
    globalThis.document.createElement = make_hybrid_el;

    const { create_hybrid_pipeline } = await imp('modules/pdf/hybrid/pipeline.js');
    const stats = { constructed: 0, cancelled: 0 };
    let renderGate = null;
    class MockTextLayer {
        constructor(args) {
            stats.constructed++;
            this.args = args;
            this._cancelled = false;
        }
        async render() {
            for (const it of this.args.textContentSource?.items || []) {
                const span = make_hybrid_el('span');
                span.textContent = it.str;
                this.args.container.appendChild(span);
            }
            if (renderGate) await renderGate;
            if (this._cancelled) throw new Error('TextLayer task cancelled.');
        }
        cancel() { this._cancelled = true; stats.cancelled++; }
    }
    const find_containers = (root) => {
        const out = [];
        const walk = (nd) => {
            for (const c of nd.children || []) {
                if (c.className === 'doc-reader-hybrid-text') out.push(c);
                walk(c);
            }
        };
        walk(root);
        return out;
    };
    const make_items = (n) => Array.from({ length: n }, (_, i) => ({ str: 'x', transform: [1, 0, 0, 1, i, 0], width: 1, height: 10, fontName: 'F1' }));
    const make_text_stream = (items, hooks = {}) => {
        let sent = false, cancelled = false;
        const stream = new ReadableStream({
            async pull(ctl) {
                if (hooks.onPull) { hooks.onPull(); await hooks.pullGate; }
                if (cancelled) { try { ctl.close(); } catch (_) {} return; }
                if (sent) {
                    await new Promise((r) => setTimeout(r, 0));
                    if (!cancelled) ctl.close();
                    return;
                }
                sent = true;
                ctl.enqueue({ items, styles: { F1: {} }, lang: null });
            },
            cancel() { cancelled = true; hooks.onCancel?.(); },
        });
        return { stream, is_cancelled: () => cancelled };
    };
    const make_page = ({ baseW = 595, baseH = 842, stream_factory } = {}) => ({
        rotate: 0,
        getViewport({ scale = 1, rotation = 0 } = {}) {
            return {
                scale, rotation, width: baseW * scale, height: baseH * scale,
                rawDims: { pageWidth: baseW, pageHeight: baseH, pageX: 0, pageY: 0 },
            };
        },
        streamTextContent: () => (stream_factory
            ? stream_factory()
            : make_text_stream(make_items(10)).stream),
    });
    const make_page_data = (w = 800) => {
        const el = make_hybrid_el('div');
        el.style.width = w + 'px';
        return { page_element: el, render_mode: 'pdfjs', page_num: 1 };
    };
    const make_deps = (page, over = {}) => {
        const deps = {
            enabled: () => true,
            paused: () => false,
            modules: async () => ({ TextLayer: MockTextLayer }),
            get_folder: () => ({ pdfDoc: { getPage: async () => page } }),
            get_pdf_page: () => page,
            put_pdf_page: () => {},
            rotation: (p) => (p?.rotate | 0),
            css_width: (pd) => parseFloat(pd.page_element.style.width) || 0,
            page_element: (pd) => pd.page_element,
            acquire_canvas: () => make_hybrid_el('canvas'),
            release_canvas: () => {},
            is_open: () => true,
            pages: () => [],
            ...over,
        };
        return deps;
    };
    const reset = () => { stats.constructed = 0; stats.cancelled = 0; renderGate = null; };

    // 7.1 开关关闭时：在途构建必须立即回收（不能等文本流下一次落定）
    {
        reset();
        const pd = make_page_data();
        const started = deferred();
        const gate = deferred();
        const stream = () => make_text_stream(make_items(10), { onPull: started.resolve, pullGate: gate.promise }).stream;
        const deps = make_deps(make_page({ stream_factory: stream }));
        const pipe = create_hybrid_pipeline(deps);
        const p = pipe.render(0, pd);
        await settle('in-flight start', started.promise);
        eq('开关关闭前：在途构建已插入容器', find_containers(pd.page_element).length, 1);
        deps.enabled = () => false;
        await settle('yield render', pipe.render(0, pd));
        eq('开关关闭：在途构建的容器立即回收', find_containers(pd.page_element).length, 0);
        gate.resolve();
        await settle('in-flight completes', p);
        eq('开关关闭：在途构建结束后不残留', find_containers(pd.page_element).length, 0);
    }

    // 7.1b 开关关闭但没人再调用 render：在途构建也必须自己放弃提交
    {
        reset();
        const pd = make_page_data();
        const started = deferred();
        const gate = deferred();
        const stream = () => make_text_stream(make_items(10), { onPull: started.resolve, pullGate: gate.promise }).stream;
        const deps = make_deps(make_page({ stream_factory: stream }));
        const pipe = create_hybrid_pipeline(deps);
        const p = pipe.render(0, pd);
        await settle('in-flight start (no render)', started.promise);
        deps.enabled = () => false;
        gate.resolve();
        await settle('in-flight completes (no render)', p);
        eq('开关关闭且无人再 render：在途构建不提交', find_containers(pd.page_element).length, 0);
    }

    // 7.2 不同尺寸的并发构建：最终只允许一个容器
    {
        reset();
        const pd = make_page_data(800);
        const gate = deferred();
        renderGate = gate.promise;
        const deps = make_deps(make_page());
        const pipe = create_hybrid_pipeline(deps);
        const p1 = pipe.render(0, pd);
        pd.page_element.style.width = '900px';
        const p2 = pipe.render(0, pd);
        gate.resolve(); renderGate = null;
        await settle('concurrent resize', Promise.all([p1, p2]));
        eq('并发不同尺寸：只保留一个容器', find_containers(pd.page_element).length, 1);
        eq('并发不同尺寸：提交的是最新尺寸', pd.__hybrid.css_w, 900);
    }

    // 7.3 release 发生在 modules() 等待期间：不得再插入容器
    {
        reset();
        const pd = make_page_data();
        const gate = deferred();
        const deps = make_deps(make_page(), { modules: () => gate.promise });
        const pipe = create_hybrid_pipeline(deps);
        const p = pipe.render(0, pd);
        await settle('tick', new Promise((r) => setTimeout(r, 0)));
        pipe.release(pd);
        gate.resolve({ TextLayer: MockTextLayer });
        await settle('release during modules', p);
        eq('等待 modules 期间 release：不插容器', find_containers(pd.page_element).length, 0);
        check('等待 modules 期间 release：无 pending 残留', pd.__hybrid_pending == null);
    }

    // 7.4 TextLayer.render 拒绝：隔离为「没有选择层」
    {
        reset();
        const pd = make_page_data();
        const deps = make_deps(make_page(), {
            modules: async () => ({
                TextLayer: class {
                    constructor(a) { this.a = a; }
                    async render() { this.a.container.appendChild(make_hybrid_el('span')); throw new Error('render'); }
                    cancel() {}
                },
            }),
        });
        const pipe = create_hybrid_pipeline(deps);
        let res, thr = null;
        try { res = await settle('render rejects', pipe.render(0, pd)); } catch (e) { thr = e; }
        check('render 拒绝：不向旧路径抛出', thr === null && res === false, thr ? thr.message : String(res));
        eq('render 拒绝：容器已清理', find_containers(pd.page_element).length, 0);
        check('render 拒绝：无 hybrid 状态', !pd.__hybrid && pd.__hybrid_pending == null);
    }

    // 7.5 几何上限的精确边界（> 而不是 >=）
    {
        reset();
        // 800 × 12185.6 → viewport 高恰为 16384：必须放行
        {
            const pd = make_page_data(800);
            const deps = make_deps(make_page({ baseW: 595, baseH: 12185.6 }));
            const pipe = create_hybrid_pipeline(deps);
            await settle('exact side limit', pipe.render(0, pd));
            eq('几何边界：单边恰为 16384 允许', find_containers(pd.page_element).length, 1);
        }
        // 800 × 12185.7 → 超过 1px：拒绝
        {
            const pd = make_page_data(800);
            const before = stats.constructed;
            const deps = make_deps(make_page({ baseW: 595, baseH: 12185.7 }));
            const pipe = create_hybrid_pipeline(deps);
            await settle('over side limit', pipe.render(0, pd));
            eq('几何边界：单边超过 16384 拒绝', find_containers(pd.page_element).length, 0);
            eq('几何边界：拒绝时不构造 TextLayer', stats.constructed, before);
        }
        // 正方形页 16384×16384 → 面积恰等于上限：必须放行
        {
            const pd = make_page_data(16384);
            const deps = make_deps(make_page({ baseW: 595, baseH: 595 }));
            const pipe = create_hybrid_pipeline(deps);
            await settle('exact area limit', pipe.render(0, pd));
            eq('几何边界：面积恰等于上限允许', find_containers(pd.page_element).length, 1);
        }
    }

    // 7.6 非 pdfjs 渲染模式：完全不碰
    {
        reset();
        const pd = make_page_data();
        pd.render_mode = 'raster';
        const deps = make_deps(make_page());
        const pipe = create_hybrid_pipeline(deps);
        await settle('non pdfjs', pipe.render(0, pd));
        eq('非 pdfjs 页：不建选择层', find_containers(pd.page_element).length, 0);
        eq('非 pdfjs 页：不构造 TextLayer', stats.constructed, 0);
    }

    // 7.7 文本项上限的精确边界（> 而不是 >=）
    {
        reset();
        {
            const pd = make_page_data();
            const deps = make_deps(make_page({ stream_factory: () => make_text_stream(make_items(4000)).stream }));
            const pipe = create_hybrid_pipeline(deps);
            await settle('exact span limit', pipe.render(0, pd));
            eq('文本项上限：恰 4000 允许', find_containers(pd.page_element).length, 1);
        }
        {
            const pd = make_page_data();
            const text = make_text_stream(make_items(4001));
            const deps = make_deps(make_page({ stream_factory: () => text.stream }));
            const pipe = create_hybrid_pipeline(deps);
            await settle('over span limit', pipe.render(0, pd));
            eq('文本项上限：4001 拒绝', find_containers(pd.page_element).length, 0);
            check('文本项上限：超限流被取消', text.is_cancelled());
        }
    }

    // 7.8 close() 回收在途构建
    {
        reset();
        const pd = make_page_data();
        const started = deferred();
        const gate = deferred();
        const stream = () => make_text_stream(make_items(10), { onPull: started.resolve, pullGate: gate.promise }).stream;
        const deps = make_deps(make_page({ stream_factory: stream }));
        deps.pages = () => [pd];
        const pipe = create_hybrid_pipeline(deps);
        const p = pipe.render(0, pd);
        await settle('close in-flight start', started.promise);
        pipe.close();
        eq('close：同步摘掉在途构建容器', find_containers(pd.page_element).length, 0);
        gate.resolve();
        await settle('close in-flight completes', p);
        eq('close：在途构建结束后不提交', find_containers(pd.page_element).length, 0);
    }

    if (prevCreate === undefined) delete globalThis.document.createElement;
    else globalThis.document.createElement = prevCreate;
}

// ══════════════════════════════════════════════════════════════════════════
// 8. context-state：按 ctx 隔离的样式写入去重
// ══════════════════════════════════════════════════════════════════════════
console.log('\n=== 8. context-state ===');
{
    const { resetContextState, updateContextState } = await imp('modules/canvas/context-state.js');
    const make_ctx = () => {
        const writes = [];
        const st = {};
        const ctx = {};
        for (const key of ['strokeStyle', 'fillStyle', 'lineWidth', 'lineCap', 'lineJoin', 'globalCompositeOperation']) {
            Object.defineProperty(ctx, key, {
                get: () => st[key],
                set: (v) => { writes.push([key, v]); st[key] = v; },
            });
        }
        return { ctx, writes };
    };
    resetContextState();
    const A = make_ctx();
    updateContextState(A.ctx, { lineWidth: 3 });
    updateContextState(A.ctx, { lineWidth: 3 });
    eq('context-state 相同值只写一次', A.writes.length, 1);
    const B = make_ctx();
    updateContextState(B.ctx, { lineWidth: 3 });
    eq('context-state 缓存按 ctx 隔离（B 不被 A 的缓存跳过）', B.writes.length, 1);
    updateContextState(A.ctx, { lineCap: 'round' });
    eq('context-state 部分属性只写提及的键', A.writes.length, 2);
    eq('context-state 未提及的键不被写坏', A.ctx.lineWidth, 3);
    resetContextState();
    updateContextState(A.ctx, { lineWidth: 3 });
    eq('context-state 代次复位后重写', A.writes.length, 3);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;


