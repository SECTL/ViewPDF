//! 本地 PDF 字节流服务 —— 给 pdf.js 的 URL 加载路径用（阶段 B 优化）。
//!
//! 为什么需要：主线程 `getDocument({ data })` 必须把整份文件作为一次 IPC 载荷从
//! Rust 进程搬进 WebView，实测 192MB 要 5.1 秒（见 dev-tools/perf/）。改成
//! `getDocument({ url })` 后，pdf.js 用自己的 worker 经 loopback HTTP 按需拉取：
//! 首屏只需 XRef + 首页内容，其余按页滚动时流式加载，完全不占 IPC 大载荷。
//!
//! 安全性：
//! - 只监听 127.0.0.1（随机端口）
//! - 每个 URL 带一次性 token，且只能取当前登记的这一份文件
//! - 路径由 Rust 侧 allowed_doc_path 校验后才登记，前端不能指定任意路径

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread;

const MAX_HEADER_BYTES: usize = 16 * 1024;

/// 一个正在服务的文件。Drop/close 后线程会在下一个 accept 退出。
pub struct PdfStreamServer {
    pub url: String,
    /// 文件总长（登记那一刻的 size），进度查询用
    pub total: u64,
    /// 已推送出去的字节数（所有连接累加）。`disableAutoFetch:false` 时 pdf.js
    /// 会把整份文档按 chunk 拉完，这个计数器就是「全量加载进度」的真值。
    pub sent: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
}

impl PdfStreamServer {
    pub fn start(path: &Path) -> Result<Self, String> {
        let size = std::fs::metadata(path)
            .map_err(|e| format!("读取文件属性失败: {}", e))?
            .len();
        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("启动本地流服务失败: {}", e))?;
        let port = listener.local_addr()
            .map_err(|e| format!("获取端口失败: {}", e))?
            .port();
        let token = uuid::Uuid::new_v4().to_string();
        let url = format!("http://127.0.0.1:{}/{}/document.pdf", port, token);
        let stop = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&stop);
        let file = path.to_path_buf();
        // 发送进度计数器：每个连接线程都往同一个计数上加
        let sent = Arc::new(AtomicU64::new(0));
        // 线程里用的副本：Arc::clone 后 move 进 closure，原值留给结构体
        let sent_thread = Arc::clone(&sent);
        // token 只在 accept 线程里校验请求用，前端拿到的 URL 已含它；结构体不再持有副本
        let server_token = token;

        thread::Builder::new()
            .name("vp-pdf-stream".into())
            .spawn(move || {
                // 非阻塞 accept：每 200ms 看一次停止旗标，关文档时能及时退出
                let _ = listener.set_nonblocking(true);
                while !flag.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            // 关键：accept 出来的 socket **必须显式设回阻塞**。
                            // Windows 上子 socket 会继承 listener 的非阻塞标志，
                            // 于是写出循环在 socket 缓冲区填满后立刻拿到 WouldBlock
                            // → 提前 return → 连接带着未写完的 body 关闭 →
                            // Chromium 报 ERR_CONTENT_LENGTH_MISMATCH（200/206 都中招，
                            // 192MB 满量流必现，小文件因缓冲区吸收而侥幸通过）。
                            // 设回阻塞后 write_all 才会做真正的背压等待。
                            let _ = stream.set_nonblocking(false);
                            let f = file.clone();
                            let t = server_token.clone();
                            let sz = size;
                            let counter = Arc::clone(&sent_thread);
                            thread::spawn(move || {
                                let _ = handle_client(stream, &f, &t, sz, &counter);
                            });
                        }
                        Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(std::time::Duration::from_millis(100));
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|e| format!("启动流服务线程失败: {}", e))?;

        Ok(Self { url, total: size, sent, stop })
    }

    pub fn url(&self) -> &str { &self.url }

    /// 已推送字节数（跨连接累加）——「全量加载进度」的真值
    pub fn sent(&self) -> u64 { self.sent.load(Ordering::Relaxed) }
}

impl Drop for PdfStreamServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn read_request(stream: &mut TcpStream) -> std::io::Result<String> {
    let mut buf = Vec::with_capacity(2048);
    let mut tmp = [0u8; 2048];
    while buf.len() < MAX_HEADER_BYTES {
        let n = stream.read(&mut tmp)?;
        if n == 0 { break; }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") { break; }
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn header_value(req: &str, name: &str) -> Option<String> {
    let mut lower = name.to_ascii_lowercase();
    lower.push(':');
    for line in req.lines() {
        if let Some(v) = line.to_ascii_lowercase().strip_prefix(&lower) {
            return Some(v.trim().to_string());
        }
    }
    None
}

/// 解析 Range: bytes=S-E / bytes=S- 。E 省略时为文件末字节。
///
/// 返回 `None` 表示**满足不了**（畸形 / 越界 / 多段 / 后缀区间），调用方必须回
/// 416 —— 绝不能回整份 200：pdf.js 会把整个 body 当成请求的那一段记账，
/// 之后每次读取都平移 S 字节，xref/对象全部错位（真机：部分 PDF 打开后是倒的）。
fn parse_range(value: &str, size: u64) -> Option<(u64, u64)> {
    let v = value.trim();
    let spec = v.strip_prefix("bytes=").or_else(|| v.strip_prefix("Bytes="))?;
    if spec.contains(',') { return None; } // 多段范围不处理：pdf.js 只发单段
    let mut it = spec.splitn(2, '-');
    let a: u64 = it.next()?.parse().ok()?;
    let b: Option<u64> = it.next().and_then(|s| if s.is_empty() { None } else { s.parse().ok() });
    if a >= size { return None; }
    let end = b.unwrap_or(size - 1).min(size - 1);
    if end < a { return None; }
    Some((a, end))
}

fn handle_client(mut stream: TcpStream, path: &Path, token: &str, size: u64,
                 sent: &AtomicU64) -> std::io::Result<()> {
    // 只给**读请求头**设超时：客户端连上后不发字节（进程挂起/半开连接）时，
    // 否则这个线程会永久停在 read 上，直到进程退出。绝不能给写设超时 ——
    // 写出阶段的阻塞是客户端背压，正是 192MB 不被截断所依赖的机制。
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(10)));
    let req = read_request(&mut stream)?;
    let first = req.lines().next().unwrap_or("");
    let mut parts = first.split_whitespace();
    let method = parts.next().unwrap_or("");
    let uri = parts.next().unwrap_or("");

    // token 必须在路径段里；只服务 /<token>/document.pdf
    let valid = uri.split('?').next().unwrap_or("").contains(&format!("/{}/document.pdf", token));
    if (method != "GET" && method != "HEAD") || !valid {
        // 非法 token / 错误方法属于信任边界事件，必须留痕（warn）
        log::warn!("[pdf-stream] 拒绝请求 method={} uri={}（token 不匹配或方法不允许）", method, uri);
        let body = b"not found";
        write!(
            stream,
            "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
            body.len()
        )?;
        stream.write_all(body)?;
        return Ok(());
    }

    // Range 必须细看「有没有这个头」和「这个头能不能满足」——两者曾经的答案都是
    // "回整份文件 + 200"，那是错的：
    //   * 没有 Range 头 → 回整份 200 是对的（Content-Length 必须是真实总长，
    //     pdf.js 靠它定位 xref，getDocument({url}) 没有 length 参数）。
    //   * 有 Range 头却回 200 整份 → pdf.js 的 range reader 把整个 body 当成
    //     "bytes=A-B 这一段"记账（它只对 206 解析 Content-Range），于是之后每次
    //     读取都平移 A 字节，xref/对象全部错位 → 页面内容与朝向错乱。
    //     真机表现：**部分** PDF 打开后文档是倒的，同文档里已缓存正确的页又正常。
    // 所以满足不了就必须给 416，让 pdf.js 的 onError 走显式失败，而不是静默错位。
    let range_raw = header_value(&req, "Range");
    let range = range_raw.as_deref().and_then(|v| parse_range(v, size));
    let (start, end, status) = match (range_raw.as_deref(), range) {
        (_, Some((a, b))) => (a, b, "206 Partial Content"),
        // 无 Range：返回完整文件，Content-Length 必须是真实总长
        (None, _) => (0, size.saturating_sub(1), "200 OK"),
        // 有 Range 但满足不了（畸形 / 越界 / 多段 / 后缀区间不支持）
        (Some(r), None) => {
            log::warn!("[pdf-stream] Range 无法满足: {} (size={})", r, size);
            let body = format!("Range not satisfiable: {} (size {})\r\n", r, size);
            write!(stream,
                "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Type: text/plain\r\nAccept-Ranges: bytes\r\nContent-Range: bytes */{}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
                size, body.len())?;
            stream.write_all(body.as_bytes())?;
            return Ok(());
        }
    };
    let len = end - start + 1;
    // 每个 Range 记一条 debug：排查「pdf.js 一直空转 / 首屏卡住」时能看出它到底在取哪些字节。
    // debug 级在正常运行不写盘；排查时把日志级别调到 Debug 即可。
    log::debug!("[pdf-stream] {} bytes={}-{} len={} status={}", path.display(), start, end, len, status);

    let mut headers = format!(
        "HTTP/1.1 {}\r\nContent-Type: application/pdf\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length\r\nConnection: close\r\n",
        status, len
    );
    if range.is_some() {
        headers.push_str(&format!("Content-Range: bytes {}-{}/{}\r\n", start, end, size));
    }
    headers.push_str("\r\n");
    stream.write_all(headers.as_bytes())?;

    if method == "HEAD" { return Ok(()); }

    // 按范围读文件并流式写出（分块，避免一次把整份 192MB 读进内存）
    let mut file = std::fs::File::open(path).map_err(|e| {
        log::error!("[pdf-stream] 打开文件失败 {}: {}", path.display(), e);
        e
    })?;
    use std::io::Seek;
    file.seek(std::io::SeekFrom::Start(start)).map_err(|e| {
        log::error!("[pdf-stream] seek {} 到 {} 失败: {}", path.display(), start, e);
        e
    })?;
    let mut buf = [0u8; 256 * 1024];
    let mut left = len;
    while left > 0 {
        let want = buf.len().min(left as usize);
        let n = file.read(&mut buf[..want])?;
        if n == 0 { break; }
        stream.write_all(&buf[..n]).map_err(|e| {
            // 客户端取消读取（pdf.js cancel / 用户翻页）会导致 broken pipe，属预期，记 debug
            log::debug!("[pdf-stream] 写出中断 {} ({}): {}", path.display(), start, e);
            e
        })?;
        left -= n as u64;
        // 进度：写出去多少就记多少。用 Relaxed 足够——只是一个给 UI 看的估值，
        // 不需要与别的原子量建立 happens-before。
        sent.fetch_add(n as u64, Ordering::Relaxed);
    }
    let _ = stream.flush();
    Ok(())
}

// ==================== 压力 / 边界测试（真实起服务 + 真实 TCP 请求） ====================
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// 推送进度：读出多少字节，sent 就该是多少。
    ///
    /// 这条守着 `disableAutoFetch:false` 的「全量加载」进度条——计数器只在
    /// 真正 write_all 成功之后才加，所以它不会虚报（客户端中途取消时少算，
    /// 但绝不会多算）。UI 拿 sent/total 做百分比，超过 100% 会被 clamp。
    #[test]
    fn sent_counter_reflects_bytes_actually_pushed() {
        let total = 512 * 1024usize;
        let path = sample_file(total);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();
        assert_eq!(srv.sent(), 0, "未发任何东西前应为 0");

        let (_, resp) = request(srv.url(), &token, Some("bytes=0-1023"), false);
        assert_eq!(body(&resp).len(), 1024);
        assert_eq!(srv.sent(), 1024, "发 1KB 后就该记 1KB");

        // 再来一个连续区间，计数器应累加而不是复位
        let (_, resp2) = request(srv.url(), &token, Some("bytes=0-2047"), false);
        assert_eq!(body(&resp2).len(), 2048);
        assert_eq!(srv.sent(), 1024 + 2048, "计数器应跨连接累加");

        assert_eq!(srv.total, total as u64, "total 必须是登记时的真实文件大小");
        std::fs::remove_file(path).unwrap();
    }

    /// 客户端中途取消时，计数器只记真正写出去的部分（不虚报进度）。
    #[test]
    fn sent_counter_does_not_overreport_when_client_cancels() {
        let total = 512 * 1024usize;
        let path = sample_file(total);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();

        // 请求全量但立刻关连接：服务端写出会失败在某一处
        {
            use std::net::TcpStream;
            let hostport = srv.url().trim_start_matches("http://").split('/').next().unwrap().to_string();
            let mut s = TcpStream::connect(&hostport).unwrap();
            let req = format!("GET /{}/document.pdf HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n", token, hostport);
            let _ = s.write_all(req.as_bytes());
            drop(s);   // 立刻断开
        }
        // 给写出线程一点时间撞上 broken pipe
        std::thread::sleep(std::time::Duration::from_millis(400));

        assert!(srv.sent() <= total as u64,
            "取消后计数器 {} 不应超过文件大小 {}", srv.sent(), total);
        assert!(srv.sent() < total as u64,
            "连接被断开，不可能把 {} 字节全部推出", total);
        std::fs::remove_file(path).unwrap();
    }

    /// 从 `http://127.0.0.1:<port>/<token>/document.pdf` 里取 token
    fn url_token(url: &str) -> &str {
        url.split('/').nth(3).unwrap_or("")
    }

    fn sample_file(size: usize) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("vp-stream-{}.pdf", uuid::Uuid::new_v4()));
        let data: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
        std::fs::write(&p, &data).unwrap();
        p
    }

    /// 发一个真实 HTTP 请求，返回 (状态码行, 全部响应字节)
    fn request(url: &str, token: &str, range: Option<&str>, bad_token: bool) -> (String, Vec<u8>) {
        let addr = url.trim_start_matches("http://").split('/').next().unwrap();
        let mut s = TcpStream::connect(addr).unwrap();
        let t = if bad_token { "wrong-token" } else { token };
        let mut req = format!(
            "GET /{}/document.pdf HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
            t, addr
        );
        if let Some(r) = range { req.push_str(&format!("Range: {}\r\n", r)); }
        req.push_str("\r\n");
        s.write_all(req.as_bytes()).unwrap();
        
        let mut out = Vec::new();
        s.read_to_end(&mut out).unwrap();
        let status = String::from_utf8_lossy(&out[..out.iter().position(|b| *b == b'\n').unwrap_or(out.len())])
            .trim().to_string();
        (status, out)
    }

    fn body(resp: &[u8]) -> &[u8] {
        let at = resp.windows(4).position(|w| w == b"\r\n\r\n").unwrap() + 4;
        &resp[at..]
    }

    #[test]
    fn range_parsing_extremes() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_range("bytes=0-99999", 1000), Some((0, 999)));   // 上界钳制
        assert_eq!(parse_range("bytes=999-0", 1000), None);                 // 倒置
        assert_eq!(parse_range("bytes=1000-", 1000), None);                 // 起点越界
        assert_eq!(parse_range("bytes=0-0", 1), Some((0, 0)));              // 单字节
        assert_eq!(parse_range("bytes=0-", 0), None);                       // 空文件
        assert_eq!(parse_range("bytes=0-1,3-4", 1000), None);              // 多段不支持
        assert_eq!(parse_range("bytes=abc-def", 1000), None);              // 非法
        assert_eq!(parse_range("items=0-1", 1000), None);                  // 错误单位
        assert_eq!(parse_range("bytes=18446744073709551616-", 1000), None);// u64 溢出
    }

    #[test]
    fn header_lookup_is_case_insensitive() {
        let req = "GET /x HTTP/1.1\r\nHost: a\r\nRaNge: bytes=10-19\r\n\r\n";
        assert_eq!(header_value(req, "Range"), Some("bytes=10-19".into()));
        assert_eq!(header_value(req, "Content-Length"), None);
    }

    #[test]
    fn serves_exact_ranges_and_rejects_bad_token() {
        let path = sample_file(4096);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();

        let (status, resp) = request(srv.url(), &token, Some("bytes=100-199"), false);
        assert!(status.contains("206"), "{}", status);
        assert!(String::from_utf8_lossy(&resp).contains("Content-Range: bytes 100-199/4096"));
        assert_eq!(body(&resp).len(), 100);
        for (i, b) in body(&resp).iter().enumerate() { assert_eq!(*b, ((i + 100) % 251) as u8); }

        let (_, resp2) = request(srv.url(), &token, None, false);
        assert!(String::from_utf8_lossy(&resp2).contains("200 OK"));
        // 无 Range 头 → 整份全量，Content-Length 即真实总长
        assert_eq!(body(&resp2).len(), 4096);

        let (status3, _) = request(srv.url(), &token, None, true);
        assert!(status3.contains("404"), "{}", status3);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn survives_malformed_ranges_and_concurrent_burst() {
        let path = sample_file(1024 * 1024);   // 1MB
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();

        // 畸形 / 越界 Range 必须回 **416**，绝不能回整份 200。
        // 曾经这里断言的是"200 或 206"——那正是真机 bug：pdf.js 会把整个 body
        // 当成请求的那一段记账，之后每次读取都平移 S 字节，xref/对象全部错位，
        // 表现为「部分 PDF 打开后文档是倒的，同文档里已缓存正确的页又正常」。
        for bad in ["bytes=abc-def", "bytes=99999999-", "bytes=50-10", "bytes=0-1,2-3", "bytes=-500"] {
            let (st, r) = request(srv.url(), &token, Some(bad), false);
            let s = String::from_utf8_lossy(&r);
            assert!(st.contains("416"), "Range {} 应回 416，实际 {}", bad, st);
            assert!(s.contains(&format!("Content-Range: bytes */{}", 1024 * 1024)),
                "416 应带 Content-Range: bytes */size，实际 {}", s);
        }

        // 「没有 Range 头」仍然回整份 200（pdf.js 靠 Content-Length 定位 xref）
        let (st, r) = request(srv.url(), &token, None, false);
        assert!(st.contains("200"), "{}", st);
        assert_eq!(body(&r).len(), 1024 * 1024);

        // 并发 64 个 Range 请求：各自拿到正确分片，服务不挂
        let handles: Vec<_> = (0..64)
            .map(|i| {
                let url = srv.url().to_string();
                let t = token.clone();
                std::thread::spawn(move || {
                    let (st, r) = request(&url, &t, Some(&format!("bytes={}-{}", i * 4096, i * 4096 + 255)), false);
                    assert!(st.contains("206"), "{}", st);
                    assert_eq!(body(&r).len(), 256);
                    assert_eq!(body(&r)[0], ((i * 4096) % 251) as u8);
                })
            })
            .collect();
        for h in handles { h.join().unwrap(); }

        // 突发之后服务仍可用（证明 accept 线程没被一次错误打死）
        let (st, _) = request(srv.url(), &token, Some("bytes=0-15"), false);
        assert!(st.contains("206"));
        std::fs::remove_file(path).unwrap();
    }

    /// accepted socket 必须显式回到阻塞模式（真机 bug 的回归）。
    ///
    /// 现象：Windows 上子 socket 继承 listener 的非阻塞标志，写出循环在缓冲区
    /// 填满后立刻拿到 WouldBlock → 提前返回 → body 被截断 → Chromium 报
    /// `ERR_CONTENT_LENGTH_MISMATCH`（200 与 206 都中招；192MB 满量流必现）。
    ///
    /// 关键：光"客户端读得慢"测不出来（读得快的 helper 会把缓冲随时抽干）。
    /// 必须**先发请求、再故意不读 1.5s**，把缓冲真正填满，非阻塞模式才会在
    /// 第一个 WouldBlock 处放弃、body 远小于声明的 len。
    #[test]
    fn accepted_socket_is_blocking_slow_reader_gets_full_body() {
        use std::net::TcpStream;

        // 12MB：远超 loopback socket 缓冲区，足以把背压真正造出来
        let total = 12 * 1024 * 1024usize;
        let path = sample_file(total);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();

        let hostport = srv
            .url()
            .trim_start_matches("http://")
            .split('/')
            .next()
            .unwrap()
            .to_string();
        let mut s = TcpStream::connect(&hostport).unwrap();
        s.set_nonblocking(false).unwrap();
        let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(60)));
        let req = format!(
            "GET /{}/document.pdf HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n\r\n",
            token, hostport
        );
        s.write_all(req.as_bytes()).unwrap();

        // 关键：先请求、再**故意不读** 1.5s。服务端若跑在非阻塞 socket 上，写出缓冲区
        // 一满就 write_all → WouldBlock → 提前 return → body 被截断（真机
        // ERR_CONTENT_LENGTH_MISMATCH，页面直接打不开）。阻塞模式必须在这里做
        // 真正的背压等待。所以这个睡眠不是"慢读"，而是**触发背压**的必要条件——
        // 删掉它，非阻塞 bug 会让测试重新变绿。
        std::thread::sleep(std::time::Duration::from_millis(1500));

        let mut got = Vec::with_capacity(total);
        let mut buf = [0u8; 64 * 1024];
        loop {
            match s.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => got.extend_from_slice(&buf[..n]),
                Err(_) => break,
            }
        }

        let head_end = got
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .expect("响应头缺失");
        let head = String::from_utf8_lossy(&got[..head_end]).to_string();
        assert!(head.contains("200 OK"), "{}", head);
        assert!(
            head.contains(&format!("Content-Length: {}", total)),
            "Content-Length 应等于真实总长: {}",
            head
        );
        let body = &got[head_end + 4..];
        assert_eq!(
            body.len(),
            total,
            "body 被截断：非阻塞 socket 在背压处提前中断（真机 ERR_CONTENT_LENGTH_MISMATCH）"
        );
        std::fs::remove_file(path).unwrap();
    }
}
