/**
 * dual-worker-crash-isolation.mjs —— 两条渲染车道的故障隔离
 *
 * 执行真实的 PdfRenderLaneManager + 真实的 PdfRenderWorkerHost（假 Worker），验证：
 *   1. 预取崩溃：显示车道的在途 promise、worker、崩溃预算全不受影响；
 *   2. 预取有界重启：退避后下一次需求重开文档，恢复派发；
 *   3. 预取两次崩溃只禁用预取，显示仍可用；
 *   4. 显示崩溃：预取立即停止派发（但不终止其 worker），显示有界重启后恢复；
 *   5. 看门狗按车道归属：显示的超时只终止显示线程；
 *   6. 打开中崩溃只作废本车道（另一车道的 open 照常完成）；
 *   7. 关闭中崩溃两条车道一起清零，且不会永久失效。
 *
 * 用法：node tests/dual-worker-crash-isolation.mjs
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

const mk_doc = (tag = 'a') => ({ _vpPdfUrl: 'http://127.0.0.1:9999/token-' + tag, _vpRangeChunk: 65536 });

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

const reply_open = (worker) => {
    const open = worker.posted.filter(x => x.msg.type === 'open').pop();
    worker.reply({ type: 'opened', id: open.msg.id });
};

async function open_both(ctx, doc = mk_doc()) {
    const p = ctx.mgr.ensure_document(doc);
    await tick();
    reply_open(ctx.hosts.display._worker);
    const opened = await p;
    ctx.flush_idle();
    await tick();
    reply_open(ctx.hosts.prefetch._worker);
    await tick(); await tick();
    return opened;
}

/* ══════════ 1. 预取崩溃：显示完全不受影响 ══════════ */
console.log('=== 1. 预取崩溃不影响显示 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pp = ctx.mgr.render(2, 800, 1, true);
    ctx.flush_idle();
    const pd = ctx.mgr.render(1, 800, 1);
    eq('1.1 前置：两条车道各 1 个在途', [d._inflight.size, p._inflight.size].join('/'), '1/1');
    const oldWorker = p._worker;

    p._on_worker_down('boom');

    const sp = await settle(pp, 'p-crash');
    no_timeout(sp, '1.2 预取在途请求 settle');
    eq('1.3 预取在途按崩溃语义拒绝', sp.e?.name, 'WorkerCrashedError');
    eq('1.4 预取 worker 被终止', oldWorker.terminated, true);
    eq('1.5 预取记一次崩溃', p._crash_times.length, 1);
    eq('1.6 预取仍可用（第一次崩溃不判死刑）', p.available, true);
    ok('1.7 预取进入退避窗口', p.is_restarting() === true);
    eq('1.8 显示车道在途 promise 不受影响', d._inflight.size, 1);
    eq('1.9 显示 worker 未被终止', d._worker.terminated, false);
    eq('1.10 显示崩溃预算未被污染', d._crash_times.length, 0);
    eq('1.11 显示仍可用', d.available, true);
    eq('1.13 预取崩溃后 ready 复位（不得继续往坏线程派发）',
        ctx.mgr.lane_status().prefetch.ready, false);

    d._worker.reply({ type: 'render-done', req: [...d._inflight.keys()][0], bitmap: new BitmapMock(), width: 8, height: 8 });
    const sd = await settle(pd, 'd-render');
    no_timeout(sd, '1.12 显示请求正常完成');
}

/* ══════════ 2. 预取有界重启：退避后按需恢复 ══════════ */
console.log('\n=== 2. 预取有界重启 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const p = ctx.hosts.prefetch;
    let now = 1000000;
    p._now = () => now;
    p._on_worker_down('boom');
    eq('2.1 前置：退避中', p.is_restarting(), true);

    now += 5000;   // 越过退避
    ctx.mgr.render(3, 800, 1, true);   // 新需求触发懒重启
    ctx.flush_idle();                  // 空闲窗口：重开文档
    await tick();
    ok('2.2 预取重新创建了 worker', !!p._worker);
    reply_open(p._worker);
    await tick(); await tick();
    ctx.flush_idle();
    eq('2.3 文档重开成功后恢复派发',
        p._worker.posted.filter(x => x.msg.type === 'render').length, 1);
}

/* ══════════ 3. 预取两次崩溃只禁用预取 ══════════ */
console.log('\n=== 3. 预取耗尽预算只降级预取 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    p._on_worker_down('boom-1');
    // 退避后重建一个新 worker，再来一次崩溃
    p._worker = new FakeWorker();
    p._on_worker_down('boom-2');
    eq('3.1 第二次崩溃后预取被禁用', p.available, false);
    eq('3.2 显示车道仍可用', d.available, true);
    eq('3.3 显示崩溃预算仍为 0', d._crash_times.length, 0);
    eq('3.4 门面可用性由显示车道决定', ctx.mgr.available, true);

    const pp = ctx.mgr.render(4, 800, 1, true);
    ctx.flush_idle();
    const sp = await settle(pp, 'p-disabled');
    no_timeout(sp, '3.5 预取禁用后的预渲染请求 settle');
    eq('3.6 按取消语义静默结束（不抢占显示）', sp.e?.name, 'RenderingCancelledException');
    eq('3.7 显示车道没有替它渲染',
        d._worker.posted.filter(x => x.msg.type === 'render').length, 0);
}

/* ══════════ 4. 显示崩溃：预取停止，显示有界重启 ══════════ */
console.log('\n=== 4. 显示崩溃优先停预取 ===');
{
    const ctx = mk_manager();
    const doc = mk_doc();
    await open_both(ctx, doc);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    let now = 2000000;
    d._now = () => now;
    p._now = () => now;
    const oldPWorker = p._worker;

    d._on_worker_down('display-boom');
    eq('4.1 显示记一次崩溃', d._crash_times.length, 1);
    eq('4.2 预取未被终止', oldPWorker.terminated, false);
    eq('4.3 预取崩溃预算未动', p._crash_times.length, 0);
    eq('4.4 显示进入退避', d.is_restarting(), true);

    ctx.mgr.render(6, 800, 1, true);   // 预取有需求
    ctx.flush_idle();
    eq('4.5 显示崩溃期间预取不派发', p._worker.posted.filter(x => x.msg.type === 'render').length, 0);

    now += 5000;
    const reopen = ctx.mgr.ensure_document(doc);
    await tick();
    ok('4.6 显示按需重建 worker', !!d._worker);
    reply_open(d._worker);
    const sd = await settle(reopen, 'display-reopen');
    no_timeout(sd, '4.7 显示重开 settle');
    eq('4.8 显示重开成功', sd.v, true);
    ctx.flush_idle();
    eq('4.9 显示恢复后预取才恢复', p._worker.posted.filter(x => x.msg.type === 'render').length, 1);
}

/* ══════════ 5. 看门狗按车道归属 ══════════ */
console.log('\n=== 5. 看门狗不跨车道 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    ctx.mgr.render(8, 800, 1, true);
    ctx.flush_idle();
    ctx.mgr.render(7, 800, 1);
    eq('5.1 前置：两条车道各 1 个在途', [d._inflight.size, p._inflight.size].join('/'), '1/1');
    const pWorker = p._worker;
    const pEntry = [...p._inflight.values()][0];
    const dEntry = [...d._inflight.values()][0];

    d._on_watchdog_grace_expired(dEntry, 'render');   // 显示的超时

    eq('5.2 显示的超时终止显示 worker', d._worker, null);
    ok('5.3 预取 worker 原样保留', p._worker === pWorker);
    eq('5.4 预取在途条目未被碰', p._inflight.size, 1);
    ok('5.5 预取的在途条目仍是同一个', [...p._inflight.values()][0] === pEntry);
    eq('5.6 预取没有记崩溃', p._crash_times.length, 0);
}

/* ══════════ 6. 打开中崩溃只作废本车道 ══════════ */
console.log('\n=== 6. 打开中崩溃只作废本车道 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const docD = mk_doc('d-open');
    const docP = mk_doc('p-open');

    const pd = d.ensure_document(docD);
    await tick();
    const pp = p.ensure_document(docP);
    await tick();
    p._on_worker_down('open-crash');

    const sp = await settle(pp, 'p-open');
    no_timeout(sp, '6.1 预取的 open settle');
    eq('6.2 预取的 open 返回不可用（被崩溃作废）', sp.v, false);

    const openD = d._worker.posted.filter(x => x.msg.type === 'open').pop();
    d._worker.reply({ type: 'opened', id: openD.msg.id });
    const sd = await settle(pd, 'd-open');
    no_timeout(sd, '6.3 显示的 open 不受影响');
    eq('6.4 显示的 open 成功', sd.v, true);
}

/* ══════════ 7. 关闭中崩溃双清 ══════════ */
console.log('\n=== 7. 关闭中崩溃双清 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pp = ctx.mgr.render(10, 800, 1, true);
    ctx.flush_idle();
    const pd = ctx.mgr.render(9, 800, 1);
    eq('7.1 前置：两条车道都有在途', [d._inflight.size, p._inflight.size].join('/'), '1/1');

    ctx.mgr.close_document();
    eq('7.2 显示在途清空', d._inflight.size, 0);
    eq('7.3 预取在途清空', p._inflight.size, 0);
    eq('7.4 显示字节账本归零', d._inflight_bytes, 0);
    eq('7.5 预取字节账本归零', p._inflight_bytes, 0);
    eq('7.6 队列全清', [d._queue.length, p._queue.length].join('/'), '0/0');

    // 关闭期间两条车道各报一次崩溃（迟到的 onerror/fatal 是真实可能性）
    d._worker && d._on_worker_down('crash-during-close');
    p._worker && p._on_worker_down('crash-during-close');

    eq('7.6b 关闭中崩溃后显示仍全清', [d._inflight.size, d._inflight_bytes].join('/'), '0/0');
    eq('7.6c 关闭中崩溃后预取仍全清', [p._inflight.size, p._inflight_bytes].join('/'), '0/0');
    const sd = await settle(pd, 'close-d');
    const sp = await settle(pp, 'close-p');
    no_timeout(sd, '7.7 显示请求 settle');
    no_timeout(sp, '7.8 预取请求 settle');
    ok('7.9 关闭中崩溃不会立刻把车道判死',
        d.available === true && p.available === true,
        `display=${d.available} prefetch=${p.available}`);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
