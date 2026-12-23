/**
 * 4k-perf-probe-mutation.mjs —— 证明 4k-perf-probe.mjs 的守卫都能被对应变异触发
 *
 * 严格照仓库惯例：把 src/ 与 tests/ 复制到 os.tmpdir() 的隔离副本里再变异、再跑，
 * 仓库源码自始至终只读（曾因在真源码上变异后进程被杀而把变异永久留在盘上）。
 *
 * 用法：node tests/4k-perf-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/4k-perf-probe.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'k4-mut-'));
for (const d of ['src', 'tests']) {
    fs.cpSync(d, path.join(tmpDir, d), { recursive: true });
}

const F = {
    constants: 'src/modules/pdf/reader/constants.js',
    pagesRender: 'src/modules/pdf/reader/pages-render.js',
    cache: 'src/modules/pdf/reader/cache.js',
    rc: 'src/modules/canvas/resolution-controller.js',
};
const orig = Object.fromEntries(Object.values(F).map((p) => [p, fs.readFileSync(p, 'utf8')]));
const restore = () => {
    for (const p of Object.values(F)) fs.writeFileSync(path.join(tmpDir, p), orig[p], 'utf8');
};

/** 恰好一次替换：锚点 0 次（方法搬家）或多次（不够特异）都当场抛错。 */
function rep(src, from, to) {
    const hits = src.split(from).length - 1;
    if (hits !== 1) throw new Error(`锚点出现 ${hits} 次（必须恰好 1 次）: ${from.slice(0, 80)}`);
    return src.replace(from, to);
}

const MUTATIONS = [
    {
        label: '4K 位图 1:1 下限被去掉（整页降到 0.5x）',
        file: F.constants,
        mutate: (t) => rep(t, 'if (floored < 1 && dpr >= 1) floored = 1;', 'if (false) floored = 1;'),
        expect: '清晰度守卫',
    },
    {
        label: '覆盖层 DPR 被偷偷减半',
        file: F.rc,
        mutate: (t) => rep(t, 'return this._clamp_overlay_pixels(dpr, opts);',
            'return this._clamp_overlay_pixels(dpr * 0.5, opts);'),
        expect: '清晰度守卫',
    },
    {
        label: '瓦片 DPR 被偷偷减半',
        file: F.rc,
        mutate: (t) => rep(t, 'let dpr = Math.ceil((baseDpr * (scale || 1)) / step) * step;',
            'let dpr = Math.ceil((baseDpr * (scale || 1)) / step) * step * 0.5;'),
        expect: '清晰度守卫',
    },
    {
        // 探针里真正派发预渲染的是紧急泵：idle 队列在连续运动期根本不填
        //（_schedule_prerender 运动期早退），只变异 idle 队列的预算闸门已经
        // 观测不到任何变化。泵的预算闸门才是这条不变式在探针里的可观测入口：
        // 去掉它，4K 整页预渲染照常派发，'4K：整页预渲染被字节预算收敛' 变红。
        label: '预渲染泵不再受字节预算约束（4K 整页照常派发）',
        file: F.pagesRender,
        mutate: (t) => rep(t, 'if (!this._prerender_fits_budget(i)) { budget_blocked = true; continue; }',
            'if (false) { budget_blocked = true; continue; }'),
        expect: '4K：整页预渲染被字节预算收敛',
    },
    {
        label: '预渲染预算判定恒真（泵与队列都放行）',
        file: F.pagesRender,
        mutate: (t) => rep(t, 'return !(bytes > budget);', 'return true;'),
        expect: '4K：整页预渲染被字节预算收敛',
    },
    {
        label: '紧急泵的前瞻退回页数窗口（16 页）',
        file: F.pagesRender,
        mutate: (t) => rep(t, 'const span = this._dr_pump_span_pages();',
            'const span = this._prerender_urgent_span || 9;'),
        expect: '4K 总分相对基线下降',
    },
    {
        label: '退化重试恢复无条件全量重读页位置',
        file: F.pagesRender,
        mutate: (t) => rep(t, '                this._refresh_stale_page_positions();',
            '                this._batch_read_page_positions();'),
        expect: '退化重试不再每次全量重读页位置',
    },
    {
        label: '显示画布池退回先入先出（预算内丢掉最大的那块）',
        file: F.cache,
        mutate: (t) => rep(t, `            for (let i = 1; i < this._display_canvas_pool.length; i++) {
                if (this._display_canvas_pool[i].width * this._display_canvas_pool[i].height <
                    this._display_canvas_pool[mi].width * this._display_canvas_pool[mi].height) mi = i;
            }`, '            // MUT: 固定淘汰第 0 块（先入先出）'),
        expect: '显示画布池：预算内按面积淘汰最小者',
    },
];

let pass = 0, fail = 0;
for (const m of MUTATIONS) {
    restore();
    const filePath = path.join(tmpDir, m.file);
    fs.writeFileSync(filePath, m.mutate(orig[m.file]), 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: tmpDir, encoding: 'utf8', timeout: 180000,
            env: { ...process.env, K4_DEBUG: '' },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const failed = out.split(/\r?\n/).filter((l) => l.startsWith('FAIL')).map((l) => l.trim());
    const caught = failed.some((l) => l.includes(m.expect));
    if (caught) {
        pass++;
        console.log('PASS  ' + m.label);
    } else {
        fail++;
        console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）；实际 FAIL 行: ' +
            (failed.length ? failed.join(' | ') : '（无，脚本可能崩溃）'));
    }
}
restore();
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
