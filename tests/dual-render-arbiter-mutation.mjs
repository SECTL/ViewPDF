/**
 * dual-render-arbiter-mutation.mjs
 *
 * 证明 dual-render-arbiter.mjs 的每条守卫都能失败。
 * 与仓库其它变异探针一致：只在 os.tmpdir() 的副本里变异/运行/还原，
 * 仓库源码自始至终只读。
 *
 * 用法：node tests/dual-render-arbiter-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/dual-render-arbiter.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dra-mut-'));
const COPY = [
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker-host.js',
    // render-worker-host.js 打开链路探针的静态 import（默认关闭时零开销）
    'src/modules/perf/open-trace.js',
    HARNESS,
];
for (const rel of COPY) {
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
        // L2 修复后，闸门关闭时不再排窗口，单改 _prefetch_dispatch_allowed
        // 已不可观测；改打闸门的执行点：_drain 不再询问派发闸门。
        label: '派发闸门被整体绕过（预取抢占显示）',
        file: HOST,
        from: '        if (this._dispatch_gate && !this._dispatch_gate()) {',
        to: '        if (false) {',
        expect: '1.2 显示在途时空闲窗口也不得派发预取',
    },
    {
        label: '预取不再限定在空闲窗口内派发',
        file: LANES,
        from: '        if (!this._prefetch_idle_open) return false;',
        to: '        if (false) return false;',
        expect: '2.0 预取只在空闲窗口派发（同步不派发）',
    },
    {
        // 同上：节流检查已前移到窗口调度，唯一可观测的执行点是 _drain 的闸门询问。
        label: '派发闸门被整体绕过（节流不压预取）',
        file: HOST,
        from: '        if (this._dispatch_gate && !this._dispatch_gate()) {',
        to: '        if (false) {',
        expect: '5.2 节流期间预取不派发',
    },
    {
        label: '跨车道同页不取消预取（显示接管时旧请求仍在跑）',
        file: LANES,
        from: '            if (this._prefetch) this._prefetch.cancel_render(pageNum);',
        to: '            if (false) this._prefetch.cancel_render(pageNum);',
        expect: '3.2 预取的在途请求被取消（cancel 发给预取 worker）',
    },
    {
        label: '预取车道总并发上限被放宽到 2',
        file: LANES,
        from: '        host._max_inflight = 1;',
        to: '        host._max_inflight = 2;',
        expect: '2.1b 预取车道总并发上限为 1（节流）',
    },
    {
        label: '预取车道预渲染并发上限被放宽到 2',
        file: LANES,
        from: '        host._prerender_max_inflight = 1;',
        to: '        host._prerender_max_inflight = 2;',
        expect: '2.1c 预取车道预渲染并发上限为 1',
    },
    {
        label: '关闭文档只清显示车道',
        file: LANES,
        from: '        this._prefetch?.close_document();',
        to: '        // mutated: prefetch close removed',
        expect: '7.3 预取车道在途清空',
    },
    {
        label: '预渲染被路由回显示车道',
        file: LANES,
        from: '        const host = this._prefetch;\n        if (!host) {',
        to: '        const host = null;\n        if (!host) {',
        expect: '1.2b 预取请求停在停放队列里',
    },
    {
        label: '在途字节上限不再分摊（预取拿整份）',
        file: LANES,
        from: '        const prefetch = cap > 0 ? Math.floor(cap * (1 - INFLIGHT_DISPLAY_SHARE)) : 0;',
        to: '        const prefetch = cap;',
        expect: '6.2 预取拿到小份',
    },
    {
        label: '换文档后旧 open 的迟到回调不再续排（新文档永远打不开）',
        file: LANES,
        from: '                this._maybe_schedule_prefetch();\n                return;',
        to: '                return;',
        expect: '8.2 换文档后预取重新发出 open',
    },
    {
        label: '后台预渲染重新抢占在途预渲染（成果作废重来）',
        file: HOST,
        from: '            if (!is_thumb && !is_prerender && (this._inflight.size >= this._max_inflight || byte_blocked)) {',
        to: '            if (!is_thumb && (this._inflight.size >= this._max_inflight || byte_blocked)) {',
        expect: '1.4b 已在途的预取没有被取消（用户口径：自然跑完）',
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
