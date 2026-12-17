// 变异测试：逐条破坏「极低配置模式」的守卫，确认 tests/extreme-low-spec.mjs 真的会变红。
// ⚠️ 与仓库其它变异测试同规：只在 os.tmpdir() 的源码副本上 mutate/run/restore，
// 绝不写仓库源码（一次变异泄漏曾把 lib.rs 的默认值留了一整天）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TARGET = 'tests/extreme-low-spec.mjs';
const F = {
  constants: 'src/modules/pdf/reader/constants.js',
  perf: 'src/modules/pdf/reader/perf.js',
  sidebar: 'src/modules/pdf/reader/sidebar.js',
  cache: 'src/modules/pdf/reader/cache.js',
  render: 'src/modules/pdf/reader/render.js',
  reader: 'src/modules/pdf/document_reader.js',
  panel: 'src/modules/settings/settings-panel.js',
  settings: 'src/modules/settings/settings.js',
  init: 'src/init.js',
  main: 'src/main.js',
  rs: 'src-tauri/src/lib.rs',
  locale: 'src/locales/ja-JP.json',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'extreme-low-mut-'));
for (const d of ['src', 'src-tauri/src', 'tests']) {
  fs.cpSync(d, path.join(tmpDir, d), { recursive: true });
}

// 按行切开、各自转义、再用 \r?\n 拼回：仓库文件 CRLF/LF 混合，
// 直接把含真实换行的字符串丢进 RegExp 只会匹配裸 LF。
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
  ['参数表把 L2 预算开回来（极低档还做 PNG 编解码）',
    F.constants, (t) => t.replace('bitmap_l2_bytes: 0,', 'bitmap_l2_bytes: 1024 * 1024,'), /L2 预算为 0/],
  ['参数表把位图上限配得比 low 还大',
    F.constants, (t) => t.replace('raster_max_dev_w: 768,', 'raster_max_dev_w: 4096,'), /每个参数 ≤ low/],
  ['参数表漏一个键（与档位表参数集不一致）',
    F.constants, (t) => rep(t, '    sidebar_thumbnail_cache_max: 6,\n', ''), /参数集与档位表一致|全部/],
  ['覆盖时不强制关闭高内存模式（极低 + 高内存被放大）',
    F.perf, (t) => t.replace('this._high_memory_mode = this._extreme_low_spec ? false : highMemory === true;',
      'this._high_memory_mode = highMemory === true;'), /高内存被忽略|极低 \+ 高内存/],
  ['覆盖块整体不执行（开关打开也不生效）',
    F.perf, (t) => t.replace('if (this._extreme_low_spec) {', 'if (false) {'), /极低：全部/],
  ['_extreme_low_spec 恒为 false（开关读了不写）',
    F.perf, (t) => t.replace('this._extreme_low_spec = extremeLow === true;', 'this._extreme_low_spec = false;'),
    /_extreme_low_spec=true|极低：全部/],
  ['覆盖层不落实 L2=0（沿用档位的 L2 预算）',
    F.perf, (t) => t.replace('this._bitmap_l2_max_bytes = e.bitmap_l2_bytes;',
      'this._bitmap_l2_max_bytes = p.bitmap_l2_bytes;'), /全部 17 个字段 = EXTREME_LOW_SPEC|L2/],
  ['编码守卫被去掉（L2=0 仍建编码画布）',
    F.cache, (t) => t.replace('if (!(this._bitmap_l2_max_bytes > 0)) return;', ''), /编码路径零调用/],
  ['解码调用点去掉预算守卫（L2=0 仍进入解码）',
    F.render, (t) => t.replace('if (!is_placeholder && this._bitmap_l2_max_bytes > 0 &&', 'if (!is_placeholder &&'),
    /解码调用点被预算守卫短路/],
  ['画布池裁剪读档位表而不是实际生效上限（覆盖层被绕过）',
    F.perf, (t) => rep(rep(t, 'if (this._canvas_pool.length > this._canvas_pool_max) {',
      'if (this._canvas_pool.length > p.canvas_pool_max) {'),
    'this._canvas_pool.length = this._canvas_pool_max;', 'this._canvas_pool.length = p.canvas_pool_max;'), /画布池被裁到 1/],
  ['侧边栏高清不再让路（极低档仍按显示 DPR 栅格化）',
    F.sidebar, (t) => t.replace('if (this._extreme_low_spec === true) return 1;', ''), /高清档被压回 1x/],
  ['纯文字直排不再让路（极低档仍启用实验管线）',
    F.reader, (t) => t.replace(' && this._extreme_low_spec !== true', ''), /不启用纯文字直排/],
  ['设置面板没有开关按钮',
    F.panel, (t) => t.replace('id="extremeLowSpecModeToggle"', 'id="extremeLowSpecModeToggleX"'), /extremeLowSpecModeToggle/],
  ['回显把非 false 都当成开（缺键会被误判为开）',
    F.settings, (t) => t.replace('extremeLowSpecModeToggle.checked = settings.extremeLowSpecMode === true;',
      'extremeLowSpecModeToggle.checked = settings.extremeLowSpecMode !== false;'), /回显只认显式 true/],
  ['启动回放把非 false 都当成开',
    F.init, (t) => t.replace('window.__extremeLowSpecMode = settings.extremeLowSpecMode === true;',
      'window.__extremeLowSpecMode = settings.extremeLowSpecMode !== false;'), /回放表达式|config.json/],
  ['设置变更不再因极低配置键重放档位',
    F.main, (t) => t.replace(' || settings.extremeLowSpecMode !== undefined', ''), /只在相关键变化时重放/],
  ['Rust 默认值写成 true（新配置默认就开）',
    F.rs, (t) => t.replace('"extremeLowSpecMode": false', '"extremeLowSpecMode": true'), /默认 extremeLowSpecMode=false/],
  ['某个语言包缺提示文案',
    F.locale, (t) => t.replace('"extremeLowSpecModeHint":', '"extremeLowSpecModeHint_renamed":'),
    /全部语言包都带开关标签与提示/],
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
    (newFails > 0 ? '\n         -> ' + after.failed.slice(-newFails).join(' | ') : '\n         -> 守卫没有反应'));
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('');
console.log(bad ? bad + ' 个变异未被守卫捕获或未生效' : '全部 ' + MUTATIONS.length + ' 个变异均被守卫捕获');
process.exit(bad ? 1 : 0);
