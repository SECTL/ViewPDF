// lib.rs — ViewPDF Rust 后端
// Tauri IPC 命令注册入口，集成了图像处理、设置管理、文件转换、更新检测等核心模块

use tauri::{Manager, Emitter};
use tauri::ipc::Response;

use zip::ZipArchive;
use std::io::{Read, Write};
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;
use once_cell::sync::Lazy;

mod md5;
mod pdf_stream;
mod legacy_cleanup;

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
    themes_dir: std::path::PathBuf,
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
            themes_dir: config_dir.join("themes"),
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
}

/// 会话内哈希备忘。与前端 _FILE_HASH_MEMO_MAX 同阶；超过后按插入顺序淘汰。
/// 用 Mutex 是因为 Tauri command 可在多线程上并发执行。
static FILE_HASH_CACHE: Lazy<Mutex<HashMap<std::path::PathBuf, FileHashEntry>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
const FILE_HASH_CACHE_MAX: usize = 128;

fn file_mtime_ms(meta: &std::fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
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

/// 登记一份文件到本地 loopback HTTP 服务，返回 pdf.js 可用 `getDocument({url})` 的地址。
///
/// 阶段 B 的核心：字节不再作为一次 IPC 载荷搬进 WebView（192MB 实测 5.1s），
/// 而是 pdf.js 自己按 Range/流式从本机拉取，首屏只消费所需字节。
/// 同一时刻只服务一份文件：换文档直接替换，旧连接自然失效。
// 按路径缓存：多标签场景里后台文档的 pdf.js 仍会按需 Range 读它，
// 单例替换会把旧 URL 打死，切回标签就是白屏。每个文件一个服务，退出时统一释放。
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
fn file_stream_progress(path: String) -> Result<Option<(u64, u64)>, String> {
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
        if let Ok(cache) = FILE_HASH_CACHE.lock() {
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
        let bytes = std::fs::read(&canonical)
            .map_err(|e| { log::error!("[pdf-hash] 读取失败 {}: {}", canonical.display(), e); format!("读取文件失败: {}", e) })?;
        let hash = md5::md5_hex(&bytes);
        log::info!("[pdf-hash] 计算完成: {} → {} ({}ms, {} bytes)",
            canonical.display(), hash, t0.elapsed().as_millis(), bytes.len());
        let meta = std::fs::metadata(&canonical)
            .map_err(|e| format!("读取文件属性失败: {}", e))?;
        let entry = FileHashEntry {
            size: meta.len(),
            mtime_ms: file_mtime_ms(&meta),
            hash: hash.clone(),
        };
        if let Ok(mut cache) = FILE_HASH_CACHE.lock() {
            if cache.len() >= FILE_HASH_CACHE_MAX && !cache.contains_key(&canonical) {
                if let Some(oldest) = cache.keys().next().cloned() {
                    cache.remove(&oldest);
                }
            }
            cache.insert(canonical, entry);
        }
        Ok(hash)
    })
    .await
    .map_err(|e| format!("哈希任务失败: {}", e))?
}

/// 读文件 + 算 MD5，字节以 binary IPC 回传（前端收到 ArrayBuffer）。
#[tauri::command]
fn file_read_with_hash(path: String) -> Result<Response, String> {
    let canonical = allowed_doc_path(&path)?;
    // dev 构建下分段计时：读盘与 MD5 哪一段占大头，只有量过才知道。
    // 生产构建不含这些语句（cfg(debug_assertions)），零开销。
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
    };
    if let Ok(mut cache) = FILE_HASH_CACHE.lock() {
        if cache.len() >= FILE_HASH_CACHE_MAX && !cache.contains_key(&canonical) {
            if let Some(oldest) = cache.keys().next().cloned() {
                cache.remove(&oldest);
            }
        }
        cache.insert(canonical, entry);
    }
    Ok(Response::new(bytes))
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
fn file_hash_take(path: String) -> Result<String, String> {
    let canonical = allowed_doc_path(&path)?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("读取文件属性失败: {}", e))?;
    let cache = FILE_HASH_CACHE.lock()
        .map_err(|e| format!("哈希缓存不可用: {}", e))?;
    match cache.get(&canonical) {
        Some(entry) if entry.size == meta.len() && entry.mtime_ms == file_mtime_ms(&meta) => {
            Ok(entry.hash.clone())
        }
        _ => Err("哈希缓存未命中或文件已变化".to_string()),
    }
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
    // 编译期锚定路径：cargo tauri dev 的 cwd 是 src-tauri，相对路径读不到仓库根的 dev-tools。
    let script_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("dev-tools")
        .join("perf")
        .join("app-open-bench.js");
    let script = match std::fs::read_to_string(&script_path) {
        Ok(s) => s,
        Err(e) => {
            println!("[perf] 读取探针脚本失败({:?}): {}", script_path, e);
            return;
        }
    };
    let boot = format!(
        "window.__VP_BENCH={{n:{},file:{},settleMs:{},readyMs:{}}};",
        serde_json::to_string(n.trim()).unwrap_or_else(|_| "\"1\"".to_string()),
        serde_json::to_string(&file).unwrap_or_else(|_| "\"\"".to_string()),
        serde_json::to_string(settle.trim()).unwrap_or_else(|_| "\"1200\"".to_string()),
        serde_json::to_string(ready.trim()).unwrap_or_else(|_| "\"2000\"".to_string()),
    );
    match window.eval(&format!("{}{}", boot, script)) {
        Ok(()) => println!("[perf] 已注入打开链路探针 VP_BENCH_N={}", n),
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

fn window_state_load(path: &std::path::Path) -> WindowState {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<WindowState>(&s).ok())
        .unwrap_or_default()
}

fn window_state_save(path: &std::path::Path, window: &tauri::WebviewWindow) {
    let size = window.outer_size().ok();
    let pos = window.outer_position().ok();
    let state = WindowState {
        maximized: window.is_maximized().unwrap_or(false),
        fullscreen: window.is_fullscreen().unwrap_or(false),
        width: size.map(|s| s.width).unwrap_or(0),
        height: size.map(|s| s.height).unwrap_or(0),
        x: pos.map(|p| p.x).unwrap_or(0),
        y: pos.map(|p| p.y).unwrap_or(0),
    };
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
    // 全屏优先：若上次退出时是全屏，先回放全屏；失败再尝试最大化。
    if state.fullscreen && window.set_fullscreen(true).is_ok() {
        return;
    }
    if state.maximized && window.maximize().is_ok() {
        return;
    }
    // 普通状态才恢复尺寸/位置。尺寸过小说明文件不可信，直接用配置默认值。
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
    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(600));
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
#[tauri::command]
fn cache_validate_auto_clear(app: tauri::AppHandle) -> Result<bool, String> {
    // 与 settings_save_all 共用配置锁：本函数会「读配置 → 写 lastCacheClearDate」，
    // 不加锁会与设置保存互相覆盖
    let _config_guard = config_lock();
    let paths = AppPaths::new(&app)?;
    let config_file = &paths.config_path;
    
    if !config_file.exists() {
        return Ok(false);
    }
    
    let config_content = match std::fs::read_to_string(config_file) {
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
        write_atomic(&temp_path, config_file, &updated_config)?;
        log::info!("首次设置自动清除缓存日期");
        return Ok(false);
    }
    
    let last_date = chrono::NaiveDate::parse_from_str(last_clear_date, "%Y-%m-%d")
        .map_err(|e| format!("Failed to parse last clear date: {}", e))?;
    let today_date = chrono::Local::now().date_naive();
    
    let days_since_last_clear = (today_date - last_date).num_days();
    
    if days_since_last_clear >= auto_clear_days as i64 {
        log::info!("执行自动清除缓存，距上次清除 {} 天", days_since_last_clear);
        
        let cache_dir = &paths.cache_dir;
        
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
            directory_delete_contents(cache_dir);
        }
        
        // 清理 config_dir/doc_state 中超过 15 天未打开的文档状态
        let doc_state_dir = paths.config_dir.join("doc_state");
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
        
        let mut updated_config = config.clone();
        updated_config["lastCacheClearDate"] = serde_json::json!(today);
        
        // 清理超过 15 天未打开的文档状态记录
        if let Some(last_doc) = config.get("lastOpenDoc") {
            if last_doc.is_object() && !last_doc.is_null() {
                let last_open_date = last_doc.get("last_open_date")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                
                if !last_open_date.is_empty() {
                    if let Ok(doc_date) = chrono::NaiveDate::parse_from_str(last_open_date, "%Y-%m-%d") {
                        let days_since_open = (today_date - doc_date).num_days();
                        if days_since_open >= 15 {
                            log::info!("清理超过 {} 天未打开的文档状态记录", days_since_open);
                            updated_config["lastOpenDoc"] = serde_json::Value::Null;
                        }
                    }
                }
            }
        }
        
        let temp_path = config_file.with_extension("json.tmp");
        write_atomic(&temp_path, config_file, &updated_config)?;
        
        log::info!("自动清除缓存完成");
        return Ok(true);
    }
    
    Ok(false)
}

/// Tauri IPC 命令：检查是否达到自动清除 Word 转换缓存的间隔，若达到则执行清理
#[tauri::command]
fn word_cache_validate_auto_clear(app: tauri::AppHandle) -> Result<bool, String> {
    // 同 cache_validate_auto_clear：与设置保存共用配置锁
    let _config_guard = config_lock();
    let paths = AppPaths::new(&app)?;
    let config_file = &paths.config_path;
    
    if !config_file.exists() {
        return Ok(false);
    }
    
    let config_content = match std::fs::read_to_string(config_file) {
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
        write_atomic(&temp_path, config_file, &updated_config)?;
        log::info!("首次设置自动清除 Word 转换缓存日期");
        return Ok(false);
    }
    
    let last_date = chrono::NaiveDate::parse_from_str(last_clear_date, "%Y-%m-%d")
        .map_err(|e| format!("Failed to parse last word cache clear date: {}", e))?;
    let today_date = chrono::Local::now().date_naive();
    
    let days_since_last_clear = (today_date - last_date).num_days();
    
    if days_since_last_clear >= auto_clear_days as i64 {
        log::info!("执行自动清除 Word 转换缓存，距上次清除 {} 天", days_since_last_clear);
        
        let word_cache = paths.cache_dir.join("word-cache");
        if word_cache.exists() {
            directory_delete_contents(&word_cache);
            log::info!("自动清除 Word 转换缓存完成");
        }
        
        let mut updated_config = config.clone();
        updated_config["lastWordCacheClearDate"] = serde_json::json!(today);
        let temp_path = config_file.with_extension("json.tmp");
        write_atomic(&temp_path, config_file, &updated_config)?;
        
        return Ok(true);
    }
    
    Ok(false)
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

/// Tauri IPC 命令：获取用户主题目录，不存在则创建
#[tauri::command]
fn dir_fetch_theme(app: tauri::AppHandle) -> Result<String, String> {
    let paths = AppPaths::new(&app)?;
    
    if !paths.themes_dir.exists() {
        std::fs::create_dir_all(&paths.themes_dir)
            .map_err(|e| format!("Failed to create theme dir: {}", e))?;
    }
    
    Ok(paths.themes_dir.to_string_lossy().to_string())
}

#[derive(Serialize)]
struct ThemeInfo {
    name: String,
    display_name: String,
    canvas_bg: String,
    text_color: String,
}

/// Tauri IPC 命令：获取用户主题目录下所有已安装的主题信息
#[tauri::command]
fn theme_list_user(app: tauri::AppHandle) -> Result<Vec<ThemeInfo>, String> {
    let paths = AppPaths::new(&app)?;
    let theme_dir = &paths.themes_dir;

    if !theme_dir.exists() {
        return Ok(Vec::new());
    }

    let mut themes = Vec::new();
    let entries = std::fs::read_dir(theme_dir)
        .map_err(|e| format!("Failed to read theme dir: {}", e))?;

    for entry in entries {
        let entry = entry.map_err(|e| format!("Failed to read entry: {}", e))?;
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }

        let dir_name = path.file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();

        // 优先从 config.json 读取身份信息，回退到 theme.json
        let identity_paths = [path.join("config.json"), path.join("theme.json")];
        let mut found = false;

        for identity_path in &identity_paths {
            if identity_path.exists() {
                let content = match std::fs::read_to_string(identity_path) {
                    Ok(c) => c,
                    Err(_) => continue,
                };
                let json: serde_json::Value = match serde_json::from_str(&content) {
                    Ok(v) => v,
                    Err(_) => continue,
                };

                let pkg = json["packageName"].as_str().filter(|s| !s.is_empty());
                let disp = json["displayName"].as_str().filter(|s| !s.is_empty());
                let theme_name = pkg.unwrap_or(&dir_name);

                let theme_json_path = path.join("theme.json");
                let canvas_bg = if theme_json_path.exists() {
                    if let Ok(tc) = std::fs::read_to_string(&theme_json_path) {
                        if let Ok(tj) = serde_json::from_str::<serde_json::Value>(&tc) {
                            tj["canvasBgColor"].as_str().unwrap_or("#1a1a1a").to_string()
                        } else {
                            "#1a1a1a".to_string()
                        }
                    } else {
                        "#1a1a1a".to_string()
                    }
                } else {
                    "#1a1a1a".to_string()
                };

                themes.push(ThemeInfo {
                    name: theme_name.to_string(),
                    display_name: disp.unwrap_or(theme_name).to_string(),
                    canvas_bg,
                    text_color: "#ffffff".to_string(),
                });
                found = true;
                break;
            }
        }

        if !found {
            let canvas_bg = if path.join("theme.json").exists() {
                if let Ok(tc) = std::fs::read_to_string(path.join("theme.json")) {
                    if let Ok(tj) = serde_json::from_str::<serde_json::Value>(&tc) {
                        tj["canvasBgColor"].as_str().unwrap_or("#1a1a1a").to_string()
                    } else {
                        "#1a1a1a".to_string()
                    }
                } else {
                    "#1a1a1a".to_string()
                }
            } else {
                "#1a1a1a".to_string()
            };
            themes.push(ThemeInfo {
                name: dir_name.clone(),
                display_name: dir_name,
                canvas_bg,
                text_color: "#ffffff".to_string(),
            });
        }
    }

    themes.sort_by(|a, b| a.display_name.to_lowercase().cmp(&b.display_name.to_lowercase()));
    Ok(themes)
}

/// Tauri IPC 命令：删除用户安装的主题
///
/// # 参数
/// * `app` — Tauri 应用句柄
/// * `name` — 主题名称（packageName）
///
/// # 异常
/// * 主题名为空
/// * 路径遍历检测失败
/// * 主题不存在或不是用户主题
/// * 删除目录失败
#[tauri::command]
fn theme_delete(app: tauri::AppHandle, name: String) -> Result<(), String> {
    if name.is_empty() {
        return Err("Theme name cannot be empty".to_string());
    }

    let paths = AppPaths::new(&app)?;
    let theme_base = &paths.themes_dir;

    // 规范化路径防止路径遍历
    let theme_base_canonical = std::fs::canonicalize(theme_base)
        .map_err(|_| "Themes directory not found".to_string())?;
    let theme_dir = theme_base.join(&name);
    let theme_dir_canonical = std::fs::canonicalize(&theme_dir)
        .map_err(|_| format!("Theme '{}' not found", name))?;

    if !theme_dir_canonical.starts_with(&theme_base_canonical) {
        return Err("Invalid theme name".to_string());
    }

    // 确保不是内置主题（内置主题不在 themes/ 目录下）
    if !theme_dir_canonical.join("theme.json").exists() && !theme_dir_canonical.join("config.json").exists() {
        return Err(format!("'{}' is not a valid user theme", name));
    }

    std::fs::remove_dir_all(&theme_dir_canonical)
        .map_err(|e| format!("Failed to delete theme '{}': {}", name, e))?;

    log::info!("Theme '{}' deleted", name);
    Ok(())
}

/// 极简 base64 编码（仅用于主题预览图内嵌 data URL，避免为此引入依赖）
fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(n >> 18) as usize & 63] as char);
        out.push(TABLE[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { TABLE[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[n as usize & 63] as char } else { '=' });
    }
    out
}

/// Tauri IPC 命令：读取用户主题的预览图，返回 data URL（前端直接塞进 <img src>）
#[tauri::command]
fn theme_get_preview(app: tauri::AppHandle, name: String) -> Result<String, String> {
    if name.is_empty() {
        return Err("Theme name cannot be empty".to_string());
    }

    let paths = AppPaths::new(&app)?;
    let theme_base = &paths.themes_dir;
    let theme_base_canonical = std::fs::canonicalize(theme_base)
        .map_err(|_| "Themes directory not found".to_string())?;
    let theme_dir = theme_base.join(&name);
    let theme_dir_canonical = std::fs::canonicalize(&theme_dir)
        .map_err(|_| format!("Theme '{}' not found", name))?;
    if !theme_dir_canonical.starts_with(&theme_base_canonical) {
        return Err("Invalid theme name".to_string());
    }

    const CANDIDATES: [(&str, &str); 5] = [
        ("preview.png", "image/png"),
        ("preview.jpg", "image/jpeg"),
        ("preview.jpeg", "image/jpeg"),
        ("preview.webp", "image/webp"),
        ("preview.gif", "image/gif"),
    ];
    for (file, mime) in CANDIDATES {
        let p = theme_dir_canonical.join(file);
        if p.is_file() {
            let data = std::fs::read(&p)
                .map_err(|e| format!("Failed to read preview: {}", e))?;
            // 预览图限 4MB，防止异常包撑爆 IPC
            if data.len() > 4 * 1024 * 1024 {
                return Err("Preview image too large (>4MB)".to_string());
            }
            return Ok(format!("data:{};base64,{}", mime, base64_encode(&data)));
        }
    }

    Err(format!("Theme '{}' has no preview image", name))
}

/// 在 ZIP 中按文件名模糊匹配条目索引（忽略路径前缀差异）
fn zip_find_entry(archive: &mut ZipArchive<std::fs::File>, target: &str) -> Option<usize> {
    for i in 0..archive.len() {
        if let Ok(entry) = archive.by_index(i) {
            let name = entry.name().replace('\\', "/");
            if name.ends_with(target) && (name == target || name.ends_with(&format!("/{}", target))) {
                return Some(i);
            }
        }
    }
    None
}

/// 从 ZIP 中读取指定文件名的文本内容（限长，防超大条目撑爆内存）
fn zip_read_text(archive: &mut ZipArchive<std::fs::File>, target: &str) -> Result<String, String> {
    let idx = zip_find_entry(archive, target)
        .ok_or_else(|| format!("Missing {} in .vst file", target))?;
    let mut entry = archive.by_index(idx)
        .map_err(|e| format!("Failed to read {}: {}", target, e))?;
    let mut content = String::new();
    entry.by_ref().take(MAX_THEME_TEXT_BYTES + 1).read_to_string(&mut content)
        .map_err(|e| format!("Failed to read {}: {}", target, e))?;
    if content.len() as u64 > MAX_THEME_TEXT_BYTES {
        return Err(format!("{} in .vst file is too large (limit {} bytes)", target, MAX_THEME_TEXT_BYTES));
    }
    Ok(content)
}

/// 主题包单条目解压上限（32 MiB）——正常主题只含 json/css/svg，远小于此值
const MAX_THEME_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
/// 主题包解压总量上限（256 MiB）——防 zip bomb 撑爆内存/磁盘
const MAX_THEME_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
/// 主题元数据（config.json / theme.json）读取上限（1 MiB）
const MAX_THEME_TEXT_BYTES: u64 = 1024 * 1024;

/// 把 ZIP 条目名规范化为可安全 join 到 target_dir 的相对路径。
///
/// 返回 `None` 表示该条目必须被丢弃。拒绝：
/// * 绝对路径（`/etc/x`、`C:/x`、`C:\x`）—— 任何形式都会逃出 target_dir；
/// * 任何 `..` 片段（Zip Slip 的经典载荷）；
/// * 空片段（`a//b`）与 `.` 片段 —— 说明条目名不规范且可能被不同层解释成不同路径；
/// * 含 NUL、`:` 的片段 —— NUL 截断与 NTFS 数据流。
fn zip_entry_relative_path(entry_name: &str) -> Option<String> {
    let normalized = entry_name.replace('\\', "/");

    if normalized.starts_with('/') {
        return None;
    }
    let bytes = normalized.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && (bytes[0] as char).is_ascii_alphabetic() {
        return None;
    }

    let mut segments: Vec<&str> = Vec::new();
    for seg in normalized.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return None;
        }
        if seg.contains('\0') || seg.contains(':') {
            return None;
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return None;
    }

    Some(segments.join("/"))
}

/// Tauri IPC 命令：从 .vst 文件导入主题
///
/// .vst 是重命名的 ZIP 压缩包，包含 theme.json / config.json / theme.css 等文件
///
/// # 参数
/// * `app` — Tauri 应用句柄
/// * `file_path` — .vst 文件的本地路径
/// * `force` — 是否允许覆盖已存在的同名主题
///
/// # 返回值
/// * `Ok(ThemeInfo)` — 导入成功的主题信息
///
/// # 异常
/// * 文件打开或 ZIP 解析失败
/// * 缺少必需文件（theme.json / config.json / theme.css）
/// * config.json 校验失败（缺少字段或 packageName 格式非法）
/// * theme.json 字段校验失败
/// * 主题已存在且 force 为 false
/// * 解压写入磁盘失败
#[tauri::command]
fn theme_import_vst(app: tauri::AppHandle, file_path: String, force: Option<bool>) -> Result<ThemeInfo, String> {
    let paths = AppPaths::new(&app)?;
    let theme_base = &paths.themes_dir;

    if !theme_base.exists() {
        std::fs::create_dir_all(theme_base)
            .map_err(|e| format!("Failed to create theme dir: {}", e))?;
    }

    let file = std::fs::File::open(&file_path)
        .map_err(|e| format!("Failed to open file: {}", e))?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| format!("Invalid .vst file: {}", e))?;

    // 检测 ZIP 中是否包含公共根目录前缀（用于解压时剥离）
    let common_prefix = {
        let mut names = Vec::new();
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                if !entry.is_dir() {
                    names.push(entry.name().replace('\\', "/").to_string());
                }
            }
        }

        if names.is_empty() {
            return Err("Empty .vst file".to_string());
        }

        let first = names[0].clone();
        let prefix = first.find('/').map(|i| &first[..=i]).unwrap_or("");
        if !prefix.is_empty() && names.iter().all(|n| n.starts_with(prefix)) {
            prefix.to_string()
        } else {
            String::new()
        }
    };

    if zip_find_entry(&mut archive, "theme.json").is_none() {
        return Err("Missing theme.json in .vst file (visual config)".to_string());
    }
    if zip_find_entry(&mut archive, "config.json").is_none() {
        return Err("Missing config.json in .vst file (identity)".to_string());
    }
    if zip_find_entry(&mut archive, "theme.css").is_none() {
        return Err("Missing theme.css in .vst file".to_string());
    }

    let config_json_content = zip_read_text(&mut archive, "config.json")?;
    let config_json: serde_json::Value = serde_json::from_str(&config_json_content)
        .map_err(|e| format!("Invalid config.json: {}", e))?;

    let _theme_name = config_json["name"]
        .as_str()
        .ok_or_else(|| "config.json: 'name' is required (string)".to_string())?;

    let package_name = config_json["packageName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "config.json: 'packageName' is required (non-empty string)".to_string())?;

    if !package_name.chars().all(|c| c.is_ascii_lowercase() || c == '.' || c == '_')
        || package_name.starts_with('.')
        || package_name.ends_with('.')
        || !package_name.contains('.')
    {
        return Err("config.json: 'packageName' must be a reverse-domain name, e.g. com.example.mytheme".to_string());
    }

    let display_name = config_json["displayName"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "config.json: 'displayName' is required (non-empty string)".to_string())?;

    let theme_json_content = zip_read_text(&mut archive, "theme.json")?;
    let theme_json: serde_json::Value = serde_json::from_str(&theme_json_content)
        .map_err(|e| format!("Invalid theme.json: {}", e))?;

    if theme_json["showToolbarText"].as_bool().is_none() {
        return Err("theme.json: 'showToolbarText' is required (bool)".to_string());
    }

    if theme_json["showAuroraEffect"].as_bool().is_none() {
        return Err("theme.json: 'showAuroraEffect' is required (bool)".to_string());
    }

    {
        let bg = theme_json["canvasBgColor"].as_str().filter(|s| !s.is_empty());
        if bg.is_none() {
            return Err("theme.json: 'canvasBgColor' is required (non-empty string)".to_string());
        }
    }

    // 校验 icons 字段并验证 SVG 文件存在
    let icons = theme_json.get("icons")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "theme.json: 'icons' is required (object)".to_string())?;

    let required_icons = [
        "menu", "minimize", "move", "pen", "eraser", "undo", "clear",
        "settings", "image", "file", "folder",
        "close", "collapse", "addFile", "word", "pdf", "scan",
        "app-settings", "doc-scan", "canvas", "source", "theme-icon", "about"
    ];

    for key in &required_icons {
        if !icons.contains_key(*key) {
            return Err(format!("theme.json: 'icons.{}' is required", key));
        }
    }

    // 不强制，仅警告：引用的图标 SVG 在 ZIP 中不存在
    for (_key, val) in icons.iter() {
        if let Some(icon_name) = val.as_str() {
            let svg_path = format!("icons/{}.svg", icon_name);
            if zip_find_entry(&mut archive, &svg_path).is_none() {
                log::warn!("Icon file 'icons/{}.svg' referenced in theme.json but not found in .vst", icon_name);
            }
        }
    }

    let target_dir = theme_base.join(package_name);
    if target_dir.exists() {
        if force.unwrap_or(false) {
            std::fs::remove_dir_all(&target_dir)
                .map_err(|e| format!("Failed to remove existing theme '{}': {}", package_name, e))?;
        } else {
            return Err(format!("Theme '{}' already exists", package_name));
        }
    }

    let prefix_len = common_prefix.len();
    let mut total_bytes: u64 = 0;
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i)
            .map_err(|e| format!("Failed to read zip entry {}: {}", i, e))?;

        if entry.is_dir() {
            continue;
        }

        let entry_name = entry.name().replace('\\', "/");

        // Zip Slip 防护：条目名必须是可安全落到 target_dir 内的相对路径
        let Some(validated) = zip_entry_relative_path(&entry_name) else {
            log::warn!("Skipping unsafe zip entry (absolute or contains '..'): {:?}", entry_name);
            continue;
        };

        let relative = if prefix_len > 0 && validated.starts_with(&common_prefix) {
            let stripped = validated[prefix_len..].to_string();
            match zip_entry_relative_path(&stripped) {
                Some(r) => r,
                None => {
                    log::warn!("Skipping unsafe zip entry after prefix strip: {:?}", entry_name);
                    continue;
                }
            }
        } else {
            validated
        };

        // 解压体积上限（单条目 + 总量），防 zip bomb
        let entry_size = entry.size();
        if entry_size > MAX_THEME_ENTRY_BYTES {
            return Err(format!(
                "Entry '{}' is too large ({} bytes, limit {})",
                entry_name, entry_size, MAX_THEME_ENTRY_BYTES
            ));
        }
        total_bytes = total_bytes.saturating_add(entry_size);
        if total_bytes > MAX_THEME_TOTAL_BYTES {
            return Err(format!(
                "Theme archive unpacks to more than {} bytes",
                MAX_THEME_TOTAL_BYTES
            ));
        }

        let target_path = target_dir.join(&relative);

        if let Some(parent) = target_path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create directory {:?}: {}", parent, e))?;
        }

        let mut buffer = Vec::new();
        entry.by_ref().take(MAX_THEME_ENTRY_BYTES + 1).read_to_end(&mut buffer)
            .map_err(|e| format!("Failed to read entry '{}': {}", entry_name, e))?;
        if buffer.len() as u64 > MAX_THEME_ENTRY_BYTES {
            return Err(format!(
                "Entry '{}' exceeds the {} byte limit while reading",
                entry_name, MAX_THEME_ENTRY_BYTES
            ));
        }

        let mut out_file = std::fs::File::create(&target_path)
            .map_err(|e| format!("Failed to create file {:?}: {}", target_path, e))?;
        out_file.write_all(&buffer)
            .map_err(|e| format!("Failed to write file {:?}: {}", target_path, e))?;
    }

    log::info!("Theme imported successfully: packageName='{}', displayName='{}'", package_name, display_name);

    let canvas_bg = theme_json["canvasBgColor"].as_str().unwrap_or("#1a1a1a").to_string();
    Ok(ThemeInfo {
        name: package_name.to_string(),
        display_name: display_name.to_string(),
        canvas_bg,
        text_color: "#ffffff".to_string(),
    })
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

/// 粗判是否预发布：`-` 之后有内容即算。够用且与 tag 后缀写法无关
/// （本仓库用 `-Bata1`/`-Bata2`，不是标准 semver 的 `-beta.1`）。
fn version_has_prerelease(semver: &str) -> bool {
    match semver.split_once('-') {
        Some((_, rest)) => !rest.is_empty(),
        None => false,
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

/// `gh-proxy.com` 是前缀式镜像：真实目标在路径里，需单独拆出来校验，
/// 否则 `https://gh-proxy.com/任意域名/` 会变成万能跳板。
const UPDATE_MIRROR_PREFIX: &str = "https://gh-proxy.com/";

fn url_validate_update_source(url: &str) -> Result<(), String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("Invalid URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!("Invalid update URL scheme: {}", parsed.scheme()));
    }

    let host = parsed.host_str().unwrap_or("");

    // 镜像前缀：剥掉前缀后按真实域名再判一次
    if let Some(original) = url.strip_prefix(UPDATE_MIRROR_PREFIX) {
        let inner = url::Url::parse(original).map_err(|e| format!("Invalid mirror URL: {}", e))?;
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

    let client = reqwest::Client::builder()
        .user_agent("ViewPDF")
        .timeout(std::time::Duration::from_secs(10))
        .https_only(true)
        .build()
        .map_err(|e| e.to_string())?;

    let response = client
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

    let client = reqwest::Client::builder()
        .user_agent("ViewPDF")
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    let response = client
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

    let client = reqwest::Client::builder()
        .user_agent("ViewPDF")
        .timeout(std::time::Duration::from_secs(5))
        .https_only(true)
        .build()
        .map_err(|e| e.to_string())?;

    let response = client
        .get(&url)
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
    let mut result = String::new();

    // 获取 CPU 信息
    let sys = sysinfo::System::new_all();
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
        "frameRateMode": "adaptive",
        "dprLimit": 2,
        "dynamicDprEnabled": true,
        "momentumEnabled": true,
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
        "theme": "com.viewstage.theme.simplify",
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
        "penMinWidthRatio": 0.2,
        "lastOpenDoc": null,
        "restoreLastDoc": true,
        // 渲染性能档位（low / balanced / high）。首次运行的 OOBE 会调
        // device_detect_all 按硬件自动预选，用户可在「文档阅读器」设置页改。
        // 放进 defaults 才能吃到 config_validate_and_merge 的类型校验
        // （未知键会被原样保留、不校验），档位值拼错时才能被挡下。
        "renderPerfTier": "balanced",
        // 复杂文字兼容模式：开启后用系统字体补全 PDF 缺失字形。
        // 放进 defaults 才能吃到 config_validate_and_merge 的 bool 类型校验。
        "systemFontFallback": false,
        // 自动检查更新：默认关闭。开启后启动时静默检查，有更新时主页显示入口。
        // 放进 defaults 才能吃到 config_validate_and_merge 的 bool 类型校验。
        "autoCheckUpdate": false,
        // 应用内快捷更新：默认开启。关闭后 stable+Windows 也走旧的完整安装包路径，
        // 用于新更新模式出问题时可快速回退。放进 defaults 才能吃到 bool 类型校验。
        "inAppUpdate": true,
        // 实验性功能：纯文字页用文字层直接上屏，含图片/图形的页仍走原有栅格渲染。
        // 默认 false（老配置升级后保持关闭）；放进 defaults 才能吃到
        // config_validate_and_merge 的 bool 类型校验。
        "experimentalTextLayer": false,
        // 高内存模式：内存充裕的电脑主动开启，拉大预加载/预挂载与缓存窗口。
        // 放进 defaults 才能吃到 config_validate_and_merge 的 bool 类型校验。
        "highMemoryMode": false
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
    let config_path = &paths.config_path;
    
    // 确保配置目录存在（首次启动或异常删除后防御）
    if !paths.config_dir.exists() {
        if let Err(e) = std::fs::create_dir_all(&paths.config_dir) {
            log::warn!("创建配置目录失败: {}", e);
        }
    }
    
    let default_config = config_fetch_default();
    
    if !config_path.exists() {
        log::info!("配置文件不存在，使用默认配置");
        return Ok(SettingsResult { settings: default_config, recovered: Vec::new() });
    }
    
    let config_content = match std::fs::read_to_string(config_path) {
        Ok(c) => c,
        Err(e) => {
            log::warn!("读取配置文件失败: {}，使用默认配置", e);
            config_backup_corrupted(config_path);
            return Ok(SettingsResult { settings: default_config, recovered: Vec::new() });
        }
    };
    
    let existing_config = match serde_json::from_str::<serde_json::Value>(&config_content) {
        Ok(v) => v,
        Err(e) => {
            log::warn!("解析配置文件失败: {}，使用默认配置", e);
            config_backup_corrupted(config_path);
            return Ok(SettingsResult { settings: default_config, recovered: Vec::new() });
        }
    };
    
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
    
    Ok(SettingsResult { settings: merged_config, recovered })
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

/// 重启当前应用
fn app_restart(app: &tauri::AppHandle) {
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

    let client = reqwest::Client::builder()
        .user_agent("ViewPDF")
        .timeout(std::time::Duration::from_secs(300))
        .build()
        .map_err(|e| {
            log::error!("创建 HTTP 客户端失败: {}", e);
            e.to_string()
        })?;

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
    let paths = AppPaths::new(&app)?;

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
        let exe_path = path.to_string_lossy().to_string();
        std::process::Command::new("cmd")
            .arg("/c")
            .arg("start")
            .arg("")
            .arg(&exe_path)
            .spawn()
            .map_err(|e| {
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
            if lower.contains("viewpdf") || lower.contains("viewstage") {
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
    std::process::exit(0);
}

/// Tauri IPC 命令：获取文件大小（字节）
#[tauri::command]
fn file_fetch_stat(path: String) -> Result<u64, String> {
    std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|e| format!("{}", e))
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
    let device_info = device_collect_info();
    let paths = AppPaths::new(&app)?;

    if !paths.config_dir.exists() {
        std::fs::create_dir_all(&paths.config_dir).map_err(|e| e.to_string())?;
    }

    let json = serde_json::to_string_pretty(&device_info).map_err(|e| e.to_string())?;
    std::fs::write(&paths.device_path, &json).map_err(|e| format!("保存设备信息失败: {}", e))?;

    log::info!("设备信息已保存到: {:?}", paths.device_path);

    Ok(device_info)
}

/// Tauri IPC 命令：读取或生成本机设备 UUID，持久化到 identity.json
/// 确保设备重置（清空 localStorage / 重装）后 UUID 不变
#[tauri::command]
fn get_device_uuid(app: tauri::AppHandle) -> Result<String, String> {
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
fn office_detect_all() -> OfficeDetectionResult {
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
#[tauri::command]
fn office_check_runtime() -> OfficeRuntimeResult {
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

    let detection = office_detect_all();
    println!("推荐使用: {:?}", detection.recommended);

    let temp_docx_path = word_cache.join(format!("{}.docx", file_md5));

    {
        let mut file = fs::File::create(&temp_docx_path)
            .map_err(|e| format!("创建临时文件失败: {}", e))?;
        file.write_all(file_data)
            .map_err(|e| format!("写入临时文件失败: {}", e))?;
        file.sync_all()
            .map_err(|e| format!("同步文件失败: {}", e))?;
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

    for _ in 0..10 {
        if cached_pdf_path.exists() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    if cached_pdf_path.exists() {
        println!("Word 转换成功，已缓存: {}", cached_pdf_path.display());
        Ok(pdf_path_str)
    } else {
        Err("PDF 文件生成失败".to_string())
    }
}

/// 旧入口：前端把整份 docx 按 JSON 数组送来（保留作回退路径）。
#[tauri::command]
async fn office_convert_docx_to_pdf_bytes(
    file_data: Vec<u8>, file_name: String, file_md5: String, app: tauri::AppHandle
) -> Result<String, String> {
    office_convert_docx_impl(&file_data, &file_name, &file_md5, &app)
}

/// 新入口：Rust 直接按路径读文件，省掉前端 Array.from + JSON IPC 的大数组搬运。
#[tauri::command]
async fn office_convert_docx_to_pdf_path(
    path: String, file_name: String, file_md5: String, app: tauri::AppHandle
) -> Result<String, String> {
    let canonical = allowed_doc_path(&path)?;
    let bytes = std::fs::read(&canonical)
        .map_err(|e| format!("读取文件失败: {}", e))?;
    office_convert_docx_impl(&bytes, &file_name, &file_md5, &app)
}

/// Tauri IPC 命令：将本地 docx 文件路径转换为 PDF
///
/// 自动检测可用 Office 软件，返回缓存目录中的 PDF 路径
#[tauri::command]
async fn office_convert_docx_to_pdf(docx_path: String, app: tauri::AppHandle) -> Result<String, String> {
    use std::fs;

    let detection = office_detect_all();

    let docx = std::path::Path::new(&docx_path);
    let docx_absolute = std::fs::canonicalize(docx)
        .map_err(|e| format!("无法获取文件绝对路径: {}", e))?;

    if !docx_absolute.exists() {
        return Err(format!("文件不存在: {}", docx_absolute.display()));
    }

    println!("转换文件: {}", docx_absolute.display());

    let paths = AppPaths::new(&app)?;
    fs::create_dir_all(&paths.cache_dir).map_err(|e| e.to_string())?;

    let folder_name = format!("document_{}", chrono::Local::now().format("%Y%m%d%H%M%S"));
    let doc_cache_dir = paths.cache_dir.join(&folder_name);
    fs::create_dir_all(&doc_cache_dir).map_err(|e| e.to_string())?;

    let pdf_name = format!("{}.pdf", folder_name);
    let pdf_path = doc_cache_dir.join(&pdf_name);

    if pdf_path.exists() {
        fs::remove_file(&pdf_path).map_err(|e| e.to_string())?;
    }

    let docx_path_str = docx_absolute.to_string_lossy().to_string();
    let pdf_path_str = pdf_path.to_string_lossy().to_string();

    match detection.recommended {
        OfficeSoftware::MicrosoftWord => {
            #[cfg(target_os = "windows")]
            {
                office_convert_word(&docx_path_str, &pdf_path_str)?;
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err("Microsoft Word 不支持当前操作系统".to_string());
            }
        }
        OfficeSoftware::WpsOffice => {
            #[cfg(target_os = "windows")]
            {
                office_convert_wps(&docx_path_str, &pdf_path_str)?;
            }
            #[cfg(not(target_os = "windows"))]
            {
                return Err("WPS Office 不支持当前操作系统".to_string());
            }
        }
        OfficeSoftware::LibreOffice => {
            let output_dir = doc_cache_dir.to_str()
                .ok_or("Invalid cache directory path")?
                .to_string();
            std::process::Command::new("soffice")
                .args(["--headless", "--convert-to", "pdf", "--outdir", &output_dir, &docx_path_str])
                .output()
                .map_err(|e| format!("LibreOffice 转换失败: {}", e))?;
        }
        OfficeSoftware::None => {
            return Err("未检测到可用的 Office 软件，请安装 Microsoft Word、WPS Office 或 LibreOffice".to_string());
        }
    }

    std::thread::sleep(std::time::Duration::from_millis(500));

    if pdf_path.exists() {
        Ok(pdf_path_str)
    } else {
        Err("PDF 文件生成失败".to_string())
    }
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
        filetype_set_icons_windows(app).await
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
#[cfg(target_os = "windows")]
async fn filetype_set_icons_windows(app: tauri::AppHandle) -> Result<(), String> {
    use std::process::Command;
    use winreg::RegKey;
    use winreg::enums::*;
    
    let resource_dir = app.path().resource_dir()
        .map_err(|e| format!("获取资源目录失败: {}", e))?;
    
    let pdf_icon = resource_dir.join("icons").join("pdf.ico").display().to_string();
    let word_icon = resource_dir.join("icons").join("word.ico").display().to_string();
    
    let exe_path = std::env::current_exe()
        .map_err(|e| format!("获取可执行文件路径失败: {}", e))?;
    let exe_path_str = exe_path.display().to_string();
    
    let app_id = "SECTL.ViewPDF";
    
    log::info!("开始设置文件关联");
    log::info!("可执行文件: {}", exe_path_str);
    log::info!("PDF 图标: {}", pdf_icon);
    log::info!("Word 图标: {}", word_icon);
    
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let classes_key = hkcu.create_subkey("Software\\Classes")
        .map_err(|e| format!("创建 Classes 键失败: {}", e))?.0;
    
    /// 在 HKCU\Software\Classes 下创建 ProgID，包含 DefaultIcon 和 shell/open/command
    fn filetype_create_progid(
        classes_key: &RegKey,
        prog_id: &str,
        icon_path: &str,
        exe_path: &str,
        friendly_name: &str,
    ) -> Result<(), String> {
        let (prog_key, _) = classes_key
            .create_subkey(prog_id)
            .map_err(|e| format!("创建 {} 键失败: {}", prog_id, e))?;
        
        prog_key
            .set_value("", &friendly_name)
            .map_err(|e| format!("设置 {} 友好名称失败: {}", prog_id, e))?;
        
        let (icon_key, _) = prog_key
            .create_subkey("DefaultIcon")
            .map_err(|e| format!("创建 {}\\DefaultIcon 键失败: {}", prog_id, e))?;
        icon_key
            .set_value("", &icon_path)
            .map_err(|e| format!("设置 {} 图标失败: {}", prog_id, e))?;
        
        let (command_key, _) = prog_key
            .create_subkey("shell\\open\\command")
            .map_err(|e| format!("创建 {}\\shell\\open\\command 键失败: {}", prog_id, e))?;
        let command = format!("\"{}\" \"%1\"", exe_path);
        command_key
            .set_value("", &command)
            .map_err(|e| format!("设置 {} 命令失败: {}", prog_id, e))?;
        
        log::info!("ProgID {} 设置完成", prog_id);
        Ok(())
    }
    
    filetype_create_progid(&classes_key, &format!("{}.pdf", app_id), &pdf_icon, &exe_path_str, "ViewPDF PDF Document")?;
    filetype_create_progid(&classes_key, &format!("{}.docx", app_id), &word_icon, &exe_path_str, "ViewPDF Word Document")?;
    filetype_create_progid(&classes_key, &format!("{}.doc", app_id), &word_icon, &exe_path_str, "ViewPDF Word 97-2003 Document")?;
    
    /// 在扩展名下注册关联，设置默认值使图标生效
    fn filetype_create_association(classes_key: &RegKey, ext: &str, prog_id: &str) -> Result<(), String> {
        let (ext_key, _) = classes_key
            .create_subkey(ext)
            .map_err(|e| format!("创建 {} 键失败: {}", ext, e))?;
        
        ext_key
            .set_value("", &prog_id)
            .map_err(|e| format!("设置 {} 默认值失败: {}", ext, e))?;
        
        let (openwith_key, _) = ext_key
            .create_subkey("OpenWithProgids")
            .map_err(|e| format!("创建 {}\\OpenWithProgids 键失败: {}", ext, e))?;
        
        openwith_key
            .set_value(prog_id, &"")
            .map_err(|e| format!("关联 {} 到 {} 失败: {}", ext, prog_id, e))?;
        
        log::info!("文件扩展名 {} 已关联到 {}", ext, prog_id);
        Ok(())
    }
    
    filetype_create_association(&classes_key, ".pdf", &format!("{}.pdf", app_id))?;
    filetype_create_association(&classes_key, ".docx", &format!("{}.docx", app_id))?;
    filetype_create_association(&classes_key, ".doc", &format!("{}.doc", app_id))?;
    
    /// 通过 UserChoice 设置扩展名的默认打开程序（可能需要管理员权限）
    fn filetype_update_default(hkcu: &RegKey, ext: &str, prog_id: &str) -> Result<(), String> {
        let user_choice_path = format!(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{}\\UserChoice",
            ext
        );
        
        let result = hkcu.create_subkey(&user_choice_path);
        
        match result {
            Ok((user_choice_key, _)) => {
                match user_choice_key.set_value("ProgId", &prog_id) {
                    Ok(_) => {
                        log::info!("成功设置 {} 为 {} 的默认程序", prog_id, ext);
                        Ok(())
                    }
                    Err(e) => {
                        log::warn!("设置 UserChoice 失败（可能需要管理员权限）: {}", e);
                        Err(format!("设置默认程序失败，请手动在系统设置中设置: {}", e))
                    }
                }
            }
            Err(e) => {
                log::warn!("创建 UserChoice 键失败: {}", e);
                Err(format!("无法设置默认程序，请手动在系统设置中设置: {}", e))
            }
        }
    }
    
    let mut errors = Vec::new();
    
    if let Err(e) = filetype_update_default(&hkcu, ".pdf", &format!("{}.pdf", app_id)) {
        errors.push(e);
    }
    
    if let Err(e) = filetype_update_default(&hkcu, ".docx", &format!("{}.docx", app_id)) {
        errors.push(e);
    }
    
    if let Err(e) = filetype_update_default(&hkcu, ".doc", &format!("{}.doc", app_id)) {
        errors.push(e);
    }
    
    let ps_script = r#"
        $code = @'
        [DllImport("shell32.dll")]
        public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
'@
        Add-Type -MemberDefinition $code -Name Shell -Namespace WinAPI
        [WinAPI.Shell]::SHChangeNotify(0x8000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)
        Write-Host "图标缓存已刷新"
    "#;
    
    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("刷新图标缓存失败: {}", e))?;
    
    if !output.status.success() {
        log::warn!("刷新图标缓存失败");
    }
    
    if errors.is_empty() {
        log::info!("文件关联设置完成，已设置为默认程序");
        Ok(())
    } else {
        let error_msg = errors.join("\n");
        log::warn!("部分设置失败:\n{}", error_msg);
        Err(error_msg)
    }
}



/// 应用入口函数
///
use simplelog::LevelFilter;
/// 本地时间戳文件日志器：simplelog 0.12 内部固定使用 UTC 且无本地时区配置，
/// 用 chrono::Local 自绘时间戳，保证日志行时间与系统时间一致
struct LocalTimeFileLogger {
    file: std::sync::Mutex<std::fs::File>,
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
                file: std::sync::Mutex::new(file),
                max_level: LevelFilter::Info,
            }),
        ];
        #[cfg(not(debug_assertions))]
        let loggers: Vec<Box<dyn simplelog::SharedLogger>> = vec![
            Box::new(LocalTimeFileLogger {
                file: std::sync::Mutex::new(file),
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
            
            let config_dir = match app.path().app_config_dir() {
                Ok(d) => d,
                Err(e) => {
                    log::error!("启动失败: 无法获取配置目录: {}", e);
                    return Err(format!("无法获取配置目录: {}", e).into());
                }
            };
            let config_path = config_dir.join("config.json");
            let window_state_path = config_dir.join("window-state.json");
            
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
                    match cache_validate_auto_clear(app_handle.clone()) {
                        Ok(true) => log::info!("启动清理：已按间隔执行缓存自动清理"),
                        Ok(false) => {}
                        Err(e) => log::warn!("启动清理：缓存自动清理失败: {}", e),
                    }
                    match word_cache_validate_auto_clear(app_handle.clone()) {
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
            // 退出前记住窗口几何：最大化/全屏/最后尺寸位置。
            // 只在主窗口上记录，OOBE 等临时窗口不参与。
            if window.label() == "main"
                && matches!(event,
                    tauri::WindowEvent::CloseRequested { .. } | tauri::WindowEvent::Destroyed)
            {
                if let Ok(config_dir) = window.app_handle().path().app_config_dir() {
                    if let Some(w) = window.app_handle().get_webview_window("main") {
                        window_state_save(&config_dir.join("window-state.json"), &w);
                    }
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
            dir_fetch_theme,
            theme_list_user,
            theme_delete,
            theme_import_vst,
            window_toggle_maximize,
            app_fetch_version,
            app_fetch_platform,
            app_fetch_build_info,
            update_http_get,
            update_download_file,
            update_download_cancel,
            update_install_release,
            updater_prepare,
            updater_install_and_restart,
            update_check_legacy_install,
            update_list_legacy_installs,
            legacy_cleanup_run,
            settings_fetch_all,
            settings_save_all,
            settings_delete_all,
            app_restart_process,
            filetype_validate_pdf_default,
            filetype_validate_word_default,
            theme_get_preview,
            oobe_submit_complete,
            oobe_check_active,
            main_signal_loaded,
            main_check_loaded,
            app_take_startup_file,
            app_submit_exit,
            app_confirm_close,
            app_close_dialog_mode,
            file_fetch_stat,
            file_read_with_hash,
            file_hash_take,
            file_stream_start,
            file_stream_progress,
            file_hash_compute,
            perf_bench_report,
            office_detect_all,
            office_check_runtime,
            office_convert_docx_to_pdf,
            office_convert_docx_to_pdf_bytes,
            office_convert_docx_to_pdf_path,
            filetype_set_icons,
            device_detect_all,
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
