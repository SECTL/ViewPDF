// 原生文件读取 + MD5 下移 Tauri 的接线守卫。
//
// 背景：45MB PDF 原先要在前端用纯 JS 算 MD5（实测 ~1.2s），Word 还要把整份
// 文件 Array.from 成 JSON 数组经 IPC 送回 Rust。现在 Rust 读一次文件、算一次
// 哈希，字节以 binary IPC 回传；任何一步失败前端回退旧路径。
//
// 静态守卫 + 执行式向量校验（Rust 单测里的期望值必须与 node:crypto 一致）。

import fs from 'node:fs';
import crypto from 'node:crypto';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const LIB = strip(fs.readFileSync('src-tauri/src/lib.rs', 'utf8'));
const MD5 = strip(fs.readFileSync('src-tauri/src/md5.rs', 'utf8'));
const MAIN = strip(fs.readFileSync('src/main.js', 'utf8'));

// ===== 1. Rust 侧 =====
ok('md5 模块已接入并用于文件哈希',
    /mod md5;/.test(LIB) && /md5::md5_hex\(&bytes\)/.test(LIB));
// 摘要必须按小端字节序输出：小端机上 to_le() 是恒等操作，
// 漏掉 swap_bytes() 会得到 "d98c1dd4…" 这种错序摘要（真踩过）。
ok('MD5 摘要按小端字节序输出（swap_bytes）', /word\.swap_bytes\(\)/.test(MD5));
ok('file_read_with_hash 以 binary IPC 回传字节',
    /fn file_read_with_hash[\s\S]*?Response::new\(bytes\)/.test(LIB));
ok('file_hash_take 重新 stat 并校验 size + mtime',
    /fn file_hash_take[\s\S]*?entry\.size == meta\.len\(\)[\s\S]*?entry\.mtime_ms == file_mtime_ms\(&meta\)/.test(LIB));
ok('缓存 key 含路径，且有容量上限',
    /static FILE_HASH_CACHE[\s\S]*?HashMap<std::path::PathBuf, FileHashEntry>/.test(LIB)
    && /FILE_HASH_CACHE_MAX: usize = 128/.test(LIB));
ok('自定义 command 自带路径校验（canonicalize + deny 列表）',
    /fn allowed_doc_path/.test(LIB) && /canonicalize/.test(LIB)
    && /ebwebview/.test(LIB) && /\.ssh/.test(LIB) && /\.gnupg/.test(LIB));
const handlerBlock = LIB.match(/generate_handler!\[([\s\S]*?)\]/)?.[1] || '';
ok('三个新命令已注册到 generate_handler',
    ['file_read_with_hash', 'file_hash_take', 'office_convert_docx_to_pdf_path']
        .every(n => new RegExp('\\b' + n + '\\b').test(handlerBlock)));
const wordImpl = LIB.match(/fn office_convert_docx_impl[\s\S]*?\n\}/)?.[0] || '';
ok('Word 新旧入口共用同一转换实现（避免行为漂移）',
    /fn office_convert_docx_impl/.test(LIB)
    && /office_convert_docx_impl\(&file_data/.test(LIB)
    && /office_convert_docx_impl\(&bytes/.test(LIB)
    && /std::fs::read\(&canonical\)/.test(LIB));
ok('旧 Word 字节命令保留作回退',
    /fn office_convert_docx_to_pdf_bytes/.test(LIB));

// ===== 2. 前端侧 =====
const helper = MAIN.match(/async function main_load_pdf_bytes[\s\S]*?\n\}/)?.[0] || '';
ok('前端优先走原生读取命令',
    /invoke\('file_read_with_hash'/.test(helper) && /instanceof ArrayBuffer/.test(helper));
ok('前端取回哈希并校验 32 位小写十六进制',
    /invoke\('file_hash_take'/.test(helper) && /\^\[0-9a-f\]\{32\}\$/.test(helper));
ok('前端保留完整回退（fs.readFile + main_file_md5）',
    /fs\.readFile\(filePath\)/.test(helper) && /main_file_md5\(bytes, filePath\)/.test(helper));
ok('三处读取路径统一走 main_load_pdf_bytes（Word / PDF / 后台重载）',
    [...MAIN.matchAll(/await main_load_pdf_bytes\(/g)].length === 3);
ok('Word 优先按路径转换，字节命令只在回退分支',
    /nativeRead\s*\n\s*\?\s*await invoke\('office_convert_docx_to_pdf_path'/.test(MAIN)
    && /: await invoke\('office_convert_docx_to_pdf_bytes'/.test(MAIN)
    && /if \(!nativeRead\) fileDataForConvert = Array\.from\(uint8Array\)/.test(MAIN));

// ===== 3. 执行式：Rust 测试向量 vs node:crypto =====
const vectors = [...MD5.matchAll(/\(\s*(\d+),\s*"([\da-f]{32})"\s*\)/g)]
    .map(m => [Number(m[1]), m[2]]);
ok('md5.rs 含跨补齐边界的测试向量', vectors.length >= 13, `got=${vectors.length}`);
for (const [n, want] of vectors) {
    const data = Buffer.alloc(n);
    for (let i = 0; i < n; i++) data[i] = (i * 2654435761) & 0xff;
    ok(`向量 n=${n} 与 node:crypto 一致`,
        crypto.createHash('md5').update(data).digest('hex') === want);
}
ok('RFC 已知向量 "abc" 出现在 md5.rs', /900150983cd24fb0d6963f7d28e17f72/.test(MD5));

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;
