/**
 * opt-preview-policy.mjs —— 预览/占位优化族的 A/B 理性探针
 *
 * 目的：给预览/占位优化族的每个机制一个「收益 vs 成本」的实测对照，让维护者
 * 能按数据决定每个机制是否值得它的复杂度，而不是凭直觉保留。
 *
 * 机制（src/modules/pdf/reader/）：
 *   P1 新进入视口的页先发 0.5x 快速预览（pages-render.js `wants_quick_preview`）
 *   P2 预览只服务「从未渲染过」的页 + 暂停期例外（`(!prior_render || real_path_blocked)`）
 *   P3 手势期紧急泵以 0.5x 占位填充前缘（`_dr_prerender_pump_tick` 的 gesture 分支）
 *   P4 占位豁免手势提交门与 48ms 全局提交节流（render.js `_pdf_commit_render_result`）
 *
 * 做法：整套沙箱（真实的 DocumentReaderManager + 固定 200 页文档 + 固定翻页/惯性
 * 轨迹 + 串行渲染线程模型）从 tests/flip-perf-probe.mjs 复用；每个机制各跑两个 arm：
 *   arm A = 当前源码（机制开启）
 *   arm B = 只在临时快照里对机制做最小源码置换（机制关闭/策略反转）
 * 两个 arm 在同一份源码快照、同一轨迹下测量，输出逐机制决策表。除标准翻页 +
 * 惯性轨迹外，另有一段「冷区拖拽」压力（跳到从未预热的页区、连续拖拽两遍，
 * 第一遍页从未渲染过、第二遍它们曾经渲染过但画布已释放）——否则在当前源码下
 * 预览/紧急泵根本不会派发，A/B 只会得到 0=0。
 *
 * 工作树里若留着临时实验桩（把 _dr_has_pending_commit 恒置 true 之类），它会让
 * 预览/占位整条链路永远不派发；探针检测到它时会还原为已提交实现并在表头注明。
 * 两个 arm 同样处理，不影响 A/B 的有效性。
 *
 * 只读仓库：全部变异发生在 os.tmpdir() 的临时快照里；本文件不写 src/ 与其它测试。
 * 本探针只断言结构有效性（arm 确实切换了机制、无「空白且无写入者」、轨迹确实执行），
 * 不判定哪个 arm 更好。
 *
 * 用法：
 *   node tests/opt-preview-policy.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/* ── 阅读器源码读取（与 tests/_reader-source.mjs 同口径；内联以保持本探针自包含） ──
 * 顺序确定：constants.js 最先，其余模块按文件名排序，document_reader.js 最后。 */
const READER_DIR = 'src/modules/pdf/reader';
const CORE_FILE = 'src/modules/pdf/document_reader.js';
function reader_files(root) {
    const dir = path.join(root, READER_DIR);
    const split = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
            .map((f) => `${READER_DIR}/${f}`)
        : [];
    split.sort((a, b) => {
        const ac = a.endsWith('/constants.js') ? 0 : 1;
        const bc = b.endsWith('/constants.js') ? 0 : 1;
        return ac - bc || a.localeCompare(b);
    });
    return [...split, CORE_FILE];
}
function read_reader_source(root = process.cwd()) {
    return reader_files(root)
        .map((f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n'))
        .join('\n');
}
function strip_module_syntax(src) {
    return src
        .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?[ \t]*$/gm, '')
        .replace(/^export\s+default\s+[^;]+;/gm, '')
        .replace(/^export\s+/gm, '');
}
function read_reader_source_from_env(root = process.cwd()) {
    const override = process.env.READER_SRC;
    return override
        ? fs.readFileSync(override, 'utf8').replace(/\r\n/g, '\n')
        : read_reader_source(root);
}

// 与 src/init.js 的 unhandledrejection 兜底同口径：只吞渲染取消（预期路径），
// 其它未处理拒绝照常抛出（绝不放宽成吞所有拒绝）。
process.on('unhandledRejection', (reason) => {
    if (reason && reason.name === 'RenderingCancelledException') return;
    throw reason;
});

/* ════════════════════════════════════════════════════════════════════════
 * 父进程：一次性源码快照 → 逐 arm 起子进程 → 决策表
 *
 * 每个 arm 是独立的 node 进程（沙箱状态、假时钟、worker 队列都不共享），
 * 因此不需要在同一个进程里复位整套模拟。两个 arm 读的是**同一份**快照文本：
 * 并发编辑不会让 A/B 各看到一半旧一半新。
 * ════════════════════════════════════════════════════════════════════════ */
const ARM_ID = process.env.OPT_PREVIEW_ARM || '';
if (!ARM_ID) {
    const ROOT = process.cwd();
    const PROBE = path.resolve(process.argv[1]);
    const BUDGET_MS = 100;   // 与 flip-perf-probe 的 100ms 可见页首内容硬预算同口径

    // 参考钉值（来自 tests/flip-perf-probe.mjs 的 BASELINE / PREVIEW_OFF_TOTAL /
    // PREVIEW_POLICY_BUDGET）：只用于报告「在当前快照下是否仍然成立」，不参与断言。
    const REFERENCE = { baseline: 880290, preview_off: 772796, policy_budget: 110000 };

    // 每个机制：arm B 的最小源码置换；arm A 原样。锚点必须恰好出现一次。
    const MECHANISMS = [
        {
            id: 'P1',
            title: 'Quick 0.5x preview on newly visible pages (wants_quick_preview)',
            toggle: 'cold_preview_dispatch', toggle_expect: 'A>B',
            patches: [[
                'const wants_quick_preview = this._dr_renders_paused()\n                || this._dr_flip_window_active?.() === true\n                || this._dr_flip_target === page_index;',
                'const wants_quick_preview = false;',
            ]],
        },
        {
            id: 'P2',
            title: 'Preview only for never-rendered pages + paused-path exception',
            toggle: 'preview_prior_rendered', toggle_expect: 'B>A',
            patches: [['(!prior_render || real_path_blocked)', 'true']],
        },
        {
            id: 'P3',
            title: 'Urgent pump 0.5x placeholders during a gesture',
            toggle: 'cold_pump_placeholder', toggle_expect: 'A>B',
            patches: [[
                '? this._render_pdf_page_direct(target, false, false, true, \'pump\')',
                '? null',
            ]],
        },
        {
            id: 'P4',
            title: 'Placeholder exempt from gesture gate + 48ms commit throttle',
            toggle: 'cold_placeholder_deferred', toggle_expect: 'B>A',
            patches: [
                ['if (!is_placeholder && cacheable && this._dr_renders_paused() &&',
                    'if (cacheable && this._dr_renders_paused() &&'],
                ['if (!is_placeholder && cacheable && !this._dr_flushing_commits &&',
                    'if (cacheable && !this._dr_flushing_commits &&'],
            ],
        },
    ];

    // 零行为测量标记：两个 arm 都先打上（多传一个真实方法不读取的参数），
    // 否则「同一签名的占位调用」分不清来自预览还是紧急泵。它不改变任何行为。
    const INSTRUMENT_PATCHES = [
        ['this._render_pdf_page_direct(page_index, false, false, true);',
            'this._render_pdf_page_direct(page_index, false, false, true, \'preview\');'],
        ['? this._render_pdf_page_direct(target, false, false, true)',
            '? this._render_pdf_page_direct(target, false, false, true, \'pump\')'],
    ];

    const apply_patches = (src, patches, label) => {
        for (const [from, to] of patches) {
            const hits = src.split(from).length - 1;
            if (hits !== 1) throw new Error(`${label}: 锚点出现 ${hits} 次（必须恰好 1 次）: ${from.slice(0, 70)}`);
            src = src.replace(from, to);
        }
        return src;
    };

    // 一次性快照：之后所有 arm 都从这棵拷贝树读源码。
    const SNAP = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-preview-policy-'));
    fs.cpSync(path.join(ROOT, 'src'), path.join(SNAP, 'src'), { recursive: true });
    fs.cpSync(path.join(ROOT, 'tests'), path.join(SNAP, 'tests'), { recursive: true });
    let BASE = read_reader_source(SNAP);
    // 工作树里可能留着临时实验桩（例如把 _dr_has_pending_commit 恒置 true），
    // 它会让预览/占位整条链路永远不派发，A/B 变成 0=0。存在时还原为已提交
    // 实现，并在决策表前注明；两个 arm 同样处理，不影响 A/B 的有效性。
    const NORMALIZED = [];
    if (BASE.includes('return true; // TEMP EXPERIMENT')) {
        BASE = apply_patches(BASE, [['return true; // TEMP EXPERIMENT',
            'return this._deferred_commits.has(page_index);']], 'normalize');
        NORMALIZED.push('render.js _dr_has_pending_commit: TEMP EXPERIMENT → 已提交实现');
    }
    BASE = apply_patches(BASE, INSTRUMENT_PATCHES, 'instrument');

    const run_arm = (armId, patches) => {
        // 两个 arm 都从同一份带测量标记的源码出发：arm A 只是不打机制补丁。
        const src = patches && patches.length ? apply_patches(BASE, patches, armId) : BASE;
        const srcFile = path.join(SNAP, `arm-${armId}.src.js`);
        fs.writeFileSync(srcFile, src);
        const res = spawnSync(process.execPath, [PROBE], {
            cwd: SNAP,
            env: { ...process.env, OPT_PREVIEW_ARM: armId, READER_SRC: srcFile },
            encoding: 'utf8',
            timeout: 110000,   // 总预算 120s：单个 arm 最多 110s
        });
        if (res.error) throw res.error;
        const line = (res.stdout || '').split('\n').find((l) => l.startsWith('__ARM_JSON__'));
        if (!line) {
            throw new Error(`${armId}: 子进程没有输出结果（exit ${res.status}）\n` +
                (res.stdout || '') + '\n' + (res.stderr || ''));
        }
        return JSON.parse(line.slice('__ARM_JSON__'.length));
    };

    const results = [];
    for (const m of MECHANISMS) {
        const arms = {};
        for (const arm of ['A', 'B']) {
            arms[arm] = run_arm(`${m.id}-${arm}`, arm === 'B' ? m.patches : null);
        }
        results.push({ ...m, arms });
    }

    /* ─────────── 决策表 ─────────── */
    const fmt = (v) => (typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(1)) : String(v));
    const cmp = (a, b) => a === b ? '=' : (a < b ? 'A 更优' : 'B 更优');

    const DIMS = [
        ['total', '加权成本'],
        ['first_content_ms', '首内容 ms（翻页+惯性最大）'],
        ['flip_first_content_ms', '  翻页首内容 ms'],
        ['fling_first_content_ms', '  惯性首内容 ms'],
        ['cold_total', '冷区加权成本'],
        ['cold_first_content_ms', '冷区首内容 ms'],
        ['max_blank', '最大空白帧'],
        ['max_lowres', '最大低清帧'],
        ['raster_repeat', '重复栅格化'],
        ['commit_max_ms', '最大提交延迟 ms'],
    ];
    const EXTRA = {
        P1: [['cold_preview_dispatch', '冷区预览派发'], ['cold_placeholder_dispatch', '冷区占位派发']],
        P2: [['preview_prior_rendered', '全程已渲染过页的预览'], ['cold_preview_prior_rendered', '冷区已渲染过页的预览'], ['cold_preview_dispatch', '冷区预览派发']],
        P3: [['cold_pump_placeholder', '冷区泵占位派发'], ['cold_pump_raster', '冷区泵栅格化完成'],
            ['cold_pump_cancelled', '冷区泵被取消'], ['cold_pump_slots_frame_sum', '冷区泵派发时占用的前台槽位·次'],
            ['cold_pump_slots_max', '冷区泵前台槽位峰值'], ['cold_placeholder_commit_discarded', '冷区占位提交被丢弃'],
            ['cold_attr_raster_page', '冷区整页栅格化'], ['cold_attr_raster_requested', '冷区渲染派发'],
            ['cold_attr_render_call', '冷区渲染入口调用']],
        P4: [['cold_placeholder_deferred', '冷区占位提交被挂起'], ['cold_placeholder_dispatch', '冷区占位派发'],
            ['cold_placeholder_commit_discarded', '冷区占位提交被丢弃'],
            ['cold_attr_commit_deferred', '冷区全部挂起提交']],
    };
    const view = (arm) => ({
        ...arm,
        ...Object.fromEntries(Object.entries(arm.cold || {})
            .filter(([, v]) => typeof v !== 'object')
            .map(([k, v]) => ['cold_' + k, v])),
        ...Object.fromEntries(Object.entries(arm.cold?.attribution || {})
            .map(([k, v]) => ['cold_attr_' + k, v])),
    });

    const verdict_for = (m) => {
        const A = view(m.arms.A), B = view(m.arms.B);
        // 产品硬预算（100ms 首内容）优先：只在两个 arm 的达标状态**不同**时用它判。
        const budgetKeys = ['cold_first_content_ms', 'first_content_ms'];
        for (const k of budgetKeys) {
            const aOk = A[k] <= BUDGET_MS, bOk = B[k] <= BUDGET_MS;
            if (aOk && !bOk) return ['KEEP', `A 满足 ${BUDGET_MS}ms 首内容预算（${k}=${fmt(A[k])}），B 不满足（${fmt(B[k])}）`];
            if (!aOk && bOk) return ['REMOVE-CANDIDATE', `B 满足 ${BUDGET_MS}ms 首内容预算（${k}=${fmt(B[k])}），A 不满足（${fmt(A[k])}）`];
        }
        const over = budgetKeys.filter((k) => A[k] > BUDGET_MS);
        if (over.length === budgetKeys.length) {
            return ['INVESTIGATE', `两个 arm 都超出 ${BUDGET_MS}ms 首内容预算（${over.join('/')}），无法用预算区分`];
        }
        const keys = ['total', 'cold_total', 'max_blank', 'max_lowres', 'raster_repeat', 'commit_max_ms'];
        const aWins = keys.every((k) => A[k] <= B[k]);
        const bWins = keys.every((k) => B[k] <= A[k]);
        if (aWins && (A.total < B.total || A.cold_total < B.cold_total)) {
            return ['KEEP', '两 arm 均达预算，A 在成本/空白/低清/重复/提交延迟上不劣且更省'];
        }
        if (bWins && (B.total < A.total || B.cold_total < A.cold_total)) {
            return ['REMOVE-CANDIDATE', '两 arm 均达预算，B 在成本/空白/低清/重复/提交延迟上不劣且更省'];
        }
        return ['INVESTIGATE', '两 arm 均达预算，收益与成本互有胜负'];
    };

    console.log('');
    console.log('╔══════════════════════════════════════════════════════════════════════╗');
    console.log('║  预览/占位优化族 A/B 决策表（固定 200 页文档 · 固定翻页 + 惯性轨迹）  ║');
    console.log('╚══════════════════════════════════════════════════════════════════════╝');
    if (NORMALIZED.length) console.log('（基线归一化：' + NORMALIZED.join('；') + '）');
    for (const m of results) {
        const A = view(m.arms.A), B = view(m.arms.B);
        const [verdict, reason] = verdict_for(m);
        console.log('');
        console.log('── ' + m.id + '  ' + m.title);
        console.log('   机制  |  ' + m.id + '  ' + m.toggle_expect);
        console.log('   指标                A（机制开/当前）        B（机制关/反转）');
        for (const [k, label] of [...DIMS, ...(EXTRA[m.id] || [])]) {
            console.log('   ' + label.padEnd(28) + fmt(A[k]).padStart(10) + '   ' + fmt(B[k]).padStart(10) +
                '   ' + cmp(A[k], B[k]));
        }
        const benefit = [];
        const cost = [];
        for (const [k, label] of [...DIMS, ...(EXTRA[m.id] || [])]) {
            if (A[k] === B[k]) continue;
            (A[k] < B[k] ? benefit : cost).push(`${label} ${fmt(A[k])} vs ${fmt(B[k])}`);
        }
        console.log('   benefit（A 更优）: ' + (benefit.join('; ') || '无'));
        console.log('   cost   （A 更差）: ' + (cost.join('; ') || '无'));
        console.log('   verdict: ' + verdict + ' — ' + reason);
        if (m.id === 'P1') {
            const policy = A.total - B.total;
            console.log('   reference: BASELINE ' + REFERENCE.baseline + (A.total === REFERENCE.baseline ? ' 成立' : ' 不成立（实测 ' + A.total + '）') +
                '; PREVIEW_OFF_TOTAL ' + REFERENCE.preview_off + (B.total === REFERENCE.preview_off ? ' 成立' : ' 不成立（实测 ' + B.total + '）') +
                '; 策略成本 ' + policy + (policy <= REFERENCE.policy_budget ? ' ≤ ' : ' > ') + REFERENCE.policy_budget +
                (policy <= REFERENCE.policy_budget ? ' 成立' : ' 不成立'));
        }
    }

    /* ─────────── 结构有效性（只断言测量有效，不判定赢家） ─────────── */
    const problems = [];
    for (const m of results) {
        const A = view(m.arms.A), B = view(m.arms.B);
        const av = A[m.toggle], bv = B[m.toggle];
        const toggled = m.toggle_expect === 'A>B' ? av > bv : bv > av;
        if (!toggled) problems.push(`${m.id}: 机制没有真正切换（${m.toggle} A=${av} B=${bv}，期望 ${m.toggle_expect}）`);
        for (const [name, arm] of [['A', A], ['B', B]]) {
            if (arm.blank_no_writer !== 0) problems.push(`${m.id}-${name}: 当前页出现空白且无写入者 ${arm.blank_no_writer} 帧`);
            if (arm.target_blank_no_writer !== 0) problems.push(`${m.id}-${name}: 目标页出现空白且无写入者 ${arm.target_blank_no_writer} 帧`);
            if (arm.flips !== arm.expected_flips) problems.push(`${m.id}-${name}: 翻页轨迹未跑完（${arm.flips}/${arm.expected_flips}）`);
            if (!(arm.fling_segments >= 1)) problems.push(`${m.id}-${name}: 惯性轨迹没有跑起来（segments=${arm.fling_segments}）`);
            if (!(arm.frames > 0)) problems.push(`${m.id}-${name}: 没有推进任何帧`);
            if (!Number.isFinite(arm.total) || arm.total < 0) problems.push(`${m.id}-${name}: 加权成本无效（${arm.total}）`);
        }
    }
    console.log('');
    if (problems.length) {
        console.log('MEASUREMENT INVALID：');
        for (const p of problems) console.log('  - ' + p);
        console.log('快照保留在 ' + SNAP + '（便于排查）');
        process.exit(1);
    }
    console.log('MEASUREMENT VALID：每个机制的两个 arm 都真正切换了机制，且无「空白且无写入者」、轨迹完整。');
    console.log('（本探针不判定赢家；verdict 只是由上面的数字按固定规则给出的建议。）');
    if (!process.env.OPT_PREVIEW_KEEP) fs.rmSync(SNAP, { recursive: true, force: true });
    process.exit(0);
}

/* ════════════════════════════════════════════════════════════════════════
 * 单位权重表
 *
 * 参照单位 page_visit = 1：一次页级循环迭代（数组读 + 几个比较），约 1µs。
 * 其余权重是「这类工作大约等于多少次 page_visit」的数量级估计，依据写在
 * 每一项后面。它们是**先验估计**，不随实测结果调整；改权重必须同时改理由，
 * 否则基线不再可比。
 * ════════════════════════════════════════════════════════════════════════ */
const WEIGHTS = {
    // 一次强制同步布局（读 clientWidth/offsetTop/getBoundingClientRect 触发
    // style+layout 刷新）按 ~1ms 估。
    layout_read: 1000,
    // 参照单位。
    page_visit: 1,
    // _compute_page_layout：分配 2×N 数组 + 逐页写 _cached_top/_cached_h。
    layout_recompute: 50,
    // 一次整页栅格化（渲染线程）：AGENTS.md 记录 1080p 单页 0.6~1.2s 量级。
    // 取 5000 表示「远大于一次布局、与一次画布重分配同量级」。
    raster_page: 5000,
    // 渲染线程失败/被取代后落到主线程的整页栅格化：阻塞渲染主线程，比 worker 更贵。
    raster_page_main: 8000,
    // 每兆像素的额外栅格化成本（同一权重口径下区分 1x / 1.5x / 2x）。
    raster_megapixel: 100,
    // 同一页同一参数被再次栅格化：整页成本白付一次。
    raster_repeat: 5000,
    // 同上，但旧位图当时仍在位图缓存里（纯可避免的重复）。
    raster_repeat_avoidable: 5000,
    // 已派发又被取消的栅格化（排队/取消/重派三段的净浪费）。
    raster_cancelled: 500,
    // 同页新请求把旧请求合流作废（渲染槽位让给最新参数，但旧的一轮白排）。
    raster_coalesced: 100,
    // 可见页渲染入口调用（守卫判定 + 期望参数计算 + 可能的缓存快速路径）。
    render_call: 50,
    // 真正进入渲染管线并派发到渲染线程（画布预尺寸化 + 队列 + 承诺/序号记账）。
    raster_requested: 2000,
    // 同一页在同一帧内被请求两次（同一目标的重复派发，必有一次被合流/序号丢弃）。
    raster_dup_request: 2000,
    // 运动期上限作用在可见页上（0.75x 先渲一遍，随后必被全量升清取代）。
    raster_motion_capped: 3000,
    // 预渲染派发（后台，可被取消/驱逐，权重低于可见页派发）。
    prerender_dispatch: 200,
    // 预渲染经守卫早退（参数计算 + 窗口检查，没有产出）。
    prerender_noop: 20,
    // 预渲染 promise 被拒绝（取消是预期路径，但栈展开与队列续推不是免费的）。
    prerender_rejected: 100,
    // 显示画布从池中取用（命中复用）。
    canvas_acquire: 50,
    // canvas.width/height 赋新值 = 丢弃旧 backing store + 重建合成器纹理
    //（AGENTS.md：单次重分配 ≈ 200ms rAF 帧饿）。**已挂在文档树上的画布**
    // 才是那条路径：合成层纹理重建。
    canvas_realloc_live: 10000,
    // 尚未挂载的新画布分配 backing store：只有内存分配，没有合成器纹理重建。
    canvas_realloc_fresh: 500,
    // 一次整页 drawImage 提交（8~20MB 纹理上传，48ms 节流就是按它标定的）。
    commit_draw: 3000,
    // 提交被 48ms 全局节流/手势门推迟（额外等待，且占用挂起表）。
    commit_deferred: 1000,
    // 挂起提交被丢弃/取代（位图进缓存，但这一轮回贴白排）。
    commit_drop: 500,
    // 位图缓存查询。
    bitmap_get: 20,
    // 位图缓存写入（含淘汰扫描）。
    bitmap_put: 200,
    // 位图缓存淘汰一页（close 位图 + 记账）。
    bitmap_evict: 300,
    // 离场留档：createImageBitmap 是 GPU→CPU 同步回读。
    archive_readback: 2000,
    // L2 编码：整页 drawImage 到离屏画布 + PNG 编码（读回 + 压缩）。
    // 与 raster_page（5000 ≈ 0.6~1.2s）同口径：PNG 编码一页约 100~200ms ≈ 1/5。
    // 即便真实值差 5 倍，一次重复栅格化（≥15000）仍远贵于一次编解码。
    l2_encode: 1000,
    // L2 解码：createImageBitmap(blob) ≈ 30~80ms ≈ 1/10 次栅格化。
    l2_decode: 400,
    // 一帧 rAF 调度。
    raf_callback: 20,
    // 一次可见性扫描的固定开销（二分 + 差集 + 状态机）。
    visibility_scan: 20,
    // update_visible_tile_dpr：DPR 重算 + 延迟重建调度。
    tile_dpr_update: 100,
    // wrapper transform 样式写（样式失效 + 合成）。
    transform_write: 10,
    // _dr_mark_render_gesture：期限字段 + 限流调用。
    gesture_mark: 2,
    // setTimeout 分配/清理。
    timer_arm: 5,
    // requestIdleCallback 分配。
    idle_arm: 5,
    // 缩略图预取回调（窗口扫描 + 入队判定；缩略图渲染走独立车道另计）。
    sidebar_prefetch_pump: 30,
    // 可见页进入（幂等判定 + 可能的建层/建 tile/派发）。
    page_visible: 20,
    // 可见页离开（销毁 tile、归还画布、卸载 DOM，单页最重 ~6ms）。
    page_hidden: 300,
    // 视口外真实 DOM 建层。
    dom_mount: 500,
    // _prerender_for_navigation 的逐页字节估算（一次完整期望参数计算）。
    nav_estimate: 5,
    // 预渲染串行闸门上的等待者（promise + 交接）。
    gate_wait: 10,
    // overlay.invalidate_transform：字段重置 + 下一帧重读锚点矩形。
    overlay_invalidate: 5,
    // ResolutionController.mark_interaction：时间戳写。
    mark_interaction: 1,
};

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景参数（输入轨迹，不是测出来的结果）
 * ════════════════════════════════════════════════════════════════════════ */
const DOC_PAGES = 200;          // ≥100：强制走 DOM 虚拟化（阈值从源码解析后断言）
const START_PAGE = 20;          // 起始活动页
const VIEW_W = 1920;
const VIEW_H = 1080;
const ASPECT = 595 / 842;      // A4 竖版（与渲染线程回报的 pageW/pageH 一致，避免宽高比中途被改写）
const BASE_W = VIEW_W - 32;     // 与 _get_page_base_width 的权威公式一致
const BASE_H = Math.round(BASE_W / ASPECT);

// 每轮：某个 scale 下，快速连翻 / 隔两帧翻页 两种节奏，各 10 次下一页 + 10 次上一页。
// 翻完一个方向再翻回来，正好回到起点页，四轮互相独立可读。
const FLIPS_PER_BURST = 10;
const ROUNDS = [
    { name: 'scale1-rapid', scale: 1, gapFrames: 1 },
    { name: 'scale1-gap2', scale: 1, gapFrames: 2 },
    { name: 'scale2-rapid', scale: 2, gapFrames: 1 },
    { name: 'scale2-gap2', scale: 2, gapFrames: 2 },
];
const SETTLE_FRAMES = 40;       // 一轮结束后：360ms 动画（≈22 帧）+ 若干预渲染帧

// 硬性验收：用户可见范围内的页，从「被判定可见」到「首次有内容上屏」
// （任意分辨率：缓存位图 / 0.5x 占位 / 全量栅格化都算）不得超过 100ms。
// 探针的帧长固定 16.7ms，因此预算按帧折算；超过即失败，不参与平均。
const FRAME_MS = 16.7;
const VIS_MS_BOUND = 100;
const VIS_FRAME_BOUND = Math.ceil(VIS_MS_BOUND / FRAME_MS);   // 6 帧

/* ════════════════════════════════════════════════════════════════════════
 * 源码读取与常量解析
 * ════════════════════════════════════════════════════════════════════════ */
const ROOT = process.cwd();
// 子进程：READER_SRC 指向父进程在快照里写好的 arm 源码（arm A 不设置 → 读快照树本身）。
const RAW = read_reader_source_from_env(ROOT);
const SRC = strip_module_syntax(RAW);

function read_const(name, pattern) {
    const re = pattern || new RegExp('(?:^|\\n)(?:export )?const ' + name + ' = ([0-9.]+);');
    const m = re.exec(RAW);
    if (!m) throw new Error('从源码解析不到常量 ' + name + '（探针不能本地重抄）');
    return Number(m[1]);
}
const DOM_VIRTUALIZE_MIN_PAGES = read_const('DOM_VIRTUALIZE_MIN_PAGES');
const NAV_PRERENDER_DISTANCE = read_const('NAV_PRERENDER_DISTANCE');
const MOUNT_IDLE_AFTER_MS = read_const('MOUNT_IDLE_AFTER_MS');
const FLIP_ANIM_MS = read_const('_dr_flip_anim_ms', /this\._dr_flip_anim_ms = (\d+);/);
const COMMIT_THROTTLE_MS = read_const('_DR_COMMIT_THROTTLE_MS',
    /static get _DR_COMMIT_THROTTLE_MS\(\) \{ return (\d+); \}/);
if (!(DOC_PAGES > DOM_VIRTUALIZE_MIN_PAGES)) {
    throw new Error(`固定文档 ${DOC_PAGES} 页必须大于虚拟化阈值 ${DOM_VIRTUALIZE_MIN_PAGES}`);
}

/* ════════════════════════════════════════════════════════════════════════
 * 计数与假时钟
 * ════════════════════════════════════════════════════════════════════════ */
const C = {};
const UNITS = Object.keys(WEIGHTS);
for (const u of UNITS) C[u] = 0;
// 只用于报告、不进总分的辅助计数
C.page_load = 0;
C.render_host_throttle = 0;
C.layout_pages = 0;       // _compute_page_layout 遍历的页数（归因，不重复计分）
C.scan_pages = 0;         // _check_page_visibility 扫描的页数（归因，不重复计分）
C.bitmap_hit = 0;
C.bitmap_miss = 0;
C.l2_lookup = 0;
C.l2_hit = 0;
C.commit_flush = 0;
C.raster_completed = 0;
C.nav_rAF = 0;
C.scan_during_flip_anim = 0;
C.canvas_realloc_bytes = 0;
C.max_commit_delay_ms = 0;
C.anim_settle_scans = 0;
C.flip_anim_start = 0;
C.flip_anim_fired = 0;
C.frame = 0;              // 帧序号（100ms 可见性延迟预算按 帧×16.7ms 折算）

// A/B 归因计数：不进加权总分，且刻意定义为不可枚举——runFlingScenario 的
// 整体快照/还原（{...C}）会跳过它们，惯性段的泵/占位数据才不会被还原抹掉。
for (const name of ['placeholder_dispatch', 'preview_dispatch', 'preview_prior_rendered',
    'pump_placeholder', 'pump_slots_frame_sum', 'pump_slots_max', 'pump_raster',
    'pump_cancelled', 'placeholder_deferred', 'placeholder_commit_discarded']) {
    Object.defineProperty(C, name, { value: 0, writable: true, enumerable: false });
}

// 当前是否处在紧急泵的同步执行期（用于把泵派发与预览派发分开归因）。
let IN_PUMP = false;

const count = (unit, n = 1) => { if (SCORING) C[unit] += n; };
// 压力场景（100ms 可见性预算）只观察行为，不进加权总分：关闭计分后跑，
// 结束后整体还原计数器（见 runFlingScenario）。
let SCORING = true;

const FAKE = {
    now: 1000,
    timerSeq: 0,
    timers: [],           // { id, due, fn, cancelled }
    rafs: new Map(),      // id -> cb
    rafSeq: 0,
    idles: [],
};
// 当前帧是否刚发生过翻页调用（用于区分「翻页时的扫描」与「动画结束的补扫」）。
let FLIP_JUST_HAPPENED = false;

function fakeSetTimeout(fn, ms) {
    count('timer_arm');
    const id = ++FAKE.timerSeq;
    FAKE.timers.push({ id, due: FAKE.now + (Number(ms) || 0), fn, cancelled: false });
    return id;
}
function fakeClearTimeout(id) {
    count('timer_arm');
    const t = FAKE.timers.find((t) => t.id === id);
    if (t) t.cancelled = true;
}
function fakeRAF(cb) {
    const id = ++FAKE.rafSeq;
    FAKE.rafs.set(id, cb);
    return id;
}
function fakeCancelRAF(id) { FAKE.rafs.delete(id); }
function fakeRIC(cb) {
    count('idle_arm');
    FAKE.idles.push(cb);
    return FAKE.idles.length;
}

/** 执行当前已排队的 rAF（快照：回调里新排的下一帧不在本批执行）。 */
function flushRafs() {
    if (FAKE.rafs.size === 0) return;
    const batch = [...FAKE.rafs.values()];
    FAKE.rafs.clear();
    for (const cb of batch) { count('raf_callback'); cb(); }
}

/** 执行所有到期定时器（同一帧内到期者按 due/id 顺序，允许回调再排到期任务）。 */
function runDueTimers() {
    for (let guard = 0; guard < 500; guard++) {
        let next = null;
        for (const t of FAKE.timers) {
            if (t.cancelled || t.due > FAKE.now) continue;
            if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
        }
        if (!next) return;
        next.cancelled = true;
        next.fn();
    }
    throw new Error('定时器在同一帧内自我续期不收敛');
}

/* ════════════════════════════════════════════════════════════════════════
 * 渲染线程模型：串行栅格化 + 正文优先队列 + 真实取消语义
 * ════════════════════════════════════════════════════════════════════════ */
const RENDERED_KEYS = new Set();
const REPEAT_LOG = [];
const LAST_REQUEST = new Map();
const WORKER = { running: [], main: [], pre: [], seq: 0, maxInflight: 2, maxPre: 1 };
// L2 压缩比模型：PNG 对渲染页的实际压缩比取决于内容（文本页 20:1 以上，
// 扫描页 3~5:1）。取 4:1 是偏保守的中值：真实文本页会让 L2 装下更多页，
// 即探针给出的 L2 命中数只会低估、不会高估。
const L2_MODEL_COMPRESSION = 4;
class BlobMock {
    constructor(w, h, type) {
        this.width = w;
        this.height = h;
        this.type = type || '';
        this.size = Math.max(1, Math.ceil(w * h * 4 / L2_MODEL_COMPRESSION));
        this.__is_blob = true;
    }
}
class ImageBitmapMock {
    constructor(w = 0, h = 0) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; this.width = 0; this.height = 0; }
}
const cancelledError = () => {
    const e = new Error('render cancelled');
    e.name = 'RenderingCancelledException';
    return e;
};

/** 同页合流（render-worker-host 的 coalesce_key 语义）：旧请求立即作废。 */
function workerCoalesce(pageNum) {
    for (const list of [WORKER.main, WORKER.pre, WORKER.running]) {
        const i = list.findIndex((j) => j.pageNum === pageNum);
        if (i < 0) continue;
        const [job] = list.splice(i, 1);
        count('raster_coalesced');
        if (job.fromPump) C.pump_cancelled++;
        job.reject(cancelledError());
        return;
    }
}
function workerRender(pageNum, cssW, dpr, isPrerender) {
    // 同一帧内对同一页的第二次请求：同步重复派发（seq 守护注定丢掉一次）。
    if (LAST_REQUEST.get(pageNum) === FAKE.now) count('raster_dup_request');
    LAST_REQUEST.set(pageNum, FAKE.now);
    workerCoalesce(pageNum);
    count('raster_requested');
    // 运动期降密度上限作用在可见页上 = 该页马上要被全量升清重渲一次。
    if (!isPrerender && Math.abs(dpr - reader._DR_MOTION_DPR_MAX) < 1e-6 && pages[pageNum - 1]?.is_visible) {
        count('raster_motion_capped');
    }
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const job = { id: ++WORKER.seq, pageNum, cssW, dpr, isPrerender, promise, resolve, reject, remaining: 1,
        fromPump: IN_PUMP === true };
    if (isPrerender) WORKER.pre.push(job); else WORKER.main.unshift(job);
    // 可见页抢占：槽位全被预渲染占住时，牺牲最新插入的那个预渲染在途任务。
    if (!isPrerender && WORKER.running.length >= WORKER.maxInflight) {
        for (let i = WORKER.running.length - 1; i >= 0; i--) {
            const r = WORKER.running[i];
            if (!r.isPrerender) continue;
            WORKER.running.splice(i, 1);
            count('raster_cancelled');
            if (r.fromPump) C.pump_cancelled++;
            r.reject(cancelledError());
            break;
        }
    }
    return promise;
}
function workerPump() {
    while (WORKER.running.length < WORKER.maxInflight) {
        let job = WORKER.main.shift();
        if (!job) {
            const preRunning = WORKER.running.filter((j) => j.isPrerender).length;
            if (WORKER.pre.length && preRunning < WORKER.maxPre) job = WORKER.pre.shift();
        }
        if (!job) break;
        WORKER.running.push(job);
    }
}
function workerStep() {
    workerPump();
    for (let i = WORKER.running.length - 1; i >= 0; i--) {
        const job = WORKER.running[i];
        if (--job.remaining > 0) continue;
        WORKER.running.splice(i, 1);
        if (job.fromPump) C.pump_raster++;
        count('raster_page');
        const w = Math.ceil(job.cssW * job.dpr);
        const h = Math.ceil(w / ASPECT);
        count('raster_megapixel', Math.ceil((w * h) / 1e6));
        const key = job.pageNum + '|' + job.cssW + '|' + job.dpr;
        if (RENDERED_KEYS.has(key)) {
            count('raster_repeat');
            // 旧位图当时仍在缓存里 = 纯可避免的重复（缓存命中却被重新栅格化）。
            const e = reader._page_bitmap_cache.get(job.pageNum - 1);
            const cached = !!(e && e.pm === reader.page_manager && e.css_w === job.cssW && e.dpr >= job.dpr);
            if (cached) count('raster_repeat_avoidable');
            const pd = pages[job.pageNum - 1];
            REPEAT_LOG.push({
                key, cached,
                vis: !!pd?.is_visible,
                canvasCssW: pd?.pdf_render_css_width || 0,
                canvasDpr: pd?.pdf_render_dpr || 0,
                hasCanvas: !!pd?.pdf_canvas,
                seq: pd?.pdf_render_seq || 0,
                promise: !!pd?.pdf_render_promise,
                pending: reader._dr_has_pending_commit(job.pageNum - 1),
                cachePages: [...reader._page_bitmap_cache.keys()].join(' '),
            });
        } else RENDERED_KEYS.add(key);
        C.raster_completed++;
        if (job.isPrerender) notePrerenderProduced(job.pageNum - 1, w * h * 4);
        job.resolve({ bitmap: new ImageBitmapMock(w, h), width: w, height: h, pageW: 595, pageH: 842 });
    }
    workerPump();
}
function workerCancel(pageNum) {
    for (const list of [WORKER.main, WORKER.pre, WORKER.running]) {
        const i = list.findIndex((j) => j.pageNum === pageNum);
        if (i < 0) continue;
        const [job] = list.splice(i, 1);
        count('raster_cancelled');
        if (job.fromPump) C.pump_cancelled++;
        job.reject(cancelledError());
        return true;
    }
    return false;
}
function workerCancelQueuedPrerenders(keep) {
    const kept = [];
    for (const job of WORKER.pre) {
        if (keep && keep.has(job.pageNum - 1)) { kept.push(job); continue; }
        count('raster_cancelled');
        job.reject(cancelledError());
    }
    WORKER.pre = kept;
}

/* ════════════════════════════════════════════════════════════════════════
 * 计数型 DOM
 * ════════════════════════════════════════════════════════════════════════ */
const READ_SRC = {};
const readLayout = (src) => { count('layout_read'); READ_SRC[src] = (READ_SRC[src] || 0) + 1; };

function matchClass(el, cls) {
    return String(el.className || '').split(/\s+/).includes(cls);
}
function findDescendant(el, cls) {
    for (const c of el.children || []) {
        if (matchClass(c, cls)) return c;
        const r = findDescendant(c, cls);
        if (r) return r;
    }
    return null;
}
function findAllDescendants(el, cls, out = []) {
    for (const c of el.children || []) {
        if (matchClass(c, cls)) out.push(c);
        findAllDescendants(c, cls, out);
    }
    return out;
}

/** L2 编码画布：1:1 拷贝 + PNG 编码，不是显示提交（不进 commit_draw）。 */
class OffscreenCanvasMock {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext() { return makeCtx(() => null); }
    convertToBlob(opts) {
        count('l2_encode');
        return Promise.resolve(new BlobMock(this.width, this.height, opts?.type));
    }
}

function makeElement(tag = 'div') {
    let offsetTop = 0;
    let offsetHeight = 0;
    const el = {
        tagName: tag.toUpperCase(),
        style: {},
        dataset: {},
        className: '',
        children: [],
        parentNode: null,
        __page: null,
        clientWidth: 0,
        clientHeight: 0,
        scrollWidth: 0,
        scrollHeight: 0,
        scrollTop: 0,
        textContent: '',
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); },
            remove(c) { this._s.delete(c); },
            contains(c) { return this._s.has(c); },
            toggle(c, on) {
                if (on === undefined ? this._s.has(c) : !on) this._s.delete(c);
                else this._s.add(c);
            },
        },
        appendChild(c) {
            if (c && c.tagName === 'CANVAS' && el.__page != null) c.__page = el.__page;
            c.parentNode = el;
            el.children.push(c);
            return c;
        },
        prepend(c) {
            if (c && c.tagName === 'CANVAS' && el.__page != null) c.__page = el.__page;
            c.parentNode = el;
            el.children.unshift(c);
            return c;
        },
        insertBefore(c) { return el.appendChild(c); },
        replaceChild(fresh, old) {
            const i = el.children.indexOf(old);
            if (i >= 0) el.children[i] = fresh; else el.children.push(fresh);
            if (fresh && fresh.tagName === 'CANVAS' && el.__page != null) fresh.__page = el.__page;
            fresh.parentNode = el;
            old.parentNode = null;
            return old;
        },
        removeChild(c) {
            const i = el.children.indexOf(c);
            if (i >= 0) el.children.splice(i, 1);
            c.parentNode = null;
            return c;
        },
        replaceChildren(...nodes) {
            for (const c of el.children) c.parentNode = null;
            el.children = [];
            for (const n of nodes) el.appendChild(n);
        },
        remove() { if (el.parentNode) el.parentNode.removeChild(el); },
        addEventListener() {}, removeEventListener() {},
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        querySelector(sel) {
            const cls = String(sel).replace(/^\./, '').split(':')[0];
            return findDescendant(el, cls);
        },
        querySelectorAll(sel) {
            const cls = String(sel).replace(/^\./, '').split(':')[0];
            return findAllDescendants(el, cls);
        },
        getContext() { return makeCtx(); },
        getBoundingClientRect() {
            readLayout('element.rect');
            return { left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
        },
        get offsetTop() { readLayout('page.offsetTop'); return offsetTop; },
        set offsetTop(v) { offsetTop = v; },
        get offsetHeight() { readLayout('page.offsetHeight'); return offsetHeight; },
        set offsetHeight(v) { offsetHeight = v; },
    };
    return el;
}

function makeCtx(pageIndexGetter) {
    return {
        setTransform() {}, clearRect() {}, save() {}, restore() {}, beginPath() {}, moveTo() {},
        lineTo() {}, quadraticCurveTo() {}, arc() {}, ellipse() {}, fill() {}, stroke() {},
        closePath() {}, fillRect() {},
        drawImage() {
            const pi = pageIndexGetter();
            if (pi == null || !DRAW_STATS[pi]) return;   // 临时画布/离屏池画布不算整页提交
            count('commit_draw');
            DRAW_STATS[pi].draws++;
        },
    };
}

const DRAW_STATS = Array.from({ length: DOC_PAGES }, () => ({ draws: 0 }));

/* ════════════════════════════════════════════════════════════════════════
 * 可见页首内容延迟（100ms 硬预算）与预渲染字节账本
 *
 * 每帧遍历页状态，对「连续可见」的每一段（episode）记录：
 *   - 首次可见的帧号；
 *   - 首次出现内容（位图已提交 / 画布上有过 drawImage）的帧号。
 * 段在页离场时结束：离场前一直没内容的段是瞬态（页只是滑过去），不判失败；
 * 段持续到预算（6 帧）仍空白 → 记一条失败。
 * ════════════════════════════════════════════════════════════════════════ */
const VIS = { active: false, episodes: new Map(), maxFrames: 0, maxPage: -1, failures: [] };
function visTrackReset() { VIS.episodes.clear(); VIS.maxFrames = 0; VIS.maxPage = -1; VIS.failures.length = 0; }
function visTrackTake() { return { failures: VIS.failures.slice(), maxFrames: VIS.maxFrames, maxPage: VIS.maxPage }; }
function visTrackFrame() {
    if (!VIS.active) return;
    for (let i = 0; i < DOC_PAGES; i++) {
        const pd = pages[i];
        if (!pd) continue;
        const vis = pd.is_visible === true;
        const ep = VIS.episodes.get(i);
        if (!vis) { if (ep) VIS.episodes.delete(i); continue; }
        const content = (pd.pdf_render_css_width > 0) || DRAW_STATS[i].draws > 0;
        if (content) notePrerenderConsumed(i);
        if (!ep) {
            VIS.episodes.set(i, { start: C.frame, first: content ? 0 : -1, reported: false });
            continue;
        }
        if (ep.first >= 0) continue;
        if (content) {
            ep.first = C.frame - ep.start;
            if (ep.first > VIS.maxFrames) { VIS.maxFrames = ep.first; VIS.maxPage = i; }
        } else if (!ep.reported && C.frame - ep.start >= VIS_FRAME_BOUND) {
            ep.reported = true;
            VIS.failures.push('p' + (i + 1) + '@' + ((C.frame - ep.start) * FRAME_MS).toFixed(0) + 'ms');
        }
    }
}

// 预渲染产出的位图字节：完成时按页累计；该页之后上过屏就记为「被消费」，
// 否则这些字节就是纯内存增长（最终被驱逐或常驻）。
const PRERENDER_BYTES = new Map();
const PRERENDER_CONSUMED = new Set();
const PRERENDER_EVICTED = new Set();
// 预渲染字节账本（故意不挂在 C 上：C 会被 SWITCH_DELTAS/压力场景整体快照与还原）
const P = { pages: 0, bytes: 0, evicted_unseen: 0 };
function notePrerenderProduced(pageIndex, bytes) {
    P.pages++;
    P.bytes += bytes;
    PRERENDER_BYTES.set(pageIndex, (PRERENDER_BYTES.get(pageIndex) || 0) + bytes);
}
function notePrerenderConsumed(pageIndex) {
    if (PRERENDER_BYTES.has(pageIndex)) PRERENDER_CONSUMED.add(pageIndex);
}


function noteRealloc(canvas, w, h, oldArea) {
    if (canvas.parentNode) {
        count('canvas_realloc_live');
        if (process.env.FLIP_PROBE_DEBUG) {
            console.error('[live-alloc] page=' + canvas.__page + ' ' + (w || 0) + 'x' + (h || 0) + '\n' +
                (new Error().stack || '').split('\n').slice(3, 7).map((s) => s.trim()).join('\n'));
        }
    } else {
        count('canvas_realloc_fresh');
    }
    if (w > 0 && h > 0) C.canvas_realloc_bytes += Math.abs(w * h - oldArea) * 4;
}

/** 画布 mock：width/height 的**真实变化**计一次 backing-store 重分配。 */
function makeCanvas() {
    let w = 0, h = 0;
    const canvas = {
        tagName: 'CANVAS',
        style: {},
        className: '',
        parentNode: null,
        __pooled: false,
        __page: null,
        setAttribute() {}, removeAttribute() {}, getAttribute() { return null; },
        hasAttribute() { return false; },
        appendChild(c) { c.parentNode = canvas; return c; },
        removeChild(c) { if (c) c.parentNode = null; return c; },
        addEventListener() {}, removeEventListener() {},
        getContext() {
            const ctx = makeCtx(() => canvas.__page);
            this._ctx = ctx;
            return ctx;
        },
        getBoundingClientRect() {
            readLayout('canvas.rect');
            return { left: 0, top: 0, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
        },
        get width() { return w; },
        set width(v) {
            if (v === w) return;
            const oldArea = w * h;
            w = v;
            noteRealloc(canvas, w, h, oldArea);
        },
        get height() { return h; },
        set height(v) {
            if (v === h) return;
            const oldArea = w * h;
            h = v;
            noteRealloc(canvas, w, h, oldArea);
        },
        remove() { if (canvas.parentNode) canvas.parentNode.removeChild(canvas); },
    };
    return canvas;
}

/* ════════════════════════════════════════════════════════════════════════
 * 沙箱：真实 ResolutionController + DocumentReaderManager
 * ════════════════════════════════════════════════════════════════════════ */
const quietConsole = {
    log() {}, info() {}, debug() {},
    warn: (...a) => console.warn(...a),
    error: (...a) => console.error(...a),
};

const documentMock = {
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElement: (tag) => (tag === 'canvas' ? makeCanvas() : makeElement(tag)),
    createDocumentFragment: () => makeElement('#fragment'),
    addEventListener() {}, removeEventListener() {},
    body: makeElement('body'),
    documentElement: makeElement('html'),
    activeElement: null,
};

const windowMock = {
    state: {},
    // L2 压缩副本缓存默认关闭（开发者实验开关）。本探针的 L2 变异要有意义，
    // 必须显式打开；apply_perf_tier 随后按档位下发预算。
    __devL2BitmapCache: true,
    DRAW_CONFIG: {
        baseDpr: 2, dprMax: 4, dprStep: 0.25, dynamicDprEnabled: true,
        penEffectMode: 'off', penColor: '#123456', penWidth: 5,
        momentumEnabled: true,
    },
    devicePixelRatio: 2,
    innerWidth: VIEW_W,
    innerHeight: VIEW_H,
    requestIdleCallback: fakeRIC,
    cancelIdleCallback() {},
    matchMedia: () => ({ addEventListener() {} }),
};
const performanceMock = { now: () => FAKE.now, memory: undefined };

// 1) 真实 ResolutionController（DPR 唯一事实来源）
const RC_SRC = fs.readFileSync(path.join(ROOT, 'src/modules/canvas/resolution-controller.js'), 'utf8');
new Function('window', 'performance', 'console', RC_SRC)(windowMock, performanceMock, quietConsole);
const ResolutionController = windowMock.ResolutionController;
const realMarkInteraction = ResolutionController.mark_interaction.bind(ResolutionController);
ResolutionController.mark_interaction = function () { count('mark_interaction'); return realMarkInteraction(); };

// 2) 真实 DocumentReaderManager（整段类，stubs 与 zoom-perf-probe 同源）
const stubs = `
const InputSource = class {}, PinchZoomSourceV2 = class {}, ZoomWallDamper = class {};
const DocumentReaderPageManager = class {};
const history_execute_command = () => Promise.resolve(), history_init_manager = () => {};
const history_validate_undo = () => false, history_validate_redo = () => false;
const history_handle_undo = () => {}, history_handle_redo = () => {};
const history_handle_state_change = () => {}, history_trim_undo_front = () => {};
const history_peek_undo = () => null, history_peek_redo = () => null;
const DrawCommand = class {}, ClearCommand = class {};
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
`;
const start = SRC.indexOf('const PDF_DPR_LADDER');
const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
if (start < 0 || end < 0) throw new Error('找不到 DocumentReaderManager 的类边界');
const ReaderClass = new Function('window', 'document', 'performance', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'setTimeout', 'clearTimeout',
    'ImageBitmap', 'createImageBitmap', 'localStorage', 'getComputedStyle',
    'ResizeObserver', 'IntersectionObserver', 'console', 'Worker', 'OffscreenCanvas',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;')(
    windowMock, documentMock, performanceMock, fakeRAF, fakeCancelRAF,
    fakeRIC, fakeSetTimeout, fakeClearTimeout,
    ImageBitmapMock, (canvas) => {
        if (canvas && canvas.__is_blob) {
            count('l2_decode');
            return Promise.resolve(new ImageBitmapMock(canvas.width, canvas.height));
        }
        count('archive_readback');
        return Promise.resolve(new ImageBitmapMock(canvas.width, canvas.height));
    },
    { getItem: () => null, setItem() {} },
    () => ({ paddingTop: '16px', rowGap: '16px', gap: '16px' }),
    function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    function IntersectionObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    quietConsole, function Worker() {}, OffscreenCanvasMock);

/* ════════════════════════════════════════════════════════════════════════
 * 固定场景
 * ════════════════════════════════════════════════════════════════════════ */
const reader = new ReaderClass();
// 本探针用虚拟时钟快进整段时间：有界等待的超时逃生会在这里被误触发
// （大量 RenderTimeoutError → 重试 → 重复栅格化），而超时语义本身由
// reader-blank-page 的 F3 用真实定时器覆盖。这里关闭它。
reader._render_wait_max_ms = Number.MAX_SAFE_INTEGER;

const container = makeElement('div');
{
    let cw = VIEW_W, ch = VIEW_H;
    Object.defineProperty(container, 'clientWidth', { get() { readLayout('container.clientWidth'); return cw; }, set: (v) => { cw = v; } });
    Object.defineProperty(container, 'clientHeight', { get() { readLayout('container.clientHeight'); return ch; }, set: (v) => { ch = v; } });
}
const wrapper = makeElement('div');
{
    let sh = 0;
    Object.defineProperty(wrapper, 'scrollHeight', { get() { readLayout('wrapper.scrollHeight'); return sh; }, set: (v) => { sh = v; } });
    wrapper.getBoundingClientRect = () => {
        readLayout('wrapper.rect');
        return { left: 0, top: reader.dr_canvas_y, right: VIEW_W, bottom: VIEW_H, width: VIEW_W, height: VIEW_H };
    };
}

const overlayMock = {
    invalidate_transform() { count('overlay_invalidate'); },
    hide() {}, show() {}, sync_dpr_now() {},
};
const renderHostMock = {
    available: true,
    ensure_document: async () => true,
    render: (pageNum, cssW, dpr, isPrerender) => workerRender(pageNum, cssW, dpr, isPrerender),
    cancel_render: (pageNum) => workerCancel(pageNum),
    cancel_queued_prerenders: (keep) => workerCancelQueuedPrerenders(keep),
    set_throttled(on) { C.render_host_throttle++; WORKER.maxInflight = on ? 1 : 2; },
};

const folderMock = {
    pdfDoc: {
        // 主线程回退路径：真实渲染线程失败时才会走到。探针里让它可运行、
        // 按一次整页主线程栅格化计分（主线程阻塞比 worker 更贵）。
        getPage: async () => ({
            getViewport: ({ scale }) => ({ width: 595 * scale, height: 842 * scale }),
            render: () => {
                count('raster_page_main');
                const promise = Promise.resolve();
                promise.catch(() => {});
                return { promise, cancel() {} };
            },
        }),
        cleanup() { return undefined; },
    },
    pages: [],
};

const mkTileRenderer = (i) => ({
    estimate_bytes: () => 0,
    tileInfos: [],
    update_visible_tile_dpr(scale) {
        count('tile_dpr_update');
        TILE_DPR[i] = scale;
    },
});
const TILE_DPR = {};

const pages = [];
for (let i = 0; i < DOC_PAGES; i++) {
    pages.push({
        index: i, page_num: i + 1, aspect_ratio: ASPECT,
        page_element: null, _img_el: null, render_mode: 'pdfjs',
        stroke_history: [], is_visible: false, is_tiles_initialized: false,
        is_virtualized: false, tile_renderer: null,
        coord_width: 0, coord_height: 0,
        pdf_canvas: null, pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
        _dr_commit_pending: false, loaded: true,
    });
}
const pagesProxy = new Proxy(pages, {
    get(target, prop, recv) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) count('page_visit');
        return Reflect.get(target, prop, recv);
    },
});

const pageManagerMock = {
    pages_list: pagesProxy,
    current_index: START_PAGE,
    get_current_page: () => pages[pageManagerMock.current_index],
    get_page_count: () => DOC_PAGES,
    nav_next() {
        if (pageManagerMock.current_index >= DOC_PAGES - 1) return false;
        pageManagerMock.current_index++;
        return true;
    },
    nav_prev() {
        if (pageManagerMock.current_index <= 0) return false;
        pageManagerMock.current_index--;
        return true;
    },
};

reader._scroll_container = container;
reader._zoom_wrapper = wrapper;
reader._cached_container_rect = null;
reader._dr_transform_changed = true;
reader.active_page_index = START_PAGE;
reader.page_manager = pageManagerMock;
reader.batch_draw = {
    overlay: overlayMock, _tileRenderer: null,
    batch_draw_handle_flush() {}, batch_draw_delete_all() {},
    batch_draw_handle_end: async () => {},
};
reader._pages_with_tiles = new Set();
reader._render_host = renderHostMock;
reader._active_folder = folderMock;
reader._get_active_folder = () => folderMock;
reader._ensure_render_host = async () => renderHostMock;
reader._pending_first_render = false;
reader.apply_perf_tier('balanced');   // 真实方法：13 个字段 + 缓存/池清理
reader._dr_last_move_time = FAKE.now - 10;
reader.dr_scale = 1;
reader.dr_cached_inv_scale = 1;
reader.dr_move_bound = { min_x: 0, max_x: 0, min_y: 0, max_y: 0 };
reader.dr_min_scale = 0.25;
reader.dr_max_scale = 8;

// 批注瓦片：真实方法的入口会建 TileRenderer（需要整条批注子系统）。
// 这里只保留它对翻页帧的**成本形态**：初始化一页 + 登记进 _pages_with_tiles。
reader._init_page_tiles = function (i) {
    const pd = pages[i];
    if (!pd || pd.is_tiles_initialized) return;
    pd.is_tiles_initialized = true;
    pd.tile_renderer = mkTileRenderer(i);
    this._pages_with_tiles.add(i);
};
reader._destroy_page_tiles = function (i) {
    const pd = pages[i];
    if (pd) { pd.is_tiles_initialized = false; pd.tile_renderer = null; }
    this._pages_with_tiles.delete(i);
};

// 缩略图预取：独立车道（sidebar-thumb-* 测试覆盖），这里只保留它对翻页帧的
// 调度成本形态——每次翻页经 _update_page_indicator 武装一个 idle 回调。
reader._pump_sidebar_thumb_prefetch = function () { count('sidebar_prefetch_pump'); };

// 计数包装：真实方法照常执行，只统计调用次数与归因页数。
const realSpawn = reader._spawn_page_element.bind(reader);
reader._spawn_page_element = function (i, w) {
    count('dom_mount');
    const el = realSpawn(i, w);
    el.__page = i;
    return el;
};
const realMoveBound = reader._dr_update_move_bound.bind(reader);
reader._dr_update_move_bound = function () { return realMoveBound(); };
const realSyncTransform = reader._dr_sync_transform.bind(reader);
reader._dr_sync_transform = function (impulse) {
    count('transform_write');
    return realSyncTransform(impulse);
};
const realMarkGesture = reader._dr_mark_render_gesture.bind(reader);
reader._dr_mark_render_gesture = function () { count('gesture_mark'); return realMarkGesture(); };
const realComputeLayout = reader._compute_page_layout.bind(reader);
reader._compute_page_layout = function () {
    count('layout_recompute');
    const before = C.page_visit;
    const out = realComputeLayout();
    C.layout_pages += C.page_visit - before;
    return out;
};
const realScan = reader._check_page_visibility.bind(reader);
reader._check_page_visibility = function (options) {
    count('visibility_scan');
    if (reader._dr_flip_anim_timer !== null) {
        C.scan_during_flip_anim++;
        // 不在翻页调用栈里的扫描 = 动画结束后的落点补扫（或动画期间的自发扫描）。
        if (!FLIP_JUST_HAPPENED) C.anim_settle_scans++;
    }
    const before = C.page_visit;
    const out = realScan(options);
    C.scan_pages += C.page_visit - before;
    return out;
};
const realFlipStart = reader._dr_flip_animate_start.bind(reader);
reader._dr_flip_animate_start = function () {
    C.flip_anim_start++;
    FLIP_JUST_HAPPENED = true;
    return realFlipStart();
};
const realVisible = reader._on_page_visible.bind(reader);
// 冷区场景的诊断轨迹（正常运行时为 null，不参与任何指标）。
let COLD_TRACE = null;
reader._on_page_visible = function (i) {
    count('page_visible');
    const pd = pages[i];
    if (COLD_TRACE && pd) {
        COLD_TRACE.push({
            i, css: pd.pdf_render_css_width || 0, dpr: pd.pdf_render_dpr || 0,
            promise: !!pd.pdf_render_promise,
            pending: this._dr_has_pending_commit(i),
            done: !!pd._dr_placeholder_done,
            paused: this._dr_renders_paused(),
        });
    }
    return realVisible(i);
};
const realHidden = reader._on_page_hidden.bind(reader);
reader._on_page_hidden = function (i) {
    count('page_hidden');
    return realHidden(i);
};
const realSchedulePrerender = reader._schedule_prerender.bind(reader);
reader._schedule_prerender = function (indices, active) {
    const out = realSchedulePrerender(indices, active);
    C.prerender_scheduled = (C.prerender_scheduled || 0) + (reader._prerender_queue?.length || 0);
    return out;
};
const realPrerenderPage = reader._prerender_page.bind(reader);
reader._prerender_page = async function (i, skip, gen) {
    count('prerender_dispatch');
    let done = false;
    try {
        const out = await realPrerenderPage(i, skip, gen);
        done = true;
        return out;
    } finally {
        if (!done) count('prerender_rejected');
        else if (!WORKER.running.some((j) => j.pageNum === pages[i].page_num)
            && !RENDERED_KEYS.has(pages[i].page_num + '|' + pages[i].pdf_render_css_width + '|' + pages[i].pdf_render_dpr)) {
            count('prerender_noop');
        }
    }
};
const realRenderDirect = reader._render_pdf_page_direct.bind(reader);
reader._render_pdf_page_direct = function (i, force, isPre, isPh, tag) {
    count('render_call');
    if (isPh) {
        C.placeholder_dispatch++;
        const pd = pages[i];
        if (tag === 'preview') {
            C.preview_dispatch++;
            // 「已经渲染过」的判据与产品代码同源：离场只清 css 宽，dpr 留着上次的印记。
            if ((pd?.pdf_render_dpr || 0) > 0) C.preview_prior_rendered++;
        } else if (tag === 'pump') {
            C.pump_placeholder++;
            const slots = WORKER.running.filter((j) => !j.isPrerender).length;
            C.pump_slots_frame_sum += slots;
            if (slots > C.pump_slots_max) C.pump_slots_max = slots;
        }
    }
    // 泵请求在派发瞬间占用的前台槽位要记在它自己头上：占位是前台渲染，
    // 与可见页的真实渲染抢同一组槽位（maxInflight）。
    const prev = IN_PUMP;
    if (tag === 'pump') IN_PUMP = true;
    try { return realRenderDirect(i, force, isPre, isPh); } finally { IN_PUMP = prev; }
};

// 归因计数（不进加权总分）：期望渲染参数的重复计算与逐页重复的虚拟化判定，
// 正是本轮要消除的两类重复工作。定义成不可枚举，避免被 SWITCH_DELTAS /
// 压力场景的整体快照与还原当成计分单元。
Object.defineProperty(C, 'desired_params', { value: 0, writable: true, enumerable: false });
const realDesired = reader._pdf_desired_render_params.bind(reader);
reader._pdf_desired_render_params = function (...a) {
    C.desired_params++;
    return realDesired(...a);
};
Object.defineProperty(C, 'dom_virtualize_calls', { value: 0, writable: true, enumerable: false });
const realDomVirt = reader._dom_virtualize;
reader._dom_virtualize = function () {
    C.dom_virtualize_calls++;
    return realDomVirt.call(reader);
};
const realBitmapGet = reader._bitmap_cache_get.bind(reader);
reader._bitmap_cache_get = function (...a) {
    count('bitmap_get');
    const r = realBitmapGet(...a);
    count(r ? 'bitmap_hit' : 'bitmap_miss');
    return r;
};
const realBitmapPut = reader._bitmap_cache_put.bind(reader);
reader._bitmap_cache_put = function (...a) { count('bitmap_put'); return realBitmapPut(...a); };
const realBitmapDelete = reader._bitmap_cache_delete.bind(reader);
reader._bitmap_cache_delete = function (...a) {
    const had = reader._page_bitmap_cache.has(a[0]);
    if (had) count('bitmap_evict');
    const out = realBitmapDelete(...a);
    // 预渲染产出、还没上过屏就被驱逐 = 这份栅格化与内存纯属浪费
    if (had && PRERENDER_BYTES.has(a[0]) && !PRERENDER_CONSUMED.has(a[0]) && !PRERENDER_EVICTED.has(a[0])) {
        PRERENDER_EVICTED.add(a[0]);
        P.evicted_unseen += PRERENDER_BYTES.get(a[0]);
    }
    return out;
};
const realL2Lookup = reader._bitmap_l2_lookup.bind(reader);
reader._bitmap_l2_lookup = function (...a) {
    C.l2_lookup++;
    const e = realL2Lookup(...a);
    if (e) C.l2_hit++;
    return e;
};

// 挂起提交：记录原因与等待时长
const DEFERRED_LOG = [];
const realDeferCommit = reader._dr_defer_commit.bind(reader);
reader._dr_defer_commit = function (job) {
    const reason = reader._dr_renders_paused() ? 'gesture' : 'throttle';
    if (job.is_placeholder) C.placeholder_deferred++;
    if (reader._deferred_commits.has(job.page_index)) count('commit_drop');
    DEFERRED_LOG.push({ page: job.page_index, at: FAKE.now, reason });
    count('commit_deferred');
    return realDeferCommit(job);
};
const realCancelDeferred = reader._dr_cancel_page_deferred_commit.bind(reader);
reader._dr_cancel_page_deferred_commit = function (i) {
    const had = reader._deferred_commits.has(i);
    const out = realCancelDeferred(i);
    if (had) count('commit_drop');
    return out;
};
const realCommit = reader._pdf_commit_render_result.bind(reader);
reader._pdf_commit_render_result = function (...a) {
    if (process.env.FLIP_PROBE_DEBUG) console.error('[commit]', a[0], 'my_seq=' + a[7], 'cur_seq=' + pages[a[0]].pdf_render_seq, 'vis=' + pages[a[0]].is_visible, 'pre=' + !!a[8]);
    const idx = DEFERRED_LOG.findIndex((e) => e.page === a[0]);
    if (idx >= 0) {
        const e = DEFERRED_LOG.splice(idx, 1)[0];
        C.max_commit_delay_ms = Math.max(C.max_commit_delay_ms, FAKE.now - e.at);
        C.commit_flush++;
    }
    const out = realCommit(...a);
    // 占位结果被过期/离场/序号丢弃：这一轮 0.5x 栅格化白做（泵请求的浪费面）。
    if (a[10] === true && out === false) C.placeholder_commit_discarded++;
    return out;
};

// 目标页跟踪：每次翻页后逐帧记录**当前页**的内容状态，直到它不再是当前页
// （用户已翻走 → transient）或窗口跑满。只有仍停在那里的页才参与硬守卫。
const TRACK_WINDOW = 30;
const TRACKS = [];
const FLIP_LOG = TRACKS;   // 同一个数组：结束时直接排序输出
let FLIP_SEQ = 0;
let CURRENT_TRACK = null;
C.current_blank_no_writer = 0;
function beginTrack(roundName, dir, target) {
    for (const t of TRACKS) {
        if (!t.done) { t.done = true; t.transient = t.firstContent < 0; }
    }
    const t = {
        order: ++FLIP_SEQ,
        round: roundName, dir, target, frames: 0,
        firstContent: -1, blank: 0, blankNoWriter: 0, lowres: 0,
        landY: 0, done: false, transient: false,
    };
    TRACKS.push(t);
    CURRENT_TRACK = t;
    return t;
}
function trackFrame() {
    const current = pageManagerMock.current_index;
    for (const t of TRACKS) {
        if (t.done) continue;
        if (t.target !== current) { t.done = true; t.transient = t.firstContent < 0; continue; }
        t.frames++;
        const pd = pages[t.target];
        if (pd) {
            const hasContent = (pd.pdf_render_css_width > 0) || DRAW_STATS[t.target].draws > 0;
            // 挂起提交的 flush 快照在表之外持有位图（_dr_flush_held_bytes）：
            // _dr_has_pending_commit 只认表，快照在途的那一两帧会被误判成「无写入者」。
            // 它们确实有写入者（位图已拿到、只是按 6ms/帧回贴），必须计入。
            const hasWriter = !!(pd.pdf_render_promise) || reader._dr_has_pending_commit(t.target)
                || (reader._dr_flush_held_bytes || 0) > 0
                || WORKER.running.some((j) => j.pageNum === pd.page_num)
                || WORKER.main.some((j) => j.pageNum === pd.page_num)
                || WORKER.pre.some((j) => j.pageNum === pd.page_num);
            if (hasContent) {
                if (t.firstContent < 0) t.firstContent = t.frames;
                const want = reader._pdf_desired_render_params(t.target, pd, false);
                if ((pd.pdf_render_dpr || 0) < want.target_dpr - 0.001) t.lowres++;
            } else {
                t.blank++;
                if (!hasWriter) {
                    t.blankNoWriter++;
                    C.current_blank_no_writer++;
                    if (process.env.FLIP_PROBE_DEBUG) {
                        console.error('[no-writer] t=' + FAKE.now.toFixed(0) + ' target=' + t.target,
                            'vis=' + pd.is_visible, 'el=' + !!pd.page_element,
                            'promise=' + !!pd.pdf_render_promise, 'pending=' + reader._dr_has_pending_commit(t.target),
                            'canvas=' + (pd.pdf_canvas ? pd.pdf_canvas.width + 'x' + pd.pdf_canvas.height : 'null'),
                            'cssW=' + pd.pdf_render_css_width, 'dpr=' + pd.pdf_render_dpr,
                            'paused=' + reader._dr_renders_paused(),
                            'inflight=' + reader._render_in_flight,
                            'pre=' + WORKER.pre.length + ' main=' + WORKER.main.length + ' run=' + WORKER.running.length);
                    }
                }
            }
        }
        if (t.frames >= TRACK_WINDOW) t.done = true;
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 帧循环
 * ════════════════════════════════════════════════════════════════════════ */
async function frame() {
    FAKE.now += 16.7;
    C.frame++;
    workerStep();
    const hadAnim = reader._dr_flip_anim_timer;
    runDueTimers();
    if (hadAnim !== null && reader._dr_flip_anim_timer === null) C.flip_anim_fired++;
    flushRafs();
    const idle = FAKE.idles.shift();
    if (idle) idle();
    trackFrame();
    visTrackFrame();
    FLIP_JUST_HAPPENED = false;
    // 微任务清空：await 一次即可让当前已排队的整条链跑完
    await Promise.resolve();
    await Promise.resolve();
}
async function advanceFrames(n) { for (let i = 0; i < n; i++) await frame(); }

/**
 * 100ms 可见性硬预算的压力场景：长惯性滑行 + 重预渲染排队。
 *
 * 真实 `_dr_start_momentum` / `_dr_momentum_tick` 驱动（每段速度耗尽后再次起手，
 * 模拟手指持续甩动 = 一段长惯性）；起手前先让单次翻页的 ±10 预渲染入队，
 * 于是滑行期间渲染线程里压着后台预渲染。
 *
 * 本场景只观察行为：计分关闭、结束后计数器整体还原，因此不改变加权总分与
 * 输出等价性快照的口径。它要证明的是「可见页首内容 ≤ 100ms」与预渲染字节账本。
 * @returns {{vis: object, segments: number, produced: number, evicted: number}}
 */
async function runFlingScenario() {
    const outerC = { ...C };
    const savedAux = { desired_params: C.desired_params, dom_virtualize_calls: C.dom_virtualize_calls };
    const bytes0 = P.bytes;
    const evicted0 = P.evicted_unseen;
    let segments = 0;
    // 惯性段也按同一权重表计价（A/B 的成本面），但整段从翻页总分里整体扣掉：
    // 开始前/结束后各取一次快照，原始口径（压力场景不计分）保持不变。
    let flingTotal = 0;
    let flingStart = null;
    try {
        // 先把上一轮的预渲染排空，避免残余在途混进来
        for (let guard = 0; guard < 10 &&
            (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length); guard++) {
            await advanceFrames(20);
        }

        // 页矮一些，一次长滑行才能真的跨过几页（场景内的工作不计入翻页总分）
        reader.dr_scale = 0.5;
        reader.dr_cached_inv_scale = 2;
        reader._dr_apply_scale(true);
        await advanceFrames(30);

        // 重预渲染排队：单次翻页预暖（此刻连点窗口未开）把 ±10 页塞进渲染线程队列
        reader._dr_flip_recent_until = 0;
        reader._prerender_for_navigation(pageManagerMock.current_index);

        flingStart = { ...C };
        visTrackReset();
        for (let f = 0; f < 400 && segments < 4; f++) {
            if (reader._dr_momentum_raf == null) {
                // 再次起手：模拟手指仍在屏幕上继续甩
                reader._dr_gesture_vx = 0;
                reader._dr_gesture_vy = -60;
                reader._dr_last_move_time = FAKE.now - 10;
                reader._dr_update_move_bound();
                reader._dr_update_canvas_position();
                if (reader._dr_start_momentum()) segments++;
            }
            await frame();
        }
        for (let f = 0; f < 90; f++) await frame();   // 惯性自然收尾 + 补扫
        flingTotal = scoreDelta(flingStart, C);
    } finally {
        for (const k of Object.keys(C)) C[k] = outerC[k];
        C.desired_params = savedAux.desired_params;
        C.dom_virtualize_calls = savedAux.dom_virtualize_calls;
    }

    const vis = visTrackTake();
    const produced = P.bytes - bytes0;
    const evicted = P.evicted_unseen - evicted0;
    console.log('      （惯性 ' + segments + ' 段：可见页首内容最大 ' +
        (vis.maxFrames * FRAME_MS).toFixed(1) + 'ms，加权成本 ' + flingTotal + '，预渲染产出 ' +
        (produced / 1048576).toFixed(1) + 'MiB，其中未上屏即被驱逐 ' + (evicted / 1048576).toFixed(1) + 'MiB）');
    return { vis, segments, produced, evicted, total: flingTotal };
}

/**
 * 冷区拖拽压力：预渲染追不上时的前缘（预览 / 紧急泵 / 占位提交）。
 *
 * 固定场景：跳到从未预热过的页区，临时关闭预取（模拟重文档 / 慢磁盘下
 * 预渲染赶不上视口推进），然后两遍相同的 40 帧真实拖拽：第一遍这些页从未
 * 渲染过，第二遍它们「曾经渲染过、画布已释放」（离场只清 css 宽，dpr 保留）。
 * 全程通过真实方法驱动：_scroll_to_page / _dr_sync_transform /
 * _check_page_visibility / _on_page_visible / 紧急预渲染泵。
 * 只观察：结束后计数器整体还原，不影响翻页总分。
 */
async function runColdScenario() {
    const outerC = { ...C };
    const savedAux = { desired_params: C.desired_params, dom_virtualize_calls: C.dom_virtualize_calls };
    const COLD_PAGE = 140;
    const AUX_NAMES = ['placeholder_dispatch', 'preview_dispatch', 'preview_prior_rendered',
        'pump_placeholder', 'pump_raster', 'pump_cancelled', 'pump_slots_frame_sum',
        'pump_slots_max', 'placeholder_deferred', 'placeholder_commit_discarded'];
    const aux0 = Object.fromEntries(AUX_NAMES.map((n) => [n, C[n] || 0]));
    let totalCost = 0;
    let traceSummary = null;
    let coldAttribution = null;
    try {
        // 回到 1x，把上一场景的惯性/提交尾巴跑完。
        reader.dr_scale = 1;
        reader.dr_cached_inv_scale = 1;
        reader._dr_apply_scale(true);
        await advanceFrames(80);
        for (let guard = 0; guard < 10 &&
            (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length); guard++) {
            await advanceFrames(20);
        }

        // 不关预取：泵自身要求 _prerender_enabled（见 _dr_prerender_pump_tick 入口），
        // 关掉它等于把 P3 一起关掉。连续运动期 _schedule_prerender 已有运动门控，
        // idle 预取不会插队。
        visTrackReset();
        VIS.active = true;
        const start = { ...C };
        COLD_TRACE = [];
        const coldStartY = () => VIEW_H / 2 - ((COLD_PAGE * (BASE_H + 16) + 16) + BASE_H / 2);
        for (let pass = 0; pass < 2; pass++) {
            // 直接摆到冷区（不走 _scroll_to_page：它会先发起一次全量渲染，
            // 之后整段拖拽都只是在等那次挂起提交，预览永远轮不到）。
            reader.dr_canvas_y = coldStartY();
            reader._dr_update_canvas_position();
            reader.active_page_index = COLD_PAGE;
            pageManagerMock.current_index = COLD_PAGE;
            reader._dr_sync_transform();
            for (let f = 0; f < 60; f++) {
                // 真实拖拽帧的等价物：位移 + transform 写入（续期手势窗口）+ 可见性扫描。
                reader.dr_canvas_y -= 50;
                reader._dr_sync_transform();
                reader._check_page_visibility();
                await frame();
            }
            await advanceFrames(10);
        }
        totalCost = scoreDelta(start, C);
        coldAttribution = {
            raster_page: C.raster_page - (outerC.raster_page || 0),
            raster_requested: C.raster_requested - (outerC.raster_requested || 0),
            commit_draw: C.commit_draw - (outerC.commit_draw || 0),
            commit_deferred: C.commit_deferred - (outerC.commit_deferred || 0),
            render_call: C.render_call - (outerC.render_call || 0),
        };
        const trace = COLD_TRACE;
        const idx = trace.map((t) => t.i);
        traceSummary = {
            active_page: reader.active_page_index,
            visible_entries: trace.length,
            page_range: idx.length ? Math.min(...idx) + '..' + Math.max(...idx) : '-',
            eligible: trace.filter((t) => !t.css && !t.promise && !t.pending && !t.done).length,
            paused: trace.filter((t) => t.paused).length,
            prior_nocss: trace.filter((t) => t.dpr > 0 && !t.css).length,
            pending: trace.filter((t) => t.pending).length,
        };
        COLD_TRACE = null;
    } finally {
        for (const k of Object.keys(C)) C[k] = outerC[k];
        C.desired_params = savedAux.desired_params;
        C.dom_virtualize_calls = savedAux.dom_virtualize_calls;
    }
    const vis = visTrackTake();
    return {
        total: totalCost,
        max_frames: vis.maxFrames,
        first_content_ms: +(vis.maxFrames * FRAME_MS).toFixed(1),
        failures: vis.failures.length,
        trace: traceSummary,
        attribution: coldAttribution,
        ...Object.fromEntries(AUX_NAMES.map((n) => [n, (C[n] || 0) - aux0[n]])),
    };
}


/* ════════════════════════════════════════════════════════════════════════
 * 场景搭建：首屏页盒 + 初始布局
 * ════════════════════════════════════════════════════════════════════════ */
for (let i = 0; i < DOC_PAGES; i++) {
    pages[i].page_width = 595;
    pages[i].page_height = 842;
}
// 已浏览过的邻域：±12 页的真实 DOM 已存在（模拟「用户正在读第 21 页」）。
for (let i = Math.max(0, START_PAGE - 12); i <= Math.min(DOC_PAGES - 1, START_PAGE + 12); i++) {
    reader._ensure_page_element(i);
}
reader._compute_page_layout();
reader._apply_page_positions();
reader.dr_canvas_y = VIEW_H / 2 - ((START_PAGE * (BASE_H + 16) + 16) + BASE_H / 2);
reader._dr_sync_transform(true);

// 预热：跑几轮真实扫描 + idle 预渲染，把邻域栅格化好，再清零计数。
// 预热不是被测轨迹：它代表「文档已经打开并读了一会儿」。
reader.is_open = true;
reader._check_page_visibility();
await advanceFrames(50);
for (let guard = 0; guard < 20 && (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length); guard++) {
    await advanceFrames(20);
}
reader._check_page_visibility();
await advanceFrames(10);
// 预热收敛断言：否则轨迹里的数字会被预热尾巴污染。
if (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length || WORKER.main.length) {
    throw new Error('预热未收敛：预渲染队列/渲染线程仍有在途');
}

/* ════════════════════════════════════════════════════════════════════════
 * 轨迹执行
 * ════════════════════════════════════════════════════════════════════════ */
// 四轮之间的 scale 切换不属于翻页轨迹：切完、等重渲染窗口排空，把这段的增量
// 单独记账，最后从总分里扣掉（分轮得分也按同样的方式只看翻页本身）。
const SWITCH_DELTAS = [];
const ROUND_SCORES = [];
function snapshotUnits() { return Object.fromEntries(UNITS.map((u) => [u, C[u]])); }
function snapshotAll() {
    const o = {};
    for (const k of Object.keys(C)) {
        if (typeof C[k] === 'number' && k !== 'max_commit_delay_ms') o[k] = C[k];
    }
    return o;
}
function scoreDelta(a, b) {
    let s = 0;
    for (const u of UNITS) s += (b[u] - a[u]) * WEIGHTS[u];
    return s;
}
async function switchScale(s) {
    if (reader.dr_scale === s) return;
    const before = snapshotAll();
    reader.dr_scale = s;
    reader.dr_cached_inv_scale = 1 / s;
    reader._dr_apply_scale(true);
    await advanceFrames(80);
    for (let guard = 0; guard < 10 && (reader._prerender_queue.length > 0 || WORKER.running.length || WORKER.pre.length); guard++) {
        await advanceFrames(20);
    }
    const after = snapshotAll();
    const delta = {};
    for (const k of Object.keys(after)) delta[k] = after[k] - (before[k] || 0);
    SWITCH_DELTAS.push(delta);
}

async function flipOnce(dir, roundName) {
    const before = pageManagerMock.current_index;
    const target = before + dir;
    if (target < 0 || target >= DOC_PAGES) return;
    beginTrack(roundName, dir, target);
    if (dir > 0) await reader.handle_page_nav_next();
    else await reader.handle_page_nav_prev();
    // 落点位置在 _scroll_to_page 之后（防钳制后仍记录）
    const track = TRACKS[TRACKS.length - 1];
    if (track && track.target === target) track.landY = reader.dr_canvas_y;
}

// 预热成果不算「轨迹内重复」：RENDERED_KEYS 从这里开始记。
RENDERED_KEYS.clear();

// 可见页首内容延迟从轨迹开始计量（预热不算）。
VIS.active = true;
visTrackReset();

for (const round of ROUNDS) {
    await switchScale(round.scale);
    const roundStart = snapshotUnits();
    for (const dir of [1, -1]) {
        for (let k = 0; k < FLIPS_PER_BURST; k++) {
            await flipOnce(dir, round.name);
            await advanceFrames(round.gapFrames);
        }
        // 一轮方向结束后：让 360ms 动画到期 + 邻域预渲染排一部分
        await advanceFrames(SETTLE_FRAMES);
    }
    ROUND_SCORES.push({ name: round.name, total: scoreDelta(roundStart, snapshotUnits()) });
}
// 收尾：把最后几次翻页的目标跟踪窗口跑满。
await advanceFrames(TRACK_WINDOW);
for (const t of TRACKS) {
    if (!t.done) { t.done = true; t.transient = t.firstContent < 0; }
}
FLIP_LOG.sort((a, b) => a.order - b.order);

// 翻页 burst 的可见页首内容延迟结算（下面的惯性压力场景单独结算）。
const ROUND_VIS = visTrackTake();

// 用户可见输出快照：长惯性压力场景在它之后跑，不改变 OUTPUT 的等价性判据。
// 位图账本与缓存字节也在这里定格（压力场景之后的状态不属于翻页轨迹的度量）。
const BITMAP_BYTES_AT_ROUNDS_END = reader._bitmap_cache_bytes || 0;
const LEDGER_AT_ROUNDS_END = { pages: P.pages, bytes: P.bytes, evicted: P.evicted_unseen };
const VISIBLE_AT_ROUNDS_END = (() => {
    const out = [];
    for (const pd of pages) {
        if (!pd.is_visible) continue;
        const tr = pd.tile_renderer;
        out.push([
            pd.index,
            +Number(pd.pdf_render_dpr || 0).toFixed(3),
            pd.pdf_canvas ? pd.pdf_canvas.width + 'x' + pd.pdf_canvas.height : 'null',
            tr ? +(TILE_DPR[pd.index] ?? 0).toFixed(3) : null,
            +(pd.pdf_render_css_width || 0).toFixed(1),
        ].join(':'));
    }
    return out.join(',');
})();

// 长惯性 + 重预渲染排队（只观察，不计入加权总分）。
const FLING = await runFlingScenario();

// 冷区拖拽压力：预览/紧急泵/占位提交真正被执行的场景（同样只观察）。
const COLD = await runColdScenario();

// scale 切换不属于翻页轨迹：把它在计数里留下的增量扣回去（分轮得分同理）。
for (const delta of SWITCH_DELTAS) {
    for (const k of Object.keys(delta)) {
        if (Object.prototype.hasOwnProperty.call(C, k) && typeof C[k] === 'number') C[k] -= delta[k];
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 输出等价快照（硬约束，不是分数）
 * ════════════════════════════════════════════════════════════════════════ */
const OUTPUT = {
    // 每轮结束时每个可见页的实际输出参数：DPR / 画布尺寸 / 瓦片 DPR。
    // 取惯性压力场景之前的快照（场景本身不计入输出等价性）。
    visible: VISIBLE_AT_ROUNDS_END,
    // 翻页落点（dr_canvas_y 序列，四舍五入到 0.01px）与目标页首内容帧/空白帧。
    landing: FLIP_LOG.map((f) => f.round + ':' + (f.landY).toFixed(2)).join(','),
    firstContent: FLIP_LOG.map((f) => (f.transient ? -1 : f.firstContent)).join(','),
    maxBlank: Math.max(0, ...FLIP_LOG.filter((f) => !f.transient).map((f) => f.blank)),
    // 落到目标页那一帧起，当前页「空白且无写入者」的总帧数：硬守卫，必须为 0。
    currentBlankNoWriter: C.current_blank_no_writer,
    maxLowres: Math.max(0, ...FLIP_LOG.filter((f) => !f.transient).map((f) => f.lowres)),
};
if (process.env.FLIP_PROBE_DEBUG) {
    const byKey = new Map();
    for (const r of REPEAT_LOG) {
        const k = r.key + ' vis=' + r.vis + ' canvas=' + r.canvasCssW + '/' + r.canvasDpr +
            ' cached=' + r.cached + ' seq=' + r.seq + ' promise=' + r.promise + ' pending=' + r.pending;
        byKey.set(k, (byKey.get(k) || 0) + 1);
    }
    for (const [k, n] of [...byKey.entries()].sort()) console.error('[repeat]', n + 'x', k);
    for (const f of FLIP_LOG) {
        if (f.blankNoWriter > 0) {
            console.error('[track]', f.round, 'dir=' + f.dir, 'target=' + f.target,
                'transient=' + f.transient, 'first=' + f.firstContent,
                'blank=' + f.blank, 'noWriter=' + f.blankNoWriter);
        }
    }
}

/* ════════════════════════════════════════════════════════════════════════
 * 加权总分
 * ════════════════════════════════════════════════════════════════════════ */
const scored = {};
let total = 0;
for (const u of UNITS) {
    const weighted = C[u] * WEIGHTS[u];
    scored[u] = weighted;
    total += weighted;
}

/* ════════════════════════════════════════════════════════════════════════
 * arm 结果输出（子进程）：父进程只解析这一行
 * ════════════════════════════════════════════════════════════════════════ */
const AUX = (n) => C[n] || 0;
const ARM_METRICS = {
    arm: ARM_ID,
    total,
    first_content_ms: +(Math.max(ROUND_VIS.maxFrames, FLING.vis.maxFrames) * FRAME_MS).toFixed(1),
    flip_first_content_ms: +(ROUND_VIS.maxFrames * FRAME_MS).toFixed(1),
    fling_first_content_ms: +(FLING.vis.maxFrames * FRAME_MS).toFixed(1),
    fling_total: FLING.total,
    fling_failures: FLING.vis.failures.length,
    max_blank: OUTPUT.maxBlank,
    max_lowres: OUTPUT.maxLowres,
    // 硬性正确性不变量：页空白且没有任何写入者（不是「低清」，是根本没人在画）。
    blank_no_writer: OUTPUT.currentBlankNoWriter,
    target_blank_no_writer: FLIP_LOG.reduce((n, f) => n + (f.blankNoWriter || 0), 0),
    commit_max_ms: +(C.max_commit_delay_ms || 0).toFixed(1),
    raster_page: AUX('raster_page'),
    raster_repeat: AUX('raster_repeat'),
    raster_repeat_avoidable: AUX('raster_repeat_avoidable'),
    raster_requested: AUX('raster_requested'),
    commit_deferred: AUX('commit_deferred'),
    commit_drop: AUX('commit_drop'),
    placeholder_dispatch: AUX('placeholder_dispatch'),
    preview_dispatch: AUX('preview_dispatch'),
    preview_prior_rendered: AUX('preview_prior_rendered'),
    pump_placeholder: AUX('pump_placeholder'),
    pump_slots_frame_sum: AUX('pump_slots_frame_sum'),
    pump_slots_max: AUX('pump_slots_max'),
    pump_raster: AUX('pump_raster'),
    pump_cancelled: AUX('pump_cancelled'),
    placeholder_deferred: AUX('placeholder_deferred'),
    placeholder_commit_discarded: AUX('placeholder_commit_discarded'),
    fling_segments: FLING.segments,
    fling_produced_bytes: FLING.produced,
    fling_evicted_bytes: FLING.evicted,
    cold: COLD,
    flips: FLIP_LOG.length,
    expected_flips: ROUNDS.length * 2 * FLIPS_PER_BURST,
    frames: C.frame,
};
console.log('__ARM_JSON__' + JSON.stringify(ARM_METRICS));
