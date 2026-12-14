/**
 * file-properties.mjs —— 「文件属性」入口的执行型守卫
 *
 * 用法：node tests/file-properties.mjs
 *
 * 契约：入口在**每个文件行**上（不在侧边栏、不在阅读器工具栏）。
 * 已打开的文档直接用它的 pdfDoc；未打开的 PDF 临时读一次来源拿 metadata，
 * 关闭弹窗即销毁，不进标签列表；Word 需先打开。
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
function strip(s) {
    return s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}
function extract(src, signature) {
    const at = src.indexOf(signature);
    if (at < 0) throw new Error('找不到 ' + signature);
    const start = src.indexOf('{', at);
    let depth = 0;
    for (let i = start; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start + 1, i); }
    }
    throw new Error('花括号不配对: ' + signature);
}

let pass = 0, fail = 0;
function ok(label, cond) {
    if (cond) pass++; else fail++;
    console.log((cond ? 'PASS  ' : 'FAIL  ') + label);
}
function eq(label, got, want) {
    ok(`${label}  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}

const HTML = read('src/index.html');
const INIT = strip(read('src/init.js'));
const MAIN = read('src/main.js');
const MAIN_STRIP = strip(MAIN);
const INFO = read('src/modules/pdf/doc-info.js');
const READER = read_reader_source();

console.log('--- 源码契约 ---');
ok('入口不在主页侧边栏', !/id="sideDocInfo"/.test(HTML));
ok('init.js 不再有 sideDocInfo', !/sideDocInfo/.test(INIT));
ok('每个文件行都有属性按钮', /btnInfo\.addEventListener\('click'/.test(INIT));
ok('属性按钮调用 main_show_file_info', /window\.main_show_file_info\?\.\(entry\.path\)/.test(INIT));
ok('按钮和其它行内操作并列（star/info/delete 同一容器）',
    /actionsDiv\.appendChild\(btnStar\);[\s\S]{0,80}actionsDiv\.appendChild\(btnInfo\);[\s\S]{0,120}actionsDiv\.appendChild\(btnDelete\);/.test(INIT));
ok('main.js 定义 main_show_file_info', /async function main_show_file_info\(filePath\)/.test(MAIN_STRIP));
ok('main.js 暴露给 init.js', /window\.main_show_file_info = main_show_file_info;/.test(MAIN_STRIP));
ok('已打开的文档复用重载入口', /await main_ensure_folder_doc\(folder\)/.test(MAIN_STRIP));
ok('未打开的文档走来源获取', /const source = await main_get_pdf_source\(filePath\)/.test(MAIN_STRIP));
ok('未打开的文档走统一密码入口', /await main_open_pdf_doc\(source, filePath, 'main'\)/.test(MAIN_STRIP));
ok('关闭时销毁临时文档', /transient\.doc\.destroy\?\.\(\)/.test(MAIN_STRIP));
ok('关闭时清除会话密码', /transient = null;\n\s*main_clear_doc_password\(filePath\);/.test(MAIN_STRIP));
ok('阅读器里没有属性按钮', !/drBtnDocInfo|_show_doc_info/.test(READER));
ok('旧的主页侧边栏函数已删除', !/main_show_doc_info_from_home/.test(MAIN_STRIP + INIT));
ok('对话框支持关闭回调', /current\.onClose\?\.\(\);/.test(INFO));
ok('open() 接收 onClose', /open\(pdfDoc, folder, options = \{\}\)/.test(INFO));

console.log('--- i18n ---');
for (const loc of ['de-DE', 'en-US', 'es-ES', 'fr-FR', 'ja-JP', 'ko-KR', 'ru-RU', 'zh-CN', 'zh-TW']) {
    const j = JSON.parse(read(`src/locales/${loc}.json`));
    ok(`${loc} reader.fileProperties`, typeof j.reader?.fileProperties === 'string' && !!j.reader.fileProperties.trim());
    ok(`${loc} reader.docInfoOpenFirst`, typeof j.reader?.docInfoOpenFirst === 'string' && !!j.reader.docInfoOpenFirst.trim());
}

console.log('--- 执行：main_show_file_info ---');
const FN = extract(MAIN_STRIP, 'async function main_show_file_info(filePath) {');
/**
 * 建一份可执行的 main_show_file_info。o.fileList 提供已打开文档；
 * o.source/o.openDoc 控制「未打开」路径的依赖；返回 { fn, log }。
 */
function mkFn(o = {}) {
    const log = { ensure: [], getSource: [], openDoc: [], dialogs: [], errors: [], cleared: [], destroyed: [] };
    const dep = (v, fallback) => (v !== undefined ? v : fallback);
    const openedDoc = o.openedDoc;
    const source = o.source;
    const fn = new Function(
        'window', 'state', 'main_wait_pdfjs', 'main_get_pdf_source', 'main_open_pdf_doc',
        'main_ensure_folder_doc', 'main_show_error_dialog', 'main_clear_doc_password', 'create_doc_info_dialog',
        'main_resolve_fingerprint', 'main_identity_lookup', 'main_apply_document_md5',
        `return async function (filePath) {${FN}};`
    )(
        {},
        { fileList: o.fileList || [] },
        o.waitReady !== undefined ? o.waitReady : (async () => true),
        o.getSource || (async (p) => { log.getSource.push(p); return source; }),
        o.openDoc || (async () => (s) => { log.openDoc.push(s); return openedDoc; }),
        o.ensure || (async (f) => { log.ensure.push(f); return dep(o.ensureResult, true); }),
        (t, m) => log.errors.push({ t, m }),
        (p) => log.cleared.push(p),
        o.makeDialog || (() => ({
            // 打开后立刻触发 onClose，模拟用户关闭弹窗
            open: async (pdfDoc, folder, options) => {
                log.dialogs.push({ pdfDoc, folder });
                if (options?.onClose) options.onClose();
            }
        })),
        // 身份相关依赖：本测试关心的是「属性弹窗」接线，用最小桩即可
        // （真实现由 doc-cache-id.mjs 执行覆盖）。
        o.resolveFingerprint || (async (s) => (s?.fingerprint || null)),
        o.identityLookup || (() => null),
        o.applyMd5 || (() => true)
    );
    return { fn, log };
}
const run = async (o, p) => { const { fn, log } = mkFn(o); await fn(p); return log; };

// 1. 已打开的文档：直接复用它的 pdfDoc，不重新读文件
{
    const pdfDoc = { numPages: 7 };
    const folder = { filePath: 'C:\\a.pdf', pdfDoc };
    const log = await run({ fileList: [folder] }, 'C:\\a.pdf');
    eq('已打开：复用 ensure_folder_doc', log.ensure.length, 1);
    eq('已打开：不重新读来源', log.getSource.length, 0);
    eq('已打开：弹窗拿到该 pdfDoc', log.dialogs[0]?.pdfDoc === pdfDoc, true);
    eq('已打开：不销毁共享 pdfDoc', log.destroyed.length, 0);
    eq('已打开：不报错', log.errors.length, 0);
}

// 2. 后台重载失败：什么都不开，也不弹错误
{
    const folder = { filePath: 'C:\\a.pdf' };
    const log = await run({ fileList: [folder], ensureResult: false }, 'C:\\a.pdf');
    eq('重载失败：不弹窗', log.dialogs.length, 0);
    eq('重载失败：不报错', log.errors.length, 0);
}

// 3. 未打开的 PDF：读一次来源 → 弹窗 → 关闭销毁 + 清密码
{
    const doc = { numPages: 3, destroy: () => log.destroyed.push(1) };
    const log = {
        getSource: [], openDoc: [], dialogs: [], errors: [], cleared: [], ensure: [], destroyed: [], fields: [],
    };
    const { fn, log: _unused } = mkFn({});   // 只为拿到变量结构，下面单独定制依赖
    void fn; void _unused;
    const fn2 = new Function(
        'window', 'state', 'main_wait_pdfjs', 'main_get_pdf_source', 'main_open_pdf_doc',
        'main_ensure_folder_doc', 'main_show_error_dialog', 'main_clear_doc_password', 'create_doc_info_dialog',
        'main_resolve_fingerprint', 'main_identity_lookup', 'main_apply_document_md5',
        `return async function (filePath) {${FN}};`
    )(
        {}, { fileList: [] },
        async () => true,
        async (p) => { log.getSource.push(p); return { url: 'http://127.0.0.1:1/x/document.pdf', size: 2048, hashPromise: Promise.resolve('a'.repeat(32)) }; },
        async () => { log.openDoc.push(1); return doc; },
        async (f) => { log.ensure.push(f); return true; },
        (t, m) => log.errors.push({ t, m }),
        (p) => log.cleared.push(p),
        () => ({
            // 后台哈希不再挡住弹窗：打开后异步到达，由 set_field 就地补 MD5。
            // 这里不模拟立即关闭，才能验证异步回填真的发生。
            open: async (pdfDoc, folder, options) => {
                log.dialogs.push({ pdfDoc, folder });
                log.dialogOptions = options;
            },
            set_field: (label, value) => log.fields.push({ label, value })
        }),
        async () => null,
        () => null,
        () => true
    );
    log.fields = [];
    await fn2('C:\\b.pdf');
    // 等微任务跑完，让 hashPromise.then 里的回填落地
    await Promise.resolve();
    eq('未打开：读了一次来源', log.getSource.length, 1);
    eq('未打开：走密码入口', log.openDoc.length, 1);
    eq('未打开：弹窗 1 次', log.dialogs.length, 1);
    // doc-info.open() 第一件事就是 `if (!pdfDoc || !doc.body) return`：
    // 漏传 pdfDoc 会静默不弹窗，连 onClose 都不触发（临时文档/流服务全泄漏）。
    eq('未打开：弹窗拿到临时 pdfDoc', log.dialogs[0]?.pdfDoc === doc, true);
    eq('未打开：告诉弹窗后台哈希待回填', log.dialogs[0]?.folder?._md5Pending, true);
    eq('未打开：弹窗不等后台哈希（folder 里 MD5 可为空）', log.dialogs[0]?.folder?.fileMd5, null);
    eq('未打开：后台哈希到达后就地回填 MD5', log.fields.some(f => f.value === 'a'.repeat(32)), true);
    eq('未打开：文件大小带进 folder', log.dialogs[0]?.folder?._pdfSize, 2048);
    // 用户关掉弹窗后才销毁临时文档 / 清会话密码
    log.dialogOptions?.onClose?.();
    eq('未打开：关闭销毁临时文档', log.destroyed.length, 1);
    eq('未打开：关闭清除会话密码', log.cleared.join(','), ['C:\\b.pdf'].join(','));
    eq('未打开：没有错误提示', log.errors.length, 0);
}

// 4. Word 未打开：提示先打开，不读 PDF 来源
{
    const log = await run({}, 'C:\\c.docx');
    eq('Word：提示一次', log.errors.length, 1);
    eq('Word：不读 PDF 来源', log.getSource.length, 0);
    eq('Word：不弹窗', log.dialogs.length, 0);
}

// 5. 读取失败：提示一次，不弹信息窗
{
    const log = await run({
        source: { url: 'http://127.0.0.1:1/y/document.pdf', size: 10, hashPromise: Promise.resolve(null) },
        openDoc: async () => { throw new Error('bad pdf'); },
        openedDoc: null,
    }, 'C:\\d.pdf');
    eq('读取失败：提示一次', log.errors.length, 1);
    eq('读取失败：不弹窗', log.dialogs.length, 0);
}

// 6. 用户取消密码：不当成读取出错，但仍清密码
{
    const log = await run({
        source: { url: 'http://127.0.0.1:1/z/document.pdf', size: 10, hashPromise: Promise.resolve(null) },
        openDoc: async () => { const e = new Error('cancel'); e.cancelled = true; throw e; },
        openedDoc: null,
    }, 'C:\\e.pdf');
    eq('取消：不当作读取出错', log.errors.length, 0);
    eq('取消：不残留需要清理的临时文档', log.cleared.length, 0);
    eq('取消：不弹窗', log.dialogs.length, 0);
}

// 7. 空路径：什么都不做
{
    const log = await run({}, '');
    eq('空路径：无任何副作用', log.getSource.length + log.dialogs.length + log.errors.length, 0);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);