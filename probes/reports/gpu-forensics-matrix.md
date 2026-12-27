# GPU 黑屏/卡死事故取证判别矩阵（2026-12）

配套管线：`src/modules/pdf/reader/diag.js`（快照组装+触发）→ `diag_write_snapshot`
（Rust 落盘 `%APPDATA%/SECTL.viewpdf/diag/`，服务端注入 crashdumps，轮转 50 份）
→ `probes/scripts/diag-analyze.mjs`（快照 × 系统事件日志对齐 + 自动判型）。

## 1. 证据源

| 证据 | 位置 | 说明 |
|---|---|---|
| 取证快照 | `%APPDATA%/SECTL.viewpdf/diag/snapshot-<ms>-<reason>.json` | 触发点见 §2；每份自带 `crashdumps`（Crashpad reports 列举结果） |
| 快照索引 | `%APPDATA%/SECTL.viewpdf/diag/index.log` | 一行一份：时间戳 reason 文件名 |
| 系统显示事件 | 事件日志 System / Display 4107（模式重枚举）、4101（TDR） | `diag-analyze.mjs` 自动拉取对齐 |
| 应用日志 | `%APPDATA%/SECTL.viewpdf/log/viewstage_*.log` | Rust 侧（含 `[diag] 取证快照已落盘`、WebView2 ProcessFailed） |
| 崩溃转储 | `%LOCALAPPDATA%/SECTL.viewpdf/EBWebView/Crashpad/reports/` | 非空 = 进程级崩溃铁证 |

## 2. 快照触发点（reason）

| reason | critical | 含义 |
|---|---|---|
| `gpu-lost` / `gpu-restored` | ✓ | GPU 探针检出掉线/恢复（成对出现 = 一次完整掉线事件，间隔 = 持续时间） |
| `canvas-context-lost` | — | 2D 显示画布 isContextLost（成图判定就地捕获，1.5s 节流） |
| `display-topology-*` | — | 窗口 resize/blur/focus/page-hidden（5s 节流；**快照内 `topology` 环带最近 48 条双时间戳事件**，与系统日志 4107 对齐的关键） |
| `doc-reload-attempt` / `reload-blocked` / `reload-unavailable` | — | F2 熔断状态机：重载发起/被退避挡下/无路径终态 |
| `render-fail-streak` | — | 连败每满 4 次的里程碑 |
| `sweep-soft-takeover` | ✓ | 补扫 strikes=6：多次强制重渲仍不成图（卡死事故现场标志） |

## 3. 判别矩阵

按优先级从上到下匹配；命中即停。`T` = 快照时间，`±10s` = 对齐窗口。

| # | 证据组合 | 判型 | 处置 |
|---|---|---|---|
| D1 | `crashdumps` 非空且时间 ≈ T | GPU/渲染进程**硬崩溃** | 收 dump 报 WebView2/驱动；确认运行时版本 |
| D2 | 4107/4101 在 T±10s，且 reason ∈ {gpu-lost, canvas-context-lost, display-topology-*} | **显示拓扑干扰**（虚拟显示适配器假设成立） | 更新/停用虚拟显示驱动（GameViewer 等）；观察 4107 是否随驱动更新消失 |
| D3 | `gpu.lost=true` 成对（lost→restored），无 dump、无 4107 | 合成表面丢失/驱动重置（无 TDR 事件） | WebView2 启动参数试探（`--disable-gpu-compositing` 仅诊断用）；核显驱动更新 |
| D4 | `gpu.info` 含 SwiftShader/WARP/llvmpipe | **软件渲染**在跑 | 纹理预算讨论全部重写（成本在 CPU）；查 WebView2 GPU 黑名单/驱动 |
| D5 | `memory.used/limit > 0.9` 或 `budgets.pressure_level ≥ 1`，伴随 `breaker.fail_streak ≥ 4` | **内存高压**路径 | F1/F2 已兜底；确认 `host.temp_reclaims` 在涨（回收在工作）；建议关 highMemoryMode（8GB 核显机器） |
| D6 | `host.temp_size` 接近 `temp_max` 且 `temp_reclaims` 持续增长 | 临时画布账本高压（F1 场景） | 正常——回收在自愈；若 `sweep-soft-takeover` 频发再查渲染失败根因 |
| D7 | `breaker.reload_backoff_ms > 4000` 序列（4s→8s→…→120s） | 熔断退避在工作（旧卡死环已被限节奏） | 核对重载是否最终成功（`doc-reload-attempt` 后 streak 归零 = 恢复） |
| D8 | 只有 display-topology 快照、无 gpu/内存异常 | 单纯窗口失焦/拓扑抖动 | 无需处置（基线噪声）；确认黑屏是否复现 |

## 4. 复现协议（真机）

1. **素材**：`probes/results/probe-medium.pdf`（3.6MB / 459 页）或事故文档（273 页+、含图）。
2. **配置**：还原事故组合——`highMemoryMode=true`、缩放 32%、深滚位置。
3. **触发**：程序化快滑 burst（控制台）：
   ```js
   // 每 120ms 翻 8 页，连续 60 轮；期间保持窗口可失焦（模拟拓扑事件）
   (async () => { const m = window.documentReaderManager;
     for (let i = 0; i < 60; i++) {
       m.dr_canvas_y -= 8 * 900; m._dr_update_canvas_position?.();
       m._check_page_visibility?.();
       await new Promise(r => setTimeout(r, 120));
     } })();
   ```
   真实故障形态更依赖「滑动中窗口消失/失焦」——复现时交替 Alt+Tab 或触发显示模式切换。
4. **采集**：复现后运行 `node probes/scripts/diag-analyze.mjs --days 3`，把输出附到事故记录。
5. **判别**：按 §3 顺序匹配，D1–D4 命中任一即可定根因方向。

## 5. 已内置的根治（不依赖取证结论）

- F1 临时画布账本孤儿回收（取消泄漏 → 名额满自动回收 + 独立报错文案）
- F2 熔断限节奏（重载不限次数、4s→120s 指数退避；软接管 30s→300s 封顶；连败里程碑落盘）
- F3 侧边栏预取窗口随页作废（杜绝过期窗口渲染已离开的页）
- P0 GPU 掉线检测/代次自愈/设备自动纹理上限（黑屏画布可检测、可恢复、预算按设备收紧）
- F4-C 设备收紧生效时高内存窗口倍数 3→2（高压组合处置）

取证管线的价值：下次事故**自动留档**，用 diag-analyze 一次对齐定案，不再靠猜。