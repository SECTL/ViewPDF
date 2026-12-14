/**
 * open-stress.mjs —— 打开链路的极端场景压力测试（执行型）
 *
 * 从真实源码切出方法体，配 mock 在高次数/并发/失败注入下执行：
 *   1. 批注缓存 id 在 200 次「后台 md5 回填」前后保持恒定（多标签/反复开关不漂移）
 *   2. 来源获取 200 次并发：URL 有效 / URL 非法 / IPC 抛错 三条分支都稳定
 *   3. transitionend 永远不触发（无动画/reduce-motion/事件丢失）时 120ms 兜底必到，
 *      且 finish 幂等（重复 resolve 不会污染后续 open）
 *   4. 渲染线程预热失败（host import reject）时 open 不被阻断
 *
 * 用法：node tests/open-stress.mjs
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const MAIN = fs.readFileSync('src/main.js', 'utf8').replace(/\r\n/g, '\n');
const DR = read_reader_source().replace(/\r\n/g, '\n');

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};

/** 花括号配平切函数体（仓库惯用） */
function extract(src, signature) {
    const lines = src.split('\n');
    const re = new RegExp('^\\s*' + signature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    let depth = 0, start = -1, end = -1;
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到: ' + signature);
    return lines.slice(start + 1, end).join('\n');
}

/* ══════════ 1. 缓存 id 锁定的反复压力 ══════════ */
{
    const body = extract(DR, '_get_annotations_cache_id() {');
    const method = new Function('folder', 'folder_index',
        'const _self = { _get_active_folder: () => folder, folder_index, ' +
        '_get_annotations_cache_id() {' + body + '} };\n' +
        'return _self._get_annotations_cache_id();');
    const f2 = { fileMd5: null };
    const vals = [];
    for (let i = 0; i < 200; i++) {
        if (i === 50) f2.fileMd5 = 'b'.repeat(32);   // 后台 md5 在半程到达
        vals.push(method(f2, 0));
    }
    ok('200 次调用里缓存 id 恒定（md5 后台到达后也不漂移）',
        new Set(vals).size === 1 && vals[0] === 'index_0', 'got=' + [...new Set(vals)].join(','));
    ok('md5 到达后不再改写已锁定 id', f2._annotations_cache_id === 'index_0');
}

/* ══════════ 2. 来源获取的并发压力 ══════════ */
{
    const body = extract(MAIN, 'async function main_get_pdf_source(filePath) {');
    const STABLE_FP = 'e'.repeat(32);
    const calls = { stream: 0, hash: 0, bytes: 0, fp: 0 };
    const core = {
        invoke: async (cmd, args) => {
            if (cmd === 'file_stream_start') {
                calls.stream++;
                // Rust 侧返回的是 { url, size }（前端要 size 才能算 rangeChunkSize）
                if (String(args.path).includes('invalid')) return { url: 'ftp://bad', size: 10 };
                if (String(args.path).includes('throw')) throw new Error('ipc boom');
                return { url: 'http://127.0.0.1:34567/' + 'x'.repeat(36) + '/document.pdf', size: 4096 };
            }
            if (cmd === 'file_hash_compute') { calls.hash++; return 'c'.repeat(32); }
            if (cmd === 'file_fingerprint') {
                calls.fp++;
                // 可注入的失败路径：fperr → 命令抛错；fpbogus → 返回非法摘要。
                // 正常路径返回稳定假指纹（与 md5 命令一样 32 位十六进制）。
                if (String(args.path).includes('fperr')) throw new Error('fp boom');
                if (String(args.path).includes('fpbogus')) return { algo: 'md5-sampled-v1', size: 4096, hex: 'not-a-fingerprint' };
                return { algo: 'md5-sampled-v1', size: 4096, hex: STABLE_FP };
            }
            throw new Error('unexpected cmd ' + cmd);
        },
    };
    const mockBytes = { bytes: new Uint8Array([1, 2, 3]), md5: 'd'.repeat(32) };
    // pdfjs_range_chunk 是 main.js 的模块级函数，new Function 的作用域里没有，
    // 必须像 main_load_pdf_bytes 一样注入（否则 URL 分支一进就 ReferenceError，
    // 全量回退字节路径，被测的根本不是想测的那条）。
    const chunkHelper = new Function('PDFJS_RANGE_CHUNK',
        'return ' + MAIN.match(/function pdfjs_range_chunk\(size\) \{[\s\S]*?\n\}/)[0] + ';')
        (4 * 1024 * 1024);
    const fn = new Function('window', 'main_load_pdf_bytes', 'main_valid_fingerprint', 'pdfjs_range_chunk',
        'return async function (filePath) {' + body + '};')
        ({ __TAURI__: { core } }, async () => { calls.bytes++; return mockBytes; },
            (v) => (v && /^[0-9a-f]{32}$/.test(v.hex || '') ? v.hex : null), chunkHelper);

    const tasks = [];
    for (let i = 0; i < 200; i++) {
        const p = i % 3 === 0 ? 'invalid.pdf' : (i % 3 === 1 ? 'throw.pdf' : 'ok.pdf');
        tasks.push(fn(p).then(r => ({ p, r })));
    }
    const results = await Promise.all(tasks);
    ok('200 次并发来源获取全部 settle', results.length === 200);
    ok('合法路径优先 URL 并带后台 hashPromise',
        results.filter(x => x.p === 'ok.pdf').every(x => x.r.url && x.r.hashPromise));
    ok('非法 URL / IPC 抛错都回退字节路径',
        results.filter(x => x.p !== 'ok.pdf').every(x => !x.r.url && x.r.data === mockBytes.bytes));
    const hashes = await Promise.all(results.filter(x => x.r.hashPromise).map(x => x.r.hashPromise));
    ok('所有后台哈希 promise 都 settle 且值合法',
        hashes.length > 0 && hashes.every(h => typeof h === 'string' && /^[0-9a-f]{32}$/.test(h)));
    const fps = await Promise.all(results.filter(x => x.p === 'ok.pdf').map(x => x.r.fingerprintPromise));
    ok('合法路径拿到归一化后的采样指纹（hex 字符串，不是原始对象）',
        fps.length === hashes.length && fps.length > 0 && fps.every(h => h === STABLE_FP),
        JSON.stringify(fps.slice(0, 2)));
    ok('压力量级符合预期（stream 200 / hash ~67 / bytes ~133 / fp 200）',
        calls.stream === 200 && calls.hash === hashes.length && calls.bytes === 200 - hashes.length
        && calls.fp === 200,
        JSON.stringify(calls));

    // 失败注入：指纹命令抛错 / 返回非法值时，source 仍可用，fingerprintPromise
    // 解析为 null（调用方退回路径 id），绝不阻断打开。
    const srcErr = await fn('fperr.pdf');
    ok('指纹命令抛错 → fingerprintPromise 解析为 null 且 URL 仍可用',
        !!(await srcErr.fingerprintPromise) === false && !!srcErr.url);
    const srcBogus = await fn('fpbogus.pdf');
    ok('指纹命令返回非法摘要 → 同样被过滤为 null',
        !!(await srcBogus.fingerprintPromise) === false);
}

/* ══════════ 3. panelSettle：连续两帧宽度定宽 + 极端场面兜底 ══════════
 * S3：transform 不改变布局宽度，定值 120ms 兜底只是把「已稳定的事实」再等一遍。
 * 现在是 rAF 探针：连续两帧 clientWidth 相同即 resolve（≈1 帧），
 * 只有宽度真的永远读不到（面板隐藏/布局冻结）才落到 900ms 上限。 */
{
    const body = extract(DR, '_wait_panel_settled(panel) {');

    // 可控的伪时钟：rAF 回调排队，手动逐帧推进；setTimeout 只记录不自动触发
    // clearTimeout 故意不清 cb：要反复触发它验证 finish 幂等
    function makeEnv(panel) {
        const rafQ = [];
        let tCb = null, tMs = null;
        const self = {
            _panel_settle_finish: null,
            _panel_settle_timer: null,
            _panel_settle_raf: null,
        };
        const g = {
            setTimeout: (cb, ms) => { tCb = cb; tMs = ms; return 1; },
            clearTimeout: () => {},
            requestAnimationFrame: (cb) => { rafQ.push(cb); return rafQ.length; },
            cancelAnimationFrame: () => { rafQ.length = 0; },
        };
        const method = new Function('setTimeout', 'clearTimeout', 'requestAnimationFrame',
            'cancelAnimationFrame',
            'return function(panel) {' + body + '};'
        )(g.setTimeout, g.clearTimeout, g.requestAnimationFrame, g.cancelAnimationFrame);
        return { self, method, panel,
            // 空队列时不可抛：变异守卫要靠"提前 settle 后Assertion 失败"抓错，
            // 而不是让 step() 抛 TypeError 把整个 harness 带崩（那会变成 0 条 FAIL）。
            step: () => { const cb = rafQ.shift(); if (cb) cb(); },
            fireTimer: () => { if (tCb) tCb(); }, timerMs: () => tMs };
    }

    // (a) 宽度恒定 → 第二帧即 settle，不等 900ms 兜底
    {
        const panel = { clientWidth: 800, addEventListener() {}, removeEventListener() {} };
        const env = makeEnv(panel);
        let resolved = false;
        env.method.call(env.self, panel).then(() => { resolved = true; });
        env.step();   // 第 1 帧：记录 800
        env.step();   // 第 2 帧：仍 800 → 稳定
        await Promise.resolve();
        ok('连续两帧同宽度 → 第 2 帧即 settle（不等定值兜底）', resolved === true);
        ok('settle 后 rAF 句柄已清理', env.self._panel_settle_raf === null);
        ok('settle 后定时器句柄已清理', env.self._panel_settle_timer === null);
        ok('宽度稳定路径也注册了 900ms 兜底（防布局冻结挂死首屏）', env.timerMs() === 900);
    }

    // (b) 宽度还在变 → 不能提前 resolve（等住布局动画）
    {
        let w = 400;
        const panel = { get clientWidth() { return w; }, addEventListener() {}, removeEventListener() {} };
        const env = makeEnv(panel);
        let resolved = false;
        env.method.call(env.self, panel).then(() => { resolved = true; });
        for (let i = 0; i < 8; i++) { env.step(); w += 50; }   // 宽度一直变
        await Promise.resolve();
        ok('宽度持续变化时不提前 settle（真的在等）', resolved === false);
        w = 1000;             // 稳定下来
        env.step(); env.step();
        await Promise.resolve();
        ok('宽度稳定后立即 settle', resolved === true);
    }

    // (c) 极端场面：宽度永远读不到（clientWidth=0）→ 900ms 兜底必到，且幂等
    {
        const panel = { clientWidth: 0, addEventListener() {}, removeEventListener() {} };
        const env = makeEnv(panel);
        const p = env.method.call(env.self, panel);
        ok('存在宽度兜底上限（不是无限挂住首屏，也不是又一个大定值）', env.timerMs() === 900);
        let fired = 0;
        const settled = p.then(() => { fired++; });
        // 关键：兜底**必须真的会触发**。注册了 setTimeout 但回调是 noop 的话，
        // clientWidth=0 的场面会永久挂住首屏——那正是这条兜底存在的理由。
        env.fireTimer();
        await Promise.race([settled, new Promise(r => setTimeout(r, 50))]);
        ok('宽度读不到时 900ms 兜底真的触发并 settle', fired === 1);
        env.fireTimer(); env.fireTimer();   // 重复触发：必须幂等
        await Promise.resolve();
        ok('重复触发兜底不会二次 resolve（幂等）', fired === 1);
        ok('兜底 finish 后清理了 rAF 与定时器引用',
            env.self._panel_settle_raf === null && env.self._panel_settle_timer === null);

        const env2 = makeEnv(panel);
        const p2 = env2.method.call(env2.self, panel);
        env2.fireTimer();
        await p2;
        ok('再次 open 仍可正常 settle（无状态残留）', true);
    }
}

/* ══════════ 4. worker 预热失败不阻断 ══════════ */
{
    const DR_SRC = DR;
    ok('预热是 fire-and-forget 且带 .catch（host import reject 不抛到 open）',
        /host\.ensure_document\(folder\.pdfDoc\)\.catch\(\(\) => \{\}\);[\s\S]{0,80}?\)\.catch\(\(\) => \{\}\)/.test(DR_SRC));
    ok('ensure_document 失败也被吞掉',
        /ensure_document\(folder\.pdfDoc\)\.catch\(\(\) => \{\}\)/.test(DR_SRC));
}

/* ══════════ 5. S4 后台重载复用 folder.pdfUrl（执行型） ══════════
 * 流服务按路径常驻，首次打开的 URL 整个会话有效 —— LRU 重载复用它，
 * 不再打一次 file_stream_start。地址失效/格式不符时才回落统一入口。 */
{
    // 从 main_ensure_folder_doc 的真实源码里切出「取来源」这一段执行：
    // 既能验证复用分支不触碰 IPC，也能验证异常 URL 会回落到 main_get_pdf_source。
    const body = extract(MAIN, 'async function main_ensure_folder_doc(folder) {');
    const declAt = body.indexOf('let pdfSource = null;');
    const from = body.indexOf('// S4：URL 路径的后台重载');
    // 密码重试的 try/catch 在 getDocument 之前，截取必须停在它之前，
    // 否则切出来的片段带着未闭合的 try 块，new Function 直接 SyntaxError。
    const to = body.indexOf('let doc;');
    ok('S4 源码段定位成功（切出的正是取来源分支）',
        declAt >= 0 && from >= 0 && to > declAt
        && /folder\.pdfUrl/.test(body.slice(from, to))
        && /main_get_pdf_source/.test(body.slice(from, to)));
    // 从声明之后开始切（避免与 new Function 里自己声明的 pdfSource 重名），
    // 并去掉 `await`：这段在测试里同步执行（main_get_pdf_source 是同步 mock），
    // 这样 (a)/(d) 的「0 次调用」断言不会被 await 的微任务时序掩盖。
    const srcAcquire = body.slice(declAt + 'let pdfSource = null;'.length, to)
        .replace('await main_get_pdf_source(', 'main_get_pdf_source(');

    let sourceCalls = 0;
    const fakeSource = { url: 'http://127.0.0.1:9/x/document.pdf' };
    // 复用分支会算 chunkSize 一起交给 worker，必须把真实 helper 注入进来，
    // 否则这段一进就 ReferenceError，后面所有分支断言都跑不到。
    // chunkHelper 是第 2 段的块级 const，这里重新从同一份源码取一次。
    const chunkForStress = new Function('PDFJS_RANGE_CHUNK',
        'return ' + MAIN.match(/function pdfjs_range_chunk\(size\) \{[\s\S]*?\n\}/)[0] + ';')
        (4 * 1024 * 1024);
    const runAcquire = new Function('main_get_pdf_source', 'pdfjs_range_chunk',
        'return function(folder) {\nlet pdfSource = null;\n' + srcAcquire + '\nreturn pdfSource;\n};'
    )(() => { sourceCalls++; return fakeSource; }, chunkForStress);

    // (a) 有效 URL → 零 IPC，直接复用
    const fA = { pdfUrl: 'http://127.0.0.1:57258/tok/document.pdf', reloadPath: 'D:/a.pdf',
        _pdfSize: 40 * 1024 * 1024 };
    const srcA = runAcquire(fA);
    ok('有效 folder.pdfUrl 直接复用（0 次 file_stream_start）',
        srcA && srcA.url === fA.pdfUrl && sourceCalls === 0);
    ok('复用分支带上 chunkSize（worker 不退回 64KB 兜底）',
        srcA?.chunkSize === chunkForStress(fA._pdfSize));

    // (b) URL 字段缺失 → 回落统一入口
    const fB = { pdfUrl: null, reloadPath: 'D:/b.pdf' };
    const srcB = runAcquire(fB);
    ok('无 pdfUrl 时回落 main_get_pdf_source', sourceCalls === 1 && srcB.url.includes('127.0.0.1'));

    // (c) URL 格式不合法（不是 loopback）→ 不能拿来用，必须回落
    const fC = { pdfUrl: 'http://evil.example.com/x/document.pdf', reloadPath: 'D:/c.pdf' };
    const srcC = runAcquire(fC);
    ok('非 loopback 的 pdfUrl 被拒并回落（不把外部地址交给 pdf.js）',
        sourceCalls === 2 && srcC.url.includes('127.0.0.1'));

    // (d) 反复重载（LRU 模拟）：100 次全部复用同一个地址，零 IPC
    sourceCalls = 0;
    const fD = { pdfUrl: 'http://127.0.0.1:12345/tok/document.pdf', reloadPath: 'D:/d.pdf' };
    let stable = true;
    for (let i = 0; i < 100; i++) {
        const s = runAcquire(fD);
        if (!s || s.url !== fD.pdfUrl) stable = false;
    }
    ok('100 次 LRU 重载全部复用（0 次 file_stream_start）', stable && sourceCalls === 0);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;