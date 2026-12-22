/**
 * dual-render-arbiter.mjs —— 双渲染 worker 仲裁的执行型守卫
 *
 * 用真实的 PdfRenderLaneManager + 真实的 PdfRenderWorkerHost（各配一个假 Worker）
 * 跑起来验证：
 *   1. 显示车道有需求 → 预取停止派发（在途的自然跑完，不取消）；
 *   2. 显示空闲后预取才在空闲窗口恢复；恢复瞬间显示又来请求 → 再次暂停（竞态）；
 *   3. 预取不占显示车道的槽位/队列；
 *   4. 跨车道同页：显示接管时预取的请求被取消，迟到结果被显式丢弃；
 *   5. 占位不被预取阻塞；缩略图不进预取车道；
 *   6. 节流先压预取；字节闸门/槽位按车道独立；
 *   7. 关闭文档两条车道一起清零。
 *
 * 用法：node tests/dual-render-arbiter.mjs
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
    constructor() {
        this.posted = [];
        this.onmessage = null;
        this.terminated = false;
    }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;

class BitmapMock {
    constructor() { this.closed = false; }
    close() { this.closed = true; }
}

const mk_doc = () => ({ _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 });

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
    // 有界排空：每次空闲窗口最多派发一个任务，队列长时需要多轮。
    const flush_idle = () => {
        let n = 0;
        while (idle.length && n++ < 200) idle.shift()();
    };
    return { mgr, hosts, idle, flush_idle };
}

const reply_open = (worker) => {
    const open = worker.posted.filter(x => x.msg.type === 'open').pop();
    worker.reply({ type: 'opened', id: open.msg.id });
};
const posted = (worker, type) => worker.posted.filter(x => x.msg.type === type);

async function open_both(ctx) {
    const p = ctx.mgr.ensure_document(mk_doc());
    await tick();
    reply_open(ctx.hosts.display._worker);
    const opened = await p;
    ctx.flush_idle();         // 预取车道在空闲窗口懒创建并打开
    await tick();
    if (ctx.hosts.prefetch) {
        reply_open(ctx.hosts.prefetch._worker);
        await tick(); await tick();
    }
    return opened;
}

/* ══════════ 1. 显示优先：有需求时预取停止派发，空闲窗口也不派 ══════════ */
console.log('=== 1. 显示车道优先 ===');
{
    const ctx = mk_manager();
    eq('1.0 打开成功', await open_both(ctx), true);
    ok('1.0b 预取车道已创建且文档就绪', !!ctx.hosts.prefetch && ctx.mgr.lane_status().prefetch.ready === true);

    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pd = ctx.mgr.render(1, 800, 1);            // 显示在途
    const dReq1 = posted(d._worker, 'render').pop().msg.req;
    eq('1.1 显示请求立即派发', posted(d._worker, 'render').length, 1);

    const pp = ctx.mgr.render(2, 800, 1, true);      // 预渲染
    ctx.flush_idle();
    eq('1.2 显示在途时空闲窗口也不得派发预取', posted(p._worker, 'render').length, 0);
    eq('1.2b 预取请求停在停放队列里', p._queue.length, 1);

    d._worker.reply({ type: 'render-done', req: dReq1, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'display-1');
    ctx.flush_idle();
    eq('1.3 显示空闲后预取恢复派发', posted(p._worker, 'render').length, 1);

    // 竞态：恢复瞬间显示又来请求 → 再次暂停
    const pd2 = ctx.mgr.render(3, 800, 1);
    const dReq2 = posted(d._worker, 'render').pop().msg.req;
    const pp2 = ctx.mgr.render(4, 800, 1, true);
    ctx.flush_idle();
    eq('1.4 显示再次到达后预取不再派发新任务', posted(p._worker, 'render').length, 1);
    ok('1.4b 已在途的预取没有被取消（用户口径：自然跑完）',
        !posted(p._worker, 'cancel').length);
    eq('1.4c 预取仍只有 1 个在途', p._inflight.size, 1);

    // 预取在途完成 → 也不得继续派发（显示仍忙）
    const pInFlight = [...p._inflight.keys()][0];
    p._worker.reply({ type: 'render-done', req: pInFlight, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pp, 'prefetch-1');
    ctx.flush_idle();
    eq('1.5 预取完成时显示仍忙 → 下一条继续停放', posted(p._worker, 'render').length, 1);
    eq('1.5b 停放队列保留', p._queue.length, 1);

    d._worker.reply({ type: 'render-done', req: dReq2, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd2, 'display-2');
    ctx.flush_idle();
    eq('1.6 显示再次空闲后恢复', posted(p._worker, 'render').length, 2);
    const lastPre = [...p._inflight.keys()][0];
    p._worker.reply({ type: 'render-done', req: lastPre, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pp2, 'prefetch-2');
}

/* ══════════ 2. 预取不占显示车道的槽位/队列 ══════════ */
console.log('\n=== 2. 车道资源互不占用 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;

    ctx.mgr.render(10, 800, 1, true);
    eq('2.0 预取只在空闲窗口派发（同步不派发）', posted(p._worker, 'render').length, 0);
    ctx.flush_idle();
    eq('2.1 预取占满自己的在途槽位', p._inflight.size, 1);
    eq('2.1b 预取车道总并发上限为 1（节流）', p._max_inflight, 1);
    eq('2.1c 预取车道预渲染并发上限为 1', p._prerender_max_inflight, 1);

    const pd = ctx.mgr.render(11, 800, 1);          // 显示请求
    eq('2.2 预取满载时显示请求照样立即派发', posted(d._worker, 'render').length, 1);
    eq('2.3 显示请求没有排进预取队列', p._queue.length, 0);

    // 占位路径（is_prerender=false）同样不被预取阻塞
    const pd2 = ctx.mgr.render(12, 800, 0.5);
    eq('2.4 占位（0.5x 可见页）也不被预取阻塞', posted(d._worker, 'render').length, 2);

    const [dReqA, dReqB] = posted(d._worker, 'render').map(x => x.msg.req);
    d._worker.reply({ type: 'render-done', req: dReqA, bitmap: new BitmapMock(), width: 8, height: 8 });
    d._worker.reply({ type: 'render-done', req: dReqB, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'd-10'); await settle(pd2, 'd-11');
}

/* ══════════ 3. 跨车道同页：显示接管 + 迟到结果丢弃 ══════════ */
console.log('\n=== 3. 跨车道同页接管 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;

    const pp = ctx.mgr.render(5, 800, 1, true);
    ctx.flush_idle();
    const preReq = posted(p._worker, 'render').pop()?.msg.req;
    eq('3.1 前置：预取在途', p._inflight.size, 1);

    const pd = ctx.mgr.render(5, 800, 2);            // 同页变为可见，显示接管
    const dReq = posted(d._worker, 'render').pop().msg.req;
    ok('3.2 预取的在途请求被取消（cancel 发给预取 worker）',
        p._worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === preReq));
    eq('3.3 显示车道照常派发', posted(d._worker, 'render').length, 1);
    eq('3.4 预取取消不触发显示车道的重启预算', d._crash_times.length, 0);
    eq('3.5 预取的崩溃预算也没动（取消不是崩溃）', p._crash_times.length, 0);

    const late = new BitmapMock();
    p._worker.reply({ type: 'render-error', req: preReq, cancelled: true });
    const sp = await settle(pp, 'prefetch-cancelled');
    no_timeout(sp, '3.6 被接管的预取请求 settle');
    eq('3.7 按取消语义结束', sp.e?.name, 'RenderingCancelledException');

    // 迟到位图（宿主已无接收者）必须显式释放
    p._worker.reply({ type: 'render-done', req: preReq, bitmap: late, width: 8, height: 8 });
    eq('3.8 迟到位图被显式 close（不常驻）', late.closed, true);

    d._worker.reply({ type: 'render-done', req: dReq, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'display-5');
}

/* ══════════ 4. 缩略图不进预取车道 ══════════ */
console.log('\n=== 4. 缩略图归属 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pt = ctx.mgr.render(7, 400, 1, false, 0, { lane: 'thumb' });
    eq('4.1 缩略图在显示车道派发', posted(d._worker, 'render').filter(x => x.msg.pageNum === 7).length, 1);
    eq('4.2 预取车道一条都没有', posted(p._worker, 'render').filter(x => x.msg.pageNum === 7).length, 0);
    ok('4.3 cancel_thumb 命中显示车道缩略图通道', ctx.mgr.cancel_thumb(7) === true);
    d._worker.reply({ type: 'render-error', req: posted(d._worker, 'render').find(x => x.msg.pageNum === 7).msg.req, cancelled: true });
    await settle(pt, 'thumb');
}

/* ══════════ 5. 节流先压预取 ══════════ */
console.log('\n=== 5. 节流先压预取 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    ctx.mgr.set_throttled(true);
    eq('5.1 节流把显示并发降到 1', d._max_inflight, 1);
    const pp = ctx.mgr.render(20, 800, 1, true);
    ctx.flush_idle();
    eq('5.2 节流期间预取不派发', posted(p._worker, 'render').length, 0);
    const pd = ctx.mgr.render(21, 800, 1);
    eq('5.3 显示照常派发', posted(d._worker, 'render').length, 1);
    d._worker.reply({ type: 'render-done', req: posted(d._worker, 'render')[0].msg.req, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pd, 'throttle-d');
    ctx.flush_idle();
    eq('5.3b 显示已空闲但仍在节流：预取不派发', posted(p._worker, 'render').length, 0);
    ctx.mgr.set_throttled(false);
    ctx.flush_idle();
    eq('5.4 解除节流后预取恢复', posted(p._worker, 'render').length, 1);
    p._worker.reply({ type: 'render-done', req: posted(p._worker, 'render')[0].msg.req, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(pp, 'throttle-p');
}

/* ══════════ 6. 字节闸门按车道独立 ══════════ */
console.log('\n=== 6. 字节闸门/上限按车道独立 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const MB = 1024 * 1024;
    ctx.mgr.set_inflight_byte_cap(96 * MB);
    eq('6.1 显示拿到大头', d._max_inflight_bytes, 72 * MB);
    eq('6.2 预取拿到小份', p._max_inflight_bytes, 24 * MB);
    ok('6.3 两者之和不超过阅读器给的上限', d._max_inflight_bytes + p._max_inflight_bytes <= 96 * MB);

    // 预取被自己的字节闸门挡住（单条 20MB 先派发，第二条 20MB 超 24MB 且槽位已满）
    const p1 = ctx.mgr.render(30, 800, 1, true, 0, { est_bytes: 20 * MB });
    ctx.flush_idle();
    const p1Req = posted(p._worker, 'render')[0].msg.req;
    const p2 = ctx.mgr.render(31, 800, 1, true, 0, { est_bytes: 20 * MB });
    ctx.flush_idle();
    eq('6.4 预取第二条不派发', posted(p._worker, 'render').length, 1);

    const pd = ctx.mgr.render(32, 800, 1, false, 0, { est_bytes: 60 * MB });
    eq('6.5 显示车道不受预取字节闸门影响，照常派发', posted(d._worker, 'render').length, 1);

    p._worker.reply({ type: 'render-done', req: p1Req, bitmap: new BitmapMock(), width: 8, height: 8 });
    d._worker.reply({ type: 'render-done', req: posted(d._worker, 'render')[0].msg.req, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(p1, 'bytes-p1'); await settle(pd, 'bytes-d');
    ctx.flush_idle();
    eq('6.6 预取第一条完成后第二条派发', posted(p._worker, 'render').length, 2);
    p._worker.reply({ type: 'render-done', req: posted(p._worker, 'render')[1].msg.req, bitmap: new BitmapMock(), width: 8, height: 8 });
    await settle(p2, 'bytes-p2');
}

/* ══════════ 7. 关闭文档两条车道一起清零 ══════════ */
console.log('\n=== 7. 关闭双清零 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pp = ctx.mgr.render(41, 800, 1, true);
    ctx.flush_idle();
    const pd = ctx.mgr.render(40, 800, 1);
    eq('7.1 前置：两条车道都有在途', [d._inflight.size, p._inflight.size].join('/'), '1/1');

    ctx.mgr.close_document();
    eq('7.2 显示车道在途清空', d._inflight.size, 0);
    eq('7.3 预取车道在途清空', p._inflight.size, 0);
    eq('7.4 显示字节账本归零', d._inflight_bytes, 0);
    eq('7.5 预取字节账本归零', p._inflight_bytes, 0);
    eq('7.6 两条车道队列清空', [d._queue.length, p._queue.length].join('/'), '0/0');
    const sd = await settle(pd, 'close-d');
    const sp = await settle(pp, 'close-p');
    no_timeout(sd, '7.7 显示请求 settle'); no_timeout(sp, '7.8 预取请求 settle');
}

/* ══════════ 8. 换文档：旧 open 的迟到回调不得断链 ══════════ */
console.log('\n=== 8. 换文档 ===');
{
    const ctx = mk_manager();
    const docA = mk_doc('a');
    const docB = mk_doc('b');
    const pa = ctx.mgr.ensure_document(docA);
    await tick();
    reply_open(ctx.hosts.display._worker);
    eq('8.0 文档 A 显示打开', await pa, true);
    ctx.flush_idle();                 // 预取 A 的 open 已发出
    await tick();
    const p = ctx.hosts.prefetch;
    eq('8.0b 预取 A 的 open 已发出（故意不回复）', posted(p._worker, 'open').length, 1);

    const pb = ctx.mgr.ensure_document(docB);
    await tick();
    reply_open(ctx.hosts.display._worker);
    eq('8.1 显示换到 B', await pb, true);
    ctx.flush_idle();                 // 预取关闭 A、准备打开 B（旧 A open 仍在途）
    await tick(); await tick();
    ctx.flush_idle();                 // 旧 open 的迟到回调续排的窗口
    await tick();

    const opens = posted(p._worker, 'open');
    eq('8.2 换文档后预取重新发出 open（不被旧 open 的回调卡死）', opens.length, 2);
    eq('8.3 新 open 指向 B', opens[1]?.msg.url, docB._vpPdfUrl);
    reply_open(p._worker);
    await tick(); await tick();
    eq('8.4 预取就绪', ctx.mgr.lane_status().prefetch.ready, true);
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
