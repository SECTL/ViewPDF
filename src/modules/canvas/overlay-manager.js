/**
 * OverlayManager —— 实时预览覆盖层（屏幕空间 canvas）的唯一定义与管理。
 *
 * 从 RealtimeBatchDrawManager 中抽取，供阅读器 / 小黑板复用。
 *
 * 注：主画布**当前没有实时预览覆盖层**（笔迹直接落瓦片层），因此本类没有
 * "由容器自建 canvas" 的入口——覆盖层一律由调用方创建后经 attach() 注入。
 *
 * 职责：
 *   - 持有 overlay canvas / ctx / dpr（**唯一所有者**：像素释放与 DOM 摘除都在此）
 *   - 依据 ResolutionController 计算动态 DPR（屏幕空间，以显示 DPR 为上限）
 *   - 视图变换（setTransform）由外部注入的锚点提供
 *   - 展示尺寸与 DPR 只有一条写入路径（_apply_geometry）：改像素尺寸必然
 *     清空内容，故一律走「快照 → 重设 → 回写」，并在无变化时提前返回
 *   - 局部 / 全量清除、缩放期间显隐
 *
 * 注：曾经存在一套"笔画进行中把 DPR 调整顺延到 end_stroke"的机制
 * （begin_stroke/end_stroke/request_dpr + 迟滞定时器）。_apply_geometry
 * 的内容快照已独立保证"未提交笔迹不闪断"，顺延机制失去存在理由，且会让
 * 笔画期间的真实尺寸变化被无声丢弃，故整体移除：笔画进行中调用 resize() /
 * sync_dpr_now() 现在立即生效，未提交的预览由快照续上。
 */
class OverlayManager {
    constructor(options = {}) {
        this.resolution = options.resolution || null; // 缺省运行时取 window.ResolutionController
        this.canvas = null;
        this.ctx = null;
        this.dpr = 1;

        this._displayW = 0;
        this._displayH = 0;

        this.invalidate_transform();

        this._transformProvider = null;
        this._warnedNoProvider = false;

        // set_rect_anchor 的锚点矩形缓存：getBoundingClientRect 会强制同步布局，
        // 而 flush 每帧都会问一次变换。几何变化一律经 invalidate_transform()，
        // 缩放变化则单独比对 scale，命中缓存时零布局读。
        this._anchorOrigin = null;
        this._anchorScale = 0;

        this._contextAttributes = options.contextAttributes || { willReadFrequently: false };

        // 空闲隐藏：clear() 之后覆盖层是空的，却仍是一张全视口透明图层参与每帧合成
        // （4K@150% 达 14.7M 设备像素 / 59MB）。下一次落笔的 flush 第一步就是
        // sync_transform()，在那里恢复可见即可保证绘制不丢。与显式 hide()（缩放期、
        // 由 _forcedHidden 记录）分开，缩放隐藏不会被一次 flush 提前解除。
        this._idleHidden = false;
        this._forcedHidden = false;

        // 自上次清除以来已画内容的设备像素包围盒（batch-draw 每次 flush 后喂入）。
        // null = 未知/为空。_apply_geometry 改画布尺寸时只快照这块区域：
        // 4K 下整张覆盖层是 33~75M 像素（132~298MB），而一笔预览只有几万像素，
        // 全画布拷贝与回写纯属把最大的一张纹理来回搬。
        this._contentDevice = null;
        // 快照 scratch：只在「主画布 + 快照 ≤ 像素预算」时取用；装不下时宁可
        // 这一帧不保留预览内容（batch-draw 下一帧按脏区重画），也不让两块整
        // 覆盖层同时常驻。显式初始化为 null，判断与 destroy 断言才有稳定语义。
        this._snapshotCanvas = null;

        // sync_transform 写下的设备空间变换（scale*dpr 与原点），
        // 供 clear / 内容包围盒折算复用，避免每帧重读覆盖层自身矩形。
        this._deviceScale = 0;
        this._deviceOx = 0;
        this._deviceOy = 0;
    }

    _res() {
        return this.resolution || window.ResolutionController;
    }

    _calc_dpr(scale, css_w, css_h) {
        const res = this._res();
        if (res && res.calc_overlay_dpr) {
            // 画布尺寸只用于像素预算收敛（4K 上 6x 超采样面积是 1080p 的 4 倍）；
            // 不传时与控制器的旧口径完全一致。
            return res.calc_overlay_dpr(scale, { css_w, css_h });
        }
        // 控制器缺失属于加载顺序被破坏（index.html 已保证 Wave 0 先加载它）。
        // 此处刻意**不复刻**一套公式：复刻出的第二份实现会与控制器的口径静默
        // 漂移，让"唯一事实来源"名存实亡。退回 1x 是安全降级，报错让问题可见。
        console.error('[OverlayManager] ResolutionController 未就绪，覆盖层降级为 1x');
        return 1;
    }

    /**
     * 注入任意的视图变换提供器（底层原语）。
     * 返回内容原点 (0,0) 在屏幕上的位置与缩放：{ scale, originX, originY }。
     * 绝大多数调用方要的是"以某元素的实时矩形为锚"，直接用 set_rect_anchor 即可。
     */
    set_transform_provider(fn) {
        this._transformProvider = fn;
    }

    /**
     * 以「锚点元素的实时屏幕矩形」为变换锚点（阅读器 / 小黑板共用写法）。
     *
     * 内容原点 (0,0) 的屏幕位置 = 锚点元素 getBoundingClientRect() 的 left/top。
     * 该 rect 自动包含滚动、缩放、容器 padding、工具栏高度等全部偏移；
     * 而任何基于状态值（coord.get_origin / last_transform.x）的推算都会因
     * 状态滞后或基础偏移缺失而偏离——小黑板曾因此整体偏移 ~112px
     * （表现为"绘制中位置错、抬笔后正常"）。把该模式固化为唯一写法，
     * 是为了让新接入的上下文不再有机会走错路径。
     *
     * @param {object} opts
     * @param {() => ({left:number, top:number}|null)} [opts.get_rect] - 取锚点元素实时矩形
     * @param {() => ({left:number, top:number}|null)} [opts.get_cached_rect] - 由调用方已缓存的
     *        几何纯算术推导出的锚点矩形（不得读 DOM）。可用时优先于 get_rect：
     *        getBoundingClientRect 在样式写入之后调用会强制同步布局，而锚点矩形只是
     *        wrapper 视口原点（含滚动/平移）+ 页内偏移 × scale 的平移，全部输入都在
     *        调用方的缓存里。返回 null 表示缓存不足以给出答案，退回 get_rect。
     * @param {() => number} [opts.get_scale] - 当前缩放
     * @param {() => ({x:number, y:number})} [opts.fallback_origin] - 矩形取不到时的原点兜底
     */
    set_rect_anchor({ get_rect, get_cached_rect, get_scale, fallback_origin } = {}) {
        // 换锚点即换几何来源，旧缓存不再可信
        this._anchorOrigin = null;
        this._anchorScale = 0;
        this.set_transform_provider(() => {
            const scale = (get_scale ? get_scale() : 1) || 1;
            // 锚点矩形只在几何变化后才可能变：所有几何变化路径都会调
            // invalidate_transform()（翻页 / 平移 / 缩放 / 面板 / resize），
            // 未失效且缩放未变时复用上次读数，避免每帧 flush 都做一次
            // getBoundingClientRect（在样式写入后读矩形 = 强制同步布局）。
            // 取不到矩形（页面元素尚未创建）时不缓存：元素一出现必须立即取到。
            if (!this._anchorOrigin || this._anchorScale !== scale) {
                // 缓存几何优先：纯算术、零布局。只有调用方给不出缓存答案时
                // 才退回实时矩形（getBoundingClientRect）。
                let r = get_cached_rect ? get_cached_rect() : null;
                if (!r && get_rect) r = get_rect();
                if (!r) {
                    const fb = fallback_origin ? fallback_origin() : null;
                    return { scale, originX: fb ? fb.x : 0, originY: fb ? fb.y : 0 };
                }
                this._anchorOrigin = { x: r.left, y: r.top };
                this._anchorScale = scale;
            }
            return { scale, originX: this._anchorOrigin.x, originY: this._anchorOrigin.y };
        });
    }

    /**
     * 使视图变换缓存失效，下一帧 sync_transform 会重新对齐。
     * 页面几何变化（翻页、滚动、布局调整）后调用——外层模块需要重置变换时
     * 走这里，而不是直接去写 _transformScale 等内部字段。
     */
    invalidate_transform() {
        this._transformScale = 0;
        this._transformX = 0;
        this._transformY = 0;
        // 设备空间变换缓存与它同源失效
        this._deviceScale = 0;
        this._deviceOx = 0;
        this._deviceOy = 0;
        // 锚点矩形与变换同源失效：下一帧 sync_transform 重新读一次。
        this._anchorOrigin = null;
        this._anchorScale = 0;
        // 覆盖层自身矩形同样会变（面板滑入、窗口最大化/贴靠、容器几何调整）。
        // 不一起失效的话，sync_transform 的 ox = originX - self.left 会用过期基准，
        // 预览相对已提交笔迹整体偏移。attach/resize/clear 都经此入口，改一处即可。
        this._selfRect = null;
    }

    /** 注入已存在的 canvas（阅读器全局覆盖层 / 小黑板路径）。 */
    attach(canvas, ctx, screenW, screenH) {
        this.canvas = canvas;
        this.ctx = ctx || (canvas ? canvas.getContext('2d', this._contextAttributes) : null);
        this._idleHidden = false;
        this._forcedHidden = false;
        this._contentDevice = null;
        this._deviceScale = 0;
        this._deviceOx = 0;
        this._deviceOy = 0;
        if (canvas) canvas.style.visibility = '';
        this._displayW = 0;   // 先清空旧值，让 _apply_geometry 不做「同尺寸」判定
        this._displayH = 0;
        this.dpr = this._calc_dpr(1, screenW, screenH);
        this._apply_geometry(screenW, screenH, this.dpr, true, true);
        if (this.ctx) this.ctx.imageSmoothingEnabled = false;
        this.invalidate_transform();
    }

    /**
     * 视口尺寸变化：重算 DPR 并重设画布像素尺寸。
     *
     * 与 DPR 调整共用同一条几何路径 —— 两者都改写 canvas.width/height，
     * 也就都会清空内容。此前 resize 自己实现一份，代价有两个：
     *   - 丢了内容快照：绘制中窗口被改变时，未提交的整段笔迹预览直接消失
     *     （类头注释与 CHANGELOG 都承诺过「resize 前存快照」，实际只有 DPR
     *     路径做到了）；
     *   - 尺寸完全没变也重分配一次全屏画布：阅读器每次容器几何变化都会调到这里
     *     （高度变化、面板显隐等），视口本身未变时纯属白清空一次。
     */
    resize(screenW, screenH) {
        this._apply_geometry(screenW, screenH, this._calc_dpr(1, screenW, screenH), false, true);
        // 展示尺寸未变但锚点元素可能已移动，变换缓存照样作废，下一帧重新对齐
        this.invalidate_transform();
    }

    /**
     * 展示尺寸的健壮化：非有限 / 非正数一律回落到 1，荒谬巨大值钳到 1e6。
     * 曾经 NaN 会一路写进 canvas.width（赋 NaN 得到 0），整张覆盖层静默失效。
     */
    _sanitize_dim(v) {
        const n = Math.round(Number(v));
        if (!Number.isFinite(n) || n <= 0) return 1;
        return Math.min(n, 1e6);
    }

    /**
     * 本实例常驻的全部像素缓冲字节（覆盖层画布 + 快照 scratch）。
     * 快照 scratch 是第二张整覆盖层量级的画布，只算主画布会低估一倍。
     */
    estimate_bytes() {
        const px = (c) => (c && c.width > 0 && c.height > 0 ? c.width * c.height * 4 : 0);
        return px(this.canvas) + px(this._snapshotCanvas);
    }

    /**
     * 应用展示尺寸与 DPR —— **改写画布像素尺寸的唯一实现**。
     *
     * canvas.width/height 一经赋值内容即被清空，故先把旧内容转成快照、改完
     * 立刻回写，避免「预览笔迹突然消失」的闪断：
     *   - 仅 DPR 变化（逻辑尺寸不变）：快照等比回写，像素级无损；
     *   - 逻辑尺寸也变了：按 1:1 回写。此时平移量（锚点）与缩放都已不同，
     *     拉伸只会让未提交的笔迹先变形一次；等比原样保留至少形状是对的，
     *     下一帧的增量绘制会补齐。
     *
     * 像素尺寸在这里再做一次最终夹取（controller.clamp_overlay_dpr）：
     * 预算是硬上限，任何调用方绕过 calc_overlay_dpr 也不能让它溢出。
     * 内部路径（attach / resize / sync_dpr_now）的 DPR 已经由 _calc_dpr 走过
     * 同一套夹取，传 clamped=true 可省掉第二次二分搜索；外部直接调用本方法时
     * 默认仍夹，预算保证不因这个快捷方式放松。
     * @param {number} displayW/displayH 展示尺寸（CSS 像素）
     * @param {number} newDpr 目标 DPR
     * @param {boolean} [force] 同尺寸同 DPR 时是否仍然重设（attach 用）
     * @param {boolean} [clamped] newDpr 是否已由 _calc_dpr 夹取过
     * @returns {boolean} 是否真的改动了画布
     */
    _apply_geometry(displayW, displayH, newDpr, force = false, clamped = false) {
        const w = this._sanitize_dim(displayW);
        const h = this._sanitize_dim(displayH);
        const res = this._res();
        let dpr = (Number.isFinite(newDpr) && newDpr > 0) ? newDpr : 1;
        if (!clamped && res && typeof res.clamp_overlay_dpr === 'function') {
            dpr = res.clamp_overlay_dpr(dpr, w, h);
        }
        const prevW = this._displayW;
        const prevH = this._displayH;
        const unchanged = !force && w === prevW && h === prevH && dpr === this.dpr;
        this._displayW = w;
        this._displayH = h;
        if (unchanged) return false;      // 无变化：resize 只会白清空一次
        if (!this.canvas) { this.dpr = dpr; return false; }

        const sizeChanged = (w !== prevW || h !== prevH);
        const oldPixelW = this.canvas.width;
        const oldPixelH = this.canvas.height;

        // 目标画布像素数（严格口径）：预算由控制器给，物理上限控制器也夹过。
        let newPixelW = Math.max(1, Math.ceil(w * dpr));
        let newPixelH = Math.max(1, Math.ceil(h * dpr));
        const budget = (res && typeof res.overlay_pixel_budget === 'function')
            ? res.overlay_pixel_budget() : Infinity;
        // clamped 捷径的廉价复核：_calc_dpr 夹取时用的是原始入参，而这里的 w/h
        // 已经 sanitize（取整 / 1e6 钳位），极端值下真实像素可能比夹取时估计的
        // 略大。越过任何上限就退回完整夹取，硬上限不因捷径放松（正常路径不进这里）。
        if (clamped && res && typeof res.clamp_overlay_dpr === 'function') {
            const maxSide = res.MAX_CANVAS_SIDE || Infinity;
            const maxArea = res.MAX_CANVAS_AREA || Infinity;
            if (newPixelW >= maxSide || newPixelH >= maxSide ||
                newPixelW * newPixelH > Math.min(budget, maxArea)) {
                dpr = res.clamp_overlay_dpr(dpr, w, h);
                newPixelW = Math.max(1, Math.ceil(w * dpr));
                newPixelH = Math.max(1, Math.ceil(h * dpr));
            }
        }
        // 硬预算在任何**时刻**都成立，不只稳态：放大后的主画布与旧快照 scratch
        // 不得同时越过预算。旧 scratch 装不下就先归还，再决定要不要新快照。
        if (this._snapshotCanvas) {
            const scratchPx = this._snapshotCanvas.width * this._snapshotCanvas.height;
            if (scratchPx > 0 && newPixelW * newPixelH + scratchPx > budget) {
                this._snapshotCanvas.width = 0;
                this._snapshotCanvas.height = 0;
            }
        }

        // 快照只取「已画内容」所在区域，而不是整张覆盖层：
        // 4K 下整张是 33~75M 像素，一笔预览只有几万像素；全画布快照等于把
        // 最大的一张纹理再分配一遍、再拷贝一遍、再回写一遍。
        // 快照画布按区域尺寸复用同一张 scratch（_snapshotCanvas），区域不变时
        // 连 width/height 都不写（写一次就是一次 backing store 重分配）。
        // 内存硬上限：快照是本操作内的临时缓冲，允许短暂存在（内容不闪断），
        // 但稳态是否保留由方法末尾的预算检查决定（超预算立刻归还）。
        let snapshot = null;
        let snapRect = null;
        // 仅在有已记录内容时才做昂贵的快照/恢复：idleHidden 或无内容边界表示画布逻辑为空，
        // width/height 赋值会清空 backing store，直接 resize+clear 即可。
        const hasKnownContent = !this._idleHidden && this._contentDevice != null;
        if (this.ctx && hasKnownContent && oldPixelW > 0 && oldPixelH > 0) {
            snapRect = this._snapshot_rect(oldPixelW, oldPixelH);
            if (snapRect) {
                // 只增不减：区域在一笔之内会逐帧变大，按 64px 取整后一张 scratch
                // 通常只分配一次；写 width/height 就是一次 backing store 重分配。
                // 取整不得越过物理单边上限（16384 是黑画布）：宁可少取整几像素。
                const maxSide = ((res && res.MAX_CANVAS_SIDE) || 16384) - 1;
                const needW = Math.min(maxSide, Math.max(64, Math.ceil(snapRect.w / 64) * 64));
                const needH = Math.min(maxSide, Math.max(64, Math.ceil(snapRect.h / 64) * 64));
                // 主画布 + 快照会超预算：不取快照。宁可让预览笔迹闪一帧
                // （batch-draw 下一帧按脏包围盒重画），也不让两块整覆盖层并存。
                if (newPixelW * newPixelH + needW * needH <= budget) {
                    if (!this._snapshotCanvas) this._snapshotCanvas = document.createElement('canvas');
                    snapshot = this._snapshotCanvas;
                    if (snapshot.width < needW) snapshot.width = needW;
                    if (snapshot.height < needH) snapshot.height = needH;
                    const snapCtx = snapshot.getContext('2d');
                    snapCtx.clearRect(0, 0, snapRect.w, snapRect.h);
                    snapCtx.drawImage(this.canvas, snapRect.x, snapRect.y, snapRect.w, snapRect.h,
                        0, 0, snapRect.w, snapRect.h);
                }
            }
        }

        this.dpr = dpr;
        // width/height 赋值 = 重分配 backing store 并清空内容：只写真正变化的那一维。
        // 只改宽时再写一次同值的高，等于把刚分配好的位图又清一次，快照回写也跟着白跑。
        if (this.canvas.width !== newPixelW) this.canvas.width = newPixelW;
        if (this.canvas.height !== newPixelH) this.canvas.height = newPixelH;
        this.canvas.style.width = w + 'px';
        this.canvas.style.height = h + 'px';
        // 几何（含像素尺寸/位置）已变，覆盖层自身视口矩形缓存立即失效，
        // 下次 sync_transform/clear 重新取数，避免用过期的自身原点折算偏移
        this._selfRect = null;

        if (snapshot) {
            this.ctx.save();
            this.ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (sizeChanged) {
                // 逻辑尺寸也变了：1:1 回写（同旧实现的行为）
                this.ctx.imageSmoothingEnabled = false;
                this.ctx.drawImage(snapshot, 0, 0, snapRect.w, snapRect.h,
                    snapRect.x, snapRect.y, snapRect.w, snapRect.h);
            } else {
                // 仅 DPR 变化：等比回写，保持物理覆盖（避免注释与实现漂移）
                this.ctx.imageSmoothingEnabled = true;
                const kx = this.canvas.width / oldPixelW;
                const ky = this.canvas.height / oldPixelH;
                this.ctx.drawImage(snapshot, 0, 0, snapRect.w, snapRect.h,
                    snapRect.x * kx, snapRect.y * ky, snapRect.w * kx, snapRect.h * ky);
            }
            this.ctx.restore();
            this.ctx.imageSmoothingEnabled = false;

            // 回写后内容在新画布上的包围盒：DPR 变化按比例放大，尺寸变化保持原位
            if (this._contentDevice && snapRect) {
                const kx = oldPixelW > 0 ? this.canvas.width / oldPixelW : 1;
                const ky = oldPixelH > 0 ? this.canvas.height / oldPixelH : 1;
                if (sizeChanged) {
                    this._contentDevice = {
                        x0: Math.max(0, this._contentDevice.x0),
                        y0: Math.max(0, this._contentDevice.y0),
                        x1: Math.min(this.canvas.width, this._contentDevice.x1),
                        y1: Math.min(this.canvas.height, this._contentDevice.y1),
                    };
                } else {
                    this._contentDevice = {
                        x0: this._contentDevice.x0 * kx, y0: this._contentDevice.y0 * ky,
                        x1: this._contentDevice.x1 * kx, y1: this._contentDevice.y1 * ky,
                    };
                }
            }
        } else {
            // 未恢复快照：若像素缓冲被重分配则内容已清空；无已知内容也不保留 stale bounds。
            const pixelSizeChanged = (newPixelW !== oldPixelW || newPixelH !== oldPixelH);
            if (pixelSizeChanged || !hasKnownContent) {
                this._contentDevice = null;
            }
        }


        // 放不下就显式归还（下次需要时再分配），绝不让它把覆盖层总量顶出预算。
        if (this._snapshotCanvas) {
            const scratchPx = this._snapshotCanvas.width * this._snapshotCanvas.height;
            if (this.canvas.width * this.canvas.height + scratchPx > budget) {
                this._snapshotCanvas.width = 0;
                this._snapshotCanvas.height = 0;
            }
        }

        this.invalidate_transform();
        return true;
    }

    /**
     * 快照源区域（设备像素）：已画内容包围盒 ∩ 旧画布，外放 2px 吸收抗锯齿边缘。
     * 内容包围盒未知时退回整张画布（安全，只是贵）——未知只可能来自
     * 「有绘制但没经 batch-draw 通知」，不能假设为空。
     * @returns {{x:number,y:number,w:number,h:number}|null} null = 内容全在画布外
     */
    _snapshot_rect(oldW, oldH) {
        const b = this._contentDevice;
        if (!b) return { x: 0, y: 0, w: oldW, h: oldH };
        const pad = 2;
        const x = Math.max(0, Math.floor(b.x0) - pad);
        const y = Math.max(0, Math.floor(b.y0) - pad);
        const x2 = Math.min(oldW, Math.ceil(b.x1) + pad);
        const y2 = Math.min(oldH, Math.ceil(b.y1) + pad);
        if (!(x2 > x) || !(y2 > y)) return null;
        return { x, y, w: x2 - x, h: y2 - y };
    }

    /**
     * 记录「自上次清除以来已画内容」的用户空间包围盒（batch-draw 在每次 flush
     * 之后调用）。此刻 ctx 变换刚由 sync_transform 写好，折算成设备像素后存下，
     * 之后即使变换被作废（缩放中）也仍指向画布上那些真实像素。
     */
    note_content_bounds(b) {
        if (!b || this._deviceScale <= 0) { this._contentDevice = null; return; }
        const s = this._deviceScale;
        const x0 = b.x * s + this._deviceOx;
        const y0 = b.y * s + this._deviceOy;
        const x1 = b.x2 * s + this._deviceOx;
        const y1 = b.y2 * s + this._deviceOy;
        const cur = this._contentDevice;
        if (!cur) {
            this._contentDevice = { x0, y0, x1, y1 };
        } else {
            if (x0 < cur.x0) cur.x0 = x0;
            if (y0 < cur.y0) cur.y0 = y0;
            if (x1 > cur.x1) cur.x1 = x1;
            if (y1 > cur.y1) cur.y1 = y1;
        }
    }

    /**
     * 立即应用 DPR（无迟滞），用于设置变更 / 上下文注册刷新 / 显示器变化。
     * 既然被显式调用，就以最终值收敛；目标与当前相同则由 _apply_geometry
     * 提前返回，不会白清空一次画布。
     */
    sync_dpr_now(scale) {
        const size = this._ensure_display_size();
        this._apply_dpr(this._calc_dpr(scale, size.w, size.h), true);
    }

    /**
     * 立即应用新 DPR（无迟滞）：尺寸取当前展示尺寸，走同一条几何路径。
     * clamped 为 true 表示 newDpr 已经过 _calc_dpr 的预算夹取（sync_dpr_now 即如此）。
     */
    _apply_dpr(newDpr, clamped = false) {
        const size = this._ensure_display_size();
        this._apply_geometry(size.w, size.h, newDpr, false, clamped);
    }

    /**
     * 确保已知展示尺寸：外部直接注入 canvas（黑板 / 阅读器）时 _displayW/H 可能为 0，
     * 此时从 canvas 的 CSS 尺寸或布局尺寸推断，避免把画布缩成 1px。
     */
    _ensure_display_size() {
        if (this._displayW > 0 && this._displayH > 0) {
            return { w: this._displayW, h: this._displayH };
        }
        const c = this.canvas;
        if (!c) return { w: 1, h: 1 };
        const cssW = parseFloat(c.style.width);
        const cssH = parseFloat(c.style.height);
        const w = (cssW > 0 ? cssW : (c.clientWidth || c.width)) || 1;
        const h = (cssH > 0 ? cssH : (c.clientHeight || c.height)) || 1;
        this._displayW = w;
        this._displayH = h;
        return { w, h };
    }

    _fetch_view_transform() {
        if (this._transformProvider) {
            const t = this._transformProvider();
            return {
                scale: t && t.scale != null ? t.scale : 1,
                originX: t && t.originX != null ? t.originX : 0,
                originY: t && t.originY != null ? t.originY : 0
            };
        }
        // 未注入 provider 时无从得知内容原点的屏幕位置。此前这里读的是
        // window.state.canvasX/canvasY —— 那是主画布专属的旧约定，而主画布
        // 根本没有覆盖层（笔迹直接落瓦片层），该分支实际无人到达。
        // 保留一个会告警的单位变换，比留一份平时不生效、主画布一旦接覆盖层
        // 就会算错的"老约定"更安全。
        if (!this._warnedNoProvider) {
            this._warnedNoProvider = true;
            console.warn('[OverlayManager] 未注入变换锚点，覆盖层变换回退为单位矩阵');
        }
        return { scale: 1, originX: 0, originY: 0 };
    }

    /**
     * 读取覆盖层画布自身的视口矩形（带缓存，几何变化时才失效）。
     * 覆盖层画布的位置很少变动（仅 resize / 几何重建时改变），故缓存可避免
     * 每帧 getBoundingClientRect 的布局抖动；sync_transform 的缓存命中路径
     * 也不会触达此处。
     */
    _read_self_rect() {
        if (!this._selfRect) {
            this._selfRect = this.canvas
                ? this.canvas.getBoundingClientRect()
                : { left: 0, top: 0, width: 0, height: 0 };
        }
        return this._selfRect;
    }

    sync_transform() {
        if (!this.ctx) return;
        // 落笔前的第一步：解除空闲隐藏。必须在下面的 transform 早退**之前**，
        // 否则纯平移后 transform 未变，画布会一直隐藏、实时预览看不见。
        if (this._idleHidden) {
            this._idleHidden = false;
            if (!this._forcedHidden) this.canvas.style.visibility = '';
        }
        const dpr = this.dpr;
        const { scale, originX, originY } = this._fetch_view_transform();
        if (this._transformScale === scale &&
            this._transformX === originX &&
            this._transformY === originY) {
            return;
        }
        this._transformScale = scale;
        this._transformX = originX;
        this._transformY = originY;
        // 锚点 originX/originY 是「内容原点(0,0)」的视口绝对坐标；但覆盖层画布
        // 自身未必位于视口 (0,0)（被父级 transform/定位偏移、或面板滑入过渡中）。
        // 必须把锚点折算到「覆盖层画布自身坐标系」，否则预览会整体偏移一个等于
        // 覆盖层相对视口原点的偏移量，与已提交笔迹（位于锚点元素内、随其变换）
        // 错位（历史表现为"绘制中位置错、抬笔后正常"的 ~112px 类偏移）。
        // 当覆盖层确在视口 (0,0) 时 ox==originX，与旧实现等价，属严格泛化。
        const self = this._read_self_rect();
        const ox = originX - self.left;
        const oy = originY - self.top;
        this._deviceScale = scale * dpr;
        this._deviceOx = ox * dpr;
        this._deviceOy = oy * dpr;
        this.ctx.setTransform(
            this._deviceScale, 0, 0, this._deviceScale,
            this._deviceOx, this._deviceOy
        );
    }

    /**
     * 清除：dirty 为 {x,y,x2,y2} 时仅局部清除（按视图变换换算到设备像素），否则全量。
     *
     * 清除**不改变**当前变换：clearRect 在用户空间执行，把目标设备矩形用当前
     * 变换的逆映射回去即可。此前这里先 setTransform(identity)、清完再让整个
     * 变换缓存失效；现在 ctx 变换与覆盖层自身矩形保持有效，只失效锚点矩形
     * （页面可能在两次落笔之间被平移，而平移路径不一定会调 invalidate_transform，
     * 旧实现正是靠这里顺带失效来兜底的）。下一帧仍会重读一次锚点，但不再
     * 重设矩阵，也不再重读覆盖层自身矩形。
     */
    clear(dirty) {
        if (!this.ctx) return;
        // 已清空并隐藏：画布必为空，再清一次（尤其是不带脏区的全量清）纯属空转。
        // 任何绘制前都会先 sync_transform() 解除隐藏，所以这里不会漏清真实内容。
        if (this._idleHidden) {
            this._contentDevice = null;
            return;
        }

        const dpr = this.dpr;
        if (this._transformScale > 0) {
            // ctx 的当前变换就是缓存值：直接在用户空间清除，缓存保持有效，
            // 下一帧 sync_transform 零布局读、零矩阵写。
            // 设备原点用 sync_transform 存下的值：覆盖层自身矩形只在几何变化时
            // 才可能变，而几何变化一律 invalidate_transform()，没必要每次清除重读。
            const ox = this._deviceOx;
            const oy = this._deviceOy;
            const s = this._deviceScale;
            if (dirty) {
                const x = Math.floor(dirty.x * s + ox - 1);
                const y = Math.floor(dirty.y * s + oy - 1);
                const w = Math.ceil((dirty.x2 - dirty.x) * s + 2);
                const h = Math.ceil((dirty.y2 - dirty.y) * s + 2);
                const cw = this.canvas.width;
                const ch = this.canvas.height;
                const clampX = Math.max(0, Math.min(x, cw));
                const clampY = Math.max(0, Math.min(y, ch));
                const clampW = Math.max(0, Math.min(w, cw - clampX));
                const clampH = Math.max(0, Math.min(h, ch - clampY));
                if (clampW > 0 && clampH > 0) {
                    // 反算回用户空间；向外放 1 个设备像素，避免小数坐标在
                    // clearRect 边缘留下半覆盖的抗锯齿残影。
                    this.ctx.clearRect(
                        (clampX - 1 - ox) / s, (clampY - 1 - oy) / s,
                        (clampW + 2) / s, (clampH + 2) / s);
                }
            } else {
                this.ctx.clearRect(
                    (-ox - 1) / s, (-oy - 1) / s,
                    (this.canvas.width + 2) / s, (this.canvas.height + 2) / s);
            }
            this._contentDevice = null;      // 画布已空
            this._hide_after_clear();
            // 锚点矩形可能已随平移变化：下一次 sync 必须重新读取它。
            // 只失效锚点（旧实现是整块 invalidate_transform，连 ctx 变换与
            // 覆盖层自身矩形一起丢）。
            this._anchorOrigin = null;
            this._anchorScale = 0;
            return;
        }

        // 变换缓存无效（从未同步 / 几何刚变）：按设备空间清除，
        // 脏区用当前视图变换换算，下一帧重新对齐。
        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (dirty) {
            const t = this._fetch_view_transform();
            const self = this._read_self_rect();
            const s = t.scale * dpr;
            const ox = (t.originX - self.left) * dpr;
            const oy = (t.originY - self.top) * dpr;
            const x = Math.floor(dirty.x * s + ox - 1);
            const y = Math.floor(dirty.y * s + oy - 1);
            const w = Math.ceil((dirty.x2 - dirty.x) * s + 2);
            const h = Math.ceil((dirty.y2 - dirty.y) * s + 2);
            const cw = this.canvas.width;
            const ch = this.canvas.height;
            const clampX = Math.max(0, Math.min(x, cw));
            const clampY = Math.max(0, Math.min(y, ch));
            const clampW = Math.max(0, Math.min(w, cw - clampX));
            const clampH = Math.max(0, Math.min(h, ch - clampY));
            if (clampW > 0 && clampH > 0) this.ctx.clearRect(clampX, clampY, clampW, clampH);
        } else {
            this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        }
        this._contentDevice = null;          // 画布已空
        this._hide_after_clear();
        this.invalidate_transform();
    }

    /** 清空后的收尾：空闲隐藏空图层，省掉每帧一次全视口透明合成本。
     *  缩放期的显式 hide()（_forcedHidden）不被这里提前解除。 */
    _hide_after_clear() {
        if (this._forcedHidden) return;
        this._idleHidden = true;
        this.canvas.style.visibility = 'hidden';
    }

    hide() { this._forcedHidden = true; if (this.canvas) this.canvas.style.visibility = 'hidden'; }
    show() {
        this._forcedHidden = false;
        this._idleHidden = false;
        if (this.canvas) this.canvas.style.visibility = '';
    }

    /**
     * 释放覆盖层：清像素（释放 backing store，仅丢引用要等 GC）+ DOM 摘除。
     * 调用方不得再自行去 removeChild / 置 width=0 —— 双份清理会互相干扰，
     * 且持有 canvas 引用的一方容易忘记清像素。
     */
    destroy() {
        if (this.canvas) {
            try {
                const ctx = this.ctx || this.canvas.getContext('2d');
                if (ctx) {
                    // clear() 现在保持调用方的变换；destroy 的整幅清除必须
                    // 回到设备空间，否则 scale<1 时清不满整张画布。
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
                }
            } catch (_) {}
            this.canvas.width = 0;
            this.canvas.height = 0;
            if (this.canvas.parentNode) {
                this.canvas.parentNode.removeChild(this.canvas);
            }
        }
        // 快照 scratch 与覆盖层同寿命：显式清零像素，别让最大的一张画布
        // 挂在实例字段上等 GC。
        if (this._snapshotCanvas) {
            this._snapshotCanvas.width = 0;
            this._snapshotCanvas.height = 0;
            this._snapshotCanvas = null;
        }
        this.canvas = null;
        this.ctx = null;
        this._displayW = 0;
        this._displayH = 0;
        this._transformProvider = null;
        this._anchorOrigin = null;
        this._anchorScale = 0;
        this._idleHidden = false;
        this._forcedHidden = false;
        this._contentDevice = null;
        this._deviceScale = 0;
        this._deviceOx = 0;
        this._deviceOy = 0;
    }
}

window.OverlayManager = OverlayManager;
