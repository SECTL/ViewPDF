/**
 * history-generation.mjs —— 切源/切页时在途命令不得回填新栈的执行型守卫
 *
 * 用法：node tests/history-generation.mjs
 *
 * 真跑 src/modules/history.js：
 *  - 命令 A 正在 await 时，命令 B 进入队列；
 *  - 此时 history_delete_all()/history_reset_executing() 被外部调用（切源/切页）；
 *  - A 完成后，B 必须只结算 Promise、不写进新的 undo 栈，
 *    否则 undo 栈里会躺着一条画布上不存在的笔画，且调用方的 await 不能挂起。
 */
import {
    history_init_manager,
    history_execute_command,
    history_delete_all,
    history_reset_executing,
    history_fetch_undo_stack,
} from '../src/modules/history.js';

let pass = 0, fail = 0;
const eq = (label, got, want) => {
    const a = JSON.stringify(got), b = JSON.stringify(want);
    if (a === b) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + '  got=' + a + ' want=' + b); }
};
const ok = (label, cond) => eq(label, !!cond, true);

/** 绝不裸 await：永不 settle 的 Promise 会让 Node 退出 0，断言被静默跳过。 */
function settle(p, ms = 1000) {
    return Promise.race([
        p.then(() => true, () => true),
        new Promise(r => setTimeout(() => r(false), ms)),
    ]);
}

class SlowCommand {
    constructor(gate) { this.gate = gate; this.executed = false; this.type = 'slow'; }
    async execute() { await this.gate; this.executed = true; }
    async undo() {}
}

/* ── 1. 正常排队：两条命令都进栈 ── */
{
    history_init_manager({});
    let release;
    const gate = new Promise(r => { release = r; });
    const a = new SlowCommand(gate), b = new SlowCommand(Promise.resolve());
    const pa = history_execute_command(a);
    const pb = history_execute_command(b);
    release();
    ok('正常排队：A 的 await 结算', await settle(pa));
    ok('正常排队：B 的 await 结算', await settle(pb));
    eq('正常排队：undo 栈有两条', history_fetch_undo_stack().length, 2);
}

/* ── 2. delete_all 后：排队命令不回填，但 Promise 仍结算 ── */
{
    history_init_manager({});
    let release;
    const gate = new Promise(r => { release = r; });
    const a = new SlowCommand(gate), b = new SlowCommand(Promise.resolve());
    const pa = history_execute_command(a);
    const pb = history_execute_command(b);
    history_delete_all();
    release();
    ok('切源后 A 仍结算', await settle(pa));
    ok('切源后 B 不挂起', await settle(pb));
    eq('切源后 undo 栈为空', history_fetch_undo_stack().length, 0);
    ok('B 未执行', b.executed === false);
}

/* ── 3. reset_executing（小黑板切页）同样作废旧页命令 ── */
{
    history_init_manager({});
    let release;
    const gate = new Promise(r => { release = r; });
    const a = new SlowCommand(gate), b = new SlowCommand(Promise.resolve());
    const pa = history_execute_command(a);
    const pb = history_execute_command(b);
    history_reset_executing();
    release();
    ok('切页后 A 仍结算', await settle(pa));
    ok('切页后 B 不挂起', await settle(pb));
    eq('切页后 undo 栈为空', history_fetch_undo_stack().length, 0);
}

/* ── 4. 命令自身抛错时，队列下一条仍被结算 ── */
{
    history_init_manager({});
    let release;
    const gate = new Promise(r => { release = r; });
    class Bad extends SlowCommand { async execute() { await this.gate; throw new Error('boom'); } }
    const a = new Bad(gate), b = new SlowCommand(Promise.resolve());
    const pa = history_execute_command(a);
    const pb = history_execute_command(b);
    release();
    ok('抛错命令的 await 结算（不挂起）', await settle(pa));
    ok('后一条仍执行并结算', await settle(pb));
    eq('只有后一条进栈', history_fetch_undo_stack().length, 1);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
