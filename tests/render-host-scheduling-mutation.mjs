/**
 * render-host-scheduling-mutation.mjs —— 证明渲染宿主调度守卫的每条断言都能变红
 *
 * 做法：把真实的 render-worker-host.js 连同它的依赖（open-trace.js）复制到
 * 临时目录（保持相对路径结构），在副本上做一处变异，用 RENDER_HOST_SRC 指给
 * 被测 harness。仓库源码自始至终只读。
 *
 * 用法：node tests/render-host-scheduling-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/render-host-scheduling.mjs';
const SRC_REL = 'src/modules/pdf/render-worker-host.js';
const ORIG = fs.readFileSync(SRC_REL, 'utf8');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rhs-mut-'));
const hostPath = path.join(tmpRoot, 'src', 'modules', 'pdf', 'render-worker-host.js');
fs.mkdirSync(path.dirname(hostPath), { recursive: true });
fs.mkdirSync(path.join(tmpRoot, 'src', 'modules', 'perf'), { recursive: true });
fs.copyFileSync('src/modules/perf/open-trace.js',
    path.join(tmpRoot, 'src', 'modules', 'perf', 'open-trace.js'));

const M = [
    {
        label: '旧请求晚到会取消新请求',
        expect: '晚到的旧请求被作废',
        from: `                if (seq != null && prev_meta?.seq != null && prev_meta.seq > seq) {`,
        to: `                if (false) {`,
    },
    {
        label: '抢占先牺牲预渲染而不是缩略图',
        expect: '先取消缩略图',
        from: `                    if (p.is_thumb) { preempt_id = id; break; }  // 缩略图第一个让位`,
        to: `                    if (p.is_thumb) { continue; }`,
    },
    {
        label: '预渲染并发不设闸门',
        expect: '预渲染最多一个在途',
        from: `            if (item.is_prerender && prerender_inflight >= this._prerender_max_inflight) break;`,
        to: `            if (false) break;`,
    },
    {
        label: '队列上限把正文请求也计入',
        expect: '正文请求没被误杀',
        from: `                    if (!is_thumb && !it.is_prerender) continue;`,
        to: `                    if (false) continue;`,
    },
    {
        label: '字节闸门失效',
        expect: '第二页因字节上限让出',
        from: `            if (this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
                this._inflight_bytes + (item.est_bytes || 0) > this._max_inflight_bytes) {
                break;
            }`,
        to: `            if (false) {
                break;
            }`,
    },
    {
        label: '清预渲染队列不保留可见页',
        expect: '可见页的排队预渲染被保留',
        from: `            if (!item.is_prerender ||
                (keep_page_indices && keep_page_indices.has(item.pageNum - 1))) {`,
        to: `            if (!item.is_prerender) {`,
    },
    {
        label: 'cancel_thumb 走正文通道',
        expect: 'cancel_thumb 只动缩略图',
        from: `        const key = \`thumb:\${pageNum}\`;`,
        to: `        const key = pageNum;`,
    },
    {
        label: 'worker 崩溃不拒绝在途请求',
        expect: '在途请求按取消拒绝',
        from: `        for (const p of this._inflight.values()) p.reject(err);`,
        to: `        // mutated`,
    },
    {
        label: '打开失败不被记忆（反复投递字节）',
        expect: '只投递过一次打开消息',
        from: `            console.warn('[render-worker-host] 文档投递失败，回退主线程渲染:', e);
            // 超时不钉死文档：worker 可能只是慢，下次仍可再试。
            if (e?.name !== 'RenderTimeoutError' && gen === this._doc_generation) {
                this._open_failed_doc = pdfDoc;
            }`,
        to: `            console.warn('[render-worker-host] 文档投递失败，回退主线程渲染:', e);`,
    },
    {
        label: '旧 inflight 请求不释放槽位（新请求饿死）',
        expect: '新请求立即被派发（不再排队）',
        from: `                } else if (this._inflight.has(prev_id)) {
                    // 旧请求已派发给 worker：立即让出槽位给新请求，不要等 worker 回复。
                    // worker 可能卡死、或正在 _get_page 阶段（cancel 会被静默丢弃），
                    // 否则旧请求会永久占住 max_inflight 槽位，新请求无法派发，页面白屏。
                    const old = this._inflight.get(prev_id);
                    this._inflight.delete(prev_id);
                    this._release_inflight_bytes(old);
                    if (this._by_page.get(old.key) === prev_id) this._by_page.delete(old.key);
                    old.reject(_cancelled_error());
                    try { this._worker?.postMessage({ type: 'cancel', req: prev_id }); } catch (_) {}
                }`,
        to: `                } else if (this._inflight.has(prev_id)) {
                    // mutated: 旧请求保留，不释放槽位
                    try { this._worker?.postMessage({ type: 'cancel', req: prev_id }); } catch (_) {}
                }`,
    },
    {
        label: 'cancel_render 释放槽位后不补发排队请求',
        expect: '槽位释放后排队请求立即派发',
        from: `            old.reject(_cancelled_error());
            try { this._worker?.postMessage({ type: 'cancel', req: reqId }); } catch (_) {}
            this._drain(); // 槽位已空：让排队的请求立刻接上
            return;`,
        to: `            old.reject(_cancelled_error());
            try { this._worker?.postMessage({ type: 'cancel', req: reqId }); } catch (_) {}
            return;`,
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次（必须恰好 1 次）`); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log(`FAIL  [${m.label}] 空操作变异`); continue; }
    fs.writeFileSync(hostPath, mutated, 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: process.cwd(), encoding: 'utf8', timeout: 120000,
            env: { ...process.env, RENDER_HOST_SRC: hostPath },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log(`FAIL  [${m.label}] 没抓到（预期 ${m.expect}）`); }
}
fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
