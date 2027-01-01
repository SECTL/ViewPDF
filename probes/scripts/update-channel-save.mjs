/**
 * update-channel-save.mjs —— 更新通道保存链路的真实 DOM 验收探针。
 *
 * 在真实 Edge 中加载真实 settings-panel.js 标记 + settings.js，mock Tauri IPC
 * （update_http_get 立即返回空，避免外网等待），验证：
 *   1. 点击「预发布版」→ settings_save_all 落盘 { updateChannel: 'prerelease' }
 *   2. i18n.render_page_texts() 重刷静态文案后，选中文案仍为「预发布版」
 *   3. 重开更新页 / 重新 settings_load_all（模拟重启）后回显仍为「预发布版」
 *   4. 保存失败时弹出提示且回显回已保存通道，不发新通道的检查请求
 *
 * 用法：node probes/scripts/update-channel-save.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const APP = path.join(ROOT, 'src');
const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const TMP = path.join(ROOT, 'dev-tools', 'tmp');
fs.mkdirSync(TMP, { recursive: true });
if (!fs.existsSync(EDGE)) { console.error('Edge not found'); process.exit(2); }

const MIME = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const file = path.join(APP, decodeURIComponent(u.pathname === '/' ? 'index.html' : u.pathname));
    if (!file.startsWith(APP) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404); res.end('not found'); return;
    }
    res.writeHead(200, { 'Content-Type': (MIME[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8' });
    fs.createReadStream(file).pipe(res);
});

const probeHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>channel probe</title></head><body>
<div class="main-function"></div>
<script>
window.__probe = { calls: [], store: { updateChannel: 'stable' }, failNextSave: false, result: null };
const P = window.__probe;
window.__TAURI__ = {
  core: {
    invoke: async (cmd, args) => {
      P.calls.push({ cmd, args: args ? JSON.parse(JSON.stringify(args)) : null });
      if (cmd === 'settings_fetch_all') return { settings: { ...P.store } };
      if (cmd === 'settings_save_all') {
        if (P.failNextSave) { P.failNextSave = false; throw new Error('mock save failure'); }
        Object.assign(P.store, args.settings);
        return null;
      }
      if (cmd === 'update_http_get') return { status: 404, body: { error: 'not_found', channel: 'prerelease' } };
      return null;
    }
  },
  event: { listen: async () => () => {}, emit: async () => {} }
};
window.main_save_settings_patch = async (patch) => {
  try { await window.__TAURI__.core.invoke('settings_save_all', { settings: patch }); }
  catch (e) { console.error('save failed', e); return false; }
  return true;
};
window.main_invalidate_stroke_geometry_caches = () => {};
// 复刻 i18n.render_page_texts() 对静态 data-i18n 节点的行为
window.__i18n_refresh = () => {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const k = el.getAttribute('data-i18n');
    if (k === 'settings.channelStable') el.textContent = '正式版';
    if (k === 'settings.channelPrerelease') el.textContent = '预发布版';
  });
};
(async () => {
  try {
    const { SETTINGS_PANEL_HTML } = await import('/modules/settings/settings-panel.js');
    const tpl = document.createElement('template');
    tpl.innerHTML = SETTINGS_PANEL_HTML;
    document.querySelector('.main-function').appendChild(tpl.content.firstElementChild);
    const m = await import('/modules/settings/settings.js');
    await m.init_settings_panel();
    await new Promise(r => setTimeout(r, 100));

    const snap = (tag) => {
      const selected = document.getElementById('updateChannelSelected');
      const chosen = document.querySelector('#updateChannelOptions .sp-select-option.sp-selected');
      return { tag, store: P.store.updateChannel, selectedText: selected?.textContent,
               chosenValue: chosen?.dataset.value,
               staticI18n: selected?.getAttribute('data-i18n') || null };
    };
    const out = { states: [], calls: [], errors: [], checks: [] };
    const ck = (name, cond, detail) => out.checks.push({ name, pass: !!cond, detail });
    out.states.push(snap('initial'));

    document.getElementById('btnUpdate').click();
    await new Promise(r => setTimeout(r, 80));
    out.states.push(snap('after-open-update'));

    // 展开下拉（portal 到 body）→ 点预发布版
    document.getElementById('updateChannelSelected').click();
    await new Promise(r => setTimeout(r, 40));
    const pre = document.querySelector('#updateChannelOptions .sp-select-option[data-value="prerelease"]');
    out.preInBody = pre ? pre.closest('body') === document.body : false;
    pre.click();
    await new Promise(r => setTimeout(r, 120));
    out.states.push(snap('after-click-prerelease'));

    window.__i18n_refresh();
    out.states.push(snap('after-i18n-refresh'));

    document.getElementById('btnUpdate').click();
    await new Promise(r => setTimeout(r, 80));
    out.states.push(snap('after-reopen-update'));

    // 模拟重启：重新从磁盘读取并回显
    const r = await window.__TAURI__.core.invoke('settings_fetch_all');
    P.store = { ...r.settings };
    window.__i18n_refresh();
    out.states.push(snap('after-reload-settings'));

    // 保存失败：点正式版 → 应提示并回显回 prerelease
    P.failNextSave = true;
    const beforeDialogs = document.querySelectorAll('.sp-settings-dialog-overlay').length;
    document.getElementById('updateChannelSelected').click();
    await new Promise(r => setTimeout(r, 40));
    const stable = document.querySelector('#updateChannelOptions .sp-select-option[data-value="stable"]');
    stable.click();
    await new Promise(r => setTimeout(r, 120));
    out.states.push(snap('after-failed-save'));
    out.failDialogShown = document.querySelectorAll('.sp-settings-dialog-overlay').length > beforeDialogs;

    out.calls = P.calls;
    const byTag = (t) => out.states.find(s => s.tag === t);
    const saveCalls = P.calls.filter(c => c.cmd === 'settings_save_all');
    ck('1 选中文案不挂静态 data-i18n', byTag('initial').staticI18n === null);
    ck('2 点击预发布版写入 settings_save_all', saveCalls.some(c => c.args?.settings?.updateChannel === 'prerelease'));
    ck('3 保存后磁盘与 UI 一致', byTag('after-click-prerelease').store === 'prerelease' && byTag('after-click-prerelease').selectedText === '预发布版');
    ck('4 i18n 重刷后文案不回退', byTag('after-i18n-refresh').selectedText === '预发布版');
    ck('5 重开更新页回显正确', byTag('after-reopen-update').selectedText === '预发布版');
    ck('6 重启重载后回显正确', byTag('after-reload-settings').selectedText === '预发布版' && byTag('after-reload-settings').chosenValue === 'prerelease');
    ck('7 保存失败弹出提示', out.failDialogShown);
    ck('8 保存失败回显回已保存通道', byTag('after-failed-save').store === 'prerelease' && byTag('after-failed-save').selectedText === '预发布版');
    ck('9 保存失败不按未保存通道重查', !P.calls.slice(P.calls.findIndex(c => c.cmd === 'settings_save_all' && c.args.settings.updateChannel === 'stable')).some(c => c.cmd === 'update_http_get' && c.args && String(c.args.url).includes('channel=stable')));
    P.result = out;
  } catch (e) { P.result = { error: String(e && e.stack || e), checks: [] }; }
})();
</script></body></html>`;
server_listener_patch: {
    const old = server.listeners('request');
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
        if (new URL(req.url, 'http://127.0.0.1').pathname === '/__probe.html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(probeHtml);
            return;
        }
        for (const fn of old) fn(req, res);
    });
}

const edge_profile = path.join(TMP, 'edge-channel-' + Date.now());
fs.mkdirSync(edge_profile, { recursive: true });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const edge = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=0', `--user-data-dir=${edge_profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--disable-background-networking', '--mute-audio',
    `http://127.0.0.1:${port}/__probe.html`,
], { stdio: ['ignore', 'ignore', 'pipe'] });
let edge_stderr = '';
edge.stderr.on('data', (d) => { if (edge_stderr.length < 20000) edge_stderr += d.toString(); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function wait_file(f, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { if (fs.existsSync(f)) return true; } catch (_) {} await sleep(100); }
    return false;
}
async function wait_json(url, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) { try { const r = await fetch(url); if (r.ok) return await r.json(); } catch (_) {} await sleep(150); }
    return null;
}
let cdp_ws = null, cdp_id = 0;
const cdp_pending = new Map();
function cdp_send(method, params = {}) {
    return new Promise((resolve, reject) => {
        const id = ++cdp_id;
        cdp_pending.set(id, { resolve, reject });
        try { cdp_ws.send(JSON.stringify({ id, method, params })); } catch (e) { cdp_pending.delete(id); reject(e); }
        setTimeout(() => { if (cdp_pending.has(id)) { cdp_pending.delete(id); reject(new Error('cdp timeout: ' + method)); } }, 30000);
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
    const page = (targets || []).find((tg) => tg.type === 'page' && tg.url.includes('__probe.html'));
    if (!page?.webSocketDebuggerUrl) throw new Error('no page target');
    await new Promise((resolve, reject) => {
        cdp_ws = new WebSocket(page.webSocketDebuggerUrl);
        cdp_ws.addEventListener('open', resolve);
        cdp_ws.addEventListener('error', () => reject(new Error('ws error')));
    });
    cdp_ws.addEventListener('message', (ev) => {
        let msg; try { msg = JSON.parse(String(ev.data)); } catch (_) { return; }
        if (msg.id && cdp_pending.has(msg.id)) {
            const p = cdp_pending.get(msg.id); cdp_pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
        }
    });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
        const r = await cdp_send('Runtime.evaluate', { expression: 'window.__probe.result ? JSON.stringify(window.__probe.result) : ""', returnByValue: true }).catch(() => null);
        if (r?.result?.value) { result = JSON.parse(r.result.value); break; }
        await sleep(200);
    }
    if (!result) throw new Error('probe timeout. stderr=' + edge_stderr.slice(-1500));
} catch (e) {
    console.error('[probe] FAILED:', e && (e.message || e));
    if (edge_stderr) console.error(edge_stderr.slice(-2000));
    cleanup();
    process.exit(1);
}
cleanup();
if (result.error) { console.error('[probe] PAGE ERROR:', result.error); process.exit(1); }
for (const c of result.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}`);
for (const s of result.states) console.log(`  ${s.tag.padEnd(24)} store=${s.store} selected=${s.selectedText} chosen=${s.chosenValue}`);
const failed = result.checks.filter(c => !c.pass).length;
console.log(`\n${result.checks.length - failed}/${result.checks.length} PASS`);
process.exit(failed ? 1 : 0);
