// 断言 legacy-install.mjs 的守卫都能被变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/legacy-install.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(HARNESS, path.join(tmpDir, HARNESS));
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri/src/lib.rs'));
fs.cpSync('src-tauri/src/legacy_cleanup.rs', path.join(tmpDir, 'src-tauri/src/legacy_cleanup.rs'));

const M = [
  { label: 'linux 也显示', expect: 'linux 即使 Rust 报 true 也不显示',
    file: 'src/modules/update/legacy-install.js',
    from: 'return !!(platform === \'windows\' && result === true);', to: 'return !!result;' },
  { label: '检测值不要求是 true', expect: '检测返回非布尔 → 不显示（保守）',
    file: 'src/modules/update/legacy-install.js',
    from: 'return !!(platform === \'windows\' && result === true);', to: 'return platform === \'windows\' && !!result;' },
  { label: '控制器不读平台', expect: '调用了 app_fetch_platform',
    file: 'src/modules/update/legacy-install.js',
    from: "const p = platform || (invoke ? await invoke('app_fetch_platform') : '');",
    to: "const p = platform || 'windows';" },
  { label: '检测失败也显示', expect: '检测失败 → 静默不显示',
    file: 'src/modules/update/legacy-install.js',
    from: '        visible = false;\n      }\n      const node = banner();', to: '        visible = true;\n      }\n      const node = banner();' },
  { label: 'command 不注册', expect: 'command 已注册',
    file: 'src-tauri/src/lib.rs',
    from: 'update_check_legacy_install,', to: '/* MUT */,' },
  { label: '不查 WOW6432Node', expect: 'WOW6432Node 32 位视图也查',
    file: 'src-tauri/src/lib.rs',
    from: 'SOFTWARE\\\\WOW6432Node\\\\Microsoft\\\\Windows\\\\CurrentVersion\\\\Uninstall',
    to: 'SOFTWARE\\\\MUTATED\\\\Windows\\\\CurrentVersion\\\\Uninstall' },
  { label: '只匹配 ViewPDF 不匹配 ViewStage', expect: '匹配 ViewStage',
    file: 'src-tauri/src/lib.rs',
    from: 'lower.contains("viewpdf") || lower.contains("viewstage")', to: 'lower.contains("viewpdf")' },
  { label: 'fallback 返回 true', expect: '非 Windows 有 fallback 返回 false',
    file: 'src-tauri/src/lib.rs',
    from: 'fn has_legacy_viewpdf_uninstall_entry() -> bool {\n    false\n}',
    to: 'fn has_legacy_viewpdf_uninstall_entry() -> bool {\n    true\n}' },
  { label: 'settings 不 import 控制器', expect: 'settings import 控制器',
    file: 'src/modules/settings/settings.js',
    from: 'import { create_legacy_install_controller } from \'../update/legacy-install.js\';', to: '/* MUT */' },
  { label: 'setupCheckUpdate 不调用检测', expect: 'setupCheckUpdate 调 check',
    file: 'src/modules/settings/settings.js',
    from: '_legacyCtl.check();', to: '/* MUT */' },
  { label: '提示 DOM 不默认隐藏', expect: '提示 DOM 默认隐藏',
    file: 'src/modules/settings/settings-panel.js',
    from: 'id="legacyInstallHint" style="display:none"', to: 'id="legacyInstallHint"' },
  { label: '某个语言包漏 key', expect: 'de-DE.json 含 legacyInstallHint',
    file: 'src/locales/de-DE.json',
    from: '"legacyInstallHint"', to: '"mutatedLegacyHint"' },

  // ── 清理按钮 / 提权清理 ──
  { label: '按钮不随横幅显示', expect: '有残留：按钮同步显示',
    file: 'src/modules/update/legacy-install.js',
    from: "if (btn) btn.style.display = visible ? '' : 'none';", to: "if (btn) btn.style.display = 'none';" },
  { label: '按钮不绑 click', expect: '按钮只绑一次 click',
    file: 'src/modules/update/legacy-install.js',
    from: "btn.addEventListener('click', () => { void api.cleanup(); });", to: '/* MUT */' },
  { label: '确认框取消也照清不误', expect: '取消时不调 legacy_cleanup_run',
    file: 'src/modules/update/legacy-install.js',
    from: 'if (!approved) return false;', to: 'if (false) return false;' },
  { label: 'UAC 取消不提示', expect: 'UAC 取消有提示',
    file: 'src/modules/update/legacy-install.js',
    from: "notify(tr('settings.legacyCleanupUacCancelled', '已取消权限确认，未做任何清理。'));", to: '/* MUT */' },
  { label: '早退入口被删（会开出第二个窗口）', expect: '早退入口在 app_init_run 顶部',
    file: 'src-tauri/src/lib.rs',
    from: 'legacy_cleanup::maybe_run_arg();', to: '/* MUT */' },
  { label: '提权 verb 改成 open（不再 UAC）', expect: '提权只弹一次 UAC',
    file: 'src-tauri/src/legacy_cleanup.rs',
    from: 'wide("runas")', to: 'wide("open")' },
  { label: '不再删注册表子键', expect: '无文件 → 直接删注册表子键',
    file: 'src-tauri/src/legacy_cleanup.rs',
    from: 'parent.delete_subkey(key)', to: 'parent.delete_subkey_unused(key)' },
  { label: '报告结构不能反序列化', expect: '报告结构能跨进程序列化',
    file: 'src-tauri/src/legacy_cleanup.rs',
    from: 'derive(Debug, Default, Serialize, serde::Deserialize)', to: 'derive(Debug, Default, Serialize)' },
  { label: '面板按钮被删', expect: '横幅里有清理按钮',
    file: 'src/modules/settings/settings-panel.js',
    from: 'id="btnLegacyCleanup"', to: 'id="mutBtn"' },
  { label: '按钮文案缺 i18n', expect: 'en-US.json 含 6 个清理文案',
    file: 'src/locales/en-US.json',
    from: '"legacyCleanupButton"', to: '"mutatedCleanupButton"' },
];

for (const f of new Set(M.map(x => x.file))) {
  const dest = path.join(tmpDir, f);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(f, dest);
}

let pass = 0, fail = 0;
for (const m of M) {
  // 每次重拷还原
  const dest = path.join(tmpDir, m.file);
  fs.cpSync(m.file, dest);
  const src = fs.readFileSync(dest, 'utf8');
  if (!src.includes(m.from)) {
    console.log(`FAIL  ${m.label}  (锚点未找到)`); fail++; continue;
  }
  fs.writeFileSync(dest, src.replace(m.from, m.to));
  let out = '', code = 0;
  try {
    out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || ''); code = e.status ?? 1;
  }
  const red = code !== 0 && out.includes('FAIL  ' + m.expect);
  if (red) { pass++; console.log(`PASS  ${m.label}`); }
  else { fail++; console.log(`FAIL  ${m.label}  (未触发 ${m.expect}, code=${code})`); }
}

console.log(`\n${pass} passed, ${fail} failed (${M.length} mutations)`);
fs.rmSync(tmpDir, { recursive: true, force: true });
if (fail) process.exit(1);
