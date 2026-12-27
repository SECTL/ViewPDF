/**
 * diag.js — 黑屏/卡死事故的取证快照管线（2026-12 事故 F4-A）。
 *
 * 为什么需要：WebView 的 console.warn/error 不进 Rust 日志文件，事故时刻的
 * JS 侧证据（纹理占用、账本状态、GPU 代次、滚动位置、显示拓扑事件）全部丢失，
 * 事后只能靠猜。本模块在关键触发点组装结构化快照，经 Rust 的
 * diag_write_snapshot 原子落盘到 config_dir/diag/（Rust 侧负责截断保护、
 * 崩溃转储注入、索引与轮转），事故后直接对齐时间线。
 *
 * 触发点（全部 fire-and-forget，绝不向渲染路径抛异常）：
 *  - GPU 掉线/恢复（_dr_handle_gpu_lost / _dr_recover_gpu_epoch）— critical，
 *    不受全局节流（稀有但价值最高，不能被别的快照挤掉）；
 *  - 显示画布 2D 上下文丢失（成图判定发现 isContextLost）— critical；
 *  - 补扫软接管启用（strikes==6，「多次强制重渲仍无内容」）— critical；
 *  - 熔断动作：文档重载发起/被退避挡下/无 reloadPath、连败里程碑 — 受节流；
 *  - 显示拓扑：window resize / blur / focus / visibilitychange(hidden) —
 *    环形缓冲（48 条）常驻内存，每类事件最多 5s 一份快照；快照自带整环，
 *    时间戳（Date.now 与 performance.now 双口径）可与系统日志的
 *    Display 4107（SDC_FORCE_MODE_ENUMERATION）事件对齐——这是
 *    「虚拟显示适配器干扰合成表面」假设的关键判别项。
 *
 * 快照各段独立 try/catch：任何字段读取失败记 null，不影响其它段。
 * 无 Tauri 环境（测试/浏览器）静默跳过，零回归。
 */

/** 拓扑事件环形缓冲上限：约 48 条 ≈ 最近几分钟的 resize/focus 史。 */
const DIAG_TOPOLOGY_RING_MAX = 48;
/** 拓扑触发快照的最小间隔：4107 风暴（8 分钟 8 连发）每发都能留下快照。 */
const DIAG_TOPOLOGY_SNAPSHOT_MS = 5000;
/** 非 critical 快照的全局最小间隔：连败里程碑之类的高频触发不撑爆磁盘。 */
const DIAG_FLUSH_MIN_MS = 1500;

const diag_methods = {
    /** 初始化取证状态（open 时调用；环形缓冲/节流时刻全部复位）。 */
    _diag_init() {
        this._diag_topology = [];
        this._diag_last_flush_at = 0;
        this._diag_last_topology_flush_at = 0;
    },

    /** 拆除（close 时与 _diag_attach_topology_listeners 成对）：摘监听、清环。 */
    _diag_teardown() {
        const L = this._diag_topology_listeners;
        if (L) {
            try {
                for (const type of Object.keys(L)) window.removeEventListener(type, L[type]);
            } catch (_) {}
            this._diag_topology_listeners = null;
        }
        this._diag_topology = [];
    },

    /**
     * 挂显示拓扑监听（open 时调用）。幂等：已挂则直接返回。
     * resize 覆盖「整窗短暂消失」的窗口级信号（DWM 表面重建/显示拓扑变化
     * 都会触发 resize 或 focus/visibility 变化）。
     */
    _diag_attach_topology_listeners() {
        if (this._diag_topology_listeners) return;
        if (typeof window === 'undefined') return;
        const L = {
            resize: () => this._diag_note_topology('window-resize'),
            blur: () => this._diag_note_topology('window-blur'),
            focus: () => this._diag_note_topology('window-focus'),
            visibilitychange: () => {
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
                    this._diag_note_topology('page-hidden');
                }
            },
        };
        for (const type of Object.keys(L)) window.addEventListener(type, L[type]);
        this._diag_topology_listeners = L;
    },

    /**
     * 记一条显示拓扑事件：环形缓冲常驻（任何后续快照都带整环），并按
     * 5s 节流落一份快照——事后复盘不依赖「恰好有下一次触发」。
     */
    _diag_note_topology(kind) {
        try {
            const ring = this._diag_topology || (this._diag_topology = []);
            ring.push({
                at: Date.now(),
                perf: Math.round(performance.now()),
                kind: String(kind || ''),
            });
            while (ring.length > DIAG_TOPOLOGY_RING_MAX) ring.shift();
            const now = Date.now();
            if (now - (this._diag_last_topology_flush_at || 0) >= DIAG_TOPOLOGY_SNAPSHOT_MS) {
                this._diag_last_topology_flush_at = now;
                const safe = String(kind || 'event').replace(/[^a-z0-9-]/gi, '-');
                this._diag_flush('display-topology-' + safe, { topology_kind: String(kind || '') });
            }
        } catch (_) {}
    },

    /**
     * 落一份快照（fire-and-forget）。critical 绕过全局节流：GPU 掉线/恢复、
     * 上下文丢失、软接管启用这类稀有高价值事件必须留下。无 Tauri 时静默跳过。
     */
    _diag_flush(reason, extra = null, critical = false) {
        try {
            const now = Date.now();
            if (!critical && now - (this._diag_last_flush_at || 0) < DIAG_FLUSH_MIN_MS) return;
            this._diag_last_flush_at = now;
            const payload = JSON.stringify(this._diag_snapshot_payload(reason, extra));
            const invoke = (typeof window !== 'undefined') ? window.__TAURI__?.core?.invoke : null;
            if (typeof invoke !== 'function') return;
            const p = invoke('diag_write_snapshot', { reason: String(reason), payload });
            if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch (_) {}
    },

    /**
     * 组装快照 payload。每段独立 try/catch（put），单段失败记 null。
     * 字段全部是「现读现报」：快照只在触发点组装，无稳态成本。
     */
    _diag_snapshot_payload(reason, extra) {
        const out = {
            v: 1,
            at: 0,
            perf_at: -1,
            reason: String(reason || ''),
        };
        try { out.at = Date.now(); } catch (_) {}
        try { out.perf_at = Math.round(performance.now()); } catch (_) {}
        if (extra && typeof extra === 'object') {
            try { out.extra = extra; } catch (_) {}
        }
        const put = (key, fn) => { try { out[key] = fn(); } catch (_) { out[key] = null; } };

        put('doc', () => ({
            open: this.is_open === true,
            pages: this.page_manager?.pages_list?.length || 0,
            active: Number.isInteger(this.active_page_index) ? this.active_page_index : -1,
            scale: this.dr_scale ?? 1,
            canvas_y: Math.round(this.dr_canvas_y || 0),
            folder: this._active_folder?.file_name || null,
        }));

        put('gpu', () => ({
            epoch: this._dr_gpu_epoch || 0,
            lost: this._dr_gpu_lost === true,
            info: (typeof window !== 'undefined' && window.__gpu_info) || null,
            name_hint: (typeof window !== 'undefined' && window.__gpuNameHint) || null,
            vram_mb: (typeof window !== 'undefined' && window.__gpuDedicatedVramMB != null)
                ? window.__gpuDedicatedVramMB : null,
            ram_mb: (typeof window !== 'undefined' && window.__gpuTotalRamMB != null)
                ? window.__gpuTotalRamMB : null,
            fallback_reasons: (this._render_fallback_reasons || []).slice(-8),
        }));

        // 预算与压力：生效总上限是聚合缩放后的四项之和（_texture_budget_total_bytes）
        put('budgets', () => ({
            total_cap_bytes: this._texture_budget_total_bytes || 0,
            pressure_level: this._texture_pressure_level || 0,
            pressure_usage_bytes: typeof this._texture_pressure_usage === 'function'
                ? this._texture_pressure_usage() : null,
            pressure_restarts: this._texture_pressure_restarts || 0,
            pressure_restart_capped: this._texture_pressure_restart_capped === true,
            l1_bytes: this._bitmap_cache_bytes || 0,
            l1_max: this._bitmap_cache_max_bytes || 0,
            l2_bytes: this._bitmap_l2_bytes || 0,
            l2_max: this._bitmap_l2_max_bytes || 0,
            pool_bytes: this._display_canvas_pool_bytes || 0,
            pool_max: this._display_canvas_pool_max_bytes || 0,
            spill_count: Array.isArray(this._display_canvas_spill) ? this._display_canvas_spill.length : null,
            canvas_pool_count: Array.isArray(this._canvas_pool) ? this._canvas_pool.length : null,
        }));

        // 显示车道宿主内部账本（临时画布账本是 F1 事故的现场证据源）。
        // 必须经门面 lane_diag_snapshot() 取回：阅读器侧直接摸 _display/_prefetch
        // 会违反门面契约（framebuffer-stress DL1 守卫扫描 reader 源码）。
        put('host', () => {
            const snap = typeof this._render_host?.lane_diag_snapshot === 'function'
                ? this._render_host.lane_diag_snapshot() : null;
            return snap || null;
        });

        put('commits', () => ({
            deferred: this._deferred_commits?.size ?? null,
            flush_jobs: this._dr_flush_jobs?.size ?? null,
            flush_held_bytes: this._dr_flush_held_bytes ?? null,
            render_in_flight: this._render_in_flight ?? null,
            live_canvas_pages: this._live_canvas_pages?.size ?? null,
        }));

        // 熔断/恢复状态机（F2 的现场证据源）
        put('breaker', () => ({
            fail_streak: this._render_fail_streak || 0,
            reloading: this._reloading_doc === true,
            reload_last_at: this._doc_reload_last_at || 0,
            reload_backoff_ms: this._doc_reload_backoff_ms || 0,
        }));

        // 可见页逐页快照（上限 24 页，防止超大可见集撑爆 payload）
        put('visible_pages', () => {
            const pages = this.page_manager?.pages_list || [];
            const rows = [];
            for (let i = 0; i < pages.length && rows.length < 24; i++) {
                const pd = pages[i];
                if (!pd || pd.is_visible !== true) continue;
                let has_content = null;
                try { has_content = this._dr_page_has_display_content(pd) === true; } catch (_) {}
                rows.push({
                    i,
                    active: i === this.active_page_index,
                    has_content,
                    painted: pd._dr_canvas_painted === true,
                    cw: pd.pdf_canvas?.width || 0,
                    ch: pd.pdf_canvas?.height || 0,
                    bmp: pd._dr_bmp_active === true,
                    css_w: pd.pdf_render_css_width || 0,
                    dpr: pd.pdf_render_dpr || 0,
                    seq: pd.pdf_render_seq || 0,
                    epoch: pd._dr_display_epoch ?? null,
                    bmp_epoch: pd._dr_bmp_epoch ?? null,
                    retries: pd._render_retry_count || 0,
                    strikes: pd._dr_blank_strikes || 0,
                    rearm: pd._dr_blank_rearm || 0,
                    soft_at: pd._dr_blank_soft_at || 0,
                    soft_next: pd._dr_blank_soft_next || 0,
                    promise: !!pd.pdf_render_promise,
                    pending: pd._dr_commit_pending === true,
                });
            }
            return rows;
        });

        // 显示拓扑环形缓冲（与系统日志 4107 事件对齐的关键数据）
        put('topology', () => (this._diag_topology || []).slice());

        put('memory', () => {
            const m = (typeof performance !== 'undefined') ? performance.memory : null;
            return m ? {
                used: m.usedJSHeapSize || 0,
                total: m.totalJSHeapSize || 0,
                limit: m.jsHeapSizeLimit || 0,
            } : null;
        });

        put('settings', () => {
            if (typeof window === 'undefined') return null;
            return {
                tier: window.__renderPerfTier || null,
                highMemoryMode: window.__highMemoryMode === true,
                extremeLowSpec: window.__extremeLowSpecMode === true,
                gpuTextureBudgetMB: window.__gpuTextureBudgetMB ?? null,
                devPrerender: window.__devPrerender === true,
                devL2: window.__devL2BitmapCache === true,
                devHighPressure: window.__devHighPressureMode === true,
            };
        });

        // 主线程卡顿近史（loaf-monitor 的环形缓冲，最迟 8 条）
        put('loaf', () => {
            if (typeof window === 'undefined') return null;
            return {
                reports: Array.isArray(window.__loaf_reports) ? window.__loaf_reports.slice(-8) : null,
                longtasks: Array.isArray(window.__longtasks) ? window.__longtasks.slice(-8) : null,
                raf_gap_count: window.__raf_gap_count ?? null,
            };
        });

        return out;
    },
};

export function install_diag(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, diag_methods);
}