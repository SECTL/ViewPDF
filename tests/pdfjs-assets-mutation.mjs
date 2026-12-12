// 变异测试：逐个破坏 pdfjs-wasm-assets.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
//
// 这些变异对应真实发生过的丢资源方式：升级时漏拷某个目录、清单没跟着更新、
// 某一处 getDocument 忘了加参数、worker 里路径写错、CSP 漏了 wasm-unsafe-eval。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/pdfjs-wasm-assets.mjs';
const MANIFEST = 'tests/pdfjs-assets-manifest.json';
const ROOT = process.cwd();
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdfjs-assets-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync(MANIFEST, path.join(tmpDir, MANIFEST));
for (const f of ['src/main.js', 'src/modules/pdf/document_loader.js', 'src-tauri/tauri.conf.json']) {
  const dst = path.join(tmpDir, f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(ROOT, f), dst);
}
fs.cpSync(path.join(ROOT, 'src/modules/pdf'), path.join(tmpDir, 'src/modules/pdf'), { recursive: true });

const read = (f) => fs.readFileSync(path.join(tmpDir, f), 'utf8');
const write = (f, s) => fs.writeFileSync(path.join(tmpDir, f), s, 'utf8');
const reset = (f) => fs.copyFileSync(path.join(ROOT, f), path.join(tmpDir, f));

const M = [
  {
    label: '清单版本号写错（升级只换了代码没换清单）',
    file: MANIFEST, expect: 'pdf.min.mjs 版本 =',
    from: `"version": "${manifest.version}"`, to: '"version": "6.5.439"',
  },
  {
    label: '主包版本头没跟着升级',
    file: 'src/modules/pdf/pdf.min.mjs', expect: 'pdf.min.mjs 版本 =',
    from: `pdfjsVersion = ${manifest.version}`, to: 'pdfjsVersion = 6.0.227',
  },
  {
    label: '主包与 worker 的 API version 握手串不一致',
    file: 'src/modules/pdf/pdf.worker.min.mjs', expect: '主包与 worker 的 API version 字符串一致',
    from: `l="${manifest.version}"`, to: 'l="6.0.227"',
  },
  {
    label: 'jbig2.wasm 内容与清单不符（拷了旧版）',
    file: 'wasm/jbig2.wasm', expect: '资源存在且与 pdf.js',
    fn: (t) => {
      const p = path.join(t, 'src/modules/pdf/wasm/jbig2.wasm');
      fs.appendFileSync(p, Buffer.from([0x00]));
    },
  },
  {
    label: 'ICCs 整组漏拷',
    file: 'iccs', expect: '资源存在且与 pdf.js',
    fn: (t) => fs.rmSync(path.join(t, 'src/modules/pdf/iccs'), { recursive: true, force: true }),
  },
  {
    label: 'cmaps 里混入旧版本多余文件',
    file: 'cmaps', expect: '资源目录内容完全匹配清单: cmaps/',
    fn: (t) => fs.writeFileSync(path.join(t, 'src/modules/pdf/cmaps/zzz-stale.bcmap'), 'stale', 'utf8'),
  },
  {
    label: 'WASM 魔数坏掉但清单同步改过（清单不能替代二进制校验）',
    file: 'wasm/openjpeg.wasm', expect: 'WASM 魔数正确: wasm/openjpeg.wasm',
    fn: (t) => {
      const rel = 'wasm/openjpeg.wasm';
      const p = path.join(t, 'src/modules/pdf', rel);
      const buf = fs.readFileSync(p);
      buf[0] = 0x01;
      fs.writeFileSync(p, buf);
      const mPath = path.join(t, MANIFEST);
      const m = JSON.parse(fs.readFileSync(mPath, 'utf8'));
      m.files[rel] = crypto.createHash('sha256').update(buf).digest('hex');
      fs.writeFileSync(mPath, JSON.stringify(m, null, 2) + '\n', 'utf8');
    },
  },
  {
    label: 'Word 转换产物那处 getDocument 漏配 iccUrl',
    file: 'src/main.js', expect: '主线程每处都带齐',
    from: "                    iccUrl: PDFJS_ASSETS_BASE + 'iccs/',\n", to: '',
  },
  {
    label: '后台重载那处 wasmUrl 丢了尾斜杠',
    file: 'src/main.js', expect: '主线程每处都带齐',
    from: "                wasmUrl: PDFJS_ASSETS_BASE + 'wasm/'\n            }).promise;\n        } catch (e) {\n            // 后台重载：密码已缓存时静默复用，否则按需询问（同首次打开口径）。",
    to: "                wasmUrl: PDFJS_ASSETS_BASE + 'wasm'\n            }).promise;\n        } catch (e) {\n            // 后台重载：密码已缓存时静默复用，否则按需询问（同首次打开口径）。",
  },
  {
    label: '渲染线程 iccUrl 指错目录',
    file: 'src/modules/pdf/render-worker.js', expect: '渲染线程 BASE_OPTIONS 带齐',
    from: "new URL('./iccs/', import.meta.url).href", to: "new URL('./icc/', import.meta.url).href",
  },
  {
    label: '渲染线程去掉 useWorkerFetch（无 document 时 getDocument 抛错）',
    file: 'src/modules/pdf/render-worker.js', expect: '渲染线程显式 useWorkerFetch',
    from: '    useWorkerFetch: true,\n', to: '',
  },
  {
    label: '资源基址不再由模块自身 URL 推导',
    file: 'src/modules/pdf/document_loader.js', expect: '资源基址由模块自身 URL 推导',
    from: "new URL('./', import.meta.url).href", to: "'modules/pdf/'",
  },
  {
    label: 'CSP 去掉 wasm-unsafe-eval',
    file: 'src-tauri/tauri.conf.json', expect: 'CSP script-src 允许 wasm-unsafe-eval',
    from: "'wasm-unsafe-eval'", to: '',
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
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }

  if (m.fn) {
    // 自定义变异可能改了多个文件，整组恢复
    fs.rmSync(path.join(tmpDir, 'src'), { recursive: true, force: true });
    fs.cpSync(path.join(ROOT, 'src/modules/pdf'), path.join(tmpDir, 'src/modules/pdf'), { recursive: true });
    for (const f of ['src/main.js', 'src/modules/pdf/document_loader.js']) {
      fs.copyFileSync(path.join(ROOT, f), path.join(tmpDir, f));
    }
    reset(MANIFEST);
    reset('src-tauri/tauri.conf.json');
  } else {
    reset(m.file);
  }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
