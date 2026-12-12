/**
 * sidebar-thumb-lane-res-mutation.mjs —— 侧边栏加宽 / 缩略图独立车道 / 降分辨率
 * 守卫的变异自检。逐个破坏源码并跑 tests/sidebar-thumb-lane-res.mjs，
 * 确认每条守卫真的会变红。只在 os.tmpdir() 的隔离副本里写，仓库源码只读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/sidebar-thumb-lane-res.mjs';
const FILES = [
  'src/modules/pdf/render-worker-host.js',
  'src/modules/pdf/document_reader.js',
  'src/styles.css',
  ...fs.readdirSync('src/locales').filter(f => f.endsWith('.json')).map(f => `src/locales/${f}`),
];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
const HOST = FILES[0], DR = FILES[1], CSS = FILES[2];
const ZH = 'src/locales/zh-CN.json';

const M = [
  {
    label: '缩略图车道被短路（永远不派发）',
    expect: '腾出槽位后缩略图才派发',
    file: HOST,
    from: '_drain_thumbs() {\n        if (this._thumb_queue.length === 0) return;',
    to: '_drain_thumbs() {\n        return;\n        if (this._thumb_queue.length === 0) return;',
  },
  {
    label: '缩略图又并回主队列（和正文抢槽位）',
    expect: '槽位满时缩略图留在自己车道',
    file: HOST,
    from: 'if (is_thumb) this._thumb_queue.push(item);',
    to: 'if (is_thumb) this._queue.push(item);',
  },
  {
    label: '缩略图多拿一格槽位（正文排队也抢跑）',
    expect: '槽位满时缩略图留在自己车道',
    file: HOST,
    from: 'let budget = Math.min(this._thumb_max_inflight, this._max_inflight - this._inflight.size) - thumb_inflight;',
    to: 'let budget = Math.min(this._thumb_max_inflight, this._max_inflight - this._inflight.size + 1) - thumb_inflight;',
  },
  {
    label: '正文不再抢占在途缩略图',
    expect: '正文请求先取消在途缩略图',
    file: HOST,
    from: "if (p.is_thumb) { preempt_id = id; break; }",
    to: 'if (false) { preempt_id = id; break; }',
  },
  {
    label: '缩略图宽度上限被放开',
    expect: '宽度上限不超过侧边栏宽',
    file: DR,
    from: 'const SIDEBAR_THUMB_MAX_W = 280;',
    to: 'const SIDEBAR_THUMB_MAX_W = 4096;',
  },
  {
    label: '缩略图又按屏幕 DPR 2x 栅格化',
    expect: '缩略图 DPR 恒 1',
    file: DR,
    from: 'const dpr = res_ctrl && res_ctrl.calc_ui_dpr ? res_ctrl.calc_ui_dpr(1, 1) : 1;',
    to: 'const dpr = res_ctrl && res_ctrl.calc_ui_dpr ? res_ctrl.calc_ui_dpr(1, 2) : 1;',
  },
  {
    label: '缩略图车道标识被摘掉',
    expect: '渲染线程路径走独立车道',
    file: DR,
    from: "{ coalesce_key: 'thumb', lane: 'thumb' }",
    to: "{ coalesce_key: 'thumb' }",
  },
  {
    label: '缩略图又变回 16:9 横条',
    expect: '竖版高宽比常量存在',
    file: DR,
    from: 'const SIDEBAR_THUMB_ASPECT = 3 / 4;',
    to: 'const SIDEBAR_THUMB_ASPECT = 16 / 9;',
  },
  {
    label: '侧边栏宽度退回 220px',
    expect: '侧边栏宽度 300px',
    file: CSS,
    from: '    width: 300px;\n    background: var(--color-surface-elevated);',
    to: '    width: 220px;\n    background: var(--color-surface-elevated);',
  },
  {
    label: '条目高度与竖版比例脱钩',
    expect: 'CSS 条目高度与竖版比例吻合',
    file: CSS,
    from: '    height: 380px;',
    to: '    height: 240px;',
  },
  {
    label: '条目步长没跟着变（虚拟窗口会漂）',
    expect: '条目步长 386',
    file: DR,
    from: 'this._sidebar_item_height = 386;',
    to: 'this._sidebar_item_height = 128;',
  },
  {
    label: '条目间距退回 8px（步长失配）',
    expect: '步长 = 条目高 + 间距',
    file: CSS,
    from: '    gap: 6px;\n    width: 100%;\n    padding: var(--spacing-xs);',
    to: '    gap: var(--spacing-xs);\n    width: 100%;\n    padding: var(--spacing-xs);',
  },
  {
    label: '标签页又搬回左侧/占满整行',
    expect: '标题先入文档树，标签页后入',
    file: DR,
    from: "        header.appendChild(header_title);\n        // 标签页放标题之后（右侧）：与旋转按钮同一侧，切换不再占满整行。\n        header.appendChild(tabs);",
    to: "        header.appendChild(tabs);\n        header.appendChild(header_title);",
  },
  {
    label: '标签名退回「缩略图」',
    expect: 'zh-CN reader.sidebar.thumbs 已改名',
    file: ZH,
    from: '"thumbs": "目录",', to: '"thumbs": "缩略图",',
  },
  {
    label: '写入兜底文案也退回缩略图',
    expect: '缩略图标签的兜底文案已改成「目录」',
    file: DR,
    from: "T('reader.sidebar.thumbs', '目录')", to: "T('reader.sidebar.thumbs', '缩略图')",
  },
  {
    label: '标签容器又撑满整行（谈不上靠右）',
    expect: 'CSS 标签容器不再撑满整行',
    file: CSS,
    from: '    width: auto;\n    flex-shrink: 0;', to: '    width: 100%;\n    flex-shrink: 0;',
  },
  {
    label: 'shimmer 动画被加回来（每个条目每帧重绘）',
    expect: 'shimmer 的 background-position 动画已删除',
    file: CSS,
    from: '.dr-page-sidebar-thumb.is-loading {\n    background-color: var(--color-surface-card);',
    to: '.dr-page-sidebar-thumb.is-loading {\n    animation: sidebarThumbLoading 1.2s linear infinite;\n    background-color: var(--color-surface-card);',
  },
  {
    label: '静态骨架又带上动画',
    expect: '骨架是静态纹样（不带 animation）',
    file: CSS,
    from: '    background-image: repeating-linear-gradient(\n        to bottom,\n        rgba(255, 255, 255, 0.055) 0 6px,\n        transparent 6px 16px\n    );\n}',
    to: '    background-image: repeating-linear-gradient(\n        to bottom,\n        rgba(255, 255, 255, 0.055) 0 6px,\n        transparent 6px 16px\n    );\n    animation: pulse 1s infinite;\n}',
  },
  {
    label: '旋转 spinner 又回来说明，并且回到条目中央',
    expect: '进度条是薄薄一条',
    file: CSS,
    from: '    height: 2px;\n    background: var(--color-brand-accent);\n    transform-origin: 0 50%;',
    to: '    height: 20px;\n    border-radius: 50%;\n    background: transparent;',
  },
];

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-lane-res-mut-'));
for (const f of FILES) {
  fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true });
  fs.writeFileSync(path.join(tmp, f), ORIG[f], 'utf8');
}
fs.mkdirSync(path.dirname(path.join(tmp, HARNESS)), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmp, HARNESS));

let pass = 0, fail = 0;
for (const m of M) {
  const hits = ORIG[m.file].split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次`); continue; }
  for (const f of FILES) fs.writeFileSync(path.join(tmp, f), ORIG[f], 'utf8');
  fs.writeFileSync(path.join(tmp, m.file), ORIG[m.file].replace(m.from, m.to), 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], { cwd: tmp, encoding: 'utf8', timeout: 60000 });
  } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log(`PASS  ${m.label}`); }
  else { fail++; console.log(`FAIL  ${m.label} 没抓到（预期 ${m.expect}）`); }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed (${M.length} mutations)`);
if (fail) process.exit(1);