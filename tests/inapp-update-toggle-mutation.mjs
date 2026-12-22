// 断言 inapp-update-toggle.mjs 的守卫都能被变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/inapp-update-toggle.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inapp-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(HARNESS, path.join(tmpDir, HARNESS));
for (const f of [
  'src', '.github',
]) fs.cpSync(f, path.join(tmpDir, f), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri/src/lib.rs'));

const M = [
  { label: 'Rust 默认改为 false', expect: 'Rust 默认值 inAppUpdate: true',
    file: 'src-tauri/src/lib.rs', from: '"inAppUpdate": true', to: '"inAppUpdate": false' },
  { label: '判据忽略 enabled', expect: '开关关 → 旧路径',
    file: 'src/modules/update/update.js',
    from: 'enabled === true &&', to: 'true && /* MUT */' },
  { label: 'startDownload 不读开关（恒开）', expect: 'startDownload 读 window 全局并传入',
    file: 'src/modules/update/update.js',
    from: 'const inAppUpdate = window.__inAppUpdateEnabled !== false;', to: 'const inAppUpdate = true; /* MUT */' },
  { label: 'init 不落位开关', expect: 'init.js 落位 window.__inAppUpdateEnabled（默认 true）',
    file: 'src/init.js',
    from: 'window.__inAppUpdateEnabled = settings.inAppUpdate !== false;', to: '/* MUT */' },
  { label: 'main 不同步开关', expect: 'main.js settings-changed 同步开关',
    file: 'src/main.js',
    from: 'window.__inAppUpdateEnabled = settings.inAppUpdate !== false;', to: '/* MUT */' },
  { label: '回显用 === true（默认关）', expect: '开发者选项回显用 !== false（默认开）',
    file: 'src/modules/developer/developer-options.js',
    from: 'savedInAppUpdate = s.inAppUpdate !== false;', to: 'savedInAppUpdate = s.inAppUpdate === true;' },
  { label: '保存用错 key', expect: '开发者选项保存 inAppUpdate',
    file: 'src/modules/developer/developer-options.js',
    from: 'saveDeveloperSetting({ inAppUpdate: toggle.checked })', to: 'saveDeveloperSetting({ inAppUpdateEnabled: toggle.checked })' },
  { label: '开发者选项开关去掉', expect: '开发者选项有开关 DOM',
    file: 'src/modules/developer/developer-options.js',
    from: "id: 'devInAppUpdateToggle'", to: "id: 'mutToggle'" },
  { label: '某语言包漏 key', expect: 'de-DE.json 含 inAppUpdate + hint',
    file: 'src/locales/de-DE.json', from: '"inAppUpdate": "App-interne Aktualisierung",', to: '"mutatedInApp": "x",' },
  { label: '更新通道退回原生下拉', expect: '更新通道用自定义下拉框',
    file: 'src/modules/settings/settings-panel.js',
    from: 'class="sp-custom-select" id="updateChannelSelect"', to: 'class="sp-select-native" id="updateChannelSelect"' },
  { label: '更新通道选项丢 data-value', expect: '更新通道选项带 data-value',
    file: 'src/modules/settings/settings-panel.js',
    from: 'data-value="prerelease"', to: 'data-value="mutated"' },
  { label: '_update_channel 不读 sp-selected', expect: '_update_channel 从 sp-selected 读 data-value',
    file: 'src/modules/settings/settings.js',
    from: "querySelector('.sp-select-option.sp-selected')", to: "querySelector('.mutated')" },
];

for (const f of new Set(M.map(x => x.file))) {
  const dest = path.join(tmpDir, f);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.cpSync(f, dest);
}

let pass = 0, fail = 0;
for (const m of M) {
  const dest = path.join(tmpDir, m.file);
  fs.cpSync(m.file, dest);
  const src = fs.readFileSync(dest, 'utf8');
  if (!src.includes(m.from)) { console.log(`FAIL  ${m.label}  (锚点未找到)`); fail++; continue; }
  fs.writeFileSync(dest, src.replace(m.from, m.to));
  let out = '', code = 0;
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }); }
  catch (e) { out = (e.stdout||'') + (e.stderr||''); code = e.status ?? 1; }
  const red = code !== 0 && out.includes('FAIL  ' + m.expect);
  if (red) { pass++; console.log(`PASS  ${m.label}`); }
  else { fail++; console.log(`FAIL  ${m.label}  (未触发 ${m.expect}, code=${code})`); }
}

console.log(`\n${pass} passed, ${fail} failed (${M.length} mutations)`);
fs.rmSync(tmpDir, { recursive: true, force: true });
if (fail) process.exit(1);
