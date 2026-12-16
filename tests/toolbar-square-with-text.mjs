/**
 * toolbar-square-with-text.mjs -- 阅读器工具栏「显示文字」时按钮仍为正方形
 *
 * 根因在 CSS 而不是 JS：.toolbar-btn（theme.css）是 column flex，只有
 * min-width: 40px，没有宽度上限，文字一显示就把按钮撑成宽窄不一的横条。
 * 所以本测试的重点是**解析真实样式表**（不是本地重抄一份 CSS）：
 *   · 文字模式的规则必须真的让 width 和 height 同源（同一个变量），而不是
 *     各写一个数字碰巧相等；
 *   · 规则必须只作用于 .dr-toolbar 且只在 :not(.hide-text) 时生效；
 *   · 关闭文字时的基础尺寸/间距、三档工具栏位置原样不动；
 *   · --dr-toolbar-band 仍是运行时测量（不写死）。
 * 另一半是执行型：把真实的 _apply_text_visibility 抠出来配 mock DOM 跑一遍，
 * 证明 .hide-text 这个 CSS 作用域开关真的由它维护，而不是只存在于注释里。
 */
import fs from 'node:fs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
// CSS 只认 /* */。源码断言前必须剥注释：这里的注释点名了 .hide-text、
// .toolbar-btn、@layer 等标识符，不剥的话 includes() 命中的是注释。
const stripCss = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '');
// JS 另有 // 行注释（同样会点名标识符）。
const stripJs = (t) => t
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
  ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

/* ---------- 极简 CSS 规则读取：从真实文件里找块，不重抄规则 ---------- */

/**
 * 找一条规则并返回它的声明块。选择器必须从行首开始匹配，避免
 * `.toolbar-btn` 命中 `.toolbar-btn svg {` 或 `:is(...).hide-text .toolbar-btn {`
 * 这类「选择器只是更长选择器的一部分」的情况。
 */
function findRule(css, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp('(?:^|\\n)[ \\t]*' + esc + '\\s*\\{').exec(css);
  if (!m) return null;
  const open = css.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') {
      depth--;
      if (depth === 0) return { start: m.index, body: css.slice(open + 1, i) };
    }
  }
  return null;
}

function decls(body) {
  const out = {};
  for (const part of body.split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

/** index 是否落在某个 @layer 块内。分层规则会被未分层规则压过，位置很关键。 */
function insideLayerBlock(css, layerHeader, index) {
  const start = css.indexOf(layerHeader);
  if (start === -1 || index < start) return false;
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < index; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
  }
  return depth > 0;
}

const STYLES = stripCss(read('src/styles.css'));
const THEME = stripCss(read('src/themes/theme.css'));
const TOOLBAR_JS = stripJs(read('src/modules/pdf/reader/toolbar.js'));

/* ===== 1. 文字模式：宽 = 高 ===== */
console.log('=== 1. text-mode button is square ===');
const SQUARE_SEL = '.dr-toolbar:not(.hide-text) .toolbar-btn';
const square = findRule(STYLES, SQUARE_SEL);
ok('the square rule is scoped to text mode (:not(.hide-text))', !!square);
const sq = square ? decls(square.body) : {};
eq('text-mode button width equals height', sq.width, sq.height);
eq('text-mode button width is the shared square size',
  sq.width, 'var(--dr-toolbar-btn-square)');
eq('text-mode button height is the shared square size',
  sq.height, 'var(--dr-toolbar-btn-square)');
eq('square rule also declares aspect-ratio 1 / 1', sq['aspect-ratio'], '1 / 1');
eq('a flex row cannot shrink the square', sq.flex, 'none');
eq('base min-width cannot clamp the square', sq['min-width'], '0');
eq('base min-height cannot clamp the square', sq['min-height'], '0');

{
  const decl = [...STYLES.matchAll(/--dr-toolbar-btn-square\s*:\s*([^;]+);/g)];
  eq('the square size is declared exactly once', decl.length, 1);
  const size = decl.length === 1 ? decl[0][1].trim() : '';
  ok('the square size is a positive px value',
    /^\d+(\.\d+)?px$/.test(size) && parseFloat(size) > 0, size);
  const resolve = (v) => v === 'var(--dr-toolbar-btn-square)' ? size : v;
  eq('width and height resolve to the same computed length',
    resolve(sq.width), resolve(sq.height));
}

ok('the square rule is unlayered (theme.css .toolbar-btn is unlayered too)',
  !!square && !insideLayerBlock(STYLES, '@layer utilities {', square.start));
ok('the square rule has exactly one home (styles.css, not theme.css)',
  !findRule(THEME, SQUARE_SEL));

for (const prop of ['position', 'inset', 'left', 'right', 'top', 'bottom']) {
  ok('the square rule cannot move the toolbar (' + prop + ' untouched)', !(prop in sq));
}

/* ===== 2. 文字只截断，不撑宽 ===== */
console.log('\n=== 2. the label truncates instead of widening the button ===');
const SPAN_SEL = '.dr-toolbar:not(.hide-text) .toolbar-btn span';
const span = findRule(STYLES, SPAN_SEL);
ok('the truncation rule is scoped to the reader text mode', !!span);
const sp = span ? decls(span.body) : {};
eq('the label may not exceed the button width', sp['max-width'], '100%');
eq('the label can shrink below its text width', sp['min-width'], '0');
eq('the label is clipped instead of widening the button', sp.overflow, 'hidden');
eq('the label truncates with an ellipsis', sp['text-overflow'], 'ellipsis');
eq('the label never wraps', sp['white-space'], 'nowrap');

for (const prop of ['font-size', 'font-weight', 'font-family', 'color', 'background', 'border']) {
  ok('square rules do not touch ' + prop, !(prop in sq) && !(prop in sp));
}

/* ===== 3. 关闭文字时的外观原样 ===== */
console.log('\n=== 3. hide-text appearance is unchanged ===');
{
  const hidden = findRule(THEME, ':is(.toolbar, .bb-toolbar).hide-text .toolbar-btn');
  const hd = hidden ? decls(hidden.body) : {};
  eq('hide-text button height unchanged', hd['min-height'], '36px');
  eq('hide-text button width unchanged', hd['min-width'], '36px');
  eq('hide-text button padding unchanged', hd.padding, '8px');

  const base = findRule(THEME, '.toolbar-btn');
  const bd = base ? decls(base.body) : {};
  eq('base button min-height unchanged', bd['min-height'], '40px');
  eq('base button min-width unchanged', bd['min-width'], '40px');
  eq('base button padding unchanged', bd.padding, '8px');
  eq('base button font-size unchanged', bd['font-size'], '11px');
}

/* ===== 4. 按钮 DOM 的文字节点仍在，且由真实代码切换作用域 ===== */
console.log('\n=== 4. text spans stay in the DOM ===');
{
  const tplMatch = /toolbar\.innerHTML\s*=\s*`([\s\S]*?)`;/.exec(TOOLBAR_JS);
  ok('toolbar markup template found', !!tplMatch);
  const tpl = tplMatch ? tplMatch[1] : '';
  const buttons = [...tpl.matchAll(/<button class="toolbar-btn[^"]*"[^>]*>([\s\S]*?)<\/button>/g)];
  ok('toolbar still has all its buttons', buttons.length >= 9, 'got ' + buttons.length);
  ok('every toolbar button still carries a text span',
    buttons.length > 0 && buttons.every(b => /<span>[^<]+<\/span>/.test(b[1])));
}

// 把真实的 _apply_text_visibility 抠出来执行：.hide-text 是 CSS 作用域开关，
// 只有它真的被加上/去掉，第 1 节的 :not(.hide-text) 才有意义。
const visMatch = /_apply_text_visibility\(\)\s*\{([\s\S]*?)\n    \}/.exec(TOOLBAR_JS);
ok('cut _apply_text_visibility out of toolbar.js', !!visMatch);
if (!visMatch) process.exitCode = 1;

function runVisibility(show, { hasToolbar = true } = {}) {
  const spans = [{ style: { display: '' } }, { style: { display: '' } }];
  const classes = new Set();
  const toolbar = {
    querySelectorAll: (sel) => (sel === '.toolbar-btn span' ? spans : []),
    classList: {
      toggle: (n, on) => { if (on) classes.add(n); else classes.delete(n); },
    },
  };
  const doc = { getElementById: (id) => (hasToolbar && id === 'drToolbar' ? toolbar : null) };
  const win = { ThemeManager: { theme_fetch_toolbar_text: () => show } };
  let bandCalls = 0;
  const reader = { _sync_sidebar_toolbar_band: () => { bandCalls++; } };
  const fn = new Function('window', 'document',
    'return function () {\n' + visMatch[1] + '\n};')(win, doc);
  fn.call(reader);
  return { spans, hideText: classes.has('hide-text'), bandCalls };
}

if (visMatch) {
  {
    const on = runVisibility(true);
    eq('show=true keeps labels visible',
      on.spans.every(s => s.style.display === ''), true);
    eq('show=true clears .hide-text', on.hideText, false);

    const off = runVisibility(false);
    eq('show=false hides labels',
      off.spans.every(s => s.style.display === 'none'), true);
    eq('show=false adds .hide-text (CSS scope)', off.hideText, true);

    eq('both directions re-sync the toolbar band',
      [on.bandCalls, off.bandCalls].join(','), '1,1');

    const none = runVisibility(true, { hasToolbar: false });
    eq('no toolbar: returns without touching the band', none.bandCalls, 0);
  }
}

/* ===== 5. 三档工具栏位置原样 ===== */
console.log('\n=== 5. all three toolbar positions unchanged ===');
{
  const base = findRule(STYLES, '.dr-toolbar');
  const bd = base ? decls(base.body) : {};
  eq('base .dr-toolbar stays fixed', bd.position, 'fixed');
  eq('base .dr-toolbar stays bottom-anchored', bd.bottom, '10px');
  eq('base .dr-toolbar stays right-anchored', bd.right, '10px');
  eq('base .dr-toolbar does not set left', bd.left, 'auto');
  ok('base .dr-toolbar does not pin a height (band is measured)', !('height' in bd));

  const left = findRule(STYLES, ':root[data-toolbar-pos="left-bottom"] .dr-toolbar');
  const ld = left ? decls(left.body) : {};
  eq('left-bottom still anchors left', ld.left, '10px');
  eq('left-bottom still clears right', ld.right, 'auto');
  eq('left-bottom still mirrors content', ld['justify-content'], 'flex-start');

  const center = findRule(STYLES, ':root[data-toolbar-pos="bottom-center"] .dr-toolbar');
  const cd = center ? decls(center.body) : {};
  eq('bottom-center still spans both edges', [cd.left, cd.right].join('|'), '10px|10px');
  eq('bottom-center still centres content', cd['justify-content'], 'center');

  for (const [label, rule] of [['base', base], ['left-bottom', left], ['bottom-center', center]]) {
    ok(label + ' position rule stays in @layer utilities',
      !!rule && insideLayerBlock(STYLES, '@layer utilities {', rule.start));
  }
}

/* ===== 6. --dr-toolbar-band 仍是运行时测量 ===== */
console.log('\n=== 6. the sidebar band stays runtime-measured ===');
{
  ok('page sidebar still consumes the measured band',
    /bottom:\s*calc\(var\(--dr-toolbar-band,\s*64px\)\s*\+\s*10px\)/.test(STYLES));
  const bandFn = /_sync_sidebar_toolbar_band\(\)\s*\{([\s\S]*?)\n    \}/.exec(TOOLBAR_JS);
  ok('band is still measured from the toolbar rect',
    !!bandFn && /getBoundingClientRect\(\)/.test(bandFn[1])
    && /window\.innerHeight\s*-\s*rect\.top/.test(bandFn[1]));
  ok('band is still written as a runtime value',
    !!bandFn && /setProperty\('--dr-toolbar-band',\s*band\s*\+\s*'px'\)/.test(bandFn[1]));
  ok('band observer still watches the toolbar group',
    /_toolbar_band_observer\.observe\(this\._dr_tool_group\)/.test(TOOLBAR_JS));
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) console.log('  failures: ' + failures.join('; '));
if (fail) process.exitCode = 1;
