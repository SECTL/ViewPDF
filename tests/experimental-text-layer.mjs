/**
 * experimental-text-layer.mjs —— 实验性分层混合渲染的执行型守卫
 *
 * 新版架构：所有新逻辑都在 src/modules/pdf/hybrid/ 独立管线里；
 * document_reader.js 只有「一个总开关 + 一个总入口 + 三处生命周期一行调用」。
 * 本测试同时覆盖：设置接线 / 9 语言 / 隔离边界 / 管线执行。
 *
 * 用法：node tests/experimental-text-layer.mjs
 */
import fs from 'node:fs';
import { create_hybrid_pipeline } from '../src/modules/pdf/hybrid/pipeline.js';
import { suppress_text_on_ctx } from '../src/modules/pdf/hybrid/ctx-suppress.js';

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

// ===== 最小 DOM / FontFaceSet stub =====
function makeEl(tag) {
    return {
        tagName: String(tag).toUpperCase(), className: '', textContent: '',
        parentNode: null, children: [], style: { setProperty(k, v) { this[k] = v; } },
        classList: (() => {
            const set = new Set();
            return {
                add(...n) { n.forEach(x => set.add(x)); },
                remove(...n) { n.forEach(x => set.delete(x)); },
                contains(n) { return set.has(n); },
            };
        })(),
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
}
globalThis.document = {
    createElement: makeEl,
    fonts: {
        load: () => Promise.resolve([]),
        *[Symbol.iterator]() { yield { family: '"g_ok"' }; },
    },
};

const OPS = {
    beginText: 31, endText: 32, setFont: 37, showText: 44,
    paintImageXObject: 85, fill: 22, paintFormXObjectBegin: 74,
    unknownOp: 999,
};

let layerCount = 0;
class MockTextLayer {
    constructor(args) {
        layerCount++;
        this.args = args;
        this.textDivs = [];
        this.updates = [];
        this.cancelled = 0;
        args.container.appendChild(makeEl('div')); // wrapper
        for (let i = 0; i < 2; i++) {
            const s = makeEl('span');
            s.textContent = 'x';
            args.container.appendChild(s);
            this.textDivs.push(s);
        }
    }
    async render() {}
    update(v) { this.updates.push(v); }
    cancel() { this.cancelled++; }
}

class MockCtx {
    font = '';
    calls = [];
    fillText(...a) { this.calls.push(['fillText', ...a]); }
    strokeText(...a) { this.calls.push(['strokeText', ...a]); }
    setTransform() {}
    fillRect() {}
}

function makePage(fnArray, text) {
    return {
        __opCalls: 0,
        async getOperatorList() { this.__opCalls++; return { fnArray }; },
        async getAnnotations() { return []; },
        getViewport({ scale = 1, rotation = 0 }) {
            return { scale, rotation, width: 595 * scale, height: 842 * scale };
        },
        streamTextContent: () => 'stream',
        async getTextContent() {
            return {
                styles: {
                    g_ok: { fontFamily: 'sans-serif' },
                    g_type3: { fontFamily: 'serif' },
                },
                items: [
                    { str: 'A', fontName: 'g_ok' },
                    { str: 'B', fontName: 'g_type3' },
                ],
            };
        },
        async render({ canvasContext }) {
            canvasContext.font = '28px "g_ok"';
            canvasContext.fillText('A');
            canvasContext.font = '28px "g_type3"';
            canvasContext.fillText('B');
            return { promise: Promise.resolve() };
        },
    };
}

function makeDeps(overrides = {}) {
    const state = { canvasAcquired: 0, canvasReleased: 0 };
    const deps = {
        enabled: () => true,
        paused: () => false,
        modules: async () => ({ OPS, TextLayer: MockTextLayer }),
        get_folder: () => ({ pdfDoc: {} }),
        get_pdf_page: () => null,
        put_pdf_page: () => {},
        rotation: () => 0,
        css_width: pd => pd.page_element.style.width,
        page_element: pd => pd.page_element,
        acquire_canvas(w, h) {
            state.canvasAcquired++;
            const c = makeEl('canvas');
            c.width = w; c.height = h;
            c._ctx = new MockCtx();
            c.getContext = () => c._ctx;
            return c;
        },
        release_canvas(c) { state.canvasReleased++; c?.remove?.(); },
        set_page_dims: () => {},
        desired_dpr: () => 1,
        is_open: () => true,
        pages: () => [],
    };
    return { deps: Object.assign(deps, overrides), state };
}

/* ══════════ 1. ctx 文字抑制（Stage 0 机制的纯函数版） ══════════ */
console.log('=== 1. suppress_text_on_ctx ===');
{
    const ctx = new MockCtx();
    const h = suppress_text_on_ctx(ctx, font => String(font).includes('"g_ok"'));
    ctx.font = '28px "g_ok"';
    ctx.fillText('A');
    ctx.font = '28px "g_type3"';
    ctx.fillText('B');
    ctx.font = '28px "g_ok"';
    ctx.strokeText('C');
    eq('DOM 字体族的 fillText 被吞', h.calls.fillText, 2);
    eq('fillText + strokeText 共 2 次被抑制', h.calls.suppressed, 2);
    ok('无 FontFace 的字形透传给 canvas', ctx.calls.some(c => c[1] === 'B'));
    ok('DOM 字体的 A 没进 canvas', !ctx.calls.some(c => c[1] === 'A'));
    h.restore();
    ctx.font = '28px "g_ok"';
    ctx.fillText('D');
    ok('restore 后原型方法恢复', ctx.calls.some(c => c[1] === 'D'));

    let decisions = 0;
    const ctx2 = new MockCtx();
    const h2 = suppress_text_on_ctx(ctx2, f => {
        decisions++;
        return String(f).includes('"g_ok"');
    });
    for (let i = 0; i < 50; i++) {
        ctx2.font = '28px "g_ok"';
        ctx2.fillText('x');
    }
    eq('同一字体字符串只判定一次（不是每个字形）', decisions, 1);
    ctx2.font = '28px "g_type3"';
    ctx2.fillText('y');
    eq('新字体才再判定一次', decisions, 2);
    h2.restore();
}

/* ══════════ 2. 三分类判定 ══════════ */
console.log('\n=== 2. 三分类判定 ===');
{
    const p = create_hybrid_pipeline({});
    const cases = [
        ['纯文字', [OPS.beginText, OPS.showText], 'text'],
        ['图文混排 → mixed', [OPS.beginText, OPS.showText, OPS.paintImageXObject], 'mixed'],
        ['纯图 → raster', [OPS.paintImageXObject], 'raster'],
        ['矢量图形 → raster', [OPS.fill], 'raster'],
        ['表单 XObject → mixed', [OPS.showText, OPS.paintFormXObjectBegin], 'mixed'],
        ['未知 opcode 保守非文字', [OPS.showText, OPS.unknownOp], 'mixed'],
        ['空页 → raster', [], 'raster'],
    ];
    for (const [label, ops, want] of cases) {
        const v = await p._classify(makePage(ops), OPS);
        eq(label, v.kind, want);
    }
    const page = makePage([OPS.beginText]);
    await p._classify(page, OPS);
    await p._classify(page, OPS);
    eq('同页判定缓存，只解析一次', page.__opCalls, 1);

    // FontFaceSet 只遍历一次，不随 span 数增长
    let iterCount = 0;
    const realFonts = globalThis.document.fonts;
    globalThis.document.fonts = {
        load: () => Promise.resolve([]),
        *[Symbol.iterator]() { iterCount++; yield { family: '"g_ok"' }; },
    };
    const tc = await makePage([]).getTextContent();
    const used = create_hybrid_pipeline({})._rewrite_fonts(tc, [makeEl('span'), makeEl('span')]);
    globalThis.document.fonts = realFonts;
    eq('FontFaceSet 只遍历一次（原实现每 span 一次）', iterCount, 1);
    eq('已注册家族被识别（返回裸名）', JSON.stringify(used), JSON.stringify(['g_ok']));
}

/* ══════════ 3. 管线执行：text / mixed / raster ══════════ */
console.log('\n=== 3. 管线执行 ===');
{
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps, state } = makeDeps();
    const pipe = create_hybrid_pipeline(deps);
    const page = makePage([OPS.beginText, OPS.showText]);
    deps.get_pdf_page = () => page;
    const handled = await pipe.render(0, pd);
    ok('纯文字页由新管线处理', handled === true && pd.__hybrid.kind === 'text');
    eq('纯文字页不申请 canvas', state.canvasAcquired, 0);
    ok('span 用真实 FontFace 家族名', page && pd.__hybrid.container.children.some(c => c.style.fontFamily === '"g_ok"'));
    ok('没有 FontFace 的 span 被隐藏（交给 canvas）',
        pd.__hybrid.container.children.some(c => c.style.visibility === 'hidden'));
    ok('DOM 家族集合只含已注册字体（裸名，匹配 ctx.font）', pd.__hybrid.domFamilies.includes('g_ok'));

    const before = page.__opCalls;
    const updatesBefore = pd.__hybrid.layer.updates.length;
    ok('热路径：页盒/旋转不变时直接命中', (await pipe.render(0, pd)) === true);
    eq('热路径不再解析 operator list', page.__opCalls, before);
    eq('完全相同的扫描不调用 layer.update', pd.__hybrid.layer.updates.length, updatesBefore);
    pipe.release(pd);
    ok('释放后 DOM 被摘除且状态清空', !pd.__hybrid && el.children.length === 0);
}

{
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps, state } = makeDeps();
    const pipe = create_hybrid_pipeline(deps);
    const page = makePage([OPS.beginText, OPS.paintImageXObject]);
    deps.get_pdf_page = () => page;
    ok('混排页由新管线处理', (await pipe.render(0, pd)) === true && pd.__hybrid.kind === 'mixed');
    eq('混排页申请 1 块背景 canvas', state.canvasAcquired, 1);
    ok('背景 canvas 插在文字层之前', el.children[0]?.className === 'doc-reader-hybrid-bg');
    // bgCanvas 可能因变异为空；此处要 FAIL 而不是抛 TypeError —— 崩溃没有
    // FAIL 行，mutation 脚本会判成「没抓到」，在 Node 20 下尤甚。
    const bg = pd.__hybrid.bgCanvas;
    ok('混排页有背景 canvas', !!bg);
    const ctx = bg?._ctx;
    ok('DOM 字体文字被抑制、Type3 文字保留',
        !!ctx && ctx.calls.length === 1 && ctx.calls[0][1] === 'B');
    pipe.release(pd);
    eq('释放时归还 canvas', state.canvasReleased, 1);
}

{
    // 尺寸/旋转变化：原地更新，不重建 TextLayer、不重新解析文字内容
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps, state } = makeDeps();
    const pipe = create_hybrid_pipeline(deps);
    const page = makePage([OPS.beginText, OPS.paintImageXObject]);
    deps.get_pdf_page = () => page;
    await pipe.render(0, pd);
    const st = pd.__hybrid;
    const layer = st.layer;
    const updatesBefore = layer.updates.length;
    const opCallsBefore = page.__opCalls;

    el.style.width = 900;
    ok('页盒宽度变化后原地更新成功', (await pipe.render(0, pd)) === true);
    ok('复用同一个 TextLayer 实例（不重建 span）',
        pd.__hybrid === st && pd.__hybrid.layer === layer);
    ok('layer.update() 被调用', layer.updates.length > updatesBefore);
    eq('不重新解析 operator list', page.__opCalls, opCallsBefore);
    eq('状态宽度已更新', st.css_w, 900);
    eq('尺寸变化换一块精确大小 canvas', state.canvasAcquired, 2);

    // 纯文字页尺寸变化不申请 canvas
    const el2 = makeEl('div');
    el2.style.width = 800;
    const pd2 = { page_element: el2, render_mode: 'pdfjs' };
    const { deps: deps2, state: state2 } = makeDeps();
    const pipe2 = create_hybrid_pipeline(deps2);
    deps2.get_pdf_page = () => makePage([OPS.beginText]);
    await pipe2.render(0, pd2);
    el2.style.width = 950;
    ok('纯文字页原地更新成功', (await pipe2.render(0, pd2)) === true);
    eq('纯文字页始终不申请 canvas', state2.canvasAcquired, 0);
}

{
    // 手势期占位 / 离屏预渲染：不做无谓工作
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps, state } = makeDeps();
    const pipe = create_hybrid_pipeline(deps);
    const page = makePage([OPS.beginText, OPS.paintImageXObject]);
    deps.get_pdf_page = () => page;

    ok('占位渲染完全交给旧路径', (await pipe.render(0, pd, { is_placeholder: true })) === false);
    eq('占位渲染不建 DOM', el.children.length, 0);
    eq('占位渲染不申请 canvas', state.canvasAcquired, 0);

    ok('离屏预渲染交回 true（文字层已建）',
        (await pipe.render(0, pd, { is_prerender: true })) === true);
    ok('预渲染只建文字层', pd.__hybrid.kind === 'mixed' && !pd.__hybrid.bgCanvas);
    eq('预渲染不栅格化背景 canvas', state.canvasAcquired, 0);
    const layer0 = pd.__hybrid.layer;

    ok('进入视口时补齐背景 canvas', (await pipe.render(0, pd)) === true);
    eq('只补画一次 canvas', state.canvasAcquired, 1);
    ok('补画复用同一个文字层实例', pd.__hybrid.layer === layer0);
}

{
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps, state } = makeDeps();
    const pipe = create_hybrid_pipeline(deps);
    deps.get_pdf_page = () => makePage([OPS.paintImageXObject]);
    ok('扫描/纯图页交回旧栅格路径', (await pipe.render(0, pd)) === false);
    eq('栅格页不建 DOM', el.children.length, 0);
    eq('栅格页不申请 canvas', state.canvasAcquired, 0);
}

/* ══════════ 4. 隔离边界：旧栅格路径只有一个入口 ══════════ */
console.log('\n=== 4. 新旧隔离边界 ===');
{
    const reader = strip(read('src/modules/pdf/document_reader.js'));
    const ENTRY = '_hybrid?.render(page_index, page_data, {';
    eq('document_reader.js 中 hybrid 总入口出现 1 次，没有散落旧判断',
        (reader.split(ENTRY).length - 1), 1);
    const methodStart = reader.indexOf('async _render_pdf_page_direct(');
    const method = reader.slice(methodStart, reader.indexOf('\n    async ', methodStart + 10));
    ok('总入口在手势暂停之前（仅看渲染方法体）',
        method.indexOf(ENTRY) >= 0 && method.indexOf(ENTRY) < method.indexOf('_dr_renders_paused()'));
    ok('占位/预渲染标志下传给管线', /is_prerender,\s*is_placeholder/.test(reader));
    const pipeline = strip(read('src/modules/pdf/hybrid/pipeline.js'));
    ok('管线忽略占位渲染', /if \(flags\.is_placeholder\) return false;/.test(pipeline));
    ok('预渲染跳过背景 canvas', /verdict\.kind === 'mixed' && !flags\.is_prerender/.test(pipeline));
    ok('抑制判据用裸家族名（ctx.font 里的名字不带引号）',
        /result\.push\(bare\(family\)\)/.test(pipeline));
    ok('混排页缺 canvas 时仍会补画', /const needsCanvas = st\.kind === 'mixed' && !st\.bgCanvas/.test(pipeline));
    ok('卸载页只调用一行 release',
        /_hybrid\?\.release\(page_data\)/.test(reader));
    ok('关闭文档只调用一行 close', /_hybrid\?\.close\(\)/.test(reader));
    eq('全局开关在旧 reader 里只出现在 deps 闭包一处',
        (reader.match(/__experimentalTextLayer/g) || []).length, 1);
    ok('旧路径没有残留实验字段',
        !/_experimental_ensure|experimental_text_active|_exp_text_promise|destroy_text_page/.test(reader));
    ok('热路径在独立管线里（不在旧 reader 里）',
        /st\.css_w === css_w/.test(pipeline) && !/exp_text_css_w/.test(reader));
    ok('手势期门控在独立管线 deps 里', /paused: \(\) =>/.test(reader));
    ok('管线不 import pdf.js（惰性注入）', !/^import .*pdf\.min/.test(
        read('src/modules/pdf/hybrid/pipeline.js')));
    // 以下四条都是"新机制污染旧路径"的真实回归点，全部由探针/finding 定位过
    ok('混合文字层用独立类名（旧路径清理 .doc-reader-text-layer 不会删它）',
        /container\.className = 'doc-reader-hybrid-text'/.test(pipeline));
    ok('接管页面打 hybrid-active 标记', /el\.classList\.add\('hybrid-active'\)/.test(pipeline));
    ok('关闭开关时拆层并清渲染守卫（旧路径不会把空白页当已渲染）',
        /if \(!d\.enabled\(\)\) \{ this\._yield\(page_data\); return false; \}/.test(pipeline) &&
        /page_data\.pdf_render_css_width = 0;/.test(pipeline));
    ok('池化画布取用时复原成老画布身份（className / 透明背景）',
        /c\.className = 'doc-reader-pdf-canvas';\s*\n\s*c\.style\.background = '';/.test(reader));
    const closeStart = reader.indexOf('async close(force = false) {');
    const closeBody = reader.slice(closeStart, reader.indexOf('\n    async ', closeStart + 10));
    ok('关文档先 close 混合管线再清空画布池',
        closeBody.indexOf('this._hybrid?.close()') >= 0 &&
        closeBody.indexOf('this._hybrid?.close()') < closeBody.indexOf('this._display_canvas_pool = []'));
    ok('并发 build 去重', /const inflight = page_data\.__hybrid_build;\s*\n\s*if \(inflight\) return inflight;/.test(pipeline));
}

/* ══════════ 4b. 旧栅格路径不被污染（执行型） ══════════ */
console.log('\n=== 4b. 旧栅格路径隔离（执行型）===');
{
    // 真实页面的 DOM 里，旧路径已在 _spawn_page_element 建好空 pdf-canvas。
    // 混合接管必须让它透明，否则白底（z-index:1，DOM 在后）盖住背景 canvas。
    const el = makeEl('div');
    el.style.width = 800;
    const oldCanvas = makeEl('canvas');
    oldCanvas.className = 'doc-reader-pdf-canvas';
    oldCanvas.style.background = '#fff';
    el.appendChild(oldCanvas);
    const pd = { page_element: el, render_mode: 'pdfjs', pdf_canvas: oldCanvas };
    const { deps } = makeDeps();
    deps.get_pdf_page = () => makePage([OPS.beginText, OPS.paintImageXObject]);
    const pipe = create_hybrid_pipeline(deps);

    ok('混合接管成功', (await pipe.render(0, pd)) === true);
    ok('页面被打上 hybrid-active 标记', el.classList.contains('hybrid-active'));
    eq('空老画布被透明化', oldCanvas.style.background, 'transparent');
    ok('文字层用独立类名', pd.__hybrid.container.className === 'doc-reader-hybrid-text');
    ok('文字层不带旧版类名（不会被旧路径清理误删）',
        !pd.__hybrid.container.classList.contains('doc-reader-text-layer'));

    // 模拟旧路径的遗留清理：它只删 .doc-reader-text-layer
    const legacy = el.children.find(c => c.className === 'doc-reader-text-layer');
    if (legacy) legacy.remove();
    ok('旧路径清理后混合文字层仍在 DOM', pd.__hybrid.container.parentNode === el);

    pipe.release(pd);
    ok('释放后撤销 hybrid-active 标记', !el.classList.contains('hybrid-active'));
    eq('释放后恢复老画布白底', oldCanvas.style.background, '');
    ok('释放后旧路径可重新接管：守卫已清零', pd.__hybrid_gen > 0 && pd.__hybrid === null);
}

{
    // 关闭开关（运行时改设置）必须让旧路径真正重渲染，而不是命中空白画布的守卫
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs', pdf_render_css_width: 800, pdf_render_dpr: 2 };
    const { deps, state } = makeDeps();
    deps.get_pdf_page = () => makePage([OPS.beginText, OPS.paintImageXObject]);
    const pipe = create_hybrid_pipeline(deps);
    ok('开关开启时接管（混排页）', (await pipe.render(0, pd)) === true);
    ok('接管后守卫指向混合页', pd.pdf_render_css_width === 800);
    deps.enabled = () => false;
    ok('关闭开关后交回旧路径', (await pipe.render(0, pd)) === false);
    eq('关闭后 css_width 守卫清零', pd.pdf_render_css_width, 0);
    eq('关闭后 dpr 守卫清零', pd.pdf_render_dpr, 0);
    ok('关闭后混合 DOM 已拆除', !el.children.some(c =>
        c.className === 'doc-reader-hybrid-text' || c.className === 'doc-reader-hybrid-bg'));
    eq('关闭后画布归还池', state.canvasReleased, 1);
}

{
    // 同一页并发渲染：两个 render 必须共用同一个 build，不能插两套图层
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    let resolves;
    const gate = new Promise(r => { resolves = r; });
    const { deps, state } = makeDeps();
    deps.modules = async () => {
        await gate;
        return { OPS, TextLayer: MockTextLayer };
    };
    const page = makePage([OPS.beginText, OPS.paintImageXObject]);
    deps.get_pdf_page = () => page;
    const pipe = create_hybrid_pipeline(deps);
    const a = pipe.render(0, pd);
    const b = pipe.render(0, pd);
    resolves();
    const [ra, rb] = await Promise.all([a, b]);
    ok('并发两路都得到接管结果', ra === true && rb === true);
    eq('并发只申请一块背景 canvas', state.canvasAcquired, 1);
    eq('并发只建一个文字层容器',
        el.children.filter(c => c.className === 'doc-reader-hybrid-text').length, 1);
    eq('并发只建一个背景 canvas',
        el.children.filter(c => c.className === 'doc-reader-hybrid-bg').length, 1);
    eq('并发只解析一次 operator list', page.__opCalls, 1);
}

/* ══════════ 5. 设置接线与默认关闭 ══════════ */
console.log('\n=== 5. 设置接线 / 默认关闭 / i18n / CSS ===');
{
    const rust = strip(read('src-tauri/src/lib.rs'));
    ok('Rust 默认 false', /"experimentalTextLayer"\s*:\s*false/.test(rust));
    const main = strip(read('src/main.js'));
    ok('main.js 同步全局值', /window\.__experimentalTextLayer\s*=\s*settings\.experimentalTextLayer\s*===\s*true/.test(main));
    ok('文案注明只影响新文档', /只影响之后打开的文档/.test(read('src/main.js')));
    const init = strip(read('src/init.js'));
    ok('init.js 启动回放', /window\.__experimentalTextLayer\s*=\s*settings\.experimentalTextLayer\s*===\s*true/.test(init));
    const panel = read('src/modules/settings/settings-panel.js');
    ok('设置面板有手动开关', /id="experimentalTextLayerToggle"/.test(panel));
    ok('标签带 i18n key', /data-i18n="settings\.experimentalTextLayer"/.test(panel));
    const sjs = strip(read('src/modules/settings/settings.js'));
    ok('回显用 === true', /experimentalTextLayerToggle\.checked\s*=\s*settings\.experimentalTextLayer\s*===\s*true/.test(sjs));
    ok('保存同一 key', /settings_save_all_local\(\{\s*experimentalTextLayer:\s*experimentalTextLayerToggle\.checked\s*\}\)/.test(sjs));

    const css = strip(read('src/styles.css'));
    for (const key of ['--total-scale-factor', '--font-height', '--scale-x', '--rotate', '--min-font-size']) {
        ok(`CSS 契约 ${key}`, css.includes(key));
    }
    ok('背景 canvas 层样式存在', /\.doc-reader-hybrid-bg\s*\{[\s\S]{0,300}?z-index:\s*1/.test(css));
    ok('文字层可见且指针穿透',
        /\.doc-reader-hybrid-text span[\s\S]{0,260}?color:\s*#000/.test(css) &&
        /\.doc-reader-hybrid-text\s*\{[\s\S]{0,600}?pointer-events:\s*none/.test(css));

    const locales = fs.readdirSync('src/locales').filter(f => f.endsWith('.json'));
    eq('9 种语言', locales.length, 9);
    for (const f of locales) {
        const j = JSON.parse(read('src/locales/' + f));
        ok(`${f} 标签与提示齐全`,
            typeof j.settings?.experimentalTextLayer === 'string' &&
            typeof j.settings?.experimentalTextLayerHint === 'string' &&
            j.settings.experimentalTextLayer.length > 0 &&
            /实验|實驗|Experimental|Experimentell|Expérimental|実験的|실험적|Эксперимент/.test(j.settings.experimentalTextLayer));
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
