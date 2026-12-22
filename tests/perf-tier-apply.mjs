// 行为测试：真正执行 apply_perf_tier，验证它把参数表落到实例字段上。
// dpr-harness 的守卫只看源码形状（字符串/正则），无法发现「赋值写错字段」
// 「该 trim 的池没 trim」「关闭状态下不该做重活」这类只在运行时暴露的问题。
import { read_reader_source } from './_reader-source.mjs';

const src = read_reader_source();

// --- 抠出参数表 ---
const tableSrc = /const RENDER_PERF_TIERS\s*=\s*\{[\s\S]*?\n\};/.exec(src);
if (!tableSrc) { console.error('FAIL  未找到 RENDER_PERF_TIERS'); process.exit(1); }
const T = new Function(tableSrc[0] + ' return RENDER_PERF_TIERS;')();
const NAMES = /const RENDER_PERF_TIER_NAMES\s*=\s*\[([^\]]+)\]/.exec(src);
const NAMES_ARR = new Function('return [' + NAMES[1] + ']')();

// --- 抠出极低配置覆盖层（独立参数对象，不是第四个档位） ---
const exSrc = /const EXTREME_LOW_SPEC\s*=\s*\{[\s\S]*?\n\};/.exec(src);
if (!exSrc) { console.error('FAIL  未找到 EXTREME_LOW_SPEC'); process.exit(1); }
const E = new Function(exSrc[0] + ' return EXTREME_LOW_SPEC;')();

// --- 聚合纹理预算上限（从源码解析） ---
const TEXTURE_CAP = new Function('return ' +
  /const TEXTURE_BUDGET_CAP_BYTES = ([^;]+);/.exec(src)[1] + ';')();

// --- 抠出方法体，转成可调用函数 ---
const m = /apply_perf_tier\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(src);
if (!m) { console.error('FAIL  未找到 apply_perf_tier'); process.exit(1); }
// 方法体现在还引用 highMemory 形参和两个预挂载常量（高内存模式）与聚合纹理上限，一并注入。
// window 也显式注入：开发者实验开关（__devL2BitmapCache / __devCanvasSpill）从它读取，
// 传 undefined 就是「无 window」的零回归路径。
const makeApply = (win) => new Function('window', 'RENDER_PERF_TIERS', 'RENDER_PERF_TIER_NAMES',
  'PREMOUNT_NEAR_PAGES', 'HIGH_MEMORY_PRELOAD_MULT', 'EXTREME_LOW_SPEC', 'TEXTURE_BUDGET_CAP_BYTES',
  'return function (tier, highMemory = false, extremeLow = false) {' + m[1] + '\n};')(
  win, T, NAMES_ARR, 5, 3, E, TEXTURE_CAP);
const apply = makeApply(undefined);
const DEV_WIN = { __devL2BitmapCache: true, __devCanvasSpill: true };
const applyDev = makeApply(DEV_WIN);

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const ok = Object.is(got, want);
  if (ok) pass++; else fail++;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};
const ok = (label, got) => eq(label, !!got, true);

// 实例字段名与参数名并不一一同名（历史包袱：_RENDER_MAX ← render_max 等），
// 这里给出权威映射，断言「每个参数确实写到了它该去的字段」。
// bitmap_l2_bytes / display_canvas_spill_bytes 不在表里：它们受开发者实验开关
// 控制（默认 0），由下方专门的段落分别断言「开关关=0 / 开=档位值」。
const FIELD = {
  raster_max_dev_w: '_raster_max_dev_w',
  zoom_headroom: '_zoom_headroom',
  motion_dpr_max: '_DR_MOTION_DPR_MAX',
  bitmap_cache_bytes: '_bitmap_cache_max_bytes',
  bitmap_cache_entries: '_bitmap_cache_max_entries',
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

const mkReader = (is_open, poolLen) => {
  const calls = [];
  return {
    is_open, _canvas_pool: new Array(poolLen).fill({}), _render_host: null,
    _bitmap_cache_max_bytes: 0, _bitmap_cache_max_entries: 0,
    // 显示画布池：默认塞 3 块 100×100 画布（每块 40KB）
    _display_canvas_pool: [1, 2, 3].map(() => ({ width: 100, height: 100, __pooled: true })),
    _display_canvas_pool_bytes: 3 * 100 * 100 * 4,
    _enforce_canvas_budget: () => calls.push('canvas_budget'),
    _calls: calls,
    _bitmap_cache_clear: () => calls.push('cache_clear'),
    _cleanup_hidden_page_gpu: () => calls.push('cleanup'),
    _invalidate_page_positions: () => calls.push('invalidate_pos'),
    _dr_motion_dpr_until: 1,
    _dr_arm_motion_upgrade: () => calls.push('arm_upgrade'),
    _check_page_visibility: () => calls.push('visibility'),
  };
};

// --- 1. 每档都把参数写成表里的值（开发者实验开关默认关闭时 L2/冷备为 0） ---
for (const tier of NAMES_ARR) {
  const r = mkReader(true, 3);
  apply.call(r, tier);
  // L2 只在高内存模式下启用：默认（未开高内存）预算为 0
  const want = (k) => (k === 'bitmap_l2_bytes' ? 0 : T[tier][k]);
  const wrong = Object.entries(FIELD).filter(([k, f]) => r[f] !== want(k)).map(([k, f]) => k + '→' + f + '=' + r[f]);
  eq(tier + ' 档把全部 ' + Object.keys(FIELD).length + ' 个参数落到实例字段', wrong.join(','), '');
  eq(tier + ' 档镜像字段同步', r.render_perf_tier, tier);
  eq(tier + ' 档：L2 默认关闭（开发者实验开关未开）', r._bitmap_l2_max_bytes, 0);
  eq(tier + ' 档：显示画布冷备默认关闭', r._display_canvas_spill_max_bytes, 0);
}

// --- 1b. 开发者实验开关打开：L2 / 冷备按档位值下发 ---
for (const tier of NAMES_ARR) {
  const r = mkReader(true, 3);
  applyDev.call(r, tier);
  eq(tier + ' 档 + L2 开关：L2 预算 = 档位值', r._bitmap_l2_max_bytes, T[tier].bitmap_l2_bytes);
  eq(tier + ' 档 + 冷备开关：冷备上限 = 档位值', r._display_canvas_spill_max_bytes, T[tier].display_canvas_spill_bytes);
}
{
  const r = mkReader(true, 3);
  applyDev.call(r, 'balanced', true);   // 高内存模式同样放大
  // 合并后 apply_perf_tier 还有聚合纹理上限：四项字节预算 ×3 超过上限时按比例缩，
  // 期望值必须按最终源码重算（cap_scale 与 dev-high-pressure.mjs 同口径）。
  const cap_scale = (src, mul) => {
    const sum = ['bitmap_cache_bytes', 'bitmap_l2_bytes', 'display_canvas_pool_bytes', 'canvas_budget_bytes']
      .reduce((a, k) => a + src[k] * mul, 0);
    return sum > TEXTURE_CAP ? TEXTURE_CAP / sum : 1;
  };
  const shm = cap_scale(T.balanced, 3);
  eq('L2 开关 + 高内存：L2 预算 = 档位值 × 3 × 聚合缩放', r._bitmap_l2_max_bytes,
    Math.floor(T.balanced.bitmap_l2_bytes * 3 * shm));
  eq('冷备开关 + 高内存：冷备上限 = 档位值 × 3', r._display_canvas_spill_max_bytes,
    T.balanced.display_canvas_spill_bytes * 3);
}
{
  // 极低配置即使开关打开也不留 L2 / 冷备
  const r = mkReader(true, 3);
  applyDev.call(r, 'high', false, true);
  eq('极低配置 + 开关：L2 仍为 0', r._bitmap_l2_max_bytes, 0);
  eq('极低配置 + 开关：冷备仍为 0', r._display_canvas_spill_max_bytes, 0);
}
{
  // 上限归零或档位变化：旧冷备必须整体归还（只留引用等于降档没生效）
  const r = mkReader(true, 3);
  r._display_canvas_spill = [{ width: 10, height: 10 }];
  apply.call(r, 'balanced');   // 开关关闭 → 上限 0
  eq('冷备上限归零：旧冷备被清空', r._display_canvas_spill.length, 0);
  const r2 = mkReader(true, 3);
  applyDev.call(r2, 'low');
  r2._display_canvas_spill = [{ width: 10, height: 10 }];
  applyDev.call(r2, 'high');   // 档位变化
  eq('切档：旧冷备被清空', r2._display_canvas_spill.length, 0);
}

// --- 2. 非法 / 缺失取值回退中档 ---
for (const bad of ['ultra', '', null, undefined, 'LOW', 0, {}]) {
  const r = mkReader(true, 3);
  const got = apply.call(r, bad);
  eq('非法档位 ' + JSON.stringify(bad) + ' 回退 balanced', got, 'balanced');
  eq('  回退后 raster 上限确为 balanced 值', r._raster_max_dev_w, T.balanced.raster_max_dev_w);
}

// --- 3. 关闭文档状态：只落字段，不做重活 ---
{
  const r = mkReader(false, 3);
  apply.call(r, 'low');
  eq('阅读器关闭时不触发可见性重扫/回收', r._calls.join(','), 'cache_clear,canvas_budget');
}

// --- 4. 文档打开中：预算变化要立刻生效 ---
{
  const r = mkReader(true, 3);
  apply.call(r, 'low');
  eq('阅读器打开时按新 keep 窗口回收并重扫可见性',
     r._calls.join(','), 'cache_clear,canvas_budget,cleanup,invalidate_pos,arm_upgrade,visibility');
  eq('切档后运动期降密度窗口被清零（不续期旧档位的）', r._dr_motion_dpr_until, 0);
}

// --- 5. canvas 池超编要裁到新上限（high→low 从 3 降到 1） ---
{
  const r = mkReader(true, 3);
  const trimmed = r._canvas_pool.slice();
  apply.call(r, 'low');
  eq('canvas 池被裁到 low 档上限', r._canvas_pool.length, T.low.canvas_pool_max);
  ok('被裁掉的临时画布已显式归还 backing store',
     trimmed.slice(T.low.canvas_pool_max).every((c) => c.width === 0 && c.height === 0));
  const r2 = mkReader(true, 3);
  apply.call(r2, 'high');
  eq('canvas 池上限内的档位不裁剪（不会凭空丢弃已有画布）', r2._canvas_pool.length, 3);
}

// --- 5b. 显示画布池超编要裁到新档位上限（此前写死、切档不生效） ---
{
  const r = mkReader(false, 3);   // 池里 3 块，low 档上限 2
  const orig = r._display_canvas_pool.slice();
  apply.call(r, 'low');
  eq('显示画布池被裁到 low 档数量上限', r._display_canvas_pool.length, T.low.display_canvas_pool_count);
  eq('显示画布池字节计数同步扣减',
     r._display_canvas_pool_bytes, T.low.display_canvas_pool_count * 100 * 100 * 4);
  const removed = orig.filter((c) => !r._display_canvas_pool.includes(c));
  eq('裁掉的画布数量', removed.length, 3 - T.low.display_canvas_pool_count);
  ok('裁掉的画布显式归还 backing store（width/height 归零）',
     removed.every((c) => c.width === 0 && c.height === 0));
  const r2 = mkReader(false, 3);
  apply.call(r2, 'high');         // high 档上限 6：3 块全部保留
  eq('显示画布池在上限内不裁剪', r2._display_canvas_pool.length, 3);
  eq('池内画布仍标记 __pooled',
     r2._display_canvas_pool.every((c) => c.__pooled), true);
}

// --- 5c. 冷备：上限变小（档位不变，如高内存模式关闭）时按新上限裁剪 ---
{
  const r = mkReader(false, 3);
  applyDev.call(r, 'balanced');   // 先落一次档位，令 prev_tier 对齐（否则走「切档整体清空」分支）
  r._display_canvas_spill = [{ width: 1000, height: 1000 }];   // 4MB
  applyDev.call(r, 'balanced');
  eq('冷备在字节上限内时保留（不因一次无关重放而丢弃）', r._display_canvas_spill.length, 1);
  r._display_canvas_spill = [4000, 4000, 4000].map(() => ({ width: 4000, height: 4000 }));  // 3 × 64MB
  applyDev.call(r, 'balanced');   // 192MB > 128MB → 裁
  ok('冷备超上限：裁到上限以内',
     r._display_canvas_spill.reduce((a, c) => a + c.width * c.height * 4, 0)
     <= r._display_canvas_spill_max_bytes, String(r._display_canvas_spill.length));
  eq('只裁掉超出的（留 2 块）', r._display_canvas_spill.length, 2);
  ok('冷备保留的画布仍有 backing store（只裁掉超出的）',
     r._display_canvas_spill.every((c) => c.width > 0 && c.height > 0));
}

// --- 5d. 临时画布池：降档后按字节上限再裁一次 ---
{
  const r = mkReader(false, 3);
  r._canvas_pool = [{ width: 4000, height: 4000 }];   // 64MB > low 档 24MB
  apply.call(r, 'low');
  eq('临时画布池超字节上限：降档后归还', r._canvas_pool.length, 0);
  r._canvas_pool = [{ width: 800, height: 800 }];     // 2.4MB
  apply.call(r, 'low');
  eq('临时画布池在上限内：保留', r._canvas_pool.length, 1);
}

// --- 6. 渲染线程并发与手势限流同口径：切档必须解除限流 ---
{
  const r = mkReader(true, 3);
  let unthrottled = 0;
  r._render_host = { set_throttled: (v) => { if (v === false) unthrottled++; } };
  apply.call(r, 'balanced');
  eq('切档时解除渲染线程手势限流（否则降档后仍被锁在 1 并发）', unthrottled, 1);
}

// --- 7. 三档严格递增（低配档不得比均衡档更费内存） ---
{
  const keys = Object.keys(FIELD).filter((k) => k !== 'motion_dpr_max');
  const bad = keys.filter((k) => !(T.low[k] <= T.balanced[k] && T.balanced[k] <= T.high[k]));
  eq('成本参数三档单调不增', bad.join(','), '');
}

// --- 8. 极低配置覆盖层：开关打开时逐参数覆盖，且全部 ≤ low ---
// 它不是第四个档位（NAMES 仍只有三档），而是叠在任意档位之上的独立覆盖。
eq('极低配置不是档位（RENDER_PERF_TIER_NAMES 仍是三档）',
  NAMES_ARR.join(','), 'low,balanced,high');
for (const tier of NAMES_ARR) {
  const r = mkReader(true, 3);
  apply.call(r, tier, false, true);
  const wrong = Object.entries(FIELD)
    .filter(([k, f]) => r[f] !== E[k]).map(([k, f]) => k + '→' + f + '=' + r[f]);
  eq(tier + ' + 极低配置：全部 ' + Object.keys(FIELD).length + ' 个参数覆盖到实例字段', wrong.join(','), '');
  eq(tier + ' + 极低配置：_extreme_low_spec 打开', r._extreme_low_spec, true);
  eq(tier + ' + 极低配置：_high_memory_mode 恒关', r._high_memory_mode, false);
  const over = Object.keys(FIELD).filter((k) => !(E[k] <= T.low[k]));
  eq(tier + ' + 极低配置：每个参数 ≤ low 档', over.join(','), '');
}
{
  const r = mkReader(true, 3);
  apply.call(r, 'low', true, true);   // 高内存模式同时打开
  eq('极低 + 高内存：高内存被忽略（_high_memory_mode=false）', r._high_memory_mode, false);
  eq('极低 + 高内存：预加载不放大（mul=1）', r._image_keep_distance, E.image_keep_distance);
  eq('极低 + 高内存：位图缓存不放大', r._bitmap_cache_max_bytes, E.bitmap_cache_bytes);
}

// --- 9. 开关关闭 = 零回归：三档 × 全部字段与档位原值逐项相等 ---
for (const tier of NAMES_ARR) {
  const r = mkReader(true, 3);
  apply.call(r, tier, false, false);
  eq(tier + ' 开关关闭：_extreme_low_spec 为 false', r._extreme_low_spec, false);
  eq(tier + ' 开关关闭：_high_memory_mode 为 false', r._high_memory_mode, false);
  const want = (k) => (k === 'bitmap_l2_bytes' ? 0 : T[tier][k]);
  const wrong = Object.entries(FIELD)
    .filter(([k, f]) => r[f] !== want(k)).map(([k, f]) => k + '→' + f + '=' + r[f]);
  eq(tier + ' 开关关闭：全部字段等于档位原值（零回归，L2 关闭）', wrong.join(','), '');
  eq(tier + ' 开关关闭：预挂载页数等于常量', r._premount_near_pages, 5);
}
{
  const r = mkReader(true, 3);
  apply.call(r, 'low', true, false);   // 旧的高内存路径必须原样保留
  eq('开关关闭：高内存模式仍按 3 倍放大（旧行为不变）',
    r._image_keep_distance, T.low.image_keep_distance * 3);
  eq('开关关闭：高内存模式字段照常打开', r._high_memory_mode, true);
}

// --- 10. L2 预算为 0：编码路径一次都不进 ---
{
  const capM = /_bitmap_l2_capture\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(src);
  if (!capM) { fail++; console.log('FAIL  未找到 _bitmap_l2_capture'); }
  let canvasCtor = 0;
  class OffscreenCanvasMock {
    constructor() { canvasCtor++; }
    getContext() { return null; }
  }
  const capture = new Function('OffscreenCanvas', 'createImageBitmap',
    'return ({' + capM[0] + '})._bitmap_l2_capture;')(OffscreenCanvasMock, () => Promise.resolve());
  const r = {
    _bitmap_l2_max_bytes: 0,
    _page_bitmap_l2: new Map(),
    _dr_renders_paused: () => false,
    _dr_flip_anim_timer: null,
    _in_mount_window: () => true,
    _bitmap_l2_memory_pressured: () => false,
    _bitmap_l2_encoding: 0,
  };
  capture.call(r, 0, { bitmap: { width: 8, height: 8 }, css_w: 100, dpr: 1, placeholder: false, seen: true });
  eq('L2 预算为 0：编码路径零调用（不建编码画布）', canvasCtor, 0);
  // 回访：预算守卫在解码之前短路（源码顺序守卫；执行侧由空 L2 证明不会解码）
  ok('L2 回访调用被预算守卫短路（0 时不进入解码）',
    /if \(!is_placeholder && this\._bitmap_l2_max_bytes > 0\) \{[\s\S]{0,400}?await this\._bitmap_l2_restore\(/.test(src));
  let decodeCalls = 0;
  const resM = /async\s+_bitmap_l2_restore\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(src);
  const restore = new Function('createImageBitmap',
    'return ({' + resM[0] + '})._bitmap_l2_restore;')(() => { decodeCalls++; return Promise.resolve(null); });
  const r2 = {
    _bitmap_l2_max_bytes: 0,
    _bitmap_l2_lookup: () => null,   // 预算 0 时 L2 已清空且不再写入，等价于空 Map
    _bitmap_l2_decoding: new Map(),
  };
  const hit = await restore.call(r2, 0, {}, 100, 1, 0, false);
  eq('L2 预算为 0：回访不解码、直接返回 false', decodeCalls + '/' + hit, '0/false');
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail ? 1 : 0);