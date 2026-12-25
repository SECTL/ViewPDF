/**
 * dual-worker-stability-mutation.mjs
 *
 * 证明 dual-worker-stability.mjs 的每条守卫都能失败。
 * 只在 os.tmpdir() 的副本里变异/运行/还原，仓库源码自始至终只读。
 *
 * 用法：node tests/dual-worker-stability-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/dual-worker-stability.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwstab-mut-'));

const FILES = [
    HARNESS,
    'tests/_reader-source.mjs',
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker-host.js',
    // render-worker-host.js 打开链路探针的静态 import（默认关闭时零开销）
    'src/modules/perf/open-trace.js',
    'src/modules/pdf/document_reader.js',
    ...fs.readdirSync(path.join(ROOT, 'src/modules/pdf/reader'))
        .filter((f) => f.endsWith('.js'))
        .map((f) => 'src/modules/pdf/reader/' + f),
];
for (const rel of FILES) {
    const to = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), to);
}

const CACHE = 'src/modules/pdf/reader/cache.js';
const RENDER = 'src/modules/pdf/reader/render.js';
const HOST = 'src/modules/pdf/render-worker-host.js';
const LANES = 'src/modules/pdf/render-lanes.js';
const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const M = [
    {
        label: 'L2 不淘汰（压缩副本可超预算）',
        file: CACHE,
        from: '        if (this._bitmap_l2_bytes <= this._bitmap_l2_max_bytes) return;',
        to: '        return;',
        expect: 'A1 内存矩阵：每一步后每一行 bytes ≤ cap',
    },
    {
        label: '临时画布池忽略字节上限',
        file: CACHE,
        from: '        if (bytes > 0 && this._canvas_pool.length < max_count\n            && pooled + bytes <= max_bytes) {',
        to: '        if (bytes > 0 && this._canvas_pool.length < max_count) {',
        expect: 'A1 内存矩阵：每一步后每一行 bytes ≤ cap',
    },
    {
        label: '显示热池忽略字节上限',
        file: CACHE,
        from: '               (this._display_canvas_pool_bytes > max_bytes ||',
        to: '               (false ||',
        expect: 'A1 内存矩阵：每一步后每一行 bytes ≤ cap',
    },
    {
        label: '冷备忽略字节上限',
        file: CACHE,
        from: '               (total + bytes > cap ||',
        to: '               (false ||',
        expect: 'A1 内存矩阵：每一步后每一行 bytes ≤ cap',
    },
    {
        label: 'L1 不淘汰',
        file: CACHE,
        from: '            || this._page_bitmap_cache.size > this._bitmap_cache_max_entries;\n        if (!over_budget()) return;',
        to: '            || this._page_bitmap_cache.size > this._bitmap_cache_max_entries;\n        return;',
        expect: 'A1 内存矩阵：每一步后每一行 bytes ≤ cap',
    },
    {
        label: '瓦片预算不收敛',
        file: CACHE,
        from: '        const before = total;\n        if (total > cap) {',
        to: '        const before = total;\n        if (false) {',
        expect: 'A1 内存矩阵：每一步后每一行 bytes ≤ cap',
    },
    {
        label: '挂起提交条数上限镜像漂移（8 → 9）',
        file: RENDER,
        from: '        while (this._deferred_commits.size > 8 ||',
        to: '        while (this._deferred_commits.size > 9 ||',
        expect: '挂起提交条数上限与 render.js 单一来源一致',
    },
    {
        label: '字节闸门失效（在途字节可超上限）',
        file: HOST,
        from: '        return this._max_inflight_bytes > 0 && this._inflight.size > 0 &&\n            this._inflight_bytes + (est_bytes || 0) > this._max_inflight_bytes;',
        to: '        return false;',
        expect: 'A1 内存矩阵：两条 worker 车道的在途字节 ≤ 各自上限',
    },
    {
        label: '关闭文档不在途字节归零',
        file: HOST,
        from: '        // 在途表已清空：字节账本一并归零（否则一次 worker 崩溃就永久卡住字节闸门）\n        this._inflight_bytes = 0;',
        to: '        // 在途表已清空：字节账本一并归零（否则一次 worker 崩溃就永久卡住字节闸门）\n        this._inflight_bytes = Math.max(1, this._inflight_bytes);',
        expect: 'A1 内存矩阵：每次关闭后所有账本归零',
    },
    {
        label: '同一窗口重复崩溃不再禁用（无限重启）',
        file: HOST,
        from: '        if (crashes >= this._max_crashes_in_window) {',
        to: '        if (false) {',
        expect: 'A2 崩溃注入：重复崩溃后车道被禁用',
    },
    {
        label: '可见页不再插队（改为队尾）',
        file: HOST,
        from: '            else this._queue.unshift(item);',
        to: '            else this._queue.push(item);',
        expect: 'B1 积压饱和：可见页先于预渲染派发',
    },
    {
        label: '预渲染队列上限失效',
        file: HOST,
        from: '                if (count >= limit && oldest) {',
        to: '                if (false && count >= limit && oldest) {',
        expect: '预取/缩略图/尺寸队列保持在各自上限内',
    },
    {
        label: '看门狗宽限期不再重启线程',
        file: HOST,
        from: "        this._on_worker_down('watchdog: ' + kind + ' timeout');",
        to: '        void 0;',
        expect: 'B3 看门狗风暴：超时即记一次崩溃并有界退避',
    },
    {
        // L2 修复后闸门关闭时不再排窗口，改打 _prefetch_dispatch_allowed 已不可观测；
        // 改打闸门的执行点：_drain 不再询问派发闸门。
        label: '预取在显示有需求时照常派发（闸门执行点被绕过）',
        file: HOST,
        from: '        if (this._dispatch_gate && !this._dispatch_gate()) {',
        to: '        if (false) {',
        expect: 'B2 暂停/恢复风暴：显示有需求时预取从不派发新任务',
    },
    {
        label: '占位密度被改成整页（8K 首内容超预算）',
        file: RENDER,
        from: '            return finish({ css_w, target_dpr: 0.5 });',
        to: '            return finish({ css_w, target_dpr: 1 });',
        expect: '8K 占位 ≤ 100ms 且整页 > 100ms',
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
