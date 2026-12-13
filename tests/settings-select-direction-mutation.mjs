// 断言 settings-select-direction.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/settings-select-direction.mjs';
const SETTINGS = 'src/modules/settings/settings.js';
const ORIG = fs.readFileSync(SETTINGS, 'utf8').replace(/\r\n/g, '\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sel-dir-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src/modules/settings'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const dst = path.join(tmpDir, SETTINGS);
fs.copyFileSync(SETTINGS, dst);

const M = [
  {
    label: '下方不够时不再滚动，直接上翻',
    expect: '触发项被滚到视口中部',
    from: `                        if (inPanel && window.innerHeight - rect.bottom < needed) {
                            selected.scrollIntoView?.({ block: 'center' });
                            rect = selected.getBoundingClientRect();
                        }`,
    to: ``,
  },
  {
    label: '永远向下（放不下就伸出窗口）',
    expect: '带上翻类',
    from: `const showUp = !inPanel && spaceBelow < needed && spaceAbove > spaceBelow;`,
    to: `const showUp = false;`,
  },
  {
    label: '不再用 max-height 封顶',
    expect: 'max-height 封顶到下方空间',
    from: `opts.style.maxHeight = Math.max(96, (showUp ? spaceAbove : spaceBelow) - 8) + 'px';`,
    to: ``,
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const hits = ORIG.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  fs.writeFileSync(dst, ORIG.replace(m.from, m.to), 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
  fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
