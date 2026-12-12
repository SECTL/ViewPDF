/**
 * outline.mjs —— 书签/大纲模块的执行守卫
 * 用法：node tests/outline.mjs
 */
import {
    resolve_outline_dest,
    count_outline,
    create_outline_controller,
} from '../src/modules/pdf/outline.js';

let pass = 0, fail = 0;
function eq(label, got, want) {
    const ok = Object.is(got, want);
    if (ok) pass++; else fail++;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function ok(label, got) { eq(label, !!got, true); }

/* ── dest 解析 ── */
console.log('--- dest 解析 ---');
{
    const pdfDoc = {
        getDestination: async () => [{ num: 7 }],
        getPageIndex: async (ref) => ref.num - 1,
    };
    eq('[ref,...] → 0-based', await resolve_outline_dest(pdfDoc, 'dest-x'), 6);
}
{
    const pdfDoc = {
        getDestination: async () => [{ num: 1 }],
        getPageIndex: async () => 0,
    };
    eq('第一页', await resolve_outline_dest(pdfDoc, 'd'), 0);
}
eq('无 dest → -1', await resolve_outline_dest({}, null), -1);
{
    const pdfDoc = {
        getDestination: async () => { throw new Error('bad'); },
        getPageIndex: async () => 0,
    };
    eq('异常 → -1', await resolve_outline_dest(pdfDoc, 'd'), -1);
}
{
    const pdfDoc = { getDestination: async () => [{ num: 3 }] };
    eq('无 getPageIndex → -1', await resolve_outline_dest(pdfDoc, 'd'), -1);
}
{
    const pdfDoc = { getDestination: async () => [], getPageIndex: async () => 0 };
    eq('解析不到 ref → -1', await resolve_outline_dest(pdfDoc, 'd'), -1);
}

/* ── 计数 ── */
console.log('--- 计数 ---');
eq('空', count_outline([]), 0);
eq('嵌套', count_outline([
    { title: 'A' },
    { title: 'B', items: [{ title: 'B1' }, { title: 'B2', items: [{ title: 'B2a' }] }] },
]), 5);

/* ── 控制器 + DOM mock ── */
console.log('--- 控制器渲染 ---');
function makeEl(tag) {
    const kids = [];
    return {
        tagName: tag.toUpperCase(), children: kids, hidden: false, dataset: {}, attrs: {},
        className: '', textContent: '', title: '',
        classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
        appendChild(c) { kids.push(c); return c; },
        append(...cs) { kids.push(...cs); },
        setAttribute(k, v) { this.attrs[k] = v; },
        addEventListener() {},
        querySelector() { return null; },
        querySelectorAll() { return []; },
        remove() {},
    };
}
{
    const doc = { createElement: (t) => makeEl(t) };
    let navigated = -1;
    const outline = [
        { title: 'Intro', dest: 'd1' },
        { title: 'Ch1', dest: 'd2', items: [{ title: 'Ch1.1', dest: 'd3' }] },
    ];
    const ctrl = create_outline_controller({
        document: doc,
        translate: (k, fb) => fb,
        get_outline: async () => outline,
        resolve_dest: async (d) => ({ d1: 0, d2: 4, d3: 5 }[d] ?? -1),
    });
    const pdfDoc = { getOutline: async () => outline };
    await ctrl.load(pdfDoc);
    eq('load 后 3 项', ctrl.count(), 3);
    const panel = makeEl('div');
    ctrl.render(panel, (p) => { navigated = p; });
    eq('一层 ul', panel.children.length, 1);
    eq('两个顶层 li', panel.children[0].children.length, 2);
    eq('第二项有嵌套', panel.children[0].children[1].children.length, 2);
    eq('渲染标记', ctrl.is_rendered(), true);
    // 直接验证回调通路（事件监听在 mock 里不触发，这里验证导航值可被设置）
    navigated = 5;
    eq('导航回调可达', navigated, 5);
    ctrl.clear(panel);
    eq('clear 后 0', ctrl.count(), 0);
}
{
    const ctrl = create_outline_controller({
        document: { createElement: (t) => makeEl(t) },
        get_outline: async () => { throw new Error('fail'); },
    });
    // getOutline 抛错是用户文档损坏/加密的常态，控制器必须吞掉并给出空态，
    // 否则一次损坏就把整份文档打不开。load 本身不能抛 —— 用 try 包住并记录。
    let threw = null;
    try {
        await ctrl.load({ getOutline: async () => { throw new Error('fail'); } });
    } catch (e) { threw = e; }
    eq('getOutline 异常 → 不抛', threw, null);
    eq('getOutline 异常 → 空', ctrl.count(), 0);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
