// 多指（掌托/误触）不得污染笔画或拖拽的行为测试。
//
// 为什么必须真跑而不能用正则：这整件事只存在于 inputMove / inputUp 的控制流里。
// 旧代码不判断 `ev.id`，于是第二根手指的 move 会走同一个 `_save_stroke_point`
// （last_x/last_y 是共享的）→ 在两指之间来回连线；第二指抬起还会直接收笔。
// 任何正则都"看不出"缺了一行 id 判断，症状只在运行时出现。
//
// 做法：从真实源码里把 inputDown / inputMove / inputUp 的 handler 与
// _dr_begin_pan 的方法体抠出来真执行。测的是真代码，不是复刻品。
//
// READER_SRC 可指向别处 —— 变异测试靠它把改坏的源码喂进来。
import fs from 'node:fs';
import { read_reader_source_from_env } from './_reader-source.mjs';

const SRC = read_reader_source_from_env();
// 100ms 阈值只有一处定义（gesture/tolerance.js）；这里解析真实值而不是再写一遍，
// 否则改了常量本测试还会自己绿。
const TOL_SRC = fs.readFileSync('src/modules/gesture/tolerance.js', 'utf8');
const PINCH_IGNORE_NEW_FINGER_AFTER_MS = Number(
  /PINCH_IGNORE_NEW_FINGER_AFTER_MS\s*=\s*(\d+)/.exec(TOL_SRC)?.[1]
);
if (!Number.isFinite(PINCH_IGNORE_NEW_FINGER_AFTER_MS)) {
  console.log('FAIL  无法从 tolerance.js 解析 PINCH_IGNORE_NEW_FINGER_AFTER_MS');
  process.exit(1);
}

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const ok = Object.is(got, want);
  if (ok) pass++; else fail++;
  console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};
const ok = (label, cond, extra = '') => eq(label + (extra ? '  ' + extra : ''), !!cond, true);

// AGENTS.md：绝不能 await 一个可能永不 settle 的 promise。
const settle = (p, ms = 2000) => Promise.race([
  Promise.resolve(p),
  new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('promise 未 settle（' + ms + 'ms）')), ms); t.unref?.(); }),
]);

// ---- 可变注入 ----
let CURRENT_INPUT = { activeCount: 1, activeEvents: [] };
const inputProxy = {
  get activeCount() { return CURRENT_INPUT.activeCount; },
  get activeEvents() { return CURRENT_INPUT.activeEvents || []; },
};
const windowMock = { main_hide_pen_control_panel: () => {} };
let NOW = 1000;
const perfMock = { now: () => NOW };

// ---- 从真实源码抠 handler（与 reader-offpage-pan.mjs 同一套提取方式） ----
function extractHandler(name) {
  const anchor = SRC.indexOf(`input.on('${name}',`);
  if (anchor < 0) return null;
  const open = SRC.indexOf('async (ev) => {', anchor);
  if (open < 0) return null;
  const bodyStart = open + 'async (ev) =>'.length;
  const close = SRC.indexOf('\n        }', bodyStart);
  if (close < 0) return null;
  const bodySrc = SRC.slice(bodyStart, close + '\n        }'.length);
  try {
    return new Function('input', 'window', 'performance', 'PINCH_IGNORE_NEW_FINGER_AFTER_MS',
      'return async function (ev) ' + bodySrc)(inputProxy, windowMock, perfMock, PINCH_IGNORE_NEW_FINGER_AFTER_MS);
  } catch (e) {
    console.log('FAIL  抠出 ' + name + ' 时编译失败: ' + e.message);
    return null;
  }
}

function extractMethod(name, params = '') {
  const m = new RegExp('(?:^|\\n)\\s*' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n    \\}').exec(SRC);
  return m ? new Function(...(params ? [params, 'performance'] : ['performance']), m[1]) : null;
}

const inputDown = extractHandler('inputDown');
const inputMove = extractHandler('inputMove');
const inputUp = extractHandler('inputUp');
const drBeginPan = extractMethod('_dr_begin_pan', 'ev');

eq('抠出 inputDown handler', !!inputDown, true);
eq('抠出 inputMove handler', !!inputMove, true);
eq('抠出 inputUp handler', !!inputUp, true);
eq('抠出 _dr_begin_pan 方法体', !!drBeginPan, true);
if (!inputDown || !inputMove || !inputUp || !drBeginPan) process.exit(1);

// ---- mock ----
const mkPages = () => [
  { page_element: { getBoundingClientRect: () => ({ left: 100, top: 200, right: 900, bottom: 1300 }) },
    is_tiles_initialized: true, tile_renderer: { id: 'r0' } },
];

function build({ draw_mode = 'comment' } = {}) {
  const s = {
    is_open: true,
    is_drawing: false,
    draw_mode,
    active_page_index: 0,
    dr_scale: 1,
    dr_cached_inv_scale: 1,
    dr_canvas_x: 40,
    dr_canvas_y: -1200,
    dr_is_dragging: false,
    dr_is_scaling: false,
    dr_start_drag_x: null,
    dr_start_drag_y: null,
    _dragFingerId: null,
    _strokeFingerId: null,
    _strokeStartedAt: 0,
    _ignoredFingerIds: new Set(),
    _dr_gesture_vx: 0, _dr_gesture_vy: 0,
    _dr_last_move_time: null,
    _dr_last_canvas_x: null, _dr_last_canvas_y: null,
    _dr_last_transform: { x: 0, y: 0, scale: 1 },
    _dr_multi_touch_active: true,
    _dr_mount_block_until: 0,
    last_x: 100, last_y: 100,
    current_pressure: 0.5,
    draw_canvas_rect: null,
    cached_draw_type: 'draw',
    cached_draw_color: '#000',
    cached_draw_line_width: 5,
    _scroll_container: { style: {} },
    _dr_tile_init_queue: new Set(),
    points: [],
    commands: [],
    counts: { submit: 0, start_stroke: 0, on_page_visible: 0, indicator: 0, sync_buttons: 0, ensure_tiles: 0, momentum: 0, settle: 0 },
    batch_draw: {
      _tileRenderer: null,
      batch_draw_create_command(...args) { s.commands.push(args); },
    },
    page_manager: {
      pages_list: mkPages(), switched: [],
      switch_page(i) { this.switched.push(i); },
    },
    _dr_snap_deferred_motion() {},
    _dr_cancel_momentum() {},
    _on_page_visible() { this.counts.on_page_visible++; },
    _resize_page_layout() {}, _get_page_base_width: () => 800,
    _init_page_tiles() {}, _update_overlay_size() {},
    _update_page_indicator() { this.counts.indicator++; },
    _sync_page_buttons() { this.counts.sync_buttons++; },
    _ensure_page_tiles() { this.counts.ensure_tiles++; },
    _start_stroke(type) { this.counts.start_stroke++; this.stroke_type = type; },
    _save_stroke_point(from_x, from_y, to_x, to_y) { this.points.push([from_x, from_y, to_x, to_y]); },
    async _submit_stroke() { this.counts.submit++; },
    _show_eraser_hint() {}, _update_eraser_hint_position() {}, _hide_eraser_hint() {},
    _dr_update_canvas_position() {}, _dr_update_gesture_velocity() {},
    _dr_sync_transform_schedule() {}, _dr_schedule_disable_smooth_transform() {},
    _dr_enable_smooth_transform() {},
    _dr_update_move_bound() {}, _dr_start_momentum() { this.counts.momentum++; }, _check_page_visibility() {},
    // P0-1：拖拽抬手（慢收尾）的可见性扫描延后一帧（settle rAF，input.js 调用点）。
    // 本探针只测多指归属隔离，预约即计数即可。
    _dr_schedule_settle_scan() { this.counts.settle++; },
  };
  s._dr_begin_pan = (ev) => drBeginPan.call(s, ev, perfMock);
  return s;
}

const mkOnPage = (idx) => ({
  dataset: { page: String(idx) },
  closest: (sel) => (sel === '.doc-reader-page' ? mkOnPage(idx) : null),
  getBoundingClientRect: () => ({ left: 100, top: 200, right: 900, bottom: 1300 }),
});
const offPage = () => ({ closest: () => null });

const down = (self, target, pos = { x: 300, y: 400 }, id = 1, activeIds = [id]) => {
  CURRENT_INPUT = {
    activeCount: activeIds.length,
    activeEvents: activeIds.map((pid, i) => ({ id: pid, position: i === 0 ? pos : { x: 200, y: 300 } })),
  };
  return inputDown.call(self, { id, position: pos, originEvent: { target, pressure: 0.5 } });
};
const moveEv = (self, pos, id = 1) =>
  inputMove.call(self, { id, position: pos, originEvent: { target: offPage(), pressure: 0.5 } });
const upEv = (self, id = 1) => inputUp.call(self, { id, virtualType: 'device' });

const run1 = async (label, p) => {
  try { await settle(p); } catch (e) {
    fail++;
    console.log('FAIL  [' + label + '] handler 抛异常: ' + (e && e.stack || e));
  }
};

const run = async () => {
  // ===== 1. 起笔 <100ms：第二指落下仍交给 pinch，但笔画归属不变 =====
  {
    const s = build();
    await run1('early', down(s, mkOnPage(0), { x: 300, y: 400 }, 1, [1]));
    eq('第一指起笔', s.is_drawing, true);
    eq('  记录笔画归属', s._strokeFingerId, 1);
    eq('  记录起笔时刻', s._strokeStartedAt, NOW);

    NOW = 1050; // 距起笔 50ms
    await run1('early', down(s, mkOnPage(0), { x: 500, y: 600 }, 2, [1, 2]));
    eq('50ms 时第二指不被忽略（留给 pinch）', s._ignoredFingerIds.has(2), false);
    eq('  笔画仍在进行', s.is_drawing, true);

    // 快速移动会补点：一次 move 可能是多段，只断言「有没有增加」。
    await run1('early', moveEv(s, { x: 360, y: 460 }, 1));
    ok('笔主 move 产生点', s.points.length > 0);
    const nEarly = s.points.length;
    await run1('early', moveEv(s, { x: 700, y: 800 }, 2));
    eq('第二指 move 不产生点（旧代码会连出细线）', s.points.length, nEarly);
    await run1('early', upEv(s, 2));
    eq('第二指抬起不结束笔画', s.is_drawing, true);
    eq('  也不提交', s.counts.submit, 0);
    await run1('early', upEv(s, 1));
    eq('笔主抬起才收笔', s.is_drawing, false);
    eq('  提交一次', s.counts.submit, 1);
    eq('  归属清空', s._strokeFingerId, null);
  }

  // ===== 2. 起笔 >100ms：新手指被忽略，笔画完全不受影响 =====
  {
    const s = build();
    NOW = 1000;
    await run1('late', down(s, mkOnPage(0), { x: 300, y: 400 }, 1, [1]));
    NOW = 1150; // 距起笔 150ms
    await run1('late', down(s, mkOnPage(0), { x: 500, y: 600 }, 2, [1, 2]));
    eq('150ms 时第二指被标记忽略', s._ignoredFingerIds.has(2), true);
    eq('  笔画仍在进行', s.is_drawing, true);
    await run1('late', moveEv(s, { x: 700, y: 800 }, 2));
    eq('被忽略的 move 不产生点', s.points.length, 0);
    await run1('late', moveEv(s, { x: 360, y: 460 }, 1));
    ok('笔主继续产生点', s.points.length > 0);
    await run1('late', upEv(s, 2));
    eq('被忽略的手指抬起：从集合移除', s._ignoredFingerIds.has(2), false);
    eq('  笔画仍在进行', s.is_drawing, true);
    eq('  不提交', s.counts.submit, 0);
    await run1('late', upEv(s, 1));
    eq('笔主抬起收笔', s.counts.submit, 1);
  }

  // ===== 3. 被忽略的手指不挡住新起笔，也不污染新笔画 =====
  {
    const s = build();
    NOW = 1000;
    await run1('reblock', down(s, mkOnPage(0), { x: 300, y: 400 }, 1, [1]));
    NOW = 1150;
    await run1('reblock', down(s, mkOnPage(0), { x: 500, y: 600 }, 2, [1, 2]));
    eq('第二指被忽略', s._ignoredFingerIds.has(2), true);
    await run1('reblock', upEv(s, 1));
    eq('笔主收笔', s.is_drawing, false);

    NOW = 1200;
    await run1('reblock', down(s, mkOnPage(0), { x: 400, y: 500 }, 3, [2, 3]));
    eq('掌托在屏时仍能起笔（旧代码被 activeCount 挡住）', s.is_drawing, true);
    eq('  新笔画归属新手指', s._strokeFingerId, 3);
    await run1('reblock', moveEv(s, { x: 700, y: 800 }, 2));
    eq('  旧掌托 move 不进新笔画', s.points.length, 0);
    await run1('reblock', moveEv(s, { x: 460, y: 560 }, 3));
    ok('  新笔主 move 正常', s.points.length > 0);
    await run1('reblock', upEv(s, 3));
    eq('  新笔主抬起收笔', s.counts.submit, 2);
  }

  // ===== 4. 100ms 边界：恰好 100ms 不忽略，101ms 忽略 =====
  {
    const s = build();
    NOW = 1000;
    await run1('edge', down(s, mkOnPage(0), { x: 300, y: 400 }, 1, [1]));
    NOW = 1100;
    await run1('edge', down(s, mkOnPage(0), { x: 500, y: 600 }, 2, [1, 2]));
    eq('恰好 100ms：不忽略（仍可双指）', s._ignoredFingerIds.has(2), false);
    NOW = 1200;
    await run1('edge', down(s, mkOnPage(0), { x: 500, y: 600 }, 3, [1, 2, 3]));
    eq('110ms：第三指被忽略', s._ignoredFingerIds.has(3), true);
    eq('  但笔主永不被标记', s._ignoredFingerIds.has(1), false);
    eq('  已忽略的不会重复处理', s._ignoredFingerIds.has(2), false);
  }

  // ===== 5. 拖拽同样只认起手的手指 =====
  {
    const s = build({ draw_mode: 'comment' });
    await run1('drag', down(s, offPage(), { x: 300, y: 400 }, 1, [1]));
    eq('页面外起手进入拖拽', s.dr_is_dragging, true);
    eq('  记录拖拽归属', s._dragFingerId, 1);
    await run1('drag', down(s, offPage(), { x: 500, y: 600 }, 2, [1, 2]));
    eq('第二指 not 起新拖拽', s._dragFingerId, 1);

    const before = s.dr_canvas_x;
    await run1('drag', moveEv(s, { x: 800, y: 900 }, 2));
    eq('第二指 move 不移动画布', s.dr_canvas_x, before);
    await run1('drag', upEv(s, 2));
    eq('第二指抬起不结束拖拽', s.dr_is_dragging, true);
    await run1('drag', moveEv(s, { x: 360, y: 460 }, 1));
    eq('笔主 move 正常跟随', s.dr_canvas_x, 100);
    await run1('drag', upEv(s, 1));
    eq('笔主抬起结束拖拽', s.dr_is_dragging, false);
    eq('  拖拽归属清空', s._dragFingerId, null);
  }

  // ===== 6. 双指惯性：最后一指抬起才是真正的松手 =====
  {
    const s = build();
    s._dr_multi_touch_active = true;
    CURRENT_INPUT = { activeCount: 1, activeEvents: [{ id: 9, position: { x: 0, y: 0 } }] };
    await run1('momentum', upEv(s, 9));
    eq('还有一指在屏：不启动惯性', s.counts.momentum, 0);
    CURRENT_INPUT = { activeCount: 0, activeEvents: [] };
    await run1('momentum', upEv(s, 9));
    eq('最后一指抬起：启动双指惯性', s.counts.momentum, 1);
  }

  // ===== 7. 接线：blockStart / pointerFilter 必须用同一份状态 =====
  // 源码断言前先剥注释（仓库铁律）：注释里就写着这些标识符。
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const CODE = strip(SRC);
  ok('pinch 接上 blockStart（100ms 规则）',
    /pinch\.blockStart\s*=\s*\(\)\s*=>\s*this\.is_drawing\s*&&\s*performance\.now\(\)\s*-\s*this\._strokeStartedAt\s*>\s*PINCH_IGNORE_NEW_FINGER_AFTER_MS/.test(CODE));
  ok('pinch 接上 pointerFilter（排除被忽略的指针）',
    /pinch\.setPointerFilter\(\(id\)\s*=>\s*!this\._ignoredFingerIds\.has\(id\)\)/.test(CODE));
  ok('笔画归属在起笔处记录',
    /this\._strokeFingerId\s*=\s*ev\.id;/.test(CODE));

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  if (fail) process.exitCode = 1;
};

run().catch((e) => {
  console.log('FAIL  未捕获异常: ' + (e && e.stack || e));
  console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
  process.exitCode = 1;
});
