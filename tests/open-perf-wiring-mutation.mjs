// 变异测试：逐个破坏 open-perf-wiring.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/open-perf-wiring.mjs';
const READER_SRC = 'src/modules/pdf/document_reader.js';
const MAIN_SRC = 'src/main.js';
const ORIG = read_reader_source();
const MAIN_ORIG = fs.readFileSync(MAIN_SRC, 'utf8');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-perf-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const dst = path.join(tmpDir, READER_SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.writeFileSync(dst, ORIG, 'utf8');
fs.writeFileSync(path.join(tmpDir, MAIN_SRC), MAIN_ORIG, 'utf8');

const M = [
    {
        label: '渲染线程预热被删掉',
        expect: 'open() 里存在渲染线程预热',
        from: 'this._ensure_render_host().then((host) => {', to: 'Promise.resolve(null).then((host) => {',
    },
    {
        label: '预热改成 await（又变串行）',
        expect: '预热 fire-and-forget',
        from: 'host.ensure_document(folder.pdfDoc).catch(() => {});', to: 'await host.ensure_document(folder.pdfDoc);',
    },
    {
        label: '预热失败不再静默（会阻断 open）',
        expect: '预热失败静默回退',
        from: 'host.ensure_document(folder.pdfDoc).catch(() => {});\n                    }\n                }).catch(() => {});',
        to: 'host.ensure_document(folder.pdfDoc).catch(() => {});\n                    }\n                });',
    },
    {
        label: 'panelSettle 改回定值等待（丢了两帧宽度判定）',
        expect: 'panelSettle 用连续两帧宽度判定稳定',
        from: 'if (w > 0 && w === last_w) { finish(); return; }', to: 'if (false) { finish(); return; }',
    },
    {
        label: 'panelSettle 丢掉极端上限（宽度读不到会挂死首屏）',
        expect: 'panelSettle 仍有极端场面上限',
        from: 'setTimeout(finish, 900)', to: 'setTimeout(finish, 900000)',
    },
    {
        label: 'probe 不再逐帧推进（读完一帧就停）',
        expect: 'width 探针用 rAF 逐帧推进',
        from: '                last_w = w;\n                this._panel_settle_raf = requestAnimationFrame(probe);',
        to: '                last_w = w;\n                // probe 不再续帧',
    },
    {
        label: 'finish 不取消在途 rAF（settle 后继续排队）',
        expect: 'finish 取消在途 rAF',
        from: '                if (this._panel_settle_raf !== null) {\n                    cancelAnimationFrame(this._panel_settle_raf);\n                    this._panel_settle_raf = null;\n                }\n                if (this._panel_settle_timer !== null) {',
        to: '                if (this._panel_settle_timer !== null) {',
    },
    {
        label: 'transform 说明注释被删掉',
        expect: '注释说明 transform 不改变布局宽度',
        from: 'transform **不改变布局宽度**', to: 'transform changes geometry',
    },
    {
        label: '批注缓存 id 不再锁定',
        expect: '批注缓存 id 在会话内锁定',
        from: 'if (folder._annotations_cache_id) return folder._annotations_cache_id;', to: '',
    },
    {
        label: 'Word 分支绕过 helper 直接整份读取',
        file: MAIN_SRC,
        expect: 'Word 分支使用 main_read_word_source',
        from: 'const source = await main_read_word_source(filePath);',
        to: 'const source = await main_load_pdf_bytes(filePath);',
    },
    {
        label: 'Word 原生路径改回搬字节（file_read_with_hash）',
        file: MAIN_SRC,
        expect: 'Word 原生路径返回 md5 且不带字节',
        from: "const md5 = await core.invoke('file_hash_compute', { path: filePath });",
        to: "const md5 = await core.invoke('file_read_with_hash', { path: filePath });",
    },
    {
        label: '尺寸回填完成后不清估算标记（每次重开都重跑）',
        expect: '回填完成后清除估算标记',
        from: 'if (complete && this._active_folder === folder) folder._pages_estimated = false;',
        to: '/* 不清标记 */',
    },
    {
        label: '不完整的回填也清标记（剩余页永远停在估算值）',
        expect: '单页 measure 返回空时标记保留',
        from: 'if (complete && this._active_folder === folder)',
        to: 'if (this._active_folder === folder)',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const rel = m.file || READER_SRC;
    const orig = rel === MAIN_SRC ? MAIN_ORIG : ORIG;
    const dstFile = path.join(tmpDir, rel);
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    fs.writeFileSync(dstFile, orig.replace(m.from, m.to), 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(dstFile, orig, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;