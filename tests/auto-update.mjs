/**
 * auto-update.mjs -- auto update controller: periodic check + silent download + ready state
 *
 * Everything is executed against the real module with injected dependencies:
 * a fake clock, a fake check, fake download/install, and a fake home entry.
 * The wiring half (main.js / init.js / settings.js / Rust) is asserted on source.
 *
 * The invariants that only exist at runtime:
 *   · one interval per launch; toggling re-arms it instead of stacking another
 *   · the toggle is honoured at every exit, not only at construction
 *   · silent download never installs while running; `install` only acts on exit
 *   · a new check invalidates the previous "ready" package (version may differ)
 *   · download failure keeps "there is an update" so the manual path still works
 */
import fs from 'node:fs';
import {
    create_auto_update_controller,
    AUTO_UPDATE_CHECK_INTERVAL_MS,
    AUTO_UPDATE_PHASES,
} from '../src/modules/update/auto-update.js';

const read = (p) => fs.readFileSync(p, 'utf8');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
  ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}
const tick = () => new Promise(r => setTimeout(r, 0));

console.log('=== constants ===');
{
  eq('interval is 6 hours', AUTO_UPDATE_CHECK_INTERVAL_MS, 6 * 60 * 60 * 1000);
  ok('interval is far below a day (a stale build is still worth reporting)',
    AUTO_UPDATE_CHECK_INTERVAL_MS <= 12 * 60 * 60 * 1000);
  ok('phases are the documented five',
    JSON.stringify(AUTO_UPDATE_PHASES) === JSON.stringify(['idle', 'checking', 'downloading', 'ready', 'failed']));
}

/* ---------- fake clock: fires callbacks on demand ---------- */
function makeClock() {
  const timers = [];
  return {
    timers,
    set_timer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
    clear_timer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    fire() { return Promise.all(timers.map(h => h.fn())); },
  };
}

function makeDeps(over = {}) {
  const clock = makeClock();
  const log = { checks: 0, download: 0, updaterDownload: 0, install: 0, stashedInstall: 0, installOnExit: [], applied: [], ready: [] };
  const home = {
    apply_result: (r) => log.applied.push(r),
    set_ready: (v) => log.ready.push(v),
  };
  const deps = Object.assign({
    check: async () => { log.checks++; return { has_update: true, latest_version: '0.7.0', latest_tag: 'v0.7.0' }; },
    route: () => false,
    download: async () => { log.download++; return 'C:/updates/viewpdf.exe'; },
    updater_download: async () => { log.updaterDownload++; return { version: '0.7.0' }; },
    install: async () => { log.install++; },
    updater_install: async () => { log.stashedInstall++; },
    install_on_exit: async (filePath) => { log.installOnExit.push(filePath); },
    translate: (k, fb) => fb,
    home,
  }, over);
  return { deps: Object.assign({}, deps, { set_timer: clock.set_timer, clear_timer: clock.clear_timer }), clock, log, home };
}

console.log('\n=== 1. off by default ===');
{
  const { deps, log, clock } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'off' });
  await tick();
  eq('no check when off', log.checks, 0);
  eq('no timer when off', clock.timers.length, 0);
  eq('phase stays idle', c.get_state().phase, 'idle');
}
{
  // 未知档位（旧配置 / 手改 config.json）退回 off，不能当成「永远不更新」的
  // 第三个状态：Rust 校验会恢复默认值，前端这里也必须同向。
  const { deps, log, clock } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'bogus' });
  await tick();
  eq('unknown mode falls back to off', c.get_state().mode, 'off');
  eq('unknown mode does not check', log.checks, 0);
  eq('unknown mode arms no timer', clock.timers.length, 0);
}

console.log('\n=== 2. one check at launch, then the interval ===');
{
  const { deps, log, clock } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'check' });
  await tick();
  eq('one check at launch', log.checks, 1);
  eq('exactly one interval', clock.timers.length, 1);
  // compare against a literal, not the exported constant: comparing the constant
  // to itself is a tautology that survives any change to its value.
  eq('interval period is 6 hours', clock.timers[0].ms, 6 * 60 * 60 * 1000);
  eq('interval period matches the exported constant', clock.timers[0].ms, AUTO_UPDATE_CHECK_INTERVAL_MS);
  await clock.fire();
  await tick();
  eq('interval fires another check', log.checks, 2);
  eq('still one interval (never stacked)', clock.timers.length, 1);
  // 重新排程只在开关/通道变化时发生：切两次通道仍必须只有一个 interval
  c.on_settings_changed({ autoUpdateMode: 'check', updateChannel: 'prerelease' });
  await tick();
  c.on_settings_changed({ autoUpdateMode: 'check', updateChannel: 'stable' });
  await tick();
  eq('rescheduling keeps one interval', clock.timers.length, 1);

  c.stop();
  eq('stop clears the timer', clock.timers.length, 0);
}

console.log('\n=== 2b. channel switch during an in-flight check is re-run, not dropped ===');
{
  // 检查在飞时改通道：那次 check 用的是旧通道，结果必须作废，
  // 并在此次阶段结束后按新通道重查（否则用户只能等 6 小时定时器）。
  let release;
  const gate = new Promise(r => { release = r; });
  const channels = [];
  const { deps, log, clock } = makeDeps({
    check: async (opts) => {
      log.checks++;
      channels.push(opts && opts.channel);
      await gate;
      return { has_update: false, latest_version: '', latest_tag: '' };
    },
  });
  const flush = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'check' });
  await tick();
  eq('first check uses stable', channels[0], 'stable');

  c.on_settings_changed({ autoUpdateMode: 'check', updateChannel: 'prerelease' });
  await tick();
  eq('in-flight channel change does not start a second parallel check', log.checks, 1);

  release();
  await flush();
  eq('after the in-flight check settles, a check runs again', log.checks, 2);
  eq('the re-check uses the new channel', channels[1], 'prerelease');
  eq('no download was triggered from the stale result', log.download, 0);
  eq('phase ends idle', c.get_state().phase, 'idle');
  eq('still one interval', clock.timers.length, 1);
}

console.log('\n=== 3. silent download (full-installer path) ===');
{
  const { deps, log, clock } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('download ran once', log.download, 1);
  eq('phase is ready', c.get_state().phase, 'ready');
  eq('file path is recorded', c.get_state().filePath, 'C:/updates/viewpdf.exe');
  eq('progress is complete', c.get_state().progress, 100);
  eq('home entry is told it is ready', log.ready[log.ready.length - 1], true);
  eq('nothing was installed automatically', log.install, 0);
  eq('nothing was stashed-installed automatically', log.stashedInstall, 0);
  await clock.fire();
  await tick();
  eq('next interval re-checks', log.checks, 2);
  eq('same version: the downloaded package is kept, not re-downloaded', log.download, 1);
  eq('same version: still ready', c.get_state().phase, 'ready');
  eq('same version: file path kept', c.get_state().filePath, 'C:/updates/viewpdf.exe');
}
{
  // a NEW version must invalidate the ready package: installing the old one would
  // silently ship a version the user was told was superseded.
  let round = 0;
  const { deps, log } = makeDeps({
    check: async () => {
      log.checks++;
      round++;
      return { has_update: true, latest_version: round === 1 ? '0.7.0' : '0.8.0', latest_tag: 'v' + (round === 1 ? '0.7.0' : '0.8.0') };
    },
  });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('first cycle is ready', c.get_state().phase, 'ready');
  c.on_settings_changed({ autoUpdateMode: 'download', updateChannel: 'prerelease' });
  await tick();
  eq('new version re-checks', log.checks, 2);
  eq('new version invalidates the old package', c.get_state().phase, 'ready');
  eq('new version was downloaded again', log.download, 2);
}

console.log('\n=== 4. silent download (updater path) ===');
{
  const { deps, log } = makeDeps({ route: () => true });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('updater download ran', log.updaterDownload, 1);
  eq('full-installer download did not run', log.download, 0);
  eq('phase ready', c.get_state().phase, 'ready');
  await c.install();
  eq('install used the stashed package', log.stashedInstall, 1);
  eq('full install path was not used', log.install, 0);
}

console.log('\n=== 5. download failure keeps "there is an update" ===');
{
  const { deps, log } = makeDeps({ download: async () => { throw new Error('network'); } });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('phase back to idle (manual path still available)', c.get_state().phase, 'idle');
  eq('error recorded', typeof c.get_state().error === 'string' && c.get_state().error.includes('network'), true);
  eq('has_update is still true', c.get_state().hasUpdate, true);
  eq('home entry still shows the update', log.applied[log.applied.length - 1].has_update, true);
  eq('ready was never reported', log.ready.includes(true), false);
}

console.log('\n=== 6. check failure is silent ===');
{
  const { deps, log } = makeDeps({ check: async () => { throw new Error('offline'); } });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('no update reported', c.get_state().hasUpdate, false);
  eq('home entry got a falsy result', log.applied[log.applied.length - 1], null);
  eq('no download attempted', log.download + log.updaterDownload, 0);
  eq('error recorded', c.get_state().error.includes('offline'), true);
}

console.log('\n=== 7. toggles are honoured at every exit ===');
{
  // turning the master switch off must stop the timer and drop the state
  const { deps, clock, log } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('ready before disabling', c.get_state().phase, 'ready');
  c.on_settings_changed({ autoUpdateMode: 'off' });
  eq('timer cleared when the switch goes off', clock.timers.length, 0);
  eq('state dropped', c.get_state().hasUpdate, false);
  eq('ready dropped', c.get_state().phase, 'idle');
  eq('file path dropped', c.get_state().filePath, null);
  eq('home entry told there is no update', log.applied[log.applied.length - 1], null);
  await clock.fire();
  await tick();
  eq('no check after disabling', log.checks, 1);
}
{
  // turning auto-download off alone must not download, but keeps checking
  const { deps, clock, log } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'check' });            // auto-download off
  await tick();
  eq('no download without the auto-download switch', log.download, 0);
  eq('still reports the update', c.get_state().hasUpdate, true);
  eq('still ticking', clock.timers.length, 1);
  // flipping auto-download on: a download is queued for the already-known update
  c.on_settings_changed({ autoUpdateMode: 'download' });
  await tick();
  eq('enabling auto-download downloads the known update', log.download, 1);
}
{
  // enabling auto-download also enables the master switch if it was off
  const { deps, log, clock } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'off' });
  c.on_settings_changed({ autoUpdateMode: 'download' });
  await tick();
  eq('check runs after enabling', log.checks, 1);
  eq('download runs after enabling', log.download, 1);
  eq('timer armed', clock.timers.length, 1);
}

console.log('\n=== 8. channel switching re-checks immediately ===');
{
  const seen = [];
  const { deps, clock } = makeDeps({ check: async (o) => { seen.push(o.channel); return { has_update: false }; } });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'check', updateChannel: 'stable' });
  await tick();
  c.on_settings_changed({ updateChannel: 'prerelease' });
  await tick();
  eq('both channels were queried', JSON.stringify(seen), JSON.stringify(['stable', 'prerelease']));
  eq('state remembers the channel', c.get_state().channel, 'prerelease');
  eq('still one timer', clock.timers.length, 1);
}

console.log('\n=== 9. install refuses when nothing is ready ===');
{
  const { deps, log } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'check' });   // auto-download off: nothing downloaded
  await tick();
  let threw = false;
  try { await c.install(); } catch (_) { threw = true; }
  ok('install() without a ready package throws (UI falls back to manual)', threw);
  eq('nothing was installed', log.install + log.stashedInstall, 0);
}

console.log('\n=== 10. subscribers see every transition ===');
{
  const { deps } = makeDeps();
  const c = create_auto_update_controller(deps);
  const seen = [];
  c.subscribe(s => seen.push(s.phase));
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('transitions: checking -> downloading -> ready',
    JSON.stringify(seen), JSON.stringify(['checking', 'downloading', 'ready']));
}

console.log('\n=== 10b. install on exit (fully automatic mode) ===');
{
  // install 档位 = 下载 + 退出时安装；运行中绝不安装。
  const { deps, log } = makeDeps({ route: () => true });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'install' });
  await tick();
  eq('install mode downloads like download mode', log.updaterDownload, 1);
  eq('install mode does not install while running', log.stashedInstall + log.install, 0);
  const did = await c.install_on_exit();
  eq('ready + install mode installs on exit', did, true);
  eq('updater stash is passed as null (no fake path)', log.installOnExit[0], null);
}
{
  // 完整安装包路径：退出时把真实路径交给 Rust（它再做路径白名单）。
  const { deps, log } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  c.on_settings_changed({ autoUpdateMode: 'install' });
  await tick();
  const did = await c.install_on_exit();
  eq('full-installer path is handed to Rust', log.installOnExit[0], 'C:/updates/viewpdf.exe');
  eq('install on exit reports it acted', did, true);
}
{
  // 非 install 档位：即使有就绪包也不安装。
  const { deps, log } = makeDeps();
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'download' });
  await tick();
  eq('download mode never installs on exit', await c.install_on_exit(), false);
  eq('no install call', log.installOnExit.length, 0);
}
{
  // 退出安装失败不能阻止关闭：必须吞掉异常并返回 false。
  const { deps } = makeDeps({ install_on_exit: async () => { throw new Error('boom'); } });
  const c = create_auto_update_controller(deps);
  c.start({ autoUpdateMode: 'install' });
  await tick();
  eq('install failure is swallowed', await c.install_on_exit(), false);
}

console.log('\n=== 11. wiring ===');
{
  const main = strip(read('src/main.js'));
  ok('main.js creates the controller and exposes it',
    /const autoUpdate = create_auto_update_controller\(/.test(main) && /window\.autoUpdate = autoUpdate/.test(main));
  ok('main.js feeds settings-changed into it',
    /window\.autoUpdate\?\.on_settings_changed\(settings\)/.test(main));
  ok('main.js hands the home entry to it (one owner for the button)',
    /home:\s*homeUpdateEntry/.test(main));
  ok('the controller has no second timer owner',
    (main.match(/create_auto_update_controller\(/g) || []).length === 1);

  const init = strip(read('src/init.js'));
  ok('init.js starts it (main window only)',
    /window\.autoUpdate\?\.start\(settings\)/.test(init));
  ok('close flow installs a ready update on exit',
    /window\.autoUpdate\?\.install_on_exit\?\.\(\)/.test(init));

  const settings = strip(read('src/modules/settings/settings.js'));
  ok('settings panel persists autoUpdateMode',
    /settings_save_all_local\(\{ autoUpdateMode: option\.dataset\.value \}\)/.test(settings));
  ok('settings panel reflects the saved mode through one sync helper',
    /_auto_update_mode = \['off', 'check', 'download', 'install'\]\.includes\(settings\.autoUpdateMode\)/.test(settings)
    && /settings_sync_auto_update_mode\(\)/.test(settings));
  ok('auto-download button becomes install when ready',
    /AUTO_READY_MARK/.test(settings) && /autoUpdate\?\.install/.test(settings));

  const updater = strip(read('src/modules/update/updater.js'));
  ok('updater.js exposes download + stashed install',
    /export async function updaterDownload/.test(updater)
    && /export async function updaterInstallStashed/.test(updater));
  // the command names matter: a stashed install that calls the one-shot command
  // re-downloads the whole package and defeats the silent-download work.
  ok('stashed install calls updater_install_stashed (not the one-shot command)',
    /await invoke\('updater_install_stashed'\)/.test(updater));
  ok('download path calls updater_download',
    /await invoke\('updater_download'\)/.test(updater));

  const lib = strip(read('src-tauri/src/lib.rs'));
  ok('Rust has updater_download', /async fn updater_download\(/.test(lib));
  ok('Rust has updater_install_stashed', /async fn updater_install_stashed\(/.test(lib));
  ok('Rust stashes the verified bytes between the two commands',
    (() => {
      const libRaw = read('src-tauri/src/lib.rs');
      return /static UPDATER_STASH:[\s\S]{0,240}?Mutex<Option<StashedUpdate>>/.test(libRaw)
        && /Some\(StashedUpdate \{/.test(libRaw)
        && /\.take\(\)/.test(libRaw);
    })());
  ok('Rust registers both commands',
    /updater_download,\s*\n\s*updater_install_stashed,/.test(read('src-tauri/src/lib.rs')));
  ok('Rust default autoUpdateMode is off', /"autoUpdateMode"\s*:\s*"off"/.test(lib));
  ok('Rust has the on-exit install entry', /async fn auto_update_install_on_exit\(/.test(lib));
  ok('Rust registers the on-exit install entry',
    /auto_update_install_on_exit,/.test(read('src-tauri/src/lib.rs')));
  ok('on-exit install never restarts the app',
    /updater_install_taken\(stashed, false\)/.test(lib));
  ok('on-exit install refuses prerelease builds',
    /app_fetch_build_info\(\)\.prerelease[\s\S]{0,160}return Ok\(false\)/.test(lib));

  // the manual path (startDownload) must be untouched
  const update = strip(read('src/modules/update/update.js'));
  ok('startDownload still resolves the route itself',
    /resolve_update_route\(result, platform, inAppUpdate\)/.test(update));

  const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU'];
  for (const loc of LOCALES) {
    const j = JSON.parse(read('src/locales/' + loc + '.json'));
    ok(loc + ' has settings.autoUpdateMode', typeof j.settings.autoUpdateMode === 'string' && j.settings.autoUpdateMode.trim() !== '');
    ok(loc + ' has settings.autoUpdateModeHint', typeof j.settings.autoUpdateModeHint === 'string' && j.settings.autoUpdateModeHint.trim() !== '');
    ok(loc + ' has settings.updateDownloadedHint', typeof j.settings.updateDownloadedHint === 'string' && j.settings.updateDownloadedHint.trim() !== '');
  }
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  failures: ' + failures.join('; '));
if (fail) process.exitCode = 1;