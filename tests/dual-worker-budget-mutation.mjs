/**
 * dual-worker-budget-mutation.mjs
 *
 * 证明 dual-worker-budget.mjs 的每条预算守卫都能失败。
 * 只在 os.tmpdir() 的副本里变异/运行/还原，仓库源码自始至终只读。
 *
 * 用法：node tests/dual-worker-budget-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/dual-worker-budget.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwbud-mut-'));
for (const rel of [
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker-host.js',
    'src/modules/pdf/render-worker.js',
    // render-worker-host.js 打开链路探针的静态 import（默认关闭时零开销）
    'src/modules/perf/open-trace.js',
    HARNESS,
]) {
    const to = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), to);
}
const LANES = 'src/modules/pdf/render-lanes.js';
const HOST = 'src/modules/pdf/render-worker-host.js';
const WORKER = 'src/modules/pdf/render-worker.js';
const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const M = [
    {
        label: '预取预算被加倍（合计超过全局上限）',
        file: LANES,
        from: '        canvas_bytes: 128 * MB,',
        to: '        canvas_bytes: 256 * MB,',
        expect: '1.4 两条车道画布之和 ≤ 全局',
    },
    {
        label: 'worker 接受任意大的预算（不再夹回单 worker 上限）',
        file: WORKER,
        from: '                return Math.min(cur, max, n);',
        to: '                return n;',
        expect: '2.13 越界的预算请求被夹回单 worker 上限',
    },
    {
        label: '车道预算可被再次放大（不单调）',
        file: WORKER,
        from: '            this.cap_bytes = lower(this.cap_bytes, WORKER_CANVAS_BUDGET_BYTES, budget.canvas_bytes);',
        to: '            this.cap_bytes = Math.min(WORKER_CANVAS_BUDGET_BYTES, Math.floor(Number(budget.canvas_bytes)) || this.cap_bytes);',
        expect: '2.7 已收紧的车道不会被再次放大',
    },
    {
        label: 'open 消息不再携带车道预算',
        file: HOST,
        from: '                    ...(useSystemFonts ? { useSystemFonts: true } : {}),\n                    ...(budget ? { memoryBudget: budget } : {}),',
        to: '                    ...(useSystemFonts ? { useSystemFonts: true } : {}),',
        expect: '3.1 显示 open 带画布预算',
    },
    {
        label: '显示车道也带 onDemand（全量加载被"优化"掉）',
        file: HOST,
        from: '                    ...(this._open_on_demand ? { onDemand: true } : {}),',
        to: '                    ...(true ? { onDemand: true } : {}),',
        expect: '3.2 显示 open 不带 onDemand（保持全量加载）',
    },
    {
        label: 'worker 忽略 onDemand（预取也全量加载）',
        file: WORKER,
        from: '                if (msg.onDemand === true) open_options.disableAutoFetch = true;',
        to: '                if (false) open_options.disableAutoFetch = true;',
        expect: '4.2 预取：disableAutoFetch 覆盖为 true',
    },
    {
        label: '在途内存报告只剩一条 worker 行',
        file: LANES,
        from: "                { lane: 'prefetch', active: !!this._prefetch, ...p },",
        to: '',
        expect: '5.1 两行 worker 记录',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = read(m.file);
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    write(m.file, mutated);
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some(l => l.includes('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    write(m.file, orig);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
