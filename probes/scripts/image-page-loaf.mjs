/**
 * image-page-loaf.mjs —— 多图页渲染的长帧归因（诊断工具，先量后改）。
 *
 * 背景：2027-01-01 真机 LoAF 日志（多图扫描页 PDF）：
 *   [LoAF] 长帧 803ms (script=0 styleLayout=802 paint=0 blocking=753)
 *          top: 802ms@rAF@pdf.min.mjs          ← pdf.js 渲染块单帧同步跑 800ms
 *   [LoAF] 长帧 1217ms (script=0 ... blocking=47) top: 40ms@setTimeout@render.js ...
 *   [LoAF] 帧饿 1101/1203ms                     ← 无脚本归因（合成器/GC 侧）
 *
 * 本探针在真实 Edge 中加载真实 pdf.min.mjs + 用户 PDF，做三层归因：
 *   1. canvas 原语插桩：drawImage / putImageData / getImageData / createImageBitmap
 *      按调用次数、总耗时、单次最大值、源/目标尺寸直方图计时；
 *   2. LoAF PerformanceObserver：渲染窗口内每条长帧的 duration / blocking / scripts；
 *   3. rAF 帧间隔采样：帧饿是否真实（与 loaf-monitor 同判据，>200ms 空洞）。
 *
 * 页面选择：用 getOperatorList 数每页 paintImageXObject/paintImageMask 次数，
 * 取多图页（复刻「单面多个图片」场景）与单大图页对照。
 *
 * 用法：
 *   完整验收矩阵（4 组 A/B + 自动 PASS/FAIL 断言 + JSON 报告）：
 *     node probes/scripts/image-page-loaf.mjs [pdfPath] suite
 *   单模式（兼容旧用法，输出明细）：
 *     node probes/scripts/image-page-loaf.mjs [pdfPath] "worker partial paint"
 *   单模式可选参数：worker / partial / paint / hwa / scale=N / thumbs=N
 *   报告输出：dev-tools/tmp/image-page-loaf-report.json（suite）或
 *             dev-tools/tmp/image-page-loaf-result.json（单模式）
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

const page_html = `<!doctype html><html><head><meta charset="utf-8"><title>image-page-loaf</title></head>
<body><script type="module" src="/probe.js"></script></body></html>`;

/* ================= 页面探针逻辑 ================= */
const probe_js = String.raw`
import * as pdfjs from '/pdf/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = '/pdf/pdf.worker.min.mjs';
const out = { phases: {}, errors: [], loaf: [], raf_gaps: [], draw: {}, render_start_at: 0 };
const qp = new URLSearchParams(location.search);
out.worker_mode = qp.get('worker') === '1';
out.partial_mode = qp.get('partial') === '1';
out.thumbs = qp.has('thumbs') ? Math.max(0, Math.min(12, Number(qp.get('thumbs')) || 0)) : 6;
out.paint_mode = qp.get('paint') === '1';
out.display_scale = qp.has('scale') ? Math.max(0.5, Math.min(4, Number(qp.get('scale')) || 2.7)) : 2.7;
out.hwa = qp.get('hwa') === '1';
if (out.hwa) pdfjs.GlobalWorkerOptions.enableHWA = true;
if (out.paint_mode) {
    const dc = document.createElement('canvas');
    dc.width = 1608; dc.height = 2274;
    dc.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:1130px;z-index:1';
    document.body.appendChild(dc);
    globalThis.__display_ctx = dc.getContext('2d', { alpha: false });
    out.display_blits = { count: 0, total_ms: 0, max_ms: 0 };
}
if (out.worker_mode) pdfjs.GlobalWorkerOptions.rendererSrc = '/pdf/pdf.renderer.min.mjs';
const started = performance.now();
const t = () => Math.round(performance.now() - started);

// ---------- 1. canvas 原语插桩 ----------
// drawImage 是多图页渲染的原子成本主体（单算子不可中断 → 单帧长帧）；
// putImageData/getImageData 是 SMask 烘焙与 alpha 剥离的嫌疑项。
function make_stat(label) {
    return { label, count: 0, total_ms: 0, max_ms: 0, max_desc: '' };
}
const STATS = {
    drawImage: make_stat('drawImage'),
    putImageData: make_stat('putImageData'),
    getImageData: make_stat('getImageData'),
    createImageBitmap: make_stat('createImageBitmap'),
};
// 尺寸直方图：按源图素面积分桶，看大图 drawImage 的占比
const SRC_BUCKETS = [
    ['<=0.25MP', 0.25], ['<=1MP', 1], ['<=4MP', 4], ['<=10MP', 10], ['>10MP', Infinity],
].map(([k]) => [k, { count: 0, total_ms: 0 }]);
function src_bucket(area_mp) {
    for (const [k, lim] of SRC_BUCKETS) if (area_mp <= lim) return k;
    return '>10MP';
}
function wrap_ctx(proto, tag) {
    const origDraw = proto.drawImage;
    proto.drawImage = function (...args) {
        const S = STATS.drawImage;
        const src = args[0];
        const t0 = performance.now();
        try { return origDraw.apply(this, args); }
        finally {
            const ms = performance.now() - t0;
            S.count++; S.total_ms += ms;
            if (ms > S.max_ms) {
                S.max_ms = ms;
                const sw = src && (src.width || src.videoWidth) || 0;
                const sh = src && (src.height || src.videoHeight) || 0;
                S.max_desc = sw + 'x' + sh + ' @' + tag;
            }
            if (src && (src.width || src.videoWidth)) {
                const mp = ((src.width || src.videoWidth) * (src.height || src.videoHeight)) / 1e6;
                const b = src_bucket(mp);
                for (const [k, v] of SRC_BUCKETS) if (k === b) { v.count++; v.total_ms += ms; }
            }
        }
    };
    const origPut = proto.putImageData;
    proto.putImageData = function (...args) {
        const S = STATS.putImageData;
        const t0 = performance.now();
        try { return origPut.apply(this, args); }
        finally {
            const ms = performance.now() - t0;
            S.count++; S.total_ms += ms;
            if (ms > S.max_ms) S.max_desc = (args[0].width || 0) + 'x' + (args[0].height || 0) + ' @' + tag;
            if (ms > S.max_ms) S.max_ms = ms;
        }
    };
    const origGet = proto.getImageData;
    proto.getImageData = function (...args) {
        const S = STATS.getImageData;
        const t0 = performance.now();
        try { return origGet.apply(this, args); }
        finally {
            const ms = performance.now() - t0;
            S.count++; S.total_ms += ms;
            if (ms > S.max_ms) { S.max_ms = ms; S.max_desc = (args[2] || 0) + 'x' + (args[3] || 0) + ' @' + tag; }
        }
    };
}
wrap_ctx(CanvasRenderingContext2D.prototype, '2d');
if (typeof OffscreenCanvasRenderingContext2D !== 'undefined') wrap_ctx(OffscreenCanvasRenderingContext2D.prototype, 'offscreen');
const origCIB = globalThis.createImageBitmap;
globalThis.createImageBitmap = function (...args) {
    const S = STATS.createImageBitmap;
    const t0 = performance.now();
    try { return origCIB.apply(this, args); }
    finally {
        const ms = performance.now() - t0;
        S.count++; S.total_ms += ms;
        if (ms > S.max_ms) { S.max_ms = ms; S.max_desc = String(args[0] && (args[0].width || '?')); }
    }
};

// ---------- 2. LoAF 观察 ----------
new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
        out.loaf.push({
            at: t(), dur: Math.round(e.duration),
            blocking: Math.round(e.blockingDuration),
            script: Math.round(e.scriptDuration),
            forced: Math.round(e.forcedStyleAndLayoutDuration),
            scripts: (e.scripts || []).map((s) => ({
                dur: Math.round(s.duration),
                inv: (s.invokerType || '?') + ':' + (s.invoker || '?'),
                fn: s.sourceFunctionName || '',
            })).sort((a, b) => b.dur - a.dur).slice(0, 4),
        });
    }
}).observe({ entryTypes: ['long-animation-frame'] });

// ---------- 3. rAF 帧间隔采样（常驻：探针生命周期短，允许） ----------
let last_raf = performance.now();
(function raf_tick() {
    const now = performance.now();
    const gap = now - last_raf;
    last_raf = now;
    if (gap > 200) out.raf_gaps.push({ at: t(), gap: Math.round(gap) });
    requestAnimationFrame(raf_tick);
})();

// ---------- 渲染 ----------
async function render_page(doc, pageNum, scale) {
    const page = await doc.getPage(pageNum);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(vp.width));
    canvas.height = Math.max(1, Math.ceil(vp.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const t0 = performance.now();
    const frames = [];
    // worker 模式必须传 canvas（canvasContext 会被 pdf.js 判回退主线程）
    const task = out.worker_mode
        ? page.render({ canvas, viewport: vp, annotationMode: 0,
            ...(out.partial_mode ? { partialFrames: true } : {}) })
        : page.render({ canvasContext: ctx, viewport: vp, annotationMode: 0 });
    task.onFrame = () => {
        const at = Math.round(performance.now() - t0);
        frames.push(at);
        if (out.paint_mode && globalThis.__display_ctx && canvas.width > 0 && canvas.height > 0) {
            const b0 = performance.now();
            globalThis.__display_ctx.drawImage(canvas, 0, 0);
            const bms = performance.now() - b0;
            out.display_blits.count++;
            out.display_blits.total_ms += bms;
            if (bms > out.display_blits.max_ms) out.display_blits.max_ms = bms;
        }
    };
    await task.promise;
    const ms = Math.round(performance.now() - t0);
    const via_worker = task.isWorkerRendering === true;
    render_page._seen = render_page._seen || { t: 0, m: 0 };
    if (via_worker) render_page._seen.t++; else render_page._seen.m++;
    canvas.width = 0; canvas.height = 0;
    return { ms, via_worker, frames, page: pageNum, scale, at_done: Math.round(performance.now() - (globalThis.__concurrent_t0 ?? t0)) };
}

// mark 点：把统计切窗（每阶段独立记 drawImage 增量）
const marks = [];
function mark(name) {
    const snap = {};
    for (const [k, S] of Object.entries(STATS)) snap[k] = { count: S.count, total_ms: S.total_ms };
    for (const [k, v] of SRC_BUCKETS) snap['src:' + k] = { count: v.count, total_ms: v.total_ms };
    marks.push({ name, at: t(), snap });
}

const probe_promise = (async () => {
    try {
        const t0 = performance.now();
        const doc = await pdfjs.getDocument({
            url: '/book.pdf', disableRange: true, disableAutoFetch: true,
            cMapUrl: '/pdf/cmaps/', cMapPacked: true,
            standardFontDataUrl: '/pdf/standard_fonts/',
            ...(out.hwa ? { enableHWA: true } : {}),
        }).promise;
        const N = doc.numPages;
        out.phases.open_ms = Math.round(performance.now() - t0);
        out.phases.numPages = N;

        // Phase A：抽样数每页的图像算子个数，找多图页
        mark('open');
        const sample_pages = [];
        for (let p = 1; p <= N; p += Math.max(1, Math.floor(N / 24))) sample_pages.push(p);
        const op_counts = [];
        for (const p of sample_pages) {
            try {
                const pg = await doc.getPage(p);
                const ol = await pg.getOperatorList();
                let imgs = 0;
                for (const fn of ol.fnArray) {
                    if (fn === pdfjs.OPS.paintImageXObject || fn === pdfjs.OPS.paintImageXObjectRepeat ||
                        fn === pdfjs.OPS.paintInlineImageXObject || fn === pdfjs.OPS.paintImageMask) imgs++;
                }
                op_counts.push({ page: p, images: imgs });
            } catch (e) { op_counts.push({ page: p, images: -1, err: String(e && e.message || e) }); }
        }
        op_counts.sort((a, b) => b.images - a.images);
        out.phases.op_counts_top = op_counts.slice(0, 8);
        const multi = op_counts.filter((x) => x.images >= 3).map((x) => x.page);
        const single_big = op_counts.filter((x) => x.images === 1).map((x) => x.page);
        const multi_pages = (multi.length ? multi : [op_counts[0].page]).slice(0, 2);
        const single_pages = (single_big.length ? single_big : [op_counts[Math.floor(op_counts.length / 2)].page]).slice(0, 2);
        out.phases.multi_pages = multi_pages;
        out.phases.single_pages = single_pages;

        // Phase B：多图页单渲染（display 口径：800css × dpr2 ≈ scale 2.7）
        mark('scan');
        out.render_start_at = t();
        const single_results = [];
        for (const p of multi_pages.concat(single_pages)) {
            const before = mark_snapshot();
            const rr = await render_page(doc, p, out.display_scale);
            const ms = rr.ms;
            const after = mark_snapshot();
            single_results.push({
                page: p, render_ms: ms, via_worker: rr.via_worker, frames: rr.frames,
                draw_calls: after.drawImage.count - before.drawImage.count,
                draw_ms: +(after.drawImage.total_ms - before.drawImage.total_ms).toFixed(1),
                put_ms: +(after.putImageData.total_ms - before.putImageData.total_ms).toFixed(1),
                get_ms: +(after.getImageData.total_ms - before.getImageData.total_ms).toFixed(1),
            });
            await new Promise((r) => setTimeout(r, 300));
        }
        out.phases.single_render = single_results;
        mark('single');

        // Phase C：并发复刻真机场景——2 display(scale 2.7) + 6 thumb(scale 0.5)
        mark('concurrent-start');
        const t0c = performance.now();
        globalThis.__concurrent_t0 = t0c;
        const jobs = [
            ...multi_pages.map((p) => render_page(doc, p, out.display_scale)),
            ...single_pages.map((p) => render_page(doc, p, out.display_scale)),
            ...Array.from({ length: out.thumbs }, (_, i) =>
                render_page(doc, Math.min(N, 3 + i * Math.max(1, Math.floor(N / 7))), 0.5)),
        ];
        const walls = await Promise.all(jobs.map((j) => j.then((v) => (v && typeof v === 'object' ? v : { via_worker: false }), (e) => { out.errors.push(String(e && e.message || e)); return { via_worker: false, err: true }; })));
        out.phases.concurrent = {
            wall_ms: Math.round(performance.now() - t0c),
            succeeded: walls.filter((w) => !w.err).length,
            via_worker: walls.filter((w) => w.via_worker).length,
            jobs: walls.map((w) => ({ page: w.page, scale: w.scale, ms: w.ms, at_done: w.at_done, err: !!w.err })),
        };
        out.worker_split = render_page._seen || null;
        mark('concurrent-end');
        out.phases.raf_gaps = out.raf_gaps;
    } catch (e) {
        out.ok = false;
        out.errors.push('fatal: ' + String(e && e.stack || e));
    }
    // 汇总插桩增量（阶段间差值）
    out.phases.marks = marks.map((m) => ({ name: m.name, at: m.at }));
    out.draw.stage_deltas = [];
    for (let i = 1; i < marks.length; i++) {
        const a = marks[i - 1].snap, b = marks[i].snap;
        const d = { from: marks[i - 1].name, to: marks[i].name };
        for (const k of Object.keys(b)) {
            const dc = b[k].count - a[k].count;
            const dms = +(b[k].total_ms - a[k].total_ms).toFixed(1);
            if (dc > 0 && dms > 1) d[k] = dc + ' 次 ' + dms + 'ms';
        }
        out.draw.stage_deltas.push(d);
    }
    out.draw.total = Object.fromEntries(Object.entries(STATS).map(([k, S]) =>
        [k, { count: S.count, total_ms: +S.total_ms.toFixed(1), max_ms: +S.max_ms.toFixed(1), max_desc: S.max_desc }]));
    out.draw.src_hist = SRC_BUCKETS.map(([k, v]) =>
        ({ bucket: k, count: v.count, total_ms: +v.total_ms.toFixed(1) }));
    out.ok = out.ok !== false;
    window.__probe_result = out;
})();
function mark_snapshot() {
    const snap = {};
    for (const [k, S] of Object.entries(STATS)) snap[k] = { count: S.count, total_ms: S.total_ms };
    return snap;
}
window.__probe_promise = probe_promise;
`;

/* ================= Edge CDP 驱动（可重复调用，供完整矩阵验收） ================= */
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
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

function args_to_query(argstr) {
    const a = (argstr || '').split(/\s+/).filter(Boolean);
    const qs = new URLSearchParams();
    if (a.includes('worker')) qs.set('worker', '1');
    if (a.includes('partial')) qs.set('partial', '1');
    if (a.includes('paint')) qs.set('paint', '1');
    if (a.includes('hwa')) qs.set('hwa', '1');
    const sc = a.find((x) => x.startsWith('scale='));
    if (sc) qs.set('scale', sc.slice('scale='.length));
    const th = a.find((x) => x.startsWith('thumbs='));
    if (th) qs.set('thumbs', th.slice('thumbs='.length));
    return qs.toString();
}

async function run_once(qs, label) {
    const edge_profile = path.join(TMP, 'edge-loaf-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7));
    fs.mkdirSync(edge_profile, { recursive: true });
    const edge = spawn(EDGE, [
        '--headless=new', '--disable-gpu', '--no-sandbox',
        '--remote-debugging-port=0', `--user-data-dir=${edge_profile}`,
        '--no-first-run', '--no-default-browser-check', '--disable-extensions',
        '--disable-background-networking', '--mute-audio', '--window-size=1400,900',
        `http://127.0.0.1:${port}/${qs ? '?' + qs : ''}`,
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let edge_stderr = '';
    edge.stderr.on('data', (d) => { if (edge_stderr.length < 20000) edge_stderr += d.toString(); });
    let cdp_ws = null, cdp_id = 0;
    const cdp_pending = new Map();
    function cdp_send(method, params = {}) {
        return new Promise((resolve, reject) => {
            const id = ++cdp_id;
            cdp_pending.set(id, { resolve, reject });
            try { cdp_ws.send(JSON.stringify({ id, method, params })); } catch (e) { cdp_pending.delete(id); reject(e); }
            setTimeout(() => { if (cdp_pending.has(id)) { cdp_pending.delete(id); reject(new Error('cdp timeout: ' + method)); } }, 60000);
        });
    }
    function cleanup_one() {
        try { cdp_ws && cdp_ws.close(); } catch (_) {}
        try { execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
        try { fs.rmSync(edge_profile, { recursive: true, force: true }); } catch (_) {}
    }
    let result = null;
    try {
        const port_file = path.join(edge_profile, 'DevToolsActivePort');
        if (!await wait_file(port_file, 20000)) throw new Error('no DevToolsActivePort. stderr=' + edge_stderr.slice(-1500));
        const cdp_port = Number(fs.readFileSync(port_file, 'utf8').split(/\r?\n/)[0]);
        const targets = await wait_json(`http://127.0.0.1:${cdp_port}/json`, 10000);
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
        console.log(`[probe] (${label}) PDF ${pdfSize} bytes, Edge CDP on ${cdp_port}`);

        const deadline = Date.now() + 420000;
        while (Date.now() < deadline) {
            const r = await cdp_send('Runtime.evaluate', {
                expression: 'window.__probe_result ? JSON.stringify(window.__probe_result) : (window.__probe_promise ? "pending" : "starting")',
                returnByValue: true,
            }).catch((e) => ({ error: e }));
            const v = r?.result?.value;
            if (v && v !== 'pending' && v !== 'starting') { result = JSON.parse(v); break; }
            if (v === 'pending') {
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
        cleanup_one();
        throw new Error(`[${label}] ${e && (e.message || e)}${edge_stderr ? '\nedge stderr tail:\n' + edge_stderr.slice(-2000) : ''}`);
    }
    cleanup_one();
    return result;
}

/* ---- 完整验收套件（node probes/scripts/image-page-loaf.mjs [pdf] suite） ---- */
const argv3 = (process.argv[3] || '').trim();
const SUITE_MODE = /(^|\s)(suite|full)(\s|$)/.test(argv3);
if (SUITE_MODE) {
    const SUITE = [
        { label: 'baseline', qs: '' },
        { label: 'worker', qs: 'worker=1' },
        { label: 'worker+partial', qs: 'worker=1&partial=1' },
        { label: 'worker+partial+paint', qs: 'worker=1&partial=1&paint=1' },
    ];
    const runs = [];
    for (const cfg of SUITE) {
        try { runs.push({ label: cfg.label, qs: cfg.qs, result: await run_once(cfg.qs, cfg.label) }); }
        catch (e) { runs.push({ label: cfg.label, qs: cfg.qs, error: String(e && e.message || e) }); }
    }
    server.close();
    const assertions = [];
    const add = (id, name, ok, detail) => assertions.push({ id, name, ok: !!ok, detail });
    const metric = (r) => {
        const rs = r.phases?.single_render || [];
        const p1 = rs.find((x) => x.page === 1);
        const mark = (r.phases?.marks || []).find((m) => m.name === 'scan');
        const from = mark ? mark.at : (r.render_start_at || 0);
        return {
            draw_ms: +(r.draw?.total?.drawImage?.total_ms || 0).toFixed(1),
            draw_count: r.draw?.total?.drawImage?.count || 0,
            loaf_render: (r.loaf || []).filter((e) => e.dur >= 200 && e.at >= from).length,
            raf_gaps: (r.phases?.raf_gaps || []).length,
            errors: (r.errors || []).length,
            concurrent_ok: (r.phases?.concurrent?.succeeded || 0) === (r.phases?.concurrent?.jobs || []).length,
            worker_pct: (r.worker_split?.t || 0) / Math.max(1, (r.worker_split?.t || 0) + (r.worker_split?.m || 0)),
            p1_first: p1?.frames?.[0] || null,
            p1_total: p1?.render_ms || 0,
            blit_count: r.display_blits?.count || 0,
            blit_max: +(r.display_blits?.max_ms || 0).toFixed(1),
        };
    };
    const by = {};
    for (const run of runs) {
        const m = run.result && !run.error ? metric(run.result) : null;
        by[run.label] = m;
        if (!m) { add(`run:${run.label}`, `${run.label} 完整跑通`, false, run.error); continue; }
        add(`run:${run.label}`, `${run.label} 完整跑通`, m.errors === 0 && m.concurrent_ok,
            `errors=${m.errors} concurrent_ok=${m.concurrent_ok}`);
        if (run.label !== 'baseline') {
            add(`worker:${run.label}`, `${run.label} 全程走 worker 零回退`, m.worker_pct === 1,
                `worker_pct=${m.worker_pct}`);
            add(`main:${run.label}`, `${run.label} 主线程 drawImage < 300ms`, m.draw_ms < 300,
                `${m.draw_count} 次 ${m.draw_ms}ms`);
            add(`loaf:${run.label}`, `${run.label} 渲染阶段 LoAF≥200ms = 0`, m.loaf_render === 0,
                `${m.loaf_render} 条`);
            add(`raf:${run.label}`, `${run.label} rAF 帧饿 = 0`, m.raf_gaps === 0, `${m.raf_gaps} 个`);
        }
    }
    if (by['worker+partial'] && by.baseline) {
        add('partial:first', 'partialFrames 首帧早于整页 2×', by['worker+partial'].p1_first !== null &&
            by['worker+partial'].p1_first < by['worker+partial'].p1_total * 0.5,
            `first=${by['worker+partial'].p1_first}ms total=${by['worker+partial'].p1_total}ms`);
    }
    if (by['worker+partial+paint']) {
        const m = by['worker+partial+paint'];
        add('paint:first', '中间帧上屏首帧 < 1000ms', m.p1_first !== null && m.p1_first < 1000,
            `first=${m.p1_first}ms`);
        add('paint:blit', '显示画布 blit 单次 < 25ms', m.blit_count > 0 && m.blit_max < 25,
            `${m.blit_count} 次 max=${m.blit_max}ms`);
    }
    const b = by.baseline, w = by.worker;
    if (b && w && b.draw_ms > 0) {
        const drop = 1 - w.draw_ms / b.draw_ms;
        add('ab:main-draw', 'worker 化主线程 drawImage 降幅 ≥90%', drop >= 0.9,
            `${b.draw_ms}ms → ${w.draw_ms}ms (-${(drop * 100).toFixed(1)}%)`);
    }
    const failed = assertions.filter((a) => !a.ok);
    console.log('\n================ 完整探针验收矩阵 ================');
    console.log('模式                    主线程drawImage    首帧/整页(ms)   blit            LoAF   帧饿');
    for (const run of runs) {
        const m = by[run.label];
        if (!m) { console.log(`${run.label.padEnd(24)}FAILED: ${run.error}`); continue; }
        const draw = `${m.draw_count}次/${m.draw_ms}ms`;
        const p1 = `${m.p1_first ?? '-'}/${m.p1_total}`;
        const blit = m.blit_count ? `${m.blit_count}次/max${m.blit_max}ms` : '-';
        console.log(`${run.label.padEnd(24)}${draw.padEnd(18)}${p1.padEnd(14)}${blit.padEnd(16)}${String(m.loaf_render).padEnd(6)}${m.raf_gaps}`);
    }
    console.log('\n---- 断言 ----');
    for (const a of assertions) console.log(`  ${a.ok ? 'PASS' : 'FAIL'}  ${a.id.padEnd(22)} ${a.name} (${a.detail})`);
    console.log(`\n合计 ${assertions.length} 项，PASS ${assertions.length - failed.length}，FAIL ${failed.length}`);
    fs.writeFileSync(path.join(TMP, 'image-page-loaf-report.json'),
        JSON.stringify({ pdf: pdfPath, pdfSize, runs, assertions }, null, 2));
    console.log('[probe] 报告: dev-tools/tmp/image-page-loaf-report.json');
    process.exit(failed.length ? 1 : 0);
}

let result = null;
try {
    result = await run_once(args_to_query(argv3), argv3 || 'baseline');
} catch (e) {
    console.error('[probe] FAILED:', e && (e.message || e));
    server.close();
    process.exit(1);
}
server.close();

/* ================= 分析输出 ================= */
console.log(`\n打开 ${result.phases.open_ms}ms，共 ${result.phases.numPages} 页`);
console.log('算子抽样（图像算子最多的页）:');
for (const s of (result.phases.op_counts_top || [])) console.log(`  p${s.page}: ${s.images} 个图像算子${s.err ? ' ERR=' + s.err : ''}`);
console.log(`多图页=${JSON.stringify(result.phases.multi_pages)} 单图页=${JSON.stringify(result.phases.single_pages)}`);

console.log(`\n模式=${result.worker_mode ? 'renderer-worker' : '主线程基线'}${result.partial_mode ? ' + partialFrames' : ''}${result.paint_mode ? ' + 中间帧上屏' : ''} scale=${result.display_scale}${result.hwa ? ' + enableHWA' : ''}`);
if (result.display_blits) console.log(`  显示画布 blit: ${result.display_blits.count} 次 ${result.display_blits.total_ms.toFixed(1)}ms max=${result.display_blits.max_ms.toFixed(1)}ms`);
for (const s of (result.phases.single_render || [])) {
    console.log(`  p${s.page}: render=${s.render_ms}ms (worker=${s.via_worker}) | frames=${JSON.stringify(s.frames || [])} | drawImage ${s.draw_calls} 次 ${s.draw_ms}ms | put ${s.put_ms}ms get ${s.get_ms}ms`);
}

console.log('\n=== 并发（2 display + 2 display-单图 + 6 thumb）===');
const cc = result.phases.concurrent || {};
console.log(`  wall=${cc.wall_ms}ms succeeded=${cc.succeeded} via_worker=${cc.via_worker} thumbs=${result.thumbs} (全程 worker=${(result.worker_split||{}).t||0} / 主线程=${(result.worker_split||{}).m||0})`);
for (const j of (cc.jobs || [])) console.log(`    p${j.page} @${j.scale}: ${j.ms}ms (完成于 +${j.at_done}ms)${j.err ? ' ERR' : ''}`);

console.log('\n=== drawImage 源面积直方图 ===');
for (const b of (result.draw.src_hist || [])) console.log(`  ${b.bucket}: ${b.count} 次 ${b.total_ms}ms`);

console.log('\n=== LoAF 长帧（>=200ms）===');
const loafs = (result.loaf || []).filter((x) => x.dur >= 200);
for (const e of loafs.slice(0, 15)) {
    const top = (e.scripts || []).map((s) => s.dur + 'ms@' + s.inv + (s.fn ? '(' + s.fn + ')' : '')).join(' | ') || '(无脚本)';
    console.log(`  t+${e.at}ms dur=${e.dur} blocking=${e.blocking} script=${e.script} forced=${e.forced} top: ${top}`);
}
console.log(`LoAF 长帧总数=${loafs.length}，最长=${Math.max(0, ...loafs.map((x) => x.dur))}ms`);

console.log('\n=== rAF 帧饿空洞（>200ms）===');
for (const g of (result.phases.raf_gaps || out.raf_gaps || []).slice(0, 15)) console.log(`  t+${g.at}ms gap=${g.gap}ms`);
console.log(`帧饿总数=${(result.phases.raf_gaps || out.raf_gaps || []).length}`);

console.log('\n=== 阶段增量 ===');
for (const d of (result.draw.stage_deltas || [])) {
    const parts = Object.entries(d).filter(([k]) => k !== 'from' && k !== 'to').map(([k, v]) => k + ': ' + v);
    console.log(`  [${d.from} → ${d.to}] ${parts.join('; ') || '(无显著)'}`);
}
console.log('\n=== 全程总计 ===');
for (const [k, v] of Object.entries(result.draw.total || {})) {
    console.log(`  ${k}: ${v.count} 次 ${v.total_ms}ms max=${v.max_ms}ms (${v.max_desc})`);
}
if (!result.ok || (result.errors || []).length) console.log('ERRORS:', JSON.stringify(result.errors));
fs.writeFileSync(path.join(TMP, 'image-page-loaf-result.json'), JSON.stringify(result, null, 2));
console.log('\n[probe] result saved to dev-tools/tmp/image-page-loaf-result.json');
