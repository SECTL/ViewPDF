/**
 * option-group-indicator.mjs —— 选项组滑块指示器的覆盖守卫
 *
 * 滑块是 .sp-option-group::before，靠 [data-active="<值>"] 的 CSS 规则定位。
 * 漏一条规则的后果不是报错，而是「选中了方块却不动」—— 深浅色 / 工具栏位置
 * 两组就漏了整组规则。本测试从 settings-panel.js 的标记里枚举每个组和它的
 * 全部取值，逐一要求：
 *   ① 存在位移规则（通用规则或以该组 id 限定的规则）
 *   ② 同组各取值的位移互不相同（两档指向同一格 = 视觉上没切换）
 *   ③ 按钮数与 grid 列数一致
 *
 * 用法：node tests/option-group-indicator.mjs
 */
import fs from 'node:fs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
  if (cond) { pass++; console.log('PASS  ' + label); }
  else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) { ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), JSON.stringify(got) === JSON.stringify(want)); }

const PANEL = fs.readFileSync('src/modules/settings/settings-panel.js', 'utf8').replace(/\r\n/g, '\n');
const CSS = fs.readFileSync('src/modules/settings/settings.css', 'utf8').replace(/\r\n/g, '\n');

/* ── 收集 CSS 里的位移规则 ── */
const rules = [];
for (const m of CSS.matchAll(/([^{}]*)\[data-active="([^"]+)"\]\s*::before\s*\{[^}]*transform:\s*translateX\(([^)]*)\)/g)) {
  rules.push({ selector: m[1].replace(/\s+/g, ' ').trim(), value: m[2], shift: m[3] });
}
ok('settings.css 里能解析出位移规则', rules.length > 0, String(rules.length));

const hit = (id, value) => rules.find(r => r.value === value && (!/#/.test(r.selector) || r.selector.includes('#' + id)));

/* ── 枚举面板里的每个选项组 ── */
const groups = [];
for (const m of PANEL.matchAll(/<div class="sp-option-group[^"]*"[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/div>/g)) {
  groups.push({ id: m[1], values: [...m[2].matchAll(/data-value="([^"]+)"/g)].map(x => x[1]) });
}
ok('面板里找到选项组', groups.length > 0, String(groups.length));

const baseCols = Number(/^\.sp-option-group\s*\{[^}]*grid-template-columns:\s*repeat\((\d+),\s*1fr\)/m.exec(CSS)?.[1]);
ok('基类声明了列数', baseCols > 0, String(baseCols));

for (const g of groups) {
  ok(`#${g.id} 至少有取值`, g.values.length > 0);
  const missing = g.values.filter(v => !hit(g.id, v));
  eq(`#${g.id} 每个取值都有指示器位移规则`, missing.join(','), '');
  const shifts = g.values.map(v => hit(g.id, v)?.shift).filter(x => x !== undefined);
  eq(`#${g.id} 各档位移互不相同`, new Set(shifts).size, g.values.length);

  const override = Number(new RegExp('#' + g.id + '\\s*\\{[^}]*grid-template-columns:\\s*repeat\\((\\d+),').exec(CSS)?.[1]);
  eq(`#${g.id} 按钮数与列数一致`, g.values.length, override || baseCols);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
