/**
 * 文档阅读器 · 位图缓存、显示/临时 canvas 池、像素预算淘汰、页资源释放、blob URL
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_cache()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
const cache_methods = {
    _release_page_image(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const img = page_data?._img_el;
        if (!img || !img.hasAttribute('src')) return;

        img.onload = null;
        img.removeAttribute('src');
        // blob URL 保留在 dataset.src，页面再次可见时复用；移除 src 后浏览器可回收解码纹理。
    },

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
    },

    _release_temp_canvas(canvas) {
        if (!canvas) return;
        // 只按条数封顶时，池里每块整页画布（2048×2896 ≈ 23.7MB）会常驻到关闭，
        // 而池的复用又要按尺寸重设 width/height（尺寸不同反而重分配）。
        // 与显示画布池同源封顶字节，超预算的画布立即置零释放 backing store。
        const max_bytes = this._display_canvas_pool_max_bytes > 0
            ? this._display_canvas_pool_max_bytes
            : 48 * 1024 * 1024;
        let pooled = 0;
        for (const c of this._canvas_pool) pooled += (c.width || 0) * (c.height || 0) * 4;
        const bytes = (canvas.width || 0) * (canvas.height || 0) * 4;
        if (bytes > 0 && this._canvas_pool.length < this._canvas_pool_max
            && pooled + bytes <= max_bytes) {
            this._canvas_pool.push(canvas);
            return;
        }
        if (canvas.width) canvas.width = 0;
        if (canvas.height) canvas.height = 0;
    },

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
    },

    /** 归还显示画布（仅无有效内容时调用）。先摘出 DOM 再入池，避免同一节点
     *  挂在两个页面上；超字节/数量预算的画布按「最小者先出」裁剪。
     *
     *  为什么按面积而不是按入池先后：池的价值 = 省下的一次 backing-store 重分配，
     *  而重分配代价与像素数成正比。4K 视口下同一池里会同时出现 0.5x 占位
     *  （1904×2695 ≈ 20MB）与整页（3808×5389 ≈ 78MB）：FIFO 裁剪会把 78MB 那块
     *  丢掉、留下两块占位，于是下一次整页获取必然 miss（实测池命中 0/8）。
     *  按最小者先出后，整页画布始终留在池里，占位画布在需要时再分配。
     *
     *  字节预算至少保留一块：4K 单块就超过档位上限（78MB > balanced 48MB），
     *  「一块都不许留」会让池的意义整个归零。与 _dr_defer_commit 的
     *  「字节上限至少保留 1 条」同一原则。1080p 下单块 ~20MB 远低于上限，
     *  裁剪结果与旧行为逐项一致。 */
    _release_display_canvas(c) {
        if (!c || c.__pooled) return;
        // 默认 300×150 / 空画布没有可复用 backing store，入池只会用零字节
        // 占满数量上限、把真正有用的全尺寸画布挤出去
        if (!(c.width > 0) || !(c.height > 0)) return;
        if (c.__vp_default_canvas) return;
        if (c.parentNode) c.parentNode.removeChild(c);
        const bytes = c.width * c.height * 4;
        const smallest = () => {
            let mi = 0;
            for (let i = 1; i < this._display_canvas_pool.length; i++) {
                if (this._display_canvas_pool[i].width * this._display_canvas_pool[i].height <
                    this._display_canvas_pool[mi].width * this._display_canvas_pool[mi].height) mi = i;
            }
            return mi;
        };
        if (this._display_canvas_pool.length >= this._display_canvas_pool_max_count) {
            const mi = smallest();
            const min = this._display_canvas_pool[mi];
            if (min.width * min.height >= c.width * c.height) return;  // 新块更小：不留也罢
            this._display_canvas_pool.splice(mi, 1);
            this._display_canvas_pool_bytes -= min.width * min.height * 4;
            min.__pooled = false;
        }
        c.__pooled = true;
        this._display_canvas_pool.push(c);
        this._display_canvas_pool_bytes += bytes;
        while (this._display_canvas_pool.length > 1 &&
               this._display_canvas_pool_bytes > this._display_canvas_pool_max_bytes) {
            const mi = smallest();
            const victim = this._display_canvas_pool.splice(mi, 1)[0];
            this._display_canvas_pool_bytes -= victim.width * victim.height * 4;
            victim.__pooled = false;
        }
    },

    // ====== 已渲染页位图缓存（字节预算 LRU） ======
    // 目标：页面被虚拟化卸载（_release_pdf_page_render）时把渲染结果收进缓存，
    // 翻回时直接回贴——卸载不再意味着重新栅格化。ImageBitmap 常驻 GPU/共享内存，
    // 回贴只是一次 drawImage，远比重新解析+栅格化便宜；总字节有硬上限。

    /** 精确命中：参数（css_w、dpr）完全一致才返回。
     *  入口按文档代次（page_manager 对象身份）过滤：viewKeepAlive 的标签切换
     *  不经过 close()，缓存表是实例级、按 page_index 索引的，不校验代次就会把
     *  A 文档第 N 页的位图回贴到 B 文档第 N 页（守卫值一并写满，不再重渲染）。 */
    _bitmap_cache_get(page_index, css_w, dpr) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr !== dpr) return null;
        e.last_use = performance.now();
        return e;
    },

    /**
     * 宽松命中：只要求 css_w 一致（用于低清占位防白屏）。
     * @param {number} [min_dpr] - 最低可接受密度。留档路径必须传当前渲染 dpr：
     *   否则一条同宽的 0.5x 占位条目会让 1x 画布的留档被跳过，回访拿到糊图后
     *   need_sharp 必然再栅格化一次（同一页同一缩放两次不同质量的光栅化）。
     *   占位回贴路径不传，保持「任意密度都比空白好」的旧语义。
     */
    _bitmap_cache_peek(page_index, css_w, min_dpr = 0) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr < min_dpr) return null;
        e.last_use = performance.now();
        return e;
    },

    /**
     * 只读借用：给缩略图这类**次级消费方**用——它只把位图画进自己的小画布，
     * 不参与正文的渲染/回贴决策。
     *
     * 与 get/peek 的区别：
     *  - 不要求 css_w/dpr 匹配：缩略图框最大 240px，任何密度的整页位图都够用；
     *  - **不刷新 last_use**：侧边栏一次扫过十几页，若把它们的 LRU 顺序全部提前，
     *    真正要被回访的正文页反而被挤出去。缩略图是顺手复用，不该改变正文缓存的
     *    淘汰顺序。
     *
     * 尺寸无效（含已被 close 的位图，其 width/height 归零）一律视为未命中。
     * 调用方只许 drawImage，**绝不能 close**：位图归 _page_bitmap_cache 所有，
     * 随时可能被 LRU 驱逐并关闭，因此必须同步画完、不能跨 await 持有引用。
     */
    _bitmap_cache_borrow(page_index) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.pm !== this.page_manager) return null;
        if (!e.bitmap || !(e.bitmap.width > 0) || !(e.bitmap.height > 0)) return null;
        return e;
    },

    _bitmap_cache_put(page_index, bitmap, css_w, dpr, width, height, is_placeholder = false) {
        if (!bitmap || !(width > 0) || !(height > 0)) return;
        const prev = this._page_bitmap_cache.get(page_index);
        // 0.5x 占位图不能顶替同页已有的全清位图：否则回翻那一页会拿到糊图。
        // 这里直接收掉位图（调用方以 committed=true 认定所有权已转移）。
        // 只与本文档的旧条目比较：别的文档的条目不是「同页已有的全清位图」。
        if (is_placeholder && prev && prev.pm === this.page_manager && !prev.placeholder) {
            try { bitmap.close?.(); } catch (_) {}
            return;
        }
        // 同页旧条目作废（参数已变化，保留无意义）
        this._bitmap_cache_delete(page_index);
        const bytes = width * height * 4;
        this._page_bitmap_cache.set(page_index, {
            bitmap, css_w, dpr, bytes, last_use: performance.now(),
            pm: this.page_manager,
            // 占位/运动期低密度位图在 LRU 中优先被驱逐，别挤掉可用的全清图。
            placeholder: is_placeholder || dpr <= 0.5
        });
        this._bitmap_cache_bytes += bytes;
        this._bitmap_cache_evict();
        // 瓦片像素面积预算独立于位图 LRU 是否超限：它管的是瓦片纹理，挂在
        // _bitmap_cache_evict 末尾时只有位图缓存超预算才会被顺带执行，而两轮
        // 淘汰又总先清到预算以下并 return —— 192MB 的瓦片预算等于永不运行。
        // 节流 1s：高频 put 不重复统计。
        const now = performance.now();
        if (now - (this._canvas_budget_last_at || 0) > 1000) {
            this._canvas_budget_last_at = now;
            this._enforce_canvas_budget();
        }
    },

    _bitmap_cache_delete(page_index) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e) return;
        this._page_bitmap_cache.delete(page_index);
        this._bitmap_cache_bytes -= e.bytes;
        try { e.bitmap.close(); } catch (_) {}
    },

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
            const tr = c.pd.tile_renderer;
            const has_estimate = typeof tr.estimate_bytes === 'function';
            const before = has_estimate ? tr.estimate_bytes() : 0;
            let recreated = 0;
            // 整页瓦片降回 1x：只动窗口内不可见页，显式判空防止空网格抛错
            for (const info of tr.tileInfos || []) {
                if (info.dpr > 1) { tr._recreate_tile(info, 1, false); recreated++; }
            }
            if (!recreated) continue;   // 本来就全是 1x：没有释放任何东西，不得记账
            // 按**实际**释放的字节记账：无脑减 c.bytes 会在该页几乎没变时虚报释放，
            // 让循环提前以为达标、后面的可降页不再处理。
            const after = has_estimate ? tr.estimate_bytes() : 0;
            const released = has_estimate ? Math.max(0, before - after) : c.bytes;
            if (released > 0) total -= released;
        }
    },

    _bitmap_cache_evict() {
        const over_budget = () => this._bitmap_cache_bytes > this._bitmap_cache_max_bytes
            || this._page_bitmap_cache.size > this._bitmap_cache_max_entries;
        if (!over_budget()) return;
        const entries = [...this._page_bitmap_cache.entries()]
            // 先按质量分档：占位/低密度位图排在前面优先被淘汰，同样质量再按 LRU。
            .sort((a, b) => (Number(b[1].placeholder) - Number(a[1].placeholder))
                || (a[1].last_use - b[1].last_use));
        // 可见页/活动页永不因预算被驱逐：它们的画布就在 DOM 里，缓存条目是**副本**，
        // 删掉不释放任何正在显示的内容，却让下次离场/回访少一份可回贴的位图。
        // 早先的「两轮：第二轮连可见页一起清」在 4K 下必然触发——单张整页位图
        // 就可能超过预算，第二轮随即把刚看过的页删掉，回访只能重新栅格化。
        // 代价是有界的：超预算量 ≤ 可见页数 × 单页字节，它们一离场就恢复回收。
        for (const [idx] of entries) {
            if (!over_budget()) return;
            if (!this._page_bitmap_cache.has(idx)) continue;
            const pd = this.page_manager?.pages_list?.[idx];
            if (pd?.is_visible || idx === this.active_page_index) continue;
            this._bitmap_cache_delete(idx);
        }
    },

    _bitmap_cache_clear() {
        for (const idx of [...this._page_bitmap_cache.keys()]) {
            this._bitmap_cache_delete(idx);
        }
    },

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
        // 只在缓存里已有**不低于**当前密度的条目时跳过：同宽的 0.5x 占位条目
        // 不该挡住 1x 画布的留档（见 _bitmap_cache_peek 的 min_dpr）。
        if (this._bitmap_cache_peek(page_index, page_data.pdf_render_css_width, page_data.pdf_render_dpr)) return;
        // 连续滑动期 createImageBitmap 是 GPU→CPU 同步回读，滑行中翻回概率极低，不值。
        // 但离散翻页不在此列：翻页动画（_dr_flip_anim_timer 非空）期间主线程是空闲的，
        // 而翻回上一页是常见操作 —— 跳过留档会让它必然重新栅格化（白一下再重渲）。
        // 用 _dr_renders_paused 而不是 _pdf_motion_dpr_active：后者还包含翻页后的
        // 降密度保持窗口，那不是「正在连续滑动」。
        if (this._dr_renders_paused() && this._dr_flip_anim_timer === null) return;
        const css_w = page_data.pdf_render_css_width;
        const dpr = page_data.pdf_render_dpr;
        const w = canvas.width, h = canvas.height;
        // 缓存装不下的页不留档：位图缓存最多保留 reach 页，比 active 更远的页即使
        // 此刻留档，下一次 put 也会把它驱逐；而 GPU→CPU 回读（createImageBitmap）
        // 是同步的大开销，为一张注定被扔掉、回访时照常重栅格化的位图付它不值。
        // reach 用当前页字节保守估算（与 _bitmap_cache_put 的记账同口径）。
        {
            const reach = Math.max(1, Math.min(this._bitmap_cache_max_entries || 1,
                Math.floor((this._bitmap_cache_max_bytes || 0) / Math.max(1, w * h * 4))));
            if (Math.abs(page_index - (this.active_page_index ?? page_index)) > reach) return;
        }
        // 快照是异步的：回调里必须复查「还是同一份文档、同一页、同一代内容」。
        // 旧实现比较 pdf_render_css_width/dpr：但 _on_page_hidden 在发起快照后
        // 同步就把守卫清零了，于是每一次离场留档都被判成「页面已变」丢弃
        // （翻回上一页必然重新栅格化）；唯一能通过的反而是「回调前又重渲染到
        // 同一参数」的竞态，那会用旧快照覆盖新位图。以 seq（每次渲染/回贴自增）
        // 为代次：离场本身不换代，重渲染才换代。
        const seq = page_data.pdf_render_seq;
        const pm = this.page_manager;
        try {
            createImageBitmap(canvas).then(bm => {
                const pd_now = this.page_manager === pm ? pm?.pages_list?.[page_index] : null;
                if (!pd_now || pd_now !== page_data || pd_now.pdf_render_seq !== seq) {
                    try { bm.close?.(); } catch (_) {}
                    return;
                }
                this._bitmap_cache_put(page_index, bm, css_w, dpr, w, h, dpr <= 0.5);
            }).catch(() => { /* 快照失败按无缓存处理 */ });
        } catch (_) { /* createImageBitmap 不可用：按无缓存处理 */ }
    },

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
    },

    /**
     * 读命中时刷新 LRU 顺序。
     * Map 的迭代序是插入序：不 delete+set 的话，一个刚被访问过的页仍按第一次
     * 插入的时间被 _pdf_page_cache_evict 淘汰（注释自称 LRU、行为却是 FIFO），
     * 回访时白白重新 getPage + 解析 + 栅格化。
     */
    _pdf_page_cache_get(page_index) {
        const page = this._pdf_page_cache.get(page_index);
        if (page) {
            this._pdf_page_cache.delete(page_index);
            this._pdf_page_cache.set(page_index, page);
        }
        return page;
    },

    /** 写入并按 LRU 上限驱逐（重复写入同一页也要移到最新位置）。 */
    _pdf_page_cache_put(page_index, page) {
        this._pdf_page_cache.delete(page_index);
        this._pdf_page_cache.set(page_index, page);
        this._pdf_page_cache_evict();
    },

    /** LRU 驱逐：超出上限时清理最久未访问的 PDFPage */
    _pdf_page_cache_evict() {
        while (this._pdf_page_cache.size > this._pdf_page_cache_max) {
            const oldest_key = this._pdf_page_cache.keys().next().value;
            const oldest = this._pdf_page_cache.get(oldest_key);
            oldest?.cleanup?.();
            this._pdf_page_cache.delete(oldest_key);
        }
    },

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

        // 侧边栏查询限定在侧边栏根内：本函数由回收队列逐页调用，侧边栏未打开时
        // document.querySelector 仍会遍历整棵文档树（一次长滚动 = 几十次全文档匹配）。
        const sidebar = document.getElementById('drPageSidebar');
        if (sidebar) {
            const sidebar_img = sidebar.querySelector(`.dr-page-sidebar-thumb[data-page="${page_index}"]`);
            if (sidebar_img) {
                sidebar_img.removeAttribute('src');
                sidebar_img.classList.add('is-loading');
                sidebar_img.closest('.dr-page-sidebar-item')?.classList.add('loading');
            }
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
    },
};

export function install_cache(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, cache_methods);
}
