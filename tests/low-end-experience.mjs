/**
 * low-end-experience.mjs —— 低端机体验（i5 7 代级及以下：4 逻辑核 / 核显 /
 * 1080p DPR1 / renderPerfTier='low'）的执行型守卫。
 *
 * 目的：把「低端机可用的体验」钉成可失败的不变量，防止后续以「优化」为名的
 * 改动（堆缓存、加线程、把扫描做成 O(N)、默认打开开发者缓存开关）把这类机器
 * 变成卡顿。全部断言都执行真实代码（源码切片 + mock），不是纯正则。
 *
 * 覆盖：
 *   A. low 档预算：档位快照、开发者开关默认关、逐字段 ≤ low、声明常驻字节总账
 *   B. 1080p DPR1 画布开销：60 页滚动/翻页模拟的重分配次数与常驻上限
 *   C. 每帧主线程成本：可见性扫描 + 期望参数路径，200 页 vs 2000 页同视口同窗口
 *   D. 线程数：低配会话创建的 worker 实例有界；预取车道懒创建且受 __devPrerender
 *      开关约束（2026-12-26 AGENTS.md 探针决策 C：默认不创建，开关打开仍工作）
 *   E. 总线/内存压力模型：默认关闭时低于天花板，打开开发者开关即越界（反证）
 *   F. 恢复：长滚动 + 内存压力后所有临时缓冲回到上限以内，总账无 over/count_over
 *
 * 说明：C 的 _on_page_visible 用桩代替（真实方法体巨大且依赖整棵 DOM），但桩里
 * 执行的是真实的 _pdf_desired_render_params + _page_vis_key，每帧成本的主要驱动
 * 项都在真实代码里。D 只统计**应用自己创建的 Worker**；pdf.js 库内部再起的解析
 * worker（主线程一份、每个渲染 worker 内一份）属于库实现，不计入也不受本守卫约束。
 *
 * 用法：node tests/low-end-experience.mjs
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';
import {
    RENDER_PERF_TIERS, RENDER_PERF_TIER_NAMES,
    _pdf_raster_limit, _pdf_cap_render_dpr, _pdf_quantize_render_dpr, _pdf_hard_limit_dpr,
    NAV_PRERENDER_DISTANCE,
} from '../src/modules/pdf/reader/constants.js';
import { PdfRenderLaneManager, RENDER_LANE_BUDGETS, RENDER_LANE_GLOBAL_BUDGET }
    from '../src/modules/pdf/render-lanes.js';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';
import { MaintenanceWorkerHost } from '../src/modules/pdf/maintenance-worker-host.js';

const SRC = read_reader_source();
const MB = 1024 * 1024;

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}
const section = (t) => console.log('\n=== ' + t + ' ===');

/* ══════════ 源码切片工具 ══════════ */

/** 按方法名抠出方法体（大括号配平）。找不到/不唯一都当场抛错，绝不返回空串。 */
function slice_method(src, name) {
    const re = new RegExp('(?:^|\\n)    (?:async )?' + name + '\\s*\\([^)]*\\)\\s*\\{');
    const hits = [...src.matchAll(new RegExp(re.source, 'g'))];
    if (hits.length !== 1) throw new Error(`slice_method: ${name} matched ${hits.length} times`);
    const start = hits[0].index + (hits[0][0].startsWith('\n') ? 1 : 0);
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
    }
    throw new Error('slice_method: unbalanced ' + name);
}

/** 读出一份模块级 const 的**源码真值**（数值/数组/对象都能读）。 */
function read_const(src, name) {
    const m = new RegExp('const ' + name + '\\s*=\\s*([^;]+);').exec(src);
    if (!m) throw new Error('read_const: missing ' + name);
    return new Function('return (' + m[1] + ');')();
}

/** 把方法体装进对象字面量执行，返回该方法的函数值。 */
function make_method(src, name, params = [], values = []) {
    const body = slice_method(src, name);
    return new Function(...params,
        'return ({' + body + '})[' + JSON.stringify(name) + '];')(...values);
}

/* window 桩：C 的 _calculate_adaptive_dpr 读全局 window.ResolutionController；
   F 的内存压力信号走同一个对象。 */
let memory_pressured = false;
const WIN = {
    state: {},
    ResolutionController: {
        calc_tile_dpr: () => 1,
        is_memory_pressured: () => memory_pressured,
    },
};
globalThis.window = WIN;

/* ══════════ A. low 档预算 ══════════ */
section('A. low 档预算与总账');

const EXTREME_LOW_SPEC = read_const(SRC, 'EXTREME_LOW_SPEC');
const PREMOUNT_NEAR_PAGES = 5;
const HIGH_MEMORY_PRELOAD_MULT = 3;
const apply_tier_src = slice_method(SRC, 'apply_perf_tier');
// 聚合纹理预算上限：apply_perf_tier 会用它对 L1/L2/显示池/瓦片四项按比例缩放，
// 所以沙箱必须注入**源码真值**（从 constants.js 解析），不能本地重抄。
const TEXTURE_BUDGET_CAP_BYTES = read_const(SRC, 'TEXTURE_BUDGET_CAP_BYTES');
function make_apply_tier(win) {
    return new Function(
        'RENDER_PERF_TIERS', 'RENDER_PERF_TIER_NAMES', 'PREMOUNT_NEAR_PAGES',
        'HIGH_MEMORY_PRELOAD_MULT', 'EXTREME_LOW_SPEC', 'TEXTURE_BUDGET_CAP_BYTES', 'window',
        'return ({' + apply_tier_src + '}).apply_perf_tier;'
    )(RENDER_PERF_TIERS, RENDER_PERF_TIER_NAMES, PREMOUNT_NEAR_PAGES,
        HIGH_MEMORY_PRELOAD_MULT, EXTREME_LOW_SPEC, TEXTURE_BUDGET_CAP_BYTES, win);
}

function make_tier_reader() {
    return {
        is_open: false,
        _render_host: null,
        _canvas_pool: [{ width: 100, height: 100 }, { width: 100, height: 100 }, { width: 100, height: 100 }],
        _canvas_pool_max: 99,
        _display_canvas_pool: [1, 2, 3].map(() => ({ width: 100, height: 100, __pooled: true })),
        _display_canvas_pool_bytes: 3 * 100 * 100 * 4,
        _display_canvas_pool_max_count: 99,
        _display_canvas_spill: [],
        _bitmap_cache_clear() { this._cache_clears = (this._cache_clears || 0) + 1; },
        _enforce_canvas_budget() { this._budget_runs = (this._budget_runs || 0) + 1; },
    };
}

/* 低端机参数快照：这是**故意写死**的第二份期望值。改动 low 档必须同时改这里，
   并说明为什么低端机还能承受；否则守卫变红。 */
const LOW_SNAPSHOT = {
    // 低配清晰度上限上调（2026-12）：只放宽「放大余量 / 位图宽上限」，不增加任何
    // 常驻缓存。1080p@DPR1 的静止页仍由 1:1 下限决定（结果不变），只在 HiDPI 屏
    // 与放大阅读时允许更清晰；单页位图变大时 L1/瓦片等硬上限照样强制驱逐或拒绝。
    raster_max_dev_w: 1280,
    zoom_headroom: 1.5,
    motion_dpr_max: 0.5,
    bitmap_cache_bytes: 32 * MB,
    bitmap_cache_entries: 4,
    bitmap_l2_bytes: 8 * MB,
    wrapper_keep_distance: 50,
    image_keep_distance: 8,
    blob_keep_distance: 10,
    prerender_distance: 6,
    prerender_urgent_span: 10,
    render_max: 1,
    canvas_pool_max: 1,
    display_canvas_pool_bytes: 24 * MB,
    display_canvas_pool_count: 2,
    display_canvas_spill_bytes: 32 * MB,
    canvas_budget_bytes: 96 * MB,
    sidebar_thumbnail_cache_max: 12,
};
{
    const keys = Object.keys(LOW_SNAPSHOT).sort();
    const live = RENDER_PERF_TIERS.low;
    const wrong = keys.filter((k) => !Object.is(live[k], LOW_SNAPSHOT[k]))
        .map((k) => k + ': ' + live[k] + ' ≠ ' + LOW_SNAPSHOT[k]);
    ok('A1 low tier snapshot (pinned; intentional change = update this probe)',
        wrong.length === 0 && Object.keys(live).sort().join(',') === keys.join(','),
        wrong.join('; '));
}

const FIELD = {
    raster_max_dev_w: '_raster_max_dev_w',
    zoom_headroom: '_zoom_headroom',
    motion_dpr_max: '_DR_MOTION_DPR_MAX',
    bitmap_cache_bytes: '_bitmap_cache_max_bytes',
    bitmap_cache_entries: '_bitmap_cache_max_entries',
    bitmap_l2_bytes: '_bitmap_l2_max_bytes',
    wrapper_keep_distance: '_wrapper_keep_distance',
    image_keep_distance: '_image_keep_distance',
    blob_keep_distance: '_blob_keep_distance',
    prerender_distance: '_prerender_distance',
    prerender_urgent_span: '_prerender_urgent_span',
    render_max: '_RENDER_MAX',
    canvas_pool_max: '_canvas_pool_max',
    display_canvas_pool_bytes: '_display_canvas_pool_max_bytes',
    display_canvas_pool_count: '_display_canvas_pool_max_count',
    display_canvas_spill_bytes: '_display_canvas_spill_max_bytes',
    canvas_budget_bytes: '_canvas_budget_bytes',
    sidebar_thumbnail_cache_max: '_sidebar_thumbnail_cache_max',
};

const rLow = make_tier_reader();
make_apply_tier({}).call(rLow, 'low', false, false);
const rDevOn = make_tier_reader();
make_apply_tier({ __devL2BitmapCache: true, __devCanvasSpill: true }).call(rDevOn, 'low', false, false);

{
    const over = Object.entries(FIELD)
        .filter(([k, f]) => !(rLow[f] <= RENDER_PERF_TIERS.low[k]))
        .map(([k, f]) => k + '→' + f + '=' + rLow[f]);
    ok('A2 every tier-derived field ≤ its low value', over.length === 0, over.join(','));
    eq('A2b L2 dev switch defaults off', rLow._bitmap_l2_max_bytes, 0);
    eq('A2c canvas-spill dev switch defaults off', rLow._display_canvas_spill_max_bytes, 0);
    eq('A2d high-memory mode off by default', rLow._high_memory_mode, false);
    eq('A2e extreme-low overlay off in a plain low session', rLow._extreme_low_spec, false);
    ok('A2f premount window ≤ constant', rLow._premount_near_pages <= PREMOUNT_NEAR_PAGES);
    // 聚合纹理上限（TEXTURE_BUDGET_CAP_BYTES）只在四项之和超过它时按比例缩放。
    // 它必须容得下 low 档的四项，否则低端机的 L1/L2/显示池/瓦片会被整体压小，
    // 而 A1/A2（逐项 ≤ 档位值）对此毫无察觉。
    const low_texture_sum = RENDER_PERF_TIERS.low.bitmap_cache_bytes
        + rLow._bitmap_l2_max_bytes
        + RENDER_PERF_TIERS.low.display_canvas_pool_bytes
        + RENDER_PERF_TIERS.low.canvas_budget_bytes;
    ok('A2g aggregate texture cap does not clip the low tier',
        TEXTURE_BUDGET_CAP_BYTES >= low_texture_sum
        && rLow._texture_budget_total_bytes === low_texture_sum,
        'cap=' + TEXTURE_BUDGET_CAP_BYTES + ' sum=' + low_texture_sum
        + ' effective=' + rLow._texture_budget_total_bytes);
}

/* 声明常驻字节总账：档位字段（含 L2/冷备的默认 0） + 渲染 worker 两条车道的
   声明预算。天花板 1536 MiB 的依据：8GB 机器上 WebView 堆、pdf.js 解析对象、
   操作系统与其它应用还要占大头；声明的上限总和越过 1.5GiB 后，低端机一旦真的
   用满就会进交换。对照 balanced 档主线程部分就已是 584MiB。 */
const LOW_TOTAL_CEILING = 1536 * MB;
function declared_caps(r) {
    return {
        l1: r._bitmap_cache_max_bytes,
        display_pool: r._display_canvas_pool_max_bytes,
        temp_pool: r._display_canvas_pool_max_bytes,     // 与显示池同源
        tiles: r._canvas_budget_bytes,
        l2: r._bitmap_l2_max_bytes,
        spill: r._display_canvas_spill_max_bytes,
        deferred: Math.max(16 * MB, r._bitmap_cache_max_bytes / 4),
        worker_display_canvas: RENDER_LANE_BUDGETS.display.canvas_bytes,
        worker_display_parsed: RENDER_LANE_BUDGETS.display.parsed_bytes,
        worker_prefetch_canvas: RENDER_LANE_BUDGETS.prefetch.canvas_bytes,
        worker_prefetch_parsed: RENDER_LANE_BUDGETS.prefetch.parsed_bytes,
    };
}
const capsLow = declared_caps(rLow);
const totalLow = Object.values(capsLow).reduce((a, b) => a + b, 0);
{
    const parts = Object.entries(capsLow).map(([k, v]) => k + '=' + Math.round(v / MB) + 'MiB').join(' ');
    console.log('      declared low caps: ' + Math.round(totalLow / MB) + 'MiB  (' + parts + ')');
    ok('A3 total declared retained-byte cap < 1536MiB ceiling', totalLow < LOW_TOTAL_CEILING,
        Math.round(totalLow / MB) + 'MiB');
    ok('A4 render lanes: display+prefetch ≤ declared global budget (per item)',
        RENDER_LANE_BUDGETS.display.canvas_bytes + RENDER_LANE_BUDGETS.prefetch.canvas_bytes
            <= RENDER_LANE_GLOBAL_BUDGET.canvas_bytes
        && RENDER_LANE_BUDGETS.display.parsed_bytes + RENDER_LANE_BUDGETS.prefetch.parsed_bytes
            <= RENDER_LANE_GLOBAL_BUDGET.parsed_bytes,
        (RENDER_LANE_BUDGETS.display.canvas_bytes + RENDER_LANE_BUDGETS.prefetch.canvas_bytes) / MB
        + 'MiB canvas / ' + RENDER_LANE_GLOBAL_BUDGET.canvas_bytes / MB);
}

/* ══════════ 画布 / 缓存 mock（B、F 共用） ══════════ */
const canvasStats = { allocations: 0, max_area: 0, max_w: 0, max_h: 0 };
class FakeCanvas {
    constructor() {
        this._w = 0; this._h = 0;
        this.className = ''; this.style = {}; this.__pooled = false; this.parentNode = null;
    }
    get width() { return this._w; }
    set width(v) {
        const n = Math.max(0, Math.floor(v));
        if (n === this._w) return;
        const before = this._w * this._h;
        this._w = n;
        this._after_size(before);
    }
    get height() { return this._h; }
    set height(v) {
        const n = Math.max(0, Math.floor(v));
        if (n === this._h) return;
        const before = this._w * this._h;
        this._h = n;
        this._after_size(before);
    }
    _after_size(before) {
        const after = this._w * this._h;
        if (before === 0 && after > 0) canvasStats.allocations++;
        if (after > canvasStats.max_area) {
            canvasStats.max_area = after;
            canvasStats.max_w = this._w;
            canvasStats.max_h = this._h;
        }
    }
}
const DOC = { createElement: () => new FakeCanvas() };

const CACHE_CONSTS = [
    'BITMAP_CACHE_NEAR_PAGES', 'DISPLAY_CANVAS_SPILL_MAX_COUNT', 'PDF_PAGE_CACHE_EST_BYTES',
    'SIDEBAR_THUMB_EST_BYTES', 'SIDEBAR_ITEM_EST_BYTES', 'DR_DEFERRED_COMMIT_MAX_COUNT',
    'BITMAP_L2_MAX_SOURCE_BYTES',
];
function make_cache_method(name) {
    const params = ['document', ...CACHE_CONSTS];
    const values = [DOC, ...CACHE_CONSTS.map((c) => read_const(SRC, c))];
    return make_method(SRC, name, params, values);
}

const CACHE_METHODS = [
    '_acquire_temp_canvas', '_sum_canvas_bytes', '_temp_canvas_pool_max_bytes', '_release_temp_canvas',
    '_acquire_display_canvas', '_wipe_display_canvas', '_spill_display_canvas', '_release_display_canvas',
    '_bitmap_cache_get', '_bitmap_cache_peek', '_bitmap_cache_borrow', '_bitmap_cache_put',
    '_bitmap_cache_delete', '_collect_tile_bytes', '_destroy_page_tiles_strict',
    '_enforce_canvas_budget', '_bitmap_cache_evict', '_bitmap_cache_clear',
    '_bitmap_l2_clear', '_bitmap_l2_delete', '_bitmap_l2_capture', '_bitmap_l2_put',
    '_bitmap_l2_evict', '_bitmap_l2_lookup', '_bitmap_l2_peek', '_bitmap_l2_memory_pressured',
    '_bitmap_l2_trim_under_pressure', '_deferred_commit_held_bytes', '_deferred_commit_cap_bytes',
    'memory_structure_report',
];

function make_cache_mock() {
    const m = {
        page_manager: { pages_list: [] },
        active_page_index: 0,
        _wrapper_keep_distance: RENDER_PERF_TIERS.low.wrapper_keep_distance,
        _pages_with_tiles: new Set(),
        _canvas_pool: [], _canvas_pool_max: 1,
        _display_canvas_pool: [], _display_canvas_pool_bytes: 0,
        _display_canvas_pool_max_bytes: 0, _display_canvas_pool_max_count: 0,
        _display_canvas_spill: [], _display_canvas_spill_max_bytes: 0,
        _canvas_budget_bytes: 0, _canvas_budget_last_at: 0,
        _page_bitmap_cache: new Map(), _bitmap_cache_bytes: 0,
        _bitmap_cache_max_bytes: 0, _bitmap_cache_max_entries: 0,
        _page_bitmap_l2: new Map(), _bitmap_l2_bytes: 0, _bitmap_l2_max_bytes: 0,
        _bitmap_l2_pending: new Map(), _bitmap_l2_decoding: new Map(),
        _bitmap_l2_decoding_bytes: new Map(), _bitmap_l2_encoding: 0,
        _bitmap_l2_encode_bytes: 0, _bitmap_l2_encode_token: null,
        _bitmap_l2_decode_cap_bytes: 0, _bitmap_l2_epoch: 0,
        _deferred_commits: new Map(), _dr_flush_held_bytes: 0,
        _pdf_page_cache: new Map(), _pdf_page_cache_max: 0,
        _sidebar_thumbnail_cache: new Map(), _sidebar_thumbnail_cache_max: 0,
        _sidebar_item_cache: new Map(), _sidebar_item_cache_max: 0,
        _render_host: null,
        _dr_renders_paused: () => false,
        _dr_flip_anim_timer: null,
        _in_mount_window: () => true,
    };
    for (const name of CACHE_METHODS) m[name] = make_cache_method(name);
    return m;
}

/* 1080p DPR1、fit-width A4：页面 CSS 宽 = 1920 - 32 = 1888，高 = 1888/0.7071 ≈ 2670。
   设备像素 = CSS 像素（DPR1），单页 ≈ 19.2MiB。 */
const PAGE_W = 1888;
const PAGE_H = Math.round(PAGE_W / 0.70710678);
const PAGE_BYTES = PAGE_W * PAGE_H * 4;

const pool_ok = (m) =>
    (m._display_canvas_pool_bytes <= m._display_canvas_pool_max_bytes)
    && (m._display_canvas_pool.length <= m._display_canvas_pool_max_count)
    && (m._sum_canvas_bytes(m._display_canvas_spill) <= m._display_canvas_spill_max_bytes);

/* ══════════ B. 1080p DPR1 画布开销 ══════════ */
section('B. 1080p DPR1 canvas churn (60-page scroll/flip)');

const mB = make_cache_mock();
make_apply_tier({}).call(mB, 'low', false, false);
canvasStats.allocations = 0; canvasStats.max_area = 0;
{
    const ALLOC_BUDGET = 12;   // 9 次双页事件各至多多分配 1 块 + 首次 2 块 = 10；12 留余量
    let cap_violations = 0;
    for (let p = 0; p < 60; p++) {
        // 每 7 页模拟一次「两页同时可见」：两块画布必须同时在手，释放时池才会超编。
        const held = [];
        const n = (p % 7 === 0) ? 2 : 1;
        for (let k = 0; k < n; k++) held.push(mB._acquire_display_canvas(PAGE_W, PAGE_H));
        if (held.some((c) => !c)) { cap_violations++; break; }
        for (const c of held) mB._release_display_canvas(c);
        if (!pool_ok(mB)) cap_violations++;
    }
    ok('B1 no allocated canvas larger than one page at 1080p DPR1',
        canvasStats.max_area === PAGE_W * PAGE_H,
        canvasStats.max_w + 'x' + canvasStats.max_h + ' vs ' + PAGE_W + 'x' + PAGE_H);
    ok('B2 display pool never retains more than its byte/count caps', cap_violations === 0,
        'violations=' + cap_violations);
    ok('B3 canvas backing-store allocations ≤ 12 for 60 pages', canvasStats.allocations <= ALLOC_BUDGET,
        'allocations=' + canvasStats.allocations);

    canvasStats.allocations = 0;
    for (let p = 0; p < 60; p++) {
        const c = mB._acquire_temp_canvas(PAGE_W, PAGE_H);
        mB._release_temp_canvas(c);
    }
    ok('B4 temp-canvas pool allocations ≤ 2 for 60 pages', canvasStats.allocations <= 2,
        'allocations=' + canvasStats.allocations);
    ok('B5 temp-canvas pool ≤ its caps',
        mB._sum_canvas_bytes(mB._canvas_pool) <= mB._temp_canvas_pool_max_bytes()
        && mB._canvas_pool.length <= mB._canvas_pool_max,
        mB._canvas_pool.length + ' / ' + mB._sum_canvas_bytes(mB._canvas_pool));
}

/* ══════════ C. 每帧主线程成本 ══════════ */
section('C. per-frame main-thread cost (200 vs 2000 pages)');

const desired = make_method(SRC, '_pdf_desired_render_params',
    ['_pdf_raster_limit', '_pdf_cap_render_dpr', '_pdf_quantize_render_dpr', '_pdf_hard_limit_dpr',
        'NAV_PRERENDER_DISTANCE'],
    [_pdf_raster_limit, _pdf_cap_render_dpr, _pdf_quantize_render_dpr, _pdf_hard_limit_dpr,
        NAV_PRERENDER_DISTANCE]);
const hard_limit = make_method(SRC, '_pdf_apply_hard_limit', ['_pdf_hard_limit_dpr'], [_pdf_hard_limit_dpr]);
const main_cap = make_method(SRC, '_pdf_apply_main_thread_cap',
    ['MAIN_THREAD_SAFE_RASTER_PIXELS'], [read_const(SRC, 'MAIN_THREAD_SAFE_RASTER_PIXELS')]);
const motion_cap = make_method(SRC, '_pdf_motion_dpr_cap');
const motion_active = make_method(SRC, '_pdf_motion_dpr_active');
const adaptive_dpr = make_method(SRC, '_calculate_adaptive_dpr');
const vis_key = make_method(SRC, '_page_vis_key');
const scan = make_method(SRC, '_check_page_visibility', ['window'], [WIN]);
const settle_annotations = make_method(SRC, '_dr_settle_annotation_layers');
const arm_cleanup = make_method(SRC, '_dr_arm_doc_cleanup');
const preload_annotations = make_method(SRC, '_dr_preload_near_annotation_layers', ['window'], [WIN]);
const get_base_width = make_method(SRC, '_get_page_base_width');
const get_aspect = make_method(SRC, '_get_page_aspect');
const flip_rapidly = make_method(SRC, '_dr_flipping_rapidly');
const renders_paused = make_method(SRC, '_dr_renders_paused');
// 合并后 _check_page_visibility 改为经 _refresh_stale_page_positions 刷新位置缓存
// （虚拟化下必须真正 _compute_page_layout，运动中则延后）。C 的桩必须提供它，
// 否则整段扫描执行不起来。
const refresh_positions = make_method(SRC, '_refresh_stale_page_positions');
// 合并后可见页按距视口中心由近到远驱动（当前页先拿到渲染资源）。
const order_visible = make_method(SRC, '_order_visible_by_priority');

const dvMatch = /this\._dom_virtualize = \(\) => \{([\s\S]*?)\n        \};/.exec(SRC);
if (!dvMatch) throw new Error('C: _dom_virtualize arrow not found');
const dom_virtualize = new Function('window', 'DOM_VIRTUALIZE_MIN_PAGES',
    'return function () {' + dvMatch[1] + '\n};')(WIN, read_const(SRC, 'DOM_VIRTUALIZE_MIN_PAGES'));

function make_scan_env(page_count, active_page) {
    let reads = 0;
    const pages = Array.from({ length: page_count }, (_, i) => ({
        page_num: i + 1,
        page_element: i === active_page
            ? { style: { width: PAGE_W + 'px' }, clientWidth: PAGE_W }
            : null,
        render_mode: 'pdfjs', loaded: true, image_url: null, is_visible: false,
        tile_renderer: null, aspect_ratio: 0.70710678,
    }));
    const proxy = new Proxy(pages, {
        get(t, p, r) {
            if (typeof p === 'string' && /^(0|[1-9]\d*)$/.test(p)) reads++;
            return Reflect.get(t, p, r);
        },
    });
    const stats = {
        desired: 0, visible: 0, hidden: 0, mounted: 0, layout: 0,
        batch_read: 0, prerender_pages: 0, key: 0, preload_shutdown: 0, preload_pages: 0,
    };
    const dr_canvas_y = -active_page * PAGE_H;
    const m = {
        _scroll_container: { clientWidth: 1920, getBoundingClientRect: () => ({ top: 0, bottom: 1080, left: 0, right: 1920 }) },
        _zoom_wrapper: {},
        _base_width_cache: null,
        page_manager: { pages_list: proxy, current_index: active_page },
        _dom_virtualize: dom_virtualize,
        _prerender_enabled: true,
        _page_positions: {
            tops: Array.from({ length: page_count }, (_, i) => i * PAGE_H),
            heights: Array(page_count).fill(PAGE_H),
            stale: false,
        },
        _compute_page_layout() { stats.layout++; },
        _apply_page_positions() {},
        _refresh_stale_page_positions: refresh_positions,
        _order_visible_by_priority: order_visible,
        _dr_motion_active: () => false,
        _dr_diag_sentinel() {},
        _dr_diag() {},
        _dr_transform_changed: false,
        _cached_container_rect: {
            top: 0, bottom: 1080, left: 0, right: 1920,
            base_wrapper_top: 0, base_canvas_y: 0, wrapperTop: dr_canvas_y,
        },
        _ensure_container_rect() {},
        dr_scale: 1,
        dr_canvas_y,
        _prerender_distance: RENDER_PERF_TIERS.low.prerender_distance,
        _batch_read_page_positions() { stats.batch_read++; },
        _premount_near_pages: PREMOUNT_NEAR_PAGES,
        _ensure_page_element(i) { stats.mounted++; if (!pages[i].page_element) pages[i].page_element = { style: { width: PAGE_W + 'px' }, clientWidth: PAGE_W }; },
        _preload_nearby_images() {},
        _schedule_prerender(list) { stats.prerender_pages += list.length; },
        _dr_flipping_rapidly: flip_rapidly,
        _dr_momentum_active: false,
        _dr_start_prerender_pump() {},
        active_page_index: active_page,
        _pending_far_target: -1,
        _update_page_indicator() {},
        _sync_page_buttons() {},
        batch_draw: null,
        _dr_prev_visible: new Set(),
        _on_page_hidden() { stats.hidden++; },
        _dr_preload_sig: null,
        _dr_annotation_preload_set: new Set(),
        _dr_preload_pool: new Map(),
        _dr_preload_shutdown() { stats.preload_shutdown++; },
        _open_prerender_locked: false,
        _dr_annotation_pending: new Set(),
        _dr_annotation_motion_active: () => false,
        _dr_resolve_empty_annotation: () => true,
        _get_active_folder: () => null,
        // 期望参数路径的依赖
        _raster_max_dev_w: RENDER_PERF_TIERS.low.raster_max_dev_w,
        _zoom_headroom: RENDER_PERF_TIERS.low.zoom_headroom,
        _DR_MOTION_DPR_MAX: RENDER_PERF_TIERS.low.motion_dpr_max,
        _DR_MOTION_DPR_HOLD_MS: 420,
        _dr_motion_dpr_until: 0,
        _dr_is_zooming: false,
        _render_pause_until: 0,
        _dr_flip_recent_until: 0,
        _dr_flip_target: -1,
        _dr_flip_anim_timer: null,
        _render_host: null,
        _page_rotation: 0,
        _cache_ready: true,
        _get_page_aspect: get_aspect,
        _dr_renders_paused: renders_paused,
        _on_page_visible(i) {
            stats.visible++;
            const pd = m.page_manager.pages_list[i];
            const want = m._pdf_desired_render_params(i, pd, false);
            stats.desired++;
            m._page_vis_key(i, pd, want);
            stats.key++;
        },
    };
    m._pdf_desired_render_params = desired;
    m._pdf_apply_hard_limit = hard_limit;
    m._pdf_apply_main_thread_cap = main_cap;
    m._pdf_motion_dpr_cap = motion_cap;
    m._pdf_motion_dpr_active = motion_active;
    m._calculate_adaptive_dpr = adaptive_dpr;
    m._page_vis_key = vis_key;
    m._get_page_base_width = get_base_width;
    m._dr_settle_annotation_layers = settle_annotations;
    m._dr_arm_doc_cleanup = arm_cleanup;
    m._dr_preload_near_annotation_layers = preload_annotations;
    m._check_page_visibility = scan;
    return { m, stats, reads: () => reads, pages };
}

const FRAMES = 5;
function run_scan(page_count) {
    const env = make_scan_env(page_count, 100);
    const per_frame_reads = [];
    for (let f = 0; f < FRAMES; f++) {
        const before = env.reads();
        env.m._check_page_visibility();
        per_frame_reads.push(env.reads() - before);
    }
    return { ...env.stats, reads: env.reads(), per_frame_reads, page_count };
}
const s200 = run_scan(200);
const s2000 = run_scan(2000);
{
    const work = (s) => s.reads + 5 * (s.desired + s.key) + 5 * s.mounted + s.prerender_pages;
    console.log('      200 pages : ' + JSON.stringify({ reads: s200.reads, desired: s200.desired, mounted: s200.mounted, prerender: s200.prerender_pages, work: work(s200) }));
    console.log('      2000 pages: ' + JSON.stringify({ reads: s2000.reads, desired: s2000.desired, mounted: s2000.mounted, prerender: s2000.prerender_pages, work: work(s2000) }));
    ok('C1 work units per frame do not grow with page count (200 vs 2000)',
        work(s2000) === work(s200) && s2000.reads === s200.reads,
        work(s200) + ' vs ' + work(s2000));
    ok('C2 no O(N) page walk: indexed page reads stay bounded and equal',
        Math.max(...s2000.per_frame_reads) < 20
        && Math.max(...s2000.per_frame_reads) === Math.max(...s200.per_frame_reads),
        'max reads/frame=' + Math.max(...s2000.per_frame_reads) + ' of ' + s2000.page_count);
    eq('C3 desired-params calls per frame = visible pages (constant)', s2000.desired, s200.desired);
    ok('C4 no per-frame layout recompute / batch position read',
        s200.layout === 0 && s200.batch_read === 0 && s2000.layout === 0 && s2000.batch_read === 0,
        'layout=' + s2000.layout + ' batch_read=' + s2000.batch_read);
    ok('C5 premount and prerender fan-out bounded per frame',
        Math.max(...[s2000.mounted / FRAMES, s2000.prerender_pages / FRAMES]) <= 12,
        'mounted=' + s2000.mounted + ' prerender=' + s2000.prerender_pages);
    eq('C6 annotation-preload dev switch off does no work', s2000.preload_shutdown, 0);
}

/* ══════════ D. 线程数 ══════════ */
section('D. app-created worker instances in a low-tier session');

const created = [];
class CountingWorker {
    constructor() { this.index = created.length; created.push(this); this.posted = []; this.terminated = false; }
    postMessage(msg) { this.posted.push(msg); }
    terminate() { this.terminated = true; }
}
globalThis.Worker = CountingWorker;

const idle = [];
const mgr = new PdfRenderLaneManager({
    create_host: (lane, config) => new PdfRenderWorkerHost(config),
    idle_schedule: (cb) => { idle.push(cb); return idle.length; },
});
const tick = () => new Promise((r) => setTimeout(r, 0));
const flush = (max = 50) => { let n = 0; while (idle.length && n++ < max) idle.shift()(); };
const sessionDoc = { _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 };
{
    const opening = mgr.ensure_document(sessionDoc);
    await tick();
    const dOpen = mgr._display._worker.posted.find((x) => x?.type === 'open');
    ok('D0 display open posted', !!dOpen);
    mgr._display._worker.onmessage({ data: { type: 'opened', id: dOpen.id } });
    eq('D0b display document opened', await opening, true);
    flush(); await tick();
    // 2026-12-26（AGENTS.md 探针决策 C）：预取车道改为懒创建并受 __devPrerender 约束。
    // 低配会话默认不养第二个 worker——开关未打开时显示车道打开后既不排预取，
    // 空闲窗口也不会创建预取宿主（预渲染请求按取消语义静默放弃）。
    ok('D0c no prefetch lane without __devPrerender (lazy; low tier keeps one render thread)',
        mgr._prefetch === null);
    await tick(); flush(); await tick();
}
for (let i = 0; i < 3; i++) {
    try { mgr.render(i + 1, 800, 1, false).catch(() => {}); } catch (_) {}
}
const beforeEnsure = created.length;
for (let i = 0; i < 5; i++) mgr._display._ensure_worker();
eq('D1b _ensure_worker is memoized (5 calls create no thread)', created.length - beforeEnsure, 0);
{
    const maint = new MaintenanceWorkerHost();
    const done = maint.stringify({ a: 1 });
    await tick();
    const msg = maint._worker.posted.find((x) => x.type === 'stringify');
    maint._worker.onmessage({ data: { type: 'stringify-done', id: msg.id, json: '{"a":1}' } });
    eq('D0d maintenance worker roundtrip', await done, '{"a":1}');
    // 新契约：预取车道默认不再创建 → 低配会话只有 display + maintenance 两条应用线程。
    eq('D1 worker instances created for the session (display + maintenance)',
        created.length, 2);
    maint._on_worker_down('test cleanup');
}
{
    // 默认（无 __devPrerender）：不创建预取车道。探针实测低配会话多养一份文档
    // 要 +2 个 JS 线程 / +40 次 Range 请求 / +4.0MB（≈2.27× 单文件），属负收益
    // （AGENTS.md 2026-12-26 决策 C），低配默认路径必须钉住「不创建」。
    ok('D2 FINDING: prefetch lane NOT created on low tier by default (dev switch off)',
        mgr._prefetch === null);
    const prefetchDeclared = RENDER_LANE_BUDGETS.prefetch.canvas_bytes
        + RENDER_LANE_BUDGETS.prefetch.parsed_bytes;
    console.log('      FINDING: low tier default session creates no prefetch worker; with '
        + '__devPrerender on the lane is lazily created in an idle window: +1 app thread, '
        + 'declared ' + prefetchDeclared / MB + 'MiB ('
        + RENDER_LANE_BUDGETS.prefetch.canvas_bytes / MB + ' canvas + '
        + RENDER_LANE_BUDGETS.prefetch.parsed_bytes / MB + ' parsed) + '
        + RENDER_LANE_BUDGETS.prefetch.pool_max_bytes / MB + 'MiB page pool; '
        + 'pdf.js nested parse workers excluded.');
    eq('D2b prefetch lane declared memory', prefetchDeclared, 192 * MB);
}
flush(); await tick(); flush();
eq('D3 no further workers after extra idle windows', created.length, 2);
mgr.destroy();
{
    // 正向覆盖（防「永远不创建」的过度修正）：__devPrerender 打开时，预取车道
    // 仍在空闲窗口懒创建并完成 open 往返——开关打开时预取车道依旧工作。
    WIN.__devPrerender = true;
    const before = created.length;
    const mgr2 = new PdfRenderLaneManager({
        create_host: (lane, config) => new PdfRenderWorkerHost(config),
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    const opening2 = mgr2.ensure_document(sessionDoc);
    await tick();
    const dOpen2 = mgr2._display._worker.posted.find((x) => x?.type === 'open');
    ok('D4 dev-on: display open posted', !!dOpen2);
    mgr2._display._worker.onmessage({ data: { type: 'opened', id: dOpen2.id } });
    eq('D4b display document opened', await opening2, true);
    // 懒创建：显示车道打开后预取宿主仍不存在，只在空闲窗口真正执行时才创建。
    ok('D4c prefetch lane still not created before the idle window (lazy)', mgr2._prefetch === null);
    flush(); await tick();
    const pHost = mgr2._prefetch;
    ok('D4d prefetch lane created in idle window when __devPrerender on',
        !!pHost && pHost._worker != null);
    const pOpen = pHost?._worker?.posted.find((x) => x?.type === 'open');
    ok('D4e prefetch open posted', !!pOpen);
    // 预取车道按需 Range 加载豁免（AGENTS.md「PDF 全量加载」）：open 必须带 onDemand，
    // 懒创建出来的车道也不得退回整文件加载。
    eq('D4f prefetch open is on-demand (no full-file load)', pOpen?.onDemand, true);
    if (pOpen) {
        pHost._worker.onmessage({ data: { type: 'opened', id: pOpen.id } });
        await tick();
    }
    ok('D4g prefetch document opened (roundtrip completes)', mgr2._prefetch_ready === true);
    eq('D4h dev-on session adds exactly display + prefetch threads', created.length - before, 2);
    flush(); await tick(); flush();
    eq('D4i no runaway workers after idle windows', created.length - before, 2);
    mgr2.destroy();
    delete WIN.__devPrerender;
}

/* ══════════ E. 总线/内存压力模型 ══════════ */
section('E. bus/memory pressure model');

/* 主线程侧声明常驻上限（不含渲染 worker 车道；车道有自己的全局上限）。
   low 档 dev-off 合计 192MiB；天花板 200MiB：8GB 机器的 2.5%，且远低于
   balanced 档的主线程合计 584MiB。开发者开关打开后 232MiB 即越过它。 */
const MAIN_CEILING = 200 * MB;
const main_caps = (r) => r._bitmap_cache_max_bytes + r._display_canvas_pool_max_bytes
    + r._display_canvas_pool_max_bytes + r._canvas_budget_bytes
    + r._bitmap_l2_max_bytes + r._display_canvas_spill_max_bytes
    + Math.max(16 * MB, r._bitmap_cache_max_bytes / 4);
{
    const off = main_caps(rLow);
    const on = main_caps(rDevOn);
    console.log('      main-thread declared caps: dev-off=' + Math.round(off / MB)
        + 'MiB dev-on=' + Math.round(on / MB) + 'MiB ceiling=' + MAIN_CEILING / MB + 'MiB');
    ok('E1 dev switches off: main-thread declared cap below ceiling', off < MAIN_CEILING,
        Math.round(off / MB) + 'MiB');
    ok('E2 counter-proof: enabling dev L2/spill exceeds the ceiling', !(on < MAIN_CEILING),
        Math.round(on / MB) + 'MiB');
    ok('E2b dev switches really add budget when on',
        rDevOn._bitmap_l2_max_bytes === RENDER_PERF_TIERS.low.bitmap_l2_bytes
        && rDevOn._display_canvas_spill_max_bytes === RENDER_PERF_TIERS.low.display_canvas_spill_bytes);
    eq('E2c annotation-preload switch is off by default', WIN.__devAnnotationPreload === undefined, true);
}
{
    // 执行 _dr_preload_near_annotation_layers 的开关关闭分支：不得碰页表。
    let preloadReads = 0;
    let shutdowns = 0;
    const pages = new Proxy([{}, {}, {}], {
        get(t, p, r) {
            if (typeof p === 'string' && /^(0|[1-9]\d*)$/.test(p)) preloadReads++;
            return Reflect.get(t, p, r);
        },
    });
    const ctx = {
        _dr_preload_sig: null,
        _dr_annotation_preload_set: new Set(),
        _dr_preload_pool: new Map(),
        _dr_preload_shutdown() { shutdowns++; },
        page_manager: { pages_list: pages },
    };
    preload_annotations.call(ctx);           // switch off, nothing built
    eq('E3 annotation preload off: no page-list reads', preloadReads, 0);
    eq('E3b annotation preload off: no shutdown needed when clean', shutdowns, 0);
    ctx._dr_preload_sig = 'stale';
    ctx._dr_annotation_preload_set.add(1);
    preload_annotations.call(ctx);           // switch off, leftovers must be released
    eq('E3c annotation preload off: leftover skeleton is released', shutdowns, 1);
    eq('E3d and it still never scans the page list', preloadReads, 0);
}

/* ══════════ F. 恢复 ══════════ */
section('F. recovery after long scroll + memory pressure');

const mF = make_cache_mock();
make_apply_tier({}).call(mF, 'low', false, false);
{
    memory_pressured = false;
    for (let p = 0; p < 60; p++) {
        const c = mF._acquire_display_canvas(PAGE_W, PAGE_H);
        mF._release_display_canvas(c);
        const bmp = { width: PAGE_W, height: PAGE_H, close() { this.closed = true; } };
        mF._bitmap_cache_put(p, bmp, PAGE_W, 1, PAGE_W, PAGE_H, false, true);
    }
    ok('F0 during scroll: pools and L1 stay within caps',
        pool_ok(mF) && mF._bitmap_cache_bytes <= mF._bitmap_cache_max_bytes
        && mF._page_bitmap_cache.size <= mF._bitmap_cache_max_entries,
        'l1=' + mF._bitmap_cache_bytes + ' pool=' + mF._display_canvas_pool_bytes);

    memory_pressured = true;
    mF._bitmap_l2_trim_under_pressure();

    const report = mF.memory_structure_report();
    const bad = report.rows.filter((r) => (r.kind === 'cache' || r.kind === 'transient')
        && r.bytes > r.cap).map((r) => r.id);
    ok('F1 after pressure: every cache/transient row bytes ≤ cap', bad.length === 0, bad.join(','));
    ok('F2 after pressure: report.over and count_over are empty',
        report.over.length === 0 && report.count_over.length === 0,
        report.over.concat(report.count_over).join(','));
    ok('F3 after pressure: display/temp/spill/L2 buffers returned to caps',
        mF._display_canvas_pool.length === 0 && mF._display_canvas_pool_bytes === 0
        && mF._canvas_pool.length === 0 && mF._display_canvas_spill.length === 0
        && mF._bitmap_l2_bytes === 0,
        'pool=' + mF._display_canvas_pool_bytes + ' temp=' + mF._canvas_pool.length
        + ' spill=' + mF._display_canvas_spill.length + ' l2=' + mF._bitmap_l2_bytes);
    ok('F4 L1 stays within cap after pressure',
        mF._bitmap_cache_bytes <= mF._bitmap_cache_max_bytes);
    ok('F5 worker lanes were accounted in the report when present',
        report.rows.some((r) => r.id.startsWith('worker_')) || mF._render_host === null);
    memory_pressured = false;
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('failed: ' + failures.join('; '));
if (fail) process.exitCode = 1;
