// 变异测试：逐条破坏 worker-module-graph.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码（变异泄漏的代价见 AGENTS.md）。
//
// 每条变异对应一种真实断裂方式：拆分文件后相对路径没跟着改（真机事故）、
// worker 地址退回页面相对字符串、资源目录拼错、大小写只在 Windows 上"存在"、
// 说明符指向目录/HTML、入口链被删掉、worker 入口语法错误。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const PROBE = 'tests/worker-module-graph.mjs';
const ROOT = process.cwd();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-graph-mut-'));
fs.cpSync(path.join(ROOT, 'src/modules/pdf'), path.join(tmpDir, 'src/modules/pdf'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'src/index.html'), path.join(tmpDir, 'src/index.html'));

const read = (f) => fs.readFileSync(path.join(tmpDir, f), 'utf8');
const write = (f, s) => fs.writeFileSync(path.join(tmpDir, f), s, 'utf8');
const reset = (f) => fs.copyFileSync(path.join(ROOT, f), path.join(tmpDir, f));

const RH = 'src/modules/pdf/reader/render-hosts.js';
const RWH = 'src/modules/pdf/render-worker-host.js';
const MWH = 'src/modules/pdf/maintenance-worker-host.js';
const RW = 'src/modules/pdf/render-worker.js';

const M = [
  {
    label: '拆分后渲染宿主相对路径退回同目录（真机事故）',
    file: RH, expect: 'missing-module',
    from: "import('../render-worker-host.js')", to: "import('./render-worker-host.js')",
  },
  {
    label: '拆分后维护宿主相对路径退回同目录（真机事故）',
    file: RH, expect: 'missing-module',
    from: "import('../maintenance-worker-host.js')", to: "import('./maintenance-worker-host.js')",
  },
  {
    label: '拆分后 document_loader 相对路径退回同目录',
    file: RH, expect: 'missing-module',
    from: "import('../document_loader.js')", to: "import('./document_loader.js')",
  },
  {
    label: '入口链不再接到渲染宿主（只删连接，目标仍存在）',
    file: RH, expect: 'host-chain',
    from: "import('../render-worker-host.js')", to: "import('../document_loader.js')",
  },
  {
    label: '渲染 worker 地址改回页面相对字符串',
    file: RWH, expect: 'worker-not-url',
    from: "new Worker(new URL('./render-worker.js', import.meta.url), { type: 'module' })",
    to: "new Worker('modules/pdf/render-worker.js', { type: 'module' })",
  },
  {
    label: '维护 worker 地址改回页面相对字符串',
    file: MWH, expect: 'worker-not-url',
    from: "new Worker(new URL('./maintenance-worker.js', import.meta.url), { type: 'module' })",
    to: "new Worker('modules/pdf/maintenance-worker.js', { type: 'module' })",
  },
  {
    label: 'worker 地址基准不是 import.meta.url',
    file: RWH, expect: 'worker-not-url',
    from: "new URL('./render-worker.js', import.meta.url)", to: "new URL('./render-worker.js', location.href)",
  },
  {
    label: 'pdf.js 解析 worker 路径拼错',
    file: RW, expect: 'resource-url-target',
    from: "new URL('./pdf.worker.min.mjs', import.meta.url)", to: "new URL('./pdf.worker.min.js', import.meta.url)",
  },
  {
    label: 'wasm 资源目录拼错',
    file: RW, expect: 'resource-url-target',
    from: "new URL('./wasm/', import.meta.url)", to: "new URL('./wasmm/', import.meta.url)",
  },
  {
    label: 'pdf.min.mjs 文件名写错',
    file: RW, expect: 'missing-module',
    from: "from './pdf.min.mjs'", to: "from './pdf.min.js'",
  },
  {
    label: '裸说明符（浏览器没有解析器）',
    file: RW, expect: 'bare-specifier',
    from: "from './pdf.min.mjs'", to: "from 'pdf.min.mjs'",
  },
  {
    label: '说明符指向目录而不是文件',
    file: RW, expect: 'not-a-file',
    from: "from './pdf.min.mjs'", to: "from './wasm'",
  },
  {
    label: 'worker 入口语法错误',
    file: RW, expect: 'syntax-error',
    fn: (t) => fs.appendFileSync(path.join(t, RW), '\nconst = ;\n'),
  },
  {
    label: '宿主模块语法错误',
    file: RWH, expect: 'syntax-error',
    fn: (t) => fs.appendFileSync(path.join(t, RWH), '\nfunction (\n'),
  },
  {
    label: '大小写不一致（Windows 上存在，打包/服务器上 404）',
    file: RH, expect: 'case-mismatch',
    from: "import('../render-worker-host.js')", to: "import('../Render-worker-host.js')",
  },
  {
    label: '说明符指向 HTML 而不是 JS',
    file: RH, expect: 'not-js',
    from: "import('../render-worker-host.js')", to: "import('../../../index.html')",
  },
  {
    label: '模块内容是 HTML（404 兜底页）',
    file: RH, expect: 'html-module',
    fn: (t) => {
      fs.writeFileSync(path.join(t, 'src/modules/pdf/reader/fake-module.js'), '<!DOCTYPE html><html></html>\n', 'utf8');
      const src = read(RH);
      write(RH, src.replace("import('../render-worker-host.js')", "import('./fake-module.js')"));
    },
  },
  {
    label: '删掉 pdf.js workerSrc 设置',
    file: RW, expect: 'worker-src',
    from: "pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;\n", to: '',
  },
  {
    label: '删掉 pdf.min.mjs 的静态导入',
    file: RW, expect: 'pdfjs-import',
    from: "import * as pdfjsLib from './pdf.min.mjs';\n", to: '',
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  if (m.fn) {
    m.fn(tmpDir);
  } else {
    const src = read(m.file);
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    write(m.file, src.replace(m.from, m.to));
  }

  let out = '';
  try {
    out = execFileSync(process.execPath, [path.join(ROOT, PROBE), tmpDir], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes('[' + m.expect + ']'));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）\n' + out); }

  if (m.fn) {
    reset(m.file);
    fs.rmSync(path.join(tmpDir, 'src/modules/pdf/reader/fake-module.js'), { force: true });
  } else {
    reset(m.file);
  }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
