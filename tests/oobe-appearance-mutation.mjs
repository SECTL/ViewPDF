// Break each OOBE-appearance invariant and assert oobe-appearance.mjs goes red.
// Detection looks for the expected label on a FAIL line, not at the exit code:
// a mutation that breaks parsing crashes with zero FAIL lines, which is NOT a
// guard firing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/oobe-appearance.mjs';
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oobe-app-mut-'));
// the harness reads src/ + src-tauri/src/lib.rs relative to the cwd
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri', 'src', 'lib.rs'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'oobe-appearance.mjs'));

const OOBE = 'src/oobe.js';
const ORIG = readNorm(OOBE);
const LIB = 'src-tauri/src/lib.rs';
const LIB_ORIG = readNorm(LIB);

const MUTATIONS = [
  {
    label: 'gatherStepData stops reading the accent card',
    expect: 'accent card written to themeAccent',
    file: OOBE, orig: ORIG,
    from: `    const accentCard = [...cards].find((c) => c.dataset.theme === 'accent');
    if (accentCard) state.themeAccent = accentCard.dataset.value;`,
    to: ``,
  },
  {
    label: 'gatherStepData stops reading the mode card',
    expect: 'mode card written to themeMode',
    file: OOBE, orig: ORIG,
    from: `    const modeCard = [...cards].find((c) => c.dataset.theme === 'mode');
    if (modeCard) state.themeMode = modeCard.dataset.value;`,
    to: ``,
  },
  {
    label: 'mergeSettings drops themeMode (user picked, save discarded)',
    expect: 'themeMode lands in the final config',
    file: OOBE, orig: ORIG,
    from: `    themeMode: state.themeMode,
    themeAccent: state.themeAccent,`,
    to: `    themeAccent: state.themeAccent,`,
  },
  {
    label: 'mergeSettings drops themeAccent',
    expect: 'themeAccent lands in the final config',
    file: OOBE, orig: ORIG,
    from: `    themeMode: state.themeMode,
    themeAccent: state.themeAccent,`,
    to: `    themeMode: state.themeMode,`,
  },
  {
    label: 'retired theme key resurrected in mergeSettings',
    expect: 'retired theme key is gone',
    file: OOBE, orig: ORIG,
    from: `    themeMode: state.themeMode,`,
    to: `    theme: 'com.viewstage.theme.simplify',
    themeMode: state.themeMode,`,
  },
  {
    label: 'mode change listener removed (radio is decorative)',
    expect: 'mode group has a change listener',
    file: OOBE, orig: ORIG,
    from: `    modeGrid.addEventListener('change', (e) => {`,
    to: `    modeGrid.addEventListener('nope', (e) => {`,
  },
  {
    label: 'accent swatches lose their listeners (colour cannot be picked)',
    expect: 'every accent swatch has a click listener',
    file: OOBE, orig: ORIG,
    from: `    sw.addEventListener('click', () => {`,
    to: `    sw.addEventListener('mouseenter', () => {`,
  },
  {
    label: 'no live preview (user must guess, restart to see)',
    expect: 'radio change previews immediately',
    file: OOBE, orig: ORIG,
    from: `      state.themeMode = mode;
      window.ThemeManager?.theme_apply_settings?.({ themeMode: mode });`,
    to: `      state.themeMode = mode;`,
  },
  {
    label: 'unknown mode value reaches state',
    expect: 'unknown mode is ignored',
    file: OOBE, orig: ORIG,
    from: `      const mode = radio.value;
      if (!['light', 'dark', 'system'].includes(mode)) return;`,
    to: `      const mode = radio.value;`,
  },
  {
    // the anchor is the state block (mergeSettings has its own literal), so use a
    // multi-line anchor unique to the state declaration.
    label: 'state defaults drift from the Rust defaults',
    expect: 'OOBE state matches the Rust themeMode default',
    file: OOBE, orig: ORIG,
    from: `  themeMode: 'light',
  themeAccent: 'blue',
  penEffectMode: 'full',`,
    to: `  themeMode: 'dark',
  themeAccent: 'blue',
  penEffectMode: 'full',`,
  },
  {
    label: 'accent default drifts from the Rust defaults',
    expect: 'OOBE state matches the Rust themeAccent default',
    file: OOBE, orig: ORIG,
    from: `  themeMode: 'light',
  themeAccent: 'blue',
  penEffectMode: 'full',`,
    to: `  themeMode: 'light',
  themeAccent: 'green',
  penEffectMode: 'full',`,
  },
  {
    label: 'template falls back to the deleted theme package cards',
    expect: 'step template is the appearance step',
    file: OOBE, orig: ORIG,
    from: `        <label class="card\${o.v === state.themeMode ? ' selected' : ''}" data-theme="mode" data-value="\${o.v}">`,
    to: `        <label class="card\${o.v === state.theme ? ' selected' : ''}" data-theme="\${o.v}">`,
  },
  {
    label: 'Rust default themeMode flipped to dark',
    expect: 'Rust defaults themeMode: light',
    file: LIB, orig: LIB_ORIG,
    from: `"themeMode": "light",`,
    to: `"themeMode": "dark",`,
  },
  {
    label: 'Rust default themeAccent dropped',
    expect: 'Rust defaults themeAccent: blue',
    file: LIB, orig: LIB_ORIG,
    from: `        "themeAccent": "blue",`,
    to: ``,
  },
];

let pass = 0, fail = 0;

for (const m of MUTATIONS) {
  const target = path.join(tmpDir, m.file);
  fs.writeFileSync(target, m.orig, 'utf8');
  const hits = m.orig.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] anchor appears ' + hits + ' times (must be exactly 1)');
    continue;
  }
  const mutated = m.orig.replace(m.from, m.to);
  if (mutated === m.orig) {
    fail++;
    console.log('FAIL  [' + m.label + '] mutation is a no-op');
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

// locale mutation: strip a key from the shadow tree
{
  const rel = 'src/locales/ja-JP.json';
  const dst = path.join(tmpDir, rel);
  const j = JSON.parse(fs.readFileSync(dst, 'utf8'));
  delete j.oobe.selectAppearanceDesc;
  fs.writeFileSync(dst, JSON.stringify(j, null, 2) + '\n', 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes('ja-JP has oobe.selectAppearanceDesc'));
  if (caught) { pass++; console.log('PASS  a locale is missing oobe.selectAppearanceDesc   -> ja-JP'); }
  else {
    fail++;
    console.log('FAIL  a locale is missing oobe.selectAppearanceDesc   not caught\n' +
      out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 5).join('\n'));
  }
  fs.copyFileSync(rel, dst);
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;