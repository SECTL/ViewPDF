// 断言 filetype-elevated.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/filetype-elevated.mjs';
const FILES = [
  'src-tauri/src/lib.rs',
  'src-tauri/src/filetype_elevated.rs',
  'src/modules/settings/settings.js',
  ...['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU']
    .map(l => 'src/locales/' + l + '.json'),
];
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ft-elev-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const ORIG = {};
for (const f of FILES) {
  const dst = path.join(tmpDir, f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(f, dst);
  ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
}

const M = [
  {
    label: '提权参数被改名（子进程入口收不到请求）',
    expect: '专用参数 --set-filetypes',
    file: 'src-tauri/src/filetype_elevated.rs',
    from: 'const FLAG_ARG: &str = "--set-filetypes";',
    to: 'const FLAG_ARG: &str = "--set-file-types";',
  },
  {
    label: 'runas 被换成 open（不弹 UAC、提权失效）',
    expect: '用 runas 动词提权',
    file: 'src-tauri/src/filetype_elevated.rs',
    from: 'let verb_w = wide("runas");',
    to: 'let verb_w = wide("open");',
  },
  {
    label: '子进程入口从 app_init_run 移除（参数永远不被处理）',
    expect: 'maybe_run_arg 在 Tauri 初始化之前',
    file: 'src-tauri/src/lib.rs',
    from: '    filetype_elevated::maybe_run_arg();\n',
    to: '',
  },
  {
    label: 'IPC 退回直接写入（不再提权）',
    expect: 'IPC 走提权路径',
    file: 'src-tauri/src/lib.rs',
    from: 'let report = filetype_elevated::run_elevated(&resource_dir)?;',
    to: 'let report = FiletypeReport { ok: true, message: String::new() };',
  },
  {
    label: '前端 PDF 不再识别 UAC 取消（误报为设置失败）',
    expect: 'PDF 与 Word 两处都处理（2 次）',
    file: 'src/modules/settings/settings.js',
    from: `                console.error('设置 PDF 默认打开方式:', e);
                const errMsg = String(e?.message || e || '');
                if (errMsg.includes('UAC_CANCELLED')) {`,
    to: `                console.error('设置 PDF 默认打开方式:', e);
                const errMsg = String(e?.message || e || '');
                if (false) {`,
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const orig = ORIG[m.file];
  const hits = orig.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  const mutated = orig.replace(m.from, m.to);
  if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
  fs.writeFileSync(path.join(tmpDir, m.file), mutated, 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
  fs.writeFileSync(path.join(tmpDir, m.file), orig, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
