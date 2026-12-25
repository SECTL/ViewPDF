/**
 * pdf-open-source-lifetime.mjs —— 「PDF 文件打开异常」回归（执行型）
 *
 * 2026-12-07 真机问题：点开 PDF 永远弹「导入失败」。根因在 main_load_pdf_from_path：
 * main_get_pdf_source 返回的 source 在 main_attach_pdf_source 之后被置 null 释放大字节
 * 引用，但 folder 的 _pdfSize 仍在读 pdfSource.size → TypeError → 落入 catch 变成弹窗。
 * 这是控制流错误，任何静态正则都看不见（源码里 `pdfSource.size` 确实存在），
 * 所以必须把真实函数切出来配 mock 执行。
 *
 * 同时守住 LRU 后台重载：复用 folder.pdfUrl 时必须把 chunkSize 一起带上，
 * 否则 main_attach_pdf_source 不会挂 _vpRangeChunk，渲染 worker 退回 64KB 兜底。
 *
 * 用法：node tests/pdf-open-source-lifetime.mjs
 */
import fs from 'node:fs';

const MAIN = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};

/** 花括号配平切函数体（仓库惯用） */
function extract(src, signature) {
    const lines = src.split('\n');
    const re = new RegExp('^\\s*' + signature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    let depth = 0, start = -1, end = -1;
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到: ' + signature);
    return lines.slice(start + 1, end).join('\n');
}

const chunkBody = MAIN.match(/function pdfjs_range_chunk\(size\) \{[\s\S]*?\n\}/)[0];
const pdfjs_range_chunk = new Function('PDFJS_RANGE_CHUNK', 'return ' + chunkBody + ';')(4 * 1024 * 1024);
const attachBody = extract(MAIN, 'function main_attach_pdf_source(pdfDoc, source) {');
// 新实现读 window.__systemFontFallback（系统字体补全标志），测试桩注入一个 window。
const attach = new Function('main_attach_worker_source', 'window',
    'return function (pdfDoc, source) {' + attachBody + '};')(() => {}, { __systemFontFallback: false });

function makeEnv() {
    const calls = { dialogs: [], finished: [], gets: [] };
    const state = { fileList: [], loadingPdfMd5: new Set(), _loadingPaths: new Set() };
    const doc = { numPages: 2, destroy() { calls.destroyed = true; } };
    const env = {
        calls, state, doc,
        currentSourceId: null,
        main_save_current_source_data() {},
        console: { log() {}, warn() {}, error(...a) { calls.consoleErrors = (calls.consoleErrors || []).concat(String(a[0])); } },
        main_check_file_open_path: () => false,
        main_reveal_reader_view() {}, main_update_tabs() {}, main_update_ui_state() {},
        main_switch_to_tab() {},
        DocLoader: { show_loading_overlay() {}, hide_loading_overlay() {} },
        main_cancel_import_view() {},
        main_show_error_dialog: (t, d) => calls.dialogs.push([t, d]),
        // 打开失败收口：catch 里现在统一走它（密码取消/次数用尽给准确提示）。
        // 注入成「记一条 dialog」的假实现，别让执行型 harness 在变异触发的
        // catch 分支里因 ReferenceError 直接崩掉——那样守卫根本跑不到。
        main_report_open_error: (t, d) => calls.dialogs.push([t, d]),
        // 流登记归还是失败路径上的新依赖：不注入的话，变异触发的 catch 分支
        // 会因 ReferenceError 直接崩掉，守卫根本跑不到（与 main_report_open_error 同理）。
        main_release_pdf_stream() {},
        is_password_error: () => false,
        main_update_loading_progress() {},
        window: {
            i18n: { format_translate: k => k },
            __TAURI__: { core: { invoke: async () => { throw new Error('unused'); } } },
            main_add_recent_file() {}
        },
        main_wait_pdfjs: async () => true,
        main_get_pdf_source: async () => { throw new Error('not configured'); },
        pdfjsLib: { getDocument: (opts) => {
            calls.gets.push(opts);
            return { promise: Promise.resolve(doc) };
        } },
        pdfjs_range_chunk,
        pdfjs_verbosity: () => 0,
        PDFJS_ASSETS_BASE: '',
        get_pdf_page_info: async () => ({ width: 100, height: 200 }),
        sourceIdCounters: { doc: 0 },
        main_finish_import_view: (idx, folder, autoOpen) => calls.finished.push({ idx, folder, autoOpen }),
        main_load_pdf_bytes: async () => { throw new Error('unused'); },
        // 身份接线：本测试关心 source 生命周期与分片口径，身份用最小桩
        //（真实现由 doc-cache-id.mjs 执行覆盖）。
        main_identity_lookup: () => null,
        main_apply_document_md5: () => true,
        main_note_folder_fingerprint() {},
        _WORD_MAX_BYTES: 50 * 1024 * 1024,
    };
    return env;
}

/* ══════════ 1. 首次打开 PDF：source 被释放后 folder 仍拿得到 size ══════════ */
{
    const env = makeEnv();
    const size = 40 * 1024 * 1024;
    const chunkSize = pdfjs_range_chunk(size);
    const source = {
        url: 'http://127.0.0.1:49152/abcdef0123456789/document.pdf',
        size, chunkSize, hashPromise: Promise.resolve(null)
    };
    env.main_get_pdf_source = async () => source;

    const body = extract(MAIN, 'async function main_load_pdf_from_path(filePath, autoOpen = false) {');
    const names = Object.keys(env).concat(['main_attach_pdf_source']);
    const vals = names.map(n => n === 'main_attach_pdf_source' ? attach : env[n]);
    const fn = new Function(...names,
        'return async function main_load_pdf_from_path(filePath, autoOpen = false) {' + body + '};')(...vals);
    await fn('/tmp/sample.pdf', false);

    ok('正常 PDF 打开不弹「导入失败」', env.calls.dialogs.length === 0,
        JSON.stringify(env.calls.dialogs) + ' errors=' + JSON.stringify(env.calls.consoleErrors));
    ok('首屏打开走到 main_finish_import_view', env.calls.finished.length === 1);
    if (env.calls.finished.length === 1) {
        const folder = env.calls.finished[0].folder;
        ok('folder._pdfSize 等于文件总长（source 置 null 后没有二次解引用）',
            folder._pdfSize === size, 'got=' + folder._pdfSize);
        ok('folder.pdfUrl 与 source.url 一致', folder.pdfUrl === source.url);
    }
    ok('首屏打开的 pdfDoc 带 _vpRangeChunk（worker 与主线程分片同口径）',
        env.doc._vpRangeChunk === chunkSize, 'got=' + env.doc._vpRangeChunk);
    ok('getDocument 用 URL + disableStream + 计算出的 rangeChunkSize（主线程全量）',
        env.calls.gets.length === 1 && env.calls.gets[0].url === source.url
        && env.calls.gets[0].disableStream === true
        && env.calls.gets[0].rangeChunkSize === chunkSize
        && env.calls.gets[0].disableAutoFetch === false);
}

/* ══════════ 2. LRU 后台重载：复用 URL 时 chunkSize 必须一起带上 ══════════ */
{
    const env = makeEnv();
    const size = 40 * 1024 * 1024;
    const chunkSize = pdfjs_range_chunk(size);
    const body = extract(MAIN, 'async function main_ensure_folder_doc(folder) {');
    const names = Object.keys(env).concat(['main_attach_pdf_source']);
    const vals = names.map(n => n === 'main_attach_pdf_source' ? attach : env[n]);
    const fn = new Function(...names,
        'return async function main_ensure_folder_doc(folder) {' + body + '};')(...vals);
    const folder = { name: 'sample', pdfUrl: 'http://127.0.0.1:49152/abcdef0123456789/document.pdf',
        reloadPath: '/tmp/sample.pdf', _pdfSize: size, pdfDoc: null };
    const result = await fn(folder);

    ok('后台文档重载成功', result === true && folder.pdfDoc === env.doc);
    ok('重载不再打 file_stream_start（复用 folder.pdfUrl）', env.calls.gets.length === 1);
    ok('重载 pdfDoc 也带 _vpRangeChunk，worker 不退回 64KB',
        env.doc._vpRangeChunk === chunkSize, 'got=' + env.doc._vpRangeChunk + ' want=' + chunkSize);
    ok('重载 getDocument 分片大小与首次打开同口径',
        env.calls.gets[0]?.rangeChunkSize === chunkSize);
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exitCode = 1;
