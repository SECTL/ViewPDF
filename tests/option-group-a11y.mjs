/**
 * option-group-a11y.mjs —— 选项组单选语义的无障碍守卫
 *
 * radiogroup 内的按钮必须是 role="radio" + aria-checked；
 * aria-pressed 属于 toggle button 语义，两者并存会让屏幕阅读器读出
 * 互相矛盾的状态。本测试把真实的 settings_init_a11y 切出来对 mock DOM 执行，
 * 验证初始化后按钮只有 aria-checked、没有 aria-pressed。
 *
 * 用法：node tests/option-group-a11y.mjs
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

const SRC = fs.readFileSync('src/modules/settings/settings.js', 'utf8').replace(/\r\n/g, '\n');
function extract(name) {
  const at = SRC.indexOf('function ' + name + '(');
  if (at < 0) throw new Error('找不到 ' + name);
  let depth = 0, started = false;
  for (let i = at; i < SRC.length; i++) {
    const c = SRC[i];
    if (c === '{') { depth++; started = true; }
    else if (c === '}') { depth--; if (started && depth === 0) return SRC.slice(at, i + 1); }
  }
  throw new Error('方法未闭合 ' + name);
}

/* ══════════ 1. 执行 settings_init_a11y ══════════ */
console.log('=== 1. 初始化后的 ARIA 状态 ===');
function mkBtn(active, value) {
  const attrs = {};
  const classes = new Set(['sp-option-btn']);
  if (active) classes.add('sp-active');
  return {
    dataset: { value },
    attrs,
    classList: {
      contains: (c) => classes.has(c),
      toggle: (c, on) => { if (on) classes.add(c); else classes.delete(c); },
    },
    setAttribute(k, v) { attrs[k] = String(v); },
    removeAttribute(k) { delete attrs[k]; },
    hasAttribute(k) { return k in attrs; },
    addEventListener(t, cb) { this.handlers = this.handlers || {}; this.handlers[t] = cb; },
    tabIndex: -1,
  };
}
const btns = [mkBtn(true, 'light'), mkBtn(false, 'dark'), mkBtn(false, 'system')];
const label = { id: '', textContent: '深浅色模式' };
const groupAttrs = {};
const group = {
  id: 'themeModeGroup',
  dataset: {},
  setAttribute(k, v) { groupAttrs[k] = String(v); },
  closest() { return { querySelector: () => label }; },
  querySelectorAll() { return btns; },
};
const doc = {
  querySelectorAll(sel) {
    if (sel === '.sp-option-group') return [group];
    return [];
  },
};
const fn = new Function('document', 'HTMLInputElement', 'MutationObserver', 'requestAnimationFrame',
  extract('settings_init_a11y') + '\nreturn settings_init_a11y;')(
  doc, function HTMLInputElement() {}, function MutationObserver() { this.observe = () => {}; }, (cb) => { cb(); return 1; });
fn();

ok('group 有 role=radiogroup', groupAttrs.role === 'radiogroup');
ok('group 有 aria-labelledby', groupAttrs['aria-labelledby'] === 'themeModeGroupLabel');
ok('label 自动补了 id', label.id === 'themeModeGroupLabel');
ok('按钮有 role=radio', btns.every(b => b.attrs.role === 'radio'));
ok('按钮有 aria-checked', btns.every(b => b.attrs['aria-checked'] !== undefined));
ok('选中的按钮 aria-checked=true', btns[0].attrs['aria-checked'] === 'true');
ok('未选中的按钮 aria-checked=false', btns[1].attrs['aria-checked'] === 'false' && btns[2].attrs['aria-checked'] === 'false');
ok('按钮没有 aria-pressed（与 radio 语义冲突）', btns.every(b => !('aria-pressed' in b.attrs)));
ok('roving tabindex 正确', btns[0].tabIndex === 0 && btns[1].tabIndex === -1);

/* ══════════ 2. 外观组写入点 ══════════ */
console.log('\n=== 2. 外观组写入 aria-checked ===');
const appearance = extract('_appearance_set_group');
ok('_appearance_set_group 写 aria-checked', /setAttribute\('aria-checked'/.test(appearance));
ok('_appearance_set_group 不写 aria-pressed', !/setAttribute\('aria-pressed'/.test(appearance));

/* ══════════ 3. 模板不再静态写 aria-pressed ══════════ */
console.log('\n=== 3. 模板静态标记 ===');
const PANEL = fs.readFileSync('src/modules/settings/settings-panel.js', 'utf8').replace(/\r\n/g, '\n');
const optionTags = PANEL.match(/<button\b[^>]*class="sp-option-btn[^"]*"[^>]*>/g) || [];
ok('模板里有 option 按钮', optionTags.length > 0);
ok('所有 option 按钮都不带 aria-pressed', optionTags.every(t => !t.includes('aria-pressed')));

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
