// 逐个改坏 8K 帧缓冲压力探针的守卫，断言 tests/framebuffer-stress-8k.mjs 变红。
//
// 所有变异都发生在 os.tmpdir() 的隔离副本里（AGENTS.md：任何会改文件的测试
// 都不许写真源码）。探针从 VP_APP_SRC 读取被测源码，所以副本自成一体。
//
// 每条变异都对应一条「静默失败」的真实路径：黑画布不抛异常、池子悄悄多留一张
// 画布、Path2D 配额失效、同一瓦片重复渲染……静态正则全都看不见。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/framebuffer-stress-8k.mjs';
const COPY_DIRS = ['src/modules/canvas', 'src/modules/eraser'];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb8k-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
for (const dir of COPY_DIRS) {
    fs.cpSync(dir, path.join(tmpDir, dir), { recursive: true });
}
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const APP = path.join(tmpDir, 'src');

// 每条：改哪个文件、锚点、替身、期望探针里出现哪条 FAIL。
const M = [
    // ── 物理上限：黑画布不抛异常 ─────────────────────────────────────
    {
        label: '物理上限闸门被跳过（8K@DPR3 分到 23040×12960 的黑画布）',
        file: 'modules/canvas/resolution-controller.js',
        from: '        if (hardMax < out) {',
        to: '        if (false) {',
        expect: '物理上限',
    },
    {
        label: '软预算被跳过（8K 上显式 6x 直接分配）',
        file: 'modules/canvas/resolution-controller.js',
        from: '        if (maxDpr < out) {',
        to: '        if (false) {',
        expect: '像素预算',
    },
    {
        label: '清晰度下限丢失（8K@DPR2 被压到 1.5x）',
        file: 'modules/canvas/resolution-controller.js',
        from: '            const sharp_floor = Math.min(out, this.display_dpr());',
        to: '            const sharp_floor = 0;',
        expect: 'attach DPR = 显示 DPR',
    },

    // ── 覆盖层快照 scratch ─────────────────────────────────────────
    {
        label: '快照 scratch 每次 DPR 变化都重建（不复用）',
        file: 'modules/canvas/overlay-manager.js',
        from: "                if (!this._snapshotCanvas) this._snapshotCanvas = document.createElement('canvas');",
        to: "                this._snapshotCanvas = document.createElement('canvas');",
        expect: '快照 scratch 全程只有一张',
    },
    {
        label: '忽略内容包围盒（角落一小簇也快照整张 8K 覆盖层）',
        file: 'modules/canvas/overlay-manager.js',
        from: '        const b = this._contentDevice;',
        to: '        const b = null;',
        expect: '只按内容包围盒',
    },

    // ── 瓦片 / 离屏画布 ────────────────────────────────────────────
    {
        label: '离屏预渲染只看面积不看单边（17412×4 的黑画布）',
        file: 'modules/canvas/tile-renderer.js',
        from: 'offscreen_w > CANVAS_MAX_SIDE || offscreen_h > CANVAS_MAX_SIDE ||',
        to: '',
        expect: '离屏预渲染单边超限',
    },
    {
        label: '离屏池数量上限失效（按尺寸桶无界增长）',
        file: 'modules/canvas/tile-renderer.js',
        from: '        if (this._offscreen_pool.length >= this._OFFSCREEN_POOL_MAX) {',
        to: '        if (false) {',
        expect: '离屏池有界',
    },
    {
        label: '底图缓存按「瓦片 + 图片」建键（50 张图 50 张画布）',
        file: 'modules/canvas/tile-renderer.js',
        from: '            this._baseCaches.set(info.key, entry);',
        to: "            this._baseCaches.set(info.key + ':' + loadId, entry);",
        expect: '每块瓦片只有一张底图缓存',
    },
    {
        label: 'destroy 不归还瓦片 backing store（等 GC）',
        file: 'modules/canvas/tile-renderer.js',
        from: '                // 与两个池同口径：摘掉 DOM 只是一半，backing store 必须显式归还，\n                // 否则整页网格的显存要等 GC 才释放（多标签/大文档下就是纹理堆积）。\n                info.canvas.width = 0;\n                info.canvas.height = 0;',
        to: '                // mutated: 不释放',
        expect: '清理后所有画布归零',
    },
    {
        label: '清底图缓存只丢引用（backing store 不归还）',
        file: 'modules/canvas/tile-renderer.js',
        from: '            entry.canvas.width = 0;\n            entry.canvas.height = 0;',
        to: '            // mutated: 不释放',
        expect: '清理后所有画布归零',
    },
    {
        mode: 'replace',
        label: '瓦片重建不按原始顺序排序（擦除可能先于绘制）',
        file: 'modules/canvas/tile-renderer.js',
        from: '                    relevant.sort((a, b) => stroke_index.get(a) - stroke_index.get(b));',
        to: '',
        expect: '按原始笔画顺序',
    },
    {
        label: '同一瓦片重复渲染整批笔画（重复不丢）',
        file: 'modules/canvas/tile-renderer.js',
        from: '                window.main_render_strokes_to_context(ctx, relevant);',
        to: '                window.main_render_strokes_to_context(ctx, relevant); window.main_render_strokes_to_context(ctx, relevant);',
        expect: '只渲染一次',
    },

    // ── 笔迹渲染 ──────────────────────────────────────────────────
    {
        label: '单点笔画被当空笔画丢掉',
        file: 'modules/canvas/stroke-renderer.js',
        from: '        if (!stroke.points || stroke.points.length < 1) continue;',
        to: '        if (!stroke.points || stroke.points.length < 2) continue;',
        expect: '每笔恰好渲染一次',
    },
    {
        label: '每笔 Path2D 配额失效（病态笔画全部常驻缓存）',
        file: 'modules/canvas/stroke-renderer.js',
        from: '    if (index < _RUN_PATH_KEEP_MAX) run.path = path;',
        to: '    run.path = path;',
        expect: '配额 64',
    },
    {
        label: '常量笔 Path2D 缓存失效（每帧重建）',
        file: 'modules/canvas/stroke-renderer.js',
        from: '    if (cached && cached.n === pts.length && cached.first === pts[0] && cached.last === last) {',
        to: '    if (false) {',
        expect: '常量笔 Path2D 跨帧只构造一次',
    },
];

let pass = 0, fail = 0;

for (const m of M) {
    const dst = path.join(tmpDir, 'src', m.file);
    const orig = fs.readFileSync(dst, 'utf8').replace(/\r\n/g, '\n');
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) {
        fail++;
        console.log('FAIL  [' + m.label + '] 锚点在 ' + m.file + ' 出现 ' + hits + ' 次（必须恰好 1 次）');
        continue;
    }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作变异'); continue; }
    fs.writeFileSync(dst, mutated, 'utf8');

    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: tmpDir,
            encoding: 'utf8',
            timeout: 300000,
            env: { ...process.env, VP_APP_SRC: APP },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }

    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) {
        pass++;
        console.log('PASS  ' + m.label);
    } else {
        fail++;
        console.log('FAIL  [' + m.label + '] 探针没红（预期含 “' + m.expect + '” 的 FAIL 行）');
        console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3)
            .map((l) => '        ' + l).join('\n'));
    }
    fs.writeFileSync(dst, orig, 'utf8');   // 还原（下一轮从干净副本开始）
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
