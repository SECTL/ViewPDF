// Break each appearance invariant and assert theme-mode.mjs goes red.
// Detection looks for the expected label on a FAIL line, not at the exit code:
// a mutation that breaks module loading crashes with zero FAIL lines, which is
// NOT a guard firing.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/theme-mode.mjs';
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

const FILES = {
  theme: 'src/themes/theme.js',
  css: 'src/themes/theme.css',
  spcss: 'src/modules/settings/settings.css',
  index: 'src/index.html',
  oobeHtml: 'src/oobe.html',
  oobeJs: 'src/oobe.js',
  main: 'src/main.js',
  init: 'src/init.js',
  settings: 'src/modules/settings/settings.js',
  panel: 'src/modules/settings/settings-panel.js',
  lib: 'src-tauri/src/lib.rs',
  locale: 'src/locales/zh-CN.json',
};
const ORIG = {};
for (const p of Object.values(FILES)) ORIG[p] = readNorm(p);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-mode-mut-'));
// the harness executes theme.js inside new Function and reads the rest for wiring
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri', 'src', 'lib.rs'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'theme-mode.mjs'));

const MUTATIONS = [
  {
    // 深色下图标底色仍是纯白 → 白方块
    label: 'file-type icon background stays white in dark mode',
    expect: 'file-type icon background adapts in dark mode',
    file: FILES.css,
    from: `    --file-type-icon-bg: rgba(255, 255, 255, 0.1);`,
    to: `    --file-type-icon-bg: #ffffff;`,
  },
  {
    // 标题栏激活标签退回中性主色 → 强调色拓展丢失
    label: 'active titlebar tab stops using the accent',
    expect: '标题栏激活标签用强调色',
    file: FILES.css,
    from: `    --tab-accent: var(--color-brand-accent);`,
    to: `    --tab-accent: var(--color-primary);`,
  },
  {
    // 选项组选中项退回 ink → 强调色拓展丢失
    label: 'active option button stops using the accent',
    expect: '选项组选中项用强调色',
    file: FILES.spcss,
    from: `.sp-option-btn.sp-active {
    color: var(--color-brand-accent);
}`,
    to: `.sp-option-btn.sp-active {
    color: var(--color-ink);
}`,
  },
  {
    // 色块被黑白化 → 8 个预设看起来一模一样
    label: 'accent swatches are grayscaled again',
    expect: 'accent swatches are exempt from grayscale',
    file: FILES.spcss,
    from: `.sp-option-btn, .sp-accent-swatch, .sp-btn-danger, .sp-btn-reset, .sp-btn-action.delete {`,
    to: `.sp-option-btn, .sp-btn-danger, .sp-btn-reset, .sp-btn-action.delete {`,
  },
  {
    // 深色块重声明强调色 → 预设色在深色模式下永远被盖回默认蓝
    label: 'dark block redeclares the accent (presets dead in dark mode)',
    expect: 'dark block does not redeclare --color-brand-accent:',
    file: FILES.css,
    from: `    --color-primary-active: #e5e5e5;
    --color-surface-soft: #2a2a2a;`,
    to: `    --color-primary-active: #e5e5e5;
    --color-brand-accent: #3b82f6;
    --color-surface-soft: #2a2a2a;`,
  },
  {
    label: 'module load does not seed light (dark flash on first paint)',
    expect: 'module load applies light by default',
    file: FILES.theme,
    from: `ThemeManager.theme_apply_mode('light');`,
    to: ``,
  },
  {
    label: 'invalid mode falls back to dark instead of light',
    expect: 'invalid mode falls back to light',
    file: FILES.theme,
    from: `        const next = THEME_MODES.includes(mode) ? mode : 'light';`,
    to: `        const next = THEME_MODES.includes(mode) ? mode : 'dark';`,
  },
  {
    label: 'system mode is resolved once and never follows the OS',
    expect: 'OS switch flips data-mode while running',
    file: FILES.theme,
    from: `                this._mediaListener = () => {
                    const next = this.theme_resolve_mode('system');`,
    to: `                this._mediaListener = () => {
                    const next = 'light';`,
  },
  {
    label: 'system listener is never removed',
    expect: 'after leaving system, OS changes are ignored',
    file: FILES.theme,
    from: `            if (this._mediaQuery && this._mediaListener) {
                try {
                    if (this._mediaQuery.removeEventListener) this._mediaQuery.removeEventListener('change', this._mediaListener);
                    else if (this._mediaQuery.removeListener) this._mediaQuery.removeListener(this._mediaListener);
                } catch (_) { /* ignore */ }
            }`,
    to: `            // listener intentionally kept`,
  },
  {
    // 每次应用都新建 MediaQueryList + 新监听器身份 → 一次会话里按保存次数泄漏。
    // 行为上完全等价（matches 相同），只有身份断言能看见。
    label: 'a new MediaQueryList is created on every appearance apply',
    expect: '500 次应用复用同一个 MediaQueryList',
    file: FILES.theme,
    from: `            if (!this._mediaQuery) {`,
    to: `            if (true) {`,
  },
  {
    // the try/catch is the only thing standing between a throwing matchMedia
    // (unsupported query on some WebViews) and a dead startup.
    label: 'throwing matchMedia takes the app down',
    expect: 'a throwing matchMedia does not crash',
    file: FILES.theme,
    from: `            try {
                if (mq('(prefers-color-scheme: dark)').matches) return 'dark';
            } catch (_) { /* 老 WebView 不支持该查询，回落 light */ }`,
    to: `            if (mq('(prefers-color-scheme: dark)').matches) return 'dark';`,
  },
  {
    label: 'custom colour is stored unnormalised',
    expect: 'custom is normalised to lowercase hex',
    file: FILES.theme,
    from: `        const custom = this.theme_normalize_hex(customHex);`,
    to: `        const custom = typeof customHex === 'string' ? customHex.trim() : '';`,
  },
  {
    label: 'invalid custom colour is written anyway',
    expect: 'invalid custom colour "red" falls back to blue',
    file: FILES.theme,
    from: `        if (accent === 'custom' && custom) {`,
    to: `        if (accent === 'custom') {`,
  },
  {
    label: 'inline accent properties are not cleared on preset switch',
    expect: 'leaving custom clears the rgb triplet',
    file: FILES.theme,
    from: `            root.style.removeProperty('--color-brand-accent');
            root.style.removeProperty('--color-brand-accent-rgb');
            root.style.removeProperty('--color-brand-accent-light');`,
    to: `            root.style.removeProperty('--color-brand-accent-light');`,
  },
  {
    label: 'hex normalisation accepts 3-digit / 7-digit values',
    expect: 'no inline colour was written for invalid input',
    file: FILES.theme,
    from: `        if (!/^[0-9a-fA-f]{6}$/.test(v)) return '';`,
    to: `        if (!/^[0-9a-fA-f]{3,8}$/.test(v)) return '';`,
  },
  {
    label: 'rgb triplet parser drops a channel',
    expect: 'theme_hex_to_rgb parses the triplet',
    file: FILES.theme,
    from: `        return [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)).join(' ');`,
    to: `        return [0, 2].map(i => parseInt(n.slice(i, i + 2), 16)).join(' ');`,
  },
  {
    label: 'unknown toolbar position is remembered',
    expect: 'unknown position falls back to right-bottom',
    file: FILES.theme,
    from: `        const next = TOOLBAR_POSITIONS.includes(pos) ? pos : 'right-bottom';`,
    to: `        const next = pos || 'right-bottom';`,
  },
  {
    label: 'partial settings payload resets the appearance',
    expect: 'partial payload keeps the accent',
    file: FILES.theme,
    from: `        const s = settings || {};`,
    to: `        const s = Object.assign({ themeMode: 'light', themeAccent: 'blue', toolbarPosition: 'right-bottom' }, settings || {});`,
  },
  {
    label: 'index.html no longer links the stylesheet',
    expect: 'index.html links the single stylesheet',
    file: FILES.index,
    from: `    <link rel="stylesheet" href="themes/theme.css">`,
    to: ``,
  },
  {
    label: 'theme.css is loaded before styles.css (dark base wins)',
    expect: 'theme.css comes after styles.css',
    file: FILES.index,
    from: `    <link rel="stylesheet" href="styles.css">
    <!-- 唯一主题样式表：深浅色（data-mode）/ 强调色（data-accent）/ 工具栏位置
         （data-toolbar-pos）都在 <html> 上，由 ThemeManager 维护。
         必须晚于 styles.css：后者是暗色基准，本文件覆写它。 -->
    <link rel="stylesheet" href="themes/theme.css">`,
    to: `    <link rel="stylesheet" href="themes/theme.css">
    <link rel="stylesheet" href="styles.css">`,
  },
  {
    label: 'index.html loses the data-mode seed',
    expect: 'index.html seeds data-mode to avoid a dark flash',
    file: FILES.index,
    from: `<html lang="zh-CN" data-mode="light" data-accent="blue" data-toolbar-pos="right-bottom">`,
    to: `<html lang="zh-CN">`,
  },
  {
    label: 'OOBE stops applying the saved appearance',
    expect: 'oobe.js applies appearance from state at startup',
    file: FILES.oobeJs,
    from: `    window.ThemeManager.theme_apply_settings(state);`,
    to: `    /* nothing */`,
  },
  {
    label: 'main.js stops re-applying appearance on settings-changed',
    expect: 'main.js re-applies appearance on settings-changed',
    file: FILES.main,
    from: `            ThemeManager.theme_apply_settings(settings);`,
    to: `            /* nothing */`,
  },
  {
    label: 'toolbar move no longer re-syncs the sidebar band',
    expect: 'main.js re-syncs the sidebar band when the toolbar moves',
    file: FILES.main,
    from: `            if (settings.toolbarPosition !== undefined) {
                // 工具栏换了位置/宽度，侧边栏 bottom 让位要按新几何重算。
                window.documentReaderManager?._sync_sidebar_toolbar_band?.();
            }`,
    to: ``,
  },
  {
    label: 'main.js stops listening for OS colour-scheme changes',
    expect: 'main.js listens for OS colour-scheme changes',
    file: FILES.main,
    from: `ThemeManager.theme_on_mode_change((mode) => {`,
    to: `ThemeManager.theme_on_mode_change_dummy((mode) => {`,
  },
  {
    label: 'init.js stops applying appearance at startup',
    expect: 'init.js applies appearance at startup',
    file: FILES.init,
    from: `            await ThemeManager.theme_apply_settings(settings);`,
    to: `            /* nothing */`,
  },
  {
    label: 'Rust default themeMode flipped to dark',
    expect: 'Rust defaults themeMode: light',
    file: FILES.lib,
    from: `        "themeMode": "light",`,
    to: `        "themeMode": "dark",`,
  },
  {
    label: 'Rust defaults drop themeAccent',
    expect: 'Rust defaults themeAccent: blue',
    file: FILES.lib,
    from: `        "themeAccent": "blue",`,
    to: ``,
  },
  {
    label: 'legacy theme key is no longer migrated (upgraders lose their mode)',
    expect: 'legacy theme key migrated to themeMode',
    file: FILES.lib,
    // 迁移逻辑已抽进 config_migrate_legacy_keys（缩进随之变浅）。
    from: `        m.remove("theme");`,
    to: ``,
  },
  {
    label: 'legacy migration always picks light (dark users downgrade silently)',
    expect: 'legacy theme key migrated to themeMode',
    file: FILES.lib,
    from: `                if old.contains("dark") { "dark" } else { "light" }`,
    to: `                "light"`,
  },
  {
    label: 'a locale loses settings.appearance',
    expect: 'zh-CN carries every appearance key',
    file: FILES.locale,
    from: `    "appearance": "外观",`,
    to: ``,
  },
];

let pass = 0, fail = 0;

for (const m of MUTATIONS) {
  const target = path.join(tmpDir, m.file);
  fs.writeFileSync(target, ORIG[m.file], 'utf8');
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