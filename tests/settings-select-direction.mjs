/**
 * settings-select-direction.mjs —— 设置面板自定义下拉的展开方向守卫
 *
 * 渲染页下方有大量空白，但 DPR 选择器却向上展开、盖住上面的设置项。
 * 规则：
 *   ① 设置页里的下拉，下方放不下时先把触发项滚到视口中部，再向下展开；
 *   ② 真的放不下（或不在设置页）才上翻；
 *   ③ 无论哪个方向都用 max-height 封顶，列表自身滚动，不伸出窗口。
 *
 * 用法：node tests/settings-select-direction.mjs
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) { ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), JSON.stringify(got) === JSON.stringify(want)); }

const SRC = fs.readFileSync('src/modules/settings/settings.js', 'utf8').replace(/\r\n/g, '\n');
function extract(name) {
  const at = SRC.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('找不到 ' + name);
  let depth = 0, started = false;
  for (let i = at; i < SRC.length; i++) {
    if (SRC[i] === '{') { depth++; started = true; }
    else if (SRC[i] === '}') { depth--; if (started && depth === 0) return SRC.slice(at, i + 1); }
  }
  throw new Error('未闭合 ' + name);
}

function mkClassList() {
  const s = new Set();
  return {
    add: (c) => s.add(c), remove: (c) => s.delete(c), contains: (c) => s.has(c),
    toggle(c, on) {
      if (on === undefined) { if (s.has(c)) { s.delete(c); return false; } s.add(c); return true; }
      if (on) s.add(c); else s.delete(c);
      return on;
    },
  };
}
function mkEl() {
  return {
    style: {}, classList: mkClassList(), dataset: {}, parentNode: null,
    appendChild(c) { this.children = this.children || []; this.children.push(c); c.parentNode = this; },
    addEventListener(t, cb) { (this.handlers = this.handlers || {})[t] = cb; },
    setAttribute() {}, removeAttribute() {},
    get offsetHeight() { return 100; },
    scrollHeight: 180,
    querySelector() { return null; },
    querySelectorAll() { return []; },
    closest() { return null; },
  };
}

function setup(rect, opts = {}) {
  const optsEl = mkEl();
  const selected = mkEl();
  let cur = { ...rect };
  let scrolls = 0;
  selected.getBoundingClientRect = () => cur;
  // 滚到视口中部：模拟内容滚动后触发器落在 (300, 340)
  selected.scrollIntoView = () => { scrolls++; cur = { ...cur, top: 300, bottom: 340 }; };
  const select = mkEl();
  select.closest = (sel) => (opts.inPanel !== false && sel === '#settingsPanel') ? {} : null;
  select.querySelector = (sel) =>
    sel === '.sp-select-selected' ? selected :
    sel === '.sp-select-options' ? optsEl : null;
  const body = mkEl();
  const document = {
    body,
    addEventListener() {},
    querySelectorAll: (sel) => sel === '.sp-custom-select' ? [select] : [],
  };
  const window = { innerHeight: opts.innerHeight || 800 };
  const fn = new Function('document', 'window', 'setTimeout',
    extract('settings_init_all_selects') + '\nreturn settings_init_all_selects;')(
    document, window, () => 0);
  fn();
  const click = () => selected.handlers.click({ stopPropagation() {} });
  return { opts: optsEl, selected, select, body, click, scrolls: () => scrolls };
}

/* ══════════ 1. 下方空间充足：直接向下 ══════════ */
console.log('=== 1. 下方有空间时向下 ===');
{
  const t = setup({ left: 10, top: 100, bottom: 200, width: 100 });
  t.click();
  ok('不带上翻类', !t.opts.classList.contains('sp-up'));
  eq('列表定位在触发器下方', t.opts.style.top, '204px');
  eq('不写 bottom', t.opts.style.bottom, '');
  eq('max-height 封顶到下方空间', t.opts.style.maxHeight, '592px');
  eq('列表可自身滚动', t.opts.style.overflowY, 'auto');
  eq('空间足够时不滚动页面', t.scrolls(), 0);

  t.click();
  eq('关闭后清掉 max-height', t.opts.style.maxHeight, '');
  eq('关闭后清掉 overflow', t.opts.style.overflowY, '');
}

/* ══════════ 2. 下方不够：先滚到中间，再向下 ══════════ */
console.log('\n=== 2. 下方不够时滚动而不是上翻 ===');
{
  const t = setup({ left: 10, top: 500, bottom: 670, width: 100 });
  t.click();
  eq('触发项被滚到视口中部', t.scrolls(), 1);
  ok('滚动后向下展开', !t.opts.classList.contains('sp-up'));
  eq('定位用滚动后的新位置', t.opts.style.top, '344px');
  eq('max-height 按滚动后的空间', t.opts.style.maxHeight, '452px');
}

/* ══════════ 3. 不在设置页：保持原有上翻逻辑 ══════════ */
console.log('\n=== 3. 非设置页才允许上翻 ===');
{
  const t = setup({ left: 10, top: 700, bottom: 760, width: 100 }, { inPanel: false });
  t.click();
  ok('带上翻类', t.opts.classList.contains('sp-up'));
  eq('列表贴触发器上方', t.opts.style.bottom, '104px');
  eq('不写 top', t.opts.style.top, '');
  eq('max-height 用上方空间', t.opts.style.maxHeight, '692px');
  eq('不滚动页面', t.scrolls(), 0);
}

/* ══════════ 4. 设置页里窗口再矮也不上翻 ══════════ */
console.log('\n=== 4. 设置页永不向上 ===');
{
  const t = setup({ left: 10, top: 260, bottom: 280, width: 100 }, { innerHeight: 300 });
  t.click();
  ok('设置页里不带上翻类', !t.opts.classList.contains('sp-up'));
  eq('max-height 保底 96px', t.opts.style.maxHeight, '96px');
  eq('仍定位在触发器下方', t.opts.style.bottom, '');
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
