/**
 * 文档阅读器 · 页 DOM 构建、几何缓存、挂载/卸载、虚拟化、回收队列、离屏 GPU 清理
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_pages_dom()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { MOUNT_TAIL_EXEMPT_PAGES, MOUNT_TAIL_KEEP_PAGES } from './constants.js';

const pages_dom_methods = {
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
    },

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
                // 不用浏览器原生懒加载：本阅读器已经按挂载/虚拟化窗口决定
                // 哪些页存在、什么时候写 src。再叠一层 loading="lazy" 会让
                // Chromium 把离屏图片换成占位符并推迟 load 事件
                // （[Intervention] Images loaded lazily…），缩放回来时异步重载，
                // 期间就是白屏。我们只需要它立即按已写入的 src 解码。
                img.loading = 'eager';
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
        },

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
    },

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
    },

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
    },

    // ====== 页面位置缓存（避免 _check_page_visibility 中反复读 offsetTop 触发布局） ======

    /** 标记页面位置缓存为脏（页面尺寸变更后调用）。
     *  缓存可能还没建（首次打开前）或已被换文档整体替换：空值不得抛错。 */
    _invalidate_page_positions() {
        if (this._page_positions) this._page_positions.stale = true;
        // 内容总高是移动边界几何的输入之一，布局重算后必须同步失效（见 _dr_update_move_bound）
        this._dr_mb_dom_dirty = true;
    },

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
    },

    // ====== 懒加载（手动可见性检查，transform 替代 IntersectionObserver） ======

    _destroy_lazy_loading() {
        // 清理按页挂的延迟销毁定时器（每页一个，见 _on_page_hidden）
        for (const page_data of this.page_manager?.pages_list || []) {
            if (page_data && page_data._visible_cleanup_timeout_id != null) {
                clearTimeout(page_data._visible_cleanup_timeout_id);
                page_data._visible_cleanup_timeout_id = null;
            }
        }
    },

    // ====== TileRenderer 集成 ======

    _is_page_near_active(page_index, distance) {
        if (this.active_page_index < 0) return false;
        return Math.abs(page_index - this.active_page_index) <= distance;
    },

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
    },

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
    },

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
    },

    /** 登记一项待回收任务（去重；页已回可见则丢弃） */
    _recycle_enqueue(page_index, kind) {
        const key = kind + ':' + page_index;
        if (this._recycle_keys.has(key)) return;
        const pd = this.page_manager.pages_list[page_index];
        if (!pd || pd.is_visible || page_index === this.active_page_index) return;
        this._recycle_keys.add(key);
        this._recycle_worklist.push({ i: page_index, kind });
    },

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
    },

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
    },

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
    },

    /** 虚拟化：把页面包裹从文档树彻底卸载（保留 pd 中的坐标缓存与业务数据） */
    _unmount_page_element(page_index) {
        const pd = this.page_manager.pages_list[page_index];
        if (!pd?.page_element) return;
        // 位图层的引用与整页位图不能跟着游离的 DOM 一起漏掉：
        // 先释放，再卸载页元素。
        this._dr_clear_display_bitmap(pd);
        // 同步从在册画布集合注销（理由见 _release_pdf_page_render 同款注释）：
        // _unmount_page_element 是 _virtualize_page early-return 的兜底路径、
        // 不经过 _release_pdf_page_render，需单独清理，否则这条路径留下陈旧条目。
        this._live_canvas_pages?.delete(page_index);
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
    },

    _ensure_page_runtime_dom(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const page_el = page_data?.page_element;
        if (!page_el) return;

        // 零拷贝层若已脱离页（卸载/重建后残留 active 标志），先作废：
        // 否则成图守卫会认为这页已有内容，跳过重绘 → 黑屏。
        if (page_data._dr_bmp_active && page_data._dr_bmp_canvas?.parentNode !== page_el) {
            this._dr_clear_display_bitmap(page_data);
        }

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
            // eager：懒加载由本阅读器的挂载窗口负责（见 _spawn_page_element）
            img.loading = 'eager';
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
    },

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
    },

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
    },
};

export function install_pages_dom(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, pages_dom_methods);
}
