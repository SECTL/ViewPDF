/**
 * render-worker-load-stability-mutation.mjs
 *
 * 证明 render-worker-load-stability.mjs 的每条守卫都能失败。
 * 只在 os.tmpdir() 的副本里变异/运行/还原，仓库源码自始至终只读
 * （AGENTS.md「变异测试的副作用」：任何会改文件的测试都不许在真源码上写）。
 *
 * 用法：node tests/render-worker-load-stability-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/render-worker-load-stability.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-load-mut-'));

// 探针只读这三份源码 + 自身：其余一概不复制。
const FILES = [
    HARNESS,
    'src/modules/pdf/render-worker.js',
    'src/modules/pdf/render-worker-host.js',
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    // render-worker-host.js 打开链路探针的静态 import（默认关闭时零开销）
    'src/modules/perf/open-trace.js',
];
for (const rel of FILES) {
    const to = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), to);
}

const WORKER = 'src/modules/pdf/render-worker.js';
const HOST = 'src/modules/pdf/render-worker-host.js';
const LANES = 'src/modules/pdf/render-lanes.js';
const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const M = [
    {
        label: '画布上限判定被移除（账本可越界）',
        file: WORKER,
        from: '            if (canvas_used + need > this.cap_bytes || total_used + need > this.cap_total_bytes) {',
        to: '            if (false) {',
        expect: '画布账本 ≤ 上限',
    },
    {
        label: '整页画布完成后不归还账本',
        file: WORKER,
        // transferToImageBitmap 现在带失败回退（try/catch），锚点不能再跨过那段；
        // 以「注释 + 释放行」定位成功路径上的唯一一次归还。
        from: '                    // 先释放账本再入池：同一块位图不能在账本里被算两次\n'
            + '                    if (memory && admitted) { memory.release_page(admitted); admitted = 0; }',
        to: '                    // 先释放账本再入池：同一块位图不能在账本里被算两次\n'
            + '                    if (false && memory && admitted) { memory.release_page(admitted); admitted = 0; }',
        expect: '完成后在途整页账本归零',
    },
    {
        label: '超额拒绝退化成普通异常（丢掉结构化字段）',
        file: WORKER,
        from: '                throw _worker_memory_error(kind, need, canvas_used, this.cap_bytes);',
        to: "                throw new Error('out of memory');",
        expect: 'B 超额请求：结构化可重试拒绝',
    },
    {
        label: '同页合流被移除（同一份工作重复派发）',
        file: HOST,
        from: '            if (prev_id != null) {',
        to: '            if (false && prev_id != null) {',
        expect: 'E 合流：同页同参数不重复派发',
    },
    {
        label: '无人接收的迟到位图不关闭',
        file: HOST,
        from: '                    try { msg.bitmap?.close?.(); } catch (_) {}',
        to: '                    void 0;',
        expect: 'E 迟到回复：无人接收的位图被显式关闭',
    },
    {
        // L2 修复后闸门关闭时不再排窗口，改打 _prefetch_dispatch_allowed 已不可观测；
        // 改打闸门的执行点：_drain 不再询问派发闸门。
        label: '显示忙时预取不再暂停（闸门执行点被绕过）',
        file: HOST,
        from: '        if (this._dispatch_gate && !this._dispatch_gate()) {',
        to: '        if (false) {',
        expect: 'F 车道隔离：显示忙时预取暂停',
    },
    {
        label: '预取崩溃泄漏到显示车道',
        file: LANES,
        from: '            if (ev?.type === \'crash\') {\n'
            + '                // 预取崩溃：只降级预取。显示车道及其在途 promise 完全不受影响。\n'
            + '                this._prefetch_ready = false;',
        to: '            if (ev?.type === \'crash\') {\n'
            + '                // 预取崩溃：只降级预取。显示车道及其在途 promise 完全不受影响。\n'
            + "                this._display._on_worker_down('prefetch crash leaked');\n"
            + '                this._prefetch_ready = false;',
        expect: 'F 车道隔离：预取崩溃不拒绝显示请求',
    },
    {
        label: '解析缓存不再按字节预算裁剪',
        file: WORKER,
        from: '    _worker_memory.trim_parsed(page);',
        to: '    void 0;',
        expect: '解析账本 ≤ 上限',
    },
    {
        label: '临时画布销毁不结算记录',
        file: WORKER,
        from: '        if (!record || !this.temp_records.delete(record)) return;',
        to: '        if (!record) return;',
        expect: 'B 临时画布：释放后下一块成功',
    },
    {
        label: '压力时不再丢弃整页池',
        file: WORKER,
        from: 'function _drop_render_canvas_pool() {\n'
            + '    const pool = self.__vp_render_canvas_pool;\n'
            + '    if (!pool) return 0;',
        to: 'function _drop_render_canvas_pool() {\n'
            + '    const pool = self.__vp_render_canvas_pool;\n'
            + '    if (!pool) return 0;\n'
            + '    return 0;',
        expect: 'C 回收：压力时先丢整页池',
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
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 180000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.includes('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else {
        fail++;
        console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
        const fails = out.split('\n').filter((l) => l.includes('FAIL')).slice(0, 3);
        if (fails.length) console.log('      ' + fails.join('\n      '));
    }
    write(m.file, orig);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
