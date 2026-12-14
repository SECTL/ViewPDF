/**
 * doc-cache-id.mjs —— 批注缓存 id 稳定性 + 大文档 MD5 可靠性的执行型守卫
 *
 * 用法：node tests/doc-cache-id.mjs
 *
 * 要防的回归：大文档 md5 后台算失败 → folder.fileMd5 永久 null →
 * 批注缓存 id 退化成 index_N → 标签顺序一变就读取别的文档的笔迹，
 * 表现为翻页时批注还原异常。
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const DR = read_reader_source();
const MAIN = read('src/main.js');
const LIB = read('src-tauri/src/lib.rs');
const MD5RS = read('src-tauri/src/md5.rs');
const PWD = read('src/modules/pdf/pdf-password.js');

function strip(s) {
  return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
function extract(src, signature) {
  const at = src.indexOf(signature);
  if (at < 0) throw new Error('找不到 ' + signature);
  const start = src.indexOf('{', at);
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(start + 1, i);
    }
  }
  throw new Error('花括号不配对: ' + signature);
}

let pass = 0, fail = 0;
function ok(label, cond) {
  if (cond) pass++; else fail++;
  console.log((cond ? 'PASS  ' : 'FAIL  ') + label);
}
function eq(label, got, want) {
  ok(`${label}  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}

console.log('--- 源码契约 ---');
const cacheIdBody = strip(extract(DR, '_get_annotations_cache_id() {'));
ok('缓存 id 仍先查锁定值', /if \(folder\._annotations_cache_id\) return folder\._annotations_cache_id;/.test(cacheIdBody));
ok('缓存 id 保留别名（加载兜底用）', /folder\._annotations_cache_aliases = ids;/.test(cacheIdBody));
ok('有 md5 时优先 md5 id', /if \(folder\.fileMd5\) ids\.push\(`md5_\$\{folder\.fileMd5\}`\);/.test(cacheIdBody));
ok('md5 缺失时用稳定路径 id', /ids\.push\('path_' \+ h\.toString\(16\)/.test(cacheIdBody));
ok('不再把 index 当首选', cacheIdBody.indexOf('ids.push(`index_') > cacheIdBody.indexOf("ids.push('path_'"));
ok('哈希失败时前端再试一次', (MAIN.match(/invoke\('file_hash_compute', \{ path: filePath \}\)/g) || []).length >= 2);
const hashFn = LIB.match(/async fn file_hash_compute[\s\S]*?\n\}/)?.[0] || '';
ok('后台哈希分块读取（不再整份读进内存）', /hash_file_streaming\(&canonical\)/.test(hashFn));
ok('后台哈希失败有一次重试', /for attempt in 0\.\.2u8/.test(hashFn));
ok('Rust 提供增量 Md5', /pub struct Md5\s*\{/.test(MD5RS) && /pub fn update\(&mut self/.test(MD5RS) && /pub fn final_hex\(mut self/.test(MD5RS));
ok('密码逻辑无次数上限', !/max_attempts|exceeded/.test(strip(PWD)) && !/\basked\s*>=\s*\d/.test(strip(PWD)));
const zh = JSON.parse(read('src/locales/zh-CN.json'));
ok('密码提示不含次数上限', !/\{n\}|最多|at most/.test(zh.reader.enterPassword));

console.log('--- 执行：_get_annotations_cache_id ---');
function idOf(folder, folder_index) {
  const fn = new Function('folder', 'folder_index',
    'const _self = { _get_active_folder: () => folder, folder_index, ' +
    '_get_annotations_cache_id() {' + cacheIdBody + '} };\n' +
    'return _self._get_annotations_cache_id();');
  return fn(folder, folder_index);
}
const pathA = 'C:\\Docs\\A.pdf';
const pathB = 'C:\\Docs\\B.pdf';
{
  const f = { fileMd5: 'a'.repeat(32), filePath: pathA };
  eq('md5 已知 → md5 id', idOf(f, 0), 'md5_' + 'a'.repeat(32));
}
{
  const f = { filePath: pathA };
  const id0 = idOf(f, 0);
  ok('md5 缺失 → path id', id0.startsWith('path_'));
  eq('同一路径换标签序号仍是同一个 id', idOf(f, 7), id0);
  f.fileMd5 = 'b'.repeat(32);
  eq('后台 md5 到达后不漂移', idOf(f, 7), id0);
  // 别名在打开那一刻锁定：md5 迟到不改写它（否则读写会分裂）
  ok('别名含打开时的 path / index',
    f._annotations_cache_aliases[0] === id0 &&
    f._annotations_cache_aliases[1] === 'index_0');
}
{
  const f = { fileMd5: 'c'.repeat(32), filePath: pathA };
  idOf(f, 2);
  ok('md5 打开时已知 → 别名含 md5 / path / index',
    f._annotations_cache_aliases[0] === 'md5_' + 'c'.repeat(32) &&
    f._annotations_cache_aliases[1].startsWith('path_') &&
    f._annotations_cache_aliases[2] === 'index_2');
}
{
  const fa = { filePath: pathA };
  const fb = { filePath: pathB };
  ok('不同路径 → 不同 id', idOf(fa, 0) !== idOf(fb, 0));
}
{
  const f = {};
  eq('无 md5 无路径才回退 index（测试兼容用）', idOf(f, 3), 'index_3');
}

console.log('--- 执行：main_get_pdf_source 的哈希重试 ---');
{
  const body = extract(MAIN, 'async function main_get_pdf_source(filePath) {');
  // pdfjs_range_chunk 引用模块级 PDFJS_RANGE_CHUNK，new Function 作用域里没有，必须注入
  const chunkFn = new Function('PDFJS_RANGE_CHUNK',
    'return ' + MAIN.match(/function pdfjs_range_chunk\(size\) \{[\s\S]*?\n\}/)[0] + ';')
    (4 * 1024 * 1024);
  async function run(failTimes) {
    let calls = 0;
    const core = {
      invoke: async (cmd) => {
        if (cmd === 'file_stream_start') return { url: 'http://127.0.0.1:34567/' + 'x'.repeat(36) + '/document.pdf', size: 4096 };
        if (cmd === 'file_hash_compute') {
          calls++;
          if (calls <= failTimes) throw new Error('transient');
          return 'c'.repeat(32);
        }
        throw new Error('unexpected ' + cmd);
      },
    };
    const realWarn = console.warn;
    console.warn = () => {};
    try {
      const fn = new Function('window', 'main_load_pdf_bytes', 'pdfjs_range_chunk', 'return async function (filePath) {' + body + '};')
        ({ __TAURI__: { core } }, async () => ({ bytes: new Uint8Array([1]), md5: 'd'.repeat(32) }), chunkFn);
      const r = await fn('big.pdf');
      return { calls, hash: await r.hashPromise };
    } finally { console.warn = realWarn; }
  }
  const r1 = await run(1);
  eq('失败一次后重试拿到 md5', r1.hash, 'c'.repeat(32));
  eq('哈希命令调了两次', r1.calls, 2);
  const r2 = await run(2);
  eq('两次都失败才返回 null', r2.hash, null);
  eq('最多只试两次', r2.calls, 2);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
