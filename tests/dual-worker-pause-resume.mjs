/**
 * dual-worker-pause-resume.mjs —— 暂停/恢复的边界语义
 *
 * 执行真实的 PdfRenderLaneManager + PdfRenderWorkerHost（假 Worker），验证：
 *   1. 恢复竞态：空闲窗口已排队、显示又来请求 → 本次窗口作废；显示再次空闲后才恢复；
 *   2. 两车道在途字节合计不重复计、释放恰一次、永不为负；
 *   3. 暂停边界完成的预取结果恰好 settle 一次；
 *   4. set_throttled(false) 不会让预取超过车道并发上限（仍然一次只派发一个）；
 *   5. 同一时刻显示永远先派发（哪怕预取的窗口先排队）；
 *   6. 所有权交接后预取的 promise 已清（表里不残留）。
 *
 * 用法：node tests/dual-worker-pause-resume.mjs
 */
import { PdfRenderLaneManager } from '../src/modules/pdf/render-lanes.js';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
    Object.is(got, want));

const tick = () => new Promise(r => setTimeout(r, 0));
const settle = (p, label, ms = 500) => Promise.race([
    Promise.resolve(p).then(v => ({ v }), e => ({ e })),
    new Promise(r => setTimeout(() => r({ timeout: label }), ms)),
]);
const no_timeout = (s, label) => ok(label + '：必须 settle（不得挂起）', !('timeout' in s));

class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;
class BitmapMock { constructor() { this.closed = false; } close() { this.closed = true; } }

const mk_doc = () => ({ _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 });
const posted = (w, type) => w.posted.filter(x => x.msg.type === type);
const reply_open = (worker) => {
    const open = posted(worker, 'open').pop();
    worker.reply({ type: 'opened', id: open.msg.id });
};

function mk_manager() {
    const idle = [];
    const hosts = {};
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
    const flush_idle = () => { let n = 0; while (idle.length && n++ < 200) idle.shift()(); };
    return { mgr, hosts, idle, flush_idle };
}

async function open_both(ctx) {
    const p = ctx.mgr.ensure_document(mk_doc());
    await tick();
    reply_open(ctx.hosts.display._worker);
    await p;
    ctx.flush_idle();
    await tick();
    reply_open(ctx.hosts.prefetch._worker);
    await tick(); await tick();
}

/* ══════════ 1. 恢复竞态 ══════════ */
console.log('=== 1. 恢复竞态 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pd = ctx.mgr.render(1, 800, 1);
    const pp = ctx.mgr.render(2, 800, 1, true);
    ctx.flush_idle();  // 显示忙：窗口被消费，预取不派发
    eq('1.1 显示忙时预取不派发', posted(p._worker, 'render').length, 0);

    d._worker.reply({ type: 'render-done', req: [...d._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'd1');
    // 现在空闲窗口已排队（显示空闲），但还没执行：
    eq('1.2 空闲窗口已排队', ctx.idle.length > 0 || ctx.mgr._idle_scheduled, true);
    const pd2 = ctx.mgr.render(3, 800, 1);   // 窗口执行前显示又来请求
    ctx.flush_idle();
    eq('1.3 本次窗口作废：预取不派发', posted(p._worker, 'render').length, 0);

    d._worker.reply({ type: 'render-done', req: [...d._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd2, 'd2');
    ctx.flush_idle();
    eq('1.4 显示再次空闲后恢复', posted(p._worker, 'render').length, 1);
    p._worker.reply({ type: 'render-done', req: [...p._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pp, 'p1');
}

/* ══════════ 2. 重叠在途的字节账本 ══════════ */
console.log('\n=== 2. 字节账本不重复计 ══════════');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const MB = 1024 * 1024;
    const pp = ctx.mgr.render(4, 800, 1, true, 0, { est_bytes: 20 * MB });
    ctx.flush_idle();
    const pd = ctx.mgr.render(5, 800, 1, false, 0, { est_bytes: 10 * MB });

    const rep = ctx.mgr.inflight_memory_report();
    eq('2.1 两车道在途字节合计', rep.bytes, 30 * MB);
    eq('2.2 显示行', rep.lanes[0].bytes, 10 * MB);
    eq('2.3 预取行', rep.lanes[1].bytes, 20 * MB);

    const dEntry = [...d._inflight.values()][0];
    const pEntry = [...p._inflight.values()][0];
    d._worker.reply({ type: 'render-done', req: dEntry.reqId, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'd-bytes');
    eq('2.4 显示完成后只剩预取', ctx.mgr.inflight_memory_report().bytes, 20 * MB);
    // 重复释放同一 entry：必须 clamp 到 0，不得把另一条车道的字节吃掉
    d._release_inflight_bytes(dEntry);
    eq('2.5 重复释放不会扣到别的车道', ctx.mgr.inflight_memory_report().bytes, 20 * MB);

    p._worker.reply({ type: 'render-done', req: pEntry.reqId, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pp, 'p-bytes');
    eq('2.6 全部完成后归零', ctx.mgr.inflight_memory_report().bytes, 0);
    p._release_inflight_bytes(pEntry);
    eq('2.7 再释放也不为负', p._inflight_bytes, 0);
}

/* ══════════ 3. 暂停边界完成的结果恰好一次 ══════════ */
console.log('\n=== 3. 暂停边界完成恰好一次 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pp = ctx.mgr.render(6, 800, 1, true);
    ctx.flush_idle();
    const req = [...p._inflight.keys()][0];
    let settled = 0;
    pp.then(() => settled++, () => settled++);
    const pd = ctx.mgr.render(7, 800, 1);   // 暂停边界：显示请求到达
    p._worker.reply({ type: 'render-done', req, bitmap: new BitmapMock(), width: 8, height: 8 });
    await tick(); await tick();
    eq('3.1 在途结果恰好 settle 一次', settled, 1);
    eq('3.2 在途表已清', p._inflight.size, 0);
    ctx.flush_idle();
    await tick();
    eq('3.3 后续窗口不会二次 settle', settled, 1);
    d._worker.reply({ type: 'render-done', req: [...d._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'd3');
}

/* ══════════ 4. 解除节流不超车道并发上限 ══════════ */
console.log('\n=== 4. 解除节流仍受并发上限 ══════════');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const p = ctx.hosts.prefetch;
    ctx.mgr.set_throttled(true);
    const promises = [ctx.mgr.render(10, 800, 1, true), ctx.mgr.render(11, 800, 1, true), ctx.mgr.render(12, 800, 1, true)];
    ctx.flush_idle();
    eq('4.1 节流期间一个都不派发', posted(p._worker, 'render').length, 0);
    ctx.mgr.set_throttled(false);
    ctx.flush_idle();
    eq('4.2 解除后只派发一个', posted(p._worker, 'render').length, 1);
    ctx.flush_idle();
    eq('4.3 未完成前再排窗口也不超上限', posted(p._worker, 'render').length, 1);
    p._worker.reply({ type: 'render-done', req: [...p._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await tick(); await tick();
    ctx.flush_idle();
    eq('4.4 完成后下一条才派发', posted(p._worker, 'render').length, 2);
    p._worker.reply({ type: 'render-done', req: [...p._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await tick(); await tick();
    ctx.flush_idle();
    p._worker.reply({ type: 'render-done', req: [...p._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await Promise.all(promises.map((x, i) => settle(x, 'q' + i)));
}

/* ══════════ 5. 显示永远先派发 ══════════ */
console.log('\n=== 5. 显示先于预取 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pp = ctx.mgr.render(20, 800, 1, true);   // 预取的窗口先排队
    const pd = ctx.mgr.render(21, 800, 1);         // 显示随后到达
    ctx.flush_idle();
    eq('5.1 显示先派发', posted(d._worker, 'render').length, 1);
    eq('5.2 预取仍停放', posted(p._worker, 'render').length, 0);
    d._worker.reply({ type: 'render-done', req: [...d._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'd5');
    ctx.flush_idle();
    eq('5.3 显示完成后预取才派发', posted(p._worker, 'render').length, 1);
    p._worker.reply({ type: 'render-done', req: [...p._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pp, 'p5');
}

/* ══════════ 6. 所有权交接后 P 的表已清 ══════════ */
console.log('\n=== 6. 所有权交接 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pp = ctx.mgr.render(30, 800, 1, true);
    ctx.flush_idle();
    const preReq = [...p._inflight.keys()][0];
    ok('6.1 前置：预取持有该页', p._by_page.has(30) === true);
    const pd = ctx.mgr.render(30, 800, 2);
    ok('6.2 取消已发给预取 worker',
        p._worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === preReq));
    p._worker.reply({ type: 'render-error', req: preReq, cancelled: true });
    const sp = await settle(pp, 'handoff');
    no_timeout(sp, '6.3 预取 promise settle');
    eq('6.4 按取消语义', sp.e?.name, 'RenderingCancelledException');
    eq('6.5 预取在途表已清', p._inflight.size, 0);
    eq('6.6 预取的合流记录已清', p._by_page.has(30), false);
    eq('6.7 显示请求不受影响', d._inflight.size, 1);
    d._worker.reply({ type: 'render-done', req: [...d._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'd6');

    // 门面的 cancel_render 也必须到达预取车道（页面卸载不区分车道）
    const pp2 = ctx.mgr.render(31, 800, 1, true);
    ctx.flush_idle();
    const preReq2 = [...p._inflight.keys()][0];
    ctx.mgr.cancel_render(31);
    ok('6.8 门面 cancel_render 也到达预取',
        p._worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === preReq2));
    p._worker.reply({ type: 'render-error', req: preReq2, cancelled: true });
    await settle(pp2, 'handoff-2');
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
