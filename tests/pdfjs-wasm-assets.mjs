// pdf.js 随包资源的完整性与接线守卫。
//
// 真机症状（发生过两次）：
//   1. JBIG2/JPEG2000 解码器走 WASM，没有 wasm/ 资源时 pdf.js 静默跳过图像 XObject
//      （"ignoring XObject: Jbig2Error"），扫描页整页白屏，控制台没有可见错误。
//   2. CMaps / standard_fonts / iccs 任一缺失时，文字、标准字体、CMYK 颜色会悄悄
//      错掉——同样不抛异常，只在渲染结果里体现。
//
// 因此这里不只检查「文件存在」：tests/pdfjs-assets-manifest.json 记录了当前
// pdf.js 版本随包发布的**每一个**资源文件的 SHA-256。升级 pdf.js 时必须整组
// 替换并重新生成清单，缺一个、旧一个、多一个都会红。再加执行式守卫：经 HTTP
// 取资源并真正编译 WASM；getDocument 的 4 处 wiring 逐个核对；注释先剥离，避免
// 「删掉代码但注释里还写着标识符」的假绿。

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const PDF_DIR = path.join(SRC, 'modules', 'pdf');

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

// ===== 1. 版本声明：两个 build 必须是同一版本，且与清单一致 =====
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'tests', 'pdfjs-assets-manifest.json'), 'utf8'));
const pdfMin = fs.readFileSync(path.join(PDF_DIR, 'pdf.min.mjs'), 'utf8');
const pdfWorker = fs.readFileSync(path.join(PDF_DIR, 'pdf.worker.min.mjs'), 'utf8');
for (const [name, src] of [['pdf.min.mjs', pdfMin], ['pdf.worker.min.mjs', pdfWorker]]) {
  ok(`${name} 版本 = ${manifest.version}`,
    src.includes(`pdfjsVersion = ${manifest.version}`));
  ok(`${name} build hash = ${manifest.build}`,
    src.includes(`pdfjsBuild = ${manifest.build}`));
}
// pdf.js 主包与解析 worker 靠 API version 字符串握手，任何一个落后都会
// 抛 "API version does not match" 并让所有文档打不开。
ok('主包与 worker 的 API version 字符串一致',
  pdfMin.includes(`apiVersion:"${manifest.version}"`) &&
  pdfWorker.includes(`"${manifest.version}"`));

// ===== 2. 资源清单：每个文件都在、内容逐字节一致、目录没有多余文件 =====
const ASSET_DIRS = ['wasm', 'cmaps', 'standard_fonts', 'iccs', 'image_decoders'];
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const expectedNames = Object.keys(manifest.files).sort();
ok('清单登记了资源（不是空清单）', expectedNames.length > 100);
for (const name of expectedNames) {
  const p = path.join(PDF_DIR, name);
  ok(`资源存在且与 pdf.js ${manifest.version} 一致: ${name}`,
    fs.existsSync(p) && fs.statSync(p).size > 0 && sha256(p) === manifest.files[name]);
}
for (const d of ASSET_DIRS) {
  const dir = path.join(PDF_DIR, d);
  const actual = fs.existsSync(dir) ? fs.readdirSync(dir).sort().map(f => `${d}/${f}`) : [];
  const want = expectedNames.filter(n => n.startsWith(d + '/'));
  ok(`资源目录内容完全匹配清单: ${d}/ (${want.length} 个文件)`,
    want.length > 0 && JSON.stringify(actual) === JSON.stringify(want));
}

// WASM 魔数（内容已由清单保证，这里再防「清单本身被改坏」）
for (const name of expectedNames.filter(n => n.endsWith('.wasm'))) {
  const head = fs.readFileSync(path.join(PDF_DIR, name)).subarray(0, 4);
  ok(`WASM 魔数正确: ${name}`,
    head[0] === 0x00 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d);
}

// ===== 3. CSP：WebAssembly.instantiate 需要 wasm-unsafe-eval =====
const confRaw = fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8');
const conf = JSON.parse(confRaw);
ok('CSP script-src 允许 wasm-unsafe-eval', /'wasm-unsafe-eval'/.test(conf.app?.security?.csp || ''));

// ===== 4. getDocument 的 4 处接线：每个加载点都要带齐全部资源 URL =====
const main = readSrc('main.js');
const blocks = [...main.matchAll(/pdfjsLib\.getDocument\(\{([\s\S]*?)\}\)\.promise/g)].map(m => m[1]);
ok('主线程 getDocument 恰好 3 处（Word / 首次导入 / 后台重载）', blocks.length === 3);
const URL_OPTS = [
  ['standardFontDataUrl', 'standard_fonts'],
  ['cMapUrl', 'cmaps'],
  ['wasmUrl', 'wasm'],
  ['iccUrl', 'iccs'],
];
const wired = (b) => URL_OPTS.every(([k, dir]) =>
  new RegExp(`${k}:\\s*PDFJS_ASSETS_BASE\\s*\\+\\s*'${dir}\\/'`).test(b))
  && /cMapPacked:\s*true/.test(b);
ok('主线程每处都带齐 standard_fonts / cmaps / wasm / iccs 四个资源 URL',
  blocks.length === 3 && blocks.every(wired));

const worker = readSrc('modules/pdf/render-worker.js');
const baseOpts = worker.match(/const BASE_OPTIONS\s*=\s*\{([\s\S]*?)\n\};/)?.[1] || '';
const workerWired = URL_OPTS.every(([k, dir]) =>
  new RegExp(`${k}:\\s*new URL\\('\\.\\/${dir}\\/',\\s*import\\.meta\\.url\\)\\.href`).test(baseOpts))
  && /cMapPacked:\s*true/.test(baseOpts);
ok('渲染线程 BASE_OPTIONS 带齐四个资源 URL（与主线程指向同一目录）', workerWired);
ok('渲染线程显式 useWorkerFetch: true（无 document 时默认路径会抛错并静默回退）',
  /useWorkerFetch:\s*true/.test(baseOpts));
ok('资源基址由模块自身 URL 推导（文档子路径下仍指向 modules/pdf/）',
  /new URL\('\.\/',\s*import\.meta\.url\)\.href/.test(readSrc('modules/pdf/document_loader.js')));

// ===== 5. 执行式：经 HTTP 取资源（复刻 WebView 的 fetch 路径）并编译 =====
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
  for (const name of expectedNames.filter(n => n.endsWith('.wasm'))) {
    try {
      const r = await fetch(origin + name);
      const buf = await r.arrayBuffer();
      ok(`HTTP 可读取: ${name}`, r.ok && buf.byteLength > 100);
      await WebAssembly.compile(buf);
      ok(`WASM 可编译: ${name}`, true);
    } catch (e) {
      ok(`WASM 可编译: ${name}`, false);
      console.log('       ' + e.message);
    }
  }
  ok('assets base + wasm/ + jbig2.wasm 命中真实文件',
    (await fetch(origin + 'wasm/jbig2.wasm')).status === 200);
  ok('assets base + iccs/ + CGATS001Compat-v2-micro.icc 命中真实文件',
    (await fetch(origin + 'iccs/CGATS001Compat-v2-micro.icc')).status === 200);
} finally {
  // fetch 的 keep-alive 连接若仍在关闭，紧跟着 process.exit 会触发 libuv 断言
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;
