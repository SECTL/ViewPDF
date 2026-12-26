# 线程隔离必要性探针（2026-12-26）

- 基线：`HEAD=b6e9e87`（`perf(render): 主渲染 worker 合并到主线程，预取 worker 独立保留`），工作区干净。
- 环境：Node v26.13.0、Microsoft Edge `Edg/159.0.4402.78`（headless、独立 `--user-data-dir`、`--do-not-de-elevate`）、默认档位环境（`__extremeLowSpecMode=false`、`__highMemoryMode=false`、`__renderPerfTier=undefined` ⇒ 预取门控允许）。
- 探针（均在 gitignored `dev-tools/`，未入库、未改实现）：
  - `dev-tools/probes/thread-isolation-necessity.mjs`（本地 HTTP Range 服务、Edge/CDP 托管与汇总）
  - `dev-tools/probes/thread-isolation-necessity.page.js`（真实 `pdf.min.mjs`、`PdfRenderLaneManager`、`MaintenanceWorkerHost`）
  - 输入：`dev-tools/tmp/probe-small.pdf`（637,350 B，6 页）、`dev-tools/tmp/probe-medium.pdf`（3,604,761 B，459 页）
  - 原始结果：`dev-tools/tmp/thread-isolation-result-small.json`、`dev-tools/tmp/thread-isolation-result-medium.json`
- 探针对齐真实打开路径：主文档用 `getDocument({ url })`（loopback URL）+ 自适应 `chunkSize`，并挂 `doc._vpPdfUrl` / `doc._vpRangeChunk`；`ensure_document` 后不发任何 `is_prerender` / `render` / `measure` 请求，先观察空闲窗口是否自行创建并打开预取文档。

## 1. 无任何预渲染/测量请求时，预取 Worker 仍创建并打开第二份文档

两个输入、两种场景结果一致：

| 阶段（单文档打开，无 render 请求） | small (637 KB) | medium (3.6 MB) |
|---|---|---|
| 显示车道打开主文档（HTTP 请求 / 其中 Range / 字节） | 11 / 10 / 702,886 B | 57 / 56 / 4,194,585 B |
| 预取车道额外打开（HTTP 请求 / 其中 Range / 字节） | 4 / 3 / 815,948 B | 40 / 39 / 3,997,977 B |
| 预取打开以相对文件的传输量 | ≈ 1.28× 文件 | ≈ 1.11× 文件 |
| 双车道合计 / 单文件 | ≈ 2.38× | ≈ 2.27× |
| `ensure_document` 时宿主已建？ | 否 | 否 |
| `ensure` 后等预取 ready | 108.4 ms（另一轮 94.8 ms） | 190.9 ms（另一轮 168.3 ms） |
| 预取打开时 `render_requests_before_measure` | 0 | 0 |
| 预取 worker `open` 消息 `onDemand` | true | true |
| 预取打开后 Worker 数（页面包装器捕获） | 主 pdf.worker + render-worker = 2 | 同左 |

结论：**“预取 Worker 在无预渲染需求时也会打开第二份文档”成立**。并不是打开瞬间同步创建，而是 `ensure_document` resolve 后经 `requestIdleCallback`（页面空闲时 ≈1–3 ms 内触发，最迟 200 ms 超时）创建 `render-worker.js` 并 `open`；只要档位不是 low / 极低配，即使 `window.__devPrerender === false`，源码路径 `_schedule_prefetch_document` 也只检查内存档位、不检查 `_prerender_switch_allows()`（后者只拦 `_prefetch_wanted()` 的派发）。

额外成本：每个文档打开都在空闲窗口付出一次完整第二份文档解析与网络传输（小文件 +4 请求/0.82 MB，大文件 +40 请求/4.0 MB），以及 1 个预取 worker 线程 + 其内部嵌套的 pdf.js worker 线程（见下）。

## 2. 预取 `render-worker.js` 内又嵌套一个 `pdf.worker.min.mjs`

- 按阶段统计脚本加载（`/stats` HTTP 请求日志，prefetch / display 场景各一次）：
  - `pdf.worker.min.mjs` × **2**（主文档 1 次 + 预取 worker 内 `getDocument({url})` 1 次）
  - `render-worker.js` × **1**
- 时序（medium，prefetch 场景）：`ensure` 后 +3 ms 加载 `render-worker.js`，随后 +35 ms 加载第二个 `pdf.worker.min.mjs`（即 `open` 后由 `render-worker.js` 内 `GlobalWorkerOptions.workerSrc` 触发）；small 同样为 +3 ms / +35 ms。
- CDP `Target.getTargets` 只看到 `ensure` 后 +1 个 worker 目标（总目标 4→5；嵌套 worker 不出现在页面级 target 列表中，所以以 HTTP 脚本加载为证）。
- 结论：**成立**。预取车道一条通道实际占 2 个 JS 线程（`render-worker.js` + 嵌套 pdf.js worker），且在没有预渲染需求的打开后就会常驻，直到关闭文档。关闭后页面包装器记录到主 pdf worker 与 render-worker 均被 `terminate()`，CDP worker 目标回到 baseline（仅 3 个扩展 service worker）。

## 3. `measure` 就绪后优先路由到预取 Worker（实测更慢）

对同一批冷页，每批 4 页并发，交替顺序对比 `mgr.measure()`（就绪时进预取 worker）与 `mgr._display.measure()`（主线程宿主共享主 `pdfDoc`）：

| 输入 / 路线 | 批次数 | 中位耗时 | 范围 | 预取协议 `measure` 发送数 | 主文档 pdf worker 发送数 |
|---|---|---|---|---|---|
| small · 预取路线 | 1 | 4.20 ms | — | 4 | 0 |
| small · 显示路线 | 1 | 1.30 ms | — | 0 | 4 |
| medium · 预取路线（合并两轮） | 6 | 1.90–2.40 ms | 1.10–2.50 ms | 12 | 0 |
| medium · 显示路线（合并两轮） | 6 | 0.60–0.80 ms | 0.50–1.50 ms | 0 | 12 |

- 就绪后 100% 的 `mgr.measure()` 都进入预取 worker（协议 12/12），主线程共享 `pdfDoc` 被绕开。
- **预取路线慢 2.6–3.2×**（medium 2.4 ms vs 0.8 ms；反序轮 1.9 ms vs 0.6 ms），且每页多 2 次跨线程消息（请求+响应）并唤醒后台预取 worker；显示路线直接对主线程已解析 `pdfDoc` 调 `getPage`/`getViewport`，同步 0 协议消息。
- 实际调用点：`render-hosts.js:_stream_remaining_page_dims` 按 8 页一批调 `worker_host.measure()` 回填估算页尺寸；走门面后等于每批 8 次跨线程往返。
- 结论：**该路由是负收益**。预取 lane 就绪后抢走 measure 没有线程隔离收益（measure 只取尺寸，不栅格化），反而让每次尺寸回填变慢数倍。

## 4. `MaintenanceWorkerHost`（JSON 序列化 Worker）：实测主线程成本更高

真实 `MaintenanceWorkerHost` 与主线程直接 `JSON.stringify + JSON.parse`，同进程交替顺序（每档 3–5 轮中位数），medium 与 small 结果几乎一致（下表 medium）：

| 载荷 | 直接 stringify+parse | Worker：`postMessage` 同步段合计 (`post_total_ms`) | Worker：主线程定时器 gap 合计 (`gap_total_ms`) | Worker：主线程可见阻塞 (`post+gap`) | Worker：往返 wall | `post+gap` / 直接 | wall / 直接 |
|---|---|---|---|---|---|---|---|
| 64 KB （69,295 B） | 0.50 ms | 0.80 ms | 1.70 ms | 2.50 ms | 3.10 ms | 5.0× | 6.2× |
| 512 KB （555,980 B） | 3.60 ms | 4.20 ms | 5.70 ms | 9.90 ms | 18.60 ms | 2.75× | 5.2× |
| 2 MB （2,241,600 B） | 14.45 ms | 18.20 ms | 19.50 ms | 37.70 ms | 72.75 ms | 2.6× | 5.0× |
| 8 MB （8,884,591 B） | 59.60 ms | 77.50 ms | 79.60 ms | 157.10 ms | 309.10 ms | 2.6× | 5.2× |
| small 8 MB 对照 | 59.00 ms | 74.10 ms | 77.30 ms | 151.40 ms | 294.50 ms | 2.6× | 5.0× |

- 仅主线程 `postMessage` 的结构化克隆同步段就 **大于** 直接同步 `JSON.stringify + JSON.parse` 的总耗时（每个尺寸都如此），还没算回程反序列化与等待。
- 定时器 gap 从 64 KB 的 ~1 ms 随载荷线性升到 8 MB 的 ~79 ms，不是固定抖动；worker 往返墙钟是直接的 ~5×。
- 代价还包括额外常驻 1 个 `maintenance-worker.js` 线程（`worker_created=true`，探针阶段 86 条消息）。
- 结论：**`MaintenanceWorkerHost` 在当前 JSON 负载下是净负收益**；结构化克隆的双向成本（把对象克隆进 worker、把字符串克隆回来）超过了把 stringify/parse 放线程里的收益，且主线程阻塞更久。

## 逐项判定（仅取证结论，尚未改实现）

1. **预取 Worker 空闲即创建/open：确认存在显性成本**（每文档额外一次全量第二份打开：中等文档 +40 Range/≈4 MB、+2 线程、ready 约 190 ms）。建议下轮改为首次 `is_prerender` 需求才 `_ensure_prefetch_host` + 打开，并让 `devPrerender=false` 真正不建预取文档；需相应调整依赖“预取已就绪”的测试（`dual-*`、`render-lanes` 等）。
2. **预取嵌套 pdf.js worker：见第 1 项合并收益**；若预取延迟到首次预渲染才建，则无预渲染时不再常驻。是否再把 `render-worker.js` 内 `getDocument` 改成 fake worker（去掉嵌套线程）需另行验证 Range/worker 内 fetch 行为，本轮未改。
3. **`measure` 路由预取：明确负收益**（慢 2.6–3.2×、+协议往返）。建议下轮始终优先显示车道（`this._display.measure`），预取仅在显示不可用时兜底。
4. **`MaintenanceWorkerHost`：明确负收益**（主线程 `post` 同步段已大于直接执行，阻塞 2.6–5×，wall 5×，多 1 个线程）。建议下轮移除该 Worker（`_maint_stringify` / `_maint_parse` 直接同步执行，或保留接口但不再创建 worker），并删/改对应测试与 `AGENTS.md`。

## 【已合并】三项负收益最终判定

以下三项经实测数据验证，已确认同等/低于现有直接路径，属**负收益**，不建议保留或已纳入常规路径：

| 项目 | 关键证据 | 决定 |
|---|---|---|
| **A. `measure` 路由到预取 Worker** | medium：预取路线中位 1.9–2.4 ms vs 显示车道 0.6–0.8 ms，慢 **2.6–3.2×**; 12/12 请求全部走预取协议，每页多 2 次跨线程消息；显示路线同步 0 协议消息。 | **保持显示车道为默认**（`mgr._display.measure`），预取仅兜底。 |
| **B. `MaintenanceWorkerHost`（JSON 走 Worker）** | 主线程 `postMessage` 结构化克隆单项已超过直接 `JSON.stringify+parse` 总耗时；主线程阻塞(post+gap)为直接的 **2.6–5×**；wall 约 **5×**，还常驻 1 个 worker 线程。 | **移除 Worker 路径**，JSON 同步执行或保留接口但不创建 worker。 |
| **C. 预取车道无需求时创建/open 第二份文档** | medium：额外 +40 Range/+4.0 MB（≈2.27× 单文件），+2 个 JS 线程；small：+4 Range/+0.82 MB。`_schedule_prefetch_document` 不检查 `window.__devPrerender`，关掉预渲染开关仍会创建。 | **改为首次真正需要预渲染时再懒创建**，受 `devPrerender` 开关约束。 |

## 备注与局限

- 本探针只测线程/传输/序列化成本，不测真实阅读器整页栅格化、渲染队列、帧率；预取打开本身发生在渲染 worker 线程（其 HTTP 传输与解析并发可能仍占用带宽/CPU/内存，探针未测主线程总卡顿）。
- 维护 worker 的 `gap_total_ms` 用 1 ms 定时器测量，包含基础计时器抖动（约 1 ms）；但随载荷线性增长且 `post_total_ms` 单项已超过直接路径，结论不依赖 gap 的绝对值。
- `measure` 对比中显示路线直接调 `mgr._display.measure` 而非经过一层可能含封装的 `mgr.measure` 的路由开销；封装的属性读取开销远小于跨 worker 往返，且 0 协议消息是结构性的。
- 探针只用默认档位（balanced 等效）；未测 low / 极低配分支（该分支本就 `_prefetch_memory_tier_allows() === false`，不会创建预取宿主与文档）。
