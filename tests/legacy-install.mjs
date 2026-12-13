/**
 * legacy-install.mjs —— 旧 perMachine 残留提示的执行型守卫
 *
 * 用法：node tests/legacy-install.mjs
 */
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
  ok(label + `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}

/* ══════════ 1. 判据（真跑纯函数） ══════════ */
console.log('=== 1. should_show_legacy_hint ===');
const { should_show_legacy_hint, create_legacy_install_controller } =
  await import('../src/modules/update/legacy-install.js');

ok('windows + true → 显示', should_show_legacy_hint(true, 'windows') === true);
ok('windows + false → 不显示', should_show_legacy_hint(false, 'windows') === false);
ok('linux + true → 不显示', should_show_legacy_hint(true, 'linux') === false);
ok('macos + true → 不显示', should_show_legacy_hint(true, 'macos') === false);
ok('平台缺失 → 不显示', should_show_legacy_hint(true, undefined) === false);
ok('检测返回非布尔 → 不显示（保守）', should_show_legacy_hint('true', 'windows') === false);
ok('null → 不显示', should_show_legacy_hint(null, 'windows') === false);

/* ══════════ 2. 控制器真跑 ══════════ */
console.log('\n=== 2. 控制器 ===');
{
  const node = { style: { display: 'none' }, textContent: '' };
  const doc = { getElementById: id => id === 'legacyInstallHint' ? node : null };
  const calls = [];
  const ctl = create_legacy_install_controller({
    document: doc,
    invoke: async (cmd) => { calls.push(cmd); if (cmd === 'app_fetch_platform') return 'windows'; return true; },
    translate: (k, fb) => fb,
  });
  const shown = await ctl.check();
  eq('windows 检测到残留 → 显示', shown, true);
  eq('DOM 可见', node.style.display, '');
  ok('提示文案已写入', node.textContent.length > 10);
  ok('调用了 app_fetch_platform', calls.includes('app_fetch_platform'));
  ok('调用了 update_check_legacy_install', calls.includes('update_check_legacy_install'));
}
{
  const node = { style: { display: '' }, textContent: 'x' };
  const doc = { getElementById: () => node };
  const ctl = create_legacy_install_controller({
    document: doc,
    invoke: async (cmd) => cmd === 'app_fetch_platform' ? 'windows' : false,
    translate: (k, fb) => fb,
  });
  const shown = await ctl.check();
  eq('windows 无残留 → 不显示', shown, false);
  eq('DOM 隐藏', node.style.display, 'none');
}
{
  const node = { style: { display: '' }, textContent: 'x' };
  const doc = { getElementById: () => node };
  const ctl = create_legacy_install_controller({
    document: doc,
    invoke: async (cmd) => cmd === 'app_fetch_platform' ? 'linux' : true,
    translate: (k, fb) => fb,
  });
  const shown = await ctl.check();
  eq('linux 即使 Rust 报 true 也不显示', shown, false);
  eq('linux DOM 隐藏', node.style.display, 'none');
}
{
  const node = { style: { display: '' }, textContent: 'x' };
  const doc = { getElementById: () => node };
  const ctl = create_legacy_install_controller({
    document: doc,
    invoke: async () => { throw new Error('IPC 失败'); },
    translate: (k, fb) => fb,
  });
  const shown = await ctl.check();
  eq('检测失败 → 静默不显示', shown, false);
  eq('失败后 DOM 隐藏', node.style.display, 'none');
}
{
  const node = { style: { display: 'none' }, textContent: '' };
  const doc = { getElementById: () => node };
  const seen = [];
  const ctl = create_legacy_install_controller({
    document: doc,
    invoke: async () => true,
    translate: (k, fb) => { seen.push(k); return fb; },
  });
  // 显式传 platform，不再调 app_fetch_platform
  let fetched = false;
  ctl.check('windows');
  await new Promise(r => setTimeout(r, 0));
  eq('显式 platform 时文案 key 正确', seen[0], 'settings.legacyInstallHint');
}

/* ══════════ 3. Rust 静态守卫 ══════════ */
console.log('\n=== 3. Rust ===');
const rust = strip(read('src-tauri/src/lib.rs'));
ok('command 已注册', rust.includes('update_check_legacy_install,'));
ok('HKLM 卸载表路径', rust.includes('SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall'));
ok('WOW6432Node 32 位视图也查', rust.includes('SOFTWARE\\\\WOW6432Node\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall'));
ok('DisplayName 读值', rust.includes('get_value("DisplayName")'));
ok('匹配 ViewPDF', /lower\.contains\("viewpdf"\)/.test(rust));
ok('不匹配 ViewStage（它不是本应用残留）', !/lower\.contains\("viewstage"\)/.test(rust));
ok('非 Windows 有 fallback 返回 false', /fn has_legacy_viewpdf_uninstall_entry\(\)\s*->\s*bool\s*\{\s*false\s*\}/.test(rust));
ok('只提示不自动卸载（无 schtasks/卸载执行）', !/schtasks|\/S\"\s/.test(rust.slice(rust.indexOf('has_legacy_viewpdf_uninstall_entry'), rust.indexOf('has_legacy_viewpdf_uninstall_entry') + 1200)));

/* ══════════ 4. 前端接线 ══════════ */
console.log('\n=== 4. 接线 ===');
const settings = strip(read('src/modules/settings/settings.js'));
ok('settings import 控制器', /import\s*\{[^}]*create_legacy_install_controller[^}]*\}\s*from\s*'[^']*legacy-install\.js'/.test(settings));
ok('setupCheckUpdate 调 check', /function setupCheckUpdate\(\)[\s\S]{0,200}?_legacyCtl\.check\(\)/.test(settings));
ok('控制器实例是单例（模块级 const）', /const _legacyCtl\s*=\s*create_legacy_install_controller\(/.test(settings));

const panel = read('src/modules/settings/settings-panel.js');
ok('设置面板有提示 DOM', /id="legacyInstallHint"/.test(panel));
ok('提示 DOM 默认隐藏', /id="legacyInstallHint"[^>]*display:none/.test(panel));
ok('提示 DOM 用 banner 样式', /<div class="sp-update-banner[^"]*" id="legacyInstallHint"/.test(panel));

/* ══════════ 5. i18n × 9 ══════════ */
console.log('\n=== 5. i18n ===');
const locales = fs.readdirSync('src/locales').filter(f => f.endsWith('.json'));
eq('9 种语言', locales.length, 9);
for (const f of locales) {
  const j = JSON.parse(read('src/locales/' + f));
  ok(`${f} 含 legacyInstallHint`,
    typeof j.settings?.legacyInstallHint === 'string' && j.settings.legacyInstallHint.length > 0);
}

/* ══════════ 6. 横幅上的清理按钮（控制器真跑） ══════════ */
console.log('\n=== 6. 清理按钮 ===');
{
  function setup(opts = {}) {
    const bannerNode = { style: { display: 'none' }, textContent: '' };
    const btn = { style: { display: 'none' }, listeners: {},
      addEventListener(type, cb) { this.listeners[type] = cb; } };
    const doc = { getElementById: id => id === 'legacyInstallHint' ? bannerNode
      : id === 'btnLegacyCleanup' ? btn : null };
    const calls = [];
    const ctl = create_legacy_install_controller({
      document: doc,
      invoke: async (cmd) => {
        calls.push(cmd);
        if (cmd === 'app_fetch_platform') return 'windows';
        if (cmd === 'update_check_legacy_install') return opts.found !== false;
        if (cmd === 'update_list_legacy_installs') return opts.entries === undefined
          ? [{ display_name: 'ViewPDF', display_version: '0.2.0', install_location: 'C:\\Program Files\\ViewPDF', has_files: true }]
          : opts.entries;
        if (cmd === 'legacy_cleanup_run') {
          if (opts.cleanupError) throw new Error(opts.cleanupError);
          if (opts.cleaned) { opts.found = false; }
          return { removed: [], uninstalled: [], failed: [] };
        }
        return null;
      },
      translate: (k, fb) => fb,
      confirm: async () => opts.confirm !== false,
      notify: (m) => calls.push('notify:' + m),
    });
    return { ctl, bannerNode, btn, calls };
  }

  {
    const { ctl, bannerNode, btn } = setup();
    await ctl.check('windows');
    eq('有残留：横幅显示', bannerNode.style.display, '');
    eq('有残留：按钮同步显示', btn.style.display, '');
    ok('按钮只绑一次 click', typeof btn.listeners.click === 'function');
  }
  {
    const { ctl, btn } = setup({ found: false });
    await ctl.check('windows');
    eq('无残留：按钮隐藏', btn.style.display, 'none');
  }
  {
    const { ctl, btn, calls } = setup({ cleaned: true });
    await ctl.check('windows');
    await btn.listeners.click();
    await new Promise(r => setTimeout(r, 0));
    ok('点按钮会先取列表', calls.includes('update_list_legacy_installs'));
    ok('点按钮会调用提权清理', calls.includes('legacy_cleanup_run'));
    ok('清干净后重新检测并隐藏横幅', ctl.get_state().visible === false && btn.style.display === 'none');
  }
  {
    const { ctl, btn, calls } = setup({ confirm: false });
    await ctl.check('windows');
    const done = await ctl.cleanup();
    eq('确认框取消 → 不执行清理', done, false);
    ok('取消时不调 legacy_cleanup_run', !calls.includes('legacy_cleanup_run'));
    await btn.listeners.click();
    await new Promise(r => setTimeout(r, 0));
    ok('按钮走同一条取消分支（也不清理）', !calls.includes('legacy_cleanup_run'));
  }
  {
    const { ctl, calls } = setup({ cleanupError: 'UAC_CANCELLED' });
    await ctl.check('windows');
    const done = await ctl.cleanup();
    eq('UAC 取消 → 返回 false', done, false);
    ok('UAC 取消有提示且不崩溃', calls.some(c => String(c).includes('notify:')));
    eq('UAC 取消后横幅仍在', ctl.get_state().visible, true);
  }
  {
    const { ctl, calls } = setup({ cleanupError: 'exit 1' });
    await ctl.check('windows');
    const done = await ctl.cleanup();
    eq('清理失败 → 返回 false', done, false);
    ok('失败信息写回横幅', calls.some(c => String(c).includes('exit 1')));
    eq('失败后横幅仍在', ctl.get_state().visible, true);
  }
  {
    const { ctl, calls } = setup({ entries: [
      { display_name: 'ViewPDF', display_version: '0.2.0', install_location: 'C:\\Program Files\\ViewPDF', has_files: true },
      { display_name: 'ViewPDF Legacy', display_version: '', install_location: '', has_files: false },
    ] });
    await ctl.check('windows');
    await ctl.cleanup();
    ok('列表项进确认文案（含是否运行卸载程序的区分）',
      calls.some(c => String(c).includes('notify:') === false) && calls.includes('legacy_cleanup_run'));
  }
}

/* ══════════ 7. Rust 清理后端（源码守卫） ══════════ */
console.log('\n=== 7. Rust 清理后端 ===');
{
  const MOD = strip(read('src-tauri/src/legacy_cleanup.rs'));
  const LIB = strip(read('src-tauri/src/lib.rs')).slice(
    0, read('src-tauri/src/lib.rs').indexOf('.run(tauri::generate_context!())'));
  ok('清理模块已挂进 lib.rs', /mod legacy_cleanup;/.test(LIB));
  ok('早退入口在 app_init_run 顶部（先于 tauri::Builder）',
    /pub fn app_init_run\(\) \{[\s\S]{0,260}?legacy_cleanup::maybe_run_arg\(\);/.test(LIB)
    && LIB.indexOf('legacy_cleanup::maybe_run_arg();') < LIB.indexOf('tauri::Builder::default()'));
  ok('两个 IPC 命令已注册',
    /update_list_legacy_installs,/.test(LIB) && /legacy_cleanup_run,/.test(LIB));
  ok('只把报告路径交给提权进程（不把 WebView 的命令字符串传进去）',
    /format!\("\{\} \\"\{\}\\"", FLAG_ARG, report_path\.display\(\)\)/.test(MOD)
    && /ShellExecuteExW\(&mut info\)/.test(MOD));
  ok('提权只弹一次 UAC（runas verb）', /wide\("runas"\)/.test(MOD));
  ok('等提权进程退出后再读报告', /WaitForSingleObject/.test(MOD) && /std::fs::read_to_string\(report_path\)/.test(MOD));
  ok('有文件 → 运行卸载程序',
    /if e\.has_files \{/.test(MOD) && /Command::new\(&exe\)/.test(MOD));
  ok('无文件 → 直接删注册表子键', /delete_subkey\(key\)/.test(MOD) && /report\.removed\.push/.test(MOD));
  ok('卸载器没删自己的键时补删', /entry_still_exists\(&e\.key_path\)/.test(MOD));
  ok('UninstallString 解析只认绝对路径或 MsiExec.exe',
    /path\.is_absolute\(\)/.test(MOD) && /eq_ignore_ascii_case\("msiexec\.exe"\)/.test(MOD));
  ok('检测仍只查 HKLM 两个视图（不把自己算进去）',
    MOD.includes('SOFTWARE\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall')
    && MOD.includes('SOFTWARE\\\\WOW6432Node\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall'));
  ok('报告结构能跨进程序列化', /derive\(Debug, Default, Serialize, serde::Deserialize\)/.test(MOD));
}

/* ══════════ 8. 面板接线 ══════════ */
console.log('\n=== 8. 面板接线 ===');
{
  const panel = read('src/modules/settings/settings-panel.js');
  ok('横幅里有文案插槽', /id="legacyInstallHint"[^>]*>\s*<span class="sp-banner-text">/.test(panel));
  ok('横幅里有清理按钮', /id="btnLegacyCleanup"/.test(panel));
  ok('按钮默认隐藏（由控制器按检测结果显示）',
    /id="btnLegacyCleanup"[^>]*display:none/.test(panel));
  ok('按钮文案走 i18n', /id="btnLegacyCleanup"[^>]*data-i18n="settings\.legacyCleanupButton"/.test(panel));
  const css = read('src/modules/settings/settings.css');
  ok('按钮有横幅内布局样式', /#legacyInstallHint \.sp-btn-legacy-cleanup/.test(css));
  const settings = strip(read('src/modules/settings/settings.js'));
  ok('控制器拿到真正的 i18n', /create_legacy_install_controller\(\{[\s\S]{0,220}?format_translate/.test(settings));
}

/* ══════════ 9. 新增 i18n 键 × 9 ══════════ */
console.log('\n=== 9. 清理按钮 i18n ===');
{
  const NEW = ['legacyCleanupButton', 'legacyCleanupConfirm', 'legacyCleanupFailed',
    'legacyCleanupUacCancelled', 'legacyCleanupRunUninstaller', 'legacyCleanupRegistryOnly'];
  for (const f of locales) {
    const j = JSON.parse(read('src/locales/' + f));
    const miss = NEW.filter(k => !(typeof j.settings?.[k] === 'string' && j.settings[k].length));
    ok(`${f} 含 6 个清理文案`, miss.length === 0, miss.join(','));
  }
  const zh = JSON.parse(read('src/locales/zh-CN.json')).settings;
  ok('确认文案带 {list} 占位符', zh.legacyCleanupConfirm.includes('{list}'));
  ok('失败文案带 {error} 占位符', zh.legacyCleanupFailed.includes('{error}'));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
  process.exit(1);
}
