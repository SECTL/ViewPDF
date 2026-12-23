// 逐个改坏覆盖层几何路径的不变式，断言 cache-scroll-redundancy.mjs 的 C7 变红。
//
// C7 断言两件事：
//   ① 内部路径（resize 的 DPR 已由 _calc_dpr 夹过）不得再夹第二次；
//   ② width/height 只在真正变化时赋值（赋值 = 重分配 backing store + 清空内容，
//      只改宽时再写一次同值的高纯属白清一次）。
//
// 共享探针当前会在 C5（显示画布池，别的 agent 负责）异常退出，排在后面的 C7
// 根本跑不到。因此本脚本只在 os.tmpdir() 的副本里把 probe_c7() 提到 main() 第一行，
// 仓库里的共享探针一字不动。
//
// 所有变异都发生在临时副本上：真实源码只读，进程中途被杀也不会把变异留在盘上。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const PROBE = 'tests/cache-scroll-redundancy.mjs';
const SRC = 'src/modules/canvas/overlay-manager.js';

const M = [
  {
    label: '恢复无条件写 height（只改宽也要重分配一次）',
    from: `        if (this.canvas.width !== newPixelW) this.canvas.width = newPixelW;
        if (this.canvas.height !== newPixelH) this.canvas.height = newPixelH;`,
    to: `        this.canvas.width = newPixelW;
        this.canvas.height = newPixelH;`,
  },
  {
    label: '恢复第二次 DPR 夹取（内部路径重复二分）',
    from: "if (!clamped && res && typeof res.clamp_overlay_dpr === 'function') {",
    to: "if (res && typeof res.clamp_overlay_dpr === 'function') {",
  },
];

/** 在全新的临时副本里跑一次探针，返回 C7 那一行；mut 为 null 表示不改。 */
function run_case(mut) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovl-geom-mut-'));
  try {
    fs.cpSync(path.join(ROOT, 'src'), path.join(dir, 'src'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'tests'), path.join(dir, 'tests'), { recursive: true });

    // 只改副本：把 C7 提前到 main() 第一行（C5 崩溃之后的行不会执行）。
    const probePath = path.join(dir, PROBE);
    const probe = fs.readFileSync(probePath, 'utf8');
    const patched = probe.replace(
      'async function main() {\n    probe_c1();',
      'async function main() {\n    probe_c7();\n    probe_c1();');
    if (patched === probe) throw new Error('探针结构变了：无法把 C7 提前');
    fs.writeFileSync(probePath, patched, 'utf8');

    if (mut) {
      const target = path.join(dir, SRC);
      const src = fs.readFileSync(target, 'utf8');
      const hits = src.split(mut.from).length - 1;
      if (hits !== 1) throw new Error(`锚点出现 ${hits} 次（必须恰好 1 次）：${mut.label}`);
      const mutated = src.replace(mut.from, mut.to);
      if (mutated === src) throw new Error('空操作变异：' + mut.label);
      fs.writeFileSync(target, mutated, 'utf8');
    }

    let out = '';
    try {
      out = execFileSync(process.execPath, [PROBE],
        { cwd: dir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
      out = (e.stdout || '') + (e.stderr || '');   // 其余 CLAIM 失败/崩溃不影响 C7 那一行
    }
    return out.split('\n').find((l) => l.startsWith('CLAIM C7 ')) || '';
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** C7 是否处于「缺陷被确认」状态（行尾 `| CONFIRMED`，不能误匹配 NOT-CONFIRMED）。 */
const is_red = (line) => / \| CONFIRMED$/.test(line.trim());

let pass = 0, fail = 0;

const baseline = run_case(null);
if (baseline && !is_red(baseline)) {
  pass++;
  console.log('PASS  基线：C7 绿  ' + baseline.trim());
} else {
  fail++;
  console.log('FAIL  基线应为绿（当前源码已修好），实际：' + (baseline || '没有 C7 行'));
}

for (const m of M) {
  let line = '';
  try {
    line = run_case(m);
  } catch (e) {
    fail++;
    console.log('FAIL  [' + m.label + '] 变异失败：' + e.message);
    continue;
  }
  if (is_red(line)) {
    pass++;
    console.log('PASS  [' + m.label + ']  → C7 变红');
  } else {
    fail++;
    console.log('FAIL  [' + m.label + ']  没抓到：' + (line || '没有 C7 行'));
  }
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
