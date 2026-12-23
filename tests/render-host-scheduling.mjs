/**
 * render-host-scheduling.mjs —— 渲染宿主「插队 / 合流 / 抢占 / 取消」的执行型守卫
 *
 * 直接实例化**真实的** PdfRenderWorkerHost（假 Worker 只记录 postMessage），
 * 逐条驱动调度并断言记账不变量。这些行为只有跑起来才看得见：
 *  - 同页合流：旧请求作废，但旧请求晚到时绝不能反过来取消新请求（seq 守卫）；
 *  - 在途合流：向 worker 发 cancel 后槽位立即释放、新请求直接派发（不等 render-error）；
 *  - 抢占：可见页到达且槽位满 → 先牺牲缩略图，再牺牲最新预渲染；
 *  - 队列上限：只按预渲染计数，被丢的请求按取消语义拒绝且清 _by_page；
 *  - 字节闸门：在途位图超上限时让出派发，但至少放行一条；
 *  - cancel_render / cancel_thumb / cancel_queued_prerenders 的通道隔离；
 *  - worker 崩溃：全部在途按取消语义拒绝，之后快速失败。
 *
 * 用法：node tests/render-host-scheduling.mjs
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};
const failures = [];
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

// 真实宿主模块只依赖 open-trace（Node 安全）；Worker 只在 _ensure_worker 里用到，
// 本测试直接注入 _worker，但仍给它一个构造器避免 available=false。
globalThis.Worker = class FakeWorkerCtor { postMessage() {} terminate() {} };
// 变异测试把宿主源码复制到临时目录再改坏它：通过 RENDER_HOST_SRC 指过去。
// 默认仍加载仓库里的真实文件。
const host_url = process.env.RENDER_HOST_SRC
    ? pathToFileURL(process.env.RENDER_HOST_SRC).href
    : new URL('../src/modules/pdf/render-worker-host.js', import.meta.url).href;
const { PdfRenderWorkerHost } = await import(host_url + '?t=' + Date.now());

class FakeWorker {
    constructor() { this.sent = []; this.terminated = false; }
    postMessage(msg) { this.sent.push(msg); }
    terminate() { this.terminated = true; }
    cancels() { return this.sent.filter((m) => m?.type === 'cancel'); }
    renders() { return this.sent.filter((m) => m?.type === 'render'); }
}

function mkHost() {
    const h = new PdfRenderWorkerHost();
    h.available = true;
    h._worker = new FakeWorker();
    return h;
}

/** 跟踪一个 promise 的结局（宿主自己会挂 noop catch，不会产生未处理拒绝） */
function track(p) {
    const s = { settled: false, value: null, error: null };
    p.then((v) => { s.settled = true; s.value = v; }, (e) => { s.settled = true; s.error = e; });
    return s;
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const isCancelled = (s) => s.error?.name === 'RenderingCancelledException';

// ===== 1. 排队中的同页合流 =====
{
    const h = mkHost();
    h._max_inflight = 0;                       // 只入队不派发
    const a = track(h.render(1, 800, 1));
    const b = track(h.render(1, 800, 1));
    await flush();
    ok('旧排队请求按取消语义拒绝', isCancelled(a));
    eq('新请求接管该页的合流键', h._by_page.get(1)?.toString?.() !== undefined, true);
    h._max_inflight = 2;
    h._drain();
    eq('新请求被派发', h._worker.renders().length, 1);
    h._on_message({ type: 'render-done', req: h._worker.renders()[0].req, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    ok('新请求正常结算', b.settled && !b.error);
}

// ===== 2. 旧请求晚到：绝不取消更新的请求 =====
{
    const h = mkHost();
    h._max_inflight = 2;
    const pNew = track(h.render(1, 800, 1, false, 0, { render_seq: 5 }));
    const reqNew = h._worker.renders()[0].req;
    const pOld = track(h.render(1, 800, 1, false, 0, { render_seq: 3 }));
    await flush();
    ok('晚到的旧请求被作废', isCancelled(pOld));
    eq('没有向 worker 发 cancel', h._worker.cancels().length, 0);
    eq('合流键仍指向新请求', h._by_page.get(1), reqNew);
    h._on_message({ type: 'render-done', req: reqNew, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    ok('新请求不受影响', pNew.settled && !pNew.error);
}

// ===== 3. 在途合流：cancel 后槽位释放，新请求接上 =====
{
    const h = mkHost();
    h._max_inflight = 1;
    const p5 = track(h.render(1, 800, 1, false, 0, { render_seq: 5 }));
    const req5 = h._worker.renders()[0].req;
    const p6 = track(h.render(1, 800, 1, false, 0, { render_seq: 6 }));
    await flush();
    eq('向 worker 取消在途旧请求', h._worker.cancels().map((m) => m.req).join(), String(req5));
    // 旧 inflight 请求被立即挤掉：槽位释放，新请求直接派发，不再排队等 worker 回复
    eq('新请求立即被派发（不再排队）', h._worker.renders().length, 2);
    const req6 = h._worker.renders()[1].req;
    // 旧请求已在合流时被 reject（不等 worker 回复）
    ok('旧请求按取消拒绝', isCancelled(p5));
    // worker 对旧请求的迟到回复已无人接收（位图会被丢弃），不影响新请求
    h._on_message({ type: 'render-done', req: req6, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    ok('新请求正常结算', p6.settled && !p6.error);
}

// ===== 4. 抢占：可见页优先牺牲缩略图，再牺牲最新预渲染 =====
{
    const h = mkHost();
    h._max_inflight = 2;
    h.render(2, 800, 1, false, 0, { lane: 'thumb' });
    const thumbReq = h._worker.renders()[0].req;
    h.render(3, 800, 1, true);
    const preReq = h._worker.renders()[1].req;
    const vis = track(h.render(1, 800, 1));
    await flush();
    eq('先取消缩略图', h._worker.cancels().map((m) => m.req).join(), String(thumbReq));
    // L3 修复：被抢占的缩略图当场释放槽位，可见页不再等它的取消确认。
    eq('可见页排队等待槽位', h._worker.renders().length, 3);
    h._on_message({ type: 'render-error', req: thumbReq, cancelled: true });
    await flush();
    eq('槽位释放后可见页立即派发', h._worker.renders().length, 3);
    eq('派发的是可见页', h._worker.renders()[2].pageNum, 1);
    h._on_message({ type: 'render-error', req: preReq, cancelled: true });
    h._on_message({ type: 'render-done', req: h._worker.renders()[2].req, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    ok('可见页正常结算', vis.settled && !vis.error);
    // 第二轮：没有缩略图时牺牲最新预渲染
    const h2 = mkHost();
    h2._max_inflight = 1;
    h2.render(3, 800, 1, true);
    const pre1 = h2._worker.renders()[0].req;
    h2.render(1, 800, 1);
    await flush();
    eq('无缩略图时撤销最新预渲染', h2._worker.cancels().map((m) => m.req).join(), String(pre1));
    // 预渲染并发闸门：两个槽位里最多一个给预渲染，永远给正文留一个
    const h3 = mkHost();
    h3._max_inflight = 2;
    h3.render(1, 800, 1, true);
    h3.render(2, 800, 1, true);
    await flush();
    eq('预渲染最多一个在途', h3._worker.renders().length, 1);
}

// ===== 5. 预渲染队列上限只按预渲染计数 =====
{
    const h = mkHost();
    h._max_inflight = 0;                       // 全部留在队列
    h._prerender_queue_max = 2;
    const p1 = track(h.render(1, 800, 1, true));
    const p2 = track(h.render(2, 800, 1, true));
    const vis = track(h.render(9, 800, 1));    // 正文请求插队首，不参与上限计数
    const p3 = track(h.render(3, 800, 1, true)); // 超上限：丢最旧预渲染
    await flush();
    ok('最旧预渲染被丢弃', isCancelled(p1));
    eq('被丢的页清掉合流键', h._by_page.has(1), false);
    eq('正文请求没被误杀', h._by_page.get(9) !== undefined, true);
    ok('其余预渲染仍在排队', !p2.settled && !p3.settled && !vis.settled);
}

// ===== 6. 在途字节闸门 =====
{
    const h = mkHost();
    h._max_inflight = 2;
    h.set_inflight_byte_cap(100);
    const a = track(h.render(1, 800, 1, false, 0, { est_bytes: 60 }));
    const b = track(h.render(2, 800, 1, false, 0, { est_bytes: 60 }));
    await flush();
    eq('第二页因字节上限让出', h._worker.renders().length, 1);
    h._on_message({ type: 'render-done', req: h._worker.renders()[0].req, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    eq('在途清零后继续派发', h._worker.renders().length, 2);
    ok('第一页已结算', a.settled && !a.error && !b.settled);
    h._on_message({ type: 'render-done', req: h._worker.renders()[1].req, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    ok('第二页已结算', b.settled && !b.error);
}

// ===== 7. cancel_queued_prerenders 保留可见页 =====
{
    const h = mkHost();
    h._max_inflight = 0;
    const keep = track(h.render(2, 800, 1, true));   // 页索引 1
    const drop = track(h.render(3, 800, 1, true));   // 页索引 2
    h.cancel_queued_prerenders(new Set([1]));
    await flush();
    ok('可见页的排队预渲染被保留', !keep.settled);
    ok('其余排队预渲染被取消', isCancelled(drop));
}

// ===== 8. 三条取消通道互不串线 =====
{
    const h = mkHost();
    h._max_inflight = 0;
    const main = track(h.render(7, 800, 1));                 // key = 7
    const thumb = track(h.render(7, 240, 1, false, 0, { lane: 'thumb' })); // key = thumb:7
    eq('正文请求可查询', h.has_page_request(7), true);
    h.cancel_thumb(7);
    await flush();
    ok('cancel_thumb 只动缩略图', isCancelled(thumb) && !main.settled);
    h.cancel_render(7);
    await flush();
    ok('cancel_render 只动正文', isCancelled(main));
    eq('取消后不再有该页请求', h.has_page_request(7), false);
}

// ===== 8b. 取消在途请求：槽位立即释放，排队请求立刻接上 =====
// worker 可能卡死（永不回复），取消若只 postMessage 不释放槽位，
// 后续每一页都排在焊死的槽位前，整屏空白。
{
    const h = mkHost();
    h._max_inflight = 1;
    const a = track(h.render(1, 800, 1));
    const b = track(h.render(2, 800, 1));      // 槽位满：排队
    await flush();
    eq('第二页在排队', h._worker.renders().length, 1);
    h.cancel_render(1);
    await flush();
    ok('取消的在途请求按取消语义拒绝', isCancelled(a));
    eq('槽位释放后排队请求立即派发', h._worker.renders().length, 2);
    eq('派发的是排队的那页', h._worker.renders()[1].pageNum, 2);
    h._on_message({ type: 'render-done', req: h._worker.renders()[1].req, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    ok('排队请求正常结算', b.settled && !b.error);
    // 卡死请求的迟到回复：无人接收，不得影响任何账本
    h._on_message({ type: 'render-done', req: h._worker.renders()[0].req, width: 8, height: 8, pageW: 8, pageH: 8, bitmap: null });
    await flush();
    eq('迟到回复后无在途残留', h._inflight.size, 0);
    eq('迟到回复后合流表干净', h._by_page.size, 0);
    eq('迟到回复后字节账本归零', h._inflight_bytes, 0);
}

// ===== 9. worker 崩溃：在途按结构化错误拒绝，首次崩溃有界重启而非永久禁用 =====
// 有界重启是本分支的既定语义（AGENTS.md：每车道 60s 内两次才禁用）：
// 一次崩溃就 available=false 会让之后每一页都回退主线程全分辨率栅格化。
{
    const h = mkHost();
    h._max_inflight = 2;
    const a = track(h.render(1, 800, 1));
    h._on_worker_down('boom');
    await flush();
    ok('在途请求按崩溃语义拒绝（可重试）',
        a.error?.name === 'WorkerCrashedError' && a.error?.retryable === true,
        a.error?.name);
    eq('首次崩溃不永久禁用（退避后按需重启）', h.available, true);
    eq('崩溃后登记了重启等待', h._restart_not_before > 0, true);
    let err = null;
    await h.render(2, 800, 1).catch((e) => { err = e; });
    ok('退避期间的新请求快速失败（可重试）',
        err instanceof Error && err.name === 'WorkerRestartingError', err?.name);
    // 同一时间窗内第二次崩溃 → 彻底禁用（此后不再重启）。
    h._worker = new FakeWorker();
    h._on_worker_down('boom again');
    await flush();
    eq('同一窗口内第二次崩溃后禁用', h.available, false);
    let err2 = null;
    await h.render(3, 800, 1).catch((e) => { err2 = e; });
    ok('禁用后新请求快速失败', err2 instanceof Error && !err2.name.startsWith('Rendering'), err2?.name);
}

// ===== 10. 渲染线程打开失败：本会话内快速失败（不再反复投递字节） =====
{
    const h = mkHost();
    const doc = { _vpPdfUrl: null, getData: async () => new Uint8Array([1, 2, 3]) };
    h._worker.postMessage = function (msg) {
        this.sent.push(msg);
        Promise.resolve().then(() => h._on_message({ type: 'open-error', id: msg.id, error: 'nope' }));
    };
    eq('首次打开失败返回 false', await h.ensure_document(doc), false);
    eq('第二次按文档身份快速失败', await h.ensure_document(doc), false);
    eq('只投递过一次打开消息', h._worker.sent.filter((m) => m.type === 'open').length, 1);
}

console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (fail) process.exitCode = 1;
