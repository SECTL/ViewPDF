/**
 * page-base-width-cache.mjs —— 基准页宽（_get_page_base_width）缓存的执行型守卫
 *
 * 背景：_get_page_base_width 每次读 _scroll_container.clientWidth 都会强制同步
 * 布局，而它是可见页扫描的逐页依赖（_resize_page_layout 每页一次）。缓存本身很
 * 简单，真正的风险全在**失效**上：
 *   - 少一个失效源 → 窗口 resize / 面板显隐后整份文档按旧宽度布局（错位、裁切）；
 *   - ResizeObserver 回调里「先比较、后失效」→ 缓存把「尺寸已变」判成「没变」，
 *     回调直接早退，失效永远传不出去（缓存自锁，最难从症状反推）；
 *   - 观测的起止不失效 → 关闭期间窗口 resize，下次 open 沿用上一份文档的宽度。
 *
 * 方法体从真实源码切出、配 mock 执行（仓库惯例），断言的是行为而不是源码文本。
 * 变异自检见 page-base-width-cache-mutation.mjs。
 *
 * 用法：node tests/page-base-width-cache.mjs
 */
import { read_reader_source_from_env } from './_reader-source.mjs';

// READER_SRC 由变异测试注入；平时读仓库真实拼接源码。
const SRC = read_reader_source_from_env().replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(
    label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
    Object.is(got, want));

/** 花括号配平切方法体（含签名），返回可直接放进对象字面量的文本。 */
function extractMethod(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1;
    const re = new RegExp('^    ' + name + '\\s*\\(');
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0) return lines.slice(start, i + 1).join('\n').replace(/,\s*$/, '');
        }
    }
    throw new Error('找不到方法 ' + name);
}

/** 注入作用域：源码方法体里裸引用的全局依赖。 */
const SCOPE = ['requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout', 'ResizeObserver', 'window'];

function makeEnv() {
    const rafs = new Map();
    let rafSeq = 0, timerSeq = 0;
    const timers = [];
    const listeners = {};
    const env = {
        requestAnimationFrame(cb) { const id = ++rafSeq; rafs.set(id, cb); return id; },
        cancelAnimationFrame(id) { rafs.delete(id); },
        setTimeout(fn, ms) { const id = ++timerSeq; timers.push({ id, fn, ms, cancelled: false }); return id; },
        clearTimeout(id) { const t = timers.find((t) => t.id === id); if (t) t.cancelled = true; },
        ResizeObserver: undefined,
        window: {
            addEventListener(n, fn) { listeners[n] = fn; },
            removeEventListener(n) { delete listeners[n]; },
        },
        rafs, timers, listeners,
        flushRafs() {
            const batch = [...rafs.values()];
            rafs.clear();
            for (const cb of batch) cb();
        },
        armTimers() { return timers.filter((t) => !t.cancelled).length; },
    };
    return env;
}

function makeReader(env, opts = {}) {
    let cw = opts.width === undefined ? 1920 : opts.width;
    let ch = opts.height === undefined ? 1080 : opts.height;
    const reads = { w: 0, h: 0 };
    const container = {
        get clientWidth() { reads.w++; return cw; },
        set clientWidth(v) { cw = v; },
        get clientHeight() { reads.h++; return ch; },
        set clientHeight(v) { ch = v; },
        getBoundingClientRect() { return { left: 0, top: 0, right: cw, bottom: ch, width: cw, height: ch }; },
    };
    const r = {
        is_open: true,
        _scroll_container: container,
        _base_width_cache: null,
        _cached_container_rect: null,
        _eraser_hint_rect_cache: null,
        _page_positions: { stale: false },
        _dr_mb_dom_dirty: false,
        _dr_transform_changed: false,
        _resize_light_raf: null,
        _resize_heavy_timer: null,
        _resize_retry_timer: null,
        _container_resize_observer: null,
        _legacy_resize_handler: null,
        _last_resize_base_w: opts.lastBaseW === undefined ? -1 : opts.lastBaseW,
        _last_resize_container_h: opts.lastContainerH === undefined ? -1 : opts.lastContainerH,
        _dr_apply_scale_calls: 0,
        _dr_apply_scale() { this._dr_apply_scale_calls++; },
        reads, container,
    };
    return r;
}

/** 把真实方法装到 mock 上（this 语义与源码一致）。 */
function install(r, env, names) {
    const chunks = names.map((n) => extractMethod(SRC, n));
    const factory = new Function(...SCOPE, 'return {\n' + chunks.join(',\n') + '\n};');
    Object.assign(r, factory(...SCOPE.map((k) => env[k])));
}

const BASE_METHODS = ['_get_page_base_width', '_invalidate_base_width_cache'];

/* ── 1. 缓存本身：重复读取只读一次 DOM ───────────────────────────────── */
{
    const env = makeEnv();
    const r = makeReader(env);
    install(r, env, BASE_METHODS);
    eq('首次读取返回容器宽 - 32', r._get_page_base_width(), 1888);
    r._get_page_base_width();
    r._get_page_base_width();
    eq('缓存命中：clientWidth 只读一次', r.reads.w, 1);
    r._invalidate_base_width_cache();
    r._get_page_base_width();
    eq('显式失效后重读 clientWidth', r.reads.w, 2);
}
{
    const env = makeEnv();
    const r = makeReader(env);
    r._scroll_container = null;
    install(r, env, BASE_METHODS);
    eq('无容器时返回 800（打开早期的兜底值）', r._get_page_base_width(), 800);
}

/* ── 2. 几何变化入口：同步失效（不能等 rAF） ────────────────────────── */
{
    const env = makeEnv();
    const r = makeReader(env);
    install(r, env, [...BASE_METHODS, '_on_reader_geometry_changed', '_invalidate_page_positions']);
    r._get_page_base_width();
    eq('前置：已缓存', r.reads.w, 1);
    r._on_reader_geometry_changed();
    r._get_page_base_width();
    eq('几何变化同步失效（不等 rAF 回调）', r.reads.w, 2);
    env.flushRafs();
    eq('轻量通道：容器矩形缓存作废', r._cached_container_rect, null);
    eq('轻量通道：不把页位置缓存置脏（避免重算布局导致页码漂移）', r._page_positions.stale, false);
    eq('轻量通道：移动边界几何置脏', r._dr_mb_dom_dirty, true);
    eq('轻量通道：按冲量做一次缩放校正', r._dr_apply_scale_calls, 1);
    eq('重量通道：防抖重布局定时器已武装', env.armTimers(), 1);
}

/* ── 3. ResizeObserver 路径：先失效、再比较 ──────────────────────────── */
{
    const env = makeEnv();
    let roCb = null;
    env.ResizeObserver = class {
        constructor(cb) { roCb = cb; }
        observe() {}
        disconnect() {}
    };
    const r = makeReader(env);
    install(r, env, [...BASE_METHODS, '_on_reader_geometry_changed',
        '_setup_container_resize_observer', '_teardown_container_resize_observer']);
    r._setup_container_resize_observer();
    r._get_page_base_width();
    const reads0 = r.reads.w;
    r._scroll_container.clientWidth = 1600;      // 容器真的变窄了
    roCb();
    ok('容器尺寸变化：回调在比较前失效缓存并重读', r.reads.w > reads0, 'reads=' + r.reads.w);
    eq('容器尺寸变化：读到新基准宽', r._get_page_base_width(), 1568);
}
{
    // 尺寸没变时回调必须早退（不触发重量通道），但缓存仍是新鲜的当前值。
    const env = makeEnv();
    let roCb = null;
    env.ResizeObserver = class {
        constructor(cb) { roCb = cb; }
        observe() {}
        disconnect() {}
    };
    const r = makeReader(env, { lastBaseW: 1888, lastContainerH: 1080 });
    install(r, env, [...BASE_METHODS, '_on_reader_geometry_changed',
        '_setup_container_resize_observer', '_teardown_container_resize_observer']);
    r._setup_container_resize_observer();
    r._get_page_base_width();
    const reads0 = r.reads.w;
    roCb();
    eq('尺寸未变：不进入响应管线（无定时器）', env.armTimers(), 0);
    eq('尺寸未变：回调只多一次比较读', r.reads.w, reads0 + 1);
    eq('尺寸未变：缓存值仍是当前宽度', r._get_page_base_width(), 1888);
}

/* ── 4. 观测起止：关闭后不得沿用旧宽度 ──────────────────────────────── */
{
    const env = makeEnv();
    const r = makeReader(env);
    install(r, env, [...BASE_METHODS, '_setup_container_resize_observer',
        '_teardown_container_resize_observer']);
    r._get_page_base_width();
    r._teardown_container_resize_observer();     // close() 的路径
    r._get_page_base_width();
    eq('观测结束（关闭）即失效：下次打开重读容器宽', r.reads.w, 2);
}

/* ── 5. 无 ResizeObserver 的 window resize 回退 ───────────────────── */
{
    const env = makeEnv();                       // ResizeObserver = undefined
    const r = makeReader(env);
    install(r, env, [...BASE_METHODS, '_on_reader_geometry_changed',
        '_setup_container_resize_observer', '_teardown_container_resize_observer']);
    r._setup_container_resize_observer();
    r._get_page_base_width();
    const reads0 = r.reads.w;
    r._scroll_container.clientWidth = 1200;
    env.listeners.resize();
    const after = r._get_page_base_width();
    ok('window resize 回退：失效并重读', r.reads.w > reads0, 'reads=' + r.reads.w);
    eq('window resize 回退：读到新基准宽', after, 1168);
}

/* ── 6. 与未缓存公式逐档等价（含 200 下限） ────────────────────────── */
{
    const widths = [0, 100, 231, 232, 831, 832, 1200, 1920, 4000];
    const bad = [];
    for (const w of widths) {
        const env = makeEnv();
        const r = makeReader(env, { width: w });
        install(r, env, BASE_METHODS);
        const got = r._get_page_base_width();
        const want = Math.max(200, w - 32);
        if (got !== want) bad.push(w + ':' + got + '!=' + want);
    }
    ok('缓存值与未缓存公式逐档等价（含 200 下限）', bad.length === 0, bad.join(' '));
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
