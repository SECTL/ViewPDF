/**
 * annotation-canvas-preload.mjs —— 批注层临近预加载（执行型）
 *
 * 规则（用户原话）：「存在笔画的页面批注需要提前预加载，不要等滑动到了再加载，
 * 只加载临近几页」。
 *
 * 语义：
 *  - 只预加载**有笔迹**的页：空笔迹页即使临近也不建批注层（更不申请画布）；
 *  - 窗口：以视口中心页为圆心前后各 N 页（N = ANNOTATION_PRELOAD_SPAN），
 *    并发骨架数上限 K（ANNOTATION_PRELOAD_MAX）；
 *  - 方向优先：运动中只铺方向前方，方向反转时旧侧整体让路；
 *  - 开发者实验开关（window.__devAnnotationPreload）默认关；关闭时整段不工作，
 *    已建骨架全部收回、小池清空、签名复位；
 *  - 只在运动停稳后收敛窗口：运动期/visible_only 补扫跳过（建骨架会同步读布局）；
 *  - 页进入视口时复用骨架，最终批注渲染指令与不预加载逐项相等；
 *  - 关文档/切标签后预加载集合清空。
 *
 * 做法：从真实源码抠出方法体配 mock 执行（不是复刻品）。READER_SRC 可指向
 * 变异后的拼接源码，变异测试靠它证明每条守卫都能失败。
 */
import { read_reader_source_from_env } from './_reader-source.mjs';

// 被抠出的方法体里会读 window.__devAnnotationPreload（开发者实验开关）。
// 生产默认是 false，这里默认打开以便验证预加载本身；开关相关的断言会临时改它。
globalThis.window = { __devAnnotationPreload: true };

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
      if (depth === 0) return SRC.slice(start + 1, i);
    }
  }
  throw new Error(`methodBody: ${name} 大括号未配平`);
}

/** 编译方法体：形参必须显式列出（方法自己的参数与引用的模块常量都是自由变量）。 */
function compile(name, params = []) {
  return new Function(...params, methodBody(name));
}

// 常量从源码解析，不在探针里另写一份：否则「把 N 改成 99」这个变异一行都不会红。
const readConst = (name) => {
  const m = new RegExp('const ' + name + ' = (\\d+);').exec(SRC);
  return m ? Number(m[1]) : null;
};
const SPAN = readConst('ANNOTATION_PRELOAD_SPAN');
const MAX = readConst('ANNOTATION_PRELOAD_MAX');

const motionActive = compile('_dr_annotation_motion_active');
const canvasAllowed = compile('_dr_annotation_canvas_allowed', ['page_data']);
const preloadNear = compile('_dr_preload_near_annotation_layers', [
  'center', 'dir', 'ANNOTATION_PRELOAD_SPAN', 'ANNOTATION_PRELOAD_MAX']);
const preloadLayer = compile('_dr_preload_annotation_layer', ['page_index']);
const releaseLayer = compile('_dr_release_preloaded_annotation', ['page_index']);
const initPageTiles = compile('_init_page_tiles', ['page_index', 'TileRenderer', 'localStorage']);
const renderPageStrokes = compile('_render_page_strokes', ['page_index']);
const destroyPageTiles = compile('_destroy_page_tiles', ['page_index']);
const destroyAllTiles = compile('_destroy_all_tiles');
const poolTake = compile('_dr_preload_pool_take', ['page_index', 'page_data']);
const poolPut = compile('_dr_preload_pool_put', ['page_index', 'page_data', 'ANNOTATION_PRELOAD_MAX']);
const poolClear = compile('_dr_preload_pool_clear');
const preloadShutdown = compile('_dr_preload_shutdown');

for (const [name, fn] of [
  ['_dr_annotation_motion_active', motionActive],
  ['_dr_annotation_canvas_allowed', canvasAllowed],
  ['_dr_preload_near_annotation_layers', preloadNear],
  ['_dr_preload_annotation_layer', preloadLayer],
  ['_dr_release_preloaded_annotation', releaseLayer],
  ['_init_page_tiles', initPageTiles],
  ['_render_page_strokes', renderPageStrokes],
  ['_destroy_page_tiles', destroyPageTiles],
  ['_destroy_all_tiles', destroyAllTiles],
  ['_dr_preload_shutdown', preloadShutdown],
]) {
  eq('抠出 ' + name + '（是函数）', typeof fn, 'function');
}
eq('从源码解析到 ANNOTATION_PRELOAD_SPAN', typeof SPAN, 'number');
eq('从源码解析到 ANNOTATION_PRELOAD_MAX', typeof MAX, 'number');
{
  const functionsOk = [
    motionActive, canvasAllowed, preloadNear, preloadLayer, releaseLayer,
    initPageTiles, renderPageStrokes, destroyPageTiles, destroyAllTiles, preloadShutdown,
  ].every((fn) => typeof fn === 'function');
  if (!functionsOk || typeof SPAN !== 'number' || typeof MAX !== 'number') {
    console.log('\n抠方法/常量失败，后续断言全部失去意义');
    process.exit(1);
  }
}
ok('窗口 N 是小常数（1..3）', SPAN >= 1 && SPAN <= 3, 'N=' + SPAN);
ok('上限 K 有界且不小于单侧窗口（K ≤ 2N，N ≤ K）', MAX >= SPAN && MAX <= 2 * SPAN,
  'N=' + SPAN + ' K=' + MAX);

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
    _dr_annotation_preloaded: false,
    _dr_preload_grid_w: 0,
    _dr_preload_grid_h: 0,
    page_element: { style: { width: '800px', height: '1132px' }, clientWidth: 800, clientHeight: 1132 },
    _tiles_container: { __w: 800, __h: 1132, style: {}, innerHTML: '' },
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
 * 瓦片渲染器的执行替身：init_tiles 真的按页尺寸建网格信息（懒分配：canvas 全为
 * null，零 backing store）；rebuild_all 真的读 _strokeHistoryRef 记录「本页渲染
 * 指令序列」。这样「只建骨架 / 零画布 / 输出等价 / 不重复栅格化」都可观测。
 */
function makeTileRendererClass(stats) {
  return class FakeTileRenderer {
    constructor(options) {
      this.options = options;
      this._strokeHistoryRef = options.strokeHistoryRef || null;
      this._canvasW = options.canvasW;
      this._canvasH = options.canvasH;
      this.tileInfos = [];
      this.rebuiltStrokes = null;
      this.rebuildCount = 0;
      this.destroyed = false;
      stats.instances++;
    }
    init_tiles(wrapper, scale) {
      this._lastScale = scale;
      const W = wrapper.__w || this._canvasW || 800;
      const H = wrapper.__h || this._canvasH || 1132;
      const cols = Math.max(1, Math.ceil(W / 512));
      const rows = Math.max(1, Math.ceil(H / 512));
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          // 懒分配：只记网格信息，不建画布、不申请 backing store
          this.tileInfos.push({ key: c + '_' + r, canvas: null, ctx: null, dpr: 1 });
        }
      }
    }
    mark_strokes_changed() {}
    mark_all() {}
    rebuild_all() {
      this.rebuildCount++;
      stats.rebuilds++;
      this.rebuiltStrokes = (this._strokeHistoryRef || []).slice();
    }
    diag_content_ratio() { return {}; }
    destroy() {
      this.destroyed = true;
      this.tileInfos = [];
    }
  };
}

/**
 * 可执行的最小 reader：把真实方法挂上去（this 语义与真实类一致），
 * 只 mock 外部依赖（DOM、渲染、诊断）。
 */
function makeReader(pages, { motion = false, cacheReady = true } = {}) {
  const stats = { instances: 0, rebuilds: 0 };
  const TileRenderer = makeTileRendererClass(stats);
  const resolves = [];
  const pdfRenders = [];
  const r = {
    stats,
    resolves,
    pdfRenders,
    page_manager: { pages_list: pages },
    _cache_ready: cacheReady,
    _open_prerender_locked: false,
    _dr_annotation_preload_set: new Set(),
    _dr_preload_pool: new Map(),
    _dr_preload_epoch: 0,
    _dr_preload_targets: [],
    _dr_preload_scratch: [],
    _dr_preload_cursor: 0,
    _dr_preload_sig: null,
    _dr_preload_sig_epoch: -1,
    _dr_annotation_pending: new Set(),
    _pages_with_tiles: new Set(),
    _dr_preloading_annotation: false,
    _diag_verbose: false,
    dr_scale: 1,
    active_page_index: 0,
    batch_draw: null,
    _dr_renders_paused: () => motion,
    _dr_momentum_active: false,
    _dr_flip_anim_timer: null,
    _get_page_base_width: () => 800,
    _get_page_aspect: (pd) => pd.aspect_ratio || 0.70710678,
    _get_page_visible_rect: () => ({ x: 0, y: 0, width: 800, height: 1132 }),
    _dr_diag() {},
    _update_overlay_size() {},
    _init_batch_draw() {},
    _render_pdf_page_direct: (i) => pdfRenders.push(i),
  };
  r._dr_annotation_motion_active = function () { return motionActive.call(this); };
  r._dr_annotation_canvas_allowed = function (pd) { return canvasAllowed.call(this, pd); };
  r._dr_preload_near_annotation_layers = function (center, dir) {
    return preloadNear.call(this, center, dir, SPAN, MAX);
  };
  r._dr_preload_annotation_layer = function (i) { return preloadLayer.call(this, i); };
  r._dr_release_preloaded_annotation = function (i) { return releaseLayer.call(this, i); };
  r._init_page_tiles = function (i) { return initPageTiles.call(this, i, TileRenderer, localStorageStub); };
  r._render_page_strokes = function (i) { return renderPageStrokes.call(this, i); };
  r._destroy_page_tiles = function (i) { return destroyPageTiles.call(this, i); };
  r._destroy_all_tiles = function () { return destroyAllTiles.call(this); };
  r._dr_preload_pool_take = function (i, pd) { return poolTake.call(this, i, pd); };
  r._dr_preload_pool_put = function (i, pd) { return poolPut.call(this, i, pd, MAX); };
  r._dr_preload_pool_clear = function () { return poolClear.call(this); };
  r._dr_preload_shutdown = function () { return preloadShutdown.call(this); };
  r._dr_resolve_empty_annotation = function (pd) {
    if (!pd || !Array.isArray(pd.stroke_history) || !this._cache_ready) return false;
    resolves.push(pd.index);
    pd.is_tiles_initialized = true;
    pd._tiles_deferred = true;
    return true;
  };
  return r;
}

const strokes = (p, n = 2) => Array.from({ length: n }, (_, k) => ({ id: `p${p}s${k}` }));
const ids = (arr) => (arr || []).map((s) => s.id).join(',');

// ══════════ 1. 有笔迹的临近页：进入视口前已建好批注层骨架 ══════════
console.log('=== 1. 临近有笔迹页提前建层 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(5, 1);   // 向下滑：方向前方

  ok('临近页 6 已有批注层骨架', !!pages[6].tile_renderer);
  ok('临近页 7 已有批注层骨架', !!pages[7].tile_renderer);
  ok('骨架未标记已初始化（进入视口时才补内容）',
    pages[6].is_tiles_initialized === false && pages[7].is_tiles_initialized === false);
  ok('骨架不栅格化笔迹（没有重建指令）',
    pages[6].tile_renderer.rebuildCount === 0 && pages[7].tile_renderer.rebuildCount === 0);
  ok('骨架零 backing store（懒分配，所有块 canvas=null）',
    pages[6].tile_renderer.tileInfos.length > 0 &&
    pages[6].tile_renderer.tileInfos.every((t) => t.canvas === null));
  eq('预加载集合 = 前方两页', [...r._dr_annotation_preload_set].sort((a, b) => a - b).join(','), '6,7');
  eq('预加载不碰 PDF 内容层（零渲染派发）', r.pdfRenders.length, 0);
}

// ══════════ 2. 距离 > N：不初始化 ══════════
console.log('\n=== 2. 窗口外不加载 ===');
{
  const pages = Array.from({ length: 5 + SPAN + 4 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(5, 1);
  ok('第 N 页（7）在窗口内', !!pages[5 + SPAN].tile_renderer);
  ok('第 N+1 页（8）在窗口外：不建层',
    pages[5 + SPAN + 1].tile_renderer === null &&
    pages[5 + SPAN + 1]._dr_annotation_preloaded === false);
  ok('窗口外更远的页同样不建层', pages[pages.length - 1].tile_renderer === null);
  ok('中心页本身不是预加载目标（它可见时走正常路径）', pages[5].tile_renderer === null);
}

// ══════════ 3. 空笔迹页：即使临近也不初始化 ══════════
console.log('\n=== 3. 空笔迹页永不因预加载建层 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i));
  pages[6] = makePage(6);                       // 临近的空页
  pages[7] = makePage(7, { strokes: strokes(7) });
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(5, 1);

  ok('临近空页 6：没有 TileRenderer', pages[6].tile_renderer === null);
  ok('临近空页 6：不落 deferred 标记（预加载根本不进入初始化路径）',
    pages[6].is_tiles_initialized === false && pages[6]._tiles_deferred === false);
  eq('临近空页 6：不调用空页解析', r.resolves.includes(6), false);
  ok('同窗口的有笔迹页 7 正常预加载', !!pages[7].tile_renderer);
}

// ══════════ 4. 数量上限 K 与方向优先 ══════════
console.log('\n=== 4. 上限 K / 方向优先 ===');
{
  const pages = Array.from({ length: 20 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  // 静止（dir=0）：两侧交替，K 截断
  r._dr_preload_near_annotation_layers(10, 0);
  eq('静止窗口按 K 截断', r._dr_annotation_preload_set.size, MAX);
  ok('前 1 页在（方向优先的次序起点）', r._dr_annotation_preload_set.has(11));
  ok('前 2 页在', r._dr_annotation_preload_set.has(12));
  ok('后 2 页被 K 挤出', MAX < 2 * SPAN ? !r._dr_annotation_preload_set.has(8) : true);

  const r2 = makeReader(Array.from({ length: 20 }, (_, i) => makePage(i, { strokes: strokes(i) })));
  r2._dr_preload_near_annotation_layers(10, 1);
  ok('运动中只铺方向前方：后 1 页不在', !r2._dr_annotation_preload_set.has(9));
  ok('方向前方两页都在', r2._dr_annotation_preload_set.has(11) && r2._dr_annotation_preload_set.has(12));
  ok('预加载数量 ≤ K', r2._dr_annotation_preload_set.size <= MAX);
}

// ══════════ 5. 方向反转：旧侧让路，两侧不同时铺 ══════════
console.log('\n=== 5. 方向反转 ===');
{
  const pages = Array.from({ length: 20 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(10, 1);
  const forward = [...r._dr_annotation_preload_set];
  ok('正向预加载非空', forward.length > 0);
  ok('正向时反向页 9 不在', !r._dr_annotation_preload_set.has(9));

  r._dr_preload_near_annotation_layers(10, -1);
  const backward = [...r._dr_annotation_preload_set];
  ok('反转后旧侧（11/12）全部释放',
    forward.every((i) => !r._dr_annotation_preload_set.has(i)));
  ok('反转后旧侧骨架真的销毁',
    forward.every((i) => pages[i].tile_renderer === null && pages[i]._dr_annotation_preloaded === false));
  ok('反转后新侧（9）已预加载', backward.includes(9));
  ok('反转后集合全在反方向一侧（不两侧同时铺）',
    backward.every((i) => i < 10));
  ok('反转后数量仍 ≤ K', backward.length <= MAX);
}

// ══════════ 6. 运动期：不收敛窗口（建骨架会同步读布局） ══════════
console.log('\n=== 6. 运动中不收敛窗口 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages, { motion: true });
  ok('前提：运动判据为真', motionActive.call(r) === true);
  r._dr_preload_near_annotation_layers(5, 1);
  ok('运动中不建骨架（不等停稳就不该碰布局）',
    pages[6].tile_renderer === null && pages[7].tile_renderer === null);
  eq('运动中预加载集合为空', r._dr_annotation_preload_set.size, 0);
  eq('运动中签名作废（停稳后同一窗口必须重跑）', r._dr_preload_sig, null);

  // 停稳：同一窗口立刻补齐
  r._dr_renders_paused = () => false;
  r._dr_preload_near_annotation_layers(5, 1);
  ok('停稳后同一窗口补齐骨架', !!pages[6].tile_renderer && !!pages[7].tile_renderer);
  ok('停稳后骨架同样不栅格化',
    pages[6].tile_renderer.rebuildCount === 0 && pages[7].tile_renderer.rebuildCount === 0);
}

// ══════════ 6b. visible_only（运动中的补扫）不收敛窗口 ══════════
console.log('\n=== 6b. visible_only 补扫不收敛 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  r._dr_scan_visible_only = true;
  r._dr_preload_near_annotation_layers(5, 1);
  ok('visible_only 扫描不建骨架',
    pages[6].tile_renderer === null && pages[7].tile_renderer === null);
  r._dr_scan_visible_only = false;
  r._dr_preload_near_annotation_layers(5, 1);
  ok('恢复全量扫描后正常预加载', !!pages[6].tile_renderer);
}

// ══════════ 6c. 开发者实验开关关闭：全部收回 ══════════
console.log('\n=== 6c. 开发者开关关闭 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(5, 1);    // 预加载 6、7
  ok('前提：集合非空', r._dr_annotation_preload_set.size > 0);
  // 小池里塞一条空骨架：真实池由 _dr_preload_pool_put 填充，这里只验证收回语义。
  const pooledRenderer = { destroyed: false, destroy() { this.destroyed = true; } };
  r._dr_preload_pool.set(9, { renderer: pooledRenderer, w: 800, h: 1132 });

  window.__devAnnotationPreload = false;
  r._dr_preload_near_annotation_layers(5, -1);
  eq('开关关闭：预加载集合清空', r._dr_annotation_preload_set.size, 0);
  eq('开关关闭：骨架小池清空', r._dr_preload_pool.size, 0);
  eq('开关关闭：窗口签名复位', r._dr_preload_sig, null);
  ok('开关关闭：页上的骨架全部摘除',
    pages.every((p) => p.tile_renderer === null && p._dr_annotation_preloaded === false));
  ok('开关关闭：池里的骨架已销毁', pooledRenderer.destroyed === true);
  window.__devAnnotationPreload = true;
}

// ══════════ 7. 进入视口：复用骨架、只栅格化一次、输出等价 ══════════
console.log('\n=== 7. 复用与等价性 ===');
{
  const run = (withPreload) => {
    const pages = Array.from({ length: 6 }, (_, i) =>
      makePage(i, { strokes: i === 0 ? [] : strokes(i, i === 2 ? 2 : 3) }));
    const r = makeReader(pages);
    if (withPreload) {
      r._dr_preload_near_annotation_layers(1, 1);   // 预加载 2、3
      r._dr_preload_near_annotation_layers(2, 1);   // 窗口前移：3、4
    }
    // 页 2、3 进入视口（运动期）：真实 _init_page_tiles 走复用分支
    for (const i of [2, 3]) {
      pages[i].is_visible = true;
      r._init_page_tiles(i);
    }
    return pages.map((p) => ({
      cmd: p.tile_renderer ? ids(p.tile_renderer.rebuiltStrokes) : '',
      rebuilds: p.tile_renderer ? p.tile_renderer.rebuildCount : 0,
    }));
  };
  const plain = run(false);
  const pre = run(true);
  eq('最终批注渲染指令与不预加载逐页相等', JSON.stringify(pre.map((x) => x.cmd)),
    JSON.stringify(plain.map((x) => x.cmd)));
  eq('有内容的页确实产出了指令（等价性不是空断言）',
    JSON.stringify(pre.filter((x) => x.cmd).map((x) => x.cmd)), JSON.stringify(['p2s0,p2s1', 'p3s0,p3s1,p3s2']));
  eq('预加载页进入视口后只栅格化一次（复用骨架，不重建两遍）',
    JSON.stringify(pre.filter((x) => x.cmd).map((x) => x.rebuilds)), JSON.stringify([1, 1]));
  {
    const pages = Array.from({ length: 6 }, (_, i) => makePage(i, { strokes: strokes(i) }));
    const r = makeReader(pages);
    r._dr_preload_near_annotation_layers(1, 1);
    pages[2].is_visible = true;
    r._init_page_tiles(2);
    eq('预加载 + 进入视口总共只创建一个 TileRenderer', r.stats.instances,
      // 预加载窗口 2、3 各一个，页 2 复用；页 3 骨架仍在
      2);
    eq('骨架消费后移出预加载集合', r._dr_annotation_preload_set.has(2), false);
    ok('骨架消费后页真正初始化', pages[2].is_tiles_initialized === true);
  }
  {
    // 预加载后窗口 resize：网格尺寸不匹配 → 骨架作废、按新尺寸重建
    const pages = Array.from({ length: 6 }, (_, i) => makePage(i, { strokes: strokes(i) }));
    const r = makeReader(pages);
    r._dr_preload_near_annotation_layers(1, 1);
    const old = pages[2].tile_renderer;
    ok('前提：页 2 已有预加载骨架', !!old);
    pages[2].page_element.style.width = '1000px';
    pages[2].page_element.style.height = '1415px';
    pages[2].is_visible = true;
    r._init_page_tiles(2);
    eq('尺寸变化后按新宽度重建网格', pages[2].tile_renderer._canvasW, 1000);
    ok('旧骨架已销毁且被替换（同一页不并存两个渲染器）',
      old.destroyed === true && pages[2].tile_renderer !== old);
  }
}

// ══════════ 8. 可见页不走预加载（正常生命周期负责） ══════════
console.log('\n=== 8. 可见页排除 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  pages[6].is_visible = true;
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(5, 1);
  ok('可见页 6 不因预加载建骨架', pages[6].tile_renderer === null);
  ok('不可见页 7 正常预加载', !!pages[7].tile_renderer);
}

// ══════════ 9. 关文档/切标签：预加载集合清空 ══════════
console.log('\n=== 9. 回收 ===');
{
  const pages = Array.from({ length: 10 }, (_, i) => makePage(i, { strokes: strokes(i) }));
  const r = makeReader(pages);
  r._dr_preload_near_annotation_layers(5, 0);
  ok('前提：预加载集合非空', r._dr_annotation_preload_set.size > 0);
  r._destroy_all_tiles();
  eq('销毁全部瓦片后预加载集合清空', r._dr_annotation_preload_set.size, 0);
  ok('标志全部复位、渲染器全部释放',
    pages.every((p) => p._dr_annotation_preloaded === false && p.tile_renderer === null));
}

// ══════════ 10. 源码接线守卫（剥注释后匹配） ══════════
console.log('\n=== 10. 源码接线 ===');
{
  const src = stripComments(SRC);

  const scanAt = src.indexOf('_check_page_visibility(options) {');
  ok('_check_page_visibility 可定位', scanAt > 0);
  const scanBody = src.slice(scanAt, src.indexOf('_dr_settle_annotation_layers() {', scanAt));
  const preloadCall = 'this._dr_preload_near_annotation_layers(';
  ok('可见性扫描调用预加载', scanBody.includes(preloadCall));

  // 开关/运动闸门都在 _dr_preload_near_annotation_layers 内部（而不是调用点）：
  // 所有入口（扫描、测试、其它补扫）自动受同一判据约束。
  const nearAt = src.indexOf('_dr_preload_near_annotation_layers(center, dir) {');
  ok('_dr_preload_near_annotation_layers 可定位', nearAt > 0);
  const nearBody = src.slice(nearAt, src.indexOf('_dr_preload_pool_take(page_index, page_data) {', nearAt));
  const devGateAt = nearBody.indexOf('window.__devAnnotationPreload !== true');
  const spanAt = nearBody.indexOf('const span =');
  ok('预加载先检查开发者实验开关', devGateAt >= 0);
  ok('开关检查在任何窗口工作之前', devGateAt >= 0 && spanAt > devGateAt);
  ok('运动期/visible_only 补扫跳过窗口收敛',
    /if \(this\._dr_annotation_motion_active\(\) \|\| this\._dr_scan_visible_only\)/.test(nearBody));
  const motionGateAt = nearBody.indexOf('if (this._dr_annotation_motion_active() || this._dr_scan_visible_only) {');
  const motionBlock = motionGateAt >= 0
    ? nearBody.slice(motionGateAt, nearBody.indexOf('}', motionGateAt))
    : '';
  ok('跳过时作废签名（停稳后同一窗口重跑）', motionBlock.includes('_dr_preload_sig = null;'));

  const shutAt = src.indexOf('_dr_preload_shutdown() {');
  ok('_dr_preload_shutdown 可定位', shutAt > 0);
  const shutBody = src.slice(shutAt, src.indexOf('_preload_nearby_images(', shutAt));
  ok('开关关闭后骨架走销毁路径', shutBody.includes('_destroy_page_tiles(i)'));
  ok('开关关闭后小池清空', shutBody.includes('_dr_preload_pool_clear()'));
  ok('开关关闭后不把骨架放进小池', !shutBody.includes('_dr_preload_pool_put('));

  const preloadAt = src.indexOf('_dr_preload_annotation_layer(page_index) {');
  ok('_dr_preload_annotation_layer 可定位', preloadAt > 0);
  const preloadBody = src.slice(preloadAt, src.indexOf('_dr_release_preloaded_annotation(page_index) {', preloadAt));
  const strokeGuardAt = preloadBody.indexOf('stroke_history');
  const initCallAt = preloadBody.indexOf('this._init_page_tiles(page_index)');
  ok('有笔迹判据在初始化之前（空页提前拒绝）',
    strokeGuardAt >= 0 && initCallAt >= 0 && strokeGuardAt < initCallAt);
  ok('预加载不派发 PDF 内容渲染', !preloadBody.includes('_render_pdf_page_direct'));

  const initAt = src.indexOf('_init_page_tiles(page_index) {');
  const initBody = src.slice(initAt, src.indexOf('_init_batch_draw() {', initAt));
  const preloadMarkAt = initBody.indexOf('if (this._dr_preloading_annotation) {');
  ok('_init_page_tiles 有预加载骨架分支', preloadMarkAt > 0);
  const preloadBlock = initBody.slice(preloadMarkAt, initBody.indexOf('return;', preloadMarkAt));
  ok('骨架分支不标记已初始化', !preloadBlock.includes('is_tiles_initialized = true'));
  ok('骨架分支不栅格化笔迹', !preloadBlock.includes('_render_page_strokes'));
  ok('骨架分支不进入 _pages_with_tiles', !preloadBlock.includes('_pages_with_tiles.add'));
  const reuseAt = initBody.indexOf('if (page_data._dr_annotation_preloaded && page_data.tile_renderer) {');
  ok('_init_page_tiles 有骨架复用分支', reuseAt > 0);

  const destroyAt = src.indexOf('_destroy_page_tiles(page_index) {');
  const destroyBody = src.slice(destroyAt, src.indexOf('_destroy_all_tiles() {', destroyAt));
  ok('销毁路径清预加载标志', destroyBody.includes('_dr_annotation_preloaded = false'));
  ok('销毁路径摘除预加载集合', destroyBody.includes('_dr_annotation_preload_set?.delete(page_index)'));

  const severAt = src.indexOf('_sever_active_refs() {');
  const severBody = src.slice(severAt, src.indexOf('_restore_tab_view(', severAt));
  ok('切标签清理预加载集合', severBody.includes('_dr_annotation_preload_set.clear()'));

  const closeAt = src.indexOf('async close(force = false) {');
  const closeBody = src.slice(closeAt, src.indexOf('_get_active_folder() {', closeAt));
  ok('关文档清理预加载集合', closeBody.includes('_dr_annotation_preload_set.clear()'));
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
