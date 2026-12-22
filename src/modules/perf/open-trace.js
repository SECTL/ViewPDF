/**
 * 打开链路计时探针 —— 只在显式开启时记录。
 *
 * 关闭时每次调用只有一次布尔判断，常驻不心疼；开启后把 performance.now()
 * 事件记进环形缓冲，由 dev-tools/perf/stream-load-probe.js 汇总成阶段表。
 *
 * 开启（二选一）：
 *   · 控制台执行 open_trace_arm()（main.js 把它挂在 window.__vpOpenTrace 上）
 *   · localStorage['vp-open-trace'] = '1' 后重启应用（open_trace_resume 恢复）
 * 读取：open_trace_dump() / open_trace_report()
 *
 * 时钟统一用 performance.now()：主线程与阅读器模块必须同一时间轴，
 * 混用 Date.now() 会让跨模块的差值出现墙钟跳变。
 */

/** 环形缓冲上限：瓦片重建/位图上传会逐块记录，2000 条足够覆盖一次打开。 */
export const OPEN_TRACE_MAX_EVENTS = 2000;

const STORAGE_KEY = 'vp-open-trace';

let _enabled = false;
let _events = [];
let _origin = null;

function _now() {
    return (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now() : Date.now();
}

export function open_trace_is_enabled() {
    return _enabled;
}

/** 开启并清空缓冲。写 localStorage 让下次启动继续记录（探针跨重启）。 */
export function open_trace_arm() {
    _enabled = true;
    _events = [];
    _origin = null;
    try { localStorage.setItem(STORAGE_KEY, '1'); } catch (_) { /* 无 localStorage（node 测试） */ }
}

/** 关闭并清掉持久开关；已记录的事件仍可 dump。 */
export function open_trace_disarm() {
    _enabled = false;
    try { localStorage.removeItem(STORAGE_KEY); } catch (_) { /* 同上 */ }
}

/** 启动时恢复上次的开关状态；只读一次 localStorage。 */
export function open_trace_resume() {
    try { _enabled = localStorage.getItem(STORAGE_KEY) === '1'; } catch (_) { /* 同上 */ }
}

/**
 * 记录一个阶段点。data 会平铺进事件（如 { pages: 442 }）。
 * 第一个事件定义时间原点（rel = 0）。
 */
export function open_trace(tag, data) {
    if (!_enabled) return;
    const now = _now();
    if (_origin === null) _origin = now;
    const ev = { t: now, rel: now - _origin, tag };
    if (data && typeof data === 'object') Object.assign(ev, data);
    _events.push(ev);
    if (_events.length > OPEN_TRACE_MAX_EVENTS) {
        _events.splice(0, _events.length - OPEN_TRACE_MAX_EVENTS);
    }
}

export function open_trace_dump() {
    return _events.slice();
}

/**
 * 汇总成阶段表：rel（距起点）、delta（距上一个点）、share（占全程比例）。
 * 重复 tag 全部保留 —— 一次打开里 scale 可能出现多次，合并会掩盖抖动。
 * 没有事件时返回空数组（调用方不必判空）。
 */
export function open_trace_report() {
    const evs = open_trace_dump();
    if (evs.length === 0) return [];
    const total = evs[evs.length - 1].rel || 1;
    return evs.map((e, i) => {
        const extra = {};
        for (const k of Object.keys(e)) {
            if (k !== 't' && k !== 'rel' && k !== 'tag') extra[k] = e[k];
        }
        return {
            tag: e.tag,
            rel: e.rel,
            delta: i === 0 ? e.rel : e.rel - evs[i - 1].rel,
            share: e.rel / total,
            ...extra,
        };
    });
}
