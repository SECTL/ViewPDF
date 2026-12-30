//! 本地 PDF 字节流服务 —— 给 pdf.js 的 URL 加载路径用（阶段 B 优化）。
//!
//! 为什么需要：主线程 `getDocument({ data })` 必须把整份文件作为一次 IPC 载荷从
//! Rust 进程搬进 WebView，实测 192MB 要 5.1 秒（见 dev-tools/perf/）。改成
//! `getDocument({ url })` 后，pdf.js 用自己的 worker 经 loopback HTTP 按需拉取：
//! 首屏只需 XRef + 首页内容，其余按页滚动时流式加载，完全不占 IPC 大载荷。
//!
//! 架构（2026-12 优化后）：
//! - **全进程一个监听端口**（首次使用时绑定，进程存活期常驻），按 URL 里的
//!   一次性 token 路由到已登记文件。多文档/多标签共享同一端口与连接，
//!   端口与线程数不再随文档数线性增长。
//! - **HTTP Keep-Alive**：同一 TCP 连接上循环处理多个请求。pdf.js 全量加载一份
//!   138MB 文档约 65 个 Range 请求，原先每请求一次握手/挥手 + 一个新线程，
//!   这些固定开销正是「加载到 webview 慢」里除字节搬运外的剩余部分。
//! - **Windows 零拷贝发送**：`TransmitFile` 直接从文件句柄向 socket 发送，
//!   省掉「内核页缓存 → 用户缓冲 → socket 缓冲」中的用户态拷贝；
//!   失败时回退到 1MB 缓冲的普通复制，正确性不依赖零拷贝。
//!
//! 安全性：
//! - 只监听 127.0.0.1（随机端口）
//! - 每个 URL 带一次性 token，且只能取当前登记的那一份文件
//! - 路径由 Rust 侧 allowed_doc_path 校验后才登记，前端不能指定任意路径

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

const MAX_HEADER_BYTES: usize = 16 * 1024;
/// 普通复制路径的读缓冲。与 Range 分片上限同阶（4MB），1MB 是「系统调用次数
/// 减少 4 倍」与「每连接常驻内存」的折中。
const READ_BUF_BYTES: usize = 1024 * 1024;
/// Keep-Alive 空闲连接的最长等待（读下一个请求头）。到点关连接。
const KEEPALIVE_IDLE_SECS: u64 = 30;
/// 单连接最多服务多少个请求后主动关闭（防止极端长命连接累积状态）。
const KEEPALIVE_MAX_REQUESTS: u32 = 200;
/// 零拷贝单次发送上限（TransmitFile 的字节数是 u32）。只在 Windows 的
/// TransmitFile 路径使用；其它平台走普通缓冲复制，常量不参与编译。
#[cfg(windows)]
const ZERO_COPY_CHUNK: u64 = 8 * 1024 * 1024;
/// 同时服务的连接上限。每条连接是一个线程（默认 2MB 栈，普通复制路径还会拿
/// 1MB 读缓冲），没有上限时异常客户端（连上不断开、不断连）能让线程与缓冲
/// 无限累积。本地客户端只有 pdf.js，正常是个位数连接；64 足够用，也把异常
/// 情况挡在门外。超限的连接直接关掉，accept 线程继续服务。
const MAX_CONCURRENT_CONNECTIONS: usize = 64;
/// accept 连续失败多少次后才放弃监听（此时监听器是真坏了）。
/// 单次失败（客户端 RST、句柄瞬时不足）必须继续 accept：早先这里直接 break，
/// 之后整个进程再也不 accept，新连接只能堆在 backlog 里等到超时，表现为文档打不开。
const MAX_CONSECUTIVE_ACCEPT_ERRORS: u32 = 100;

/// 连接槽位计数器。
///
/// 独立成类型（而不是裸的静态原子）：单测可以用独立实例验证「封顶 / 归还 /
/// RAII」三条不变量，不必和并行运行的其它测试抢全局计数。
struct ConnLimiter {
    active: AtomicUsize,
    max: usize,
}

impl ConnLimiter {
    const fn new(max: usize) -> Self {
        Self { active: AtomicUsize::new(0), max }
    }

    /// 申请一个槽位；达到上限返回 None（调用方负责关掉这条连接）。
    fn try_acquire(&self) -> Option<ConnectionSlot<'_>> {
        // CAS 循环而不是 fetch_add + 回退：只有真正越过上限的那次会失败，
        // 不会出现「先加到 65 再减回来」的瞬时越界。
        let mut cur = self.active.load(Ordering::Relaxed);
        loop {
            if cur >= self.max {
                return None;
            }
            match self.active.compare_exchange_weak(
                cur, cur + 1, Ordering::AcqRel, Ordering::Relaxed,
            ) {
                Ok(_) => return Some(ConnectionSlot { limiter: self }),
                Err(now) => cur = now,
            }
        }
    }

    fn active(&self) -> usize {
        self.active.load(Ordering::Acquire)
    }
}

/// RAII 槽位：连接线程正常结束或 panic，Drop 都会归还计数。
struct ConnectionSlot<'a> {
    limiter: &'a ConnLimiter,
}

impl Drop for ConnectionSlot<'_> {
    fn drop(&mut self) {
        self.limiter.active.fetch_sub(1, Ordering::AcqRel);
    }
}

/// 全进程连接计数：accept 线程申请，连接线程 Drop 归还。
static CONNECTIONS: ConnLimiter = ConnLimiter::new(MAX_CONCURRENT_CONNECTIONS);

/// 一个已登记文件的全局记录：accept 出来的连接线程按 token 找到它。
struct FileEntry {
    path: PathBuf,
    size: u64,
    /// 已推送出去的字节数（所有连接累加）。`disableAutoFetch:false` 时 pdf.js
    /// 会把整份文档按 chunk 拉完，这个计数器就是「全量加载进度」的真值。
    sent: Arc<AtomicU64>,
    /// 持有这份登记的 PdfStreamServer 句柄数（start 复用同一登记时累加）。
    /// 不能用 Arc::strong_count 代替：连接线程也会克隆 Arc<FileEntry> 来服务请求，
    /// 那会把「最后一个句柄已 Drop」误判成「还有人在用」，登记永远摘不掉。
    handles: AtomicUsize,
}

/// token → 文件记录。
static TOKENS: OnceLock<Mutex<HashMap<String, Arc<FileEntry>>>> = OnceLock::new();
/// 路径 → token（同路径复用同一登记）。
static BY_PATH: OnceLock<Mutex<HashMap<PathBuf, String>>> = OnceLock::new();
/// 全局监听端口（只绑定一次）。
static PORT: OnceLock<u16> = OnceLock::new();
/// ensure_listener 的初始化互斥（PORT 的 get-then-set 有竞态）。
static LISTENER_INIT: Mutex<()> = Mutex::new(());

fn tokens() -> &'static Mutex<HashMap<String, Arc<FileEntry>>> {
    TOKENS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn by_path() -> &'static Mutex<HashMap<PathBuf, String>> {
    BY_PATH.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 确保全局监听器已启动，返回端口。
///
/// 监听线程阻塞在 accept 上、永不退出：它服务整个进程，没有「停止」语义
/// （旧实现是每文件一个监听线程 + 200ms 轮询停止旗标）。app 退出时随进程终止。
fn ensure_listener() -> Result<u16, String> {
    if let Some(port) = PORT.get() {
        return Ok(*port);
    }
    let _guard = LISTENER_INIT.lock().map_err(|e| format!("流服务初始化锁失败: {}", e))?;
    if let Some(port) = PORT.get() {
        return Ok(*port);
    }
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("启动本地流服务失败: {}", e))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("获取端口失败: {}", e))?
        .port();
    // 先确保 token 表已存在，再启动 accept 线程：连接一到就要能查到登记项。
    let _ = tokens();
    thread::Builder::new()
        .name("vp-pdf-stream".into())
        .spawn(move || {
            let mut accept_errors: u32 = 0;
            for stream in listener.incoming() {
                let stream = match stream {
                    Ok(stream) => {
                        accept_errors = 0;
                        stream
                    }
                    Err(e) => {
                        // 一次 accept 失败不能让整个流服务永久停摆（见常量注释）。
                        // 连续失败太多才认定监听器真的坏了；退避避免空转。
                        accept_errors += 1;
                        if accept_errors >= MAX_CONSECUTIVE_ACCEPT_ERRORS {
                            log::error!(
                                "[pdf-stream] accept 连续失败 {} 次，停止监听: {}",
                                accept_errors, e
                            );
                            break;
                        }
                        log::warn!("[pdf-stream] accept 失败（第 {} 次），继续监听: {}", accept_errors, e);
                        thread::sleep(std::time::Duration::from_millis(20));
                        continue;
                    }
                };
                // 关键：accept 出来的 socket **必须显式设回阻塞**。
                // Windows 上子 socket 会继承 listener 的非阻塞标志，
                // 写出循环在 socket 缓冲区填满后会立刻拿到 WouldBlock
                // → 提前 return → 连接带着未写完的 body 关闭 →
                // Chromium 报 ERR_CONTENT_LENGTH_MISMATCH（200/206 都中招，
                // 192MB 满量流必现，小文件因缓冲区吸收而侥幸通过）。
                let _ = stream.set_nonblocking(false);
                // 并发封顶：拿不到槽位只关这一条连接，accept 线程继续。
                let Some(slot) = CONNECTIONS.try_acquire() else {
                    log::warn!(
                        "[pdf-stream] 并发连接已达上限 {}（当前 {}），拒绝新连接",
                        MAX_CONCURRENT_CONNECTIONS, CONNECTIONS.active()
                    );
                    drop(stream);
                    continue;
                };
                // 用 Builder 而不是 thread::spawn：后者在线程创建失败时 panic，
                // 会把 accept 线程整个带走。失败只丢这一条连接（闭包连同
                // slot/stream 一起被丢弃，槽位自动归还）。
                let spawned = thread::Builder::new()
                    .name("vp-pdf-conn".into())
                    .spawn(move || {
                        let _slot = slot;
                        let _ = handle_client(stream);
                    });
                if let Err(e) = spawned {
                    log::warn!("[pdf-stream] 连接线程创建失败: {}", e);
                }
            }
        })
        .map_err(|e| format!("启动流服务线程失败: {}", e))?;
    let _ = PORT.set(port);
    Ok(port)
}

/// 一个正在服务的文件的句柄。Drop 时从全局登记表移除。
pub struct PdfStreamServer {
    pub url: String,
    /// 文件总长（登记那一刻的 size），进度查询用
    pub total: u64,
    /// 共享的登记项。同一路径可以被多个句柄同时持有（start 复用已有登记），
    /// Drop 靠它的引用计数判断自己是不是最后一个。
    entry: Arc<FileEntry>,
    token: String,
    path: PathBuf,
}

impl PdfStreamServer {
    pub fn start(path: &Path) -> Result<Self, String> {
        let size = std::fs::metadata(path)
            .map_err(|e| format!("读取文件属性失败: {}", e))?
            .len();
        let port = ensure_listener()?;
        let path = path.to_path_buf();

        // 同路径复用已有登记（与旧实现的语义一致：一个文件一个服务）。
        // 句柄计数在 tokens 锁内加一：与 Drop 的「减到 0 才摘除」互斥。
        let existing = by_path().lock().ok().and_then(|m| m.get(&path).cloned());
        if let Some(token) = existing {
            let entry = match tokens().lock() {
                Ok(m) => m.get(&token).cloned().map(|e| {
                    e.handles.fetch_add(1, Ordering::AcqRel);
                    e
                }),
                Err(_) => None,
            };
            if let Some(entry) = entry {
                return Ok(Self {
                    url: format!("http://127.0.0.1:{}/{}/document.pdf", port, token),
                    total: entry.size,
                    entry,
                    token,
                    path,
                });
            }
        }

        let token = uuid::Uuid::new_v4().to_string();
        let entry = Arc::new(FileEntry {
            path: path.clone(),
            size,
            sent: Arc::new(AtomicU64::new(0)),
            handles: AtomicUsize::new(1),
        });
        tokens().lock().map_err(|e| e.to_string())?.insert(token.clone(), Arc::clone(&entry));
        // 第二步失败必须回滚第一步：否则 token 表里留下一条没有句柄的登记，
        // 永远没人能摘掉它（Drop 只在构造成功后才存在）。
        if let Err(e) = by_path()
            .lock()
            .map(|mut m| { m.insert(path.clone(), token.clone()); })
        {
            if let Ok(mut m) = tokens().lock() {
                m.remove(&token);
            }
            return Err(e.to_string());
        }
        Ok(Self {
            url: format!("http://127.0.0.1:{}/{}/document.pdf", port, token),
            total: size,
            entry,
            token,
            path,
        })
    }

    pub fn url(&self) -> &str { &self.url }

    /// 已推送字节数（跨连接累加）——「全量加载进度」的真值
    pub fn sent(&self) -> u64 { self.entry.sent.load(Ordering::Relaxed) }
}

impl Drop for PdfStreamServer {
    fn drop(&mut self) {
        // 只在**最后一个**句柄消失时摘除登记。同一路径的多个句柄共享 token，
        // 先 Drop 的那个无条件 remove 会把还活着的 URL 打死（多标签打开同一文件）。
        let mut guard = tokens().lock().unwrap_or_else(|e| e.into_inner());
        // 计数在锁内递减：并发 start 的加一要么已完成（这里看到 > 1），要么被
        // 这把锁挡住、之后发现 token 已摘除而新建登记。
        if self.entry.handles.fetch_sub(1, Ordering::AcqRel) > 1 {
            return;
        }
        guard.remove(&self.token);
        drop(guard);
        if let Ok(mut m) = by_path().lock() {
            // 只删除仍指向自己的映射：并发重开同路径时新登记不能被旧句柄的 Drop 抹掉
            if m.get(&self.path).map(|t| t == &self.token).unwrap_or(false) {
                m.remove(&self.path);
            }
        }
    }
}

/// 读一个完整请求头（到 \r\n\r\n 为止）。连接被关闭时返回空串。
///
/// `pending` 保存「已从 socket 读出、但属于后续请求」的字节。Keep-Alive 连接上
/// 客户端可能把下一个请求紧跟着上一个发出，一次 read 就会把两个请求一起读进来；
/// 早先每次调用都新建缓冲，多出来的部分被直接丢弃，第二个请求永远不会被响应
/// （连接空等到读超时）。
fn read_request(stream: &mut TcpStream, pending: &mut Vec<u8>) -> std::io::Result<String> {
    let mut buf = std::mem::take(pending);
    let mut tmp = [0u8; 2048];
    loop {
        if let Some(at) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let rest = buf.split_off(at + 4);
            *pending = rest;
            return Ok(String::from_utf8_lossy(&buf).into_owned());
        }
        if buf.len() >= MAX_HEADER_BYTES { break; }
        let n = stream.read(&mut tmp)?;
        if n == 0 { break; }
        buf.extend_from_slice(&tmp[..n]);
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

/// 该请求是否希望复用连接。
/// HTTP/1.1 默认 keep-alive，`Connection: close` 才关闭；
/// HTTP/1.0 默认关闭，只有 `Connection: keep-alive` 才复用。
fn want_keep_alive(req: &str) -> bool {
    let conn = header_value(req, "Connection").unwrap_or_default();
    let conn = conn.to_ascii_lowercase();
    if conn.split(',').any(|s| s.trim() == "close") { return false; }
    let http11 = req.lines().next().map(|l| l.contains("HTTP/1.1")).unwrap_or(false);
    http11 || conn.split(',').any(|s| s.trim() == "keep-alive")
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
    // 必须有 '-'：`bytes=5` 不是范围。早先把它当开区间 `bytes=5-`，畸形头被静默满足。
    let (a_str, b_str) = spec.split_once('-')?;
    let a: u64 = a_str.parse().ok()?; // 空起点 = 后缀区间 `bytes=-500`，不支持
    if a >= size { return None; }
    // 末尾省略 = 到文件尾；末尾**畸形**（bytes=0-abc）必须返回 None，
    // 不能当成开区间把整份文件当成分片发出去。
    let end = if b_str.is_empty() {
        size - 1
    } else {
        b_str.parse::<u64>().ok()?.min(size - 1)
    };
    if end < a { return None; }
    Some((a, end))
}

fn handle_client(mut stream: TcpStream) -> std::io::Result<()> {
    // 只给**读请求头**设超时：客户端连上后不发字节（进程挂起/半开连接）时，
    // 否则这个线程会永久停在 read 上，直到进程退出。Keep-Alive 的空闲连接
    // 同样靠它回收。绝不能给写设超时 —— 写出阶段的阻塞是客户端背压，
    // 正是 192MB 不被截断所依赖的机制。
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(KEEPALIVE_IDLE_SECS)));
    let mut served: u32 = 0;
    // 同一连接复用的文件句柄（见 send_file_range）。按连接持有而不是全局共享：
    // 全局一把锁会让同一文档的并发 Range 请求互相串行。
    let mut cached_file: Option<(PathBuf, std::fs::File)> = None;
    // 同一连接上已经读过、属于后续请求的字节（见 read_request）。
    let mut pending: Vec<u8> = Vec::new();
    loop {
        let req = read_request(&mut stream, &mut pending)?;
        if req.is_empty() { break; } // 客户端关闭 / 读超时前 EOF
        let keep_alive = want_keep_alive(&req);
        let first = req.lines().next().unwrap_or("");
        let mut parts = first.split_whitespace();
        let method = parts.next().unwrap_or("");
        let uri = parts.next().unwrap_or("");

        // token 必须在路径段里；只服务 /<token>/document.pdf
        let token = uri.split('?').next().unwrap_or("")
            .trim_start_matches('/')
            .split('/')
            .next()
            .unwrap_or("")
            .to_string();
        let registered = tokens().lock().ok().and_then(|m| m.get(&token).cloned());

        let peer = stream.peer_addr().ok().map(|a| a.to_string()).unwrap_or_else(|| "-".to_string());
        let (entry, path, size) = match registered {
            Some(e) => {
                let path = e.path.clone();
                let size = e.size;
                (e, path, size)
            }
            None => {
                // 非法 token / 错误方法属于信任边界事件，必须留痕（warn）。
                // 但本地端口扫描/探针（如 IDENTIFY、空 token 的随机请求）会高频刷屏：
                // 仅对“像真实文档请求”的 GET/HEAD /document.pdf 记 warn，其余降级 debug。
                let looks_like_doc = (method == "GET" || method == "HEAD")
                    && uri.split('?').next().unwrap_or("").ends_with("/document.pdf");
                if looks_like_doc {
                    log::warn!("[pdf-stream] 拒绝请求 peer={} method={} uri={}（token 不匹配）", peer, method, uri);
                } else {
                    log::debug!("[pdf-stream] 忽略非文档探针请求 peer={} method={} uri={}（token 不匹配或方法不允许）", peer, method, uri);
                }
                let body = b"not found";
                write!(
                    stream,
                    "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
                    body.len()
                )?;
                stream.write_all(body)?;
                return Ok(());
            }
        };
        if method != "GET" && method != "HEAD" {
            log::warn!("[pdf-stream] 拒绝请求 peer={} method={} uri={}（方法不允许）", peer, method, uri);
            let body = b"method not allowed";
            write!(
                stream,
                "HTTP/1.1 405 Method Not Allowed\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\n\r\n",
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
        let len = if size == 0 { 0 } else { end - start + 1 };
        // 每个 Range 记一条 debug：排查「pdf.js 一直空转 / 首屏卡住」时能看出它到底在取哪些字节。
        // debug 级在正常运行不写盘；排查时把日志级别调到 Debug 即可。
        log::debug!("[pdf-stream] {} bytes={}-{} len={} status={}", path.display(), start, end, len, status);

        let mut headers = format!(
            "HTTP/1.1 {}\r\nContent-Type: application/pdf\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length\r\n",
            status, len
        );
        if range.is_some() {
            headers.push_str(&format!("Content-Range: bytes {}-{}/{}\r\n", start, end, size));
        }
        headers.push_str(if keep_alive {
            "Connection: keep-alive\r\nKeep-Alive: timeout=30, max=200\r\n\r\n"
        } else {
            "Connection: close\r\n\r\n"
        });
        stream.write_all(headers.as_bytes())?;

        if method != "HEAD" {
            send_file_range(&mut stream, &path, start, len, &entry.sent, &mut cached_file)?;
        }
        let _ = stream.flush();

        served += 1;
        if !keep_alive || served >= KEEPALIVE_MAX_REQUESTS {
            break;
        }
    }
    Ok(())
}

/// 把文件 [start, start+len) 写到 socket。零拷贝路径失败时静默回退普通复制。
///
/// `cached_file` 由调用方**按连接**持有：一次全量加载约 65 个 Range 请求，
/// 早先每个请求都 File::open 一次（一次 CreateFile + 一次句柄关闭），现在同一
/// 连接上只在路径变化时重开。不跨连接共享，避免一把锁把并发 Range 串行化。
fn send_file_range(stream: &mut TcpStream, path: &Path, start: u64, len: u64,
                   sent: &AtomicU64, cached_file: &mut Option<(PathBuf, std::fs::File)>)
                   -> std::io::Result<()> {
    let mut file = match cached_file.take() {
        Some((cached_path, file)) if cached_path == path => file,
        _ => {
            let file = std::fs::File::open(path).map_err(|e| {
                log::error!("[pdf-stream] 打开文件失败 {}: {}", path.display(), e);
                e
            })?;
            #[cfg(test)]
            note_file_open(path);
            file
        }
    };

    // 登记之后文件被截断/替换：Content-Length 已经发出去了，继续写只会短一截，
    // 客户端却还在等剩余字节（keep-alive 下更糟：下一个响应会被当成上一个 body
    // 的尾巴）。返回错误让 handle_client 关闭连接，客户端立刻看到截断。
    let file_len = file.metadata().map(|m| m.len()).unwrap_or(u64::MAX);
    if start.checked_add(len).map(|end| end > file_len).unwrap_or(true) {
        log::warn!(
            "[pdf-stream] 文件长度不足 {}: 需要 {}+{}，实际 {}",
            path.display(), start, len, file_len
        );
        *cached_file = Some((path.to_path_buf(), file));
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "file shrank while serving",
        ));
    }

    let result = (|| -> std::io::Result<()> {
        file.seek(SeekFrom::Start(start)).map_err(|e| {
            log::error!("[pdf-stream] seek {} 到 {} 失败: {}", path.display(), start, e);
            e
        })?;

        // 只有 Windows 的 TransmitFile 分支会推进它；其它平台整个循环被 cfg 掉，
        // mut 是非 Windows 目标上的预期未使用（不是写错）。
        #[cfg_attr(not(windows), allow(unused_mut))]
        let mut off: u64 = 0;
        #[cfg(windows)]
        {
            while off < len {
                let n = (len - off).min(ZERO_COPY_CHUNK) as u32;
                if file.seek(SeekFrom::Start(start + off)).is_err() { break; }
                match transmit_file(stream, &file, n) {
                    Ok(()) => {
                        off += n as u64;
                        sent.fetch_add(n as u64, Ordering::Relaxed);
                    }
                    // 零拷贝失败（句柄/驱动/连接异常）：回退到普通复制剩余部分。
                    // 非重叠 TransmitFile 只在整体失败时返回错误，未发送字节仍完整可读。
                    Err(e) => {
                        log::debug!("[pdf-stream] TransmitFile 失败，回退缓冲复制: {}", e);
                        break;
                    }
                }
            }
        }
        if off < len {
            file.seek(SeekFrom::Start(start + off)).map_err(|e| {
                log::error!("[pdf-stream] seek {} 到 {} 失败: {}", path.display(), start + off, e);
                e
            })?;
            copy_buffered(stream, &mut file, len - off, sent)?;
        }
        Ok(())
    })();

    // 成功失败都放回：下一次请求会先 seek 到自己的起点，句柄位置不影响正确性。
    *cached_file = Some((path.to_path_buf(), file));
    result
}

thread_local! {
    /// 普通复制路径的读缓冲按**线程**复用：早先每个 Range 请求都分配并清零
    /// 1MB。连接线程是长命的（Keep-Alive），缓冲跟着线程走正好。
    static COPY_BUF: std::cell::RefCell<Vec<u8>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// 普通复制：1MB 缓冲（按线程复用），分块读写，带背压与进度计数。
fn copy_buffered(stream: &mut TcpStream, file: &mut std::fs::File, mut left: u64,
                 sent: &AtomicU64) -> std::io::Result<()> {
    // 取出线程本地缓冲：Keep-Alive 的连接线程是长命的，缓冲跟着线程走正好。
    // 出错提前返回时缓冲丢失、下次重新分配（错误路径本就少见）。
    let mut buf = COPY_BUF.with(|cell| std::mem::take(&mut *cell.borrow_mut()));
    if buf.is_empty() {
        buf.resize(READ_BUF_BYTES, 0);
    }
    while left > 0 {
        let want = buf.len().min(left as usize);
        let n = file.read(&mut buf[..want])?;
        if n == 0 {
            // 文件在发送途中被截断：body 会比声明的 Content-Length 短。
            // 返回错误让 handle_client 关闭连接——继续 keep-alive 会让客户端
            // 空等剩余字节，并把下一个响应当成上一个 body 的尾巴。
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "file truncated during send",
            ));
        }
        stream.write_all(&buf[..n]).map_err(|e| {
            // 客户端取消读取（pdf.js cancel / 用户翻页）会导致 broken pipe，属预期，记 debug
            log::debug!("[pdf-stream] 写出中断: {}", e);
            e
        })?;
        left -= n as u64;
        // 进度：写出去多少就记多少。Relaxed 足够——只是给 UI 看的估值。
        sent.fetch_add(n as u64, Ordering::Relaxed);
    }
    COPY_BUF.with(|cell| *cell.borrow_mut() = buf);
    Ok(())
}

#[cfg(test)]
static TEST_FILE_OPENS: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();

/// 测试用：记录每个路径被 File::open 的次数（按路径隔离，并行测试互不干扰）。
#[cfg(test)]
fn note_file_open(path: &Path) {
    let map = TEST_FILE_OPENS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut m) = map.lock() {
        *m.entry(path.to_path_buf()).or_insert(0) += 1;
    }
}

#[cfg(test)]
fn file_open_count(path: &Path) -> u64 {
    TEST_FILE_OPENS
        .get()
        .and_then(|m| m.lock().ok().and_then(|m| m.get(path).copied()))
        .unwrap_or(0)
}

/// Windows 零拷贝：内核直接把文件内容送进 socket。
///
/// 调用方保证 socket 处于阻塞模式（accept 后显式设回）：这里依赖阻塞写出的
/// 背压语义，非阻塞下会立刻 WouldBlock 并截断 body。
#[cfg(windows)]
fn transmit_file(stream: &TcpStream, file: &std::fs::File, len: u32) -> std::io::Result<()> {
    use std::os::windows::io::{AsRawHandle, AsRawSocket};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Networking::WinSock::{TransmitFile, SOCKET};
    let socket = SOCKET(stream.as_raw_socket() as usize);
    let handle = HANDLE(file.as_raw_handle());
    let ok = unsafe { TransmitFile(socket, handle, len, 0, None, None, 0) };
    if ok.as_bool() {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

// ==================== 压力 / 边界测试（真实起服务 + 真实 TCP 请求） ====================
#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    /// 推送进度：读出多少字节，sent 就该是多少。
    ///
    /// 这条守着 `disableAutoFetch:false` 的「全量加载」进度条——计数器只在
    /// 真正写出成功之后才加，所以它不会虚报（客户端中途取消时少算，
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
            let hostport = hostport(srv.url());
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

    /// Keep-Alive：同一 TCP 连接上连续两个请求都要被服务。
    ///
    /// 守着「每请求新建连接」这个已修的性能问题：若响应头退回
    /// `Connection: close` 或循环只处理一个请求，第二次请求会读失败。
    #[test]
    fn keep_alive_serves_two_requests_on_one_connection() {
        let path = sample_file(64 * 1024);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();
        let mut s = TcpStream::connect(hostport(srv.url())).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();

        for i in 0..2 {
            let req = format!("GET /{}/document.pdf HTTP/1.1\r\nHost: x\r\nRange: bytes={}-{}\r\n\r\n",
                token, i * 100, i * 100 + 99);
            s.write_all(req.as_bytes()).unwrap();
            let (head, b) = read_response(&mut s);
            assert!(head.contains("206"), "第 {} 次: {}", i + 1, head);
            assert!(head.to_ascii_lowercase().contains("connection: keep-alive"),
                "第 {} 次响应应保持连接: {}", i + 1, head);
            assert_eq!(b.len(), 100, "第 {} 次 body 长度", i + 1);
        }
        std::fs::remove_file(path).unwrap();
    }

    /// 同一连接上的多个 Range 请求只 open 一次文件（句柄按连接复用）。
    ///
    /// 一次全量加载约 65 个 Range 请求：早先每个请求 File::open 一次，
    /// 现在 Keep-Alive 连接复用同一个句柄，只在路径变化时重开。
    #[test]
    fn file_handle_is_reused_across_requests_on_one_connection() {
        let path = sample_file(128 * 1024);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();
        let before = file_open_count(&path);

        let mut s = TcpStream::connect(hostport(srv.url())).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();
        for i in 0..3u64 {
            let req = format!(
                "GET /{}/document.pdf HTTP/1.1\r\nHost: x\r\nRange: bytes={}-{}\r\n\r\n",
                token, i * 1000, i * 1000 + 999
            );
            s.write_all(req.as_bytes()).unwrap();
            let (head, b) = read_response(&mut s);
            assert!(head.contains("206"), "{}", head);
            assert_eq!(b.len(), 1000);
        }

        assert_eq!(
            file_open_count(&path) - before,
            1,
            "3 个 Range 请求应只 open 1 次文件（句柄按连接复用）"
        );
        std::fs::remove_file(path).unwrap();
    }

    /// 单端口多文件：两个文档共享同一个 host:port，靠 token 区分。
    ///
    /// 守着「每文件一个监听端口」这个已修的架构问题。
    #[test]
    fn one_listener_routes_multiple_files_by_token() {
        let p1 = sample_file(8 * 1024);
        let p2 = sample_file(16 * 1024);
        let s1 = PdfStreamServer::start(&p1).unwrap();
        let s2 = PdfStreamServer::start(&p2).unwrap();
        assert_eq!(hostport(s1.url()), hostport(s2.url()),
            "两个文件必须共享同一个监听端口");
        assert_ne!(url_token(s1.url()), url_token(s2.url()), "token 必须不同");

        let t1 = url_token(s1.url()).to_string();
        let t2 = url_token(s2.url()).to_string();
        let (_, r1) = request(s1.url(), &t1, None, false);
        let (_, r2) = request(s2.url(), &t2, None, false);
        assert_eq!(body(&r1).len(), 8 * 1024);
        assert_eq!(body(&r2).len(), 16 * 1024);
        // 交叉 token 不能拿到别的文件：t1 只能取 p1
        let (_, r3) = request(s2.url(), &t1, None, false);
        assert_eq!(body(&r3).len(), 8 * 1024, "token 决定文件，与请求的 URL 端口无关");
        std::fs::remove_file(p1).unwrap();
        std::fs::remove_file(p2).unwrap();
    }

    /// 空文件必须回 `Content-Length: 0`。
    ///
    /// 回归：`end` 用 `size.saturating_sub(1)`，空文件时被钳成 0，
    /// `len = end - start + 1` 于是等于 1 —— 声明一个字节却一个都不发，
    /// 客户端会一直等到连接关闭（或报长度不符）。
    #[test]
    fn empty_file_reports_zero_content_length() {
        let path = sample_file(0);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();

        let (status, resp) = request(srv.url(), &token, None, false);
        assert!(status.contains("200"), "{}", status);
        let head_end = resp.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&resp[..head_end]).to_string();
        assert!(head.contains("Content-Length: 0"), "空文件的 Content-Length 必须是 0: {}", head);
        assert_eq!(body(&resp).len(), 0);

        // 空文件上的任何 Range 都无法满足 → 416（不能回一个假的 200/206）
        let (st, _) = request(srv.url(), &token, Some("bytes=0-"), false);
        assert!(st.contains("416"), "{}", st);
        std::fs::remove_file(path).unwrap();
    }

    /// 同一路径的多个句柄共享一条登记：先 Drop 的那个不能把还活着的 URL 摘掉。
    ///
    /// 回归：`Drop` 无条件 `tokens.remove(token)`。多标签/多次 start 同一文件时，
    /// 关掉其中一个句柄会让另一个仍被 pdf.js 使用的 URL 立刻 404（白屏）。
    #[test]
    fn dropping_one_handle_keeps_the_shared_registration_alive() {
        let path = sample_file(8 * 1024);
        let a = PdfStreamServer::start(&path).unwrap();
        let b = PdfStreamServer::start(&path).unwrap();
        assert_eq!(url_token(a.url()), url_token(b.url()), "同路径应复用同一 token");

        let url = b.url().to_string();
        let token = url_token(b.url()).to_string();
        drop(a);
        let (status, resp) = request(&url, &token, Some("bytes=0-99"), false);
        assert!(status.contains("206"), "先关掉的句柄把共享登记摘掉了: {}", status);
        assert_eq!(body(&resp).len(), 100);

        // 最后一个句柄 Drop 后登记才真正消失
        drop(b);
        let (status, _) = request(&url, &token, None, false);
        assert!(status.contains("404"), "最后一个句柄关闭后应 404: {}", status);
        std::fs::remove_file(path).unwrap();
    }

    /// Keep-Alive 连接上「下一个请求已经随上一个请求一起到达」时不能被丢掉。
    ///
    /// 回归：`read_request` 每次读取都新建缓冲，一次 read 里读到的第二个请求
    /// 被直接丢弃 → 客户端等到读超时（30s）也拿不到第二个响应。
    #[test]
    fn pipelined_requests_on_one_connection_are_both_served() {
        let path = sample_file(8 * 1024);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();
        let mut s = TcpStream::connect(hostport(srv.url())).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();

        let req = |range: &str| format!(
            "GET /{}/document.pdf HTTP/1.1\r\nHost: x\r\nRange: bytes={}\r\n\r\n",
            token, range
        );
        // 一次写入两个完整请求：服务端一次 read 就会把它们一起读进来
        s.write_all(format!("{}{}", req("0-9"), req("10-19")).as_bytes()).unwrap();

        let (h1, b1) = read_response(&mut s);
        let (h2, b2) = read_response(&mut s);
        assert!(h1.contains("206"), "{}", h1);
        assert!(h2.contains("206"), "第二个请求被吞掉了: {}", h2);
        assert_eq!(b1, (0..10).map(|i| (i % 251) as u8).collect::<Vec<_>>());
        assert_eq!(b2, (10..20).map(|i| (i % 251) as u8).collect::<Vec<_>>());
        std::fs::remove_file(path).unwrap();
    }

    /// 文件在登记后被截断：服务端必须关闭连接，不能让客户端空等 Content-Length。
    ///
    /// 回归：`send_file_range` 读到 EOF 就 `break` 并返回 Ok，keep-alive 连接继续
    /// 等下一个请求；客户端却在等响应头里声明的剩余字节，直到超时。
    /// 更糟的是下一个响应会被当成上一个 body 的尾巴。
    #[test]
    fn shrunk_file_closes_connection_instead_of_hanging() {
        let path = sample_file(64 * 1024);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();
        // 登记之后截断：entry.size 仍是 64KB
        std::fs::write(&path, [0u8; 1024]).unwrap();

        let mut s = TcpStream::connect(hostport(srv.url())).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(5))).unwrap();
        // 不带 Connection: close，服务端默认 keep-alive
        let req = format!("GET /{}/document.pdf HTTP/1.1\r\nHost: x\r\n\r\n", token);
        s.write_all(req.as_bytes()).unwrap();

        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            s.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head).to_string();
        assert!(head.contains("200 OK"), "{}", head);
        assert!(head.contains(&format!("Content-Length: {}", 64 * 1024)), "{}", head);

        let mut buf = [0u8; 8192];
        let mut got = 0usize;
        loop {
            match s.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => got += n,
                Err(e) => panic!(
                    "文件截断后服务端没有关闭连接（客户端会一直等剩余字节）: {}", e
                ),
            }
        }
        assert!(got <= 1024, "不能凭空造字节: {}", got);
        std::fs::remove_file(path).unwrap();
    }

    /// 连接槽位：封顶、归还、RAII。
    ///
    /// 用独立实例而不是全局计数：连接线程在其它测试里并发跑，全局计数不可断言。
    /// 第 4 个申请必须被拒绝，否则「线程/缓冲无界累积」这条就不存在了；
    /// Drop 必须归还，否则 reject 之后永远不再有新连接。
    #[test]
    fn connection_slots_are_capped_and_returned() {
        let limiter = ConnLimiter::new(3);
        let a = limiter.try_acquire().expect("第 1 个槽位");
        let b = limiter.try_acquire().expect("第 2 个槽位");
        let c = limiter.try_acquire().expect("第 3 个槽位");
        assert_eq!(limiter.active(), 3);
        assert!(limiter.try_acquire().is_none(), "达到上限后必须拒绝");

        drop(b);
        assert_eq!(limiter.active(), 2, "Drop 必须归还计数");
        let d = limiter.try_acquire().expect("归还后必须能再拿");
        assert!(limiter.try_acquire().is_none());

        drop((a, c, d));
        assert_eq!(limiter.active(), 0, "全部 Drop 后归零");
        assert!(limiter.try_acquire().is_some(), "归零后重新可用");
    }

    /// 生产上限必须是一个合理的小数字：0 会让服务永远拒绝连接，
    /// 过大等于没有封顶。
    #[test]
    fn production_connection_limit_is_sane() {
        assert!(MAX_CONCURRENT_CONNECTIONS >= 8, "pdf.js 本身会并发多条连接");
        assert!(MAX_CONCURRENT_CONNECTIONS <= 256, "上限必须是有限的小数字");
    }

    /// 超长请求头（无 `\r\n\r\n` 终止符）：读取必须有界。
    ///
    /// 客户端发 64KB 垃圾并**保持连接不关**。有上限时服务端读满 MAX_HEADER_BYTES
    /// 就停止累积、当作一个畸形请求收尾（404/405 后关闭）；没有上限时它会继续等
    /// 终止符，直到 30s 读超时才放弃。判据是**耗时**而不是响应内容：
    /// 服务端关闭时接收缓冲里还有未读字节，Windows 会发 RST，客户端可能连响应
    /// 都收不到（真机语义，不是测试问题）——但「几毫秒内收尾」与「等 30s」不会骗人。
    #[test]
    fn oversized_request_header_is_bounded_and_connection_closed() {
        let path = sample_file(1024);
        let srv = PdfStreamServer::start(&path).unwrap();
        let mut s = TcpStream::connect(hostport(srv.url())).unwrap();
        s.set_read_timeout(Some(std::time::Duration::from_secs(10))).unwrap();

        let junk = vec![b'a'; 64 * 1024];
        s.write_all(&junk).unwrap();
        // 故意不 shutdown 写端：服务端不能等 EOF 才响应。

        let t0 = std::time::Instant::now();
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            match s.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => out.extend_from_slice(&buf[..n]),
                Err(_) => break, // RST / 读超时：都意味着服务端已收尾（或没有）
            }
        }
        let elapsed = t0.elapsed();
        assert!(
            elapsed < std::time::Duration::from_secs(5),
            "没有在读满上限后立即收尾（耗时 {:?}，无上限时会等到 30s 读超时）", elapsed
        );
        // 收到响应时必须是明确的拒绝，不能是一个「成功」的 200/206。
        if !out.is_empty() {
            let head = String::from_utf8_lossy(&out);
            assert!(
                head.starts_with("HTTP/1.1 404") || head.starts_with("HTTP/1.1 405"),
                "畸形请求应为 404/405，实际: {}", &head[..head.len().min(80)]
            );
        }
        std::fs::remove_file(path).unwrap();
    }

    /// 反复打开/关闭：登记表必须逐次摘干净（token 与 path 两条映射都不残留）。
    ///
    /// 只断言自己的 token/path：其它测试并发登记别的文件，全局表大小不是判据。
    /// 这是 Drop 的精确摘除（含 handles 计数）的回归守卫。
    #[test]
    fn repeated_open_close_leaves_no_registration_behind() {
        for i in 0..40u64 {
            let path = sample_file(256 + i as usize);
            let srv = PdfStreamServer::start(&path).unwrap();
            let token = url_token(srv.url()).to_string();
            let (st, _) = request(srv.url(), &token, Some("bytes=0-15"), false);
            assert!(st.contains("206"), "第 {} 轮: {}", i, st);
            drop(srv);
            let token_left = tokens().lock().map(|m| m.contains_key(&token)).unwrap_or(false);
            let path_left = by_path().lock().map(|m| m.contains_key(&path)).unwrap_or(false);
            assert!(!token_left, "第 {} 轮: 句柄关闭后 token 登记必须摘除", i);
            assert!(!path_left, "第 {} 轮: 句柄关闭后 path 映射必须摘除", i);
            std::fs::remove_file(path).unwrap();
        }
    }

    /// 并发 start/drop：同路径共享登记时，先关的句柄不能摘掉别人的，最后一个必须摘干净。
    #[test]
    fn concurrent_open_close_keeps_registry_consistent() {
        let handles: Vec<_> = (0..8)
            .map(|_| {
                std::thread::spawn(|| {
                    for _ in 0..8 {
                        let path = sample_file(64);
                        let a = PdfStreamServer::start(&path).unwrap();
                        let b = PdfStreamServer::start(&path).unwrap();
                        assert_eq!(url_token(a.url()), url_token(b.url()), "同路径共享 token");
                        let token = url_token(b.url()).to_string();
                        drop(a);
                        // b 还活着：URL 必须仍然可用
                        let (st, _) = request(b.url(), &token, Some("bytes=0-7"), false);
                        assert!(st.contains("206"), "先关的句柄把共享登记摘掉了: {}", st);
                        drop(b);
                        let left = tokens().lock().map(|m| m.contains_key(&token)).unwrap_or(false);
                        assert!(!left, "最后一个句柄关闭后 token 必须摘除");
                        let _ = std::fs::remove_file(&path);
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
    }

    /// 从 `http://127.0.0.1:<port>/<token>/document.pdf` 里取 token
    fn url_token(url: &str) -> &str {
        url.split('/').nth(3).unwrap_or("")
    }

    fn hostport(url: &str) -> String {
        url.trim_start_matches("http://").split('/').next().unwrap().to_string()
    }

    fn sample_file(size: usize) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("vp-stream-{}.pdf", uuid::Uuid::new_v4()));
        let data: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
        std::fs::write(&p, &data).unwrap();
        p
    }

    /// 发一个真实 HTTP 请求，返回 (状态码行, 全部响应字节)
    fn request(url: &str, token: &str, range: Option<&str>, bad_token: bool) -> (String, Vec<u8>) {
        let addr = hostport(url);
        let mut s = TcpStream::connect(&addr).unwrap();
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

    /// 在 Keep-Alive 连接上读一个完整响应（按 Content-Length 读 body）。
    fn read_response(s: &mut TcpStream) -> (String, Vec<u8>) {
        let mut head = Vec::new();
        let mut byte = [0u8; 1];
        while !head.ends_with(b"\r\n\r\n") {
            s.read_exact(&mut byte).unwrap();
            head.push(byte[0]);
        }
        let head = String::from_utf8_lossy(&head).to_string();
        let len: usize = header_value(&head, "Content-Length").unwrap().parse().unwrap();
        let mut b = vec![0u8; len];
        s.read_exact(&mut b).unwrap();
        (head, b)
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
        // 末尾畸形不能被当成「开区间」：bytes=0-abc 是畸形，不是 bytes=0-
        assert_eq!(parse_range("bytes=0-abc", 1000), None);
        // 没有 '-' 的不是范围（曾按 bytes=5- 处理，把畸形头当合法）
        assert_eq!(parse_range("bytes=5", 1000), None);
        // 后缀区间 bytes=-500 不支持（与 survives_malformed_ranges 的 416 口径一致）
        assert_eq!(parse_range("bytes=-500", 1000), None);
    }

    #[test]
    fn header_lookup_is_case_insensitive() {
        let req = "GET /x HTTP/1.1\r\nHost: a\r\nRaNge: bytes=10-19\r\n\r\n";
        assert_eq!(header_value(req, "Range"), Some("bytes=10-19".into()));
        assert_eq!(header_value(req, "Content-Length"), None);
    }

    /// Keep-Alive 策略：HTTP/1.1 默认复用，HTTP/1.0 默认关闭；
    /// `Connection: close` 永远优先（即使同时写了 keep-alive）。
    #[test]
    fn keep_alive_policy_follows_http_version_and_connection_header() {
        assert!(want_keep_alive("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
        assert!(!want_keep_alive("GET / HTTP/1.1\r\nConnection: close\r\n\r\n"));
        assert!(want_keep_alive("GET / HTTP/1.0\r\nConnection: Keep-Alive\r\n\r\n"));
        assert!(!want_keep_alive("GET / HTTP/1.0\r\n\r\n"));
        assert!(!want_keep_alive("GET / HTTP/1.1\r\nConnection: keep-alive, close\r\n\r\n"));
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
        // 12MB：远超 loopback socket 缓冲区，足以把背压真正造出来
        let total = 12 * 1024 * 1024usize;
        let path = sample_file(total);
        let srv = PdfStreamServer::start(&path).unwrap();
        let token = url_token(srv.url()).to_string();
        let hostport = hostport(srv.url());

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
