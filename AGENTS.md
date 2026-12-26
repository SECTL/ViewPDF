## 【已合并】线程隔离负收益判定（2026-12-26）

基于真实 Edge CDP 探针（small 637KB / 6页、medium 3.6MB / 459页，默认 balanced 档），验证后三项已确认同等或低于现有直接路径，属**负收益**：

| 项目 | 关键证据 | 决定 |
|---|---|---|
| **A. `measure` 路由到预取 Worker** | medium：预取路线中位 1.9–2.4 ms vs 显示车道 0.6–0.8 ms，慢 **2.6–3.2×**; 12/12 请求全部走预取协议，每页多 2 次跨线程消息；显示路线同步 0 协议消息。 | **保持显示车道为默认**（`mgr._display.measure`），预取仅兜底。 |
| **B. `MaintenanceWorkerHost`（JSON 走 Worker）** | 主线程 `postMessage` 结构化克隆单项已超过直接 `JSON.stringify+parse` 总耗时；主线程阻塞(post+gap)为直接的 **2.6–5×**；wall 约 **5×**，还常驻 1 个 worker 线程。 | **移除 Worker 路径**，JSON 同步执行或保留接口但不创建 worker。 |
| **C. 预取车道无需求时创建/open 第二份文档** | medium：额外 +40 Range/+4.0 MB（≈2.27× 单文件），+2 个 JS 线程；small：+4 Range/+0.82 MB。`_schedule_prefetch_document` 不检查 `window.__devPrerender`，关掉预渲染开关仍会创建。 | **改为首次真正需要预渲染时再懒创建**，受 `devPrerender` 开关约束。 |
