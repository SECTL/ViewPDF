/**
 * render-lane-scheduling.mjs -- 双渲染车道调度冗余的执行型探针
 *
 * 断言的是**正确行为**；当前代码里的真实缺陷会以失败告终（这是探针的目的）。
 * 每条 CLAIM 一行：measured = 实测，expected = 正确行为，CONFIRMED = 缺陷复现
 * （measured 与 expected 不符），NOT-CONFIRMED = 实测已符合预期（claim 不成立）。
 *
 * 覆盖的 claim：
 *   L1 measure 记账把排队项算作在途，一批 8 条只 settle 1 条，has_demand 永真
 *   L2 派发闸门关闭时空闲窗口自我续排（无限 gated drain）
 *   L3 可见页抢占只给缩略图发 cancel，不释放它的槽位/字节/承诺
 *   L4 cancel 落在 _get_page 与 render_tasks.set 之间时被丢弃，整页照样栅格化
 *   L5 measure 被路由到预取车道导致派发停滞（2026-12-26 决策 A 后恒走显示车道，
 *      该路由本身即回归；预取侧 measure 队列机制仍在，但管理器从不向其投递）
 *   L6 一次 measure 会按测量页号修剪**正文**页缓存
 *   L7 预取队列上限按 FIFO 淘汰，留下的是离目标最远的翻页预渲染
 *   L8 预取文档的 OPEN 不受显示车道闸门约束（显示在跑时照样 postMessage open）
 *
 * 执行方式：真实 PdfRenderLaneManager + 真实 PdfRenderWorkerHost（假 Worker），
 * 以及真实 render-worker.js 模块（Node 下 mock self / OffscreenCanvas / 一份
 * 自生成的极小 PDF；另补 pdf.js 6.5.438 需要而 Node 24 缺失的 Uint8Array#toHex
 * 与 Map/WeakMap#getOrInsertComputed 垫片，否则 open/render 全部失败、
 * L4/L6 场景拿空缓存空转）。绝不重写这些类。
 *
 * 用法：node tests/render-lane-scheduling.mjs
 */
import { PdfRenderLaneManager } from '../src/modules/pdf/render-lanes.js';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';

let pass = 0, fail = 0;
const failures = [];
const claims = [];

function check(label, cond, extra = '') {
    if (cond) { pass++; return true; }
    fail++;
    failures.push(label + (extra ? ' (' + extra + ')' : ''));
    return false;
}

function claim(id, name, expected, measured, confirmed) {
    claims.push({ id, name, expected, measured, confirmed });
    console.log(`CLAIM ${id} ${name} | measured=${measured} expected=${expected} | ${confirmed ? 'CONFIRMED' : 'NOT-CONFIRMED'}`);
}

const tick = () => new Promise(r => setTimeout(r, 0));
const settle = (p, label, ms = 200) => Promise.race([
    Promise.resolve(p).then(v => ({ v }), e => ({ e })),
    new Promise(r => setTimeout(() => r({ timeout: label }), ms)),
]);
const settled_ok = (s) => !s || !('timeout' in s);

/* ══════════════════ 车道宿主夹具（真实类 + 假 Worker） ══════════════════ */

class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
class BitmapMock { constructor() { this.closed = false; } close() { this.closed = true; } }

const mk_doc = () => ({ _vpPdfUrl: 'http://127.0.0.1:9999/token', _vpRangeChunk: 65536 });
const posted = (w, type) => w.posted.filter(x => x.msg.type === type);

function mk_manager() {
    const idle = [];
    const hosts = {};
    let idle_scheduled_total = 0;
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
        idle_schedule: (cb) => { idle_scheduled_total++; idle.push(cb); return idle.length; },
    });
    // 有界排空：每次空闲窗口最多派发一个任务，队列长时需要多轮。
    const flush_idle = () => { let n = 0; while (idle.length && n++ < 200) idle.shift()(); };
    return { mgr, hosts, idle, flush_idle, idle_total: () => idle_scheduled_total };
}

const reply_open = (worker) => {
    const open = posted(worker, 'open').pop();
    worker.reply({ type: 'opened', id: open.msg.id });
};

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

const reply_render_done = (host, req, bitmap = new BitmapMock()) =>
    host._worker.reply({ type: 'render-done', req, bitmap, width: 8, height: 8 });

/* ══════════════════ L1 measure 记账饿死预取车道 ══════════════════ */
console.log('=== L1 measure 记账 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display;
    // render-hosts.js:184-186 的批量回填：一次 8 条并发 measure。
    const measures = [];
    for (let i = 1; i <= 8; i++) measures.push(d.measure(i));
    const replied = new Set();
    for (let round = 0; round < 32; round++) {
        const dispatched = posted(d._worker, 'measure').filter(m => !replied.has(m.msg.req));
        if (!dispatched.length) break;
        for (const m of dispatched) {
            replied.add(m.msg.req);
            d._worker.reply({ type: 'measured', req: m.msg.req, width: 200, height: 200 });
        }
        await tick();
    }
    const results = await Promise.all(measures.map((p, i) => settle(p, 'm' + i, 100)));
    const settled = results.filter(settled_ok).length;
    const dispatched = posted(d._worker, 'measure').length;
    const demand = d.has_demand();
    const busy = ctx.mgr._display_busy();
    const pending_left = d._measure_pending.size;
    const queued_left = d._measure_queue.length;

    // 后果：显示车道 has_demand 永真 → 预取派发闸门永久关闭。
    const pp = ctx.mgr.render(9, 800, 1, true);
    if (ctx.idle.length) ctx.idle.shift()();
    else ctx.flush_idle();
    const pre_dispatched = posted(ctx.hosts.prefetch._worker, 'render').length;

    check('L1 8 条 measure 全部 settle', settled === 8, `settled=${settled}`);
    check('L1 全部 settle 后 has_demand=false', demand === false);
    check('L1 全部 settle 后 _display_busy=false', busy === false);
    check('L1 预取请求能被派发', pre_dispatched === 1, `dispatched=${pre_dispatched}`);
    claim('L1', 'measure 记账饿死预取车道',
        'settled=8/8, has_demand=false, display_busy=false, prefetch_dispatched=1',
        `settled=${settled}/8, dispatched=${dispatched}, pending_left=${pending_left}, queued_left=${queued_left}, has_demand=${demand}, display_busy=${busy}, prefetch_dispatched=${pre_dispatched}`,
        settled < 8 || demand === true);

    ctx.mgr.close_document();
    await settle(pp, 'l1-prefetch');
}

/* ══════════════════ L2 空闲窗口自我续排 ══════════════════ */
console.log('\n=== L2 空闲窗口自我续排 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pd = ctx.mgr.render(1, 800, 1);      // 显示在途 → 闸门关闭
    let gated = 0;
    const orig_notify = p._notify_state.bind(p);
    p._notify_state = (type) => { if (type === 'gated') gated++; orig_notify(type); };
    const pp = ctx.mgr.render(2, 800, 1, true); // 预取排队
    const gated_after_request = gated;
    const idle_after_request = ctx.idle.length;
    let windows = 0;
    while (ctx.idle.length && windows < 20) { ctx.idle.shift()(); windows++; }
    const gated_from_windows = gated - gated_after_request;
    const idle_after_windows = ctx.idle.length;

    check('L2 闸门关闭时不再自我续排', idle_after_windows === 0, `idle=${idle_after_windows}`);
    check('L2 窗口不再重复产生 gated drain', gated_from_windows === 0, `gated=${gated_from_windows}`);
    claim('L2', '空闲窗口自我续排 busy loop',
        'windows=0..1, gated_from_windows=0, idle_pending=0',
        `windows=${windows}, gated_after_request=${gated_after_request}, gated_from_windows=${gated_from_windows}, idle_after_request=${idle_after_request}, idle_pending=${idle_after_windows}`,
        gated_from_windows > 0 || idle_after_windows > 0);

    reply_render_done(d, [...d._inflight.keys()][0]);
    await settle(pd, 'l2-display');
    ctx.flush_idle();
    const pre_req = [...p._inflight.keys()][0];
    if (pre_req != null) reply_render_done(p, pre_req);
    await settle(pp, 'l2-prefetch');
}

/* ══════════════════ L3 可见页抢占缩略图不释放槽位 ══════════════════ */
console.log('\n=== L3 可见页抢占缩略图 ===');
{
    const MB = 1024 * 1024;
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display;
    d.set_throttled(true);                     // 槽位=1，抢占条件确定成立
    const tp = ctx.mgr.render(7, 400, 1, false, 0, { lane: 'thumb', est_bytes: 5 * MB });
    const thumb_req = posted(d._worker, 'render').find(m => m.msg.pageNum === 7)?.msg.req;
    const vp = ctx.mgr.render(8, 800, 1);       // 可见页到达
    const visible_dispatched = posted(d._worker, 'render').filter(m => m.msg.pageNum === 8).length;
    const thumb_still_inflight = thumb_req != null && d._inflight.has(thumb_req);
    const bytes_held = d._inflight_bytes;
    const cancel_sent = d._worker.posted.some(x => x.msg.type === 'cancel' && x.msg.req === thumb_req);
    const st = await settle(tp, 'thumb-preempted', 50);

    check('L3 缩略图条目被移出在途表', thumb_still_inflight === false);
    check('L3 缩略图字节被释放', bytes_held === 0, `bytes=${bytes_held}`);
    check('L3 缩略图承诺被拒绝', settled_ok(st), 'still pending');
    check('L3 可见页立即派发', visible_dispatched === 1, `dispatched=${visible_dispatched}`);
    claim('L3', '可见页抢占只 cancel 不释放缩略图槽位',
        'thumb_removed=true, bytes_released=0, thumb_settled=true, visible_dispatched=1',
        `thumb_removed=${!thumb_still_inflight}, bytes_held=${bytes_held}, thumb_settled=${settled_ok(st)}, visible_dispatched=${visible_dispatched}, cancel_sent=${cancel_sent}`,
        thumb_still_inflight || bytes_held !== 0 || !settled_ok(st) || visible_dispatched !== 1);

    if (thumb_req != null && d._inflight.has(thumb_req)) {
        d._worker.reply({ type: 'render-error', req: thumb_req, cancelled: true });
    }
    await settle(tp, 'thumb-after');
    const vreq = posted(d._worker, 'render').filter(m => m.msg.pageNum === 8).pop()?.msg.req;
    if (vreq != null) reply_render_done(d, vreq);
    await settle(vp, 'visible');
}

/* ══════════════════ 真实 render-worker 模块夹具（L4 / L6） ══════════════════ */
// 在 Node 里加载**真实的** render-worker.js：self = globalThis，postMessage 收集
// 回包，OffscreenCanvas / 2D context 用最小 mock，PDF 用自生成的合法极小文件。
const worker_msgs = [];
globalThis.self = globalThis;
globalThis.postMessage = (m) => { worker_msgs.push(m); };
globalThis.addEventListener = () => {};

// Node 24 环境适配（与 tests/opt-worker-ocg.mjs 同一套垫片，仅当缺失时补全局，
// 不改任何 pdf.js 源码）：pdf.js 6.5.438 依赖两个 Baseline-2026/ES2027 方法
// （Chrome·Edge 145+、Node 26+ 才有；pdf.js 在 PR #17862 移除了自带 toHexUtil）：
//  - Uint8Array#toHex：worker 侧 getDocument 计算文档 fingerprints 时调用
//    （shadow(this,"fingerprints",[a.toHex(),...])），缺失则**任何** open 都失败；
//  - Map/WeakMap#getOrInsertComputed：解析路径与 CanvasGraphics 的路径缓存
//    （static #Nn = new WeakMap）调用，缺失则**任何**栅格化都失败。
// 本应用跑在 WebView2（Edge 145+）上真机正常，是 Node 24 测试环境的版本缺口。
// 没有它们时 open/render 全报错、页缓存恒空，L4/L6 的守卫会拿空转当通过
// （变异因此抓不到）。
if (typeof Uint8Array.prototype.toHex !== 'function') {
    Uint8Array.prototype.toHex = function toHex() {
        let s = '';
        for (let i = 0; i < this.length; i++) s += this[i].toString(16).padStart(2, '0');
        return s;
    };
}
for (const P of [Map.prototype, WeakMap.prototype]) {
    if (typeof P.getOrInsertComputed !== 'function') {
        P.getOrInsertComputed = function getOrInsertComputed(key, cb) {
            if (this.has(key)) return this.get(key);
            const v = cb(key);
            this.set(key, v);
            return v;
        };
    }
}

function make_pdf(page_count) {
    const objs = [];
    objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    const kids = [];
    for (let i = 0; i < page_count; i++) kids.push((3 + i) + ' 0 R');
    objs[2] = `<< /Type /Pages /Count ${page_count} /Kids [${kids.join(' ')}] >>`;
    for (let i = 0; i < page_count; i++) {
        objs[3 + i] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents ${3 + page_count} 0 R >>`;
    }
    objs[3 + page_count] = '<< /Length 0 >>\nstream\nendstream';
    const count = 3 + page_count;
    let out = '%PDF-1.4\n';
    const offsets = [];
    for (let i = 1; i <= count; i++) {
        offsets[i] = out.length;
        out += `${i} 0 obj\n${objs[i]}\nendobj\n`;
    }
    const xref = out.length;
    out += `xref\n0 ${count + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= count; i++) out += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    out += `trailer\n<< /Size ${count + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new TextEncoder().encode(out);
}

const ctx_target = {
    globalAlpha: 1, globalCompositeOperation: 'source-over',
    lineWidth: 1, miterLimit: 10,
};
const fake_ctx = new Proxy(ctx_target, {
    get(t, k) {
        if (k in t) return t[k];
        if (k === 'canvas') return t.canvas;
        if (k === 'measureText') return () => ({ width: 5 });
        if (k === 'getTransform') {
            return () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, multiply() { return this; }, inverse() { return this; } });
        }
        if (k === 'getLineDash') return () => [];
        if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => ({ addColorStop() {} });
        if (k === 'createPattern') return () => null;
        if (k === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
        return () => {};
    },
    set(t, k, v) { t[k] = v; return true; },
});
const main_canvas = { width: 200, height: 200, getContext: () => fake_ctx };
ctx_target.canvas = main_canvas;
class FakeOffscreenCanvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() { return fake_ctx; }
    transferToImageBitmap() {
        return { width: this.width, height: this.height, close() {} };
    }
}
globalThis.OffscreenCanvas = FakeOffscreenCanvas;

await import('../src/modules/pdf/render-worker.js');

/* ══════════════════ L4 cancel 落在 _get_page 与 render_tasks.set 之间 ══════════════════ */
console.log('\n=== L4 _get_page 期间的 cancel ===');
{
    worker_msgs.length = 0;
    await self.onmessage({ data: { type: 'open', id: 101, data: make_pdf(20) } });
    const rp = self.onmessage({
        data: { type: 'render', req: 42, pageNum: 1, cssW: 200, dpr: 1, rotation: 0 },
    });
    // 此时 render 处理器正挂在 _get_page 的 await 上，render_tasks 里还没有 42。
    await self.onmessage({ data: { type: 'cancel', req: 42 } });
    await rp;
    const rasterized = worker_msgs.some(m => m.type === 'render-done' && m.req === 42);
    const cancelled_reply = worker_msgs.some(m => m.type === 'render-error' && m.req === 42 && m.cancelled);

    check('L4 取消后不再整页栅格化', rasterized === false);
    check('L4 或至少回一条 cancelled', cancelled_reply === true || rasterized === false);
    claim('L4', 'cancel 落在 _get_page 与 render_tasks.set 之间被丢弃',
        'render-error cancelled（不整页栅格化）',
        rasterized ? 'render-done（整页栅格化完成）' : (cancelled_reply ? 'render-error cancelled' : '无回复'),
        rasterized === true);
}

/* ══════════════════ L6 一次 measure 修剪正文页缓存 ══════════════════ */
console.log('\n=== L6 measure 修剪正文缓存 ===');
{
    worker_msgs.length = 0;
    await self.onmessage({ data: { type: 'open', id: 102, data: make_pdf(20) } });
    for (let page = 1; page <= 3; page++) {
        await self.onmessage({
            data: { type: 'render', req: 100 + page, pageNum: page, cssW: 200, dpr: 1, rotation: 0 },
        });
    }
    const main_cache = self.__vp_worker_memory._parsed_caches[0];
    const before = [...main_cache.keys()].sort((a, b) => a - b);
    // 非空转前置：渲染必须真的把 1..3 页放进正文缓存。否则「measure 不动正文
    // 缓存」恒真（空 === 空），对应变异（按测量页号修剪正文缓存）永远抓不到。
    check('L6 前置：渲染已把 1..3 页放进正文缓存', before.join(',') === '1,2,3', `before=[${before}]`);
    await self.onmessage({ data: { type: 'measure', req: 200, pageNum: 20, rotation: 0 } });
    const after = [...main_cache.keys()].sort((a, b) => a - b);

    check('L6 measure 不动正文缓存窗口', after.join(',') === before.join(','));
    claim('L6', 'measure 修剪正文页缓存',
        `正文缓存保持 [${before}]`,
        `before=[${before}] after=[${after}]`,
        after.join(',') !== before.join(','));
}

/* ══════════════════ L5 measure 恒走显示车道（2026-12-26 决策 A） ══════════════════ */
// 现契约（render-lanes.js:480-482）：mgr.measure() 无条件投递显示车道，预取
// 侧没有兜底分支；预取宿主的 measure 队列机制（can_dispatch_measure 等）仍在，
// 但管理器从不向其投递。旧场景钉的是「measure 路由到预取车道」的旧契约，
// 已按决策 A 更新；变异侧用「重新路由到预取」验证本守卫能红。
console.log('\n=== L5 measure 的车道路由 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display;
    const p = ctx.hosts.prefetch;
    const mp = ctx.mgr.measure(3);
    // 显示车道无派发闸门：measure() 同步入队并 _drain（render-worker-host.js:1009），
    // 车道空闲时当场投递，不依赖空闲窗口。
    const display_posted = posted(d._worker, 'measure').length;
    const prefetch_posted = p ? posted(p._worker, 'measure').length : 0;
    const mreq = posted(d._worker, 'measure').pop()?.msg.req;
    if (mreq != null) {
        d._worker.reply({ type: 'measured', req: mreq, width: 200, height: 200 });
    }
    const st = await settle(mp, 'l5-measure', 200);

    check('L5 measure 派发到显示车道', display_posted === 1, `posted=${display_posted}`);
    check('L5 预取车道收不到 measure', prefetch_posted === 0, `posted=${prefetch_posted}`);
    check('L5 measure 承诺按显示车道回包兑现',
        settled_ok(st) && st.v?.width === 200 && st.v?.height === 200,
        settled_ok(st) ? JSON.stringify(st.v ?? null) : 'timeout');

    claim('L5', 'measure 被路由到预取车道导致派发停滞（旧缺陷形态；现契约恒走显示车道）',
        'display_posted=1, prefetch_posted=0, 承诺按 {width:200,height:200} 兑现',
        `display_posted=${display_posted}, prefetch_posted=${prefetch_posted}, settled=${settled_ok(st) ? JSON.stringify(st.v ?? null) : 'timeout'}`,
        display_posted !== 1 || prefetch_posted !== 0);

    ctx.mgr.close_document();
}

/* ══════════════════ L7 预取队列上限淘汰最近的翻页预渲染 ══════════════════ */
console.log('\n=== L7 预取队列上限 ===');
{
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const pd = ctx.mgr.render(1, 800, 1);      // 显示在途：预取不派发，队列只进不出
    // pages-render 按「距目标页由近到远」派发（稳定排序，同距离仍小页在前），
    // 目标 100 的 ±10 窗口 = 90..109；预取宿主队列满时直接作废新到的请求。
    const nav_order = Array.from({ length: 20 }, (_, i) => 90 + i)
        .sort((a, b) => Math.abs(a - 100) - Math.abs(b - 100));
    for (const page of nav_order) ctx.mgr.render(page, 800, 1, true);
    const kept = p._queue.map(it => it.pageNum).sort((a, b) => a - b);
    const max_dist = kept.length ? Math.max(...kept.map(x => Math.abs(x - 100))) : Infinity;
    const nearest8 = Array.from({ length: 20 }, (_, i) => 90 + i)
        .sort((a, b) => Math.abs(a - 100) - Math.abs(b - 100) || a - b)
        .slice(0, 8)
        .sort((a, b) => a - b);

    check('L7 保留的是离目标最近的 8 页', max_dist <= 4, `max_dist=${max_dist}`);
    claim('L7', '预取队列上限淘汰最近的预渲染',
        `kept 全部在 nearest8=[${nearest8}]（max_distance<=4）`,
        `kept=[${kept}] max_distance=${max_dist}`,
        max_dist > 4);

    reply_render_done(d, [...d._inflight.keys()][0]);
    await settle(pd, 'l7-display');
    ctx.mgr.close_document();
}

/* ══════════════════ L8 预取 OPEN 不受显示闸门约束 ══════════════════ */
console.log('\n=== L8 预取 OPEN 与显示闸门 ===');
{
    const ctx = mk_manager();
    const open_p = ctx.mgr.ensure_document(mk_doc());
    await tick();
    reply_open(ctx.hosts.display._worker);
    const opened = await open_p;
    const pd = ctx.mgr.render(1, 800, 1);      // 显示在途
    const display_busy = ctx.mgr._display_busy();
    const had_window = ctx.idle.length > 0;
    if (had_window) ctx.idle.shift()();
    await tick();
    const opens = ctx.hosts.prefetch ? posted(ctx.hosts.prefetch._worker, 'open').length : 0;

    check('L8 显示在途时预取 open 延后', opens === 0, `opens=${opens}`);
    claim('L8', '预取 OPEN 不受显示闸门约束',
        'opens=0（显示在途时延后打开）',
        `display_busy=${display_busy}, had_window=${had_window}, opens=${opens}`,
        opens > 0);

    if (opens) { reply_open(ctx.hosts.prefetch._worker); await tick(); await tick(); }
    reply_render_done(ctx.hosts.display, [...ctx.hosts.display._inflight.keys()][0]);
    await settle(pd, 'l8-display');
}

/* ══════════════════ 汇总 ══════════════════ */
console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
const confirmed = claims.filter(c => c.confirmed).map(c => c.id);
const refuted = claims.filter(c => !c.confirmed).map(c => c.id);
console.log('  CONFIRMED: ' + (confirmed.join(', ') || '(none)'));
console.log('  NOT-CONFIRMED: ' + (refuted.join(', ') || '(none)'));
if (failures.length) console.log('  失败断言: ' + failures.join('; '));
if (fail) process.exitCode = 1;
