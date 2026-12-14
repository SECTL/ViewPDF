/**
 * file-properties-mutation.mjs —— 文件属性入口守卫的变异自检
 *
 * 把相关源码复制到 os.tmpdir() 的隔离副本，逐个破坏，再跑
 * tests/file-properties.mjs，确认每条守卫真的会变红。仓库源码只读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const FILES = [
  'src/index.html',
  'src/init.js',
  'src/main.js',
  'src/modules/pdf/document_reader.js',
  'src/modules/pdf/doc-info.js',
  ...fs.readdirSync('src/locales').filter(f => f.endsWith('.json')).map(f => `src/locales/${f}`),
];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
// 阅读器源码已拆分：这一项换成全部 reader 模块的拼接源码（变异锚点照旧唯一匹配）。
ORIG['src/modules/pdf/document_reader.js'] = read_reader_source();
const I = FILES[0], N = FILES[1], M = FILES[2], R = FILES[3], D = FILES[4];
const ZH = 'src/locales/zh-CN.json';
const H = 'tests/file-properties.mjs';

const MUT = [
  {
    label: '入口又搬回主页侧边栏',
    expect: '入口不在主页侧边栏', file: I,
    from: '<div class="sidebar-footer">',
    to: '<div class="sidebar-footer"><button class="sidebar-item" id="sideDocInfo">',
  },
  {
    label: '文件行不再有点击绑定',
    expect: '每个文件行都有属性按钮', file: N,
    from: "btnInfo.addEventListener('click', (e) => {", to: "btnInfo.addEventListener('mouseenter', (e) => {",
  },
  {
    label: '按钮改指到别的函数',
    expect: '属性按钮调用 main_show_file_info', file: N,
    from: 'window.main_show_file_info?.(entry.path);', to: 'window.do_other_thing?.(entry.path);',
  },
  {
    label: '函数改名（init.js 调用落空）',
    expect: 'main.js 定义 main_show_file_info', file: M,
    from: 'async function main_show_file_info(filePath) {', to: 'async function main_show_something(filePath) {',
  },
  {
    label: '已打开文档不再复用重载入口',
    expect: '已打开的文档复用重载入口', file: M,
    from: '} else if (!(await main_ensure_folder_doc(folder))) {', to: '} else if (false) {',
  },
  {
    label: '未打开文档不再取来源',
    expect: '未打开的文档走来源获取', file: M,
    from: 'const source = await main_get_pdf_source(filePath);', to: 'const source = null;',
  },
  {
    label: '关闭不再销毁临时文档',
    expect: '关闭时销毁临时文档', file: M,
    from: '        try { transient.doc.destroy?.(); } catch (_) {}', to: '        try { void 0; } catch (_) {}',
  },
  {
    label: '关闭不再清会话密码',
    expect: '关闭时清除会话密码', file: M,
    from: '        transient = null;\n        main_clear_doc_password(filePath);',
    to: '        transient = null;',
  },
  {
    label: 'Word 也去硬读 PDF 来源',
    expect: 'Word：不读 PDF 来源', file: M,
    from: `if (isWord) {
                main_show_error_dialog(
                    title,`,
    to: `if (false) {
                main_show_error_dialog(
                    title,`,
  },
  {
    label: '对话框不再回调关闭',
    expect: '对话框支持关闭回调', file: D,
    from: "        try { current.onClose?.(); } catch (_) {}", to: '',
  },
  {
    label: '阅读器里又冒出属性按钮',
    expect: '阅读器里没有属性按钮', file: R,
    from: '        this._outline_ctrl = null;', to: '        this._outline_ctrl = null;\n        const drBtnDocInfo = 1; void drBtnDocInfo;',
  },
  {
    label: '中文语言包丢「文件属性」',
    expect: 'zh-CN reader.fileProperties', file: ZH,
    from: '"fileProperties": "文件属性",', to: '"filePropertiesDeleted": "文件属性",',
  },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'file-props-mut-'));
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