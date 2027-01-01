/**
 * renderer-partial-frames.mjs —— worker 渐进帧（partialFrames）执行型守卫。
 *
 * 背景：pdf.js 6.5 renderer worker 把多图页光栅化移出主线程后，整页在宿主
 * 离屏画布上完成后才一次性提交；重扫描页（如 p1 39 次 >10MP drawImage）
 * 白屏 2845ms。开启 partialFrames 后 worker 每 ≥500ms 回传中间帧，
 * task.onFrame 直绘到已预尺寸化的显示 2D 画布，首帧 568ms，LoAF/帧饿仍为 0。
 *
 * 本守卫锁定：
 *  1. 主宿主仅在 partial_frames 请求时透传 partialFrames 并挂 task.onFrame；
 *  2. onFrame 只在 worker 渲染分支挂（主线程回退模式本就逐块渐进，不重复 blit）；
 *  3. 回调异常被隔离，不影响最终 bitmap 交付与账本归零；
 *  4. 阅读器 _dr_paint_partial_frame 的全部守卫，且绝不写最终提交状态机字段。
 *
 * 用法：node tests/renderer-partial-frames.mjs
 */
import { MainThreadRenderHost } from '../src/modules/pdf/render-main-host.js';
import { extract_reader_method } from './_reader-source.mjs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

class BitmapMock {
    constructor(w, h) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; }
}
globalThis.ImageBitmap = BitmapMock;
class OffscreenCanvasMock {
    constructor(w, h) { this.width = w; this.height = h; this._ctx = null; }
    getContext() {
        if (!this._ctx) this._ctx = { canvas: this, reset() {}, setTransform() {}, fillRect() {} };
        return this._ctx;
    }
    transferToImageBitmap() { return new BitmapMock(this.width, this.height); }
}
globalThis.OffscreenCanvas = OffscreenCanvasMock;

function makeDoc() {
    const pages = new Map();
    const doc = {
        _transport: {
            canvasFactory: {
                create(w, h) { return { canvas: { width: w, height: h, style: {} }, context: {} }; },
                destroy(entry) { if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0; } },
                reset(entry, w, h) { if (entry.canvas) { entry.canvas.width = w; entry.canvas.height = h; } },
                getNoAlphaContext() { return {}; },
            },
        },
        async getPage(num) {
            if (!pages.has(num)) {
                pages.set(num, {
                    rotate: 0,
                    cleanup() {},
                    getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale }),
                    render(params) { return doc._nextRender(params); },
                });
            }
            return pages.get(num);
        },
    };
    return doc;
}
const BUDGET = { canvas_bytes: 64 * 1024 * 1024, temp_canvas_max: 4 };

console.log('=== 1. 主宿主 partialFrames 透传与 onFrame ===');
{
    const doc = makeDoc();
    const host = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
    await host.ensure_document(doc);

    let seen_params = null, seen_cb = null, frame_args = null;
    doc._nextRender = (params) => {
        seen_params = params;
        const task = {
            isWorkerRendering: true,
            promise: Promise.resolve().then(() => {
                // 模拟 worker 回传一帧：drawFrame 先画到离屏画布，再触发 onFrame
                if (typeof task.onFrame === 'function') task.onFrame();
            }),
            cancel() {},
        };
        return task;
    };
    const cb = (src, w, h) => { frame_args = { src, w, h }; };
    const res = await host.render(1, 300, 1, false, 0,
        { partial_frames: true, on_partial_frame: cb });
    eq('1.1 partialFrames 透传给 pdf.js', seen_params.partialFrames, true);
    ok('1.2 收到完整中间帧（离屏画布 + 尺寸）',
        frame_args && frame_args.src instanceof OffscreenCanvasMock &&
        frame_args.w === 300 && frame_args.h === 400,
        JSON.stringify(frame_args && { w: frame_args.w, h: frame_args.h }));
    ok('1.3 离屏画布与 render 目标是同一对象', frame_args.src === seen_params.canvas);
    ok('1.4 最终 bitmap 正常交付', res.bitmap instanceof BitmapMock && res.width === 300);
    eq('1.5 完成后页画布账本归零', host._canvas_bytes, 0);

    // 1.6 回调抛错不得污染渲染主流程
    doc._nextRender = () => {
        const task = {
            isWorkerRendering: true,
            promise: Promise.resolve().then(() => task.onFrame?.()),
            cancel() {},
        };
        return task;
    };
    const res2 = await host.render(2, 300, 1, false, 0, {
        partial_frames: true,
        on_partial_frame: () => { throw new Error('partial callback boom'); },
    });
    ok('1.6 回调抛错时渲染仍成功', res2.bitmap instanceof BitmapMock);
    eq('1.6b 回调抛错后账本归零', host._canvas_bytes, 0);

    // 1.7 未开 partial_frames：不传 partialFrames、不挂 onFrame
    doc._nextRender = (params) => {
        seen_params = params;
        const task = { isWorkerRendering: true, promise: Promise.resolve(), cancel() {} };
        seen_cb = task.onFrame;
        return task;
    };
    await host.render(3, 300, 1, false, 0, {
        on_partial_frame: () => { throw new Error('must not be called'); },
    });
    eq('1.7 未开 partial_frames 时不传 partialFrames', seen_params.partialFrames, undefined);
    eq('1.7b 未开 partial_frames 时不挂 onFrame', seen_cb, undefined);

    // 1.8 主线程回退模式（isWorkerRendering=false）不挂 onFrame：
    // 回退模式本就逐块渐进画到显示画布，再 blit 一次纯属重复。
    doc._nextRender = () => {
        const task = { isWorkerRendering: false, promise: Promise.resolve(), cancel() {} };
        seen_cb = task.onFrame;
        return task;
    };
    await host.render(4, 300, 1, false, 0,
        { partial_frames: true, on_partial_frame: () => { throw new Error('must not be called'); } });
    eq('1.8 主线程回退不挂 onFrame', seen_cb, undefined);
    host.close_document(false);
}

console.log('\n=== 2. 阅读器 _dr_paint_partial_frame 守卫 ===');
{
    const method_src = extract_reader_method('_dr_paint_partial_frame');
    const painter = new Function(`return ({ ${method_src} });`)();
    const paint = painter._dr_paint_partial_frame;

    function setup(over = {}, ctx_over = {}) {
        const draws = [];
        const ctx = {
            isContextLost: () => false,
            setTransform() {},
            drawImage(...a) { draws.push(a); },
            ...ctx_over,
        };
        const cv = { width: 300, height: 400, getContext: () => ctx };
        const page_data = {
            pdf_render_seq: 7,
            _dr_render_epoch: 2,
            is_visible: true,
            _dr_canvas_painted: false,
            _dr_bmp_active: false,
            pdf_canvas: cv,
            ...over,
        };
        const self = {
            _dr_gpu_epoch: 2,
            _dr_renders_paused: () => false,
            _dr_annotation_drawing_active: () => false,
            is_drawing: false,
        };
        return { draws, cv, page_data, self, src: { width: 300, height: 400 } };
    }

    {
        const s = setup();
        paint.call(s.self, 0, s.page_data, s.src, 300, 400, 7);
        eq('2.1 正常渐进帧画 1 次', s.draws.length, 1);
        eq('2.1b 写入 2D 显示代次', s.page_data._dr_display_epoch, 2);
        eq('2.1c 不写 _dr_canvas_painted（保持最终提交状态机完整）',
            s.page_data._dr_canvas_painted, false);
        eq('2.1d 不写 pdf_render_css_width', s.page_data.pdf_render_css_width, undefined);
    }
    for (const [label, over, seq] of [
        ['2.2 seq 过期不画', {}, 6],
        ['2.3 GPU 代次不匹配不画', { _dr_render_epoch: 1 }, 7],
        ['2.4 页面不可见不画', { is_visible: false }, 7],
        ['2.5 已有内容（升清）不画', { _dr_canvas_painted: true }, 7],
        ['2.6 零拷贝层活跃不画', { _dr_bmp_active: true }, 7],
    ]) {
        const s = setup(over);
        paint.call(s.self, 0, s.page_data, s.src, 300, 400, seq);
        eq(label, s.draws.length, 0);
    }
    {
        const s = setup();
        s.self._dr_renders_paused = () => true;
        paint.call(s.self, 0, s.page_data, s.src, 300, 400, 7);
        eq('2.7 手势期挂起不画', s.draws.length, 0);
    }
    {
        const s = setup();
        s.self._dr_annotation_drawing_active = () => true;
        paint.call(s.self, 0, s.page_data, s.src, 300, 400, 7);
        eq('2.8 落笔期不画', s.draws.length, 0);
    }
    {
        const s = setup();
        paint.call(s.self, 0, s.page_data, s.src, 301, 400, 7);
        eq('2.9 尺寸不匹配不画（避免拉伸/重分配）', s.draws.length, 0);
    }
    {
        const s = setup({}, { isContextLost: () => true });
        paint.call(s.self, 0, s.page_data, s.src, 300, 400, 7);
        eq('2.10 上下文丢失不画', s.draws.length, 0);
    }
    {
        const s = setup({}, { drawImage() { throw new Error('draw boom'); } });
        let threw = false;
        try { paint.call(s.self, 0, s.page_data, s.src, 300, 400, 7); } catch (_) { threw = true; }
        eq('2.11 drawImage 异常被吞（不污染渲染）', threw, false);
    }
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) { console.log('FAILED:', failures.join(' | ')); process.exit(1); }
