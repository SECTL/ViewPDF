// 断言 option-group-a11y.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/option-group-a11y.mjs';
const SRC = 'src/modules/settings/settings.js';
const PANEL = 'src/modules/settings/settings-panel.js';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-a11y-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const ORIG = {};
for (const f of [SRC, PANEL]) {
  const dst = path.join(tmpDir, f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(f, dst);
  ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
}

const M = [
  {
    label: 'sync 时又写回 aria-pressed（点击后状态冲突）',
    expect: '按钮没有 aria-pressed（与 radio 语义冲突）',
    file: SRC,
    from: `                    b.removeAttribute('aria-pressed');`,
    to: `                    b.setAttribute('aria-pressed', on ? 'true' : 'false');`,
  },
  {
    label: '外观组写入退回 aria-pressed',
    expect: '_appearance_set_group 不写 aria-pressed',
    file: SRC,
    from: `            btn.classList.toggle('sp-active', on);
            // a11y 后这些按钮是 role=radio，选中态只能用 aria-checked；
            // 写 aria-pressed 会与它冲突（见 settings_init_a11y 注释）。
            btn.setAttribute('aria-checked', on ? 'true' : 'false');`,
    to: `            btn.classList.toggle('sp-active', on);
            btn.setAttribute('aria-pressed', on ? 'true' : 'false');`,
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const orig = ORIG[m.file];
  const hits = orig.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  const mutated = orig.replace(m.from, m.to);
  if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
  fs.writeFileSync(path.join(tmpDir, m.file), mutated, 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
  fs.writeFileSync(path.join(tmpDir, m.file), orig, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
