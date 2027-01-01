/**
 * 文档阅读器 · 模块级常量与纯函数
 *
 * 从 document_reader.js 原样搬出（纯搬家，无逻辑改动）：
 * 渲染 DPR 阶梯/位图上限、性能档位表、虚拟化与预加载窗口、侧边栏尺寸、
 * 批注手势死区、栅格化宽度上限的纯函数。
 */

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
export const PDF_DPR_LADDER = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8];

export function _pdf_quantize_render_dpr(d) {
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
export function _pdf_quantize_render_dpr_floor(d) {
    for (let i = PDF_DPR_LADDER.length - 1; i >= 0; i--) {
        const r = PDF_DPR_LADDER[i];
        if (r <= d + 1e-6) return r;
    }
    return PDF_DPR_LADDER[0];
}

/**
 * 帧缓冲硬上限（Chromium 的真实行为：超过它的画布不会抛异常，内容永远是黑的）。
 * 单边 16384 设备像素、总面积 2^28。
 *
 * 为什么页面栅格化需要这一道：页面位图宽 = css_w × dpr，高 = 宽 ÷ 页宽高比。
 * 8K 视口 css_w=7648 时 A4（0.707）在 dpr 1 是 7648×10823 = 82.8M px（远低于
 * 上限），但一枚 2.2:1 的长页（aspect 0.45）在 dpr 1 就是 17,000 高 > 16384，
 * 拿到黑画布且控制台干净。正常比例页在现有 DPR 下永远不会触发本上限，
 * 它只兜住「极端比例 × 大视口」这种会静默黑屏的组合。
 */
export const PDF_FB_MAX_DIM = 16384;
export const PDF_FB_MAX_PIXELS = 268435456; // 2^28

/**
 * 把渲染 DPR 夹到帧缓冲硬上限之内（宽、高、面积三者同时满足）。
 * @param {number} css_w - 页面 CSS 宽
 * @param {number} aspect - 页宽高比（w/h）
 * @param {number} dpr - 已由阶梯/位图宽上限/运动期上限决定的目标 DPR
 * @returns {number} 不超过硬上限的 DPR（可能低于 DPR 阶梯最低档：
 *   阶梯是清晰度/稳定性的量化，硬上限是画布存在与否，后者优先）
 */
export function _pdf_hard_limit_dpr(css_w, aspect, dpr) {
    if (!(css_w > 0) || !(dpr > 0)) return dpr;
    const a = (aspect > 0 && isFinite(aspect)) ? aspect : 0.70710678;
    // 设备像素宽 = css_w*dpr，高 = 宽/a
    //   宽 ≤ MAX_DIM            → dpr ≤ MAX_DIM / css_w
    //   高 ≤ MAX_DIM            → dpr ≤ MAX_DIM * a / css_w
    //   宽*高 ≤ MAX_PIXELS      → dpr ≤ sqrt(MAX_PIXELS * a) / css_w
    const cap = Math.min(
        PDF_FB_MAX_DIM / css_w,
        PDF_FB_MAX_DIM * a / css_w,
        Math.sqrt(PDF_FB_MAX_PIXELS * a) / css_w);
    // 0.999：渲染尺寸是 ceil(viewport)，恰好等于上限时一次浮点进位就会 +1 px
    return Math.min(dpr, cap * 0.999);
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
export const PDF_RASTER_MAX_DEV_W_DEFAULT = 2048;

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
export const PDF_RASTER_ZOOM_HEADROOM = 2;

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
export const SIDEBAR_THUMB_MAX_W = 280;
// 条目内容区宽 = 侧边栏 300 - 内容内边距 16 - 左右边框 4 = 280（与栅格化上限同值）
export const SIDEBAR_ITEM_CONTENT_W = 280;
export const SIDEBAR_ITEM_GAP = 6;                       // 与 .dr-page-sidebar-content 的 gap 同步
export const SIDEBAR_ITEM_MIN_H = 96;                    // 极宽页面（长横幅）不至于缩成一条线
export const SIDEBAR_ITEM_MAX_H = 720;                   // 极高页面（长卷轴）不至于一格吃掉整个侧边栏
export const SIDEBAR_ITEM_DEFAULT_ASPECT = 0.70710678;   // 尺寸未知时按 A4 竖版兜底
/**
 * 缩略图复用正文位图的面积上限（源面积 / 目标面积）。
 *
 * 复用走的是 imageSmoothingQuality='high' 的高质量下采样：mipmap 成本 ∝
 * **源**像素，而目标画布固定只有十几万像素，直接矢量渲染的成本与源分辨率无关。
 * 8 倍线性（64 倍面积）以内复用是净赚，再大就该放弃复用去重渲染。
 * 量级参考：1080p 整页 ≈45 倍、1600px 测试位图 ≈33 倍（保持复用）；
 * 4K ≈188 倍、8K ≈855 倍（放弃复用，否则一次 idle 回调就是数秒）。
 */
export const SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO = 64;

/**
 * 翻页预加载窗口：当前页前后各 N 页预先按全量 DPR 栅格化，翻页时直接上屏，
 * 不等翻页发生后才渲染。历史上这里曾是 ±1（为避免一次翻页连带 6 次栅格化、
 * 163MB 位图、~26 帧提交尾巴），但代价是翻到邻页时经常还是白屏/模糊 ——
 * 产品要求改为「前后 10 页直接就绪」，用内存换零等待。
 * 渲染线程宿主仍以 _prerender_queue_max 限制在途数量，不会一口气派发 20 页。
 */
export const NAV_PRERENDER_DISTANCE = 10;

/**
 * 批注模式的两指缩放死区：比移动模式大得多 —— 书写/扶屏时另一只手的轻微
 * 移动不该触发缩放。移动模式（draw_mode='move'）完全不放大死区，
 * 保持「一移动手指就缩放」的即时手感。
 */
export const PINCH_ANNOTATE_TOLERANCE = { mouse: 1, touch: 16, stylus: 4 }; // 默认 PINCH.touch = 8
export const PINCH_ANNOTATE_DEAD_BAND_RATIO = 0.004;  // 默认 0.001（距离比偏离 0.1%）
export const PINCH_ANNOTATE_DEAD_BAND_MID_PX = 2.5;   // 默认 0.75px
export const PINCH_START_DELAY_ANNOTATE_MS = 200;     // 批注模式双指启动延迟，移动模式 0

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
export const DOM_VIRTUALIZE_MIN_PAGES = 100;

/** 连续移动期间禁止挂载视口外 DOM 的静默期（ms）。刻意与渲染暂停窗口
 *  （_render_pause_until = 120ms）分开：那个窗口控制 commit 挂起与渲染并发降级，
 *  动它会牵连整套渲染管线；而挂载门控只想知道「还在不在连续滑动」。 */
export const MOUNT_IDLE_AFTER_MS = 100;

/**
 * 近邻预挂载页数：活动页前后各 N 页在首屏与扫描中主动建好 DOM，
 * 不依赖进入视口才现场 _ensure_page_element（同步建 canvas + 布局是翻页卡顿主源）。
 * 与 wrapper_keep_distance(±50 空壳窗口) 的区别：这里是**真实 DOM**，窗口更窄。
 */
export const PREMOUNT_NEAR_PAGES = 5;
/** 高内存模式：预加载/预挂载窗口的放大倍数（仅内存充裕的电脑主动开启） */
export const HIGH_MEMORY_PRELOAD_MULT = 3;

/** 距文档末尾 ≤ 此页数时，滑动期仍允许挂载（否则滑到最后必然白屏） */
export const MOUNT_TAIL_EXEMPT_PAGES = 4;

/** 距文档末尾 ≤ 此页数时，尾部全部挂载（挂载窗口在文档末端不硬裁剪） */
export const MOUNT_TAIL_KEEP_PAGES = 3;

export const RENDER_PERF_TIERS = {
    low: {
        // 低配清晰度上限（2026-12 上调）：1080p@DPR1 的静止页由 1:1 下限兜底，本就
        // 不糊；真正低于 1:1 的是**放大后**与 HiDPI 屏。这两项只影响位图宽上限/放大
        // 余量，不改变任何内存字段（缓存、池、运动密度保持低配口径）。
        // 正常电脑走 balanced/high，完全不受影响。
        raster_max_dev_w: 1280,     // 仅影响放大上限；1x 由 1:1 下限兜住
        zoom_headroom: 1.5,         // 放大时给 1.5x 余量（位图宽仍受上面的上限约束）
        motion_dpr_max: 0.5,        // 运动期直接用占位密度
        bitmap_cache_bytes: 32 * 1024 * 1024,
        bitmap_cache_entries: 4,
        // 二级（压缩副本）缓存：与 L1 同量纲的独立字节上限。低配必须小，
        // 它只是「回访窗口」的补丁，不是第二份整页位图常驻。
        bitmap_l2_bytes: 8 * 1024 * 1024,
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
        // 池是**硬上限**（无「至少保留一块」例外）：单块画布超过本值时就当场归还
        // backing store，宁可池为空也不越界。4K 整页 78MB > 48MB 时热池为空，
        // 想留住刚离场的整页画布只能靠开发者冷备开关（display_canvas_spill_bytes）。
        display_canvas_pool_bytes: 24 * 1024 * 1024,
        display_canvas_pool_count: 2,
        // 显示画布冷备（被热池挤出的画布暂留一块，等下一轮同尺寸取用）。
        // 低配给得更小：它只是「刚离场、马上又要用」的窗口，不是第二份常驻。
        display_canvas_spill_bytes: 32 * 1024 * 1024,
        canvas_budget_bytes: 96 * 1024 * 1024,
        sidebar_thumbnail_cache_max: 12,
    },
    balanced: {
        raster_max_dev_w: 2048,
        zoom_headroom: 1.5,
        motion_dpr_max: 0.75,
        bitmap_cache_bytes: 96 * 1024 * 1024,
        bitmap_cache_entries: 8,
        // L2：PNG 压缩副本。按 4:1 的保守压缩比，32MB ≈ L1 的 1.3 倍有效容量
        // （文本页实际 20:1 以上，扫描页 3~5:1）；再大就接近直接加大 L1 了。
        bitmap_l2_bytes: 48 * 1024 * 1024,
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
        display_canvas_spill_bytes: 128 * 1024 * 1024,
        canvas_budget_bytes: 192 * 1024 * 1024,
        sidebar_thumbnail_cache_max: 24,
    },
    high: {
        raster_max_dev_w: 2560,
        zoom_headroom: 2,            // 2x 放大达屏幕 1:1
        motion_dpr_max: 0.75,
        bitmap_cache_bytes: 128 * 1024 * 1024,
        bitmap_cache_entries: 10,
        // 高配整页位图更大（raster_max_dev_w 2560），L2 同步放大到 48MB。
        bitmap_l2_bytes: 48 * 1024 * 1024,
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
        display_canvas_spill_bytes: 128 * 1024 * 1024,
        canvas_budget_bytes: 256 * 1024 * 1024,
        sidebar_thumbnail_cache_max: 30,
    },
};
export const RENDER_PERF_TIER_NAMES = ['low', 'balanced', 'high'];

/**
 * PDF.js 画布与渲染并发的**全局硬上限**（2026-12-28 用户口径）。
 *
 * 画布口径 = 同一时刻仍持有 backing store 的 PDF 相关画布：正文/占位显示画布、
 * 主线程渲染宿主的整页与临时画布、阅读器临时/显示/冷备池、L2 编码画布、
 * 侧边栏缩略图工作画布，以及预取 worker 内的画布。批注瓦片与全局批注覆盖层
 * 不属于 PDF.js 栅格化产物，不计入本上限（它们由各自的像素预算约束）。
 *
 * 静态分摊（worker 是独立线程，无法与主线程共享一个同步计数器，故按最坏
 * 常驻量分区；两侧各自设闸，合计不超过全局值）：
 *   - 主线程 16：显示宿主在途整页 ≤2 + 宿主临时 ≤4（**纯金丝雀**：显示车道有
 *     96MB 字节硬闸兜底时，临时画布满员只触发孤儿回收+计量、任何尺寸放行——
 *     静态分摊罩不住真实并发持有者（透明组/SMask 跨 chunk 持有 + 回退旁路），
 *     拒绝会级联泄漏同伴画布把车道顶死；2027-01 两次真机事故，见
 *     render-main-host.js `_admit_temp`），阅读器在册整页 ≤4，
 *     临时池/显示池/冷备/L2/侧边栏工作画布共享剩余名额（cache.js 的
 *     `_dr_pdf_canvas_*` 守卫在每次新建前记账，满额先归还池，仍满才拒绝）。
 *   - 预取 worker 4：整页画布池 1 + 在途整页 1（预取车道 `_max_inflight=1`）
 *     + 临时画布 2（render-worker.js 的 WORKER_TEMP_CANVAS_MAX）。
 *
 * **弹性上限（2027-01-01 用户口径）**：常态仍按上表收紧；但存在**未满足的
 * 渲染需求**（宿主排队/在途，或侧边栏缩略图等待）时，主线程分区允许暂时
 * 扩到 `PDF_CANVAS_MAIN_MAX_COUNT_BURST`（全局 32 = 主线程 28 + worker 4），
 * 需求消失后由既有回收收敛回常态 20。实现见 cache.js `_dr_pdf_canvas_max`。
 *
 * 并发口径 = 同时处于栅格化中的页数：显示宿主 2（含侧边栏缩略图车道）
 * + 预取 worker 1 + 阅读器主线程回退 `_RENDER_MAX + 1` ≤ 3 + 侧边栏主线程
 * 回退单飞 1，合计 ≤ 7，永远低于 8。任何一项上调都必须重新核对这个和。
 * 侧边栏打开后：缩略图渲染并行数最多 10（占 20 个 canvas 预算中的 10 个槽位）。
 */
export const PDF_CANVAS_MAX_COUNT = 20;
export const PDF_CANVAS_MAX_COUNT_BURST = 32;
export const PDF_CANVAS_MAIN_MAX_COUNT = 16;
export const PDF_CANVAS_MAIN_MAX_COUNT_BURST = 28;
export const PDF_CANVAS_WORKER_MAX_COUNT = 4;
export const PDF_RENDER_MAX_CONCURRENCY = 8;
export const PDF_RENDER_DISPLAY_MAX_INFLIGHT = 2;
export const PDF_RENDER_PREFETCH_MAX_INFLIGHT = 1;
export const PDF_RENDER_SIDEBAR_MAX_INFLIGHT = 10;
export const PDF_RENDER_SIDEBAR_CANVAS_BUDGET = 10;
/** 阅读器主线程回退的在途上限（_RENDER_MAX 本体；实际闸门为它 + 1）。 */
export const PDF_RENDER_MAIN_FALLBACK_MAX_INFLIGHT = 3;

/**
 * 聚合纹理预算硬上限（字节）。
 *
 * L1 位图、L2 压缩副本、显示画布池、批注瓦片各自有上限，但**总和**没有：
 * 高内存模式 ×3、高压模式 ×4 叠加后可达数 GB 的常驻纹理/共享内存，
 * 低端核显会被系统杀掉 GPU 进程（整窗黑掉）。超过本上限时按比例缩放四项，
 * 保持相对权重不变。
 *
 * 1GB 的依据：v0.5.0 的同类预算合计约 0.2GB 且无黑屏；4K 整页位图 ~78MB，
 * 1GB 仍能容纳多页缓存 + 瓦片，不至于把缓存打到失去意义。
 */
export const TEXTURE_BUDGET_CAP_BYTES = 1024 * 1024 * 1024;

/**
 * 聚合纹理预算的**系统安全上限**（MB）。
 *
 * 设备自动收紧（见 _gpu_texture_budget_auto_mb）后的生效天花板永不超过它，
 * 与 TEXTURE_BUDGET_CAP_BYTES 同值、独立成常量：前端按 MB 计算，Rust 默认值
 * 与设置项也按 MB，两处口径必须一眼可对照。
 */
export const TEXTURE_BUDGET_SYSTEM_CAP_MB = 1024;

/**
 * 按设备自动收紧聚合纹理预算上限（MB，纯函数，便于单测）。
 *
 * 为什么需要它：默认 1GB 上限是按「独显 + 大内存」给的许可证，但 v0.5.0 之后
 * 全文预取 / 预渲染队列 / 零拷贝显示把常驻纹理推高，核显（共享系统内存）机器
 * 在快速滑动时 GPU 进程被系统杀掉 —— 整窗消失、随后恢复但画布全黑（v0.5.0 后
 * 的典型故障形态）。v0.5.0 当时的同类预算合计约 0.2GB 且无黑屏，故核显/低内存
 * 设备的默认上限收紧到 256MB 量级。
 *
 * 判定输入（全部可选，缺失即按「未知」处理）：
 *  - gpuName：WebGL renderer 串或 Win32_VideoController 名称；
 *  - dedicatedVramMB：独显显存（核显的 AdapterRAM 是无效小值，不可信，
 *    故只在判定为独显后才消费它）；
 *  - totalRamMB：系统内存；
 *  - extremeLow：极低配置模式（再压到 128MB）。
 *
 * 规则：
 *  - 软件光栅（swiftshader/llvmpipe）：128MB；
 *  - 核显/共享显存/未知 GPU：256MB（v0.5.0 量级）；
 *  - 独显：按显存比例（÷4，夹在 256–1024），无显存信息保守 512MB；
 *  - 内存 ≤ 8GB：一律再夹到 ≤ 256MB；
 *  - 极低配置：≤ 128MB；
 *  - 最终永不超过 TEXTURE_BUDGET_SYSTEM_CAP_MB。
 *
 * 完全没有设备信息时返回 Infinity（不收紧）：无法判型的机器保持既有行为，
 * 由 apply_perf_tier 的聚合缩放在真正超限时兜底（零回归）。
 */
export function _gpu_texture_budget_auto_mb(info = {}) {
    const raw = String(info.gpuName || '');
    // 探测失败的占位串（"(WebGL 不可用)" / "(探测失败)"）不是 GPU 名称
    const name = (/WebGL|探测失败/i.test(raw) && !/ANGLE/i.test(raw)) ? '' : raw;
    const vramMB = Math.max(0, Number(info.dedicatedVramMB) || 0);
    const ramMB = Math.max(0, Number(info.totalRamMB) || 0);
    if (!name && !(vramMB > 0) && !(ramMB > 0)) return Infinity;
    let mb;
    if (/swiftshader|llvmpipe|software|basic render/i.test(name)) {
        mb = 128;
    } else if (!name || /intel|uhd|iris|hd graphics|radeon.*graphics|vega|apple|adreno|mali|powervr|virtual|vmware|hyper-v|basic/i.test(name)) {
        // 核显 / 共享显存 / 未知：纹理就在系统内存里，与栅格化抢同一条总线
        mb = 256;
    } else {
        // 独显：按显存比例给（÷4），无显存信息保守 512
        mb = vramMB > 0 ? Math.max(256, Math.min(1024, Math.round(vramMB / 4))) : 512;
    }
    if (ramMB > 0 && ramMB <= 8 * 1024) mb = Math.min(mb, 256);
    if (info.extremeLow === true) mb = Math.min(mb, 128);
    return Math.min(mb, TEXTURE_BUDGET_SYSTEM_CAP_MB);
}

/**
 * ===== 极低配置模式（settings.extremeLowSpecMode）=====
 *
 * 独立的覆盖层，**不是第四个档位**：RENDER_PERF_TIERS 仍是三档
 * （low / balanced / high），RENDER_PERF_TIER_NAMES 也不含它。开关打开时由
 * apply_perf_tier 在档位字段之上整体覆盖；关闭时这段覆盖不执行，字段、缓存与
 * 行为与改动前逐项一致。
 *
 * 定位「内存优先」：这是唯一会主动**关闭**功能的配置（L2 压缩缓存、侧边栏
 * 缩略图高清、实验性纯文字直排），且与高内存模式互斥（极低优先，mul 视为 1）。
 * 所有成本参数 ≤ low 档；静止清晰度不降（_pdf_cap_render_dpr 的「不低于 1:1」
 * 下限仍在），只压运动期、预渲染与缓存。
 */
export const EXTREME_LOW_SPEC = {
    raster_max_dev_w: 768,     // 仅影响放大上限；1x 由 1:1 下限兜住
    zoom_headroom: 1,
    motion_dpr_max: 0.4,
    bitmap_cache_bytes: 16 * 1024 * 1024,
    bitmap_cache_entries: 2,
    // 关闭 L2：PNG 编解码本身吃 CPU，且这类机器内存第一。
    // 编码路径在 _bitmap_l2_capture 首行短路；解码调用点在 render.js 由预算守卫短路。
    bitmap_l2_bytes: 0,
    wrapper_keep_distance: 50, // 空壳窗口不分档（见 RENDER_PERF_TIERS 注释）
    image_keep_distance: 4,
    blob_keep_distance: 6,
    prerender_distance: 2,
    prerender_urgent_span: 3,
    render_max: 1,
    canvas_pool_max: 1,
    display_canvas_pool_bytes: 8 * 1024 * 1024,
    display_canvas_pool_count: 1,
    // 关闭冷备：内存第一，被热池挤出的画布当场归还 backing store。
    display_canvas_spill_bytes: 0,
    canvas_budget_bytes: 48 * 1024 * 1024,
    sidebar_thumbnail_cache_max: 6,
};

/** 计算某一缩放级别下的位图宽上限（纯函数，便于单测） */
export function _pdf_raster_limit(base_dev_w, scale, headroom) {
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
export function _pdf_cap_render_dpr(css_w, dpr, max_dev_w) {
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
