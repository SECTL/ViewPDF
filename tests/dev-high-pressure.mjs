/**
 * dev-high-pressure.mjs —— 开发者模式「高压模式」（settings.devHighPressureMode）的执行型守卫
 *
 * 高压模式在 1080p 窗口上模拟 8K 设备像素负载：开发者模式 + 高压模式同时开启时，
 * ResolutionController 的设备像素系数为 2，否则为 1。硬性要求：
 *   - 开关关闭（含开发者模式开/关两种组合）：calc_* 与旧公式逐项相等（零回归）；
 *   - 开发者模式关 + 高压开：系数仍为 1（未生效）；
 *   - 两者都开：设备像素量 ×4，而 CSS 布局几何（页盒/落点/滚动范围）逐项相等；
 *   - 位图宽、瓦片 backing、覆盖层 backing、画布/位图/预渲染预算按 ×4 口径变化；
 *   - 与极低配置 / 高内存模式组合时，只乘设备像素，不改它们的语义；
 *   - 设置保存/回放、Rust 默认值、9 个语言包齐全。
 *
 * 做法：把真实的 resolution-controller.js / overlay-manager.js / tile-renderer.js
 * 装进 node:vm 沙箱真跑；阅读器的 _compute_page_layout / _set_page_box_size /
 * _get_page_base_width / _calculate_adaptive_dpr / apply_perf_tier 从真实源码切出执行。
 *
 * 用法：node tests/dev-high-pressure.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { read_reader_source, extract_reader_method } from './_reader-source.mjs';

const ROOT = process.cwd();
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const str = (v) => (typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
function eq(label, got, want) {
  const good = Object.is(got, want);
  good ? pass++ : fail++;
  console.log((good ? 'PASS  ' : 'FAIL  ') + label + '   got=' + str(got) + ' want=' + str(want));
}
const ok = (label, got) => eq(label, !!got, true);

// 源码文本断言前剥注释：注释里点名了标识符，不剥的话「删掉代码」的变异会被注释顶住。
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

// 扁平化后逐项对比：一组断言一条 PASS/FAIL，失败时列出具体键。
function flatten(obj, prefix = '', out = {}) {
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    const key = prefix ? prefix + '.' + k : k;
    // 数组也逐项展开：Object.is 比较的是引用，整组数组永远「不相等」
    if (v && typeof v === 'object') flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}
function eqAll(label, got, want) {
  const a = flatten(got), b = flatten(want);
  const keys = Object.keys(b);
  const bad = keys.filter((k) => !Object.is(a[k], b[k])).map((k) => k + ': ' + str(a[k]) + '≠' + str(b[k]));
  eq(label + '（' + keys.length + ' 项）', bad.slice(0, 6).join('; '), '');
}

/* ══════════ 沙箱：真实 ResolutionController / OverlayManager / TileRenderer ══════════ */
function make_ctx() {
  const noop = () => {};
  return {
    imageSmoothingEnabled: true,
    setTransform: noop, resetTransform: noop, save: noop, restore: noop,
    drawImage: noop, clearRect: noop, fillRect: noop, beginPath: noop,
    moveTo: noop, lineTo: noop, stroke: noop, fill: noop, closePath: noop,
    set fillStyle(v) {}, get fillStyle() { return '#000'; },
    set strokeStyle(v) {}, set lineWidth(v) {}, set lineCap(v) {}, set lineJoin(v) {},
  };
}
function make_canvas() {
  return {
    width: 0, height: 0, style: {}, className: '', parentNode: null,
    getContext: () => make_ctx(),
    appendChild: () => {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
  };
}
function make_element() {
  return {
    style: {}, className: '', children: [],
    appendChild(c) { this.children.push(c); return c; },
    querySelectorAll: () => [],
  };
}

function make_app_sandbox({ dpr = 1 } = {}) {
  const win = {
    devicePixelRatio: dpr,
    DRAW_CONFIG: {
      baseDpr: dpr, dprLimit: 2, dpr: 1,
      dynamicDprEnabled: true, dprMin: 1, dprMax: 4, dprStep: 0.25,
    },
    state: {},
    main_fetch_visible_rect: () => ({ x: 0, y: 0, width: 1000, height: 600 }),
  };
  const doc = {
    createElement: (tag) => (tag === 'canvas' ? make_canvas() : make_element()),
  };
  const sandbox = {
    window: win, document: doc,
    performance: { now: () => 1000, memory: { usedJSHeapSize: 0 } },
    console, Math, Number, Date, parseFloat, parseInt, isFinite,
    setTimeout, clearTimeout,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/modules/canvas/resolution-controller.js'), sandbox, { filename: 'resolution-controller.js' });
  return { sandbox, win, doc };
}

const APP = make_app_sandbox({ dpr: 1 });
const RC = APP.win.ResolutionController;
const cfg = APP.win.DRAW_CONFIG;

/** 抓取全部 calc_* 对外结果。 */
function capture() {
  const scales = [0.25, 0.5, 1, 1.13, 1.5, 2, 2.5, 3, 4, 5, 8];
  const out = {
    display: RC.display_dpr(),
    static: RC.static_dpr(),
    ui: [RC.calc_ui_dpr(), RC.calc_ui_dpr(1, 1), RC.calc_ui_dpr(2, 3), RC.calc_ui_dpr(0.5, 8)],
    tile: [],
    overlay: [],
    overlaySized: [],
  };
  for (const s of scales) {
    for (const role of [undefined, 'active', 'neighbor', 'offscreen']) {
      out.tile.push([s, role, RC.calc_tile_dpr(s, role ? { role } : {})]);
    }
    out.overlay.push([s, RC.calc_overlay_dpr(s)]);
  }
  for (const [w, h] of [[320, 200], [1280, 720], [1920, 1080], [3840, 2160]]) {
    out.overlaySized.push([w, h, RC.calc_overlay_dpr(1, { css_w: w, css_h: h })]);
  }
  return out;
}

const baseline = capture();

/* ══════════ 1. 开关组合：零回归 / 未生效 / 生效 ══════════ */
console.log('--- 1. 开关组合矩阵 ---');
eq('两个开关都关：系数 = 1', RC.device_pixel_factor(), 1);
eq('诊断别名 __devPressureFactor 同步为 1', APP.win.__devPressureFactor(), 1);
eq('都关：全部 calc_* 等于基线', JSON.stringify(capture()) === JSON.stringify(baseline), true);

eq('开发者模式开（高压关）返回「系数未变」', RC.apply_dev_pressure({ developerMode: true }), false);
eq('开发者模式开、高压关：系数仍 1', RC.device_pixel_factor(), 1);
eqAll('开发者模式开、高压关：全部 calc_* 零回归', capture(), baseline);

eq('先关回开发者模式（系数仍 1，不报告变化）', RC.apply_dev_pressure({ developerMode: false }), false);
eq('开发者模式关 + 高压开：系数不变（未生效）',
  RC.apply_dev_pressure({ devHighPressureMode: true }), false);
eq('开发者模式关 + 高压开：系数仍 1', RC.device_pixel_factor(), 1);
eqAll('开发者模式关 + 高压开：全部 calc_* 零回归', capture(), baseline);

eq('开发者模式再开：系数变化被报告', RC.apply_dev_pressure({ developerMode: true }), true);
eq('两者都开：系数 = 4', RC.device_pixel_factor(), 4);
eq('诊断别名 __devPressureFactor 同步为 4', APP.win.__devPressureFactor(), 4);
{
  const on = capture();
  const tileOk = on.tile.every(([s, role, v], i) => Object.is(v, baseline.tile[i][2] * 4));
  eq('两者都开：瓦片/页面 DPR 逐项 ×4', tileOk, true);
  const overlayOk = on.overlay.every(([s, v], i) => Object.is(v, baseline.overlay[i][1] * 4));
  eq('两者都开：覆盖层 DPR 逐项 ×4（未触发预算）', overlayOk, true);
  const sizedOk = on.overlaySized.every(([w, h, v], i) => Object.is(v, baseline.overlaySized[i][2] * 4));
  eq('两者都开：带尺寸的覆盖层 DPR 逐项 ×4', sizedOk, true);
  eqAll('两者都开：display_dpr 不变', { display: on.display }, { display: baseline.display });
  eqAll('两者都开：calc_ui_dpr 不变（缩略图是 UI 装饰，不参与 8K 负载模拟）',
    { ui: on.ui }, { ui: baseline.ui });
  eqAll('两者都开：静态倍率不变（DRAW_CONFIG.dpr 不由压力系数改写）',
    { static: on.static }, { static: baseline.static });
}

// 动态分辨率关闭：走 static_dpr 分支，压力系数同样只乘设备像素。
{
  RC.apply_dev_pressure({ devHighPressureMode: false });   // 先回到未加压基线
  cfg.dynamicDprEnabled = false;
  const off = capture();
  RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
  const on = capture();
  eq('动态关闭：瓦片 DPR 逐项 ×4', on.tile.every(([s, r, v], i) => Object.is(v, off.tile[i][2] * 4)), true);
  eq('动态关闭：覆盖层 DPR 逐项 ×4', on.overlay.every(([s, v], i) => Object.is(v, off.overlay[i][1] * 4)), true);
  eq('动态关闭：静态倍率本身不变', on.static, off.static);
  RC.apply_dev_pressure({ devHighPressureMode: false });
  eqAll('动态关闭：关闭后全部 calc_* 回到未加压值', capture(), off);
  cfg.dynamicDprEnabled = true;
}

// 内存压力守卫：压力系数乘在「已降级到 1x」的结果上，不改变守卫本身的判定。
{
  APP.sandbox.performance.memory.usedJSHeapSize = 600 * 1024 * 1024;
  eq('关闭：内存压力下页面栅格化降到 1x', RC.calc_tile_dpr(2, { memoryGuard: true }), 1);
  RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
  eq('开启：内存压力下 = 1 × 设备像素系数', RC.calc_tile_dpr(2, { memoryGuard: true }), 4);
  RC.apply_dev_pressure({ devHighPressureMode: false });
  APP.sandbox.performance.memory.usedJSHeapSize = 0;
}

RC.apply_dev_pressure({ devHighPressureMode: true });
eq('重复回放同一值：不报告变化', RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true }), false);
eq('空补丁不改变系数', (() => { RC.apply_dev_pressure({}); return RC.device_pixel_factor(); })(), 4);

eq('关掉开发者模式（高压仍开）：系数变化被报告', RC.apply_dev_pressure({ developerMode: false }), true);
eq('关掉开发者模式后系数回 1（高压开关不越过开发者模式）', RC.device_pixel_factor(), 1);
eqAll('关掉开发者模式后全部 calc_* 回到基线', capture(), baseline);
eq('重新打开开发者模式：系数回到 4', (() => { RC.apply_dev_pressure({ developerMode: true }); return RC.device_pixel_factor(); })(), 4);
eq('关掉高压模式：系数回 1', (() => { RC.apply_dev_pressure({ devHighPressureMode: false }); return RC.device_pixel_factor(); })(), 1);
eqAll('关掉高压模式后全部 calc_* 回到基线（往返无残留）', capture(), baseline);

/* ══════════ 2. 覆盖层像素预算与物理上限 ══════════ */
console.log('\n--- 2. 覆盖层像素预算 ---');
eq('关闭时软预算 = 原始常量', RC.overlay_pixel_budget(), RC.MAX_OVERLAY_PIXELS);
cfg.overlayDpr = 6;
const ovOff = RC.calc_overlay_dpr(1, { css_w: 1920, css_h: 1080 });
RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
const ovOn = RC.calc_overlay_dpr(1, { css_w: 1920, css_h: 1080 });
eq('开启时软预算 ×4', RC.overlay_pixel_budget(), RC.MAX_OVERLAY_PIXELS * 4);
ok('开启后覆盖层设备像素确实增加（' + ovOff + '→' + ovOn + '）', ovOn > ovOff);
ok('开启后仍不越过画布物理上限（不产生黑画布）',
  ovOn <= Math.sqrt(RC.MAX_CANVAS_AREA / (1920 * 1080)) + 1e-9);
delete cfg.overlayDpr;
RC.apply_dev_pressure({ devHighPressureMode: false });

/* ══════════ 3. OverlayManager：backing ×4，CSS 尺寸不变 ══════════ */
console.log('\n--- 3. 覆盖层 backing 与 CSS 几何 ---');
vm.runInContext(read('src/modules/canvas/overlay-manager.js'), APP.sandbox, { filename: 'overlay-manager.js' });
{
  const OM = APP.win.OverlayManager;
  const canvas = make_canvas();
  const om = new OM({ resolution: RC });
  om.attach(canvas, make_ctx(), 1024, 768);
  eq('关闭时 backing 宽 = CSS 宽', canvas.width, 1024);
  eq('关闭时 backing 高 = CSS 高', canvas.height, 768);

  RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
  om.resize(1024, 768);
  eq('开启时 backing 宽 ×4', canvas.width, 4096);
  eq('开启时 backing 高 ×4', canvas.height, 3072);
  eq('开启时 CSS 宽不变', canvas.style.width, '1024px');
  eq('开启时 CSS 高不变', canvas.style.height, '768px');
  RC.apply_dev_pressure({ devHighPressureMode: false });
}

/* ══════════ 4. TileRenderer：瓦片网格不变，单块 backing ×4 ══════════ */
console.log('\n--- 4. 瓦片网格与单块 backing ---');
vm.runInContext(read('src/modules/canvas/tile-renderer.js'), APP.sandbox, { filename: 'tile-renderer.js' });
{
  const TileRenderer = APP.win.TileRenderer;
  const tr = new TileRenderer({
    getVisibleRect: () => ({ x: 0, y: 0, width: 1000, height: 600 }),
    canvasW: 1000, canvasH: 600, lazyCanvasAlloc: true,
  });
  tr.init_tiles(make_element(), 1);
  const gridOff = { cols: tr._gridCols, rows: tr._gridRows, rects: tr.tileInfos.map((i) => i.rect) };
  eq('关闭时目标 DPR = 1', tr._calc_target_dpr(1), 1);
  const info = tr.tileInfos[0];
  tr._ensure_tile_canvas(info, tr._calc_target_dpr(1));
  eq('关闭时瓦片 backing 宽 = 瓦片内容宽', info.canvas.width, info.rect.width);
  eq('关闭时瓦片 backing 高 = 瓦片内容高', info.canvas.height, info.rect.height);

  RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
  eq('开启时目标 DPR = 4', tr._calc_target_dpr(1), 4);
  const info2 = tr.tileInfos[1];
  tr._ensure_tile_canvas(info2, tr._calc_target_dpr(1));
  eq('开启时瓦片 backing 宽 ×4', info2.canvas.width, info2.rect.width * 4);
  eq('开启时瓦片 backing 高 ×4', info2.canvas.height, info2.rect.height * 4);
  eq('开启时瓦片 CSS 宽不变', info2.canvas.style.width, info2.rect.width + 'px');
  eq('开启时瓦片 CSS 高不变', info2.canvas.style.height, info2.rect.height + 'px');
  eq('开启时瓦片网格列数不变', tr._gridCols, gridOff.cols);
  eq('开启时瓦片网格行数不变', tr._gridRows, gridOff.rows);
  eq('开启时每块瓦片矩形逐项不变',
    JSON.stringify(tr.tileInfos.map((i) => i.rect)) === JSON.stringify(gridOff.rects), true);
  RC.apply_dev_pressure({ devHighPressureMode: false });
}

/* ══════════ 5. 页面位图 DPR（阅读器真实方法） ══════════ */
console.log('\n--- 5. 页面位图 DPR（_calculate_adaptive_dpr）---');
{
  const src = 'function ' + extract_reader_method('_calculate_adaptive_dpr').trim();
  const fn = vm.runInContext('(' + src + ')', APP.sandbox);
  const call = (s, active, visible) => fn.call({}, s, active, visible);
  const dprOff = call(1, true, true);
  eq('关闭：活动页 scale1 = 1', dprOff, 1);
  eq('关闭：邻页 scale2.5 封顶 2', call(2.5, false, true), 2);
  eq('关闭：离屏 scale5 = 1', call(5, false, false), 1);
  RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
  const dprOn = call(1, true, true);
  eq('开启：活动页 scale1 = 4', dprOn, 4);
  eq('开启：邻页 scale2.5 = 8', call(2.5, false, true), 8);
  eq('开启：离屏 scale5 = 4', call(5, false, false), 4);
  // 页位图宽 = ceil(css_w × dpr)，css_w 由第 6 节证明与压力无关。
  const CSS_W = 1888;
  eq('页位图宽：关闭 = css_w', Math.ceil(CSS_W * dprOff), CSS_W);
  eq('页位图宽：开启 = 4 × css_w', Math.ceil(CSS_W * dprOn), CSS_W * 4);
  eq('页位图高同步 ×4（同一宽高比）', Math.ceil(CSS_W * dprOn / 0.70710678) / Math.ceil(CSS_W * dprOff / 0.70710678) > 3.99, true);
  RC.apply_dev_pressure({ devHighPressureMode: false });
}

/* ══════════ 6. CSS 布局几何：页盒 / 落点 / 滚动范围逐项相等 ══════════ */
console.log('\n--- 6. CSS 布局几何（页盒 / 位置 / 滚动范围）---');
{
  // 传 window 进执行作用域：方法本身不读它，但变异版若把压力系数接进布局
  // （window.ResolutionController.device_pixel_factor）必须能被本探针抓到。
  const baseWidthFn = new Function('window', 'return function ' + extract_reader_method('_get_page_base_width').trim() + ';')(APP.win);
  const boxFn = new Function('window', 'return function ' + extract_reader_method('_set_page_box_size').trim() + ';')(APP.win);
  const layoutFn = new Function('window', 'return function ' + extract_reader_method('_compute_page_layout').trim() + ';')(APP.win);

  const container = { clientWidth: 1920 };
  const widthCtx = { _scroll_container: container, _base_width_cache: null };
  const wOff = baseWidthFn.call(widthCtx, []);
  eq('关闭时基准页宽 = 容器宽 - 32', wOff, 1888);
  eq('开启（重新读取）时基准页宽逐项相等', (() => {
    RC.apply_dev_pressure({ developerMode: true, devHighPressureMode: true });
    widthCtx._base_width_cache = null;
    return baseWidthFn.call(widthCtx, []);
  })(), wOff);

  const runBox = () => {
    const el = { style: {} };
    const pd = { page_element: el, aspect_ratio: 595 / 842, _img_el: null, pdf_canvas: null, _tiles_container: null };
    let invalidations = 0;
    boxFn.call({ _get_page_aspect: (p) => p.aspect_ratio, _invalidate_page_positions: () => invalidations++ }, pd, 1888);
    return { w: el.style.width, h: el.style.height, invalidations };
  };
  const boxOff = runBox();
  const boxOn = runBox();
  eqAll('开启时页盒 CSS 尺寸逐项相等', boxOn, boxOff);
  eq('页盒宽 = 基准页宽', boxOff.w, '1888px');
  ok('页盒高由宽高比决定（非零）', parseFloat(boxOff.h) > 0);

  const runLayout = (pages) => {
    const wrap = { style: {} };
    const ctx = {
      page_manager: { pages_list: pages },
      _layout_gap: 16, _layout_pad: 16, _zoom_wrapper: wrap,
      _get_page_base_width: () => 1888,
      _get_page_aspect: (pd) => pd.aspect_ratio,
    };
    layoutFn.call(ctx, []);
    return {
      tops: ctx._page_positions.tops, heights: ctx._page_positions.heights,
      total: ctx._page_positions.total, stale: ctx._page_positions.stale,
      clamped: ctx._layout_total_clamped,
      wrapStyle: { width: wrap.style.width, height: wrap.style.height, padding: wrap.style.padding, position: wrap.style.position },
    };
  };
  const pages = Array.from({ length: 7 }, (_, i) => ({ aspect_ratio: i === 3 ? 1.3 : 595 / 842 }));
  const layoutOff = runLayout(pages);
  const layoutOn = runLayout(pages);
  eqAll('开启时每页落点（tops）与页高逐项相等', { tops: layoutOn.tops, heights: layoutOn.heights }, { tops: layoutOff.tops, heights: layoutOff.heights });
  eq('开启时滚动范围（逻辑总高）相等', layoutOn.total, layoutOff.total);
  eqAll('开启时包裹层 CSS 尺寸/内边距/定位逐项相等', layoutOn.wrapStyle, layoutOff.wrapStyle);
  eq('落点单调递增（布局有效，非空断言）', layoutOff.tops.every((t, i) => i === 0 || t > layoutOff.tops[i - 1]), true);
  RC.apply_dev_pressure({ devHighPressureMode: false });
}

/* ══════════ 7. 渲染档位预算：零回归 / ×4 / 与极低·高内存组合 ══════════ */
console.log('\n--- 7. apply_perf_tier 预算 ---');
const readerSrc = read_reader_source();
const applyM = /apply_perf_tier\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(readerSrc);
if (!applyM) { console.log('FAIL  未找到 apply_perf_tier'); process.exit(1); }
const T = new Function(/const RENDER_PERF_TIERS\s*=\s*\{[\s\S]*?\n\};/.exec(readerSrc)[0] + ' return RENDER_PERF_TIERS;')();
const NAMES = new Function('return [' + /const RENDER_PERF_TIER_NAMES\s*=\s*\[([^\]]+)\]/.exec(readerSrc)[1] + ']')();
const E = new Function(/const EXTREME_LOW_SPEC\s*=\s*\{[\s\S]*?\n\};/.exec(readerSrc)[0] + ' return EXTREME_LOW_SPEC;')();

const makeApply = (winMock) => new Function('window', 'RENDER_PERF_TIERS', 'RENDER_PERF_TIER_NAMES',
  'PREMOUNT_NEAR_PAGES', 'HIGH_MEMORY_PRELOAD_MULT', 'EXTREME_LOW_SPEC', 'TEXTURE_BUDGET_CAP_BYTES',
  'return function (tier, highMemory = false, extremeLow = false) {' + applyM[1] + '\n};')(
  winMock, T, NAMES, 5, 3, E, TEXTURE_CAP);

const mkReader = (is_open, poolLen = 3) => ({
  is_open,
  _canvas_pool: new Array(poolLen).fill({}),
  _render_host: null,
  _display_canvas_pool: [1, 2, 3].map(() => ({ width: 100, height: 100, __pooled: true })),
  _display_canvas_pool_bytes: 3 * 100 * 100 * 4,
  _calls: [],
  _bitmap_cache_clear() { this._calls.push('cache_clear'); },
  _cleanup_hidden_page_gpu() { this._calls.push('cleanup'); },
  _invalidate_page_positions() { this._calls.push('invalidate_pos'); },
  _dr_motion_dpr_until: 1,
  _dr_arm_motion_upgrade() { this._calls.push('arm_upgrade'); },
  _check_page_visibility() { this._calls.push('visibility'); },
});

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
  canvas_budget_bytes: '_canvas_budget_bytes',
  sidebar_thumbnail_cache_max: '_sidebar_thumbnail_cache_max',
};
// 设备像素口径的字段（高压模式下 ×4）；其余是页数/屏数/计数，保持档位原值。
const PIXEL_FIELDS = ['raster_max_dev_w', 'motion_dpr_max', 'bitmap_cache_bytes',
  'bitmap_l2_bytes', 'display_canvas_pool_bytes', 'canvas_budget_bytes'];
// 聚合纹理预算上限：从源码解析（不在探针里抄一份值）。
const TEXTURE_CAP = new Function('return ' +
  /const TEXTURE_BUDGET_CAP_BYTES = ([^;]+);/.exec(readerSrc)[1] + ';')();
const CAP_FIELDS = ['bitmap_cache_bytes', 'bitmap_l2_bytes',
  'display_canvas_pool_bytes', 'canvas_budget_bytes'];
// 高内存模式关闭时 L2 被关闭（v0.5.0 之后新增的缓存，只在高内存模式启用）
const l2_off = (src) => ({ ...src, bitmap_l2_bytes: 0 });
/** 聚合上限的缩放比：四项字节预算 × mul 之后若超上限，按比例缩 */
const cap_scale = (src, mul) => {
  const sum = CAP_FIELDS.reduce((a, k) => a + src[k] * mul, 0);
  return sum > TEXTURE_CAP ? TEXTURE_CAP / sum : 1;
};

const applyNoWin = makeApply(undefined);  // 无 window：零回归路径
const applyF1 = makeApply({ ResolutionController: { device_pixel_factor: () => 1 } });
const applyF2 = makeApply({ ResolutionController: { device_pixel_factor: () => 2 } });
const applyL2On = makeApply({
  ResolutionController: { device_pixel_factor: () => 2 },
  __devL2BitmapCache: true,
});
const applyF4 = makeApply({ ResolutionController: { device_pixel_factor: () => 4 } });

// L2 位图缓存受实验开关门控（默认关闭 → 预算 0），不再是档位原值。
const tierWant = (k, tier, pressure) => {
  if (k === 'bitmap_l2_bytes') return 0;
  const base = T[tier][k];
  return pressure === 2 && PIXEL_FIELDS.includes(k) ? base * 2 : base;
};

for (const tier of NAMES) {
  {
    const r = mkReader(true); applyNoWin.call(r, tier);
    const base = l2_off(T[tier]);
    const wrong = Object.entries(FIELD).filter(([k, f]) => r[f] !== base[k]).map(([k]) => k);
    eq(tier + ' 无 window：全部字段 = 档位原值（零回归，L2 关闭）', wrong.join(','), '');
  }
  {
    const r = mkReader(true); applyF1.call(r, tier);
    const base = l2_off(T[tier]);
    const wrong = Object.entries(FIELD).filter(([k, f]) => r[f] !== base[k]).map(([k]) => k);
    eq(tier + ' 系数=1：全部字段 = 档位原值（零回归，L2 关闭）', wrong.join(','), '');
  }
  {
    const r = mkReader(true); applyF2.call(r, tier);
    const wrong = Object.entries(FIELD).filter(([k, f]) => r[f] !== tierWant(k, tier, 2)).map(([k]) => k);
    eq(tier + ' 系数=2：设备像素字段 ×2，窗口/计数不变', wrong.join(','), '');
    eq(tier + ' 系数=2：档位镜像不变', r.render_perf_tier, tier);
  }
  {
    const r = mkReader(true); applyF4.call(r, tier);
    const src4 = l2_off(T[tier]);
    const s4 = cap_scale(src4, 4);
    const wrong = Object.entries(FIELD).filter(([k, f]) => {
      const want = !PIXEL_FIELDS.includes(k) ? T[tier][k]
        : (CAP_FIELDS.includes(k) ? Math.floor(src4[k] * 4 * s4) : T[tier][k] * 4);
      return r[f] !== want;
    }).map(([k]) => k);
    eq(tier + ' 系数=4：设备像素字段 ×4，窗口/计数不变', wrong.join(','), '');
    eq(tier + ' 系数=4：档位镜像不变', r.render_perf_tier, tier);
  }
}
{
  const off = mkReader(true); applyF1.call(off, 'balanced');
  const on = mkReader(true); applyL2On.call(on, 'balanced');
  eq('L2 实验开关默认关闭：L2 预算 = 0', off._bitmap_l2_max_bytes, 0);
  eq('L2 实验开关开启：L2 预算 = 档位值 × 设备像素系数',
    on._bitmap_l2_max_bytes, T.balanced.bitmap_l2_bytes * 2);
}
{
  const r = mkReader(true); applyF2.call(r, 'balanced', false, true);
  const se2 = cap_scale(E, 2);
  const wrong = Object.entries(FIELD).filter(([k, f]) => {
    const want = !PIXEL_FIELDS.includes(k) ? E[k]
      : (CAP_FIELDS.includes(k) ? Math.floor(E[k] * 2 * se2) : E[k] * 2);
    return r[f] !== want;
  }).map(([k]) => k);
  eq('极低配置 + 高压×2：逐字段 = 极低值 × 设备像素系数（语义不变）', wrong.join(','), '');
  eq('极低配置 + 高压×2：L2 仍为 0', r._bitmap_l2_max_bytes, 0);
  eq('极低配置 + 高压×2：_extreme_low_spec 仍为 true', r._extreme_low_spec, true);
}
{
  const r = mkReader(true); applyF4.call(r, 'balanced', false, true);
  const se = cap_scale(E, 4);
  const wrong = Object.entries(FIELD).filter(([k, f]) => {
    const want = !PIXEL_FIELDS.includes(k) ? E[k]
      : (CAP_FIELDS.includes(k) ? Math.floor(E[k] * 4 * se) : E[k] * 4);
    return r[f] !== want;
  }).map(([k]) => k);
  eq('极低配置 + 高压：逐字段 = 极低值 × 设备像素系数（语义不变）', wrong.join(','), '');
  eq('极低配置 + 高压：L2 仍为 0', r._bitmap_l2_max_bytes, 0);
  eq('极低配置 + 高压：_extreme_low_spec 仍为 true', r._extreme_low_spec, true);
}
{
  const r = mkReader(true); applyF4.call(r, 'balanced', true, false);
  eq('高内存 + 高压：预加载窗口仍按 3 倍（窗口不改）',
    r._image_keep_distance, T.balanced.image_keep_distance * 3);
  const shm = cap_scale(T.balanced, 12);
  eq('高内存 + 高压：位图缓存 = 档位 × 3 × 4 × 聚合缩放',
    r._bitmap_cache_max_bytes, Math.floor(T.balanced.bitmap_cache_bytes * 3 * 4 * shm));
  eq('高内存 + 高压：L2 = 档位 × 3 × 4 × 聚合缩放',
    r._bitmap_l2_max_bytes, Math.floor(T.balanced.bitmap_l2_bytes * 3 * 4 * shm));
  eq('高内存 + 高压：_high_memory_mode 仍为 true', r._high_memory_mode, true);
}
{
  // 聚合上限来自设置：调到 8GB 时同样的 ×4 预算不再被缩放
  const applyF4Cap8 = makeApply({
    ResolutionController: { device_pixel_factor: () => 4 },
    __gpuTextureBudgetMB: 8192,
  });
  const r = mkReader(true); applyF4Cap8.call(r, 'balanced');
  const wrong = Object.entries(FIELD).filter(([k, f]) => {
    const want = k === 'bitmap_l2_bytes' ? 0
      : (PIXEL_FIELDS.includes(k) ? T.balanced[k] * 4 : T.balanced[k]);
    return r[f] !== want;
  }).map(([k]) => k);
  eq('聚合上限可调：8GB 时不再缩放', wrong.join(','), '');
}
{
  const r = mkReader(true); applyF4.call(r, 'low', true, true);
  eq('极低 + 高内存 + 高压：高内存仍被忽略', r._high_memory_mode, false);
  eq('极低 + 高内存 + 高压：预加载不放大', r._image_keep_distance, E.image_keep_distance);
}
eq('RENDER_PERF_TIER_NAMES 仍是三档（高压不是第四个档位）', NAMES.join(','), 'low,balanced,high');

// 预渲染字节预算由位图缓存派生：balanced 下必须 ×4。
// 方法体引用的模块级常量（如 PRERENDER_CACHE_SHARE）从源码里现取，不在这里抄一份值。
{
  const methodSrc = extract_reader_method('_prerender_byte_budget').trim();
  const pageRenderSrc = read('src/modules/pdf/reader/pages-render.js');
  const constNames = [...new Set([...methodSrc.matchAll(/\b([A-Z][A-Z0-9_]{2,})\b/g)].map((m) => m[1]))];
  const injected = constNames.map((n) => {
    const m = new RegExp('const\\s+' + n + '\\s*=\\s*([^;]+);').exec(pageRenderSrc);
    if (!m) throw new Error('pages-render.js 里找不到方法引用的常量 ' + n);
    return 'const ' + n + ' = ' + m[1] + ';';
  }).join('\n');
  const fn = new Function(injected + '\nreturn function ' + methodSrc + ';')();
  const off = fn.call({ _bitmap_cache_max_bytes: T.balanced.bitmap_cache_bytes });
  const on = fn.call({ _bitmap_cache_max_bytes: T.balanced.bitmap_cache_bytes * 4 });
  eq('预渲染字节预算随位图缓存 ×4（balanced）', on, off * 4);
  ok('预渲染字节预算为非零有限值', Number.isFinite(on) && on > 0);
}

/* ══════════ 7b. 纹理压力守卫：70% 清理 / 90% 关缓存 / 40% 恢复 ══════════ */
console.log('\n--- 7b. 纹理压力守卫 ---');
{
  const names = ['_texture_pressure_usage', '_check_texture_pressure',
    '_purge_texture_caches', '_apply_texture_pressure'];
  const methodsSrc = names.map((n) => extract_reader_method(n)).join(',');
  const fakeConsole = { info() {}, warn() {} };
  const makeGuard = (perf) => new Function('performance', 'console',
    'return {' + methodsSrc + '};')(perf, fakeConsole);

  const makePressureReader = ({ l1 = 0, l2 = 0, pool = 0, tiles = [], total = 100 } = {}) => {
    const calls = [];
    const r = {
      _texture_budget_total_bytes: total,
      _bitmap_cache_bytes: l1,
      _bitmap_l2_bytes: l2,
      _display_canvas_pool_bytes: pool,
      _pages_with_tiles: new Set(tiles.map((_, i) => i)),
      page_manager: { pages_list: tiles.map((b) => ({ tile_renderer: { estimate_bytes: () => b } })) },
      _display_canvas_pool: [{ width: 10, height: 10, __pooled: true }],
      _display_canvas_spill: [{ width: 20, height: 20 }],
      _bitmap_cache_max_bytes: 40,
      _bitmap_cache_max_entries: 8,
      _bitmap_l2_max_bytes: 20,
      _display_canvas_pool_max_bytes: 20,
      _display_canvas_pool_max_count: 4,
      _texture_pressure_level: 0,
      _texture_pressure_at: 0,
      _texture_pressure_purging: false,
      calls,
      _bitmap_l2_clear() { calls.push('l2'); this._bitmap_l2_bytes = 0; },
      _bitmap_cache_evict() { calls.push('l1'); this._bitmap_cache_bytes = 0; },
      _cleanup_hidden_page_gpu() { calls.push('cleanup'); },
      _cancel_sidebar_thumb_prefetch() { calls.push('prefetch'); },
      _render_host: { cancel_queued_prerenders() { calls.push('prerender'); } },
    };
    r._texture_pressure_snapshot = {
      _bitmap_cache_max_bytes: r._bitmap_cache_max_bytes,
      _bitmap_cache_max_entries: r._bitmap_cache_max_entries,
      _bitmap_l2_max_bytes: r._bitmap_l2_max_bytes,
      _display_canvas_pool_max_bytes: r._display_canvas_pool_max_bytes,
      _display_canvas_pool_max_count: r._display_canvas_pool_max_count,
    };
    return r;
  };

  {
    // 50% < 70%：正常区，绝不能清理。
    const r = makePressureReader({ l1: 30, l2: 10, pool: 5, tiles: [5], total: 100 });
    const M = makeGuard({ now: () => 1000 }); Object.assign(r, M);
    eq('占用 50%：级别 0', r._check_texture_pressure(true), 0);
    eq('占用 50%：不做任何清理', r.calls.join(','), '');
  }
  {
    const r = makePressureReader({ l1: 40, l2: 10, pool: 10, tiles: [15], total: 100 });
    const M = makeGuard({ now: () => 1000 }); Object.assign(r, M);
    eq('占用 75%：清理但不关缓存', r._check_texture_pressure(true), 1);
    for (const c of ['l2', 'l1', 'cleanup', 'prefetch', 'prerender']) {
      ok('75% 执行 ' + c, r.calls.includes(c));
    }
    eq('75%：L2 上限未改', r._bitmap_l2_max_bytes, 20);
    eq('75%：L1 上限未改', r._bitmap_cache_max_bytes, 40);
    eq('75%：空闲画布（含冷备）已清空',
      r._display_canvas_pool.length + r._display_canvas_spill.length, 0);
  }
  {
    // 95% ≥ 90%：直接关缓存（不等清理后的结果）
    const r = makePressureReader({ l1: 40, l2: 20, pool: 10, tiles: [25], total: 100 });
    const M = makeGuard({ now: () => 1000 }); Object.assign(r, M);
    eq('占用 95%：级别 2', r._check_texture_pressure(true), 2);
    eq('级别 2：L2 关闭', r._bitmap_l2_max_bytes, 0);
    ok('级别 2：L1 压到 16MB 以内', r._bitmap_cache_max_bytes <= 16 * 1024 * 1024);
    eq('级别 2：显示池上限归零', r._display_canvas_pool_max_bytes, 0);
  }
  {
    // 滞回：<40% 才恢复；70% / 50% 都保持级别 2
    const r = makePressureReader({ l1: 95, tiles: [], total: 100 });
    const M = makeGuard({ now: () => 1000 }); Object.assign(r, M);
    eq('先到级别 2', r._check_texture_pressure(true), 2);
    r._bitmap_cache_bytes = 70;
    eq('70%：不恢复', r._check_texture_pressure(true), 2);
    r._bitmap_cache_bytes = 50;
    eq('50%：不恢复', r._check_texture_pressure(true), 2);
    r._bitmap_cache_bytes = 35;
    eq('35%：恢复', r._check_texture_pressure(true), 0);
    eq('恢复后 L2 上限回到快照', r._bitmap_l2_max_bytes, 20);
    eq('恢复后 L1 上限回到快照', r._bitmap_cache_max_bytes, 40);
  }
  {
    // 快速滑动：不刷新缓存；停手后补一次（75% 只清理，不关缓存）。
    const r = makePressureReader({ l1: 75, tiles: [], total: 100 });
    const M = makeGuard({ now: () => 1000 }); Object.assign(r, M);
    r._dr_renders_paused = () => true;
    eq('滑动中：级别不变', r._check_texture_pressure(true), 0);
    eq('滑动中不刷新缓存', r.calls.join(','), '');
    eq('滑动中记下待刷新', r._texture_pressure_deferred, true);
    r._dr_renders_paused = () => false;
    eq('停手后：级别 1', r._check_texture_pressure(true), 1);
    ok('停手后刷新缓存', r.calls.includes('l1'));
    eq('刷新后清掉待办', r._texture_pressure_deferred, false);
  }
  {
    // 振荡上限：恢复 3 次后不再开缓存，防止反复重建。
    const r = makePressureReader({ l1: 95, tiles: [], total: 100 });
    Object.assign(r, makeGuard({ now: () => 1000 }));
    for (let i = 1; i <= 3; i++) {
      eq('第 ' + i + ' 次先进入级别 2', r._check_texture_pressure(true), 2);
      r._bitmap_cache_bytes = 35;
      eq('第 ' + i + ' 次恢复', r._check_texture_pressure(true), 0);
      r._bitmap_cache_bytes = 95;
    }
    eq('第 4 次先进入级别 2', r._check_texture_pressure(true), 2);
    r._bitmap_cache_bytes = 35;
    eq('第 4 次不再恢复', r._check_texture_pressure(true), 2);
    eq('达到上限后预算保持关闭值', r._bitmap_l2_max_bytes, 0);
  }
  {
    // 节流：500ms 内的第二次调用不重复清理
    let now = 1000;
    const r = makePressureReader({ l1: 95, tiles: [], total: 100 });
    const G = makeGuard({ now: () => now }); Object.assign(r, G);
    r._check_texture_pressure(false);
    const first = r.calls.length;
    r._bitmap_l2_bytes = 95;
    r._check_texture_pressure(false);
    eq('节流窗口内不重复清理', r.calls.length, first);
    now += 600;
    r._check_texture_pressure(false);
    ok('节流窗口过后重新检查', r.calls.length > first);
  }
}

/* ══════════ 8. 设置保存 / 回放 ══════════ */
console.log('\n--- 8. 设置保存与回放 ---');
{
  const sb = make_app_sandbox({ dpr: 1 });
  const rc = sb.win.ResolutionController;
  rc.apply_persisted({ developerMode: true, devHighPressureMode: true });
  eq('启动回放后系数 = 4', rc.device_pixel_factor(), 4);
  rc.apply_persisted({});
  eq('回放增量补丁：缺键保持原值', rc.device_pixel_factor(), 4);
  rc.apply_persisted({ developerMode: false });
  eq('回放 developerMode=false：高压不再生效', rc.device_pixel_factor(), 1);
  rc.apply_persisted({ developerMode: true, devHighPressureMode: false });
  eq('回放高压=false：系数回 1', rc.device_pixel_factor(), 1);
}
{
  const init = stripComments(read('src/init.js'));
  ok('init.js 首帧前调用 apply_persisted',
    /ResolutionController\?\.apply_persisted\(settings\)/.test(init));
  const main = stripComments(read('src/main.js'));
  ok('main.js 设置变更调用 apply_dev_pressure',
    /ResolutionController\.apply_dev_pressure\(settings\)/.test(main));
  ok('main.js 系数变化时重建 DPR 上下文',
    /pressure_changed[\s\S]{0,120}refresh_all\(true\)/.test(main));
  ok('main.js 系数变化时重放渲染档位预算',
    /if \(pressure_changed\)[\s\S]{0,200}apply_perf_tier\?\.\(/.test(main));
  const dev = stripComments(read('src/modules/developer/developer-options.js'));
  ok('开发者页有高压开关', /id: 'devHighPressureToggle'/.test(dev) && /devHighPressureToggle'/.test(dev));
  ok('高压开关默认只认显式 true', /s\.devHighPressureMode === true/.test(dev));
  ok('高压开关保存同一键', /devHighPressureMode: toggle\.checked/.test(dev));
  ok('开发者开关走会广播的保存入口', /settings_save_all_local/.test(dev));
  ok('高压开关挂 i18n 标签与说明',
    /developer\.highPressureMode'/.test(dev) && /developer\.highPressureModeHint'/.test(dev));
}

/* ══════════ 8b. 实验性渲染开关：执行 developer-options 构造/回显/保存 ══════════ */
console.log('\n--- 8b. 实验性渲染开关（执行型）---');
{
  // 最小 DOM：_devEl 只用 createElement / createTextNode / appendChild /
  // setAttribute / addEventListener / replaceChildren；getElementById 在已建好的树里按 id 查。
  class MockEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.listeners = {};
      this.style = {};
      this.attrs = {};
      this.id = '';
      this.className = '';
      this.textContent = '';
      this.checked = false;
      this.value = '';
    }
    appendChild(c) { this.children.push(c); return c; }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    dispatch(type) { (this.listeners[type] || []).forEach((fn) => fn()); }
    walk(out = []) {
      out.push(this);
      for (const c of this.children) if (c instanceof MockEl) c.walk(out);
      return out;
    }
  }
  const page = new MockEl('div');
  page.id = 'pageDevOptions';
  const doc = {
    createElement: (tag) => new MockEl(tag),
    createTextNode: (t) => ({ text: String(t) }),
    getElementById: (id) => page.walk().find((n) => n.id === id) || null,
  };
  const saved = [];
  const win = {
    i18n: { format_translate: (k) => k },
    settings_save_all_local: (patch) => { saved.push(patch); return Promise.resolve(true); },
  };
  const sandbox = { window: win, document: doc, console, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read('src/modules/developer/developer-options.js'), sandbox, { filename: 'developer-options.js' });
  const show = sandbox.developer_options_show_main;
  const load = sandbox.developer_options_load;
  ok('developer-options 暴露 show_main / load', typeof show === 'function' && typeof load === 'function');

  const ids = ['devL2BitmapCacheToggle', 'devAnnotationPreloadToggle', 'devCanvasSpillToggle'];
  show(0.4, 4, true, 60, 30, false, false, { devL2BitmapCache: true, devAnnotationPreload: false, devCanvasSpill: true });
  eq('三个实验性开关都已构造', ids.map((id) => !!doc.getElementById(id)).join(','), 'true,true,true');
  eq('回显按传入值（开/关/开）', ids.map((id) => doc.getElementById(id).checked).join(','), 'true,false,true');
  const nodes = page.walk();
  const badges = nodes.filter((n) => n.className === 'sp-exp-badge');
  eq('每个开关各带一个「实验性」徽标', badges.length, 4);
  eq('徽标文案走 developer.experimental', badges.every((b) => b.textContent === 'developer.experimental'), true);
  const hintTexts = nodes.filter((n) => n.className === 'sp-setting-hint').map((n) => n.textContent);
  const missingHints = ['developer.l2BitmapCacheHint', 'developer.annotationPreloadHint', 'developer.canvasSpillHint']
    .filter((k) => !hintTexts.includes(k));
  eq('三个说明文案都经 i18n 渲染', missingHints.join(','), '');

  doc.getElementById('devL2BitmapCacheToggle').checked = false;
  doc.getElementById('devL2BitmapCacheToggle').dispatch('change');
  doc.getElementById('devAnnotationPreloadToggle').checked = true;
  doc.getElementById('devAnnotationPreloadToggle').dispatch('change');
  doc.getElementById('devCanvasSpillToggle').checked = false;
  doc.getElementById('devCanvasSpillToggle').dispatch('change');
  eq('三个开关分别保存到自己的 Rust 键',
    JSON.stringify(saved), JSON.stringify([
      { devL2BitmapCache: false }, { devAnnotationPreload: true }, { devCanvasSpill: false },
    ]));

  win.__TAURI__ = { core: { invoke: () => Promise.resolve({ settings: {} }) } };
  await load();
  eq('缺键时三个实验开关都关闭（只认显式 true）',
    ids.map((id) => doc.getElementById(id).checked).join(','), 'false,false,false');
}

/* ══════════ 8c. 实验性渲染开关：init / main 的全局镜像与重放 ══════════ */
console.log('\n--- 8c. 实验性渲染开关：init / main 接线 ---');
{
  const pairs = [
    ['__devL2BitmapCache', 'devL2BitmapCache'],
    ['__devAnnotationPreload', 'devAnnotationPreload'],
    ['__devCanvasSpill', 'devCanvasSpill'],
  ];
  const init = stripComments(read('src/init.js'));
  for (const [g, k] of pairs) {
    ok('init.js 回放 ' + k + '（只认显式 true）',
      init.includes('window.' + g + ' = settings.' + k + ' === true;'));
  }
  ok('init.js 在 apply_perf_tier 之前写好三个镜像',
    init.indexOf('window.__devCanvasSpill') >= 0 &&
    init.indexOf('window.__devCanvasSpill') < init.indexOf('apply_perf_tier'));

  const main = stripComments(read('src/main.js'));
  for (const [g, k] of pairs) {
    ok('main.js settings-changed 同步 ' + k + '（只认显式 true）',
      main.includes('window.' + g + ' = settings.' + k + ' === true;'));
  }
  ok('main.js 任一实验开关变化时重放档位预算',
    /settings\.devL2BitmapCache !== undefined \|\| settings\.devAnnotationPreload !== undefined\s*\|\| settings\.devCanvasSpill !== undefined[\s\S]{0,1200}?apply_perf_tier\?\.\(/.test(main));
}

/* ══════════ 9. Rust 默认值与 9 个语言包 ══════════ */
console.log('\n--- 9. Rust 默认值与语言包 ---');
{
  const rs = read('src-tauri/src/lib.rs');
  // 默认值表的 Rust 函数名是 config_fetch_default（AGENTS 里的 settings_defaults 是旧称）。
  const defaults = /fn config_fetch_default\(\)[\s\S]*?\n\}/.exec(rs);
  ok('config_fetch_default（默认值表）存在', !!defaults);
  ok('默认值表含 devHighPressureMode 且默认 false（新配置不会默认开启）',
    !!defaults && /"devHighPressureMode":\s*false/.test(defaults[0]));
  ok('developerMode 默认值仍是 false', !!defaults && /"developerMode":\s*false/.test(defaults[0]));
  for (const k of ['devL2BitmapCache', 'devAnnotationPreload', 'devCanvasSpill']) {
    ok('默认值表含 ' + k + ' 且默认 false',
      !!defaults && new RegExp('"' + k + '":\\s*false').test(defaults[0]));
  }
  // 帧率模式默认值三处同源：Rust defaults / main.js DRAW_CONFIG / OOBE 初始 state。
  ok('frameRateMode 默认值与 DRAW_CONFIG / OOBE 同为 high',
    !!defaults && /"frameRateMode":\s*"high"/.test(defaults[0]));
  ok('main.js DRAW_CONFIG.frameRateMode 默认 high',
    /frameRateMode:\s*'high'/.test(stripComments(read('src/main.js'))));
  ok('oobe.js 初始 frameRateMode 为 high',
    /frameRateMode:\s*'high'/.test(stripComments(read('src/oobe.js'))));
  ok('默认值表含 gpuTextureBudgetMB 且默认 1024',
    !!defaults && /"gpuTextureBudgetMB":\s*1024/.test(defaults[0]));
  ok('数值校验覆盖 gpuTextureBudgetMB', /"gpuTextureBudgetMB" =>/.test(rs));
  // 下拉里的每个值都必须落在 Rust 校验区间内，否则保存后会被重置回默认值。
  ok('纹理上限下拉选项都在 Rust 校验范围内（128–8192MB）', (() => {
    const panel = read('src/modules/settings/settings-panel.js');
    const at = panel.indexOf('id="gpuTextureBudgetOptions"');
    const block = at >= 0 ? panel.slice(at, at + 1200) : '';
    const vals = [...block.matchAll(/data-value="(\d+)"/g)].map((m) => Number(m[1]));
    return vals.includes(128) && vals.includes(256) && vals.includes(1024)
      && vals.every((v) => v >= 128 && v <= 8192);
  })());
}
{
  // 实验性渲染开关的全部 i18n 键：缺键时 format_translate 返回键名本身，
  // 界面上会出现字面量而不是报错，所以必须逐语言包检查。
  const localeDir = path.join(ROOT, 'src/locales');
  const files = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json')).sort();
  const keys = ['experimental', 'l2BitmapCache', 'l2BitmapCacheHint',
    'annotationPreload', 'annotationPreloadHint', 'canvasSpill', 'canvasSpillHint'];
  const missing = [];
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const k of keys) {
      if (typeof j.developer?.[k] !== 'string' || !j.developer[k]) missing.push(f + ':' + k);
    }
  }
  eq('9 个语言包都带实验性开关的全部键', missing.join(','), '');
  // 说明必须点明「实验性 / 默认关闭」的口径；抽查中英两种，其余语言只校验非空。
  const zh = JSON.parse(fs.readFileSync(path.join(localeDir, 'zh-CN.json'), 'utf8')).developer;
  const en = JSON.parse(fs.readFileSync(path.join(localeDir, 'en-US.json'), 'utf8')).developer;
  const hintKeys = ['l2BitmapCacheHint', 'annotationPreloadHint', 'canvasSpillHint'];
  ok('zh-CN 三条说明都点明默认关闭', hintKeys.every((k) => zh[k].includes('默认关闭')));
  ok('en-US 三条说明都点明默认关闭', hintKeys.every((k) => en[k].includes('off by default')));
}
{
  const localeDir = path.join(ROOT, 'src/locales');
  const files = fs.readdirSync(localeDir).filter((f) => f.endsWith('.json')).sort();
  eq('语言包共 9 个', files.length, 9);
  const missing = [];
  const bad = [];
  for (const f of files) {
    const j = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    const label = j.developer?.highPressureMode;
    const hint = j.developer?.highPressureModeHint;
    if (typeof label !== 'string' || !label) missing.push(f + ':label');
    if (typeof hint !== 'string' || !hint) missing.push(f + ':hint');
    if (typeof hint === 'string' && !hint.includes('DPR')) bad.push(f);
  }
  eq('9 个语言包都带高压开关标签与说明', missing.join(','), '');
  eq('说明文案都点明 DPR 口径', bad.join(','), '');
}
{
  // developer-options.js 实际引用的每个 developer.* 键都必须在 9 个语言包里存在：
  // format_translate 缺键时返回 key 本身，界面上会出现字面量而不是报错。
  const dev = read('src/modules/developer/developer-options.js');
  const used = [...new Set([...dev.matchAll(/_tk\('(developer\.[\w.]+)'\)/g)].map((m) => m[1]))];
  ok('开发者页引用了 i18n 键（非空断言）', used.length > 0);
  const localeDir = path.join(ROOT, 'src/locales');
  const missing = [];
  for (const f of fs.readdirSync(localeDir).filter((x) => x.endsWith('.json'))) {
    const j = JSON.parse(fs.readFileSync(path.join(localeDir, f), 'utf8'));
    for (const key of used) {
      const v = key.split('.').slice(1).reduce((o, k) => (o == null ? o : o[k]), j.developer);
      if (typeof v !== 'string' || !v) missing.push(f + ':' + key);
    }
  }
  eq('开发者页引用的全部键在 9 个语言包中齐全', missing.join(','), '');
}

/* ══════════ 10. 因子单一来源 ══════════ */
console.log('\n--- 10. 因子单一来源（DPR 单源）---');
{
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else if (e.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  const files = walk(path.join(ROOT, 'src'));
  const hits = (re) => files.filter((f) => re.test(stripComments(fs.readFileSync(f, 'utf8'))))
    .map((f) => path.relative(path.join(ROOT, 'src'), f).replace(/\\/g, '/')).sort();
  eq('__devPressureFactor 只在控制器里定义（不得散读全局）',
    hits(/__devPressureFactor/).join(','), 'modules/canvas/resolution-controller.js');
  eq('高压开关状态 _dev_high_pressure 只存在于控制器',
    hits(/_dev_high_pressure/).join(','), 'modules/canvas/resolution-controller.js');
  // 读取方白名单：控制器是唯一定义处；perf 用它放预算，loaf-monitor 用它
  // 决定是否做 rIC 归因。新增读取方必须在这里登记，否则「别处又散读一份」
  // 的变异会被漏掉。
  eq('device_pixel_factor 只由控制器定义、读取方全部登记',
    hits(/device_pixel_factor/).join(','),
    'modules/canvas/resolution-controller.js,modules/pdf/reader/perf.js,modules/perf/loaf-monitor.js');
  eq('裸读 devicePixelRatio 仍只限控制器',
    hits(/devicePixelRatio/).join(','), 'modules/canvas/resolution-controller.js');
}

/* ══════════ 11. 预渲染 idle 批处理按 deadline 收口 ══════════ */
// 背景：8K 下单个 idle 回调实测 1.7~4.8s（LoAF user-callback），固定「连做 3 页」
// 把三块整页位图的提交拼进同一个回调。改为按 rIC 的 deadline 决定连做几页：
// 预算耗尽就立刻让出，下个 idle 继续（总量与顺序不变）。
console.log('\n--- 11. 预渲染 idle 批处理 ---');
{
  const methodSrc = extract_reader_method('_process_prerender_queue').trim();
  const run = async (remaining) => {
    const ric = [];
    const win = {
      requestIdleCallback: (cb, opts) => { ric.push({ cb, opts }); return ric.length; },
    };
    const fn = new Function('window', 'return function ' + methodSrc + ';')(win);
    const calls = [];
    const ctx = {
      _prerender_queue: [0, 1, 2, 3],
      _prerender_enabled: true,
      _is_prerendering: false,
      _idle_batch_left: 0,
      _idle_batch_until: 0,
      _dr_is_zooming: false,
      page_manager: { pages_list: [{}, {}, {}, {}] },
      _prerender_fits_budget: () => true,
      _prerender_page: (i) => { calls.push(i); return Promise.resolve(); },
      // 队列续体通过 this 递归回自己；提取出来的方法不在原型上，手动挂上
      _process_prerender_queue: fn,
    };
    fn.call(ctx);
    ric.shift().cb({ timeRemaining: () => remaining });
    // 排空微任务链：每页的 .then 续体都要在同一个 idle 任务里跑完
    for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r));
    return calls.length;
  };
  eq('idle 预算耗尽时只预渲染一页', await run(0), 1);
  eq('idle 有余量时连做三页', await run(100), 3);
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
