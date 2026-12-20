/**
 * reader-lifecycle-probe.mjs —— 阅读器「生命周期 × 手势」交界处的执行型探针
 *
 * 覆盖的都是静态正则看不见的控制流：
 *   1. _setup_events / _setup_keyboard_events 是否幂等（视图常驻切标签不经过
 *      close，open() 会被再次执行；重复绑定 = 每事件两份 handler + 泄漏）；
 *   2. close() 是否把全部手势态（标志 / rAF / idle 收尾 / 定时器）复位；
 *   3. _sever_active_refs()（切标签、保活视图）是否就地作废运动状态，
 *      而不是让惯性 rAF / 翻页动画继续在新标签的 wrapper 上写 transform；
 *   4. _restore_tab_view() 是否把 pinch 死区与工具按钮高亮重新按恢复后的
 *      draw_mode 配置；
 *   5. _submit_stroke() 是否可重入（inputUp 与 close 同帧并发时不得提交两遍）；
 *   6. set_page_rotation() 是否在旋转前作废进行中的手势；
 *   7. 笔画进行中切标签：笔迹必须留在起笔的那个文档，不能写进新标签的页；
 *   8. 擦除越界自动提交时是否收起橡皮提示。
 *
 * 方法全部来自真实源码（整类加载后 new 出来真跑），只把外部依赖换成 mock。
 * 所有 await 都有超时竞速：永不 settle 的 promise 会判 TIMEOUT FAIL，
 * 而不是让 Node 空转退出 0。
 *
 * READER_SRC 可指向变异后的拼接源码（变异测试用）。
 *
 * 用法：node tests/reader-lifecycle-probe.mjs
 */
import fs from 'node:fs';
import { read_loadable_reader_source, strip_module_syntax } from './_reader-source.mjs';

const SRC = process.env.READER_SRC
    ? strip_module_syntax(fs.readFileSync(process.env.READER_SRC, 'utf8').replace(/\r\n/g, '\n'))
    : read_loadable_reader_source();

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want),
        Object.is(got, want));
}

/** 超时竞速：promise 永不 settle 时必须显式失败，不能让进程静默退出 0。 */
function settle(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('TIMEOUT：' + label)), ms);
    });
    return Promise.race([Promise.resolve(promise), timeout])
        .finally(() => clearTimeout(timer));
}

/* ══════════ 可控外部环境（注入 new Function，不污染 Node 全局） ══════════ */
const P = {
    inputs: [], pinches: [], input_attach: 0, input_detach: 0,
    wheel_adds: 0, wheel_removes: 0,
    key_adds: 0, key_removes: 0, key_fns: [],
    rafs: [], rafs_cancelled: [], raf_seq: 1,
    idle_cancelled: [],
    timers_cleared: [],
    pinch_cancels: 0,
    commands: [],
    batch_end: 0,
    active_count: 0, active_events: [],
};

const timers = new Map();
let timer_seq = 0;

const stubs = `
const DocumentReaderPageManager = class {
    constructor() { this.pages_list = []; this.current_index = 0; }
    destroy() { this.destroyed = true; }
};
const history_execute_command = (cmd) => cmd.execute(false);
const history_init_manager = () => {};
const history_handle_state_change = () => {};
const history_validate_undo = () => false;
const history_validate_redo = () => false;
const history_handle_undo = () => {};
const history_handle_redo = () => {};
const history_trim_undo_front = () => {};
const history_peek_undo = () => null;
const history_peek_redo = () => null;
const history_state = { undo_list: [], redo_list: [], on_state_change: null };
const DrawCommand = class {
    constructor(o) { Object.assign(this, o); this.type = 'draw'; }
    async execute() {
        probe.commands.push(this);
        if (!this.strokeHistoryRef.includes(this.stroke)) this.strokeHistoryRef.push(this.stroke);
    }
};
const ClearCommand = class { constructor(o) { Object.assign(this, o); this.type = 'clear'; } };
const InputSource = class {
    constructor(el) { this.el = el; this.handlers = {}; this.attached = 0; probe.inputs.push(this); }
    attach() { this.attached++; probe.input_attach++; }
    detach() { probe.input_detach++; }
    on(n, f) { (this.handlers[n] || (this.handlers[n] = [])).push(f); }
    off(n, f) { const a = this.handlers[n] || []; const i = a.indexOf(f); if (i >= 0) a.splice(i, 1); }
    get activeCount() { return probe.active_count; }
    get activeEvents() { return probe.active_events; }
    getActivePositions() { return probe.active_events.map(e => e.position); }
};
const PinchZoomSourceV2 = class {
    constructor(input) { this.input = input; this.startDelayMs = 0; this.scaleArmDistance = 0; probe.pinches.push(this); }
    setToleranceSet() {}
    resetDeadBand() {}
    setDeadBand() {}
    setPointerFilter(fn) { this.filter = fn; }
    destroy() { this.destroyed = true; }
    cancelPinch() { probe.pinch_cancels++; }
};
const ZoomWallDamper = class { reset() {} update(r) { return r; } };
const PINCH_IGNORE_NEW_FINGER_AFTER_MS = 100;
const PINCH_ANNOTATE_SCALE_ARM_PX = 40;
`;

/* ══════════ 组装真实类 ══════════ */
const start = SRC.indexOf('const PDF_DPR_LADDER');
const end = SRC.indexOf('\nconst documentReaderManager = new DocumentReaderManager();');
if (start < 0 || end < 0) throw new Error('找不到类边界（PDF_DPR_LADDER / documentReaderManager）');

const windowMock = {
    state: {}, DRAW_CONFIG: {},
    innerWidth: 1200, innerHeight: 800,
    cancelIdleCallback: (id) => P.idle_cancelled.push(id),
    requestIdleCallback: () => 1,
    main_update_ui_state: () => {},
    main_update_tabs: () => {},
};
const documentMock = {
    getElementById: () => null,
    createElement: () => ({
        style: {}, appendChild() {}, setAttribute() {},
        classList: { add() {}, remove() {}, toggle() {} },
    }),
    addEventListener: (type, fn) => {
        if (type === 'keydown') { P.key_adds++; P.key_fns.push(fn); }
    },
    removeEventListener: (type) => {
        if (type === 'keydown') P.key_removes++;
    },
    body: { appendChild() {} },
    activeElement: null,
    documentElement: { classList: { toggle() {} }, style: { setProperty() {} } },
};
const perfMock = { now: () => 1000 };
const rafMock = (cb) => { P.rafs.push(cb); return P.raf_seq++; };
const cafMock = (id) => { P.rafs_cancelled.push(id); };
const setTimeoutMock = (fn, ms) => { const id = ++timer_seq; timers.set(id, { fn, ms }); return id; };
const clearTimeoutMock = (id) => { P.timers_cleared.push(id); timers.delete(id); };
const quietConsole = { log() {}, warn() {}, error() {}, info() {}, debug() {} };

const R = new Function(
    'window', 'document', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
    'requestIdleCallback', 'setTimeout', 'clearTimeout', 'ImageBitmap', 'createImageBitmap',
    'localStorage', 'getComputedStyle', 'ResizeObserver', 'IntersectionObserver',
    'console', 'Worker', 'probe',
    stubs + SRC.slice(start, end) + '\nreturn DocumentReaderManager;',
)(
    windowMock, documentMock, perfMock, rafMock, cafMock,
    undefined, setTimeoutMock, clearTimeoutMock,
    class {}, async () => ({}),
    { getItem: () => null }, () => ({}),
    function ResizeObserver() {}, function IntersectionObserver() {},
    quietConsole, function Worker() {}, P,
);

const makeContainer = () => ({
    style: {}, innerHTML: '',
    addEventListener(type) { if (type === 'wheel') P.wheel_adds++; },
    removeEventListener(type) { if (type === 'wheel') P.wheel_removes++; },
    appendChild() {},
    clientWidth: 1200, clientHeight: 800,
});

function makeReader() {
    const r = new R();
    r._scroll_container = makeContainer();
    return r;
}

const errors = [];
async function group(name, fn) {
    console.log('\n=== ' + name + ' ===');
    try {
        await fn();
    } catch (e) {
        fail++;
        failures.push(name);
        errors.push(name + ': ' + e.message);
        console.log('FAIL  [' + name + '] 执行抛错: ' + e.message);
    }
}

/* ══════════ 1. _setup_events 幂等 ══════════ */
await group('1. _setup_events 重复调用不重复绑定', async () => {
    const r = makeReader();
    r._setup_events();
    r._setup_events();
    eq('只创建一个 InputSource', P.inputs.length, 1);
    eq('只 attach 一次', P.input_attach, 1);
    eq('只创建一个 pinch 源', P.pinches.length, 1);
    eq('wheel 监听只挂一次', P.wheel_adds, 1);
});

/* ══════════ 2. _setup_keyboard_events 幂等 ══════════ */
await group('2. _setup_keyboard_events 重复调用不重复绑定', async () => {
    const r = makeReader();
    r._setup_keyboard_events();
    r._setup_keyboard_events();
    eq('净 keydown 监听数为 1', P.key_adds - P.key_removes, 1);
});

/* ══════════ 3. close() 复位全部手势态 ══════════ */
function stubCloseDeps(r) {
    r._hide_reader_loading = () => {};
    r._teardown_container_resize_observer = () => {};
    r._teardown_gesture = () => {};
    r._cancel_prerender = () => {};
    r._bitmap_cache_clear = () => {};
    r._submit_stroke = async () => {};
    r._hide_eraser_hint = () => {};
    r._save_annotations_to_cache = async () => {};
    r._save_last_doc_state = async () => {};
    r._destroy_lazy_loading = () => {};
    r._destroy_all_tiles = () => {};
    r._close_page_sidebar = () => {};
    r._release_sidebar_items = () => {};
    r._switch_toolbar = () => {};
    r.page_manager = { destroy() {} };
}

await group('3. close() 复位手势态（含延后 idle 收尾）', async () => {
    const r = makeReader();
    stubCloseDeps(r);
    r.is_open = true;
    r._zoom_wrapper = { style: { transitionDuration: '' } };
    r._dr_momentum_raf = 55;
    r._dr_momentum_active = true;
    r._dr_momentum_final_id = 77;
    r._dr_transform_raf_id = 66;
    r._dr_pending_transform = { x: 1, y: 2, scale: 1 };
    r._wheel_raf_id = 44;
    r._dr_flip_anim_timer = 33;
    r._dr_wheel_momentum_timer = 99;
    r._zoom_complete_timer = 22;
    r._render_resume_timer = 11;
    r._dr_is_zooming = true;
    r._dr_multi_touch_active = true;
    r.dr_is_scaling = true;
    r.dr_is_dragging = true;
    r._dragFingerId = 7;
    r._strokeFingerId = 8;
    r._ignoredFingerIds.add(9);

    await settle(r.close(true), 3000, 'close(true)');

    eq('惯性 rAF 已取消', P.rafs_cancelled.includes(55), true);
    eq('惯性标志归零', r._dr_momentum_active, false);
    eq('延后 idle 收尾已取消', P.idle_cancelled.includes(77), true);
    eq('延后 idle 收尾句柄清空', r._dr_momentum_final_id, null);
    eq('transform rAF 已取消', P.rafs_cancelled.includes(66), true);
    eq('transform rAF 句柄清空', r._dr_transform_raf_id, null);
    eq('排队 transform 数据清空', r._dr_pending_transform, null);
    eq('滚轮 rAF 已取消', P.rafs_cancelled.includes(44), true);
    eq('翻页动画定时器已清', P.timers_cleared.includes(33), true);
    eq('滚轮惯性定时器已清', P.timers_cleared.includes(99), true);
    eq('缩放收尾定时器已清', P.timers_cleared.includes(22), true);
    eq('渲染恢复定时器已清', P.timers_cleared.includes(11), true);
    eq('缩放标志归零', r._dr_is_zooming, false);
    eq('双指标记归零', r._dr_multi_touch_active, false);
    eq('缩放中标志归零', r.dr_is_scaling, false);
    eq('拖拽中标志归零', r.dr_is_dragging, false);
    eq('拖拽归属清空', r._dragFingerId, null);
    eq('笔画归属清空', r._strokeFingerId, null);
    eq('忽略手指集合清空', r._ignoredFingerIds.size, 0);
});

/* ══════════ 4. _sever_active_refs 作废运动状态 ══════════ */
await group('4. _sever_active_refs() 作废惯性/动画/pinch', async () => {
    const r = makeReader();
    r.is_open = true;
    r._zoom_wrapper = { style: { transitionDuration: '' } };
    r._pinch_source = { cancelPinch() { P.pinch_cancels++; } };
    r._dr_momentum_raf = 155;
    r._dr_momentum_active = true;
    r._dr_momentum_final_id = 177;
    r._dr_transform_raf_id = 166;
    r._dr_pending_transform = { x: 3, y: 4, scale: 1 };
    r._wheel_raf_id = 144;
    r._dr_flip_anim_timer = 133;
    r._dr_multi_touch_active = true;
    r.dr_is_scaling = true;
    r.dr_is_dragging = true;
    r._dragFingerId = 17;
    r._strokeFingerId = 18;
    r._ignoredFingerIds.add(19);
    r._dr_gesture_vx = 30;

    r._sever_active_refs();

    eq('惯性 rAF 已取消', P.rafs_cancelled.includes(155), true);
    eq('惯性标志归零', r._dr_momentum_active, false);
    eq('延后 idle 收尾已取消', P.idle_cancelled.includes(177), true);
    eq('延后 idle 收尾句柄清空', r._dr_momentum_final_id, null);
    eq('transform rAF 已取消', P.rafs_cancelled.includes(166), true);
    eq('排队 transform 数据清空', r._dr_pending_transform, null);
    eq('滚轮 rAF 已取消', P.rafs_cancelled.includes(144), true);
    eq('翻页动画定时器已清', P.timers_cleared.includes(133), true);
    eq('双指标记归零', r._dr_multi_touch_active, false);
    eq('缩放中标志归零', r.dr_is_scaling, false);
    eq('拖拽中标志归零', r.dr_is_dragging, false);
    eq('拖拽归属清空', r._dragFingerId, null);
    eq('笔画归属清空', r._strokeFingerId, null);
    eq('忽略手指集合清空', r._ignoredFingerIds.size, 0);
    eq('惯性速度归零', r._dr_gesture_vx, 0);
});

/* ══════════ 5. _restore_tab_view 重新应用 pinch 死区 ══════════ */
await group('5. _restore_tab_view() 按恢复后的模式重配 pinch', async () => {
    const r = makeReader();
    const pinch = { startDelayMs: 220, scaleArmDistance: 40,
        setToleranceSet() {}, resetDeadBand() {} };
    r._pinch_source = pinch;
    r._scroll_container = { appendChild() {} };
    r._dr_update_move_bound = () => {};
    r._dr_update_canvas_position = () => {};
    r._dr_sync_transform = () => {};
    r._check_page_visibility = () => {};
    r._update_page_indicator = () => {};
    r._update_button_status = () => {};
    const mkBtn = () => {
        const cls = new Set();
        return { cls, classList: { toggle(n, on) { if (on) cls.add(n); else cls.delete(n); } } };
    };
    const moveBtn = mkBtn(), commentBtn = mkBtn(), eraserBtn = mkBtn();
    r._el_move_btn = moveBtn;
    r._el_comment_btn = commentBtn;
    r._el_eraser_btn = eraserBtn;
    const view = {
        zoomWrapper: { parentNode: null },
        pageManager: { current_index: 0 },
        activeFolder: {},
        activePageIndex: 0,
        drScale: 1, drCanvasX: 0, drCanvasY: 0, drCachedInvScale: 1,
        pagesWithTiles: new Set(),
        pagePositions: { tops: [], heights: [], stale: false },
        savedHistoryState: null,
        historyUndo: [], historyRedo: [],
        drawMode: 'move',
        pageRotation: 0,
        annSaveTimer: null,
        viewBaseW: 1200,
    };
    r._restore_tab_view(0, view);
    eq('恢复后 draw_mode 为 move', r.draw_mode, 'move');
    eq('move 模式 pinch 无启动延迟', pinch.startDelayMs, 0);
    eq('move 模式 pinch 无缩放启动距离', pinch.scaleArmDistance, 0);
    eq('移动按钮高亮跟随恢复的模式', moveBtn.cls.has('active'), true);
    eq('批注按钮高亮被清除', commentBtn.cls.has('active'), false);
});

/* ══════════ 6. _submit_stroke 可重入 ══════════ */
await group('6. _submit_stroke() 并发调用只提交一次', async () => {
    const r = makeReader();
    const page = { stroke_history: [], tile_renderer: null };
    r.page_manager = { get_current_page: () => page };
    r.active_page_index = 0;
    r.batch_draw = {
        _storedWidths: [],
        batch_draw_handle_flush() {},
        async batch_draw_handle_end() { P.batch_end++; },
        batch_draw_delete_all() {},
        _apply_speed_taper() {},
    };
    r._trim_undo_stack = () => {};
    r._update_button_status = () => {};
    r._render_all_strokes = async () => {};
    r._dr_diag = () => {};
    r._pages_with_strokes = new Set();
    r.current_stroke = {
        type: 'draw', color: '#000', lineWidth: 5, eraserSize: 0,
        points: [{ fromX: 0, fromY: 0, toX: 10, toY: 10 }],
        variableWidths: [5], bounds: { minX: 0, minY: 0, maxX: 10, maxY: 10 },
        _cache_uid: 'probe-stroke',
    };
    const before = P.commands.length;
    // 同一帧内两次提交：真实的 inputUp 与 close / pinch 起手会这样撞车。
    const p1 = r._submit_stroke();
    const p2 = r._submit_stroke();
    const results = await settle(Promise.allSettled([p1, p2]), 2000, '并发 _submit_stroke');
    eq('并发提交不抛错', results.filter(x => x.status === 'rejected').length, 0);
    eq('只压入一条绘制命令', P.commands.length - before, 1);
    eq('笔画字段已取走', r.current_stroke, null);
});

/* ══════════ 7. 旋转前作废进行中的手势 ══════════ */
await group('7. set_page_rotation() 先作废手势', async () => {
    const r = makeReader();
    r.is_open = true;
    r._page_rotation = 0;
    r._has_any_strokes = () => false;
    r.page_manager = { pages_list: [] };
    r._destroy_all_tiles = () => {};
    r._bitmap_cache_clear = () => {};
    r._invalidate_page_positions = () => {};
    r._get_page_base_width = () => 1200;
    r._dom_virtualize = () => false;
    r._dr_apply_scale = () => {};
    r._check_page_visibility = () => {};
    r._update_button_status = () => {};
    r._save_annotations_to_cache = async () => {};
    r._update_sidebar_rotation_ui = () => {};
    r._release_sidebar_items = () => {};
    r.batch_draw = null;
    r._zoom_wrapper = { style: { transitionDuration: '' } };
    r._dr_momentum_raf = 255;
    r._dr_momentum_active = true;
    r._dr_momentum_final_id = 277;
    r._dr_multi_touch_active = true;

    await settle(r.set_page_rotation(90, true), 3000, 'set_page_rotation');

    eq('旋转已生效', r._page_rotation, 90);
    eq('惯性 rAF 已取消', P.rafs_cancelled.includes(255), true);
    eq('惯性标志归零', r._dr_momentum_active, false);
    eq('延后 idle 收尾已取消', P.idle_cancelled.includes(277), true);
    eq('双指标记归零', r._dr_multi_touch_active, false);
});

/* ══════════ 8. 笔画进行中切标签：笔迹留在起笔文档 ══════════ */
await group('8. 笔画进行中切标签不串文档', async () => {
    const r = makeReader();
    const pageElA = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 800 }),
        dataset: { page: '0' } };
    const pageA = { index: 0, page_element: pageElA, is_tiles_initialized: true,
        tile_renderer: null, stroke_history: [] };
    const pageB = { index: 0, page_element: pageElA, is_tiles_initialized: true,
        tile_renderer: null, stroke_history: [] };
    r.page_manager = { pages_list: [pageA], current_index: 0,
        switch_page(i) { this.current_index = i; },
        get_current_page() { return this.pages_list[this.current_index]; } };
    r.is_open = true;
    r.active_page_index = 0;
    r.dr_scale = 1;
    r.dr_cached_inv_scale = 1;
    r.batch_draw = {
        _storedWidths: [],
        batch_draw_init_start() {},
        batch_draw_create_command() {},
        batch_draw_handle_flush() {},
        async batch_draw_handle_end() {},
        batch_draw_delete_all() {},
        _apply_speed_taper() {},
    };
    r._trim_undo_stack = () => {};
    r._update_button_status = () => {};
    r._sync_page_buttons = () => {};
    r._render_all_strokes = async () => {};
    r._dr_diag = () => {};
    r._pages_with_strokes = new Set();
    r._ensure_page_tiles = () => {};
    r._get_page_base_width = () => 1200;
    r._dr_update_move_bound = () => {};
    r._dr_update_canvas_position = () => {};
    r._dr_sync_transform = () => {};
    r._check_page_visibility = () => {};
    r._update_page_indicator = () => {};
    r._update_button_status = () => {};
    r._has_any_strokes = () => false;
    r._view_keep_alive = () => true;
    r._zoom_wrapper = { parentNode: { removeChild() {} }, style: {} };
    r._ann_save_timer = null;

    // 真实 _setup_events：从 fake InputSource 里拿到真实 handler 直接驱动
    r._setup_events();
    const input = P.inputs[P.inputs.length - 1];
    const down = input.handlers.inputDown[0];
    const move = input.handlers.inputMove[0];
    const up = input.handlers.inputUp[0];

    P.active_count = 1;
    P.active_events = [{ id: 1, position: { x: 100, y: 100 } }];
    const evDown = {
        id: 1, position: { x: 100, y: 100 },
        originEvent: { target: { closest: () => pageElA } },
    };
    await down(evDown);
    eq('起笔后处于书写态', r.is_drawing, true);
    await move({ id: 1, position: { x: 200, y: 200 }, originEvent: { pressure: 0.5 } });
    // 笔迹按采样步长插值，一次 move 会产出多个点（不再是一 move 一点）：
    // 要证明的是「move 被记入同一笔画」，用 >= 2（起点 + 至少一个移动点）。
    ok('笔画的移动点已采入', (r.current_stroke?.points.length || 0) >= 2,
        'points=' + (r.current_stroke?.points.length || 0));

    // 第二个标签（带一份已捕获的保活视图），fileList 两项
    const folderA = { pdfDoc: {}, pages: [{}], fileMd5: 'A' };
    const folderB = { pdfDoc: {}, pages: [{}], fileMd5: 'B' };
    windowMock.state.fileList = [folderA, folderB];
    r._active_folder = folderA;
    r.folder_index = 0;
    r._tab_views.set(folderB, {
        zoomWrapper: { parentNode: { removeChild() {} } },
        pageManager: { pages_list: [pageB], current_index: 0,
            get_current_page() { return this.pages_list[this.current_index]; } },
        activeFolder: folderB,
        folderIndex: 1,
        activePageIndex: 0,
        drScale: 1, drCanvasX: 0, drCanvasY: 0, drCachedInvScale: 1,
        pagesWithTiles: new Set(),
        pagePositions: { tops: [], heights: [], stale: false },
        savedHistoryState: null,
        drawMode: 'move',
        pageRotation: 0,
        annSaveTimer: null,
        viewBaseW: 1200,
    });

    await settle(r.switch_to(1), 3000, 'switch_to');

    // 手指在切换之后才抬起（真实时序：用户先点标签，再松笔）
    P.active_count = 0;
    P.active_events = [];
    await up({ id: 1, position: { x: 100, y: 100 } });

    eq('笔迹留在起笔文档 A', pageA.stroke_history.length, 1);
    eq('没有写进切换后的文档 B', pageB.stroke_history.length, 0);
    eq('切换后不残留书写态', r.is_drawing, false);
});

/* ══════════ 9. 擦除越界自动提交时收起橡皮提示 ══════════ */
await group('9. 擦除越界提交收起橡皮提示', async () => {
    const r = makeReader();
    const pageEl = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 1000, bottom: 800 }),
        dataset: { page: '0' } };
    const page = { index: 0, page_element: pageEl, is_tiles_initialized: true,
        tile_renderer: null, stroke_history: [] };
    r.page_manager = { pages_list: [page], current_index: 0,
        switch_page(i) { this.current_index = i; },
        get_current_page() { return this.pages_list[this.current_index]; } };
    r.is_open = true;
    r.active_page_index = 0;
    r.draw_mode = 'eraser';
    r.dr_scale = 1;
    r.dr_cached_inv_scale = 1;
    r.batch_draw = {
        _storedWidths: [],
        batch_draw_init_start() {},
        batch_draw_create_command() {},
        batch_draw_handle_flush() {},
        async batch_draw_handle_end() {},
        batch_draw_delete_all() {},
        _apply_speed_taper() {},
    };
    r._pages_with_strokes = new Set();
    r._trim_undo_stack = () => {};
    r._update_button_status = () => {};
    r._sync_page_buttons = () => {};
    r._render_all_strokes = async () => {};
    r._dr_diag = () => {};
    r._ensure_page_tiles = () => {};
    r._setup_events();
    const input = P.inputs[P.inputs.length - 1];
    const down = input.handlers.inputDown[0];
    const move = input.handlers.inputMove[0];

    const hintCls = new Set();
    r._eraser_hint = {
        style: {},
        classList: {
            add(n) { hintCls.add(n); },
            remove(n) { hintCls.delete(n); },
            contains(n) { return hintCls.has(n); },
        },
    };
    r._eraser_hint_raf_id = null;
    r._eraser_hint_pending_pos = null;
    r._eraser_hint_rect_cache = null;

    P.active_count = 1;
    P.active_events = [{ id: 1, position: { x: 100, y: 100 } }];
    await down({ id: 1, position: { x: 100, y: 100 },
        originEvent: { target: { closest: () => pageEl } } });
    eq('起笔时橡皮提示可见', hintCls.has('active'), true);
    const rafBefore = r._eraser_hint_raf_id;

    await move({ id: 1, position: { x: 2000, y: 2000 }, originEvent: { pressure: 0.5 } });
    eq('越界提交后橡皮提示收起', hintCls.has('active'), false);
    eq('待定位数据清空', r._eraser_hint_pending_pos, null);
    eq('排队的定位 rAF 已取消', P.rafs_cancelled.includes(rafBefore), true);
});

/* ══════════ 汇总 ══════════ */
console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (errors.length) console.log('  异常: ' + errors.join(' | '));
if (fail) process.exitCode = 1;
