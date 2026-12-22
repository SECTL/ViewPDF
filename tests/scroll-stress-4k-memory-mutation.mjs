/**
 * scroll-stress-4k-memory-mutation.mjs
 *
 * 证明 scroll-stress-4k-memory.mjs 的每条守卫都能失败。
 *
 * 做法与仓库其它变异探针一致：把探针需要的源码**复制**到 os.tmpdir() 的隔离目录，
 * 变异、运行、还原全部发生在副本里；仓库源码自始至终只读（AGENTS.md：变异泄漏
 * 在真源码上排查代价极高）。
 *
 * 用法：node tests/scroll-stress-4k-memory-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/scroll-stress-4k-memory.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scroll4k-mem-mut-'));

const COPY = [
    'src/modules/canvas/resolution-controller.js',
    'src/modules/canvas/tile-renderer.js',
    'src/modules/pdf/render-worker-host.js',
    'src/modules/pdf/reader/cache.js',
    // 宿主 import 的依赖：缺了它整份 harness 加载失败，所有变异都「没抓到」。
    'src/modules/perf/open-trace.js',
    'src/modules/pdf/reader/layout.js',
    HARNESS,
];
for (const rel of COPY) {
    const from = path.join(ROOT, rel);
    const to = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
}

const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const TILE = 'src/modules/canvas/tile-renderer.js';
const HOST = 'src/modules/pdf/render-worker-host.js';
const RC = 'src/modules/canvas/resolution-controller.js';
const CACHE = 'src/modules/pdf/reader/cache.js';

const M = [
    {
        label: '空瓦片也无条件重建/分配（整网格常驻）',
        file: TILE,
        from: '        if (!hasContent) {',
        to: '        if (false) {',
        expect: '只有命中笔迹的块分配画布',
    },
    {
        label: 'infos_for_segment 不过滤空块（默认调用方拿到 null ctx）',
        file: TILE,
        from: '                if (info && (includeEmpty || info.canvas)) result.push(info);',
        to: '                if (info) result.push(info);',
        expect: 'infos_for_segment 默认只返回有画布的块',
    },
    {
        label: 'for_each 不跳过无画布块（main.js 清空路径读到 null ctx）',
        file: TILE,
        from: '        for (const info of this.tileInfos) {\n            if (!info.canvas) continue;\n            fn(info);',
        to: '        for (const info of this.tileInfos) {\n            fn(info);',
        expect: 'for_each 跳过无画布块',
    },
    {
        label: '懒分配被绕过：resize_grid 仍为整网格分配画布',
        file: TILE,
        from: '                        col: c, row: r, key, rect, canvas: null, ctx: null,',
        to: '                        col: c, row: r, key, rect, ...this._create_tile_canvas({ rect }, allocDpr),',
        expect: 'init_tiles 后零 backing store',
    },
    {
        label: '在途字节闸门关闭（条数上限照旧放两条 4K 位图）',
        file: HOST,
        from: '            if (this._max_inflight_bytes > 0 && this._inflight.size > 0 &&',
        to: '            if (false && this._inflight.size > 0 &&',
        expect: '4K：字节闸门把在途压到 1 条',
    },
    {
        label: '在途位图完成后不释放字节额度（闸门只增不减）',
        file: HOST,
        from: '                    this._inflight.delete(msg.req);\n                    this._release_inflight_bytes(p);\n                    if (this._by_page.get(p.key) === msg.req) this._by_page.delete(p.key);\n                    p.resolve(',
        to: '                    this._inflight.delete(msg.req);\n                    if (this._by_page.get(p.key) === msg.req) this._by_page.delete(p.key);\n                    p.resolve(',
        expect: '两条完成后字节归零',
    },
    {
        label: '线程崩溃后不清在途字节（闸门永久卡死）',
        file: HOST,
        from: '        this._inflight_bytes = 0;\n        for (const p of this._measure_pending.values()) p.reject(err);',
        to: '        for (const p of this._measure_pending.values()) p.reject(err);',
        expect: '线程崩溃后在途字节归零',
    },
    {
        label: '覆盖层单边物理上限被放宽（超宽视口得到黑画布）',
        file: RC,
        from: '        this.MAX_CANVAS_SIDE = 16384;',
        to: '        this.MAX_CANVAS_SIDE = 999999;',
        expect: '单边上限直接约束最大可容纳倍率',
    },
    {
        label: '覆盖层不再受软预算约束（8K@2 回到 530MB）',
        file: RC,
        from: '        return this.MAX_OVERLAY_PIXELS * this.device_pixel_factor();',
        to: '        return 1e12;',
        expect: '8K@2 不再达到显示 DPR 2',
    },
    // ---- cache.js 的严格上限（矩阵 D/E 段）----
    {
        label: 'L1 淘汰不再兜底驱逐可见页（超预算量 = 可见页数 × 单页字节）',
        file: CACHE,
        from: `        for (const [idx] of entries) {
            if (!over_budget()) return;
            evict_one(idx, false);
        }`,
        to: '',
        expect: '每一行的字节都 ≤ 上限',
    },
    {
        label: '显示画布池恢复「至少保留一块」（4K 整页超预算仍常驻）',
        file: CACHE,
        from: `        while (this._display_canvas_pool.length > 0 &&
               (this._display_canvas_pool_bytes > max_bytes ||`,
        to: `        while (this._display_canvas_pool.length > 1 &&
               (this._display_canvas_pool_bytes > max_bytes ||`,
        expect: '每一行的字节都 ≤ 上限',
    },
    {
        label: '瓦片预算降完 DPR 就放弃（可保留瓦片仍超预算）',
        file: CACHE,
        from: '                    this._destroy_page_tiles_strict(c.i, c.pd);',
        to: '                    void 0;',
        expect: '降无可降：保留瓦片',
    },
    {
        label: '临时画布池不判字节上限（整页画布常驻）',
        file: CACHE,
        from: '            && pooled + bytes <= max_bytes) {',
        to: '            && true) {',
        expect: '每一行的字节都 ≤ 上限',
    },
    {
        label: '冷备不判字节上限（第二份常驻）',
        file: CACHE,
        from: `        while (this._display_canvas_spill.length > 0 &&
               (total + bytes > cap ||
                this._display_canvas_spill.length >= DISPLAY_CANVAS_SPILL_MAX_COUNT)) {`,
        to: `        while (false) {`,
        expect: '每一行的字节都 ≤ 上限',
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
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    write(m.file, orig);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
