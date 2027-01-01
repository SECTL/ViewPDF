/**
 * 文档阅读器管理器 —— 连续滚动、逐页批注、懒加载 + Canvas 分块渲染
 * 从顶部弹出的独立阅读面板，复用 main.js 的绘制管道与撤销系统
 * 工具栏全部在右侧，支持 IntersectionObserver 懒加载
 *
 * 自 2026-12 起按功能拆分：本文件只保留类壳、构造状态与打开/关闭/切换等
 * 生命周期；功能方法在 ./reader/*.js 中，通过各文件的 install_xxx() 安装到
 * DocumentReaderManager.prototype 上（无继承链，this 语义不变）。
 */

import { DocumentReaderPageManager } from './document_reader_page.js';
import { create_hybrid_pipeline } from './hybrid/pipeline.js';
import { history_init_manager, history_handle_state_change, history_state } from '../history.js';
import { PDF_RASTER_MAX_DEV_W_DEFAULT, PDF_RASTER_ZOOM_HEADROOM, DOM_VIRTUALIZE_MIN_PAGES, PREMOUNT_NEAR_PAGES, PDF_CANVAS_MAIN_MAX_COUNT, PDF_CANVAS_MAIN_MAX_COUNT_BURST, PDF_RENDER_MAIN_FALLBACK_MAX_INFLIGHT } from './reader/constants.js';
import { install_annotations } from './reader/annotations.js';
import { install_pages_dom } from './reader/pages-dom.js';
import { install_pages_render } from './reader/pages-render.js';
import { install_render } from './reader/render.js';
import { install_render_hosts } from './reader/render-hosts.js';
import { install_cache } from './reader/cache.js';
import { install_sidebar } from './reader/sidebar.js';
import { install_input } from './reader/input.js';
import { install_motion } from './reader/motion.js';
import { install_toolbar } from './reader/toolbar.js';
import { install_layout } from './reader/layout.js';
import { install_navigation } from './reader/navigation.js';
import { install_flip_window } from './reader/flip-window.js';
import { install_perf } from './reader/perf.js';
import { install_diag } from './reader/diag.js';

class DocumentReaderManager {
    constructor() {
        this.is_open = false;
        this.page_manager = new DocumentReaderPageManager();

        this.draw_mode = 'comment';
        this.is_drawing = false;
        this.current_stroke = null;

        this.active_page_index = -1;
        this.saved_history_state = null;
        this.folder_index = -1;
        // 当前打开文档的 folder 对象引用（fileList 重排/关闭期间索引可能失效，引用始终可靠）
        this._active_folder = null;

        // 防抖主动保存：批注/翻页变更后延迟落盘，应用被直接关闭或崩溃时数据也已持久化
        this._ann_save_timer = null;

        // 打开请求序号：快速连点标签时合并排队中的过期请求，只执行最新一次
        this._open_req_id = 0;

        // 快照保存门闩：仅在 open() 完整完成后允许写批注缓存。
        // 防止退出/防抖保存在切换加载中途把未恢复完成的空状态写回缓存，
        // 导致该文档历史批注被清空（高压下切换耗时拉长时风险显著）
        this._save_ready = false;

        // 页码器远跳两样本确认：几何缓存瞬态错误会造成页码单帧乱跳（如 4→5 时闪 1/24）
        this._pending_far_target = -1;

        // 渲染失败自愈：连败计数与自动重载互斥标志
        this._render_fail_streak = 0;
        this._reloading_doc = false;
        // 文档重载退避（2026-12 卡死事故 F2）：重载**不限次数、只限节奏**。
        // 持久性失败（GPU 表面死亡/账本饿死）时旧实现是「连败≥4 → 立即整份
        // 重载 → 重载后可见页仍失败 → 连败再爬升 → 再重载」的秒级紧环，
        // 每轮都是完整的 PDF 重导入 + 全屏强刷，8GB 机器数分钟内卡死。
        // 现在：首次重载立即，失败依旧则 4s→8s→…→120s 封顶逐次推迟；
        // 任何一次渲染成功（_note_render_success）立即清零退避——自愈尝试
        // 永久保留，紧环被消灭。open/close 会话边界同样清零。
        this._doc_reload_last_at = 0;
        this._doc_reload_backoff_ms = 0;
        this._toast_timer = null;

        this.last_x = 0;
        this.last_y = 0;
        this.cached_draw_type = null;
        this.cached_draw_color = null;
        this.cached_draw_line_width = null;
        this.current_pressure = 0.5;
        this.current_line_width = 5;
        this.last_line_width = 5;
        // 快速移动补点：单次移动最多细分多少段（见 input.js inputMove），
        // 以及上一段的压力（用于两端插值）。
        this._STROKE_INTERP_MAX = 16;
        this._interp_pressure = null;

        this._scroll_container = null;
        this._dr_tool_group = null;

        // 缓存的 DOM 引用（避免重复 getElementById）
        this._el_undo_btn = null;
        this._el_prev_btn = null;
        this._el_next_btn = null;
        this._el_page_indicator = null;
        this._el_move_btn = null;
        this._el_comment_btn = null;
        this._el_eraser_btn = null;

        this._eraser_hint = null;
        this._eraser_hint_raf_id = null;
        this._eraser_hint_pending_pos = null;
        // 橡皮擦提示定位基准 rect：一次擦除笔画内不变，show/hide 与几何变化时失效。
        // 热路径里所有 DOM 读取都排在样式写入之前，避免强制同步布局。
        this._eraser_hint_rect_cache = null;
        this.savedDrawMode = null;
        this._was_camera_open_before = false;
        this._last_loaded_index = -1;
        this._wheel_raf_id = null;               // 滚轮缩放 rAF 节流
        this._smooth_transform_timeout_id = null; // will-change 延迟移除
        this._gpu_cleanup_delay_ms = 800;
        this._tile_keep_distance = 5;
        // 高内存模式状态与近邻预挂载页数（由 apply_perf_tier 按模式设置）
        this._high_memory_mode = false;
        // 极低配置模式（settings.extremeLowSpecMode）：由 apply_perf_tier 写入。
        // 独立的覆盖层，不是第四个档位；其它模块（侧边栏缩略图倍率、
        // 实验性纯文字直排）只读这一个开关。
        this._extreme_low_spec = false;
        this._premount_near_pages = PREMOUNT_NEAR_PAGES;
        this._image_keep_distance = 5;
        this._blob_keep_distance = 6;
        this._wrapper_keep_distance = 50;  // 包裹层虚拟化窗口：超出此范围的页面从文档树卸载（仅留缓存坐标）
        // 连续移动窗口的到期时刻。**只在 _dr_mark_render_gesture() 里续期**，
        // 不在各平移输入源分别打戳 —— 后者会把程序化冲量（翻页/跳页，impulse=true，
        // 根本不经过 _dr_mark_render_gesture）误判成「仍在滑动」，于是刚点完
        // 「下一页」的预渲染被门控挡下，翻页后出现短暂空白。
        // 代价是各输入源漏一处就少一处续期，但漏的方向是「提前放行」而非「误挡」。
        this._dr_mount_block_until = 0;
        // 连续移动是否已经跨到其它页：缓存类工作（L1 留档回读 / L2 编码）
        // 只在滑动跨页时暂停，同页内平移不暂停（见 _dr_cache_paused）。
        // 由 _check_page_visibility 在活动页变化前标记，手势起点/收尾复位。
        this._dr_scroll_crossed_page = false;
        // 批注画布懒加载：连续运动期被闸门挂起（保持未初始化、不落 deferred 标记）
        // 的页。收尾扫描只遍历这个集合（通常为空）把它们解析掉，而不是每帧遍历
        // 全部可见页；离场时移除，回视由 _on_page_visible 重新登记。
        this._dr_annotation_pending = new Set();
        // 批注层临近预加载（只装有笔迹的页）：骨架已建好、尚未进入视口。
        // 窗口/上限是 pages-render.js 的 ANNOTATION_PRELOAD_SPAN / _MAX；
        // 每帧由 _dr_preload_near_annotation_layers 收敛（方向反转时旧侧整体让路），
        // 页可见时被 _init_page_tiles 复用并移出，销毁时由 _destroy_page_tiles 摘除。
        this._dr_annotation_preload_set = new Set();
        // 预加载的窗口签名缓存：同一 (center, dir, 页数) 且集合未被外部改动时整段早退。
        this._dr_preload_sig = null;
        this._dr_preload_sig_epoch = -1;
        this._dr_preload_epoch = 0;
        this._dr_preload_targets = [];     // 每帧复用的目标数组（不 new）
        this._dr_preload_scratch = [];     // 每帧复用的让路快照（不 [...set]）
        this._dr_preload_cursor = 0;       // 交错补位游标（见 _dr_preload_fill_targets）
        // 空骨架小池（page_index → { renderer, w, h }）：方向反转时旧侧让路但不销毁
        // 网格元数据，同页回来时直接复用；上限 K，零 backing store。
        this._dr_preload_pool = new Map();
        this._layout_gap = 16;              // 页面间垂直间距（与 CSS .dr-zoom-wrapper gap 同步，构建时实测）
        this._layout_pad = 16;              // 滚动容器内边距（与 CSS padding 同步，构建时实测）
        this._prerender_distance = 5;           // 预渲染距离：静止/对称时前后各 N 屏
        this._prerender_enabled = true;         // 预渲染开关
        this._prerender_queue = [];             // 预渲染队列
        this._prerender_raf_id = null;          // 预渲染 rAF ID
        this._is_prerendering = false;          // 是否正在预渲染
        this._prerender_urgent_span = 8;        // 活动滚动时向前预渲染的紧急页数窗口（与 _wrapper_keep_distance 对齐，避免预渲染后即被卸载）
        // 滚动方向/速度感知：用于让预渲染窗口向滚动方向前倾，使用户即将到达的页
        // 在入场前就已栅格化（低 DPR 预渲染），消除下滑翻页时的白屏/卡顿感知。
        this._dr_scroll_dir = 1;                // 当前滚动方向：1=向文档后方（页码增大，dr_canvas_y 递减），-1=向文档开头
        this._dr_scroll_vel = 0;                // 本帧画布位移量(px)
        this._dr_last_vis_y = undefined;        // 上一次可见性扫描时的 dr_canvas_y
        this._dr_last_scroll_t = 0;             // 最后一次有效位移时间戳
        this._dr_prerender_pumping = false;     // 紧急预渲染泵是否运转
        this._dr_prerender_pump_raf = null;     // 紧急预渲染泵 rAF ID
        this._dr_pump_last_dispatch_t = 0;   // P0-2 泵最近派发时刻
        this._sidebar_virtual_threshold = 160;
        // 条目高度按每页宽高比算（`_sidebar_item_height_for`）：虚拟窗口用前缀和
        // 定位，不再假设固定步长。三个字段由 `_sidebar_build_metrics` 一次填好。
        this._sidebar_heights = [];
        this._sidebar_offsets = [];
        this._sidebar_total_height = 0;
        this._sidebar_overscan = 8;
        this._sidebar_gen = 0;                  // 条目缓存代号：释放后自增，迫使虚拟窗口重建
        this._max_history_steps = 15;
        this._sidebar_thumbnail_cache = new Map(); // 缩略图缓存：page_index -> blob URL
        this._sidebar_thumbnail_cache_max = 30; // LRU 上限：保留最近 30 个缩略图

        // 条目 DOM 缓存（虚拟化侧边栏专用）：page_index -> 建好的条目元素。
        // 虚拟列表每次滚动都重建条目，重建出来的新 <img> 会让浏览器把已解码的
        // 缩略图重新解码一遍 —— 表现为「每滑一屏缩略图就闪一下重新加载」。
        // 复用条目节点即可把解码结果与合成层状态一并留住。
        this._sidebar_item_cache = new Map();
        this._sidebar_item_cache_max = 200;      // 条目 DOM 常驻上限（含已滚过的页）

        this._thumbnail_observer = null;            // 侧边栏缩略图 IntersectionObserver
        this._thumbnail_observer_root = null;       // observer 当前绑定的滚动容器

        // 缩略图加载的唯一入口：所有来源（活动页 / IntersectionObserver / 兜底 /
        // 失败重试）都必须进这一条队列，串行消费。
        // 原因：每条缩略图链的末端都会 new 一个 canvas backing store + 收一个
        // ImageBitmap + toBlob。老代码里 priority 队列虽然限到 1，observer 却
        // 对 200px margin 内的 ~10 个条目**直接**调 _load_page_sidebar_thumbnail，
        // 等于并发十来条渲染链：位图/画布/GPU 纹理同时申请，偶发把窗口渲染过程
        // 拖崩（黑窗）。generation 在关侧边栏 / 关文档 / 旋转时自增，旧队列里的
        // 结果到达后直接丢弃并 close 位图，不再往已移除的 DOM 上画。
        this._sidebar_thumb_queue = [];             // 待加载项 {page_index, img, page, gen}
        this._sidebar_thumb_queued = new Set();     // 已入队页（去重，防重复栅格化）
        this._sidebar_thumb_draining = false;       // 单飞：只有一个 drain 在跑
        this._sidebar_thumb_gen = 0;                // 代号：生命周期重置时自增
        this._sidebar_thumb_active = null;          // 当前正在渲染的页（prune 时要取消它）
        this._sidebar_thumb_cancelled = new Set();  // 已作废的页：结果到达后丢弃位图、不写 DOM
        this._sidebar_thumb_root = null;            // 侧边栏内容容器（prune 判断节点是否还在树上）
        this._sidebar_thumb_exit_timers = new Map(); // img -> 离场延迟撤销的定时器（前后留缓冲）
        // 后台预取：侧边栏没打开时也按当前页 ±NAV_PRERENDER_DISTANCE 预渲染缩略图，
        // 打开侧边栏即可直接命中缓存（不再从零开始栅格化）。
        this._sidebar_prefetch_idle = null;         // 预取调度的 idle/rAF 句柄
        this._sidebar_prefetch_window = null;        // 当前预取窗口（Set，prune 判过期用）

        // 分块渲染相关
        this.batch_draw = null;
        this.draw_canvas_rect = null;
        // 窗口/容器尺寸响应管线（ResizeObserver 双通道，见 _setup_container_resize_observer）
        this._container_resize_observer = null;  // 滚动容器几何观测器
        this._legacy_resize_handler = null;      // 无 ResizeObserver 环境的 window resize 回退
        this._resize_light_raf = null;           // 轻量通道 rAF（几何缓存失效 + transform 校正）
        this._resize_heavy_timer = null;         // 重量通道防抖（全量重布局 + overlay 重分配）
        this._resize_retry_timer = null;         // 最大化/最小化过渡期的延后重试定时器
        this._panel_settle_timer = null;     // 面板宽度稳定兜底定时器（极端场面宽度读不到时用）
        this._panel_settle_raf = null;       // 连续两帧 clientWidth 探针的 rAF 句柄
        this._panel_settle_finish = null;    // 等待句柄（close 时强制完成，避免悬挂）

        this._open_watchdog_timer = null;    // 开页自愈看门狗定时器
        this._last_resize_base_w = -1;       // 上次重布局的基准页宽（未变化则跳过重量通道）
        this._last_resize_container_h = -1;  // 上次重布局的容器高（高度变化仅需轻量校正）
        // 基准页宽（_get_page_base_width）缓存：读 clientWidth 会强制同步布局，
        // 而它在可见页扫描里被逐页调用。唯一失效入口是 layout.js 的
        // _invalidate_base_width_cache()，全部失效源见那里的注释。
        this._base_width_cache = null;
        this._toolbar_band_observer = null;  // 工具栏尺寸观测（驱动侧边栏让位高度）
        this._page_rotation = 0;    // 页面旋转（0/90/180/270），随文档持久化
        this._reader_confirm_settle = null;  // 在飞的确认弹窗结算函数（防 Promise 悬挂）
        this._show_fullscreen_btn = true;    // 全屏按钮是否显示（设置面板 showFullscreenButton）
        this._fullscreen_sync_bound = false; // isFullscreen 状态同步是否已挂上窗口事件
        this._fullscreen_sync_token = 0;     // 同步代次：丢弃过期回包，避免图标来回闪

        // 大纲控制器（懒建，只在首次打开文档时实例化）。文档信息入口已移到主页。
        this._outline_ctrl = null;

        // 缩放状态（Blackboard 风格：CSS transform translate3d + scale）
        this.dr_scale = 1;
        this.dr_canvas_x = 0;
        this.dr_canvas_y = 0;
        this.dr_move_bound = { min_x: 0, max_x: 0, min_y: 0, max_y: 0 };
        this.dr_is_dragging = false;
        this.dr_is_scaling = false;
        this.dr_start_drag_x = 0;
        this.dr_start_drag_y = 0;
        this.dr_start_scale = 1;
        this.dr_start_finger0_cx = 0;
        this.dr_start_finger0_cy = 0;
        this.dr_start_canvas_x = 0;
        this.dr_start_canvas_y = 0;
        this.dr_start_distance_sq = 0;
        this._dragFingerId = null;
        // 笔画归属：只有起笔的那根手指能续画/收笔。第二指（掌托/误触）的
        // move/up 既不进笔画，也不结束笔画。
        this._strokeFingerId = null;
        this._strokeStartedAt = 0;
        // 本次手势内被忽略的误触手指（起笔 >100ms 后落下）。它们不参与
        // pinch 配对、不挡住后续起笔，抬起时移除。
        this._ignoredFingerIds = new Set();
        this._pinchProcessedFirstDelta = false;
        this.dr_min_scale = 0.25;
        this.dr_max_scale = 4;
        this.dr_cached_inv_scale = 1;

        // _dr_update_move_bound 缓存（避免每帧读 scrollWidth/scrollHeight 触发布局）
        this._dr_mb_cache_cw = -1;
        this._dr_mb_cache_ch = -1;
        this._dr_mb_cache_vw = -1;
        this._dr_mb_cache_vh = -1;
        this._dr_mb_cache_scale = -1;

        // 弹性 overscroll 状态
        this._dr_is_overscrolling = false;
        this._dr_overscroll_display_x = 0;
        this._dr_overscroll_display_y = 0;
        this._zoom_wrapper = null;
        // 视图常驻：folder_index -> 捕获的视图快照（state.viewKeepAlive 开启时生效）
        this._tab_views = new Map();
        this._view_keep_alive = () => window.state?.viewKeepAlive === true;
        // 包裹层虚拟化（默认开启）：远页从文档树彻底卸载，仅保留缓存坐标，活动标签 DOM 最小
        // 虚拟化判定。全项目只有这一个写入点曾经的读取点，`state.domVirtualize`
        // 从未被赋值，所以这个条件此前恒为真 —— 「非虚拟化」整条路径是死代码。
        // 现在由页数真正决定：短文档全部页 DOM 常驻，省掉 mount/unmount 往返。
        //
        // 阈值必须落在**这个函数**里，不能只改 _build_page_dom：调用点有 13 处
        // （_cleanup_hidden_page_gpu 的 unmount、_batch_read_page_positions 读缓存
        // 坐标还是实时 offsetTop、_resize_page_layout 是否全文档重算…）。任一处
        // 判定不一致就是「按虚拟化卸载、按非虚拟化定位」，页面直接错位或消失。
        this._dom_virtualize = () => {
            if (window.state?.domVirtualize === false) return false;
            return (this.page_manager?.pages_list?.length || 0) > DOM_VIRTUALIZE_MIN_PAGES;
        };
        this._dr_is_zooming = false;            // 缩放进行中标记，缩放结束后延迟批量重绘
        this._zoom_complete_timer = null;        // 缩放结束延迟触发重绘

        // 工具栏翻页滑动动画（CSS transition）。
        // _scroll_to_page 是 impulse（瞬时写 transform），不补动画时点翻页
        // 只换页码文字、内容瞬移，用户读作「没点到」。
        this._dr_flip_anim_ms = 360;             // 时长：一页位移可感且不拖沓，偏慢一点更明显
        this._dr_flip_anim_timer = null;         // 落点收尾定时器（清 duration + 补扫）

        // 触摸手势优化状态
        this._touch_raf_id = null;               // 捏合缩放 rAF 节流 ID
        this._dr_touch_pending = null;            // 捏合缩放最新触摸数据（rAF 节流用）

        // transform rAF 节流（拖拽/捏合共用）
        this._dr_pending_transform = null;
        this._dr_transform_raf_id = null;
        this._dr_last_transform = { x: 0, y: 0, scale: 1 };

        // 惯性（动量）系统
        this._dr_momentum_raf = null;
        this._dr_momentum_active = false;   // 权威标志：惯性期禁止重启紧急预渲染泵
        this._dr_momentum_last_ts = null;   // 上一惯性帧时间戳（帧率无关衰减用）
        this._dr_momentum_vis_t = 0;        // 上次惯性期刷新可见性的时刻
        this._dr_momentum_final_id = null;  // 延后的惯性收尾（idle 回调），起笔前必须快进
        this._dr_gesture_vx = 0;
        this._dr_gesture_vy = 0;

        // 移动边界几何的缓存失效标记。取值（容器宽高 / 页基准宽 / 内容总高）只会在
        // 「容器尺寸变化」或「页面布局重算」时改变，与逐帧位移无关 → 失效由这两处
        // 显式驱动，而不是靠时间。见 _dr_update_move_bound。
        this._dr_mb_dom_dirty = true;
        this._dr_last_canvas_x = 0;
        this._dr_last_canvas_y = 0;
        this._dr_last_move_time = null;     // 最后一次拖拽位移的事件时间戳（停顿检测用）
        this._dr_multi_touch_active = false;  // 本轮手势是否用过双指（移动模式捏合结束会触发惯性；批注模式仍受 pinchMomentumEnabled 控制）

        // 自适应 DPR 已收归 ResolutionController（按角色分级 + 内存压力降级），
        // 本类不再持有开关状态；是否动态由 DRAW_CONFIG.dynamicDprEnabled 决定

        // gesture 模块实例
        this._input_source = null;
        this._pinch_source = null;


        // 已初始化 tile 的页面索引集合（_dr_apply_scale 仅遍历此集合，跳过无 tile 页面）
        this._pages_with_tiles = new Set();

        this._dr_flip_recent_until = 0;     // 最近一次程序化翻页的「连点窗口」截止时刻
        this._dr_flip_rapid_window_ms = 260; // 连点判定窗口：低于它算一次意图
        this._dr_flip_drain_timer = null;   // 连点停止后错峰排空批注瓦片的兜底定时器
        // 翻页分级渲染窗口（详见 flip-window.js）：
        //   0 空闲（全部放行）/ 1 翻页中（只放占位）/ 2 主渲染恢复 / 3 其余渲染恢复（随后复位为 0）
        this._dr_flip_win_stage = 0;
        this._dr_flip_win_gen = 0;          // 窗口所属视图代号（迟到回调据此作废）
        this._dr_flip_win_main_timer = null;  // stage 2 定时器（翻页停止 + 200ms）
        this._dr_flip_win_other_timer = null; // stage 3 定时器（翻页停止 + 60000ms，触发后复位窗口）
        // 程序化翻页的瞬时目标页索引（自 _scroll_to_page 置位起、有效至收尾扫描
        // （P0-3 延后段）之后；异常路径与视图 abort 同步复位）。
        // 翻页目标必须立即按全量 DPR 栅格化：它是离散落点、用户正要盯着看，
        // 走运动期降密度只会「先 0.75x、停手 420ms 后再 force 升 1.25x」——
        // 两次栅格化 + 两次画布 backing store 重分配（后者是 ~200ms 帧饿元凶）。
        // 与 _dr_flipping_rapidly 的连点窗口无关：后者只管批注瓦片错峰。
        this._dr_flip_target = -1;
        // P0-1：收尾扫描 rAF 预约（幂等）+ P0-3 附加工作 payload
        this._dr_settle_scan_pending = false;
        this._dr_settle_scan_raf = null;
        this._dr_settle_payload = null;
        // 运动期页面栅格化降密度（滑动/连点时用，停止后自动升回全量）。
        // 取值 0.75：阶梯档值，1920 窗口 A4 单页 45MB → 11MB（4 倍），
        // 常驻纹理随 ~17 个包裹从 ~765MB 降到 ~190MB。依据见 _pdf_motion_dpr_active。
        this._DR_MOTION_DPR_MAX = 0.75;
        // 运行时开关：__motionDprCap() 读；__setMotionDprCap(v) 写（0 = 关闭）。
        // 用于 A/B 判定「滑动起手卡一下」是否来自运动期降密度。
        window.__motionDprCap = () => this._DR_MOTION_DPR_MAX;
        window.__setMotionDprCap = (v) => {
            const n = Number(v);
            if (!Number.isFinite(n) || n < 0) {
                console.warn('[motionDprCap] 非法值（需 >=0 的有限数，0=关闭），已忽略:', v);
                return this._DR_MOTION_DPR_MAX;
            }
            const old = this._DR_MOTION_DPR_MAX;
            this._DR_MOTION_DPR_MAX = (n === 0) ? 0 : n;
            console.log(`[motionDprCap] ${old} → ${this._DR_MOTION_DPR_MAX}` + (n === 0 ? '（已关闭运动期降密度）' : ''));
            return this._DR_MOTION_DPR_MAX;
        };
        this._DR_MOTION_DPR_HOLD_MS = 150; // 停止移动后维持低密度的时长：150ms 无新移动即升清
        // 运行时调节页面栅格化分辨率上限（真机定档用，详见 PDF_RASTER_MAX_DEV_W_DEFAULT）。
        // __rasterCap() 读当前值；__setRasterCap(px) 改并立即对可见页重新生效。
        // 最小 1024（再低位图已无法承载正文），非有限值或缺参一律拒绝并原样返回。
        window.__rasterCap = () => this._raster_max_dev_w;
        window.__setRasterCap = (px) => {
            const v = Number(px);
            if (!Number.isFinite(v) || v < 1024) {
                console.warn('[rasterCap] 非法值（需 >=1024 的有限数），已忽略:', px);
                return this._raster_max_dev_w;
            }
            const old = this._raster_max_dev_w;
            this._raster_max_dev_w = Math.round(v);
            console.log(`[rasterCap] ${old} → ${this._raster_max_dev_w}`);
            // 立即让可见页按新上限收敛：置空位图缓存条目的守卫会让
            // _render_pdf_page_direct 的参数守卫重新判定为「不达标」而重渲染。
            this._bitmap_cache_clear();
            if (this.is_open) {
                this._dr_motion_dpr_until = 0;   // 勿让运动期降密度掩盖本次调参
                this._dr_arm_motion_upgrade();
                this._check_page_visibility();
            }
            return this._raster_max_dev_w;
        };
        this._dr_motion_dpr_until = 0;
        this._dr_motion_upgrade_timer = null;  // hold 到期后的升清补扫定时器
        // 单页位图宽上限（设备像素）。可运行时改（__setRasterCap），定档后
        // 把选中的值固化回 PDF_RASTER_MAX_DEV_W_DEFAULT。
        this._raster_max_dev_w = PDF_RASTER_MAX_DEV_W_DEFAULT;
        // 常驻整页画布上限（含零拷贝层之外的所有页）。8K 压力下一页数百 MB，
        // 反复缩放会同时留下多块；超过时释放最远的不可见页（见 render.js）。
        this._live_page_canvas_max = 4;
        // 主线程 PDF 画布全局名额（reader/constants.js 的 20 = 主线程 16 + worker 4）。
        // cache.js 的 _dr_pdf_canvas_* 守卫在每次新建前按它记账；满额先归还池，
        // 仍满才拒绝/降级（侧边栏占位退化为 div，L2 跳过编码）。
        this._pdf_canvas_main_max = PDF_CANVAS_MAIN_MAX_COUNT;
        // 弹性上限（2027-01-01 用户口径）：常态名额满且仍有未满足渲染需求时，
        // 主线程分区暂时扩到 28（全局 32）；空闲由既有回收收敛回常态。
        this._pdf_canvas_main_max_burst = PDF_CANVAS_MAIN_MAX_COUNT_BURST;
        // 放大清晰度余量：上限 = 基准 × min(1+(scale-1), 余量)。默认 2。
        // 运行时可调（__zoomHeadroom / __setZoomHeadroom）——余量越大放大越锐，
        // 但 2x 以上时单页纹理向 300MB 级别飞涨，GPU 侧扛不住。
        this._zoom_headroom = PDF_RASTER_ZOOM_HEADROOM;
        window.__zoomHeadroom = () => this._zoom_headroom;
        window.__setZoomHeadroom = (n) => {
            const v = Number(n);
            if (!Number.isFinite(v) || v < 1) {
                console.warn('[zoomHeadroom] 非法值（需 >=1 的有限数），已忽略:', n);
                return this._zoom_headroom;
            }
            const old = this._zoom_headroom;
            this._zoom_headroom = v;
            console.log(`[zoomHeadroom] ${old} → ${v}`);
            if (this.is_open) { this._bitmap_cache_clear(); this._check_page_visibility(); }
            return this._zoom_headroom;
        };
        // 渲染性能档位：OOBE 按硬件自动预选，用户可在设置里改。
        // 唯一真值在 settings.renderPerfTier（config.json），本字段只是运行时镜像。
        this.render_perf_tier = 'balanced';
        window.__perfTier = () => this.render_perf_tier;

        // ====== 增量回收（分批执行，防全量清理尖峰） ======
        // 旧实现：每页隐藏定时器触发一次 O(N) 全量扫描+当场回收——快滑 40 页
        // 实测 35 次扫描、单次最大 57.7ms 的主线程尖峰（longtask）。
        // 新实现：扫描只「收集」待回收项入队列，每批 ≤6 页经 rIC 分批执行；
        // 多个页的到期定时器由 400ms 节流合并成一次收集。
        this._recycle_worklist = [];      // 待执行项 [{i, kind: tiles|unmount|virtualize|blob}]
        this._recycle_keys = new Set();   // 去重：kind:i
        this._recycle_last_run = 0;       // 上次收集时间（节流）
        this._recycle_queued = false;     // 节流窗口内已有尾随重跑在排队
        this._recycle_batch_max = 3;      // 每批执行上限（单页回收最重 ~12ms，批内累加须低于帧预算）

        this._open_seq = Promise.resolve();
        this._preload_idle_id = null;
        // 跨页并发渲染上限：限制同时在途的 PDF.js 渲染数，摊平首屏/滚动时
        // 多页同现的渲染峰值（避免 getPage + drawImage 在主线程堆叠卡顿），首屏活动页优先
        this._render_in_flight = 0;
        // 主线程回退在途上限：全局 ≤8 并发里分给「不经渲染宿主的直接
        // pdf_page.render」的额度（实际闸门为 _RENDER_MAX + 1，见 render.js）。
        this._pdf_render_fallback_max = PDF_RENDER_MAIN_FALLBACK_MAX_INFLIGHT;
        this._RENDER_MAX = Math.min(2, this._pdf_render_fallback_max - 1);
        // 单个渲染等待外部依赖（渲染线程回复 / pdf.js 任务）的上限：永不落地
        // 的 await 会让并发计数永不归还，最终整份文档排在闸门前。见 _await_bounded。
        this._render_wait_max_ms = 20000;

        // ====== 手势期渲染暂停（平移/缩放流畅优先） ======
        // _render_pause_until 之前不启动新渲染、挂起渲染结果提交：
        // 平移/惯性/滚轮的每帧都会续期该期限，静默 120ms 后由
        // _dr_on_render_resume 补扫可见性恢复渲染（零遗漏，见方法注释）
        this._render_pause_until = 0;
        this._render_resume_timer = null;
        // 手势期挂起的渲染提交（page_index -> job）：多兆像素换帧不落在手势帧内
        this._deferred_commits = new Map();
        // flush 快照持有中的位图字节：挂起表被搬进局部数组回贴期间，新任务仍会
        // 入表，两处合计才是真实持有量（见 _dr_deferred_commit_bytes）。
        this._dr_flush_held_bytes = 0;
        // 节流门挂起提交的自动回贴调度（rAF 幂等）；手势期挂起不调度，
        // 交给 _dr_on_render_resume 统一回贴（见 _dr_defer_commit 注释）
        this._dr_flush_scheduled = false;
        // 手势期延后初始化批注瓦片的页队列（错峰补建，见 _dr_defer_tile_init）
        this._dr_tile_init_queue = new Set();
        this._dr_tile_init_draining = false;

        // ====== GPU 掉线检测与自愈（v0.5.0 后滑动黑屏的根治点） ======
        // 故障形态：滑动时 GPU/显存峰值导致 GPU 进程崩溃或驱动重置 → 合成
        // 表面丢失 → 整窗短暂消失；GPU 进程重启后界面恢复，但已存在的 canvas
        // 与 L1 ImageBitmap 后备存储未重建 → 画布保持全黑。
        // _dr_gpu_epoch 是代次：每次掉线 +1，旧代次的渲染结果/挂起提交/画布
        // 内容在提交与成图判定的每个入口被整体作废（见 render.js 的
        // _dr_handle_gpu_lost / _dr_recover_gpu_epoch）。
        this._dr_gpu_epoch = 0;
        this._dr_gpu_lost = false;       // 掉线恢复期：渲染/预渲染/留档全部暂停
        this._dr_gpu_watch = null;       // { canvas, gl, timer, on_lost, on_restored }

        // 阅读器内加载层（打开/切标签时显示，首屏 DOM 真正渲染完成才隐藏）
        this._reader_loading_el = null;
        this._pending_first_render = false;
        this._open_loading_timer = null;

        // 容器矩形缓存（_check_page_visibility 中避免反复 getBoundingClientRect 触发布局）
        this._cached_container_rect = null;
        this._dr_transform_changed = false;        // 标记 transform 已变化，下次 _check_page_visibility 重新读取 rect

        // 离屏 canvas 池（复用双缓冲临时 canvas，避免频繁 GC）
        this._canvas_pool = [];
        this._canvas_pool_max = 3;

        // 显示画布池（2026-11-21）：页面虚拟化卸载时不把画布 width/height 置 0
        // （那本身是一次重分配，翻回还要再分配），而是归还本池；后续新页/回翻页
        // 按尺寸取用已分配的画布。字节+数量双封顶，避免常驻上 GB 纹理。
        this._display_canvas_pool = [];
        this._display_canvas_pool_bytes = 0;
        // 冷备：热池淘汰但尚未归还 backing store 的画布（见 cache.js
        // _spill_display_canvas）。字节/条数各有硬上限，关文档时整体归还。
        // 字节上限由档位表下发（display_canvas_spill_bytes），且只有开发者实验
        // 开关 __devCanvasSpill 打开时才生效；0 = 关闭，淘汰画布当场归还。
        this._display_canvas_spill = [];
        this._display_canvas_spill_max_bytes = 0;
        this._display_canvas_pool_max_bytes = 48 * 1024 * 1024;
        this._display_canvas_pool_max_count = 4;

        // 实验性分层混合渲染管线（独立模块）。旧栅格路径只通过
        // _render_pdf_page_direct 顶部的 _hybrid.render() 一个入口接触它。
        // typeof 守卫：测试 harness 用 eval 抽取类体时不提供该 import。
        if (typeof create_hybrid_pipeline === 'function') {
        this._hybrid = create_hybrid_pipeline({
            // 极低配置：实验性纯文字直排是纯加成路径，在内存极少的机器上不启用
            // （开关值仍是用户的设置，只在消费点让路，不改写全局）。
            enabled: () => window.__experimentalTextLayer === true && this._extreme_low_spec !== true,
            paused: () => this._dr_renders_paused(),
            modules: () => import('./pdf.min.mjs').then(pdf => ({
                OPS: pdf.OPS, TextLayer: pdf.TextLayer,
            })),
            get_folder: () => this._get_active_folder(),
            // 读写统一走 cache.js 的 LRU 入口：命中必须刷新顺序，否则上限 12 的
            // 「LRU」实际按首次插入序淘汰（见 _pdf_page_cache_get 注释）。
            get_pdf_page: i => this._pdf_page_cache_get(i),
            put_pdf_page: (i, p) => this._pdf_page_cache_put(i, p),
            // 文字层的旋转必须与栅格路径同口径（/Rotate + 用户旋转），否则选中框与
// 画面会错位；这里传 page 让 _page_view_rot 能读到页面自己的 /Rotate。
            rotation: (pdf_page) => this._page_view_rot(pdf_page),
            css_width: pd => Math.round(parseFloat(pd.page_element?.style.width)) ||
                pd.page_element?.clientWidth || 0,
            page_element: pd => pd.page_element,
            acquire_canvas: (w, h) => this._acquire_display_canvas(w, h),
            release_canvas: c => this._release_display_canvas(c),
            set_page_dims: (pd, w, h) => {
                pd.page_width = w;
                pd.page_height = h;
                this._refresh_page_aspect(pd);
            },
            desired_dpr: (i, pd) => this._pdf_desired_render_params(i, pd, false).target_dpr,
            is_open: () => this.is_open,
            pages: () => this.page_manager?.pages_list || [],
        });
        }

        // PDFPage 对象缓存（避免每次渲染重调 folder.pdfDoc.getPage()）
        this._pdf_page_cache = new Map();
        this._pdf_page_cache_max = 12; // LRU 上限：保留最近使用的 12 个 PDFPage

        // 渲染线程宿主（懒创建，见 _ensure_render_host）：
        // 栅格化在独立线程完成，主线程只做参数守卫与画布换帧——
        // 滚动/缩放期间 pdf.js 栅格化不再阻塞主线程（卡顿根治点）
        this._render_host = null;
        this._render_host_loading = null;
        // 渲染线程回退原因记录（S1）：console.warn 在 WebView 里看不到，真机上
        // 「首帧为何在主线程栅格化」一度完全无从判断。这里留一条有界的结构化记录，
        // dev-tools/perf/app-open-bench.js 会把它读进跑分报告，生产构建零开销（只在
        // 回退发生时 push，且上限 20 条）。
        this._render_fallback_reasons = [];
        this._vp_first_render_path = null;          // 'worker' | 'main'，首帧实际走的路

        // 维护线程宿主状态（Decision B：worker 路径已移除，保留空槽位兼容旧引用/测试契约）。
        // 实际 JSON 序列化/反序列化走 _maint_stringify/_maint_parse 同步路径。
        // 主线程也不被大 JSON 阻塞。失败语义同渲染线程：纯加速层。
        this._maint_host = null;
        this._maint_host_loading = null;

        // 已渲染页位图缓存（字节预算 LRU）：页面被虚拟化卸载时把渲染结果
        // 收进缓存，翻回时直接回贴——「卸载后反复重新渲染」的根治点
        this._page_bitmap_cache = new Map();   // page_index -> {bitmap, css_w, dpr, bytes, last_use}
        this._bitmap_cache_bytes = 0;
        this._bitmap_cache_max_bytes = 128 * 1024 * 1024;
        this._bitmap_cache_max_entries = 10;

        // 二级位图缓存（L2）：L1 驱逐时把「可回访」页的像素无损编码（PNG）成
        // blob 存这里，回访时解码回贴。L1 是解码后的整页位图（一页几十 MB），
        // L2 是压缩副本（独立字节上限），两者容量互不挤占。
        this._page_bitmap_l2 = new Map();      // page_index -> {blob, css_w, dpr, width, height, bytes, last_use, pm}
        this._bitmap_l2_bytes = 0;
        // 默认关闭：只有开发者实验开关 __devL2BitmapCache 打开时，apply_perf_tier
        // 才会把档位预算写进来（见 perf.js）。PNG 编解码本身吃 CPU 与瞬时内存，
        // 它只是回访加速层，关闭后的行为与「没有 L2」完全一致。
        this._bitmap_l2_max_bytes = 0;
        this._bitmap_l2_epoch = 0;             // 清空代号：关文档/换档时作废在途编解码
        this._bitmap_l2_pending = new Map();   // page_index -> 在途编码的令牌（最新者胜）
        this._bitmap_l2_decoding = new Map();  // page_index -> 在途解码的 key（同页只解一份）
        this._bitmap_l2_decoding_bytes = new Map(); // page_index -> 在途解码位图字节（解码并发封顶）
        this._bitmap_l2_encoding = 0;          // 在途编码数（每份含一块整页画布，必须封顶）
        // 在途编码画布的字节与令牌：并发恒 1，但它是一块整页画布，必须进总账
        // （memory_structure_report）。令牌让迟到的 finally 不会把新编码的记账清零。
        this._bitmap_l2_encode_bytes = 0;
        this._bitmap_l2_encode_token = null;
        // 在途解码允许的峰值字节（准入时记录：单份解码可超过压缩预算，并发恒 1）。
        this._bitmap_l2_decode_cap_bytes = 0;

        // 文档级 cleanup 去抖定时器
        this._doc_cleanup_timer = null;

        // 页面 offsetTop/offsetHeight 缓存（避免 _check_page_visibility 重复触发布局）
        this._page_positions = { tops: [], heights: [], stale: true };
    }

    // ====== 初始化 ======

    init(container) {
        this._scroll_container = document.getElementById('docReaderScrollContainer');
        
        // 创建阅读器自己的工具栏
        this._create_toolbar();
        this._apply_text_visibility();
        
        this._setup_toolbar_events();
    }

    // ====== 面板管理 ======

    async open(folder_index, page_index = 0) {
        const prev = this._open_seq;
        let resolve_cur;
        this._open_seq = new Promise(r => { resolve_cur = r; });
        // 请求时即登记序号：排队等待期间若来了更新的请求，本次直接放弃
        const my_req_id = ++this._open_req_id;
        await prev;

        // 合并过期请求：高负载下串行队列排空慢，逐个执行过期的打开
        // 会让快速连点标签明显卡顿；此处尚未做任何状态变更，可安全退出
        if (my_req_id !== this._open_req_id) {
            resolve_cur();
            return;
        }

        try {
            window.__vpOpenTrace?.mark?.('reader:open', { folder: folder_index });
            const folder = window.state.fileList[folder_index];
            if (!folder || !folder.pages || folder.pages.length === 0) return;

            // 后台被 LRU 卸载的文档先懒重载。放在关闭当前文档之前：
            // 重载失败时保留现有视图，而不是落到空白的主页
            if (!folder.pdfDoc && window.main_ensure_folder_doc) {
                const ok = await window.main_ensure_folder_doc(folder);
                if (!ok) return;
            }

            if (this.is_open) {
                await this.close();
            }
            this._active_folder = folder;
            this.folder_index = folder_index;

            // GPU 掉线探针：整个打开/阅读期间常驻（1×1 WebGL，监听
            // webglcontextlost/restored + isContextLost 轮询兜底）。
            // close() 成对拆除；掉线后的统一恢复入口见 render.js。
            this._dr_setup_gpu_watch();

            // 取证快照管线（F4-A）：拓扑事件环形缓冲 + 监听挂接（close 成对拆除）。
            // 触发点组装的结构化快照经 diag_write_snapshot 落盘 config_dir/diag/。
            this._diag_init();
            this._diag_attach_topology_listeners();

            // 渲染线程预热（阶段 A2）：把 worker 创建 + 文档投递/解析提前到 open 起点，
            // 与主线程 DOM 构建、面板动画、首屏解析并行。此后首帧 _render_pdf_page_direct
            // 调 ensure_document 时命中 _open_serial 链，不再现场等待冷启动。
            // 纯加速：任何失败都静默，回退主线程路径照旧。
            if (folder.pdfDoc) {
                this._ensure_render_host().then((host) => {
                    if (host && this._active_folder === folder) {
                        host.ensure_document(folder.pdfDoc).catch(() => {});
                    }
                }).catch(() => {});
            }

            // 阅读器内加载层：覆盖"打开文档 → 构建 DOM → 首屏渲染"与切标签的 DOM 重建期，
            // 仅当首屏 DOM 真正渲染完成（_render_pdf_page_direct 内 _pending_first_render 判定）才隐藏。
            // 首页（startupScreen）首次导入走全屏遮罩（#loadingOverlay），此处不重复叠加。
            this._pending_first_render = true;
            if (!document.getElementById('loadingOverlay')) this._show_reader_loading();
            if (this._open_loading_timer) clearTimeout(this._open_loading_timer);
            this._open_loading_timer = setTimeout(() => {
                if (this._pending_first_render) {
                    this._pending_first_render = false;
                    this._hide_reader_loading();
                }
            }, 8000);

            if (window.main_submit_stroke) {
            await window.main_submit_stroke();
        }
        if (window.batchDrawManager) {
            window.batchDrawManager.batch_draw_delete_all();
        }
        if (window.main_update_mode) {
            window.main_update_mode('move');
        }

        // 历史隔离
        window.__HISTORY_ISOLATED = true;
        this.saved_history_state = {
            undo_list: [...history_state.undo_list],
            redo_list: [...history_state.redo_list],
            on_state_change: history_state.on_state_change
        };
        history_init_manager({
            on_state_change: () => {
                this._update_button_status();
                // 历史变化（画笔/擦除/undo/redo/清空）→ 防抖落盘
                this._schedule_annotation_save();
            }
        });

        this.page_manager.init_from_folder_pages(folder.pages);
        // 诊断初始化 + 手动导出（控制台执行 window.__drDump() 查看现场）
        this._diag_journal = [];
        this._diag_last_lens = new Map();
        // 「有批注的页」集合：诊断哨兵只扫这里，不再每帧遍历整份页表
        this._pages_with_strokes = new Set();
        this._diag_suppress = false;
        // 缓存就绪门闩：恢复完成前禁止"空页面"延迟判定（见 _init_page_tiles）
        this._cache_ready = false;
        window.__drDump = () => this._dr_diag_dump('manual dump');
        this._dr_diag('open', { pages: folder.pages.length });
        this.active_page_index = page_index;
        this.page_manager.current_index = page_index;

        // 从缓存恢复批注（与 DOM 构建并行 I/O）
        const cachePromise = this._load_annotations_from_cache();

        this._build_page_dom();
        window.__vpOpenTrace?.mark?.('reader:dom-built', { pages: folder.pages.length });

        // 确保滚动容器事件已绑定（close() 可能已移除）
        this._setup_events();
        this._setup_keyboard_events();

        // 创建文档阅读器专用的橡皮擦提示元素（与 blackboard 模式一致）
        this._create_eraser_hint();

        // 默认启用移动模式，允许立即拖拽平移（不设为批注模式）
        this._set_draw_mode('move');

        // 等待缓存就绪
        const saved_state = await cachePromise;
        window.__vpOpenTrace?.mark?.('reader:cache-loaded', { has_state: !!saved_state });
        // 批注已恢复：此后"空页面"延迟判定才是可靠的
        this._cache_ready = true;

        // 页面旋转必须在任何首屏渲染之前落位：它是 getViewport 的入参，
        // 晚一步就会先按 0° 栅格化一批页面，再全部作废重来。
        // 这里直接赋值而不走 set_page_rotation：那条路径会清空批注，而批注
        // 刚从缓存恢复（缓存里本就是「旋转后已清空」的状态，无需再清一次）。
        this._page_rotation = (((saved_state?.page_rotation | 0) % 360) + 360) % 360;

        // 开页自愈看门狗：批注已恢复，立即开始校验渲染结果
        this._start_open_watchdog();

        // 窗口/容器几何变化响应：观测滚动容器本身（窗口拖拽/最大化/贴靠、面板
        // 显隐、筛选栏换行等所有几何来源统一覆盖）。_last_resize_base_w 重置为
        // -1，保证 open 后的首次重布局必定执行——阅读器关闭期间（主页）发生的
        // 窗口 resize 无人处理，且此后不会再有 resize 事件，只能在打开时对齐
        this._last_resize_base_w = -1;
        this._last_resize_container_h = -1;
        this._setup_container_resize_observer();
        // 每次 open 重挂工具栏尺寸观测：close() 断开了它，而工具栏节点常驻
        // DOM（_create_toolbar 会因已存在而早退），不重挂就会在第一次关闭后
        // 永久失效，工具栏高度变化不再同步给侧边栏。
        this._observe_toolbar_band();

        // 恢复上次的缩放/位置/页码，或使用传入的 page_index。
        // 缓存保存后的窗口尺寸若已变化，绝对偏移失效（_adopt_saved_zoom 内处理）
        let target_page = page_index;
        let saved_offsets_valid = false;
        if (saved_state && saved_state.active_page_index >= 0) {
            target_page = saved_state.active_page_index;
            saved_offsets_valid = this._adopt_saved_zoom(saved_state, this._get_page_base_width());
        }
        // 同步当前页状态：open() 入口的 active 是调用参数（常为 0），
        // 缓存视图恢复后必须一并对齐，否则 near_active 门控（看门狗补建/
        // 预加载/预渲染/batch_draw 绑定）全部指向错误页，目标页批注缺失
        this.active_page_index = target_page;
        this.page_manager.current_index = target_page;

        // GPU renderer 探测：打开文档时无条件跑一次。
        // 起因（2026-10-02）：该诊断原先只在「出现 >=300ms 的 LoAF 长帧」时才
        // 触发，于是没有超长帧、或 LoAF 在此 WebView 不可用时，window.__gpu_info
        // 永远不存在——而「是否软件光栅化」直接决定栅格化分辨率的取舍（软件
        // 光栅下像素成本远高于 GPU，动态分辨率的力度要更大）。必答项不能挂在
        // 条件触发上。成本：一个小 WebGL 上下文，探测后立即 loseContext 释放。
        try { window.__probeGpu && window.__probeGpu(); } catch (_) {}


        // 打开期预渲染锁：面板尚未激活（下方 458 行才 add('active')），
        // 此间容器几何为 0，_on_page_visible 若栅格化会得到错位瓦片、并在
        // 面板稳定后被 491 行的 _dr_apply_scale 二次重建——纯属浪费。
        // 锁定期间 _on_page_visible 只标记可见性，权威渲染统一延后到面板稳定后。
        this._open_prerender_locked = true;

        // 滚动到初始页面（会触发 _dr_apply_scale → _check_page_visibility → _on_page_visible → 首批页面渲染）
        await this._scroll_to_page(target_page);
        window.__vpOpenTrace?.mark?.('reader:scroll-done', { page: target_page + 1 });

        // 恢复缩放 transform（_scroll_to_page 内部会调 _dr_apply_scale，此处需重新设置）；
        // 窗口尺寸在缓存保存后已变化时偏移失效，保持 _scroll_to_page 的重新锚定结果
        if (saved_state && saved_state.active_page_index >= 0 && saved_offsets_valid) {
            this.dr_scale = saved_state.dr_scale;
            this.dr_canvas_x = saved_state.dr_canvas_x;
            this.dr_canvas_y = saved_state.dr_canvas_y;
            this.dr_cached_inv_scale = 1 / this.dr_scale;
            this._dr_update_move_bound();
            this._dr_update_canvas_position();
            this._dr_sync_transform(true);
        }

        // 打开完成自愈校验：可见/近活动页若有批注但从未真正建 tile
        //（缓存恢复前的误判、或面板滑入动画期间的几何测量偏差导致可见性检查漏标记），
        // 此处强制补初始化，保证二次打开时历史批注立即可见，无需用户交互触发
        // 注意：面板激活前几何为 0，锁定期间跳过实际栅格化，交给面板稳定后的权威渲染
        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            const pd = this.page_manager.pages_list[i];
            if (!pd?.page_element || pd.tile_renderer) continue;
            if (pd.stroke_history.length === 0) continue;
            if (!(pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) continue;
            // 标记需要重建；锁定期间不栅格化（避免错位瓦片），延后到 491 行权威渲染
            pd._tiles_deferred = false;
            pd.is_tiles_initialized = false;
            if (this._open_prerender_locked) continue;
            this._dr_diag('heal-init', { page: i + 1, hist: pd.stroke_history.length });
            this._resize_page_layout(i, this._get_page_base_width());
            this._init_page_tiles(i);
            this._update_overlay_size(i);
        }

        // 打开期间 fileList 可能因其他标签的关闭/拖拽排序而变化，
        // 按对象引用重新定位索引；若该文档已被移除则放弃本次打开（由 close 统一回收资源）
        const live_folder_index = window.state.fileList.indexOf(this._active_folder);
        if (live_folder_index < 0) {
            await this.close(true);
            return;
        }
        this.folder_index = live_folder_index;

        this.is_open = true;
        // 打开完整走完（缓存批注已恢复、视图已就位）才允许快照落盘
        this._save_ready = true;
        // 新文档新会话：清空上一份文档遗留的远跳确认与渲染连败状态
        this._pending_far_target = -1;
        this._render_fail_streak = 0;
        // 重载退避同属会话状态：新文档从「首次重载立即」起步
        this._doc_reload_last_at = 0;
        this._doc_reload_backoff_ms = 0;

        // LRU 记录 + 按需卸载最久未使用的后台文档（控制多标签常驻内存）
        folder._last_used = Date.now();
        if (window.main_evict_background_docs) {
            window.main_evict_background_docs(this._active_folder);
        }

        // 小黑板按文档隔离（默认开启）：同步当前 PDF 标签的 md5
        // （板关闭时仅记录目标，板打开时即时切换内容）。
        if (window.blackboardManager?._bb_set_active_md5) {
            window.blackboardManager._bb_set_active_md5(this._active_folder?.fileMd5 || null);
        }

        // 空闲时间预加载附近页面的 PDFPage 到缓存（提升后续滚动/缩放渲染速度）
        this._idle_preload_pages(target_page);

        const panel = document.getElementById('documentReaderPanel');
        if (panel) panel.classList.add('active');

        this._switch_toolbar(true);
        this._update_page_indicator();
        this._sync_page_buttons();
        this._update_button_status();

        // 更新UI状态（隐藏启动界面）
        if (window.main_update_ui_state) {
            window.main_update_ui_state();
        }

        // ===== 首次渲染调度 =====
        // 滑入动画靠 CSS transform 实现，transform 不改变布局盒：容器 clientWidth/Height 与
        // 可见域在动画期间即有效、几何可信。故先解除预渲染锁并触发首批渲染，让首屏在动画
        // 进行中即出现（直接切入观感）；动画结束后的 _dr_apply_scale 再做一次幂等校正。
        // 动画期间被关闭则直接放弃。
        this._open_prerender_locked = false;

        // 几何缓存全部失效，按当前布局重算
        this._cached_container_rect = null;
        this._dr_transform_changed = true;
        this._dr_mb_dom_dirty = true;
        this._invalidate_page_positions();
        this._dr_cancel_zoom_debounce();

        // 重应用保存的视图状态（_scroll_to_page 会重置偏移），随后统一触发首批渲染；
        // 偏移已随窗口尺寸变化失效时保持锚定结果不回填
        if (saved_state && saved_state.active_page_index >= 0 && saved_offsets_valid) {
            this.dr_scale = saved_state.dr_scale;
            this.dr_canvas_x = saved_state.dr_canvas_x;
            this.dr_canvas_y = saved_state.dr_canvas_y;
            this.dr_cached_inv_scale = 1 / this.dr_scale;
        }
        // impulse：打开时恢复保存的视图状态是冲量，不是手势
        this._dr_apply_scale(true);

        await this._wait_panel_settled(panel);
        window.__vpOpenTrace?.mark?.('reader:panel-settled');
        if (!this.is_open) return;

        // 面板已稳定：几何已可信，强制执行一次全量重布局，对齐阅读器关闭期间
        // （主页）发生的任何窗口尺寸变化——主页调整窗口大小后打开 PDF 即在此处
        // 得到正确布局；随后 _handle_reader_resize 末尾的 _dr_apply_scale 会以
        // 确定后的几何再触发一次幂等渲染，纠正滑入动画期间的任何偏差
        this._cached_container_rect = null;
        this._dr_transform_changed = true;
        this._dr_mb_dom_dirty = true;
        this._invalidate_page_positions();
        this._dr_cancel_zoom_debounce();
        this._sync_reader_overlay_size();
        this._handle_reader_resize();

        // 并行回填剩余页真实尺寸：首屏已用首页真实尺寸即时渲染，
        // 其余页尺寸在后台流式读取（不阻塞首屏），到位后一次性重排 + 按真实尺寸重渲染活动页
        if (this._active_folder?._pages_estimated) {
            this._stream_remaining_page_dims();
        }

        // 兜底：可见/邻近页若有批注但瓦片缺失或内容为空，强制补建/重绘。
        // 注意：恢复目标页常是未加载的虚拟化页（373 页文档按需加载），
        // 此时 tile_renderer 为空——必须先 _ensure_page_runtime_dom 补齐
        // 占位符/layers/tiles 容器，再走初始化，否则永远缺瓦片。
        const pages = this.page_manager.pages_list;
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd?.page_element || pd.stroke_history.length === 0) continue;
            if (!(pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) continue;

            if (!pd.tile_renderer || pd._tiles_deferred) {
                this._ensure_page_runtime_dom(i);
                pd._tiles_deferred = false;
                pd.is_tiles_initialized = false;
                this._resize_page_layout(i, this._get_page_base_width());
                pd._tiles_force = true;
                this._init_page_tiles(i);
                pd._tiles_force = false;
                this._update_overlay_size(i);
            } else {
                this._render_page_strokes(i);
            }
            pd.tile_renderer?.update_visible_tile_dpr(this.dr_scale, false, true);
        }
    } finally {
        resolve_cur();
    }
    }

    // ===== 视图常驻（多标签平衡取向，state.viewKeepAlive 开关）======
    // 开关关闭时 switch_to 退化为 open()（行为完全等同现状）。
    // 开关开启时：切走标签把 _zoom_wrapper 从文档树彻底移除（仅保留 JS 引用 +
    // 内存 tile 快照），使活动文档的 DOM 中只存在当前标签，消除后台标签的
    // 绘制/布局/样式重算开销；切回时把节点重新挂回即可秒恢复（节点未销毁，
    // canvas 位图仍保留），无需 close/open 全量重建。

    _capture_tab_view(folder) {
        if (!folder) return;
        // 以 folder 对象（稳定引用）为 key，避免标签关闭/重排导致数字索引偏移失效
        this._tab_views.set(folder, {
            zoomWrapper: this._zoom_wrapper,
            pageManager: this.page_manager,
            activeFolder: this._active_folder,
            folderIndex: this.folder_index,
            activePageIndex: this.active_page_index,
            drScale: this.dr_scale,
            drCanvasX: this.dr_canvas_x,
            drCanvasY: this.dr_canvas_y,
            drCachedInvScale: this.dr_cached_inv_scale,
            viewBaseW: this._get_page_base_width(),
            pagesWithTiles: this._pages_with_tiles,
            pagePositions: this._page_positions,
            savedHistoryState: this.saved_history_state,
            historyUndo: history_state.undo_list,
            historyRedo: history_state.redo_list,
            drawMode: this.draw_mode,
            pageRotation: this._page_rotation,
            annSaveTimer: this._ann_save_timer
        });
    }

    /** 丢弃某标签的保活视图（关闭非活动标签时调用）：删除快照并彻底释放其 detached DOM/GPU 内存 */
    discard_tab_view(folder) {
        if (!folder) return;
        const view = this._tab_views.get(folder);
        if (!view) return;
        this._tab_views.delete(folder);
        const w = view.zoomWrapper;
        if (w) {
            // 移除子节点触发 canvas 位图与显存回收（节点本就不在文档树）
            while (w.firstChild) w.removeChild(w.firstChild);
        }
    }

    _detach_current_view() {
        // 后台标签：将整个 _zoom_wrapper 从文档树彻底移除（仅保留 JS 引用）。
        // 活动文档的 DOM 中只剩余当前标签视图，后台标签零绘制/布局/样式重算开销。
        // 节点未被销毁，canvas 位图仍保留，切回时重新挂回即可秒恢复。
        if (this._zoom_wrapper && this._zoom_wrapper.parentNode) {
            this._zoom_wrapper.parentNode.removeChild(this._zoom_wrapper);
        }
    }

    // 切断 this.* 对已捕获视图的引用，使后续 close() 不会销毁保活视图
    _sever_active_refs() {
        // 手势/运动状态是阅读器级共享的，不属于任何一个保活视图：切走时就地
        // 作废。不做的话惯性 rAF / 翻页动画 / 滚轮 rAF 会继续在新标签的
        // wrapper 上写 transform（表现为切过去后新标签自己滑走），延后的
        // idle 收尾还会在恢复后重新钳制位置。pinch 源保留，恢复后继续用。
        this._dr_abort_gesture();
        // 懒加载挂起集合是按当前 page_manager 的页索引登记的：切标签即作废
        // （与 close 同一理由，_dr_prev_visible 由下一次扫描重建）
        this._dr_annotation_pending.clear();
        this.page_manager = new DocumentReaderPageManager();
        // 预加载集合同理：骨架随保活视图一起留在后台标签，索引对新文档毫无意义；
        // 不清理还会占满新标签的预加载名额（上限按集合大小计）。
        this._dr_annotation_preload_set.clear();
        this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
        this._dr_preload_sig = null;
        this._dr_preload_pool_clear();
        this._zoom_wrapper = null;
        this.is_open = false;
        this._save_ready = false;
        this._ann_save_timer = null;
        // PDFPage LRU 是实例级、按 page_index 索引的：换到另一份文档后，
        // 旧文档的 PDFPageProxy 会被新文档同页码的渲染命中并使用（主线程回退
        // 与侧边栏缩略图都直接读这张表）→ 画出另一份文档的内容。直接清空：
        // pdf.js 的 PDFDocumentProxy 内部仍缓存已解析页，代价只是一次
        // getPage 往返，远小于「显示错页」的代价。
        this._pdf_page_cache?.clear();
    }

    _restore_tab_view(index, view) {
        // 注意：viewBaseW 与当前基准宽不一致的快照在 switch_to 中已被丢弃并走
        // 完整 open 重建（快照的页盒/tile/批注坐标全是旧基准宽，局部修补不可靠），
        // 此处正常情况下尺寸必然一致，直接恢复快照即可
        this.page_manager = view.pageManager;
        this._zoom_wrapper = view.zoomWrapper;
        this._active_folder = view.activeFolder;
        this.folder_index = index;
        this.active_page_index = view.activePageIndex;
        this.page_manager.current_index = view.activePageIndex;
        this.dr_scale = view.drScale;
        this.dr_canvas_x = view.drCanvasX;
        this.dr_canvas_y = view.drCanvasY;
        this.dr_cached_inv_scale = view.drCachedInvScale;
        this._pages_with_tiles = view.pagesWithTiles;
        this._page_positions = view.pagePositions;
        this.saved_history_state = view.savedHistoryState;
        this.draw_mode = view.drawMode;
        // draw_mode 是直接恢复的（不经过 _set_draw_mode），pinch 死区与工具按钮
        // 高亮必须跟着重配：否则会沿用上一个标签的模式（批注的 220ms 启动延迟 /
        // 40px 启动距离会让 move 模式捏合像「没反应」；按钮高亮错位时点击
        // 「已高亮」的按钮走的是打开笔面板而不是切换模式）。
        this._apply_pinch_mode();
        this._sync_draw_mode_buttons();
        // 旋转是**每文档**状态：留在单个实例字段上会在多标签切换时串味
        // （A 文档转 90° → 切到 B 文档也变 90°）。必须随 tab view 存取。
        // ?? 0 兼容捕获旋转功能之前就已存在的旧 view 快照。
        this._page_rotation = view.pageRotation ?? 0;
        this._ann_save_timer = view.annSaveTimer;
        this.is_open = true;
        this._save_ready = true;
        this._open_prerender_locked = false;

        if (view.zoomWrapper && view.zoomWrapper.parentNode) {
            view.zoomWrapper.parentNode.removeChild(view.zoomWrapper);
        }
        if (this._scroll_container) this._scroll_container.appendChild(view.zoomWrapper);

        this._dr_update_move_bound();
        this._dr_update_canvas_position();
        this._dr_sync_transform(true);
        this._check_page_visibility();
        this._update_page_indicator();
        this._update_button_status();
        if (window.batchDrawManager) window.batchDrawManager.batch_draw_delete_all();
    }

    async switch_to(index) {
        if (!this._view_keep_alive()) {
            await this.open(index);
            return;
        }
        const fileList = window.state.fileList || [];
        const folder = fileList[index];
        if (!folder) return;
        if (this.is_open && this.folder_index === index) {
            if (window.main_update_tabs) window.main_update_tabs();
            return;
        }
        if (!folder.pdfDoc && window.main_ensure_folder_doc) {
            const ok = await window.main_ensure_folder_doc(folder);
            if (!ok) return;
        }
        // 笔画进行中切标签：先把这一笔提交给**当前**文档（此刻 page_manager
        // 仍是旧标签的）。否则手指抬起时 inputUp 会用已恢复的新标签
        // page_manager 收笔，笔迹被写进另一个文档，undo 记录也进新标签的历史。
        if (this.is_drawing) {
            this.is_drawing = false;
            this._strokeFingerId = null;
            this.draw_canvas_rect = null;
            await this._submit_stroke();
            this.batch_draw?.batch_draw_delete_all?.();
        }
        if (this.is_open) {
            this._capture_tab_view(this._active_folder);
            this._detach_current_view();
            this._sever_active_refs();
        }
        const view = this._tab_views.get(folder);
        if (view) {
            // 窗口尺寸在该标签后台期间变化：保活快照的页盒/tile/批注坐标全是
            // 旧基准宽下的产物，局部修补不可靠，丢弃快照走完整 open 重建
            // （缓存批注恢复按 coord_width 自动补偿缩放，视图按 view_base_w 重新锚定）
            const cur_base_w = this._get_page_base_width();
            const base_changed = !view.viewBaseW || Math.abs(view.viewBaseW - cur_base_w) > 1;
            if (base_changed) {
                this.discard_tab_view(folder);
                await this.open(index);
                this._capture_tab_view(this._active_folder);
            } else {
                this._restore_tab_view(index, view);
            }
        } else {
            await this.open(index);
            this._capture_tab_view(this._active_folder);
        }
        // 小黑板按文档隔离：同步当前 PDF 标签的 md5
        if (window.blackboardManager?._bb_set_active_md5) {
            window.blackboardManager._bb_set_active_md5(this._active_folder?.fileMd5 || null);
        }
        if (window.main_update_tabs) window.main_update_tabs();
        if (window.main_update_ui_state) window.main_update_ui_state();
    }

    /**
     * 开页自愈看门狗。
     *
     * 面板滑入动画、content-visibility、异步 DPR 更新等瞬态因素可能让首批
     * 可见性检查漏标记或瓦片被清空后未回填，表现为"历史批注空白、动态 DPR
     * 停在初始档位，需平移/落笔后才恢复"。
     *
     * 打开后约 2 秒内每 250ms 校验一次可见/邻近页：
     *   - 有批注但未建 tile（含被误标 deferred）→ 强制补建；
     *   - 已建 tile 但像素探针显示无内容 → 强制全量重绘 + 重同步 DPR。
     * 连续两次无需修复（稳定）或达到次数上限即停止。
     */
    _start_open_watchdog() {
        if (this._open_watchdog_timer !== null) clearTimeout(this._open_watchdog_timer);
        let attempts = 0;
        let clean_streak = 0;
        // 已探过且确认有内容的页：本轮看门狗内不再回读。
        // diag_content_ratio(true) 是同步 GPU→CPU 回读（每块 tile 一次 getImageData），
        // 而看门狗最多 8 轮 × 窗口内每个有笔迹的页。参数在这 2 秒内不变，同一页
        // 探出「有内容」后重复探测的结果只可能一样；只有探出「全空」的页才需要
        // 下一轮复探，确认强制重绘是否生效。
        const probed = new Set();
        const tick = () => {
            this._open_watchdog_timer = null;
            if (!this.is_open || !this.page_manager) return;
            attempts++;
            let repaired = false;
            const pages = this.page_manager.pages_list;
            // 只看活动页附近的固定窗口：半径是常数，不随文档页数 N 增长。
            // 否则 400 页文档 × 8 轮 × 每帧全表扫描就是 O(8N) 的隐性开销。
            const center = this.active_page_index >= 0 ? this.active_page_index : 0;
            const radius = this._tile_keep_distance + 8;
            const lo = Math.max(0, center - radius);
            const hi = Math.min(pages.length - 1, center + radius);
            for (let i = lo; i <= hi; i++) {
                const pd = pages[i];
                if (!pd?.page_element || pd.stroke_history.length === 0) continue;
                if (!(pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) continue;

                if (!pd.tile_renderer || pd._tiles_deferred) {
                    // 漏初始化：清除误标并强制补建。
                    // 虚拟化页必须先补齐运行时 DOM（占位符/layers/tiles 容器）
                    this._dr_diag('wdg-init', { page: i + 1, hist: pd.stroke_history.length });
                    this._ensure_page_runtime_dom(i);
                    pd._tiles_deferred = false;
                    pd.is_tiles_initialized = false;
                    this._resize_page_layout(i, this._get_page_base_width());
                    pd._tiles_force = true;
                    this._init_page_tiles(i);
                    pd._tiles_force = false;
                    this._update_overlay_size(i);
                    pd.tile_renderer?.update_visible_tile_dpr(this.dr_scale, false, true);
                    repaired = true;
                } else if (!probed.has(i)) {
                    // 先做零回读的存活判断：没有任何有尺寸的瓦片时，探针只会遍历一遍
                    // 空网格、返回 tilesAlive=0，白白承担一次回读路径。
                    const alive = (pd.tile_renderer.tileInfos || []).some(
                        info => info.canvas && info.canvas.width > 0 && info.canvas.height > 0);
                    if (!alive) continue;
                    probed.add(i);
                    // 瓦片存在但探针显示全空 → 被清空后未回填，强制重绘
                    // 每块瓦片一次同步 GPU→CPU 回读：8K 一页几十块能把主线程
                    // 占住几百毫秒（真机 LoAF 实测 346ms）。只看门狗需要的
                    // 「是否全空」判断，等距抽样 8 块足够，不能全量回读。
                    const probe = pd.tile_renderer.diag_content_ratio(true, 8);
                    if (probe.tilesAlive > 0 && probe.tilesWithContent === 0) {
                        // 仍为空：下一轮允许复探（重绘可能已生效）
                        probed.delete(i);
                        this._dr_diag('wdg-repaint', { page: i + 1, hist: pd.stroke_history.length });
                        this._render_page_strokes(i);
                        pd.tile_renderer.update_visible_tile_dpr(this.dr_scale, false, true);
                        repaired = true;
                    }
                }
            }

            clean_streak = repaired ? 0 : clean_streak + 1;
            if (clean_streak >= 2 || attempts >= 8) return;
            this._open_watchdog_timer = setTimeout(tick, 250);
        };
        this._open_watchdog_timer = setTimeout(tick, 300);
    }

    /**
     * 等待阅读器面板几何可用。
     *
     * 面板只做 `transform: translateY` 动画（styles.css .document-reader-panel），
     * transform **不改变布局宽度** —— 后续 _handle_reader_resize / 页尺寸回填
     * 读到的 clientWidth 从第一帧起就是终态，等整段 0.35s 过渡毫无收益。
     * 实测这段等待在打开链路上占 0.4–1.3s（transitionend 丢失时走 400ms 兜底）。
     *
     * 仍然保留 transitionend 监听：万一将来给面板加宽度/布局动画，它会照常等；
     * S3：兜底不再是 120ms 定值，而是「连续两帧 clientWidth 相同」。
     * transform 不影响布局宽度 —— 面板一旦 display 就已是终态宽度，第一帧即可读到；
     * 定值兜底只是把一个"已经稳定的事实"再等 120ms。连续两帧相同则确认
     * 宽度真的不会再变（万一将来加了宽度动画也能等住），否则继续等。
     * 因此这里的等待 ≈ 1 帧（~16ms），定值 120ms 是过去式的浪费。
     * @param {HTMLElement|null} panel
     * @returns {Promise<void>}
     */
    _wait_panel_settled(panel) {
        return new Promise(resolve => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                this._panel_settle_finish = null;
                if (panel) panel.removeEventListener('transitionend', on_end);
                if (this._panel_settle_raf !== null) {
                    cancelAnimationFrame(this._panel_settle_raf);
                    this._panel_settle_raf = null;
                }
                if (this._panel_settle_timer !== null) {
                    clearTimeout(this._panel_settle_timer);
                    this._panel_settle_timer = null;
                }
                resolve();
            };
            const on_end = (e) => {
                // 只认面板自身的 transform 过渡（子元素过渡会冒泡）
                if (e.target === panel && e.propertyName === 'transform') finish();
            };
            this._panel_settle_finish = finish;
            if (!panel) { finish(); return; }
            panel.addEventListener('transitionend', on_end);
            // 连续两帧 clientWidth 相同 → 宽度已稳定。transform 不改布局宽度，
            // 所以通常第一帧读完第二帧确认就 resolve（≈1 帧，而非定值 120ms）。
            let last_w = -1;
            const probe = () => {
                if (done) return;
                const w = panel.clientWidth;
                if (w > 0 && w === last_w) { finish(); return; }
                last_w = w;
                this._panel_settle_raf = requestAnimationFrame(probe);
            };
            this._panel_settle_raf = requestAnimationFrame(probe);
            // 兜底：极端场面（面板隐藏 / 布局冻结）下宽度永远读不到，
            // 仍须给出一个上限，否则首屏会被无限挂住。
            this._panel_settle_timer = setTimeout(finish, 900);
        });
    }

    /**
     * 采用缓存视图的缩放/偏移。
     *
     * dr_canvas_x/y 是保存时刻窗口几何下的绝对像素，窗口尺寸跨会话变化后直接
     * 恢复会把页面定到错误位置（"主页调整窗口大小后打开 PDF 异常"的根源）。
     * 基准宽度一致 → 完整恢复；不一致（或旧缓存无基准记录，保守视为不一致）
     * → 保留等比换算后的缩放、清零偏移，由 _scroll_to_page 按当前几何重新锚定。
     * @param {object} saved_state 缓存视图状态
     * @param {number} cur_base_w 当前基准页宽（_get_page_base_width()）
     * @returns {boolean} 偏移是否有效（调用方据此决定是否在 _scroll_to_page 后重应用）
     */
    _adopt_saved_zoom(saved_state, cur_base_w) {
        const saved_base_w = saved_state.view_base_w || 0;
        const width_changed = saved_base_w > 0
            ? Math.abs(saved_base_w - cur_base_w) > 1
            : true;
        if (width_changed && saved_base_w > 0) {
            // 等比换算缩放，保持页面的观感大小不变
            const ratio = saved_base_w / cur_base_w;
            this.dr_scale = Math.min(this.dr_max_scale,
                Math.max(this.dr_min_scale, saved_state.dr_scale * ratio));
        } else {
            this.dr_scale = saved_state.dr_scale;
        }
        this.dr_cached_inv_scale = 1 / this.dr_scale;
        if (width_changed) {
            this.dr_canvas_x = 0;
            this.dr_canvas_y = 0;
            return false;
        }
        this.dr_canvas_x = saved_state.dr_canvas_x;
        this.dr_canvas_y = saved_state.dr_canvas_y;
        return true;
    }

    async close(force = false) {
        if (!this.is_open && !force) return;

        // 关闭即丢弃阅读器内加载层（切走/关闭时不再等待首屏）
        this._hide_reader_loading();

        // 复位打开期预渲染锁（快速关开时若旧 open 在锁定窗口被中断，
        // 必须主动解锁，避免新 open 的 _on_page_visible 被误锁导致白屏）
        this._open_prerender_locked = false;

        // 视图常驻：关闭活动标签时移除其保活快照（以 folder 对象为 key，
        // 不受 fileList 索引偏移影响；其余快照在切回时按原 key 命中）
        if (this._tab_views && this._active_folder) {
            this._tab_views.delete(this._active_folder);
        }

        // 清理窗口/容器尺寸响应管线（观测器 + 双通道定时器/raf）
        this._teardown_container_resize_observer();
        // 工具栏尺寸观测随阅读器一起结束（它服务于阅读器内的侧边栏让位高度）
        if (this._toolbar_band_observer) {
            try { this._toolbar_band_observer.disconnect(); } catch (_) {}
            this._toolbar_band_observer = null;
        }
        // 强制完成打开后的渲染等待（快速关开时旧回调不得触发；
        // 必须主动 finish，否则无过渡环境下 Promise 悬挂会卡死 open 队列）
        if (this._panel_settle_timer !== null) {
                clearTimeout(this._panel_settle_timer);
                this._panel_settle_timer = null;
            }
            if (this._panel_settle_raf !== null) {
                cancelAnimationFrame(this._panel_settle_raf);
                this._panel_settle_raf = null;
            }
        if (this._panel_settle_finish) {
            const settle_finish = this._panel_settle_finish;
            this._panel_settle_finish = null;
            settle_finish();
        }
        // 停止开页自愈看门狗
        if (this._open_watchdog_timer !== null) {
            clearTimeout(this._open_watchdog_timer);
            this._open_watchdog_timer = null;
        }
        // 清理挂起的主动保存（close 自身会做显式保存，避免重复写盘）
        if (this._ann_save_timer !== null) {
            clearTimeout(this._ann_save_timer);
            this._ann_save_timer = null;
        }

        // 清理 gesture 模块
        this._teardown_gesture();
        // 手势态/运动定时器一并作废：惯性 idle 收尾、排队中的 transform rAF、
        // 翻页动画与双指标记都没有 is_open 门控，留着会在下一次打开的文档上
        // 继续写 transform 或钳制位置（详见 _dr_abort_gesture 注释）。
        this._dr_abort_gesture();

        // GPU 掉线探针拆除（open 成对）：轮询定时器与 webgl 事件监听都不留，
        // 掉线标志复位——下一次打开重新检测（代次 _dr_gpu_epoch 保持单调，
        // 旧代次的内容标记在新文档里本就无效）。
        this._dr_teardown_gpu_watch();

        // 取证管线拆除（open 成对）：拓扑监听与环形缓冲不留到下一次打开
        this._diag_teardown();

        if (this._wheel_raf_id !== null) {
            cancelAnimationFrame(this._wheel_raf_id);
            this._wheel_raf_id = null;
        }
        // 惯性滚动 rAF 无 is_open 门控，不取消会泄漏到下一次打开：
        // 动量 tick 会在新文档缓存恢复前触发可见性检查（空批注误判源头之一）
        this._dr_cancel_momentum();
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
            this._smooth_transform_timeout_id = null;
        }
        if (this._zoom_complete_timer !== null) {
            clearTimeout(this._zoom_complete_timer);
            this._zoom_complete_timer = null;
        }
        this._dr_is_zooming = false;

        // 手势期渲染暂停状态收尾：恢复定时器与挂起提交（位图按归属释放）
        if (this._render_resume_timer !== null) {
            clearTimeout(this._render_resume_timer);
            this._render_resume_timer = null;
        }
        // 连点窗口与错峰排空兜底定时器：关闭时必须清，否则定时器在关闭后
        // 回调 _dr_drain_tile_init_queue，对已销毁的 pages_list 建瓦片
        if (this._dr_flip_drain_timer != null) {
            clearTimeout(this._dr_flip_drain_timer);
            this._dr_flip_drain_timer = null;
        }
        if (this._dr_motion_upgrade_timer != null) {
            clearTimeout(this._dr_motion_upgrade_timer);
            this._dr_motion_upgrade_timer = null;
        }
        this._dr_flip_recent_until = 0;
        this._dr_motion_dpr_until = 0;
        this._dr_moving_frames = 0;
        this._render_pause_until = 0;
        this._dr_scroll_crossed_page = false;
        for (const job of this._deferred_commits.values()) {
            this._dr_discard_commit_job(job);
        }
        this._deferred_commits.clear();
        // 手势期延后的批注瓦片队列一并作废（下次打开由可见性扫描重新驱动）
        this._dr_tile_init_queue.clear();
        this._dr_tile_init_draining = false;
        this._render_host?.set_throttled?.(false);

        // 清理预渲染队列
        this._cancel_prerender();
        // 可见性差集状态作废：换文档后旧页码不得参与下一份文档的 hidden 判定
        this._dr_prev_visible = null;
        // 懒加载挂起集合同样按文档作废（旧页码在新文档里毫无意义）
        this._dr_annotation_pending.clear();
        this._dr_annotation_preload_set.clear();
        this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
        this._dr_preload_sig = null;

        // 渲染线程：关闭文档（丢弃渲染线程侧字节副本与在途请求，worker 保留复用）
        this._render_host?.close_document();
        // 位图缓存整体作废（逐条 bitmap.close() 释放）
        this._bitmap_cache_clear();

        // 移除键盘事件监听器
        if (this._bound_handle_keydown) {
            document.removeEventListener('keydown', this._bound_handle_keydown);
            this._bound_handle_keydown = null;
        }

        this.is_open = false;
        window.__HISTORY_ISOLATED = false;

        await this._submit_stroke();
        this._hide_eraser_hint();

        // 移除橡皮擦提示元素
        if (this._eraser_hint && this._eraser_hint.parentNode) {
            this._eraser_hint.parentNode.removeChild(this._eraser_hint);
            this._eraser_hint = null;
        }

        // 移除阅读器 toast（若存在）
        const toast_el = document.getElementById('drReaderToast');
        if (toast_el) toast_el.remove();
        if (this._toast_timer !== null) {
            clearTimeout(this._toast_timer);
            this._toast_timer = null;
        }

        // 保存所有页的批注到缓存（含全局 undo/redo 历史）
        // 关闭路径跳过空闲调度立即写盘，保证退出时序确定
        await this._save_annotations_to_cache({ awaitIdle: false });

        // 保存最后打开的文档信息到 config（用于重启后恢复）
        await this._save_last_doc_state();

        // 恢复主画面历史
        if (this.saved_history_state) {
            history_state.undo_list = this.saved_history_state.undo_list;
            history_state.redo_list = this.saved_history_state.redo_list;
            history_state.on_state_change = this.saved_history_state.on_state_change;
            this.saved_history_state = null;
            history_handle_state_change();
        }

        this._destroy_lazy_loading();
        this._destroy_all_tiles();
        this._pages_with_tiles.clear();
        // 页上仍挂着的画布（可见页显示画布、换帧后未摘除的旧帧、页内其它 canvas）：
        // page_manager.destroy() 只归还 pdf_canvas，其余 canvas 会随页元素一起
        // 交给 GC。4K 单页整幅位图 78MB，多标签常驻下不能等 GC 才释放。
        for (const pd of this.page_manager?.pages_list || []) {
            const page_el = pd?.page_element;
            if (!page_el?.querySelectorAll) continue;
            for (const c of page_el.querySelectorAll('canvas')) {
                c.width = 0;
                c.height = 0;
            }
        }
        this.page_manager.destroy();

        // 清理 batch_draw 与覆盖层（像素释放与 DOM 摘除均由 OverlayManager.destroy 负责）
        if (this.batch_draw) {
            this.batch_draw.overlay.destroy();
            this.batch_draw.batch_draw_delete_all();
            if (window.ResolutionController && this._res_ctx) {
                window.ResolutionController.unregister_context(this._res_ctx);
                this._res_ctx = null;
            }
            this.batch_draw = null;
        }

        // 重置缩放状态
        this.dr_scale = 1;
        this.dr_canvas_x = 0;
        this.dr_canvas_y = 0;
        this.dr_is_scaling = false;
        this.dr_is_dragging = false;
        this._dragFingerId = null;
        this._strokeFingerId = null;
        this._ignoredFingerIds.clear();
        this.dr_move_bound = { min_x: 0, max_x: 0, min_y: 0, max_y: 0 };
        this.dr_cached_inv_scale = 1;
        this._dr_mb_cache_cw = -1;
        this._dr_mb_cache_ch = -1;
        this._dr_mb_cache_vw = -1;
        this._dr_mb_cache_vh = -1;
        this._dr_last_transform = { x: 0, y: 0, scale: 1 };
        this._dr_mb_cache_scale = -1;
        this._dr_flip_animate_cancel();
        this._zoom_wrapper = null;
        this._cached_container_rect = null;

        const panel = document.getElementById('documentReaderPanel');
        if (panel) panel.classList.remove('active');

        // 清理页面侧边栏（含旋转菜单 document 监听 / 搜索高亮浮层）
        this._close_page_sidebar();
        this._outline_ctrl?.clear();

        // 断开缩略图 IntersectionObserver（root 一并清掉：再打开侧边栏是新的容器）
        if (this._thumbnail_observer) {
            this._thumbnail_observer.disconnect();
            this._thumbnail_observer = null;
            this._thumbnail_observer_root = null;
        }
        // 释放缩略图缓存与条目 DOM 缓存（换文档后页码与内容全部作废）
        this._release_sidebar_items();

        // 实验性分层管线：必须在清空画布池之前释放。
        // 它的 release 会把背景画布归还到池里；若先清空，归还发生在清空之后，
        // 带 backing store 的旧纹理就带着 hybrid-active 状态残留在"已清空"的池中。
        this._hybrid?.close();

        // 释放 canvas 池
        this._canvas_pool.forEach(c => {
            c.width = 0;
            c.height = 0;
        });
        this._canvas_pool = [];
        // 显示画布池：关文档后不再复用，清空释放纹理
        this._display_canvas_pool.forEach(c => {
            c.__pooled = false;
            c.width = 0;
            c.height = 0;
        });
        this._display_canvas_pool = [];
        this._display_canvas_pool_bytes = 0;
        // 冷备同样整体归还（它只是「还没释放」的池外延）
        for (const c of this._display_canvas_spill || []) {
            c.width = 0;
            c.height = 0;
        }
        this._display_canvas_spill = [];

        // 释放缓存的 PDFPage 对象
        for (const pdf_page of this._pdf_page_cache.values()) {
            pdf_page.cleanup?.();
        }
        this._pdf_page_cache.clear();

        // 清理文档级 cleanup 定时器
        if (this._doc_cleanup_timer !== null) {
            clearTimeout(this._doc_cleanup_timer);
            this._doc_cleanup_timer = null;
        }

        // 清空增量回收队列：换文档后旧页索引不得被回收逻辑触达
        this._recycle_worklist.length = 0;
        this._recycle_keys.clear();
        this._recycle_queued = false;

        if (this._preload_idle_id !== null) {
            if (window.cancelIdleCallback) {
                window.cancelIdleCallback(this._preload_idle_id);
            } else {
                clearTimeout(this._preload_idle_id);
            }
            this._preload_idle_id = null;
        }

        if (this._scroll_container) {
            this._scroll_container.innerHTML = '';
        }

        this._switch_toolbar(false);

        // 清理缓存的 DOM 引用
        this._el_undo_btn = null;
        this._el_prev_btn = null;
        this._el_next_btn = null;
        this._el_page_indicator = null;
        this._el_move_btn = null;
        this._el_comment_btn = null;
        this._el_eraser_btn = null;

        // 统一清理激活文档状态：无论从哪条路径关闭（Esc/切标签/关标签），
        // folder_index 必须复位，否则主页与文档标签会同时高亮、拖拽映射错位
        this.folder_index = -1;
        this._active_folder = null;
        // 关闭后禁止快照落盘，直到下次 open() 完整走完
        this._save_ready = false;

        // 更新UI状态（显示启动界面）
        if (window.main_update_ui_state) {
            window.main_update_ui_state();
        }
    }

    /**
     * 获取当前激活文档的 folder 对象引用。
     * 标签重排/关闭可能让 folder_index 与 fileList 脱节，
     * 批注缓存与末次文档保存必须以 open 时捕获的对象引用为准，避免跨文档串写。
     */
    _get_active_folder() {
        return this._active_folder || window.state?.fileList?.[this.folder_index] || null;
    }

    static get _DR_COMMIT_THROTTLE_MS() { return 48; }
}

install_annotations(DocumentReaderManager);
install_pages_dom(DocumentReaderManager);
install_pages_render(DocumentReaderManager);
install_render(DocumentReaderManager);
install_render_hosts(DocumentReaderManager);
install_cache(DocumentReaderManager);
install_sidebar(DocumentReaderManager);
install_input(DocumentReaderManager);
install_motion(DocumentReaderManager);
install_toolbar(DocumentReaderManager);
install_layout(DocumentReaderManager);
install_navigation(DocumentReaderManager);
install_flip_window(DocumentReaderManager);
install_perf(DocumentReaderManager);
install_diag(DocumentReaderManager);

const documentReaderManager = new DocumentReaderManager();
window.documentReaderManager = documentReaderManager;
export default documentReaderManager;
