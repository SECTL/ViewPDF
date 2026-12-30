/**
 * opt-sidebar-thumbs.mjs —— 侧边栏缩略图家族 A/B 理性探针
 *
 * 对五个机制各测两臂（A = 当前实现，B = 被它取代的旧行为），用真实阅读器代码
 * （从快照源码里切出方法执行），只断言「测量有效」：
 *   - 两臂确实不同（同一指标上数值分开，或开关/选项确实不同）；
 *   - 当前臂不越预算（单飞并发、缩略图车道在途、条目缓存上限…）。
 * **不断言赢家**：每个机制的 KEEP / REMOVE-CANDIDATE / INVESTIGATE 只是按下面的
 * 加权规则从数字推出来的结论，探针本身永远退出 0（除非结构校验失败）。
 *
 * 快照：运行开始把 src/ 与 tests/ 复制到 os.tmpdir() 的新目录，两臂都只读这一份；
 * B 臂的源码补丁只存在于内存字符串里，仓库源码全程只读。
 *
 * 机制：
 *   T1 缩略图单飞队列（_sidebar_thumb_enqueue/_drain） vs 直接派发
 *   T2 IntersectionObserver rootMargin 480px + 500ms 延迟取消 vs rootMargin 0 / 立即取消
 *   T3 显示 worker 的缩略图车道（余量槽位、最多 1 在途） vs 主渲染队列普通优先级
 *   T4 条目 DOM 复用缓存（_sidebar_item_cache） vs 每次滚动重建
 *   T5 活动页 ±1 缩略图预取 vs 关闭
 *
 * 度量模型（刻意写明，避免把模型当成测量）：
 *   - 每个缩略图渲染链 = 一份 canvas backing store + 一张位图；链的墙钟时长按
 *     worker 槽位（2）分摊：duration = CHAIN_MS × ceil(并发链 / 2)。
 *   - 侧边栏条目步长 STEP 像素，视口 480；observer 的 rootMargin 从真实
 *     IntersectionObserver 选项里读，不是另写一份。
 *   - 所有 await 都有界：驱动循环按墙钟 deadline 退出，绝不 await 一个可能永不
 *     settle 的 promise。
 *
 * 加权判据（打印在每条指标后）：
 *   rel = (B - A) / max(|A|,|B|)；better=lower 时 rel 即「A 更好」的方向，
 *   better=higher 时取反；贡献 = rel × weight。
 *   全部 |贡献| < 0.05 → REMOVE-CANDIDATE；回归 > 收益 → INVESTIGATE；
 *   收益 ≥ 2×回归 → KEEP；否则 INVESTIGATE。
 *
 * 用法：node tests/opt-sidebar-thumbs.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/* ══════════════════════════════════════════════════════════════════════
 * 0. 快照：之后所有源码读取、动态 import 都只指向这里
 * ══════════════════════════════════════════════════════════════════════ */

const REPO = path.resolve(import.meta.dirname, '..');
const SNAP = fs.mkdtempSync(path.join(os.tmpdir(), 'viewpdf-opt-sidebar-thumbs-'));
fs.cpSync(path.join(REPO, 'src'), path.join(SNAP, 'src'), { recursive: true });
fs.cpSync(path.join(REPO, 'tests'), path.join(SNAP, 'tests'), { recursive: true });
console.log(`snapshot: ${SNAP}`);

const READER_DIR = 'src/modules/pdf/reader';
const CORE_FILE = 'src/modules/pdf/document_reader.js';

/** 阅读器全部源码文件，顺序与 tests/_reader-source.mjs 一致（constants 最前，核心最后）。 */
function reader_files(root) {
    const dir = path.join(root, READER_DIR);
    const split = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter(f => f.endsWith('.js')).sort().map(f => `${READER_DIR}/${f}`)
        : [];
    split.sort((a, b) => {
        const ac = a.endsWith('/constants.js') ? 0 : 1;
        const bc = b.endsWith('/constants.js') ? 0 : 1;
        return ac - bc || a.localeCompare(b);
    });
    return [...split, CORE_FILE];
}

function read_reader_source(root = SNAP) {
    return reader_files(root)
        .map(f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n'))
        .join('\n');
}

const DR = read_reader_source().replace(/\r\n/g, '\n');

/* ══════════════════════════════════════════════════════════════════════
 * 1. 源码切片 / 常量 / 补丁工具
 * ══════════════════════════════════════════════════════════════════════ */

/** 花括号配平切方法体（仓库惯用；返回不含签名的函数体）。 */
function extract_method(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    (?:async\\s+)?' + name + '\\s*\\(');
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法 ' + name);
    return lines.slice(start + 1, end).join('\n');
}

/** 把方法体编译成独立函数（未 bind）；scope 的键就是函数能看到的自由变量。 */
function compile_method(name, { params = [], scope = {}, src = DR } = {}) {
    const keys = Object.keys(scope);
    const is_async = new RegExp('^    async\\s+' + name + '\\s*\\(', 'm').test(src);
    const outer = new Function(...keys,
        'return ' + (is_async ? 'async ' : '') + 'function(' + params.join(', ') + '){\n'
        + extract_method(src, name) + '\n}');
    return outer(...keys.map(k => scope[k]));
}

/** 恰好一次的源码替换：0 次或多次都当场炸，避免变异静默变成空操作。 */
function patch_once(src, from, to, label) {
    const hits = src.split(from).length - 1;
    if (hits !== 1) throw new Error(`patch ${label}: 锚点出现 ${hits} 次（必须恰好 1 次）`);
    const out = src.replace(from, to);
    if (out === src) throw new Error(`patch ${label}: 空操作`);
    return out;
}

/** 从拼接源码里取常量表达式并求值（只接受数字/运算符，杜绝执行任意代码）。 */
function eval_const(name) {
    const m = new RegExp('const ' + name + ' = ([^;]+);').exec(DR);
    if (!m) throw new Error('常量缺失: ' + name);
    const expr = m[1].trim();
    if (!/^[\d\s*+./()-]+$/.test(expr)) throw new Error('常量表达式不受支持: ' + name + ' = ' + expr);
    return Function('"use strict";return (' + expr + ')')();
}

const C = {
    SIDEBAR_THUMB_MAX_W: eval_const('SIDEBAR_THUMB_MAX_W'),
    SIDEBAR_ITEM_CONTENT_W: eval_const('SIDEBAR_ITEM_CONTENT_W'),
    SIDEBAR_ITEM_GAP: eval_const('SIDEBAR_ITEM_GAP'),
    SIDEBAR_ITEM_MIN_H: eval_const('SIDEBAR_ITEM_MIN_H'),
    SIDEBAR_ITEM_MAX_H: eval_const('SIDEBAR_ITEM_MAX_H'),
    SIDEBAR_ITEM_DEFAULT_ASPECT: eval_const('SIDEBAR_ITEM_DEFAULT_ASPECT'),
    SIDEBAR_THUMB_MAX_DEV_PIXELS: eval_const('SIDEBAR_THUMB_MAX_DEV_PIXELS'),
    SIDEBAR_THUMB_KEEP_RADIUS: eval_const('SIDEBAR_THUMB_KEEP_RADIUS'),
    SIDEBAR_THUMB_ARCHIVE_MAX_BYTES: eval_const('SIDEBAR_THUMB_ARCHIVE_MAX_BYTES'),
    SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES: eval_const('SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES'),
    SIDEBAR_THUMB_HD_MIN_DPR: eval_const('SIDEBAR_THUMB_HD_MIN_DPR'),
    SIDEBAR_THUMB_HD_MAX_DPR: eval_const('SIDEBAR_THUMB_HD_MAX_DPR'),
    SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO: eval_const('SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO'),
};

/* ══════════════════════════════════════════════════════════════════════
 * 2. 结构校验 / 指标 / 判据
 * ══════════════════════════════════════════════════════════════════════ */

let structural_fail = 0;
function check(label, cond, extra = '') {
    if (cond) console.log('PASS  ' + label);
    else { structural_fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

const M = (name, a, b, unit, better = null, weight = 1) =>
    ({ name, a, b, unit, better, weight });

function judge(metrics) {
    let imp = 0, reg = 0;
    const rows = [];
    for (const m of metrics) {
        if (!m.better) { rows.push({ ...m, rel: 0, contrib: 0 }); continue; }
        const denom = Math.max(Math.abs(m.a), Math.abs(m.b), 1e-9);
        let rel = (m.b - m.a) / denom;             // >0：B 更大
        if (m.better === 'higher') rel = -rel;     // 统一成 >0 = A 更好
        const contrib = rel * m.weight;
        if (contrib > 0) imp += contrib; else reg += -contrib;
        rows.push({ ...m, rel, contrib });
    }
    let verdict;
    if (imp < 0.05 && reg < 0.05) verdict = 'REMOVE-CANDIDATE';
    else if (reg > imp) verdict = 'INVESTIGATE';
    else if (imp >= 2 * reg) verdict = 'KEEP';
    else verdict = 'INVESTIGATE';
    return { verdict, imp, reg, rows };
}

const fmt = (v) => {
    if (typeof v !== 'number') return String(v);
    if (Number.isInteger(v)) return String(v);
    return v.toFixed(2);
};

const MECHANISMS = [];

function measure(id, title, metrics) {
    const judged = judge(metrics);
    MECHANISMS.push({ id, title, metrics, judged, verdict: judged.verdict });
    console.log(`\n### ${id}  ${title}`);
    for (const m of judged.rows) {
        const delta = m.b - m.a;
        const tag = m.better ? `better=${m.better} w=${m.weight} contrib=${m.contrib >= 0 ? '+' : ''}${m.contrib.toFixed(2)}` : 'info';
        console.log(`  ${m.name.padEnd(40)} A=${fmt(m.a)}${m.unit}  B=${fmt(m.b)}${m.unit}  Δ=${delta > 0 ? '+' : ''}${fmt(delta)}${m.unit}  (${tag})`);
    }
    console.log(`  → VERDICT ${judged.verdict}  [weighted improvement ${judged.imp.toFixed(2)} vs regression ${judged.reg.toFixed(2)}]`);
}

/* ══════════════════════════════════════════════════════════════════════
 * 3. 通用小工具
 * ══════════════════════════════════════════════════════════════════════ */

const tick = () => new Promise(r => setTimeout(r, 0));
async function flush(n = 3) { for (let i = 0; i < n; i++) await tick(); }

/** 假时钟：只给被测方法用（setTimeout/clearTimeout 注入），不拖住进程。 */
function make_clock() {
    let now = 0, seq = 0;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout(fn, ms = 0) {
            const id = ++seq;
            timers.set(id, { id, due: now + (ms || 0), fn });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        advance(ms) {
            const target = now + ms;
            for (;;) {
                let next = null;
                for (const t of timers.values()) {
                    if (t.due > target) continue;
                    if (!next || t.due < next.due || (t.due === next.due && t.id < next.id)) next = t;
                }
                if (!next) break;
                timers.delete(next.id);
                now = next.due;
                next.fn();
            }
            now = target;
        },
        pending: () => timers.size,
    };
}

const range = (a, b) => {
    const out = [];
    if (a <= b) for (let i = a; i <= b; i++) out.push(i);
    else for (let i = a; i >= b; i--) out.push(i);
    return out;
};

/** 缩略图画布的真实设备像素尺寸（走真实 _sidebar_thumb_canvas_size）。 */
function thumb_canvas_px() {
    const r = { _sidebar_thumb_dpr: () => 1 };
    r._sidebar_thumb_canvas_size = compile_method('_sidebar_thumb_canvas_size', {
        params: ['css_w', 'aspect'],
        scope: {
            SIDEBAR_ITEM_MAX_H: C.SIDEBAR_ITEM_MAX_H,
            SIDEBAR_THUMB_MAX_DEV_PIXELS: C.SIDEBAR_THUMB_MAX_DEV_PIXELS,
            SIDEBAR_ITEM_DEFAULT_ASPECT: C.SIDEBAR_ITEM_DEFAULT_ASPECT,
        },
    }).bind(r);
    const { canvas_w, canvas_h } = r._sidebar_thumb_canvas_size(C.SIDEBAR_THUMB_MAX_W, 0.70710678);
    return canvas_w * canvas_h;
}

/* ══════════════════════════════════════════════════════════════════════
 * 4. T1 单飞队列 vs 直接派发
 * ══════════════════════════════════════════════════════════════════════ */

const T1_CHAIN_MS = 16;
const T1_N = 12;
// B 臂：入队口保留去重，但去掉串行 drain（旧行为：每个来源各自起链）。
const T1_B_SRC = patch_once(DR, [
    '        this._sidebar_thumb_prune();',
    '        this._sidebar_thumb_queued.add(page_index);',
    '        this._sidebar_thumb_queue.push({ page_index, img, page, gen: this._sidebar_thumb_gen, prefetch });',
    '        this._sidebar_thumb_drain();',
].join('\n'), [
    '        this._sidebar_thumb_prune();',
    '        this._sidebar_thumb_queued.add(page_index);',
    '        // ARM B (modeled old behaviour): direct dispatch, no single-flight drain.',
    '        this._load_page_sidebar_thumbnail(page_index, img)',
    '            .catch(() => {})',
    '            .finally(() => this._sidebar_thumb_queued.delete(page_index));',
].join('\n'), 'T1 direct dispatch');

async function run_t1(arm) {
    const world = {
        started: 0, finished: 0, active: 0, peak_active: 0,
        live_canvases: 0, peak_canvases: 0,
        live_bitmaps: 0, peak_bitmaps: 0,
        painted: new Set(), completed_at: [], clock: 0,
    };
    const pending = [];
    const src = arm === 'A' ? DR : T1_B_SRC;
    const imgs = Array.from({ length: T1_N }, (_, i) => ({
        isConnected: true, dataset: { page: String(i) }, closest: () => null,
    }));
    const r = {
        _sidebar_thumb_queue: [], _sidebar_thumb_queued: new Set(),
        _sidebar_thumb_draining: false, _sidebar_thumb_gen: 0, _sidebar_thumb_active: null,
        _sidebar_thumb_cancelled: new Set(), _sidebar_thumb_exit_timers: new Map(),
        _sidebar_thumb_root: null, _render_host: null,
        _sidebar_thumbnail_cache: new Map(),
        _sidebar_thumb_archive_take: () => null,
        _set_sidebar_thumbnail_src() {},
        _dr_renders_paused: () => false,
        page_manager: { pages_list: Array.from({ length: T1_N }, (_, i) => ({ page_num: i + 1 })) },
    };
    r._load_page_sidebar_thumbnail = async (i) => {
        world.started++;
        world.active++;
        world.peak_active = Math.max(world.peak_active, world.active);
        world.live_canvases++;
        world.peak_canvases = Math.max(world.peak_canvases, world.live_canvases);
        world.live_bitmaps++;
        world.peak_bitmaps = Math.max(world.peak_bitmaps, world.live_bitmaps);
        await new Promise((resolve, reject) => pending.push({ i, resolve, reject, done: false }));
        world.live_canvases--;
        world.live_bitmaps--;
        world.active--;
        world.painted.add(i);
        world.finished++;
        world.completed_at.push(world.clock);
    };
    r._sidebar_thumb_item_stale = compile_method('_sidebar_thumb_item_stale', { params: ['it'], src }).bind(r);
    r._sidebar_thumb_cancel_render = compile_method('_sidebar_thumb_cancel_render', { params: ['page_index', 'page'], src }).bind(r);
    r._sidebar_thumb_prune = compile_method('_sidebar_thumb_prune', { src }).bind(r);
    r._sidebar_thumb_drain = compile_method('_sidebar_thumb_drain', { src, scope: { window: {}, setTimeout, clearTimeout } }).bind(r);
    r._sidebar_thumb_enqueue = compile_method('_sidebar_thumb_enqueue', { params: ['page_index', 'img', 'prefetch'], src }).bind(r);

    // 五类来源的代表：observer / 无 IO 兜底 / 失败重试 各若干页，全部走同一入队口。
    const sources = [];
    for (let i = 0; i < T1_N; i++) sources.push(i < 5 ? 'observer' : i < 9 ? 'fallback' : 'retry');
    for (let i = 0; i < T1_N; i++) r._sidebar_thumb_enqueue(i, imgs[i], false);
    await tick();

    if (arm === 'A') {
        const deadline = Date.now() + 5000;
        while (world.finished < T1_N) {
            if (Date.now() > deadline) throw new Error('timeout T1 arm A');
            await tick();
            if (!pending.length) continue;
            world.clock += T1_CHAIN_MS;
            pending.shift().resolve();
            await flush(2);
        }
    } else {
        await tick();
        const conc = world.peak_active;
        world.clock += T1_CHAIN_MS * Math.ceil(conc / 2); // worker 只有 2 个在途槽位
        while (pending.length) pending.shift().resolve();
        await flush(2);
    }

    const px = thumb_canvas_px();
    return {
        arm,
        peak_active: world.peak_active,
        peak_canvases: world.peak_canvases,
        peak_bitmaps: world.peak_bitmaps,
        peak_bitmap_mb: (world.peak_bitmaps * px * 4) / (1024 * 1024),
        blanks: T1_N - world.painted.size,
        errors: 0,
        latency_ms: world.completed_at.length ? Math.max(...world.completed_at) : 0,
        sources,
    };
}

async function probe_t1() {
    const A = await run_t1('A');
    const B = await run_t1('B');
    check('T1 两臂并发确实不同（单飞 vs 直接派发）', A.peak_active === 1 && B.peak_active === T1_N,
        `A=${A.peak_active} B=${B.peak_active}`);
    check('T1 当前臂不越预算（同一时刻 ≤ 2 条渲染链）', A.peak_active <= 2, `A=${A.peak_active}`);
    check('T1 当前臂位图峰值 ≤ 2', A.peak_bitmaps <= 2, `A=${A.peak_bitmaps}`);
    measure('T1', '单飞串行队列（所有缩略图来源一个入队口）', [
        M('peak concurrent render chains', A.peak_active, B.peak_active, '', 'lower', 2),
        M('peak live thumb bitmaps', A.peak_bitmaps, B.peak_bitmaps, '', 'lower', 3),
        M('peak bitmap MB', A.peak_bitmap_mb, B.peak_bitmap_mb, 'MB', 'lower', 1),
        M('total thumb latency', A.latency_ms, B.latency_ms, 'ms', 'lower', 1),
        M('blank thumbs at end', A.blanks, B.blanks, '', 'lower', 3),
        M('errors', A.errors, B.errors, '', 'lower', 3),
    ]);
}

/* ══════════════════════════════════════════════════════════════════════
 * 5. T2 rootMargin 480px + 500ms 延迟取消 vs rootMargin 0 / 立即取消
 * ══════════════════════════════════════════════════════════════════════ */

const T2_B_SRC = patch_once(
    patch_once(DR, "rootMargin: '480px 0px',", "rootMargin: '0px',", 'T2 rootMargin'),
    'this._sidebar_thumb_defer_cancel(page_index, img);',
    'this._sidebar_thumb_cancel_queued(page_index, img);',
    'T2 immediate cancel');

const T2_N = 60;
const T2_STEP = 100;
const T2_VIEW_H = 480;

async function run_t2(arm) {
    const clock = make_clock();
    const src = arm === 'A' ? DR : T2_B_SRC;
    const world = {
        enqueues: [], renders: [], painted: new Set(), ever_visible: new Set(),
        cancel_count: new Map(), re_enqueue: new Map(), churn: 0,
        defer_created: 0, reentry_cancels: 0, cancel_renders: 0,
    };
    const pending = [];
    const imgs = Array.from({ length: T2_N }, (_, i) => ({
        dataset: { page: String(i) }, isConnected: true,
    }));
    const content = {
        isConnected: true, clientHeight: T2_VIEW_H, scrollTop: 0,
        querySelectorAll: () => imgs,
        addEventListener() {},
        contains: () => true,
    };
    let io = null;
    class MockIO {
        constructor(cb, opts) { this.cb = cb; this.opts = opts; io = this; }
        observe() {}
        unobserve() {}
        disconnect() {}
    }
    const r = {
        _sidebar_thumb_queue: [], _sidebar_thumb_queued: new Set(),
        _sidebar_thumb_draining: false, _sidebar_thumb_gen: 0, _sidebar_thumb_active: null,
        _sidebar_thumb_cancelled: new Set(), _sidebar_thumb_exit_timers: new Map(),
        _sidebar_thumb_root: null, _render_host: { available: false },
        _sidebar_thumbnail_cache: new Map(), active_page_index: -1,
        _thumbnail_observer: null, _thumbnail_observer_root: null, _observed_thumbs: new Set(),
        _sidebar_thumb_archive_take: () => null, _sidebar_thumb_archive_prune: () => 0,
        page_manager: { pages_list: Array.from({ length: T2_N }, (_, i) => ({ page_num: i + 1 })) },
    };
    r._load_page_sidebar_thumbnail = async (i) => {
        world.renders.push(i);
        await new Promise((resolve, reject) => pending.push({ i, resolve, reject, done: false }));
        world.painted.add(i);
        r._sidebar_thumbnail_cache.set(i, 'blob:' + i);
    };

    const scope = {
        window: { IntersectionObserver: MockIO }, IntersectionObserver: MockIO,
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
    };
    r._sidebar_thumb_item_stale = compile_method('_sidebar_thumb_item_stale', { params: ['it'], src }).bind(r);
    r._sidebar_thumb_cancel_render = compile_method('_sidebar_thumb_cancel_render', { params: ['page_index', 'page'], src }).bind(r);
    r._sidebar_thumb_prune = compile_method('_sidebar_thumb_prune', { src }).bind(r);
    r._sidebar_thumb_drain = compile_method('_sidebar_thumb_drain', { src, scope }).bind(r);
    r._sidebar_thumb_enqueue = compile_method('_sidebar_thumb_enqueue', { params: ['page_index', 'img', 'prefetch'], src }).bind(r);
    r._sidebar_thumb_defer_cancel = compile_method('_sidebar_thumb_defer_cancel', { params: ['page_index', 'img'], src, scope }).bind(r);
    r._sidebar_thumb_cancel_defer = compile_method('_sidebar_thumb_cancel_defer', { params: ['img'], src, scope }).bind(r);
    r._sidebar_thumb_cancel_queued = compile_method('_sidebar_thumb_cancel_queued', { params: ['page_index', 'img'], src }).bind(r);
    r._setup_page_sidebar_thumbnail_loading = compile_method('_setup_page_sidebar_thumbnail_loading', { params: ['content'], src, scope }).bind(r);

    // 包一层只做记账，行为仍是真实方法。
    const real_enqueue = r._sidebar_thumb_enqueue;
    r._sidebar_thumb_enqueue = function (i, img, pf) {
        world.enqueues.push(i);
        if ((world.cancel_count.get(i) || 0) > (world.re_enqueue.get(i) || 0)) {
            world.churn++;
            world.re_enqueue.set(i, (world.re_enqueue.get(i) || 0) + 1);
        }
        return real_enqueue.call(this, i, img, pf);
    };
    const real_cancel_queued = r._sidebar_thumb_cancel_queued;
    r._sidebar_thumb_cancel_queued = function (i, img) {
        world.cancel_count.set(i, (world.cancel_count.get(i) || 0) + 1);
        return real_cancel_queued.call(this, i, img);
    };
    const real_defer = r._sidebar_thumb_defer_cancel;
    r._sidebar_thumb_defer_cancel = function (i, img) {
        world.defer_created++;
        return real_defer.call(this, i, img);
    };
    const real_cancel_defer = r._sidebar_thumb_cancel_defer;
    r._sidebar_thumb_cancel_defer = function (img) {
        if (this._sidebar_thumb_exit_timers.has(img)) world.reentry_cancels++;
        return real_cancel_defer.call(this, img);
    };
    const real_cancel_render = r._sidebar_thumb_cancel_render;
    r._sidebar_thumb_cancel_render = function (i, page) {
        world.cancel_renders++;
        const hit = pending.find(p => p.i === i && !p.done);
        if (hit) {
            hit.done = true;
            hit.reject(Object.assign(new Error('cancelled'), { name: 'RenderingCancelledException' }));
        }
        return real_cancel_render.call(this, i, page);
    };

    await r._setup_page_sidebar_thumbnail_loading(content);
    const margin = Number.parseFloat(io?.opts?.rootMargin) || 0;

    const prev = new Map();
    const apply_scroll = (top) => {
        for (let i = 0; i < T2_N; i++) {
            const y = i * T2_STEP;
            if (y + T2_STEP > top && y < top + T2_VIEW_H) world.ever_visible.add(i);
        }
        const entries = [];
        for (const el of imgs) {
            const i = Number(el.dataset.page);
            const y = i * T2_STEP;
            const inter = y + T2_STEP > top - margin && y < top + T2_VIEW_H + margin;
            if (prev.get(el) !== inter) {
                prev.set(el, inter);
                entries.push({ target: el, isIntersecting: inter });
            }
        }
        if (entries.length) io.cb(entries);
    };

    const steps = [];
    for (let s = 0; s <= 12; s++) steps.push(s * T2_STEP);
    for (let s = 12; s >= 0; s--) steps.push(s * T2_STEP);
    for (let s = 0; s <= 6; s++) steps.push(s * T2_STEP);
    for (let s = 6; s >= 0; s--) steps.push(s * T2_STEP);

    apply_scroll(0);
    let step = 0;
    for (const top of steps) {
        content.scrollTop = top;
        apply_scroll(top);
        clock.advance(10); // 10ms 一步：500ms 延迟取消跨 50 步
        if (step % 2 === 0) {
            const rel = pending.find(p => !p.done);
            if (rel) { rel.done = true; rel.resolve(); }
            await flush(2);
        }
        step++;
    }

    // 滚动会话刚结束时的可见空白（不允许额外收尾，才看得到延迟取消/立即取消的差别）
    const visible_end = new Set();
    for (let i = 0; i < T2_N; i++) {
        const y = i * T2_STEP;
        if (y + T2_STEP > 0 && y < T2_VIEW_H) visible_end.add(i);
    }
    let blank_visible_scroll_end = 0;
    for (const i of visible_end) if (!world.painted.has(i)) blank_visible_scroll_end++;

    // 有界收尾：最多再放行 SETTLE 条链，衡量「稳定后还有多少可见页空白」。
    for (let k = 0; k < 40; k++) {
        const rel = pending.find(p => !p.done);
        if (!rel) { await tick(); if (!pending.length) break; continue; }
        rel.done = true; rel.resolve();
        await flush(2);
    }

    let blank_visible = 0;
    for (const i of visible_end) if (!world.painted.has(i)) blank_visible++;
    const wasted_enqueues = new Set(world.enqueues.filter(i => !world.ever_visible.has(i))).size;
    const wasted_renders = new Set(world.renders.filter(i => !world.ever_visible.has(i))).size;
    return {
        arm, margin,
        wasted_enqueues, wasted_renders, churn: world.churn,
        defer_created: world.defer_created, reentry_cancels: world.reentry_cancels,
        cancel_renders: world.cancel_renders,
        blank_visible, blank_visible_scroll_end, queue_end: r._sidebar_thumb_queue.length,
        renders: world.renders.length, enqueues: world.enqueues.length,
    };
}

async function probe_t2() {
    const A = await run_t2('A');
    const B = await run_t2('B');
    check('T2 两臂的 rootMargin 确实不同（真实 observer 选项）', A.margin === 480 && B.margin === 0,
        `A=${A.margin} B=${B.margin}`);
    check('T2 当前臂使用延迟取消，旧臂立即取消',
        A.defer_created > 0 && B.defer_created === 0,
        `A.defer=${A.defer_created} B.defer=${B.defer_created}`);
    check('T2 两臂的取消路径都真的发生过', A.cancel_renders + B.cancel_renders > 0,
        `A.cancelRenders=${A.cancel_renders} B.cancelRenders=${B.cancel_renders}`);
    measure('T2', 'IntersectionObserver rootMargin 480px + 500ms 延迟取消', [
        M('enqueues for never-visible pages', A.wasted_enqueues, B.wasted_enqueues, '', 'lower', 2),
        M('renders for never-visible pages', A.wasted_renders, B.wasted_renders, '', 'lower', 2),
        M('cancel → re-enqueue churn', A.churn, B.churn, '', 'lower', 2),
        M('defer timers cancelled by re-entry', A.reentry_cancels, B.reentry_cancels, '', null, 0),
        M('visible thumbs blank at scroll end', A.blank_visible_scroll_end, B.blank_visible_scroll_end, '', 'lower', 3),
        M('visible thumbs blank at settle', A.blank_visible, B.blank_visible, '', 'lower', 3),
        M('queue length at end', A.queue_end, B.queue_end, '', 'lower', 1),
    ]);
}

/* ══════════════════════════════════════════════════════════════════════
 * 6. T3 缩略图渲染车道 vs 主队列普通优先级
 * ══════════════════════════════════════════════════════════════════════ */

const T3_RENDER_MS = 40;

let HOST_MOD = null;
async function host_module() {
    if (!HOST_MOD) {
        HOST_MOD = await import(pathToFileURL(path.join(SNAP, 'src/modules/pdf/render-worker-host.js')).href);
    }
    return HOST_MOD;
}

async function run_t3(arm) {
    const { PdfRenderWorkerHost } = await host_module();
    const host = new PdfRenderWorkerHost();
    host.available = true;
    let now = 0, seq = 0;
    const events = [];
    const cancels = [];
    const at = (t, fn) => events.push({ t, seq: seq++, fn });
    host._worker = {
        postMessage(m) {
            if (m.type === 'render') {
                at(now + T3_RENDER_MS, () => host._on_message({
                    type: 'render-done', req: m.req, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1,
                }));
            } else if (m.type === 'cancel') {
                cancels.push(m.req);
                at(now + 1, () => host._on_message({ type: 'render-error', req: m.req, cancelled: true }));
            }
        },
    };

    const visible = [], thumbs = [];
    const request_visible = (page) => {
        const t0 = now;
        host.render(page, 400, 2, false, 0)
            .then(() => visible.push({ page, latency: now - t0 }))
            .catch(e => visible.push({ page, latency: now - t0, cancelled: e?.name === 'RenderingCancelledException' }));
    };
    const request_thumb = (page) => {
        const t0 = now;
        const p = arm === 'A'
            ? host.render(page, 180, 1, true, 0, { coalesce_key: 'thumb', lane: 'thumb' })
            : host.render(page, 180, 1, false, 0);
        p.then(() => thumbs.push({ page, latency: now - t0 }))
            .catch(e => thumbs.push({ page, latency: now - t0, cancelled: e?.name === 'RenderingCancelledException' }));
    };

    // 侧边栏滚动：20 张缩略图在 t=0 涌入，之后每 10ms 再来一张；
    // 正文同时在翻页：8 个可见页每 15ms 到达一个。
    for (let k = 0; k < 20; k++) at(0, () => request_thumb(100 + k));
    for (let k = 0; k < 10; k++) at(5 + k * 10, () => request_thumb(200 + k));
    for (let k = 0; k < 8; k++) at(k * 15, () => request_visible(1 + k));

    let max_main_thumbs = 0, max_thumb_inflight = 0, max_total_queue = 0;
    while (events.length) {
        events.sort((a, b) => a.t - b.t || a.seq - b.seq);
        const e = events.shift();
        now = e.t;
        e.fn();
        await Promise.resolve(); // 让 .then/.catch 在 now 仍等于 e.t 时执行
        max_main_thumbs = Math.max(max_main_thumbs, host._queue.filter(it => it.pageNum >= 100).length);
        max_thumb_inflight = Math.max(max_thumb_inflight,
            [...host._inflight.values()].filter(p => p.pageNum >= 100).length);
        max_total_queue = Math.max(max_total_queue, host._queue.length + host._thumb_queue.length);
    }

    const avg = (xs) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
    const max = (xs) => xs.length ? Math.max(...xs) : 0;
    const vis_lat = visible.map(v => v.latency);
    const thumb_lat = thumbs.map(t => t.latency);
    const thumb_done = thumbs.filter(t => !t.cancelled).length;
    return {
        arm,
        visible_avg: avg(vis_lat), visible_max: max(vis_lat),
        thumb_avg: avg(thumb_lat), thumb_max: max(thumb_lat),
        thumb_done, thumb_completion_rate: thumb_done / Math.max(1, thumbs.length),
        thumb_cancelled: thumbs.filter(t => t.cancelled).length,
        max_main_thumbs, max_thumb_inflight, max_total_queue,
        cancels: cancels.length,
        queue_left: host._queue.length + host._thumb_queue.length,
    };
}

async function probe_t3() {
    const A = await run_t3('A');
    const B = await run_t3('B');
    check('T3 两臂的显示队列确实不同（车道 vs 主队列）',
        A.max_main_thumbs === 0 && B.max_main_thumbs > 0,
        `A=${A.max_main_thumbs} B=${B.max_main_thumbs}`);
    check('T3 当前臂不越预算（缩略图最多 10 个在途）', A.max_thumb_inflight <= 10,
        `A=${A.max_thumb_inflight}`);
    check('T3 两臂都有可见页与缩略图完成', A.visible_avg > 0 && B.visible_avg > 0 && A.thumb_avg > 0 && B.thumb_avg > 0,
        `A vis=${A.visible_avg} thumb=${A.thumb_avg} / B vis=${B.visible_avg} thumb=${B.thumb_avg}`);
    check('T3 仿真收敛（两臂队列都排空）', A.queue_left === 0 && B.queue_left === 0,
        `A=${A.queue_left} B=${B.queue_left}`);
    measure('T3', '显示 worker 的缩略图专用车道（余量槽位、最多 10 在途）', [
        M('avg visible-page latency', A.visible_avg, B.visible_avg, 'ms', 'lower', 3),
        M('max visible-page latency', A.visible_max, B.visible_max, 'ms', 'lower', 1),
        M('thumb first-attempt completion rate', A.thumb_completion_rate, B.thumb_completion_rate, '', 'higher', 1),
        M('avg thumb latency (completed)', A.thumb_avg, B.thumb_avg, 'ms', 'lower', 1),
        M('cancelled thumbs', A.thumb_cancelled, B.thumb_cancelled, '', 'lower', 1),
        M('max thumbs in main queue', A.max_main_thumbs, B.max_main_thumbs, '', 'lower', 2),
        M('max total queue', A.max_total_queue, B.max_total_queue, '', 'lower', 1),
    ]);
}

/* ══════════════════════════════════════════════════════════════════════
 * 7. T4 条目 DOM 复用缓存 vs 每次重建
 * ══════════════════════════════════════════════════════════════════════ */

const T4_B_SRC = patch_once(DR, [
    '        item = this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index);',
    '        item.style.height = `${item_h}px`;',
    '        this._sidebar_item_cache.set(i, item);',
    '        this._prune_sidebar_item_cache();',
].join('\n'), [
    '        item = this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index);',
    '        item.style.height = `${item_h}px`;',
].join('\n'), 'T4 no item cache (set)');
const T4_B_SRC2 = patch_once(T4_B_SRC,
    '        let item = this._sidebar_item_cache.get(i);',
    '        let item = null;',
    'T4 no item cache (get)');

function make_dom_world() {
    const world = { creates: 0, ops: 0, decodes: 0, replaces: 0, queries: 0 };
    function makeEl(tag) {
        const el = {
            tagName: String(tag).toUpperCase(), children: [], parentNode: null,
            dataset: {}, style: {}, className: '', textContent: '', isConnected: true,
            attrs: {},
            classList: {
                _s: new Set(),
                add(...cs) { for (const c of cs) this._s.add(c); },
                remove(...cs) { for (const c of cs) this._s.delete(c); },
                toggle(c, on) { if (on === undefined) on = !this._s.has(c); on ? this._s.add(c) : this._s.delete(c); },
                contains(c) { return this._s.has(c); },
            },
            appendChild(c) {
                world.ops++;
                if (c.parentNode) c.parentNode.children = c.parentNode.children.filter(x => x !== c);
                c.parentNode = el; el.children.push(c); return c;
            },
            querySelector(sel) {
                world.ops++; world.queries++;
                if (sel !== '.dr-page-sidebar-thumb') return null;
                return el.children.find(c => String(c.className).includes('dr-page-sidebar-thumb')) || null;
            },
            setAttribute(k, v) { world.ops++; el.attrs[k] = v; },
            removeAttribute(k) { world.ops++; delete el.attrs[k]; },
            closest(sel) {
                let n = el;
                while (n) {
                    if (sel === '.dr-page-sidebar-item' && String(n.className).includes('dr-page-sidebar-item')) return n;
                    n = n.parentNode;
                }
                return null;
            },
            replaceWith(n) {
                world.ops++; world.replaces++;
                const p = el.parentNode;
                if (!p) return;
                const idx = p.children.indexOf(el);
                if (idx >= 0) p.children[idx] = n;
                n.parentNode = p; el.parentNode = null;
            },
            contains(x) { return x === el || el.children.some(c => c.contains?.(x)); },
        };
        if (el.tagName === 'IMG') {
            let src = '';
            Object.defineProperty(el, 'src', {
                get: () => src,
                set(v) {
                    src = v; world.ops++;
                    if (!el._decoded) { el._decoded = true; world.decodes++; }
                },
            });
        }
        return el;
    }
    const document = { createElement(tag) { world.creates++; world.ops++; return makeEl(tag); } };
    return { world, document };
}

async function run_t4(arm) {
    const { world, document } = make_dom_world();
    const N = 120, WIN = 12, CACHE_MAX = 50;
    const src = arm === 'A' ? DR : T4_B_SRC2;
    const r = {
        page_manager: {
            current_index: 0,
            pages_list: Array.from({ length: N }, (_, i) => ({ page_num: i + 1, render_mode: 'pdfjs', aspect_ratio: 0.7071 })),
        },
        _sidebar_item_cache: new Map(),
        _sidebar_item_cache_max: CACHE_MAX,
        _observed_thumbs: new Set(),
        _thumbnail_observer: { unobserve() {} },
        _sidebar_thumbnail_cache: new Map(),
        _sidebar_thumb_archive_take: () => null,
        _sidebar_unobserve_thumb() {},
    };
    for (let i = 0; i < N; i++) r._sidebar_thumbnail_cache.set(i, 'blob:' + i);
    const scope = { document };
    r._create_page_sidebar_item = compile_method('_create_page_sidebar_item', { params: ['page', 'index', 'current_index'], scope, src }).bind(r);
    r._sidebar_item_height_for = compile_method('_sidebar_item_height_for', {
        params: ['page'],
        scope: {
            SIDEBAR_ITEM_CONTENT_W: C.SIDEBAR_ITEM_CONTENT_W,
            SIDEBAR_ITEM_DEFAULT_ASPECT: C.SIDEBAR_ITEM_DEFAULT_ASPECT,
            SIDEBAR_ITEM_MIN_H: C.SIDEBAR_ITEM_MIN_H,
            SIDEBAR_ITEM_MAX_H: C.SIDEBAR_ITEM_MAX_H,
        },
    }).bind(r);
    r._sidebar_forget_thumb_observers = compile_method('_sidebar_forget_thumb_observers', { params: ['item'], src }).bind(r);
    r._prune_sidebar_item_cache = compile_method('_prune_sidebar_item_cache', { src }).bind(r);
    r._sidebar_acquire_item = compile_method('_sidebar_acquire_item', { params: ['pages', 'i'], src }).bind(r);
    r._sidebar_apply_cached_thumb = compile_method('_sidebar_apply_cached_thumb', { params: ['item', 'i'], src }).bind(r);
    r._set_sidebar_thumbnail_src = compile_method('_set_sidebar_thumbnail_src', { params: ['thumb_el', 'page_index', 'src'], scope }).bind(r);

    const ticks = [];
    for (let t = 0; t < 10; t++) ticks.push(t * 6);
    for (let t = 9; t >= 0; t--) ticks.push(t * 6);

    const ops_per_tick = [];
    for (const start of ticks) {
        const before = world.ops;
        for (let i = start; i < Math.min(N, start + WIN); i++) {
            const item = r._sidebar_acquire_item(r.page_manager.pages_list, i);
            r._sidebar_apply_cached_thumb(item, i);
        }
        ops_per_tick.push(world.ops - before);
    }

    return {
        arm,
        decodes: world.decodes,
        creates: world.creates,
        ops: world.ops,
        ops_per_tick_avg: world.ops / ops_per_tick.length,
        ops_per_tick_max: Math.max(...ops_per_tick),
        cache_size: r._sidebar_item_cache.size,
    };
}

async function probe_t4() {
    const A = await run_t4('A');
    const B = await run_t4('B');
    check('T4 两臂的条目缓存确实不同（复用 vs 每次重建）',
        A.cache_size > 0 && B.cache_size === 0, `A=${A.cache_size} B=${B.cache_size}`);
    check('T4 当前臂不越预算（缓存 ≤ 上限）', A.cache_size <= 50, `A=${A.cache_size}`);
    check('T4 两臂都真的走过同一批页', A.creates > 0 && B.creates > 0, `A=${A.creates} B=${B.creates}`);
    measure('T4', '条目 DOM 复用缓存（_sidebar_item_cache）', [
        M('thumbnail decodes', A.decodes, B.decodes, '', 'lower', 3),
        M('DOM element creations', A.creates, B.creates, '', 'lower', 2),
        M('DOM ops total', A.ops, B.ops, '', 'lower', 2),
        M('avg DOM ops per scroll tick', A.ops_per_tick_avg, B.ops_per_tick_avg, '', 'lower', 2),
        M('max DOM ops per scroll tick', A.ops_per_tick_max, B.ops_per_tick_max, '', 'lower', 1),
        M('retained cached items at end', A.cache_size, B.cache_size, '', 'lower', 1),
    ]);
}

/* ══════════════════════════════════════════════════════════════════════
 * 8. T5 活动页 ±1 预取 vs 关闭
 * ══════════════════════════════════════════════════════════════════════ */

function run_t5(arm) {
    const N = 40;
    const r = {
        is_open: true, active_page_index: 0, _dr_nav_dir: 1,
        _sidebar_prefetch_idle: null, _sidebar_prefetch_window: null,
        _render_host: { available: true },
        _resize_heavy_timer: null,
        _dr_renders_paused: () => false,
        _dr_flipping_rapidly: () => false,
        _dr_momentum_active: false,
        _sidebar_prefetch_should_yield: () => false,
        _schedule_sidebar_thumb_prefetch: () => {},
        _sidebar_prefetch_retry: () => {},
        _sidebar_thumbnail_cache: new Map(),
        _sidebar_thumb_queued: new Set(),
        _sidebar_thumb_archive_has: () => false,
        page_manager: { pages_list: Array.from({ length: N }, (_, i) => ({ page_num: i + 1, render_mode: 'pdfjs' })) },
    };
    const sequence = [...range(0, 20), ...range(19, 9), ...range(10, 30)];
    const active_steps = new Map();
    sequence.forEach((p, s) => { if (!active_steps.has(p)) active_steps.set(p, []); active_steps.get(p).push(s); });

    const dispatches = [];
    const pending = [];
    let step = 0;
    r._sidebar_thumb_enqueue = (i) => {
        dispatches.push({ page: i, step });
        if (!r._sidebar_thumb_queued.has(i)) { r._sidebar_thumb_queued.add(i); pending.push(i); }
    };
    r._pump_sidebar_thumb_prefetch = compile_method('_pump_sidebar_thumb_prefetch', {
        scope: {
            SIDEBAR_THUMB_KEEP_RADIUS: C.SIDEBAR_THUMB_KEEP_RADIUS,
            SIDEBAR_THUMB_MAX_W: C.SIDEBAR_THUMB_MAX_W,
            document: { getElementById: () => null, createElement: () => ({ className: '', dataset: {} }) },
        },
    }).bind(r);

    let direction = 1;
    let hits = 0, misses = 0;
    for (step = 0; step < sequence.length; step++) {
        // 上一步派发的预取在这一步完成（缩略图渲染 1 步）
        for (const p of pending.splice(0)) {
            r._sidebar_thumbnail_cache.set(p, 'blob:' + p);
            r._sidebar_thumb_queued.delete(p);
        }
        const page = sequence[step];
        if (step > 0) {
            const prev_page = sequence[step - 1];
            direction = page >= prev_page ? 1 : -1;
        }
        r.active_page_index = page;
        r._dr_nav_dir = direction;
        if (arm === 'A') r._pump_sidebar_thumb_prefetch();
        if (r._sidebar_thumbnail_cache.has(page)) hits++;
        else { misses++; r._sidebar_thumbnail_cache.set(page, 'blob:ondemand-' + page); }
    }

    let wasted = 0;
    for (const d of dispatches) {
        const future = active_steps.get(d.page) || [];
        if (!future.some(s => s > d.step && s <= d.step + 3)) wasted++;
    }
    return {
        arm, dispatches: dispatches.length, hits, misses, wasted,
        avg_active_load: misses / Math.max(1, hits + misses),
        cache_size: r._sidebar_thumbnail_cache.size,
    };
}

function probe_t5() {
    const A = run_t5('A');
    const B = run_t5('B');
    check('T5 两臂的预取确实不同（开 vs 关）', A.dispatches > 0 && B.dispatches === 0,
        `A=${A.dispatches} B=${B.dispatches}`);
    check('T5 关闭预取时活动页仍能按需加载', B.misses > 0, `B.misses=${B.misses}`);
    measure('T5', '活动页 ±1 缩略图预取', [
        M('active-page cache hits', A.hits, B.hits, '', 'higher', 3),
        M('avg active-page load cost', A.avg_active_load, B.avg_active_load, '', 'lower', 3),
        M('wasted prefetch dispatches', A.wasted, B.wasted, '', 'lower', 1),
        M('prefetch dispatches', A.dispatches, B.dispatches, '', 'lower', 1),
        M('cache entries at end', A.cache_size, B.cache_size, '', null, 0),
    ]);
}

/* ══════════════════════════════════════════════════════════════════════
 * 9. 主流程
 * ══════════════════════════════════════════════════════════════════════ */

try {
    console.log(`\nreader source: ${reader_files(SNAP).length} files, ${DR.length} chars`);
    console.log(`thumb canvas: ${thumb_canvas_px()} px @ ${C.SIDEBAR_THUMB_MAX_W} css width`);

    await probe_t1();
    await probe_t2();
    await probe_t3();
    await probe_t4();
    probe_t5();

    console.log('\n' + '='.repeat(100));
    console.log('DECISION TABLE (A = current, B = old behaviour; probe asserts no winner)');
    console.log('='.repeat(100));
    for (const m of MECHANISMS) {
        const benefits = m.judged.rows.filter(r => r.contrib > 0)
            .sort((a, b) => b.contrib - a.contrib).slice(0, 2)
            .map(r => `${r.name} ${fmt(r.b)}→${fmt(r.a)}`);
        const costs = m.judged.rows.filter(r => r.contrib < 0)
            .sort((a, b) => a.contrib - b.contrib).slice(0, 2)
            .map(r => `${r.name} ${fmt(r.b)}→${fmt(r.a)}`);
        console.log(`${m.id}  ${m.verdict.padEnd(16)} | benefit: ${(benefits.join('; ') || '-')}`);
        console.log(`    ${''.padEnd(16)} | cost:    ${(costs.join('; ') || '-')}`);
        console.log(`    ${''.padEnd(16)} | ${m.title}`);
    }
    console.log('='.repeat(100));

    if (structural_fail) {
        console.error(`\nSTRUCTURAL VALIDITY: ${structural_fail} check(s) FAILED`);
        process.exitCode = 1;
    } else {
        console.log('\nSTRUCTURAL VALIDITY: OK (arms differ, current arm within budget; no winner asserted)');
    }
} finally {
    if (structural_fail) console.log(`snapshot kept for debugging: ${SNAP}`);
    else fs.rmSync(SNAP, { recursive: true, force: true });
}
