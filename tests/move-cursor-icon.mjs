// "Move" icon can swap to a Windows cursor glyph -- behaviour + wiring guard.
// The core logic (theme_fetch_icon_path redirect) only exists at runtime, so the
// three method bodies are cut out of the real source and executed against a mock.
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const THEME_SRC = process.env.THEME_SRC || 'src/themes/theme.js';
const SRC = fs.readFileSync(THEME_SRC, 'utf8');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const ok = Object.is(got, want);
  if (ok) pass++; else fail++;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};
const ok = (label, got) => eq(label, !!got, true);

// theme.js object methods use 4-space indentation and close with "\n    }".
// params must be declared explicitly: the extracted bodies reference
// iconName / enabled, and new Function would otherwise throw ReferenceError --
// a symptom that looks like "the feature is not implemented".
function extractMethod(name, params = []) {
  const m = new RegExp('(?:^|\\n)\\s*' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n\\s{2,6}\\},?').exec(SRC);
  return m ? new Function(...params, m[1]) : null;
}

// ICON_ALIASES must be fed in as well: the method body references it directly.
const aliasBlock = /const ICON_ALIASES = \{([\s\S]*?)\n\};/.exec(SRC);
const ALIASES = aliasBlock ? new Function('return {' + aliasBlock[1] + '};')() : {};

const fetchIconPath = extractMethod('theme_fetch_icon_path', ['iconName', 'ICON_ALIASES']);
const setMoveCursor = extractMethod('theme_set_user_move_cursor_icon', ['enabled']);
const fetchMoveCursor = extractMethod('theme_fetch_move_cursor_icon');

eq('extract theme_fetch_icon_path', !!fetchIconPath, true);
eq('extract theme_set_user_move_cursor_icon', !!setMoveCursor, true);
eq('extract theme_fetch_move_cursor_icon', !!fetchMoveCursor, true);
eq('extract ICON_ALIASES', Object.keys(ALIASES).length >= 15, true);
if (!fetchIconPath || !setMoveCursor || !fetchMoveCursor) process.exit(1);

// mock: with the theme packages gone, the resolver builds themes/icons/<name>.svg
const mkTheme = () => {
  const t = {
    _user_move_cursor_icon: undefined,
    load_calls: 0,
    theme_load_icons() { this.load_calls++; },
  };
  t.theme_set_user_move_cursor_icon = function (v) { return setMoveCursor.call(t, v); };
  t.theme_fetch_move_cursor_icon = function () { return fetchMoveCursor.call(t); };
  t.path = (name) => fetchIconPath.call(t, name, ALIASES);
  return t;
};

const run = () => {
  // ===== 1. off: everything unchanged =====
  {
    const t = mkTheme();
    eq('default (never set) counts as off', fetchMoveCursor.call(t), false);
    eq('off: move -> move', t.path('move'), 'themes/icons/move.svg');
  }
  {
    // The alias table still has to work: data-icon="about" must land on info.svg.
    // After the theme packages were deleted this table is the only mapping source;
    // dropping it silently blanks six buttons.
    const t = mkTheme();
    eq('alias: about -> info', t.path('about'), 'themes/icons/info.svg');
    eq('alias: undo -> reply', t.path('undo'), 'themes/icons/reply.svg');
    eq('unregistered names resolve literally', t.path('gear'), 'themes/icons/gear.svg');
  }

  // ===== 2. on: only move is redirected =====
  {
    const t = mkTheme();
    setMoveCursor.call(t, true);
    eq('switch reports on', fetchMoveCursor.call(t), true);
    eq('on: move -> move-cursor', t.path('move'), 'themes/icons/move-cursor.svg');
  }
  {
    // The redirect must be idempotent: feeding "move-cursor" back in passes through.
    // It guards against an implementation like `iconName + '-cursor'`, which turns
    // 'move-cursor' into 'move-cursor-cursor' -- a blank icon that only shows up
    // while the toggle is on.
    const t = mkTheme();
    setMoveCursor.call(t, true);
    eq('on: move-cursor passes through (idempotent)', t.path('move-cursor'), 'themes/icons/move-cursor.svg');
    eq('on: different case Move untouched', t.path('Move'), 'themes/icons/Move.svg');
  }

  // ===== 3. toggling refreshes already-inserted icons =====
  {
    const t = mkTheme();
    setMoveCursor.call(t, true);
    eq('setter triggers one full icon pass', t.load_calls, 1);
    setMoveCursor.call(t, false);
    eq('switching off refreshes too', t.load_calls, 2);
    eq('back to move', t.path('move'), 'themes/icons/move.svg');
  }

  {
    // "other icons unaffected" must be asserted with the switch already on: without
    // setMoveCursor the redirect never happens, so the whole group is vacuously true
    // even if the redirect were made global.
    const t = mkTheme();
    setMoveCursor.call(t, true);
    eq('precondition: switch really on', fetchMoveCursor.call(t), true);
    for (const name of ['pen', 'eraser', 'reply', 'arrow-repeat', 'blackboard',
      'chevron-left', 'chevron-right', 'dismiss', 'gear']) {
      eq('on: ' + name + ' unaffected', t.path(name), 'themes/icons/' + name + '.svg');
    }
  }

  // ===== 4. normalisation: only strict true counts as on =====
  {
    const t = mkTheme();
    for (const v of [1, 'true', {}, [], 'yes', null, undefined]) {
      setMoveCursor.call(t, v);
      // assert the STORED value, not the getter's reading: the getter uses
      // `=== true`, so `1 === true` is false and a setter that stores raw values
      // would never be caught through the getter.
      eq('setter normalises ' + JSON.stringify(v) + ' to boolean false', t._user_move_cursor_icon, false);
      eq('  getter reads off', fetchMoveCursor.call(t), false);
    }
    setMoveCursor.call(t, true);
    eq('setter stores true as-is', t._user_move_cursor_icon, true);
  }
  {
    const t = mkTheme();
    for (const v of ['true', 1, {}, []]) {
      t._user_move_cursor_icon = v;
      eq('getter: bypassing the setter with ' + JSON.stringify(v) + ' still reads off', fetchMoveCursor.call(t), false);
    }
    t._user_move_cursor_icon = true;
    eq('getter: only true reads on', fetchMoveCursor.call(t), true);
  }

  // ===== 5. no Tauri / no theme package: no crash, no lost redirect =====
  {
    const t = mkTheme();
    setMoveCursor.call(t, true);
    eq('on resolves inside the unified icon dir', t.path('move'), 'themes/icons/move-cursor.svg');
    setMoveCursor.call(t, false);
    eq('off resolves inside the unified icon dir', t.path('move'), 'themes/icons/move.svg');
  }

  // ===== 6. asset: exactly one copy =====
  const ICON = 'src/themes/icons/move-cursor.svg';
  let body = null;
  try { body = fs.readFileSync(ICON, 'utf8').trim(); } catch (_) {}
  ok('themes/icons has move-cursor.svg', body);
  // two-tone: a monochrome cursor at 16px is an unrecognisable blob
  ok('cursor SVG is two-tone (fill + stroke)', body && /fill="#fff"/.test(body) && /stroke="#000"/.test(body));
  ok('cursor SVG has stroke-miterlimit (sharp tip not clipped)', body && /stroke-miterlimit/.test(body));
  // glyph comes from Fluent System Icons (MIT): the two-tone treatment is our call,
  // the provenance is a licence requirement -- assert them separately.
  ok('cursor SVG records provenance and licence', body && /Fluent System Icons/.test(body) && /MIT/.test(body));

  // ===== 7. wiring: exactly one switch in the settings panel =====
  const panel = fs.readFileSync('src/modules/settings/settings-panel.js', 'utf8');
  eq('settings-panel has exactly one moveCursorIconToggle',
    (panel.match(/id="moveCursorIconToggle"/g) || []).length, 1);
  // anchor on the switch's own line (240 chars back = same .sp-setting-item)
  const toggleAt = panel.indexOf('id="moveCursorIconToggle"');
  ok('switch line exists', toggleAt > 0);
  const labelBefore = panel.slice(Math.max(0, toggleAt - 240), toggleAt);
  ok('its setting-item carries data-i18n="settings.moveCursorIcon"',
    labelBefore.includes('data-i18n="settings.moveCursorIcon"'));

  // ===== 8. wiring: read / save / startup =====
  const settingsJs = fs.readFileSync('src/modules/settings/settings.js', 'utf8');
  ok('panel restores switch state', settingsJs.includes('moveCursorIconToggle.checked = settings.moveCursorIcon === true'));
  ok('toggle saves to config', settingsJs.includes('settings_save_all_local({ moveCursorIcon: enabled })'));
  ok('toggle applies immediately', settingsJs.includes('theme_set_user_move_cursor_icon?.(enabled)'));

  const initJs = fs.readFileSync('src/init.js', 'utf8');
  ok('startup applies it (or a restart loses the setting)',
    /theme_set_user_move_cursor_icon\?\.\(settings\?\.moveCursorIcon === true\)/.test(initJs));

  // ===== 9. Rust default =====
  const libRs = fs.readFileSync('src-tauri/src/lib.rs', 'utf8');
  // one assertion covers both halves (key present AND false): splitting them makes
  // "changed to true" and "deleted key" indistinguishable in the report.
  ok('settings_defaults has moveCursorIcon: false (in defaults so bool is validated)',
    /"moveCursorIcon"\s*:\s*false/.test(libRs));

  // ===== 10. all 9 locales carry the key =====
  const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU'];
  for (const loc of LOCALES) {
    const j = JSON.parse(fs.readFileSync('src/locales/' + loc + '.json', 'utf8'));
    const v = j.settings && j.settings.moveCursorIcon;
    ok(loc + ' has settings.moveCursorIcon', typeof v === 'string' && v.trim() !== '');
    // format_translate returns the key itself on a miss
    ok(loc + ' value is not the key itself', v !== 'settings.moveCursorIcon');
  }

  // ===== 11. both "move" buttons go through the resolver =====
  const reader = read_reader_source();
  const bb = fs.readFileSync('src/modules/blackboard/blackboard.js', 'utf8');
  ok('reader drBtnMove has data-icon="move"', /id="drBtnMove"[\s\S]{0,120}?data-icon="move"/.test(reader));
  ok('blackboard bbBtnMove uses img(\'move\')', /btn\('bbBtnMove'[\s\S]{0,120}?img\('move'/.test(bb));
  ok('nothing hardcodes move.svg past the resolver',
    !/icons\/move\.svg/.test(reader) && !/icons\/move\.svg/.test(bb));

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  if (fail) process.exitCode = 1;
};

run();