/**
 * reload-backoff.mjs — 文档重载退避的执行型守卫（2026-12 卡死事故 F2）。
 *
 * 事故形态：持久性渲染失败（GPU 表面死亡/账本饿死）下，「连败≥4 → 立即整份
 * 重载 → 重载后可见页仍失败 → 连败再爬升 → 再重载」形成秒级紧环；每轮都是
 * 完整的 PDF 销毁重导入 + 全屏强刷，8GB 机器数分钟内主线程与内存双饱和卡死。
 *
 * 修复语义（用户明确要求：**重载不限次数、只限节奏**）：
 *  - 首次重载立即；失败依旧则 4s→8s→…→120s 封顶逐次推迟；
 *  - 任何一次渲染成功（_note_render_success）立即清零退避——下次异常仍立即重载；
 *  - 退避时刻在**发起时**登记：重载失败（main_ensure_folder_doc 返回假）的
 *    提前返回路径同样受门约束，杜绝「失败→立刻再试」；
 *  - 尝试次数无界：退避到期后永远可以再试（自愈能力保留）。
 *
 * 实现方式：从拼接源码切片 _note_render_success / _handle_render_failure /
 * _reload_active_doc 三个方法，配假时钟与最小沙箱执行（extract_reader_method
 * 约定：方法 4 空格缩进、名字全仓唯一）。
 *
 * 用法：node tests/reload-backoff.mjs
 */
import { extract_reader_method } from './_reader-source.mjs';

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) =>
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
const tick = () => new Promise((r) => setTimeout(r, 0));

const NOTE_SUCCESS = extract_reader_method('_note_render_success');
const HANDLE_FAILURE = extract_reader_method('_handle_render_failure');
const RELOAD_DOC = extract_reader_method('_reload_active_doc');

function make_sandbox(opts = {}) {
    const state = {
        now: 1000,
        reloads: [],          // 每次真正执行的文档重载
        renders: [],          // _render_pdf_page_direct 调用记录
        toasts: [],
        ensure_ok: opts.ensure_ok !== false,   // main_ensure_folder_doc 的返回
        pdf_doc_destroyed: 0,
    };
    const windowMock = {
        i18n: { format_translate: (key) => key },
        main_ensure_folder_doc: async (folder) => {
            state.reloads.push(state.now);
            return state.ensure_ok;
        },
    };
    const performanceMock = { now: () => state.now };
    // state 必须作为参数传入：new Function 的函数体运行在全局作用域，
    // 不捕获 make_sandbox 的局部变量。
    const sandbox = new Function('window', 'performance', 'state', `return {
        _doc_reload_last_at: 0,
        _doc_reload_backoff_ms: 0,
        _render_fail_streak: 0,
        _reloading_doc: false,
        is_open: true,
        active_page_index: -1,
        page_manager: { pages_list: [{ _render_retry_count: 0, page_element: {} }] },
        _render_host: { close_document() {} },
        _get_active_folder: () => ({ reloadPath: 'doc.pdf', pdfDoc: { destroy: async () => { state.pdf_doc_destroyed++; } } }),
        _bitmap_cache_clear() {},
        _check_page_visibility() {},
        _render_pdf_page_direct: (i, force) => { state.renders.push({ i, force, now: state.now }); },
        _show_reader_toast: (msg) => { state.toasts.push({ msg, now: state.now }); },
        ${NOTE_SUCCESS},
        ${HANDLE_FAILURE},
        ${RELOAD_DOC}
    };`)(windowMock, performanceMock, state);
    return { sandbox, state };
}

console.log('=== 1. 触发链与首次退避 ===');
{
    const { sandbox: r, state } = make_sandbox();
    // 连败爬升：第 4 次失败触发重载（经 _handle_render_failure 的 streak 分支；
    // _render_retry_count 预置为 2 跳过页级重试的 setTimeout，直达全局分支）
    const pd = r.page_manager.pages_list[0];
    r._render_fail_streak = 3;
    pd._render_retry_count = 2;
    r._handle_render_failure(0);
    // _handle_render_failure 对 _reload_active_doc 是 fire-and-forget：
    // 轮询等它落地（重载链上有两个 await），而不是赌固定 tick 数。
    for (let i = 0; i < 50 && state.reloads.length === 0; i++) await tick();
    eq('1.1 连败≥4 触发文档重载', state.reloads.length, 1);
    eq('1.2 首次重载立即执行（无退避等待）', state.reloads[0], 1000);
    eq('1.3 重载成功后连败清零', r._render_fail_streak, 0);
    eq('1.4 退避已记录：首次 4s', r._doc_reload_backoff_ms, 4000);
    ok('1.5 退避时刻在发起时登记', r._doc_reload_last_at === 1000);
    eq('1.6 重载确实销毁并重建了 pdfDoc', state.pdf_doc_destroyed, 1);
}

console.log('\n=== 2. 退避门：限节奏、不限次数 ===');
{
    const { sandbox: r, state } = make_sandbox();
    // 第一次重载
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('2.1 首次重载执行', state.reloads.length, 1);
    // 窗口内第二次触发：被挡
    state.now += 1000;
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('2.2 退避窗口内不再重载（1s < 4s）', state.reloads.length, 1);
    // 窗口到期：可以再来，退避翻倍
    state.now += 3000;   // 累计 4s
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('2.3 退避到期后再次重载（次数无界）', state.reloads.length, 2);
    eq('2.4 退避指数翻倍：4s → 8s', r._doc_reload_backoff_ms, 8000);
    // 继续推高并验证封顶
    let guard = 0;
    while (r._doc_reload_backoff_ms < 120000 && guard++ < 20) {
        state.now += r._doc_reload_backoff_ms + 1;
        r._render_fail_streak = 4;
        await r._reload_active_doc();
    }
    eq('2.5 退避封顶 120s', r._doc_reload_backoff_ms, 120000);
    ok('2.5b 封顶前每次到期都真的重载了（state.reloads=' + state.reloads.length + ' ≥ 5）',
        state.reloads.length >= 5);
}

console.log('\n=== 3. 渲染成功复位退避 ===');
{
    const { sandbox: r, state } = make_sandbox();
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('3.1 前置：退避已建立', r._doc_reload_backoff_ms, 4000);
    r._note_render_success();
    eq('3.2 渲染成功清零退避', r._doc_reload_backoff_ms, 0);
    eq('3.2b 渲染成功清零时刻', r._doc_reload_last_at, 0);
    // 清零后立即又能重载（不等任何窗口）
    state.now += 10;
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('3.3 复位后下次异常仍立即重载', state.reloads.length, 2);
    eq('3.4 复位后重新从 4s 起步', r._doc_reload_backoff_ms, 4000);
}

console.log('\n=== 4. 重载失败路径：不漏计数、不紧环 ===');
{
    const { sandbox: r, state } = make_sandbox({ ensure_ok: false });
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('4.1 重载尝试已执行（main_ensure_folder_doc 返回假）', state.reloads.length, 1);
    eq('4.2 失败路径连败不被误清零（继续保留触发语义）', r._render_fail_streak, 4);
    ok('4.3 失败路径同样登记退避时刻（提前返回不受门豁免）',
        r._doc_reload_last_at === 1000 && r._doc_reload_backoff_ms === 4000);
    // 窗口内再触发：被挡（旧实现在这里就是紧环）
    state.now += 500;
    r._render_fail_streak = 5;
    await r._reload_active_doc();
    eq('4.4 失败后退避窗口内不再重试', state.reloads.length, 1);
    // 窗口到期：仍然可以重试（自愈次数无界）
    state.now += 3500;
    r._render_fail_streak = 5;
    await r._reload_active_doc();
    eq('4.5 退避到期后继续重试（不限次数）', state.reloads.length, 2);
    eq('4.6 重试后退避翻倍', r._doc_reload_backoff_ms, 8000);
}

console.log('\n=== 5. 无 reloadPath：提示并清零（不进入退避环） ===');
{
    const { sandbox: r, state } = make_sandbox();
    r._get_active_folder = () => ({ pdfDoc: null });
    r._render_fail_streak = 4;
    await r._reload_active_doc();
    eq('5.1 无 reloadPath 不重载', state.reloads.length, 0);
    eq('5.2 无 reloadPath 清零连败并提示', r._render_fail_streak, 0);
    ok('5.3 给出了恢复失败提示', state.toasts.some((t) => t.msg === 'reader.recoverFailed'));
    eq('5.4 未建立退避（该路径不消耗重载机会）', r._doc_reload_backoff_ms, 0);
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (failures.length) {
    console.log('失败断言:\n  ' + failures.join('\n  '));
    process.exit(1);
}