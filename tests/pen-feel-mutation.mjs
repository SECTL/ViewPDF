// 变异测试：逐条破坏「真实笔感」的守卫，确认 tests/pen-feel.mjs 真的会变红。
// ⚠️ 与仓库其它变异测试同规：只在 os.tmpdir() 的源码副本上 mutate/run/restore，
// 绝不写仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TARGET = 'tests/pen-feel.mjs';
const F = {
  feel: 'src/modules/canvas/pen-feel.js',
  bd: 'src/modules/canvas/batch-draw.js',
  html: 'src/index.html',
  input: 'src/modules/pdf/reader/input.js',
  init: 'src/init.js',
  rs: 'src-tauri/src/lib.rs',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pen-feel-mut-'));
for (const d of ['src', 'src-tauri/src', 'tests']) {
  fs.cpSync(d, path.join(tmpDir, d), { recursive: true });
}

const rep = (t, find, to) => {
  const re = new RegExp(find.split(/\r?\n/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\r?\\n'), 'g');
  return t.replace(re, to.split(/\r?\n/).map((s) => s.replace(/\$/g, '$$$$')).join('\r\n'));
};

const run = () => {
  let out = '';
  try {
    out = execFileSync('node', [TARGET], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], cwd: tmpDir, timeout: 120000 });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
  }
  const failed = out.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
    .filter((l) => l.startsWith('FAIL')).map((l) => l.trim());
  return { failed, out };
};

const MUTATIONS = [
  ['压力不再产生宽度差',
    F.feel, (t) => t.replace('PRESSURE_MIN: 0.72', 'PRESSURE_MIN: 1.0'),
    /最轻 = 下限/],
  ['收笔不收缩',
    F.feel, (t) => t.replace('EXIT_MIN: 0.15', 'EXIT_MIN: 1'),
    /最后一段 = 10 × 收笔下限/],
  ['pen-feel 在 batch-draw 之后加载',
    F.html, (t) => rep(t,
      "import('./modules/canvas/pen-feel.js'),\n                    import('./modules/canvas/batch-draw.js'),",
      "import('./modules/canvas/batch-draw.js'),\n                    import('./modules/canvas/pen-feel.js'),"),
    /index\.html 在 batch-draw 之前加载 pen-feel/],
  ['阅读器不传压力',
    F.input, (t) => rep(t, 'this.cached_draw_color, this.cached_draw_line_width, np',
      'this.cached_draw_color, this.cached_draw_line_width'),
    /阅读器把（插值后的）压力传给命令/],
  ['Rust 默认值写成开启',
    F.rs, (t) => t.replace('"penRealFeelEnabled": false', '"penRealFeelEnabled": true'),
    /Rust 默认值含 penRealFeelEnabled=false/],
  ['收笔包络晚于 storedWidths 接管',
    F.input, (t) => t.replace('this.batch_draw.batch_draw_apply_real_feel_tail?.(tail_pause);', ''),
    /阅读器在接管 storedWidths 之前应用收笔包络/],
  ['真实笔感仍叠加 limited 尾部重算',
    F.input, (t) => t.replace(" && !this.batch_draw._realFeelState", ''),
    /真实笔感开启时不叠 limited 尾部重算/],
  ['尾部停顿仍强制收尾',
    F.feel, (t) => t.replace('if (opts.paused === true) return widths;', ''),
    /尾部停顿不强收/],
  ['启动不回放真实笔感',
    F.init, (t) => t.replace('window.DRAW_CONFIG.penRealFeelEnabled = settings.penRealFeelEnabled === true;', ''),
    /启动时回放真实笔感设置/],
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
  fs.copyFileSync(path.join(process.cwd(), file), full);
  const newFails = after.failed.length - before.failed.length;
  const caught = newFails > 0 && expect.test(after.out);
  if (!caught) bad++;
  console.log((caught ? 'CAUGHT ' : 'MISSED ') + label +
    (newFails > 0 ? '\n         -> ' + after.failed.slice(-newFails).slice(0, 2).join(' | ')
      : '\n         -> 守卫没有反应'));
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('');
console.log(bad ? bad + ' 个变异未被守卫捕获或未生效' : '全部 ' + MUTATIONS.length + ' 个变异均被守卫捕获');
process.exit(bad ? 1 : 0);
