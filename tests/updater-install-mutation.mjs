/**
 * updater-install-mutation.mjs —— 证明 updater-install.mjs 的每个守卫都能被变异触发
 *
 * 用法：node tests/updater-install-mutation.mjs
 *
 * 把每个 invariant 改坏（或改对又改回），断言主 harness 针对该标签变红。
 * 变异补丁必须保持语法有效 —— 否则模块 import 失败、harness 零 FAIL 行，
 * 「崩溃」不等于「守卫触发」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/updater-install.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(HARNESS, path.join(tmpDir, HARNESS));
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri'), { recursive: true });
fs.cpSync('src-tauri/tauri.conf.json', path.join(tmpDir, 'src-tauri/tauri.conf.json'));
fs.cpSync('src-tauri/Cargo.toml', path.join(tmpDir, 'src-tauri/Cargo.toml'));
fs.cpSync('src-tauri/capabilities', path.join(tmpDir, 'src-tauri/capabilities'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri/src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri/src/lib.rs'));
fs.mkdirSync(path.join(tmpDir, '.github', 'workflows'), { recursive: true });
fs.cpSync('.github/workflows/rust.yml', path.join(tmpDir, '.github/workflows/rust.yml'));

const M = [
  // ── 分流判据 ──
  { label: 'beta 也走 updater', expect: 'beta 构建 → 旧路径',
    file: 'src/modules/update/update.js',
    from: 'result.current_is_prerelease === false &&', to: 'true && /* MUT */' },
  { label: 'prerelease 通道也走 updater', expect: 'prerelease 通道 → 旧路径',
    file: 'src/modules/update/update.js',
    from: 'result.channel === CHANNEL_STABLE &&', to: 'true && /* MUT */' },
  { label: 'linux 也走 updater', expect: 'linux → 旧路径',
    file: 'src/modules/update/update.js',
    from: "platform === 'windows' &&", to: 'true && /* MUT */' },
  { label: '已是最新也走 updater', expect: '已是最新 → 不触发',
    file: 'src/modules/update/update.js',
    from: 'result.has_update === true', to: 'true /* MUT */' },
  { label: '分流用写死的通道串', expect: 'channel 常量仍是 stable',
    file: 'src/modules/update/update.js',
    from: 'result.channel === CHANNEL_STABLE', to: "result.channel === 'stable' /* MUT */" },
  // ── startDownload / installDownload ──
  { label: 'startDownload 不调用 updater_prepare', expect: '走了 updater_prepare',
    file: 'src/modules/update/update.js',
    from: 'await updaterPrepare();', to: '/* MUT no prepare */' },
  { label: '哨兵不再是 updater:managed', expect: '哨兵常量是 updater:managed',
    file: 'src/modules/update/updater.js',
    from: "export const UPDATER_MARK = 'updater:managed';", to: "export const UPDATER_MARK = 'other';" },
  { label: 'installDownload 不识别哨兵', expect: '哨兵绝不传给 update_install_release',
    file: 'src/modules/update/update.js',
    from: 'if (filePath === UPDATER_MARK) {', to: 'if (false) { /* MUT */' },
  { label: 'installDownload 调错 updater 命令', expect: '哨兵绝不传给 update_install_release',
    file: 'src/modules/update/update.js',
    from: 'await updaterInstallAndRestart();',
    to: 'const { invoke: _mutInvoke } = window.__TAURI__.core; await _mutInvoke("update_install_release", { filePath: UPDATER_MARK });' },
  { label: 'platform 塞进 checkForUpdate 返回值', expect: 'platform 单独 IPC 取',
    file: 'src/modules/update/update.js',
    from: "const platform = await invoke('app_fetch_platform');", to: "const platform = 'windows'; /* MUT */" },
  // ── 配置 ──
  { label: '安装模式回退 perMachine', expect: 'installMode currentUser',
    file: 'src-tauri/tauri.conf.json',
    from: '"installMode": "currentUser"', to: '"installMode": "perMachine"' },
  { label: 'updater 退回 passive', expect: 'updater installMode quiet',
    file: 'src-tauri/tauri.conf.json',
    from: '"installMode": "quiet"', to: '"installMode": "passive"' },
  { label: '关闭 createUpdaterArtifacts', expect: 'createUpdaterArtifacts 开启',
    file: 'src-tauri/tauri.conf.json',
    from: '"createUpdaterArtifacts": true', to: '"createUpdaterArtifacts": false' },
  { label: '关闭 requireSignedVersion', expect: 'requireSignedVersion 开启（防降级，camelCase 才是正确键名）',
    file: 'src-tauri/tauri.conf.json',
    from: '"requireSignedVersion": true', to: '"requireSignedVersion": false' },
  { label: '键名写成 snake_case（serde 认不出来）', expect: '没有写错的 snake_case 键名',
    file: 'src-tauri/tauri.conf.json',
    from: '"requireSignedVersion": true', to: '"require_signed_version": true' },
  { label: 'pubkey 写成路径', expect: 'pubkey 非空且不是文件路径',
    file: 'src-tauri/tauri.conf.json',
    from: '"pubkey": "dW50cnVzdGVk', to: '"pubkey": "/home/me/key.pub" /* dW50cnVzdGVk' },
  { label: 'endpoint 顺序反了（gh-proxy 优先）', expect: 'GitHub 直连是首选 endpoint',
    file: 'src-tauri/tauri.conf.json',
    from: '"https://github.com/SECTL/ViewPDF/releases/latest/download/latest.json"',
    to: '"https://gh-proxy.com/https://github.com/SECTL/ViewPDF/releases/latest/download/latest.json" /* MUT */' },
  { label: 'manifest 加进 darwin 平台', expect: 'manifest 只服务 windows-x86_64',
    file: 'src-tauri/tauri.conf.json',
    from: '"endpoints": [', to: '"note": "darwin-x86_64", "endpoints": [' },
  { label: 'capabilities 去掉 updater', expect: 'capabilities 授予 updater:default',
    file: 'src-tauri/capabilities/default.json',
    from: '"updater:default",', to: '"opener:allow-open-url", /* MUT */' },
  { label: 'Cargo 去掉 updater 依赖', expect: 'Cargo 依赖 tauri-plugin-updater',
    file: 'src-tauri/Cargo.toml',
    from: 'tauri-plugin-updater = "2.14"', to: '# MUT removed' },
  // ── Rust ──
  { label: 'plugin 不注册', expect: 'plugin 已注册',
    file: 'src-tauri/src/lib.rs',
    from: '.plugin(tauri_plugin_updater::Builder::new().build())', to: '/* MUT */' },
  { label: '改成两段式缓存 state', expect: '无 state 缓存 Update',
    file: 'src-tauri/src/lib.rs',
    from: 'let mut downloaded: usize = 0;', to: 'let _state = Mutex<Option<Update>>::new(None); let mut downloaded: usize = 0;' },
  // lib.rs 里现在有两处 emit（updater_download + updater_install_and_restart）。
  // 只改一处另一处还在发，事件名守卫 `includes('"updater-progress"')` 仍然命中 —
  // 变异就成了空操作。所以这里用 replaceAll 语义一次全改。
  { label: '进度事件名改掉', expect: '进度事件 updater-progress',
    file: 'src-tauri/src/lib.rs',
    fromAll: 'app.emit("updater-progress", pct)', to: 'app.emit("other-progress", pct)' },
  { label: '去掉 updater 的下载 timeout', expect: 'timeout 已设置',
    file: 'src-tauri/src/lib.rs',
    from: '.timeout(std::time::Duration::from_secs(300))\n        .build()\n        .map_err(|e| e.to_string())?\n        .check()',
    to: '/* MUT */\n        .build()\n        .map_err(|e| e.to_string())?\n        .check()' },
  { label: '删掉旧 update_install_release', expect: '旧 update_install_release 保留',
    file: 'src-tauri/src/lib.rs',
    from: 'async fn update_install_release(', to: 'async fn mut_update_install_release(' },
  { label: '删掉域名白名单', expect: '旧域名白名单保留',
    file: 'src-tauri/src/lib.rs',
    from: 'fn url_validate_update_source(', to: 'fn renamed_away_from_guard(' },
  // ── CI ──
  { label: '签名变量回退 v1 名', expect: '签名用 v2 环境变量',
    file: '.github/workflows/rust.yml',
    from: 'TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.TAURI_PRIVATE_KEY }}', to: 'TAURI_PRIVATE_KEY: ${{ secrets.TAURI_PRIVATE_KEY }}' },
  { label: 'CI 删掉 .sig', expect: '.sig 被保留',
    file: '.github/workflows/rust.yml',
    from: "            ! -name '*.sig' \\\n", to: '' },
  { label: 'prerelease 判定回退 tag 正则', expect: 'prerelease 从 build-info.json 读',
    file: '.github/workflows/rust.yml',
    from: "jq -r '.prerelease' src-tauri/build-info.json", to: 'echo false' },
  { label: 'manifest 不生成', expect: 'manifest 输出到 artifacts/latest.json（随安装包一起上传）',
    file: '.github/workflows/rust.yml',
    from: '> artifacts/latest.json', to: '> artifacts/other.json' },
  { label: '版本 release 保持 draft', expect: '版本 release 必须 published（releases/latest 才能取到 manifest）',
    file: '.github/workflows/rust.yml',
    from: 'body: ${{ steps.notes.outputs.notes }}\n          draft: false', to: 'body: ${{ steps.notes.outputs.notes }}\n          draft: true' },
  { label: 'endpoint 回退到单独 release', expect: 'endpoint 指向 releases/latest（与安装包同一 release）',
    file: 'src-tauri/tauri.conf.json',
    from: '/releases/latest/download/latest.json', to: '/releases/download/updater-manifests/latest.json' },
  { label: '去掉双端点探测', expect: '有双端点一致性探测',
    file: '.github/workflows/rust.yml',
    from: 'name: Verify updater endpoints agree', to: 'name: MUT skipped' },
  { label: 'SECTL 查询去掉 Windows 平台筛选', expect: 'SECTL 包查询按 Windows 平台筛选（否则会选到 Linux AppImage）',
    file: '.github/workflows/rust.yml',
    from: 'and .os == "Windows"', to: '' },
  { label: 'endswith 管道去掉括号（jq 报 requires string inputs）',
    expect: 'endswith 管道整体加括号（jq 优先级：否则 endswith 收到 boolean 报错）',
    file: '.github/workflows/rust.yml',
    from: '((.file_name // "") | endswith("-setup.exe"))', to: '(.file_name // "") | endswith("-setup.exe")' },
  { label: 'SECTL 查询去掉 setup.exe 优先', expect: 'SECTL 包查询优先 NSIS setup.exe（与签名/下载一致）',
    file: '.github/workflows/rust.yml',
    from: 'endswith("-setup.exe")', to: 'endswith(".exe")' },
  { label: 'SECTL 查询去掉 exe 兜底', expect: '有 exe 兜底查询（setup.exe 命名不符时）',
    file: '.github/workflows/rust.yml',
    from: 'endswith(".exe")', to: 'endswith(".msi")' },
  // ── OOBE ──
  { label: 'OOBE 不 import installDownload', expect: 'OOBE import installDownload',
    file: 'src/oobe.js',
    from: 'startDownload, installDownload,', to: 'startDownload,' },
  { label: 'OOBE 回退直接 invoke', expect: 'setupInstalling 统一走 installDownload',
    file: 'src/oobe.js',
    from: 'await installDownload(_downloadFilePath);', to: "await invoke('update_install_release', { filePath: _downloadFilePath });" },
];

let pass = 0, fail = 0;
for (const m of M) {
  // 每次都从原始副本重拷被变异的文件，避免累积
  for (const f of new Set(M.map(x => x.file))) {
    const dest = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(f, dest);
  }
  const target = path.join(tmpDir, m.file);
  const src = fs.readFileSync(target, 'utf8');
  if (!src.includes(m.fromAll || m.from)) {
    console.log(`FAIL  ${m.label}  (变异锚点未找到)`);
    fail++;
    continue;
  }
  fs.writeFileSync(target, m.fromAll
    ? src.split(m.fromAll).join(m.to)
    : src.replace(m.from, m.to));

  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
    code = e.status ?? 1;
  }
  // 必须真的变红，且是期望的那条守卫；崩溃（0 FAIL 行）不算守卫触发
  const red = code !== 0 && out.includes('FAIL  ' + m.expect);
  if (red) { pass++; console.log(`PASS  ${m.label}`); }
  else {
    fail++;
    console.log(`FAIL  ${m.label}  (未触发期望守卫: ${m.expect}, code=${code})`);
    console.log(out.split('\n').filter(l => l.startsWith('FAIL')).slice(0, 5).join('\n'));
  }
}

console.log(`\n${pass} passed, ${fail} failed (${M.length} mutations)`);
fs.rmSync(tmpDir, { recursive: true, force: true });
if (fail) process.exit(1);
