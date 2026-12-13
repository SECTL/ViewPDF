# 更新日志

## 未发布（2026-12-09）

### 新增

- **自动更新（后台静默下载 + 就绪提示）**：`autoDownloadUpdate` 开启后，发现新版本即在后台下载，完成后主页入口变成「更新已就绪，点击安装」，点一下就装并重启。安装永远要用户点一下 —— 不自动退出、不自动装。
  - `autoCheckUpdate` 的口径从「启动时查一次」升级为「启动 + 每 6 小时复查一次」（`AUTO_UPDATE_CHECK_INTERVAL_MS`）。检查只发两个小请求，真正的带宽消耗在下载，而下载只在真有新版本时发生。
  - 走哪条下载路径与手动下载**同一套判据**（`resolve_update_route`）：stable + Windows + 应用内更新开 → updater（增量、下载阶段即验签）；其余 → 完整安装包落盘 `updates/`。静默的意思是「不弹窗、不要用户点」，不是「绕过安全校验」—— 地址白名单与 302 后复校验仍在 Rust 的 `url_validate_update_source`。
  - Rust 新增 `updater_download` / `updater_install_stashed`：把 plugin 的一段式 `download_and_install` 拆成「下载+验签后暂存」与「就地安装」。暂存的是**已验证的字节**，所以安装阶段不再重复下载；进程重启后暂存丢失，调用方回退到完整流程（设置面板已实现该回退）。
  - 同版本复查**不重下**：新一轮结论到达时若 `latest_version` 与已就绪的包一致，原样放回；版本变了才作废重下 —— 否则每 6 小时都会把同一个安装包重下一遍，而且会把一个已被顶替的版本留给用户装。
  - 主页入口的归属收敛为「控制器查、入口渲染」：`home-update-entry` 只负责 `#sideUpdate` 的显隐/文案/点击，`auto-update.js` 的一次检查结论通过 `apply_result` 推给它，两边不各发一次请求。`init.js` 必须先启动控制器（顺序由测试守住）。
  - 「自动下载」开启时会一并打开「自动检查」：只开前者没有任何意义，而用户会得到一个看起来开了、其实永远不触发的组合。
  - 下载失败**不吞掉「有新版本」**：回 idle 并保留 result，主页入口继续显示，用户在设置里还能手动下载。

### 变更

- **主题系统重构：删除主题包，改成三个正交维度**。旧模型一个「主题包」同时决定深浅色、背景色、图标集，切换 = 运行时再 append 一个 `<link>`（会叠加，且每次保存设置都会再 append 一次）。
  - 新模型写在 `<html>` 上：`data-mode="light|dark"`（深浅色，含跟随系统）、`data-accent="blue|…|custom"`（强调色，8 预设 + 自定义取色）、`data-toolbar-pos="right-bottom|left-bottom|bottom-center"`（阅读器工具栏位置）。唯一样式表 `src/themes/theme.css` 由 `index.html` / `oobe.html` 静态引入。
  - **`src/themes/` 下只剩三个文件**：`theme.css`、`theme.js`、`icons/`。旧的 `com.viewstage.theme.{simplify,dark}/` 整包删除，Rust 侧用户主题命令（`dir_fetch_theme` / `theme_list_user` / `theme_delete` / `theme_get_preview` / `theme_import_vst`）一并移除，`.vst` 导入能力随之取消。
  - 旧配置键 `theme` 一次性迁移为 `themeMode`（`simplify`→light、`dark`→dark，其余回落 light），迁移后从 `config.json` 删除。新键 `themeMode` / `themeAccent` / `themeAccentCustom` / `toolbarPosition` 全部放进 Rust `settings_defaults`，才吃得到 `config_validate_and_merge` 的类型校验。
  - 图标收敛到单一 `src/themes/icons/`。`theme.json` 的 icons 映射表搬进 `theme.js` 的 `ICON_ALIASES`（仍是别名解析的唯一来源，删掉它就是 6 个按钮静默空白）；「移动」→ `move-cursor` 的重定向留在解析口不变。
  - 深浅色令牌的差异（旧两份 CSS 里同一条规则写死不同 alpha / 阴影）全部收敛成 `--tint-*` / `--shadow-*` / `--overlay-scrim` 等模式差异 token：`:root` 放**浅色**值（`styles.css` 是暗色基准、本文件后加载），`:root[data-mode="dark"]` 只写差异。合并后两种模式的观感与合并前逐条对齐。
  - 强调色只有两个入口变量：`--color-brand-accent` 与 `--color-brand-accent-rgb`。自定义色由 JS 写 inline style（inline 胜过属性选择器），切回预设时必须撤掉这三个 inline 属性，否则自定义色会永久压过所有预设。
  - 深浅色 = 跟随系统 时监听 `prefers-color-scheme`：画布底色是 JS 写 inline style 的，漏掉这个监听就会出现「界面变暗了、画布还是白的」。离开 system 时摘掉监听。
  - **开关选中色统一跟随强调色**（旧亮色主题用 `--color-primary`、暗色用 accent）：这让「颜色切换」真的能改变开关观感，代价是浅色模式下开关从黑变蓝。
  - 侧边栏宽度按浅色主题的 288px 统一（旧暗色包是 270px）。

- **阅读器工具栏位置可切换**（设置 → 外观）：右下 / 左下 / 底部居中。位置规则与基础规则同在 `@layer utilities` —— 属性选择器只加特异性、不加层，放到 theme 层会被基础规则压过去，切换就没有任何效果。
  - `.dr-page-sidebar` 的 bottom 让位仍由 `_sync_sidebar_toolbar_band()` 实测工具栏上沿得出，因此换位置后必须重算（`main.js` 与设置面板的点击回调都调它）。

- **OOBE 主题步骤改为外观步骤**：原来二选一主题包卡片，现在是深浅色三选（浅色/深色/跟随系统）+ 强调色色块，两者都做即时预览（OOBE 与主窗口共用同一份 theme.css）。

### 测试

新增 4 个执行型守卫与对应变异自检：`tests/theme-mode.mjs`、`tests/toolbar-position.mjs`、`tests/auto-update.mjs`、`tests/oobe-appearance.mjs`。`tests/icon-refs-resolve.mjs` 改为按 `ICON_ALIASES` 解析后核对单一图标目录；`tests/move-cursor-icon.mjs`、`tests/fullscreen-button.mjs`、`tests/home-update-entry.mjs`、`tests/oobe-titlebar.mjs`、`tests/i18n-locale-invariants.mjs` 等同步适配新模型。

### 新增

- **加密 PDF 密码**：遇到设置了口令的文档不再直接报「导入失败」，而是弹出密码框，输对即打开。输错继续问，**不设次数上限**，直到输对或用户取消。密码只在内存里按文件路径缓存（关标签即清除），**绝不写盘**；未加密文档不会弹框（首次尝试不带密码，只有 pdf.js 抛 `PasswordException` 才问）。
  - 三处 `getDocument` 保持原样，只在 catch 里识别密码异常后转到统一入口 `main_open_pdf_doc` 重试。参数构建拆到 `pdf-password.js` 的 `build_retry_params`，**不在 main.js 里重复出现** `verbosity` / `rangeChunkSize` / `disableStream` 等字面量 —— 那会让按出现次数守卫三处 getDocument 的测试从 3 变 4 误报。
  - 取消与普通打开失败走同一个 catch，但给出各自准确的提示（`main_report_open_error`）。提示文案与 9 个语言包都去掉了「最多可尝试 N 次」。
- **文件属性（入口在主页每个文件行上）**：文件列表的每一行都有「文件属性」按钮（与星标、删除并列），展示标题 / 作者 / 主题 / 关键字 / 创建工具 / 生成器 / 创建与修改时间 / PDF 版本 / 页数 / 文件大小 / MD5，以及加密状态与 8 项权限位。阅读器工具栏与侧边栏里没有此入口，主页侧边栏也没有全局按钮。已打开的文档直接复用它的文档实例（被后台卸载时走既有重载入口恢复）；未打开过的 PDF 只为读元数据临时打开一次，关闭弹窗即销毁并清掉会话密码，不进标签列表、不写进任何缓存。Word / Excel 需先转换，提示先打开。Info 字典键名大小写不敏感（`Title` 与 `TITLE` 都见过）；PDF 的 `D:20240102123456` 转本地时间；空值统一显示「—」。
- **侧边栏双标签页（缩略图 / 书签）**：缩略图逻辑与选择器不变（`_sync_page_sidebar`、虚拟化、缩略图加载全靠它），外包一层 `dr-page-sidebar-body` 用 `[hidden]` 切换两块面板。
  - **书签**：`getOutline()` 递归渲染树，点击经 `getDestination` → `getPageIndex` 解析成 0-based 页码后跳页；多级可折叠；解析不到时静默忽略（不让一页坏掉整棵树）。
  - 不做文档内全文搜索（阅读器里没有搜索标签页，也没有 `pdf-search.js`）；主页的文件名搜索是另一回事，保留不变。
  - 侧边栏关闭统一收口到 `_close_page_sidebar`：旋转菜单的 document 监听与书签控制器都从这里清，长会话不累积。

### 优化（侧边栏）

- **侧边栏加宽并重新设计**：220px → 300px，缩略图格子从 16:9 横条改为竖版格（一页 PDF 终于能看清），页码角标移到左下角药丸，条目加了投影与悬停微抬升。
- **缩略图渲染移到渲染线程的独立车道**：宿主里新增 `_thumb_queue`（与正文队列、尺寸测量队列并列为三条车道），只吃主队列空出来的余量槽位，最多 1 个在途；正文排队时一律让路，正文到来先牺牲缩略图。滚侧边栏不再占满正文的渲染槽位，滚动/翻页掉帧随之减少。
- **侧边栏渲染分辨率下调**：缩略图按 1x 栅格化（原来是按屏幕 DPR 2 档栅格化，4 倍像素），宽度封顶 240px，格子显示放大交给 CSS。
- 侧边栏宽度、条目高度、条目间距与 JS 的 `_sidebar_item_height` 步长是一组耦合常量，测试钉死三者一致（漂了会让长文档滚动位置错位）。

### 优化（侧边栏，续）

- **「缩略图」标签改名「目录」**：9 个语言包同步（`reader.sidebar.thumbs`），只改文案不改 `data-tab`。
- **目录/书签切换移到侧边栏右侧**：标题独占左侧并可省略，标签与旋转按钮同侧，标签改为内容宽度不再均分整行。
- **缩略图加载态瘦身**：删掉每条目的无限 shimmer（动画 `background-position` 是**非合成属性**，一屏近十个条目在等栅格化时每帧重绘十几次，正是滚动卡顿的来源之一）与居中旋转 spinner；改成静态「文字行」骨架 + 条目底部一条 2px 进度条（只动 `transform`，合成器处理，不触发重绘），并尊重系统「减少动态」设置。

### 修复（缩略图加载偶发黑窗）

- **所有缩略图加载统一走单飞队列**。原先只有「活动页优先」那条闭包队列限到 1，IntersectionObserver 对 200px margin 内的十来个条目、无 IO 兜底、失败重试都直接调渲染，并发十几条链同时申请画布/位图/GPU 纹理，偶发把渲染进程拖崩（窗口黑掉）。现在四类来源全部 `_sidebar_thumb_enqueue`，`_sidebar_thumb_drain` 串行消费、按页去重。
- **生命周期作废在途队列**：关侧边栏（统一收口）、关文档、旋转时 `_sidebar_thumb_reset()` 只增代号并清去重集合；旧项由 drain 按 `item.gen` 逐条跳过（不清整条队列——旋转后新侧边栏会立刻入队，旧 drain 回到 while 时会连新项一起清掉，缩略图永不加载）。旧结果到达后直接丢弃，不再往已移除/已复用的条目节点上画，也不再申请新的画布 backing store。
- **ImageBitmap 只在 `finally` 里 close**：原先 close 只在成功分支，缓存命中、`drawImage`/`toBlob` 抛错等路径会漏位图（每漏一个就少释放一份 GPU 纹理）；现在任何路径拿到位图都保证释放。
- 新增执行型守卫 `sidebar-thumb-singleflight.mjs`（33 项，真跑队列：一批 10 条 entry 只起一条链 / 去重 / 分离条目跳过 / reset 作废且新项不被误清 / 队列及时清理 / 离场前后缓冲）+ 变异自检 21 项；`sidebar-thumb-render-lane.mjs` 的「并发收到 1」静态守卫同步换成「observer 无并发旁路」。

### 优化（侧边栏懒加载队列）

- **队列只留用户还会看的页**：入队前拒绝已分离/已渲染/已缓存的条目，并跑 `_sidebar_thumb_prune()` 摘掉滚出虚拟窗口的排队项；正在渲染的那页失效时经 `render-worker-host.cancel_thumb()` 取消 worker 侧请求（缩略图有独立的 `thumb:<pageNum>` 合流 key，正文的 `cancel_render` 取消不到它）。被主动取消的页结果到达后丢弃位图、且不再走 1.2s 重试，避免队列永远清不干净。
- **前后留空间、离场不立刻退出**：IntersectionObserver 的 `rootMargin` 从 200px 提到 480px（前后各留一页多的余量）；条目离开预留带后延迟 500ms 才撤销，期间重新进入就取消这次撤销。快速滚动反复进出边界时不会再「取消↔重排」抖动。也不再在 intersect 时就 `unobserve`（那样收不到离场事件），改为缩略图真正就位后才解除观察。

### 修复

- **大文档 MD5 异常导致的笔迹翻页还原错误**：后台哈希原先整份读进内存（192MB 时还再复制一份补齐缓冲），多标签并发偶发失败 → `file_md5` 永久为 null → 批注缓存 id 退化成 `index_N`，标签顺序一变就读到别的文档的笔迹。
  - Rust 改为 1MB 分块读取 + 增量 `Md5::update`（常量内存），读失败短重试一次；前端在失败时再试一次，仍失败才放弃。
  - 缓存 id 在 md5 缺失时改用**归一化文件路径的稳定哈希**而非标签序号；打开时锁定，md5 迟到不改，并把 md5/path/index 候选存下来供加载兜底，命中后切回同一份缓存，不产生两份分裂的批注。

### 测试

新增 3 个执行型守卫 + 1 个变异自检：`tests/pdf-password.mjs`（不弹框 / 问一次 / 连错 10 次仍可解开 / 取消 / 会话缓存）、`tests/doc-info.mjs`、`tests/outline.mjs`、`tests/pdf-view-features-mutation.mjs`（12 项变异）。文件属性从主页侧边栏改为每个文件行的入口，改为 `tests/file-properties.mjs`（入口位置 + 真实执行：已打开复用 / 未打开临时开销毁 / Word 提示 / 取消不误报）与 `tests/file-properties-mutation.mjs`（12 项变异）。MD5 / 缓存 id 修复另加 `tests/doc-cache-id.mjs`（执行选 id + 哈希重试）与 `tests/doc-cache-id-mutation.mjs`（9 项变异）。侧边栏改动另加 `tests/sidebar-thumb-lane-res.mjs`（33 项：车道隔离 / 正文优先 / 抢占 / 降分辨率 / 宽度步长一致）与 `tests/sidebar-thumb-lane-res-mutation.mjs`（12 项变异）；`render-cancel-exec`、`large-doc-harness`、`native-file-io`（`main_get_pdf_source` 计数 3 → 4，第四条来自文件属性入口）、`perf-tier-mutation`、`large-doc-mutation` 的锚点同步适配。`fullscreen-button.mjs` 的 click 绑定守卫从宽泛的 `addEventListener('click')` 收紧到 `fs_btn.addEventListener`（旁边新增按钮会让宽泛正则漏掉「删掉绑定」的变异）；`native-file-io` / `open-stress` / `worker-source-bytes` / `pdfjs-assets` / `sidebar-page-follow` 等 8 个既有守卫的锚点与计数同步适配新结构。

### 修复（多指手势污染笔画）

- **两指缩放时画出细线**：`inputMove` / `inputUp` 不区分是哪根手指，第二指的每次移动都被写进同一笔画（`last_x/last_y` 共享，于是在两指之间来回连线），第二指抬起还会直接收笔；pinch 起手时这段混合笔画又被 `_submit_stroke()` 真正提交进历史。现在笔画与拖拽各自归属于起手的那根指针（`_strokeFingerId` / `_dragFingerId`，小黑板为 `_stroke_pointer_id`），其它指针的 move/up 一律忽略。
- **绘制时误触不再打断笔画**：起笔超过 100ms（`PINCH_IGNORE_NEW_FINGER_AFTER_MS`，定义在 `gesture/tolerance.js`）后落下的手指被标记为忽略，直到抬起：不缩放、不打断笔画、不挡住后续起笔；100ms 内的第二指仍按双指手势处理（此时笔画最多一个点）。`PinchZoomSourceV2` 新增 `blockStart` 与 `pointerFilter` 两个接入口。
- **批注模式两指缩放增加启动距离**：两指间距相对初始值变化不足 40px（`PINCH_ANNOTATE_SCALE_ARM_PX`）前只平移、不缩放，超过后才从当前间距平滑开始；移动模式不受影响（启动距离为 0）。
- **双指惯性速度改为两指分别取样再平均**：此前用画布位置估速度，缩放时画布会因锚点变化而移动，纯缩放松手也会被甩出去。现在每根手指各自归一化并平滑，再取平均（两指反向张开互相抵消、同向平移即平移速度），且**最后一根手指抬起时才补上惯性的启动点**（两指通常先后抬起，pinch 在第一指抬起时就已结束，旧实现几乎永远触发不了双指惯性）。
- **翻页动画期间不再提前释放旧页画布**：动画是 360ms 的 CSS 插值，而可见性扫描用的是落点逻辑位置 —— 第一帧就把「起点可见、落点不可见」的旧页判 hidden 并立即摘掉画布，旧页在滑出途中变白。现在动画期间只累积可见集、不回收，动画结束的补扫统一处理。
- **翻页时不再跳过位图留档**：原先运动期一律跳过 `createImageBitmap` 回读；但翻页动画期间主线程是空闲的，而翻回上一页很常见。现在只在连续滑动（`_dr_renders_paused`）时跳过，翻页照常留档，翻回零栅格化。
- 新增执行型守卫 `tests/reader-multitouch-stroke.mjs` 与变异自检（13 项）；`gesture-pinch` / `blackboard-stroke-shift` 同步扩展。

## v0.4.0（2026-10-04）

### 新增

- **长文档的 DOM 虚拟化策略重做**：滑动卡顿的来源不是渲染慢，而是**滑到未挂载区才现场建 DOM**。挂载窗口一次开到**前后各 50 页**（原按性能档位分 3/6/8，现三档统一）；**超过 100 页才启用虚拟化**，短文档全部页面常驻。
  - **包裹常驻数三档统一 50，不再分档**。这一项控的是*空壳 DOM* 数量，渲染资源由 `raster_max_dev_w` / `*_keep_distance` / 缓存字节数决定；分档意味着低配机在滑动中重新体验同一卡顿。代价是常驻 DOM 从约 17 个变成约 101 个 —— `content-visibility: auto` 让不可见页不绘制，但 DOM 内存与样式计算是实打实的。
  - **「大于 100 页」这条阈值此前根本不存在**：`window.state.domVirtualize` 全项目零写入点，虚拟化恒为开启、「非虚拟化」整条分支是死代码。而首屏批量构建范围 `K = 2` 又是无条件的 —— 只建 5 个、其余既不建也不卸载，永远停在 `page_element = null`，而可见性扫描在非虚拟化模式下会跳过它们。所以这不是加个 `if`，得先把这套布局修活：非虚拟化时首屏建全部页。
  - **距文档末尾 ≤3 页时尾部全部挂载**（新增 `_in_mount_window`）。对称窗口在末端会失效：`active ± N` 而 `active` 最多到 `total - 1`，越接近末尾窗口越盖不住用户正在看的内容 —— 恰好在最该有内容的地方越来越空。
- **连续移动期间不再挂载视口外的 DOM**：拖拽 / 滚轮 / 惯性 / 捏合 / Ctrl+滚轮期间现场建 DOM 是滑动卡顿的主源。现在连续移动期内挡住视口外的挂载，停手 100ms 后自动追平（`_check_page_visibility` 每帧都在跑，不需要额外定时器唤醒）。
  - 只挡**视口外**：可见页必须挂载，否则内容没地方显示。距文档末尾 ≤4 页时仍放行，否则滑到最后必然白屏。
  - 状态续期挂在 `_dr_mark_render_gesture` 一处，而不是在 5 个平移输入源分别打戳 —— 程序化翻页走 `_dr_sync_transform(true)` 根本不经过前者，各输入源分别打戳会把翻页误判成「仍在滑动」。
  - 静默期 100ms 与渲染暂停窗口 120ms 刻意分开：两者回答不同问题，动任一个都会牵连另一套管线。
- **设置 → 应用设置新增「移动工具使用光标图标」开关**，开启后文档阅读器与小黑板工具栏的「移动」按钮改用 Windows 箭头光标造型图标（白填充 + 黑描边）。默认关闭 —— 升级即变样会让人以为图标坏了。
  - 字形来自 **[Fluent System Icons](https://github.com/microsoft/fluentui-system-icons) 的 `Cursor` 24 filled**（MIT，© 2020 Microsoft Corporation），SVG 内已注明出处。**本条此前记的是「图标是自己画的，因为 Windows 官方光标是 `.cur` 二进制、流传的 SVG 复刻许可不明」—— 那条理由已不成立**：Fluent System Icons 提供了许可明确的同款箭头光标，于是手绘版本被替换。字形之外的处理不变：24×24 viewBox、白色填充 + 黑色描边、`stroke-miterlimit` 保住尖角。
  - **双色而非 `currentColor` 单色**是刻意的，且**继续保留**：光标的辨识特征就是白填充黑边，单色光标缩到 16px 只剩一个看不出形状的轮廓。而白 + 黑这一组在浅色与深色两套主题下都清晰 —— 换字形库不改变这个取舍，只换路径数据。
  - 开关落在 `theme_fetch_icon_path` —— 所有 `<img data-icon>` 的唯一解析口 —— 而不是去改按钮上的 `data-icon`。`drBtnMove` 与 `bbBtnMove` 是两处独立创建的 DOM，且小黑板工具栏是懒加载的，只有「谁用 `data-icon="move"` 都自动跟随」这一种写法不会漏。
  - 重定向是**精确匹配且幂等**：`startsWith('move')` 配上拼接输出会把 `move-cursor` 变成 `move-cursor-cursor`，图标变空白，而且只在开关打开后出现。
  - setter 内部会 `theme_load_icons()` 刷新已插入的 `<img>`，所以切换立即生效、不必重启；否则「下次刷新」可能永远不来（黑板工具栏用户不一定打开过）。
  - 配置键 `moveCursorIcon`，放进 Rust `settings_defaults` 才吃得到 `config_validate_and_merge` 的 bool 类型校验。9 个语言包补 `settings.moveCursorIcon`。
- **文档阅读器工具栏新增「全屏」按钮**，点击在**窗口系统全屏**与窗口模式之间切换（等同 F11，独占整块显示器、隐藏系统标题栏）。设置 → 应用设置新增「显示全屏按钮」开关控制该按钮的显隐，**默认显示**。
  - 做的是系统全屏而不是「隐藏标题栏的沉浸模式」：后者要另做一套布局显隐、与侧边栏让位高度（`--dr-toolbar-band`）和标题栏锚点 `--app-titlebar-h` 缠在一起，而系统全屏由窗口管理器负责，页面布局一行不用改。
  - **`setFullscreen` 需要 `core:window:allow-set-fullscreen`，而它不在 `core:window:default` 里**（官方 window 命名空间文档：default 只放开 getter 与 `is*` 查询，每一个改变窗口的方法都要自己的权限）。漏掉这条权限时调用被 ACL 拒绝，症状是**按钮点了毫无反应、控制台只有一条被 catch 掉的 warn**。
  - **切换是「读当前态再置反」，不是无脑置 `true`**：全屏还能被系统途径退出（Win+↑、任务栏右键、其它窗口的全屏菜单），按钮必须能把它关回去。`main_toggle_fullscreen` 回传**实际结果**而非乐观值 —— 权限缺失时 `setFullscreen` 会 reject，此时若让图标写死「已进全屏」，用户再点一次是「再次进入」，于是永远出不来。
  - **状态同步靠 `isFullscreen()` 轮询，而不是事件**：Tauri v2 的 JS 侧 `Window` 只有 `onCloseRequested` / `onDragDropEvent` / `onFocusChanged` / `onMoved` / `onResized` / `onScaleChanged` / `onThemeChanged`，**没有全屏事件**。所以挂在 `onResized` + `onFocusChanged` 上。Windows 上进出全屏都会改窗口尺寸并伴随焦点变化，「系统途径退出全屏」走的是同一套 resize 通知，图标不会滞留在退出态。
  - 同步带**代次令牌**：`onResized` 在拖窗口/缩放时高频触发，`isFullscreen()` 是跨进程 IPC，慢回包后到会覆盖新状态 —— 表现为刚进全屏图标又跳回「进入」。
  - 进入/退出两枚图标取自 **[Fluent System Icons](https://github.com/microsoft/fluentui-system-icons)** 的 `Full Screen Maximize` / `Full Screen Minimize` 24 filled（MIT，© 2020 Microsoft Corporation），两套主题各存一份相同副本。选 filled 而非 regular：工具栏按 18px 渲染，regular 的细边在这个尺寸偏虚，而工具栏现有图标（`move` / `pen` / `eraser`）也一律是实心。
  - **只把 `fill="#212121"` 换成 `fill="currentColor"`**，其余路径数据逐字照抄。Fluent 原素材是钉死的近黑色，直接搬进主题图标目录会在深色主题上几乎看不见 —— `.toolbar-btn img` 上有 `filter: none !important`，图标颜色完全来自 SVG 自身，没有任何 CSS 兜底。
  - 进入/退出两枚图标常驻 DOM、靠 CSS 二选一（与标题栏最大化 ▢/❐ 同一套路）。16px 的角括号用户看不出当前点了是进还是退，所以 `title` / `aria-label` / 工具栏文字都跟着状态换。
  - `_create_toolbar` 里补了一次 `theme_load_icons()`：主题图标是启动时扫全文档 `[data-icon]` **一次性**加载的，而阅读器工具栏是 `documentReaderManager.init()` 里现建的（晚于那次扫描）。不补这一次按钮图标会停在**无 src 的空白** —— 两枚 `<img>` 靠 CSS 二选一，缺 src 的那枚永远画不出来。
  - 开关的缺省方向是**显示**，与 Rust `config_fetch_default` 的 `showFullscreenButton: true` 同向。写成 `=== true` 的话，升级前的老配置（没有这个键）与「用户主动关掉」无法区分，所有人打开就发现按钮不见了，而他们从没碰过这个开关。
- **beta 构建会在设置页内容区顶部显示一条常驻警示横条**：「此版本可能会不稳定，请不要在正式环境中使用！！！」并附当前构建的 tag（如 `v0.3.1-Bata3`）。只有预发布构建可见，正式版完全不显示。
  - 横条是 `.sp-content` 的第一个子元素，刻意**不是** `.sp-page` —— 那些靠 `display` 随当前页切换，而「你在 beta 上」与当前页无关，必须常驻。
  - 先做过一版放在侧栏「关于」上方，但侧栏只有 220px，塞一条带版本号的横幅既挤窄导航、又要靠缩窄自己才塞得下；移到内容区后按页面内容的宽度铺开即可。
  - 样式用 `color-mix` 而非硬编码，`--color-warning` 淡染 14% 做底 + 同色 45% 做边框，两套主题自动自适应。文字用 `--color-ink` 而非 `--color-warning` —— `#f59e0b` 在浅色主题卡片底上只有约 2:1 对比度，13px 小字读不清。
- **「关于」页的版本号在预发布构建下显示 tag 原文**（`v0.3.0-Bata2`），正式版仍显示 Cargo 版本 `0.3.0`。**不是无条件显示 tag** —— 那样所有正式版用户的版本号会凭空多出个 `v` 前缀。
- **新增 `ViewPDFDev` 构建身份覆盖命令**（webview 控制台可用，纯前端）：`ViewPDFDev.setVersion('v0.3.1-Bata3')` / `clearVersion()` / `getVersion()` / `isOverridden()`。用来在正式版构建里预览「只有 beta 才出现」的界面，以及验证更新判定逻辑，不必改 Cargo 版本重新打包。设置面板若已打开会立即刷新。
  - 只存在于内存，不写配置、不落盘，重启即失效 —— 持久化等于给发行版埋一个「用户会误触发的假版本号」，而假版本号会一路影响更新判定。
  - **不影响遥测**：`reportVersion` 仍直接调 `app_fetch_version`，不经过覆盖入口。否则开发期每次预览都会往服务端上报假版本号，把版本分布统计搅乱。
  - 覆盖出来的 `version` 填**核心版本**（`0.3.0`）而非带后缀的全串，与真实 beta 构建的 `AppBuildInfo` 形状一致 —— 否则预览出来的行为和真 beta 不一样，预览就失去意义。
  - 非法输入**抛错**而非静默忽略：控制台里敲错一个字符却毫无反馈，下一步只会去怀疑别处。
- **构建通道改由 `src-tauri/build-info.json` 显式声明**（与 `build.rs` 同级）：
  ```json
  { "prerelease": false, "beta": 0 }
  ```
  `prerelease:false` → tag 固定为 `v{Cargo 版本}`；`prerelease:true, beta:N` → `v{Cargo 版本}-BataN`。`VIEWPDF_BUILD_TAG` 环境变量仍然优先，留给 CI 一次性覆盖。
- **更新页的「更新通道」下拉移到下载按钮下方，并收窄为标签与下拉并排的一行**：原先它贴在页面顶部、占满 520px 三行堆叠，一进更新页最显眼的就是这个控件，而它只是次要设置。视觉重心现在回到「有没有新版 / 要不要下载」上。控件宽度由页面的 520px 收到 300px，标签「更新通道」与下拉同一行，说明文字仍整行独占（用 `flex-flow: row wrap` + `flex-basis: 100%`，不加包裹元素）。下拉的 `min-width: 0` 是必需的 —— 父级变成 flex 行之后，没有它 flex 子项的 min-content 宽度会顶破容器，窄块反而被撑成宽块。检查更新的动画也一并移到下载按钮正下方，顺序现为 应用信息 → 横幅 → 更新日志 → [下载按钮] → [检查更新动画] → 下载进度 → [更新通道]。- **工具栏文字提示开关加入 OOBE，独立成一步，排在「窗口标题栏」之后**（第 8 步，引导流程共 11 步）。补 `oobe.toolbarText` / `oobe.toolbarTextDesc` 步骤标题与 `settings.toolbarTextHint` 说明文案（9 个语言包）。同样不做即时预览 —— 引导窗口没有主工具栏，`init.js` 在下次启动时经 `theme_set_user_toolbar_text` 应用。
  - 兜底方向与标题栏开关**相反**：Rust `settings_defaults` 里 `macosTitleBar: true` 而 `showToolbarText: false`，所以元素缺失时前者回落 `true`、后者回落 `false`。没有统一的「安全方向」，不变式是「回落各自的 Rust 默认值」，验证脚本直接读 `lib.rs` 比对，而不是信任写了两次的常量。
  - `importConfig` 接住导入配置里的 `showToolbarText`，理由同 `macosTitleBar`。
- **macOS 样式标题栏开关独立成一步，排在「检查更新」之后**（原挂在「外观」步里）。补 `oobe.titleBar` / `oobe.titleBarDesc` 步骤标题与 `settings.macosTitleBarHint` 说明文案（9 个语言包）。不做即时预览 —— 引导窗口本身无边框，没有标题栏可供预览。
  - 新增 `STEP` 步骤下标表，`STEPS` 由它派生。**别在别处写裸数字**：插入这一步时，
    散落的 `doTransition(7)` 从「去完成页」变成「去标题栏页」—— 数字一模一样、含义变了，
    且不抛任何异常。已把全部跳转目标改成具名常量。
  - 更新检查的各出口（已是最新 / 检查失败 / 稍后再说 / 跳过检查）改为落到标题栏步而非
    直接跳完成页，否则新步骤会被静默跳过，表现为「这一步没出现过」。`STEP.complete` 现在
    只能由安装失败重试进入。
  - `gatherStepData` 在元素缺失时回落 **true** 而非 false：没碰过这个开关的用户不该被静默改成 Windows 经典样式。
  - `importConfig` 接住导入配置里的 `macosTitleBar`：`mergeSettings` 里 OOBE 显式管理的键会**覆盖**导入值，不接住的话导入 `macosTitleBar:false` 的旧配置会被静默改回默认，且界面上看不出发生过任何事（同 `renderPerfTier` 的处理）。
- **更新通道（正式版 / 预发布版）**：设置 → 更新页顶部可切换通道，切换后立即按新通道重新检查。OOBE 的检查页固定走正式版 —— 预发布是「主动选择」，不该在首次设置流程里把用户推到测试版上。当前构建是预发布时会在版本号旁显式标注（预发布构建的 Cargo 版本与正式版完全相同，都是 `0.3.0`，不标出来测试版用户看不出自己跑的不是正式版）。9 个语言包同步补齐。
- **更新数据源切到 SECTL 分发接口**（`/api/software/latest-tag` + `/api/software/distribution`），**不再由客户端直连 GitHub API**：既避开 GitHub 限流，也避开国内直连不通的老问题；下载优先走服务器镜像（stk），并会计入 `server_download_count` 统计。版本比较、选包、下载地址构造全部挪到前端纯函数 `update-resolve.js`（Rust 只留传输与信任校验），因此可被验证脚本真跑。更新日志改从 `versions[].changelog` 取。分发查询用平台的 **Client ID**（`6a48ced10013cdd594f8`）而非遥测的平台 ID —— 实测传遥测那个会拿到 HTTP 200 + 三个空数组，不报错，症状是「永远提示已是最新」；`?projectSlug=` / `?projectId=` 服务端根本不过滤，已在代码注释与验证脚本中钉死。
- **版本使用统计上报**（`POST /api/stats/version`）：按**软件安装**（`device_uuid`）去重上报当前版本号，各版本软件数之和即平台去重后的安装总数（此前该接口完全没接，版本分布页长期空白）。每次启动报一次，**不进周期心跳** —— 心跳是在线口径、版本是安装口径，混在一起会把 `report_count` 变成在线时长的代理指标。版本号剥 `v` 前缀并夹到服务端 1–64 字符上限，空值不上报。

### 修复

- **在文档阅读器里放大后画线，画出来的线在屏幕上明显更粗、长宽比也失真**：笔迹坐标在 `inputMove` 里已经按 `dr_cached_inv_scale` 折算成文档坐标，而线宽一直是配置原值 —— 两者不同步。同样划 100px，scale=1 时屏幕上是 100×5，scale=2 时是 100×10。现把 `lineWidth` / `eraserSize` / `current_line_width` / `last_line_width` 以及 `_save_stroke_point` 里每点重置的预览宽一并按同一个 `inv_scale` 折算。
  - **三方证据表明这本来就是原设计**：渲染器 `stroke-renderer.js` 的文件头注释写着「线宽在书写时已按当时的缩放折算进 `stroke.lineWidth`，渲染侧不需要再乘缩放」；它还原 eraser 尺寸时用的是 `eraserSizeRaw / stroke.scale`；而小黑板 `drawing-engine.js` 的同名方法本来就写着 `* inv_scale` —— 三者里只有阅读器漏了。
  - 顺带把 `stroke.scale` 从硬编码的 `1` 改成真实书写缩放。此前该字段形同虚设，渲染侧的兜底路径永远算出未折算的原值。
  - `eraserSizeRaw` **保持不折算** —— 它是折算前的原始值，渲染侧要靠 `eraserSizeRaw / scale` 把它还原回来；跟着折算会让那条兜底路径算出另一个值。
  - 橡皮擦的屏幕提示框尺寸**不变**：它用 `cached_draw_line_width * dr_scale` 得屏幕像素，而实际擦除直径 = `eraserSize（文档单位）× scale`，折算后两者仍严格相等。**橡皮擦的视觉尺寸从「随缩放变化」变为恒定**，与笔的粗细一致。
  - **历史笔迹不受影响**：折算只作用于新画的笔画，已保存的数据一个字节都没动。
- **DOM 挂载门控曾漏掉紧急预渲染泵自己的预挂载循环，导致「滑动时不加载 DOM」在滑动路径上完全落空**：泵有两条产出路径 —— 手势期直调 `_render_pdf_page_direct`、另有独立的每帧 1 页预挂载循环 —— 两条都**不经过** `_prerender_page`。门控只加在 `_prerender_page` 上时，它恰好在滑动期间（也就是它唯一存在的理由）不起作用。
- **`domVirtualize` 曾是一个零写入点的死开关**：条件恒为真，13 处 `_dom_virtualize()` 守卫服务的是一个永不执行的分支。运行时开销可忽略，真正的代价是它让「非虚拟化」看起来是受支持的，于是 `K = 2` 无条件生效也不显得错。
- **在 PDF 纸张以外的灰色留白上拖动，文档完全不动**：`inputDown` 拿到指针事件后先 `closest('.doc-reader-page')`，**没命中就直接 `return`** —— 于是纸张以外既不切页也不进拖拽分支，鼠标按下去毫无反应，看起来像程序卡住。改后留白区作为「抓手」平移文档，与浏览器内置 PDF 阅读器一致。
  - **与工具模式无关**。默认模式恰恰是批注（`draw_mode` 初值 `comment`），而批注 / 橡皮在页面外本就没有可作用的对象 —— 若只在「移动」模式下生效，用户在默认状态下依然滑不动，等于没改。
  - 不是功能回退：「页面内起笔、拖出页外」走的是 `inputMove` 的越界自动提交，不经过这一段；而页面外起笔本来也落不到任何页上，改前是纯粹的无响应。
  - 页面外起手**不切页**、**不刷页码/按钮**、**不起笔**，与页面内行为各自独立。
  - 顺带把两个起手分支里那 10 行完全相同的锚点/速度初始化抽成 `_dr_begin_pan(ev)`：两处必须字面相同，锚点算错会让文档在按下瞬间跳一下，而用户在页内页外根本分不出自己在哪，这种差异会显得像 bug 而不像实现细节。
  - 滚轮本来就绑在滚动容器上（覆盖整个可视区），页面外已能响应 —— 验证脚本把这条钉住防回归。
  - 抽出 `page_data` 后发现批注分支仍在引用它，而它在命中块里已是块内 `const`（会 `ReferenceError`）；改为按 `active_page_index` 重新取，并顺手补上 `?.`。
- **构建通道曾靠 `git describe --exact-match` 反推，漏 tag 时会把 `-Bata2` 悄悄变成正式版 `v0.3.0`**：那要求必须从打了 tag 的提交构建，而漏了**不报任何错** —— beta 用户以为自己在正式版，正式版用户又被提示「你在 beta 上」，两头都错，而控制台干干净净。现改为 `build-info.json` 显式声明（见「新增」）。**声明错了会让构建直接失败**（`beta: 0` 配 `prerelease: true`、JSON 语法错、字段缺失、文件缺失），刻意不做「回退成正式版」—— 把一个没填好的 beta 声明当正式版发出去，代价比构建失败大得多。
- **`ViewPDFDev` 曾只在消费方被间接加载，导致控制台里 `ViewPDFDev is not defined`**：设置面板与更新模块都是懒加载的，应用刚启动时模块压根没被 import 过 —— 而启动后立刻在控制台改版本恰恰是它唯一的使用场景。现由 `init.js` 侧载导入，全局从启动起就在。
- **更新页的下载按钮随状态出现/消失，把下面的控件顶得上下跳**：按钮由 JS 切 `display`，而检查更新的动画紧跟在其下。现给按钮所在行加 `min-height: var(--btn-height, 40px)` 预留，三种状态（「检查更新 / 已是最新 / 有新版」）下位置完全一致。用同一个 `--btn-height` 而不是写死 40px —— 按钮高度可被主题改，写死就会在改过该变量的主题下重新错位，而这种错位只在特定主题下出现，默认主题上肉眼根本发现不了。
- **`settings_load_version()` 里两行从未生效的代码**：`getElementById('currentVersion')` / `'latestVersion'` 在全项目任何标记里都不存在，`if (el)` 恒假。已删。顺带把版本号与预发布横幅原本各自的两次 IPC 合并为一次查询 —— 它们问的是同一个问题，拆开不仅多一轮往返，还留下「两处读到不同结果」的空间。
- **更新检查从来没有真正成功过一次 —— 用户看到的始终是「检查更新失败」**。三个 bug 串在一条链上，任何一个单独存在都不会暴露：
  1. **返回值形状与调用点对不上（界面症状的直接来源）**。`checkForUpdate` 返回的是结果对象本身 `{has_update, channel, ...}`，两个调用点（OOBE 与设置面板）却都写 `const { result } = await checkForUpdate(...)` —— 解构出来的 `result` **恒为 `undefined`**，而两个 UI 都有 `if (!result) → 检查失败`，于是每一次检查都被判成失败。`has_update` 分支、下载按钮、更新日志整片代码从接入 SECTL 接口那天起就是**死代码**，从未执行过。
  2. `latest-tag` 的 `repo` 参数用了 `encodeURIComponent`，把 `SECTL/ViewPDF` 编成 `SECTL%2FViewPDF`。服务端拿这个字符串直接比对已配置的仓库、**不解码**，于是查不到，返回 `404 "Software project or GitHub repository is not configured"`。同一时刻 A/B 对照 4 轮全一致：`%2F` → 404，字面斜杠 → 200 `latest.tag=v0.3.0`。现改用 `encodeURI`（保留 `/`）。
  3. 就算前两个都对，`latest-tag` **对两种完全不同的事都返回 404**：通道真的没版本（body 带 `channel` / `project` 字段）与查询本身失败（body 没有这两个字段，只有 `error_description`）。旧代码「非 2xx 一律按该通道没版本处理」—— 这条容错本身不错，错在它同时把**服务端故障**也归到了「没版本」，于是一旦真出故障，用户会看到一句绿色的「你已是最新」。现由 `probe_channel` 三态判定（ok / empty / error），故障一律抛出、UI 弹红色横幅并带上服务端给的原因；判据取 `channel` 字段在不在，而不是匹配 `error_description` 文案（文案服务端随时可改，字段结构不会）。
  - 修复后用真实接口响应端到端复跑：0.2.5/Windows → 正确提示 v0.3.0 并选中 `.exe`（不是 `.msi`）、候选链三条齐全；0.2.5/Linux → AppImage；已是 0.3.0 → 确实是「已是最新」；预发布构建在正式通道不被要求重装；预发布通道 → 「该通道无版本」（v0.3.0 比 Bata2 新，属正确结果）；服务端查询失败 → 红色横幅并显示 `Software project or GitHub repository is not configured`。
  - 第 1 条是纯函数层的测试**原理上抓不到**的 —— 它跨在「函数返回值」与「调用点解构」之间。为此给 `checkForUpdate` 加了 `opts.invoke` 注入缝（默认仍走 `window.__TAURI__`），函数本身现在能被真跑：正常 / 已是最新 / 通道空 / 查询失败四种路径都实跑一遍，逐个比对返回值字段与「调用点不能解构它」这条守卫。原先那组只能验控制流的正则守卫相应退位。
  - 第 3 条与之前修过的「传错 ID 导致 `distribution` 返回 200 + 空数组」是**同一类错误**：把服务的失败当成业务结果。URL 构造与三态判定一并从 `update.js` 挪进纯函数 `update-resolve.js`（原先 URL 在 `update.js` 里，node 跑不到，所以从未被测过），两份 404 响应**原样**钉进测试夹具（不是编的）。
- **设置面板里两个开关在 6 种语言下显示为字面量 `settings.macosTitleBar` / `settings.toolbarText`**：`i18n.format_translate` 找不到键时**返回键本身**，而这两个标签只有 zh-CN / zh-TW / en-US 三个语言包有 —— de-DE / es-ES / fr-FR / ja-JP / ko-KR / ru-RU 的设置面板那一行直接显示 `settings.toolbarText` 这样一串英文标识符。不报错、不空白、不崩，只是难看，因此此前一直没人发现。6 个语言包补齐。
- **遥测心跳一直是 `400 invalid_client / Platform not found`**：上报用的 `platform_id` 一直是服务端规范的**平台 ID**，而 `POST /api/stats/online` 只认 **Client ID** —— 于是每次心跳都被拒。之所以长期没被发现：`POST /api/stats/version` **两种 ID 都收**（还会静默归一到平台 ID），版本上报一路绿灯，看起来"统计在工作"，实际上在线人数、并发峰值、地区分布三张表的数据源一直是空的。现：SECTL 身份标识收敛到 `src/modules/sectl-client.js` **单一常量**，客户端一律发 Client ID；平台 ID 只作为服务端规范 ID 记录在注释里，不再有可发送的副本。分发接口此前也有同样的问题（传平台 ID 会拿到 200 + 三个空数组），一并修掉。
- **IP 归属地兼底长期失效**：ipapi.co 现对**所有**客户端返回 Cloudflare 挑战页（`403 Just a moment...`），浏览器 UA、默认 UA、自定义 UA 结果完全相同，非浏览器客户端已拿不到 JSON —— 之前每次启动都在发一个必然失败的请求，兼底形同虚设。现换成 freeipapi.com（HTTPS、无需 key、返回国/省/市名称），Rust 域名白名单同步收窄（移除已死的 ipapi.co，新增 freeipapi.com，并给 GET 加上 `https_only`）。freeipapi 把区名塞在市名括号里（`"Jinrongjie (Xicheng District)"`），新增 `splitCityDistrict` 拆开，否则 city 与 district 会是同一个字符串。
- **预发布版永远不会被提示更新**：旧版本比较用 `parts[2].parse::<u32>()`，遇到 `v0.3.0-Bata2` 的 `"0-Bata2"` 直接解析失败 → 整个比较返回「无更新」，界面上看不出任何异常。现按标准 semver 优先级实现（含预发布段逐段比较、正式版高于同核心预发布）。
- **选包靠数组顺序碰运气**：Windows 下 `.exe` 与 `.msi` 同时存在且都是 Windows/x64（服务端 `download?os=Windows&arch=x64` 实测返回 `409 ambiguous_package`），旧 `findAsset()` 用 `assets.find(正则)` 取首个匹配，今天拿到 `.exe` 纯属运气。现改为确定性打分（版本 tag → enabled → os → arch → 扩展名优先级 → primary_file），并保证 `os=通用` 的通用包不会压过平台专用包。
- **「已是最新」时可能展示错版本的更新日志**：旧实现取当前版本的 Release 说明，而该说明要额外发一次 GitHub 请求；取不到时界面空着。现统一从 `versions[].changelog` 按**当前版本**精确匹配，取不到就留空 —— 不会拿最新版的说明冒充。
- **统计一直是接近 0：心跳从来没发出去过**。在线数按「最近 5 分钟内有过心跳」判定，而客户端只在 OOBE 完成后延迟 3 秒上报**一次**；而 OOBE 窗口紧接着就 `oobe_submit_complete` → `app_restart`，进程连同定时器一起没了，那一发必然丢在重启里。5 分钟后全部设备一律被判为离线，`online_count` / `peak_online` / `daily-metrics` / `region-distribution` 一起塌 —— 控制台看着像「没人用」，实际是没人发心跳。现：
  - 调度移到主窗口 `init.js`（重启后 `oobe_check_active` 已为 false），启动即发一次，之后**每 4 分钟**一次；
  - **4 分钟而非文档建议的 5 分钟**：周期一旦等于窗口即零余量，`setInterval` 漂移叠上请求 RTT，相邻两次上报的实际间隔必然超过窗口，设备每个周期末尾都被判离线一小段，折算成在线时长系统性偏低、并发峰值跟着塌。留 20% 余量（4min × 1.2 = 288s < 300s）；量级 900 次/天，限流阀 120 次/分钟，余量极大。
  - 在途闸：上一次心跳未回时跳过本 tick，慢请求不会堆叠成打爆服务端的请求串。
  - `_tick_inflight` 在 `finally` 里清：一次失败不会变成「此后再也不会有心跳」。
  - 设置面板切换遥测开关立即生效（关 → 清两个定时器并取消尚未发出的启动上报；开 → 补一次上报，不必重启应用）。心跳内部每次重读开关，事件丢了最多延迟一个周期，不会漏发。
  - 开关判据上移到 `telemetry_post`（唯一发包出口，`reportOnline` 与 `reportVersion` 都走它；原来只有 `reportOnline` 有这层，加接口时必漏）。
  - 心跳请求体不再整体打进控制台（原来每次把 `device_uuid` + IP + 地理留在日志里）。

### 安全

- **更新下载的域名白名单从「仅 GitHub」扩到四源，并补上重定向落点校验**：下载产物随后会被 `update_install_release` **执行**，这份名单就是信任边界。原实现只校验初始 URL —— 初始地址在白名单里、302 照样能把二进制送去任意主机，等于把 302 当成白名单后门。现初始 URL 与**跟随重定向后的最终 URL** 都过 `url_validate_update_source`（`appwrite.sectl.cn` / `stk.sectl.cn` / `gh-proxy.com` / `github.com`，镜像前缀单独拆出来校验内层域名）。候选链里任一条不合法即整体拒绝，不做「跳过坏的继续下」。

- **惯性滑动（阅读器 / 小黑板拖拽平移）**：move 模式拖拽平移松手后，按手势末速度继续滑行并指数减速自然停住（猛甩约滑行 1 秒、轻抛约 0.6 秒），滑行中撞到可移动边界即停。基础设施（速度估计 / 惯性 tick / 边界处理）首提交起就存在但一直被 `momentumEnabled: false` 关闭、小黑板入口被掏空，本次启用并重做了手感的两个根子：
  - **速度估计按时间归一化**：原先按「每次输入事件的位移」估计速度，事件频率不同（鼠标轮询率 / 触屏 60Hz / 手写笔）会得到完全不同的甩动距离；现折算为「每 16.7ms 的位移」再做 EMA 平滑，三种输入手感一致。松手前停顿 >120ms 视为无意甩动，不触发惯性。
  - **减速与位移帧率无关**：原先摩擦系数按帧写死（0.85~0.65/帧，衰减极快且 120Hz 屏上滑行距离减半）；现改为 `v *= 0.94^(dt/16.7)` 的指数衰减 + 位移按 dt 缩放，任何刷新率下滑行轨迹一致。滑行结束仍走原有空闲结算（`_dr_apply_scale` + 页面可见性检查 / 黑板平滑落定）。

### 新增

- **恢复上次文档细分设置**：原「恢复上次文档状态」总开关拆分为两项——
  - **笔迹保存**：保存 / 不保存 / **每次关闭时询问**（三选一）。询问模式弹出确认对话框（保存并关闭 / 不保存关闭）；Rust 侧新增 `app_close_dialog_mode` 命令，弹窗期间 6 秒保存兜底让位、改用 10 分钟长兜底（webview 冻结或用户长期不响应时仍能强制退出，不会永远关不掉）。
  - **浏览记录**（页码 / 缩放 / 位置）：纯开关，不参与关闭询问。
  - 退出路径按细分开关分别处理：不保存笔迹时**清空批注缓存文件**（防止旧笔迹在「不保存」状态下复活）；两者全关时清理 lastOpenDoc。beforeunload 兜底同策略，询问模式下兜底不擅自替用户写盘。
  - 旧配置键迁移链：`restoreStrokesMode` → `restoreSaveStrokes`/`restoreAskOnClose` → `restoreLastDoc`，逐级回退保证升级后行为一致。
- **LoAF 长帧监视器**（`src/modules/perf/loaf-monitor.js`，纯诊断零依赖）：long-animation-frame 五相耗时归因（script / blocking / styleLayout / paint 按时间戳推导）、GPU renderer 懒探测（排除软件光栅）、longtask 并行观察、堆采样、rAF 帧间隔监视（>200ms 空洞计数并上控制台自报）。为真机「主线程空闲但合成器/GPU 侧停摆」类帧饿提供观测基线。
- **PDF 栅格化卸载到独立渲染线程**（`render-worker`）：pdf.js 文档字节在 worker 侧加载（按文档身份记忆零重复拷贝），并发渲染 + 优先级派发（可见页/占位队首、预渲染/缩略图队尾）；主线程只做参数守卫与画布换帧，滚动/缩放期间栅格化不再阻塞主线程。任何失败回退主线程 pdf.js 路径，渲染线程是纯加速层不承担正确性。
- **批注缓存序列化移入维护线程**（`maintenance-worker`）：大笔画文档（数 MB）的 JSON.stringify / parse 在独立线程执行，保存 stringify 不卡结算帧、恢复 parse 不阻塞打开流程；与渲染线程刻意分离，序列化不挤占栅格化并发槽位；失败回退主线程。
- **已渲染页位图缓存**（字节预算 LRU，128MB / 10 条）：页面虚拟化卸载前 `createImageBitmap` 留档，翻回该页直接回贴——「卸载后反复重新渲染」的根治点。同参数缓存位图直接回贴、低清旧位图先回贴占位防白屏；两轮驱逐先跳过可见页/活动页。

### 性能优化

- **手势期渲染暂停**：平移/惯性/滚轮/捏合的每帧续期 120ms 静默窗口，窗口内不启动新渲染、渲染线程限流；停稳后先回贴挂起提交、再排空瓦片队列、最后补扫可见性，零遗漏。
- **滑动低清占位**：手势期进入视口的未加载页立即按 0.5x 渲染并即时上屏（豁免门控，防整段手势期白屏），停稳后统一升清；紧急预渲染泵手势期改派占位形态 + 滚动前缘 DOM 预挂载。
- **挂起提交回贴 + 48ms 全局提交节流**（真机数据驱动）：全幅提交洪峰会打爆合成器上传管线（每条 commit 前后跟随 300~600ms rAF 帧饿而主线程全程空闲）；非占位全幅提交之间强制 ≥48ms 间距，挂起结果逐帧限量回贴（6ms 帧预算）。
- **渲染结果统一收尾 `_pdf_commit_render_result`**：主线程/渲染线程两条路径的收尾合并为单一方法；同尺寸提交不再重赋 `canvas.width/height`（重分配 = 合成器纹理重建，真机实测每条 ~200ms 帧饿与上传体积无关）。
- **批注瓦片延后初始化 + 空页懒加载**：手势期瓦片初始化入错峰队列（每帧一页真实初始化不变式保留）；**无笔迹页直接标记 deferred 零成本出队**，快滑穿过数十个无批注页后不再空耗几十帧，有批注页的瓦片更快就位；落笔前瓦片自愈兜底。
- **GPU 回收改增量分批执行**：旧实现每次隐藏定时器触发 O(N) 全量扫描 + 当场回收（快滑 40 页实测单次最大 57.7ms 主线程尖峰）；现扫描只收集入队（400ms 节流合并），每批 ≤3 页经 rIC 分批执行，手势期顺延、积压超限小批快泄。
- **页面栅格化 DPR 阶梯量化 + 降档滞回**：渲染请求向上取整到最近一档（0.5~8），档内缩放由 CSS transform 覆盖——连续缩放不再每个停顿都全量重栅格化；缩小时现有渲染高出目标一档以内（≤1.35x）保留不重渲染，抑制「放大↔缩小」振荡。
- **主画布/黑板包装器常驻 `will-change: transform`**：平移/缩放走纯合成器（与 Edge 滚动同机制），避免手势中 Chromium 重定光栅比例造成整层重栅化突发。
- **瓦片画布启用 GPU 光栅化**：去掉 `willReadFrequently` hint（会把画布强制回退成软件光栅，CPU 画完再整块上传纹理，是滚动/缩放期间 GPU 占用与上传带宽的结构性来源）；产品热路径没有「从瓦片读像素」需求。
- **虚拟化不再驱逐 PDFPage 解析缓存**（由 LRU 上限 12 统一管理）；预载窗口与缓存上限对齐（旧半径 10 共 21 页 > 上限 12，预载自己驱逐自己）；PDFPage LRU 命中重插修复（防退化为 FIFO）。

### 修复

- **统计一直是接近 0：心跳从来没发出去过**。在线数按「最近 5 分钟内有过心跳」判定，而客户端只在 OOBE 完成后延迟 3 秒上报**一次**；而 OOBE 窗口紧接着就 `oobe_submit_complete` → `app_restart`，进程连同定时器一起没了，那一发必然丢在重启里。5 分钟后全部设备一律判为离线，`online_count` / `peak_online` / `daily-metrics` / `region-distribution` 一起塌 —— 控制台看着像「没人用」，实际是没人发心跳。现：
  - 调度移到主窗口 `init.js`（重启后 `oobe_check_active` 已为 false），启动即发一次，之后**每 4 分钟**一次；
  - **4 分钟而非文档建议的 5 分钟**：周期一旦等于窗口即零余量，`setInterval` 漂移叠上请求 RTT，相邻两次上报的实际间隔必然超过窗口，设备每个周期末尾都被判离线一小段，折算成在线时长系统性偏低、并发峰值跟着塌。留 20% 余量（4min × 1.2 = 288s < 300s）；量级 900 次/天，限流阀 120 次/分钟，余量极大。
  - 在途闸：上一次心跳未回时跳过本 tick，慢请求不会堆叠成打爆服务端的请求串。
  - `_tick_inflight` 在 `finally` 里清：一次失败不会变成「此后再也不会有心跳」。
  - 设置面板切换遥测开关立即生效（关 → 清两个定时器并取消尚未发出的启动上报；开 → 补一次上报，不必重启应用）。心跳内部每次重读开关，事件丢了最多延迟一个周期，不会漏发。
  - 开关判据上移到 `telemetry_post`（唯一发包出口，`reportOnline` 与 `reportVersion` 都走它；原来只有 `reportOnline` 有这层，加接口时必漏）。
  - 心跳请求体不再整体打进控制台（原来每次把 `device_uuid` + IP + 地理留在日志里）。
- **快滑后模糊占位页要点一下才升清**：48ms 节流门挂起的升清渲染结果没有回贴调度——resume 的 flush 快照不含停稳补扫新增的结果，位图滞留挂起表直到下一次手势。现非手势期节流门挂起自动调度 rAF 回贴；停稳后模糊页按 ~48ms/页渐进升清。
- **缩放时移动有概率导致文档消失**：捏合越界松手的回弹 transform 交给 250ms CSS 过渡动画，可见性扫描发生在 t≈0（越界起点），落点处真正可见的页被判 hidden 并被虚拟化卸载，动画期间纯 CSS 插值永远等不来补扫。现回弹清理回调强制重测 + 补扫（250ms 补扫 < 800ms 回收延迟，来得及取消）。
- **可见性差集式 hidden**：可见性扫描只覆盖预渲染窗口——窗口外页 `is_visible` 卡 true 成僵尸页（逃过全部 GPU 清理，长文档快滑合成层内存暴涨），窗口内页又被每帧无条件 hidden（防抖定时器形同虚设）。现上帧可见、本帧不在可见集才 hidden，恰好一次。
- **预渲染去重与方向修复**：新增 `_prerender_already_adequate` 判据（渲染完成后承诺即清空，「无在途承诺」推不出「没渲染过」，否则泵每帧空转）；已虚拟化/已滚离页不预渲染（重建成果随即被卸载）；下滑方向判定此前与「1=向文档后方」约定相反，向已滚过的后方页预渲染再被清理（mount/unmount 循环燃料）。
- **绘画时 DPR 档位扩展至 6x 并加硬上限钳制**：叠加层 DPR 设置档新增 3x/4x/6x（1x 屏超采样让笔迹预览更细腻）；显式设置值钳制 [0.5, 6]，防导入异常大值把覆盖层画布像素尺寸放大到失控。

### 重构

- **小黑板加载管线重写**：`open()` 六阶段固定时序（串行化关闭 → 切板/历史隔离 → 滑入 → 几何对齐 → 按当前缩放建层 → 过渡与笔画加载并发），翻页加载令牌防并发交错；`_apply_viewport_geometry` 成为板面几何唯一写入者；瓦片网格按当前缩放创建（旧实现硬编码 1，非 1 缩放首建全错 DPR）；起笔前快进平滑变换（过渡期起笔会把偏移烘焙进笔画坐标，滚轮缩放后立即书写即整体错位）；删除像素级快照机制（`tile_snapshots`/`snapshot_*`），`stroke_history` 是唯一源数据；黑板渲染不再读写全局缩放。

## v0.3.0（2026-09-19）

### 修复（全仓深度审计的 25 项缺陷 · 2026-09-19）

报告：`.workbuddy/reports/2026-09-19-深度缺陷审计.md`。逐项修复，五套回归
（`dpr-harness` 117 / `resize-probe` 75 / `layer-dpr` 15 / `perf-equivalence` 9 /
`reader-deadzone` 22 = **238 条**）全绿；新增守卫均经变异测试自证会红；`cargo check` 通过。

**P0**
- 小黑板 `close()` 竞态：`is_open=false` 与 `pop_history_isolate()` 之间隔 `await` 且尾段无
  `finally` → ①`open()` 抢入会覆盖 `saved_history_state`，**主程序撤销历史被黑板栈覆盖**；
  ②上抛则 `__HISTORY_ISOLATED` 永久为 true、面板**再也关不掉**。现：加 `_closing` 重入闩、
  收尾三件事移入 `finally`、`open()` 等待关闭完成后再进。
- 主题包 Zip Slip（`theme_import_vst`）：zip 条目名未校验 `..` 且解压无体积上限 → 恶意 .vst
  可写任意路径。现：条目名逐段校验 + 单条目/总量体积上限。
- 权限收窄：`capabilities` 的 `fs:scope` 去掉 `{"path":"**"}` 全盘读写；CSP 去掉 `unsafe-eval`；
  `Cargo.toml` 不再给 release 开 `devtools` 特性。
- 主画布撤销/重做不可用：`main_handle_undo` 零引用、`redo` 无实现、快捷键未接。现补
  `main_handle_redo`（与 undo 对称：作废几何缓存 + 快照计数 + idle 压缩检查）、
  全局 `Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z`（黑板/阅读器打开时让位、输入框聚焦不劫持），
  清空画布后接入 `initCompaction()`。

**P1**
- 重做链路补全：`history.js` 新增 `history_handle_redo`（失败回滚栈）、`history_peek_redo`、
  redo 栈硬上限（50×2，防持久化单调膨胀）；阅读器新增 `handle_redo`（含跨页切换）与工具栏
  重做按钮（`drBtnRedo`）；黑板 `handle_redo` 已接，快捷键统一。
- 遥测开关是装饰品：唯一判空在零调用的 `telemetryInit` 里，`oobe` 直调 `reportOnline` →
  关开关照样上报 UUID/IP/地理。现：`reportOnline` 出口自带 `telemetry_is_enabled()` 判断
  （任何调用路径都绕不过），oobe 改走 `telemetryInit`。
- 后端补 `theme_get_preview` 命令（主题预览图从此真正显示；canonicalize 防穿越 + 4MB 上限），
  移除孤儿镜像命令 `mirror_update_state`/`mirror_fetch_state`。
- 命令层加固：`update_install_release` 只允许执行更新目录内的安装包；GitHub URL 校验补全；
  遥测 http 命令域名白名单；`file_md5` 强制 32 位十六进制 + 文件名消毒；config.json 写入加锁
  （防并发互相覆盖）。

**P2**
- 阅读器 `_page_visible_timeout_id` 由"单变量跨页取消"改为**每页存储**（快速滚动时 A 页的
  回收定时器不再被 B 页误取消）；删除只被赋 null 的死字段 `_visible_init_timeout`。
- 小黑板关闭补齐全部定时器/rAF 取消；黑板 `PinchZoomSourceV2` 补 `startDelayMs`（随批注/移动
  模式切换，与阅读器同款手掌容错——此前黑板无手掌防误触）。
- `drawing-engine.push/pop_history_isolate` 加重入保护；小黑板 keydown 处理 `_closing` 闩。
- `renderMarkdown` 链接过**协议白名单**（`javascript:` 等不可信 href 降级为 `#`，来源是
  GitHub Release body）。
- `pen_tessellator` 缓存配额满改为**整体作废重来**（此前 `_cachedRunCount` 只增不减
  —— WeakMap 无 GC 回调 —— 累计 20 万段后缓存永久停止接纳新笔画 = 性能悬崖）。
- `developer-options` 的 `window.__documentReaderManager` 死句柄改为真实的 `documentReaderManager`
  （椭圆笔刷开关此前对阅读器静默失效）。

**P3（卫生）**
- 删除零引用死代码：`palm-eraser` 整模块（162 行）、`main_update_source`/
  `main_fetch_cached_canvas_rect`/`main_render_pdf_pages_lazy`/`main_update_eraser_style`/
  `main_save_photo`/`main_update_image_rotation`/`main_load_image`（约 230 行）、
  死参数 `renderScale` 及 `_render_all_strokes` 为它做的 `state.scale` 存改还原空转、
  死依赖 `safeScaleFn`。
- 阅读器撤销/重做按钮图标修正（`undo` 图标文件不存在一直是裂图 → `reply`/`arrow-repeat`）。
- `perf-equivalence` 探针补 `Runtime.consoleAPICalled` 监听：引导期模块加载失败走
  try/catch + console.error，不产生异常事件，此前对探针完全不可见。
- 新增验证/审计工具并纳入版本库：`.workbuddy/audit/boot-check.mjs`（抓模块加载期
  被 try/catch 吞掉的引导错误）、`.workbuddy/audit/static-scan.mjs`（七族缺陷静态扫描器）、
  `.workbuddy/verify/` 五套回归探针与 README（`dpr-harness` 117 / `resize-probe` 75 /
  `layer-dpr` 15 / `perf-equivalence` 9 / `reader-deadzone` 22）。

### 修复（阅读器里的批注会「画到旧位置」而整片消失）

- **改了窗口大小 / 页内缩放之后，批注被画到改动前的坐标上，位移一超过一块瓦片就整块空白；
  再滑回来也不恢复。** 根因不在瓦片、不在四叉树、也不在笔画数据，而在**渲染几何缓存的失效判据**：
  `_scale_page_annotations()` 是**原地改写** `stroke.points`（`p.fromX *= sx` 之类），
  而三处按「笔画对象」缓存的渲染几何都只认**对象标识**，看不到对象内部变化——
  `RealPenManager.cached_tessellated`（WeakMap，无版本判据）、
  `PenTessellator._runsCache`（键为细分对象，随上者一起陈旧）、
  `stroke-renderer._strokePathCache`（判据是「点数组长度 + 首尾点对象标识」，而原地改值两者都不变）。
  于是重绘沿用旧坐标落笔。
  - **失效的对称性**：块被「它按新坐标命中它的瓦片」重绘 —— 但画的是旧位置。旧位置若落在
    别处，那一块就得到 0 像素（空白），而真正覆盖旧位置的瓦片又不再命中这条笔画，也不画。
    实测一次 `1280 → 960 → 1280` 后：**16 块里 10 块可见却空白**，像素仅覆盖
    `x 37..895 / y 85..470`（= 缩放前基准），而数据已正确放大到 `x 54..1194 / y 94..1494`。
  - **定因方式（关键）**：把 `penEffectMode` 临时切成 `off` 绕开笔锋缓存、改走另一条**冷启动**的
    渲染分支再全量重绘 —— 数据、四叉树、瓦片几何全都没动，唯一变量是「几何取自哪条缓存」：
    16/16 块立刻有内容；切回 `full` 再重绘，空白**立刻回来**。这排除了
    「四叉树陈旧」「笔画数据错」「落笔解锁」三个候选，坐实缓存陈旧。
  - **修法**：新增唯一作废入口 `window.main_invalidate_stroke_geometry_caches()`
    （清 `cached_tessellated` + tessellator 的 `_runsCache` 与体积配额计数 + `_strokePathCache`），
    由 `_scale_page_annotations()` 在重建瓦片前调用。`RealPenManager.reset()` 同步改为走该入口。
  - 顺带修掉一处**静默空操作**：`settings.js` 两处换笔锋模式后调
    `window.realPenManager.invalidate_cache()`，而 `window.realPenManager` **从未被赋值**
    —— 该分支永远不成立，换模式不生效。现改用统一入口。
  - 新增守卫：`dpr-harness.mjs` 4 条源码层不变式 ——「原地改写笔画几何的文件必须调用统一作废入口」
    （已用变异测试确认会红并指名到文件）、「入口必须同时清两类缓存」、「失效全局零残留」、
    以及一条「守卫本身有效」自检（原地缩放代码仍存在）。`reader-deadzone-probe.mjs`
    新增 S5b/S6 端到端断言（真实 Chromium，DSF=1.25）：窗口尺寸反复变化、Ctrl+滚轮缩放后
    16 块瓦片必须全部有内容，无可见空白块。

### 修复（窗口调整大小的手感）

- **拖拽调整窗口时，画布内容整个纹丝不动**：`main_handle_resize()` 把**连几何对齐一起**
  防抖了 150ms，于是连续拖拽期间一个 resize 回调都不执行 —— 窗口边框在动、内容僵住。
  实测「容器宽 − 已应用屏幕宽」在整个拖拽期间单调涨到 **420px**（0 = 逐帧跟随）。
  现改为 **拖拽期间逐帧（rAF 合并）做轻量几何对齐**（只对齐几何基准，不动瓦片网格），
  **完整重建仍旧防抖 150ms**：该差值降到 **11px**，拖拽全程保持 60fps，
  且防抖重建照常发生（网格确实按新尺寸重建）。
  - **必须配套一个闩**：轻量对齐写的就是 `DRAW_CONFIG.screenW/H`（几何的唯一写入者），
    防抖到点时原入口 `main_sync_screen_size()` 会据此判定「尺寸没变」而直接 return ——
    **瓦片网格再也不会按新尺寸重建**，而几何看上去完全正常。故重建入口改看新增的
    `_resize_needs_rebuild` 闩（`main_flush_resize_rebuild()`）。这个失败模式是先写
    探针量出来才发现的（候选场景输出：`lag=0`、帧率完美，但**画布重分配 0 次**）。
  - 新增回归守卫：`resize-probe.mjs` 断言**网格尺寸**（`get_tile_dimensions()` ==
    `ceil(canvasW/4) × ceil(canvasH/4)`）与首块瓦片画布尺寸，而不只是几何尺寸 ——
    上面那个坑只有网格会露馅，`screen == container` 之类是照不出来的。
- **调整大小结束后仍有一记冻结**（本轮定位、未修）：300 条笔迹 ~110ms / 3000 条 ~850ms。
  逐项拆解实测：底图（16 块缓存画布 + 12.6M px 大块贴图）只占 **36ms**，
  **笔迹重新光栅化占 739ms**，且这笔开销发生在画布刷新/合成阶段、**不在应用 JS 里**
  （应用侧挂钟只占 ~30ms，所以 `ctx.stroke` 只是记进显示列表，真正光栅化在函数之外）。
  已验证「只重建可见块」无效（重建块数 16 → 9，冻结只缩 12%），故**未采用**该改法。
  要真正消掉它需把瓦片网格从「尺寸随画布推导的 4×4」改成「固定内容尺寸、随画布增删边缘块」，
  属架构级重构，未在本轮实施。

### 优化（性能：渲染热路径）

> 前提：**行为零变更**。改动只涉及「同一份几何算几遍」，不改变任何像素输出 ——
> 由新增的 `perf-equivalence.mjs` 用「从 git HEAD 提取的改造前实现」与现实现做
> 逐字节比对来证明。全部改动只落在三处重复计算上。

- **笔锋渲染：同一笔画的折线被「每块相交瓦片 × 每次重建」重复走了一遍**
  实测一次全量重绘（3000 条笔迹）发出 **stroke 28715 次、lineTo 1,569,960 次** ——
  而笔迹只有 3000 条。原因：`tessellator_render_stroke` 每次调用都重新做
  「每段 8 次贝塞尔求值 + 宽度插值」并逐点 `lineTo` 进上下文的当前路径，而一条
  笔迹会因相交多块瓦片、且每次瓦片重建都要重画而被反复走。这些几何只由
  `segments` 与 `scaleRatio` 决定（调用方恒传 1），与瓦片、DPR、视图变换全都无关。
  现改为按「细分笔画对象」缓存 **宽度分段 → Path2D** 列表（`_runs` / `_build_runs`），
  渲染退化为每段一次 `ctx.stroke(path)`：**lineTo 157 万 → 0**。
  确定性微基准（1200 条笔画 × 30 段，同进程同画布各 5 轮均值）**21.2ms → 1.7ms**。
  缓存按「段」设总量上限（20 万段）封住病态输入（逐点跳变宽度）的原生内存；
  超限后不入缓存，**渲染仍走同一条代码路径**，结果不变，只是退回旧代价。
- **四叉树：包围盒在每个节点上被重复归一化**
  `intersects()` 每次判相交都要做四个 `bounds.minX != null ? … : …` 的形态判定，
  而它在一次插入中被调用 `5^depth` 次（每层 1 次父判定 + 4 个子判定）。现把归一化
  提到 `StrokeQuadTree._normalize()`，在 `insert` / `query` 的**入口只做一次**，
  判定退化为纯数值比较；节点的右/下边界也在构造时预先算好（`_bx/_br/_by/_bb`）。
  构建耗时 **36.8ms → 25.2ms**（3000 条笔迹）。
- **常量宽度笔画的 Path2D 被每块瓦片每次重建重新构建**
  `stroke-renderer.js` 的常量宽度分支对每条相交笔画 `new Path2D()` 后逐点 `lineTo`。
  Path2D 的几何以**内容坐标**书写（瓦片偏移与 DPR 由 ctx 变换承担），与瓦片无关，
  故改为按笔画缓存（`_get_stroke_path`），并以「点数组长度 + 首尾点对象标识」作
  失效判据 —— 笔画被追加点或原地替换端点时自动失效，不会画出过期笔迹。
  （该分支在 `penEffectMode` 关闭时生效；开启时走上面的笔锋路径。）

**同机同条件的 A/B 实测**（`perf-probe.mjs --pre-r7` 提供「改动前」源码视图，
两侧各重复 3 轮取最优）：

| 场景 | 应用侧 JS | Task 总时长 |
| --- | --- | --- |
| 全量重绘（撤销 / 切源） | 102.2ms → 34.4ms（**-66%**） | 255.6ms → 131.6ms（**-49%**） |
| 瓦片网格重建（窗口尺寸变化） | 99.4ms → 37.5ms（**-62%**） | 301.3ms → 171.6ms（**-43%**） |
| 缩放结算重建 | 24.0ms → 6.5ms（**-73%**） | 854.0ms → 824.1ms（-3.5%） |
| 静止后显存回收 | 0 → 0 | 141.5ms → 90.9ms（**-36%**） |
| 连续平移（不触发重建，对照项） | 0 → 0 | +5%（噪声底） |

### 修复

- **批注层的动态分辨率与图片（图像层）不同步**：三处口径分叉，均已收口
  - **瓦片内的底图缓存恒按 1x 存储**：`_update_base_cache()` 按内容尺寸（1x）分配缓存画布，
    再由 `rebuild_tile` 在 dpr 变换下贴回瓦片 —— 底图被放大 dpr 倍，而笔迹是矢量按 dpr 重绘，
    **同一张瓦片里「图片」与「批注」的有效分辨率差 dpr 倍**，缩放越高差得越远。且底图源本身
    可能已带 dpr 级细节（压缩快照就是按 `calc_tile_dpr` 渲染出来的），按 1x 缓存等于先丢掉
    这些细节再放大，是纯画质损失、换不来显存收益。现按**逐块 `info.dpr`** 分配
    （`_build_base_cache_entry`），并在 `rebuild_tile` 内经 `_ensure_base_cache` 行内补齐
    dpr 不一致的块——渐进重建队列是先改 `info.dpr` 再调 `rebuild_tile`，而批量刷新发生在
    改之前，中间那一帧会读到旧 dpr 的缓存。实测 scale=1/2/4 下 16 块缓存全部与瓦片同 dpr
    （4× 时 1 → 4），4× 同区域裁剪对照图可见底图细节明显更实
  - **基准 DPR 会被事件漏派发卡在旧显示密度**：`baseDpr` 是内容空间的 1x 起点、语义上恒等于
    当前显示 DPR，但此前只由 matchMedia change / 窗口几何两条事件路径刷新，而该查询在部分
    环境不派发 change（实测无头环境不派发）。一旦漏派发，瓦片层会按旧密度栅格化，而覆盖层
    （`calc_overlay_dpr`）与图像层（`<img>` 的呈现密度）都是实时读 `devicePixelRatio` ——
    **批注层糊、图片层清，且永不自愈**。现改为 `sync_base_dpr()` 在**读取处对齐**，
    `base_dpr()` 经它返回；事件路径保留（额外负责广播 `refresh_all`）。实测高分屏下
    批注层背衬密度 0.50 → 1.00
  - **图像层盒尺寸被几何函数盲写**：`main_apply_canvas_geometry()` 直接把 `#imageElement`
    的盒写成 `canvasW×canvasH`，而它的正确值是「按屏幕尺寸等比放入画布再居中」的派生量。
    后果是几何变化后图像被拉伸 2 倍并丢掉居中（`left/top` 仍是旧值），而同时刻批注层瓦片是
    按新几何正常重建的 —— 两层几何不同步（此前只有完整重建路径末尾补调一次图像层布局遮掩了它）。
    现改为有图时转调 `main_render_image_centered()`，无图时保持满画布空盒
- `baseDpr` 从 `update_settings` 的设置键中移除：它是显示 DPR 的派生缓存、不是设置项。
  留在键里会出现「设置返回已变更、值随即被读取处修正回去」的假成功

### 优化

- **动态分辨率与覆盖层重写**：新增 `ResolutionController`（瓦片层 / 覆盖层 DPR 计算的唯一来源 + 设置写入 + 上下文订阅）与 `OverlayManager`（覆盖层画布、展示尺寸与 DPR 的唯一几何路径、视图变换、局部清除）。`RealtimeBatchDrawManager` 不再转售覆盖层 API，主画布 / 阅读器 / 小黑板三处共用同一套逻辑
- 移除 `sync_all_overlay_dpr` 中逐处手写三份 overlay 尺寸赋值的补丁式同步，改为由控制器向已注册上下文统一分发
- **DPR 计算全部收口到 `ResolutionController`**：新增 `static_dpr()`（静态倍率 = 基准 DPR 受「画面精度」约束，全应用唯一实现）、`base_dpr()`、`calc_ui_dpr()`（缩略图等小尺寸 UI）、`apply_persisted()`（启动期回放持久化画质设置）、`watch_display_dpr()`（跟随显示器 DPR 变化）；`calc_tile_dpr()` 支持 `role` 分级（活动页 / 半可见邻页 / 离屏页）与统一的内存压力守卫。瓦片层、覆盖层、阅读器页面栅格化、主画布离屏合成不再各自维护公式
- `DRAW_CONFIG.dpr` 改为**派生值**：只由 `ResolutionController.sync_static_dpr()` 写入，外部一律不得赋值，杜绝「设置改了但派生值陈旧」
- 阅读器删除自带的 `_calculate_adaptive_dpr` 算法体（base×scale→ceil→cap4 的第二份 DPR 实现），改为只把「活动页 / 半可见邻页 / 离屏页」的页面语义翻译成控制器 `role` 参数
- 小黑板移除与 `OverlayManager.sync_transform` 逐项重复的 `_sync_overlay_transform` 覆盖实现，变换锚点统一由 `set_transform_provider` 注入；resize 改走 `overlay.resize()`，恢复「resize 保留内容快照」的既有能力
- 覆盖层内部字段不再被外部直写：新增 `OverlayManager.invalidate_transform()` 取代各处 `overlay._transformScale = 0`；`destroy()` 统一负责清零像素尺寸释放显存
- 阅读器已废弃的分页 overlay 残留代码清理完毕（相关字段只写不读，两处死分支移除）
- 主画布离屏合成画布改用瓦片档 DPR（与瓦片同为内容空间），此前用静态倍率，放大状态下合成分辨率不足

- **动态分辨率切换无感化**：
  - 手势冻结：缩放/平移进行中不重建瓦片（由 `ResolutionController.mark_interaction()` 在三个上下文的 transform 入口打时间戳），手势结束后按最终缩放一次到位。此前缩放过程中每跨一个 DPR 步进就全量重建一次，是缩放掉帧的主因
  - 只升不降：降级没有任何视觉收益却必然带来一次"变糊"，现统一交给静止后的 idle 回收处理；回收时降到"当前目标 DPR"在视觉上无损（目标本就等于 缩放 × 显示 DPR，刚好铺满物理像素）
  - 分帧原子重建：瓦片的「realloc → 精确重绘」在同一帧内完成，未轮到的瓦片保持原分辨率原内容，消除"先变糊再变清"；可见瓦片按距视口中心排序优先处理，非可见瓦片只预升级紧邻可见区的一圈
  - 迟滞改为按 DPR 步进判定（此前按缩放差值，且在可见瓦片变化时完全失效）
  - 快照画布池化，且原子重建路径跳过快照绘制
- **缩小后及时降级 + 不可见块零处理**：
  - 缩小跨过一个 DPR 步进后，可见瓦片随目标降低及时降级回收（原子重建无闪烁），节省显存与合成带宽，不再等待 2s 静止回收
  - 不可见瓦片完全退出交互路径：不预升级、不排队、不重建；其显存回收仅由静止 2s 后的 idle-shrink 一次性完成（降级时保留占位内容，此后进入视野不空白）
  - 移除按步进量化的 DPR 迟滞（量化后相邻目标差恒 ≥ 1 步进，迟滞形同虚设）；防抖由手势冻结承担；目标未变的纯平移路径放行，保证平移后新进入视野的瓦片及时补齐分辨率（主画布平移现在也做轻量 DPR 检查，与阅读器/黑板对齐）
- **可见块可见性保障（防误判为不可见）**：
  - 手势冻结仅针对缩放（目标 DPR 每帧都在变才有冻结意义）：主画布/阅读器/黑板改为仅在 scale 变化时标记交互，纯平移期间新进入视野的瓦片按可见块立即补齐分辨率，不再整段平移发糊。阅读器平移 rAF 中补上了此前缺失的瓦片 DPR 检查
  - 渐进重建泵每帧以最新可见性过滤队列：建队后滚出视野的瓦片跳过重建（显存交给 idle 回收），仍可见的照常处理；期间目标 DPR 漂移（新缩放开始）则中止本轮，由调度路径按新目标重排
  - idle 显存回收避让一切视图活动：近期有变换检查（含平移）600ms 内顺延，触发时以最新可见性为准——只回收真正不可见的瓦片，可见块（哪怕刚进入视野）绝不被按不可见块降级
- **覆盖层 DPR 变更不再清空内容**：改像素尺寸一律先存快照、改完立刻回写；尺寸与 DPR 都没变时提前返回，不做无谓的全屏重分配（此前 force 场景会白清空一次）
- **`RealtimeBatchDrawManager` 不再转售覆盖层 API**：删除 `set_transform_provider` / `update_overlay_dpr` / `sync_overlay_dpr_now` / `resize_overlay` / `destroy_overlay` / `hide_overlay` / `show_overlay` 七个纯转发方法，以及 `_overlayCanvas` / `_overlayCtx` / `_overlayDpr` / `_overlayTransformScale|X|Y` 六组兼容字段代理。覆盖层访问统一为 `batch_draw.overlay.*`，与类内既有写法一致；`clear_overlay()` 因还负责重置批处理自身的 dirty 边界而保留
- **`OverlayManager` 收窄为覆盖层唯一所有者**：新增 `set_rect_anchor({get_rect, get_scale, fallback_origin})`，把「变换锚点 = 锚点元素的实时 `getBoundingClientRect()`」固化为唯一写法，阅读器与小黑板两处几乎逐行重复的 provider 闭包随之收口。`destroy()` 明确为「像素释放 + DOM 摘除」的唯一入口，外部不再自行 `removeChild` / 置 `width=0`
- 覆盖层的 2D 上下文创建权收归 `attach()`：调用方只交出画布，上下文按 `_contextAttributes` 在管理器内创建，避免「该带哪些 attributes」两处走散
- 小黑板不再持有覆盖层画布引用（原 `this.overlay_canvas` / `this.overlay_ctx`），消除同一张画布的双所有者
- **覆盖层「笔画期顺延 DPR 调整」机制整体移除**：`begin_stroke()` / `end_stroke()` / `request_dpr()` 与 300ms 迟滞定时器一并删除（`batch-draw.js` 三处调用点同步清理）。该机制的存在理由是「避免改像素尺寸清空内容导致未提交笔迹闪断」，而 `_apply_geometry()` 的内容快照已独立保证这一点；保留它反而会把笔画进行中的真实尺寸变化**无声丢弃**（`end_stroke(false)` 还会主动丢弃）。现在笔画进行中调用 `resize()` / `sync_dpr_now()` 立即生效，未提交的预览由快照续上
- **`OverlayManager` 的展示尺寸与 DPR 收敛为唯一几何路径**：`resize()` 原先自己实现一份尺寸写入（丢了内容快照：绘制中改变窗口时未提交的笔迹预览直接消失，只有 DPR 路径做到了快照），现与 `_apply_dpr()` 一并委托 `_apply_geometry(displayW, displayH, newDpr, force)` —— 全类唯一改写 `canvas.width/height` 的地方，尺寸与 DPR 均无变化时提前返回
- 主画布几何缓存加版本号 `main_geometry_version`：可见域与平移边界缓存此前只按 scale / canvasX 做键，窗口尺寸变化后键不变、命中即返回旧值。现把几何版本并入缓存键
- `ResolutionController` 抽出 `refresh_display_dpr()`：显示器 DPR 变化时「更新基准 DPR → 重算派生静态倍率 → 刷新全部上下文」三步收在一处，matchMedia 与 resize 两条触发路径共用

### 修复

- **覆盖层动态分辨率从未生效**：覆盖层 DPR 计算在动态 DPR 开启时恒返回 1，高分屏与放大状态下实时预览发虚；现以显示 DPR 为上限参与计算（显式 `overlayDpr` 仍优先）
- **外部注入 overlay 画布时 DPR 调整会把画布缩成 1px**：覆盖层管理器补记展示尺寸（黑板/阅读器路径），并从 CSS/布局尺寸兜底推断
- **「画面精度」重启后不生效**：`dprLimit` 从未列入 `settings-changed` 的处理键，也未在启动时回放，导致设置面板提示的「建议重启应用以确保完全生效」实际不成立——重启后一律回落默认值。现纳入控制器统一写入，并在 `init.js` 首帧渲染前回放全部持久化 DPR 设置
- **设置面板直写 `DRAW_CONFIG.overlayDpr`**：绕过控制器，与上下文刷新、静态倍率重算脱节；现统一经 `update_settings()` 写入
- **小黑板覆盖层倍率与展示尺寸失真**：`attach()` 之后又手写一遍 `width/height`，白清空一次画布并把展示尺寸记错；resize 路径同样绕过快照逻辑，表现为调整窗口时预览笔迹闪断
- **阅读器完全不响应「动态分辨率」开关**：其自适应 DPR 走私有开关 `_adaptive_dpr_enabled`（恒为 `true`），关闭动态分辨率对阅读器页面栅格化没有任何影响；收归控制器后由 `dynamicDprEnabled` 统一决定
- **主画布三处空转的覆盖层调用**：`main_update_canvas_size` / `main_update_canvas_transform` / `main_delete_draw_canvas` 里的 `resize_overlay` / `update_overlay_dpr` / `clear_overlay` 对主画布而言恒为空操作（覆盖层无 canvas）。其中平移路径那句会给每次平移白排一个 300ms 的 DPR 迟滞定时器；且覆盖层 DPR 与缩放无关，该调用在任何实现下都无意义。已删除，并就地注明「主画布无覆盖层、将来若接入应在何处补」
- **覆盖层变换锚点不再有「主画布专属旧约定」兜底**：未注入 provider 时原先回退到 `window.state.canvasX/canvasY`，而该分支只在主画布有覆盖层时才可能到达——既不会执行，又会在将来接入时静默算错。改为回退单位变换并告警一次
- **`main.js` 的 `baseDpr` 初值改经控制器取**（`ResolutionController.display_dpr()`）：`devicePixelRatio` 的裸读此前还散落在 `main.js`、阅读器页面栅格化与缩略图三处，现全应用只允许出现在控制器内
- **主画布完全不响应窗口缩放**：`main_handle_resize()` 自首次提交起就没有任何调用者（其唯一调用者 `main_update_canvas_size()` 同样无人调用），`DRAW_CONFIG.screenW/screenH` 因此恒为 0；而 `.canvas-wrapper` 上的 `contain: layout style paint` 会把 0×0 盒子的全部子元素裁掉 —— 表现为调整窗口后主画布尺寸不跟随、瓦片不再铺满。现补齐 resize 订阅（`window.resize` + Tauri `onResized`），几何写入收敛为唯一实现 `main_apply_canvas_geometry(w, h)`
- **瓦片渲染器 `_destroyed` 闩锁**：`destroy()` 置 `true` 后 `init_tiles()` 从不复位，于是 `destroy_all() → init_tiles()` 的复用路径让 DPR 调度与 idle 显存回收永久失效（瓦片停在旧分辨率）。`init_tiles()` 现复位该标志
- **`baseDpr` 不跟随显示器 DPR**：`matchMedia` 的 change 处理只重算了静态倍率、没有更新基准 DPR —— 真实浏览器探针实测 `devicePixelRatio=2` 而 `baseDpr` 仍为 1。抽出 `refresh_display_dpr()` 统一更新，并在窗口 resize 处理器里补调一次（覆盖 matchMedia 不派发的环境）
- **主画布重建缺可重入保护**：resize 防抖期间反复触发会并发走「销毁瓦片 → 重建瓦片 → 初始化」流程。现以 `_canvas_size_rebuilding` / `_canvas_size_pending` 串行化，并把 `main_update_canvas_size()` 拆出纯重建分支 `main_rebuild_canvas_for_size()`，去掉「存旧 scale/canvasX → 重建 → 再写回」的反模式

### 清理

- 移除主画布**实时预览覆盖层**留下的整套死代码。主画布笔迹直接落瓦片层，`main_start_stroke` / `main_save_stroke_point` 全仓无调用者且未导出（因此 `state.currentStroke` 恒为 `null`）。连带删除：`state.currentStroke` 字段、`RealtimeBatchDrawManager.init_overlay()` 与 `calc_overlay_dpr()` / `_calc_overlay_dpr()`、`OverlayManager.init()` 与 `calc_overlay_dpr()`、`.draw-overlay` 样式。覆盖层创建路径收敛为「调用方创建 → `attach()` 注入」，与阅读器 / 小黑板的实际用法一致
- `main_submit_stroke()` 收敛为实际会执行的形态（`batch_draw_handle_end()` + `batch_draw_delete_all()`）：原函数体的提交分支以 `state.currentStroke` 为条件，而该字段的唯一写入者 `main_start_stroke` 无人调用，该分支从未执行。阅读器与小黑板调用它，实际目的是收尾共享的 `batchDrawManager`
- 删除 `main_init_compact()`（其唯一调用者同样位于被删分支内），并清理两处引用已删符号的过时注释
- ⚠️ **顺带发现、未改动**：`historyCompactor.initCompaction()` 全仓无调用者 —— 历史后台压缩从未启动过；而 `cancelCompaction()` / `handleCompactStrokes()` 仍在正常链路上，疑似漏接线而非有意停用。因涉及历史 / 撤销行为，未擅自接上，待确认
- 删除 `window.sync_all_overlay_dpr` 全局别名（只剩一行转发到 `ResolutionController.refresh_all`），调用点改为直接调控制器
- **三处 DPR 兜底公式复刻清理**：`OverlayManager._calc_dpr`、`TileRenderer._calc_target_dpr`、阅读器页面栅格化与缩略图此前各自带一份「控制器未就绪时」的公式副本。副本会与控制器的口径静默漂移，正是「改了设置只生效一半」的温床。现统一改为报错 + 安全降级（1x），不再保留第二份实现
- 阅读器分页 overlay 的遗留数据字段清理：`document_reader_page.js` 的 `overlay_canvas` / `overlay_ctx`（只被写成 `null`，从未承载画布）与 `_destroy_page_tiles` 中对应的兜底清理代码一并删除
- `batch-draw.js` 中 `reset_state()` / `batch_draw_init_start()` / `batch_draw_handle_end()` 三处 `overlay.begin_stroke()` / `end_stroke()` 调用随顺延机制一并删除（其中 `end_stroke(false)` 是有害的：它会主动丢弃本应生效的尺寸变更）


## v0.2.5（2026-09-06）

### 新增

- **macOS 样式标题栏开关（默认开启）**：设置 → 应用设置中可选窗口控件样式。开启为 macOS 红绿灯（左置圆形，悬停显示符号）；关闭为 Windows 经典样式（右置 ─ ▢ ✕，最大化后自动切换还原图标，悬停高亮为图标周围的小圆角方框）。两套控件样式完全独立，窗口拖拽热区覆盖整个标题栏空白区域
- **工具栏文字提示开关（默认关闭）**：设置 → 应用设置中控制主工具栏与小黑板工具栏的文字标签显隐，切换即时生效；用户设置优先于主题包内置配置，主题切换、黑板打开时自动跟随
- **小黑板滚轮缩放**：滚轮直接以光标为锚点缩放板面（原先仅 Ctrl+滚轮缩放、普通滚轮平移），缩放精确跟随光标位置，带平滑过渡
- **启动自动清理历史更新安装包**：updates 目录只保留最新一个安装包，历史包随应用启动自动删除并记录释放空间

### 修复

- **钢笔效果设置重启后失效**：在初始设置或设置面板中关闭钢笔效果，重启后仍按完整笔锋生效、且设置界面显示为已关闭；现启动时正确应用保存的模式（off/limited/full）
- **设置中取色器弹窗点击任意区域即被关闭**：遮罩层层叠上下文错误导致弹窗内部点击被透明遮罩截获；修复后弹窗内操作正常，并增加半透明模糊背景，点击弹窗以外区域不再关闭
- **小黑板打开时位置在角落**：重写打开几何逻辑，打开时板面始终定位在屏幕正中央（按文档记忆的笔画、页数、缩放不受影响）
- **小黑板首次打开无滑入动画**：等待样式表就绪后再触发过渡动画
- **"自动清除缓存"设置从未实际生效**：按设置的间隔在启动时触发缓存与 Word 转换缓存清理（含超过 15 天未打开的文档状态记录清理）

### 优化

- 小黑板鼠标逻辑与阅读器完全分离：在黑板上切换工具或关闭黑板，不再改变阅读器的鼠标模式，阅读器保持打开黑板前的状态
- 仓库文本文件换行符统一为 LF，杜绝编辑器/脚本造成的整文件行尾差异噪音

## v0.2.1（2026-08-30）

### 修复

- 窗口 resize 卡死：重布局过程中集合边删边加导致的死循环冻结
- 页面宽高比更新后页盒停留旧比例：重写页大小计算，盒高现算、禁止回读

### 优化

- 窗口尺寸响应重写为 ResizeObserver 双通道管线：轻量通道即时失效缓存、重量通道防抖后完整对齐
- 动态 DPR 分级预渲染与可见页升清 force 接管，窗口拖拽/缩放期间渲染更平滑
- 小黑板适配动态窗口尺寸
- 移除无用的 package.json/package-lock.json（项目无 bundler，构建不依赖 Node）
