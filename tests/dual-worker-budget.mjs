/**
 * dual-worker-budget.mjs —— 双渲染 worker 的预算分摊（分摊，不是加倍）
 *
 * 验证：
 *   1. 两条车道的画布/解析上限之和 ≤ 声明的全局上限，且全局上限与
 *      render-worker.js 的单 worker 常量同源；
 *   2. 车道预算经 open 消息下发；预取车道的 open 带 onDemand（按需 Range，
 *      全量加载规则对预取车道的显式豁免），显示车道不带；
 *   3. worker 账本只收紧不放大：8K 整页在显示车道放得下、在预取车道被结构化拒绝
 *      （同一时刻不可能两条车道都接纳它）；
 *   4. 门面的 inflight_memory_report 含两条 worker 行，且 top-level 是两行之和。
 *
 * 用法：node tests/dual-worker-budget.mjs
 */
import fs from 'node:fs';
import { PdfRenderLaneManager, RENDER_LANE_BUDGETS, RENDER_LANE_GLOBAL_BUDGET } from '../src/modules/pdf/render-lanes.js';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
    Object.is(got, want));

const MB = 1024 * 1024;
const RW_SRC = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');

/* ══════════ 1. 常量口径：分摊 ≤ 全局，且全局 = 单 worker 声明值 ══════════ */
console.log('=== 1. 预算常量 ===');
{
    const canvas = Number(/const WORKER_CANVAS_BUDGET_BYTES = (\d+) \* 1024 \* 1024;/.exec(RW_SRC)?.[1]);
    const parsed = Number(/const WORKER_PARSED_CACHE_BUDGET_BYTES = (\d+) \* 1024 \* 1024;/.exec(RW_SRC)?.[1]);
    ok('1.1 解析到 worker 的单 worker 常量', canvas > 0 && parsed > 0, `${canvas}/${parsed}`);
    eq('1.2 全局画布口径 = 单 worker 声明值', RENDER_LANE_GLOBAL_BUDGET.canvas_bytes, canvas * MB);
    eq('1.3 全局解析口径 = 单 worker 声明值', RENDER_LANE_GLOBAL_BUDGET.parsed_bytes, parsed * MB);
    ok('1.4 两条车道画布之和 ≤ 全局',
        RENDER_LANE_BUDGETS.display.canvas_bytes + RENDER_LANE_BUDGETS.prefetch.canvas_bytes
        <= RENDER_LANE_GLOBAL_BUDGET.canvas_bytes,
        `${RENDER_LANE_BUDGETS.display.canvas_bytes}+${RENDER_LANE_BUDGETS.prefetch.canvas_bytes}`);
    ok('1.5 两条车道解析之和 ≤ 全局',
        RENDER_LANE_BUDGETS.display.parsed_bytes + RENDER_LANE_BUDGETS.prefetch.parsed_bytes
        <= RENDER_LANE_GLOBAL_BUDGET.parsed_bytes);
    ok('1.6 显示车道拿大头（≥ 预取的 4 倍）',
        RENDER_LANE_BUDGETS.display.canvas_bytes >= RENDER_LANE_BUDGETS.prefetch.canvas_bytes * 4);
    ok('1.7 预取的其它上限都收紧（页缓存/半径/临时画布/池）',
        RENDER_LANE_BUDGETS.prefetch.page_cache_max < RENDER_LANE_BUDGETS.display.page_cache_max
        && RENDER_LANE_BUDGETS.prefetch.near_term_radius < RENDER_LANE_BUDGETS.display.near_term_radius
        && RENDER_LANE_BUDGETS.prefetch.temp_canvas_max < RENDER_LANE_BUDGETS.display.temp_canvas_max
        && RENDER_LANE_BUDGETS.prefetch.pool_max_bytes < RENDER_LANE_BUDGETS.display.pool_max_bytes);
}

/* ══════════ 2. worker 账本：配置只收紧，8K 单页不能同时在两车道被接纳 ══════════ */
console.log('\n=== 2. worker 账本分摊 ===');
const WORKER_SRC = RW_SRC;
const WORKER_MEM_SRC = (() => {
    const start = WORKER_SRC.indexOf('// ===== 画布内存账本');
    const end = WORKER_SRC.indexOf('// 无 DOM 滤镜工厂');
    if (start < 0 || end <= start) throw new Error('找不到 render-worker 内存账本源码边界');
    return WORKER_SRC.slice(start, end);
})();
function load_worker_memory() {
    const selfMock = {};
    const mod = new Function('self', 'OffscreenCanvas',
        WORKER_MEM_SRC + '\nreturn { memory: _worker_memory, factory: WorkerCanvasFactory };'
    )(selfMock, class {});
    return { ...mod, factory: new mod.factory(), self: selfMock };
}
{
    const W = load_worker_memory();
    const before = W.memory.budget_report();
    eq('2.1 默认就是单 worker 口径', [before.cap_bytes, before.parsed_cap_bytes].join('/'),
        [RENDER_LANE_GLOBAL_BUDGET.canvas_bytes, RENDER_LANE_GLOBAL_BUDGET.parsed_bytes].join('/'));

    const rep = W.memory.configure_budget(RENDER_LANE_BUDGETS.prefetch);
    eq('2.2 预取车道按分摊值收紧画布', rep.cap_bytes, RENDER_LANE_BUDGETS.prefetch.canvas_bytes);
    eq('2.3 预取车道按分摊值收紧解析', rep.parsed_cap_bytes, RENDER_LANE_BUDGETS.prefetch.parsed_bytes);
    eq('2.4 合计 = 两项之和', rep.cap_total_bytes, rep.cap_bytes + rep.parsed_cap_bytes);
    eq('2.5 预取页缓存上限下发', rep.page_cache_max, RENDER_LANE_BUDGETS.prefetch.page_cache_max);
    eq('2.6 预取近邻半径下发', rep.near_term_radius, RENDER_LANE_BUDGETS.prefetch.near_term_radius);

    // 再收到显示车道的预算也不能把它放大（每个 worker 一辈子只收紧）
    const rep2 = W.memory.configure_budget(RENDER_LANE_BUDGETS.display);
    eq('2.7 已收紧的车道不会被再次放大', rep2.cap_bytes, RENDER_LANE_BUDGETS.prefetch.canvas_bytes);

    // 8K 整页（AGENTS.md 口径 7648×10822）
    const w = 7648, h = 10822;
    const pageBytes = w * h * 4;
    ok('2.8 8K 单页大于预取预算、小于显示预算',
        pageBytes > RENDER_LANE_BUDGETS.prefetch.canvas_bytes
        && pageBytes < RENDER_LANE_BUDGETS.display.canvas_bytes,
        `${pageBytes} vs ${RENDER_LANE_BUDGETS.prefetch.canvas_bytes}/${RENDER_LANE_BUDGETS.display.canvas_bytes}`);

    let err = null;
    try { W.memory.admit_page(w, h); } catch (e) { err = e; }
    eq('2.9 预取车道拒绝 8K 整页', err?.code, 'worker-memory');
    eq('2.10 且一块画布都没有入账', W.memory.page_bytes, 0);

    const D = load_worker_memory();
    D.memory.configure_budget(RENDER_LANE_BUDGETS.display);
    let admitted = 0;
    err = null;
    try { admitted = D.memory.admit_page(w, h); } catch (e) { err = e; }
    eq('2.11 显示车道接纳同一张 8K 整页', admitted, pageBytes);
    ok('2.12 显示车道合计仍 ≤ 全局',
        D.memory.canvas_bytes() + W.memory.canvas_bytes()
        <= RENDER_LANE_GLOBAL_BUDGET.canvas_bytes, `${D.memory.canvas_bytes()}`);
    D.memory.release_page(admitted);

    const Z = load_worker_memory();
    const r = Z.memory.configure_budget({ canvas_bytes: 4 * 1024 * MB, parsed_bytes: 4 * 1024 * MB });
    eq('2.13 越界的预算请求被夹回单 worker 上限',
        [r.cap_bytes, r.parsed_cap_bytes].join('/'),
        [RENDER_LANE_GLOBAL_BUDGET.canvas_bytes, RENDER_LANE_GLOBAL_BUDGET.parsed_bytes].join('/'));
}

/* ══════════ 3. open 消息：预算下发 + 预取按需加载 ══════════ */
console.log('\n=== 3. open 消息 ===');
class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;
const DOC = { _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 };
async function open_message(hostOpts) {
    const h = new PdfRenderWorkerHost(hostOpts);
    h.available = true;
    h._worker = new FakeWorker();
    h._worker.onmessage = (e) => h._on_message(e.data);
    const p = h._open_doc(DOC);
    await new Promise(r => setTimeout(r, 0));
    const open = h._worker.posted.find(x => x.msg.type === 'open');
    h._worker.reply({ type: 'opened', id: open.msg.id });
    await p;
    return open.msg;
}
{
    const display = await open_message({ lane: 'display', memory_budget: RENDER_LANE_BUDGETS.display });
    eq('3.1 显示 open 带画布预算', display.memoryBudget?.canvas_bytes, RENDER_LANE_BUDGETS.display.canvas_bytes);
    eq('3.2 显示 open 不带 onDemand（保持全量加载）', display.onDemand, undefined);
    const prefetch = await open_message({ lane: 'prefetch', open_on_demand: true, memory_budget: RENDER_LANE_BUDGETS.prefetch });
    eq('3.3 预取 open 带 onDemand', prefetch.onDemand, true);
    eq('3.4 预取 open 带小份预算', prefetch.memoryBudget?.canvas_bytes, RENDER_LANE_BUDGETS.prefetch.canvas_bytes);
}

/* ══════════ 4. worker 的 open 分支真的把 onDemand 映射成 disableAutoFetch ══════════ */
console.log('\n=== 4. onDemand → disableAutoFetch（仅预取） ===');
{
    const WORKER_ONMESSAGE_BODY = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(WORKER_SRC)?.[1];
    ok('4.1 抽到 onmessage', !!WORKER_ONMESSAGE_BODY);
    async function run_open(msg) {
        const captured = [];
        const posted = [];
        const world = { memory: null };
        const pdfjsLib = {
            getDocument: (opts) => { captured.push(opts); return { promise: Promise.resolve({ numPages: 1, destroy: async () => {} }) }; },
        };
        const selfMock = { postMessage: (m) => posted.push(m) };
        const build = new Function('self', 'pdfjsLib', 'BASE_OPTIONS', 'OffscreenCanvas', 'pdf_doc',
            WORKER_MEM_SRC + '\nconst page_cache = new Map(); const measure_page_cache = new Map();\n'
            + 'const render_tasks = new Map();\n'
            + 'return { onmessage: async (e) => {' + WORKER_ONMESSAGE_BODY + '\n}, memory: _worker_memory };');
        const api = build(selfMock, pdfjsLib, { disableAutoFetch: false }, class {}, null);
        world.memory = api.memory;
        await api.onmessage({ data: msg });
        return { captured, posted, memory: api.memory };
    }
    const onDemand = await run_open({ type: 'open', id: 1, url: 'http://127.0.0.1:9/t', onDemand: true });
    eq('4.2 预取：disableAutoFetch 覆盖为 true', onDemand.captured[0]?.disableAutoFetch, true);
    eq('4.3 预取：disableStream 仍为 true', onDemand.captured[0]?.disableStream, true);
    const full = await run_open({ type: 'open', id: 2, url: 'http://127.0.0.1:9/t' });
    eq('4.4 显示：保持 BASE_OPTIONS 的全量加载（false）', full.captured[0]?.disableAutoFetch, false);
    const budgeted = await run_open({
        type: 'open', id: 3, url: 'http://127.0.0.1:9/t',
        memoryBudget: { canvas_bytes: RENDER_LANE_BUDGETS.prefetch.canvas_bytes, parsed_bytes: RENDER_LANE_BUDGETS.prefetch.parsed_bytes },
    });
    eq('4.5 open 携带的预算真的应用到账本',
        [budgeted.memory.cap_bytes, budgeted.memory.parsed_cap_bytes].join('/'),
        [RENDER_LANE_BUDGETS.prefetch.canvas_bytes, RENDER_LANE_BUDGETS.prefetch.parsed_bytes].join('/'));
}

/* ══════════ 5. inflight_memory_report 含两条 worker 行 ══════════ */
console.log('\n=== 5. 在途内存报告 ===');
{
    const idle = []; const hosts = {};
    const mgr = new PdfRenderLaneManager({
        create_host: (lane, config) => {
            const h = new PdfRenderWorkerHost(config);
            h.available = true;
            const w = new FakeWorker();
            w.onmessage = (e) => h._on_message(e.data);
            h._worker = w;
            hosts[lane] = h;
            return h;
        },
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    const flush = () => { let n = 0; while (idle.length && n++ < 200) idle.shift()(); };
    const doc = { _vpPdfUrl: 'http://127.0.0.1:9999/t', _vpRangeChunk: 65536 };
    const p = mgr.ensure_document(doc);
    await new Promise(r => setTimeout(r, 0));
    const dOpen = hosts.display._worker.posted.find(x => x.msg.type === 'open');
    hosts.display._worker.reply({ type: 'opened', id: dOpen.msg.id });
    await p; flush(); await new Promise(r => setTimeout(r, 0));
    const pOpen = hosts.prefetch._worker.posted.find(x => x.msg.type === 'open');
    hosts.prefetch._worker.reply({ type: 'opened', id: pOpen.msg.id });
    await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0));

    mgr.render(2, 800, 1, true, 0, { est_bytes: 20 * MB });
    flush();
    mgr.render(1, 800, 1, false, 0, { est_bytes: 10 * MB });

    const rep = mgr.inflight_memory_report();
    eq('5.1 两行 worker 记录', rep.lanes.length, 2);
    eq('5.2 行名', rep.lanes.map(r => r.lane).join(','), 'display,prefetch');
    eq('5.3 显示行字节', rep.lanes[0].bytes, 10 * MB);
    eq('5.4 预取行字节', rep.lanes[1].bytes, 20 * MB);
    eq('5.5 top-level 是两行之和', rep.bytes, 30 * MB);
    eq('5.6 两条都 active', rep.lanes.every(r => r.active), true);
    ok('5.7 未设上限时两行 cap 都是 0', rep.lanes.every(r => r.cap === 0));
    eq('5.8 top-level cap 也是 0', rep.cap, 0);
    mgr.set_inflight_byte_cap(96 * MB);
    const rep2 = mgr.inflight_memory_report();
    eq('5.9 设置上限后按 3:1 分摊', rep2.lanes.map(r => r.cap).join('/'), `${72 * MB}/${24 * MB}`);
    ok('5.10 两行上限之和 ≤ 阅读器给的上限', rep2.cap <= 96 * MB);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
