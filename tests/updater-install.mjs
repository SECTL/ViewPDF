/**
 * updater-install.mjs —— 应用内更新的执行型守卫
 *
 * 用法：node tests/updater-install.mjs
 *
 * 真跑 resolve_update_route（分流判据）和 update.js 的 startDownload/installDownload
 * （mock window.__TAURI__），再用静态守卫盯住 tauri.conf.json / lib.rs / CI 的接线。
 * 静态正则看不到控制流；这里凡是「哪条路径被走到」都靠真跑断言。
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

/* ══════════ 0. 模块加载（真实源码） ══════════ */
const updateSrc = read('src/modules/update/update.js');
const updaterSrc = read('src/modules/update/updater.js');

// 在 node:vm 沙箱里给 window 打桩，让 update.js / updater.js 真跑
const calls = [];
let invokeImpl = async (cmd, args) => { calls.push([cmd, args]); return undefined; };
globalThis.window = {
  __TAURI__: {
    core: { invoke: (...a) => invokeImpl(...a) },
    event: { listen: async () => () => {} },
  },
};

const { resolve_update_route, startDownload, installDownload } = await import('../src/modules/update/update.js');
const { UPDATER_MARK } = await import('../src/modules/update/updater.js');

/* ══════════ 1. 分流判据（纯函数，真跑） ══════════ */
console.log('=== 1. resolve_update_route ===');
const base = {
  current_is_prerelease: false,
  channel: 'stable',
  has_update: true,
  package: { file_name: 'v.exe', $id: 'p1' },
  latest_tag: 'v1.0.0',
};
ok('stable+windows → updater', resolve_update_route(base, 'windows') === true);
ok('beta 构建 → 旧路径', resolve_update_route({ ...base, current_is_prerelease: true }, 'windows') === false);
ok('prerelease 通道 → 旧路径', resolve_update_route({ ...base, channel: 'prerelease' }, 'windows') === false);
ok('linux → 旧路径', resolve_update_route(base, 'linux') === false);
ok('macos → 旧路径', resolve_update_route(base, 'macos') === false);
ok('已是最新 → 不触发', resolve_update_route({ ...base, has_update: false }, 'windows') === false);
ok('通道为空 → 不触发', resolve_update_route({ ...base, has_update: false, channel_empty: true }, 'windows') === false);
ok('current_is_prerelease 缺失 → 旧路径（保守）', resolve_update_route({ ...base, current_is_prerelease: undefined }, 'windows') === false);
ok('result 为空 → 旧路径', resolve_update_route(null, 'windows') === false);
ok('开关关闭 → 旧路径（即使 stable+windows+有更新）',
  resolve_update_route(base, 'windows', false) === false);
ok('开关默认开启（不传第三参数）', resolve_update_route(base, 'windows') === true);
ok('开关非布尔 → 旧路径（保守）', resolve_update_route(base, 'windows', 'true') === false);
eq('channel 常量仍是 stable', (() => {
  // 分流必须从 update-resolve 的 CHANNEL_STABLE 取值，不能本地写死别的串
  return strip(updateSrc).includes('result.channel === CHANNEL_STABLE');
})(), true);

/* ══════════ 2. startDownload 真跑 ══════════ */
console.log('\n=== 2. startDownload ===');
{
  calls.length = 0;
  invokeImpl = async (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'app_fetch_platform') return 'windows';
    if (cmd === 'updater_prepare') return { version: '1.0.0' };
    if (cmd === 'update_download_file') return 'C:\\updates\\v.exe';
    return undefined;
  };
  const mark = await startDownload(base);
  eq('stable+windows 返回哨兵', mark, UPDATER_MARK);
  ok('走了 updater_prepare', calls.some(([c]) => c === 'updater_prepare'));
  ok('没走 update_download_file', !calls.some(([c]) => c === 'update_download_file'));
  ok('platform 单独 IPC 取，不塞进 checkForUpdate 返回', calls.some(([c]) => c === 'app_fetch_platform'));
}
{
  calls.length = 0;
  invokeImpl = async (cmd) => {
    calls.push([cmd]);
    if (cmd === 'app_fetch_platform') return 'windows';
    if (cmd === 'update_download_file') return 'C:\\updates\\v.exe';
    return undefined;
  };
  const r = await startDownload({ ...base, current_is_prerelease: true });
  eq('beta 走旧路径返回真实文件路径', r, 'C:\\updates\\v.exe');
  ok('beta 没走 updater_prepare', !calls.some(([c]) => c === 'updater_prepare'));
  ok('beta 走 update_download_file', calls.some(([c]) => c === 'update_download_file'));
}
{
  calls.length = 0;
  invokeImpl = async (cmd) => {
    calls.push([cmd]);
    if (cmd === 'app_fetch_platform') return 'linux';
    if (cmd === 'update_download_file') return '/tmp/v.AppImage';
    return undefined;
  };
  const r = await startDownload(base);
  eq('linux 走旧路径', r, '/tmp/v.AppImage');
  ok('linux 没走 updater_prepare', !calls.some(([c]) => c === 'updater_prepare'));
}
{
  calls.length = 0;
  invokeImpl = async (cmd) => { calls.push([cmd]); if (cmd === 'app_fetch_platform') return 'windows'; return undefined; };
  let threw = false;
  try { await startDownload({ ...base, package: null }); } catch (_) { threw = true; }
  // stable+windows 有更新但没包，仍会走 updater（manifest 是独立数据源），
  // 这里不要求它抛错；只断言不会静默走到旧路径的空包分支以外。
  ok('无包时不会调用 update_install_release', !calls.some(([c]) => c === 'update_install_release'));
}

/* ══════════ 3. installDownload 真跑（哨兵不能被误当路径）══════════ */
console.log('\n=== 3. installDownload ===');
{
  calls.length = 0;
  invokeImpl = async (cmd, args) => { calls.push([cmd, args]); return undefined; };
  await installDownload(UPDATER_MARK);
  ok('哨兵走 updater_install_and_restart', calls.some(([c]) => c === 'updater_install_and_restart'));
  ok('哨兵绝不传给 update_install_release', !calls.some(([c]) => c === 'update_install_release'));
}
{
  calls.length = 0;
  invokeImpl = async (cmd, args) => { calls.push([cmd, args]); return undefined; };
  await installDownload('C:\\updates\\v.exe');
  ok('真实路径走 update_install_release', calls.some(([c, a]) => c === 'update_install_release' && a?.filePath === 'C:\\updates\\v.exe'));
  ok('真实路径不走 updater', !calls.some(([c]) => c === 'updater_install_and_restart'));
}
{
  const src = strip(updaterSrc);
  ok('哨兵常量是 updater:managed', UPDATER_MARK === 'updater:managed');
  ok('installDownload 先判哨兵再 invoke',
    strip(updateSrc).indexOf('filePath === UPDATER_MARK') < strip(updateSrc).indexOf("invoke('update_install_release'"));
}

/* ══════════ 4. 配置静态守卫 ══════════ */
console.log('\n=== 4. 配置 ===');
const conf = read('src-tauri/tauri.conf.json');
ok('installMode currentUser（无 UAC）', /"installMode":\s*"currentUser"/.test(conf));
ok('updater installMode passive（有进度、无交互、无 UAC）', /"installMode":\s*"passive"/.test(conf));
ok('createUpdaterArtifacts 开启', /"createUpdaterArtifacts":\s*true/.test(conf));
ok('requireSignedVersion 开启（防降级，camelCase 才是正确键名）', /"requireSignedVersion":\s*true/.test(conf));
ok('没有写错的 snake_case 键名', !/"require_signed_version"/.test(conf));
ok('pubkey 非空且不是文件路径', (() => {
  const m = /"pubkey"\s*:\s*"([^"]+)"/.exec(conf);
  return !!m && m[1].length > 40 && !m[1].includes('/') && !m[1].includes('\\');
})());
const ep = /"endpoints"\s*:\s*\[([\s\S]*?)\]/.exec(conf)?.[1] || '';
const urls = [...ep.matchAll(/"(https:\/\/[^"]+)"/g)].map(m => m[1]);
ok('GitHub 直连是首选 endpoint', urls[0]?.startsWith('https://github.com/SECTL/ViewPDF/'), JSON.stringify(urls));
ok('endpoint 指向 releases/latest（与安装包同一 release）',
  urls[0]?.includes('/releases/latest/download/latest.json'), JSON.stringify(urls));
ok('不再用单独的 updater-manifests release', !conf.includes('updater-manifests'));
ok('gh-proxy 是兜底 endpoint', urls.some(u => u.startsWith('https://gh-proxy.com/')));
ok('manifest 只服务 windows-x86_64（Linux 不走 updater）', !/darwin-x86_64|linux-x86_64/.test(conf));

const caps = read('src-tauri/capabilities/default.json');
ok('capabilities 授予 updater:default', /"updater:default"/.test(caps));

const cargo = read('src-tauri/Cargo.toml');
ok('Cargo 依赖 tauri-plugin-updater', /tauri-plugin-updater\s*=/.test(cargo));

const lib = strip(read('src-tauri/src/lib.rs'));
ok('plugin 已注册', lib.includes('tauri_plugin_updater::Builder::new().build()'));
ok('updater_prepare 已注册为 command', lib.includes('updater_prepare,'));
ok('updater_install_and_restart 已注册为 command', lib.includes('updater_install_and_restart,'));
ok('一段式调用 download_and_install', lib.includes('.download_and_install('));
ok('进度事件 updater-progress', lib.includes('"updater-progress"'));
const n300 = (lib.match(/from_secs\(300\)/g) || []).length;
ok('timeout 已设置（check 30s / 下载 300s，后者两处：旧下载 + updater）',
  lib.includes('from_secs(30)') && n300 >= 2, `from_secs(300) count=${n300}`);
ok('旧 update_install_release 保留（beta/完整包路径）', lib.includes('async fn update_install_release'));
ok('旧域名白名单保留（函数定义还在）', lib.includes('fn url_validate_update_source('));
ok('无 state 缓存 Update（一段式）', !lib.includes('Mutex<Option<Update'));

/* ══════════ 5. CI 静态守卫 ══════════ */
console.log('\n=== 5. GitHub Actions ===');
const ci = read('.github/workflows/rust.yml');
ok('签名用 v2 环境变量 TAURI_SIGNING_PRIVATE_KEY', ci.includes('TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_PRIVATE_KEY }}'));
ok('不再用 v1 的 TAURI_PRIVATE_KEY 做构建 env', !/TAURI_PRIVATE_KEY:\s*\$\{\{ secrets\.TAURI_PRIVATE_KEY \}\}/.test(ci));
ok('.sig 被保留', /! -name '\*\.sig'/.test(ci));
ok('prerelease 从 build-info.json 读', ci.includes("jq -r '.prerelease' src-tauri/build-info.json"));
ok('tag 正则 -(alpha|beta|rc) 已移除', !/-\(alpha\|beta\|rc\)/.test(ci));
ok('manifest 输出到 artifacts/latest.json（随安装包一起上传）', ci.includes('> artifacts/latest.json'));
ok('不再单独发 updater-manifests release', !ci.includes('tag_name: updater-manifests'));
ok('版本 release 必须 published（releases/latest 才能取到 manifest）', /Create GitHub Release[\s\S]{0,200}?draft: false/.test(ci));
ok('Create Release 的 files 覆盖 artifacts/**（含 manifest）', /Create GitHub Release[\s\S]{0,200}?files: artifacts\/\*\*/.test(ci));
ok('有双端点一致性探测', ci.includes('Verify updater endpoints agree'));
ok('CI 校验 version 与 signature', ci.includes('signature | length > 0'));
ok('manifest version 从 Cargo 版本取（非 git tag 名，保证与签名一致）',
  /version=\$\(jq -r '\.version' src-tauri\/tauri\.conf\.json\)/.test(ci));
ok('SECTL 包查询用 Cargo 版本带 v 前缀（非 git tag）',
  ci.includes('--arg t "v$version"'));
ok('SECTL 包查询按 Windows 平台筛选（否则会选到 Linux AppImage）',
  /version_tag == \$t and \.os == "Windows" and \(\(\.file_name \/\/ ""\) \| endswith\("-setup\.exe"\)\)/.test(ci));
ok('endswith 管道整体加括号（jq 优先级：否则 endswith 收到 boolean 报错）',
  /\(\(\.file_name \/\/ ""\) \| endswith\("-setup\.exe"\)\)/.test(ci));
ok('SECTL 包查询优先 NSIS setup.exe（与签名/下载一致）',
  ci.includes('endswith("-setup.exe")'));
ok('有 exe 兜底查询（setup.exe 命名不符时）',
  ci.includes('endswith(".exe")'));

/* ══════════ 6. OOBE 接线 ══════════ */
console.log('\n=== 6. OOBE ===');
const oobe = strip(read('src/oobe.js'));
ok('OOBE import installDownload', /import\s*\{[^}]*installDownload[^}]*\}\s*from\s*'\.\/modules\/update\/update\.js'/.test(oobe));
ok('setupInstalling 统一走 installDownload', oobe.includes('await installDownload(_downloadFilePath)'));
ok('OOBE 不再直接 invoke update_install_release', !oobe.includes("invoke('update_install_release'"));

/* ══════════ 汇总 ══════════ */
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
  console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
  process.exit(1);
}
