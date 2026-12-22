/**
 * annotation-canvas-preload-perf.mjs —— 批注层临近预加载的性能探针（执行型）
 *
 * 固定场景（不随机器/文档变化，保证加权分可复现）：
 *  - 4K 页 3808×5632（TILE_SIZE 512 → 8×11 = 88 格），200 页文档，每页 3 笔；
 *  - 固定轨迹：60 帧滑动（每 4 帧中心前进 1 页）+ 10 次方向反转 + 2 次窗口
 *    resize（3808 ↔ 3000，期间各推进 1 页进入视口）。
 *
 * 加权分只统计「预加载层与骨架生命周期」的工作量，权重表见 WEIGHTS。
 * 探针执行真实源码抠出的方法（不是复刻品），计数来自：
 *  - 计数 Set（has/add/delete/迭代元素）；
 *  - pages_list 的 Proxy（页索引读取）；
 *  - TileRenderer 替身（实例创建/销毁、网格 info 创建/释放、换页命中）；
 *  - Array.prototype.includes 的临时包装（差集比较次数与元素数）。
 *
 * 失败断言以 G<n> 开头，变异测试按标签匹配。
 * READER_SRC 可指向变异后的拼接源码。
 */
import { read_reader_source_from_env } from './_reader-source.mjs';
import fs from 'node:fs';
import vm from 'node:vm';

// 被抠出的方法体里会读 window.__devAnnotationPreload（开发者实验开关），
// 探针默认打开它以便测量预加载本身。
globalThis.window = { __devAnnotationPreload: true };

const SRC = read_reader_source_from_env();

// 源码断言前剥注释：本仓库的注释会点名被断言的标识符。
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

/** 可选方法：基线源码里可能还没有（性能探针在优化前后都能跑）。 */
function methodBodyMaybe(name) {
  try { return methodBody(name); } catch (_) { return null; }
}

function compile(name, params = []) {
  return new Function(...params, methodBody(name));
}

const readConst = (name) => {
  const m = new RegExp('const ' + name + ' = (\\d+);').exec(SRC);
  return m ? Number(m[1]) : null;
};
const SPAN = readConst('ANNOTATION_PRELOAD_SPAN');
const MAX = readConst('ANNOTATION_PRELOAD_MAX');
if (typeof SPAN !== 'number' || typeof MAX !== 'number') {
  console.log('FAIL  源码解析 ANNOTATION_PRELOAD_SPAN / _MAX 失败，后续断言全部失去意义');
  process.exit(1);
}

// ===== 权重表 =====
// 单位：一次「常数级操作」= 1。依据是 4K 单页 88 格场景下各类操作的真实开销量级，
// 只求比例可辩护、可复现，不求绝对毫秒。
const WEIGHTS = {
  call: 1,          // 每帧一次的调度入口（参数检查 + 签名比较）
  windowSlot: 1,    // 每个 d 一次边界判断与索引运算（窗口遍历）
  setOp: 1,         // has/add/delete：一次哈希查找或写入
  setIter: 1,       // 迭代出一个元素：一次读写（展开时还要一个 8B 数组槽）
  pageRead: 1,      // pages[i]：一次数组访问 + 后续属性检查
  arraySlot: 1,     // 每 8B 数组元素槽的分配（见 arrayBytes）
  trCreate: 20,     // TileRenderer 构造：~20 字段 + options + 两个闭包 + init 派发
  trDestroy: 10,    // 销毁：遍历 88 info、清 map、复位字段
  gridInfo: 3,      // 一块网格 info：对象 + rect 对象 + Map/Set 各一条 + 数组槽
  gridDrop: 1,      // 释放一块网格 info 的引用
  reuseHit: 5,      // 进入视口时复用骨架：只重绑引用（栅格化另计）
  rebase: 5,        // 池内换页命中：重绑 4 个引用，零网格重建
  rebuild: 10,      // 一次真实的笔迹全量重建（rebuild_all）
};

const S = () => ({
  calls: 0, windowSlots: 0,
  setHas: 0, setAdd: 0, setDel: 0, setIter: 0,
  pageReads: 0, arrayBytes: 0, includesCalls: 0, includesElements: 0,
  trCreated: 0, trDestroyed: 0, gridInfos: 0, gridDropped: 0,
  rebases: 0, rebaseFailures: 0, rebuilds: 0,
  reuseHits: 0, freshInits: 0, staleRebuilds: 0,
  repeatFrames: 0, repeatWork: 0,
  maxPoolSize: 0,
});

// ===== 动态依赖替身 =====
const localStorageStub = { getItem: () => null };

class CountingSet extends Set {
  constructor(stats) { super(); this._stats = stats; }
  has(v) { this._stats.setHas++; return super.has(v); }
  add(v) { this._stats.setAdd++; return super.add(v); }
  delete(v) { this._stats.setDel++; return super.delete(v); }
  *[Symbol.iterator]() {
    for (const v of super[Symbol.iterator]()) { this._stats.setIter++; yield v; }
  }
}

function makePagesProxy(pages, stats) {
  return new Proxy(pages, {
    get(target, prop, recv) {
      if (typeof prop === 'string' && /^\d+$/.test(prop)) stats.pageReads++;
      return Reflect.get(target, prop, recv);
    },
  });
}

/**
 * 瓦片渲染器替身：init_tiles 真按页尺寸建 88 格网格信息（懒分配，零画布）；
 * rebase_preload 只在尺寸一致且骨架零内容时换页（与真实实现同语义）；
 * rebuild_all 真读 _strokeHistoryRef 记录渲染指令，供等价性比较。
 */
function makeTileRendererClass(stats) {
  return class FakeTileRenderer {
    constructor(options) {
      stats.trCreated++;
      this.options = options;
      this._strokeHistoryRef = options.strokeHistoryRef || null;
      this._getVisibleRectFn = options.getVisibleRect || null;
      this._canvasW = options.canvasW;
      this._canvasH = options.canvasH;
      this._wrapper = null;
      this.tileInfos = [];
      this.dirty = new Set();
      this._destroyed = false;
      this.rebuiltStrokes = null;
    }
    init_tiles(wrapper, scale) {
      this._wrapper = wrapper;
      this._lastScale = scale;
      const W = wrapper.__w || this._canvasW || 800;
      const H = wrapper.__h || this._canvasH || 1132;
      const cols = Math.max(1, Math.ceil(W / 512));
      const rows = Math.max(1, Math.ceil(H / 512));
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          stats.gridInfos++;
          this.tileInfos.push({
            key: c + '_' + r, col: c, row: r,
            rect: { x: c * 512, y: r * 512, width: 512, height: 512 },
            canvas: null, ctx: null, dpr: 1,
          });
        }
      }
    }
    rebase_preload(opts) {
      if (opts.canvasW !== this._canvasW || opts.canvasH !== this._canvasH) {
        stats.rebaseFailures++;
        return false;
      }
      if (this.tileInfos.some((t) => t.canvas)) { stats.rebaseFailures++; return false; }
      stats.rebases++;
      this._strokeHistoryRef = opts.strokeHistoryRef || null;
      this._getVisibleRectFn = opts.getVisibleRect || null;
      this._wrapper = opts.wrapper || null;
      this._lastScale = opts.scale || 1;
      this.rebuiltStrokes = null;
      return true;
    }
    mark_strokes_changed() {}
    mark_all() {}
    rebuild_all() {
      stats.rebuilds++;
      this.rebuiltStrokes = (this._strokeHistoryRef || []).slice();
    }
    diag_content_ratio() { return {}; }
    destroy() {
      stats.trDestroyed++;
      for (const info of this.tileInfos) { stats.gridDropped++; info.canvas = null; info.ctx = null; }
      this.tileInfos = [];
      this._destroyed = true;
    }
  };
}

// ===== 真实方法编译 =====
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
const poolTakeSrc = methodBodyMaybe('_dr_preload_pool_take');
const poolPutSrc = methodBodyMaybe('_dr_preload_pool_put');
const poolClearSrc = methodBodyMaybe('_dr_preload_pool_clear');
const poolTake = poolTakeSrc ? new Function('page_index', 'page_data', poolTakeSrc) : null;
const poolPut = poolPutSrc ? new Function('page_index', 'page_data', 'ANNOTATION_PRELOAD_MAX', poolPutSrc) : null;
const poolClear = poolClearSrc ? new Function(poolClearSrc) : null;

// 数组分配按源码结构判定：复用实例数组时每帧零分配；展开/新建时按元素槽计 8B。
const PRELOAD_BODY = stripComments(methodBody('_dr_preload_near_annotation_layers'));
const TARGETS_REUSED = PRELOAD_BODY.includes('_dr_preload_targets');
const SCRATCH_REUSED = PRELOAD_BODY.includes('_dr_preload_scratch');
const SPREAD_PRESENT = PRELOAD_BODY.includes('[...');

// ===== 场景 =====
const TOTAL_PAGES = 200;
const PAGE_W = 3808;              // 4K 宽；88 格 = ceil(3808/512) × ceil(5632/512)
const PAGE_H = 5632;
const RESIZED_W = 3000;
const RESIZED_H = 4436;           // 比例近似不变 → 6 × 9 = 54 格

const strokes = (p, n = 3) => Array.from({ length: n }, (_, k) => ({ id: `p${p}s${k}` }));

function makePage(i, w = PAGE_W, h = PAGE_H) {
  return {
    index: i,
    page_num: i + 1,
    render_mode: 'pdfjs',
    stroke_history: strokes(i),
    is_visible: false,
    is_virtualized: false,
    is_tiles_initialized: false,
    _tiles_deferred: false,
    _tiles_force: false,
    tile_renderer: null,
    _dr_annotation_preloaded: false,
    _dr_preload_grid_w: 0,
    _dr_preload_grid_h: 0,
    page_element: { style: { width: w + 'px', height: h + 'px' }, clientWidth: w, clientHeight: h },
    _tiles_container: { __w: w, __h: h, style: {}, innerHTML: '' },
    _img_el: null,
    coord_width: w,
    coord_height: h,
    aspect_ratio: w / h,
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

function makeReader(pages, stats, { cacheReady = true } = {}) {
  const TileRenderer = makeTileRendererClass(stats);
  const r = {
    _stats: stats,
    _TileRenderer: TileRenderer,
    page_manager: { pages_list: pages },
    _cache_ready: cacheReady,
    _open_prerender_locked: false,
    _dr_annotation_preload_set: new CountingSet(stats),
    _dr_annotation_pending: new Set(),
    _pages_with_tiles: new Set(),
    _dr_preloading_annotation: false,
    _diag_verbose: false,
    dr_scale: 1,
    active_page_index: 0,
    batch_draw: null,
    _dr_renders_paused: () => false,
    _dr_momentum_active: false,
    _dr_flip_anim_timer: null,
    _dr_preload_epoch: 0,
    _dr_preload_pool: new Map(),
    _dr_preload_targets: [],
    _dr_preload_scratch: [],
    _get_page_aspect: (pd) => pd.aspect_ratio || 0.70710678,
    _get_page_visible_rect: () => ({ x: 0, y: 0, width: PAGE_W, height: PAGE_H }),
    _dr_diag() {},
    _update_overlay_size() {},
    _init_batch_draw() {},
    _render_pdf_page_direct() {},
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
  r._dr_preload_pool_take = poolTake
    ? function (i, pd) { return poolTake.call(this, i, pd); }
    : function () { stats.rebaseFailures++; return false; };
  r._dr_preload_pool_put = poolPut
    ? function (i, pd) {
        const ret = poolPut.call(this, i, pd, MAX);
        // 记录池内峰值：上限守卫要看 put 之后的瞬时值，而不是帧末采样。
        stats.maxPoolSize = Math.max(stats.maxPoolSize, r._dr_preload_pool.size);
        return ret;
      }
    : function () { stats.trDestroyed++; };
  r._dr_preload_pool_clear = poolClear
    ? function () { return poolClear.call(this); }
    : function () {};
  r._dr_resolve_empty_annotation = function (pd) {
    if (!pd || !Array.isArray(pd.stroke_history) || !this._cache_ready) return false;
    pd.is_tiles_initialized = true;
    pd._tiles_deferred = true;
    return true;
  };
  return r;
}

/** 只在调用期间包装 Array.prototype.includes，统计差集比较。 */
function withIncludesCounting(stats, fn) {
  const orig = Array.prototype.includes;
  Array.prototype.includes = function (v, ...rest) {
    stats.includesCalls++;
    stats.includesElements += this.length;
    return orig.call(this, v, ...rest);
  };
  try { return fn(); } finally { Array.prototype.includes = orig; }
}

/** 固定轨迹。enter 非 null 表示该帧中心页进入视口（走正常 _init_page_tiles）。 */
function buildFrames() {
  const frames = [];
  let lastCenter = 100;
  // A. 60 帧滑动：每 4 帧中心前进 1 页（4K 下一页约一屏，符合实际滑动速度）
  for (let f = 0; f < 60; f++) {
    const c = 100 + Math.floor(f / 4);
    frames.push({ center: c, dir: 1, enter: c !== lastCenter || f === 0 ? c : null });
    lastCenter = c;
  }
  // B. 10 次方向反转，每次 2 帧（第 2 帧是重复帧）
  let dir = 1;
  for (let k = 0; k < 10; k++) {
    dir = -dir;
    frames.push({ center: lastCenter, dir, enter: null });
    frames.push({ center: lastCenter, dir, enter: null });
  }
  // C. 2 次窗口 resize，每次后推进 1 页进入视口（检验旧网格不复用）
  frames.push({ resize: [RESIZED_W, RESIZED_H], center: lastCenter, dir });
  frames.push({ center: lastCenter, dir, enter: null });
  frames.push({ center: lastCenter, dir, enter: null });
  lastCenter++;
  frames.push({ center: lastCenter, dir, enter: lastCenter });
  frames.push({ center: lastCenter, dir, enter: null });
  frames.push({ resize: [PAGE_W, PAGE_H], center: lastCenter, dir });
  frames.push({ center: lastCenter, dir, enter: null });
  frames.push({ center: lastCenter, dir, enter: null });
  lastCenter++;
  frames.push({ center: lastCenter, dir, enter: lastCenter });
  frames.push({ center: lastCenter, dir, enter: null });
  return frames;
}

function windowSlots(center, dir, total) {
  let n = 0;
  const fwd = dir !== 0 ? (dir > 0 ? 1 : -1) : 1;
  for (let d = 1; d <= SPAN; d++) {
    n++;
    const i = center + fwd * d;
    if (i < 0 || i >= total) continue;
  }
  if (dir === 0) n += SPAN;
  return n;
}

function runTrajectory({ preload = true } = {}) {  const stats = S();
  const pages = Array.from({ length: TOTAL_PAGES }, (_, i) => makePage(i));
  const pagesProxy = makePagesProxy(pages, stats);
  const r = makeReader(pagesProxy, stats);
  const frames = buildFrames();
  const outputs = new Map();
  let prev = null;
  let maxPool = 0;
  const work = () => stats.setHas + stats.setAdd + stats.setDel + stats.setIter +
    stats.pageReads + stats.trCreated + stats.trDestroyed + stats.gridInfos +
    stats.rebuilds + stats.rebases + stats.includesElements;

  for (const f of frames) {
    if (f.resize) {
      for (const p of pages) {
        p.page_element.style.width = f.resize[0] + 'px';
        p.page_element.style.height = f.resize[1] + 'px';
        p._tiles_container.__w = f.resize[0];
        p._tiles_container.__h = f.resize[1];
      }
      // 生产代码在 _on_reader_geometry_changed 里作废签名（下方 G8 源码守卫）；
      // 探针不跑整套 resize 管线，只做同一件事。签名作废后下一帧不是「窗口未
      // 变化的重复帧」：它必须重跑一遍差集/网格校验。
      r._dr_preload_sig = null;
      prev = null;
    }
    if (f.enter !== null && f.enter !== undefined) {
      const old = r._visible_page;
      if (old !== undefined && old !== f.enter) pages[old].is_visible = false;
      const pd = pages[f.enter];
      pd.is_visible = true;
      r._visible_page = f.enter;
      r.active_page_index = f.enter;
      const before = pd.tile_renderer;
      const wasPreloaded = pd._dr_annotation_preloaded;
      const createdBefore = stats.trCreated;
      withIncludesCounting(stats, () => r._init_page_tiles(f.enter));
      if (stats.trCreated === createdBefore) stats.reuseHits++;
      else if (wasPreloaded && before) stats.staleRebuilds++;
      else stats.freshInits++;
      if (pd.tile_renderer) outputs.set(f.enter, pd.tile_renderer.rebuiltStrokes || []);
    }

    const beforeWork = work();
    const beforeIter = stats.setIter;
    stats.calls++;
    stats.windowSlots += windowSlots(f.center, f.dir, TOTAL_PAGES);
    withIncludesCounting(stats, () => {
      if (preload) r._dr_preload_near_annotation_layers(f.center, f.dir);
    });
    const arraySlots = (SPREAD_PRESENT ? stats.setIter - beforeIter : 0) +
      (TARGETS_REUSED ? 0 : windowSlots(f.center, f.dir, TOTAL_PAGES));
    stats.arrayBytes += arraySlots * 8;
    maxPool = Math.max(maxPool, r._dr_preload_pool.size);
    const sig = f.center + '|' + f.dir;
    if (prev === sig) {
      stats.repeatFrames++;
      stats.repeatWork += work() - beforeWork;
    }
    prev = sig;
  }
  stats.maxPoolSize = Math.max(stats.maxPoolSize, maxPool);

  // epoch 守卫：集合被外部改动（进入视口的消费/销毁）后，同一窗口必须重跑，
  // 不能命中早退签名。victim 来自本帧窗口，销毁后下一轮应被重新补回。
  const last = frames[frames.length - 1];
  const victim = r._dr_annotation_preload_set.values().next().value;
  stats.epochRefillWork = -1;
  if (victim !== undefined) {
    r._destroy_page_tiles(victim);
    const before = work();
    r._dr_preload_near_annotation_layers(last.center, last.dir);
    stats.epochRefillWork = work() - before;
  }

  // 收尾：关文档时池必须一起释放（与 _destroy_all_tiles 的接线）。
  r._destroy_all_tiles();
  stats.poolAfterCleanup = r._dr_preload_pool.size;
  stats.outputs = outputs;
  stats.reader = r;
  stats.pages = pages;
  return stats;
}

function score(s) {
  const setOps = s.setHas + s.setAdd + s.setDel;
  return s.calls * WEIGHTS.call +
    s.windowSlots * WEIGHTS.windowSlot +
    setOps * WEIGHTS.setOp +
    s.setIter * WEIGHTS.setIter +
    s.pageReads * WEIGHTS.pageRead +
    Math.round(s.arrayBytes / 8) * WEIGHTS.arraySlot +
    s.trCreated * WEIGHTS.trCreate +
    s.trDestroyed * WEIGHTS.trDestroy +
    s.gridInfos * WEIGHTS.gridInfo +
    s.gridDropped * WEIGHTS.gridDrop +
    s.reuseHits * WEIGHTS.reuseHit +
    s.rebases * WEIGHTS.rebase +
    s.rebuilds * WEIGHTS.rebuild;
}

/**
 * 新区域往复：两侧页都未初始化（例如跳页后立刻来回滑），检验
 * 「让路与补位交错」是否真的让池在旧侧入池前被消费。
 */
function runOscillation() {
  const stats = S();
  const pages = Array.from({ length: 40 }, (_, i) => makePage(i));
  const r = makeReader(makePagesProxy(pages, stats), stats);
  let dir = 1;
  let maxPool = 0;
  for (let k = 0; k < 8; k++) {
    dir = -dir;
    r._dr_preload_near_annotation_layers(20, dir);
    maxPool = Math.max(maxPool, r._dr_preload_pool.size);
  }
  // 池上限：远处窗口一次释放多于 K 的骨架（且无池命中）时必须裁回 K。
  r._dr_preload_near_annotation_layers(0, 1);
  maxPool = Math.max(maxPool, r._dr_preload_pool.size);
  r._destroy_all_tiles();
  stats.maxPoolSize = Math.max(stats.maxPoolSize, maxPool);
  return stats;
}

// ===== 跑两遍：预加载轨迹 / 不预加载对照（等价性） =====
const withPreload = runTrajectory({ preload: true });
const withoutPreload = runTrajectory({ preload: false });
const osc = runOscillation();

// 等价性只比较真正进入过视口的页：预加载不得改变它们的最终渲染输出。
const common = [...withPreload.outputs.keys()].filter((i) => withoutPreload.outputs.has(i)).sort((a, b) => a - b);
const ids = (arr) => (arr || []).map((x) => x.id).join(',');
const preOut = common.map((i) => ids(withPreload.outputs.get(i)));
const plainOut = common.map((i) => ids(withoutPreload.outputs.get(i)));

const s = withPreload;
const total = score(s);

// ===== 分项报告 =====
console.log('=== 固定场景 ===');
console.log(`4K 页 ${PAGE_W}×${PAGE_H}（${Math.ceil(PAGE_W / 512)}×${Math.ceil(PAGE_H / 512)} = ${Math.ceil(PAGE_W / 512) * Math.ceil(PAGE_H / 512)} 格）, ${TOTAL_PAGES} 页, N=${SPAN}, K=${MAX}`);
console.log('轨迹: 60 帧滑动 + 10 次方向反转 + 2 次 resize');
console.log('\n=== 基线分项（加权前） ===');
console.log(`预加载调用                ${s.calls}`);
console.log(`窗口槽位（页遍历）        ${s.windowSlots}`);
console.log(`集合 has/add/delete       ${s.setHas}/${s.setAdd}/${s.setDel}`);
console.log(`集合迭代元素              ${s.setIter}`);
console.log(`页索引读取                ${s.pageReads}`);
console.log(`差集比较（includes 元素） ${s.includesElements}（${s.includesCalls} 次调用）`);
console.log(`TileRenderer 创建/销毁    ${s.trCreated}/${s.trDestroyed}`);
console.log(`网格 info 创建/释放       ${s.gridInfos}/${s.gridDropped}`);
console.log(`骨架换页命中/失败         ${s.rebases}/${s.rebaseFailures}`);
console.log(`进视口 复用/全新/旧网格作废 ${s.reuseHits}/${s.freshInits}/${s.staleRebuilds}`);
console.log(`笔迹全量重建              ${s.rebuilds}`);
console.log(`重复帧                    ${s.repeatFrames} 帧，其中重复工作量 ${s.repeatWork}`);
console.log(`数组分配                  ${s.arrayBytes} B`);
console.log(`池峰值                    ${s.maxPoolSize}（K=${MAX}）`);
console.log(`\n=== 加权分 ===\nscore = ${total}`);

// ===== 守卫 =====
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

console.log('\n=== 守卫 ===');
// G1：窗口未变化的重复帧必须整段早退：零集合操作、零页读取、零骨架增删。
ok('G1 窗口未变化的重复帧：零差集/零集合/零页读取', s.repeatWork === 0,
  'repeatWork=' + s.repeatWork + '（应为 0）');
ok('G1b 集合被外部改动后同一窗口必须重跑', s.epochRefillWork > 0,
  'epochRefillWork=' + s.epochRefillWork);

// G2：方向反转复用骨架（池命中），不再销毁重建整张网格。
ok('G2 方向反转复用骨架（池命中 ≥ 10）', s.rebases >= 10, 'rebases=' + s.rebases);
ok('G2 反转期不重建网格（网格创建受池约束）', s.gridInfos <= 2600, 'gridInfos=' + s.gridInfos);
ok('G2b 新区域往复：后续每轮反转复用两侧（池命中 ≥ 10）', osc.rebases >= 10, 'rebases=' + osc.rebases);
ok('G2b 新区域往复：池从不超过 K', osc.maxPoolSize <= MAX, 'max=' + osc.maxPoolSize);

// G3：每帧不新建目标/快照数组。
ok('G3 目标数组实例级复用', TARGETS_REUSED);
ok('G3 让路快照实例级复用（无展开）', SCRATCH_REUSED && !SPREAD_PRESENT);

// G4：池大小受 K 约束。
ok('G4 骨架池从不超过 K', s.maxPoolSize <= MAX, 'max=' + s.maxPoolSize);

// G5：resize 后旧网格绝不复用（按旧网格落块 = 批注错位/空白）。
{
  const mismatched = s.pages.filter((p) => p.is_visible && p.tile_renderer &&
    (p.tile_renderer._canvasW !== Math.round(parseFloat(p.page_element.style.width)))).length;
  ok('G5 resize 后可见页网格与页盒一致', mismatched === 0, 'mismatched=' + mismatched);
  ok('G5 resize 后确实发生过旧骨架作废', s.staleRebuilds >= 1, 'staleRebuilds=' + s.staleRebuilds);
}

// G6：关文档后骨架池清空（不泄漏渲染器）。
ok('G6 清理后骨架池为空', s.poolAfterCleanup === 0, 'left=' + s.poolAfterCleanup);

// G7：最终渲染输出与不预加载逐页等价（骨架换页必须重绑笔迹引用）。
ok('G7 预加载轨迹最终输出 == 不预加载（逐页）',
  JSON.stringify(preOut) === JSON.stringify(plainOut),
  `pages=${common.length}`);
ok('G7 有内容的页确实产出了指令（等价性不是空断言）',
  preOut.filter(Boolean).length >= 10, 'rendered=' + preOut.filter(Boolean).length);

// G8：几何变化必须作废窗口签名（源码接线）。
{
  const geom = stripComments(methodBody('_on_reader_geometry_changed'));
  ok('G8 几何变化作废预加载窗口签名', geom.includes('_dr_preload_sig = null'));
}

// G10：上面轨迹用的是瓦片替身；这里把仓库里真实的 tile-renderer.js 装进 vm
// 执行一次 rebase_preload，钉住「同尺寸才换页、有内容绝不换页」。
{
  const sandbox = {
    window: {}, console, Set, Map, Math, Array, Object, Number, String, Boolean,
    Promise, setTimeout, clearTimeout,
    requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  };
  vm.runInNewContext(fs.readFileSync('src/modules/canvas/tile-renderer.js', 'utf8'), sandbox);
  const T = sandbox.window.TileRenderer;
  const r = Object.create(T.prototype);
  r.tileInfos = [{ key: '0_0', canvas: null }];
  r._canvasW = PAGE_W;
  r._canvasH = PAGE_H;
  r.dirty = new Set();
  r._quadtree = {};
  r._strokeIndex = {};
  const same = r.rebase_preload({
    canvasW: PAGE_W, canvasH: PAGE_H, scale: 1,
    strokeHistoryRef: [], getVisibleRect: () => null, wrapper: {},
  });
  const diff = r.rebase_preload({ canvasW: RESIZED_W, canvasH: RESIZED_H });
  r.tileInfos[0].canvas = {};
  const withCanvas = r.rebase_preload({ canvasW: PAGE_W, canvasH: PAGE_H });
  ok('G10 真实 TileRenderer：同尺寸骨架换页成功', same === true);
  ok('G10 真实 TileRenderer：尺寸不同拒绝', diff === false);
  ok('G10 真实 TileRenderer：已含画布的内容拒绝换页', withCanvas === false);
}

// G9：加权分不高于钉死的上限，且较基线下降 ≥ 30%。
// 基线 13333 = 本探针在「逐项还原优化」的源码副本上的实测值；
// 上限 9200 = 优化后实测 8976 留 ~2.5% 余量。
const BASELINE_SCORE = 13333;
const CEILING = 9200;
ok('G9 加权分不超过上限', total <= CEILING, `score=${total} ceiling=${CEILING}`);
ok('G9 加权分较基线下降 ≥ 30%', total <= BASELINE_SCORE * 0.7,
  `score=${total} baseline=${BASELINE_SCORE}`);

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
