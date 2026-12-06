/**
 * pdf-stream-stress.mjs —— loopback PDF 流服务的 Rust 压力测试包装
 *
 * 直接运行 `cargo test --lib pdf_stream::tests`：测试会真实起 TCP 服务、
 * 发并发 64 个 Range 请求 + 畸形 Range + 非法 token，确认服务不崩且分片正确。
 * 这是「copy 永远绿」的静态守卫替代不了的真执行测试。
 *
 * 用法：node tests/pdf-stream-stress.mjs
 * 注册在 run-all.mjs 的 slow 组（要编译 Rust）。
 */
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const SRC = fs.readFileSync('src-tauri/src/pdf_stream.rs', 'utf8');
let pass = 0, fail = 0;
const ok = (label, cond) => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label); }
};

// 静态守卫：确认压力用例没被人删掉（否则 cargo test 报 0 passed 也会被误判为绿）
for (const t of ['range_parsing_extremes', 'header_lookup_is_case_insensitive',
    'serves_exact_ranges_and_rejects_bad_token', 'survives_malformed_ranges_and_concurrent_burst']) {
    ok(`压力用例 ${t} 仍在源码中`, new RegExp('fn ' + t + '\\(\\)').test(SRC));
}
ok('并发强度是 64 连接（不是象征性的 2）',
    /0\.\.64/.test(SRC) && /std::thread::spawn/.test(SRC));
ok('畸形 Range 列表覆盖越界/倒置/多段/非法',
    /bytes=abc-def/.test(SRC) && /bytes=99999999-/.test(SRC)
    && /bytes=50-10/.test(SRC) && /bytes=0-1,2-3/.test(SRC));

let out = '';
try {
    out = execFileSync('cargo',
        ['test', '--manifest-path', 'src-tauri/Cargo.toml', '--lib', 'pdf_stream::tests'],
        { encoding: 'utf8', timeout: 900000, cwd: process.cwd() });
} catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
}
console.log(out.split('\n').filter(l => /^test |test result|error/.test(l)).join('\n'));

const result = /test result: ok\. (\d+) passed; 0 failed/.exec(out);
ok('cargo test 真跑通（4 passed, 0 failed）', !!result && Number(result[1]) >= 4,
    result ? result[0] : 'no test result line');

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;