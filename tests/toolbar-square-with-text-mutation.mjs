// Break each square-button invariant in a throwaway copy of the sources and
// assert toolbar-square-with-text.mjs goes red with the expected label.
// Detection looks for the expected label on a FAIL line, not at the exit code:
// a mutation that breaks parsing crashes with zero FAIL lines, which is NOT a
// guard firing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/toolbar-square-with-text.mjs';
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const FILES = {
  styles: 'src/styles.css',
  theme: 'src/themes/theme.css',
  toolbar: 'src/modules/pdf/reader/toolbar.js',
};
const ORIG = {};
for (const p of Object.values(FILES)) ORIG[p] = readNorm(p);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-square-mut-'));
for (const rel of Object.values(FILES)) {
  const dst = path.join(tmpDir, rel);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(rel, dst);
}
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'toolbar-square-with-text.mjs'));

// 文字模式两条规则的原文：用于「把规则挪进 @layer」的变异。
const sqStart = ORIG[FILES.styles].indexOf('.dr-toolbar:not(.hide-text) .toolbar-btn {');
const sqEndAnchor = '    line-height: 1.2;\n}\n';
const sqEnd = ORIG[FILES.styles].indexOf(sqEndAnchor, sqStart) + sqEndAnchor.length;
if (sqStart < 0 || sqEnd <= sqStart) {
  console.log('FAIL  cannot locate the square rules in styles.css');
  process.exit(1);
}
const SQ_RULES = ORIG[FILES.styles].slice(sqStart, sqEnd);

// max-width 开头的那段声明块在 styles.css 里唯一；单独取 overflow/text-overflow
// 会命中另外两条规则（变异会改错地方，测试却依然绿）。
const SPAN_BLOCK = `    max-width: 100%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;`;

const MUTATIONS = [
  {
    label: 'width is dropped (height alone no longer makes a square)',
    expect: 'text-mode button width equals height',
    file: FILES.styles,
    from: `    width: var(--dr-toolbar-btn-square);
    height: var(--dr-toolbar-btn-square);`,
    to: `    height: var(--dr-toolbar-btn-square);`,
  },
  {
    label: 'height diverges from width by 8px',
    expect: 'text-mode button width equals height',
    file: FILES.styles,
    from: `    width: var(--dr-toolbar-btn-square);
    height: var(--dr-toolbar-btn-square);`,
    to: `    width: var(--dr-toolbar-btn-square);
    height: calc(var(--dr-toolbar-btn-square) - 8px);`,
  },
  {
    label: 'the square size variable is not declared (width/height resolve to nothing)',
    expect: 'the square size is declared exactly once',
    file: FILES.styles,
    from: `        --dr-toolbar-btn-square: 48px;\n`,
    to: ``,
  },
  {
    label: 'aspect-ratio fallback removed',
    expect: 'square rule also declares aspect-ratio 1 / 1',
    file: FILES.styles,
    from: `    aspect-ratio: 1 / 1;
    flex: none;`,
    to: `    flex: none;`,
  },
  {
    label: 'button may be flex-shrunk (narrow window squashes width only)',
    expect: 'a flex row cannot shrink the square',
    file: FILES.styles,
    from: `    aspect-ratio: 1 / 1;
    flex: none;`,
    to: `    aspect-ratio: 1 / 1;`,
  },
  {
    label: 'base min-width/min-height can clamp the square again',
    expect: 'base min-width cannot clamp the square',
    file: FILES.styles,
    from: `    min-width: 0;
    min-height: 0;
    aspect-ratio: 1 / 1;`,
    to: `    aspect-ratio: 1 / 1;`,
  },
  {
    label: 'the rule applies even when text is hidden',
    expect: 'the square rule is scoped to text mode (:not(.hide-text))',
    file: FILES.styles,
    from: `.dr-toolbar:not(.hide-text) .toolbar-btn {`,
    to: `.dr-toolbar .toolbar-btn {`,
  },
  {
    label: 'the label rule is no longer reader-scoped',
    expect: 'the truncation rule is scoped to the reader text mode',
    file: FILES.styles,
    from: `.dr-toolbar:not(.hide-text) .toolbar-btn span {`,
    to: `.toolbar-btn span {`,
  },
  {
    label: 'the label loses its ellipsis',
    expect: 'the label truncates with an ellipsis',
    file: FILES.styles,
    from: SPAN_BLOCK,
    to: SPAN_BLOCK.replace('    text-overflow: ellipsis;\n', ''),
  },
  {
    label: 'the label is no longer capped at the button width',
    expect: 'the label may not exceed the button width',
    file: FILES.styles,
    from: `    max-width: 100%;
    min-width: 0;
    overflow: hidden;`,
    to: `    min-width: 0;
    overflow: hidden;`,
  },
  {
    label: 'the label is allowed to wrap',
    expect: 'the label never wraps',
    file: FILES.styles,
    from: SPAN_BLOCK,
    to: SPAN_BLOCK.replace('white-space: nowrap;', 'white-space: normal;'),
  },
  {
    label: 'a font-size sneaks into the square rules',
    expect: 'square rules do not touch font-size',
    file: FILES.styles,
    from: `    white-space: nowrap;
    line-height: 1.2;`,
    to: `    white-space: nowrap;
    line-height: 1.2;
    font-size: 10px;`,
  },
  {
    // 未分层的 .toolbar-btn 会压过分层规则：挪进 @layer 是最隐蔽的「看起来改了」。
    label: 'the square rules are moved into @layer utilities',
    expect: 'the square rule is unlayered',
    file: FILES.styles,
    from: SQ_RULES,
    to: '@layer utilities {\n' + SQ_RULES + '}',
  },
  {
    label: 'hide-text button height changes',
    expect: 'hide-text button height unchanged',
    file: FILES.theme,
    from: `:is(.toolbar, .bb-toolbar).hide-text .toolbar-btn {
    min-height: 36px;`,
    to: `:is(.toolbar, .bb-toolbar).hide-text .toolbar-btn {
    min-height: 30px;`,
  },
  {
    label: 'base toolbar button width changes',
    expect: 'base button min-width unchanged',
    file: FILES.theme,
    from: `    min-height: 40px;
    min-width: 40px;
    touch-action: manipulation;`,
    to: `    min-height: 40px;
    min-width: 44px;
    touch-action: manipulation;`,
  },
  {
    label: 'a toolbar button loses its text span',
    expect: 'every toolbar button still carries a text span',
    file: FILES.toolbar,
    from: `<span>移动</span>`,
    to: ``,
  },
  {
    label: '_apply_text_visibility stops toggling .hide-text',
    expect: 'show=false adds .hide-text (CSS scope)',
    file: FILES.toolbar,
    from: `toolbar.classList.toggle('hide-text', !show);`,
    to: `/* scope removed */`,
  },
  {
    label: 'left-bottom stops clearing right',
    expect: 'left-bottom still clears right',
    file: FILES.styles,
    from: `        right: auto;
        left: 10px;`,
    to: `        left: 10px;`,
  },
  {
    label: 'bottom-center stops centring',
    expect: 'bottom-center still centres content',
    file: FILES.styles,
    from: `        right: 10px;
        left: 10px;
        justify-content: center;`,
    to: `        right: 10px;
        left: 10px;
        justify-content: flex-end;`,
  },
  {
    label: 'base toolbar bottom offset changes',
    expect: 'base .dr-toolbar stays bottom-anchored',
    file: FILES.styles,
    from: `        position: fixed;
        bottom: 10px;`,
    to: `        position: fixed;
        bottom: 12px;`,
  },
  {
    label: 'the utilities layer is renamed (position overrides lose priority)',
    expect: 'base position rule stays in @layer utilities',
    file: FILES.styles,
    from: `@layer utilities {`,
    to: `@layer theme {`,
  },
  {
    label: 'the sidebar stops consuming the measured band',
    expect: 'page sidebar still consumes the measured band',
    file: FILES.styles,
    from: `bottom: calc(var(--dr-toolbar-band, 64px) + 10px);`,
    to: `bottom: 64px;`,
  },
  {
    label: 'the band is hardcoded instead of measured from the toolbar top',
    expect: 'band is still measured from the toolbar rect',
    file: FILES.toolbar,
    from: `band = Math.max(GAP, Math.round(window.innerHeight - rect.top + GAP));`,
    to: `band = FALLBACK;`,
  },
];

let pass = 0, fail = 0;

for (const m of MUTATIONS) {
  const target = path.join(tmpDir, m.file);
  fs.writeFileSync(target, ORIG[m.file], 'utf8');
  const hits = ORIG[m.file].split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] anchor appears ' + hits + ' times (must be exactly 1)');
    continue;
  }
  const mutated = ORIG[m.file].replace(m.from, m.to);
  if (mutated === ORIG[m.file]) {
    fail++;
    console.log('FAIL  [' + m.label + '] mutation is a no-op');
    continue;
  }
  fs.writeFileSync(target, mutated, 'utf8');

  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }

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
