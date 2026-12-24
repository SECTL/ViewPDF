/**
 * open-perf-wiring.mjs —— 打开链路性能改动的接线守卫
 *
 * 守护三件事（都由实测数字驱动，见 dev-tools/perf/README.md）：
 *   A2 渲染线程预热：ensure_document 在 open() 起点 fire-and-forget 启动，
 *      不 await —— 否则它又变成首帧前的串行等待
 *   A4/S3 panelSettle：面板只做 transform 动画（不改变布局宽度），
*      等待从定值 400 → 120 → S3 的「连续两帧 clientWidth 相同」（≈1 帧），
*      只在宽度真的读不到的极端场面落到 900ms 上限
 *   缓存 id 锁定：URL 路径的 md5 后台回填，批注缓存 id 不能在会话中途漂移
 *
 * 纯源码守卫：这几条都是「调用是否带 await / 常量是多少 / id 是否锁定」的问题，
 * 文本断言足够；变异文件证明每条都能被对应改动触发。
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const DR = read_reader_source().replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const ok = (label, cond) => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label); }
};

/** 花括号配平切方法体（仓库惯用）：缩进匹配 + 计数，不受方法内部 `}` 影响 */
function extractMethod(src, signature) {
    const lines = src.split('\n');
    const re = new RegExp('^    ' + signature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    let depth = 0, start = -1, end = -1;
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法: ' + signature);
    return lines.slice(start, end + 1).join('\n');
}

const openBody = extractMethod(DR, 'async open(folder_index, page_index = 0) {');
const settleBody = extractMethod(DR, '_wait_panel_settled(panel) {');
const cacheIdBody = extractMethod(DR, '_get_annotations_cache_id() {');

ok('open() 里存在渲染线程预热', /_ensure_render_host\(\)/.test(openBody));
ok('预热 fire-and-forget：ensure_document 不带 await',
    /\.then\(\(host\) => \{[\s\S]{0,200}?host\.ensure_document\(folder\.pdfDoc\)\.catch\(/.test(openBody)
    && !/await\s+host\.ensure_document/.test(openBody));
ok('预热失败静默回退（不阻断 open）',
    /host\.ensure_document\(folder\.pdfDoc\)\.catch\(\(\) => \{\}\);[\s\S]{0,80}?\.catch\(\(\) => \{\}\)/.test(openBody));
ok('预热在加载层显示之前（与 DOM 构建并行）',
    openBody.indexOf('ensure_document') < openBody.indexOf('_show_reader_loading'));

// S3：兜底不再是定值 120ms，而是「连续两帧 clientWidth 相同」——transform 不改变
// 布局宽度，第一帧即可读到终态宽度；定值兜底只是把一个已稳定的事实再等 120ms。
// 900ms 是「宽度永远读不到」的极端上限，平时根本走不到。
ok('panelSettle 用连续两帧宽度判定稳定（不是定值 120ms）',
    /let last_w = -1;/.test(settleBody)
    && /const probe = \(\) => \{/.test(settleBody)
    && /const w = panel\.clientWidth;/.test(settleBody)
    && /if \(w > 0 && w === last_w\) \{ finish\(\); return; \}/.test(settleBody)
    && !/setTimeout\(finish, 120\)/.test(settleBody));
ok('panelSettle 仍有极端场面上限（宽度读不到时不会挂死首屏）',
    /setTimeout\(finish, 900\)/.test(settleBody));
ok('width 探针用 rAF 逐帧推进（读完一帧再读下一帧）',
    /last_w = w;\s*\n\s*this\._panel_settle_raf = requestAnimationFrame\(probe\);/.test(settleBody));
ok('finish 取消在途 rAF（否则 probe 在 settle 后继续排队）',
    /cancelAnimationFrame\(this\._panel_settle_raf\)/.test(settleBody));
ok('注释说明 transform 不改变布局宽度（防止有人改回等动画）',
    /transform \*\*不改变布局宽度\*\*/.test(DR));
ok('panelSettle 仍监听 transitionend（布局动画回来时仍生效）',
    /addEventListener\('transitionend'/.test(settleBody));

ok('批注缓存 id 在会话内锁定（早返回守卫存在）',
    /if \(folder\._annotations_cache_id\) return folder\._annotations_cache_id;/.test(cacheIdBody));
ok('缓存 id 锁定发生在 md5 之前判定',
    cacheIdBody.indexOf('_annotations_cache_id') < cacheIdBody.indexOf('fileMd5'));

// ===== 页尺寸后台回填：跑完一次就清标记，重开 / 切标签不再重跑 =====
// 实测口径：41 页文档，首次回填 40 次 measure + 5 帧 rAF；若不清 _pages_estimated，
// 每次 open()（切标签、关闭再打开都会走）都再付同样的 40 次 worker 往返。
// 低内存档没有预取车道时 measure 排在显示车道，会与可见页渲染抢槽位，故这是纯浪费。
function extractBody(signature) {
    const lines = DR.split('\n');
    const re = new RegExp('^    ' + signature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    let depth = 0, start = -1, end = -1;
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法: ' + signature);
    return lines.slice(start + 1, end).join('\n');
}

const streamBody = extractBody('async _stream_remaining_page_dims() {');

function make_stream_env({ pageCount = 41, nullAt = -1, failAll = false } = {}) {
    const calls = { measure: 0, resize: 0, layout: 0, apply: 0, raf: 0 };
    const folder = { _pages_estimated: true, pages: [], pdfDoc: {} };
    const pages_list = [];
    for (let i = 0; i < pageCount; i++) {
        folder.pages.push({ width: 600, height: 800 });
        pages_list.push({ page_width: 600, page_height: 800 });
    }
    const host = {
        ensure_document: async () => true,
        measure: async (n) => {
            calls.measure++;
            if (failAll) throw new Error('measure boom');
            if (n === nullAt) return null;
            return { width: 600, height: 800 };
        },
    };
    const self = {
        is_open: true,
        page_manager: { pages_list },
        _active_folder: folder,
        active_page_index: 0,
        _ensure_render_host: async () => host,
        _resize_page_layout: () => { calls.resize++; },
        _get_page_base_width: () => 800,
        _dom_virtualize: () => true,
        _compute_page_layout: () => { calls.layout++; },
        _apply_page_positions: () => { calls.apply++; },
    };
    const requestAnimationFrame = (cb) => { calls.raf++; cb(); return 1; };
    const method = new Function('requestAnimationFrame',
        'return async function () {' + streamBody + '};')(requestAnimationFrame);
    // 与 open() 的调用点同构：只有 folder._pages_estimated 为真才跑回填。
    const openAttempt = async () => {
        if (folder._pages_estimated) await method.call(self);
    };
    return { calls, folder, openAttempt };
}

{
    const env = make_stream_env({ pageCount: 41 });
    await env.openAttempt();
    ok('首次回填测量全部剩余页（41 页 → 40 次 measure）  got=' + env.calls.measure,
        env.calls.measure === 40);
    ok('回填完成后清除估算标记', env.folder._pages_estimated === false);
    const before = env.calls.measure;
    await env.openAttempt();
    ok('再次打开同一文档零测量（标记已清）  got=' + (env.calls.measure - before),
        env.calls.measure - before === 0);
}

{
    // 整轮失败（results=null）：提前返回，标记必须保留。
    const env = make_stream_env({ pageCount: 41, failAll: true });
    await env.openAttempt();
    ok('measure 整体失败时标记保留（下次重试）', env.folder._pages_estimated === true);
}

{
    // 单页 measure 返回空：循环跑完但 complete=false，标记不得清除。
    const env = make_stream_env({ pageCount: 41, nullAt: 5 });
    await env.openAttempt();
    ok('单页 measure 返回空时标记保留（仍有估算页）', env.folder._pages_estimated === true);
    const before = env.calls.measure;
    await env.openAttempt();
    ok('仍有估算页时下次打开继续回填  got=' + (env.calls.measure - before),
        env.calls.measure - before === 40);
}

// ===== Word 导入：原生路径只取 MD5，不搬整份字节 =====
// 原生转换命令按路径自己读文件，前端只需要 MD5。旧写法走 main_load_pdf_bytes：
// file_read_with_hash 把整份 Word 文件经 IPC 搬进前端，随后 nativeRead 分支又把
// 它整个丢掉。main_read_word_source 把「只取哈希」和「回退才取字节」收在一处。
const MAIN = fs.readFileSync('src/main.js', 'utf8');
function extractTopLevelFn(src, signature) {
    const start = src.indexOf(signature);
    if (start < 0) throw new Error('找不到函数: ' + signature);
    let depth = 0, end = -1;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) throw new Error('函数体未闭合: ' + signature);
    return src.slice(start, end + 1);
}
const wordReadBody = extractTopLevelFn(MAIN, 'async function main_read_word_source(filePath) {');
const eq = (label, got, want) => ok(
    label + `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));

function run_word_read({ tauri, invoke, load }) {
    const calls = [];
    const window = tauri ? { __TAURI__: { core: { invoke: (...a) => { calls.push(a); return invoke(...a); } } } } : {};
    let loads = 0;
    const load_fn = async (...a) => { loads++; return load(...a); };
    const fn = new Function('window', 'main_load_pdf_bytes', 'console',
        wordReadBody + '\nreturn main_read_word_source;')(
        window, load_fn, { warn() {} });
    return { fn, calls: () => calls, loads: () => loads };
}

{
    const MD5 = '0123456789abcdef0123456789abcdef';
    // 1. 原生路径：只发一次 file_hash_compute，不读整份文件
    {
        const sentinel = Uint8Array.of(0xEE);   // 回退路径若被走到，会把这个当字节返回
        const h = run_word_read({
            tauri: true,
            invoke: (cmd) => (cmd === 'file_hash_compute' ? MD5 : Promise.reject(new Error('unexpected ' + cmd))),
            load: async () => ({ bytes: sentinel, md5: MD5, native: true }),
        });
        const r = await h.fn('a.docx');
        ok('Word 原生路径返回 md5 且不带字节',
            r.md5 === MD5 && r.bytes !== sentinel && r.nativeRead === true);
        eq('Word 原生路径只发一次哈希 IPC', h.calls().length, 1);
        eq('Word 原生路径调用 file_hash_compute', h.calls()[0][0], 'file_hash_compute');
        eq('Word 原生路径不发 file_read_with_hash', h.calls().some(c => c[0] === 'file_read_with_hash'), false);
        eq('Word 原生路径不读整份字节', h.loads(), 0);
    }
    // 2. 哈希失败：回退原来的字节读取（旧转换命令需要字节）
    {
        const bytes = Uint8Array.of(1, 2, 3);
        const h = run_word_read({
            tauri: true,
            invoke: () => { throw new Error('hash boom'); },
            load: async () => ({ bytes, md5: MD5, native: false }),
        });
        const r = await h.fn('a.docx');
        ok('哈希失败回退字节读取', r.bytes === bytes && r.md5 === MD5 && r.nativeRead === false);
        eq('哈希失败只回退一次', h.loads(), 1);
    }
    // 3. 哈希返回非法值：同样回退，不能把垃圾当 md5
    {
        const bytes = Uint8Array.of(9);
        const h = run_word_read({
            tauri: true,
            invoke: () => 'not-a-hash',
            load: async () => ({ bytes, md5: MD5, native: true }),
        });
        const r = await h.fn('a.docx');
        ok('非法哈希值回退字节读取', r.bytes === bytes && r.md5 === MD5);
    }
    // 4. 非 Tauri 环境：直接走回退
    {
        const bytes = Uint8Array.of(7);
        const h = run_word_read({
            tauri: false,
            invoke: () => { throw new Error('no invoke'); },
            load: async () => ({ bytes, md5: MD5, native: false }),
        });
        const r = await h.fn('a.docx');
        ok('非 Tauri 环境走回退', r.bytes === bytes && r.md5 === MD5);
    }
    // 5. 接线：Word 分支必须用这个入口，helper 之外只剩来源 helper 一处整份读取
    ok('Word 分支使用 main_read_word_source',
        /const source = await main_read_word_source\(filePath\);/.test(MAIN));
    const outsideWordHelper = MAIN.replace(wordReadBody, '');
    eq('Word 分支之外只剩 main_get_pdf_source 一处 await main_load_pdf_bytes',
        (outsideWordHelper.match(/await main_load_pdf_bytes\(/g) || []).length, 1);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;