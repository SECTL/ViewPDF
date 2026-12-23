/**
 * cache-scroll-mutation.mjs —— cache-scroll-redundancy 里 cache.js 名下断言
 * （C1-C5、C9、C10）的变异自检。
 *
 * 每条变异只改一处不变量，然后在**隔离副本**里跑探针，断言对应的 CLAIM 从
 * NOT-CONFIRMED 翻成 CONFIRMED（期望行为被破坏 = 守卫真的能失败）。
 *
 * 铁律（AGENTS.md）：仓库源码全程只读。src/ 与 tests/ 先复制到 os.tmpdir()
 * 下的新目录，变异只写在副本的 cache.js 上，跑完整体删除。进程中途被杀也不会
 * 把变异留在仓库里。
 *
 * C5 依赖 render.js 的调用点（由另一个 agent 改成 wipe:false）：那边落地之前
 * 探针的 C5 本来就是红的，没有「绿 → 红」可证，因此按当前基线自动跳过并说明。
 *
 * 用法：node tests/cache-scroll-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = 'tests/cache-scroll-redundancy.mjs';
const TARGET = 'src/modules/pdf/reader/cache.js';

const MUTATIONS = [
    {
        claim: 'C1',
        label: 'C1 超预算的入池画布不再直接交给冷备（push 后被 smallest() 一起清掉）',
        from: '        if (bytes > max_bytes) {',
        to: '        if (false) {',
    },
    {
        claim: 'C2',
        label: 'C2 去掉 L1 的单条准入（超预算位图先插入再驱逐，毁掉全表）',
        from: '        if (bytes > (this._bitmap_cache_max_bytes || 0)) {',
        to: '        if (false) {',
    },
    {
        claim: 'C3',
        label: 'C3 留档批次不看剩余容量（每页都回读）',
        from: '                if (extra_count > free_count || extra_bytes > free_bytes) continue;',
        to: '                if (false) continue;',
    },
    {
        claim: 'C4',
        label: 'C4 亚 1x 位图不再算占位（阈值回到 dpr <= 0.5）',
        from: '            placeholder: is_placeholder || dpr < 1,',
        to: '            placeholder: is_placeholder || dpr <= 0.5,',
    },
    {
        claim: 'C5',
        label: 'C5 池化画布取用时无条件抹除（忽略 opts.wipe）',
        from: '                if (wipe) this._wipe_display_canvas(c);',
        to: '                this._wipe_display_canvas(c);',
    },
    {
        claim: 'C9',
        label: 'C9 回读回调不查「页已重新可见」',
        from: '            if (pd_after.is_visible) {',
        to: '            if (false) {',
    },
    {
        claim: 'C10',
        label: 'C10 clear 重新把在途编码计数归零（并发闸门被拆掉）',
        from: '        this._bitmap_l2_epoch++;',
        to: '        this._bitmap_l2_epoch++;\n        this._bitmap_l2_encoding = 0;',
        // 同一变异必须让更新后的 pinned 测试也变红（它现在钉的是新语义）。
        also: ['tests/bitmap-l2-cache.mjs'],
    },
];

/** CLAIM id → 是否满足期望行为（NOT-CONFIRMED = true）。 */
function claim_status(out) {
    const status = {};
    for (const line of out.split('\n')) {
        const m = /^CLAIM (C\d+) .*\| (NOT-CONFIRMED|CONFIRMED)$/.exec(line.trim());
        if (m) status[m[1]] = m[2] === 'NOT-CONFIRMED';
    }
    return status;
}

function run_probe(dir) {
    try {
        return execFileSync(process.execPath, [PROBE], { cwd: dir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
        // 探针有断言失败时退出码非零：输出仍要拿来解析。
        return (e.stdout || '') + (e.stderr || '');
    }
}

/** 在副本里跑一个普通 harness，只取其退出码（0 = 仍然通过）。 */
function run_harness(dir, rel) {
    try {
        execFileSync(process.execPath, [rel], { cwd: dir, encoding: 'utf8', timeout: 120000, stdio: 'pipe' });
        return 0;
    } catch (e) {
        return typeof e.status === 'number' ? e.status : 1;
    }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-scroll-mut-'));
fs.cpSync(path.join(ROOT, 'src'), path.join(tmp, 'src'), { recursive: true });
fs.cpSync(path.join(ROOT, 'tests'), path.join(tmp, 'tests'), { recursive: true });
const target = path.join(tmp, TARGET);
const original = fs.readFileSync(target, 'utf8');

let pass = 0, fail = 0, skipped = 0;
try {
    const baseline = claim_status(run_probe(tmp));
    console.log('基线: ' + Object.entries(baseline).map(([k, v]) => k + '=' + (v ? 'green' : 'RED')).join(' '));

    for (const m of MUTATIONS) {
        const base = baseline[m.claim];
        if (base !== true) {
            skipped++;
            console.log(`SKIP  [${m.label}] 基线里 ${m.claim} 已经是红的（依赖其它 agent 的文件），无法证明「绿→红」`);
            continue;
        }
        const hits = original.split(m.from).length - 1;
        if (hits !== 1) {
            fail++;
            console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次（必须恰好 1 次）`);
            continue;
        }
        fs.writeFileSync(target, original.replace(m.from, m.to), 'utf8');
        const status = claim_status(run_probe(tmp));
        // 同一条变异还必须让其它钉住新语义的 harness 变红（如 C10 的 bitmap-l2-cache）。
        const also = (m.also || []).map((rel) => ({ rel, code: run_harness(tmp, rel) }));
        fs.writeFileSync(target, original, 'utf8');
        if (status[m.claim] === false && also.every((x) => x.code !== 0)) {
            pass++;
            console.log('PASS  ' + m.label
                + (also.length ? '（' + also.map((x) => x.rel).join(', ') + ' 同时变红）' : ''));
        } else if (status[m.claim] !== false) {
            fail++;
            console.log(`FAIL  [${m.label}] 变异后 ${m.claim} 仍是 ${status[m.claim] === true ? '绿' : '未出现'}`);
        } else {
            fail++;
            console.log(`FAIL  [${m.label}] 变异后 ${also.filter((x) => x.code === 0).map((x) => x.rel).join(', ')} 仍然通过`);
        }
    }
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n==== ${pass} passed, ${fail} failed, ${skipped} skipped ====`);
if (fail) process.exitCode = 1;
