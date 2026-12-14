// Break each "move icon can swap to a cursor glyph" invariant one at a time and
// assert move-cursor-icon.mjs goes red. Detection looks for the expected label on a
// FAIL line, not at the exit code -- a mutation that breaks module loading produces
// zero FAIL lines and exits non-zero, which is NOT a guard firing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/move-cursor-icon.mjs';

// lib.rs / settings.js etc. are CRLF in the workspace while the repo is LF.
// Multi-line anchors written with '\n' would match nothing ("anchor found 0 times").
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const THEME_SRC = 'src/themes/theme.js';
const THEME_ORIG = readNorm(THEME_SRC);

const PANEL_SRC = 'src/modules/settings/settings-panel.js';
const PANEL_ORIG = readNorm(PANEL_SRC);
const SETTINGS_JS = 'src/modules/settings/settings.js';
const SETTINGS_ORIG = readNorm(SETTINGS_JS);
const INIT_JS = 'src/init.js';
const INIT_ORIG = readNorm(INIT_JS);
const LIB_RS = 'src-tauri/src/lib.rs';
const LIB_ORIG = readNorm(LIB_RS);
const CURSOR_SVG = 'src/themes/icons/move-cursor.svg';
const CURSOR_ORIG = readNorm(CURSOR_SVG);
const READER = 'src/modules/pdf/document_reader.js';
const READER_ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-mut-'));

fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'move-cursor-icon.mjs'));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));

fs.mkdirSync(path.join(tmpDir, 'src', 'themes'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'settings'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'pdf'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'blackboard'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
for (const p of [THEME_SRC, PANEL_SRC, SETTINGS_JS, INIT_JS, READER,
  'src/modules/blackboard/blackboard.js', LIB_RS]) {
  fs.writeFileSync(path.join(tmpDir, p), readNorm(p), 'utf8');
}
// 阅读器源码已拆分：影子树里只放全部 reader 模块的拼接源码。
fs.writeFileSync(path.join(tmpDir, READER), READER_ORIG, 'utf8');
// assets + locales are read-only: copy them so the harness finds them
fs.mkdirSync(path.join(tmpDir, 'src', 'themes', 'icons'), { recursive: true });
for (const f of fs.readdirSync('src/themes/icons')) {
  fs.copyFileSync(path.join('src/themes/icons', f), path.join(tmpDir, 'src', 'themes', 'icons', f));
}
fs.mkdirSync(path.join(tmpDir, 'src', 'locales'), { recursive: true });
for (const f of fs.readdirSync('src/locales')) {
  fs.copyFileSync(path.join('src/locales', f), path.join(tmpDir, 'src', 'locales', f));
}

const REDIRECT = `        let name = (iconName === 'move' && this.theme_fetch_move_cursor_icon()) ? 'move-cursor' : iconName;`;

const MUTATIONS = [
  {
    label: 'redirect deleted entirely (switch does nothing)',
    expect: 'on: move -> move-cursor',
    file: THEME_SRC, orig: THEME_ORIG,
    from: REDIRECT,
    to: `        let name = iconName;`,
  },
  {
    label: 'switch ignored (always swaps to the cursor)',
    expect: 'off: move -> move',
    file: THEME_SRC, orig: THEME_ORIG,
    from: REDIRECT,
    to: `        let name = (iconName === 'move') ? 'move-cursor' : iconName;`,
  },
  {
    label: 'redirect applied to every icon (whole toolbar becomes a cursor)',
    expect: 'on: pen unaffected',
    file: THEME_SRC, orig: THEME_ORIG,
    from: REDIRECT,
    to: `        let name = this.theme_fetch_move_cursor_icon() ? 'move-cursor' : iconName;`,
  },
  {
    // the mutation must be "substring match + concatenated output" to really
    // produce move-cursor-cursor; only changing the match while keeping the
    // constant output is a no-op mutation that catches nothing.
    label: 'substring match + concatenated output (move-cursor -> move-cursor-cursor)',
    expect: 'on: move-cursor passes through (idempotent)',
    file: THEME_SRC, orig: THEME_ORIG,
    from: REDIRECT,
    to: `        let name = (String(iconName).includes('move') && this.theme_fetch_move_cursor_icon()) ? iconName + '-cursor' : iconName;`,
  },
  {
    label: 'case-insensitive match (names like Move get caught)',
    expect: 'on: different case Move untouched',
    file: THEME_SRC, orig: THEME_ORIG,
    from: REDIRECT,
    to: `        let name = (String(iconName).toLowerCase() === 'move' && this.theme_fetch_move_cursor_icon()) ? 'move-cursor' : iconName;`,
  },
  {
    label: 'alias table deleted (six buttons go blank, no error)',
    expect: 'extract ICON_ALIASES',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `const ICON_ALIASES = {`,
    to: `const ICON_ALIASES_UNUSED = {`,
  },
  {
    label: 'alias maps about to a missing file (blank icon, no error)',
    expect: 'alias: about -> info',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `    about: 'info',`,
    to: `    about: 'infos',`,
  },
  {
    label: 'icon path points back at the deleted theme package dir',
    expect: 'off: move -> move',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `        return \`themes/icons/\${name}.svg\`;`,
    to: `        return \`themes/com.viewstage.theme.dark/icons/\${name}.svg\`;`,
  },
  {
    label: 'setter does not refresh already-inserted icons',
    expect: 'setter triggers one full icon pass',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `        this._user_move_cursor_icon = enabled === true;
        // 已插入 DOM 的 <img> 必须重设 src：drBtnMove 与 bbBtnMove 是两处独立创建的
        // DOM，黑板工具栏还是懒加载的，不刷就要等到下次全量加载，而「下次」可能永不来。
        this.theme_load_icons();`,
    to: `        this._user_move_cursor_icon = enabled === true;`,
  },
  {
    // must point at the "bypassing the setter" assertion: through the setter the
    // value is already normalised, so a getter changed to \`!!\` stays green and the
    // wrong expectation label reports "not caught" for a guard that did fire.
    label: 'getter uses truthiness (string "true" counts as on)',
    expect: 'getter: bypassing the setter with "true" still reads off',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `    theme_fetch_move_cursor_icon() {
        return this._user_move_cursor_icon === true;
    },`,
    to: `    theme_fetch_move_cursor_icon() {
        return !!this._user_move_cursor_icon;
    },`,
  },
  {
    label: 'getter defaults to on (upgrading changes appearance)',
    expect: 'default (never set) counts as off',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `    theme_fetch_move_cursor_icon() {
        return this._user_move_cursor_icon === true;
    },`,
    to: `    theme_fetch_move_cursor_icon() {
        return this._user_move_cursor_icon !== false;
    },`,
  },
  {
    label: 'setter does not normalise (stores raw)',
    expect: 'setter normalises 1 to boolean false',
    file: THEME_SRC, orig: THEME_ORIG,
    from: `this._user_move_cursor_icon = enabled === true;`,
    to: `this._user_move_cursor_icon = enabled;`,
  },
  {
    label: 'second switch with the same id appears in the panel',
    expect: 'settings-panel has exactly one moveCursorIconToggle',
    file: PANEL_SRC, orig: PANEL_ORIG,
    from: `<div class="sp-setting-item"><label class="sp-setting-label" for="moveCursorIconToggle" data-i18n="settings.moveCursorIcon">移动工具使用光标图标</label><label class="sp-toggle-switch"><input type="checkbox" switch id="moveCursorIconToggle"><span class="sp-toggle-slider"></span></label></div>`,
    to: `<div class="sp-setting-item"><label class="sp-setting-label" for="moveCursorIconToggle" data-i18n="settings.moveCursorIcon">移动工具使用光标图标</label><label class="sp-toggle-switch"><input type="checkbox" switch id="moveCursorIconToggle"><span class="sp-toggle-slider"></span></label></div><div class="sp-setting-item"><input type="checkbox" id="moveCursorIconToggle"></div>`,
  },
  {
    label: 'switch loses its data-i18n (UI shows the literal key)',
    expect: 'its setting-item carries data-i18n=',
    file: PANEL_SRC, orig: PANEL_ORIG,
    from: `<label class="sp-setting-label" for="moveCursorIconToggle" data-i18n="settings.moveCursorIcon">移动工具使用光标图标</label>`,
    to: `<label class="sp-setting-label" for="moveCursorIconToggle">移动工具使用光标图标</label>`,
  },
  {
    label: 'panel does not restore switch state',
    expect: 'panel restores switch state',
    file: SETTINGS_JS, orig: SETTINGS_ORIG,
    from: `moveCursorIconToggle.checked = settings.moveCursorIcon === true;`,
    to: `moveCursorIconToggle.checked = false;`,
  },
  {
    label: 'toggle does not persist (lost after restart)',
    expect: 'toggle saves to config',
    file: SETTINGS_JS, orig: SETTINGS_ORIG,
    from: `await settings_save_all_local({ moveCursorIcon: enabled });`,
    to: `/* forgot */`,
  },
  {
    label: 'toggle does not apply immediately (needs restart)',
    expect: 'toggle applies immediately',
    file: SETTINGS_JS, orig: SETTINGS_ORIG,
    from: `window.ThemeManager?.theme_set_user_move_cursor_icon?.(enabled);`,
    to: `/* forgot to apply */`,
  },
  {
    label: 'startup does not apply it',
    expect: 'startup applies it',
    file: INIT_JS, orig: INIT_ORIG,
    from: `window.ThemeManager?.theme_set_user_move_cursor_icon?.(settings?.moveCursorIcon === true);`,
    to: `/* startup forgot */`,
  },
  {
    label: 'Rust default flipped to true',
    expect: 'settings_defaults has moveCursorIcon: false',
    file: LIB_RS, orig: LIB_ORIG,
    from: `"moveCursorIcon": false,`,
    to: `"moveCursorIcon": true,`,
  },
  {
    label: 'key dropped from Rust defaults (no bool validation)',
    expect: 'settings_defaults has moveCursorIcon: false',
    file: LIB_RS, orig: LIB_ORIG,
    from: `        // 「移动」工具改用 Windows 光标造型图标。放进 defaults 才能吃到
        // config_validate_and_merge 的 bool 类型校验（同 macosTitleBar）。
        "moveCursorIcon": false,
`,
    to: ``,
  },
  {
    // MIT requires the notice to travel with the asset. Deleting the comment
    // changes nothing visually, so this guard protects legal compliance.
    label: 'provenance / licence comment stripped from the cursor SVG',
    expect: 'cursor SVG records provenance and licence',
    file: CURSOR_SVG, orig: CURSOR_ORIG,
    from: `<!-- Fluent System Icons「Cursor」24 filled · MIT · © 2020 Microsoft Corporation -->\n`,
    to: ``,
  },
  {
    label: 'reader hardcodes the icon name past the resolver',
    expect: 'nothing hardcodes move.svg past the resolver',
    file: READER, orig: READER_ORIG,
    from: `<img data-icon="move" width="16" height="16" alt="移动">`,
    to: `<img src="themes/icons/move.svg" width="16" height="16" alt="移动">`,
  },
];

let pass = 0, fail = 0;

// locale mutation first: strip a key from de-DE.json in the shadow tree
{
  const p = path.join(tmpDir, 'src', 'locales', 'de-DE.json');
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  delete j.settings.moveCursorIcon;
  fs.writeFileSync(p, JSON.stringify(j, null, 2) + '\n', 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes('de-DE has settings.moveCursorIcon'));
  if (caught) { pass++; console.log('PASS  a locale is missing the key   -> de-DE has settings.moveCursorIcon'); }
  else {
    fail++;
    console.log('FAIL  a locale is missing the key   not caught\n' + out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 4).join('\n'));
  }
  fs.copyFileSync('src/locales/de-DE.json', p);
}

for (const m of MUTATIONS) {
  const hits = m.orig.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] anchor appears ' + hits + ' times (must be exactly 1)');
    continue;
  }
  const mutated = m.orig.replace(m.from, m.to);
  if (mutated === m.orig) {
    fail++;
    console.log('FAIL  [' + m.label + '] mutation is a no-op -- reports "caught" while changing nothing');
    continue;
  }
  const dst = path.join(tmpDir, m.file);
  fs.writeFileSync(dst, mutated, 'utf8');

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
  fs.writeFileSync(dst, m.orig, 'utf8');   // restore
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;