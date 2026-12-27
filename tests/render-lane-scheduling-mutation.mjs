/**
 * render-lane-scheduling-mutation.mjs
 *
 * 证明 render-lane-scheduling.mjs 对 L1 / L2 / L3 / L4 / L5 / L6 / L8 的守卫
 * 都能失败：每条 claim 只改坏一个不变量，断言对应那条断言变红。
 *
 * 与仓库其它变异探针一致：把 src/ 与 tests/ 复制到 os.tmpdir() 的隔离目录，
 * mutate / run / restore 全在副本里发生，仓库源码自始至终只读。
 *
 * 用法：node tests/render-lane-scheduling-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/render-lane-scheduling.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rls-mut-'));
for (const dir of ['src', 'tests']) {
    fs.cpSync(path.join(ROOT, dir), path.join(tmpDir, dir), { recursive: true });
}

const LANES = 'src/modules/pdf/render-lanes.js';
const HOST = 'src/modules/pdf/render-worker-host.js';
const WORKER = 'src/modules/pdf/render-worker.js';
const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const M = [
    {
        id: 'L1',
        label: 'measure 并发闸门退回按 _measure_pending.size 计数（排队项也算在途）',
        file: HOST,
        from: 'this._measure_pending.size - queued < this._measure_max_inflight',
        to: 'this._measure_pending.size < this._measure_max_inflight',
        expect: 'L1 8 条 measure 全部 settle',
    },
    {
        id: 'L2',
        label: '窗口调度不再看闸门（gated drain 自我续排）',
        file: LANES,
        from: 'if (!this._prefetch_gate_idle()) return false;',
        to: 'if (false) return false;',
        expect: 'L2 窗口不再重复产生 gated drain',
    },
    {
        id: 'L3',
        label: '抢占缩略图只发 cancel，不释放槽位/字节/承诺',
        file: HOST,
        from: 'if (old?.is_thumb) {',
        to: 'if (false) {',
        expect: 'L3 缩略图条目被移出在途表',
    },
    {
        id: 'L4',
        label: 'render 前不补查 _get_page 期间到达的取消',
        file: WORKER,
        from: 'if (self.__vp_cancelled_reqs?.delete(req)) {',
        to: 'if (false) {',
        expect: 'L4 取消后不再整页栅格化',
    },
    {
        // 2026-12-26 决策 A 后 measure 恒走显示车道（render-lanes.js:480-482，
        // 预取无兜底分支），旧变异（窗口调度忽略 measure 队列）已无可观测路径；
        // 改钉路由本身：把 measure 重新路由回预取车道必须让基测试变红。
        id: 'L5',
        label: 'measure 重新路由到预取车道（回退 2026-12-26 决策 A：显示车道默认）',
        file: LANES,
        from: 'return this._display.measure(pageNum, rotation);',
        to: 'return this._prefetch && this._prefetch.available !== false ? this._prefetch.measure(pageNum, rotation) : this._display.measure(pageNum, rotation);',
        expect: 'L5 measure 派发到显示车道',
    },
    {
        id: 'L6',
        label: 'measure 取页时仍按测量页号修剪正文缓存',
        file: WORKER,
        from: 'if (cache === page_cache) _worker_memory.prune_speculative(num);',
        to: '_worker_memory.prune_speculative(num);',
        expect: 'L6 measure 不动正文缓存窗口',
    },
    {
        id: 'L8',
        label: '预取 open 不受显示闸门约束（显示在途时照样投递）',
        file: LANES,
        from: 'if (!this._prefetch_gate_idle()) return;',
        to: 'if (false) return;',
        expect: 'L8 显示在途时预取 open 延后',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = read(m.file);
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) {
        fail++;
        console.log(`FAIL  [${m.id} ${m.label}] 锚点出现 ${hits} 次`);
        continue;
    }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) {
        fail++;
        console.log(`FAIL  [${m.id} ${m.label}] 空操作变异`);
        continue;
    }
    write(m.file, mutated);
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 180000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    write(m.file, orig);
    // 断言必须出现在「失败断言」汇总里：仅仅出现在 CLAIM 行不算变红
    // （CLAIM 行无论成败都会打印 measured/expected 文本）。
    const caught = out.split(/\r?\n/)
        .some((l) => l.includes('失败断言') && l.includes(m.expect));
    if (caught) {
        pass++;
        console.log(`PASS  [${m.id}] ${m.label}`);
    } else {
        fail++;
        console.log(`FAIL  [${m.id}] ${m.label} 没抓到（预期 ${m.expect}）`);
    }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
