/**
 * zoom-blank-probe.mjs ── 「放大后白屏」探针模块的执行型守卫
 *
 * 探针本身也是状态机：不缩放不误报、缩放收尾才评估、命中即采集并自动停止。
 * 它跑在真机控制台里，出错时没有人会看到异常堆栈，所以这里在 Node 里加载
 * **真实模块**，配假阅读器逐步驱动，断言全流程。
 *
 * 用法：node tests/zoom-blank-probe.mjs
 */
let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

// ── 可注入的定时器：探针在 arm 时才取 setInterval ──
let intervalFn = null;
let intervals = 0;
globalThis.setInterval = (fn) => { intervals++; intervalFn = fn; return 1; };
globalThis.clearInterval = () => { intervalFn = null; };

// ── 剪贴板：Node 的 navigator 是只读 getter，尝试覆盖；失败则跳过复制断言 ──
const copied = [];
let clipboardReady = false;
try {
    Object.defineProperty(globalThis, 'navigator', {
        value: { clipboard: { writeText: async (t) => { copied.push(t); } } },
        configurable: true,
    });
    clipboardReady = true;
} catch (_) { /* 跳过复制断言 */ }

// ── 假阅读器（字段与真实 page_data 同名） ──
const mkCanvas = (w, h) => ({ width: w, height: h, parentNode: null, style: {}, getContext: () => ({}) });
const page = (i) => ({
    index: i, page_num: i + 1, render_mode: 'pdfjs',
    is_visible: true, is_virtualized: false, loaded: true,
    page_element: { style: { width: '1456px', height: '2058px' }, isConnected: true,
        getBoundingClientRect: () => ({ width: 1456, height: 2058 }) },
    pdf_canvas: mkCanvas(1456, 2058), _dr_canvas_painted: false,
    _dr_bmp_canvas: null, _dr_bmp_active: false,
    pdf_render_css_width: 0, pdf_render_dpr: 0, pdf_render_seq: 0,
    pdf_render_inflight: null, pdf_render_promise: null, pdf_render_started_at: 0,
    _dr_placeholder_done: false, _dr_commit_pending: false,
    _dr_render_worker_active: false, pdf_render_task: null,
    _dr_blank_rearm: 0, _dr_blank_strikes: 0, _dr_blank_force_at: 0,
    _vis_key: 'k', _cached_top: i * 2074, _cached_h: 2058,
});
const reader = {
    is_open: true,
    page_manager: { pages_list: [page(0), page(1)] },
    active_page_index: 0,
    dr_scale: 1, dr_canvas_x: 0, dr_canvas_y: 0, _page_rotation: 0,
    _cached_container_rect: { top: 100, bottom: 1080, wrapperTop: 100 },
    _page_positions: { tops: [0, 2074], heights: [2058, 2058] },
    _dr_is_zooming: false, _dr_last_zoom_finish_at: 0,
    _render_pause_until: 0, _dr_zoom_deadline: 0,
    _dr_resize_in_progress: () => false,
    _dr_renders_paused: () => false,
    _dr_motion_active: () => false,
    // 与真实实现同口径：画过内容才算有成图
    _dr_page_has_display_content: (pd) => pd._dr_canvas_painted === true,
    _dr_has_pending_commit: () => false,
    _dr_deferred_commit_bytes: () => 0,
    _render_in_flight: 0, _RENDER_MAX: 2, _render_slot_escape_at: 0, _render_resume_timer: null,
    _deferred_commits: new Map(), _dr_flushing_commits: false, _dr_flush_scheduled: false,
    _idle_canvas_swaps: new Map(),
    _render_host: {
        available: true, _inflight: new Map(), _queue: [], _pending: new Map(),
        _by_page: new Map(), _inflight_bytes: 0, _max_inflight: 2,
        has_page_request: () => false,
    },
    _page_bitmap_cache: new Map(), _bitmap_cache_bytes: 0, _bitmap_cache_max_bytes: 1e8,
    _page_bitmap_l2: new Map(), _bitmap_l2_bytes: 0,
    _display_canvas_pool: [], _display_canvas_pool_bytes: 0, _display_canvas_spill: [],
    _texture_pressure_level: 0,
};
globalThis.window = { documentReaderManager: reader };
globalThis.document = {
    createElement: (tag) => tag === 'canvas'
        // 墨迹抽样用的离屏画布：全白像素（255）→ ink = 0。
        ? {
            width: 0, height: 0,
            getContext: () => ({
                drawImage() {},
                getImageData: (x, y, w, h) => ({
                    data: new Uint8ClampedArray(w * h * 4).fill(255),
                }),
            }),
        }
        : { style: {}, select() {}, remove() {}, value: '' },
    body: { appendChild() {} },
    execCommand: () => false,
};

const { init_zoom_blank_probe } = await import(
    '../src/modules/perf/zoom-blank-probe.js?t=' + Date.now()
);
init_zoom_blank_probe();

// ===== 1. 注册：只挂入口，不装定时器 =====
eq('初始化后不装定时器（零成本）', intervals, 0);
for (const name of ['__vpZoomProbeArm', '__vpZoomProbeNow', '__vpZoomProbeReport',
    '__vpZoomProbeCopy', '__vpZoomProbeStop']) {
    ok('注册了 ' + name, typeof globalThis.window[name] === 'function');
}
init_zoom_blank_probe();
eq('重复初始化幂等', typeof globalThis.window.__vpZoomProbe, 'object');

// ===== 2. 未缩放不误报 =====
window.__vpZoomProbeArm();
eq('arm 后开始轮询', intervals, 1);
ok('arm 返回成功', typeof intervalFn === 'function');
intervalFn();
eq('未缩放时即使页是空白也不采集', window.__vpZoomProbeLast, undefined);

// ===== 3. 缩放收尾：命中空白 → 采集 → 自动停止 =====
reader._dr_is_zooming = true;
intervalFn();                       // 记录「进入缩放」
reader.dr_scale = 2;
intervalFn();                       // 比例变化
reader._dr_is_zooming = false;
reader._dr_last_zoom_finish_at = 123;
intervalFn();                       // justFinished → 评估 → 命中
await new Promise((r) => setImmediate(r));

const snap = window.__vpZoomProbeLast;
ok('捕获到现场', !!snap);
eq('在屏且无成图的页', (snap?.blankOnScreen || []).join(), '1');
eq('标出无成图的可见页', (snap?.blankVisible || []).join(), '1,2');
eq('标出无写入者的页', (snap?.blankNoWriter || []).join(), '1');
eq('标出僵尸可见页（可见但几何不在屏）', (snap?.zombies || []).join(), '2');
ok('现场带缩放账本', typeof snap?.zoom?.scale === 'number');
ok('现场带宿主账本', typeof snap?.host?.inflight === 'number');
ok('采集后自动停止', intervalFn === null);
if (clipboardReady) {
    ok('现场已自动复制', copied.length === 1 && copied[0].includes('"blankOnScreen"'));
}

// ===== 4. 手动入口 =====
const manual = window.__vpZoomProbeNow('manual');
ok('手动快照返回完整现场', manual && Array.isArray(manual.pages));
ok('报告包含已采集的现场', window.__vpZoomProbeReport().length >= 2);

// ===== 5. 有成图的页不算空白 =====
reader.page_manager.pages_list.forEach((pd) => { pd._dr_canvas_painted = true; });
const clean = window.__vpZoomProbeNow('clean');
eq('有成图时不报空白', (clean?.blankOnScreen || []).join(), '');

// ===== 6. 幽灵：在屏但标记为不可见（与僵尸相反的错误） =====
// 只信 is_visible 的探针会把它当成「不在屏」而完全跳过。
{
    const p1 = reader.page_manager.pages_list[0];
    p1.is_visible = false;
    p1._dr_canvas_painted = false;
    const ghost = window.__vpZoomProbeNow('ghost');
    eq('在屏但标记不可见的页仍被识别', (ghost?.blankOnScreen || []).join(), '1');
    eq('幽灵页被单独标出', (ghost?.ghosts || []).join(), '1');
    // 补扫与探针的口径对比：幽灵页不会被补扫选中（它按 is_visible 过滤），
    // 探针必须把它列进 missedBySweep，否则「有问题却没识别到」无法定位。
    reader.page_manager.pages_list[1]._dr_canvas_painted = false;   // 另一页也空白、但可见
    const ghost2 = window.__vpZoomProbeNow('ghost-sweep');
    eq('补扫选中可见的空白页', (ghost2?.sweepPick || []).join(), '2');
    eq('幽灵页被标为补扫漏网', (ghost2?.missedBySweep || []).join(), '1');
    reader.page_manager.pages_list[1]._dr_canvas_painted = true;
    p1.is_visible = true;
}

// ===== 7. 画布归属：双引用 / 在池里 =====
// 同一块画布挂在两页上，或页面仍在显示的画布同时又在空闲池里，
// 都意味着复用竞态（一页画在另一页的画布上，或内容被抹掉）。
{
    const [p1, p2] = reader.page_manager.pages_list;
    p1.pdf_canvas = mkCanvas(100, 100);
    p2.pdf_canvas = p1.pdf_canvas;           // 双引用
    p2._dr_canvas_painted = false;
    const shared = window.__vpZoomProbeNow('shared');
    eq('同一画布被两页引用时两页都标出', (shared?.sharedCanvases || []).join(), '1,2');
    eq('页面记录画布的全部属主', shared.pages.find((p) => p.page === 1)?.canvasOwners, '1,2');
    reader._display_canvas_pool.push(p2.pdf_canvas);   // 同时还在池里
    const pooled = window.__vpZoomProbeNow('pooled');
    eq('画布同时在空闲池里也被标出', (pooled?.sharedCanvases || []).includes(2), true);
    reader._display_canvas_pool.length = 0;
}

// ===== 8. 标记说有内容、像素却是全白 =====
// hasContent 证明不了画布上有东西：池化画布被重设尺寸、GPU 上下文丢失、
// 提交了空白位图，标记都还是对的。全白页必须进 allWhite / suspicious。
{
    const p1 = reader.page_manager.pages_list[0];
    p1.is_visible = true;
    p1._dr_canvas_painted = true;               // 标记：有内容
    p1.pdf_canvas = mkCanvas(800, 1132);
    const white = window.__vpZoomProbeNow('all-white');
    eq('全白像素被采样为 ink=0', white.pages.find((p) => p.page === 1)?.ink, 0);
    ok('全白页进 allWhite', (white.allWhite || []).includes(1));
    ok('全白页进 suspicious', (white.suspicious || []).includes(1));
}

// ===== 9. 未缩放过也要抓住内容丢失 =====
// 实测 339/588 页白屏时一次缩放都没有：旧实现只在 zoomed 之后检测，
// 于是这种最难的场景永远采不到。
{
    window.__vpZoomProbeArm();
    const p1 = reader.page_manager.pages_list[0];
    p1.is_visible = true;
    p1._dr_canvas_painted = true;
    intervalFn();                              // 记录 baseline：有内容
    p1._dr_canvas_painted = false;              // 丢写入者
    intervalFn();                              // 检测到丢失 → 采集 → 自动停止
    await new Promise((r) => setImmediate(r));
    ok('未缩放过也能捕获内容丢失',
        (window.__vpZoomProbeLast?.reason || '').includes('content-lost'));
}

console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (fail) process.exitCode = 1;
