// Break each toolbar-position invariant and assert toolbar-position.mjs goes red.
// Detection looks for the expected label on a FAIL line, not at the exit code:
// a mutation that breaks parsing crashes with zero FAIL lines, which is NOT a
// guard firing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/toolbar-position.mjs';
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const FILES = {
  reader: 'src/modules/pdf/document_reader.js',
  styles: 'src/styles.css',
  theme: 'src/themes/theme.js',
  settings: 'src/modules/settings/settings.js',
  panel: 'src/modules/settings/settings-panel.js',
  main: 'src/main.js',
};
const ORIG = {};
for (const p of Object.values(FILES)) ORIG[p] = readNorm(p);
// 阅读器源码已拆分：reader 这一项换成全部 reader 模块的拼接源码。
ORIG[FILES.reader] = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pos-mut-'));
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
// 临时树里只保留拼接后的 document_reader.js，删掉 reader 目录，
// 否则 harness 会同时读到「拼接文件 + 未变异的拆分模块」，变异永远抓不到。
fs.rmSync(path.join(tmpDir, 'src/modules/pdf/reader'), { recursive: true, force: true });
fs.writeFileSync(path.join(tmpDir, FILES.reader), ORIG[FILES.reader], 'utf8');
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri', 'src', 'lib.rs'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'toolbar-position.mjs'));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));

const MUTATIONS = [
  {
    label: 'band ignores the toolbar top edge (sidebar bottom goes stale)',
    expect: 'band = innerHeight - toolbarTop + 10',
    file: FILES.reader,
    from: `                if (rect.height > 0 && rect.top < window.innerHeight) {
                    band = Math.max(GAP, Math.round(window.innerHeight - rect.top + GAP));
                }`,
    to: `                if (rect.height > 0 && rect.top < window.innerHeight) {
                    band = Math.max(GAP, FALLBACK);
                }`,
  },
  {
    label: 'band is not written back (CSS never sees the new value)',
    expect: 'band written to --dr-toolbar-band',
    file: FILES.reader,
    from: `        document.documentElement.style.setProperty('--dr-toolbar-band', band + 'px');`,
    to: `        /* not written */`,
  },
  {
    label: 'hidden toolbar yields a 0px band (sidebar pinned to the window bottom)',
    expect: 'hidden toolbar falls back to 64',
    file: FILES.reader,
    from: `        let band = FALLBACK;`,
    to: `        let band = 0;`,
  },
  {
    label: 'band measurement loses the 10px gap (sidebar overlaps the toolbar)',
    expect: 'band = innerHeight - toolbarTop + 10',
    file: FILES.reader,
    from: `                if (rect.height > 0 && rect.top < window.innerHeight) {
                    band = Math.max(GAP, Math.round(window.innerHeight - rect.top + GAP));
                }`,
    to: `                if (rect.height > 0 && rect.top < window.innerHeight) {
                    band = Math.max(GAP, Math.round(window.innerHeight - rect.top));
                }`,
  },
  {
    label: 'sidebar bottom stops consuming the band',
    expect: '.dr-page-sidebar bottom uses the band',
    file: FILES.styles,
    from: `    bottom: calc(var(--dr-toolbar-band, 64px) + 10px);`,
    to: `    bottom: 64px;`,
  },
  {
    label: 'left-bottom position does not move the toolbar',
    expect: 'left-bottom moves the toolbar to the left edge',
    file: FILES.styles,
    from: `    :root[data-toolbar-pos="left-bottom"] .dr-toolbar {
        right: auto;
        left: 10px;
        justify-content: flex-start;
    }`,
    to: `    :root[data-toolbar-pos="left-bottom"] .dr-toolbar {
        justify-content: flex-start;
    }`,
  },
  {
    label: 'bottom-center does not centre',
    expect: 'bottom-center spans and centres',
    file: FILES.styles,
    from: `    :root[data-toolbar-pos="bottom-center"] .dr-toolbar {
        right: 10px;
        left: 10px;
        justify-content: center;
    }`,
    to: `    :root[data-toolbar-pos="bottom-center"] .dr-toolbar {
        right: 10px;
        left: 10px;
        justify-content: flex-end;
    }`,
  },
  {
    // Renaming the layer is the real break: the attribute selector has higher
    // specificity, but specificity never crosses layers, so the base rule in
    // `utilities` beats these rules in any other layer.
    label: 'position rules are moved out of the utilities layer (base rule wins)',
    expect: 'both position rules live in the same @layer utilities as the base rule',
    file: FILES.styles,
    from: `@layer utilities {
    .dr-toolbar {`,
    to: `@layer themep {
    .dr-toolbar {`,
  },
  {
    label: 'base .dr-toolbar position is dropped (toolbar floats at the top)',
    expect: 'base .dr-toolbar rule is right-bottom (unchanged default)',
    file: FILES.styles,
    from: `        position: fixed;
        bottom: 10px;
        right: 10px;
        left: auto;`,
    to: `        position: fixed;
        top: 10px;
        right: 10px;
        left: auto;`,
  },
  {
    label: 'ThemeManager stops writing data-toolbar-pos',
    expect: 'ThemeManager writes data-toolbar-pos',
    file: FILES.theme,
    from: `        if (root) root.dataset.toolbarPos = next;`,
    to: `        /* not written */`,
  },
  {
    label: 'unknown toolbar position is accepted verbatim',
    expect: 'TOOLBAR_POSITIONS is exactly the three positions',
    file: FILES.theme,
    from: `const TOOLBAR_POSITIONS = ['right-bottom', 'left-bottom', 'bottom-center'];`,
    to: `const TOOLBAR_POSITIONS = ['right-bottom', 'left-bottom', 'bottom-center', 'top-center'];`,
  },
  {
    label: 'settings panel stops re-syncing the band on click',
    expect: 'settings panel re-syncs the band on click too',
    file: FILES.settings,
    from: `            window.ThemeManager?.theme_apply_settings?.({ toolbarPosition: pos });
            // 工具栏换了位置（底部居中时还会变宽），侧边栏的 bottom 让位要按新几何重算。
            window.documentReaderManager?._sync_sidebar_toolbar_band?.();`,
    to: `            window.ThemeManager?.theme_apply_settings?.({ toolbarPosition: pos });`,
  },
  {
    label: 'a position option disappears from the settings panel',
    expect: 'panel offers left-bottom',
    file: FILES.panel,
    from: `data-value="left-bottom" data-i18n="settings.toolbarPosLeft">左下</button>`,
    to: `data-value="leftbottom" data-i18n="settings.toolbarPosLeft">左下</button>`,
  },
  {
    label: 'the band observer stops watching the toolbar group',
    expect: 'band observer still watches the toolbar group',
    file: FILES.reader,
    from: `        this._toolbar_band_observer.observe(this._dr_tool_group);`,
    to: `        /* not observed */`,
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