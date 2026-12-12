/**
 * pdf-password.mjs —— 加密 PDF 密码逻辑的执行型守卫
 *
 * 用法：node tests/pdf-password.mjs
 * 把真实 open_doc_with_password 配 mock get_document / show_dialog 跑，
 * 验证：未加密不弹框、加密问一次、输错重试、取消、次数用尽、会话缓存复用。
 */
import {
    is_password_error,
    create_password_cache,
    open_doc_with_password,
} from '../src/modules/pdf/pdf-password.js';

let pass = 0, fail = 0;
function eq(label, got, want) {
    const ok = Object.is(got, want);
    if (ok) pass++; else fail++;
    console.log((ok ? 'PASS  ' : 'FAIL  ') + label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function ok(label, got) { eq(label, !!got, true); }
const needs = () => { const e = new Error('needs'); e.name = 'PasswordException'; e.code = 1; return e; };
const wrong = () => { const e = new Error('wrong'); e.name = 'PasswordException'; e.code = 2; return e; };

/* ── 1. 异常判定 ── */
console.log('--- 异常判定 ---');
ok('PasswordException by name', is_password_error(needs()));
ok('code 1', is_password_error({ code: 1 }));
ok('code 2', is_password_error({ code: 2 }));
ok('普通异常不算', !is_password_error(new Error('network')));
ok('null 不算', !is_password_error(null));

/* ── 2. 未加密文档不弹框 ── */
console.log('--- 未加密不弹框 ---');
{
    let dialogs = 0;
    const r = await open_doc_with_password({
        file_path: 'a.pdf',
        make_params: (pwd) => ({ password: pwd, n: 1 }),
        get_document: async (p) => ({ ok: true, pwd: p.password }),
        show_dialog: async () => { dialogs++; return 'x'; },
    });
    ok('拿到文档', !!r.doc);
    eq('没弹密码框', dialogs, 0);
    eq('首次传空密码（不弹框）', r.doc.pwd, '');
    ok('没取消', !r.cancelled);
}

/* ── 3. 加密：问一次，缓存复用 ── */
console.log('--- 加密问一次 / 缓存复用 ---');
{
    const cache = create_password_cache();
    let dialogs = 0;
    let calls = 0;
    const opts = {
        file_path: 'b.pdf',
        cache,
        make_params: (pwd) => ({ password: pwd }),
        get_document: async (p) => {
            calls++;
            if (p.password !== 'secret') throw needs();
            return { ok: true };
        },
        show_dialog: async () => { dialogs++; return 'secret'; },
    };
    const r1 = await open_doc_with_password(opts);
    ok('第一次解开', !!r1.doc);
    eq('弹了一次', dialogs, 1);
    ok('缓存里有密码', cache.has('b.pdf'));
    const r2 = await open_doc_with_password(opts);
    ok('第二次静默复用缓存', !!r2.doc);
    eq('没有再弹', dialogs, 1);
}

/* ── 4. 输错重试，最终成功 ── */
console.log('--- 输错重试 ---');
{
    let dialogs = 0;
    const answers = ['bad', 'good'];
    const r = await open_doc_with_password({
        file_path: 'c.pdf',
        make_params: (pwd) => ({ password: pwd }),
        get_document: async (p) => {
            if (p.password !== 'good') throw wrong();
            return { ok: true };
        },
        show_dialog: async (info) => {
            dialogs++;
            eq('第一次问时 incorrect=false', info.incorrect, dialogs === 1 ? false : true);
            return answers[dialogs - 1];
        },
    });
    ok('重试后解开', !!r.doc);
    eq('弹了两次', dialogs, 2);
}

/* ── 5. 用户取消 ── */
console.log('--- 取消 ---');
{
    let dialogs = 0;
    let r = null;
    let threw = null;
    try {
        r = await open_doc_with_password({
            file_path: 'd.pdf',
            make_params: (pwd) => ({ password: pwd }),
            get_document: async () => { throw needs(); },
            // 变异把取消分支删掉时会无限重试；第三次直接抛哨兵，让守卫能变红而不是挂死
            show_dialog: async () => {
                dialogs++;
                if (dialogs > 3) throw new Error('cancel branch missing');
                return null;
            },
        });
    } catch (e) { threw = e; }
    if (threw) {
        ok('取消标记', false);
    } else {
        ok('取消标记', r.cancelled);
        ok('没文档', !r.doc);
        eq('弹了一次', dialogs, 1);
    }
}

/* ── 6. 没有次数上限：连错很多次仍然能解开 ── */
console.log('--- 无次数上限 ---');
{
    let dialogs = 0;
    const r = await open_doc_with_password({
        file_path: 'e.pdf',
        make_params: (pwd) => ({ password: pwd }),
        get_document: async (p) => {
            if (p.password !== 'right') throw wrong();
            return { ok: true };
        },
        show_dialog: async () => {
            dialogs++;
            return dialogs >= 10 ? 'right' : 'bad';
        },
    });
    ok('连错 9 次后解开', !!r.doc);
    eq('问了 10 次', dialogs, 10);
    ok('没有 exceeded 字段', !('exceeded' in r));
}

/* ── 7. 普通异常向上抛 ── */
console.log('--- 普通异常不吞 ---');
{
    let thrown = false;
    try {
        await open_doc_with_password({
            file_path: 'f.pdf',
            make_params: (pwd) => ({ password: pwd }),
            get_document: async () => { throw new Error('boom'); },
            show_dialog: async () => 'x',
        });
    } catch (e) { thrown = e.message === 'boom'; }
    ok('普通异常抛出', thrown);
}

/* ── 8. 每次 make_params 都独立调用（字节路径 slice 的关键） ── */
console.log('--- make_params 每次都重算 ---');
{
    let made = 0;
    const r = await open_doc_with_password({
        file_path: 'g.pdf',
        make_params: (pwd) => { made++; return { password: pwd }; },
        get_document: async (p) => {
            if (p.password !== 'ok') throw needs();
            return { ok: true };
        },
        show_dialog: async () => 'ok',
    });
    ok('解开', !!r.doc);
    eq('两次构造参数（首次空 + 重试）', made, 2);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exit(1);
