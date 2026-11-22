// pdf.js 扫描页解码资源（WASM）守卫。
//
// 真机症状：部分扫描版 PDF 打开后白屏，页面只剩极少量文字。根因是 pdf.js 6 的
// JBIG2/JPEG2000 解码器走 WASM，而 getDocument 没传 wasmUrl、仓库也没有 wasm/ 资源：
// pdf.js 静默跳过图像 XObject（"ignoring XObject: Jbig2Error"），页面自然全白。
//
// 静态守卫（getDocument 参数、CSP、资源清单）+ 执行式守卫（HTTP 取资源并编译 WASM）。
// 注释先剥离：源码里的说明文字会重复标识符，不剥离会出现「删掉代码仍然 PASS」。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const PDF_DIR = path.join(SRC, 'modules', 'pdf');
const WASM_DIR = path.join(PDF_DIR, 'wasm');

let pass = 0, fail = 0;
const ok = (label, cond) => {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; console.log('FAIL  ' + label); }
};

function stripComments(s) {
  return s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}
const readSrc = (rel) => stripComments(fs.readFileSync(path.join(SRC, rel), 'utf8'));

// ===== 1. getDocument 参数：4 处加载全部带 wasmUrl =====
const main = readSrc('main.js');
const blocks = [...main.matchAll(/pdfjsLib\.getDocument\(\{([\s\S]*?)\}\)\.promise/g)].map(m => m[1]);
ok('主线程 getDocument 恰好 3 处（Word / 首次导入 / 后台重载）', blocks.length === 3);
ok('主线程每处都配置 wasmUrl（扫描页解码器）',
  blocks.length === 3 && blocks.every(b => /wasmUrl:\s*PDFJS_ASSETS_BASE\s*\+\s*'wasm\/'/.test(b)));

const worker = readSrc('modules/pdf/render-worker.js');
const baseOpts = worker.match(/const BASE_OPTIONS\s*=\s*\{([\s\S]*?)\n\};/)?.[1] || '';
ok('渲染线程 BASE_OPTIONS 配置 wasmUrl（与主线程指向同一目录）',
  /wasmUrl:\s*new URL\('\.\/wasm\/',\s*import\.meta\.url\)\.href/.test(baseOpts));

// ===== 2. CSP：WebAssembly.instantiate 需要 wasm-unsafe-eval =====
const confRaw = fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8');
const conf = JSON.parse(confRaw);
ok('CSP script-src 允许 wasm-unsafe-eval', /'wasm-unsafe-eval'/.test(conf.app?.security?.csp || ''));

// ===== 3. 资源清单 + WASM 魔数 =====
const expected = [
  'jbig2.wasm', 'jbig2_nowasm_fallback.js',
  'openjpeg.wasm', 'openjpeg_nowasm_fallback.js',
  'qcms_bg.wasm', 'quickjs-eval.js', 'quickjs-eval.wasm',
];
ok('wasm/ 资源目录存在', fs.existsSync(WASM_DIR) && fs.statSync(WASM_DIR).isDirectory());
for (const f of expected) {
  const p = path.join(WASM_DIR, f);
  ok(`资源存在且非空: wasm/${f}`, fs.existsSync(p) && fs.statSync(p).size > 100);
}
for (const f of expected.filter(x => x.endsWith('.wasm'))) {
  const head = fs.readFileSync(path.join(WASM_DIR, f)).subarray(0, 4);
  ok(`WASM 魔数正确: ${f}`, head[0] === 0x00 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d);
}
ok('jbig2 纯 JS 兜底可解析（export default）',
  /export\s+default|makeJbig2|jbig2/.test(fs.readFileSync(path.join(WASM_DIR, 'jbig2_nowasm_fallback.js'), 'utf8')));

// ===== 4. 执行式：经 HTTP 取资源（复刻 WebView 的 fetch 路径）并编译 =====
const types = { '.js': 'text/javascript', '.wasm': 'application/wasm' };
const server = http.createServer((req, res) => {
  const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  const target = path.join(ROOT, rel);
  try {
    const body = fs.readFileSync(target);
    res.writeHead(200, { 'Content-Type': types[path.extname(target)] || 'application/octet-stream' });
    res.end(body);
  } catch { res.writeHead(404); res.end('not found'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}/src/modules/pdf/`;
try {
  for (const f of expected.filter(x => x.endsWith('.wasm'))) {
    try {
      const r = await fetch(origin + 'wasm/' + f);
      const buf = await r.arrayBuffer();
      ok(`HTTP 可读取: wasm/${f}`, r.ok && buf.byteLength > 100);
      await WebAssembly.compile(buf);
      ok(`WASM 可编译: ${f}`, true);
    } catch (e) {
      ok(`WASM 可编译: ${f}`, false);
      console.log('       ' + e.message);
    }
  }
  // 资源基址推导必须与 getDocument 的 wasmUrl 拼接结果一致
  ok('assets base + wasm/ + jbig2.wasm 命中真实文件',
    fs.existsSync(path.join(PDF_DIR, 'wasm', 'jbig2.wasm')) &&
    (await fetch(origin + 'wasm/jbig2.wasm')).status === 200);
} finally {
  // fetch 的 keep-alive 连接若仍在关闭，紧跟着 process.exit 会触发 libuv 断言
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;
