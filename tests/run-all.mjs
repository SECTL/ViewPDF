// ViewPDF 验证套件统一入口。
//
// node tests/run-all.mjs                 跑全部（含慢速）
// node tests/run-all.mjs --skip-slow     跳过需要 cargo 的构建身份测试
// node tests/run-all.mjs --group=core    只跑一组
// node tests/run-all.mjs --list          只列出清单
//
// 白名单制：tests/ 里的 spec/自检查工具不能当普通回归测试跑
// （large-doc-harness 是尚未实现的伸缩性规格，_strip-mutation-check 会临时改坏
// dpr-harness）。每组都在这里显式登记。

import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const GROUPS = {
  core: [
    'dpr-harness.mjs',
    'perf-tier-apply.mjs',
    'perf-tier-scoring.mjs',
    'extreme-low-spec.mjs',          // 极低配置模式：零回归 / 覆盖层 / L2=0 / 接线（执行型）
    'low-end-experience.mjs',        // 低端机体验：预算/画布churn/每帧成本/线程数/压力模型/恢复（执行型）
    'reader-momentum.mjs',
    'zoom-perf-probe.mjs',           // 缩放开销基线：12 帧轨迹 + 加权总分 + 防回退上限（执行型）
    '4k-perf-probe.mjs',             // 4K 渲染开销基线：三视口等价场景 + 加权分 + 清晰度逐项守卫（执行型）
    '4k60-budget.mjs',               // 4K@60 严格预算模型：总线/填充/CPU/光栅/内存 + 源码不变式
    'framebuffer-stress-8k.mjs',     // 8K 帧缓冲极限：真实画布上限 + 1000 笔 + 多图叠加（执行型）
    'framebuffer-stress-8k-reader.mjs', // 8K 帧缓冲极限：三档 DPR × 1000 笔 × 多图页 × 缩放/翻页/惯性 + 模块图（执行型）
    'scroll-stress-4k.mjs',          // 4K 快滑 60 页 + 24 页连跳：L2 编码画布峰值 ≤ L2 预算、瓦片 DPR 只刷可见页、挂起提交 ≤ 8（执行型）
    'scroll-stress-4k-framebuffer.mjs', // 4K 快滑 60 页：帧缓冲/画布/位图/L2/池/挂起峰值有界 + 无无界增长（执行型）
    'scroll-stress-4k-memory.mjs',      // 4K 内存结构：覆盖层像素预算 / 瓦片懒分配 / 在途位图字节上限（执行型）
    'scroll-stress-4k-real-doc.mjs',    // 真实文档剖面驱动的 4K 快滑：物理上限/各结构峰值上限/无无界增长/可见 DPR 不变（执行型）
    'page-base-width-cache.mjs',     // 基准页宽缓存：只读一次 / 全部失效源 / 与未缓存公式等价（执行型）
    'scroll-perf.mjs',
    'near-premount.mjs',
    'high-memory-mode.mjs',
    'preload-window.mjs',
    'render-cancel.mjs',
    'render-cancel-exec.mjs',         // page.render() 三路径取消的执行守卫（整页/缩略图/渲染线程）
    'flip-perf.mjs',
    'bitmap-l2-cache.mjs',           // 二级位图缓存：PNG 无损往返 + 准入/淘汰/解码竞态（执行型）
    'render-pipeline-probe.mjs',     // 渲染管线深探：画布池/位图所有权/L1-L2/提交/预渲染/布局/worker/跨文档残留（执行型）
    'flip-prerender-layout.mjs',
    'flip-render-window.mjs',       // 翻页分级渲染窗口 + 预渲染总开关（执行型）
    'flip-perf-probe.mjs',           // 翻页开销基线：4 轮轨迹 + 加权总分 + 流畅性/输出等价守卫（执行型）
    'prerender-budget.mjs',           // 预渲染并发闸门：±10 后台渲染不挤占正文槽位（执行型）
    'dual-render-arbiter.mjs',        // 双 worker 仲裁：显示优先、跨车道取消、节流压预取（执行型）
    'dual-worker-crash-isolation.mjs', // 双 worker 故障隔离：预取崩溃不影响显示、有界重启（执行型）
    'dual-worker-budget.mjs',        // 双 worker 预算分摊：合计 ≤ 全局、8K 单页不同时进两车道（执行型）
    'dual-worker-pause-resume.mjs',   // 双 worker 暂停/恢复边界：竞态、字节不重复计、恰好一次（执行型）
    'dual-worker-stability.mjs',     // 双 worker 高压稳定性矩阵：三视口×三 DPR×开发者开关、崩溃注入、积压/看门狗风暴（执行型）
    'render-worker-load-stability.mjs', // 渲染 worker 负载稳定性：双车道持续负载/超额/回收/故障/合流/车道隔离（执行型）
    'opt-worker-ocg.mjs',               // 渲染 worker 每页重建 OptionalContentConfig 的优化守卫：构造代价 vs 图层数 + 每文档只取一次（执行型）
    'display-canvas-pool.mjs',
    'zoom-raster-probe.mjs',            // 缩放轨迹：栅格化/提交节流/运动期 DPR/画布池开销（执行型探针）
    'gesture-page-state-reset.mjs',  // 缩放/移动偶发白屏：离屏复位 gesture-pending 状态
    'sidebar-page-follow.mjs',
    'sidebar-thumb-render-lane.mjs',
    'sidebar-thumb-lane-res.mjs',       // 侧边栏加宽 + 缩略图独立车道 + 降分辨率（执行型）       // 页面侧边栏跟随当前页（高亮/标题/滚动）
    'sidebar-thumb-singleflight.mjs',   // 缩略图加载单飞队列：并发收 1 / 去重 / reset 作废 / 位图 close（执行型）
    'sidebar-thumb-reuse.mjs',          // 缩略图复用正文/预渲染位图：不派发渲染 / 不 close / 外观等价（执行型）
    'sidebar-thumb-sharpness.mjs',      // 缩略图清晰度：1:1 backing / 高质量下采样 / 复用优先 / 工作量不超基线（执行型）
    'sidebar-thumb-perf-probe.mjs',     // 缩略图高清档：分辨率 1:1 + 已编码二级缓存的加权工作量（执行型）
    'sidebar-thumb-render-lane.mjs',  // 侧边栏缩略图与正文渲染通道隔离 + 虚拟窗口重建
    'update-release-notes.mjs',      // 更新页更新日志：标题/空态/GitHub Release 链接
    'reader-rotation.mjs',
    'reader-confirm.mjs',
    'reader-offpage-pan.mjs',
    'reader-multitouch-stroke.mjs',   // 多指/掌托不污染笔画与拖拽（执行型）
    'reader-lifecycle-probe.mjs',     // 生命周期×手势：输入幂等/关闭复位/切标签作废/并发提交（执行型）
    'flip-hidden-release.mjs',       // 翻页动画中不提前摘画布 + 翻页留档位图（执行型）
    'reader-blank-page.mjs',         // 缩放/翻页白屏状态机：重试、留档、动画差集、缓存/画布池（执行型）
    'zoom-blank-probe.mjs',          // 完整缩放时间线：进入页写入者、hidden 差集、占位自愈、随机序列（执行型）
    'annotate-pinch-blank-probe.mjs', // 批注捏合真实输入链：40px 启动距离、松手收尾、overlay DPR、离场回收（执行型）
    'zoom-commit-optimize.mjs',      // 缩放期提交：画布换帧 / 离屏 idle 换帧 / 不重复回贴 / 暂停预渲染（执行型）
    'mount-gate.mjs',
    'annotation-canvas-lazy.mjs',     // 批注画布懒加载：运动期零画布 / 收尾立即解析 / 笔迹不丢 / 输出等价（执行型）
    'annotation-canvas-preload.mjs',  // 批注层临近预加载：只预加载有笔迹的临近页 / 方向优先 / 骨架复用 / 输出等价（执行型）
    'annotation-canvas-preload-perf.mjs', // 4K×88 格固定轨迹：窗口早退 / 骨架池 / 零每帧分配 / 加权分上限（执行型）
    'move-cursor-icon.mjs',
    'fullscreen-button.mjs',
    'oobe-titlebar.mjs',
    'oobe-skip-check.mjs',
    'telemetry-heartbeat.mjs',
    'system-font-fallback.mjs',
    'pdfjs-wasm-assets.mjs',         // pdf.js 全部随包资源（wasm/cmaps/字体/ICC）的完整性与接线
    'native-file-io.mjs',            // 文件读取 + MD5 / loopback 流服务 / 后台哈希的接线与哈希向量
    'open-perf-wiring.mjs',          // 打开链路性能：worker 预热 / panelSettle 上限 / 缓存 id 锁定
    'open-trace.mjs',               // 打开链路探针：默认零成本 / 时间轴 / 环形缓冲 / 阶段接线
    'pdf-open-source-lifetime.mjs',  // PDF 打开：source 置 null 后仍可读 size / LRU 重载分片口径（执行型）
    'open-stress.mjs',               // 打开链路压力：200 次开关 / 200 并发来源 / 兜底幂等 / 失败注入
    'file-open-dedup.mjs',           // 打开前路径去重：不能把 loading 占位当「已打开」（点开即回主页）
    'worker-source-bytes.mjs',       // 渲染 Worker 直传原始字节（省两次全量拷贝）
    'render-main-host.mjs',          // 显示车道主线程宿主：预算/临时画布/合流/取消/缩略图路由（执行型）
    'temp-ledger-reclaim.mjs',       // 临时画布账本孤儿回收：取消泄漏的回收/拒绝形状/双车道镜像（执行型）
    'reload-backoff.mjs',            // 文档重载退避：不限次数只限节奏/成功复位/失败路径不漏计数（执行型）
    'diag-forensics.mjs',            // 取证快照管线：环形缓冲/两级节流/触发点接线/Rust 侧注入与轮转（执行型）
    'annotation-sentinel.mjs',       // 批注哨兵：设计性清零（undo/clear/旋转/恢复）不再误报「异常收缩」（执行型）
    'render-host-scheduling.mjs',    // 渲染宿主调度：合流/抢占/队列上限/字节闸门/三通道取消（执行型）
    'zoom-probe-module.mjs',         // 放大白屏探针模块：不误报 / 收尾评估 / 命中即采集并自动停止（执行型）
    'worker-module-graph.mjs',       // worker 入口链模块图：说明符真实存在（区分大小写）/ new URL(import.meta.url)（执行型）
    'experimental-text-layer.mjs',   // 实验性分层混合渲染：管线/隔离/设置接线的执行守卫
    'hybrid-text-overflow.mjs',      // 透明文字层：并发合并 / 同步回收 / 几何上限 / 异常隔离 / 字节预算
    'home-update-entry.mjs',         // 主页更新入口：默认关闭/显示条件/跳转接线
    'theme-mode.mjs',                // 外观重构：深浅/强调色/工具栏位置 + 旧 theme 键迁移
    'toolbar-position.mjs',          // 阅读器工具栏三位置：侧边栏让位实跑 + CSS/接线
    'toolbar-square-with-text.mjs',   // 工具栏显示文字时按钮仍为正方形：宽高同源 / 文字截断 / 三档位置不变（执行型）
    'auto-update.mjs',               // 自动更新：周期检查/后台静默下载/就绪安装（执行型）
    'pdf-password.mjs',              // 加密 PDF：不弹框/问一次/重试/取消/次数用尽/会话缓存
    'doc-info.mjs',                  // 文档信息：元数据/日期/权限位/字节格式
    'outline.mjs',                   // 书签大纲：dest 解析/递归计数/渲染控制
    'file-properties.mjs',           // 文件属性：每个文件行都有入口（执行型）
    'filetype-elevated.mjs',         // 设为默认：提权子进程不重启主应用（接线守卫）
    'doc-cache-id.mjs',              // 批注缓存 id 稳定性 + 大文档 MD5 可靠性（执行型）
    'oobe-appearance.mjs',           // OOBE 外观步：模式/强调色两组卡 + 落盘键
    'updater-install.mjs',           // 应用内更新：分流/哨兵/配置/CI 接线的执行守卫
    'inapp-update-toggle.mjs',       // 应用内更新开关：默认开启/可关闭回退旧路径的执行守卫
    'legacy-install.mjs',            // 旧 perMachine 残留提示：检测/平台门禁/9 locale 守卫
    'window-state.mjs',
    'startup-file.mjs',
    'recent-time-group.mjs',
    'page-center-x.mjs',
    'developer-mode-toggle.mjs',
    'dev-high-pressure.mjs',        // 开发者高压模式：设备像素 ×4（8K）、CSS 几何零变化、预算/回放/9 locale（执行型）
    'loaf-ric-attribution.mjs',     // 压力模式下 idle 回调超 100ms 的调用栈归因（执行型）
    'bitmap-display-transfer.mjs',  // 零拷贝显示：位图交给 bitmaprenderer / 让出 2D 画布 / 不支持回退（执行型）
    'gpu-recovery.mjs',             // GPU 掉线检测/统一自愈/代次守卫 + 设备自动纹理上限（执行型）
    'update-resolve.mjs',
    'settings-update-i18n-probe.mjs', // 设置/配置回放/更新检查/i18n 深度探针（执行型，191 条）
    'stroke-width-scale.mjs',
    'stroke-batch-merge.mjs',             // 跨笔画合并回归：每笔必须各走缓存 Path2D、各自上色（执行型）
    'pen-feel.mjs',                       // 真实笔感：压力/速度/首尾包络 + 与旧钢笔效果隔离（执行型）
    'overlay-zoom-probe.mjs',              // 缩放轨迹下覆盖层/批注重绘成本探针（执行型，钉基线预算）
    '4k-overlay-probe.mjs',                // 4K 视口：覆盖层/批注重绘加权成本 + 清晰度逐项守卫（执行型）
    'canvas-hybrid-probe.mjs',             // 画布/覆盖层/笔迹/文字层/分辨率：执行型语义深探（像素等价/几何映射/池记账/缓存失效/生命周期）
    'offscreen-pool-reuse.mjs',           // 离屏画布池真正复用（尺寸相同才命中，不重分配 backing store）
    'history-generation.mjs',             // 切源/切页时在途命令作废且不挂起调用方（执行型）
    'blackboard-stroke-shift.mjs',
    // 严格形式化验证：全 src/ 模块的执行式 harness
    'large-doc-harness.mjs',             // 伸缩性规格，已从 spec 组转正（42/0）
    'large-doc-tile-upgrade.mjs',        // 瓦片可见集升级条件（mutation 守卫的执行体）
    'gesture-tolerance.mjs',
    'gesture-damper.mjs',
    'gesture-pinch.mjs',
    'pinch-momentum.mjs',             // 批注模式两指死区 + 双指惯性开关（执行型）
    'move-zoom-momentum.mjs',         // 移动模式捏合/滚轮缩放惯性 + 速度上限（执行型）
    'gesture-drag-tap.mjs',
    'pen-tessellator.mjs',
    'history-compactor.mjs',
    'i18n-locale-invariants.mjs',
    'module-invariants.mjs',
    'option-group-a11y.mjs',          // 选项组 radio 语义：aria-checked 与 aria-pressed 不共存（执行型）
    'option-group-indicator.mjs',     // 选项组滑块：每档取值都有位移规则且互不相同
    'settings-select-direction.mjs',  // 下拉展开方向：设置页优先向下、空间封顶（执行型）
    'eraser-size-persist.mjs',        // 工具粗细持久化 + 双 UI 同步（执行型）
    // 冗余/合理性探针（执行型，快速）：每帧重复工作量与机制 A/B 测量
    'scroll-motion-redundancy.mjs',    // 滑动/运动路径每帧重复工作量：CLAIM 逐条实测（确认到缺陷即失败）
    'resume-commit-redundancy.mjs',    // 恢复/提交周边的重复渲染与提交：CLAIM 逐条实测
    'cache-scroll-redundancy.mjs',     // 快滑期间缓存/画布重复工作：执行型缺口探针
    'render-lane-scheduling.mjs',      // 双渲染车道调度：L1-L8 claim 执行型探针
    'motion-hidden-retention.mjs',    // 运动扫描 hidden 策略：离场位图是否被丢弃（测量型，不选赢家）
    'opt-preview-policy.mjs',          // 预览/占位优化：A/B 测量，只校结构有效性并恒退出 0
    'opt-prerender-system.mjs',        // 预渲染体系（idle 队列/预热/预取/泵闸门）：A/B
    'opt-cache-mechanisms.mjs',        // 缓存机制（L2/画布冷备/批注预加载）：A/B
    'opt-motion-dpr-commit.mjs',       // 运动期 DPR/提交节流/渲染暂停：A/B
    'opt-mount-window.mjs',            // 挂载窗口/虚拟化：A/B
    'opt-sidebar-thumbs.mjs',          // 侧边栏缩略图：A/B
    'opt-mount-gate-lowend.mjs',       // 运动挂载门控的低端机代价：A/B
    'opt-tail-exemption.mjs',          // 挂载窗口尾部豁免：A/B
    'opt-ui-i18n-render.mjs',          // i18n 渲染：值不变不写 DOM（执行型）
    'opt-ui-color-picker-drag.mjs',    // 取色器拖动：矩形缓存 + 只写变化样式（执行型）
  ],
  mutation: [
    'perf-tier-mutation.mjs',
    'dev-high-pressure-mutation.mjs', // 高压模式守卫的变异自检（41 项）
    'extreme-low-spec-mutation.mjs',   // 极低配置守卫的变异自检（16 项）
    'low-end-experience-mutation.mjs', // 低端机体验守卫的变异自检（13 项）
    'page-base-width-cache-mutation.mjs', // 基准页宽缓存守卫的变异自检（6 项）
    'reader-offpage-pan-mutation.mjs',
    'reader-multitouch-stroke-mutation.mjs', // 多指笔画归属守卫的变异自检（14 项）
    'reader-lifecycle-probe-mutation.mjs', // 生命周期守卫的变异自检（13 项）
    'flip-hidden-release-mutation.mjs',      // 翻页 hidden 回收/留档守卫的变异自检（5 项）
    'reader-blank-page-mutation.mjs',         // 白屏状态机守卫的变异自检（10 项）
    'zoom-blank-probe-mutation.mjs',          // 缩放时间线守卫的变异自检（11 项）
    'annotate-pinch-blank-probe-mutation.mjs', // 批注捏合收尾守卫的变异自检（13 项）
    'mount-gate-mutation.mjs',
    'motion-dpr-abort-mutation.mjs', // 切标签时运动保持窗口/升清定时器复位的变异自检（4 项变异）
    'annotation-canvas-lazy-mutation.mjs', // 批注画布懒加载守卫的变异自检（28 项）
    'annotation-canvas-preload-mutation.mjs', // 批注层临近预加载守卫的变异自检（20 项）
    'annotation-canvas-preload-perf-mutation.mjs', // 预加载性能守卫的变异自检（10 项）
    'move-cursor-icon-mutation.mjs',
    'fullscreen-button-mutation.mjs',
    'oobe-titlebar-mutation.mjs',
    'telemetry-mutation.mjs',
    'update-mutation.mjs',
    'settings-update-i18n-probe-mutation.mjs', // 上述探针的变异自检（16 项）
    'stroke-width-scale-mutation.mjs',
    'overlay-zoom-probe-mutation.mjs', // 缩放重绘守卫的变异自检（11 项）
    '4k-overlay-probe-mutation.mjs',   // 4K 覆盖层守卫的变异自检（14 项）
    'canvas-hybrid-probe-mutation.mjs', // 画布/文字层深探守卫的变异自检（44 条守卫逐条可失败）
    'blackboard-stroke-shift-mutation.mjs',
    'reader-confirm-mutation.mjs',
    'reader-rotation-mutation.mjs',
    'reader-momentum-mutation.mjs',
    'scroll-perf-mutation.mjs',
    'render-cancel-mutation.mjs',
    'render-cancel-exec-mutation.mjs', // 三路径取消守卫的变异自检（8 项）
    'flip-perf-mutation.mjs',
    'bitmap-l2-cache-mutation.mjs',     // 二级位图缓存守卫的变异自检（17 项）
    'render-pipeline-probe-mutation.mjs', // 渲染管线探针守卫的变异自检（77 项）
    'dual-render-arbiter-mutation.mjs',   // 双 worker 仲裁守卫的变异自检（10 项）
    'dual-worker-crash-isolation-mutation.mjs', // 双 worker 隔离守卫的变异自检（5 项）
    'dual-worker-budget-mutation.mjs',    // 双 worker 预算守卫的变异自检（7 项）
    'dual-worker-pause-resume-mutation.mjs', // 双 worker 暂停/恢复守卫的变异自检（6 项）
    'dual-worker-stability-mutation.mjs',    // 双 worker 高压矩阵守卫的变异自检（15 项）
    'render-worker-load-stability-mutation.mjs', // 渲染 worker 负载稳定性守卫的变异自检（10 项）
    'flip-prerender-layout-mutation.mjs',
    'flip-render-window-mutation.mjs', // 翻页分级窗口/预渲染开关守卫的变异自检（23 项）
    'flip-perf-probe-mutation.mjs',     // 翻页探针守卫的变异自检（15 项）
    'prerender-budget-mutation.mjs',    // 预渲染闸门守卫的变异自检（3 项）
    'display-canvas-pool-mutation.mjs',
    'zoom-raster-probe-mutation.mjs',  // 缩放探针上限守卫的变异自检（9 项）
    '4k-perf-probe-mutation.mjs',      // 4K 探针守卫的变异自检（清晰度/预算/泵/池，8 项）
    '4k60-budget-mutation.mjs',        // 4K@60 预算模型守卫的变异自检（14 项）
    'zoom-commit-optimize-mutation.mjs', // 缩放期提交优化守卫的变异自检（13 项）
    'gesture-page-state-reset-mutation.mjs',  // 白屏守卫的变异自检
    'sidebar-page-follow-mutation.mjs',       // 侧边栏跟随守卫的变异自检
    'sidebar-thumb-render-lane-mutation.mjs', // 缩略图/正文通道隔离守卫的变异自检（10 项）
    'sidebar-thumb-lane-res-mutation.mjs',    // 加宽/车道/降分辨率守卫的变异自检（12 项）
    'sidebar-thumb-singleflight-mutation.mjs', // 单飞队列守卫的变异自检（12 项）
    'sidebar-thumb-reuse-mutation.mjs',        // 位图复用守卫的变异自检（20 项）
    'bitmap-display-transfer-mutation.mjs',    // 零拷贝显示守卫的变异自检（4 项）
    'pen-feel-mutation.mjs',                   // 真实笔感守卫的变异自检（5 项）
    'sidebar-thumb-sharpness-mutation.mjs',    // 清晰度守卫的变异自检（13 项）
    'sidebar-thumb-perf-probe-mutation.mjs',   // 高清/二级缓存守卫的变异自检（15 项）
    'update-release-notes-mutation.mjs',      // 更新日志守卫的变异自检
    'oobe-skip-check-mutation.mjs',
    // 严格形式化验证：新增模块的变异测试
    'large-doc-mutation.mjs',
    'native-file-io-mutation.mjs',   // 原生读取守卫的变异自检（23 项）
    'open-perf-wiring-mutation.mjs', // 打开链路性能守卫的变异自检（6 项）
    'open-trace-mutation.mjs',      // 打开链路探针守卫的变异自检（5 项）
    'pdf-open-source-lifetime-mutation.mjs', // PDF 打开链路守卫的变异自检（3 项）
    'open-stress-mutation.mjs',      // 打开链路压力守卫的变异自检（14 项）
    'worker-source-bytes-mutation.mjs', // Worker 直传守卫的变异自检（13 项）
    'render-host-scheduling-mutation.mjs', // 渲染宿主调度守卫的变异自检（9 项）
    'worker-module-graph-mutation.mjs', // worker 模块图守卫的变异自检（19 项）
    'pdfjs-assets-mutation.mjs',     // 资源完整性守卫的变异自检（13 项）
    'experimental-text-layer-mutation.mjs', // 分层渲染守卫的变异自检（35 项）
    'hybrid-text-overflow-mutation.mjs',    // 文字层有界/隔离守卫的变异自检（10 项）
    'home-update-entry-mutation.mjs', // 主页更新入口守卫的变异自检（19 项）
    'pdf-view-features-mutation.mjs', // 新增 PDF 三个模块守卫的变异自检（12 项）
    'file-properties-mutation.mjs',  // 文件属性入口守卫的变异自检（12 项）
    'filetype-elevated-mutation.mjs', // 提权设为默认守卫的变异自检（5 项）
    'option-group-indicator-mutation.mjs', // 选项组指示器守卫的变异自检（3 项）
    'settings-select-direction-mutation.mjs', // 下拉方向守卫的变异自检（3 项）
    'eraser-size-persist-mutation.mjs', // 工具粗细持久化不变式的变异自检（19 条）
    'doc-cache-id-mutation.mjs',     // 缓存 id / 大文档哈希守卫的变异自检（17 项）
    'theme-mode-mutation.mjs',       // 外观守卫的变异自检
    'toolbar-position-mutation.mjs', // 工具栏位置守卫的变异自检
    'toolbar-square-with-text-mutation.mjs', // 正方形按钮守卫的变异自检（23 项）
    'auto-update-mutation.mjs',      // 自动更新守卫的变异自检（20 项）
    'framebuffer-stress-8k-mutation.mjs', // 8K 帧缓冲守卫的变异自检（15 项）
    'framebuffer-stress-8k-reader-mutation.mjs', // 8K 帧缓冲守卫的变异自检（L2 源上限/挂起快照/预渲染预算/硬上限/模块图，7 项）
    'scroll-stress-4k-framebuffer-mutation.mjs', // 4K 快滑守卫的变异自检（14 项）
    'scroll-stress-4k-memory-mutation.mjs', // 4K 内存结构探针的变异自检（9 项）
    'oobe-appearance-mutation.mjs',  // OOBE 外观步守卫的变异自检（15 项）
    'updater-install-mutation.mjs',  // 应用内更新守卫的变异自检（38 项）
    'inapp-update-toggle-mutation.mjs', // 更新开关守卫的变异自检（9 项）
    'legacy-install-mutation.mjs',   // 旧安装残留提示守卫的变异自检（12 项）
    'gesture-tolerance-mutation.mjs',
    'gesture-damper-mutation.mjs',
    'gesture-pinch-mutation.mjs',
    'pinch-momentum-mutation.mjs',    // 批注死区 + 双指惯性守卫的变异自检（4 项）
    'move-zoom-momentum-mutation.mjs', // 移动模式缩放惯性 + 速度上限守卫的变异自检（17 项）
    'gesture-drag-tap-mutation.mjs',
    'pen-tessellator-mutation.mjs',
    'history-compactor-mutation.mjs',
    'i18n-locale-invariants-mutation.mjs',
    // 冗余/合理性探针的变异自检
    'scroll-motion-gesture-mutation.mjs',   // scroll-motion-redundancy 手势类守卫（M1/M2/M4/M5/M6）的变异自检
    'scroll-motion-page-mutation.mjs',      // M3/M7/M8/M10/R3/R8/L7 每条变异使对应探针变红
    'cache-scroll-mutation.mjs',            // cache-scroll-redundancy（C1-C5/C9/C10）的变异自检
    'render-lane-scheduling-mutation.mjs',  // 车道调度 L1-L6/L8 的变异自检
    'resume-commit-render-mutation.mjs',    // render.js 恢复/提交修复（R1/R2/R4-R7/C8/C5）的变异自检
    'overlay-geometry-mutation.mjs',        // 覆盖层几何（C7）的变异自检
  ],
  sim: [
    'doc-rotation-math-sim.mjs',
    'pdf-file-open-race-sim.mjs',
    'blackboard-overlay-align-sim.mjs',
    'blackboard-pipeline-align-sim.mjs',
  ],
  extra: [
    // 从 .workbuddy/verify/ 迁来的其余断言型脚本，均实跑通过
    'icon-refs-resolve.mjs',
    'oobe-nav-no-back.mjs',
    'oobe-option-group-reuse.mjs',
    'reader-rotation-overlap.mjs',
  ],
  slow: [
    'build-identity.mjs',            // 内部跑 cargo build，数分钟
    'build-identity-mutation.mjs',   // 14 次 cargo build
    'pdf-stream-stress.mjs',         // Rust 起真实 TCP 服务：64 并发 / 畸形 Range / token 校验
  ],
  spec: [
    // 手写触发：规格/自检查工具，不进默认套件
    '_strip-mutation-check.mjs',      // 会临时改坏 dpr-harness，跑完恢复
  ],
  legacy: [
    // 期望的是被废弃的 drawnScale/renderScale 设计（19 failed），
    // 与当前「书写时已折算进 stroke.lineWidth」的口径冲突，保留作历史记录但不跑。
    'stroke-width-invariant.mjs',
    'stroke-width-invariant-mutation.mjs',
  ],
};

const args = process.argv.slice(2);
const only = args.find(a => a.startsWith('--group='))?.split('=')[1];
const skipSlow = args.includes('--skip-slow');
const listOnly = args.includes('--list');
const jobsArg = args.find(a => a.startsWith('--jobs=') || a.startsWith('-j'));
const parseJobs = () => {
  if (!jobsArg) return null;
  if (jobsArg.startsWith('--jobs=')) return Number(jobsArg.slice('--jobs='.length));
  if (jobsArg === '-j') {
    const i = args.indexOf('-j');
    const n = Number(args[i + 1]);
    return Number.isFinite(n) ? n : null;
  }
  if (jobsArg.startsWith('-j')) return Number(jobsArg.slice(2));
  return null;
};
const requestedJobs = parseJobs();
const cpuDefault = Math.max(2, Math.min(os.availableParallelism?.() || os.cpus().length || 4, 8));
const defaultJobs = Number.isFinite(requestedJobs) && requestedJobs > 0
  ? Math.max(1, Math.floor(requestedJobs))
  : cpuDefault;

if (listOnly) {
  for (const [g, files] of Object.entries(GROUPS)) {
    console.log(`[${g}] ${files.length}`);
    for (const f of files) console.log('  ' + f);
  }
  process.exit(0);
}

function runOne(file) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [path.join('tests', file)], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let out = '';
    const cap = (chunk) => {
      out += chunk;
      // keep tail to avoid unbounded memory on noisy tests
      if (out.length > 256 * 1024) out = out.slice(-128 * 1024);
    };
    child.stdout.on('data', cap);
    child.stderr.on('data', cap);
    let settled = false;
    const finish = (code, signal, err) => {
      if (settled) return;
      settled = true;
      const sec = ((Date.now() - t0) / 1000).toFixed(1);
      resolve({ file, code: code ?? 1, signal, err, sec, out });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      finish(1, 'SIGTERM', new Error('timeout'));
    }, 600000);
    child.on('error', (err) => { clearTimeout(timer); finish(1, null, err); });
    child.on('close', (code, signal) => { clearTimeout(timer); finish(code, signal, null); });
  });
}

async function runPool(files, concurrency) {
  const results = new Array(files.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= files.length) return;
      results[i] = await runOne(files[i]);
    }
  };
  const n = Math.max(1, Math.min(concurrency, files.length || 1));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}

let pass = 0, fail = 0, skip = 0;
const failures = [];
for (const [group, files] of Object.entries(GROUPS)) {
  if (only && group !== only) continue;
  console.log('\n==== ' + group + ' ====');
  const runnable = [];
  for (const f of files) {
    if (group === 'legacy' || group === 'spec' || (group === 'slow' && skipSlow)) {
      const why = group === 'legacy' ? 'legacy design (see file header)'
        : group === 'spec' ? 'spec/self-check tool (not a regression test)'
        : '--skip-slow';
      console.log('SKIP  ' + f + '  (' + why + ')');
      skip++;
      continue;
    }
    runnable.push(f);
  }
  // Mutation tests patch the worktree; keep them sequential for safety.
  // Slow tests (cargo builds) also default to sequential.
  const groupJobs = (group === 'mutation' || group === 'slow') ? 1 : defaultJobs;
  const results = await runPool(runnable, groupJobs);
  for (const r of results) {
    if (r.code === 0) {
      console.log('PASS  ' + r.file.padEnd(42) + r.sec + 's');
      pass++;
    } else {
      console.log('FAIL  ' + r.file.padEnd(42) + r.sec + 's');
      failures.push(r.file);
      fail++;
      const tail = (r.out || '').split('\n').filter(l => l.trim()).slice(-6).map(l => '        ' + l).join('\n');
      if (tail) console.log(tail);
      if (r.err && r.err.message === 'timeout') console.log('        (timeout)');
    }
  }
}

console.log('\n==================== summary ====================');
console.log(`  PASS ${pass}   FAIL ${fail}   SKIP ${skip}   JOBS ${defaultJobs}`);
if (failures.length) console.log('  FAILURES: ' + failures.join(', '));
if (fail) process.exitCode = 1;
