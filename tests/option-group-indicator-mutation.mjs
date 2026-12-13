// 断言 option-group-indicator.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/option-group-indicator.mjs';
const PANEL = 'src/modules/settings/settings-panel.js';
const CSS = 'src/modules/settings/settings.css';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-ind-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src/modules/settings'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const ORIG = {};
for (const f of [PANEL, CSS]) {
  fs.copyFileSync(f, path.join(tmpDir, f));
  ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
}

const M = [
  {
    label: '深浅色组「深色」档位移规则被删（方块不动）',
    expect: '#themeModeGroup 每个取值都有指示器位移规则',
    file: CSS,
    from: `.sp-option-group#themeModeGroup[data-active="dark"]::before {
    transform: translateX(100%);
}
`,
    to: '',
  },
  {
    label: '深浅色组两档指向同一格（视觉上没切换）',
    expect: '#themeModeGroup 各档位移互不相同',
    file: CSS,
    from: `.sp-option-group#themeModeGroup[data-active="dark"]::before {
    transform: translateX(100%);
}`,
    to: `.sp-option-group#themeModeGroup[data-active="dark"]::before {
    transform: translateX(0);
}`,
  },
  {
    label: '两列组的列数写成 3（按钮被拉宽/换行）',
    expect: '#docReaderZoomGroup 按钮数与列数一致',
    file: CSS,
    from: `#docReaderZoomGroup {
    grid-template-columns: repeat(2, 1fr);
}`,
    to: `#docReaderZoomGroup {
    grid-template-columns: repeat(3, 1fr);
}`,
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
