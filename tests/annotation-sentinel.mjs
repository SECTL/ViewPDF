/**
 * annotation-sentinel.mjs — 批注丢失诊断哨兵的「设计性清零误报」修复守卫
 * （2026-12-26 真机签名：`[批注诊断] 第306页笔画数异常收缩 9->0（触发点:visibility）`）。
 *
 * 缺口机理：undo/redo/clear 在操作窗口内置 `_diag_suppress`，但哨兵节流 1s 一次，
 * 窗口内不一定有扫描——没有扫描时 `_diag_last_lens` 停留在操作前长度；操作结束、
 * 抑制解除后的第一次可见性扫描拿旧值对比 → 误报「异常收缩」。旋转清空是设计行为
 * （函数头注释：旋转会清空全部批注，已与用户确认），连抑制窗口都没有，误报同样发生。
 *
 * 修复契约：所有设计性清零路径（undo/redo/clear/缓存恢复/旋转清空）在解除抑制或
 * 清空完成后调用 `_diag_resync_lens()` 重对齐基线；此后哨兵再报警 = 真正的意外收缩。
 *
 * 本守卫证明：
 *  1. 运行时：resync 后同样的收缩不再触发 dump；未 resync 时（旧行为）会触发——
 *     且修复后「真·意外收缩」仍然报警（哨兵功能没有被修哑）；
 *  2. 接线：undo/redo/clear 的 finally、恢复路径的成功与 catch、旋转清空处
 *     都真实调用 resync；旋转清空同时记 'rotate-clear' 日志事件。
 *
 * 用法：node tests/annotation-sentinel.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extract_reader_method, read_loadable_reader_source } from './_reader-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

// ── 切片：哨兵三件套（dump 用桩捕获，不污染 console） ────────────────────
const M_SENTINEL = extract_reader_method('_dr_diag_sentinel');
const M_RESYNC = extract_reader_method('_diag_resync_lens');
const M_DIAG = extract_reader_method('_dr_diag');
const api = new Function('return { ' + M_DIAG + ', ' + M_SENTINEL + ', ' + M_RESYNC + ' };')();

function make_mgr(stroke_lens) {
    const mgr = {
        page_manager: {
            pages_list: stroke_lens.map((n) => ({
                stroke_history: Array.from({ length: n }, (_, i) => ({ i })),
            })),
        },
        _pages_with_strokes: new Set(stroke_lens.map((_, i) => i).filter((i) => stroke_lens[i] > 0)),
        _diag_last_lens: new Map(),
        _diag_sentinel_t: -1e9,          // 绕过 1s 节流
        _diag_suppress: false,
        _diag_journal: [],
        _dumps: [],
        _dr_diag_dump(reason) { mgr._dumps.push(String(reason)); },
        ...api,
    };
    return mgr;
}

console.log('=== 1. 运行时语义 ===');
{
    // 哨兵有 1s 节流（_diag_sentinel_t）：每次扫描前重置节流时刻，
    // 保证每个场景都真正执行到遍历段。
    const scan = (m) => { m._diag_sentinel_t = -1e9; m._dr_diag_sentinel('visibility'); };

    // 1.1 基线登记：首次扫描记录长度，不报警
    const m = make_mgr([9, 0, 4]);
    scan(m);
    eq('1.1 基线登记（页1=9）', m._diag_last_lens.get(0), 9);
    eq('1.1b 首扫无报警', m._dumps.length, 0);

    // 1.2 旧行为复现：清空后不 resync → 下一次扫描误报（这正是真机签名）
    m.page_manager.pages_list[0].stroke_history.length = 0;
    scan(m);
    eq('1.2 无 resync 时误报复现（9->0）', m._dumps.length, 1);
    ok('1.2b 误报文案含收缩签名', /笔画数异常收缩 9->0/.test(m._dumps[0]), m._dumps[0]);

    // 1.3 修复契约：设计性清零后 resync → 不再误报
    const m2 = make_mgr([9, 0, 4]);
    scan(m2);
    m2.page_manager.pages_list[0].stroke_history.length = 0;   // 模拟 undo/clear/旋转
    m2._diag_resync_lens();                                     // 修复：解除抑制即重对齐
    scan(m2);
    eq('1.3 resync 后设计性清零不再误报', m2._dumps.length, 0);
    eq('1.3b 基线已重对齐为 0', m2._diag_last_lens.get(0), 0);

    // 1.4 哨兵没有被修哑：resync 之后的真·意外收缩仍然报警
    m2.page_manager.pages_list[2].stroke_history.length = 1;    // 4 -> 1（非预期）
    scan(m2);
    eq('1.4 真·意外收缩仍然报警', m2._dumps.length, 1);
    ok('1.4b 报警指向正确页', /第3页/.test(m2._dumps[0]), m2._dumps[0]);

    // 1.5 抑制窗口语义不变：suppress=true 时收缩不报警（即使未 resync）
    const m3 = make_mgr([5]);
    scan(m3);
    m3.page_manager.pages_list[0].stroke_history.length = 0;
    m3._diag_suppress = true;
    scan(m3);
    eq('1.5 抑制期收缩不报警', m3._dumps.length, 0);
    m3._diag_suppress = false;
    scan(m3);
    eq('1.5b 抑制期扫描也更新基线（解除后不误报）', m3._dumps.length, 0);

    // 1.6 resync 的容错：无基线 Map / 无 pages_list 都不炸
    const m4 = make_mgr([1]);
    m4._diag_last_lens = null;
    let threw = false;
    try { m4._diag_resync_lens(); } catch (_) { threw = true; }
    ok('1.6 无基线 Map 时 resync 静默', !threw);
    const m5 = make_mgr([1]);
    m5.page_manager = {};
    threw = false;
    try { m5._diag_resync_lens(); } catch (_) { threw = true; }
    ok('1.6b 无 pages_list 时 resync 静默', !threw);
}

console.log('\n=== 2. 设计性清零路径的接线（源码扫描） ===');
{
    const AN = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/annotations.js'), 'utf8');
    const NAV = fs.readFileSync(path.join(ROOT, 'src/modules/pdf/reader/navigation.js'), 'utf8');

    // 2.1 undo/redo/clear：三个 finally 块都在解除抑制后 resync
    const finally_resync = AN.split('this._diag_suppress = false;\n            // 解除抑制的同时重对齐哨兵基线').length - 1
        + AN.split('this._diag_suppress = false;\n            this._diag_resync_lens();').length - 1;
    ok('2.1 undo/redo/clear 的 finally 都重对齐（≥3 处）', finally_resync >= 3, 'count=' + finally_resync);

    // 2.2 恢复路径：成功与 catch 都 resync
    ok('2.2 缓存恢复成功路径 resync',
        /this\._diag_suppress = false;\n            \/\/ 恢复整体替换了 stroke_history/.test(AN));
    ok('2.2b 缓存恢复 catch 路径 resync',
        /this\._diag_suppress = false;\n            this\._diag_resync_lens\(\);   \/\/ 部分恢复/.test(AN));

    // 2.3 旋转清空：resync + 'rotate-clear' 日志事件（哨兵误报的另一个源头）
    ok('2.3 旋转清空重对齐基线', /this\._diag_resync_lens\(\);\n        this\._dr_diag\('rotate-clear'/.test(NAV));
    ok('2.3b 旋转清空记日志事件', /this\._dr_diag\('rotate-clear', \{ deg: next/.test(NAV));

    // 2.4 resync 语义锚：只更新基线，不碰 stroke_history（诊断不得有副作用）
    const body = /_diag_resync_lens\(\) \{([\s\S]*?)\n    \}/.exec(AN)?.[1] || '';
    ok('2.4 resync 不修改笔迹数据', body.length > 0 && !/stroke_history\s*=|stroke_history\.length\s*=|\.splice\(/.test(body));

    // 2.5 拼接源码仍可解析（新方法进入全量拼接）
    let threw = false;
    try { new Function(read_loadable_reader_source(ROOT)); } catch (e) { threw = true; }
    ok('2.5 拼接源码可解析', !threw);
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) {
    console.log('失败断言:\n  ' + failures.join('\n  '));
    process.exit(1);
}