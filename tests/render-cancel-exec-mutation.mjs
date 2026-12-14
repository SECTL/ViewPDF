// 证明 render-cancel-exec.mjs 的 guards 真能失败：逐条改坏源码后必须变红。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/render-cancel-exec.mjs';
const DR = 'src/modules/pdf/document_reader.js';
const RW = 'src/modules/pdf/render-worker.js';
const ORIG_DR = read_reader_source();
const ORIG_RW = fs.readFileSync(RW, 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-exec-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
for (const f of [DR, RW]) fs.mkdirSync(path.join(tmpDir, path.dirname(f)), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));

const MUTATIONS = [
  {
    label: '删掉整页主线程 task promise 的 noop catch',
    file: DR, expect: '整页主线程 render：task promise 创建即挂 noop catch',
    from: 'const task_promise = render_task.promise;\n                    task_promise.catch(() => {});',
    to: 'const task_promise = render_task.promise;',
  },
  {
    label: '整页主线程 await 的不是被兜底的 promise',
    file: DR, expect: '整页主线程 render：await 的就是被兜底的 promise',
    from: 'await task_promise;\n                    page_data.pdf_render_task = null;',
    to: 'await render_task.promise;\n                    page_data.pdf_render_task = null;',
  },
  {
    label: '删掉缩略图 task promise 的 noop catch',
    file: DR, expect: '缩略图 render：task promise 创建即挂 noop catch',
    from: 'const thumb_promise = task.promise;\n            thumb_promise.catch(() => {});',
    to: 'const thumb_promise = task.promise;',
  },
  {
    label: '缩略图 await 的不是被兜底的 promise',
    file: DR, expect: '缩略图 render：await 的就是被兜底的 promise',
    from: 'thumb_promise.catch(() => {});\n            await thumb_promise;',
    to: 'thumb_promise.catch(() => {});\n            await task.promise;',
  },
  {
    label: '删掉渲染线程 task promise 的 noop catch',
    file: RW, expect: '渲染线程 render：task promise 创建即挂 noop catch',
    from: 'const task_promise = task.promise;\n                    task_promise.catch(() => {});',
    to: 'const task_promise = task.promise;',
  },
  {
    label: '渲染线程 await 的不是被兜底的 promise',
    file: RW, expect: '渲染线程 render：await 的就是被兜底的 promise',
    from: 'task_promise.catch(() => {});\n                    render_tasks.set(req, task);\n                    await task_promise;',
    to: 'task_promise.catch(() => {});\n                    render_tasks.set(req, task);\n                    await task.promise;',
  },
  {
    label: 'force 取消不再按同源 task promise 兜底',
    file: DR, expect: 'force 取消按同源 task promise 兜底',
    from: 'try { cancelled_task_promise?.catch(() => {}); } catch (_) {}\n                try { prev_render_promise?.catch(() => {}); } catch (_) {}',
    to: 'try { prev_render_promise?.catch(() => {}); } catch (_) {}',
  },
  {
    label: '卸载取消不再按同源 task promise 兜底',
    file: DR, expect: '卸载取消按同源 task promise 兜底',
    from: 'try { cancelled_task_promise?.catch(() => {}); } catch (_) {}\n            try { page_data.pdf_render_promise?.catch(() => {}); } catch (_) {}',
    to: 'try { page_data.pdf_render_promise?.catch(() => {}); } catch (_) {}',
  },
];

let pass = 0, fail = 0;
for (const m of MUTATIONS) {
  const orig = m.file === DR ? ORIG_DR : ORIG_RW;
  const hits = orig.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  fs.writeFileSync(path.join(tmpDir, DR), m.file === DR ? orig.replace(m.from, m.to) : ORIG_DR);
  fs.writeFileSync(path.join(tmpDir, RW), m.file === RW ? orig.replace(m.from, m.to) : ORIG_RW);
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  if (out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect))) {
    pass++; console.log('PASS  ' + m.label);
  } else {
    fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）\n' + out.slice(-600));
  }
}
fs.writeFileSync(path.join(tmpDir, DR), ORIG_DR);
fs.writeFileSync(path.join(tmpDir, RW), ORIG_RW);
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
