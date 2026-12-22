/**
 * prerender-budget.mjs —— 预渲染并发闸门的执行型守卫
 *
 * ±10 页预渲染必须限制资源占用：渲染线程 2 个在途槽位里最多 1 个给预渲染，
 * 永远留 1 个给正文（翻页 / 手势 / 批注）。否则后台预渲染会占满槽位，
 * 正常操作只能等当前栅格化完（数百 ms），表现为「预加载把翻页挤卡」。
 * 预渲染排队上限也收窄到 3，避免积压已离开视口的过期页。
 *
 * 用法：node tests/prerender-budget.mjs
 */
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';
import { PdfRenderLaneManager } from '../src/modules/pdf/render-lanes.js';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

function mkHost() {
    const host = new PdfRenderWorkerHost();
    host.available = true;
    const posted = [];
    host._worker = { postMessage: (m) => posted.push(m) };
    return { host, posted };
}
const renders = (posted) => posted.filter(m => m.type === 'render');

/* ══════════ 1. 预渲染最多占 1 个在途槽位 ══════════ */
console.log('=== 1. 预渲染并发闸门 ===');
{
    const { host, posted } = mkHost();
    host.render(1, 900, 1, true);
    host.render(2, 900, 1, true);
    eq('两个预渲染只派发 1 个（另一个排队）', renders(posted).length, 1);
    eq('另一个仍在队列里', host._queue.filter(it => it.is_prerender).length, 1);
    eq('在途也只有 1 个预渲染', [...host._inflight.values()].filter(p => p.is_prerender).length, 1);
}

/* ══════════ 2. 正文始终有独立槽位 ══════════ */
console.log('\n=== 2. 正文不被预渲染挤占 ===');
{
    const { host, posted } = mkHost();
    host.render(1, 900, 1, true);   // 预渲染占 1 个在途
    host.render(2, 900, 1, true);   // 预渲染排队
    host.render(3, 900, 2, false);  // 正文可见页到达

    eq('正文立即派发（第 2 个槽位）', renders(posted).length, 2);
    const last = renders(posted)[renders(posted).length - 1];
    eq('派发的正文 dpr 正确', last.dpr, 2);
    eq('正文不在队列里滞留', host._queue.filter(it => !it.is_prerender).length, 0);
    ok('正文无需抢占在途预渲染（不让后台渲染白做）',
        !posted.some(m => m.type === 'cancel'));
}

/* ══════════ 3. 多个正文连续到达仍可各占槽位 ══════════ */
console.log('\n=== 3. 正文连续到达 ===');
{
    const { host, posted } = mkHost();
    host.render(1, 900, 1, true);   // 预渲染占 1
    host.render(2, 900, 2, false);  // 正文占 1（槽位满）
    host.render(3, 900, 2, false);  // 正文到达 → 抢占在途预渲染
    ok('正文请求抢占在途预渲染', posted.some(m => m.type === 'cancel'));
    eq('两条正文都已派发', renders(posted).filter(r => !r.is_prerender).length, 2);
}

/* ══════════ 4. ±10 的 20 页全部排队，不因上限被丢弃 ══════════ */
console.log('\n=== 4. 预渲染排队容量 ===');
{
    const { host, posted } = mkHost();
    for (let i = 1; i <= 20; i++) host.render(i, 900, 1, true);
    eq('20 页全部保留（在途 1 + 排队 19）', renders(posted).length + host._queue.length, 20);
    eq('排队 19 页', host._queue.length, 19);
    eq('队列里全是预渲染', host._queue.every(it => it.is_prerender), true);
}

/* ══════════ 5. 换目标清掉旧排队项，正文不受影响 ══════════ */
console.log('\n=== 5. 换目标清理旧预渲染 ===');
{
    const { host } = mkHost();
    for (let i = 1; i <= 10; i++) host.render(i, 900, 1, true);
    ok('前置：队列里有旧预渲染', host._queue.some(it => it.is_prerender));
    eq('前置：在途 1', host._inflight.size, 1);
    // 正文在途满时才会排队，这里直接塞一项验证清理只剔除预渲染
    host._queue.push({ reqId: 999, is_prerender: false, key: 'fake-main' });

    host.cancel_queued_prerenders();
    eq('旧排队预渲染被清空', host._queue.filter(it => it.is_prerender).length, 0);
    eq('正文请求被保留', host._queue.filter(it => !it.is_prerender).length, 1);
    eq('在途渲染不受影响', host._inflight.size, 1);
}

/* ══════════ 6. 保留集合：仍需要的页不被取消重派 ══════════ */
// 取消再重派 = 同一页被栅格化两次（先完成的被 seq 丢弃）。可见页的排队预渲染
// 尤其不能取消：它可能正是该页唯一的写入者。
console.log('\n=== 6. 换目标时保留仍需要的页 ===');
{
    const { host } = mkHost();
    for (let i = 1; i <= 5; i++) host.render(i, 900, 1, true);   // 页 1 在途，页 2~5 排队
    const queued_before = host._queue.map(it => it.pageNum);
    eq('前置：排队 2,3,4,5', queued_before.join(','), '2,3,4,5');

    host.cancel_queued_prerenders(new Set([1]));   // 页索引 1 = 页码 2
    eq('保留集合里的页仍在队列', host._queue.map(it => it.pageNum).join(','), '2');
    eq('保留集合外的排队预渲染全部取消', host._queue.every(it => it.is_prerender), true);
}

/* ══════════ 7. 双车道：预渲染不再占用显示车道的槽位 ══════════ */
console.log('\n=== 7. 双车道槽位隔离 ===');
class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; }
    postMessage(m) { this.posted.push(m); }
    terminate() {}
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;
const mkLane = () => {
    const idle = [];
    const hosts = {};
    const mgr = new PdfRenderLaneManager({
        create_host: (lane, config) => {
            const h = new PdfRenderWorkerHost(config);
            h.available = true;
            h._worker = new FakeWorker();
            h._worker.onmessage = (e) => h._on_message(e.data);
            hosts[lane] = h;
            return h;
        },
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    const flush = () => { let n = 0; while (idle.length && n++ < 200) idle.shift()(); };
    return { mgr, hosts, flush };
};
const replyOpen = (worker) => {
    const open = worker.posted.filter(m => m.type === 'open').pop();
    worker.reply({ type: 'opened', id: open.id });
};
{
    const ctx = mkLane();
    const doc = { _vpPdfUrl: 'http://127.0.0.1:9999/t', _vpRangeChunk: 65536 };
    const opened = ctx.mgr.ensure_document(doc);
    await new Promise(r => setTimeout(r, 0));
    replyOpen(ctx.hosts.display._worker);
    eq('7.1 显示车道打开', await opened, true);
    ctx.flush();
    await new Promise(r => setTimeout(r, 0));
    replyOpen(ctx.hosts.prefetch._worker);
    await new Promise(r => setTimeout(r, 0)); await new Promise(r => setTimeout(r, 0));
    eq('7.2 预取车道就绪', ctx.mgr.lane_status().prefetch.ready, true);
    eq('7.3 预取车道排队上限收窄到 8', ctx.hosts.prefetch._prerender_queue_max, 8);

    ctx.mgr.render(1, 900, 1, true);   // 预渲染先在预取车道跑起来
    ctx.flush();
    eq('7.4 前置：预取在途 1', ctx.hosts.prefetch._inflight.size, 1);

    ctx.mgr.render(2, 900, 1, false);  // 可见页 1
    ctx.mgr.render(3, 900, 1, false);  // 可见页 2（显示上限 2）
    eq('7.5 预取在途时显示仍能占满 2 个槽位', ctx.hosts.display._inflight.size, 2);
    eq('7.6 显示队列没有被预取项污染', ctx.hosts.display._queue.length, 0);

    for (let i = 10; i < 20; i++) ctx.mgr.render(i, 900, 1, true);
    eq('7.7 预取排队被上限截断（不是无限积压）', ctx.hosts.prefetch._queue.length <= 8,
        true);
    eq('7.8 显示车道依然不受影响', ctx.hosts.display._inflight.size, 2);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
