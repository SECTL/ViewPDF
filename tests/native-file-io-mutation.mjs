// 变异测试：逐个破坏 native-file-io.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/native-file-io.mjs';
const FILES = ['src/main.js', 'src-tauri/src/lib.rs', 'src-tauri/src/md5.rs'];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-io-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, ORIG[f], 'utf8');
}

const M = [
    {
        label: 'md5 模块未接入',
        file: 'src-tauri/src/lib.rs', expect: 'md5 模块已接入并用于文件哈希',
        from: 'mod md5;', to: '// mod md5;',
    },
    {
        label: '摘要输出漏掉小端换字节',
        file: 'src-tauri/src/md5.rs', expect: 'MD5 摘要按小端字节序输出',
        from: 'word.swap_bytes()', to: 'word',
    },
    {
        label: 'file_read_with_hash 不再回传字节',
        file: 'src-tauri/src/lib.rs', expect: 'file_read_with_hash 以 binary IPC 回传字节',
        from: 'Response::new(bytes)', to: 'Response::new(Vec::new())',
    },
    {
        label: 'file_hash_take 不再校验 mtime',
        file: 'src-tauri/src/lib.rs', expect: 'file_hash_take 重新 stat 并校验 size + mtime',
        from: 'entry.mtime_ms == file_mtime_ms(&meta)', to: 'true',
    },
    {
        label: '哈希缓存容量被改小',
        file: 'src-tauri/src/lib.rs', expect: '缓存 key 含路径，且有容量上限',
        from: 'FILE_HASH_CACHE_MAX: usize = 128', to: 'FILE_HASH_CACHE_MAX: usize = 8',
    },
    {
        label: '路径 deny 列表删掉 .ssh',
        file: 'src-tauri/src/lib.rs', expect: '自定义 command 自带路径校验',
        from: '"ebwebview", ".ssh", ".aws", ".gnupg"', to: '"ebwebview", ".aws", ".gnupg"',
    },
    {
        label: '新命令未注册',
        file: 'src-tauri/src/lib.rs', expect: '三个新命令已注册到 generate_handler',
        from: '            file_hash_take,\n', to: '',
    },
    {
        label: 'Word 路径入口不再读文件',
        file: 'src-tauri/src/lib.rs', expect: 'Word 新旧入口共用同一转换实现',
        from: 'office_convert_docx_impl(&bytes, &file_name, &file_md5, &app)', to: 'Err("no bytes".to_string())',
    },
    {
        label: '旧 Word 字节命令被删掉',
        file: 'src-tauri/src/lib.rs', expect: '旧 Word 字节命令保留作回退',
        from: 'async fn office_convert_docx_to_pdf_bytes(', to: 'async fn office_convert_docx_bytes_removed(',
    },
    {
        label: '前端不再优先走原生读取',
        file: 'src/main.js', expect: '前端优先走原生读取命令',
        from: "invoke('file_read_with_hash'", to: "invoke('file_read_removed'",
    },
    {
        label: '前端不再校验哈希格式',
        file: 'src/main.js', expect: '前端取回哈希并校验 32 位小写十六进制',
        from: '/^[0-9a-f]{32}$/', to: '/.*/',
    },
    {
        label: '前端回退路径被删掉',
        file: 'src/main.js', expect: '前端保留完整回退',
        from: 'main_file_md5(bytes, filePath)', to: 'main_calculate_md5(bytes)',
    },
    {
        label: '某一处读取路径不再走统一入口',
        file: 'src/main.js', expect: '三处读取路径统一走 main_load_pdf_bytes',
        from: 'await main_load_pdf_bytes(folder.reloadPath)', to: 'await fs.readFile(folder.reloadPath)',
    },
    {
        label: 'Word 不再优先按路径转换',
        file: 'src/main.js', expect: 'Word 优先按路径转换，字节命令只在回退分支',
        from: "await invoke('office_convert_docx_to_pdf_path'", to: "await invoke('office_convert_docx_removed'",
    },
    {
        label: 'Word 回退分支不再 Array.from',
        file: 'src/main.js', expect: 'Word 优先按路径转换，字节命令只在回退分支',
        from: 'if (!nativeRead) fileDataForConvert = Array.from(uint8Array)', to: 'fileDataForConvert = []',
    },
    {
        label: 'Rust 测试向量被改坏',
        file: 'src-tauri/src/md5.rs', expect: '向量 n=55 与 node:crypto 一致',
        from: '2e9bb1851f0009cb337c0bde4ee97c79', to: '00000000000000000000000000000000',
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
