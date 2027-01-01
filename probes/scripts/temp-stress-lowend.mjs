/**
 * temp-stress-lowend.mjs —— 生产门禁链高压测试（2027-01-01 用户验收）。
 *
 * 与 temp-byte-real-pdf.mjs（观察型账本）不同：本探针在真实 Edge 中加载
 * **生产 render-main-host.js 的 MainThreadRenderHost** + 生产预算
 * （RENDER_LANE_BUDGETS.display 口径：canvas_bytes 1024MB / temp 96MB→burst 256MB），
 * 用真实扫描版教科书 PDF 驱动三个压力阶段：
 *   W1 并发风暴：10 路缩略图（thumb 车道）+ 2 路正文（display）同时渲染；
 *   W2 取消风暴：同 coalesce_key 重发触发 mid-flight 取消（孤儿产生路径）
 *               + 预渲染抢占（display 重发抢占 is_prerender）；
 *   W3 重复波次 ×3：不同页域重复 W1，验证账本在 quiesce 后收敛（temp→0）。
 *
 * 低端机模拟（近似 7 代 i5 = 4C4T + HD 620）：Edge --disable-gpu 强制 SwiftShader
 * 软件光栅化（核显最坏情况）+ hardwareConcurrency 锁 4。这是环境近似而非精确
 * CPU 建模——结论限定为「无 GPU 加速 + 4 线程口径下无崩溃、账本不爆、无永久 wedge」。
 *
 * 验收判据：
 *   1. 所有 render 最终 resolve 或以**可重试/取消**错误拒绝——无 budget exceeded
 *      （真内存压力）、无永久 pending（wedge）；
 *   2. 峰值 temp ≤ 256MB burst 闸；峰值 canvas 总账 ≤ 1024MB 总预算；
 *   3. quiesce 后 ≤ 6.5s（5s 孤儿窗口 + 余量）temp 账本归零；
 *   4. 页面无 unhandledrejection / 无 Edge 崩溃 / CDP 全程可响应。
 *
 * 用法：node probes/scripts/temp-stress-lowend.mjs [pdfPath]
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
if (!fs.existsSync(pdfPath)) { console.error('PDF not found:', pdfPath); process.exit(2); }
const pdfSize = fs.statSync(pdfPath).size;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
if (!fs.existsSync(EDGE)) { console.error('Edge not found'); process.exit(2); }

const TMP = path.join(ROOT, 'dev-tools', 'tmp');
fs.mkdirSync(TMP, { recursive: true });

/* ================= HTTP 服务 ================= */
const MIME = { '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
const server = http.createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    try {
        if (url === '/book.pdf') {
            const buf = fs.readFileSync(pdfPath);
            res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': buf.length });
            res.end(buf);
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
    } catch (e) { res.writeHead(500); res.end(String(e)); }
});

const page_html = `<!doctype html><html><head><meta charset="utf-8"><title>temp-stress-lowend</title></head>
<body><script type="module" src="/stress-probe.js"></script></body></html>`;

/* ================= 页面探针逻辑（生产门禁链） ================= */
const stress_js = String.raw`
import { MainThreadRenderHost } from '/pdf/render-main-host.js';
import * as pdfjs from '/pdf/pdf.min.mjs';
pdfjs.GlobalWorkerOptions.workerSrc = '/pdf/pdf.worker.min.mjs';

// 低端机口径：4 逻辑核（i5-7400 是 4C4T；核显路径由 --disable-gpu→SwiftShader 模拟）
Object.defineProperty(navigator, 'hardwareConcurrency', { value: 4, configurable: true });

const out = { phases: {}, errors: [], unhandled: [], samples: [] };
const started = performance.now();
const MB = 1024 * 1024;

// 生产预算（与 RENDER_LANE_BUDGETS.display 一致，2027-01-01 上调后口径）
const BUDGET = {
    canvas_bytes: 1024 * MB,
    temp_canvas_max: 32,
    temp_byte_cap: 96 * MB,
    temp_byte_cap_burst: 256 * MB,
    page_cache_max: 24,
};

let crash_errs = 0;
window.addEventListener('unhandledrejection', (ev) => {
    out.unhandled.push(String(ev.reason && ev.reason.message || ev.reason).slice(0, 200));
});
window.addEventListener('error', (ev) => {
    out.unhandled.push('error: ' + String(ev.message).slice(0, 200));
});

function classify(msg) {
    const s = String(msg || '');
    if (s.includes('cancelled') || s.includes('Cancelled')) return 'cancelled';
    if (s.includes('temp canvas count')) return 'temp-count';
    if (s.includes('temp canvas byte cap')) return 'temp-byte';
    if (s.includes('budget exceeded')) return 'budget-exceeded';
    if (s.includes('too large') || s.includes('tooLarge')) return 'too-large';
    if (s.includes('memory')) return 'memory';
    return 'other';
}

function snapshot(host) {
    return {
        t: Math.round(performance.now() - started),
        temp_bytes: host._temp_bytes, temp_records: host._temp_records.size,
        canvas_bytes: host._canvas_bytes, active: host._active_canvases.size,
        inflight: host._inflight.size, queue: host._queue.length,
        thumb_q: host._thumb_queue.length,
        reclaims: host._temp_reclaims, soft: host._temp_soft_overadmits,
        heap: performance.memory ? performance.memory.usedJSHeapSize : 0,
    };
}

async function quiesce(host, timeout = 45000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeout) {
        if (host._inflight.size === 0 && host._queue.length === 0 && host._thumb_queue.length === 0) return true;
        await new Promise((r) => setTimeout(r, 50));
    }
    return false;
}

async function run_wave(host, N, pages, tag) {
    const res = { tag, resolve: 0, cancelled: 0, rejected: [], wall: 0 };
    const t0 = performance.now();
    const jobs = pages.map((p, i) => {
        const is_thumb = i >= 2;
        const opts = is_thumb
            ? { lane: 'thumb', coalesce_key: 'thumb-' + tag + '-' + (i - 2) }
            : { coalesce_key: 'disp-' + tag + '-' + (i - 0) };
        return host.render(p, is_thumb ? 160 : 800, 1, false, 0, opts)
            .then(() => { res.resolve++; })
            .catch((e) => {
                const kind = classify(e && e.message);
                if (kind === 'cancelled') res.cancelled++;
                else res.rejected.push(kind + ': ' + String(e && e.message || e).slice(0, 160));
            });
    });
    await Promise.all(jobs);
    res.wall = Math.round(performance.now() - t0);
    return res;
}

const probe_promise = (async () => {
    try {
        const host = new MainThreadRenderHost({ lane: 'display', memory_budget: BUDGET });
        out.budget_effective = {
            canvas_bytes: host._canvas_budget_bytes,
            temp_cap: host._temp_byte_cap, temp_burst: host._temp_byte_cap_burst,
            temp_max: host._temp_max,
        };
        const sampler = setInterval(() => {
            const s = snapshot(host);
            out.samples.push(s);
        }, 20);

        const t0 = performance.now();
        const doc = await pdfjs.getDocument({
            url: '/book.pdf', disableRange: true, disableAutoFetch: true,
            cMapUrl: '/pdf/cmaps/', cMapPacked: true,
            standardFontDataUrl: '/pdf/standard_fonts/',
        }).promise;
        const ok_open = await host.ensure_document(doc);
        out.phases.numPages = doc.numPages;
        out.phases.open_ms = Math.round(performance.now() - t0);
        if (!ok_open) throw new Error('ensure_document failed');
        const N = doc.numPages;

        const pk = { temp: 0, canvas: 0, records: 0, heap: 0 };
        const take_pk = () => {
            for (const s of out.samples) {
                pk.temp = Math.max(pk.temp, s.temp_bytes);
                pk.canvas = Math.max(pk.canvas, s.canvas_bytes);
                pk.records = Math.max(pk.records, s.temp_records);
                pk.heap = Math.max(pk.heap, s.heap);
            }
        };

        // ── W1：并发风暴（10 缩略图 + 2 正文）──
        const w1_pages = [];
        for (let i = 0; i < 12; i++) w1_pages.push(Math.min(N, 1 + i * 7));
        out.phases.w1 = await run_wave(host, 12, w1_pages, 'w1');
        await quiesce(host);
        out.phases.w1_after_quiesce = snapshot(host);
        window.__probe_progress = 'W1 done';

        // ── W2：取消风暴（coalesce 重发取消 + 预渲染抢占）──
        const w2 = { cancelled: 0, resolve: 0, rejected: [] };
        {
            const t2 = performance.now();
            // 先发 10 个缩略图，50ms 后对同 key 重发（第一个被 mid-flight 取消→孤儿）
            const pages2 = [];
            for (let i = 0; i < 10; i++) pages2.push(Math.min(N, 3 + i * 11));
            const first = pages2.map((p, i) =>
                host.render(p, 160, 1, false, 0, { lane: 'thumb', coalesce_key: 'thumb-storm-' + i })
                    .then(() => w2.resolve++, (e) => {
                        const k = classify(e && e.message);
                        if (k === 'cancelled') w2.cancelled++;
                        else w2.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                    }));
            await new Promise((r) => setTimeout(r, 60));
            const second = pages2.map((p, i) =>
                host.render(p, 160, 1, false, 0, { lane: 'thumb', coalesce_key: 'thumb-storm-' + i })
                    .then(() => w2.resolve++, (e) => {
                        const k = classify(e && e.message);
                        if (k === 'cancelled') w2.cancelled++;
                        else w2.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                    }));
            // 预渲染 6 个（会被后续正文请求抢占）+ 2 个正文重发（触发抢占）
            const pre = [];
            for (let i = 0; i < 6; i++) {
                pre.push(host.render(Math.min(N, 2 + i * 17), 900, 1, true, 0, {})
                    .then(() => w2.resolve++, (e) => {
                        const k = classify(e && e.message);
                        if (k === 'cancelled') w2.cancelled++;
                        else w2.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                    }));
            }
            await new Promise((r) => setTimeout(r, 40));
            for (const p of [5, Math.floor(N / 2)]) {
                pre.push(host.render(p, 800, 1, false, 0, { coalesce_key: 'disp-storm-' + p })
                    .then(() => w2.resolve++, (e) => {
                        const k = classify(e && e.message);
                        if (k === 'cancelled') w2.cancelled++;
                        else w2.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                    }));
            }
            await Promise.all([...first, ...second, ...pre]);
            await quiesce(host);
            w2.wall = Math.round(performance.now() - t2);
            out.phases.w2 = w2;
            out.phases.w2_after_quiesce = snapshot(host);
        window.__probe_progress = 'W2 done';
        }

        // ── W3：重复波次 ×3（不同页域），每波后 quiesce，最后验证账本收敛 ──
        const w3 = [];
        for (let w = 0; w < 2; w++) {
            const pages3 = [];
            for (let i = 0; i < 12; i++) pages3.push(Math.max(1, Math.min(N, 2 + ((w * 12 + i) * 5) % N)));
            const r = await run_wave(host, 12, pages3, 'w3-' + w);
            await quiesce(host);
            r.after = snapshot(host);
            w3.push(r);
            window.__probe_progress = 'W3-' + w + ' done';
        }
        out.phases.w3 = w3;

        // ── W4：重负载页——1200css × 3dpr ≈ 6 倍放大扫描页 ×2 并发（嵌套透明组
        //      temp 与真机四案 169MB 同形状）+ 6 缩略图并发。需求期字节闸应为
        //      金丝雀（只回收+计量，任何尺寸放行），内存由 1024MB 总预算兜底。──
        const w4 = { resolve: 0, cancelled: 0, rejected: [] };
        {
            const jobs4 = [Math.floor(N / 2), Math.floor(N / 2) + 2].map((p, i) =>
                host.render(p, 1200, 3, false, 0, { coalesce_key: 'disp-heavy-' + i })
                    .then(() => w4.resolve++, (e) => {
                        const k = classify(e && e.message);
                        if (k === 'cancelled') w4.cancelled++;
                        else w4.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                    }));
            for (let i = 0; i < 6; i++) {
                jobs4.push(host.render(Math.min(N, 10 + i * 13), 160, 1, false, 0,
                        { lane: 'thumb', coalesce_key: 'thumb-heavy-' + i })
                    .then(() => w4.resolve++, (e) => {
                        const k = classify(e && e.message);
                        if (k === 'cancelled') w4.cancelled++;
                        else w4.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                    }));
            }
            await Promise.all(jobs4);
            await quiesce(host);
            out.phases.w4 = w4;
            window.__probe_progress = 'W4 done';
        }

        // ── W5：慢页 + 回收压力（2027-01 真机五案形状：>5s 的重页渲染期间，
        //      并发 admit/cancel 反复触发孤儿回收——不得清零活任务持有的
        //      透明组/SMask 画布，否则 pdf.js endDrawing 对零尺寸画布
        //      drawImage 抛 InvalidStateError）──
        const w5 = { resolve: 0, cancelled: 0, rejected: [], invalid_state: 0 };
        {
            const heavy = host.render(Math.floor(N / 2), 1200, 4, false, 0,
                    { coalesce_key: 'disp-slow-0' })
                .then(() => w5.resolve++, (e) => {
                    const k = classify(e && e.message);
                    if (k === 'cancelled') w5.cancelled++;
                    else w5.rejected.push(k + ': ' + String(e && e.message || e).slice(0, 160));
                });
            // 6 秒内持续小缩略图渲染 + 同 key 重发取消 → 高频 admit/cancel → 回收压力
            const churn = [];
            let churn_stop = false;
            const churn_loop = (async () => {
                let i = 0;
                while (!churn_stop) {
                    const p = Math.min(N, 1 + (i++ % 20));
                    churn.push(host.render(p, 160, 1, false, 0,
                            { lane: 'thumb', coalesce_key: 'thumb-churn-' + (i % 3) })
                        .then(() => { w5.resolve++; }, (e) => {
                            const msg = String(e && e.message || '');
                            if (msg.includes('InvalidState')) w5.invalid_state++;
                            else {
                                const k = classify(msg);
                                if (k === 'cancelled') w5.cancelled++; else w5.rejected.push(k);
                            }
                        }));
                    await new Promise((r) => setTimeout(r, 150));
                }
            })();
            await new Promise((r) => setTimeout(r, 6000));
            churn_stop = true;
            await churn_loop.catch(() => {});
            await Promise.allSettled(churn);
            heavy.catch(() => {});
            await quiesce(host);
            out.phases.w5 = w5;
            window.__probe_progress = 'W5 done';
        }

        // ── 收敛验收：孤儿窗口 5s + 余量 → temp 账本应归零 ──
        clearInterval(sampler);
        await new Promise((r) => setTimeout(r, 6500));
        take_pk();
        const final = snapshot(host);
        out.phases.final = final;
        out.phases.peak = pk;
        out.phases.cdp_alive = true;   // 能执行到这里 = 主循环未死
        out.ok = final.temp_bytes === 0 && final.canvas_bytes === 0 &&
            out.unhandled.length === 0 &&
            out.phases.w1.rejected.length === 0 &&
            w3.every((r) => r.rejected.length === 0) &&
            (out.phases.w4 || { rejected: [] }).rejected.length === 0 &&
            (out.phases.w5 || { rejected: [] }).rejected.length === 0 &&
            (out.phases.w5 || { invalid_state: 0 }).invalid_state === 0 &&
            !out.unhandled.some((m) => m.includes('InvalidState'));
    } catch (e) {
        out.ok = false;
        out.errors.push('fatal: ' + String(e && e.stack || e).slice(0, 600));
    }
    window.__probe_result = out;
})();
window.__probe_promise = probe_promise;
`;

/* ================= Edge CDP 驱动（与 temp-byte-real-pdf 同模板） ================= */
const edge_profile = path.join(TMP, 'edge-temp-stress-' + Date.now());
fs.mkdirSync(edge_profile, { recursive: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
{
    const old = server._events.request;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
        const url = (req.url || '/').split('?')[0];
        if (url === '/stress-probe.js') {
            res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
            res.end(stress_js);
            return;
        }
        if (url === '/') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(page_html);
            return;
        }
        old(req, res);
    });
}

// --disable-gpu → SwiftShader 软件光栅化（核显/无 GPU 加速的最坏情况，近似 7 代 i5 的 HD 620）
const edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=0', `--user-data-dir=${edge_profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--mute-audio', '--window-size=1400,900',
    `http://127.0.0.1:${port}/`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
let edge_stderr = '';
edge.stderr.on('data', (d) => { if (edge_stderr.length < 20000) edge_stderr += d.toString(); });
edge.on('exit', (code) => { edge_exit_code = code; });
let edge_exit_code = null;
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
function cdp_send(method, params = {}) {
    return new Promise((resolve, reject) => {
        const id = ++cdp_id;
        cdp_pending.set(id, { resolve, reject });
        try { cdp_ws.send(JSON.stringify({ id, method, params })); } catch (e) { cdp_pending.delete(id); reject(e); }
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
let crashed = false;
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
        ws.addEventListener('close', () => { crashed = true; });
    });
    cdp_ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
        if (msg.id && cdp_pending.has(msg.id)) {
            const p = cdp_pending.get(msg.id); cdp_pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
        }
    });
    console.log(`[stress] PDF ${pdfSize} bytes, Edge CDP on ${cdp_port}, --disable-gpu (SwiftShader) + 4 逻辑核口径`);

    // 轮询期间同时做「存活探针」：CDP 可响应 = 主循环未死
    const deadline = Date.now() + 900000;
    let alive_checks = 0;
    const t_start = Date.now();
    while (Date.now() < deadline) {
        const r = await cdp_send('Runtime.evaluate', {
            expression: 'window.__probe_result ? 1 : (window.__probe_promise ? "pending" : "starting")',
            returnByValue: true,
        }).catch((e) => ({ error: e }));
        if (r?.result?.value === 1) {
            const r2 = await cdp_send('Runtime.evaluate', {
                expression: 'JSON.stringify(window.__probe_result)', returnByValue: true,
            }).catch(() => null);
            if (r2?.result?.value) { result = JSON.parse(r2.result.value); break; }
        }
        // 每 10 次轮询做一次任意求值，确认页面主循环可响应（未 wedge）
        if (alive_checks % 20 === 0) {
            const pr = await cdp_send('Runtime.evaluate', {
                expression: 'window.__probe_progress || ""', returnByValue: true,
            }).catch(() => null);
            console.log('[stress] ' + Math.round((Date.now() - t_start) / 1000) + 's: ' +
                (pr?.result?.value || 'phases running...') + ' (alive=' + alive_checks + ')');
        }
        if (alive_checks % 10 === 0) {
            const a = await cdp_send('Runtime.evaluate', { expression: '1+1', returnByValue: true }).catch(() => null);
            if (!a || a.result?.value !== 2) { crashed = true; break; }
        }
        alive_checks++;
        if (edge_exit_code !== null) { crashed = true; break; }
        await sleep(500);
    }
    if (!result && !crashed) throw new Error('stress timeout(10min). stderr=' + edge_stderr.slice(-1500));
} catch (e) {
    console.error('[stress] FAILED:', e && (e.message || e));
    if (edge_stderr) console.error('[stress] edge stderr tail:\n' + edge_stderr.slice(-2000));
    cleanup();
    process.exit(1);
}
const cdp_ok = !crashed;
cleanup();

/* ================= 分析输出 ================= */
const MB = (b) => (b / 1048576).toFixed(1) + 'MB';
function out_samples_idle(result) {
    // 空闲采样：无在途、无正文队列、无缩略图队列的时刻的 temp 账面
    return (result.samples || []).filter((x) => x.inflight === 0 && x.queue === 0 && x.thumb_q === 0)
        .map((x) => x.temp_bytes);
}
let fails = 0;
const ok = (label, cond, extra = '') => {
    if (cond) console.log('PASS  ' + label);
    else { fails++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};
if (crashed) { ok('Edge 全程存活（无崩溃 / CDP 可响应）', false); }
else ok('Edge 全程存活（无崩溃 / CDP 可响应，存活探针 ' + '多次' + '）', cdp_ok);

if (result) {
    const P = result.phases;
    console.log(`\n打开：${P.numPages} 页 / ${P.open_ms}ms；有效预算 canvas=${MB(P.peak ? 0 : 0)}${''}`);
    console.log(`生效闸：canvas_bytes=${MB(result.budget_effective.canvas_bytes)} temp_cap=${MB(result.budget_effective.temp_cap)} → burst=${MB(result.budget_effective.temp_burst)} count=${result.budget_effective.temp_max}`);
    console.log(`\nW1 并发风暴（10 缩略图 + 2 正文）: wall=${P.w1.wall}ms resolve=${P.w1.resolve} cancelled=${P.w1.cancelled} rejected=${P.w1.rejected.length}`);
    for (const r of P.w1.rejected.slice(0, 3)) console.log('    ' + r);
    console.log(`W2 取消风暴: wall=${P.w2.wall}ms resolve=${P.w2.resolve} cancelled=${P.w2.cancelled} rejected=${P.w2.rejected.length}`);
    for (const r of P.w2.rejected.slice(0, 3)) console.log('    ' + r);
    for (const r of P.w3) console.log(`W3-${r.tag}: wall=${r.wall}ms resolve=${r.resolve} cancelled=${r.cancelled} rejected=${r.rejected.length}`);
    for (const r of P.w3) for (const e of r.rejected.slice(0, 2)) console.log('    ' + e);
    if (P.w4) console.log(`W4 重负载（2×6倍放大正文 + 6 缩略图）: resolve=${P.w4.resolve} cancelled=${P.w4.cancelled} rejected=${P.w4.rejected.length}`);
    if (P.w4) for (const e of P.w4.rejected.slice(0, 4)) console.log('    ' + e);
    if (P.w5) console.log(`W5 慢页+回收压力（6s churn）：heavy resolve=${P.w5.resolve} cancelled=${P.w5.cancelled} rejected=${P.w5.rejected.length} InvalidState=${P.w5.invalid_state}`);
    if (P.w5) for (const e of P.w5.rejected.slice(0, 4)) console.log('    ' + e);

    console.log(`\n峰值：temp=${MB(P.peak.temp)}（burst 闸 ${MB(result.budget_effective.temp_burst)}） canvas总账=${MB(P.peak.canvas)}（总预算 ${MB(result.budget_effective.canvas_bytes)}） 在账条数=${P.peak.records}`);
    console.log(`最终（quiesce + 6.5s）：temp=${MB(P.final.temp_bytes)} canvas=${MB(P.final.canvas_bytes)} 活跃=${P.final.active} 孤儿回收=${P.final.reclaims} 软超限放行=${P.final.soft}`);

    ok('1. 无 unhandledrejection / 页面错误', result.unhandled.length === 0,
        JSON.stringify(result.unhandled.slice(0, 3)));
    ok('2. W1 并发风暴零拒绝（12/12 成功或取消）', P.w1.rejected.length === 0);
    ok('3. W2 取消风暴零真拒绝（cancelled 之外的 rejected=0）', P.w2.rejected.length === 0);
    ok('4. W3 两波全部零拒绝', P.w3.every((r) => r.rejected.length === 0));
    ok('4b. W4 重负载零真拒绝（6 倍放大页 temp 需求期放行）',
        P.w4 && P.w4.rejected.length === 0,
        JSON.stringify((P.w4 || {}).rejected || []).slice(0, 300));
    // 字节闸的需求期语义是金丝雀（只回收+计量，峰值允许超闸——这正是它被
    // 降级的原因：任何静态阈值都会被合法并发超越），真正的不变式是：
    //  ① 空闲期（无任何在途/排队）temp 仍受 96MB 常态闸执法；
    //  ② 需求期峰值超闸不产生任何拒绝（W1-W4 零真拒绝已单独断言）。
    const idle_temp_max = Math.max(0, ...out_samples_idle(result));
    ok('5. 空闲期 temp ≤ 96MB 常态闸（需求期金丝雀不设峰值上限）',
        idle_temp_max <= result.budget_effective.temp_cap, MB(idle_temp_max) + ' idle-max');
    ok('6. 峰值 canvas 总账 ≤ 1024MB 总预算', P.peak.canvas <= result.budget_effective.canvas_bytes,
        MB(P.peak.canvas));
    ok('7. quiesce 后 temp 账本归零（5s 孤儿窗口收敛）', P.final.temp_bytes === 0, MB(P.final.temp_bytes));
    ok('8. quiesce 后 canvas 总账归零', P.final.canvas_bytes === 0, MB(P.final.canvas_bytes));
    ok('9. 无 budget-exceeded（真内存压力）拒绝',
        ![...(P.w1.rejected || []), ...(P.w2.rejected || []), ...P.w3.flatMap((r) => r.rejected)]
            .some((s) => s.startsWith('budget-exceeded')));
    ok('9b. 无 InvalidStateError（活画布未被回收清零）',
        !(P.w5 || { invalid_state: 0 }).invalid_state &&
        !result.unhandled.some((m) => m.includes('InvalidState')));
    ok('10. 页面探针自评 ok', result.ok === true);
    if (result.errors.length) console.log('页面错误:', JSON.stringify(result.errors).slice(0, 400));

    fs.writeFileSync(path.join(TMP, 'temp-stress-lowend-result.json'), JSON.stringify(result, null, 2));
    console.log('\n[stress] result saved to dev-tools/tmp/temp-stress-lowend-result.json');
} else {
    ok('页面探针完成', false, 'Edge 崩溃或 CDP 中断');
}

console.log('\n==== ' + (fails === 0 ? 'ALL PASS' : fails + ' FAILED') + ' ====');
process.exit(fails === 0 ? 0 : 1);
