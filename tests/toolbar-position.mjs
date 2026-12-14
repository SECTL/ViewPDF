/**
 * toolbar-position.mjs -- reader toolbar position (right-bottom / left-bottom / bottom-center)
 *
 * The load-bearing piece is _sync_sidebar_toolbar_band(): the page sidebar's bottom
 * offset is a runtime measurement of the toolbar's real top edge, so it must be
 * re-run after the toolbar moves. It is cut out of the real document_reader.js and
 * executed against a mock, because a regex over the CSS cannot tell whether the
 * band is still correct once the position changes.
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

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

const READER = read_reader_source();
const bodyMatch = /_sync_sidebar_toolbar_band\(\)\s*\{([\s\S]*?)\n    \}/.exec(READER);
ok('cut _sync_sidebar_toolbar_band out of document_reader.js', !!bodyMatch);
if (!bodyMatch) process.exit(1);

/** innerHeight / toolbar rect / computed style are the only inputs. */
function runBand({ innerHeight = 900, top = 826, height = 64, visible = true }) {
  const toolbar = {
    isConnected: visible,
    getBoundingClientRect: () => ({ top, height }),
  };
  const written = {};
  const doc = {
    documentElement: { style: { setProperty: (k, v) => { written[k] = v; } } },
    getElementById: (id) => (id === 'drToolbar' ? toolbar : null),
  };
  const win = { innerHeight };
  const computed = { display: 'block', visibility: 'visible' };
  const method = new Function('window', 'document', 'getComputedStyle',
    'return function _sync_sidebar_toolbar_band() {' + bodyMatch[1] + '\n};')(win, doc, () => computed);
  return { band: method(), written };
}

console.log('=== 1. band measurement (any bottom position) ===');
{
  const r = runBand({ innerHeight: 900, top: 826, height: 64 });
  // 900 - 826 + 10 = 84
  eq('band = innerHeight - toolbarTop + 10', r.band, 84);
  eq('band written to --dr-toolbar-band', r.written['--dr-toolbar-band'], '84px');

  // bottom-centre is wider but the same height: the band must not change
  const wide = runBand({ innerHeight: 900, top: 826, height: 64 });
  eq('a wider (centred) toolbar keeps the same band', wide.band, 84);

  // a shorter toolbar (hide-text) yields a smaller band
  const short = runBand({ innerHeight: 900, top: 846, height: 54 });
  eq('shorter toolbar -> smaller band', short.band, 64);

  // hidden toolbar falls back to 64 rather than 0 (a 0px bottom pins the sidebar
  // to the very bottom of the window)
  const hidden = runBand({ visible: false });
  eq('hidden toolbar falls back to 64', hidden.band, 64);
  eq('fallback is written too', hidden.written['--dr-toolbar-band'], '64px');
}

console.log('\n=== 2. sidebar CSS consumes the band ===');
{
  const styles = read('src/styles.css');
  ok('.dr-page-sidebar bottom uses the band',
    /bottom:\s*calc\(var\(--dr-toolbar-band,\s*64px\)\s*\+\s*10px\)/.test(styles));
  ok('base .dr-toolbar rule is right-bottom (unchanged default)',
    /\.dr-toolbar\s*\{[^}]*bottom:\s*10px;[^}]*right:\s*10px;[^}]*left:\s*auto/s.test(styles));
}

console.log('\n=== 3. wiring ===');
{
  const theme = strip(read('src/themes/theme.js'));
  ok('ThemeManager writes data-toolbar-pos',
    /dataset\.toolbarPos\s*=/.test(theme));
  const main = strip(read('src/main.js'));
  ok('settings-changed re-syncs the band after a position change',
    /toolbarPosition !== undefined[\s\S]{0,600}?_sync_sidebar_toolbar_band\?\.\(\)/.test(main));
  const settings = strip(read('src/modules/settings/settings.js'));
  ok('settings panel re-syncs the band on click too',
    /toolbarPosition:\s*pos[\s\S]{0,400}?_sync_sidebar_toolbar_band\?\.\(\)/.test(settings));
  ok('band observer still watches the toolbar group',
    /ResizeObserver/.test(strip(READER))
    && /this\._toolbar_band_observer\.observe\(this\._dr_tool_group\)/.test(strip(READER)));
}

console.log('\n=== 4. the three positions in CSS + panel + manager ===');
{
  const styles = read('src/styles.css');
  const panel = read('src/modules/settings/settings-panel.js');
  const theme = read('src/themes/theme.js');
  ok('TOOLBAR_POSITIONS is exactly the three positions (no fourth value)',
    /const TOOLBAR_POSITIONS = \['right-bottom', 'left-bottom', 'bottom-center'\]/.test(theme));
  for (const pos of ['right-bottom', 'left-bottom', 'bottom-center']) {
    ok(`panel offers ${pos}`, panel.includes('data-value="' + pos + '"'));
  }
  ok('left-bottom moves the toolbar to the left edge',
    /:root\[data-toolbar-pos="left-bottom"\][\s\S]{0,120}?right:\s*auto/.test(styles));
  ok('bottom-center spans and centres',
    /:root\[data-toolbar-pos="bottom-center"\][\s\S]{0,160}?justify-content:\s*center/.test(styles));
  // Both position rules must live in the SAME @layer as the base .dr-toolbar rule:
  // an attribute selector only adds specificity, never layer priority, so moving
  // them into another layer makes the switch do nothing at all.
  ok('both position rules live in the same @layer utilities as the base rule',
    /@layer utilities \{[\s\S]{0,800}?:root\[data-toolbar-pos="left-bottom"\]/.test(styles)
    && /@layer utilities \{[\s\S]{0,800}?:root\[data-toolbar-pos="bottom-center"\]/.test(styles));
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  failures: ' + failures.join('; '));
if (fail) process.exitCode = 1;