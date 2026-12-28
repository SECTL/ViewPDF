/**
 * 文档阅读器 · 性能档位应用（apply_perf_tier）
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_perf()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { PREMOUNT_NEAR_PAGES, HIGH_MEMORY_PRELOAD_MULT, RENDER_PERF_TIERS, RENDER_PERF_TIER_NAMES, EXTREME_LOW_SPEC, TEXTURE_BUDGET_CAP_BYTES, _gpu_texture_budget_auto_mb } from './constants.js';

const perf_methods = {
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
     * @param {boolean} extremeLow - 极低配置模式（settings.extremeLowSpecMode）：
     *   在档位字段之上用 EXTREME_LOW_SPEC 整体覆盖，并强制关闭 L2。
     *   与高内存模式互斥，极低优先（mul 视为 1）。
     * @returns {string} 实际生效的档位
     */
    apply_perf_tier(tier, highMemory = false, extremeLow = false) {
        const name = RENDER_PERF_TIER_NAMES.includes(tier) ? tier : 'balanced';
        const p = RENDER_PERF_TIERS[name];
        // 开发者高压模式：设备像素系数**只**从 ResolutionController 读取
        // （DPR 单源的唯一入口），不读设置、不读全局镜像。提取方法执行的测试
        // 可能没有 window，此时按 1 处理（与旧行为逐项一致）。
        const _pressure_rc = (typeof window !== 'undefined') ? window.ResolutionController : null;
        const pf = (_pressure_rc && typeof _pressure_rc.device_pixel_factor === 'function')
            ? _pressure_rc.device_pixel_factor()
            : 1;
        const prev_tier = this.render_perf_tier;
        this.render_perf_tier = name;
        // 极低配置是独立的覆盖层，不是第四个档位（档位表仍是三档）。
        // 与高内存模式互斥且极低优先：高内存会把预加载/缓存预算放大 3 倍，
        // 在可用内存很少的机器上正是最不该做的事。
        this._extreme_low_spec = extremeLow === true;
        this._high_memory_mode = this._extreme_low_spec ? false : highMemory === true;
        let mul = this._high_memory_mode ? HIGH_MEMORY_PRELOAD_MULT : 1;
        // F4-C（2026-12 黑屏治理·高压组合处置）：设备自动收紧生效时（核显/共享
        // 显存/软件光栅/≤8GB 内存，或用户设置天花板低于系统默认 1GB），字节侧
        // 已被下方聚合上限收口，但高内存 ×3 的**页窗口**（预渲染/预加载距离、
        // 预挂载页数）仍会让低缩放深滚时几十页同时常驻——真机 config 正是
        // highMemoryMode=true + 8GB 内存 + 32% 缩放深滚的高压组合。此类设备把
        // 窗口倍数收到 2：保留「高内存模式更快」的语义，常驻页压力减三分之一。
        // 无设备信息且用户未收紧（生效天花板 ≥ 系统默认）时 mul 保持 3
        // （零回归：high-memory-mode.mjs 的放大断言全部在无设备信息下成立）。
        // typeof 守卫与下方 auto_mb 同款：方法体被测试单独切出时 import 已剥离。
        if (mul > 2 && typeof _gpu_texture_budget_auto_mb === 'function') {
            try {
                const _w = (typeof window !== 'undefined') ? window : null;
                const user_mb = _w ? Number(_w.__gpuTextureBudgetMB) : NaN;
                const auto_mb = _gpu_texture_budget_auto_mb({
                    gpuName: (_w && (_w.__gpuNameHint || _w.__gpu_info)) || '',
                    dedicatedVramMB: _w ? _w.__gpuDedicatedVramMB : undefined,
                    totalRamMB: _w ? _w.__gpuTotalRamMB : undefined,
                    extremeLow: this._extreme_low_spec === true,
                });
                const eff_mb = Math.min(
                    (Number.isFinite(user_mb) && user_mb > 0) ? user_mb : Infinity,
                    auto_mb);
                if (Number.isFinite(eff_mb) && eff_mb < TEXTURE_BUDGET_CAP_BYTES / (1024 * 1024)) {
                    mul = 2;
                    // 8GB+核显（共享内存）特别脆弱栈：窗口倍数再收到 1（2026-12-27 GPU
                    // 退出根因修复）。mul=2 时页窗口（预渲染/预加载/预挂载）仍会让低缩放
                    // 深滚时几十页同时常驻——这正是快滑栅格化爆发（画布 4→108 振荡）的
                    // 流入源。低内存核显机把 churn 窗口减半，用更低的预渲染命中率换 GPU
                    // 共享内存余量。设备信息缺失（Node 测试/未探测）保持 mul=2，零回归。
                    const ramMB = _w ? (Number(_w.__gpuTotalRamMB) || 0) : 0;
                    const vramMB = _w ? (Number(_w.__gpuDedicatedVramMB) || 0) : 0;
                    const gname = _w ? String(_w.__gpuNameHint || _w.__gpu_info || '') : '';
                    const sharedMem = !gname
                        || /intel|uhd|iris|hd graphics|radeon.*graphics|vega|apple|adreno|mali|powervr|virtual|vmware|hyper-v|basic/i.test(gname)
                        || vramMB <= 0;
                    if (ramMB > 0 && ramMB <= 8 * 1024 && sharedMem) mul = 1;
                }
            } catch (_) {}
        }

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
        // L2 与 L1 同受档位/高内存模式约束：预算在缓存被清空之前写入，
        // 清空之后 L2 才按新上限重新积累。
        // L2（压缩位图副本）是 v0.5.0 之后新增的缓存，两个来源都可启用：
        // 高内存模式（面向普通用户）与开发者实验开关 __devL2BitmapCache
        // （独立于高内存，供压测/回访验证）。默认两者皆无 → 0。
        // 它不是 L1 的替代，关掉后回访只是少一次「解码 PNG 免栅格化」的机会，
        // 由普通重渲染兜底；预算 0 时编码在 _bitmap_l2_capture 首行短路，
        // 随后的 _bitmap_cache_clear() 会把已有条目清掉。
        // 极低配置永远不给 L2：下方覆盖块还会再压回
        // EXTREME_LOW_SPEC.bitmap_l2_bytes（0）。
        const l2_cap = p.bitmap_l2_bytes * mul;
        const l2_enabled = this._high_memory_mode
            || (typeof window !== 'undefined' && window.__devL2BitmapCache === true);
        this._bitmap_l2_max_bytes = (l2_enabled && !this._extreme_low_spec) ? l2_cap : 0;
        // 主线程回退在途上限受全局 ≤8 并发分区约束（见 constants.js）。
        // 实例字段由 document_reader 构造器从 constants.js 写入；方法体被测试
        // 单独切出时没有该字段，回退到同值常量 3。
        const _fallback_cap = Number(this._pdf_render_fallback_max) > 0
            ? Number(this._pdf_render_fallback_max) : 3;
        this._RENDER_MAX = Math.min(p.render_max, _fallback_cap - 1);
        this._canvas_pool_max = p.canvas_pool_max;
        // 显示画布池与瓦片像素预算：此前写死在构造函数，切档不生效
        this._display_canvas_pool_max_bytes = p.display_canvas_pool_bytes * mul;
        this._display_canvas_pool_max_count = p.display_canvas_pool_count;
        // 显示画布冷备：与 L2 同为「开发者实验开关 + 档位参数」。
        // 关闭（或极低配置）时上限 0，_spill_display_canvas 当场归还 backing store。
        const spill_cap = p.display_canvas_spill_bytes * mul;
        this._display_canvas_spill_max_bytes = (typeof window !== 'undefined'
            && window.__devCanvasSpill === true) ? spill_cap : 0;
        this._canvas_budget_bytes = p.canvas_budget_bytes * mul;
        this._sidebar_thumbnail_cache_max = p.sidebar_thumbnail_cache_max;

        // 极低配置覆盖层：开关关闭时整段不执行，上面写入的全部字段保持档位原值
        // （零回归由 tests/extreme-low-spec.mjs 逐字段对比证明）。
        if (this._extreme_low_spec) {
            const e = EXTREME_LOW_SPEC;
            this._raster_max_dev_w = e.raster_max_dev_w;
            this._zoom_headroom = e.zoom_headroom;
            this._DR_MOTION_DPR_MAX = e.motion_dpr_max;
            this._wrapper_keep_distance = e.wrapper_keep_distance;
            this._image_keep_distance = e.image_keep_distance;
            this._blob_keep_distance = e.blob_keep_distance;
            this._prerender_distance = e.prerender_distance;
            this._prerender_urgent_span = e.prerender_urgent_span;
            this._bitmap_cache_max_bytes = e.bitmap_cache_bytes;
            this._bitmap_cache_max_entries = e.bitmap_cache_entries;
            // L2 预算 0：编码路径在 _bitmap_l2_capture 首行短路，解码调用点
            // 由 render.js 的预算守卫短路。PNG 编解码本身就是 CPU 成本，
            // 这类机器内存第一。
            this._bitmap_l2_max_bytes = e.bitmap_l2_bytes;
            this._RENDER_MAX = Math.min(e.render_max, _fallback_cap - 1);
            this._canvas_pool_max = e.canvas_pool_max;
            this._display_canvas_pool_max_bytes = e.display_canvas_pool_bytes;
            this._display_canvas_pool_max_count = e.display_canvas_pool_count;
            this._display_canvas_spill_max_bytes = e.display_canvas_spill_bytes;
            this._canvas_budget_bytes = e.canvas_budget_bytes;
            this._sidebar_thumbnail_cache_max = e.sidebar_thumbnail_cache_max;
        }

        // 高压模式只乘**设备像素口径的预算/上限**：位图宽上限、运动期密度、
        // 位图与二级缓存字节、显示画布池字节、瓦片像素预算。页数/屏数窗口与
        // 计数类上限保持档位原值（它们描述的是「留几页」，不是「多少像素」）。
        // 系数为 1 时整段不执行：三档 × 极低 × 高内存的全部字段逐项等于旧值。
        if (pf !== 1) {
            this._raster_max_dev_w *= pf;
            this._DR_MOTION_DPR_MAX *= pf;
            this._bitmap_cache_max_bytes *= pf;
            this._bitmap_l2_max_bytes *= pf;
            this._display_canvas_pool_max_bytes *= pf;
            this._canvas_budget_bytes *= pf;
        }

        // 聚合纹理预算硬上限：四项各自有上限，总和没有 —— 高内存 ×3 与高压 ×4
        // 叠加后可达数 GB 常驻纹理/共享内存，低端核显会被系统杀掉 GPU 进程
        // （整窗黑掉）。超过上限时按比例缩放，保持四者的相对权重。
        // 上限来自设置 gpuTextureBudgetMB（缺省 TEXTURE_BUDGET_CAP_BYTES），
        // 再按设备自动收紧（见 constants._gpu_texture_budget_auto_mb）：
        // 核显/共享显存或 ≤8GB 内存的机器默认 1GB 远超其纹理吞吐能力，
        // v0.5.0 之后这正是滑动时 GPU 进程被杀（整窗黑掉）的推手之一。
        // 用户设置是**天花板**而非无条件许可证：生效上限取两者较小值；
        // 无任何设备信息时 auto 为 Infinity（不收紧，零回归）。
        // typeof 守卫：方法体被测试单独切出执行时没有该函数（import 已剥离），
        // 裸引用会 ReferenceError，typeof 对未声明标识符恒为 'undefined'。
        {
            const fields = ['_bitmap_cache_max_bytes', '_bitmap_l2_max_bytes',
                '_display_canvas_pool_max_bytes', '_canvas_budget_bytes'];
            let sum = 0;
            for (const f of fields) sum += this[f] || 0;
            const user_mb = (typeof window !== 'undefined') ? Number(window.__gpuTextureBudgetMB) : NaN;
            const auto_mb = (typeof window !== 'undefined'
                    && typeof _gpu_texture_budget_auto_mb === 'function')
                ? _gpu_texture_budget_auto_mb({
                    gpuName: window.__gpuNameHint || window.__gpu_info || '',
                    dedicatedVramMB: window.__gpuDedicatedVramMB,
                    totalRamMB: window.__gpuTotalRamMB,
                    extremeLow: this._extreme_low_spec === true,
                })
                : Infinity;
            let cap_mb = (Number.isFinite(user_mb) && user_mb > 0) ? user_mb : Infinity;
            if (Number.isFinite(auto_mb) && auto_mb > 0) cap_mb = Math.min(cap_mb, auto_mb);
            const cap = (Number.isFinite(cap_mb) && cap_mb > 0)
                ? cap_mb * 1024 * 1024 : TEXTURE_BUDGET_CAP_BYTES;
            if (sum > cap) {
                const k = cap / sum;
                for (const f of fields) this[f] = Math.floor((this[f] || 0) * k);
            }
        }

        // 纹理压力守卫的基准：「规定上限」= 四项预算实际生效之和（已含聚合缩放）。
        // 90% 起只清理可丢弃缓存，清理后仍超 100% 才关闭缓存类上限。
        this._texture_budget_total_bytes =
            (this._bitmap_cache_max_bytes || 0) + (this._bitmap_l2_max_bytes || 0) +
            (this._display_canvas_pool_max_bytes || 0) + (this._canvas_budget_bytes || 0);
        this._texture_pressure_level = 0;
        this._texture_pressure_at = 0;
        this._texture_pressure_purging = false;
        // 关/开缓存振荡的计数：恢复满 3 次后保持关闭，防止反复重建。
        this._texture_pressure_restarts = 0;
        this._texture_pressure_restart_capped = false;
        // 级别 2 会临时改写下面这些上限；回落时从这里原样恢复。
        this._texture_pressure_snapshot = {
            _bitmap_cache_max_bytes: this._bitmap_cache_max_bytes,
            _bitmap_cache_max_entries: this._bitmap_cache_max_entries,
            _bitmap_l2_max_bytes: this._bitmap_l2_max_bytes,
            _display_canvas_pool_max_bytes: this._display_canvas_pool_max_bytes,
            _display_canvas_pool_max_count: this._display_canvas_pool_max_count,
        };

        // 渲染线程并发与手势期限流同口径（set_throttled 的 on 分支写 1）
        if (this._render_host) this._render_host.set_throttled?.(false);

        // 预算/窗口变了，旧的缓存条目与已挂载页不再合规：清缓存 + 立刻驱逐超窗页，
        // 否则降档后常驻纹理仍按旧窗口留着，降档等于没生效。
        this._bitmap_cache_clear();
        // 池的裁剪必须**显式归还 backing store**：只把数组截短只是丢引用，
        // 纹理要等 GC。降档/关开关的语义是「现在就还」，不是「以后再说」。
        const release_pooled = (c) => {
            if (!c) return;
            c.__pooled = false;
            // 无条件写 0：backing store 的释放由「尺寸写入」触发，
            // 只在非零时才写会让一个已是 0 尺寸以外的画布漏掉（undefined 也一样）。
            c.width = 0;
            c.height = 0;
        };
        while (this._canvas_pool.length > this._canvas_pool_max) {
            // 用实例字段而不是 p.canvas_pool_max：极低配置会在上面覆盖上限，
            // 裁剪必须按**实际生效**的上限（开关关闭时两者相等，行为不变）。
            release_pooled(this._canvas_pool.pop());
        }
        // 字节上限在降档后可能也变小了（高内存关闭 / 换档）：按字节再裁一次。
        {
            let pooled_bytes = 0;
            for (const c of this._canvas_pool) pooled_bytes += (c.width || 0) * (c.height || 0) * 4;
            const temp_cap = typeof this._temp_canvas_pool_max_bytes === 'function'
                ? this._temp_canvas_pool_max_bytes()
                : (Number.isFinite(this._display_canvas_pool_max_bytes)
                    ? this._display_canvas_pool_max_bytes : 48 * 1024 * 1024);
            while (this._canvas_pool.length && pooled_bytes > temp_cap) {
                const c = this._canvas_pool.pop();
                pooled_bytes -= (c.width || 0) * (c.height || 0) * 4;
                release_pooled(c);
            }
        }
        // 显示画布池超编（降档）时立即裁掉：与位图缓存同理，留着等于降档没生效。
        while (this._display_canvas_pool.length > this._display_canvas_pool_max_count) {
            const c = this._display_canvas_pool.shift();
            this._display_canvas_pool_bytes -= c.width * c.height * 4;
            release_pooled(c);
        }
        while (this._display_canvas_pool_bytes > this._display_canvas_pool_max_bytes &&
               this._display_canvas_pool.length) {
            const c = this._display_canvas_pool.shift();
            this._display_canvas_pool_bytes -= c.width * c.height * 4;
            release_pooled(c);
        }
        if (this._display_canvas_pool_bytes < 0) this._display_canvas_pool_bytes = 0;
        // 冷备：上限归零（开关关闭/极低配置）或档位变化时整体归还；只是因高内存
        // 模式关闭等原因让上限变小时，从最旧开始裁到新上限以内（不得留着超预算）。
        if (this._display_canvas_spill?.length) {
            let spill_bytes = 0;
            for (const c of this._display_canvas_spill) spill_bytes += (c.width || 0) * (c.height || 0) * 4;
            if (this._display_canvas_spill_max_bytes === 0 || prev_tier !== name) {
                for (const c of this._display_canvas_spill) release_pooled(c);
                this._display_canvas_spill = [];
            } else {
                while (this._display_canvas_spill.length &&
                       spill_bytes > this._display_canvas_spill_max_bytes) {
                    const c = this._display_canvas_spill.shift();
                    spill_bytes -= (c.width || 0) * (c.height || 0) * 4;
                    release_pooled(c);
                }
            }
        }
        // 瓦片像素预算也可能变小：立即按新预算收敛（否则降档后旧瓦片继续常驻）。
        if (typeof this._enforce_canvas_budget === 'function') this._enforce_canvas_budget();
        if (this.is_open) {
            this._cleanup_hidden_page_gpu();      // 按新 keep 窗口立即回收
            this._invalidate_page_positions();    // 窗口变了，页盒坐标缓存作废
            this._dr_motion_dpr_until = 0;
            this._dr_arm_motion_upgrade();
            this._check_page_visibility();        // 可见页按新档位重渲染
        }
        console.log('[DocumentReader] 渲染档位 → ' + name +
            (this._high_memory_mode ? ' [高内存模式]' : '') +
            (this._extreme_low_spec
                ? ' [极低配置·内存优先' + (highMemory === true ? '，已忽略高内存模式' : '') + ']'
                : '') +
            ' (位图上限 ' + this._raster_max_dev_w + 'px, 缓存 ' +
            Math.round(this._bitmap_cache_max_bytes / 1048576) + 'MB)');
        // 压力测试生效摘要：只在该模式开启时输出，正常使用零噪音。数值全部取自
        // 本次实际写入的实例字段（不是档位表原值），记录的就是真正生效的预算；
        // 覆盖层 DPR 由控制器按当前视口夹取，和实际画布同源。
        if (pf > 1) {
            const mb = (v) => Math.round((v || 0) / 1048576) + 'MB';
            let overlay = '';
            try {
                const vw = window.innerWidth | 0;
                const vh = window.innerHeight | 0;
                if (_pressure_rc && typeof _pressure_rc.calc_overlay_dpr === 'function' && vw > 0 && vh > 0) {
                    overlay = ' · 覆盖层 ' + _pressure_rc.calc_overlay_dpr(1, { css_w: vw, css_h: vh }) + 'x';
                }
            } catch (_) {}
            console.info('[压力测试] 设备像素系数 ×' + pf +
                ' · 位图上限 ' + this._raster_max_dev_w + 'px' +
                ' · 运动 DPR 上限 ' + this._DR_MOTION_DPR_MAX +
                ' · 放大余量 ' + this._zoom_headroom +
                ' · L1 ' + mb(this._bitmap_cache_max_bytes) +
                ' · L2 ' + mb(this._bitmap_l2_max_bytes) +
                ' · 显示池 ' + mb(this._display_canvas_pool_max_bytes) +
                ' · 瓦片 ' + mb(this._canvas_budget_bytes) + overlay);
        }
        return name;
    },

    // ====== 纹理压力守卫（90% 清理 / 100% 关缓存） ======

    /**
     * 当前纹理占用：四项预算的实际使用量（瓦片按已挂载页 estimate 求和），
     * 另加两类「不在四项预算里、但同样常驻」的占用：
     *  - 活跃整页显示画布（2D 与零拷贝位图画布）：快滑时隐藏页的画布要等
     *    回收队列排空才归还，压力守卫看不到它们就会在高位「以为很空闲」；
     *  - 挂起提交/回贴快照持有的位图：手势期它们集中滞留，正是峰值本身。
     * 集合/方法缺失（局部测试）时按 0 计，逐项零回归。
     */
    _texture_pressure_usage() {
        let tiles = 0;
        for (const i of this._pages_with_tiles || []) {
            const tr = this.page_manager?.pages_list?.[i]?.tile_renderer;
            if (tr && typeof tr.estimate_bytes === 'function') {
                tiles += tr.estimate_bytes() || 0;
            }
        }
        let display = 0;
        const pages = this.page_manager?.pages_list;
        for (const i of this._live_canvas_pages || []) {
            const pd = pages?.[i];
            if (!pd) continue;
            const c = pd.pdf_canvas;
            if (c && c.width > 0 && c.height > 0) display += c.width * c.height * 4;
            const b = pd._dr_bmp_canvas;
            if (pd._dr_bmp_active === true && b && b.width > 0 && b.height > 0) {
                display += b.width * b.height * 4;
            }
        }
        const deferred = typeof this._dr_deferred_commit_bytes === 'function'
            ? (this._dr_deferred_commit_bytes() || 0) : 0;
        // GPU 侧盲区记账补全（2026-12-27 GPU 退出根因修复）：下面两项不在四项预算
        // 里、却同样常驻 GPU 共享内存。不把它们计入分子，70%/90% 阈值会在真实占用
        // 已是口径 2-3 倍时仍「以为很空闲」，守卫对真实压力失明。
        // 1) L2 在途编码画布：并发恒 1，但单块 4K 即 ~78MB（阅读器侧记账）。
        const l2_encode = this._bitmap_l2_encode_bytes || 0;
        // 2) 显示车道 temp 画布账本字节：旧实现只受数量闸 + 896MB 总闸，快滑孤儿
        //    积压可占数百 MB。经门面 lane_diag_snapshot 取回（framebuffer-stress
        //    DL1 契约：阅读器侧禁止直接摸车道内部）。采集失败按 0 计，零回归。
        let lane_temp = 0;
        try {
            const lane_snap = typeof this._render_host?.lane_diag_snapshot === 'function'
                ? this._render_host.lane_diag_snapshot() : null;
            lane_temp = lane_snap?.display?.temp_bytes || 0;
        } catch (_) { /* 门面缺失/异常按 0 */ }
        return (this._bitmap_cache_bytes || 0)
            + (this._bitmap_l2_bytes || 0)
            + (this._display_canvas_pool_bytes || 0)
            + tiles
            + display
            + deferred
            + l2_encode
            + lane_temp;
    },

    /**
     * 纹理压力分级（节流调用）。
     *
     * - <70%：正常。
     * - ≥70%：只清理可丢弃的缓存（空闲画布、L2、不可见 L1、窗口外页、预渲染/预取），
     *   不改任何上限。
     * - ≥90%：直接把缓存类上限压到最低（L2 关闭、L1 16MB、显示池一块）。
     * - <40% 才恢复：滞回，避免在阈值附近来回切。
     * - 快速滑动/缩放/尺寸变化期间一律不动缓存：此刻占用是运动峰值，
     *   刷新只会和渲染抢；停手后由 _dr_on_render_resume 强制补一次。
     *
     * **永不降低栅格化清晰度**（不碰 _raster_max_dev_w / 渲染 DPR）。
     *
     * @param {boolean} force 换档/测试时跳过节流（不跳过运动期让路）
     * @returns {number} 当前级别：0 正常 / 1 已清理 / 2 缓存已关闭
     */
    _check_texture_pressure(force = false) {
        const total = this._texture_budget_total_bytes || 0;
        if (!(total > 0)) return 0;
        const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        if (!force && now - (this._texture_pressure_at || 0) < 500) {
            return this._texture_pressure_level || 0;
        }
        // 先记时刻再清理：清理过程会再触发缓存操作，不能让它们递归进来。
        this._texture_pressure_at = now;
        const ratio = this._texture_pressure_usage() / total;
        // <40%：滞回复位（70% 起限制、90% 关缓存，回落必须留足间隔）。
        // 恢复次数用尽时 _apply 会拒绝，返回值必须如实反映仍处于关闭态。
        if (ratio < 0.4) {
            if (this._texture_pressure_level) this._apply_texture_pressure(0);
            return this._texture_pressure_level || 0;
        }
        // 运动期间不动缓存：快速滑动的占用是峰值，且刷新会和渲染抢主线程。
        // force 也不能绕过（这是硬规则）；停手后 _dr_on_render_resume 会补一次。
        if (this._dr_renders_paused?.() === true) {
            this._texture_pressure_deferred = true;
            return this._texture_pressure_level || 0;
        }
        this._texture_pressure_deferred = false;
        if (ratio < 0.7) return this._texture_pressure_level || 0;
        this._purge_texture_caches();
        if (ratio >= 0.9) this._apply_texture_pressure(2);
        else if ((this._texture_pressure_level || 0) < 1) this._texture_pressure_level = 1;
        return this._texture_pressure_level || 0;
    },

    /** 清理「过时」缓存：先动零正确性风险的那些，再动 L1。 */
    _purge_texture_caches() {
        if (this._texture_pressure_purging) return;
        this._texture_pressure_purging = true;
        try {
            // 1) 空闲显示画布 + 冷备。正在显示的画布不在池里；冷备只是「离场后
            //    马上又要用」的窗口，压力下没有保留价值。
            for (const arr of [this._display_canvas_pool, this._display_canvas_spill]) {
                if (!arr || !arr.length) continue;
                while (arr.length) {
                    const c = arr.pop();
                    if (arr === this._display_canvas_pool) {
                        this._display_canvas_pool_bytes -= (c.width * c.height * 4) || 0;
                    }
                    c.__pooled = false;
                    c.width = 0;
                    c.height = 0;
                }
            }
            if (!(this._display_canvas_pool_bytes > 0)) this._display_canvas_pool_bytes = 0;
            // 2) L2 压缩副本：纯回访加速，零正确性风险。
            this._bitmap_l2_clear?.();
            // 3) L1 正常淘汰：可见页/活动页永不驱逐，其余按占位/质量/LRU。
            this._bitmap_cache_evict?.();
            // 4) keep 窗口之外的隐藏页 GPU 资源。
            this._cleanup_hidden_page_gpu?.();
            // 5) 后台预渲染与缩略图预取让路。
            this._cancel_sidebar_thumb_prefetch?.();
            this._render_host?.cancel_queued_prerenders?.(new Set());
        } finally {
            this._texture_pressure_purging = false;
        }
    },

    /**
     * 切换压力级别。
     * 级别 2 只压「缓存类」上限，绝不碰栅格化 DPR；级别 0 从快照恢复。
     */
    _apply_texture_pressure(level) {
        const prev = this._texture_pressure_level || 0;
        if (level === prev) return;
        if (level === 0) {
            // 反复在「关缓存 / 开缓存」之间振荡，说明预算与真实占用不匹配：
            // 每次恢复都要重建缓存、下次又超，反而更容易出异常。恢复 3 次
            // 之后就不再开，本次档位配置内保持关闭（apply_perf_tier 会重置）。
            if ((this._texture_pressure_restarts || 0) >= 3) {
                if (!this._texture_pressure_restart_capped) {
                    this._texture_pressure_restart_capped = true;
                    console.warn('[DocumentReader] 缓存恢复已达 3 次上限，保持关闭');
                }
                return;
            }
            this._texture_pressure_restarts = (this._texture_pressure_restarts || 0) + 1;
            this._texture_pressure_level = 0;
            const snap = this._texture_pressure_snapshot;
            if (snap) for (const k of Object.keys(snap)) this[k] = snap[k];
            console.info('[DocumentReader] 纹理压力回落，恢复缓存预算');
            return;
        }
        this._texture_pressure_level = level;
        if (level < 2) {
            console.info('[DocumentReader] 纹理占用 >90%，已清理可丢弃缓存');
            return;
        }
        // 2：清理后仍超上限 → 关掉 L2，把 L1 / 显示池压到最低。
        this._bitmap_l2_max_bytes = 0;
        this._bitmap_l2_clear?.();
        this._bitmap_cache_max_bytes = Math.min(this._bitmap_cache_max_bytes || 0, 16 * 1024 * 1024);
        this._bitmap_cache_max_entries = Math.min(this._bitmap_cache_max_entries || 1, 2);
        this._bitmap_cache_evict?.();
        this._display_canvas_pool_max_bytes = 0;
        this._display_canvas_pool_max_count = 1;
        console.warn('[DocumentReader] 纹理占用清理后仍超上限，已关闭位图/L2 缓存');
    },
};

export function install_perf(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, perf_methods);
}
