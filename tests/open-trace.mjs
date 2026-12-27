/**
 * open-trace.mjs —— 打开链路计时探针的执行型守卫
 *
 * 用法：node tests/open-trace.mjs
 *
 * 探针本身必须零成本关闭、开启后时间轴单调、环形缓冲有界、报告差值自洽；
 * 同时守卫各阶段的接线点真的存在（删掉一个打点 = 报告里少一段，不能静默）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    OPEN_TRACE_MAX_EVENTS,
    open_trace, open_trace_arm, open_trace_disarm, open_trace_dump,
    open_trace_is_enabled, open_trace_report, open_trace_resume,
} from '../src/modules/perf/open-trace.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}

/* ══════════ 1. 默认关闭：零记录 ══════════ */
console.log('=== 1. 默认关闭 ===');
eq('默认不开启', open_trace_is_enabled(), false);
open_trace('should:drop');
eq('关闭时不记录', open_trace_dump().length, 0);
eq('关闭时报告为空数组', JSON.stringify(open_trace_report()), '[]');

/* ══════════ 2. 开启后的时间轴 / 数据 / 环形缓冲 ══════════ */
console.log('\n=== 2. 记录与汇总 ===');
const store = new Map();
globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
};
open_trace_arm();
eq('arm 后开启', open_trace_is_enabled(), true);
eq('arm 写入持久开关', store.get('vp-open-trace'), '1');

open_trace('open:start', { name: 'a.pdf' });
open_trace('document:ready', { pages: 42 });
open_trace('reader:first-render', { path: 'worker' });
const dump = open_trace_dump();
eq('三个点都记下', dump.length, 3);
eq('第一个点 rel=0（时间原点）', dump[0].rel, 0);
ok('rel 单调不减', dump.every((e, i) => i === 0 || e.rel >= dump[i - 1].rel));
eq('data 平铺进事件', dump[1].pages, 42);
eq('tag 原样保留', dump[2].tag, 'reader:first-render');
ok('dump 是副本（改它不影响内部缓冲）', (() => { dump.push({}); return open_trace_dump().length === 3; })());

const report = open_trace_report();
eq('报告与事件一一对应', report.length, 3);
eq('报告保留重复阶段（不合并）', report.map(r => r.tag).join(','), 'open:start,document:ready,reader:first-render');
ok('delta 之和等于最后一个 rel',
    Math.abs(report.reduce((s, r) => s + r.delta, 0) - report[report.length - 1].rel) < 1e-9);
ok('share 落在 0..1', report.every(r => r.share >= 0 && r.share <= 1));
eq('最后一个点占全程 100%', report[report.length - 1].share, 1);
eq('报告保留额外字段', report[1].pages, 42);

for (let i = 0; i < OPEN_TRACE_MAX_EVENTS + 5; i++) open_trace('fill:' + i);
const capped = open_trace_dump();
eq('环形缓冲有上限', capped.length, OPEN_TRACE_MAX_EVENTS);
eq('溢出丢弃最旧的点', capped[0].tag, 'fill:5');
eq('保留最新的点', capped[capped.length - 1].tag, 'fill:' + (OPEN_TRACE_MAX_EVENTS + 4));

open_trace_disarm();
eq('disarm 后关闭', open_trace_is_enabled(), false);
eq('disarm 清除持久开关', store.has('vp-open-trace'), false);
const before = open_trace_dump().length;
open_trace('after:disarm');
eq('disarm 后不再记录', open_trace_dump().length, before);

/* ══════════ 3. resume ══════════ */
console.log('\n=== 3. resume ===');
store.set('vp-open-trace', '1');
open_trace_resume();
eq('resume 恢复开启', open_trace_is_enabled(), true);
store.delete('vp-open-trace');
open_trace_disarm();
open_trace_resume();
eq('没有持久开关时保持关闭', open_trace_is_enabled(), false);
globalThis.localStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => {}, removeItem: () => {} };
let threw = false;
try { open_trace_resume(); open_trace_arm(); } catch (_) { threw = true; }
eq('localStorage 不可用时不抛错', threw, false);
globalThis.localStorage = undefined;

/* ══════════ 4. 接线：每个阶段都必须真的打点 ══════════ */
console.log('\n=== 4. 接线 ===');
{
    const main = strip(read('src/main.js'));
    ok('main.js 装配全局探针', /window\.__vpOpenTrace\s*=/.test(main));
    for (const tag of ['open:start', 'source:start', 'source:ready', 'pdfjs:ready',
        'document:start', 'document:ready', 'page1:ready', 'fingerprint:ready', 'folder:ready']) {
        ok('main.js 打点 ' + tag, main.includes("window.__vpOpenTrace?.mark?.('" + tag + "'"));
    }
    const dr = strip(read('src/modules/pdf/document_reader.js'));
    for (const tag of ['reader:open', 'reader:dom-built', 'reader:cache-loaded',
        'reader:scroll-done', 'reader:panel-settled']) {
        ok('document_reader.js 打点 ' + tag, dr.includes("window.__vpOpenTrace?.mark?.('" + tag + "'"));
    }
    const render = strip(read('src/modules/pdf/reader/render.js'));
    ok('render.js 打点首帧', render.includes("window.__vpOpenTrace?.mark?.('reader:first-render'"));
    for (const tag of ['commit:defer', 'commit:idle-swap']) {
        ok('render.js 打点 ' + tag, render.includes("window.__vpOpenTrace?.mark?.('" + tag + "'"));
    }
    ok('render.js 打点 commit:upload（零拷贝 + 2D 两条路径）',
        /'commit:upload', \{\s*\n\s*page: page_index \+ 1, path: 'zero-copy'/.test(render)
        && /'commit:upload', \{\s*\n\s*page: page_index \+ 1, path: '2d'/.test(render));
    ok('运动中暂停预渲染',
        /motion_pause = is_prerender && this\._dr_motion_active\?\.\(\) === true/.test(render));
    ok('停手后武装空白页补扫', /_dr_arm_blank_sweep\?\.\(\)/.test(render));
    const tiles = strip(read('src/modules/canvas/tile-renderer.js'));
    for (const tag of ['tile:rebuild', 'tile:create', 'tile:release']) {
        ok('tile-renderer.js 打点 ' + tag, tiles.includes("_vp_trace('" + tag + "'"));
    }
    const pages = strip(read('src/modules/pdf/reader/pages-render.js'));
    ok('运动中不重算页位置缓存', pages.includes("window.__vpOpenTrace?.mark?.('positions:deferred'"));
    const cacheSrc = strip(read('src/modules/pdf/reader/cache.js'));
    ok('运动中不编码 L2',
        /_dr_cache_paused\?\.\(\) === true \|\| this\._dr_flip_anim_timer !== null/.test(cacheSrc));

    // 首帧不等渲染线程的文档解析：大文档第二次解析可能比第一次更久。
    ok('首帧在 worker 文档未就绪时不等它（先主线程画）',
        /_is_first && !worker_host\?\.has_document\?\.\(folder\.pdfDoc\)/.test(render));
    ok('跳过等待时留探针标记', render.includes("window.__vpOpenTrace?.mark?.('render:first-main'"));
    ok('只跳过首帧（后续页仍走 worker）', /worker_host && !skip_worker_for_first/.test(render));

    const hostMod = strip(read('src/modules/pdf/render-worker-host.js'));
    for (const tag of ['render:open-start', 'render:open-done']) {
        ok('render-worker-host.js 打点 ' + tag, hostMod.includes("open_trace('" + tag + "'"));
    }

    ok('字体探测延后到首帧之后（不与首屏抢班）',
        /main_ask_font_fallback_after_first_render\(/.test(main)
        && /reader\._pending_first_render/.test(main));

    // pdf.js 统一在启动期预加载，首次打开不再付模块解析成本。
    const init = strip(read('src/init.js'));
    ok('启动期统一预加载 pdf.js', /main_preload_pdfjs\?\.\(\)/.test(init));
    ok('预加载与首次打开共用同一 promise',
        /function main_preload_pdfjs\(\)/.test(main)
        && /if \(window\.pdfjsLib \|\| _pdfjs_load_promise\) return _pdfjs_load_promise;/.test(main));
    ok('预加载走 idle 调度（不抢首屏）', /requestIdleCallback\(start, \{ timeout: 2000 \}\)/.test(main));
}

console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
