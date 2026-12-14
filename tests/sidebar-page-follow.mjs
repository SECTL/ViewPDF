/**
 * sidebar-page-follow.mjs —— 页面侧边栏跟随当前页的执行型守卫
 *
 * 根因：侧边栏打开时只快照一次 current_index，之后所有翻页路径（滚动、
 * 滚轮、键盘、翻页按钮、跳转、撤销/重做、标签恢复）只更新工具栏文字，
 * 侧边栏的高亮项/标题/滚动位置永久停在打开时那一页（通常是第 1 页）。
 * 虚拟化侧边栏的滚动重绘也复用同一个过期快照，每次都把旧页标成 active。
 *
 * 用法：node tests/sidebar-page-follow.mjs
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const SRC = read_reader_source();
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

// 与文档侧一致的前缀和度量（每项固定 100 只是测试用的均匀分布）
const mkMetrics = (n, h = 100) => ({
    _sidebar_offsets: Array.from({ length: n }, (_, i) => i * h),
    _sidebar_heights: Array(n).fill(h),
});

// 按大括号配平抽出方法体（含嵌套 for / if）
function extractMethod(src, name) {
    const lines = src.split(/\r?\n/);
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

const body = extractMethod(SRC, '_sync_page_sidebar');
const sync = new Function('document', 'return function() {\n' + body + '\n};')(null);
// document 在方法内是全局引用：用 with 注入（new Function 的作用域链不含模块局部变量）
const makeSync = (doc) => new Function('document', 'return function() {\n' + body + '\n};')(doc);

function mkItem(idx, content, itemH = 100) {
    const classes = new Set();
    return {
        dataset: { page: String(idx) },
        classList: {
            toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
            contains(name) { return classes.has(name); },
        },
        getBoundingClientRect() {
            return { top: idx * itemH - content.scrollTop, bottom: idx * itemH + itemH - 10 - content.scrollTop };
        },
        isActive: () => classes.has('active'),
    };
}

function mkDom(indices, itemH = 100) {
    let scrollTop = 0, writes = 0;
    const content = {
        clientHeight: 200,
        get scrollTop() { return scrollTop; },
        set scrollTop(v) { scrollTop = v; writes++; },
        getBoundingClientRect() { return { top: scrollTop, bottom: scrollTop + this.clientHeight }; },
        querySelectorAll: () => indices.map(i => mkItem(i, content, itemH)),
    };
    const title = { textContent: '' };
    const sidebar = {
        querySelector(sel) {
            if (sel === '.dr-page-sidebar-title') return title;
            if (sel === '.dr-page-sidebar-content') return content;
            return null;
        },
    };
    return {
        content, title,
        scrollWrites: () => writes,
        doc: { getElementById: id => (id === 'drPageSidebar' ? sidebar : null) },
        items: indices,
    };
}

/* ══════════ 1. 翻页后高亮/标题/滚动都跟随 ══════════ */
console.log('=== 1. 当前页变化时侧边栏跟随 ===');
{
    const dom = mkDom([0, 1, 2, 3, 4]);
    const r = { page_manager: { current_index: 3, get_page_count: () => 10 }, ...mkMetrics(10) };
    const s = makeSync(dom.doc);
    s.call(r);

    eq('标题跟随当前页', dom.title.textContent, '页面 (4/10)');
    // querySelectorAll 每次返回新对象，用「同步后再次查询」无法判断；
    // 这里直接验证高亮通过 classList.toggle 落在正确的 dataset.page 上（见下文 instrumentation）
    ok('发生了一次滚动把活动项带入视口', dom.scrollWrites() >= 1);
    ok('活动项已滚入视口', dom.content.scrollTop >= 300 - 10 - 200,
        'scrollTop=' + dom.content.scrollTop);
    eq('记住已同步页码', r._sidebar_last_synced_page, 3);
}

/* ══════════ 2. 高亮类确实从旧页移到新页 ══════════ */
console.log('\n=== 2. active 类随页码移动 ===');
{
    const items = [0, 1, 2, 3, 4].map(i => mkItem(i, { scrollTop: 0 }, 100));
    const content = {
        scrollTop: 0, clientHeight: 200,
        getBoundingClientRect() { return { top: 0, bottom: 200 }; },
        querySelectorAll: () => items,
    };
    items.forEach(it => {
        const ir = it.getBoundingClientRect();
        void ir;
    });
    const sidebar = {
        querySelector(sel) {
            return sel === '.dr-page-sidebar-content' ? content : null;
        },
    };
    const r = { page_manager: { current_index: 2, get_page_count: () => 5 }, ...mkMetrics(5) };
    makeSync({ getElementById: () => sidebar }).call(r);
    eq('第 3 页高亮', items.filter(it => it.isActive()).map(it => it.dataset.page).join(','), '2');
    ok('其余页不高亮', items.filter(it => !it.isActive()).length === 4);
}

/* ══════════ 3. 同页码重复调用不反复滚动 ══════════ */
console.log('\n=== 3. 页码未变时不写 scrollTop ===');
{
    const dom = mkDom([0, 1, 2, 3, 4]);
    const r = { page_manager: { current_index: 3, get_page_count: () => 10 }, ...mkMetrics(10) };
    const s = makeSync(dom.doc);
    s.call(r);
    const writes = dom.scrollWrites();
    s.call(r);
    eq('重复同步不再写 scrollTop', dom.scrollWrites(), writes);
}

/* ══════════ 4. 虚拟化：活动项未渲染时按索引定位 ══════════ */
console.log('\n=== 4. 虚拟化侧边栏按索引滚动到活动项 ===');
{
    const dom = mkDom([30, 31, 32]); // 当前页 50 不在已渲染窗口内
    const r = { page_manager: { current_index: 50, get_page_count: () => 200 }, ...mkMetrics(200) };
    makeSync(dom.doc).call(r);
    eq('按索引定位（50*100-100）', dom.content.scrollTop, 4900);
}

/* ══════════ 5. 侧边栏不存在时安全返回 ══════════ */
console.log('\n=== 5. 无侧边栏时安全返回 ===');
{
    const r = { page_manager: { current_index: 1, get_page_count: () => 10 }, ...mkMetrics(10) };
    const s = makeSync({ getElementById: () => null });
    s.call(r);
    ok('没抛错', true);
}

/* ══════════ 6. 源码接线守卫 ══════════ */
console.log('\n=== 6. 源码接线 ===');
{
    const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const src = strip(SRC);
    const indicator = src.slice(src.indexOf('_update_page_indicator() {'), src.indexOf('_show_page_jump_input()'));
    ok('_update_page_indicator 汇入侧边栏同步', indicator.includes('this._sync_page_sidebar();'));

    const build = src.slice(src.indexOf('_toggle_page_sidebar() {'),
        src.indexOf('_create_page_sidebar_item(page, index, current_index) {'));
    ok('打开时强制同步一次',
        build.includes('this._sidebar_last_synced_page = undefined;\n        if (use_virtual_sidebar)') &&
        build.includes('this._sync_page_sidebar();'));

    ok('建项不再用打开时的快照（实时页码进 _sidebar_acquire_item）',
        !src.includes('this._create_page_sidebar_item(page, index, current_index)') &&
        /const item = this\._sidebar_acquire_item\(pages, i\);/.test(src));
    // 建项收敛到单一入口 _sidebar_acquire_item：虚拟与非虚拟两条路径都走它
    const acq_start = src.indexOf('_sidebar_acquire_item(pages, i) {');
    const acquire = src.slice(acq_start, src.indexOf('_sidebar_apply_cached_thumb(item, i) {'));
    ok('_sidebar_acquire_item 内部传实时页码',
        acquire.includes('this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index)'));
    eq('虚拟与非虚拟两条建项路径都走条目缓存入口',
        (src.match(/this\._sidebar_acquire_item\(pages, i\)/g) || []).length, 2);
    ok('条目复用时刷新 active（页码可能已变）',
        acquire.includes("item.classList.toggle('active', active)"));
    ok('观察者只建一次（滚动重绘不再反复 new IntersectionObserver）',
        src.includes('if (!this._thumbnail_observer || this._thumbnail_observer_root !== content)'));
    ok('旋转作废旧缩略图与条目缓存',
        src.includes('_release_sidebar_items();') &&
        src.includes('this._sidebar_item_cache.clear();'));
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
void sync;
