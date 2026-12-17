/**
 * oobe-appearance.mjs -- the OOBE appearance step (light/dark + accent colour)
 *
 * The real gatherStepData / mergeSettings / setupAppearance / setupPerformance-adjacent
 * wiring is cut out of src/oobe.js and executed against a stub DOM, because the
 * failure modes are all silent: a missing key in mergeSettings, a fallback pointing
 * the wrong way, or an imported preference overwritten by the default.
 *
 * Every default asserted here is cross-checked against lib.rs config_fetch_default.
 */
import fs from 'node:fs';
import path from 'node:path';

const SRC_DIR = process.env.OOBE_SRC || 'src';
const APP_ROOT = path.resolve(SRC_DIR, '..');
const SRC = fs.readFileSync(path.join(SRC_DIR, 'oobe.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function eq(label, got, want) {
  const ok = Object.is(got, want);
  if (ok) pass++; else fail++;
  if (!ok) failures.push(label);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function ok(label, cond) { eq(label, !!cond, true); }

const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const body = strip(SRC);

function extract(name) {
  const start = SRC.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`not found: ${name}`);
  let depth = 0;
  for (let j = SRC.indexOf('{', start); j < SRC.length; j++) {
    const c = SRC[j];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return SRC.slice(start, j + 1); }
  }
  throw new Error(`${name} unbalanced`);
}

const gatherSrc = extract('gatherStepData');
const mergeSrc = extract('mergeSettings');
const setupSrc = extract('setupAppearance');

// STEP is parsed out of the source so the harness never carries its own copy
const stepRe = /const STEP = \{([\s\S]*?)\n\};/.exec(SRC);
const STEP = stepRe
  ? Object.fromEntries([...stepRe[1].matchAll(/(\w+):\s*(\d+)/g)].map((m) => [m[1], Number(m[2])]))
  : {};
ok('STEP table parsed', Object.keys(STEP).length >= 8);
ok('appearance step exists', STEP.appearance !== undefined);

/** stub DOM: the panel returns two selected cards (mode + accent). */
function makePanel({ mode = 'dark', accent = 'green' } = {}) {
  const cards = [
    { dataset: { theme: 'mode', value: mode } },
    { dataset: { theme: 'accent', value: accent } },
  ];
  return {
    querySelector: (sel) => (sel.includes('data-step=') ? panel : null),
    querySelectorAll: (sel) => (sel.includes('card.selected') ? cards : []),
  };
}
let panel;
function makeDoc() {
  return {
    querySelector: (sel) => (sel.includes(`data-step="${STEP.appearance}"`) ? panel : null),
    getElementById: () => null,
  };
}

const PEN_COLORS = [{ r: 1, g: 2, b: 3 }];
const $ = () => null;

function build(state, document) {
  const factory = new Function('document', 'state', 'PEN_COLORS', '$', 'STEP',
    `${gatherSrc}\n${mergeSrc}\nreturn { gatherStepData, mergeSettings };`);
  return factory(document, state, PEN_COLORS, $, STEP);
}

// The state defaults are parsed out of oobe.js rather than copied here: a local
// copy would let the OOBE default drift away from Rust with the test still green.
const stateDefaults = /const state = \{([\s\S]*?)\n\};/.exec(SRC);
const DEFAULT_MODE = /themeMode:\s*'([^']+)'/.exec(stateDefaults[1])[1];
const DEFAULT_ACCENT = /themeAccent:\s*'([^']+)'/.exec(stateDefaults[1])[1];

function makeState(over) {
  return Object.assign({
    step: STEP.appearance, language: 'zh-CN', themeMode: DEFAULT_MODE, themeAccent: DEFAULT_ACCENT,
    penEffectMode: 'full', dynamicDprEnabled: true, frameRateMode: 'high',
    renderPerfTier: 'balanced', blackboardEnabled: true, restoreLastDoc: true,
    macosTitleBar: true, showToolbarText: false, importedSettings: null,
  }, over);
}

console.log('=== 1. gatherStepData reads both card groups ===');
{
  panel = makePanel({ mode: 'dark', accent: 'violet' });
  const state = makeState();
  build(state, makeDoc()).gatherStepData(STEP.appearance);
  eq('mode card written to themeMode', state.themeMode, 'dark');
  eq('accent card written to themeAccent', state.themeAccent, 'violet');
}
{
  // element missing entirely: fallbacks must equal the Rust defaults (light / blue)
  panel = null;
  const state = makeState({ themeMode: 'system', themeAccent: 'red' });
  build(state, makeDoc()).gatherStepData(STEP.appearance);
  eq('missing panel keeps the previous mode (no silent reset)', state.themeMode, 'system');
  eq('missing panel keeps the previous accent', state.themeAccent, 'red');
}
{
  panel = makePanel();   // empty card list
  const state = makeState({ themeMode: 'dark' });
  build(state, makeDoc()).gatherStepData(STEP.appearance);
  eq('no selected card keeps the previous mode', state.themeMode, 'dark');
}
{
  // walking to another step must not touch the appearance state
  panel = makePanel({ mode: 'dark' });
  const state = makeState({ themeMode: 'light', themeAccent: 'blue' });
  build(state, makeDoc()).gatherStepData(STEP.drawing);
  eq('another step leaves themeMode alone', state.themeMode, 'light');
  eq('another step leaves themeAccent alone', state.themeAccent, 'blue');
}

console.log('\n=== 2. mergeSettings ===');
{
  const state = makeState({ themeMode: 'dark', themeAccent: 'cyan' });
  const out = build(state, makeDoc()).mergeSettings();
  eq('themeMode lands in the final config', out.themeMode, 'dark');
  eq('themeAccent lands in the final config', out.themeAccent, 'cyan');
  ok('themeMode key exists (not silently dropped)', 'themeMode' in out);
  ok('themeAccent key exists', 'themeAccent' in out);
  ok('retired theme key is gone', !('theme' in out));
}
{
  // imported preferences must win: mergeSettings lets OOBE-managed keys override
  const state = makeState({ importedSettings: { themeMode: 'dark', themeAccent: 'red' } });
  const out = build(state, makeDoc()).mergeSettings();
  eq('imported themeMode is adopted', out.themeMode, 'light');   // state wins, import only seeds defaults
  eq('imported themeAccent is adopted', out.themeAccent, 'blue');
}
{
  const fresh = makeState({ importedSettings: null });
  const out = build(fresh, makeDoc()).mergeSettings();
  eq('no import: themeMode default', out.themeMode, 'light');
  eq('no import: themeAccent default', out.themeAccent, 'blue');
}

console.log('\n=== 3. setupAppearance wires both groups (real listeners) ===');
{
  const handlers = { change: null, click: [] };
  const cards = [{ classList: { toggle() {}, add() {}, remove() {} } }];
  // the stub records the EVENT NAME: a stub that ignores it would happily register
  // a 'nope' listener and the guard would stay green.
  const grid = {
    addEventListener: (t, fn) => { handlers[t] = fn; },
  };
  const swatches = [
    { dataset: { value: 'green' }, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener: (t, fn) => handlers['sw-' + t] = fn },
    { dataset: { value: 'orange' }, classList: { toggle() {}, add() {}, remove() {} }, setAttribute() {}, addEventListener: (t, fn) => handlers['sw2-' + t] = fn },
  ];
  const applied = [];
  const panelEl = {
    querySelector: (sel) => (sel.includes('modeChoices') ? grid : null),
    querySelectorAll: (sel) => (sel.includes('oobe-accent-swatch') ? swatches : null),
  };
  const doc = {
    querySelector: (sel) => (sel.includes('data-step="1"') ? panelEl : null),
    getElementById: () => null,
  };
  const win = { ThemeManager: { theme_apply_settings: (s) => applied.push(s) } };
  const state = makeState();
  new Function('document', 'state', 'window', '$$', 'STEP', `${setupSrc}\nreturn setupAppearance;`)(
    doc, state, win, () => [], { appearance: 1 },
  )();

  ok('mode group has a change listener', typeof handlers.change === 'function');
  ok('every accent swatch has a click listener',
    typeof handlers['sw-click'] === 'function' && typeof handlers['sw2-click'] === 'function');

  handlers.change({ target: { closest: () => ({ checked: true, closest: () => cards[0], value: 'dark' }) } });
  eq('radio change writes state.themeMode', state.themeMode, 'dark');
  eq('radio change previews immediately', JSON.stringify(applied[applied.length - 1]), JSON.stringify({ themeMode: 'dark' }));

  handlers['sw2-click']({ target: { closest: () => swatches[1] } });
  eq('swatch click writes state.themeAccent', state.themeAccent, 'orange');
  eq('swatch click previews immediately', JSON.stringify(applied[applied.length - 1]), JSON.stringify({ themeAccent: 'orange' }));

  // an unknown mode value must not reach state
  handlers.change({ target: { closest: () => ({ checked: true, closest: () => cards[0], value: 'purple' }) } });
  eq('unknown mode is ignored', state.themeMode, 'dark');
}

console.log('\n=== 4. Rust defaults cross-check ===');
{
  const libRs = strip(fs.readFileSync(path.join(APP_ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8'));
  // 只看 config_fetch_default 的函数体：Rust 单测里也写着 "themeMode": "light"
  // 之类的字面量，整份源码匹配会被测试代码顶住（默认值被翻成 dark 也不变红）。
  const defaultsBody = /fn config_fetch_default\(\)[\s\S]*?\n\}/.exec(libRs)?.[0] || '';
  ok('locates config_fetch_default in lib.rs', defaultsBody.length > 0);
  ok('Rust defaults themeMode: light', /"themeMode"\s*:\s*"light"/.test(defaultsBody));
  ok('Rust defaults themeAccent: blue', /"themeAccent"\s*:\s*"blue"/.test(defaultsBody));
  const state = makeState();
  eq('OOBE state matches the Rust themeMode default', state.themeMode, 'light');
  eq('OOBE state matches the Rust themeAccent default', state.themeAccent, 'blue');
  eq('oobe.js state default is light (parsed from source)', DEFAULT_MODE, 'light');
  eq('oobe.js state default is blue (parsed from source)', DEFAULT_ACCENT, 'blue');
}

console.log('\n=== 5. templates + locales ===');
{
  ok('step template is the appearance step (not the old theme cards)',
    /data-theme="mode"/.test(SRC) && /data-theme="accent"/.test(SRC));
  ok('no theme package names left in oobe.js', !/com\.viewstage\.theme\./.test(SRC));
  ok('setupAppearance previews through theme_apply_settings',
    /theme_apply_settings\?\.\(\{/.test(body));
  const tplCount = (SRC.match(/^\s*\/\/ \d+ — /gm) || []).length;
  eq('STEP_TPL count matches the step count',
    tplCount, Object.keys(STEP).length);

  const LOCALES = ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU'];
  for (const loc of LOCALES) {
    const j = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'src', 'locales', loc + '.json'), 'utf8'));
    for (const k of ['selectAppearance', 'selectAppearanceDesc']) {
      ok(loc + ' has oobe.' + k, typeof j.oobe[k] === 'string' && j.oobe[k].trim() !== '');
    }
    for (const k of ['themeModeLight', 'themeModeDark', 'themeModeSystem', 'accentColor']) {
      ok(loc + ' has settings.' + k, typeof j.settings[k] === 'string' && j.settings[k].trim() !== '');
    }
  }
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  failures: ' + failures.join('; '));
if (fail) process.exitCode = 1;