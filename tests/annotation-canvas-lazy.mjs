/**
 * annotation-canvas-lazy.mjs —— 批注画布懒加载（执行型）
 *
 * 规则（用户原话）：「除非画布上有笔迹，否则在滑动时暂时不加载画布，
 * 等滑动结束后立刻加载」。
 *
 * 语义：
 *  - 只针对批注/笔迹画布（tile 图层）。PDF 内容画布/图片层绝不延后。
 *  - 连续运动（拖拽/滚动/惯性/翻页动画）期间，空笔迹页不建画布、
 *    也不落 deferred 标记（否则收尾扫描永远进不来）。
 *  - 有笔迹页行为不变（运动期由错峰队列接住，收尾后补建）。
 *  - 运动结束的收尾扫描立即解析全部可见页；不可见页不碰。
 *  - 懒加载不得丢笔迹。
 *
 * 做法：从真实源码抠出方法体配 mock 执行（不是复刻品）。READER_SRC 可指向
 * 变异后的拼接源码，变异测试靠它证明每条守卫都能失败。
 */
import { read_reader_source_from_env } from './_reader-source.mjs';
import fs from 'node:fs';
import path from 'node:path';

const SRC = read_reader_source_from_env();

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
  ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
    Object.is(got, want));
}

// 源码断言前剥注释：本仓库的注释会点名被断言的标识符，includes() 会命中注释。
const stripComments = (s) => s
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^[ \t]*\/\/.*$/gm, '');

/** 从拼接源码里抠出唯一的方法体（大括号配平）。找不到或不唯一必须当场炸。 */
function methodBody(name) {
  const re = new RegExp('(?:^|\\n)    (?:async )?' + name + '\\s*\\([^)]*\\)\\s*\\{', 'g');
  const hits = [...SRC.matchAll(re)];
  if (hits.length !== 1) throw new Error(`methodBody: ${name} 匹配到 ${hits.length} 处（必须恰好 1 处）`);
  const start = SRC.indexOf('{', hits[0].index);
  let depth = 0;
  for (let i = start; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') {
      depth--;
      // 只取花括号内部：new Function 的 body 是语句序列，方法签名不能带进来
      if (depth === 0) return SRC.slice(start + 1, i);
    }
  }
  throw new Error(`methodBody: ${name} 大括号未配平`);
}

/** 编译方法体：形参必须显式列出（方法自己的参数也是自由变量）。 */
function compile(name, params = []) {
  return new Function(...params, methodBody(name));
}

const motionActive = compile('_dr_annotation_motion_active');
const canvasAllowed = compile('_dr_annotation_canvas_allowed', ['page_data']);
const initPageTiles = compile('_init_page_tiles', ['page_index', 'TileRenderer', 'localStorage']);
const renderPageStrokes = compile('_render_page_strokes', ['page_index']);
const settleLayers = compile('_dr_settle_annotation_layers');
const onPageVisible = compile('_on_page_visible', ['page_index']);
const resolveEmpty = compile('_dr_resolve_empty_annotation', ['page_data']);
const enforceAnnotationBudget = compile('_enforce_annotation_canvas_budget', ['exclude_index']);

for (const [name, fn] of [
  ['_dr_annotation_motion_active', motionActive],
  ['_dr_annotation_canvas_allowed', canvasAllowed],
  ['_init_page_tiles', initPageTiles],
  ['_render_page_strokes', renderPageStrokes],
  ['_dr_settle_annotation_layers', settleLayers],
  ['_on_page_visible', onPageVisible],
  ['_dr_resolve_empty_annotation', resolveEmpty],
  ['_enforce_annotation_canvas_budget', enforceAnnotationBudget],
]) {
  eq('抠出 ' + name + '（是函数）', typeof fn, 'function');
}
if (fail) { console.log('\n抠方法失败，后续断言全部失去意义'); process.exit(1); }

// ===== 公共 mock =====

const localStorageStub = { getItem: () => null };

function makePage(i, { strokes = [], mode = 'pdfjs' } = {}) {
  return {
    index: i,
    page_num: i + 1,
    render_mode: mode,
    stroke_history: strokes.slice(),
    is_visible: false,
    is_virtualized: false,
    is_tiles_initialized: false,
    _tiles_deferred: false,
    _tiles_force: false,
    tile_renderer: null,
    page_element: { style: { width: '800px', height: '1132px' } },
    _tiles_container: {
      __w: 800, __h: 1132, style: {}, children: [],
      set innerHTML(v) { if (v === '') this.children.length = 0; },
    },
    _img_el: null,
    coord_width: 800,
    coord_height: 1132,
    aspect_ratio: 800 / 1132,
    pdf_canvas: null,
    pdf_render_css_width: 0,
    pdf_render_dpr: 0,
    pdf_render_promise: null,
    pdf_render_inflight: null,
    _dr_commit_pending: false,
    _dr_placeholder_done: false,
    _vis_key: null,
    _visible_cleanup_timeout_id: null,
  };
}

/**
 * 瓦片渲染器的执行替身：init_tiles 真的按页尺寸建网格画布并记字节，
 * rebuild_all 真的读 _strokeHistoryRef 记录「本页渲染指令序列」。
 * 这样「零画布 / 零 backing store / 笔迹不丢 / 输出等价」都是可观测的。
 */
function makeTileRendererClass(stats) {
  return class FakeTileRenderer {
    constructor(options) {
      this.options = options;
      this._strokeHistoryRef = options.strokeHistoryRef || null;
      this.tileInfos = [];
      this.rebuiltStrokes = null;
      this.markedAll = false;
      stats.instances++;
    }
    init_tiles(wrapper, scale) {
      this._lastScale = scale;
      const W = wrapper.__w || 800, H = wrapper.__h || 1132;
      const cols = Math.max(1, Math.ceil(W / 512));
      const rows = Math.max(1, Math.ceil(H / 512));
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const canvas = { width: 512, height: 512, style: {} };
          stats.canvases++;
          stats.bytes += 512 * 512 * 4;
          this.tileInfos.push({ key: c + '_' + r, canvas });
          wrapper.children.push(canvas);
        }
      }
    }
    mark_strokes_changed() { this._strokeVersion = (this._strokeVersion || 0) + 1; }
    mark_all() { this.markedAll = true; }
    rebuild_all() {
      this.rebuiltStrokes = (this._strokeHistoryRef || []).slice();
      stats.rebuilds++;
    }
    diag_content_ratio() { return {}; }
    destroy() {
      for (const info of this.tileInfos) {
        info.canvas.width = 0;
        info.canvas.height = 0;
      }
      this.tileInfos = [];
    }
  };
}

/** 把真实的方法挂到 mock 上（this 语义与真实类一致）。 */
function attachReal(r, { TileRenderer } = {}) {
  r._dr_annotation_motion_active = function () { return motionActive.call(this); };
  r._dr_annotation_canvas_allowed = function (pd) { return canvasAllowed.call(this, pd); };
  if (TileRenderer) {
    r._init_page_tiles = function (i) {
      return initPageTiles.call(this, i, TileRenderer, localStorageStub);
    };
    r._render_page_strokes = function (i) { return renderPageStrokes.call(this, i); };
  }
  r._dr_settle_annotation_layers = function () { return settleLayers.call(this); };
  r._on_page_visible = function (i) { return onPageVisible.call(this, i); };
  r._dr_resolve_empty_annotation = function (pd) { return resolveEmpty.call(this, pd); };
  r._enforce_annotation_canvas_budget = function (i) { return enforceAnnotationBudget.call(this, i); };
  return r;
}

/** 可执行 _init_page_tiles 的最小 reader。 */
function makeInitReader({ motion = false, momentum = false, flipping = false, cacheReady = true } = {}) {
  const stats = { instances: 0, canvases: 0, bytes: 0, rebuilds: 0 };
  const TileRenderer = makeTileRendererClass(stats);
  const r = {
    stats,
    page_manager: { pages_list: [] },
    _cache_ready: cacheReady,
    _diag_verbose: false,
    dr_scale: 1,
    active_page_index: 0,
    batch_draw: null,
    _pages_with_tiles: new Set(),
    _dr_annotation_pending: new Set(),
    _init_batch_draw() {},
    _get_page_aspect: (pd) => pd.aspect_ratio || 0.70710678,
    _get_page_base_width: () => 800,
    _update_overlay_size() {},
    _dr_renders_paused: () => motion,
    _dr_momentum_active: momentum,
    _dr_flip_anim_timer: flipping ? 1 : null,
    _dr_diag() {},
  };
  attachReal(r, { TileRenderer });
  return r;
}

/** 可执行 _on_page_visible 的最小 reader。 */
function makeVisibleReader({ motion = false } = {}) {
  const calls = [];
  const queue = new Set();
  const r = {
    calls,
    queue,
    page_manager: { pages_list: [] },
    active_page_index: 0,
    _page_bitmap_cache: new Map(),
    _page_bitmap_l2: new Map(),
    _idle_canvas_swaps: new Set(),
    _dom_virtualize: () => false,
    _ensure_page_element: (i) => calls.push(['ensure-el', i]),
    _pdf_desired_render_params: () => ({ css_w: 800, target_dpr: 1 }),
    _page_vis_key: () => 'k',
    _dr_has_pending_commit: () => false,
    // 早退判据与补扫同源（画布尺寸/位图层有效性），mock 按“无成图”处理
    _dr_page_has_display_content: () => false,
    _ensure_page_runtime_dom: (i) => calls.push(['runtime', i]),
    _open_prerender_locked: false,
    _dr_renders_paused: () => motion,
    _dr_flipping_rapidly: () => false,
    _dr_tile_init_draining: false,
    _dr_momentum_active: false,
    _dr_flip_anim_timer: null,
    _pending_first_render: false,
    _dr_defer_tile_init: (i) => { queue.add(i); calls.push(['defer', i]); },
    _resize_page_layout: (i) => calls.push(['resize', i]),
    _init_page_tiles: (i) => calls.push(['init', i]),
    _update_overlay_size: () => {},
    _render_pdf_page_direct: (i) => calls.push(['render-pdf', i]),
    _get_page_base_width: () => 800,
    _get_page_aspect: () => 0.70710678,
    _refresh_page_aspect() {},
    _load_pdf_page() {},
    _dr_diag() {},
    _pages_with_tiles: new Set(),
    _cache_ready: true,
    _diag_verbose: false,
    batch_draw: null,
    _init_batch_draw() {},
    dr_scale: 1,
    _dr_annotation_pending: new Set(),
  };
  attachReal(r);
  return r;
}

// ══════════ 1. 运动期空笔迹页：零画布、零 backing store、不落标记 ══════════
console.log('=== 1. 运动期空笔迹页 ===');
{
  const r = makeInitReader({ motion: true });
  const p = makePage(0);
  r.page_manager.pages_list = [p];
  r._init_page_tiles(0);

  eq('运动期空页：零 TileRenderer', r.stats.instances, 0);
  eq('运动期空页：零画布', r.stats.canvases, 0);
  eq('运动期空页：零 backing store 字节', r.stats.bytes, 0);
  eq('运动期空页：容器里没有任何 canvas', p._tiles_container.children.length, 0);
  ok('运动期空页：不落 deferred 标记（收尾扫描必须还能进来）',
    p.is_tiles_initialized === false && p._tiles_deferred === false);
}

// ══════════ 1b. 运动判据三来源：拖拽/滚动、惯性、翻页动画 ══════════
console.log('\n=== 1b. 运动判据三来源 ===');
{
  const pred = (r) => motionActive.call(r);
  ok('运动判据：静止为假', pred(makeInitReader({})) === false);
  ok('运动判据：拖拽/滚动（渲染暂停窗口）为真', pred(makeInitReader({ motion: true })) === true);
  ok('运动判据：惯性为真', pred(makeInitReader({ momentum: true })) === true);
  ok('运动判据：翻页动画为真', pred(makeInitReader({ flipping: true })) === true);

  for (const [label, opts] of [
    ['惯性期', { momentum: true }],
    ['翻页动画期', { flipping: true }],
  ]) {
    const r = makeInitReader(opts);
    const p = makePage(0);
    r.page_manager.pages_list = [p];
    r._init_page_tiles(0);
    ok(label + '空页：不落 deferred 标记',
      p.is_tiles_initialized === false && p._tiles_deferred === false && r.stats.bytes === 0);
  }
}

// ══════════ 2. 静止期空笔迹页：既有 deferred 策略不变 ══════════console.log('\n=== 2. 静止期空笔迹页 ===');
{
  const r = makeInitReader({ motion: false });
  const p = makePage(0);
  r.page_manager.pages_list = [p];
  r._init_page_tiles(0);

  eq('静止期空页：不建 TileRenderer（既有策略）', r.stats.instances, 0);
  eq('静止期空页：零 backing store', r.stats.bytes, 0);
  ok('静止期空页：标记为 deferred（图层已解析，首笔时初始化）',
    p.is_tiles_initialized === true && p._tiles_deferred === true);
}

// ══════════ 3. 有笔迹页：行为与现在完全一致 ══════════
console.log('\n=== 3. 有笔迹页 ===');
{
  const r = makeInitReader({ motion: true });
  const strokes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const p = makePage(0, { strokes });
  r.page_manager.pages_list = [p];
  r._init_page_tiles(0);

  eq('运动期有笔迹页：照常创建 TileRenderer', r.stats.instances, 1);
  ok('运动期有笔迹页：笔迹引用就是页历史本身（不复制、不丢）',
    p.tile_renderer._strokeHistoryRef === p.stroke_history);
  eq('运动期有笔迹页：全部笔迹按原顺序绘制',
    p.tile_renderer.rebuiltStrokes.map((s) => s.id).join(','), 'a,b,c');
  ok('运动期有笔迹页：真正进了 _pages_with_tiles', r._pages_with_tiles.has(0));
}

// ══════════ 4. 落笔（force）不受懒加载门控 ══════════
console.log('\n=== 4. 落笔 force 豁免 ===');
{
  const r = makeInitReader({ motion: true });
  const p = makePage(0);
  p._tiles_force = true;
  r.page_manager.pages_list = [p];
  r._init_page_tiles(0);
  eq('运动期落笔（force）：必须立刻建画布', r.stats.instances, 1);
  ok('运动期落笔（force）：确实初始化', p.is_tiles_initialized === true);
}

// ══════════ 5. 收尾扫描：立即解析挂起页、跳过有笔迹页与不可见页 ══════════
console.log('\n=== 5. 运动结束的收尾解析 ===');
{
  const r = makeInitReader({ motion: false });
  const pages = [
    makePage(0),                                  // 可见空页
    makePage(1, { strokes: [{ id: 'x' }] }),       // 可见有笔迹页（队列负责）
    makePage(2),                                  // 可见空页
    makePage(3),                                  // 残留登记但已不可见
  ];
  for (let i = 0; i < 3; i++) pages[i].is_visible = true;
  r.page_manager.pages_list = pages;
  r._dr_annotation_pending = new Set([0, 1, 2, 3]);

  r._dr_settle_annotation_layers();

  ok('收尾：可见空页 0 已解析（deferred）', pages[0].is_tiles_initialized === true && pages[0]._tiles_deferred === true);
  ok('收尾：可见空页 2 已解析（deferred）', pages[2].is_tiles_initialized === true && pages[2]._tiles_deferred === true);
  ok('收尾：有笔迹页 1 不在这里同步建（错峰队列负责）',
    pages[1].is_tiles_initialized === false && pages[1].tile_renderer === null);
  ok('收尾：不可见页 3 完全没被碰',
    pages[3].is_tiles_initialized === false && pages[3]._tiles_deferred === false && pages[3].tile_renderer === null);
  eq('收尾后挂起集合已清空（含不可见页的残留登记）', r._dr_annotation_pending.size, 0);

  // 错峰队列随后补建有笔迹页：笔迹完整
  r._init_page_tiles(1);
  eq('队列补建后有笔迹页渲染出全部笔迹', pages[1].tile_renderer.rebuiltStrokes.map((s) => s.id).join(','), 'x');
}

// ══════════ 6. 收尾解析的边界：运动中 / 打开锁 / 幂等 ══════════
console.log('\n=== 6. 收尾解析边界 ===');
{
  // 运动中：不解析（一次最终态解析都不做）
  const r = makeInitReader({ motion: true });
  const p = makePage(0);
  p.is_visible = true;
  r.page_manager.pages_list = [p];
  r._dr_annotation_pending = new Set([0]);
  let resolves = 0;
  r._dr_resolve_empty_annotation = () => { resolves++; };
  r._dr_settle_annotation_layers();
  ok('运动中收尾解析是 no-op', p.is_tiles_initialized === false && resolves === 0);

  // 打开期预渲染锁：不解析（几何为 0，建瓦片只会得到错位内容）
  const r2 = makeInitReader({ motion: false });
  r2._open_prerender_locked = true;
  const p2 = makePage(0);
  p2.is_visible = true;
  r2.page_manager.pages_list = [p2];
  r2._dr_annotation_pending = new Set([0]);
  r2._dr_settle_annotation_layers();
  ok('打开期锁定：收尾解析是 no-op', p2.is_tiles_initialized === false);

  // 幂等：已解析页即使被重新登记，也只清登记不重做
  const r3 = makeInitReader({ motion: false });
  const p3 = makePage(0);
  p3.is_visible = true;
  r3.page_manager.pages_list = [p3];
  r3._dr_annotation_pending = new Set();
  let resolves3 = 0;
  const realResolve3 = r3._dr_resolve_empty_annotation;
  r3._dr_resolve_empty_annotation = function (pd) { resolves3++; return realResolve3.call(this, pd); };
  r3._dr_annotation_pending.add(0);
  r3._dr_settle_annotation_layers();
  const afterFirst = resolves3;
  r3._dr_annotation_pending.add(0);   // 重新登记（例如回视时再次挂起）
  r3._dr_settle_annotation_layers();
  eq('收尾解析幂等：已解析页不再重做', resolves3, afterFirst);
  eq('  且重新登记会被清掉', r3._dr_annotation_pending.size, 0);
}

// ══════════ 7. 可见性扫描的接线：运动期空页不落标记、有笔迹页入队 ══════════
console.log('\n=== 7. _on_page_visible 接线 ===');
{
  const r = makeVisibleReader({ motion: true });
  const p = makePage(0);
  r.page_manager.pages_list = [p];
  r._on_page_visible(0);
  ok('运动期空页可见：不调 _dr_defer_tile_init（不落标记）',
    !r.calls.some((c) => c[0] === 'defer'));
  ok('运动期空页可见：登记进挂起集合（收尾扫描的输入）',
    r._dr_annotation_pending.has(0));
  ok('运动期空页可见：不同步建画布',
    !r.calls.some((c) => c[0] === 'init'));
  ok('运动期空页可见：页被标记可见（PDF 内容路径照常）', p.is_visible === true);
}
{
  const r = makeVisibleReader({ motion: true });
  const p = makePage(0, { strokes: [{ id: 's' }] });
  r.page_manager.pages_list = [p];
  r._on_page_visible(0);
  ok('运动期有笔迹页可见：进入错峰队列', r.queue.has(0));
  ok('运动期有笔迹页可见：不同步建画布（错峰）',
    !r.calls.some((c) => c[0] === 'init'));
}
{
  const r = makeVisibleReader({ motion: false });
  const p = makePage(0);
  r.page_manager.pages_list = [p];
  r._on_page_visible(0);
  ok('静止期空页可见：走布局对齐并初始化',
    r.calls.some((c) => c[0] === 'resize') && r.calls.some((c) => c[0] === 'init'));
}
{
  // 缓存恢复后的自愈：deferred + 有笔迹 → 清标记并重新初始化
  const r = makeVisibleReader({ motion: false });
  const p = makePage(0, { strokes: [{ id: 'late' }] });
  p.is_tiles_initialized = true;
  p._tiles_deferred = true;
  r.page_manager.pages_list = [p];
  r._on_page_visible(0);
  ok('自愈：deferred 页恢复出笔迹后清标记并重建',
    p._tiles_deferred === false && r.calls.some((c) => c[0] === 'init'));
}

// ══════════ 8. 有笔迹页滚动后笔迹仍在 ══════════
console.log('\n=== 8. 滚动不丢笔迹 ===');
{
  const r = makeInitReader({ motion: true });
  const strokes = [{ id: 'p1' }, { id: 'p2' }, { id: 'p3' }];
  const p = makePage(0, { strokes });
  r.page_manager.pages_list = [p];
  const historyRef = p.stroke_history;

  r._init_page_tiles(0);                       // 运动期照常加载
  const first = p.tile_renderer.rebuiltStrokes.map((s) => s.id).join(',');
  // 模拟离场回收（_destroy_page_tiles 的效果）后再次可见
  p.tile_renderer.destroy();
  p.tile_renderer = null;
  p.is_tiles_initialized = false;
  r._init_page_tiles(0);                       // 回视重载
  const second = p.tile_renderer.rebuiltStrokes.map((s) => s.id).join(',');

  ok('笔迹历史数组身份不变（懒加载没有替换/清空它）', p.stroke_history === historyRef);
  eq('第一次加载的笔迹', first, 'p1,p2,p3');
  eq('滚动回视后笔迹仍在', second, 'p1,p2,p3');
  eq('历史内容逐项不变', p.stroke_history.map((s) => s.id).join(','), 'p1,p2,p3');
}

// ══════════ 9. 等价性：最终可见输出与不启用懒加载逐项相等 ══════════
console.log('\n=== 9. 等价性守卫 ===');
{
  const runScenario = (lazyEnabled) => {
    const r = makeVisibleReader({ motion: true });
    if (!lazyEnabled) {
      // 「不启用懒加载」= 运动判据恒假（eager：运动期也照常初始化）
      r._dr_annotation_motion_active = () => false;
    }
    // 等价性要比较真实渲染指令：这里接上会真的记录笔画的瓦片替身
    const stats = { instances: 0, canvases: 0, bytes: 0, rebuilds: 0 };
    const TR = makeTileRendererClass(stats);
    r._init_page_tiles = function (i) { return initPageTiles.call(this, i, TR, localStorageStub); };
    r._render_page_strokes = function (i) { return renderPageStrokes.call(this, i); };
    const pages = [
      makePage(0),                                   // 空页
      makePage(1, { strokes: [{ id: 'a1' }, { id: 'a2' }] }),
      makePage(2),                                   // 空页
      makePage(3, { strokes: [{ id: 'b1' }] }),
    ];
    r.page_manager.pages_list = pages;
    const visible = new Set([0, 1, 2, 3]);

    // 运动中的可见性扫描
    for (const i of visible) r._on_page_visible(i);
    // 运动结束：收尾扫描 + 错峰队列排空
    r._dr_renders_paused = () => false;
    r._dr_settle_annotation_layers(visible);
    for (const i of r.queue) r._init_page_tiles(i);

    // 最终可见输出：每页的批注渲染指令序列
    return pages.map((p) => p.tile_renderer ? p.tile_renderer.rebuiltStrokes.map((s) => s.id) : []);
  };
  const lazy = runScenario(true);
  const eager = runScenario(false);
  eq('懒加载最终输出 == 不启用懒加载（逐页）', JSON.stringify(lazy), JSON.stringify(eager));
  eq('有内容的页确实产出了指令（等价性不是空断言）',
    JSON.stringify(lazy.filter((l) => l.length)), JSON.stringify([['a1', 'a2'], ['b1']]));
}

// ══════════ 10. 源码接线守卫（剥注释后匹配） ══════════
console.log('\n=== 10. 源码接线 ===');
{
  const src = stripComments(SRC);
  const initAt = src.indexOf('_init_page_tiles(page_index) {');
  ok('_init_page_tiles 可定位', initAt > 0);
  const initBody = src.slice(initAt, src.indexOf('_init_batch_draw() {', initAt));
  const gateAt = initBody.indexOf('_dr_annotation_canvas_allowed');
  const deferredAt = initBody.indexOf('_dr_resolve_empty_annotation');
  ok('_init_page_tiles 接懒加载闸门', gateAt >= 0);
  ok('闸门在空页解析之前（运动期不允许落标记）',
    gateAt >= 0 && deferredAt >= 0 && gateAt < deferredAt);

  const scanAt = src.indexOf('_check_page_visibility(options) {');
  ok('_check_page_visibility 可定位', scanAt > 0);
  const scanBody = src.slice(scanAt, src.indexOf('_dr_settle_annotation_layers() {', scanAt));
  const settleCallAt = scanBody.indexOf('this._dr_settle_annotation_layers(');
  const loopAt = scanBody.indexOf('for (let attempt = 0; attempt < 2; attempt++)');
  ok('扫描调用收尾解析', settleCallAt >= 0);
  ok('收尾解析在扫描循环之前（先解析挂起页，扫描就不会把空页拖进完整瓦片路径）',
    settleCallAt >= 0 && loopAt >= 0 && settleCallAt < loopAt);
  ok('收尾解析只在全量扫描里调用（visible_only 是运动补扫）',
    /if \(!this\._dr_scan_visible_only\) this\._dr_settle_annotation_layers\(/.test(scanBody));

  const visAt = src.indexOf('_on_page_visible(page_index) {');
  const visBody = src.slice(visAt, src.indexOf('_on_page_hidden(page_index) {', visAt));
  const lazyAt = visBody.indexOf('_dr_annotation_canvas_allowed');
  const deferAt = visBody.indexOf('_dr_defer_tile_init(page_index)');
  ok('_on_page_visible 接懒加载闸门', lazyAt >= 0);
  ok('闸门在 _dr_defer_tile_init 之前（运动期不落标记）',
    lazyAt >= 0 && deferAt >= 0 && lazyAt < deferAt);

  // 跨页瓦片预算：单页上限 + 总预算两道闸都必须在真实调用路径上。
  const renderAt = src.indexOf('_render_page_strokes(page_index) {');
  ok('_render_page_strokes 可定位', renderAt > 0);
  const renderBody = src.slice(renderAt, src.indexOf('_render_all_strokes(bounds)', renderAt));
  eq('_render_page_strokes 两条出口都执行跨页预算',
    (renderBody.match(/this\._enforce_annotation_canvas_budget\?\.\(/g) || []).length, 2);
  ok('批注瓦片按档位预算设单页硬上限', /maxBytes:\s*this\._canvas_budget_bytes/.test(src));
}

// ══════════ 11. 真实 TileRenderer：懒分配的 DPR 意图与空块回收 ══════════
// 空块没有画布，DPR 只是「下次分配时的意图」：
//  - 不为意图同步读布局（resize_grid 懒分配分支不得调 get_visible_keys）；
//  - 不让空块把 _schedule_dpr_update 的 needChange 永远顶成 true（每帧空转）；
//  - 首次分配直接按目标 DPR，不要 1x 建完立刻重分配重画；
//  - idle 回收对空块只改字段，不触发 rebuild；空块标脏不排 idle 分片。
console.log('\n=== 11. 真实 TileRenderer 懒分配 ===');
{
  const APP = process.env.VP_APP_SRC || 'src';
  const TILE_SRC = fs.readFileSync(path.join(APP, 'modules/canvas/tile-renderer.js'), 'utf8');
  const RC_SRC = fs.readFileSync(path.join(APP, 'modules/canvas/resolution-controller.js'), 'utf8');

  const stats = { visibleRectReads: 0, rafs: 0, idleCallbacks: 0 };
  const timers = [];
  const ctxStub = {
    imageSmoothingEnabled: false, lineCap: 'butt', lineJoin: 'miter',
    save() {}, restore() {}, setTransform() {}, clearRect() {}, drawImage() {},
    beginPath() {}, rect() {}, clip() {},
  };
  const makeCanvas = () => {
    let w = 0, h = 0;
    return {
      className: '', style: {}, parentNode: null,
      getContext: () => ctxStub,
      get width() { return w; }, set width(v) { w = v | 0; },
      get height() { return h; }, set height(v) { h = v | 0; },
    };
  };
  const vr = { x: 0, y: 0, width: 1024, height: 1024 };
  const win = {
    DRAW_CONFIG: { baseDpr: 1, dprMin: 1, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true, canvasW: 1024, canvasH: 1024 },
    devicePixelRatio: 1,
    state: { strokeHistory: [], scale: 1, baseImageObj: null, baseImageLoadId: 0 },
    main_render_strokes_to_context() {},
    main_reset_context_state() {},
    StrokeQuadTree: class {
      constructor(b) { this.boundary = b; this.items = []; }
      build(items) { this.items = [...(items || [])]; }
      insert(s) { this.items.push(s); }
      query(rect) {
        return new Set(this.items.filter((s) => s.bounds.minX <= rect.x + rect.width && s.bounds.maxX >= rect.x &&
          s.bounds.minY <= rect.y + rect.height && s.bounds.maxY >= rect.y));
      }
      clear() { this.items = []; }
    },
    requestIdleCallback: () => { stats.idleCallbacks++; return 1; },
    cancelIdleCallback() {},
  };
  new Function('window', RC_SRC)(win);
  const TileRenderer = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'setTimeout', 'clearTimeout',
    TILE_SRC + '\nreturn TileRenderer;')(
    win, { createElement: () => makeCanvas() }, { now: () => 0 },
    () => { stats.rafs++; return 1; }, () => {},
    (fn) => { stats.idleCallbacks++; return 1; },
    (fn) => { timers.push(fn); return timers.length; }, () => {});

  const wrapper = {
    children: [],
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; },
    querySelectorAll() { return []; },
  };
  const tr = new TileRenderer({
    canvasW: 1024, canvasH: 1024, strokeHistoryRef: [],
    getVisibleRect: () => { stats.visibleRectReads++; return vr; },
    skipBaseCache: true,
    lazyCanvasAlloc: true,
  });
  tr.init_tiles(wrapper, 2);
  eq('懒分配：目标 DPR = 2（scale 2 × 显示 1）', tr._calc_target_dpr(2), 2);
  eq('懒分配：init 不读页面布局（get_visible_keys 零调用）', stats.visibleRectReads, 0);
  eq('懒分配：整网格零画布', tr.tileInfos.filter((i) => i.canvas).length, 0);
  ok('懒分配：每块都记了目标 DPR 意图', tr.tileInfos.every((i) => i.dpr === 2));

  // 空块 dpr 与目标不符时不得排 rAF（排了也是一轮空转）
  tr.tileInfos[0].dpr = 1;
  tr._schedule_dpr_update(2, true);
  eq('空块不触发 DPR 重建 rAF', stats.rafs, 0);

  // 首次分配按目标 DPR（不是 info.dpr 的旧意图，更不是 1x）
  const first = tr.tileInfos[0];
  first.dpr = 1;
  tr._ensure_tile_canvas(first);
  eq('首次分配按目标 DPR（2x）', first.dpr, 2);
  eq('首次分配画布像素宽 = 瓦片宽 × 2', first.canvas.width, Math.ceil(first.rect.width * 2));

  // 落笔到空白块：单块路径同样按目标 DPR 建，且只建一次
  const stroke = {
    type: 'draw', lineWidth: 2, storedWidths: [2],
    bounds: { minX: 600, minY: 10, maxX: 640, maxY: 50 },
    points: [{ fromX: 600, fromY: 10, toX: 640, toY: 50 }],
  };
  tr._get_stroke_history().push(stroke);
  tr.add_stroke(stroke);
  const hit = tr._tileMap.get('1_0');
  ok('落笔命中的空白块已补建画布', !!hit?.canvas);
  eq('落笔补建的画布就是目标 DPR', hit.dpr, 2);

  // idle 回收：空块只改意图，不触发 rebuild / idle 分片
  win.ResolutionController._lastInteractionAt = -1e9;
  vr.width = 1024; vr.height = 512;     // 0_0/1_0 可见，第二行不可见
  let rebuilds = 0;
  tr.rebuild_visible = () => { rebuilds++; };
  const spare = tr.tileInfos[2];
  spare.dpr = 4;
  tr._schedule_idle_shrink();
  timers.pop()();
  eq('空块回收只改意图（dpr → 1）', spare.dpr, 1);
  eq('空块回收不触发 rebuild', rebuilds, 0);

  // 空块标脏不得排 idle 分片
  const idleBefore = stats.idleCallbacks;
  tr.dirty.add(spare.key);
  tr._drain_dirty_tiles(new Set());
  eq('空块标脏不排 idle 分片', stats.idleCallbacks, idleBefore);
}

// ══════════ 12. 跨页瓦片预算：超限时回收最远的不可见页 ══════════
console.log('\n=== 12. 跨页批注瓦片预算 ===');
{
  const makeP = (i, bytes, visible = false) => ({
    index: i, is_visible: visible,
    tile_renderer: { estimate_bytes: () => bytes, id: 'tr' + i },
  });
  const run = ({ pages, budget, exclude = -1, active = 2 }) => {
    const destroyed = [];
    const r = {
      _canvas_budget_bytes: budget,
      active_page_index: active,
      page_manager: { pages_list: pages },
      _destroy_page_tiles(i) {
        destroyed.push(i);
        pages[i].tile_renderer = null;
      },
      _dr_diag() {},
    };
    const released = enforceAnnotationBudget.call(r, exclude);
    return { destroyed, released, pages };
  };

  {
    const pages = [makeP(0, 5), makeP(1, 5), makeP(2, 100, true), makeP(3, 1)];
    const { destroyed, released } = run({ pages, budget: 10 });
    eq('超预算：回收最远的不可见页，直到只剩可见页', destroyed.join(','), '0,1,3');
    eq('超预算：实际释放字节 = 被回收页之和', released, 11);
    ok('超预算：可见/活动页永不主动回收', pages[2].tile_renderer !== null);
  }
  {
    const pages = [makeP(0, 5), makeP(1, 5), makeP(2, 100, true), makeP(3, 1)];
    const { destroyed } = run({ pages, budget: 10, exclude: 0 });
    eq('排除当前渲染页：不回收它', destroyed.join(','), '1,3');
  }
  {
    const pages = [makeP(0, 5), makeP(1, 5)];
    const { destroyed, released } = run({ pages, budget: 100 });
    eq('未超预算：零回收', destroyed.length + released, 0);
  }
  {
    const pages = [makeP(0, 0), makeP(1, 5)];
    const { destroyed } = run({ pages, budget: 1, active: 5 });
    eq('零字节页不参与回收（懒分配空网格）', destroyed.join(','), '1');
  }
  {
    const pages = [makeP(0, 50, true), makeP(1, 50, true)];
    const { destroyed } = run({ pages, budget: 1, active: 0 });
    eq('只有可见页超预算：一个都不回收（宁可超也不白屏）', destroyed.length, 0);
  }
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
