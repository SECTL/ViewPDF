/**
 * loaf-ric-attribution.mjs
 *
 * 守卫：压力模式（设备像素系数 > 1）下 loaf-monitor 给 requestIdleCallback
 * 包上归因层——idle 回调超过 100ms 时把**调度时刻的调用栈**打进 console。
 * 背景：一个忘了看 deadline 的 idle 循环曾独占主线程 6.3s，而 LoAF 只能记到
 * user-callback:IdleRequestCallback，指不出是谁。
 *
 * 做法：在 node:vm 沙箱里跑真实的 loaf-monitor.js（PerformanceObserver 等用桩），
 * 手动触发 rIC 回调，用可控时钟制造 >100ms 的执行时长。
 * 关断时（系数 = 1）必须是纯透传：不换回调、不打日志。
 *
 * 用法：node tests/loaf-ric-attribution.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = process.cwd();
const SRC = fs.readFileSync(path.join(ROOT, 'src/modules/perf/loaf-monitor.js'), 'utf8');

let pass = 0, fail = 0;
function eq(label, got, want) {
    const good = Object.is(got, want);
    good ? pass++ : fail++;
    console.log((good ? 'PASS  ' : 'FAIL  ') + label +
        '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function ok(label, cond) { eq(label, !!cond, true); }

function make_world(factor) {
    let clock = 0;
    const warns = [];
    const scheduled = [];
    const observers = [];
    const sandbox = {
        console: {
            log() {}, info() {}, debug() {}, error() {},
            warn: (...a) => warns.push(a.join(' ')),
        },
        performance: { now: () => clock, memory: null },
        document: {},
        devicePixelRatio: 1,
        setTimeout,
        requestAnimationFrame: () => 1,
        cancelAnimationFrame() {},
        requestIdleCallback: (cb, opts) => {
            scheduled.push({ cb, opts });
            return scheduled.length;
        },
        PerformanceObserver: class {
            constructor(cb) { this.cb = cb; }
            observe() { observers.push(this.cb); }
        },
        ResolutionController: { device_pixel_factor: () => factor },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(SRC, sandbox, { filename: 'loaf-monitor.js' });
    return { sandbox, warns, scheduled, observers, advance: (ms) => { clock += ms; } };
}

/* 1. 压力模式开：>100ms 的 idle 回调被归因 */
{
    const w = make_world(4);
    let ran = 0;
    // 时钟在回调**内部**推进 150ms：开始与结束各读一次 now，差值才是回调时长。
    w.sandbox.requestIdleCallback(() => { ran++; w.advance(150); }, { timeout: 1000 });
    eq('压力模式：回调照常注册', w.scheduled.length, 1);
    eq('压力模式：timeout 原样透传', w.scheduled[0].opts.timeout, 1000);
    eq('压力模式：调度记录进环', w.sandbox.__ric_sched.length, 1);
    ok('调度记录带调用方', /loaf-ric-attribution\.mjs/.test(w.sandbox.__ric_sched[0].caller || ''));
    w.scheduled[0].cb({ timeRemaining: () => 0 });
    eq('压力模式：回调本体被执行', ran, 1);
    eq('压力模式：>100ms 打一条归因', w.warns.length, 1);
    ok('归因首行带时长与调用方', /\[LoAF\]\[rIC\] 150ms <- at /.test(w.warns[0] || ''));
    ok('归因里带完整调用栈', /\n\s+at /.test(w.warns[0] || ''));
}

/* 2. 关断（系数 = 1）：纯透传，不换回调、不打日志 */
{
    const w = make_world(1);
    const fn = () => { w.advance(500); };
    w.sandbox.requestIdleCallback(fn, { timeout: 50 });
    eq('关断：回调原样交给底层', w.scheduled[0].cb === fn, true);
    eq('关断：不记调度环', w.sandbox.__ric_sched, undefined);
    w.scheduled[0].cb({ timeRemaining: () => 0 });
    eq('关断：再长也不打日志', w.warns.length, 0);
}

/* 3. rIC 归因阈值：短 rIC 不背锅 */
{
    const w = make_world(4);
    const obs = w.observers[0];
    ok('PerformanceObserver 已注册', typeof obs === 'function');

    const entry = (start, ric_ms) => ({
        name: 'long-animation-frame', entryType: 'long-animation-frame',
        startTime: start, endTime: start + 2000, duration: 2000,
        blockingDuration: 100, scriptDuration: 0,
        forcedStyleAndLayoutDuration: 0, renderStart: 0, styleAndLayoutStart: 0,
        firstUIEventTimestamp: 0,
        scripts: ric_ms == null ? [] : [{
            invoker: 'IdleRequestCallback', invokerType: 'user-callback',
            sourceURL: '', sourceFunctionName: '', sourceCharPosition: 0,
            duration: ric_ms, startTime: start, forcedStyleAndLayoutDuration: 0,
        }],
    });
    const feed = (e) => obs({ getEntries: () => [e] });

    w.sandbox.__ric_sched = [{ at: 0, caller: 'at short-rIC' }];
    feed(entry(100, 8));
    ok('短 rIC 不标注调度方（2s 长帧不是它）', !/rIC调度方/.test(w.warns[0] || ''), w.warns[0]);
    eq('匹配过的调度记录被消费', w.sandbox.__ric_sched.length, 0);

    w.advance(3000);
    w.sandbox.__ric_sched = [{ at: 2000, caller: 'at long-rIC' }];
    feed(entry(2100, 800));
    ok('长 rIC 标注调度方', /rIC调度方: at long-rIC/.test(w.warns[1] || ''), w.warns[1]);
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
