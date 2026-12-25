// 变异测试：逐个破坏 worker-source-bytes.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/worker-source-bytes.mjs';
const FILES = ['src/main.js', 'src/modules/pdf/render-worker-host.js', 'src/modules/pdf/render-lanes.js', 'src/modules/pdf/render-main-host.js', 'src/modules/perf/open-trace.js'];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wsb-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, ORIG[f], 'utf8');
}

const M = [
    {
        label: 'PDF 打开时把原始字节直接给 pdf.js（不做副本）',
        file: 'src/main.js', expect: '字节回退分支仍给 pdf.js 副本',
        from: 'data: pdfBytes.slice()', to: 'data: pdfBytes',
    },
    {
        label: 'Word 转换产物把原始字节直接给 pdf.js',
        file: 'src/main.js', expect: '字节回退分支仍给 pdf.js 副本',
        from: 'wordPdfDoc = await pdfjsLib.getDocument({\n                    // URL 路径按 Range 自取（转换结果在缓存目录）；失败回退字节\n                    ...(pdfSource.url ? { url: pdfSource.url, disableStream: true } : { data: pdfSource.data.slice() }),',
        to: 'wordPdfDoc = await pdfjsLib.getDocument({\n                    // URL 路径按 Range 自取（转换结果在缓存目录）；失败回退字节\n                    ...(pdfSource.url ? { url: pdfSource.url, disableStream: true } : { data: pdfSource.data }),',
    },
    {
        label: '后台重载把原始字节直接给 pdf.js',
        file: 'src/main.js', expect: '字节回退分支仍给 pdf.js 副本',
        from: 'doc = await pdfjsLib.getDocument({\n                ...(pdfSource.url ? { url: pdfSource.url, disableStream: true } : { data: pdfSource.data.slice() }),',
        to: 'doc = await pdfjsLib.getDocument({\n                ...(pdfSource.url ? { url: pdfSource.url, disableStream: true } : { data: pdfSource.data }),',
    },
    {
        label: 'PDF 打开不再挂来源',
        file: 'src/main.js', expect: '三处 getDocument 都把来源（URL 或原始字节）挂到 pdfDoc',
        from: 'main_attach_pdf_source(loadedPdfDoc, pdfSource);', to: '',
    },
    {
        label: 'helper 不再挂 _vpPdfUrl（worker 拿不到 URL）',
        file: 'src/main.js', expect: 'helper 优先挂 _vpPdfUrl',
        from: "Object.defineProperty(pdfDoc, '_vpPdfUrl', {", to: "Object.defineProperty(pdfDoc, '_vpOther', {",
    },
    {
        label: 'worker 宿主不再把 URL 交给 worker（退回整份 transfer）',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'worker 宿主优先把 URL 交给 worker',
        from: "url: docUrl,", to: "url: undefined,",
    },
    {
        label: 'helper 不再拒绝非完整视图',
        file: 'src/main.js', expect: 'helper 拒绝非完整视图',
        from: 'if (bytes.byteOffset !== 0 || bytes.byteLength !== bytes.buffer.byteLength) return pdfDoc;',
        to: 'if (false) return pdfDoc;',
    },
    {
        label: 'Worker 不再读原始字节',
        file: 'src/modules/pdf/render-worker-host.js', expect: '有原始字节时不调用 getData',
        from: 'if (src instanceof Uint8Array', to: 'if (false',
    },
    {
        label: 'Worker 不再校验完整视图',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'Worker 校验完整视图',
        from: '&& src.byteOffset === 0', to: '&& true',
    },
    {
        label: 'transfer 前不清空属性（重复 transfer 会 detach）',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'transfer 前先清空属性',
        from: 'pdfDoc._vpSourceBytes = null;', to: 'pdfDoc._vpSourceBytes = void 0;',
    },
    {
        label: 'postMessage 不再带 transfer list',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'postMessage 仍带 transfer list',
        from: "type: 'open', id, data: bytes,\n                ...(useSystemFonts ? { useSystemFonts: true } : {}),\n                ...(budget ? { memoryBudget: budget } : {}),\n            }, [bytes.buffer]);",
        to: "type: 'open', id, data: bytes,\n                ...(useSystemFonts ? { useSystemFonts: true } : {}),\n                ...(budget ? { memoryBudget: budget } : {}),\n            });",
    },
    {
        label: '字节路径也创建预取车道（原始字节被二次消费）',
        file: 'src/modules/pdf/render-lanes.js', expect: '字节路径不创建预取车道',
        from: '        const url = pdfDoc?._vpPdfUrl;\n        return typeof url === \'string\' && /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(url);',
        to: '        return true;',
    },
    {
        label: '回退路径不再复制 getData 结果',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'getData 复制回退仍在',
        from: 'bytes.set(raw);', to: 'bytes = raw;',
    },
    {
        label: '投递失败不再恢复原始字节',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'postMessage 失败时恢复原始字节',
        from: '            // 回写它会在下次打开时把空 buffer 当完整来源投递，把文档永久钉成失败。\n            if (from_source && bytes.byteLength > 0) {',
        to: '            // 回写它会在下次打开时把空 buffer 当完整来源投递，把文档永久钉成失败。\n            if (false) {',
    },
    {
        label: 'open 等待者不挂看门狗（open 串行链可永久卡住）',
        file: 'src/modules/pdf/render-worker-host.js', expect: 'open 无响应时有界返回且不残留等待者',
        from: "        this._arm_watchdog(entry, 'open', this._open_timeout_ms);",
        to: '',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const src = ORIG[m.file];
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    fs.writeFileSync(path.join(tmpDir, m.file), src.replace(m.from, m.to), 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(path.join(tmpDir, m.file), src, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
