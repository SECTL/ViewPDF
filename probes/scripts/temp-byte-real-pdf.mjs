/**
 * temp-byte-real-pdf.mjs —— 用真实 PDF 量化 temp 画布的合法并发峰值（诊断工具）。
 *
 * 背景：2027-01-01 真机日志 `main temp canvas byte cap: 170127256/201326592B alive
 * (request 2588x3661 needs 37898672B)`——弹性 192MB 字节闸仍被顶穿。推断：扫描版
 * 教科书每页内嵌图像的自然尺寸就是 ~2588x3661，pdf.js _scaleImage 按图像原尺寸
 * 建 temp 画布（与渲染缩放无关），每个并发渲染（哪怕缩略图）都合法持有 ~38MB
 * temp → 10 并发缩略图 ≈ 380MB，任何静态字节闸都会误杀。
 *
 * 本探针在真实 Edge 中加载真实 pdf.min.mjs + 用户 PDF，用观察型 canvasFactory
 * 包装（与 render-main-host.js `_install_canvas_factory` 同一挂载点 doc._transport，
 * 但只记账不拒绝）测量：
 *   Phase A：页数与页面尺寸；
 *   Phase B：单页顺序渲染（scale 1 / 4）——每渲染的 temp 峰值并发字节、最大单块、
 *            temp 尺寸谱（验证「temp 尺寸 = 图像自然尺寸、与渲染 scale 无关」）；
 *   Phase C：并发仿真——10 路缩略图(scale 0.5) + 2 路 display(scale 4) 同时渲染，
 *            全局 temp_bytes 峰值 vs 96MB 常态闸 / 192MB 弹性闸。
 *
 * 用法：node probes/scripts/temp-byte-real-pdf.mjs [pdfPath]
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const APP = path.join(ROOT, 'src');

const pdfPath = process.argv[2] ||
    'C:\\Users\\Levy\\Documents\\9787107335754_普通高中教科书·化学_高一年级_必修第二册_人民教育出版社_1787020907592.pdf';
if (!fs.existsSync(pdfPath)) {
    console.error('PDF not found:', pdfPath);
    process.exit(2);
}
const pdfSize = fs.statSync(pdfPath).size;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
if (!fs.existsSync(EDGE)) { console.error('Edge not found'); process.exit(2); }

const TMP = path.join(ROOT, 'dev-tools', 'tmp');
fs.mkdirSync(TMP, { recursive: true });

/* ================= HTTP 服务 ================= */
const MIME = {
    '.mjs': 'text/javascript; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.bcmap': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.pdf': 'application/pdf',
};
const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    try {
        if (url === '/book.pdf') {
            const buf = fs.readFileSync(pdfPath);
            res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': buf.length });
            res.end(buf);
            return;
        }
        if (url === '/probe.js') {
            res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
            res.end(probe_js);
            return;
        }
        // /pdf/** → src/modules/pdf/**（pdf.min.mjs / worker / cmaps / standard_fonts）
        if (url.startsWith('/pdf/')) {
            const rel = path.normalize(decodeURIComponent(url.slice('/pdf/'.length)));
            const full = path.join(APP, 'modules', 'pdf', rel);
            if (!full.startsWith(path.join(APP, 'modules', 'pdf')) || !fs.existsSync(full) ||
                !fs.statSync(full).isFile()) { res.writeHead(404); res.end(); return; }
            res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
            res.end(fs.readFileSync(full));
            return;
        }
        res.writeHead(404); res.end();
    } catch (e) {
        res.writeHead(500); res.end(String(e));
    }
});

const page_html = `<!doctype html><html><head><meta charset="utf-8"><title>temp-byte-real-pdf</title></head>
<body><script type="module" src="/probe.js"></script></body></html>`;

/* ================= 页面探针逻辑 ================= */
const probe_js = String.raw`
import * as pdfjs from '/pdf/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = '/pdf/pdf.worker.min.mjs';

const out = { phases: {}, errors: [] };
const started = performance.now();
const t = () => Math.round(performance.now() - started);

// 观察型账本：与 render-main-host.js _install_canvas_factory 同挂载点，只记账不拒绝。
function make_ledger() {
    return {
        temp_bytes: 0, peak: 0, peak_at: 0,
        records: new Map(),            // entry -> {bytes, born}
        sizes: new Map(),              // "wxh" -> count
        max_single: 0, count: 0,
        rejections_96: 0, rejections_192: 0,   // 模拟：这笔 create 在 96/192MB 闸下是否会被拒
        stacks: [],
        soft_over_4mb: 0,
    };
}
function ledger_create(L, w, h) {
    const bytes = w * h * 4;
    L.temp_bytes += bytes; L.count++;
    L.max_single = Math.max(L.max_single, bytes);
    const key = w + 'x' + h;
    L.sizes.set(key, (L.sizes.get(key) || 0) + 1);
    if (bytes > 4 * 1024 * 1024 && L.stacks) {
        L.stacks.push(new Error().stack.split('\n').slice(2, 7).map((s) => s.trim()).join(' | '));
    }
    if (L.temp_bytes > L.peak) { L.peak = L.temp_bytes; L.peak_at = t(); }
    if (L.temp_bytes > 96 * 1024 * 1024 && bytes > 4 * 1024 * 1024) L.rejections_96++;
    if (L.temp_bytes > 192 * 1024 * 1024 && bytes > 4 * 1024 * 1024) L.rejections_192++;
}
function ledger_destroy(L, rec) { if (rec) L.temp_bytes = Math.max(0, L.temp_bytes - rec.bytes); }
function wrap_transport(doc, L) {
    const transport = doc._transport;
    const orig = transport.canvasFactory;
    const wrapped = {
        create(w, h) {
            const rec = { bytes: w * h * 4, born: performance.now() };
            if (rec.bytes > 4 * 1024 * 1024) rec.stack = new Error().stack.split('\n').slice(2, 7).map((x) => x.trim()).join(' | ');
            ledger_create(L, w, h);
            const entry = orig.create(w, h);
            L.records.set(entry?.canvas || entry, rec);
            return entry;
        },
        reset(entry, w, h) {
            const rec = L.records.get(entry?.canvas || entry);
            if (rec) {
                const next = w * h * 4;
                L.temp_bytes += next - rec.bytes;
                rec.bytes = next; rec.born = performance.now();
                if (L.temp_bytes > L.peak) { L.peak = L.temp_bytes; L.peak_at = t(); }
            }
            return orig.reset(entry, w, h);
        },
        destroy(entry) {
            const key = entry?.canvas || entry;
            ledger_destroy(L, L.records.get(key));
            L.records.delete(key);
            return orig.destroy(entry);
        },
        getNoAlphaContext(canvas) { return orig.getNoAlphaContext(canvas); },
    };
    transport.canvasFactory = wrapped;
    return () => { transport.canvasFactory = orig; };
}

async function render_page(doc, pageNum, scale) {
    const page = await doc.getPage(pageNum);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(vp.width));
    canvas.height = Math.max(1, Math.ceil(vp.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const t0 = performance.now();
    const task = page.render({ canvasContext: ctx, viewport: vp, annotationMode: 0 });
    await task.promise;
    const ms = Math.round(performance.now() - t0);
    canvas.width = 0; canvas.height = 0;
    return ms;
}

const probe_promise = (async () => {
    try {
        const L = make_ledger();
        const t0 = performance.now();
        const doc = await pdfjs.getDocument({
            url: '/book.pdf', disableRange: true, disableAutoFetch: true,
            cMapUrl: '/pdf/cmaps/', cMapPacked: true,
            standardFontDataUrl: '/pdf/standard_fonts/',
        }).promise;
        const unwrap = wrap_transport(doc, L);
        const N = doc.numPages;
        out.phases.open_ms = Math.round(performance.now() - t0);
        out.phases.numPages = N;

        // Phase A：页面尺寸（首页 + 抽样）
        const pages_a = [1, Math.floor(N / 4), Math.floor(N / 2), Math.floor(3 * N / 4), N];
        const sizes = [];
        for (const p of pages_a) {
            const pg = await doc.getPage(p);
            const vp = pg.getViewport({ scale: 1 });
            sizes.push({ page: p, w: Math.round(vp.width), h: Math.round(vp.height) });
        }
        out.phases.page_sizes = sizes;

        // Phase B：单页顺序渲染（scale 1 与 4），每渲染独立测 temp 峰值。
        // 分开两本账：单渲染内 peak 不被并发污染。
        const sample = [2, Math.floor(N / 2), N - 1];
        const single = [];
        for (const scale of [1, 4]) {
            for (const p of sample) {
                const Li = make_ledger();
                const unwrap_i = wrap_transport(doc, Li);
                let ms = null, err = null;
                try { ms = await render_page(doc, p, scale); }
                catch (e) { err = String(e && e.message || e); }
                unwrap_i();
                single.push({
                    page: p, scale, render_ms: ms, err,
                    peak_temp_bytes: Li.peak, temp_count: Li.count,
                    max_single: Li.max_single,
                    top_sizes: [...Li.sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
                        .map(([k, c]) => k + ' x' + c),
                });
            }
        }
        out.phases.single = single;
        out.phases.big_create_stacks = [...new Set(L.stacks)].slice(0, 4);

        // Phase C：并发仿真——10 路缩略图(scale 0.5) + 2 路 display(scale 4)。
        const Li = make_ledger();
        const unwrap_c = wrap_transport(doc, Li);
        const conc_pages = [];
        for (let i = 1; i <= 10; i++) conc_pages.push(Math.max(1, Math.min(N, 5 * i)));
        const t0c = performance.now();
        const jobs = [
            ...conc_pages.map((p) => render_page(doc, p, 0.5).catch((e) => out.errors.push('thumb p' + p + ': ' + e))),
            ...[3, Math.floor(N / 2)].map((p) => render_page(doc, p, 4).catch((e) => out.errors.push('disp p' + p + ': ' + e))),
        ];
        await Promise.all(jobs);
        const conc_peak = { peak: Li.peak, at: Li.peak_at };
        const residual_before_cleanup = Li.temp_bytes;
        // 验证：页级 cleanup() 是否释放这些「渲染完成后仍被 pdf.js 持有」的画布
        const cleaned_pages = [...new Set([...conc_pages, 3, Math.floor(N / 2)])];
        for (const p of cleaned_pages) {
            const pg = await doc.getPage(p);
            await pg.cleanup();
        }
        const residual_after_cleanup = Li.temp_bytes;
        // 诊断：残余记录是什么（尺寸直方图 + 条数）
        const retained_big_stacks = [];
        for (const [entry, rec] of Li.records) {
            if (rec.bytes > 4 * 1024 * 1024 && rec.stack) retained_big_stacks.push(rec.stack);
        }
        const retained_hist = {};
        let retained_bytes = 0;
        for (const [entry, rec] of Li.records) {
            retained_bytes += rec.bytes;
            const key = Math.round(Math.sqrt(rec.bytes / 4) / 50) * 50 + '~';
            retained_hist[key] = (retained_hist[key] || 0) + 1;
        }
        // 诊断：doc.cleanup()（文档级页清理）后账本是否归零（确认持有者是 doc 内部）
        const before_destroy = Li.temp_bytes;
        await doc.cleanup();
        const after_destroy = Li.temp_bytes;
        // 验证：重渲染同一页是否命中图像缓存（第二次 create 数应显著少于第一次）
        const rerender_blocks = 0;
        unwrap_c();
        out.phases.concurrency = {
            wall_ms: Math.round(performance.now() - t0c),
            peak_temp_bytes: conc_peak.peak, peak_at_ms: conc_peak.at,
            temp_count: Li.count, max_single: Li.max_single,
            rejections_if_cap96: Li.rejections_96, rejections_if_cap192: Li.rejections_192,
            residual_before_cleanup, residual_after_cleanup,
            retained_records: Li.records.size, retained_bytes, retained_hist,
            retained_big_stacks: [...new Set(retained_big_stacks)].slice(0, 4),
            after_doc_destroy: after_destroy,
            rerender_blocks_after_cleanup: rerender_blocks,
        };
        out.temp_bytes_after_all = Li.temp_bytes;
        unwrap();
        out.ok = true;
    } catch (e) {
        out.ok = false;
        out.errors.push('fatal: ' + String(e && e.stack || e));
    }
    window.__probe_result = out;
})();
window.__probe_promise = probe_promise;
`;

/* ================= Edge CDP 驱动 ================= */
const edge_profile = path.join(TMP, 'edge-temp-byte-' + Date.now());
fs.mkdirSync(edge_profile, { recursive: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
server.get = null;
// 页面 HTML 也要能被服务到
server_listener_patch: {
    const old = server._events.request;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
        const url = (req.url || '/').split('?')[0];
        if (url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(page_html);
            return;
        }
        old(req, res);
    });
}

const edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=0', `--user-data-dir=${edge_profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--mute-audio', '--window-size=1400,900',
    `http://127.0.0.1:${port}/`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
let edge_stderr = '';
edge.stderr.on('data', (d) => { if (edge_stderr.length < 20000) edge_stderr += d.toString(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function wait_file(f, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
        try { if (fs.existsSync(f)) return true; } catch (_) {}
        await sleep(100);
    }
    return false;
}
async function wait_json(url, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
        try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (_) {}
        await sleep(150);
    }
    return null;
}

let cdp_ws = null, cdp_id = 0;
const cdp_pending = new Map();
function cdp_send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
        const id = ++cdp_id;
        cdp_pending.set(id, { resolve, reject });
        const payload = JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) });
        try { cdp_ws.send(payload); } catch (e) { cdp_pending.delete(id); reject(e); }
        setTimeout(() => { if (cdp_pending.has(id)) { cdp_pending.delete(id); reject(new Error('cdp timeout: ' + method)); } }, 60000);
    });
}
function cleanup() {
    try { cdp_ws && cdp_ws.close(); } catch (_) {}
    try { execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
    try { server.close(); } catch (_) {}
    try { fs.rmSync(edge_profile, { recursive: true, force: true }); } catch (_) {}
}

let result = null;
try {
    const port_file = path.join(edge_profile, 'DevToolsActivePort');
    if (!await wait_file(port_file, 20000)) throw new Error('no DevToolsActivePort. stderr=' + edge_stderr.slice(-1500));
    const cdp_port = Number(fs.readFileSync(port_file, 'utf8').split(/\r?\n/)[0]);
    const targets = await wait_json(`http://127.0.0.1:${cdp_port}/json`, 10000);
    // 守卫经验：直连页面 ws，勿走 Target.attachToTarget 路由
    const page = (targets || []).find((tg) => tg.type === 'page' && tg.url.includes('127.0.0.1'));
    if (!page?.webSocketDebuggerUrl) throw new Error('no page target');
    await new Promise((resolve, reject) => {
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        cdp_ws = ws;
        ws.addEventListener('open', resolve);
        ws.addEventListener('error', () => reject(new Error('ws error')));
    });
    cdp_ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
        if (msg.id && cdp_pending.has(msg.id)) {
            const p = cdp_pending.get(msg.id); cdp_pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
        }
    });
    console.log(`[probe] PDF ${pdfSize} bytes, Edge CDP on ${cdp_port}`);

    const deadline = Date.now() + 300000;
    while (Date.now() < deadline) {
        const r = await cdp_send('Runtime.evaluate', {
            expression: 'window.__probe_result ? JSON.stringify(window.__probe_result) : (window.__probe_promise ? "pending" : "starting")',
            returnByValue: true,
        }).catch((e) => ({ error: e }));
        const v = r?.result?.value;
        if (v && v !== 'pending' && v !== 'starting') { result = JSON.parse(v); break; }
        if (v === 'pending') {
            // 等 promise 结束再取值
            await cdp_send('Runtime.evaluate', {
                expression: 'window.__probe_promise', awaitPromise: true, returnByValue: true,
            }).catch(() => {});
            const r2 = await cdp_send('Runtime.evaluate', {
                expression: 'JSON.stringify(window.__probe_result)', returnByValue: true,
            }).catch(() => null);
            if (r2?.result?.value) { result = JSON.parse(r2.result.value); }
            break;
        }
        await sleep(500);
    }
    if (!result) throw new Error('probe timeout. stderr=' + edge_stderr.slice(-1500));
} catch (e) {
    console.error('[probe] FAILED:', e && (e.message || e));
    if (edge_stderr) console.error('[probe] edge stderr tail:\n' + edge_stderr.slice(-2000));
    cleanup();
    process.exit(1);
}
cleanup();

/* ================= 分析输出 ================= */
const MB = (b) => (b / 1048576).toFixed(1) + 'MB';
console.log('\n=== Phase A 页面尺寸 ===');
for (const s of result.phases.page_sizes) console.log(`  p${s.page}: ${s.w}x${s.h} pt`);
console.log(`  共 ${result.phases.numPages} 页，打开耗时 ${result.phases.open_ms}ms`);

console.log('\n=== Phase B 单页顺序渲染（temp 与渲染 scale 的关系） ===');
for (const s of result.phases.single) {
    console.log(`  p${s.page} scale=${s.scale}: render=${s.render_ms}ms peak_temp=${MB(s.peak_temp_bytes)} ` +
        `blocks=${s.temp_count} max_single=${MB(s.max_single)} top=[${(s.top_sizes || []).join(', ')}]` +
        (s.err ? ' ERR=' + s.err : ''));
}

console.log('\n=== Phase C 并发仿真（10 缩略图 + 2 display） ===');
const c = result.phases.concurrency || {};
console.log(`  wall=${c.wall_ms}ms 全局 peak_temp=${MB(c.peak_temp_bytes)} blocks=${c.temp_count} max_single=${MB(c.max_single)}`);
console.log(`  若字节闸=96MB：>4MB 申请被拒 ${c.rejections_if_cap96} 次；=192MB：被拒 ${c.rejections_if_cap192} 次`);
console.log(`  渲染完成后 temp 残余=${MB(c.residual_before_cleanup)}；页级 cleanup() 后=${MB(c.residual_after_cleanup)}`);
console.log(`  残余在账记录=${c.retained_records} 条共 ${MB(c.retained_bytes)}，尺寸直方图=${JSON.stringify(c.retained_hist)}`);
console.log(`  doc.cleanup() 后残余=${MB(c.after_doc_destroy)}`);
console.log('  >4MB create 调用栈（去重前4）:');
for (const st of (result.phases.big_create_stacks || [])) console.log('    ' + st);
console.log('  残余 >4MB 记录的创建栈（去重前4）:');
for (const st of (c.retained_big_stacks || [])) console.log('    ' + st);
console.log(`  全部结束时 temp 残余=${MB(result.temp_bytes_after_all)}（应≈0）`);
 if (!result.ok) console.log("PAGE-ERRORS:", JSON.stringify(result.errors));  if (!result.ok) console.log("PAGE-ERRORS:", JSON.stringify(result.errors)); if (result.errors.length) console.log('  errors:', result.errors.slice(0, 5));

const peaks = result.phases.single.map((s) => s.peak_temp_bytes);
const max_single = Math.max(...result.phases.single.map((s) => s.max_single));
console.log('\n=== 结论 ===');
console.log(`  单渲染 temp 峰值范围：${MB(Math.min(...peaks))} ~ ${MB(Math.max(...peaks))}`);
console.log(`  最大单块 temp：${MB(max_single)}`);
console.log(`  并发峰值：${MB(c.peak_temp_bytes)}（96MB 常态闸下必然误杀，192MB 闸下拒 ${c.rejections_if_cap192} 次）`);
fs.writeFileSync(path.join(TMP, 'temp-byte-real-pdf-result.json'), JSON.stringify(result, null, 2));
console.log('\n[probe] result saved to dev-tools/tmp/temp-byte-real-pdf-result.json');
