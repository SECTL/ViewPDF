/**
 * extreme-low-spec.mjs —— 「极低配置模式」（settings.extremeLowSpecMode）的执行型守卫
 *
 * 这个开关是**独立的覆盖层，不是第四个档位**：RENDER_PERF_TIERS 仍是三档，
 * 打开时 apply_perf_tier 在其上整体覆盖 EXTREME_LOW_SPEC；关闭时字段、缓存与
 * 行为必须与改动前逐项一致（本文件第一节就是零回归探针）。
 *
 * 覆盖：
 *   1. 开关关闭：三档 × 全部字段 = 档位原值（零回归）+ 旧副作用序列不变
 *   2. 开关打开：每个参数都落到实例字段、全部 ≤ low、L2=0
 *   3. 极低优先：同时开高内存模式时不放大
 *   4. 侧边栏缩略图高清被压回 1x（对照：关闭时仍按显示 DPR）
 *   5. 实验性纯文字直排不启用（对照：关闭时按设置启用）
 *   6. 设置保存/回放：config.json 读 → 回放表达式；写盘 → settings_save_all + emit
 *   7. Rust 默认值与类型校验、9 个语言包
 *   8. 非法档位 / 缺键兜底
 *
 * 用法：node tests/extreme-low-spec.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { read_reader_source, extract_reader_method } from './_reader-source.mjs';

const SRC = read_reader_source();

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const good = Object.is(got, want);
  good ? pass++ : fail++;
  console.log((good ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};
const ok = (label, got) => eq(label, !!got, true);

/* ══════════ 0. 参数表 ══════════ */
console.log('=== 0. EXTREME_LOW_SPEC 参数表 ===');
const tableSrc = /const RENDER_PERF_TIERS\s*=\s*\{[\s\S]*?\n\};/.exec(SRC);
if (!tableSrc) { console.error('FAIL  未找到 RENDER_PERF_TIERS'); process.exit(1); }
const T = new Function(tableSrc[0] + ' return RENDER_PERF_TIERS;')();

const exSrc = /const EXTREME_LOW_SPEC\s*=\s*\{[\s\S]*?\n\};/.exec(SRC);
ok('EXTREME_LOW_SPEC 定义存在', !!exSrc);
const E = exSrc ? new Function(exSrc[0] + ' return EXTREME_LOW_SPEC;')() : {};

const NAMES_SRC = /const RENDER_PERF_TIER_NAMES\s*=\s*\[([^\]]+)\]/.exec(SRC);
const NAMES_ARR = new Function('return [' + NAMES_SRC[1] + ']')();
eq('档位仍是三档（极低配置不是档位）', NAMES_ARR.join(','), 'low,balanced,high');

const lowKeys = Object.keys(T.low).sort();
eq('参数集与档位表一致（不多不少）', Object.keys(E).sort().join(','), lowKeys.join(','));
const over = lowKeys.filter((k) => !(E[k] <= T.low[k]));
eq('每个参数 ≤ low 档', over.join(','), '');
eq('L2 预算为 0（关闭压缩副本缓存）', E.bitmap_l2_bytes, 0);

// 静止清晰度不降：位图宽上限再低，_pdf_cap_render_dpr 的「不低于 1:1」下限仍在。
// 极低配置只压运动期、预渲染与缓存，不压静止态的清晰度。
{
  const ladder = /export const PDF_DPR_LADDER = \[[^\]]*\];/.exec(SRC)[0].replace('export ', '');
  const qFloor = /export function _pdf_quantize_render_dpr_floor\([\s\S]*?\n\}/.exec(SRC)[0].replace('export ', '');
  const capFn = /export function _pdf_cap_render_dpr\([\s\S]*?\n\}/.exec(SRC)[0].replace('export ', '');
  const cap = new Function(ladder + '\n' + qFloor + '\n' + capFn + '\nreturn _pdf_cap_render_dpr;')();
  const blurred = [800, 1200, 1888, 2528].filter((w) => cap(w, 2, E.raster_max_dev_w) < 1);
  eq('静止清晰度下限：768 位图上限下仍不低于 1:1', blurred.join(','), '');
}

/* ══════════ 1. 执行 apply_perf_tier ══════════ */
console.log('\n=== 1. apply_perf_tier：零回归 / 覆盖 ══════════');
const applyM = /apply_perf_tier\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(SRC);
if (!applyM) { console.error('FAIL  未找到 apply_perf_tier'); process.exit(1); }
const TEXTURE_CAP = new Function('return ' +
  /const TEXTURE_BUDGET_CAP_BYTES = ([^;]+);/.exec(SRC)[1] + ';')();
const apply = new Function('RENDER_PERF_TIERS', 'RENDER_PERF_TIER_NAMES',
  'PREMOUNT_NEAR_PAGES', 'HIGH_MEMORY_PRELOAD_MULT', 'EXTREME_LOW_SPEC', 'TEXTURE_BUDGET_CAP_BYTES',
  'return function (tier, highMemory = false, extremeLow = false) {' + applyM[1] + '\n};')(
  T, NAMES_ARR, 5, 3, E, TEXTURE_CAP);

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
const mkReader = (is_open, poolLen) => ({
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

// 1a. 开关关闭 = 零回归（三档 × 全部字段）
for (const tier of NAMES_ARR) {
  const r = mkReader(true, 3);
  apply.call(r, tier, false, false);
  // L2 只在高内存模式下启用：默认预算为 0
  const want = (k) => (k === 'bitmap_l2_bytes' ? 0 : T[tier][k]);
  const wrong = Object.entries(FIELD)
    .filter(([k, f]) => r[f] !== want(k)).map(([k, f]) => k + '→' + f + '=' + r[f]);
  eq(tier + ' 开关关闭：全部 ' + Object.keys(FIELD).length + ' 个字段 = 档位原值（L2 关闭）', wrong.join(','), '');
  // L2 默认关闭（开发者实验开关未开、高内存未开），不是档位原值
  eq(tier + ' 开关关闭：L2 默认关闭', r._bitmap_l2_max_bytes, 0);
  eq(tier + ' 开关关闭：_extreme_low_spec=false', r._extreme_low_spec, false);
  eq(tier + ' 开关关闭：_high_memory_mode=false', r._high_memory_mode, false);
  eq(tier + ' 开关关闭：预挂载页数 = 常量', r._premount_near_pages, 5);
  eq(tier + ' 开关关闭：旧副作用序列不变',
    r._calls.join(','), 'cache_clear,cleanup,invalidate_pos,arm_upgrade,visibility');
}
{
  // 旧的高内存放大路径也必须原样保留
  const r = mkReader(true, 3);
  apply.call(r, 'low', true, false);
  eq('开关关闭：高内存模式仍 3 倍放大（旧行为）',
    [r._image_keep_distance, r._bitmap_cache_max_bytes].join(','),
    [T.low.image_keep_distance * 3, T.low.bitmap_cache_bytes * 3].join(','));
  eq('开关关闭：高内存模式字段照常打开', r._high_memory_mode, true);
}

// 1b. 开关打开：每个参数都落到字段
for (const tier of NAMES_ARR) {
  const r = mkReader(true, 3);
  const origPool = r._display_canvas_pool.slice();
  apply.call(r, tier, false, true);
  const wrong = Object.entries(FIELD)
    .filter(([k, f]) => r[f] !== E[k]).map(([k, f]) => k + '→' + f + '=' + r[f]);
  eq(tier + ' + 极低：全部 ' + Object.keys(FIELD).length + ' 个字段 = EXTREME_LOW_SPEC', wrong.join(','), '');
  eq(tier + ' + 极低：L2 = 0', r._bitmap_l2_max_bytes, 0);
  eq(tier + ' + 极低：显示画布冷备 = 0', r._display_canvas_spill_max_bytes, 0);
  eq(tier + ' + 极低：_extreme_low_spec=true', r._extreme_low_spec, true);
  eq(tier + ' + 极低：画布池被裁到 1', r._canvas_pool.length, E.canvas_pool_max);
  eq(tier + ' + 极低：显示画布池被裁到 1', r._display_canvas_pool.length, E.display_canvas_pool_count);
  const removed = origPool.filter((c) => !r._display_canvas_pool.includes(c));
  ok(tier + ' + 极低：被裁掉的显示画布已归还 backing store',
    removed.every((c) => c.width === 0 && c.height === 0));
}

// 1c. 极低优先：与高内存模式同时打开时不放大
{
  const r = mkReader(true, 3);
  apply.call(r, 'high', true, true);
  eq('极低 + 高内存：_high_memory_mode=false', r._high_memory_mode, false);
  eq('极低 + 高内存：预加载不放大', r._image_keep_distance, E.image_keep_distance);
  eq('极低 + 高内存：位图缓存不放大', r._bitmap_cache_max_bytes, E.bitmap_cache_bytes);
}

// 1d. L2 预算为 0：编码/解码零调用
{
  const capM = /_bitmap_l2_capture\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(SRC);
  ok('定位到 _bitmap_l2_capture', !!capM);
  // _bitmap_l2_capture 依赖模块级常量 BITMAP_L2_MAX_SOURCE_BYTES（源位图过大时跳过编码）。
  // 不把它注入提取出来的函数作用域，去掉 L2 预算守卫的变异会在这里抛 ReferenceError
  // ——崩溃不是守卫变红，变异自检只会报 MISSED。按源码真值注入后，「L2=0 仍建编码画布」
  // 才会表现为 canvasCtor 断言失败。
  const srcMaxM = /const BITMAP_L2_MAX_SOURCE_BYTES = ([^;]+);/.exec(SRC);
  ok('定位到 BITMAP_L2_MAX_SOURCE_BYTES', !!srcMaxM);
  const srcMax = srcMaxM ? new Function('return ' + srcMaxM[1])() : 0;
  let canvasCtor = 0;
  class OffscreenCanvasMock {
    constructor() { canvasCtor++; }
    getContext() { return null; }
  }
  const capture = new Function('OffscreenCanvas', 'createImageBitmap', 'BITMAP_L2_MAX_SOURCE_BYTES',
    'return ({' + capM[0] + '})._bitmap_l2_capture;')(OffscreenCanvasMock, () => Promise.resolve(), srcMax);
  capture.call({
    _bitmap_l2_max_bytes: 0, _page_bitmap_l2: new Map([[0, { pm: {}, css_w: 1, dpr: 1 }]]),
    _bitmap_l2_bytes: 0, _bitmap_l2_pending: new Map(),
    _dr_renders_paused: () => false, _dr_flip_anim_timer: null,
    _in_mount_window: () => true, _bitmap_l2_memory_pressured: () => false,
    _bitmap_l2_encoding: 0,
  }, 0, { bitmap: { width: 8, height: 8 }, css_w: 100, dpr: 1, placeholder: false, seen: true });
  eq('L2=0：编码路径零调用（即使有残留条目也不建编码画布）', canvasCtor, 0);

  ok('L2=0：解码调用点被预算守卫短路',
    /if \(!is_placeholder && this\._bitmap_l2_max_bytes > 0\) \{[\s\S]{0,400}?await this\._bitmap_l2_restore\(/.test(SRC));
  let decodeCalls = 0;
  const resM = /async\s+_bitmap_l2_restore\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(SRC);
  const restore = new Function('createImageBitmap',
    'return ({' + resM[0] + '})._bitmap_l2_restore;')(() => { decodeCalls++; return Promise.resolve(null); });
  const hit = await restore.call({
    _bitmap_l2_max_bytes: 0, _bitmap_l2_lookup: () => null, _bitmap_l2_decoding: new Map(),
  }, 0, {}, 100, 1, 0, false);
  eq('L2=0：回访不解码、直接返回 false', decodeCalls + '/' + hit, '0/false');
}

/* ══════════ 2. 侧边栏缩略图高清被压回 1x ══════════ */
console.log('\n=== 2. 侧边栏缩略图倍率 ===');
const thumbMethod = extract_reader_method('_sidebar_thumb_dpr');
const hdMin = Number(/const SIDEBAR_THUMB_HD_MIN_DPR = (\d+);/.exec(SRC)[1]);
const hdMax = Number(/const SIDEBAR_THUMB_HD_MAX_DPR = (\d+);/.exec(SRC)[1]);
const makeThumb = (win) => new Function('window', 'SIDEBAR_THUMB_HD_MAX_DPR', 'SIDEBAR_THUMB_HD_MIN_DPR',
  'return ({' + thumbMethod + '})._sidebar_thumb_dpr;')(win, hdMax, hdMin);
const hdWin = {
  DRAW_CONFIG: { sidebarThumbHighRes: true },
  ResolutionController: { display_dpr: () => 3, calc_ui_dpr: () => 1 },
};
const thumb = makeThumb(hdWin);
eq('极低配置：高清档被压回 1x（即使设置里开着高清）', thumb.call({ _extreme_low_spec: true }), 1);
eq('对照：开关关闭时高清档仍按显示 DPR', thumb.call({ _extreme_low_spec: false }), 3);
const plainWin = { DRAW_CONFIG: {}, ResolutionController: { display_dpr: () => 2, calc_ui_dpr: () => 1 } };
eq('对照：未开高清时走 calc_ui_dpr', makeThumb(plainWin).call({ _extreme_low_spec: false }), 1);

/* ══════════ 3. 实验性纯文字直排不启用 ══════════ */
console.log('\n=== 3. 实验性纯文字直排 ===');
const enabledM = /enabled: \(\) => ([^,\n]+),/.exec(SRC);
ok('定位到 hybrid 的 enabled 闭包', !!enabledM);
const enabled = new Function('window',
  'return function () { return (' + enabledM[1] + '); };')({ __experimentalTextLayer: true });
eq('极低配置：即使设置打开也不启用纯文字直排', enabled.call({ _extreme_low_spec: true }), false);
eq('对照：开关关闭时按设置启用', enabled.call({ _extreme_low_spec: false }), true);

/* ══════════ 4. 设置保存 / 回放（config.json 读写） ══════════ */
console.log('\n=== 4. 设置保存 / 回放 ===');
const PANEL = fs.readFileSync('src/modules/settings/settings-panel.js', 'utf8');
const SET = fs.readFileSync('src/modules/settings/settings.js', 'utf8');
const INIT = fs.readFileSync('src/init.js', 'utf8');
const MAIN = fs.readFileSync('src/main.js', 'utf8');
const RS = fs.readFileSync('src-tauri/src/lib.rs', 'utf8');

ok('面板有 extremeLowSpecModeToggle', /id="extremeLowSpecModeToggle"/.test(PANEL));
ok('开关是原生 checkbox + switch',
  /type="checkbox" switch id="extremeLowSpecModeToggle"/.test(PANEL));
ok('标签与提示都带 i18n key',
  /data-i18n="settings\.extremeLowSpecMode"/.test(PANEL) &&
  /data-i18n="settings\.extremeLowSpecModeHint"/.test(PANEL));
ok('回显只认显式 true', /extremeLowSpecModeToggle\.checked = settings\.extremeLowSpecMode === true/.test(SET));
ok('切换落盘到同一键',
  /settings_save_all_local\(\{ extremeLowSpecMode: extremeLowSpecModeToggle\.checked \}\)/.test(SET));

// 写盘路径：执行真实的 main_save_settings_patch（底层唯一写盘实现）
const saveStart = MAIN.indexOf('async function main_save_settings_patch(');
ok('定位到 main_save_settings_patch', saveStart >= 0);
let saveFn = '';
if (saveStart >= 0) {
  let depth = 0;
  const from = MAIN.indexOf('{', saveStart);
  for (let i = from; i < MAIN.length; i++) {
    if (MAIN[i] === '{') depth++;
    else if (MAIN[i] === '}' && --depth === 0) { saveFn = MAIN.slice(saveStart, i + 1); break; }
  }
}
{
  const invokes = [], emits = [];
  const win = {
    __TAURI__: {
      core: { invoke: async (cmd, args) => { invokes.push([cmd, args]); } },
      event: { emit: async (name, payload) => { emits.push([name, payload]); } },
    },
  };
  const save = new Function('window', saveFn + '\nreturn main_save_settings_patch;')(win);
  const okSave = await save({ extremeLowSpecMode: true });
  eq('写盘：invoke settings_save_all 带 extremeLowSpecMode',
    JSON.stringify(invokes), JSON.stringify([['settings_save_all', { settings: { extremeLowSpecMode: true } }]]));
  eq('写盘：emit settings-changed 带同一 patch',
    JSON.stringify(emits), JSON.stringify([['settings-changed', { extremeLowSpecMode: true }]]));
  eq('写盘：返回 true', okSave, true);
}

// 读盘路径：真实写一个 config.json，读回后跑 init.js 的回放表达式
const replayM = /window\.__extremeLowSpecMode = (settings\.extremeLowSpecMode === true)/.exec(INIT);
ok('init.js 有极低配置的回放表达式', !!replayM);
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extreme-low-cfg-'));
  const file = path.join(dir, 'config.json');
  const replay = (cfg) => {
    fs.writeFileSync(file, JSON.stringify(cfg), 'utf8');
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Function('settings', 'return ' + replayM[1])(settings);
  };
  eq('config.json 写入 true → 回放为开', replay({ extremeLowSpecMode: true }), true);
  eq('config.json 写入 false → 回放为关', replay({ extremeLowSpecMode: false }), false);
  eq('config.json 缺键 → 回放为关（缺键兜底）', replay({ language: 'zh-CN' }), false);
  eq('config.json 非布尔 → 回放为关（只认 === true）', replay({ extremeLowSpecMode: 'true' }), false);
  fs.rmSync(dir, { recursive: true, force: true });
}

ok('init.js 同步全局镜像并作为第三参下发',
  /window\.__extremeLowSpecMode = settings\.extremeLowSpecMode === true/.test(INIT) &&
  /apply_perf_tier\?\.\(\s*window\.__renderPerfTier,\s*window\.__highMemoryMode,\s*window\.__extremeLowSpecMode\s*\)/.test(INIT));
ok('main.js 设置变更同步镜像并重放',
  /window\.__extremeLowSpecMode = settings\.extremeLowSpecMode === true/.test(MAIN) &&
  /apply_perf_tier\?\.\([\s\S]{0,120}?window\.__extremeLowSpecMode === true\s*\)/.test(MAIN));
ok('main.js 只在相关键变化时重放（含极低配置）',
  /settings\.highMemoryMode !== undefined \|\| settings\.renderPerfTier !== undefined\s*\|\| settings\.extremeLowSpecMode !== undefined/.test(MAIN));

/* ══════════ 5. Rust 默认值与校验 ══════════ */
console.log('\n=== 5. Rust 默认值 / 校验 ===');
const defaultsBody = /fn config_fetch_default\(\)[\s\S]*?\n\}/.exec(RS);
ok('定位到 config_fetch_default', !!defaultsBody);
ok('默认 extremeLowSpecMode=false（进 defaults 才吃类型校验）',
  /"extremeLowSpecMode"\s*:\s*false/.test(defaultsBody ? defaultsBody[0] : ''));
ok('renderPerfTier 默认仍是 balanced（档位表未变）',
  /"renderPerfTier"\s*:\s*"balanced"/.test(defaultsBody ? defaultsBody[0] : ''));

/* ══════════ 6. 9 个语言包 ══════════ */
console.log('\n=== 6. 9 个语言包 ===');
const locFiles = fs.readdirSync('src/locales').filter((f) => f.endsWith('.json'));
eq('语言包数量', locFiles.length, 9);
const missing = [];
for (const f of locFiles) {
  const j = JSON.parse(fs.readFileSync('src/locales/' + f, 'utf8'));
  const s = j.settings || {};
  for (const k of ['extremeLowSpecMode', 'extremeLowSpecModeHint']) {
    if (typeof s[k] !== 'string' || !s[k].trim()) missing.push(f + ':' + k);
  }
}
eq('全部语言包都带开关标签与提示', missing.join(','), '');

/* ══════════ 7. 非法档位 / 缺键兜底 ══════════ */
console.log('\n=== 7. 兜底 ===');
{
  const r = mkReader(true, 3);
  const got = apply.call(r, 'ultra', false, true);
  eq('非法档位回退 balanced，但极低覆盖仍生效', got + '/' + r._raster_max_dev_w, 'balanced/' + E.raster_max_dev_w);
  const r2 = mkReader(true, 3);
  apply.call(r2, undefined, false, false);
  eq('缺档位回退 balanced（开关关闭）', r2.render_perf_tier + '/' + r2._raster_max_dev_w,
    'balanced/' + T.balanced.raster_max_dev_w);
  const r3 = mkReader(true, 3);
  apply.call(r3, 'low', false, 'yes');   // 非布尔真值也必须按「关」处理
  eq('缺键/非布尔开关按关处理', r3._extreme_low_spec, false);
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail ? 1 : 0);
