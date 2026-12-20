// 断言 render-cancel.mjs 的守卫真能失败：删掉 noop catch 后必须变红。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/render-cancel.mjs';
const SRC = 'src/modules/pdf/render-worker-host.js';
const ORIG = fs.readFileSync(SRC, 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, path.dirname(SRC)), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
// harness 还会读阅读器源码：临时树里放一份拼接后的 document_reader.js。
fs.mkdirSync(path.join(tmpDir, 'src/modules/pdf'), { recursive: true });
fs.writeFileSync(path.join(tmpDir, 'src/modules/pdf/document_reader.js'), read_reader_source(), 'utf8');
// 宿主在临时树里被 import，它的依赖也必须存在（否则整份 harness 加载失败，
// 变异看起来「没抓到」，其实一条断言都没跑）。
fs.mkdirSync(path.join(tmpDir, 'src/modules/perf'), { recursive: true });
fs.copyFileSync('src/modules/perf/open-trace.js', path.join(tmpDir, 'src/modules/perf/open-trace.js'));
const dst = path.join(tmpDir, SRC);

const MUTATIONS = [
  {
    label: '删掉 promise 的 noop catch（取消未捕获）',
    expect: 'render() 返回的 promise 统一兜底',
    from: '        promise.catch(() => {});\n        return promise;',
    to: '        return promise;',
  },
];

let pass = 0, fail = 0;
for (const m of MUTATIONS) {
  const hits = ORIG.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  fs.writeFileSync(dst, ORIG.replace(m.from, m.to), 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  if (out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect))) {
    pass++; console.log('PASS  ' + m.label);
  } else {
    fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）\n' + out.slice(-600));
  }
  fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
