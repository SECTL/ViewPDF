/**
 * 变异测试：运动期 DPR hold 与升清补扫必须随视图切换一并作废。
 *
 * 背景：_dr_motion_dpr_until / _dr_motion_upgrade_timer 是阅读器级共享状态，
 * 切标签时 _sever_active_refs → _dr_abort_gesture，不经过 close。若不在那里复位：
 *  - 新视图继承旧视图的 0.75x 上限，最长 150ms 内一串低密度渲染；
 *  - 已入队的升清回调没有视图代号守卫，会在新文档上补扫旧轮次。
 *
 * 每条守卫单独变异，断言必须变红：
 *  1. abort 清零 _dr_motion_dpr_until
 *  2. abort 取消 _dr_motion_upgrade_timer
 *  3. abort 复位 _dr_motion_dpr_gesture
 *  4. 升清回调按武装时的 _dr_view_generation 判定
 *
 * 变异只发生在 os.tmpdir() 的副本上，仓库源码全程只读。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 仓库源码 → 临时副本；之后的读取/变异都只针对副本。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viewpdf-motion-dpr-'));
const tmp_reader = path.join(tmp, 'reader');
fs.mkdirSync(tmp_reader, { recursive: true });
for (const name of ['motion.js', 'render.js']) {
    fs.copyFileSync(path.join(ROOT, 'src/modules/pdf/reader', name), path.join(tmp_reader, name));
}
const MOTION_SRC = fs.readFileSync(path.join(tmp_reader, 'motion.js'), 'utf8');
const RENDER_SRC = fs.readFileSync(path.join(tmp_reader, 'render.js'), 'utf8');

/** 从对象字面量源码里切出一个方法（含签名与函数体，花括号配平）。 */
function extract_method(src, name) {
    const start = src.search(new RegExp('\\n    ' + name + '\\('));
    if (start < 0) throw new Error('找不到方法: ' + name);
    let depth = 0;
    for (let i = src.indexOf('{', start); i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}' && --depth === 0) return src.slice(start + 1, i + 1);
    }
    throw new Error('方法花括号不配平: ' + name);
}

/** 把方法编译成普通函数；外部依赖全部作为参数注入，不依赖模块作用域。 */
function build_method(src, name, globals = {}) {
    const names = Object.keys(globals);
    const factory = new Function(...names, `return ({ ${extract_method(src, name)} }).${name};`);
    return factory(...names.map((n) => globals[n]));
}

/** 执行 _dr_abort_gesture，返回它复位了哪些状态。 */
function run_abort(motion_src) {
    const cleared = [];
    const ctx = {
        _ignoredFingerIds: new Set(),
        _dr_overscroll_timer: null,
        _dr_prev_visible: new Set([0, 1]),
        _dr_wheel_vx: 3,
        _dr_wheel_vy: 4,
        _dr_momentum_final_id: null,
        _zoom_complete_timer: null,
        _smooth_transform_timeout_id: null,
        _dr_transform_raf_id: null,
        _wheel_raf_id: null,
        _dr_view_generation: 5,
        // 旧视图留下的运动期 hold / 升清定时器 / 可信标记
        _dr_motion_dpr_until: 1234,
        _dr_motion_upgrade_timer: 77,
        _dr_motion_dpr_gesture: true,
        _dr_cancel_momentum() {},
        _dr_flip_animate_cancel() {},
    };
    const abort = build_method(motion_src, '_dr_abort_gesture', {
        window: {},
        performance: { now: () => 1000 },
        setTimeout: () => 0,
        clearTimeout: (id) => { cleared.push(id); },
        cancelAnimationFrame: () => {},
    });
    abort.call(ctx);
    return {
        genIncremented: ctx._dr_view_generation === 6,
        untilReset: ctx._dr_motion_dpr_until === 0,
        timerCleared: cleared.includes(77) && ctx._dr_motion_upgrade_timer === null,
        gestureReset: ctx._dr_motion_dpr_gesture === false,
    };
}

/** 执行 _dr_arm_motion_upgrade，验证回调的视图代号守卫与正对照。 */
function run_arm(render_src) {
    const timers = new Map();
    let seq = 0;
    const ctx = {
        _dr_is_zooming: false,
        _dr_motion_dpr_until: 1150,
        _dr_motion_upgrade_timer: null,
        _dr_view_generation: 5,
        is_open: true,
        _check_page_visibility_calls: 0,
        _check_page_visibility() { this._check_page_visibility_calls++; },
        _pdf_motion_dpr_active() { return false; },
    };
    const arm = build_method(render_src, '_dr_arm_motion_upgrade', {
        performance: { now: () => 1000 },
        setTimeout: (fn, ms) => { const id = ++seq; timers.set(id, { fn, ms }); return id; },
        clearTimeout: (id) => timers.delete(id),
    });
    // 回调里「又开始动了」会递归续排：绑定到同一个 ctx。
    ctx._dr_arm_motion_upgrade = () => arm.call(ctx);
    arm.call(ctx);
    const armed = [...timers.values()][0];

    ctx._dr_view_generation = 6;       // 模拟 abort 后的新视图
    armed.fn();
    const staleSkipped = ctx._check_page_visibility_calls === 0;

    arm.call(ctx);                    // 正对照：同代次必须照常补扫
    [...timers.values()].at(-1).fn();
    const currentScanned = ctx._check_page_visibility_calls === 1;
    return { staleSkipped, currentScanned, delay: armed.ms };
}

function run_all(motion_src, render_src) {
    return { abort: run_abort(motion_src), arm: run_arm(render_src) };
}

let pass = 0;
let fail = 0;
const failures = [];
function ok(label, cond, detail = '') {
    if (cond) { pass++; console.log('PASS  ' + label + (detail ? '   ' + detail : '')); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (detail ? '   ' + detail : '')); }
}

function mutate(src, from, to) {
    if (!src.includes(from)) throw new Error('变异锚点不存在: ' + JSON.stringify(from.slice(0, 60)));
    return src.replace(from, to);
}

console.log('=== 基线：两条复位 + 一代守卫都在 ===');
const base = run_all(MOTION_SRC, RENDER_SRC);
ok('abort 自增视图代号', base.abort.genIncremented);
ok('abort 清零运动期 hold', base.abort.untilReset);
ok('abort 取消升清补扫定时器', base.abort.timerCleared);
ok('abort 复位「hold 由真实运动续期」标记', base.abort.gestureReset);
ok('迟到的升清回调被视图代号拒绝', base.arm.staleSkipped);
ok('同代次的升清回调照常补扫（正对照）', base.arm.currentScanned);
ok('升清补扫按 hold 剩余时间 + 20ms 武装', base.arm.delay === 170, 'delay=' + base.arm.delay);

console.log('\n=== 变异：每条守卫都必须能被抓到 ===');
const mutations = [
    {
        label: 'abort 不清 _dr_motion_dpr_until',
        file: 'motion',
        from: '        this._dr_motion_dpr_until = 0;\n',
        to: '',
        probe: (r) => r.abort.untilReset,
    },
    {
        label: 'abort 不取消 _dr_motion_upgrade_timer',
        file: 'motion',
        from: '        if (this._dr_motion_upgrade_timer != null) {\n' +
            '            clearTimeout(this._dr_motion_upgrade_timer);\n' +
            '            this._dr_motion_upgrade_timer = null;\n' +
            '        }\n',
        to: '',
        probe: (r) => r.abort.timerCleared,
    },
    {
        label: 'abort 不复位 _dr_motion_dpr_gesture',
        file: 'motion',
        from: '        this._dr_motion_dpr_gesture = false;\n',
        to: '',
        probe: (r) => r.abort.gestureReset,
    },
    {
        label: '升清回调去掉视图代号守卫',
        file: 'render',
        from: 'if (!this.is_open || gen !== (this._dr_view_generation || 0)) return;',
        to: 'if (!this.is_open) return;',
        probe: (r) => r.arm.staleSkipped,
    },
];
for (const m of mutations) {
    const motion_src = m.file === 'motion' ? mutate(MOTION_SRC, m.from, m.to) : MOTION_SRC;
    const render_src = m.file === 'render' ? mutate(RENDER_SRC, m.from, m.to) : RENDER_SRC;
    const res = run_all(motion_src, render_src);
    ok('变异「' + m.label + '」被抓到', m.probe(res) === false);
}

// 临时副本用完即删（变异从未写回仓库）。
fs.rmSync(tmp, { recursive: true, force: true });

console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
