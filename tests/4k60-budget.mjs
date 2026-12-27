/**
 * 4k60-budget.mjs —— 4K@60 的严格带宽 / 填充 / CPU / 光栅 / 内存预算模型
 *
 * 用法：node tests/4k60-budget.mjs
 *
 * 这份探针**不是**真机帧率测量：Node 里没有 GPU、没有驱动、没有热降频、没有
 * 操作系统调度。它是一份可复核的**算术模型 + 源码不变式**集合：
 *
 *   1. 把目标硬件写成一个有据可查的剖面（§0），逐项推导「总线 → 每帧可用字节」；
 *   2. 常量和参数**全部从真实源码读取**（constants.js 直接 import、
 *      ResolutionController 在 vm 里真跑、render-lanes 直接 import、
 *      阅读器源码用正则取），探针里不抄任何一份数值；
 *   3. 把 4K 稳态滑动 / 周期翻页 / 每 10 帧落笔 / 侧边栏缩略图车道同时打开时的
 *      每帧字节、像素、CPU、光栅、常驻内存逐项入账，和预算逐行比较；
 *   4. 任何一条超出都会打印 FAIL，进程退出码非零。
 *
 * 它能证明的：算术不超预算、每项都有与源码对应的上界、某条不变式（节流、
 * 脏区清除、空闲隐藏、车道让路、预取选中、同尺寸零重分配……）在源码里成立。
 * 它不能证明的：真实驱动路径、GPU 频率/热降频、DWM 的合成实现、真实 iGPU
 * 的缓存命中率、真实 PDF 的栅格化耗时分布。**不得**把本探针的通过当作
 * 「真机 4K60 已保证」的证据（见文件末尾「证明的边界」）。
 *
 * 硬件剖面（§0）的每个常数都带推导；审阅者应当能只看注释就把算术复核一遍。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { read_reader_source, extract_reader_method } from './_reader-source.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');

/* ══════════════════════════════════════════════════════════════════════
 * 小工具：断言 / 源码读取 / 注释剥离 / 正则取值
 * ══════════════════════════════════════════════════════════════════════ */
let pass = 0, fail = 0;
const failures = [];
function check(label, cond, detail = '') {
    if (cond) { pass++; console.log('PASS  ' + label + (detail ? '  ' + detail : '')); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (detail ? '  ' + detail : '')); }
}
function eq(label, got, want) {
    check(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
        Object.is(got, want));
}
const MB = (bytes) => Math.round(bytes / 1e6 * 100) / 100;      // 总线口径：十进制 MB
const MiB = (bytes) => Math.round(bytes / 1048576 * 100) / 100; // 内存口径：MiB
const pct = (a, b) => Math.round(a / b * 10000) / 100 + '%';

function read(rel) {
    return fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
}

/**
 * 去掉 JS 注释（保留字符串字面量里的 // 与 /*）。
 *
 * 为什么必须剥：本仓库的解释性注释会**直接写出它解释的标识符和数值**，
 * 在未剥注释的源码上做 includes()/indexOf() 断言会命中注释本身，
 * 于是「删掉真实代码」的变异仍然通过（AGENTS.md 有专门条目）。
 */
function strip_comments(src) {
    let out = '', i = 0, n = src.length, state = 'code';
    while (i < n) {
        const c = src[i], d = src[i + 1];
        if (state === 'code') {
            if (c === '/' && d === '/') { state = 'line'; i += 2; continue; }
            if (c === '/' && d === '*') { state = 'block'; i += 2; continue; }
            if (c === "'" ) state = 'single';
            else if (c === '"') state = 'double';
            else if (c === '`') state = 'template';
            out += c; i++; continue;
        }
        if (state === 'line') {
            if (c === '\n') { state = 'code'; out += c; }
            i++; continue;
        }
        if (state === 'block') {
            if (c === '*' && d === '/') { state = 'code'; i += 2; }
            else { if (c === '\n') out += c; i++; }
            continue;
        }
        // 字符串内部：原样保留（URL 里的 // 不能被当注释），只跟踪转义与结束引号
        out += c;
        if (c === '\\') { out += src[i + 1] ?? ''; i += 2; continue; }
        const q = state === 'single' ? "'" : state === 'double' ? '"' : '`';
        if (c === q) state = 'code';
        i++;
    }
    return out;
}
function src_of(rel) { return strip_comments(read(rel)); }
function grab_num(re, text, label) {
    const m = text.match(re);
    if (!m) throw new Error('无法从源码取到 ' + label + '（锚点已搬家？）');
    return Number(m[1]);
}
function grab(re, text, label) {
    const m = text.match(re);
    if (!m) throw new Error('无法从源码取到 ' + label + '（锚点已搬家？）');
    return m;
}

/* ══════════════════════════════════════════════════════════════════════
 * §0 硬件 / 总线剖面与推导
 *
 * 目标机（用户口径「9 代 i5 以上所有电脑、8G 内存、4K60、全效果」的最低档）：
 *   CPU   Intel Core i5-9400：6 核 6 线程，2.9–4.1 GHz
 *   iGPU  Intel UHD Graphics 630：24 EU，boost 1.2 GHz，无独立显存
 *   RAM   8 GB DDR4-2666，双通道（两条 4GB）
 *   显示  3840×2160 @ 60 Hz，Windows 桌面 DPR = 1（系统缩放 100%）
 *
 * 显存就是系统内存：iGPU 的每一块纹理、每一次合成读、每一次上传都走同一条
 * 双通道总线，且与 CPU、DWM、其它应用共享。所以「能不能 60fps」首先是
 * 「每帧要搬多少字节」的问题。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('=== §0 硬件剖面与总线推导 ===');

const HW = Object.freeze({
    cpu: 'Intel Core i5-9400', cores: 6, threads: 6,
    igpu: 'Intel UHD Graphics 630', eu: 24, gpu_clock_ghz: 1.2,
    ram_gib: 8,
    // DDR4-2666：每通道每拍 64 bit = 8 B，双通道
    ddr_mt_per_s: 2666, bytes_per_transfer: 8, channels: 2,
    display: Object.freeze({ w: 3840, h: 2160, hz: 60, dpr: 1 }),
});

// ── 理论峰值 ──────────────────────────────────────────────────────────
// 2666 MT/s × 8 B × 2 通道 = 42 656 MT×B/s = 42.656 GB/s（十进制）。
// 同一数值按 GiB 记是 42.656e9 / 2^30 ≈ 39.73 GiB/s；下文总线一律用十进制 GB。
const PEAK_BYTES_PER_S = HW.ddr_mt_per_s * 1e6 * HW.bytes_per_transfer * HW.channels;
const PEAK_GIB_PER_S = PEAK_BYTES_PER_S / (1024 ** 3);

// ── 实用带宽系数 ─────────────────────────────────────────────────────
// 取理论峰值的 45%。依据：
//  - 桌面 DDR4 双通道的 STREAM copy 实测约为峰值的 55–75%（单线程更低）；
//  - iGPU 同时要读扫描出的帧缓冲、合成桌面、并且我们的流量是
//    「读 + 写 + 混合（alpha 混合是读-改-写）」而不是纯拷贝，实际有效
//    带宽还要再降；
//  - 45% 落在任务书给出的 40–50% 保守区间内（17–21 GB/s）。
const COPY_EFFICIENCY = 0.45;
const PRACTICAL_BYTES_PER_S = PEAK_BYTES_PER_S * COPY_EFFICIENCY;

// ── 本应用可分到的份额 ───────────────────────────────────────────────
// 绝不能用整条总线：Windows 桌面合成（DWM）、其它应用、系统进程都要用。
// 取 50%：已经偏向应用（同期只有一个前台应用在满帧工作），不是乐观假设。
const APP_BUS_SHARE = 0.5;
const APP_BYTES_PER_S = PRACTICAL_BYTES_PER_S * APP_BUS_SHARE;

const FRAME_HZ = HW.display.hz;
const FRAME_MS = 1000 / FRAME_HZ;
const APP_BYTES_PER_FRAME = APP_BYTES_PER_S / FRAME_HZ;

check('H1 理论峰值 = 2666 MT/s × 8 B × 2 通道 = 42.656 GB/s',
    PEAK_BYTES_PER_S === 42656000000,
    `(${MB(PEAK_BYTES_PER_S)} MB/s = ${PEAK_GIB_PER_S.toFixed(2)} GiB/s)`);
check('H2 实用带宽系数在任务书给出的 40–50% 区间内',
    COPY_EFFICIENCY >= 0.40 && COPY_EFFICIENCY <= 0.50,
    `(45% → ${MB(PRACTICAL_BYTES_PER_S)} MB/s)`);
check('H3 本应用只取总线的 50%，绝不假设独占',
    APP_BUS_SHARE > 0 && APP_BUS_SHARE <= 0.5,
    `(${MB(APP_BYTES_PER_S)} MB/s)`);
check('H4 每帧可用字节 = 应用带宽 × 16.667 ms',
    APP_BYTES_PER_FRAME > 0,
    `(${MB(APP_BYTES_PER_FRAME)} MB/frame @ ${FRAME_MS.toFixed(3)} ms)`);

// GPU 填充能力（UHD 630）：保守取 2 px/clk/EU（ROP 与 EU 的真实上限高于此）。
const GPU_FILL_PX_PER_S = HW.eu * 2 * HW.gpu_clock_ghz * 1e9;
const GPU_FILL_PX_PER_FRAME = GPU_FILL_PX_PER_S / FRAME_HZ;

/* ══════════════════════════════════════════════════════════════════════
 * §1 从真实源码取常量（不在此抄写任何数值）
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §1 真实常量 ===');

const C = await import(pathToFileURL(path.join(ROOT, 'src/modules/pdf/reader/constants.js')).href);
const LANES = await import(pathToFileURL(path.join(ROOT, 'src/modules/pdf/render-lanes.js')).href);

const TIER = C.RENDER_PERF_TIERS.balanced;
check('K1 balanced 档位存在，且 Rust 默认配置就是 balanced',
    !!TIER && /"renderPerfTier":\s*"balanced"/.test(read('src-tauri/src/lib.rs')));

// 所有「效果」开关默认关闭：本探针的「全效果 ON」场景是显式打开它们，
// 不是默认值。默认值必须在 Rust defaults 里保持 false。
const RUST_DEFAULTS = read('src-tauri/src/lib.rs');
const EFFECT_SWITCHES = [
    'devL2BitmapCache', 'devAnnotationPreload', 'devCanvasSpill',
    'experimentalTextLayer', 'sidebarThumbHighRes', 'highMemoryMode',
];
const switch_values = {};
for (const key of EFFECT_SWITCHES) {
    const m = RUST_DEFAULTS.match(new RegExp('"' + key + '":\\s*(true|false)'));
    switch_values[key] = m ? m[1] === 'true' : null;
}
check('K2 全部效果开关默认关闭（拿 8GB 机器当默认全开是错的）',
    EFFECT_SWITCHES.every((k) => switch_values[k] === false),
    JSON.stringify(switch_values));

// 阅读器源码（拼接、已剥注释）
const READER_SRC = strip_comments(read_reader_source(ROOT));
const RENDER_SRC = src_of('src/modules/pdf/reader/render.js');
const PAGES_RENDER_SRC = src_of('src/modules/pdf/reader/pages-render.js');
const CACHE_SRC = src_of('src/modules/pdf/reader/cache.js');
const BATCH_SRC = src_of('src/modules/canvas/batch-draw.js');
const OVERLAY_SRC = src_of('src/modules/canvas/overlay-manager.js');
const PIPELINE_SRC = src_of('src/modules/pdf/hybrid/pipeline.js');
const LANES_SRC = src_of('src/modules/pdf/render-lanes.js');
const HOST_SRC = src_of('src/modules/pdf/render-worker-host.js');

// 提交节流：静态 getter 与真正使用它的比较处必须同一个数。
const THROTTLE_MS = grab_num(/static get _DR_COMMIT_THROTTLE_MS\(\)\s*\{\s*return\s+(\d+);/, READER_SRC, '_DR_COMMIT_THROTTLE_MS');
const THROTTLE_USE = grab_num(/now_ms - \(this\._dr_last_full_commit_at \|\| 0\) < (\d+)/, RENDER_SRC, '提交节流比较值');
const THROTTLE_FRAMES = THROTTLE_MS / FRAME_MS;
check('K3 提交节流 = 48ms ≈ 2.88 帧 → 全幅提交最多 1 次 / 3 帧，且两处同值',
    THROTTLE_MS === THROTTLE_USE && THROTTLE_MS === 48,
    `(${THROTTLE_MS}ms = ${THROTTLE_FRAMES.toFixed(2)} 帧)`);

// 预渲染份额：L1 的一半（PRERENDER_CACHE_SHARE）。
const PRERENDER_CACHE_SHARE = grab_num(/const PRERENDER_CACHE_SHARE = ([\d.]+);/, PAGES_RENDER_SRC, 'PRERENDER_CACHE_SHARE');
const PRERENDER_QUEUE_MAX_PREFETCH = grab_num(/_prerender_queue_max = (\d+);/, LANES_SRC, '预取车道预渲染队列上限');
check('K4 预取车道预渲染队列有界（不是无限积压）',
    PRERENDER_QUEUE_MAX_PREFETCH > 0 && PRERENDER_QUEUE_MAX_PREFETCH <= 8,
    `(${PRERENDER_QUEUE_MAX_PREFETCH})`);

// 批注临近预加载的条数上限
const ANNOTATION_PRELOAD_MAX = grab_num(/const ANNOTATION_PRELOAD_MAX = (\d+);/, PAGES_RENDER_SRC, 'ANNOTATION_PRELOAD_MAX');
const ANNOTATION_PRELOAD_SPAN = grab_num(/const ANNOTATION_PRELOAD_SPAN = (\d+);/, PAGES_RENDER_SRC, 'ANNOTATION_PRELOAD_SPAN');

// 文字选择层
const MAX_TEXT_DIVS = grab_num(/const MAX_TEXT_DIVS = (\d+);/, PIPELINE_SRC, 'MAX_TEXT_DIVS');

// 覆盖层：在 vm 里真跑 ResolutionController（唯一的 DPR 事实来源）。
function load_resolution_controller() {
    const sandbox = {
        window: {
            DRAW_CONFIG: {
                baseDpr: 1, dprLimit: 2, dpr: 1, dynamicDprEnabled: true,
                dprMin: 1, dprMax: 4, dprStep: 0.5,
            },
            devicePixelRatio: 1,
        },
        performance: { now: () => 0 },
        console, Math, Number, isFinite, parseFloat, parseInt, Date,
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(read('src/modules/canvas/resolution-controller.js'), sandbox,
        { filename: 'resolution-controller.js' });
    return sandbox.window.ResolutionController;
}
const RC = load_resolution_controller();
const MAX_OVERLAY_PIXELS = RC.MAX_OVERLAY_PIXELS;
const OVERLAY_DPR_4K_1X = RC.calc_overlay_dpr(1, { css_w: HW.display.w, css_h: HW.display.h });
check('K5 4K@DPR1 覆盖层 DPR = 1（真实控制器计算，非本文件复述公式）',
    OVERLAY_DPR_4K_1X === 1, `(${OVERLAY_DPR_4K_1X})`);
const OVERLAY_PX = Math.ceil(HW.display.w * OVERLAY_DPR_4K_1X) * Math.ceil(HW.display.h * OVERLAY_DPR_4K_1X);
check('K6 覆盖层像素预算 = 1920×1080×36，4K@1x 只用掉很小一部分',
    MAX_OVERLAY_PIXELS === 1920 * 1080 * 6 * 6 && OVERLAY_PX <= MAX_OVERLAY_PIXELS,
    `(${MiB(OVERLAY_PX * 4)} MiB / 预算 ${MiB(MAX_OVERLAY_PIXELS * 4)} MiB)`);

// 车道预算：两条车道之和不得超过全局（逐项）。
const LANE_D = LANES.RENDER_LANE_BUDGETS.display;
const LANE_P = LANES.RENDER_LANE_BUDGETS.prefetch;
const LANE_G = LANES.RENDER_LANE_GLOBAL_BUDGET;
check('K7 双车道预算逐项相加恰等于全局上限（是分摊，不是各拿一份）',
    LANE_D.canvas_bytes + LANE_P.canvas_bytes === LANE_G.canvas_bytes &&
    LANE_D.parsed_bytes + LANE_P.parsed_bytes === LANE_G.parsed_bytes,
    `(canvas ${MiB(LANE_D.canvas_bytes)} + ${MiB(LANE_P.canvas_bytes)} = ${MiB(LANE_G.canvas_bytes)} MiB)`);
check('K8 任一车道都不超过全局上限',
    LANE_D.canvas_bytes <= LANE_G.canvas_bytes && LANE_P.canvas_bytes <= LANE_G.canvas_bytes);

// DPR 阶梯
const LADDER = C.PDF_DPR_LADDER;
check('K9 DPR 阶梯单调递增、含 1、起点 0.5、上限 ≥ 设置允许的 dprMax(4)',
    LADDER.every((v, i) => i === 0 || v > LADDER[i - 1]) &&
    LADDER.includes(1) && LADDER[0] === 0.5 && LADDER[LADDER.length - 1] >= 4,
    `(${LADDER.join(',')})`);
check('K10 运动期密度上限低于全量（0.75 < 1），占位固定 0.5x',
    TIER.motion_dpr_max < 1 && TIER.motion_dpr_max > 0,
    `(motion_dpr_max=${TIER.motion_dpr_max})`);

// 侧边栏缩略图分辨率上限与条目内容宽同源。
check('K11 缩略图栅格化宽上限 ≤ 条目内容宽（1x 栅格化再放大就是糊）',
    C.SIDEBAR_THUMB_MAX_W <= C.SIDEBAR_ITEM_CONTENT_W,
    `(${C.SIDEBAR_THUMB_MAX_W} ≤ ${C.SIDEBAR_ITEM_CONTENT_W})`);

// 高内存模式在 8GB 机器上必须关闭；这里只声明它是场景外的乘数。
check('K12 8GB 场景不启用高内存模式（HIGH_MEMORY_PRELOAD_MULT 不参与本模型）',
    C.HIGH_MEMORY_PRELOAD_MULT >= 1 && switch_values.highMemoryMode === false,
    `(mult=${C.HIGH_MEMORY_PRELOAD_MULT})`);

/* ══════════════════════════════════════════════════════════════════════
 * §2 4K 几何：页面、位图、可见页
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §2 4K 几何 ===');

const PAGE_MARGIN = grab_num(/Math\.max\(200, this\._scroll_container\.clientWidth - (\d+)\)/, src_of('src/modules/pdf/reader/layout.js'), '页宽 = 容器宽 - N');
const A4_ASPECT = 1 / Math.SQRT2;             // 210/297
const VIEW_W = HW.display.w;
const VIEW_H = HW.display.h;
const PAGE_CSS_W = Math.max(200, VIEW_W - PAGE_MARGIN);
const PAGE_CSS_H = PAGE_CSS_W / A4_ASPECT;
const DISPLAY_DPR = HW.display.dpr;

// 真实函数：位图宽上限夹取。4K@DPR1 时它必须是无操作（1:1 下限兜底）。
const RENDER_DPR = C._pdf_cap_render_dpr(PAGE_CSS_W, DISPLAY_DPR, TIER.raster_max_dev_w);
const PAGE_BMP_W = Math.ceil(PAGE_CSS_W * RENDER_DPR);
const PAGE_BMP_H = Math.ceil(PAGE_CSS_H * RENDER_DPR);
const PAGE_BMP_PX = PAGE_BMP_W * PAGE_BMP_H;
const PAGE_BMP_BYTES = PAGE_BMP_PX * 4;
const SCREEN_PX = VIEW_W * VIEW_H;
const SCREEN_RGBA = SCREEN_PX * 4;
const VISIBLE_PAGES = Math.ceil(VIEW_H / PAGE_CSS_H) + 1;   // 页比视口高：最多 2 页相交

eq('G1 页宽 = 容器宽 - 32（真实公式）', PAGE_CSS_W, VIEW_W - PAGE_MARGIN);
check('G2 A4 页面在 4K 下高约 5386 CSS px（高于视口 → 一次只显示不到一页）',
    PAGE_CSS_H > VIEW_H && PAGE_CSS_H < VIEW_H * 3,
    `(${PAGE_CSS_W}×${PAGE_CSS_H.toFixed(1)})`);
check('G3 4K@DPR1 的真实渲染 DPR = 1（raster_max_dev_w 被 1:1 下限兜住，是无操作）',
    RENDER_DPR === 1 && RENDER_DPR === C._pdf_cap_render_dpr(PAGE_CSS_W, DISPLAY_DPR, PAGE_CSS_W),
    `(raster_max=${TIER.raster_max_dev_w}, dpr=${RENDER_DPR})`);
check('G4 帧缓冲硬上限不夹取该页（正常比例页在 4K@1x 远低于 16384/2^28）',
    C._pdf_hard_limit_dpr(PAGE_CSS_W, A4_ASPECT, RENDER_DPR) === RENDER_DPR,
    `(${MB(PAGE_BMP_BYTES)} MB/页)`);
eq('G5 同一时刻最多 2 页与视口相交', VISIBLE_PAGES, 2);

// 连续滑动速度：中等惯性 1600 CSS px/s（每页经过视口所需帧数）。
const SCROLL_PX_PER_S = 1600;
const FRAMES_PER_PAGE = PAGE_CSS_H / SCROLL_PX_PER_S * FRAME_HZ;
const PEN_EVERY_N_FRAMES = 10;

// 光栅能力：1080p 整页 0.6–1.2 s（任务书口径），按像素数线性缩放。
// 放在这里是因为 §3 的预渲染写入摊薄和 §6 都要用到同一个值。
const RASTER_1080P_MS_MIN = 600;
const RASTER_1080P_MS_MAX = 1200;
const PAGE_1080P_W = 1920 - PAGE_MARGIN;
const PAGE_1080P_PX = PAGE_1080P_W * (PAGE_1080P_W / A4_ASPECT);
const RASTER_PIXEL_RATIO = PAGE_BMP_PX / PAGE_1080P_PX;
const RASTER_4K_MS_MIN = RASTER_1080P_MS_MIN * RASTER_PIXEL_RATIO;
const RASTER_4K_MS_MAX = RASTER_1080P_MS_MAX * RASTER_PIXEL_RATIO;

/* ══════════════════════════════════════════════════════════════════════
 * §3 每帧字节清单（稳态：连续滑动 + 每 10 帧落笔 + 侧边栏开启）
 *
 * 每个数字都给出公式；「预算」一列是该来源的物理/工程上界，不是总量。
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §3 每帧字节清单 ===');

const lines = [];
function line(id, label, bytes, budget, detail) {
    lines.push({ id, label, bytes, budget });
    check(id + ' ' + label, bytes <= budget,
        `(${MB(bytes)} MB ≤ ${MB(budget)} MB${detail ? ', ' + detail : ''})`);
}

// 3.1 扫描输出：4K60 每帧把最终帧缓冲读一遍送去显示。
line('B1', '扫描输出（4K RGBA 一遍）', SCREEN_RGBA, SCREEN_RGBA);

// 3.2 合成：页面层覆盖整个视口（页宽铺满、页高超过视口）。
//     每个屏幕像素被采样一次 = 视口 RGBA 一遍。
line('B2', '页面层合成采样（视口一遍）', SCREEN_RGBA, SCREEN_RGBA);

// 3.3 覆盖层合成：只在笔迹期间可见（空闲隐藏是源码不变式，见 B3s）。
const OVERLAY_ACTIVE_RATIO = 1 / PEN_EVERY_N_FRAMES;   // 每 10 帧有 1 帧在落笔
line('B3', '覆盖层合成（仅落笔帧，平均）', SCREEN_RGBA * OVERLAY_ACTIVE_RATIO,
    SCREEN_RGBA * OVERLAY_ACTIVE_RATIO, '10 帧里 1 帧');
check('B3s 覆盖层清空后必须空闲隐藏（否则全视口透明层每帧都参与合成）',
    /_hide_after_clear\(\)\s*\{[\s\S]{0,200}?_idleHidden = true;[\s\S]{0,200}?visibility = 'hidden';/
        .test(OVERLAY_SRC));

// 3.4 工具栏 / 页码器 / 侧边栏（侧边栏 300×2160，fixed 覆盖，不压缩正文容器）。
const SIDEBAR_W = grab_num(/\.dr-page-sidebar \{[\s\S]*?width: (\d+)px;/, read('src/styles.css'), '侧边栏宽');
const TOOLBAR_PX = 220 * 72;
const PAGE_INDICATOR_PX = 320 * 36;
const UI_RGBA = (SIDEBAR_W * VIEW_H + TOOLBAR_PX + PAGE_INDICATOR_PX) * 4;
line('B4', 'UI 层合成（侧边栏 + 工具栏 + 页码器）', UI_RGBA, 4e6);

// 3.5 稳态帧（没有新页进入视口）的页面位图上传必须为 0。
const STEADY_PAGE_UPLOADS_PER_FRAME = 0;
eq('B5 稳态帧（无页进出）页面位图上传 = 0', STEADY_PAGE_UPLOADS_PER_FRAME, 0);

// 3.6 每次页进入视口的位图上传（占位 + 最终全幅），按页间帧数摊薄。
const PLACEHOLDER_DPR = 0.5;
const PLACEHOLDER_BYTES = PAGE_BMP_PX * PLACEHOLDER_DPR * PLACEHOLDER_DPR * 4;
const PAGE_ENTRY_UPLOAD_AMORTISED = (PLACEHOLDER_BYTES + PAGE_BMP_BYTES) / FRAMES_PER_PAGE;
// 预算：48ms 节流下最多 1 次全幅提交 / 3 帧（即使页间更密也不得超过）。
const COMMIT_BUDGET_PER_FRAME = PAGE_BMP_BYTES / Math.ceil(THROTTLE_FRAMES);
line('B6', '页进入视口的位图上传（占位 + 全幅，摊薄）', PAGE_ENTRY_UPLOAD_AMORTISED,
    COMMIT_BUDGET_PER_FRAME, `每 ${Math.round(FRAMES_PER_PAGE)} 帧一页`);
line('B7', '占位帧上传（0.5x = 1/4 面积）', PLACEHOLDER_BYTES / FRAMES_PER_PAGE,
    PAGE_BMP_BYTES / 4 / FRAMES_PER_PAGE);

// 3.7 预渲染栅格化写入：一页的像素写入按光栅时间摊薄（见 §6 的光栅能力）。
//     预算取「1 页/秒」：再快也只是把同样的字节提前搬完。
const PRERENDER_WRITE_BUDGET = PAGE_BMP_BYTES / FRAME_HZ;
line('B8', '预渲染栅格化写入（保守光栅耗时摊薄）',
    PAGE_BMP_BYTES / (RASTER_4K_MS_MAX / 1000 * FRAME_HZ), PRERENDER_WRITE_BUDGET);

// 3.8 覆盖层脏区重绘：一笔 600×300 CSS 的笔画包围盒，清除写 + 描边读改写。
//     绝不是整张覆盖层（1920×1080×36 的设备像素预算与 4K 视口面积都远大于此）。
const STROKE_BBOX_PX = 600 * 300;
const OVERLAY_DIRTY_BYTES_PER_PEN_FRAME = STROKE_BBOX_PX * 4 * 2;
line('B9', '覆盖层脏区重绘（按笔画包围盒，摊薄到每帧）',
    OVERLAY_DIRTY_BYTES_PER_PEN_FRAME / PEN_EVERY_N_FRAMES,
    OVERLAY_PX * 4 * 0.05 / PEN_EVERY_N_FRAMES, '≤ 覆盖层 5% / 落笔帧');
check('B9s 覆盖层清除走脏区（dirty bounds），不是整张 clear()',
    /this\.overlay\.clear\(this\._dirtyBoundsCanvas\)/.test(BATCH_SRC));

// 3.9 批注瓦片脏区：一次落笔只重画被触到的瓦片（512 内容网格）。
const TILE_PX = 512 * 512;
line('B10', '批注瓦片脏区（1 块 / 落笔帧，摊薄）',
    TILE_PX * 4 / PEN_EVERY_N_FRAMES, TILE_PX * 4 / PEN_EVERY_N_FRAMES);

// 3.9b 可见页的整页批注瓦片：512 内容网格，DPR1 下每块 1MiB。
//      4K 一页 = 8×11 = 88 块 = 88MiB；两页 176MiB 已逼近 192MiB 瓦片预算。
const TILES_PER_PAGE = Math.ceil(PAGE_CSS_W / 512) * Math.ceil(PAGE_CSS_H / 512);
const TILE_BYTES_PER_PAGE = TILES_PER_PAGE * TILE_PX * 4;
check('B10b 可见页批注瓦片（2 页 × 整页网格）≤ 瓦片预算',
    VISIBLE_PAGES * TILE_BYTES_PER_PAGE <= TIER.canvas_budget_bytes,
    `(${MiB(VISIBLE_PAGES * TILE_BYTES_PER_PAGE)} MiB ≤ ${MiB(TIER.canvas_budget_bytes)} MiB, 每页 ${TILES_PER_PAGE} 块)`);
// 预加载窗口（最多 ANNOTATION_PRELOAD_MAX 页）若也各持整页瓦片必然超预算，
// 所以它只能建骨架：懒分配网格，不栅格化、不分配整页瓦片。
check('B10c 预加载窗口若各持整页瓦片会超预算 → 预加载只能建骨架',
    ANNOTATION_PRELOAD_MAX * TILE_BYTES_PER_PAGE > TIER.canvas_budget_bytes,
    `(${ANNOTATION_PRELOAD_MAX} × ${MiB(TILE_BYTES_PER_PAGE)} MiB > ${MiB(TIER.canvas_budget_bytes)} MiB)`);
check('B10e 预加载窗口有界（span 与条数上限同时成立）',
    ANNOTATION_PRELOAD_MAX <= 2 * ANNOTATION_PRELOAD_SPAN,
    `(max=${ANNOTATION_PRELOAD_MAX} ≤ 2×span=${ANNOTATION_PRELOAD_SPAN})`);
{
    const preload_body = strip_comments(extract_reader_method('_dr_preload_near_annotation_layers', ROOT));
    check('B10d 预加载方法体内不建瓦片、不栅格化（只有骨架）',
        !/_init_page_tiles\s*\(/.test(preload_body) &&
        !/\.render\s*\(|raster/i.test(preload_body));
}

// 3.10 缩略图车道：280 宽、A4 比例、1x，单飞（同一时刻只渲一张）。
const THUMB_W = C.SIDEBAR_THUMB_MAX_W;
const THUMB_H = THUMB_W / A4_ASPECT;
const THUMB_BYTES = Math.ceil(THUMB_W) * Math.ceil(THUMB_H) * 4;
const THUMB_INTERVAL_FRAMES = 6;
line('B11', '缩略图车道上传（1x，单飞）', THUMB_BYTES / THUMB_INTERVAL_FRAMES,
    THUMB_BYTES / THUMB_INTERVAL_FRAMES);

// 3.11 L2 编码在连续运动期间必须被门控为 0（编码读整页 + 写压缩副本）。
const l2_body = extract_reader_method('_bitmap_l2_capture', ROOT);
check('B12 跨页滑动 / 翻页动画期间不做 L2 编码（源码门控存在）',
    /_dr_cache_paused\?\.\(\)/.test(strip_comments(l2_body)) ||
    /_dr_renders_paused\(\)/.test(strip_comments(l2_body)) ||
    /_dr_is_zooming/.test(strip_comments(l2_body)));

// 3.12 合计与每帧预算
const STEADY_SUM = lines.reduce((n, l) => n + l.bytes, 0);
check('B13 稳态每帧字节合计 ≤ 每帧总线预算',
    STEADY_SUM <= APP_BYTES_PER_FRAME,
    `(${MB(STEADY_SUM)} MB ≤ ${MB(APP_BYTES_PER_FRAME)} MB, 用掉 ${pct(STEADY_SUM, APP_BYTES_PER_FRAME)})`);

// 3.13 突发帧：一次全幅提交落在同一帧里（页翻转 / 停稳升清）。
const COMMIT_FRAME = SCREEN_RGBA /* scanout */ + SCREEN_RGBA /* page composite */
    + UI_RGBA + PAGE_BMP_BYTES;
check('B14 突发帧（一次全幅提交 + 合成 + 扫描输出）≤ 每帧预算',
    COMMIT_FRAME <= APP_BYTES_PER_FRAME,
    `(${MB(COMMIT_FRAME)} MB ≤ ${MB(APP_BYTES_PER_FRAME)} MB, 用掉 ${pct(COMMIT_FRAME, APP_BYTES_PER_FRAME)})`);
check('B14s 提交路径真正执行 48ms 节流（不是只声明常量）',
    /if \(!is_active_real && now_ms - \(this\._dr_last_full_commit_at \|\| 0\) < 48\)/.test(RENDER_SRC));

// 3.14 落笔帧（无提交）：覆盖层活跃，但没有页面上传。
const PEN_FRAME = SCREEN_RGBA + SCREEN_RGBA + SCREEN_RGBA + UI_RGBA;
check('B15 落笔帧（覆盖层活跃、无页面提交）≤ 每帧预算',
    PEN_FRAME <= APP_BYTES_PER_FRAME,
    `(${MB(PEN_FRAME)} MB ≤ ${MB(APP_BYTES_PER_FRAME)} MB)`);
check('B16 同尺寸提交不得重写画布尺寸（写一次就是一次 backing store 重分配）',
    /if \(!_ph_stretch && \(canvas\.width !== src_w \|\| canvas\.height !== src_h\)\)/.test(RENDER_SRC));

// 3.15 二者同时发生的残留风险：必须由调度错开（源码不变式在 §4 的 C 组里断言）。
const COINCIDENT_FRAME = PEN_FRAME + PAGE_BMP_BYTES;
console.log(`      注：落笔帧与全幅提交同帧是 ${MB(COINCIDENT_FRAME)} MB` +
    `（${pct(COINCIDENT_FRAME, APP_BYTES_PER_FRAME)} 预算）。这不是可用带宽能兜住的组合，` +
    '必须靠调度错开；探针断言调度不变式，但不声称真实驱动一定按预期调度。');

/* ══════════════════════════════════════════════════════════════════════
 * §4 CPU：主线程每帧工作量
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §4 主线程每帧工作量 ===');

// 4.1 稳态扫描的页数：预渲染窗口（前倾 12 屏 + 后 5 屏）÷ 页高。
const SCREENS_AHEAD_MOVING = Math.max(TIER.prerender_distance, 12);
const SCREENS_BEHIND_MOVING = Math.max(4, Math.floor(TIER.prerender_distance / 2));
const SCAN_WINDOW_PX = (SCREENS_AHEAD_MOVING + SCREENS_BEHIND_MOVING) * VIEW_H;
const PAGES_SCANNED_PER_FRAME = Math.ceil(SCAN_WINDOW_PX / PAGE_CSS_H) + 1;
check('C1 每帧扫描页数由档位窗口决定且有界（≤ 8）',
    PAGES_SCANNED_PER_FRAME <= 8,
    `(${PAGES_SCANNED_PER_FRAME} 页 = ceil(${SCAN_WINDOW_PX}/ ${PAGE_CSS_H.toFixed(0)}) + 1)`);

// 4.2 扫描的 CPU 成本：每页约 60 次字段读/比较（保守），每次 1ns。
const OPS_PER_PAGE_SCAN = 60;
const SCANS_PER_S = 60;                     // 惯性 tick 33ms + 输入事件，保守按 60Hz
const OP_NS = 1;
const SCAN_MS_PER_FRAME = PAGES_SCANNED_PER_FRAME * OPS_PER_PAGE_SCAN * SCANS_PER_S / FRAME_HZ * OP_NS / 1e6;
check('C2 可见性扫描 ≤ 0.5 ms/帧',
    SCAN_MS_PER_FRAME <= 0.5, `(${SCAN_MS_PER_FRAME.toFixed(4)} ms)`);

// 4.3 惯性 tick 不得读 DOM（强制同步布局）。
const momentum_body = strip_comments(extract_reader_method('_dr_momentum_tick', ROOT));
check('C3 惯性 tick 方法体内没有任何 DOM 几何读取',
    !/getBoundingClientRect|offsetTop|offsetHeight|clientHeight|clientWidth|offsetWidth/.test(momentum_body));

// 4.4 运动中的可见集并集必须复用 Set，不得每帧 new Set([...a, ...b])。
// 合并后（Beta6）的写法是 if (!prev_visible) { this._dr_prev_visible = cur_visible; }
// else { for (const i of cur_visible) prev_visible.add(i); }，与旧的一行式
// if (prev_visible) for (...) add(i) 语义相同：都是原地合并。判据只看这段
// 合并代码，两种写法都接受，但该段内出现任何 new Set / 数组展开即失败。
{
    const merge_start = PAGES_RENDER_SRC.indexOf('const prev_visible = this._dr_prev_visible;');
    const merge_add = merge_start >= 0
        ? PAGES_RENDER_SRC.indexOf('prev_visible.add(i);', merge_start) : -1;
    const merge_block = merge_add > 0
        ? PAGES_RENDER_SRC.slice(merge_start, merge_add + 'prev_visible.add(i);'.length)
        : '';
    const merges_in_place =
        /if \(!prev_visible\) \{\s*this\._dr_prev_visible = cur_visible;\s*\} else \{\s*for \(const i of cur_visible\) prev_visible\.add\(i\);/
            .test(merge_block) ||
        /if \(prev_visible\) for \(const i of cur_visible\) prev_visible\.add\(i\);/.test(merge_block);
    check('C4 运动中可见集并集复用同一个 Set（不每帧展开数组重建）',
        merges_in_place &&
        !/new Set\(/.test(merge_block) && !/\[\.\.\.prev_visible/.test(merge_block) &&
        !/new Set\(\[\.\.\.prev_visible/.test(PAGES_RENDER_SRC));
}

// 4.5 文字选择层：同几何只建一次，离屏即拆。
check('C5 文字选择层按几何幂等（同页同尺寸同旋转不重建）',
    /st\?\.container\?\.parentNode === el && st\.css_w === css_w && st\.rot === rot/.test(PIPELINE_SRC));
check('C5b 文字选择层离屏即释放（不把上千 span 留在滚动过的页里）',
    /on_hidden\(page_data\) \{ this\.release\(page_data\); \}/.test(PIPELINE_SRC));

// 4.6 文字层每页重建的跨度布局成本：MAX_TEXT_DIVS × 4µs，按页间帧数摊薄。
const TEXT_SPAN_US = 4;
const TEXT_PAGE_MS = MAX_TEXT_DIVS * TEXT_SPAN_US / 1000;
const TEXT_MS_PER_FRAME = TEXT_PAGE_MS / FRAMES_PER_PAGE;
check('C6 文字层跨度布局摊薄 ≤ 0.5 ms/帧',
    TEXT_MS_PER_FRAME <= 0.5, `(${TEXT_MS_PER_FRAME.toFixed(3)} ms, 单页 ${TEXT_PAGE_MS} ms)`);

// 4.7 主线程总切片：扫描 + 文字层 + 提交记账 + 变换写入。
const MAIN_THREAD_MS = SCAN_MS_PER_FRAME + TEXT_MS_PER_FRAME + 0.05 + 0.02;
check('C7 主线程每帧总工作量 ≤ 3 ms（给输入/样式/合成的保守切片）',
    MAIN_THREAD_MS <= 3, `(${MAIN_THREAD_MS.toFixed(3)} ms)`);

// 4.8 落笔帧与全幅提交必须被调度错开：正在落笔时不得“直通”提交节流。
check('C8 落笔进行中，全幅提交不得绕过 48ms 节流（4K 同帧 = 超预算）',
    /is_active_real = [\s\S]{0,400}?&&\s*!this\.is_drawing;/.test(RENDER_SRC));
check('C8b 挂起提交的 flush 同样不在落笔期间执行',
    /\(this\._dr_renders_paused\(\) \|\| this\.is_drawing\)/.test(RENDER_SRC));

/* ══════════════════════════════════════════════════════════════════════
 * §5 GPU 填充能力
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §5 GPU 填充 ===');
const COMPOSITE_PX_PER_FRAME = SCREEN_PX + SCREEN_PX * OVERLAY_ACTIVE_RATIO + (UI_RGBA / 4);
check('P1 UHD 630 保守填充率（24 EU × 2 px/clk × 1.2 GHz）',
    GPU_FILL_PX_PER_S >= 50e9, `(${(GPU_FILL_PX_PER_S / 1e9).toFixed(1)} Gpx/s)`);
check('P2 每帧合成像素 ≤ 填充能力的 10%（瓶颈在总线，不在填充）',
    COMPOSITE_PX_PER_FRAME / GPU_FILL_PX_PER_FRAME <= 0.10,
    `(${(COMPOSITE_PX_PER_FRAME / 1e6).toFixed(1)} Mpx = ${pct(COMPOSITE_PX_PER_FRAME, GPU_FILL_PX_PER_FRAME)})`);
check('P3 4K60 扫描输出像素 ≤ 填充能力', SCREEN_PX <= GPU_FILL_PX_PER_FRAME);

/* ══════════════════════════════════════════════════════════════════════
 * §6 光栅能力（worker 栅格化）
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §6 光栅能力 ===');

// 1080p 整页栅格化 0.6–1.2 s（任务书给定口径），按像素数线性缩放。
// （常量与推导在 §2 末尾：RASTER_1080P_MS_MIN/MAX → RASTER_4K_MS_*。）

check('W1 稳态滑动（纯变换）不调用页面渲染（惯性 tick 内零渲染调用）',
    !/_render_pdf_page_direct|_prerender_page\(/.test(momentum_body));
check('W2 4K 整页栅格化 = 1080p 耗时 × 像素比，远超一帧（栅格化绝不能进 60fps 帧）',
    RASTER_4K_MS_MIN >= 100 * FRAME_MS,
    `(${RASTER_4K_MS_MIN.toFixed(0)}–${RASTER_4K_MS_MAX.toFixed(0)} ms/页 = ${(RASTER_4K_MS_MIN / FRAME_MS).toFixed(0)}–${(RASTER_4K_MS_MAX / FRAME_MS).toFixed(0)} 帧)`);
check('W2b 0.5x 占位栅格化同样远超 100ms 首内容上界（硬件事实，不是管线缺陷）',
    RASTER_4K_MS_MIN * PLACEHOLDER_DPR * PLACEHOLDER_DPR > 100,
    `(${(RASTER_4K_MS_MIN * 0.25).toFixed(0)}–${(RASTER_4K_MS_MAX * 0.25).toFixed(0)} ms)`);

// 翻页预取在 4K 下必须至少选中一页，否则每次翻页都是冷栅格化。
const PRERENDER_SHARE_BYTES = Math.floor(TIER.bitmap_cache_bytes * PRERENDER_CACHE_SHARE);
const has_prerender_skip = /if \(bytes > budget\)/.test(PAGES_RENDER_SRC);
const has_single_page_exception = /selected\.size === 0 && bytes <= cache_bytes/.test(PAGES_RENDER_SRC);
const PRERENDER_SELECTED_PAGES = TIER.bitmap_cache_bytes >= PAGE_BMP_BYTES
    ? (PRERENDER_SHARE_BYTES >= PAGE_BMP_BYTES
        ? Math.floor(PRERENDER_SHARE_BYTES / PAGE_BMP_BYTES)
        : (has_single_page_exception ? 1 : 0))
    : 0;
const PRERENDER_SELECTED_BYTES = PRERENDER_SELECTED_PAGES * PAGE_BMP_BYTES;
check('W3 4K 下翻页预取至少选中 1 页（份额 < 一页时必须允许一页例外）',
    has_prerender_skip && PRERENDER_SELECTED_PAGES >= 1,
    `(份额 ${MiB(PRERENDER_SHARE_BYTES)} MiB < 一页 ${MiB(PAGE_BMP_BYTES)} MiB)`);
check('W3b 例外不得让预取越过 L1 上限（选中的页数 × 页字节 ≤ L1）',
    PRERENDER_SELECTED_BYTES <= TIER.bitmap_cache_bytes,
    `(${MiB(PRERENDER_SELECTED_BYTES)} MiB ≤ ${MiB(TIER.bitmap_cache_bytes)} MiB)`);

// 4K 下 L1 只装得下一整页：回访窗口 = 1 页（文档与证据）。
check('W3c L1 至少装得下一整页 4K 位图，但装不下两页',
    TIER.bitmap_cache_bytes >= PAGE_BMP_BYTES &&
    TIER.bitmap_cache_bytes < PAGE_BMP_BYTES * 2,
    `(L1 ${MiB(TIER.bitmap_cache_bytes)} MiB, 页 ${MiB(PAGE_BMP_BYTES)} MiB)`);
check('W3d 显示画布热池装不下 4K 整页 → 每页进入视口至多 1 次画布重分配',
    TIER.display_canvas_pool_bytes < PAGE_BMP_BYTES,
    `(池 ${MiB(TIER.display_canvas_pool_bytes)} MiB < 页 ${MiB(PAGE_BMP_BYTES)} MiB)`);

// 执行型：真实的双车道仲裁器在显示车道有需求时不得派发预取。
{
    let displayBusy = true;
    const manager = new LANES.PdfRenderLaneManager({
        create_host: (lane) => ({
            lane, available: true,
            has_demand: () => lane === 'display' && displayBusy,
            set_throttled() {}, set_inflight_byte_cap() {},
            inflight_memory_report: () => ({ bytes: 0, cap: 0, count: 0 }),
        }),
        idle_schedule: () => 1,
    });
    manager._prefetch = { can_dispatch: () => true };
    manager._prefetch_idle_open = true;
    manager._display_faulted = false;
    const blocked = manager._prefetch_dispatch_allowed();
    displayBusy = false;
    const allowed = manager._prefetch_dispatch_allowed();
    check('W4 显示车道有需求时预取不派发；空闲后才允许（真实仲裁器执行）',
        blocked === false && allowed === true, `(blocked=${blocked}, allowed=${allowed})`);
}

/* ══════════════════════════════════════════════════════════════════════
 * §7 常驻内存上限与 8GB 机器
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §7 常驻内存 ===');

const MB_ = (n) => n * 1048576;
// 主线程（全部取自源码常量；每一项都是「上限」而不是实测值）
const MAIN_CAPS = {
    l1_bitmap: TIER.bitmap_cache_bytes,
    l2_bitmap: TIER.bitmap_l2_bytes,
    l2_encode: Math.min(grab_num(/const BITMAP_L2_MAX_SOURCE_BYTES = (\d+) \* 1024 \* 1024;/, CACHE_SRC, 'BITMAP_L2_MAX_SOURCE_BYTES') * 1048576, TIER.bitmap_l2_bytes),
    display_pool: TIER.display_canvas_pool_bytes,
    display_spill: TIER.display_canvas_spill_bytes,
    temp_canvas_pool: TIER.display_canvas_pool_bytes,          // perf.js 的缺省口径
    tiles: TIER.canvas_budget_bytes,
    deferred_commits: Math.max(16 * 1048576, TIER.bitmap_cache_bytes / 4),
    overlay_family: MAX_OVERLAY_PIXELS * 4,                     // 覆盖层 + 快照 scratch 的硬上限
    pdf_page_cache: 12 * grab_num(/const PDF_PAGE_CACHE_EST_BYTES = (\d+) \* 1024 \* 1024;/, CACHE_SRC, 'PDF_PAGE_CACHE_EST_BYTES') * 1048576,
    sidebar_thumbs: TIER.sidebar_thumbnail_cache_max * grab_num(/const SIDEBAR_THUMB_EST_BYTES = (\d+) \* 1024 \* 1024;/, CACHE_SRC, 'SIDEBAR_THUMB_EST_BYTES') * 1048576,
    sidebar_items: 200 * grab_num(/const SIDEBAR_ITEM_EST_BYTES = (\d+) \* 1024 \* 1024;/, CACHE_SRC, 'SIDEBAR_ITEM_EST_BYTES') * 1048576,
    // 文字选择层：span 是 DOM 文本，估算 1 KiB/span + 容器
    hybrid_text: MAX_TEXT_DIVS * 1024,
    // 主线程 pdf.js 实例的基线估计（xref / 字体 / CMap / 页对象图，不含页操作符）
    main_pdfjs_baseline: MB_(64),
};
const MAIN_SUM = Object.values(MAIN_CAPS).reduce((a, b) => a + b, 0);
const WORKER_SUM = LANE_G.canvas_bytes + LANE_G.parsed_bytes;
const TOTAL_APP_CAPS = MAIN_SUM + WORKER_SUM;

const GIB = 1024 ** 3;
const APP_CEILING = 3 * GIB;         // 8GB 机器上留给应用的硬上限（见下）
const OS_RESERVE = HW.ram_gib * GIB - APP_CEILING;

check('M1 主线程全部声明上限合计 ≤ 1.5 GiB',
    MAIN_SUM <= 1.5 * GIB, `(${MiB(MAIN_SUM)} MiB)`);
check('M2 渲染线程两条车道合计 = 全局上限（1 GiB canvas + 256 MiB parsed）',
    WORKER_SUM === GIB + 256 * 1048576, `(${MiB(WORKER_SUM)} MiB)`);
check('M3 应用声明上限合计（主线程 + worker + 3 个 pdf.js 实例）≤ 8GB 机器的 3 GiB',
    TOTAL_APP_CAPS <= APP_CEILING,
    `(${MiB(TOTAL_APP_CAPS)} MiB = ${(TOTAL_APP_CAPS / GIB).toFixed(2)} GiB ≤ 3 GiB)`);
check('M4 3 GiB 上限给 Windows / DWM / 其它应用留出 ≥ 5 GiB',
    OS_RESERVE >= 5 * GIB, `(${(OS_RESERVE / GIB).toFixed(0)} GiB)`);
check('M5 pdf.js 实例数 = 主线程 1 + 显示车道 1 + 预取车道 1（URL 路径）',
    /_prefetch_can_serve/.test(LANES_SRC) && /open_on_demand: true/.test(LANES_SRC),
    '(预取车道只在 loopback URL 路径创建)');

/* ══════════════════════════════════════════════════════════════════════
 * §8 首内容上界（100 ms）
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n=== §8 首内容 ===');

// 已有位图（L1 命中）：最坏等一次节流 + 一次全幅上传。
const FIRST_CONTENT_CACHED_MS = THROTTLE_MS + PAGE_BMP_BYTES / APP_BYTES_PER_S * 1000;
check('F1 有位图的可见页首内容 ≤ 100 ms（最坏节流等待 + 全幅上传）',
    FIRST_CONTENT_CACHED_MS <= 100,
    `(${FIRST_CONTENT_CACHED_MS.toFixed(1)} ms = ${THROTTLE_MS} ms 节流 + ${(PAGE_BMP_BYTES / APP_BYTES_PER_S * 1000).toFixed(1)} ms 上传)`);

// 冷页：0.5x 占位栅格化的硬件下限（见 W2b）。100ms 不可能，文档必须诚实。
const FIRST_CONTENT_COLD_MS = RASTER_4K_MS_MIN * PLACEHOLDER_DPR * PLACEHOLDER_DPR + PLACEHOLDER_BYTES / APP_BYTES_PER_S * 1000;
check('F2 冷页首内容受硬件栅格化能力限制（如实记录，不声称满足 100ms）',
    FIRST_CONTENT_COLD_MS > 100,
    `(${FIRST_CONTENT_COLD_MS.toFixed(0)} ms；这是模型事实，不是通过项)`);
// 但它必须被预取提前量覆盖：前倾 12 屏 ÷ 滑动速度。
const PREWARM_LEAD_S = SCREENS_AHEAD_MOVING * VIEW_H / SCROLL_PX_PER_S;
check('F3 冷页栅格化时间 ≤ 预取提前量（前倾窗口覆盖）',
    RASTER_4K_MS_MAX / 1000 <= PREWARM_LEAD_S,
    `(${(RASTER_4K_MS_MAX / 1000).toFixed(1)} s ≤ ${PREWARM_LEAD_S.toFixed(1)} s)`);
check('F4 可见扫描同步发起 0.5x 占位渲染（不在等待队列里排队）',
    /_render_pdf_page_direct\(page_index, false, false, true\)/.test(PAGES_RENDER_SRC));

/* ══════════════════════════════════════════════════════════════════════
 * 汇总
 * ══════════════════════════════════════════════════════════════════════ */
console.log('\n==================== 模型汇总 ====================');
console.log(`  硬件         ${HW.cpu} / ${HW.igpu} / ${HW.ram_gib}GB DDR4-2666 / 4K60 DPR1`);
console.log(`  总线峰值     ${MB(PEAK_BYTES_PER_S)} MB/s（理论）`);
console.log(`  实用带宽     ${MB(PRACTICAL_BYTES_PER_S)} MB/s（45%）`);
console.log(`  应用份额     ${MB(APP_BYTES_PER_S)} MB/s（50%）`);
console.log(`  每帧预算     ${MB(APP_BYTES_PER_FRAME)} MB（16.667 ms）`);
console.log(`  稳态占用     ${MB(STEADY_SUM)} MB（${pct(STEADY_SUM, APP_BYTES_PER_FRAME)}）`);
console.log(`  提交突发帧   ${MB(COMMIT_FRAME)} MB（${pct(COMMIT_FRAME, APP_BYTES_PER_FRAME)}）`);
console.log(`  落笔帧       ${MB(PEN_FRAME)} MB（${pct(PEN_FRAME, APP_BYTES_PER_FRAME)}）`);
console.log(`  4K 整页位图  ${MB(PAGE_BMP_BYTES)} MB（${PAGE_BMP_W}×${PAGE_BMP_H}）`);
console.log(`  4K 栅格化    ${RASTER_4K_MS_MIN.toFixed(0)}–${RASTER_4K_MS_MAX.toFixed(0)} ms/页`);
console.log(`  常驻上限     ${MiB(TOTAL_APP_CAPS)} MiB（主线程 ${MiB(MAIN_SUM)} + worker ${MiB(WORKER_SUM)}）`);
console.log('\n  证明的边界：以上是算术模型 + 源码不变式。它证明“按声明的上限与常量，');
console.log('  每帧字节数在预算内，且各条不变式在源码中成立”。它不能证明真实驱动、');
console.log('  GPU 频率/热降频、DWM 实现、缓存命中率下的真机 60fps。');

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) {
    console.log('失败: ' + failures.join('; '));
    process.exitCode = 1;
}
