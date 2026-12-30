/**
 * 4k-overlay-probe.mjs —— 4K 视口下笔迹叠加层 / 批注重绘的**执行型**成本探针
 *
 * 用法：
 *   node tests/4k-overlay-probe.mjs            正常模式（对钉住的基线做预算断言 + 清晰度逐项对比）
 *   node tests/4k-overlay-probe.mjs --record   重新测量基线（只打印，不判定；改完代码别用）
 *
 * 与 overlay-zoom-probe.mjs 的分工：那份跑 800×600 的页面实例，4K 与 1080p
 * 的差别（覆盖层设备像素 = 视口面积 × DPR²、离屏快照尺寸、DPR 像素预算）
 * 在那里显现不出来。本探针把覆盖层视口固定为 4K，其余轨迹保持同一形状。
 *
 * 固定 4K 场景（全部确定性，与机器性能无关）：
 *   - 覆盖层视口 3840×2160（CSS px），显示 DPR 2 → overlay DPR 由**真实**
 *     ResolutionController.calc_overlay_dpr 计算（= 2；4K 像素预算上限 3）。
 *   - 12 帧缩放轨迹 [1,2,3,4,4,3,2,1,0.5,0.5,1,3]，每帧：
 *       invalidate_transform()（motion.js 的 _dr_apply_scale 每帧都这么调）
 *       → 3 笔预览（batch_draw_create_command × 4 段 → handle_flush → handle_end）
 *     外加 1 次平移（锚点矩形位移但**不**调 invalidate_transform），平移后再画 2 笔，
 *     验证「清除时失效锚点 → 下一帧 sync 用新原点」这条兜底仍然成立。
 *   - DPR 变更段（4 次，2↔3）：sync_dpr_now 走 _apply_geometry 的
 *     「快照 → 重设像素尺寸 → 回写」，但快照 scratch 只在 新画布 + 内容快照
 *     ≤ 像素预算 时取用。4K@3 的主画布本身已等于预算（3840×2160×9 =
 *     74.6M），故只有 2x 的步骤产生离屏画布与 drawImage；这是全探针唯一
 *     产生离屏画布与 drawImage 的来源（指标表里有它们，轨迹里就必须有）。
 *   - 批注重绘：2 个可见页（另加 1 个不可见页，断言重绘数为 0）× 每页 6 瓦片 × 12 帧，
 *     每页 16 条常量宽 + 8 条变宽笔画（每笔 160 点、每 10 点换一次线宽 → 16 段 run）。
 *     瓦片是 512px 的内容网格，属于页面而不是视口，故网格数与 1080p 探针一致；
 *     4K 的差异集中在屏幕空间的覆盖层上。
 *
 * 统计量（全部确定性计数）：
 *   clear_px         clearRect 覆盖的设备像素面积（按当时变换的 |a·d| 折算）
 *   path2d           构造 Path2D 的次数
 *   seg_points       分段/建路径时逐点读取的次数
 *   draw_ops         真正提交给 canvas 的 stroke()/fill()
 *   save/restore     ctx.save()/restore()
 *   set_transform    ctx.setTransform()
 *   offscreen_allocs 应用自己 document.createElement('canvas') 出来的离屏画布数
 *   backing_bytes    所有画布 backing store 的分配字节（覆盖层 + 离屏；每次写
 *                    width/height 都按写后的 w×h×4 计一次，浏览器确实是每次重分配）
 *   drawimage_px     drawImage 的目标设备像素
 *   layout_reads     getBoundingClientRect（强制同步布局）
 *   prop_writes      canvas 上下文样式属性写入
 *
 * 清晰度守卫（硬性，逐项与 CLARITY 相等）：
 *   overlay_dpr / overlay_backing / dpr_after_change / backing_after_change
 *   widths_A / widths_B_first_render / widths_B_one_render   每次 stroke() 时的 lineWidth 序列
 *   paint_ops_A/B + paint_digest_A/B              绘制指令序列（路径坐标、线宽、颜色、变换矩阵）
 *   smoothing_for_restore                         快照回写时的 imageSmoothingEnabled
 * 另有**语义覆盖**断言（不进基线，优化前后都必须成立）：
 *   每次清除覆盖此前画出的内容包围盒；快照的源区域包含内容、回写目标包含
 *   内容 × 缩放比的落点；快照回写保持图像平滑。
 *
 * 正常模式要求总分 ≤ 基线的 70%（即 ≥30% 的加权降幅），且被优化项各自不超过
 * 自己的预算；未被优化的项不得回退。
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

// ── 固定 4K 场景 ──────────────────────────────────────────────────────────
const VIEW = { w: 3840, h: 2160 };
const DISPLAY_DPR = 2;
const SCALES = [1, 2, 3, 4, 4, 3, 2, 1, 0.5, 0.5, 1, 3];
const PREVIEW_STROKES_PER_FRAME = 3;
const PREVIEW_SEGMENTS = 4;
const PAN_SHIFT = 240;
const DPR_STEPS = [3, 2, 3, 2];           // overlayDpr 交替值
const TILES_PER_PAGE = 6;
const VISIBLE_PAGES = 2;
const STROKE_FRAMES = 12;
const CONST_STROKES = 16;
const VAR_STROKES = 8;
const VAR_POINTS = 160;
const VAR_RUN_EVERY = 10;                  // 每 10 点换一次线宽 → 16 段 run

// ── 权重：把不同量纲的计数折成一个可比较的“成本分” ──────────────────────
// 单位是「一次点扫描」（JS 循环 + 数组读取 + 分支）。
//   1      一次点扫描                                            基准单位
//   100    一次 Path2D 构造（原生对象分配 + 逐段写入）             ≈ 100 点扫描
//   5      一次 canvas stroke()/fill()（建描边网格、驱动光栅化）   ≈ 5 点扫描
//          注：4K 下每次光栅化的像素更多，但清晰度守卫钉死了线宽序列与变换，
//          每次 op 覆盖的面积在各实现之间是同一个常量，故仍按次数比较。
//   1/1000 一个 clearRect 设备像素（GPU 填充，单像素极便宜；与既有
//          overlay-zoom-probe 同一口径）
//   20     一次 save()/restore()（状态栈拷贝）
//   2      一次 setTransform（矩阵写入）
//   50     一次 getBoundingClientRect（强制同步布局，最贵的一类 DOM 操作）
//   1      一次上下文样式属性写入
//   1/4096 一个 backing store 字节（分配 + 清零 + 之后的拷贝；与既有探针同口径）
//   1/500  一个 drawImage 目标设备像素（读源 + 写目标，约为一次 clear 的两倍）
//   50     一个新离屏画布（不只是内存：一次新的 backing store / 纹理对象）
const WEIGHTS = {
    clear_px: 1 / 1000,
    path2d: 100,
    seg_points: 1,
    draw_ops: 5,
    save: 20,
    restore: 20,
    set_transform: 2,
    offscreen_allocs: 50,
    backing_bytes: 1 / 4096,
    drawimage_px: 1 / 500,
    layout_reads: 50,
    prop_writes: 1,
};

const METRIC_KEYS = Object.keys(WEIGHTS);

// 被本次优化直接作用的指标：各自也必须有明显下降；其余指标只许不回退。
const OPTIMIZED = new Set(['clear_px', 'drawimage_px', 'backing_bytes']);
const BUDGET_FACTOR = {
    clear_px: 0.5,
    drawimage_px: 0.05,
    backing_bytes: 0.6,
};

// ── 基线 / 清晰度（本探针在未优化的实现上实测；--record 可重新打印） ─────
const BASELINE = {
    "clear_px": 215844108,
    "path2d": 289,
    "seg_points": 5120,
    "draw_ops": 20904,
    "save": 4,
    "restore": 4,
    "set_transform": 164,
    "offscreen_allocs": 1,
    "backing_bytes": 3251404800,
    "drawimage_px": 431308800,
    "layout_reads": 53,
    "prop_writes": 19340,
    "score": 2033329.708
};
const CLARITY = {
    "overlay_dpr": 2,
    "overlay_backing": "7680x4320",
    "dpr_after_change": 2,
    "backing_after_change": "7680x4320",
    "smoothing_for_restore": "true",
    "widths_A": "3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3",
    "paint_ops_A": 468,
    "paint_digest_A": "468:94367241",
    "widths_B_first_render": "3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12",
    "widths_B_one_render": "3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12,3,3.6,4.2,4.8,5.4,6,6.6,7.2,7.8,8.399999999999999,9,9.6,10.2,10.8,11.4,12",
    "paint_ops_B": 45120,
    "paint_digest_B": "45120:61424e90",
    "paint_explicit_B": "lc round | lj round | gco source-over | ss #112233 | lw 3 | pM 0 0 | pL 2 1 | pL 2 1 | pL 4 2 | pL 4 2 | pL 6 3 | pL 6 3 | pL 8 4 | pL 8 4 | pL 10 0 | S p 3 #112233 @ 1,1,0,0"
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
    c.clear_calls = 0;
    return c;
}
function merge(target, src) {
    for (const k of METRIC_KEYS) target[k] += src[k] || 0;
    target.clear_calls += src.clear_calls || 0;
    return target;
}
function score(c) {
    let s = 0;
    for (const k of METRIC_KEYS) s += (c[k] || 0) * WEIGHTS[k];
    return s;
}
function round(v) { return Math.round(v * 1000) / 1000; }

// ── 绘制指令轨迹（清晰度） ───────────────────────────────────────────────
// 只记录“画”的指令：路径命令、样式、stroke/fill 及当时的变换矩阵。
// clearRect / drawImage / setTransform 属于维护操作，允许优化把它们变小，
// 由语义覆盖断言单独把关。
function fnv_init() { return 0x811c9dc5; }
function fnv_mix(h, s) {
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
}
function make_trace(keep = false) {
    const t = {
        hash: fnv_init(), n: 0, lines: keep ? [] : null,
        push(s) {
            t.hash = fnv_mix(t.hash, s);
            t.n++;
            if (t.lines) t.lines.push(s);
        },
        fold(sub) {
            // 把子轨迹的 (n, hash) 折进父摘要：顺序绑定、确定性
            let x = t.hash ^ Math.imul(sub.n + 1, 0x9e3779b1) ^ sub.hash;
            x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
            x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
            t.hash = (x ^ (x >>> 16)) >>> 0;
            t.n += sub.n;
        },
        digest() { return t.n + ':' + t.hash.toString(16); },
    };
    return t;
}

// ── 计数 / 记录用 mock ──────────────────────────────────────────────────
// opt.role: 'overlay' | 'snapshot'（维护操作归属哪块画布）
// opt.content: 可选的设备像素内容包围盒累加器（只在覆盖层 ctx 上）
function make_box() {
    return { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
}
function box_empty(b) { return !(b.x1 >= b.x0 && b.y1 >= b.y0); }
function box_grow(b, x0, y0, x1, y1) {
    if (x0 < b.x0) b.x0 = x0;
    if (y0 < b.y0) b.y0 = y0;
    if (x1 > b.x1) b.x1 = x1;
    if (y1 > b.y1) b.y1 = y1;
}
function box_contains(outer, inner, tol = 2) {
    if (box_empty(inner)) return true;
    return outer.x0 - tol <= inner.x0 && outer.y0 - tol <= inner.y0 &&
        outer.x1 + tol >= inner.x1 && outer.y1 + tol >= inner.y1;
}
function rect_box(r) {
    return { x0: r.x, y0: r.y, x1: r.x + r.w, y1: r.y + r.h };
}
function box_scale(b, k) {
    return { x0: b.x0 * k, y0: b.y0 * k, x1: b.x1 * k, y1: b.y1 * k };
}

function mock_ctx(c, opt = {}) {
    const trace = opt.trace || null;
    const widths = opt.widths || null;
    const maint = opt.maintenance || null;
    const role = opt.role || 'overlay';
    const content = opt.content || null;
    const st = {
        a: 1, d: 1, e: 0, f: 0,
        lineWidth: 1, strokeStyle: '#000', fillStyle: '#000',
        globalCompositeOperation: 'source-over', lineCap: 'butt', lineJoin: 'miter',
    };
    const tr = (s) => { if (trace) trace.push(s); };
    const stack = [];
    let pathBox = make_box();
    const growPt = (x, y) => {
        const dx = x * st.a + st.e;
        const dy = y * st.d + st.f;
        box_grow(pathBox, dx, dy, dx, dy);
    };
    const takePath = (expand) => {
        if (content && !box_empty(pathBox)) {
            const hw = Math.max(0, expand) * 0.5;
            box_grow(content,
                pathBox.x0 - hw * Math.abs(st.a) - 1, pathBox.y0 - hw * Math.abs(st.d) - 1,
                pathBox.x1 + hw * Math.abs(st.a) + 1, pathBox.y1 + hw * Math.abs(st.d) + 1);
        }
        pathBox = make_box();
    };
    const ctx = {
        imageSmoothingEnabled: false,
        imageSmoothingQuality: 'low',
        _state: st,
        get lineWidth() { return st.lineWidth; },
        set lineWidth(v) { c.prop_writes++; st.lineWidth = v; tr('lw ' + v); },
        get strokeStyle() { return st.strokeStyle; },
        set strokeStyle(v) { c.prop_writes++; st.strokeStyle = v; tr('ss ' + v); },
        get fillStyle() { return st.fillStyle; },
        set fillStyle(v) { c.prop_writes++; st.fillStyle = v; tr('fs ' + v); },
        get globalCompositeOperation() { return st.globalCompositeOperation; },
        set globalCompositeOperation(v) { c.prop_writes++; st.globalCompositeOperation = v; tr('gco ' + v); },
        get lineCap() { return st.lineCap; },
        set lineCap(v) { c.prop_writes++; st.lineCap = v; tr('lc ' + v); },
        get lineJoin() { return st.lineJoin; },
        set lineJoin(v) { c.prop_writes++; st.lineJoin = v; tr('lj ' + v); },
        setTransform(a, b, cc, d, e, f) {
            c.set_transform++;
            st.a = a; st.d = d; st.e = e; st.f = f;
        },
        save() { c.save++; stack.push({ ...st }); },
        restore() { c.restore++; const s = stack.pop(); if (s) Object.assign(st, s); },
        clearRect(x, y, w, h) {
            c.clear_calls++;
            const dev = {
                x: x * st.a + st.e, y: y * st.d + st.f,
                w: Math.max(0, w) * Math.abs(st.a), h: Math.max(0, h) * Math.abs(st.d),
            };
            const px = dev.w * dev.h;
            c.clear_px += px;
            if (maint) maint.push({ role, kind: 'clear', dev, px });
        },
        drawImage(img, ...args) {
            let src, dest;
            const iw = img && img.width ? img.width : 0;
            const ih = img && img.height ? img.height : 0;
            if (args.length === 2) {
                src = { x: 0, y: 0, w: iw, h: ih };
                dest = { x: args[0], y: args[1], w: iw, h: ih };
            } else if (args.length === 4) {
                src = { x: 0, y: 0, w: iw, h: ih };
                dest = { x: args[0], y: args[1], w: args[2], h: args[3] };
            } else {
                src = { x: args[0], y: args[1], w: args[2], h: args[3] };
                dest = { x: args[4], y: args[5], w: args[6], h: args[7] };
            }
            const px = Math.max(0, dest.w) * Math.max(0, dest.h);
            c.drawimage_px += px;
            if (maint) maint.push({ role, kind: 'image', src, dest, px, smoothing: !!ctx.imageSmoothingEnabled });
        },
        beginPath() { tr('B'); pathBox = make_box(); },
        moveTo(x, y) { tr('M ' + x + ' ' + y); growPt(x, y); },
        lineTo(x, y) { tr('L ' + x + ' ' + y); growPt(x, y); },
        quadraticCurveTo(a, b, cc, d) {
            tr('Q ' + a + ' ' + b + ' ' + cc + ' ' + d);
            growPt(a, b); growPt(cc, d);
        },
        arc(x, y, r, a0, a1) { tr('A ' + x + ' ' + y + ' ' + r + ' ' + a0 + ' ' + a1); growPt(x - r, y - r); growPt(x + r, y + r); },
        ellipse(x, y, rx, ry, rot, a0, a1) {
            tr('E ' + x + ' ' + y + ' ' + rx + ' ' + ry + ' ' + rot + ' ' + a0 + ' ' + a1);
            growPt(x - rx, y - ry); growPt(x + rx, y + ry);
        },
        rect(x, y, w, h) { tr('R ' + x + ' ' + y + ' ' + w + ' ' + h); growPt(x, y); growPt(x + w, y + h); },
        clip() { tr('clip'); },
        stroke(p) {
            c.draw_ops++;
            if (widths) widths.push(st.lineWidth);
            tr('S ' + (p ? 'p' : '-') + ' ' + st.lineWidth + ' ' + st.strokeStyle +
                ' @ ' + st.a + ',' + st.d + ',' + st.e + ',' + st.f);
            takePath(st.lineWidth);
        },
        fill() {
            c.draw_ops++;
            tr('F ' + st.fillStyle + ' @ ' + st.a + ',' + st.d + ',' + st.e + ',' + st.f);
            takePath(0);
        },
        getImageData() { throw new Error('probe mock: getImageData 不应出现在热路径'); },
    };
    return ctx;
}

function mock_canvas(c, opt = {}) {
    const rec = { w: 0, h: 0, ctx: null, writes: 0 };
    const canvas = {
        style: {}, className: '', parentNode: null,
        get width() { return rec.w; },
        set width(v) {
            v = Math.max(0, Math.floor(Number(v) || 0));
            if (v === rec.w) return;
            rec.w = v;
            rec.writes++;
            c.backing_bytes += rec.w * rec.h * 4;
        },
        get height() { return rec.h; },
        set height(v) {
            v = Math.max(0, Math.floor(Number(v) || 0));
            if (v === rec.h) return;
            rec.h = v;
            rec.writes++;
            c.backing_bytes += rec.w * rec.h * 4;
        },
        getContext() {
            if (!rec.ctx) rec.ctx = mock_ctx(c, opt);
            return rec.ctx;
        },
        getBoundingClientRect() {
            c.layout_reads++;
            return { left: 0, top: 0, width: rec.w, height: rec.h };
        },
        appendChild() {}, removeChild() {},
    };
    return { canvas, rec };
}

// ── A. 覆盖层：4K 视口 × 12 帧缩放 + 平移 + DPR 变更 ──────────────────────
function run_overlay_4k() {
    const c = counters();
    let now = 1000;
    const win = {
        devicePixelRatio: DISPLAY_DPR,
        DRAW_CONFIG: {
            baseDpr: DISPLAY_DPR, dprLimit: DISPLAY_DPR, dpr: 1,
            dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
            penWidth: 3, penColor: '#112233', eraserSize: 15, penEffectMode: 'off',
        },
    };
    const maintenance = [];
    const traceA = make_trace(false);
    const widthsA = [];
    const overlayContent = make_box();      // 覆盖层已画内容的设备包围盒（自上次清除）
    const overlayOpts = { role: 'overlay', trace: traceA, widths: widthsA, maintenance, content: overlayContent };
    const snapshotOpts = { role: 'snapshot', maintenance };
    const doc = {
        // 沙箱里只有 OverlayManager 会创建 canvas（快照 scratch），一律算离屏画布。
        createElement: (tag) => {
            if (tag !== 'canvas') return { style: {} };
            c.offscreen_allocs++;
            return mock_canvas(c, snapshotOpts).canvas;
        },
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
    const frame = { scale: 1, pan: 0 };
    const ovCanvas = mock_canvas(c, overlayOpts).canvas;
    const ov = new OM();
    ov.attach(ovCanvas, null, VIEW.w, VIEW.h);
    ov.set_rect_anchor({
        get_rect: () => {
            c.layout_reads++;
            return { left: 120 - frame.scale * 12 + frame.pan, top: 60 - frame.scale * 6 + frame.pan };
        },
        get_scale: () => frame.scale,
    });
    const bd = new win.RealtimeBatchDrawManager();
    bd.fallbackToMain = false;
    bd.overlay = ov;

    const clarity = {
        overlay_dpr: ov.dpr,
        overlay_backing: [ovCanvas.width, ovCanvas.height],
    };

    // 每次清除/回写前的内容包围盒（用于语义覆盖断言）
    const coverage = [];
    const boxAtClear = () => ({ ...overlayContent });
    const resetContent = () => {
        overlayContent.x0 = Infinity; overlayContent.y0 = Infinity;
        overlayContent.x1 = -Infinity; overlayContent.y1 = -Infinity;
    };

    const previewStroke = (k, end = true) => {
        bd.batch_draw_init_start();
        bd.drawRafId = -1;                 // 阻止 create_command 立即 flush
        bd.lastDrawTime = now;
        for (let i = 0; i < PREVIEW_SEGMENTS; i++) {
            const x = 20 + k * 40 + i * 6;
            const y = 30 + k * 30;
            bd.batch_draw_create_command('draw', x, y, x + 8, y + 3, '#112233', 3);
        }
        bd.drawRafId = null;
        bd.batch_draw_handle_flush();
        if (!end) return;
        const before = boxAtClear();
        bd.batch_draw_handle_end();
        coverage.push({ kind: 'clear', box: before, at: maintenance.length - 1 });
        resetContent();
    };

    for (let f = 0; f < SCALES.length; f++) {
        frame.scale = SCALES[f];
        now += 16.7;
        ov.invalidate_transform();         // motion.js 的 _dr_apply_scale 每帧一次
        for (let k = 0; k < PREVIEW_STROKES_PER_FRAME; k++) previewStroke(k);
        // 手势结束/取消会再走一次收尾：空覆盖层的重复清除必须免费
        bd.batch_draw_handle_end();
    }

    // 1 次平移：锚点位移但**不**调 invalidate_transform（真实平移路径兜底）。
    // 清除时失效锚点 → 下一帧 sync 必须读到新原点。
    frame.pan += PAN_SHIFT;
    previewStroke(0);
    previewStroke(0);

    // DPR 变更段：笔画进行中（flush 后、end 前）改 DPR，走
    // 「快照 → 重设像素尺寸 → 回写」。快照 scratch 只在
    // 「新画布 + 按内容盒 64px 取整的 scratch ≤ 像素预算」时取用：
    // 4K@3 的主画布本身已等于预算，那几步一次快照都不会有。
    previewStroke(1, false);
    const snapshotStart = maintenance.length;
    const contentBeforeChanges = boxAtClear();
    const budget = win.ResolutionController.overlay_pixel_budget();

    // 每一步记录：请求/实际夹取后的 overlay DPR、旧画布尺寸、新画布像素数、
    // 该步产生的快照/回写操作，以及进入该步时画布上真实存在的设备内容盒
    // （快照语义的判据；没有快照 = 内容确实丢了，之后不再承载这份内容）。
    const dprSteps = [];
    let stepBox = { ...contentBeforeChanges };
    const recordStep = (want, apply) => {
        const from = maintenance.length;
        const oldW = ovCanvas.width, oldH = ovCanvas.height;
        const boxBefore = { ...stepBox };
        apply();
        const ops = maintenance.slice(from);
        const snaps = ops.filter((m) => m.role === 'snapshot' && m.kind === 'image');
        const restores = ops.filter((m) => m.role === 'overlay' && m.kind === 'image');
        dprSteps.push({
            want, dpr: ov.dpr, oldW, oldH,
            canvasPx: ovCanvas.width * ovCanvas.height, snaps, restores, boxBefore,
        });
        for (const op of restores) {
            const k = op.src.w > 0 ? op.dest.w / op.src.w : 1;
            stepBox = box_scale(stepBox, k);
        }
        if (!snaps.length) stepBox = make_box();
    };

    // 语义锚点：先在当前 DPR 上强制走一次几何路径（尺寸与 DPR 都不变），
    // 保证至少一次快照带着真实内容发生；否则内容一丢，后面的语义断言
    // （源包含内容、回写 = 源 × k）全都成了空断言。
    recordStep('anchor', () => ov._apply_geometry(VIEW.w, VIEW.h, ov.dpr, true));
    for (const v of DPR_STEPS) {
        recordStep(v, () => {
            win.DRAW_CONFIG.overlayDpr = v;
            ov.sync_dpr_now(frame.scale);
        });
    }
    delete win.DRAW_CONFIG.overlayDpr;
    ov.show();
    const beforeFinalClear = boxAtClear();
    bd.batch_draw_handle_end();
    coverage.push({ kind: 'clear', box: beforeFinalClear, at: maintenance.length - 1 });
    const dprSection = maintenance.slice(snapshotStart);
    const smoothingForRestore = [...new Set(dprSection
        .filter((m) => m.role === 'overlay' && m.kind === 'image').map((m) => m.smoothing))]
        .map(String).sort().join(',');

    return {
        c, traceA, widthsA, maintenance, coverage, dprSection, contentBeforeChanges,
        dprSteps, budget,
        clarity: {
            ...clarity,
            dpr_after_change: ov.dpr,
            backing_after_change: [ovCanvas.width, ovCanvas.height],
            smoothing_for_restore: smoothingForRestore,
        },
    };
}

// ── B. 批注重绘：多页 × 多瓦片 × 重复重建 ────────────────────────────────
const Path2DCounter = { builds: 0, trace: null };
class CountingPath2D {
    constructor() { Path2DCounter.builds++; }
    _t(s) { if (Path2DCounter.trace) Path2DCounter.trace.push(s); }
    moveTo(x, y) { this._t('pM ' + x + ' ' + y); }
    lineTo(x, y) { this._t('pL ' + x + ' ' + y); }
    quadraticCurveTo(a, b, c, d) { this._t('pQ ' + a + ' ' + b + ' ' + c + ' ' + d); }
    arc(x, y, r, a0, a1) { this._t('pA ' + x + ' ' + y + ' ' + r + ' ' + a0 + ' ' + a1); }
    ellipse(x, y, rx, ry, rot, a0, a1) { this._t('pE ' + x + ' ' + y + ' ' + rx + ' ' + ry + ' ' + rot + ' ' + a0 + ' ' + a1); }
    rect(x, y, w, h) { this._t('pR ' + x + ' ' + y + ' ' + w + ' ' + h); }
}
const segCounter = { points: 0 };
function counting_widths(values) {
    return new Proxy(values, {
        get(target, key) {
            if (typeof key === 'string' && /^\d+$/.test(key)) segCounter.points++;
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
function make_variable_stroke() {
    const widths = [];
    for (let i = 0; i < VAR_POINTS; i++) widths.push(3 + Math.floor(i / VAR_RUN_EVERY) * 0.6);
    const stroke = { type: 'draw', color: '#112233', lineWidth: 3, points: make_points(VAR_POINTS) };
    stroke.storedWidths = counting_widths(widths);
    return stroke;
}
function make_constant_stroke(n = 40) {
    return { type: 'draw', color: '#112233', lineWidth: 3, points: make_points(n) };
}
function make_page_strokes() {
    const strokes = [];
    for (let i = 0; i < CONST_STROKES; i++) strokes.push(make_constant_stroke());
    for (let i = 0; i < VAR_STROKES; i++) strokes.push(make_variable_stroke());
    return strokes;
}

async function run_stroke_rebuilds(render) {
    const c = counters();
    const traceAgg = make_trace(false);
    let firstRenderWidths = null;
    const pages = [];
    for (let p = 0; p < VISIBLE_PAGES + 1; p++) {
        pages.push({ strokes: make_page_strokes(), visible: p < VISIBLE_PAGES });
    }
    let renderCalls = 0;

    for (let f = 0; f < STROKE_FRAMES; f++) {
        const scale = SCALES[f];
        for (const pg of pages) {
            // 生产路径由调用方按可见性过滤；不可见页一律不重绘。
            if (!pg.visible) continue;
            for (let t = 0; t < TILES_PER_PAGE; t++) {
                const trace = make_trace(false);
                const widths = [];
                const ctx = mock_ctx(c, { trace, widths });
                ctx.setTransform(scale * DISPLAY_DPR, 0, 0, scale * DISPLAY_DPR, -t * 100, 0);
                Path2DCounter.trace = trace;
                await render(ctx, pg.strokes);
                Path2DCounter.trace = null;
                traceAgg.fold(trace);
                if (!firstRenderWidths) firstRenderWidths = widths.slice();
                renderCalls++;
                pg.rendered = true;
            }
        }
    }
    const invisibleRenders = pages.filter((p) => !p.visible && p.rendered).length;

    // 清晰度守卫按“每笔”钉住线宽序列：单独渲染一遍 8 条变宽笔。
    let oneRenderWidths = [];
    {
        const trace = make_trace(false);
        const widths = [];
        const ctx = mock_ctx(c, { trace, widths });
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        Path2DCounter.trace = trace;
        await render(ctx, pages[0].strokes.slice(CONST_STROKES));
        Path2DCounter.trace = null;
        oneRenderWidths = widths;
    }
    // 一条短常量笔的完整绘制指令（显式逐条；其余用摘要）。
    let explicitLines = [];
    {
        const trace = make_trace(true);
        const ctx = mock_ctx(c, { trace });
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        Path2DCounter.trace = trace;
        await render(ctx, [make_constant_stroke(5)]);
        Path2DCounter.trace = null;
        explicitLines = trace.lines;
    }

    return { c, traceAgg, firstRenderWidths, oneRenderWidths, explicitLines, renderCalls, invisibleRenders };
}

// ── 主流程 ──────────────────────────────────────────────────────────────
globalThis.window = {
    DRAW_CONFIG: { penColor: '#000000', penWidth: 3, penEffectMode: 'off' },
    batchDrawManager: { ellipseMode: false },
};
globalThis.Path2D = CountingPath2D;

const A = run_overlay_4k();

// ── A 的语义覆盖 + 严格预算策略断言 ─────────────────────────────────────
// 策略口径（与源码解耦地重述产品规则）：内容盒 ∩ 旧画布、外放 2px 后按
// 64px 取整（最小 64）就是需要的 scratch；新画布 + 它 ≤ 预算才允许取快照。
// 空内容给最小 64×64：即便什么都没有，一块 scratch 也得占这么多。
function box_need(box, oldW, oldH) {
    if (box_empty(box)) return { w: 64, h: 64 };
    const x = Math.max(0, Math.floor(box.x0) - 2);
    const y = Math.max(0, Math.floor(box.y0) - 2);
    const x2 = Math.min(oldW, Math.ceil(box.x1) + 2);
    const y2 = Math.min(oldH, Math.ceil(box.y1) + 2);
    if (!(x2 > x) || !(y2 > y)) return null;
    const maxSide = 16384 - 1;   // 物理单边上限：取整不得越过
    return {
        w: Math.min(maxSide, Math.max(64, Math.ceil((x2 - x) / 64) * 64)),
        h: Math.min(maxSide, Math.max(64, Math.ceil((y2 - y) / 64) * 64)),
    };
}

function check_overlay_coverage(A) {
    const m = A.maintenance;
    let badClear = 0, nClear = 0;
    // 清除 ⊇ 当时的内容盒（run_overlay_4k 已按时间顺序记下每次清除前的盒子）
    for (const item of A.coverage) {
        const op = m[item.at];
        if (!op || op.kind !== 'clear') continue;
        nClear++;
        if (!box_contains(rect_box(op.dev), item.box)) badClear++;
    }
    check('每次清除都覆盖此前画出的内容（没有少清/错位清）', badClear === 0 && nClear > 0,
        `(${nClear} 次清除, ${badClear} 次不覆盖)`);

    // 逐步骤：策略（取/不取）必须与「装不装得下」一致；每次真正发生的
    // 快照/回写再核对语义（源 ⊇ 内容；目标 = 源 × 缩放比；平滑开启）。
    let badPolicy = 0, badPair = 0, badSrc = 0, badMap = 0, badSmooth = 0;
    let taken = 0, skipped = 0, takenWithContent = 0;
    const policyLog = [];
    for (const st of A.dprSteps) {
        const need = box_need(st.boxBefore, st.oldW, st.oldH);
        const fits = !!need && st.canvasPx + need.w * need.h <= A.budget;
        const got = st.snaps.length > 0;
        // 空内容无需快照（resize+clear 即可）；有内容且装得下才快照；装不下不快照。
        const hasContent = !box_empty(st.boxBefore);
        const expectSnapshot = hasContent && !!need && fits;
        if (got !== expectSnapshot) badPolicy++;
        policyLog.push(`DPR ${st.dpr}: canvas=${st.canvasPx}` +
            (need ? ` need=${need.w}x${need.h}` : ' need=null') +
            ` fits=${fits} snapshot=${got}`);
        if (got) taken++; else skipped++;
        if (got && !box_empty(st.boxBefore)) takenWithContent++;
        // 一次快照恰好配一次回写：少了就是未提交笔迹被丢，多了就是重复拷贝。
        if (st.snaps.length !== st.restores.length) badPair++;
        for (const op of st.snaps) {
            // 快照拷贝：源区域必须包含内容（否则回写时内容已经丢了）
            if (!box_contains(rect_box(op.src), st.boxBefore)) badSrc++;
        }
        for (const op of st.restores) {
            // 回写：目标区域必须包含内容按 k 缩放后的落点，
            // 否则就是区域快照算错偏移（内容被画到别处）。
            const k = op.src.w > 0 ? op.dest.w / op.src.w : 1;
            if (!box_contains(rect_box(op.dest), box_scale(st.boxBefore, k))) badMap++;
            if (op.smoothing !== true) badSmooth++;
        }
    }
    check('严格预算：快照只在 新画布 + 64px 取整的内容快照 装得下时发生，装不下时一次都不取',
        badPolicy === 0, `(${badPolicy} 步不符: ${policyLog.join(' | ')})`);
    check('每次快照都有且只有一次回写', badPair === 0, `(${badPair} 步不成对)`);
    check('DPR 变更段每次快照都包含已有内容', badSrc === 0, `(${badSrc} 次漏内容)`);
    check('快照回写目标 = 源区域 × 缩放比（区域快照不得错位）', badMap === 0,
        `(${badMap} 次错位)`);
    check('快照回写保持图像平滑开启（不靠降质量省成本）', badSmooth === 0,
        `(${badSmooth} 次关平滑)`);
    // 两条方向都要有，否则策略或语义有一半没被测：
    // 4K@3 主画布 = 预算，必须跳过；DPR 2 与锚点必须真的取快照。
    check('严格预算确实跳过了至少一步（策略真的被测）', skipped > 0, `(skipped=${skipped})`);
    check('至少一次快照带着真实内容（语义真的被测）', takenWithContent > 0,
        `(taken=${taken}, 带内容=${takenWithContent})`);
}

check_overlay_coverage(A);

const strokeMod = await import(pathToFileURL(path.join(APP, 'modules/canvas/stroke-renderer.js')).href);
const B = await run_stroke_rebuilds(strokeMod.renderStrokesToContext);

const TOTAL = merge(counters(), A.c);
merge(TOTAL, B.c);
TOTAL.path2d = Path2DCounter.builds;
TOTAL.seg_points = segCounter.points;

const CLARITY_GOT = {
    ...A.clarity,
    widths_A: A.widthsA.join(','),
    paint_ops_A: A.traceA.n,
    paint_digest_A: A.traceA.digest(),
    widths_B_first_render: B.firstRenderWidths.join(','),
    widths_B_one_render: B.oneRenderWidths.join(','),
    paint_ops_B: B.traceAgg.n,
    paint_digest_B: B.traceAgg.digest(),
    paint_explicit_B: B.explicitLines.join(' | '),
};
// 数组型条目统一转成可逐项比较的字符串（=== 对数组永远为 false）
for (const k of Object.keys(CLARITY_GOT)) {
    if (Array.isArray(CLARITY_GOT[k])) CLARITY_GOT[k] = CLARITY_GOT[k].join('x');
}

if (RECORD) {
    const flat = {};
    for (const k of METRIC_KEYS) flat[k] = TOTAL[k];
    flat.score = round(score(TOTAL));
    console.log('BASELINE = ' + JSON.stringify(flat, null, 4));
    console.log('CLARITY = ' + JSON.stringify(CLARITY_GOT, null, 4));
    console.log('\n(record only: 不判定)');
    process.exit(0);
}

if (!BASELINE || !CLARITY) {
    console.log('FAIL  基线未钉住：先跑 node tests/4k-overlay-probe.mjs --record');
    process.exit(1);
}

// ── 0. 清晰度守卫（硬性、逐项相等） ──────────────────────────────────────
console.log('--- 清晰度守卫（分辨率 / 线宽序列 / 绘制指令） ---');
for (const k of Object.keys(CLARITY)) {
    check(`${k} 与基线逐项相等`, CLARITY_GOT[k] === CLARITY[k],
        CLARITY_GOT[k] === CLARITY[k] ? '' : `got=${String(CLARITY_GOT[k]).slice(0, 160)} want=${String(CLARITY[k]).slice(0, 160)}`);
}
check('4K 场景：overlay DPR = calc_overlay_dpr(1, 4K) = 2', CLARITY_GOT.overlay_dpr === 2);
check('4K 场景：overlay backing = 视口 × DPR', CLARITY_GOT.overlay_backing === (VIEW.w * 2) + 'x' + (VIEW.h * 2));

// ── 1. 汇总预算 ────────────────────────────────────────────────────────
console.log('--- 汇总（A 4K 覆盖层 + B 批注重绘） ---');
for (const k of METRIC_KEYS) {
    const got = TOTAL[k] || 0;
    const base = BASELINE[k];
    const limit = Math.floor(base * (BUDGET_FACTOR[k] ?? (OPTIMIZED.has(k) ? 0.8 : 1)));
    atMost(k, got, limit);
}
const totalScore = score(TOTAL);
const baseScore = BASELINE.score;
atMost('总分 ≥ 基线 30% 的降幅', round(totalScore), round(baseScore * 0.7));
console.log(`      基线分 ${round(baseScore)} → 当前 ${round(totalScore)}` +
    `（${round((1 - totalScore / baseScore) * 100)}% 降幅）`);

// ── 2. 行为守卫 ────────────────────────────────────────────────────────
console.log('--- 行为守卫 ---');
check('不可见页重绘数为 0', B.invisibleRenders === 0);
check('可见页全部参与重绘', B.renderCalls === STROKE_FRAMES * TILES_PER_PAGE * VISIBLE_PAGES,
    `(${B.renderCalls})`);
{
    // 同一笔画跨瓦片/跨帧不重新分段：seg_points 只应来自首次分段。
    const perPage = VAR_STROKES * VAR_POINTS * 2;      // 每点两次读（判定 + 取值）
    atMost('分段只算一遍（缓存跨瓦片/跨帧命中）', segCounter.points,
        perPage * VISIBLE_PAGES + VAR_STROKES * VAR_POINTS * 2 /* 末尾单独一遍 */);
}
{
    // Path2D：常量笔 1 条 / 变宽笔每 run 1 条，每笔只建一次。
    const perPage = CONST_STROKES + VAR_STROKES * (VAR_POINTS / VAR_RUN_EVERY);
    atMost('Path2D 每笔只构造一次', Path2DCounter.builds,
        perPage * VISIBLE_PAGES + CONST_STROKES + VAR_STROKES * (VAR_POINTS / VAR_RUN_EVERY));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;




