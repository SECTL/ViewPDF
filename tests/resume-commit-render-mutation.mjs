/**
 * resume-commit-render-mutation.mjs —— 证明 render.js 这几条修复的守卫都能失败。
 *
 * 每个变异只回退一条修复，然后在隔离目录（os.tmpdir 下的 src/tests 副本）里跑
 * 对应探针，断言那条修复对应的断言从 PASS 变红（探针 CLAIM 从 NOT-CONFIRMED
 * 变 CONFIRMED）。仓库源码自始至终只读：变异只发生在临时副本里。
 *
 * 覆盖 R1/R2/R4/R5/R6/R7/C8/C5（R3/R8 属 pages-render.js，不在本文件范围）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rcr-mut-'));
fs.cpSync(path.join(ROOT, 'src'), path.join(TMP, 'src'), { recursive: true });
fs.cpSync(path.join(ROOT, 'tests'), path.join(TMP, 'tests'), { recursive: true });

const RENDER = 'src/modules/pdf/reader/render.js';
const ORIG = fs.readFileSync(path.join(TMP, RENDER), 'utf8');

const RESUME = 'tests/resume-commit-redundancy.mjs';
const CACHE = 'tests/cache-scroll-redundancy.mjs';

function write_render(text) {
    fs.writeFileSync(path.join(TMP, RENDER), text, 'utf8');
}

function run_probe(file) {
    const res = spawnSync(process.execPath, [file], { cwd: TMP, encoding: 'utf8', timeout: 300000 });
    return (res.stdout || '') + (res.stderr || '');
}

/** resume 探针：按 `=== R<n> ... ===` 分段收集断言 key → PASS/FAIL。 */
function parse_resume_sections(out) {
    const sections = new Map();
    let cur = null;
    for (const line of out.split('\n')) {
        const sec = /^=== (R\d+)\b/.exec(line);
        if (sec) { cur = sec[1]; sections.set(cur, new Map()); continue; }
        const a = /^\s+(PASS|FAIL)\s+([A-Za-z0-9_/]+):/.exec(line);
        if (a && cur) sections.get(cur).set(a[2], a[1]);
    }
    return sections;
}

/** cache 探针：`CLAIM C<n> ... | CONFIRMED|NOT-CONFIRMED`。 */
function parse_cache_claims(out) {
    const claims = new Map();
    for (const line of out.split('\n')) {
        const m = /^CLAIM (C\d+) .*\| (NOT-CONFIRMED|CONFIRMED)\s*$/.exec(line.trim());
        if (m) claims.set(m[1], m[2]);
    }
    return claims;
}

const M = [
    {
        label: 'R1 pending 守卫退回只认挂起表（快照不可见）',
        probe: 'resume', section: 'R1', key: 'pagesVisibleToScanWithPending',
        from: '        return this._deferred_commits.has(page_index)\n'
            + '            || this._dr_flush_jobs?.has(page_index) === true;',
        to: '        return this._deferred_commits.has(page_index);',
    },
    {
        label: 'R2 纯暂停窗口的 hold 也被当成真实运动',
        probe: 'resume', section: 'R2', key: 'desiredDprAtResume',
        from: '        if (this._dr_motion_dpr_gesture !== true) this._dr_motion_dpr_until = 0;\n',
        to: '',
    },
    {
        label: 'R4 收敛 rAF 不复查可见性',
        probe: 'resume', section: 'R4', key: 'renderCallsAfterHide',
        from: '                    if (!page_data.is_visible) return;\n',
        to: '',
    },
    {
        label: 'R5 占位提交也武装收敛 rAF',
        probe: 'resume', section: 'R5', key: 'convergenceRafScheduled',
        from: '        if (!is_prerender && !is_placeholder && !this._dr_is_zooming) {',
        to: '        if (!is_prerender && !this._dr_is_zooming) {',
    },
    {
        label: 'R6 标记不再持有位图（L1 驱逐后静默丢失）',
        probe: 'resume', section: 'R6', key: 'evicted/commitsAtDrain',
        from: '            source: job.cacheable ? job.source : null,\n',
        to: '',
    },
    {
        label: 'R6 排空后不释放标记持有的位图引用（额外常驻）',
        probe: 'resume', section: 'R6', key: 'evicted/markerReleased',
        from: '            marker.source = null;\n',
        to: '',
    },
    {
        label: 'R7 挂起上限不再裁剪预渲染任务',
        probe: 'resume', section: 'R7', key: 'capTrimmedPrerenders',
        from: '        // 真正放不下（源位图超过 L1/L2 上限）时位图被释放、页面下次重渲。\n'
            + '        this._dr_enforce_deferred_cap();',
        to: '        // 真正放不下（源位图超过 L1/L2 上限）时位图被释放、页面下次重渲。',
    },
    {
        label: 'R7 手势开始不取消排队预渲染',
        probe: 'resume', section: 'R7', key: 'cancelQueuedPrerendersAtGestureStart',
        from: '        if (!was_moving) {',
        to: '        if (false) {',
    },
    {
        label: 'C8 画布上限退回全表扫描',
        probe: 'cache', claim: 'C8',
        from: '        const tracked = this._live_canvas_pages;\n'
            + '        if (!tracked || tracked.size <= max) return;',
        to: '        const tracked = new Set(pages.map((_, i) => i));',
    },
    {
        label: 'C5 换入池化画布时仍先抹白',
        probe: 'cache', claim: 'C5',
        from: 'this._acquire_display_canvas(src_w, src_h, { wipe: false })',
        to: 'this._acquire_display_canvas(src_w, src_h)',
    },
];

// 基线：未变异的副本上，目标断言必须是 PASS / NOT-CONFIRMED，否则「变红」无从谈起。
const baseline_resume = parse_resume_sections(run_probe(RESUME));
const baseline_cache = parse_cache_claims(run_probe(CACHE));

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    if (m.probe === 'resume') {
        const base = baseline_resume.get(m.section)?.get(m.key);
        if (base !== 'PASS') {
            fail++;
            console.log('FAIL  [' + m.label + '] 基线不是 PASS（' + base + '），变异不可证明');
            continue;
        }
    } else {
        const base = baseline_cache.get(m.claim);
        if (base !== 'NOT-CONFIRMED') {
            fail++;
            console.log('FAIL  [' + m.label + '] 基线不是 NOT-CONFIRMED（' + base + '），变异不可证明');
            continue;
        }
    }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作变异'); continue; }
    write_render(mutated);
    let caught = false;
    try {
        const out = run_probe(m.probe === 'resume' ? RESUME : CACHE);
        if (m.probe === 'resume') {
            caught = parse_resume_sections(out).get(m.section)?.get(m.key) === 'FAIL';
        } else {
            caught = parse_cache_claims(out).get(m.claim) === 'CONFIRMED';
        }
    } finally {
        write_render(ORIG);
    }
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 变异后目标断言没变红'); }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
