/**
 * pdf-canvas-elastic-cap.mjs — PDF 画布全局名额弹性上限的执行型守卫（2027-01-01 用户口径）。
 *
 * 用户要求：允许在特别需要渲染时暂时把画布数拉到 32，正常时候仍然限制在 20。
 *
 * 实现：cache.js `_dr_pdf_canvas_max()` 常态返回主线程分区 16（全局 20 = 16+4）；
 * 常态名额已满且存在**未满足的渲染需求**（显示宿主 has_demand，或侧边栏缩略图
 * 队列非空）时暂时扩到 burst 28（全局 32）；需求消失后回到常态，由既有回收
 * （make_room 归还池 → 页画布回收）收敛。
 *
 * 本守卫证明：
 *  1. 空闲/常态：名额恒为 base，超出 base 的 live 一律 can_create=false（收紧）；
 *  2. 有渲染需求：名额弹性扩到 burst，base..burst 区间放行；
 *  3. burst 顶满后仍拒绝（32 是硬顶，不是放开）；
 *  4. 需求消失：立即收回常态，reserve_slot 走 make_room 归还池画布后放行（收敛）；
 *  5. 预算缺省时 burst 默认 28（PDF_CANVAS_MAIN_MAX_COUNT_BURST），burst ≤ base
 *     的异常配置自动失效（回退 base）。
 *
 * 用法：node tests/pdf-canvas-elastic-cap.mjs
 */
import { install_cache } from '../src/modules/pdf/reader/cache.js';
import { PDF_CANVAS_MAIN_MAX_COUNT, PDF_CANVAS_MAIN_MAX_COUNT_BURST } from '../src/modules/pdf/reader/constants.js';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));

const mk_canvas = (w = 10, h = 10) => { const c = { width: w, height: h }; return c; };

/** 构造一个挂好 cache 混入的最小 reader 实例（live_count 只依赖这些可选字段）。 */
function make_reader({ base = 2, burst = 4, host_demand = false, thumb_queue = 0 } = {}) {
    class Reader {}
    install_cache(Reader);
    const r = new Reader();
    r._pdf_canvas_main_max = base;
    r._pdf_canvas_main_max_burst = burst;
    r._render_host = { has_demand: () => host_demand };
    r._sidebar_thumb_queue = Array.from({ length: thumb_queue }, () => ({ img: null }));
    r._canvas_pool = [];
    return r;
}

console.log('=== 1. 默认预算（真实口径 base=16 / burst=28） ===');
{
    const r = make_reader();
    delete r._pdf_canvas_main_max;          // 模拟字段缺省：回落常量
    delete r._pdf_canvas_main_max_burst;
    eq('1.1 未设置预算字段时 base 取常量', r._dr_pdf_canvas_max(), PDF_CANVAS_MAIN_MAX_COUNT);
    eq('1.2 burst 缺省取常量（28 = 全局 32 - worker 4）',
        PDF_CANVAS_MAIN_MAX_COUNT_BURST, 28);
    ok('1.3 空闲（live=0 < base）恒为常态名额', r._dr_pdf_canvas_can_create());
}

console.log('\n=== 2. 弹性三态（base=2 / burst=4 缩比模型） ===');
{
    // live 计数来自 _canvas_pool（有 backing store 的画布）。
    const demand = { on: false };
    const r = make_reader({ base: 2, burst: 4 });
    r._render_host = { has_demand: () => demand.on };

    r._canvas_pool.push(mk_canvas(), mk_canvas());   // live = 2 = base（常态满）
    eq('2.1 常态满且无需求：名额收回 base，can_create=false',
        r._dr_pdf_canvas_max() + '/' + r._dr_pdf_canvas_can_create(), '2/false');

    demand.on = true;                                 // 渲染需求出现
    eq('2.2 有需求：名额弹性扩到 burst', r._dr_pdf_canvas_max(), 4);
    ok('2.2b base..burst 区间放行', r._dr_pdf_canvas_can_create());

    r._canvas_pool.push(mk_canvas(), mk_canvas());   // live = 4 = burst（弹性顶满）
    eq('2.3 burst 顶满后仍拒绝（32 是硬顶）',
        r._dr_pdf_canvas_max() + '/' + r._dr_pdf_canvas_can_create(), '4/false');

    demand.on = false;                                // 需求消失 → 收回常态
    eq('2.4 需求消失立即收回常态', r._dr_pdf_canvas_max() + '/' + r._dr_pdf_canvas_can_create(), '2/false');
}

console.log('\n=== 3. 收敛路径：reserve_slot 在收回常态后走 make_room 归还池画布 ===');
{
    const demand = { on: false };
    const r = make_reader({ base: 2, burst: 4 });
    r._render_host = { has_demand: () => demand.on };
    r._canvas_pool.push(mk_canvas(), mk_canvas(), mk_canvas());   // live = 3 > base

    demand.on = true;
    ok('3.1 弹性期 reserve_slot 直接放行', r._dr_pdf_canvas_reserve_slot() === true);

    demand.on = false;
    // 收回常态后：make_room 先归还 1 块池画布（3→2=base），reserve_slot 成功。
    const released_before = r._canvas_pool.length;
    ok('3.2 收回常态后 reserve_slot 经 make_room 归还池画布后放行',
        r._dr_pdf_canvas_reserve_slot() === true && r._canvas_pool.length < released_before,
        'pool=' + r._canvas_pool.length);
}

console.log('\n=== 4. 异常配置防护 ===');
{
    // burst ≤ base 的预算（误配）：弹性自动失效，恒为 base。
    const r = make_reader({ base: 4, burst: 4 });
    r._render_host = { has_demand: () => true };
    r._canvas_pool.push(mk_canvas(), mk_canvas(), mk_canvas(), mk_canvas());  // live = 4 = base
    eq('4.1 burst ≤ base 时弹性失效（恒为 base）',
        r._dr_pdf_canvas_max() + '/' + r._dr_pdf_canvas_can_create(), '4/false');

    // 侧边栏缩略图队列非空也算渲染需求（宿主无 has_demand 时的兜底信号）。
    const r2 = make_reader({ base: 2, burst: 4, thumb_queue: 3 });
    r2._render_host = null;
    r2._canvas_pool.push(mk_canvas(), mk_canvas());
    eq('4.2 侧边栏缩略图等待触发弹性', r2._dr_pdf_canvas_max(), 4);
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) {
    console.log('失败断言:\n  ' + failures.join('\n  '));
    process.exit(1);
}
