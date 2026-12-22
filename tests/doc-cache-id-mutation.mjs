/**
 * doc-cache-id-mutation.mjs —— 缓存 id / 大文档哈希守卫的变异自检
 *
 * 把相关源码复制到 os.tmpdir() 的隔离副本，逐个破坏，再跑
 * tests/doc-cache-id.mjs，确认每条守卫真的会变红。仓库源码只读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const FILES = [
  'src/modules/pdf/document_reader.js',
  'src/modules/pdf/pdf-password.js',
  'src/main.js',
  'src-tauri/src/lib.rs',
  'src-tauri/src/md5.rs',
  'src/locales/zh-CN.json',
  'src/modules/pdf/outline.js',
  'src/modules/pdf/document_loader.js',
];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
// 阅读器源码已拆分：document_reader.js 这一项换成全部 reader 模块的拼接源码，
// 变异锚点照旧在拼接文本上唯一匹配；harness 在临时目录里只读到这份拼接文件。
ORIG['src/modules/pdf/document_reader.js'] = read_reader_source();
const DR = FILES[0], PWD = FILES[1], MAIN = FILES[2], LIB = FILES[3], MD5 = FILES[4], ZH = FILES[5], OUTL = FILES[6];
const H = 'tests/doc-cache-id.mjs';

const MUT = [
  {
    label: 'md5 缺失时退化成 index id',
    expect: 'md5 缺失时用稳定路径 id', file: DR,
    from: "            ids.push('path_' + h.toString(16).padStart(8, '0'));", to: '',
  },
  {
    label: '不再保存别名（加载无法兜底）',
    expect: '缓存 id 保留别名', file: DR,
    from: '            folder._annotations_cache_aliases = ids;', to: '',
  },
  {
    label: '后台哈希又变回整份读',
    expect: '后台哈希分块读取', file: LIB,
    // 带上 `match ` 前缀：Word 转换路径也会流式哈希，裸锚点已不唯一。
    // 这里要钉的是 file_hash_compute 那一处（harness 只扫该函数体）。
    from: 'match hash_file_streaming(&canonical) {',
    to: "match md5::md5_hex(&std::fs::read(&canonical).map_err(|e| e.to_string())?) {",
  },
  {
    label: '后台哈希取消重试',
    expect: '后台哈希失败有一次重试', file: LIB,
    // 指纹命令也有同样的重试循环：锚点必须带上哈希那一行的上下文才唯一。
    from: 'for attempt in 0..2u8 {\n            match hash_file_streaming(&canonical) {',
    to: 'for attempt in 0..1u8 {\n            match hash_file_streaming(&canonical) {',
  },
  {
    label: '前端取消二次哈希尝试',
    expect: '哈希失败时前端再试一次', file: MAIN,
    from: `                        console.warn('[pdf-hash] 后台哈希失败，重试一次:', e);
                        try {
                            return validMd5(await core.invoke('file_hash_compute', { path: filePath }));`,
    to: `                        console.warn('[pdf-hash] 后台哈希失败，重试一次:', e);
                        try {
                            return null;`,
  },
  {
    label: 'index 又变回无条件别名',
    expect: '别名只有路径',
    file: DR,
    from: "        if (ids.length === 0) {\n            if (this.folder_index >= 0) ids.push(`index_${this.folder_index}`);\n        }",
    to: "        if (this.folder_index >= 0) ids.push(`index_${this.folder_index}`);",
  },
  {
    label: '去掉采样指纹候选',
    expect: '有采样指纹时用 fp id',
    file: DR,
    from: "        if (folder.fileFingerprint) ids.push(`fp_${folder.fileFingerprint}`);\n",
    to: '',
  },
  {
    label: '去掉旧 md5 映射别名',
    expect: '旧 md5 映射只做别名兜底',
    file: DR,
    from: "        if (folder._identityMd5 && folder._identityMd5 !== folder.fileMd5) {\n            ids.push(`md5_${folder._identityMd5}`);\n        }\n",
    to: '',
  },
  {
    label: 'md5 到达不再追加别名',
    expect: '主 id 不被改写（只加别名）',
    file: MAIN,
    from: "    if (Array.isArray(aliases) && !aliases.includes(alias)) aliases.unshift(alias);",
    to: '',
  },
  {
    label: '同 fp 不同 md5 不再标记碰撞',
    expect: '同 fp 出现不同 md5',
    file: MAIN,
    from: "        index.by_fp[fp] = { ambiguous: true, md5: null, path: filePath || prev.path || null, t: Date.now() };",
    to: "        index.by_fp[fp] = { md5, path: filePath || prev.path || null, t: Date.now() };",
  },
  {
    label: 'last-doc 丢掉映射 md5',
    expect: '映射已知：file_md5 不再为 null',
    file: DR,
    from: "            file_md5: folder.fileMd5 || folder._identityMd5 || null,",
    to: "            file_md5: folder.fileMd5 || null,",
  },
  {
    label: '密码又加回 3 次上限',
    expect: '密码逻辑无次数上限', file: PWD,
    from: '            const incorrect = !!(pwd && pwd.length);',
    to: '            if (asked >= 3) return { doc: null, cancelled: false };\n            const incorrect = !!(pwd && pwd.length);',
  },
  {
    label: '密码提示又出现次数上限',
    expect: '密码提示不含次数上限', file: ZH,
    from: '"enterPassword": "请输入密码以打开此文档",',
    to: '"enterPassword": "请输入密码以打开此文档（最多可尝试 {n} 次）",',
  },
  {
    label: 'Rust 增量 Md5 结构被改名',
    expect: 'Rust 提供增量 Md5', file: MD5,
    from: 'pub struct Md5 {', to: 'pub struct Md5Renamed {',
  },
  {
    label: '大纲递归不再限深（深树爆栈）',
    expect: '超深大纲不爆栈', file: OUTL,
    from: 'function _outline_can_nest(depth) {\n    return depth < MAX_OUTLINE_DEPTH;\n}',
    to: 'function _outline_can_nest(depth) {\n    return true;\n}',
  },
  {
    label: '大纲渲染层不再限深',
    expect: '渲染层用同一个深度边界', file: OUTL,
    from: 'const has_children = _outline_can_nest(depth) && Array.isArray(item.items) && item.items.length > 0;',
    to: 'const has_children = Array.isArray(item.items) && item.items.length > 0;',
  },
  {
    label: '会话密码缓存不再设上限',
    expect: '密码缓存不超过上限', file: PWD,
    from: '            while (map.size > cap) map.delete(map.keys().next().value);',
    to: '',
  },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-cache-id-mut-'));
for (const f of FILES) {
  fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
  fs.writeFileSync(path.join(tmp, f), ORIG[f], 'utf8');
}
fs.mkdirSync(path.dirname(path.join(tmp, H)), { recursive: true });
fs.copyFileSync(H, path.join(tmp, H));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmp, 'tests', '_reader-source.mjs'));

let pass = 0, fail = 0;
for (const m of MUT) {
  const hits = ORIG[m.file].split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次`);
    continue;
  }
  for (const f of FILES) fs.writeFileSync(path.join(tmp, f), ORIG[f], 'utf8');
  fs.writeFileSync(path.join(tmp, m.file), ORIG[m.file].replace(m.from, m.to), 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [H], { cwd: tmp, encoding: 'utf8', timeout: 60000 });
  } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log(`PASS  ${m.label}`); }
  else { fail++; console.log(`FAIL  ${m.label} 没抓到（预期 ${m.expect}）`); }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
