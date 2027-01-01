/**
 * PDF 渲染专用线程（module worker）。
 *
 * 职责：接收宿主页投递的 PDF 字节流，在本线程独立完成「解析 → 栅格化」全流程，
 * 以 ImageBitmap（零拷贝 transfer）回传结果。主线程只保留参数守卫与画布换帧，
 * 滚动/缩放/预渲染期间的栅格化不再阻塞主线程。
 *
 * 注意：pdf.js 的 getDocument 会再派生自己的解析 worker（嵌套 worker）；
 * 嵌套 worker 不可用时 pdf.js 自动降级为「fake worker」在本线程解析——
 * 无论哪种情况，栅格化都发生在这里，主线程不受影响。
 *
 * 本线程无 UI 访问能力，严禁依赖 window/document；资源 URL 一律用
 * new URL(..., import.meta.url) 解析（基准 = 本文件所在目录 modules/pdf/）。
 */
import * as pdfjsLib from './pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;

// ===== 画布内存账本（严格显存管理：宁可失败，也绝不越过上限） =====
// 本线程的常驻画布有三类，全部计入同一本账：
//   1) 在途整页画布（一次 render 为显示分配的那一块）
//   2) 跨消息复用的整页画布池（self.__vp_render_canvas_pool）
//   3) pdf.js 经 WorkerCanvasFactory 申请的临时画布（透明组 / SMask / 平铺图案 /
//      网格渐变 / 图片重采样）—— 这一类过去完全没有字节上限，一个复杂的高分页
//      就能同时申请好几块整页 OffscreenCanvas，是渲染进程 OOM 的主因。
// 分配前先校验尺寸与账本，压力时先丢池，仍不够就抛结构化错误（可重试），
// 绝不再 new 一块。

// 单块画布的 Chromium 硬上限（单边 16384 设备像素、面积 2^28 设备像素）。
// 与 reader/constants.js 的 PDF_FB_MAX_DIM / PDF_FB_MAX_PIXELS 同源；worker 不
// import 阅读器模块，故独立声明，tests/render-pipeline-probe.mjs 交叉比对两处值。
const WORKER_CANVAS_MAX_DIM = 16384;
const WORKER_CANVAS_MAX_PIXELS = 268435456;

// 本线程全部常驻画布的字节上限。依据（全部是仓库已有的预算口径）：
//  - 单块画布的 Chromium 面积上限 2^28 px = 1 GiB（4 B/px）：任何**合法**的单页
//    都在这个值之内，账本必须容得下一块极限画布，否则会拒绝本来能画出的页面。
//  - 8K fit-width A4 整页 ≈ 7648×10822 ≈ 316 MiB；宿主在途上限 2 条 + 64 MiB
//    画布池已 ≈ 700 MiB，余下约 300 MiB 留给 pdf.js 的透明组/蒙版。
//  - 主线程一侧的常驻预算同量级：canvas_budget 192 MiB + 显示画布池 48 MiB +
//    L1 96 MiB + L2 48 MiB ≈ 384 MiB。渲染线程是加速层，不是第二个无界缓存。
// 单 worker 未配置时的兜底预算 = 全局口径（RENDER_LANE_GLOBAL_BUDGET.canvas_bytes，
// 2027-01-01 上调到 1152MB 与之保持恒等；生产恒按车道分摊值收紧，此值只是缺省）。
const WORKER_CANVAS_BUDGET_BYTES = 1152 * 1024 * 1024;
// pdf.js 同时持有的临时画布条数上限：字节账本管不住大量 1×1 小画布
// （每块还有对象与 2D context 的固定开销），条数必须单独封顶。
// 全局 20 画布口径（reader/constants.js）给预取 worker 静态分区 4：
// 整页画布池 1 + 在途整页 1（预取车道 _max_inflight=1）+ 临时画布 2。
// 车道预算（display 32 / prefetch 8）只能把这里进一步收紧，不能放大。
const WORKER_TEMP_CANVAS_MAX = 2;
// 字节闸满时的小额软放行阈值（与主线程 SOFT_TEMP_ADMIT_BYTES 同语义）。
const WORKER_SOFT_TEMP_ADMIT_BYTES = 4 * 1024 * 1024;
// 孤儿临时画布的最小存活时长（与主线程宿主 render-main-host.js 同口径）：
// 取消渲染掐断 pdf.js 算子流后，已 create 未 destroy 的记录成为永久孤儿；
// 活任务的画布毫秒级即用即毁，reset 复用会刷新 born_at，超过该时长未动的
// 记录在名额满时可安全回收。
const WORKER_TEMP_ORPHAN_MIN_AGE_MS = 5000;

// 已解析页对象（page_cache / measure_page_cache）的字节预算。
// 一个 PDFPageProxy 持有 operator list、字体、图像等，大小无法精确测量，故用
// 保守代理估算：固定基线 + 1x 整页位图字节（内容复杂度与页面像素同量级），
// 单页封顶。A4 约 9 MiB/页 → 24 页 ≈ 216 MiB，正好保住既有的 24 页窗口；
// 超大页面（工程图/海报）则按字节提前驱逐，而不是占满 24 条。
const WORKER_PARSED_CACHE_BUDGET_BYTES = 256 * 1024 * 1024;
const WORKER_PARSED_PAGE_BASE_BYTES = 1 * 1024 * 1024;
const WORKER_PARSED_PAGE_MAX_BYTES = 48 * 1024 * 1024;
// 近邻保留半径（页）：与阅读器的翻页/滚动窗口 ±NAV_PRERENDER_DISTANCE（10）同口径。
// 缓存只保留「当前页 ± 本半径」——那是确定会被用到的近期集合；更远的页是
// 「也许还会回来」的投机条目，一旦当前页走远就立即释放，而不是等 LRU 满。
const WORKER_NEAR_TERM_PAGE_RADIUS = 10;

// 合计上限 = 画布类 + 解析缓存类：任何时刻 worker 的账本总量都不得超过它。
const WORKER_TOTAL_BUDGET_BYTES = WORKER_CANVAS_BUDGET_BYTES + WORKER_PARSED_CACHE_BUDGET_BYTES;

// ===== 车道参数（双渲染 worker）=====
// 车道管理器在 open 消息里下发 memoryBudget：显示 / 预取两个 worker **分摊**
// 同一份全局预算（不是各拿一份）。本线程只接受**收紧**：
//   - 画布/解析上限永远不得超过上面声明的单 worker 常量；
//   - 每次 configure 只能往下调，不能把已经收紧的车道再放宽。
// 于是「两个 worker 的合计 ≤ 全局上限」由车道管理器的分摊常量保证，
// 而单个 worker 即便收到错误消息也无法越过全局口径。
const _LANE_DEFAULTS = Object.freeze({
    page_cache_max: 24,          // = 下方 PAGE_CACHE_MAX（模块求值后校准为同一常量）
    measure_cache_max: 2,        // = 下方 MEASURE_PAGE_CACHE_MAX
    near_term_radius: WORKER_NEAR_TERM_PAGE_RADIUS,
    temp_canvas_max: WORKER_TEMP_CANVAS_MAX,
    pool_max_entries: 1,
    pool_max_bytes: 32 * 1024 * 1024,
});

/** 结构化错误：单块画布超过 Chromium 硬上限（同参数重试永远不会成功）。 */
function _worker_too_large_error(width, height, used_bytes) {
    const err = new Error(`worker canvas too large: ${width}x${height}`);
    err.name = 'WorkerCanvasTooLargeError';
    err.code = 'worker-too-large';
    err.retryable = false;
    err.too_large = true;
    err.width = width;
    err.height = height;
    err.used_bytes = used_bytes;
    return err;
}

/** 结构化错误：画布账本已到上限（可重试：降分辨率或等其它页释放后再试）。 */
function _worker_memory_error(kind, need_bytes, used_bytes, cap_bytes) {
    const err = new Error(`worker canvas memory: ${kind} needs ${need_bytes}B, ${used_bytes}B in use, cap ${cap_bytes}B`);
    err.name = 'WorkerCanvasMemoryError';
    err.code = 'worker-memory';
    err.retryable = true;
    err.memory = true;
    err.kind = kind;
    err.need_bytes = need_bytes;
    err.used_bytes = used_bytes;
    err.cap_bytes = cap_bytes;
    return err;
}

/** 释放整页画布池（压力路径的第一步：池只是复用优化，不是正确性依赖）。 */
function _drop_render_canvas_pool() {
    const pool = self.__vp_render_canvas_pool;
    if (!pool) return 0;
    let freed = 0;
    for (const slot of pool.map.values()) {
        try { slot.canvas.width = 0; slot.canvas.height = 0; } catch (_) {}
        freed += slot.bytes | 0;
    }
    pool.map.clear();
    pool.bytes = 0;
    return freed;
}

function _create_worker_memory() {
    return {
        cap_bytes: WORKER_CANVAS_BUDGET_BYTES,
        parsed_cap_bytes: WORKER_PARSED_CACHE_BUDGET_BYTES,
        cap_total_bytes: WORKER_TOTAL_BUDGET_BYTES,
        max_dim: WORKER_CANVAS_MAX_DIM,
        max_px: WORKER_CANVAS_MAX_PIXELS,
        temp_max: WORKER_TEMP_CANVAS_MAX,
        parsed_page_base_bytes: WORKER_PARSED_PAGE_BASE_BYTES,
        parsed_page_max_bytes: WORKER_PARSED_PAGE_MAX_BYTES,
        near_term_radius: WORKER_NEAR_TERM_PAGE_RADIUS,
        // 车道可调项（默认 = 单 worker 口径；open 消息的 memoryBudget 只能收紧）。
        page_cache_max: _LANE_DEFAULTS.page_cache_max,
        measure_cache_max: _LANE_DEFAULTS.measure_cache_max,
        temp_max: _LANE_DEFAULTS.temp_canvas_max,
        pool_max_entries: _LANE_DEFAULTS.pool_max_entries,
        pool_max_bytes: _LANE_DEFAULTS.pool_max_bytes,
        // 账本字段：在途整页 + 临时画布（池的字节由 pool.bytes 唯一记账）。
        // temp_records 是真所有权表：每条对应一块真实存在的临时画布，
        // destroy/reset_document 都按它结算，不靠调用方传对数字。
        page_bytes: 0,
        temp_bytes: 0,
        temp_records: new Set(),
        peak_bytes: 0,
        peak_total_bytes: 0,
        rejected: 0,
        // 孤儿临时画布累计回收条数（诊断/取证用，不参与预算判定）
        temp_reclaims: 0,
        // 数量闸金丝雀化后的超限准入累计（诊断/取证用，不参与预算判定）
        temp_soft_overadmits: 0,
        _parsed_caches: null,
        get temp_count() { return this.temp_records.size; },

        pool_bytes() {
            const pool = self.__vp_render_canvas_pool;
            return pool ? Math.max(0, pool.bytes | 0) : 0;
        },
        canvas_bytes() {
            return this.page_bytes + this.temp_bytes + this.pool_bytes();
        },
        /** 把解析页缓存接进账本（它们是模块级 Map，创建晚于本对象）。 */
        bind_parsed_caches(...caches) {
            this._parsed_caches = caches.filter(Boolean);
        },
        /**
         * 应用车道管理器下发的预算（open 消息的 memoryBudget）。
         *
         * 只收紧不放大：任何一项都夹在单 worker 常量之内，且与当前值取小。
         * 两条 worker 的合计由车道管理器分摊保证（见 render-lanes.js）。
         * @returns {{cap_bytes:number, parsed_cap_bytes:number, cap_total_bytes:number}}
         */
        configure_budget(budget) {
            if (!budget || typeof budget !== 'object') return this.budget_report();
            const lower = (cur, max, v) => {
                const n = Math.floor(Number(v));
                if (!Number.isFinite(n) || n <= 0) return cur;
                return Math.min(cur, max, n);
            };
            this.cap_bytes = lower(this.cap_bytes, WORKER_CANVAS_BUDGET_BYTES, budget.canvas_bytes);
            this.parsed_cap_bytes = lower(this.parsed_cap_bytes,
                WORKER_PARSED_CACHE_BUDGET_BYTES, budget.parsed_bytes);
            this.cap_total_bytes = this.cap_bytes + this.parsed_cap_bytes;
            this.temp_max = lower(this.temp_max, WORKER_TEMP_CANVAS_MAX, budget.temp_canvas_max);
            this.near_term_radius = lower(this.near_term_radius,
                WORKER_NEAR_TERM_PAGE_RADIUS, budget.near_term_radius);
            this.page_cache_max = lower(this.page_cache_max,
                _LANE_DEFAULTS.page_cache_max, budget.page_cache_max);
            this.measure_cache_max = lower(this.measure_cache_max,
                _LANE_DEFAULTS.measure_cache_max, budget.measure_cache_max);
            this.pool_max_bytes = lower(this.pool_max_bytes,
                _LANE_DEFAULTS.pool_max_bytes, budget.pool_max_bytes);
            // 收紧后已超出的部分立刻裁掉：池是纯投机项，先丢它，再裁解析缓存。
            if (this.canvas_bytes() > this.cap_bytes) this.drop_pool();
            this.trim_parsed();
            return this.budget_report();
        },
        /** 当前生效预算（只读快照，供宿主/高压探针审计）。 */
        budget_report() {
            return {
                cap_bytes: this.cap_bytes,
                parsed_cap_bytes: this.parsed_cap_bytes,
                cap_total_bytes: this.cap_total_bytes,
                page_cache_max: this.page_cache_max,
                measure_cache_max: this.measure_cache_max,
                near_term_radius: this.near_term_radius,
                temp_max: this.temp_max,
                pool_max_entries: this.pool_max_entries,
                pool_max_bytes: this.pool_max_bytes,
            };
        },
        /** 解析页缓存字节：同一页对象可能同时在两个缓存里，按对象身份只算一次。 */
        parsed_bytes() {
            if (!this._parsed_caches) return 0;
            let bytes = 0;
            const seen = new Set();
            for (const cache of this._parsed_caches) {
                for (const page of cache.values()) {
                    if (seen.has(page)) continue;
                    seen.add(page);
                    bytes += page.__vp_parsed_bytes || 0;
                }
            }
            return bytes;
        },
        total_bytes() {
            return this.canvas_bytes() + this.parsed_bytes();
        },
        /** 保守估算一个已解析页对象的常驻字节（只估一次，结果记在页对象上）。 */
        estimate_page_bytes(page) {
            let px = 0;
            try {
                const vp = page?.getViewport?.({ scale: 1 });
                px = Math.max(0, Math.ceil(vp?.width || 0)) * Math.max(0, Math.ceil(vp?.height || 0));
            } catch (_) { px = 0; }
            return Math.min(this.parsed_page_max_bytes,
                this.parsed_page_base_bytes + px * 4);
        },
        /**
         * 只保留当前页 ± near_term_radius 的解析页：更远的是投机缓存
         * （「也许还会回来」），不是确定的近期复用，立即释放。
         * @returns {number} 释放的估算字节
         */
        prune_speculative(current_page_num, keep_page = null) {
            if (!this._parsed_caches || !Number.isFinite(current_page_num)) return 0;
            const radius = this.near_term_radius;
            let freed = 0;
            for (const cache of this._parsed_caches) {
                for (const [num, page] of [...cache]) {
                    if (page === keep_page) continue;
                    if (Math.abs(num - current_page_num) <= radius) continue;
                    cache.delete(num);
                    freed += page.__vp_parsed_bytes || 0;
                    const still_held = this._parsed_caches.some(c => c.get(num) === page);
                    if (!still_held) {
                        try { page.cleanup(); } catch (_) {}
                    }
                }
            }
            return freed;
        },
        /**
         * 把解析页缓存裁回上限（keep_page = 正在使用、不得驱逐的一页）。
         * Map 迭代序 = 插入序，_get_page 命中时会重插到尾部，故最旧者最先淘汰。
         * 与页缓存的条数上限互补：条数管「最多几条」，这里管「最多多少字节」。
         */
        trim_parsed(keep_page = null) {
            if (!this._parsed_caches) return 0;
            let freed = 0;
            for (;;) {
                if (this.parsed_bytes() <= this.parsed_cap_bytes &&
                    this.total_bytes() <= this.cap_total_bytes) break;
                let victim = null;
                for (const cache of this._parsed_caches) {
                    for (const [num, page] of cache) {
                        if (page === keep_page) continue;
                        victim = { cache, num, page };
                        break;
                    }
                    if (victim) break;
                }
                if (!victim) break;   // 只剩正在使用的那一页：单页豁免
                victim.cache.delete(victim.num);
                freed += victim.page.__vp_parsed_bytes || 0;
                // 同一页可能还被另一个缓存持有：那时 cleanup 会清掉对方正在用的
                // 解析结果（与 _cached_elsewhere 同一所有权规则）。
                const still_held = this._parsed_caches.some(
                    c => c.get(victim.num) === victim.page);
                if (!still_held) {
                    try { victim.page.cleanup(); } catch (_) {}
                }
            }
            return freed;
        },
        _note_peak() {
            const total = this.total_bytes();
            if (total > this.peak_total_bytes) this.peak_total_bytes = total;
            const canvas = this.canvas_bytes();
            if (canvas > this.peak_bytes) this.peak_bytes = canvas;
        },
        drop_pool() { return _drop_render_canvas_pool(); },
        check_size(width, height) {
            const w = Number(width) | 0, h = Number(height) | 0;
            if (!(w > 0) || !(h > 0) || w > this.max_dim || h > this.max_dim ||
                w * h > this.max_px) {
                throw _worker_too_large_error(w, h, this.total_bytes());
            }
        },
        reserve(kind, bytes) {
            const need = Math.max(0, bytes | 0);
            if (!need) return 0;
            // 压力时先丢投机项：整页画布池（纯复用）→ 解析页缓存最旧者 → 再判上限。
            if (this.canvas_bytes() + need > this.cap_bytes) this.drop_pool();
            if (this.total_bytes() + need > this.cap_total_bytes) this.trim_parsed();
            const canvas_used = this.canvas_bytes();
            const total_used = this.total_bytes();
            if (canvas_used + need > this.cap_bytes || total_used + need > this.cap_total_bytes) {
                this.rejected++;
                throw _worker_memory_error(kind, need, canvas_used, this.cap_bytes);
            }
            if (kind === 'page') this.page_bytes += need;
            else if (kind === 'temp') this.temp_bytes += need;
            this._note_peak();
            return need;
        },
        release(kind, bytes) {
            const n = Math.max(0, bytes | 0);
            if (!n) return;
            if (kind === 'page') this.page_bytes = Math.max(0, this.page_bytes - n);
            else if (kind === 'temp') this.temp_bytes = Math.max(0, this.temp_bytes - n);
        },
        admit_page(width, height) {
            this.check_size(width, height);
            const bytes = (Number(width) | 0) * (Number(height) | 0) * 4;
            this.reserve('page', bytes);
            return bytes;
        },
        release_page(bytes) { this.release('page', bytes); },
        admit_temp(width, height) {
            this.check_size(width, height);
            const bytes = (Number(width) | 0) * (Number(height) | 0) * 4;
            if (this.temp_records.size >= this.temp_max) {
                // 名额满：先回收取消渲染泄漏的孤儿（见 WORKER_TEMP_ORPHAN_MIN_AGE_MS）。
                this.reclaim_temp_orphans();
            }
            const count_full = this.temp_records.size >= this.temp_max;
            if (count_full && !(this.cap_bytes > 0)) {
                // 无字节预算兜底的旧调用方：保持结构化拒绝。
                this.rejected++;
                throw _worker_memory_error('temp-count', bytes, this.total_bytes(), this.cap_bytes);
            }
            // 数量闸金丝雀化（2027-01-01 真机 p22 worker-render 超时回退的根因）：
            // 有字节预算（cap_bytes）兜底时，2 名额的静态闸对「单渲染嵌套多级
            // 透明组」必然误杀——探针实测一页可同时持有 6 块全页级组画布。
            // 满员只回收 + 计量，任何尺寸放行；字节压力由 reserve 执法。
            if (count_full) this.temp_soft_overadmits++;
            try {
                this.reserve('temp', bytes);
            } catch (err) {
                // 小额软放行（与主线程 SOFT_TEMP_ADMIT_BYTES 同语义）：worker
                // 车道的 temp 申请几乎都 ≤4MB（缩略图/预渲染小页），cap 满时
                // 拒绝会掐断 pdf.js 同步算子流、级联泄漏同伴画布；1.2s×3 有界
                // 重试 + 5s 孤儿回收双重兜底。大额申请保持拒绝（真内存压力）。
                if (!(this.cap_bytes > 0) || bytes > WORKER_SOFT_TEMP_ADMIT_BYTES) {
                    throw err;
                }
                this.temp_bytes += bytes;
                this.temp_soft_overadmits++;
                this._note_peak();
            }
            const record = { canvas: null, bytes, born_at: performance.now() };
            this.temp_records.add(record);
            return record;
        },
        /** 回收老化孤儿记录：画布归零 + 扣账 + 出表。返回回收条数。 */
        reclaim_temp_orphans() {
            const now = performance.now();
            let reclaimed = 0;
            for (const record of [...this.temp_records]) {
                if (now - (record.born_at || 0) < WORKER_TEMP_ORPHAN_MIN_AGE_MS) continue;
                this.temp_records.delete(record);
                try {
                    if (record.canvas) { record.canvas.width = 0; record.canvas.height = 0; }
                } catch (_) {}
                this.release('temp', record.bytes);
                record.bytes = 0;
                record.canvas = null;
                reclaimed++;
            }
            if (reclaimed) this.temp_reclaims += reclaimed;
            return reclaimed;
        },
        resize_temp(record, new_bytes) {
            const next = Math.max(0, new_bytes | 0);
            if (!record) return;
            // reset 复用 = 活动信号：刷新出生时刻，孤儿回收不误伤活画布。
            record.born_at = performance.now();
            if (!this.temp_records.has(record)) {
                // 文档关闭后残留的画布又被 reset 复用：按新分配重新入账，
                // 绝不静默漏记（漏记 = 账本低于真实占用，上限形同虚设）。
                this.reserve('temp', next);
                record.bytes = next;
                this.temp_records.add(record);
                return;
            }
            const old = Math.max(0, record.bytes | 0);
            if (next > old) this.reserve('temp', next - old);
            else this.release('temp', old - next);
            record.bytes = next;
        },
        release_temp(record) {
            if (!record || !this.temp_records.delete(record)) return;
            this.release('temp', record.bytes);
            record.bytes = 0;
            record.canvas = null;
        },
        reset_document() {
            // 文档关闭：pdf.js 应当已 destroy 掉全部临时画布；仍残留的一并作废
            // （它们只属于这份文档，留着只会永久占用账本）。
            for (const record of this.temp_records) {
                try {
                    if (record.canvas) { record.canvas.width = 0; record.canvas.height = 0; }
                } catch (_) {}
                record.bytes = 0;
                record.canvas = null;
            }
            this.temp_records.clear();
            this.temp_bytes = 0;
            // 在途整页画布由渲染路径自己在 catch 里清零；这里先归零账本，
            // 它随后 release 会被 clamp 到 0，不会重复扣减。
            this.page_bytes = 0;
            this.drop_pool();
        },
    };
}

// 账本挂在 self 上：跨消息存活，且 onmessage 体内只经 self 访问，
// 不给那段可被单独切出执行的函数体引入新的模块级符号。
const _worker_memory = self.__vp_worker_memory || (self.__vp_worker_memory = _create_worker_memory());

// ===== 无 DOM 画布工厂（与 pdf.js 官方 Node 路径 NodeCanvasFactory 同构） =====
// pdf.js 渲染期会按需创建临时画布：平铺图案（TilingPattern）、网格渐变、
// 透明组（transparentCanvas）、SMask、图片重采样都调 canvasFactory.create()。
// 默认 DOMCanvasFactory 持有 globalThis.document——本线程无 document，
// 命中即抛 "Cannot read properties of undefined (reading 'createElement')"。
// 接口对齐 BaseCanvasFactory：create → {canvas, context}、reset、destroy。
// 注意：类定义必须在 BASE_OPTIONS 之前——BASE_OPTIONS 是顶层立即求值的
// const，初始化器按值引用类；放后面会触发 TDZ，worker 模块加载即崩。
class WorkerCanvasFactory {
    create(width, height) {
        // 先过账本（尺寸校验 + 字节预留），再碰画布：超限时一块 backing store 都不分配。
        const record = _worker_memory.admit_temp(width, height);
        try {
            const canvas = new OffscreenCanvas(width, height);
            const context = canvas.getContext('2d', { willReadFrequently: true });
            // 记账随画布走：reset 改尺寸、destroy 释放时都按这个 record 结算。
            record.canvas = canvas;
            canvas.__vp_memory_record = record;
            return { canvas, context };
        } catch (err) {
            // 构造/取 context 失败：预留必须归还，否则账本永久漏一块。
            _worker_memory.release_temp(record);
            throw err;
        }
    }

    reset(canvasAndContext, width, height) {
        if (!canvasAndContext?.canvas) throw new Error('Canvas is not specified');
        _worker_memory.check_size(width, height);
        const canvas = canvasAndContext.canvas;
        _worker_memory.resize_temp(canvas.__vp_memory_record, width * height * 4);
        canvas.width = width;
        canvas.height = height;
    }

    destroy(canvasAndContext) {
        if (!canvasAndContext?.canvas) throw new Error('Canvas is not specified');
        const canvas = canvasAndContext.canvas;
        const record = canvas.__vp_memory_record;
        canvas.width = 0;
        canvas.height = 0;
        canvas.__vp_memory_record = null;
        _worker_memory.release_temp(record);
        canvasAndContext.canvas = null;
        canvasAndContext.context = null;
    }

    // pdf.js 6.5.438 的 BaseCanvasFactory 接口方法。**必须实现**：
    // InternalRenderTask 在拿不到外部 canvasContext 时会走
    // `this._canvasContext || this.canvasFactory.getNoAlphaContext(this._canvas)`，
    // 缺这个方法直接抛 TypeError，整页渲染失败并回退主线程（真机踩过：
    // "缩略图渲染线程失败：this.canvasFactory.getNoAlphaContext is not a function"）。
    // 注意入参是 **canvas 元素**，不是 { canvas, context }。
    getNoAlphaContext(canvas) {
        if (!canvas) throw new Error('Canvas is not specified');
        return canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    }
}

// 无 DOM 滤镜工厂（同 pdf.js 的 NodeFilterFactory extends BaseFilterFactory）：
// 全部方法返回 "none"，亮度/挖空/alpha 滤镜按无滤镜路径绘制，不崩溃。
// 透明组的蒙版合成不依赖 DOM 滤镜（走 OffscreenCanvas 像素合成）。
class WorkerFilterFactory {
    addFilter() { return 'none'; }
    addHCMFilter() { return 'none'; }
    addAlphaFilter() { return 'none'; }
    addLuminosityFilter() { return 'none'; }
    addKnockoutFilter() { return 'none'; }
    addHighlightHCMFilter() { return 'none'; }
    addSelectionHCMFilter() { return 'none'; }
    addSelectionFilter() { return 'none'; }
    createSelectionStyle() { return null; }
    destroy() {}
}

// 与 main.js 主线程 getDocument 参数保持一致（字体/CMap 资源按本目录解析）。
//
// 字体策略（2026-12 改造）：worker 里也能用 DOM FontFace 了。
// 实测（dev-tools/fontface-worker-probe.js）：worker 有 FontFace 构造器 + FontFaceSet，
// new FontFace().load() 成功，OffscreenCanvas 用系统字体名 measureText 正常。
// pdf.js 的 FontLoader 只依赖 document.fonts（+ 少量 style 注入兜底），缺的只是 document。
// 因此我们造一个最小 document shim（见 _make_font_document_shim），让 pdf.js 走完整
// FontFace 路径 —— 于是"系统字体补全"不再需要把每页渲染赶回主线程（那是卡顿真凶）。
//
// 默认仍 disableFontFace:true（矢量路径，快）；仅当主线程因 fontSubstitution 检测到
// 未嵌入字体、开启系统字体补全时，open 消息带 useSystemFonts:true + disableFontFace:false，
// worker 用 shim 注册系统字体，保证特殊字符正确显示且不回主线程。
const _fontDocumentShim = (() => {
    // worker 里 self.fonts 可能不存在；FontFaceSet 构造器实测存在，自建一个兜底。
    let set = null;
    try {
        set = (typeof self !== 'undefined' && self.fonts)
            ? self.fonts
            : (typeof FontFaceSet !== 'undefined' ? new FontFaceSet() : null);
    } catch (_) {}
    const head = { append() {} };
    const styleSheet = { cssRules: [], insertRule() {} };
    return {
        fonts: set,                              // isFontLoadingAPISupported = !!document.fonts
        defaultView: { CSSStyleSheet: globalThis.CSSStyleSheet },
        createElement: () => ({
            sheet: styleSheet, remove() {},
            getElementsByTagName: () => [head],
        }),
        documentElement: { getElementsByTagName: () => [head] },
        adoptedStyleSheets: [],
    };
})();

const BASE_OPTIONS = {
    enableXfa: false,
    // 与主线程同口径：首屏到位后全量加载整份文档（见 AGENTS.md「PDF 全量加载」）。
    // 渲染线程也走 Range（BASE_OPTIONS 上层的 getDocument 传 disableStream:true），
    // disableAutoFetch:false 让它在首屏后把剩余 chunk 全部拉到本线程内存，
    // 翻页/滚动不再有按需 Range 的等待。
    disableAutoFetch: false,
    // Range 分片大小的**兜底默认**。真实值由主线程按文件大小算好后随 open 消息
    // 带过来（见下方 case 'open' 的 rangeChunkSize）；这里只能给保守值：
    // pdf.js 要求 contentLength > 2*rangeChunkSize，固定大值会让小文件直接打不开。
    rangeChunkSize: 64 * 1024,
    // 默认走矢量路径（无 DOM 依赖）；系统字体补全由 open 消息动态覆盖为 false。
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
    // 给 pdf.js FontLoader 用的最小 document shim（缺它则 FontFace 路径不可用）
    ownerDocument: _fontDocumentShim,
    standardFontDataUrl: new URL('./standard_fonts/', import.meta.url).href,
    cMapUrl: new URL('./cmaps/', import.meta.url).href,
    cMapPacked: true,
    // DeviceCMYK 缺 /N 时的兜底 ICC 配置：缺失时 CMYK 页颜色会偏色
    iccUrl: new URL('./iccs/', import.meta.url).href,
    // 扫描页 JBIG2/JPEG2000 走 WASM 解码器；缺失时 pdf.js 跳过图像 → 整页白屏。
    // 路径相对本文件，与主线程的 PDFJS_ASSETS_BASE + 'wasm/' 指向同一目录。
    wasmUrl: new URL('./wasm/', import.meta.url).href,
    // 必须显式开启：pdf.js 默认路径会读 document.baseURI 判断能否让解析 worker
    // 自行 fetch 资源，而本线程没有 document——不开的话 getDocument 直接抛
    // ReferenceError，open 失败后整条渲染线程被静默弃用（一直回退主线程）。
    useWorkerFetch: true,
    // 无 DOM 环境的画布/滤镜工厂（见上方类定义）。缺省时 pdf.js 用
    // DOMCanvasFactory（document.createElement）——凡命中临时画布的特性
    // （平铺图案/网格渐变/透明组/蒙版/图片重采样）整页崩溃回退主线程。
    CanvasFactory: WorkerCanvasFactory,
    FilterFactory: WorkerFilterFactory,
    verbosity: pdfjsLib.VerbosityLevel?.ERRORS ?? 0
};

let pdf_doc = null;
// reqId -> 渲染任务（支持按请求取消；force 重渲染/虚拟化卸载都会触发）
const render_tasks = new Map();

// pageNum -> PDFPageProxy 的小型 LRU：多指令并发下同页重复指令
// （档内缩放重渲染、被抢占后重排、位图缓存失效回源）直接复用已解析页对象，
// 免去重复 getPage 解析（每页 10~50ms，发生在渲染线程内但仍是总延迟）。
// 容量必须覆盖翻页预渲染窗口：NAV_PRERENDER_DISTANCE = 10 → 一次翻页邻域最多
// 21 个不同页（±10 加活动页）。容量小于窗口时，一轮窗口扫描会把整窗按 LRU 逐出
// （扫描顺序是近→远，最后留下的是最远页，最可能回翻的近页反而全被驱逐），
// 下一次翻页 20 页全部重新解析。真实文档实测（105MB / 908 页，dev-tools/perf-audit/
// probes/large-doc/real-page-cache.mjs）：容量 12 时 10 次翻页解析 210 次、14s；
// 容量 24 时 30 次、1.4s。每个条目是一个已解析页对象（含 operator list）。
//
// 保留策略（不只靠 LRU 容量）：只留「当前页 ± WORKER_NEAR_TERM_PAGE_RADIUS」，
// 更远的条目在下次取页时立即释放（prune_speculative）——那是「也许还会回来」的
// 投机占用，不是确定的近期复用。另有按字节的第二道上限（trim_parsed，见账本），
// 因此 24 条只是绝对容量，实际常驻由窗口与字节预算共同决定。
// 内存有界：仅在驱逐时 cleanup；页面有未完成渲染任务时 pdf.js 的
// cleanup() 是安全空操作（内部会跳过在用数据），驱逐竞态无害。
const page_cache = new Map();
const PAGE_CACHE_MAX = 24;
// 尺寸回填（measure 车道）专用的小缓存。后台回填会顺序访问整份文档的每一页
// （908 页主书 = 114 批 × 8 页）：若共用正文 LRU，每批都会把翻页预渲染窗口
// 逐出几页，用户此时翻页必然全部重新解析。measure 每页只访问一次，本来就不
// 需要大缓存；2 条足够吸收同页的重复测量，且与正文缓存互不干扰。
const measure_page_cache = new Map();
const MEASURE_PAGE_CACHE_MAX = 2;

// 车道参数以这两个常量为唯一来源（_LANE_DEFAULTS 里的初值只是占位：
// 账本对象创建早于这些常量，不能直接引用，否则 TDZ）。
_worker_memory.page_cache_max = PAGE_CACHE_MAX;
_worker_memory.measure_cache_max = MEASURE_PAGE_CACHE_MAX;

async function _get_page(num, cache = page_cache, max = _worker_memory.page_cache_max) {
    // 近邻保留策略：当前页 ± 窗口之外的一律视为投机缓存，先释放再取页。
    // 只修剪正文缓存：measure 车道有自己独立的小缓存，按测量页号去修剪会把
    // 用户正在看的翻页窗口整批驱逐（measure 是顺序扫全文档的回填）。
    // 字节上限对两条缓存一视同仁，由下面的 trim_parsed 兜底。
    if (cache === page_cache) _worker_memory.prune_speculative(num);
    let page = cache.get(num);
    if (page) {
        cache.delete(num);
        cache.set(num, page);
        return page;
    }
    page = await pdf_doc.getPage(num);
    // 保守字节估算（同一页对象只估一次）：解析页对象可能很大，只按条数封顶
    // 在「每页都很大的文档」上等于没有上限。
    if (!page.__vp_parsed_bytes) page.__vp_parsed_bytes = _worker_memory.estimate_page_bytes(page);
    cache.set(num, page);
    if (cache.size > max) {
        const oldest_num = cache.keys().next().value;
        const oldest = cache.get(oldest_num);
        cache.delete(oldest_num);
        // 所有权：pdf.js 对同一页号返回**同一个** PDFPageProxy，所以 measure 缓存
        // 与正文缓存可能持有同一个 proxy。cleanup() 会清空它的 operator list，
        // 在 measure 侧驱逐就等于把正文正在用的解析结果清掉（反之亦然）。
        // 只有没有任何其它缓存还持有它时才允许 cleanup；等另一侧驱逐时再清。
        if (!_cached_elsewhere(oldest, cache)) {
            try { oldest.cleanup(); } catch (_) {}
        }
    }
    // 字节上限（第二道）：条数没超但字节超了同样要驱逐；正在返回的这一页豁免。
    _worker_memory.trim_parsed(page);
    return page;
}

/** 该页对象是否还被另一个页缓存持有（两个缓存都只有常数条，线性比较可接受）。 */
function _cached_elsewhere(page, except) {
    for (const cache of [page_cache, measure_page_cache]) {
        if (cache === except) continue;
        for (const p of cache.values()) {
            if (p === page) return true;
        }
    }
    return false;
}

// 解析页缓存接进内存账本（它们声明在本文件后半段，账本对象先于它们存在）。
_worker_memory.bind_parsed_caches(page_cache, measure_page_cache);

self.onmessage = async (e) => {
    const msg = e?.data;
    // 响应发送的唯一出口：postMessage 同步抛错（transfer 失败 / 不可克隆）
    // 绝不能把异常抛回事件循环，也不能让请求槽位或账本悬着。
    // 失败时先补发一条**不带 transfer** 的等价错误（宿主据此释放槽位），
    // 再补一条结构化诊断；两者都失败就保持静默。
    const safe_post = (message, transfer, fallback) => {
        try {
            self.postMessage(message, transfer);
            return true;
        } catch (err) {
            const error = String((err && err.message) || err);
            if (fallback) {
                try { self.postMessage({ ...fallback, post_error: error }); } catch (_) {}
            }
            try {
                self.postMessage({
                    type: 'worker-fault',
                    kind: 'postMessage',
                    error,
                    dropped_type: message?.type || null,
                    req: message?.req ?? null,
                });
            } catch (_) { /* 连上报都失败：保持静默，绝不抛回事件循环 */ }
            return false;
        }
    };
    try {
        switch (msg?.type) {
            case 'open': {
                // 文档代号：close / 更新的 open 会把它推进。getDocument 可能很慢，
                // 期间用户关掉标签页或换文档时，迟到的结果绝不能把已关闭的文档
                // 「复活」装回去（否则字节与解析缓存一直留到下一次 open）。
                const my_gen = (self.__vp_doc_generation = (self.__vp_doc_generation || 0) + 1);
                // 车道预算（双渲染 worker）：只收紧、不放大，见 _create_worker_memory。
                if (msg.memoryBudget) _worker_memory.configure_budget(msg.memoryBudget);
                // 换文档：先销毁旧文档（释放其解析缓存与内部 worker 侧数据）
                page_cache.clear();
                measure_page_cache.clear();
                if (pdf_doc) {
                    try { await pdf_doc.destroy(); } catch (_) { /* 旧文档销毁失败不阻塞新文档 */ }
                    pdf_doc = null;
                    // 旧文档的临时画布/整页画布池随它一起作废：账本从零开始，
                    // 不把上一份文档的残留算到新文档头上。
                    if (self.__vp_worker_memory) self.__vp_worker_memory.reset_document();
                }
                // destroy 期间可能收到 close：已关闭就不要再解析一份注定被丢弃的文档。
                if ((self.__vp_doc_generation || 0) !== my_gen) {
                    safe_post({ type: 'open-error', id: msg.id, cancelled: true, error: 'open superseded' });
                    break;
                }
                // 阶段 B：优先 URL —— pdf.js 在本 worker 内按 Range 自取字节，
                // 不再把整份文件 transfer 进来（192MB 时这是一次全量拷贝）。
                // 老路径（_vpSourceBytes / getData）保留作回退。
                const open_options = {
                    ...BASE_OPTIONS,
                    // disableStream 让 pdf.js 主动取消首次全量流、改走 206 Range，
                    // 避免 Chromium ERR_CONTENT_LENGTH_MISMATCH（真机踩过）
                    // PDF.js 的 getUrlProp 对字符串 URL 会读 window.location ——
                    // worker 里没有 window，必须传 URL 对象（第一行 instanceof 直接返回）
                    ...(msg.url ? { url: new URL(msg.url), disableStream: true } : { data: msg.data }),
                    // 分片大小由主线程按文件大小算好后带过来（BASE_OPTIONS 里那个
                    // 固定值只是兜底）：pdf.js 要求 contentLength > 2*rangeChunkSize，
                    // 否则判定"不支持 Range"，文档根本打不开。
                    ...(Number(msg.chunkSize) > 0 ? { rangeChunkSize: Number(msg.chunkSize) } : {}),
                    // 系统字体补全：主线程检测到未嵌入字体时带 useSystemFonts:true，
                    // worker 用 _fontDocumentShim 走 FontFace 路径，特殊字符正确显示且
                    // 不必把渲染赶回主线程（这是"加载后点击/批注卡"的真凶）。
                    ...(msg.useSystemFonts === true ? {
                        useSystemFonts: true,
                        disableFontFace: false,
                        fontExtraProperties: true,
                    } : {})
                };
                // 预取车道按需 Range 加载（AGENTS.md「PDF 全量加载」的显式豁免）：
                // 预取只是加速层，拉整份文件等于双份内存 + 双份流请求。
                // 用赋值而不是字段字面量，是为了让 BASE_OPTIONS 的
                // disableAutoFetch:false 保持「渲染 worker 默认全量加载」的唯一声明；
                // 显示车道永远不带 onDemand，永远走全量。
                if (msg.onDemand === true) open_options.disableAutoFetch = true;
                const opened_doc = await pdfjsLib.getDocument(open_options).promise;
                if (my_gen !== (self.__vp_doc_generation || 0)) {
                    // 已被 close / 更新的 open 取代：释放刚打开的文档，绝不安装。
                    try { await opened_doc.destroy(); } catch (_) {}
                    safe_post({ type: 'open-error', id: msg.id, cancelled: true, error: 'open superseded' });
                    break;
                }
                pdf_doc = opened_doc;
                // 新文档：透明内容组配置随旧文档作废（下次 render 重新构造一份）。
                self.__vp_ocg_config = null;
                safe_post({ type: 'opened', id: msg.id, pages: pdf_doc.numPages }, undefined,
                    { type: 'open-error', id: msg.id, error: 'opened postMessage failed' });
                break;
            }

            case 'render': {
                const { req, pageNum, cssW, dpr, rotation } = msg;
                // 内存账本（模块加载时建立）。这里只经 self 访问：本函数体会被
                // tests/render-cancel-exec.mjs 单独切出执行，不能引入新的模块级符号。
                const memory = self.__vp_worker_memory;
                // 整页画布小池（挂在 worker 全局上跨消息存活）：transferToImageBitmap()
                // 只把位图移交出去，画布与 2D context 本身仍可复用，同尺寸连续页
                // （预渲染、缩放重渲染）不必每页重新分配整页 backing store。
                // 条数/字节双上限：整页画布很大，只按条数封顶在放大态仍会常驻数百 MB。
                // 只保留「下一帧同尺寸」这一种确定的近期复用：1 条、32 MiB（显示车道）
                // / 1 条、16 MiB（预取车道，由 memoryBudget 收紧）。
                // 两条只在尺寸交替时才有用，那是「也许」，按保留策略一律不占。
                // 任何内存压力下这个池第一个被丢弃（见 _drop_render_canvas_pool）。
                const pool = self.__vp_render_canvas_pool || (self.__vp_render_canvas_pool = {
                    map: new Map(), bytes: 0,
                    max_entries: memory?.pool_max_entries || 1,
                    max_bytes: memory?.pool_max_bytes || 32 * 1024 * 1024,
                });
                let admitted = 0;
                let slot = null;
                try {
                    if (!pdf_doc) throw new Error('render worker: document not open');
                    const page = await _get_page(pageNum);
                    // 取消可能落在 _get_page 与 render_tasks.set 之间（getPage 的
                    // await 让出了消息循环）：那时取消处理器在任务表里找不到任务，
                    // 只能记进 self.__vp_cancelled_reqs。这里补查一次：已取消的
                    // 请求绝不整页栅格化一个宿主已经关闭的结果。
                    if (self.__vp_cancelled_reqs?.delete(req)) {
                        safe_post({
                            type: 'render-error', req, cancelled: true, kind: 'cancelled',
                            tooLarge: false, memory: false, gpu: false, parse: false,
                            retryable: false, code: null, error: 'render cancelled before start'
                        });
                        break;
                    }
                    // 有效旋转 = 页面自己的 /Rotate + 用户旋转。**不能**只用 msg.rotation
                    // （主线程传的是 this._page_rotation，默认 0）——pdf.js 的
                    // getViewport({rotation = this.rotate}) 是「显式传值即覆盖」，
                    // 只传 0 会把 PDF 声明的 /Rotate 180 冲掉，那些页整页倒过来
                    // （真机：194 页语料 155 页 /Rotate 180 + 57 页 /Rotate 0，
                    // 正好对应"部分页面会倒、另一部分正常"）。与主线程
                    // _page_view_rot 同口径。
                    const rot = (((page.rotate | 0) + (rotation | 0)) % 360 + 360) % 360;
                    const base = page.getViewport({ scale: 1, rotation: rot });
                    const css_scale = cssW / base.width;
                    const viewport = page.getViewport({ scale: css_scale * dpr, rotation: rot });
                    const w = Math.max(1, Math.ceil(viewport.width));
                    const h = Math.max(1, Math.ceil(viewport.height));

                    // 尺寸/内存硬闸门在碰画布之前：超过 Chromium 单块上限的请求
                    // 永远画不出来（黑画布且不抛异常），超过账本上限的请求会把
                    // 渲染进程推向 OOM。两种都结构化拒绝，一块 backing store 都不分配。
                    if (memory) admitted = memory.admit_page(w, h);

                    // 复用整页画布（按尺寸池化）；未命中才新建
                    const ckey = w + 'x' + h;
                    slot = pool.map.get(ckey) || null;
                    if (slot) {
                        pool.map.delete(ckey);
                        pool.bytes -= slot.bytes;
                    } else {
                        const fresh = new OffscreenCanvas(w, h);
                        slot = {
                            canvas: fresh,
                            ctx: fresh.getContext('2d', { alpha: false }),
                            bytes: w * h * 4,
                        };
                    }
                    const canvas = slot.canvas;
                    const ctx = slot.ctx;
                    // transfer 之后画布位图已被重置，白底与变换必须每页重建
                    // （alpha:false 下不能依赖上一页的残留内容）。
                    if (typeof ctx.reset === 'function') ctx.reset();
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.fillStyle = '#fff';
                    ctx.fillRect(0, 0, w, h);

                    // 透明内容组配置：page.render 在不传 optionalContentConfigPromise
                    // 时会为**每一次渲染**新建一份 OptionalContentConfig（O(图层数)：
                    // 每层一个对象进 Map + 全量 MurmurHash）。本应用从不切换图层可见性，
                    // 配置在文档生命周期内不变，按文档只构造一次即可（pdf.js 官方
                    // viewer 也是建一次后传给每一页）。代价随图层数线性增长，普通文档
                    // 约 1µs/页，上千层的工程图纸约 0.5~1ms/页。
                    // 记在 self 上跨消息存活：本函数体会被探针单独切出执行，不能引用
                    // 新的模块级符号；open/close 负责复位。typeof 守卫只为那些只切出
                    // 本函数体、用最小 pdf_doc 桩的探针（真实 pdf_doc 永远有该方法）。
                    // 若将来支持切换图层可见性，必须在切换时把缓存复位。
                    let ocg_config = self.__vp_ocg_config;
                    if (!ocg_config && typeof pdf_doc.getOptionalContentConfig === 'function') {
                        ocg_config = pdf_doc.getOptionalContentConfig().catch((err) => {
                            if (self.__vp_ocg_config === ocg_config) self.__vp_ocg_config = null;
                            throw err;   // 与不缓存时同样的失败语义
                        });
                        ocg_config.catch(() => {});   // 无 render 消费时也不产生未处理 rejection
                        self.__vp_ocg_config = ocg_config;
                    }

                    const task = page.render({
                        canvasContext: ctx,
                        viewport,
                        annotationMode: 0,
                        ...(ocg_config ? { optionalContentConfigPromise: ocg_config } : {})
                    });
                    // cancel 消息 / close / pdfDoc.destroy() 都会 reject 该 promise。
                    // 创建后立刻挂 noop catch：即使下方 await 的 handler 尚未挂上，
                    // 取消也不会变成 "Uncaught (in promise)"；await 仍能收到异常，
                    // 走 catch 分支回 render-error(cancelled) 让宿主清理请求槽位。
                    const task_promise = task.promise;
                    task_promise.catch(() => {});
                    render_tasks.set(req, task);
                    await task_promise;
                    render_tasks.delete(req);

                    // transferToImageBitmap 可能失败（GPU 上下文丢失 / 纹理内存压力 /
                    // 位图构造失败）。失败时先试复制式 createImageBitmap：
                    // transfer 失败通常只发生在 GPU 侧的移交上，而画布内容在失败时
                    // 通常仍完整；复制路径走另一条构造，且画布不必被重置、可继续复用。
                    // 两者都失败才放弃：清空整池（池里全是 GPU 纹理，压力下留着只会
                    // 让下一页继续失败）、清零本画布、不回池，并回带尺寸的错误
                    // （日志里只有笼统的 construction failed 时无法判断是不是大页）。
                    let bitmap;
                    try {
                        bitmap = canvas.transferToImageBitmap();
                    } catch (e) {
                        bitmap = null;
                        if (typeof createImageBitmap === 'function') {
                            try { bitmap = await createImageBitmap(canvas); } catch (_) {}
                        }
                        if (!bitmap) {
                            for (const s2 of pool.map.values()) {
                                try { s2.canvas.width = 0; s2.canvas.height = 0; } catch (_) {}
                            }
                            pool.map.clear();
                            pool.bytes = 0;
                            try { canvas.width = 0; canvas.height = 0; } catch (_) {}
                            slot = null;
                            throw new Error(
                                `transferToImageBitmap failed (${w}x${h}): ${(e && e.message) || e}`);
                        }
                    }
                    // 先释放账本再入池：同一块位图不能在账本里被算两次
                    if (memory && admitted) { memory.release_page(admitted); admitted = 0; }
                    // 归还画布：同尺寸已有条目或超上限时直接释放 backing store
                    if (!pool.map.has(ckey) && pool.map.size < pool.max_entries &&
                        pool.bytes + slot.bytes <= pool.max_bytes) {
                        pool.map.set(ckey, slot);
                        pool.bytes += slot.bytes;
                    } else {
                        canvas.width = 0;
                        canvas.height = 0;
                    }
                    slot = null;
                    const sent = safe_post(
                        { type: 'render-done', req, width: w, height: h, pageW: base.width, pageH: base.height, bitmap },
                        [bitmap],
                        // 位图送不出去时也必须让宿主释放请求槽位（无 transfer 的纯对象）
                        {
                            type: 'render-error', req, cancelled: false, kind: 'other',
                            tooLarge: false, memory: false, parse: false, retryable: true,
                            code: 'worker-post-failed', error: 'render-done postMessage failed',
                        }
                    );
                    // postMessage 抛错 = transfer 没有发生：位图仍归本线程，必须显式
                    // 释放（ImageBitmap 不吃 GC 提示，漏一块就是永久常驻位图内存）。
                    if (!sent) { try { bitmap.close(); } catch (_) {} }
                    // 页对象留在 page_cache（LRU 驱逐时才 cleanup）：
                    // 同页重复指令直接复用，不重复解析
                } catch (err) {
                    render_tasks.delete(req);
                    // 取消/失败：不复用（在途任务可能还在写这块画布），立即释放
                    if (slot) {
                        try { slot.canvas.width = 0; slot.canvas.height = 0; } catch (_) {}
                        slot = null;
                    }
                    if (memory && admitted) { memory.release_page(admitted); admitted = 0; }
                    // 结构化分类：调用方按它决定「回退主线程 / 降分辨率重试 / 保留占位」。
                    // 取消语义保持不变（cancelled + RenderingCancelledException）。
                    const cancelled = err?.name === 'RenderingCancelledException';
                    const tooLarge = err?.code === 'worker-too-large';
                    const memoryErr = err?.code === 'worker-memory';
                    // GPU/上下文丢失：驱动重置后 Chromium 会抛 InvalidStateError、
                    // "context lost"，pdf.js 也可能包成 UnknownErrorException。归为
                    // 可重试的 gpu 类：调用方只降一次 DPR，绝不整页回主线程。
                    const gpuText = String(err?.name || '') + ' ' + String(err?.message || '');
                    const gpu = !cancelled && !tooLarge && !memoryErr &&
                        /context\s*(?:is\s*)?lost|lost\s*context|webglcontextlost|gpu|device\s*lost|driver\s*(?:reset|crash)/i.test(gpuText);
                    const parse = !cancelled && !tooLarge && !memoryErr && !gpu &&
                        ['InvalidPDFException', 'PasswordException', 'XRefParseException',
                            'FormatError', 'UnknownErrorException'].includes(err?.name);
                    safe_post({
                        type: 'render-error',
                        req,
                        cancelled,
                        kind: cancelled ? 'cancelled' : tooLarge ? 'tooLarge'
                            : memoryErr ? 'memory' : gpu ? 'gpu' : parse ? 'parse' : 'other',
                        tooLarge,
                        memory: memoryErr,
                        gpu,
                        parse,
                        retryable: memoryErr || gpu || err?.retryable === true,
                        code: err?.code || null,
                        error: String((err && err.message) || err)
                    });
                }
                break;
            }

            case 'measure': {
                // 只取页面尺寸（getViewport），不栅格化、不建画布 —— 用于导入后
                // 后台回填剩余页宽高比。比 getPage+getViewport 的主线程路径更省，
                // 且不占主线程；结果走低优先级队列，不抢占可见页渲染。
                const { req, pageNum, rotation } = msg;
                try {
                    if (!pdf_doc) throw new Error('measure worker: document not open');
                    // 走 measure 专用缓存：后台尺寸回填不得逐出正文 LRU（见上方说明）
                    const page = await _get_page(pageNum, measure_page_cache, MEASURE_PAGE_CACHE_MAX);
                    // 变量名不与渲染路径的 rot 重合：reader-rotation 守卫统计
                    // render-worker 中带 rotation 的 getViewport 恰好 2 处。
                    // 同样要加上 page.rotate：回填的宽高比必须与渲染路径一致，
                    // 否则页盒比例（进而 CSS 盒高）用的是另一套口径。
                    const measureRot = (((page.rotate | 0) + (rotation | 0)) % 360 + 360) % 360;
                    const base = page.getViewport({ scale: 1, rotation: measureRot });
                    safe_post({
                        type: 'measured', req,
                        width: base.width, height: base.height
                    }, undefined, { type: 'measure-error', req, error: 'measured postMessage failed' });
                } catch (err) {
                    safe_post({
                        type: 'measure-error', req,
                        error: String((err && err.message) || err)
                    });
                }
                break;
            }

            case 'cancel': {
                const task = render_tasks.get(msg.req);
                if (task) { try { task.cancel(); } catch (_) { /* 取消竞态无害 */ } }
                else {
                    // 任务尚未登记：请求正卡在 _get_page 的 await 上。记进有界的
                    // 「已取消」集合，render 分支在 page.render 之前补查并跳过。
                    const cancelled = self.__vp_cancelled_reqs
                        || (self.__vp_cancelled_reqs = new Set());
                    cancelled.add(msg.req);
                    // 有界：req id 单调递增、永不复用，最旧的条目不可能再被消费。
                    if (cancelled.size > 64) cancelled.delete(cancelled.values().next().value);
                }
                break;
            }

            case 'close': {
                // 作废仍在跑的 open：它稍后返回时不得把文档重新装回来。
                self.__vp_doc_generation = (self.__vp_doc_generation || 0) + 1;
                render_tasks.forEach(t => { try { t.cancel(); } catch (_) {} });
                render_tasks.clear();
                page_cache.clear();
                measure_page_cache.clear();
                // 透明内容组配置属于被关闭的文档：一并作废。
                self.__vp_ocg_config = null;
                // 画布池随文档关闭一起失效：池按尺寸复用、与文档无关，
                // 但关闭后继续常驻整页 backing store 没有意义。
                // 账本同时归零（残留的临时画布只属于这份文档）。
                if (self.__vp_worker_memory) self.__vp_worker_memory.reset_document();
                else _drop_render_canvas_pool();
                if (self.__vp_render_canvas_pool) self.__vp_render_canvas_pool = null;
                if (pdf_doc) {
                    // destroy() 返回 promise：同步 try/catch 兜不住异步拒绝，
                    // 漏出去会变成 unhandledrejection。
                    try { Promise.resolve(pdf_doc.destroy()).catch(() => {}); } catch (_) {}
                    pdf_doc = null;
                }
                break;
            }
        }
    } catch (err) {
        if (msg?.type === 'open') {
            safe_post({ type: 'open-error', id: msg.id, error: String((err && err.message) || err) });
        } else {
            safe_post({ type: 'fatal', error: String((err && err.message) || err) });
        }
    }
};

// ===== 全局兜底（release 也必须成立）=====
// 单条消息的异常已在 onmessage 内部按消息消化；这里兜住漏网的异步异常
// （pdf.js 内部回调、事件监听器里抛出的错误等）。只上报结构化诊断，
// 不退出、不 close、不终止线程：渲染线程必须继续服务后续请求。
// 真正不可恢复的状态（文档对象损坏）由文档层处理：destroy + 下一次 open
// 懒重开，进程始终存活。
function _report_worker_fault(kind, error) {
    try {
        self.postMessage({
            type: 'worker-fault',
            kind,
            error: String((error && error.message) || error || 'unknown'),
            stack: String((error && error.stack) || '').slice(0, 2000),
        });
    } catch (_) { /* 连上报都失败：保持静默，绝不抛回事件循环 */ }
}

self.addEventListener?.('error', (e) => {
    _report_worker_fault('error', e?.error || e?.message);
    // 抑制默认的控制台报告；worker 的运行时错误本就不会终止线程，
    // 这里保证即使平台语义变化也不因未处理而退出。
    e?.preventDefault?.();
});

self.addEventListener?.('unhandledrejection', (e) => {
    _report_worker_fault('unhandledrejection', e?.reason);
    e?.preventDefault?.();
});
