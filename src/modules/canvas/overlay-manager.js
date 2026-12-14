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
     * @param {() => ({left:number, top:number}|null)} opts.get_rect - 取锚点元素实时矩形
     * @param {() => number} [opts.get_scale] - 当前缩放
     * @param {() => ({x:number, y:number})} [opts.fallback_origin] - 矩形取不到时的原点兜底
     */
    set_rect_anchor({ get_rect, get_scale, fallback_origin } = {}) {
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
                const r = get_rect ? get_rect() : null;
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
        if (canvas) canvas.style.visibility = '';
        this._displayW = 0;   // 先清空旧值，让 _apply_geometry 不做「同尺寸」判定
        this._displayH = 0;
        this.dpr = this._calc_dpr(1, screenW, screenH);
        this._apply_geometry(screenW, screenH, this.dpr, true);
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
        this._apply_geometry(screenW, screenH, this._calc_dpr(1, screenW, screenH));
        // 展示尺寸未变但锚点元素可能已移动，变换缓存照样作废，下一帧重新对齐
        this.invalidate_transform();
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
     * @param {number} displayW/displayH 展示尺寸（CSS 像素）
     * @param {number} newDpr 目标 DPR
     * @param {boolean} [force] 同尺寸同 DPR 时是否仍然重设（attach 用）
     * @returns {boolean} 是否真的改动了画布
     */
    _apply_geometry(displayW, displayH, newDpr, force = false) {
        const w = Math.max(1, Math.round(displayW));
        const h = Math.max(1, Math.round(displayH));
        const prevW = this._displayW;
        const prevH = this._displayH;
        const unchanged = !force && w === prevW && h === prevH && newDpr === this.dpr;
        this._displayW = w;
        this._displayH = h;
        if (unchanged) return false;      // 无变化：resize 只会白清空一次
        if (!this.canvas) { this.dpr = newDpr; return false; }

        const sizeChanged = (w !== prevW || h !== prevH);

        // 快照画布复用一张 scratch：几何变化是高频路径（DPR 调整、面板几何、
        // 黑板 resize），每次新建一张与覆盖层等大的画布（DPR 可到 6）等于
        // 每次把整张纹理再分配一遍，瞬时显存翻倍后立刻丢弃等 GC。
        let snapshot = null;
        // 空闲隐藏 = 上一次 clear 之后没有任何绘制（任何绘制前都会先 sync_transform，
        // 它会解除隐藏）。此时画布必为空，快照纯属把整张覆盖层再拷一遍。
        if (this.ctx && !this._idleHidden && this.canvas.width > 0 && this.canvas.height > 0) {
            if (!this._snapshotCanvas) this._snapshotCanvas = document.createElement('canvas');
            snapshot = this._snapshotCanvas;
            if (snapshot.width !== this.canvas.width) snapshot.width = this.canvas.width;
            if (snapshot.height !== this.canvas.height) snapshot.height = this.canvas.height;
            const snapCtx = snapshot.getContext('2d');
            snapCtx.clearRect(0, 0, snapshot.width, snapshot.height);
            snapCtx.drawImage(this.canvas, 0, 0);
        }

        this.dpr = newDpr;
        this.canvas.width = Math.ceil(w * newDpr);
        this.canvas.height = Math.ceil(h * newDpr);
        this.canvas.style.width = w + 'px';
        this.canvas.style.height = h + 'px';
        // 几何（含像素尺寸/位置）已变，覆盖层自身视口矩形缓存立即失效，
        // 下次 sync_transform/clear 重新取数，避免用过期的自身原点折算偏移
        this._selfRect = null;

        if (snapshot) {
            this.ctx.save();
            this.ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (sizeChanged) {
                this.ctx.imageSmoothingEnabled = false;
                this.ctx.drawImage(snapshot, 0, 0);
            } else {
                this.ctx.imageSmoothingEnabled = true;
                this.ctx.drawImage(snapshot, 0, 0, this.canvas.width, this.canvas.height);
            }
            this.ctx.restore();
            this.ctx.imageSmoothingEnabled = false;
        }

        this.invalidate_transform();
        return true;
    }

    /**
     * 立即应用 DPR（无迟滞），用于设置变更 / 上下文注册刷新 / 显示器变化。
     * 既然被显式调用，就以最终值收敛；目标与当前相同则由 _apply_geometry
     * 提前返回，不会白清空一次画布。
     */
    sync_dpr_now(scale) {
        const size = this._ensure_display_size();
        this._apply_dpr(this._calc_dpr(scale, size.w, size.h));
    }

    /**
     * 立即应用新 DPR（无迟滞）：尺寸取当前展示尺寸，走同一条几何路径。
     */
    _apply_dpr(newDpr) {
        const size = this._ensure_display_size();
        this._apply_geometry(size.w, size.h, newDpr);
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
        this.ctx.setTransform(
            scale * dpr, 0, 0, scale * dpr,
            ox * dpr, oy * dpr
        );
    }

    /**
     * 清除：dirty 为 {x,y,x2,y2} 时仅局部清除（按视图变换换算到设备像素），否则全量。
     */
    clear(dirty) {
        if (!this.ctx) return;
        this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        if (dirty) {
            const { scale: s, originX, originY } = this._fetch_view_transform();
            const dpr = this.dpr;
            // 与 sync_transform 一致：锚点坐标必须折算到覆盖层画布自身坐标系，
            // 否则覆盖层不在视口 (0,0) 时脏区清错位，残留上一笔预览残影。
            const self = this._read_self_rect();
            const ox = (originX - self.left) * dpr;
            const oy = (originY - self.top) * dpr;
            const x = Math.floor(dirty.x * s * dpr + ox - 1);
            const y = Math.floor(dirty.y * s * dpr + oy - 1);
            const w = Math.ceil((dirty.x2 - dirty.x) * s * dpr + 2);
            const h = Math.ceil((dirty.y2 - dirty.y) * s * dpr + 2);
            const cw = this.canvas.width;
            const ch = this.canvas.height;
            const clampX = Math.max(0, Math.min(x, cw));
            const clampY = Math.max(0, Math.min(y, ch));
            const clampW = Math.max(0, Math.min(w, cw - clampX));
            const clampH = Math.max(0, Math.min(h, ch - clampY));
            if (clampW > 0 && clampH > 0) {
                this.ctx.clearRect(clampX, clampY, clampW, clampH);
            }
        } else {
            this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
        }
        // 清完即为空：隐藏空图层，省掉每帧一次全视口透明合成本。
        // 下一次绘制前的 sync_transform() 会恢复可见。
        if (!this._forcedHidden) {
            this._idleHidden = true;
            this.canvas.style.visibility = 'hidden';
        }
        this.invalidate_transform();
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
                if (ctx) ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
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
    }
}

window.OverlayManager = OverlayManager;
