/**
 * dual-worker-pause-resume-mutation.mjs
 *
 * 证明 dual-worker-pause-resume.mjs 的守卫能失败。
 * 只在 os.tmpdir() 的副本里变异/运行/还原，仓库源码自始至终只读。
 *
 * 用法：node tests/dual-worker-pause-resume-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/dual-worker-pause-resume.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwpr-mut-'));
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
        label: '派发闸门不看显示需求（预取抢在显示之前）',
        file: LANES,
        from: '        if (this._display_busy()) return false;',
        to: '        if (false) return false;',
        expect: '5.2 预取仍停放',
    },
    {
        label: '释放字节不夹 0（重复释放扣穿账本）',
        file: HOST,
        from: '        if (bytes) this._inflight_bytes = Math.max(0, this._inflight_bytes - bytes);',
        to: '        if (bytes) this._inflight_bytes -= bytes;',
        expect: '2.7 再释放也不为负',
    },
    {
        label: '解除节流后车道状态回调不再调度预取窗口',
        file: LANES,
        from: "        this._maybe_schedule_prefetch();\n    }\n\n    /* ===== 门面 API",
        to: "    }\n\n    /* ===== 门面 API",
        expect: '1.2 空闲窗口已排队',
    },
    {
        label: '显示接管同页时不取消预取请求',
        file: LANES,
        from: '            if (this._prefetch) this._prefetch.cancel_render(pageNum);',
        to: '            if (false) this._prefetch.cancel_render(pageNum);',
        expect: '6.2 取消已发给预取 worker',
    },
    {
        label: '门面 cancel_render 只通知显示车道',
        file: LANES,
        from: '        this._display.cancel_render(pageNum);\n        this._prefetch?.cancel_render(pageNum);',
        to: '        this._display.cancel_render(pageNum);',
        expect: '6.8 门面 cancel_render 也到达预取',
    },
    {
        label: '在途报告只统计显示车道（合计少算一条）',
        file: LANES,
        from: '            bytes: d.bytes + p.bytes,',
        to: '            bytes: d.bytes,',
        expect: '2.1 两车道在途字节合计',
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
