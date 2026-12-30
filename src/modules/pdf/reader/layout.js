/**
 * 文档阅读器 · resize observer、阅读器几何、页尺寸/布局、瓦片初始化、批画笔迹绘制
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_layout()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { history_state } from '../../history.js';

const layout_methods = {
    /**
     * 基准页宽 = 容器可见宽度 - 32。
     *
     * 读 clientWidth 会强制同步布局，而本方法是可见页扫描的逐页依赖
     * （_resize_page_layout 每页一次），所以按实例缓存。
     *
     * 缓存生命周期：首次读取时填入，唯一的失效入口是
     * _invalidate_base_width_cache()（全部失效源列在那里）。
     * 缓存的是**数值**，容器对象本身只在 init() 里赋值；每次 open 都会
     * _setup_container_resize_observer → _teardown（失效），所以换文档/
     * 换容器不可能沿用旧值。
     */
    _get_page_base_width() {
        if (!this._scroll_container) return 800;
        if (this._base_width_cache !== null && this._base_width_cache !== undefined) {
            return this._base_width_cache;
        }
        this._base_width_cache = Math.max(200, this._scroll_container.clientWidth - 32);
        return this._base_width_cache;
    },

    /**
     * 基准页宽缓存的**唯一**失效入口。
     *
     * 缓存值只取决于滚动容器的 clientWidth，所以全部失效源就是
     * 「容器几何可能变了」的每一个入口：
     *  1. _on_reader_geometry_changed()：ResizeObserver 观测 _scroll_container
     *     的回调、以及无 ResizeObserver 环境的 window resize 回退，都汇聚到这里；
     *  2. ResizeObserver 回调里的比较读：必须先失效再读，否则缓存把「尺寸已变」
     *     判成「没变」，回调直接早退，失效永远传不出去（缓存自锁）；
     *  3. _setup_container_resize_observer() / _teardown_container_resize_observer()：
     *     观测的起止（打开/关闭文档）。关闭期间窗口 resize 无人观测，下次 open
     *     必须重读，不能沿用上一份文档的宽度。
     *
     * 容器宽度没有其它变化途径：面板显隐、工具栏换行、窗口缩放都会改变容器
     * 自身尺寸，由同一个 observer 覆盖，因此不需要时间兜底。
     */
    _invalidate_base_width_cache() {
        this._base_width_cache = null;
    },

    _refresh_page_aspect(page_data) {
        if (!page_data?.page_width || !page_data.page_height) return;
        page_data.aspect_ratio = page_data.page_width / page_data.page_height;
    },

    _get_page_aspect(page_data) {
        const ratio = page_data?.aspect_ratio;
        return (ratio && ratio > 0 && isFinite(ratio)) ? ratio : 0.70710678;
    },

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

        // 以下写入同样保持幂等：本函数在每次可见页进入时都会被调用，重复写同值
        // 仍会给元素打上样式失效标记（img/canvas 的 100% 与瓦片容器尺寸在滚动
        // 期间绝大多数帧都没变）。只在值真的不同才写。
        const img = page_data._img_el;
        if (img) {
            if (img.style.width !== '100%') img.style.width = '100%';
            if (img.style.height !== '100%') img.style.height = '100%';
        }

        if (page_data.pdf_canvas) {
            if (page_data.pdf_canvas.style.width !== '100%') page_data.pdf_canvas.style.width = '100%';
            if (page_data.pdf_canvas.style.height !== '100%') page_data.pdf_canvas.style.height = '100%';
        }

        const tiles_container = page_data._tiles_container;
        if (tiles_container) {
            const tw = safe_w + 'px';
            const th = safe_h + 'px';
            if (tiles_container.style.width !== tw) tiles_container.style.width = tw;
            if (tiles_container.style.height !== th) tiles_container.style.height = th;
        }
    },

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
                // 容器尺寸可能已变：先把基准页宽缓存作废再比较，否则这里读到
                // 旧缓存值、与 _last_resize_base_w 相等时直接早退，失效就永远
                // 传不出去（见 _invalidate_base_width_cache 的失效源 2）。
                this._invalidate_base_width_cache();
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
    },

    _teardown_container_resize_observer() {
        // 观测结束即作废基准页宽缓存：关闭期间窗口 resize 无人观测，
        // 下次 open 必须重读容器宽度（见 _invalidate_base_width_cache 的失效源 3）。
        this._invalidate_base_width_cache();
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
    },

    /**
     * 窗口尺寸变化是否仍在进行。
     *
     * 轻量 rAF 或 180ms 重量级防抖还挂着，就说明几何是瞬态：此时按新尺寸
     * 栅格化的结果会在下一帧作废（页盒/缩放还在变）。渲染一律让路，
     * 复用旧位图按 CSS 缩放显示；稳定后的重量级通道再统一重算与升清。
     */
    _dr_resize_in_progress() {
        return this._resize_light_raf != null
            || this._resize_heavy_timer != null
            || this._resize_retry_timer != null;
    },

    _on_reader_geometry_changed() {
        // 容器几何变化的统一入口：基准页宽缓存必须**同步**作废。
        // 轻量通道的 rAF 可能晚一帧，这一帧里 _dr_update_move_bound /
        // _resize_page_layout 仍会读到旧宽度。
        this._invalidate_base_width_cache();
        // 缩略图后台预取在尺寸变化期间没有意义：页位置每帧都在动，预取窗口
        // 立即作废，还会和 resize 的轻量重布局抢主线程（LoAF 实测 idle 回调
        // 386ms）。停手后由正常的当前页变化重新武装。
        this._cancel_sidebar_thumb_prefetch?.();
        // 预加载窗口的早退签名同样作废：页尺寸变了，同一窗口下的骨架网格
        // 可能已不匹配，必须重新走一遍差集/网格校验。
        this._dr_preload_sig = null;
        // 轻量通道：每帧最多一次，拖拽/动画期间保持视觉正确
        if (this._resize_light_raf === null) {
            this._resize_light_raf = requestAnimationFrame(() => {
                this._resize_light_raf = null;
                if (!this.is_open) return;
                this._cached_container_rect = null;
                // 包含块几何变了 → 橡皮擦提示的基准 rect 缓存作废，下一帧重新读取
                this._eraser_hint_rect_cache = null;
                // 不要在轻量通道里把页布局位置标脏：此时只知道容器几何变了，页盒尺寸/布局
                // 还没重算。若标脏，随后的 _dr_apply_scale -> 可见性扫描会按新基准宽重算整份
                // _page_positions，但 dr_canvas_y 尚未锚定，nearest_page/active_page_index 会
                // 漂到错误页（表现为 resize 后页码大幅跳变）。页位置重算与锚点修正统一由重量
                // 通道的 _handle_reader_resize 完成。
                // 容器尺寸变了 → 移动边界几何（cw/vw/vh）随之失效。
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
    },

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
        // 尺寸已稳定：补上 resize 期间被挂起的自愈补扫（有界两轮，无空白即空转）。
        this._dr_arm_blank_sweep?.();
    },

    _sync_reader_overlay_size() {
        // 展示尺寸与动态 DPR 统一由 OverlayManager 计算并应用
        if (!this.batch_draw?.overlay) return;
        this.batch_draw.overlay.resize(window.innerWidth, window.innerHeight);
    },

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
    },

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
    _resize_page_layout(page_index, new_w, bulk = false, skip_render = false) {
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

        // 窗口/容器几何变化时允许 canvas backing store 重配（仅此类场景）。
        if (!box_ok) page_data._dr_backing_resize_ok = true;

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
            // skip_render：调用方（_on_page_visible）紧接着会按最新参数自行派发渲染。
            // 这里再 force 一次时，前一次渲染的参数快照还没建立（_render_pdf_page_direct
            // 在首个 await 之后才写 inflight），去重守卫拦不住 → 同一页同一参数两次
            // 栅格化，先完成的那次因 seq 前移被丢弃。
            if (page_data.render_mode === 'pdfjs' && page_data.is_visible && !skip_render) {
                // 不 force：已有达标的成图时，force 会绕过 _render_pdf_page_direct 的
                // 参数守卫，对同一页同一参数再栅格化一遍（先完成的那次被 seq 丢弃）。
                // 页盒真的变了的话 css_w 随之变化，参数守卫照样会触发重渲染；
                // 在途的旧参数渲染由提交后的收敛检查跟进接管。
                this._render_pdf_page_direct(page_index);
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
    },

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
    },

    /** 确保页面 tile 已初始化（延迟创建的页面在首次绘制前调用） */
    _ensure_page_tiles(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data?._tiles_deferred) return;
        page_data._tiles_deferred = false;
        page_data.is_tiles_initialized = false;
        page_data._tiles_force = true;
        this._init_page_tiles(page_index);
        page_data._tiles_force = false;
    },

    /**
     * 临近页预加载：只给**有笔迹**的页建批注层骨架（TileRenderer + 懒分配
     * 网格信息，不栅格化笔迹），供页进入视口时由 _init_page_tiles 复用。
     *
     * 返回是否新建了骨架。所有拒绝条件都是「预加载不该做」的硬边界：
     *  - 空笔迹页：永远不因预加载分配画布（懒加载的核心语义）；
     *  - 已可见/已初始化/已有渲染器：不重复；
     *  - 未挂载（虚拟化卸载）的页：预加载不负责建 DOM（那是预挂载窗口的职责）；
     *  - 批注缓存未恢复：此时的 stroke_history 不代表真实内容。
     */
    _dr_preload_annotation_layer(page_index) {
        const pages = this.page_manager?.pages_list;
        const page_data = pages?.[page_index];
        if (!page_data || page_data.is_visible || page_data.is_virtualized) return false;
        if (page_data.render_mode !== 'pdfjs') return false;
        if (page_data.is_tiles_initialized || page_data.tile_renderer ||
            page_data._dr_annotation_preloaded) return false;
        if ((page_data.stroke_history?.length || 0) === 0) return false;
        if (!page_data.page_element || !page_data._tiles_container) return false;
        if (!this._cache_ready) return false;

        // 骨架小池优先：方向反转/窗口回摆时同一页的旧骨架还在池里，复用它
        // （零 backing store 的网格元数据）比销毁后按同样尺寸重建便宜。
        if (this._dr_preload_pool_take(page_index, page_data)) return true;

        // 临时的「只建骨架」标记：_init_page_tiles 是本方法唯一的建层入口，
        // 用实例标记而不是改它的签名，其它调用点（可见页/错峰队列/落笔）完全不变。
        this._dr_preloading_annotation = true;
        try {
            this._init_page_tiles(page_index);
        } finally {
            this._dr_preloading_annotation = false;
        }
        return page_data._dr_annotation_preloaded === true;
    },

    /** 释放预加载骨架：进小池等待同页复用（语义上旧侧已让路，见 pages-render.js） */
    _dr_release_preloaded_annotation(page_index) {
        const page_data = this.page_manager?.pages_list?.[page_index];
        if (!page_data || !page_data._dr_annotation_preloaded) return;
        this._dr_preload_pool_put(page_index, page_data);
    },

    /**
     * 空笔迹页的批注图层最终态：不建画布、不申请 backing store，只落 deferred
     * 标记（首次落笔时由 _ensure_page_tiles 真正初始化）。
     *
     * 单独成方法是因为它有两个入口：_init_page_tiles（静止期可见页）与
     * _dr_settle_annotation_layers（运动结束的收尾扫描）。收尾扫描刻意不走
     * _init_page_tiles 的完整路径：那会对每一页重跑布局对齐/瓦片判定/覆盖层刷新，
     * 而空页的结论永远是这一个标记。
     *
     * @returns {boolean} 是否已解析；缓存未就绪时 false，下一次扫描重试。
     */
    _dr_resolve_empty_annotation(page_data) {
        if (!page_data || !Array.isArray(page_data.stroke_history)) return false;
        if (!this._cache_ready) return false;
        page_data.is_tiles_initialized = true;
        page_data._tiles_deferred = true;
        return true;
    },

    _init_page_tiles(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.is_tiles_initialized) return;

        // 批注画布懒加载（2026-12）：连续运动期（拖拽/滚动/惯性/翻页动画）空笔迹页
        // 不建批注画布、不申请 backing store。这里**不落** is_tiles_initialized /
        // _tiles_deferred 标记：运动结束的收尾扫描（_dr_settle_annotation_layers）
        // 必须还能重新进入本方法。有笔迹页与显式 force 不受影响，见闸门注释。
        if (!this._dr_annotation_canvas_allowed(page_data)) return;

        // 无批注时延迟创建 tile（节省 GPU 显存和 DOM 节点），首次落笔时真正初始化。
        // 但缓存尚未恢复时禁止该判定：二次打开时可见性检查可能早于缓存 IPC 完成，
        // 若此时把"批注暂为空"的页面标记为 deferred+initialized，
        // 后续所有初始化入口（_on_page_visible/inputDown 门控）都会被
        // is_tiles_initialized=true 挡住，已恢复的批注将永远不可见（只能靠落笔解锁）
        if (page_data.stroke_history.length === 0 && !page_data._tiles_force) {
            this._dr_resolve_empty_annotation(page_data);
            return;
        }

        // 临近预加载的骨架复用：网格与瓦片信息已在预加载时建好（懒分配，零
        // backing store），这里只补真正的内容（笔迹栅格化），不重复创建
        // TileRenderer。预加载之后页宽可能因窗口 resize 变化，网格不匹配时
        // 骨架作废、走下面的完整重建（否则批注会按旧网格落块）。
        if (page_data._dr_annotation_preloaded && page_data.tile_renderer) {
            const el = page_data.page_element;
            const cur_w = Math.round(parseFloat(el?.style.width) || el?.clientWidth || 800);
            const cur_h = Math.round(parseFloat(el?.style.height) || el?.clientHeight ||
                (cur_w / this._get_page_aspect(page_data)));
            if (page_data._dr_preload_grid_w === cur_w &&
                page_data._dr_preload_grid_h === cur_h &&
                page_data.stroke_history.length > 0) {
                page_data._dr_annotation_preloaded = false;
                this._dr_annotation_preload_set?.delete(page_index);
                // 集合被外部改动：早退签名作废，下一帧重新收敛窗口。
                this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
                page_data.is_tiles_initialized = true;
                this._pages_with_tiles.add(page_index);
                if (this.batch_draw && page_index === this.active_page_index) {
                    this.batch_draw._tileRenderer = page_data.tile_renderer;
                }
                // 与完整初始化路径一致：batch_draw 是笔迹实时预览的宿主，
                // 预加载页可能是本进程第一个初始化的页（打开文档后立即进入视口）。
                if (!this.batch_draw) this._init_batch_draw();
                this._render_page_strokes(page_index);
                return;
            }
            this._dr_release_preloaded_annotation(page_index);
        }

        const tiles_container = page_data._tiles_container;
        if (!tiles_container) return;

        // tile 坐标系使用页面的 CSS 宽度（固定基准，wrapper transform 负责缩放）
        const page_el = page_data.page_element;
        const tile_w = Math.round(parseFloat(page_el.style.width) || page_el.clientWidth || 800);
        const tile_h = Math.round(parseFloat(page_el.style.height) || page_el.clientHeight || (tile_w / this._get_page_aspect(page_data)));

        tiles_container.style.width = tile_w + 'px';
        tiles_container.style.height = tile_h + 'px';
        // 预加载只建骨架：不写批注坐标基准。坐标基准一旦确立，之后（预加载→
        // 进入视口之间的）窗口 resize 会被 _resize_page_layout 当成批注基准变化
        // 去缩放笔迹；而不预加载的路径是首次初始化，根本不缩放。留到进入视口时
        // 由 _resize_page_layout 按当时的宽度确立，两条路径逐项一致。
        if (!this._dr_preloading_annotation) {
            page_data.coord_width = tile_w;
            page_data.coord_height = tile_h;
        }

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
            // 阅读器的批注层是透明覆盖层：4K 页整网格 88 块 × 1MiB = 78.3MiB，
            // 而一页往往只有几笔批注。空块不申请 backing store（懒分配），
            // 有内容的块照常按 DPR 栅格化，显示结果逐像素不变。
            lazyCanvasAlloc: true,
            // 单页常驻像素硬上限 = 档位画布预算（跨页总量同预算，见
            // _enforce_annotation_canvas_budget）。超限时 TileRenderer 先丢底图
            // 缓存/画布池，再降不可见瓦片，最后才降可见瓦片的清晰度。
            maxBytes: this._canvas_budget_bytes,
            // 关键：关掉 diag_content_ratio 的 GPU 回读（默认已是关，这里显式
            // 传入以表明意图）。不传则由 TileRenderer.diag_enabled 决定。
            diagEnabled: this._diag_verbose
        });

        tile_renderer.init_tiles(tiles_container, this.dr_scale || 1);
        page_data.tile_renderer = tile_renderer;

        // 临近预加载：只建骨架（TileRenderer + 懒分配网格信息，零 backing
        // store），不标记已初始化、不栅格化笔迹 —— 页进入视口时由上面的复用
        // 分支补内容。空笔迹页在上面已提前返回，永远不会走到这里被预加载。
        if (this._dr_preloading_annotation) {
            page_data._dr_annotation_preloaded = true;
            page_data._dr_preload_grid_w = tile_w;
            page_data._dr_preload_grid_h = tile_h;
            return;
        }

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
    },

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
            get_rect: () => this._dr_overlay_anchor_rect(),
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
    },

    _destroy_page_tiles(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;

        if (page_data.tile_renderer) {
            // width/height 置 0 本身就会释放 backing store（等价于重置整块位图），
            // 之前的整页 clearRect 是一次纯浪费的全幅 GPU 写：每页每块瓦片都多一遍
            // 清屏，虚拟化卸载/旋转/切档时成批发生，与合成器上传争带宽。
            for (const info of page_data.tile_renderer.tileInfos || []) {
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
        // 预加载骨架一并作废：标志若残留，下次 _init_page_tiles 会以为网格还
        // 在而跳过创建（tile_renderer 已为 null），批注永远建不起来。
        page_data._dr_annotation_preloaded = false;
        page_data._dr_preload_grid_w = 0;
        page_data._dr_preload_grid_h = 0;
        this._dr_annotation_preload_set?.delete(page_index);
        // 集合被外部改动：早退签名作废（见 _dr_preload_near_annotation_layers）。
        this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
        this._pages_with_tiles.delete(page_index);
        this._dr_diag('destroy', { page: page_index + 1, hist: page_data.stroke_history.length });
    },

    _destroy_all_tiles() {
        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            this._destroy_page_tiles(i);
        }
        this._dr_preload_pool_clear();
    },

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
            // client_w 惰性填充（_scroll_to_page 首次需要时才读一次）：容器宽与
            // 边框盒可能差一个滚动条宽，不能用 right-left 近似；但也不是每个
            // 几何消费者都要它，提前读就多一次强制布局（缩放轨迹根本不翻页）。
            client_w: null,
            base_wrapper_top: wr?.top ?? cr.top,
            base_canvas_y: canvas_y,
            wrapperTop: wr?.top ?? cr.top
        } : null;
        this._dr_transform_changed = false;
    },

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
    },

    /**
     * 覆盖层锚点矩形：活动页在屏幕上的实时矩形。
     *
     * 直接 getBoundingClientRect 会在每个失效帧强制一次同步布局，而锚点矩形
     * 的全部输入只有「活动页元素、页盒尺寸、批注坐标基准、缩放、画布平移、
     * 旋转、容器几何」。这些都不变时原样复用；只有画布平移变化时，矩形整体
     * 平移同样的屏幕位移即可（wrapper 的 transform 是 translate3d(x,y) scale(s)，
     * 平移量以屏幕像素直接相加，与缩放无关）。
     *
     * 翻页动画例外：transform 由 CSS 插值，屏幕上看到的矩形不等于「缓存 +
     * 画布位移」，动画期间必须每次实测。
     */
    _dr_overlay_anchor_rect() {
        const pd = this.page_manager?.pages_list?.[this.active_page_index];
        const el = pd?.page_element;
        if (!el) {
            this._dr_anchor_cache = null;
            return null;
        }
        // 翻页动画：transform 由 CSS 插值，屏幕矩形不等于「缓存 + 画布位移」，
        // 每次实测且不写缓存（动画中途的矩形对落点无效）。
        if (this._dr_flip_anim_timer !== null) {
            this._dr_anchor_cache = null;
            return el.getBoundingClientRect();
        }
        const c = this._dr_anchor_cache;
        if (c && c.el === el &&
            c.page === this.active_page_index &&
            c.scale === this.dr_scale &&
            c.page_top === pd._cached_top && c.page_h === pd._cached_h &&
            c.coord_w === pd.coord_width && c.coord_h === pd.coord_height &&
            c.rotation === this._page_rotation &&
            c.container === this._cached_container_rect) {
            const dx = (this.dr_canvas_x || 0) - c.canvas_x;
            const dy = (this.dr_canvas_y || 0) - c.canvas_y;
            return {
                left: c.rect_left + dx,
                top: c.rect_top + dy,
                width: c.rect_w,
                height: c.rect_h,
            };
        }
        const r = el.getBoundingClientRect();
        this._dr_anchor_cache = {
            el,
            page: this.active_page_index,
            scale: this.dr_scale,
            page_top: pd._cached_top,
            page_h: pd._cached_h,
            coord_w: pd.coord_width,
            coord_h: pd.coord_height,
            rotation: this._page_rotation,
            container: this._cached_container_rect,
            canvas_x: this.dr_canvas_x || 0,
            canvas_y: this.dr_canvas_y || 0,
            rect_left: r.left,
            rect_top: r.top,
            rect_w: r.width,
            rect_h: r.height,
        };
        return r;
    },

    /**
     * 分页 overlay 已废弃：批注实时预览统一走全局覆盖层（doc-reader-overlay-global），
     * 其尺寸随视口变化，由 OverlayManager 统一维护。
     * 此处保留调用点语义：页面几何变化后使预览层变换缓存失效，下一帧重新对齐。
     * @param {number} _page_index - 已无实际用途（保留形参以兼容既有调用点）
     */
    _update_overlay_size(_page_index) {
        // 签名式去重：_dr_apply_scale 每个滚轮帧都会调到这里，而 overlay 的
        // 锚点/自身矩形只随「活动页、缩放、画布位移、容器几何、页盒尺寸/朝向」
        // 变化，无条件 invalidate 会让同一帧的 flush 连做两次强制
        // getBoundingClientRect。全部输入都取自已有缓存，不额外读 DOM：
        //  - _cached_container_rect：_ensure_container_rect 的产物，几何变化时
        //    被置 null 或整体替换 → 引用比较即可；
        //  - dr_canvas_x/y、dr_scale：transform 的全部来源（平移 + 缩放）；
        //  - page_data._cached_top/_cached_h/coord_width/coord_height：重排、
        //    页盒与批注坐标基准变化；_page_rotation 覆盖旋转。
        // 任一不同才失效。真实阅读器里这些字段首次调用时都已初始化，因此
        // 首次调用必然失效一次；没有文档几何（page_manager 尚未建立）时
        // 签名全为 undefined，没有可对齐的锚点，自然不失效。
        const pd = this.page_manager?.pages_list?.[this.active_page_index];
        const box_sig = pd
            ? pd.coord_width + 'x' + pd.coord_height + '@' + pd._cached_top + 'x' +
                pd._cached_h + '#' + this._page_rotation
            : undefined;
        if (this._overlay_sig_page === this.active_page_index &&
            this._overlay_sig_scale === this.dr_scale &&
            this._overlay_sig_x === this.dr_canvas_x &&
            this._overlay_sig_y === this.dr_canvas_y &&
            this._overlay_sig_container === this._cached_container_rect &&
            this._overlay_sig_element === pd?.page_element &&
            this._overlay_sig_box === box_sig) {
            return;
        }
        this._overlay_sig_page = this.active_page_index;
        this._overlay_sig_scale = this.dr_scale;
        this._overlay_sig_x = this.dr_canvas_x;
        this._overlay_sig_y = this.dr_canvas_y;
        this._overlay_sig_container = this._cached_container_rect;
        this._overlay_sig_element = pd?.page_element;
        this._overlay_sig_box = box_sig;
        this.batch_draw?.overlay?.invalidate_transform();
    },

    // ====== 批注渲染 ======

    _render_page_strokes(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data?.tile_renderer) return;

        page_data.tile_renderer._strokeHistoryRef = page_data.stroke_history;

        // 无笔画时跳过全量重建，减少 GPU 开销（skipBaseCache=true 时 tiles 只有笔画内容）
        if (page_data.stroke_history.length === 0) {
            this._enforce_annotation_canvas_budget?.(page_index);
            this._enforce_canvas_budget?.();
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
        this._enforce_annotation_canvas_budget?.(page_index);
        // 瓦片网格刚分配/复用完毕：跨页画布预算立即收敛一次，不再等位图缓存
        // put 的 1s 节流（见 cache.js:_enforce_canvas_budget）。本方法是
        // _init_page_tiles 两条出口（骨架复用 / 完整重建）与批注恢复的共同落点，
        // 也就是笔迹画布真正申请 backing store 的唯一位置。幂等：未超预算即返回。
        this._enforce_canvas_budget?.();
    },

    /**
     * 批注瓦片总字节的硬预算（跨页）。
     *
     * 单页上限由 TileRenderer 自己保证；这里管的是**所有页加起来**不超过
     * 档位的画布预算（_canvas_budget_bytes）。cache.js 的预算执行只在位图
     * 缓存 put 时节流跑一次、且只把不可见页降到 1x（降不下去就放弃），
     * 而批注层的增长点是 _render_page_strokes（初始化/重建），它根本不经过
     * 那条路径。所以在这一层再守一道：超预算时从**最远的不可见页**开始整页
     * 回收（_destroy_page_tiles 会显式归还 backing store、四叉树与画布池），
     * 页再次可见时由 _on_page_visible 的正常初始化路径重建。
     *
     * 可见页 / 活动页永不主动回收：那是用户正在看的内容，宁可短暂超预算
     * 也不能白屏；它们的总量已被单页上限约束。
     *
     * @returns {number} 实际释放的字节
     */
    _enforce_annotation_canvas_budget(exclude_index = -1) {
        const max = this._canvas_budget_bytes || 0;
        if (!(max > 0)) return 0;
        const pages = this.page_manager?.pages_list || [];
        let total = 0;
        const holders = [];
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            const tr = pd?.tile_renderer;
            if (!tr || typeof tr.estimate_bytes !== 'function') continue;
            const bytes = tr.estimate_bytes();
            if (bytes <= 0) continue;
            total += bytes;
            holders.push({ i, pd, bytes });
        }
        if (total <= max) return 0;

        const center = this.active_page_index >= 0 ? this.active_page_index : 0;
        // 远的先回收：近邻页是翻页目标，留着它们命中率高。
        holders.sort((a, b) => Math.abs(b.i - center) - Math.abs(a.i - center));
        let released = 0;
        for (const h of holders) {
            if (total <= max) break;
            if (h.pd.is_visible || h.i === center || h.i === exclude_index) continue;
            this._destroy_page_tiles(h.i);
            total -= h.bytes;
            released += h.bytes;
        }
        if (released > 0) {
            this._dr_diag('budget-reclaim', { released, remaining: total, max });
        }
        return released;
    },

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
    },
};

export function install_layout(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, layout_methods);
}
