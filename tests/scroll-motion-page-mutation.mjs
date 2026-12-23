/**
 * scroll-motion-page-mutation.mjs
 *
 * 自检：M3 / M7 / M8 / M10 / R3 / R8 / L7 这七条不变式，每条各做一次变异，
 * 证明对应的探针断言真的会变红（一个抓不到东西的守卫等于没有守卫）。
 *
 *   M3  _schedule_prerender 运动期不派发     → scroll-motion-redundancy.mjs
 *   M7  _update_page_indicator 运动期只写文字 → scroll-motion-redundancy.mjs
 *   M8  _preload_nearby_images 条件短路顺序   → scroll-motion-redundancy.mjs
 *   M10 _on_page_visible 手势期已有成图早退   → scroll-motion-redundancy.mjs
 *   R3  _on_page_hidden 取消低清在途渲染      → resume-commit-redundancy.mjs
 *   R8  hidden 差集先于 visible 循环          → resume-commit-redundancy.mjs
 *   L7  翻页预渲染按距离由近到远派发          → flip-prerender-layout.mjs
 *
 * 变异只在 os.tmpdir() 的隔离副本里发生：src/ 与 tests/ 先整份复制，
 * mutate → run → restore 全部在副本里完成，仓库源码自始至终只读
 * （AGENTS.md「变异测试的副作用」：任何会改文件的测试都不要在真源码上写）。
 *
 * 每条变异先跑一次未变异的基线，要求目标断言是绿的；否则报 BASELINE-RED，
 * 因为「基线本来就红」时「变异后还是红」证明不了任何事。
 *
 * 用法：node tests/scroll-motion-page-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-page-mutation-'));
fs.cpSync(path.join(ROOT, 'src'), path.join(SANDBOX, 'src'), { recursive: true });
fs.cpSync(path.join(ROOT, 'tests'), path.join(SANDBOX, 'tests'), { recursive: true });

const PROBE_TIMEOUT_MS = 300000;

/** 在隔离副本里跑一个探针，返回 { status, output }。 */
function run_probe(probe) {
    const r = spawnSync(process.execPath, [probe], {
        cwd: SANDBOX,
        encoding: 'utf8',
        timeout: PROBE_TIMEOUT_MS,
    });
    return {
        status: r.status,
        timed_out: r.error?.code === 'ETIMEDOUT',
        output: (r.stdout || '') + (r.stderr || ''),
    };
}

/** 一条断言在输出里的状态：green / red / missing。 */
function assertion_state(output, green_re, red_re) {
    if (red_re && red_re.test(output)) return 'red';
    if (green_re && green_re.test(output)) return 'green';
    return 'missing';
}

const CLAIM_GREEN = (id) => new RegExp('CLAIM ' + id + ' [^\\n]*\\| NOT-CONFIRMED');
const CLAIM_RED = (id) => new RegExp('CLAIM ' + id + ' [^\\n]*\\| CONFIRMED');

/**
 * 每条：claim、要改的文件、变异（from → to，或 from/to 数组分步）、探针、
 * 以及该断言的绿/红判据。
 */
const MUTATIONS = [
    {
        claim: 'M3',
        file: 'src/modules/pdf/reader/pages-render.js',
        steps: [['if (this._dr_motion_active?.() === true) return;', 'if (false) return;']],
        probe: 'tests/scroll-motion-redundancy.mjs',
        green: CLAIM_GREEN('M3'), red: CLAIM_RED('M3'),
        desc: '运动期照样重填预渲染队列',
    },
    {
        claim: 'M7',
        file: 'src/modules/pdf/reader/navigation.js',
        steps: [['if (this._dr_motion_active?.() === true) {', 'if (false) {']],
        probe: 'tests/scroll-motion-redundancy.mjs',
        green: CLAIM_GREEN('M7'), red: CLAIM_RED('M7'),
        desc: '运动期仍跟随侧边栏（两次 gBCR）',
    },
    {
        claim: 'M8',
        file: 'src/modules/pdf/reader/pages-render.js',
        steps: [[
            'if (!pd.loaded && this.folder_index >= 0 && pd.render_mode !== \'pdfjs\') {',
            'if (pd.render_mode !== \'pdfjs\' && !pd.loaded && this.folder_index >= 0) {',
        ]],
        probe: 'tests/scroll-motion-redundancy.mjs',
        green: CLAIM_GREEN('M8'), red: CLAIM_RED('M8'),
        desc: '先读 render_mode 再判 loaded（纯 PDF 也逐页走窗口）',
    },
    {
        claim: 'M10',
        file: 'src/modules/pdf/reader/pages-render.js',
        steps: [['const paused_with_content = this._dr_renders_paused() &&',
            'const paused_with_content = false &&']],
        probe: 'tests/scroll-motion-redundancy.mjs',
        green: CLAIM_GREEN('M10'), red: CLAIM_RED('M10'),
        desc: '手势期已有成图也不早退（前置流程每帧重跑）',
    },
    {
        claim: 'R3',
        file: 'src/modules/pdf/reader/pages-render.js',
        steps: [['this._render_host?.cancel_render(page_data.page_num);',
            'void 0; // mutated: 不取消在途渲染']],
        probe: 'tests/resume-commit-redundancy.mjs',
        green: /PASS {2}cancelRenderAtHide: measured=1 expected=1/,
        red: /FAIL {2}cancelRenderAtHide: measured=0 expected=1/,
        desc: '离场页的低清在途渲染不取消',
    },
    {
        claim: 'R8',
        file: 'src/modules/pdf/reader/pages-render.js',
        steps: [
            // 先把 visible 循环整段摘掉……
            ['        for (const i of this._order_visible_by_priority(visible_pages, nearest_page)) {\n'
                + '            this._on_page_visible(i);\n'
                + '        }\n\n', ''],
            // ……再放回 hidden 差集之前（旧的错误顺序）。
            ['        // ===== 精确 hidden（差集式） =====',
                '        for (const i of this._order_visible_by_priority(visible_pages, nearest_page)) {\n'
                + '            this._on_page_visible(i);\n'
                + '        }\n\n        // ===== 精确 hidden（差集式） ====='],
        ],
        probe: 'tests/resume-commit-redundancy.mjs',
        green: /PASS {2}callOrder: measured=hidden:0,visible:1/,
        red: /FAIL {2}callOrder: measured=visible:1,hidden:0/,
        desc: 'visible 循环跑在 hidden 差集之前',
    },
    {
        claim: 'L7',
        file: 'src/modules/pdf/reader/pages-render.js',
        steps: [[
            '        prerender_indices.sort((a, b) =>\n'
            + '            Math.abs(a - target_index) - Math.abs(b - target_index));\n',
            '        // mutated: 不排序，按页序升序派发\n',
        ]],
        probe: 'tests/flip-prerender-layout.mjs',
        green: null, red: null,
        // 守卫用退出码：该测试的任何 FAIL 都会让退出码非零，且它只有这一条
        // 与派发顺序相关（基线全绿）。
        green_exit: 0, red_exit_nonzero: true,
        desc: '翻页预渲染按页序升序派发（最近页排在队尾被丢）',
    },
];

let proven = 0;
const failed = [];
for (const m of MUTATIONS) {
    const abs = path.join(SANDBOX, m.file);
    const original = fs.readFileSync(abs, 'utf8');
    let baseline, mutated;
    try {
        baseline = run_probe(m.probe);
        let text = original;
        for (const [from, to] of m.steps) {
            const hits = text.split(from).length - 1;
            if (hits !== 1) throw new Error(`变异锚点出现 ${hits} 次（必须恰好 1 次）: ${from.slice(0, 60)}`);
            text = text.replace(from, to);
        }
        fs.writeFileSync(abs, text);
        mutated = run_probe(m.probe);
    } finally {
        fs.writeFileSync(abs, original);
    }

    let base_state, mut_state;
    if (m.green_exit !== undefined) {
        base_state = baseline.status === m.green_exit ? 'green' : 'red';
        mut_state = mutated.status !== 0 ? 'red' : 'green';
    } else {
        base_state = assertion_state(baseline.output, m.green, m.red);
        mut_state = assertion_state(mutated.output, m.green, m.red);
    }
    const ok = base_state === 'green' && mut_state === 'red';
    if (ok) proven++;
    else failed.push(m.claim);
    console.log(
        `${ok ? 'PASS' : 'FAIL'}  ${m.claim}  ${m.desc}\n` +
        `      baseline=${base_state} mutated=${mut_state} ` +
        `(${m.probe.split('/').pop()}${mutated.timed_out ? ', probe timed out' : ''})`);
}

console.log('\n==================== 汇总 ====================');
console.log(`  ${MUTATIONS.length} mutations: ${proven} proven, ${failed.length} failed`);
if (failed.length) {
    console.log('  未证明（基线不绿或变异未变红）: ' + failed.join(', '));
    console.log('  隔离副本保留在: ' + SANDBOX);
    process.exitCode = 1;
} else {
    fs.rmSync(SANDBOX, { recursive: true, force: true });
}
