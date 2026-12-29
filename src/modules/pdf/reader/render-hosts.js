/**
 * 文档阅读器 — 渲染线程宿主与浮层/遮罩 UI（toast、失败提示、活动文档切换）。
 * 维护 JSON 走同步路径（维护 worker 已移除）；_ensure_maintenance_host 保留为兼容死路径。
 *
 * 从 document_reader.js 抽出，继续通过 install_render_hosts()
 * 安装到 DocumentReaderManager.prototype 上，this 指向阅读器实例不变。
 */
const render_hosts_methods = {
    /**
     * 懒加载渲染线程宿主。任何失败（Worker 不可用/脚本加载失败）返回 null，
     * 调用方回退主线程渲染路径。宿主崩溃后 available=false，本方法返回 null。
     */
    async _ensure_render_host() {
        if (this._render_host) {
            return this._render_host.available ? this._render_host : null;
        }
        if (!this._render_host_loading) {
            // 两跳都要显式保留：渲染宿主是每车道实现，车道管理器是门面。
            // worker-module-graph 依赖这条链（reader → render-hosts → render-worker-host）。
            this._render_host_loading = Promise.all([
                import('../render-worker-host.js'),
                import('../render-lanes.js'),
            ])
                .then(([hostMod, m]) => {
                    // 渲染车道门面：显示车道（主线程宿主，可见页/占位/force/缩略图）+
                    // 预取车道（独立 worker，预渲染/measure，首屏之后懒创建）。阅读器
                    // 只调用门面 API；HostClass 仅供预取车道使用。
                    this._render_host = new m.PdfRenderLaneManager({
                        HostClass: hostMod.PdfRenderWorkerHost,
                    });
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
    },

    /**
     * 维护线程宿主（懒创建）：批注缓存序列化/反序列化在独立线程执行。
     * 与渲染线程刻意分离——序列化任务不得挤占栅格化线程的并发槽位。
     */
    async _ensure_maintenance_host() {
        if (this._maint_host) {
            return this._maint_host.available ? this._maint_host : null;
        }
        if (!this._maint_host_loading) {
            this._maint_host_loading = import('../maintenance-worker-host.js')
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
    },

    /** JSON.stringify：直接主线程执行（维护 Worker 已移除，避免结构化克隆开销）。 */
    _maint_stringify(data) {
        return JSON.stringify(data);
    },

    /** JSON.parse：直接主线程执行（维护 Worker 已移除，避免结构化克隆开销）。 */
    _maint_parse(json_str) {
        return JSON.parse(json_str);
    },

    /** 渲染成功：清除该页重试计数与全局连败计数 */
    _note_render_success() {
        this._render_fail_streak = 0;
        // 渲染成功 = 恢复路径已被证明有效：重载退避清零，下次异常仍立即重载。
        // 退避只惩罚「重载了也没用」的持久性失败，不惩罚正常阅读。
        this._doc_reload_backoff_ms = 0;
        this._doc_reload_last_at = 0;
    },

    /**
     * 渲染失败恢复：
     * 1) 每页最多自动重试 2 次（250ms / 800ms 退避，force 绕过内容缓存守卫）
     * 2) 全局连续失败 ≥4 次 → 视为文档解析态/worker 异常，自动按 reloadPath 重载文档并强刷可见页
     */
    _handle_render_failure(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || !this.is_open) return;

        this._render_fail_streak++;
        // 取证快照（F4-A）：连败每满 4 次一个里程碑（全局节流兜底，不会频繁落盘）
        if (this._render_fail_streak >= 4 && this._render_fail_streak % 4 === 0) {
            this._diag_flush?.('render-fail-streak',
                { streak: this._render_fail_streak, page: page_index + 1 });
        }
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
    },

    // ====== 阅读器内加载层（打开 / 切标签） ======

    /**
     * 显示阅读器内加载层。挂在 #documentReaderPanel 上（而非 scroll container）：
     * open() 内的 _build_page_dom 会清空 scroll container，若挂容器上会被脱离文档树；
     * 面板不被重建，加载层得以贯穿"打开文档 → 构建 DOM → 首屏渲染"全程。
     * 视觉复用 .loading-overlay（深色半透明遮罩 + 居中圆角黑框 + 旋转 spinner），
     * 仅经 .reader-loading-overlay 把定位限定在阅读器面板内，不盖首页/工具栏。
     */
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
    },

    _hide_reader_loading() {
        if (this._open_loading_timer) {
            clearTimeout(this._open_loading_timer);
            this._open_loading_timer = null;
        }
        if (this._reader_loading_el) {
            this._reader_loading_el.remove();
            this._reader_loading_el = null;
        }
    },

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
        // 整轮是否完整跑完。只有完整跑完才允许清掉 _pages_estimated：
        // 中途被关闭 / 换文档 / measure 失败时，剩余页仍是估算值，下次打开必须重试。
        let complete = true;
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
                    const { get_pdf_page_info } = await import('../document_loader.js');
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
                if (!info) { complete = false; continue; }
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
                //
                // bulk=true：逐页路径不得各自重算全文档布局。非 bulk 时每次
                // _resize_page_layout 末尾都会 _compute_page_layout + _apply_page_positions，
                // N 页回填就是 O(N²)；布局由下方 dirty 收尾统一重算一次（与
                // _handle_reader_resize 的既有约定一致）。
                this._resize_page_layout(i, this._get_page_base_width(), true);
                dirty = true;
            }
            await new Promise(r => requestAnimationFrame(r));
        }
        // 全部页已拿到真实尺寸：清掉「估算」标记，避免每次重开 / 切标签都再跑
        // 一整轮 measure（400 页 = 399 次 worker 往返 + 50 帧 rAF，纯浪费；
        // 低内存档没有预取车道时 measure 还排在显示车道，会与可见页渲染抢槽位）。
        // 只在完整跑完时清：中断的那一轮剩余页仍是估算值，必须下次重试。
        if (complete && this._active_folder === folder) folder._pages_estimated = false;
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
    },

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
    },

    /**
     * 连续渲染失败后的自愈：销毁当前 pdfDoc 并按 reloadPath 重新加载，
     * 使所有页的渲染缓存失效后强刷可见页。批注在内存中不受影响。
     */
    async _reload_active_doc() {
        if (this._reloading_doc || !this.is_open) return;
        const folder = this._get_active_folder();
        const translate = (key, fallback) => window.i18n?.format_translate(key) || fallback;

        if (!folder?.reloadPath) {
            // 取证快照（F4-A）：无重载路径的终态——先记当时的连败数再清零
            this._diag_flush?.('reload-unavailable', { streak: this._render_fail_streak || 0 });
            this._render_fail_streak = 0;
            this._show_reader_toast(translate('reader.recoverFailed', '页面渲染异常，请关闭后重新打开该文档'), 3600);
            return;
        }

        // 退避门（F2，见 document_reader.js 构造函数字段注释）：重载不限次数、
        // 只限节奏。时刻在**发起时**登记（而非成功后）：重载失败/文档已关的
        // 提前返回路径同样受门约束，杜绝「失败→立刻再试」的紧环。
        const now = performance.now();
        const last = this._doc_reload_last_at || 0;
        const backoff = this._doc_reload_backoff_ms || 0;
        if (last && backoff && now - last < backoff) {
            // 取证快照（F4-A）：被退避挡下的时刻——记录还要等多久才允许重试
            this._diag_flush?.('reload-blocked', {
                wait_ms: Math.max(0, Math.round(backoff - (now - last))),
                streak: this._render_fail_streak || 0,
            });
            return;
        }

        this._reloading_doc = true;
        this._doc_reload_last_at = now;
        this._doc_reload_backoff_ms = backoff ? Math.min(backoff * 2, 120000) : 4000;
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
            // 取证快照（F4-A）：重载尝试收尾（成功/失败/提前返回都经过这里），
            // 与 streak/backoff 一起还原熔断状态机的完整轨迹
            this._diag_flush?.('doc-reload-attempt', {
                streak: this._render_fail_streak || 0,
                backoff_ms: this._doc_reload_backoff_ms || 0,
            });
        }
    },
};

export function install_render_hosts(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, render_hosts_methods);
}
