// lib.rs — ViewPDF Rust 后端
// Tauri IPC 命令注册入口，集成了图像处理、设置管理、文件转换、更新检测等核心模块

// settings_defaults 是一整条 serde_json::json! 字面量（近百个键，两侧各自还在增长），
// 宏展开按嵌套深度递归；默认上限 128 已不够（v0.7.5 新增开发者实验键 /
// 默认值表多轮追加后实测触顶，recursion limit reached while expanding
// `$crate::json_internal!`）。这里只放宽宏展开上限，不改变任何运行时行为。
#![recursion_limit = "256"]

use tauri::{Manager, Emitter};
use tauri::ipc::Response;

use std::io::Write;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use once_cell::sync::Lazy;

mod md5;
mod pdf_stream;
mod legacy_cleanup;
mod filetype_elevated;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;





use serde::{Deserialize, Serialize};



// ==================== 系统目录 ====================

/// 集中管理应用所有存储路径
struct AppPaths {
    config_dir: std::path::PathBuf,
    cache_dir: std::path::PathBuf,
    log_dir: std::path::PathBuf,
    updates_dir: std::path::PathBuf,
    config_path: std::path::PathBuf,
    device_path: std::path::PathBuf,
    identity_path: std::path::PathBuf,
}

impl AppPaths {
    /// 构造所有路径，按需创建目录
    fn new(app: &tauri::AppHandle) -> Result<Self, String> {
        let config_dir = app.path().app_config_dir()
            .map_err(|e| format!("Failed to get config dir: {}", e))?;
        let cache_dir = app.path().app_cache_dir()
            .map_err(|e| format!("Failed to get cache dir: {}", e))?;
        let data_dir = app.path().app_data_dir()
            .map_err(|e| format!("Failed to get data dir: {}", e))?;

        Ok(Self {
            log_dir: config_dir.join("log"),
            updates_dir: data_dir.join("updates"),
            config_path: config_dir.join("config.json"),
            device_path: config_dir.join("device.json"),
            identity_path: config_dir.join("identity.json"),
            config_dir,
            cache_dir,
        })
    }
}

// ==================== 文件读取 + MD5 下移 ====================
//
// 原先前端 fs.readFile 拿到 45MB 字节后，还要用纯 JS 再算一遍 MD5（实测 ~1.2s），
// Word 路径更是把整份文件 Array.from 成 JSON 数字数组经 IPC 送回 Rust。
// 这里让 Rust 读一次文件、算一次哈希，字节以 binary IPC 回传（前端拿到 ArrayBuffer），
// 哈希按 path+size+mtime 缓存在内存里，由 file_hash_take 取回。
// 任何一步失败前端都会回退到旧的 fs.readFile + main_file_md5 路径。

#[derive(Debug, Clone)]
struct FileHashEntry {
    size: u64,
    mtime_ms: i64,
    hash: String,
    /// 最近一次命中/写入的时间戳（毫秒）。缓存满时淘汰最小值。
    last_used_ms: u64,
}

/// LRU 缓存条目的统一接口：容量淘汰必须按「最近使用」而不是 HashMap 的任意键。
trait LruTracked {
    fn last_used_ms(&self) -> u64;
    fn set_last_used_ms(&mut self, stamp: u64);
}

impl LruTracked for FileHashEntry {
    fn last_used_ms(&self) -> u64 { self.last_used_ms }
    fn set_last_used_ms(&mut self, stamp: u64) { self.last_used_ms = stamp; }
}

/// 带容量上限的 LRU 表。哈希缓存与采样指纹缓存共用这一份淘汰逻辑：
/// 两处各写一遍「淘汰最久未用」迟早会漂移（早先一处是任意键淘汰）。
struct LruCache<K, V> {
    map: HashMap<K, V>,
    max: usize,
    /// 单调递增的使用序号。不用墙钟：毫秒分辨率下同一毫秒内的 get/insert
    /// 会得到相同时间戳，淘汰就退化成任意键（这条曾经真的踩过）。
    tick: u64,
}

impl<K: std::hash::Hash + Eq + Clone, V: LruTracked> LruCache<K, V> {
    fn new(max: usize) -> Self {
        Self { map: HashMap::new(), max, tick: 0 }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.map.len()
    }

    /// 命中并刷新「最近使用」序号。
    fn get(&mut self, key: &K) -> Option<&V> {
        self.tick += 1;
        let stamp = self.tick;
        let entry = self.map.get_mut(key)?;
        entry.set_last_used_ms(stamp);
        Some(entry)
    }

    /// 写入；超过上限时淘汰最久未用的条目。
    fn insert(&mut self, key: K, mut value: V) {
        self.tick += 1;
        value.set_last_used_ms(self.tick);
        if self.map.len() >= self.max && !self.map.contains_key(&key) {
            if let Some(oldest) = self
                .map
                .iter()
                .min_by_key(|(_, e)| e.last_used_ms())
                .map(|(k, _)| k.clone())
            {
                self.map.remove(&oldest);
            }
        }
        self.map.insert(key, value);
    }
}

/// 会话内哈希备忘。与前端 _FILE_HASH_MEMO_MAX 同阶；超过后淘汰**最久未用**的条目。
/// 用 Mutex 是因为 Tauri command 可在多线程上并发执行。
static FILE_HASH_CACHE: Lazy<Mutex<LruCache<std::path::PathBuf, FileHashEntry>>> =
    Lazy::new(|| Mutex::new(LruCache::new(FILE_HASH_CACHE_MAX)));
const FILE_HASH_CACHE_MAX: usize = 128;

/// 采样指纹缓存：同一份文件在一次会话里反复打开（切标签 / LRU 重载 / 看属性）
/// 不必重复读那 1MB 采样块。与哈希缓存同容量、同一套 LRU。
static FILE_FP_CACHE: Lazy<Mutex<LruCache<std::path::PathBuf, FingerprintEntry>>> =
    Lazy::new(|| Mutex::new(LruCache::new(FILE_HASH_CACHE_MAX)));

#[derive(Debug, Clone)]
struct FingerprintEntry {
    size: u64,
    mtime_ms: i64,
    hex: String,
    last_used_ms: u64,
}

impl LruTracked for FingerprintEntry {
    fn last_used_ms(&self) -> u64 { self.last_used_ms }
    fn set_last_used_ms(&mut self, stamp: u64) { self.last_used_ms = stamp; }
}

#[cfg(test)]
mod file_hash_cache_tests {
    use super::*;

    fn entry(n: u64) -> FileHashEntry {
        FileHashEntry {
            size: n,
            mtime_ms: n as i64,
            hash: format!("{:032x}", n),
            last_used_ms: 0,
        }
    }

    /// 容量满后淘汰的必须是**最久未用**的那条，而不是 HashMap 的任意键。
    /// 早先的实现 `cache.keys().next()` 会让刚打开的热文档被立刻淘汰。
    #[test]
    fn evicts_least_recently_used() {
        let mut cache = LruCache::new(FILE_HASH_CACHE_MAX);
        for i in 0..FILE_HASH_CACHE_MAX as u64 {
            cache.insert(std::path::PathBuf::from(format!("p{}", i)), entry(i));
        }
        assert_eq!(cache.len(), FILE_HASH_CACHE_MAX);

        // 命中 p0：它变成最近使用
        assert!(cache.get(&std::path::PathBuf::from("p0")).is_some());

        cache.insert(std::path::PathBuf::from("p-new"), entry(999));
        assert_eq!(cache.len(), FILE_HASH_CACHE_MAX, "容量不得超过上限");
        assert!(cache.map.contains_key(std::path::Path::new("p0")), "刚命中过的条目不能被淘汰");
        assert!(!cache.map.contains_key(std::path::Path::new("p1")), "最久未用的 p1 应被淘汰");
        assert!(cache.map.contains_key(std::path::Path::new("p-new")));
    }

    /// 指纹缓存走的是同一套 LRU：证明它不是另一份实现。
    #[test]
    fn fingerprint_cache_uses_same_lru() {
        let mut cache: LruCache<std::path::PathBuf, FingerprintEntry> = LruCache::new(2);
        let mk = |n: u64| FingerprintEntry { size: n, mtime_ms: n as i64, hex: format!("{:032x}", n), last_used_ms: 0 };
        cache.insert("a".into(), mk(1));
        cache.insert("b".into(), mk(2));
        assert!(cache.get(&std::path::PathBuf::from("a")).is_some());
        cache.insert("c".into(), mk(3));
        assert!(cache.map.contains_key(std::path::Path::new("a")));
        assert!(!cache.map.contains_key(std::path::Path::new("b")), "最久未用的 b 被淘汰");
        assert!(cache.map.contains_key(std::path::Path::new("c")));
    }
}

fn file_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 分块读 + 增量哈希：常驻内存只有 1MB 缓冲。
/// 早先 `std::fs::read` 把 192MB 整份读进内存，md5_hex 又复制一份补齐缓冲，
/// 多标签并发时两个大峰值叠加会让后台哈希偶发失败 → fileMd5 永久为 null。
fn hash_file_streaming(path: &std::path::Path) -> Result<String, String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("打开文件失败: {}", e))?;
    let mut hasher = md5::Md5::new();
    let mut buf = vec![0u8; 1024 * 1024];
    loop {
        let n = file.read(&mut buf).map_err(|e| format!("读取文件失败: {}", e))?;
        if n == 0 { break; }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.final_hex())
}

/// 采样指纹的文件读取：只读 md5::sample_offsets 给出的固定数量块。
///
/// 与 hash_file_streaming 的关键差别是成本与文件大小无关（≈1MB），所以它能放在
/// 打开链路的前台等；整份 MD5 仍在后台算。读失败/文件在读取中变化都返回 Err，
/// 由前端显式退回路径 id，而不是静默给一个 null。
fn fingerprint_file(path: &std::path::Path) -> Result<(u64, String), String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut file = std::fs::File::open(path)
        .map_err(|e| format!("打开文件失败: {}", e))?;
    let size = file.metadata().map_err(|e| format!("读取文件属性失败: {}", e))?.len();
    let offsets = md5::sample_offsets(size, md5::FP_BLOCK, md5::FP_SAMPLES);
    let mut hasher = md5::FingerprintHasher::new(size);
    let mut buf = vec![0u8; md5::FP_BLOCK as usize];
    for off in offsets {
        let want = size.saturating_sub(off).min(md5::FP_BLOCK) as usize;
        if want == 0 { continue; }
        file.seek(SeekFrom::Start(off))
            .map_err(|e| format!("定位文件失败: {}", e))?;
        let mut filled = 0usize;
        while filled < want {
            let n = file.read(&mut buf[filled..want])
                .map_err(|e| format!("读取文件失败: {}", e))?;
            if n == 0 {
                return Err("文件在读取过程中被截断".to_string());
            }
            filled += n;
        }
        hasher.update_block(off, &buf[..want]);
    }
    // 读完再 stat 一次：采样期间文件被改写时宁可返回 Err（前端退路径 id），
    // 也不要把两份内容拼出来的指纹当成身份。
    let after = std::fs::metadata(path)
        .map_err(|e| format!("读取文件属性失败: {}", e))?.len();
    if after != size {
        return Err(format!("文件在读取过程中发生变化: {} → {}", size, after));
    }
    Ok((size, hasher.final_hex()))
}

/// 路径校验：自定义 command 默认绕过 Tauri fs 的 ACL，必须自己守住 scope。
/// capabilities/default.json 的 fs:scope 是 ** 全放行 + 少量 deny，这里按同样的口径：
/// canonicalize（同时拆掉符号链接逃逸）后拒绝命中敏感目录的文件。
fn allowed_doc_path(path: &str) -> Result<std::path::PathBuf, String> {
    let raw = std::path::Path::new(path);
    let canonical = std::fs::canonicalize(raw)
        .map_err(|e| format!("无法访问文件: {}", e))?;
    if !canonical.is_file() {
        return Err("路径不是文件".to_string());
    }
    let denied = ["ebwebview", ".ssh", ".aws", ".gnupg"];
    for comp in canonical.components() {
        let name = comp.as_os_str().to_string_lossy().to_lowercase();
        if denied.iter().any(|d| name == *d) {
            return Err(format!("拒绝访问受保护目录: {}", name));
        }
    }
    Ok(canonical)
}

#[cfg(test)]
mod allowed_doc_path_tests {
    use super::*;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "vp-path-{}-{}-{}",
            tag,
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// 正常文件放行（返回规范化路径）；目录与不存在的路径拒绝。
    #[test]
    fn accepts_regular_files_only() {
        let dir = temp_dir("regular");
        let file = dir.join("a.pdf");
        std::fs::write(&file, b"x").unwrap();

        let got = allowed_doc_path(file.to_str().unwrap()).unwrap();
        assert_eq!(got, std::fs::canonicalize(&file).unwrap());
        assert!(allowed_doc_path(dir.to_str().unwrap()).is_err(), "目录必须拒绝");
        assert!(allowed_doc_path(dir.join("missing.pdf").to_str().unwrap()).is_err(), "不存在的路径必须拒绝");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 受保护目录的检查必须落在**规范化之后**的每个路径组件上：
    /// `..`、大小写、Win32 会忽略的尾部点号都不能绕开。
    #[test]
    fn rejects_sensitive_directories_in_any_case_or_position() {
        let dir = temp_dir("deny");
        let ssh = dir.join(".ssh");
        std::fs::create_dir_all(&ssh).unwrap();
        let secret = ssh.join("id_rsa");
        std::fs::write(&secret, b"k").unwrap();

        assert!(allowed_doc_path(secret.to_str().unwrap()).is_err(), "直接路径");
        assert!(
            allowed_doc_path(ssh.join("..").join(".ssh").join("id_rsa").to_str().unwrap()).is_err(),
            "`..` 不能绕开"
        );
        assert!(
            allowed_doc_path(dir.join(".SSH").join("id_rsa").to_str().unwrap()).is_err(),
            "大小写变体不能绕开"
        );
        assert!(
            allowed_doc_path(dir.join(".ssh.").join("id_rsa").to_str().unwrap()).is_err(),
            "Win32 忽略尾部点号，`.ssh.` 实际就是 `.ssh`"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 目录联接（junction）指向受保护目录时也必须拒绝：canonicalize 会解析联接点。
    #[cfg(windows)]
    #[test]
    fn rejects_junction_into_sensitive_directory() {
        let dir = temp_dir("junction");
        let secret_dir = dir.join(".ssh");
        std::fs::create_dir_all(&secret_dir).unwrap();
        std::fs::write(secret_dir.join("id_rsa"), b"k").unwrap();

        let link = dir.join("innocent");
        let status = std::process::Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(&link)
            .arg(&secret_dir)
            .status();
        if !matches!(status, Ok(s) if s.success()) {
            // 某些环境禁止创建联接点：跳过而不是误报
            let _ = std::fs::remove_dir_all(dir);
            return;
        }

        assert!(
            allowed_doc_path(link.join("id_rsa").to_str().unwrap()).is_err(),
            "经联接点进入受保护目录必须被拒绝"
        );
        let _ = std::fs::remove_dir(&link); // 只删联接点本身
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// 登记一份文件到本地 loopback HTTP 服务，返回 pdf.js 可用 `getDocument({url})` 的地址。
///
/// 阶段 B 的核心：字节不再作为一次 IPC 载荷搬进 WebView（192MB 实测 5.1s），
/// 而是 pdf.js 自己按 Range/流式从本机拉取，首屏只消费所需字节。
/// 多份文档可同时登记：全局单监听端口按 URL 里的一次性 token 路由。
// 按路径缓存：多标签场景里后台文档的 pdf.js 仍会按需 Range 读它，
// 单例替换会把旧 URL 打死，切回标签就是白屏。退出时统一释放。
// 监听器本身是全局单端口（见 pdf_stream::ensure_listener），这里只持有
// 每份文件的登记句柄（token/进度计数器）；句柄 Drop 即从全局路由表移除。
static PDF_STREAM: Lazy<Mutex<HashMap<std::path::PathBuf, pdf_stream::PdfStreamServer>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

/// 登记一份文件到本地 loopback HTTP 服务后返回给前端的地址 + 总大小。
///
/// 为什么必须带 size：前端要据此算 pdf.js 的 `rangeChunkSize`。
/// pdf.js 的 `validateRangeRequestCapabilities` 有一条硬门槛
/// `if (contentLength <= 2 * rangeChunkSize) → isRangeSupported = false`，
/// 一旦踩到，worker 的 getPdfManager 永远不 resolve（也不 reject）——文档直接打不开。
/// 所以分片大小必须按文件大小自适应，前端拿不到 size 就只能用很小的保守值。
#[derive(serde::Serialize)]
struct PdfStreamInfo {
    url: String,
    size: u64,
}

#[tauri::command]
fn file_stream_start(path: String) -> Result<PdfStreamInfo, String> {
    let canonical = allowed_doc_path(&path)?;
    let total = std::fs::metadata(&canonical).map(|m| m.len()).unwrap_or(0);
    log::info!("[pdf-stream] 请求登记文件: {} ({} bytes)", canonical.display(), total);

    let mut guard = PDF_STREAM.lock()
        .map_err(|e| {
            log::error!("[pdf-stream] 缓存锁失败: {}", e);
            format!("流服务缓存锁失败: {}", e)
        })?;
    if let Some(existing) = guard.get(&canonical) {
        log::info!("[pdf-stream] 复用已有服务: {} → {}", canonical.display(), existing.url());
        return Ok(PdfStreamInfo { url: existing.url().to_string(), size: existing.total });
    }
    match pdf_stream::PdfStreamServer::start(&canonical) {
        Ok(server) => {
            let url = server.url().to_string();
            log::info!("[pdf-stream] 新服务已启动: {} → {}", canonical.display(), url);
            guard.insert(canonical, server);
            Ok(PdfStreamInfo { url, size: total })
        }
        Err(e) => {
            log::error!("[pdf-stream] 服务启动失败 {}: {}", canonical.display(), e);
            Err(e)
        }
    }
}

/// 查询 loopback 流服务的推送进度：「全量加载」的进度条就靠它。
///
/// 为什么要单独一个命令：pdf.js 用 `disableAutoFetch:false` 在首屏就绪后把整份
/// 文档按 chunk 拉完，这些字节全部经过我们的流服务。`sent` 计数器记的是真实写出
/// 量，`total` 是登记时的文件大小，两者相除就是推送进度。
/// 未登记（或已被替换）时返回 Ok(None)，调用方按"没有进度可显示"处理。
#[tauri::command]
async fn file_stream_progress(path: String) -> Result<Option<(u64, u64)>, String> {
    // 全量加载期间前端每 500ms 轮询一次：canonicalize + 组件扫描是同步 IO，
    // 放进阻塞线程池，别占主线程。
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = allowed_doc_path(&path)?;
        let guard = PDF_STREAM.lock()
            .map_err(|e| format!("流服务缓存锁失败: {}", e))?;
        match guard.get(&canonical) {
            Some(srv) => {
                let sent = srv.sent().min(srv.total);
                Ok(Some((sent, srv.total)))
            }
            None => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("进度查询任务失败: {}", e))?
}

/// 探针专用：返回**未钳制**的真实 sent/total（file_stream_progress 会把 sent 钳到
/// total 供 UI 用，导致无法从进度条判断字节到底被拉了几遍）。仅 VP_PERF_BENCH=1 时
/// 返回真值，生产构建恒返回 None，不暴露额外信息。
#[tauri::command]
async fn file_stream_progress_raw(path: String) -> Result<Option<(u64, u64)>, String> {
    if !perf_bench_enabled() {
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = allowed_doc_path(&path)?;
        let guard = PDF_STREAM.lock()
            .map_err(|e| format!("流服务缓存锁失败: {}", e))?;
        match guard.get(&canonical) {
            Some(srv) => Ok(Some((srv.sent(), srv.total))),
            None => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("进度查询任务失败: {}", e))?
}

/// 停止某份文件的本地流登记（从全局路由表移除 token）。
///
/// 只为「看文件属性」临时打开的文档没有标签持有它：pdfDoc 销毁后登记仍在
/// PDF_STREAM 里常驻（token 路由项 + 进度计数器）。看很多文件的属性会一路
/// 累积到进程退出，所以临时文档关闭时必须主动停掉。
/// 全局监听线程是进程级常驻、不随文档停止（它只是一次 accept 阻塞）。
/// 已打开的标签不会调这里（它们的路径由标签持有，不能误停）。
#[tauri::command]
fn file_stream_stop(path: String) -> Result<(), String> {
    let canonical = allowed_doc_path(&path)?;
    let mut guard = PDF_STREAM.lock()
        .map_err(|e| format!("流服务缓存锁失败: {}", e))?;
    guard.remove(&canonical);
    Ok(())
}

/// 后台算哈希：只回传 32 字符字符串，不搬文件字节。
/// 阶段 B 之后 pdf.js 走 URL 流，主线程不再收到整份字节；
/// 哈希只服务缓存键/去重，改为独立命令在后台线程算，绝不占首屏关键路径。
#[tauri::command]
async fn file_hash_compute(path: String) -> Result<String, String> {
    let canonical = allowed_doc_path(&path)?;
    // 缓存命中直接返回：重开同一文档（标签切换 / LRU 重载）时零读盘、零 MD5。
    // 此前 compute 不查缓存，每次后台重开都要把整份文件再读一遍算一次 MD5
    // （192MB 实测 ~0.3s 读盘 + 一份全量内存峰值）。
    if let Ok(meta) = std::fs::metadata(&canonical) {
        let size = meta.len();
        let mtime_ms = file_mtime_ms(&meta);
        if let Ok(mut cache) = FILE_HASH_CACHE.lock() {
            if let Some(entry) = cache.get(&canonical) {
                if entry.size == size && entry.mtime_ms == mtime_ms {
                    log::info!("[pdf-hash] 命中会话缓存: {} → {}", canonical.display(), entry.hash);
                    return Ok(entry.hash.clone());
                }
            }
        }
    }
    log::info!("[pdf-hash] 后台计算开始: {}", canonical.display());
    let t0 = std::time::Instant::now();
    tauri::async_runtime::spawn_blocking(move || {
        // Windows 上文件被别的进程短暂锁住是「部分文档哈希异常」的常见原因：
        // 短重试一次，仍失败才向上抛，让前端有机会再试一次 / 走回退路径。
        let mut hash = None;
        let mut last_err = String::new();
        for attempt in 0..2u8 {
            match hash_file_streaming(&canonical) {
                Ok(h) => { hash = Some(h); break; }
                Err(e) => {
                    last_err = e;
                    log::warn!("[pdf-hash] 读取失败（第 {} 次）{}: {}", attempt + 1, canonical.display(), last_err);
                    if attempt == 0 {
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                }
            }
        }
        let hash = hash.ok_or_else(|| last_err)?;
        log::info!("[pdf-hash] 计算完成: {} → {} ({}ms)",
            canonical.display(), hash, t0.elapsed().as_millis());
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("读取文件属性失败: {}", e))?;
        let entry = FileHashEntry {
            size: meta.len(),
            mtime_ms: file_mtime_ms(&meta),
            hash: hash.clone(),
            last_used_ms: 0,
        };
        if let Ok(mut cache) = FILE_HASH_CACHE.lock() {
            cache.insert(canonical, entry);
        }
        Ok(hash)
    })
    .await
    .map_err(|e| format!("哈希任务失败: {}", e))?
}

/// 采样指纹：O(1) 内容快键（大小 + 头/中/尾固定块），供打开流程同步使用。
///
/// 与整份 MD5 的关系：指纹只回答「是不是同一份内容」的快速近似，整份 MD5 仍在
/// 后台算并作为更强别名持久化。返回值显式带 `algo` 与 `size`，前端据此拼缓存 id
/// （size 参与 id，不同大小的文件天然不同）。失败返回 Err，前端退回路径 id。
#[derive(serde::Serialize)]
struct FileFingerprint {
    algo: String,
    size: u64,
    hex: String,
}

#[tauri::command]
async fn file_fingerprint(path: String) -> Result<FileFingerprint, String> {
    let canonical = allowed_doc_path(&path)?;
    // 会话缓存命中：切标签 / LRU 重载 / 看属性时不再重复读采样块。
    // 与 FILE_HASH_CACHE 一样按 size+mtime 校验，文件被改写后不会返回旧指纹。
    if let Ok(meta) = std::fs::metadata(&canonical) {
        let size = meta.len();
        let mtime_ms = file_mtime_ms(&meta);
        if let Ok(mut cache) = FILE_FP_CACHE.lock() {
            if let Some(entry) = cache.get(&canonical) {
                if entry.size == size && entry.mtime_ms == mtime_ms {
                    return Ok(FileFingerprint {
                        algo: md5::FP_ALGO.to_string(),
                        size,
                        hex: entry.hex.clone(),
                    });
                }
            }
        }
    }
    tauri::async_runtime::spawn_blocking(move || {
        // 与 file_hash_compute 同口径：Windows 上文件被短暂锁住重试一次。
        let mut result = None;
        let mut last_err = String::new();
        for attempt in 0..2u8 {
            match fingerprint_file(&canonical) {
                Ok(r) => { result = Some(r); break; }
                Err(e) => {
                    last_err = e;
                    log::warn!("[pdf-fingerprint] 读取失败（第 {} 次）{}: {}", attempt + 1, canonical.display(), last_err);
                    if attempt == 0 {
                        std::thread::sleep(std::time::Duration::from_millis(50));
                    }
                }
            }
        }
        let (size, hex) = result.ok_or(last_err)?;
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("读取文件属性失败: {}", e))?;
        let entry = FingerprintEntry {
            size: meta.len(),
            mtime_ms: file_mtime_ms(&meta),
            hex: hex.clone(),
            last_used_ms: 0,
        };
        if let Ok(mut cache) = FILE_FP_CACHE.lock() {
            cache.insert(canonical, entry);
        }
        Ok(FileFingerprint { algo: md5::FP_ALGO.to_string(), size, hex })
    })
    .await
    .map_err(|e| format!("指纹任务失败: {}", e))?
}

#[cfg(test)]
mod fingerprint_file_tests {
    use super::*;

    fn temp_path(tag: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("vp-fp-{}-{}-{:?}.bin", tag, std::process::id(), std::thread::current().id()))
    }

    /// 真实文件读取：同内容不同文件 → 相同；改任一头/尾字节 → 不同；大小不同 → 不同。
    #[test]
    fn fingerprint_file_reads_content_not_path() {
        let data: Vec<u8> = (0..300_000u32).map(|i| (i.wrapping_mul(2654435761) >> 24) as u8).collect();
        let a = temp_path("a");
        let b = temp_path("b");
        std::fs::write(&a, &data).unwrap();
        std::fs::write(&b, &data).unwrap();
        let (sa, fa) = fingerprint_file(&a).unwrap();
        let (sb, fb) = fingerprint_file(&b).unwrap();
        assert_eq!(sa, data.len() as u64);
        assert_eq!(sb, sa);
        assert_eq!(fa, fb, "路径不影响指纹");

        let mut tail_changed = data.clone();
        let last = tail_changed.len() - 1;
        tail_changed[last] ^= 0xff;
        std::fs::write(&b, &tail_changed).unwrap();
        let (_, fb2) = fingerprint_file(&b).unwrap();
        assert_ne!(fa, fb2, "尾块变化必须可区分");

        let mut head_changed = data.clone();
        head_changed[0] ^= 0xff;
        std::fs::write(&b, &head_changed).unwrap();
        let (_, fb3) = fingerprint_file(&b).unwrap();
        assert_ne!(fa, fb3, "头块变化必须可区分");

        std::fs::write(&b, &data[..data.len() - 1]).unwrap();
        let (sb4, fb4) = fingerprint_file(&b).unwrap();
        assert_eq!(sb4, data.len() as u64 - 1);
        assert_ne!(fa, fb4, "大小参与指纹");

        let _ = std::fs::remove_file(&a);
        let _ = std::fs::remove_file(&b);
    }

    /// 失败必须是显式 Err，而不是空指纹。
    #[test]
    fn fingerprint_file_missing_is_error() {
        let p = temp_path("missing");
        assert!(fingerprint_file(&p).is_err());
    }
}

/// dev 探针的回报通道：App 内跑分结果写回仓库 runs/ 目录。
///
/// 为什么需要它：WebView 的 console.log 不会进 `cargo tauri dev` 的终端，
/// 打开链路跑分（app-open-bench.js）在 App 内执行，结果必须有一条回到磁盘的路。
/// 未设 VP_PERF_BENCH=1 时直接 no-op（生产构建永远写不到文件）。
#[tauri::command]
fn perf_bench_report(payload: String) -> Result<(), String> {
    // 未开探针时完全 no-op：生产构建永远走不到这里
    if !perf_bench_enabled() {
        return Ok(());
    }
    use std::io::Write;
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dev-tools")
        .join("perf")
        .join("runs")
        .join("bench-results.jsonl");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        Ok(mut f) => {
            let _ = writeln!(f, "{}", payload);
            println!("[perf] {}", payload);
            Ok(())
        }
        Err(e) => Err(format!("写入失败: {}", e)),
    }
}

/// 取回上一次 file_read_with_hash 算出的 MD5。
/// 重新 stat 并比对 size+mtime：文件在两次调用间被覆盖时不返回旧哈希。
#[tauri::command]
async fn file_hash_take(path: String) -> Result<String, String> {
    // canonicalize + stat 是同步 IO，放到阻塞线程池而不是主线程
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = allowed_doc_path(&path)?;
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("读取文件属性失败: {}", e))?;
        let mut cache = FILE_HASH_CACHE.lock()
            .map_err(|e| format!("哈希缓存不可用: {}", e))?;
        match cache.get(&canonical) {
            Some(entry) if entry.size == meta.len() && entry.mtime_ms == file_mtime_ms(&meta) => {
                Ok(entry.hash.clone())
            }
            _ => Err("哈希缓存未命中或文件已变化".to_string()),
        }
    })
    .await
    .map_err(|e| format!("取哈希任务失败: {}", e))?
}

/// 读文件 + 算 MD5，字节以 binary IPC 回传（前端收到 ArrayBuffer）。
#[tauri::command]
async fn file_read_with_hash(path: String) -> Result<Response, String> {
    // 整份读取 + 全量 MD5 是同步重活（192MB 实测读盘 ~0.3s + 哈希 ~0.34s），
    // 同步命令会在主线程上把 UI 冻住，async 命令也不能占 tokio worker。
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = allowed_doc_path(&path)?;
        // 探针开启时分段计时：读盘与 MD5 哪一段占大头，只有量过才知道。
        // 关闭时 Instant 也不取，零开销（perf_bench_enabled 是 OnceLock 缓存的环境变量判断）。
        let t_read = std::time::Instant::now();
        let bytes = std::fs::read(&canonical)
            .map_err(|e| format!("读取文件失败: {}", e))?;
        let read_ms = t_read.elapsed().as_millis();
        let t_hash = std::time::Instant::now();
        let hash = md5::md5_hex(&bytes);
        let hash_ms = t_hash.elapsed().as_millis();
        if perf_bench_enabled() {
            // epoch 毫秒：与前端 performance.timeOrigin + mark 对齐用，
            // 用来把「open:call → 载荷到达 JS」这段切成 JS 前置 / Rust 计算 / IPC 搬运三段
            let epoch_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0);
            println!(
                "[perf] file_read_with_hash: read {}MB in {}ms, md5 in {}ms, epoch_ms={}",
                bytes.len() / 1048576,
                read_ms,
                hash_ms,
                epoch_ms
            );
        }

        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("读取文件属性失败: {}", e))?;
        let entry = FileHashEntry {
            size: meta.len(),
            mtime_ms: file_mtime_ms(&meta),
            hash,
            last_used_ms: 0,
        };
        if let Ok(mut cache) = FILE_HASH_CACHE.lock() {
            cache.insert(canonical, entry);
        }
        Ok(Response::new(bytes))
    })
    .await
    .map_err(|e| format!("读取文件任务失败: {}", e))?
}

/// 打开链路性能探针注入（环境变量 VP_PERF_BENCH=1 时生效，与构建类型无关）。
///
/// 把 dev-tools/perf/app-open-bench.js 读进主窗口 eval：探针只猴子补丁现有全局
/// （core.invoke / pdfjsLib.getDocument / documentReaderManager / main_load_pdf_from_path）
/// 做计时，不改任何业务代码路径；脚本在磁盘上，随改随跑，不必为改埋点重新编译。
/// 生产 release 不设该环境变量时三个入口（注入 / 回报 / 分段计时）全部静默。
/// 注意门禁不能是 `cfg(debug_assertions)`：release 真值测量会被它整扇门挡掉（实测踩过）。
/// 探针总开关：只认环境变量，不认构建类型。
/// 生产 release 不设 `VP_PERF_BENCH=1` 时三个入口全部静默；测 release 真值时
/// 显式设变量即可注入（debug 构建下 debug_assertions 门禁会把 release 测量挡掉，实测踩过）。
fn perf_bench_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("VP_PERF_BENCH").as_deref() == Ok("1"))
}

fn perf_bench_inject(window: &tauri::WebviewWindow) {
    use std::sync::OnceLock;
    static INJECTED: OnceLock<()> = OnceLock::new();
    if INJECTED.set(()).is_err() {
        return;
    }
    if !perf_bench_enabled() {
        return;
    }
    let n = std::env::var("VP_BENCH_N").unwrap_or_else(|_| "1".to_string());
    let settle = std::env::var("VP_BENCH_SETTLE_MS").unwrap_or_else(|_| "1200".to_string());
    let ready = std::env::var("VP_BENCH_READY_MS").unwrap_or_else(|_| "2000".to_string());
    let file = std::env::var("VP_BENCH_FILE").unwrap_or_default();
    // 流式加载探针：VP_STREAM_PROBE=1 时改注入 stream-load-probe.js（测首屏之后的全量加载期），
    // 复用同一套回报通道；两者互斥，避免同一窗口里两个驱动脚本互相抢 main_load_pdf_from_path。
    let stream_probe = std::env::var("VP_STREAM_PROBE").as_deref() == Ok("1");
    let sample_ms = std::env::var("VP_STREAM_SAMPLE_MS").unwrap_or_else(|_| "90000".to_string());
    let idle_ms = std::env::var("VP_STREAM_IDLE_MS").unwrap_or_else(|_| "12000".to_string());
    let flips = std::env::var("VP_STREAM_FLIPS").unwrap_or_else(|_| "12".to_string());
    let flip_gap = std::env::var("VP_STREAM_FLIP_GAP_MS").unwrap_or_else(|_| "350".to_string());
    // 截图开关：抓一页 PNG 验证特殊字符（1=开，VP_STREAM_SNAP_PAGE 指定页号，默认活动页）
    let snap = std::env::var("VP_STREAM_SNAP").unwrap_or_else(|_| "0".to_string());
    let snap_page = std::env::var("VP_STREAM_SNAP_PAGE").unwrap_or_else(|_| "-1".to_string());
    // 编译期锚定路径：cargo tauri dev 的 cwd 是 src-tauri，相对路径读不到仓库根的 dev-tools。
    let script_name = if stream_probe { "stream-load-probe.js" } else { "app-open-bench.js" };
    let script_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dev-tools")
        .join("perf")
        .join(script_name);
    let script = match std::fs::read_to_string(&script_path) {
        Ok(s) => s,
        Err(e) => {
            println!("[perf] 读取探针脚本失败({:?}): {}", script_path, e);
            return;
        }
    };
    let boot = if stream_probe {
        format!(
            "window.__VP_STREAM={{file:{},readyMs:{},sampleMs:{},idleMs:{},flips:{},flipGapMs:{},snap:{},snapPage:{}}};",
            serde_json::to_string(&file).unwrap_or_else(|_| "\"\"".to_string()),
            serde_json::to_string(ready.trim()).unwrap_or_else(|_| "\"2500\"".to_string()),
            serde_json::to_string(sample_ms.trim()).unwrap_or_else(|_| "\"90000\"".to_string()),
            serde_json::to_string(idle_ms.trim()).unwrap_or_else(|_| "\"12000\"".to_string()),
            serde_json::to_string(flips.trim()).unwrap_or_else(|_| "\"12\"".to_string()),
            serde_json::to_string(flip_gap.trim()).unwrap_or_else(|_| "\"350\"".to_string()),
            serde_json::to_string(snap.trim()).unwrap_or_else(|_| "\"0\"".to_string()),
            serde_json::to_string(snap_page.trim()).unwrap_or_else(|_| "\"-1\"".to_string()),
        )
    } else {
        format!(
            "window.__VP_BENCH={{n:{},file:{},settleMs:{},readyMs:{}}};",
            serde_json::to_string(n.trim()).unwrap_or_else(|_| "\"1\"".to_string()),
            serde_json::to_string(&file).unwrap_or_else(|_| "\"\"".to_string()),
            serde_json::to_string(settle.trim()).unwrap_or_else(|_| "\"1200\"".to_string()),
            serde_json::to_string(ready.trim()).unwrap_or_else(|_| "\"2000\"".to_string()),
        )
    };
    match window.eval(&format!("{}{}", boot, script)) {
        Ok(()) => println!("[perf] 已注入探针 {} file={}", script_name, file),
        Err(e) => println!("[perf] 注入探针失败: {}", e),
    }
}

/// 主窗口的持久化几何状态。4K + 300% 缩放下默认窗口高度会压到任务栏，
/// 用户最大化后下次启动却回落到默认尺寸——关闭时记住最大化/全屏与最后
/// 尺寸位置，启动时回放，避免反复手动最大化。
#[derive(Serialize, Deserialize, Default, Clone, Debug)]
struct WindowState {
    #[serde(default)] maximized: bool,
    #[serde(default)] fullscreen: bool,
    #[serde(default)] width: u32,
    #[serde(default)] height: u32,
    #[serde(default)] x: i32,
    #[serde(default)] y: i32,
}

/// 最新窗口几何先记在内存里，resize/move 后 30s 或关闭时才写盘（拖动期间不产生磁盘 I/O）
static PENDING_WINDOW_STATE: std::sync::Mutex<Option<WindowState>> =
    std::sync::Mutex::new(None);

fn window_state_load(path: &std::path::Path) -> WindowState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<WindowState>(&s).ok())
        .unwrap_or_default()
}

/// 读取「当前已知的最新状态」：内存里若有未落盘的值优先，否则读文件。
fn window_state_latest(path: &std::path::Path) -> WindowState {
    PENDING_WINDOW_STATE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
        .unwrap_or_else(|| window_state_load(path))
}

/// 把当前窗口几何记进内存（不写盘）。最大化/全屏时保留上一次普通状态的
/// 几何：outer_* 返回的是「最大化后的矩形」，不是用户关窗前的普通位置。
fn window_state_capture(path: &std::path::Path, window: &tauri::WebviewWindow) {
    let prev = window_state_latest(path);
    let maximized = window.is_maximized().unwrap_or(false);
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let (width, height, x, y) = if maximized || fullscreen {
        (prev.width, prev.height, prev.x, prev.y)
    } else {
        let (Ok(size), Ok(pos)) = (window.outer_size(), window.outer_position()) else {
            // 窗口已销毁：保留上一份好数据，别用 0 覆盖
            return;
        };
        if size.width == 0 || size.height == 0 { return; }
        (size.width, size.height, pos.x, pos.y)
    };
    *PENDING_WINDOW_STATE.lock().unwrap_or_else(|e| e.into_inner()) =
        Some(WindowState { maximized, fullscreen, width, height, x, y });
}

/// 拖动/缩放时 Moved/Resized 以系统消息频率触发（每秒可达上百次），而每次采集
/// 都要做 4 次同步 Win32 查询（is_maximized / is_fullscreen / outer_size /
/// outer_position）并克隆上一份状态。200ms 节流把开销压到最多 5 次/秒；
/// 关闭时还有一次不节流的最终采集（见 CloseRequested 分支）。
const WINDOW_STATE_CAPTURE_MIN_INTERVAL_MS: u64 = 200;
static LAST_WINDOW_STATE_CAPTURE_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

fn window_state_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// 进入全屏前的普通窗口几何（进程内内存，不落盘）。
/// Windows 退出全屏默认回落到窗口创建时的默认矩形，既不是用户全屏前的尺寸/位置，
/// 也不是 window-state.json 里的值；必须在全屏状态翻转时主动回放全屏前几何。
static PRE_FULLSCREEN_GEOMETRY: std::sync::Mutex<Option<(u32, u32, i32, i32)>> =
    std::sync::Mutex::new(None);

/// 全屏状态翻转处理：
/// - 进入全屏：冻结 PENDING/磁盘里最新的普通几何，并标记 fullscreen=true；
/// - 退出全屏：显式 set_size/set_position 回放冻结的几何，并标记 fullscreen=false，
///   避免紧随其后的 Resized 事件用 Windows 恢复中间态覆盖普通几何。
/// 系统途径（F11 / Alt+Enter）退出全屏同样走 Resized 事件，因此一并覆盖。
fn window_state_sync_fullscreen(
    path: &std::path::Path,
    window: &tauri::WebviewWindow,
    is_fullscreen_now: bool,
) {
    use std::sync::atomic::Ordering;
    let prev = window_state_latest(path);
    let mut pre = PRE_FULLSCREEN_GEOMETRY.lock().unwrap_or_else(|e| e.into_inner());
    let state = if is_fullscreen_now && !prev.fullscreen {
        *pre = Some((prev.width, prev.height, prev.x, prev.y));
        WindowState { fullscreen: true, ..prev }
    } else if !is_fullscreen_now && prev.fullscreen {
        let (w, h, x, y) = pre.take().unwrap_or((prev.width, prev.height, prev.x, prev.y));
        if w >= 800 && h >= 600 {
            let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize { width: w, height: h }));
            if x.abs() < 100_000 && y.abs() < 100_000 {
                let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition { x, y }));
            }
        }
        WindowState { maximized: false, fullscreen: false, width: w, height: h, x, y }
    } else {
        return;
    };
    *PENDING_WINDOW_STATE.lock().unwrap_or_else(|e| e.into_inner()) = Some(state);
    // 回放几何本身会再触发 Resized：压住 200ms，避免中间态覆盖刚写好的 PENDING
    LAST_WINDOW_STATE_CAPTURE_MS.store(window_state_now_ms(), Ordering::Relaxed);
}

/// 节流版的 window_state_capture：拖动期间最多每 200ms 采集一次；
/// 全屏状态翻转不节流，保证冻结/回放恰好发生在切换帧。
fn window_state_capture_throttled(path: &std::path::Path, window: &tauri::WebviewWindow) {
    use std::sync::atomic::Ordering;
    let now_ms = window_state_now_ms();
    let fullscreen_now = window.is_fullscreen().unwrap_or(false);
    if fullscreen_now != window_state_latest(path).fullscreen {
        window_state_sync_fullscreen(path, window, fullscreen_now);
        window_state_mark_change();
        return;
    }
    let last = LAST_WINDOW_STATE_CAPTURE_MS.load(Ordering::Relaxed);
    if now_ms.saturating_sub(last) < WINDOW_STATE_CAPTURE_MIN_INTERVAL_MS {
        // 被节流跳过也要重置 30s 计时：最后一次几何变化的时间才是延迟落盘基准
        window_state_mark_change();
        return;
    }
    // 两个窗口事件可能并发进来：CAS 失败说明别人刚采集过，直接放弃这次
    if LAST_WINDOW_STATE_CAPTURE_MS
        .compare_exchange(last, now_ms, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    window_state_capture(path, window);
    window_state_mark_change();
}

/// resize/move 后延迟落盘：最后一次几何变化满 30s 写盘；
/// 若 30s 内关闭窗口，关闭时的无节流采集 + window_state_flush 兜底。
const WINDOW_STATE_SAVE_DELAY_MS: u64 = 30_000;
static LAST_WINDOW_STATE_CHANGE_MS: std::sync::atomic::AtomicU64 =
    std::sync::atomic::AtomicU64::new(0);

fn window_state_mark_change() {
    use std::sync::atomic::Ordering;
    LAST_WINDOW_STATE_CHANGE_MS.store(window_state_now_ms(), Ordering::Relaxed);
}

fn window_state_spawn_delayed_flush(app: tauri::AppHandle, path: std::path::PathBuf) {
    use std::sync::atomic::Ordering;
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let last = LAST_WINDOW_STATE_CHANGE_MS.load(Ordering::Relaxed);
        if last == 0 || window_state_now_ms().saturating_sub(last) < WINDOW_STATE_SAVE_DELAY_MS {
            continue;
        }
        // 关窗时可能已落盘并取空 PENDING：此处只在仍有未落盘变更时写，避免重复 I/O。
        // 落盘前做一次无节流最终采集，补回 200ms 节流窗口内漏掉的末尾几何。
        if PENDING_WINDOW_STATE.lock().unwrap_or_else(|e| e.into_inner()).is_some() {
            if let Some(w) = app.get_webview_window("main") {
                window_state_capture(&path, &w);
            }
            window_state_flush(&path);
        }
        LAST_WINDOW_STATE_CHANGE_MS.store(0, Ordering::Relaxed);
    });
}

/// 关闭时把内存里的最新状态落盘。
fn window_state_flush(path: &std::path::Path) {
    let state = PENDING_WINDOW_STATE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .take();
    let Some(state) = state else { return; };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    match serde_json::to_string_pretty(&state) {
        Ok(json) => {
            if let Err(e) = std::fs::write(path, json) {
                log::warn!("保存窗口状态失败: {}", e);
            }
        }
        Err(e) => log::warn!("序列化窗口状态失败: {}", e),
    }
}

fn window_state_restore(path: &std::path::Path, window: &tauri::WebviewWindow) {
    let state = window_state_load(path);
    // 先恢复普通几何，再最大化/全屏：反过来的话，取消最大化时 Windows 用的是
    // 窗口创建时的默认位置（居中/主屏），而不是上次的普通位置。
    if state.width >= 800 && state.height >= 600 {
        let _ = window.set_size(tauri::Size::Physical(tauri::PhysicalSize {
            width: state.width,
            height: state.height,
        }));
        // 缩放比例或显示器变化后旧坐标可能落在屏幕外，只在看起来合理时恢复。
        if state.x.abs() < 100_000 && state.y.abs() < 100_000 {
            let _ = window.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
                x: state.x,
                y: state.y,
            }));
        }
    }
    // 普通几何就位后再回放最大化/全屏（全屏优先）。
    if state.fullscreen {
        let _ = window.set_fullscreen(true);
    } else if state.maximized {
        let _ = window.maximize();
    }
}

/// Tauri IPC 命令：获取应用缓存目录，不存在则创建
#[tauri::command]
fn dir_fetch_cache(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;
    
    if !paths.cache_dir.exists() {
        std::fs::create_dir_all(&paths.cache_dir)
            .map_err(|e| format!("Failed to create cache dir: {}", e))?;
    }
    
    Ok(paths.cache_dir.to_string_lossy().to_string())
}

/// Tauri IPC 命令：获取 Word 转换缓存目录总字节数
#[tauri::command]
fn word_cache_fetch_size(app: tauri::AppHandle) -> Result<u64, String> {
    let paths = AppPaths::new(&app)?;
    let word_cache = paths.cache_dir.join("word-cache");
    
    if !word_cache.exists() {
        return Ok(0);
    }
    
    Ok(directory_calc_size(&word_cache))
}

/// Tauri IPC 命令：清空 Word 转换缓存
#[tauri::command]
fn word_cache_delete_all(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;
    let word_cache = paths.cache_dir.join("word-cache");
    
    if !word_cache.exists() {
        return Ok("Word 转换缓存目录不存在".to_string());
    }
    
    let (cleared_size, cleared_files) = directory_delete_contents(&word_cache);
    let _ = std::fs::remove_dir(&word_cache);
    
    log::info!("清除 Word 转换缓存: {} 字节, {} 个文件", cleared_size, cleared_files);
    
    Ok(format!("已清除 {} 个 Word 转换缓存文件，共 {:.2} MB", cleared_files, cleared_size as f64 / 1024.0 / 1024.0))
}

/// Tauri IPC 命令：以天为单位格式化当前日期（供 JS 比较自动清理间隔）
#[tauri::command]
fn word_cache_last_clear(app: tauri::AppHandle) -> Result<(String, u64), String> {
    let paths = AppPaths::new(&app)?;
    let config_file = &paths.config_path;
    
    if !config_file.exists() {
        return Ok(("".to_string(), 0));
    }
    
    let config_content = std::fs::read_to_string(config_file).map_err(|e| e.to_string())?;
    let config: serde_json::Value = serde_json::from_str(&config_content).map_err(|e| e.to_string())?;
    
    let days = config.get("wordCacheClearDays").and_then(|v| v.as_u64()).unwrap_or(0);
    let last = config.get("lastWordCacheClearDate").and_then(|v| v.as_str()).unwrap_or("").to_string();
    
    Ok((last, days))
}

/// 递归计算目录总大小（字节）
fn directory_calc_size(path: &std::path::Path) -> u64 {
    let mut size = 0;
    if path.is_dir() {
        if let Ok(entries) = std::fs::read_dir(path) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    size += directory_calc_size(&path);
                } else {
                    size += entry.metadata().map(|m| m.len()).unwrap_or(0);
                }
            }
        }
    }
    size
}

/// 递归清空目录内容（不删除目录本身）
fn directory_delete_contents(path: &std::path::Path) -> (u64, u32) {
    let mut size = 0u64;
    let mut count = 0u32;
    
    if let Ok(entries) = std::fs::read_dir(path) {
        for entry in entries.flatten() {
            let entry_path = entry.path();
            if entry_path.is_dir() {
                let (s, c) = directory_delete_contents(&entry_path);
                size += s;
                count += c;
                let _ = std::fs::remove_dir(&entry_path);
            } else {
                size += entry.metadata().map(|m| m.len()).unwrap_or(0);
                if std::fs::remove_file(&entry_path).is_ok() {
                    count += 1;
                }
            }
        }
    }
    (size, count)
}

/// Tauri IPC 命令：获取缓存目录总字节数
#[tauri::command]
fn cache_fetch_size(app: tauri::AppHandle) -> Result<u64, String> {
    let paths = AppPaths::new(&app)?;
    
    if !paths.cache_dir.exists() {
        return Ok(0);
    }
    
    Ok(directory_calc_size(&paths.cache_dir))
}

/// Tauri IPC 命令：清空缓存目录所有文件
#[tauri::command]
fn cache_delete_all(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;
    
    if !paths.cache_dir.exists() {
        return Ok("缓存目录不存在".to_string());
    }
    
    let (cleared_size, cleared_files) = directory_delete_contents(&paths.cache_dir);
    
    log::info!("清除缓存: {} 字节, {} 个文件", cleared_size, cleared_files);
    
    Ok(format!("已清除 {} 个文件，共 {:.2} MB", cleared_files, cleared_size as f64 / 1024.0 / 1024.0))
}

/// Tauri IPC 命令：仅删除文档阅读器批注缓存
#[tauri::command]
fn cache_delete_doc_annotations(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;

    let mut deleted = 0u32;
    
    // 删除 config_dir/doc_state 中的文件
    let doc_state_dir = paths.config_dir.join("doc_state");
    if doc_state_dir.exists() {
        if let Ok(entries) = std::fs::read_dir(&doc_state_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if name.starts_with("doc_annotations_") && name.ends_with(".json")
                    && std::fs::remove_file(&path).is_ok() {
                        deleted += 1;
                    }
            }
        }
    }
    
    // 兼容旧版：删除缓存目录中的文件
    if paths.cache_dir.exists() {
        if let Ok(entries) = std::fs::read_dir(&paths.cache_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_file() {
                    continue;
                }
                let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                    continue;
                };
                if name.starts_with("doc_annotations_") && name.ends_with(".json")
                    && std::fs::remove_file(&path).is_ok() {
                        deleted += 1;
                    }
            }
        }
    }

    log::info!("清除文档阅读器批注缓存: {} 个文件", deleted);
    Ok(format!("已清除 {} 个文档批注缓存文件", deleted))
}

/// Tauri IPC 命令：前端完成退出前的保存（批注/阅读位置）后调用，
/// 置位确认标志并关闭主窗口（放行 on_window_event 中的拦截）
#[tauri::command]
fn app_confirm_close(app: tauri::AppHandle) {
    CLOSE_CONFIRMED.store(true, Ordering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.close();
    }
}

/// Tauri IPC 命令：前端即将弹出「是否保存」关闭询问对话框时调用。
/// 置位对话框模式让 6 秒保存兜底让位，并启动对话框专用的 10 分钟兜底
/// （用户长期不响应 / webview 冻结时仍能强制退出，避免永远关不掉）。
#[tauri::command]
fn app_close_dialog_mode(app: tauri::AppHandle) {
    CLOSE_DIALOG_MODE.store(true, Ordering::SeqCst);
    // 兜底线程只武装一次：每次关闭尝试都调本命令，不设防就每点一次 X 多一个
    // 睡 10 分钟的线程。已有兜底在等时复用它即可 —— 它到点的判据
    // （CLOSE_CONFIRMED）对后来者同样成立，而最早到期时间本来就是最保守的。
    if CLOSE_WATCHDOG_ARMED.swap(true, Ordering::SeqCst) {
        return;
    }
    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(600));
        CLOSE_WATCHDOG_ARMED.store(false, Ordering::SeqCst);
        if !CLOSE_CONFIRMED.load(Ordering::SeqCst) {
            log::warn!("app-close 询问对话框 10 分钟未确认，强制关闭主窗口");
            CLOSE_CONFIRMED.store(true, Ordering::SeqCst);
            if let Some(w) = app_handle.get_webview_window("main") {
                let _ = w.close();
            }
        }
    });
}

/// Tauri IPC 命令：检查是否达到自动清理缓存的间隔，若达到则执行清理
///
/// 配置锁只保护 config.json 的「读 → 改 → 写」。早先整个函数持锁做递归目录删除
/// 和逐文件 JSON 解析（GB 级缓存、上千文件），期间 `settings_save_all` 被完全堵住。
/// 现在分三段：锁内判定 → 锁外删除（阻塞线程池）→ 锁内合并写回日期。
#[tauri::command]
async fn cache_validate_auto_clear(app: tauri::AppHandle) -> Result<bool, String> {
    let paths = AppPaths::new(&app)?;
    let config_file = paths.config_path.clone();

    if !config_file.exists() {
        return Ok(false);
    }

    // ---------- 第一段：锁内只做读 + 判定，不碰目录 ----------
    let (today, prune_last_doc) = {
        let _config_guard = config_lock();

        let config_content = match std::fs::read_to_string(&config_file) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("cache_validate_auto_clear 读取配置文件失败: {}，跳过自动清除", e);
                return Ok(false);
            }
        };

        let config: serde_json::Value = match serde_json::from_str(&config_content) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("cache_validate_auto_clear 解析配置文件失败: {}，跳过自动清除", e);
                return Ok(false);
            }
        };

        let auto_clear_days = config.get("autoClearCacheDays")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        if auto_clear_days == 0 {
            log::info!("自动清除缓存已关闭");
            return Ok(false);
        }

        let last_clear_date = config.get("lastCacheClearDate")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let today = chrono::Local::now().format("%Y-%m-%d").to_string();

        if last_clear_date == today {
            log::info!("今日已执行过自动清除缓存");
            return Ok(false);
        }

        if last_clear_date.is_empty() {
            let mut updated_config = config.clone();
            updated_config["lastCacheClearDate"] = serde_json::json!(today);
            let temp_path = config_file.with_extension("json.tmp");
            write_atomic(&temp_path, &config_file, &updated_config)?;
            log::info!("首次设置自动清除缓存日期");
            return Ok(false);
        }

        let last_date = chrono::NaiveDate::parse_from_str(last_clear_date, "%Y-%m-%d")
            .map_err(|e| format!("Failed to parse last clear date: {}", e))?;
        let today_date = chrono::Local::now().date_naive();

        let days_since_last_clear = (today_date - last_date).num_days();

        if days_since_last_clear < auto_clear_days as i64 {
            return Ok(false);
        }

        log::info!("执行自动清除缓存，距上次清除 {} 天", days_since_last_clear);

        // lastOpenDoc 的 15 天清理只依赖配置内容，与缓存删除无关，锁内一起判定
        let prune_last_doc = config.get("lastOpenDoc")
            .and_then(|doc| {
                if !doc.is_object() {
                    return None;
                }
                let last_open_date = doc.get("last_open_date")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if last_open_date.is_empty() {
                    return None;
                }
                let doc_date = chrono::NaiveDate::parse_from_str(last_open_date, "%Y-%m-%d").ok()?;
                let days_since_open = (today_date - doc_date).num_days();
                (days_since_open >= 15).then_some(days_since_open)
            })
            .unwrap_or(0);
        if prune_last_doc > 0 {
            log::info!("清理超过 {} 天未打开的文档状态记录", prune_last_doc);
        }

        (today, prune_last_doc > 0)
    };

    // ---------- 第二段：锁外删除，放阻塞线程池（同步命令会占主线程） ----------
    let cache_dir = paths.cache_dir.clone();
    let doc_state_dir = paths.config_dir.join("doc_state");
    tauri::async_runtime::spawn_blocking(move || {
        if cache_dir.exists() {
            // 清理缓存目录
            fn directory_delete_contents(path: &std::path::Path) {
                if let Ok(entries) = std::fs::read_dir(path) {
                    for entry in entries.flatten() {
                        let entry_path = entry.path();
                        if entry_path.is_dir() {
                            directory_delete_contents(&entry_path);
                            let _ = std::fs::remove_dir(&entry_path);
                        } else {
                            let _ = std::fs::remove_file(&entry_path);
                        }
                    }
                }
            }
            directory_delete_contents(&cache_dir);
        }

        // 清理 config_dir/doc_state 中超过 15 天未打开的文档状态
        if doc_state_dir.exists() {
            let today_date = chrono::Local::now().date_naive();
            if let Ok(entries) = std::fs::read_dir(&doc_state_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if !path.is_file() {
                        continue;
                    }
                    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                        continue;
                    };
                    if !name.starts_with("doc_annotations_") || !name.ends_with(".json") {
                        continue;
                    }
                    // 读取文件检查 last_open_date
                    if let Ok(content) = std::fs::read_to_string(&path) {
                        if let Ok(data) = serde_json::from_str::<serde_json::Value>(&content) {
                            let last_open = data.get("last_open_date")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            if !last_open.is_empty() {
                                if let Ok(open_date) = chrono::NaiveDate::parse_from_str(last_open, "%Y-%m-%d") {
                                    let days = (today_date - open_date).num_days();
                                    if days >= 15 {
                                        let _ = std::fs::remove_file(&path);
                                        log::info!("清理超过 {} 天未打开的文档状态: {}", days, name);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    })
    .await
    .map_err(|e| format!("缓存清理任务失败: {}", e))?;

    // ---------- 第三段：锁内重新读取再合并写回，不覆盖清理期间改过的设置 ----------
    {
        let _config_guard = config_lock();
        let current = std::fs::read_to_string(&config_file)
            .ok()
            .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok());
        match current {
            Some(mut current) => {
                current["lastCacheClearDate"] = serde_json::json!(today);
                if prune_last_doc {
                    current["lastOpenDoc"] = serde_json::Value::Null;
                }
                let temp_path = config_file.with_extension("json.tmp");
                write_atomic(&temp_path, &config_file, &current)?;
            }
            None => log::warn!("自动清除缓存后重读配置失败，跳过清理日期写回"),
        }
    }

    log::info!("自动清除缓存完成");
    Ok(true)
}

/// Tauri IPC 命令：检查是否达到自动清除 Word 转换缓存的间隔，若达到则执行清理
///
/// 同 cache_validate_auto_clear：配置锁只保护「读 → 改 → 写」，目录删除在锁外。
#[tauri::command]
async fn word_cache_validate_auto_clear(app: tauri::AppHandle) -> Result<bool, String> {
    let paths = AppPaths::new(&app)?;
    let config_file = paths.config_path.clone();

    if !config_file.exists() {
        return Ok(false);
    }

    // ---------- 第一段：锁内只做读 + 判定 ----------
    let today = {
        let _config_guard = config_lock();

        let config_content = match std::fs::read_to_string(&config_file) {
            Ok(c) => c,
            Err(e) => {
                log::warn!("word_cache_validate_auto_clear 读取配置文件失败: {}，跳过自动清除", e);
                return Ok(false);
            }
        };

        let config: serde_json::Value = match serde_json::from_str(&config_content) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("word_cache_validate_auto_clear 解析配置文件失败: {}，跳过自动清除", e);
                return Ok(false);
            }
        };

        let auto_clear_days = config.get("wordCacheClearDays")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);

        if auto_clear_days == 0 {
            log::info!("自动清除 Word 转换缓存已关闭");
            return Ok(false);
        }

        let last_clear_date = config.get("lastWordCacheClearDate")
            .and_then(|v| v.as_str())
            .unwrap_or("");

        let today = chrono::Local::now().format("%Y-%m-%d").to_string();

        if last_clear_date == today {
            log::info!("今日已执行过自动清除 Word 转换缓存");
            return Ok(false);
        }

        if last_clear_date.is_empty() {
            let mut updated_config = config.clone();
            updated_config["lastWordCacheClearDate"] = serde_json::json!(today);
            let temp_path = config_file.with_extension("json.tmp");
            write_atomic(&temp_path, &config_file, &updated_config)?;
            log::info!("首次设置自动清除 Word 转换缓存日期");
            return Ok(false);
        }

        let last_date = chrono::NaiveDate::parse_from_str(last_clear_date, "%Y-%m-%d")
            .map_err(|e| format!("Failed to parse last word cache clear date: {}", e))?;
        let today_date = chrono::Local::now().date_naive();

        let days_since_last_clear = (today_date - last_date).num_days();

        if days_since_last_clear < auto_clear_days as i64 {
            return Ok(false);
        }
        log::info!("执行自动清除 Word 转换缓存，距上次清除 {} 天", days_since_last_clear);
        today
    };

    // ---------- 第二段：锁外删除，放阻塞线程池 ----------
    let word_cache = paths.cache_dir.join("word-cache");
    tauri::async_runtime::spawn_blocking(move || {
        if word_cache.exists() {
            directory_delete_contents(&word_cache);
            log::info!("自动清除 Word 转换缓存完成");
        }
    })
    .await
    .map_err(|e| format!("Word 缓存清理任务失败: {}", e))?;

    // ---------- 第三段：锁内重新读取再合并写回 ----------
    {
        let _config_guard = config_lock();
        let current = std::fs::read_to_string(&config_file)
            .ok()
            .and_then(|c| serde_json::from_str::<serde_json::Value>(&c).ok());
        match current {
            Some(mut current) => {
                current["lastWordCacheClearDate"] = serde_json::json!(today);
                let temp_path = config_file.with_extension("json.tmp");
                write_atomic(&temp_path, &config_file, &current)?;
            }
            None => log::warn!("自动清除 Word 缓存后重读配置失败，跳过清理日期写回"),
        }
    }

    Ok(true)
}

/// Tauri IPC 命令：获取应用配置目录，不存在则创建
#[tauri::command]
fn dir_fetch_config(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;
    
    if !paths.config_dir.exists() {
        std::fs::create_dir_all(&paths.config_dir)
            .map_err(|e| format!("Failed to create config dir: {}", e))?;
    }
    
    let config_dir_str = paths.config_dir.to_string_lossy().to_string();
    if config_dir_str.is_empty() {
        return Err("配置目录路径为空".to_string());
    }
    Ok(config_dir_str)
}

/// Tauri IPC 命令：获取日志目录
#[tauri::command]
fn dir_fetch_log(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;
    
    if !paths.log_dir.exists() {
        std::fs::create_dir_all(&paths.log_dir)
            .map_err(|e| format!("Failed to create log dir: {}", e))?;
    }
    
    Ok(paths.log_dir.to_string_lossy().to_string())
}


// ==================== 全局状态 ====================

use std::sync::atomic::{AtomicBool, Ordering};

static OOBE_ACTIVE: AtomicBool = AtomicBool::new(false);
static MAIN_SCRIPT_LOADED: AtomicBool = AtomicBool::new(false);
static DOWNLOAD_CANCELLED: AtomicBool = AtomicBool::new(false);
/// 主窗口关闭确认标志：前端保存批注/位置完成后由 app_confirm_close 置位，
/// on_window_event 据此放行 CloseRequested（否则拦截并通知前端先保存）
static CLOSE_CONFIRMED: AtomicBool = AtomicBool::new(false);
/// 关闭询问对话框模式：开启「每次关闭时询问」后，前端弹窗等待用户决策，
/// 远超 6 秒保存兜底。前端弹窗前调用 app_close_dialog_mode 置位，
/// 6 秒兜底计时器据此让位给对话框专用的 10 分钟长兜底。
static CLOSE_DIALOG_MODE: AtomicBool = AtomicBool::new(false);
/// 10 分钟长兜底线程是否已武装（见 app_close_dialog_mode）。
static CLOSE_WATCHDOG_ARMED: AtomicBool = AtomicBool::new(false);

/// 冷启动时通过文件关联传入的文件路径。
/// 不能靠 setup() 里定时 emit("file-opened")：那一刻前端 WebView 可能还没注册
/// listener，事件直接丢失（表现为「启动后要再点一次文件才打开」）。改为存到这里，
/// 前端监听就绪后主动用 app_take_startup_file 拉取。
static STARTUP_FILE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// config.json 读-改-写互斥锁。
/// `settings_save_all` 与 `cache_validate_auto_clear` / `word_cache_validate_auto_clear`
/// 都会「读配置 → 改一个字段 → 原子写回」，并发时后写者会拿旧快照覆盖前写者，
/// 静默丢掉用户设置。所有读写 config.json 的命令都必须持此锁。
static CONFIG_IO_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// 获取配置锁；`panic = "abort"` 下不会有中毒状态，这里仍容错取值
fn config_lock() -> std::sync::MutexGuard<'static, ()> {
    CONFIG_IO_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

// ==================== WebView2 进程故障监控（P1 兜底） ====================
//
// 背景（v0.5.0 后滑动黑屏）：GPU 进程崩溃/驱动重置时 WebView2 会发
// ProcessFailed 事件。GPU 退出优先交前端 JS 自愈（阅读器的 WebGL 探针 +
// _dr_gpu_epoch 重建，见 src/modules/pdf/reader/render.js）；渲染进程退出/
// 无响应时前端自身已死，JS 自愈无从执行，由这里直接 reload 兜底。
// 所有事件都记日志（版本/GPU/时间见设备信息与日志系统）并 emit 给前端。

/// GPU 进程退出累计次数（连续失败升级 reload 的判据）
#[cfg(windows)]
static GPU_PROCESS_EXIT_COUNT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// 最近一次自动 reload 的时刻（毫秒）：渲染进程连崩时节流 reload 风暴
#[cfg(windows)]
static LAST_WEBVIEW_RELOAD_MS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 调度一次自动 WebView reload（10 秒节流）。COM 回调跑在 WebView2 消息循环
/// 线程上，直接在里面 eval 有风险：延迟 500ms 经 app handle 在独立线程执行。
#[cfg(windows)]
fn schedule_webview_reload(app: tauri::AppHandle, reason: &str) {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let last = LAST_WEBVIEW_RELOAD_MS.load(Ordering::SeqCst);
    if last > 0 && now.saturating_sub(last) < 10_000 {
        log::warn!("WebView2 自动 reload 被节流（{}）：距上次 reload 不足 10 秒", reason);
        return;
    }
    LAST_WEBVIEW_RELOAD_MS.store(now, Ordering::SeqCst);
    log::warn!("WebView2 自动 reload（{}）：距上次 reload {} ms",
        reason, now.saturating_sub(last));
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(500));
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.eval("location.reload()");
        }
    });
}

/// 为主窗口安装 WebView2 ProcessFailed 监控（setup 时调用一次）。
/// 注册失败只记日志：监控是纯兜底，不得让主窗口启动失败。
#[cfg(windows)]
fn install_webview2_process_watch(app: &tauri::AppHandle, window: &tauri::WebviewWindow) {
    use webview2_com::Microsoft::Web::WebView2::Win32::COREWEBVIEW2_PROCESS_FAILED_KIND;
    use webview2_com::ProcessFailedEventHandler;

    let app_handle = app.clone();
    if let Err(e) = window.with_webview(move |platform| {
        let controller = platform.controller();
        let webview = match unsafe { controller.CoreWebView2() } {
            Ok(w) => w,
            Err(e) => {
                log::warn!("WebView2 ProcessFailed 监控注册失败（CoreWebView2）: {}", e);
                return;
            }
        };
        let mut token: i64 = 0;
        let app_for_handler = app_handle.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(
            move |_webview, args| {
                let Some(args) = args else { return Ok(()) };
                // 绑定生成器保留 COM 原始风格：kind 是出参（*mut 写入），返回 HRESULT
                let mut kind_out = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                if let Err(e) = unsafe { args.ProcessFailedKind(&mut kind_out) } {
                    log::warn!("WebView2 ProcessFailed：读取 kind 失败: {}", e);
                    return Ok(());
                }
                // kind 值对照 WebView2 SDK 的 COREWEBVIEW2_PROCESS_FAILED_KIND
                let (kind_name, is_gpu, is_render) = match kind_out.0 {
                    0 => ("BrowserProcessExited", false, false),
                    1 => ("RenderProcessExited", false, true),
                    2 => ("RenderProcessUnresponsive", false, true),
                    3 => ("FrameRenderProcessExited", false, true),
                    6 => ("GpuProcessExited", true, false),
                    _ => ("Unknown", false, false),
                };
                log::warn!("WebView2 进程故障: {} (kind={})", kind_name, kind_out.0);
                // 上报前端：阅读器的 GPU 自愈与诊断探针可据此联动
                let _ = app_for_handler.emit(
                    "webview2-process-failed",
                    serde_json::json!({ "kind": kind_out.0, "name": kind_name }),
                );
                // 退出瞬间取证（纯观测）：同步采内存水位 + 每进程明细落盘，
                // 命令行经 PowerShell 异步合并。不影响后续自愈/reload 逻辑。
                spawn_process_failed_forensics(app_for_handler.clone(), kind_out.0, kind_name);
                if is_gpu {
                    // GPU 进程退出：先交前端 JS 自愈（探针每 1.5s 重试重建），
                    // 连续 3 次才升级 reload——单次通常前端能自愈
                    let n = GPU_PROCESS_EXIT_COUNT.fetch_add(1, Ordering::SeqCst) + 1;
                    log::warn!("WebView2 GPU 进程退出累计: {}", n);
                    if n >= 3 {
                        schedule_webview_reload(app_for_handler.clone(), "gpu-process-exited-x3");
                    }
                } else if is_render {
                    // 渲染进程退出/无响应：前端已无响应，JS 自愈无从执行，
                    // 直接 reload 兜底（10 秒节流防连崩风暴）
                    schedule_webview_reload(app_for_handler.clone(), kind_name);
                }
                Ok(())
            },
        ));
        if let Err(e) = unsafe { webview.add_ProcessFailed(&handler, &mut token) } {
            log::warn!("WebView2 ProcessFailed 监控注册失败（add_ProcessFailed）: {}", e);
        } else {
            log::info!("WebView2 ProcessFailed 监控已挂载（GPU 退出→前端自愈优先/连续 3 次升级 reload；渲染进程退出→直接 reload）");
        }
    }) {
        log::warn!("WebView2 ProcessFailed 监控安装失败: {}", e);
    }
}

// ==================== WebView2 进程内存取证与周期采样（2026-12-27 GPU 进程退出事故） ====================
//
// 背景：2026-12-27 12:33:42 GpuProcessExited(kind=6) 累计 1 次，无 Crashpad 转储、
// 无 TDR 事件——现有日志不足以判定退出机制（OOM？驱动重置？有意重启？）。
// 本节是纯观测仪表化，不改变任何现有行为（自愈/reload/节流/emit 均不动）：
// 1) ProcessFailed 退出瞬间（任意 kind）：同步采集系统内存水位 + 全部 msedgewebview2.exe
//    进程的每进程内存明细，log 一行摘要并落 sidecar JSON；再 spawn 独立线程用 PowerShell
//    拉命令行（识别 --type=gpu-process 角色）合并回 sidecar。回调线程只做纯 Win32 采样与
//    小文件写入（毫秒级）；退出是稀有事件，PowerShell spawn 成本可接受。
// 2) 周期采样：独立线程每 30s 采样一次（纯 Win32：Toolhelp 快照 + GetProcessMemoryInfo），
//    超阈值 log::warn 一行；低于阈值静默，每 10 分钟一行 info 心跳（看爬升趋势）。
//    主窗口销毁/应用退出时停线程。
// 依赖说明：全部走已有 windows-sys 0.59 依赖的 feature（Foundation/ProcessStatus/
// ToolHelp/Threading/SystemInformation），未新增顶层依赖；非 Windows 平台不受影响（cfg(windows) 门控）。

/// 单个 msedgewebview2.exe 进程的内存明细（纯 Win32 采样结果，无命令行）
#[cfg(windows)]
struct WebView2ProcSample {
    pid: u32,
    ppid: u32,
    /// 工作集（常驻物理内存）
    working_set: u64,
    /// 峰值工作集
    peak_working_set: u64,
    /// 私有提交内存（GetProcessMemoryInfo 的 PrivateUsage，OOM 判定关键指标）
    private: u64,
}

/// 系统内存水位（GlobalMemoryStatusEx 快照）
#[cfg(windows)]
struct SystemMemWaterLevel {
    total_phys: u64,
    avail_phys: u64,
    total_page_file: u64,
    avail_page_file: u64,
}

/// 字节 → 兆（日志行用，{:.0} 取整 MB）
#[cfg(windows)]
fn bytes_to_mb(bytes: u64) -> f64 {
    bytes as f64 / (1024.0 * 1024.0)
}

/// 系统内存水位：物理内存 + 提交（页面文件）总量与可用量。失败返回 None（调用方记日志）。
#[cfg(windows)]
fn system_mem_water_level() -> Option<SystemMemWaterLevel> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut status = MEMORYSTATUSEX {
            dwLength: 0,
            dwMemoryLoad: 0,
            ullTotalPhys: 0,
            ullAvailPhys: 0,
            ullTotalPageFile: 0,
            ullAvailPageFile: 0,
            ullTotalVirtual: 0,
            ullAvailVirtual: 0,
            ullAvailExtendedVirtual: 0,
        };
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) == 0 {
            return None;
        }
        Some(SystemMemWaterLevel {
            total_phys: status.ullTotalPhys,
            avail_phys: status.ullAvailPhys,
            total_page_file: status.ullTotalPageFile,
            avail_page_file: status.ullAvailPageFile,
        })
    }
}

/// 枚举全部 msedgewebview2.exe 进程并读取内存明细。
/// 纯 Win32：Toolhelp 快照 + OpenProcess + GetProcessMemoryInfo（PROCESS_MEMORY_COUNTERS_EX，
/// PrivateUsage 只在 EX 结构里）。不带命令行——PEB 读取过重，命令行只在退出瞬间经
/// PowerShell 兜底采集。单进程已退出/无权限只跳过该进程，不中断整体。
#[cfg(windows)]
fn sample_webview2_processes() -> Vec<WebView2ProcSample> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let mut out = Vec::new();
    unsafe {
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap.is_null() || snap == INVALID_HANDLE_VALUE {
            return out;
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: 0,
            cntUsage: 0,
            th32ProcessID: 0,
            th32DefaultHeapID: 0,
            th32ModuleID: 0,
            cntThreads: 0,
            th32ParentProcessID: 0,
            pcPriClassBase: 0,
            dwFlags: 0,
            szExeFile: [0; 260],
        };
        entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
        if Process32FirstW(snap, &mut entry) != 0 {
            loop {
                // 按 NUL 截断后不区分大小写比较（WebView2 全部进程都叫 msedgewebview2.exe）
                let name_end = entry.szExeFile.iter().position(|&c| c == 0).unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..name_end]).to_ascii_lowercase();
                if name == "msedgewebview2.exe" {
                    // PROCESS_QUERY_LIMITED_INFORMATION 足够 GetProcessMemoryInfo（Vista+）
                    let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, entry.th32ProcessID);
                    if !h.is_null() && h != INVALID_HANDLE_VALUE {
                        let mut counters = PROCESS_MEMORY_COUNTERS_EX {
                            cb: 0,
                            PageFaultCount: 0,
                            PeakWorkingSetSize: 0,
                            WorkingSetSize: 0,
                            QuotaPeakPagedPoolUsage: 0,
                            QuotaPagedPoolUsage: 0,
                            QuotaPeakNonPagedPoolUsage: 0,
                            QuotaNonPagedPoolUsage: 0,
                            PagefileUsage: 0,
                            PeakPagefileUsage: 0,
                            PrivateUsage: 0,
                        };
                        counters.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
                        // windows-sys 0.59 的签名收 *mut PROCESS_MEMORY_COUNTERS，而 EX 结构是它的
                        // 超集（C API 按 cb 大小识别结构版本），传 EX 指针即标准用法
                        let counters_ptr =
                            &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS;
                        if GetProcessMemoryInfo(h, counters_ptr, counters.cb) != 0 {
                            out.push(WebView2ProcSample {
                                pid: entry.th32ProcessID,
                                ppid: entry.th32ParentProcessID,
                                working_set: counters.WorkingSetSize as u64,
                                peak_working_set: counters.PeakWorkingSetSize as u64,
                                private: counters.PrivateUsage as u64,
                            });
                        }
                        CloseHandle(h);
                    }
                }
                if Process32NextW(snap, &mut entry) == 0 {
                    break;
                }
            }
        }
        CloseHandle(snap);
    }
    out
}

// ---- 周期采样（轻量，默认开） ----

/// 采样间隔（秒）
#[cfg(windows)]
const MEM_SAMPLER_INTERVAL_SECS: u64 = 30;
/// 告警阈值：全部 msedgewebview2.exe 进程私有内存合计（字节）。1.5GB——
/// 8GB 内存机器正常使用通常 <800MB，持续超过说明异常堆积（按机器可调）。
#[cfg(windows)]
const MEM_SAMPLER_PRIVATE_WARN_BYTES: u64 = 1536 * 1024 * 1024;
/// 告警阈值：系统提交内存占用百分比 =（页面文件总量-可用）/总量。90%——
/// 提交内存耗尽是 Chromium 进程退出的直接原因之一（按机器可调）。
#[cfg(windows)]
const MEM_SAMPLER_COMMIT_WARN_PCT: u64 = 90;
/// 心跳 info 日志间隔：每 MEM_SAMPLER_INTERVAL_SECS × N 秒一行（30s × 20 = 10 分钟）
#[cfg(windows)]
const MEM_SAMPLER_HEARTBEAT_TICKS: u32 = 20;

/// 周期采样线程停止标志（循环内每秒检查一次）
#[cfg(windows)]
static WEBVIEW2_MEM_SAMPLER_STOP: AtomicBool = AtomicBool::new(false);
/// 周期采样线程是否已启动（防重复启动）
#[cfg(windows)]
static WEBVIEW2_MEM_SAMPLER_STARTED: AtomicBool = AtomicBool::new(false);

/// 一轮采样：枚举 msedgewebview2 进程 + 系统水位，判阈值并记日志。
/// 超阈值（私有合计或提交占用）→ warn 一行（带 top 私有进程）；
/// 低于阈值静默，每 MEM_SAMPLER_HEARTBEAT_TICKS 轮一行 info 心跳（看爬升趋势）。
#[cfg(windows)]
fn sample_webview2_memory_tick(tick: u32) {
    let Some(water) = system_mem_water_level() else {
        log::warn!("WebView2 内存采样：GlobalMemoryStatusEx 失败，跳过本轮");
        return;
    };
    let procs = sample_webview2_processes();
    if procs.is_empty() {
        // 没有 WebView2 进程（未启动/已全部退出）：无采样对象，静默
        return;
    }
    let private_sum: u64 = procs.iter().map(|p| p.private).sum();
    let ws_sum: u64 = procs.iter().map(|p| p.working_set).sum();
    let commit_pct = if water.total_page_file > 0 {
        water.total_page_file.saturating_sub(water.avail_page_file).saturating_mul(100)
            / water.total_page_file
    } else {
        0
    };
    // top3 私有进程（日志摘要，定位哪个进程在堆积）
    let mut top: Vec<&WebView2ProcSample> = procs.iter().collect();
    top.sort_by(|a, b| b.private.cmp(&a.private));
    top.truncate(3);
    let top_str: String = top
        .iter()
        .map(|p| format!("{}={:.0}MB", p.pid, bytes_to_mb(p.private)))
        .collect::<Vec<_>>()
        .join(",");
    if private_sum > MEM_SAMPLER_PRIVATE_WARN_BYTES || commit_pct >= MEM_SAMPLER_COMMIT_WARN_PCT {
        log::warn!(
            "WebView2 内存采样超阈值: 进程数={} 私有合计={:.0}MB 工作集合计={:.0}MB 提交={}% ({:.0}MB/{:.0}MB) 可用物理={:.0}MB/{:.0}MB top私有: {}",
            procs.len(),
            bytes_to_mb(private_sum),
            bytes_to_mb(ws_sum),
            commit_pct,
            bytes_to_mb(water.total_page_file.saturating_sub(water.avail_page_file)),
            bytes_to_mb(water.total_page_file),
            bytes_to_mb(water.avail_phys),
            bytes_to_mb(water.total_phys),
            top_str
        );
    } else if tick % MEM_SAMPLER_HEARTBEAT_TICKS == 0 {
        log::info!(
            "WebView2 内存采样心跳: 进程数={} 私有合计={:.0}MB 工作集合计={:.0}MB 提交={}% 可用物理={:.0}MB",
            procs.len(),
            bytes_to_mb(private_sum),
            bytes_to_mb(ws_sum),
            commit_pct,
            bytes_to_mb(water.avail_phys)
        );
    }
}

/// 启动 WebView2 内存周期采样线程（setup 时调用一次）。
/// 独立 std::thread：每 MEM_SAMPLER_INTERVAL_SECS 秒采样一轮，超阈值 warn 一行，
/// 否则静默，每 10 分钟 info 心跳。主窗口销毁/应用退出/停止标志置位时停线程。
/// 纯观测：启动与采样失败只记日志，不影响主流程。
#[cfg(windows)]
fn start_webview2_memory_sampler(app: tauri::AppHandle) {
    if WEBVIEW2_MEM_SAMPLER_STARTED.swap(true, Ordering::SeqCst) {
        return; // 已启动过
    }
    std::thread::spawn(move || {
        log::info!(
            "WebView2 内存采样线程已启动（每 {}s 一次；私有合计 >{}MB 或提交 >{}% 告警；每 {} 分钟心跳）",
            MEM_SAMPLER_INTERVAL_SECS,
            MEM_SAMPLER_PRIVATE_WARN_BYTES / (1024 * 1024),
            MEM_SAMPLER_COMMIT_WARN_PCT,
            MEM_SAMPLER_INTERVAL_SECS * MEM_SAMPLER_HEARTBEAT_TICKS as u64 / 60
        );
        let mut tick: u32 = 0;
        loop {
            // 每次睡 1 秒、共 MEM_SAMPLER_INTERVAL_SECS 秒：停止标志能被及时响应
            let mut stopped = WEBVIEW2_MEM_SAMPLER_STOP.load(Ordering::SeqCst);
            for _ in 0..MEM_SAMPLER_INTERVAL_SECS {
                if stopped {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_secs(1));
                stopped = WEBVIEW2_MEM_SAMPLER_STOP.load(Ordering::SeqCst);
            }
            if stopped {
                break;
            }
            // 主窗口已销毁（应用正在退出）：停止采样
            if app.get_webview_window("main").is_none() {
                log::info!("WebView2 内存采样：主窗口已销毁，采样线程退出");
                break;
            }
            tick = tick.wrapping_add(1);
            sample_webview2_memory_tick(tick);
        }
        log::info!("WebView2 内存采样线程已停止");
    });
}

// ---- ProcessFailed 退出瞬间取证 ----

/// sidecar 取证文件保留上限：文件名带毫秒时间戳（13 位定长），按名排序即时间序，
/// 超出丢最旧。ProcessFailed 是稀有事件，20 份 ≈ 数百 KB，足够覆盖多起完整事故。
#[cfg(windows)]
const FORENSICS_KEEP_SIDECARS: usize = 20;

/// 清理超量的 gpu-process-failed-*.json sidecar（只删本前缀文件，不碰其它日志/快照）。
#[cfg(windows)]
fn prune_forensics_sidecars(dir: &std::path::Path) {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with("gpu-process-failed-") && n.ends_with(".json"))
        .collect();
    if names.len() <= FORENSICS_KEEP_SIDECARS {
        return;
    }
    names.sort();
    for old in &names[..names.len() - FORENSICS_KEEP_SIDECARS] {
        let _ = std::fs::remove_file(dir.join(old));
    }
}

/// sidecar 取证文件目录：与日志器同目录（AppPaths.log_dir = config_dir/log）；
/// 失败退到 dirs::config_dir()/SECTL.viewpdf/log（与 app_init_run 日志器同根）。
#[cfg(windows)]
fn webview2_forensics_log_dir(app: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    if let Ok(paths) = AppPaths::new(app) {
        return Some(paths.log_dir);
    }
    dirs::config_dir().map(|d| d.join("SECTL.viewpdf").join("log"))
}

/// ProcessFailed 退出瞬间取证（任意 kind）：纯观测，不改变自愈/reload 行为。
/// 阶段一（同步，COM 回调线程上执行）：系统内存水位 + 全部 msedgewebview2 每进程
/// 内存明细 → log 一行摘要 + sidecar JSON 落盘（纯 Win32 采样 + 小文件写入，毫秒级，
/// 不阻塞回调）。阶段二（独立线程）：PowerShell Get-CimInstance 拉命令行（识别
/// --type=gpu-process 角色）合并回 sidecar；退出是稀有事件，spawn 成本可接受。
/// 所有失败只记日志不上抛。
#[cfg(windows)]
fn spawn_process_failed_forensics(app: tauri::AppHandle, kind: i32, kind_name: &str) {
    let log_dir = webview2_forensics_log_dir(&app);
    // ---- 阶段一：同步采样（回调线程上，毫秒级） ----
    let water = system_mem_water_level();
    let procs = sample_webview2_processes();
    let private_sum: u64 = procs.iter().map(|p| p.private).sum();
    let ws_sum: u64 = procs.iter().map(|p| p.working_set).sum();
    let (commit_pct, commit_used, total_page) = match water.as_ref() {
        Some(w) if w.total_page_file > 0 => (
            w.total_page_file.saturating_sub(w.avail_page_file).saturating_mul(100) / w.total_page_file,
            w.total_page_file.saturating_sub(w.avail_page_file),
            w.total_page_file,
        ),
        _ => (0, 0, 0),
    };
    // top3 私有进程（日志摘要）
    let mut top: Vec<&WebView2ProcSample> = procs.iter().collect();
    top.sort_by(|a, b| b.private.cmp(&a.private));
    top.truncate(3);
    let top_str: String = top
        .iter()
        .map(|p| format!("{}={:.0}MB", p.pid, bytes_to_mb(p.private)))
        .collect::<Vec<_>>()
        .join(",");
    let ts_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let sidecar_path = log_dir
        .as_ref()
        .map(|dir| dir.join(format!("gpu-process-failed-{}.json", ts_ms)));
    let water_desc = match water.as_ref() {
        Some(w) => format!(
            "可用物理={:.0}MB/{:.0}MB 提交={}%({:.0}MB/{:.0}MB)",
            bytes_to_mb(w.avail_phys),
            bytes_to_mb(w.total_phys),
            commit_pct,
            bytes_to_mb(commit_used),
            bytes_to_mb(total_page)
        ),
        None => "系统内存采集失败".to_string(),
    };
    // 一行摘要（关键数字全带上，日志里一眼定位）
    log::warn!(
        "WebView2 进程退出取证: {} (kind={}) WebView2进程数={} 私有合计={:.0}MB 工作集合计={:.0}MB | {} | top私有: {} | sidecar={}",
        kind_name,
        kind,
        procs.len(),
        bytes_to_mb(private_sum),
        bytes_to_mb(ws_sum),
        water_desc,
        top_str,
        sidecar_path
            .as_ref()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|| "未落盘".to_string())
    );
    // sidecar JSON（原子写：tmp + rename，与 diag 快照同约定）
    if let Some(dir) = log_dir.as_ref() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Some(path) = sidecar_path.as_ref() {
        let system_memory = match water.as_ref() {
            Some(w) => serde_json::json!({
                "total_phys": w.total_phys,
                "avail_phys": w.avail_phys,
                "total_page_file": w.total_page_file,
                "avail_page_file": w.avail_page_file,
                "commit_pct": commit_pct,
            }),
            None => serde_json::json!({ "error": "GlobalMemoryStatusEx 失败" }),
        };
        let payload = serde_json::json!({
            "ts_ms": ts_ms,
            "ts_local": chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f %:z").to_string(),
            "kind": kind,
            "kind_name": kind_name,
            "system_memory": system_memory,
            "totals": {
                "count": procs.len(),
                "private_sum": private_sum,
                "working_set_sum": ws_sum,
            },
            "webview2_processes": procs
                .iter()
                .map(|p| serde_json::json!({
                    "pid": p.pid,
                    "ppid": p.ppid,
                    "working_set": p.working_set,
                    "peak_working_set": p.peak_working_set,
                    "private": p.private,
                }))
                .collect::<Vec<_>>(),
        });
        let tmp = path.with_extension("tmp");
        match serde_json::to_string_pretty(&payload) {
            Ok(body) => {
                if std::fs::write(&tmp, body.as_bytes()).is_ok() {
                    let _ = std::fs::rename(&tmp, path);
                    log::info!("WebView2 进程退出取证：sidecar 已落盘 {}", path.display());
                    if let Some(dir) = log_dir.as_ref() {
                        prune_forensics_sidecars(dir);
                    }
                } else {
                    log::warn!("WebView2 进程退出取证：sidecar 临时文件写入失败");
                }
            }
            Err(e) => log::warn!("WebView2 进程退出取证：sidecar JSON 序列化失败: {}", e),
        }
    } else {
        log::warn!("WebView2 进程退出取证：无法确定日志目录，sidecar 未落盘");
    }
    // ---- 阶段二：独立线程 PowerShell 拉命令行并合并回 sidecar ----
    std::thread::spawn(move || {
        let Some(sidecar) = sidecar_path else {
            log::warn!("WebView2 进程退出取证：sidecar 路径缺失，跳过 CIM 命令行采集");
            return;
        };
        // WMI 查询：全部 msedgewebview2.exe 的 pid/父 pid/命令行/内存，ConvertTo-Json 输出。
        // stdout 重定向到暂存文件而非管道：命令行可能很长，避免管道写满阻塞子进程。
        let script = "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine,WorkingSetSize,PageFileUsage | ConvertTo-Json -Compress";
        let cim_tmp = sidecar.with_extension("cim.tmp");
        let out_file = match std::fs::File::create(&cim_tmp) {
            Ok(f) => f,
            Err(e) => {
                log::warn!("WebView2 进程退出取证：CIM 暂存文件创建失败: {}", e);
                return;
            }
        };
        let mut child = match std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .stdout(std::process::Stdio::from(out_file))
            .stderr(std::process::Stdio::piped())
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                log::warn!("WebView2 进程退出取证：CIM 采集启动失败: {}", e);
                let _ = std::fs::remove_file(&cim_tmp);
                return;
            }
        };
        // 15 秒超时：PowerShell 在锁定机器上可能卡住，不让线程无限等
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        let mut timed_out = false;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if std::time::Instant::now() >= deadline {
                        timed_out = true;
                        let _ = child.kill();
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
                Err(e) => {
                    log::warn!("WebView2 进程退出取证：CIM 子进程等待失败: {}", e);
                    let _ = child.kill();
                    let _ = std::fs::remove_file(&cim_tmp);
                    return;
                }
            }
        }
        if timed_out {
            log::warn!("WebView2 进程退出取证：CIM 命令行采集超时（15s），已终止");
            let _ = std::fs::remove_file(&cim_tmp);
            return;
        }
        let text = match std::fs::read_to_string(&cim_tmp) {
            Ok(t) => t,
            Err(e) => {
                log::warn!("WebView2 进程退出取证：CIM 输出读取失败: {}", e);
                let _ = std::fs::remove_file(&cim_tmp);
                return;
            }
        };
        let parsed: serde_json::Value = match serde_json::from_str(text.trim()) {
            Ok(v) => v,
            Err(e) => {
                log::warn!("WebView2 进程退出取证：CIM 输出解析失败: {}", e);
                let _ = std::fs::remove_file(&cim_tmp);
                return;
            }
        };
        // PowerShell 在只剩一个进程时返回单个对象（非数组）：归一成数组
        let cim_arr: Vec<serde_json::Value> = match parsed {
            serde_json::Value::Array(a) => a,
            serde_json::Value::Null => Vec::new(),
            other => vec![other],
        };
        // 角色统计：命令行 --type= 参数（gpu-process / renderer / 其余为 browser、utility 等）
        let mut gpu = 0usize;
        let mut render = 0usize;
        let mut other = 0usize;
        for p in &cim_arr {
            let cl = p.get("CommandLine").and_then(|v| v.as_str()).unwrap_or("");
            if cl.contains("--type=gpu-process") {
                gpu += 1;
            } else if cl.contains("--type=renderer") {
                render += 1;
            } else {
                other += 1;
            }
        }
        log::warn!(
            "WebView2 进程退出取证：CIM 命令行已采集 gpu-process={} renderer={} 其他={} (共 {})",
            gpu,
            render,
            other,
            cim_arr.len()
        );
        // 合并回 sidecar（读 → 插入 cim_processes → 原子替换）；失败则保留原始 CIM 文件供事后翻查
        let mut merged = false;
        if let Ok(original) = std::fs::read_to_string(&sidecar) {
            if let Ok(mut obj) = serde_json::from_str::<serde_json::Value>(&original) {
                if let Some(map) = obj.as_object_mut() {
                    map.insert("cim_processes".to_string(), serde_json::Value::Array(cim_arr));
                    let body = serde_json::to_string_pretty(&obj).unwrap_or(original);
                    let tmp = sidecar.with_extension("tmp");
                    if std::fs::write(&tmp, body.as_bytes()).is_ok() && std::fs::rename(&tmp, &sidecar).is_ok() {
                        merged = true;
                    }
                }
            }
        }
        if merged {
            let _ = std::fs::remove_file(&cim_tmp);
        } else {
            let kept = sidecar.with_extension("cim.json");
            let _ = std::fs::rename(&cim_tmp, &kept);
            log::warn!("WebView2 进程退出取证：CIM 明细未合并进 sidecar，已保留原始文件 {}", kept.display());
        }
    });
}

// ==================== 设置窗口 ====================

/// Tauri IPC 命令：切换窗口最大化/还原状态
#[tauri::command]
async fn window_toggle_maximize(app: tauri::AppHandle) -> Result<(), String> {
    let window = app.get_webview_window("main")
        .ok_or("Main window not found")?;
    if window.is_maximized().unwrap_or(false) {
        window.unmaximize().map_err(|e| format!("Failed to unmaximize: {}", e))?;
    } else {
        window.maximize().map_err(|e| format!("Failed to maximize: {}", e))?;
    }
    Ok(())
}

/// Tauri IPC 命令：获取应用版本号（编译时注入）
#[tauri::command]
fn app_fetch_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Tauri IPC 命令：获取当前操作系统平台标识
#[tauri::command]
fn app_fetch_platform() -> String {
    #[cfg(target_os = "windows")]
    { "windows".to_string() }
    #[cfg(target_os = "linux")]
    { "linux".to_string() }
    #[cfg(target_os = "macos")]
    { "macos".to_string() }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    { "unknown".to_string() }
}

/// 构建身份：编译期注入的版本号 + release tag
///
/// 两者必须一起给前端：`CARGO_PKG_VERSION` 区分不了预发布与正式版
/// （`v0.3.0-Bata2` 与 `v0.3.0` 的 Cargo 版本都是 `0.3.0`），
/// tag 才是通道的唯一事实来源。见 build.rs。
#[derive(Debug, Clone, Serialize, Deserialize)]
struct AppBuildInfo {
    version: String,
    tag: String,
    /// 解析出的语义化版本（已剥 `v`/`V` 前缀），前端据此做比较
    semver: String,
    prerelease: bool,
}

#[tauri::command]
fn app_fetch_build_info() -> AppBuildInfo {
    let version = env!("CARGO_PKG_VERSION").to_string();
    let tag = option_env!("VIEWPDF_BUILD_TAG")
        .unwrap_or("")
        .trim()
        .to_string();
    let tag = if tag.is_empty() {
        format!("v{}", version)
    } else {
        tag
    };
    let semver = version_strip_tag_prefix(&tag);
    let prerelease = version_has_prerelease(&semver);
    AppBuildInfo {
        version,
        tag,
        semver,
        prerelease,
    }
}

/// 剥掉 tag 的 `v` / `V` 前缀
fn version_strip_tag_prefix(tag: &str) -> String {
    tag.trim().trim_start_matches(['v', 'V']).to_string()
}

/// 粗判是否预发布：`-` 之后有内容即算（标准 semver / 本仓库的 `-Bata1`），
/// 第三段数字后直接粘着字母后缀（服务端 tag 形如 `v0.7.5beta1`）也算。
///
/// 只按 `-` 切分时后者会被判成正式版：`current_is_prerelease` 错成 false，
/// `resolve_update_route` 就会把 beta 构建分到 updater 快路径上。
fn version_has_prerelease(semver: &str) -> bool {
    if let Some((_, rest)) = semver.split_once('-') {
        return !rest.is_empty();
    }
    // 无 `-`：核心三段之后的第三段若含字母，就是 `0.7.5beta1` 这种形态。
    match semver.split('.').nth(2) {
        Some(patch) => patch.chars().any(|c| c.is_ascii_alphabetic()),
        None => false,
    }
}

#[cfg(test)]
mod version_has_prerelease_tests {
    use super::version_has_prerelease;

    /// 两种真实 tag 写法都必须判成预发布：本地 build.rs 的 `-Bata1`
    /// 与服务端的 `X.Y.ZbetaN`（无 `-`）。
    #[test]
    fn detects_both_tag_styles() {
        assert!(version_has_prerelease("0.7.5-Bata1"));
        assert!(version_has_prerelease("0.7.5beta1"));
        assert!(version_has_prerelease("1.0.0-rc.1"));
        assert!(!version_has_prerelease("0.7.5"));
        assert!(!version_has_prerelease("0.7.5.1"));
        assert!(!version_has_prerelease("0.7.5-"));
    }
}

/// SECTL 分发 API 主机：版本查询 + 包列表都走这里
const SECTL_API_HOST: &str = "appwrite.sectl.cn";

/// 更新下载的可信来源域名。
///
/// 下载产物随后会被 `update_install_release` **执行**，所以这份名单就是信任边界：
/// 名单外的域名即便能返回 302 也不放行。四个来源对应三级回退链：
/// 1. `appwrite.sectl.cn` —— SECTL 分发接口，302 到 `stk.sectl.cn` 服务器镜像
/// 2. `stk.sectl.cn` —— 上一条 302 的落点（reqwest 会自动跟随，故也要在名单内）
/// 3. `gh-proxy.com` —— GitHub 镜像，国内直连 GitHub 常不可用
/// 4. `github.com` —— 最终兜底
const UPDATE_ALLOWED_HOSTS: [&str; 4] = [
    "appwrite.sectl.cn",
    "stk.sectl.cn",
    "gh-proxy.com",
    "github.com",
];

fn url_validate_update_source(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!("Invalid update URL scheme: {}", parsed.scheme()));
    }

    let host = parsed.host_str().unwrap_or("");

    // 镜像：真实目标在 path 里，必须拆出来按同样的规则再判一次。
    // 用解析后的 host 判断，而不是原始字符串前缀：`https://GH-PROXY.com/...`
    // 的 host 已被解析器归一成小写 gh-proxy.com，字符串前缀却匹配不上，
    // 内层目标就会被整个跳过 —— 镜像变成万能跳板。
    if host == "gh-proxy.com" {
        let target = parsed.path().trim_start_matches('/');
        let inner = url::Url::parse(target)
            .map_err(|e| format!("Invalid mirror URL: {}", e))?;
        // 外层是 TLS 不能替明文的内层跳转背书
        if inner.scheme() != "https" {
            return Err(format!("Update mirror target must be https: {}", inner.scheme()));
        }
        let inner_host = inner.host_str().unwrap_or("");
        if !UPDATE_ALLOWED_HOSTS.contains(&inner_host) {
            return Err(format!("Update mirror target not allowed: {}", inner_host));
        }
        return Ok(());
    }

    if !UPDATE_ALLOWED_HOSTS.contains(&host) {
        return Err(format!("Update URL host not allowed: {}", host));
    }
    Ok(())
}

/// 把前端/用户提供的文件名清洗为可安全 join 的单一文件名。
///
/// 只取最后一段并拒绝 `..`/`.`/空/含 `:`/含 NUL 的名字 ——
/// 否则 `..\..\x.exe` 这类名字会把文件写到目标目录之外。
fn sanitize_file_name(raw: &str) -> Result<String, String> {
    let normalized = raw.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or("");
    if base.is_empty() || base == "." || base == ".." {
        return Err(format!("Invalid file name: {}", raw));
    }
    if base.contains(':') || base.contains('\0') {
        return Err(format!("Invalid file name: {}", raw));
    }
    Ok(base.to_string())
}

#[cfg(test)]
mod update_source_tests {
    use super::*;

    /// 下载产物随后会被执行，所以白名单就是信任边界：只有明确可信的
    /// https 主机放行，镜像的真实目标也要单独校验。
    #[test]
    fn update_source_whitelist_accepts_only_trusted_https() {
        // 正常候选链
        assert!(url_validate_update_source("https://appwrite.sectl.cn/api/x").is_ok());
        assert!(url_validate_update_source("https://stk.sectl.cn/x.exe").is_ok());
        assert!(url_validate_update_source("https://github.com/SECTL/ViewPDF/x.exe").is_ok());
        assert!(url_validate_update_source(
            "https://gh-proxy.com/https://github.com/SECTL/ViewPDF/x.exe"
        ).is_ok());

        // 只允许 https
        assert!(url_validate_update_source("http://github.com/x").is_err());
        // 主机必须在名单里
        assert!(url_validate_update_source("https://evil.com/x").is_err());
        // userinfo 不能冒充主机
        assert!(url_validate_update_source("https://github.com@evil.com/x").is_err());
        // 不是 URL
        assert!(url_validate_update_source("not a url").is_err());
    }

    /// gh-proxy 是前缀式镜像：真实目标在路径里。内层目标必须同样受限，
    /// 否则它就是万能跳板。大小写变体不能绕过这条（host 解析后是小写，
    /// 而字符串前缀比较区分大小写）。
    #[test]
    fn update_mirror_cannot_forward_to_untrusted_target() {
        assert!(url_validate_update_source("https://gh-proxy.com/https://evil.com/x").is_err());
        assert!(url_validate_update_source("https://GH-PROXY.com/https://evil.com/x").is_err());
        // 内层也必须是 https：外层 TLS 不能替明文的内层跳转背书
        assert!(url_validate_update_source("https://gh-proxy.com/http://github.com/x").is_err());
        // 前缀相似但不是镜像主机
        assert!(url_validate_update_source("https://gh-proxy.com.evil.com/https://github.com/x").is_err());
    }

    /// 文件名只允许单一名字，绝不能靠 `..` 或盘符写到目标目录之外。
    #[test]
    fn file_name_sanitizer_rejects_traversal() {
        assert_eq!(sanitize_file_name("a/b/c.exe").unwrap(), "c.exe");
        assert_eq!(sanitize_file_name("..\\..\\x.exe").unwrap(), "x.exe");
        assert_eq!(sanitize_file_name("C:\\dir\\x.exe").unwrap(), "x.exe");
        for bad in ["", ".", "..", "a/..", "a/.", "C:evil.exe", "x\0y"] {
            assert!(sanitize_file_name(bad).is_err(), "{:?} 必须拒绝", bad);
        }
    }

    /// MD5 会被拼进缓存文件名：只接受 32 位十六进制，大小写归一。
    #[test]
    fn hex_md5_validator_normalizes_and_rejects_junk() {
        let good = "0123456789abcdef0123456789ABCDEF";
        assert_eq!(validate_hex_md5(good).unwrap(), good.to_ascii_lowercase());
        assert_eq!(validate_hex_md5("  0123456789abcdef0123456789abcdef  ").unwrap(),
            "0123456789abcdef0123456789abcdef");
        assert!(validate_hex_md5("../../x").is_err());
        assert!(validate_hex_md5(&"g".repeat(32)).is_err());
        assert!(validate_hex_md5(&"a".repeat(31)).is_err());
        assert!(validate_hex_md5(&"a".repeat(33)).is_err());
    }
}

/// 遥测出口域名白名单：POST 走自建 Appwrite，GET 走 freeipapi 查 IP 归属地。
///
/// 两个命令都直接接受前端传入的 URL，若不做域名限制，页面内任意脚本
/// 都能拿它当 SSRF 跳板访问内网。
///
/// `ipapi.co` 已移除（2026-10-03）：它对所有客户端返回 Cloudflare 挑战页 403，
/// 兼底永久失效。名单只留真正在用的域名 —— 名单越窄，SSRF 面越小。
const TELEMETRY_ALLOWED_HOSTS: [&str; 2] = ["appwrite.sectl.cn", "freeipapi.com"];

fn url_validate_telemetry(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!("Invalid telemetry URL scheme: {}", parsed.scheme()));
    }
    let host = parsed.host_str().unwrap_or("");
    if !TELEMETRY_ALLOWED_HOSTS.contains(&host) {
        return Err(format!("Telemetry URL host not allowed: {}", host));
    }
    Ok(())
}

/// 进程级复用的 HTTP 客户端（短超时，API / 心跳用）。
///
/// `reqwest::Client` 持有连接池、DNS 缓存与 TLS 会话；每次调用新建等于每次
/// 重做 TCP 握手 + TLS 全握手。心跳是每 4 分钟的常驻行为，这个成本是持续的。
/// 创建失败时退回默认客户端，不让所有网络命令一起 panic。
fn http_client() -> &'static reqwest::Client {
    static CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
        reqwest::Client::builder()
            .user_agent("ViewPDF")
            .timeout(std::time::Duration::from_secs(10))
            .https_only(true)
            .build()
            .unwrap_or_else(|e| {
                log::error!("创建 HTTP 客户端失败: {}，使用默认客户端", e);
                reqwest::Client::new()
            })
    });
    &CLIENT
}

/// 进程级复用的 HTTP 客户端（长超时，下载安装包用）。
fn http_download_client() -> &'static reqwest::Client {
    static CLIENT: Lazy<reqwest::Client> = Lazy::new(|| {
        reqwest::Client::builder()
            .user_agent("ViewPDF")
            .timeout(std::time::Duration::from_secs(300))
            .build()
            .unwrap_or_else(|e| {
                log::error!("创建下载 HTTP 客户端失败: {}，使用默认客户端", e);
                reqwest::Client::new()
            })
    });
    &CLIENT
}

/// 校验 MD5 十六进制串（前端 `main_calculate_md5` 产出 32 位小写十六进制）。
///
/// 该值会被直接拼进缓存文件名，不校验即可用 `../../x` 穿越目录。
fn validate_hex_md5(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if normalized.len() != 32 || !normalized.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("Invalid file hash: {}", raw));
    }
    Ok(normalized)
}

/// Tauri IPC 命令：更新检查用的 HTTP GET（绕过 CORS）
///
/// 只做传输，不含任何业务判断：端点选择、通道判定、版本比较、包选择全在前端
/// `modules/update/` 里 —— 那些是纯函数，可以被 `.workbuddy/verify/` 真跑验证；
/// 留在 Rust 侧就只能靠人肉读代码 review。
///
/// 域名白名单只放 `appwrite.sectl.cn`：版本与包信息一律取自 SECTL 分发接口，
/// 客户端不再直连 GitHub（既避开 GitHub 限流，也避开国内直连不通）。
#[tauri::command]
async fn update_http_get(url: String) -> Result<String, String> {
    let parsed = url::Url::parse(&url).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!("Invalid update URL scheme: {}", parsed.scheme()));
    }
    if parsed.host_str() != Some(SECTL_API_HOST) {
        return Err(format!(
            "Update API host not allowed: {}",
            parsed.host_str().unwrap_or("")
        ));
    }

    let response = http_client()
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("网络错误: {}", e))?;

    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("读取响应失败: {}", e))?;

    // 非 2xx 不当错误抛出：接口用 404 + JSON 体表达「该通道没有领先版本」，
    // 这是**正常业务结果**（例如没有预发布版），由前端按 body 语义处理。
    // 这里把状态码一起交回去，避免前端为了看状态码再发一次请求。
    Ok(serde_json::json!({
        "status": status.as_u16(),
        "body": text,
    })
    .to_string())
}

/// 遥测 HTTP POST 请求（绕过 CORS）
#[tauri::command]
async fn telemetry_http_post(url: String, body: String) -> Result<String, String> {
    url_validate_telemetry(&url)?;

    let response = http_client()
        .post(&url)
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|e| format!("Network error: {}", e))?;

    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|e| format!("Failed to read response: {}", e))?;

    if !status.is_success() {
        log::warn!("Telemetry POST failed: status={}, body={}", status, text);
        return Err(format!("HTTP error: {} - {}", status, text));
    }

    Ok(text)
}

/// 遥测 HTTP GET 请求（绕过 CORS）
#[tauri::command]
async fn telemetry_http_get(url: String) -> Result<String, String> {
    url_validate_telemetry(&url)?;

    let response = http_client()
        .get(&url)
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| format!("Network error: {}", e))?;

    if !response.status().is_success() {
        return Err(format!("HTTP error: {}", response.status()));
    }

    let text = response
        .text()
        .await
        .map_err(|e| format!("Failed to read response: {}", e))?;

    Ok(text)
}

/// 获取 CPU 和 GPU 信息
#[tauri::command]
async fn telemetry_fetch_cpu_gpu() -> Result<String, String> {
    // sysinfo 刷新与 wmic 子进程都是同步重活，不能占 tokio worker
    tauri::async_runtime::spawn_blocking(telemetry_collect_cpu_gpu)
        .await
        .map_err(|e| format!("CPU/GPU 信息采集失败: {}", e))?
}

fn telemetry_collect_cpu_gpu() -> Result<String, String> {
    let mut result = String::new();

    // 获取 CPU 信息
    // 只刷新 CPU 列表：new_all() 会把内存、磁盘、网络、组件、用户和**全部进程**
    // 一并刷新，这里只用了 cpus()[0].brand() 一个字段。
    let sys = sysinfo::System::new_with_specifics(
        sysinfo::RefreshKind::nothing().with_cpu(sysinfo::CpuRefreshKind::nothing()),
    );
    let cpus = sys.cpus();
    if !cpus.is_empty() {
        let cpu_brand = cpus[0].brand().trim();
        if !cpu_brand.is_empty() {
            result.push_str(cpu_brand);
        }
    }

    // 获取 GPU 信息（Windows）
    #[cfg(windows)]
    {
        use std::process::Command;
        let output = Command::new("wmic")
            .args(["path", "win32_VideoController", "get", "name"])
            .output();

        if let Ok(output) = output {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let lines: Vec<&str> = stdout.lines().collect();
            // 跳过第一行 "Name"，获取所有 GPU
            let gpus: Vec<&str> = lines
                .iter()
                .skip(1)
                .map(|l| l.trim())
                .filter(|l| !l.is_empty())
                .collect();

            if !gpus.is_empty() {
                if !result.is_empty() {
                    result.push_str(" | ");
                }
                result.push_str(&gpus.join(", "));
            }
        }
    }

    if result.is_empty() {
        result = "Unknown".to_string();
    }

    Ok(result)
}

/// 备份损坏的配置文件，文件名带时间戳
fn config_backup_corrupted(config_path: &std::path::Path) {
    let parent = config_path.parent().unwrap_or_else(|| std::path::Path::new("."));
    let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
    let backup_name = format!("config.json.corrupted_{}", timestamp);
    let backup_path = parent.join(&backup_name);
    if let Err(e) = std::fs::copy(config_path, &backup_path) {
        log::warn!("备份损坏的配置文件失败: {}", e);
    } else {
        log::info!("损坏的配置文件已备份到: {:?}", backup_path);
    }
}

/// 生成默认配置（各字段均设初始值）
fn config_fetch_default() -> serde_json::Value {
    serde_json::json!({
        "language": "zh-CN",
        // 帧率模式默认 high：与 src/main.js 的 DRAW_CONFIG.frameRateMode 和
        // src/oobe.js 的 state.frameRateMode 保持一致，三处默认值必须同步修改。
        "frameRateMode": "high",
        "dprLimit": 2,
        "dynamicDprEnabled": true,
        "momentumEnabled": true,
        "pinchMomentumEnabled": false,
        "sidebarThumbHighRes": false,
        "dprMin": 1,
        "dprMax": 4,
        "dprStep": 0.5,
        "penSizePresets": [2, 5, 10, 15, 21],
        "penColors": [
            {"r": 52, "g": 152, "b": 219},
            {"r": 46, "g": 204, "b": 113},
            {"r": 231, "g": 76, "b": 60},
            {"r": 243, "g": 156, "b": 18},
            {"r": 155, "g": 89, "b": 182},
            {"r": 26, "g": 188, "b": 156},
            {"r": 52, "g": 73, "b": 94},
            {"r": 233, "g": 30, "b": 99},
            {"r": 0, "g": 188, "b": 212},
            {"r": 139, "g": 195, "b": 74},
            {"r": 255, "g": 87, "b": 34},
            {"r": 103, "g": 58, "b": 183},
            {"r": 121, "g": 85, "b": 72},
            {"r": 0, "g": 0, "b": 0},
            {"r": 255, "g": 255, "b": 255}
        ],
        "autoClearCacheDays": 15,
        "lastCacheClearDate": "",
        // 外观：深浅色模式（light / dark / system）。旧键 theme（主题包名）已删除，
        // settings_fetch_all 会把 simplify→light、dark→dark 一次性迁移过来。
        "themeMode": "light",
        // 强调色：预设键或 "custom"（此时读 themeAccentCustom 的 Hex）。
        "themeAccent": "blue",
        "themeAccentCustom": "#3b82f6",
        // 阅读器工具栏位置：right-bottom / left-bottom / bottom-center。
        "toolbarPosition": "right-bottom",
        "macosTitleBar": true,
        "showToolbarText": false,
        // 「移动」工具改用 Windows 光标造型图标。放进 defaults 才能吃到
        // config_validate_and_merge 的 bool 类型校验（同 macosTitleBar）。
        "moveCursorIcon": false,
        // 阅读器工具栏是否显示全屏按钮。默认**显示**：这是新增能力，
        // 藏起来等于没人找得到。放进 defaults 同样是为了吃到 bool 校验。
        "showFullscreenButton": true,
        "eraserSizePresets": [5, 15, 25, 38, 50],
        "penEffectMode": "limited",
        "wordCacheClearDays": 30,
        "lastWordCacheClearDate": "",
        "developerMode": false,
        // 开发者高压模式：在 1080p 窗口上模拟 4K 设备像素负载（×2 DPR 预算），
        // 仅用于性能测试。只在 developerMode 开启时生效；放进 defaults 才能
        // 吃到 config_validate_and_merge 的 bool 类型校验。
        "devHighPressureMode": false,
        // 实验性渲染开关（默认关闭）：L2 位图缓存 / 批注预加载 / 画布冷备。
        // 与 devHighPressureMode 同理，放进 defaults 才能吃到
        // config_validate_and_merge 的 bool 类型校验。
        "devL2BitmapCache": false,
        "devAnnotationPreload": false,
        "devCanvasSpill": false,
        // 预渲染总开关（开发者实验，正向键）：默认开启，只有显式 false 才停预渲染。
        // 正值为 true 才能被 config_validate_and_merge 的 bool 校验接受；缺省保持旧行为。
        "devPrerender": true,
        "devPrerenderNav": true,
        "devPrerenderScroll": true,
        "devPrerenderPrefetch": true,
        "penMinWidthRatio": 0.2,
        // 真实笔感：独立宽度模型（压力 0.6–1.4 + 速度 + 首尾包络），
        // 开启时接管钢笔效果。放进 defaults 才能吃到 bool 类型校验。
        "penRealFeelEnabled": false,
        "lastOpenDoc": null,
        "restoreLastDoc": true,
        // 渲染性能档位（low / balanced / high）。首次运行的 OOBE 会调
        // device_detect_all 按硬件自动预选，用户可在「文档阅读器」设置页改。
        // 放进 defaults 才能吃到 config_validate_and_merge 的类型校验
        // （未知键会被原样保留、不校验），档位值拼错时才能被挡下。
        "renderPerfTier": "balanced",
        // 聚合纹理预算上限（MB）：位图 L1、L2、显示画布池、批注瓦片四项预算
        // 之和的天花板。高内存/高压模式会把它们放大数倍，低端核显可能因此
        // 丢掉 GPU 进程（整窗黑掉）。放进 defaults 才能吃到数值范围校验。
        "gpuTextureBudgetMB": 1024,
        // 复杂文字兼容模式：开启后用系统字体补全 PDF 缺失字形。
        // 放进 defaults 才能吃到 config_validate_and_merge 的 bool 类型校验。
        "systemFontFallback": false,
        // 自动更新档位：off / check / download / install，默认关闭。
        //   check    = 启动查一次 + 每 6 小时复查，有更新时主页显示入口
        //   download = 再在后台静默下载，完成后提示可安装
        //   install  = 再在退出应用时静默安装（正式版构建才生效），下次打开即新版
        // 放进 defaults 才能吃到 config_validate_and_merge 的类型校验；
        // 旧键 autoCheckUpdate / autoDownloadUpdate 由 config_migrate_legacy_keys 迁移。
        "autoUpdateMode": "off",
        // 应用内快捷更新：默认开启。关闭后 stable+Windows 也走旧的完整安装包路径，
        // 用于新更新模式出问题时可快速回退。放进 defaults 才能吃到 bool 类型校验。
        "inAppUpdate": true,
        // 更新通道：stable / prerelease。之前不在 defaults 里，等于不过类型校验。
        "updateChannel": "stable",
        // 实验性功能：纯文字页用文字层直接上屏，含图片/图形的页仍走原有栅格渲染。
        // 默认 false（老配置升级后保持关闭）；放进 defaults 才能吃到
        // config_validate_and_merge 的 bool 类型校验。
        "experimentalTextLayer": false,
        // 高内存模式：内存充裕的电脑主动开启，拉大预加载/预挂载与缓存窗口。
        // 放进 defaults 才能吃到 config_validate_and_merge 的 bool 类型校验。
        "highMemoryMode": false,
        // 惯性速率档位（slow / normal / fast / ultra）：对应不同阻力。
        // 放进 defaults 才能吃到类型校验，非法值由 config_sanitize_value 挡下。
        "momentumLevel": "normal",
        // 极低配置模式：内存很少 / CPU 很慢的旧电脑。与高内存模式互斥（极低优先），
        // 强制关闭 L2 位图缓存、缩略图高清与实验性纯文字直排。
        // 放进 defaults 才能吃到 bool 类型校验。
        "extremeLowSpecMode": false
    })
}

/// JSON 值的类型名称（用于类型校验）
fn json_type_name(v: &serde_json::Value) -> &'static str {
    match v {
        serde_json::Value::Null => "null",
        serde_json::Value::Bool(_) => "bool",
        serde_json::Value::Number(_) => "number",
        serde_json::Value::String(_) => "string",
        serde_json::Value::Array(_) => "array",
        serde_json::Value::Object(_) => "object",
    }
}

/// 校验并合并配置：类型不匹配的字段跳过现有值，保留默认值，并将字段名加入 recovered
fn config_validate_and_merge(
    existing: &serde_json::Value,
    defaults: &serde_json::Value,
    recovered: &mut Vec<String>,
) -> serde_json::Value {
    if let (Some(existing_obj), Some(defaults_obj)) = (existing.as_object(), defaults.as_object()) {
        let mut merged = serde_json::Map::new();
        
        for (key, value) in defaults_obj {
            merged.insert(key.clone(), value.clone());
        }
        
        for (key, value) in existing_obj {
            if let Some(default_val) = defaults_obj.get(key) {
                // 默认值为 null 的字段（如 lastOpenDoc）是可空字段，运行期可为任意类型
                if default_val.is_null()
                    || json_type_name(value) == json_type_name(default_val)
                {
                    if !config_sanitize_value(key, value) {
                        log::warn!(
                            "配置项 '{}' 数值异常 ({}), 已恢复默认值",
                            key, value
                        );
                        recovered.push(key.clone());
                    } else {
                        merged.insert(key.clone(), value.clone());
                    }
                } else {
                    log::warn!(
                        "配置项 '{}' 类型异常 (期望 {}, 实际 {})，已恢复默认值",
                        key, json_type_name(default_val), json_type_name(value)
                    );
                    recovered.push(key.clone());
                }
            } else {
                merged.insert(key.clone(), value.clone());
            }
        }
        
        return serde_json::Value::Object(merged);
    }
    
    defaults.clone()
}

/// 对特定配置字段做数值范围检测。返回 true 表示数值在合理范围内，false 表示异常。
fn config_sanitize_value(key: &str, value: &serde_json::Value) -> bool {
    match key {
        "dprLimit" | "dprMin" | "dprMax" => {
            value.as_f64().is_some_and(|n| (0.5..=16.0).contains(&n))
        }
        "dprStep" => {
            value.as_f64().is_some_and(|n| (0.1..=4.0).contains(&n))
        }
        "overlayDpr" => {
            value.as_f64().is_some_and(|n| (0.25..=8.0).contains(&n))
        }
        // 聚合纹理预算（MB）：低于 128 连一页 4K 位图都装不下，高于 8192 没有意义。
        "gpuTextureBudgetMB" => {
            value.as_f64().is_some_and(|n| (128.0..=8192.0).contains(&n))
        }
        // 惯性速率：只接受四档之一（映射在 motion.js 的 DR_MOMENTUM_FRICTION）
        "momentumLevel" => {
            matches!(value.as_str(), Some("slow") | Some("normal") | Some("fast") | Some("ultra"))
        }
        // 自动更新档位：只接受四档之一（语义在 auto-update.js）。
        // 拼错的值会静默退回 off —— 那正是「开关看起来开了却不更新」的来源，
        // 所以必须在这里挡下并记入 recovered。
        "autoUpdateMode" => {
            matches!(value.as_str(), Some("off") | Some("check") | Some("download") | Some("install"))
        }
        // 更新通道：只接受 stable / prerelease，与 autoUpdateMode 同口径挡下拼错值。
        "updateChannel" => {
            matches!(value.as_str(), Some("stable") | Some("prerelease"))
        }
        "autoClearCacheDays" => {
            value.as_f64().is_some_and(|n| (0.0..=3650.0).contains(&n))
        }
        "penMinWidthRatio" => {
            value.as_f64().is_some_and(|n| (0.0..=1.0).contains(&n))
        }
        "penWidth" | "eraserSize" => {
            value.as_f64().is_some_and(|n| (0.5..=500.0).contains(&n))
        }
        "maxScaleImage" => {
            value.as_f64().is_some_and(|n| (1.0..=20.0).contains(&n))
        }
        "gestureFrameDelta" => {
            value.as_f64().is_some_and(|n| (1.0..=500.0).contains(&n))
        }
        "penTailDuration" => {
            value.as_f64().is_some_and(|n| (0.0..=2000.0).contains(&n))
        }
        _ => true,
    }
}

/// settings_fetch_all 命令的返回结构
#[derive(Serialize)]
struct SettingsResult {
    settings: serde_json::Value,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    recovered: Vec<String>,
}

/// Tauri IPC 命令：读取配置文件，校验并合并后返回完整配置。
///
/// 配置文件不存在时返回默认配置；读取/解析失败时备份损坏文件并返回默认配置；
/// 字段类型异常时自动恢复为默认值并记录到 recovered 列表。
#[tauri::command]
async fn settings_fetch_all(app: tauri::AppHandle) -> Result<SettingsResult, String> {
    let paths = AppPaths::new(&app)?;

    // 确保配置目录存在（首次启动或异常删除后防御）
    if !paths.config_dir.exists() {
        if let Err(e) = std::fs::create_dir_all(&paths.config_dir) {
            log::warn!("创建配置目录失败: {}", e);
        }
    }

    // 与 settings_save_all / cache_validate_auto_clear 共用一把锁：本命令不只是读，
    // 它还会把迁移/恢复结果写回 config.json。不持锁时一次并发保存会被读到的旧
    // 快照整体覆盖（静默丢设置）。
    let _config_guard = config_lock();
    let (settings, recovered) = config_load_and_merge(&paths.config_path)?;
    Ok(SettingsResult { settings, recovered })
}

/// 读取 config.json，迁移旧键、与默认值校验合并，必要时写回。
///
/// 调用方必须已持有 `config_lock()`：本函数会「读 → 改 → 写」config.json。
fn config_load_and_merge(
    config_path: &std::path::Path,
) -> Result<(serde_json::Value, Vec<String>), String> {
    let default_config = config_fetch_default();

    if !config_path.exists() {
        log::info!("配置文件不存在，使用默认配置");
        return Ok((default_config, Vec::new()));
    }

    let config_content = match std::fs::read_to_string(config_path) {
        Ok(c) => c,
        Err(e) => {
            log::warn!("读取配置文件失败: {}，使用默认配置", e);
            config_backup_corrupted(config_path);
            return Ok((default_config, Vec::new()));
        }
    };

    let existing_config = match serde_json::from_str::<serde_json::Value>(&config_content) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("解析配置文件失败: {}，使用默认配置", e);
            config_backup_corrupted(config_path);
            return Ok((default_config, Vec::new()));
        }
    };

    let existing_config = config_migrate_legacy_keys(existing_config);
    let mut recovered: Vec<String> = Vec::new();
    let merged_config = config_validate_and_merge(&existing_config, &default_config, &mut recovered);

    if merged_config != existing_config {
        let merged_str = serde_json::to_string_pretty(&merged_config)
            .map_err(|e| format!("序列化配置失败: {}", e))?;
        std::fs::write(config_path, merged_str)
            .map_err(|e| format!("保存配置失败: {}", e))?;
    }

    if !recovered.is_empty() {
        let timestamp = chrono::Local::now().format("%Y%m%d_%H%M%S");
        let backup_name = format!("config.json.before_recovery_{}", timestamp);
        if let Some(parent_dir) = config_path.parent() {
            let backup_path = parent_dir.join(&backup_name);
            let _ = std::fs::write(&backup_path, &config_content);
            log::info!("恢复前的配置已备份到: {:?}", backup_path);
        } else {
            log::warn!("配置路径无父目录，跳过备份: {:?}", config_path);
        }
    }

    Ok((merged_config, recovered))
}

/// 旧键一次性迁移（幂等：迁完即删，第二次读取什么也不做）。
fn config_migrate_legacy_keys(mut existing_config: serde_json::Value) -> serde_json::Value {
    // 2026-12 主题重构：旧键 theme（主题包名）迁移为 themeMode。
    // simplify=浅色、dark=深色；其余值（用户自建主题包已随功能一起删除）回落 light。
    if let Some(old) = existing_config
        .get("theme")
        .and_then(|v| v.as_str())
        .map(str::to_string)
    {
        if let Some(m) = existing_config.as_object_mut() {
            if !m.contains_key("themeMode") {
                m.insert("themeMode".into(), serde_json::json!(
                    if old.contains("dark") { "dark" } else { "light" }
                ));
                log::info!("配置迁移: theme={} → themeMode", old);
            }
            m.remove("theme");
        }
    }

    // 自动更新三开关合并为一个档位下拉：check+download → download，
    // 只 check → check，都没开 → off。已有 autoUpdateMode 时不再覆盖，
    // 但旧键仍要删掉，避免两个事实来源并存。
    let legacy_mode = existing_config.as_object().and_then(|m| {
        let has_old = m.contains_key("autoCheckUpdate") || m.contains_key("autoDownloadUpdate");
        if !has_old || m.contains_key("autoUpdateMode") {
            return None;
        }
        let check = m.get("autoCheckUpdate").and_then(|v| v.as_bool()).unwrap_or(false);
        let download = m.get("autoDownloadUpdate").and_then(|v| v.as_bool()).unwrap_or(false);
        Some(if !check { "off" } else if download { "download" } else { "check" })
    });
    if let Some(mode) = legacy_mode {
        if let Some(m) = existing_config.as_object_mut() {
            m.insert("autoUpdateMode".into(), serde_json::json!(mode));
            log::info!("配置迁移: autoCheckUpdate/autoDownloadUpdate → autoUpdateMode={}", mode);
        }
    }
    if let Some(m) = existing_config.as_object_mut() {
        m.remove("autoCheckUpdate");
        m.remove("autoDownloadUpdate");
    }
    existing_config
}

#[cfg(test)]
mod config_tests {
    use super::*;

    /// 每个测试一个独立临时目录，避免并行测试互相看到对方的备份文件。
    fn temp_config(tag: &str) -> (std::path::PathBuf, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "vp-config-{}-{}-{}",
            tag,
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("config.json");
        (dir, path)
    }

    fn backup_count(dir: &std::path::Path, prefix: &str) -> usize {
        std::fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with(prefix))
            .count()
    }

    fn on_disk(path: &std::path::Path) -> serde_json::Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    /// 旧版配置对象。用下标赋值而不是 JSON 字面量：`tests/theme-mode.mjs` 有一条
    /// 「defaults 里不再有 theme 键」的文本守卫（`"theme"\s*:`），字面量会误触发。
    fn legacy_theme_config(theme: &str) -> serde_json::Value {
        let mut v = serde_json::json!({ "language": "en-US" });
        v["theme"] = serde_json::json!(theme);
        v
    }

    #[test]
    fn missing_config_returns_defaults_without_creating_file() {
        let (dir, path) = temp_config("missing");
        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg, config_fetch_default());
        assert!(recovered.is_empty());
        assert!(!path.exists(), "只读路径不应凭空创建配置文件");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 损坏 JSON 不能让配置永久不可用：备份坏文件，本次用默认值。
    #[test]
    fn corrupt_json_is_backed_up_and_defaults_returned() {
        let (dir, path) = temp_config("corrupt");
        std::fs::write(&path, "{ this is not json").unwrap();
        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg, config_fetch_default());
        assert!(recovered.is_empty());
        assert_eq!(backup_count(&dir, "config.json.corrupted_"), 1, "损坏文件必须先备份");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// theme → themeMode 只迁移一次：第二次读取既不再写盘，也不再产生备份。
    #[test]
    fn legacy_theme_key_migrates_once_and_is_idempotent() {
        let (dir, path) = temp_config("theme");
        std::fs::write(&path, serde_json::to_string(&legacy_theme_config("dark")).unwrap()).unwrap();

        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg["themeMode"], serde_json::json!("dark"));
        assert!(cfg.get("theme").is_none(), "旧键必须删除");
        assert_eq!(cfg["language"], serde_json::json!("en-US"), "其它键不受影响");
        assert!(recovered.is_empty());

        let disk = on_disk(&path);
        assert_eq!(disk["themeMode"], serde_json::json!("dark"));
        assert!(disk.get("theme").is_none(), "迁移结果要落盘");

        let before = std::fs::read_to_string(&path).unwrap();
        let (cfg2, _) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg2, cfg);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before, "迁移必须幂等（不重复写盘）");
        assert_eq!(backup_count(&dir, "config.json.before_recovery_"), 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 与 themeMode 同时存在时以 themeMode 为准，旧键仍然删除。
    #[test]
    fn legacy_theme_does_not_override_existing_theme_mode() {
        let (dir, path) = temp_config("theme-both");
        let mut v = serde_json::json!({ "themeMode": "light" });
        v["theme"] = serde_json::json!("dark");
        std::fs::write(&path, serde_json::to_string(&v).unwrap()).unwrap();
        let (cfg, _) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg["themeMode"], serde_json::json!("light"));
        assert!(cfg.get("theme").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 自动更新三开关合并为单一档位：check+download → download，只 check → check，
    /// 都没开 → off；旧键必须删除，且迁移结果写回后第二次读取不再变化。
    #[test]
    fn legacy_auto_update_keys_migrate_to_mode_once() {
        for (raw, expect) in [
            (r#"{"autoCheckUpdate":true,"autoDownloadUpdate":true}"#, "download"),
            (r#"{"autoCheckUpdate":true}"#, "check"),
            (r#"{"autoCheckUpdate":false,"autoDownloadUpdate":true}"#, "off"),
        ] {
            let (dir, path) = temp_config("auto-update");
            std::fs::write(&path, raw).unwrap();
            let (cfg, recovered) = config_load_and_merge(&path).unwrap();
            assert_eq!(cfg["autoUpdateMode"], serde_json::json!(expect), "raw={raw}");
            assert!(cfg.get("autoCheckUpdate").is_none(), "旧键必须删除");
            assert!(cfg.get("autoDownloadUpdate").is_none(), "旧键必须删除");
            assert!(recovered.is_empty());
            let (cfg2, _) = config_load_and_merge(&path).unwrap();
            assert_eq!(cfg2, cfg, "迁移必须幂等");
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// 已有 autoUpdateMode 时旧键不得覆盖它（新键是唯一事实来源）。
    #[test]
    fn legacy_auto_update_keys_do_not_override_existing_mode() {
        let (dir, path) = temp_config("auto-update-both");
        std::fs::write(&path, r#"{"autoUpdateMode":"install","autoCheckUpdate":true}"#).unwrap();
        let (cfg, _) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg["autoUpdateMode"], serde_json::json!("install"));
        assert!(cfg.get("autoCheckUpdate").is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 类型错误：坏字段回默认值并备份，好字段原样保留，恢复结果写回磁盘。
    #[test]
    fn wrong_type_recovers_to_default_and_is_backed_up() {
        let (dir, path) = temp_config("type");
        std::fs::write(&path, r#"{"dprLimit":"huge","language":"en-US"}"#).unwrap();

        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg["dprLimit"], serde_json::json!(2), "类型错误必须回默认值");
        assert_eq!(cfg["language"], serde_json::json!("en-US"), "好字段必须保留");
        assert_eq!(recovered, vec!["dprLimit".to_string()]);
        assert_eq!(backup_count(&dir, "config.json.before_recovery_"), 1);
        assert_eq!(on_disk(&path)["dprLimit"], serde_json::json!(2), "恢复结果要写回");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 类型对但数值越界同样要恢复（config_sanitize_value 的职责）。
    #[test]
    fn out_of_range_number_recovers_to_default() {
        let (dir, path) = temp_config("range");
        std::fs::write(&path, r#"{"dprLimit":999}"#).unwrap();
        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg["dprLimit"], serde_json::json!(2));
        assert_eq!(recovered, vec!["dprLimit".to_string()]);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 未知键必须原样保留（前向兼容：旧版本不能吃掉新版本写的键）。
    /// 默认值为 null 的字段是可空字段，任何形状都接受。
    #[test]
    fn unknown_keys_survive_and_null_default_accepts_any_shape() {
        let (dir, path) = temp_config("unknown");
        std::fs::write(
            &path,
            r#"{"myFutureKey":{"nested":[1,2,3]},"lastOpenDoc":{"path":"x.pdf","page":7}}"#,
        )
        .unwrap();
        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg["myFutureKey"], serde_json::json!({"nested":[1,2,3]}), "未知键必须原样保留");
        assert_eq!(cfg["lastOpenDoc"]["page"], serde_json::json!(7), "默认 null 的字段接受任意形状");
        assert!(recovered.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 完整合法的配置不应被重写（否则每次启动都改 mtime，还会与并发保存抢锁）。
    #[test]
    fn complete_valid_config_is_not_rewritten() {
        let (dir, path) = temp_config("stable");
        let defaults = config_fetch_default();
        std::fs::write(&path, serde_json::to_string_pretty(&defaults).unwrap()).unwrap();
        let before = std::fs::read_to_string(&path).unwrap();

        let (cfg, recovered) = config_load_and_merge(&path).unwrap();
        assert_eq!(cfg, defaults);
        assert!(recovered.is_empty());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), before, "没有变化就不该写盘");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 配置锁的并发压力：8 线程 × 20 次「读 → 改 → 写」。
    ///
    /// 每次都必须在 config_lock 内完成整个读改写，最终文件一个键都不能少。
    /// 去掉锁（或只锁读、不锁写）后，后写者会拿旧快照覆盖前写者，键就会丢。
    #[test]
    fn concurrent_read_modify_write_under_config_lock_loses_no_keys() {
        let (dir, path) = temp_config("concurrent");
        std::fs::write(&path, "{}").unwrap();
        let threads: Vec<_> = (0..8)
            .map(|t| {
                let p = path.clone();
                std::thread::spawn(move || {
                    for i in 0..20 {
                        let _guard = config_lock();
                        let mut v: serde_json::Value = std::fs::read_to_string(&p)
                            .ok()
                            .and_then(|s| serde_json::from_str(&s).ok())
                            .unwrap_or_else(|| serde_json::json!({}));
                        v[format!("k{}_{}", t, i)] = serde_json::json!(i);
                        std::fs::write(&p, serde_json::to_string(&v).unwrap()).unwrap();
                    }
                })
            })
            .collect();
        for h in threads {
            h.join().unwrap();
        }
        let final_v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        let missing: Vec<String> = (0..8)
            .flat_map(|t| (0..20).map(move |i| format!("k{}_{}", t, i)))
            .filter(|k| final_v.get(k).is_none())
            .collect();
        assert!(missing.is_empty(), "并发保存丢了 {} 个键: {:?}", missing.len(), missing);
        let _ = std::fs::remove_dir_all(dir);
    }

    /// 根不是对象（数组/字符串/null）→ 整份回默认值，不能 panic。
    #[test]
    fn non_object_root_falls_back_to_defaults() {
        for raw in ["[1,2,3]", "\"hello\"", "null", "42"] {
            let (dir, path) = temp_config("root");
            std::fs::write(&path, raw).unwrap();
            let (cfg, _) = config_load_and_merge(&path).unwrap();
            assert_eq!(cfg, config_fetch_default(), "root={}", raw);
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// 将传入的 settings 合并到默认配置中（无类型校验，用于文件损坏的紧急恢复）
fn config_apply_settings_to_defaults(defaults: &serde_json::Value, settings: &serde_json::Value) -> serde_json::Value {
    let mut merged = defaults.clone();
    if let Some(obj) = merged.as_object_mut() {
        if let Some(new_obj) = settings.as_object() {
            for (key, value) in new_obj {
                obj.insert(key.clone(), value.clone());
            }
        }
    }
    merged
}

/// Tauri IPC 命令：增量保存配置（用原子写入避免文件损坏）
///
/// 现有配置与传入设置按 key 合并，先写临时文件再 rename 实现原子替换。
/// 写入前校验传入值类型，类型不匹配的字段将被跳过。
/// 配置文件损坏时备份并回退默认配置。
#[tauri::command]
async fn settings_save_all(app: tauri::AppHandle, settings: serde_json::Value) -> Result<(), String> {
    // 配置「读 → 改 → 原子写」必须与其它 config.json 写入者互斥，
    // 否则并发保存会拿旧快照覆盖，静默丢设置（无 await，guard 不跨挂起点）
    let _config_guard = config_lock();
    let paths = AppPaths::new(&app)?;
    
    if !paths.config_dir.exists() {
        std::fs::create_dir_all(&paths.config_dir).map_err(|e| e.to_string())?;
    }
    
    let config_path = &paths.config_path;
    let temp_path = config_path.with_extension("json.tmp");
    
    let default_config = config_fetch_default();
    
    let existing_settings: serde_json::Value = match std::fs::read_to_string(config_path) {
        Ok(content) => {
            match serde_json::from_str::<serde_json::Value>(&content) {
                Ok(mut existing) => {
                    if let Some(obj) = existing.as_object_mut() {
                        if let Some(new_obj) = settings.as_object() {
                            for (key, value) in new_obj {
                                if let Some(default_val) = default_config.get(key) {
                                    // 默认值为 null 的字段（如 lastOpenDoc）是可空字段，运行期可为任意类型
                                    if default_val.is_null()
                                        || json_type_name(value) == json_type_name(default_val)
                                    {
                                        obj.insert(key.clone(), value.clone());
                                    } else {
                                        log::warn!(
                                            "保存配置时跳过字段 '{}'：类型不匹配 (期望 {}, 实际 {})",
                                            key, json_type_name(default_val), json_type_name(value)
                                        );
                                    }
                                } else {
                                    obj.insert(key.clone(), value.clone());
                                }
                            }
                        }
                    }
                    existing
                }
                Err(e) => {
                    log::warn!("保存时解析配置文件失败: {}，使用默认配置", e);
                    config_backup_corrupted(config_path);
                    return write_atomic(&temp_path, config_path, &config_apply_settings_to_defaults(&default_config, &settings));
                }
            }
        }
        Err(e) => {
            if config_path.exists() {
                log::warn!("保存时读取配置文件失败: {}，使用默认配置", e);
                config_backup_corrupted(config_path);
            }
            return write_atomic(&temp_path, config_path, &config_apply_settings_to_defaults(&default_config, &settings));
        }
    };
    
    write_atomic(&temp_path, config_path, &existing_settings)
}

/// 原子写入 JSON 到文件（临时文件 + rename）
fn write_atomic(temp_path: &std::path::Path, config_path: &std::path::Path, value: &serde_json::Value) -> Result<(), String> {
    let config_str = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    std::fs::write(temp_path, &config_str).map_err(|e| e.to_string())?;
    std::fs::rename(temp_path, config_path).map_err(|e| {
        let _ = std::fs::remove_file(temp_path);
        format!("Failed to rename config file: {}", e)
    })?;
    Ok(())
}

/// Tauri IPC 命令（Windows）：检测 ViewStage/ViewPDF 是否已设为 PDF 默认打开程序
///
/// 分别检查 HKCU UserChoice 和 HKCR 注册表路径
#[cfg(target_os = "windows")]
#[tauri::command]
async fn filetype_validate_pdf_default() -> Result<bool, String> {
    use winreg::RegKey;
    use winreg::enums::*;
    
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    
    if let Ok(prog_id_key) = hkcu.open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice") {
        if let Ok(prog_id) = prog_id_key.get_value::<String, _>("ProgId") {
            if prog_id.contains("ViewStage") || prog_id.contains("viewstage") || prog_id.contains("ViewPDF") || prog_id.contains("viewpdf") {
                return Ok(true);
            }
        }
    }
    
    let hkcr = RegKey::predef(HKEY_CLASSES_ROOT);
    if let Ok(pdf_key) = hkcr.open_subkey(".pdf") {
        if let Ok(default_prog) = pdf_key.get_value::<String, _>("") {
            if default_prog.contains("ViewStage") || default_prog.contains("viewstage") || default_prog.contains("ViewPDF") || default_prog.contains("viewpdf") {
                return Ok(true);
            }
        }
    }
    
    Ok(false)
}

/// Tauri IPC 命令（非 Windows）：PDF 默认程序检测始终返回 false
#[cfg(not(target_os = "windows"))]
#[tauri::command]
async fn filetype_validate_pdf_default() -> Result<bool, String> {
    Ok(false)
}

/// Tauri IPC 命令（Windows）：检测 Word 文档（.docx/.doc）是否关联到 ViewStage/ViewPDF
#[cfg(target_os = "windows")]
#[tauri::command]
async fn filetype_validate_word_default() -> Result<bool, String> {
    use winreg::RegKey;
    use winreg::enums::*;

    fn check_ext(hkcu: &RegKey, ext: &str) -> Result<bool, String> {
        let path = format!("Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{}\\UserChoice", ext);
        if let Ok(prog_id_key) = hkcu.open_subkey(&path) {
            if let Ok(prog_id) = prog_id_key.get_value::<String, _>("ProgId") {
                if prog_id.contains("ViewStage") || prog_id.contains("viewstage") || prog_id.contains("ViewPDF") || prog_id.contains("viewpdf") {
                    return Ok(true);
                }
            }
        }
        let hkcr = RegKey::predef(HKEY_CLASSES_ROOT);
        if let Ok(ext_key) = hkcr.open_subkey(ext) {
            if let Ok(default_prog) = ext_key.get_value::<String, _>("") {
                if default_prog.contains("ViewStage") || default_prog.contains("viewstage") || default_prog.contains("ViewPDF") || default_prog.contains("viewpdf") {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    }

    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    if check_ext(&hkcu, ".docx")? || check_ext(&hkcu, ".doc")? {
        return Ok(true);
    }
    Ok(false)
}

/// Tauri IPC 命令（非 Windows）：Word 文档检测始终返回 false
#[cfg(not(target_os = "windows"))]
#[tauri::command]
async fn filetype_validate_word_default() -> Result<bool, String> {
    Ok(false)
}

/// 退出/重启前把日志缓冲落盘（BufWriter 不 flush 会丢最后几条）。
fn log_flush_before_exit() {
    log::Log::flush(log::logger());
}

/// 重启当前应用
fn app_restart(app: &tauri::AppHandle) {
    log_flush_before_exit();
    app.restart();
}

/// Tauri IPC 命令：删除整个配置目录后重启应用
#[tauri::command]
async fn settings_delete_all(app: tauri::AppHandle) -> Result<(), String> {
    let paths = AppPaths::new(&app)?;
    
    if paths.config_dir.exists() {
        std::fs::remove_dir_all(&paths.config_dir).map_err(|e| e.to_string())?;
        
        if paths.config_dir.exists() {
            return Err("配置目录删除失败".to_string());
        }
    }
    
    app_restart(&app);
    
    Ok(())
}

/// Tauri IPC 命令：重启应用进程
#[tauri::command]
async fn app_restart_process(app: tauri::AppHandle) -> Result<(), String> {
    app_restart(&app);
    
    Ok(())
}

/// Tauri IPC 命令：取消正在进行的更新下载
#[tauri::command]
async fn update_download_cancel() -> Result<(), String> {
    DOWNLOAD_CANCELLED.store(true, Ordering::SeqCst);
    log::info!("已发送下载取消信号");
    Ok(())
}
/// 启动时清理历史更新安装包：updates 目录只保留最新一个安装包
/// （保护"已下载待安装"的最新包不被误删），其余历史包全部删除。
/// 安装器正在运行时文件被占用，删除会静默失败，不影响安装流程
fn updates_cleanup_on_startup(app: &tauri::AppHandle) {
    let paths = match AppPaths::new(app) {
        Ok(p) => p,
        Err(_) => return,
    };
    let updates_dir = &paths.updates_dir;
    if !updates_dir.exists() {
        return;
    }

    // 收集 (路径, 修改时间, 大小)，仅处理文件
    let mut files: Vec<(std::path::PathBuf, std::time::SystemTime, u64)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(updates_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let meta = match entry.metadata() {
                Ok(m) => m,
                Err(_) => continue,
            };
            let modified = meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH);
            files.push((path, modified, meta.len()));
        }
    }
    if files.len() <= 1 {
        return;
    }

    // 按修改时间排序，保留最新一个，删除其余历史包
    files.sort_by_key(|(_, mtime, _)| *mtime);
    let mut removed_size: u64 = 0;
    let mut removed_count: u32 = 0;
    for (path, _, size) in files.iter().take(files.len() - 1) {
        if std::fs::remove_file(path).is_ok() {
            removed_size += size;
            removed_count += 1;
        }
    }
    if removed_count > 0 {
        log::info!(
            "启动清理：删除 {} 个历史更新安装包，释放 {:.2} MB",
            removed_count,
            removed_size as f64 / 1024.0 / 1024.0
        );
    }
}

/// Tauri IPC 命令：下载更新文件
///
/// `urls` 是**有序候选链**，由前端按可信度排好（服务器镜像 → gh-proxy → GitHub），
/// 逐个尝试直到成功。Rust 侧不替前端决定优先级，只负责传输与信任校验。
///
/// 下载产物随后会被 `update_install_release` **执行**，所以每个候选 URL 以及
/// **跟随 302 之后的最终 URL** 都要过 `url_validate_update_source`。只校验初始
/// URL 是不够的：初始地址在白名单里，302 照样能把我们送去任意主机。
#[tauri::command]
async fn update_download_file(
    app: tauri::AppHandle,
    urls: Vec<String>,
    file_name: String,
    version_tag: Option<String>,
) -> Result<String, String> {
    DOWNLOAD_CANCELLED.store(false, Ordering::SeqCst);
    log::info!("开始下载更新，文件: {}", file_name);

    let paths = AppPaths::new(&app)?;
    let updates_dir = &paths.updates_dir;
    std::fs::create_dir_all(updates_dir)
        .map_err(|e| format!("Failed to create updates dir: {}", e))?;

    // 清洗文件名：只允许单一文件名，防 `..\..\x` 写到更新目录之外
    let safe_file_name = sanitize_file_name(&file_name)?;
    let file_path = updates_dir.join(&safe_file_name);
    log::info!("保存路径: {:?}", file_path);

    let _ = &version_tag;

    // 候选链里只要有一个不合法就整体拒绝：宁可整条链作废，也不要「跳过坏的、
    // 拿剩下那条继续下载并执行」。前端构造链时已保证全部合法，这里是兜底。
    if urls.is_empty() {
        return Err("没有可用的下载地址".to_string());
    }
    for u in &urls {
        url_validate_update_source(u)?;
    }

    let fallback_urls: Vec<String> = urls;

    let client = http_download_client();

    // 逐个尝试 URL，直到成功或全部失败
    let mut last_error = String::new();
    let mut succeeded = false;

    for (attempt_idx, download_url) in fallback_urls.iter().enumerate() {
        if DOWNLOAD_CANCELLED.load(Ordering::SeqCst) {
            return Err("Download cancelled".to_string());
        }

        if attempt_idx > 0 {
            log::info!("重试下载: {}", download_url);
            app.emit("update-download-progress", 0).unwrap_or(());
        }

        log::info!("正在发起下载请求...");
        let response = match client.get(download_url).send().await {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                let status = r.status();
                let msg = format!("Download error: {} (HTTP {})", download_url, status);
                log::error!("{}", msg);
                last_error = msg;
                continue;
            }
            Err(e) => {
                let msg = format!("Network error for {}: {}", download_url, e);
                log::error!("{}", msg);
                last_error = msg;
                continue;
            }
        };

        // 302 已被 reqwest 自动跟随，这里拿到的是**最终**地址。
        // 分发接口会 302 到 stk.sectl.cn（白名单内）——但白名单机制的前提是
        // 「落点也必须可信」，因为这个字节流随后会被执行。所以最终地址要再判一次：
        // 初始地址在名单里就放行，等于把 302 当成了绕过白名单的后门。
        if let Err(e) = url_validate_update_source(response.url().as_str()) {
            let msg = format!("拒绝跟随重定向到非白名单地址: {}", response.url());
            log::error!("{} ({})", msg, e);
            return Err(msg);
        }

        let total_size = response.content_length().unwrap_or(0);
        log::info!("文件大小: {} bytes ({:.2} MB)", total_size, total_size as f64 / 1024.0 / 1024.0);

        let mut file = std::fs::File::create(&file_path)
            .map_err(|e| {
                log::error!("创建文件失败: {}", e);
                format!("Failed to create file: {}", e)
            })?;

        let mut downloaded: u64 = 0;
        let mut stream = response.bytes_stream();
        use futures::stream::StreamExt;

        let mut last_reported_progress: u32 = 0;

        log::info!("开始接收数据...");
        let mut stream_error = None;
        while let Some(chunk) = stream.next().await {
            if DOWNLOAD_CANCELLED.load(Ordering::SeqCst) {
                let _ = std::fs::remove_file(&file_path);
                log::info!("下载已被用户取消");
                return Err("Download cancelled".to_string());
            }

            match chunk {
                Ok(data) => {
                    if let Err(e) = file.write_all(&data) {
                        log::error!("写入文件失败: {}", e);
                        stream_error = Some(format!("Failed to write file: {}", e));
                        break;
                    }
                    downloaded += data.len() as u64;

                    if total_size > 0 {
                        let progress = (downloaded as f64 / total_size as f64) * 100.0;
                        let current_progress = progress as u32;
                        if current_progress != last_reported_progress {
                            last_reported_progress = current_progress;
                            log::debug!("下载进度: {}%", current_progress);
                            app.emit("update-download-progress", current_progress).unwrap_or(());
                        }
                    }
                }
                Err(e) => {
                    log::error!("读取数据块失败: {}", e);
                    stream_error = Some(format!("Failed to read chunk: {}", e));
                    break;
                }
            }
        }

        if let Some(err) = stream_error {
            last_error = err;
            let _ = std::fs::remove_file(&file_path);
            continue;
        }

        // 确保最终到达 100%
        if total_size == 0 || last_reported_progress < 100 {
            app.emit("update-download-progress", 100).unwrap_or(());
        }

        file.flush().map_err(|e| {
            log::error!("刷新文件失败: {}", e);
            format!("Failed to flush file: {}", e)
        })?;

        log::info!("下载完成，已保存到: {:?}", file_path);
        succeeded = true;
        break;
    }

    if succeeded {
        Ok(file_path.to_string_lossy().to_string())
    } else {
        Err(last_error)
    }
}

/// Tauri IPC 命令：启动已下载的更新安装包并退出应用
///
/// 启动安装程序后自动退出当前应用，由安装程序接管后续流程
#[tauri::command]
async fn update_install_release(app: tauri::AppHandle, file_path: String) -> Result<(), String> {
    update_install_release_impl(&app, file_path).await
}

/// 启动安装包并退出应用的实现。退出时的自动安装（auto_update_install_on_exit）
/// 复用同一条路径，路径白名单才不会只在手动流程里生效。
async fn update_install_release_impl(app: &tauri::AppHandle, file_path: String) -> Result<(), String> {
    let paths = AppPaths::new(app)?;

    // 只允许执行「更新目录内」的安装包：该命令会 spawn 一个可执行文件，
    // 若不限制路径，页面内任意脚本都能借它执行任意程序。
    std::fs::create_dir_all(&paths.updates_dir)
        .map_err(|e| format!("Failed to create updates dir: {}", e))?;
    let updates_dir = paths.updates_dir.canonicalize()
        .map_err(|e| format!("更新目录不可用: {}", e))?;
    let canonical = std::path::Path::new(&file_path).canonicalize().map_err(|e| {
        log::error!("安装文件不存在或不可访问: {} ({})", file_path, e);
        format!("安装文件不存在: {}", file_path)
    })?;
    if !canonical.starts_with(&updates_dir) {
        log::error!("拒绝执行更新目录之外的文件: {:?}", canonical);
        return Err(format!("安装文件路径不在更新目录内: {}", file_path));
    }

    let path = canonical.as_path();
    log::info!("启动安装程序: {:?}", path);

    #[cfg(target_os = "windows")]
    {
        // 静默安装：更新是应用内发起的，不需要再弹一遍安装向导。
        // NSIS 用 /S，MSI 用 msiexec /qn（UAC 提权框无法隐藏，那是系统行为）。
        // 原先 `cmd /c start` 会完整显示安装包窗口。
        let ext = path.extension().and_then(|e| e.to_str())
            .unwrap_or("").to_ascii_lowercase();
        let spawned = if ext == "msi" {
            std::process::Command::new("msiexec.exe")
                .arg("/i").arg(path)
                .arg("/qn").arg("/norestart")
                .spawn()
        } else {
            std::process::Command::new(path).arg("/S").spawn()
        };
        spawned.map_err(|e| {
            log::error!("启动安装程序失败: {}", e);
            format!("启动安装程序失败: {}", e)
        })?;
    }

    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new("open")
            .arg(path)
            .spawn()
            .map_err(|e| {
                log::error!("启动安装程序失败: {}", e);
                format!("启动安装程序失败: {}", e)
            })?;
    }

    // 延迟退出以确保 IPC 响应返回前端
    let app_clone = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        log_flush_before_exit();
        app_clone.exit(0);
    });

    Ok(())
}

// ==================== 应用内更新（tauri-plugin-updater）====================
//
// 只服务 stable + Windows：检查仍由前端 checkForUpdate（SECTL）决定，这里只做
// check（拿展示信息）和 download_and_install（下载、验签、静默安装、自动重启）。
// beta / Linux 走上面旧的 update_download_file + update_install_release 完整安装包路径。

#[derive(Serialize)]
struct UpdaterInfo {
    version: String,
    notes: Option<String>,
    date: Option<String>,
}

/// 只 check，不下载。前端据此把「下载更新」按钮切成「立即安装」。
/// version_comparator 用 plugin 默认（远端版本 > 当前版本才算更新），
/// 这里和 checkForUpdate 的 semver 判定是同一口径。
#[tauri::command]
async fn updater_prepare(app: tauri::AppHandle) -> Result<UpdaterInfo, String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app
        .updater_builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "没有可用的更新".to_string())?;
    Ok(UpdaterInfo {
        version: update.version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|d| d.to_string()),
    })
}

/// 一段式：check → download_and_install。
/// plugin 在下载时会验签（pubkey + require_signed_version），签名不匹配直接失败，
/// 不会安装任何字节。Windows 上 install 成功后自动重启应用（restart_after_install
/// 默认 true），passive 模式显示进度窗口但不需要用户交互、不弹 UAC。
///
/// 不用两段式缓存 Update/bytes：Update 虽是 Send+Sync，但跨 command 持有它
/// 会让「检查」与「安装」之间出现 manifest 漂移窗口；一段式把这个窗口压到最小。
/// 已下载并存档的更新包。autoUpdateMode 为 download/install 时由 updater_download 填充，
/// updater_install_stashed 取出安装 —— 这样「后台静默下载」与「重启安装」才能分开：
/// 下载阶段验签通过后字节已在内存里，安装只是把已验证的字节交给 plugin。
struct StashedUpdate {
    version: String,
    bytes: Vec<u8>,
    update: tauri_plugin_updater::Update,
}

static UPDATER_STASH: std::sync::OnceLock<std::sync::Mutex<Option<StashedUpdate>>> =
    std::sync::OnceLock::new();

fn updater_stash_slot() -> &'static std::sync::Mutex<Option<StashedUpdate>> {
    UPDATER_STASH.get_or_init(|| std::sync::Mutex::new(None))
}

/// 只 check + 下载 + 验签，不安装。供「自动更新」后台静默下载使用。
/// 成功后更新包驻留内存；进程内随时可用 updater_install_stashed 安装，
/// 若一直没安装（例如用户继续用旧版），下次下载会整体替换。
#[tauri::command]
async fn updater_download(app: tauri::AppHandle) -> Result<UpdaterInfo, String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app
        .updater_builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "没有可用的更新".to_string())?;

    let mut downloaded: usize = 0;
    let mut last_pct: u32 = 0;
    log::info!("[updater] 后台下载更新包: {}", update.download_url);

    // download() 自带验签（pubkey + require_signed_version），签名不符直接失败，
    // 不会留下任何可安装字节。
    let bytes = update
        .download(
            |chunk_len, content_len| {
                downloaded += chunk_len;
                if let Some(total) = content_len {
                    if total > 0 {
                        let pct = ((downloaded as u64 * 100) / total) as u32;
                        if pct != last_pct {
                            last_pct = pct;
                            let _ = app.emit("updater-progress", pct);
                        }
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| {
            log::error!("[updater] 后台下载失败: {}", e);
            e.to_string()
        })?;

    let info = UpdaterInfo {
        version: update.version.clone(),
        notes: update.body.clone(),
        date: update.date.map(|d| d.to_string()),
    };
    *updater_stash_slot().lock().map_err(|_| "更新包存档锁中毒")? =
        Some(StashedUpdate { version: info.version.clone(), bytes, update });
    Ok(info)
}

/// 安装 updater_download 已下载并验签的更新包。没有存档时返回错误，
/// 调用方应回退到「点一次按钮走 updater_install_and_restart」的完整路径。
#[tauri::command]
async fn updater_install_stashed(app: tauri::AppHandle) -> Result<(), String> {
    updater_install_stashed_impl(true)?;
    // install 内部结束进程（Windows quiet 模式安装器会自行收尾），到这里说明
    // 安装器走的是「不退出」分支，主动重启以保证版本切换生效。
    app.restart()
}

/// 取走已验签的更新包（没有则 None）。取走与安装之间不会再被别的调用抢到。
fn updater_take_stashed() -> Result<Option<StashedUpdate>, String> {
    Ok(updater_stash_slot()
        .lock()
        .map_err(|_| "更新包存档锁中毒")?
        .take())
}

/// 安装一个已取出的更新包。
///
/// `restart_after_install` 决定安装器完成后是否把应用重新拉起来：
/// 手动「立即安装」要拉起（true），退出应用时的自动安装不要（false）——
/// 那时进程本就该结束，重新拉起会让用户关不掉应用。
fn updater_install_taken(stashed: StashedUpdate, restart_after_install: bool) -> Result<(), String> {
    log::info!("[updater] 安装已下载的更新包: {} (restart={})", stashed.version, restart_after_install);
    // install 只接受已验证的字节；签名校验发生在 download 阶段。
    stashed
        .update
        .restart_after_install(restart_after_install)
        .install(stashed.bytes)
        .map_err(|e| {
            log::error!("[updater] 安装失败: {}", e);
            e.to_string()
        })
}

/// 取出并安装已验签的更新包。
fn updater_install_stashed_impl(restart_after_install: bool) -> Result<(), String> {
    let stashed = updater_take_stashed()?
        .ok_or_else(|| "没有已下载的更新包，请重新检查更新".to_string())?;
    updater_install_taken(stashed, restart_after_install)
}

/// 退出应用时的自动安装入口（`autoUpdateMode = install` 才由前端调用）。
///
/// 正式版构建才生效：预发布构建即使配置里残留 install 档位也直接拒绝。
/// 优先安装 updater 已验签暂存的包；没有暂存时退回完整安装包路径。
/// 返回 false 表示没有可安装的东西，正常关闭即可。
#[tauri::command]
async fn auto_update_install_on_exit(
    app: tauri::AppHandle,
    file_path: Option<String>,
) -> Result<bool, String> {
    if app_fetch_build_info().prerelease {
        log::info!("[auto-update] 预发布构建不自动安装更新");
        return Ok(false);
    }
    if let Some(stashed) = updater_take_stashed()? {
        // 退出场景：安装器只替换文件，不再把应用拉起来。
        updater_install_taken(stashed, false)?;
        return Ok(true);
    }
    if let Some(path) = file_path {
        update_install_release_impl(&app, path).await?;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn updater_install_and_restart(app: tauri::AppHandle) -> Result<(), String> {
    use tauri_plugin_updater::UpdaterExt;
    let update = app
        .updater_builder()
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "更新已失效，请重新检查更新".to_string())?;

    let mut downloaded: usize = 0;
    let mut last_pct: u32 = 0;
    log::info!("[updater] 开始下载更新包: {}", update.download_url);

    update
        .download_and_install(
            |chunk_len, content_len| {
                downloaded += chunk_len;
                if let Some(total) = content_len {
                    if total > 0 {
                        let pct = ((downloaded as u64 * 100) / total) as u32;
                        if pct != last_pct {
                            last_pct = pct;
                            let _ = app.emit("updater-progress", pct);
                        }
                    }
                }
            },
            || {},
        )
        .await
        .map_err(|e| {
            log::error!("[updater] 下载/安装失败: {}", e);
            e.to_string()
        })?;
    Ok(())
}

/// Windows：查 HKLM 卸载表（64 位视图 + WOW6432Node 32 位视图），
/// 看是否残留旧版 perMachine 安装的 ViewPDF。
///
/// 新版本 NSIS 用 currentUser，装到 %LOCALAPPDATA%，卸载项写在 HKCU；
/// 旧版 perMachine 卸载项写在 HKLM。只查 HKLM 就能区分二者，不会把自己算进去。
#[cfg(target_os = "windows")]
fn has_legacy_viewpdf_uninstall_entry() -> bool {
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ};
    use winreg::RegKey;

    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    let roots = [
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
        "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    ];
    for root in roots {
        let Ok(uninstall) = hklm.open_subkey_with_flags(root, KEY_READ) else {
            continue;
        };
        for key in uninstall.enum_keys().filter_map(|k| k.ok()) {
            let Ok(sub) = uninstall.open_subkey_with_flags(&key, KEY_READ) else {
                continue;
            };
            let name: String = sub.get_value("DisplayName").unwrap_or_default();
            let lower = name.to_ascii_lowercase();
            // 只认 ViewPDF：ViewStage 是另一个产品，把它当残留会去运行别人的卸载程序
            if lower.contains("viewpdf") {
                return true;
            }
        }
    }
    false
}

/// 非 Windows：没有 HKLM perMachine 这一说，恒为 false。
#[cfg(not(target_os = "windows"))]
fn has_legacy_viewpdf_uninstall_entry() -> bool {
    false
}

/// Tauri IPC：设置页更新页用它决定是否显示「旧版残留可手动卸载」提示。
/// 这是纯检测，不自动卸载 —— 清掉 HKLM 项需要管理员权限，自动做就回到 UAC 了。
#[tauri::command]
async fn update_check_legacy_install() -> bool {
    has_legacy_viewpdf_uninstall_entry()
}

/// 列出 HKLM 里检测到的旧版 perMachine 残留，供前端确认框展示具体项。
/// 只读，不修改注册表。
#[tauri::command]
async fn update_list_legacy_installs() -> Vec<legacy_cleanup::LegacyEntry> {
    legacy_cleanup::list_entries()
}

/// 清理旧版残留：弹一次 UAC，提权子进程按「文件还在→跑卸载程序；只剩注册表→删键」
/// 处理，结果由报告文件带回来。取消 UAC 返回 UAC_CANCELLED。
#[tauri::command]
async fn legacy_cleanup_run() -> Result<legacy_cleanup::CleanupReport, String> {
    // 等提权进程可能要几分钟（旧卸载器的 UI 要人工点完），不能占着 tokio worker。
    tauri::async_runtime::spawn_blocking(move || {
        // 报告文件放在系统临时目录，文件名随机，避免多实例互相踩。
        let name = format!("viewpdf-legacy-cleanup-{}.json", uuid::Uuid::new_v4());
        let path = std::env::temp_dir().join(name);
        let result = legacy_cleanup::run_elevated(&path);
        let _ = std::fs::remove_file(&path);
        result
    })
    .await
    .map_err(|e| format!("清理任务失败: {}", e))?
}

/// Tauri IPC 命令：完成 OOBE 引导后重启应用
#[tauri::command]
async fn oobe_submit_complete(app: tauri::AppHandle) -> Result<(), String> {
    OOBE_ACTIVE.store(false, Ordering::SeqCst);
    
    app_restart(&app);
    
    Ok(())
}

/// Tauri IPC 命令：检测 OOBE 是否处于激活状态
#[tauri::command]
fn oobe_check_active() -> bool {
    OOBE_ACTIVE.load(Ordering::SeqCst)
}

/// Tauri IPC 命令：标记前端主脚本已加载完成
#[tauri::command]
fn main_signal_loaded() {
    MAIN_SCRIPT_LOADED.store(true, Ordering::SeqCst);
}

/// Tauri IPC 命令：查询前端主脚本是否已加载完成
#[tauri::command]
fn main_check_loaded() -> bool {
    MAIN_SCRIPT_LOADED.load(Ordering::SeqCst)
}

/// Tauri IPC 命令：关闭启动闪屏；show_main 为 true（默认）时同时显示并聚焦主窗口。
/// OOBE 首次启动路径传 show_main=false —— 只关闪屏，主窗口保持隐藏，由 OOBE 窗口独占显示。
#[tauri::command]
async fn window_hide_splashscreen(app: tauri::AppHandle, show_main: Option<bool>) -> Result<(), String> {
    if let Some(splashscreen) = app.get_webview_window("splashscreen") {
        let _ = splashscreen.close();
    }
    if show_main.unwrap_or(true) {
        if let Some(main_window) = app.get_webview_window("main") {
            let _ = main_window.show();
            let _ = main_window.set_focus();
        }
    }
    Ok(())
}

/// Tauri IPC 命令：取出并清空冷启动的文件参数（一次性消费）。
/// 前端在 file-opened 监听注册完成后调用；取到路径则主动加载，避免事件竞态。
#[tauri::command]
fn app_take_startup_file() -> Option<String> {
    STARTUP_FILE.lock()
        .unwrap_or_else(|e| e.into_inner())
        .take()
}

/// Tauri IPC 命令：退出应用进程
#[tauri::command]
fn app_submit_exit() {
    log_flush_before_exit();
    std::process::exit(0);
}

/// Tauri IPC 命令：获取文件大小（字节）
#[tauri::command]
async fn file_fetch_stat(path: String) -> Result<u64, String> {
    // 同步命令在主线程执行；metadata 对大目录 / 网络路径可能很慢
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::metadata(&path)
            .map(|m| m.len())
            .map_err(|e| format!("{}", e))
    })
    .await
    .map_err(|e| format!("读取文件属性任务失败: {}", e))?
}

// ==================== 设备信息检测 ====================

/// 聚合的设备信息，包含 Windows 版本、CPU、GPU、内存、磁盘、触屏等
#[derive(Debug, Clone, Serialize)]
pub struct DeviceInfo {
    pub windows_version: String,
    pub windows_build: u32,
    pub windows_display_version: String,
    pub cpu_name: String,
    pub cpu_cores: usize,
    pub cpu_arch: String,
    pub gpu_name: String,
    pub gpu_driver_version: String,
    pub gpu_driver_date: String,
    pub gpu_dedicated_memory_mb: u64,
    pub total_ram_mb: u64,
    pub system_type: String,
    pub disk_total_gb: u64,
    pub disk_type: String,
    pub has_touchscreen: bool,
}

/// Tauri IPC 命令：检测设备信息并写入 device.json
#[tauri::command]
async fn device_detect_all(app: tauri::AppHandle) -> Result<DeviceInfo, String> {
    // device_collect_info 串行起 5 个 PowerShell（WMI 冷启动每个 300ms–1s+），
    // 是同步阻塞工作，必须离开 tokio worker。
    let device_info = tauri::async_runtime::spawn_blocking(device_collect_info)
        .await
        .map_err(|e| format!("设备检测任务失败: {}", e))?;
    let paths = AppPaths::new(&app)?;

    if !paths.config_dir.exists() {
        std::fs::create_dir_all(&paths.config_dir).map_err(|e| e.to_string())?;
    }

    let json = serde_json::to_string_pretty(&device_info).map_err(|e| e.to_string())?;
    std::fs::write(&paths.device_path, &json).map_err(|e| format!("保存设备信息失败: {}", e))?;

    log::info!("设备信息已保存到: {:?}", paths.device_path);

    Ok(device_info)
}

/// Tauri IPC 命令：读取 OOBE 缓存的设备 GPU 信息（device.json），供前端
/// 按设备自动收紧聚合纹理预算上限（见 src/modules/pdf/reader/constants.js 的
/// _gpu_texture_budget_auto_mb）。
///
/// 只读缓存文件、不跑 PowerShell 检测（device_collect_info 冷启动每个 WMI
/// 查询 300ms–1s+，那是 OOBE 的一次性成本）：device.json 不存在（非 OOBE
/// 路径/检测未跑过）时返回 None，前端保持既有上限（零回归）。
#[tauri::command]
async fn device_gpu_budget_hint(app: tauri::AppHandle) -> Option<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let paths = AppPaths::new(&app).ok()?;
        let text = std::fs::read_to_string(&paths.device_path).ok()?;
        let v: serde_json::Value = serde_json::from_str(&text).ok()?;
        Some(serde_json::json!({
            "gpu_name": v.get("gpu_name").and_then(|x| x.as_str()).unwrap_or(""),
            "gpu_dedicated_memory_mb": v.get("gpu_dedicated_memory_mb").and_then(|x| x.as_u64()).unwrap_or(0),
            "total_ram_mb": v.get("total_ram_mb").and_then(|x| x.as_u64()).unwrap_or(0),
        }))
    })
    .await
    .ok()
    .and_then(|r| r)
}

// ==================== 取证快照（2026-12 黑屏/卡死事故 F4-A） ====================
//
// 为什么必须落盘：WebView 的 console.warn/error 不进 Rust 日志文件，事故时刻的
// JS 侧证据（纹理占用、账本状态、GPU 代次、滚动位置、显示拓扑事件）全部丢失，
// 事后只能靠猜。现在每个触发点（GPU 掉线/恢复、熔断动作、画布上下文丢失、
// 显示拓扑变化）由前端组装结构化快照经 diag_write_snapshot 原子落盘到
// config_dir/diag/，并追加一行索引——事故后直接对齐时间线。

/// diag 目录保留的快照上限：文件名带毫秒时间戳，按名排序即时间序，
/// 超出丢最旧。50 份 ≈ 数百 KB，足够覆盖多起完整事故。
const DIAG_KEEP_SNAPSHOTS: usize = 50;
/// 单份快照 payload 上限（字节）：前端自行组装，这里再兜一道防止异常字段撑爆磁盘。
const DIAG_MAX_PAYLOAD_BYTES: usize = 512 * 1024;
/// index.log 超过该字节数时收敛到最近 200 行（索引只用于快速翻时间线）。
const DIAG_INDEX_MAX_BYTES: u64 = 32 * 1024;

/// 列举 WebView2 崩溃转储目录（Crashpad reports）。diag_write_snapshot 的
/// 服务端注入与 diag_list_crashdumps 命令共用同一份枚举。
fn crashdump_entries(data_dir: &std::path::Path) -> Vec<serde_json::Value> {
    let reports = data_dir.join("EBWebView").join("Crashpad").join("reports");
    let entries = match std::fs::read_dir(&reports) { Ok(e) => e, Err(_) => return Vec::new() };
    let mut out = Vec::new();
    for e in entries.filter_map(|e| e.ok()) {
        let name = e.file_name().to_string_lossy().into_owned();
        let meta = e.metadata().ok();
        let modified_ms = meta.as_ref()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);
        out.push(serde_json::json!({
            "name": name,
            "bytes": meta.as_ref().map(|m| m.len()).unwrap_or(0),
            "modified_ms": modified_ms,
        }));
    }
    out.sort_by(|a, b| {
        b["modified_ms"].as_u64().unwrap_or(0).cmp(&a["modified_ms"].as_u64().unwrap_or(0))
    });
    out
}

/// Tauri IPC 命令：写一份取证快照到 config_dir/diag/（原子替换 + 索引 + 轮转）。
#[tauri::command]
async fn diag_write_snapshot(app: tauri::AppHandle, reason: String, payload: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let paths = AppPaths::new(&app)?;
        let diag_dir = paths.config_dir.join("diag");
        std::fs::create_dir_all(&diag_dir).map_err(|e| format!("创建 diag 目录失败: {}", e))?;

        // reason 进文件名：只留安全字符，防路径分隔符/非法字符
        let safe_reason: String = reason.chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
            .collect();
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis().to_string())
            .unwrap_or_else(|_| "0".to_string());
        let name = format!("snapshot-{}-{}.json", ts, safe_reason);

        // 截断保护：按字符边界切，防止把 UTF-8 序列切成两半
        let body = if payload.len() > DIAG_MAX_PAYLOAD_BYTES {
            let mut end = DIAG_MAX_PAYLOAD_BYTES.min(payload.len());
            while end > 0 && !payload.is_char_boundary(end) { end -= 1; }
            format!("{{\"truncated\":true,\"original_bytes\":{},\"head\":{}}}",
                payload.len(),
                serde_json::to_string(&payload[..end]).unwrap_or_else(|_| "\"\"".to_string()))
        } else {
            payload
        };

        // 服务端注入崩溃转储有无：「GPU 进程硬崩溃 vs 合成表面/内存路径」的
        // 判别铁证。放在命令里保证每份快照都带，前端不需要多一次往返；
        // 截断后的 payload 不是合法 JSON，跳过注入原样写。
        let body = match serde_json::from_str::<serde_json::Value>(&body) {
            Ok(mut val) => match val.as_object_mut() {
                Some(obj) => {
                    let dumps = app.path().app_data_dir()
                        .map(|d| crashdump_entries(&d))
                        .unwrap_or_default();
                    obj.insert("crashdumps".to_string(), serde_json::Value::Array(dumps));
                    serde_json::to_string(&val).unwrap_or(body)
                }
                None => body,
            },
            Err(_) => body,
        };

        // 仓库约定：临时文件 + rename 原子替换（与配置写入同款），崩溃不留半份快照
        let tmp = diag_dir.join(format!(".{}.tmp", name));
        std::fs::write(&tmp, body.as_bytes()).map_err(|e| format!("写入快照失败: {}", e))?;
        std::fs::rename(&tmp, diag_dir.join(&name))
            .map_err(|e| format!("快照落盘失败: {}", e))?;

        // 索引：一条一行，复盘时 tail 即见完整时间线；超长时收敛到最近 200 行
        let index_path = diag_dir.join("index.log");
        let line = format!("{} {} {}\n", ts, safe_reason, name);
        use std::io::Write;
        if let Ok(meta) = std::fs::metadata(&index_path) {
            if meta.len() > DIAG_INDEX_MAX_BYTES {
                if let Ok(text) = std::fs::read_to_string(&index_path) {
                    let lines: Vec<&str> = text.lines().collect();
                    let keep: Vec<&str> = lines[lines.len().saturating_sub(200)..].to_vec();
                    let _ = std::fs::write(&index_path, keep.join("\n") + "\n");
                }
            }
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&index_path) {
            let _ = f.write_all(line.as_bytes());
        }

        // 轮转：只保留最近 DIAG_KEEP_SNAPSHOTS 份
        if let Ok(entries) = std::fs::read_dir(&diag_dir) {
            let mut snaps: Vec<String> = entries.filter_map(|e| e.ok())
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| n.starts_with("snapshot-") && n.ends_with(".json"))
                .collect();
            snaps.sort();
            while snaps.len() > DIAG_KEEP_SNAPSHOTS {
                let oldest = snaps.remove(0);
                let _ = std::fs::remove_file(diag_dir.join(&oldest));
            }
        }

        log::info!("[diag] 取证快照已落盘: {} (reason={})", name, reason);
        Ok(name)
    })
    .await
    .map_err(|e| format!("diag 任务失败: {}", e))?
}

/// Tauri IPC 命令：列举 WebView2 崩溃转储目录（Crashpad reports）。
/// 2026-12 排查时曾人工确认该目录为空以「排除 GPU 进程硬崩溃」——取证管线
/// 把它变成命令：快照触发时前端可顺带记录 dump 有无。有 dump = 进程级崩溃
/// 铁证；为空 = 指向合成表面/内存路径。目录不存在（从未崩溃过）返回空表。
#[tauri::command]
async fn diag_list_crashdumps(app: tauri::AppHandle) -> Vec<serde_json::Value> {
    tauri::async_runtime::spawn_blocking(move || -> Vec<serde_json::Value> {
        // app_data_dir = %LOCALAPPDATA%/SECTL.viewpdf，EBWebView 挂在它下面
        match app.path().app_data_dir() {
            Ok(d) => crashdump_entries(&d),
            Err(_) => Vec::new(),
        }
    })
    .await
    .unwrap_or_default()
}

/// Tauri IPC 命令：读取或生成本机设备 UUID，持久化到 identity.json
/// 确保设备重置（清空 localStorage / 重装）后 UUID 不变
#[tauri::command]
async fn get_device_uuid(app: tauri::AppHandle) -> Result<String, String> {
    // 读/生成身份文件是同步 IO，放阻塞线程池，别占主线程
    tauri::async_runtime::spawn_blocking(move || {
        let paths = AppPaths::new(&app)?;

        if paths.identity_path.exists() {
            if let Ok(content) = std::fs::read_to_string(&paths.identity_path) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&content) {
                    if let Some(uuid) = val.get("device_uuid").and_then(|v| v.as_str()) {
                        if !uuid.is_empty() {
                            return Ok(uuid.to_string());
                        }
                    }
                }
            }
        }

        let uuid = uuid::Uuid::new_v4().to_string();
        let data = serde_json::json!({ "device_uuid": uuid });

        if let Some(parent) = paths.identity_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        std::fs::write(&paths.identity_path, serde_json::to_string_pretty(&data).map_err(|e| e.to_string())?)
            .map_err(|e| format!("保存设备身份失败: {}", e))?;

        log::info!("设备 UUID 已生成/读取: {}", uuid);
        Ok(uuid)
    })
    .await
    .map_err(|e| format!("设备身份任务失败: {}", e))?
}

/// 聚合所有子检测函数的设备信息
fn device_collect_info() -> DeviceInfo {
    let (win_ver, win_build, win_display) = device_detect_windows_version();
    let (cpu_name, cpu_cores, cpu_arch) = device_detect_cpu();
    let (gpu_name, gpu_driver, gpu_driver_date, gpu_mem) = device_detect_gpu();
    let (total_ram_mb, system_type) = device_detect_system();
    let (disk_total_gb, disk_type) = device_detect_disk();
    let has_touchscreen = device_detect_touchscreen();

    DeviceInfo {
        windows_version: win_ver,
        windows_build: win_build,
        windows_display_version: win_display,
        cpu_name,
        cpu_cores,
        cpu_arch,
        gpu_name,
        gpu_driver_version: gpu_driver,
        gpu_driver_date,
        gpu_dedicated_memory_mb: gpu_mem,
        total_ram_mb,
        system_type,
        disk_total_gb,
        disk_type,
        has_touchscreen,
    }
}

/// 检测操作系统版本信息，跨平台返回 (名称, 构建号, 显示版本)
fn device_detect_windows_version() -> (String, u32, String) {
    #[cfg(target_os = "windows")]
    {
        use winreg::RegKey;
        use winreg::enums::*;

        if let Ok(hklm) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion") {
            let product_name: String = hklm.get_value("ProductName").unwrap_or_else(|_| "Windows".to_string());
            let current_build: String = hklm.get_value("CurrentBuild").unwrap_or_else(|_| "0".to_string());
            let display_version: String = hklm.get_value("DisplayVersion").unwrap_or_default();
            let release_id: String = hklm.get_value("ReleaseId").unwrap_or_default();
            let _edition_id: String = hklm.get_value("EditionID").unwrap_or_default();

            let build_number: u32 = current_build.parse().unwrap_or(0);
            let version_str = if !display_version.is_empty() {
                format!("{} {} (Build {})", product_name.trim(), display_version, current_build)
            } else if !release_id.is_empty() {
                format!("{} {} (Build {})", product_name.trim(), release_id, current_build)
            } else {
                format!("{} (Build {})", product_name.trim(), current_build)
            };

            return (version_str, build_number, display_version);
        }
    }

    #[cfg(target_os = "linux")]
    {
        let name = std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|content| {
                for line in content.lines() {
                    if line.starts_with("PRETTY_NAME=") {
                        let val = line.trim_start_matches("PRETTY_NAME=");
                        let trimmed = val.trim_matches('"').trim().to_string();
                        return Some(trimmed);
                    }
                }
                None
            })
            .unwrap_or_else(|| "Linux".to_string());

        let kernel = std::fs::read_to_string("/proc/version")
            .ok()
            .and_then(|content| {
                content.split_whitespace().nth(2).map(|s| s.to_string())
            })
            .unwrap_or_default();

        let build: u32 = kernel.split('.').next().and_then(|s| s.parse().ok()).unwrap_or(0);
        return (name, build, kernel);
    }

    #[cfg(not(target_os = "linux"))]
    {
        ("Unknown".to_string(), 0, String::new())
    }
}

/// 检测 CPU 型号、逻辑核心数、架构
fn device_detect_cpu() -> (String, usize, String) {
    let cpu_name: String;

    #[cfg(target_os = "windows")]
    {
        use winreg::RegKey;
        use winreg::enums::*;

        if let Ok(hklm) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") {
            cpu_name = hklm.get_value("ProcessorNameString").unwrap_or_else(|_| "Unknown".to_string());
        } else {
            cpu_name = "Unknown".to_string();
        }
    }

    #[cfg(target_os = "linux")]
    {
        cpu_name = std::fs::read_to_string("/proc/cpuinfo")
            .ok()
            .and_then(|content| {
                for line in content.lines() {
                    if line.starts_with("model name") {
                        return line.split(':').nth(1).map(|s| s.trim().to_string());
                    }
                }
                None
            })
            .unwrap_or_else(|| "Unknown".to_string());
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        cpu_name = "Unknown".to_string();
    }

    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1);

    let arch = if cfg!(target_arch = "x86_64") { "x64".to_string() }
               else if cfg!(target_arch = "x86") { "x86".to_string() }
               else if cfg!(target_arch = "aarch64") { "ARM64".to_string() }
               else { "Unknown".to_string() };

    (cpu_name.trim().to_string(), cores, arch)
}

/// 检测 GPU 名称、驱动版本、驱动日期、显存大小（MB）
fn device_detect_gpu() -> (String, String, String, u64) {
    #[cfg(target_os = "windows")]
    {
        let output = std::process::Command::new("powershell")
            .args([
                "-NoProfile", "-NonInteractive", "-Command",
                "Get-CimInstance -ClassName Win32_VideoController | Select-Object -First 1 Name, DriverVersion, DriverDate, AdapterRAM | ConvertTo-Json -Compress"
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        if let Ok(output) = output {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&stdout) {
                    let name = json.get("Name").and_then(|v| v.as_str()).unwrap_or("Unknown").to_string();
                    let driver = json.get("DriverVersion").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                    let driver_date = json.get("DriverDate").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                    let ram = json.get("AdapterRAM").and_then(|v| v.as_u64()).unwrap_or(0);
                    return (name, driver, driver_date, ram / (1024 * 1024));
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(output) = std::process::Command::new("lspci")
            .args(["-mm"])
            .output()
        {
            let stdout = String::from_utf8_lossy(&output.stdout);
            for line in stdout.lines() {
                if line.contains("VGA") || line.contains("3D") || line.contains("Display") {
                    let parts: Vec<&str> = line.split('"').collect();
                    if parts.len() >= 3 {
                        let name = parts[1].trim().to_string();
                        if !name.is_empty() {
                            // Try to get VRAM from sysfs
                            let vram = std::fs::read_to_string("/sys/class/drm/card0/device/mem_info_vram_total")
                                .ok()
                                .and_then(|s| s.trim().parse::<u64>().ok())
                                .map(|b| b / (1024 * 1024))
                                .unwrap_or(0);
                            return (name, String::new(), String::new(), vram);
                        }
                    }
                }
            }
        }

        // Fallback: read from /sys/class/drm
        if let Ok(entries) = std::fs::read_dir("/sys/class/drm") {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with("card") && !name.contains('-') {
                    let device_path = entry.path().join("device");
                    let gpu_name = std::fs::read_to_string(device_path.join("uevent"))
                        .ok()
                        .and_then(|c| {
                            for l in c.lines() {
                                if l.starts_with("DRIVER=") {
                                    return l.split('=').nth(1).map(|s| s.to_string());
                                }
                            }
                            None
                        })
                        .unwrap_or_else(|| "Unknown".to_string());
                    return (gpu_name, String::new(), String::new(), 0);
                }
            }
        }
    }

    ("Unknown".to_string(), String::new(), String::new(), 0)
}

/// 检测总物理内存（MB）和系统类型（Desktop/Laptop/Tablet 等）
fn device_detect_system() -> (u64, String) {
    #[cfg(target_os = "windows")]
    {
        let output = std::process::Command::new("powershell")
            .args([
                "-NoProfile", "-NonInteractive", "-Command",
                "Get-CimInstance -ClassName Win32_ComputerSystem | Select-Object TotalPhysicalMemory, PCSystemType | ConvertTo-Json -Compress"
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        if let Ok(output) = output {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if let Ok(json) = serde_json::from_str::<serde_json::Value>(&stdout) {
                    let ram = json.get("TotalPhysicalMemory").and_then(|v| v.as_u64()).unwrap_or(0);
                    let sys_type = json.get("PCSystemType").and_then(|v| v.as_u64()).unwrap_or(0);
                    let type_str = match sys_type {
                        1 => "Desktop".to_string(),
                        2 => "Laptop".to_string(),
                        3 => "Workstation".to_string(),
                        4 => "Enterprise Server".to_string(),
                        5 => "Tablet".to_string(),
                        _ => "Unknown".to_string(),
                    };
                    return (ram / (1024 * 1024), type_str);
                }
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        // Read total RAM from /proc/meminfo
        let total_ram_mb = std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|content| {
                for line in content.lines() {
                    if line.starts_with("MemTotal:") {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        if parts.len() >= 2 {
                            return parts[1].parse::<u64>().ok().map(|kb| kb / 1024);
                        }
                    }
                }
                None
            })
            .unwrap_or(0);

        // Detect system type from DMI chassis type
        let system_type = std::fs::read_to_string("/sys/class/dmi/id/chassis_type")
            .ok()
            .and_then(|content| {
                match content.trim() {
                    "3" | "4" | "5" | "6" | "7" | "15" | "16" => Some("Desktop"),
                    "8" | "9" | "10" | "11" | "12" => Some("Laptop"),
                    "14" => Some("Notebook"),
                    "17" | "19" | "29" | "30" => Some("Tablet"),
                    "21" | "22" | "23" => Some("Server"),
                    _ => None,
                }
            })
            .map(|s| s.to_string())
            .unwrap_or_else(|| "Unknown".to_string());

        return (total_ram_mb, system_type);
    }

    #[cfg(not(target_os = "linux"))]
    {
        (0, "Unknown".to_string())
    }
}

/// 检测系统盘总容量（GB）和类型（SSD/HDD）
fn device_detect_disk() -> (u64, String) {
    #[cfg(target_os = "windows")]
    {
        let disk_size = {
            let output = std::process::Command::new("powershell")
                .args([
                    "-NoProfile", "-NonInteractive", "-Command",
                    "Get-CimInstance -ClassName Win32_LogicalDisk -Filter \"DriveType=3\" | Select-Object -First 1 Size | ConvertTo-Json -Compress"
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output();

            match output {
                Ok(o) if o.status.success() => {
                    let stdout = String::from_utf8_lossy(&o.stdout);
                    serde_json::from_str::<serde_json::Value>(&stdout)
                        .ok()
                        .and_then(|v| v.get("Size").and_then(|s| s.as_u64()))
                        .unwrap_or(0)
                }
                _ => 0,
            }
        };

        let disk_type = if disk_size > 0 {
            let output = std::process::Command::new("powershell")
                .args([
                    "-NoProfile", "-NonInteractive", "-Command",
                    "Get-CimInstance -ClassName Win32_DiskDrive | Select-Object -First 1 @{N='RPM';E={if ($_.RotationsPerMinute -eq $null -or $_.RotationsPerMinute -eq 0) {'SSD'} else {'HDD'}}} | ConvertTo-Json -Compress"
                ])
                .creation_flags(CREATE_NO_WINDOW)
                .output();

            match output {
                Ok(o) if o.status.success() => {
                    let stdout = String::from_utf8_lossy(&o.stdout);
                    match serde_json::from_str::<serde_json::Value>(&stdout) {
                        Ok(ref v) => v.get("RPM")
                            .and_then(|m| m.as_str())
                            .unwrap_or("Unknown")
                            .to_string(),
                        Err(_) => "Unknown".to_string(),
                    }
                }
                _ => "Unknown".to_string(),
            }
        } else {
            "Unknown".to_string()
        };

        (disk_size / (1024 * 1024 * 1024), disk_type)
    }

    #[cfg(target_os = "linux")]
    {
        // Get total disk size for root filesystem using df
        let disk_size_gb = std::process::Command::new("df")
            .args(["-B1", "--output=size", "/"])
            .output()
            .ok()
            .and_then(|output| {
                if output.status.success() {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    stdout.lines().nth(1)
                        .and_then(|line| line.trim().parse::<u64>().ok())
                        .map(|bytes| bytes / (1024 * 1024 * 1024))
                } else {
                    None
                }
            })
            .unwrap_or(0);

        // Detect disk type (SSD/HDD) from rotational flag
        let disk_type = std::fs::read_dir("/sys/block")
            .ok()
            .and_then(|entries| {
                for entry in entries.flatten() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    if name.starts_with("sd") || name.starts_with("nvme") || name.starts_with("vd") || name.starts_with("mmcblk") {
                        let rotational_path = entry.path().join("queue").join("rotational");
                        if let Ok(content) = std::fs::read_to_string(&rotational_path) {
                            let val = content.trim();
                            return Some(if val == "0" { "SSD".to_string() } else { "HDD".to_string() });
                        }
                    }
                }
                None
            })
            .unwrap_or_else(|| "Unknown".to_string());

        return (disk_size_gb, disk_type);
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    { (0, "Unknown".to_string()) }
}

/// 检测设备是否支持触摸屏
fn device_detect_touchscreen() -> bool {
    #[cfg(target_os = "windows")]
    {
        let output = std::process::Command::new("powershell")
            .args([
                "-NoProfile", "-NonInteractive", "-Command",
                "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::IsTouchEnabled"
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output();

        if let Ok(output) = output {
            if output.status.success() {
                let stdout = String::from_utf8_lossy(&output.stdout).trim().to_lowercase();
                return stdout == "true" || stdout == "True";
            }
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(content) = std::fs::read_to_string("/proc/bus/input/devices") {
            let low = content.to_lowercase();
            if low.contains("touchscreen") || low.contains("touch screen") {
                return true;
            }
        }
        // Also check /dev/input for event devices with touchscreen in name
        if let Ok(entries) = std::fs::read_dir("/dev/input") {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_lowercase();
                if name.contains("touch") {
                    return true;
                }
            }
        }
        // Check through sysfs
        if let Ok(entries) = std::fs::read_dir("/sys/bus/input/devices") {
            for entry in entries.flatten() {
                let path = entry.path().join("capabilities");
                let abs_path = path.join("abs");
                if abs_path.exists() {
                    if let Ok(entries2) = std::fs::read_dir(entry.path()) {
                        for e2 in entries2.flatten() {
                            let name = e2.file_name().to_string_lossy().to_lowercase();
                            if name.contains("touch") {
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }

    false
}

// ==================== Office 文件转换 ====================

/// 可用 Office 软件类型
#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum OfficeSoftware {
    MicrosoftWord,
    WpsOffice,
    LibreOffice,
    None,
}

/// 检测到的 Office 安装情况与推荐软件
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OfficeDetectionResult {
    pub has_word: bool,
    pub has_wps: bool,
    pub has_libreoffice: bool,
    pub recommended: OfficeSoftware,
}

/// Windows 平台：通过注册表检测 Office 安装情况
#[cfg(target_os = "windows")]
fn office_detect_windows() -> OfficeDetectionResult {
    use winreg::RegKey;
    use winreg::enums::*;
    
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
    
    let has_word = office_check_word(&hkcu, &hklm);
    let has_wps = office_check_wps(&hkcu, &hklm);
    let has_libreoffice = office_check_libreoffice(&hkcu, &hklm);
    
    let recommended = if has_word {
        OfficeSoftware::MicrosoftWord
    } else if has_wps {
        OfficeSoftware::WpsOffice
    } else if has_libreoffice {
        OfficeSoftware::LibreOffice
    } else {
        OfficeSoftware::None
    };
    
    OfficeDetectionResult {
        has_word,
        has_wps,
        has_libreoffice,
        recommended,
    }
}

/// Windows 平台：检测 Microsoft Word 是否安装（多版本注册表路径）
#[cfg(target_os = "windows")]
fn office_check_word(hkcu: &winreg::RegKey, hklm: &winreg::RegKey) -> bool {
    let paths = [
        "SOFTWARE\\Microsoft\\Office\\Word",
        "SOFTWARE\\Microsoft\\Office\\16.0\\Word",
        "SOFTWARE\\Microsoft\\Office\\15.0\\Word",
        "SOFTWARE\\Microsoft\\Office\\14.0\\Word",
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\WINWORD.EXE",
    ];
    
    for path in &paths {
        if hkcu.open_subkey(path).is_ok() || hklm.open_subkey(path).is_ok() {
            return true;
        }
    }
    false
}

/// Windows 平台：检测 WPS Office 是否安装（注册表和路径双重检测）
#[cfg(target_os = "windows")]
fn office_check_wps(hkcu: &winreg::RegKey, hklm: &winreg::RegKey) -> bool {
    let paths = [
        "SOFTWARE\\Kingsoft\\Office",
        "SOFTWARE\\WPS",
        "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\wps.exe",
    ];
    
    for path in &paths {
        if hkcu.open_subkey(path).is_ok() || hklm.open_subkey(path).is_ok() {
            return true;
        }
    }
    false
}

/// Windows 平台：检测 LibreOffice 是否安装
#[cfg(target_os = "windows")]
fn office_check_libreoffice(hkcu: &winreg::RegKey, hklm: &winreg::RegKey) -> bool {
    let paths = [
        "SOFTWARE\\LibreOffice",
        "SOFTWARE\\The Document Foundation\\LibreOffice",
    ];
    
    for path in &paths {
        if hkcu.open_subkey(path).is_ok() || hklm.open_subkey(path).is_ok() {
            return true;
        }
    }
    false
}

/// Linux 平台：检查命令是否可用
#[cfg(target_os = "linux")]
fn office_check_command_exists(name: &str) -> bool {
    std::process::Command::new("which")
        .arg(name)
        .output()
        .ok()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Linux 平台：通过 which 命令检测 Office 安装情况
#[cfg(target_os = "linux")]
fn office_detect_linux() -> OfficeDetectionResult {
    let has_libreoffice = office_check_command_exists("soffice") || office_check_command_exists("libreoffice");
    let has_wps = office_check_command_exists("wps") || office_check_command_exists("wpp");
    let has_word = office_check_command_exists("winword") || office_check_command_exists("WINWORD.EXE");

    let recommended = if has_libreoffice {
        OfficeSoftware::LibreOffice
    } else if has_wps {
        OfficeSoftware::WpsOffice
    } else if has_word {
        OfficeSoftware::MicrosoftWord
    } else {
        OfficeSoftware::None
    };

    OfficeDetectionResult {
        has_word,
        has_wps,
        has_libreoffice,
        recommended,
    }
}

#[tauri::command]
async fn office_detect_all() -> OfficeDetectionResult {
    // 同步命令跑在主线程上：这里要起 PowerShell / COM 探测进程（每个 300ms~1s+），
    // 必须离开主线程与 tokio worker。与 office_check_runtime 同一模式。
    tauri::async_runtime::spawn_blocking(office_detect_all_blocking)
        .await
        .unwrap_or(OfficeDetectionResult {
            has_word: false,
            has_wps: false,
            has_libreoffice: false,
            recommended: OfficeSoftware::None,
        })
}

/// 真正的探测逻辑（阻塞）。已在阻塞线程池里的调用方（Word 转换）直接用它。
fn office_detect_all_blocking() -> OfficeDetectionResult {
    #[cfg(target_os = "windows")]
    {
        office_detect_windows()
    }
    #[cfg(target_os = "linux")]
    {
        office_detect_linux()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        OfficeDetectionResult {
            has_word: false,
            has_wps: false,
            has_libreoffice: false,
            recommended: OfficeSoftware::None,
        }
    }
}

/// 文档加载运行时检测结果
#[derive(Debug, Serialize)]
pub struct OfficeRuntimeResult {
    pub word: bool,
    pub wps: bool,
    pub libreoffice: bool,
}

/// 检测文档加载时各 Office 软件是否可用（COM/CLI 运行时检测）
///
/// 同步命令跑在主线程上；COM 检查会真的启动 Word/WPS、`soffice --version`
/// 也要起进程，必须放到阻塞线程池。
#[tauri::command]
async fn office_check_runtime() -> OfficeRuntimeResult {
    tauri::async_runtime::spawn_blocking(office_check_runtime_blocking)
        .await
        .unwrap_or(OfficeRuntimeResult {
            word: false,
            wps: false,
            libreoffice: false,
        })
}

fn office_check_runtime_blocking() -> OfficeRuntimeResult {
    #[cfg(target_os = "windows")]
    {
        OfficeRuntimeResult {
            word: office_com_check("Word.Application"),
            wps: office_com_check_wps(),
            libreoffice: office_cli_check("soffice", "--version"),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        OfficeRuntimeResult {
            word: false,
            wps: false,
            libreoffice: office_cli_check("soffice", "--version"),
        }
    }
}

/// Windows：通过 PowerShell 创建 COM 对象来检测 Office COM 接口是否可用
#[cfg(target_os = "windows")]
fn office_com_check(prog_id: &str) -> bool {
    use std::process::Command;
    let script = format!(
        "$ErrorActionPreference = 'Stop'; $o = New-Object -ComObject {p}; $o.Quit(); [System.Runtime.Interopservices.Marshal]::ReleaseComObject($o) | Out-Null",
        p = prog_id
    );
    Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Windows：检测 WPS Office COM 接口（优先 Kwps.Application，回退 WPS.Application）
#[cfg(target_os = "windows")]
fn office_com_check_wps() -> bool {
    use std::process::Command;
    let script = r#"
        $ErrorActionPreference = 'Stop'
        $o = $null
        try { $o = New-Object -ComObject Kwps.Application } catch { try { $o = New-Object -ComObject WPS.Application } catch {} }
        if ($o) { try { $o.Quit() } catch {}; [System.Runtime.Interopservices.Marshal]::ReleaseComObject($o) | Out-Null; exit 0 } else { exit 1 }
    "#;
    Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 检测命令行工具是否可用
fn office_cli_check(cmd: &str, arg: &str) -> bool {
    use std::process::Command;
    Command::new(cmd)
        .arg(arg)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// 通过 LibreOffice 命令行将 docx 转换为 PDF（soffice --headless --convert-to pdf）
fn office_convert_libreoffice(docx_path: &str, _pdf_path: &str, cache_dir: &std::path::Path) -> Result<(), String> {
    use std::process::Command;
    let output_dir = cache_dir.to_str()
        .ok_or("Invalid cache directory path")?
        .to_string();
    Command::new("soffice")
        .args(["--headless", "--convert-to", "pdf", "--outdir", &output_dir, docx_path])
        .output()
        .map(|_| ())
        .map_err(|e| format!("LibreOffice 转换失败: {}", e))
}

/// Word 转换实现：路径版与字节版共用同一段逻辑，避免两条路径行为漂移。
/// 使用 MD5 内容哈希实现缓存：已转换过的文件直接返回缓存的 PDF，避免重复转换。
fn office_convert_docx_impl(file_data: &[u8], file_name: &str, file_md5: &str, app: &tauri::AppHandle) -> Result<String, String> {
    use std::fs;
    use std::io::Write;

    println!("收到文件数据: {} 字节", file_data.len());
    println!("文件名: {}", file_name);
    println!("文件 MD5: {}", file_md5);

    if file_data.len() < 4 {
        return Err("文件数据太小，可能已损坏".to_string());
    }

    // file_md5 直接拼进缓存文件名，必须先校验成 32 位十六进制；
    // file_name 虽然只用于日志，也走一次清洗，避免将来被拼进路径时带分隔符
    let file_md5 = validate_hex_md5(file_md5)?;
    sanitize_file_name(file_name)?;

    let paths = AppPaths::new(&app)?;
    let word_cache = paths.cache_dir.join("word-cache");
    fs::create_dir_all(&word_cache).map_err(|e| e.to_string())?;

    let cached_pdf_path = word_cache.join(format!("{}.pdf", file_md5));

    // 缓存命中 — 直接返回
    if cached_pdf_path.exists() {
        println!("Word 转换缓存命中: {}", cached_pdf_path.display());
        return Ok(cached_pdf_path.to_string_lossy().to_string());
    }

    println!("Word 转换缓存未命中，开始转换...");

    let detection = office_detect_all_blocking();
    println!("推荐使用: {:?}", detection.recommended);

    let temp_docx_path = word_cache.join(format!("{}.docx", file_md5));

    {
        let mut file = fs::File::create(&temp_docx_path)
            .map_err(|e| format!("创建临时文件失败: {}", e))?;
        file.write_all(file_data)
            .map_err(|e| format!("写入临时文件失败: {}", e))?;
        // 只需要把数据交给内核（drop 时关闭会保证可见）：这个文件马上被 Word 读取，
        // sync_all 强制落盘纯属多一次磁盘等待。
        file.flush()
            .map_err(|e| format!("刷新临时文件失败: {}", e))?;
    }

    let docx_path_str = temp_docx_path.to_string_lossy().to_string();
    let pdf_path_str = cached_pdf_path.to_string_lossy().to_string();

    println!("临时文件路径: {}", docx_path_str);
    println!("输出 PDF 路径: {}", pdf_path_str);

    let result = match detection.recommended {
        OfficeSoftware::MicrosoftWord => {
            #[cfg(target_os = "windows")]
            {
                let r = office_convert_word(&docx_path_str, &pdf_path_str);
                if r.is_err() && detection.has_wps {
                    println!("Word 转换失败，尝试 WPS...");
                    office_convert_wps(&docx_path_str, &pdf_path_str)
                } else if r.is_err() && detection.has_libreoffice {
                    println!("Word 转换失败，尝试 LibreOffice...");
                    office_convert_libreoffice(&docx_path_str, &pdf_path_str, &word_cache)
                } else {
                    r
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("Microsoft Word 不支持当前操作系统".to_string())
            }
        }
        OfficeSoftware::WpsOffice => {
            #[cfg(target_os = "windows")]
            {
                let r = office_convert_wps(&docx_path_str, &pdf_path_str);
                if r.is_err() && detection.has_word {
                    println!("WPS 转换失败，尝试 Word...");
                    office_convert_word(&docx_path_str, &pdf_path_str)
                } else if r.is_err() && detection.has_libreoffice {
                    println!("WPS 转换失败，尝试 LibreOffice...");
                    office_convert_libreoffice(&docx_path_str, &pdf_path_str, &word_cache)
                } else {
                    r
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                Err("WPS Office 不支持当前操作系统".to_string())
            }
        }
        OfficeSoftware::LibreOffice => {
            office_convert_libreoffice(&docx_path_str, &pdf_path_str, &word_cache)
        }
        OfficeSoftware::None => {
            Err("未检测到可用的 Office 软件，请安装 Microsoft Word、WPS Office 或 LibreOffice".to_string())
        }
    };

    // 清理临时 docx 文件
    let _ = fs::remove_file(&temp_docx_path);

    result?;

    // PowerShell 的 .output() 已经等到进程退出，ExportAsFixedFormat 是同步调用：
    // 这里再轮询 0–1s 只会白等。文件不在就是转换失败，直接报错。
    if cached_pdf_path.exists() {
        println!("Word 转换成功，已缓存: {}", cached_pdf_path.display());
        Ok(pdf_path_str)
    } else {
        Err("PDF 文件生成失败".to_string())
    }
}

/// 路径入口的公共实现：读整份文件后交给统一的转换实现。
fn office_convert_docx_from_path(
    path: &std::path::Path,
    file_name: &str,
    file_md5: &str,
    app: &tauri::AppHandle,
) -> Result<String, String> {
    let bytes = std::fs::read(path)
        .map_err(|e| format!("读取文件失败: {}", e))?;
    office_convert_docx_impl(&bytes, &file_name, &file_md5, &app)
}

/// 旧入口：前端把整份 docx 按 JSON 数组送来（保留作回退路径）。
#[tauri::command]
async fn office_convert_docx_to_pdf_bytes(
    file_data: Vec<u8>, file_name: String, file_md5: String, app: tauri::AppHandle
) -> Result<String, String> {
    // Word/WPS COM 转换是分钟级的同步阻塞调用，不能占 tokio worker
    tauri::async_runtime::spawn_blocking(move || {
        office_convert_docx_impl(&file_data, &file_name, &file_md5, &app)
    })
    .await
    .map_err(|e| format!("Word 转换任务失败: {}", e))?
}

/// 新入口：Rust 直接按路径读文件，省掉前端 Array.from + JSON IPC 的大数组搬运。
#[tauri::command]
async fn office_convert_docx_to_pdf_path(
    path: String, file_name: String, file_md5: String, app: tauri::AppHandle
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = allowed_doc_path(&path)?;
        office_convert_docx_from_path(&canonical, &file_name, &file_md5, &app)
    })
    .await
    .map_err(|e| format!("Word 转换任务失败: {}", e))?
}

/// Tauri IPC 命令：将本地 docx 文件路径转换为 PDF
///
/// 与 `office_convert_docx_to_pdf_path` 共用同一条 MD5 缓存实现：
/// 早先这里用时间戳命名缓存目录，同一份文档每次都重跑一遍 Word COM（秒级到分钟级），
/// 永远命中不了缓存，还每次留下一个 document_* 目录（只有 15 天自动清理才会删）。
#[tauri::command]
async fn office_convert_docx_to_pdf(docx_path: String, app: tauri::AppHandle) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canonical = allowed_doc_path(&docx_path)?;
        let file_md5 = hash_file_streaming(&canonical)?;
        let file_name = canonical
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("document.docx")
            .to_string();
        office_convert_docx_from_path(&canonical, &file_name, &file_md5, &app)
    })
    .await
    .map_err(|e| format!("Word 转换任务失败: {}", e))?
}

/// Windows 平台：通过 PowerShell COM 调用 Microsoft Word 将 docx 转为 PDF
#[cfg(target_os = "windows")]
fn office_convert_word(docx_path: &str, pdf_path: &str) -> Result<(), String> {
    use std::process::Command;
    
    println!("Word COM 转换开始");
    println!("  输入文件: {}", docx_path);
    println!("  输出文件: {}", pdf_path);
    
    let ps_script = format!(r#"
        $ErrorActionPreference = 'Stop'
        
        $word = New-Object -ComObject Word.Application
        $word.Visible = $false
        $word.DisplayAlerts = 0
        $doc = $null
        try {{
            $doc = $word.Documents.Open('{input}', $false, $false, $false)
            if (-not $doc) {{
                throw "无法打开文档，文件可能已损坏或格式不支持"
            }}
            $doc.ExportAsFixedFormat('{output}', 17)
        }}
        finally {{
            if ($doc) {{ 
                try {{ $doc.Close($false) }} catch {{}}
                [System.Runtime.Interopservices.Marshal]::ReleaseComObject($doc) | Out-Null
            }}
            try {{ $word.Quit() }} catch {{}}
            [System.Runtime.Interopservices.Marshal]::ReleaseComObject($word) | Out-Null
            [GC]::Collect()
            [GC]::WaitForPendingFinalizers()
        }}
    "#, input = docx_path.replace("'", "''"), output = pdf_path.replace("'", "''"));
    
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &ps_script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("PowerShell 执行失败: {}", e))?;
    
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!("Word 转换失败: {}", stderr))
    }
}

/// Windows 平台：通过 PowerShell COM 调用 WPS Office 将 docx 转为 PDF
///
/// 尝试 Kwps.Application 和 WPS.Application 两个 COM 接口
#[cfg(target_os = "windows")]
fn office_convert_wps(docx_path: &str, pdf_path: &str) -> Result<(), String> {
    use std::process::Command;
    
    println!("WPS COM 转换开始");
    println!("  输入文件: {}", docx_path);
    println!("  输出文件: {}", pdf_path);
    
    let ps_script = format!(r#"
        $ErrorActionPreference = 'Stop'
        
        $wps = $null
        try {{
            $wps = New-Object -ComObject Kwps.Application
        }} catch {{
            $wps = New-Object -ComObject WPS.Application
        }}
        $wps.Visible = $false
        $wps.DisplayAlerts = 0
        $doc = $null
        try {{
            $doc = $wps.Documents.Open('{input}', $false, $false, $false)
            if (-not $doc) {{
                throw "无法打开文档，文件可能已损坏或格式不支持"
            }}
            $doc.ExportAsFixedFormat('{output}', 17)
        }}
        finally {{
            if ($doc) {{ 
                try {{ $doc.Close($false) }} catch {{}}
                [System.Runtime.Interopservices.Marshal]::ReleaseComObject($doc) | Out-Null
            }}
            try {{ $wps.Quit() }} catch {{}}
            [System.Runtime.Interopservices.Marshal]::ReleaseComObject($wps) | Out-Null
            [GC]::Collect()
            [GC]::WaitForPendingFinalizers()
        }}
    "#, input = docx_path.replace("'", "''"), output = pdf_path.replace("'", "''"));
    
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &ps_script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("PowerShell 执行失败: {}", e))?;
    
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(format!("WPS 转换失败: {}", stderr))
    }
}

/// Tauri IPC 命令：设置文件类型关联（PDF / DOC / DOCX）
///
/// 平台差异：Windows 通过注册表创建 ProgID，Linux 通过 XDG 规范
#[tauri::command]
async fn filetype_set_icons(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // 提权子进程设置：不重启主应用，只弹一次 UAC。
        let resource_dir = app.path().resource_dir()
            .map_err(|e| format!("获取资源目录失败: {}", e))?;
        // UAC 等待最长 60 秒，不能占着 tokio worker
        let report = tauri::async_runtime::spawn_blocking(move || {
            let report = filetype_elevated::run_elevated(&resource_dir)?;
            Ok::<filetype_elevated::FiletypeReport, String>(report)
        })
        .await
        .map_err(|e| format!("设置文件关联任务失败: {}", e))??;
        if report.ok { Ok(()) } else { Err(report.message) }
    }
    #[cfg(target_os = "linux")]
    {
        return filetype_set_icons_linux(&app);
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    Err("此功能仅支持 Windows 和 Linux 系统".to_string())
}

/// Linux 平台：通过 XDG 规范注册 ViewPDF 为 PDF/DOCX/DOC 默认程序
#[cfg(target_os = "linux")]
fn filetype_set_icons_linux(app: &tauri::AppHandle) -> Result<(), String> {
    use std::process::Command;

    let resource_dir = app.path().resource_dir()
        .map_err(|e| format!("获取资源目录失败: {}", e))?;

    let data_home = std::env::var("XDG_DATA_HOME")
        .unwrap_or_else(|_| {
            let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
            format!("{}/.local/share", home)
        });

    let applications_dir = std::path::Path::new(&data_home).join("applications");
    let mime_packages_dir = std::path::Path::new(&data_home).join("mime").join("packages");
    let icons_dir = std::path::Path::new(&data_home).join("icons").join("hicolor").join("scalable").join("apps");

    std::fs::create_dir_all(&applications_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&mime_packages_dir).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&icons_dir).map_err(|e| e.to_string())?;

    let exe_path = std::env::current_exe().map_err(|e| e.to_string())?;

    // Copy icon files if available
    for (icon_name, ext) in &[("viewstage", "png"), ("viewstage", "svg")] {
        let src = resource_dir.join("icons").join(format!("{}.{}", icon_name, ext));
        if src.exists() {
            let dst = icons_dir.join(format!("{}.{}", icon_name, ext));
            let _ = std::fs::copy(&src, &dst);
        }
    }

    // Create .desktop file
    let desktop_entry = format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name=ViewPDF\n\
         Exec={} %f\n\
         MimeType=application/pdf;application/vnd.openxmlformats-officedocument.wordprocessingml.document;application/msword;\n\
         Icon=viewstage\n\
         Categories=Office;Viewer;\n\
         NoDisplay=true\n",
        exe_path.display()
    );
    std::fs::write(applications_dir.join("viewstage.desktop"), &desktop_entry)
        .map_err(|e| format!("写入 .desktop 文件失败: {}", e))?;

    // Create MIME XML
    let mime_xml = r#"<?xml version="1.0"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="application/pdf">
    <comment>PDF Document</comment>
    <glob pattern="*.pdf"/>
  </mime-type>
  <mime-type type="application/vnd.openxmlformats-officedocument.wordprocessingml.document">
    <comment>Word Document</comment>
    <glob pattern="*.docx"/>
  </mime-type>
  <mime-type type="application/msword">
    <comment>Word 97-2003 Document</comment>
    <glob pattern="*.doc"/>
  </mime-type>
</mime-info>"#;
    std::fs::write(mime_packages_dir.join("viewstage-mime.xml"), mime_xml)
        .map_err(|e| format!("写入 MIME XML 文件失败: {}", e))?;

    // Set as default for PDF using xdg-mime
    let _ = Command::new("xdg-mime")
        .args(["default", "viewstage.desktop", "application/pdf"])
        .output();
    let _ = Command::new("xdg-mime")
        .args(["default", "viewstage.desktop", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"])
        .output();
    let _ = Command::new("xdg-mime")
        .args(["default", "viewstage.desktop", "application/msword"])
        .output();

    // Update desktop and MIME databases
    let _ = Command::new("update-desktop-database")
        .arg(&applications_dir)
        .output();
    let _ = Command::new("update-mime-database")
        .arg(std::path::Path::new(&data_home).join("mime"))
        .output();

    log::info!("Linux 文件关联设置完成");
    Ok(())
}

/// Windows 平台：通过注册表创建 ProgID 和 UserChoice 设置文件关联
///
/// 为 .pdf / .docx / .doc 分别创建 ProgID，注册关联并设置默认程序，最后刷新图标缓存



/// 应用入口函数
///
use simplelog::LevelFilter;
/// 本地时间戳文件日志器：simplelog 0.12 内部固定使用 UTC 且无本地时区配置，
/// 用 chrono::Local 自绘时间戳，保证日志行时间与系统时间一致
struct LocalTimeFileLogger {
    /// 带缓冲的写句柄：每条日志一次系统调用会与所有线程抢同一把锁。
    file: std::sync::Mutex<std::io::BufWriter<std::fs::File>>,
    max_level: LevelFilter,
}

impl log::Log for LocalTimeFileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= self.max_level
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let timestamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f %:z");
        let line = format!(
            "{} {:<5} [{}] {}\n",
            timestamp,
            record.level(),
            record.target(),
            record.args()
        );
        let mut file = self.file.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = std::io::Write::write_all(&mut *file, line.as_bytes());
        // Warn/Error 立刻落盘：进程被强退/崩溃时，缓冲里的 Info 可以丢，排障用的
        // 警告和错误不行。Info 及以下靠缓冲合并写。
        if record.level() <= log::Level::Warn {
            let _ = std::io::Write::flush(&mut *file);
        }
    }

    fn flush(&self) {
        let mut file = self.file.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = std::io::Write::flush(&mut *file);
    }
}

impl simplelog::SharedLogger for LocalTimeFileLogger {
    fn level(&self) -> LevelFilter {
        self.max_level
    }

    fn config(&self) -> Option<&simplelog::Config> {
        None
    }

    fn as_log(self: Box<Self>) -> Box<dyn log::Log> {
        Box::new(*self)
    }
}

/// 初始化日志、注册 Tauri 插件和 IPC 命令，配置 OOBE/主窗口启动流程。
/// 首次运行打开 OOBE 引导窗口，非首次运行读取配置设置窗口尺寸并全屏显示。
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn app_init_run() {
    // 旧版 perMachine 残留清理：提权进程在 Tauri/WebView 初始化之前跑完就退出。
    // 必须在任何窗口、单例插件、日志争用之前判断，否则会开出第二个应用窗口。
    legacy_cleanup::maybe_run_arg();
    // 提权设置默认打开方式：与上面同一模式，子进程在 Tauri init 之前
    // 跑完注册表写入就退出，主应用既不退出也不重启。
    filetype_elevated::maybe_run_arg();

    use simplelog::{CombinedLogger, LevelFilter};
    #[cfg(debug_assertions)]
    use simplelog::Config;
    use std::fs::File;

    // 与 AppPaths / dir_fetch_log 使用同一根目录（tauri 标识符 SECTL.viewpdf），
    // 避免"日志写入 A 目录、设置页打开 B 目录"的分裂
    let log_root = dirs::config_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("."))
        .join("SECTL.viewpdf");
    let log_dir = log_root.join("log");

    if let Err(e) = std::fs::create_dir_all(&log_dir) {
        eprintln!("无法创建日志目录: {}", e);
    }

    let log_file = log_dir.join(format!("viewstage_{}.log", chrono::Local::now().format("%Y%m%d")));

    if let Ok(file) = File::create(&log_file) {
        #[cfg(debug_assertions)]
        let loggers: Vec<Box<dyn simplelog::SharedLogger>> = vec![
            simplelog::TermLogger::new(LevelFilter::Info, Config::default(), simplelog::TerminalMode::Mixed, simplelog::ColorChoice::Auto),
            Box::new(LocalTimeFileLogger {
                file: std::sync::Mutex::new(std::io::BufWriter::new(file)),
                max_level: LevelFilter::Info,
            }),
        ];
        #[cfg(not(debug_assertions))]
        let loggers: Vec<Box<dyn simplelog::SharedLogger>> = vec![
            Box::new(LocalTimeFileLogger {
                file: std::sync::Mutex::new(std::io::BufWriter::new(file)),
                max_level: LevelFilter::Info,
            }),
        ];
        let _ = CombinedLogger::init(loggers);
        log::info!("日志系统初始化成功");
    }

    // 【WebView2 虚拟桌面/遮挡黑屏修复】
    // Chromium 的原生窗口遮挡检测（CalculateNativeWinOcclusion）在切换虚拟桌面、
    // 多显示器休眠等场景会把窗口误判为"被完全遮挡"而挂起渲染器：
    // 返回后窗口冻结在最后一帧（仅剩主题底色），前端无响应导致也无法关闭。
    // 必须在 WebView2 创建前设置；合并而非覆盖用户已有的浏览器参数。
    #[cfg(windows)]
    {
        const OCCLUSION_FLAG: &str = "--disable-features=CalculateNativeWinOcclusion";
        let existing = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
        if !existing.contains("CalculateNativeWinOcclusion") {
            let merged = if existing.trim().is_empty() {
                OCCLUSION_FLAG.to_string()
            } else {
                format!("{} {}", existing.trim(), OCCLUSION_FLAG)
            };
            std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", merged);
        }
    }

    // 【Linux/WebKitGTK 虚拟机渲染回退】（Issue #19 关联）
    // AppImage 打包层已改为优先宿主系统 WebKitGTK（见
    // src-tauri/scripts/patch-appimage-apprun.sh），本段处理另一类已知故障：
    // WebKitGTK 2.44/2.46 的合成器首帧回归（窗口能开但 webview 纯白、终端无报错），
    // 在虚拟机（VMware/QEMU/VirtualBox 等，llvmpipe 软渲染或 SVGA3D 驱动）上高发。
    // 仅在检测到虚拟机时回退，不影响物理机默认渲染性能；
    // 注意：这类变量救不了「EGL display 创建失败」类故障（见上述脚本注释）。
    #[cfg(target_os = "linux")]
    {
        let is_vm = std::fs::read_to_string("/sys/class/dmi/id/sys_vendor")
            .map(|vendor| {
                let vendor = vendor.to_ascii_lowercase();
                ["vmware", "qemu", "kvm", "virtualbox", "innotek", "xen", "bochs"]
                    .iter()
                    .any(|s| vendor.contains(s))
            })
            .unwrap_or(false);
        if is_vm {
            if std::env::var("WEBKIT_DISABLE_DMABUF_RENDERER")
                .unwrap_or_default()
                .is_empty()
            {
                std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            }
            if std::env::var("WEBKIT_DISABLE_COMPOSITING_MODE")
                .unwrap_or_default()
                .is_empty()
            {
                std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
            }
            log::info!("检测到虚拟机环境，已预设 WebKitGTK 渲染回退变量");
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            println!("单实例回调: args={:?}", args);
            if args.len() > 1 {
                let file_path = args[1].clone();
                println!("从第二个实例接收文件: {}", file_path);
                let _ = app.emit("file-opened", file_path);
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.set_focus();
                let _ = window.unminimize();
            }
        }))
        .setup(|app| {
            let window = match app.get_webview_window("main") {
                Some(w) => w,
                None => {
                    log::error!("启动失败: 无法获取主窗口");
                    return Err("无法获取主窗口".into());
                }
            };
            
            let _ = window.set_decorations(false);

            // WebView2 进程故障监控（P1 兜底）：GPU 进程退出优先交前端 JS 自愈、
            // 连续失败升级 reload；渲染进程退出/无响应直接 reload。注册失败只记日志。
            #[cfg(windows)]
            install_webview2_process_watch(app.handle(), &window);

            // WebView2 内存周期采样（纯观测）：每 30s 一轮，超阈值 warn、每 10 分钟
            // info 心跳；主窗口销毁即停。启动失败只记日志，不影响主流程。
            #[cfg(windows)]
            start_webview2_memory_sampler(app.handle().clone());

            let config_dir = match app.path().app_config_dir() {
                Ok(d) => d,
                Err(e) => {
                    log::error!("启动失败: 无法获取配置目录: {}", e);
                    return Err(format!("无法获取配置目录: {}", e).into());
                }
            };
            let config_path = config_dir.join("config.json");
            let window_state_path = config_dir.join("window-state.json");
            // resize/move 后 30s 延迟落盘（30s 内关闭则由关闭分支兜底）
            window_state_spawn_delayed_flush(app.handle().clone(), window_state_path.clone());
            
            let is_first_run = !config_path.exists();
            
            if is_first_run {
                println!("首次运行，打开 OOBE 界面");
                
                OOBE_ACTIVE.store(true, Ordering::SeqCst);
                
                use tauri::WebviewWindowBuilder;
                
                let oobe_window = match WebviewWindowBuilder::new(
                    app,
                    "oobe",
                    tauri::WebviewUrl::App("oobe.html".into())
                )
                .title("欢迎使用 ViewPDF")
                .inner_size(960.0, 540.0)
                .resizable(false)
                .decorations(false)
                .center()
                .build() {
                    Ok(w) => w,
                    Err(e) => {
                        log::error!("启动失败: 无法创建 OOBE 窗口: {}", e);
                        return Err(format!("无法创建 OOBE 窗口: {}", e).into());
                    }
                };
                
                let _ = oobe_window.set_focus();
                
                // 隐藏主窗口，确保 OOBE 界面独占显示
                if let Some(main_win) = app.get_webview_window("main") {
                    let _ = main_win.hide();
                }
            } else {
                // 回放上次窗口状态：4K/高缩放下用户必须最大化才能避开任务栏，
                // 不记住的话每次启动都要重新点一次。
                window_state_restore(&window_state_path, &window);

                let args: Vec<String> = std::env::args().collect();
                println!("启动参数: {:?}", args);
                
                if args.len() > 1 {
                    let file_path = args[1].clone();
                    println!("检测到文件参数: {}", file_path);
                    // 存入全局，等前端监听就绪后主动拉取。不再用定时 emit：
                    // 500ms 不保证 WebView 已注册 listener，事件会静默丢失。
                    if let Ok(mut guard) = STARTUP_FILE.lock() {
                        *guard = Some(file_path);
                    }
                }

                perf_bench_inject(&window);

            }

            // 启动清理（与缓存清理一并执行，不阻塞窗口启动）：
            // 1) 历史更新安装包：updates 目录只保留最新一个
            // 2) 触发缓存/Word 缓存自动清理（各自按配置间隔执行，未到期或
            //    已关闭时自动跳过；此前 cache_validate_auto_clear 无调用方，
            //    设置里的"自动清除缓存"实际从未生效，这里补上启动触发）
            {
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    updates_cleanup_on_startup(&app_handle);
                    match cache_validate_auto_clear(app_handle.clone()).await {
                        Ok(true) => log::info!("启动清理：已按间隔执行缓存自动清理"),
                        Ok(false) => {}
                        Err(e) => log::warn!("启动清理：缓存自动清理失败: {}", e),
                    }
                    match word_cache_validate_auto_clear(app_handle.clone()).await {
                        Ok(true) => log::info!("启动清理：已按间隔执行 Word 缓存自动清理"),
                        Ok(false) => {}
                        Err(e) => log::warn!("启动清理：Word 缓存自动清理失败: {}", e),
                    }
                });
            }

            Ok(())
        })
        // 主窗口关闭拦截：先让前端保存批注/阅读位置，保存完成由 app_confirm_close 放行
        .on_window_event(|window, event| {
            // 窗口几何：移动/缩放只更新内存，最后变更满 30s 或关闭时才写盘（见 PENDING_WINDOW_STATE）。
            // 普通状态下就记下位置，是因为一旦最大化 outer_* 就变成最大化矩形，
            // 之后再读已经拿不到用户原来的位置了。
            if window.label() == "main" {
                match event {
                    tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_) => {
                        if let (Ok(config_dir), Some(w)) = (
                            window.app_handle().path().app_config_dir(),
                            window.app_handle().get_webview_window("main"),
                        ) {
                            // 拖动/缩放期间每秒上百个事件：只按 200ms 节流采集，
                            // 最终几何由关闭时的无节流采集兜底。
                            window_state_capture_throttled(&config_dir.join("window-state.json"), &w);
                        }
                    }
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed => {
                        if let Ok(config_dir) = window.app_handle().path().app_config_dir() {
                            let path = config_dir.join("window-state.json");
                            if let Some(w) = window.app_handle().get_webview_window("main") {
                                window_state_capture(&path, &w);
                            }
                            window_state_flush(&path);
                            // 关闭已落盘：取消 30s 延迟落盘线程的待写计时
                            LAST_WINDOW_STATE_CHANGE_MS.store(0, std::sync::atomic::Ordering::Relaxed);
                        }
                        log_flush_before_exit();
                    }
                    _ => {}
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    return;
                }
                if CLOSE_CONFIRMED.load(Ordering::SeqCst) {
                    return; // 已确认，放行
                }
                api.prevent_close();
                let _ = window.emit("app-close-requested", ());
                // 兜底：前端无响应（脚本错误/监听缺失）时 6 秒后强制退出，避免无法关闭。
                // 高负载下大文档的 JSON 序列化+写盘可能较慢，留足余量避免打断写盘造成缓存损坏
                let app = window.app_handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(6));
                    // 对话框模式下让位：前端在等待用户对「是否保存」做决策，
                    // 由 app_close_dialog_mode 启动的 10 分钟长兜底负责超时强退
                    if !CLOSE_CONFIRMED.load(Ordering::SeqCst)
                        && !CLOSE_DIALOG_MODE.load(Ordering::SeqCst)
                    {
                        log::warn!("app-close-requested 6 秒未确认，强制关闭主窗口");
                        CLOSE_CONFIRMED.store(true, Ordering::SeqCst);
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.close();
                        }
                        // 二级兜底：webview 完全冻结（如虚拟桌面渲染挂起）时 close 可能
                        // 仍无法完成，再等 6 秒直接退出进程。此时前端本就无响应，
                        // 磁盘状态为最近一次防抖保存的结果，强退不再造成额外损失
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_secs(6));
                            if !CLOSE_CONFIRMED.load(Ordering::SeqCst) {
                                log::warn!("app-close 12 秒仍未确认，强制退出进程");
                                log_flush_before_exit();
                                std::process::exit(0);
                            }
                        });
                    }
                });
            }
        })
        // 注册所有 Tauri IPC 命令
        .invoke_handler(tauri::generate_handler![
            dir_fetch_cache, 
            cache_fetch_size,
            cache_delete_all,
            cache_delete_doc_annotations,
            cache_validate_auto_clear,
            word_cache_fetch_size,
            word_cache_delete_all,
            word_cache_last_clear,
            word_cache_validate_auto_clear,
            dir_fetch_config, 
            dir_fetch_log,
            window_toggle_maximize,
            app_fetch_version,
            app_fetch_platform,
            app_fetch_build_info,
            update_http_get,
            update_download_file,
            update_download_cancel,
            update_install_release,
            updater_prepare,
            updater_download,
            updater_install_stashed,
            updater_install_and_restart,
            auto_update_install_on_exit,
            update_check_legacy_install,
            update_list_legacy_installs,
            legacy_cleanup_run,
            settings_fetch_all,
            settings_save_all,
            settings_delete_all,
            app_restart_process,
            filetype_validate_pdf_default,
            filetype_validate_word_default,
            oobe_submit_complete,
            oobe_check_active,
            main_signal_loaded,
            main_check_loaded,
            window_hide_splashscreen,
            app_take_startup_file,
            app_submit_exit,
            app_confirm_close,
            app_close_dialog_mode,
            file_fetch_stat,
            file_read_with_hash,
            file_hash_take,
            file_stream_start,
            file_stream_progress,
            file_stream_progress_raw,
            file_stream_stop,
            file_hash_compute,
            file_fingerprint,
            perf_bench_report,
            office_detect_all,
            office_check_runtime,
            office_convert_docx_to_pdf,
            office_convert_docx_to_pdf_bytes,
            office_convert_docx_to_pdf_path,
            filetype_set_icons,
            device_detect_all,
            device_gpu_budget_hint,
            diag_write_snapshot,
            diag_list_crashdumps,
            get_device_uuid,
            telemetry_http_post,
            telemetry_http_get,
            telemetry_fetch_cpu_gpu
        ])
        .run(tauri::generate_context!())
        .unwrap_or_else(|e| {
            log::error!("应用运行失败: {}", e);
            eprintln!("应用运行失败: {}", e);
        });
}
