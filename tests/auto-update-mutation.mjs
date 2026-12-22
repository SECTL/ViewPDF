// Break each auto-update invariant and assert auto-update.mjs goes red.
// Detection looks for the expected label on a FAIL line, not at the exit code:
// a mutation that breaks module import crashes with zero FAIL lines, which is
// NOT a guard firing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/auto-update.mjs';
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const FILES = {
  ctrl: 'src/modules/update/auto-update.js',
  main: 'src/main.js',
  init: 'src/init.js',
  settings: 'src/modules/settings/settings.js',
  updater: 'src/modules/update/updater.js',
  update: 'src/modules/update/update.js',
  lib: 'src-tauri/src/lib.rs',
};
const ORIG = {};
for (const p of Object.values(FILES)) ORIG[p] = readNorm(p);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-upd-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'auto-update.mjs'));
// The harness imports auto-update.js -> update.js -> update-resolve.js and reads
// main.js / init.js / settings.js / lib.rs / locales for its wiring section, so the
// shadow tree needs the whole src/ directory (minus nothing: pdf.min.mjs is a few MB).
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri', 'src', 'lib.rs'));
for (const [k, p] of Object.entries(FILES)) fs.writeFileSync(path.join(tmpDir, p), ORIG[p], 'utf8');

const MUTATIONS = [
  {
    // Two edits are needed for a real break: start() must actually reach check()
    // and check() must stop honouring the switch. Editing only one of them is a
    // no-op (the other guard still stops it) -- a no-op mutation reported as
    // "caught" is worse than no guard at all.
    label: 'checks even when the switch is off',
    expect: 'no check when off',
    file: FILES.ctrl,
    pairs: [
      [`            if (!enabled) {
                result = null; set_phase('idle'); filePath = null; progress = 0;
                checkStarted = false;
                // 关掉之后在途检查的结论一律作废，也不再有「等它结束再重查」的待办。
                checkPending = false;
                if (timer !== null) { clear_timer(timer); timer = null; }
                emit();
                return;
            }`,
        `            if (!enabled) {
                result = null; set_phase('idle'); filePath = null; progress = 0;
                checkStarted = false;
                // 关掉之后在途检查的结论一律作废，也不再有「等它结束再重查」的待办。
                checkPending = false;
                if (timer !== null) { clear_timer(timer); timer = null; }
                emit();
            }`],
      [`        if (!enabled) { checkPending = false; return; }`,
        `        if (phase === 'checking' || phase === 'downloading') return;`],
    ],
  },
  {
    label: 'a second timer per launch (one check per launch becomes many)',
    expect: 'rescheduling keeps one interval',
    file: FILES.ctrl,
    from: `    function schedule() {
        if (timer !== null) { clear_timer(timer); timer = null; }
        if (!enabled) return;`,
    to: `    function schedule() {
        if (!enabled) return;`,
  },
  {
    label: 'interval period changed to a day',
    expect: 'interval period is 6 hours',
    file: FILES.ctrl,
    from: `export const AUTO_UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;`,
    to: `export const AUTO_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;`,
  },
  {
    label: 'auto-download silently bypasses the switch',
    expect: 'no download without the auto-download switch',
    file: FILES.ctrl,
    from: `            if (r && r.has_update && !checkPending) {
                if (autoDownload) {`,
    to: `            if (r && r.has_update) {
                if (true) {`,
  },
  {
    label: 'download failure hides the update entirely',
    expect: 'has_update is still true',
    file: FILES.ctrl,
    from: `            error = String(e || '');
            set_phase('idle');
            filePath = null;
        }`,
    to: `            error = String(e || '');
            set_phase('idle');
            filePath = null;
            result = null;
        }`,
  },
  {
    label: 'a new version reuses the stale ready package',
    expect: 'new version was downloaded again',
    file: FILES.ctrl,
    from: `            if (!checkPending && wasReady && readyPath && (r.latest_version || '') === readyVersion) {`,
    to: `            if (wasReady && readyPath) {`,
  },
  {
    label: 'same version re-downloads every cycle (bandwidth waste)',
    expect: 'same version: the downloaded package is kept, not re-downloaded',
    file: FILES.ctrl,
    from: `            if (!checkPending && wasReady && readyPath && (r.latest_version || '') === readyVersion) {`,
    to: `            if (false) {`,
  },
  {
    label: 'install() succeeds with nothing downloaded',
    expect: 'install() without a ready package throws',
    file: FILES.ctrl,
    from: `        if (phase !== 'ready' || !filePath) {
            throw new Error('没有已下载的更新包');
        }`,
    to: `        if (false) {
            throw new Error('没有已下载的更新包');
        }`,
  },
  {
    label: 'stashed install path falls through to the file path',
    expect: 'install used the stashed package',
    file: FILES.ctrl,
    from: `        if (filePath === 'updater:stashed') {
            await run_updater_install();
            return;
        }`,
    to: `        if (false) {
            await run_updater_install();
            return;
        }`,
  },
  {
    // the anchor is the on_settings_changed branch (no `progress = 0` there) --
    // the start() branch is guarded by start() never calling check() when off,
    // so mutating that copy is a no-op for every tested path.
    label: 'disabling the switch leaves the timer running',
    expect: 'timer cleared when the switch goes off',
    file: FILES.ctrl,
    from: `            if (!enabled) {
                result = null; set_phase('idle'); filePath = null;
                checkStarted = false;
                checkPending = false;
                if (timer !== null) { clear_timer(timer); timer = null; }
                emit();
                return;
            }`,
    to: `            if (!enabled) {
                result = null; set_phase('idle'); filePath = null;
                emit();
                return;
            }`,
  },
  {
    label: 'transition order broken (ready reported before downloading)',
    expect: 'transitions: checking -> downloading -> ready',
    file: FILES.ctrl,
    from: `        set_phase('downloading');
        progress = 0;
        emit();`,
    to: `        set_phase('ready');
        progress = 0;
        emit();`,
  },
  {
    label: 'auto-update controller is never created in main.js',
    expect: 'main.js creates the controller and exposes it',
    file: FILES.main,
    from: `const autoUpdate = create_auto_update_controller({`,
    to: `const autoUpdateUnused = create_auto_update_controller({`,
  },
  {
    label: 'settings-changed no longer reaches the controller',
    expect: 'main.js feeds settings-changed into it',
    file: FILES.main,
    from: `        window.autoUpdate?.on_settings_changed(settings);`,
    to: `        /* no notify */`,
  },
  {
    label: 'controller does not own the home button',
    expect: 'main.js hands the home entry to it',
    file: FILES.main,
    from: `    home: homeUpdateEntry,`,
    to: `    home: null,`,
  },
  {
    label: 'controller never starts at launch',
    expect: 'init.js starts it (main window only)',
    file: FILES.init,
    from: `            window.autoUpdate?.start(settings);`,
    to: `            /* never started */`,
  },
  {
    label: 'settings panel forgets the auto-update preference',
    expect: 'settings panel persists autoUpdateMode',
    file: FILES.settings,
    from: `                await settings_save_all_local({ autoUpdateMode: option.dataset.value });`,
    to: `                await settings_save_all_local({ autoUpdateMode: 'off' });`,
  },
  {
    label: 'close flow never installs the ready update',
    expect: 'close flow installs a ready update on exit',
    file: FILES.init,
    from: `                await window.autoUpdate?.install_on_exit?.();`,
    to: `                /* skipped */`,
  },
  {
    label: 'on-exit install ignores the mode (download-only installs too)',
    expect: 'download mode never installs on exit',
    file: FILES.ctrl,
    from: `        if (mode !== 'install' || phase !== 'ready' || !filePath) return false;`,
    to: `        if (phase !== 'ready' || !filePath) return false;`,
  },
  {
    label: 'on-exit install failure is reported as success',
    expect: 'install failure is swallowed',
    file: FILES.ctrl,
    from: `            console.warn('[auto-update] 退出时安装失败，继续关闭:', e);
            return false;`,
    to: `            console.warn('[auto-update] 退出时安装失败，继续关闭:', e);
            return true;`,
  },
  {
    label: 'on-exit install restarts the app',
    expect: 'on-exit install never restarts the app',
    file: FILES.lib,
    from: `        updater_install_taken(stashed, false)?;`,
    to: `        updater_install_taken(stashed, true)?;`,
  },
  {
    label: 'on-exit install no longer refuses prerelease builds',
    expect: 'on-exit install refuses prerelease builds',
    file: FILES.lib,
    from: `        log::info!("[auto-update] 预发布构建不自动安装更新");
        return Ok(false);`,
    to: `        log::info!("[auto-update] 预发布构建不自动安装更新");
        return Ok(true);`,
  },
  {
    label: 'Rust default auto-update mode is not off',
    expect: 'Rust default autoUpdateMode is off',
    file: FILES.lib,
    from: `"autoUpdateMode": "off",`,
    to: `"autoUpdateMode": "install",`,
  },
  {
    label: 'unknown auto-update mode is treated as enabled',
    expect: 'unknown mode falls back to off',
    file: FILES.ctrl,
    from: `    return AUTO_UPDATE_MODES.includes(value) ? value : 'off';`,
    to: `    return value;`,
  },
  {
    // behaviour mutation, not an export removal: removing the export makes the
    // module fail to import, the harness crashes with zero FAIL lines, and
    // "crashed" is not "guard fired".
    label: 'updater.js stashed install calls the wrong command',
    expect: 'stashed install calls updater_install_stashed',
    file: FILES.updater,
    from: `  await invoke('updater_install_stashed');`,
    to: `  await invoke('updater_install_and_restart');`,
  },
  {
    label: 'Rust drops updater_download',
    expect: 'Rust has updater_download',
    file: FILES.lib,
    from: `async fn updater_download(app: tauri::AppHandle) -> Result<UpdaterInfo, String> {`,
    to: `async fn updater_download_inner(app: tauri::AppHandle) -> Result<UpdaterInfo, String> {`,
  },
  {
    // renaming the static alone is not enough -- the guard greps for the struct
    // and the .take() call, so the mutation must break one of those.
    label: 'Rust no longer stashes the verified bytes',
    expect: 'Rust stashes the verified bytes between the two commands',
    file: FILES.lib,
    from: `        Some(StashedUpdate { version: info.version.clone(), bytes, update });`,
    to: `        None::<StashedUpdate>;`,
  },
  {
    label: 'startDownload stops resolving the route itself',
    expect: 'startDownload still resolves the route itself',
    file: FILES.update,
    from: `  if (resolve_update_route(result, platform, inAppUpdate)) {`,
    to: `  if (false) {`,
  },
];

let pass = 0, fail = 0;

for (const m of MUTATIONS) {
  const target = path.join(tmpDir, m.file);
  fs.writeFileSync(target, ORIG[m.file], 'utf8');   // always start from the original
  let mutated = ORIG[m.file];
  if (m.pairs) {
    for (const [from, to] of m.pairs) {
      const hits = mutated.split(from).length - 1;
      if (hits !== 1) {
        fail++;
        console.log('FAIL  [' + m.label + '] anchor appears ' + hits + ' times (must be exactly 1)');
        mutated = null;
        break;
      }
      mutated = mutated.split(from).join(to);
    }
    if (mutated === null) continue;
  } else {
    const hits = ORIG[m.file].split(m.from).length - 1;
    if (hits !== 1) {
      fail++;
      console.log('FAIL  [' + m.label + '] anchor appears ' + hits + ' times (must be exactly 1)');
      continue;
    }
    mutated = ORIG[m.file].replace(m.from, m.to);
  }
  if (mutated === ORIG[m.file]) {
    fail++;
    console.log('FAIL  [' + m.label + '] mutation is a no-op -- reports "caught" while changing nothing');
    continue;
  }
  fs.writeFileSync(target, mutated, 'utf8');

  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }

  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label + '   -> ' + m.expect); }
  else {
    fail++;
    console.log('FAIL  [' + m.label + '] not caught (expected ' + m.expect + ')\n' +
      out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 5).join('\n'));
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;