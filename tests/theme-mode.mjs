/**
 * theme-mode.mjs -- appearance refactor: light/dark, accent colour, toolbar position
 *
 * The interesting behaviour only exists at runtime: matchMedia resolution, dataset
 * writes, inline custom-colour properties, hex normalisation. So the real
 * ThemeManager is loaded (node:vm with a fake window/document) and executed.
 *
 * Covers:
 *   1. mode: light / dark / system (+ system following matchMedia changes)
 *   2. accent: presets, custom hex, invalid input, idempotency
 *   3. toolbar position: three values + invalid fallback
 *   4. theme_apply_settings as the single entry point
 *   5. wiring: html links the single stylesheet, Rust defaults, legacy theme key
 *      migrated to themeMode, no leftovers of the deleted theme packages
 *   6. 9 locales carry the new keys
 */
import fs from 'node:fs';
import path from 'node:path';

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

const THEME_SRC = read('src/themes/theme.js');

/* ---------- fake DOM ---------- */
function makeEnv({ dark = false } = {}) {
  const root = {
    dataset: {},
    style: {
      _p: {},
      setProperty(k, v) { this._p[k] = v; },
      removeProperty(k) { delete this._p[k]; }
    },
  };
  const listeners = {};
  const mq = {
    matches: dark,
    addEventListener(t, fn) { (listeners[t] = listeners[t] || []).push(fn); },
    removeEventListener(t, fn) {
      if (listeners[t]) listeners[t] = listeners[t].filter(f => f !== fn);
    },
  };
  const win = {
    // 真实平台每次 matchMedia 都返回**新对象**：mock 必须照此建模，否则
    // 「每次应用都新建 MediaQueryList」在行为上完全看不出来（见第 1 节高压用例）。
    // matches 与监听器共享，现有行为断言不受影响。
    matchMedia: () => ({
      get matches() { return mq.matches; },
      addEventListener: mq.addEventListener,
      removeEventListener: mq.removeEventListener,
    }),
    i18n: { format_translate: (k) => k },
  };
  const doc = {
    documentElement: root,
    readyState: 'complete',
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  return { win, doc, root, mq, listeners };
}

function loadTheme(env) {
  // theme.js is an ES module (ends with `export default ...`). Strip the export
  // statements so the body can run inside new Function; ThemeManager itself is
  // assigned to window, which is all we need here.
  const body = THEME_SRC
    .replace(/^\s*export\s+default[^\n]*\n?/gm, '')
    .replace(/^\s*export\s+\{[^}]*\}[^\n]*\n?/gm, '');
  const factory = new Function('window', 'document', body + '\nreturn ThemeManager;');
  return factory(env.win, env.doc);
}

/* ===== 1. mode ===== */
console.log('=== 1. mode ===');
{
  const env = makeEnv();
  const T = loadTheme(env);
  eq('module load applies light by default (styles.css base is dark, no flash)',
    env.root.dataset.mode, 'light');
  T.theme_apply_mode('dark');
  eq('dark is written to the element', env.root.dataset.mode, 'dark');
  T.theme_apply_mode('light');
  eq('light is written back', env.root.dataset.mode, 'light');
  eq('mode is remembered', T.theme_fetch_mode(), 'light');

  // invalid values fall back to light, never to dark or undefined
  T.theme_apply_mode('darkness');
  eq('invalid mode falls back to light', env.root.dataset.mode, 'light');
  T.theme_apply_mode(undefined);
  eq('undefined mode falls back to light', env.root.dataset.mode, 'light');
}
{
  // system: resolved from matchMedia at apply time
  const env = makeEnv({ dark: true });
  const T = loadTheme(env);
  T.theme_apply_mode('system');
  eq('system + OS dark resolves to dark', env.root.dataset.mode, 'dark');
  eq('preference stays "system"', T.theme_fetch_mode(), 'system');
}
{
  const env = makeEnv({ dark: false });
  const T = loadTheme(env);
  T.theme_apply_mode('system');
  eq('system + OS light resolves to light', env.root.dataset.mode, 'light');
  // switching the OS while running must flip the attribute without any user action
  env.mq.matches = true;
  (env.listeners.change || []).forEach(fn => fn());
  eq('OS switch flips data-mode while running', env.root.dataset.mode, 'dark');
  // ...and switching the preference away from system must REMOVE the listener.
  // The probe sets the OS to the opposite value first: a leftover listener that
  // re-resolves the *current* preference is indistinguishable from "no listener"
  // if the OS value happens to agree with it.
  T.theme_apply_mode('light');
  env.mq.matches = true;
  (env.listeners.change || []).forEach(fn => fn());
  eq('after leaving system, OS changes are ignored', env.root.dataset.mode, 'light');
}
{
  // 高压：反复应用外观设置（settings-changed 的 payload 是全量，每次保存都会走
  // 一整轮）不得新建 MediaQueryList、也不得产生新的监听器身份。
  // matchMedia 每次都返回同一个 mq，只看行为的话「每次新建」与「缓存」完全一样，
  // 所以这里数调用次数与监听器身份集合。
  const env = makeEnv({ dark: false });
  const T = loadTheme(env);
  T.theme_apply_mode('system');
  const firstMq = T._mediaQuery;
  for (let i = 0; i < 500; i++) {
    T.theme_apply_settings({ themeMode: 'system', themeAccent: 'blue', toolbarPosition: 'right-bottom' });
  }
  eq('500 次应用复用同一个 MediaQueryList', T._mediaQuery === firstMq, true);
  eq('500 次应用只有一种监听器身份（重复注册靠平台去重）', new Set(env.listeners.change || []).size, 1);
}
{
  // no matchMedia at all (very old WebView): must not throw, falls back to light
  const env = makeEnv();
  delete env.win.matchMedia;
  const T = loadTheme(env);
  let threw = null;
  try { T.theme_apply_mode('system'); } catch (e) { threw = String(e); }
  eq('no matchMedia does not throw', threw, null);
  eq('no matchMedia still resolves (light)', env.root.dataset.mode, 'light');
}
{
  // matchMedia that throws (unsupported query on some WebViews) must not take the
  // whole startup down: the app has to fall back to light and keep running.
  const env = makeEnv();
  env.win.matchMedia = () => { throw new Error('unsupported media query'); };
  const T = loadTheme(env);
  let threw = null;
  try { T.theme_apply_mode('system'); } catch (e) { threw = String(e); }
  eq('a throwing matchMedia does not crash', threw, null);
  eq('a throwing matchMedia falls back to light', env.root.dataset.mode, 'light');
}

/* ===== 2. accent ===== */
console.log('\n=== 2. accent ===');
{
  const env = makeEnv();
  const T = loadTheme(env);
  eq('default accent is blue', T.theme_fetch_accent(), 'blue');
  T.theme_apply_accent('green');
  eq('preset switches data-accent', env.root.dataset.accent, 'green');
  eq('preset reports its hex', T.theme_fetch_accent_hex(), '#10b981');
  T.theme_apply_accent('nope');
  eq('unknown preset falls back to blue', env.root.dataset.accent, 'blue');
}
{
  const env = makeEnv();
  const T = loadTheme(env);
  // custom hex: written as inline properties so it beats [data-accent] rules
  T.theme_apply_accent('custom', '#ABCDEF');
  eq('custom sets data-accent=custom', env.root.dataset.accent, 'custom');
  eq('custom writes --color-brand-accent', env.root.style._p['--color-brand-accent'], '#abcdef');
  eq('custom writes --color-brand-accent-rgb', env.root.style._p['--color-brand-accent-rgb'], '171 205 239');
  eq('custom is normalised to lowercase hex', T.theme_fetch_accent_hex(), '#abcdef');
  // switching back to a preset must clear the inline properties, otherwise the
  // custom colour silently wins over every preset forever.
  T.theme_apply_accent('violet');
  eq('leaving custom clears the inline accent', env.root.style._p['--color-brand-accent'], undefined);
  eq('leaving custom clears the rgb triplet', env.root.style._p['--color-brand-accent-rgb'], undefined);
  eq('preset applies again', env.root.dataset.accent, 'violet');
}
{
  const env = makeEnv();
  const T = loadTheme(env);
  for (const bad of ['', '#12', '#12345', 'red', '#gggggg', null, 42, '#1234567']) {
    const r = T.theme_apply_accent('custom', bad);
    eq('invalid custom colour ' + JSON.stringify(bad) + ' falls back to blue', r, 'blue');
  }
  ok('no inline colour was written for invalid input',
    Object.keys(env.root.style._p).length === 0);
}
{
  const env = makeEnv();
  const T = loadTheme(env);
  for (const [inp, want] of [['3b82f6', '#3b82f6'], ['  #3B82F6 ', '#3b82f6'], ['#ffffff', '#ffffff']]) {
    eq('theme_normalize_hex(' + JSON.stringify(inp) + ')', T.theme_normalize_hex(inp), want);
  }
  for (const bad of ['3b82f', '#3b82fg', 'rgb(0,0,0)', '#', undefined, {}]) {
    eq('theme_normalize_hex(' + JSON.stringify(bad) + ') is empty', T.theme_normalize_hex(bad), '');
  }
  eq('theme_hex_to_rgb parses the triplet', T.theme_hex_to_rgb('#3b82f6'), '59 130 246');
}

/* ===== 3. toolbar position ===== */
console.log('\n=== 3. toolbar position ===');
{
  const env = makeEnv();
  const T = loadTheme(env);
  eq('default position is right-bottom', T.theme_fetch_toolbar_position(), 'right-bottom');
  eq('data-toolbar-pos defaults', env.root.dataset.toolbarPos, 'right-bottom');
  for (const pos of ['left-bottom', 'bottom-center', 'right-bottom']) {
    eq('applying ' + pos, T.theme_apply_toolbar_position(pos), pos);
    eq('  element attribute follows', env.root.dataset.toolbarPos, pos);
  }
  T.theme_apply_toolbar_position('top-center');
  eq('unknown position falls back to right-bottom', env.root.dataset.toolbarPos, 'right-bottom');
  eq('unknown position is not remembered', T.theme_fetch_toolbar_position(), 'right-bottom');
}

/* ===== 4. theme_apply_settings: one entry point ===== */
console.log('\n=== 4. theme_apply_settings ===');
{
  const env = makeEnv({ dark: true });
  const T = loadTheme(env);
  const st = T.theme_apply_settings({
    themeMode: 'system', themeAccent: 'cyan', themeAccentCustom: '#112233',
    toolbarPosition: 'bottom-center', showToolbarText: false, moveCursorIcon: true,
  });
  eq('returns the resolved mode', st.mode, 'dark');
  eq('returns the accent', st.accent, 'cyan');
  eq('returns the toolbar position', st.toolbarPos, 'bottom-center');
  eq('canvas background follows the mode', st.canvasBgColor, '#1a1a1a');
  eq('dark canvas colour constant', T.theme_fetch_canvas_bg_color(), '#1a1a1a');
  T.theme_apply_settings({ themeMode: 'light' });
  eq('light canvas colour', T.theme_fetch_canvas_bg_color(), '#ffffff');
}
{
  const env = makeEnv();
  const T = loadTheme(env);
  // absent keys keep the previous value: settings-changed carries the full object
  // today, but a partial payload must not silently reset the appearance.
  T.theme_apply_mode('dark');
  T.theme_apply_accent('red');
  T.theme_apply_toolbar_position('left-bottom');
  T.theme_apply_settings({ showToolbarText: true });
  eq('partial payload keeps the mode', env.root.dataset.mode, 'dark');
  eq('partial payload keeps the accent', env.root.dataset.accent, 'red');
  eq('partial payload keeps the position', env.root.dataset.toolbarPos, 'left-bottom');
}

/* ===== 5. wiring ===== */
console.log('\n=== 5. wiring ===');
{
  const index = read('src/index.html');
  ok('index.html links the single stylesheet', index.includes('href="themes/theme.css"'));
  ok('theme.css comes after styles.css (it overrides the dark base)',
    index.indexOf('href="styles.css"') < index.indexOf('href="themes/theme.css"'));
  ok('index.html seeds data-mode to avoid a dark flash',
    /<html[^>]+data-mode="light"/.test(index));
  const oobeHtml = read('src/oobe.html');
  ok('oobe.html links the same stylesheet', oobeHtml.includes('href="themes/theme.css"'));

  const css = read('src/themes/theme.css');
  const spCss = read('src/modules/settings/settings.css');
  // 设置面板把所有按钮黑白化，强调色色块必须豁免，否则 8 个预设全是灰点。
  const grayRule = /([^{}]*)\{[^}]*filter:\s*grayscale\(1\)/.exec(spCss);
  const unsetRule = /([^{}]*)\{[^}]*filter:\s*none/.exec(spCss);
  ok('button grayscale rule exists', !!grayRule);
  ok('accent swatches are exempt from grayscale',
    !!unsetRule && unsetRule[1].includes('.sp-accent-swatch'));
  ok('one stylesheet: light tokens in :root', /^:root \{[\s\S]*?--color-canvas: #ffffff/m.test(css));
  ok('dark tokens scoped by attribute', /:root\[data-mode="dark"\]/.test(css));
  // 深色块不得重声明强调色入口变量：两者同为 :root[属性] 选择器、深色块更靠后，
  // 一旦写了就会把强调色预设永远盖回默认蓝（深色模式下强调色失效）。
  const darkBlock = /:root\[data-mode="dark"\]\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] || '';
  ok('dark token block found', darkBlock.length > 0);
  for (const v of ['--color-brand-accent:', '--color-brand-accent-rgb:', '--color-brand-accent-light:']) {
    ok(`dark block does not redeclare ${v}`, !darkBlock.includes(v));
  }
  // 文件类型图标底色必须随模式走：PDF/Word 图标是透明底的彩色图形，
  // 深色模式下固定白底就是一块刺眼的白方块。
  ok('file-type icon background adapts in dark mode',
    /--file-type-icon-bg:\s*rgba\(255, 255, 255, 0\.1\)/.test(darkBlock));
  const allCss = css + '\n' + spCss + '\n' + read('src/styles.css');
  ok('pdf/doc icon rules consume the token',
    (allCss.match(/\.file-type-icon\.type-(?:pdf|doc) \{ background: var\(--file-type-icon-bg/g) || []).length >= 2);
  ok('no pdf/doc icon rule is hardcoded white',
    !/\.file-type-icon\.type-(?:pdf|doc) \{\s*background:\s*#fff;/.test(allCss));

  // 强调色拓展到关键交互态：当前工具 / 设置当前页 / 标题栏标签 / 页码 / 选项组选中
  for (const [label, re] of [
    ['阅读器当前工具用强调色', /\.toolbar-btn\.active[\s\S]{0,400}?color-brand-accent/],
    ['设置侧边栏当前页有强调条', /#settingsSidebar \.sidebar-item\.sp-active[\s\S]{0,300}?--color-brand-accent/],
    ['标题栏激活标签用强调色', /--tab-accent:\s*var\(--color-brand-accent\)/],
    ['选项组选中项用强调色', /\.sp-option-btn\.sp-active\s*\{[^}]*color:\s*var\(--color-brand-accent\)/],
  ]) {
    ok(label, re.test(allCss));
  }
  ok('no stylesheet is injected at runtime any more',
    !/createElement\('link'\)/.test(THEME_SRC) && !/createElement\("link"\)/.test(THEME_SRC));
  ok('theme packages are gone', !fs.existsSync('src/themes/com.viewstage.theme.simplify')
    && !fs.existsSync('src/themes/com.viewstage.theme.dark'));
  ok('icons live in one directory', fs.existsSync('src/themes/icons/move.svg'));

  // accent rules must exist for every preset the settings panel offers
  const panel = read('src/modules/settings/settings-panel.js');
  for (const a of ['blue', 'green', 'orange', 'red', 'violet', 'cyan', 'pink', 'slate']) {
    ok(`[data-accent="${a}"] defined in theme.css`, css.includes(`:root[data-accent="${a}"]`));
    ok(`settings panel offers accent ${a}`, panel.includes(`data-value="${a}"`));
  }
  // toolbar positions: two override rules + the base rule + three buttons
  // the toolbar position CSS itself is guarded in tests/toolbar-position.mjs
  const stylesCss = read('src/styles.css');
  for (const pos of ['left-bottom', 'bottom-center']) {
    ok(`settings panel offers ${pos}`, panel.includes(`data-value="${pos}"`));
  }

  const settingsJs = strip(read('src/modules/settings/settings.js'));
  ok('settings.js uses theme_apply_settings (single entry)',
    /theme_apply_settings\?\.\(/.test(settingsJs));
  // comments stripped: a comment naming the old API would otherwise trip this.
  const jsFiles = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js') && !/pdf\.(min|worker)\.min?\.m?js$/.test(e.name)) jsFiles.push(p);
    }
  })('src');
  ok('no leftover theme_update_active call anywhere in src/',
    !jsFiles.some(f => strip(read(f)).includes('theme_update_active')));
  const mainJs = strip(read('src/main.js'));
  ok('main.js re-applies appearance on settings-changed',
    /ThemeManager\.theme_apply_settings\(settings\)/.test(mainJs));
  ok('main.js re-syncs the sidebar band when the toolbar moves',
    /_sync_sidebar_toolbar_band\?\.\(\)/.test(mainJs));
  ok('main.js listens for OS colour-scheme changes (canvas bg is inline style)',
    /theme_on_mode_change\(/.test(mainJs));
  const initJs = strip(read('src/init.js'));
  ok('init.js applies appearance at startup',
    /ThemeManager\.theme_apply_settings\(settings\)/.test(initJs));
  ok('dead btnToggleTheme listener removed', !strip(read('src/init.js')).includes('btnToggleTheme'));

  const libRs = strip(read('src-tauri/src/lib.rs'));
  // 只看 config_fetch_default 的函数体：Rust 单测里也有 "themeMode": "light"
  // 之类的字面量，整份源码匹配会被测试代码顶住（默认值被翻成 dark 也不变红）。
  const defaultsBody = /fn config_fetch_default\(\)[\s\S]*?\n\}/.exec(libRs)?.[0] || '';
  ok('locates config_fetch_default in lib.rs', defaultsBody.length > 0);
  ok('Rust defaults themeMode: light', /"themeMode"\s*:\s*"light"/.test(defaultsBody));
  ok('Rust defaults themeAccent: blue', /"themeAccent"\s*:\s*"blue"/.test(defaultsBody));
  ok('Rust defaults themeAccentCustom', /"themeAccentCustom"\s*:\s*"#3b82f6"/.test(defaultsBody));
  ok('Rust defaults toolbarPosition: right-bottom', /"toolbarPosition"\s*:\s*"right-bottom"/.test(defaultsBody));
  ok('old theme key removed from defaults', !/"theme"\s*:/.test(defaultsBody));
  ok('legacy theme key migrated to themeMode (simplify/dark)',
    /old\.contains\("dark"\)/.test(libRs) && /m\.remove\("theme"\)/.test(libRs));
  ok('user-theme commands removed from the invoke handler',
    (() => {
      const lib = read('src-tauri/src/lib.rs');
      const m = /tauri::generate_handler!\[([\s\S]*?)\]/.exec(lib);
      return !!m && !/theme_list_user|theme_import_vst|dir_fetch_theme|theme_get_preview|theme_delete/.test(m[1]);
    })());
  ok('oobe.js applies appearance from state at startup',
    /theme_apply_settings\(state\)/.test(strip(read('src/oobe.js'))));
}
{
  // 9 locales
  const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU'];
  const KEYS = ['appearance', 'appearanceHint', 'themeMode', 'themeModeLight', 'themeModeDark',
    'themeModeSystem', 'accentColor', 'accentColorHint', 'accentCustom',
    'toolbarPosition', 'toolbarPosRight', 'toolbarPosLeft', 'toolbarPosCenter'];
  for (const loc of LOCALES) {
    const j = JSON.parse(read('src/locales/' + loc + '.json'));
    const missing = KEYS.filter(k => typeof j.settings[k] !== 'string' || !j.settings[k].trim());
    eq(loc + ' carries every appearance key', missing.join(','), '');
    const accentMissing = ['Blue', 'Green', 'Orange', 'Red', 'Violet', 'Cyan', 'Pink', 'Slate']
      .filter(a => typeof j.settings['accent' + a] !== 'string' || !j.settings['accent' + a].trim());
    eq(loc + ' carries every accent name', accentMissing.join(','), '');
    // retired theme keys must be gone: a stale key hides that the feature died
    for (const dead of ['theme', 'themeDark', 'themeSimplify', 'themeBuiltinSuffix', 'deleteTheme']) {
      eq(loc + ' dropped retired key ' + dead, j.settings[dead] !== undefined, false);
    }
  }
  for (const loc of LOCALES) {
    const j = JSON.parse(read('src/locales/' + loc + '.json'));
    ok(loc + ' has oobe.selectAppearance',
      typeof j.oobe.selectAppearance === 'string' && j.oobe.selectAppearance.trim() !== '');
  }
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  failures: ' + failures.join('; '));
if (fail) process.exitCode = 1;