// 逐个改坏 4K 覆盖层探针的守卫，断言 tests/4k-overlay-probe.mjs 变红。
//
// 所有变异都发生在 os.tmpdir() 的隔离副本里（AGENTS.md：任何会改文件的测试
// 都不许写真源码）。探针从 VP_APP_SRC 读取被测源码，所以副本自成一体。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/4k-overlay-probe.mjs';
const CANVAS = 'src/modules/canvas';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov4k-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(CANVAS, path.join(tmpDir, CANVAS), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const APP = path.join(tmpDir, 'src');

// 每条：改哪个文件、锚点、替身、期望探针里出现哪条 FAIL。
const M = [
    // ── 清晰度守卫：分辨率、线宽、指令序列 ──
    {
        label: '覆盖层 DPR 被偷偷减半（分辨率降级）',
        file: 'overlay-manager.js',
        from: 'return res.calc_overlay_dpr(scale, { css_w, css_h });',
        to: 'return res.calc_overlay_dpr(scale, { css_w, css_h }) / 2;',
        expect: 'overlay_dpr',
    },
    {
        label: '每段都另起批（线宽序列变长）',
        file: 'batch-draw.js',
        from: 'const needsBreak = batchFirst ||',
        to: 'const needsBreak = true ||',
        expect: 'widths_A',
    },
    {
        label: 'flush 时不再同步变换（平移后仍用旧原点画）',
        file: 'batch-draw.js',
        from: 'this.overlay.sync_transform();',
        to: '',
        expect: 'paint_digest_A',
    },
    {
        label: '变宽分段阈值被改宽（run 与逐点判据不一致）',
        file: 'stroke-renderer.js',
        from: 'if (Math.abs(w - runWidth) >= 0.5) {',
        to: 'if (Math.abs(w - runWidth) >= 1.5) {',
        expect: 'widths_B_one_render',
    },
    {
        label: '每段 run 都用第一段的路径（线宽对、几何错）',
        file: 'stroke-renderer.js',
        from: 'ctx.stroke(_run_path(stroke, run, r));',
        to: 'ctx.stroke(_run_path(stroke, runs[0], 0));',
        expect: 'paint_digest_B',
    },
    // ── 快照语义：源必须包含内容、回写必须落在内容的新位置 ──
    {
        label: '忽略内容包围盒（退回整张 4K 覆盖层快照）',
        file: 'overlay-manager.js',
        from: 'const b = this._contentDevice;',
        to: 'const b = null;',
        expect: 'drawimage_px',
    },
    {
        label: '快照区域比内容还小（padding 变负 → 干脆不取快照）',
        file: 'overlay-manager.js',
        from: 'const pad = 2;',
        to: 'const pad = -60;',
        expect: '严格预算',
    },
    {
        label: '快照拷贝偏移 100px（区域算错位置）',
        file: 'overlay-manager.js',
        from: 'snapCtx.drawImage(this.canvas, snapRect.x, snapRect.y, snapRect.w, snapRect.h,',
        to: 'snapCtx.drawImage(this.canvas, snapRect.x + 100, snapRect.y, snapRect.w, snapRect.h,',
        expect: 'DPR 变更段每次快照都包含已有内容',
    },
    {
        label: 'DPR 变化后不回写快照（未提交笔迹丢失）',
        file: 'overlay-manager.js',
        from: '                this.ctx.drawImage(snapshot, 0, 0, snapRect.w, snapRect.h,\n                    snapRect.x * kx, snapRect.y * ky, snapRect.w * kx, snapRect.h * ky);',
        to: '',
        expect: '每次快照都有且只有一次回写',
    },
    {
        label: '预算装不下也照样取快照（第二块整覆盖层并存）',
        file: 'overlay-manager.js',
        from: '                if (newPixelW * newPixelH + needW * needH <= budget) {',
        to: '                if (true) {',
        expect: '严格预算',
    },
    {
        label: '快照回写关掉图像平滑（靠降质量省成本）',
        file: 'overlay-manager.js',
        from: 'this.ctx.imageSmoothingEnabled = true;',
        to: 'this.ctx.imageSmoothingEnabled = false;',
        expect: 'smoothing_for_restore',
    },
    // ── 成本：空闲短路、内容通知、缓存 ──
    {
        label: '空闲覆盖层不再短路（重复收尾白清一整屏 4K）',
        file: 'overlay-manager.js',
        from: 'if (this._idleHidden) return;',
        to: '',
        expect: 'clear_px',
    },
    {
        label: 'flush 不再通知内容包围盒（快照永远整张）',
        file: 'batch-draw.js',
        from: 'this.overlay.note_content_bounds(this._dirtyBoundsCanvas);',
        to: '',
        expect: 'drawimage_px',
    },
    {
        label: '每段 run 的 Path2D 不再命中缓存（每次重建路径）',
        file: 'stroke-renderer.js',
        from: 'if (run.path) return run.path;',
        to: '',
        expect: 'path2d',
    },
    {
        label: '分段缓存整体失效（每块瓦片都重新分段）',
        file: 'stroke-renderer.js',
        from: 'const cached = _runSegCache.get(stroke);',
        to: 'const cached = null;',
        expect: 'seg_points',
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
