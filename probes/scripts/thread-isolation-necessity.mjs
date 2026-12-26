/**
 * 线程隔离必要性探针（诊断工具，不入库；位于 gitignored dev-tools/）。
 *
 * 在真实 Chromium/Edge 中以托管页面运行真实应用模块，采集线程隔离候选点的证据：
 *   1. 打开文档并 ensure_document 后，在没有任何 render / is_prerender / measure 请求时，
 *      预取 Worker 是否仍被创建并打开第二份 pdfDoc；耗时多少、发起多少 Range 请求、字节多少；
 *   2. 预取 render-worker.js 内部是否真的再派生一条 pdf.worker.min.mjs JS 线程
 *      （通过 CDP Target 快照确认，而不是读源码推断）；
 *   3. measure 路由：已就绪后 mgr.measure() 走预取 worker 与直接走显示车道（共享 pdfDoc）
 *      的请求次数/耗时差异；
 *   4. MaintenanceWorkerHost：真实维护 Worker 对批注 JSON 的 stringify/parse
 *      与主线程同步 JSON 的耗时、主线程同步阻塞（postMessage 克隆 + 回包反序列化）对比。
 *
 * 用法：
 *   node dev-tools/probes/thread-isolation-necessity.mjs [pdfPath] [label]
 * 默认使用 dev-tools/tmp/probe-medium.pdf。
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const TMP = path.join(ROOT, 'dev-tools', 'tmp');
fs.mkdirSync(TMP, { recursive: true });

const pdfPath = path.resolve(process.argv[2] || path.join(TMP, 'probe-medium.pdf'));
const label = process.argv[3] || path.basename(pdfPath).replace(/\.pdf$/i, '');
if (!fs.existsSync(pdfPath)) {
    console.error('PDF not found:', pdfPath);
    process.exit(2);
}
const pdfSize = fs.statSync(pdfPath).size;
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
if (!fs.existsSync(EDGE)) {
    console.error('Edge not found:', EDGE);
    process.exit(2);
}

const MIME = {
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.wasm': 'application/wasm',
    '.icc': 'application/vnd.iccprofile',
    '.bcmap': 'application/octet-stream',
    '.pfb': 'application/octet-stream',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
};

function mime_of(p) {
    return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

/* ================= HTTP 托管服务器 ================= */
const stream_stats = {
    total_requests: 0,
    range_requests: 0,
    full_requests: 0,
    bytes_sent_total: 0,
    active: 0,
    last_ranges: [],
};
const http_request_log = [];
let active_ranges = new Map();
const marks = [];
const mark_snapshots = {};
const page_html = `<!doctype html><html data-mode="light"><head><meta charset="utf-8">
<title>thread-isolation-necessity</title></head><body>
<script type="module" src="/probe.js"></script>
</body></html>`;

function read_body(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

let on_result = null;
let result_payload = null;

const server = http.createServer(async (req, res) => {
    try {
        const u = new URL(req.url, 'http://127.0.0.1');
        const p = decodeURIComponent(u.pathname);
        if (p === '/') {
            res.writeHead(200, { 'Content-Type': page_html ? 'text/html; charset=utf-8' : 'text/plain' });
            res.end(page_html);
            return;
        }
        if (p === '/probe.js') {
            const src = fs.readFileSync(path.join(HERE, 'thread-isolation-necessity.page.js'));
            res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(src);
            return;
        }
        if (p === '/info') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ size: pdfSize, path: pdfPath, label }));
            return;
        }
        if (p === '/stats') {
            const body = JSON.stringify({
                active: stream_stats.active,
                count: stream_stats.total_requests,
                bytes: stream_stats.bytes_sent_total,
                range_requests: stream_stats.range_requests,
                full_requests: stream_stats.full_requests,
                unique_ranges: active_ranges.size,
                ranges: [...active_ranges.values()].slice(-80),
            });
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(body);
            return;
        }
        if (p === '/mark') {
            const name = u.searchParams.get('name') || '';
            const page_t = Number(u.searchParams.get('t') || 0);
            marks.push({ name, page_t, wall: Date.now() });
            mark_snapshots[name] = mark_snapshots[name] || {};
            mark_snapshots[name].targets = await capture_targets();
            marks[marks.length - 1].stats = {
                total: stream_stats.total_requests,
                range: stream_stats.range_requests,
                full: stream_stats.full_requests,
                bytes: stream_stats.bytes_sent_total,
                active: stream_stats.active,
                unique_ranges: active_ranges.size,
            };
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, workers: mark_snapshots[name].targets.worker_urls }));
            return;
        }
        if (p === '/result') {
            const buf = await read_body(req);
            result_payload = JSON.parse(buf.toString('utf8'));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
            if (on_result) on_result(result_payload);
            return;
        }
        if (p === '/doc.pdf') {
            const range = req.headers.range;
            stream_stats.total_requests++;
            stream_stats.active++;
            let start = 0;
            let end = pdfSize - 1;
            let status = 200;
            const headers = {
                'Content-Type': 'application/pdf',
                'Accept-Ranges': 'bytes',
                'Cache-Control': 'no-store',
            };
            let partial = false;
            if (typeof range === 'string') {
                const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
                if (m) {
                    partial = true;
                    stream_stats.range_requests++;
                    if (m[1] !== '') {
                        start = Number(m[1]);
                        end = m[2] !== '' ? Math.min(Number(m[2]), pdfSize - 1) : pdfSize - 1;
                    } else {
                        // bytes=-N
                        const n = Number(m[2]);
                        start = Math.max(0, pdfSize - n);
                        end = pdfSize - 1;
                    }
                    if (!(start >= 0 && start <= end && start < pdfSize)) {
                        stream_stats.active--;
                        res.writeHead(416, { 'Content-Range': `bytes */${pdfSize}` });
                        res.end();
                        return;
                    }
                    status = 206;
                    headers['Content-Range'] = `bytes ${start}-${end}/${pdfSize}`;
                }
            } else {
                stream_stats.full_requests++;
            }
            const len = end - start + 1;
            http_request_log.push({
                path: p,
                method: req.method,
                range: range || null,
                status,
                start,
                end,
                len,
                at: Date.now(),
            });
            headers['Content-Length'] = String(len);
            active_ranges.set(`${start}-${end}`, { start, end, len, at: Date.now() });
            let sent = 0;
            res.writeHead(status, headers);
            if (req.method === 'HEAD') {
                stream_stats.active--;
                res.end();
                return;
            }
            const stream = fs.createReadStream(pdfPath, { start, end });
            stream.on('data', (chunk) => {
                sent += chunk.length;
                stream_stats.bytes_sent_total += chunk.length;
            });
            stream.on('error', () => {
                try { res.destroy(); } catch (_) {}
            });
            stream.on('end', () => {
                stream_stats.active = Math.max(0, stream_stats.active - 1);
            });
            res.on('close', () => {
                if (!stream.destroyed) stream.destroy();
                if (!res.writableEnded) stream_stats.active = Math.max(0, stream_stats.active - 1);
            });
            stream.pipe(res);
            return;
        }
        if (p.startsWith('/src/')) {
            const rel = p.slice('/src/'.length);
            const abs = path.resolve(ROOT, 'src', rel);
            if (!abs.startsWith(path.resolve(ROOT, 'src') + path.sep) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
                res.writeHead(404);
                res.end('not found');
                return;
            }
            const st = fs.statSync(abs);
            if (!p.includes('pdf.worker') && !p.includes('render-worker') && !p.includes('maintenance-worker')) {
                // 普通脚本/资源请求不记详情，避免日志噪声；worker 脚本必须记录。
            } else {
                http_request_log.push({ path: p, method: req.method, kind: 'script', at: Date.now() });
            }
            res.writeHead(200, {
                'Content-Type': mime_of(abs),
                'Content-Length': st.size,
                'Cache-Control': 'no-store',
            });
            fs.createReadStream(abs).pipe(res);
            return;
        }
        if (p === '/favicon.ico') {
            res.writeHead(204);
            res.end();
            return;
        }
        res.writeHead(404);
        res.end('not found');
    } catch (e) {
        try {
            res.writeHead(500);
            res.end(String(e && e.stack || e));
        } catch (_) {}
    }
});

/* ================= CDP 目标跟踪 ================= */
let cdp_ws = null;
let cdp_seq = 0;
const cdp_pending = new Map();
const targets = new Map(); // targetId -> targetInfo
const target_events = [];
const worker_urls_live = new Map(); // targetId -> url
let target_poll = null;

function cdp_send(method, params = {}) {
    if (!cdp_ws || cdp_ws.readyState !== 1) return Promise.reject(new Error('cdp not open'));
    const id = ++cdp_seq;
    return new Promise((resolve, reject) => {
        cdp_pending.set(id, { resolve, reject });
        try {
            cdp_ws.send(JSON.stringify({ id, method, params }));
        } catch (e) {
            cdp_pending.delete(id);
            reject(e);
        }
    });
}

function apply_target_info(info) {
    targets.set(info.targetId, info);
    if (info.type === 'worker' || info.type === 'service_worker' || info.type === 'shared_worker') {
        worker_urls_live.set(info.targetId, info.url || '');
    } else {
        worker_urls_live.delete(info.targetId);
    }
}

function snapshot_targets_now() {
    const all = [...targets.values()].map((t) => ({ type: t.type, url: t.url || '', title: t.title || '', attached: !!t.attached }));
    const workers = all.filter((t) => t.type === 'worker' || t.type === 'service_worker' || t.type === 'shared_worker');
    const counts = {};
    for (const w of workers) {
        const base = (w.url.split('/').pop() || w.url).split('?')[0];
        counts[base] = (counts[base] || 0) + 1;
    }
    return {
        count: workers.length,
        counts,
        worker_urls: workers.map((w) => w.url),
        targets: all,
    };
}

async function capture_targets() {
    try {
        const r = await cdp_send('Target.getTargets');
        if (Array.isArray(r?.targetInfos)) {
            const ids = new Set();
            for (const info of r.targetInfos) {
                ids.add(info.targetId);
                apply_target_info(info);
            }
            for (const id of [...targets.keys()]) {
                if (!ids.has(id)) {
                    targets.delete(id);
                    worker_urls_live.delete(id);
                }
            }
        }
    } catch (_) {}
    return snapshot_targets_now();
}

function connect_cdp(ws_url) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(ws_url);
        cdp_ws = ws;
        let opened = false;
        ws.addEventListener('open', async () => {
            opened = true;
            try {
                ws.addEventListener('message', (ev) => {
                    let msg;
                    try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
                    if (msg.id && cdp_pending.has(msg.id)) {
                        const p = cdp_pending.get(msg.id);
                        cdp_pending.delete(msg.id);
                        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                        else p.resolve(msg.result);
                        return;
                    }
                    if (msg.method === 'Target.targetCreated' && msg.params?.targetInfo) {
                        const info = msg.params.targetInfo;
                        apply_target_info(info);
                        target_events.push({ ev: 'created', at: Date.now(), type: info.type, url: info.url || '' });
                    } else if (msg.method === 'Target.targetInfoChanged' && msg.params?.targetInfo) {
                        const info = msg.params.targetInfo;
                        apply_target_info(info);
                    } else if (msg.method === 'Target.targetDestroyed' && msg.params?.targetId) {
                        const id = msg.params.targetId;
                        const old = targets.get(id);
                        if (old) {
                            target_events.push({ ev: 'destroyed', at: Date.now(), type: old.type, url: old.url || '' });
                        }
                        targets.delete(id);
                        worker_urls_live.delete(id);
                    }
                });
                await cdp_send('Target.setDiscoverTargets', { discover: true });
                await capture_targets();
                target_poll = setInterval(() => { capture_targets().catch(() => {}); }, 50);
                resolve();
            } catch (e) {
                reject(e);
            }
        });
        ws.addEventListener('error', (e) => {
            if (!opened) reject(new Error('cdp websocket error'));
        });
    });
}

/* ================= 启动 Edge ================= */
function get_free_port() {
    return new Promise((resolve, reject) => {
        const s = net.createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const port = s.address().port;
            s.close(() => resolve(port));
        });
    });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait_file(p, timeout_ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout_ms) {
        if (fs.existsSync(p)) return true;
        await sleep(50);
    }
    return false;
}
async function wait_fetch_json(url, timeout_ms) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout_ms) {
        try {
            const r = await fetch(url);
            if (r.ok) return await r.json();
        } catch (_) {}
        await sleep(100);
    }
    return null;
}

const edge_profile = path.join(TMP, 'edge-thread-isolation-' + label.replace(/[^\w.-]+/g, '_'));
fs.rmSync(edge_profile, { recursive: true, force: true });
fs.mkdirSync(edge_profile, { recursive: true });

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const http_port = server.address().port;
const page_url = `http://127.0.0.1:${http_port}/`;
console.log(`[probe] serving ${pdfPath} (${pdfSize} bytes) at ${page_url}`);

const edge_args = [
    '--headless=new',
    '--disable-gpu',
    '--remote-debugging-port=0',
    '--do-not-de-elevate',
    `--user-data-dir=${edge_profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--mute-audio',
    '--window-size=1400,900',
    '--enable-logging=stderr',
    '--v=0',
    page_url,
];
const edge = spawn(EDGE, edge_args, { stdio: ['ignore', 'ignore', 'pipe'] });
let edge_stderr = '';
edge.stderr.on('data', (d) => {
    if (edge_stderr.length < 20000) edge_stderr += d.toString();
});
let edge_exited = false;
edge.on('exit', () => { edge_exited = true; });

function cleanup_edge() {
    try { if (target_poll) clearInterval(target_poll); } catch (_) {}
    // 首选 CDP 优雅关闭（若 Edge 因去提权自重启，spawn 的 pid 可能已不是浏览器主进程）。
    try { cdp_send('Browser.close'); } catch (_) {}
    try { cdp_ws?.close(); } catch (_) {}
    try {
        if (!edge_exited && edge.pid) {
            execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' });
        }
    } catch (_) {}
    // 兜底：按本探针专用 user-data-dir 清理（不碰用户正常 Edge）。
    try {
        const ps = `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${edge_profile.replace(/'/g, "''")}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { stdio: 'ignore', timeout: 10000 });
    } catch (_) {}
    try { server.close(); } catch (_) {}
}

let result = null;
try {
    const devtools_port_file = path.join(edge_profile, 'DevToolsActivePort');
    const got = await wait_file(devtools_port_file, 20000);
    if (!got) throw new Error('Edge did not write DevToolsActivePort. stderr=' + edge_stderr.slice(-2000));
    let cdp_port = null;
    for (let i = 0; i < 60; i++) {
        try {
            const lines = fs.readFileSync(devtools_port_file, 'utf8').split(/\r?\n/);
            if (lines[0] && Number(lines[0]) > 0) { cdp_port = Number(lines[0]); break; }
        } catch (_) {}
        await sleep(50);
    }
    if (!cdp_port) throw new Error('Could not read CDP port');
    const ver = await wait_fetch_json(`http://127.0.0.1:${cdp_port}/json/version`, 10000);
    if (!ver?.webSocketDebuggerUrl) throw new Error('No CDP browser websocket');
    await connect_cdp(ver.webSocketDebuggerUrl);
    console.log(`[probe] Edge ${ver.Browser} CDP on ${cdp_port}`);

    // 等待页面提交 result（页面内各阶段有超时，总预算给足）。
    const deadline = Date.now() + 180000;
    while (!result_payload && Date.now() < deadline) {
        if (edge_exited) {
            // Edge 可能把浏览器主进程交给子进程后自身退出；只要 CDP 仍在就不算失败。
            const alive = cdp_ws && cdp_ws.readyState === 1;
            if (!alive) throw new Error('Edge exited before result. stderr=' + edge_stderr.slice(-4000));
        }
        await sleep(100);
    }
    if (!result_payload) throw new Error('Probe timeout waiting for /result. stderr=' + edge_stderr.slice(-3000));
    result = result_payload;
} catch (e) {
    console.error('[probe] FAILED:', e && (e.stack || e.message));
    if (edge_stderr) console.error('[probe] edge stderr tail:\n' + edge_stderr.slice(-3000));
    cleanup_edge();
    process.exitCode = 1;
}
if (!result) {
    // already logged/exit code set in catch
} else {
    const final_targets = await capture_targets().catch(() => snapshot_targets_now());
    cleanup_edge();

    const cdp_summary = {
        final_workers: final_targets.worker_urls,
        mark_snapshots: Object.fromEntries(Object.entries(mark_snapshots).map(([k, v]) => [k, {
            count: v.targets?.count ?? 0,
            counts: v.targets?.counts ?? {},
            worker_urls: v.targets?.worker_urls ?? [],
        }])),
        worker_events: target_events.filter((e) => e.type === 'worker' || e.type === 'service_worker' || e.type === 'shared_worker'),
    };
    const delta_stats = (a, b) => {
        if (!a?.stats || !b?.stats) return null;
        return {
            requests: b.stats.total - a.stats.total,
            range_requests: b.stats.range - a.stats.range,
            full_requests: b.stats.full - a.stats.full,
            bytes: b.stats.bytes - a.stats.bytes,
        };
    };
    const mark_named = (name) => marks.find((m) => m.name === name);
    const http_segments = {};
    for (const kind of ['prefetch', 'display']) {
        const p = 'pdf-' + kind;
        const before = mark_named(p + '-before-main-open');
        const main_done = mark_named(p + '-after-main-open-quiet');
        const ready = mark_named(p + '-prefetch-ready');
        const closed = mark_named(p + '-closed');
        const scriptLoads = http_request_log
            .filter((q) => q.kind === 'script' && q.at >= before.wall && q.at <= closed.wall)
            .map((q) => path.basename(q.path));
        const script_counts = {};
        for (const f of scriptLoads) script_counts[f] = (script_counts[f] || 0) + 1;
        http_segments[kind] = {
            main_open: delta_stats(before, main_done),
            prefetch_open_before_any_render_or_measure: delta_stats(main_done, ready),
            worker_script_loads: scriptLoads,
            worker_script_counts: script_counts,
        };
    }
    const maintenance_summary = (result.maintenance?.cases || []).map((c) => {
        const post = c.worker?.post_total_ms ?? null;
        const gap = c.worker?.gap_total_ms ?? null;
        const worker_main_block_ms = (post != null && gap != null) ? post + gap : null;
        const direct = c.direct?.total_ms ?? null;
        return {
            label: c.label,
            actual_bytes: c.actual_bytes,
            direct_ms: direct,
            worker_post_call_ms: post,
            worker_reply_gap_ms: gap,
            worker_main_thread_block_ms: worker_main_block_ms,
            worker_wall_ms: c.worker?.wall_total_ms ?? null,
            main_block_ratio_vs_direct: (worker_main_block_ms != null && direct > 0)
                ? +(worker_main_block_ms / direct).toFixed(2) : null,
            wall_ratio_vs_direct: (c.worker?.wall_total_ms != null && direct > 0)
                ? +(c.worker.wall_total_ms / direct).toFixed(2) : null,
        };
    });
    const analysis = {
        http_segments,
        maintenance_summary,
        cdp_dedicated_worker_targets_at_marks: Object.fromEntries(
            Object.entries(cdp_summary.mark_snapshots).map(([k, v]) => [k, v.counts])
        ),
        nested_pdf_worker_evidence: Object.fromEntries(
            Object.entries(http_segments).map(([k, v]) => [k, {
                pdf_worker_script_loads: v.worker_script_counts['pdf.worker.min.mjs'] || 0,
                render_worker_script_loads: v.worker_script_counts['render-worker.js'] || 0,
            }])
        ),
    };
    const out = {
        label,
        pdf_path: pdfPath,
        pdf_size: pdfSize,
        page_ok: result.ok,
        page_error: result.ok ? null : result.error,
        page_partial: result.ok ? null : result.partial,
        marks: marks,
        http_requests: http_request_log,
        cdp: cdp_summary,
        analysis,
        http_ranges_total: stream_stats.total_requests,
        http_range_requests: stream_stats.range_requests,
        http_full_requests: stream_stats.full_requests,
        http_bytes_sent: stream_stats.bytes_sent_total,
        pdf_scenarios: result.pdf_scenarios,
        maintenance: result.maintenance,
    };
    const outPath = path.join(TMP, `thread-isolation-result-${label.replace(/[^\w.-]+/g, '_')}.json`);
    fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
    console.log('[probe] wrote', outPath);
    if (!result.ok) {
        console.error('[probe] page rejected:', result.error);
        process.exitCode = 1;
    } else {
        const scenario_brief = Object.fromEntries(Object.entries(result.pdf_scenarios || {}).map(([k, v]) => [k, {
            pages: v.pages,
            env: v.env,
            ensure_ok: v.ensure_ok,
            ensure_ms: v.ensure_ms,
            prefetch_host_created_immediately: v.prefetch_host_created_immediately,
            prefetch_ready_immediately: v.prefetch_ready_immediately,
            prefetch_open_wait_ms: v.prefetch_open_wait_ms,
            prefetch_open_on_demand: v.prefetch_open_on_demand,
            prefetch_render_worker_created_before_measure: v.prefetch_render_worker_created_before_measure,
            render_requests_before_measure: v.render_requests_before_measure,
            measure_summary: v.measure_summary,
            measure_sent_to_prefetch_worker: v.measure_sent_to_prefetch_worker,
            measure_batches: v.measure_batches,
        }]));
        console.log(JSON.stringify({
            label,
            pdf_size: pdfSize,
            analysis,
            scenarios: scenario_brief,
            maintenance: {
                available: result.maintenance?.available,
                worker_created: result.maintenance?.worker_created,
                worker_messages: result.maintenance?.worker_messages,
            },
        }, null, 2));
    }
}
