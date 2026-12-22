/**
 * render-worker-load-stability.mjs
 *
 * 渲染 worker 的负载稳定性深探（显示 / 预取两条车道都跑）：
 *
 *  A. 持续负载：数百条尺寸各异的整页请求（种子随机 + 假时钟口径），每一步之后
 *     审计全部账本（在途整页 / 整页池 / 临时画布 / 解析缓存 / 合计）≤ 各自上限，
 *     所有表不超过条数上限，worker 每条都应答。
 *  B. 超额请求：单块整页超过车道画布上限、超过 Chromium 硬上限、临时画布条数
 *     超过上限、解析缓存超过预算、临时字节压满。拒绝必须是结构化可重试
 *     （kind=memory/tooLarge），零字节分配，账本不变，下一条小请求照常成功。
 *  C. 回收：解析页只留近邻窗口、压力时先丢整页池、取消在途立即归还、
 *     关闭后所有账本归零、所有表/池清空、残留画布 backing store 真正释放。
 *  D. 无异常退出：抛错的 render / measure、postMessage 失败、全局 error /
 *     unhandledrejection 之后线程继续服务；全程零未处理 rejection / 零未捕获异常。
 *  E. 重复渲染：同页同参数合流、快速改参、被取代者恰好一次 cancel、迟到位图
 *     显式关闭；同一份工作不会在等价结果仍有效时被重复派发（含反证）。
 *  F. 负载下的车道隔离：预取饱和时显示请求立即派发、预取暂停、在途预取不被
 *     取消；预取崩溃不拒绝显示车道及其在途请求。
 *
 * 做法：render-worker.js 的账本 + 页缓存 + 真实 onmessage 体在 vm/Function 里
 * 配 mock 执行；render-worker-host.js / render-lanes.js 直接实例化真实类，只把
 * Worker 换成假实现。全程确定性：种子随机、假时钟、微型假定时器；没有任何
 * 无界循环，每个 await 都有超时兜底。
 *
 * 用法：node tests/render-worker-load-stability.mjs
 */
import fs from 'node:fs';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';
import { PdfRenderLaneManager, RENDER_LANE_BUDGETS } from '../src/modules/pdf/render-lanes.js';

const MB = 1024 * 1024;
const real_setTimeout = globalThis.setTimeout;
const real_clearTimeout = globalThis.clearTimeout;
const tick = () => new Promise((r) => real_setTimeout(r, 0));
/** 仓库约定：所有 await 都带超时竞速，永挂 promise 判 TIMEOUT 而不是静默退出 0。 */
const settle = (p, label, ms = 800) => Promise.race([
    Promise.resolve(p).then((v) => ({ v }), (e) => ({ e })),
    new Promise((r) => real_setTimeout(() => r({ timeout: label }), ms)),
]);

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '（got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want) + '）', Object.is(got, want));
}

/** 全程收集器：结尾统一断言零未处理 rejection / 零未捕获异常。 */
const unhandled = [];
const uncaught = [];
process.on('unhandledRejection', (r) => unhandled.push(r));
process.on('uncaughtExceptionMonitor', (e) => uncaught.push(e));

/** 种子随机（mulberry32）：同一 seed 永远同一条轨迹。 */
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 共享 mock：位图 / worker / 微型假定时器
 * ══════════════════════════════════════════════════════════════════════════ */
class BitmapMock {
    constructor(w = 8, h = 8, tag = '') {
        this.width = w; this.height = h; this.tag = tag;
        this.closed = false; this.closeCount = 0;
    }
    close() { this.closed = true; this.closeCount++; this.width = 0; this.height = 0; }
}

class FakeWorker {
    constructor(url, opts) {
        this.url = url; this.opts = opts;
        this.posted = []; this.onmessage = null; this.onerror = null; this.onmessageerror = null;
        this.terminated = false;
    }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;
const posted = (worker, type) => worker.posted.filter((x) => x.msg.type === type);

/** 可审计的微型假定时器：armed() 是「当前还挂着的定时器」，收尾必须为空。 */
function make_fake_timers() {
    let next = 1;
    const timers = new Map();
    return {
        timers,
        setTimeout(fn, delay = 0) { const id = next++; timers.set(id, { fn, delay: Number(delay) || 0 }); return id; },
        clearTimeout(id) { timers.delete(id); },
        fire(id) {
            const t = timers.get(id);
            if (!t) return false;
            timers.delete(id);
            t.fn();
            return true;
        },
        armed() { return [...timers.keys()]; },
    };
}

async function with_fake_timers(fn) {
    const fake = make_fake_timers();
    const prevST = globalThis.setTimeout, prevCT = globalThis.clearTimeout;
    globalThis.setTimeout = fake.setTimeout;
    globalThis.clearTimeout = fake.clearTimeout;
    try { return await fn(fake); } finally {
        globalThis.setTimeout = prevST;
        globalThis.clearTimeout = prevCT;
    }
}

/* ══════════════════════════════════════════════════════════════════════════
 * render-worker.js 源码切段（账本 + 页缓存 + 真实 onmessage 体 + 全局兜底）
 * 全部从真实源码切出，探针不重写任何一份语义。
 * ══════════════════════════════════════════════════════════════════════════ */
const WORKER_SRC = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');
function src_slice(start_marker, end_marker) {
    const start = WORKER_SRC.indexOf(start_marker);
    const end = WORKER_SRC.indexOf(end_marker, start);
    if (start < 0 || end <= start) throw new Error('render-worker.js 源码边界缺失: ' + start_marker);
    return WORKER_SRC.slice(start, end);
}
const WORKER_MEM_SRC = src_slice('// ===== 画布内存账本', '// 无 DOM 滤镜工厂');
const WORKER_ONMESSAGE_BODY = (() => {
    const m = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(WORKER_SRC);
    if (!m) throw new Error('找不到 render-worker onmessage');
    return m[1];
})();
const WORKER_CACHE_SRC = (() => {
    const start = WORKER_SRC.indexOf('const page_cache = new Map();');
    const end_marker = '_worker_memory.bind_parsed_caches(page_cache, measure_page_cache);';
    const end = WORKER_SRC.indexOf(end_marker);
    if (start < 0 || end <= start) throw new Error('找不到 render-worker 页缓存段');
    return WORKER_SRC.slice(start, end + end_marker.length);
})();
const WORKER_GUARD_SRC = (() => {
    const start = WORKER_SRC.indexOf('// ===== 全局兜底');
    if (start < 0) throw new Error('找不到 render-worker 全局兜底段');
    return WORKER_SRC.slice(start);
})();

/** 计数型 OffscreenCanvas：allocs 是「真的分配了一块 backing store」的唯一证据。 */
class OffscreenCanvasMock {
    constructor(w, h) {
        this.width = Math.max(0, w | 0);
        this.height = Math.max(0, h | 0);
        OffscreenCanvasMock.stats.allocs++;
        OffscreenCanvasMock.all.push(this);
    }
    getContext() {
        return {
            reset() {}, setTransform() {}, fillRect() {}, drawImage() {},
            set fillStyle(_) {},
        };
    }
    transferToImageBitmap() {
        const bitmap = new BitmapMock(this.width, this.height, 'worker-page');
        OffscreenCanvasMock.stats.transfers++;
        OffscreenCanvasMock.last_transfer = bitmap;
        return bitmap;
    }
}
OffscreenCanvasMock.stats = { allocs: 0, transfers: 0 };
OffscreenCanvasMock.all = [];
OffscreenCanvasMock.last_transfer = null;

/** 页：render 返回可手动 finish/cancel 的任务；默认微任务自动完成（零定时器）。 */
function make_page(n, width = 595, height = 842, hold = false) {
    const tasks = [];
    return {
        rotate: 0, num: n, tasks, cleaned: 0, _auto: false, _hold: hold,
        getViewport: ({ scale = 1 } = {}) => ({ width: width * scale, height: height * scale }),
        render() {
            let resolveFn, rejectFn, settled = false;
            const promise = new Promise((res, rej) => {
                resolveFn = () => { if (!settled) { settled = true; res(); } };
                rejectFn = (e) => { if (!settled) { settled = true; rej(e); } };
            });
            promise.catch(() => {});
            const task = {
                promise,
                cancel() {
                    const err = new Error('cancelled');
                    err.name = 'RenderingCancelledException';
                    rejectFn(err);
                },
                finish: () => resolveFn(),
            };
            tasks.push(task);
            if (this._auto || !this._hold) queueMicrotask(() => resolveFn());
            return task;
        },
        finish_all() { this._auto = true; for (const t of tasks) t.finish(); },
        cleanup() { this.cleaned++; },
    };
}

function make_doc(size_of = () => [595, 842], { hold = false } = {}) {
    const pages = new Map();
    const calls = new Map();
    return {
        pages, calls, destroyed: 0,
        async getPage(n) {
            calls.set(n, (calls.get(n) || 0) + 1);
            if (!pages.has(n)) {
                const [w, h] = size_of(n);
                pages.set(n, make_page(n, w, h, hold));
            }
            return pages.get(n);
        },
        async destroy() { this.destroyed++; },
    };
}

/**
 * 把「内存账本 + 真实页缓存 + 真实 onmessage + 全局兜底」编译进同一个作用域。
 * 账本/缓存/处理器必须是同一份身份，否则测的是探针自己的副本。
 */
function make_world({ doc = make_doc(), pdfjsLib = {} } = {}) {
    const selfMock = { listeners: {} };
    const postedMsgs = [];
    selfMock.postMessage = (message) => postedMsgs.push(message);
    selfMock.addEventListener = (type, fn) => { selfMock.listeners[type] = fn; };
    const build = new Function('self', 'pdfjsLib', 'BASE_OPTIONS', 'OffscreenCanvas', 'pdf_doc',
        WORKER_MEM_SRC + '\n' + WORKER_CACHE_SRC + '\nconst render_tasks = new Map();\n'
        + 'const onmessage = async (e) => {' + WORKER_ONMESSAGE_BODY + '\n};\n'
        + WORKER_GUARD_SRC + '\n'
        + 'return { onmessage, page_cache, measure_page_cache, render_tasks,'
        + ' memory: _worker_memory, factory: new WorkerCanvasFactory() };');
    const api = build(selfMock, pdfjsLib, {}, OffscreenCanvasMock, doc);
    return { self: selfMock, posted: postedMsgs, doc, pdfjsLib, ...api };
}

/** 逐条执行消息；每条都有超时竞速。 */
async function run_messages(world, messages, label = '') {
    for (const msg of messages) {
        const outcome = await Promise.race([
            world.onmessage({ data: msg }).then(() => ({ done: true }), (err) => ({ err })),
            new Promise((resolve) => real_setTimeout(() => resolve({ timeout: true }), 800)),
        ]);
        if (outcome.timeout) throw new Error('worker onmessage 超时挂起: ' + msg.type + ' ' + label);
        if (outcome.err) throw outcome.err;
    }
    return world.posted;
}

/** 并发执行一批消息：等微任务跑到 await 后再统一放行页任务。
 *  on_pending 在「全部在途、尚未放行」时调用 —— 账本峰值时刻的审计点。 */
async function run_batch(world, messages, on_pending = null) {
    const jobs = messages.map((msg) => ({
        msg,
        p: world.onmessage({ data: msg }).then(() => ({ done: true }), (err) => ({ err })),
    }));
    await tick();
    if (on_pending) await on_pending();
    for (const page of world.doc.pages.values()) page.finish_all?.();
    return Promise.all(jobs.map((j) => Promise.race([
        j.p,
        new Promise((resolve) => real_setTimeout(() => resolve({ timeout: j.msg }), 800)),
    ])));
}

/** 每一步之后都核对：各账本 ≤ 各自上限、总账 ≤ 合计、所有表都在界内。 */
function audit_world(world, tag, kind, { completed = false } = {}) {
    const m = world.memory;
    const pool = world.self.__vp_render_canvas_pool;
    ok(`${kind}：画布账本 ≤ 上限（${tag}）`,
        m.canvas_bytes() <= m.cap_bytes, `${m.canvas_bytes()} > ${m.cap_bytes}`);
    const unique_parsed = m._parsed_caches
        ? new Set(m._parsed_caches.flatMap((c) => [...c.values()])).size : 0;
    // 单页豁免：正在使用的那一页不得被驱逐，它独自超过预算时允许短期存在。
    ok(`${kind}：解析账本 ≤ 上限或单页豁免（${tag}）`,
        m.parsed_bytes() <= m.parsed_cap_bytes || unique_parsed <= 1,
        `${m.parsed_bytes()} > ${m.parsed_cap_bytes}（${unique_parsed} 页）`);
    ok(`${kind}：总账 ≤ 合计上限（${tag}）`,
        m.total_bytes() <= m.cap_total_bytes, `${m.total_bytes()} > ${m.cap_total_bytes}`);
    ok(`${kind}：整页池有界（${tag}）`,
        !pool || (pool.map.size <= pool.max_entries && pool.bytes <= pool.max_bytes),
        pool ? `${pool.map.size}/${pool.bytes}` : 'no-pool');
    ok(`${kind}：页缓存有界（${tag}）`,
        world.page_cache.size <= m.page_cache_max && world.measure_page_cache.size <= m.measure_cache_max,
        `${world.page_cache.size}/${world.measure_page_cache.size}`);
    ok(`${kind}：临时画布有界（${tag}）`, m.temp_records.size <= m.temp_max, String(m.temp_records.size));
    ok(`${kind}：在途任务表有界（${tag}）`, world.render_tasks.size <= 8, String(world.render_tasks.size));
    if (completed) {
        ok(`${kind}：完成后在途整页账本归零（${tag}）`, m.page_bytes === 0, String(m.page_bytes));
    }
}

/** 画布侧账本快照（拒绝请求不得改动它们；解析缓存另有独立断言）。 */
function snapshot_canvas(world) {
    const m = world.memory;
    const pool = world.self.__vp_render_canvas_pool;
    return {
        page: m.page_bytes, temp: m.temp_bytes, temp_count: m.temp_records.size,
        pool: pool ? pool.bytes : 0, pool_entries: pool ? pool.map.size : 0,
    };
}
const snap_key = (s) => [s.page, s.temp, s.temp_count, s.pool, s.pool_entries].join('/');

/* ══════════════════════════════════════════════════════════════════════════
 * A. 持续负载：数百条请求 × 每一步审计
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_sustained_load(lane) {
    const world = make_world({
        doc: make_doc((n) => n % 7 === 0 ? [2400, 3200] : n % 3 === 0 ? [1200, 1600] : [595, 842]),
    });
    world.memory.configure_budget(RENDER_LANE_BUDGETS[lane]);
    const rng = mulberry32(lane === 'display' ? 0x51C0 : 0x51C1);
    const sizes = [200, 400, 800, 1600, 3000];
    const BATCH = 4, ROUNDS = 25;
    let req = 10_000;
    let answered = 0, done = 0, refused = 0;
    const bad_refusals = [];

    const run_round = async (msgs, tag, on_pending = null) => {
        const before = world.posted.length;
        const outcomes = await run_batch(world, msgs, on_pending);
        for (const o of outcomes) {
            if (o.timeout) throw new Error('请求未 settle: ' + tag);
            if (o.err) throw o.err;
        }
        const terminal = world.posted.slice(before).filter((m) =>
            (m.type === 'render-done' || m.type === 'render-error')
            && msgs.some((x) => x.req === m.req));
        answered += terminal.length;
        done += terminal.filter((m) => m.type === 'render-done').length;
        refused += terminal.filter((m) => m.type === 'render-error').length;
        for (const m of terminal) {
            if (m.type === 'render-error' && !(m.memory === true && m.retryable === true)) {
                bad_refusals.push(m.kind + '/' + m.code);
            }
        }
        audit_world(world, tag, 'A 持续负载', { completed: true });
    };

    for (let round = 0; round < ROUNDS; round++) {
        const msgs = [];
        for (let i = 0; i < BATCH; i++) {
            msgs.push({
                type: 'render', req: ++req,
                pageNum: 1 + Math.floor(rng() * 80),
                cssW: sizes[Math.floor(rng() * sizes.length)],
                dpr: rng() < 0.3 ? 2 : 1, rotation: 0,
            });
        }
        await run_round(msgs, `${lane} 随机#${round}`);
    }
    // 确定性高压批次：整页尺寸足够大，没有上限时必然越界（不依赖随机轨迹）。
    // 页任务 hold 住不自动完成，先在「全部在途」的峰值时刻审计一次，再放行。
    const burstW = lane === 'display' ? 11577 : 3000;
    const burst = [];
    for (let i = 0; i < BATCH; i++) {
        world.doc.pages.set(900 + i, make_page(900 + i, 595, 842, true));
        burst.push({ type: 'render', req: ++req, pageNum: 900 + i, cssW: burstW, dpr: 1, rotation: 0 });
    }
    await run_round(burst, `${lane} 确定性高压`,
        () => audit_world(world, `${lane} 高压在途`, 'A 持续负载'));

    eq(`A 持续负载：每条请求都有应答（${lane}）`, answered, ROUNDS * BATCH + BATCH);
    ok(`A 持续负载：确实完成过整页渲染（${lane}）`, done > 0, 'done=' + done);
    ok(`A 持续负载：超过上限的请求被结构化拒绝而非越界（${lane}）`, refused > 0, 'refused=' + refused);
    ok(`A 持续负载：拒绝一律结构化可重试（${lane}）`,
        bad_refusals.length === 0, bad_refusals.slice(0, 3).join(','));
    ok(`A 持续负载：画布峰值 ≤ 上限（${lane}）`,
        world.memory.peak_bytes <= world.memory.cap_bytes,
        `${world.memory.peak_bytes} > ${world.memory.cap_bytes}`);
    ok(`A 持续负载：合计峰值 ≤ 合计上限（${lane}）`,
        world.memory.peak_total_bytes <= world.memory.cap_total_bytes,
        `${world.memory.peak_total_bytes} > ${world.memory.cap_total_bytes}`);
    eq(`A 持续负载：全部完成后在途账本归位（${lane}）`,
        [world.memory.page_bytes, world.memory.temp_bytes].join('/'), '0/0');
}

/* ══════════════════════════════════════════════════════════════════════════
 * B. 超额请求：结构化拒绝、零分配、账本不变、不留下永久楔子
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_over_cap(lane) {
    const budget = RENDER_LANE_BUDGETS[lane];
    const A4 = 595 / 842;

    // ---- B1. 单块整页超过本车道画布上限 ----
    {
        const world = make_world();
        // 显示车道的声明上限有意容得下极限画布（AGENTS「账本必须容得下一块极限
        // 画布」），所以只有把它按同一配置机制收紧后，才存在「合法但装不下」的页。
        world.memory.configure_budget(lane === 'display'
            ? { ...budget, canvas_bytes: 64 * MB } : budget);
        const cap = world.memory.cap_bytes;
        const cssW = Math.ceil(Math.sqrt((cap + 8 * MB) * A4 / 4));
        const before = snapshot_canvas(world);
        const allocs = OffscreenCanvasMock.stats.allocs;
        await run_messages(world, [{ type: 'render', req: 1, pageNum: 1, cssW, dpr: 1, rotation: 0 }], lane + ' B1');
        const err = world.posted.find((p) => p.type === 'render-error');
        eq(`B 超额请求：结构化可重试拒绝（${lane}）`,
            [err?.kind, err?.memory, err?.retryable].join('/'), 'memory/true/true');
        eq(`B 超额请求：零字节分配（${lane}）`, OffscreenCanvasMock.stats.allocs - allocs, 0);
        eq(`B 超额请求：画布账本不变（${lane}）`,
            snap_key(snapshot_canvas(world)), snap_key(before));
        await run_messages(world, [{ type: 'render', req: 2, pageNum: 2, cssW: 200, dpr: 1, rotation: 0 }], lane + ' B1-next');
        ok(`B 超额请求：下一条小请求照常成功（${lane}）`,
            world.posted.some((p) => p.type === 'render-done' && p.req === 2));
        ok(`B 超额请求：解析缓存未越过上限（${lane}）`,
            world.memory.parsed_bytes() <= world.memory.parsed_cap_bytes);
    }

    // ---- B2. 超过 Chromium 单块硬上限：tooLarge（不可重试） ----
    {
        const world = make_world();
        world.memory.configure_budget(budget);
        const before = snapshot_canvas(world);
        const allocs = OffscreenCanvasMock.stats.allocs;
        await run_messages(world, [{ type: 'render', req: 3, pageNum: 1, cssW: 20000, dpr: 1, rotation: 0 }], lane + ' B2');
        const err = world.posted.find((p) => p.type === 'render-error');
        eq(`B 硬上限：结构化 tooLarge（${lane}）`,
            [err?.kind, err?.tooLarge, err?.retryable].join('/'), 'tooLarge/true/false');
        eq(`B 硬上限：零字节分配（${lane}）`, OffscreenCanvasMock.stats.allocs - allocs, 0);
        eq(`B 硬上限：画布账本不变（${lane}）`,
            snap_key(snapshot_canvas(world)), snap_key(before));
        await run_messages(world, [{ type: 'render', req: 4, pageNum: 2, cssW: 200, dpr: 1, rotation: 0 }], lane + ' B2-next');
        ok(`B 硬上限：下一条小请求照常成功（${lane}）`,
            world.posted.some((p) => p.type === 'render-done' && p.req === 4));
    }

    // ---- B3. 临时画布条数上限 ----
    {
        const world = make_world();
        world.memory.configure_budget(budget);
        const side = lane === 'prefetch' ? 2048 : 1024;
        const live = [];
        for (let i = 0; i < world.memory.temp_max; i++) live.push(world.factory.create(side, side));
        const allocs = OffscreenCanvasMock.stats.allocs;
        let err = null;
        try { world.factory.create(side, side); } catch (e) { err = e; }
        eq(`B 临时画布：条数上限结构化拒绝（${lane}）`,
            [err?.code, err?.kind, err?.retryable].join('/'), 'worker-memory/temp-count/true');
        eq(`B 临时画布：拒绝零分配（${lane}）`, OffscreenCanvasMock.stats.allocs - allocs, 0);
        eq(`B 临时画布：拒绝后计数不变（${lane}）`,
            world.memory.temp_records.size, world.memory.temp_max);
        world.factory.destroy(live.pop());
        let next_ok = true;
        try { live.push(world.factory.create(side, side)); } catch (_) { next_ok = false; }
        ok(`B 临时画布：释放后下一块成功（${lane}）`, next_ok);
        for (const c of live) world.factory.destroy(c);
        eq(`B 临时画布：全部销毁后账本归位（${lane}）`,
            [world.memory.temp_bytes, world.memory.temp_count].join('/'), '0/0');
    }

    // ---- B4. 解析预算：大量不同页只保留到上限 ----
    {
        const world = make_world({ doc: make_doc(() => [3000, 3000]) });
        world.memory.configure_budget(budget);
        for (let n = 1; n <= 5; n++) {
            await run_messages(world, [{ type: 'render', req: 100 + n, pageNum: n, cssW: 120, dpr: 1, rotation: 0 }], lane + ' B4');
            audit_world(world, `${lane} 解析#${n}`, 'B 解析预算');
        }
        ok(`B 解析预算：页缓存条数不超过车道上限（${lane}）`,
            world.page_cache.size <= world.memory.page_cache_max);
    }

    // ---- B4b. 解析页只留近邻窗口 ----
    {
        const world = make_world();
        world.memory.configure_budget(budget);
        const radius = world.memory.near_term_radius;
        await run_messages(world, [{ type: 'render', req: 200, pageNum: 100, cssW: 120, dpr: 1, rotation: 0 }]);
        await run_messages(world, [{ type: 'render', req: 201, pageNum: 100 + radius, cssW: 120, dpr: 1, rotation: 0 }]);
        ok(`B 解析预算：近邻窗口内保留（${lane}）`, world.page_cache.has(100));
        await run_messages(world, [{ type: 'render', req: 202, pageNum: 100 + radius + 1, cssW: 120, dpr: 1, rotation: 0 }]);
        ok(`B 解析预算：窗口外立即释放（${lane}）`, !world.page_cache.has(100));
        ok(`B 解析预算：窗口边缘仍保留（${lane}）`, world.page_cache.has(100 + radius));
    }

    // ---- B4c. 临时字节压满：整页请求被结构化拒绝，释放后恢复 ----
    {
        const world = make_world();
        world.memory.configure_budget(budget);
        const live = [];
        const temp_count = lane === 'prefetch' ? 4 : 20;
        for (let i = 0; i < temp_count; i++) live.push(world.factory.create(2048, 2048));
        const cssW = lane === 'prefetch' ? 4200 : 11577;
        const before = snapshot_canvas(world);
        const allocs = OffscreenCanvasMock.stats.allocs;
        await run_messages(world, [{ type: 'render', req: 300, pageNum: 1, cssW, dpr: 1, rotation: 0 }], lane + ' B4c');
        const err = world.posted.find((p) => p.type === 'render-error' && p.req === 300);
        eq(`B 字节压力：结构化可重试拒绝（${lane}）`,
            [err?.kind, err?.memory, err?.retryable].join('/'), 'memory/true/true');
        eq(`B 字节压力：零整页分配（${lane}）`, OffscreenCanvasMock.stats.allocs - allocs, 0);
        eq(`B 字节压力：整页/临时账本不变（${lane}）`,
            [world.memory.page_bytes, world.memory.temp_bytes, world.memory.temp_records.size].join('/'),
            [before.page, before.temp, before.temp_count].join('/'));
        for (const c of live) world.factory.destroy(c);
        await run_messages(world, [{ type: 'render', req: 301, pageNum: 2, cssW: 400, dpr: 1, rotation: 0 }], lane + ' B4d');
        ok(`B 字节压力：释放后下一条成功（${lane}）`,
            world.posted.some((p) => p.type === 'render-done' && p.req === 301));
    }
}

/* ══════════════════════════════════════════════════════════════════════════
 * C. 回收：窗口裁剪 / 压力丢池 / 取消归还 / 关闭归零
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_reclaim(lane) {
    const world = make_world();
    world.memory.configure_budget(RENDER_LANE_BUDGETS[lane]);
    const radius = world.memory.near_term_radius;

    await run_messages(world, [{ type: 'render', req: 1, pageNum: 1, cssW: 400, dpr: 1, rotation: 0 }], lane + ' C1');
    const pool = world.self.__vp_render_canvas_pool;
    ok(`C 回收：完成后整页画布入池（${lane}）`, !!pool && pool.map.size === 1 && pool.bytes > 0,
        pool ? `${pool.map.size}/${pool.bytes}` : 'no-pool');

    // 解析页：只保留当前页 ± 近邻半径，更远的立即释放并 cleanup。
    await run_messages(world, [{ type: 'render', req: 2, pageNum: 100, cssW: 120, dpr: 1, rotation: 0 }], lane + ' C2');
    await run_messages(world, [{ type: 'render', req: 3, pageNum: 100 + radius + 2, cssW: 120, dpr: 1, rotation: 0 }], lane + ' C3');
    ok(`C 回收：窗口外解析页立即释放（${lane}）`, !world.page_cache.has(100));
    ok(`C 回收：释放的解析页执行 cleanup（${lane}）`, (world.doc.pages.get(100)?.cleaned || 0) >= 1);

    // 压力：临时画布顶满 → 投机性的整页池先被丢弃。
    const live = [];
    for (let i = 0; i < world.memory.temp_max; i++) {
        try { live.push(world.factory.create(2048, 2048)); } catch (_) { break; }
    }
    const cssW = lane === 'prefetch' ? 400 : 11577;
    await run_messages(world, [{ type: 'render', req: 4, pageNum: 2, cssW, dpr: 1, rotation: 0 }], lane + ' C4');
    const poolAfter = world.self.__vp_render_canvas_pool;
    ok(`C 回收：压力时先丢整页池（${lane}）`,
        !poolAfter || poolAfter.map.size === 0, poolAfter ? `${poolAfter.map.size}/${poolAfter.bytes}` : 'no-pool');
    for (const c of live) world.factory.destroy(c);
    eq(`C 回收：移除压力后临时账本归位（${lane}）`,
        [world.memory.temp_bytes, world.memory.temp_count].join('/'), '0/0');
    await run_messages(world, [{ type: 'render', req: 5, pageNum: 3, cssW: 200, dpr: 1, rotation: 0 }], lane + ' C5');
    ok(`C 回收：移除压力后 worker 继续服务（${lane}）`,
        world.posted.some((p) => p.type === 'render-done' && p.req === 5));

    // 取消在途：整页账本立即归还，任务表清空。
    {
        const world2 = make_world({ doc: make_doc(undefined, { hold: true }) });
        world2.memory.configure_budget(RENDER_LANE_BUDGETS[lane]);
        const pending = world2.onmessage({ data: { type: 'render', req: 6, pageNum: 1, cssW: 400, dpr: 1, rotation: 0 } });
        await tick();
        ok(`C 回收：在途整页已记账（${lane}）`, world2.memory.page_bytes > 0, String(world2.memory.page_bytes));
        await world2.onmessage({ data: { type: 'cancel', req: 6 } });
        const s = await settle(pending, 'cancel-' + lane);
        ok(`C 回收：取消后在途账本归还（${lane}）`,
            !s.timeout && world2.memory.page_bytes === 0 && world2.render_tasks.size === 0,
            `page=${world2.memory.page_bytes} tasks=${world2.render_tasks.size}`);
        ok(`C 回收：取消按取消语义收尾（${lane}）`,
            world2.posted.some((p) => p.type === 'render-error' && p.req === 6 && p.cancelled === true));
        await run_messages(world2, [{ type: 'close' }], lane + ' C-cancel-close');
    }

    // 关闭：全部归零、所有表/池清空、残留 backing store 真正释放。
    const leftover = world.factory.create(1024, 1024);
    await run_messages(world, [{ type: 'close' }], lane + ' C6');
    const m = world.memory;
    eq(`C 回收：关闭后画布/解析/总账归零（${lane}）`,
        [m.canvas_bytes(), m.parsed_bytes(), m.total_bytes()].join('/'), '0/0/0');
    eq(`C 回收：关闭后页缓存清空（${lane}）`,
        [world.page_cache.size, world.measure_page_cache.size].join('/'), '0/0');
    eq(`C 回收：关闭后临时画布表清空（${lane}）`, m.temp_records.size, 0);
    eq(`C 回收：关闭后整页池清空（${lane}）`, world.self.__vp_render_canvas_pool, null);
    ok(`C 回收：关闭后残留临时画布 backing store 被释放（${lane}）`,
        leftover.canvas.width === 0 && leftover.canvas.height === 0,
        `${leftover.canvas.width}x${leftover.canvas.height}`);
}

/* ══════════════════════════════════════════════════════════════════════════
 * D. 无异常退出：每条失败路径之后线程都继续服务
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_fault_survival() {
    const world = make_world();
    world.memory.configure_budget(RENDER_LANE_BUDGETS.prefetch);

    // D1. render 同步抛错 → 按消息消化，下一条继续。
    world.doc.pages.set(1, make_page(1));
    world.doc.pages.get(1).render = () => { throw new Error('render exploded'); };
    await run_messages(world, [{ type: 'render', req: 1, pageNum: 1, cssW: 800, dpr: 1, rotation: 0 }], 'D1');
    const e1 = world.posted.find((p) => p.type === 'render-error' && p.req === 1);
    ok('D 故障存活：抛错的 render 被结构化消化',
        e1?.kind === 'other' && e1?.cancelled === false, JSON.stringify(e1));
    await run_messages(world, [{ type: 'render', req: 2, pageNum: 2, cssW: 400, dpr: 1, rotation: 0 }], 'D1-next');
    ok('D 故障存活：抛错之后下一条 render 成功',
        world.posted.some((p) => p.type === 'render-done' && p.req === 2));

    // D2. measure 抛错 → measure-error，下一条 measure 继续。
    world.doc.pages.set(3, make_page(3));
    const page3 = world.doc.pages.get(3);
    const vp3 = page3.getViewport;
    let bad = true;
    page3.getViewport = (o) => {
        if (bad && o && o.rotation !== undefined) { bad = false; throw new Error('measure exploded'); }
        return vp3(o);
    };
    await run_messages(world, [{ type: 'measure', req: 3, pageNum: 3, rotation: 0 }], 'D2');
    ok('D 故障存活：抛错的 measure 回 measure-error',
        world.posted.some((p) => p.type === 'measure-error' && p.req === 3));
    await run_messages(world, [{ type: 'measure', req: 4, pageNum: 3, rotation: 0 }], 'D2-next');
    ok('D 故障存活：后续 measure 仍成功',
        world.posted.some((p) => p.type === 'measured' && p.req === 4));

    // D3. postMessage 失败（transfer 抛错）→ worker-fault + 等价 render-error，位图关闭。
    const realPost = world.self.postMessage;
    let failNext = true;
    world.self.postMessage = (m, t) => {
        if (failNext && m.type === 'render-done') { failNext = false; throw new Error('transfer failed'); }
        realPost(m, t);
    };
    await run_messages(world, [{ type: 'render', req: 5, pageNum: 2, cssW: 800, dpr: 1, rotation: 0 }], 'D3');
    ok('D 故障存活：postMessage 失败被结构化上报（worker-fault）',
        world.posted.some((p) => p.type === 'worker-fault' && p.kind === 'postMessage'));
    ok('D 故障存活：并且仍发出等价 render-error（宿主槽位不悬着）',
        world.posted.some((p) => p.type === 'render-error' && p.req === 5));
    eq('D 故障存活：发送失败的位图被显式释放', OffscreenCanvasMock.last_transfer?.closed, true);
    world.self.postMessage = realPost;
    await run_messages(world, [{ type: 'render', req: 6, pageNum: 2, cssW: 400, dpr: 1, rotation: 0 }], 'D3-next');
    ok('D 故障存活：postMessage 恢复后下一条成功',
        world.posted.some((p) => p.type === 'render-done' && p.req === 6));

    // D4. 全局 error / unhandledrejection：只上报诊断，不退出，之后继续服务。
    world.self.listeners.error?.({ error: new Error('global boom'), preventDefault() {} });
    world.self.listeners.unhandledrejection?.({ reason: new Error('global nope'), preventDefault() {} });
    ok('D 故障存活：全局 error 上报 worker-fault 且不退出',
        world.posted.some((p) => p.type === 'worker-fault' && p.kind === 'error'));
    ok('D 故障存活：全局 unhandledrejection 上报 worker-fault',
        world.posted.some((p) => p.type === 'worker-fault' && p.kind === 'unhandledrejection'));
    await run_messages(world, [{ type: 'render', req: 7, pageNum: 2, cssW: 400, dpr: 1, rotation: 0 }], 'D4-next');
    ok('D 故障存活：全局异常之后仍继续服务',
        world.posted.some((p) => p.type === 'render-done' && p.req === 7));
    ok('D 故障存活：全程没有致命退出消息（fatal）',
        !world.posted.some((p) => p.type === 'fatal'));
    eq('D 故障存活：收尾后在途任务表为空', world.render_tasks.size, 0);
}

/* ══════════════════════════════════════════════════════════════════════════
 * E. 重复渲染与合流（宿主层；两条车道共用同一实现，逐车道各跑一遍）
 * ══════════════════════════════════════════════════════════════════════════ */
const E_CLOCK = { t: 1_000_000 };

function make_host(lane) {
    const host = new PdfRenderWorkerHost({ lane });
    const worker = new FakeWorker();
    worker.onmessage = (e) => host._on_message(e.data);
    host._worker = worker;
    host.available = true;
    host._now = () => E_CLOCK.t;
    return { host, worker };
}

async function open_host(host, doc) {
    const p = host.ensure_document(doc);
    await tick();
    const open = host._worker.posted.filter((x) => x.msg.type === 'open').pop();
    if (!open) throw new Error('open 未派发');
    host._worker.reply({ type: 'opened', id: open.msg.id });
    const s = await settle(p, 'open-host');
    return s.v;
}

const count_cancels = (worker, req) =>
    worker.posted.filter((x) => x.msg.type === 'cancel' && x.msg.req === req).length;

/**
 * 同一个 (页, 参数) 在旧请求仍有效时被再次派发 = 可避免的重复栅格化。
 * 用 worker 视角维护「在途等价结果」表：cancel / 完成都会让它失效。
 */
function count_duplicate_dispatches(worker) {
    const live = new Map();
    let dup = 0;
    for (const { msg } of worker.posted) {
        if (msg.type === 'render') {
            const key = msg.pageNum + ':' + msg.cssW + ':' + msg.dpr + ':' + msg.rotation;
            if (live.has(key)) dup++;
            live.set(key, msg.req);
        } else if (msg.type === 'cancel') {
            for (const [k, r] of [...live]) if (r === msg.req) live.delete(k);
        }
    }
    return dup;
}

async function run_coalescing_lane(lane) {
    const doc = { _vpPdfUrl: 'http://127.0.0.1:9999/tok-' + lane, _vpRangeChunk: 65536 };
    const { host, worker } = make_host(lane);
    eq(`E 合流：文档打开（${lane}）`, await open_host(host, doc), true);
    host._max_inflight = 1;

    // ---- E1. 同页同参数并发：合流成最新一条 ----
    worker.posted.length = 0;
    const p1 = host.render(5, 800, 1);
    const req1 = host._by_page.get(5);
    const p2 = host.render(5, 800, 1);
    eq(`E 合流：同页并发在途仍只有一条（${lane}）`, host._inflight.size, 1);
    eq(`E 合流：被取代的在途请求恰好一次 cancel（${lane}）`, count_cancels(worker, req1), 1);
    const req2 = host._by_page.get(5);
    ok(`E 合流：合流键指向最新请求（${lane}）`, req2 !== req1);
    // 新语义（origin/main Beta6 的「合流/取消立即释放槽位」）：旧在途请求被移出
    // 在途表、看门狗结算、向 worker 发 cancel 之后，槽位当场让给新请求，不再等
    // worker 的 render-error 确认。旧请求的迟到回复无人接收（位图会被显式关闭）。
    // 仍须钉住两件事：每个被取代者恰好一次 cancel，且相同参数不重复派发。
    eq(`E 合流：新请求立即派发（槽位即时释放，不等旧请求确认）（${lane}）`,
        posted(worker, 'render').filter((x) => x.msg.pageNum === 5).length, 2);
    {
        const seq = worker.posted.map((x) => x.msg);
        const cancel_i = seq.findIndex((m) => m.type === 'cancel' && m.req === req1);
        const render_i = seq.findIndex((m) => m.type === 'render' && m.req === req2);
        ok(`E 合流：cancel 先于新请求派发（${lane}）`,
            cancel_i >= 0 && render_i >= 0 && cancel_i < render_i,
            `cancel@${cancel_i} render@${render_i}`);
    }
    const s1 = await settle(p1, 'coalesce-1-' + lane);
    eq(`E 合流：被取代的请求按取消语义 settle（不等 worker 确认）（${lane}）`,
        s1.e?.name, 'RenderingCancelledException');
    worker.reply({ type: 'render-error', req: req1, cancelled: true });
    eq(`E 合流：旧请求迟到确认不触发重复派发（${lane}）`,
        posted(worker, 'render').filter((x) => x.msg.pageNum === 5).length, 2);
    eq(`E 合流：同页同参数不重复派发（${lane}）`, count_duplicate_dispatches(worker), 0);

    // ---- E2. 参数快速变化：每次取代在途请求恰好一次 cancel ----
    // 槽位立即释放后，取代总是发生在「在途」而不是「排队」：排队态只在并发上限
    // 被别的页占满时出现，这里单页连续改参，每一条都被立即派发。
    const p3 = host.render(5, 900, 1);          // 取代在途 req2
    eq(`E 快速改参：在途取代恰好一次 cancel（${lane}）`, count_cancels(worker, req2), 1);
    const req3 = host._by_page.get(5);
    const p4 = host.render(5, 1000, 1);         // 取代在途 req3（已立即派发）
    eq(`E 快速改参：再次取代仍恰好一次 cancel（${lane}）`, count_cancels(worker, req3), 1);
    const req4 = host._by_page.get(5);
    const p5 = host.render(5, 1100, 1);         // 取代在途 req4（已立即派发）
    eq(`E 快速改参：第三次取代仍恰好一次 cancel（${lane}）`, count_cancels(worker, req4), 1);
    eq(`E 快速改参：合流表始终只有一个键（${lane}）`, host._by_page.size, 1);
    eq(`E 快速改参：在途不超过并发上限（${lane}）`, host._inflight.size <= host._max_inflight, true);
    worker.reply({ type: 'render-error', req: req2, cancelled: true });
    const [s2, s3, s4] = await Promise.all([settle(p2), settle(p3), settle(p4)]);
    eq(`E 快速改参：被取代者全部按取消 settle（${lane}）`,
        [s2.e?.name, s3.e?.name, s4.e?.name].join(','),
        'RenderingCancelledException,RenderingCancelledException,RenderingCancelledException');
    await tick();
    const req5 = host._by_page.get(5);
    const render5 = posted(worker, 'render').filter((x) => x.msg.req === req5);
    eq(`E 快速改参：最终只剩最新一条被派发（${lane}）`, render5.length, 1);
    worker.reply({ type: 'render-done', req: req5, bitmap: new BitmapMock(8, 8), width: 8, height: 8 });
    const s5 = await settle(p5);
    eq(`E 快速改参：最新一条正常完成（${lane}）`, s5.v?.width, 8);

    // ---- E3. 迟到回复：无人接收的位图必须显式关闭 ----
    const late = new BitmapMock(8, 8);
    worker.reply({ type: 'render-done', req: req2, bitmap: late, width: 8, height: 8 });
    eq(`E 迟到回复：无人接收的位图被显式关闭（${lane}）`, late.closed, true);

    // ---- E4. 关闭文档后迟到的位图同样关闭 ----
    const p6 = host.render(6, 800, 1);
    const req6 = host._by_page.get(6);
    host.close_document();
    const s6 = await settle(p6);
    eq(`E 合流：关闭文档时在途请求按取消 settle（${lane}）`,
        s6.e?.name, 'RenderingCancelledException');
    const late2 = new BitmapMock(8, 8);
    worker.reply({ type: 'render-done', req: req6, bitmap: late2, width: 8, height: 8 });
    eq(`E 迟到回复：关闭文档后迟到的位图同样被关闭（${lane}）`, late2.closed, true);

    // ---- E5. 反证：合流索引丢失时，同一份工作会被重复派发 ----
    await open_host(host, doc);
    host._max_inflight = 2;
    worker.posted.length = 0;
    const a = host.render(9, 800, 1);
    host._by_page.clear();   // 反证：没有合流索引就认不出「同一份工作在途」
    const b = host.render(9, 800, 1);
    eq(`E 反证：失去合流索引后同页同参数被重复派发（${lane}）`,
        count_duplicate_dispatches(worker), 1);
    host.close_document();
    await Promise.allSettled([a, b]);
    eq(`E 合流：关闭后合流表/在途表清空（${lane}）`,
        [host._by_page.size, host._inflight.size].join('/'), '0/0');
}

/* ══════════════════════════════════════════════════════════════════════════
 * F. 负载下的车道隔离（真实 PdfRenderLaneManager + 两个真实宿主）
 * ══════════════════════════════════════════════════════════════════════════ */
function mk_lanes() {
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
    const flush = (max = 8) => { let n = 0; while (idle.length && n++ < max) idle.shift()(); };
    const drain = () => { let n = 0; while (idle.length && n++ < 100) idle.shift()(); return idle.length; };
    return { mgr, hosts, idle, flush, drain };
}

function reply_open(worker) {
    const open = worker.posted.filter((x) => x.msg.type === 'open').pop();
    if (!open) throw new Error('reply_open: 没有待回复的 open');
    worker.reply({ type: 'opened', id: open.msg.id });
}

async function open_lanes(ctx, doc) {
    const p = ctx.mgr.ensure_document(doc);
    await tick();
    reply_open(ctx.hosts.display._worker);
    const opened = await p;
    ctx.flush();            // 空闲窗口：懒创建预取宿主并打开
    await tick();
    if (ctx.hosts.prefetch && posted(ctx.hosts.prefetch._worker, 'open').length) {
        reply_open(ctx.hosts.prefetch._worker);
    }
    await tick(); await tick();
    return opened;
}

async function run_lane_isolation() {
    const ctx = mk_lanes();
    const doc = { _vpPdfUrl: 'http://127.0.0.1:9999/tok-lanes', _vpRangeChunk: 65536 };
    eq('F 车道隔离：双车道打开', await open_lanes(ctx, doc), true);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    eq('F 车道隔离：预取车道懒创建并打开', !!p && ctx.mgr.lane_status().prefetch?.ready, true);

    // 饱和预取：1 条在途 + 6 条排队。
    const pre1 = ctx.mgr.render(50, 800, 1, true);
    ctx.flush();
    eq('F 车道隔离：预取任务被派发', posted(p._worker, 'render').length, 1);
    const backlog = [];
    for (let i = 0; i < 6; i++) backlog.push(ctx.mgr.render(60 + i, 800, 1, true));
    ctx.flush();
    eq('F 车道隔离：预取饱和后不再派发新任务', posted(p._worker, 'render').length, 1);

    // 显示请求到达：自己的车道立即派发，不被预取饱和拖住。
    const d_before = posted(d._worker, 'render').length;
    const pd = ctx.mgr.render(1, 800, 1);
    eq('F 车道隔离：显示请求立即派发（不等预取）',
        posted(d._worker, 'render').length, d_before + 1);

    // 在途预取自然完成（不是取消）：预取空出槽位并重新排上空闲窗口。
    eq('F 车道隔离：在途预取不被取消', posted(p._worker, 'cancel').length, 0);
    const pre_req1 = [...p._inflight.keys()][0];
    p._worker.reply({ type: 'render-done', req: pre_req1, bitmap: new BitmapMock(8, 8), width: 8, height: 8 });
    await settle(pre1, 'prefetch-1');

    // 显示仍忙 → 窗口不得派发下一个预取。
    ctx.flush();
    eq('F 车道隔离：显示忙时预取暂停', posted(p._worker, 'render').length, 1);

    // 显示完成 → 预取恢复派发（空槽 + 排队项都被利用）。
    const d_req1 = [...d._inflight.keys()][0];
    d._worker.reply({ type: 'render-done', req: d_req1, bitmap: new BitmapMock(8, 8), width: 8, height: 8 });
    await settle(pd, 'display-1');
    ctx.flush();
    eq('F 车道隔离：显示空闲后预取恢复', posted(p._worker, 'render').length, 2);

    // 再来一条在途显示请求，然后预取在负载中崩溃。
    const pd2 = ctx.mgr.render(2, 800, 1);
    const d_req2 = [...d._inflight.keys()][0];
    const d_bytes2 = d._inflight_bytes;
    ctx.flush();   // 显示忙：即使有窗口也不得再派发预取
    p._on_worker_down('load: prefetch crash');
    ok('F 车道隔离：预取崩溃不拒绝显示请求',
        d._inflight.has(d_req2) && d._inflight_bytes === d_bytes2
        && d.available === true && d._crash_times.length === 0,
        `inflight=${d._inflight.size} bytes=${d._inflight_bytes} available=${d.available} crashes=${d._crash_times.length}`);
    const dw = d._worker;
    if (dw) dw.reply({ type: 'render-done', req: d_req2, bitmap: new BitmapMock(8, 8), width: 8, height: 8 });
    const sd2 = await settle(pd2, 'display-after-crash');
    eq('F 车道隔离：显示请求在预取崩溃后照常完成', sd2.v?.width, 8);

    const settled_backlog = await Promise.all(backlog.map((x, i) => settle(x, 'backlog-' + i)));
    eq('F 车道隔离：预取崩溃按崩溃语义收尾', settled_backlog[0].e?.name, 'WorkerCrashedError');
    ok('F 车道隔离：预取积压全部 settle（不悬挂）',
        settled_backlog.every((x) => !x.timeout),
        settled_backlog.map((x) => x.timeout || x.e?.name || 'ok').join(','));
    ok('F 车道隔离：预取进入有界重启而非永久禁用',
        p.available === true && p.is_restarting() === true,
        `available=${p.available} restarting=${p.is_restarting()}`);

    ctx.mgr.close_document();
    ctx.flush();
    eq('F 车道隔离：关闭后空闲窗口排空', ctx.drain(), 0);
}

/* ══════════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log('渲染 worker 负载稳定性：双车道 × 持续负载 / 超额 / 回收 / 故障 / 合流 / 车道隔离');
    for (const lane of ['display', 'prefetch']) await run_sustained_load(lane);
    for (const lane of ['display', 'prefetch']) await run_over_cap(lane);
    for (const lane of ['display', 'prefetch']) await run_reclaim(lane);
    await run_fault_survival();
    await with_fake_timers(async (fake) => {
        for (const lane of ['display', 'prefetch']) await run_coalescing_lane(lane);
        eq('E 合流：收尾后没有遗留看门狗定时器', fake.armed().length, 0);
    });
    await with_fake_timers(async (fake) => {
        await run_lane_isolation();
        eq('F 车道隔离：收尾后没有遗留看门狗定时器', fake.armed().length, 0);
    });

    // 收尾再放一个宏任务：让迟到的 rejection 有机会被收集器看到。
    await tick(); await tick();
    ok('D 全局：全程零未处理 rejection', unhandled.length === 0,
        unhandled.slice(0, 2).map(String).join(' | '));
    ok('D 全局：全程零未捕获异常', uncaught.length === 0,
        uncaught.slice(0, 2).map(String).join(' | '));

    console.log('');
    console.log('==================== 汇总 ====================');
    console.log(`  PASS ${pass}   FAIL ${fail}`);
    if (failures.length) console.log('  失败: ' + failures.join('; '));
    if (fail) process.exitCode = 1;
}

main().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
