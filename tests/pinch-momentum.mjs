/**
 * pinch-momentum.mjs —— 批注模式两指死区 + 双指惯性开关的执行型守卫
 *
 * 三件事：
 *  1. PinchZoomSourceV2 的死区可配置（setDeadBand / resetDeadBand / setToleranceSet），
 *     批注模式放大后轻微手指移动不再发射缩放 delta；
 *  2. _apply_pinch_mode 按 draw_mode 选择死区：批注放大、移动模式保持默认；
 *  3. _dr_start_momentum 的双指守卫：仅「批注模式 + pinchMomentumEnabled」放行，
 *     移动模式双指始终无惯性，总开关 momentumEnabled 关闭时也一律不触发。
 * 外加设置接线的静态断言（Rust 默认 / DRAW_CONFIG / UI / 9 locale）。
 *
 * 用法：node tests/pinch-momentum.mjs
 */
import fs from 'node:fs';
import vm from 'node:vm';
import { read_reader_source } from './_reader-source.mjs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    const a = JSON.stringify(got), b = JSON.stringify(want);
    ok(label + '  got=' + a + ' want=' + b, a === b);
}

/* ══════════ 1. 真实 pinch 死区执行 ══════════ */
console.log('=== 1. 死区可配置（真实 PinchZoomSourceV2） ===');
const DIR = 'src/modules/gesture/';
const stripESM = (s) => s
    .replace(/^import\s+[^\n]*;\s*$/gm, '')
    .replace(/^export\s*\{[^\n]*?\}\s*from\s*['"][^'"]*['"];?\s*$/gm, '')
    .replace(/^export\s*\{[^\n]*\};?\s*$/gm, '')
    .replace(/^export\s+(?=(?:const|let|var|class|function|async)\b)/gm, '');
const ctx = vm.createContext({
    performance: { now: () => 1000 },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    window: { TouchEvent: class {} }, console,
});
vm.runInContext(
    stripESM(fs.readFileSync(DIR + 'types.js', 'utf8')) + '\n' +
    stripESM(fs.readFileSync(DIR + 'tolerance.js', 'utf8')) + '\n' +
    stripESM(fs.readFileSync(DIR + 'pinch-zoom-v2.js', 'utf8')) +
    '\nglobalThis.__G = { PinchZoomSourceV2 };', ctx);
const { PinchZoomSourceV2 } = ctx.__G;

function makePinch() {
    const events = [];
    const input = {
        get activeCount() { return events.length; },
        get activeEvents() { return events.map(e => ({ id: e.id, position: { x: e.x, y: e.y } })); },
        on() {}, off() {},
        set(list) { events.length = 0; for (const e of list) events.push(e); },
    };
    const p = new PinchZoomSourceV2(input);
    p._startPinch({ x: 0, y: 0 }, { x: 100, y: 0 });
    p._pinchIds = [1, 2];
    const deltas = [];
    p.onPinchDelta = (d) => deltas.push(d.scale);
    // 先超容差建立参考：距离 120、中点保持 50（只变距离不变中点，
    // 这样死区只由距离比决定，中点位移不干扰断言）
    input.set([{ id: 1, x: -10, y: 0 }, { id: 2, x: 110, y: 0 }]);
    p._emit_pinch_frame();
    eq('前置：超容差帧不发射，仅重建参考', deltas.length, 0);
    return { p, input, deltas };
}

{
    // 默认死区 0.001：距离 120→120.3（比值 +0.0025）→ 发射
    const c = makePinch();
    c.input.set([{ id: 1, x: -10.15, y: 0 }, { id: 2, x: 110.15, y: 0 }]);
    c.p._emit_pinch_frame();
    eq('默认死区：0.3px 距离变化即发射', c.deltas.length, 1);

    // 批注死区 0.004：同样 0.3px 变化被吞掉
    const a = makePinch();
    a.p.setDeadBand(0.004, 2.5);
    a.input.set([{ id: 1, x: -10.15, y: 0 }, { id: 2, x: 110.15, y: 0 }]);
    a.p._emit_pinch_frame();
    eq('批注死区：0.3px 距离变化被吞掉', a.deltas.length, 0);
    // 真正缩放（120→140）才发射
    a.input.set([{ id: 1, x: -20, y: 0 }, { id: 2, x: 120, y: 0 }]);
    a.p._emit_pinch_frame();
    eq('批注死区：明显缩放仍发射', a.deltas.length, 1);

    // reset 恢复默认：140→140.3（+0.0021 > 0.001）发射
    a.p.resetDeadBand();
    a.input.set([{ id: 1, x: -20.15, y: 0 }, { id: 2, x: 120.15, y: 0 }]);
    a.p._emit_pinch_frame();
    eq('resetDeadBand 恢复即时手感', a.deltas.length, 2);
}

/* ══════════ 2. _apply_pinch_mode ══════════ */
console.log('\n=== 2. _apply_pinch_mode 按模式切换死区 ===');
const DR = read_reader_source().replace(/\r\n/g, '\n');
function extractMethod(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    ' + name + '\\s*\\(');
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
const tolerance = { mouse: 1, touch: 16, stylus: 4 };
const apply = new Function('PINCH_ANNOTATE_TOLERANCE', 'PINCH_ANNOTATE_DEAD_BAND_RATIO',
    'PINCH_ANNOTATE_DEAD_BAND_MID_PX', 'PINCH_START_DELAY_ANNOTATE_MS', 'PINCH_ANNOTATE_SCALE_ARM_PX',
    'return function() {\n' + extractMethod(DR, '_apply_pinch_mode') + '\n};')
    (tolerance, 0.004, 2.5, 200, 40);
function mkPinchStub() {
    const calls = [];
    return {
        calls,
        set startDelayMs(v) { calls.push(['delay', v]); },
        setToleranceSet(s) { calls.push(['tol', s]); },
        setDeadBand(r, p) { calls.push(['band', r, p]); },
        resetDeadBand() { calls.push(['reset']); },
    };
}
{
    const r = { draw_mode: 'comment', _pinch_source: mkPinchStub() };
    apply.call(r);
    eq('批注模式：启动延迟 200ms', r._pinch_source.calls[0], ['delay', 200]);
    eq('批注模式：容差集被放大', r._pinch_source.calls[1], ['tol', tolerance]);
    ok('批注模式：死区 0.004 / 2.5px',
        JSON.stringify(r._pinch_source.calls[2]) === JSON.stringify(['band', 0.004, 2.5]));
    eq('批注模式：缩放启动距离 40px', r._pinch_source.scaleArmDistance, 40);

    const m = { draw_mode: 'move', _pinch_source: mkPinchStub() };
    apply.call(m);
    eq('移动模式：启动延迟 0', m._pinch_source.calls[0], ['delay', 0]);
    eq('移动模式：容差恢复默认（null）', m._pinch_source.calls[1], ['tol', null]);
    eq('移动模式：死区 reset（不受影响）', m._pinch_source.calls[2], ['reset']);
    eq('移动模式：没有 setDeadBand 调用', m._pinch_source.calls.length, 3);
    eq('移动模式：缩放启动距离 0（即时缩放）', m._pinch_source.scaleArmDistance, 0);

    const bb = fs.readFileSync('src/modules/blackboard/blackboard.js', 'utf8');
    ok('小黑板批注模式同样设置启动距离',
        /this\._pinch_source\.scaleArmDistance = mode !== 'move' \? PINCH_ANNOTATE_SCALE_ARM_PX : 0;/.test(bb));
}

/* ══════════ 3. _dr_start_momentum 双指守卫 ══════════ */
console.log('\n=== 3. 双指惯性守卫 ===');
{
    const cfg = { momentumEnabled: true, pinchMomentumEnabled: false };
    const W = { DRAW_CONFIG: cfg };
    const run = (o) => {
        cfg.momentumEnabled = o.total !== false;
        cfg.pinchMomentumEnabled = o.on === true;
        const r = {
            _dr_multi_touch_active: o.multi, draw_mode: o.mode,
            _dr_last_move_time: 1000, _dr_momentum_raf: null,
            _dr_cancel_momentum() {}, _dr_stop_prerender_pump() {},
            _dr_schedule_disable_smooth_transform() {}, _check_page_visibility() {},
        };
        new Function('window', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame',
            'return function() {\n' + extractMethod(DR, '_dr_start_momentum') + '\n};')(
            W, { now: () => 1000 }, () => 1, () => {}).call(r);
        return r._dr_momentum_active === true;
    };
    eq('单指拖拽：设置关闭也照常惯性（原行为）', run({ multi: false, mode: 'comment' }), true);
    eq('双指 + 移动模式：始终无惯性', run({ multi: true, mode: 'move', on: true, total: true }), false);
    eq('双指 + 批注 + 新设置关闭：无惯性', run({ multi: true, mode: 'comment', on: false }), false);
    eq('双指 + 批注 + 新设置开启：有惯性', run({ multi: true, mode: 'comment', on: true }), true);
    eq('双指 + 批注 + 总开关关闭：无惯性', run({ multi: true, mode: 'comment', on: true, total: false }), false);
}

/* ══════════ 4. 设置接线 ══════════ */
console.log('\n=== 4. 设置接线 ===');
{
    const lib = fs.readFileSync('src-tauri/src/lib.rs', 'utf8');
    ok('Rust 默认 pinchMomentumEnabled: false', /"pinchMomentumEnabled"\s*:\s*false/.test(lib));
    const main = fs.readFileSync('src/main.js', 'utf8');
    ok('main.js DRAW_CONFIG 默认 false', /pinchMomentumEnabled:\s*false/.test(main));
    ok('main.js settings-changed 同步该键', /DRAW_CONFIG\.pinchMomentumEnabled = settings\.pinchMomentumEnabled/.test(main));
    const sjs = fs.readFileSync('src/modules/settings/settings.js', 'utf8');
    ok('settings.js 回填', /pinchMomentumToggle\.checked = pinchMomentumEnabled/.test(sjs));
    ok('settings.js 落盘', /settings_save_all_local\(\{ pinchMomentumEnabled: value \}\)/.test(sjs));
    const panel = fs.readFileSync('src/modules/settings/settings-panel.js', 'utf8');
    ok('面板有单独开关', (panel.match(/id="pinchMomentumToggle"/g) || []).length === 1);
    ok('开关带 i18n 文案', /data-i18n="settings\.pinchMomentum"/.test(panel));
    for (const loc of ['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU']) {
        const j = JSON.parse(fs.readFileSync('src/locales/' + loc + '.json', 'utf8'));
        ok(loc + ' 两个文案齐全且非空',
            typeof j.settings?.pinchMomentum === 'string' && j.settings.pinchMomentum.length > 0 &&
            typeof j.settings?.pinchMomentumHint === 'string' && j.settings.pinchMomentumHint.length > 0);
    }
}

/* ══════════ 5. 双指惯性速度：两指分别取样再平均 ══════════ */
console.log('\n=== 5. 双指惯性速度：两指分别取样再平均 ===');
{
    let now = 1000;
    const vel = new Function('performance',
        'return function(f0, f1) {\n' + extractMethod(DR, '_dr_update_pinch_velocity') + '\n};')(
        { now: () => now });
    const mk = () => ({
        _dr_last_move_time: 1000,
        _dr_pinch_last0: { x: 0, y: 0 }, _dr_pinch_last1: { x: 100, y: 0 },
        _dr_pinch_v0x: 0, _dr_pinch_v0y: 0, _dr_pinch_v1x: 0, _dr_pinch_v1y: 0,
        _dr_gesture_vx: 0, _dr_gesture_vy: 0,
    });

    const r = mk();
    now = 1016.7;
    vel.call(r, { x: 10, y: 0 }, { x: 110, y: 0 }); // 两指同向各 +10
    ok('两指同向：平均速度 = 单指速度', Math.abs(r._dr_gesture_vx - 5) < 1e-9, 'vx=' + r._dr_gesture_vx);
    ok('  每根手指各自估计', Math.abs(r._dr_pinch_v0x - 5) < 1e-9 && Math.abs(r._dr_pinch_v1x - 5) < 1e-9);

    const p = mk();
    now = 1016.7;
    vel.call(p, { x: 10, y: 0 }, { x: 90, y: 0 }); // 两指反向（纯张开）
    eq('两指反向张开：平均速度为 0（不甩）', p._dr_gesture_vx, 0);

    const q = mk();
    now = 1016.7;
    vel.call(q, { x: 10, y: 0 }, { x: 100, y: 0 }); // 只有一指移动
    ok('一指静止：平均为移动指的一半（= 中点速度）', Math.abs(q._dr_gesture_vx - 2.5) < 1e-9, 'vx=' + q._dr_gesture_vx);

    // 接线：onPinchDelta 必须把两指都传进去，onPinchStarted 要初始化采样基准
    const pd = /pinch\.onPinchDelta = \(ev\) => \{([\s\S]*?)\n        \};/.exec(DR);
    ok('onPinchDelta 分别取样两指', !!pd && pd[1].includes('_dr_update_pinch_velocity(ev.finger0, ev.finger1)'));
    const ps = /pinch\.onPinchStarted = \(ev\) => \{([\s\S]*?)\n        \};/.exec(DR);
    ok('onPinchStarted 初始化两指采样基准', !!ps && ps[1].includes('this._dr_pinch_last0 = { x: ev?.finger0?.x'));
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
