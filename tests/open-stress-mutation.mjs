// 变异测试：逐个破坏 open-stress.mjs 的压力守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/open-stress.mjs';
const FILES = ['src/main.js', 'src/modules/pdf/document_reader.js'];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
// 阅读器源码已拆分：这一项换成全部 reader 模块的拼接源码（变异锚点照旧唯一匹配）。
ORIG['src/modules/pdf/document_reader.js'] = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-stress-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, ORIG[f], 'utf8');
}

const M = [
    {
        label: '缓存 id 不再锁定（后台 md5 到达后漂移）',
        file: 'src/modules/pdf/document_reader.js', expect: '200 次调用里缓存 id 恒定',
        from: 'if (folder._annotations_cache_id) return folder._annotations_cache_id;', to: '',
    },
    {
        label: '来源 helper 不再回退字节路径',
        file: 'src/main.js', expect: '非法 URL / IPC 抛错都回退字节路径',
        from: 'return { data: payload.bytes, md5: payload.md5 };', to: 'return { url: null };',
    },
    {
        label: '后台哈希 promise 不再返回',
        file: 'src/main.js', expect: '所有后台哈希 promise 都 settle',
        from: 'return { url, size, chunkSize: pdfjs_range_chunk(size), hashPromise, fingerprintPromise, streamPath: filePath };',
        to: 'return { url, size, chunkSize: pdfjs_range_chunk(size), fingerprintPromise, streamPath: filePath };',
    },
    {
        label: '采样指纹不再归一化（原始对象直接进 folder）',
        file: 'src/main.js', expect: '合法路径拿到归一化后的采样指纹',
        from: '.then((r) => main_valid_fingerprint(r))',
        to: '.then((r) => r)',
    },
    {
        label: '来源不再返回指纹 promise（打开时拿不到内容 id）',
        file: 'src/main.js', expect: '合法路径拿到归一化后的采样指纹',
        from: 'return { url, size, chunkSize: pdfjs_range_chunk(size), hashPromise, fingerprintPromise, streamPath: filePath };',
        to: 'return { url, size, chunkSize: pdfjs_range_chunk(size), hashPromise, streamPath: filePath };',
    },
    {
        label: 'panelSettle 两帧宽度判定失效（宽度一直在变也当稳定）',
        file: 'src/modules/pdf/document_reader.js', expect: '宽度持续变化时不提前 settle',
        from: 'if (w > 0 && w === last_w) { finish(); return; }', to: 'if (w > 0) { finish(); return; }',
    },
    {
        label: 'panelSettle 丢掉极端上限（宽度读不到时挂死首屏）',
        file: 'src/modules/pdf/document_reader.js', expect: '宽度读不到时 900ms 兜底真的触发并 settle',
        from: 'setTimeout(finish, 900)', to: 'setTimeout(() => {}, 900)',
    },
    {
        label: 'panelSettle 上限被放大成大定值（又变回等动画）',
        file: 'src/modules/pdf/document_reader.js', expect: '存在宽度兜底上限',
        from: 'setTimeout(finish, 900)', to: 'setTimeout(finish, 400)',
    },
    {
        label: 'panelSettle 不取消在途 rAF（settle 后继续推帧）',
        file: 'src/modules/pdf/document_reader.js', expect: 'settle 后 rAF 句柄已清理',
        from: 'cancelAnimationFrame(this._panel_settle_raf);\n                    this._panel_settle_raf = null;', to: '',
    },
    {
        label: '预热失败不再吞掉（会抛到 open）',
        file: 'src/modules/pdf/document_reader.js', expect: '预热是 fire-and-forget',
        from: '                }).catch(() => {});', to: '                });',
    },
    {
        label: 'ensure_document 失败不再吞掉',
        file: 'src/modules/pdf/document_reader.js', expect: 'ensure_document 失败也被吞掉',
        from: 'host.ensure_document(folder.pdfDoc).catch(() => {});', to: 'host.ensure_document(folder.pdfDoc);',
    },
    {
        label: 'S4 后台重载不复用 folder.pdfUrl（每次多一次 file_stream_start）',
        file: 'src/main.js', expect: '有效 folder.pdfUrl 直接复用',
        from: 'if (folder.pdfUrl && /^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(folder.pdfUrl)) {',
        to: 'if (false) {',
    },
    {
        label: 'S4 不复用地址时不再校验 loopback（外部 URL 会被交给 pdf.js）',
        file: 'src/main.js', expect: '非 loopback 的 pdfUrl 被拒并回落',
        from: '/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\//.test(folder.pdfUrl)', to: 'true',
    },
    {
        label: 'S4 复用分支不回落（URL 失效时重载直接失败）',
        file: 'src/main.js', expect: '无 pdfUrl 时回落 main_get_pdf_source',
        from: 'if (!pdfSource) {', to: 'if (!pdfSource && !folder.reloadPath) {',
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