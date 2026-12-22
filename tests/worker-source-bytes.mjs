// 渲染 Worker 的「原始字节直传」守卫。
//
// 背景：打开大 PDF 时，原先 Worker 装载要做 pdfDoc.getData() + bytes.set(raw)
// 两次全量拷贝（45MB → ~90MB 临时分配）。现在 main.js 把 Rust 读到的原始字节
// 挂在 pdfDoc 上给 Worker transfer，pdf.js 自己拿副本。
//
// 静态守卫只能看结构；这里把真实的 main_attach_worker_source 和
// PdfRenderWorkerHost._open_doc 切出来，用假 Worker 实际跑一遍。
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const MAIN_SRC = fs.readFileSync('src/main.js', 'utf8');
const HOST_SRC = fs.readFileSync('src/modules/pdf/render-worker-host.js', 'utf8');
const MAIN = strip(MAIN_SRC);
const HOST = strip(HOST_SRC);

// ===== 1. 从真实源码切出 helper =====
function grab(src, startRe, endRe) {
    const m = src.match(startRe);
    if (!m) throw new Error('源码中未找到: ' + startRe);
    const rest = src.slice(m.index);
    const e = rest.search(endRe);
    if (e < 0) throw new Error('源码中未找到结束标记: ' + endRe);
    // endRe 从 \n 开始匹配，要把紧跟其后的 } 一起带上
    return rest.slice(0, e + 2);
}
const helperCode = grab(MAIN_SRC, /function main_attach_worker_source\(/, /\n\}/);
const sandbox = { Uint8Array, Object };
vm.createContext(sandbox);
vm.runInContext(helperCode, sandbox, { filename: 'main-attach-worker-source.js' });
const attach = sandbox.main_attach_worker_source;

// ===== 2. 假 Worker + 真实 PdfRenderWorkerHost =====
globalThis.Worker = class FakeWorker { postMessage() {} terminate() {} };
const { PdfRenderWorkerHost } = await import(
    '../src/modules/pdf/render-worker-host.js?t=' + Date.now()
);
const { PdfRenderLaneManager } = await import(
    '../src/modules/pdf/render-lanes.js?t=' + Date.now()
);

function mkHost(onPost) {
    const h = new PdfRenderWorkerHost();
    h.available = true;
    h._worker = {
        postMessage(msg, transfer) {
            onPost?.(msg, transfer);
            Promise.resolve().then(() => h._on_message({ type: 'opened', id: msg.id }));
        },
        terminate() {},
    };
    return h;
}

function mkDoc(rawCopy) {
    let getDataCalls = 0;
    const doc = {
        getData: async () => { getDataCalls++; return rawCopy; },
    };
    return { doc, calls: () => getDataCalls };
}

async function runCase(label, fn) {
    try { await fn(); ok(label, true); }
    catch (e) { ok(label, false, String(e)); }
}

// ===== 3. 执行式断言 =====

// A. 有原始字节：零 getData，postMessage 拿到的就是原始 buffer，且属性已清空
await runCase('有原始字节时不调用 getData，直接 transfer 原始 buffer', async () => {
    const bytes = new Uint8Array(1024);
    const { doc, calls } = mkDoc(new Uint8Array(2048));
    attach(doc, bytes);
    let posted = null;
    const h = mkHost((msg, transfer) => { posted = { msg, transfer }; });
    const opened = await h._open_doc(doc);
    assert.equal(opened, true);
    assert.equal(calls(), 0, 'getData 不该被调用');
    assert.equal(posted.msg.data, bytes, '投递的应是原始字节');
    assert.equal(posted.transfer.length, 1);
    assert.equal(posted.transfer[0], bytes.buffer, 'transfer list 应是原始 buffer');
    assert.equal(doc._vpSourceBytes, null, 'transfer 前必须清空属性');
});

// B. 第二次打开同一 pdfDoc（模拟 Worker 重启）：回退 getData + 复制
await runCase('原始字节用掉后回退 getData 路径', async () => {
    const bytes = new Uint8Array(512);
    const raw = new Uint8Array(777);
    const { doc, calls } = mkDoc(raw);
    attach(doc, bytes);
    const h1 = mkHost();
    await h1._open_doc(doc);

    let posted = null;
    const h2 = mkHost((msg, transfer) => { posted = { msg, transfer }; });
    const opened = await h2._open_doc(doc);
    assert.equal(opened, true);
    assert.equal(calls(), 1, '第二次应调用 getData');
    assert.notEqual(posted.msg.data, bytes, '不能复用已 transfer 的原始字节');
    assert.notEqual(posted.msg.data, raw, 'getData 结果必须再复制一份');
    assert.equal(posted.msg.data.length, raw.length);
    assert.equal(posted.transfer[0], posted.msg.data.buffer);
});

// C. 普通 pdfDoc（无属性）：老的复制路径完全不变
await runCase('无原始字节时行为与旧实现一致', async () => {
    const raw = new Uint8Array(333);
    const { doc, calls } = mkDoc(raw);
    let posted = null;
    const h = mkHost((msg, transfer) => { posted = { msg, transfer }; });
    const opened = await h._open_doc(doc);
    assert.equal(opened, true);
    assert.equal(calls(), 1);
    assert.notEqual(posted.msg.data, raw);
    assert.equal(posted.msg.data.length, raw.length);
});

// D. 非完整视图：helper 不挂，Worker 也不会 transfer 它
await runCase('子数组视图不被 attach，也不被 transfer', async () => {
    const big = new Uint8Array(100);
    const view = big.subarray(10, 50);
    const { doc, calls } = mkDoc(new Uint8Array(40));
    attach(doc, view);
    assert.equal(doc._vpSourceBytes, undefined, 'helper 应拒绝非完整视图');

    // 直接强行塞进去也要被 Worker 侧拒绝
    doc._vpSourceBytes = view;
    let posted = null;
    const h = mkHost((msg) => { posted = msg; });
    const opened = await h._open_doc(doc);
    assert.equal(opened, true);
    assert.equal(calls(), 1, '应走 getData 回退');
    assert.notEqual(posted.data, view);
});

// E. postMessage 抛错：原始字节要还回去，且标记本会话快速失败
await runCase('postMessage 失败时恢复原始字节并快速失败', async () => {
    const bytes = new Uint8Array(64);
    const { doc } = mkDoc(new Uint8Array(64));
    attach(doc, bytes);
    const h = mkHost(() => { throw new Error('boom'); });
    const opened = await h._open_doc(doc);
    assert.equal(opened, false);
    assert.equal(h._open_failed_doc, doc);
    assert.equal(doc._vpSourceBytes, bytes, 'transfer 没发生，必须还回去');
});

// F. open 永不回复：看门狗有界等待后返回 false，等待者不残留。
//    （没有超时的话这条 open 会永远占着 _open_serial，之后每次 ensure_document 都排在它后面。）
await runCase('open 无响应时有界返回且不残留等待者', async () => {
    const bytes = new Uint8Array(32);
    const { doc } = mkDoc(new Uint8Array(32));
    attach(doc, bytes);
    const h = new PdfRenderWorkerHost();
    h.available = true;
    h._open_timeout_ms = 20;
    h._watchdog_grace_ms = 10;
    const posted = [];
    h._worker = {
        postMessage(msg, transfer) {
            posted.push({ msg, transfer });
            // 模拟真实 worker 的 transfer 语义：被移交的 buffer 立即 detach。
            if (transfer && transfer.length) structuredClone(msg, { transfer });
        },
        terminate() {},
    };
    // 看门狗的定时器是 unref 的（不能拖住应用退出），这里用一条 ref 的
    // 超时竞速把事件循环撑住，否则 Node 会在定时器触发前直接退出。
    const raced = await Promise.race([
        h._open_doc(doc).then(v => ({ v })),
        new Promise(r => setTimeout(() => r({ timeout: true }), 500)),
    ]);
    assert.equal(raced.timeout, undefined, 'open 必须 settle（不得永久挂起）');
    assert.equal(raced.v, false, '无响应的 open 返回不可用');
    assert.equal(h._open_waiters.size, 0, '等待者必须清空');
    assert.equal(posted.length, 1, 'open 只投递一次');
    assert.equal(doc._vpSourceBytes, null, 'buffer 已 transfer，不得回写空 buffer');
    assert.equal(h._open_failed_doc, null, '超时不得把文档钉成永久失败');
    assert.equal(h._worker, null, '无响应的线程被终止/摘除');
});

// G. 双车道门面：字节路径（无 loopback URL）绝不创建预取 worker。
//    预取 worker 若被创建，它会对同一个 pdfDoc 调 getData 或抢 transfer 原始字节，
//    而 _vpSourceBytes 只能 transfer 一次（第二次就是空 buffer）。
await runCase('字节路径不创建预取车道', async () => {
    const idle = [];
    const hosts = {};
    const mgr = new PdfRenderLaneManager({
        create_host: (lane, config) => {
            const h = new PdfRenderWorkerHost(config);
            h.available = true;
            h._worker = {
                postMessage(msg) { Promise.resolve().then(() => h._on_message({ type: 'opened', id: msg.id })); },
                terminate() {},
            };
            hosts[lane] = h;
            return h;
        },
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    const doc = { _vpSourceBytes: new Uint8Array(64), getData: async () => new Uint8Array(64) };
    const opened = await mgr.ensure_document(doc);
    assert.equal(opened, true);
    while (idle.length) idle.shift()();
    await new Promise(r => setTimeout(r, 0));
    assert.equal(mgr._prefetch, null, '字节路径必须完全不创建预取宿主');
    assert.equal(Object.keys(hosts).join(','), 'display', '只应有显示车道');
});

// ===== 4. 静态守卫 =====
{
    const attachSites = (MAIN.match(/^\s+main_attach_pdf_source\(/gm) || []).length;
    ok('三处 getDocument 都把来源（URL 或原始字节）挂到 pdfDoc', attachSites === 3, `got=${attachSites}`);
    // URL 路径由 pdf.js 自己按 Range 取字节；只有回退的字节路径才需要做副本
    const copies = (MAIN.match(/data: [\w$.]+\.slice\(\)/g) || []).length;
    ok('字节回退分支仍给 pdf.js 副本（三处来源分支各一）', copies === 3, `got=${copies}`);
    ok('helper 优先挂 _vpPdfUrl，并保留 _vpSourceBytes 字节路径',
        /Object\.defineProperty\(pdfDoc, '_vpPdfUrl'/.test(MAIN)
        && /Object\.defineProperty\(pdfDoc, '_vpSourceBytes'/.test(MAIN));
    ok('worker 宿主优先把 URL 交给 worker（不再 transfer 整份文件）',
        /pdfDoc\?\._vpPdfUrl/.test(fs.readFileSync('src/modules/pdf/render-worker-host.js', 'utf8'))
        && /postMessage\(\{\n\s*type: 'open', id, url: docUrl,/.test(fs.readFileSync('src/modules/pdf/render-worker-host.js', 'utf8')));
    ok('helper 拒绝非完整视图',
        /bytes\.byteOffset !== 0 \|\| bytes\.byteLength !== bytes\.buffer\.byteLength/.test(MAIN));
    ok('WASM 资源参数三处仍在（白屏修复不能回退）',
        (MAIN.match(/wasmUrl:/g) || []).length === 3);
}

{
    ok('Worker 优先读 _vpSourceBytes', /pdfDoc\?\._vpSourceBytes/.test(HOST));
    ok('Worker 校验完整视图',
        /src\.byteOffset === 0[\s\S]{0,80}?src\.byteLength === src\.buffer\.byteLength/.test(HOST));
    const clear = HOST.indexOf('pdfDoc._vpSourceBytes = null;');
    const post = HOST.indexOf("type: 'open', id, data: bytes,");
    ok('transfer 前先清空属性（防重复 transfer 已 detach 的 buffer）',
        clear > 0 && post > 0 && clear < post);
    ok('postMessage 仍带 transfer list',
        /type: 'open', id, data: bytes,[\s\S]{0,260}?\[bytes\.buffer\]\)/.test(HOST));
    ok('getData 复制回退仍在（原生快路径不承担正确性）',
        /getData\(\)[\s\S]{0,120}?new Uint8Array\(raw\.length\)[\s\S]{0,80}?bytes\.set\(raw\)/.test(HOST));
    ok('postMessage 失败时恢复原始字节（且只还回未 detach 的字节）',
        /from_source && bytes\.byteLength > 0[\s\S]{0,180}?pdfDoc\._vpSourceBytes = bytes/.test(HOST));
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
process.exitCode = fail ? 1 : 0;
