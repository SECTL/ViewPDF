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
ok('匹配 ViewStage', /lower\.contains\("viewstage"\)/.test(rust));
ok('非 Windows 有 fallback 返回 false', /fn has_legacy_viewpdf_uninstall_entry\(\)\s*->\s*bool\s*\{\s*false\s*\}/.test(rust));
ok('只提示不自动卸载（无 schtasks/卸载执行）', !/schtasks|\/S\"\s/.test(rust.slice(rust.indexOf('has_legacy_viewpdf_uninstall_entry'), rust.indexOf('has_legacy_viewpdf_uninstall_entry') + 1200)));

/* ══════════ 4. 前端接线 ══════════ */
console.log('\n=== 4. 接线 ===');
const settings = strip(read('src/modules/settings/settings.js'));
ok('settings import 控制器', /import\s*\{[^}]*create_legacy_install_controller[^}]*\}\s*from\s*'[^']*legacy-install\.js'/.test(settings));
ok('setupCheckUpdate 调 check', /function setupCheckUpdate\(\)[\s\S]{0,200}?_legacyCtl\.check\(\)/.test(settings));
ok('控制器实例是单例（模块级 const）', /const _legacyCtl\s*=\s*create_legacy_install_controller\(\)/.test(settings));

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

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
  process.exit(1);
}
