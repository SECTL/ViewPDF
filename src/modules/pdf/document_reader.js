/**
 * 文档阅读器管理器 —— 连续滚动、逐页批注、懒加载 + Canvas 分块渲染
 * 从顶部弹出的独立阅读面板，复用 main.js 的绘制管道与撤销系统
 * 工具栏全部在右侧，支持 IntersectionObserver 懒加载
 */

import { InputSource, PinchZoomSourceV2, ZoomWallDamper, PINCH_IGNORE_NEW_FINGER_AFTER_MS, PINCH_ANNOTATE_SCALE_ARM_PX } from '../gesture/index.js';
import { DocumentReaderPageManager } from './document_reader_page.js';
// 实验性分层混合渲染：独立管线，与下方旧栅格路径完全隔离。
// 旧路径只有一个总入口（_render_pdf_page_direct 顶部的 _hybrid.render）。
import { create_hybrid_pipeline } from './hybrid/pipeline.js';
import { create_outline_controller } from './outline.js';
import {
    history_execute_command,
    history_init_manager,
    history_validate_undo,
    history_validate_redo,
    history_handle_undo,
    history_handle_redo,
    history_handle_state_change,
    history_trim_undo_front,
    history_peek_undo,
    history_peek_redo,
    DrawCommand,
    ClearCommand,
    history_state
} from '../history.js';

/**
 * 页面栅格化 DPR 阶梯：请求渲染时向上取整到最近一档。
 *
 * 目的：连续缩放时 dr_scale 每步都在变，若按原始值逐次请求渲染，
 * 每次 150ms 缩放停顿都会触发全部可见页重新栅格化（频繁缩放的卡顿主因）。
 * 量化到阶梯后，只有跨越一档（约 ±20~30% 缩放）才真正重新渲染，
 * 档内缩放由 CSS transform 升/降采样覆盖，肉眼无感知差异。
 *
 * 边界：DPR 目标值仍唯一来自 ResolutionController（不引入第二份 DPR 公式），
 * 此处只量化「本次请求的栅格化密度」；向上取整保证清晰度永不低于控制器目标。
 */
const PDF_DPR_LADDER = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8];

function _pdf_quantize_render_dpr(d) {
    for (const r of PDF_DPR_LADDER) {
        if (r >= d - 1e-6) return r;
    }
    return d; // 超出阶梯上限（理论不会发生，dprMax 兜底）：原样返回
}

/**
 * 向下取阶梯档（硬上限专用）。
 * _pdf_quantize_render_dpr 向上取整是「清晰度永不低于目标」的保底，
 * 但位图宽度上限是**显存/纹理上传**的硬约束，向上取整会突破它——
 * 故上限路径必须用向下取整，语义与取整方向相反，不可混用。
 */
function _pdf_quantize_render_dpr_floor(d) {
    for (let i = PDF_DPR_LADDER.length - 1; i >= 0; i--) {
        const r = PDF_DPR_LADDER[i];
        if (r <= d + 1e-6) return r;
    }
    return PDF_DPR_LADDER[0];
}

/**
 * 单页位图的设备像素宽上限（见 _pdf_cap_render_dpr，勿删）。
 *
 * 依据：页面按 fit-width 铺满视口宽度（_get_page_base_width = 容器宽 - 32），
 * 而 A4 原生仅 595pt 宽——fit-width 下页面本身就放大了 3 倍以上。因此
 * 「位图宽度 = CSS 宽 × 显示DPR × 缩放比」在 DPR≥1.5 的笔记本上是纯粹的
 * 面积浪费：CSS transform 放大的是**显示层**，位图密度只需覆盖屏幕上真正
 * 看得见的那部分设备像素。
 *
 * 取 3072 = A4 约 370 DPI / Letter 约 360 DPI，已远超肉眼分辨阈
 * （正文在 fit-width 下本就以 3x+ 原生尺寸呈现）。
 */
/** 单页位图的设备像素宽上限默认值（可运行时改，见 __setRasterCap）。
 *
 * 取 2048 = A4 约 248 DPI / Letter 约 240 DPI。这是主流 PDF 阅读器的常规量级
 * （Chrome 内置阅读器同档），正文清晰度无可见损失；1920 窗口 DPR=2 下
 * 单页纹理 31.5MB(2560 档) → **20.2MB**，栅格化耗时同比例下降。
 *
 * 为何一路下调：3072 时本机单页 45.4MB，四份真机 trace 显示 GPU 进程每秒
 * 跑 0.9~1.7 秒工作（主线程始终 0 个 ≥50ms 任务，瓶颈铁证在 GPU 侧），
 * 且渲染线程单页栅格化耗时 570~1240ms。栅格化耗时与 GPU 纹理量
 * **都随像素数线性增长**，降分辨率是唯一同时压住这两个成本的方向。
 * T4（2560 档）已把帧间隔 p90 从 205ms 拉回 17.6ms，主体稳在 60fps，
 * 但仍有 570ms 的单页栅格化毛刺——继续下调是唯一剩下的、无副作用的杠杆。
 *
 * 运行时可调而非写死：真机只有用户能定「清晰度 ↔ 流畅度」的平衡点。
 * Console 里 __rasterCap() 读当前值、__setRasterCap(px) 改（立即生效，
 * 下一帧起按新参数重渲染）。嫌糊就 __setRasterCap(2560) 现场调回。
 */
const PDF_RASTER_MAX_DEV_W_DEFAULT = 2048;

/**
 * 放大时的清晰度余量（上限 = 基准 × min(1+(scale-1), 余量)）。
 *
 * 为什么放大需要额外余量：页面盒的 CSS 宽**不随缩放变**（缩放是 wrapper 上的
 * CSS transform，位图被整体放大）。所以固定像素上限等于把放大后的清晰度一并
 * 钉死——1x 渲出的 1888px 位图在 4x 缩放下要铺开 7552 屏幕 CSS px，等于 4 倍
 * 上采样，看起来就是糊的。位图宽度必须随 scale 增长才可能在放大后仍然清晰。
 *
 * 为什么只给有限余量：全页按「放大后仍锐利」所需的密度栅格化，像素量随 scale
 * **平方**增长。css_w=1888 时 scale=4 想要 1:1 屏幕像素需位图宽 7552
 * = 322MB 单张纹理——这正是四份真机 trace 之前 552MB 那一档的由来。
 * 故余量封顶：默认 2 倍基准（2048→4096），即 1x→2x 放大时位图宽度翻倍
 * （dpr 1→2），有可感知的清晰度提升；再往上放大则封顶不再增长。
 *
 * 真正无上限的放大清晰度需要「只栅格化视口内的那一条带」（页级分块渲染），
 * 那是架构级改动，不在本次范围。
 */
const PDF_RASTER_ZOOM_HEADROOM = 2;

/**
 * 侧边栏缩略图的逻辑宽上限（CSS px），与高宽比。
 *
 * 两道降分辨率的闸门：
 *  1) 宽封顶：缩略图不是阅读对象，侧边栏再宽也不涨，矢量成本随宽度线性涨；
 *  2) DPR 恒为 1：缩略图走渲染线程 UI 档 calc_ui_dpr(1,1)，不再按屏幕 DPR=2
 *     双倍栅格化（那是 4 倍像素），显示时再由 CSS 放大到条目宽度。
 * 条目高不固定：按每页自己的宽高比算（横版页矮、竖版页高），缩略图与条目同比例，
 * 不再把任何一页塞进固定 3:4 的框里、四周留一圈空白。
 */
// 与 .dr-page-sidebar 300px 减去内边距后的实际条目宽（≈282 CSS px）对齐：
// 240 时缩略图总被 CSS 放大一截，1x 栅格化再放大就是肉眼可见的糊。
const SIDEBAR_THUMB_MAX_W = 280;
// 条目内容区宽 = 侧边栏 300 - 内容内边距 16 - 左右边框 4 = 280（与栅格化上限同值）
const SIDEBAR_ITEM_CONTENT_W = 280;
const SIDEBAR_ITEM_GAP = 6;                       // 与 .dr-page-sidebar-content 的 gap 同步
const SIDEBAR_ITEM_MIN_H = 96;                    // 极宽页面（长横幅）不至于缩成一条线
const SIDEBAR_ITEM_MAX_H = 720;                   // 极高页面（长卷轴）不至于一格吃掉整个侧边栏
const SIDEBAR_ITEM_DEFAULT_ASPECT = 0.70710678;   // 尺寸未知时按 A4 竖版兜底

/**
 * 翻页预加载窗口：当前页前后各 N 页预先按全量 DPR 栅格化，翻页时直接上屏，
 * 不等翻页发生后才渲染。历史上这里曾是 ±1（为避免一次翻页连带 6 次栅格化、
 * 163MB 位图、~26 帧提交尾巴），但代价是翻到邻页时经常还是白屏/模糊 ——
 * 产品要求改为「前后 10 页直接就绪」，用内存换零等待。
 * 渲染线程宿主仍以 _prerender_queue_max 限制在途数量，不会一口气派发 20 页。
 */
const NAV_PRERENDER_DISTANCE = 10;

/**
 * 批注模式的两指缩放死区：比移动模式大得多 —— 书写/扶屏时另一只手的轻微
 * 移动不该触发缩放。移动模式（draw_mode='move'）完全不放大死区，
 * 保持「一移动手指就缩放」的即时手感。
 */
const PINCH_ANNOTATE_TOLERANCE = { mouse: 1, touch: 16, stylus: 4 }; // 默认 PINCH.touch = 8
const PINCH_ANNOTATE_DEAD_BAND_RATIO = 0.004;  // 默认 0.001（距离比偏离 0.1%）
const PINCH_ANNOTATE_DEAD_BAND_MID_PX = 2.5;   // 默认 0.75px
const PINCH_START_DELAY_ANNOTATE_MS = 200;     // 批注模式双指启动延迟，移动模式 0

/**
 * ===== 渲染性能档位（settings.renderPerfTier）=====
 *
 * 为什么要档位：四份真机 trace（2026-10-02）证明瓶颈**不在主线程**——
 * CrRendererMain 全程 0 个 ≥50ms 任务，33/33 卡顿帧主线程都空闲，而 GPU 进程
 * 每秒跑 0.9~1.7 秒工作。瓶颈是纹理吞吐，而纹理吞吐完全由「位图多大、常驻多少页、
 * 位图缓存留多少」决定 —— 这三项在不同机器上最优值差一个数量级：
 *
 *   核显 + 共享系统内存（本机 Intel UHD，1920 窗 DPR2）
 *       单页 19.2MB × ±5 窗口 11 页 = 212MB 常驻 + 128MB 位图缓存
 *   同机若不设限（DPR2 未收敛时）  单页 77MB  → 常驻 847MB
 *   5 代 i5 / 1366×768 / DPR1        单页 9.6MB × 11 = 106MB + 96MB
 *
 * 差别大到不能只给一个默认值，于是按档位下发：
 *   low      8GB 内存 / 核显 / 1366×768 一类：纹理与常驻都压到最低
 *   balanced 默认，OOBE 按硬件选出来的多数落在这一档
 *   high     独显或高分屏：放开到 2560 + 放大余量 2（2x 放大 1:1 锐利）
 *
 * ⚠️ 静止态的位图宽由 1:1 下限与 css_w 共同决定：`_pdf_cap_render_dpr` 的
 * 「不低于 1:1」守卫意味着 **DPR=1 的机器上 raster_max_dev_w 在 1x 时是空操作**
 * （控制器本来就要 1.0）。所以对非 HiDPI 屏，档位真正起作用的是位图缓存预算、
 * 虚拟化窗口、RENDER_MAX、canvas 池这几项，而不是位图宽。别把低配档做成
 * 「只降分辨率」——那样在 5 代机上等于什么都没做。
 */
/** 超过此页数才启用 DOM 虚拟化；短文档全部页常驻，省掉滑动中的 mount/unmount 往返 */
const DOM_VIRTUALIZE_MIN_PAGES = 100;

/** 连续移动期间禁止挂载视口外 DOM 的静默期（ms）。刻意与渲染暂停窗口
 *  （_render_pause_until = 120ms）分开：那个窗口控制 commit 挂起与渲染并发降级，
 *  动它会牵连整套渲染管线；而挂载门控只想知道「还在不在连续滑动」。 */
const MOUNT_IDLE_AFTER_MS = 100;

/**
 * 近邻预挂载页数：活动页前后各 N 页在首屏与扫描中主动建好 DOM，
 * 不依赖进入视口才现场 _ensure_page_element（同步建 canvas + 布局是翻页卡顿主源）。
 * 与 wrapper_keep_distance(±50 空壳窗口) 的区别：这里是**真实 DOM**，窗口更窄。
 */
const PREMOUNT_NEAR_PAGES = 5;
/** 高内存模式：预加载/预挂载窗口的放大倍数（仅内存充裕的电脑主动开启） */
const HIGH_MEMORY_PRELOAD_MULT = 3;

/** 距文档末尾 ≤ 此页数时，滑动期仍允许挂载（否则滑到最后必然白屏） */
const MOUNT_TAIL_EXEMPT_PAGES = 4;

/** 距文档末尾 ≤ 此页数时，尾部全部挂载（挂载窗口在文档末端不硬裁剪） */
const MOUNT_TAIL_KEEP_PAGES = 3;

const RENDER_PERF_TIERS = {
    low: {
        raster_max_dev_w: 1024,     // 仅影响放大上限；1x 由 1:1 下限兜住
        zoom_headroom: 1,           // 不给放大余量
        motion_dpr_max: 0.5,        // 运动期直接用占位密度
        bitmap_cache_bytes: 32 * 1024 * 1024,
        bitmap_cache_entries: 4,
        // 包裹常驻数三档统一 50（原先 3/6/8）：这一项控的是**空壳 DOM** 数量，
        // 不是渲染资源 —— 后者由 raster_max_dev_w / *_keep_distance / 缓存字节数
        // 决定。滑动卡顿的来源是滑到未挂载区才现场建 DOM，所以窗口要一次开到
        // 前后各 50 页；分档只会让低配机在滑动中重新体验同一卡顿。
        wrapper_keep_distance: 50,
        // 预加载窗口（页）：拉大以避免「稍微滑一点就开始现场加载」。
        // 这些是缓存/栅格化成本参数，三档保持 low ≤ balanced ≤ high。
        image_keep_distance: 8,
        blob_keep_distance: 10,
        prerender_distance: 6,
        prerender_urgent_span: 10,
        render_max: 1,              // 渲染线程并发：1
        canvas_pool_max: 1,
        // 显示画布池（虚拟化卸载归还的全尺寸画布）与瓦片像素预算。
        // 这三项此前写死在构造函数里，档位切换完全不生效。
        display_canvas_pool_bytes: 24 * 1024 * 1024,
        display_canvas_pool_count: 2,
        canvas_budget_bytes: 96 * 1024 * 1024,
        sidebar_thumbnail_cache_max: 12,
    },
    balanced: {
        raster_max_dev_w: 2048,
        zoom_headroom: 1.5,
        motion_dpr_max: 0.75,
        bitmap_cache_bytes: 96 * 1024 * 1024,
        bitmap_cache_entries: 8,
        wrapper_keep_distance: 50,    // 同 low：包裹常驻不分档
        image_keep_distance: 12,
        blob_keep_distance: 14,
        prerender_distance: 10,
        prerender_urgent_span: 16,
        render_max: 2,
        canvas_pool_max: 2,
        // 显示画布池 / 瓦片像素预算：中档即原构造函数里的写死值
        display_canvas_pool_bytes: 48 * 1024 * 1024,
        display_canvas_pool_count: 4,
        canvas_budget_bytes: 192 * 1024 * 1024,
        sidebar_thumbnail_cache_max: 24,
    },
    high: {
        raster_max_dev_w: 2560,
        zoom_headroom: 2,            // 2x 放大达屏幕 1:1
        motion_dpr_max: 0.75,
        bitmap_cache_bytes: 128 * 1024 * 1024,
        bitmap_cache_entries: 10,
        wrapper_keep_distance: 50,    // 同 low：包裹常驻不分档
        image_keep_distance: 16,
        blob_keep_distance: 18,
        prerender_distance: 14,
        prerender_urgent_span: 22,
        render_max: 2,
        canvas_pool_max: 3,
        // 高配：画布池与瓦片预算放开（独显/高分屏，纹理吞吐是瓶颈时多常驻几页更划算）
        display_canvas_pool_bytes: 64 * 1024 * 1024,
        display_canvas_pool_count: 6,
        canvas_budget_bytes: 256 * 1024 * 1024,
        sidebar_thumbnail_cache_max: 30,
    },
};
const RENDER_PERF_TIER_NAMES = ['low', 'balanced', 'high'];

/** 计算某一缩放级别下的位图宽上限（纯函数，便于单测） */
function _pdf_raster_limit(base_dev_w, scale, headroom) {
    const base = (base_dev_w > 0) ? base_dev_w : PDF_RASTER_MAX_DEV_W_DEFAULT;
    const s = (scale > 0 && Number.isFinite(scale)) ? scale : 1;
    const hr = (headroom >= 1 && Number.isFinite(headroom)) ? headroom : PDF_RASTER_ZOOM_HEADROOM;
    return base * Math.min(1 + Math.max(0, s - 1), hr);
}

/**
 * 把控制器给出的 DPR 目标夹到位图宽度上限之内。
 *
 * 未设上限时的实测（本机 DPR=2，A4，1920 窗口 fit-width，css_w=1888）：
 *   scale=1  → dpr 2   → 3776×5340 =  77MB 单张纹理
 *   scale=2  → dpr 4   → 7552×10680 = 308MB
 *   2560 窗口 scale=4 → dpr 4 → 10112×14300 = 552MB
 * 而 _pdf_commit_render_result 的 48ms 全局提交节流是按「单条 commit
 * 8~20MB 会引起 300~600ms 帧饿」标定的（见该处注释）——HiDPI 下每条都是
 * 它的 4~7 倍，节流只能限频、限不住单条体积。
 *
 * @param {number} max_dev_w - 该缩放级别下的位图宽上限（设备像素），
 *   由 _pdf_raster_limit 按 scale 算好后传入，以便运行时调参
 */
function _pdf_cap_render_dpr(css_w, dpr, max_dev_w) {
    if (!(css_w > 0)) return dpr;
    const limit = (max_dev_w > 0) ? max_dev_w : PDF_RASTER_MAX_DEV_W_DEFAULT;
    const cap = limit / css_w;
    if (!(dpr > cap)) return dpr;               // 未超上限：控制器目标原样保留
    let floored = _pdf_quantize_render_dpr_floor(cap);
    // 不得低于 1:1（每 CSS 像素至少 1 个设备像素）。绝对像素上限与 DPR 无关，
    // 宽窗上会把 DPR=1 用户一起压下去：css_w=2528 时 2048/2528=0.81 → 0.75x，
    // 即在非 HiDPI 屏上也主动糊图（229 DPI）。而宽窗本就有自然补偿——页面已被
    // 拉伸到 2528 css px，dpr 1 下已是 305 DPI，无需再降。上限只该在
    // 「css_w ≤ 上限」的窗口上起作用，那正是 HiDPI 成本失控的地方。
    if (floored < 1 && dpr >= 1) floored = 1;
    // 上限低于阶梯最低档（极窄视口 + 极高 DPR）：取最低档，宽度仍可能超
    // 上限——但此时位图本身极小，远在安全范围内，不引入无意义的失败分支。
    return Math.min(floored, dpr);
}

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
        this._toast_timer = null;

        this.last_x = 0;
        this.last_y = 0;
        this.cached_draw_type = null;
        this.cached_draw_color = null;
        this.cached_draw_line_width = null;
        this.current_pressure = 0.5;
        this.current_line_width = 5;
        this.last_line_width = 5;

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

        // 首屏后的「全文加载」进度轮询（RS 侧推送进度，见 _start_full_load_progress）
        this._fl_timer = null;               // 轮询定时器句柄
        this._fl_el = null;                  // 角落那行小字
        this._fl_path = null;                // 正在查询的 reloadPath
        this._fl_done = true;                // 初始即"已完成"，close 里的清理不会误判
        this._open_watchdog_timer = null;    // 开页自愈看门狗定时器
        this._last_resize_base_w = -1;       // 上次重布局的基准页宽（未变化则跳过重量通道）
        this._last_resize_container_h = -1;  // 上次重布局的容器高（高度变化仅需轻量校正）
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
        this._dr_multi_touch_active = false;  // 本轮手势是否用过双指（双指缩放/平移不触发惯性）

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
        // 程序化翻页的瞬时目标页索引（仅 _scroll_to_page 的 apply_scale 期间有效）。
        // 翻页目标必须立即按全量 DPR 栅格化：它是离散落点、用户正要盯着看，
        // 走运动期降密度只会「先 0.75x、停手 420ms 后再 force 升 1.25x」——
        // 两次栅格化 + 两次画布 backing store 重分配（后者是 ~200ms 帧饿元凶）。
        // 与 _dr_flipping_rapidly 的连点窗口无关：后者只管批注瓦片错峰。
        this._dr_flip_target = -1;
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
        this._DR_MOTION_DPR_HOLD_MS = 420; // 停止后维持低密度的时长（长窗出，防抖动）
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
        this._RENDER_MAX = 2;

        // ====== 手势期渲染暂停（平移/缩放流畅优先） ======
        // _render_pause_until 之前不启动新渲染、挂起渲染结果提交：
        // 平移/惯性/滚轮的每帧都会续期该期限，静默 120ms 后由
        // _dr_on_render_resume 补扫可见性恢复渲染（零遗漏，见方法注释）
        this._render_pause_until = 0;
        this._render_resume_timer = null;
        // 手势期挂起的渲染提交（page_index -> job）：多兆像素换帧不落在手势帧内
        this._deferred_commits = new Map();
        // 节流门挂起提交的自动回贴调度（rAF 幂等）；手势期挂起不调度，
        // 交给 _dr_on_render_resume 统一回贴（见 _dr_defer_commit 注释）
        this._dr_flush_scheduled = false;
        // 手势期延后初始化批注瓦片的页队列（错峰补建，见 _dr_defer_tile_init）
        this._dr_tile_init_queue = new Set();
        this._dr_tile_init_draining = false;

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
        this._display_canvas_pool_max_bytes = 48 * 1024 * 1024;
        this._display_canvas_pool_max_count = 4;

        // 实验性分层混合渲染管线（独立模块）。旧栅格路径只通过
        // _render_pdf_page_direct 顶部的 _hybrid.render() 一个入口接触它。
        // typeof 守卫：测试 harness 用 eval 抽取类体时不提供该 import。
        if (typeof create_hybrid_pipeline === 'function') {
        this._hybrid = create_hybrid_pipeline({
            enabled: () => window.__experimentalTextLayer === true,
            paused: () => this._dr_renders_paused(),
            modules: () => import('./pdf.min.mjs').then(pdf => ({
                OPS: pdf.OPS, TextLayer: pdf.TextLayer,
            })),
            get_folder: () => this._get_active_folder(),
            get_pdf_page: i => this._pdf_page_cache.get(i),
            put_pdf_page: (i, p) => {
                this._pdf_page_cache.set(i, p);
                this._pdf_page_cache_evict();
            },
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

        // 维护线程宿主（懒创建，见 _ensure_maintenance_host）：
        // 批注缓存的 JSON.stringify/parse 等序列化任务在独立线程完成，
        // 与渲染线程分离——序列化任务不挤占栅格化线程的并发槽位，
        // 主线程也不被大 JSON 阻塞。失败语义同渲染线程：纯加速层。
        this._maint_host = null;
        this._maint_host_loading = null;

        // 已渲染页位图缓存（字节预算 LRU）：页面被虚拟化卸载时把渲染结果
        // 收进缓存，翻回时直接回贴——「卸载后反复重新渲染」的根治点
        this._page_bitmap_cache = new Map();   // page_index -> {bitmap, css_w, dpr, bytes, last_use}
        this._bitmap_cache_bytes = 0;
        this._bitmap_cache_max_bytes = 128 * 1024 * 1024;
        this._bitmap_cache_max_entries = 10;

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
    
    _apply_text_visibility() {
        const show = window.ThemeManager?.theme_fetch_toolbar_text?.() ?? true;
        const toolbar = document.getElementById('drToolbar');
        if (!toolbar) return;
        toolbar.querySelectorAll('.toolbar-btn span').forEach(span => {
            span.style.display = show ? '' : 'none';
        });
        toolbar.classList.toggle('hide-text', !show);
        // 文字显隐直接改变工具栏高度（按钮 min-height 之下还有图标+文字的排版高），
        // 侧边栏的让位高度必须跟着变，否则切换后侧边栏会重新压住工具栏。
        this._sync_sidebar_toolbar_band();
    }

    _create_toolbar() {
        // 检查是否已存在
        if (document.getElementById('drToolbar')) return;
        
        const toolbar = document.createElement('div');
        toolbar.id = 'drToolbar';
        toolbar.className = 'toolbar dr-toolbar';
        toolbar.style.display = 'none';
        toolbar.innerHTML = `
            <div class="toolbar-dr-group">
                <button class="toolbar-btn function-btn" id="drBtnMove" data-mode="move">
                    <img data-icon="move" width="16" height="16" alt="移动">
                    <span>移动</span>
                </button>
                <button class="toolbar-btn function-btn active" id="drBtnComment" data-mode="comment">
                    <img data-icon="pen" width="16" height="16" alt="批注">
                    <span>批注</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnEraser" data-mode="eraser">
                    <img data-icon="eraser" width="16" height="16" alt="橡皮">
                    <span>橡皮</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnUndo">
                    <img data-icon="reply" width="16" height="16" alt="撤销">
                    <span>撤销</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnRedo">
                    <img data-icon="arrow-repeat" width="16" height="16" alt="重做">
                    <span>重做</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnBlackboard">
                    <img data-icon="blackboard" width="16" height="16" alt="小黑板">
                    <span>黑板</span>
                </button>
                <div class="toolbar-separator"></div>
                <div class="toolbar-nav-group">
                    <button class="toolbar-btn function-btn" id="drPagePrev" disabled>
                        <img data-icon="chevron-left" width="16" height="16" alt="上一页">
                        <span>上一页</span>
                    </button>
                    <span class="dr-page-indicator" id="drPageIndicator">1 / 1</span>
                    <button class="toolbar-btn function-btn" id="drPageNext">
                        <img data-icon="chevron-right" width="16" height="16" alt="下一页">
                        <span>下一页</span>
                    </button>
                </div>
                <div class="toolbar-separator"></div>
                <!-- 窗口全屏（窗口级动作，故与绘图工具之间用分隔线隔开）。两枚图标
                     常驻 DOM、靠 CSS 二选一，与标题栏最大化 ▢/❐ 同一套路。 -->
                <button class="toolbar-btn function-btn" id="drBtnFullscreen">
                    <img class="tb-glyph-enter" data-icon="fullscreen" width="16" height="16" alt="全屏">
                    <img class="tb-glyph-exit" data-icon="fullscreen-exit" width="16" height="16" alt="退出全屏">
                    <span>全屏</span>
                </button>
            </div>
        `;
        
        document.body.appendChild(toolbar);
        this._dr_tool_group = toolbar.querySelector('.toolbar-dr-group');
        // 主题图标是启动时扫全文档 [data-icon] 一次性加载的，而本工具栏是
        // documentReaderManager.init() 里现建的（晚于那次扫描）。不补这一次，
        // 按钮图标会停在无 src 的空白 —— 全屏按钮尤其明显：两个 <img> 靠 CSS
        // 二选一，缺 src 的那一个永远画不出来，退出图标也不会在切换时出现。
        window.ThemeManager?.theme_load_icons?.();
        this._apply_text_visibility();
    }

    /**
     * 观测工具栏尺寸，把「视口底部 → 工具栏上沿」的距离写进 --dr-toolbar-band，
     * 供 .dr-page-sidebar 的 bottom 让位。
     *
     * 为什么必须跟观测而不是只在建侧边栏时量一次：工具栏高度会随后续操作变化
     * ——「显示工具栏文字」开关切换（.hide-text，约 63px ↔ 54px）、窗口缩放、
     * 模式切换导致按钮数量变化。只量一次的话，侧边栏会在这些操作后重新压住工具栏，
     * 而这类问题只在真机上复现、代码里看不出来。
     */
    _observe_toolbar_band() {
        if (this._toolbar_band_observer) {
            try { this._toolbar_band_observer.disconnect(); } catch (_) {}
            this._toolbar_band_observer = null;
        }
        if (typeof ResizeObserver === 'undefined' || !this._dr_tool_group) return;
        this._toolbar_band_observer = new ResizeObserver(() => {
            if (!this.is_open) return;
            // 侧边栏没开时不必写：写变量本身无害，但避免无谓的样式失效
            if (document.getElementById('drPageSidebar')) this._sync_sidebar_toolbar_band();
        });
        this._toolbar_band_observer.observe(this._dr_tool_group);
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

        // 确保滚动容器事件已绑定（close() 可能已移除）
        this._setup_events();
        this._setup_keyboard_events();

        // 创建文档阅读器专用的橡皮擦提示元素（与 blackboard 模式一致）
        this._create_eraser_hint();

        // 默认启用移动模式，允许立即拖拽平移（不设为批注模式）
        this._set_draw_mode('move');

        // 等待缓存就绪
        const saved_state = await cachePromise;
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
        if (this._page_positions) this._page_positions.stale = true;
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
        if (!this.is_open) return;

        // 面板已稳定：几何已可信，强制执行一次全量重布局，对齐阅读器关闭期间
        // （主页）发生的任何窗口尺寸变化——主页调整窗口大小后打开 PDF 即在此处
        // 得到正确布局；随后 _handle_reader_resize 末尾的 _dr_apply_scale 会以
        // 确定后的几何再触发一次幂等渲染，纠正滑入动画期间的任何偏差
        this._cached_container_rect = null;
        this._dr_transform_changed = true;
        this._dr_mb_dom_dirty = true;
        if (this._page_positions) this._page_positions.stale = true;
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
        this.page_manager = new DocumentReaderPageManager();
        this._zoom_wrapper = null;
        this.is_open = false;
        this._save_ready = false;
        this._ann_save_timer = null;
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
                } else {
                    // 瓦片存在但探针显示全空 → 被清空后未回填，强制重绘
                    const probe = pd.tile_renderer.diag_content_ratio(true);
                    if (probe.tilesAlive > 0 && probe.tilesWithContent === 0) {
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
        // 全量加载进度轮询与它的小浮层：关文档必须一起停（否则轮询泄漏到下一次打开）
        this._stop_full_load_progress();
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

    /**
     * 防抖主动保存：批注/翻页变更后延迟 1.5s 落盘（复用幂等的全量快照保存），
     * 即使应用被直接关闭或崩溃，数据也已持久化。
     * 回调执行前校验 is_open 且调度时的目标文档未变，避免把内容写串到其他标签。
     */
    _schedule_annotation_save() {
        if (!this.is_open) return;
        if (this._ann_save_timer !== null) {
            clearTimeout(this._ann_save_timer);
        }
        const folder_at_schedule = this._active_folder;
        this._ann_save_timer = setTimeout(async () => {
            this._ann_save_timer = null;
            if (!this.is_open || this._active_folder !== folder_at_schedule) return;
            try {
                await this._save_annotations_to_cache();
                await this._save_last_doc_state();
            } catch (e) {
                console.error('[document_reader] 主动保存批注失败:', e);
            }
        }, 1500);
    }

    // ====== 批注丢失诊断（常驻开销极低：环形缓冲 + 长度哨兵） ======

    _dr_diag(event, data) {
        try {
            const j = this._diag_journal || (this._diag_journal = []);
            j.push({ t: Date.now() % 1000000, e: event, ...(data || {}) });
            if (j.length > 300) j.splice(0, 120);
        } catch (_) {}
    }

    _dr_diag_digest() {
        return (this.page_manager?.pages_list || []).map((p, i) => ({
            p: i + 1,
            n: p.stroke_history?.length ?? -1,
            tr: p.tile_renderer ? 1 : (p._tiles_deferred ? 'd' : (p.is_tiles_initialized ? '?' : 0)),
            cw: p.coord_width || 0
        }));
    }

    _dr_diag_dump(reason) {
        console.error(`[批注诊断] ${reason}`, {
            active: this.active_page_index + 1,
            digest: this._dr_diag_digest(),
            journal: (this._diag_journal || []).slice(-80)
        });
    }

    /** 哨兵：stroke_history 长度非预期收缩时自动抓拍现场（undo/clear/缓存恢复期间抑制） */
    _dr_diag_sentinel(trigger) {
        this._diag_last_trigger = trigger;
        if (!this._diag_last_lens) return;
        // 快滑期间可见性扫描是 60Hz（拖拽/wheel）或 30Hz（惯性）。这里原本
        // 每帧全量遍历所有页的 stroke_history：400 页文档 = 每帧 400 次 Map
        // 读写、每秒 2.4 万次纯诊断开销，正是滑行帧的隐性固定成本。
        // 诊断只需抓「异常收缩」这种低频事件，节流到 1s 一次足够。
        const now = performance.now();
        if (now - (this._diag_sentinel_t || 0) < 1000) return;
        this._diag_sentinel_t = now;
        const pages = this.page_manager.pages_list;
        // 只扫「有批注的页」集合：大文档里绝大多数页从未落笔，
        // 全表 for 每帧 400 次 Map 读写是纯诊断开销。集合一旦进入即保留
        // （清空页也要检测收缩到 0），仅在换文档时随 open() 重建。
        // 集合缺失时退回逐页枚举下标（兼容尚未 open() 的调用方/测试 mock）。
        const indices = this._pages_with_strokes
            ? this._pages_with_strokes
            : pages.map((_, i) => i);
        for (const i of indices) {
            const len = pages[i]?.stroke_history?.length ?? 0;
            const prev = this._diag_last_lens.get(i);
            if (typeof prev === 'number' && len < prev && !this._diag_suppress) {
                this._dr_diag_dump(`第${i + 1}页笔画数异常收缩 ${prev}->${len}（触发点:${trigger}）`);
            }
            this._diag_last_lens.set(i, len);
        }
    }

    /**
     * 将所有页的批注序列化写入缓存文件（含全局 undo/redo 历史）
     * @param {Object} [options]
     * @param {boolean} [options.awaitIdle=true] - false 时跳过空闲调度立即写入。
     *   关闭文档/退出应用路径应传 false：高负载下 requestIdleCallback 可能被长时间饥饿，
     *   空等会拖慢退出，甚至超过 Rust 侧强关兜底时限导致写盘中断。
     */
    async _save_annotations_to_cache(options = {}) {
        const folder = this._get_active_folder();
        if (!folder) return;
        // 门闩：open() 未完整走完（切换加载中/刚放弃的打开）时禁止写缓存，
        // 否则会把未恢复完成的空批注状态写回，清空该文档历史数据
        if (!this._save_ready) return;
        // 细分开关（恢复上次文档状态）：
        //   includeStrokes  保存笔迹（stroke_history + undo/redo）
        //   includeViewport 保存预览状态（页码/缩放/位置）
        // 仅「应用退出」路径按用户设置传值；会话内的翻页/关闭阅读器保存
        // 恒全量（否则面板关闭再打开会丢失本次会话笔迹——缓存同时承担
        // 会话连续性职责，不能被跨重启的持久化开关误伤）
        const include_strokes = options.includeStrokes !== false;
        const include_viewport = options.includeViewport !== false;
        const await_idle = options?.awaitIdle !== false;
        const config_dir = window.configDir;
        if (!config_dir) return;
        const cache_id = this._get_annotations_cache_id();
        if (!cache_id) return;

        const pages = this.page_manager.pages_list;

        const serialize_cmd = (cmd) => {
            if (cmd.type === 'draw') {
                return { type: 'draw', page_index: cmd.page_index, stroke_uid: cmd.stroke?._cache_uid || null };
            } else if (cmd.type === 'clear') {
                return {
                    type: 'clear',
                    page_index: cmd.page_index,
                    saved_strokes: (cmd.savedStrokeHistory || []).map(s => ({
                        _cache_uid: s._cache_uid,
                        points: s.points,
                        color: s.color,
                        lineWidth: s.lineWidth,
                        eraserSize: s.eraserSize,
                        eraserSizeRaw: s.eraserSizeRaw,
                        storedWidths: s.storedWidths,
                        bounds: s.bounds,
                        type: s.type
                    }))
                };
            }
            return null;
        };

        const today = new Date().toISOString().split('T')[0];
        // v6：pages 改为稀疏结构，只写「有批注 或 有过坐标基准」的页。
        // 十万页文档里绝大多数页从未落笔，稠密数组会下拉 N 份空对象 + 坐标。
        const sparse_pages = [];
        for (let i = 0; i < pages.length; i++) {
            const p = pages[i];
            const has_strokes = include_strokes && p.stroke_history && p.stroke_history.length > 0;
            const has_coord = typeof p.coord_width === 'number' && p.coord_width > 0;
            if (!has_strokes && !has_coord) continue;
            sparse_pages.push({
                i,
                stroke_history: include_strokes ? p.stroke_history : [],
                coord_width: p.coord_width || null,
                coord_height: p.coord_height || null
            });
        }
        const cache_data = {
            version: 6,
            folder_index: this.folder_index,
            file_md5: folder?.fileMd5 || null,
            // 预览状态关闭时写 -1：open() 以 active_page_index >= 0 判定
            // 是否恢复页码/缩放/位置，-1 即整体跳过视口恢复
            active_page_index: include_viewport ? this.active_page_index : -1,
            dr_scale: include_viewport ? this.dr_scale : null,
            dr_canvas_x: include_viewport ? this.dr_canvas_x : null,
            dr_canvas_y: include_viewport ? this.dr_canvas_y : null,
            // 视图偏移的坐标基准（_get_page_base_width）：恢复时据此判断窗口尺寸
            // 是否变化，变化则丢弃绝对偏移、由 _scroll_to_page 重新锚定
            view_base_w: this._get_page_base_width(),
            // 页面旋转（0/90/180/270）。旋转会清空批注，故它必须与笔迹一起落盘：
            // 只存角度不存笔迹 → 下次打开角度回来了、笔迹也回来了（矛盾）；
            // 只清笔迹不存角度 → 下次打开以 0° 渲染，用户以为旋转没生效。
            page_rotation: include_viewport ? this._page_rotation : 0,
            last_open_date: today,
            pages: sparse_pages,
            // undo/redo 的每条命令都带 page_index，无需稠密 pages 数组即可还原
            undo_stack: include_strokes ? history_state.undo_list.map(serialize_cmd).filter(Boolean) : [],
            redo_stack: include_strokes ? history_state.redo_list.map(serialize_cmd).filter(Boolean) : []
        };
        this._dr_diag('save', {
            active: this.active_page_index + 1,
            // 诊断只记稀疏规模，不再无条件下拉全表 lens 字符串
            lens: 'sparse:' + sparse_pages.length
        });

        const doc_state_dir = `${config_dir}/doc_state`;
        const file_path = `${doc_state_dir}/doc_annotations_${cache_id}.json`;

        // 异步序列化：先确保目录存在，再在空闲时执行 JSON.stringify 避免阻塞
        const do_write = async (json_str) => {
            const { writeTextFile, mkdir } = window.__TAURI__.fs;
            try { await mkdir(doc_state_dir, { recursive: true }); } catch (_) {}
            await writeTextFile(file_path, json_str);
        };

        if (await_idle && window.requestIdleCallback) {
            await new Promise((resolve) => {
                window.requestIdleCallback(() => {
                    // stringify 在维护线程执行（大笔画文档可达数 MB，主线程
                    // stringify 会卡结算帧）；维护线程不可用时回退主线程
                    this._maint_stringify(cache_data)
                        .then(json_str => do_write(json_str))
                        .then(resolve)
                        .catch((err) => {
                            console.error('[document_reader] 保存批注缓存失败:', err);
                            resolve();
                        });
                }, { timeout: 3000 });
            });
        } else {
            await this._maint_stringify(cache_data)
                .then(json_str => do_write(json_str))
                .catch((err) => {
                    console.error('[document_reader] 保存批注缓存失败:', err);
                });
        }
    }

    /** 从缓存文件恢复所有页的批注和全局 undo/redo 历史 */
    async _load_annotations_from_cache() {
        if (this.folder_index < 0) return null;
        const config_dir = window.configDir;
        const cache_dir = window.cacheDir;
        if (!config_dir && !cache_dir) return null;
        const cache_id = this._get_annotations_cache_id();
        if (!cache_id) return null;
        const folder = this._get_active_folder();
        const ids = folder?._annotations_cache_aliases?.length
            ? folder._annotations_cache_aliases : [cache_id];

        try {
            const { readTextFile } = window.__TAURI__.fs;
            let json_str = null;
            let used_id = null;
            for (const id of ids) {
                // 优先从 config_dir/doc_state 读取
                if (config_dir) {
                    try {
                        json_str = await readTextFile(`${config_dir}/doc_state/doc_annotations_${id}.json`);
                        if (json_str) { used_id = id; break; }
                    } catch (_) {}
                }
                // 兼容旧版：从缓存目录读取
                if (!json_str && cache_dir) {
                    try {
                        json_str = await readTextFile(`${cache_dir}/doc_annotations_${id}.json`);
                        if (json_str) { used_id = id; break; }
                    } catch (_) {}
                }
            }
            if (!json_str) return null;
            // 命中别名（这次 md5 已就绪、上次只有路径 id / 旧 index id）：
            // 把主 id 切到真实存在的那份，后续保存继续写它，不产生两份分裂的批注。
            if (used_id && folder && used_id !== folder._annotations_cache_id) {
                folder._annotations_cache_id = used_id;
            }
            // parse 在维护线程执行（大缓存文件 JS 级 parse 会阻塞打开流程的主线程）
            const cache_data = await this._maint_parse(json_str);
            if (!cache_data || !cache_data.pages) return null;

            const pages = this.page_manager.pages_list;
            const len = Math.min(cache_data.pages.length, pages.length);
            const is_sparse = cache_data.version >= 6;

            // 缓存恢复会整体替换数组，抑制哨兵误报
            this._diag_suppress = true;
            const restore_one = (i, src) => {
                if (!src) return;
                // v6 稀疏项带 i（原始页号）；v5 稠密数组下标即页号
                const page_index = typeof src?.i === 'number' ? src.i : i;
                const dst = pages[page_index];
                if (!dst) return;
                if (src.stroke_history) {
                    dst.stroke_history = src.stroke_history;
                    // 防御：若 tile 渲染器已持有旧数组引用，同步重指向，
                    // 避免重建时读到替换前的空数组导致批注不可见
                    if (dst.tile_renderer) {
                        dst.tile_renderer._strokeHistoryRef = dst.stroke_history;
                    }
                }
                // v5/v6：恢复批注的坐标基准（仅限尚未初始化 tile 的页）
                if (typeof src.coord_width === 'number' && src.coord_width > 0 &&
                    !dst.tile_renderer && !dst.is_tiles_initialized) {
                    dst.coord_width = src.coord_width;
                    if (typeof src.coord_height === 'number' && src.coord_height > 0) {
                        dst.coord_height = src.coord_height;
                    }
                }
                // 有批注的页进集合，供诊断哨兵只扫这些页
                if (dst.stroke_history && dst.stroke_history.length > 0) {
                    this._pages_with_strokes.add(page_index);
                }
            };
            if (is_sparse) {
                // v6：只遍历实际存储的稀疏项，不对全文档下拉 lens 字符串
                for (let i = 0; i < cache_data.pages.length; i++) {
                    restore_one(i, cache_data.pages[i]);
                }
            } else {
                // v5 及更早：稠密数组，按页号遍历
                for (let i = 0; i < len; i++) {
                    restore_one(i, cache_data.pages[i]);
                }
            }

            // v3 格式：重建全局 undo/redo 栈
            if (cache_data.version >= 3 && cache_data.undo_stack) {
                this._rebuild_history_from_cache(cache_data.undo_stack, pages, history_state.undo_list);
            }
            if (cache_data.version >= 3 && cache_data.redo_stack) {
                this._rebuild_history_from_cache(cache_data.redo_stack, pages, history_state.redo_list);
            }
            this._diag_suppress = false;
            this._dr_diag('cache-loaded', {
                lens: 'sparse:' + this._pages_with_strokes.size
            });

            // v4 格式：返回保存的视图状态
            if (cache_data.version >= 4) {
                return {
                    active_page_index: cache_data.active_page_index ?? -1,
                    dr_scale: cache_data.dr_scale ?? 1,
                    dr_canvas_x: cache_data.dr_canvas_x ?? 0,
                    dr_canvas_y: cache_data.dr_canvas_y ?? 0,
                    view_base_w: cache_data.view_base_w ?? null,
                    // 页面旋转随文档持久化：旋转会清空批注，若不记角度，
                    // 下次打开会以 0° 渲染一份「看起来没转过」的文档。
                    page_rotation: cache_data.page_rotation ?? 0
                };
            }
            return null;
        } catch (err) {
            this._diag_suppress = false;
            // 文件不存在或解析失败 → 无缓存，忽略
            if (err && err.code !== 'ENOENT' && !err.message?.includes('No such file')) {
                console.error('[document_reader] 恢复批注缓存失败:', err);
            }
            return null;
        }
    }

    /**
     * 从缓存数据重建 undo/redo 栈命令
     * 通过 stroke._cache_uid 匹配还原后的 stroke_history 中的对象引用
     */
    _rebuild_history_from_cache(serialized_list, pages, target_stack) {
        for (const entry of serialized_list) {
            const page = pages[entry.page_index];
            if (!page) continue;

            if (entry.type === 'draw' && entry.stroke_uid) {
                const stroke = page.stroke_history.find(s => s._cache_uid === entry.stroke_uid);
                if (stroke) {
                    const cmd = new DrawCommand({
                        stroke,
                        strokeHistoryRef: page.stroke_history,
                        redrawFn: () => this._render_all_strokes(stroke.bounds)
                    });
                    cmd.page_index = entry.page_index;
                    target_stack.push(cmd);
                }
            } else if (entry.type === 'clear' && entry.saved_strokes) {
                // 重建 ClearCommand：saved_strokes 为清空前的笔画快照
                const saved_strokes = entry.saved_strokes.map(s_data => {
                    // 尝试匹配 stroke_history 中的对象（若笔画未被清除）
                    const existing = page.stroke_history.find(s => s._cache_uid === s_data._cache_uid);
                    return existing || s_data;
                });
                const cmd = new ClearCommand({
                    savedStrokeHistory: saved_strokes,
                    strokeHistoryRef: page.stroke_history,
                    baseImageURLRef: { get value() { return null; }, set value(v) {} },
                    baseImageObjRef: { get value() { return null; }, set value(v) {} },
                    redrawFn: () => this._render_all_strokes(),
                    loadBaseImageFn: () => Promise.resolve()
                });
                cmd.page_index = entry.page_index;
                target_stack.push(cmd);
            }
        }
    }

    _get_annotations_cache_id() {
        const folder = this._get_active_folder();
        if (!folder) return null;
        // 缓存 id 必须在打开那一刻锁定，否则保存用 md5_xxx、下次加载用另一种 id，
        // 会丢一次批注。锁定后整个会话读写同一 id，稳定可复现。
        if (folder._annotations_cache_id) return folder._annotations_cache_id;
        // 大文档的 md5 在后台算，也可能失败。绝不能退化成 index_N：标签顺序一变
        // 就会读到**别的文档**的批注缓存（翻页时笔迹张冠李戴）。路径 id 对同一
        // 文档恒定，与 md5 是否算完、标签排第几个都无关。
        const ids = [];
        if (folder.fileMd5) ids.push(`md5_${folder.fileMd5}`);
        const p = folder.filePath || folder.reloadPath;
        if (p) {
            const norm = String(p).replace(/\\/g, '/').toLowerCase();
            let h = 0x811c9dc5;
            for (let i = 0; i < norm.length; i++) {
                h = Math.imul(h ^ norm.charCodeAt(i), 0x01000193) >>> 0;
            }
            ids.push('path_' + h.toString(16).padStart(8, '0'));
        }
        if (this.folder_index >= 0) ids.push(`index_${this.folder_index}`);
        const id = ids[0] || null;
        if (id) {
            folder._annotations_cache_id = id;
            // 别名供加载时兜底：换了一条打开路径（字节路径立刻拿到 md5 / URL 路径
            // 只有路径 id）时仍能找到上次那份缓存，随后统一写到主 id 上。
            folder._annotations_cache_aliases = ids;
        }
        return id;
    }

    /**
     * 保存最后打开的文档信息到 config.json（用于重启后恢复）。
     * options.includeViewport: 是否写入预览状态（页码/缩放/位置）；
     * 缺省时按细分设置 restoreSavePreview 决定。文档标识（folder_index/
     * file_md5/文件名）始终写入——笔迹恢复也需要知道上次打开的是哪个文档。
     * 两个细分开关都关时整体跳过（由退出流程负责清理残留）。
     */
    async _save_last_doc_state(options = {}) {
        const folder = this._get_active_folder();
        if (!folder) return;

        const flags = window.__restoreFlags || { strokesMode: 'save', preview: true };
        const include_viewport = options.includeViewport !== undefined
            ? options.includeViewport
            : flags.preview !== false;
        if (options.includeViewport === undefined &&
            flags.strokesMode === 'discard' && flags.preview === false) {
            return;
        }

        const today = new Date().toISOString().split('T')[0];
        const lastDoc = {
            folder_index: this.folder_index,
            file_name: folder.name || null,
            file_md5: folder.fileMd5 || null,
            last_open_date: today
        };
        if (include_viewport) {
            lastDoc.page_index = this.active_page_index;
            lastDoc.dr_scale = this.dr_scale;
            lastDoc.dr_canvas_x = this.dr_canvas_x;
            lastDoc.dr_canvas_y = this.dr_canvas_y;
        }

        try {
            if (window.__TAURI__?.core?.invoke) {
                await window.__TAURI__.core.invoke('settings_save_all', {
                    settings: { lastOpenDoc: lastDoc }
                });
            }
        } catch (err) {
            console.error('[document_reader] 保存最后文档状态失败:', err);
        }
    }

    /** 从 config.json 读取最后打开的文档信息 */
    async _load_last_doc_state() {
        try {
            if (window.__TAURI__?.core?.invoke) {
                const result = await window.__TAURI__.core.invoke('settings_fetch_all');
                return result?.settings?.lastOpenDoc || null;
            }
        } catch (err) {
            console.error('[document_reader] 读取最后文档状态失败:', err);
        }
        return null;
    }

    /** 恢复上次打开的文档（重启后调用） */
    async restore_last_document() {
        const lastDoc = await this._load_last_doc_state();
        if (!lastDoc) return false;

        const { folder_index, file_name, file_md5, page_index, dr_scale, dr_canvas_x, dr_canvas_y } = lastDoc;

        // 查找匹配的文件夹（优先用 md5 匹配，其次用 index）
        let target_index = -1;
        const fileList = window.state?.fileList;
        if (!fileList || fileList.length === 0) return false;

        if (file_md5) {
            target_index = fileList.findIndex(f => f?.fileMd5 === file_md5);
        }
        if (target_index < 0 && folder_index >= 0 && folder_index < fileList.length) {
            // 仅当文件名也一致时才回退旧索引，避免重启后按索引打开错误的文档
            const candidate = fileList[folder_index];
            if (!file_name || candidate?.name === file_name) {
                target_index = folder_index;
            }
        }
        if (target_index < 0) return false;

        // 打开文档并恢复状态
        await this.open(target_index, page_index || 0);

        // open() 内部已从缓存恢复了缩放/位置，但如果缓存不存在则使用 config 中的值。
        // 「保存预览状态」关闭时 lastOpenDoc 不含视口字段（dr_scale 为 undefined），整段跳过
        if (lastDoc.dr_scale != null &&
            this.dr_scale === 1 && this.dr_canvas_x === 0 && this.dr_canvas_y === 0 &&
            (dr_scale !== 1 || dr_canvas_x !== 0 || dr_canvas_y !== 0)) {
            this.dr_scale = dr_scale || 1;
            this.dr_canvas_x = dr_canvas_x || 0;
            this.dr_canvas_y = dr_canvas_y || 0;
            this.dr_cached_inv_scale = 1 / this.dr_scale;
            this._dr_update_move_bound();
            this._dr_update_canvas_position();
            this._dr_sync_transform(true);
            // 恢复缩放后同步瓦片 DPR，否则已初始化的瓦片仍使用缩放=1 时的 DPR
            for (const i of this._pages_with_tiles) {
                const pd = this.page_manager.pages_list[i];
                if (pd?.tile_renderer) {
                    pd.tile_renderer.update_visible_tile_dpr(this.dr_scale, false, true);
                }
            }
        }

        return true;
    }

    async delete_annotation_cache_files() {
        if (!window.__TAURI__?.core?.invoke) return;
        try {
            await window.__TAURI__.core.invoke('cache_delete_doc_annotations');
        } catch (error) {
            console.error('[document_reader] 删除批注缓存失败:', error);
        }
    }

    // ====== DOM 构建 ======

    _build_page_dom() {
        if (!this._scroll_container) return;
        this._scroll_container.innerHTML = '';

        // 缩放包装器（transform translate3d + scale 统一缩放）
        const wrapper = document.createElement('div');
        wrapper.className = 'dr-zoom-wrapper';
        this._zoom_wrapper = wrapper;
        this._scroll_container.appendChild(wrapper);

        // 基准页面宽度（容器可见宽度减 padding），后续 resize 会动态重算
        const base_w = this._get_page_base_width();

        const pages = this.page_manager.pages_list;
        const len = pages.length;

        // 先对所有页初始化宽高比（供 _compute_page_layout 估算坐标；不建 DOM、零开销）。
        // 远页随后由虚拟化 _on_page_visible → _ensure_page_element 懒建并重定位。
        for (let i = 0; i < len; i++) {
            this._refresh_page_aspect(pages[i]);
        }

        // ［性能］虚拟化时仅构建近活动页(±K)的 DOM，其余页保持 page_element=null，
        // 滚动进入可视区时由虚拟化懒建。千页文档首屏同步开销从 O(N) 降到 O(K)。
        //
        // **非虚拟化时必须建全部**，且这一点是开关能生效的前提：否则既不建
        // （这里只建 5 个）又不会卸载（_cleanup_hidden_page_gpu 的 unmount 分支
        // 带 _dom_virtualize() 守卫），其余页永远停在 page_element=null；
        // 而 _check_page_visibility 在非虚拟化模式下对未挂载页 `continue` 跳过
        // —— 结果是「100 页以下的文档打开后一片空白」。
        // 首屏预挂载前后各 5 页的真实 DOM：翻页/小幅滑动时这几页已在文档树里，
        // 不必等进入视口才现场 _ensure_page_element（同步建 canvas + 布局，是卡顿主源）。
        // 非虚拟化仍建全部（见下方注释，这个分支不能只建 K 页）。
        const K = this._premount_near_pages;
        const center = Math.max(0, Math.min(len - 1, this.active_page_index || 0));
        const virtualized = this._dom_virtualize();
        const from = virtualized ? Math.max(0, center - K) : 0;
        const to = virtualized ? Math.min(len - 1, center + K) : len - 1;

        // DocumentFragment 批量挂载，避免逐 page appendChild 触发布局
        const fragment = document.createDocumentFragment();
        for (let i = from; i <= to; i++) {
            const page_div = this._spawn_page_element(i, base_w);
            // overlay canvas 延迟到 _on_page_visible 创建（节省大量 getContext 开销）
            fragment.appendChild(page_div);
        }

        wrapper.appendChild(fragment);

        // 页面已挂载到 DOM，缓存初始位置（首次 layout 后 offsetTop 可用）
        this._batch_read_page_positions();

        // 包裹层虚拟化：测量真实间距/内边距，改为绝对定位 + 预留总高度，
        // 远页随后在空闲清理时被彻底卸载出文档树（见 _cleanup_hidden_page_gpu）
        if (this._dom_virtualize()) {
            this._sync_layout_constants();
            this._compute_page_layout();
            this._apply_page_positions();
        }

        // 重置缩放状态，直接设置初始 transform（不触发 layout-heavy _dr_apply_scale）
        this.dr_scale = 1;
        this.dr_canvas_x = 0;
        this.dr_canvas_y = 0;
        this.dr_cached_inv_scale = 1;
        this._dr_sync_transform(true);
    }

    /**
     * 创建（或重建）单个页面包裹 div 及其初始图层（图片/img/tiles 容器/占位符）。
     * 被 _build_page_dom（首屏批量构建）与 _ensure_page_element（虚拟化重建）复用。
     * 注意：不负责把节点挂入文档树（由调用方追加到 fragment 或 _zoom_wrapper）。
     */
    _spawn_page_element(page_index, base_w) {
        const page_data = this.page_manager.pages_list[page_index];
            const page_div = document.createElement('div');
            page_div.className = 'doc-reader-page';
        page_div.dataset.page = page_index;
            page_data.page_element = page_div;

            // 页面基准尺寸（wrapper transform 负责缩放）
            this._set_page_box_size(page_data, base_w);
            page_div.style.touchAction = 'none';

            if (page_data.render_mode === 'pdfjs') {
                this._create_pdf_page_layers(page_data);

                const tiles_container = document.createElement('div');
                tiles_container.className = 'doc-reader-page-tiles';
                page_div.appendChild(tiles_container);
                page_data._tiles_container = tiles_container;
            } else if (page_data.loaded || page_data.image_url) {
                // 图片层（懒加载：data-src 替代 src）
                const img = document.createElement('img');
                img.alt = `第 ${page_data.page_num} 页`;
                img.loading = 'lazy';
                img.decoding = 'async';
                if (page_data.image_url) {
                    img.dataset.src = page_data.image_url;
                }
                page_div.appendChild(img);
                page_data._img_el = img;

                // Tile 容器（wrapper transform 统一缩放，tiles 不再单独 scale）
                const tiles_container = document.createElement('div');
                tiles_container.className = 'doc-reader-page-tiles';
                page_div.appendChild(tiles_container);
                page_data._tiles_container = tiles_container;
            } else {
                const placeholder = document.createElement('div');
                placeholder.className = 'doc-reader-page-placeholder doc-reader-page-virtual-placeholder';
                placeholder.textContent = `第 ${page_data.page_num} 页`;
                page_div.appendChild(placeholder);
                page_div.classList.add('virtualized');
                page_data.is_virtualized = true;
            }
        return page_div;
        }

    /** 从已挂载布局实测页面间距与容器内边距，与 CSS 保持同步（避免 JS 常量与样式脱节） */
    _sync_layout_constants() {
        const wrap = this._zoom_wrapper;
        if (wrap) {
            const cs = getComputedStyle(wrap);
            const pad = parseFloat(cs.paddingTop);
            if (isFinite(pad) && pad > 0) this._layout_pad = pad;
            const gap = parseFloat(cs.rowGap) || parseFloat(cs.gap);
            if (isFinite(gap) && gap >= 0) this._layout_gap = gap;
        }
        const pos = this._page_positions;
        if (pos && pos.tops && pos.heights && pos.tops.length >= 2 && pos.heights[0] > 0) {
            const g = pos.tops[1] - pos.tops[0] - pos.heights[0];
            if (isFinite(g) && g >= 0) this._layout_gap = g;
        }
    }

    /** 用宽高比累计计算每页 top/height 与文档总高度（不依赖已卸载页的实时 offsetTop） */
    _compute_page_layout() {
        // DOM 布局盒高度上限（30M CSS px）：浏览器对单个元素的 px 高度有实现
        // 上限，十万页文档的逻辑总高可能远超该值。钳制只作用于 DOM 盒高，
        // 逻辑坐标 (_page_positions.total) 保持真实值，两条坐标系不混用。
        // 写在方法内而非模块顶层：多个回归测试会把本方法抠成独立 Function 执行。
        const MAX_DOC_LAYOUT_PX = 30 * 1000 * 1000;
        const pages = this.page_manager.pages_list;
        const len = pages.length;
        const base = this._get_page_base_width();
        const gap = this._layout_gap;
        const pad = this._layout_pad;
        let top = pad;
        const tops = new Array(len);
        const heights = new Array(len);
        for (let i = 0; i < len; i++) {
            const pd = pages[i];
            const aspect = this._get_page_aspect(pd);
            const h = Math.max(200, Math.round(base / aspect));
            pd._cached_top = top;
            pd._cached_h = h;
            tops[i] = top;
            heights[i] = h;
            top += h + gap;
        }
        top -= gap; // 去掉末尾多余间距
        const total = top + pad;                       // 逻辑总高：保持真实值
        const DOM_H = Math.min(total, MAX_DOC_LAYOUT_PX); // DOM 盒高：写 CSS 前钳制
        this._layout_total_clamped = (DOM_H < total);
        this._page_positions = { tops, heights, total, stale: false };
        const wrap = this._zoom_wrapper;
        if (wrap) {
            wrap.style.position = 'relative';
            wrap.style.padding = '0';
            wrap.style.width = base + 'px';
            wrap.style.height = DOM_H + 'px';
        }
    }

    /** 把缓存坐标应用到当前已挂载的页面（绝对定位）。卸载态的页面跳过，待重建时再定位 */
    _apply_page_positions() {
        if (!this._dom_virtualize()) return;
        const pages = this.page_manager.pages_list;
        const base = this._get_page_base_width();
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd?.page_element) continue;
            const el = pd.page_element;
            el.style.position = 'absolute';
            el.style.top = (pd._cached_top || 0) + 'px';
            el.style.left = '0';
            el.style.right = 'auto';
            el.style.width = base + 'px';
        }
    }

    // ====== 页面位置缓存（避免 _check_page_visibility 中反复读 offsetTop 触发布局） ======

    /** 标记页面位置缓存为脏（页面尺寸变更后调用） */
    _invalidate_page_positions() {
        this._page_positions.stale = true;
        // 内容总高是移动边界几何的输入之一，布局重算后必须同步失效（见 _dr_update_move_bound）
        this._dr_mb_dom_dirty = true;
    }

    /**
     * 批量读取所有页面在内容空间中的 top/height。
     *
     * 常规路径用 offsetTop/offsetHeight（一次布局、滚动高频零额外开销），
     * 但在面板离屏（translateY(-100%)）+ content-visibility:auto 状态下，
     * Chromium 可能返回退化值（全 0 / 未按实际内容布局），导致可见性扫描
     * 二分起点越过全部页面 → 首批渲染整体漏空（批注/DPR 需交互才恢复）。
     *
     * 因此读取后做健全性校验：非空、单调不减、末页偏移合理；
     * 不通过则回退到 getBoundingClientRect 相对 wrapper 测量
     * （强制完整布局，对任何祖先 transform/跳过渲染状态都稳健）。
     */
    _batch_read_page_positions() {
        const pages = this.page_manager.pages_list;
        const len = pages.length;
        let tops = new Array(len);
        let heights = new Array(len);

        // —— 常规路径：offset 批量读（虚拟化时用缓存坐标，已卸载页无实时 offsetTop） ——
        try {
            for (let i = 0; i < len; i++) {
                const pd = pages[i];
                if (!pd) { tops[i] = 0; heights[i] = 0; continue; }
                if (this._dom_virtualize()) {
                    tops[i] = pd._cached_top || 0;
                    heights[i] = pd._cached_h || 0;
                } else {
                    const el = pd.page_element;
                if (el) {
                    tops[i] = el.offsetTop;
                    heights[i] = el.offsetHeight;
                } else {
                    tops[i] = 0;
                    heights[i] = 0;
                }
            }
            }
        } catch (_) {
            tops = null;
        }

        // —— 健全性校验 ——
        let ok = tops !== null && len > 0;
        if (ok) {
            let prev = -1;
            for (let i = 0; i < len; i++) {
                // 每页高度必须为正，且 top 单调不减（允许 1px 误差）
                if (!(heights[i] > 0) || tops[i] < prev - 1) { ok = false; break; }
                prev = tops[i];
            }
            // 连续文档：末页偏移必须显著大于 0（全 0 即退化）
            if (ok && len >= 3 && !(tops[len - 1] > 0)) ok = false;
        }

        // —— 回退路径：rect 相对 wrapper 测量（内容空间） ——
        if (!ok) {
            const wr = this._zoom_wrapper?.getBoundingClientRect();
            if (wr) {
                const inv = 1 / (this.dr_scale || 1);
                tops = new Array(len);
                heights = new Array(len);
                for (let i = 0; i < len; i++) {
                    const el = pages[i]?.page_element;
                    if (!el) { tops[i] = 0; heights[i] = 0; continue; }
                    const r = el.getBoundingClientRect();
                    tops[i] = (r.top - wr.top) * inv;
                    heights[i] = r.height * inv;
                }
            }
        }

        this._page_positions.tops = tops || [];
        this._page_positions.heights = heights || [];
        this._page_positions.stale = false;
    }

    // ====== 懒加载（手动可见性检查，transform 替代 IntersectionObserver） ======

    _destroy_lazy_loading() {
        // 清理按页挂的延迟销毁定时器（每页一个，见 _on_page_hidden）
        for (const page_data of this.page_manager?.pages_list || []) {
            if (page_data && page_data._visible_cleanup_timeout_id != null) {
                clearTimeout(page_data._visible_cleanup_timeout_id);
                page_data._visible_cleanup_timeout_id = null;
            }
        }
    }

    /** 手动检查每页是否在视口中（用 offsetTop 数学推算，避免 getBoundingClientRect 布局抖动） */
    _check_page_visibility() {
        if (!this._scroll_container || !this.page_manager || !this._zoom_wrapper) return;

        // 安全网：页数变化（惰性加载/动态增页）时重算布局，保证 _page_positions.total
        // 与 _cached_top 覆盖全部页，移动边界与可见性扫描坐标不脱节。
        const pl = this.page_manager.pages_list;
        if (pl && pl.length && pl.length !== (this._page_positions?.tops?.length || 0)) {
            this._compute_page_layout();
            this._apply_page_positions();
        }

        this._dr_diag_sentinel('visibility');

        if (this._dr_transform_changed || !this._cached_container_rect) {
            this._ensure_container_rect();
        }
        const container_top = this._cached_container_rect.top;
        const container_bottom = this._cached_container_rect.bottom;

        const wrapper_top = this._cached_container_rect.wrapperTop;
        const s = this.dr_scale;

        let nearest_page = -1;
        let nearest_dist = Infinity;
        const viewport_center = (container_top + container_bottom) / 2;
        const viewport_height = container_bottom - container_top;

        // 滚动方向/速度感知：活动滚动时让预渲染窗口向滚动方向前倾，
        // 使即将到达的页在入场前就完成栅格化（低 DPR 预渲染），避免白屏/卡顿被用户察觉。
        // 方向约定（与初始化注释、紧急预渲染泵一致）：1=向文档后方（页码增大，
        // dr_canvas_y 递减），-1=向文档开头。此前写成 dy>0→1 与约定相反，
        // 导致下滑时紧急泵向「已滚过的后方页」预渲染——那些页随即被虚拟化
        // 清理，再预渲染再清理，是快滑期间 mount/unmount 循环的直接燃料。
        const now = performance.now();
        let dir = 0;
        let moving = false;
        if (this._dr_last_vis_y !== undefined) {
            const dy = this.dr_canvas_y - this._dr_last_vis_y;
            if (dy !== 0) {
                dir = dy < 0 ? 1 : -1;
                this._dr_scroll_dir = dir;
                this._dr_scroll_vel = Math.abs(dy);
                this._dr_last_scroll_t = now;
            }
        }
        this._dr_last_vis_y = this.dr_canvas_y;
        if (now - (this._dr_last_scroll_t || 0) < 140 && (this._dr_scroll_vel || 0) > 1.5) {
            moving = true;
        }
        // 预加载窗口：静止时前后各 prerender_distance 屏；滑动时前倾更多、
        // 后方仍保留相当范围（旧实现 behind=1，往回滑一屏就触发现场加载）。
        // 前倾窗口基于档位而非硬编码，低配机不会因过大窗口而栅格化过载。
        const idle_span = this._prerender_distance || 10;
        const ahead_screens = moving ? Math.max(idle_span, 12) : idle_span;
        const behind_screens = moving ? Math.max(4, Math.floor(idle_span / 2)) : idle_span;
        const prerender_top = container_top - behind_screens * viewport_height;
        const prerender_bottom = container_bottom + ahead_screens * viewport_height;

        if (this._page_positions.stale) {
            this._batch_read_page_positions();
        }
        const total_pages = this.page_manager.pages_list.length;

        let visible_pages = [];
        let prerender_pages = [];
        // 本帧可见集：hidden 改为差集式触发（见扫描循环后的说明），
        // is_intersecting 的页先收集，扫描结束后与上一帧集合对比
        const cur_visible = new Set();

        // 退化防御：正常文档的扫描必然产出最近页（nearest 对所有扫描页无条件更新）。
        // 全空只可能是位置缓存失效（如面板离屏/content-visibility 未布局时读到的
        // offsetTop/Height 异常，二分起点越过全部页面）→ 强制重读位置并重扫一次。
        // 否则首批渲染整体漏空：批注/瓦片/背景全部不初始化，需用户交互才恢复。
        for (let attempt = 0; attempt < 2; attempt++) {
            const page_tops = this._page_positions.tops;
            const page_heights = this._page_positions.heights;

            // 二分查找第一个可能在预渲染范围内的页（page_bottom * s + wrapper_top > prerender_top）
            const inv_s = s || 1;
            const min_page_bottom = Math.max(0, (prerender_top - wrapper_top) * inv_s);
            let start_i = 0;
            {
                let lo = 0, hi = total_pages;
                while (lo < hi) {
                    const mid = (lo + hi) >> 1;
                    const pb = (page_tops[mid] ?? 0) + (page_heights[mid] ?? 0);
                    if (pb < min_page_bottom) lo = mid + 1; else hi = mid;
                }
                start_i = lo;
            }

            for (let i = start_i; i < total_pages; i++) {
                const page_data = this.page_manager.pages_list[i];
                if (!page_data) continue;
                // 虚拟化下远页可能已卸载（page_element 为 null），但缓存坐标仍有效，
                // 必须继续扫描以在滚回视口时重新挂载；非虚拟化时无卸载，保持原守卫
                if (!this._dom_virtualize() && !page_data.page_element) continue;

                const page_top = page_tops[i] ?? 0;
                const page_h = page_heights[i] ?? 0;
                // 未完成布局的页（零尺寸）不参与可见性/最近页判定，避免把页码器拉到错误页
                if (!(page_h > 0)) continue;
                const page_bottom = page_top + page_h;

                const visual_top = wrapper_top + page_top * s;
                const visual_bottom = wrapper_top + page_bottom * s;

                if (visual_top > prerender_bottom) break;

                const is_intersecting = visual_bottom > container_top && visual_top < container_bottom;
                const is_in_prerender_range = visual_bottom > prerender_top && visual_top < prerender_bottom;

                if (is_intersecting) {
                    visible_pages.push(i);
                    cur_visible.add(i);
                    this._on_page_visible(i);
                } else if (is_in_prerender_range && this._prerender_enabled) {
                    prerender_pages.push(i);
                    // hidden 不在此处调用：窗口外的页永远扫不到、窗口内的页会被
                    // 每帧无条件 hidden（重置清理定时器）——统一由扫描后的差集处理
                }

                const visual_center = (visual_top + visual_bottom) / 2;
                const dist = Math.abs(visual_center - viewport_center);
                if (dist < nearest_dist) {
                    nearest_dist = dist;
                    nearest_page = i;
                }
            }

            if (total_pages > 0 && nearest_page === -1 && attempt === 0) {
                // 首次扫描常在 transform 写入前测量容器矩形（面板离屏期），
                // 重读位置与容器矩形后即可命中；仍空则由下方 active 兜底接管
                this._batch_read_page_positions();
                this._ensure_container_rect();
                visible_pages = [];
                prerender_pages = [];
                nearest_page = -1;
                nearest_dist = Infinity;
                continue;
            }
            break;
        }

        // 终极兜底：两次扫描都空（缓存位置与真实布局在目标区域存在偏差）时，
        // 至少保证当前页进入渲染管线——否则打开后目标页批注/DPR 全部缺失，
        // 必须等用户交互触发一次成功扫描才恢复。
        if (total_pages > 0 && visible_pages.length === 0 &&
            this.active_page_index >= 0 && this.active_page_index < total_pages) {
            const act = this.active_page_index;
            if (this.page_manager.pages_list[act]?.page_element) {
                this._dr_diag('visibility-active-fallback', { page: act + 1 });
                cur_visible.add(act);
                this._on_page_visible(act);
            }
        }

        // ===== 精确 hidden（差集式） =====
        // 扫描用二分起点 + 提前 break，只覆盖预渲染窗口内的页：窗口外的页永远
        // 不会被 _on_page_hidden 扫到，is_visible 卡在 true（僵尸可见页）——逃过
        // tile 销毁/虚拟化/blob 释放等全部 GPU 清理，DOM 与画布层只增不减，长文档
        // 快速滚动时合成层内存暴涨（真机滑动卡顿的主源）；而窗口内的非可见页又被
        // 每帧无条件 hidden，_gpu_cleanup_delay_ms 防抖定时器被反复重置、形同虚设。
        // 改为：上帧可见、本帧不在可见集 → 才算真正离开视口，hidden 恰好一次。
        //
        // 翻页动画期间例外（2026-12 真机）：动画是 360ms 的 CSS 插值，而本扫描按
        // **落点逻辑位置**判定。动画第一帧就把「起点可见、落点不可见」的旧页判 hidden，
        // _on_page_hidden 会立即摘掉它的画布，可屏幕上旧页还在滑出 → 白一下。
        // 所以动画中只合并进 _dr_prev_visible、不回收；动画结束的补扫（_dr_flip_animate_start
        // 的定时器）再统一 hidden。
        const prev_visible = this._dr_prev_visible;
        if (this._dr_flip_anim_timer !== null) {
            this._dr_prev_visible = prev_visible
                ? new Set([...prev_visible, ...cur_visible])
                : cur_visible;
        } else {
            if (prev_visible) {
                for (const i of prev_visible) {
                    if (!cur_visible.has(i)) this._on_page_hidden(i);
                }
            }
            this._dr_prev_visible = cur_visible;
        }

        // 近邻预挂载：活动页前后各 PREMOUNT_NEAR_PAGES 页的真实 DOM 直接建好，
        // 翻页/小幅滑动时它们已在文档树里，不必等进入视口才现场建 canvas（卡顿源）。
        // 不走 _mount_allowed_offscreen 门控——那是为「远离视口的大量空壳页」设计的；
        // 这里只挂 10 页近邻且每帧至多 2 页，成本可控，正是「直接放上去」的诉求。
        if (this._dom_virtualize() && this._zoom_wrapper && nearest_page >= 0) {
            let mounted = 0;
            // 交替向前/向后，保证两侧同时被覆盖（最多 2 帧挂满前后各 5 页）
            for (const step of [1, -1]) {
                if (mounted >= 2) break;
                for (let d = 1; d <= this._premount_near_pages; d++) {
                    const idx = nearest_page + step * d;
                    if (idx < 0 || idx >= total_pages) break;
                    const pd = this.page_manager.pages_list[idx];
                    if (!pd || pd.page_element) continue;
                    if (pd.render_mode !== 'pdfjs' && !pd.loaded && !pd.image_url) continue;
                    this._ensure_page_element(idx);
                    if (++mounted >= 2) break;
                }
            }
        }

        // 主动预加载 keep_distance 范围内的图片（避免滚动到时白屏）
        this._preload_nearby_images(nearest_page);

        // 触发预渲染（按距离排序，优先渲染最近的页面）
        if (prerender_pages.length > 0) {
            this._schedule_prerender(prerender_pages, nearest_page);
        }

        // 活动滚动时启动"紧急预渲染泵"：用 rAF（每帧都触发，区别于 requestIdleCallback
        // 在滚动期间会被浏览器节流/饿死）把滚动方向前方窗口内的页按低 DPR 预先栅格化，
        // 确保它们真正进入视口前已就绪，用户完全无白屏感知。静止时由上方 idle 队列兜底。
        //
        // 必须要求**连续**两帧都在动（勿简化为 `if (moving)`）：单帧冲量不算。
        // 程序化翻页（点按钮/按键）在几何上就是「一帧内 dy 巨大」，同样满足
        // moving，泵随即按 _prerender_urgent_span=8 的窗口连续派发 1x 预渲染
        // 并持续 200ms——实测一次「下一页」连带 4 页 1x 预渲染（80MB 位图、
        // 4 次画布重分配），全部挤在同一条 48ms 全局提交节流上，翻页后有
        // ~26 帧的提交尾巴。翻页是离散的、用户下一步只会去相邻页（那一张由
        // _prerender_for_navigation 按全量 DPR 覆盖），不需要 8 页深的低清前瞻。
        // 拖拽/惯性/滚轮/捏合的连续运动每帧都满足两帧判据，覆盖不受影响。
        this._dr_moving_frames = moving ? ((this._dr_moving_frames || 0) + 1) : 0;
        // 连点期间同样屏蔽泵：连点在几何上表现为连续运动帧，会满足上面的两帧
        // 判据。但泵派发的是 _prerender_urgent_span=8 页深的 1x 预渲染
        // （实测连点 8 次多出 p11~p14 四张 1x 位图 ≈ 80MB），这些页远在 4 次
        // 点击之外，却要和「用户正要看的那一页」抢渲染线程槽位与 48ms 提交
        // 节流。连点时真正需要的相邻页已由 _prerender_for_navigation 按全量
        // DPR 覆盖，泵的深前瞻在这里是纯负收益。
        // 惯性期不得重启紧急泵：_dr_start_momentum 已停泵，但本扫描每 33ms 推进
        // _dr_last_scroll_t 会把 moving 重新判成 true，令泵在滑行中复活，派发 0.5x
        // 占位图抢占被限流到 1 的 worker 槽位——正是 stop 想避免的情形。
        if (moving && this._dr_moving_frames >= 2 && !this._dr_flipping_rapidly()
            && !this._dr_momentum_active) {
            this._dr_start_prerender_pump();
        }

        // 同步翻页器到距离视口中心最近的页。
        // 防误切护栏：扫描未发现任何可见/预渲染候选（几何瞬态，如面板离屏、
        // 容器矩形与 transform 不同步）时，nearest 不可信——此时切换 active
        // 会把"当前页"拉到文档错误端，后续 near_active 门控全部失效
        // （批注补建/预加载/预渲染都指向错误页），需交互才能恢复。
        const has_scan_candidates = visible_pages.length > 0 || prerender_pages.length > 0;
        if (nearest_page >= 0 && nearest_page !== this.active_page_index && has_scan_candidates) {
            // 远跳两样本确认：布局/变换瞬态期间几何缓存可能单帧算出错误页
            // （如 4→5 时闪 1/24）。跳变 >1 页需连续两帧一致才应用；
            // 正常滚动/拖动滚动条每帧位移 ≤1 页，不受影响
            if (Math.abs(nearest_page - this.active_page_index) > 1 &&
                nearest_page !== this._pending_far_target) {
                this._pending_far_target = nearest_page;
            } else {
                this._pending_far_target = -1;
                this.active_page_index = nearest_page;
                this.page_manager.current_index = nearest_page;
                this._dr_diag('page', {
                    to: nearest_page + 1,
                    ...(this.page_manager.pages_list[nearest_page]?.tile_renderer?.diag_content_ratio?.() || {})
                });
                this._update_page_indicator();
                this._sync_page_buttons();

                // 切换 batch_draw 的 tileRenderer 引用到新页
                // （无条件赋值：新页尚未建 tile 时置 null 也优于残留上一页引用）
                if (this.batch_draw && nearest_page < this.page_manager.pages_list.length) {
                    const pd = this.page_manager.pages_list[nearest_page];
                    this.batch_draw._tileRenderer = pd.tile_renderer || null;
                }
            }
        } else if (nearest_page === this.active_page_index) {
            // 停留在原页：清除未确认的远跳登记
            this._pending_far_target = -1;
        }

        // 去抖文档级 cleanup（滚动停止约 3 秒后释放 PDF.js 内部缓存）
        const active_folder = this._get_active_folder();
        if (active_folder?.pdfDoc?.cleanup) {
            if (this._doc_cleanup_timer !== null) {
                clearTimeout(this._doc_cleanup_timer);
            }
            this._doc_cleanup_timer = setTimeout(() => {
                this._doc_cleanup_timer = null;
                try {
                    // cleanup() 返回 Promise，悬空调用在内部取消渲染时会抛 Uncaught
                    active_folder.pdfDoc.cleanup()?.catch?.(() => {});
                } catch (_) {}
            }, 3000);
        }
    }

    /** 主动预加载 keep_distance 范围内的图片（避免滚动到时白屏） */
    _preload_nearby_images(active_page) {
        if (active_page < 0) return;
        const pages = this.page_manager.pages_list;
        const start = Math.max(0, active_page - this._image_keep_distance);
        const end = Math.min(pages.length - 1, active_page + this._image_keep_distance);

        for (let i = start; i <= end; i++) {
            if (i === active_page) continue;
            const pd = pages[i];
            if (!pd || pd.is_virtualized) continue;

            const img = pd._img_el;
            if (img && !img.hasAttribute('src') && img.dataset.src) {
                img.src = img.dataset.src;
            }

            // PDF 页面不在这里加载：_load_pdf_page 对 pdfjs 页会以「可见页」身份
            // 紧急栅格化（worker 队首），而该页此刻并不在视口，提交时会被
            // `!is_visible && !is_prerender` 整帧丢弃——打开文档一圈 ±keep_distance
            // 的页全部白栅格化一遍，还插到真正可见页请求前面。
            // 离屏页统一交给 _schedule_prerender / 紧急预渲染泵（is_prerender=true，
            // 结果会进位图缓存），这里只负责图片页。
            if (pd.render_mode !== 'pdfjs' && !pd.loaded && this.folder_index >= 0) {
                this._load_pdf_page(i);
            }
        }
    }

    // ====== 预渲染调度 ======

    /** 调度预渲染任务（按距离排序，使用 requestIdleCallback 或 rAF） */
    _schedule_prerender(page_indices, active_page) {
        // 按距离当前页排序（优先渲染最近的页面）
        const sorted = page_indices
            .filter(i => {
                const pd = this.page_manager.pages_list[i];
                if (!pd || pd.is_visible || pd.pdf_render_promise) return false;
                // 已虚拟化卸载的页不预渲染：主动重建（挂载→渲染）会被
                // _cleanup_hidden_page_gpu 再次卸载，快滑期间形成每页多次的
                // mount/unmount 循环（实测 40 页文档下滑一次 ~320 次无效挂载）。
                // 滚回需要时由位图缓存快速回贴兜底，无需提前重建。
                if (pd.is_virtualized || !pd.page_element) return false;
                // 已渲染达标（或密度更高）的页不重复预渲染
                if (this._prerender_already_adequate(i, pd)) return false;
                // 已滚离视口（滚动方向后方）的页不预渲染：用户经过时已渲染过，
                // 此处重渲染的成果只会被随后的虚拟化清掉。方向未知时放行
                //（此时队列多来自静态 idle 补扫，无方向性浪费）。
                const dir = this._dr_scroll_dir || 0;
                if (dir > 0 && i < this.active_page_index) return false;
                if (dir < 0 && i > this.active_page_index) return false;
                return true;
            })
            .sort((a, b) => Math.abs(a - active_page) - Math.abs(b - active_page));

        // 队列深度：与档位的预渲染窗口同源（prerender_urgent_span：low 10 / balanced 16
        // / high 22），**不要**写死一个小常数。
        // 曾经写死 5，而预渲染窗口是 prerender_distance 屏（balanced=10 屏）——
        // 窗口内 90% 的页进不了队列，只能等用户快滑到了才现场栅格化。扫描件
        // （每页一张 DCTDecode JPEG）那种页的耗时几乎全在解码上，表现就是
        // 「滑到才加载、滑到就白一下」。队列填满窗口后，翻页/快滑的落点早已就绪。
        // 上限仍由渲染线程宿主的 _prerender_queue_max（6）兜底，不会无限堆积。
        const queue_max = Math.max(5, this._prerender_urgent_span || 8);
        this._prerender_queue = sorted.slice(0, queue_max);

        // 如果没有正在预渲染的任务，启动预渲染
        if (!this._is_prerendering && this._prerender_queue.length > 0) {
            this._process_prerender_queue();
        }
    }

    /** 处理预渲染队列（使用 requestIdleCallback 避免阻塞主线程） */
    _process_prerender_queue() {
        if (this._prerender_queue.length === 0 || !this._prerender_enabled) {
            this._is_prerendering = false;
            return;
        }

        this._is_prerendering = true;

        const process_next = () => {
            if (this._prerender_queue.length === 0 || !this._prerender_enabled) {
                this._is_prerendering = false;
                return;
            }

            const page_index = this._prerender_queue.shift();
            const page_data = this.page_manager.pages_list[page_index];

            // 如果页面已可见或正在渲染，跳过
            if (!page_data || page_data.is_visible || page_data.pdf_render_promise) {
                this._process_prerender_queue();
                return;
            }

            // 使用 requestIdleCallback 在空闲时预渲染
            const prerender_fn = () => {
                this._prerender_page(page_index).then(() => {
                    // 继续处理下一个
                    this._process_prerender_queue();
                }).catch((err) => {
                    // 预渲染被取消（页面转为可见、被 force 渲染接管）是预期路径：
                    // 必须捕获并继续驱动队列，否则既抛 Uncaught 又会让队列永久卡死
                    if (err?.name !== 'RenderingCancelledException') {
                        console.warn('[document_reader] 预渲染失败:', err);
                    }
                    this._process_prerender_queue();
                });
            };

            if (window.requestIdleCallback) {
                window.requestIdleCallback(prerender_fn, { timeout: 1000 });
            } else {
                // 降级：使用 setTimeout
                setTimeout(prerender_fn, 50);
            }
        };

        process_next();
    }

    /** 预渲染单个页面（PDF 渲染 / 图片预加载）
     *  @param {boolean} skip_mount_gate - 翻页邻页专用：目标邻域已由调用方在冲量里
     *   显式挂载并校验过 wrapper_keep 窗口，不能再被「连续移动窗口」挡下——
     *   那道门是为滚动路径设计的，翻页前若刚滑过一次，100ms 窗口未到期会
     *   把翻页预渲染整片挡掉，正是「翻页后短暂空白」的成因。默认 false，
     *   idle 队列 / 紧急泵等其余调用点行为不变。 */
    async _prerender_page(page_index, skip_mount_gate = false) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.is_visible || page_data.pdf_render_promise) return;

        // 已虚拟化/已滚离的页不预渲染（理由同 _schedule_prerender 的过滤）：
        // 重建成果会被虚拟化清理再次卸载，形成 mount/unmount 循环
        if (page_data.is_virtualized) return;
        if (this._dom_virtualize() && !this._in_mount_window(page_index)) return;
        // 滑动期不挂视口外的页：现场建 DOM 正是滑动卡顿的主源，等停手 100ms 再追平
        if (!skip_mount_gate && !this._mount_allowed_offscreen(page_index)) return;
        // 已有不低于预渲染目标的成图：重复派发只会空转一轮守卫判定
        if (this._prerender_already_adequate(page_index, page_data)) return;

        // 确保页面 DOM 已创建：虚拟化下须先建外层包裹（page_element），
        // 否则 _render_pdf_page_direct 会因 page_element 为 null 直接 return（白预渲染）
        if (this._dom_virtualize()) this._ensure_page_element(page_index);
        this._ensure_page_runtime_dom(page_index);

        // 如果是 PDF 页面，提前渲染
        if (page_data.render_mode === 'pdfjs') {
            await this._render_pdf_page_direct(page_index, false, true);
        } else {
            // 图片页面：预加载图片（不初始化 tiles，留给 _on_page_visible 处理）
            const img = page_data._img_el;
            if (img && !img.hasAttribute('src') && img.dataset.src) {
                img.src = img.dataset.src;
            }
        }
    }

    /** 翻页时预渲染前后 10 页，翻到即上屏（不等翻页才渲染）
     *
     * 历史：窗口曾是 ±1，理由是避免一次翻页连带 6 次整页栅格化、163MB 位图、
     * ~26 帧提交尾巴（2026-10-02 实测）。但代价是翻到邻页/远页时经常还是
     * 白屏或模糊 —— 产品要求改为「前后 10 页直接就绪、翻页零等待」，
     * 用内存换响应速度。渲染线程宿主仍以 _prerender_queue_max 限制在途数量，
     * 不会一口气派发 20 页。
     *
     * 这些页在 _pdf_desired_render_params 的预渲染分支里按全量 DPR 栅格化
     * （dist <= NAV_PRERENDER_DISTANCE），翻到时无需再升清一次。 */
    _prerender_for_navigation(target_index) {
        if (!this._prerender_enabled) return;
        // 换目标：上一批 ±10 的排队预渲染已过期，清掉避免跨翻页不断积压；
        // 正文请求不受影响（cancel_queued_prerenders 只剔除 is_prerender 项）。
        this._render_host?.cancel_queued_prerenders?.();

        const pages = this.page_manager.pages_list;
        const prerender_indices = [];

        // 预渲染新页前后各 10 页：翻页后立刻补齐窗口，下次翻页时目标页已就绪
        for (let offset = -NAV_PRERENDER_DISTANCE; offset <= NAV_PRERENDER_DISTANCE; offset++) {
            const idx = target_index + offset;
            if (idx >= 0 && idx < pages.length && idx !== this.active_page_index) {
                const pd = pages[idx];
                if (pd && !pd.is_visible && !pd.pdf_render_promise) {
                    // DOM 预挂载（翻页语义专有，勿删）：
                    // _schedule_prerender 的过滤条件是 `pd.is_virtualized ||
                    // !pd.page_element → 丢弃`，理由是「主动重建的页会被随后的
                    // 虚拟化清理再次卸载，形成 mount/unmount 循环」。该理由只对
                    // **滚动中**成立——滚动方向的 DOM 预挂载由紧急预渲染泵按
                    // 1 页/帧推进，而泵仅在 moving 时运转。
                    // 程序化翻页是单帧冲量：moving 只在那一帧为真，泵来不及
                    // 把目标邻域挂上，于是 p24~p34 全部因「无 DOM」被过滤掉
                    // （实测跳转到远页：13 次 _render_pdf_page_direct 里只有
                    // 2 次真正派发，p31~p35 一个都没预渲染）——跳转之后紧接着
                    // 的下一页必然重新栅格化，正是「翻页有明显延迟」的来源。
                    //
                    // 这里显式挂载是安全的：目标邻域落在 wrapper_keep 窗口内，
                    // _recycle_execute('unmount') 的卸载判据同为该窗口，
                    // 挂载后不会被回收；且本次是冲量（无手势暂停），泵不会
                    // 与本处形成对抗抖动。
                    //
                    // 窗口基准必须用 target_index 而非 active_page_index：
                    // 远跳时 _check_page_visibility 的「远跳两样本确认」会让
                    // active_page_index 滞后一帧（本函数正是紧跟在其后调用），
                    // 用旧 active 量距会把目标邻域整片判到窗口外，远跳后预渲染
                    // 覆盖仍然为零——正是要修的那个症状本身。
                    if (this._dom_virtualize() && !pd.page_element && this._zoom_wrapper &&
                        Math.abs(idx - target_index) <= this._wrapper_keep_distance) {
                        this._ensure_page_element(idx);
                    }
                    prerender_indices.push(idx);
                }
            }
        }

        if (prerender_indices.length === 0) return;

        // rAF 而非 rIC（2026-11-21）：_schedule_prerender 用 requestIdleCallback
        // （timeout 1000ms）派发，但连点翻页本身在持续写 transform + 回贴提交，
        // 浏览器几乎没有 idle 期——回调要等到 1000ms 超时才跑，那时用户早已
        // 翻过好几页，预渲染全成废工；紧接着翻到目标页又得现场栅格化，正是
        // 「翻页卡顿」的直接来源。这里 ±1 最多两页，按 rAF 派发（下一个合成帧
        // 前必执行），使邻页在用户真正翻到之前就绪。
        // 不复用 _prerender_queue：那是有方向过滤 + 长度上限的通用队列，
        // 翻页邻域已在此处显式判定，且 _prerender_page 自带 in-flight /
        // 虚拟化 / 挂载窗口 / 已达标四重守卫，重复入队反而摊薄目标页带宽。
        const dispatch = () => {
            if (!this.is_open || !this._prerender_enabled) return;
            for (const idx of prerender_indices) {
                const pd = this.page_manager.pages_list[idx];
                if (!pd || pd.is_visible || pd.pdf_render_promise) continue;
                // 邻域已在本方法里显式挂载并校验过 wrapper_keep 窗口，
                // 不能再被「连续移动窗口」挡下（那道门为滚动设计）：
                // 翻页前若刚滑过一次，100ms 未到期会挡掉整片翻页预渲染。
                Promise.resolve(this._prerender_page(idx, true)).catch(() => {});
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(dispatch);
        } else {
            this._schedule_prerender(prerender_indices, target_index);
        }
    }

    /**
     * 该页是否已有不低于预渲染目标的成图（预渲染调度去重判据）。
     * 渲染完成后 pdf_render_promise 会被 finally 清空，「无在途承诺」
     * 不能推出「没渲染过」——泵/队列若不加此判据，每帧都会把已渲染页
     * 重新捞出来空转一轮（虚拟化过的页更会引发重渲染循环）。
     */
    _prerender_already_adequate(page_index, page_data) {
        if (!page_data.page_element) return false;
        // 提交挂起中（手势期）：成图已在路上，回贴时才写守卫参数
        if (page_data._dr_commit_pending) return true;
        if (!(page_data.pdf_render_css_width > 0)) return false;
        const want = this._pdf_desired_render_params(page_index, page_data, true);
        return page_data.pdf_render_css_width === want.css_w &&
            (page_data.pdf_render_dpr || 0) >= want.target_dpr - 0.001;
    }

    /** 取消所有预渲染任务 */
    _cancel_prerender() {
        this._prerender_queue = [];
        this._is_prerendering = false;
        this._dr_stop_prerender_pump();
    }

    // ====== 紧急预渲染泵（滚动方向前瞻，rAF 驱动，无感知懒加载核心） ======

    /** 启动紧急预渲染泵（幂等） */
    _dr_start_prerender_pump() {
        if (this._dr_prerender_pumping || !this._prerender_enabled || this._open_prerender_locked) return;
        this._dr_prerender_pumping = true;
        this._dr_prerender_pump_tick();
    }

    /** 停止紧急预渲染泵并清理 rAF */
    _dr_stop_prerender_pump() {
        this._dr_prerender_pumping = false;
        if (this._dr_prerender_pump_raf !== null) {
            cancelAnimationFrame(this._dr_prerender_pump_raf);
            this._dr_prerender_pump_raf = null;
        }
    }

    /** 泵单帧：在滚动方向前方窗口内挑出最近一个"未渲染且未可见"的页，低 DPR 预渲染 */
    _dr_prerender_pump_tick() {
        if (!this._dr_prerender_pumping || !this._prerender_enabled) {
            this._dr_prerender_pumping = false;
            return;
        }
        // 滚动已停止（超过容差窗口）→ 交还 idle 队列兜底，停止占用 rAF
        if (performance.now() - (this._dr_last_scroll_t || 0) >= 200) {
            this._dr_prerender_pumping = false;
            return;
        }
        if (this._open_prerender_locked) {
            this._dr_prerender_pumping = false;
            return;
        }

        const pages = this.page_manager.pages_list;
        const dir = this._dr_scroll_dir || 1;
        const active = this.active_page_index;
        const span = this._prerender_urgent_span || 9;
        const step = dir > 0 ? 1 : -1;
        const lo = Math.min(active, active + dir * span);
        const hi = Math.max(active, active + dir * span);
        // 手势期（滚动/惯性）切换泵的产出形态：1x 预渲染成果在停稳前既不上屏
        // 也不入位图缓存（提交挂起），对滑行中的前缘页毫无即时价值；改派
        // 0.5x 占位预渲染——占位豁免手势门控与提交挂起，完成立即上屏（页
        // 尚未入视口就先画好），入视口瞬间有内容，停稳后恢复补扫统一升清。
        // 占位位图小（0.25 面积）+ worker 队首优先派发，前缘覆盖随泵逐页推进。
        const gesture = this._dr_renders_paused();

        // DOM 预挂载（每 tick 至多 1 页，成本摊到帧间）：滚动方向前缘若存在
        // 尚无包裹元素的页（被回收卸载过/虚拟化清理过），先重建骨架。只预挂
        // wrapper_keep 窗口内的页——与回收窗口对齐，避免「预挂载→立刻被回收」
        // 的对抗抖动。挂载后这些页进入占位预渲染候选，且入视口时
        // _on_page_visible 的同步建层成本随之消失。
        if (this._dom_virtualize() && this._zoom_wrapper) {
            const keep = this._wrapper_keep_distance;
            const plo = Math.min(active, active + dir * keep);
            const phi = Math.max(active, active + dir * keep);
            for (let i = active + step; i >= plo && i <= phi; i += step) {
                const pd = pages[i];
                if (!pd || pd.is_visible || pd.page_element) continue;
                if (pd.render_mode !== 'pdfjs' && !pd.loaded && !pd.image_url) continue;
                // 连续移动期不预挂 DOM。这一段是泵自己的挂载路径，**不经过**
                // _prerender_page，所以 _mount_allowed_offscreen 的门控必须
                // 在这里也接一道 —— 而滑动期恰好是这里在跑（gesture=true 时
                // 泵走 _render_pdf_page_direct，同样绕过 _prerender_page）。
                // 漏掉这一处，「滑动时不加载 DOM」在滑动路径上完全落空。
                //
                // 用 break 而非 continue：候选是按滚动方向逐页推进的，第一个
                // 没有 DOM 的页就是最该挂的；它被挡说明门控生效，后面各页更远，
                // 没有理由退而求其次去挂更远的页。末尾豁免由判据内部的
                // MOUNT_TAIL_EXEMPT_PAGES 负责，真滑到最后几页时这里照样放行。
                if (!this._mount_allowed_offscreen(i)) break;
                this._ensure_page_element(i);
                break;
            }
        }

        let target = -1;
        for (let i = active + step; i >= lo && i <= hi; i += step) {
            const pd = pages[i];
            if (!pd) continue;
            if (pd.is_visible || pd.is_virtualized || pd.pdf_render_promise ||
                pd._dr_commit_pending) continue;
            // 两种模式通用：未挂载的页 _render_pdf_page_direct 会因 page_element 为
            // null 直接 return，选它只会每帧空转同一目标（实测跳转到远页时
            // 一次翻页 13 次调用里有 10 次是这类空转）。DOM 预挂载由本方法
            // 上方的循环按 1 页/帧推进，挂上后自然进入候选。
            if (!pd.page_element) continue;
            if (gesture) {
                // 占位只服务 pdfjs 页（渲染入口对其它模式直接 return）
                if (pd.render_mode !== 'pdfjs') continue;
                // 平移手势中 css_w 恒定：守卫非空 = 已有任何内容（含低清旧占位），
                // 不重画，继续向前找真正空白的页——泵的意义是前缘覆盖；
                // 变清晰/换参数由停稳后的恢复补扫统一处理
                if (pd.pdf_render_css_width > 0) continue;
                target = i;
                break;
            }
            const can_pre = pd.render_mode === 'pdfjs'
                ? true
                : !!(pd._img_el && pd._img_el.dataset && pd._img_el.dataset.src);
            // 非手势（结算尾段）：维持原 1x 预渲染。已渲染达标的页跳过
            // （渲染完成后承诺即清空，仅凭承诺判重会每帧空转）；
            // 未发起过渲染的页纳入前瞻预渲染。
            if (can_pre && !this._prerender_already_adequate(i, pd)) {
                target = i;
                break;
            }
        }

        if (target < 0) {
            // 当前窗口内无待渲染页：若仍在滚动，下一帧继续扫描（span 随 active 推进）；
            // 否则停止。用 rAF 续帧而非立即退出，覆盖"翻到新页后窗口前移"的情况。
            this._dr_prerender_pump_raf = requestAnimationFrame(() => {
                this._dr_prerender_pump_raf = null;
                this._dr_prerender_pump_tick();
            });
            return;
        }

        this._dr_prerender_pump_raf = requestAnimationFrame(() => {
            this._dr_prerender_pump_raf = null;
            const work = gesture
                ? this._render_pdf_page_direct(target, false, false, true)
                : this._prerender_page(target);
            Promise.resolve(work).catch(() => {}).finally(() => {
                if (this._dr_prerender_pumping) {
                    this._dr_prerender_pump_raf = requestAnimationFrame(() => {
                        this._dr_prerender_pump_raf = null;
                        this._dr_prerender_pump_tick();
                    });
                }
            });
        });
    }

    _on_page_visible(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;
        page_data.is_visible = true;
        if (this._dom_virtualize()) this._ensure_page_element(page_index);
        this._ensure_page_runtime_dom(page_index);

        // 取消「该页」待销毁的 tiles（页面快速滚回可见区域时避免闪烁）。
        // 定时器必须按页存放：用单个全局 id 时，这里会误取消**另一页**待执行的清理，
        // 让已隐藏页的瓦片显存一直不回收。
        if (page_data._visible_cleanup_timeout_id != null) {
            clearTimeout(page_data._visible_cleanup_timeout_id);
            page_data._visible_cleanup_timeout_id = null;
        }

        // 打开期预渲染锁：面板未激活时几何为 0，此时栅格化只会得到错位瓦片、
        // 并在面板稳定后二次重建。锁定期间只标记可见性，等 _dr_apply_scale 统一渲染。
        if (this._open_prerender_locked) return;

        if (page_data.render_mode === 'pdfjs') {
            // 自愈兜底：页面若在缓存恢复前被误标为"空页面延迟创建"，
            // 而缓存恢复后该页实际有批注，必须清除误标并允许重新初始化，
            // 否则 is_tiles_initialized=true 会让下方初始化分支永久跳过
            if (page_data._tiles_deferred && page_data.stroke_history.length > 0) {
                page_data._tiles_deferred = false;
                page_data.is_tiles_initialized = false;
            }
            if (!page_data.is_tiles_initialized) {
                // 窗口 resize 发生在该页无 tile 期间时，批注坐标仍是旧基准；
                // 先对齐布局（尺寸未变时为幂等操作）再初始化 tile，
                // 避免 tile 用新宽度而笔画坐标是旧值导致批注错位/越界不可见
                //
                // 手势期延后：批注瓦片初始化 = TileRenderer 创建 + 全部笔迹
                // rebuild_all 栅格化，重批注页同步成本可达数十 ms——落在滚动帧内
                // 就是可感卡顿（快速滑动的最大单点开销）。PDF 背景（0.5x 占位）
                // 不依赖瓦片层可先行上屏；停稳后恢复补扫重入本分支，经错峰队列补建
                // （首屏豁免：打开后立即拖动不推迟首屏批注）。
                //
                // _dr_flipping_rapidly 与手势同权，但**只用于批注层**：程序化翻页
                // 刻意不续期渲染暂停窗口（否则目标页要等 290ms，见 _dr_sync_transform），
                // 那条门控一撤，快速连点就变成「每点一次在输入事件里同步栅格化
                // 该页全部笔迹」——实测每页 120 笔时是 2×120 笔的 rebuild_all，
                // 直接落在按键到下一帧之间（用户感知：快速翻页明显卡一下）。
                if ((this._dr_renders_paused() || this._dr_flipping_rapidly() || this._dr_tile_init_draining) &&
                    !(this._pending_first_render && page_index === this.active_page_index)) {
                    this._dr_defer_tile_init(page_index);
                } else {
                    this._resize_page_layout(page_index, this._get_page_base_width());
                    // 不得无条件再初始化一次：_resize_page_layout 在盒尺寸/批注
                    // 基准需要对齐时会自行 _init_page_tiles（内部还会先 destroy），
                    // 此处再无条件补一次 = 同一页同一帧被完整重建两遍。
                    // 仅当它走了 box_ok && coords_ok 的幂等提前返回、确实没建时才补。
                    if (!page_data.is_tiles_initialized) {
                        this._init_page_tiles(page_index);
                    }
                    this._update_overlay_size(page_index);
                }
            }
            // 背景渲染必须放在盒尺寸对齐之后：_ensure_page_runtime_dom 会把盒宽
            // 暂时置回 coord_width（旧基准，见 2471 行），先渲染会把 canvas CSS
            // 尺寸定格在旧宽度，随后 _resize_page_layout 校正盒宽后非强制渲染
            // 会被参数守卫跳过——画布比页盒窄/矮一截（部分页面长宽错位）
            //
            // 升清判定：在途/已完成的渲染达不到当前期望（如相邻页此前只做了
            // 1x 远景预渲染）时用 force 接管——取消低清任务立即按目标 DPR 重渲染，
            // 翻到两页中间即开始变清晰，无需等完全翻过去；已达标（含在途的全量
            // DPR 预渲染）则保持非 force，避免取消-重启抖动
            const want = this._pdf_desired_render_params(page_index, page_data, false);
            const inflight = page_data.pdf_render_promise ? page_data.pdf_render_inflight : null;
            const have_w = inflight ? inflight.css_w : (page_data.pdf_render_css_width || 0);
            const have_dpr = inflight ? (inflight.dpr || 0) : (page_data.pdf_render_dpr || 0);
            const need_sharp = have_w !== want.css_w || have_dpr < want.target_dpr - 0.001;

            // 滑动低清占位：手势期（滚动/惯性）渲染启动被统一门控挂起，此处若
            // 直接触发升清只会静默 return——未加载页在整个手势期都是白屏。
            // 页面完全无内容（守卫为空 = 从未渲染或已虚拟化卸载、无在途渲染、
            // 无待回贴提交）时，立即按 0.5x 渲染并即时上屏；渲染线程返回的
            // ImageBitmap 走预渲染的提交豁免，手势帧内 1~3ms 换帧完成。
            // 停稳后恢复补扫：inflight/守卫 dpr=0.5 < want → need_sharp force 升清。
            // _dr_placeholder_done 防止手势期每次可见性扫描重复触发
            // （位图缓存命中路径/占位渲染承诺已给出内容）。
            if (need_sharp &&
                this._dr_renders_paused() &&
                !page_data.pdf_render_promise &&
                !this._dr_has_pending_commit(page_index) &&
                !page_data.pdf_render_css_width &&
                !page_data._dr_placeholder_done) {
                page_data._dr_placeholder_done = true;
                this._render_pdf_page_direct(page_index, false, false, true);
                return;
            }

            this._render_pdf_page_direct(page_index, need_sharp);
            return;
        }

        // 懒加载图片
        const img = page_data._img_el;
        const has_img_src = img?.hasAttribute('src') && img.getAttribute('src');
        if (img && !has_img_src && img.dataset.src) {
            img.src = img.dataset.src;
            img.onload = () => {
                // 图片加载后设置页面尺寸并初始化 tiles
                page_data.page_width = img.naturalWidth || img.clientWidth;
                page_data.page_height = img.naturalHeight || img.clientHeight;
                this._refresh_page_aspect(page_data);
                this._resize_page_layout(page_index, this._get_page_base_width());
                if (!page_data.is_tiles_initialized) {
                    this._init_page_tiles(page_index);
                    this._update_overlay_size(page_index);
                }
            };
        } else if (img && has_img_src) {
            // 已有图片 → 立即初始化 tiles（无延迟，避免白屏）
            page_data.page_width = img.naturalWidth || img.clientWidth;
            page_data.page_height = img.naturalHeight || img.clientHeight;
            this._refresh_page_aspect(page_data);
            this._resize_page_layout(page_index, this._get_page_base_width());
            if (!page_data.is_tiles_initialized) {
                this._init_page_tiles(page_index);
                this._update_overlay_size(page_index);
            }
        }

        // PDF 懒加载：如果页面未加载，则加载
        if (!page_data.loaded && this.folder_index >= 0) {
            this._load_pdf_page(page_index);
        }
    }

    _on_page_hidden(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;
        page_data.is_visible = false;

        // 实验性文字选择层：离屏即拆，防止滚动过的页把成千 span 留在 DOM 里
        this._hybrid?.on_hidden(page_data);

        // 立即归还显示画布到复用池（2026-11-21）：位图在提交时已入 _page_bitmap_cache，
        // 回翻该页会走缓存快速路径直接回贴，无需重新栅格化；画布本身继续占着
        // backing store 毫无意义（页面已完全离开视口）。早归还才能让**紧接着的
        // 下一页**在翻页风暴中直接复用同尺寸画布，省掉每次 ~200ms 的重分配。
        // 若页面在下面 800ms 清理窗口内重新可见，_on_page_visible 会取消定时器，
        // 下次渲染重新从池取画布即可。
        const canvas = page_data.pdf_canvas;
        if (canvas) {
            // 必须在还池之前留档：还池后画布可能被复用/清空，且 pdf_canvas 置 null
            // 会让 _virtualize_page → _release_pdf_page_render 里的留档完全失效。
            this._archive_page_bitmap(page_index);
            this._release_display_canvas(canvas);
            page_data.pdf_canvas = null;
            page_data.pdf_render_css_width = 0;
        }

        // 手势期逐页状态复位（缩放/移动偶发白屏）：占位图与挂起提交都只在
        // 「页面当前可见」这一前提下才有意义——离开视口的占位结果会被 commit
        // 的 is_visible 守卫丢弃，挂起提交持的也是旧几何下的位图。若把这两个
        // 标志原样留给回视路径：
        //   _dr_placeholder_done 残留 → 占位分支被跳过，而真实渲染又被
        //     _dr_renders_paused 拦住 → 新挂的画布整段手势期全白；
        //   _dr_commit_pending 残留 → pending 守卫让 _on_page_visible 与
        //     _render_pdf_page_direct 直接返回，白屏一直钉到手势结束。
        // 位图按归属收进位图缓存，回视走缓存快速路径即可零栅格化回贴。
        page_data._dr_placeholder_done = false;
        page_data.pdf_render_inflight = null;
        this._dr_cancel_page_deferred_commit(page_index);

        // 离开视口后延迟释放页面 GPU 资源（防抖动 + requestIdleCallback 降 GPU 峰值）。
        // 定时器挂在 page_data 上（而非全局单变量）：隐藏 A 页后再显示 B 页时，
        // B 页只该取消自己的清理，不应把 A 页的清理一起取消掉。
        if (page_data._visible_cleanup_timeout_id != null) {
            clearTimeout(page_data._visible_cleanup_timeout_id);
        }
        page_data._visible_cleanup_timeout_id = setTimeout(() => {
            page_data._visible_cleanup_timeout_id = null;
            const destroy_fn = () => this._cleanup_hidden_page_gpu();
            if (window.requestIdleCallback) {
                window.requestIdleCallback(destroy_fn, { timeout: 2000 });
            } else {
                destroy_fn();
            }
        }, this._gpu_cleanup_delay_ms);
    }

    // ====== PDF 懒加载 ======

    async _load_pdf_page(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.loaded) return;
        if (page_data.render_mode === 'pdfjs') {
            page_data.loaded = true;
            return this._render_pdf_page_direct(page_index);
        }
        if (page_data.loading_promise) return page_data.loading_promise;

        const folder = this._get_active_folder();
        if (!folder || !folder.pdfDoc) return;

        page_data.loading_promise = (async () => {
            const page_num = page_data.page_num;
            const doc_number = folder.docNumber ?? null;

            const { get_pdf_page_info } = await import('./document_loader.js');
            const result = await get_pdf_page_info(folder.pdfDoc, page_num, doc_number);

            // 更新页面数据
            page_data.image_url = null;
            page_data.thumbnail_url = null;
            page_data.render_mode = 'pdfjs';
            page_data.loaded = true;
            page_data.page_width = result.width;
            page_data.page_height = result.height;
            this._refresh_page_aspect(page_data);

            // 移除占位符
            const placeholder = page_data.page_element?.querySelector('.doc-reader-page-placeholder:not(.doc-reader-page-virtual-placeholder)');
            if (placeholder) {
                placeholder.remove();
            }

            page_data._img_el?.remove();
            page_data._img_el = null;
            this._create_pdf_page_layers(page_data);
            if (!page_data._tiles_container) {
                const tiles_container = document.createElement('div');
                tiles_container.className = 'doc-reader-page-tiles';
                page_data.page_element?.appendChild(tiles_container);
                page_data._tiles_container = tiles_container;
            }
            this._resize_page_layout(page_index, this._get_page_base_width());

            // 更新侧边栏中的页面数据
            if (folder.pages[page_index]) {
                folder.pages[page_index].full = null;
                folder.pages[page_index].thumbnail = null;
                folder.pages[page_index].loaded = true;
                folder.pages[page_index].width = result.width;
                folder.pages[page_index].height = result.height;
                folder.pages[page_index].renderMode = 'pdfjs';
            }

            await this._render_pdf_page_direct(page_index);
        })();

        try {
            return await page_data.loading_promise;
        } catch (error) {
            // 快速滚动时页面被虚拟化/取消渲染属预期，静默处理
            if (error?.name !== 'RenderingCancelledException') {
                console.error(`加载 PDF 页面 ${page_index + 1} 失败:`, error);
            }
        } finally {
            page_data.loading_promise = null;
        }
    }

    // ====== TileRenderer 集成 ======

    _is_page_near_active(page_index, distance) {
        if (this.active_page_index < 0) return false;
        return Math.abs(page_index - this.active_page_index) <= distance;
    }

    /**
     * 包裹层挂载窗口（取代裸的 `_is_page_near_active(i, _wrapper_keep_distance)`）。
     *
     * 与「前后各 N 页」的唯一区别在文档末端：对称窗口在末尾会被硬裁到
     * `active + N`，而 active 最多只能到 `total - 1` —— 滑到文档尾部时窗口仍是
     * ±50，尾部几页进不了窗口，于是**越接近末尾越容易空白**，正是最该有内容的地方。
     * 所以距末尾 ≤ MOUNT_TAIL_KEEP_PAGES 时尾部全部纳入。
     */
    _in_mount_window(page_index) {
        const total = this.page_manager?.pages_list?.length || 0;
        if (!total) return false;
        if (this.active_page_index < 0) return false;
        const d = this._wrapper_keep_distance;
        const lo = Math.max(0, this.active_page_index - d);
        let hi = Math.min(total - 1, this.active_page_index + d);
        if (total - 1 - hi <= MOUNT_TAIL_KEEP_PAGES) hi = total - 1;
        return page_index >= lo && page_index <= hi;
    }

    /**
     * 连续移动期是否允许挂载**视口外**的页。
     *
     * 只约束视口外的页，不约束可见页：可见页必须挂载，否则内容根本没地方显示 ——
     * 「滑动时不加载 DOM」只能解释为「不加载视口外的」，这也是唯一可行的读法。
     *
     * 放行条件有二，任一满足即可：
     * - 已停手 MOUNT_IDLE_AFTER_MS：滑动中现场建 DOM 是卡顿主源，但持续不建会
     *   留下大片空白，所以停手后立刻追平（`_check_page_visibility` 每帧都在跑，
     *   不需要额外定时器来唤醒）。
     * - 距末尾 ≤ MOUNT_TAIL_EXEMPT_PAGES：滑到文档尾部时用户马上要看最后几页，
     *   此时挡住必然白屏，而那几页本来也快到窗口内了。
     *
     * 判据是「连续移动窗口」而不是「最近一次输入时刻」。后者语义不对：程序化
     * 翻页/跳页是冲量（impulse=true），不续期这个窗口，用「最近输入时刻」判会
     * 把翻页误判成仍在滑动 —— 实测症状是点完「下一页」后目标页预渲染被挡下，
     * 翻页后短暂空白。
     */
    _mount_allowed_offscreen(page_index) {
        if (performance.now() >= (this._dr_mount_block_until || 0)) return true;
        const total = this.page_manager?.pages_list?.length || 0;
        if (!total) return false;
        return (total - 1 - page_index) <= MOUNT_TAIL_EXEMPT_PAGES;
    }

    _cleanup_hidden_page_gpu() {
        if (!this.page_manager?.pages_list) return;

        // 节流合并：多个页的隐藏定时器相继到期时，只做一次收集（其余登记尾随重跑）。
        // 全量扫描本身很便宜，贵的是逐页回收（tile 销毁/图层释放/DOM 卸载，
        // 实测单页最大 ~6ms）——成本控制靠下面的分批执行。
        const now = performance.now();
        if (now - this._recycle_last_run < 400) {
            if (!this._recycle_queued) {
                this._recycle_queued = true;
                const rerun = () => {
                    this._recycle_queued = false;
                    this._cleanup_hidden_page_gpu();
                };
                if (window.requestIdleCallback) {
                    window.requestIdleCallback(rerun, { timeout: 2000 });
                } else {
                    setTimeout(rerun, 400);
                }
            }
            return;
        }
        this._recycle_last_run = now;

        const pages = this.page_manager.pages_list;

        // ［性能］tile 销毁仅遍历实际有 tile 的页面，跳过大量无 tile 页
        for (const i of this._pages_with_tiles) {
            const pd = pages[i];
            if (!pd || pd.is_visible || i === this.active_page_index) continue;
            if (!this._is_page_near_active(i, this._tile_keep_distance)) {
                this._recycle_enqueue(i, 'tiles');
            }
        }

        // 虚拟化 / blob 释放仍需遍历全部页（可能有图片但没有 tile）
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd || pd.is_visible || i === this.active_page_index) continue;
            if (!pd.loaded && !pd.image_url) continue;

            if (this._dom_virtualize() && !this._in_mount_window(i)) {
                // 远于包裹窗口：释放图层/图片并彻底卸载出文档树（仅留缓存坐标），
                // 是当前标签内 DOM 节点数最小化的关键——373 页文档常态仅 ~17 个包裹常驻。
                // 仅虚拟化模式执行：非虚拟化(flex 流)下无绝对定位补偿，卸载会导致页面消失
                this._recycle_enqueue(i, 'unmount');
            } else if (!this._is_page_near_active(i, this._image_keep_distance)) {
                this._recycle_enqueue(i, 'virtualize');
            } else if (!this._is_page_near_active(i, this._blob_keep_distance)) {
                this._recycle_enqueue(i, 'blob');
            }
        }

        this._drain_recycle_worklist();
    }

    /** 登记一项待回收任务（去重；页已回可见则丢弃） */
    _recycle_enqueue(page_index, kind) {
        const key = kind + ':' + page_index;
        if (this._recycle_keys.has(key)) return;
        const pd = this.page_manager.pages_list[page_index];
        if (!pd || pd.is_visible || page_index === this.active_page_index) return;
        this._recycle_keys.add(key);
        this._recycle_worklist.push({ i: page_index, kind });
    }

    /**
     * 分批执行回收队列。每批 ≤ _recycle_batch_max 页，批间让出主线程（rIC）。
     * 手势期顺延（回收的 tile 销毁/卸载落在滑行帧是可感卡顿源）——但长滑下
     * 队列积压超过 24 页时改为小批快泄（setTimeout 间隔），避免内存无界增长。
     */
    _drain_recycle_worklist() {
        if (this._recycle_draining) return;
        if (!this._recycle_worklist.length) return;

        const gesture = this._dr_renders_paused();
        if (gesture && this._recycle_worklist.length <= 24) {
            // 完整顺延：由 _dr_on_render_resume 在手势结束后触发续批
            return;
        }

        this._recycle_draining = true;
        const batch = this._recycle_worklist.splice(0, gesture ? 3 : this._recycle_batch_max);
        for (const w of batch) {
            this._recycle_keys.delete(w.kind + ':' + w.i);
            this._recycle_execute(w);
        }
        this._recycle_draining = false;

        if (this._recycle_worklist.length > 0) {
            const run = () => this._drain_recycle_worklist();
            if (gesture) {
                // 手势期泄洪：宏任务间隔执行，不占用 rAF 帧预算
                setTimeout(run, 48);
            } else if (window.requestIdleCallback) {
                window.requestIdleCallback(run, { timeout: 2000 });
            } else {
                setTimeout(run, 0);
            }
        }
    }

    /** 执行单项回收（执行时重验状态：页可能已在批间排队期回到可见区） */
    _recycle_execute(w) {
        const pages = this.page_manager.pages_list;
        const pd = pages[w.i];
        if (!pd || pd.is_visible || w.i === this.active_page_index) return;
        switch (w.kind) {
            case 'tiles':
                this._destroy_page_tiles(w.i);
                break;
            case 'unmount':
                this._virtualize_page(w.i);
                this._unmount_page_element(w.i);
                break;
            case 'virtualize':
                this._virtualize_page(w.i);
                break;
            case 'blob':
                this._release_page_blob_url(w.i);
                break;
        }
    }

    /** 虚拟化：若页面包裹已卸载则重建并挂回文档树（仅恢复结构，图层由 _on_page_visible 初始化） */
    _ensure_page_element(page_index) {
        const pd = this.page_manager.pages_list[page_index];
        if (!pd) return null;
        if (pd.page_element) return pd.page_element;
        const base_w = this._get_page_base_width();
        const div = this._spawn_page_element(page_index, base_w);
        const wrap = this._zoom_wrapper;
        if (wrap) wrap.appendChild(div);
        div.style.position = 'absolute';
        div.style.top = (pd._cached_top || 0) + 'px';
        div.style.left = '0';
        return div;
    }

    /** 虚拟化：把页面包裹从文档树彻底卸载（保留 pd 中的坐标缓存与业务数据） */
    _unmount_page_element(page_index) {
        const pd = this.page_manager.pages_list[page_index];
        if (!pd?.page_element) return;
        if (pd.page_element.parentNode) {
            pd.page_element.parentNode.removeChild(pd.page_element);
        }
        pd.page_element = null;
        // 卸载后作废残留的渲染 promise：若页面在 _render_pdf_page_direct 的
        // rAF 让出期间被虚拟化卸载，pdf_render_promise 已被赋值为一个 resolved
        // 的空 promise；不清空会让下次重建后 2458 行的守卫直接返回旧 promise，
        // 导致该页永不再渲染（表现为滑过首屏窗口后远页永久空白）。
        // 注意 _virtualize_page 内仅当 render_mode==='pdfjs' 才走 _release_pdf_page_render
        // 清理，这里统一兜底，覆盖 _virtualize_page 因 is_visible 守卫 early-return 的分支。
        pd.pdf_render_promise = null;
    }

    _ensure_page_runtime_dom(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const page_el = page_data?.page_element;
        if (!page_el) return;

        page_el.classList.remove('virtualized');
        page_data.is_virtualized = false;

        page_el.querySelectorAll('.doc-reader-page-virtual-placeholder').forEach(el => el.remove());

        if (page_data.render_mode === 'pdfjs') {
            // 注意：背景 canvas 的权威引用是 pdf_canvas（由 _create_pdf_page_layers 维护），
            // _pdf_canvas_el 是无人赋值的僵尸字段，勿再使用
            if (!page_data.pdf_canvas) {
                const existing = page_el.querySelector('.doc-reader-pdf-canvas');
                if (existing) page_data.pdf_canvas = existing;
                else this._create_pdf_page_layers(page_data);
            } else if (page_data.pdf_canvas.parentNode !== page_el) {
                // 归位兜底：引用仍在但已脱离页面 DOM（如虚拟化剥离），重新挂载到最底层
                page_el.prepend(page_data.pdf_canvas);
                page_data._pdf_canvas_el = page_data.pdf_canvas;
            }
            if (!page_data._tiles_container) {
                const tiles_container = document.createElement('div');
                tiles_container.className = 'doc-reader-page-tiles';
                page_el.appendChild(tiles_container);
                page_data._tiles_container = tiles_container;
            } else if (page_data._tiles_container.parentNode !== page_el) {
                // 批注容器归位：游离的容器必须重新挂载，否则批注不可见
                page_el.appendChild(page_data._tiles_container);
            }
            this._sync_page_box_to_base(page_data);
            return;
        }

        let img = page_data._img_el;
        if (!img) {
            img = document.createElement('img');
            img.alt = `第 ${page_data.page_num} 页`;
            img.loading = 'lazy';
            img.decoding = 'async';
            page_el.prepend(img);
            page_data._img_el = img;
        } else if (img.parentNode !== page_el) {
            page_el.prepend(img);
        }
        if (page_data.image_url) {
            img.dataset.src = page_data.image_url;
        }

        const existing_placeholder = page_el.querySelector('.doc-reader-page-placeholder:not(.doc-reader-page-virtual-placeholder)');
        if (!page_data.loaded && !existing_placeholder) {
            const placeholder = document.createElement('div');
            placeholder.className = 'doc-reader-page-placeholder';
            placeholder.textContent = `第 ${page_data.page_num} 页`;
            page_el.appendChild(placeholder);
        } else if (page_data.loaded && existing_placeholder) {
            existing_placeholder.remove();
        }

        if (!page_data._tiles_container) {
            const tiles_container = document.createElement('div');
            tiles_container.className = 'doc-reader-page-tiles';
            page_el.appendChild(tiles_container);
            page_data._tiles_container = tiles_container;
        } else if (page_data._tiles_container.parentNode !== page_el) {
            // 批注容器归位：游离的容器必须重新挂载，否则批注不可见
            page_el.appendChild(page_data._tiles_container);
        }

        this._sync_page_box_to_base(page_data);
    }

    /**
     * 把页盒对齐到当前基准宽。仅在宽度确实变化时写入样式——本函数在每次
     * 可见性扫描都会被调用，无条件写入会反复打脏页面位置缓存（引发全量
     * offsetTop 重读）。盒宽一律取当前基准，禁止回退 coord_width：那是批注
     * 坐标系基准，可能停留在旧窗口宽度（跨会话缓存恢复/延迟补偿中），
     * 用作盒宽会让该页保持旧尺寸且没有任何后续路径会再纠正它。
     * 盒高可能相对最新宽高比滞后，由渲染完成校验/后台回填经
     * _resize_page_layout（盒高现算）负责修正。
     */
    _sync_page_box_to_base(page_data) {
        if (!page_data?.page_element) return;
        const base_w = this._get_page_base_width();
        const cur_w = Math.round(parseFloat(page_data.page_element.style.width)) || 0;
        if (cur_w !== base_w) {
            this._set_page_box_size(page_data, base_w);
        }
    }

    _virtualize_page(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const page_el = page_data?.page_element;
        if (!page_el || page_data.is_virtualized || page_data.is_visible) return;

        this._destroy_page_tiles(page_index);
        if (page_data.render_mode === 'pdfjs') {
            this._release_pdf_page_render(page_index);
        } else {
            this._release_page_image(page_index);
        }

        const placeholder = document.createElement('div');
        placeholder.className = 'doc-reader-page-placeholder doc-reader-page-virtual-placeholder';
        placeholder.textContent = `第 ${page_data.page_num} 页`;

        page_el.replaceChildren(placeholder);
        page_el.classList.add('virtualized');
        page_data.is_virtualized = true;

        // replaceChildren 已把背景层/批注容器整体摘出 DOM。
        // 必须置空这些引用，否则恢复路径（_ensure_page_runtime_dom）看到
        // "引用非空"会跳过重建，新批注 tile 会被渲染进游离节点——表现为翻回该页后笔迹不可见
        // （tile 内容已由上方 _destroy_page_tiles 清空，置空引用无数据丢失）
        page_data._tiles_container = null;
        page_data._img_el = null;
        page_data._pdf_canvas_el = null;
        page_data.pdf_canvas = null;
    }

    _release_page_image(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const img = page_data?._img_el;
        if (!img || !img.hasAttribute('src')) return;

        img.onload = null;
        img.removeAttribute('src');
        // blob URL 保留在 dataset.src，页面再次可见时复用；移除 src 后浏览器可回收解码纹理。
    }

    // ====== Canvas 池（复用离屏 canvas，减少 GC 压力） ======

    _acquire_temp_canvas(width, height) {
        let canvas = this._canvas_pool.pop();
        if (!canvas) {
            canvas = document.createElement('canvas');
        }
        // 同尺寸不重赋：canvas.width/height 赋值会重新分配 backing store，
        // 与 _pdf_commit_render_result 的「同尺寸守卫」同一条口径。
        const w = Math.ceil(width), h = Math.ceil(height);
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        return canvas;
    }

    _release_temp_canvas(canvas) {
        if (!canvas) return;
        if (this._canvas_pool.length < this._canvas_pool_max) {
            this._canvas_pool.push(canvas);
        }
    }

    /** 取一块已按 (w,h) 分配好 backing store 的显示画布；复用时绝不重赋
     *  width/height——那会重新分配，正是要消掉的开销。池空才新建（唯一一次分配）。 */
    _acquire_display_canvas(w, h) {
        if (!(w > 0) || !(h > 0)) return null;
        for (let i = 0; i < this._display_canvas_pool.length; i++) {
            const c = this._display_canvas_pool[i];
            if (c.width === w && c.height === h) {
                this._display_canvas_pool.splice(i, 1);
                this._display_canvas_pool_bytes -= c.width * c.height * 4;
                c.__pooled = false;
                // 混合管线归还的画布带着 doc-reader-hybrid-bg / 透明背景。
                // 池是旧路径与新管线共用的，取用时无条件复原成老画布身份，
                // 否则 querySelector('.doc-reader-pdf-canvas') 找不到它，
                // 旧路径会再插一块白底画布盖住真正的内容。
                c.className = 'doc-reader-pdf-canvas';
                c.style.background = '';
                return c;
            }
        }
        const c = document.createElement('canvas');
        c.className = 'doc-reader-pdf-canvas';
        c.width = w;
        c.height = h;
        return c;
    }

    /** 归还显示画布（仅无有效内容时调用）。先摘出 DOM 再入池，避免同一节点
     *  挂在两个页面上；超字节/数量预算的画布直接丢弃交给 GC。 */
    _release_display_canvas(c) {
        if (!c || c.__pooled) return;
        // 默认 300×150 / 空画布没有可复用 backing store，入池只会用零字节
        // 占满数量上限、把真正有用的全尺寸画布挤出去
        if (!(c.width > 0) || !(c.height > 0)) return;
        if (c.__vp_default_canvas) return;
        if (c.parentNode) c.parentNode.removeChild(c);
        const bytes = c.width * c.height * 4;
        if (bytes > this._display_canvas_pool_max_bytes ||
            this._display_canvas_pool.length >= this._display_canvas_pool_max_count) return;
        c.__pooled = true;
        this._display_canvas_pool.push(c);
        this._display_canvas_pool_bytes += bytes;
        while (this._display_canvas_pool_bytes > this._display_canvas_pool_max_bytes &&
               this._display_canvas_pool.length) {
            const c0 = this._display_canvas_pool.shift();
            this._display_canvas_pool_bytes -= c0.width * c0.height * 4;
            c0.__pooled = false;
        }
    }

    _create_pdf_page_layers(page_data) {
        const page_el = page_data?.page_element;
        if (!page_el) return;

        if (!page_el.querySelector('.doc-reader-pdf-canvas')) {
            const canvas = document.createElement('canvas');
            canvas.className = 'doc-reader-pdf-canvas';
            // 默认 300×150 画布没有有效 backing store：首次渲染的预尺寸化会把它
            // 换掉并送进显示画布池。若它也入池，几页之后池就被这些废画布占满
            // （数量上限 4），真正全尺寸的画布反而无处可放。
            canvas.__vp_default_canvas = true;
            canvas.setAttribute('aria-label', `第 ${page_data.page_num} 页`);
            page_el.appendChild(canvas);
            page_data.pdf_canvas = canvas;
        } else {
            page_data.pdf_canvas = page_el.querySelector('.doc-reader-pdf-canvas');
        }

        // 文本层已移除，清理遗留 DOM 节点
        const existing = page_el.querySelector('.doc-reader-text-layer');
        if (existing) existing.remove();
        page_data.pdf_text_layer = null;
    }

    /**
     * 页面栅格化 DPR——按页面角色分级，算法本体全部来自 ResolutionController。
     *
     * 本方法只做一件事：把「活动页 / 半可见邻页 / 离屏预渲染页」这一页面语义
     * 翻译成控制器的 role 分级参数。此前的 base*scale→ceil→cap4 计算是本文件
     * 的第二份 DPR 实现，与瓦片层/覆盖层各自漂移，且完全不响应「动态分辨率」
     * 开关（_adaptive_dpr_enabled 恒为 true）——现已收归控制器。
     *
     * @param {number} scale - 当前缩放级别
     * @param {boolean} is_active_page - 是否活动页
     * @param {boolean} is_visible - 是否（至少部分）在视口内
     * @returns {number} 该页的目标 DPR
     */
    _calculate_adaptive_dpr(scale, is_active_page = true, is_visible = true) {
        const res = window.ResolutionController;
        const role = is_active_page ? 'active' : (is_visible ? 'neighbor' : 'offscreen');
        if (res && typeof res.calc_tile_dpr === 'function') {
            // memoryGuard：堆内存超阈值时页面栅格化降到 1x，
            // 瓦片层无此策略，故只在此路径显式开启，保持两侧既有行为
            return res.calc_tile_dpr(scale, { role, memoryGuard: true });
        }
        // 控制器缺失属于加载顺序被破坏。此处不复刻一套公式——第二份实现会与
        // 控制器的口径静默漂移，而「页面清晰度与瓦片层不一致」极难定位。
        // 退回 1x 是安全降级（更省显存），报错让问题当场可见。
        console.error('[DocumentReader] ResolutionController 未就绪，页面栅格化降级为 1x');
        return 1;
    }

    /**
     * 运动期是否应降低页面栅格化密度（滑动 / 连续翻页）。
     *
     * 依据（真机 trace，2026-10-02）：卡顿**不在主线程**——CrRendererMain 在
     * 11.3s 跨度内没有任何 >=50ms 的任务（单次最长 49.2ms），29 个卡顿帧
     * （>50ms）中 29 个主线程都几乎空闲；GPU 进程的 >50ms 任务 100% 落在
     * 卡顿帧窗口内，单条 GPUTask 最长 314ms。即：瓶颈是 GPU 侧纹理吞吐，
     * 而主线程编排（栅格化扇出、瓦片错峰、DOM 挂载）全都不是瓶颈。
     *
     * 纹理量就是唯一有效的杠杆。1920 窗口 fit-width 的 A4 单页位图：
     *   1.5x = 2832×4005 = 45MB（静止目标密度）
     *   0.75x = 1416×2003 = 11MB（运动期上限，降 4 倍）
     * 而 _wrapper_keep_distance=8 让约 17 个包裹常驻，纹理常驻量随之
     * 从 ~765MB 降到 ~190MB。
     *
     * 进入运动即刻降、停止后延 _DR_MOTION_DPR_HOLD_MS 再升：短窗进长窗出，
     * 避免滑动中 dy 短暂归零造成「降↔升」反复重栅格化。
     * 捏合缩放中不降密度——放大时降密度等于主动把画面做糊。
     */
    _pdf_motion_dpr_active() {
        if (this._dr_is_zooming) { this._dr_motion_dpr_until = 0; return false; }
        const now = performance.now();
        if (this._dr_renders_paused() || this._dr_flipping_rapidly()) {
            this._dr_motion_dpr_until = now + this._DR_MOTION_DPR_HOLD_MS;
            return true;
        }
        return now < this._dr_motion_dpr_until;
    }

    /** 运动期 DPR 上限（阶梯档值，故无需再量化；其余档位一律走向上取整保底）
     *  返回 0 / Infinity 表示「不设上限」，即完全关闭运动期降密度。 */
    _pdf_motion_dpr_cap() {
        if (!this._pdf_motion_dpr_active()) return Infinity;
        const v = Number(this._DR_MOTION_DPR_MAX);
        return (Number.isFinite(v) && v > 0) ? v : Infinity;
    }

    /**
     * 武装「运动期降密度 → 停止后升清」的补扫（勿删，否则页面永久停在低密度档）。
     *
     * 降密度在运动停止后还要维持 _DR_MOTION_DPR_HOLD_MS（长窗出，防抖动），
     * 而 _dr_on_render_resume 只在 170ms 后触发——**早于** hold 到期。此时补扫
     * 算出的 want.target_dpr 仍是低密度档，need_sharp=false，什么都不会升清。
     * 之后若用户不再有任何输入，就没有 transform 变化 → 没人再调
     * _check_page_visibility → 页面停在 0.75x 直到下次交互。
     * 故必须在 hold 到期后主动补扫一次。
     */
    _dr_arm_motion_upgrade() {
        if (this._dr_motion_upgrade_timer != null) clearTimeout(this._dr_motion_upgrade_timer);
        const remain = Math.max(0, this._dr_motion_dpr_until - performance.now());
        this._dr_motion_upgrade_timer = setTimeout(() => {
            this._dr_motion_upgrade_timer = null;
            if (!this.is_open) return;
            // 又开始动了：交给下一轮手势结束再补扫
            if (this._pdf_motion_dpr_active()) { this._dr_arm_motion_upgrade(); return; }
            this._check_page_visibility();
        }, remain + 20);
    }

    /** 计算某页当前期望的 PDF 渲染参数（渲染起点与完成后收敛检查共用，避免两处漂移）。
     *  target_dpr = 阶梯量化 → 位图宽度上限夹取 → 运动期上限夹取。
     *  三条通道都必须走，缺一条就会出现「收敛检查认为达标但实际超上限」的不一致。 */
    _pdf_desired_render_params(page_index, page_data, is_prerender, is_placeholder = false) {
        const css_w = Math.round(parseFloat(page_data.page_element.style.width)) || page_data.page_element.clientWidth || 800;
        const scale = this.dr_scale || 1;
        if (is_placeholder) {
            // 滑动占位：手势期新进入视口的未加载页立即按固定 0.5x 栅格化——
            // 成本极低且提交豁免手势期挂起，滚动中就能上屏（先有内容再谈清晰）；
            // 停稳后由恢复补扫的 need_sharp force 判定接管升清（0.5x < 目标必触发）
            return { css_w, target_dpr: 0.5 };
        }
        // 运动期上限：滑动/连点期间把「全量」压到 _DR_MOTION_DPR_MAX。
        // 占位（0.5x）比它低，不受此门影响；升清由恢复补扫的 need_sharp 驱动。
        const cap = this._pdf_motion_dpr_cap();
        // 位图宽上限随缩放增长（放大后才有清晰度余量，见 _pdf_raster_limit）。
        //
        // ⚠️ 余量只给**活动页**，不给邻页/预渲染页（2026-10-02，硬件前提：
        // 本机是 Intel UHD 核显 + 共享系统内存，无独立显存——纹理就在系统内存
        // 里，与渲染线程栅格化抢同一条内存总线）。
        // 原因：calc_tile_dpr 对邻页返回 role:'neighbor' → min(dpr,2)，放大态下
        // **窗口内每一页都会取到 dpr 2**。全页全量放大 = 常驻纹理 ×4：
        //   1920 窗口、±5 窗口约 11 页：1x 态 11×19.2MB=211MB
        //                                      2x 态 11×77MB =847MB
        // 共享内存下这是压垮性的。只给活动页则是：滚到哪页哪页才升到放大密度，
        // 邻页保持 1x，滚过去时再升——观感是渐进变清晰，而不是整屏一起暴涨。
        const is_active_page = (page_index === this.active_page_index);
        const raster_limit = _pdf_raster_limit(
            this._raster_max_dev_w, scale,
            is_active_page ? this._zoom_headroom : 1);
        // ⚠️ 运动期上限只作用于「从未渲染过、且不是预渲染」的页（2026-10-02
        // 用户实测「刚开始滑动时卡一下」，两档分辨率都复现）。另外两类页**必须
        // 排除**，否则降级省下的纹理远抵不过它带来的重分配：
        //
        // ① 已有内容的可见页：降级要一次新栅格化 + 一次画布 backing store
        //    重分配（1.25x→0.75x 即 31.5MB→11.3MB 的画布尺寸变更），而后者是
        //    本文件 _pdf_commit_render_result 注释记录的 ~200ms 帧饿头号成因。
        //    降级滞回守卫拦不住这一档（1.25 > 0.75×1.35=1.01）→ 直接触发。
        //    等于为省纹理，在滑动起手那一帧付了最大代价。
        //
        // ② 预渲染页：成果还没上屏，改小看着没事，但该页一进入视口
        //    need_sharp 立刻为真 → force 升清回全量。每页两次渲染 + 两次
        //    画布重分配，比不降级更糟。
        //
        // 真正需要「便宜」的场合已经由既有机制覆盖：滑动中新进入视口的页走
        // 0.5x 占位路径（is_placeholder，早于本函数返回，且提交豁免节流），
        // 停稳后由恢复补扫统一升清——这正是「运动期低清、停手后恢复」的正解，
        // 不需要第二套机制。
        //
        // ⚠️ 翻页目标页除外（2026-11-21）：原先连点期目标页按 0.75x 起步，
        // 停手 420ms 后 _dr_arm_motion_upgrade 再 force 升到全量 —— 实测每次
        // 连点翻页都是「两次栅格化 + 两次画布重分配 + 两次提交」，且第一下翻页
        // （_dr_note_flip 在 apply_scale 之后调用，此刻窗口尚未立起）走的却是
        // 全量，同一串连点里清晰度行为不一致。翻页是离散落点而非连续滑动，
        // 目标页按全量一次到位反而更省：省掉的那次升清重渲染正是最贵的部分。
        const clamp_motion = (d) => {
            if (page_index === this._dr_flip_target) return d;
            if (page_data.pdf_render_css_width > 0 || is_prerender) return d;
            return d > cap ? cap : d;
        };
        if (is_prerender) {
            // 预渲染分级：翻页窗口 ±10 内的页一律按全量 DPR 栅格化 ——
            // 翻页时目标页已经就绪、直接上屏，不用再等一次高清重渲染；
            // 只有窗口外的页才降 1x 省资源。
            const dist = Math.abs(page_index - (this.active_page_index || 0));
            if (dist > NAV_PRERENDER_DISTANCE) return { css_w, target_dpr: 1 };
            return {
                css_w,
                target_dpr: _pdf_cap_render_dpr(
                    css_w,
                    _pdf_quantize_render_dpr(this._calculate_adaptive_dpr(scale, false, true)),
                    raster_limit)
            };
        }
        return {
            css_w,
            target_dpr: clamp_motion(_pdf_cap_render_dpr(
                css_w,
                _pdf_quantize_render_dpr(
                    this._calculate_adaptive_dpr(
                        scale,
                        page_index === this.active_page_index,
                        !!page_data.is_visible
                    )
                ),
                raster_limit))
        };
    }

    async _render_pdf_page_direct(page_index, force = false, is_prerender = false, is_placeholder = false) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.render_mode !== 'pdfjs') return;

        // 实验性分层混合渲染：唯一总入口。新管线自行判定 text / mixed / raster；
        // 返回 true 时本页已上屏，下面整段旧栅格路径一行都不执行。
        // 关闭开关或手势期时 false，旧路径行为与未引入该功能时完全一致。
        if (await this._hybrid?.render(page_index, page_data, {
            is_prerender, is_placeholder,
        })) return;

        // 手势期暂停渲染启动：缩放全程 + 平移/惯性静默窗口（120ms）内，
        // 新渲染与升清接管一律挂起，把手势帧完整让给 transform 合成。
        // 恢复零遗漏：_check_page_visibility 每次都对可见页重触发
        // _on_page_visible，静默后由 _dr_on_render_resume / 缩放结束批量刷新
        // 统一补扫；失败重试、收敛跟进等 force 路径同样挂起（各自有补扫通道）。
        // 首屏渲染豁免：打开后的首帧内容不因用户立刻拖动而延迟。
        // 预渲染不暂停：低 DPR 后台栅格化是防白屏机制（紧急预渲染泵依赖它）。
        // 低清占位不暂停：滑动到未加载页时白屏整段手势期不可接受，
        // 0.5x 占位渲染由 _on_page_visible 显式发起（触发点自控频次）。
        if (!is_prerender && !is_placeholder &&
            !(this._pending_first_render && page_index === this.active_page_index) &&
            this._dr_renders_paused()) {
            return;
        }

        if (page_data.pdf_render_promise && !force) return page_data.pdf_render_promise;

        // 该页渲染已完成但结果提交仍挂起（手势期）：位图待回贴、守卫值即将写入，
        // 不必（也不应）对相同参数重复栅格化。以挂起表为准：布尔标志在页面
        // 隐藏/卸载后可能残留，单看它会挡住回视后的渲染（偶发白屏）。
        if (!force && this._dr_has_pending_commit(page_index)) return;

        const folder = this._get_active_folder();
        if (!folder?.pdfDoc || !page_data.page_element) return;

        this._create_pdf_page_layers(page_data);

        const { css_w, target_dpr } = this._pdf_desired_render_params(page_index, page_data, is_prerender, is_placeholder);
        if (!force &&
            page_data.pdf_render_css_width === css_w &&
            page_data.pdf_render_dpr === target_dpr &&
            page_data.pdf_canvas?.width > 0) {
            return;
        }

        // 降档滞回：缩小时若现有渲染仅高出目标一档以内（最多多花约 1.7 倍像素），
        // 保留现有位图不降档——阶梯边界附近来回缩放时，若每次跨界都重渲染，
        // 「放大↔缩小」振荡会让全部可见页反复栅格化。清晰度无损（现有渲染
        // 密度高于目标），只多占显存；跨页虚拟化卸载与位图缓存预算最终回收。
        // 放大方向不设滞回：模糊可感知，升清永远执行。
        if (!force && !is_prerender &&
            page_data.pdf_render_css_width === css_w &&
            page_data.pdf_render_dpr > target_dpr &&
            page_data.pdf_render_dpr <= target_dpr * 1.35 &&
            page_data.pdf_canvas?.width > 0) {
            return;
        }

        // 显示画布预尺寸化（2026-11-21）：新页/回翻页的画布若无有效内容，换入
        // 一块**已按目标位图尺寸分配好 backing store** 的画布（来自虚拟化归还
        // 的池，池空才新建）。提交期同尺寸守卫命中 → 零重分配。真机单次重分配
        // 引起 ~200ms rAF 帧饿，是翻页卡顿的物理元凶（见提交处注释）。
        // 不在有内容时换：那会让页面在异步渲染期间空白，原子换帧只能在提交期。
        // 放在位图缓存快速路径之前：精确命中/旧位图回贴看到的已是目标尺寸。
        if (!page_data.pdf_render_css_width) {
            const pw = page_data.page_width || 595;
            const ph = page_data.page_height || 842;
            const expect_w = Math.ceil(css_w * target_dpr);
            const expect_h = Math.ceil(ph * css_w * target_dpr / pw);
            const old = page_data.pdf_canvas;
            if (expect_w > 0 && expect_h > 0 &&
                (!old || old.width !== expect_w || old.height !== expect_h)) {
                const fresh = this._acquire_display_canvas(expect_w, expect_h);
                if (fresh) {
                    fresh.style.width = '100%';
                    fresh.style.height = '100%';
                    if (old && old.parentNode) old.parentNode.replaceChild(fresh, old);
                    else if (page_data.page_element) page_data.page_element.prepend(fresh);
                    page_data.pdf_canvas = fresh;
                    this._release_display_canvas(old);
                }
            }
        }

        // 位图缓存快速路径：该页曾以相同参数渲染、后被虚拟化卸载（守卫已清零，
        // 画布可能是 width=0 的旧元素或新建的默认 300px 元素）
        // → 直接回贴缓存位图，零重栅格化。卸载-重访循环不再触发重渲染。
        if (page_data.pdf_canvas && !page_data.pdf_render_css_width) {
            const cached = this._bitmap_cache_get(page_index, css_w, target_dpr);
            if (cached) {
                const my_seq0 = (page_data.pdf_render_seq = (page_data.pdf_render_seq || 0) + 1);
                // cacheable=false：位图本就在缓存中，commit 不得重复入缓存
                this._pdf_commit_render_result(
                    page_index, page_data, cached.bitmap,
                    cached.bitmap.width, cached.bitmap.height,
                    css_w, target_dpr, my_seq0, is_prerender || is_placeholder, false, is_placeholder);
                return;
            }
            // 防白屏：同宽度、较低 DPR 的旧位图先回贴占位，
            // 高清渲染在途期间该页立即有内容（翻页升清无空白窗口）
            const stale = this._bitmap_cache_peek(page_index, css_w);
            if (stale) {
                const c0 = page_data.pdf_canvas;
                // 绝不把刚按目标 DPR 预分配好的画布缩小去迁就旧位图：随后到来的
                // 全量提交还要把它放大回来，一次回翻就是两次 backing store 重分配。
                // 旧位图本就是低清占位，按现有画布尺寸拉伸绘制即可（视觉等价，
                // 零重分配）。只有画布确实无 backing store 时才按位图尺寸分配。
                if (!(c0.width > 0) || !(c0.height > 0)) {
                    c0.width = stale.bitmap.width;
                    c0.height = stale.bitmap.height;
                }
                const ctx0 = c0.getContext('2d', { alpha: false });
                ctx0.setTransform(1, 0, 0, 1, 0, 0);
                ctx0.fillStyle = '#fff';
                ctx0.fillRect(0, 0, c0.width, c0.height);
                ctx0.drawImage(stale.bitmap, 0, 0, c0.width, c0.height);
                c0.style.width = Math.ceil(css_w) + 'px';
                c0.style.height = Math.ceil(css_w / this._get_page_aspect(page_data)) + 'px';
                // 占位请求到此为止：缓存位图密度必然 >= 0.5x 占位目标，
                // 再跑一次 0.5x 渲染纯属浪费，还会把刚回贴的高清位图反向降级
                if (is_placeholder) return;
            }
        }

        // 渲染序列号：异步渲染期间若又启动了更新的渲染（连续缩放/可见化接管），
        // 旧结果在完成后必须丢弃——否则低分辨率的旧任务会反向覆盖新画面，
        // 或把守卫值改写成过期参数（表现为动态分辨率时好时坏、无法稳定复现）
        const my_seq = (page_data.pdf_render_seq = (page_data.pdf_render_seq || 0) + 1);

        // 在途渲染参数快照：调用方（_on_page_visible 升清判定）据此区分
        // "正在渲染的已是目标清晰度"与"在途的是低清预渲染需 force 接管"，
        // 避免对已达标渲染重复 force 造成取消-重启抖动
        const my_inflight = { css_w, dpr: target_dpr };
        page_data.pdf_render_inflight = my_inflight;
        // 真实渲染（非占位）已启动：手势占位使命完成，恢复触发资格
        if (!is_placeholder && !is_prerender) page_data._dr_placeholder_done = false;

        // 记录被本次调用覆盖前的旧渲染 promise：force 路径下会 cancel 旧渲染任务，
        // 旧任务以 RenderingCancelledException reject。本调用自身用本地 const 引用其 promise，
        // 避免后续 force 调用改写 page_data.pdf_render_promise 后，原调用误 await 到新 promise、
        // 导致旧 promise 的取消异常无人捕获 → Uncaught (in promise)
        const prev_render_promise = page_data.pdf_render_promise;

        const render_promise = (async () => {
            // 并发节流：非首屏且已在途渲染达上限 → 让出主线程到下一帧再启动，
            // 摊平首屏/滚动时多页同现的渲染峰值（避免 getPage+drawImage 在主线程堆叠卡顿）。
            // 可见性驱动的真实渲染比预渲染多占一个槽位：翻页时下一页的升清渲染
            // 不会被后台预渲染队列挤占饿死（否则要等滚动停止才轮得到，表现为
            // "翻到两页中间时下一页持续模糊"）
            const _is_first = this._pending_first_render && page_index === this.active_page_index;
            const render_cap = is_prerender ? this._RENDER_MAX : this._RENDER_MAX + 1;
            if (!_is_first && this._render_in_flight >= render_cap) {
                await new Promise(r => requestAnimationFrame(r));
                if (!this.is_open) return;
                const pd_chk = this.page_manager.pages_list[page_index];
                if (!pd_chk || pd_chk.render_mode !== 'pdfjs' || !pd_chk.page_element) {
                    // 等待期间页面被卸载：本次渲染作废。必须清空 2477 行已写入的
                    // pdf_render_promise，否则下次重建后 2458 行守卫会直接返回这个
                    // resolved 的空 promise，页面永久不渲染（远页空白的根因）。
                    page_data.pdf_render_promise = null;
                    return;
                }
            }
            this._render_in_flight++;
            try {
            if (force && page_data.pdf_render_task) {
                // 先取出与本 task 同源的 promise，再 cancel：取消会同步 reject 它。
                // 两处兜底都要挂 —— task promise 是直接被 reject 的那个，外层
                // render_promise 是旧调用方 await 的那个。只兜其中一个仍可能漏。
                const cancelled_task_promise = page_data.pdf_render_task_promise;
                page_data.pdf_render_task.cancel?.();
                page_data.pdf_render_task = null;
                page_data.pdf_render_task_promise = null;
                try { cancelled_task_promise?.catch(() => {}); } catch (_) {}
                try { prev_render_promise?.catch(() => {}); } catch (_) {}
            }
            // force 取消：渲染线程在途请求一并停掉（旧结果同样会被 seq 丢弃，
            // 提前取消是为了释放 worker 渲染槽位给新请求）
            if (force && page_data._dr_render_worker_active) {
                this._render_host?.cancel_render(page_data.page_num);
                page_data._dr_render_worker_active = false;
            }

            // ====== 渲染线程路径：栅格化完全离开主线程 ======
            // 任何失败（未创建成功/打开失败/渲染出错）都落回下方主线程 pdf.js 路径，
            // 渲染线程是纯加速层，不承担正确性。
            //
            // 系统字体补全（2026-12 改造）：worker 里已能用 document shim + FontFace
            // 正确渲染未嵌入字体的特殊字符（见 render-worker.js 的 _fontDocumentShim）。
            // 开关经 pdfDoc._vpUseSystemFonts 随 open 消息传给 worker，因此**不再**
            // 因开启补全就把每页渲染赶回主线程（那正是"加载后点击/批注卡"的真凶）。
            {
                const worker_host = (this._render_host && this._render_host.available)
                    ? this._render_host
                    : await this._ensure_render_host();
                if (!worker_host) this._note_render_fallback('host-unavailable');
                let worker_done = false;
                if (worker_host && page_data.pdf_render_seq === my_seq) {
                    const opened = await worker_host.ensure_document(folder.pdfDoc);
                    if (!opened) this._note_render_fallback('document-open-failed');
                    if (opened && page_data.pdf_render_seq === my_seq) {
                        page_data._dr_render_worker_active = true;
                        try {
                            const res = await worker_host.render(
                                // 占位按可见页优先级派发（unshift 队首 + 不可被预渲染抢占）：
                                // 它服务的是用户正看着的页面，不能排在预渲染后面
                                page_data.page_num, css_w, target_dpr, is_prerender && !is_placeholder,
                                this._page_rotation);
                            page_data._dr_render_worker_active = false;
                            // 渲染期间又被更新的渲染接管 → 丢弃结果（含位图）
                            if (page_data.pdf_render_seq !== my_seq) {
                                try { res.bitmap.close(); } catch (_) {}
                                return;
                            }
                            // 真实页面尺寸对齐（与主线程路径 base_viewport 赋值等价）
                            if (res.pageW && (page_data.page_width !== res.pageW ||
                                              page_data.page_height !== res.pageH)) {
                                page_data.page_width = res.pageW;
                                page_data.page_height = res.pageH;
                                this._refresh_page_aspect(page_data);
                            }
                            const committed = this._pdf_commit_render_result(
                                page_index, page_data, res.bitmap, res.width, res.height,
                                // 占位复用预渲染的提交豁免：手势期 ImageBitmap 立即换帧上屏
                                css_w, target_dpr, my_seq, is_prerender || is_placeholder, true, is_placeholder);
                            if (!committed) {
                                // 位图未入缓存（过期/不可见）：必须显式释放
                                try { res.bitmap.close(); } catch (_) {}
                            }
                            worker_done = true;
                        } catch (err) {
                            page_data._dr_render_worker_active = false;
                            if (err?.name === 'RenderingCancelledException') {
                                throw err; // 取消属预期路径，交给上层统一吞掉
                            }
                            this._note_render_fallback('render-error', err);
                        }
                    }
                }
                if (worker_done) {
                    page_data._vp_render_path = 'worker';
                    return;
                }
                // else：走下方主线程路径（worker 失败时才回退）
            }

            page_data._vp_render_path = 'main';

            let pdf_page = this._pdf_page_cache.get(page_index);
            if (!pdf_page) {
                pdf_page = await folder.pdfDoc.getPage(page_data.page_num);
                this._pdf_page_cache.set(page_index, pdf_page);
                this._pdf_page_cache_evict();
            } else {
                // 真 LRU touch：Map 迭代序 = 插入序，命中不重插会退化为 FIFO 驱逐
                this._pdf_page_cache.delete(page_index);
                this._pdf_page_cache.set(page_index, pdf_page);
            }
            try {
                // 有效旋转 = 页面自己的 /Rotate + 用户旋转。**不能**直接传
                // this._page_rotation（默认 0）——那会把 PDF 声明的 /Rotate 覆盖掉，
                // 于是 /Rotate 180 的页整页倒过来，而同文档 /Rotate 0 的页正常，
                // 表现为"部分页面会倒"（真机：194 页语料 155 页 /Rotate 180）。
                // 与渲染线程路径必须同口径，见 _page_view_rot。
                const rot = this._page_view_rot(pdf_page);
                const base_viewport = pdf_page.getViewport({ scale: 1, rotation: rot });
                const css_scale = css_w / base_viewport.width;
                const css_viewport = pdf_page.getViewport({ scale: css_scale, rotation: rot });

                // 渲染 DPR 已由 _pdf_desired_render_params 分级决定
                // （活动页/相邻预渲染页全量、远页 1x），此处不再按 is_prerender 一刀切
                const render_dpr = target_dpr;
                const render_viewport = pdf_page.getViewport({ scale: css_scale * render_dpr, rotation: rot });

                page_data.page_width = base_viewport.width;
                page_data.page_height = base_viewport.height;
                this._refresh_page_aspect(page_data);

                const canvas = page_data.pdf_canvas;
                if (!canvas) return;

                const render_w = Math.ceil(render_viewport.width);
                const render_h = Math.ceil(render_viewport.height);

                // 离屏预渲染：先渲染到临时 canvas，保留显示 canvas 旧内容避免白屏
                const tempCanvas = this._acquire_temp_canvas(render_w, render_h);
                try {
                    const tempCtx = tempCanvas.getContext('2d', { alpha: false });
                    tempCtx.setTransform(1, 0, 0, 1, 0, 0);
                    tempCtx.fillStyle = '#fff';
                    tempCtx.fillRect(0, 0, render_w, render_h);

                    const render_task = pdf_page.render({
                        canvasContext: tempCtx,
                        viewport: render_viewport,
                        annotationMode: 0
                    });
                    // force 重渲染/页面卸载会在 await 之前 cancel 本任务，其 promise
                    // 会以 RenderingCancelledException reject。先挂 noop catch 兜住
                    // 「Uncaught (in promise)」；下方 await 仍能正常收到取消异常。
                    //
                    // 必须把「被 cancel 的对象」与「兜底 catch 的 promise」绑成同一对：
                    // task 引用会被后续 force 调用覆盖，若取消方从 page_data 上取到的
                    // promise 与本任务 promise 不同源，noop catch 就落空。这里把本次
                    // 任务的 promise 单独记在页上，取消方一律按它兜底（见 4092 / 5141）。
                    const task_promise = render_task.promise;
                    task_promise.catch(() => {});
                    page_data.pdf_render_task = render_task;
                    page_data.pdf_render_task_promise = task_promise;
                    await task_promise;
                    page_data.pdf_render_task = null;
                    page_data.pdf_render_task_promise = null;

                    // 结果收尾统一走 _pdf_commit_render_result（与渲染线程路径共用）：
                    // 过期丢弃 → 原子换帧 → 守卫参数写入 → 位图缓存 → 页盒校验 →
                    // 首屏收尾 → 收敛检查
                    const committed = this._pdf_commit_render_result(
                        page_index, page_data, tempCanvas, render_w, render_h,
                        css_w, target_dpr, my_seq, is_prerender || is_placeholder, false, is_placeholder);
                    if (!committed) return;
                } finally {
                    // 确保 tempCanvas 始终归还池中，避免泄露
                    this._release_temp_canvas(tempCanvas);
                }
            } finally {
                // 缓存页不 cleanup，保持内部数据热就绪；移除缓存时才释放
            }
            } finally {
                this._render_in_flight--;
            }
        })();
        // 统一兜底：外层渲染 promise 可能与页上的 task 引用错位（force 并发改写），
        // 或调用方因 seq 过期提前放弃 await。此处 noop catch 只标记 rejection
        // 已处理，不会吞掉下方 await 收到的异常（取消仍走正常清理路径）。
        render_promise.catch(() => {});
        page_data.pdf_render_promise = render_promise;

        try {
            // 必须 await 本地 render_promise 而非 page_data.pdf_render_promise：
            // 后者可能在并发 force 调用中被改写，届时本调用会误 await 到新 promise、
            // 导致自身 render_promise 的渲染取消异常（RenderingCancelledException）无人捕获
            return await render_promise;
        } catch (error) {
            if (error?.name !== 'RenderingCancelledException') {
                console.error(`直接渲染 PDF 页面 ${page_index + 1} 失败:`, error);
                // 高负载/worker 异常时渲染可能瞬态失败；不恢复会让已清空的画布永远白屏
                this._handle_render_failure(page_index);
            }
        } finally {
            // 仅当仍指向本调用创建的 promise 时才清空，避免覆盖并发 force 调用写入的新 promise
            if (page_data.pdf_render_promise === render_promise) {
            page_data.pdf_render_promise = null;
        }
            // 在途参数快照同理按引用清理：本调用被 force 接管后，快照已归属新调用
            if (page_data.pdf_render_inflight === my_inflight) {
                page_data.pdf_render_inflight = null;
            }
    }
    }

    /**
     * 渲染结果统一收尾（主线程路径 / 渲染线程路径共用，避免两处漂移）：
     * 过期丢弃 → 原子换帧 → 守卫参数写入 → 位图缓存 → 页盒校验 → 首屏收尾 → 收敛检查。
     * @param {Canvas|ImageBitmap} source - 已完成的渲染结果（tempCanvas 或 worker 位图）
     * @param {boolean} cacheable - 是否把该结果存入位图缓存（worker 位图 true；
     *                              主线程 tempCanvas/已在缓存中的位图 false）
     * @returns {boolean} 是否已提交。false = 结果过期（seq 前移）或页面已不可见，
     *                    调用方必须释放位图等资源，不得写守卫参数
     */
    _pdf_commit_render_result(page_index, page_data, source, src_w, src_h,
                              css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder = false) {
        // 过期结果丢弃：渲染期间又启动了更新的渲染（seq 已前移）。
        // 不换画布、不写守卫，避免旧任务反向覆盖新画面/污染守卫参数
        if (page_data.pdf_render_seq !== my_seq) return false;

        // 页面已不在视口 → 跳过 swap，保留旧内容（后续 virtualization 会清理）
        if (!page_data.is_visible && !is_prerender) return false;

        // 手势期挂起提交：canvas 重分配 + 大位图 drawImage 落在手势帧内是
        // 平移/缩放掉帧的直接来源之一。仅挂起可安全持有的 ImageBitmap 结果
        // （渲染线程路径 / 位图缓存回贴路径）；主线程 tempCanvas 路径不可持有
        // （池化回收），且其渲染启动已被门控，到达提交的量极少。
        // 预渲染提交同样挂起（快滑实测 ~2.3 次换帧/手势帧，全幅位图 realloc+
        // drawImage 是可感阻塞的剩余大头）：停稳后 _dr_flush_deferred_commits
        // 以 6ms/帧回贴；溢出/过期的位图收入位图缓存，成果不白做。
        // 0.5x 占位豁免：它服务的是用户正在看的页（防白屏），位图小
        // （0.5x ≈ 0.25 面积），换帧 1~3ms 必须立即上屏。
        // 仅挂起 cacheable 位图（渲染线程产出、提交路径独占所有权）：
        // cacheable=false 的位图归位图缓存所有（缓存命中回贴路径），
        // 随时可能被 LRU 驱逐 close——挂起它会在回贴时拿到已分离位图。
        // 返回 true = 本次调用已接管位图生命周期（调用方不得 close）。
        if (!is_placeholder && cacheable && this._dr_renders_paused() &&
            typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
            page_data._dr_commit_pending = true;
            this._dr_defer_commit({ page_index, page_data, source, src_w, src_h,
                css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder });
            return true;
        }

        // 全局提交节流（2026-09-25 真机数据驱动，勿删）：非手势期的全幅提交
        // 洪峰同样打爆合成器上传管线——真机实测每条「重分配+全幅 drawImage」
        // commit（8~20MB 纹理）前后跟随 300~600ms rAF 帧饿（rAF空洞计数随
        // commit 同步增长；主线程全程空闲：无脚本/无任务/无 GC，瓶颈在
        // 合成器/GPU 进程纹理上传排队）。政策：非占位全幅提交之间强制
        // ≥48ms（≈3 帧）间距；占位豁免（防白屏，1MB 级）；回贴路径经
        // _dr_flushing_commits 豁免本门（节奏由 flush 循环自身控制，防自递归）。
        // 挂起复用手势期机制：同页新结果取代旧结果、溢出入位图缓存、
        // seq 失效自动丢弃，位图生命周期语义不变。
        //
        // ⚠️ 可见活动页的真实渲染直通（2026-11-21）：48ms 门本是为了削全幅提交
        // 洪峰，但它不区分「用户正在看的页」与「背景预渲染页」——连点翻页时
        // 邻页预渲染结果常先于目标页完成并占走提交槽，目标页位图被挂起，
        // 要等回贴队列按 48ms 间距逐帧回贴才上屏（实测 8 次翻页 17 次提交中
        // 7 次被延迟）。给活动页真实渲染开直通：它仍会写 _dr_last_full_commit_at
        // 占住全局节奏，后续预渲染照常被节流；变的只是谁先上屏，提交总速率不变。
        // 手势期挂起（上一段）优先级更高，此处不改。
        const is_active_real = !is_prerender && !is_placeholder &&
            page_data.is_visible && page_index === this.active_page_index;
        if (!is_placeholder && cacheable && !this._dr_flushing_commits &&
            typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
            const now_ms = performance.now();
            if (!is_active_real && now_ms - (this._dr_last_full_commit_at || 0) < 48) {
                page_data._dr_commit_pending = true;
                this._dr_defer_commit({ page_index, page_data, source, src_w, src_h,
                    css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder });
                return true;
            }
            this._dr_last_full_commit_at = now_ms;
        }

        const canvas = page_data.pdf_canvas;
        if (!canvas) return false;

        // 原子交换到显示 canvas（resize + drawImage 在同一帧完成）。
        // 同尺寸不重赋 width/height：canvas 尺寸赋值会重置并重新分配 backing
        // store（GPU 纹理），是快滑期间同参数重复提交时最大的单点开销；
        // 跳过赋值保留旧像素，下方 drawImage 为不透明全幅覆盖，像素级等价
        //
        // ⚠️ 占位零重分配（2026-09-25 真机数据，勿回退）：真机实测 1.1MB 占位
        // commit 与 19.8MB 全幅 commit 引起的帧饿同为 ~200ms——与上传体积无关，
        // 元凶是 canvas width/height 重分配本身（合成器层纹理重建）。
        // 占位本就是模糊上采样：直接把占位位图按画布现有尺寸 drawImage 拉伸
        // 覆盖，视觉与「小画布 CSS 放大」等价（同为双线性），管线零重分配。
        // pdf_render_dpr 仍记录 target_dpr（0.5）——它是内容质量语义（升清
        // 判定用），画布物理尺寸不参与任何判定。画布无尺寸（新页首挂）才分配。
        const _ph_stretch = is_placeholder && canvas.width > 0 && canvas.height > 0;
        if (!_ph_stretch && (canvas.width !== src_w || canvas.height !== src_h)) {
            canvas.width = src_w;
            canvas.height = src_h;
        }
        const ctx = canvas.getContext('2d', { alpha: false });
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (_ph_stretch) {
            ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
        } else {
            ctx.drawImage(source, 0, 0);
        }
        canvas.style.width = Math.ceil(css_w) + 'px';
        // css 高 = css_w / 宽高比（与 css_viewport.height 同值，见 _get_page_aspect）
        canvas.style.height = Math.ceil(css_w / this._get_page_aspect(page_data)) + 'px';

        page_data.pdf_render_css_width = css_w;
        page_data.pdf_render_dpr = target_dpr;
        // 渲染成功：清零重试与连败计数
        page_data._render_retry_count = 0;
        this._note_render_success();

        if (cacheable && src_w > 0) {
            this._bitmap_cache_put(page_index, source, css_w, target_dpr, src_w, src_h, is_placeholder);
        }

        // 真实页面宽高已确定（渲染前赋值），按真实宽高比校页盒：
        // 导入期除首页外全部按首页尺寸估算（folder._pages_estimated），
        // 而后台回填只处理当时已挂载的页——渲染时才发现真实比例的页，
        // 页盒仍是估算比例，画布 CSS 却是真实比例，表现为页面下方
        // 留白/内容越出页盒（窗口 resize 后用估算比例重算盒高会固化错位）。
        // 走 _resize_page_layout 完成对齐：含批注纵向补偿、tile 重建与
        // 布局重算；宽高比一致时差值 <=1px，直接跳过（幂等空操作）
        if (!this._open_prerender_locked && this.is_open
            && this.page_manager?.pages_list?.[page_index] === page_data
            && page_data.page_element) {
            const box_w = parseFloat(page_data.page_element.style.width) || 0;
            const box_h = parseFloat(page_data.page_element.style.height) || 0;
            const want_h = box_w > 0 ? Math.round(box_w / this._get_page_aspect(page_data)) : 0;
            if (want_h > 0 && box_h > 0 && Math.abs(box_h - want_h) > 1) {
                this._resize_page_layout(page_index, this._get_page_base_width());
            }
        }

        // 首屏 DOM 加载完成：当前活动页真正渲染到显示 canvas 后，
        // 隐藏阅读器内加载层（满足"等待 DOM 加载成功才算加载完成"）
        if (this._pending_first_render && page_index === this.active_page_index) {
            if (this._vp_first_render_path == null) {
                this._vp_first_render_path = page_data._vp_render_path || 'main';
            }
            this._pending_first_render = false;
            this._hide_reader_loading();
            // 首屏到位：开始展示「全文加载」进度（RS 侧推送进度，见
            // _start_full_load_progress）。此刻 pdf.js 正在把剩余 chunk 拉完。
            const folder = this._active_folder;
            if (folder?.reloadPath) this._start_full_load_progress(folder.reloadPath);
        }

        // 收敛检查：异步渲染期间缩放继续变化 → 参数已过期，
        // 安排一次跟进重渲染（参数一致时空转，连续缩放由 zooming 门控拦截）
        if (!is_prerender && !this._dr_is_zooming) {
            const want = this._pdf_desired_render_params(page_index, page_data, false);
            if (want.css_w !== css_w || want.target_dpr !== target_dpr) {
                requestAnimationFrame(() => {
                    if (!this.is_open || this._dr_is_zooming) return;
                    if (this.page_manager.pages_list[page_index] !== page_data) return;
                    if (page_data.render_mode !== 'pdfjs') return;
                    this._render_pdf_page_direct(page_index);
                });
            }
        }
        return true;
    }

    // ====== 手势期渲染暂停机制 ======
    // 目标：平移/缩放手势帧内不做任何重渲染启动与兆像素换帧，渲染让路给
    // transform 合成。三件事：
    //   1) _render_pdf_page_direct 入口按 _dr_renders_paused() 挂起新渲染；
    //   2) 渲染完成的结果提交（commit）在手势期挂起，静默后逐帧回贴；
    //   3) 渲染线程并发上限在手势期降到 1，限制后台栅格化的 CPU/GPU 争用。
    // 恢复通道：手势帧每次都会续期 120ms 静默期限并武装 _dr_on_render_resume
    // 定时器；触发时先逐帧回贴挂起提交，再补扫可见性——_check_page_visibility
    // 对每个可见页重触发 _on_page_visible（含升清 force 判定），被挂起的
    // 渲染全部恢复，无状态丢失。

    _dr_renders_paused() {
        return this._dr_is_zooming || performance.now() < this._render_pause_until;
    }

    /** 手势帧标记：平移/惯性/滚轮每帧调用，续期静默期限并确保恢复定时器在途 */
    _dr_mark_render_gesture() {
        // 用户介入即接管：翻页动画的 duration 必须在此清掉，否则手势帧写出的
        // transform 会被一个已失效的动画时长拖成橡皮糖。
        this._dr_flip_animate_cancel();
        this._render_pause_until = performance.now() + 120;
        // 挂载门控的连续移动窗口挂在这里：这是「正在连续滑动」的唯一权威信号。
        // 单独维护、各输入源分别打戳会踩坑 —— 程序化翻页（impulse）根本不经过
        // 本方法，用「最近输入时刻」判定就会把翻页误判成仍在滑动。
        // 120ms 与 100ms 各自独立：渲染暂停的时长不能被挂载门控改，反之亦然。
        this._dr_mount_block_until = performance.now() + MOUNT_IDLE_AFTER_MS;
        this._render_host?.set_throttled?.(true);
        if (this._render_resume_timer === null) {
            // 按真实暂停期限定时，而非固定 170ms 轮询：固定轮询与 120ms 期限
            // 相位无关，实测让恢复延迟 190–290ms（用户读作「滑完还要等一下」）。
            const wait = Math.max(16, (this._render_pause_until || 0) - performance.now() + 8);
            this._render_resume_timer = setTimeout(() => {
                this._render_resume_timer = null;
                this._dr_on_render_resume();
            }, wait);
        }
    }

    _dr_on_render_resume() {
        if (!this.is_open) return;
        if (this._dr_renders_paused()) {
            // 手势仍在继续（期限被后续手势帧续期）：顺延到真实期限，不再固定 170ms
            const wait = Math.max(16, (this._render_pause_until || 0) - performance.now() + 8);
            this._render_resume_timer = setTimeout(() => {
                this._render_resume_timer = null;
                this._dr_on_render_resume();
            }, wait);
            return;
        }
        this._render_host?.set_throttled?.(false);
        // 先回贴挂起提交（逐帧限量）
        this._dr_flush_deferred_commits();
        // 再启动瓦片错峰排空（同步置 draining 标志）——顺序关键：随后的补扫
        // 发现的新页会因 draining=true 入队而非同步初始化，全部走每帧一页
        this._dr_drain_tile_init_queue();
        // 最后补扫恢复被挂起的渲染启动 + 把新可见页送入瓦片错峰队列
        this._check_page_visibility();
        // 运动期降密度在 hold 到期后还要升清，而本回调早于它（见
        // _dr_arm_motion_upgrade）。必须在这里武装，否则静止后无人补扫，
        // 页面永久停留在低密度档。
        this._dr_arm_motion_upgrade();
        // 补扫之后再续批回收——用 rIC 让出：恢复帧已有挂起提交回贴+瓦片错峰
        // 两件事，回收批（单页最重 ~12ms）叠上去会突破帧预算。执行时重验
        // is_visible，已回可见页自动跳过。
        if (this._recycle_worklist.length > 0) {
            const drain_fn = () => this._drain_recycle_worklist();
            if (window.requestIdleCallback) {
                window.requestIdleCallback(drain_fn, { timeout: 1000 });
            } else {
                setTimeout(drain_fn, 0);
            }
        }
    }

    /** 手势期记录一页待补建的批注瓦片（去重；补建于恢复后错峰执行） */
    _dr_defer_tile_init(page_index) {
        // 无笔迹页零成本出队：直接标记 deferred 不入队（与 _init_page_tiles
        // 的空页判定同一条件）。快滑常连续穿过数十个无批注页，入队会让它们
        // 以 1页/帧 的排空速度挤占有批注页的初始化窗口。
        // 缓存未就绪时不做此判定：批注可能稍后经缓存恢复，仍入队由
        // _init_page_tiles 的真实判定兜底（那里 cache_ready=false 会原样返回）。
        const page_data = this.page_manager.pages_list[page_index];
        if (page_data && page_data.render_mode === 'pdfjs' && this._cache_ready &&
            page_data.stroke_history.length === 0) {
            page_data.is_tiles_initialized = true;
            page_data._tiles_deferred = true;
            return;
        }
        this._dr_tile_init_queue.add(page_index);
    }

    /**
     * 错峰排空延后的批注瓦片初始化：每帧最多一页（rebuild_all 无法抢占，
     * 按页分段是唯一的错峰手段）。手势再次开始时暂停排空，等下一轮恢复。
     * 已滚离视口的页跳过（滚回时 _on_page_visible 会重新入队或直接同步建）。
     */
    _dr_drain_tile_init_queue() {
        if (this._dr_tile_init_draining) return;
        if (this._dr_tile_init_queue.size === 0) return;
        this._dr_tile_init_draining = true;
        const step = () => {
            this._dr_tile_init_draining = false;
            if (!this.is_open) {
                this._dr_tile_init_queue.clear();
                return;
            }
            // 新手势开始：剩余页等下一轮恢复补扫再排空
            if (this._dr_renders_paused()) return;
            // 同帧连续出队零成本页：无笔迹（→标记 deferred）、不可见、已初始化
            // 的页直接跳过不占帧槽；只有真实初始化（布局对齐 + TileRenderer 创建
            // + 全量栅格化）才占用当帧（每帧一页）。否则快滑穿过大量无批注页后，
            // 排空会先花几十帧消化空页，真正有批注的页迟迟建不了瓦片。
            while (true) {
                let page_index = -1;
                for (const i of this._dr_tile_init_queue) { page_index = i; break; }
                if (page_index < 0) break;
                this._dr_tile_init_queue.delete(page_index);
                const pd = this.page_manager.pages_list[page_index];
                if (!pd || !pd.is_visible || pd.is_tiles_initialized
                    || pd.render_mode !== 'pdfjs') continue;
                if (this._cache_ready && pd.stroke_history.length === 0) {
                    pd.is_tiles_initialized = true;
                    pd._tiles_deferred = true;
                    continue;
                }
                this._resize_page_layout(page_index, this._get_page_base_width());
                this._init_page_tiles(page_index);
                this._update_overlay_size(page_index);
                break;
            }
            if (this._dr_tile_init_queue.size > 0) {
                this._dr_tile_init_draining = true;
                requestAnimationFrame(step);
            }
        };
        requestAnimationFrame(step);
    }

    /**
     * pending 守卫是否有真实挂起任务支撑。
     *
     * 只认布尔标志不够：_dr_commit_pending 可能在「任务已被丢弃但标志未清」
     * 的窗口里残留（隐藏/卸载、挂起表溢出、同页新任务取代、回贴循环异常）。
     * 此时页面回视，占位分支因标志跳过、真实渲染因 pending 守卫直接返回，
     * 新挂的空白画布整段手势期无人上屏 —— 即缩放/移动时的偶发白屏。
     * 以挂起表为唯一权威，标志只是它的投影，可自愈任何残留。
     */
    _dr_has_pending_commit(page_index) {
        return this._deferred_commits.has(page_index);
    }

    /** 丢弃一页的挂起提交（位图按归属收进缓存，不白做栅格化）。
     *  页面离开视口/被卸载时调用：回视后走缓存快速路径回贴，且不会被
     *  残留的 pending 守卫挡住渲染。 */
    _dr_cancel_page_deferred_commit(page_index) {
        const job = this._deferred_commits.get(page_index);
        if (!job) return false;
        this._deferred_commits.delete(page_index);
        this._dr_discard_commit_job(job);
        return true;
    }

    /** 挂起一个渲染结果提交。同页新结果取代旧结果（旧位图按归属释放） */
    _dr_defer_commit(job) {
        const prev = this._deferred_commits.get(job.page_index);
        if (prev) {
            this._dr_discard_commit_job(prev);
        }
        this._deferred_commits.set(job.page_index, job);
        // 上限保护：极端情况下（worker 批量完成）最多保留 8 页待回贴，
        // 溢出的按插入序丢弃（最旧的参数也最可能已过期）
        while (this._deferred_commits.size > 8) {
            const oldest = this._deferred_commits.keys().next().value;
            this._dr_discard_commit_job(this._deferred_commits.get(oldest));
            this._deferred_commits.delete(oldest);
        }
        // 非手势期挂起（=48ms 节流门路径）：必须自动调度回贴。停稳补扫触发的
        // 升清渲染完成时，resume 的 flush 早已跑过（快照不含这些新 job），flush
        // 循环的 rAF 续批也只覆盖自己的快照——不自动调度的话位图滞留本表，
        // 页面停在模糊占位直到下一次手势（实测「快滑后模糊要点一下才刷新」根因）。
        // 手势期挂起不调度：手势帧内回贴正是手势门要避免的事，且 flush 内提交
        // 会撞手势门重新挂起白耗帧；交给 _dr_on_render_resume 统一回贴。
        if (!this._dr_renders_paused()) this._dr_schedule_deferred_flush();
    }

    /** rAF 幂等调度一次挂起提交回贴。flush 内提交经 bypass 旗标直通节流门，
     * 不会再走挂起路径，无自递归；若 flush 运行中新手势开始，提交撞手势门
     * 重新挂起且不重调度（paused 分支），等待 resume 兜底。 */
    _dr_schedule_deferred_flush() {
        if (this._dr_flush_scheduled) return;
        this._dr_flush_scheduled = true;
        requestAnimationFrame(() => {
            this._dr_flush_scheduled = false;
            this._dr_flush_deferred_commits();
        });
    }

    /**
     * 释放一个不再提交的挂起任务持有的位图（仅 cacheable=true 归调用方语义）。
     * cacheable 的位图（渲染线程产出）收入位图缓存而非丢弃：提交被更新的
     * 渲染取代或超出挂起上限时，位图内容仍然有效（同一页的合法渲染成果），
     * 入缓存后滚回/升清判定可直接复用，避免预渲染白做。
     */
    _dr_discard_commit_job(job) {
        job.page_data._dr_commit_pending = false;
        if (job.cacheable && job.src_w > 0 && job.src_h > 0 &&
            typeof ImageBitmap !== 'undefined' && job.source instanceof ImageBitmap) {
            this._bitmap_cache_put(job.page_index, job.source, job.css_w, job.target_dpr,
                job.src_w, job.src_h, job.is_placeholder === true);
        } else {
            try { job.source.close?.(); } catch (_) {}
        }
    }

    /**
     * 回贴全部挂起提交。逐帧限量（每帧时间预算 6ms）：多页大位图换帧
     * 堆叠在同一帧正是掉帧来源，静默后的恢复刷新也要保持顺滑。
     * 另按全局提交间距节流（_dr_commit_throttle_ms）：卡的不是 JS 时间
     * （commit 本身 1~3ms），是合成器纹理上传——只看 JS 预算会让一帧内
     * 连贴多条全幅位图重新制造上传洪峰。占位不受限。
     */
    static get _DR_COMMIT_THROTTLE_MS() { return 48; }

    _dr_flush_deferred_commits() {
        if (this._deferred_commits.size === 0) return;
        const jobs = [...this._deferred_commits.values()];
        this._deferred_commits.clear();
        let i = 0;
        const step = () => {
            const budget_end = performance.now() + 6;
            while (i < jobs.length && performance.now() < budget_end) {
                const job = jobs[i];
                // 全幅提交间距节流：未到间距就整批让出本帧（下帧继续）。
                // 占位立即贴：防白屏优先，位图小（0.25 面积）上传可忽略。
                if (!job.is_placeholder &&
                    performance.now() - (this._dr_last_full_commit_at || 0)
                        < DocumentReaderManager._DR_COMMIT_THROTTLE_MS) {
                    break;
                }
                i++;
                job.page_data._dr_commit_pending = false;
                if (job.page_data.pdf_render_seq !== job.my_seq) {
                    // 已被更新的渲染接管：位图按归属释放，不得回贴
                    this._dr_discard_commit_job(job);
                    continue;
                }
                if (!job.is_placeholder) {
                    this._dr_last_full_commit_at = performance.now();
                }
                // bypass 旗标：flush 内的提交不再进全局门（防自递归挂起）
                this._dr_flushing_commits = true;
                let committed;
                try {
                    committed = this._pdf_commit_render_result(
                        job.page_index, job.page_data, job.source, job.src_w, job.src_h,
                        job.css_w, job.target_dpr, job.my_seq, job.is_prerender, job.cacheable,
                        job.is_placeholder === true);
                } finally {
                    this._dr_flushing_commits = false;
                }
                if (!committed) this._dr_discard_commit_job(job);
            }
            if (i < jobs.length) requestAnimationFrame(step);
        };
        step();
    }

    // ====== 渲染线程宿主（栅格化卸载到独立线程） ======

    /**
     * 传给 pdf.js 的有效旋转角 = 页面自己的 /Rotate + 用户旋转。
     *
     * 这是「部分页面会倒」的根因。pdf.js 的 viewport 参数里 rotation 有默认值
     * this.rotate —— **不传这个键时用页面自己的 /Rotate，显式传值就把它整个覆盖掉**。
     * 我们原来每一处都写 `rotation: this._page_rotation`（默认 0），于是 PDF 里声明
     * `/Rotate 180` 的页面被按 0 渲染，整页倒过来；同文档里 `/Rotate 0` 的页面
     * 正常——正好就是真机上的"部分页面会倒"（194 页语料：155 页 /Rotate 180 +
     * 61 页 /Rotate 0，用户实测第 20 页倒、第 21 页正常，与数据完全吻合）。
     *
     * 顺带修掉第二处不一致：document_loader 取初始页尺寸时不传 rotation 键，
     * 拿到的是**含 /Rotate** 的尺寸，而渲染路径拿的是不含的尺寸——凡是
     * /Rotate 90/270 的页，页盒比例会反过来，盒子形状跟着错。
     * @param {object} pdf_page - PDFPageProxy
     * @returns {number} 0/90/180/270
     */
    _page_view_rot(pdf_page) {
        const own = pdf_page?.rotate | 0;
        const total = own + (this._page_rotation | 0);
        return ((total % 360) + 360) % 360;
    }

    /**
     * 记录一次「渲染线程 → 主线程」回退的原因（S1 诊断）。
     *
     * WebView 的 console.warn 不进终端，真机上首帧走了哪条路、为何回退曾经完全
     * 不可见（worker 的 `window is not defined` 就是这样藏了几轮）。这里保留有界
     * 的结构化记录，跑分探针读它；正常打开时数组为空，零开销。
     *
     * console 侧只对**意外**回退告警：system-font-fallback 是用户显式打开的
     * 慢路径（每页都会走主线程，属预期），为它每页打一行 warn 只会把真正的
     * render-error 埋掉。原因聚合只做一次（首次出现时），数组仍然逐条记录。
     * @param {string} reason 稳定标识（不是给用户看的文案，便于报告里聚合）
     * @param {*} [detail]
     */
    _note_render_fallback(reason, detail) {
        if (this._render_fallback_reasons.length >= 20) return;
        this._render_fallback_reasons.push({
            reason,
            detail: detail == null ? null : String(detail?.message || detail),
            page: this.active_page_index ?? null,
            at: Date.now()
        });
        if (reason === 'system-font-fallback-opted-in') {
            // 预期路径：只提示一次，别把 console 刷满
            if (this._fb_logged_intentional) return;
            this._fb_logged_intentional = true;
            console.info('[DocumentReader] 系统字体补全已开启：渲染线程用 FontFace 路径渲染特殊字符（不再回主线程）');
            return;
        }
        if (!this._fb_logged_reasons) this._fb_logged_reasons = new Set();
        if (this._fb_logged_reasons.has(reason)) return;   // 同类原因只告警一次
        this._fb_logged_reasons.add(reason);
        console.warn('[DocumentReader] 渲染线程回退:', reason, detail || '');
    }

    /**
     * 懒加载渲染线程宿主。任何失败（Worker 不可用/脚本加载失败）返回 null，
     * 调用方回退主线程渲染路径。宿主崩溃后 available=false，本方法返回 null。
     */
    async _ensure_render_host() {
        if (this._render_host) {
            return this._render_host.available ? this._render_host : null;
        }
        if (!this._render_host_loading) {
            this._render_host_loading = import('./render-worker-host.js')
                .then(m => {
                    this._render_host = new m.PdfRenderWorkerHost();
                    return this._render_host.available ? this._render_host : null;
                })
                .catch(e => {
                    console.warn('[DocumentReader] 渲染线程不可用，回退主线程渲染:', e);
                    this._render_host = null;
                    return null;
                })
                .finally(() => { this._render_host_loading = null; });
        }
        return this._render_host_loading;
    }

    /**
     * 维护线程宿主（懒创建）：批注缓存序列化/反序列化在独立线程执行。
     * 与渲染线程刻意分离——序列化任务不得挤占栅格化线程的并发槽位。
     */
    async _ensure_maintenance_host() {
        if (this._maint_host) {
            return this._maint_host.available ? this._maint_host : null;
        }
        if (!this._maint_host_loading) {
            this._maint_host_loading = import('./maintenance-worker-host.js')
                .then(m => {
                    this._maint_host = new m.MaintenanceWorkerHost();
                    return this._maint_host.available ? this._maint_host : null;
                })
                .catch(e => {
                    console.warn('[DocumentReader] 维护线程不可用，回退主线程序列化:', e);
                    this._maint_host = null;
                    return null;
                })
                .finally(() => { this._maint_host_loading = null; });
        }
        return this._maint_host_loading;
    }

    /** JSON.stringify：优先维护线程，失败回退主线程（纯加速层语义） */
    async _maint_stringify(data) {
        try {
            const host = await this._ensure_maintenance_host();
            if (host) return await host.stringify(data);
        } catch (_) { /* 落回主线程 */ }
        return JSON.stringify(data);
    }

    /** JSON.parse：优先维护线程，失败回退主线程 */
    async _maint_parse(json_str) {
        try {
            const host = await this._ensure_maintenance_host();
            if (host) return await host.parse(json_str);
        } catch (_) { /* 落回主线程 */ }
        return JSON.parse(json_str);
    }

    // ====== 已渲染页位图缓存（字节预算 LRU） ======
    // 目标：页面被虚拟化卸载（_release_pdf_page_render）时把渲染结果收进缓存，
    // 翻回时直接回贴——卸载不再意味着重新栅格化。ImageBitmap 常驻 GPU/共享内存，
    // 回贴只是一次 drawImage，远比重新解析+栅格化便宜；总字节有硬上限。

    /** 精确命中：参数（css_w、dpr）完全一致才返回 */
    _bitmap_cache_get(page_index, css_w, dpr) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.css_w !== css_w || e.dpr !== dpr) return null;
        e.last_use = performance.now();
        return e;
    }

    /** 宽松命中：只要求 css_w 一致（用于低清占位防白屏） */
    _bitmap_cache_peek(page_index, css_w) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.css_w !== css_w) return null;
        e.last_use = performance.now();
        return e;
    }

    _bitmap_cache_put(page_index, bitmap, css_w, dpr, width, height, is_placeholder = false) {
        if (!bitmap || !(width > 0) || !(height > 0)) return;
        const prev = this._page_bitmap_cache.get(page_index);
        // 0.5x 占位图不能顶替同页已有的全清位图：否则回翻那一页会拿到糊图。
        // 这里直接收掉位图（调用方以 committed=true 认定所有权已转移）。
        if (is_placeholder && prev && !prev.placeholder) {
            try { bitmap.close?.(); } catch (_) {}
            return;
        }
        // 同页旧条目作废（参数已变化，保留无意义）
        this._bitmap_cache_delete(page_index);
        const bytes = width * height * 4;
        this._page_bitmap_cache.set(page_index, {
            bitmap, css_w, dpr, bytes, last_use: performance.now(),
            // 占位/运动期低密度位图在 LRU 中优先被驱逐，别挤掉可用的全清图。
            placeholder: is_placeholder || dpr <= 0.5
        });
        this._bitmap_cache_bytes += bytes;
        this._bitmap_cache_evict();
    }

    _bitmap_cache_delete(page_index) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e) return;
        this._page_bitmap_cache.delete(page_index);
        this._bitmap_cache_bytes -= e.bytes;
        try { e.bitmap.close(); } catch (_) {}
    }

    /**
     * 画布像素面积预算：只在活动页附近的 keep 窗口内收集候选并淘汰，
     * 不对全文档排序。窗口外页由虚拟化卸载/位图缓存 LRU 各自负责。
     */
    _enforce_canvas_budget() {
        const pages = this.page_manager?.pages_list;
        if (!pages?.length) return;
        const center = this.active_page_index >= 0 ? this.active_page_index : 0;
        const lo = Math.max(0, center - this._wrapper_keep_distance);
        const hi = Math.min(pages.length - 1, center + this._wrapper_keep_distance);
        const max_bytes = this._canvas_budget_bytes || 192 * 1024 * 1024;
        let total = 0;
        const candidates = [];
        for (let i = lo; i <= hi; i++) {
            const pd = pages[i];
            if (!pd?.tile_renderer) continue;
            const bytes = typeof pd.tile_renderer.estimate_bytes === 'function'
                ? pd.tile_renderer.estimate_bytes() : 0;
            total += bytes;
            if (pd.is_visible || i === this.active_page_index) continue;
            candidates.push({ pd, bytes });
        }
        if (total <= max_bytes) return;
        // 只淘汰窗口内的不可见页（面积小者先），不做全表排序
        candidates.sort((a, b) => a.bytes - b.bytes);
        for (const c of candidates) {
            if (total <= max_bytes) break;
            // 整页瓦片降回 1x：只动窗口内不可见页，显式判空防止空网格抛错
            for (const info of c.pd.tile_renderer.tileInfos || []) {
                if (info.dpr > 1) c.pd.tile_renderer._recreate_tile(info, 1, false);
            }
            total -= c.bytes;
        }
    }

    _bitmap_cache_evict() {
        const over_budget = () => this._bitmap_cache_bytes > this._bitmap_cache_max_bytes
            || this._page_bitmap_cache.size > this._bitmap_cache_max_entries;
        if (!over_budget()) return;
        const entries = [...this._page_bitmap_cache.entries()]
            // 先按质量分档：占位/低密度位图排在前面优先被淘汰，同样质量再按 LRU。
            .sort((a, b) => (Number(b[1].placeholder) - Number(a[1].placeholder))
                || (a[1].last_use - b[1].last_use));
        // 两轮驱逐：先跳过可见页/活动页（回访概率最高），仍超预算才动它们
        for (const pass of [0, 1]) {
            for (const [idx] of entries) {
                if (!over_budget()) return;
                if (!this._page_bitmap_cache.has(idx)) continue;
                const pd = this.page_manager?.pages_list?.[idx];
                if (pass === 0 && (pd?.is_visible || idx === this.active_page_index)) continue;
                this._bitmap_cache_delete(idx);
            }
        }
        // 顺带对活动页 keep 窗口做一次瓦片像素面积预算（与全局位图 LRU 互补）。
        // 节流到 1s：高频 put 时不重复统计，且只在确实超预算后才走到这里。
        const now = performance.now();
        if (now - (this._canvas_budget_last_at || 0) > 1000) {
            this._canvas_budget_last_at = now;
            this._enforce_canvas_budget();
        }
    }

    _bitmap_cache_clear() {
        for (const idx of [...this._page_bitmap_cache.keys()]) {
            this._bitmap_cache_delete(idx);
        }
    }

    /** 渲染成功：清除该页重试计数与全局连败计数 */
    _note_render_success() {
        this._render_fail_streak = 0;
    }

    /**
     * 渲染失败恢复：
     * 1) 每页最多自动重试 2 次（250ms / 800ms 退避，force 绕过内容缓存守卫）
     * 2) 全局连续失败 ≥4 次 → 视为文档解析态/worker 异常，自动按 reloadPath 重载文档并强刷可见页
     */
    _handle_render_failure(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || !this.is_open) return;

        this._render_fail_streak++;
        const retries = page_data._render_retry_count || 0;
        if (retries < 2) {
            page_data._render_retry_count = retries + 1;
            const delay = retries === 0 ? 250 : 800;
            setTimeout(() => {
                if (!this.is_open) return;
                const pd = this.page_manager.pages_list[page_index];
                if (!pd?.page_element) return;
                // force=true：失败后 pdf_render_css_width 等守卫值仍是旧成功的，
                // 非 force 会误判"内容有效"直接跳过，导致白屏固化
                this._render_pdf_page_direct(page_index, true);
            }, delay);
            return;
        }
        page_data._render_retry_count = 0;

        if (this._render_fail_streak >= 4 && !this._reloading_doc) {
            this._reload_active_doc();
        }
    }

    // ====== 阅读器内加载层（打开 / 切标签） ======

    /**
     * 显示阅读器内加载层。挂在 #documentReaderPanel 上（而非 scroll container）：
     * open() 内的 _build_page_dom 会清空 scroll container，若挂容器上会被脱离文档树；
     * 面板不被重建，加载层得以贯穿"打开文档 → 构建 DOM → 首屏渲染"全程。
     * 视觉复用 .loading-overlay（深色半透明遮罩 + 居中圆角黑框 + 旋转 spinner），
     * 仅经 .reader-loading-overlay 把定位限定在阅读器面板内，不盖首页/工具栏。
     */
    /**
     * 首屏之后的全量加载进度轮询（RS 侧推送进度）。
     *
     * 产品要求：文档不能"一次只加载一点"，第一屏到位后就要把整份拉完。
     * pdf.js 的 disableAutoFetch:false 会在首屏就绪后持续请求剩余 chunk，
     * 而所有字节都经过我们的 loopback 流服务——Rust 侧的 sent 计数器就是真值。
     * 这里周期查询 `file_stream_progress`，把它渲染成阅读器角落的一行小字，
     * 拉完自动停（不留定时器、不留轮询）。
     *
     * 为什么不在前端自己 fetch 一遍：那会真的多搬一份字节，还和 pdf.js 抢带宽。
     * @param {string} reload_path folder.reloadPath（流服务按路径登记）
     */
    _start_full_load_progress(reload_path) {
        this._stop_full_load_progress();
        if (!reload_path || !window.__TAURI__?.core?.invoke) return;
        // 只有 URL 路径才有流服务；字节回退路径无所谓"推送进度"
        const folder = this._active_folder;
        if (!folder?.pdfUrl) return;
        this._fl_el = null;
        this._fl_path = reload_path;
        this._fl_done = false;
        const panel = () => document.getElementById('documentReaderPanel');
        const tick = async () => {
            if (this._fl_done || !this.is_open) return;
            let p;
            try {
                p = await window.__TAURI__.core.invoke('file_stream_progress', { path: this._fl_path });
            } catch (_) { p = null; }
            if (this._fl_done || !this.is_open) return;
            const host = panel();
            if (!host) { this._stop_full_load_progress(); return; }
            if (!p) {
                // 流服务已不在（文档关了/路径被替换）：没有进度可显示
                this._stop_full_load_progress();
                return;
            }
            const [sent, total] = p;
            const pct = total > 0 ? Math.min(100, Math.round(sent / total * 100)) : 100;
            if (pct >= 100) {
                this._stop_full_load_progress();
                return;
            }
            if (!this._fl_el) {
                this._fl_el = document.createElement('div');
                this._fl_el.className = 'dr-full-load-progress';
                host.appendChild(this._fl_el);
            }
            const mb = (sent / 1048576).toFixed(1);
            const mbTotal = (total / 1048576).toFixed(1);
            this._fl_el.textContent = `全文加载 ${pct}%（${mb}/${mbTotal} MB）`;
            this._fl_timer = setTimeout(tick, 500);
        };
        // 首屏已经渲染完了，稍等一拍再开始问，别和首屏抢 IPC
        this._fl_timer = setTimeout(tick, 800);
    }

    _stop_full_load_progress() {
        if (this._fl_timer !== null) {
            clearTimeout(this._fl_timer);
            this._fl_timer = null;
        }
        if (this._fl_el) {
            this._fl_el.remove();
            this._fl_el = null;
        }
        this._fl_done = true;
    }

    _show_reader_loading() {
        const panel = document.getElementById('documentReaderPanel');
        if (!panel) return;
        // 残留引用已脱离文档树（如旧 open 中途被新 open 覆盖）→ 重建，避免加载层静默失效
        if (this._reader_loading_el && !this._reader_loading_el.isConnected) {
            this._reader_loading_el.remove();
            this._reader_loading_el = null;
        }
        if (this._reader_loading_el) return;
        const el = document.createElement('div');
        el.className = 'loading-overlay reader-loading-overlay';
        el.innerHTML = '<div class="loading-content">'
            + '<div class="loading-spinner"></div>'
            + '<div class="loading-message">'
            + (window.i18n?.format_translate('loading.rendering') || '正在加载...')
            + '</div></div>';
        panel.appendChild(el);
        this._reader_loading_el = el;
    }

    _hide_reader_loading() {
        if (this._open_loading_timer) {
            clearTimeout(this._open_loading_timer);
            this._open_loading_timer = null;
        }
        if (this._reader_loading_el) {
            this._reader_loading_el.remove();
            this._reader_loading_el = null;
        }
    }

    /**
     * 后台并行回填剩余页真实尺寸：导入期仅读取首页真实尺寸（其余按首页估算），
     * 首屏即时渲染后，此处流式读取第 2..N 页真实宽高比并一次性重排 + 按真实尺寸重渲染活动页。
     * 与"打开流程"并行：首屏不等待全部页元数据读取完成。
     * 仅当 folder._pages_estimated 为真（即导入期采用了估算）时由 open() 调用。
     */
    async _stream_remaining_page_dims() {
        const folder = this._active_folder;
        const pdfDoc = folder?.pdfDoc;
        const pm = this.page_manager;
        if (!pdfDoc || !pm || pm.pages_list.length <= 1) return;
        const total = pm.pages_list.length;
        const BATCH = 8;
        let dirty = false;
        // 主路径走渲染线程：measure 只取 getViewport 宽高、不栅格化，且排在
        // 低优先级队列（后台回填不抢占可见页渲染）。主线程 getPage 仅作回退。
        const worker_host = await this._ensure_render_host();
        const worker_ok = !!(worker_host && await worker_host.ensure_document(pdfDoc));
        for (let s = 1; s < total; s += BATCH) {
            if (!this.is_open || this.page_manager !== pm || this._active_folder !== folder) return;
            const end = Math.min(s + BATCH, total);
            let results;
            if (worker_ok) {
                try {
                    results = await Promise.all(
                        Array.from({ length: end - s }, (_, k) => worker_host.measure(s + k + 1))
                    );
                } catch (_) {
                    results = null;
                }
            } else {
                try {
                    const { get_pdf_page_info } = await import('./document_loader.js');
                    results = await Promise.all(
                        Array.from({ length: end - s }, (_, k) => get_pdf_page_info(pdfDoc, s + k + 1, folder.docNumber))
                    );
                } catch (_) {
                    results = null;
                }
            }
            if (!results || !this.is_open || this.page_manager !== pm || this._active_folder !== folder) return;
            for (let k = 0; k < results.length; k++) {
                const i = s + k;
                const info = results[k];
                if (!info) continue;
                const pd = pm.pages_list[i];
                if (!pd) continue;
                if (pd.page_width === info.width && pd.page_height === info.height) continue;
                pd.page_width = info.width;
                pd.page_height = info.height;
                pd.aspect_ratio = (info.width && info.height) ? info.width / info.height : (pd.aspect_ratio || 0.70710678);
                if (folder.pages && folder.pages[i]) {
                    folder.pages[i].width = info.width;
                    folder.pages[i].height = info.height;
                }
                // 已挂载的页面走完整 resize：宽高比修正必须同时纵向补偿批注坐标、
                // 重建 tile 并重算布局——裸 _set_page_box_size 只改盒尺寸，会让
                // 已有 tile/批注停留在旧比例坐标系（渲染出的画布与批注互相错位）。
                // 未挂载页在重挂载时按真实 aspect 重建（_resize_page_layout 内部守卫）
                this._resize_page_layout(i, this._get_page_base_width());
                dirty = true;
            }
            await new Promise(r => requestAnimationFrame(r));
        }
        if (dirty && this.is_open && this.page_manager === pm && this._active_folder === folder) {
            // 绝对定位下尺寸变化需手动平移后续页：一次性重排修正所有 offsetTop
            if (this._dom_virtualize()) {
                this._compute_page_layout();
                this._apply_page_positions();
            }
            // 活动页按真实尺寸重渲染（若此前用估算尺寸）
            const act = this.active_page_index;
            if (act >= 0 && act < total) this._resize_page_layout(act, this._get_page_base_width());
        }
    }

    /** 阅读器内轻量提示（底部居中，自动消失） */
    _show_reader_toast(msg, duration = 2600) {
        try {
            let el = document.getElementById('drReaderToast');
            if (!el) {
                el = document.createElement('div');
                el.id = 'drReaderToast';
                el.className = 'dr-reader-toast';
                document.body.appendChild(el);
            }
            el.textContent = msg;
            el.classList.add('show');
            clearTimeout(this._toast_timer);
            this._toast_timer = setTimeout(() => el.classList.remove('show'), duration);
        } catch (_) {}
    }

    /**
     * 连续渲染失败后的自愈：销毁当前 pdfDoc 并按 reloadPath 重新加载，
     * 使所有页的渲染缓存失效后强刷可见页。批注在内存中不受影响。
     */
    async _reload_active_doc() {
        if (this._reloading_doc || !this.is_open) return;
        const folder = this._get_active_folder();
        const translate = (key, fallback) => window.i18n?.format_translate(key) || fallback;

        if (!folder?.reloadPath) {
            this._render_fail_streak = 0;
            this._show_reader_toast(translate('reader.recoverFailed', '页面渲染异常，请关闭后重新打开该文档'), 3600);
            return;
        }

        this._reloading_doc = true;
        this._show_reader_toast(translate('reader.recovering', '检测到渲染异常，正在自动恢复…'), 8000);
        try {
            try { await folder.pdfDoc?.destroy?.(); } catch (_) {}
            folder.pdfDoc = null;

            const ok = await window.main_ensure_folder_doc?.(folder);
            if (!ok || !this.is_open) return;

            // 重载后 pdfDoc 是新对象：渲染线程侧旧字节与位图缓存一并作废，
            // 避免按旧文档渲染的结果被当作新文档内容复用
            this._render_host?.close_document();
            this._bitmap_cache_clear();

            // 渲染缓存守卫失效化 + 清空残缺画布，强制全部重建
            for (const pd of this.page_manager.pages_list) {
                pd.pdf_render_css_width = null;
                pd.pdf_render_dpr = null;
                pd._render_retry_count = 0;
            }

            this._pending_far_target = -1;
            this._check_page_visibility();

            // 显式强刷可见页（含活动页），不依赖下一次滚动事件
            const visible_indexes = [];
            const pages_list = this.page_manager.pages_list;
            for (let i = 0; i < pages_list.length; i++) {
                if (pages_list[i]?.is_visible) visible_indexes.push(i);
            }
            if (visible_indexes.length === 0 && this.active_page_index >= 0) {
                visible_indexes.push(this.active_page_index);
            }
            for (const i of visible_indexes) {
                this._render_pdf_page_direct(i, true);
            }

            this._render_fail_streak = 0;
            this._show_reader_toast(translate('reader.recovered', '已恢复'), 1800);
        } catch (e) {
            console.error('[document_reader] 自动恢复失败:', e);
            this._render_fail_streak = 0;
            this._show_reader_toast(translate('reader.recoverFailed', '页面渲染异常，请关闭后重新打开该文档'), 3600);
        } finally {
            this._reloading_doc = false;
        }
    }

    /** 空闲时间预加载附近页面的 PDFPage 到缓存，减少后续滚动/缩放时的 getPage() 延迟 */
    _idle_preload_pages(center_page) {
        const folder = this._get_active_folder();
        if (!folder?.pdfDoc?.getPage) return;

        // 预载窗口与 _pdf_page_cache 上限对齐（2r+1 必须显著小于上限）：
        // 旧实现半径 10（21 页）> 缓存上限 12，预载自己会把自己装载的页
        // 不断驱逐出去——getPage 反复装载/清理，纯浪费且抖动解析缓存
        const radius = Math.min(6, Math.max(3, (this._pdf_page_cache_max >> 1) - 1)); // 12 → 5
        let yield_count = 0;

        const preload_fn = () => {
            const total = this.page_manager?.pages_list?.length || 0;
            if (total === 0 || !this.is_open) return;

            // 活动滚动期让路：与可见性扫描/紧急预渲染泵抢主线程得不偿失，
            // 推迟到滚动静止后的空闲窗口（最多让路 3 次，长滚动下不至永不执行）
            if (performance.now() - (this._dr_last_scroll_t || 0) < 400) {
                if (yield_count++ < 3) {
                    this._preload_idle_id = window.requestIdleCallback
                        ? window.requestIdleCallback(preload_fn, { timeout: 3000 })
                        : setTimeout(preload_fn, 500);
                }
                return;
            }

            const start = Math.max(0, center_page - radius);
            const end = Math.min(total - 1, center_page + radius);
            const pages_to_load = [];
            for (let i = start; i <= end; i++) {
                if (!this._pdf_page_cache.has(i)) {
                    const pd = this.page_manager.pages_list[i];
                    if (pd?.render_mode === 'pdfjs') {
                        pages_to_load.push(i);
                    }
                }
            }

            // 分批加载，每批并发 3 个，避免阻塞主线程
            const batch_size = 3;
            const load_batch = async (indices) => {
                for (let i = 0; i < indices.length; i += batch_size) {
                    const batch = indices.slice(i, i + batch_size);
                    await Promise.all(batch.map(async (idx) => {
                        if (this._pdf_page_cache.has(idx)) return;
                        if (!this.is_open) return;
                        const pd = this.page_manager.pages_list[idx];
                        if (!pd) return;
                        try {
                            const pdf_page = await folder.pdfDoc.getPage(pd.page_num);
                            if (this.is_open) {
                                this._pdf_page_cache.set(idx, pdf_page);
                                this._pdf_page_cache_evict();
                            } else {
                                pdf_page.cleanup?.();
                            }
                        } catch (_) {
                            // 单个页面加载失败不影响其他页
                        }
                    }));
                }
            };

            load_batch(pages_to_load);
        };

        if (window.requestIdleCallback) {
            this._preload_idle_id = window.requestIdleCallback(preload_fn, { timeout: 3000 });
        } else {
            this._preload_idle_id = setTimeout(preload_fn, 500);
        }
    }

    /**
     * 卸载/隐藏前把已渲染内容收进位图缓存，回翻走缓存快速路径。
     * 必须在释放显示画布**之前**调用：_on_page_hidden 会先把 pdf_canvas 还池并
     * 置 null，等 _virtualize_page → _release_pdf_page_render 再看时画布早已不在，
     * 那段留档对真正看过的页（含主线程渲染的页）形同虚设。
     */
    _archive_page_bitmap(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const canvas = page_data?.pdf_canvas;
        if (!canvas || !(canvas.width > 0) || !(canvas.height > 0)) return;
        if (!(page_data.pdf_render_css_width > 0) || !(page_data.pdf_render_dpr > 0)) return;
        if (this._bitmap_cache_peek(page_index, page_data.pdf_render_css_width)) return;
        // 连续滑动期 createImageBitmap 是 GPU→CPU 同步回读，滑行中翻回概率极低，不值。
        // 但离散翻页不在此列：翻页动画（_dr_flip_anim_timer 非空）期间主线程是空闲的，
        // 而翻回上一页是常见操作 —— 跳过留档会让它必然重新栅格化（白一下再重渲）。
        // 用 _dr_renders_paused 而不是 _pdf_motion_dpr_active：后者还包含翻页后的
        // 降密度保持窗口，那不是「正在连续滑动」。
        if (this._dr_renders_paused() && this._dr_flip_anim_timer === null) return;
        const css_w = page_data.pdf_render_css_width;
        const dpr = page_data.pdf_render_dpr;
        const w = canvas.width, h = canvas.height;
        try {
            createImageBitmap(canvas).then(bm => {
                this._bitmap_cache_put(page_index, bm, css_w, dpr, w, h, dpr <= 0.5);
            }).catch(() => { /* 快照失败按无缓存处理 */ });
        } catch (_) { /* createImageBitmap 不可用：按无缓存处理 */ }
    }

    _release_pdf_page_render(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;

        // 实验性分层管线：卸载页时统一释放（旧栅格逻辑不感知其内部状态）
        this._hybrid?.release(page_data);

        if (page_data.pdf_render_task) {
            const cancelled_task_promise = page_data.pdf_render_task_promise;
            page_data.pdf_render_task.cancel?.();
            page_data.pdf_render_task = null;
            page_data.pdf_render_task_promise = null;
            // 兜底吞掉被取消任务 promise 的预期 reject（见 _render_pdf_page_direct 同类处理）。
            // task promise 与外层渲染 promise 都要兜：前者被 cancel 直接 reject，
            // 后者是调用方 await 的对象；任一处缺失都会留下 Uncaught (in promise)。
            try { cancelled_task_promise?.catch(() => {}); } catch (_) {}
            try { page_data.pdf_render_promise?.catch(() => {}); } catch (_) {}
        }
        // 渲染线程在途请求一并取消（释放 worker 渲染槽位）
        if (page_data._dr_render_worker_active) {
            this._render_host?.cancel_render(page_data.page_num);
            page_data._dr_render_worker_active = false;
        }

        // 位图留档只在 _on_page_hidden 做一次（画布仍挂着内容、尚未还池）。
        // 这里不再重复调用：离开视口的页 pdf_canvas 早已置 null，重复调用
        // 只会白走一遍无效守卫；预渲染页的留档由它自己的路径负责。
        const canvas = page_data.pdf_canvas;

        // 归还池而非把 width/height 置 0（那本身是一次重分配，翻回还要再分配回来）
        if (canvas) this._release_display_canvas(canvas);
        page_data.pdf_canvas = null;
        page_data.pdf_render_css_width = 0;
        // 关键：必须清空渲染守卫 promise，否则页面被虚拟化卸载后重建时，
        // _render_pdf_page_direct 会因 pdf_render_promise 残留（truthy）而直接
        // return 旧 promise、跳过重新栅格化 → 已浏览/翻回的页永久空白（下滑翻页失效）
        page_data.pdf_render_promise = null;
        page_data.pdf_render_inflight = null;
        page_data._dr_render_worker_active = false;
        // 滑动占位资格复位：页面重新滚回视口时允许再次 0.5x 占位
        page_data._dr_placeholder_done = false;
        // 挂起提交同样作废：位图按归属入缓存，回视可零栅格化回贴；
        // 否则 pending 守卫会挡住回视后的渲染（缩放/移动偶发白屏）。
        this._dr_cancel_page_deferred_commit(page_index);

        // PDFPage 不再随虚拟化驱逐：由 _pdf_page_cache 的 LRU（上限 12）统一管理。
        // 虚拟化是高频路径，驱逐意味着翻回该页必须重新 getPage + 解析 + 栅格化
        // ——正是「卸载后反复重新渲染」的来源之一；LRU 上限已保证内存有界。
    }

    /** LRU 驱逐：超出上限时清理最久未访问的 PDFPage */
    _pdf_page_cache_evict() {
        while (this._pdf_page_cache.size > this._pdf_page_cache_max) {
            const oldest_key = this._pdf_page_cache.keys().next().value;
            const oldest = this._pdf_page_cache.get(oldest_key);
            oldest?.cleanup?.();
            this._pdf_page_cache.delete(oldest_key);
        }
    }

    _release_page_blob_url(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.is_visible || page_index === this.active_page_index) return;
        if (page_data.render_mode === 'pdfjs') return;

        const image_url = page_data.image_url;
        const thumbnail_url = page_data.thumbnail_url;
        if (!image_url && !thumbnail_url) return;

        const revoke_urls = new Set();
        if (image_url?.startsWith('blob:')) revoke_urls.add(image_url);
        if (thumbnail_url?.startsWith('blob:')) revoke_urls.add(thumbnail_url);
        if (revoke_urls.size === 0) return;

        const img = page_data._img_el;
        if (img) {
            img.onload = null;
            img.removeAttribute('src');
            img.removeAttribute('data-src');
        }

        const sidebar_img = document.querySelector(`#drPageSidebar .dr-page-sidebar-thumb[data-page="${page_index}"]`);
        if (sidebar_img) {
            sidebar_img.removeAttribute('src');
            sidebar_img.classList.add('is-loading');
            sidebar_img.closest('.dr-page-sidebar-item')?.classList.add('loading');
        }

        revoke_urls.forEach(url => URL.revokeObjectURL(url));

        page_data.image_url = null;
        page_data.thumbnail_url = null;
        page_data.loaded = false;

        const folder_page = this._get_active_folder()?.pages?.[page_index];
        if (folder_page) {
            folder_page.full = null;
            folder_page.thumbnail = null;
            folder_page.loaded = false;
        }

        const has_placeholder = page_data.page_element?.querySelector('.doc-reader-page-placeholder');
        if (page_data.page_element && !has_placeholder) {
            const placeholder = document.createElement('div');
            placeholder.className = 'doc-reader-page-placeholder';
            placeholder.textContent = `第 ${page_data.page_num} 页`;
            page_data.page_element.appendChild(placeholder);
        }
    }

    _get_page_base_width() {
        if (!this._scroll_container) return 800;
        return Math.max(200, this._scroll_container.clientWidth - 32);
    }

    _refresh_page_aspect(page_data) {
        if (!page_data?.page_width || !page_data.page_height) return;
        page_data.aspect_ratio = page_data.page_width / page_data.page_height;
    }

    _get_page_aspect(page_data) {
        const ratio = page_data?.aspect_ratio;
        return (ratio && ratio > 0 && isFinite(ratio)) ? ratio : 0.70710678;
    }

    _set_page_box_size(page_data, width) {
        if (!page_data?.page_element) return;
        const safe_w = Math.max(200, Math.round(width));
        const aspect = this._get_page_aspect(page_data);
        const safe_h = Math.max(200, Math.round(safe_w / aspect));

        // 幂等写入不再置脏（2026-11-21）：本函数在每次 _on_page_visible 的
        // _resize_page_layout 里都会被调用，而后者在 box_ok && coords_ok 时
        // 本应直接早退。旧实现无条件 _invalidate_page_positions，于是那次
        // 「什么都没改」的调用仍把全局坐标缓存和 DOM 几何缓存打脏，下一次
        // _check_page_visibility 触发 O(N) 的 _compute_page_layout，下一次
        // _dr_update_move_bound 触发 3 次强制布局读——短文档无感，千页文档
        // 是随 N 线性增长的纯浪费。只有尺寸真的变了才需要重算后续页 top。
        const el = page_data.page_element;
        const cur_w = Math.round(parseFloat(el.style.width)) || 0;
        const cur_h = Math.round(parseFloat(el.style.height)) || 0;
        const size_changed = cur_w !== safe_w || cur_h !== safe_h;

        // 只有尺寸真变了才写 style：无条件写同值也会给元素打上样式重算标记，
        // 而本函数在每次可见页进入时都会被调用（见上方注释的早退场景）。
        if (size_changed) {
            el.style.width = safe_w + 'px';
            el.style.height = safe_h + 'px';
            // 页面尺寸变更影响所有后续页面的 offsetTop，标记缓存脏
            this._invalidate_page_positions();
        }

        const img = page_data._img_el;
        if (img) {
            img.style.width = '100%';
            img.style.height = '100%';
        }

        if (page_data.pdf_canvas) {
            page_data.pdf_canvas.style.width = '100%';
            page_data.pdf_canvas.style.height = '100%';
        }

        const tiles_container = page_data._tiles_container;
        if (tiles_container) {
            tiles_container.style.width = safe_w + 'px';
            tiles_container.style.height = safe_h + 'px';
        }
    }

    // ====== 窗口/容器尺寸响应 ======
    //
    // ResizeObserver 观测 #docReaderScrollContainer（窗口拖拽/最大化/贴靠、面板
    // 显隐、筛选栏换行等所有几何变化来源统一覆盖），拆成双通道：
    //  - 轻量通道（rAF 合帧）：失效几何缓存 + _dr_apply_scale 幂等校正，
    //    拖拽中的每一帧都保持页面不错位（纯数学计算，不触发布局）。
    //  - 重量通道（180ms 防抖）：overlay canvas 重分配 + 全量重布局（页盒尺寸、
    //    批注坐标缩放、tile 重建）。拖动期间反复重分配全屏 GPU 纹理会卡死
    //    （历史问题），且动画中间尺寸上的重算结果必然被下一帧推翻，故延后到
    //    尺寸稳定后一次完成。
    // 阅读器关闭期间的窗口 resize 无观测在跑（close 断开观测器），由此产生的
    // 几何偏差在下次 open 时由 _last_resize_base_w = -1 强制全量重布局对齐。

    _setup_container_resize_observer() {
        this._teardown_container_resize_observer();
        if (!this._scroll_container) return;
        if (typeof ResizeObserver !== 'undefined') {
            this._container_resize_observer = new ResizeObserver(() => {
                if (!this.is_open) return;
                // observe() 的首次回调报告的是当前尺寸：与上次重布局基准一致时
                // （正常重开场景）直接跳过，避免打开流程中被插入冗余重布局；
                // 尺寸确实变化（如关闭期间窗口被调整）则照常进入响应管线
                if (this._get_page_base_width() === this._last_resize_base_w
                    && this._scroll_container.clientHeight === this._last_resize_container_h) return;
                this._on_reader_geometry_changed();
            });
            this._container_resize_observer.observe(this._scroll_container);
        } else {
            // 极旧 WebView 回退：window resize 事件近似覆盖
            this._legacy_resize_handler = () => {
                if (this.is_open) this._on_reader_geometry_changed();
            };
            window.addEventListener('resize', this._legacy_resize_handler);
        }
    }

    _teardown_container_resize_observer() {
        if (this._container_resize_observer) {
            try { this._container_resize_observer.disconnect(); } catch (_) {}
            this._container_resize_observer = null;
        }
        if (this._legacy_resize_handler) {
            window.removeEventListener('resize', this._legacy_resize_handler);
            this._legacy_resize_handler = null;
        }
        if (this._resize_light_raf !== null) {
            cancelAnimationFrame(this._resize_light_raf);
            this._resize_light_raf = null;
        }
        if (this._resize_heavy_timer !== null) {
            clearTimeout(this._resize_heavy_timer);
            this._resize_heavy_timer = null;
        }
        if (this._resize_retry_timer !== null) {
            clearTimeout(this._resize_retry_timer);
            this._resize_retry_timer = null;
        }
        // 注意：工具栏观测器**不在这里**断开。
        // _setup_container_resize_observer() 每次 open 都会先调本方法做清理，
        // 而 _create_toolbar() 在 open 之前就建好了工具栏并挂了观测 ——
        // 放在这里会把刚挂上的观测掐掉。它随 close() 一起断开。
    }

    _on_reader_geometry_changed() {
        // 轻量通道：每帧最多一次，拖拽/动画期间保持视觉正确
        if (this._resize_light_raf === null) {
            this._resize_light_raf = requestAnimationFrame(() => {
                this._resize_light_raf = null;
                if (!this.is_open) return;
                this._cached_container_rect = null;
                // 包含块几何变了 → 橡皮擦提示的基准 rect 缓存作废，下一帧重新读取
                this._eraser_hint_rect_cache = null;
                if (this._page_positions) this._page_positions.stale = true;
                // 容器尺寸变了 → 移动边界几何（cw/vw/vh）随之失效。
                // 此处是直接写 stale 而非走 _invalidate_page_positions，故单独置脏。
                this._dr_mb_dom_dirty = true;
                // impulse：resize 拖拽中的逐帧校正是冲量，不是手势
                // （详见 _dr_sync_transform）
                this._dr_apply_scale(true);
            });
        }
        // 重量通道：防抖到尺寸稳定后全量重布局
        if (this._resize_heavy_timer !== null) clearTimeout(this._resize_heavy_timer);
        this._resize_heavy_timer = setTimeout(() => {
            this._resize_heavy_timer = null;
            this._run_heavy_reader_resize();
        }, 180);
    }

    _run_heavy_reader_resize() {
        if (!this.is_open) return;
        // 最小化/最大化过渡（~300ms 动画）期间尺寸是中间态，跳过并延后重试，
        // 过渡结束后（_windowTransitioning 复位）必定补一次重布局
        if (window.main_is_window_transitioning?.()) {
            if (this._resize_retry_timer !== null) clearTimeout(this._resize_retry_timer);
            this._resize_retry_timer = setTimeout(() => {
                this._resize_retry_timer = null;
                this._run_heavy_reader_resize();
            }, 250);
            return;
        }
        this._sync_reader_overlay_size();
        this._handle_reader_resize();
    }

    _sync_reader_overlay_size() {
        // 展示尺寸与动态 DPR 统一由 OverlayManager 计算并应用
        if (!this.batch_draw?.overlay) return;
        this.batch_draw.overlay.resize(window.innerWidth, window.innerHeight);
    }

    _handle_reader_resize() {
        if (!this.is_open || !this._zoom_wrapper || !this._scroll_container) return;
        // 过渡期守卫由调用方 _run_heavy_reader_resize 负责（含延后重试），
        // 此处仅做纯粹的布局对齐

        const new_w = this._get_page_base_width();
        const new_h = this._scroll_container.clientHeight;

        // 宽高均未变化时无需任何重布局（open 后的强制对齐/动画校正常为此情形）
        if (new_w === this._last_resize_base_w && new_h === this._last_resize_container_h) {
            this._cached_container_rect = null;
            this._dr_apply_scale(true);
            return;
        }

        // 宽度不变（仅高度变化）不影响页面布局：移动边界与可见域随视口更新即可
        if (new_w === this._last_resize_base_w) {
            this._last_resize_container_h = new_h;
            this._cached_container_rect = null;
            this._dr_apply_scale(true);
            return;
        }
        this._last_resize_base_w = new_w;
        this._last_resize_container_h = new_h;

        const active = this.page_manager.pages_list[this.active_page_index]
            || this.page_manager.get_current_page();
        const active_offset = active?.page_element
            ? active.page_element.offsetTop * this.dr_scale + this.dr_canvas_y
            : null;

        const pages = this.page_manager.pages_list;

        // ① 全部页统一更新 DOM box 尺寸（纯 style 赋值，单次 O(n) 遍历，不触发布局）
        //    不覆盖 coord_width/coord_height —— 留给 _resize_page_layout 判断尺寸变化
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd?.page_element) continue;
            this._set_page_box_size(pd, new_w);
        }

        // ② 仅对已有 tile 的页执行完整 resize（含注解缩放 + tile 重建 + 重绘）。
        //    bulk=true：跳过每页的全文档布局重算，避免 O(n²) 卡死，布局在 ③ 仅重算一次。
        //    必须遍历快照：_resize_page_layout 内部 destroy(delete)+init(add) 会改写
        //    _pages_with_tiles 本身，对 Set 边删边加会让元素回到迭代末尾被再次访问
        //    （经典 Set 死循环，打开文档即冻结）
        for (const i of [...this._pages_with_tiles]) {
            this._resize_page_layout(i, new_w, true);
        }

        // ③ 虚拟化：所有页尺寸更新后，全文档布局（绝对坐标/总高度）仅重算一次 O(n)，保证滚动锚点正确
        if (this._dom_virtualize()) {
            this._compute_page_layout();
            this._apply_page_positions();
        }

        // ④ 以活动页为锚点修正滚动偏移（必须依赖 ③ 之后的新 offsetTop）
        if (active?.page_element && active_offset !== null) {
            this.dr_canvas_y = active_offset - active.page_element.offsetTop * this.dr_scale;
        }

        // 容器 rect 缓存失效，下次 _check_page_visibility 重新获取
        this._cached_container_rect = null;

        // impulse：窗口 resize 是冲量校正而非手势（详见 _dr_sync_transform）
        this._dr_apply_scale(true);
    }

    /**
     * 单页布局重算——页大小的唯一权威入口。
     *
     * 尺寸模型（三个坐标系，职责分明）：
     *  - 页盒 style.width/height：视觉尺寸 = 基准宽 ÷ 当前最佳宽高比，由本函数现算；
     *  - coord_width/height：批注坐标系基准，只在 tile 真正初始化时确立，
     *    刻意滞后于页盒——与新页盒的差值就是批注的一次性补偿比例；
     *  - aspect_ratio/page_width/page_height：文档数据，渲染完成/后台回填时更新。
     *
     * 关键约束：盒高必须用当前 aspect_ratio 现算，禁止回读 style.height——
     * style 是上一次应用的产物，比例更新后回读会把过期值当成目标，触发
     * "无变化"提前返回，页盒永久停留旧比例（resize 后部分页面长宽错误的根源）。
     */
    _resize_page_layout(page_index, new_w, bulk = false) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data?.page_element) return;

        // 权威现算：与 _set_page_box_size 内部公式逐字一致（含 200 下限），
        // 保证 box_ok 判定与应用结果零偏差
        const safe_w = Math.max(200, Math.round(new_w));
        const new_h = Math.max(200, Math.round(safe_w / this._get_page_aspect(page_data)));

        const el = page_data.page_element;
        const cur_style_w = Math.round(parseFloat(el.style.width)) || 0;
        const cur_style_h = Math.round(parseFloat(el.style.height)) || 0;
        const box_ok = cur_style_w === safe_w && cur_style_h === new_h;

        // 批注坐标系旧基准：未初始化过 tile 的页为 0，此时 style 值不代表
        // 坐标基准（没有批注需要补偿），禁止把 style 当作 old 值参与缩放
        const old_w = page_data.coord_width || 0;
        const old_h = page_data.coord_height || 0;
        const coords_ok = old_w === safe_w && old_h === new_h;

        // 应用新盒尺寸（幂等；比例修正也随这次写入完成）
        this._set_page_box_size(page_data, safe_w);

        if (!coords_ok && old_w > 0 && old_h > 0) {
            this._scale_page_annotations(page_data, safe_w / old_w, new_h / old_h);
        }
        page_data.coord_width = safe_w;
        page_data.coord_height = new_h;

        // 盒尺寸与批注坐标基准均已对齐：无需销毁/重建 tile 或重渲染 PDF 背景
        // （open() 末尾的强制对齐/重复可见性扫描常为此情形，属幂等空操作）
        if (box_ok && coords_ok) return;

        // 旧 tile 始终销毁（轻量 CPU 清理），但仅对可见/附近页重建新 tile（避免 GPU 纹理无效分配）
        if (page_data.is_tiles_initialized) {
            this._destroy_page_tiles(page_index);
        }
        if (page_data.is_visible || this._is_page_near_active(page_index, this._tile_keep_distance)) {
            this._init_page_tiles(page_index);
            if (page_data.render_mode === 'pdfjs' && page_data.is_visible) {
                this._render_pdf_page_direct(page_index, true);
            }
            this._update_overlay_size(page_index);
        }

        // 虚拟化：单页尺寸变化后（图片加载/宽高比变化）重算绝对坐标，
        // 否则后续页 top 不平移会重叠/错位（flex 流原本自动完成，绝对定位需手动）。
        // bulk 模式由 _handle_reader_resize 在全部页更新后统一重算一次，避免 O(n²)
        if (!bulk && this._dom_virtualize()) {
            this._compute_page_layout();
            this._apply_page_positions();
        }
    }

    _scale_page_annotations(page_data, sx, sy) {
        if (!page_data || sx === 1 && sy === 1) return;
        const page_index = page_data.index;
        this._dr_diag('scale', {
            page: page_index + 1,
            sx: +sx.toFixed(3),
            sy: +sy.toFixed(3),
            hist: page_data.stroke_history.length
        });
        // 单次调用内去重：同一 stroke 对象会同时出现在页面历史与全局命令栈中，
        // 只能缩放一次。注意不能用跨调用持久的 WeakSet——
        // 一旦某次调用部分应用（如旧版会把其他页的命令也缩放），错误会被永久锁死无法纠正
        const seen = new Set();
        const scale_stroke = (stroke) => {
            if (!stroke || seen.has(stroke)) return;
            seen.add(stroke);
            const sw = (sx + sy) / 2;
            if (Array.isArray(stroke.points)) {
                for (const p of stroke.points) {
                    if (typeof p.fromX === 'number') p.fromX *= sx;
                    if (typeof p.toX === 'number') p.toX *= sx;
                    if (typeof p.fromY === 'number') p.fromY *= sy;
                    if (typeof p.toY === 'number') p.toY *= sy;
                }
            }
            if (stroke.bounds) {
                if (typeof stroke.bounds.minX === 'number') stroke.bounds.minX *= sx;
                if (typeof stroke.bounds.maxX === 'number') stroke.bounds.maxX *= sx;
                if (typeof stroke.bounds.minY === 'number') stroke.bounds.minY *= sy;
                if (typeof stroke.bounds.maxY === 'number') stroke.bounds.maxY *= sy;
            }
            if (typeof stroke.lineWidth === 'number') stroke.lineWidth *= sw;
            if (typeof stroke.eraserSize === 'number') stroke.eraserSize *= sw;
            if (typeof stroke.eraserSizeRaw === 'number') stroke.eraserSizeRaw *= sw;
            if (Array.isArray(stroke.storedWidths)) {
                stroke.storedWidths = stroke.storedWidths.map(w => typeof w === 'number' ? w * sw : w);
            }
        };
        const scale_command = (cmd) => {
            if (!cmd) return;
            // 仅处理属于当前缩放页的命令。全局 undo/redo 栈跨页共享，
            // 其他页的笔画坐标基准未变，必须由其自身页面的 resize 流程负责，
            // 否则会把别的页笔画缩放错（翻回该页时批注错位/越界不可见）
            if (typeof cmd.page_index === 'number' && cmd.page_index !== page_index) return;
            scale_stroke(cmd.stroke);
            if (Array.isArray(cmd.savedStrokeHistory)) cmd.savedStrokeHistory.forEach(scale_stroke);
            if (Array.isArray(cmd.beforeStrokes)) cmd.beforeStrokes.forEach(scale_stroke);
            if (Array.isArray(cmd.afterStrokes)) cmd.afterStrokes.forEach(scale_stroke);
        };

        page_data.stroke_history.forEach(scale_stroke);

        history_state.undo_list.forEach(scale_command);
        history_state.redo_list.forEach(scale_command);

        // 上面全是**原地改写**笔画几何（points/bounds/lineWidth 就地乘系数），
        // 而笔锋细分缓存与 Path2D 缓存都以笔画对象标识作键、判据看不到这次变化。
        // 不作废的话，重绘仍按改写前的坐标落笔：位移小则批注错位，位移大到
        // 越出所属瓦片时整块瓦片空白——「缩小窗口再放大回来批注就不见了，
        // 要再画一笔才出来」即此因。必须在重建瓦片前作废。
        window.main_invalidate_stroke_geometry_caches?.();
    }

    /** 确保页面 tile 已初始化（延迟创建的页面在首次绘制前调用） */
    _ensure_page_tiles(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data?._tiles_deferred) return;
        page_data._tiles_deferred = false;
        page_data.is_tiles_initialized = false;
        page_data._tiles_force = true;
        this._init_page_tiles(page_index);
        page_data._tiles_force = false;
    }

    _init_page_tiles(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.is_tiles_initialized) return;

        // 无批注时延迟创建 tile（节省 GPU 显存和 DOM 节点），首次落笔时真正初始化。
        // 但缓存尚未恢复时禁止该判定：二次打开时可见性检查可能早于缓存 IPC 完成，
        // 若此时把"批注暂为空"的页面标记为 deferred+initialized，
        // 后续所有初始化入口（_on_page_visible/inputDown 门控）都会被
        // is_tiles_initialized=true 挡住，已恢复的批注将永远不可见（只能靠落笔解锁）
        if (page_data.stroke_history.length === 0 && !page_data._tiles_force) {
            if (!this._cache_ready) return;
            page_data.is_tiles_initialized = true;
            page_data._tiles_deferred = true;
            return;
        }

        const tiles_container = page_data._tiles_container;
        if (!tiles_container) return;

        // tile 坐标系使用页面的 CSS 宽度（固定基准，wrapper transform 负责缩放）
        const page_el = page_data.page_element;
        const tile_w = Math.round(parseFloat(page_el.style.width) || page_el.clientWidth || 800);
        const tile_h = Math.round(parseFloat(page_el.style.height) || page_el.clientHeight || (tile_w / this._get_page_aspect(page_data)));

        tiles_container.style.width = tile_w + 'px';
        tiles_container.style.height = tile_h + 'px';
        page_data.coord_width = tile_w;
        page_data.coord_height = tile_h;

        // 诊断总闸：drDiag=1 时同时打开 tile 层详细日志与 diag_content_ratio 的
        // GPU 回读。读取一次即缓存（见下方 _diag_verbose 的惰性求值）。
        if (this._diag_verbose === undefined) {
            try { this._diag_verbose = localStorage.getItem('drDiag') === '1'; } catch (_) { this._diag_verbose = false; }
        }
        const tile_renderer = new TileRenderer({
            canvasW: tile_w,
            canvasH: tile_h,
            strokeHistoryRef: page_data.stroke_history,
            getVisibleRect: () => this._get_page_visible_rect(page_index),
            skipBaseCache: true,
            // 关键：关掉 diag_content_ratio 的 GPU 回读（默认已是关，这里显式
            // 传入以表明意图）。不传则由 TileRenderer.diag_enabled 决定。
            diagEnabled: this._diag_verbose
        });

        tile_renderer.init_tiles(tiles_container, this.dr_scale || 1);
        page_data.tile_renderer = tile_renderer;
        page_data.is_tiles_initialized = true;
        this._pages_with_tiles.add(page_index);

        if (this._diag_verbose === undefined) {
            try { this._diag_verbose = localStorage.getItem('drDiag') === '1'; } catch (_) { this._diag_verbose = false; }
        }
        // 注入 tile 层诊断钩子（localStorage.drDiag=1 时启用详细日志）
        if (this._diag_verbose) {
            tile_renderer.diag_hook = (e, d) => this._dr_diag('tr-' + e, d);
        }

        // 当前活动页的 tile 就绪后立即接上 batch_draw，
        // 避免落笔/擦除期间引用悬空（延迟创建场景下此前为 null）
        if (this.batch_draw && page_index === this.active_page_index) {
            this.batch_draw._tileRenderer = tile_renderer;
        }

        // 初始化 batch_draw（如果还没有初始化）
        if (!this.batch_draw) {
            this._init_batch_draw();
        }

        this._render_page_strokes(page_index);
    }

    _init_batch_draw() {
        // 创建覆盖层用于实时预览（固定在视口中央，不跟随滚动）
        const overlay_canvas = document.createElement('canvas');
        overlay_canvas.className = 'doc-reader-overlay-global';
        overlay_canvas.style.position = 'fixed';
        overlay_canvas.style.top = '0';
        overlay_canvas.style.left = '0';
        overlay_canvas.style.pointerEvents = 'none';
        overlay_canvas.style.zIndex = '100';

        // 先创建 batch_draw 实例；覆盖层 DPR 由 OverlayManager -> ResolutionController 提供
        this.batch_draw = new window.RealtimeBatchDrawManager();
        // 阅读器为多页架构：_tileRenderer 必须始终指向当前页的渲染器，
        // 禁止回退到主画布渲染器（否则擦除会误伤主画布/其他页笔迹）
        this.batch_draw.fallbackToMain = false;

        document.body.appendChild(overlay_canvas);

        // 统一经 OverlayManager 注入：一次完成「创建 2D 上下文（按 _contextAttributes）
        // + 登记视口展示尺寸 + 按控制器计算覆盖层 DPR + 设置像素/CSS 尺寸
        // + imageSmoothingEnabled」。此前先在外部手写一遍 width/height/style 再交给
        // attach 覆盖一遍，两次 resize 之间必有一次白清空，且尺寸口径容易走散；
        // 2D 上下文也一并在管理器内创建，避免「该带哪些 attributes」两处走散。
        this.batch_draw.overlay.attach(
            overlay_canvas, null, window.innerWidth, window.innerHeight
        );
        // 预览层变换以"当前页内容原点的实时屏幕位置"为锚（页面 rect），
        // 自动包含滚动、缩放与容器偏移；随 active 页切换自动跟随
        this.batch_draw.overlay.set_rect_anchor({
            get_rect: () => this.page_manager.pages_list[this.active_page_index]
                ?.page_element?.getBoundingClientRect() || null,
            get_scale: () => this.dr_scale || 1
        });

        if (window.DRAW_CONFIG.frameRateMode) {
            this.batch_draw.batch_draw_update_frame_rate(window.DRAW_CONFIG.frameRateMode);
        }

        // 注册到统一分辨率控制器：DPR 设置变更时自动刷新瓦片层与覆盖层
        if (window.ResolutionController && !this._res_ctx) {
            this._res_ctx = {
                id: 'reader',
                get_scale: () => this.dr_scale || 1,
                on_dpr_change: (scale) => {
                    for (const i of this._pages_with_tiles) {
                        const pd = this.page_manager.pages_list[i];
                        if (pd && (pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) {
                            pd.tile_renderer?.update_visible_tile_dpr(scale, false, true);
                        }
                    }
                    this.batch_draw?.overlay?.sync_dpr_now(scale);
                }
            };
            window.ResolutionController.register_context(this._res_ctx);
        }
    }

    _destroy_page_tiles(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;

        if (page_data.tile_renderer) {
            // 显式清空每个 tile canvas 的 context，释放 GPU 纹理
            for (const info of page_data.tile_renderer.tileInfos || []) {
                if (info.ctx) {
                    info.ctx.clearRect(0, 0, info.canvas?.width || 0, info.canvas?.height || 0);
                }
                if (info.canvas) {
                    info.canvas.width = 0;
                    info.canvas.height = 0;
                }
            }
            page_data.tile_renderer.destroy();
            page_data.tile_renderer = null;
        }

        const tiles_container = page_data._tiles_container;
        if (tiles_container) tiles_container.innerHTML = '';
        page_data.is_tiles_initialized = false;
        this._pages_with_tiles.delete(page_index);
        this._dr_diag('destroy', { page: page_index + 1, hist: page_data.stroke_history.length });
    }

    _destroy_all_tiles() {
        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            this._destroy_page_tiles(i);
        }
    }

    /** 刷新容器矩形缓存（可见性判定与 tile 可见键共用的唯一入口） */
    _ensure_container_rect() {
        if (this._cached_container_rect) {
            // 容器自身在面板里静止：top/bottom/left/right 只在几何变化时
            // （_on_reader_geometry_changed / resize 把缓存置 null）重读。
            // transform 平移只改变 wrapper 的屏幕位置，用「首次读取时的屏幕位置
            // + 相对该时刻的 translateY 差值」推导。不假设首次读取时 transform
            // 已同步（打开流程里 cache 会在 _dr_sync_transform 之前被清空），
            // 否则基准会错一整个 dr_canvas_y，页面被判到视口外 → 白屏。
            const base = this._cached_container_rect;
            base.wrapperTop = base.base_wrapper_top
                + ((this.dr_canvas_y || 0) - base.base_canvas_y);
            this._dr_transform_changed = false;
            return;
        }
        const cr = this._scroll_container?.getBoundingClientRect();
        const wr = this._zoom_wrapper?.getBoundingClientRect();
        const canvas_y = this.dr_canvas_y || 0;
        this._cached_container_rect = cr ? {
            top: cr.top, bottom: cr.bottom, left: cr.left, right: cr.right,
            base_wrapper_top: wr?.top ?? cr.top,
            base_canvas_y: canvas_y,
            wrapperTop: wr?.top ?? cr.top
        } : null;
        this._dr_transform_changed = false;
    }

    _get_page_visible_rect(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data?.page_element) {
            return { x: 0, y: 0, width: page_data?.page_width || 800, height: page_data?.page_height || 600 };
        }
        const rect = page_data.page_element.getBoundingClientRect();
        // 复用 _check_page_visibility 的容器缓存，避免每页强制 layout。
        // transform 变更（缩放/平移）后必须刷新：过期矩形会让 DPR 重建算出
        // 错误的可见 tile 键集合，导致真正可见的 tile 得不到重建而空白
        if (this._dr_transform_changed || !this._cached_container_rect) {
            this._ensure_container_rect();
        }
        const container_rect = this._cached_container_rect;
        if (!container_rect) {
            return { x: 0, y: 0, width: rect.width, height: rect.height };
        }

        const visible_left = Math.max(0, container_rect.left - rect.left);
        const visible_top = Math.max(0, container_rect.top - rect.top);
        const visible_right = Math.min(rect.width, container_rect.right - rect.left);
        const visible_bottom = Math.min(rect.height, container_rect.bottom - rect.top);

        // 几何异常兜底：面板滑入动画中间态/缓存与新测量错位时交集可能为空，
        // 若照实返回空矩形，瓦片会被"清空后不回填"（批注空白、动态 DPR 失效）。
        // 此时按整页处理：宁可多渲染，绝不空白。
        if (!(visible_right > visible_left && visible_bottom > visible_top)) {
            const w = rect.width > 0 ? rect.width : (page_data.coord_width || 800);
            const h = rect.height > 0 ? rect.height : Math.round(w / this._get_page_aspect(page_data));
            return { x: 0, y: 0, width: w, height: h };
        }

        const inv = this.dr_cached_inv_scale || 1;

        return {
            x: visible_left * inv,
            y: visible_top * inv,
            width: (visible_right - visible_left) * inv,
            height: (visible_bottom - visible_top) * inv
        };
    }

    /**
     * 分页 overlay 已废弃：批注实时预览统一走全局覆盖层（doc-reader-overlay-global），
     * 其尺寸随视口变化，由 OverlayManager 统一维护。
     * 此处保留调用点语义：页面几何变化后使预览层变换缓存失效，下一帧重新对齐。
     * @param {number} _page_index - 已无实际用途（保留形参以兼容既有调用点）
     */
    _update_overlay_size(_page_index) {
        this.batch_draw?.overlay?.invalidate_transform();
    }

    // ====== 批注渲染 ======

    _render_page_strokes(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data?.tile_renderer) return;

        page_data.tile_renderer._strokeHistoryRef = page_data.stroke_history;

        // 无笔画时跳过全量重建，减少 GPU 开销（skipBaseCache=true 时 tiles 只有笔画内容）
        if (page_data.stroke_history.length === 0) {
            return;
        }

        this._dr_diag('rerender', { page: page_index + 1, hist: page_data.stroke_history.length });
        page_data.tile_renderer.mark_strokes_changed();
        page_data.tile_renderer.mark_all();
        page_data.tile_renderer.rebuild_all();
        // 像素探针：确认恢复的批注确实落到 tile
        this._dr_diag('probe-render', {
            page: page_index + 1,
            ...page_data.tile_renderer.diag_content_ratio()
        });
    }

    async _render_all_strokes(bounds) {
        const page = this.page_manager.get_current_page();
        if (!page || !page.tile_renderer) return;

        // 这里曾经临时把 window.state.scale 改成 dr_scale（为了 renderStrokesToContext 的
        // renderScale 参数）——但该参数在渲染侧从未被读取，整段存取是空转，还留着
        // 「异常路径下全局状态不复原」的风险，故已删除。线宽由书写时的缩放决定。
        window.main_reset_context_state?.();
        page.tile_renderer._strokeHistoryRef = page.stroke_history;
        page.tile_renderer.mark_strokes_changed();

        // 优先只重建脏区域涉及的 tiles
        if (bounds && isFinite(bounds.minX) && isFinite(bounds.minY) &&
            isFinite(bounds.maxX) && isFinite(bounds.maxY)) {
            const infos = page.tile_renderer.infos_for_segment(
                bounds.minX, bounds.minY, bounds.maxX, bounds.maxY
            );
            for (const info of infos) {
                page.tile_renderer.dirty.add(info.key);
            }
        } else {
            page.tile_renderer.mark_all();
        }

        page.tile_renderer.rebuild_all();
    }

    // ====== 绘制事件 ======

    _setup_events() {
        if (!this._scroll_container) return;

        const input = new InputSource(this._scroll_container);
        this._input_source = input;
        input.attach();

        // ====== 输入事件（绘制、手掌擦除、拖拽平移） ======
        input.on('inputDown', async (ev) => {
            if (!this.is_open) return;
            // 快进并取消所有延后的惯性收尾 / transform 排队，否则起笔后画布
            // 还在动，笔迹按旧 rect 折算后整体错位，且重活压在书写帧上卡顿。
            this._dr_snap_deferred_motion();

            // 起笔即收纳笔工具面板（选色框/橡皮框）：
            // pointerdown 被 preventDefault 后不产生兼容 mousedown，
            // 面板的"点击外部关闭"在触屏/手写笔下不会触发
            window.main_hide_pen_control_panel?.();

            // 缩放中不处理任何状态切换，直到手势结束重置
            if (this.dr_is_scaling) return;

            // 多指：除本次手势内已被忽略的误触手指外，其余在屏手指都要让路
            // （后续手指留给 PinchZoomSourceV2）。
            if (input.activeCount > 1) {
                const others = [];
                for (const e of input.activeEvents) {
                    if (e.id !== ev.id && !this._ignoredFingerIds.has(e.id)) others.push(e);
                }
                // 起笔已超过 100ms：新落下的手指是掌托/误触，本轮手势内忽略它。
                // 必须在 PinchZoomSourceV2 的 inputDown 之前标记（本 handler 先注册），
                // 它的 pointerFilter 才来得及把这根手指排除出 pinch 配对。
                if (this.is_drawing &&
                    performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS) {
                    this._ignoredFingerIds.add(ev.id);
                }
                if (others.length > 0) return;
            }

            // 页面选择。**命中页面才切页，未命中不 return** —— 页面以外要落到
            // 下面的平移分支去。旧实现在这里 `if (!target) return;`，于是纸张
            // 以外的灰色留白既不切页也不平移，拖上去一点反应都没有。
            const target = ev.originEvent?.target?.closest?.('.doc-reader-page');
            if (target) {
                const page_index = parseInt(target.dataset.page);
                if (isNaN(page_index)) return;

                const page_data = this.page_manager.pages_list[page_index];
                if (!page_data?.is_tiles_initialized) {
                    this._on_page_visible(page_index);
                    // 手势静默窗口/错峰排空中，上面的调用可能只把本页送进了延后
                    // 队列而没有真正建瓦片。落笔前瓦片必须就位（单页同步成本
                    // 可接受，且仅发生在与滚动窗口竞态的罕见时刻）：
                    if (page_data && !page_data.is_tiles_initialized) {
                        this._dr_tile_init_queue.delete(page_index);
                        this._resize_page_layout(page_index, this._get_page_base_width());
                        this._init_page_tiles(page_index);
                        this._update_overlay_size(page_index);
                    }
                }

                this.active_page_index = page_index;
                this.page_manager.switch_page(page_index);

                this._update_page_indicator();
                this._sync_page_buttons();
            }

            // 拖拽平移（move 模式）
            if (this.draw_mode === 'move') {
                this._dr_begin_pan(ev);
                return;
            }

            // 纸张以外的留白：当作「抓手」平移文档，**与当前模式无关**。
            //
            // 与模式无关是刻意的。默认模式恰恰是 comment（draw_mode 初值），
            // 而批注 / 橡皮在页面外本就没有可作用的对象 —— 若只在 move 模式下
            // 生效，用户在默认状态下依然滑不动，等于没改。
            //
            // 这不是功能回退，理由两条：
            // - 「页面内起笔、拖出页外」走的是 inputMove 的越界自动提交，
            //   不经过这里，行为未变；
            // - 页面外起笔本来也落不到任何页上，改前是纯粹的无响应。
            if (!target) {
                this._dr_begin_pan(ev);
                return;
            }

            // 批注 / 擦除模式
            if (this.draw_mode === 'comment' || this.draw_mode === 'eraser') {
                this.is_drawing = true;
                // 笔画归属：后续只认这根手指的 move/up（见 inputMove/inputUp）
                this._strokeFingerId = ev.id;
                this._strokeStartedAt = performance.now();
                if (this._scroll_container) {
                    this._scroll_container.style.touchAction = 'none';
                }
                const rect = target.getBoundingClientRect();
                this.draw_canvas_rect = rect;
                const inv = this.dr_cached_inv_scale;
                this.last_x = (ev.position.x - rect.left) * inv;
                this.last_y = (ev.position.y - rect.top) * inv;
                this._ensure_page_tiles(this.active_page_index);
                // `page_data` 在上面的命中块里是块内 const，这里按 active_page_index
                // 重新取一次 —— 两者此刻相等，但 page_index 已出作用域。
                const page_data = this.page_manager.pages_list[this.active_page_index];
                // tile 就绪后再绑定（延迟创建的页此时才有 tile_renderer）
                if (this.batch_draw) {
                    this.batch_draw._tileRenderer = page_data?.tile_renderer || null;
                }
                this._start_stroke(this.draw_mode === 'comment' ? 'draw' : 'erase');
                if (this.draw_mode === 'eraser') {
                    this._show_eraser_hint();
                    this._update_eraser_hint_position(ev.position.x, ev.position.y);
                }
            }
        });

        input.on('inputMove', async (ev) => {
            if (!this.is_open) return;

            // 拖拽平移
            if (this.dr_is_dragging) {
                // 缩放进行中：拖拽与缩放锚点冲突，完全交由 pinch 处理位置
                if (this.dr_is_scaling) return;

                // 只认起手的那根手指：第二指（掌托/误触）的 move 不能把画布拽走
                if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;

                this.dr_canvas_x = ev.position.x - this.dr_start_drag_x;
                this.dr_canvas_y = ev.position.y - this.dr_start_drag_y;
                this._dr_update_canvas_position();
                this._dr_update_gesture_velocity();
                // 脏检查 + rAF 节流
                if (this._dr_last_transform.x !== this.dr_canvas_x ||
                    this._dr_last_transform.y !== this.dr_canvas_y ||
                    this._dr_last_transform.scale !== this.dr_scale) {
                    this._dr_sync_transform_schedule(this.dr_canvas_x, this.dr_canvas_y, this.dr_scale);
                }
                return;
            }

            if (!this.is_drawing || this.active_page_index < 0) return;

            // 笔画归属：被忽略的第二指/掌托的 move 不得写进同一笔画
            // （last_x/last_y 是共享的，不过滤就会在两指之间来回连线）
            if (this._strokeFingerId !== null && ev.id !== this._strokeFingerId) return;

            this.current_pressure = ev.originEvent?.pressure || 0.5;

            if (this.draw_mode === 'eraser') {
                this._update_eraser_hint_position(ev.position.x, ev.position.y);
            }

            const page_data = this.page_manager.pages_list[this.active_page_index];
            if (!page_data?.page_element) return;

            const rect = this.draw_canvas_rect || page_data.page_element.getBoundingClientRect();
            const inv = this.dr_cached_inv_scale;
            // 用缓存的 rect 做边界检测，避免 elementFromPoint 触发 hit-test
            const px = ev.position.x, py = ev.position.y;
            if (px < rect.left || px > rect.right || py < rect.top || py > rect.bottom) {
                this.is_drawing = false;
                this._strokeFingerId = null;
                this.draw_canvas_rect = null;
                await this._submit_stroke();
                return;
            }
            const x = (ev.position.x - rect.left) * inv;
            const y = (ev.position.y - rect.top) * inv;
            const dx = x - this.last_x;
            const dy = y - this.last_y;

            if (dx * dx + dy * dy > 1) {
                this._save_stroke_point(this.last_x, this.last_y, x, y, this.current_pressure);
                if (this.batch_draw) {
                    // draw 仅绘制到 overlay，无需 tile_renderer；erase 仍需 tile 命中计算
                    if (this.cached_draw_type === 'draw' || page_data.tile_renderer) {
                    this.batch_draw.batch_draw_create_command(
                        this.cached_draw_type, this.last_x, this.last_y, x, y,
                        this.cached_draw_color, this.cached_draw_line_width
                    );
                }
                }
                this.last_x = x;
                this.last_y = y;
            }
        });

        input.on('inputUp', async (ev) => {
            // 该误触手指离场：后续手势不再需要忽略它
            this._ignoredFingerIds.delete(ev.id);

            if (this.dr_is_dragging) {
                // 只认起手的那根手指：第二指抬起不能结束拖拽
                if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;
                // 缩放进行中：拖拽位置已不准确，跳过 momentum 避免抖动
                if (this.dr_is_scaling) {
                    this.dr_is_dragging = false;
                    this._dragFingerId = null;
                    this._dr_schedule_disable_smooth_transform();
                    return;
                }
                this.dr_is_dragging = false;
                this._dragFingerId = null;
                if (this.draw_mode === 'move' && (Math.abs(this._dr_gesture_vx) > 2 || Math.abs(this._dr_gesture_vy) > 2)) {
                    this._dr_update_move_bound();
                    this._dr_update_canvas_position();
                    this._dr_start_momentum();
                } else {
                    this._dr_schedule_disable_smooth_transform();
                    this._check_page_visibility();
                }
                return;
            }

            if (!this.is_drawing) {
                // 双指惯性：两指通常先后抬起，pinch 在第一指抬起时就已结束
                // （activeCount=1），真正松手是最后一指。这里补上启动点，
                // 否则只有两指同一帧抬起才可能有惯性。
                if (input.activeCount === 0) this._dr_start_momentum();
                return;
            }
            // 笔画归属：第二指（掌托/误触）抬起不得收笔
            if (this._strokeFingerId !== null && ev.id !== this._strokeFingerId) return;
            this.is_drawing = false;
            this._strokeFingerId = null;
            this.draw_canvas_rect = null;
            if (this.draw_mode === 'eraser') this._hide_eraser_hint();
            await this._submit_stroke();
        });

        // ====== 两指捏合缩放（V2 增量式算法，中点锚点） ======
        const pinch = new PinchZoomSourceV2(input);
        this._pinch_source = pinch;
        this._apply_pinch_mode();

        // 误触防护（两条互补的闸门）：
        // - blockStart：起笔超过 100ms 后落下的手指不启动 pinch，笔画继续；
        // - pointerFilter：被忽略的手指不参与 pinch 配对，也不挡住后续起笔。
        pinch.blockStart = () => this.is_drawing &&
            performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS;
        pinch.setPointerFilter((id) => !this._ignoredFingerIds.has(id));

        pinch.onPinchStarted = (ev) => {
            if (!this.is_open) return;

            this._dr_multi_touch_active = true;  // 双指手势：松手不触发惯性
            this._dr_cancel_momentum();
            this._dr_last_canvas_x = this.dr_canvas_x;
            this._dr_last_canvas_y = this.dr_canvas_y;
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            this._dr_last_move_time = performance.now();
            // 双指惯性按每根手指分别取样：记下两指当前位置与各自的速度估计
            this._dr_pinch_last0 = { x: ev?.finger0?.x ?? 0, y: ev?.finger0?.y ?? 0 };
            this._dr_pinch_last1 = { x: ev?.finger1?.x ?? 0, y: ev?.finger1?.y ?? 0 };
            this._dr_pinch_v0x = 0;
            this._dr_pinch_v0y = 0;
            this._dr_pinch_v1x = 0;
            this._dr_pinch_v1y = 0;

            // 取消当前笔画
            if (this.is_drawing) {
                this.is_drawing = false;
                this._strokeFingerId = null;
                this.draw_canvas_rect = null;
                this._submit_stroke();
                if (this.batch_draw) {
                    this.batch_draw.batch_draw_delete_all();
                }
            }

            this.dr_is_scaling = true;
            // 不立即杀死拖拽：fingers 可能在 tolerance 阈值内，
            // 让原始拖拽手指继续移动直到收到第一个缩放 delta
            this.dr_start_scale = this.dr_scale;
            this._pinchProcessedFirstDelta = false;

            // 缩放边界阻尼器：消除贴墙时的触控噪声"呼吸"抖动
            this._dr_zoom_damper ??= new ZoomWallDamper();
            this._dr_zoom_damper.reset(this.dr_scale, this.dr_min_scale, this.dr_max_scale);

            // 以两指中点为缩放中心（替代只用 finger0，两指操作更自然）
            const positions = input.getActivePositions();
            if (positions.length >= 2) {
                const midX = (positions[0].x + positions[1].x) / 2;
                const midY = (positions[0].y + positions[1].y) / 2;
                this.dr_start_finger0_cx = (midX - this.dr_canvas_x) / this.dr_scale;
                this.dr_start_finger0_cy = (midY - this.dr_canvas_y) / this.dr_scale;
            }
            this.dr_start_canvas_x = this.dr_canvas_x;
            this.dr_start_canvas_y = this.dr_canvas_y;

            this._dr_enable_smooth_transform();
            this._dr_set_zooming();
        };

        pinch.onPinchDelta = (ev) => {
            if (!this.is_open || !this.dr_is_scaling) return;

            // 收到第一个缩放 delta：结束拖拽，切换到缩放模式
            if (!this._pinchProcessedFirstDelta) {
                this._pinchProcessedFirstDelta = true;
                this.dr_is_dragging = false;
                // 此时手指可能已移动，以当前中点为基准重算缩放中心
                this.dr_start_finger0_cx = (ev.centerX - this.dr_canvas_x) / this.dr_scale;
                this.dr_start_finger0_cy = (ev.centerY - this.dr_canvas_y) / this.dr_scale;
                this.dr_start_scale = this.dr_scale;
            }

            // V2: 增量式缩放（中点锚点）+ 边界阻尼（贴墙吸收噪声，累计越界 2% 才脱离）
            this.dr_scale = this._dr_zoom_damper.update(ev.scale);
            this.dr_cached_inv_scale = 1 / this.dr_scale;
            if (this.batch_draw) {
                this.batch_draw.overlay?.invalidate_transform();
            }
            this.dr_canvas_x = ev.centerX - this.dr_start_finger0_cx * this.dr_scale;
            this.dr_canvas_y = ev.centerY - this.dr_start_finger0_cy * this.dr_scale;

            // 同步到 window.state（供 batch_draw overlay 变换使用）
            if (window.state) {
                window.state.scale = this.dr_scale;
                window.state.canvasX = this.dr_canvas_x;
                window.state.canvasY = this.dr_canvas_y;
            }

            this._dr_update_move_bound();
            this._dr_update_canvas_position();

            // 弹性 overscroll（仅显示层）
            const mb = this.dr_move_bound;
            this._dr_is_overscrolling = false;
            let display_x = this.dr_canvas_x;
            let display_y = this.dr_canvas_y;

            if (this.dr_canvas_x < mb.min_x) {
                display_x = mb.min_x + (this.dr_canvas_x - mb.min_x) * 0.3;
                this._dr_is_overscrolling = true;
            } else if (this.dr_canvas_x > mb.max_x) {
                display_x = mb.max_x + (this.dr_canvas_x - mb.max_x) * 0.3;
                this._dr_is_overscrolling = true;
            }

            if (this.dr_canvas_y < mb.min_y) {
                display_y = mb.min_y + (this.dr_canvas_y - mb.min_y) * 0.3;
                this._dr_is_overscrolling = true;
            } else if (this.dr_canvas_y > mb.max_y) {
                display_y = mb.max_y + (this.dr_canvas_y - mb.max_y) * 0.3;
                this._dr_is_overscrolling = true;
            }

            if (this._dr_is_overscrolling) {
                this._dr_overscroll_display_x = display_x;
                this._dr_overscroll_display_y = display_y;
            }

            this._dr_set_zooming();
            // 双指惯性：分别取样两根手指的速度再取平均（纯缩放时两指反向、
            // 平均为 0 → 松手不甩；同向平移时平均就是平移速度）。
            this._dr_update_pinch_velocity(ev.finger0, ev.finger1);

            // rAF 节流更新 transform（缩放中跳过 tile/overlay，仅写 DOM）
            this._dr_sync_transform_schedule(display_x, display_y, this.dr_scale);
        };

        pinch.onPinchCompleted = () => {
            if (!this.is_open) return;
            this.dr_is_scaling = false;
            this._dr_cancel_zoom_debounce();

            // 没有处理过缩放 delta（误触或两指平移刚过 tolerance 但未缩放）
            // 拖拽状态未丢失，无需额外处理
            if (!this._pinchProcessedFirstDelta) {
                this._pinchProcessedFirstDelta = false;
                // 缩放结束后：如果剩一指且在 move 模式，继续拖拽
                if (input.activeCount === 1 && this.draw_mode === 'move') {
                    const ev = input.activeEvents[0];
                    if (ev) {
                        this.dr_is_dragging = true;
                        this._dragFingerId = ev.id;
                        this.dr_start_drag_x = ev.position.x - this.dr_canvas_x;
                        this.dr_start_drag_y = ev.position.y - this.dr_canvas_y;
                        // 双指速度取样不写画布基准，重新锚定拖拽时同步一次，
                        // 否则第一个 move 会用缩放前的基准算出巨大速度
                        this._dr_last_canvas_x = this.dr_canvas_x;
                        this._dr_last_canvas_y = this.dr_canvas_y;
                        this._dr_last_move_time = performance.now();
                    }
                } else {
                    this._dragFingerId = null;
                }
                return;
            }
            this._pinchProcessedFirstDelta = false;

            // 缩放结束后：如果剩一指且在 move 模式，继续拖拽
            if (input.activeCount === 1 && this.draw_mode === 'move') {
                const ev = input.activeEvents[0];
                if (ev) {
                    this.dr_is_dragging = true;
                    this._dragFingerId = ev.id;
                    this.dr_start_drag_x = ev.position.x - this.dr_canvas_x;
                    this.dr_start_drag_y = ev.position.y - this.dr_canvas_y;
                    this._dr_last_canvas_x = this.dr_canvas_x;
                    this._dr_last_canvas_y = this.dr_canvas_y;
                    this._dr_last_move_time = performance.now();
                }
            } else if (input.activeCount === 0) {
                if (this._dr_is_overscrolling) {
                    this._dr_is_overscrolling = false;
                    const mb = this.dr_move_bound;
                    const snap_x = Math.max(mb.min_x, Math.min(mb.max_x, this._dr_overscroll_display_x));
                    const snap_y = Math.max(mb.min_y, Math.min(mb.max_y, this._dr_overscroll_display_y));
                    this.dr_canvas_x = snap_x;
                    this.dr_canvas_y = snap_y;
                    if (this._zoom_wrapper) {
                        this._zoom_wrapper.style.transitionDuration = '250ms';
                        this._zoom_wrapper.classList.add('smooth-transform');
                    }
                    this._dr_apply_scale();
                    if (this._zoom_wrapper) {
                        setTimeout(() => {
                            this._zoom_wrapper.classList.remove('smooth-transform');
                            this._zoom_wrapper.style.transitionDuration = '';
                            // 回弹落点补扫（勿删）：transform 回弹是 CSS 过渡动画，
                            // 上面 _dr_apply_scale 的可见性扫描发生在 t≈0（弹性越界
                            // 位置）——落点处真正可见的页被判 hidden 并记入 800ms
                            // 回收定时器，随后被虚拟化卸载；且动画期间无任何 rAF
                            // transform 写入（纯 CSS 插值），不补扫就永远没有下一次
                            // 扫描 → 表现为「缩放时移动松手后文档整片消失，点一下才恢复」。
                            // 动画结束位置与逻辑值已一致，但 _dr_transform_changed 为
                            // false 会让扫描复用 t≈0 的过期容器矩形，必须强制重测。
                            this._dr_transform_changed = true;
                            this._check_page_visibility();
                        }, 250);
                    }
                    this._dr_schedule_disable_smooth_transform();
                } else if (Math.abs(this._dr_gesture_vx) > 2 || Math.abs(this._dr_gesture_vy) > 2) {
                    this._dr_update_move_bound();
                    this._dr_update_canvas_position();
                    this._dr_start_momentum();
                } else {
                    this._check_page_visibility();
                    this._dr_schedule_disable_smooth_transform();
                }
            }
        };

        // ====== 滚轮缩放（独立于 gesture 模块） ======
        this._bound_dr_handle_wheel = (e) => this._dr_handle_wheel(e);
        this._scroll_container.addEventListener('wheel', this._bound_dr_handle_wheel, { passive: false });
    }

    /** 起手拖拽平移：打锚点、速度归零。
     *
     *  两个调用点共用同一份实现 —— 页面内（move 模式）与页面外的灰色留白。
     *  必须字面相同：锚点算错会让文档在按下的瞬间跳一下，而这两种起手位置
     *  相邻、用户根本分不出自己在哪，如果两边行为有细微差异，"页面内好使、
     *  页面外会跳一下"这种症状会显得像 bug 而不像实现细节。
     *
     *  锚点是 `按下点 − 当前位移`，所以起手那一刻内容不动，之后 1:1 跟手。
     */
    _dr_begin_pan(ev) {
        this.dr_is_dragging = true;
        this._dr_multi_touch_active = false;  // 全新单指拖拽：允许惯性
        this._dragFingerId = ev.id;
        this.dr_start_drag_x = ev.position.x - this.dr_canvas_x;
        this.dr_start_drag_y = ev.position.y - this.dr_canvas_y;
        this._dr_last_canvas_x = this.dr_canvas_x;
        this._dr_last_canvas_y = this.dr_canvas_y;
        this._dr_gesture_vx = 0;
        this._dr_gesture_vy = 0;
        this._dr_last_move_time = performance.now();
        this._dr_enable_smooth_transform();
    }

    _teardown_gesture() {
        if (this._pinch_source) {
            this._pinch_source.destroy();
            this._pinch_source = null;
        }
        if (this._input_source) {
            this._input_source.detach();
            this._input_source = null;
        }
        if (this._bound_dr_handle_wheel) {
            this._scroll_container?.removeEventListener('wheel', this._bound_dr_handle_wheel);
            this._bound_dr_handle_wheel = null;
        }
    }

    _setup_keyboard_events() {
        this._bound_handle_keydown = (e) => this._handle_keydown(e);
        document.addEventListener('keydown', this._bound_handle_keydown);
    }

    _handle_keydown(e) {
        if (!this.is_open) return;

        // 设置面板作为伪标签覆盖在阅读器上方时，忽略阅读器快捷键：
        // 否则 Esc 会误关底层文档、翻页/缩放键会操作被遮挡的阅读器并劫持设置页滚动
        const settings_panel_el = document.getElementById('settingsPanel');
        if (settings_panel_el && settings_panel_el.style.display === 'flex') return;

        // 输入框聚焦时跳过快捷键（避免干扰页面跳转输入）
        const active_tag = document.activeElement?.tagName;
        const is_input_focused = active_tag === 'INPUT' || active_tag === 'TEXTAREA';

        if (e.key === 'Escape') {
            e.preventDefault();
            // 若页面跳转输入框聚焦，由输入框自身处理 Escape
            if (is_input_focused && document.activeElement?.classList?.contains('dr-page-jump-input')) return;
            this.close();
        }

        // Ctrl+0 / Cmd+0 重置缩放
        if ((e.ctrlKey || e.metaKey) && e.key === '0') {
            e.preventDefault();
            if (this.dr_scale !== 1 || this.dr_canvas_x !== 0 || this.dr_canvas_y !== 0) {
                this._dr_cancel_zoom_debounce();
                this.dr_scale = 1;
                this.dr_canvas_x = 0;
                this.dr_canvas_y = 0;
                // impulse：重置缩放是冲量操作。此时 dr_scale 必从 !=1 变为 1，
                // 走的是 mark_interaction 分支本就不会续期暂停窗口；但若本来
                // 就在 scale=1（只重置位移），缩放未变 → 旧判据会误当平移手势帧。
                // 先 _dr_cancel_zoom_debounce 清掉遗留暂停窗口，保证重置后立即
                // 按目标清晰度渲染，而不是停 120ms 模糊占位。
                this._dr_apply_scale(true);
            }
            return;
        }

        if (is_input_focused) return;

        // Ctrl+Z 撤销 / Ctrl+Y 或 Ctrl+Shift+Z 重做（与黑板一致）
        if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
            e.preventDefault();
            if (e.shiftKey) {
                this.handle_redo();
            } else {
                this.handle_undo();
            }
            return;
        }
        if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
            e.preventDefault();
            this.handle_redo();
            return;
        }

        // Home → 第一页，End → 最后一页
        if (e.key === 'Home') {
            e.preventDefault();
            this._scroll_to_page(0);
            this.page_manager.current_index = 0;
            this.active_page_index = 0;
            this._update_page_indicator();
            this._sync_page_buttons();
            return;
        }
        if (e.key === 'End') {
            e.preventDefault();
            const last = this.page_manager.get_page_count() - 1;
            this._scroll_to_page(last);
            this.page_manager.current_index = last;
            this.active_page_index = last;
            this._update_page_indicator();
            this._sync_page_buttons();
            return;
        }

        // PageUp / ArrowUp / ArrowLeft → 上一页，PageDown / ArrowDown / ArrowRight → 下一页
        if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            this.handle_page_nav_prev();
            return;
        }
        if (e.key === 'PageDown' || e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            e.preventDefault();
            this.handle_page_nav_next();
            return;
        }

        // +/- 缩放（0.15 步长）
        if (e.key === '+' || e.key === '=') {
            e.preventDefault();
            this._dr_zoom_by_step(0.15);
            return;
        }
        if (e.key === '-' || e.key === '_') {
            e.preventDefault();
            this._dr_zoom_by_step(-0.15);
            return;
        }
    }

    /** 以视口中心为基准缩放指定步长 */
    _dr_zoom_by_step(delta) {
        const new_s = Math.max(this.dr_min_scale, Math.min(this.dr_max_scale, this.dr_scale + delta));
        if (new_s === this.dr_scale) return;

        const ratio = new_s / this.dr_scale;
        const cx = this._scroll_container?.clientWidth / 2 || 0;
        const cy = this._scroll_container?.clientHeight / 2 || 0;

        this.dr_canvas_x = cx - (cx - this.dr_canvas_x) * ratio;
        this.dr_canvas_y = cy - (cy - this.dr_canvas_y) * ratio;
        this.dr_scale = new_s;
        this._dr_apply_scale();
    }

    // ====== 笔画生命周期 — 复制自 main.js ======

    _start_stroke(type) {
        const DRAW_CONFIG = window.DRAW_CONFIG;
        // 线宽必须与坐标用**同一个** inv_scale 折算。
        //
        // 坐标已经折算过了（inputMove 里 `(ev.position.x - rect.left) * inv`），
        // 而线宽此前是配置原值。两者不同步的结果：同样划 100px 的线，
        // scale=1 时屏幕上是 100×5，scale=2 时是 100×10 —— 放大后画的线在
        // 屏幕上明显更粗，长宽比也失真。
        //
        // 折算后长宽比与缩放无关：scale=2 时文档坐标长度 50、线宽 2.5，
        // 渲染乘 2 回到屏幕 100×5，与 scale=1 一致。
        //
        // 三处佐证这一向是原设计：stroke-renderer.js 的注释「线宽在书写时已按
        // 当时的缩放折算进 stroke.lineWidth，渲染侧不需要再乘缩放」；它还原
        // eraserSize 时用的 `eraserSizeRaw / stroke.scale`；以及小黑板
        // drawing-engine.js 的同名方法本来就写着 `* inv_scale`（三件里只有
        // 阅读器漏了）。
        const inv_scale = this.dr_cached_inv_scale || 1;
        const baseEraserSize = DRAW_CONFIG.eraserSize * inv_scale;
        this.current_stroke = {
            type: type,
            points: [],
            color: type === 'draw' ? DRAW_CONFIG.penColor : '#000000',
            lineWidth: type === 'draw' ? DRAW_CONFIG.penWidth * inv_scale : baseEraserSize,
            eraserSize: baseEraserSize,
            eraserSizeRaw: DRAW_CONFIG.eraserSize,
            eraserShape: 'square',
            // 真实书写缩放。此前硬编码 1，等于让 stroke-renderer 的
            // `eraserSizeRaw / scale` 兜底永远算出原值 —— 该字段形同虚设。
            scale: this.dr_scale || 1,
            bounds: { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
            variableWidths: [],
            _cache_uid: `${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
        };

        this.current_pressure = 0.5;
        this.current_line_width = DRAW_CONFIG.penWidth * inv_scale;
        this.last_line_width = DRAW_CONFIG.penWidth * inv_scale;

        this.cached_draw_type = type;
        this.cached_draw_color = type === 'draw' ? DRAW_CONFIG.penColor : '#000000';
        this.cached_draw_line_width = type === 'draw' ? DRAW_CONFIG.penWidth * inv_scale : baseEraserSize;

        if (this.batch_draw) {
            this.batch_draw.batch_draw_init_start();
        }
    }

    _save_stroke_point(from_x, from_y, to_x, to_y, pressure) {
        const stroke = this.current_stroke;
        if (!stroke) return;

        const bounds = stroke.bounds;
        if (from_x < bounds.minX) bounds.minX = from_x;
        if (to_x < bounds.minX) bounds.minX = to_x;
        if (from_y < bounds.minY) bounds.minY = from_y;
        if (to_y < bounds.minY) bounds.minY = to_y;
        if (from_x > bounds.maxX) bounds.maxX = from_x;
        if (to_x > bounds.maxX) bounds.maxX = to_x;
        if (from_y > bounds.maxY) bounds.maxY = from_y;
        if (to_y > bounds.maxY) bounds.maxY = to_y;

        let currentWidth = stroke.lineWidth;
        const DRAW_CONFIG = window.DRAW_CONFIG;

        if (stroke.type === 'draw') {
            this.current_pressure = pressure;
            this.last_line_width = this.current_line_width;
            currentWidth = stroke.lineWidth * (0.9 + pressure * 0.2);
            this.current_line_width = currentWidth;
            // 每点都要重置成折算后的基础宽：不折算的话实时预览线宽与最终提交的
            // stroke.variableWidths 会差 inv_scale 的倒数倍 —— 抬笔瞬间线宽跳一下。
            this.cached_draw_line_width = DRAW_CONFIG.penWidth * this.dr_cached_inv_scale;
        } else if (stroke.type === 'erase') {
            this.cached_draw_line_width = DRAW_CONFIG.eraserSize * this.dr_cached_inv_scale;
        }

        stroke.variableWidths.push(currentWidth);

        stroke.points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
    }

    async _submit_stroke() {
        if (this.current_stroke && this.current_stroke.points.length > 0) {
            if (this.batch_draw) {
                this.batch_draw.batch_draw_handle_flush();
                const penMode = window.get_pen_effect_mode ? window.get_pen_effect_mode() : 'off';
                if (penMode === 'limited' && this.batch_draw._storedWidths.length > 0) {
                    const baseW = this.current_stroke.lineWidth || 5;
                    this.batch_draw._apply_speed_taper(this.batch_draw._storedWidths, this.current_stroke.points, baseW);
                }
                const stored_widths = this.batch_draw._storedWidths;
                if (stored_widths &&
                    stored_widths.length === this.current_stroke.points.length) {
                    this.current_stroke.storedWidths = [...stored_widths];
                }
            }

            const page = this.page_manager.get_current_page();
            if (page) {
                const hw = Math.max(this.current_stroke.lineWidth || 5, this.current_stroke.eraserSize || 5) / 2;
                const raw = this.current_stroke.bounds;
                const stroke_bounds = raw ? {
                    minX: raw.minX - hw, minY: raw.minY - hw,
                    maxX: raw.maxX + hw, maxY: raw.maxY + hw
                } : null;
                const cmd = new DrawCommand({
                    stroke: this.current_stroke,
                    strokeHistoryRef: page.stroke_history,
                    redrawFn: () => this._render_all_strokes(stroke_bounds)
                });
                cmd.page_index = this.active_page_index;
                await history_execute_command(cmd, false);
                // 落笔成功：登记到「有批注的页」集合，诊断哨兵只扫这里
                this._pages_with_strokes.add(this.active_page_index);
                this._trim_undo_stack();
                this._dr_diag('submit', {
                    page: this.active_page_index + 1,
                    type: this.current_stroke.type,
                    hist: page.stroke_history.length,
                    tr: !!page.tile_renderer
                });

                if (page.tile_renderer) {
                    const tr = page.tile_renderer;
                    tr._strokeHistoryRef = page.stroke_history;
                    const orig_scale = window.state?.scale;
                    if (window.state) window.state.scale = this.dr_scale;
                    tr.add_stroke(this.current_stroke);
                    if (window.state) window.state.scale = orig_scale;
                    this._dr_diag('probe-submit', {
                        page: this.active_page_index + 1,
                        ...tr.diag_content_ratio()
                    });
                } else if (page._tiles_deferred) {
                    // 延迟创建的 tile 在落笔后初始化
                    this._ensure_page_tiles(this.active_page_index);
                    if (page.tile_renderer) {
                        page.tile_renderer._strokeHistoryRef = page.stroke_history;
                        const orig_scale = window.state?.scale;
                        if (window.state) window.state.scale = this.dr_scale;
                        page.tile_renderer.add_stroke(this.current_stroke);
                        if (window.state) window.state.scale = orig_scale;
                    }
                }
            }
        }

        this.current_stroke = null;
        if (this.batch_draw) {
            await this.batch_draw.batch_draw_handle_end();
            this.batch_draw.batch_draw_delete_all();
        }
        this._update_button_status();
    }

    // ====== 撤销与清空 ======

    /** 裁剪全局 undo 栈至 _max_history_steps 上限 */
    _trim_undo_stack() {
        history_trim_undo_front(this._max_history_steps);
    }

    async handle_undo() {
        if (!history_validate_undo()) return;
        if (this.is_drawing) return;

        // 检查栈顶命令所属页面，若与当前页不同则先切换
        const top_cmd = history_peek_undo();
        if (top_cmd && typeof top_cmd.page_index === 'number' &&
            top_cmd.page_index !== this.active_page_index) {
            this.active_page_index = top_cmd.page_index;
            this.page_manager.current_index = top_cmd.page_index;
            await this._scroll_to_page(top_cmd.page_index);
            this._update_page_indicator();
            this._sync_page_buttons();
        }

        this._diag_suppress = true;
        try {
            await history_handle_undo();
        } finally {
            this._diag_suppress = false;
        }
        this._dr_diag('undo', { page: this.active_page_index + 1 });
        this._update_button_status();
    }

    async handle_redo() {
        if (!history_validate_redo()) return;
        if (this.is_drawing) return;

        // 检查栈顶命令所属页面，若与当前页不同则先切换（与 handle_undo 对称）
        const top_cmd = history_peek_redo();
        if (top_cmd && typeof top_cmd.page_index === 'number' &&
            top_cmd.page_index !== this.active_page_index) {
            this.active_page_index = top_cmd.page_index;
            this.page_manager.current_index = top_cmd.page_index;
            await this._scroll_to_page(top_cmd.page_index);
            this._update_page_indicator();
            this._sync_page_buttons();
        }

        this._diag_suppress = true;
        try {
            await history_handle_redo();
        } finally {
            this._diag_suppress = false;
        }
        this._dr_diag('redo', { page: this.active_page_index + 1 });
        this._update_button_status();
    }

    async handle_clear() {
        if (this.is_drawing) return;

        const page = this.page_manager.get_current_page();
        if (!page || page.stroke_history.length === 0) return;

        const cmd = new ClearCommand({
            savedStrokeHistory: [...page.stroke_history],
            savedBaseImageURL: null,
            strokeHistoryRef: page.stroke_history,
            baseImageURLRef: {
                get value() { return null; },
                set value(v) {}
            },
            baseImageObjRef: {
                get value() { return null; },
                set value(v) {}
            },
            redrawFn: () => this._render_all_strokes(),
            loadBaseImageFn: () => Promise.resolve()
        });
        cmd.page_index = this.active_page_index;
        this._diag_suppress = true;
        try {
            await history_execute_command(cmd, false);
        } finally {
            this._diag_suppress = false;
        }
        this._dr_diag('clear', { page: this.active_page_index + 1 });
        this._trim_undo_stack();

        this._update_button_status();
    }

    // ====== 连续程序化翻页（只管批注层，不管渲染启动） ======
    // 背景：程序化翻页刻意不续期渲染暂停窗口（见 _dr_sync_transform 的 impulse
    // 说明），因为那条门控会让目标页等 290ms 才起步。但批注瓦片初始化是另一回事
    // ——它是 TileRenderer 创建 + 该页全部笔迹 rebuild_all 的同步栅格化，
    // 落在输入事件里就是按键到下一帧之间的硬阻塞。
    // 单次翻页只有一页要建，可以同步做（更快看到批注）；连续翻页则每点一次
    // 建一页，必须错峰。窗口取 260ms：低于它算「一次意图」，高于它算「在连点」。
    // 注意这与 _dr_renders_paused 是两套信号：渲染启动要立刻，批注层可以延后。
    _dr_flipping_rapidly() {
        return performance.now() < this._dr_flip_recent_until;
    }

    /** 标记一次程序化翻页，并保证错峰队列最终会被排空 */
    _dr_note_flip() {
        this._dr_flip_recent_until = performance.now() + this._dr_flip_rapid_window_ms;
        // 排空泵的触发点原本挂在 _dr_on_render_resume 上（由手势续期武装）。
        // 翻页不再续期手势窗口 ⇒ 队列可能入队后无人排空，批注要等下一次
        // 拖拽才出现（慢速单次翻页不会命中，但连点停下后的尾页会）。
        // 这里按窗口到期单独武装一次：_dr_drain_tile_init_queue 内部会自行
        // 逐帧续批直到队列空，无需重复武装。
        if (this._dr_flip_drain_timer != null) clearTimeout(this._dr_flip_drain_timer);
        this._dr_flip_drain_timer = setTimeout(() => {
            this._dr_flip_drain_timer = null;
            this._dr_drain_tile_init_queue();
        }, this._dr_flip_rapid_window_ms + 20);
        // 连点同样会触发运动期降密度，故也要武装 hold 到期后的升清补扫
        this._dr_arm_motion_upgrade();
    }

    // ====== 页面导航 ======

    /**
     * 应用渲染性能档位（settings.renderPerfTier 的**唯一**运行时落点）。
     *
     * 为什么必须收敛到一个入口：本类有 13 个与成本直接相关的实例字段，散落在
     * 构造函数的各处。逐处监听设置变更必然漏项——`frameRateMode` 就是现成的
     * 反面教材（`DRAW_CONFIG.frameRateMode` 被两处读取却从未定义，实际永远收不到）。
     * 所以：档位表在文件顶层，apply_perf_tier 逐字段写入，改档位只改这一处。
     *
     * @param {string} tier - 'low' | 'balanced' | 'high'；非法值回退 balanced
     * @param {boolean} highMemory - 高内存模式：放大预加载/预挂载窗口与位图缓存预算。
     *   仅内存充裕的电脑主动开启；不改档位表本身（保持 low≤balanced≤high 单调性），
     *   只在写入实例字段时按倍数放大。
     * @returns {string} 实际生效的档位
     */
    apply_perf_tier(tier, highMemory = false) {
        const name = RENDER_PERF_TIER_NAMES.includes(tier) ? tier : 'balanced';
        const p = RENDER_PERF_TIERS[name];
        this.render_perf_tier = name;
        this._high_memory_mode = highMemory === true;
        const mul = this._high_memory_mode ? HIGH_MEMORY_PRELOAD_MULT : 1;

        this._raster_max_dev_w = p.raster_max_dev_w;
        this._zoom_headroom = p.zoom_headroom;
        this._DR_MOTION_DPR_MAX = p.motion_dpr_max;
        this._wrapper_keep_distance = p.wrapper_keep_distance;
        // 预加载类字段在高内存模式放大：滑动前缘更早建好、缓存更多成图，
        // 代价是显存/内存占用上升——只在内存充裕时主动开启。
        this._image_keep_distance = p.image_keep_distance * mul;
        this._blob_keep_distance = p.blob_keep_distance * mul;
        this._prerender_distance = p.prerender_distance * mul;
        this._prerender_urgent_span = p.prerender_urgent_span * mul;
        this._premount_near_pages = PREMOUNT_NEAR_PAGES * mul;
        this._bitmap_cache_max_bytes = p.bitmap_cache_bytes * mul;
        this._bitmap_cache_max_entries = p.bitmap_cache_entries * mul;
        this._RENDER_MAX = p.render_max;
        this._canvas_pool_max = p.canvas_pool_max;
        // 显示画布池与瓦片像素预算：此前写死在构造函数，切档不生效
        this._display_canvas_pool_max_bytes = p.display_canvas_pool_bytes * mul;
        this._display_canvas_pool_max_count = p.display_canvas_pool_count;
        this._canvas_budget_bytes = p.canvas_budget_bytes * mul;
        this._sidebar_thumbnail_cache_max = p.sidebar_thumbnail_cache_max;
        // 渲染线程并发与手势期限流同口径（set_throttled 的 on 分支写 1）
        if (this._render_host) this._render_host.set_throttled?.(false);

        // 预算/窗口变了，旧的缓存条目与已挂载页不再合规：清缓存 + 立刻驱逐超窗页，
        // 否则降档后常驻纹理仍按旧窗口留着，降档等于没生效。
        this._bitmap_cache_clear();
        if (this._canvas_pool.length > p.canvas_pool_max) {
            this._canvas_pool.length = p.canvas_pool_max;
        }
        // 显示画布池超编（降档）时立即裁掉：与位图缓存同理，留着等于降档没生效。
        while (this._display_canvas_pool.length > this._display_canvas_pool_max_count) {
            const c = this._display_canvas_pool.shift();
            this._display_canvas_pool_bytes -= c.width * c.height * 4;
            c.__pooled = false;
        }
        while (this._display_canvas_pool_bytes > this._display_canvas_pool_max_bytes &&
               this._display_canvas_pool.length) {
            const c = this._display_canvas_pool.shift();
            this._display_canvas_pool_bytes -= c.width * c.height * 4;
            c.__pooled = false;
        }
        if (this.is_open) {
            this._cleanup_hidden_page_gpu();      // 按新 keep 窗口立即回收
            this._invalidate_page_positions();    // 窗口变了，页盒坐标缓存作废
            this._dr_motion_dpr_until = 0;
            this._dr_arm_motion_upgrade();
            this._check_page_visibility();        // 可见页按新档位重渲染
        }
        console.log('[DocumentReader] 渲染档位 → ' + name +
            (this._high_memory_mode ? ' [高内存模式]' : '') +
            ' (位图上限 ' + p.raster_max_dev_w + 'px, 缓存 ' +
            Math.round(this._bitmap_cache_max_bytes / 1048576) + 'MB)');
        return name;
    }


    async handle_page_nav_prev() {
        if (this.is_drawing) return;
        await this._submit_stroke();
        const moved = this.page_manager.nav_prev();
        if (moved) {
            // 滑动动画：工具栏翻页要有看得见的位移，否则用户以为没点到
            this._dr_flip_animate_start();
            await this._scroll_to_page(this.page_manager.current_index);
            this._update_page_indicator();
            this._sync_page_buttons();
            this._update_button_status();
        }
    }

    async handle_page_nav_next() {
        if (this.is_drawing) return;
        await this._submit_stroke();
        const moved = this.page_manager.nav_next();
        if (moved) {
            // 滑动动画：工具栏翻页要有看得见的位移，否则用户以为没点到
            this._dr_flip_animate_start();
            await this._scroll_to_page(this.page_manager.current_index);
            this._update_page_indicator();
            this._sync_page_buttons();
            this._update_button_status();
        }
    }

    async _scroll_to_page(page_index) {
        if (!this._scroll_container || !this._zoom_wrapper) return;
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;

        // 候选2 懒建 DOM：open 时仅构建近活动页 ±K 的包裹，翻页目标可能尚未建。
        // 必须在滚动前确保目标页元素存在——否则视图永不移动，_check_page_visibility
        // 也不会把目标页纳入可见范围，导致"无法翻到下一页"（死锁：不滚动→永不可见→永建）。
        // 虚拟化模式按需懒建，非虚拟化模式 open 时已全量构建（page_element 必然存在）。
        let page_el = page_data.page_element;
        if (!page_el && this._dom_virtualize()) {
            page_el = this._ensure_page_element(page_index);
        }
        if (!page_el) return;

        const container = this._scroll_container;
        const s = this.dr_scale;

        // 用缓存布局坐标（_cached_top/_cached_h，所有页在 _compute_page_layout 均算好）
        // 计算页面中心，独立于页面是否已栅格化——避免依赖 offsetTop/offsetHeight
        // （未渲染时可能为 0）导致居中错位；虚拟化下 div 以 absolute top 定位，两者等价。
        const page_top = (page_data._cached_top != null) ? page_data._cached_top : page_el.offsetTop;
        const page_h = (page_data._cached_h != null) ? page_data._cached_h : page_el.offsetHeight;
        const page_center_y = page_top + page_h / 2;
        const viewport_center_y = container.clientHeight / 2;

        // X 方向也居中：页面按基准宽铺满时 (viewport_w - bounded_w)/2 是正留白，
        // 缩放后页面宽于视口时是负值（中心对齐）。旧实现固定 x=0，页面比视口宽
        // 时就变成左对齐——这正是「部分 PDF 打开后偏左」的根因。
        const viewport_w = container.clientWidth;
        const bounded_w = this._get_page_base_width() * s;
        this.dr_canvas_x = (viewport_w - bounded_w) / 2;
        this.dr_canvas_y = viewport_center_y - page_center_y * s;
        // impulse：程序化翻页不是手势。传 true 后本次 transform 写入不再续期
        // 120ms 渲染暂停、不限流渲染线程、不武装 170ms 恢复定时器——目标页
        // 在下方 _check_page_visibility 中立即按目标清晰度启动渲染。
        // 旧行为（误判为平移手势帧）下，点「下一页」后目标页至少 290ms 内
        // 不启动任何全清渲染，只出 0.5x 模糊占位；连按几下则暂停窗口持续
        // 续期，页面一直停在模糊态。
        //
        // 目标页豁免运动期降密度：_render_pdf_page_direct 的期望参数在首个 await
        // 之前同步算出，故 _dr_flip_target 只需覆盖本次 apply_scale 的调用期。
        // 用 try/finally 保证异常路径也不残留（残留会让后续滚动中的远页永久走
        // 全量 DPR，显存失控）。
        this._dr_flip_target = page_index;
        try {
            this._dr_apply_scale(true);
        } finally {
            this._dr_flip_target = -1;
        }

        // 翻页后预渲染相邻页面
        this._dr_note_flip();
        this._prerender_for_navigation(page_index);
    }

    _update_page_indicator() {
        const el = this._el_page_indicator || document.getElementById('drPageIndicator');
        if (el) {
            el.textContent = `${this.page_manager.current_index + 1} / ${this.page_manager.get_page_count()}`;
        }
        // 侧边栏没有自己的翻页通道：所有当前页变化（滚动/滚轮/键盘/翻页/
        // 跳转/撤销/标签恢复）都汇到这里，跟随逻辑挂此处即可全覆盖。
        this._sync_page_sidebar();
        // 当前页变了：后台预取窗口跟着移动（侧边栏没打开时预热缩略图）
        this._schedule_sidebar_thumb_prefetch();
        // 翻页/滚动改变当前页 → 防抖保存阅读位置
        this._schedule_annotation_save();
    }

    /**
     * 让页面侧边栏跟随当前页：标题、高亮项、并把活动项滚进视口。
     *
     * 此前 current_index 只在侧边栏打开那一刻被快照一次，之后所有翻页路径
     * 都只更新工具栏文字，侧边栏便永久停在打开时的页（通常是第 1 页）。
     * 虚拟化侧边栏更糟：滚动重绘复用同一个过期快照，每次都把旧页标成 active。
     *
     * 只在页码真正变化时滚动：用户手动滚侧边栏挑页时不应被反复拽回，
     * 页码没变的重复 _update_page_indicator（如防抖保存）也不写 scrollTop。
     */
    _sync_page_sidebar() {
        const sidebar = document.getElementById('drPageSidebar');
        if (!sidebar || !this.page_manager) return;
        const idx = this.page_manager.current_index;
        const total = this.page_manager.get_page_count();

        const title = sidebar.querySelector('.dr-page-sidebar-title');
        if (title) title.textContent = `页面 (${idx + 1}/${total})`;

        const content = sidebar.querySelector('.dr-page-sidebar-content');
        if (!content) return;

        let active_el = null;
        for (const item of content.querySelectorAll('.dr-page-sidebar-item')) {
            const on = Number(item.dataset.page) === idx;
            item.classList.toggle('active', on);
            if (on) active_el = item;
        }

        if (this._sidebar_last_synced_page === idx) return;
        this._sidebar_last_synced_page = idx;

        if (active_el) {
            // 用视口矩形而非 offsetTop：非虚拟化下 content 不是定位祖先，
            // offsetTop 会把 header 高度算进去，滚动位置会偏一截。
            const cr = content.getBoundingClientRect();
            const ir = active_el.getBoundingClientRect();
            if (ir.top < cr.top) content.scrollTop = Math.max(0, content.scrollTop - (cr.top - ir.top));
            else if (ir.bottom > cr.bottom) content.scrollTop += ir.bottom - cr.bottom;
        } else {
            // 虚拟化侧边栏：活动项尚未渲染，按索引定位；scroll 事件触发的
            // 重绘会用实时 current_index 建项（见 _setup_virtual_page_sidebar）
            const off = this._sidebar_offsets?.[idx];
            const h = this._sidebar_heights?.[idx];
            content.scrollTop = Math.max(0, (off || 0) - (h || 0));
        }
    }

    /** 点击页码指示器时显示页码跳转输入框 */
    _show_page_jump_input() {
        const el = document.getElementById('drPageIndicator');
        if (!el || el.querySelector('input')) return;

        const max_page = this.page_manager.get_page_count();
        const current_page = this.page_manager.current_index + 1;

        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'dr-page-jump-input';
        input.min = 1;
        input.max = max_page;
        input.value = current_page;
        input.setAttribute('aria-label', '跳转页码');

        el.textContent = '';
        el.appendChild(input);
        input.focus();
        input.select();

        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            input.removeEventListener('keydown', key_handler);
            input.removeEventListener('blur', blur_handler);
        };

        const jump_to_page = (page_num) => {
            cleanup();
            const index = page_num - 1;
            if (index >= 0 && index < max_page) {
                this.page_manager.current_index = index;
                this.active_page_index = index;
                this._scroll_to_page(index);
                this._sync_page_buttons();
            }
            this._update_page_indicator();
        };

        const key_handler = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const val = parseInt(input.value, 10);
                if (!isNaN(val)) jump_to_page(val);
                else this._update_page_indicator();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cleanup();
                this._update_page_indicator();
            }
        };

        const blur_handler = () => {
            // 延迟执行，避免与 keydown Enter 冲突
            setTimeout(() => {
                if (cleaned) return;
                const val = parseInt(input.value, 10);
                if (!isNaN(val)) jump_to_page(val);
                else this._update_page_indicator();
            }, 100);
        };

        input.addEventListener('keydown', key_handler);
        input.addEventListener('blur', blur_handler);
    }

    _sync_page_buttons() {
        const prev = this._el_prev_btn || document.getElementById('drPagePrev');
        const next = this._el_next_btn || document.getElementById('drPageNext');
        if (prev) prev.disabled = this.page_manager.current_index <= 0;
        if (next) next.disabled = this.page_manager.current_index >= this.page_manager.get_page_count() - 1;
    }

    // ====== 工具栏切换 ======

    _switch_toolbar(reader_active) {
        const toolbar = document.getElementById('drToolbar');
        
        if (toolbar) {
            toolbar.style.display = reader_active ? '' : 'none';
        }
    }

    // ====== 工具栏事件 ======

    _setup_toolbar_events() {
        const minimize_btn = document.getElementById('drBtnMinimize');
        if (minimize_btn) {
            minimize_btn.addEventListener('click', async () => {
                if (window.__TAURI__?.window?.getCurrentWindow) {
                    window.main_hide_window?.();
                }
            });
        }

        this._el_prev_btn = document.getElementById('drPagePrev');
        this._el_next_btn = document.getElementById('drPageNext');
        if (this._el_prev_btn) this._el_prev_btn.addEventListener('click', () => this.handle_page_nav_prev());
        if (this._el_next_btn) this._el_next_btn.addEventListener('click', () => this.handle_page_nav_next());

        this._el_page_indicator = document.getElementById('drPageIndicator');
        if (this._el_page_indicator) {
            this._el_page_indicator.style.cursor = 'pointer';
            this._el_page_indicator.addEventListener('click', () => this._toggle_page_sidebar());
            this._el_page_indicator.addEventListener('dblclick', () => this._show_page_jump_input());
        }

        this._el_move_btn = document.getElementById('drBtnMove');
        this._el_comment_btn = document.getElementById('drBtnComment');
        this._el_eraser_btn = document.getElementById('drBtnEraser');
        this._el_undo_btn = document.getElementById('drBtnUndo');
        this._el_redo_btn = document.getElementById('drBtnRedo');
        if (this._el_redo_btn) this._el_redo_btn.addEventListener('click', () => this.handle_redo());

        if (this._el_move_btn) this._el_move_btn.addEventListener('click', () => this._set_draw_mode('move'));
        if (this._el_comment_btn) this._el_comment_btn.addEventListener('click', () => {
            const btn = this._el_comment_btn || document.getElementById('drBtnComment');
            if (this.draw_mode === 'comment') {
                if (window.main_show_pen_control_panel && btn) {
                    window.main_show_pen_control_panel(btn, 'comment');
                }
            } else {
                this._set_draw_mode('comment');
            }
        });
        if (this._el_eraser_btn) this._el_eraser_btn.addEventListener('click', () => {
            const btn = this._el_eraser_btn || document.getElementById('drBtnEraser');
            if (this.draw_mode === 'eraser') {
                if (window.main_show_pen_control_panel && btn) {
                    window.main_show_pen_control_panel(btn, 'eraser');
                }
            } else {
                this._set_draw_mode('eraser');
            }
        });
        if (this._el_undo_btn) this._el_undo_btn.addEventListener('click', () => this.handle_undo());

        const bb_btn = document.getElementById('drBtnBlackboard');
        if (bb_btn) {
            bb_btn.addEventListener('click', async () => {
                const bb = await window.blackboard_ensure_loaded(document.body);
                if (bb && !bb.is_open) {
                    bb.open();
                }
            });
        }

        const fs_btn = document.getElementById('drBtnFullscreen');
        if (fs_btn) {
            fs_btn.addEventListener('click', () => this._toggle_fullscreen());
        }
        this._setup_fullscreen_state_sync();

        this._update_minimize_btn_visibility();
        this._update_fullscreen_btn_visibility();
    }

    async _update_minimize_btn_visibility() {
        const minimize_btn = document.getElementById('drBtnMinimize');
        if (!minimize_btn) return;
        try {
            const result = await window.__TAURI__?.core?.invoke('settings_fetch_all');
            if (result?.settings?.docReaderShowMinimize === false) {
                minimize_btn.style.display = 'none';
            }
        } catch (_) {}
    }

    // ====== 全屏按钮 ======

    /**
     * 切换窗口系统全屏，并立即把图标/提示刷新到新状态。
     * 不吞异常：main_toggle_fullscreen 已 try/catch 并回传实际结果，
     * 这里以返回值（而非乐观假设）驱动 UI，避免图标显示成错的。
     */
    async _toggle_fullscreen() {
        const now_fullscreen = await window.main_toggle_fullscreen?.();
        this._apply_fullscreen_state(now_fullscreen === true);
    }

    /**
     * 设置面板的「显示全屏按钮」开关。默认显示（show !== false），
     * 缺省方向与 Rust 的 config_fetch_default 保持一致。
     */
    _set_fullscreen_btn_visible(show) {
        this._show_fullscreen_btn = show !== false;
        const btn = document.getElementById('drBtnFullscreen');
        if (btn) btn.style.display = this._show_fullscreen_btn ? '' : 'none';
    }

    // 启动/重开文档时从配置回填一次。异常时保持标记里的默认值（显示），
    // 与 markup 未内联 display:none 一致 —— 配置读不到不该变成"按钮不见了"。
    async _update_fullscreen_btn_visibility() {
        try {
            const result = await window.__TAURI__?.core?.invoke('settings_fetch_all');
            this._set_fullscreen_btn_visible(result?.settings?.showFullscreenButton !== false);
        } catch (_) {
            this._set_fullscreen_btn_visible(true);
        }
    }

    /**
     * 把 isFullscreen 的真值写进按钮：图标二选一 + title/aria-label 换文案。
     * 文案必须跟着状态走 —— 图标是 16px 的角括号，用户看不出当前点了是进还是退。
     */
    _apply_fullscreen_state(is_fullscreen) {
        const fs = is_fullscreen === true;
        // 全屏时隐藏自绘标题栏：系统全屏本就不该留一条标题栏；同时把
        // --app-titlebar-h 覆盖为 0，阅读器面板/侧栏的 top 引用它，自动顶到屏幕顶端。
        // 这段必须在按钮早退之前执行——设置里隐藏全屏按钮时标题栏照样要跟着切。
        document.documentElement?.classList.toggle('is-fullscreen', fs);
        const btn = document.getElementById('drBtnFullscreen');
        if (!btn) return;
        btn.classList.toggle('is-fullscreen', fs);
        const label = is_fullscreen === true
            ? (window.i18n?.format_translate('toolbar.exitFullscreen') || '退出全屏')
            : (window.i18n?.format_translate('toolbar.fullscreen') || '全屏');
        btn.title = label;
        btn.setAttribute('aria-label', label);
        const span = btn.querySelector('span');
        if (span) span.textContent = label;
    }

    /**
     * 跟随窗口真实全屏态刷新按钮。
     *
     * 为什么没有 onFullscreenChange：Tauri v2 的 JS 侧 Window 只暴露
     * onCloseRequested / onDragDropEvent / onFocusChanged / onMoved / onResized /
     * onScaleChanged / onThemeChanged，没有全屏事件（见官方 window 命名空间文档），
     * 所以只能由 resize / focus 事件驱动去查 isFullscreen()。Windows 上进出全屏
     * 都会改变窗口尺寸并伴随焦点变化，这两个事件足以覆盖；而「系统途径退出全屏」
     * （Win+↑、任务栏右键）走的是同一套 resize 通知，因此图标不会滞留在退出态。
     *
     * 代次令牌是必须的：onResized 在拖拽窗口 / 缩放时会高频触发，isFullscreen()
     * 是跨进程 IPC，慢回包会后到并覆盖新状态 —— 表现为全屏中图标突然闪回「进入」。
     */
    _setup_fullscreen_state_sync() {
        if (this._fullscreen_sync_bound || !window.__TAURI__) return;
        const { getCurrentWindow } = window.__TAURI__.window;
        if (!getCurrentWindow) return;
        const sync = async () => {
            const token = ++this._fullscreen_sync_token;
            const is_fs = await window.main_fetch_fullscreen?.();
            // 回包期间又触发了新一轮同步 → 丢弃本次，避免图标抖动
            if (token !== this._fullscreen_sync_token) return;
            this._apply_fullscreen_state(is_fs === true);
        };
        this._fullscreen_sync_bound = true;
        // 注册失败（无 Tauri / 权限缺失）不应阻断工具栏其余按钮的绑定
        Promise.resolve()
            .then(() => getCurrentWindow().onResized(sync))
            .catch(() => {})
            .then(() => getCurrentWindow().onFocusChanged(sync))
            .catch(() => {});
        this._sync_fullscreen_state = sync;
        sync();
    }

    /** 按当前工具模式配置两指缩放死区：批注模式放大，移动模式恢复默认。 */
    _apply_pinch_mode() {
        const pinch = this._pinch_source;
        if (!pinch) return;
        const annotate = this.draw_mode !== 'move';
        pinch.startDelayMs = annotate ? PINCH_START_DELAY_ANNOTATE_MS : 0;
        // 批注模式：两指间距变化不足 40px 前只平移不缩放；移动模式保持即时缩放
        pinch.scaleArmDistance = annotate ? PINCH_ANNOTATE_SCALE_ARM_PX : 0;
        if (annotate) {
            pinch.setToleranceSet(PINCH_ANNOTATE_TOLERANCE);
            pinch.setDeadBand(PINCH_ANNOTATE_DEAD_BAND_RATIO, PINCH_ANNOTATE_DEAD_BAND_MID_PX);
        } else {
            pinch.setToleranceSet(null);
            pinch.resetDeadBand();
        }
    }

    async _set_draw_mode(mode) {
        if (this.is_drawing) {
            this.is_drawing = false;
            this._strokeFingerId = null;
            if (this.current_stroke) {
                await this._submit_stroke();
            }
            if (this.batch_draw) {
                this.batch_draw.batch_draw_delete_all();
            }
        }

        this.draw_mode = mode;
        this._apply_pinch_mode();

        const move = this._el_move_btn || document.getElementById('drBtnMove');
        const comment = this._el_comment_btn || document.getElementById('drBtnComment');
        const eraser = this._el_eraser_btn || document.getElementById('drBtnEraser');

        if (move) move.classList.toggle('active', mode === 'move');
        if (comment) comment.classList.toggle('active', mode === 'comment');
        if (eraser) eraser.classList.toggle('active', mode === 'eraser');

        // 无原生滚动条，touch-action 仅用于控制双指手势由 touch handler 接管
        if (this._scroll_container) {
            this._scroll_container.style.touchAction = 'none';
        }

        if (mode !== 'eraser') {
            this._hide_eraser_hint();
        }
    }

    // ====== 橡皮擦提示 ======

    _create_eraser_hint() {
        // 移除旧的橡皮擦提示（如果有）
        if (this._eraser_hint && this._eraser_hint.parentNode) {
            this._eraser_hint.parentNode.removeChild(this._eraser_hint);
        }

        // 创建文档阅读器专用的橡皮擦提示元素
        this._eraser_hint = document.createElement('div');
        this._eraser_hint.className = 'eraser-hint';
        this._eraser_hint.style.width = (window.DRAW_CONFIG?.eraserSize || 15) + 'px';
        this._eraser_hint.style.height = (window.DRAW_CONFIG?.eraserSize || 15) + 'px';
        this._scroll_container.appendChild(this._eraser_hint);
        this._eraser_hint_rect_cache = null;
    }

    _show_eraser_hint() {
        if (!this._eraser_hint) return;
        // 提示圆圈是屏幕像素，实际擦除直径 = 内容尺寸 × 当前缩放，
        // 必须乘 scale 才能与真实擦除范围一致
        const eraser_size = (window.DRAW_CONFIG?.eraserSize || 15) * (this.dr_scale || 1);
        // 定位基准固定为包含块原点；逐帧位移改走合成层 transform（不触发布局）。
        // left/top 仅在提示首次显示时写一次，热路径里不再逐帧改写。
        this._eraser_hint.style.left = '0px';
        this._eraser_hint.style.top = '0px';
        this._eraser_hint.style.width = eraser_size + 'px';
        this._eraser_hint.style.height = eraser_size + 'px';
        // 新笔画开始：定位 rect 缓存作废，下一帧重新读取一次。
        this._eraser_hint_rect_cache = null;
        this._eraser_hint.classList.add('active');
    }

    _hide_eraser_hint() {
        if (!this._eraser_hint) return;
        this._eraser_hint.classList.remove('active');
        if (this._eraser_hint_raf_id !== null) {
            cancelAnimationFrame(this._eraser_hint_raf_id);
            this._eraser_hint_raf_id = null;
        }
        this._eraser_hint_pending_pos = null;
        this._eraser_hint_rect_cache = null;
    }

    _update_eraser_hint_position(clientX, clientY) {
        if (!this._eraser_hint) return;
        this._eraser_hint_pending_pos = { clientX, clientY };
        if (this._eraser_hint_raf_id !== null) return;

        this._eraser_hint_raf_id = requestAnimationFrame(() => {
            this._eraser_hint_raf_id = null;
            if (!this._eraser_hint_pending_pos) return;
            const pos = this._eraser_hint_pending_pos;
            this._eraser_hint_pending_pos = null;

            // ===== 读阶段：所有 DOM 读取必须在任何样式写入之前完成 =====
            // 尺寸：内容尺寸 × 当前缩放（与实际擦除直径一致）
            const eraser_size = (this.cached_draw_line_width || window.DRAW_CONFIG?.eraserSize || 15)
                * (this.dr_scale || 1);

            // 定位：以提示元素的真实包含块（offsetParent，即面板）为基准。
            // 之前减容器矩形，但容器无 position、不构成包含块，
            // 容器在面板内的 padding 会造成恒定 ~16px 偏移。
            // 基准 rect 在一次擦除笔画内不变（show/hide 与几何变化时失效），
            // 整段拖拽只读一次；关键是先读再写 width/height，否则每帧都会为
            // 刚写进去的宽高触发一次强制同步布局（Forced Synchronous Layout）。
            if (!this._eraser_hint_rect_cache) {
                const op = this._eraser_hint.offsetParent;
                if (op) {
                    const opr = op.getBoundingClientRect();
                    this._eraser_hint_rect_cache = { left: opr.left, top: opr.top };
                } else if (this._scroll_container) {
                    if (!this._cached_container_rect) this._ensure_container_rect();
                    this._eraser_hint_rect_cache = {
                        left: this._cached_container_rect.left,
                        top: this._cached_container_rect.top
                    };
                }
            }
            const base = this._eraser_hint_rect_cache;
            if (!base) return;
            const x = pos.clientX - base.left;
            const y = pos.clientY - base.top;

            // ===== 写阶段：全部集中在读之后，位移走合成层 transform =====
            // left/top 保持在 show 时写下的 0；translate3d 承担逐帧位移（GPU 合成，
            // 不触发布局/重绘），末尾的 translate(-50%,-50%) 仍让圆圈居中于指针。
            const hint = this._eraser_hint;
            hint.style.width = eraser_size + 'px';
            hint.style.height = eraser_size + 'px';
            hint.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
        });
    }

    // ====== 页面侧边栏 ======

    /**
     * 实测工具栏上沿，写入 --dr-toolbar-band，供 .dr-page-sidebar 的 bottom 使用。
     *
     * 为什么必须实测而不能写死：工具栏与页面侧边栏同在右下角，侧边栏必须停在
     * 工具栏上沿之上，否则整块压住工具栏。工具栏高度不是常量 ——
     * 按钮 min-height:40px + padding:8px + 图标与文字，含标签约 63px，
     * 隐藏文字（.hide-text）时约 54px。两个模式差 9px，写死必有一个错。
     *
     * band 定义为「视口底部到工具栏上沿的距离 + 10px 间距」，侧边栏再叠自己的
     * 10px 下留白。工具栏未挂载 / 已隐藏时退回兜底值（此时侧边栏本就不该显示）。
     */
    _sync_sidebar_toolbar_band() {
        const GAP = 10;
        const FALLBACK = 64;
        let band = FALLBACK;
        const toolbar = document.getElementById('drToolbar');
        if (toolbar && toolbar.isConnected) {
            const cs = getComputedStyle(toolbar);
            const hidden = cs.display === 'none' || cs.visibility === 'hidden';
            if (!hidden) {
                const rect = toolbar.getBoundingClientRect();
                // rect.height > 0 是必要的：display 之外的隐藏方式（父级 display:none、
                // 面板 transform 移出视口）会让 getBoundingClientRect 返回全 0，
                // 那样算出的 band 会退化成「贴到视口底部」，正好复现要修的遮挡。
                if (rect.height > 0 && rect.top < window.innerHeight) {
                    band = Math.max(GAP, Math.round(window.innerHeight - rect.top + GAP));
                }
            }
        }
        document.documentElement.style.setProperty('--dr-toolbar-band', band + 'px');
        return band;
    }

    // ====== 页面旋转 ======

    /**
     * 阅读器内确认弹窗（确定 / 取消），返回 Promise<boolean>。
     *
     * 为什么不用 settings_show_confirm：它被模块作用域关在 settings.js 里，
     * 而设置面板是懒加载的 —— 阅读器不能依赖一个「可能还没被注入」的模块。
     *
     * @param {string} title
     * @param {string} message
     * @returns {Promise<boolean>}
     */
    _show_reader_confirm(title, message) {
        return new Promise((resolve) => {
            // 已有弹窗在飞：先把它按「取消」结算掉。
            // 只 remove 元素而不结算，会让上一个 Promise 永远 pending ——
            // 而旋转入口在菜单里连点两下就会走到这里，调用方会一直 await 悬着。
            if (this._reader_confirm_settle) {
                this._reader_confirm_settle(false);
            }
            const overlay = document.createElement('div');
            const t = (k, fb) => window.i18n?.format_translate(k) || fb;
            overlay.id = 'drReaderConfirm';
            overlay.className = 'dr-reader-confirm-overlay';
            // title/message 走 textContent 逐个赋值，不拼 innerHTML：
            // 文案含文档名/页数等动态内容，拼字符串等于给 XSS 开口子。
            const box = document.createElement('div');
            box.className = 'dr-reader-confirm';
            const h = document.createElement('div');
            h.className = 'dr-reader-confirm-title';
            h.textContent = title;
            const m = document.createElement('div');
            m.className = 'dr-reader-confirm-message';
            m.textContent = message;
            const row = document.createElement('div');
            row.className = 'dr-reader-confirm-buttons';
            const cancel = document.createElement('button');
            cancel.className = 'dr-reader-confirm-btn';
            cancel.type = 'button';
            cancel.textContent = t('common.cancel', '取消');
            const ok = document.createElement('button');
            ok.className = 'dr-reader-confirm-btn dr-reader-confirm-btn-danger';
            ok.type = 'button';
            ok.textContent = t('common.confirm', '确定');
            row.appendChild(cancel);
            row.appendChild(ok);
            box.appendChild(h);
            box.appendChild(m);
            box.appendChild(row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);

            let done = false;
            const finish = (v) => {
                if (done) return;      // 三个出口（取消/确定/点遮罩）只能结算一次
                done = true;
                this._reader_confirm_settle = null;
                overlay.remove();
                document.removeEventListener('keydown', on_key);
                resolve(v);
            };
            this._reader_confirm_settle = finish;
            cancel.addEventListener('click', () => finish(false));
            ok.addEventListener('click', () => finish(true));
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) finish(false);   // 点遮罩 = 取消
            });
            const on_key = (e) => {
                if (e.key === 'Escape') { finish(false); return; }
                if (e.key === 'Enter') { finish(true); }
            };
            document.addEventListener('keydown', on_key);
            // 兜底：弹窗期间若元素被外部移除（阅读器关闭等），Promise 不能悬挂
            const iv = setInterval(() => {
                if (!overlay.isConnected) {
                    clearInterval(iv);
                    finish(false);
                }
            }, 400);
        });
    }

    /** 画布（全部页面）上是否还有笔迹 —— 旋转清空前据此决定要不要提示 */
    _has_any_strokes() {
        const pages = this.page_manager.pages_list;
        for (let i = 0; i < pages.length; i++) {
            if (pages[i]?.stroke_history?.length) return true;
        }
        return false;
    }

    /**
     * 设置页面旋转（0 / 90 / 180 / 270）。画布上还有笔迹时先确认 —— 清空不可撤销。
     *
     * ⚠️ 旋转会清空全部批注（当前设计，已与用户确认）。原因不是偷懒：
     * 笔迹存在**未旋转的页坐标系**里（coord_width/coord_height 为基准，
     * tile 按「当前页盒 / 坐标基准」的比例补偿绘制，见 _resize_page_layout）。
     * 90/270 会让页盒宽高互换，即坐标系轴向改变 —— 要保住笔迹就必须把每个点
     * (x,y) 按 (h-y, x) 变换并重算 bounds，还要处理瓦片重建与撤销栈里
     * 已持有的 stroke 引用。旋转是低频操作而笔迹可能上千条，迁移的风险
     * （坐标错位且难以回滚）远大于「旋转即清空」。
     *
     * @param {number} deg - 0/90/180/270，其它值按 mod 360 归一
     * @param {boolean} skip_confirm - 已在上层确认过时置 true，避免二次弹窗
     * @returns {Promise<number>} 实际生效的角度；被取消则返回原角度
     */
    async set_page_rotation(deg, skip_confirm = false) {
        const n = ((Number(deg) | 0) % 360 + 360) % 360;
        const next = (n === 90 || n === 180 || n === 270) ? n : 0;
        if (next === this._page_rotation) return this._page_rotation;

        const prev = this._page_rotation;

        // 只在「真的有笔迹要丢」时才打断：空白文档旋转是高频顺手操作，
        // 每弹一次确认框会把它变得很烦。反之只要有一页一笔就必须确认 ——
        // 清空不可撤销，而笔迹可能是用户几十分钟的输入。
        if (!skip_confirm && prev !== next && this._has_any_strokes()) {
            const t = (k, fb) => window.i18n?.format_translate(k) || fb;
            const ok = await this._show_reader_confirm(
                t('reader.rotateTitle', '旋转页面'),
                t('reader.rotateClearWarn', '旋转会清空当前文档的全部批注（因批注坐标与页面朝向绑定，无法随旋转保留）。确定继续？'));
            if (!ok) return prev;     // 取消：角度、批注、画面全部原样
        }

        this._page_rotation = next;
        // 90/270 让宽高互换，180 只是原地转 —— 比例是否要取倒数由这个奇偶决定。
        // 先就地翻 aspect 让页盒立刻重排（否则要等逐页渲染完成才纠正，
        // 期间用户看到的是「框还是旧比例、内容已转」的不一致状态）。
        const swaps = (prev % 180 !== 0) !== (next % 180 !== 0);

        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            const pd = this.page_manager.pages_list[i];
            if (!pd) continue;

            pd.stroke_history = [];
            // 坐标基准作废：批注已清空，但留着旧基准会让下一份批注按错误的
            // 补偿比例落笔（比例 = 当前页盒 / coord 基准）。
            pd.coord_width = 0;
            pd.coord_height = 0;
            pd._render_retry_count = 0;
            // 渲染守卫作废：css_w 与 target_dpr 在旋转后可能完全不变（fit-width
            // 下页宽恒为容器宽），守卫会判定「已达标」而拒绝重渲染 → 页面停在旧朝向。
            pd.pdf_render_css_width = null;
            pd.pdf_render_dpr = null;
            if (swaps && pd.aspect_ratio > 0) pd.aspect_ratio = 1 / pd.aspect_ratio;
        }

        this._destroy_all_tiles();
        // 位图缓存里全是旧朝向的位图；留着会按 cache key 直接回贴。
        this._bitmap_cache_clear();
        // 撤销/重做栈里持有的是已清空的 stroke 引用，不重置的话一次 undo
        // 就会把已被丢弃的对象塞回 stroke_history。
        history_init_manager({
            on_state_change: () => {
                this._update_button_status();
                this._schedule_annotation_save();
            }
        });
        this.batch_draw?.batch_draw_delete_all?.();

        // 坐标缓存作废 → 全量按新比例重排页盒
        this._invalidate_page_positions();
        this._cached_container_rect = null;
        this._dr_transform_changed = true;
        const base_w = this._get_page_base_width();
        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            this._resize_page_layout(i, base_w, true);
        }
        // bulk=true 的约定是「全部页更新完后由调用方统一重算一次坐标」，那条
        // 重算在 _handle_reader_resize 的步骤 ③ 里；旋转自己不发 resize 事件，
        // 所以必须在这里补上，否则这个约定无人履行。
        //
        // 为什么必需：_compute_page_layout 的 top 是按 `base / aspect_ratio`
        // **累加**出来的，不读 DOM。上面刚把 aspect_ratio 取了倒数 → 每页高度全变，
        // 而缓存里的 top 还是旧值；虚拟化下 _apply_page_positions 把这些旧 top
        // 写成绝对定位，于是「旧 top + 新高度」→ 页面互相重叠。
        //
        // 为什么难自查：只有 >100 页（虚拟化生效、绝对定位）才重叠，短文档走
        // flex 流天然堆叠、看不出问题；而缩放一下就会好 —— 缩放走的是 bulk=false
        // 的 _resize_page_layout，正好会重算。
        if (this._dom_virtualize()) {
            this._compute_page_layout();
            this._apply_page_positions();
        }
        this._dr_apply_scale(true);
        this._check_page_visibility();
        this._update_button_status();

        console.log(`[DocumentReader] 页面旋转 ${prev}° → ${next}°（批注已清空）`);
        // 立即落盘：否则「清空」只存在于内存，下次打开文档会把旧笔迹读回来，
        // 用户会以为旋转把批注弄丢了却又出现了。
        this._save_annotations_to_cache({ awaitIdle: false });
        this._update_sidebar_rotation_ui();
        // 侧边栏缩略图缓的全是旧朝向：作废后按新角度重建条目（若侧边栏正开着）。
        // 只清缓存不重建的话，开着的侧边栏会一直显示旧朝向缩略图。
        this._release_sidebar_items();
        if (document.getElementById('drPageSidebar')) {
            this._toggle_page_sidebar();   // 关掉（连带清监听）
            this._toggle_page_sidebar();   // 按新朝向重开
        }
        return this._page_rotation;
    }

    /** 同步侧边栏旋转按钮的当前角度与菜单选中态（set_page_rotation 后调用） */
    _update_sidebar_rotation_ui() {
        const menu = document.querySelector('#drPageSidebar .dr-sidebar-rotate-menu');
        if (!menu) return;
        menu.querySelectorAll('.dr-sidebar-rotate-opt').forEach((opt) => {
            const on = Number(opt.dataset.deg) === this._page_rotation;
            opt.classList.toggle('active', on);
            opt.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        const btn = document.querySelector('#drPageSidebar .dr-sidebar-rotate-btn');
        if (btn) {
            // 角度直接写进 title：无需打开菜单就能看出当前朝向，也给读屏一个名字
            btn.title = `旋转页面（当前 ${this._page_rotation}°）`;
            btn.setAttribute('aria-label', btn.title);
            btn.dataset.deg = String(this._page_rotation);
        }
    }

    _toggle_page_sidebar() {
        const existing_sidebar = document.getElementById('drPageSidebar');
        if (existing_sidebar) {
            this._close_page_sidebar();
            return;
        }

        // 真正打开：停掉后台预取，并让出排队的预取项（在途的跑完后结果仍进缓存，
        // 打开后的正常加载流程会命中它）。之后由 IntersectionObserver 接管。
        this._cancel_sidebar_thumb_prefetch();
        for (let i = this._sidebar_thumb_queue.length - 1; i >= 0; i--) {
            const it = this._sidebar_thumb_queue[i];
            if (!it.prefetch) continue;
            this._sidebar_thumb_queue.splice(i, 1);
            this._sidebar_thumb_queued.delete(it.page_index);
        }

        // 侧边栏建出来前先定好工具栏让位高度：它一插入就会按 bottom 布局，
        // 晚一步会让它在首帧压住工具栏，出现一帧跳动。
        this._sync_sidebar_toolbar_band();

        const sidebar = document.createElement('div');
        sidebar.id = 'drPageSidebar';
        sidebar.className = 'dr-page-sidebar';

        const pages = this.page_manager.pages_list;
        const current_index = this.page_manager.current_index;

        // 创建头部：标题在左，标签页（目录 / 书签）与旋转按钮在右 ——
        // 切换放右侧才不把标题挤成一条，300px 宽度下也放得下两个中文标签。
        const T = (key, fb) => window.i18n?.format_translate?.(key) || fb;
        const header = document.createElement('div');
        header.className = 'dr-page-sidebar-header';

        const tabs = document.createElement('div');
        tabs.className = 'dr-sidebar-tabs';
        tabs.setAttribute('role', 'tablist');
        const TAB_DEFS = [
            ['thumbs', T('reader.sidebar.thumbs', '目录')],
            ['outline', T('reader.sidebar.outline', '书签')],
        ];
        for (const [name, label] of TAB_DEFS) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'dr-sidebar-tab' + (name === 'thumbs' ? ' active' : '');
            b.dataset.tab = name;
            b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', name === 'thumbs' ? 'true' : 'false');
            b.textContent = label;
            tabs.appendChild(b);
        }

        // 标题文本仍由 textContent 写入 header_title，不能写在 header 自身上 —— 那会把按钮一起抹掉。
        const header_title = document.createElement('span');
        header_title.className = 'dr-page-sidebar-title';
        header_title.textContent = `页面 (${current_index + 1}/${pages.length})`;
        header.appendChild(header_title);
        // 标签页放标题之后（右侧）：与旋转按钮同一侧，切换不再占满整行。
        header.appendChild(tabs);

        const actions = document.createElement('div');
        actions.className = 'dr-sidebar-actions';
        const rot_btn = document.createElement('button');
        rot_btn.className = 'dr-sidebar-rotate-btn';
        rot_btn.type = 'button';
        rot_btn.title = T('reader.rotateTitle', '旋转页面');
        rot_btn.setAttribute('aria-haspopup', 'true');
        rot_btn.setAttribute('aria-expanded', 'false');
        rot_btn.innerHTML = '<img data-icon="arrow-clockwise" width="16" height="16" alt="">';
        actions.appendChild(rot_btn);
        header.appendChild(actions);
        sidebar.appendChild(header);

        // 旋转选项弹层挂在 header 内：随侧边栏一起被 overflow:hidden 裁剪，
        // 不会溢出到页面外，也不需要额外的全局关闭逻辑。
        const rot_menu = document.createElement('div');
        rot_menu.className = 'dr-sidebar-rotate-menu';
        rot_menu.hidden = true;
        rot_menu.setAttribute('role', 'menu');
        for (const deg of [90, 180, 270]) {
            const opt = document.createElement('button');
            opt.className = 'dr-sidebar-rotate-opt';
            opt.type = 'button';
            opt.dataset.deg = String(deg);
            opt.setAttribute('role', 'menuitemradio');
            opt.textContent = `${deg}°`;
            rot_menu.appendChild(opt);
        }
        const rot_reset = document.createElement('button');
        rot_reset.className = 'dr-sidebar-rotate-opt dr-sidebar-rotate-reset';
        rot_reset.type = 'button';
        rot_reset.dataset.deg = '0';
        rot_reset.setAttribute('role', 'menuitemradio');
        rot_reset.textContent = '复位 0°';
        rot_menu.appendChild(rot_reset);
        header.appendChild(rot_menu);

        const close_rotate_menu = () => {
            rot_menu.hidden = true;
            rot_btn.setAttribute('aria-expanded', 'false');
        };
        rot_btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const will_open = rot_menu.hidden;
            rot_menu.hidden = !will_open;
            rot_btn.setAttribute('aria-expanded', will_open ? 'true' : 'false');
        });
        rot_menu.addEventListener('click', (e) => {
            const opt = e.target.closest('.dr-sidebar-rotate-opt');
            if (!opt) return;
            e.stopPropagation();
            close_rotate_menu();
            this.set_page_rotation(Number(opt.dataset.deg))
                .catch((err) => console.warn('[DocumentReader] 旋转失败:', err));
        });
        // 菜单在 document 上收口：点到页面别处时关闭。用 capture 且不阻止传播，
        // 避免与页面自身的点击处理打架（这里只处理 rot_menu 之外的点击）。
        this._rotate_menu_close = (e) => {
            if (rot_menu.hidden) return;
            if (!header.contains(e.target)) close_rotate_menu();
        };
        document.addEventListener('click', this._rotate_menu_close, true);

        // 内容区：三块面板叠放，靠 [hidden] 切换。缩略图沿用原 .dr-page-sidebar-content
        // 类名与结构（_sync_page_sidebar / 虚拟化 / 缩略图加载全依赖它），不受影响。
        const body = document.createElement('div');
        body.className = 'dr-page-sidebar-body';

        const content = document.createElement('div');
        content.className = 'dr-page-sidebar-content';
        content.dataset.tab = 'thumbs';

        const use_virtual_sidebar = pages.length > this._sidebar_virtual_threshold;
        // 条目高按页宽高比算：虚拟窗口的前缀和与非虚拟模式的流式布局共用这一份度量
        this._sidebar_build_metrics(pages);
        if (use_virtual_sidebar) {
            content.classList.add('virtualized');
        } else {
            // 非虚拟化（≤160 页）是一次性建全部条目：同样走条目缓存，
            // 否则每次开关侧边栏都把已解码的缩略图重新解码一遍
            for (let i = 0; i < pages.length; i++) {
                const item = this._sidebar_acquire_item(pages, i);
                content.appendChild(item);
                this._sidebar_apply_cached_thumb(item, i);
            }
        }

        const outline_panel = document.createElement('div');
        outline_panel.className = 'dr-sidebar-panel dr-outline-panel';
        outline_panel.dataset.tab = 'outline';
        outline_panel.hidden = true;

        body.appendChild(content);
        body.appendChild(outline_panel);
        sidebar.appendChild(body);
        document.body.appendChild(sidebar);
        // 主题图标是启动时扫全文档 [data-icon] 一次性加载的，而侧边栏是动态插入的
        // —— 不补这一次，旋转按钮的 <img data-icon> 会停在无 src 的空白。
        window.ThemeManager?.theme_load_icons?.();
        // 侧边栏建好后立刻同步一次按钮态：菜单可能在 open 之前就被旋转过
        this._update_sidebar_rotation_ui();
        // 打开时强制同步一次（不与上一次打开共享页码）：快照的 current_index
        // 可能滞后一帧，且非虚拟化侧边栏初始 scrollTop 为 0
        this._sidebar_last_synced_page = undefined;
        if (use_virtual_sidebar) {
            this._setup_virtual_page_sidebar(content, pages, current_index);
        } else {
            this._setup_page_sidebar_thumbnail_loading(content);
        }
        this._sync_page_sidebar();

        // ── 双标签页切换 ──
        const panels = { thumbs: content, outline: outline_panel };
        const activate_tab = (name) => {
            for (const b of tabs.querySelectorAll('.dr-sidebar-tab')) {
                const on = b.dataset.tab === name;
                b.classList.toggle('active', on);
                b.setAttribute('aria-selected', on ? 'true' : 'false');
            }
            for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
            if (name === 'outline') this._load_sidebar_outline(outline_panel);
        };
        tabs.addEventListener('click', (e) => {
            const b = e.target.closest('.dr-sidebar-tab');
            if (b) activate_tab(b.dataset.tab);
        });

        // 绑定点击事件
        content.addEventListener('click', (event) => {
            const item = event.target.closest('.dr-page-sidebar-item');
            if (!item || !content.contains(item)) return;
            const page_index = parseInt(item.dataset.page);
            this._scroll_to_page(page_index);
            this.page_manager.current_index = page_index;
            this.active_page_index = page_index;
            this._update_page_indicator();
            this._sync_page_buttons();
            this._close_page_sidebar();
        });

        // 点击外部关闭
        const close_handler = (e) => {
            if (!sidebar.contains(e.target) && e.target.id !== 'drPageIndicator') {
                this._close_page_sidebar();
                document.removeEventListener('click', close_handler);
            }
        };
        setTimeout(() => document.addEventListener('click', close_handler), 100);
    }

    /** 侧边栏「书签」标签：懒加载 pdfDoc.getOutline() 并渲染树。 */
    async _load_sidebar_outline(panel) {
        if (!panel || panel.dataset.loaded === '1') return;
        if (!this._active_folder?.pdfDoc) return;
        panel.dataset.loaded = '1';
        if (!this._outline_ctrl) this._outline_ctrl = create_outline_controller();
        await this._outline_ctrl.load(this._active_folder.pdfDoc);
        this._outline_ctrl.render(panel, (page) => {
            // 跳页后保留侧边栏：书签是连续导航（点完一条通常还会点下一条），
            // 关掉等于每点一次都要重新打开。缩略图条目的点击仍保持关闭。
            this._scroll_to_page(page);
            this.page_manager.current_index = page;
            this.active_page_index = page;
            this._update_page_indicator();
            this._sync_page_buttons();
        });
    }

    /** 关侧边栏的统一收口（清 document 级监听）。 */
    _close_page_sidebar() {
        const sidebar = document.getElementById('drPageSidebar');
        if (sidebar) sidebar.remove();
        // 关侧边栏是统一收口：作废代号 + 清空队列，旧位图到达后自行 close 丢弃
        this._sidebar_thumb_reset();
        // observer 的根是旧 content，节点移除后仍挂着会回调到已分离条目；一并断开，
        // 下次打开因 _thumbnail_observer_root 变化自然重建（不影响滚动时不重建）。
        this._thumbnail_observer?.disconnect();
        this._thumbnail_observer = null;
        this._thumbnail_observer_root = null;
        this._sidebar_thumb_root = null;
        this._sidebar_last_synced_page = undefined;
        // 关掉后继续在后台预热缩略图（下次打开即命中缓存）
        this._schedule_sidebar_thumb_prefetch();
        if (this._rotate_menu_close) {
            document.removeEventListener('click', this._rotate_menu_close, true);
            this._rotate_menu_close = null;
        }
    }

    /**
     * 缩略图栅格化倍率：默认 1x（calc_ui_dpr(1,1)，不随屏幕 DPR 翻倍）；
     * 「缩略图高清」开启时 2x 超采样（像素 ×4，更清晰也更占显存）。
     * 设置改动重启后生效（缓存里是本次会话的旧位图）。
     */
    _sidebar_thumb_dpr() {
        if (window.DRAW_CONFIG?.sidebarThumbHighRes === true) return 2;
        const rc = window.ResolutionController;
        return rc && rc.calc_ui_dpr ? rc.calc_ui_dpr(1, 1) : 1;
    }

    /**
     * 第 i 页的条目高度（border-box）。缩略图区按该页真实宽高比算：
     * 横版页矮、竖版页高，条目本身就是一个缩小的页面。
     */
    _sidebar_item_height_for(page) {
        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
        const h = Math.round(SIDEBAR_ITEM_CONTENT_W / aspect) + 4; // + 上下边框
        return Math.max(SIDEBAR_ITEM_MIN_H, Math.min(SIDEBAR_ITEM_MAX_H, h));
    }

    /**
     * 建/刷新条目度量。heights 是含间距的步长，offsets 是每项起始位置（前缀和），
     * 虚拟窗口靠它们定位；改侧边栏宽度/间距必须同步这里与 CSS。
     */
    _sidebar_build_metrics(pages) {
        const n = pages.length;
        this._sidebar_heights = new Array(n);
        this._sidebar_offsets = new Array(n);
        let acc = 0;
        for (let i = 0; i < n; i++) {
            this._sidebar_offsets[i] = acc;
            this._sidebar_heights[i] = this._sidebar_item_height_for(pages[i]) + SIDEBAR_ITEM_GAP;
            acc += this._sidebar_heights[i];
        }
        this._sidebar_total_height = acc;
    }

    /** 二分：滚动偏移落在第几项（超出末尾时夹到最后一项）。 */
    _sidebar_index_at_offset(offset) {
        const offs = this._sidebar_offsets;
        if (!offs || offs.length === 0) return 0;
        let lo = 0, hi = offs.length - 1, ans = 0;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (offs[mid] <= offset) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        return ans;
    }

    _create_page_sidebar_item(page, index, current_index) {
        const is_active = index === current_index;
        const page_label = `第 ${page.page_num || index + 1} 页`;
        const item = document.createElement('div');
        item.className = `dr-page-sidebar-item ${is_active ? 'active' : ''}`;
        item.dataset.page = index;

        const thumbnail_src = page.image_url || page.thumbnail_url;
        let thumb_el;
        if (thumbnail_src) {
            const img = document.createElement('img');
            img.className = 'dr-page-sidebar-thumb';
            img.dataset.page = index;
            img.src = thumbnail_src;
            img.alt = page_label;
            img.loading = 'lazy';
            thumb_el = img;
        } else if (page.render_mode === 'pdfjs') {
            const canvas = document.createElement('canvas');
            canvas.className = 'dr-page-sidebar-thumb dr-page-sidebar-pdf-thumb is-loading';
            canvas.dataset.page = index;
            canvas.setAttribute('role', 'img');
            canvas.setAttribute('aria-label', page_label);
            thumb_el = canvas;
            item.classList.add('loading');
        } else {
            thumb_el = document.createElement('div');
            thumb_el.className = 'dr-page-sidebar-thumb is-loading';
            thumb_el.dataset.page = index;
            thumb_el.setAttribute('role', 'img');
            thumb_el.setAttribute('aria-label', page_label);
            item.classList.add('loading');
        }

        const label = document.createElement('span');
        label.textContent = page_label;

        item.appendChild(thumb_el);
        item.appendChild(label);
        return item;
    }

    _setup_virtual_page_sidebar(content, pages, current_index) {
        let render_raf = null;
        let thumb_timer = null;
        // 上一次真正重建的窗口范围 + 文档代号。滚动一像素也重建整窗
        // （replaceChildren + 缩略图调度）是白白放大下面那些并发问题的元凶。
        let last_start = -1, last_end = -1, last_gen = -1;

        // 缩略图加载在滚动中先压住：每帧都发新请求会把渲染队列塞满，
        // 挤掉正文预渲染。滚动空闲 120ms 后再按当前窗口补。
        const schedule_thumbs = (immediate) => {
            if (thumb_timer !== null) { clearTimeout(thumb_timer); thumb_timer = null; }
            if (immediate) {
                this._setup_page_sidebar_thumbnail_loading(content);
                return;
            }
            thumb_timer = setTimeout(() => {
                thumb_timer = null;
                // 侧边栏可能已被关闭（content 脱离文档树）：不能再往旧节点上派活
                if (!content.isConnected) return;
                this._setup_page_sidebar_thumbnail_loading(content);
            }, 120);
        };

        const render_window = (from_scroll = false) => {
            render_raf = null;
            const viewport_h = content.clientHeight || 480;
            const start = Math.max(0, this._sidebar_index_at_offset(content.scrollTop) - this._sidebar_overscan);
            const end = Math.min(
                pages.length,
                this._sidebar_index_at_offset(content.scrollTop + viewport_h) + 1 + this._sidebar_overscan
            );

            // 窗口没变就不重建：条目复用后位置/尺寸/缩略图都已就位。
            // 代号变了（旋转/换文档调过 _release_sidebar_items）必须重建，
            // 否则旧朝向的条目会一直留在屏幕上。
            if (start === last_start && end === last_end && this._sidebar_gen === last_gen) return;
            last_start = start; last_end = end; last_gen = this._sidebar_gen;

            const spacer = document.createElement('div');
            spacer.className = 'dr-page-sidebar-virtual-spacer';
            spacer.style.height = `${this._sidebar_total_height}px`;

            for (let i = start; i < end; i++) {
                let item = this._sidebar_acquire_item(pages, i);
                item.style.top = `${this._sidebar_offsets[i]}px`;
                // 必须先入文档树：_sidebar_apply_cached_thumb 内部用 replaceWith
                // 把 canvas 换成 img，游离节点上 replaceWith 是空操作
                spacer.appendChild(item);
                this._sidebar_apply_cached_thumb(item, i);
            }

            content.replaceChildren(spacer);
            schedule_thumbs(!from_scroll);
        };

        const schedule_render = () => {
            if (render_raf !== null) return;
            // 显式箭头：rAF 会给回调传时间戳，直接传 render_window 会让
            // from_scroll 恒为真（首帧也被当成滚动）。
            render_raf = requestAnimationFrame(() => render_window(true));
        };

        content.addEventListener('scroll', schedule_render, { passive: true });
        const ci = Math.max(0, Math.min(current_index, pages.length - 1));
        content.scrollTop = Math.max(0,
            (this._sidebar_offsets[ci] || 0) - (this._sidebar_heights[ci] || 0));
        render_window();
    }

    /**
     * 条目 DOM 缓存只保留最近若干个：缓存本身就是「近期会滚回来的页」的优化，
     * 让整份文档的条目全部常驻反而把虚拟化的意义抹掉。
     * Map 的迭代序即插入序，超出上限丢最早建的那批。
     */
    _prune_sidebar_item_cache() {
        while (this._sidebar_item_cache.size > this._sidebar_item_cache_max) {
            const oldest_key = this._sidebar_item_cache.keys().next().value;
            this._sidebar_item_cache.delete(oldest_key);
        }
    }

    /**
     * 取（或建）第 i 页的侧边栏条目 —— 虚拟与非虚拟两条建项路径唯一的共同入口。
     *
     * 缓存命中时直接复用元素：<img> 上的解码位图与合成层状态都还在，平滑滚动
     * 不再每滑一屏就重建 DOM + 重新解码一遍缩略图；开关侧边栏同理。
     *
     * 返回的条目**尚未插入文档树**：调用方必须先 append 再让它贴缩略图 ——
     * `_set_sidebar_thumbnail_src` 内部用 replaceWith 把 canvas 换成 img，
     * 游离节点上 replaceWith 是空操作。
     */
    _sidebar_acquire_item(pages, i) {
        const active = i === this.page_manager.current_index;
        const item_h = this._sidebar_item_height_for(pages[i]);
        let item = this._sidebar_item_cache.get(i);
        if (item) {
            // 页码可能在建项后变化（翻页/滚动）—— 高亮按实时页码刷新
            item.classList.toggle('active', active);
            // 页尺寸可能是后来回填的：每次复用都按最新宽高比刷新高度
            item.style.height = `${item_h}px`;
            return item;
        }
        item = this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index);
        item.style.height = `${item_h}px`;
        this._sidebar_item_cache.set(i, item);
        this._prune_sidebar_item_cache();
        return item;
    }

    /** 条目已在文档树里后调用：命中缩略图缓存就立即回贴，省掉一次 IO 往返 */
    _sidebar_apply_cached_thumb(item, i) {
        if (!item || item.dataset.thumb_src) return;
        const cached = this._sidebar_thumbnail_cache.get(i);
        if (!cached) return;
        this._set_sidebar_thumbnail_src(item.querySelector('.dr-page-sidebar-thumb'), i, cached);
        item.dataset.thumb_src = '1';
    }

    /** 作废旧朝向/旧文档的缩略图与条目缓存（旋转、关闭文档、重建侧边栏） */
    _release_sidebar_items() {
        // 后台预取一并取消：换文档/旋转后旧窗口的预取已无意义
        this._cancel_sidebar_thumb_prefetch();
        // 旧朝向/旧文档的在途缩略图必须作废：它们稍后 resolve 时会往已移除的
        // 条目节点上画，且位图已经申请好了——黑窗的那一类竞态就发生在这里。
        this._sidebar_thumb_reset();
        this._sidebar_item_cache.clear();
        // 虚拟窗口按代号判断是否需要重建：缓存清空后旧窗口里的条目
        // 可能还带着旧朝向，下一次滚动必须强制重来。
        this._sidebar_gen++;
        this._release_sidebar_thumbnail_cache();
    }

    /**
     * 缩略图加载的唯一入队口。所有来源（活动页优先、IntersectionObserver、
     * 无 IO 兜底、失败重试）都必须走这里，由 _sidebar_thumb_drain 串行消费。
     * 同页去重：条目复用/重复 observe 不会让同一页栅格化两遍。
     */
    _sidebar_thumb_enqueue(page_index, img, prefetch = false) {
        if (!img || !Number.isInteger(page_index)) return;
        // 懒加载队列必须只装「用户还会看到的页」：已滚出虚拟窗口的节点从 DOM 移除，
        // 已缓存/已渲染的页没必要再排。先清理再入队，避免队列被永远不会消费的页撑满。
        // 后台预取用的是游离 canvas（不在 DOM 上），不能按 isConnected 拒绝。
        if (!prefetch && (!img.isConnected || img.dataset.rendered === 'true')) return;
        // 这里不能再按 cancelled 标记拒绝入队：标记要等旧渲染在 drain 的 finally
        // 里才清，而期间 IntersectionObserver 不会再次触发（节点仍 intersecting）。
        // 用户快速滚回同一页时那一项就被静默丢掉，缩略图永久空白，直到再次滚出/滚入。
        // 重复请求由 worker 的 coalesce_key('thumb:N') 合流：新请求会取消旧的，安全。
        if (this._sidebar_thumb_queued.has(page_index)) return;
        const page = this.page_manager.pages_list[page_index];
        if (!page) return;
        if (this._sidebar_thumbnail_cache.has(page_index)) return;
        this._sidebar_thumb_prune();
        this._sidebar_thumb_queued.add(page_index);
        this._sidebar_thumb_queue.push({ page_index, img, page, gen: this._sidebar_thumb_gen, prefetch });
        this._sidebar_thumb_drain();
    }

    /** 队列项是否失效：预取项没有 DOM 节点，改按「是否还在预取窗口」判断。 */
    _sidebar_thumb_item_stale(it) {
        if (it.gen !== this._sidebar_thumb_gen) return true;
        if (this.page_manager.pages_list[it.page_index] !== it.page) return true;
        if (this._sidebar_thumbnail_cache.has(it.page_index)) return true;
        if (it.prefetch) {
            return !!(this._sidebar_prefetch_window &&
                !this._sidebar_prefetch_window.has(it.page_index));
        }
        const root = this._sidebar_thumb_root;
        const in_root = (img) => !root || !root.isConnected || root.contains(img);
        return !it.img.isConnected || !in_root(it.img);
    }

    /**
     * 队列及时清理：滚动/翻页后虚拟窗口会移走条目节点，旧队列项若继续等着被消费，
     * 就会白发一串渲染（位图/GPU 纹理申请后又被丢）。这里在每次入队前把已失效的
     * 项摘掉；正在渲染的那一项如果也失效，直接取消 worker 侧请求并标记作废。
     */
    _sidebar_thumb_prune() {
        // 1) 队列里的旧项：节点已脱离侧边栏、页对象已换、已有结果 → 出队
        for (let i = this._sidebar_thumb_queue.length - 1; i >= 0; i--) {
            const it = this._sidebar_thumb_queue[i];
            if (this._sidebar_thumb_item_stale(it)) {
                this._sidebar_thumb_queue.splice(i, 1);
                this._sidebar_thumb_queued.delete(it.page_index);
            }
        }
        // 2) 正在渲染的项：用户已经滚走/侧边栏关了/旋转了 → 取消在途渲染
        const active = this._sidebar_thumb_active;
        if (active && this._sidebar_thumb_item_stale(active)) {
            this._sidebar_thumb_cancel_render(active.page_index, active.page);
        }
    }

    /**
     * 离场不能立刻撤销：快速滚动时条目会反复进出预加载带，立刻取消会让 worker
     * 一直在「取消 → 重排」之间抖动，反而更慢。给一个延迟缓冲，期间再次进入
     * 视口就撤销这次取消；超时后仍在场外才真正摘队列/取消在途渲染。
     */
    _sidebar_thumb_defer_cancel(page_index, img) {
        if (!img) return;
        this._sidebar_thumb_cancel_defer(img); // 同一节点多次离场，以最后一次为准
        const gen = this._sidebar_thumb_gen;
        const timer = setTimeout(() => {
            this._sidebar_thumb_exit_timers.delete(img);
            if (gen !== this._sidebar_thumb_gen) return; // 关/换/旋转已由 reset 处理
            this._sidebar_thumb_cancel_queued(page_index, img);
        }, 500);
        this._sidebar_thumb_exit_timers.set(img, timer);
    }

    /** 重新进入视口：撤销待执行的离场取消 */
    _sidebar_thumb_cancel_defer(img) {
        const timer = this._sidebar_thumb_exit_timers.get(img);
        if (timer) {
            clearTimeout(timer);
            this._sidebar_thumb_exit_timers.delete(img);
        }
    }

    /** 按页 + 节点摘掉队列项；正在渲染的同页同节点一并取消 */
    _sidebar_thumb_cancel_queued(page_index, img) {
        for (let i = this._sidebar_thumb_queue.length - 1; i >= 0; i--) {
            const it = this._sidebar_thumb_queue[i];
            if (it.page_index === page_index && (!img || it.img === img)) {
                this._sidebar_thumb_queue.splice(i, 1);
                this._sidebar_thumb_queued.delete(it.page_index);
            }
        }
        const active = this._sidebar_thumb_active;
        if (active && active.page_index === page_index && (!img || active.img === img)) {
            this._sidebar_thumb_cancel_render(page_index, active.page);
        }
    }

    /** 作废一页在途缩略图：render-worker 侧发 cancel，结果到达后丢弃位图、不写 DOM */
    _sidebar_thumb_cancel_render(page_index, page) {
        if (!Number.isInteger(page_index)) return;
        this._sidebar_thumb_cancelled.add(page_index);
        if (!page) page = this.page_manager.pages_list[page_index];
        const host = this._render_host;
        if (page && host && host.available && typeof host.cancel_thumb === 'function') {
            try { host.cancel_thumb(page.page_num); } catch (_) {}
        }
    }

    /** 单飞消费：同一时刻只有一条缩略图渲染链在跑（canvas/bitmap/toBlob 不并发） */
    async _sidebar_thumb_drain() {
        if (this._sidebar_thumb_draining) return;
        this._sidebar_thumb_draining = true;
        try {
            while (this._sidebar_thumb_queue.length > 0) {
                // prune 只在该次入队时跑过；drain 期间条目又可能滚走，故这里也判一次
                this._sidebar_thumb_prune();
                if (this._sidebar_thumb_queue.length === 0) break;
                const item = this._sidebar_thumb_queue.shift();
                this._sidebar_thumb_active = item;
                try {
                    // 不再按 cancelled 标记跳过：该标记可能是上一条同页请求留下的，
                    // 新入队的这一项应当照常渲染（旧请求已被 coalesce_key 取消）。
                    await this._load_page_sidebar_thumbnail(item.page_index, item.img);
                } catch (_) {
                    // _load 内部已区分取消/失败并清理加载态，这里只保证队列继续走
                } finally {
                    this._sidebar_thumb_queued.delete(item.page_index);
                    // 被取消的页结果已丢弃；清标记，允许它下次滚回来重新入队
                    this._sidebar_thumb_cancelled.delete(item.page_index);
                    if (this._sidebar_thumb_active === item) this._sidebar_thumb_active = null;
                }
                // 后台预取让出主线程：每页之间等一个空闲期，连续 20 页也不会
                // 把主线程占满（用户输入/翻页始终优先）。在用户可见的加载路径上
                // 不加这段，避免给正常缩略图显示增加延迟。
                if (item.prefetch && this._sidebar_thumb_queue.length > 0) {
                    await new Promise(r => window.requestIdleCallback
                        ? window.requestIdleCallback(r, { timeout: 50 })
                        : setTimeout(r, 0));
                }
            }
        } finally {
            this._sidebar_thumb_draining = false;
        }
        // drain 期间可能又有新项入队（失败重试），继续排空
        if (this._sidebar_thumb_queue.length > 0) this._sidebar_thumb_drain();
    }

    /** 生命周期重置：作废旧代号与去重集合，取消在途渲染，防止位图写回已移除的 DOM */
    _sidebar_thumb_reset() {
        // 只增代号、清去重集合；旧项留在队列里由 prune/drain 按代号逐条跳过。
        // 不能在 reset 里直接清空队列：旋转后新侧边栏会立刻入队，若此刻旧
        // drain 还在 await，一次清空会把新项也一起清掉（缩略图永不加载）。
        this._sidebar_thumb_gen++;
        this._sidebar_thumb_queued.clear();
        for (const timer of this._sidebar_thumb_exit_timers.values()) clearTimeout(timer);
        this._sidebar_thumb_exit_timers.clear();
        const active = this._sidebar_thumb_active;
        if (active) this._sidebar_thumb_cancel_render(active.page_index, active.page);
    }

    /**
     * 后台预取缩略图：侧边栏没打开时也按当前页 ±NAV_PRERENDER_DISTANCE
     * 逐步把缩略图渲染进缓存，打开侧边栏即可直接命中，不再从零栅格化。
     *
     * 全部走 _sidebar_thumb_enqueue 的单飞队列（同一时刻只有一条渲染链），
     * 空闲时每轮最多入队 4 页；缩略图走独立车道只吃余量槽位，不抢正文渲染。
     */
    _schedule_sidebar_thumb_prefetch() {
        if (!this.is_open || this._sidebar_prefetch_idle !== null) return;
        if (document.getElementById('drPageSidebar')) return; // 已打开：交给正常加载流程
        const run = () => {
            this._sidebar_prefetch_idle = null;
            this._pump_sidebar_thumb_prefetch();
        };
        this._sidebar_prefetch_idle = window.requestIdleCallback
            ? window.requestIdleCallback(run, { timeout: 1000 })
            : setTimeout(run, 200);
    }

    _cancel_sidebar_thumb_prefetch() {
        if (this._sidebar_prefetch_idle === null) return;
        if (window.cancelIdleCallback) window.cancelIdleCallback(this._sidebar_prefetch_idle);
        else clearTimeout(this._sidebar_prefetch_idle);
        this._sidebar_prefetch_idle = null;
    }

    _pump_sidebar_thumb_prefetch() {
        if (!this.is_open || document.getElementById('drPageSidebar')) return;
        // 后台预取只在渲染线程可用时做：没有 worker 时宁可不预取，
        // 也不把 20 页缩略图栅格化压到主线程上（那会挤占正常操作）。
        if (!this._render_host?.available) return;
        const pages = this.page_manager?.pages_list || [];
        const center = this.active_page_index;
        if (center < 0 || pages.length === 0) return;

        // 窗口与翻页预加载同源：±NAV_PRERENDER_DISTANCE
        const win = new Set();
        for (let d = -NAV_PRERENDER_DISTANCE; d <= NAV_PRERENDER_DISTANCE; d++) {
            const i = center + d;
            if (i >= 0 && i < pages.length) win.add(i);
        }
        this._sidebar_prefetch_window = win;

        // 由近到远收集候选：只预取 PDF 页（图片页缩略图本来就有现成 src）
        const candidates = [];
        for (let d = 0; d <= NAV_PRERENDER_DISTANCE; d++) {
            for (const i of d === 0 ? [center] : [center - d, center + d]) {
                if (!win.has(i)) continue;
                const page = pages[i];
                if (!page || page.render_mode !== 'pdfjs') continue;
                if (this._sidebar_thumbnail_cache.has(i) || this._sidebar_thumb_queued.has(i)) continue;
                candidates.push(i);
            }
        }

        let budget = 4;
        for (const i of candidates) {
            if (budget <= 0) break;
            budget--;
            const canvas = document.createElement('canvas');
            canvas.className = 'dr-page-sidebar-thumb dr-page-sidebar-pdf-thumb is-loading';
            canvas.dataset.page = String(i);
            // 游离 canvas 没有布局宽度：显式给出与真实条目一致的栅格化宽度
            canvas.dataset.cssW = String(SIDEBAR_THUMB_MAX_W);
            this._sidebar_thumb_enqueue(i, canvas, true);
        }
        if (candidates.length > 4) this._schedule_sidebar_thumb_prefetch();
    }

    _setup_page_sidebar_thumbnail_loading(content) {        this._sidebar_thumb_root = content;
        const unloaded_imgs = Array.from(content.querySelectorAll('.dr-page-sidebar-thumb.is-loading'));
        if (unloaded_imgs.length === 0) return;

        // 优先加载当前活动页的缩略图。
        // 不再把「正文可见页」拉进来：那是正文正在栅格化的页，侧边栏缩略图
        // 跟它们抢同一个渲染线程只会拖慢首屏；其余条目由下方 IntersectionObserver
        // 按侧边栏自身视口加载（root 是 content）。
        const priority_imgs = unloaded_imgs
            .filter(img => parseInt(img.dataset.page) === this.active_page_index)
            .sort((a, b) => {
                const ai = parseInt(a.dataset.page);
                const bi = parseInt(b.dataset.page);
                return Math.abs(ai - this.active_page_index) - Math.abs(bi - this.active_page_index);
            });

        // 所有来源统一走 _sidebar_thumb_enqueue（单飞串行队列）。
        // 老代码这里还有一个闭包版 load_next（max_concurrent=1），但下面的
        // observer 回调直接调 _load_page_sidebar_thumbnail，把那条限流整个绕过：
        // 200px margin 内十来个条目同时起渲染链 → 位图/画布/GPU 纹理并发申请，
        // 偶发黑窗。现在优先级只决定入队顺序，不再决定并发度。
        for (const img of priority_imgs) {
            this._sidebar_thumb_enqueue(parseInt(img.dataset.page), img);
        }

        const deferred_imgs = unloaded_imgs.filter(img => !priority_imgs.includes(img));
        if (deferred_imgs.length === 0) return;

        if (!window.IntersectionObserver) {
            // 不支持 IntersectionObserver 时同样入队（先前是直接并发调 8 个）
            deferred_imgs.slice(0, 8).forEach(img => {
                this._sidebar_thumb_enqueue(parseInt(img.dataset.page), img);
            });
            return;
        }

        // observer 只建一次：滚动重绘会反复走到这里，每次 new 一个再 disconnect
        // 是老的高频分配来源（条目复用以���，待加载的图已经很少，更不该为此重建）。
        // 唯一必须重建的情况是滚动容器换了（侧边栏关掉再打开是新的 content）。
        if (!this._thumbnail_observer || this._thumbnail_observer_root !== content) {
            this._thumbnail_observer?.disconnect();
            this._thumbnail_observer_root = content;
            // 使用IntersectionObserver加载可见区域的缩略图
            this._thumbnail_observer = new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    const img = entry.target;
                    const page_index = parseInt(img.dataset.page);
                    if (!entry.isIntersecting) {
                        // 滚出「视口 + 前后预留带」的页用户短期不会再看到，但**不立刻**
                        // 取消：快速滚动会反复进出边界，立刻撤销会让 worker 在
                        // 取消↔重排之间抖动。延迟 500ms 再摘队列/取消在途渲染；
                        // 期间重新进入就由下面的分支撤销这次延迟。
                        // 不能在 intersect 时 unobserve —— 那样收不到离场事件。
                        this._sidebar_thumb_defer_cancel(page_index, img);
                        continue;
                    }
                    this._sidebar_thumb_cancel_defer(img); // 回来了，撤销待执行的取消
                    // 入队而不是直接渲染：一批 entry 可能同时十几个 intersecting，
                    // 直接调会瞬间叠起十几条渲染链（黑窗的根因）。
                    this._sidebar_thumb_enqueue(page_index, img);
                }
            }, {
                root: content,
                // 前后各留一页多的余量：用户来回滚一小段时条目始终算「在场」，
                // 不会刚出视口就被排进取消流程（配合上面的 500ms 时间缓冲）。
                rootMargin: '480px 0px',
                threshold: 0.01
            });
        }

        deferred_imgs.forEach(img => this._thumbnail_observer.observe(img));
    }

    async _load_page_sidebar_thumbnail(page_index, img) {
        const page = this.page_manager.pages_list[page_index];
        if (!page || !img) return;

        // 检查缓存
        if (this._sidebar_thumbnail_cache.has(page_index)) {
            const cached_url = this._sidebar_thumbnail_cache.get(page_index);
            this._set_sidebar_thumbnail_src(img, page_index, cached_url);
            return;
        }

        if (page.render_mode === 'pdfjs') {
            if (img.dataset.rendered === 'true') return;
            if (page.sidebar_thumbnail_loading) return;

            page.sidebar_thumbnail_loading = true;
            try {
                await this._render_page_sidebar_pdf_thumbnail(page_index, img);
                page._thumb_retry = 0;
            } catch (error) {
                // 队列清理主动取消：用户已经滚走，不要重试（否则每 1.2s 又排一次，
                // 队列永远清不干净）；直接清加载态，等真正滚回来再入队。
                if (this._sidebar_thumb_cancelled.has(page_index)) {
                    img.classList.remove('is-loading');
                    img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
                    return;
                }
                // 快速滚动时缩略图渲染被取消属预期，静默处理
                if (error?.name !== 'RenderingCancelledException') {
                    console.error(`渲染 PDF 缩略图 ${page_index + 1} 失败:`, error);
                } else {
                    // 渲染线程预渲染队列拥挤时缩略图请求可能被降级丢弃
                    // （is_prerender 队列超限丢最旧）：有限次延迟重试，
                    // 避免快速滚侧边栏后留下永久空白缩略图
                    page._thumb_retry = (page._thumb_retry || 0) + 1;
                    if (page._thumb_retry <= 3) {
                        const gen = this._sidebar_thumb_gen;
                        setTimeout(() => {
                            if (gen !== this._sidebar_thumb_gen) return; // 关/换/旋转后不再重试
                            if (!this._sidebar_thumbnail_cache.has(page_index) &&
                                this.page_manager.pages_list[page_index] === page &&
                                img.isConnected) {
                                // 重试同样入队：直接调会让取消重试与 observer 新条目叠加并发
                                this._sidebar_thumb_enqueue(page_index, img);
                            }
                        }, 1200);
                        return; // finally 会清 loading 标志，重试自行重置
                    }
                }
                // 失败时移除加载态，避免无限 shimmer 动画常驻消耗 GPU
                img.classList.remove('is-loading');
                img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
            } finally {
                page.sidebar_thumbnail_loading = false;
            }
            return;
        }

        const existing_src = page.image_url || page.thumbnail_url;
        if (existing_src) {
            this._set_sidebar_thumbnail_src(img, page_index, existing_src);
            return;
        }
        if (page.sidebar_thumbnail_loading) return;

        page.sidebar_thumbnail_loading = true;
        try {
            await this._load_pdf_page(page_index);
            const loaded_src = page.image_url || page.thumbnail_url;
            if (loaded_src) {
                this._update_page_sidebar_thumbnail(page_index, loaded_src);
            }
        } catch (error) {
            console.error(`加载侧边栏原图 ${page_index + 1} 失败:`, error);
            // 失败时移除加载态，避免无限 shimmer 动画常驻消耗 GPU
            img.classList.remove('is-loading');
            img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
        } finally {
            page.sidebar_thumbnail_loading = false;
        }
    }

    async _render_page_sidebar_pdf_thumbnail(page_index, canvas) {
        const page = this.page_manager.pages_list[page_index];
        const folder = this._get_active_folder();
        if (!page || !folder?.pdfDoc || !canvas || canvas.tagName !== 'CANVAS') return;

        // 检查缓存
        if (this._sidebar_thumbnail_cache.has(page_index)) {
            const cached_url = this._sidebar_thumbnail_cache.get(page_index);
            this._set_sidebar_thumbnail_src(canvas, page_index, cached_url);
            return;
        }

        // —— 优先：渲染线程路径 ——
        // 缩略图的 getPage + 栅格化整条管线原本跑在主线程（打开侧边栏时
        // 每页 24~45ms 的栅格化全落主线程）。渲染线程已持有该文档
        // （ensure_document 按文档身份记忆，零额外拷贝），缩略图复用之：
        // is_prerender 档 = 队尾派发、不抢占可见页渲染、队列有上限。
        // 主线程只剩小画布 drawImage + toBlob（~1ms）。
        const worker_host = (this._render_host && this._render_host.available)
            ? this._render_host
            : await this._ensure_render_host();
        if (worker_host) {
            const opened = await worker_host.ensure_document(folder.pdfDoc);
            if (opened) {
                const render_gen = this._sidebar_thumb_gen;
                let bitmap = null; // 任何路径拿到位图后都必须在 finally 里 close
                try {
                    const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
                        Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || 180)));
                    const dpr = this._sidebar_thumb_dpr();
                    // coalesce_key：缩略图是独立消费方，不能与正文共用按页合流记录
                    // （共用时它会取消正文可见页的在途渲染，而那个取消无人重试 → 空白）。
                    // lane:'thumb' 让它进宿主的缩略图专用车道（只吃余量槽位），
                    // 侧边栏图片渲染不再与正文抢渲染槽位。
                    const res = await worker_host.render(
                        page.page_num, css_w, dpr, true, this._page_rotation,
                        { coalesce_key: 'thumb', lane: 'thumb' });
                    bitmap = res?.bitmap || null;
                    // 渲染期间关了侧边栏 / 换了文档 / 旋转了：位图直接丢弃，
                    // 不再申请画布 backing store，也不往已移除的 DOM 上画。
                    if (render_gen !== this._sidebar_thumb_gen) return;
                    // 渲染期间缓存已被其他路径填充：直接用缓存，丢弃位图
                    if (this._sidebar_thumbnail_cache.has(page_index)) {
                        this._set_sidebar_thumbnail_src(canvas, page_index, this._sidebar_thumbnail_cache.get(page_index));
                        return;
                    }
                    // 降分辨率：默认 1x（calc_ui_dpr(1,1)），不随屏幕 DPR 翻倍（那是
                    // 4 倍像素）；「缩略图高清」开启时 2x 超采样。框的比例跟页面自身
                    // 宽高比一致，显示由 CSS 放大。
                    const aspect = page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
                    const css_h = Math.round(css_w / aspect);
                    const canvas_w = Math.ceil(css_w * dpr);
                    const canvas_h = Math.ceil(css_h * dpr);
                    canvas.width = canvas_w;
                    canvas.height = canvas_h;
                    canvas.style.width = '100%';
                    canvas.style.height = '100%';
                    const ctx = canvas.getContext('2d', { alpha: false });
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.fillStyle = '#fff';
                    ctx.fillRect(0, 0, canvas_w, canvas_h);
                    // 位图（页面原始比例）等比装入同比例框，正常情况正好铺满
                    if (res.width > 0 && res.height > 0) {
                        const fit = Math.min(canvas_w / res.width, canvas_h / res.height);
                        const dw = Math.max(1, Math.round(res.width * fit));
                        const dh = Math.max(1, Math.round(res.height * fit));
                        ctx.drawImage(bitmap,
                            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);
                    }
                    const blob_url = await new Promise(resolve => {
                        canvas.toBlob(blob => {
                            resolve(blob ? URL.createObjectURL(blob) : null);
                        }, 'image/jpeg', 0.7);
                    });
                    if (blob_url) {
                        this._sidebar_thumbnail_cache.set(page_index, blob_url);
                        this._sidebar_thumbnail_cache_evict();
                        this._set_sidebar_thumbnail_src(canvas, page_index, blob_url);
                    } else {
                        canvas.dataset.rendered = 'true';
                        canvas.classList.remove('is-loading');
                        canvas.closest('.dr-page-sidebar-item')?.classList.remove('loading');
                    }
                    return;
                } catch (err) {
                    if (err?.name === 'RenderingCancelledException') {
                        throw err; // 取消属预期路径，交给上层统一吞掉
                    }
                    console.warn('[DocumentReader] 缩略图渲染线程失败，回退主线程:', err);
                } finally {
                    // 位图只在这里释放：resolve 后任何异常/提前 return（缓存命中、
                    // 代号变更、drawImage/toBlob 抛错）都不会再漏 ImageBitmap。
                    // 漏一个位图就少释放一份 GPU 纹理，攒够几个足以把渲染进程拖崩。
                    if (bitmap) {
                        try { bitmap.close(); } catch (_) {}
                        bitmap = null;
                    }
                }
            }
        }

        // —— 回退：主线程 pdf.js 渲染路径（渲染线程不可用/失败时） ——
        let pdf_page = this._pdf_page_cache.get(page_index);
        if (!pdf_page) {
            pdf_page = await folder.pdfDoc.getPage(page.page_num);
            this._pdf_page_cache.set(page_index, pdf_page);
            this._pdf_page_cache_evict();
        }
        try {
            // 与整页渲染同一口径：有效旋转 = /Rotate + 用户旋转（见 _page_view_rot）。
            // 少了 /Rotate，缩略图会和正文朝向不一致——正文倒的页缩略图却是正的。
            const rot = this._page_view_rot(pdf_page);
            const base_viewport = pdf_page.getViewport({ scale: 1, rotation: rot });
            // 与渲染线程路径同口径：宽封顶 + 页面自身比例 + 默认 1x / 高清 2x（见模块顶部常量）
            const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
                Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || 180)));
            const aspect = page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
            const css_h = Math.round(css_w / aspect);
            const dpr = this._sidebar_thumb_dpr();
            const canvas_w = Math.ceil(css_w * dpr);
            const canvas_h = Math.ceil(css_h * dpr);
            const page_scale = Math.min(canvas_w / base_viewport.width, canvas_h / base_viewport.height);
            const viewport = pdf_page.getViewport({ scale: page_scale, rotation: rot });
            const offset_x = Math.round((canvas_w - viewport.width) / 2);
            const offset_y = Math.round((canvas_h - viewport.height) / 2);

            canvas.width = canvas_w;
            canvas.height = canvas_h;
            canvas.style.width = '100%';
            canvas.style.height = '100%';

            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, canvas_w, canvas_h);

            // annotationMode 显式给 0（DISABLE）：缩略图不需要批注图形，省掉进
            // operator list 的那部分工作。
            // ⚠️ 它**挡不住** "AnnotationBorderStyle.setWidth" 告警刷屏：
            // pdf.js 6.5.438 的 worker getOperatorList 无条件
            // `await Promise.all([S, this._parsedAnnotations, q])` 解析整页 /Annots，
            // annotationMode 只决定图形是否进 list。真正的闸门是 verbosity
            // （见 main.js 的 PDFJS_VERBOSITY）。
            const task = pdf_page.render({
                canvasContext: ctx,
                viewport,
                transform: [1, 0, 0, 1, offset_x, offset_y],
                annotationMode: 0
            });
            // 与主线程整页渲染同口径：缩略图任务同样可能被取消（换文档时
            // pdfDoc.destroy() 会 cancel 该页所有在途任务，宿主侧也可能提前放弃）。
            // 创建后立刻挂 noop catch 消除 "Uncaught (in promise)"；下方 await
            // 仍收到取消异常，交给 _load_page_sidebar_thumbnail 的清理分支。
            const thumb_promise = task.promise;
            thumb_promise.catch(() => {});
            await thumb_promise;

            // 将渲染结果转换为blob URL并缓存
            const blob_url = await new Promise(resolve => {
                canvas.toBlob(blob => {
                    if (blob) {
                        resolve(URL.createObjectURL(blob));
                    } else {
                        resolve(null);
                    }
                }, 'image/jpeg', 0.7);
            });

            if (blob_url) {
                this._sidebar_thumbnail_cache.set(page_index, blob_url);
                this._sidebar_thumbnail_cache_evict();
                // 使用缓存的blob URL替换canvas
                this._set_sidebar_thumbnail_src(canvas, page_index, blob_url);
            } else {
                canvas.dataset.rendered = 'true';
                canvas.classList.remove('is-loading');
                canvas.closest('.dr-page-sidebar-item')?.classList.remove('loading');
            }
        } finally {
            // 只在非缓存页 cleanup（缓存页保持内部数据就绪）
            if (!this._pdf_page_cache.has(page_index)) {
                pdf_page.cleanup?.();
            }
        }
    }

    _update_page_sidebar_thumbnail(page_index, src) {
        if (!src) return;
        // 可能在 DOM 里的（当前窗口内）
        let img = document.querySelector(`#drPageSidebar .dr-page-sidebar-thumb[data-page="${page_index}"]`);
        // 已滚出窗口：条目仍在 DOM 缓存里，一并回贴 —— 否则滚回来时明明有缓存
        // 却要重排一遍渲染（白缩略图 + 二次栅格化）
        if (!img) {
            const cached_item = this._sidebar_item_cache.get(page_index);
            if (cached_item) img = cached_item.querySelector('.dr-page-sidebar-thumb');
        }
        if (!img) return;
        this._set_sidebar_thumbnail_src(img, page_index, src);
        img.closest('.dr-page-sidebar-item')?.setAttribute('data-thumb_src', '1');
    }

    _set_sidebar_thumbnail_src(thumb_el, page_index, src) {
        if (!thumb_el || !src) return;
        // 缩略图已经就位：不再观察这个节点（条目复用/替换后 observer 不该继续持有它）
        this._thumbnail_observer?.unobserve(thumb_el);
        let img = thumb_el;
        if (thumb_el.tagName !== 'IMG') {
            img = document.createElement('img');
            img.className = 'dr-page-sidebar-thumb';
            img.dataset.page = page_index;
            img.alt = `第 ${page_index + 1} 页`;
            img.loading = 'lazy';
            thumb_el.replaceWith(img);
        }
        img.src = src;
        img.classList.remove('is-loading');
        img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
    }

    _release_sidebar_thumbnail_cache() {
        // 释放所有缓存的blob URL
        for (const blob_url of this._sidebar_thumbnail_cache.values()) {
            if (blob_url && blob_url.startsWith('blob:')) {
                URL.revokeObjectURL(blob_url);
            }
        }
        this._sidebar_thumbnail_cache.clear();
    }

    /** LRU 驱逐：超出上限时撤销最旧缩略图的 blob URL */
    _sidebar_thumbnail_cache_evict() {
        while (this._sidebar_thumbnail_cache.size > this._sidebar_thumbnail_cache_max) {
            const oldest_key = this._sidebar_thumbnail_cache.keys().next().value;
            const blob_url = this._sidebar_thumbnail_cache.get(oldest_key);
            if (blob_url && blob_url.startsWith('blob:')) {
                URL.revokeObjectURL(blob_url);
            }
            this._sidebar_thumbnail_cache.delete(oldest_key);
        }
    }

    // ====== 缩放与 LOD ======

    /** 计算平移边界：缩放后内容是否超出视口，决定可拖动范围 */
    _dr_update_move_bound() {
        if (!this._zoom_wrapper || !this._scroll_container) return;
        const wrapper = this._zoom_wrapper;
        const container = this._scroll_container;
        const mb = this.dr_move_bound;
        const s = this.dr_scale;

// 读 DOM 布局属性（container.clientWidth/clientHeight 等）。
        //
        // 调用方是「捏合缩放逐次 delta」与 `_dr_apply_scale`（滚轮缩放、惯性收尾、
        // resize），**不是**惯性滑行逐帧 —— 惯性 tick 只调 _dr_update_canvas_position，
        // 用的是上一次算好的边界。所以这里的节流目标是 60~120Hz 的捏合/滚轮路径。
        //
        // 旧实现用 `now - _dr_mb_dom_time > 16` 做节流，注释写着「每帧最多读一次」，
        // 但这些路径的回调间隔本身就是 ~16.7ms，永远 > 16 → **该缓存从不命中**，
        // 每次都固定 3 次强制布局读（clientWidth ×2 + clientHeight）。意图对，实现错。
        //
        // 改为按「几何是否真的变了」失效：这几个取值只随容器尺寸 / 页面布局变化，
        // 与逐帧位移无关，两条变化源都有明确的代码入口（_invalidate_page_positions
        // 与 reader resize 轻量通道），由它们置脏即可。500ms 只是给未登记路径的
        // 兜底重读上限（2 次/秒），远低于原来的每次一读；真出现陈旧也会在半秒内
        // 自愈，且只影响贴边钳制，不改变运动轨迹。
        const now = performance.now();
        if (!this._dr_mb_dom_cache || this._dr_mb_dom_dirty ||
            now - this._dr_mb_dom_time > 500) {
            this._dr_mb_dom_dirty = false;
            // 内容高度/宽度用权威布局值，不依赖 wrapper.scrollHeight：
            // flex 容器 + 绝对定位子项下 scrollHeight 可能不撑满显式 height（浏览器实现相关），
            // 会让移动边界被错误 clamp 到初始懒建窗口（≈±K 页），表现为"只能在前几页滑动、
            // 无法翻到下一页"。_page_positions.total 由 _compute_page_layout 按全文档页坐标算好，
            // 与 DOM/CSS 是否正确渲染无关，移动范围始终是完整文档。
            const pos = this._page_positions;
            const content_total = (pos && isFinite(pos.total) && pos.total > 0) ? pos.total : wrapper.scrollHeight;
            const content_w = this._get_page_base_width() || wrapper.scrollWidth;
            this._dr_mb_dom_cache = {
                cw: content_w,
                ch: content_total,
                vw: container.clientWidth,
                vh: container.clientHeight
            };
            this._dr_mb_dom_time = now;
        }
        const { cw: content_w, ch: content_h, vw: viewport_w, vh: viewport_h } = this._dr_mb_dom_cache;

        const needRecompute = this._dr_mb_cache_cw !== content_w ||
            this._dr_mb_cache_ch !== content_h ||
            this._dr_mb_cache_vw !== viewport_w ||
            this._dr_mb_cache_vh !== viewport_h;
        if (needRecompute) {
            this._dr_mb_cache_cw = content_w;
            this._dr_mb_cache_ch = content_h;
            this._dr_mb_cache_vw = viewport_w;
            this._dr_mb_cache_vh = viewport_h;
        }
        // scale 每帧变化时仍需重算 bounds，但跳过 DOM 读取（数学计算极快）

        // X 方向：内容 + padding 始终居中
        const bounded_w = content_w * s;
        if (bounded_w >= viewport_w) {
            mb.min_x = -(bounded_w - viewport_w);
            mb.max_x = 0;
        } else {
            mb.min_x = (viewport_w - bounded_w) / 2;
            mb.max_x = (viewport_w - bounded_w) / 2;
        }

        // Y 方向
        const bounded_h = content_h * s;
        if (bounded_h >= viewport_h) {
            mb.min_y = -(bounded_h - viewport_h);
            mb.max_y = 0;
        } else {
            mb.min_y = (viewport_h - bounded_h) / 2;
            mb.max_y = (viewport_h - bounded_h) / 2;
        }
    }

    /** 将 canvas_x/y 钳制在 move_bound 内 */
    _dr_update_canvas_position() {
        const eps = 0.001;
        const mb = this.dr_move_bound;
        this.dr_canvas_x = Math.max(mb.min_x - eps, Math.min(mb.max_x + eps, this.dr_canvas_x));
        this.dr_canvas_y = Math.max(mb.min_y - eps, Math.min(mb.max_y + eps, this.dr_canvas_y));
    }

    /** 仅同步 transform（无 LOD 更新，用于高频拖拽）
     *  @param {boolean} impulse - 冲量位移（程序化翻页 / 窗口 resize / Ctrl+0 重置）。
     *   这些路径会连续调用本方法，但它们**不是手势**：既无手指输入也无惯性。
     *   若按「缩放未变 = 平移手势帧」的旧判据一律续期渲染暂停窗口，程序化翻页
     *   会给自己设 120ms 渲染暂停 + 把渲染线程限流到 1 并发 + 武装 170ms 恢复
     *   定时器——点「下一页」后目标页至少 290ms 内不启动任何全清渲染（只剩 0.5x
*   模糊占位），连按几下则暂停窗口持续续期、一直停在模糊态。冲量路径传
 *   true 后这些操作恢复为「立即按目标清晰度渲染」。
 *   仅缩放的分支另有 ResolutionController.mark_interaction() 冻结，本参数不影响。 */
    _dr_sync_transform(impulse = false) {
        if (!this._zoom_wrapper) return;
        // 仅缩放标记交互：冻结的目的是"缩放中目标 DPR 每帧都在变"；
        // 纯平移不冻结，平移中新进入视野的瓦片按可见块立即补齐分辨率
        if (this._dr_last_transform.scale !== this.dr_scale) {
            window.ResolutionController?.mark_interaction();
        } else if (!impulse) {
            // 纯平移也要冻结瓦片 DPR 重建：平移期间每帧调 update_visible_tile_dpr
            // 走完整 DPR 决策（含强制布局），而瓦片升级在滑行中本无意义。
            window.ResolutionController?.mark_interaction();
            // 纯平移手势帧（含惯性滚动）：续期渲染暂停窗口，渲染让路给合成
            this._dr_mark_render_gesture();
        }
        this._zoom_wrapper.style.transform = 'translate3d(' + this.dr_canvas_x + 'px, ' + this.dr_canvas_y + 'px, 0) scale(' + this.dr_scale + ')';
        this._dr_last_transform.x = this.dr_canvas_x;
        this._dr_last_transform.y = this.dr_canvas_y;
        this._dr_last_transform.scale = this.dr_scale;
        this._dr_transform_changed = true;
    }

    /** rAF 节流版 sync_transform：合并多帧调用，每帧最多一次 DOM 写入 */
    _dr_sync_transform_schedule(x, y, scale) {
        this._dr_pending_transform = { x, y, scale };
        if (this._dr_transform_raf_id === null) {
            this._dr_transform_raf_id = requestAnimationFrame(() => {
                const pt = this._dr_pending_transform;
                this._dr_pending_transform = null;
                this._dr_transform_raf_id = null;
                if (pt && this._zoom_wrapper) {
                    // 仅缩放标记交互（理由同 _dr_sync_transform）
                    if (this._dr_last_transform.scale !== pt.scale) {
                        window.ResolutionController?.mark_interaction();
                    } else {
                        // 纯平移帧同样冻结瓦片 DPR 重建（理由同 _dr_sync_transform）
                        window.ResolutionController?.mark_interaction();
                        // 纯平移帧（触摸拖拽）：续期渲染暂停窗口
                        this._dr_mark_render_gesture();
                    }
                    this._zoom_wrapper.style.transform = 'translate3d(' + pt.x + 'px, ' + pt.y + 'px, 0) scale(' + pt.scale + ')';
                    this._dr_last_transform.x = pt.x;
                    this._dr_last_transform.y = pt.y;
                    this._dr_last_transform.scale = pt.scale;
                    this._dr_transform_changed = true;
                    // 平移中同步刷新可见性：新进入视口的页立即触发 _on_page_visible
                    // 建瓦片（_on_page_visible 对已初始化页有 is_tiles_initialized 守卫，
                    // 仅新可见页有开销）。缩放进行中跳过，避免与缩放结束批量刷新冲突。
                    if (!this._dr_is_zooming) {
                        // transform 仍逐帧写（合成层平滑），但几何扫描/瓦片 DPR
                        // 与惯性路径统一限频到 ~33ms：60Hz 扫描会让快滑每帧都付
                        // 全量扫描 + 遍历所有带瓦片页的开销。
                        const vt = performance.now();
                        if (vt - (this._dr_drag_vis_t || 0) < 33) return;
                        this._dr_drag_vis_t = vt;
                        this._check_page_visibility();
                        // 平移中新进入视野的瓦片按可见块立即补齐 DPR
                        //（缩放结束路径由 _dr_set_zooming 的批量刷新负责）
                        for (const i of this._pages_with_tiles) {
                            const pd = this.page_manager.pages_list[i];
                            if (pd && pd.is_visible && pd.tile_renderer) {
                                pd.tile_renderer.update_visible_tile_dpr(this.dr_scale, false, true);
                            }
                        }
                    }
                }
            });
        }
    }

    /** 应用当前缩放比到 wrapper transform + TileRenderer LOD
     *  @param {boolean} impulse - 冲量位移，透传给 _dr_sync_transform（见其注释）。
     *   拖拽/惯性/滚轮/捏合等真实手势路径保持默认 false。 */
    _dr_apply_scale(impulse = false) {
        const s = this.dr_scale;
        this.dr_cached_inv_scale = 1 / s;

        // 使 overlay 缓存失效
        if (this.batch_draw) {
            if (this.batch_draw?.overlay) this.batch_draw.overlay.invalidate_transform();
        }

        this._dr_update_move_bound();
        this._dr_update_canvas_position();
        this._dr_sync_transform(impulse);

        // 缩放进行中跳过 tile DPR 更新和可见页重绘，由缩放结束后批量刷新
        if (this._dr_is_zooming) return;

        // 仅遍历已初始化 tile 的页面（跳过无 tile 页面，200+ 页文档性能提升显著）
        for (const i of this._pages_with_tiles) {
            const pd = this.page_manager.pages_list[i];
            if (pd && (pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) {
                pd.tile_renderer.update_visible_tile_dpr(s, false, true);
            }
        }

        // 更新 active 页面的 overlay 尺寸（getBoundingClientRect 已包含 transform 缩放）
        if (this.active_page_index >= 0) {
            this._update_overlay_size(this.active_page_index);
        }

        // 缩放/平移后检查页面可见性（已优化为纯数学计算，不触发每页布局）
        this._check_page_visibility();
    }

    /** 标记缩放进行中，延迟 300ms 后触发批量重绘 */
    _dr_set_zooming() {
        // 手势期渲染暂停：续期静默期限 + 限流渲染线程 + 武装恢复定时器
        this._dr_mark_render_gesture();
        if (!this._dr_is_zooming) {
            this._dr_is_zooming = true;
            if (this.batch_draw) {
                this.batch_draw.overlay.hide();
            }
        }
        if (this._zoom_complete_timer !== null) clearTimeout(this._zoom_complete_timer);
        this._zoom_complete_timer = setTimeout(() => {
            this._zoom_complete_timer = null;
            this._dr_is_zooming = false;
            if (this.batch_draw) {
                // 缩放结束后按统一控制器重算 overlay DPR 再恢复显示
                this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);
                this.batch_draw.overlay.show();
            }
            // 缩放结束后批量重绘可见页 + 更新 tile DPR
            this._check_page_visibility();
            // 先回贴手势期挂起的渲染结果（此时静默窗口已过，同步回贴；
            // 否则 _dr_commit_pending 守卫会挡住下方批量刷新）
            this._dr_flush_deferred_commits();
            this._render_host?.set_throttled?.(false);
            for (const i of this._pages_with_tiles) {
                const pd = this.page_manager.pages_list[i];
                if (pd && (pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) {
                    pd.tile_renderer?.update_visible_tile_dpr(this.dr_scale, false, true);
                }
            }
            // PDF 背景：按新缩放刷新可见页分辨率（非强制；守卫过滤参数未变化的页）。
            // 派发顺序 = 活动页最先：worker 队列是 unshift 插队（后调用先派发），
            // 因此按「距活动页由远到近」发起，让活动页最后入队、最先渲染——
            // 频繁缩放后用户视线所在页立即升清，边缘页随后跟上
            {
                const pages = this.page_manager.pages_list;
                const lo = Math.max(0, this.active_page_index - this._image_keep_distance);
                const hi = Math.min(pages.length - 1, this.active_page_index + this._image_keep_distance);
                const cands = [];
                for (let i = lo; i <= hi; i++) {
                    const pd = pages[i];
                    if (pd?.is_visible && pd.render_mode === 'pdfjs') cands.push(i);
                }
                cands.sort((a, b) =>
                    Math.abs(b - this.active_page_index) - Math.abs(a - this.active_page_index));
                for (const i of cands) {
                    this._render_pdf_page_direct(i);
                }
            }
        }, 150);
    }

    /** 撤销、翻页等操作应强制立即重绘，取消缩放延迟 */
    _dr_cancel_zoom_debounce() {
        if (this._zoom_complete_timer !== null) {
            clearTimeout(this._zoom_complete_timer);
            this._zoom_complete_timer = null;
        }
        // 因缩放而隐藏的 overlay 需在此恢复，否则触控捏合（取消 150ms 定时器）
        // 后 overlay 会永久保持 hidden，导致之后书写无实时预览
        if (this._dr_is_zooming) {
        this._dr_is_zooming = false;
            if (this.batch_draw) {
                this.batch_draw.overlay.show();
            }
            // 捏合被取消（翻页/撤销等强制路径）：挂起的渲染结果与暂停窗口
            // 一并收尾，否则 _dr_commit_pending 守卫会让页面滞留在旧画面
            this._render_pause_until = 0;
            this._render_host?.set_throttled?.(false);
            this._dr_flush_deferred_commits();
        }
    }
    _dr_enable_smooth_transform() {
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
            this._smooth_transform_timeout_id = null;
        }
        if (this._zoom_wrapper) {
            this._zoom_wrapper.classList.add('smooth-transform');
        }
    }

    /**
     * 开启工具栏翻页的滑动动画。
     *
     * 必须在 _scroll_to_page **之前**调用：翻页路径整段无 await（transform
     * 在同一同步块内写完），类与 duration 就位后这次写入才会被 CSS 过渡接手。
     * 位移本身由合成器插值，主线程照样去渲染目标页。
     *
     * ⚠️ 落点必须补扫可见性：动画期间没有任何 rAF 写入合成器，坐标是 CSS
     * 插值出来的，t≈0 时那次扫描按旧位置判定可见页 —— 和 overscroll 回弹
     * 同一个坑（动画结束时新可见的页仍是 hidden 记录、随后被虚拟化卸载，
     * 表现为「翻页后文档少一截」）。_dr_transform_changed 也要强制置脏，
     * 否则复用的是 t≈0 的过期容器矩形。
     */
    _dr_flip_animate_start() {
        const w = this._zoom_wrapper;
        if (!w) return;
        // 连点翻页：动画中途改目标，CSS 过渡会从当前插值位置继续，视觉连续
        this._dr_flip_animate_cancel();
        this._dr_enable_smooth_transform();
        w.style.transitionDuration = this._dr_flip_anim_ms + 'ms';
        this._dr_flip_anim_timer = setTimeout(() => {
            this._dr_flip_anim_timer = null;
            w.style.transitionDuration = '';
            this._dr_schedule_disable_smooth_transform();
            this._dr_transform_changed = true;
            this._check_page_visibility();
        }, this._dr_flip_anim_ms);
    }

    /**
     * 取消翻页动画：清掉 duration（否则后续逐帧写出的 transform 会被过渡
     * 拖延一整个动画时长）与落点定时器。
     *
     * 用户中途介入（拖拽 / 滚轮 / 捏合 / 惯性）必须走这里，否则手势会被
     * 一个已失效的动画时长拖成橡皮糖。
     */
    _dr_flip_animate_cancel() {
        if (this._dr_flip_anim_timer !== null) {
            clearTimeout(this._dr_flip_anim_timer);
            this._dr_flip_anim_timer = null;
        }
        if (this._zoom_wrapper) this._zoom_wrapper.style.transitionDuration = '';
    }

    /** 延迟移除 will-change: transform（交互结束后 150ms 释放 GPU 资源） */
    _dr_schedule_disable_smooth_transform() {
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
        }
        this._smooth_transform_timeout_id = setTimeout(() => {
            this._smooth_transform_timeout_id = null;
            if (this._zoom_wrapper) {
                this._zoom_wrapper.classList.remove('smooth-transform');
            }
        }, 150);
    }

    // ====== 惯性系统 ======

    _dr_cancel_momentum() {
        this._dr_momentum_active = false;
        if (this._dr_momentum_raf !== null) {
            cancelAnimationFrame(this._dr_momentum_raf);
            this._dr_momentum_raf = null;
        }
    }

    /**
     * 起笔前把所有「延后到未来」的视图运动一次性收敛到终态。
     *
     * 惯性收尾刻意延后到 requestIdleCallback（最迟 500ms），避免末帧做重活；
     * 但用户在这之前落笔，_dr_apply_scale() 就会在笔画进行中重新钳制位置、
     * 写 transform、清覆盖层并刷新瓦片 —— 笔迹坐标按起笔时的 rect 折算，
     * 画布一动就整体错位，那次重活又正好压在书写帧上（表现为顿挫）。
     * 同理 transform 的 rAF 排队若晚于起笔落地，会把画布写回旧位置。
     * 这里无条件取消两类延后回调并把当前状态立即写入 DOM；与小黑板的
     * _bb_snap_smooth_transform 同口径。
     */
    _dr_snap_deferred_motion() {
        this._dr_cancel_momentum();
        // 起笔即接管：翻页动画的 duration 一并清掉（书写期间 transform 逐帧
        // 在动会让笔画坐标整体错位，且被拖延的写入晚于起笔落地）
        this._dr_flip_animate_cancel();
        if (this._dr_momentum_final_id !== null) {
            if (window.cancelIdleCallback) window.cancelIdleCallback(this._dr_momentum_final_id);
            this._dr_momentum_final_id = null;
            // 收尾中的位置钳制现在就做；瓦片/可见性重活不在起笔帧里做。
            this._dr_update_move_bound();
            this._dr_update_canvas_position();
        }
        if (this._dr_transform_raf_id !== null) {
            cancelAnimationFrame(this._dr_transform_raf_id);
            this._dr_transform_raf_id = null;
            this._dr_pending_transform = null;
        }
        this.dr_cached_inv_scale = 1 / (this.dr_scale || 1);
        this._dr_sync_transform(true);
        this.batch_draw?.overlay?.invalidate_transform();
    }

    _dr_start_momentum() {
        if (window.DRAW_CONFIG && !window.DRAW_CONFIG.momentumEnabled) return;
        // 双指手势默认不触发惯性；仅「批注模式 + 用户显式开启
        // pinchMomentumEnabled」时例外。移动模式双指不受影响（保持无惯性）。
        if (this._dr_multi_touch_active) {
            const pinch_ok = this.draw_mode !== 'move' &&
                window.DRAW_CONFIG?.pinchMomentumEnabled === true;
            if (!pinch_ok) return;
        }
        // 手指松开前已停顿（>120ms 无位移）：旧速度不再代表手势意图，不触发惯性
        if (this._dr_last_move_time !== null && performance.now() - this._dr_last_move_time > 120) {
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            this._dr_schedule_disable_smooth_transform();
            this._check_page_visibility();
            return;
        }
        this._dr_cancel_momentum();
        if (this._dr_momentum_raf !== null) return;
        this._dr_momentum_active = true;
        // 预渲染泵必须停：它的停机条件是「距上次滚动 > 200ms」，而 _dr_last_scroll_t
        // 只由 _check_page_visibility() 推进——惯性期不再调用它（见 _dr_momentum_tick），
        // 于是时间戳立刻陈旧，泵却仍会再跑最多 200ms。这段时间里它按**早已失效**的
        // active_page_index / _dr_scroll_dir 派发预渲染：既抢走了渲染线程带宽
        // （正是滑行最需要带宽的时候），又大概率渲染了用户正在滑离的页。
        this._dr_stop_prerender_pump();
        this._dr_momentum_last_ts = null;   // 首帧用参考帧长
        this._dr_momentum_vis_t = 0;
        this._dr_momentum_raf = requestAnimationFrame(() => this._dr_momentum_tick());
    }

    _dr_momentum_tick() {
        const now = performance.now();
        const dt = this._dr_momentum_last_ts === null
            ? 16.7
            : Math.min(64, Math.max(1, now - this._dr_momentum_last_ts));
        this._dr_momentum_last_ts = now;

        // 指数衰减、帧率无关：每 16.7ms 保留 94%（≈3.7/s），猛甩约滑行 1s、轻抛约 0.6s
        const friction = Math.pow(0.94, dt / 16.7);
        let vx = this._dr_gesture_vx * friction;
        let vy = this._dr_gesture_vy * friction;
        this._dr_gesture_vx = vx;
        this._dr_gesture_vy = vy;

        // 位移同样按 dt 缩放（速度单位是「每 16.7ms 的像素」）
        const step = dt / 16.7;
        const prevX = this.dr_canvas_x;
        const prevY = this.dr_canvas_y;
        this.dr_canvas_x += vx * step;
        this.dr_canvas_y += vy * step;

        this._dr_update_canvas_position();

        // 边界碰撞处理：速度归零（防止贴边滑行）
        if (this.dr_canvas_x === prevX && vx !== 0) {
            this._dr_gesture_vx = 0;
            vx = 0;
        }
        if (this.dr_canvas_y === prevY && vy !== 0) {
            this._dr_gesture_vy = 0;
            vy = 0;
        }

        if (Math.abs(vx) > 0.5 || Math.abs(vy) > 0.5) {
            this._dr_sync_transform();
            // 惯性期也要刷新可见性，且必须限频。
            //
            // 旧实现整段惯性只写 transform：滑入视口的页一个都不挂载 → 滑行中
            // 是一段空白（用户读作「卡」），等 doFinal 里 _dr_apply_scale() 才
            // 一次性补挂全部新可见页 —— 那一下才是真正的顿挫所在；而且
            // _dr_last_scroll_t / _dr_scroll_dir 全程不推进，停手瞬间会被
            // 判定成「刚发生过大幅滚动」，让补扫按移动中的宽窗口再跑一遍。
            //
            // 限频到 ~33ms（滑动比拖拽快，每帧都扫会平白多花扫描），
            // 且落在手势期：_render_pdf_page_direct 在 _dr_renders_paused() 下
            // 对非占位渲染直接 return，重的栅格化仍被推迟到停手后统一补扫，
            // 这里只付几何扫描 + 骨架挂载 + 0.5x 占位（占位按设计豁免手势门控，
            // 正是它让滑行中的前缘页立刻有内容）。
            if (now - this._dr_momentum_vis_t >= 33) {
                this._dr_momentum_vis_t = now;
                this._check_page_visibility();
            }
            this._dr_momentum_raf = requestAnimationFrame(() => this._dr_momentum_tick());
        } else {
            this._dr_momentum_raf = null;
            // 延迟重量操作到浏览器空闲时，避免最后一帧 jank
            const doFinal = () => {
                this._dr_momentum_final_id = null;
                this._dr_momentum_active = false;
                // 这是离散的滑行落点（等同程序化翻页的冲量），不是新手势。
                // 若用默认 impulse=false，_dr_sync_transform 会续期渲染暂停并把
                // worker 重新限流到 1 并发——rIC 最迟 500ms 才到，恰好把刚在
                // resume 启动的全速渲染再次推后 ~170ms，用户读作「滑完还糊半秒」。
                this._dr_apply_scale(true);
                this._dr_schedule_disable_smooth_transform();
                // _dr_apply_scale 内部已按新几何重算边界并刷可见性；只有仍在
                // 缩放态时它会提前 return，才需要这里补一次（否则是重复全量扫描）
                if (this._dr_is_zooming) this._check_page_visibility();
            };
            if (window.requestIdleCallback) {
                this._dr_momentum_final_id = window.requestIdleCallback(doFinal, { timeout: 500 }) ?? null;
            } else {
                doFinal();
            }
        }
    }

    /**
     * 双指惯性速度：两根手指**分别**取样、各自平滑，再取平均。
     *
     * 不用画布位置：缩放时画布会因锚点变化而移动，纯缩放松手后也会被甩出去。
     * 分别取样保留了每根手指自己的速度：两指同向平移时平均就是平移速度；
     * 两指反向张开时互相抵消；一指静止时平均值恰好是中点速度。
     */
    _dr_update_pinch_velocity(f0, f1) {
        const now = performance.now();
        const dt = now - this._dr_last_move_time;
        this._dr_last_move_time = now;

        const last0 = this._dr_pinch_last0 || (this._dr_pinch_last0 = { x: f0.x, y: f0.y });
        const last1 = this._dr_pinch_last1 || (this._dr_pinch_last1 = { x: f1.x, y: f1.y });
        const dx0 = f0.x - last0.x, dy0 = f0.y - last0.y;
        const dx1 = f1.x - last1.x, dy1 = f1.y - last1.y;
        last0.x = f0.x; last0.y = f0.y;
        last1.x = f1.x; last1.y = f1.y;

        // 停顿 >200ms（拖住不动再继续）：旧速度作废，从零重新估计
        if (!(dt > 0) || dt > 200) {
            this._dr_pinch_v0x = 0; this._dr_pinch_v0y = 0;
            this._dr_pinch_v1x = 0; this._dr_pinch_v1y = 0;
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            return;
        }

        // 与单指同一套归一化：折算成「每 16.7ms 的位移」再做指数平滑
        const k = 16.7 / dt;
        const alpha = 0.5;
        this._dr_pinch_v0x = this._dr_pinch_v0x * (1 - alpha) + dx0 * k * alpha;
        this._dr_pinch_v0y = this._dr_pinch_v0y * (1 - alpha) + dy0 * k * alpha;
        this._dr_pinch_v1x = this._dr_pinch_v1x * (1 - alpha) + dx1 * k * alpha;
        this._dr_pinch_v1y = this._dr_pinch_v1y * (1 - alpha) + dy1 * k * alpha;

        // 两指速度取平均作为惯性速度
        this._dr_gesture_vx = (this._dr_pinch_v0x + this._dr_pinch_v1x) / 2;
        this._dr_gesture_vy = (this._dr_pinch_v0y + this._dr_pinch_v1y) / 2;
    }

    _dr_update_gesture_velocity() {
        const now = performance.now();
        const dt = now - this._dr_last_move_time;
        this._dr_last_move_time = now;
        const dx = this.dr_canvas_x - this._dr_last_canvas_x;
        const dy = this.dr_canvas_y - this._dr_last_canvas_y;
        this._dr_last_canvas_x = this.dr_canvas_x;
        this._dr_last_canvas_y = this.dr_canvas_y;
        // 停顿 >200ms（拖住不动再继续）：旧速度作废，从零重新估计
        if (!(dt > 0) || dt > 200) {
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            return;
        }
        // 事件频率归一化：折算成「每 16.7ms 的位移」，鼠标/触屏/手写笔事件率不同但手感一致
        const k = 16.7 / dt;
        const alpha = 0.5;
        this._dr_gesture_vx = this._dr_gesture_vx * (1 - alpha) + dx * k * alpha;
        this._dr_gesture_vy = this._dr_gesture_vy * (1 - alpha) + dy * k * alpha;
    }

    /** 滚轮缩放（以鼠标位置为中心，rAF 节流重计算） */
    _dr_handle_wheel(e) {
        if (!this.is_open) return;
        if (this.is_drawing) return;

        if (e.ctrlKey) {
            // Ctrl+滚轮 = 缩放
            e.preventDefault();

            const max_s = this.dr_max_scale;
            const min_s = this.dr_min_scale;
            const delta = e.deltaY > 0 ? -0.15 : 0.15;
            const new_s = Math.max(min_s, Math.min(max_s, this.dr_scale + delta));

            if (new_s !== this.dr_scale) {
                // 手势期渲染暂停（缩放全程由 _dr_is_zooming 门控，
                // 此处续期静默期限并限流渲染线程）
                this._dr_mark_render_gesture();
                const old_s = this.dr_scale;
                const ratio = new_s / old_s;

                if (!this._cached_container_rect) this._ensure_container_rect();
                const container_rect = this._cached_container_rect;
                const mouse_x = e.clientX - container_rect.left;
                const mouse_y = e.clientY - container_rect.top;

                this.dr_canvas_x = mouse_x - (mouse_x - this.dr_canvas_x) * ratio;
                this.dr_canvas_y = mouse_y - (mouse_y - this.dr_canvas_y) * ratio;
                this.dr_scale = new_s;
                this.dr_cached_inv_scale = 1 / new_s;
                if (this.batch_draw) {
                    if (this.batch_draw?.overlay) this.batch_draw.overlay.invalidate_transform();
                }

                this._dr_enable_smooth_transform();
                this._dr_set_zooming();

                if (this._wheel_raf_id !== null) {
                    cancelAnimationFrame(this._wheel_raf_id);
                }
                this._wheel_raf_id = requestAnimationFrame(() => {
                    this._wheel_raf_id = null;
                    this._dr_apply_scale();
                    this._dr_schedule_disable_smooth_transform();
                });
            }
        } else {
            // 普通滚轮 = 上下平移（clamp 由 rAF 中 _dr_apply_scale 处理，避免同步布局）
            e.preventDefault();
            // 手势期渲染暂停：平移期间新页渲染与结果提交全部挂起
            this._dr_mark_render_gesture();
            const scroll_speed = 2;
            this.dr_canvas_y -= e.deltaY * scroll_speed;

            this._dr_enable_smooth_transform();
            if (this._wheel_raf_id !== null) {
                cancelAnimationFrame(this._wheel_raf_id);
            }
            this._wheel_raf_id = requestAnimationFrame(() => {
                this._wheel_raf_id = null;
                this._dr_apply_scale();
                this._dr_schedule_disable_smooth_transform();
            });
        }
    }

    // ====== 按钮状态 ======

    _update_button_status() {
        const btn = this._el_undo_btn || document.getElementById('drBtnUndo');
        if (btn) btn.disabled = !history_validate_undo();
        const redo_btn = this._el_redo_btn || document.getElementById('drBtnRedo');
        if (redo_btn) redo_btn.disabled = !history_validate_redo();
    }
}

const documentReaderManager = new DocumentReaderManager();
window.documentReaderManager = documentReaderManager;
export default documentReaderManager;
