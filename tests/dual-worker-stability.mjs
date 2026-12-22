/**
 * dual-worker-stability.mjs —— 双渲染 worker 的高压稳定性矩阵
 *
 * 与既有双 worker 探针的分工：
 *   - dual-render-arbiter / dual-worker-crash-isolation / pause-resume / budget
 *     各钉一条语义；
 *   - 本探针把它们放到**同一份压力矩阵**里：三视口 × 三 DPR × 三个开发者开关
 *     的全部组合，每一步操作后审计主线程内存总账（memory_structure_report）
 *     与两条 worker 车道的在途字节（inflight_memory_report），再做崩溃注入、
 *     积压饱和、暂停/恢复风暴与看门狗风暴。
 *
 * 全程确定性：假时钟（performance.now / 宿主 _now）、种子随机、假定时器只
 * 在需要检查「关闭后是否还有遗留定时器」的段落安装。没有任何无界循环。
 *
 * 用法：node tests/dual-worker-stability.mjs
 */
import { install_cache } from '../src/modules/pdf/reader/cache.js';
import { PdfRenderLaneManager } from '../src/modules/pdf/render-lanes.js';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';
import { read_reader_source, extract_reader_method } from './_reader-source.mjs';

const MB = 1024 * 1024;
const ASPECT = 595 / 842;   // A4（与 scroll-stress-4k-memory 同口径）

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

/* ══════════════════════════════════════════════════════════════════════════
 * 确定性基座：真实定时器只在异步驱动用，可被假定时器替换的段落单独安装
 * ══════════════════════════════════════════════════════════════════════════ */
const real_setTimeout = globalThis.setTimeout;
const real_clearTimeout = globalThis.clearTimeout;
const tick = () => new Promise((r) => real_setTimeout(r, 0));
const settle = (p, label, ms = 500) => Promise.race([
    Promise.resolve(p).then((v) => ({ v }), (e) => ({ e })),
    new Promise((r) => real_setTimeout(() => r({ timeout: label }), ms)),
]);

/** 种子随机（mulberry32）：同一 seed 永远同一条轨迹。 */
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** 可审计的假定时器：armed() 是「当前还挂着的定时器」，关闭后必须为空。 */
function make_fake_timers() {
    let next = 1;
    const timers = new Map();
    return {
        timers,
        setTimeout(fn, delay = 0) {
            const id = next++;
            timers.set(id, { fn, delay: Number(delay) || 0 });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        fire(id) {
            const t = timers.get(id);
            if (!t) return false;
            timers.delete(id);
            t.fn();
            return true;
        },
        armed() { return [...timers.keys()]; },
    };
}

/* 全程「无未处理 rejection / 无未捕获异常」的收集器：结尾统一断言。 */
const unhandled = [];
const uncaught = [];
process.on('unhandledRejection', (r) => unhandled.push(r));
process.on('uncaughtExceptionMonitor', (e) => uncaught.push(e));

class FakeWorker {
    constructor() { this.posted = []; this.onmessage = null; this.terminated = false; }
    postMessage(msg, transfer) { this.posted.push({ msg, transfer }); }
    terminate() { this.terminated = true; }
    reply(data) { this.onmessage?.({ data }); }
}
globalThis.Worker = FakeWorker;

class BitmapMock {
    constructor(w = 8, h = 8) { this.width = w; this.height = h; this.closed = false; }
    close() { this.closed = true; this.width = 0; this.height = 0; }
}
const mkBitmap = (w, h) => new BitmapMock(w, h);
const mk_doc = (tag = 'a') => ({ _vpPdfUrl: 'http://127.0.0.1:9999/token-' + tag, _vpRangeChunk: 65536 });
const posted = (worker, type) => worker.posted.filter((x) => x.msg.type === type);
const reply_open = (worker) => {
    const open = posted(worker, 'open').pop();
    if (!open) throw new Error('reply_open: 没有待回复的 open');
    worker.reply({ type: 'opened', id: open.msg.id });
};

/** 双车道环境：真实 PdfRenderLaneManager + 真实 PdfRenderWorkerHost + 假 Worker。 */
function mk_manager() {
    const idle = [];
    const hosts = {};
    const mgr = new PdfRenderLaneManager({
        create_host: (lane, config) => {
            const h = new PdfRenderWorkerHost(config);
            h.available = true;
            const w = new FakeWorker();
            w.onmessage = (e) => h._on_message(e.data);
            h._worker = w;
            hosts[lane] = h;
            return h;
        },
        idle_schedule: (cb) => { idle.push(cb); return idle.length; },
    });
    // 有界排空：显示忙时预取窗口会不断重排，单次只跑有限个窗口。
    const flush_idle = (max = 4) => { let n = 0; while (idle.length && n++ < max) idle.shift()(); };
    // 关闭后调用：此时不再重排，排到空为止（有界）。
    const drain_idle = () => { let n = 0; while (idle.length && n++ < 50) idle.shift()(); return idle.length; };
    return { mgr, hosts, idle, flush_idle, drain_idle };
}

async function open_both(ctx, doc = mk_doc()) {
    const p = ctx.mgr.ensure_document(doc);
    await tick();
    reply_open(ctx.hosts.display._worker);
    const opened = await p;
    ctx.flush_idle();
    await tick();
    if (ctx.hosts.prefetch && posted(ctx.hosts.prefetch._worker, 'open').length) {
        reply_open(ctx.hosts.prefetch._worker);
    }
    await tick(); await tick();
    return opened;
}

/** 关文档后重新打开同一份：显示 open → 预取空闲窗口重开。 */
async function reopen_both(ctx, doc) {
    const p = ctx.mgr.ensure_document(doc);
    await tick();
    reply_open(ctx.hosts.display._worker);
    const opened = await p;
    ctx.flush_idle();
    await tick();
    if (ctx.hosts.prefetch && posted(ctx.hosts.prefetch._worker, 'open').length) {
        reply_open(ctx.hosts.prefetch._worker);
    }
    await tick(); await tick();
    return opened;
}

function mk_canvas_mock() {
    return { width: 300, height: 150, style: {}, className: '', parentNode: null, getContext: () => ({}) };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 阅读器源码的单一来源守卫：本探针直接执行 cache.js 与 render.js 的片段
 * ══════════════════════════════════════════════════════════════════════════ */
const READER_SRC = read_reader_source();
const PLACEHOLDER_DPR = Number(
    /return finish\(\{ css_w, target_dpr: ([\d.]+) \}\);/.exec(READER_SRC)?.[1]);

/* 挂起提交上限的权威实现在 render.js；cache.js 只镜像条数。
 * 把方法抠出来真跑，而不是在探针里重写一份语义。 */
const DEF_METHODS = [
    '_dr_cancel_page_deferred_commit',
    '_dr_job_bytes',
    '_dr_deferred_commit_bytes',
    '_dr_deferred_cap_bytes',
    '_dr_enforce_deferred_cap',
    '_dr_pick_deferred_victim',
    '_dr_discard_commit_job',
    '_dr_drop_commit_job',
];
const DEF_SRC = DEF_METHODS.map((n) => extract_reader_method(n)).join('\n');
const DefClass = new Function('ImageBitmap', 'performance',
    'return class {\n' + DEF_SRC + '\n};')(undefined, { now: () => 0 });

/* ══════════════════════════════════════════════════════════════════════════
 * 主线程内存总账：执行真实 cache.js
 * ══════════════════════════════════════════════════════════════════════════ */
class CacheHost {}
install_cache(CacheHost);

function mk_tile_renderer(bytes, dpr = 2) {
    const side = Math.max(1, Math.round(Math.sqrt(bytes / 4)));
    return {
        tileInfos: [{ canvas: { width: side, height: side }, dpr }],
        estimate_bytes() {
            let n = 0;
            for (const i of this.tileInfos) if (i.canvas) n += i.canvas.width * i.canvas.height * 4;
            return n;
        },
        _recreate_tile(info, target) {
            if (!(info.dpr > target)) return;
            const ratio = target / info.dpr;
            info.canvas.width = Math.max(1, Math.round(info.canvas.width * ratio));
            info.canvas.height = Math.max(1, Math.round(info.canvas.height * ratio));
            info.dpr = target;
        },
        destroy() {
            for (const i of this.tileInfos) if (i.canvas) { i.canvas.width = 0; i.canvas.height = 0; }
            this.tileInfos = [];
        },
    };
}

/** 与档位表同量纲、但随场景页大小缩放的上限组合（矩阵覆盖任意组合，不只当前表）。 */
function caps_for(pageBytes, l2_on, spill_on) {
    return {
        l1: Math.round(pageBytes * 2.5) + MB,
        entries: 2,
        l2: l2_on ? Math.round(pageBytes * 1.5) + MB : 0,
        pool: Math.round(pageBytes * 1.25) + MB,
        pool_count: 2,
        spill: spill_on ? Math.round(pageBytes * 1.25) + MB : 0,
        temp_count: 2,
        tiles: 192 * MB,
    };
}

const MATRIX = {
    checks: 0,
    row_problems: [],
    lane_problems: [],
    pressure_problems: [],
    close_problems: [],
    switch_problems: [],
    coverage: new Map(),
};

/** 每一步之后：每一行 bytes ≤ cap、over/count_over 为空、总账 ≤ 上限、两车道 ≤ 各自上限。 */
function check_host(host, label) {
    MATRIX.checks++;
    const rep = host.memory_structure_report();
    const rowProblems = [];
    for (const row of rep.rows) {
        MATRIX.coverage.set(row.id, Math.max(MATRIX.coverage.get(row.id) || 0, row.bytes));
        if (row.kind === 'live') continue;   // 显示内容不是缓存：单独按完整预算断言
        if (row.bytes > row.cap) rowProblems.push(`${row.id}:${row.bytes}>${row.cap}`);
        if (row.count_cap != null && (row.count || 0) > row.count_cap) {
            rowProblems.push(`${row.id}:count=${row.count}>${row.count_cap}`);
        }
    }
    const live = rep.rows.find((r) => r.id === 'tiles_live');
    if (live && live.bytes > live.cap) rowProblems.push(`tiles_live:${live.bytes}>${live.cap}`);
    if (rep.over.length) rowProblems.push('over=' + rep.over.join(','));
    if (rep.count_over.length) rowProblems.push('count_over=' + rep.count_over.join(','));
    if (rep.total_bytes > rep.total_cap) rowProblems.push(`total=${rep.total_bytes}>${rep.total_cap}`);
    if (rowProblems.length) MATRIX.row_problems.push(label + ' → ' + rowProblems.join(' '));

    const lanes = host._render_host?.inflight_memory_report?.();
    if (lanes) {
        for (const l of lanes.lanes) {
            if (l.active === false) continue;
            MATRIX.coverage.set('lane_' + l.lane, Math.max(MATRIX.coverage.get('lane_' + l.lane) || 0, l.bytes));
            if (l.bytes > l.cap) MATRIX.lane_problems.push(`${label} → ${l.lane}:${l.bytes}>${l.cap}`);
        }
        if (lanes.bytes > lanes.cap) MATRIX.lane_problems.push(`${label} → total:${lanes.bytes}>${lanes.cap}`);
    }
}

/** 关文档：与 document_reader.close() 同序（缓存 → 池 → 挂起 → 计数表 → worker 车道）。 */
function close_all(ctx) {
    const { host } = ctx;
    host._bitmap_cache_clear();
    for (const c of host._display_canvas_pool) { c.__pooled = false; c.width = 0; c.height = 0; }
    host._display_canvas_pool = [];
    host._display_canvas_pool_bytes = 0;
    for (const c of host._display_canvas_spill || []) { c.width = 0; c.height = 0; }
    host._display_canvas_spill = [];
    for (const c of host._canvas_pool) { c.width = 0; c.height = 0; }
    host._canvas_pool = [];
    host._deferred_commits.clear();
    host._dr_flush_held_bytes = 0;
    host._pdf_page_cache.clear();
    host._sidebar_thumbnail_cache.clear();
    host._sidebar_item_cache.clear();
    ctx.mgr.close_document();
}

/** 关闭后：所有账本归零、所有表/池为空、两条车道 0/0。返回问题清单。 */
function assert_closed(ctx) {
    const { host } = ctx;
    const problems = [];
    const maps = [
        '_page_bitmap_cache', '_page_bitmap_l2', '_bitmap_l2_pending', '_bitmap_l2_decoding',
        '_bitmap_l2_decoding_bytes', '_display_canvas_pool', '_display_canvas_spill',
        '_canvas_pool', '_deferred_commits', '_pdf_page_cache',
        '_sidebar_thumbnail_cache', '_sidebar_item_cache',
    ];
    for (const k of maps) {
        const v = host[k];
        const n = v?.size ?? v?.length ?? 0;
        if (n !== 0) problems.push(`${k}=${n}`);
    }
    const ledgers = [
        '_bitmap_cache_bytes', '_bitmap_l2_bytes', '_bitmap_l2_encoding',
        '_bitmap_l2_encode_bytes', '_bitmap_l2_decode_cap_bytes',
        '_display_canvas_pool_bytes', '_dr_flush_held_bytes',
    ];
    for (const k of ledgers) if ((host[k] || 0) !== 0) problems.push(`${k}=${host[k]}`);
    const rep = ctx.mgr.inflight_memory_report();
    if (rep.bytes !== 0) problems.push('inflight=' + rep.bytes);
    for (const l of rep.lanes) {
        if (l.active !== false && (l.bytes !== 0 || l.count !== 0)) {
            problems.push(`${l.lane}:${l.bytes}/${l.count}`);
        }
    }
    for (const lane of ['display', 'prefetch']) {
        const w = ctx.hosts[lane]?._worker;
        if (!w) continue;
        for (const f of ['_queue', '_thumb_queue', '_measure_queue']) {
            if (w[f]?.length) problems.push(`${lane}.${f}=${w[f].length}`);
        }
        for (const f of ['_pending', '_inflight', '_measure_pending', '_by_page', '_open_waiters']) {
            if (w[f]?.size) problems.push(`${lane}.${f}=${w[f].size}`);
        }
        if ((w._inflight_bytes || 0) !== 0) problems.push(`${lane}.bytes=${w._inflight_bytes}`);
    }
    return problems;
}

/* ══════════════════════════════════════════════════════════════════════════
 * A1. 爆显存矩阵：1080p/4K/8K × DPR 1/2/4 × L2/冷备/批注预加载 开/关
 * ══════════════════════════════════════════════════════════════════════════ */
const MATRIX_RES = [['1080p', 1888], ['4K', 3808], ['8K', 7648]];
const MATRIX_DPRS = [1, 2, 4];

function make_cache_host({ css_w, dpr, l2_on, spill_on, preload_on }) {
    const pw = Math.ceil(css_w * dpr);
    const ph = Math.ceil(pw / ASPECT);
    const pageBytes = pw * ph * 4;
    const caps = caps_for(pageBytes, l2_on, spill_on);
    const host = new CacheHost();
    const pages = Array.from({ length: 12 }, (_, i) => ({
        index: i, is_visible: i === 2 || i === 3, tile_renderer: null,
        pdf_canvas: { width: 8, height: 8 }, pdf_render_seq: 1,
        pdf_render_css_width: css_w, pdf_render_dpr: dpr,
    }));
    Object.assign(host, {
        page_manager: { pages_list: pages },
        active_page_index: 2,
        _wrapper_keep_distance: 50,
        _page_bitmap_cache: new Map(), _bitmap_cache_bytes: 0,
        _bitmap_cache_max_bytes: caps.l1, _bitmap_cache_max_entries: caps.entries,
        _page_bitmap_l2: new Map(), _bitmap_l2_bytes: 0, _bitmap_l2_max_bytes: caps.l2,
        _bitmap_l2_epoch: 0,
        _bitmap_l2_pending: new Map(), _bitmap_l2_decoding: new Map(),
        _bitmap_l2_decoding_bytes: new Map(), _bitmap_l2_encoding: 0,
        _bitmap_l2_encode_bytes: 0, _bitmap_l2_encode_token: null,
        _bitmap_l2_decode_cap_bytes: 0,
        _display_canvas_pool: [], _display_canvas_pool_bytes: 0,
        _display_canvas_pool_max_bytes: caps.pool, _display_canvas_pool_max_count: caps.pool_count,
        _display_canvas_spill: [], _display_canvas_spill_max_bytes: caps.spill,
        _canvas_pool: [], _canvas_pool_max: caps.temp_count,
        _canvas_budget_bytes: caps.tiles,
        _deferred_commits: new Map(), _dr_flush_held_bytes: 0,
        _pdf_page_cache: new Map(), _pdf_page_cache_max: 12,
        _sidebar_thumbnail_cache: new Map(), _sidebar_thumbnail_cache_max: 30,
        _sidebar_item_cache: new Map(), _sidebar_item_cache_max: 200,
        _pdf_commit_render_result: () => false,
        _dr_renders_paused: () => false,
        _dr_flip_anim_timer: null,
        _pages_with_tiles: new Set(),
        __devL2BitmapCache: l2_on,
        __devCanvasSpill: spill_on,
        __devAnnotationPreload: preload_on,
    });
    host._destroy_page_tiles = (i) => {
        pages[i].tile_renderer?.destroy();
        pages[i].tile_renderer = null;
        host._pages_with_tiles.delete(i);
    };
    for (const n of DEF_METHODS) host[n] = DefClass.prototype[n].bind(host);
    return { host, pages, pw, ph, pageBytes, caps };
}

async function run_matrix_scenario({ res, css_w, dpr, l2_on, spill_on, preload_on }, clock, rng) {
    const label = `${res}@${dpr} L2=${l2_on ? 'on' : 'off'} spill=${spill_on ? 'on' : 'off'} preload=${preload_on ? 'on' : 'off'}`;
    const ctx = mk_manager();
    const { host, pages, pw, ph, caps } = make_cache_host({ css_w, dpr, l2_on, spill_on, preload_on });
    host._render_host = ctx.mgr;
    const world = { host, mgr: ctx.mgr, hosts: ctx.hosts };
    const doc = mk_doc(res + '-' + dpr);

    const opened = await open_both(ctx, doc);
    if (opened !== true) { MATRIX.pressure_problems.push(label + ' 双车道打开失败'); return; }
    ctx.mgr.set_inflight_byte_cap(96 * MB);

    // 预取先派（此时显示空闲），再由显示占满另一份：两车道同时顶到各自上限。
    const pp = ctx.mgr.render(900, css_w, dpr, true, 0, { est_bytes: 24 * MB });
    ctx.flush_idle();
    const pd = ctx.mgr.render(901, css_w, dpr, false, 0, { est_bytes: 72 * MB });
    const pp2 = ctx.mgr.render(902, css_w, dpr, true, 0, { est_bytes: 1 * MB });
    const pd2 = ctx.mgr.render(903, css_w, dpr, false, 0, { est_bytes: 1 * MB });
    const laneD = ctx.hosts.display.inflight_memory_report();
    const laneP = ctx.hosts.prefetch.inflight_memory_report();
    if (!(laneD.bytes === 72 * MB && laneP.bytes === 24 * MB
        && ctx.hosts.display._inflight.size === 1 && ctx.hosts.prefetch._inflight.size === 1)) {
        MATRIX.pressure_problems.push(label + ` 车道未顶满 ${laneD.bytes}/${laneP.bytes}`);
    }
    check_host(host, label + ' lanes');

    const mk_job = (i) => ({
        page_index: i, page_data: pages[i],
        // 单条 ≈ 挂起上限的 1/16：8 条 = 上限的一半，封顶后仍有真实字节留存
        //（否则队列一满就被整表清空，覆盖率断言看不到这一行真的装过东西）。
        src_w: Math.max(1, Math.round(Math.sqrt((caps.l1 / 4) / 16 / 4))),
        src_h: Math.max(1, Math.round(Math.sqrt((caps.l1 / 4) / 16 / 4))),
        source: { close() {} }, cacheable: false, is_prerender: i % 3 === 0,
    });

    // ===== 同时施压：每一项都顶到自己的上限 =====
    for (let i = 0; i < caps.entries + 2; i++) {
        host._bitmap_cache_put(i % 12, mkBitmap(pw, ph), css_w, dpr, pw, ph, false, true);
        clock.now += 1001;   // 越过 1s 节流：每次 put 都真的跑预算检查
        check_host(host, label + ` L1#${i}`);
    }
    if (l2_on) {
        for (let i = 0; i < 10; i++) {
            host._bitmap_l2_put(i % 12, { size: Math.ceil(caps.l2 / 3) }, css_w, dpr, pw, ph, host.page_manager, true);
            check_host(host, label + ` L2#${i}`);
        }
    }
    for (let i = 0; i < caps.pool_count + 2; i++) {
        host._release_display_canvas({ width: pw, height: ph, __pooled: false, parentNode: null, style: {} });
        check_host(host, label + ` pool#${i}`);
    }
    if (spill_on) {
        for (let i = 0; i < 4; i++) {
            host._release_display_canvas({ width: Math.ceil(pw * 0.75), height: Math.ceil(ph * 0.75), __pooled: false, parentNode: null, style: {} });
            check_host(host, label + ` spill#${i}`);
        }
    }
    for (let i = 0; i < caps.temp_count + 2; i++) {
        host._release_temp_canvas({ width: pw, height: ph });
        check_host(host, label + ` temp#${i}`);
    }
    for (let i = 0; i < 12; i++) host._deferred_commits.set(i, mk_job(i));
    host._dr_enforce_deferred_cap();
    check_host(host, label + ' deferred-full');
    if (preload_on) {
        for (let i = 0; i < 6; i++) {
            pages[i].tile_renderer = mk_tile_renderer(i === 2 || i === 3 ? 4 * MB : 96 * MB, 2);
            host._pages_with_tiles.add(i);
        }
        host._enforce_canvas_budget();
        check_host(host, label + ' tiles-over');
    }

    // ===== 驱动：长滚动 / 快速翻页 / 捏合风暴 / 缩略图风暴 / 切标签 / 瓦片超预算 / 挂起积压 / 池再压 =====
    const ops = [
        () => {   // 长滚动
            for (let i = 0; i < 6; i++) {
                const pg = Math.floor(rng() * 12);
                host._bitmap_cache_put(pg, mkBitmap(pw, ph), css_w, dpr, pw, ph, false, true);
                host._bitmap_cache_get(pg, css_w, dpr);
                clock.now += 1001;
            }
        },
        () => {   // 快速翻页：put 完立刻 delete
            for (let i = 0; i < 4; i++) {
                const pg = 5 + i;
                host._bitmap_cache_put(pg, mkBitmap(pw, ph), css_w, dpr, pw, ph, false, true);
                host._bitmap_cache_delete(pg);
                clock.now += 1001;
            }
        },
        () => {   // 捏合风暴：占位位图 + 尺寸各异的临时画布
            for (let i = 0; i < 5; i++) {
                host._bitmap_cache_put(i, mkBitmap(Math.ceil(pw / 2), Math.ceil(ph / 2)),
                    css_w, 0.5, Math.ceil(pw / 2), Math.ceil(ph / 2), true, true);
                host._release_temp_canvas({ width: Math.ceil(pw * (0.5 + i / 10)), height: Math.ceil(ph * (0.5 + i / 10)) });
                clock.now += 1001;
            }
        },
        () => {   // 侧边栏缩略图风暴（条目表按上限循环复用：淘汰逻辑在 sidebar.js，这里只压总账）
            for (let i = 0; i < 20; i++) {
                const m = host._sidebar_thumbnail_cache;
                if (m.size >= host._sidebar_thumbnail_cache_max) m.delete(m.keys().next().value);
                m.set('thumb' + i, {});
                const it = host._sidebar_item_cache;
                if (it.size >= host._sidebar_item_cache_max) it.delete(it.keys().next().value);
                it.set('item' + i, {});
            }
        },
        () => {   // 切标签：位图缓存整体作废（含 L2），再装回一页；PDFPage LRU 也压满
            host._bitmap_cache_clear();
            host._bitmap_cache_put(0, mkBitmap(pw, ph), css_w, dpr, pw, ph, false, true);
            for (let i = 0; i < host._pdf_page_cache_max + 3; i++) host._pdf_page_cache_put(i, { cleanup() {} });
            host._pdf_page_cache_get(0);
            clock.now += 1001;
        },
        () => {   // 批注瓦片再次超预算 → 强制收敛
            if (!preload_on) return;
            for (let i = 0; i < 4; i++) {
                const pg = (i + 1) % 6;
                if (!pages[pg].tile_renderer) {
                    pages[pg].tile_renderer = mk_tile_renderer(96 * MB, 2);
                    host._pages_with_tiles.add(pg);
                }
            }
            host._enforce_canvas_budget();
        },
        () => {   // 挂起提交再次积压 → 按真实上限收敛
            for (let i = 0; i < 8; i++) host._deferred_commits.set(i, mk_job(i));
            host._dr_enforce_deferred_cap();
        },
        () => {   // 显示池 / 冷备再压一轮
            for (let i = 0; i < 3; i++) {
                host._release_display_canvas({ width: Math.ceil(pw * 0.75), height: Math.ceil(ph * 0.75), __pooled: false, parentNode: null, style: {} });
            }
            const c = host._acquire_display_canvas(pw, ph);
            if (c) host._release_display_canvas(c);
        },
    ];

    for (let step = 0; step < 16; step++) {
        if (step === 8) {
            // 关/开循环：关闭后必须全部归零，再重新打开。
            close_all(world);
            const problems = assert_closed(world);
            if (problems.length) MATRIX.close_problems.push(label + ` cycle@${step} → ` + problems.join(' '));
            const reopened = await reopen_both(ctx, doc);
            if (reopened !== true) MATRIX.close_problems.push(label + ` cycle@${step} 重开失败`);
        }
        ops[step % ops.length]();
        check_host(host, label + ` drive#${step}`);
    }

    // 开发者开关关闭 ⇒ 对应结构必须保持为空（不是「碰巧没数据」）。
    if (!l2_on && (host._page_bitmap_l2.size !== 0 || host._bitmap_l2_bytes !== 0)) {
        MATRIX.switch_problems.push(label + ' L2 off 但 L2 非空');
    }
    if (!spill_on && (host._display_canvas_spill.length !== 0)) {
        MATRIX.switch_problems.push(label + ' spill off 但冷备非空');
    }
    if (!preload_on && pages.some((p) => p.tile_renderer)) {
        MATRIX.switch_problems.push(label + ' preload off 但存在瓦片');
    }

    // 最终关闭：账本归零、表/池为空、空闲窗口排空。
    close_all(world);
    const problems = assert_closed(world);
    if (problems.length) MATRIX.close_problems.push(label + ' final → ' + problems.join(' '));
    ctx.flush_idle();
    const leftover = ctx.drain_idle();
    if (leftover !== 0) MATRIX.close_problems.push(label + ` idle 残留 ${leftover}`);

    // 让被关闭拒绝的 promise 续体跑完（它们都挂过 noop catch）。
    await Promise.allSettled([pd, pp, pd2, pp2]);
}

async function run_memory_matrix() {
    console.log('=== A1. 爆显存矩阵（真实 cache.js + 真实双车道宿主） ===');
    const clock = { now: 1000 };
    const prevPerf = globalThis.performance;
    const prevDoc = globalThis.document;
    globalThis.performance = { now: () => clock.now };
    globalThis.document = { createElement: () => mk_canvas_mock() };
    try {
        let scenario = 0;
        for (const [res, css_w] of MATRIX_RES) {
            for (const dpr of MATRIX_DPRS) {
                for (const l2_on of [false, true]) {
                    for (const spill_on of [false, true]) {
                        for (const preload_on of [false, true]) {
                            await run_matrix_scenario(
                                { res, css_w, dpr, l2_on, spill_on, preload_on },
                                clock, mulberry32(0x51C0 + scenario++));
                        }
                    }
                }
            }
        }
    } finally {
        globalThis.performance = prevPerf;
        if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    }

    const requiredCoverage = [
        'l1_bitmap', 'l2_bitmap', 'display_pool', 'display_spill', 'temp_canvas_pool',
        'deferred_commits', 'tiles_retained', 'tiles_live', 'worker_display', 'worker_prefetch',
        'pdf_page_cache', 'sidebar_thumbnail_cache', 'sidebar_item_cache',
    ];
    const missingCoverage = requiredCoverage.filter((id) => !((MATRIX.coverage.get(id) || 0) > 0));

    ok('A1 内存矩阵：每一步后每一行 bytes ≤ cap、over/count_over 为空、总账 ≤ 上限',
        MATRIX.row_problems.length === 0, MATRIX.row_problems.slice(0, 2).join(' | '));
    ok('A1 内存矩阵：两条 worker 车道的在途字节 ≤ 各自上限',
        MATRIX.lane_problems.length === 0, MATRIX.lane_problems.slice(0, 2).join(' | '));
    ok('A1 内存矩阵：压力段两条车道都顶到上限且后续请求被闸门挡住',
        MATRIX.pressure_problems.length === 0, MATRIX.pressure_problems.slice(0, 2).join(' | '));
    ok('A1 内存矩阵：每次关闭后所有账本归零、所有表与池为空',
        MATRIX.close_problems.length === 0, MATRIX.close_problems.slice(0, 2).join(' | '));
    ok('A1 内存矩阵：开发者开关关闭时对应结构保持为空',
        MATRIX.switch_problems.length === 0, MATRIX.switch_problems.slice(0, 2).join(' | '));
    ok(`A1 内存矩阵：各结构都真的被压满过（非空转，${MATRIX.checks} 次审计）`,
        missingCoverage.length === 0, 'missing=' + missingCoverage.join(','));
}

/* ══════════════════════════════════════════════════════════════════════════
 * A2. 崩溃注入：预取 / 显示 / 同时 / 重复
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_crash_injection() {
    console.log('\n=== A2. 崩溃注入 ===');
    const fresh = async () => {
        const ctx = mk_manager();
        const doc = mk_doc('crash');
        await open_both(ctx, doc);
        let now = 1_000_000;
        ctx.hosts.display._now = () => now;
        ctx.hosts.prefetch._now = () => now;
        ctx.mgr.set_inflight_byte_cap(96 * MB);
        return { ctx, doc, advance: (ms) => { now += ms; } };
    };

    // ---- 1. 预取崩溃：显示完全不受影响 ----
    {
        const { ctx } = await fresh();
        const d = ctx.hosts.display, p = ctx.hosts.prefetch;
        const pd = ctx.mgr.render(1, 800, 1, false, 0, { est_bytes: 72 * MB });
        const pp = ctx.mgr.render(2, 800, 1, true, 0, { est_bytes: 24 * MB });
        ctx.flush_idle();
        p._on_worker_down('matrix: prefetch crash');
        const sp = await settle(pp, 'p-crash');
        const preRep = ctx.mgr.inflight_memory_report().lanes.find((l) => l.lane === 'prefetch');
        ok('A2 崩溃注入：预取崩溃不影响显示车道',
            sp.e?.name === 'WorkerCrashedError' && d._inflight.size === 1
            && d._inflight_bytes === 72 * MB && d.available === true
            && p._crash_times.length === 1 && preRep.bytes === 0,
            `err=${sp.e?.name} d=${d._inflight.size}/${d._inflight_bytes} p=${preRep.bytes}`);
        const req = [...d._inflight.keys()][0];
        d._worker.reply({ type: 'render-done', req, bitmap: new BitmapMock(), width: 8, height: 8 });
        const sd = await settle(pd, 'd-after-p-crash');
        ok('A2 崩溃注入：幸存车道继续服务', sd.v?.width === 8 && d._inflight_bytes === 0);
        ctx.mgr.close_document();
        ctx.flush_idle(); ctx.drain_idle();
    }

    // ---- 2. 显示崩溃：预取停止派发，显示有界重启 ----
    {
        const { ctx, doc, advance } = await fresh();
        const d = ctx.hosts.display, p = ctx.hosts.prefetch;
        const pd = ctx.mgr.render(1, 800, 1);
        d._on_worker_down('matrix: display crash');
        const sd = await settle(pd, 'd-crash');
        ok('A2 崩溃注入：显示崩溃后预取停止派发、显示有界重启',
            sd.e?.name === 'WorkerCrashedError' && d._crash_times.length === 1
            && d.available === true && d.is_restarting() === true,
            `err=${sd.e?.name} crashes=${d._crash_times.length} restarting=${d.is_restarting()}`);
        const pp = ctx.mgr.render(2, 800, 1, true);
        ctx.flush_idle();
        ok('A2 崩溃注入：显示故障期间预取不派发', posted(p._worker, 'render').length === 0);
        advance(5000);
        const reopen = ctx.mgr.ensure_document(doc);
        await tick();
        reply_open(d._worker);
        const sr = await settle(reopen, 'display-reopen');
        ctx.flush_idle();
        await tick();
        ok('A2 崩溃注入：显示重启后重新可用且预取恢复', sr.v === true && posted(p._worker, 'render').length === 1);
        ctx.mgr.close_document();
        ctx.flush_idle(); ctx.drain_idle();
        await Promise.allSettled([pp]);
    }

    // ---- 3. 两条车道同时崩溃 ----
    {
        const { ctx } = await fresh();
        const d = ctx.hosts.display, p = ctx.hosts.prefetch;
        const pd = ctx.mgr.render(1, 800, 1, false, 0, { est_bytes: 10 * MB });
        const pp = ctx.mgr.render(2, 800, 1, true, 0, { est_bytes: 10 * MB });
        ctx.flush_idle();
        d._on_worker_down('matrix: both crash d');
        p._on_worker_down('matrix: both crash p');
        const [sd, sp] = await Promise.all([settle(pd, 'both-d'), settle(pp, 'both-p')]);
        const rep = ctx.mgr.inflight_memory_report();
        ok('A2 崩溃注入：两条车道同时崩溃都按崩溃语义收尾且账本归零',
            sd.e?.name === 'WorkerCrashedError' && sp.e?.name === 'WorkerCrashedError'
            && rep.bytes === 0 && rep.lanes.every((l) => l.bytes === 0)
            && d._crash_times.length === 1 && p._crash_times.length === 1);
        ctx.mgr.close_document();
        ctx.flush_idle(); ctx.drain_idle();
    }

    // ---- 4. 重复崩溃：有界重启 ----
    {
        const { ctx } = await fresh();
        const d = ctx.hosts.display, p = ctx.hosts.prefetch;
        d._on_worker_down('matrix: repeat 1');
        d._worker = new FakeWorker();
        d._on_worker_down('matrix: repeat 2');
        ok('A2 崩溃注入：重复崩溃后车道被禁用（有界重启，不无限重开）',
            d.available === false && d._crash_times.length === 2,
            `available=${d.available} crashes=${d._crash_times.length}`);
        const err = await ctx.mgr.render(10, 800, 1).catch((e) => e.name);
        ok('A2 崩溃注入：禁用后请求立即失败且不再创建 worker',
            err === 'WorkerUnavailableError' && d._worker === null);
        p._on_worker_down('matrix: repeat p 1');
        p._worker = new FakeWorker();
        p._on_worker_down('matrix: repeat p 2');
        ok('A2 崩溃注入：预取的重复崩溃只禁用预取自己（有界）',
            p.available === false && p._crash_times.length === 2);
        ctx.mgr.close_document();
        ctx.flush_idle(); ctx.drain_idle();
    }
}

/* ══════════════════════════════════════════════════════════════════════════
 * B1. 卡顿：积压饱和 + 首内容模型 + 队列有界
 *
 * 吞吐模型（明确假设，只用于量级比较）：有效栅格化 + 回读 2 GB/s。
 * 8K 整页 ≈331MB 因此 > 100ms，而 0.5x 占位 ≈83MB 只需 ≈41ms：占位路径
 * 不是锦上添花，是 8K 下「首内容 ≤ 100ms」的必要条件。占位密度从
 * render.js 源码解析，不在这里写死。
 * ══════════════════════════════════════════════════════════════════════════ */
const RASTER_MB_PER_MS = 2;
const page_bytes_for = (css_w, dpr) => {
    const pw = Math.ceil(css_w * dpr);
    return pw * Math.ceil(pw / ASPECT) * 4;
};
const service_ms = (bytes) => bytes / (RASTER_MB_PER_MS * MB);

async function run_backlog_order() {
    // 首屏阶段：预取车道尚未创建，预渲染与缩略图都挤在显示宿主里。
    const ctx = mk_manager();
    const doc = mk_doc('order');
    const opened = ctx.mgr.ensure_document(doc);
    await tick();
    reply_open(ctx.hosts.display._worker);
    await opened;
    const d = ctx.hosts.display;
    const all = [];
    for (let i = 0; i < 10; i++) all.push(ctx.mgr.render(200 + i, 1888, 1, true));
    for (let i = 0; i < 5; i++) all.push(ctx.mgr.render(300 + i, 240, 1, false, 0, { lane: 'thumb' }));
    for (let i = 0; i < 8; i++) all.push(ctx.mgr.render(100 + i, 1888, 1));

    const q = d._queue;
    const firstPre = q.findIndex((it) => it.is_prerender);
    let lastVis = -1;
    for (let i = 0; i < q.length; i++) if (!q[i].is_prerender) lastVis = i;
    ok('B1 积压饱和：可见页先于预渲染派发',
        firstPre === -1 || lastVis < firstPre, `firstPre=${firstPre} lastVis=${lastVis}`);
    const dispatched = posted(d._worker, 'render');
    ok('B1 积压饱和：正文队列非空时缩略图不抢跑',
        d._thumb_queue.length <= d._thumb_max_inflight * 2
        && dispatched.every((m) => m.msg.pageNum < 300),
        `thumbQueue=${d._thumb_queue.length} dispatched=${dispatched.map((m) => m.msg.pageNum).join(',')}`);
    ok('B1 积压饱和：待派发表 = 队列 + 缩略图队列（在途已出表，不漏不重）',
        d._pending.size === d._queue.length + d._thumb_queue.length,
        `${d._pending.size} vs ${d._queue.length}+${d._thumb_queue.length}`);

    ctx.mgr.close_document();
    const settled = await Promise.allSettled(all);
    ok('B1 积压饱和：关闭后所有积压请求都 settle（不悬挂）',
        settled.every((s) => s.status === 'fulfilled' || s.status === 'rejected'));
    ctx.flush_idle(); ctx.drain_idle();
}

async function run_backlog_model(res, css_w, targetDpr) {
    const ctx = mk_manager();
    await open_both(ctx, mk_doc('model-' + res));
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const requestedDpr = new Map();
    const all = [];
    for (let i = 0; i < 19; i++) {
        requestedDpr.set(100 + i, 1);
        all.push(ctx.mgr.render(100 + i, css_w, 1));
    }
    requestedDpr.set(200, targetDpr);
    all.push(ctx.mgr.render(200, css_w, targetDpr));   // 目标可见页最后到达 = unshift 到队首
    for (let i = 0; i < 30; i++) all.push(ctx.mgr.render(300 + i, css_w, 1, true));
    for (let i = 0; i < 10; i++) all.push(ctx.mgr.render(400 + i, 240, 1, false, 0, { lane: 'thumb' }));
    for (let i = 0; i < 40; i++) all.push(ctx.mgr.measure(500 + i));

    const targetReq = d._by_page.get(200);
    // 只计「到达后的排队位 + 自身栅格化」：已在途的页是先前请求的沉没成本，
    // 不属于新请求的等待。队首 = 0。
    const queueOrder = d._queue.map((it) => ({ id: it.reqId, pageNum: it.pageNum }));
    const pos = queueOrder.findIndex((x) => x.id === targetReq);
    let latency = service_ms(page_bytes_for(css_w, targetDpr));
    for (let i = 0; i < pos; i++) {
        latency += service_ms(page_bytes_for(css_w, requestedDpr.get(queueOrder[i].pageNum) ?? 1));
    }

    const bounded = p._queue.length <= 8
        && d._thumb_queue.length <= d._thumb_max_inflight * 2
        && d._measure_queue.length <= d._measure_queue_max;
    ok(`B1 积压饱和（${res}）：预取/缩略图/尺寸队列保持在各自上限内`, bounded,
        `prefetch=${p._queue.length} thumb=${d._thumb_queue.length} measure=${d._measure_queue.length}`);
    ok(`B1 首内容模型（${res}）：可见页首内容 ≤ 100ms（${latency.toFixed(1)}ms，队列位 ${pos}）`,
        latency <= 100, `latency=${latency.toFixed(1)} pos=${pos}`);

    ctx.mgr.close_document();
    await Promise.allSettled(all);
    ctx.flush_idle(); ctx.drain_idle();
    return latency;
}

async function run_backlog_saturation() {
    console.log('\n=== B1. 积压饱和 / 首内容模型 ===');
    await run_backlog_order();
    const l1080 = await run_backlog_model('1080p', 1888, 1);
    const l4k = await run_backlog_model('4K', 3808, PLACEHOLDER_DPR);
    const l8k = await run_backlog_model('8K', 7648, PLACEHOLDER_DPR);
    ok('B1 首内容模型：占位密度来自 render.js 单一来源（0 < dpr < 1）',
        PLACEHOLDER_DPR > 0 && PLACEHOLDER_DPR < 1, String(PLACEHOLDER_DPR));
    const full8k = service_ms(page_bytes_for(7648, 1));
    ok(`B1 首内容模型：8K 占位 ≤ 100ms 且整页 > 100ms（占位是必需的，占位 ${l8k.toFixed(1)}ms / 整页 ${full8k.toFixed(1)}ms）`,
        l8k <= 100 && full8k > 100);
    ok('B1 首内容模型：1080p / 4K 也都在预算内',
        l1080 <= 100 && l4k <= 100, `${l1080.toFixed(1)}/${l4k.toFixed(1)}`);
}

/* ══════════════════════════════════════════════════════════════════════════
 * B2. 暂停/恢复风暴：显示有需求期间预取不派发，且不丢不重
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_pause_resume_storm() {
    console.log('\n=== B2. 暂停/恢复风暴 ===');
    const ctx = mk_manager();
    await open_both(ctx);
    const d = ctx.hosts.display, p = ctx.hosts.prefetch;
    const stats = { rounds: 0, pauseViolations: 0, cancelViolations: 0, requested: 0, settled: 0, doubleDispatch: 0, lost: 0 };
    const countPost = () => {
        // 同一次扫描里同一 req 出现两次才是重复派发；跨调用重复扫描不算。
        const seen = new Set();
        for (const m of posted(p._worker, 'render')) {
            if (seen.has(m.msg.req)) stats.doubleDispatch++;
            seen.add(m.msg.req);
        }
    };
    const track = (prom) => {
        stats.requested++;
        let once = 0;
        prom.then(() => { once++; stats.settled++; }, () => { once++; stats.settled++; });
        return () => once;
    };

    for (let round = 0; round < 8; round++) {
        stats.rounds++;
        const once1 = track(ctx.mgr.render(400 + round * 3, 800, 1, true));
        ctx.flush_idle(); countPost();
        const once2 = track(ctx.mgr.render(401 + round * 3, 800, 1, true));
        ctx.flush_idle(); countPost();
        const onceD = track(ctx.mgr.render(402 + round * 3, 800, 1));

        const before = posted(p._worker, 'render').length;
        ctx.flush_idle(); countPost();   // 显示有需求：窗口不得派发
        if (posted(p._worker, 'render').length !== before) stats.pauseViolations++;

        const pReq = [...p._inflight.keys()][0];
        if (pReq != null) p._worker.reply({ type: 'render-done', req: pReq, bitmap: new BitmapMock(), width: 8, height: 8 });
        await tick();
        ctx.flush_idle(); countPost();   // 预取空出槽位，但显示仍忙：仍不得派发
        if (posted(p._worker, 'render').length !== before) stats.pauseViolations++;
        if (posted(p._worker, 'cancel').length !== 0) stats.cancelViolations++;

        const dReq = [...d._inflight.keys()][0];
        d._worker.reply({ type: 'render-done', req: dReq, bitmap: new BitmapMock(), width: 8, height: 8 });
        await tick();
        ctx.flush_idle(); countPost();   // 显示空闲：恢复派发
        const pReq2 = [...p._inflight.keys()][0];
        if (pReq2 != null) p._worker.reply({ type: 'render-done', req: pReq2, bitmap: new BitmapMock(), width: 8, height: 8 });
        await tick(); await tick();
        if (once1() !== 1 || once2() !== 1 || onceD() !== 1) stats.lost++;
    }

    ok('B2 暂停/恢复风暴：显示有需求时预取从不派发新任务',
        stats.pauseViolations === 0, `rounds=${stats.rounds} violations=${stats.pauseViolations}`);
    ok('B2 暂停/恢复风暴：在途预取不被取消（自然跑完）',
        stats.cancelViolations === 0, String(stats.cancelViolations));
    ok('B2 暂停/恢复风暴：每个请求恰好派发一次、恰好 settle 一次',
        stats.doubleDispatch === 0 && stats.lost === 0 && stats.settled === stats.requested,
        JSON.stringify(stats));
    ctx.mgr.close_document();
    ctx.flush_idle(); ctx.drain_idle();
}

/* ══════════════════════════════════════════════════════════════════════════
 * B3. 看门狗风暴：永不回复的请求 → 超时 → 宽限 → 有界重启
 * ══════════════════════════════════════════════════════════════════════════ */
async function run_watchdog_storm() {
    console.log('\n=== B3. 看门狗风暴 ===');
    const fake = make_fake_timers();
    const ctx = mk_manager();
    const doc = mk_doc('watchdog');
    await open_both(ctx, doc);
    const d = ctx.hosts.display;
    let now = 1_000_000;
    d._now = () => now;
    ctx.hosts.prefetch._now = () => now;

    const prevST = globalThis.setTimeout, prevCT = globalThis.clearTimeout;
    globalThis.setTimeout = fake.setTimeout;
    globalThis.clearTimeout = fake.clearTimeout;
    try {
        const pd = ctx.mgr.render(700, 800, 1);
        const wd = fake.armed().find((id) => fake.timers.get(id).delay === d._render_timeout_ms);
        ok('B3 看门狗风暴：派发即挂看门狗', wd != null && d._inflight.size === 1);
        fake.fire(wd);
        ok('B3 看门狗风暴：到期先发 cancel 再等宽限',
            posted(d._worker, 'cancel').length === 1
            && fake.armed().some((id) => fake.timers.get(id).delay === d._watchdog_grace_ms));
        const grace = fake.armed().find((id) => fake.timers.get(id).delay === d._watchdog_grace_ms);
        fake.fire(grace);
        const s1 = await settle(pd, 'watchdog-1');
        ok('B3 看门狗风暴：超时后请求按可重试超时收场、账本归零',
            s1.e?.name === 'WorkerTimeoutError' && s1.e?.retryable === true
            && d._inflight.size === 0 && d._inflight_bytes === 0,
            `err=${s1.e?.name} inflight=${d._inflight.size}/${d._inflight_bytes}`);
        ok('B3 看门狗风暴：超时即记一次崩溃并有界退避（不是永久死亡）',
            d._crash_times.length === 1 && d.available === true && d.is_restarting() === true);
        ok('B3 看门狗风暴：看门狗与宽限定时器都已清掉', fake.armed().length === 0);

        now += d._restart_backoff_ms + 1;
        const reopen = ctx.mgr.ensure_document(doc);
        await tick();
        if (posted(d._worker, 'open').length) reply_open(d._worker);
        const sr = await settle(reopen, 'reopen');
        ctx.flush_idle();
        await tick();
        const pr = ctx.mgr.render(701, 800, 1);
        const req = posted(d._worker, 'render').pop()?.msg.req;
        ok('B3 看门狗风暴：线程有界重启后下一条请求可用',
            sr.v === true && req != null && d._inflight.size === 1);
        d._worker.reply({ type: 'render-done', req, bitmap: new BitmapMock(), width: 8, height: 8 });
        const s2 = await settle(pr, 'after-restart');
        ok('B3 看门狗风暴：重启后的请求正常完成', s2.v?.width === 8);

        const pd2 = ctx.mgr.render(702, 800, 1);
        const wd2 = fake.armed().find((id) => fake.timers.get(id).delay === d._render_timeout_ms);
        fake.fire(wd2);
        const grace2 = fake.armed().find((id) => fake.timers.get(id).delay === d._watchdog_grace_ms);
        fake.fire(grace2);
        await settle(pd2, 'watchdog-2');
        ok('B3 看门狗风暴：同一窗口第二次超时后车道禁用，不再无限重启',
            d.available === false && d._crash_times.length === 2 && d._worker === null);
        const errs = [];
        for (let i = 0; i < 10; i++) {
            // settle 有超时兜底：禁用语义若被破坏，请求可能永不 settle，
            // 不能直接 await（空事件循环下 Node 会以 0 退出、断言被静默跳过）。
            const s = await settle(ctx.mgr.render(800 + i, 800, 1), 'disabled-' + i, 50);
            errs.push(s.e?.name);
        }
        ok('B3 看门狗风暴：禁用后请求立即失败且不再武装定时器',
            errs.every((n) => n === 'WorkerUnavailableError') && fake.armed().length === 0,
            errs.slice(0, 3).join(','));
    } finally {
        globalThis.setTimeout = prevST;
        globalThis.clearTimeout = prevCT;
    }
    ctx.mgr.close_document();
    ctx.flush_idle();
    const leftover = ctx.drain_idle();
    ok('B3 看门狗风暴：关闭后没有遗留定时器/rAF/空闲窗口',
        fake.armed().length === 0 && leftover === 0 && ctx.idle.length === 0,
        `timers=${fake.armed().length} idle=${leftover}`);
}

/* ══════════════════════════════════════════════════════════════════════════
 * 主流程
 * ══════════════════════════════════════════════════════════════════════════ */
async function main() {
    console.log(`双 worker 稳定性矩阵：${MATRIX_RES.map(([n, w]) => n + '=' + w).join(' / ')} × DPR ${MATRIX_DPRS.join('/')}`);

    // 挂起提交：cache.js 的镜像条数必须等于 render.js 的唯一实现。
    {
        const src = extract_reader_method('_dr_enforce_deferred_cap');
        const literal = Number(/this\._deferred_commits\.size > (\d+)/.exec(src)?.[1]);
        const host = new CacheHost();
        Object.assign(host, {
            page_manager: { pages_list: [] }, active_page_index: -1,
            _page_bitmap_cache: new Map(), _bitmap_cache_bytes: 0, _bitmap_cache_max_bytes: 32 * MB,
            _page_bitmap_l2: new Map(), _bitmap_l2_bytes: 0, _bitmap_l2_max_bytes: 0,
            _display_canvas_pool: [], _display_canvas_pool_bytes: 0,
            _display_canvas_spill: [], _canvas_pool: [],
            _deferred_commits: new Map(), _dr_flush_held_bytes: 0,
            _pdf_page_cache: new Map(), _pdf_page_cache_max: 0,
            _sidebar_thumbnail_cache: new Map(), _sidebar_thumbnail_cache_max: 0,
            _sidebar_item_cache: new Map(), _sidebar_item_cache_max: 0,
        });
        const row = host.memory_structure_report().rows.find((r) => r.id === 'deferred_commits');
        ok('挂起提交条数上限与 render.js 单一来源一致',
            literal > 0 && row.count_cap === literal, `cache=${row.count_cap} render.js=${literal}`);
    }

    await run_memory_matrix();
    await run_crash_injection();
    await run_backlog_saturation();
    await run_pause_resume_storm();
    await run_watchdog_storm();

    // 让最后一批 rejection 续体跑完再断言收集器。
    await tick(); await tick();
    ok('全程没有未处理的 rejection', unhandled.length === 0,
        unhandled.slice(0, 2).map((r) => String(r?.message || r)).join(' | '));
    ok('全程没有未捕获的异常', uncaught.length === 0,
        uncaught.slice(0, 2).map((e) => String(e?.message || e)).join(' | '));

    console.log('');
    console.log('==================== 汇总 ====================');
    console.log(`  PASS ${pass}   FAIL ${fail}`);
    if (failures.length) console.log('  失败: ' + failures.join('; '));
    if (fail) process.exitCode = 1;
}

const watchdog = new Promise((_, reject) => {
    const t = real_setTimeout(() => reject(new Error('probe timeout (180s)')), 180000);
    if (t.unref) t.unref();
});
try {
    await Promise.race([main(), watchdog]);
} catch (e) {
    console.log('FAIL  探针异常: ' + (e && e.stack || e));
    process.exitCode = 1;
}
