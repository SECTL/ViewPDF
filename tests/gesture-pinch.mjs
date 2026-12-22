/**
 * gesture-pinch.mjs —— 两指捏合 V2 的执行型守卫
 *
 * 真实 types.js / tolerance.js / pinch-zoom-v2.js 剥掉 ESM 关键字后在同一 node:vm
 * 上下文执行。用可控的假 InputSource 驱动 _startPinch / _emit_pinch_frame /
 * _onInputMove，断言增量比限幅、最小距离冻结、微动死区、BOTH 容差语义。
 * 变异测试见 gesture-pinch-mutation.mjs。
 *
 * 用法：node tests/gesture-pinch.mjs
 */
import fs from 'node:fs';
import vm from 'node:vm';

const DIR = 'src/modules/gesture/';
const read = (f) => fs.readFileSync(DIR + f, 'utf8');
function stripESM(src) {
  return src
    .replace(/^import\s+[^\n]*;\s*$/gm, '')
    .replace(/^export\s*\{[^\n]*?\}\s*from\s*['"][^'"]*['"];?\s*$/gm, '')
    .replace(/^export\s*\{[^\n]*\};?\s*$/gm, '')
    .replace(/^export\s+(?=(?:const|let|var|class|function|async)\b)/gm, '');
}

let NOW = 1000;
const perf = { now: () => NOW };
// 记录 rAF 申请次数：用于验证同一时刻只会排一个帧回调（不累计）
let RAF_CALLS = 0;
const ctx = vm.createContext({
  performance: perf,
  requestAnimationFrame: () => ++RAF_CALLS,
  cancelAnimationFrame: () => {},
  window: { TouchEvent: class {} },
  console,
});
vm.runInContext(
  stripESM(read('types.js')) + '\n' + stripESM(read('tolerance.js')) + '\n' +
  stripESM(read('pinch-zoom-v2.js')) +
  '\nglobalThis.__G = { DeviceType, VirtualDeviceType, TOLERANCE,' +
  ' PINCH_MIN_DISTANCE, PINCH_FRAME_RATIO_MAX, PINCH_FRAME_RATIO_MIN,' +
  ' PinchZoomSourceV2 };',
  ctx
);
const G = ctx.__G;
const { PinchZoomSourceV2, VirtualDeviceType, PINCH_MIN_DISTANCE,
  PINCH_FRAME_RATIO_MAX, PINCH_FRAME_RATIO_MIN } = G;

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const o = Object.is(got, want);
  if (o) pass++; else fail++;
  console.log((o ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};
function ok(label, cond, extra = '') { eq(label + (extra ? '  ' + extra : ''), !!cond, true); }

function makePinch(options = {}) {
  const events = [];
  const input = {
    get activeCount() { return events.length; },
    get activeEvents() { return events.map((e) => ({ id: e.id, position: { x: e.x, y: e.y } })); },
    on() {}, off() {},
    set(list) { events.length = 0; for (const e of list) events.push(e); },
  };
  const p = new PinchZoomSourceV2(input, options);
  const deltas = [], starts = [], completes = [];
  p.onPinchDelta = (d) => deltas.push({
    scale: d.scale, centerX: d.centerX, centerY: d.centerY,
    originScale: d.originScale, deltaScale: d.deltaScale,
  });
  p.onPinchStarted = (d) => starts.push(d);
  p.onPinchCompleted = (d) => completes.push(d);
  return { p, input, deltas, starts, completes };
}
// 起点 (0,0)-(100,0)，中点 50，距离 100。_startPinch 不设置 _pinchIds，手动补上。
function begin(ctxPinch) {
  ctxPinch.p._startPinch({ x: 0, y: 0 }, { x: 100, y: 0 });
  ctxPinch.p._pinchIds = [1, 2];
}

/* ══════════ 1. 增量比限幅 [MIN,MAX] + 增量比公式 ══════════ */
{
  const c = makePinch();
  begin(c);
  // 帧 A：距离 130（超容差），中点不变 → 重建参考距离，比值 1 → 死区不发射
  c.input.set([{ id: 1, x: -15, y: 0 }, { id: 2, x: 115, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('首次超容差帧重建参考、不发射', c.deltas.length, 0);
  eq('  prevDistance 重置为当前距离', c.p._prevDistance, 130);

  // 帧 B：距离 200 → 增量比 200/130
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 200, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('第二帧发射一次', c.deltas.length, 1);
  ok('增量比 = 当前距离/上帧距离（200/130）',
    Math.abs(c.deltas[0].scale - 200 / 130) < 1e-9, 'scale=' + c.deltas[0].scale);
  ok('deltaScale === scale-1', Math.abs(c.deltas[0].deltaScale - (c.deltas[0].scale - 1)) < 1e-12);
  eq('centerX 为两指中点', c.deltas[0].centerX, 100);

  // 帧 C：距离 20（恰不小于 MIN）→ 比值 0.1 被钳到下限
  c.input.set([{ id: 1, x: 90, y: 0 }, { id: 2, x: 110, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('第三帧发射', c.deltas.length, 2);
  ok('低于下限被钳到 PINCH_FRAME_RATIO_MIN',
    Math.abs(c.deltas[1].scale - PINCH_FRAME_RATIO_MIN) < 1e-9, 'scale=' + c.deltas[1].scale);

  // 帧 D：距离 400 → 比值 20 被钳到上限
  c.input.set([{ id: 1, x: -100, y: 0 }, { id: 2, x: 300, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('第四帧发射', c.deltas.length, 3);
  ok('高于上限被钳到 PINCH_FRAME_RATIO_MAX',
    Math.abs(c.deltas[2].scale - PINCH_FRAME_RATIO_MAX) < 1e-9, 'scale=' + c.deltas[2].scale);
}

/* ══════════ 2. 两指最小距离冻结（不发射、不更新参考距离） ══════════ */
{
  const c = makePinch();
  begin(c);
  c.input.set([{ id: 1, x: -15, y: 0 }, { id: 2, x: 115, y: 0 }]); // 建参考 130
  c.p._emit_pinch_frame();
  const prev = c.p._prevDistance;
  // 并拢到 10px < PINCH_MIN_DISTANCE
  c.input.set([{ id: 1, x: 45, y: 0 }, { id: 2, x: 55, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('两指距离<MIN 时不发射', c.deltas.length, 0);
  eq('  不更新参考距离', c.p._prevDistance, prev);
  // 重新拉开后能自愈并继续发射
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 200, y: 0 }]);
  c.p._emit_pinch_frame();
  ok('  跨过冻结区后恢复发射', c.deltas.length >= 1, 'n=' + c.deltas.length);
}

/* ══════════ 3. 微动死区（比值与中点位移同时低于阈值才跳过） ══════════ */
{
  const c = makePinch();
  begin(c);
  c.input.set([{ id: 1, x: -15, y: 0 }, { id: 2, x: 115, y: 0 }]);
  c.p._emit_pinch_frame(); // 建参考 130，死区跳过
  eq('超容差但比值≈1 帧不发射', c.deltas.length, 0);
  // 距离 130.05 → 比值 1.00038 < 0.001 阈值，中点不变 → 仍跳过
  c.input.set([{ id: 1, x: -15.025, y: 0 }, { id: 2, x: 115.025, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('  微动帧仍不发射（死区）', c.deltas.length, 0);
  // 中点明显移动但比值≈1 → 不应被死区吞掉
  c.input.set([{ id: 1, x: -5.025, y: 0 }, { id: 2, x: 125.025, y: 0 }]);
  c.p._emit_pinch_frame();
  ok('  中点位移大时仍发射（死区是 AND 条件）', c.deltas.length >= 1, 'n=' + c.deltas.length);
}

/* ══════════ 4. pending 阶段 BOTH 语义（两指都动才激活） ══════════ */
{
  const c = makePinch();
  c.p._isPending = true;
  c.p._pendingPinchIds = [1, 2];
  c.p._pendingStartPos0 = { x: 0, y: 0 };
  c.p._pendingStartPos1 = { x: 100, y: 0 };
  // 只有 finger0 移动 20px（> touch 容差 8），finger1 不动
  c.input.set([{ id: 1, x: 20, y: 0 }, { id: 2, x: 100, y: 0 }]);
  c.p._onInputMove({});
  eq('仅一指移动不激活（BOTH 语义）', c.p._isPinching, false);
  eq('  仍保持 pending', c.p._isPending, true);
  // finger1 也移动 30px
  c.input.set([{ id: 1, x: 20, y: 0 }, { id: 2, x: 130, y: 0 }]);
  c.p._onInputMove({});
  eq('两指都移动后激活', c.p._isPinching, true);
  eq('  pending 清除', c.p._isPending, false);
  eq('  onPinchStarted 触发一次', c.starts.length, 1);
}

/* ══════════ 5. 完成事件透传 virtualType ══════════ */
{
  const c = makePinch();
  begin(c);
  c.p._finishPinch(VirtualDeviceType.LostCapture);
  eq('完成事件 virtualType 透传', c.completes[0].virtualType, VirtualDeviceType.LostCapture);
  eq('完成后 isPinching=false', c.p.isPinching, false);
  eq('完成事件仅一次（幂等）', c.completes.length, 1);
  c.p._finishPinch(VirtualDeviceType.Device);
  eq('  重复 finish 不再发射', c.completes.length, 1);
}

/* ══════════ 6. 抬起手指时补射最后一帧（rAF 未跑的那帧不能被吞） ══════════ */
{
  const c = makePinch();
  begin(c);
  // 建参考距离 130，不发射
  c.input.set([{ id: 1, x: -15, y: 0 }, { id: 2, x: 115, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('建参考帧不发射', c.deltas.length, 0);

  // 最后一次 move 把距离拉到 200，rAF 被调度但还没跑（mock 不回调）
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 200, y: 0 }]);
  c.p._onInputMove({});
  eq('有待发射的 rAF', c.p._emitRafId !== null, true);

  // inputUp 会先从 activeEvents 删掉那根手指，随后派发监听器
  c.input.set([{ id: 1, x: 0, y: 0 }]);
  c.p._onInputUp({ id: 2 });
  ok('抬起时补射了最后一帧增量', c.deltas.length === 1, 'n=' + c.deltas.length);
  ok('补射用最后位置 200/130',
    c.deltas.length === 1 && Math.abs(c.deltas[0].scale - 200 / 130) < 1e-9,
    'scale=' + (c.deltas[0] && c.deltas[0].scale));
  eq('完成事件仍只有一次', c.completes.length, 1);
  eq('rAF 已清', c.p._emitRafId, null);
}

/* ══════════ 7. blockStart：误触窗口内整体拦下 pinch ══════════ */
{
  const c = makePinch();
  let blocked = true;
  c.p.blockStart = () => blocked;
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 100, y: 0 }]);
  c.p._onInputDown({ id: 1 });
  eq('blockStart 为真：第二指不启动 pinch', c.p.isPinching, false);
  eq('  不进入 pending', c.p._isPending, false);
  eq('  onPinchStarted 未触发', c.starts.length, 0);
  blocked = false;
  c.p._onInputDown({ id: 1 });
  eq('blockStart 为假：恢复启动', c.p.isPinching, true);
}
{
  const c = makePinch();
  c.p.blockStart = () => true;
  c.p._isPending = true;
  c.p._pendingPinchIds = [1, 2];
  c.p._pendingStartPos0 = { x: 0, y: 0 };
  c.p._pendingStartPos1 = { x: 100, y: 0 };
  c.input.set([{ id: 1, x: 20, y: 0 }, { id: 2, x: 130, y: 0 }]);
  c.p._onInputMove({});
  eq('pending 期间被 blockStart 拦下：不激活', c.p.isPinching, false);
  eq('  pending 被清除', c.p._isPending, false);
}

/* ══════════ 8. pointerFilter：被忽略的误触手指不参与配对 ══════════ */
{
  const c = makePinch();
  c.p.setPointerFilter((id) => id !== 2);
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 100, y: 0 }]);
  c.p._onInputDown({ id: 1 });
  eq('过滤后只剩一个有效指针：不启动', c.p.isPinching, false);
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 100, y: 0 }, { id: 3, x: 80, y: 0 }]);
  c.p._onInputDown({ id: 3 });
  eq('过滤后两个有效指针：启动', c.p.isPinching, true);
  eq('  pinchIds 取的是有效指针', c.p._pinchIds.join(), '1,3');
  c.p.setPointerFilter(null);
  eq('传 null 恢复全部参与', c.p._pointerFilter, null);
}
{
  // 过滤同样作用于帧发射：被过滤的指针不参与位置配对
  const c = makePinch();
  begin(c);
  c.p.setPointerFilter((id) => id !== 2);
  c.input.set([{ id: 1, x: -15, y: 0 }, { id: 2, x: 300, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('被过滤指针不参与帧发射（距离按有效指针算，单指→不发射）', c.deltas.length, 0);
}

/* ══════════ 9. scaleArmDistance：批注模式先平移、后缩放 ══════════ */
{
  const c = makePinch();
  begin(c);
  c.p.scaleArmDistance = 40;  // 初始距离 100、中点 50
  // 间距 120（变化 20 < 40）、中点不变 → 不发射
  c.input.set([{ id: 1, x: -10, y: 0 }, { id: 2, x: 110, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('未达启动距离：不缩放', c.deltas.length, 0);
  eq('  尚未启动', c.p._scaleArmed, false);

  // 间距 138（变化 38 < 40）：仍不缩放，但参考距离必须持续跟随
  c.input.set([{ id: 1, x: -19, y: 0 }, { id: 2, x: 119, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('未达启动距离：不缩放', c.deltas.length, 0);
  eq('未达启动距离：参考距离持续跟随', c.p._prevDistance, 138);

  // 间距 160 → 启动；比值从 138 起算，而不是 160/100
  c.input.set([{ id: 1, x: -30, y: 0 }, { id: 2, x: 130, y: 0 }]);
  c.p._emit_pinch_frame();
  eq('达到启动距离：开始缩放', c.p._scaleArmed, true);
  ok('  从当前间距平滑开始（160/138，不是 160/100）',
    Math.abs(c.deltas[0].scale - 160 / 138) < 1e-9, 'scale=' + c.deltas[0].scale);

  // 新一轮 pinch 重新等待启动
  c.p._finishPinch(VirtualDeviceType.Device);
  c.p._startPinch({ x: 0, y: 0 }, { x: 100, y: 0 });
  eq('新一轮 pinch 重新等待启动', c.p._scaleArmed, false);
}
{
  // 未启动期间只平移：中点移动、比值恒 1
  const c = makePinch();
  begin(c);
  c.p.scaleArmDistance = 40;
  c.input.set([{ id: 1, x: -5, y: 0 }, { id: 2, x: 125, y: 0 }]); // 间距 130，中点 60
  c.p._emit_pinch_frame();
  eq('未达启动距离：只平移', c.deltas.length, 1);
  eq('  平移帧缩放比为 1', c.deltas[0].scale, 1);
  eq('  中点跟随', c.deltas[0].centerX, 60);

  c.input.set([{ id: 1, x: -4, y: 0 }, { id: 2, x: 132, y: 0 }]); // 间距 136，中点 64
  c.p._emit_pinch_frame();
  eq('  仍在未启动区：继续只平移', c.deltas.length, 2);
  eq('  缩放比仍为 1', c.deltas[1].scale, 1);
}
{
  // 0 = 不启用（移动模式）：立即缩放
  const c = makePinch();
  begin(c);
  c.input.set([{ id: 1, x: -10, y: 0 }, { id: 2, x: 110, y: 0 }]);
  c.p._emit_pinch_frame(); // 建参考 120
  c.input.set([{ id: 1, x: -30, y: 0 }, { id: 2, x: 130, y: 0 }]);
  c.p._emit_pinch_frame();
  ok('移动模式（0）：立即缩放', c.deltas.length === 1 && Math.abs(c.deltas[0].scale - 160 / 120) < 1e-9,
    'n=' + c.deltas.length + ' scale=' + (c.deltas[0] && c.deltas[0].scale));
}

/* ══════════ 10. 捏合风暴：状态有界、调度单飞、destroy 释放 ══════════ */
{
  const c = makePinch();
  begin(c);
  RAF_CALLS = 0;
  // 1000 帧狂抖（含并拢、交叉、超长距离）
  for (let i = 0; i < 1000; i++) {
    const d = (i % 7 === 0) ? -20 : (i % 400);
    c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: d, y: (i % 3) }]);
    c.p._onInputMove({});
  }
  eq('风暴中只排了一个 rAF（调度单飞）', RAF_CALLS, 1);
  ok('风暴中 pinchIds 恒为 2', c.p._pinchIds.length === 2, 'len=' + c.p._pinchIds.length);
  ok('风暴中 pendingIds 有界', c.p._pendingPinchIds.length <= 2);
  ok('风暴中过滤缓存有界', c.p._eligibleCache.length <= c.input.activeCount);

  c.p._finishPinch(VirtualDeviceType.Device);
  eq('风暴结束：rAF 清空', c.p._emitRafId, null);
  eq('风暴结束：pinchIds 清空', c.p._pinchIds.length, 0);

  // destroy 必须主动松开缓存与配对状态（source 可能被长期引用）
  c.input.set([{ id: 1, x: 0, y: 0 }, { id: 2, x: 100, y: 0 }]);
  c.p.setPointerFilter(() => true);
  c.p._eligibleEvents();
  eq('destroy 前过滤缓存非空', c.p._eligibleCache.length, 2);
  c.p._pinchIds = [1, 2];
  c.p.destroy();
  eq('destroy 释放过滤缓存', c.p._eligibleCache.length, 0);
  eq('destroy 复位缓存版本', c.p._eligibleVersion, -1);
  eq('destroy 清空 pinchIds', c.p._pinchIds.length, 0);
}

/* ══════════ 11. cancelPinch：在途与 pending 一起清 ══════════ */
{
  const c = makePinch();
  c.p._isPending = true;
  c.p._pendingPinchIds = [1, 2];
  c.p.cancelPinch();
  eq('cancelPinch 清 pending 标志', c.p._isPending, false);
  eq('cancelPinch 清 pending ids', c.p._pendingPinchIds.length, 0);
  eq('cancelPinch 未在 pinch 时不发完成事件', c.completes.length, 0);
  begin(c);
  c.p.cancelPinch();
  eq('cancelPinch 结束在途 pinch', c.p.isPinching, false);
  eq('cancelPinch 发一次 LostCapture 完成', c.completes[0]?.virtualType, VirtualDeviceType.LostCapture);
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
process.exit(fail ? 1 : 0);
