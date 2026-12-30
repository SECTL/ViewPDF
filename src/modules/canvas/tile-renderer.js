/**
 * 固定内容尺寸瓦片边长（内容像素）。
 * 网格随画布尺寸动态增删边缘块，已有瓦片的矩形恒定 —— 画布尺寸变化
 * （窗口 resize）不再触发既有内容（笔迹/底图缓存）重光栅化，
 * 这是消除 resize/加载结算冻结的关键（旧 4×4 布局下整帧 ~700ms）。
 */
const TILE_SIZE = 512;
/** 分帧重建：队列剩余不超过该数量时一帧做完，否则每帧至少处理这么多块 */
const TILE_REBUILD_BATCH = 3;
/** 渐进重建泵的单帧时间预算（毫秒）：至少处理 TILE_REBUILD_BATCH 块，
 * 之后在预算内继续，超过立即收手留给下一帧 */
const TILE_REBUILD_FRAME_BUDGET_MS = 6;
/**
 * add_stroke 多瓦片离屏画布的像素上限（约 64MB backing store）。
 * 超过时退回逐瓦片直接渲染：整笔预渲染只省 blit，不省光栅化面积，
 * 为它分配一张上百 MB 的临时画布（DPR=4 的长对角线可达数千万像素）
 * 在低内存设备上得不偿失。逐瓦片路径有笔画 Path2D 缓存兜底，
 * 第一块之后的路径构建是复用的。
 */
const OFFSCREEN_MAX_PIXELS = 16 * 1024 * 1024;
/**
 * 单边硬上限（Chromium）：超过 16384 设备像素时，即使总面积没超，
 * 画布也是黑的。面积守卫单独挡不住这种「一条细长横线跨 33+ 瓦片」的形状：
 * 16896×4 只有 6.7 万像素，却是一张不可用的黑画布，blit 出去整笔消失。
 */
const CANVAS_MAX_SIDE = 16384;
/** 总面积硬上限（Chromium，2^28）。单边不超但面积超时同样是黑画布。 */
const CANVAS_MAX_AREA = 268435456;
/**
 * 单实例常驻瓦片像素的硬上限（字节）。
 *
 * 4K 页（3808×5389 CSS）1x 全网格 = 88 × 512² × 4 ≈ 78.3MiB；8K
 * （7680×4320）1x 全网格 ≈ 126.6MiB。超过这个量级的只可能是 DPR 过供、
 * 底图缓存或画布池滞留，而不是内容本身需要。宿主可用 maxBytes 覆盖
 * （阅读器按档位预算传入，见 layout.js）。
 */
const TILE_BYTES_HARD_MAX = 128 * 1024 * 1024;

/** 一张画布真正占用的 backing store 字节（0 尺寸画布不占）。 */
function canvas_bytes(c) {
    if (!c || !(c.width > 0) || !(c.height > 0)) return 0;
    return c.width * c.height * 4;
}

/**
 * 打开链路探针：只在显式开启时记录（关闭时一次布尔判断）。
 * 瓦片渲染器也会在 node:vm 沙箱里运行，没有 window 时静默。
 */
function _vp_trace(tag, data) {
    try { window.__vpOpenTrace?.mark?.(tag, data); } catch (_) { /* 探针不影响渲染 */ }
}

class TileRenderer {
    /**
     * 诊断总闸（默认关）。控制 diag_content_ratio 是否真的执行
     * ——该方法每块 tile 做一次 getImageData 同步 GPU 回读，页面网格通常
     * 十几到几十块，绝不能留在翻页/落笔等生产路径上（详见该方法注释）。
     * 宿主按 localStorage.drDiag=1 打开。
     */
    static diag_enabled = false;
    constructor(options) {
        this.dirty = new Set();
        this.tileInfos = [];
        this._lastDprUpdateScale = 0;
        this._pendingDpr = null;
        this._rebuildRafId = null;
        this._queuedUpgradeKeys = new Set();
        this._quadtree = null;
        this._baseCaches = new Map();
        this._baseCacheLoadId = 0;
        // 最近一次整体重算底图缓存时的视图缩放与「近期集合」（诊断用，不参与判定）
        this._baseCacheDpr = 0;
        this._baseCacheNear = null;
        this._dprSettleTimerId = null;
        this._DPR_SETTLE_MS = 300;
        this._idleShrinkTimerId = null;
        this._IDLE_SHRINK_MS = 2000;
        this._strokeVersion = 0;
        this._builtStrokeVersion = -1;
        this._strokeIndex = null;
        this._strokeIndexVersion = -1;
        this._dirtyDrainIdleId = null;
        this._destroyed = false;

        // 渐进重建队列：DPR 升级不再一帧内全量 recreate，
        // 否则 16 块画布同时 realloc + 全量重绘必然掉帧，且中间态的
        // 拉伸快照会被合成出去，表现为"先糊一下再变清"。
        this._rebuildQueue = null;
        this._rebuildQueueCursor = 0;
        this._rebuildRafId = null;
        this._rebuildTargetDpr = null;
        // 最近一次已知的视图缩放，供 idle 回收时计算目标 DPR
        this._lastScale = 1;
        // 最近一次视图检查时间（update_visible_tile_dpr 触达），idle 回收避让用
        this._lastCheckAt = 0;
        // 快照画布池：复用 _recreate_tile 的临时 canvas，减少 GC
        this._snapshotPool = [];
        this._SNAPSHOT_POOL_MAX = 3;

        // 诊断钩子：由宿主（阅读器）注入，(event, data) => void；受 drDiag 开关门控
        this.diag_hook = null;

        // 离屏 canvas 池：复用 add_stroke 多 tile 预渲染 canvas，减少 GC 压力
        this._offscreen_pool = [];
        this._OFFSCREEN_POOL_MAX = 2;

        this._strokeHistoryRef = options?.strokeHistoryRef || null;
        this._getVisibleRectFn = options?.getVisibleRect || null;
        this._canvasW = options?.canvasW || null;
        this._canvasH = options?.canvasH || null;
        this._skipBaseCache = options?.skipBaseCache || false;
        // 常驻像素硬上限（字节，0 = 不限制）。默认 TILE_BYTES_HARD_MAX，
        // 宿主可传 maxBytes 覆盖或用 set_byte_budget 在运行时调整。
        this._byteBudget = (Number.isFinite(options?.maxBytes) && options.maxBytes > 0)
            ? options.maxBytes
            : TILE_BYTES_HARD_MAX;
        // 最近一次可见键集合：预算回收用它区分「可见内容」与「可回收」，
        // 绝不在回收路径里同步读布局（getBoundingClientRect）。
        this._lastVisibleKeys = null;
        // 回收重入闩：_recreate_tile / rebuild_tile 内部不得再次触发回收。
        this._enforcingBudget = false;
        // 在途临时画布（快照 / 离屏预渲染）的字节。它们已从池中取出，
        // 若不计入 estimate_bytes，宿主恰好在这一刻采样就会看到偏小的数字。
        this._inflightSnapshotBytes = 0;
        this._inflightOffscreenBytes = 0;
        // 懒分配画布（阅读器的透明批注层显式开启，见 _ensure_tile_canvas）：
        // 空块不申请 backing store。主画布路径不开——那里有整页底图，每块都有内容，
        // 懒分配没有收益，还会改变既有 DOM 结构。
        this._lazyAlloc = options?.lazyCanvasAlloc === true;
        // 宿主可按 localStorage.drDiag=1 打开诊断总闸（影响 diag_content_ratio 的
        // GPU 回读）；默认关，保证生产路径不做回读。
        if (options && options.diagEnabled !== undefined) {
            TileRenderer.diag_enabled = !!options.diagEnabled;
        }

        // 动态网格：init_tiles/resize_grid 按 TILE_SIZE × 画布尺寸生成，
        // 已有瓦片矩形恒定，画布尺寸变化只增删边缘块
        this._gridCols = 0;
        this._gridRows = 0;
        this._tileMap = new Map();
        // 瓦片容器：懒分配画布（_ensure_tile_canvas）要把新画布挂进 DOM。
        // init_tiles / resize_grid 都会刷新它（两者都持有真实容器）。
        this._wrapper = null;
    }

    _get_stroke_history() {
        return this._strokeHistoryRef || window.state.strokeHistory;
    }

    /**
     * 获取 stroke 按原始顺序的索引 Map，带版本缓存。
     * rebuild_tile 中排序需要按原始顺序，但四叉树不保证顺序，
     * 因此建立 stroke → index 映射。缓存避免每次 tile 重建都遍历全部 strokes。
     */
    _get_or_build_stroke_index() {
        const strokes = this._get_stroke_history();
        const version = this._strokeVersion;
        if (this._strokeIndexVersion !== version) {
            this._strokeIndex = new Map();
            for (let i = 0; i < strokes.length; i++) {
                this._strokeIndex.set(strokes[i], i);
            }
            this._strokeIndexVersion = version;
        }
        return this._strokeIndex;
    }

    _get_canvas_w() {
        return Math.max(1, this._canvasW || window.DRAW_CONFIG.canvasW || 1);
    }

    _get_canvas_h() {
        return Math.max(1, this._canvasH || window.DRAW_CONFIG.canvasH || 1);
    }

    /**
     * 把瓦片倍率钳到 Chromium 画布物理上限以内（单边 16384 / 面积 2^28）。
     *
     * 瓦片矩形本身 ≤ 512，正常倍率（≤ 8）远达不到上限；这道闸只防病态输入：
     * 动态分辨率关闭时 static_dpr = min(baseDpr, dprLimit)，而 dprLimit 来自
     * 可导入的配置，一个异常大的值就能让 512 的瓦片变成数万像素的黑画布。
     * 越界时**降低倍率**而不是照常分配：黑画布既不显示内容，又照样占显存。
     *
     * @param {{width:number,height:number}} rect 内容坐标矩形
     * @param {number} dpr 期望倍率
     * @returns {number} 实际可用的倍率（> 0）
     */
    _safe_tile_dpr(rect, dpr) {
        let d = Number(dpr);
        if (!Number.isFinite(d) || d <= 0) d = 1;
        const w = Math.max(1, Number(rect?.width) || 1);
        const h = Math.max(1, Number(rect?.height) || 1);
        d = Math.min(d,
            (CANVAS_MAX_SIDE - 1) / w,
            (CANVAS_MAX_SIDE - 1) / h,
            Math.sqrt(CANVAS_MAX_AREA / (w * h)));
        const fits = (x) => {
            const pw = Math.ceil(w * x), ph = Math.ceil(h * x);
            return pw >= 1 && ph >= 1 && pw < CANVAS_MAX_SIDE && ph < CANVAS_MAX_SIDE &&
                pw * ph <= CANVAS_MAX_AREA;
        };
        // ceil 会让边界处的倍率恰好越界：按 1/64 步长下调（从上限起最多几十轮）。
        while (d > 0 && !fits(d)) d = Math.floor(d * 64) / 64;
        return d > 0 ? d : Math.min(1 / w, 1 / h);
    }

    /**
     * 设置常驻像素硬上限（字节，0 = 不限制）并立即回收超额部分。
     * 宿主（阅读器）按渲染档位的画布预算调用；不设置时用 TILE_BYTES_HARD_MAX。
     */
    set_byte_budget(bytes) {
        this._byteBudget = (Number.isFinite(bytes) && bytes > 0) ? bytes : 0;
        this._enforce_byte_budget();
    }

    get_byte_budget() {
        return this._byteBudget;
    }

    /**
     * 把本实例的常驻像素压到 max_bytes 以内并返回实际释放的字节。
     *
     * 供宿主做**跨页**预算：`all=true` 表示调用方保证该页不可见，全部瓦片
     * 都可回收（回收不读布局）。阅读器在总字节超预算时对最远的不可见页调用。
     */
    reclaim_to(max_bytes, { all = false } = {}) {
        return this._enforce_byte_budget(max_bytes, all);
    }

    _key_is_visible(key, visible) {
        // 可见集未知时按「可见」保守处理：宁可少回收，也不能把用户正在看的内容摘掉。
        if (!visible) return true;
        return visible.has(key);
    }

    /** 整块归还一张瓦片的 backing store（内容可重画，由 dirty 标记驱动重建）。 */
    _release_tile_pixels(info) {
        if (!info?.canvas) return;
        const c = info.canvas;
        c.width = 0;
        c.height = 0;
        if (c.parentNode && typeof c.parentNode.removeChild === 'function') {
            c.parentNode.removeChild(c);
        }
        info.canvas = null;
        info.ctx = null;
        this.dirty.add(info.key);
    }

    /**
     * 硬预算回收：超出上限时按「代价从低到高」逐层释放，直到 estimate_bytes()
     * 回到上限以内。
     *
     *   1. 底图缓存（纯缓存，按需重建）
     *   2. 离屏 / 快照画布池（只是复用，下次再分配）
     *   3. 不可见瓦片：先降 1x，再整块归还（回到视野时补建）
     *
     * 可见瓦片不计入回收：它们是显示所必需的像素，总量受视口面积与
     * _safe_tile_dpr 的物理上限约束，不是「缓存」。跨页回收由宿主整页销毁。
     *
     * @returns {number} 实际释放的字节
     */
    _enforce_byte_budget(limit = null, evictAll = false) {
        if (this._enforcingBudget || this._destroyed) return 0;
        // limit 显式给出时允许 0（= 回收干净）；未给出时用实例预算，0 表示不限制。
        const explicit = (limit !== null && limit !== undefined);
        const cap = explicit ? Math.max(0, Number(limit) || 0) : this._byteBudget;
        if (!explicit && !(cap > 0)) return 0;
        const before = this.estimate_bytes();
        if (before <= cap) return 0;
        this._enforcingBudget = true;
        try {
            // 1) 底图缓存
            for (const key of [...this._baseCaches.keys()]) {
                if (this.estimate_bytes() <= cap) break;
                this._drop_base_cache(key);
            }
            // 2) 画布池
            if (this.estimate_bytes() > cap) this._clear_canvas_pool(this._offscreen_pool);
            if (this.estimate_bytes() > cap) this._clear_canvas_pool(this._snapshotPool);
            // 诊断探针也是保留的 backing store（48×48），回收到底时一并归还；
            // diag_content_ratio 下次调用会按需重建。
            if (this.estimate_bytes() > cap && this._diag_probe) {
                this._diag_probe.width = 0;
                this._diag_probe.height = 0;
                this._diag_probe = null;
            }

            // 3) 不可见瓦片（渐进重建队列里的块先让路：它们正在被原子重建）
            const visible = evictAll ? null : this._lastVisibleKeys;
            const evictable = this.tileInfos.filter((info) => info.canvas &&
                !this._queuedUpgradeKeys.has(info.key) &&
                (evictAll || !this._key_is_visible(info.key, visible)));
            evictable.sort((a, b) => canvas_bytes(b.canvas) - canvas_bytes(a.canvas));
            for (const info of evictable) {
                if (this.estimate_bytes() <= cap) break;
                if (info.dpr > 1) this._recreate_tile(info, 1, false);
            }
            // 仍超限：整块归还不可见瓦片（内容可由 dirty 标记在回到视野时重建，
            // 见 _schedule_dpr_update 的可见脏块补建）。
            for (const info of evictable) {
                if (this.estimate_bytes() <= cap) break;
                this._release_tile_pixels(info);
            }

            // 可见瓦片**不**在这里回收：它们是当前显示的像素，受视口面积与
            // 物理上限约束（见 _safe_tile_dpr），不是缓存。对它们动手的代价是
            // 每次落笔都 shrink→rebuild 一轮，反而把预算回收变成卡顿源。
            // 跨页 OOM 由宿主整页回收（layout 的 _enforce_annotation_canvas_budget
            // 对不可见页调 destroy）。

            // 4) 第 3 步的重建可能又按需补了底图缓存：仍超限时再丢一遍
            //    （缓存层永远排在内容之前）。
            if (this.estimate_bytes() > cap) {
                for (const key of [...this._baseCaches.keys()]) {
                    if (this.estimate_bytes() <= cap) break;
                    this._drop_base_cache(key);
                }
            }
        } finally {
            this._enforcingBudget = false;
        }
        return before - this.estimate_bytes();
    }

    _cancel_dpr_settle() {
        if (this._dprSettleTimerId !== null) {
            clearTimeout(this._dprSettleTimerId);
            this._dprSettleTimerId = null;
        }
    }

    _schedule_dpr_update(scale, force) {
        // 无论走哪条分支都先记录视图缩放：渐进泵的目标漂移检查
        // 以 _lastScale 为准（缩放中冻结分支不改队列，靠此让泵自行中止）
        if (scale != null) this._lastScale = scale;
        // 手势进行中：冻结重建。此时目标 DPR 每帧都在变，重建完立刻作废，
        // 且一帧内 realloc + 全量重绘必然掉帧。推迟到手势结束后再算一次。
        const rc = window.ResolutionController;
        if (!force && rc && rc.is_interacting) {
            // 交互中：只武装一次。本分支会被「每可见页每帧」调用，反复 clear+set
            // 只会不断分配 Timer，而截止时间始终被手势推后（交互不结束就不该算）。
            if (this._dprSettleTimerId === null) {
                this._dprSettleTimerId = setTimeout(() => {
                    this._dprSettleTimerId = null;
                    // 用最新的视图缩放，而不是武装时捕获的旧值。
                    this._schedule_dpr_update(this._lastScale, force);
                }, rc.interaction_remain_ms() + 40);
            }
            return;
        }
        // 现在就要算：在途的延迟轮次已无意义（它记录的 scale 只会更旧）。
        this._cancel_dpr_settle();

        const targetDpr = this._calc_target_dpr(scale);

        // 只扫可见瓦片：dpr 与目标不符（升或降）才触发重建。
        //  - 升级：分辨率不足，补清晰度
        //  - 降级：缩小后目标低于当前 dpr，及时回收，节省显存与合成带宽
        // 不可见瓦片一律不在交互路径处理（不预升级、不重建），
        // 其显存回收由静止后的 idle-shrink 一次性完成。
        const keys = this.get_visible_keys();
        let needChange = false;
        let invisibleOverSupplied = false;
        for (const info of this.tileInfos) {
            // 懒分配：没有画布的块没有像素可重建，DPR 只是「下次分配时的意图」。
            // 记下目标即可，绝不能让它把 needChange 顶成 true：
            // _apply_dpr_update 只给有画布的块排队，于是每次调用都空转一轮
            // rAF + rebuild_visible + 全量扫描 + idle 计时器，永远收敛不了。
            if (!info.canvas) {
                info.dpr = targetDpr;
                continue;
            }
            if (keys.has(info.key)) {
                if (info.dpr !== targetDpr) { needChange = true; break; }
            } else if (info.dpr > 1) {
                invisibleOverSupplied = true;
            }
        }
        if (!needChange) {
            // 可见区已达标：无需重建。但不可见瓦片若仍占用高分辨率，
            // 交给 idle-shrink 在静止后回收（零交互开销）。
            if (invisibleOverSupplied) this._schedule_idle_shrink();
            // DPR 达标 ≠ 内容完整：预算回收会把不可见瓦片整块归还并标脏，
            // 它们回到视野的这一帧必须补建，否则会白到下一次落笔。
            // 只在确实存在「可见且脏」的块时才进重建（常态零成本）。
            if (this._has_visible_dirty(keys)) this.rebuild_visible(keys);
            return;
        }

        // 注：目标经步进量化后，相邻目标差恒 ≥ 1 个 step，传统"未跨步进不重建"
        // 迟滞形同虚设；防抖由手势冻结（上方分支）+ settle 定时承担。
        // 目标与上次一致（纯平移）时必须放行：新进入视野的低分辨率瓦片
        // 依赖此路径补齐分辨率。
        this._lastDprUpdateScale = scale;

        this._cancel_pending_rebuild();
        this._pendingDpr = targetDpr;
        this._rebuildRafId = requestAnimationFrame(() => this._apply_dpr_update());
    }

    /**
     * 底图缓存的**像素尺寸必须等于瓦片的像素尺寸**，即 rect × 瓦片 dpr。
     *
     * 此前这里恒按 rect（1x）分配，再由 rebuild_tile 在 dpr 变换下贴回瓦片：
     * 底图被放大 dpr 倍，而笔迹是矢量按 dpr 重绘 —— 同一张瓦片里「图片」与
     * 「批注」的有效分辨率差 dpr 倍，缩放越高差得越远。底图源本身可能已带
     * dpr 级细节（压缩快照是按 calc_tile_dpr 渲染出来的），按 1x 缓存等于
     * 先把这些细节丢掉再放大，属于纯粹的画质损失，换不来显存收益。
     *
     * 逐块比对而非整体早退：瓦片 dpr 由渐进重建队列逐个改动，缓存必须跟着
     * 每块自己的 dpr 走，不能只看最近一次整体目标。
     */
    _update_base_cache() {
        if (this._skipBaseCache) return;
        const img = window.state.baseImageObj;
        const loadId = window.state.baseImageLoadId || 0;
        if (!img) {
            this._clear_base_caches();
            this._baseCacheLoadId = loadId;
            this._baseCacheDpr = this._lastScale || 0;
            this._baseCacheNear = null;
            return;
        }
        // 「只缓存确定会用的」：底图缓存是瓦片内容的完整副本，只有近期会被读取的
        // 块才值得保留。非可见、非脏、不在队列里的块 = 也许下次翻回来才用，
        // 现在丢弃；真需要时 _ensure_base_cache 会就地重建（冷回访走重建）。
        const near = this._near_term_keys();
        if (near) {
            for (const key of [...this._baseCaches.keys()]) {
                if (!near.has(key)) this._drop_base_cache(key);
            }
        }
        // 版本早退：底图源与视图缩放都没变、近期集合也没变时，整表不可能过期。
        // 单块 dpr 的变化由 _ensure_base_cache 在重建该块时就地补建，
        // 不需要每帧全表重扫（_pump_rebuild_queue 原先每帧都付这笔钱）。
        if (loadId === this._baseCacheLoadId &&
            (this._lastScale || 0) === this._baseCacheDpr &&
            this._same_key_set(this._baseCacheNear, near)) {
            return;
        }
        for (const info of this.tileInfos) {
            if (near && !near.has(info.key)) continue;
            const dpr = info.dpr || 1;
            const entry = this._baseCaches.get(info.key);
            // 源未换且该块缓存已是本块当前 dpr：无需重画
            if (entry && entry.dpr === dpr && entry.loadId === loadId) continue;
            this._build_base_cache_entry(info, img, dpr, loadId);
        }
        this._baseCacheLoadId = loadId;
        this._baseCacheDpr = this._lastScale || 0;
        this._baseCacheNear = near;
        this._enforce_byte_budget();
    }

    /**
     * 近期**确定**会被读取的瓦片键：可见块（用户正在看）、脏块（下一帧要重建）、
     * 渐进重建队列里的块。底图缓存只服务这些块。
     * @returns {Set<string>|null} null = 可见集未知（从未扫描过），不做推测性丢弃
     */
    _near_term_keys() {
        if (!this._lastVisibleKeys) return null;
        const keys = new Set(this._lastVisibleKeys);
        for (const info of this.tileInfos) {
            if (this.dirty.has(info.key)) keys.add(info.key);
        }
        for (const k of this._queuedUpgradeKeys) keys.add(k);
        return keys;
    }

    /** 两个键集合内容是否相同（null 只与 null 相同）。 */
    _same_key_set(a, b) {
        if (a === b) return true;
        if (!a || !b || a.size !== b.size) return false;
        for (const k of a) if (!b.has(k)) return false;
        return true;
    }

    /**
     * 归还「只是也许还会用」的画布池。
     *
     * 保留口径（2026-12，用户要求）：内存只在**确定**近期会复用时保留。
     *   - 离屏池：只有重建队列还在跑时才可能被同一轮取用；空闲时下一笔的
     *     尺寸未知，当场显式归还 backing store。
     *   - 快照池：只服务 idle 收缩；没有排定的收缩时没有确定消费者，当场归还。
     * @returns {number} 实际释放的字节
     */
    _release_speculative_pools() {
        const before = this.estimate_bytes();
        const rebuilding = (this._rebuildQueue && this._rebuildQueue.length > 0) ||
            this._rebuildRafId !== null;
        if (!rebuilding) this._clear_canvas_pool(this._offscreen_pool);
        if (this._idleShrinkTimerId === null) this._clear_canvas_pool(this._snapshotPool);
        return before - this.estimate_bytes();
    }

    /**
     * 按给定 dpr 重建单块底图缓存。dpr 变换 + 「源矩形取内容坐标」的组合
     * 与 rebuild_tile 同构：源图只在 dpr 倍下采样一次，不做二次拉伸。
     * @returns {{canvas:HTMLCanvasElement, ctx:CanvasRenderingContext2D, dpr:number, loadId:number}}
     */
    _build_base_cache_entry(info, img, dpr, loadId) {
        const rect = info.rect;
        // 物理上限守卫：底图缓存与瓦片同 dpr，同样不允许分配黑画布。
        const safe = this._safe_tile_dpr(rect, dpr);
        const w = Math.max(1, Math.ceil(rect.width * safe));
        const h = Math.max(1, Math.ceil(rect.height * safe));
        let entry = this._baseCaches.get(info.key);
        if (!entry) {
            entry = { canvas: document.createElement('canvas'), ctx: null, dpr: 0, loadId: -1 };
            this._baseCaches.set(info.key, entry);
        }
        const canvas = entry.canvas;
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        let ctx = entry.ctx;
        if (!ctx) {
            ctx = canvas.getContext('2d');
            entry.ctx = ctx;
        }
        ctx.setTransform(safe, 0, 0, safe, 0, 0);
        ctx.clearRect(0, 0, rect.width, rect.height);
        ctx.drawImage(img, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height);
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        // 记录**请求**的 dpr 而不是钳制后的值：缓存的判据是「这个块想要多少」，
        // 记钳制值会让每次调用都判定过期并重建（钳制是稳定的，重建纯属浪费）。
        entry.dpr = dpr;
        entry.loadId = loadId;
        entry.appliedDpr = safe;
        return entry;
    }

    /**
     * 取该块当前 dpr 对应的底图缓存，缺失/过期就地补建。
     * rebuild_tile 走此入口：渐进重建队列先改 info.dpr 再调 rebuild_tile，
     * 而批量 _update_base_cache 发生在改之前——中间那一帧会读到旧 dpr 的
     * 缓存。宁可此处补一次，也不能让底图被静默拉伸。
     */
    _ensure_base_cache(info, dpr) {
        if (this._skipBaseCache) return null;
        const img = window.state.baseImageObj;
        if (!img) return null;
        const loadId = window.state.baseImageLoadId || 0;
        const entry = this._baseCaches.get(info.key);
        if (entry && entry.dpr === dpr && entry.loadId === loadId) return entry;
        return this._build_base_cache_entry(info, img, dpr, loadId);
    }

    /**
     * 丢弃一块底图缓存并**显式释放**它的 backing store。
     * 只丢引用的话，整块瓦片尺寸的画布要等 GC 才归还显存；resize 会成批丢，
     * 一次窗口变化就能积压出几十上百 MB。与 _release_snapshot 同口径。
     */
    _drop_base_cache(key) {
        const entry = this._baseCaches.get(key);
        if (!entry) return;
        if (entry.canvas) {
            entry.canvas.width = 0;
            entry.canvas.height = 0;
        }
        entry.canvas = null;
        entry.ctx = null;
        this._baseCaches.delete(key);
    }

    _clear_base_caches() {
        for (const key of [...this._baseCaches.keys()]) this._drop_base_cache(key);
    }

    invalidate_base_cache() {
        this._clear_base_caches();
        // 清空后必须让版本早退失效，否则下一次 _update_base_cache 会以为
        // 整表仍是当前代而直接返回，底图再也不重建。
        this._baseCacheLoadId = -1;
        this._baseCacheDpr = -1;
        this._baseCacheNear = null;
    }

    mark_strokes_changed() {
        this._strokeVersion++;
    }

    _build_quadtree() {
        if (this._strokeVersion === this._builtStrokeVersion) return;
        this._builtStrokeVersion = this._strokeVersion;
        const strokes = this._get_stroke_history();
        if (!strokes || strokes.length === 0) {
            this._quadtree = null;
            return;
        }
        const boundary = {
            x: 0,
            y: 0,
            width: this._get_canvas_w(),
            height: this._get_canvas_h()
        };
        this._quadtree = new window.StrokeQuadTree(boundary);
        this._quadtree.build(strokes);
    }

    get_tile_dimensions() {
        // 固定内容尺寸：瓦片矩形不随画布尺寸变化
        return { w: TILE_SIZE, h: TILE_SIZE };
    }

    get_tile_rect(col, row) {
        const cw = this._get_canvas_w();
        const ch = this._get_canvas_h();
        return {
            x: col * TILE_SIZE,
            y: row * TILE_SIZE,
            width: Math.min(TILE_SIZE, cw - col * TILE_SIZE),
            height: Math.min(TILE_SIZE, ch - row * TILE_SIZE)
        };
    }

    tile_key(col, row) { return `${col}_${row}`; }

    _calc_target_dpr(scale, opts) {
        // 动态分辨率计算的唯一来源：ResolutionController。
        // 此前此处与 batch-draw 的 overlay、阅读器的页面栅格化各写一份，
        // 改动设置时易漏改一处。
        const res = window.ResolutionController;
        if (!res || typeof res.calc_tile_dpr !== 'function') {
            // 控制器缺失属于加载顺序被破坏（index.html 保证 Wave 0 先加载它）。
            // 此处刻意**不复刻**一套公式：复刻出的第二份实现会与控制器的口径静默
            // 漂移——而"改了设置只生效一半"正是这条分支存在时最容易出现的故障。
            // 退回 1x 是安全降级，报错让加载顺序问题当场可见。
            console.error('[TileRenderer] ResolutionController 未就绪，瓦片层降级为 1x');
            return 1;
        }
        const dpr = res.calc_tile_dpr(scale, opts);
        // 高压模式在 dprMax 夹取**之后**又乘了设备像素系数，瓦片 DPR 可以到 16：
        // 512²×16² = 256MB/块，一页几十块就是数 GB，GPU 进程被打爆 → 整窗黑掉。
        // dprMax 是用户的硬上限，压力系数放大的是预算，不该把单块纹理放大到
        // 上限之外。系数为 1 时这里恒为无操作。
        const hard = Number(window.DRAW_CONFIG?.dprMax) || 4;
        return dpr > hard ? hard : dpr;
    }

    /**
     * 诊断探针：统计含非空像素（笔迹）的 tile 数量。
     * 阅读器 tiles 为透明底（skipBaseCache），alpha>0 即有笔迹。
     *
     * ⚠️ 成本真相（2026-10-02 修正，勿再当"开销可忽略"）：实现是
     * 「每块 tile 一次 drawImage 降采样 + 一次 getImageData」。getImageData
     * 是**同步 GPU→CPU 回读**，会 flush 管线并等驱动把纹理搬回内存。
     * 本页网格 = ceil(css宽/512) × ceil(css高/512)，1920 窗口 fit-width 的
     * A4 是 4×6 = **24 块** ⇒ 每次调用 24 次回读。真机上这正是
     * 「翻页明显卡一下」的元凶：调用点在 _check_page_visibility 的
     * active_page_index 变更分支里，**每次翻页一次**；另两处在
     * _render_page_strokes 与 _submit_stroke，**每次落笔一次**。
     * 它只把 {tilesWithContent, tilesAlive} 塞进 _dr_diag 环形缓冲，
     * 非调试时无人读取——生产路径不做 GPU 回读。
     *
     * @param {boolean} force - 无视开关强制执行。仅供**功能性**调用方
     *   （开页看门狗 _start_open_watchdog 用它判定"瓦片全空"并触发重绘自愈）
     *   使用；纯诊断调用方不要传。开关由宿主按 localStorage.drDiag=1 注入。
     * @param {number} [maxTiles] - 最多探测几块（等距抽样）。每块一次同步
     *   GPU→CPU 回读，8K 一页几十块就是几百毫秒，功能性调用方必须限流。
     *   不传 = 全部探测（纯诊断的旧行为）。
     * @returns {{tilesWithContent?: number, tilesAlive?: number}}
     */
    diag_content_ratio(force = false, maxTiles = Infinity) {
        if (!force && !TileRenderer.diag_enabled) return {};
        if (!this._diag_probe) {
            this._diag_probe = document.createElement('canvas');
            this._diag_probe.width = 48;
            this._diag_probe.height = 48;
        }
        const pc = this._diag_probe.getContext('2d', { willReadFrequently: true });
        const alive = [];
        for (const info of this.tileInfos) {
            const cv = info.canvas;
            if (cv && cv.width && cv.height) alive.push(info);
        }
        const tilesAlive = alive.length;
        // 限流时等距抽样，而不是只测前 N 块：有内容的块可能在网格任何位置。
        const limit = (maxTiles > 0 && maxTiles < tilesAlive) ? maxTiles : tilesAlive;
        const stride = limit > 0 ? tilesAlive / limit : 1;
        let tilesWithContent = 0;
        for (let k = 0; k < limit; k++) {
            const info = alive[Math.floor(k * stride)];
            try {
                pc.setTransform(1, 0, 0, 1, 0, 0);
                pc.clearRect(0, 0, 48, 48);
                pc.drawImage(info.canvas, 0, 0, 48, 48);
                const d = pc.getImageData(0, 0, 48, 48).data;
                for (let i = 3; i < d.length; i += 4) {
                    if (d[i] !== 0) { tilesWithContent++; break; }
                }
            } catch (_) {}
        }
        return { tilesWithContent, tilesAlive };
    }

    _create_tile_canvas(info, dpr) {
        const rect = info.rect;
        // 物理上限守卫：异常倍率在这里被降下来，绝不分配黑画布。
        const safe = this._safe_tile_dpr(rect, dpr);
        const canvas = document.createElement('canvas');
        canvas.className = 'canvas-tile';
        canvas.width = Math.max(1, Math.ceil(rect.width * safe));
        canvas.height = Math.max(1, Math.ceil(rect.height * safe));
        canvas.style.width = rect.width + 'px';
        canvas.style.height = rect.height + 'px';
        canvas.style.left = rect.x + 'px';
        canvas.style.top = rect.y + 'px';

        // GPU 光栅化（对齐 Edge/Chromium 默认）：willReadFrequently 会把画布
        // 强制回退成软件光栅（CPU 画完再整块上传纹理），是瓦片滚动/缩放期间
        // GPU 占用与上传带宽的结构性来源。产品热路径没有「从瓦片读像素」的
        // 需求（blackboard 读回已停用；diag 读回走独立 48×48 探针画布，
        // drawImage 的缩放在 GPU 侧做，读回量极小），可安全去掉。
        const ctx = canvas.getContext('2d', { alpha: true });
        ctx.imageSmoothingEnabled = false;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        return { canvas, ctx, dpr: safe };
    }

    /**
     * 懒分配：只有**真正需要承载内容**的瓦片才申请 backing store。
     *
     * 为什么必须懒：网格是按整页内容尺寸铺满的，4K 页（3808×5389 CSS）是
     * 8×11 = 88 块 × 512×512×4 = 每页 78.3MiB，而一页往往只有几笔批注。
     * 全网格常驻 × 瓦片保留窗口（±5 页）就是数百 MiB 的纯空画布，正是
     * 4K 快滑黑屏（GPU 进程内存耗尽）的大头。空块没有任何像素，不分配
     * 与分配后永远全透明在显示上逐像素等价。
     *
     * 调用点：重建（确有命中笔迹/底图时）、落笔（命中块）、擦除渲染。
     * `_recreate_tile` 对没有画布的块只改 dpr，不借此分配。
     * @returns {object} 同一个 info（方便链式使用）
     */
    _ensure_tile_canvas(info, dpr) {
        if (info.canvas && info.ctx) {
            if (dpr > 0 && info.dpr !== dpr) {
                // 只有在物理上限允许真正提高分辨率时才重建：钳制后的目标不高于
                // 当前值时重建只会白重分配一次（且下一次调用又会命中同一条分支）。
                const safe = this._safe_tile_dpr(info.rect, dpr);
                if (safe > info.dpr) this._recreate_tile(info, dpr, false);
            }
            return info;
        }
        // 懒分配：首次分配就按目标 DPR 建，不要先建 1x 再等下一次 DPR 更新。
        // 1x 画布一建出来就会立刻被 realloc + 重栅格化，同一笔内容画两遍；
        // 落笔（add_stroke）路径上第一笔必中这一下。
        const target = (dpr > 0) ? dpr : this._calc_target_dpr(this._lastScale || 1);
        const { canvas, ctx, dpr: applied } = this._create_tile_canvas(info, target);
        if (this._wrapper?.appendChild) this._wrapper.appendChild(canvas);
        info.canvas = canvas;
        info.ctx = ctx;
        info.dpr = applied;
        _vp_trace('tile:create', {
            key: info.key, dpr: applied,
            w: canvas.width, h: canvas.height, bytes: canvas.width * canvas.height * 4,
        });
        return info;
    }

    /**
     * 先建新图、再删旧图（DPR 变更专用）。
     *
     * 与 _recreate_tile 的就地 resize 相反：新建一块目标尺寸的画布并设为
     * info 的当前画布，旧画布原样留在 DOM（在新画布之下）作为占位。
     * 重建成功后由 _finish_tile_swap 才释放旧图；失败则整体回滚。
     * 这样「分辨率更新」与「清理旧图」不会跨帧，也不会在两者之间露出白屏。
     *
     * @returns {null|{canvas, ctx, dpr}} 旧画布记录（DPR 未变时为 null）
     */
    _begin_tile_swap(info, dpr) {
        // 物理上限守卫（与 _create_tile_canvas 同口径）：双缓冲同样不得分配黑画布。
        dpr = this._safe_tile_dpr(info.rect, dpr);
        const prev = (info.canvas && info.ctx)
            ? { canvas: info.canvas, ctx: info.ctx, dpr: info.dpr } : null;
        if (!prev || prev.dpr === dpr) return null;
        const w = Math.max(1, Math.ceil(info.rect.width * dpr));
        const h = Math.max(1, Math.ceil(info.rect.height * dpr));
        const fresh = document.createElement('canvas');
        // 必须与 _create_tile_canvas 同一套身份与定位：只设位图尺寸不设
        // CSS left/top 的话，换缓冲的这块会画到 (0,0)，表现为「这块瓦片批注不上」。
        fresh.className = 'canvas-tile';
        fresh.width = w;
        fresh.height = h;
        fresh.style.width = info.rect.width + 'px';
        fresh.style.height = info.rect.height + 'px';
        fresh.style.left = info.rect.x + 'px';
        fresh.style.top = info.rect.y + 'px';
        const ctx = fresh.getContext('2d');
        if (!ctx) return null;
        ctx.imageSmoothingEnabled = false;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        // 新层追加在旧层之后：画好之前用户看到的仍是旧内容
        if (this._wrapper?.appendChild) this._wrapper.appendChild(fresh);
        info.canvas = fresh;
        info.ctx = ctx;
        info.dpr = dpr;
        return prev;
    }

    /** 收尾：成功才清理旧图；失败回滚到旧画布。 */
    _finish_tile_swap(info, prev, ok) {
        if (!prev) return;
        if (!ok) {
            try {
                info.canvas.width = 0;
                info.canvas.height = 0;
                info.canvas.remove?.();
            } catch (_) {}
            info.canvas = prev.canvas;
            info.ctx = prev.ctx;
            info.dpr = prev.dpr;
            return;
        }
        try {
            prev.canvas.width = 0;
            prev.canvas.height = 0;
            prev.canvas.remove?.();
        } catch (_) {}
    }

    _recreate_tile(info, newDpr, keepSnapshot = true) {
        const canvas = info.canvas;
        const ctx = info.ctx;
        // 懒分配：空块没有画布，只需记住目标 dpr；下一次真有内容时按它分配。
        // 绝不能在这里为了「升级 DPR」而给空块申请整块画布，也不必标脏
        // （没有画布就没有残留像素；真有内容时 add_stroke/重建会直接处理）。
        if (!canvas || !ctx) {
            info.dpr = newDpr;
            _vp_trace('tile:rebuild', { key: info.key, dpr: newDpr, lazy: true });
            return;
        }
        // 物理上限守卫：异常倍率在这里被降下来，绝不分配黑画布。
        const safeDpr = this._safe_tile_dpr(info.rect, newDpr);
        if (!(safeDpr > 0)) return;
        const nextW = Math.max(1, Math.ceil(info.rect.width * safeDpr));
        const nextH = Math.max(1, Math.ceil(info.rect.height * safeDpr));
        if (nextW === canvas.width && nextH === canvas.height) {
            // 尺寸没变：不重分配（重分配会清空内容），只更新意图。
            info.dpr = safeDpr;
            return;
        }

        // 快照作占位，防止 rebuild 未覆盖时 tile 以空白状态滞留。
        // 原子重建（recreate 后同帧立即 rebuild）时跳过：那一次 drawImage
        // 放大整块瓦片的开销不小，且占位图必然被随后 rebuild 清掉。
        let snapshot = null;
        if (keepSnapshot && canvas.width > 0 && canvas.height > 0) {
            snapshot = this._acquire_snapshot(canvas.width, canvas.height);
            snapshot.getContext('2d').drawImage(canvas, 0, 0);
        }

        canvas.width = nextW;
        canvas.height = nextH;
        ctx.imageSmoothingEnabled = false;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';

        // 写入旧内容（scaled）作为占位图，rebuild_tile 会覆盖精确内容
        if (snapshot) {
            ctx.save();
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(snapshot, 0, 0, canvas.width, canvas.height);
            ctx.restore();
            ctx.imageSmoothingEnabled = false;
            this._release_snapshot(snapshot);
        }

        info.dpr = safeDpr;
        this.dirty.add(info.key);
        this.diag_hook?.('recreate', { key: info.key, dpr: safeDpr });
        _vp_trace('tile:rebuild', {
            key: info.key, dpr: safeDpr,
            w: canvas.width, h: canvas.height, bytes: canvas.width * canvas.height * 4,
        });
    }

    _acquire_snapshot(w, h) {
        const c = this._snapshotPool.pop() || document.createElement('canvas');
        c.width = w;
        c.height = h;
        // 已从池中取出：由在途计数接管，estimate_bytes 才不会在重建中途
        // 少算这张整块瓦片大小的临时画布。
        this._inflightSnapshotBytes = canvas_bytes(c);
        return c;
    }

    _release_snapshot(c) {
        this._inflightSnapshotBytes = 0;
        if (this._snapshotPool.length >= this._SNAPSHOT_POOL_MAX) {
            // 池满时显式释放被淘汰画布的 backing store：只丢引用的话，
            // 最大可达整块瓦片像素的画布要等 GC 才归还显存。
            const old = this._snapshotPool.shift();
            old.width = 0;
            old.height = 0;
        }
        this._snapshotPool.push(c);
        // 入池可能把常驻量顶过预算：池是最先该丢的一层。
        this._enforce_byte_budget();
    }

    /** 清空一个画布池并显式释放每张画布的 backing store（width/height 归零）。 */
    _clear_canvas_pool(pool) {
        for (const c of pool) {
            c.width = 0;
            c.height = 0;
        }
        pool.length = 0;
    }

    update_visible_tile_dpr(scale, force, skipSettle) {
        if (scale != null) this._lastScale = scale;
        // 最近一次视图检查时间：idle 回收用它避让一切变换活动（含纯平移），
        // 防止平移过程中段突然回收不可见瓦片造成 realloc 抖动
        this._lastCheckAt = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        if (skipSettle) {
            // 不在这里取消 settle：交互中 _schedule_dpr_update 复用已武装的那一个
            //（本路径每页每帧都会进来，clear+set 是纯 Timer 分配）；非交互时它立即
            // 应用，并在应用路径里作废在途的延迟轮次。
            this._schedule_dpr_update(scale, force);
            return;
        }
        this._cancel_dpr_settle();
        this._dprSettleTimerId = setTimeout(() => {
            this._dprSettleTimerId = null;
            this._schedule_dpr_update(scale, force);
        }, this._DPR_SETTLE_MS);
    }

    cancel_idle_shrink() {
        this._cancel_idle_shrink();
    }

    _cancel_pending_rebuild() {
        this._cancel_dpr_settle();
        this._cancel_dirty_drain();
        this._cancel_rebuild_queue();
        if (this._rebuildRafId !== null) {
            cancelAnimationFrame(this._rebuildRafId);
            this._rebuildRafId = null;
        }
        this._pendingDpr = null;
    }

    _cancel_idle_shrink() {
        if (this._idleShrinkTimerId != null) {
            clearTimeout(this._idleShrinkTimerId);
            this._idleShrinkTimerId = null;
        }
    }

    /**
     * 静止后回收显存。分两类：
     *   - 不可见瓦片：直接回收到 dpr=1
     *   - 可见但过度供给的瓦片（缩小后仍在用高 dpr）：降到当前目标
     * 降到「目标 dpr」在视觉上是无损的——目标本就等于 scale × 显示 DPR，
     * 即在当前缩放下刚好铺满物理像素，再高只是浪费显存。
     * 整段在同一个同步块内 recreate + rebuild，不存在中间态。
     */
    _schedule_idle_shrink() {
        this._cancel_idle_shrink();
        this._idleShrinkTimerId = setTimeout(() => {
            this._idleShrinkTimerId = null;
            if (this._destroyed) return;
            const rc = window.ResolutionController;
            const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
            // 仍在交互（缩放手势保持期内）或近期有任何视图检查活动（平移/缩放
            // 都会触碰 update_visible_tile_dpr）则顺延：回收只做给真正静止后的
            // 不可见瓦片，绝不打断变换中的视图
            if ((rc && rc.is_interacting) ||
                (this._lastCheckAt && now - this._lastCheckAt < 600)) {
                this._schedule_idle_shrink();
                return;
            }
            const keys = this.get_visible_keys();
            const targetDpr = this._calc_target_dpr(this._lastScale || 1);
            let anyShrunk = false;
            for (const info of this.tileInfos) {
                if (!keys.has(info.key)) {
                    if (info.dpr > 1) {
                        if (!info.canvas) {
                            // 懒分配：没有画布就没有显存可回收，只把意图降回去。
                            // 不能让 _recreate_tile 的空操作把 anyShrunk 顶成 true，
                            // 否则每次都会白跑一轮 rebuild + idle 分片。
                            info.dpr = 1;
                            continue;
                        }
                        // 保留旧内容作占位（等比缩入新画布）：块此后进入视野时
                        // 不会短暂空白，等下次重建刷新为精确内容
                        this._recreate_tile(info, 1, true);
                        anyShrunk = true;
                    }
                } else if (info.dpr > targetDpr) {
                    if (!info.canvas) {
                        info.dpr = targetDpr;
                        continue;
                    }
                    // 只在静止 600ms 后执行（本方法的时间守卫），整段 recreate +
                    // rebuild_visible 同步完成，不存在「快速缩放间隙露黑底」。
                    this._recreate_tile(info, targetDpr, false);
                    anyShrunk = true;
                }
                // 注：高 DPR 画布按 CSS 缩小只会更清楚，降档对显示没有收益；
                // 这里只为回收显存，且只发生在静止后（缩放间隙由降档延后避开）。
            }
            if (anyShrunk) {
                this.rebuild_visible(keys);
                // 回收产生的不可见脏块在 idle 分片补齐，不留长期滞留
                this._drain_dirty_tiles(keys);
            }
            // 本轮收缩结束：快照池没有下一任确定使用者，归还 backing store。
            this._release_speculative_pools();
        }, this._IDLE_SHRINK_MS);
    }

    _apply_dpr_update() {
        this._rebuildRafId = null;
        const targetDpr = this._pendingDpr;
        this._pendingDpr = null;
        if (targetDpr == null) return;

        // 中断上一轮未完成的队列（目标 DPR 可能已变化）
        this._cancel_rebuild_queue();

        const keys = this.get_visible_keys();
        this.diag_hook?.('dpr-update', { dpr: targetDpr, keys: keys.size });

        // DPR 已达标但内容 dirty 的可见瓦片：直接重绘，不动画布尺寸
        this.rebuild_visible(keys);

        // 需要变更 DPR 的可见瓦片（升或降）排进渐进队列，不在此帧批量 realloc。
        // 每块在轮到时于同一帧内原子完成 realloc → 精确重绘，未轮到的保持
        // 原分辨率原内容，因此不存在"先变糊"。不可见瓦片不排队、不处理，
        // 节约交互期性能；其显存回收由 idle-shrink 完成。
        const vr = this._getVisibleRectFn ? this._getVisibleRectFn() : null;
        const queue = [];
        let needShrink = false;
        for (const info of this.tileInfos) {
            if (!info.canvas || !info.ctx) continue;
            if (!keys.has(info.key)) continue;
            if (info.dpr === targetDpr) continue;
            // 降分辨率不需要重栅格化：高 DPR 画布按 CSS 缩小显示，观感只会更好。
            // 它要的是**回收内存**，交给静止后的 idle-shrink（同一批 realloc 从
            // 缩放收尾帧挪走）。升分辨率才必须立即重建。
            if (info.dpr > targetDpr) { needShrink = true; continue; }
            queue.push(info);
        }
        if (needShrink) this._schedule_idle_shrink();
        if (vr && queue.length > 1) {
            const cx = vr.x + vr.width / 2;
            const cy = vr.y + vr.height / 2;
            queue.sort((a, b) => this._tile_dist2(a, cx, cy) - this._tile_dist2(b, cx, cy));
        }

        this._rebuildQueue = queue;
        this._rebuildTargetDpr = targetDpr;
        for (const info of this._rebuildQueue) {
            this._queuedUpgradeKeys.add(info.key);
        }
        this._pump_rebuild_queue();
    }

    _tile_dist2(info, cx, cy) {
        const r = info.rect;
        const dx = r.x + r.width / 2 - cx;
        const dy = r.y + r.height / 2 - cy;
        return dx * dx + dy * dy;
    }

    /** 可见集合里是否存在「脏且没有画布」的块（预算回收/懒分配留下的空白）。 */
    _has_visible_dirty(keys) {
        if (!keys || keys.size === 0) return false;
        for (const info of this.tileInfos) {
            if (!info.canvas && this.dirty.has(info.key) && keys.has(info.key)) return true;
        }
        return false;
    }

    _cancel_rebuild_queue() {
        if (this._rebuildRafId !== null) {
            cancelAnimationFrame(this._rebuildRafId);
            this._rebuildRafId = null;
        }
        this._rebuildQueue = null;
        this._rebuildQueueCursor = 0;
        this._rebuildTargetDpr = null;
        this._queuedUpgradeKeys.clear();
    }

    /**
     * 分帧消费重建队列。每块瓦片的「realloc → 精确重绘」在同一帧内原子完成：
     * 未轮到的瓦片保持原分辨率原内容，因此不会出现"先变糊再变清"。
     */
    _pump_rebuild_queue() {
        this._rebuildRafId = null;
        const targetDpr = this._rebuildTargetDpr;
        const q = this._rebuildQueue;
        if (this._destroyed || !q || targetDpr == null || q.length === 0) {
            this._finish_rebuild_queue();
            return;
        }

        this._build_quadtree();
        // 底图缓存不在这里整表刷新：每块重建时 _ensure_base_cache 会按它
        // 自己的 dpr/loadId 就地补建；整表同步重绘（底图一换就是全网格）
        // 不受下面的帧预算约束，正是缩放结算期掉帧的来源。

        // 每帧以最新可见性过滤队列：建队后视图可能已变化，
        // 已滚出视野的瓦片跳过（它是不可见块，显存交给 idle 回收），
        // 仍可见的才继续重建——确保不会把可见块按不可见块对待。
        // 用游标 + 原地压缩而不是逐项 splice/shift：后者每次搬移尾部，
        // 整条队列的消费是 O(n²)，而它在缩放结算期每帧都跑。
        const liveKeys = this.get_visible_keys();
        let cursor = this._rebuildQueueCursor || 0;
        let write = cursor;
        for (let i = cursor; i < q.length; i++) {
            const info = q[i];
            if (liveKeys.has(info.key)) {
                q[write++] = info;
            } else {
                this._queuedUpgradeKeys.delete(info.key);
            }
        }
        q.length = write;
        if (q.length === 0) {
            this._finish_rebuild_queue();
            return;
        }
        // 目标 DPR 已漂移（期间缩放目标变化）：中止本轮，由调度路径按新目标重排
        if (this._calc_target_dpr(this._lastScale || 1) !== targetDpr) {
            this._finish_rebuild_queue();
            return;
        }

        // 剩余的预算：至少处理 TILE_REBUILD_BATCH 块；之后按帧预算继续，
        // 超过单帧预算立即收手留给下一帧。瓦片缩小后单块更便宜、可见块数
        // 更多，固定块数预算在大墨量下仍可能超帧预算 —— 按时间计量才能
        // 保证结算期每帧都落在预算内，用户无感。
        const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        let processed = 0;
        while (cursor < q.length && !this._destroyed) {
            const info = q[cursor++];
            this._queuedUpgradeKeys.delete(info.key);
            if (!liveKeys.has(info.key)) continue;
            if (info.dpr === targetDpr || !info.ctx || !info.canvas) continue;
            // 双缓冲：新分辨率先画好，旧图成功后才清理（失败回滚）
            const swap = this._begin_tile_swap(info, targetDpr);
            try {
                this.rebuild_tile(info);
                this._finish_tile_swap(info, swap, true);
            } catch (e) {
                this._finish_tile_swap(info, swap, false);
                console.error('tile-renderer: DPR 重建失败', info.key, e);
                this.dirty.add(info.key);
            }
            processed++;
            if (processed >= TILE_REBUILD_BATCH &&
                (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0 >= TILE_REBUILD_FRAME_BUDGET_MS) {
                break;
            }
        }
        this._rebuildQueueCursor = cursor;

        this._enforce_byte_budget();
        if (cursor < q.length && !this._destroyed) {
            this._rebuildRafId = requestAnimationFrame(() => this._pump_rebuild_queue());
        } else {
            this._finish_rebuild_queue();
        }
    }

    _finish_rebuild_queue() {
        this._rebuildQueue = null;
        this._rebuildQueueCursor = 0;
        this._rebuildTargetDpr = null;
        this._queuedUpgradeKeys.clear();
        // 兜底：仍为 dirty 的不可见 tile 分片惰性补建，防止空白 tile 长期滞留
        this._drain_dirty_tiles(new Set());
        this._enforce_byte_budget();
        this._release_speculative_pools();
        this._schedule_idle_shrink();
    }

    /**
     * 分片重建残留 dirty 的不可见 tile（idle 回调，每片至多 4 块）
     * @param {Set<string>} justHandledKeys - 本轮已处理的键，避免重复
     */
    _drain_dirty_tiles(justHandledKeys) {
        const remaining = [];
        for (const info of this.tileInfos) {
            // 懒分配：没有画布的块没有可重建的像素；把它们收进队列只会让
            // idle 分片一轮轮空转（每片都跳过，却还要继续排下一片）。
            if (!info.canvas) continue;
            if (this.dirty.has(info.key) && !justHandledKeys.has(info.key)) {
                remaining.push(info);
            }
        }
        if (remaining.length === 0) return;

        this._cancel_dirty_drain();
        // 游标消费而不是 shift：分片每轮只处理 4 块，shift 搬移的却是整条
        // 剩余队列，长队列下纯属平方级浪费。
        let ri = 0;
        const slice = () => {
            this._dirtyDrainIdleId = null;
            if (this._destroyed) return;
            this._build_quadtree();
            let budget = 4;
            while (budget-- > 0 && ri < remaining.length) {
                const info = remaining[ri++];
                if (this.dirty.has(info.key) && info.ctx && info.canvas) this.rebuild_tile(info);
            }
            this._enforce_byte_budget();
            if (ri < remaining.length && !this._destroyed) {
                if (window.requestIdleCallback) {
                    this._dirtyDrainIdleId = window.requestIdleCallback(slice, { timeout: 800 });
                } else {
                    this._dirtyDrainIdleId = setTimeout(slice, 30);
                }
            }
        };
        if (window.requestIdleCallback) {
            this._dirtyDrainIdleId = window.requestIdleCallback(slice, { timeout: 800 });
        } else {
            this._dirtyDrainIdleId = setTimeout(slice, 30);
        }
    }

    _cancel_dirty_drain() {
        if (this._dirtyDrainIdleId !== null && this._dirtyDrainIdleId !== undefined) {
            if (window.cancelIdleCallback) window.cancelIdleCallback(this._dirtyDrainIdleId);
            else clearTimeout(this._dirtyDrainIdleId);
            this._dirtyDrainIdleId = null;
        }
    }

    /**
     * 更新画布内容尺寸（窗口 resize 等场景）。
     * 固定瓦片尺寸下不需要重建渲染器：改完尺寸后调 resize_grid(wrapper)
     * 增删边缘块即可，既有瓦片的内容与底图缓存继续有效。
     */
    set_canvas_size(w, h) {
        this._canvasW = Math.max(1, w);
        this._canvasH = Math.max(1, h);
    }

    /**
     * 全量初始化网格（加载源 / 清空画布等「内容作废」场景）：
     * 清空既有瓦片后按当前画布尺寸重建。
     */
    init_tiles(wrapper, initialScale) {
        // 复位销毁闩锁：主画布路径是「destroy_all() 后复用同一实例 init_tiles()」
        // （加载源、清空绘制、以及窗口尺寸变化重建网格都走这条）。_destroyed
        // 一旦为 true，DPR 调度、dirty 补帧泵、idle 显存回收会全部静默失效，
        // 表现为「重建之后瓦片再也不升分辨率」。
        this._destroyed = false;
        this._wrapper = wrapper || this._wrapper;
        const scale = initialScale || (window.state ? (window.state.scale || 1) : 1);
        this._lastScale = scale;
        const existing = wrapper.querySelectorAll('.canvas-tile');
        for (const el of existing) {
            // 摘 DOM 只是丢引用：backing store 必须显式归还，否则换文档/清空时
            // 整页网格的显存要等 GC。
            el.remove();
            el.width = 0;
            el.height = 0;
        }

        this.tileInfos = [];
        this._tileMap = new Map();
        this._gridCols = 0;
        this._gridRows = 0;
        this._lastVisibleKeys = null;
        this.dirty.clear();
        this.resize_grid(wrapper);
    }

    /**
     * 预加载骨架换页（批注层临近预加载专用）。
     *
     * 骨架是懒分配的空网格：全部 tile 无 canvas，网格矩形只由画布尺寸与
     * TILE_SIZE 决定。尺寸相同就把整张网格连同 tileInfos 交给另一页复用，
     * 省掉一次 88 格 info 对象 + Map/Set 重建；尺寸不同返回 false，由调用方
     * 销毁后按新尺寸重建（旧网格绝不能用于新尺寸）。
     *
     * 只接受「零内容」骨架：任何一块有 canvas 都说明它已参与过真实渲染，
     * 像素不能随对象搬到别的页。
     */
    rebase_preload({ strokeHistoryRef, getVisibleRect, wrapper, canvasW, canvasH, scale } = {}) {
        const w = Math.max(1, canvasW || 0);
        const h = Math.max(1, canvasH || 0);
        if (this._canvasW !== w || this._canvasH !== h) return false;
        for (const info of this.tileInfos) {
            if (info.canvas) return false;
        }
        this._destroyed = false;
        this._strokeHistoryRef = strokeHistoryRef || null;
        this._getVisibleRectFn = getVisibleRect || null;
        this._wrapper = wrapper || null;
        this._lastScale = scale || 1;
        // 与 destroy() 的清空同口径：旧页的笔画索引/四叉树版本不能带进新页。
        this._quadtree = null;
        this._builtStrokeVersion = -1;
        this._strokeIndex = null;
        this._strokeIndexVersion = -1;
        this._strokeVersion = 0;
        this.dirty.clear();
        for (const info of this.tileInfos) this.dirty.add(info.key);
        return true;
    }

    /**
     * 画布尺寸变化时的网格增删（窗口 resize / 页面尺寸变化）。
     *
     * 与 init_tiles 的本质区别：**保留内容仍然有效的瓦片**。
     * 瓦片是固定内容尺寸（TILE_SIZE），已有瓦片的矩形与内容坐标恒定 ——
     * 画布变大/变小只影响网格边缘：新增块、移除越界块、边缘矩形被
     * 裁剪变化的块才需要重光栅化，其余瓦片零成本保留。
     *
     * @param {HTMLElement} wrapper 瓦片容器
     * @returns {{added:number, removed:number, kept:number}} 网格变化统计
     */
    resize_grid(wrapper) {
        if (wrapper) this._wrapper = wrapper;
        const cw = this._get_canvas_w();
        const ch = this._get_canvas_h();
        const cols = Math.max(1, Math.ceil(cw / TILE_SIZE));
        const rows = Math.max(1, Math.ceil(ch / TILE_SIZE));
        const prev = this._tileMap;
        this._gridCols = cols;
        this._gridRows = rows;

        this.tileInfos = [];
        this._tileMap = new Map();
        const targetDpr = this._calc_target_dpr(this._lastScale || 1);
        // 全网格不无条件升到目标档：新块先按 1x 分配，只有可见瓦片立即升级，
        // 其余等滚入视口时由 update_visible_tile_dpr 渐进补齐。
        // 否则 N 页 × 全网格 × 高 DPR 会直接把显存峰值乘以页数。
        // 可见集按需计算：懒分配路径不建画布，绝不能为了「DPR 意图」同步读布局
        // （get_visible_keys → _get_page_visible_rect → getBoundingClientRect）。
        let visibleKeys = null;
        const allocDpr = 1;
        let added = 0, kept = 0, changed = 0;

        for (let r = 0; r < rows; r++) {
            for (let c = 0; c < cols; c++) {
                const key = `${c}_${r}`;
                const old = prev.get(key);
                const rect = this.get_tile_rect(c, r);
                if (old && old.canvas && old.ctx) {
                    const sameRect = old.rect.x === rect.x && old.rect.y === rect.y &&
                        old.rect.width === rect.width && old.rect.height === rect.height;
                    if (sameRect) {
                        // 原样保留：内容与底图缓存继续有效，零重绘
                        this.tileInfos.push(old);
                        this._tileMap.set(key, old);
                        kept++;
                        continue;
                    }
                    // 边缘裁剪矩形变化：画布尺寸收缩/扩展导致边缘块被裁剪，
                    // 像素尺寸随之重分配（内容作废），底图缓存一并作废
                    const dpr = old.dpr;
                    old.rect = rect;
                    // 懒分配：没有画布的块只更新矩形与 dpr 意图，不在这里凭空分配
                    if (old.canvas) {
                        const safe = this._safe_tile_dpr(rect, dpr);
                        old.canvas.width = Math.max(1, Math.ceil(rect.width * safe));
                        old.canvas.height = Math.max(1, Math.ceil(rect.height * safe));
                        old.canvas.style.width = rect.width + 'px';
                        old.canvas.style.height = rect.height + 'px';
                        old.canvas.style.left = rect.x + 'px';
                        old.canvas.style.top = rect.y + 'px';
                        // 画布重分配会重置绘图状态，与 _create_tile_canvas/_recreate_tile 保持一致
                        old.ctx.imageSmoothingEnabled = false;
                        old.ctx.lineCap = 'round';
                        old.ctx.lineJoin = 'round';
                        old.dpr = safe;
                    }
                    this._drop_base_cache(key);
                    this.dirty.add(key);
                    this.tileInfos.push(old);
                    this._tileMap.set(key, old);
                    changed++;
                    continue;
                }
                // 新增块：先按 1x 记意图；仅可见集抬高目标档。
                // 懒分配（阅读器批注层）：**不分配画布**，4K 页整网格 88 块 × 1MiB，
                // 而实际有内容的通常只有几块，真正需要时由 _ensure_tile_canvas 补建。
                // 主画布路径保持原行为（整网格分配，那里每块都有底图内容）。
                if (this._lazyAlloc) {
                    // 懒分配：DPR 直接记目标档（没有画布就没有显存成本），
                    // 不为区分可见/不可见去读布局；也不标脏——空块没有可重建的
                    // 像素，标脏只会让 idle 分片泵一轮轮空转。
                    const info = {
                        col: c, row: r, key, rect, canvas: null, ctx: null,
                        dpr: targetDpr,
                    };
                    this.tileInfos.push(info);
                    this._tileMap.set(key, info);
                    added++;
                    continue;
                }
                const info = { col: c, row: r, key, dpr: allocDpr, rect };
                const { canvas, ctx, dpr: applied } = this._create_tile_canvas(info, allocDpr);
                if (wrapper) wrapper.appendChild(canvas);
                info.canvas = canvas;
                info.ctx = ctx;
                info.dpr = applied;
                // 只有非懒分配会真的建画布，这里才需要可见集（首次读取）。
                if (!visibleKeys) visibleKeys = this.get_visible_keys();
                if (targetDpr > allocDpr && visibleKeys.has(key)) {
                    this._recreate_tile(info, targetDpr, false);
                }
                this.dirty.add(key);
                this.tileInfos.push(info);
                this._tileMap.set(key, info);
                added++;
            }
        }

        // 移除越界块：DOM 摘除**还不够**，必须显式归还 backing store。
        // 只丢引用的话，一整块瓦片的显存要等 GC 才释放；窗口缩放会成批移除。
        for (const [key, info] of prev) {
            if (this._tileMap.has(key)) continue;
            _vp_trace('tile:release', {
                key, bytes: (info.canvas?.width | 0) * (info.canvas?.height | 0) * 4,
            });
            if (info.canvas) {
                if (info.canvas.parentNode) {
                    info.canvas.parentNode.removeChild(info.canvas);
                }
                info.canvas.width = 0;
                info.canvas.height = 0;
            }
            info.canvas = null;
            info.ctx = null;
            this._drop_base_cache(key);
            this.dirty.delete(key);
        }

        // 画布边界变化：四叉树 boundary 随之变化，强制下次全量重建
        this._builtStrokeVersion = -1;

        // 可见集是预算回收区分「可见内容 / 可回收」的依据：有就记下，没有就保持未知。
        if (visibleKeys) this._lastVisibleKeys = visibleKeys;
        this._enforce_byte_budget();

        this.diag_hook?.('resize-grid', { cols, rows, added, removed: prev.size - kept - changed, changed });
        return { added, removed: prev.size - kept - changed, kept };
    }

    for_each_visible(fn) {
        const keys = this.get_visible_keys();
        for (const info of this.tileInfos) {
            // 懒分配：没有画布的块不回调。调用方拿 info.ctx 直接绘制，
            // 空块既无内容也无 ctx，跳过与「画在永远透明的画布上」等价。
            if (info.canvas && keys.has(info.key)) {
                fn(info);
            }
        }
    }

    for_each(fn) {
        for (const info of this.tileInfos) {
            if (!info.canvas) continue;
            fn(info);
        }
    }

    /**
     * 本页瓦片层的常驻像素字节估算（供宿主做像素面积预算）。
     * 只统计本实例持有的画布，不引用全局页表 —— 与文档页数 N 无关。
     *
     * 必须覆盖**所有**保留下来的像素缓冲，任何一项漏记都会让宿主的
     * LRU/预算误以为显存比实际小：
     *   - 瓦片画布（含边缘块的实际像素尺寸）
     *   - 底图缓存条目（与瓦片同 dpr，整整一页的量级）
     *   - 快照池 / 离屏池（整块瓦片 / 整笔尺寸）
     *   - 诊断探针 48×48
     *   - 正在重建中的临时快照 / 离屏画布（已出池、未归还）
     */
    estimate_bytes() {
        let bytes = 0;
        for (const info of this.tileInfos) {
            bytes += canvas_bytes(info.canvas);
        }
        for (const entry of this._baseCaches.values()) {
            bytes += canvas_bytes(entry?.canvas);
        }
        for (const c of this._snapshotPool) bytes += canvas_bytes(c);
        for (const c of this._offscreen_pool) bytes += canvas_bytes(c);
        bytes += canvas_bytes(this._diag_probe);
        bytes += this._inflightSnapshotBytes + this._inflightOffscreenBytes;
        return bytes;
    }

    get_visible_keys() {
        const vr = this._getVisibleRectFn ? this._getVisibleRectFn() : window.main_fetch_visible_rect();
        const { w, h } = this.get_tile_dimensions();
        const keys = new Set();
        if (!this._gridCols || !this._gridRows) {
            this._lastVisibleKeys = keys;
            return keys;
        }
        const sc = Math.max(0, Math.floor(vr.x / w));
        const ec = Math.min(this._gridCols - 1, Math.floor((vr.x + vr.width - 1) / w));
        const sr = Math.max(0, Math.floor(vr.y / h));
        const er = Math.min(this._gridRows - 1, Math.floor((vr.y + vr.height - 1) / h));
        for (let r = sr; r <= er; r++) {
            for (let c = sc; c <= ec; c++) {
                keys.add(this.tile_key(c, r));
            }
        }
        this._lastVisibleKeys = keys;
        return keys;
    }

    info_for_point(x, y) {
        if (!this._gridCols || !this._gridRows) return undefined;
        const { w, h } = this.get_tile_dimensions();
        const col = Math.min(this._gridCols - 1, Math.max(0, Math.floor(x / w)));
        const row = Math.min(this._gridRows - 1, Math.max(0, Math.floor(y / h)));
        return this._tileMap.get(this.tile_key(col, row));
    }

    infos_for_segment(x1, y1, x2, y2, padding = 0, includeEmpty = false) {
        const { w, h } = this.get_tile_dimensions();
        const minX = Math.min(x1, x2) - padding;
        const maxX = Math.max(x1, x2) + padding;
        const minY = Math.min(y1, y2) - padding;
        const maxY = Math.max(y1, y2) + padding;
        const result = [];
        if (!this._gridCols || !this._gridRows) return result;
        const sc = Math.max(0, Math.floor(minX / w));
        const ec = Math.min(this._gridCols - 1, Math.floor(maxX / w));
        const sr = Math.max(0, Math.floor(minY / h));
        const er = Math.min(this._gridRows - 1, Math.floor(maxY / h));
        for (let r = sr; r <= er; r++) {
            for (let c = sc; c <= ec; c++) {
                const info = this._tileMap.get(this.tile_key(c, r));
                // 懒分配：默认只返回**已有画布**的块。没有画布的块一定没有内容，
                // 对「按命中块回读/擦除/预览」的调用方是安全的空操作；需要向空块
                // 落笔的调用方（add_stroke）显式传 includeEmpty=true 再自行补建。
                if (info && (includeEmpty || info.canvas)) result.push(info);
            }
        }
        return result;
    }

    rebuild_tile(info) {
        const rect = info.rect;
        const dpr = info.dpr;

        // 底图缓存与瓦片同 dpr（见 _update_base_cache）；源矩形必须取缓存
        // 自身的像素尺寸，否则 dpr 缓存只被取走左上角 1x 的一块
        const cacheEntry = this._ensure_base_cache(info, dpr);

        const strokes = this._get_stroke_history();
        let relevant = null;
        if (strokes.length > 0) {
            if (this._quadtree) {
                relevant = Array.from(this._quadtree.query({
                    x: rect.x, y: rect.y,
                    width: rect.width, height: rect.height
                }));
                // 四叉树 Set 不保证插入顺序，必须按原始 strokes 顺序排序
                // 确保橡皮擦 destination-out 在绘制 stroke 之后执行
                if (relevant.length > 1) {
                    const stroke_index = this._get_or_build_stroke_index();
                    relevant.sort((a, b) => stroke_index.get(a) - stroke_index.get(b));
                }
            } else {
                relevant = [];
                for (let i = 0; i < strokes.length; i++) {
                    const s = strokes[i];
                    if (!s.bounds) { relevant.push(s); continue; }
                    const b = s.bounds;
                    if (b.maxX < rect.x || b.minX > rect.x + rect.width ||
                        b.maxY < rect.y || b.minY > rect.y + rect.height) {
                        continue;
                    }
                    relevant.push(s);
                }
            }
        }
        const hasContent = !!cacheEntry || (relevant && relevant.length > 0);

        // 懒分配核心：既没有底图也没有命中笔迹的块不该拥有画布。
        // 已有画布（内容被撤销/擦除后变空）仍要清一次，否则残留旧像素。
        if (!hasContent) {
            if (!info.canvas) {
                this.dirty.delete(info.key);
                return;
            }
            const ctx0 = info.ctx;
            ctx0.save();
            ctx0.setTransform(dpr, 0, 0, dpr, -rect.x * dpr, -rect.y * dpr);
            ctx0.clearRect(rect.x, rect.y, rect.width, rect.height);
            ctx0.restore();
            this.dirty.delete(info.key);
            return;
        }

        this._ensure_tile_canvas(info);
        const ctx = info.ctx;

        ctx.save();
        ctx.setTransform(dpr, 0, 0, dpr, -rect.x * dpr, -rect.y * dpr);
        ctx.clearRect(rect.x, rect.y, rect.width, rect.height);

        if (cacheEntry) {
            const cacheCanvas = cacheEntry.canvas;
            ctx.drawImage(
                cacheCanvas,
                0, 0, cacheCanvas.width, cacheCanvas.height,
                rect.x, rect.y, rect.width, rect.height
            );
        }

        // 与重建前的嵌套结构一致：先判「本页有笔迹」，再判「本块命中」。
        // strokes 为空时 relevant 为 null，外层守卫同时保护内层的 .length。
        if (strokes.length > 0) {
            if (relevant.length > 0) {
                ctx.save();
                ctx.beginPath();
                ctx.rect(rect.x, rect.y, rect.width, rect.height);
                ctx.clip();
                if (window.main_reset_context_state) window.main_reset_context_state();
                window.main_render_strokes_to_context(ctx, relevant);
                ctx.restore();
            }
        }

        ctx.restore();
        this.dirty.delete(info.key);
        if (this.diag_hook) {
            this.diag_hook('rebuild', { key: info.key, n: relevant ? relevant.length : 0, hist: strokes.length });
        }
    }

    rebuild_visible(keys) {
        if (!keys) keys = this.get_visible_keys();
        this._lastVisibleKeys = keys;
        this._build_quadtree();
        // 底图缓存由 rebuild_tile 内的 _ensure_base_cache 按块补建
        for (const info of this.tileInfos) {
            if (keys.has(info.key) && this.dirty.has(info.key)) {
                this.rebuild_tile(info);
            }
        }
        this._enforce_byte_budget();
    }

    rebuild_all() {
        this._build_quadtree();
        this._update_base_cache();
        for (const info of this.tileInfos) {
            if (this.dirty.has(info.key)) {
                this.rebuild_tile(info);
            }
        }
        this._enforce_byte_budget();
    }

    /**
     * 渐进全量重建：可见块同步重绘保证首屏立即可见，
     * 其余脏块交给 idle 分片（_drain_dirty_tiles，每片 4 块）。
     *
     * 用于「加载 / 换底图 / 清空重绘」这类 mark_all 后的全量重建路径：
     * 旧实现 rebuild_all 同步重绘全部瓦片，大墨量下用户面对一整帧
     * 数百毫秒的白屏冻结；现在首帧只付可见区的钱，其余在空闲期补齐。
     * 注意：调用方若在 drain 完成前同步读取非可见瓦片像素（导出合成），
     * 读到的可能是旧内容 —— 导出属用户操作，间隔远大于 drain 耗时。
     */
    rebuild_progressive() {
        this._build_quadtree();
        // 底图缓存由 rebuild_tile 内的 _ensure_base_cache 按块补建；
        // 全表同步重绘会在这里把「渐进」变成一次全网格阻塞
        const keys = this.get_visible_keys();
        for (const info of this.tileInfos) {
            if (keys.has(info.key) && this.dirty.has(info.key)) {
                this.rebuild_tile(info);
            }
        }
        this._enforce_byte_budget();
        this._drain_dirty_tiles(keys);
    }

    mark_all() {
        for (const info of this.tileInfos) {
            this.dirty.add(info.key);
        }
    }

    mark_visible() {
        const keys = this.get_visible_keys();
        for (const info of this.tileInfos) {
            if (keys.has(info.key)) {
                this.dirty.add(info.key);
            }
        }
    }

    destroy() {
        this._destroyed = true;
        this._cancel_pending_rebuild();
        this._cancel_dpr_settle();
        this._cancel_idle_shrink();
        for (const info of this.tileInfos) {
            if (info.canvas) {
                if (info.canvas.parentNode) {
                    info.canvas.parentNode.removeChild(info.canvas);
                }
                // 与两个池同口径：摘掉 DOM 只是一半，backing store 必须显式归还，
                // 否则整页网格的显存要等 GC 才释放（多标签/大文档下就是纹理堆积）。
                info.canvas.width = 0;
                info.canvas.height = 0;
            }
            info.canvas = null;
            info.ctx = null;
        }
        this._clear_base_caches();
        if (this._diag_probe) {
            this._diag_probe.width = 0;
            this._diag_probe.height = 0;
            this._diag_probe = null;
        }
        this._baseCacheLoadId = 0;
        // 四叉树与笔画索引持有整份笔画的引用：销毁后必须放掉。
        // 否则同一实例 init_tiles() 复用时，add_stroke 会插进旧树并"同步版本号"，
        // 下一次重建直接命中旧树 —— 清空画布后旧笔画在新内容里复活。
        this._quadtree = null;
        this._builtStrokeVersion = -1;
        this._strokeIndex = null;
        this._strokeIndexVersion = -1;
        this.dirty.clear();
        this._lastVisibleKeys = null;
        this._inflightSnapshotBytes = 0;
        this._inflightOffscreenBytes = 0;
        // 两个池都持有整块瓦片/整笔尺寸的 backing store，destroy 必须显式
        // 归还（原先漏了 _snapshotPool：实例销毁后几十 MB 仍被池引用）。
        this._clear_canvas_pool(this._offscreen_pool);
        this._clear_canvas_pool(this._snapshotPool);
    }

    destroy_all() {
        this.destroy();
    }

    /**
     * 逐瓦片直接渲染一笔（各块按自己的 dpr 变换）。
     * 用于混合 DPR 与离屏面积超限的兜底路径：没有中间画布，
     * 每条瓦片自行承担裁剪，像素结果与离屏 blit 相同。
     */
    _render_stroke_per_tile(stroke, infos) {
        for (const info of infos) {
            this._ensure_tile_canvas(info);
            const ctx = info.ctx;
            const rect = info.rect;
            const dpr = info.dpr;
            ctx.save();
            ctx.setTransform(dpr, 0, 0, dpr, -rect.x * dpr, -rect.y * dpr);
            window.main_render_strokes_to_context(ctx, [stroke]);
            ctx.restore();
            this.dirty.delete(info.key);
        }
    }

    add_stroke(stroke) {
        // 允许单点笔画（点击产生的圆点）：stroke-renderer 以零长线段+圆头绘制，
        // 此前 points.length<2 直接返回会导致点在实时预览可见、翻页后消失
        if (!stroke || !stroke.points || stroke.points.length < 1) return;
        // 关键：递增版本号。否则 _get_or_build_stroke_index 的缓存不会感知新笔画，
        // tile 重建排序时新笔画索引为 undefined（NaN 比较），重放顺序错乱——
        // 多次绘制/擦除后早前的批注会在重建时被错误覆盖而"消失"
        this._strokeVersion++;
        if (this._quadtree) {
            this._quadtree.insert(stroke);
        }
        // 增量路径：新笔画已 insert 进四叉树，同步版本号使后续 rebuild_tile 命中
        // _build_quadtree / _get_or_build_stroke_index 的版本缓存，不再 O(n) 全量重建。
        // 仅当四叉树尚未建立（首次笔画）时置 -1，令下次 rebuild 全量 build（仅此一笔）。
        // 注意：undo/redo/clear 走 mark_strokes_changed（_strokeVersion++ 但不同步），
        // 下次 rebuild 仍会全量重建——保持与既有行为完全一致，仅优化"新增笔画"热路径。
        {
            const _hist = this._get_stroke_history();
            if (this._quadtree) {
                this._builtStrokeVersion = this._strokeVersion;
                if (!this._strokeIndex) this._strokeIndex = new Map();
                this._strokeIndex.set(stroke, _hist.length - 1);
                this._strokeIndexVersion = this._strokeVersion;
            } else {
                this._builtStrokeVersion = -1;
                this._strokeIndexVersion = -1;
            }
        }
        // 命中瓦片的 padding 必须是**实际渲染宽度**的一半，而不是 stroke.lineWidth。
        // 逐段真正落笔的宽度在 storedWidths / variableWidths 里（压力可到
        // lineWidth × 1.1，笔锋还会另改），只用基础线宽会让跨越瓦片边界的粗笔
        // 漏掉相邻块：单块路径没有 clip，越界部分直接画进错误的瓦片再被画布
        // 边界裁掉，表现为笔迹在瓦片接缝处被切掉一条。
        let maxWidth = Number.isFinite(stroke.maxRenderWidth) ? stroke.maxRenderWidth : 0;
        if (!(maxWidth > 0)) {
            maxWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
            // 优先 storedWidths（实时/提交权威值），缺失时回退 variableWidths；避免双数组全量扫描
            const widths = (stroke.storedWidths && stroke.storedWidths.length)
                ? stroke.storedWidths
                : (stroke.variableWidths && stroke.variableWidths.length ? stroke.variableWidths : null);
            if (widths) {
                for (let i = 0; i < widths.length; i++) {
                    if (widths[i] > maxWidth) maxWidth = widths[i];
                }
            }
            // 缓存到 stroke 上：后续 add_stroke/重建命中同一对象时免扫描
            stroke.maxRenderWidth = maxWidth;
        }
        const halfWidth = maxWidth / 2;
        // includeEmpty=true：落笔必须能写进还没有画布的空白块（懒分配由这里补建）。
        let infos = this.infos_for_segment(
            stroke.bounds.minX, stroke.bounds.minY,
            stroke.bounds.maxX, stroke.bounds.maxY,
            halfWidth, true
        );
        if (infos.length === 0) return;

        // 不可见且尚未分配的 tile：跳过分配/绘制，仅标脏。
        // 四叉树已插入该 stroke，进入视口时 rebuild_tile 会创建画布并完整重绘。
        // 已有画布的不可见 tile 仍走增量直绘（比标脏后全量重建便宜）。
        const visibleKeys = this._lastVisibleKeys;
        if (visibleKeys && visibleKeys.size > 0) {
            let deferred = false;
            for (let i = 0; i < infos.length; i++) {
                const info = infos[i];
                if (!info.canvas && !visibleKeys.has(info.key)) {
                    // 不可见空 tile：延迟到进入视口时重建。
                    this.dirty.add(info.key);
                    infos[i] = null;
                    deferred = true;
                } else if (!info.canvas && this.dirty.has(info.key)) {
                    // 此前被延迟过，现在首次进入可见路径：必须全量重建以包含所有已入四叉树的笔画。
                    this.rebuild_tile(info);
                    infos[i] = null;
                    deferred = true;
                }
            }
            if (deferred) infos = infos.filter(Boolean);
            if (infos.length === 0) {
                this._enforce_byte_budget();
                this._release_speculative_pools();
                return;
            }
        }

        /* 单/双 tile —— 直接逐 tile 渲染，避免 offscreen 分配 + blit 开销。
         * 扇出 <= 2 时两次直绘比 1 次离屏渲染 + 分配/clear + N 次 drawImage 更便宜。
         * 多 tile 同 DPR 时仍走 offscreen 单次渲染+blit（扇出越大收益越高）。 */
        if (infos.length <= 2) {
            this._render_stroke_per_tile(stroke, infos);
            this._enforce_byte_budget();
            this._release_speculative_pools();
            return;
        }

        const mainDpr = infos[0].dpr;
        if (infos.some(i => i.dpr !== mainDpr)) {
            this._render_stroke_per_tile(stroke, infos);
            this._enforce_byte_budget();
            this._release_speculative_pools();
            return;
        }

        /* 多 tile 同 DPR —— 预渲染到 offscreen canvas，drawImage 复合各 tile */
        // 离屏区域取「笔画包围盒 ∩ 命中瓦片并集」：原实现按整笔包围盒分配，
        // 一条横跨整页的长对角线在 DPR=4 时是数千万像素的 backing store
        // （上百 MB），而真正会被 blit 的只有命中瓦片覆盖的那部分，
        // 交集之外的像素没有任何去向。
        let unionX0 = Infinity, unionY0 = Infinity, unionX1 = -Infinity, unionY1 = -Infinity;
        for (const info of infos) {
            const r = info.rect;
            if (r.x < unionX0) unionX0 = r.x;
            if (r.y < unionY0) unionY0 = r.y;
            if (r.x + r.width > unionX1) unionX1 = r.x + r.width;
            if (r.y + r.height > unionY1) unionY1 = r.y + r.height;
        }
        const sx = Math.max(stroke.bounds.minX - halfWidth, unionX0);
        const sy = Math.max(stroke.bounds.minY - halfWidth, unionY0);
        const sw = Math.max(1, Math.min(stroke.bounds.maxX + halfWidth, unionX1) - sx);
        const sh = Math.max(1, Math.min(stroke.bounds.maxY + halfWidth, unionY1) - sy);

        // 从池中获取或创建 offscreen canvas
        const offscreen_w = Math.ceil(sw * mainDpr);
        const offscreen_h = Math.ceil(sh * mainDpr);
        if (offscreen_w >= CANVAS_MAX_SIDE || offscreen_h >= CANVAS_MAX_SIDE ||
            offscreen_w * offscreen_h > OFFSCREEN_MAX_PIXELS) {
            // 面积超限：整笔预渲染省下的只是 blit，却要一张上百 MB 的临时画布
            this._render_stroke_per_tile(stroke, infos);
            return;
        }
        let offscreen = null, reused = false;
        // 只有尺寸**完全相同**才复用。原实现按「>=」找，找到后又赋值 width/height
        // 改成精确尺寸 —— 而给 canvas 赋尺寸必然重分配 backing store，于是池
        // 一次也没真正省到分配，还白扫一遍并白占内存。
        for (let i = this._offscreen_pool.length - 1; i >= 0; i--) {
            const c = this._offscreen_pool[i];
            if (c.width === offscreen_w && c.height === offscreen_h) {
                offscreen = this._offscreen_pool.splice(i, 1)[0];
                reused = true;
                break;
            }
        }
        if (!offscreen) {
            offscreen = document.createElement('canvas');
            offscreen.width = offscreen_w;
            offscreen.height = offscreen_h;
        }
        // 已出池、未归还：计入在途字节（estimate_bytes 在重建/落笔中途也准确）。
        this._inflightOffscreenBytes = canvas_bytes(offscreen);
        const offCtx = offscreen.getContext('2d');
        if (reused) {
            // 复用节点要清掉上一笔的像素；clearRect 不重分配 backing store。
            offCtx.setTransform(1, 0, 0, 1, 0, 0);
            offCtx.clearRect(0, 0, offscreen_w, offscreen_h);
        }
        offCtx.setTransform(mainDpr, 0, 0, mainDpr, -sx * mainDpr, -sy * mainDpr);
        window.main_render_strokes_to_context(offCtx, [stroke]);

        /* 将预渲染结果 blit 到各 tile，仅绘制 tile 与 stroke 交集区域 */
        // 直接遍历命中列表：tileInfos 全表遍历 + uniqueKeys 过滤是同一集合的
        // 两倍开销（大网格上每笔都扫一遍全部瓦片）。
        for (const info of infos) {
            const rect = info.rect;
            const clipX = Math.max(rect.x, sx);
            const clipY = Math.max(rect.y, sy);
            const clipR = Math.min(rect.x + rect.width, sx + sw);
            const clipB = Math.min(rect.y + rect.height, sy + sh);
            const clipW = Math.ceil(clipR - clipX);
            const clipH = Math.ceil(clipB - clipY);
            if (clipW <= 0 || clipH <= 0) continue;
            this._ensure_tile_canvas(info);
            const ctx = info.ctx;
            // 变换必须用**补齐后**这块自己的 dpr：懒分配块可能刚按目标档建出来，
            // 而 mainDpr 是分配前分组时读到的旧值，拿它做变换会把笔迹画小/画偏。
            // 离屏源矩形仍按 mainDpr 换算（离屏画布就是按它渲染的）。
            const dpr = info.dpr;

            ctx.save();
            ctx.setTransform(dpr, 0, 0, dpr, -rect.x * dpr, -rect.y * dpr);
            ctx.drawImage(
                offscreen,
                Math.round((clipX - sx) * mainDpr), Math.round((clipY - sy) * mainDpr),
                clipW * mainDpr, clipH * mainDpr,
                clipX, clipY, clipW, clipH
            );
            ctx.restore();
            this.dirty.delete(info.key);
        }

        this._release_offscreen(offscreen);
        this._release_speculative_pools();
    }

    _release_offscreen(c) {
        this._inflightOffscreenBytes = 0;
        // 池化本身只是有界复用（≤2）：是否保留由操作边界的
        // _release_speculative_pools 决定（没有排队重建时立即归还）。
        if (this._offscreen_pool.length >= this._OFFSCREEN_POOL_MAX) {
            // 与快照池同口径：淘汰最旧的一张并立即释放其 backing store。
            const old = this._offscreen_pool.shift();
            old.width = 0;
            old.height = 0;
        }
        this._offscreen_pool.push(c);
        // 入池可能把常驻量顶过预算：池是最先该丢的一层。
        this._enforce_byte_budget();
    }
}

window.TileRenderer = TileRenderer;
window.tileRenderer = new TileRenderer();
