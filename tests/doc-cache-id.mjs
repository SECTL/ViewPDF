/**
 * doc-cache-id.mjs —— 批注缓存 id 稳定性 + 大文档 MD5 可靠性的执行型守卫
 *
 * 用法：node tests/doc-cache-id.mjs
 *
 * 要防的回归：大文档 md5 后台算失败 → folder.fileMd5 永久 null →
 * 批注缓存 id 退化成 index_N → 标签顺序一变就读取别的文档的笔迹，
 * 表现为翻页时批注还原异常。
 *
 * 2026-12 指纹重构后新增：
 *  - 采样指纹（fp_<hex>）在 md5 未到时锁定内容身份；
 *  - fp→md5 持久映射让升级前写下的 md5_<md5> 缓存仍可命中；
 *  - index_N 只在没有任何稳定 id 时兜底，且**绝不做别名**；
 *  - 与 6758023 基线的体验对照（同一文件解析出的 id / 命中的缓存文件 / last-doc 字段）。
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';
import { count_outline, MAX_OUTLINE_DEPTH } from '../src/modules/pdf/outline.js';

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
  // 签名里可能带参数默认值（options = {}）：从签名内最后一个 `{` 开始，
  // 否则会把默认值的空对象当成函数体。
  const start = src.indexOf('{', at + Math.max(0, signature.lastIndexOf('{')));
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
function extract_fn(src, signature) {
  return signature + extract(src, signature) + '}';
}

let pass = 0, fail = 0;
function ok(label, cond) {
  if (cond) pass++; else fail++;
  console.log((cond ? 'PASS  ' : 'FAIL  ') + label);
}
function eq(label, got, want) {
  ok(`${label}  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}
function deepEq(label, got, want) {
  ok(`${label}  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`,
    JSON.stringify(got) === JSON.stringify(want));
}

console.log('--- 源码契约 ---');
const cacheIdBody = strip(extract(DR, '_get_annotations_cache_id() {'));
ok('缓存 id 仍先查锁定值', /if \(folder\._annotations_cache_id\) return folder\._annotations_cache_id;/.test(cacheIdBody));
ok('缓存 id 保留别名（加载兜底用）', /folder\._annotations_cache_aliases = ids;/.test(cacheIdBody));
ok('有 md5 时优先 md5 id', /if \(folder\.fileMd5\) ids\.push\(`md5_\$\{folder\.fileMd5\}`\);/.test(cacheIdBody));
ok('有采样指纹时用 fp id', /if \(folder\.fileFingerprint\) ids\.push\(`fp_\$\{folder\.fileFingerprint\}`\);/.test(cacheIdBody));
ok('旧 md5 映射只做别名兜底（md5 本身不重复）',
  /folder\._identityMd5 && folder\._identityMd5 !== folder\.fileMd5/.test(cacheIdBody));
ok('md5 缺失时用稳定路径 id', /ids\.push\('path_' \+ h\.toString\(16\)/.test(cacheIdBody));
ok('index 只在没有稳定 id 时兜底，且排在 path 之后',
  /if \(ids\.length === 0\)/.test(cacheIdBody)
  && cacheIdBody.indexOf('ids.push(`index_') > cacheIdBody.indexOf("ids.push('path_'"));
// 只看 computeHash 函数体：全局计数会被 main.js 里别的 file_hash_compute 调用点
// （打开路径的前台哈希）满足，重试被删掉也仍然是绿的。
const computeHashBody = extract(MAIN, 'const computeHash = async () => {');
ok('哈希失败时前端再试一次',
  (computeHashBody.match(/invoke\('file_hash_compute', \{ path: filePath \}\)/g) || []).length >= 2);
ok('打开时并行启动采样指纹命令',
  /invoke\('file_fingerprint', \{ path: filePath \}\)/.test(MAIN)
  && /fingerprintPromise/.test(MAIN));
const hashFn = LIB.match(/async fn file_hash_compute[\s\S]*?\n\}/)?.[0] || '';
ok('后台哈希分块读取（不再整份读进内存）', /hash_file_streaming\(&canonical\)/.test(hashFn));
ok('后台哈希失败有一次重试', /for attempt in 0\.\.2u8/.test(hashFn));
ok('Rust 提供增量 Md5', /pub struct Md5\s*\{/.test(MD5RS) && /pub fn update\(&mut self/.test(MD5RS) && /pub fn final_hex\(mut self/.test(MD5RS));
ok('Rust 采样指纹含大小与算法标识',
  /pub fn sample_offsets/.test(MD5RS) && /inner\.update\(&size\.to_le_bytes\(\)\)/.test(MD5RS)
  && /pub const FP_ALGO/.test(MD5RS));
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
const FP_A = 'e1'.repeat(16);
function pathIdOf(p) {
  const f = { filePath: p };
  return idOf(f, 0);
}
{
  const f = { fileMd5: 'a'.repeat(32), filePath: pathA };
  eq('md5 已知 → md5 id', idOf(f, 0), 'md5_' + 'a'.repeat(32));
}
{
  const f = { filePath: pathA };
  const id0 = idOf(f, 0);
  ok('md5 缺失且无指纹 → path id（与基线一致）', id0.startsWith('path_'));
  eq('同一路径换标签序号仍是同一个 id', idOf(f, 7), id0);
  eq('别名只有路径（index 不再做别名）', f._annotations_cache_aliases.length, 1);
  eq('别名就是路径 id', f._annotations_cache_aliases[0], id0);
  f.fileMd5 = 'b'.repeat(32);
  eq('后台 md5 到达后不漂移', idOf(f, 7), id0);
}
{
  const f = { filePath: pathA, fileFingerprint: FP_A };
  eq('无 md5 有指纹 → fp id（内容身份）', idOf(f, 0), 'fp_' + FP_A);
  eq('指纹优先于路径', f._annotations_cache_aliases[0], 'fp_' + FP_A);
  eq('路径是第二候选', f._annotations_cache_aliases[1], pathIdOf(pathA));
  ok('index 不进别名', !f._annotations_cache_aliases.some(x => x.startsWith('index_')));
}
{
  const f = { filePath: pathA, fileFingerprint: FP_A, _identityMd5: 'f'.repeat(32) };
  idOf(f, 3);
  deepEq('旧 md5 映射排在指纹之后、路径之前',
    f._annotations_cache_aliases,
    ['fp_' + FP_A, 'md5_' + 'f'.repeat(32), pathIdOf(pathA)]);
}
{
  const f = { fileMd5: 'c'.repeat(32), filePath: pathA, fileFingerprint: FP_A };
  idOf(f, 2);
  ok('md5 打开时已知 → 别名含 md5 / 指纹 / 路径且顺序不变',
    f._annotations_cache_aliases[0] === 'md5_' + 'c'.repeat(32) &&
    f._annotations_cache_aliases[1] === 'fp_' + FP_A &&
    f._annotations_cache_aliases[2] === pathIdOf(pathA));
}
{
  const fa = { filePath: pathA };
  const fb = { filePath: pathB };
  ok('不同路径 → 不同 id', idOf(fa, 0) !== idOf(fb, 0));
}
{
  const f = {};
  eq('无 md5 无路径无指纹才回退 index（测试兼容用）', idOf(f, 3), 'index_3');
}

console.log('--- 执行：身份映射（fp → md5）---');
const identityConsts =
  MAIN.match(/const FILE_IDENTITY_KEY = '[^']+';/)[0] + '\n' +
  MAIN.match(/const FILE_IDENTITY_MAX = \d+;/)[0];
const identityFns = [
  'function main_valid_identity_md5(v) {',
  'function main_identity_read() {',
  'function main_identity_lookup(fp) {',
  'function main_identity_record(fp, md5, filePath) {',
  'function main_apply_document_md5(folder, md5) {',
].map(sig => extract_fn(MAIN, sig)).join('\n');
const identityStore = new Map();
const identityWindow = {
  localStorage: {
    getItem: (k) => (identityStore.has(k) ? identityStore.get(k) : null),
    setItem: (k, v) => identityStore.set(k, v),
  },
};
const identityApi = new Function('window',
  `${identityConsts}\n${identityFns}\nreturn { lookup: main_identity_lookup, record: main_identity_record, apply: main_apply_document_md5 };`
)(identityWindow);
const MD5_X = 'b'.repeat(32);
const FP_MAP = 'e2'.repeat(16);
{
  identityApi.record(FP_MAP, MD5_X, pathA);
  eq('映射写入后可查', identityApi.lookup(FP_MAP), MD5_X);
  const folder = { _annotations_cache_aliases: ['fp_' + FP_MAP] };
  eq('md5 到达被接受', identityApi.apply(folder, MD5_X), true);
  eq('主 id 不被改写（只加别名）', folder._annotations_cache_aliases[0], 'md5_' + MD5_X);
  eq('原主 id 仍在别名里', folder._annotations_cache_aliases[1], 'fp_' + FP_MAP);
  eq('fileMd5 回填', folder.fileMd5, MD5_X);
  eq('非法 md5 被拒绝', identityApi.apply(folder, 'not-a-md5'), false);
  identityApi.record(FP_MAP, 'd'.repeat(32), 'C:\\Docs\\A-copy.pdf');
  eq('同 fp 出现不同 md5 → 永久拒绝（碰撞闸门）', identityApi.lookup(FP_MAP), null);
  identityApi.record(FP_MAP, MD5_X, pathA);
  eq('碰撞标记不可复活', identityApi.lookup(FP_MAP), null);
}

console.log('--- 体验对照：6758023 基线 ---');
// 冻结自 6758023:src/modules/pdf/reader/annotations.js（该文件此后未改动）。
// 只拿它算「旧版本会解析出什么」，不改基线实现。
const BASELINE_ID_SRC = `
    const folder = this._get_active_folder();
    if (!folder) return null;
    if (folder._annotations_cache_id) return folder._annotations_cache_id;
    const ids = [];
    if (folder.fileMd5) ids.push(\`md5_\${folder.fileMd5}\`);
    const p = folder.filePath || folder.reloadPath;
    if (p) {
        const norm = String(p).replace(/\\\\/g, '/').toLowerCase();
        let h = 0x811c9dc5;
        for (let i = 0; i < norm.length; i++) {
            h = Math.imul(h ^ norm.charCodeAt(i), 0x01000193) >>> 0;
        }
        ids.push('path_' + h.toString(16).padStart(8, '0'));
    }
    if (this.folder_index >= 0) ids.push(\`index_\${this.folder_index}\`);
    const id = ids[0] || null;
    if (id) {
        folder._annotations_cache_id = id;
        folder._annotations_cache_aliases = ids;
    }
    return id;`;
function baselineIdOf(folder, folder_index) {
  return new Function('folder', 'folder_index',
    'const _self = { _get_active_folder: () => folder, folder_index, ' +
    '_get_annotations_cache_id() {' + BASELINE_ID_SRC + '} };\n' +
    'return _self._get_annotations_cache_id();')(folder, folder_index);
}
/** 模拟 _load_annotations_from_cache 的候选探测：按 aliases 顺序找存在的缓存文件。 */
function simulateLoad(ids, files) {
  for (const id of ids) {
    if (files.has(`doc_annotations_${id}.json`)) return id;
  }
  return null;
}
{
  // 同一文件、md5 已知：id 与命中的缓存文件必须与基线完全一致。
  const md5 = 'b'.repeat(32);
  const files = new Set([`doc_annotations_md5_${md5}.json`]);
  const baselineFolder = { fileMd5: md5, filePath: pathA };
  const folder = { fileMd5: md5, filePath: pathA, fileFingerprint: FP_A };
  const baseId = baselineIdOf(baselineFolder, 0);
  const newId = idOf(folder, 0);
  eq('md5 已知：解析出的缓存 id 一致', newId, baseId);
  eq('md5 已知：命中的缓存文件一致',
    simulateLoad(folder._annotations_cache_aliases, files),
    simulateLoad(baselineFolder._annotations_cache_aliases, files));
}
{
  // URL 流式路径：打开时 md5 未知。基线只有 path id；新逻辑用采样指纹，
  // 但旧的 path 缓存必须仍是候选（否则升级后第一次打开就像丢批注）。
  const files = new Set([`doc_annotations_${pathIdOf(pathA)}.json`]);
  const baselineFolder = { filePath: pathA };
  const folder = { filePath: pathA, fileFingerprint: FP_A };
  const baseId = baselineIdOf(baselineFolder, 0);
  const newId = idOf(folder, 0);
  eq('无 md5：新主 id 是采样指纹', newId, 'fp_' + FP_A);
  ok('无 md5：主 id 与基线不同（内容身份取代路径）', newId !== baseId);
  eq('无 md5：旧 path 缓存仍可命中', simulateLoad(folder._annotations_cache_aliases, files), baseId);
}
{
  // 升级前写下的 md5 缓存 + 持久映射：必须仍能命中。
  const md5 = 'c'.repeat(32);
  const files = new Set([`doc_annotations_md5_${md5}.json`]);
  const folder = { filePath: pathA, fileFingerprint: FP_A, _identityMd5: md5 };
  idOf(folder, 0);
  eq('旧 md5 缓存经映射命中', simulateLoad(folder._annotations_cache_aliases, files), 'md5_' + md5);
}
{
  // 文件被移动/改名：基线 path id 变了 → 旧缓存不可达；采样指纹不变 → 仍命中。
  const files = new Set([`doc_annotations_fp_${FP_A}.json`]);
  const movedPath = 'D:\\Archive\\renamed.pdf';
  const baselineFolder = { filePath: movedPath };
  baselineIdOf(baselineFolder, 0);
  const folder = { filePath: movedPath, fileFingerprint: FP_A };
  const newId = idOf(folder, 0);
  eq('移动后基线 path id 命中不到',
    simulateLoad(baselineFolder._annotations_cache_aliases, files), null);
  eq('移动后采样指纹仍命中', simulateLoad(folder._annotations_cache_aliases, files), newId);
}

console.log('--- 执行：_save_last_doc_state 字段 ---');
const lastDocBody = extract(DR, 'async _save_last_doc_state(options = {}) {');
async function lastDocOf(folder) {
  const calls = [];
  const self = {
    _get_active_folder: () => folder,
    folder_index: 0,
    active_page_index: 2,
    dr_scale: 1.5,
    dr_canvas_x: 10,
    dr_canvas_y: 20,
  };
  const window = {
    __restoreFlags: { strokesMode: 'save', preview: true },
    __TAURI__: { core: { invoke: async (cmd, args) => { calls.push({ cmd, args }); } } },
  };
  const fn = new Function('window', 'return async function (options = {}) {' + lastDocBody + '};')(window);
  await fn.call(self, {});
  return calls[0]?.args?.settings?.lastOpenDoc;
}
const today = new Date().toISOString().split('T')[0];
{
  const md5 = 'b'.repeat(32);
  const expected = {
    folder_index: 0, file_name: 'A', file_md5: md5, last_open_date: today,
    page_index: 2, dr_scale: 1.5, dr_canvas_x: 10, dr_canvas_y: 20,
  };
  deepEq('md5 已知：last-doc 字段与基线一致', await lastDocOf({ name: 'A', fileMd5: md5 }), expected);
  const viaIdentity = await lastDocOf({ name: 'A', fileMd5: null, _identityMd5: md5 });
  eq('映射已知：file_md5 不再为 null', viaIdentity.file_md5, md5);
  deepEq('映射已知：其余字段与基线一致', { ...viaIdentity, file_md5: null }, { ...expected, file_md5: null });
  const noIdentity = await lastDocOf({ name: 'A', fileMd5: null });
  eq('都未知：仍与基线一样为 null', noIdentity.file_md5, null);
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
        if (cmd === 'file_fingerprint') return { algo: 'md5-sampled-v1', size: 4096, hex: 'e'.repeat(32) };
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
      const fn = new Function('window', 'main_load_pdf_bytes', 'main_valid_fingerprint', 'pdfjs_range_chunk',
        'return async function (filePath) {' + body + '};')
        ({ __TAURI__: { core } }, async () => ({ bytes: new Uint8Array([1]), md5: 'd'.repeat(32) }),
          (v) => (v && /^[0-9a-f]{32}$/.test(v.hex || '') ? v.hex : null), chunkFn);
      const r = await fn('big.pdf');
      return { calls, hash: await r.hashPromise, fp: await r.fingerprintPromise };
    } finally { console.warn = realWarn; }
  }
  const r1 = await run(1);
  eq('失败一次后重试拿到 md5', r1.hash, 'c'.repeat(32));
  eq('哈希命令调了两次', r1.calls, 2);
  eq('采样指纹随来源返回', r1.fp, 'e'.repeat(32));
  const r2 = await run(2);
  eq('两次都失败才返回 null', r2.hash, null);
  eq('最多只试两次', r2.calls, 2);
}

console.log('--- 执行：会话密码缓存上限 ---');
{
  const { create_password_cache } = await import('../src/modules/pdf/pdf-password.js');
  // 正常由关标签 clear(path) 回收；漏掉的关闭路径不能让它无界增长。
  // 淘汰只意味着重开文档时再问一次密码，所以上限可以远小于标签数上限。
  const cap = 32;
  const cache = create_password_cache(cap);
  for (let i = 0; i < cap + 10; i++) cache.set('doc-' + i + '.pdf', 'p' + i);
  eq('密码缓存不超过上限', cache.size, cap);
  eq('最旧的条目被淘汰', cache.has('doc-0.pdf'), false);
  eq('最新的条目仍在', cache.get('doc-' + (cap + 9) + '.pdf'), 'p' + (cap + 9));
  cache.set('doc-10.pdf', 'p10'); // 重新写入 = 最近使用
  cache.set('doc-new.pdf', 'pn');
  eq('最近使用的不先被淘汰', cache.has('doc-10.pdf'), true);
  eq('淘汰的是更旧的', cache.has('doc-11.pdf'), false);
  cache.clear('doc-10.pdf');
  eq('clear(path) 精确删除', cache.has('doc-10.pdf'), false);
  cache.clear_all();
  eq('clear_all 清空', cache.size, 0);
}

console.log('--- 执行：大纲递归深度上限 ---');
{
  // 恶意/损坏 PDF 的大纲可以任意深地嵌套：递归必须先撞深度上限，
  // 而不是先撞调用栈（RangeError 会让整份文档打不开）。
  const deep = (n) => {
    let t = [{ title: 'leaf' }];
    for (let i = 0; i < n; i++) t = [{ title: 'n' + i, items: t }];
    return t;
  };
  let count = -1, err = null;
  try { count = count_outline(deep(5000)); } catch (e) { err = e; }
  ok('超深大纲不爆栈', err === null);
  eq('深树计数在同一边界截断', count, MAX_OUTLINE_DEPTH + 1);
  const outlineSrc = strip(read('src/modules/pdf/outline.js'));
  ok('渲染层用同一个深度边界',
    /const has_children = _outline_can_nest\(depth\) &&/.test(outlineSrc));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
