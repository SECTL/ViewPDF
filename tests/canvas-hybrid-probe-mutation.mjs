/**
 * canvas-hybrid-probe-mutation.mjs —— 逐条变异 canvas-hybrid-probe 的不变式，
 * 断言探针确实变红（且红在预期的那条守卫上）。
 *
 * 规矩（AGENTS.md「变异测试的副作用」）：绝不在仓库源码上写。
 * 把探针需要的 src 子树与探针本身复制到 os.tmpdir() 的隔离目录，
 * mutate / run / restore 全在那边发生。
 *
 * 用法：node tests/canvas-hybrid-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const HARNESS = 'tests/canvas-hybrid-probe.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'canvas-hybrid-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'canvas'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'pdf', 'hybrid'), { recursive: true });
for (const dir of [['src', 'modules', 'canvas'], ['src', 'modules', 'pdf', 'hybrid']]) {
    const srcDir = path.join(ROOT, ...dir);
    const dstDir = path.join(tmpDir, ...dir);
    for (const f of fs.readdirSync(srcDir)) {
        if (f.endsWith('.js')) fs.copyFileSync(path.join(srcDir, f), path.join(dstDir, f));
    }
}
fs.copyFileSync(path.join(ROOT, HARNESS), path.join(tmpDir, HARNESS));

const M = [
    // ── OverlayManager ──────────────────────────────────────────────────
    {
        label: '同尺寸 resize 不再提前返回（每次白清空并重分配）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '        if (unchanged) return false;      // 无变化：resize 只会白清空一次',
        to: '        if (false) return false;',
        expect: 'overlay same-size resize',
    },
    {
        label: 'DPR 变化回写不按缩放比映射（内容被画到错误位置）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '                const kx = this.canvas.width / oldPixelW;',
        to: '                const kx = 1;',
        expect: '内容按缩放比无损保持',
    },
    {
        label: 'flush 的 sync 提前解除缩放期强制隐藏',
        file: 'src/modules/canvas/overlay-manager.js',
        from: "        if (!this._forcedHidden) this.canvas.style.visibility = '';",
        to: "        this.canvas.style.visibility = '';",
        expect: 'overlay hide() 后 flush',
    },
    {
        label: '锚点矩形缓存不看缩放（缩放后仍用旧原点）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '            if (!this._anchorOrigin || this._anchorScale !== scale) {',
        to: '            if (!this._anchorOrigin) {',
        expect: '缩放变化必须重读矩形',
    },
    {
        label: '局部清除不钳制到脏区（误清脏区外内容）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '                        (clampW + 2) / s, (clampH + 2) / s);',
        to: '                        (clampW + 2000) / s, (clampH + 2000) / s);',
        expect: '脏区外像素保留',
    },
    {
        label: '快照区域边距反向收缩（内容在快照外丢失）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '        const pad = 2;',
        to: '        const pad = -1000;',
        expect: 'overlay DPR 变化（内容区快照）',
    },
    {
        label: '空闲重复清除不再短路（每帧一次全视口 clear）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '        if (this._idleHidden) return;',
        to: '        if (false) return;',
        expect: 'overlay 空闲重复 clear',
    },
    {
        label: '内容包围盒折算忽略变换（快照只覆盖错误区域）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '        const s = this._deviceScale;\n        const x0 = b.x * s + this._deviceOx;',
        to: '        const s = 1;\n        const x0 = b.x * s + this._deviceOx;',
        expect: 'overlay DPR 变化（内容区快照）',
    },
    {
        label: '快照 scratch 永不归还（主画布占满预算仍留着第二张整屏画布）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '            if (this.canvas.width * this.canvas.height + scratchPx > budget) {',
        to: '            if (false) {',
        expect: '快照 scratch 已归还',
    },
    {
        label: '展示尺寸不做健壮化（NaN 写进 canvas 尺寸）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '        if (!Number.isFinite(n) || n <= 0) return 1;',
        to: '        return n;',
        expect: '视口被钳到有限正数',
    },

    // ── ResolutionController ───────────────────────────────────────────
    {
        label: '覆盖层像素预算被关掉（8K 分配 2x = 530MB）',
        file: 'src/modules/canvas/resolution-controller.js',
        from: '        return this.MAX_OVERLAY_PIXELS * this.device_pixel_factor();',
        to: '        return Infinity;',
        expect: '8K 预算严格',
    },
    {
        label: '单边物理上限被当成无限（分配黑画布）',
        file: 'src/modules/canvas/resolution-controller.js',
        from: '        this.MAX_CANVAS_SIDE = 16384;',
        to: '        this.MAX_CANVAS_SIDE = 1e9;',
        expect: '超高视口受单边物理上限约束',
    },
    {
        label: '基准 DPR 自愈只返回不写回（派生值停旧密度）',
        file: 'src/modules/canvas/resolution-controller.js',
        from: '        if (cfg.baseDpr === display) return display;',
        to: '        return display;',
        expect: '自愈后 baseDpr 已回写',
    },
    {
        label: '上下文注册不去重（同一对象重复刷新）',
        file: 'src/modules/canvas/resolution-controller.js',
        from: '        if (ctx) this._contexts.add(ctx);',
        to: '        if (ctx) this._contexts.add({ id: ctx.id, get_scale: ctx.get_scale, on_dpr_change: ctx.on_dpr_change });',
        expect: '重复注册只刷新一次',
    },
    {
        label: '一个上下文抛错中断整轮刷新',
        file: 'src/modules/canvas/resolution-controller.js',
        from: "                console.error('[ResolutionController] 上下文 DPR 刷新失败:', e);",
        to: "                console.error('[ResolutionController] 上下文 DPR 刷新失败:', e); return;",
        expect: '抛错不阻断其余上下文',
    },
    {
        label: '相邻页不再封顶 2x',
        file: 'src/modules/canvas/resolution-controller.js',
        from: '                return Math.min(dpr, 2);',
        to: '                return dpr;',
        expect: 'neighbor 封顶 2',
    },
    {
        label: '内存压力降级被跳过',
        file: 'src/modules/canvas/resolution-controller.js',
        from: '        if (opts.memoryGuard && this.is_memory_pressured()) return 1;',
        to: '        if (false) return 1;',
        expect: 'RC 内存压力',
    },
    {
        label: 'update_settings 把派生缓存 baseDpr 当设置项',
        file: 'src/modules/canvas/resolution-controller.js',
        from: "            'overlayDpr', 'dprLimit'",
        to: "            'overlayDpr', 'dprLimit', 'baseDpr'",
        expect: '返回实际变化的键',
    },

    // ── batch-draw ─────────────────────────────────────────────────────
    {
        label: '擦除命中的瓦片 padding 只用半个笔宽',
        file: 'src/modules/canvas/batch-draw.js',
        from: '                            info.rect, halfWidth * Math.SQRT2)) continue;',
        to: '                            info.rect, halfWidth * 0.5)) continue;',
        expect: '几何触到的每块瓦片',
    },
    {
        label: '擦除段下标多算一格（回放到错误坐标）',
        file: 'src/modules/canvas/batch-draw.js',
        from: '                    const segIndex = eraseSegments.length / 5;',
        to: '                    const segIndex = eraseSegments.length / 5 + 1;',
        expect: '段坐标按段下标正确回放',
    },
    {
        label: '命令池不再缩容（长笔画后数组无限增长）',
        file: 'src/modules/canvas/batch-draw.js',
        from: '        if (this.pendingCommands.length > 256) {',
        to: '        if (false) {',
        expect: '一场长笔画后数组有界',
    },

    // ── stroke-renderer ────────────────────────────────────────────────
    {
        label: '常量笔 Path2D 缓存只看长度（首点被换仍用旧路径）',
        file: 'src/modules/canvas/stroke-renderer.js',
        from: '    if (cached && cached.n === pts.length && cached.first === pts[0] && cached.last === last) {',
        to: '    if (cached && cached.n === pts.length) {',
        expect: '首点对象被替换后重建',
    },
    {
        label: 'run 分段缓存不比对宽度数组标识',
        file: 'src/modules/canvas/stroke-renderer.js',
        from: '        cached.sw === stroke.storedWidths && cached.vw === stroke.variableWidths &&',
        to: '        cached.vw === stroke.variableWidths &&',
        expect: '宽度数组被替换后重分段',
    },
    {
        label: '宽度优先级反转（variableWidths 盖过 storedWidths）',
        file: 'src/modules/canvas/stroke-renderer.js',
        from: '    if (hasStoredWidths && stroke.storedWidths[i] !== undefined) {',
        to: '    if (false) {',
        expect: '宽度优先级',
    },
    {
        label: '单点笔画被丢弃（历史 bug：点了看不见）',
        file: 'src/modules/canvas/stroke-renderer.js',
        from: '        if (!stroke.points || stroke.points.length < 1) continue;',
        to: '        if (!stroke.points || stroke.points.length < 2) continue;',
        expect: '单点笔画：提交一次 stroke',
    },
    {
        label: '擦除结束后不恢复 source-over',
        file: 'src/modules/canvas/stroke-renderer.js',
        from: "    updateContextState(ctx, {\n        globalCompositeOperation: 'source-over',\n        lineCap: 'round',\n        lineJoin: 'round'\n    });",
        to: "    updateContextState(ctx, {\n        globalCompositeOperation: 'destination-out',\n        lineCap: 'round',\n        lineJoin: 'round'\n    });",
        expect: '擦除后恢复 source-over',
    },

    // ── pen-tessellator ────────────────────────────────────────────────
    {
        label: 'run 交界不共用采样点（出现缺口）',
        file: 'src/modules/canvas/pen_tessellator.js',
        from: '                push_run(start, k - 1, batchWidth);\n                start = k - 1;',
        to: '                push_run(start, k - 1, batchWidth);\n                start = k;',
        expect: 'run 交界处连续',
    },
    {
        label: '缓存配额满后不再重置（后半程永远走冷路径）',
        file: 'src/modules/canvas/pen_tessellator.js',
        from: '            if (this._cachedRunCount + runs.length > this._MAX_CACHED_RUNS) {\n                this.reset_runs_cache();\n            }',
        to: '            if (false) {\n                this.reset_runs_cache();\n            }',
        expect: '配额满后重置为新条目数',
    },
    {
        label: '采样缓冲少一个收尾点（末段被截断）',
        file: 'src/modules/canvas/pen_tessellator.js',
        from: '        const data = new Float32Array((len * SUBDIVS + 5) * 3);',
        to: '        const data = new Float32Array((len * SUBDIVS + 4) * 3);',
        expect: '采样点数',
    },

    // ── hybrid pipeline ────────────────────────────────────────────────
    {
        label: '关闭开关时只回收已提交层（在途容器常驻）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        if (!page_data?.__hybrid && !page_data?.__hybrid_pending) return;',
        to: '        if (!page_data?.__hybrid) return;',
        expect: '在途构建的容器立即回收',
    },
    {
        label: 'alive 不检查开关（关闭后仍提交在途构建）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            const alive = () => page_data.__hybrid_pending === token &&\n                d.enabled() && d.is_open() && d.page_element(page_data) === el;',
        to: '            const alive = () => page_data.__hybrid_pending === token &&\n                d.is_open() && d.page_element(page_data) === el;',
        expect: '无人再 render：在途构建不提交',
    },
    {
        label: '几何单边上限差一（恰在 16384 被拒）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '    if (w > MAX_TEXT_LAYER_PX || h > MAX_TEXT_LAYER_PX) return false;',
        to: '    if (w >= MAX_TEXT_LAYER_PX || h >= MAX_TEXT_LAYER_PX) return false;',
        expect: '单边恰为 16384 允许',
    },
    {
        label: '文本项上限差一（恰 4000 被拒）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            if (items.length > limit || chars > MAX_TEXT_CHARS) {',
        to: '            if (items.length >= limit || chars > MAX_TEXT_CHARS) {',
        expect: '恰 4000 允许',
    },
    {
        label: 'release 不同步回收在途容器',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        if (pending) this._cleanup(pending.container, pending.layer);',
        to: '        if (false) this._cleanup(pending.container, pending.layer);',
        expect: '同步摘掉在途构建容器',
    },

    // ── tile-renderer ──────────────────────────────────────────────────
    {
        label: 'resize_grid 不保留同矩形块（整网格重光栅化）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '                    if (sameRect) {',
        to: '                    if (false) {',
        expect: '同矩形块不重写画布尺寸',
    },
    {
        label: 'invalidate_base_cache 不失效版本早退（底图再也不重建）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        this._baseCacheLoadId = -1;\n        this._baseCacheDpr = -1;\n        this._baseCacheNear = null;',
        to: '',
        expect: 'invalidate 后即使 loadId 不变',
    },
    {
        label: '底图缓存不比对块 dpr（底图被静默拉伸）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        if (entry && entry.dpr === dpr && entry.loadId === loadId) return entry;',
        to: '        if (entry && entry.loadId === loadId) return entry;',
        expect: '块 dpr 变化时按块补建',
    },
    {
        label: '快照池淘汰时不释放 backing store',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '            const old = this._snapshotPool.shift();\n            old.width = 0;\n            old.height = 0;',
        to: '            const old = this._snapshotPool.shift();',
        expect: '快照池：被淘汰的画布',
    },
    {
        label: '离屏池淘汰时不释放 backing store',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '            const old = this._offscreen_pool.shift();\n            old.width = 0;\n            old.height = 0;',
        to: '            const old = this._offscreen_pool.shift();',
        expect: '离屏池：被淘汰的画布',
    },
    {
        label: 'init_tiles 不复位销毁闩锁（重建后再也不升分辨率）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        // 表现为「重建之后瓦片再也不升分辨率」。\n        this._destroyed = false;',
        to: '        // 表现为「重建之后瓦片再也不升分辨率」。',
        expect: '复位销毁闩锁',
    },
    {
        label: '交互期不冻结 DPR 重建',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        if (!force && rc && rc.is_interacting) {',
        to: '        if (false) {',
        expect: '交互期：不排 rAF 重建',
    },
    {
        label: 'add_stroke 的命中 padding 不看实际笔宽',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        for (const widths of [stroke.storedWidths, stroke.variableWidths]) {',
        to: '        for (const widths of []) {',
        expect: '按实际最大笔宽命中相邻瓦片（1_0）',
    },
    {
        label: 'destroy 不放掉四叉树（清空重画后旧笔画复活）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        this._quadtree = null;\n        this._builtStrokeVersion = -1;\n        this._strokeIndex = null;\n        this._strokeIndexVersion = -1;\n        this.dirty.clear();',
        to: '        this._builtStrokeVersion = -1;\n        this._strokeIndex = null;\n        this._strokeIndexVersion = -1;\n        this.dirty.clear();',
        expect: '清空重画后旧笔画不复活',
    },
    {
        label: '瓦片分配不做物理上限钳制（异常倍率 → 黑画布）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: "        const safe = this._safe_tile_dpr(rect, dpr);\n        const canvas = document.createElement('canvas');",
        to: "        const safe = dpr;\n        const canvas = document.createElement('canvas');",
        expect: '异常倍率被物理上限钳制',
    },
    {
        label: '硬预算不回收底图缓存（纯缓存占着不放）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: 'for (const key of [...this._baseCaches.keys()]) {\n                if (this.estimate_bytes() <= cap) break;\n                this._drop_base_cache(key);\n            }',
        to: 'for (const key of []) {\n                if (this.estimate_bytes() <= cap) break;\n                this._drop_base_cache(key);\n            }',
        expect: '超预算先丢底图缓存',
    },
    {
        label: 'estimate_bytes 返回常数 0（宿主预算永远不触发）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        bytes += this._inflightSnapshotBytes + this._inflightOffscreenBytes;\n        return bytes;',
        to: '        bytes += this._inflightSnapshotBytes + this._inflightOffscreenBytes;\n        return 0;',
        expect: 'estimate_bytes = 实际保留画布之和',
    },
    {
        label: '底图缓存不按近期集合裁剪（投机块常驻）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '            for (const key of [...this._baseCaches.keys()]) {\n                if (!near.has(key)) this._drop_base_cache(key);\n            }',
        to: '            for (const key of []) {\n                if (!near.has(key)) this._drop_base_cache(key);\n            }',
        expect: '投机块已丢弃',
    },
    {
        label: '空闲时离屏画布仍留在池里（投机保留）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        if (!rebuilding) this._clear_canvas_pool(this._offscreen_pool);',
        to: '        if (false) this._clear_canvas_pool(this._offscreen_pool);',
        expect: '空闲时离屏画布当场归还',
    },

    // ── context-state ─────────────────────────────────────────────────
    {
        label: '样式缓存忽略代次（复位后不重写）',
        file: 'src/modules/canvas/context-state.js',
        from: '    if (!state || state.generation !== _generation) {',
        to: '    if (!state) {',
        expect: '代次复位后重写',
    },
    {
        label: '部分属性更新把未提及的键写成 undefined',
        file: 'src/modules/canvas/context-state.js',
        from: '        if (!(key in props)) continue;',
        to: '        if (false) continue;',
        expect: '未提及的键不被写坏',
    },
];

function run_probe() {
    try {
        const out = execFileSync(process.execPath, [HARNESS], {
            cwd: tmpDir,
            encoding: 'utf8',
            timeout: 120000,
            env: { ...process.env, VP_APP_SRC: path.join(tmpDir, 'src') },
        });
        return out;
    } catch (e) {
        return (e.stdout || '') + (e.stderr || '');
    }
}

let pass = 0, fail = 0;

// 0. 未变异的副本必须全绿（否则变异“抓到”的可能只是环境问题）
{
    const out = run_probe();
    if (out.split('\n').some((l) => l.startsWith('FAIL'))) {
        fail++;
        console.log('FAIL  [基线] 未变异副本就红了');
        console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3).map((l) => '        ' + l).join('\n'));
    } else {
        pass++;
        console.log('PASS  [基线] 未变异副本全绿');
    }
}

for (const m of M) {
    const abs = path.join(tmpDir, m.file);
    const orig = fs.readFileSync(abs, 'utf8');
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) {
        fail++;
        console.log(`FAIL  [${m.label}] 锚点在 ${m.file} 出现 ${hits} 次（必须恰好 1 次）`);
        continue;
    }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) { fail++; console.log(`FAIL  [${m.label}] 空操作变异`); continue; }
    fs.writeFileSync(abs, mutated, 'utf8');
    let out = '';
    try {
        out = run_probe();
    } finally {
        fs.writeFileSync(abs, orig, 'utf8');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) {
        pass++;
        console.log('PASS  ' + m.label);
    } else {
        fail++;
        console.log(`FAIL  [${m.label}] 没抓到（预期 FAIL 行含「${m.expect}」）`);
        console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3).map((l) => '        ' + l).join('\n'));
    }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
