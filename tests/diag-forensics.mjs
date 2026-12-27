/**
 * diag-forensics.mjs — 取证快照管线的执行型守卫（2026-12 黑屏/卡死事故 F4-A）。
 *
 * 证明三件事：
 *  1. 运行时语义：环形缓冲上限/淘汰、拓扑快照 5s 节流、非 critical 快照
 *     1.5s 全局节流、critical 绕过节流、无 Tauri 静默跳过、payload 各段
 *     独立容错（单段抛错只记 null，整份快照照常落）、监听挂/拆成对且幂等；
 *  2. 触发点接线：GPU 掉线/恢复（critical）、2D 上下文丢失、软接管启用
 *     （critical）、重载发起/被挡/无路径、连败里程碑——每个触发点都真的
 *     调用 _diag_flush；
 *  3. Rust 侧：diag_write_snapshot / diag_list_crashdumps 已注册，快照
 *     服务端注入 crashdumps，轮转/索引/原子写/截断保护的关键语句在位。
 *
 * 用法：node tests/diag-forensics.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { read_reader_source } from './_reader-source.mjs';
import { install_diag } from '../src/modules/pdf/reader/diag.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

// ── 假时钟：diag 的两级节流都以 Date.now 为准 ────────────────────────────
const realDateNow = Date.now;
let FAKE_NOW = 1_000_000;
Date.now = () => FAKE_NOW;

// ── 假 window / Tauri invoke ─────────────────────────────────────────────
const invokes = [];
const listeners_added = [];
const listeners_removed = [];
globalThis.window = {
    __TAURI__: {
        core: {
            invoke: (cmd, args) => { invokes.push({ cmd, args }); return Promise.resolve('ok'); },
        },
    },
    addEventListener: (type, fn) => listeners_added.push(type),
    removeEventListener: (type) => listeners_removed.push(type),
    __gpu_info: 'ANGLE (Test, Vulkan)',
    __gpuNameHint: 'Test GPU',
    __gpuDedicatedVramMB: 512,
    __gpuTotalRamMB: 8192,
    __renderPerfTier: 'balanced',
    __highMemoryMode: true,
    __gpuTextureBudgetMB: 1024,
};

class FakeReader {}
install_diag(FakeReader);

function make_reader(extra = {}) {
    const r = new FakeReader();
    Object.assign(r, {
        is_open: true,
        active_page_index: 3,
        dr_scale: 0.32,
        dr_canvas_y: -184554,
        _active_folder: { file_name: 'big.pdf' },
        page_manager: {
            pages_list: [
                { index: 2, is_visible: true, _dr_canvas_painted: true, pdf_canvas: { width: 800, height: 1100 },
                  pdf_render_css_width: 800, pdf_render_dpr: 1, pdf_render_seq: 4, _dr_display_epoch: 0,
                  _render_retry_count: 0, _dr_blank_strikes: 0, _dr_blank_rearm: 0 },
                { index: 3, is_visible: true, pdf_canvas: null, _dr_bmp_active: true,
                  _dr_bmp_canvas: { width: 100, height: 100, parentNode: {} }, _dr_bmp_epoch: 0 },
                { index: 9, is_visible: false },
            ],
        },
        _dr_gpu_epoch: 2,
        _dr_gpu_lost: false,
        _render_fallback_reasons: [{ at: 1, reason: 'test' }],
        _texture_budget_total_bytes: 268435456,
        _texture_pressure_level: 1,
        _texture_pressure_usage: () => 123456,
        _bitmap_cache_bytes: 1024, _bitmap_cache_max_bytes: 4096,
        _bitmap_l2_bytes: 0, _bitmap_l2_max_bytes: 2048,
        _display_canvas_pool_bytes: 512, _display_canvas_pool_max_bytes: 8192,
        _display_canvas_spill: [], _canvas_pool: [],
        // 门面契约（framebuffer-stress DL1）：reader 侧不得直接摸 _display/_prefetch，
        // 车道账本状态一律经 lane_diag_snapshot() 取回
        _render_host: {
            lane_diag_snapshot: () => ({
                display: {
                    available: true, temp_size: 1, temp_max: 32, temp_reclaims: 7,
                    temp_last_reclaim_at: 5, canvas_bytes: 400, canvas_budget: 939524096,
                    admitted_pages: 1, active_canvases: 1, inflight: 0, queue: 0, thumb_queue: 0,
                },
                prefetch_available: false,
            }),
        },
        _deferred_commits: new Map(), _dr_flush_jobs: new Map(), _dr_flush_held_bytes: 0,
        _render_in_flight: 0, _live_canvas_pages: new Set([2, 3]),
        _render_fail_streak: 4, _reloading_doc: false,
        _doc_reload_last_at: 0, _doc_reload_backoff_ms: 0,
        _dr_page_has_display_content: (pd) => !!(pd.pdf_canvas && pd.pdf_canvas.width > 0) || pd._dr_bmp_active === true,
        ...extra,
    });
    r._diag_init();
    return r;
}

console.log('=== 1. 运行时语义 ===');
{
    const r = make_reader();

    // 1.1 无 Tauri：静默跳过、不抛
    const saved_tauri = window.__TAURI__;
    window.__TAURI__ = undefined;
    let threw = false;
    try { r._diag_flush('no-tauri'); } catch (_) { threw = true; }
    ok('1.1 无 Tauri 环境静默跳过', !threw && invokes.length === 0);
    window.__TAURI__ = saved_tauri;

    // 1.2 非 critical 全局节流 1.5s：第一次落、第二次挡。
    // 先推过节流窗：1.1 的「无 Tauri」尝试也登记了 last_flush_at。
    FAKE_NOW += 2000;
    invokes.length = 0;
    r._diag_flush('milestone-a');
    FAKE_NOW += 500;
    r._diag_flush('milestone-b');
    eq('1.2 节流窗口内只落一份', invokes.length, 1);
    FAKE_NOW += 1200;
    r._diag_flush('milestone-c');
    eq('1.3 节流过期后恢复落盘', invokes.length, 2);

    // 1.4 critical 绕过节流
    FAKE_NOW += 10;
    r._diag_flush('gpu-lost-x', null, true);
    FAKE_NOW += 10;
    r._diag_flush('gpu-restored-x', null, true);
    eq('1.4 critical 不受全局节流', invokes.length, 4);
    eq('1.4b invoke 命令名', invokes[invokes.length - 1].cmd, 'diag_write_snapshot');

    // 1.5 payload 结构：关键段齐全
    const last_payload = JSON.parse(invokes[invokes.length - 1].args.payload);
    for (const sec of ['doc', 'gpu', 'budgets', 'host', 'commits', 'breaker', 'visible_pages', 'topology', 'memory', 'settings', 'loaf']) {
        ok('1.5 payload 段存在: ' + sec, sec in last_payload);
    }
    eq('1.5b doc 段字段', last_payload.doc.scale + '/' + last_payload.doc.canvas_y + '/' + last_payload.doc.active,
        '0.32/-184554/3');
    eq('1.5c host 段 temp 账本（经门面）',
        last_payload.host.display.temp_size + '/' + last_payload.host.display.temp_reclaims, '1/7');
    // 门面缺失（旧沙箱/降级路径）：host 段容错为 null，不影响其它段
    const r_nofacade = make_reader({ _render_host: { _display: {} } });
    invokes.length = 0;
    r_nofacade._diag_flush('no-facade', null, true);
    const p_nf = JSON.parse(invokes[0].args.payload);
    eq('1.5c2 门面无 lane_diag_snapshot 时 host 段为 null', p_nf.host, null);
    ok('1.5c3 门面缺失不影响其它段', p_nf.gpu !== null && p_nf.breaker !== null);
    eq('1.5d breaker 段', last_payload.breaker.fail_streak, 4);
    eq('1.5e 可见页只收 is_visible', last_payload.visible_pages.length, 2);
    eq('1.5f gpu 段代次', last_payload.gpu.epoch + '/' + last_payload.gpu.info, '2/ANGLE (Test, Vulkan)');

    // 1.6 单段抛错不影响整份（memory 段：performance.memory 不存在 → null；
    //     再造一个必炸的 getter 段）
    const r2 = make_reader();
    Object.defineProperty(r2, '_active_folder', { get() { throw new Error('boom'); }, configurable: true });
    invokes.length = 0;
    r2._diag_flush('partial', null, true);
    const p2 = JSON.parse(invokes[0].args.payload);
    eq('1.6 抛错段落记 null', p2.doc, null);
    ok('1.6b 其它段照常', p2.gpu !== null && p2.breaker !== null && p2.visible_pages !== null);

    // 1.7 拓扑环：上限 48、最旧先淘汰、双时间口径
    invokes.length = 0;
    for (let i = 0; i < 60; i++) {
        FAKE_NOW += 100;
        r._diag_note_topology('window-resize');
    }
    eq('1.7 环形缓冲封顶 48', r._diag_topology.length, 48);
    eq('1.7b 淘汰的是最旧条目', r._diag_topology[0].kind, 'window-resize');
    ok('1.7c 条目带双时间口径', typeof r._diag_topology[0].at === 'number' && typeof r._diag_topology[0].perf === 'number');
    // 60 次 note 跨越 6s：拓扑快照按 5s 节流应落 2 份（第 1 次立即 + 第 5 秒后）
    const topo_snaps = invokes.filter((x) => String(x.args.reason).startsWith('display-topology-'));
    ok('1.7d 拓扑快照按 5s 节流（6s 内 ≤ 2 份，实际 ' + topo_snaps.length + '）',
        topo_snaps.length >= 1 && topo_snaps.length <= 2);
    const tp = JSON.parse(topo_snaps[0].args.payload);
    eq('1.7e 快照自带整环', tp.topology.length, 48);
    eq('1.7f extra 带拓扑种类', tp.extra.topology_kind, 'window-resize');

    // 1.8 监听挂/拆成对且幂等
    listeners_added.length = 0; listeners_removed.length = 0;
    r._diag_attach_topology_listeners();
    r._diag_attach_topology_listeners();   // 幂等：不重复挂
    eq('1.8 四个拓扑监听各挂一次', listeners_added.length, 4);
    r._diag_teardown();
    eq('1.8b 拆除时全部摘掉', listeners_removed.length, 4);
    eq('1.8c 拆除后环清空', r._diag_topology.length, 0);
    eq('1.8d 拆除后再挂可以（幂等守卫已复位）', (r._diag_attach_topology_listeners(), listeners_added.length), 8);
    r._diag_teardown();
}

console.log('\n=== 2. 触发点接线（源码扫描） ===');
{
    const SRC = read_reader_source(ROOT);
    const in_method = (method, needle) => {
        const m = new RegExp('(?:^|\\n)    (?:async )?' + method + '\\s*\\([^)]*\\)\\s*\\{').exec(SRC);
        if (!m) return false;
        let depth = 0;
        const start = SRC.indexOf('{', m.index);
        for (let i = start; i < SRC.length; i++) {
            if (SRC[i] === '{') depth++;
            else if (SRC[i] === '}') { depth--; if (depth === 0) return SRC.slice(start, i).includes(needle); }
        }
        return false;
    };
    ok('2.1 GPU 掉线触发 critical 快照',
        in_method('_dr_handle_gpu_lost', "this._diag_flush?.('gpu-lost'"));
    ok('2.2 GPU 恢复触发 critical 快照',
        in_method('_dr_recover_gpu_epoch', "this._diag_flush?.('gpu-restored'"));
    ok('2.3 2D 上下文丢失就地捕获',
        in_method('_dr_page_has_display_content', "this._diag_flush?.('canvas-context-lost'"));
    ok('2.4 重载被退避挡下留痕',
        in_method('_reload_active_doc', "this._diag_flush?.('reload-blocked'"));
    ok('2.5 无重载路径终态留痕',
        in_method('_reload_active_doc', "this._diag_flush?.('reload-unavailable'"));
    ok('2.6 重载尝试收尾留痕（finally）',
        in_method('_reload_active_doc', "this._diag_flush?.('doc-reload-attempt'"));
    ok('2.7 连败里程碑留痕',
        in_method('_handle_render_failure', "this._diag_flush?.('render-fail-streak'"));
    ok('2.8 软接管启用触发 critical 快照',
        in_method('_dr_arm_blank_sweep', "this._diag_flush?.('sweep-soft-takeover'"));

    const DR = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/document_reader.js'), 'utf8');
    ok('2.9 diag 模块已安装', /import \{ install_diag \} from '\.\/reader\/diag\.js';/.test(DR)
        && /install_diag\(DocumentReaderManager\);/.test(DR));
    ok('2.10 open 挂监听 + init（与 GPU 探针同点）',
        /this\._diag_init\(\);\s*\n\s*this\._diag_attach_topology_listeners\(\);/.test(DR));
    ok('2.11 close 成对拆除', /this\._diag_teardown\(\);/.test(DR));
}

console.log('\n=== 3. Rust 侧接线（lib.rs 扫描） ===');
{
    const RS = fs.readFileSync(path.join(ROOT, 'src-tauri/src/lib.rs'), 'utf8');
    ok('3.1 diag_write_snapshot 命令已定义', /async fn diag_write_snapshot\(app: tauri::AppHandle, reason: String, payload: String\)/.test(RS));
    ok('3.2 diag_list_crashdumps 命令已定义', /async fn diag_list_crashdumps\(app: tauri::AppHandle\)/.test(RS));
    ok('3.3 两命令都已注册进 generate_handler',
        /diag_write_snapshot,/.test(RS) && /diag_list_crashdumps,/.test(RS));
    ok('3.4 快照服务端注入 crashdumps', /obj\.insert\("crashdumps"\.to_string\(\), serde_json::Value::Array\(dumps\)\)/.test(RS));
    ok('3.5 轮转上限存在', /DIAG_KEEP_SNAPSHOTS: usize = 50;/.test(RS) && /while snaps\.len\(\) > DIAG_KEEP_SNAPSHOTS/.test(RS));
    ok('3.6 原子写（tmp + rename）', /format!\("\.\{\}\.tmp", name\)/.test(RS));
    ok('3.7 索引追加 + 超长收敛', /index\.log/.test(RS) && /saturating_sub\(200\)/.test(RS));
    ok('3.8 截断保护按字符边界', /payload\.is_char_boundary\(end\)/.test(RS));
}

Date.now = realDateNow;
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) {
    console.log('失败断言:\n  ' + failures.join('\n  '));
    process.exit(1);
}