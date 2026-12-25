// 原生文件读取 + MD5 下移 Tauri 的接线守卫。
//
// 背景：45MB PDF 原先要在前端用纯 JS 算 MD5（实测 ~1.2s），Word 还要把整份
// 文件 Array.from 成 JSON 数组经 IPC 送回 Rust。现在 Rust 读一次文件、算一次
// 哈希，字节以 binary IPC 回传；任何一步失败前端回退旧路径。
//
// 静态守卫 + 执行式向量校验（Rust 单测里的期望值必须与 node:crypto 一致）。

import fs from 'node:fs';
import crypto from 'node:crypto';
import { read_reader_source } from './_reader-source.mjs';

let pass = 0, fail = 0;
const ok = (label, cond, extra = '') => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
};
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const LIB = strip(fs.readFileSync('src-tauri/src/lib.rs', 'utf8'));
const MD5 = strip(fs.readFileSync('src-tauri/src/md5.rs', 'utf8'));
const MAIN = strip(fs.readFileSync('src/main.js', 'utf8'));

// ===== 1. Rust 侧 =====
ok('md5 模块已接入并用于文件哈希',
    /mod md5;/.test(LIB) && /md5::md5_hex\(&bytes\)/.test(LIB));
// 摘要必须按小端字节序输出：小端机上 to_le() 是恒等操作，
// 漏掉 swap_bytes() 会得到 "d98c1dd4…" 这种错序摘要（真踩过）。
ok('MD5 摘要按小端字节序输出（swap_bytes）', /word\.swap_bytes\(\)/.test(MD5));
ok('file_read_with_hash 以 binary IPC 回传字节',
    /fn file_read_with_hash[\s\S]*?Response::new\(bytes\)/.test(LIB));
ok('file_hash_take 重新 stat 并校验 size + mtime',
    /fn file_hash_take[\s\S]*?entry\.size == meta\.len\(\)[\s\S]*?entry\.mtime_ms == file_mtime_ms\(&meta\)/.test(LIB));
ok('缓存 key 含路径，且有容量上限',
    /static FILE_HASH_CACHE[\s\S]*?LruCache<std::path::PathBuf, FileHashEntry>/.test(LIB)
    && /struct LruCache<K, V>[\s\S]*?HashMap<K, V>/.test(LIB)
    && /FILE_HASH_CACHE_MAX: usize = 128/.test(LIB));
// 只看 allowed_doc_path 里真正生效的 deny 数组：Rust 单测自己也会出现 ".ssh"
// 字面量，整份源码 contains 检查会被测试代码顶住（删掉数组项也不变红）。
const denyList = LIB.match(/let denied = \[([^\]]*)\]/)?.[1] || '';
ok('自定义 command 自带路径校验（canonicalize + deny 列表）',
    /fn allowed_doc_path/.test(LIB) && /canonicalize/.test(LIB)
    && ['ebwebview', '.ssh', '.aws', '.gnupg'].every(d => denyList.includes('"' + d + '"')));
const handlerBlock = LIB.match(/generate_handler!\[([\s\S]*?)\]/)?.[1] || '';
ok('原生读取 / 哈希 / 转换 / 流服务命令已注册到 generate_handler',
    ['file_read_with_hash', 'file_hash_take', 'office_convert_docx_to_pdf_path',
        'file_stream_start', 'file_hash_compute']
        .every(n => new RegExp('\\b' + n + '\\b').test(handlerBlock)));

// ===== 阶段 B：loopback 流服务（字节不再整份过 IPC） =====
const STREAM = strip(fs.readFileSync('src-tauri/src/pdf_stream.rs', 'utf8'));
const CONF = fs.readFileSync('src-tauri/tauri.conf.json', 'utf8');
ok('流服务只监听 loopback 且带一次性 token',
    /TcpListener::bind\("127\.0\.0\.1:0"\)/.test(STREAM) && /Uuid::new_v4/.test(STREAM));
ok('流服务支持 Range 206 且暴露 Accept-Ranges（pdf.js 的硬性要求）',
    /strip_prefix\("bytes="\)/.test(STREAM) && /206 Partial Content/.test(STREAM)
    && /Accept-Ranges: bytes/.test(STREAM) && /Content-Range: bytes/.test(STREAM));
ok('流服务校验 token 且只服务登记的那一份文件',
    /document\.pdf/.test(STREAM)
    && /let registered = tokens\(\)\.lock\(\)\.ok\(\)\.and_then\(\|m\| m\.get\(&token\)\.cloned\(\)\);/.test(STREAM)
    && /allowed_doc_path\(&path\)\?/.test(LIB));
// 2026-12 流式加载优化：以下三条守着「持续卡顿」的固定开销来源。
// 连接复用：pdf.js 全量加载一份 138MB 文档约 65 个 Range 请求，原先每请求
// 一次 TCP 握手/挥手 + 一个新线程；keep-alive 后同一连接循环服务。
ok('流服务支持 Keep-Alive（连接复用，不再每 Range 请求建连）',
    // 锚在 keep_alive 分支里的响应头：Rust 单测里也有一句
    // Connection: keep-alive 的请求串，整份源码 includes 会被它顶住。
    /headers\.push_str\(if keep_alive \{\s*"Connection: keep-alive/.test(STREAM)
    && /\} else \{\s*"Connection: close/.test(STREAM)
    && /fn want_keep_alive/.test(STREAM)
    && /if !keep_alive \|\| served >= KEEPALIVE_MAX_REQUESTS \{/.test(STREAM)
    && /KEEPALIVE_MAX_REQUESTS/.test(STREAM));
// 全局单监听端口：多文档共享一个 listener，端口/线程数与文档数解耦。
ok('流服务是全局单监听端口（不再每文件一个 listener）',
    /static PORT: OnceLock<u16>/.test(STREAM) && /fn ensure_listener\(\)/.test(STREAM));
// Windows 零拷贝：TransmitFile 直发，失败必须回退缓冲复制（否则大文件 body 截断）。
ok('Windows 走 TransmitFile 零拷贝发送（失败回退缓冲复制）',
    /TransmitFile/.test(STREAM) && /copy_buffered\(stream, &mut file, len - off, sent\)\?/.test(STREAM));
// 范围必须是 file_hash_compute 的函数体：legacy_cleanup_run 也用了 spawn_blocking，
// 只查整个 LIB 的话，把哈希的调用改成普通 spawn 后守卫仍会被另一处顶住（静默绿）。
const hashFnAt = LIB.indexOf('async fn file_hash_compute');
const HASH_FN = hashFnAt >= 0 ? LIB.slice(hashFnAt, hashFnAt + 2500) : '';
ok('哈希改为独立后台命令（spawn_blocking，只回 32 字符）',
    /async fn file_hash_compute/.test(LIB) && /spawn_blocking/.test(HASH_FN)
    && /Ok\(hash\)/.test(HASH_FN));
ok('CSP 放行 loopback 流地址', /http:\/\/127\.0\.0\.1:\*/.test(CONF));
ok('流服务有排查日志：登记/复用/失败/token 拒绝/Range 明细',
    /\[pdf-stream\] 请求登记文件/.test(LIB)
    && /\[pdf-stream\] 复用已有服务/.test(LIB)
    && /\[pdf-stream\] 服务启动失败/.test(LIB)
    && /\[pdf-stream\] 拒绝请求/.test(STREAM)
    && /\[pdf-stream\] \{\} bytes=/.test(STREAM));
// 真机 bug（2026-12-06）：listen socket 必须非阻塞（accept 轮询要看停止旗标），
// 但 Windows 上 accept 出来的子 socket 会**继承**非阻塞标志 → 写出缓冲区一满就
// 拿到 WouldBlock → 提前 return → body 被截断 → Chromium 报
// net::ERR_CONTENT_LENGTH_MISMATCH → pdf.js 抛 network error，文档打不开。
// 小文件因缓冲区吸收而侥幸通过，192MB 满量流必现。必须显式设回阻塞拿回背压。
// Rust 单测 accepted_socket_is_blocking_slow_reader_gets_full_body 用「读到
// 内容前先睡 1.5s」强制触发背压，删掉这行它立刻变红。
ok('accept 出的子 socket 显式设回阻塞（否则大文件 body 截断 → ERR_CONTENT_LENGTH_MISMATCH）',
    /let _ = stream\.set_nonblocking\(false\);/.test(STREAM));
// 真机 bug（2026-12-06）：**「没有 Range 头」和「有 Range 头但满足不了」曾是同一个
// 分支**，都回整份 200。后者是错的——pdf.js 的 range reader 只对 206 解析
// Content-Range，收到 200 会把**整个 body** 当成请求的那一段记账，之后每次读取都
// 平移 S 字节，xref/对象全部错位 → 表现为「部分 PDF 打开后文档是倒的，
// 同文档里已缓存正确的页又正常」。满足不了必须给 416，走显式失败而不是静默错位。
ok('Range 满足不了时回 416（绝不拿整份 200 冒充一个分片）',
    /let range_raw = header_value\(&req, "Range"\);/.test(STREAM)
    && /match \(range_raw\.as_deref\(\), range\)/.test(STREAM)
    && /416 Range Not Satisfiable/.test(STREAM)
    && /Content-Range: bytes \*\/\{\}/.test(STREAM));
ok('「无 Range 头」仍回整份 200（pdf.js 靠 Content-Length 定位 xref）',
    /\(None, _\) => \(0, size\.saturating_sub\(1\), "200 OK"\)/.test(STREAM));
ok('后台哈希有开始/完成/失败日志',
    /\[pdf-hash\] 后台计算开始/.test(LIB) && /\[pdf-hash\] 计算完成/.test(LIB)
    && /\[pdf-hash\] 读取失败/.test(LIB));
const wordImpl = LIB.match(/fn office_convert_docx_impl[\s\S]*?\n\}/)?.[0] || '';
ok('Word 新旧入口共用同一转换实现（避免行为漂移）',
    /fn office_convert_docx_impl/.test(LIB)
    && /office_convert_docx_impl\(&file_data/.test(LIB)
    && /office_convert_docx_impl\(&bytes/.test(LIB)
    && /std::fs::read\(&canonical\)/.test(LIB));
ok('旧 Word 字节命令保留作回退',
    /fn office_convert_docx_to_pdf_bytes/.test(LIB));

// ===== 2. 前端侧 =====
const helper = MAIN.match(/async function main_load_pdf_bytes[\s\S]*?\n\}/)?.[0] || '';
ok('前端优先走原生读取命令',
    /invoke\('file_read_with_hash'/.test(helper) && /instanceof ArrayBuffer/.test(helper));
ok('前端取回哈希并校验 32 位小写十六进制',
    /invoke\('file_hash_take'/.test(helper) && /\^\[0-9a-f\]\{32\}\$/.test(helper));
ok('前端保留完整回退（fs.readFile + main_file_md5）',
    /fs\.readFile\(filePath\)/.test(helper) && /main_file_md5\(bytes, filePath\)/.test(helper));
// 「四处」：Word 转换产物 / PDF 首次打开 / 后台 LRU 重载 / 主页文件属性的临时读取。
// 文件属性那条只为读元数据（不进标签列表），也必须走同一入口，否则绕过 URL 流
// 与哈希口径。数量钉死：任何一处绕过都会让这里从 4 掉到 3。
ok('四处读取路径统一走 main_get_pdf_source（Word / PDF / 后台重载 / 文件属性）',
    [...MAIN.matchAll(/await main_get_pdf_source\(/g)].length === 4);
ok('来源 helper 优先 URL（file_stream_start）并保留字节回退',
    /invoke\('file_stream_start'/.test(MAIN) && /main_load_pdf_bytes\(filePath\)/.test(MAIN)
    && /_vpPdfUrl/.test(MAIN));
ok('URL 路径必须 disableStream（否则 Content-Length mismatch / InvalidPDF）',
    (MAIN.match(/url: pdfUrl, disableStream: true/g) || []).length === 1
    && (MAIN.match(/url: pdfSource\.url, disableStream: true/g) || []).length === 2
    && /url: new URL\(msg\.url\), disableStream: true/.test(
        fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8')));
ok('worker 传 URL 对象（字符串会触发 pdf.js 读 window.location，worker 无 window）',
    /url: new URL\(msg\.url\)/.test(fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8')));

// ===== 6. S2：file_hash_compute 命中会话缓存 =====
// 重开同一文档（标签切换 / LRU 重载）时不应再整份读盘算 MD5。
// 守卫必须锚在 file_hash_compute 的函数体内，否则「别处也有缓存校验」也能让它变绿。
const hashCacheBlock = LIB.match(/fn file_hash_compute[\s\S]*?\n\}/)?.[0] || '';
ok('file_hash_compute 命中会话缓存（size + mtime 相符即返回，不读盘）',
    /async fn file_hash_compute/.test(LIB)
    && /FILE_HASH_CACHE\.lock\(\)/.test(hashCacheBlock)
    && /entry\.size == size/.test(hashCacheBlock)
    && /entry\.mtime_ms == mtime_ms/.test(hashCacheBlock)
    && /Ok\(entry\.hash\.clone\(\)\)/.test(hashCacheBlock));

// ===== 7. S1：渲染线程回退原因回报 =====
// WebView 的 console.warn 不进终端：worker 的 `window is not defined` 曾让真机上
// 「首帧为何在主线程栅格化」完全不可见（白等几轮）。守卫要求留一条有界的结构化记录，
// 且探针能读到它，同时三处回退点都真的调用。
const DR = strip(read_reader_source());
ok('渲染线程回退原因被记录，且探针可读',
    /this\._render_fallback_reasons = \[\]/.test(DR)
    && /_note_render_fallback\(reason, detail\)/.test(DR)
    && /this\._render_fallback_reasons\.push\(\{\s*reason,/.test(DR)   // 记结构化字段，不是只 console.warn
    && /this\._vp_first_render_path = page_data\._vp_render_path \|\| 'main';/.test(DR));
ok('三处回退点都真的回报原因（主机/文档打开/渲染出错）',
    (DR.match(/_note_render_fallback\('host-unavailable'\)/g) || []).length === 1
    && (DR.match(/_note_render_fallback\('document-open-failed'\)/g) || []).length === 1
    && (DR.match(/_note_render_fallback\('render-error', err\)/g) || []).length === 1
    // 系统字体补全已搬回 worker：不再有 opt-in 回退主线程的路径
    && !/this\._note_render_fallback\('system-font-fallback-opted-in'\)/.test(DR));
// 探针在 dev-tools/（本地 gitignore 目录，干净检出里不存在）。存在时才校验它
// 读得到这两个字段；不存在时不能让整个套件以 ENOENT 崩掉——那会让前 29 条
// 真实守卫全部失去意义（CI 里就是这种情况）。
{
    const PROBE = 'dev-tools/perf/app-open-bench.js';
    if (fs.existsSync(PROBE)) {
        const probe = fs.readFileSync(PROBE, 'utf8');
        ok('渲染路径探针读这两个字段（真机唯一可见出口）',
            /_vp_first_render_path/.test(probe) && /_render_fallback_reasons/.test(probe));
    } else {
        console.log('SKIP  渲染路径探针（dev-tools/ 是本地 gitignore 目录，未随仓库分发）');
    }
}
// 系统字体补全已搬回 worker 的 FontFace 路径（不再是"每页主线程慢路径"）。
// _note_render_fallback 里保留这个 reason 的一次性日志分支作防御：万一未来某处
// 真的把它当回退原因上报，也只提示一次，别把真正的 render-error 埋掉。
ok('系统字体相关的提示只记一次（不刷屏，也不埋掉真回退）',
    /reason === 'system-font-fallback-opted-in'/.test(DR)
    && /if \(this\._fb_logged_intentional\) return;/.test(DR)
    && /_fb_logged_intentional = true;/.test(DR));
// pdf.js 的渲染取消在本应用是结构性预期（翻页/滚动/force/卸载/关文档都会 cancel）。
// 我们给每个自建 task.promise 都挂了 noop catch，但 pdf.js 内部仍会把取消异常
// 曝到 window（真机：滚到第 18/19 页刷 Uncaught RenderingCancelledException）。
// 只兜这一种异常，其它拒绝照常上报。
// 守卫是**执行型**的：把真实 handler 切出来对合成事件跑一遍。纯文本断言看过
// 不了关——把 `const r = e.reason` 改成 `const r = {}` 后源码里的条件一字不差，
// 行为却变成「什么都不兜」；那正是 AGENTS.md 说的"能变绿的守卫毫无价值"。
{
    const INIT = fs.readFileSync('src/init.js', 'utf8');
    const m = INIT.match(/window\.addEventListener\('unhandledrejection', \(e\) => \{([\s\S]*?)\n\}\);/);
    ok('init.js 里注册了 unhandledrejection 兜底', !!m);
    if (m) {
        const handler = new Function('e', m[1]);
        const mk = (reason) => { let prevented = false; return { reason, get defaultPrevented() { return prevented; }, preventDefault() { prevented = true; } }; };
        const cancelEv = mk(Object.assign(new Error('Rendering cancelled, page 19'), { name: 'RenderingCancelledException' }));
        handler(cancelEv);
        ok('RenderingCancelledException 被兜掉（不再刷 Uncaught）', cancelEv.defaultPrevented === true);
        const errEv = mk(new TypeError('boom'));
        handler(errEv);
        ok('其它拒绝不被兜（真 bug 照常上报）', errEv.defaultPrevented === false);
        const nullEv = mk(null);
        handler(nullEv);
        ok('reason 为 null 时不抛（不能把 init 弄崩）', nullEv.defaultPrevented === false);
    }
}
// 告警刷屏的真正闸门是 verbosity —— 不是 annotationMode。
// 教训：第一版守卫断言的是「annotationMode:0 能止住告警」，那是**假的**
// （pdf.js 6.5.438 的 worker getOperatorList 无条件解析 _parsedAnnotations），
// 按它做还会自以为修好了。能失败的守卫必须先证明确实能失败。
// 另一个坑：verbosity 必须**调用时求值**。写成顶层常量的话 main.js 作为 ES module
// 求值时 window.pdfjsLib 还没加载（pdf.js 是单独 <script>），会静默永远拿兜底值。
{
    const mainSrc = fs.readFileSync('src/main.js', 'utf8');
    ok('三处 getDocument 都设 verbosity（pdf.js 告警刷屏的唯一闸门）',
        (mainSrc.match(/verbosity: pdfjs_verbosity\(\)/g) || []).length === 3);
    ok('verbosity 用函数取（不能是顶层常量：module 求值时 pdfjsLib 还没加载）',
        /function pdfjs_verbosity\(\)/.test(mainSrc)
        && !/^const PDFJS_VERBOSITY/m.test(mainSrc));
    // 执行型：真的跑一遍这个 helper，验证它在 pdfjsLib 缺失/枚举缺失时都不抛
    {
        const body = mainSrc.match(/function pdfjs_verbosity\(\) \{[\s\S]*?\n\}/)?.[0] || '';
        ok('pdfjs_verbosity 函数体定位成功', !!body);
        if (body) {
            const run = new Function('window', body + '\nreturn pdfjs_verbosity();');
            // 必须包 try/catch：helper 一旦在"库里没这个枚举"时抛异常，后面的断言会全部
            // 被跳过（Node 直接退出），变异测试就会报"没抓到"——但那其实是被抓到的。
            const safe = (fn) => { try { return { v: fn() }; } catch (e) { return { e }; } };
            ok('pdfjsLib 缺失时回退 0 而不是抛', safe(() => run({})).v === 0);
            ok('枚举缺失时回退 0 而不是抛', safe(() => run({ pdfjsLib: {} })).v === 0);
            ok('pdfjsLib 就绪时取 ERRORS', safe(() => run({ pdfjsLib: { VerbosityLevel: { ERRORS: 0, WARNINGS: 1 } } })).v === 0);
            ok('正常路径不抛异常', !safe(() => run({ pdfjsLib: { VerbosityLevel: { ERRORS: 0 } } })).e);
        }
    }
}
// 缩略图仍应显式 annotationMode:0：不为止告警，而是本就不需要批注图形进 list
{
    const drRaw = read_reader_source();
    const body = drRaw.match(/const task = pdf_page\.render\(\{[\s\S]{0,400}?transform: \[1, 0, 0, 1, offset_x, offset_y\],?\s*\n\s*annotationMode: 0/);
    ok('缩略图渲染显式 annotationMode:0（缩略图不需要批注图形）',
        !!body && /annotationMode: 0/.test(body[0]));
}

// ===== 首屏后全量加载：主线程显示车道独家负责，预取车道按需（2026-12 合并） =====
// 口径：disableStream:true（走 206 Range，首屏只取所需字节）。
// 显示车道合并到主线程后，主线程文档是全量加载的唯一负责人：main.js 三处 +
// 密码重试都是 disableAutoFetch:false。预取车道仍以 open_on_demand:true 打开
// 独立 worker（worker 把它映射为 disableAutoFetch:true，只按需取附近页），
// 避免双份全量（旧实现 sent 2×，实测 192MB 浪费一份解析与内存）。
// disableStream 仍必须 true：否则 pdf.js 执行 `disableAutoFetch ||= isStreamingSupported`
// 关掉全量加载，且非线型 PDF 的 xref 在文件尾，首屏被整份读取阻塞。
{
    const mainSrc = fs.readFileSync('src/main.js', 'utf8');
    const workerSrc = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');
    const pwdSrc = fs.readFileSync('src/modules/pdf/pdf-password.js', 'utf8');
    const lanesSrc = fs.readFileSync('src/modules/pdf/render-lanes.js', 'utf8');
    ok('主线程三处 getDocument 都是 disableAutoFetch:false（显示车道全量加载）',
        (mainSrc.match(/disableAutoFetch: false/g) || []).length === 3
        && !/disableAutoFetch: true/.test(mainSrc));
    ok('密码重试也按主线程口径 disableAutoFetch:false',
        /disableAutoFetch: false/.test(pwdSrc) && !/disableAutoFetch: true/.test(pwdSrc));
    ok('预取 worker 按 onDemand 覆盖为 disableAutoFetch:true（默认仍 false）',
        (workerSrc.match(/disableAutoFetch: false/g) || []).length === 1
        && /if \(msg\.onDemand === true\) open_options\.disableAutoFetch = true;/.test(workerSrc)
        && /open_on_demand: true/.test(lanesSrc));
    ok('保留 disableStream:true（否则全量加载被 pdf.js 关掉、首屏被整份读取阻塞）',
        (mainSrc.match(/disableStream: true/g) || []).length === 3
        && /disableStream: true/.test(workerSrc));
}

// ===== Range 分片大小（"加载到 webview 太慢"的主因） =====
// pdf.js 的 rangeChunkSize 默认 **64KB**（`?? 65536`），我们没设过。于是
// 「首屏后全量加载」一份 138MB 文档要发 ~2100 次 HTTP 请求：每次一个新 TCP
// 连接 + Rust 侧新起一个线程 + 新 File::open/seek/read。连接建立/销毁与线程
// 创建的开销完全压过字节搬运本身——这才是"服务把 PDF 推到 webview 慢"的根因，
// 而不是带宽。调到 4MB 后同样一份文档只要 ~35 次请求。
{
    const mainSrc2 = fs.readFileSync('src/main.js', 'utf8');
    const workerSrc2 = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');
    const hostSrc2 = fs.readFileSync('src/modules/pdf/render-worker-host.js', 'utf8');
    ok('三处 getDocument 都按文件大小算分片（不是固定常数）',
        (mainSrc2.match(/rangeChunkSize: pdfjs_range_chunk\(/g) || []).length === 3);
    ok('渲染线程兜底用保守默认，真实值由 open 消息带过来',
        /rangeChunkSize: 64 \* 1024,/.test(workerSrc2)
        && /Number\(msg\.chunkSize\) > 0 \? \{ rangeChunkSize: Number\(msg\.chunkSize\) \}/.test(workerSrc2));
    ok('宿主把主线程算好的分片转交给渲染 worker',
        /_vpRangeChunk/.test(hostSrc2) && /chunkSize: Number\(chunk\)/.test(hostSrc2));
    // LRU 重载复用 folder.pdfUrl 时**不再打 file_stream_start**，所以 size 必须
    // 跟着存在 folder 上——否则 pdfjs_range_chunk(undefined) 退回 64KB 兜底，
    // 138MB 文档又变回两千多次小请求（正是这次要治的病）。
    // size 必须在 source 置 null 释放大字节引用之前抄出来（否则打开必抛 TypeError，
    // 见 tests/pdf-open-source-lifetime.mjs 的执行型回归）。重载时 chunkSize 也要
    // 一起带上，否则 worker 退回 64KB。
    ok('打开时把文件大小存进 folder（LRU 重载复用 URL 时算分片要用）',
        /const sourceSize = pdfSource\.size \|\| 0;/.test(mainSrc2)
        && /_pdfSize: sourceSize,/.test(mainSrc2)
        && /size: folder\._pdfSize \|\| 0/.test(mainSrc2)
        && /chunkSize: pdfjs_range_chunk\(folder\._pdfSize \|\| 0\)/.test(mainSrc2));
    ok('Rust 侧 file_stream_start 返回 url + size（前端算分片要用）',
        /fn file_stream_start\(path: String\) -> Result<PdfStreamInfo, String>/.test(LIB)
        && /PdfStreamInfo \{ url, size: total \}/.test(LIB));
    // 执行型：把账摆出来 + 守住 pdf.js 的硬门槛（chunk 必须 < size/2）
    {
        const body = mainSrc2.match(/function pdfjs_range_chunk\(size\) \{[\s\S]*?\n\}/)?.[0] || '';
        ok('pdfjs_range_chunk 函数体定位成功', !!body);
        if (body) {
            const run = new Function('PDFJS_RANGE_CHUNK', body + '\nreturn pdfjs_range_chunk;')(4 * 1024 * 1024);
            const rows = [
                ['4.3MB(曾被4MB分片打死)', 4.3 * 1024 * 1024],
                ['43MB', 43 * 1024 * 1024],
                ['132MB', 132 * 1024 * 1024],
                ['138MB(用户那份)', 138666976],
                ['192MB', 192 * 1024 * 1024],
                ['64KB(极小)', 64 * 1024],
                ['未知(0)', 0],
            ];
            let safe = true;
            const desc = [];
            for (const [label, size] of rows) {
                const c = run(size);
                if (size > 0 && c * 2 >= size) safe = false;
                desc.push(label + '=' + ((c / 1024) | 0) + 'KB/' + (size > 0 ? Math.ceil(size / c) : '?') + '次');
            }
            ok('每个体积的分片都满足 pdf.js 硬门槛 2*chunk < size', safe, desc.join(' | '));
            console.log('        分片与请求数: ' + desc.join(' | '));
            const big = run(138666976);
            ok('138MB 文档请求数降到 100 以内且分片 >=1MB',
                Math.ceil(138666976 / big) < 100 && big >= 1024 * 1024);
        }
    }
}

// ===== 渲染线程的 Canvas/Filter Factory 必须齐平 pdf.js 的接口 =====
// 真机踩过：pdf.js 6.5.438 的 BaseCanvasFactory 加了 getNoAlphaContext，
// 我们的 WorkerCanvasFactory 没实现 → InternalRenderTask 里
// `this._canvasContext || this.canvasFactory.getNoAlphaContext(this._canvas)`
// 抛 TypeError，整页渲染失败回退主线程。这类"接口漂移"没有任何静态守卫看得见，
// 所以这里**从 pdf.min.mjs 里解析出 Base*Factory 的真实方法表**，逐个比对。
{
    const pdfMain = fs.readFileSync('src/modules/pdf/pdf.min.mjs', 'utf8');
    const workerSrc = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');

    // 抽出 BaseCanvasFactory 类体（到下一个 class 为止）
    const cStart = pdfMain.indexOf('class BaseCanvasFactory');
    ok('能从 pdf.min.mjs 定位 BaseCanvasFactory', cStart > 0);
    if (cStart > 0) {
        const cBody = pdfMain.slice(cStart, pdfMain.indexOf('class ', cStart + 10));
        const methods = [...cBody.matchAll(/^\s{0,4}([a-zA-Z_][\w]*)\s*\(/gm)]
            .map(m => m[1])
            .filter(n => n !== 'constructor' && n !== 'if' && n !== 'for' && n !== 'return');
        const missing = methods.filter(n => !new RegExp('(?:^|\\s)' + n + '\\s*\\(').test(workerSrc));
        ok(`WorkerCanvasFactory 齐平 BaseCanvasFactory（缺: ${missing.join(',') || '无'}）`,
            missing.length === 0, 'methods=' + methods.join(','));
    }

    const fStart = pdfMain.indexOf('class BaseFilterFactory');
    ok('能从 pdf.min.mjs 定位 BaseFilterFactory', fStart > 0);
    if (fStart > 0) {
        const fBody = pdfMain.slice(fStart, pdfMain.indexOf('class ', fStart + 10));
        const methods = [...fBody.matchAll(/^\s{0,4}([a-zA-Z_][\w]*)\s*\(/gm)]
            .map(m => m[1])
            .filter(n => n !== 'constructor' && n !== 'if' && n !== 'for' && n !== 'return');
        const missing = methods.filter(n => !new RegExp('(?:^|\\s)' + n + '\\s*\\(').test(workerSrc));
        ok(`WorkerFilterFactory 齐平 BaseFilterFactory（缺: ${missing.join(',') || '无'}）`,
            missing.length === 0, 'methods=' + methods.join(','));
    }

    // getNoAlphaContext 的入参是 **canvas 元素**（不是 { canvas, context }），
    // 签名搞错同样是在运行时才炸
    ok('getNoAlphaContext 入参是 canvas 元素（与 pdf.js 同签名）',
        /getNoAlphaContext\(canvas\) \{[\s\S]{0,300}?canvas\.getContext\('2d', \{ alpha: false/.test(workerSrc));
    // 执行型：真的算一遍"默认 64KB 会发多少次请求"，把账摆出来
    {
        const FILE = 138 * 1024 * 1024;   // 用户那份高三物理
        const def = Math.ceil(FILE / 65536);
        const ours = Math.ceil(FILE / (4 * 1024 * 1024));
        ok(`默认 64KB 对 ${(FILE / 1048576) | 0}MB 文档要 ${def} 次请求，4MB 只要 ${ours} 次`,
            def > 1000 && ours < 100);
    }
}

// ===== 预渲染队列深度（"滑到才加载"的直接原因） =====
// 预渲染窗口是 prerender_distance 屏（balanced=10 屏、滑动时前倾 12 屏），
// 但 _schedule_prerender 曾经写死 `slice(0, 5)` —— 窗口里九成的页进不了队列，
// 只能等用户快滑到了才现场栅格化。扫描件每页一张 DCTDecode JPEG，耗时几乎全在
// 解码上，于是表现为"滑到才加载、滑到白一下"。
// 队列深度必须跟档位窗口同源（prerender_urgent_span：low 10 / balanced 16 / high 22），
// 并且不允许再出现写死的小常数。
{
    const drSrc = read_reader_source();
    ok('预渲染队列深度取自档位窗口（不是写死的小常数）',
        /const queue_max = Math\.max\(5, this\._prerender_urgent_span \|\| 8\);/.test(drSrc)
        // 有界收集：收集循环自身受 queue_max 约束，收满即停（不再先全量收集再 slice）
        && /for \(let d = 0; sorted\.length < queue_max/.test(drSrc)
        // 最近优先：从活动页向两侧推进，近侧先入队
        && /push\(active_page - d\)/.test(drSrc)
        && /if \(sorted\.length < queue_max\) push\(active_page \+ d\)/.test(drSrc)
        // 队列就是这份有界结果，没有二次截断成别的常数
        && /this\._prerender_queue = sorted;/.test(drSrc));
    ok('不再有写死的 slice(0, 5) 预渲染队列',
        !/this\._prerender_queue = sorted\.slice\(0, 5\)/.test(drSrc));
    // 执行型：三档各自的深度都必须 > 5，否则等于没改。
    // 只在档位表内取值：EXTREME_LOW_SPEC 是独立覆盖层（3 是刻意的更省配置），
    // 不属于这条「三档都不许退回小常数」的不变式。
    {
        const re = /prerender_urgent_span:\s*(\d+)/g;
        const tierBlock = /const RENDER_PERF_TIERS = \{[\s\S]*?\n\};/.exec(drSrc)?.[0] || '';
        const vals = [...new Set([...tierBlock
            .matchAll(re)].map(m => +m[1]))];
        ok(`三档 prerender_urgent_span 都 > 5（${vals.join('/')}）`,
            vals.length >= 3 && vals.every(v => v > 5));
    }
}
// ===== RS 侧推送进度：Rust 真值查询保留，前端进度小字已移除 =====
// 全量加载期间所有字节都经过流服务，Rust 的 sent 计数器仍是真值来源；
// file_stream_progress / file_stream_progress_raw 是诊断与探针的查询口，必须保留。
// 前端曾轮询它渲染「全文加载 xx%」小字，该显示层已移除：这里改为反向守卫，
// 确保轮询入口、IPC 调用、元素类名与样式规则不会悄悄回来。
{
    const drSrc = read_reader_source();
    // 必须先剥注释：解释性注释里会提到标识符，直接断言原文会误判
    const stripped = strip(drSrc);
    const css = fs.readFileSync('src/styles.css', 'utf8');
    const libRs = fs.readFileSync('src-tauri/src/lib.rs', 'utf8');
    ok('Rust 侧保留 file_stream_progress / file_stream_progress_raw 并注册',
        /fn file_stream_progress\(path: String\)/.test(libRs)
        && /fn file_stream_progress_raw\(path: String\)/.test(libRs)
        && /file_stream_progress,/.test(libRs)
        && /file_stream_progress_raw,/.test(libRs));
    ok('流服务统计已推送字节（progress 的真值来源）',
        /sent: Arc<AtomicU64>/.test(STREAM)
        // 两条发送路径（零拷贝 + 缓冲复制）都必须计数，否则进度数据在其中一条上永远不动
        && (STREAM.match(/sent\.fetch_add\(n as u64, Ordering::Relaxed\)/g) || []).length >= 2
        && /pub fn sent\(&self\) -> u64/.test(STREAM)
        && /pub total: u64/.test(STREAM));
    ok('前端不再有全文加载进度轮询（无入口、无 IPC、无元素类名）',
        !/_start_full_load_progress/.test(stripped)
        && !/file_stream_progress/.test(stripped)
        && !/dr-full-load-progress/.test(stripped));
    ok('进度小字的样式规则已删除',
        !/\.dr-full-load-progress/.test(css));
}
ok('后台哈希完成后回填 fileMd5（缓存 id 在打开时已锁定）',
    /hashPromise\.then\(async \(md5\) => \{/.test(MAIN) && /folder\.fileMd5 = md5/.test(MAIN)
    && /_annotations_cache_id/.test(read_reader_source()));
// md5 到达后必须**重写一次 last-doc 状态**：否则 config.json 里的 file_md5
// 永远是 null（打开那一刻哈希还没算完），重启后按 md5 定位文档的分支全失效，
// 只能退回 folder_index——而它会随标签顺序变化。
ok('哈希到达后重写 last-doc 状态（不让 file_md5 留在 null）',
    /reader\._save_last_doc_state\(\)/.test(MAIN)
    && /reader\?\.is_open && reader\._active_folder === folder/.test(MAIN));
ok('Word 优先按路径转换，字节命令只在回退分支',
    /nativeRead\s*\n\s*\?\s*await invoke\('office_convert_docx_to_pdf_path'/.test(MAIN)
    && /: await invoke\('office_convert_docx_to_pdf_bytes'/.test(MAIN)
    && /if \(!nativeRead\) fileDataForConvert = Array\.from\(uint8Array\)/.test(MAIN));

// ===== 流登记的所有权：关闭标签 / 打开失败必须归还（执行型） =====
// PDF_STREAM 在 Rust 侧按路径常驻，只登记不归还 = 每打开过一个文件就多一条到
// 进程退出。这里把真实函数切出来跑，而不是用正则猜它的控制流。
{
    const mainRaw = fs.readFileSync('src/main.js', 'utf8');
    const body = mainRaw.match(/function main_release_pdf_stream\(streamPath\) \{[\s\S]*?\n\}/)?.[0] || '';
    ok('main_release_pdf_stream 函数体定位成功', !!body);
    if (body) {
        const make = (fileList) => {
            const calls = [];
            const win = {
                __TAURI__: {
                    core: {
                        invoke: (cmd, args) => { calls.push({ cmd, args }); return Promise.resolve(); },
                    },
                },
            };
            const fn = new Function('state', 'window', body + '\nreturn main_release_pdf_stream;')({ fileList }, win);
            return { fn, calls };
        };
        {
            const { fn, calls } = make([]);
            fn('C:\\a.pdf');
            ok('最后一个使用者关闭时归还流登记',
                calls.length === 1 && calls[0].cmd === 'file_stream_stop' && calls[0].args.path === 'C:\\a.pdf');
        }
        {
            const { fn, calls } = make([{ _streamPath: 'C:\\a.pdf' }]);
            fn('C:\\a.pdf');
            ok('另一个标签仍持有同一路径时不归还', calls.length === 0);
        }
        {
            const { fn, calls } = make([{ reloadPath: 'C:\\a.pdf' }]); // 导入中的占位标签
            fn('C:\\a.pdf');
            ok('同路径的占位标签也算使用者', calls.length === 0);
        }
        {
            const { fn, calls } = make([{ _streamPath: 'C:\\b.pdf' }]);
            fn('C:\\a.pdf');
            ok('不同路径的标签不阻止归还', calls.length === 1);
        }
        {
            const { fn, calls } = make([]);
            fn(null); fn(undefined); fn('');
            ok('没有登记路径时什么都不做', calls.length === 0);
        }
        {
            const win = {}; // 非 Tauri 环境：没有 __TAURI__
            const fn = new Function('state', 'window', body + '\nreturn main_release_pdf_stream;')({ fileList: [] }, win);
            let threw = null;
            try { fn('C:\\x.pdf'); } catch (e) { threw = e; }
            ok('非 Tauri 环境不抛（invoke 缺失时整链可选）', threw === null);
        }
        {
            const win = { __TAURI__: { core: { invoke: () => Promise.reject(new Error('gone')) } } };
            const fn = new Function('state', 'window', body + '\nreturn main_release_pdf_stream;')({ fileList: [] }, win);
            let threw = null;
            try { fn('C:\\x.pdf'); } catch (e) { threw = e; }
            ok('归还失败被吞掉（不能把关闭流程弄崩）', threw === null);
        }
    }
    // 接线：关闭标签 / 打开失败都要走它
    const closeAt = mainRaw.indexOf('async function main_close_tab(');
    const closeFn = strip(closeAt >= 0 ? mainRaw.slice(closeAt, closeAt + 2500) : '');
    ok('关闭标签时归还流登记', /main_release_pdf_stream\(folder\?\._streamPath\)/.test(closeFn));
    ok('打开失败时归还流登记（两条 finally 各一处）',
        (mainRaw.match(/if \(!streamOwned\) main_release_pdf_stream\(registeredStreamPath\);/g) || []).length === 2);
    ok('标签记录自己的流路径（Word 转换产物 / PDF 各一处）',
        (mainRaw.match(/_streamPath: registeredStreamPath,/g) || []).length === 2);
    ok('来源 helper 把登记路径一起返回', /streamPath: filePath/.test(mainRaw));
}

// ===== Rust 侧并发 / 生命周期封顶 =====
// 没有上限时异常客户端能让连接线程与缓冲无界累积；accept 一次失败就 break 会让
// 整个流服务永久停摆；thread::spawn 失败会 panic 掉 accept 线程。
ok('流服务对并发连接封顶（线程与缓冲不得无界累积）',
    /MAX_CONCURRENT_CONNECTIONS: usize = \d+/.test(STREAM)
    && /CONNECTIONS\.try_acquire\(\)/.test(STREAM)
    && /impl Drop for ConnectionSlot/.test(STREAM)
    && /fetch_sub\(1, Ordering::AcqRel\)/.test(STREAM));
ok('accept 单次失败不再打死监听（连续失败才放弃）',
    // 锚在 ensure_listener 函数体内：测试代码里也有 `Err(_) => break` 的读循环，
    // 整份源码做否定断言会被它顶住（守卫永远红）。
    (() => {
        const fn = STREAM.match(/fn ensure_listener\(\)[\s\S]*?\n\}/)?.[0] || '';
        return /MAX_CONSECUTIVE_ACCEPT_ERRORS/.test(fn)
            && /if accept_errors >= MAX_CONSECUTIVE_ACCEPT_ERRORS/.test(fn)
            && !/Err\(_\) => break/.test(fn);
    })());
ok('连接线程创建失败不 panic（Builder::spawn + 错误处理）',
    /if let Err\(e\) = spawned/.test(STREAM));
ok('token 登记失败会回滚（不留无人能摘的条目）',
    /if let Ok\(mut m\) = tokens\(\)\.lock\(\) \{\s*m\.remove\(&token\);\s*\}/.test(STREAM));

// ===== 3. 执行式：Rust 测试向量 vs node:crypto =====
const vectors = [...MD5.matchAll(/\(\s*(\d+),\s*"([\da-f]{32})"\s*\)/g)]
    .map(m => [Number(m[1]), m[2]]);
ok('md5.rs 含跨补齐边界的测试向量', vectors.length >= 13, `got=${vectors.length}`);
for (const [n, want] of vectors) {
    const data = Buffer.alloc(n);
    for (let i = 0; i < n; i++) data[i] = (i * 2654435761) & 0xff;
    ok(`向量 n=${n} 与 node:crypto 一致`,
        crypto.createHash('md5').update(data).digest('hex') === want);
}
ok('RFC 已知向量 "abc" 出现在 md5.rs', /900150983cd24fb0d6963f7d28e17f72/.test(MD5));

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;
