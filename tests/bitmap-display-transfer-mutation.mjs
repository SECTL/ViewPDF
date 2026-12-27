// 变异测试：逐条破坏「零拷贝显示」的守卫，确认 tests/bitmap-display-transfer.mjs 真的会变红。
// ⚠️ 与仓库其它变异测试同规：只在 os.tmpdir() 的源码副本上 mutate/run/restore，
// 绝不写仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TARGET = 'tests/bitmap-display-transfer.mjs';
const F = { render: 'src/modules/pdf/reader/render.js' };

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitmap-display-mut-'));
for (const d of ['src', 'tests']) {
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
  ['transfer 不真正交付位图',
    F.render, (t) => t.replace('ctx.transferFromImageBitmap(bitmap);', ''),
    /位图被画布接管/],
  ['转移后不让出 2D 画布（同页两份整页纹理）',
    F.render, (t) => t.replace('if (cv && (cv.width || cv.height)) { cv.width = 0; cv.height = 0; }', ''),
    /2D 画布让出 backing store（宽）/],
  ['清除不复位 active 标志',
    F.render,
    // 锚点必须带上下文唯一定位 _dr_clear_display_bitmap：裸串
    // `page_data._dr_bmp_active = false;` 在 render.js 出现 3 次
    // （_dr_recover_lost_canvas / _dr_transfer_to_display 失败路径 / 清除），
    // replace 只打第一处会落进恢复函数，守卫（清除后标志复位）测不到 → MISSED。
    (t) => t.replace('if (!page_data) return;\n        page_data._dr_bmp_active = false;',
      'if (!page_data) return;'),
    /标志复位/],
  ['不支持 bitmaprenderer 时仍保留画布',
    F.render, (t) => t.replace("if (!ctx || typeof ctx.transferFromImageBitmap !== 'function') return null;", ''),
    /不建位图画布/],
  // 2026-12-27 现场根因守卫：transfer 必须把画布属性同步为位图真实尺寸。
  // 删掉同步块 → clear 后再 transfer 属性仍是 0 → 成图判定永判「无内容」
  // （用例 5 与测试 1 的成图判定断言变红）。
  ['transfer 不同步画布属性为位图尺寸（clear 后属性留 0）',
    F.render,
    (t) => t.replace('            if (c.width !== bmp_w || c.height !== bmp_h) {\n'
        + '                c.width = bmp_w;\n                c.height = bmp_h;\n            }\n', ''),
    /再转移恢复属性宽为位图宽/],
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
