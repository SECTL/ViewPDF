// 变异测试：逐条破坏「开发者高压模式」的守卫，确认 tests/dev-high-pressure.mjs 真的会变红。
// ⚠️ 与仓库其它变异测试同规：只在 os.tmpdir() 的源码副本上 mutate/run/restore，
// 绝不写仓库源码（一次变异泄漏曾把 lib.rs 的默认值留了一整天）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TARGET = 'tests/dev-high-pressure.mjs';
const F = {
  rc: 'src/modules/canvas/resolution-controller.js',
  perf: 'src/modules/pdf/reader/perf.js',
  pagesDom: 'src/modules/pdf/reader/pages-dom.js',
  pagesRender: 'src/modules/pdf/reader/pages-render.js',
  panel: 'src/modules/settings/settings-panel.js',
  layout: 'src/modules/pdf/reader/layout.js',
  dev: 'src/modules/developer/developer-options.js',
  main: 'src/main.js',
  init: 'src/init.js',
  rs: 'src-tauri/src/lib.rs',
  locale: 'src/locales/ja-JP.json',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-high-pressure-mut-'));
for (const d of ['src', 'src-tauri/src', 'tests']) {
  fs.cpSync(d, path.join(tmpDir, d), { recursive: true });
}

// 仓库文件 CRLF/LF 混合：含换行的锚点按 \r?\n 匹配后统一写回。
const rep = (t, find, to) => {
  const re = new RegExp(find.split(/\r?\n/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\r?\\n'), 'g');
  return t.replace(re, to.split(/\r?\n/).map((s) => s.replace(/\$/g, '$$$$')).join('\r\n'));
};

const run = () => {
  let out = '', code = 0;
  try {
    out = execFileSync('node', [TARGET], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], cwd: tmpDir, timeout: 120000 });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
    code = typeof e.status === 'number' ? e.status : 1;
  }
  const failed = out.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
    .filter((l) => l.startsWith('FAIL')).map((l) => l.trim());
  return { failed, code, out };
};

const MUTATIONS = [
  // ── 系数本身 ────────────────────────────────────────────────
  ['系数恒为 1（高压模式完全无效）',
    F.rc, (t) => t.replace('return (this._developer_mode && this._dev_high_pressure)',
      'return false'), /两者都开：系数 = 4/],
  ['系数忽略开发者模式（只看高压开关）',
    F.rc, (t) => t.replace('this._developer_mode && this._dev_high_pressure',
      'this._dev_high_pressure'), /开发者模式关 \+ 高压开：系数仍 1/],
  ['系数忽略高压开关（只看开发者模式）',
    F.rc, (t) => t.replace('this._developer_mode && this._dev_high_pressure',
      'this._developer_mode'), /两者都开：系数 = 4/],
  ['回放不读 developerMode',
    F.rc, (t) => t.replace('this._developer_mode = settings.developerMode === true;',
      'this._developer_mode = this._developer_mode;'), /开发者模式再开：系数变化被报告/],
  ['回放不读 devHighPressureMode',
    F.rc, (t) => t.replace('this._dev_high_pressure = settings.devHighPressureMode === true;',
      'this._dev_high_pressure = false;'), /两者都开：系数 = 4/],
  ['启动回放不应用高压开关',
    F.rc, (t) => t.replace('        this.apply_dev_pressure(settings);\n', ''), /启动回放后系数 = 4/],

  // ── calc_* 的每个分支 ──────────────────────────────────────
  ['活动页分支不乘系数',
    F.rc, (t) => t.replace('return dpr * pressure;', 'return dpr;'), /瓦片\/页面 DPR 逐项 ×4/],
  ['邻页分支不乘系数',
    F.rc, (t) => t.replace('return Math.min(dpr, 2) * pressure;', 'return Math.min(dpr, 2);'),
    /瓦片\/页面 DPR 逐项 ×4/],
  ['离屏分支不乘系数',
    F.rc, (t) => t.replace('return ((scale || 1) > 3 ? 1 : dpr) * pressure;',
      'return (scale || 1) > 3 ? 1 : dpr;'), /瓦片\/页面 DPR 逐项 ×4/],
  ['静态倍率分支不乘系数',
    F.rc, (t) => t.replace('return this.static_dpr() * pressure;', 'return this.static_dpr();'),
    /动态关闭：瓦片 DPR 逐项 ×4/],
  ['内存压力分支不乘系数',
    F.rc, (t) => t.replace('if (pressure !== 1 && opts.memoryGuard && this.is_memory_pressured()) return pressure;', ''),
    /内存压力下 = 1 × 设备像素系数/],
  ['覆盖层不乘系数',
    F.rc, (t) => t.replace('if (pressure !== 1) dpr *= pressure;', 'if (false) dpr *= pressure;'),
    /覆盖层 DPR 逐项 ×4/],
  ['覆盖层软预算不乘系数',
    F.rc, (t) => t.replace('return this.MAX_OVERLAY_PIXELS * this.device_pixel_factor();',
      'return this.MAX_OVERLAY_PIXELS;'), /开启时软预算 ×4/],
  ['calc_ui_dpr 被误乘系数（缩略图不属于 8K 负载）',
    F.rc, (t) => t.replace('return Math.min(this.base_dpr() * (scale || 1), cap);',
      'return Math.min(this.base_dpr() * (scale || 1), cap) * this.device_pixel_factor();'),
    /calc_ui_dpr 不变/],
  ['display_dpr 被误乘系数（物理显示密度不是预算）',
    F.rc, (t) => t.replace('return window.devicePixelRatio || 1;',
      'return (window.devicePixelRatio || 1) * this.device_pixel_factor();'), /display_dpr 不变/],

  // ── CSS 布局几何不得被接入 ─────────────────────────────────
  ['页高被接入压力系数（CSS 几何发生变化）',
    F.pagesDom, (t) => t.replace('const h = Math.max(200, Math.round(base / aspect));',
      'const h = Math.max(200, Math.round(base / aspect * (window.ResolutionController?.device_pixel_factor?.() || 1)));'),
    /开启时每页落点（tops）与页高逐项相等/],
  ['页盒 CSS 高被接入压力系数',
    F.layout, (t) => t.replace('const safe_h = Math.max(200, Math.round(safe_w / aspect));',
      'const safe_h = Math.max(200, Math.round(safe_w / aspect * (window.ResolutionController?.device_pixel_factor?.() || 1)));'),
    /开启时页盒 CSS 尺寸逐项相等/],

  // ── 设备像素预算的每一项 ───────────────────────────────────
  ['预算块整体不执行（系数为 4 但档位字段不变）',
    F.perf, (t) => t.replace('if (pf !== 1) {', 'if (false) {'), /系数=4：设备像素字段 ×4/],
  ['位图宽上限不乘系数',
    F.perf, (t) => t.replace('this._raster_max_dev_w *= pf;', ''), /系数=4：设备像素字段 ×4/],
  ['运动期密度上限不乘系数',
    F.perf, (t) => t.replace('this._DR_MOTION_DPR_MAX *= pf;', ''), /系数=4：设备像素字段 ×4/],
  ['位图缓存预算不乘系数',
    F.perf, (t) => t.replace('this._bitmap_cache_max_bytes *= pf;', ''), /系数=4：设备像素字段 ×4/],
  ['L2 位图缓存预算不乘系数',
    F.perf, (t) => t.replace('this._bitmap_l2_max_bytes *= pf;', ''),
    /L2 实验开关开启：L2 预算 = 档位值 × 设备像素系数/],
  ['L2 位图缓存预算不乘系数（高内存 + 高压路径）',
    F.perf, (t) => t.replace('this._bitmap_l2_max_bytes *= pf;', ''), /高内存 \+ 高压：L2/],
  ['显示画布池字节预算不乘系数',
    F.perf, (t) => t.replace('this._display_canvas_pool_max_bytes *= pf;', ''), /系数=4：设备像素字段 ×4/],
  ['瓦片像素预算不乘系数',
    F.perf, (t) => t.replace('this._canvas_budget_bytes *= pf;', ''), /系数=4：设备像素字段 ×4/],

  // ── 预渲染 idle 批大小 ────────────────────────────────────
  ['预渲染不看 idle deadline（回到固定连做三页）',
    F.pagesRender, (t) => t.replace('performance.now() < (this._idle_batch_until || 0)', 'true'),
    /idle 预算耗尽时只预渲染一页/],
  ['聚合纹理预算不设上限',
    F.perf, (t) => t.replace('if (sum > cap) {', 'if (false) {'),
    /系数=4：设备像素字段 ×4/],
  ['聚合上限不读设置',
    F.perf, (t) => t.replace('cap_mb * 1024 * 1024', 'TEXTURE_BUDGET_CAP_BYTES'),
    /聚合上限可调/],
  ['Rust 默认值缺纹理预算',
    F.rs, (t) => t.replace('"gpuTextureBudgetMB": 1024,', ''),
    /默认值表含 gpuTextureBudgetMB/],
  ['下拉选项超出 Rust 校验范围',
    F.panel, (t) => t.replace('data-value="128">128MB', 'data-value="64">64MB'),
    /纹理上限下拉选项都在 Rust 校验范围内/],

  // ── 接线 ──────────────────────────────────────────────────
  ['主窗口设置变更不更新压力系数',
    F.main, (t) => t.replace('ResolutionController.apply_dev_pressure(settings)', 'false'),
    /main\.js 设置变更调用 apply_dev_pressure/],
  ['压力系数变化不重放渲染档位预算',
    F.main, (t) => t.replace('if (pressure_changed) {', 'if (false) {'),
    /main\.js 系数变化时重放渲染档位预算/],
  ['开发者页保存到错误的键',
    F.dev, (t) => t.replace('devHighPressureMode: toggle.checked', 'devHighPressureModeX: toggle.checked'),
    /高压开关保存同一键/],
  ['开发者页把缺键当成开启',
    F.dev, (t) => t.replace('s.devHighPressureMode === true', 's.devHighPressureMode !== false'),
    /高压开关默认只认显式 true/],

  // ── 实验性渲染开关（L2 位图缓存 / 批注预加载 / 画布冷备）────
  ['init.js 不写画布冷备镜像',
    F.init, (t) => t.replace('window.__devCanvasSpill = settings.devCanvasSpill === true;',
      'window.__devCanvasSpill = false;'), /init\.js 回放 devCanvasSpill/],
  ['main.js 把缺键当成开启',
    F.main, (t) => t.replace('window.__devAnnotationPreload = settings.devAnnotationPreload === true;',
      'window.__devAnnotationPreload = settings.devAnnotationPreload !== false;'),
    /main\.js settings-changed 同步 devAnnotationPreload/],
  ['main.js 实验开关变化不重放档位预算',
    F.main, (t) => t.replace('|| settings.devCanvasSpill !== undefined) {',
      '|| settings.devCanvasSpillX !== undefined) {'),
    /main\.js 任一实验开关变化时重放档位预算/],
  ['开发者页把实验开关的缺键当成开启',
    F.dev, (t) => t.replace('devL2BitmapCache: s.devL2BitmapCache === true,',
      'devL2BitmapCache: s.devL2BitmapCache !== false,'),
    /缺键时三个实验开关都关闭/],
  ['开发者页把实验开关保存到错误的键',
    F.dev, (t) => t.replace("key: 'devCanvasSpill'", "key: 'devCanvasSpillX'"),
    /三个开关分别保存到自己的 Rust 键/],
  ['实验开关没有「实验性」徽标',
    F.dev, (t) => t.replace("className: 'sp-exp-badge'", "className: 'sp-exp-badgeX'"),
    /每个开关各带一个「实验性」徽标/],
  ['徽标文案引用了不存在的 i18n 键',
    F.dev, (t) => t.replace("text: _tk('developer.experimental')", "text: _tk('developer.experimentalX')"),
    /徽标文案走 developer\.experimental/],

  // ── 默认值与语言包 ────────────────────────────────────────
  ['Rust 默认值写成 true（新配置默认就开）',
    F.rs, (t) => t.replace('"devHighPressureMode": false', '"devHighPressureMode": true'),
    /默认值表含 devHighPressureMode 且默认 false/],
  ['Rust 默认值把 L2 位图缓存写成 true',
    F.rs, (t) => t.replace('"devL2BitmapCache": false', '"devL2BitmapCache": true'),
    /默认值表含 devL2BitmapCache 且默认 false/],
  ['帧率模式默认值退回 adaptive',
    F.rs, (t) => t.replace('"frameRateMode": "high"', '"frameRateMode": "adaptive"'),
    /frameRateMode 默认值与 DRAW_CONFIG \/ OOBE 同为 high/],
  ['某个语言包缺高压说明',
    F.locale, (t) => t.replace('"highPressureModeHint":', '"highPressureModeHint_renamed":'),
    /9 个语言包都带高压开关标签与说明/],
  ['某个语言包缺画布冷备说明',
    F.locale, (t) => t.replace('"canvasSpillHint":', '"canvasSpillHint_renamed":'),
    /9 个语言包都带实验性开关的全部键/],

  // ── 单一来源 ──────────────────────────────────────────────
  ['别处散读 __devPressureFactor 全局',
    F.main, (t) => t + '\nconst __pressure_probe = window.__devPressureFactor;\n',
    /__devPressureFactor 只在控制器里定义/],

  // ── 纹理压力守卫 ─────────────────────────────────────────
  ['70% 以下也清理（每次都清）',
    F.perf, (t) => t.replace('        if (ratio < 0.7) return this._texture_pressure_level || 0;\n', ''),
    /占用 50%：不做任何清理/],
  ['90% 也不关缓存',
    F.perf, (t) => t.replace('if (ratio >= 0.9) this._apply_texture_pressure(2);',
      'if (ratio >= 1.5) this._apply_texture_pressure(2);'),
    /占用 95%：级别 2/],
  ['没有滞回（70% 以下就恢复）',
    F.perf, (t) => t.replace('if (ratio < 0.4) {', 'if (ratio < 0.7) {'),
    /50%：不恢复/],
  ['恢复次数没有上限（反复重建缓存）',
    F.perf, (t) => t.replace('if ((this._texture_pressure_restarts || 0) >= 3) {',
      'if ((this._texture_pressure_restarts || 0) >= 30) {'),
    /第 4 次不再恢复/],
  ['快速滑动时也刷新缓存',
    F.perf, (t) => t.replace(`        if (this._dr_renders_paused?.() === true) {
            this._texture_pressure_deferred = true;
            return this._texture_pressure_level || 0;
        }
`, ''),
    /滑动中不刷新缓存/],
  ['去掉节流（每次调用都清理）',
    F.perf, (t) => t.replace('if (!force && now - (this._texture_pressure_at || 0) < 500) {', 'if (false) {'),
    /节流窗口内不重复清理/],
];

const before = run();
let bad = 0;
for (const [label, file, mutate, expect] of MUTATIONS) {
  const full = path.join(tmpDir, file);
  const src = fs.readFileSync(full, 'utf8');
  const next = mutate(src);
  if (next === src) {
    console.log('SKIP  变异没生效（源码已变或模式失效）: ' + label);
    bad++;
    continue;
  }
  fs.writeFileSync(full, next, 'utf8');
  const after = run();
  fs.copyFileSync(path.join(process.cwd(), file), full);   // 从仓库原件恢复副本
  const newFails = after.failed.length - before.failed.length;
  const caught = newFails > 0 && expect.test(after.out);
  if (!caught) bad++;
  console.log((caught ? 'CAUGHT ' : 'MISSED ') + label +
    (newFails > 0 ? '\n         -> ' + after.failed.slice(-newFails).slice(0, 2).join(' | ') : '\n         -> 守卫没有反应'));
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('');
console.log(bad ? bad + ' 个变异未被守卫捕获或未生效' : '全部 ' + MUTATIONS.length + ' 个变异均被守卫捕获');
process.exit(bad ? 1 : 0);
