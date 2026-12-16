// 逐个改坏「缩放时笔迹重绘」的优化守卫，断言 overlay-zoom-probe.mjs 变红。
//
// 所有变异都发生在 os.tmpdir() 的隔离副本里（AGENTS.md：任何会改文件的测试
// 都不许写真源码）。探针从 VP_APP_SRC 读取被测源码，所以副本自成一体。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/overlay-zoom-probe.mjs';
const CANVAS = 'src/modules/canvas';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovp-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(CANVAS, path.join(tmpDir, CANVAS), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const APP = path.join(tmpDir, 'src');

// 每条：改哪个文件、锚点、替身、期望探针里出现哪条 FAIL。
const M = [
    {
        label: '分段缓存整体失效（每块瓦片都重新分段）',
        file: 'stroke-renderer.js',
        from: 'const cached = _runSegCache.get(stroke);',
        to: 'const cached = null;',
        expect: 'seg_points',
    },
    {
        label: '缓存判据漏掉几何代次（原地改写后沿用旧分段）',
        file: 'stroke-renderer.js',
        from: 'cached.version === version && ',
        to: '',
        expect: '几何代次变化后必须重新分段',
    },
    {
        label: '缓存判据漏掉点数组长度',
        file: 'stroke-renderer.js',
        from: 'cached.version === version && cached.n === pts.length &&',
        to: 'cached.version === version &&',
        expect: '点数组变长后必须重新分段',
    },
    {
        label: '缓存判据漏掉首点标识',
        file: 'stroke-renderer.js',
        from: 'cached.first === pts[0] && cached.last === last &&',
        to: 'cached.last === last &&',
        expect: '首点对象被替换后必须重新分段',
    },
    {
        label: '缓存判据漏掉末点标识',
        file: 'stroke-renderer.js',
        from: 'cached.last === last &&',
        to: '',
        expect: '末点对象被替换后必须重新分段',
    },
    {
        label: '缓存判据漏掉宽度数组标识',
        file: 'stroke-renderer.js',
        from: 'cached.sw === stroke.storedWidths && ',
        to: '',
        expect: '宽度数组被替换后必须重新分段',
    },
    {
        label: '分段阈值被改宽（run 与逐点判据不一致）',
        file: 'stroke-renderer.js',
        from: 'if (Math.abs(w - runWidth) >= 0.5) {',
        to: 'if (Math.abs(w - runWidth) >= 1.5) {',
        expect: '分段结果与逐点判据一致',
    },
    {
        label: '每段 Path2D 不再命中（每次都重建路径）',
        file: 'stroke-renderer.js',
        from: 'if (run.path) return run.path;',
        to: '',
        expect: 'path2d',
    },
    {
        label: '清除后连覆盖层自身矩形也失效（丢掉变换缓存）',
        file: 'overlay-manager.js',
        from: '            this._anchorOrigin = null;\n            this._anchorScale = 0;',
        to: '            this.invalidate_transform();',
        expect: 'self_rect_reads',
    },
    {
        label: '清除后不失效锚点（平移后沿用旧原点）',
        file: 'overlay-manager.js',
        from: '            this._anchorOrigin = null;\n            this._anchorScale = 0;',
        to: '',
        expect: '平移后矩阵已用新锚点',
    },
    {
        label: '空闲覆盖层不再短路（重复收尾白清一整屏）',
        file: 'overlay-manager.js',
        from: '        if (this._idleHidden) return;',
        to: '',
        // 汇总 clear_px 预算看不到这一次小区域重复清除（脏区很小），
        // 但 D 段的显式断言直接钉住「已空的覆盖层再清一次必须是零次」。
        expect: '空闲重复清除：新路径零次',
    },
    {
        label: '收尾时又同步一次变换（把空闲隐藏解开后再清）',
        file: 'batch-draw.js',
        from: '        this.batch_draw_handle_flush();\n\n        // 这里曾经再 sync_transform',
        to: '        this.batch_draw_handle_flush();\n        this.overlay.sync_transform();\n\n        // 这里曾经再 sync_transform',
        // 上一次 clear 已失效锚点，多出的 sync_transform 必然重读一次锚点页
        // 矩形（强制布局）→ page_rect_reads 从 114 涨到 150（预算 120）。
        expect: 'page_rect_reads',
    },
];

let pass = 0, fail = 0;

for (const m of M) {
    const dst = path.join(tmpDir, CANVAS, m.file);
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
            timeout: 180000,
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
