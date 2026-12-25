// 变异测试：逐个破坏 native-file-io.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/native-file-io.mjs';
const FILES = ['src/main.js', 'src-tauri/src/lib.rs', 'src-tauri/src/md5.rs',
    'src-tauri/src/pdf_stream.rs', 'src-tauri/tauri.conf.json',
    'src/modules/pdf/document_reader.js', 'src/modules/pdf/render-worker.js',
    'src/modules/pdf/render-worker-host.js', 'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/pdf-password.js',
    'src/modules/pdf/pdf.min.mjs',
    'src/init.js', 'src/styles.css',
    // dev-tools/ 是本地 gitignore 目录，干净检出里不存在；缺了就跳过，
    // 不能让整个变异套件在 readFileSync 阶段就崩掉（那样一条守卫都跑不到）。
    ].filter(f => fs.existsSync(f));
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
// 阅读器源码已拆分：这一项换成全部 reader 模块的拼接源码（变异锚点照旧唯一匹配）。
ORIG['src/modules/pdf/document_reader.js'] = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-io-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, ORIG[f], 'utf8');
}

const M = [
    {
        label: 'md5 模块未接入',
        file: 'src-tauri/src/lib.rs', expect: 'md5 模块已接入并用于文件哈希',
        from: 'mod md5;', to: '// mod md5;',
    },
    {
        label: '摘要输出漏掉小端换字节',
        file: 'src-tauri/src/md5.rs', expect: 'MD5 摘要按小端字节序输出',
        from: 'word.swap_bytes()', to: 'word',
    },
    {
        label: 'file_read_with_hash 不再回传字节',
        file: 'src-tauri/src/lib.rs', expect: 'file_read_with_hash 以 binary IPC 回传字节',
        from: 'Response::new(bytes)', to: 'Response::new(Vec::new())',
    },
    {
        label: 'file_hash_take 不再校验 mtime',
        file: 'src-tauri/src/lib.rs', expect: 'file_hash_take 重新 stat 并校验 size + mtime',
        from: 'entry.mtime_ms == file_mtime_ms(&meta)', to: 'true',
    },
    {
        label: '哈希缓存容量被改小',
        file: 'src-tauri/src/lib.rs', expect: '缓存 key 含路径，且有容量上限',
        from: 'FILE_HASH_CACHE_MAX: usize = 128', to: 'FILE_HASH_CACHE_MAX: usize = 8',
    },
    {
        label: '路径 deny 列表删掉 .ssh',
        file: 'src-tauri/src/lib.rs', expect: '自定义 command 自带路径校验',
        from: '"ebwebview", ".ssh", ".aws", ".gnupg"', to: '"ebwebview", ".aws", ".gnupg"',
    },
    {
        label: '新命令未注册',
        file: 'src-tauri/src/lib.rs', expect: '原生读取 / 哈希 / 转换 / 流服务命令已注册到 generate_handler',
        from: '            file_hash_take,\n', to: '',
    },
    {
        label: 'Word 路径入口不再读文件',
        file: 'src-tauri/src/lib.rs', expect: 'Word 新旧入口共用同一转换实现',
        from: 'office_convert_docx_impl(&bytes, &file_name, &file_md5, &app)', to: 'Err("no bytes".to_string())',
    },
    {
        label: '旧 Word 字节命令被删掉',
        file: 'src-tauri/src/lib.rs', expect: '旧 Word 字节命令保留作回退',
        from: 'async fn office_convert_docx_to_pdf_bytes(', to: 'async fn office_convert_docx_bytes_removed(',
    },
    {
        label: '前端不再优先走原生读取',
        file: 'src/main.js', expect: '前端优先走原生读取命令',
        from: "invoke('file_read_with_hash'", to: "invoke('file_read_removed'",
    },
    {
        label: '前端不再校验哈希格式',
        file: 'src/main.js', expect: '前端取回哈希并校验 32 位小写十六进制',
        from: "const md5 = await core.invoke('file_hash_take', { path: filePath });\n                if (typeof md5 === 'string' && /^[0-9a-f]{32}$/.test(md5)) {",
        to: "const md5 = await core.invoke('file_hash_take', { path: filePath });\n                if (typeof md5 === 'string') {",
    },
    {
        label: '前端回退路径被删掉',
        file: 'src/main.js', expect: '前端保留完整回退',
        from: 'main_file_md5(bytes, filePath)', to: 'main_calculate_md5(bytes)',
    },
    {
        label: '某一处读取路径不再走统一入口',
        file: 'src/main.js', expect: '四处读取路径统一走 main_get_pdf_source',
        from: 'await main_get_pdf_source(folder.reloadPath)', to: 'await fs.readFile(folder.reloadPath)',
    },
    {
        label: '文件属性路径绕过统一读取入口（192MB 又整份过 IPC）',
        file: 'src/main.js', expect: '四处读取路径统一走 main_get_pdf_source',
        from: 'const source = await main_get_pdf_source(filePath);',
        to: 'const source = { data: new Uint8Array(0), size: 0 };',
    },
    // —— 阶段 B：loopback 流服务 / 后台哈希（新守卫的变异证明）——
        {
            label: '流服务不再只监听 loopback',
            file: 'src-tauri/src/pdf_stream.rs', expect: '流服务只监听 loopback 且带一次性 token',
            from: 'TcpListener::bind("127.0.0.1:0")', to: 'TcpListener::bind("0.0.0.0:0")',
        },
        {
            label: '流服务不再返回 206（pdf.js Range 失效）',
            file: 'src-tauri/src/pdf_stream.rs', expect: '流服务支持 Range 206 且暴露 Accept-Ranges',
            from: '"206 Partial Content"', to: '"200 OK"',
        },
        {
            label: '流服务不再校验 token（任何 token 都拿到文件）',
            file: 'src-tauri/src/pdf_stream.rs', expect: '流服务校验 token 且只服务登记的那一份文件',
            from: 'let registered = tokens().lock().ok().and_then(|m| m.get(&token).cloned());',
            to: 'let registered = tokens().lock().ok().and_then(|m| m.values().next().cloned());',
        },
        {
            label: 'Keep-Alive 被关回每请求断连（每次 Range 都重新握手）',
            file: 'src-tauri/src/pdf_stream.rs', expect: '流服务支持 Keep-Alive（连接复用，不再每 Range 请求建连）',
            from: '"Connection: keep-alive\\r\\nKeep-Alive: timeout=30, max=200\\r\\n\\r\\n"',
            to: '"Connection: close\\r\\nKeep-Alive: timeout=30, max=200\\r\\n\\r\\n"',
        },
        {
            label: '全局单监听退回每文件绑定',
            file: 'src-tauri/src/pdf_stream.rs', expect: '流服务是全局单监听端口（不再每文件一个 listener）',
            from: 'static PORT: OnceLock<u16> = OnceLock::new();',
            to: 'static PORT_PER_FILE: OnceLock<u16> = OnceLock::new();',
        },
        {
            label: '零拷贝失败后不再回退缓冲复制（大文件 body 直接截断）',
            file: 'src-tauri/src/pdf_stream.rs', expect: 'Windows 走 TransmitFile 零拷贝发送（失败回退缓冲复制）',
            from: 'copy_buffered(stream, &mut file, len - off, sent)?;', to: '',
        },
        {
            label: '后台哈希不再用 spawn_blocking（冻住 UI）',
            file: 'src-tauri/src/lib.rs', expect: '哈希改为独立后台命令',
            // 锚点必须唯一：legacy_cleanup_run 也用了 tauri::async_runtime::spawn_blocking，
            // 裸串会出现 2 次并让变异自检自己报错。锚在 file_hash_compute 的函数体内。
            from: 'let t0 = std::time::Instant::now();\n    tauri::async_runtime::spawn_blocking',
            to: 'let t0 = std::time::Instant::now();\n    tauri::async_runtime::spawn',
        },
        {
            label: 'CSP 不再放行 loopback 流地址',
            file: 'src-tauri/tauri.conf.json', expect: 'CSP 放行 loopback 流地址',
            from: 'http://127.0.0.1:*', to: '',
        },
        {
            label: '来源 helper 不再优先 URL',
            file: 'src/main.js', expect: '来源 helper 优先 URL',
            from: "invoke('file_stream_start'", to: "invoke('file_stream_removed'",
        },
        {
            label: '哈希不再回填 fileMd5（缓存 id 会漂移）',
            file: 'src/main.js', expect: '后台哈希完成后回填 fileMd5',
            from: 'hashPromise.then(async (md5) => {', to: 'Promise.resolve(null).then(async (md5) => {',
        },
    {
        label: 'Word 不再优先按路径转换',
        file: 'src/main.js', expect: 'Word 优先按路径转换，字节命令只在回退分支',
        from: "await invoke('office_convert_docx_to_pdf_path'", to: "await invoke('office_convert_docx_removed'",
    },
    {
        label: 'Word 回退分支不再 Array.from',
        file: 'src/main.js', expect: 'Word 优先按路径转换，字节命令只在回退分支',
        from: 'if (!nativeRead) fileDataForConvert = Array.from(uint8Array)', to: 'fileDataForConvert = []',
    },
    {
        label: 'Rust 测试向量被改坏',
        file: 'src-tauri/src/md5.rs', expect: '向量 n=55 与 node:crypto 一致',
        from: '2e9bb1851f0009cb337c0bde4ee97c79', to: '00000000000000000000000000000000',
    },
    // —— S1：渲染线程回退原因回报 / S2：哈希缓存命中——
    {
        label: '渲染线程回退不再留原因（真机永远不知道为何走主线程）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '渲染线程回退原因被记录，且探针可读',
        from: 'this._render_fallback_reasons.push({', to: 'this._render_fallback_unused.push({',
    },
    {
        label: '首帧渲染路径不再记录（探针无从判断走了哪条路）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '渲染线程回退原因被记录，且探针可读',
        from: "this._vp_first_render_path = page_data._vp_render_path || 'main';",
        to: "this._vp_first_render_path_x = page_data._vp_render_path || 'main';",
    },
    {
        label: 'hash compute 不查会话缓存（每次重开都重算 MD5）',
        file: 'src-tauri/src/lib.rs', expect: 'file_hash_compute 命中会话缓存（size + mtime 相符即返回，不读盘）',
        from: '                    return Ok(entry.hash.clone());',
        to: '',
    },
    {
        label: 'worker 把 URL 字符串直接交给 pdf.js（window.location 崩）',
        file: 'src/modules/pdf/render-worker.js', expect: 'worker 传 URL 对象（字符串会触发 pdf.js 读 window.location，worker 无 window）',
        from: 'url: new URL(msg.url), disableStream: true', to: 'url: msg.url, disableStream: true',
    },
    {
        label: 'accept 出的子 socket 没设回阻塞（大文件 body 截断）',
        file: 'src-tauri/src/pdf_stream.rs',
        expect: 'accept 出的子 socket 显式设回阻塞（否则大文件 body 截断 → ERR_CONTENT_LENGTH_MISMATCH）',
        from: 'let _ = stream.set_nonblocking(false);', to: 'let _ = stream.set_nonblocking(true);',
    },
    {
        label: 'Range 满足不了时冒充 200（pdf.js 记账错位 → 文档倒过来）',
        file: 'src-tauri/src/pdf_stream.rs',
        expect: 'Range 满足不了时回 416（绝不拿整份 200 冒充一个分片）',
        from: '"HTTP/1.1 416 Range Not Satisfiable\\r\\n', to: '"HTTP/1.1 200 OK\\r\\n',
    },
    {
        label: '无 Range 头不再回整份（pdf.js 拿不到 Content-Length → 打不开）',
        file: 'src-tauri/src/pdf_stream.rs',
        expect: '「无 Range 头」仍回整份 200（pdf.js 靠 Content-Length 定位 xref）',
        from: '(None, _) => (0, size.saturating_sub(1), "200 OK"),',
        to: '(None, _) => (0, 0, "206 Partial Content"),',
    },
    {
        label: '系统字体补全的提示分支被删（防御性日志也没了）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '系统字体相关的提示只记一次（不刷屏，也不埋掉真回退）',
        from: "if (reason === 'system-font-fallback-opted-in') {",
        to: "if (false) {",
    },
    {
        label: 'unhandledrejection 兜底被改成只读 reason（真取消异常不再被兜）',
        file: 'src/init.js',
        expect: 'RenderingCancelledException 被兜掉（不再刷 Uncaught）',
        from: 'const r = e.reason;', to: 'const r = {};',
    },
    {
        label: 'unhandledrejection 兜底放宽到吞所有拒绝（真 bug 被埋）',
        file: 'src/init.js',
        expect: '其它拒绝不被兜（真 bug 照常上报）',
        from: "if (r && r.name === 'RenderingCancelledException') e.preventDefault();",
        to: 'e.preventDefault();',
    },
    {
        label: 'unhandledrejection 兜底被删掉（pdf.js 取消异常刷屏）',
        file: 'src/init.js',
        expect: 'init.js 里注册了 unhandledrejection 兜底',
        from: "window.addEventListener('unhandledrejection', (e) => {", to: 'window.addEventListener.__noop && ((e) => {',
    },
    {
        label: '缩略图渲染不再显式 annotationMode:0（缩略图需要它）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '缩略图渲染显式 annotationMode:0（缩略图不需要批注图形）',
        from: 'transform: [1, 0, 0, 1, offset_x, offset_y],\n                annotationMode: 0',
        to: 'transform: [1, 0, 0, 1, offset_x, offset_y]',
    },
    {
        label: 'verbosity 被调回 WARNINGS（pdf.js 告警刷屏回来了）',
        file: 'src/main.js',
        expect: 'pdfjsLib 就绪时取 ERRORS',
        from: "return typeof lvl?.ERRORS === 'number' ? lvl.ERRORS : 0;",
        to: "return typeof lvl?.WARNINGS === 'number' ? lvl.WARNINGS : 1;",
    },
    {
        label: '主线程 getDocument 漏设一处 verbosity（pdf.js 告警刷屏）',
        file: 'src/main.js',
        expect: '三处 getDocument 都设 verbosity（pdf.js 告警刷屏的唯一闸门）',
        from: 'verbosity: pdfjs_verbosity(),\n                    // Word 转换产物也可能走 URL 路径：同样把分片调大，避免上千次小请求',
        to: '                    // Word 转换产物也可能走 URL 路径：同样把分片调大，避免上千次小请求',
    },
    {
        label: 'verbosity 改成顶层常量（module 求值时 pdfjsLib 还没加载，永远拿兜底）',
        file: 'src/main.js',
        expect: 'verbosity 用函数取（不能是顶层常量：module 求值时 pdfjsLib 还没加载）',
        from: 'function pdfjs_verbosity() {', to: 'const PDFJS_VERBOSITY = 0; function pdfjs_verbosity() {',
    },
    {
        label: 'verbosity helper 去掉兜底（pdfjsLib 未就绪时抛异常）',
        file: 'src/main.js',
        expect: 'pdfjsLib 缺失时回退 0 而不是抛',
        from: 'const lvl = window.pdfjsLib?.VerbosityLevel;', to: 'const lvl = window.pdfjsLib.VerbosityLevel;',
    },
    {
        label: '主线程 disableAutoFetch 改成 true（显示车道退回按需，翻页才拉字节）',
        file: 'src/main.js',
        expect: '主线程三处 getDocument 都是 disableAutoFetch:false（显示车道全量加载）',
        // 改一处即可：守卫数 ===3，少一处就红
        from: '                    disableAutoFetch: false,\n                    useSystemFonts: false,',
        to: '                    disableAutoFetch: true,\n                    useSystemFonts: false,',
    },
    {
        label: '渲染线程默认 disableAutoFetch 被改回 true（预取/旧路径失去默认口径）',
        file: 'src/modules/pdf/render-worker.js',
        expect: '预取 worker 按 onDemand 覆盖为 disableAutoFetch:true（默认仍 false）',
        from: 'disableAutoFetch: false,', to: 'disableAutoFetch: true,',
    },
    {
        label: '预取车道的 onDemand 覆盖被去掉（预取也全量拉全文，双份内存）',
        file: 'src/modules/pdf/render-worker.js',
        expect: '预取 worker 按 onDemand 覆盖为 disableAutoFetch:true（默认仍 false）',
        from: 'if (msg.onDemand === true) open_options.disableAutoFetch = true;',
        to: 'if (false) open_options.disableAutoFetch = true;',
    },
    {
        label: '去掉 disableStream（pdf.js 关掉全量加载，首屏被整份读阻塞）',
        file: 'src/main.js',
        expect: '保留 disableStream:true（否则全量加载被 pdf.js 关掉、首屏被整份读取阻塞）',
        from: 'url: pdfUrl, disableStream: true', to: 'url: pdfUrl',
    },
    {
        label: 'Rust 侧删掉 file_stream_progress 命令（诊断/探针没数据源）',
        file: 'src-tauri/src/lib.rs',
        expect: 'Rust 侧保留 file_stream_progress',
        from: 'fn file_stream_progress(path: String)', to: 'fn file_stream_progress_removed(path: String)',
    },
    {
        label: 'Rust 侧不再注册 file_stream_progress_raw（探针读不到未钳制真值）',
        file: 'src-tauri/src/lib.rs',
        expect: 'Rust 侧保留 file_stream_progress',
        from: '            file_stream_progress_raw,\n', to: '',
    },
    {
        label: '流服务不再累加已推送字节（进度永远不动）',
        file: 'src-tauri/src/pdf_stream.rs',
        expect: '流服务统计已推送字节（progress 的真值来源）',
        // 两处 fetch_add（零拷贝 + 缓冲复制）只删缓冲复制这一处：守卫要求两条路径都计数
        from: '        left -= n as u64;\n        // 进度：写出去多少就记多少。Relaxed 足够——只是给 UI 看的估值。\n        sent.fetch_add(n as u64, Ordering::Relaxed);',
        to: '        left -= n as u64;',
    },
    {
        label: '前端进度小字被塞回来（轮询入口复活）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '前端不再有全文加载进度轮询',
        // 反向守卫的变异：把已删除的调用插回首屏渲染完成处。锚点带缩进 + 相邻语句，
        // 因为 `_pending_first_render = false` 在打开超时兜底里还有一处（缩进不同）。
        from: '            this._pending_first_render = false;\n            this._hide_reader_loading();',
        to: '            this._pending_first_render = false;\n            this._hide_reader_loading();\n            this._start_full_load_progress(this._active_folder?.reloadPath);',
    },
    {
        label: '进度小字的样式规则被塞回来',
        file: 'src/styles.css',
        expect: '进度小字的样式规则已删除',
        from: '@keyframes fadeIn {',
        to: '.dr-full-load-progress { pointer-events: none; }\n@keyframes fadeIn {',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const src = ORIG[m.file];
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    fs.writeFileSync(path.join(tmpDir, m.file), src.replace(m.from, m.to), 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(path.join(tmpDir, m.file), src, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
