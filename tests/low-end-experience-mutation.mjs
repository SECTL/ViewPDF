/**
 * low-end-experience-mutation.mjs
 *
 * 证明 low-end-experience.mjs 的每条低端机守卫都能失败。
 * 只在 os.tmpdir() 的副本里变异/运行/还原，仓库源码自始至终只读。
 *
 * 用法：node tests/low-end-experience-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/low-end-experience.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'low-end-mut-'));

const COPY = [
    'tests/low-end-experience.mjs',
    'tests/_reader-source.mjs',
    'src/modules/pdf/reader',
    'src/modules/pdf/document_reader.js',
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker-host.js',
    'src/modules/pdf/maintenance-worker-host.js',
    // 合并后 render-worker-host.js 引入了 open-trace（../perf/open-trace.js）：
    // 副本缺少它时整个 harness 在 import 阶段就崩，所有变异都会被误报为「没抓到」。
    'src/modules/perf',
];
for (const rel of COPY) {
    const from = path.join(ROOT, rel);
    const to = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
}

const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const CONSTANTS = 'src/modules/pdf/reader/constants.js';
const PAGES = 'src/modules/pdf/reader/pages-render.js';
const CACHE = 'src/modules/pdf/reader/cache.js';
const PERF = 'src/modules/pdf/reader/perf.js';
const LANES = 'src/modules/pdf/render-lanes.js';
const HOST = 'src/modules/pdf/render-worker-host.js';

/* 每个变异 = 一个文件上的一个或多个 hunk；每个 hunk 的锚点必须恰好出现一次。
   多重 hunk 用 edits 数组（同一文件的完整补丁），单 hunk 用 from/to。 */
const M = [
    {
        label: 'low 档位图缓存预算被抬高（32→64MiB）',
        file: CONSTANTS,
        from: 'bitmap_cache_bytes: 32 * 1024 * 1024,',
        to: 'bitmap_cache_bytes: 64 * 1024 * 1024,',
        expect: 'A1 low tier snapshot',
    },
    {
        label: 'low 档瓦片像素预算被抬高（96→320MiB，总账越过天花板）',
        file: CONSTANTS,
        from: 'canvas_budget_bytes: 96 * 1024 * 1024,',
        to: 'canvas_budget_bytes: 320 * 1024 * 1024,',
        expect: 'A3 total declared',
    },
    {
        label: '聚合纹理上限小于 low 档四项之和（低端机预算被整体压小）',
        file: CONSTANTS,
        from: 'export const TEXTURE_BUDGET_CAP_BYTES = 1024 * 1024 * 1024;',
        to: 'export const TEXTURE_BUDGET_CAP_BYTES = 1024 * 1024;',
        expect: 'A2g aggregate texture cap',
    },
    {
        label: '预取车道预算被放大（越过全局分摊上限）',
        file: LANES,
        from: '        canvas_bytes: 128 * MB,',
        to: '        canvas_bytes: 512 * MB,',
        expect: 'A4 render lanes',
    },
    {
        label: '可见性扫描重新变成 O(N)（去掉提前 break）',
        file: PAGES,
        from: '} else if (visual_top > prerender_bottom) break;',
        to: '} else if (false) break;',
        expect: 'C1 work units',
    },
    {
        label: '每帧无条件重算全文档布局',
        file: PAGES,
        from: 'if (pl && pl.length && pl.length !== (this._page_positions?.tops?.length || 0)) {',
        to: 'if (pl && pl.length) {',
        expect: 'C4 no per-frame layout',
    },
    {
        label: '显示画布释放不再入池（每页重新分配 backing store）',
        file: CACHE,
        from: '        if (!(max_bytes > 0) || !(max_count > 0)) {',
        to: '        if (true) {',
        expect: 'B3 canvas backing-store',
    },
    {
        label: '显示画布按双倍尺寸分配',
        file: CACHE,
        from: '        c.width = w;\n        c.height = h;\n        return c;',
        to: '        c.width = w * 2;\n        c.height = h;\n        return c;',
        expect: 'B1 no allocated canvas',
    },
    {
        label: '显示画布池超预算不淘汰',
        file: CACHE,
        from: '        while (this._display_canvas_pool.length > 0 &&\n'
            + '               (this._display_canvas_pool_bytes > max_bytes ||\n'
            + '                this._display_canvas_pool.length > max_count)) {',
        to: '        while (false) {',
        expect: 'B2 display pool',
    },
    {
        label: 'L2 开发者开关默认开启',
        file: PERF,
        from: 'window.__devL2BitmapCache === true',
        to: 'window.__devL2BitmapCache !== false',
        expect: 'A2b L2 dev switch',
    },
    {
        label: '画布冷备开发者开关默认开启',
        file: PERF,
        from: 'window.__devCanvasSpill === true',
        to: 'window.__devCanvasSpill !== false',
        expect: 'A2c canvas-spill',
    },
    {
        label: 'worker 实例不再复用（每次调用新建一条线程）',
        file: HOST,
        from: '        if (this._worker) return this._worker;',
        to: '        if (false) return this._worker;',
        expect: 'D1b _ensure_worker is memoized',
    },
    {
        label: '压力下不再回收缓存/画布池',
        file: CACHE,
        from: '        if (!this._bitmap_l2_memory_pressured()) return;',
        to: '        return;',
        expect: 'F3 after pressure',
    },
    {
        label: 'L2 预算永远为 0（开关打开也不生效）',
        file: PERF,
        // 合并后该项写成一行（聚合纹理上限那段也在同一方法里）。
        from: '(l2_enabled && !this._extreme_low_spec) ? l2_cap : 0;',
        to: '(l2_enabled && !this._extreme_low_spec) ? 0 : 0;',
        expect: 'E2b dev switches really add',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = read(m.file);
    const edits = m.edits || [{ from: m.from, to: m.to }];
    let mutated = orig;
    let bad = null;
    for (const e of edits) {
        const hits = mutated.split(e.from).length - 1;
        if (hits !== 1) { bad = '锚点出现 ' + hits + ' 次'; break; }
        mutated = mutated.replace(e.from, e.to);
    }
    if (bad || mutated === orig) {
        fail++;
        console.log('FAIL  [' + m.label + '] ' + (bad || '空操作'));
        continue;
    }
    write(m.file, mutated);
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else {
        fail++;
        const fails = out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 6);
        console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
        for (const l of fails) console.log('        ' + l);
    }
    write(m.file, orig);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
