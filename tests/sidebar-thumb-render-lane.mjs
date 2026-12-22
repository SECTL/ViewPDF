/**
 * sidebar-thumb-render-lane.mjs —— 侧边栏滚动导致页面空白/闪烁的执行型守卫
 *
 * 根因：render-worker-host 的「按页合流」只有一个 key 空间（pageNum），
 * 正文可见页渲染和侧边栏缩略图共用它 → 缩略图请求会取消正文在途渲染；
 * 取消在 _render_pdf_page_direct 里被静默吞掉、无人重试 → 页面空白。
 *
 * 本文件真跑真实源码：
 *   1. PdfRenderWorkerHost.render()（node 下 Worker 不存在，stub _worker）
 *      - 缩略图通道不得取消正文请求
 *      - 同通道内同页合流仍然生效（刻意行为不能被修丢）
 *      - cancel_render(pageNum) 只作用于正文通道
 *   2. _setup_virtual_page_sidebar 的窗口重建：范围没变不重建；滚动中
 *      不立刻派发缩略图（空闲后再补）；释放缓存后代号变化强制重建。
 *
 * 用法：node tests/sidebar-thumb-render-lane.mjs
 */
import fs from 'node:fs';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';
import { read_reader_source } from './_reader-source.mjs';

const DR = read_reader_source().replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const tick = () => new Promise(r => setTimeout(r, 0));

/** 花括号配平切方法体（仓库惯用） */
function extractMethod(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    ' + name + '\\s*\\(');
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

function mkHost() {
    const host = new PdfRenderWorkerHost();
    host.available = true;
    const posted = [];
    host._worker = { postMessage: (m) => posted.push(m) };
    return { host, posted };
}
const renders = (posted) => posted.filter(m => m.type === 'render');
const cancels = (posted) => posted.filter(m => m.type === 'cancel');

/* ══════════ 1. 缩略图不得取消正文 ══════════ */
console.log('=== 1. 合流通道 ===');
{
    const { host, posted } = mkHost();
    const fg = host.render(5, 400, 2, false, 0);
    let fgErr = null;
    fg.catch(e => { fgErr = e; });
    const fgReq = renders(posted)[0].req;

    const th = host.render(5, 180, 1, true, 0, { coalesce_key: 'thumb' });
    let thErr = null;
    th.catch(e => { thErr = e; });
    await tick();

    ok('缩略图请求不取消同页的正文请求（空白页的根因）',
        cancels(posted).length === 0, 'cancels=' + JSON.stringify(cancels(posted)));
    ok('正文 promise 仍然存活（没被 reject）', fgErr === null);
    ok('缩略图也进了队列', renders(posted).length === 2);

    host._on_message({ type: 'render-done', req: fgReq, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1 });
    const fgRes = await fg;
    ok('正文结果正常返回', fgRes && fgRes.pageW === 1);
    ok('正文完成后清理自己的合流记录', host._by_page.has(5) === false);

    const thReq = renders(posted)[1].req;
    host._on_message({ type: 'render-done', req: thReq, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1 });
    await th;
    ok('缩略图完成后清理自己的合流记录', host._by_page.has('thumb:5') === false);
    ok('缩略图通道未被误判为失败', thErr === null);
}

/* ══════════ 1b. 缩略图车道让路于正文车道（执行型） ══════════ */
console.log('\n=== 1b. 缩略图车道让路 ===');
{
    // 播放次序：正文先派发，缩略图排在其后
    const { host, posted } = mkHost();
    const f1 = host.render(1, 400, 2, false, 0);
    const t1 = host.render(2, 180, 1, true, 0, { coalesce_key: 'thumb' });
    f1.catch(() => {}); t1.catch(() => {});
    ok('正文先派发，缩略图排在其后',
        renders(posted).map(m => m.pageNum).join(',') === '1,2',
        'order=' + renders(posted).map(m => m.pageNum).join(','));

    // 两个在途槽位都被正文占满、正文还有排队时：空出的槽位给正文，不给缩略图
    const h2 = mkHost();
    const a = h2.host.render(10, 400, 2, false, 0);
    const b = h2.host.render(11, 400, 2, false, 0);
    const t = h2.host.render(12, 180, 1, true, 0, { coalesce_key: 'thumb' });
    const c = h2.host.render(13, 400, 2, false, 0);
    [a, b, t, c].forEach(p => p.catch(() => {}));
    const [aReq, bReq] = renders(h2.posted).map(m => m.req);
    h2.posted.length = 0;
    h2.host._on_message({ type: 'render-done', req: aReq, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1 });
    ok('正文在排队时，缩略图不抢空出来的槽位',
        renders(h2.posted).some(m => m.pageNum === 13) &&
        !renders(h2.posted).some(m => m.pageNum === 12),
        'posted=' + JSON.stringify(renders(h2.posted).map(m => m.pageNum)));
    h2.host._on_message({ type: 'render-done', req: bReq, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1 });
    ok('正文车道空出来后缩略图才派发',
        renders(h2.posted).some(m => m.pageNum === 12),
        'posted=' + JSON.stringify(renders(h2.posted).map(m => m.pageNum)));

    // 缩略图队列有界：正文占满槽位时连续入队，队列不超过 在途上限 × 2
    const h3 = mkHost();
    h3.host.render(20, 400, 2, false, 0).catch(() => {});
    h3.host.render(21, 400, 2, false, 0).catch(() => {});
    for (const p of [22, 23, 24, 25, 26]) h3.host.render(p, 180, 1, true, 0, { coalesce_key: 'thumb' }).catch(() => {});
    ok('缩略图队列有界（上限 = 在途上限 × 2）',
        h3.host._thumb_queue.length <= h3.host._thumb_max_inflight * 2,
        `queued=${h3.host._thumb_queue.length} cap=${h3.host._thumb_max_inflight * 2}`);
}

/* ══════════ 2. 同通道内同页合流仍然生效 ══════════ */
console.log('\n=== 2. 同通道合流（不能被修丢） ===');
{
    const { host, posted } = mkHost();
    const a = host.render(7, 400, 2, false, 0);
    let aErr = null;
    a.catch(e => { aErr = e; });
    const aReq = renders(posted)[0].req;
    const b = host.render(7, 400, 2, false, 0); // 同页新参数：旧请求应作废
    ok('同页新正文请求取消旧正文请求',
        cancels(posted).some(c => c.req === aReq));
    host._on_message({ type: 'render-error', req: aReq, cancelled: true });
    await tick();
    ok('旧请求以取消语义结束', aErr?.name === 'RenderingCancelledException');

    const bReq = renders(posted)[1].req;
    host._on_message({ type: 'render-done', req: bReq, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1 });
    ok('新请求正常返回', !!(await b));
}

/* ══════════ 3. cancel_render 只作用于正文通道 ══════════ */
console.log('\n=== 3. cancel_render 的语义 ===');
{
    const { host, posted } = mkHost();
    const fg = host.render(9, 400, 2, false, 0);
    const th = host.render(9, 180, 1, true, 0, { coalesce_key: 'thumb' });
    fg.catch(() => {}); th.catch(() => {});
    const [fgReq, thReq] = renders(posted).map(m => m.req);
    posted.length = 0;
    host.cancel_render(9);
    const cs = cancels(posted);
    ok('cancel_render(9) 取消正文请求', cs.some(c => c.req === fgReq));
    ok('cancel_render(9) 不碰缩略图请求', !cs.some(c => c.req === thReq));
}

/* ══════════ 4. 虚拟窗口：范围未变不重建 / 缩略图空闲再派发 / 代号强制重建 ══════════ */
console.log('\n=== 4. 虚拟侧边栏窗口 ===');
{
    const body = extractMethod(DR, '_setup_virtual_page_sidebar');

    let replaceCalls = 0, thumbCalls = 0;
    const rafQ = [];
    const timers = [];
    const content = {
        clientHeight: 480,
        scrollTop: 0,
        isConnected: true,
        addEventListener(type, cb) { if (type === 'scroll') this._scroll = cb; },
        replaceChildren() { replaceCalls++; },
    };
    const UNIFORM_H = 128;
    let acquireCalls = 0;
    let pruneCalls = 0;
    const self = {
        _sidebar_overscan: 8,
        // 均匀度量：这个用例只关心「窗口范围变没变」，不关心真实页比例
        _sidebar_offsets: Array.from({ length: 500 }, (_, i) => i * UNIFORM_H),
        _sidebar_heights: Array(500).fill(UNIFORM_H),
        _sidebar_total_height: 500 * UNIFORM_H,
        _sidebar_index_at_offset(off) {
            return Math.max(0, Math.min(499, Math.floor(off / UNIFORM_H)));
        },
        _sidebar_gen: 0,
        _sidebar_acquire_item: () => { acquireCalls++; return { style: {} }; },
        _sidebar_apply_cached_thumb: () => {},
        _sidebar_thumb_archive_prune: () => { pruneCalls++; },
        _setup_page_sidebar_thumbnail_loading: () => { thumbCalls++; },
    };
    const doc = { createElement: () => ({ style: {}, className: '', appendChild() {} }) };
    const fn = new Function('requestAnimationFrame', 'setTimeout', 'clearTimeout', 'document',
        'return function(content, pages, current_index) {\n' + body + '\n};')(
        (cb) => rafQ.push(cb),
        (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
        (id) => { if (timers[id - 1]) timers[id - 1].cancelled = true; },
        doc);
    const flushRaf = () => { while (rafQ.length) rafQ.shift()(); };
    const fireTimers = () => { for (const t of timers.splice(0)) if (!t.cancelled) t.cb(); };

    fn.call(self, content, new Array(500).fill({}), 0);
    ok('首次渲染：建窗并立即补缩略图', replaceCalls === 1 && thumbCalls === 1,
        `replace=${replaceCalls} thumb=${thumbCalls}`);
    ok('首次渲染后按窗口裁剪二级缓存保留', pruneCalls === 1, `prune=${pruneCalls}`);

    content._scroll(); flushRaf();
    ok('滚动但位置没变 → 连布局读都不做（直接返回）', replaceCalls === 1);
    ok('位置没变 → 也不重复调度缩略图', thumbCalls === 1);
    ok('位置没变 → 不重复裁剪二级缓存', pruneCalls === 1, `prune=${pruneCalls}`);

    // 位置变了但窗口范围没变（还在 overscan 余量内）：仍不能重建
    content.scrollTop = 10; content._scroll(); flushRaf();
    ok('滚动但窗口范围没变 → 不重建 DOM', replaceCalls === 1);
    ok('窗口没变 → 也不重复调度缩略图', thumbCalls === 1);
    ok('窗口没变 → 不重复裁剪二级缓存', pruneCalls === 1, `prune=${pruneCalls}`);

    content.scrollTop = 500; content._scroll(); flushRaf();
    ok('窗口范围变化 → 重建', replaceCalls === 2);
    ok('滚动中不立即加载缩略图（先压住）', thumbCalls === 1);
    ok('窗口范围变化 → 重新裁剪二级缓存', pruneCalls === 2, `prune=${pruneCalls}`);
    fireTimers();
    ok('滚动空闲 120ms 后才补缩略图', thumbCalls === 2);

    self._sidebar_gen++;  // _release_sidebar_items 生效
    content._scroll(); flushRaf();
    ok('缓存释放后同范围也必须重建（旧朝向不能留在屏上）', replaceCalls === 3);

    content.isConnected = false;  // 侧边栏被关闭
    const thumbsBeforeClose = thumbCalls;
    const acquiresBeforeClose = acquireCalls;
    const prunesBeforeClose = pruneCalls;
    content.scrollTop = 900; content._scroll(); flushRaf();
    fireTimers();
    ok('侧边栏关闭后空闲定时器不再往旧节点上派活', thumbCalls === thumbsBeforeClose,
        `before=${thumbsBeforeClose} after=${thumbCalls}`);
    ok('侧边栏关闭后排队的 rAF 不再重建条目（不回填刚释放的缓存）',
        acquireCalls === acquiresBeforeClose,
        `before=${acquiresBeforeClose} after=${acquireCalls}`);
    ok('侧边栏关闭后排队的 rAF 也不再裁剪（旧窗口口径已作废）',
        pruneCalls === prunesBeforeClose,
        `before=${prunesBeforeClose} after=${pruneCalls}`);
}

/* ══════════ 5. 源码契约（接线类） ══════════ */
console.log('\n=== 5. 源码契约 ===');
{
    const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const src = strip(DR);
    ok('缩略图请求走独立合流通道', /coalesce_key: 'thumb'/.test(src));
    // 老代码只有 priority 那条闭包队列限到 1，observer 直接调渲染把并发整个绕过：
    // 200px margin 内十来个条目同时起链 → 位图/画布/GPU 纹理并发申请 → 偶发黑窗。
    // 现在四类来源全部进同一个单飞队列，且源码里不再有「直接调渲染」的旁路。
    ok('缩略图走单飞串行队列（唯一入队口）', /async _sidebar_thumb_drain\(/.test(src));
    ok('五类来源（优先/兜底/observer/重试/后台预取）都入队',
        (src.match(/_sidebar_thumb_enqueue\(/g) || []).length === 6,
        `calls=${(src.match(/_sidebar_thumb_enqueue\(/g) || []).length} (1 def + 5 sites)`);
    const setup = extractMethod(strip(DR), '_setup_page_sidebar_thumbnail_loading');
    ok('observer 不再直接调渲染（无并发旁路）',
        !/_load_page_sidebar_thumbnail\(/.test(setup));
    ok('关侧边栏/换文档时作废在途队列', /_sidebar_thumb_reset\(\)/.test(src));
    ok('优先集合不再拉正文可见页进来',
        !/page\?\.is_visible \|\| page_index === this\.active_page_index/.test(src));
    ok('render host 支持合流通道参数', /opts\.coalesce_key/.test(
        fs.readFileSync('src/modules/pdf/render-worker-host.js', 'utf8')));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}
