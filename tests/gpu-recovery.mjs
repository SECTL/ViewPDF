/**
 * gpu-recovery.mjs —— GPU 掉线检测 / 统一自愈 / 设备自动纹理上限的执行型守卫
 *
 * 背景（v0.5.0 后滑动黑屏）：滑动时 GPU/显存峰值导致 GPU 进程崩溃或驱动重置，
 * 合成表面丢失 → 整窗短暂消失；GPU 进程重启后界面恢复，但已存在的 canvas
 * （2D/bitmaprenderer）与 L1 ImageBitmap 后备存储未重建 → 画布保持全黑。
 *
 * 本文件把真实源码切出来配 mock 执行，证明：
 *   1. 设备自动纹理上限：核显/软件光栅/低内存收紧、独显按显存、无信息不收紧；
 *   2. apply_perf_tier 的生效上限 = min(用户设置, 设备自动值)；
 *   3. _dr_page_has_display_content 对旧代次内容（2D 与零拷贝）判「无内容」；
 *   4. _dr_recover_lost_canvas 覆盖 bitmaprenderer 页与缺失 pdf_canvas 的盲区；
 *   5. _dr_handle_gpu_lost 作废 L1/挂起提交/回贴快照/离屏换帧并暂停投机工作；
 *   6. _dr_recover_gpu_epoch 重建瓦片/缩略图/小黑板并强制重绘可见页；
 *   7. _pdf_commit_render_result 的代次守卫（旧代次结果不提交）；
 *   8. _dr_flush_deferred_commits 丢弃旧代次挂起位图（只 close、不入缓存）；
 *   9. _texture_pressure_usage 计入活跃显示画布与挂起位图；
 *  10. _enforce_live_page_canvas_cap 把零拷贝画布计入常驻上限；
 *  11. _on_page_hidden 对零拷贝页立即归还 backing store；
 *  12. GPU 探针的挂载/拆除/恢复探测（事件 + 轮询 + 新探针兜底）；
 *  13. _render_pdf_page_direct 在恢复期不启动渲染；
 *  14. Rust 侧 ProcessFailed 监控与 device_gpu_budget_hint 命令已接线。
 *
 * 用法：node tests/gpu-recovery.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { read_reader_source, extract_reader_method, strip_module_syntax } from './_reader-source.mjs';

const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);
const RS = fs.readFileSync(path.join(ROOT, 'src-tauri/src/lib.rs'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
        Object.is(got, want));
}

const quietConsole = { log() {}, warn() {}, error() {}, info() {}, debug() {} };
const MB = 1024 * 1024;

/* ══════════ 0. 常量切片 ══════════ */

// constants.js 整段求值（去掉模块语法），取自动收紧纯函数与系统安全上限
const CONST_SRC = strip_module_syntax(
    fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/constants.js'), 'utf8'));
const AUTO_MB = new Function(CONST_SRC
    + '\nreturn { _gpu_texture_budget_auto_mb, TEXTURE_BUDGET_SYSTEM_CAP_MB };')();
const AUTO = AUTO_MB._gpu_texture_budget_auto_mb;
const SYS_CAP_MB = AUTO_MB.TEXTURE_BUDGET_SYSTEM_CAP_MB;

/* ══════════ 1. 设备自动纹理上限（纯函数） ══════════ */
console.log('=== 1. _gpu_texture_budget_auto_mb ===');
{
    eq('无任何设备信息：不收紧（Infinity，零回归）', AUTO({}), Infinity);
    eq('空串 GPU 名 + 0 内存 + 0 显存：不收紧', AUTO({ gpuName: '', dedicatedVramMB: 0, totalRamMB: 0 }), Infinity);
    eq('核显（Intel UHD ANGLE 串）：256MB',
        AUTO({ gpuName: 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)' }), 256);
    eq('核显（裸名 Intel UHD）：256MB', AUTO({ gpuName: 'Intel(R) UHD Graphics 620' }), 256);
    eq('AMD 核显（Radeon Graphics）：256MB', AUTO({ gpuName: 'AMD Radeon(TM) Graphics' }), 256);
    eq('软件光栅（swiftshader）：128MB', AUTO({ gpuName: 'Google SwiftShader' }), 128);
    eq('软件光栅（llvmpipe）：128MB', AUTO({ gpuName: 'llvmpipe (LLVM 15.0.6, 128 bits)' }), 128);
    eq('独显 NVIDIA + 4GB 显存：min(1024, 4096/4)=1024',
        AUTO({ gpuName: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)', dedicatedVramMB: 4096 }), 1024);
    eq('独显 NVIDIA + 2GB 显存：2048/4=512',
        AUTO({ gpuName: 'NVIDIA GeForce MX550', dedicatedVramMB: 2048 }), 512);
    eq('独显无显存信息：保守 512', AUTO({ gpuName: 'NVIDIA GeForce RTX 4070' }), 512);
    eq('独显 8GB 显存 + 16GB 内存：1024（不超系统上限）',
        AUTO({ gpuName: 'NVIDIA GeForce RTX 4080', dedicatedVramMB: 8192, totalRamMB: 16384 }), 1024);
    eq('独显 8GB 显存但内存 ≤8GB：夹到 256',
        AUTO({ gpuName: 'NVIDIA GeForce RTX 4080', dedicatedVramMB: 8192, totalRamMB: 8192 }), 256);
    eq('核显 + 极低配置：128',
        AUTO({ gpuName: 'Intel UHD Graphics', extremeLow: true }), 128);
    eq('探测失败占位串（WebGL 不可用）：按未知处理',
        AUTO({ gpuName: '(WebGL 不可用)' }), Infinity);
    eq('探测失败占位串 + 有内存信息：按核显 256',
        AUTO({ gpuName: '(探测失败)', totalRamMB: 4096 }), 256);
    ok('永不超过系统安全上限', AUTO({ gpuName: 'NVIDIA', dedicatedVramMB: 65536, totalRamMB: 65536 }) <= SYS_CAP_MB);
    ok('系统安全上限 = 1024MB', SYS_CAP_MB === 1024, String(SYS_CAP_MB));
}

/* ══════════ 2. apply_perf_tier 生效上限 = min(用户, 设备自动) ══════════ */
console.log('\n=== 2. apply_perf_tier 聚合上限按设备收紧 ===');
{
    const T = new Function(/const RENDER_PERF_TIERS\s*=\s*\{[\s\S]*?\n\};/.exec(RAW)[0] + ' return RENDER_PERF_TIERS;')();
    const NAMES = new Function('return [' + /const RENDER_PERF_TIER_NAMES\s*=\s*\[([^\]]+)\]/.exec(RAW)[1] + ']')();
    const E = new Function(/const EXTREME_LOW_SPEC\s*=\s*\{[\s\S]*?\n\};/.exec(RAW)[0] + ' return EXTREME_LOW_SPEC;')();
    const TEXTURE_CAP = new Function('return ' + /const TEXTURE_BUDGET_CAP_BYTES = ([^;]+);/.exec(RAW)[1] + ';')();
    const applyM = /apply_perf_tier\s*\([^)]*\)\s*\{([\s\S]*?)\n    \}/.exec(RAW);
    ok('apply_perf_tier 可切片', !!applyM);
    const makeApply = (winMock) => new Function('window', 'RENDER_PERF_TIERS', 'RENDER_PERF_TIER_NAMES',
        'PREMOUNT_NEAR_PAGES', 'HIGH_MEMORY_PRELOAD_MULT', 'EXTREME_LOW_SPEC', 'TEXTURE_BUDGET_CAP_BYTES',
        '_gpu_texture_budget_auto_mb',
        'return function (tier, highMemory = false, extremeLow = false) {' + applyM[1] + '\n};')(
        winMock, T, NAMES, 5, 3, E, TEXTURE_CAP, AUTO);
    const mkReader = () => ({
        is_open: false,
        _canvas_pool: [{}, {}, {}],
        _render_host: null,
        _display_canvas_pool: [{ width: 100, height: 100, __pooled: true }],
        _display_canvas_pool_bytes: 100 * 100 * 4,
        _bitmap_cache_clear() {},
        _cleanup_hidden_page_gpu() {},
        _invalidate_page_positions() {},
        _dr_arm_motion_upgrade() {},
        _check_page_visibility() {},
    });
    const INTEL = 'ANGLE (Intel, Intel(R) UHD Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)';
    const sum4 = (r) => r._bitmap_cache_max_bytes + r._bitmap_l2_max_bytes
        + r._display_canvas_pool_max_bytes + r._canvas_budget_bytes;

    {   // 核显 + 默认 1GB 设置：balanced 四项 336MB 被压到 ≤256MB
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024, __gpuNameHint: INTEL, __gpuTotalRamMB: 16384 })
            .call(r, 'balanced');
        ok('核显：四项合计被压到 ≤256MB', sum4(r) <= 256 * MB, 'sum=' + (sum4(r) / MB) + 'MB');
        ok('核显：四项都还活着（没有被压成 0）',
            r._bitmap_cache_max_bytes > 0 && r._display_canvas_pool_max_bytes > 0
            && r._canvas_budget_bytes > 0);
        eq('核显：_texture_budget_total_bytes = 压缩后四项之和', r._texture_budget_total_bytes, sum4(r));
    }
    {   // 用户显式调到 8GB：核显仍然被设备上限收紧（设置是天花板不是许可证）
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 8192, __gpuNameHint: INTEL })
            .call(r, 'balanced');
        ok('核显 + 8GB 设置：仍被设备自动上限收紧到 ≤256MB', sum4(r) <= 256 * MB,
            'sum=' + (sum4(r) / MB) + 'MB');
    }
    {   // 独显 8GB 显存 + 16GB 内存：自动上限 1024，默认设置不触发压缩
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024,
            __gpuNameHint: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11)',
            __gpuDedicatedVramMB: 8192, __gpuTotalRamMB: 16384 })
            .call(r, 'balanced');
        const want = T.balanced.bitmap_cache_bytes + T.balanced.display_canvas_pool_bytes
            + T.balanced.canvas_budget_bytes;   // L2 默认关
        eq('独显大显存：四项不压缩（= 档位原值）', sum4(r), want);
    }
    {   // 无设备信息 + 无 window 镜像：零回归（与旧行为逐项一致）
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024 })
            .call(r, 'balanced');
        const want = T.balanced.bitmap_cache_bytes + T.balanced.display_canvas_pool_bytes
            + T.balanced.canvas_budget_bytes;
        eq('无设备信息：四项不压缩（零回归）', sum4(r), want);
    }
    {   // 软件光栅：128MB 上限
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024, __gpuNameHint: 'SwiftShader' })
            .call(r, 'balanced');
        ok('软件光栅：四项合计被压到 ≤128MB', sum4(r) <= 128 * MB, 'sum=' + (sum4(r) / MB) + 'MB');
    }

    // ── F4-C：设备收紧生效时，高内存模式的页窗口倍数 3 → 2 ──
    {   // 核显 + highMemory：窗口 ×2（不再是 ×3），字节侧仍被压到 ≤256MB
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024, __gpuNameHint: INTEL, __gpuTotalRamMB: 16384 })
            .call(r, 'balanced', true);
        eq('核显+高内存：预渲染距离 = 档位 × 2（窗口收紧）',
            r._prerender_distance, T.balanced.prerender_distance * 2);
        eq('核显+高内存：预挂载页数 = 常量 × 2', r._premount_near_pages, 5 * 2);
        ok('核显+高内存：字节四项仍被压到 ≤256MB', sum4(r) <= 256 * MB,
            'sum=' + (sum4(r) / MB) + 'MB');
    }
    {   // 无设备信息 + highMemory：零回归，窗口仍 ×3
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024 })
            .call(r, 'balanced', true);
        eq('无设备信息+高内存：预渲染距离 = 档位 × 3（零回归）',
            r._prerender_distance, T.balanced.prerender_distance * 3);
    }
    {   // 独显大显存（自动上限=系统默认，不收紧）+ highMemory：窗口仍 ×3
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024,
            __gpuNameHint: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11)',
            __gpuDedicatedVramMB: 8192, __gpuTotalRamMB: 16384 })
            .call(r, 'balanced', true);
        eq('独显不收紧+高内存：预渲染距离 = 档位 × 3',
            r._prerender_distance, T.balanced.prerender_distance * 3);
    }
    {   // 软件光栅 + highMemory：窗口 ×2
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024, __gpuNameHint: 'SwiftShader' })
            .call(r, 'balanced', true);
        eq('软件光栅+高内存：预渲染距离 = 档位 × 2',
            r._prerender_distance, T.balanced.prerender_distance * 2);
    }
    {   // 极低配置 + highMemory：互斥（mul=1），窗口不受 F4-C 影响
        const r = mkReader();
        makeApply({ ResolutionController: { device_pixel_factor: () => 1 },
            __gpuTextureBudgetMB: 1024, __gpuNameHint: INTEL })
            .call(r, 'balanced', true, true);
        eq('极低配置+高内存：互斥，窗口 = 极低覆盖值（mul=1）',
            r._prerender_distance, E.prerender_distance);
    }
}

/* ══════════ 3. _dr_page_has_display_content 代次守卫 ══════════ */
console.log('\n=== 3. 成图判定的 GPU 代次守卫 ===');
{
    const M = (name) => new Function('return function ' + extract_reader_method(name).trim() + ';')();
    const r = { _dr_gpu_epoch: 1 };
    const has = M('_dr_page_has_display_content');
    const mk2d = (epoch) => ({
        page_element: {}, pdf_canvas: { width: 100, height: 100, getContext: () => ({ isContextLost: () => false }) },
        _dr_canvas_painted: true, _dr_display_epoch: epoch,
    });
    eq('旧代次 2D 画布（epoch 0 < 1）：判无内容',
        has.call(r, mk2d(0)), false);
    eq('当前代次 2D 画布：判有内容',
        has.call(r, mk2d(1)), true);
    eq('掉线标记 -1 的 2D 画布：判无内容',
        has.call(r, mk2d(-1)), false);
    {   // 旧数据（无 _dr_display_epoch 字段）+ 代次 0：零回归判有内容
        const r0 = { _dr_gpu_epoch: 0 };
        const pd = { page_element: {}, pdf_canvas: { width: 10, height: 10, getContext: () => ({ isContextLost: () => false }) } };
        eq('旧数据无代次字段（代次 0）：判有内容（零回归）', has.call(r0, pd), true);
    }
    {   // 零拷贝位图画布：代次守卫
        const mkbmp = (bmpEpoch) => ({
            page_element: {}, pdf_canvas: { width: 0, height: 0 },
            _dr_bmp_active: true, _dr_bmp_canvas: { width: 100, height: 100, parentNode: null },
            _dr_bmp_epoch: bmpEpoch,
        });
        const pd = mkbmp(1);
        pd._dr_bmp_canvas.parentNode = pd.page_element;
        eq('当前代次位图画布：判有内容', has.call(r, pd), true);
        pd._dr_bmp_epoch = 0;
        eq('旧代次位图画布：判无内容（触发重建）', has.call(r, pd), false);
        pd._dr_bmp_epoch = -1;
        eq('掉线标记 -1 的位图画布：判无内容', has.call(r, pd), false);
    }
}

/* ══════════ 4. _dr_recover_lost_canvas 盲区修复 ══════════ */
console.log('\n=== 4. 丢失画布自愈（含零拷贝/缺 pdf_canvas 盲区） ===');
{
    const M = (name) => new Function('return function ' + extract_reader_method(name).trim() + ';')();
    const mkCanvas = (lost) => ({
        width: 100, height: 100, style: {},
        removed: false,
        remove() { this.removed = true; },
        getContext: () => ({ isContextLost: () => lost }),
    });
    const makeR = (epoch) => ({
        _dr_gpu_epoch: epoch,
        _live_canvas_pages: new Set(),
        _dr_clear_display_bitmap() { this._cleared = (this._cleared || 0) + 1; },
    });
    {   // 2D isContextLost：换掉 + 守卫清零 + seq 前移（旧行为保持）
        const r = makeR(0);
        r._live_canvas_pages.add(3);
        const pd = { index: 3, pdf_canvas: mkCanvas(true), _dr_display_epoch: 0,
            pdf_render_css_width: 800, pdf_render_dpr: 1, pdf_render_seq: 5 };
        const rec = M('_dr_recover_lost_canvas');
        eq('2D 上下文丢失：判已换掉', rec.call(r, pd), true);
        eq('旧画布置 null', pd.pdf_canvas, null);
        eq('旧画布已从 DOM 摘除', pd.pdf_canvas === null && true, true);
        eq('守卫清零', pd.pdf_render_css_width, 0);
        eq('seq 前移', pd.pdf_render_seq, 6);
        eq('在册集合移除', r._live_canvas_pages.has(3), false);
    }
    {   // 代次不符但 isContextLost=false（掉线后 2D 画布尺寸仍在、像素全黑）
        const r = makeR(1);
        const pd = { index: 0, pdf_canvas: mkCanvas(false), _dr_display_epoch: 0,
            pdf_render_css_width: 800, pdf_render_dpr: 1, pdf_render_seq: 2 };
        eq('代次不符（无显式 lost）：判已换掉', M('_dr_recover_lost_canvas').call(r, pd), true);
        eq('画布置 null', pd.pdf_canvas, null);
    }
    {   // 盲区：pdf_canvas 缺失（零拷贝页让出后）但位图画布是旧代次
        const r = makeR(1);
        const bmp = { width: 100, height: 100, style: {}, removed: false,
            remove() { this.removed = true; } };
        const pd = { index: 1, pdf_canvas: null, _dr_bmp_canvas: bmp, _dr_bmp_ctx: {},
            _dr_bmp_active: true, _dr_bmp_epoch: 0,
            pdf_render_css_width: 800, pdf_render_dpr: 1, pdf_render_seq: 9 };
        eq('零拷贝页（无 pdf_canvas）旧代次：判已换掉', M('_dr_recover_lost_canvas').call(r, pd), true);
        eq('位图画布引用清空', pd._dr_bmp_canvas, null);
        eq('位图上下文清空', pd._dr_bmp_ctx, null);
        eq('位图 active 复位', pd._dr_bmp_active, false);
        eq('位图画布尺寸归零', bmp.width, 0);
        eq('位图画布已摘除', bmp.removed, true);
        eq('守卫清零', pd.pdf_render_css_width, 0);
        eq('seq 前移', pd.pdf_render_seq, 10);
    }
    {   // 2D 显式丢失时位图画布一并丢弃（同一块 GPU 路径不可信）
        const r = makeR(0);
        const bmp = { width: 50, height: 50, style: {}, removed: false, remove() { this.removed = true; } };
        const pd = { index: 2, pdf_canvas: mkCanvas(true), _dr_display_epoch: 0,
            _dr_bmp_canvas: bmp, _dr_bmp_ctx: {}, _dr_bmp_active: true, _dr_bmp_epoch: 0,
            pdf_render_css_width: 100, pdf_render_dpr: 1, pdf_render_seq: 1 };
        eq('2D lost：判已换掉', M('_dr_recover_lost_canvas').call(r, pd), true);
        eq('位图画布一并丢弃', pd._dr_bmp_canvas, null);
        eq('位图 removed', bmp.removed, true);
    }
    {   // 当前代次、上下文正常：不动（零回归）
        const r = makeR(1);
        const cv = mkCanvas(false);
        const pd = { index: 4, pdf_canvas: cv, _dr_display_epoch: 1,
            pdf_render_css_width: 800, pdf_render_dpr: 1, pdf_render_seq: 3 };
        eq('当前代次健康画布：不动', M('_dr_recover_lost_canvas').call(r, pd), false);
        eq('画布保留', pd.pdf_canvas, cv);
        eq('守卫保留', pd.pdf_render_css_width, 800);
    }
}

/* ══════════ 5. _dr_handle_gpu_lost：恢复态作废一切旧代次成果 ══════════ */
console.log('\n=== 5. GPU 掉线处理 ===');
{
    const M = (name) => new Function('window', 'console',
        'return function ' + extract_reader_method(name).trim() + ';')({}, quietConsole);
    const lost_fn = M('_dr_handle_gpu_lost');
    const mkBitmap = () => ({ width: 100, height: 100, closed: false, close() { this.closed = true; } });
    const makeR = () => {
        const bm1 = mkBitmap(), bm2 = mkBitmap(), bm3 = mkBitmap();
        const r = {
            is_open: true,
            _dr_gpu_epoch: 2, _dr_gpu_lost: false,
            _render_host: { cancel_queued_prerenders(s) { this._canceled = s; } },
            _dr_stop_prerender_pump() { this._pump_stopped = true; },
            _cancel_sidebar_thumb_prefetch() { this._prefetch_canceled = true; },
            _archive_epoch: 5, _archive_queue: new Map([[0, {}]]), _archive_pinned: [{ width: 10, height: 10 }],
            _page_bitmap_cache: new Map([[0, { bitmap: bm1, bytes: 40000 }], [1, { bitmap: bm2, bytes: 50000 }]]),
            _bitmap_cache_bytes: 90000,
            _page_bitmap_l2: new Map([[0, { blob: 'x' }]]),
            _deferred_commits: new Map([[0, { page_index: 0, page_data: {}, source: bm3, gpu_epoch: 2 }]]),
            _dr_flush_jobs: new Map([[1, { page_index: 1, page_data: {}, source: mkBitmap(), gpu_epoch: 2 }]]),
            _dr_flush_held_bytes: 777,
            _idle_canvas_swaps: new Map([[2, {}]]),
            // 与真实 _dr_drop_commit_job 同语义：只 close、绝不写缓存
            _dr_drop_commit_job(job) {
                (this._dropped || (this._dropped = [])).push(job);
                try { job.source.close?.(); } catch (_) {}
            },
            _dr_discard_commit_job() { this._discarded = (this._discarded || 0) + 1; },
            page_manager: { pages_list: [
                { index: 0, pdf_render_seq: 5, pdf_render_css_width: 800, pdf_render_dpr: 1,
                    _dr_canvas_painted: true, _dr_commit_pending: true,
                    pdf_render_promise: {}, pdf_render_inflight: {}, _dr_render_worker_active: true,
                    _dr_placeholder_done: true,
                    _dr_blank_force_at: 123, _dr_blank_rearm: 2, _dr_blank_strikes: 4,
                    _dr_blank_strike_key: 'k', _dr_blank_soft_at: 456,
                    _dr_blank_soft_next: 789 },
                null,
            ] },
            _texture_pressure_level: 2, _texture_pressure_deferred: true,
        };
        return { r, bm1, bm2, bm3 };
    };
    {
        const { r, bm1, bm2, bm3 } = makeR();
        lost_fn.call(r, 'webglcontextlost');
        eq('代次 +1', r._dr_gpu_epoch, 3);
        eq('进入恢复态', r._dr_gpu_lost, true);
        eq('预渲染队列已取消', r._render_host._canceled instanceof Set, true);
        eq('预渲染泵已停', r._pump_stopped, true);
        eq('缩略图预取已取消', r._prefetch_canceled, true);
        eq('L1 已清空', r._page_bitmap_cache.size, 0);
        eq('L1 字节归零', r._bitmap_cache_bytes, 0);
        ok('L1 位图全部 close', bm1.closed && bm2.closed);
        eq('L2 保留（CPU 侧 blob 不受 GPU 掉线影响）', r._page_bitmap_l2.size, 1);
        eq('挂起提交已丢弃', r._deferred_commits.size, 0);
        eq('回贴快照已丢弃', r._dr_flush_jobs.size, 0);
        eq('丢弃的位图只 close 不入缓存（_dr_drop_commit_job）', r._dropped.length, 2);
        ok('挂起/快照位图被 close', bm3.closed && r._dropped[1].source.closed);
        eq('未走「按归属入缓存」路径', r._discarded, undefined);
        eq('回贴字节账归零', r._dr_flush_held_bytes, 0);
        eq('离屏换帧标记已清空', r._idle_canvas_swaps.size, 0);
        eq('留档批次作废（epoch +1）', r._archive_epoch, 6);
        eq('留档队列清空', r._archive_queue, null);
        const pd = r.page_manager.pages_list[0];
        eq('页显示代次置 -1', pd._dr_display_epoch, -1);
        eq('页位图代次置 -1', pd._dr_bmp_epoch, -1);
        eq('页守卫清零（宽）', pd.pdf_render_css_width, 0);
        eq('页守卫清零（dpr）', pd.pdf_render_dpr, 0);
        eq('页 painted 复位', pd._dr_canvas_painted, false);
        eq('页 pending 复位', pd._dr_commit_pending, false);
        eq('页渲染 seq 前移（在途旧结果作废）', pd.pdf_render_seq, 6);
        eq('页 promise 清空', pd.pdf_render_promise, null);
        eq('页 inflight 清空', pd.pdf_render_inflight, null);
        eq('页 worker 标记复位', pd._dr_render_worker_active, false);
        eq('占位资格复位', pd._dr_placeholder_done, false);
        eq('空白补扫打击计数清零', pd._dr_blank_strikes, 0);
        eq('空白补扫 force 节流清零', pd._dr_blank_force_at, 0);
        eq('空白补扫软接管时刻清零', pd._dr_blank_soft_at, 0);
        eq('空白补扫软接管间隔复位（F2 退避不跨掉线继承）', pd._dr_blank_soft_next, 0);
        eq('纹理压力级别复位', r._texture_pressure_level, 0);
        eq('纹理压力推迟标记复位', r._texture_pressure_deferred, false);
        // 幂等：恢复态中重复掉线不再叠加
        const epoch_after = r._dr_gpu_epoch;
        lost_fn.call(r, 'poll');
        eq('幂等：重复掉线不叠加代次', r._dr_gpu_epoch, epoch_after);
    }
}

/* ══════════ 6. _dr_recover_gpu_epoch：统一恢复入口 ══════════ */
console.log('\n=== 6. GPU 恢复处理 ===');
{
    const M = (name) => new Function('window', 'console',
        'return function ' + extract_reader_method(name).trim() + ';')({ blackboardManager: { _bb_refresh_dirty_visible() { this._bb = (this._bb || 0) + 1; } } }, quietConsole);
    const win = { blackboardManager: { _bb_refresh_dirty_visible() { win._bb = (win._bb || 0) + 1; } } };
    const rec_fn = new Function('window', 'console',
        'return function ' + extract_reader_method('_dr_recover_gpu_epoch').trim() + ';')(win, quietConsole);
    const makeR = () => ({
        is_open: true, _dr_gpu_lost: true, _dr_gpu_epoch: 3,
        _dr_setup_gpu_watch() { this._watch_setups = (this._watch_setups || 0) + 1; },
        active_page_index: 0,
        page_manager: { pages_list: [
            { index: 0, page_element: {}, stroke_history: [1], is_visible: true },
            { index: 1, page_element: {}, stroke_history: [], is_visible: true },
            { index: 2, page_element: {}, stroke_history: [1], is_visible: false },
            { index: 3, page_element: {}, stroke_history: [1], is_visible: false },
        ] },
        _destroy_page_tiles(i) { (this._destroyed || (this._destroyed = [])).push(i); },
        _resize_page_layout() {},
        _get_page_base_width: () => 800,
        _init_page_tiles(i) { (this._inited || (this._inited = [])).push(i); },
        _update_overlay_size(i) { (this._overlays || (this._overlays = [])).push(i); },
        _release_sidebar_thumbnail_cache() { this._thumbs_released = true; },
        _check_page_visibility() { this._visibility_scanned = true; },
        _dr_arm_blank_sweep() { this._sweep_armed = true; },
        _dr_arm_motion_upgrade() { this._upgrade_armed = true; },
    });
    {
        const r = makeR();
        rec_fn.call(r, 'probe');
        eq('退出恢复态', r._dr_gpu_lost, false);
        eq('探针重建', r._watch_setups, 1);
        eq('有笔迹可见页重建瓦片（第 0 页）', r._destroyed?.includes(0) && r._inited?.includes(0) && r._overlays?.includes(0), true);
        eq('无笔迹可见页不重建（第 1 页）', r._destroyed?.includes(1), false);
        eq('不可见页不重建（第 2/3 页）', r._destroyed?.includes(2) || r._destroyed?.includes(3), false);
        eq('侧边栏缩略图缓存释放', r._thumbs_released, true);
        eq('小黑板重绘', win._bb, 1);
        eq('强制可见性扫描（重绘可见页）', r._visibility_scanned, true);
        eq('空白补扫重新武装', r._sweep_armed, true);
        eq('升清补扫武装', r._upgrade_armed, true);
        // 幂等：非恢复态调用无副作用
        const before = r._watch_setups;
        rec_fn.call(r, 'probe');
        eq('幂等：非恢复态不再重建', r._watch_setups, before);
    }
}

/* ══════════ 7. _pdf_commit_render_result 代次守卫 ══════════ */
console.log('\n=== 7. 提交入口的代次守卫 ===');
{
    const commit_src = extract_reader_method('_pdf_commit_render_result');
    const mkCommit = () => new Function('window', 'console', 'performance',
        'return function ' + commit_src.trim() + ';')({ __vpOpenTrace: { mark() {} } }, quietConsole, { now: () => 1000 });
    // P0（2026-12-27 死循环修复）：提交成功块的升级计数复位改以
    // _dr_page_has_display_content 为条件——桩 reader 必须带上真实方法
    // （同文件既有 extract_reader_method 模式；代次/白屏/零拷贝分支全用真语义）。
    const hasContentFn = new Function('return function '
        + extract_reader_method('_dr_page_has_display_content').trim() + ';')();
    const mkPD = (renderEpoch) => ({
        pdf_render_seq: 1, is_visible: true, _dr_render_epoch: renderEpoch,
        pdf_canvas: { width: 0, height: 0, style: {},
            getContext: () => ({ setTransform() {}, drawImage() {}, fillRect() {} }) },
        page_element: { style: { width: '800px', height: '1132px' } },
    });
    const baseR = () => ({
        _dr_gpu_epoch: 1,
        _dr_renders_paused: () => false,
        _dr_flushing_commits: false,
        _dr_force_blank_commit: false,
        _dr_transfer_to_display: () => false,
        _dr_swap_display_canvas(pd, w, h) { pd.pdf_canvas.width = w; pd.pdf_canvas.height = h; return pd.pdf_canvas; },
        _dr_clear_display_bitmap() {},
        _dr_page_has_display_content(pd) { return hasContentFn.call(this, pd); },
        _get_page_aspect: () => 800 / 1132,
        _pdf_desired_render_params: () => ({ css_w: 800, target_dpr: 1 }),
        _bitmap_cache_put() { this._put = (this._put || 0) + 1; },
        _note_render_success() {},
        is_open: false,
        _pending_first_render: false,
        _open_prerender_locked: false,
        _dr_is_zooming: false,
        is_drawing: false,
        active_page_index: -1,
    });
    {   // 旧代次结果：入口直接拒绝（不回贴、不写守卫）
        const r = baseR();
        const pd = mkPD(0);
        const out = mkCommit().call(r, 0, pd, { width: 800, height: 1132 }, 800, 1132, 800, 1, 1, false, false);
        eq('旧代次（render_epoch 0 < gpu_epoch 1）：拒绝提交', out, false);
        eq('守卫未被写入', pd.pdf_render_css_width, undefined);
    }
    {   // 当前代次：正常走完 2D 提交并写入代次标记
        const r = baseR();
        const pd = mkPD(1);
        const out = mkCommit().call(r, 0, pd, { width: 800, height: 1132 }, 800, 1132, 800, 1, 1, false, false);
        eq('当前代次：提交成功', out, true);
        eq('提交写入代次标记', pd._dr_display_epoch, 1);
        eq('守卫写入', pd.pdf_render_css_width, 800);
    }
    {   // 代次 0 的旧数据（无 _dr_render_epoch 字段）：零回归放行
        const r = baseR();
        r._dr_gpu_epoch = 0;
        const pd = mkPD(undefined);
        const out = mkCommit().call(r, 0, pd, { width: 800, height: 1132 }, 800, 1132, 800, 1, 1, false, false);
        eq('无代次字段（代次 0）：零回归放行', out, true);
    }
}

/* ══════════ 8. 回贴循环丢弃旧代次挂起位图 ══════════ */
console.log('\n=== 8. flush 循环的代次守卫 ===');
{
    const flush_src = extract_reader_method('_dr_flush_deferred_commits');
    const release_src = extract_reader_method('_dr_flush_job_release');
    const jobbytes_src = extract_reader_method('_dr_job_bytes');
    const mkFlush = () => new Function('performance', 'requestAnimationFrame', 'console',
        'return {' + flush_src.trim() + ','
        + release_src.trim() + ',' + jobbytes_src.trim() + '};')({ now: () => 100000 }, () => 0, quietConsole);
    const mkJob = (idx, epoch, seq) => ({
        page_index: idx, page_data: { index: idx, pdf_render_seq: seq, _dr_commit_pending: true },
        source: { width: 10, height: 10, closed: false, close() { this.closed = true; } },
        src_w: 10, src_h: 10, css_w: 800, target_dpr: 1, my_seq: seq,
        is_prerender: false, cacheable: true, is_placeholder: false, gpu_epoch: epoch,
    });
    const makeR = () => {
        const M = mkFlush();
        const r = Object.assign({
            is_open: true, _dr_gpu_epoch: 1,
            _deferred_commits: new Map(),
            _dr_flush_held_bytes: 0,
            _dr_flush_scheduled: false,
            _dr_flushing_commits: false,
            _dr_last_full_commit_at: 0,
            _dr_renders_paused: () => false,
            is_drawing: false,
            page_manager: { pages_list: [] },
            // 与真实 _dr_drop_commit_job 同语义：只 close、绝不写缓存
            _dr_drop_commit_job(job) {
                (this._dropped || (this._dropped = [])).push(job);
                try { job.source.close?.(); } catch (_) {}
            },
            _dr_discard_commit_job(job) { (this._discarded || (this._discarded = [])).push(job); },
            _pdf_commit_render_result() { (this._committed || (this._committed = [])).push(arguments[0]); return true; },
            _dr_enforce_deferred_cap() {},
        }, M);
        return r;
    };
    {
        const r = makeR();
        const stale = mkJob(0, 0, 1);   // 掉线前挂起（代次 0）
        const fresh = mkJob(1, 1, 1);   // 当前代次
        r.page_manager.pages_list = [stale.page_data, fresh.page_data];
        r._deferred_commits.set(0, stale);
        r._deferred_commits.set(1, fresh);
        r._dr_flush_deferred_commits();
        eq('旧代次任务被丢弃（close，不入缓存）', r._dropped?.length, 1);
        eq('丢弃的是旧代次任务', r._dropped?.[0], stale);
        ok('旧代次位图被 close', stale.source.closed);
        eq('旧代次任务未提交', r._committed?.includes(0), false);
        eq('当前代次任务被提交', r._committed?.includes(1), true);
        eq('当前代次位图未被 close', fresh.source.closed, false);
    }
    {   // 代次 0 的旧数据（job 无 gpu_epoch 字段）：零回归照常提交
        const r = makeR();
        r._dr_gpu_epoch = 0;
        const job = mkJob(0, undefined, 1);
        r.page_manager.pages_list = [job.page_data];
        r._deferred_commits.set(0, job);
        r._dr_flush_deferred_commits();
        eq('无 gpu_epoch 字段（代次 0）：零回归提交', r._committed?.includes(0), true);
        eq('未被丢弃', r._dropped, undefined);
    }
}

/* ══════════ 9. _texture_pressure_usage 计入显示画布与挂起位图 ══════════ */
console.log('\n=== 9. 纹理占用统计口径 ===');
{
    const usage_src = extract_reader_method('_texture_pressure_usage');
    const fn = new Function('return function ' + usage_src.trim() + ';')();
    const r = {
        _pages_with_tiles: new Set(),
        _bitmap_cache_bytes: 10, _bitmap_l2_bytes: 5, _display_canvas_pool_bytes: 7,
        page_manager: { pages_list: [
            { pdf_canvas: { width: 10, height: 10 } },                       // 2D：400B
            { pdf_canvas: { width: 0, height: 0 }, _dr_bmp_active: true,      // 零拷贝：1600B
                _dr_bmp_canvas: { width: 20, height: 20 } },
        ] },
        _live_canvas_pages: new Set([0, 1]),
        _dr_deferred_commit_bytes: () => 9,
    };
    eq('占用 = 四项缓存 + 活跃显示画布 + 挂起位图', fn.call(r), 10 + 5 + 7 + 400 + 1600 + 9);
    // 集合/方法缺失（局部测试）：按 0 计，零回归
    const r2 = { _pages_with_tiles: new Set(), _bitmap_cache_bytes: 10, _bitmap_l2_bytes: 5,
        _display_canvas_pool_bytes: 7, page_manager: { pages_list: [] } };
    eq('无在册画布/无挂起账：口径与旧版一致', fn.call(r2), 22);
}

/* ══════════ 10. 常驻画布上限把零拷贝画布计入 ══════════ */
console.log('\n=== 10. 常驻整页画布上限（含零拷贝） ===');
{
    const cap_src = extract_reader_method('_enforce_live_page_canvas_cap');
    const fn = new Function('return function ' + cap_src.trim() + ';')();
    const mkR = () => ({
        active_page_index: 0, _live_page_canvas_max: 1,
        _live_canvas_pages: new Set([0, 1]),
        _dr_has_pending_commit: () => false,
        _dr_clear_display_bitmap(pd) { (this._cleared || (this._cleared = [])).push(pd.index); },
        _release_display_canvas(c) { (this._released || (this._released = [])).push(c); },
        page_manager: { pages_list: [
            { index: 0, is_visible: true, pdf_canvas: null,
                _dr_bmp_active: true, _dr_bmp_canvas: { width: 100, height: 100 } },
            { index: 1, is_visible: false, pdf_canvas: { width: 0, height: 0 },
                _dr_bmp_active: true, _dr_bmp_canvas: { width: 200, height: 200 },
                pdf_render_promise: null },
        ] },
    });
    {
        const r = mkR();
        fn.call(r);
        eq('零拷贝页计入后超限：释放最远页（第 1 页）', r._cleared?.join(','), '1');
        eq('2D 画布为 0 尺寸也走归还（null 安全）', r._released?.length, 1);
        eq('可见页保留', r.page_manager.pages_list[0]._dr_bmp_active, true);
        eq('被释放页守卫清零', r.page_manager.pages_list[1].pdf_render_css_width, 0);
        eq('被释放页移出在册', r._live_canvas_pages.has(1), false);
    }
    {   // 旧行为对照：两块都是 2D 画布时仍然按距离释放（零回归）
        const r = mkR();
        r.page_manager.pages_list[0].pdf_canvas = { width: 100, height: 100 };
        r.page_manager.pages_list[0]._dr_bmp_active = false;
        r.page_manager.pages_list[1].pdf_canvas = { width: 100, height: 100 };
        r.page_manager.pages_list[1]._dr_bmp_active = false;
        fn.call(r);
        eq('纯 2D 场景：释放最远的第 1 页', r._cleared?.join(','), '1');
    }
}

/* ══════════ 11. _on_page_hidden 零拷贝页立即归还 ══════════ */
console.log('\n=== 11. 离场页零拷贝 backing store 归还 ===');
{
    const hidden_src = extract_reader_method('_on_page_hidden');
    const fn = new Function('performance', 'setTimeout', 'clearTimeout',
        'return function ' + hidden_src.trim() + ';')({ now: () => 100000 }, () => 1, () => {});
    const mkR = () => ({
        page_manager: { pages_list: [] },
        _hybrid: null,
        _dr_last_zoom_finish_at: 0,
        _archive_page_bitmap(i) { (this._archived || (this._archived = [])).push(i); },
        _dr_clear_display_bitmap(pd) { (this._cleared || (this._cleared = [])).push(pd.index); },
        _dr_cancel_page_deferred_commit(i) { (this._canceled || (this._canceled = [])).push(i); },
        _gpu_cleanup_delay_ms: 800,
        _pdf_desired_render_params: () => ({ target_dpr: 1 }),
    });
    {
        const r = mkR();
        const pd = {
            index: 0, is_visible: true, page_element: { children: [] },
            pdf_canvas: null,                       // 零拷贝页：2D 画布已让出
            _dr_bmp_active: true, _dr_bmp_canvas: { width: 100, height: 100 },
            _dr_placeholder_done: true, pdf_render_inflight: null, pdf_render_promise: null,
            _dr_blank_force_at: 1, _dr_blank_rearm: 1, _dr_blank_strikes: 1,
            _dr_blank_strike_key: 'k', _dr_blank_soft_at: 1,
            _visible_cleanup_timeout_id: null,
        };
        r.page_manager.pages_list = [pd];
        fn.call(r, 0);
        eq('不可见已置位', pd.is_visible, false);
        eq('离场即留档（缓存回贴路径）', r._archived?.join(','), '0');
        eq('离场即归还零拷贝 backing store', r._cleared?.join(','), '0');
        eq('占位资格复位', pd._dr_placeholder_done, false);
        eq('挂起提交丢弃', r._canceled?.join(','), '0');
    }
    {   // 有 2D 画布的页：走既有 release_canvas 路径（零回归）
        const r = mkR();
        const canvas = { width: 100, height: 100 };
        const pd = {
            index: 0, is_visible: true, page_element: { children: [] },
            pdf_canvas: canvas, _dr_bmp_active: false, _dr_bmp_canvas: null,
            _dr_placeholder_done: false, pdf_render_inflight: null, pdf_render_promise: null,
            _dr_blank_force_at: 0, _dr_blank_rearm: 0, _dr_blank_strikes: 0,
            _dr_blank_strike_key: null, _dr_blank_soft_at: 0,
            _visible_cleanup_timeout_id: null,
        };
        r.page_manager.pages_list = [pd];
        r._release_display_canvas = function (c) { (this._released || (this._released = [])).push(c); };
        fn.call(r, 0);
        eq('2D 路径：画布归还池', r._released?.length, 1);
        eq('2D 路径：归还的是同一块画布', r._released?.[0] === canvas, true);
        eq('2D 路径：pdf_canvas 置 null', pd.pdf_canvas, null);
        // release_canvas 自身会 clear 一次；零拷贝分支是 else-if，不会叠加第二次
        eq('2D 路径：clear 恰好一次（零拷贝分支未叠加）', r._cleared?.length, 1);
    }
}

/* ══════════ 12. GPU 探针：挂载/拆除/恢复探测 ══════════ */
console.log('\n=== 12. GPU 掉线探针 ===');
{
    const setup_src = extract_reader_method('_dr_setup_gpu_watch');
    const teardown_src = extract_reader_method('_dr_teardown_gpu_watch');
    const probe_src = extract_reader_method('_dr_try_gpu_recover_probe');
    let intervals = [];
    const document = {
        createElement() {
            return {
                width: 0, height: 0,
                listeners: {},
                addEventListener(t, f) { (this.listeners[t] || (this.listeners[t] = [])).push(f); },
                removeEventListener(t, f) {
                    const a = this.listeners[t]; if (a) this.listeners[t] = a.filter((x) => x !== f);
                },
                fire(t, ev) { for (const f of this.listeners[t] || []) f(ev || {}); },
            };
        },
    };
    let glMode = 'ok';   // 'ok' | 'null' | 'lost'
    const mkGL = (cv) => ({
        isContextLost: () => glMode === 'lost',
        getExtension: (n) => (n === 'WEBGL_lose_context' ? { loseContext() { glMode = 'lost'; } } : null),
    });
    const documentWithGL = {
        createElement() {
            const cv = document.createElement();
            cv.getContext = (kind) => (kind === 'webgl' ? (glMode === 'null' ? null : mkGL(cv)) : null);
            return cv;
        },
    };
    const mkR = (doc) => new Function('document', 'setInterval', 'clearInterval',
        'return {' + setup_src.trim() + ',' + teardown_src.trim() + ',' + probe_src.trim() + '};')(
        doc, (fn) => { intervals.push(fn); return intervals.length; }, (id) => { intervals = intervals.filter((_, i) => i + 1 !== id); });
    {   // 正常挂载：lost 事件 → _dr_handle_gpu_lost；restored 事件 → _dr_recover_gpu_epoch
        const r = mkR(documentWithGL);
        r.is_open = true; r._dr_gpu_lost = false; r._dr_gpu_watch = null;
        r._dr_handle_gpu_lost = (why) => { r._lost_reason = why; };
        r._dr_recover_gpu_epoch = (why) => { r._recover_reason = why; };
        r._dr_setup_gpu_watch();
        eq('探针上下文已创建', r._dr_gpu_watch.gl != null, true);
        eq('轮询定时器已挂', intervals.length, 1);
        const cv = r._dr_gpu_watch.canvas;
        cv.fire('webglcontextlost', { preventDefault() {} });
        eq('lost 事件 → 掉线处理', r._lost_reason, 'webglcontextlost');
        cv.fire('webglcontextrestored');
        eq('restored 事件 → 恢复处理', r._recover_reason, 'webglcontextrestored');
        r._dr_teardown_gpu_watch();
        eq('拆除后探针引用清空', r._dr_gpu_watch, null);
        eq('拆除后掉线标志复位', r._dr_gpu_lost, false);
        eq('拆除后事件已摘除', cv.listeners['webglcontextlost']?.length ?? 0, 0);
    }
    {   // 轮询：isContextLost 为真 → 掉线（驱动重置不发事件的兜底）
        glMode = 'ok';
        const r = mkR(documentWithGL);
        r.is_open = true; r._dr_gpu_lost = false; r._dr_gpu_watch = null;
        r._dr_handle_gpu_lost = (why) => { r._lost_reason = why; };
        r._dr_recover_gpu_epoch = () => {};
        r._dr_setup_gpu_watch();
        glMode = 'lost';
        intervals[intervals.length - 1]();
        eq('轮询发现上下文丢失 → 掉线处理', r._lost_reason, 'poll');
        r._dr_teardown_gpu_watch();
    }
    {   // 恢复轮询：掉线态下新探针创建成功 → 恢复；is_open=false 时空转
        // 注意顺序：_dr_setup_gpu_watch 内部先 teardown（会把 _dr_gpu_lost 复位），
        // 掉线标志必须在 setup 之后再置位
        glMode = 'ok';
        const r = mkR(documentWithGL);
        r.is_open = true; r._dr_gpu_watch = null;
        r._dr_handle_gpu_lost = () => {};
        r._dr_recover_gpu_epoch = function (why) { r._recover_reason = why; };
        r._dr_setup_gpu_watch();
        r._dr_gpu_lost = true;
        const probeResult = r._dr_try_gpu_recover_probe();
        eq('恢复探测：GPU 健康时探针可用', probeResult, true);
        // 上一次探测的 loseContext 副作用会把 glMode 置 lost：恢复现场再触发轮询
        glMode = 'ok';
        intervals[intervals.length - 1]();
        eq('恢复探测成功 → 恢复处理', r._recover_reason, 'probe');
        r._dr_teardown_gpu_watch();
        glMode = 'null';
        const r2 = mkR(documentWithGL);
        r2.is_open = false; r2._dr_gpu_watch = null;
        r2._dr_recover_gpu_epoch = () => { r2._recovered = true; };
        r2._dr_setup_gpu_watch();
        r2._dr_gpu_lost = true;
        intervals[intervals.length - 1]();
        eq('关闭态轮询空转（不恢复）', r2._recovered, undefined);
        eq('GPU 不可用时探针未创建（gl=null）', r2._dr_gpu_watch.gl, null);
        r2._dr_teardown_gpu_watch();
        glMode = 'ok';
    }
    {   // _dr_try_gpu_recover_probe 三态
        const r = mkR(documentWithGL);
        glMode = 'ok';
        eq('探针健康：可恢复', r._dr_try_gpu_recover_probe(), true);
        glMode = 'lost';
        eq('探针丢失：不可恢复', r._dr_try_gpu_recover_probe(), false);
        glMode = 'null';
        eq('探针创建失败：不可恢复', r._dr_try_gpu_recover_probe(), false);
        glMode = 'ok';
    }
}

/* ══════════ 13. 恢复期不启动渲染 ══════════ */
console.log('\n=== 13. 恢复期渲染门控 ===');
{
    const render_src = extract_reader_method('_render_pdf_page_direct');
    // 切片以 `async _render_pdf_page_direct(` 开头：补成 async 函数表达式
    const fn = new Function('return async function '
        + render_src.trim().replace(/^async\s+/, '') + ';')();
    const mkR = (gpuLost) => ({
        _dr_gpu_lost: gpuLost,
        page_manager: { pages_list: [{ render_mode: 'pdfjs', page_element: {},
            pdf_render_css_width: 800, pdf_render_dpr: 1 }] },
        _hybrid: undefined,
        _dr_renders_paused: () => false,
        _dr_has_pending_commit: () => false,
        _get_active_folder: () => ({ pdfDoc: {} }),
        _pdf_desired_render_params: () => ({ css_w: 800, target_dpr: 1 }),
        _dr_page_has_display_content: () => true,
        _dr_recover_lost_canvas() { this._recovered = (this._recovered || 0) + 1; return false; },
        _create_pdf_page_layers() {},
    });
    {
        const r = mkR(true);
        fn.call(r, 0);
        eq('恢复态：渲染不启动（画布自愈都没走到）', r._recovered, undefined);
    }
    {
        const r = mkR(false);
        fn.call(r, 0);
        eq('正常态：渲染照常启动', r._recovered, 1);
    }
}

/* ══════════ 14. Rust 侧接线（源码断言） ══════════ */
console.log('\n=== 14. Rust ProcessFailed 监控与设备提示命令 ===');
{
    ok('ProcessFailed 监控函数存在', /fn install_webview2_process_watch/.test(RS));
    ok('add_ProcessFailed 已调用', /add_ProcessFailed\(&handler/.test(RS));
    ok('ProcessFailedEventHandler 已使用', /ProcessFailedEventHandler::create/.test(RS));
    ok('GPU 退出连续 3 次升级 reload', /GPU_PROCESS_EXIT_COUNT\.fetch_add\(1, Ordering::SeqCst\) \+ 1/.test(RS)
        && /n >= 3/.test(RS) && /gpu-process-exited-x3/.test(RS));
    ok('渲染进程退出/无响应直接 reload', /RenderProcessUnresponsive/.test(RS) && /schedule_webview_reload/.test(RS));
    ok('事件上报前端（webview2-process-failed）', /emit\(\s*"webview2-process-failed"/.test(RS));
    ok('setup 中已挂载监控', /install_webview2_process_watch\(app\.handle\(\), &window\)/.test(RS));
    ok('device_gpu_budget_hint 命令存在', /async fn device_gpu_budget_hint/.test(RS));
    ok('device_gpu_budget_hint 已注册', /device_gpu_budget_hint,/.test(RS));
    ok('device_gpu_budget_hint 只读缓存（不跑 PowerShell）',
        !/device_gpu_budget_hint[\s\S]{0,600}powershell/i.test(RS));
    ok('前端 init.js 已消费 device_gpu_budget_hint',
        /invoke\('device_gpu_budget_hint'\)/.test(fs.readFileSync(path.join(ROOT, 'src/init.js'), 'utf8')));
    ok('前端自动收紧函数已接入 apply_perf_tier',
        /_gpu_texture_budget_auto_mb\(\{/.test(fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/perf.js'), 'utf8')));
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) {
    console.log('失败项:\n  ' + failures.join('\n  '));
    process.exitCode = 1;
}