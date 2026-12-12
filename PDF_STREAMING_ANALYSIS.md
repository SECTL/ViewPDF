# ViewPDF PDF 流式加载架构深度分析与优化方案

> **文档版本**: v1.3
> **日期**: 2026-12-12
> **范围**: `src/main.js`、`src/modules/pdf/render-worker.js`、`src/modules/pdf/render-worker-host.js`、`src/modules/pdf/document_reader.js`、`src-tauri/src/pdf_stream.rs`、`src-tauri/src/lib.rs`
> **数据来源**: 仓库内代码 + 本次探针实测（`dev-tools/perf/stream-load-probe.js`，192MB/442页扫描件，dev 模式）。
> **v1.2 关键结论**: 「点击/批注/滑动卡顿」的真凶是 **系统字体补全慢路径**（全局开关，每页主线程栅格化），
> 与流式加载无关；**已根治**（worker FontFace 路径，实测交互期 p95 49.9→16.8ms、卡顿帧 10→0）。
> 「双份加载」(2×) 是另一个独立问题，发生在后台 worker，不卡主线程，仍未修。详见 §9。

---

## 1. 架构总览

### 1.1 核心数据流

```
用户打开文档
    │
    ▼
main.js: main_load_pdf_from_path() / main_ensure_folder_doc()
    │
    ├── main_get_pdf_source(filePath) ──▶ Tauri: file_stream_start
    │        │                              (Rust: PdfStreamServer, 每文件一个监听端口)
    │        │                              返回: { url, size }
    │        │
    │        └── 后台并行: file_hash_compute() (MD5 流式计算, 只回 32 字符)
    │
    │   ── URL 路径优先（阶段 B）──
    │        ▼
    │   pdfjsLib.getDocument({
    │       url, disableStream: true, disableAutoFetch: false,
    │       rangeChunkSize: pdfjs_range_chunk(size), ...assets })
    │        │
    │        ├── 首屏: xref + 首页 → 首帧渲染
    │        ├── 首屏后: ChunkedStreamManager 持续请求 nextEmptyChunk
    │        │             → 全量加载整份文档进内存
    │        └── 所有 Range 请求经 loopback HTTP → Rust PdfStreamServer
    │
    │   ── 字节回退路径 ──
    │        ▼
    │   main_load_pdf_bytes() ──▶ Tauri: file_read_with_hash (binary IPC)
    │        ▼
    │   pdfjsLib.getDocument({ data: bytes.slice(), ... })
    │
    ▼
main_attach_pdf_source(pdfDoc, source)
    ├── URL:  pdfDoc._vpPdfUrl / pdfDoc._vpRangeChunk (non-enumerable)
    └── 字节: pdfDoc._vpSourceBytes → 渲染 Worker transfer（零拷贝）
    │
    ▼
document_reader.js: DocumentReaderManager.open()
    ├── _ensure_render_host()（open() 开头 fire-and-forget 踢起）
    ├── render_host.ensure_document(pdfDoc)
    │        ├── URL:  worker.postMessage({type:'open', url, chunkSize})
    │        └── 字节: worker.postMessage({type:'open', data}, [buffer])
    ▼
渲染 Worker (render-worker.js)
    ├── pdfjsLib.getDocument({...BASE_OPTIONS, url/data,
    │       disableStream:true, disableAutoFetch:false, rangeChunkSize,
    │       useWorkerFetch:true, CanvasFactory/FilterFactory 无 DOM 实现})
    ├── 解析完全在 Worker 线程
    └── render/page: OffscreenCanvas → transferToImageBitmap()
            → postMessage({bitmap}, [bitmap])（零拷贝回主线程）
    ▼
主线程: _pdf_commit_render_result()
    ├── 位图缓存 (_page_bitmap_cache, 字节预算 LRU)
    ├── 显示画布池 (_display_canvas_pool, 避免 width/height 重分配)
    └── 手势期暂停 / 48ms 提交节流 / 运动期降密度 / 虚拟化卸载
```

### 1.2 关键设计决策（现状）

| 决策点 | 选择 | 理由 |
|---|---|---|
| URL vs 字节 | 优先 loopback HTTP URL | 192MB 整份经 IPC 实测 5.1s，是首屏最大单项 |
| 全量加载 | `disableStream:true` + `disableAutoFetch:false` | 首屏只取 xref+首页；其余后台拉完（产品硬性要求） |
| Range 分片 | `pdfjs_range_chunk(size)` 自适应 | 默认 64KB 对 138MB 要 ~2100 次请求；自适应后 ~65 次 |
| 渲染线程 | 独立 Worker + OffscreenCanvas | 栅格化离开主线程，主线程只做换帧 |
| 字节传递 | `_vpSourceBytes` + transfer | 零拷贝，省两次全量拷贝（45MB 约 90MB 临时分配） |
| 进度反馈 | `file_stream_progress`（sent/total） | Rust 侧计数器是「真实推送量」的唯一真值 |
| 缓存键 | 打开时锁定（md5 → path hash → index_N） | 后台 md5 迟到不漂移，避免批注缓存串档 |

---

## 2. 现存性能问题深度剖析

### 2.1 持续卡顿相关

#### 2.1.1 每个 Range 请求都新建 TCP 连接（核心瓶颈）

**证据**: `src-tauri/src/pdf_stream.rs` 的响应头硬编码 `Connection: close`：

```rust
"HTTP/1.1 {}\r\nContent-Type: application/pdf\r\nAccept-Ranges: bytes\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Accept-Ranges, Content-Range, Content-Length\r\nConnection: close\r\n"
```

且 accept 循环对每个连接 `thread::spawn` 新线程：

```rust
Ok((stream, _)) => {
    let _ = stream.set_nonblocking(false);   // 必须：拿回背压
    let f = file.clone();
    ...
    thread::spawn(move || { let _ = handle_client(stream, &f, &t, sz, &counter); });
}
```

**影响**（按 138MB ≈ 65 个 Range 请求估算）:
- 每次请求：TCP 三次握手 + Rust 线程创建 + `File::open/seek` + 线程销毁 + 四次挥手
- 单次开销约 1–3ms（估算，待实测）→ 总计约 100–200ms
- 大量 TIME_WAIT 端口占用；并发多标签时更明显

**为什么不是带宽问题**: 字节量不变，多出来的是「连接与线程」的固定成本——这正是历史上把 64KB 分片调大要治的那个病，只是分片调大后剩下的同类成本。

#### 2.1.2 缓冲区固定 256KB（栈上）

```rust
let mut buf = [0u8; 256 * 1024];
while left > 0 {
    let n = file.read(&mut buf[..want])?;   // 用户态读
    stream.write_all(&buf[..n])?;           // 用户态写
    sent.fetch_add(n as u64, Ordering::Relaxed);
}
```

**影响**: 每 256KB 一次 `read` + `write_all` 系统调用；单次 Range 最大 4MB 时分 16 次。读文件到内核缓冲、再拷到 socket 缓冲，全程两次拷贝。

#### 2.1.3 每个文件一个监听端口，无全局连接复用

`lib.rs` 的 `PDF_STREAM: HashMap<PathBuf, PdfStreamServer>` 按路径登记，每个 `PdfStreamServer` 各自 `TcpListener::bind("127.0.0.1:0")` 拿随机端口：

```rust
if let Some(existing) = guard.get(&canonical) {
    return Ok(PdfStreamInfo { url: existing.url().to_string(), size: existing.total });
}
```

**影响**: 同一文档的主线程 pdf.js 和渲染 Worker pdf.js（两个独立 pdfDoc）各自 Range 请求，无法共享连接；多标签时端口数与线程数线性增长。

#### 2.1.4 主线程侧的卡顿治理（现状记录，避免重复优化）

这些已经是既有机制，排查时不要重复实现：
- 手势期渲染暂停（120ms 静默窗口）+ 恢复补扫（`_dr_mark_render_gesture` / `_dr_on_render_resume`）
- 48ms 全局提交节流，活动页真实渲染直通（`_pdf_commit_render_result`）
- 运动期降密度（`_DR_MOTION_DPR_MAX = 0.75`）+ 420ms 后升清
- 位图 DPR 阶梯量化（`PDF_DPR_LADDER`），档内缩放走 CSS transform
- 显示画布池 + 占位零重分配（`_ph_stretch`）
- 增量回收工作队列（rIC 分批，单批 ≤3 页）
- 连续移动挂载门控（`MOUNT_IDLE_AFTER_MS = 100`）

### 2.2 渲染异常相关

#### 2.2.1 部分页面倒置（/Rotate 被覆盖）

**根因**: pdf.js `getViewport({rotation})` 是「显式传值即覆盖」——只传用户旋转（默认 0）会把页面自带的 `/Rotate` 冲掉。

**真机证据**（代码注释记录）: 194 页语料 155 页 `/Rotate 180` + 61 页 `/Rotate 0`，用户看到「部分页面倒、部分正常」。

**现状**: 全部路径已修正为「页面 /Rotate + 用户旋转」：
- 主线程渲染：`document_reader.js` L4387–4394（`_page_view_rot`）
- 渲染 Worker：`render-worker.js` L182–192
- 缩略图：`document_reader.js` L8818–8828

**教训**: 新增任何 `getViewport` 调用点都必须走 `_page_view_rot()`，不要自己拼 rotation。

#### 2.2.2 扫描页白屏（WASM/资源缺失）

**现象**: 整页空白、无可见报错。pdf.js 缺 JBIG2/JPEG2000 解码器时会 `ignoring XObject: Jbig2Error` 并跳过图像。

**资源位置**: `src/modules/pdf/` 下 `wasm/`、`cmaps/`、`standard_fonts/`、`iccs/`、`image_decoders/`。

**守卫**:
- `tests/pdfjs-wasm-assets.mjs`: 校验清单 SHA-256、逐个编译 `.wasm`、四处 `getDocument` 全部传资源 URL、CSP 含 `'wasm-unsafe-eval'`
- `tests/pdfjs-assets-mutation.mjs`: 证明每条守卫能变红

**升级 pdf.js 时的硬性要求**: 主包与 parsing worker 必须成对替换（API version 握手），且五个资源目录整体替换 + 重新生成清单。

#### 2.2.3 Range 不可满足必须回 416（不能拿 200 冒充）

**真机 bug（已修）**: 有 Range 头但满足不了时曾回整份 200 → pdf.js 的 range reader 只对 206 解析 `Content-Range`，于是把整个 body 当成「请求的那一段」记账，之后每次读取平移 S 字节 → xref/对象错位 → 「部分 PDF 打开后文档是倒的」。

**现状**: `pdf_stream.rs` 对畸形/越界/多段 Range 回 416 + `Content-Range: bytes */size`；「没有 Range 头」才回整份 200（pdf.js 靠 `Content-Length` 定位 xref）。

**测试**: `survives_malformed_ranges_and_concurrent_burst`（64 并发 + 5 种畸形 Range + 后续可用性）。

#### 2.2.4 非阻塞 socket 继承导致 body 截断（已修）

**真机 bug**: Windows 上 accept 出的子 socket 继承 listener 的非阻塞标志 → 写出缓冲满后 `WouldBlock` → 提前 return → body 截断 → Chromium `ERR_CONTENT_LENGTH_MISMATCH`。小文件被缓冲吸收而侥幸通过，192MB 必现。

**修复**: accept 后显式 `stream.set_nonblocking(false)`。

**回归测试**: `accepted_socket_is_blocking_slow_reader_gets_full_body`——先请求再故意不读 1.5s 制造背压。注意：这条测试里的 sleep 不是「慢读」，而是触发背压的必要条件，删掉它测试会重新变绿。

#### 2.2.5 渲染取消刷屏（已修）

翻页/滚动/force/卸载/关文档都会 cancel 在途 RenderTask，pdf.js 内部会把 `RenderingCancelledException` 曝到 window。`init.js` 的 `unhandledrejection` 兜底**只兜这一种**（执行型守卫在 `native-file-io.mjs` 里，把 handler 切出来对合成事件跑）。

### 2.3 内存/显存相关

#### 2.3.1 档位参数与实际占用

`RENDER_PERF_TIERS`（`document_reader.js` L175）三档：

| 参数 | low | balanced | high |
|---|---|---|---|
| raster_max_dev_w | 1024 | 2048 | 2560 |
| motion_dpr_max | 0.5 | 0.75 | 0.75 |
| bitmap_cache_bytes | 32MB | 96MB | 128MB |
| bitmap_cache_entries | 4 | 8 | 10 |
| prerender_urgent_span | 10 | 16 | 22 |
| render_max | 1 | 2 | 2 |
| canvas_pool_max | 1 | 2 | 3 |

**注释里记录的真机数据**（Intel UHD 核显、1920 窗口、DPR2）: 单页 19.2MB × ±5 窗口 11 页 ≈ 211MB 常驻纹理，而 balanced 的位图缓存预算是 96MB。**常驻纹理 ≠ 位图缓存**：前者是显示画布/合成层，后者只是卸载后回贴的缓存。排查显存问题时要分清这两个池子。

#### 2.3.2 canvas backing store 重分配 ≈ 200ms 帧饿

**证据**（注释中记录的真机数据）: canvas `width/height` 赋值本身触发合成器层纹理重建，与上传体积无关（1.1MB 占位与 19.8MB 全幅同为约 200ms）。

**既有缓解**:
- 显示画布池预分配同尺寸画布（`_acquire_display_canvas`）
- 占位拉伸绘制，不重分配（`_ph_stretch`）
- 同尺寸提交不重赋 width/height
- 翻页目标页豁免运动期降密度（避免「先 0.75x 再 force 升清」的两次重分配）

**剩余风险**: 预渲染页按低 DPR 栅格化后进入视口升清，仍是一次重分配 + 一次新栅格化。

#### 2.3.3 预渲染队列深度

**已修**: 曾写死 `slice(0, 5)`，现在：

```javascript
const queue_max = Math.max(5, this._prerender_urgent_span || 8);
this._prerender_queue = sorted.slice(0, queue_max);
```

上限仍由渲染线程宿主的 `_prerender_queue_max`（6）兜底。守卫在 `native-file-io.mjs`（三档深度必须 > 5）。

### 2.4 首屏加载延迟相关

#### 2.4.1 面板几何等待

**已修**: `_wait_panel_settled` 从「transitionend + 400ms 地板」改为「连续两帧 clientWidth 相同」（约 1 帧），900ms 仅作极端兜底。面板只动画 transform，不改变布局宽度。

#### 2.4.2 渲染 Worker 启动与解析重叠

**已修**: `open()` 开头 fire-and-forget 踢起 `_ensure_render_host()` + `ensure_document()`，worker 解析与主线程 DOM 构建并行。守卫：`tests/open-perf-wiring.mjs`。

#### 2.4.3 字体/GPU 探针保留在首屏前（有意为之）

系统字体兜底探测与 GPU 探针决定渲染路径与 DPR，推迟会产出豆腐字或错误分辨率。不要以「首屏更快」为名把它们挪后。

---

## 3. 解决方案与优化路线图

> **实施状态（2026-12-12）**：
> - ✅ 已实施：HTTP Keep-Alive（单连接多请求）、1MB 堆缓冲、Windows `TransmitFile` 零拷贝（失败回退缓冲复制）、全局单监听端口 + token 路由、显示画布池/瓦片像素预算接入性能档位、**主线程按需加载（方案①，sent 2×→1.06×）**。
> - ⏸ 暂缓并说明理由：Range 预读/合并、Worker 文档句柄 LRU、页级分块渲染（见 §3.3）。
> - 验证：`cargo test --lib pdf_stream::tests` 9 项全过（含 Keep-Alive、单端口多文件、12MB 背压、零拷贝路径）；`native-file-io-mutation` 51/51；`perf-tier-mutation` 68/68。

### 3.1 Phase 1：已实施（高收益、低风险）

#### 3.1.1 HTTP Keep-Alive + 单连接多请求 ✅

**改法（`src-tauri/src/pdf_stream.rs`）**:
- 响应头 `Connection: keep-alive` + `Keep-Alive: timeout=30, max=200`；`Connection: close` 只在客户端要求或 4xx/5xx 时发。
- `handle_client` 循环读请求，同一连接连续服务（`want_keep_alive()` 判定：HTTP/1.1 默认复用，HTTP/1.0 需显式 keep-alive）。
- 空闲连接靠 30s 读超时回收；单连接最多 200 请求。

**实测效果**: 同一连接上连续两个 Range 请求均正确服务（`keep_alive_serves_two_requests_on_one_connection`）。

#### 3.1.2 流式读取缓冲区 256KB → 1MB（堆分配） ✅

`READ_BUF_BYTES = 1MB`，`vec![0u8; READ_BUF_BYTES]` 每连接分配一次。

#### 3.1.3 Windows 零拷贝发送 ✅（其他平台保留缓冲复制）

`TransmitFile` 按 8MB 分块从文件句柄直发 socket；失败自动回退 `copy_buffered`。
两条路径都累加 `sent` 计数器（进度条真值）。依赖阻塞 socket 的背压语义，
`accepted_socket_is_blocking_slow_reader_gets_full_body`（12MB 背压）验证不截断。

#### 3.1.4 单端口全局流服务 ✅

一个进程级监听器（`ensure_listener`，`OnceLock<u16>`），URL 里的 token 路由到
`FileEntry{path,size,sent}`。`PdfStreamServer` 只是登记句柄，Drop 时摘除路由项；
`PDF_STREAM`（lib.rs）仍按路径持有句柄。端口/线程数与文档数解耦
（`one_listener_routes_multiple_files_by_token` 验证）。

### 3.2 Phase 2：已实施

1. **位图缓存按字节预算驱逐**：核查结论——`_bitmap_cache_put/evict` 已按
   `width*height*4` 统计并双上限（字节 + 条目）LRU，此项无需修改。
2. **显示画布池 / 瓦片像素预算接入档位** ✅：新增 `display_canvas_pool_bytes`、
   `display_canvas_pool_count`、`canvas_budget_bytes` 三个档位参数（low ≤ balanced ≤ high），
   `apply_perf_tier` 写入并在降档时立即裁剪池子（守卫：`perf-tier-apply.mjs`）。
3. **预渲染队列深度**：此前已修（取自 `prerender_urgent_span`），本次复核守卫在 `native-file-io.mjs`。

### 3.3 Phase 3：暂缓（附理由）

1. **Range 预读/合并**：Keep-Alive + 1MB 缓冲 + 零拷贝之后，pdf.js 的顺序 chunk
   请求已完全命中 OS 页缓存（刚读过的文件数据本就在内存），服务端再做一层预读
   只是复制页缓存。合并相邻 Range 也不成立：每个请求必须得到各自的响应体。
   若将来真机显示磁盘成为瓶颈，再考虑。
2. **渲染 Worker 文档句柄 LRU**：Worker 里的 pdfjs 文档在「全量加载」后持有整份
   文件字节与解析结构。按 LRU 常驻 2–3 份 = 2–3 倍文件大小的常驻内存（192MB 文档
   就是数百 MB），换来的只是切标签时省一次解析。对 PDF 阅读器是坏交易；且与
   `main_close_tab` 清密码缓存的语义冲突。除非实测切标签等待明显，否则不做。
3. **页级分块渲染**：架构级改动（瓦片网格 + 脏区 + 纹理预算），需要独立设计与
   真机验证，不属于「修复」范围；先以本文档的 Phase 1/2 成果稳定吞吐后再立项。

---

## 4. 测试守卫矩阵（改流式相关代码前必读）

| 测试文件 | 守卫目标 | 类型 |
|---|---|---|
| `tests/pdf-stream-stress.mjs` | Rust 流服务并发/畸形 Range/背压/进度计数 | 执行型（cargo test） |
| `tests/native-file-io.mjs` | 原生读取/哈希/流服务接线/分片自适应/资源参数/全量加载口径 | 静态 + 执行 |
| `tests/pdf-open-source-lifetime.mjs` | source 置 null 后 folder 仍拿到 size；LRU 重载复用 URL 时带 chunkSize | 执行型 |
| `tests/worker-source-bytes.mjs` | Worker transfer 零拷贝 / getData 回退 / 属性清空时序 | 执行型 |
| `tests/pdfjs-wasm-assets.mjs` | 四处 getDocument 全传资源 / WASM 可编译 / CSP / 清单哈希 | 静态 + 执行 |
| `tests/pdfjs-assets-mutation.mjs` | 资源参数缺失/错误时必红 | 变异测试 |
| `tests/dpr-harness.mjs` | DPR 单一事实来源 / 渲染不变量 | 执行型（vm sandbox） |
| `tests/perf-tier-apply.mjs` | 档位 13 参数全落地 / 无线程残留 | 执行型 |
| `tests/mount-gate.mjs` | 连续移动挂载门控 / 泵旁路 / 尾部豁免 | 执行型 |
| `tests/open-perf-wiring.mjs` | worker 预启动与面板等待 | 执行型 |

**统一入口**: `node tests/run-all.mjs --skip-slow`（CI 口径）。

---

## 5. 关键代码定位速查表

| 功能模块 | 文件 | 关键函数 |
|---|---|---|
| Loopback HTTP 服务 | `src-tauri/src/pdf_stream.rs` | `PdfStreamServer::start`、`handle_client`、`parse_range` |
| 流服务命令 | `src-tauri/src/lib.rs` | `file_stream_start`、`file_stream_progress`、`file_stream_stop`、`file_hash_compute` |
| PDF 来源获取 | `src/main.js` | `main_get_pdf_source`、`main_attach_pdf_source`、`main_attach_worker_source`、`pdfjs_range_chunk` |
| 渲染 Worker | `src/modules/pdf/render-worker.js` | `BASE_OPTIONS`、`onmessage 'open'/'render'/'measure'/'cancel'/'close'` |
| Worker 宿主 | `src/modules/pdf/render-worker-host.js` | `ensure_document`、`_open_doc`、`render`、`_drain`、`cancel_thumb` |
| 页面渲染调度 | `src/modules/pdf/document_reader.js` | `_render_pdf_page_direct`、`_pdf_desired_render_params`、`_pdf_commit_render_result` |
| 可见性/预渲染 | `src/modules/pdf/document_reader.js` | `_check_page_visibility`、`_schedule_prerender`、`_dr_mark_render_gesture` |
| 位图/画布缓存 | `src/modules/pdf/document_reader.js` | `_bitmap_cache_*`、`_acquire_display_canvas`、`_release_display_canvas` |
| 性能档位 | `src/modules/pdf/document_reader.js` | `RENDER_PERF_TIERS`、`apply_perf_tier` |
| 全量加载进度 | `src/modules/pdf/document_reader.js` | `_start_full_load_progress`、`_stop_full_load_progress` |

---

## 6. 性能基线（只列仓库内已有真机记录，其余待实测）

| 指标 | 记录值 | 来源 |
|---|---|---|
| 192MB 整份经 IPC | 5.1s（占 8s 首屏的 66%） | AGENTS.md / pdf_stream.rs 头注释 |
| Rust 读 + MD5（192MB） | 1.75s | AGENTS.md |
| 渲染 worker 就绪 | 46ms | AGENTS.md（S1） |
| 138MB 分片请求数 | ~65 次（默认 64KB 时 ~2100 次） | AGENTS.md |
| 单页栅格化（渲染线程） | 570–1240ms（raster 3072 时） | document_reader.js 注释 |
| canvas 重分配帧饿 | ~200ms | document_reader.js 注释 |
| 45MB JS MD5 vs Rust MD5 | ~1.2s vs ~0.34s | AGENTS.md |

优化实施前后建议用 `dev-tools/perf/app-open-bench.js`（本地工具，不入库）跑同一份文档对比。

---

## 7. 实施记录

**本轮已完成（2026-12-12）**
1. ✅ Keep-Alive + 单连接多请求（`pdf_stream.rs`）
2. ✅ 缓冲区 1MB（`pdf_stream.rs`）
3. ✅ Windows TransmitFile 零拷贝 + 回退
4. ✅ 全局单监听端口 + token 路由
5. ✅ 显示画布池 / 瓦片像素预算接入档位（`document_reader.js` + `perf-tier-apply.mjs`）
6. ✅ 方案①：主线程按需加载，worker 独家全量（实测 sent 2×→1.06×）

**暂缓（理由见 §3.3）**
7. Range 预读/合并
8. 渲染 Worker 文档句柄 LRU
9. 页级分块渲染

**真机验证建议**: 用 `dev-tools/perf/app-open-bench.js` 对同一份 138MB 文档跑优化前后对比，重点看首屏时间、全量加载完成时间、TIME_WAIT 连接数（`netstat -ano | findstr <端口>`）。

---

## 9. 探针实测：卡顿真凶定位（2026-12-12，v1.1 新增）

用 `dev-tools/perf/stream-load-probe.js`（`VP_STREAM_PROBE=1`，dev 模式）对 192MB / 442 页扫描件
实测，分「加载期 / 静止期 / 翻页交互期」三段采样帧间隔 + 长任务 + 渲染路径。

### 9.1 实测数据

| 指标 | 加载期 | 静止期 | 翻页交互期 |
|---|---|---|---|
| 帧间隔 p50 | 16.7 | 16.7 | 16.7 |
| 帧间隔 p95 | 16.8 | 16.8 | **49.9** |
| 帧间隔 max | 66.4 | 18.6 | **83.6** |
| >50ms 帧数 | 1 | 0 | **10** |

- 主线程 `getDocument` 1 次 + 渲染 worker `open` 1 次 → `file_stream_progress_raw` 的
  `sent/total = 402950374/201475187 = 2×`（**双份加载坐实**）
- 系统字体补全开关：**已开启**；首帧渲染路径：**main**；回退原因：**`system-font-fallback-opted-in ×20`**
- 长任务 13 次，全部集中在交互期（52–84ms）
- 后台尺寸回填 `_resize_page_layout` 38 次累计仅 66ms → **不是瓶颈**（早先假设已证伪）

### 9.2 因果链

1. **"点击/批注/滑动都卡"的真凶 = 系统字体补全慢路径**（与流式加载无关）。
   该开关是全局持久化的（`config.json.systemFontFallback`），一旦为某文档启用，
   影响所有后续文档。`document_reader.js:4311` 的 `if (!window.__systemFontFallback)`
   分支被跳过 → **每页都在主线程栅格化**，交互触发重渲染时主线程被 pdf.js 占住 → 掉帧到 50–83ms。
   这解释了"开发机测不到"（未启用过该开关）与"大文档更卡"（页数越多主线程栅格化越频繁）。
2. **用户怀疑的"纯文字直排"方向部分正确**：文字类 PDF 最容易触发字体检测，
   用户一旦点"启用补全"，开关全局生效，从此所有文档都走慢路径。真凶是**这个 opt-in 特性的实现/默认值**，不是文字本身。
3. **双份加载（2×）是另一个独立问题**：发生在两个后台 worker，静止期主线程 60fps，
   不直接造成交互卡顿。它值得修（省一个 worker 的解析/内存/重复传输），但优先级应在真凶之后。

### 9.3 修复（已完成，2026-12-12）

**真凶已根治**：把系统字体补全渲染从主线程搬回 worker。
- 实测确认 worker 有 `FontFace` 构造器 + `FontFaceSet`，`new FontFace().load()` 成功，
  OffscreenCanvas 用系统字体名渲染正常（探针：`dev-tools/fontface-worker-probe.js`）。
- pdf.js 的 `FontLoader` 只依赖 `document.fonts` + 少量 style 注入兜底 → 造 `_fontDocumentShim`
  给 worker 里的 pdf.js，走完整 FontFace 路径（`disableFontFace:false` + `useSystemFonts:true`）。
- 开关经 `pdfDoc._vpUseSystemFonts` 随 open 消息传给 worker；`document_reader.js` 删掉
  `if (!window.__systemFontFallback)` 门控，不再把渲染赶回主线程。
- **修复后实测**：交互期 p95=16.8ms（原 49.9ms）、>50ms 卡顿帧 0（原 10）、长任务 0（原 13）、
  回退原因"无"，截图确认数学符号/特殊字渲染正确。
- 全量测试 `run-all --skip-slow`：PASS 132 / FAIL 0。

**双份加载（2×）已修（方案①，2026-12-12）**：
- 主线程三处 `getDocument` + 密码重试改为 `disableAutoFetch:true`（按需取 xref/元数据/首页/大纲/文字层），
  渲染 worker 保持 `disableAutoFetch:false` 独家全量加载。
- 主线程的按需 Range 命中 OS page cache（worker 已把整份读过），不会"翻页才拉"。
- **实测**：`sent/total` 从 **2×**（402950374）降到 **1.06×**（214067434，多出部分是主线程按需字节），
  全量加载仍 4.3s，首屏正常。守卫：`native-file-io.mjs`（主线程×3 true / 密码重试 true / worker×1 false）
  + `large-doc-harness.mjs` + 各自变异自检。

### 9.4 探针工具（均在 gitignored 的 dev-tools/perf/）

- `stream-load-probe.js`：探针本体（三阶段采样 + 渲染路径诊断）
- `analyze-stream.mjs`：结果判读
- `run-stream-probe.ps1`：一键跑分（`-Flips` 控制翻页数）
- `lib.rs`：`VP_STREAM_PROBE=1` 注入分支 + `file_stream_progress_raw`（未钳制 sent，仅探针开关下返回）

> ⚠️ 探针盲点记录：`file_stream_progress` 会把 `sent` 钳到 `total`（lib.rs:199），读它永远只见 1×，
> 必须用 `file_stream_progress_raw` 才能看到真实的 2×。UI 进度条正是靠这个钳制才不显示 >100%。

> **维护者注**: 本文档基于 2026-12-12 代码库状态编写。任何流式相关改动前先跑 `node tests/run-all.mjs --skip-slow` 建立绿线基线；改动 `pdf_stream.rs` 后必须单独跑 `node tests/pdf-stream-stress.mjs`（编译 Rust）。
