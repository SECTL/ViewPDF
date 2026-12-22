/**
 * hybrid-text-overflow.mjs —— 实验性透明文字选择层的「有界 / 隔离」执行型守卫
 *
 * 真机症状：开启「纯文字直排」后缓冲区溢出，PDF 画布黑屏、甚至整个应用窗口黑屏。
 * 本探针用**真实的 pipeline.js** + mock pdf.js 页 / TextLayer / 画布，逐条坐实：
 *
 *  1. 同一页同一尺寸只允许一个在途构建：首次打开时 _on_page_visible 与
 *     _load_pdf_page 会在同一个 tick 各触发一次 render。没有合并时每个调用都往
 *     同一个 page_element 插一个容器，最后一个覆盖 __hybrid，其余永远无人回收
 *     —— 每页每次显示泄漏一整个 TextLayer（最多 4000 span），这是溢出的主源。
 *  2. 已提交层与在途构建都必须可被 release / close 同步回收（不能等下一次检查）。
 *  3. 任何依赖抛错 / 文本流失败 / TextLayer 构造或渲染失败，都只能退化为
 *     「没有选择层」：render 必须 resolve(false)，绝不能 reject（它被旧栅格路径
 *     await，穿出去会中止整页渲染 = 画布保持空白/黑），且主栅格画布必须原样可见。
 *  4. 几何有界：退化页（极窄 MediaBox → scale 爆炸）不建层；容器的 CSS 尺寸
 *     永远落在浏览器画布/纹理上限内；管线不申请整页大画布（framebuffer 预算 0）。
 *  5. 生存 span 的累计字节有上限（钉死预算），反复显示/隐藏不会单调增长。
 *
 * 用法：node tests/hybrid-text-overflow.mjs
 */
import fs from 'node:fs';
import { create_hybrid_pipeline } from '../src/modules/pdf/hybrid/pipeline.js';

const read = p => fs.readFileSync(p, 'utf8');
const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

// ===== 浏览器画布/纹理上限（探针独立声明，不读管线常量：
//       把管线常量改大时探针仍按真实浏览器上限判定） =====
const MAX_TEXT_LAYER_PX = 16384;
const MAX_TEXT_LAYER_AREA = 268435456;

// ===== 最小 DOM stub（带画布登记） =====
const createdCanvases = [];
function makeEl(tag) {
    const el = {
        tagName: String(tag).toUpperCase(), className: '', textContent: '',
        parentNode: null, children: [], attrs: {},
        style: {
            _p: {},
            setProperty(k, v) { this._p[k] = String(v); },
            getPropertyValue(k) { return this._p[k] ?? ''; },
        },
        setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
        insertBefore(c, ref) {
            c.parentNode = this;
            const i = ref ? this.children.indexOf(ref) : -1;
            if (i >= 0) this.children.splice(i, 0, c); else this.children.unshift(c);
            return c;
        },
        remove() {
            if (!this.parentNode) return;
            const i = this.parentNode.children.indexOf(this);
            if (i >= 0) this.parentNode.children.splice(i, 1);
            this.parentNode = null;
        },
    };
    if (el.tagName === 'CANVAS') {
        el.width = 300; el.height = 150; // 浏览器默认 backing store
        createdCanvases.push(el);
    }
    return el;
}
globalThis.document = { createElement: makeEl, body: makeEl('body') };

// ===== DOM 统计 =====
function find_containers(root) {
    const out = [];
    const walk = n => {
        for (const c of n.children || []) {
            if (c.className === 'doc-reader-hybrid-text') out.push(c);
            walk(c);
        }
    };
    walk(root);
    return out;
}
function count_spans(root) {
    let n = 0;
    for (const c of find_containers(root)) {
        n += c.children.filter(x => x.tagName === 'SPAN').length;
    }
    return n;
}

// ===== 字节预算模型 =====
// 每个 span ≈ DOM 元素 + 样式声明 + 文本节点；取保守的固定开销 + 文本字符。
// 预算 = 单页合法上限（4000 span）再留一点包装节点余量。两层就超预算，
// 所以「同一页同时存在 >1 层」一定被抓到。
const SPAN_BASE_BYTES = 320;
const CHAR_BYTES = 2;
const MAX_LIVE_TEXT_BYTES = 2 * 1024 * 1024;
function span_bytes(s) { return SPAN_BASE_BYTES + (s.textContent?.length || 0) * CHAR_BYTES; }
function live_text_bytes(root) {
    let bytes = 0;
    for (const c of find_containers(root)) {
        for (const child of c.children) {
            bytes += child.tagName === 'SPAN' ? span_bytes(child) : SPAN_BASE_BYTES;
        }
    }
    return bytes;
}
function check_canvas_bounds(label) {
    const bad = createdCanvases.find(c =>
        !(c.width > 0) || !(c.height > 0) ||
        c.width > MAX_TEXT_LAYER_PX || c.height > MAX_TEXT_LAYER_PX ||
        c.width * c.height > MAX_TEXT_LAYER_AREA);
    ok(label, !bad, bad ? `${bad.width}x${bad.height}` : '');
}

// ===== mock pdf.js TextLayer（贴合 6.5.438 的真实行为） =====
let stats;
function reset_stats() { stats = { constructed: 0, spans: 0, cancelled: 0, lastLayer: null }; }
reset_stats();
let renderGate = null;                 // 挂住 layer.render()，用于制造并发窗口
const measureCanvases = new Map();      // pdf.js 的静态度量画布表（按 lang 复用）

class MockTextLayer {
    constructor(args) {
        stats.constructed++;
        stats.lastLayer = this;
        this.args = args;
        this.textDivs = [];
        this._cancelled = false;
        // setLayerDimensions 的真实效果：容器 CSS 尺寸 = viewport 尺寸
        const vp = args.viewport || {};
        args.container.style.width = Math.round(vp.width) + 'px';
        args.container.style.height = Math.round(vp.height) + 'px';
        args.container.setAttribute('data-main-rotation', String(vp.rotation || 0));
        // pdf.js 6.5.438：每个 lang 一个隐藏度量画布（backing store 默认 300×150）
        if (!measureCanvases.has('')) {
            const mc = document.createElement('canvas');
            mc.style.cssText = 'position:absolute;top:0;left:0;width:0;height:0;display:none';
            document.body.appendChild(mc);
            measureCanvases.set('', mc);
        }
    }
    async render() {
        const src = this.args.textContentSource;
        const add = item => {
            if (!item || typeof item.str !== 'string') return;
            const span = document.createElement('span');
            span.textContent = item.str;
            span.style.setProperty('--font-height', String(item.height || 10));
            this.args.container.appendChild(span);
            this.textDivs.push(span);
            stats.spans++;
        };
        if (src && typeof src.getReader === 'function') {
            const reader = src.getReader();
            try {
                for (;;) {
                    const { value, done } = await reader.read();
                    if (done) break;
                    for (const it of value?.items || []) add(it);
                }
            } finally { try { reader.releaseLock(); } catch (_) {} }
        } else {
            for (const it of src?.items || []) add(it);
        }
        const gate = renderGate;
        if (gate) await gate;
        if (this._cancelled) throw new Error('TextLayer task cancelled.');
    }
    cancel() { this._cancelled = true; stats.cancelled++; }
}

// ===== mock 页 / 文本流 / deps =====
function make_items(n) {
    return Array.from({ length: n }, (_, i) => ({
        str: 'x', transform: [1, 0, 0, 1, i, 0], width: 1, height: 10, fontName: 'F1',
    }));
}
function make_text_stream(items, hooks = {}) {
    let sent = false, cancelled = false;
    const stream = new ReadableStream({
        async pull(c) {
            if (hooks.onPull) { hooks.onPull(); await hooks.pullGate; }
            if (cancelled) { try { c.close(); } catch (_) {} return; }
            if (sent) {
                // 让消费者的 cancel 微任务先跑：真实 pdf.js 的下一块来自 worker 往返
                await tick(0);
                if (!cancelled) c.close();
                return;
            }
            sent = true;
            c.enqueue({ items, styles: { F1: {} }, lang: null });
        },
        cancel() { cancelled = true; hooks.onCancel?.(); },
    });
    return { stream, is_cancelled: () => cancelled };
}
function make_page({ baseW = 595, baseH = 842, items = 10, stream_factory } = {}) {
    return {
        rotate: 0,
        getViewport({ scale = 1, rotation = 0 } = {}) {
            return {
                scale, rotation,
                width: baseW * scale, height: baseH * scale,
                rawDims: { pageWidth: baseW, pageHeight: baseH, pageX: 0, pageY: 0 },
            };
        },
        streamTextContent: () => (stream_factory ? stream_factory() : make_text_stream(make_items(items)).stream),
    };
}
function make_deps(page, over = {}) {
    const counters = { canvasAcquired: 0, canvasReleased: 0 };
    const deps = {
        enabled: () => true,
        paused: () => false,
        modules: async () => ({ TextLayer: MockTextLayer }),
        get_folder: () => ({ pdfDoc: { getPage: async () => page } }),
        get_pdf_page: () => page,
        put_pdf_page: () => {},
        rotation: p => (p?.rotate | 0),
        css_width: pd => pd.page_element.style.width,
        page_element: pd => pd.page_element,
        acquire_canvas: () => { counters.canvasAcquired++; return makeEl('canvas'); },
        release_canvas: () => { counters.canvasReleased++; },
        is_open: () => true,
        pages: () => [],
        ...over,
    };
    return { deps, counters };
}
function make_page_data(w = 800, withRaster = false) {
    const el = makeEl('div');
    el.style.width = w;
    const pd = { page_element: el, render_mode: 'pdfjs', page_num: 1 };
    if (withRaster) {
        const raster = makeEl('canvas');
        raster.className = 'doc-reader-pdf-canvas';
        el.appendChild(raster);
        pd.pdf_canvas = raster;
    }
    return pd;
}
function reset_world() {
    document.body.children.length = 0;
    measureCanvases.clear();
    reset_stats();
    renderGate = null;
}

/* ══════════ 1. 并发构建合并：同一页同一尺寸只有一个层 ══════════ */
console.log('=== 1. 并发构建合并（首次打开的真实调用形态） ===');
{
    reset_world();
    const pd = make_page_data();
    const { deps, counters } = make_deps(make_page({ items: 400 }));
    deps.pages = () => [pd];
    const pipe = create_hybrid_pipeline(deps);

    let openGate;
    renderGate = new Promise(r => { openGate = r; });
    const calls = [pipe.render(0, pd), pipe.render(0, pd), pipe.render(0, pd)];
    await tick(20);
    eq('三个并发 render 只构造一个 TextLayer', stats.constructed, 1);
    openGate();
    renderGate = null;
    await Promise.all(calls);

    eq('并发结束后页面上只有一个选择层容器', find_containers(pd.page_element).length, 1);
    eq('span 数 = 文本项数（没有翻倍）', count_spans(pd.page_element), 400);
    ok('在途记号已清（没有悬挂构建）', pd.__hybrid_pending == null);
    ok('生存文字字节在预算内', live_text_bytes(pd.page_element) <= MAX_LIVE_TEXT_BYTES,
        `${live_text_bytes(pd.page_element)} > ${MAX_LIVE_TEXT_BYTES}`);

    const container = pd.__hybrid.container;
    await pipe.render(0, pd);
    ok('同尺寸重复 render 幂等（同一容器、不新建）',
        pd.__hybrid.container === container && stats.constructed === 1);

    pipe.release(pd);
    eq('release 后容器清零', find_containers(pd.page_element).length, 0);
    eq('release 后字节预算归零', live_text_bytes(pd.page_element), 0);
    check_canvas_bounds('全部画布尺寸在浏览器上限内');
    eq('文字层不申请整页画布（framebuffer 预算 0）', counters.canvasAcquired, 0);
}

{
    // 同一页同一尺寸的重复调用不得重启在途构建：卡在文本流上时，重启会把
    // 「正在等的那次」作废、再发一次全量文本请求，突发调用下永远建不完。
    reset_world();
    const pd = make_page_data();
    let started;
    const startedP = new Promise(r => { started = r; });
    let openGate;
    const gate = new Promise(r => { openGate = r; });
    let streams = 0;
    const stream = () => {
        streams++;
        return make_text_stream(make_items(10), { onPull: started, pullGate: gate }).stream;
    };
    const { deps } = make_deps(make_page({ stream_factory: stream }));
    const pipe = create_hybrid_pipeline(deps);
    const p1 = pipe.render(0, pd);
    await startedP;
    const p2 = pipe.render(0, pd); // 同尺寸重复
    await tick(10);
    eq('同尺寸重复调用不重启在途构建（文本流数）', streams, 1);
    openGate();
    await Promise.all([p1, p2]);
    eq('重启检查后仍只有一个选择层', find_containers(pd.page_element).length, 1);
}

/* ══════════ 2. 尺寸变化 / 重建：旧层必须先移除 ══════════ */
console.log('\n=== 2. 尺寸变化重建（不叠层） ===');
{
    reset_world();
    const pd = make_page_data(600);
    const { deps } = make_deps(make_page({ items: 20 }));
    const pipe = create_hybrid_pipeline(deps);

    for (let i = 0; i < 10; i++) {
        pd.page_element.style.width = 600 + i;
        const a = pipe.render(0, pd);
        pd.page_element.style.width = 700 + i;
        const b = pipe.render(0, pd);
        await Promise.all([a, b]);
        eq(`尺寸变化后旧容器已移除（第 ${i} 轮，容器数=1）`, find_containers(pd.page_element).length, 1);
    }
    ok('反复重建不使 span 翻倍', count_spans(pd.page_element) <= 20);
    ok('反复重建后字节仍在预算内', live_text_bytes(pd.page_element) <= MAX_LIVE_TEXT_BYTES);
    pipe.release(pd);
    eq('结束时容器清零', find_containers(pd.page_element).length, 0);
    check_canvas_bounds('重建全程画布尺寸在浏览器上限内');
}

/* ══════════ 3. release / close 同步回收在途构建 ══════════ */
console.log('\n=== 3. 在途构建的同步回收 ===');
{
    reset_world();
    const pd = make_page_data();
    let started;
    const startedP = new Promise(r => { started = r; });
    let openGate;
    const gate = new Promise(r => { openGate = r; });
    const stream = () => make_text_stream(make_items(10), { onPull: started, pullGate: gate }).stream;
    const { deps } = make_deps(make_page({ stream_factory: stream }));
    deps.pages = () => [pd];
    const pipe = create_hybrid_pipeline(deps);

    const p = pipe.render(0, pd);
    await startedP; // 容器已插入，构建卡在文本流
    eq('构建在途时确实有容器', find_containers(pd.page_element).length, 1);
    pipe.release(pd);
    eq('release 同步摘掉在途构建的容器', find_containers(pd.page_element).length, 0);
    openGate();
    await p;
    eq('在途构建结束后不残留容器', find_containers(pd.page_element).length, 0);
    ok('在途记号已清', pd.__hybrid_pending == null);

    // close() 走同一条 release：在途构建同样立即回收
    let started2;
    const started2P = new Promise(r => { started2 = r; });
    let openGate2;
    const gate2 = new Promise(r => { openGate2 = r; });
    const stream2 = () => make_text_stream(make_items(10), { onPull: started2, pullGate: gate2 }).stream;
    const pd2 = make_page_data();
    deps.page_element = x => x.page_element;
    deps.get_pdf_page = () => make_page({ stream_factory: stream2 });
    deps.pages = () => [pd2];
    const p2 = pipe.render(0, pd2);
    await started2P;
    pipe.close();
    eq('close 同步摘掉在途构建的容器', find_containers(pd2.page_element).length, 0);
    openGate2();
    await p2;
    eq('close 后在途构建不提交', find_containers(pd2.page_element).length, 0);
}

/* ══════════ 4. 异常隔离：失败只退化为「没有选择层」 ══════════ */
console.log('\n=== 4. 异常隔离 ===');
{
    reset_world();
    const CASES = [
        ['modules 抛错', { modules: async () => { throw new Error('modules'); } }],
        ['rotation 抛错', { rotation: () => { throw new Error('rotation'); } }],
        ['css_width 抛错', { css_width: () => { throw new Error('css_width'); } }],
        ['page_element 抛错', { page_element: () => { throw new Error('page_element'); } }],
        ['get_pdf_page 抛错', { get_pdf_page: () => { throw new Error('get_pdf_page'); } }],
        ['put_pdf_page 抛错', { get_pdf_page: () => null, put_pdf_page: () => { throw new Error('put_pdf_page'); } }],
        ['enabled 抛错', { enabled: () => { throw new Error('enabled'); } }],
        ['streamTextContent 抛错', { get_pdf_page: () => ({
            getViewport: ({ scale = 1 }) => ({ scale, width: 595 * scale, height: 842 * scale, rawDims: { pageWidth: 595, pageHeight: 842, pageX: 0, pageY: 0 } }),
            streamTextContent: () => { throw new Error('stream'); },
        }) }],
        ['文本流 read 失败', { get_pdf_page: () => ({
            getViewport: ({ scale = 1 }) => ({ scale, width: 595 * scale, height: 842 * scale, rawDims: { pageWidth: 595, pageHeight: 842, pageX: 0, pageY: 0 } }),
            streamTextContent: () => new ReadableStream({ pull(c) { c.error(new Error('read')); } }),
        }) }],
        ['TextLayer 构造抛错', { modules: async () => ({ TextLayer: class { constructor() { throw new Error('ctor'); } } }) }],
        ['layer.render 拒绝', { modules: async () => ({ TextLayer: class {
            constructor(a) { this.a = a; }
            async render() { this.a.container.appendChild(makeEl('span')); throw new Error('render'); }
            cancel() {}
        } }) }],
    ];
    for (const [name, over] of CASES) {
        const pd = make_page_data(800, true);
        const raster = pd.pdf_canvas;
        const { deps } = make_deps(make_page({ items: 10 }), over);
        const pipe = create_hybrid_pipeline(deps);
        let resolved, threw = null;
        try { resolved = await pipe.render(0, pd); } catch (e) { threw = e; }
        ok('依赖抛错时 render 不 reject（隔离）', threw === null && resolved === false,
            threw ? `${name}: ${threw.message}` : `${name}: resolved=${resolved}`);
        ok(`异常后主栅格画布仍可见[${name}]`,
            raster.parentNode === pd.page_element &&
            raster.className === 'doc-reader-pdf-canvas' &&
            raster.style.background === undefined &&
            raster.style.visibility === undefined);
        eq(`异常后无选择层容器[${name}]`, find_containers(pd.page_element).length, 0);
        ok(`异常后无 hybrid 状态[${name}]`, !pd.__hybrid && pd.__hybrid_pending == null);
    }
}

/* ══════════ 5. 几何有界：退化页不建层，容器尺寸不超限 ══════════ */
console.log('\n=== 5. 几何有界 ===');
{
    reset_world();
    // 正常 A4：容器应精确等于页盒尺寸
    {
        const pd = make_page_data(800);
        const { deps } = make_deps(make_page({ baseW: 595, baseH: 842 }));
        const pipe = create_hybrid_pipeline(deps);
        await pipe.render(0, pd);
        const c = pd.__hybrid?.container;
        ok('正常页建层', !!c);
        eq('容器宽 = 页盒宽（不乘第二次）', c?.style.width, '800px');
        eq('容器高 = 页盒高', c?.style.height, String(Math.round(800 * 842 / 595)) + 'px');
        const tsf = Number(c?.style.getPropertyValue('--total-scale-factor'));
        ok('--total-scale-factor 有限且为正', Number.isFinite(tsf) && tsf > 0, String(tsf));
        check_canvas_bounds('正常页画布尺寸在浏览器上限内');
    }
    // 退化页：1pt 宽 × 842pt 高 → scale=800，viewport 高 673600
    {
        const pd = make_page_data(800);
        const { deps } = make_deps(make_page({ baseW: 1, baseH: 842, items: 10 }));
        const pipe = create_hybrid_pipeline(deps);
        const before = stats.constructed;
        await pipe.render(0, pd);
        eq('退化页不建文字层（viewport 超限）', stats.constructed, before);
        eq('退化页不留容器', find_containers(pd.page_element).length, 0);
    }
    // 零宽页：scale 非法
    {
        const pd = make_page_data(800);
        const { deps } = make_deps(make_page({ baseW: 0, baseH: 842 }));
        const pipe = create_hybrid_pipeline(deps);
        const before = stats.constructed;
        await pipe.render(0, pd);
        eq('零宽页不建文字层', stats.constructed, before);
        eq('零宽页不留容器', find_containers(pd.page_element).length, 0);
    }
    // 单边超限但面积很小（800×20000 = 16M < 面积上限）：只靠面积挡不住
    {
        const pd = make_page_data(800);
        const { deps } = make_deps(make_page({ baseW: 595, baseH: 14875, items: 4 }));
        const pipe = create_hybrid_pipeline(deps);
        const before = stats.constructed;
        await pipe.render(0, pd);
        eq('超高页不建文字层（单边超限）', stats.constructed, before);
        eq('超高页不留容器', find_containers(pd.page_element).length, 0);
    }
    check_canvas_bounds('几何极端场景下画布尺寸仍在浏览器上限内');
}

/* ══════════ 6. 反复显示/隐藏：字节预算不单调增长 ══════════ */
console.log('\n=== 6. 反复显示/隐藏（预算不增长） ===');
{
    reset_world();
    const pd = make_page_data();
    const { deps } = make_deps(make_page({ items: 400 }));
    deps.pages = () => [pd];
    const pipe = create_hybrid_pipeline(deps);
    let peak = 0;
    for (let i = 0; i < 20; i++) {
        // 真实打开路径：同一 tick 两次 render（_on_page_visible + _load_pdf_page）
        await Promise.all([pipe.render(0, pd), pipe.render(0, pd)]);
        peak = Math.max(peak, live_text_bytes(pd.page_element));
        pipe.on_hidden(pd);
    }
    eq('20 轮显示/隐藏后没有残留容器', find_containers(pd.page_element).length, 0);
    eq('20 轮后生存文字字节归零', live_text_bytes(pd.page_element), 0);
    ok('每轮峰值字节都在预算内', peak <= MAX_LIVE_TEXT_BYTES, `peak=${peak} budget=${MAX_LIVE_TEXT_BYTES}`);
    ok('20 轮只做了有界的 TextLayer 构造', stats.constructed <= 20, `constructed=${stats.constructed}`);
}

/* ══════════ 7. 关闭开关：在途构建不得提交 ══════════ */
console.log('\n=== 7. 关闭开关（在途构建） ===');
{
    reset_world();
    const pd = make_page_data();
    const { deps } = make_deps(make_page({ items: 10 }));
    const pipe = create_hybrid_pipeline(deps);
    let openGate;
    renderGate = new Promise(r => { openGate = r; });
    const p = pipe.render(0, pd);
    await tick(5);
    deps.enabled = () => false;
    await pipe.render(0, pd);
    openGate();
    renderGate = null;
    await p;
    eq('关闭开关后在途构建不得提交', find_containers(pd.page_element).length, 0);
    ok('关闭开关后无 hybrid 状态', !pd.__hybrid && pd.__hybrid_pending == null);
}

{
    // 开关关闭但无人再调用 render：在途构建自己必须放弃提交
    // （alive() 里的 enabled 检查是这条路径的唯一守卫）。
    reset_world();
    const pd = make_page_data();
    let started;
    const startedP = new Promise(r => { started = r; });
    let openGate;
    const gate = new Promise(r => { openGate = r; });
    const stream = () => make_text_stream(make_items(10), { onPull: started, pullGate: gate }).stream;
    const { deps } = make_deps(make_page({ stream_factory: stream }));
    const pipe = create_hybrid_pipeline(deps);
    const p = pipe.render(0, pd);
    await startedP;
    deps.enabled = () => false;
    openGate();
    await p;
    eq('关闭开关且无人再 render：在途构建不得提交', find_containers(pd.page_element).length, 0);
    ok('关闭开关且无人再 render：无 hybrid 状态', !pd.__hybrid && pd.__hybrid_pending == null);
}

/* ══════════ 8. 密集页：建 span 之前中止 ══════════ */
console.log('\n=== 8. 密集页上限 ===');
{
    reset_world();
    const pd = make_page_data();
    const text = make_text_stream(make_items(5000));
    const { deps } = make_deps(make_page({ stream_factory: () => text.stream }));
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    eq('密集页在建 span 之前中止', stats.constructed, 0);
    ok('超限文本流已被取消', text.is_cancelled());
    eq('密集页不留容器', find_containers(pd.page_element).length, 0);
}

/* ══════════ 9. 字符预算：单个文本项可以携带超长字符串 ══════════ */
console.log('\n=== 9. 字符预算 ===');
{
    reset_world();
    const pd = make_page_data();
    // 10 个 item（远小于 4000）× 每个 6 万字符 = 60 万 > 50 万上限。
    // 只数 item 的旧逻辑会放行，并把 60 万字符的 span 文本留在 DOM。
    const heavy = Array.from({ length: 10 }, () => ({
        str: 'x'.repeat(60000), transform: [1, 0, 0, 1, 0, 0], width: 1, height: 10, fontName: 'F1',
    }));
    const text = make_text_stream(heavy);
    const { deps } = make_deps(make_page({ stream_factory: () => text.stream }));
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    eq('超长文本页不建文字层', stats.constructed, 0);
    ok('超长文本流已被取消', text.is_cancelled());
    eq('超长文本页不留容器', find_containers(pd.page_element).length, 0);
}

/* ══════════ 10. 实际 span 数复核（预判只是上界假设） ══════════ */
console.log('\n=== 10. 实际 span 数复核 ===');
{
    reset_world();
    const pd = make_page_data();
    // 2500 个 item 在预判上限内，但每项建两个 span → 实际 5000 > 4000。
    class DoubleSpanLayer {
        constructor(args) { this.args = args; this.textDivs = []; }
        async render() {
            for (const it of this.args.textContentSource.items || []) {
                for (let k = 0; k < 2; k++) {
                    const s = document.createElement('span');
                    s.textContent = it.str;
                    this.args.container.appendChild(s);
                    this.textDivs.push(s);
                }
            }
        }
        cancel() { stats.cancelled++; }
    }
    const { deps } = make_deps(make_page({ items: 2500 }), {
        modules: async () => ({ TextLayer: DoubleSpanLayer }),
    });
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    eq('实际 span 超限：不提交选择层', find_containers(pd.page_element).length, 0);
    eq('实际 span 超限：DOM 里一个 span 都不剩', count_spans(pd.page_element), 0);
    ok('实际 span 超限：无 hybrid 状态', !pd.__hybrid && pd.__hybrid_pending == null);
}

/* ══════════ 11. 文本流读失败：必须取消并释放 reader ══════════ */
console.log('\n=== 11. 文本流读失败 ===');
{
    reset_world();
    const pd = make_page_data();
    let cancelled = false, released = false;
    const bad_source = {
        getReader: () => ({
            read: async () => { throw new Error('read boom'); },
            cancel: async () => { cancelled = true; },
            releaseLock: () => { released = true; },
        }),
    };
    const page = make_page({ items: 10 });
    page.streamTextContent = () => bad_source;
    const { deps } = make_deps(page);
    const pipe = create_hybrid_pipeline(deps);
    eq('读失败：render 仍交回 false', await pipe.render(0, pd), false);
    ok('读失败：取消底层文本流', cancelled);
    ok('读失败：释放 reader 锁', released);
    eq('读失败：不留容器', find_containers(pd.page_element).length, 0);
}

/* ══════════ 12. 切标签 / 关文档：在 layer.render 中途同步回收 ══════════ */
console.log('\n=== 12. 构建中途切标签 ===');
{
    reset_world();
    const pd = make_page_data();
    let openGate;
    renderGate = new Promise(r => { openGate = r; });
    const { deps } = make_deps(make_page({ items: 50 }));
    deps.pages = () => [pd];
    const pipe = create_hybrid_pipeline(deps);
    const p = pipe.render(0, pd);
    await tick(20); // span 已全部建好并挂在 render 的 gate 上
    const inFlight = stats.lastLayer;
    eq('构建中：容器里已有 50 个 span', count_spans(pd.page_element), 50);
    pipe.release(pd); // 切标签 / 关文档：同步作废在途构建
    eq('切标签后：容器立即移除', find_containers(pd.page_element).length, 0);
    eq('切标签后：TextLayer 的 span 引用被松开', inFlight.textDivs.length, 0);
    openGate();
    renderGate = null;
    await p;
    eq('切标签后：在途构建结束也不回填', find_containers(pd.page_element).length, 0);
    eq('切标签后：DOM 无残留 span', count_spans(pd.page_element), 0);
    ok('切标签后：无 pending 记号', pd.__hybrid_pending == null);
    ok('切标签后：无 hybrid 状态', !pd.__hybrid);
}

/* ══════════ 13. 高压循环：并发 render + 尺寸抖动 + 隐藏交错 ══════════ */
console.log('\n=== 13. 高压循环 ===');
{
    reset_world();
    const pd = make_page_data(800);
    const { deps } = make_deps(make_page({ items: 300 }));
    deps.pages = () => [pd];
    const pipe = create_hybrid_pipeline(deps);
    let overContainer = -1, overSpan = -1;
    for (let i = 0; i < 50; i++) {
        pd.page_element.style.width = 800 + (i % 5);
        await Promise.all([pipe.render(0, pd), pipe.render(0, pd), pipe.render(0, pd)]);
        if (i % 3 === 0) pipe.on_hidden(pd);
        if (overContainer < 0 && find_containers(pd.page_element).length > 1) overContainer = i;
        if (overSpan < 0 && count_spans(pd.page_element) > 300) overSpan = i;
    }
    eq('高压循环：从未出现第二个容器', overContainer, -1);
    eq('高压循环：span 从未翻倍', overSpan, -1);
    pipe.on_hidden(pd);
    eq('高压循环结束：容器归零', find_containers(pd.page_element).length, 0);
    eq('高压循环结束：span 归零', count_spans(pd.page_element), 0);
    ok('高压循环结束：无 pending 记号', pd.__hybrid_pending == null);
    ok('高压循环结束：无 hybrid 状态', !pd.__hybrid);
    ok('高压循环：构建次数有界（≤ 轮数×尺寸数）', stats.constructed <= 50 * 2 + 5,
        `constructed=${stats.constructed}`);
}

/* ══════════ 13b. 模块表只成功取一次（失败不缓存） ══════════ */
console.log('\n=== 13b. 模块表缓存 ===');
{
    reset_world();
    const pd = make_page_data();
    let moduleCalls = 0;
    const { deps } = make_deps(make_page({ items: 10 }), {
        modules: async () => { moduleCalls++; return { TextLayer: MockTextLayer }; },
    });
    deps.pages = () => [pd];
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    pipe.on_hidden(pd);
    await pipe.render(0, pd);
    eq('同一管线两次建层只取一次模块表', moduleCalls, 1);
    pipe.on_hidden(pd);
}
{
    // 失败不能缓存：一次 import 抖动就永久禁用本次会话的选择层。
    reset_world();
    const pd = make_page_data();
    let moduleCalls = 0;
    const { deps } = make_deps(make_page({ items: 10 }), {
        modules: async () => {
            moduleCalls++;
            if (moduleCalls === 1) throw new Error('transient');
            return { TextLayer: MockTextLayer };
        },
    });
    const pipe = create_hybrid_pipeline(deps);
    eq('模块表首次失败：render 仍交回 false', await pipe.render(0, pd), false);
    eq('模块表首次失败：不留容器', find_containers(pd.page_element).length, 0);
    await pipe.render(0, pd);
    eq('模块表失败不缓存：第二次重试并成功', moduleCalls, 2);
    ok('模块表重试后建立选择层', !!pd.__hybrid);
}

/* ══════════ 14. 源码契约（静态，剥离注释） ══════════ */
console.log('\n=== 14. 源码契约 ===');
{
    const pipe = strip(read('src/modules/pdf/hybrid/pipeline.js'));
    ok('span 上限仍是 4000', /const MAX_TEXT_DIVS = 4000;/.test(pipe));
    ok('字符上限有唯一定义', /const MAX_TEXT_CHARS = 500000;/.test(pipe));
    ok('字符上限真正参与判定', /chars > MAX_TEXT_CHARS/.test(pipe));
    ok('几何上限有唯一定义', /const MAX_TEXT_LAYER_PX = 16384;/.test(pipe) &&
        /const MAX_TEXT_LAYER_AREA = 268435456;/.test(pipe));
    ok('几何上限真正参与判定', /w > MAX_TEXT_LAYER_PX/.test(pipe) && /w \* h <= MAX_TEXT_LAYER_AREA/.test(pipe));
    ok('在途记号在第一个 await 之前同步认领',
        pipe.indexOf('page_data.__hybrid_pending = token;') >= 0 &&
        pipe.indexOf('page_data.__hybrid_pending = token;') < pipe.indexOf('await d.modules()'));
    ok('release 会作废在途记号', /page_data\.__hybrid_pending = null;/.test(pipe));
    ok('提交前复核实际 span 数', /layer\.textDivs\?\.length/.test(pipe));
    ok('release 主动松开 span 引用', /layer\.textDivs\.length = 0;/.test(pipe));
    ok('读失败也会取消文本流', /catch \(err\)[\s\S]{0,240}?reader\.cancel\(\)/.test(pipe));
    ok('管线不申请显示画布', !/acquire_canvas\s*\(/.test(pipe));
    ok('管线不写画布 backing store', !/\.width\s*=/.test(pipe) && !/\.height\s*=/.test(pipe));
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
