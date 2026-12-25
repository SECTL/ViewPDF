/**
 * render-main-host.mjs — 显示车道合并到主线程后的执行型守卫。
 *
 * 直接实例化真实的 MainThreadRenderHost + PdfRenderLaneManager：
 *  - 默认显示车道就是 MainThreadRenderHost（预取车道仍懒创建独立 worker 宿主）；
 *  - 复用共享 PDFDocumentProxy，不调用 page.cleanup；旋转含 page.rotate、annotationMode=0、
 *    OptionalContentConfig 每文档只取一次；
 *  - 整页画布 + pdf.js 临时画布都计入 896MiB 口径的账本，超预算/超数量结构化拒绝；
 *  - 关闭文档恢复 transport.canvasFactory；同页合流、取消、缩略图路由；
 *  - 主线程安全像素上限（is_main_thread）确实生效。
 *
 * 用法：node tests/render-main-host.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MainThreadRenderHost } from '../src/modules/pdf/render-main-host.js';
import { PdfRenderLaneManager } from '../src/modules/pdf/render-lanes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
const tick = () => new Promise((r) => setTimeout(r, 0));

function cancelled() {
    const e = new Error('cancelled');
    e.name = 'RenderingCancelledException';
    return e;
}

class BitmapMock {
    constructor(w, h) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}
globalThis.ImageBitmap = BitmapMock;

class OffscreenCanvasMock {
    constructor(w, h) { this.width = w; this.height = h; this._ctx = null; }
    getContext() {
        if (!this._ctx) {
            this._ctx = {
                canvas: this,
                reset() {}, setTransform() {}, fillRect() {},
            };
        }
        return this._ctx;
    }
    transferToImageBitmap() {
        return new BitmapMock(this.width, this.height);
    }
}
globalThis.OffscreenCanvas = OffscreenCanvasMock;

const origFactory = {
    created: [], destroyed: [], reset: 0,
    create(w, h) {
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const entry = { canvas, context: canvas.getContext('2d') };
        this.created.push({ w, h, entry });
        return entry;
    },
    destroy(entry) {
        this.destroyed.push(entry);
        if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0; }
        entry.canvas = null; entry.context = null;
    },
    reset(entry, w, h) { this.reset++; entry.canvas.width = w; entry.canvas.height = h; },
    getNoAlphaContext(canvas) { return canvas.getContext('2d'); },
};

function makeCanvas() {
    return {
        width: 0, height: 0,
        getContext() { return { canvas: this }; },
    };
}
globalThis.document = { createElement: (tag) => makeCanvas(tag) };

function makeDoc(opts = {}) {
    const stats = { getOptionalContentConfig: 0, cleanup: 0, getPage: 0 };
    const transport = { canvasFactory: origFactory };
    const pages = new Map();
    const doc = {
        _transport: transport,
        _stats: stats,
        _pages: pages,
        _nextRender: opts.nextRender || null,
        getOptionalContentConfig() {
            stats.getOptionalContentConfig++;
            return Promise.resolve({ ocg: true });
        },
        async getPage(num) {
            stats.getPage++;
            if (!pages.has(num)) {
                const rotate = opts.rotate ?? 0;
                pages.set(num, {
                    rotate,
                    cleanup() { stats.cleanup++; },
                    getViewport({ scale, rotation }) {
                        const rot = rotation ?? rotate;
                        // 600x800 原始页，/Rotate 90/270 交换宽高。
                        const swap = (((rot % 180) + 180) % 180) === 90;
                        const bw = swap ? 800 : 600;
                        const bh = swap ? 600 : 800;
                        return { width: bw * scale, height: bh * scale };
                    },
                    render(params) {
                        doc._lastRender = params;
                        const custom = doc._nextRender;
                        if (custom) return custom(params);
                        return { promise: Promise.resolve(), cancel() {} };
                    },
                });
            }
            return pages.get(num);
        },
    };
    return doc;
}

console.log('=== 1. 默认宿主与基本渲染语义 ===');
{
    const doc = makeDoc({ rotate: 180 });
    const mgr = new PdfRenderLaneManager({});
    ok('1.0 默认显示宿主是 MainThreadRenderHost',
        mgr._display instanceof MainThreadRenderHost);
    ok('1.1 is_main_thread 标记存在（供主线程安全像素上限判断）',
        mgr._display.is_main_thread === true);
    eq('1.2 初始可用', mgr.available, true);

    ok('1.3 ensure_document 复用共享文档立即就绪', (await mgr.ensure_document(doc)) === true);
    ok('1.4 has_document 同步为真', mgr.has_document(doc) === true);
    eq('1.5 包装了 transport.canvasFactory', doc._transport.canvasFactory !== origFactory, true);

    const res = await mgr.render(2, 400, 2, false, 90);
    eq('1.6 页面宽高按 page.rotate+用户旋转计算（180+90=270 → 竖版交换，400css×2dpr=800×600）',
        res.width + 'x' + res.height, '800x600');
    eq('1.7 page.render 收到 270 度 viewport 的缩放结果（css_scale=400/800）',
        Math.round(doc._lastRender.viewport.width) + 'x' +
        Math.round(doc._lastRender.viewport.height), '800x600');
    eq('1.8 annotationMode=0（正文/可见页不需要批注对象）',
        doc._lastRender.annotationMode, 0);
    ok('1.9 传入缓存的 OptionalContentConfigPromise',
        doc._lastRender.optionalContentConfigPromise instanceof Promise);
    ok('1.10 返回 ImageBitmap 包装结果', res.bitmap instanceof BitmapMock);
    eq('1.11 第二次渲染复用 OCG 配置（每次文档只取一次）',
        (await mgr.render(2, 400, 2, false, 0)) && doc._stats.getOptionalContentConfig, 1);
    eq('1.12 未对共享 PDFPageProxy 调 cleanup', doc._stats.cleanup, 0);
    eq('1.13 渲染完成后整页账本归零', mgr._display._canvas_bytes, 0);
    eq('1.14 渲染完成后在途表清空', mgr._display.inflight_memory_report().count, 0);

    // 缩略图路由：即使 is_prerender=true，带 thumb 标记也必须进显示车道；
    // 取消缩略图同样落在显示车道（预取车道只收到取消通知，不接新任务）。
    let prefetch_render_called = false, prefetch_cancel_thumb = 0;
    mgr._prefetch = {
        available: true,
        cancel_thumb() { prefetch_cancel_thumb++; return false; },
        cancel_render() { return false; },
        render() { prefetch_render_called = true; return Promise.reject(cancelled()); },
    };
    const tres = await mgr.render(3, 120, 1, true, 0, { coalesce_key: 'thumb', lane: 'thumb' });
    ok('1.15 缩略图走显示车道并成功返回位图', !!tres && !!tres.bitmap);
    ok('1.16 缩略图没有进入预取车道', prefetch_render_called === false);
    eq('1.17 预取侧同页缩略图被取消一次', prefetch_cancel_thumb, 1);
    mgr._prefetch = null;

    // 关闭文档：恢复 transport.canvasFactory 并清空状态。
    mgr._display.close_document();
    ok('1.18 关闭文档后恢复原 canvasFactory',
        doc._transport.canvasFactory === origFactory);
    mgr.destroy();
}

console.log('\n=== 2. 画布 / 临时画布账本硬上限 ===');
{
    // 页面 400x300*2? 用 rotate=0, cssW=300, dpr=1 → 300x400 → 480000 bytes。
    const doc = makeDoc({ rotate: 0 });
    const budget = { canvas_bytes: 480000, temp_canvas_max: 2 };
    const host = new MainThreadRenderHost({ lane: 'display', memory_budget: budget });
    await host.ensure_document(doc);

    // 页内申请 100x100 临时画布（40000 bytes）超过仅剩的 0 预算 → 结构化 memory 拒绝。
    let tempRejected = false;
    doc._nextRender = (params) => {
        try {
            const entry = doc._transport.canvasFactory.create(100, 100);
            doc._transport.canvasFactory.destroy(entry);
        } catch (err) {
            tempRejected = err && err.code === 'worker-memory';
            throw err;
        }
        return { promise: Promise.resolve(), cancel() {} };
    };
    const r1 = await host.render(1, 300, 1).then(() => null, (e) => e);
    ok('2.1 临时画布超预算被结构化拒绝', tempRejected === true);
    eq('2.2 渲染以 memory 分类失败', r1?.kind, 'memory');
    eq('2.3 失败后账本归零（无泄漏）', host._canvas_bytes, 0);

    // 放宽到能容纳 1 页 + 2 张临时画布，验证计数与回收。
    host._canvas_budget_bytes = 480000 + 80000;
    let created = 0;
    doc._nextRender = () => {
        const a = doc._transport.canvasFactory.create(100, 100);
        const b = doc._transport.canvasFactory.create(100, 100);
        created = origFactory.created.length;
        // 第 3 张应因 temp_canvas_max=2 被拒。
        let thirdErr = null;
        try { doc._transport.canvasFactory.create(10, 10); } catch (e) { thirdErr = e; }
        doc._transport.canvasFactory.destroy(a);
        doc._transport.canvasFactory.destroy(b);
        if (!thirdErr || thirdErr.code !== 'worker-memory') throw new Error('third temp not rejected');
        return { promise: Promise.resolve(), cancel() {} };
    };
    await host.render(1, 300, 1);
    ok('2.4 临时画布正常申请/销毁并遵守数量上限', created >= 2);
    eq('2.5 临时画布与整页画布释放后账本归零', host._canvas_bytes, 0);
    eq('2.6 渲染使用的仍是真实原工厂创建画布',
        origFactory.created.length >= created, true);

    // 单页超过预算：一块 backing store 都不分配。
    doc._nextRender = () => { throw new Error('should not render'); };
    const r2 = await host.render(1, 600, 2).then(() => null, (e) => e);
    eq('2.7 整页超预算被拒', r2?.code, 'worker-memory');
    host.close_document();
    ok('2.8 关闭文档恢复工厂', doc._transport.canvasFactory === origFactory);
}

console.log('\n=== 3. 合流 / 取消 / 关闭 ===');
{
    const doc = makeDoc({ rotate: 0 });
    const host = new MainThreadRenderHost({ lane: 'display', memory_budget: { canvas_bytes: 64 * 1024 * 1024 } });
    await host.ensure_document(doc);

    let cancels = 0;
    doc._nextRender = () => {
        let rejectFn;
        const promise = new Promise((_, rej) => { rejectFn = rej; });
        return {
            promise,
            cancel() { cancels++; rejectFn(cancelled()); },
        };
    };
    const p1 = host.render(5, 300, 1, false, 0, { render_seq: 1 }).then(() => 'ok', (e) => e.name);
    await tick();
    // 旧 seq 的迟到请求直接被拒，不打断在途任务。
    const stale = await host.render(5, 300, 1, false, 0, { render_seq: 0 }).then(() => 'ok', (e) => e.name);
    eq('3.1 旧 seq 请求按取消语义拒绝', stale, 'RenderingCancelledException');
    eq('3.2 更旧请求不取消新在途任务', cancels, 0);

    const p2 = host.render(5, 300, 1, false, 0, { render_seq: 2 }).then(() => 'ok', (e) => e.name);
    await tick();
    eq('3.3 同页合流取消在途旧版', ((await p1) === 'RenderingCancelledException'), true);
    ok('3.4 取消确实调用了 pdf.js RenderTask.cancel', cancels >= 1);
    host.cancel_render(5);
    eq('3.5 cancel_render 取消当前在途', await p2, 'RenderingCancelledException');
    eq('3.6 取消后账本归零', host._canvas_bytes, 0);

    // 关闭文档：在途与排队任务全部按取消结束。
    doc._nextRender = () => {
        let rejectFn;
        const promise = new Promise((_, rej) => { rejectFn = rej; });
        return { promise, cancel() { rejectFn(cancelled()); } };
    };
    const p3 = host.render(6, 300, 1).then(() => 'ok', (e) => e.name);
    const m3 = host.measure(6).then(() => 'ok', (e) => e.name);
    await tick();
    host.close_document();
    eq('3.7 close_document 取消在途渲染', await p3, 'RenderingCancelledException');
    eq('3.8 close_document 取消在途测量', await m3, 'RenderingCancelledException');
    ok('3.9 close_document 后 has_document 为假', host.has_document(doc) === false);
}

console.log('\n=== 4. 主线程安全像素上限（is_main_thread 生效） ===');
{
    const src = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/render.js'), 'utf8');
    const start = src.indexOf('    _pdf_apply_main_thread_cap(page_data, want) {');
    if (start < 0) throw new Error('missing _pdf_apply_main_thread_cap');
    let depth = 0, end = -1, seen = false;
    for (let i = start; i < src.length; i++) {
        if (src[i] === '{') { depth++; seen = true; }
        else if (src[i] === '}') { depth--; if (seen && depth === 0) { end = i + 1; break; } }
    }
    const body = src.slice(start, end);
    const constMatch = /const MAIN_THREAD_SAFE_RASTER_PIXELS = ([^;]+);/.exec(src);
    const CAP = new Function('return ' + constMatch[1])();
    const fn = new Function('MAIN_THREAD_SAFE_RASTER_PIXELS',
        'return function (page_data, want) ' + body.slice(body.indexOf('{')))(CAP);
    const makeCtx = (host) => ({
        _render_host: host,
        _get_page_aspect: () => 0.70710678,
        _pdf_apply_main_thread_cap: fn,
    });
    const want = { css_w: 3840, target_dpr: 4 };
    const capped = fn.call(makeCtx({ available: true, is_main_thread: true }), {}, want);
    const pagePx = want.css_w * capped.target_dpr * (want.css_w * capped.target_dpr / 0.70710678);
    ok('4.1 主线程宿主生效时超限 DPR 被压到安全上限',
        capped.target_dpr < want.target_dpr && pagePx <= CAP * 1.01,
        `dpr=${capped.target_dpr} px=${pagePx}`);
    eq('4.2 非主线程（独立 worker）宿主保持全量目标 DPR',
        fn.call(makeCtx({ available: true }), {}, want).target_dpr, 4);
    ok('4.3 宿主不可用时也套用安全上限',
        fn.call(makeCtx({ available: false }), {}, want).target_dpr < 4);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) { console.log('FAILURES: ' + failures.join('; ')); process.exit(1); }
