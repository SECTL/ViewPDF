/**
 * dual-worker-crash-isolation-mutation.mjs
 *
 * 证明 dual-worker-crash-isolation.mjs 的每条隔离守卫都能失败。
 * 只在 os.tmpdir() 的副本里变异/运行/还原，仓库源码自始至终只读。
 *
 * 用法：node tests/dual-worker-crash-isolation-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/dual-worker-crash-isolation.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwci-mut-'));
for (const rel of [
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker-host.js',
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
const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const M = [
    {
        label: '第一次崩溃就永久禁用车道（不再有界重启）',
        file: HOST,
        from: '        if (crashes >= this._max_crashes_in_window) {',
        to: '        if (true) {',
        expect: '1.6 预取仍可用（第一次崩溃不判死刑）',
    },
    {
        label: '崩溃时不终止坏 worker（泄漏且可能双报）',
        file: HOST,
        from: '        try { worker.terminate(); } catch (_) {}',
        to: '        try { void 0; } catch (_) {}',
        expect: '1.4 预取 worker 被终止',
    },
    {
        label: '预取崩溃后不复位 ready（继续往坏线程派发）',
        file: LANES,
        from: '            if (ev?.type === \'crash\') {\n                // 预取崩溃：只降级预取。显示车道及其在途 promise 完全不受影响。\n                this._prefetch_ready = false;',
        to: '            if (ev?.type === \'crash\') {\n                // 预取崩溃：只降级预取。显示车道及其在途 promise 完全不受影响。\n                void 0;',
        expect: '1.13 预取崩溃后 ready 复位',
    },
    {
        label: '显示崩溃不再暂停预取',
        file: LANES,
        from: '            if (ev?.type === \'crash\') this._display_faulted = true;',
        to: '            if (false) this._display_faulted = true;',
        expect: '4.5 显示崩溃期间预取不派发',
    },
    {
        label: '关闭文档只清显示车道（预取在途残留）',
        file: LANES,
        from: '        this._prefetch?.close_document();',
        to: '        // mutated: prefetch close removed',
        expect: '7.3 预取在途清空',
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
