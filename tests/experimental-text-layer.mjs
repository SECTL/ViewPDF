/**
 * experimental-text-layer.mjs —— 实验性透明文字选择层的执行型守卫
 *
 * 新架构（2026-11-29）：pipeline.render() 恒返回 false —— 视觉 100% 由旧栅格
 * 路径提供，DOM TextLayer 只做透明的选择层。这样真实文档上不会出现重影、
 * 方框字、数学符号错位（旧方案把这些当"DOM 视觉"来做，截图已证伪）。
 *
 * 用法：node tests/experimental-text-layer.mjs
 */
import fs from 'node:fs';
import { create_hybrid_pipeline } from '../src/modules/pdf/hybrid/pipeline.js';
import { read_reader_source } from './_reader-source.mjs';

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

// ===== 最小 DOM stub =====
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
        *[Symbol.iterator]() { yield { family: 'g_ok' }; },
    },
};

let layerCount = 0;
class MockTextLayer {
    constructor(args) {
        layerCount++;
        this.args = args;
        this.textDivs = [];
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
    cancel() { this.cancelled++; }
}

function makePage() {
    return {
        async getAnnotations() { return []; },
        getViewport({ scale = 1, rotation = 0 }) {
            return { scale, rotation, width: 595 * scale, height: 842 * scale };
        },
        streamTextContent: () => 'stream',
    };
}

function makeDeps(overrides = {}) {
    const state = { canvasAcquired: 0, canvasReleased: 0 };
    const deps = {
        enabled: () => true,
        paused: () => false,
        modules: async () => ({ TextLayer: MockTextLayer }),
        get_folder: () => ({ pdfDoc: {} }),
        get_pdf_page: () => null,
        put_pdf_page: () => {},
        rotation: () => 0,
        css_width: pd => pd.page_element.style.width,
        page_element: pd => pd.page_element,
        acquire_canvas() { state.canvasAcquired++; return makeEl('canvas'); },
        release_canvas() { state.canvasReleased++; },
        is_open: () => true,
        pages: () => [],
    };
    return { deps: Object.assign(deps, overrides), state };
}

/* ══════════ 1. 透明选择层：恒交回旧路径，零视觉干预 ══════════ */
console.log('=== 1. 透明选择层（执行型）===');
{
    const el = makeEl('div');
    el.style.width = 800;
    // 旧路径已建好 pdf-canvas（新方案下它必须继续提供视觉）
    const oldCanvas = makeEl('canvas');
    oldCanvas.className = 'doc-reader-pdf-canvas';
    el.appendChild(oldCanvas);
    const pd = { page_element: el, render_mode: 'pdfjs', pdf_canvas: oldCanvas };
    const { deps, state } = makeDeps();
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);

    ok('render 恒返回 false（视觉交回旧栅格路径）', (await pipe.render(0, pd)) === false);
    ok('建立了透明文字层', !!pd.__hybrid?.container);
    eq('文字层类名独立（旧路径清理不会删它）', pd.__hybrid.container.className, 'doc-reader-hybrid-text');
    ok('老画布仍在 DOM 且未被隐藏', oldCanvas.parentNode === el && oldCanvas.style.background !== 'transparent');
    eq('不申请任何 canvas', state.canvasAcquired, 0);
    eq('不改写任何字体（透明层不需要）', pd.__hybrid.container.children[1].style.fontFamily, undefined);
    ok('span 未被隐藏', pd.__hybrid.container.children.slice(1).every(s => s.style.visibility === undefined));
    ok('不写渲染守卫（旧路径独占）',
        pd.pdf_render_css_width === undefined && pd.pdf_render_dpr === undefined);

    const container = pd.__hybrid.container;
    const countBefore = layerCount;
    ok('幂等：重复 render 不再建层', (await pipe.render(0, pd)) === false);
    ok('重复 render 复用同一容器', pd.__hybrid.container === container);
    eq('重复 render 未新建 TextLayer', layerCount, countBefore);
}

{
    // 尺寸/旋转变化：重建选择层以对齐坐标
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps } = makeDeps();
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    const first = pd.__hybrid.container;
    el.style.width = 900;
    ok('尺寸变化后交回旧路径', (await pipe.render(0, pd)) === false);
    ok('尺寸变化重建选择层', pd.__hybrid.container !== first);
    ok('旧容器已移除', first.parentNode === null);
}

/* ══════════ 2. 关闭开关 / 生命周期 ══════════ */
console.log('\n=== 2. 关闭开关 / 生命周期 ===');
{
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps } = makeDeps();
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    ok('开关开启时有选择层', !!pd.__hybrid);
    deps.enabled = () => false;
    ok('关闭开关后交回旧路径', (await pipe.render(0, pd)) === false);
    ok('关闭开关后拆除选择层', !pd.__hybrid && !el.children.some(c => c.className === 'doc-reader-hybrid-text'));
}

{
    // 旧模式（开关默认关闭）：管线全程不碰旧路径的任何字段 / DOM
    const el = makeEl('div');
    el.style.width = 800;
    const pd = {
        page_element: el, render_mode: 'pdfjs',
        pdf_render_css_width: 800, pdf_render_dpr: 2,
        pdf_canvas: makeEl('canvas'),
    };
    const { deps, state } = makeDeps({ enabled: () => false });
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);
    ok('旧模式 render 交回 false', (await pipe.render(0, pd)) === false);
    ok('旧模式不建 DOM', el.children.length === 0);
    eq('旧模式不申请 canvas', state.canvasAcquired, 0);
    eq('旧模式不写 css_width', pd.pdf_render_css_width, 800);
    eq('旧模式不写 dpr', pd.pdf_render_dpr, 2);
    pipe.on_hidden(pd);
    pipe.close();
    eq('旧模式 on_hidden/close 不动旧字段', pd.pdf_render_css_width, 800);
    ok('旧模式不产生 hybrid 状态', !pd.__hybrid);
}

{
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps } = makeDeps();
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    pipe.release(pd);
    ok('release 拆层并递增代次', !pd.__hybrid && pd.__hybrid_gen === 1);
    deps.pages = () => [pd];
    await pipe.render(0, pd);
    pipe.close();
    ok('close 拆掉全部选择层', !pd.__hybrid);
}

{
    // 手势占位仍完全交给旧路径
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps } = makeDeps();
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);
    ok('占位渲染不建层', (await pipe.render(0, pd, { is_placeholder: true })) === false && !pd.__hybrid);
    ok('离屏预渲染不建层', (await pipe.render(0, pd, { is_prerender: true })) === false && !pd.__hybrid);
    deps.paused = () => true;
    ok('手势暂停不建层', (await pipe.render(0, pd)) === false && !pd.__hybrid);
}

{
    // 离开视口立即拆层：滚动过的页不把 span 永远留在 DOM
    const el = makeEl('div');
    el.style.width = 800;
    const pd = { page_element: el, render_mode: 'pdfjs' };
    const { deps } = makeDeps();
    deps.get_pdf_page = () => makePage();
    const pipe = create_hybrid_pipeline(deps);
    await pipe.render(0, pd);
    ok('可见时有层', !!pd.__hybrid);
    pipe.on_hidden(pd);
    ok('隐藏后拆层', !pd.__hybrid && !el.children.some(c => c.className === 'doc-reader-hybrid-text'));
}

/* ══════════ 3. 隔离边界（静态） ══════════ */
console.log('\n=== 3. 隔离边界 ===');
{
    const reader = strip(read_reader_source());
    const pipeline = strip(read('src/modules/pdf/hybrid/pipeline.js'));
    const ENTRY = '_hybrid?.render(page_index, page_data, {';
    eq('document_reader.js 中 hybrid 总入口出现 1 次', (reader.split(ENTRY).length - 1), 1);
    const methodStart = reader.indexOf('async _render_pdf_page_direct(');
    const method = reader.slice(methodStart, reader.indexOf('\n    async ', methodStart + 10));
    ok('总入口在手势暂停之前（仅看渲染方法体）',
        method.indexOf(ENTRY) >= 0 && method.indexOf(ENTRY) < method.indexOf('_dr_renders_paused()'));
    ok('管线恒返回 false（视觉不接管）',
        /return false; \/\/ ← 视觉完全交给旧栅格路径/.test(read('src/modules/pdf/hybrid/pipeline.js')));
    ok('离屏预渲染不建文字层',
        /if \(flags\.is_prerender\) return false;/.test(pipeline));
    ok('span 上限收紧到 4000', /const MAX_TEXT_DIVS = 4000;/.test(pipeline));
    ok('页面隐藏即拆层',
        /on_hidden\(page_data\) \{ this\.release\(page_data\); \}/.test(pipeline) &&
        /_hybrid\?\.on_hidden\(page_data\)/.test(reader));
    ok('管线不 import pdf.js', !/^import .*pdf\.min/.test(read('src/modules/pdf/hybrid/pipeline.js')));
    ok('管线不抑制文字', !/suppress_text_on_ctx/.test(pipeline));
    ok('管线不写渲染守卫', !/pdf_render_css_width/.test(pipeline));
    ok('卸载页调用一行 release', /_hybrid\?\.release\(page_data\)/.test(reader));
    ok('关闭文档调用一行 close', /_hybrid\?\.close\(\)/.test(reader));
    eq('全局开关在旧 reader 里只出现在 deps 闭包一处',
        (reader.match(/__experimentalTextLayer/g) || []).length, 1);
    ok('池化画布取用时复原成老画布身份',
        /c\.className = 'doc-reader-pdf-canvas';\s*\n\s*c\.style\.background = '';/.test(reader));
    const closeStart = reader.indexOf('async close(force = false) {');
    const closeBody = reader.slice(closeStart, reader.indexOf('\n    async ', closeStart + 10));
    ok('关文档先 close 再清池',
        closeBody.indexOf('this._hybrid?.close()') >= 0 &&
        closeBody.indexOf('this._hybrid?.close()') < closeBody.indexOf('this._display_canvas_pool = []'));
}

/* ══════════ 4. 设置接线 / CSS / i18n ══════════ */
console.log('\n=== 4. 设置接线 / CSS / i18n ===');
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
    // 已去掉「实验性」徽章：功能本身还在，但标签不再标注。
    const tlItemAt = panel.indexOf('id="experimentalTextLayerItem"');
    const tlItem = tlItemAt >= 0 ? panel.slice(tlItemAt, tlItemAt + 600) : '';
    ok('标签不再标注实验性', tlItem.length > 0 && !tlItem.includes('sp-exp-badge'));
    const sjs = strip(read('src/modules/settings/settings.js'));
    ok('回显用 === true', /experimentalTextLayerToggle\.checked\s*=\s*settings\.experimentalTextLayer\s*===\s*true/.test(sjs));
    ok('保存同一 key', /settings_save_all_local\(\{\s*experimentalTextLayer:\s*experimentalTextLayerToggle\.checked\s*\}\)/.test(sjs));

    const css = strip(read('src/styles.css'));
    for (const key of ['--total-scale-factor', '--font-height', '--scale-x', '--rotate', '--min-font-size']) {
        ok(`CSS 契约 ${key}`, css.includes(key));
    }
    ok('选择层 span 透明（避免与栅格文字重影）',
        /\.doc-reader-hybrid-text span[\s\S]{0,260}?color:\s*transparent/.test(css));
    ok('选择层指针穿透', /\.doc-reader-hybrid-text\s*\{[\s\S]{0,600}?pointer-events:\s*none/.test(css));
    ok('不再隐藏老画布（视觉由它提供）', !/hybrid-active[\s\S]{0,200}?visibility:\s*hidden/.test(css));
    ok('选择层文本可选中', !/\.doc-reader-hybrid-text span[\s\S]{0,260}?user-select:\s*none/.test(css));

    const locales = fs.readdirSync('src/locales').filter(f => f.endsWith('.json'));
    eq('9 种语言', locales.length, 9);
    for (const f of locales) {
        const j = JSON.parse(read('src/locales/' + f));
        ok(`${f} 标签与提示齐全`,
            typeof j.settings?.experimentalTextLayer === 'string' &&
            typeof j.settings?.experimentalTextLayerHint === 'string' &&
            j.settings.experimentalTextLayer.length > 0 &&
            j.settings.experimentalTextLayerHint.length > 0);
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
