// 断言 sidebar-page-follow.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/sidebar-page-follow.mjs';
const SRC = 'src/modules/pdf/document_reader.js';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spf-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: '_update_page_indicator 不再同步侧边栏（翻页后永久停在第一页）',
        expect: '_update_page_indicator 汇入侧边栏同步',
        from: '        this._sync_page_sidebar();\n        // 当前页变了：后台预取窗口跟着移动（侧边栏没打开时预热缩略图）\n        this._schedule_sidebar_thumb_prefetch();\n        // 翻页/滚动改变当前页 → 防抖保存阅读位置',
        to: '        // 翻页/滚动改变当前页 → 防抖保存阅读位置',
    },
    {
        label: '打开时不再重置同步页码（重开侧边栏不滚到当前页）',
        expect: '打开时强制同步一次',
        from: '        this._sidebar_last_synced_page = undefined;\n        if (use_virtual_sidebar) {',
        to: '        if (use_virtual_sidebar) {',
    },
    {
        label: '打开时不再同步一次',
        expect: '打开时强制同步一次',
        from: '        this._sync_page_sidebar();\n\n        // ── 双标签页切换 ──',
        to: '\n        // ── 双标签页切换 ──',
    },
    {
        label: '非虚拟化路径绕过条目缓存入口（每次开侧边栏重建 DOM）',
        expect: '虚拟与非虚拟两条建项路径都走条目缓存入口',
        from: '                const item = this._sidebar_acquire_item(pages, i);\n                content.appendChild(item);',
        to: '                const item = this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index);\n                content.appendChild(item);',
    },
    {
        label: '条目入口不传实时页码（快照打开那一刻）',
        expect: '_sidebar_acquire_item 内部传实时页码',
        from: 'item = this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index);',
        to: 'item = this._create_page_sidebar_item(pages[i], i, -1);',
    },
    {
        label: '复用条目不刷新 active（页码变了高亮留在旧页）',
        expect: '条目复用时刷新 active（页码可能已变）',
        from: "            item.classList.toggle('active', active);",
        to: "            item.classList.toggle('active', false);",
    },
    {
        label: '观察者每次滚动重建（老的高频分配）',
        expect: '观察者只建一次（滚动重绘不再反复 new IntersectionObserver）',
        from: 'if (!this._thumbnail_observer || this._thumbnail_observer_root !== content) {',
        to: 'if (true) {',
    },
    {
        label: '旋转不作废条目缓存（缩略图停在旧朝向）',
        expect: '旋转作废旧缩略图与条目缓存',
        from: '        this._sidebar_item_cache.clear();',
        to: '        // MUT: 条目缓存不作废',
    },
    {
        label: '标题不跟随当前页',
        expect: '标题跟随当前页',
        from: '        if (title) title.textContent = `页面 (${idx + 1}/${total})`;',
        to: '        if (title && false) title.textContent = `页面 (${idx + 1}/${total})`;',
    },
    {
        label: '高亮类不随页码移动',
        expect: '第 3 页高亮',
        from: "            item.classList.toggle('active', on);",
        to: "            item.classList.toggle('active', false);",
    },
    {
        label: '同页码重复同步仍反复写 scrollTop',
        expect: '重复同步不再写 scrollTop',
        from: '        if (this._sidebar_last_synced_page === idx) return;',
        to: '        if (false) return;',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    fs.writeFileSync(dst, mutated, 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
