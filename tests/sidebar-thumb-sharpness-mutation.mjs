// 断言 sidebar-thumb-sharpness.mjs 的每条守卫都能被对应变异触发。
// 严格照仓库惯例：把变异后的**源码副本**写到 os.tmpdir()，仓库源码自始至终只读。
// 被测 harness 通过 READER_SRC 环境变量读那份副本（见 _reader-source.mjs）；
// 它同时读取的 CSS 也一并复制到沙箱，保证变异只发生在阅读器源码上。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/sidebar-thumb-sharpness.mjs';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sts-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'themes'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
fs.copyFileSync('src/styles.css', path.join(tmpDir, 'src', 'styles.css'));
fs.copyFileSync('src/themes/theme.css', path.join(tmpDir, 'src', 'themes', 'theme.css'));
const mutated_file = path.join(tmpDir, 'reader-mutated.js');

const M = [
  {
    label: '复用路径下采样质量降回 low（大位图缩小时糊掉）',
    expect: '复用路径：平滑开启且质量 high',
    from: "        ctx.imageSmoothingQuality = 'high';\n        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸",
    to: "        ctx.imageSmoothingQuality = 'low';\n        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸",
  },
  {
    label: '复用路径关掉平滑',
    expect: '复用路径：平滑开启且质量 high',
    from: "        ctx.imageSmoothingEnabled = true;\n        ctx.imageSmoothingQuality = 'high';\n        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸",
    to: "        ctx.imageSmoothingEnabled = false;\n        ctx.imageSmoothingQuality = 'high';\n        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸",
  },
  {
    label: '图片页下采样质量降回 low',
    expect: '图片页路径：平滑开启且质量 high',
    from: "        ctx.imageSmoothingQuality = 'high';\n        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 等比装入框：与 PDF 缩略图路径同一口径（不裁切、不拉伸）",
    to: "        ctx.imageSmoothingQuality = 'low';\n        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 等比装入框：与 PDF 缩略图路径同一口径（不裁切、不拉伸）",
  },
  {
    label: '主线程回退路径恢复 180 兜底（小于显示宽 = 放大）',
    expect: '旧 180 兜底已全部移除',
    from: "            const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,\n                Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || SIDEBAR_THUMB_MAX_W)));",
    to: "            const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,\n                Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || 180)));",
  },
  {
    label: '渲染线程路径恢复 180 兜底',
    expect: '旧 180 兜底已全部移除',
    from: "                    const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,\n                        Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || SIDEBAR_THUMB_MAX_W)));",
    to: "                    const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,\n                        Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || 180)));",
  },
  {
    label: '复用被整个跳过（永远派发 worker）',
    expect: '命中复用不再派发渲染',
    from: '                if (await this._sidebar_apply_page_bitmap_thumb(page_index, img)) {',
    to: '                if (false) {',
  },
  {
    label: '装入框从 min 改成 max（裁切/越界）',
    expect: '装入框不越界',
    from: '        const fit = Math.min(canvas_w / bitmap.width, canvas_h / bitmap.height);',
    to: '        const fit = Math.max(canvas_w / bitmap.width, canvas_h / bitmap.height);',
  },
  {
    label: '居中偏移被去掉（不再与渲染路径同口径）',
    expect: '装入框居中',
    from: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);',
    to: '        ctx.drawImage(bitmap,\n            0, 0, dw, dh);',
  },
  {
    label: '白底不再铺满画布（透明/黑底）',
    expect: '白底铺满整张画布',
    from: "        ctx.fillStyle = '#fff';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸",
    to: "        ctx.fillStyle = '#fff';\n        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸",
  },
  {
    label: '复用路径 DPR 翻倍（像素 ×4，清晰度不靠这个换）',
    expect: '加权工作量不超过基线',
    from: '        const dpr = this._sidebar_thumb_dpr();\n        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;\n        const css_h = Math.round(css_w / aspect);',
    to: '        const dpr = 2;\n        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;\n        const css_h = Math.round(css_w / aspect);',
  },
  {
    label: '重复绘制一遍（工作量台账翻倍）',
    expect: '加权工作量不超过基线',
    from: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);',
    to: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);\n        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);',
  },
  {
    label: 'backing store 被截到 200（小于显示宽 → CSS 放大）',
    expect: '复用路径 backing 不小于显示宽',
    from: '        thumb_el.width = canvas_w;',
    to: '        thumb_el.width = Math.min(canvas_w, 200);',
  },
  {
    label: 'drawImage 被删掉（台账漏记必须能被下界抓到）',
    expect: '工作量台账没有漏记',
    from: '        ctx.drawImage(bitmap,\n            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);',
    to: '        /* MUT: 不画 */',
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const hits = ORIG.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  const mutated = ORIG.replace(m.from, m.to);
  if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
  fs.writeFileSync(mutated_file, mutated, 'utf8');
  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      cwd: tmpDir, encoding: 'utf8', timeout: 60000,
      env: { ...process.env, READER_SRC: mutated_file },
    });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
