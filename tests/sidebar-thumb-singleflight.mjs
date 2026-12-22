/**
 * sidebar-thumb-singleflight.mjs —— 缩略图加载单飞队列的执行型守卫
 *
 * 真机症状：优化缩略图加载后有概率窗口渲染异常 → 黑窗。
 * 根因不是单条渲染太慢，而是**并发**：
 *   - 老代码只有 priority 那条闭包队列限到 1；
 *   - IntersectionObserver 回调对 200px margin 内的 ~10 个条目**直接**调
 *     _load_page_sidebar_thumbnail，把限流整个绕过；
 *   - 无 IO 兜底、失败重试也都是直接调。
 *   每条链末端都会申请 canvas backing store + 收 ImageBitmap + toBlob，
 *   十几条同时跑就把渲染进程的纹理/位图预算顶爆。
 *
 * 本文件把真实源码里的方法切出来配 mock 执行，证明：
 *   1. observer 一批 10 条 entry 进来，同时只有 1 条渲染链在跑；
 *   2. 同一页重复入队只栅格化一次；
 *   3. reset（关侧边栏/换文档/旋转）作废在途队列，旧结果不再派活；
 *   4. ImageBitmap 在 finally 里无条件 close（漏一个就少释放一份 GPU 纹理）。
 *
 * 用法：node tests/sidebar-thumb-singleflight.mjs
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const DR = read_reader_source().replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const tick = () => new Promise(r => setTimeout(r, 0));

/** 花括号配平切方法体（仓库惯用，返回不含签名的函数体） */
function extractMethod(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    (?:async\\s+)?' + name + '\\s*\\(');
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法 ' + name);
    return lines.slice(start + 1, end).join('\n');
}

function mockReader(n = 10, win = {}, doc = {}) {
    const releases = [];
    const timers = [];
    const mockSetTimeout = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
    const mockClearTimeout = (t) => { if (t) t.cleared = true; };
    const m = {
        _sidebar_thumb_queue: [],
        _sidebar_thumb_queued: new Set(),
        _sidebar_thumb_draining: false,
        _sidebar_thumb_gen: 0,
        _sidebar_thumb_active: null,
        _sidebar_thumb_cancelled: new Set(),
        _sidebar_thumb_exit_timers: new Map(),
        _sidebar_thumb_root: null,
        _render_host: null,
        _sidebar_thumbnail_cache: new Map(),
        _thumbnail_observer: null,
        _thumbnail_observer_root: null,
        active_page_index: -1, // 让所有条目都进 deferred 分支（observer 路径）
        page_manager: { pages_list: Array.from({ length: n }, (_, i) => ({ page_num: i + 1 })) },
        loads: [], active: 0, maxActive: 0,
        async _load_page_sidebar_thumbnail(i, img) {
            this.active++;
            this.maxActive = Math.max(this.maxActive, this.active);
            this.loads.push(i);
            await new Promise(r => releases.push(r));
            this.active--;
        },
    };
    const PARAMS = {
        _sidebar_thumb_enqueue: 'page_index, img, prefetch',
        _sidebar_thumb_drain: '',
        _sidebar_thumb_reset: '',
        _sidebar_thumb_prune: '',
        _sidebar_thumb_cancel_render: 'page_index, page',
        _sidebar_thumb_defer_cancel: 'page_index, img',
        _sidebar_thumb_cancel_defer: 'img',
        _sidebar_thumb_cancel_queued: 'page_index, img',
        _setup_page_sidebar_thumbnail_loading: 'content',
    };
    for (const [name, params] of Object.entries(PARAMS)) {
        // 统一包成 async：drain 本体带 await，其余方法多包一层不改变行为
        const outer = new Function('window', 'document', 'IntersectionObserver', 'setTimeout', 'clearTimeout',
            'return async function(' + params + '){' + extractMethod(DR, name) + '}');
        const fn = outer(win, doc, win.IntersectionObserver, mockSetTimeout, mockClearTimeout);
        m[name] = fn.bind(m);
    }
    // 失效判定是同步谓词：不能像上面那样包成 async（Promise 恒为真值，
    // 所有条目都会被误判为失效）
    m._sidebar_thumb_item_stale = new Function(
        'return function(it){' + extractMethod(DR, '_sidebar_thumb_item_stale') + '}')();
    m._sidebar_thumb_item_stale = m._sidebar_thumb_item_stale.bind(m);
    m.releaseAll = () => { const rs = releases.splice(0); rs.forEach(r => r()); };
    m.pendingReleases = () => releases.length;
    m.fireExitTimers = () => {
        const due = timers.filter(t => !t.cleared);
        timers.length = 0;
        for (const t of due) t.fn();
    };
    m.exitTimers = () => timers.filter(t => !t.cleared);
    return m;
}

console.log('=== 1. observer 一批 entry 只起一条渲染链 ===');
{
    let io = null;
    const observed = [];
    class MockIO {
        constructor(cb, opts) { this.cb = cb; this.opts = opts; io = this; }
        observe(el) { observed.push(el); }
        unobserve() {}
        disconnect() { this.disconnected = true; }
    }
    const imgs = Array.from({ length: 10 }, (_, i) => ({
        dataset: { page: String(i) }, isConnected: true,
        classList: { remove() {} }, closest() { return null; },
    }));
    const content = { querySelectorAll: () => imgs };
    const m = mockReader(10, { IntersectionObserver: MockIO }, {});

    m._setup_page_sidebar_thumbnail_loading(content).catch(e => console.error('SETUP ERR', e));
    await tick();
    ok('条目全部交给 observer（observer 只建一次）', observed.length === 10 && io !== null,
        `observed=${observed.length} io=${!!io}`);

    // 模拟 observer 一次性报告 10 条 intersecting（真机滚一屏的典型情况）
    io.cb(observed.map(target => ({ isIntersecting: true, target })));
    ok('10 条 entry 只启动 1 条渲染链', m.loads.length === 1 && m.maxActive === 1,
        `loads=${JSON.stringify(m.loads)} maxActive=${m.maxActive}`);

    m.releaseAll(); await tick(); await tick();
    ok('第一条完成后才启动下一条（仍不并发）', m.loads.length === 2 && m.maxActive === 1,
        `loads=${m.loads.length} maxActive=${m.maxActive}`);

    // 全部放行，队列必须能自己排空（drain 尾部重新触发）
    for (let i = 0; i < 12; i++) { m.releaseAll(); await tick(); }
    ok('十页按顺序全部渲染完', m.loads.length === 10 && m.maxActive === 1,
        `loads=${m.loads.length} maxActive=${m.maxActive}`);
}

console.log('\n=== 2. 同页去重 / 失效条目跳过 ===');
{
    const m = mockReader(3);
    const img = { dataset: { page: '1' }, isConnected: true };
    m._sidebar_thumb_enqueue(1, img);
    m._sidebar_thumb_enqueue(1, img);
    m._sidebar_thumb_enqueue(1, img);
    m.releaseAll(); await tick(); await tick();
    ok('同一页重复入队只渲染一次', m.loads.length === 1 && m.maxActive === 1,
        `loads=${JSON.stringify(m.loads)}`);

    const detached = { dataset: { page: '2' }, isConnected: false };
    m._sidebar_thumb_enqueue(2, detached);
    await tick();
    ok('已分离的条目不再渲染（条目复用/侧边栏已关）', m.loads.length === 1,
        `loads=${JSON.stringify(m.loads)}`);
}

console.log('\n=== 3. reset 作废在途队列 ===');
{
    const m = mockReader(5);
    for (let i = 0; i < 4; i++) {
        m._sidebar_thumb_enqueue(i, { dataset: { page: String(i) }, isConnected: true });
    }
    ok('reset 前只启动第一条', m.loads.length === 1);
    const genBefore = m._sidebar_thumb_gen;
    m._sidebar_thumb_reset();
    ok('reset 自增代号并清空去重集合（旧项按代号跳过）',
        m._sidebar_thumb_gen === genBefore + 1 && m._sidebar_thumb_queued.size === 0);
    // 关键竞态：旋转后新侧边栏会立刻入队新项（这里刻意同页 1：去重集合若没清，
    // 新项会被误判重复）。若 drain 在代号变更时「整条清空」，新项也会被带走。
    m._sidebar_thumb_enqueue(1, { dataset: { page: '1' }, isConnected: true });
    m.releaseAll(); await tick(); await tick(); await tick();
    ok('reset 后旧队列不再派活，新代号项照常加载',
        JSON.stringify(m.loads) === JSON.stringify([0, 1]),
        `loads=${JSON.stringify(m.loads)}`);
    ok('全程单飞', m.maxActive === 1, `maxActive=${m.maxActive}`);
}

console.log('\n=== 4. 位图生命周期（源码契约） ===');
{
    const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const src = strip(read_reader_source());
    const render = extractMethod(src, '_render_page_sidebar_pdf_thumbnail');
    ok('拿到位图后记入局部 bitmap 变量', /bitmap = res\?\.bitmap \|\| null;/.test(render));
    ok('位图在 finally 里无条件 close', /finally\s*\{[\s\S]*?bitmap\.close\(\)/.test(render));
    ok('不再只有成功分支才 close（老写法漏位图）',
        !/try \{ res\.bitmap\.close\(\); \}/.test(render));
    ok('代号变更后不再分配画布 backing store',
        /render_gen !== this\._sidebar_thumb_gen\) return;/.test(render));

    // 接线守卫：这些路径没有执行覆盖，但漏一条就又出现并发旁路
    ok('入队时拒绝已分离/已渲染条目',
        /!img\.isConnected \|\| img\.dataset\.rendered === 'true'/.test(
            extractMethod(src, '_sidebar_thumb_enqueue')));
    ok('prune 按代号丢弃旧项',
        /it\.gen !== this\._sidebar_thumb_gen/.test(extractMethod(src, '_sidebar_thumb_item_stale')));
    const loadOne = extractMethod(src, '_load_page_sidebar_thumbnail');
    ok('失败重试也入队（不直接并发调）',
        /setTimeout[\s\S]{0,500}_sidebar_thumb_enqueue\(page_index, img\)/.test(loadOne));
    ok('关侧边栏统一收口会作废在途队列',
        /_sidebar_thumb_reset\(\)/.test(extractMethod(src, '_close_page_sidebar')));
    ok('旋转/换文档释放条目时作废在途队列',
        /_sidebar_thumb_reset\(\)/.test(extractMethod(src, '_release_sidebar_items')));

    // 离场缓冲的接线守卫（真实时序在上一节执行）
    const setup = extractMethod(src, '_setup_page_sidebar_thumbnail_loading');
    ok('视口前后留一页多的余量（不刚出去就取消）', /rootMargin: '480px 0px'/.test(setup));
    ok('离场走延迟撤销，不立刻取消', /_sidebar_thumb_defer_cancel\(page_index, img\)/.test(setup));
    ok('重新进入视口撤销待执行的取消', /_sidebar_thumb_cancel_defer\(img\)/.test(setup));
    ok('prune 会取消已失效的在途渲染',
        /_sidebar_thumb_cancel_render\(active\.page_index, active\.page\)/.test(
            extractMethod(src, '_sidebar_thumb_prune')));
    ok('取消在途渲染会通知 worker 的缩略图车道',
        /cancel_thumb\(page\.page_num\)/.test(extractMethod(src, '_sidebar_thumb_cancel_render')));
    ok('队列清理取消的页不再重试',
        /_sidebar_thumb_cancelled\.has\(page_index\)/.test(
            extractMethod(src, '_load_page_sidebar_thumbnail')));
    ok('worker 侧取消认 thumb 合流通道（不与正文 cancel_render 混用）',
        /const key = `thumb:\$\{pageNum\}`/.test(
            fs.readFileSync('src/modules/pdf/render-worker-host.js', 'utf8')));
}

console.log('\n=== 5. 队列及时清理 + 离场前后缓冲 ===');
{
    const m = mockReader(6);
    const cancelled = [];
    m._render_host = { available: true, cancel_thumb: (p) => cancelled.push(p) };
    const root = { isConnected: true, contains: (img) => img.in_root !== false };
    m._sidebar_thumb_root = root;
    const mk = (i) => ({ dataset: { page: String(i) }, isConnected: true, in_root: true });

    const i0 = mk(0), i2 = mk(2);
    m._sidebar_thumb_enqueue(0, i0);           // 进入渲染
    m._sidebar_thumb_enqueue(2, i2);           // 排队
    m._sidebar_thumb_enqueue(3, mk(3));        // 排队
    ok('单飞：排队项 2 个', m._sidebar_thumb_queue.length === 2,
        `queue=${m._sidebar_thumb_queue.length}`);

    // 页 2 被虚拟窗口移走（节点脱离树）→ 下次入队时 prune 必须摘掉它
    i2.isConnected = false;
    m._sidebar_thumb_enqueue(4, mk(4));
    ok('滚出窗口的排队项被及时摘掉',
        !m._sidebar_thumb_queue.some(it => it.page_index === 2) &&
        !m._sidebar_thumb_queued.has(2));

    // 离场不立刻取消：先延迟，期间重新进入就撤销
    i0.in_root = false; // 活动页滚出预留带
    m._sidebar_thumb_defer_cancel(0, i0);
    ok('离场先排延迟，不立刻取消', m.exitTimers().length === 1 && cancelled.length === 0,
        `timers=${m.exitTimers().length} cancelled=${JSON.stringify(cancelled)}`);
    m._sidebar_thumb_cancel_defer(i0); // 用户又滑回来
    ok('重新进入视口撤销延迟取消', m.exitTimers().length === 0 && cancelled.length === 0);

    // 真的滚走了：延迟到期后才取消在途渲染
    m._sidebar_thumb_defer_cancel(0, i0);
    m.fireExitTimers();
    ok('延迟到期后才取消在途渲染', cancelled.length === 1 && cancelled[0] === 1,
        `cancelled=${JSON.stringify(cancelled)}`);
    ok('被取消页标记作废（结果到达后丢位图）', m._sidebar_thumb_cancelled.has(0));

    // worker 没有 cancel_thumb 时也不能把用户划走的页留在队列里空等
    const m2 = mockReader(6);
    m2._sidebar_thumb_root = root;
    m2._render_host = null;
    m2._sidebar_thumb_enqueue(0, mk(0));
    m2._sidebar_thumb_enqueue(5, mk(5));
    const i5 = m2._sidebar_thumb_queue.find(it => it.page_index === 5).img;
    i5.isConnected = false;
    m2._sidebar_thumb_enqueue(4, mk(4));
    ok('取消通道不可用时仍摘掉失效排队项',
        !m2._sidebar_thumb_queue.some(it => it.page_index === 5));
}

console.log('\n=== 6. 高压：400 页滚动风暴仍单飞、有界、可作废 ===');
{
    const N = 400;
    const m = mockReader(N);
    const mk = (i) => ({ dataset: { page: String(i) }, isConnected: true });
    const order = [];
    for (let i = 0; i < N; i++) order.push((i * 37) % N);   // 非顺序滚动（37 与 400 互素）
    for (const i of order) m._sidebar_thumb_enqueue(i, mk(i));
    ok('一次滚过 400 页：队列按页去重，恰好 N-1 条（在途 1）',
        m._sidebar_thumb_queue.length === N - 1, `queue=${m._sidebar_thumb_queue.length}`);
    ok('风暴中仍单飞', m.maxActive === 1 && m.active === 1, `maxActive=${m.maxActive}`);

    const qlen = m._sidebar_thumb_queue.length;
    for (let i = 0; i < N; i += 7) m._sidebar_thumb_enqueue(i, mk(i));
    ok('重复入队不增长队列（去重集合覆盖在途与排队）',
        m._sidebar_thumb_queue.length === qlen, `${qlen} → ${m._sidebar_thumb_queue.length}`);

    // 边滚边放行：每次只放一条，drain 必须始终单飞且不重复渲染同页
    for (let k = 0; k < 50; k++) { m.releaseAll(); await tick(); await tick(); }
    ok('50 轮放行后仍单飞', m.maxActive === 1, `maxActive=${m.maxActive}`);
    ok('已渲染页不重复渲染', new Set(m.loads).size === m.loads.length,
        `loads=${m.loads.length} unique=${new Set(m.loads).size}`);

    // 中途关侧边栏/旋转：旧代号的整条队列作废，只有新代号项继续
    const loadsBefore = m.loads.length;
    m._sidebar_thumb_reset();
    m._sidebar_thumb_enqueue(5, mk(5));
    m.releaseAll(); await tick(); await tick();
    ok('reset 后旧排队项不再派活，新代号项照常加载',
        m.loads.length === loadsBefore + 1 && m.loads[m.loads.length - 1] === 5,
        `before=${loadsBefore} after=${m.loads.length} last=${m.loads[m.loads.length - 1]}`);
    m.releaseAll(); await tick(); await tick();
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}
