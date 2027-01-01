# 更新日志

## v0.7.5 Beta2

### 更新检查
- 修复**预发布通道无法检查更新**：服务端预发布 tag 形如 `v0.7.5beta1`（无 `-` 分隔符），旧解析器返回 null，版本比较恒为 0，永远显示「已是最新」。现兼容 `X.Y.ZbetaN`，并归一化预发布标识（大小写不敏感、`bata`→`beta`），`v0.7.5-Bata1` 与 `v0.7.5beta1` 视为同一版本，beta 构建不再被提示重装自己；标准 semver 的 `beta.10 > beta.2` 语义保持不变。
- Rust 侧 `version_has_prerelease` 同步识别无 `-` 的写法，避免把 beta 误判成正式版。

### 阅读器 · 缩放白屏
- 修复**缩放时页面与笔迹白屏、随后恢复**：捏合期间可见性扫描整段被跳过，滑入视口的页在整段手势里既不挂载也不发起占位，松手 150ms 后才补扫。现在缩放中以约 33ms 限频做 visible-only 补扫（只处理进入视口的页），离场页画布延到缩放结束统一留档/回收。
- 自愈残留的占位完成标志，避免同一手势内占位被永久跳过。

### 阅读器 · 性能
- 提交换帧改为从显示画布池取精确尺寸画布整块交换，非可见页延到 idle；重复提交消除（4 个唯一任务由 6 次提交降为 4 次）。
- 缩放停靠点暂停整页预渲染与升级补扫，恢复后按距离 ±2 页优先。
- 基准页宽实例级缓存，`clientWidth` 读取 34 → 3；保留 500ms 兜底（切标签会整体替换页位置）。
- 4K 高分辨率：预渲染字节预算、紧急泵前瞻按屏换算、退化重试按需重读、显示画布池按面积保留整页画布。
- 结果：缩放性能探针总分 **−33%**（148,697 → 99,671）；4K 页面渲染探针 **−38.5%**（908,574 → 558,381）。

### 笔迹 / 叠加层
- 按笔画缓存线宽分段与每段 Path2D，避免每块瓦片整体重建；清除改为用户空间且保留变换，空闲覆盖层短路。
- 4K 下 DPR/几何变化的快照从整张覆盖层改为内容包围盒，scratch 画布按尺寸复用。
- 等价性：逐条比对绘制指令与 clear/transform 语义，外观不变。
- 结果：叠加层探针 **−91.0%**；4K 叠加层探针 **−70.5%**。

### 侧边栏
- 缩略图优先复用阅读器已合成 / 仅预加载的整页位图，未命中才重新渲染；只读借用、不释放正文位图、不刷新正文 LRU。
- 清晰度：按真实显示宽取 backing store、高质量下采样，最坏放大倍数 1.544 → 0.993；CSS 未改动。
- 加权工作量与优化前持平（+0.02%）。

### 交互
- 移动模式下**双指捏合与 Ctrl+滚轮缩放现在都有惯性滑行**；新增动量速度上限，防止甩动过快。纯缩放不甩，滑行只作用于平移，不继续放大。
- 设置提示同步更新：批注模式的双指惯性仍由开关控制，移动模式始终启用。

### 国际化
- 启动期不再对尚未加载的键误报 `Translation not found`；加载完成后真正缺失的键仍会告警。
- 补齐 `oobe.importFailed`；标签栏首绘移到语言包就绪之后。

### 移除
- 阅读器角落的「全文加载」进度小字（Rust 流服务真值查询保留）。

## v0.7.6 Beta1

### 线程隔离优化
- **A. `measure` 路由始终走显示车道**：`measure()` 方法移除预取车道路由判定，始终使用 `this._display.measure(pageNum, rotation)`。探针证实 2.6–3.2× 性能提升，每页节省 2 次跨线程协议消息。
- **B. `MaintenanceWorkerHost` 移除 JSON Worker 路径**：`_maint_stringify()` / `_maint_parse()` 改为直接同步 `JSON.stringify/JSON.parse`，移除 `await this._ensure_maintenance_host()` 调用。探针证实主线程速度比 Worker 结构化克隆快 2.6–5×，消除了常驻 Worker 线程的开销。
- **C. 预取车道空闲创建受开关约束**：`_schedule_prefetch_document` 新增 `window.__devPrerender` 检查，仅在首次真正需要预渲染时再懒创建第二份文档。探针证实关闭开关可节省 +40 Range/+4.0 MB（medium）/+4 Range/+0.82 MB（small）的传输开销和 +2 个 JS 线程。

### 探针整理
- 将 `dev-tools/` 和 `.workbuddy/` 中分散的探针相关文件整理到 `probes/` 主目录下的子目录：`reports/`（报告文档）、`raw/`（原始数据）、`scripts/`（探针代码）、`results/`（结果输出）。
- 新增 `find-useless-threads.mjs` 探针，用于监控 PDF Worker、Render Worker、Maintenance Worker 的活动情况并识别空闲/冗余线程。
- 生成 `useless-threads-2026-12-26.md` 报告，记录三个 worker 的使用状态与建议。

### 已归档报告
- `probe-thread-isolation-necessity-2026-12-26.md`：三项线程隔离负收益判定的探针取证报告。
- `useless-threads-2026-12-26.md`：无用线程探针的分析报告，确认 Render Worker 和 Maintenance Worker 已被抑制/移除，PDF Worker 标记为监控对象。

## v0.7.6 Beta2

### 多图页渲染长帧根治：启用 pdf.js 6.5 renderer worker（2027-01-01 LoAF 归因）
- **问题**：多图扫描页（单页几十个 >10MP 内嵌图）渲染时，主线程被 pdf.js rAF 渲染块顶出 800ms 级长帧（真机 LoAF：`802ms@rAF@pdf.min.mjs`、帧饿 205–2130ms）。探针归因（`probes/scripts/image-page-loaf.mjs`，真实教科书 PDF + canvas 原语插桩）：主线程 231 次 drawImage 全部为 >10MP 源、合计 2876ms（最大单次 125.9ms）——`_scaleImage` 对 ≤2 倍缩放的图像不走降采样链，直接全分辨率源一次性 drawImage，单算子不可中断。
- **方案**：vendor 官方缺失模块 `build/pdf.renderer.min.mjs`（121KB，与本地 `pdf.min.mjs` 同为 6.5.438 构建，sha256 核对主文件与官方完全一致）。pdf.js 6.5 的 `WorkerRenderTask`（PR #21860）在 OffscreenCanvas worker 里执行算子与光栅化，主线程只收 RenderFrame bitmap 做一次 blit。
- **接线**：`document_loader.js` 设置 `GlobalWorkerOptions.rendererSrc`（诊断开关 `localStorage['vp_disable_renderer_worker']='1'` 关闭）；`render-main-host.js` render 参数 `canvasContext` → **`canvas`**（`createRenderTask` 判定 `|| canvasContext ||` 直接回退主线程——传 canvas 是启用 worker 路径的前提；worker 初始化失败 pdf.js 自动回退，回退路径经 `canvasFactory.getNoAlphaContext` 透明工作）。worker 上下文（render-worker 车道）因 `isAvailable` 要求 `document?.fonts` 自动免疫，无需排除。
- **A/B 实测**（软渲染口径）：主线程 drawImage 231 次/2876ms → **14 次/0.6ms**（每渲染仅一次 blit）；LoAF 长帧 ≥200ms：11 → **0**；rAF 帧饿空洞：10 → **0**；`isWorkerRendering` 14/14 生效零回退。
- **高压验收**（生产宿主 W1–W5 全阶段）：12/12 断言过，零拒绝、InvalidState=0、quiesce 后账本双归零。
- 守卫：`module-invariants.mjs` 新增 rendererSrc 断言；全量回归 56/12/39/93/168 + pipeline-probe 562 PASS（仅剩 HEAD 存量 5.35）。

### 孤儿回收清零活画布 → InvalidStateError（2027-01 真机五案）
- **修复 `Failed to execute 'drawImage': canvas width or height of 0`**（栈：`InternalRenderTask.cancel → endDrawing → drawImage`）：孤儿回收的「年龄 >5s」判据在弹性并发 + 重负载页下会**清零活着的画布**——大页渲染（6 倍放大扫描页）可合法超过 5 秒，期间任何并发 admit/cancel 触发回收，把 pdf.js 仍持有的透明组/SMask 画布归零，后续 `endDrawing` 对零尺寸画布 drawImage 抛 InvalidStateError 且渲染被腐蚀。
- **回收改为两级处置（任务窗口归属判据）**：宿主为每个渲染任务记录时间窗口 `{start, cancelled_at, end}`；只有出生在**已取消窗口内**（cancel_at ≥ born_at）的画布是确定性真孤儿（算子流已掐断、永不再绘制）→ 清零 + 出账；活窗口内/未知来源（回退车道渲染）的画布**只出账不清零**（防账本假活的记账语义保留，backing store 交 GC 最终释放）。
- 守卫：`temp-ledger-reclaim` 56/56（新增 1.8f-j：活窗口不清零 / 未知来源不清零 / 已取消窗口清零）；高压探针新增 **W5 慢页+回收压力阶段**（6 秒持续 churn 制造高频 admit/cancel 回收压力），`InvalidState=0`，12 断言全过。

### 高压验收与页画布闸修复（2027-01-01 用户验收：7 代 i5 口径无崩溃、预算不爆）
- **修复页画布数量闸与缩略图并发的结构性错配**：`MAIN_HOST_PAGE_CANVAS_MAX` 4 → **12**（= 显示在途 2 + 缩略图在途 10）。高压探针实证：10 路缩略图并发时每路在途渲染都持一块页画布，静态 4 名额使 `320x453` 级缩略图申请以 `page canvas count limit: 4/4` 成批误杀（与 temp 数量闸同一类「静态分摊 vs 真实并发」错配）。页画布只在渲染在途期间存在（resolve 时即释放），闸只需 ≥ 并发模型上限、防账本旁路；内存由 canvas_bytes 总预算与在途字节闸兜底。
- **新增生产门禁链高压探针 `probes/scripts/temp-stress-lowend.mjs`**：真实 Edge 加载**生产 `MainThreadRenderHost` + 生产预算**（1024MB/96MB→256MB），对真实扫描版教科书驱动 4 个阶段——W1 并发风暴（10 缩略图 + 2 正文）、W2 取消风暴（coalesce 重发 mid-flight 取消 + 预渲染抢占）、W3 重复波次 ×2、W4 重负载（2×6 倍放大正文 + 6 缩略图）。低端机模拟：`--disable-gpu` 强制 SwiftShader 软件光栅化（核显最坏情况）+ `hardwareConcurrency=4`。
- **验收结论（11/11）**：全部 4 阶段零真拒绝、零 unhandledrejection、Edge 全程存活（CDP 存活探针贯穿）；W4 需求期 temp 峰值 280.4MB 超过 256MB burst 闸但**零拒绝**——金丝雀语义按设计工作（峰值允许超闸，空闲期 ≤96MB 执法）；canvas 总账峰值 421MB < 1024MB；quiesce 后 6.5s 内 temp/canvas 账本双归零。
- 需求期守卫回归：temp-ledger 51/51、elastic-cap 12/12、dual-worker-budget 39/39、侧边栏三探针 93/37/31、pipeline-probe 562 PASS（仅剩 HEAD 存量 5.35）。

### 预算余量保守上调（2027-01-01 用户口径：余量给足但兼顾低端机显存）
- **总预算闸（始终执法的真内存闸）**：display 车道 `canvas_bytes` 896 → **1024MB**（256MB 纹理上限的 4 倍）；`RENDER_LANE_GLOBAL_BUDGET` 与 worker 兜底预算同步 1024 → **1152MB**（保持「全局 = 单 worker 声明值」恒等，display 1024 + prefetch 128 = 1152 恰好顶格）。刻意保守——更大的重负载 PDF 靠需求期数量/字节闸金丝雀化消化，总预算只小幅放宽，低端核显纹理上传共享系统内存不宜给更大。
- **画布数 burst**：全局 30 → **32**（主线程 28 + worker 4）；常态 20 不变。
- **temp 字节闸 burst**：192 → **256MB**；常态 96MB 不变（空闲期执法防泄漏）。有渲染需求时该闸本就金丝雀化（只回收+计量），此值主要约束 has_demand 抖动的边界时刻。
- 守卫：`pdf-canvas-elastic-cap` 12/12（burst 常量断言同步 28）、`temp-ledger-reclaim` 51/51、`dual-worker-budget` 39/39（分摊 ≤ 全局不变量保持）、`render-pipeline-probe` 562 PASS 仅剩 HEAD 存量 5.35（12d/12e/12i 场景显式钉回 1GiB 保持干净数学，并新增 12.16a 断言默认兜底预算 = 1152MiB）。

### 全局配额弹性化（2027-01-01 用户口径）
- **画布数：常态 20，特别需要渲染时暂时拉到 30**。常态仍按静态分摊收紧（主线程 16 + worker 4）；存在**未满足渲染需求**（显示宿主排队/在途/缩略图/测量等待，或侧边栏缩略图队列非空）时，主线程分区弹性扩到 26（全局 30 = 26 + 4），需求消失立即收回常态，由既有回收（make_room 归还池 → 页画布回收）收敛。实现：constants.js 新增 `PDF_CANVAS_MAX_COUNT_BURST = 30` / `PDF_CANVAS_MAIN_MAX_COUNT_BURST = 26`，cache.js `_dr_pdf_canvas_max()` 弹性化 + `_dr_pdf_canvas_render_demand()` 判据，document_reader.js 注入 `_pdf_canvas_main_max_burst`。防护：burst ≤ base 的误配自动关闭弹性（不回退全局默认）；达 burst 顶后 make_room 腾位目标为 burst-1，不过度回收池。
- **临时画布字节闸同步弹性化**（三案：95.7/96MB 满闸误杀 9MB 申请——数量闸金丝雀化后字节闸成为新瓶颈，大页透明组/扫描件 35MB 级 temp 多页并发下合法峰值 ~105MB）：常态 96MB，宿主 `has_demand` 时暂时扩到 2 倍（192MB），空闲 temp 归零自动收回。render-lanes.js 新增 `temp_byte_cap_burst: 192MB`，render-main-host.js 字节闸按 `has_demand()` 取常态/弹性值。
- 守卫：新增 `tests/pdf-canvas-elastic-cap.mjs`（12 项：常态收紧/弹性放行/burst 硬顶/收敛路径/误配防护/侧边栏需求信号）；`tests/temp-ledger-reclaim.mjs` 扩至 1.17（字节闸弹性三态），45 项全过；预算交叉校验与侧边栏三探针回归通过；`render-pipeline-probe.mjs` 失败集经 HEAD 对照确认仍为存量。

### 阅读器 · 临时画布账本 wedge
- 修复**侧边栏缩略图成批永久空白 + 阅读器空白页救援循环 + 大页渲染被误杀**（两起真机事故，同一根因链）：主线程宿主临时画布账本数量闸（4 名额的静态分摊）罩不住真实并发持有者——透明组/SMask 可跨 chunk 合法持有 temp，侧边栏/阅读器回退渲染不经宿主并发记账，最多 ~17 路并发渲染（2 正文 + 10 缩略图 + 回退旁路）。而 pdf.js 6.x 同步算子段内的拒绝会掐断算子流、把同一 paint 调用里先前已创建的同伴画布泄漏成新孤儿，连拒即账本顶死，5s 孤儿回收窗口内所有含图渲染一律被拒。一案：43KB 的 102x107 缩略图申请被 4/4 alive 拒绝；二案：35.4MB 的 2502x3539 大页在 29/4 满员下被 4MB 软阈值误杀——任何静态尺寸阈值都会误杀。
- `_admit_temp` 最终语义：**有字节硬闸（temp_byte_cap>0）时数量闸降级为纯金丝雀**——满员只触发孤儿回收 + `_temp_soft_overadmits` 计量，任何尺寸放行，内存安全由字节闸（96MB）与总预算（896MB）兜底；字节闸/总预算闸满时 ≤4MB 小额申请仍软性放行（防级联 wedge），大额申请结构化拒绝（真内存压力，有界重试兜底）；无字节闸的旧调用方保持原硬闸语义。
- 侧边栏缩略图对 `retryable=true` 的内存类失败（temp-count/temp-byte/memory）启用**有限次延迟重试**（1.2s × 3，与取消路径共用 `_sidebar_thumb_limited_retry`）——旧实现只打日志不重试，wedge 窗口内的失败直接变成永久空白缩略图。
- 守卫：`tests/temp-ledger-reclaim.mjs` 新增 1.9–1.14（金丝雀语义/软超限/大额在字节闸与总预算闸下的拒绝形状），42 项全过；`render-pipeline-probe.mjs` 与 `render-worker-load-stability.mjs` 的失败经 `git archive HEAD` 对照确认为存量问题，与本次改动无关。

### 阅读器 · temp 账本记账身份泄漏（2027-01-01 三案根因）
- 修复**temp 账本按 entry 对象身份记账导致的记账泄漏**：pdf.js 6.x 的 `CanvasGraphics.endGroup`（透明组合成）销毁组画布时构造**全新的 `{canvas, context}` 包装对象**调 destroy（min 源 `destroy({canvas: n.canvas, context: n})`），宿主包装工厂按 entry 身份查 `_temp_records` 永远查不到 → 每渲染一页含透明组的内容（扫描版教科书每页都是）就永久残留一笔 ~30MB 的假在账（真实画布已被 orig.destroy 归零释放，只有账没销）。连续滚动时每页 +30MB 伪造在账，5s 孤儿回收窗口内大量记录全是「<5s 的假活」（`orphan reclaim found none`），字节闸被假数字顶穿：真机三案 95.7/96MB、170/192MB alive 全是这个泄漏堆出来的假象。
- 修复：账本键改为 **canvas 对象**（`_temp_key(entry)` = `entry.canvas ?? entry`），create/reset/destroy 三处统一；worker 侧 `canvas.__vp_memory_record` 本就按 canvas 关联，无需改动。
- **探针取证**（新增 `probes/scripts/temp-byte-real-pdf.mjs`，真实 Edge + 真实 pdf.min.mjs + 用户 PDF，139 页扫描版高中化学教科书）：entry 键渲染 12 页后残余 331MB/68 条（页级/文档级 cleanup 均不释放）；canvas 键残余 **0**。真实瞬态峰值（记账修正后）：单渲染最高 122.5MB（多图页嵌套透明组，与渲染 scale 正相关）、12 路并发（10 缩略图 + 2 display）峰值 94.2MB——**192MB 弹性字节闸足以覆盖真实需求**，此前的「95.7/96MB、170/192MB alive」全是记账泄漏的假象。
- 守卫：`tests/temp-ledger-reclaim.mjs` 新增 2.4（endGroup fresh-object destroy 后记账出账、字节归零），49 项全过；弹性名额守卫 12 项、预算交叉校验 39 项、侧边栏三探针 93/37/31 回归通过。

### 阅读器 · 四案：字节闸误杀 SMask 烘焙 + worker 数量闸误杀嵌套透明组（p22 超时）
- **四案**（canvas 键修复后仍在）：`169/192MB alive 拒绝 38.7MB 的 2616x3700 SMask 烘焙画布`——弹性放开并发后，2 个大页显示渲染各自合法持有 scratch/烘焙/组画布（探针实测单渲染瞬态峰值 122.5MB），**任何静态字节阈值都会继续被误杀**，与数量闸当初完全同一结论。
- **主宿主 `_admit_temp` 最终语义**：有渲染需求（`has_demand`）时**字节闸同样降级为纯金丝雀**——只回收 + 计量，任何尺寸放行；空闲期字节闸（96MB）照常执法防泄漏；总预算闸（896MB）始终执法兜底真内存压力。temp 画布瞬态（渲染结束即毁、canvas 键记账正确出账），需求期拒绝的代价（掐断算子流 → 级联泄漏同伴画布）远大于放行。
- **worker `admit_temp` 对称修复**（真机第 22 页 `渲染等待超时: worker-render` 回退的根因）：worker 数量闸（2 名额）此前仍是硬拒绝，而单渲染可嵌套多级透明组（探针实测一页同时持有 6 块全页级组画布）→ 含 SMask 的扫描页在 worker 车道必然被拒 → 重试链路拖到显示侧超时回退。现改为：有字节预算（`cap_bytes>0`，生产恒为 1GB）时数量闸金丝雀化，字节压力由 `reserve` 执法；`reserve` 拒绝时 ≤4MB（`WORKER_SOFT_TEMP_ADMIT_BYTES`）小额申请软放行、大额保持拒绝。
- 守卫同步：`tests/temp-ledger-reclaim.mjs` 更新 3.1 为 worker 金丝雀语义 + 新增 3.1d/3.1e（reserve 字节闸满时小额软放行/大额拒绝）与 1.18（主宿主有需求时字节闸纯金丝雀），51 项全过；`tests/render-pipeline-probe.mjs` 12.16 期望更新为「上限移交字节闸（1GiB/16MiB=64 块）」——且此前所谓 7 项「存量失败」中的 5 项（12.18/12.21–12.24）实为记账泄漏的下游症状，账本修复后自然转绿，现仅剩 5.35 一项 HEAD 存量（与账本无关）；`render-worker-load-stability.mjs` 的 B3/C 失败集经 HEAD 对照逐项一致（mock 漂移存量，与本次改动无关）。

### worker 模式渐进上屏：补回丢失的首帧可见性（2027-01-01 续优化）
- **问题**：renderer worker 把光栅化移出主线程后，整页画在宿主离屏画布上，要等 `task.promise` 完成才一次性提交——反而丢了主线程回退模式「逐块渐进上屏」的能力。实测封面页 p1（39 次 >10MP drawImage）白屏 **2845ms**，并发 10 路 wall 3636ms。
- **先量后改**：`probes/scripts/image-page-loaf.mjs` 扩展 `?partial=1` / `?paint=1` / `?thumbs=N` 与 `task.onFrame` 时间轴。结论：
  - `partialFrames` 中间帧：p1 首帧 725ms（整页 2870ms，wall 几乎不变）；并发 wall +9%。
  - 中间帧直绘显示画布：46 次 blit 共 166ms（单次 max 16.9ms），LoAF 长帧 **0**、rAF 帧饿 **0**（软渲染口径下合成器上传未顶出帧饿）；p1 首帧 **568ms**（5× 提升）。
  - 缩略图并发 0/2/6 对照：2→6 对 display 只差 ~50ms，节流缩略图是**负收益**，不做。
- **落地**：`render-main-host.js` 在 `partial_frames` 请求时透传 `partialFrames: true`，且仅 `isWorkerRendering` 时挂 `task.onFrame` 调用 `on_partial_frame(canvas, w, h)`（回调异常隔离）；`render.js` 仅对「活动页空白首次渲染」注入该回调，`_dr_paint_partial_frame` 做 seq/GPU 代次/可见性/已有内容/零拷贝层/手势落笔/尺寸/上下文丢失守卫，直绘到已预尺寸化的 2D 显示画布——**刻意绕开 `_pdf_commit_render_result` 状态机**（不写缓存、不改升级计数、不占 48ms 节流槽、不改 `_dr_canvas_painted`），最终帧仍走完整提交接管全部守卫参数。
- 守卫：新增 `tests/renderer-partial-frames.mjs`（24 项：透传/worker-only/异常隔离/阅读器全部守卫）；回归 temp-ledger 56/56、elastic-cap 12/12、budget 39/39、module-invariants 168/168、pipeline-probe 562 PASS（仅剩 HEAD 存量 5.35）。
- 完整验收探针：`probes/scripts/image-page-loaf.mjs [pdf] suite` 一键跑 baseline / worker / worker+partial / worker+partial+paint 四组 A/B，自动输出 20 项 PASS/FAIL 断言与 `dev-tools/tmp/image-page-loaf-report.json` 结构化报告；支持 `scale=N` / `hwa` 单项量化。实测 20/20 PASS：主线程 drawImage 2971.3ms → 0.4ms、LoAF 11→0、帧饿 12→0、首帧 567–723ms、中间帧 blit 39 次 max 14.5ms。
- 边际收益量化（不改生产参数）：scale 2.7→2.0→1.5 使 p1 整页 wall 3778→2708→2009ms，但牺牲 45%/69% 像素清晰度且首帧反而 606→762→903ms；`enableHWA` 3351ms 落在 ±20% 噪声内且增显存风险；缩略图并发节流、多 renderer worker 池均为负收益。主线程已榨干，剩余成本是 worker 软件光栅化像素量，无免费午餐。

### 窗口几何保存（2027-01-01）
- **退出全屏回放全屏前几何**：Windows 退出全屏默认回落到窗口创建时的默认矩形，既不是用户全屏前的尺寸/位置，也不是 `window-state.json` 里的存储值。现由 Rust 侧 `window_state_sync_fullscreen` 在全屏状态翻转时冻结 `PRE_FULLSCREEN_GEOMETRY`（内存中的最新普通几何），退出时显式 `set_size`/`set_position` 回放并压节流防中间态覆盖；全屏翻转不经过 200ms 节流，快速切换与系统途径（F11/Alt+Enter）退出同样生效。
- **resize/move 后 30s 延迟落盘**：每次几何变化重置 30s 计时（含被 200ms 节流跳过的事件），满 30s 由后台线程做一次无节流最终采集后写盘，补回节流窗口内漏掉的末尾几何；30s 内关闭窗口则由 `CloseRequested`/`Destroyed` 分支的无节流采集 + `window_state_flush` 兜底并清零待写计时。拖动期间仍不产生磁盘 I/O。
- 守卫：`tests/window-state.mjs` 扩至 34/34；`cargo check --offline` 通过；`tests/fullscreen-button.mjs` 176/176 回归通过。

### 更新通道保存与回显（2027-01-01）
- **根因**：`updateChannelSelected` 挂了静态 `data-i18n="settings.channelStable"`，任何一次 `i18n.render_page_texts()`（打开设置面板、切换语言）都会把已选文案拍回「正式版」；而 `settings_load_all()` 只刷新 `_loadedSettings` 快照、不回显 UI，用户看到的就是「通道改了没保存」（磁盘值其实已是 `prerelease`）。
- **修复**：移除该静态 `data-i18n`；抽出 `_render_update_channel()` 统一回显，在 `settings_load_all()`、`settings_save_all_local()`、`_setup_update_channel()`（含保存失败回退）、`settings_refresh_dynamic_labels()` 全部调用；Rust `config_sanitize_value` 增加 `updateChannel` 白名单（`stable`/`prerelease`），与 `autoUpdateMode` 同口径挡下拼错值。
- 守卫：新增真实 DOM 探针 `probes/scripts/update-channel-save.mjs`（9/9 PASS，覆盖点击落盘、i18n 重刷、重开/重载回显、保存失败回退）；`tests/settings-update-i18n-probe.mjs` 扩至 206/206（K1–K9）；auto-update 131、home-update-entry 62、inapp-update-toggle 45 全部回归通过；`cargo check --offline` 通过。

### 预发布通道正式版兜底（2027-01-01）
- **语义**：预发布通道 = 「预发布优先 + 正式版兜底」，不是「只能收预发布」。生产接口实测 `channel=prerelease` 在无领先预发布版时返回 404 `No leading prerelease version found for this project`，旧实现直接置 `channel_empty` 收场，导致预发布通道用户连最新正式版（v0.8.0）都收不到。
- **修复**：`update.js` 在 prerelease 通道探测为 empty 时回退查询 `channel=stable`（stable 报故障则抛错，绝不伪装「已是最新」）；`update-resolve.js` 在同一次 latest-tag 响应的 `latest` 与 `latest_prerelease` 之间按 semver 取更高者，正式版反超旧预发布版时也不会被挡掉。返回值 `channel` 仍反映用户所选通道（预发布通道走完整安装包，不切到 updater 增量路径）。
- 真实响应验证：0.7.6 构建 + prerelease 通道 → `has_update=true, latest_tag=v0.8.0, file_name=viewpdf_0.8.0_x64-setup.exe, package_missing=false`。
- 守卫：`tests/update-resolve.mjs` 316/316（新增回退、双空、回退故障、正式版反超断言）；`tests/settings-update-i18n-probe.mjs` 206/206；`tests/update-mutation.mjs` 锚点同步。
