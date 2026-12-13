/**
 * filetype-elevated.mjs —— 「设为默认」提权子进程接线的守卫
 *
 * 需求：点「设置为默认」时弹 UAC，但**不重启主应用**。做法是同一个 exe 用
 * --set-filetypes 参数由 ShellExecuteExW(runas) 启动一个提权子进程，子进程在
 * Tauri init / 单例插件之前写注册表、写 JSON 报告后退出，主进程读报告。
 *
 * 用法：node tests/filetype-elevated.mjs
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

const LIB = fs.readFileSync('src-tauri/src/lib.rs', 'utf8').replace(/\r\n/g, '\n');
const MOD = fs.readFileSync('src-tauri/src/filetype_elevated.rs', 'utf8').replace(/\r\n/g, '\n');
const SET = fs.readFileSync('src/modules/settings/settings.js', 'utf8').replace(/\r\n/g, '\n');

/* ══════════ 1. 提权子进程模块 ══════════ */
console.log('=== 1. 提权子进程模块 ===');
ok('专用参数 --set-filetypes', /const FLAG_ARG: &str = "--set-filetypes";/.test(MOD));
ok('用 runas 动词提权', /wide\("runas"\)/.test(MOD) && /lpVerb = PCWSTR\(verb_w\.as_ptr\(\)\)/.test(MOD));
ok('启动的是当前 exe（不是新二进制）', /std::env::current_exe\(\)/.test(MOD));
ok('有界等待提权进程', /WaitForSingleObject\(HANDLE\(info\.hProcess\.0\), 60_000\)/.test(MOD));
ok('UAC 取消有专门错误码', /UAC_CANCELLED/.test(MOD));
ok('报告结构含 ok + message', /pub struct FiletypeReport \{[\s\S]*?pub ok: bool,[\s\S]*?pub message: String,/.test(MOD));
ok('子进程入口存在', /pub fn maybe_run_arg\(\)/.test(MOD));
ok('子进程执行完就 exit（不进 Tauri）', /std::process::exit\(0\)/.test(MOD));
ok('只传路径参数，不传命令字符串', /FLAG_ARG, report_path\.display\(\), resource_dir\.display\(\)/.test(MOD));

/* ══════════ 2. 主进程接线：不重启 ══════════ */
console.log('\n=== 2. 主进程接线 ===');
ok('lib.rs 注册了 filetype_elevated 模块', /mod filetype_elevated;/.test(LIB));
const init = LIB.slice(LIB.indexOf('pub fn app_init_run()'));
const before_tauri = init.slice(0, init.indexOf('use simplelog'));
ok('maybe_run_arg 在 Tauri 初始化之前', before_tauri.includes('filetype_elevated::maybe_run_arg();'));
ok('排在 legacy_cleanup 之后（两者都在最顶部）',
  before_tauri.indexOf('legacy_cleanup::maybe_run_arg()') < before_tauri.indexOf('filetype_elevated::maybe_run_arg()'));

const cmd_at = LIB.indexOf('async fn filetype_set_icons(app: tauri::AppHandle)');
ok('IPC 命令存在', cmd_at >= 0);
const cmd = LIB.slice(cmd_at, cmd_at + 700);
ok('IPC 走提权路径', cmd.includes('filetype_elevated::run_elevated(&resource_dir)'));
ok('IPC 根据报告返回成功/失败', /if report\.ok \{ Ok\(\(\)\) \} else \{ Err\(report\.message\) \}/.test(cmd));
ok('主进程不重启自身', !/app_restart|restart_app|std::process::exit/.test(cmd));
ok('旧直接写入函数已移除', !LIB.includes('fn filetype_set_icons_windows'));

/* ══════════ 3. 前端 UAC 取消提示 ══════════ */
console.log('\n=== 3. 前端提示 ===');
ok('settings.js 识别 UAC_CANCELLED', /includes\('UAC_CANCELLED'\)/.test(SET));
ok('PDF 与 Word 两处都处理（2 次）',
  (SET.match(/includes\('UAC_CANCELLED'\)/g) || []).length === 2);
ok('使用专用 i18n 文案', /settings\.setDefaultUacCancelled/.test(SET));
for (const loc of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU']) {
  const j = JSON.parse(fs.readFileSync('src/locales/' + loc + '.json', 'utf8'));
  ok(loc + ' 有 setDefaultUacCancelled 文案',
    typeof j.settings?.setDefaultUacCancelled === 'string' && j.settings.setDefaultUacCancelled.length > 0);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
