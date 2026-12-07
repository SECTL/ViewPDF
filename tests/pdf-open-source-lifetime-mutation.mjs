// 变异测试：逐个破坏 pdf-open-source-lifetime.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/pdf-open-source-lifetime.mjs';
const SRC = 'src/main.js';
const ORIG = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-open-src-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: 'folder 又去读已置 null 的 pdfSource（打开必弹导入失败）',
        expect: '正常 PDF 打开不弹',
        from: '_pdfSize: sourceSize,', to: '_pdfSize: pdfSource.size || 0,',
    },
    {
        label: 'LRU 重载不再带 chunkSize（worker 退回 64KB）',
        expect: '重载 pdfDoc 也带 _vpRangeChunk',
        from: '                chunkSize: pdfjs_range_chunk(folder._pdfSize || 0)\n', to: '',
    },
    {
        label: 'folder 不再记住 pdfUrl（重载只能重打 IPC）',
        expect: 'folder.pdfUrl 与 source.url 一致',
        from: 'pdfUrl: pdfUrl,', to: 'pdfUrl: null,',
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
