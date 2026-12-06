/**
 * file-open-dedup.mjs —— 打开前路径去重的执行型守卫
 *
 * 真机 bug：改成路径去重后，main_check_file_open_path 把调用方刚 push 的
 * is_loading 占位标签认成「已打开」，切过去后直接 return ——
 * 用户看到「点开文档，立刻回主页」。
 *
 * 从真实源码切出 main_check_file_open_path 执行，覆盖：
 *   - 占位标签（is_loading）不算已打开
 *   - _loadingPaths 自己刚加的标记不算已打开
 *   - 已完成加载的同路径标签才算，且会切到那一个
 *   - autoOpen 分支必须在创建占位之前去重（源码顺序守卫）
 */
import fs from 'node:fs';

const MAIN = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};

function extract(name) {
    const lines = MAIN.split('\n');
    const re = new RegExp('^\\s*' + name + '\\s*\\(');
    let depth = 0, start = -1, end = -1;
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到 ' + name);
    return lines.slice(start + 1, end).join('\n');
}

const body = extract('function main_check_file_open_path');
function makeChecker(fileList, loadingPaths = null) {
    let switched = null;
    const state = { fileList, _loadingPaths: loadingPaths };
    const fn = new Function('state', 'main_switch_to_tab',
        'return function main_check_file_open_path(filePath) {\n' + body + '\n};')(
        state, (idx) => { switched = idx; });
    return { fn, get switched() { return switched; }, state };
}

const PATH = 'C:/docs/book.pdf';

{
    const c = makeChecker([{ filePath: PATH, is_loading: true }], new Set([PATH]));
    ok('刚创建的 is_loading 占位不算已打开', c.fn(PATH) === false);
    ok('没有误切标签', c.switched === null);
}
{
    const c = makeChecker([{ filePath: PATH, is_loading: true }]);
    ok('_loadingPaths 不在源码里当去重依据（无关标记不返回 true）', c.fn(PATH) === false);
}
{
    const c = makeChecker([{ filePath: PATH, is_loading: false, name: 'book' }]);
    ok('已加载的同路径才算已打开', c.fn(PATH) === true);
    ok('切到正确的那个标签', c.switched === 0);
}
{
    const c = makeChecker([{ filePath: 'other.pdf', is_loading: false },
        { filePath: PATH, is_loading: true },
        { filePath: PATH, is_loading: false, name: 'book' }]);
    ok('混合列表里跳过占位、命中已加载的那一个', c.fn(PATH) === true && c.switched === 2);
}

// 源码顺序守卫：去重必须在 _loadingPaths.add 之前
const openBody = (() => {
    const lines = MAIN.split('\n');
    const i = lines.findIndex(l => /async function main_load_pdf_from_path/.test(l));
    let depth = 0;
    for (let j = i; j < lines.length; j++) {
        for (const c of lines[j]) { if (c === '{') depth++; else if (c === '}') depth--; }
        if (depth === 0 && j > i) return lines.slice(i, j + 1).join('\n');
    }
    return '';
})();
const dedupAt = openBody.indexOf('if (main_check_file_open_path(filePath)) return;');
const loadingAddAt = openBody.indexOf('state._loadingPaths.add(filePath);');
ok('autoOpen 的去重发生在创建占位/标记 loading 之前',
    dedupAt >= 0 && loadingAddAt > dedupAt, `dedup=${dedupAt} loadingAdd=${loadingAddAt}`);
ok('去重条件跳过 is_loading', /!f\.is_loading && f\.filePath === filePath/.test(body));

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;
