/**
 * inapp-update-toggle.mjs —— 应用内快捷更新开关的执行型守卫
 *
 * 用法：node tests/inapp-update-toggle.mjs
 *
 * 真跑 resolve_update_route（带 enabled）和 startDownload（mock window + IPC），
 * 验证开关关闭时即使 stable+windows+有更新也走旧完整安装包路径。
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

/* ══════════ 0. 加载真实模块（mock window） ══════════ */
const calls = [];
let invokeImpl = async (cmd, args) => { calls.push([cmd, args]); return undefined; };
globalThis.window = {
  __TAURI__: {
    core: { invoke: (...a) => invokeImpl(...a) },
    event: { listen: async () => () => {} },
  },
  __inAppUpdateEnabled: true,
};
const { resolve_update_route, startDownload } = await import('../src/modules/update/update.js');
const { UPDATER_MARK } = await import('../src/modules/update/updater.js');

const base = {
  current_is_prerelease: false,
  channel: 'stable',
  has_update: true,
  package: { file_name: 'v.exe', $id: 'p1' },
  latest_tag: 'v1.0.0',
};

/* ══════════ 1. 纯函数判据 ══════════ */
console.log('=== 1. resolve_update_route(enabled) ===');
ok('stable+windows+开关开 → updater', resolve_update_route(base, 'windows', true) === true);
ok('开关关 → 旧路径', resolve_update_route(base, 'windows', false) === false);
ok('开关默认开（省略）→ updater', resolve_update_route(base, 'windows') === true);
ok('开关非布尔 → 保守旧路径', resolve_update_route(base, 'windows', 1) === false);
ok('开关关 + beta → 旧路径', resolve_update_route({ ...base, current_is_prerelease: true }, 'windows', false) === false);

/* ══════════ 2. startDownload 真跑（开关经 window 全局） ══════════ */
console.log('\n=== 2. startDownload 经 window.__inAppUpdateEnabled ===');
const setupInvoke = (platform) => async (cmd, args) => {
  calls.push([cmd, args]);
  if (cmd === 'app_fetch_platform') return platform;
  if (cmd === 'updater_prepare') return { version: '1.0.0' };
  if (cmd === 'update_download_file') return 'C:\\updates\\v.exe';
  return undefined;
};

{
  calls.length = 0;
  window.__inAppUpdateEnabled = true;
  invokeImpl = setupInvoke('windows');
  const r = await startDownload(base);
  eq('开关开 → 哨兵', r, UPDATER_MARK);
  ok('开关开 → 调 updater_prepare', calls.some(([c]) => c === 'updater_prepare'));
}
{
  calls.length = 0;
  window.__inAppUpdateEnabled = false;
  invokeImpl = setupInvoke('windows');
  const r = await startDownload(base);
  eq('开关关 → 真实文件路径（旧路径）', r, 'C:\\updates\\v.exe');
  ok('开关关 → 不调 updater_prepare', !calls.some(([c]) => c === 'updater_prepare'));
  ok('开关关 → 调 update_download_file', calls.some(([c]) => c === 'update_download_file'));
}
{
  calls.length = 0;
  delete window.__inAppUpdateEnabled;
  invokeImpl = setupInvoke('windows');
  const r = await startDownload(base);
  eq('全局未设 → 默认开启 → 哨兵', r, UPDATER_MARK);
}

/* ══════════ 3. 接线守卫 ══════════ */
console.log('\n=== 3. 接线 ===');
const rust = strip(read('src-tauri/src/lib.rs'));
ok('Rust 默认值 inAppUpdate: true', /"inAppUpdate"\s*:\s*true/.test(rust));

const init = strip(read('src/init.js'));
ok('init.js 落位 window.__inAppUpdateEnabled（默认 true）',
  /window\.__inAppUpdateEnabled\s*=\s*settings\.inAppUpdate\s*!==\s*false/.test(init));

const main = strip(read('src/main.js'));
ok('main.js settings-changed 同步开关',
  /settings\.inAppUpdate\s*!==\s*undefined/.test(main) &&
  /window\.__inAppUpdateEnabled\s*=\s*settings\.inAppUpdate\s*!==\s*false/.test(main));

// 普通设置页不再暴露这个开关：默认开启，只在开发者选项里能改。
const settings = strip(read('src/modules/settings/settings.js'));
const panel = read('src/modules/settings/settings-panel.js');
ok('普通设置页删掉了开关', !/inAppUpdateToggle/.test(settings) && !/id="inAppUpdateToggle"/.test(panel));

const dev = strip(read('src/modules/developer/developer-options.js'));
ok('开发者选项回显用 !== false（默认开）',
  /savedInAppUpdate\s*=\s*s\.inAppUpdate\s*!==\s*false/.test(dev));
ok('开发者选项保存 inAppUpdate',
  /saveDeveloperSetting\(\{\s*inAppUpdate:\s*toggle\.checked\s*\}\)/.test(dev));
ok('开发者选项有开关 DOM', /id:\s*'devInAppUpdateToggle'/.test(dev));
ok('开发者选项文案走 i18n',
  /_tk\('developer\.inAppUpdate'\)/.test(dev) && /_tk\('developer\.inAppUpdateHint'\)/.test(dev));
// 更新通道用自有下拉框（与其余设置项一致），不是原生 select
ok('更新通道用自定义下拉框', /id="updateChannelSelect"[^>]*class="sp-custom-select"/.test(panel) || /class="sp-custom-select" id="updateChannelSelect"/.test(panel));
ok('没有原生 sp-select-native 下拉', !/id="updateChannelSelect"[^>]*class="sp-select-native"/.test(panel));
ok('更新通道选项带 data-value', /data-value="stable"[^>]*data-i18n="settings\.channelStable"/.test(panel) &&
  /data-value="prerelease"[^>]*data-i18n="settings\.channelPrerelease"/.test(panel));

const settingsForChannel = strip(read('src/modules/settings/settings.js'));
ok('_update_channel 从 sp-selected 读 data-value',
  /querySelector\('\.sp-select-option\.sp-selected'\)/.test(settingsForChannel) &&
  /dataset\.value === 'prerelease'/.test(settingsForChannel));
ok('通道选项点击保存 updateChannel',
  /settings_save_all_local\(\{\s*updateChannel:\s*channel\s*\}\)/.test(settingsForChannel));

const updateSrc = strip(read('src/modules/update/update.js'));
ok('startDownload 读 window 全局并传入',
  /window\.__inAppUpdateEnabled\s*!==\s*false/.test(updateSrc) &&
  /resolve_update_route\(result, platform, inAppUpdate\)/.test(updateSrc));
ok('resolve_update_route 的 enabled 判据在',
  /enabled\s*===\s*true\s*&&/.test(updateSrc));

/* ══════════ 4. i18n × 9 ══════════ */
console.log('\n=== 4. i18n ===');
const locales = fs.readdirSync('src/locales').filter(f => f.endsWith('.json'));
eq('9 种语言', locales.length, 9);
for (const f of locales) {
  const j = JSON.parse(read('src/locales/' + f));
  ok(`${f} 含 inAppUpdate + hint`,
    typeof j.developer?.inAppUpdate === 'string' && j.developer.inAppUpdate.length > 0 &&
    typeof j.developer?.inAppUpdateHint === 'string' && j.developer.inAppUpdateHint.length > 0);
  ok(`${f} 设置页不再残留旧 key`,
    j.settings?.inAppUpdate === undefined && j.settings?.inAppUpdateHint === undefined);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
  process.exit(1);
}
