/**
 * 主线程渲染宿主（显示车道实现，与 PdfRenderWorkerHost 同门面 API）。
 *
 * 2026-12 合并：显示车道不再单独派生 render-worker 再解析同一份 PDF，而是直接
 * 复用主线程已经解析好的 PDFDocumentProxy，在主线程完成栅格化并产出 ImageBitmap。
 * 预取车道保持独立 worker 不变（render-worker-host.js）。
 *
 * 收益：打开文档时不再把整份 PDF 字节/解析结果再送进第二个 worker，省掉一份
 * 解析缓存与文档常驻内存；pdf.js 文档对象只有一份，页面/字体/透明组缓存共享。
 * 代价：可见页栅格化与主线程同线程——因此调用侧原有的手势期暂停、翻页分阶段
 * 窗口、并发槽位、提交挂起与占位防白屏门控继续生效；这里只负责与旧 worker 宿主
 * 相同的排队/合流/取消/字节与画布账本语义，保证调用方无需区分两条车道。
 *
 * 硬上限：整页离屏画布仍按 memory_budget.canvas_bytes 记账（与旧显示 worker 同一份
 * 总预算口径，2027-01 上调为 1024MiB），超过就结构化拒绝（worker-memory），
 * 绝不因为搬到主线程就放开。
 */

import {
    PDF_CANVAS_MAIN_MAX_COUNT,
    PDF_RENDER_DISPLAY_MAX_INFLIGHT,
    PDF_RENDER_SIDEBAR_MAX_INFLIGHT,
} from './reader/constants.js';

const MAX_CANVAS_DIM = 16384;
const MAX_CANVAS_PIXELS = 268435456;

/** 本宿主在主线程 16 个 PDF 画布名额里的临时画布分区（见 constants.js 注释）。
 * 名额是**金丝雀**：有字节硬闸（temp_byte_cap>0）时满员只触发孤儿回收+计量，
 * 任何尺寸放行（内存安全由字节闸兜底）；无字节闸的旧调用方保持结构化拒绝。 */
const MAIN_HOST_TEMP_CANVAS_MAX = 4;
/** 小额临时画布软性超限的准入上限：4MB ≈ 1K×1K RGBA，覆盖缩略图/蒙版/降采样
 * 链的典型尺寸；页尺寸的透明组画布（几十 MB）不在此列，仍走硬闸。 */
const SOFT_TEMP_ADMIT_BYTES = 4 * 1024 * 1024;
/** 在途整页离屏画布上限：页画布只在渲染在途期间存在（resolve 时即释放），
 * 真实并发模型 = 显示在途 2 + 缩略图在途 10（_drain_thumbs 无正文排队时放开到
 * 缩略图上限）——闸必须 ≥ 该和，否则缩略图车道（320x453 级申请 4/4 被拒）在
 * 侧边栏并发场景成批误杀（2027-01-01 高压探针实证）。内存由 canvas_bytes 总预算
 * 与 _max_inflight_bytes 字节闸兜底，此闸只防账本旁路。 */
const MAIN_HOST_PAGE_CANVAS_MAX =
    PDF_RENDER_DISPLAY_MAX_INFLIGHT + PDF_RENDER_SIDEBAR_MAX_INFLIGHT;

function _cancelled_error() {
    const err = new Error('main render cancelled');
    err.name = 'RenderingCancelledException';
    return err;
}

function _unavailable_error() {
    const err = new Error('main render host unavailable');
    err.name = 'WorkerUnavailableError';
    err.code = 'worker-unavailable';
    err.retryable = false;
    err.worker_unavailable = true;
    return err;
}

function _too_large_error(w, h) {
    const err = new Error(`main canvas too large: ${w}x${h}`);
    err.code = 'worker-too-large';
    err.too_large = true;
    return err;
}

function _memory_error(w, h, need, budget) {
    const err = new Error(`main canvas memory budget exceeded: ${w}x${h} needs ${need}, budget ${budget}`);
    err.code = 'worker-memory';
    err.memory = true;
    err.retryable = true;
    return err;
}

// 临时画布**数量**上限的专属报错：旧实现复用字节预算文案，真机日志里出现过
// 「1x1 needs 4, budget 939524096」——4 字节的 1×1 画布被 896MiB 预算拒绝，
// 误导排查方向（真实原因是 32 个名额被取消渲染泄漏的孤儿画布占满）。
// kind 对齐渲染 worker 侧的既有约定（render-worker.js 的 'temp-count' 子型）。
function _temp_count_error(w, h, need, size, max) {
    const err = new Error(`main temp canvas count limit: ${size}/${max} alive ` +
        `(request ${w}x${h} needs ${need}B; orphan reclaim found none)`);
    err.code = 'worker-memory';
    err.memory = true;
    err.temp_count = true;
    err.retryable = true;
    return err;
}

/** 在途整页离屏画布的数量闸（全局 20 画布口径的主线程分区，见 constants.js）。 */
function _page_count_error(w, h, need, size, max) {
    const err = new Error(`main page canvas count limit: ${size}/${max} alive ` +
        `(request ${w}x${h} needs ${need}B)`);
    err.code = 'worker-memory';
    err.memory = true;
    err.page_count = true;
    err.retryable = true;
    return err;
}

// 临时画布**字节**上限的专属报错（与 _temp_count_error 并列）：数量闸只认个数，
// 一块 8K 透明组画布与一块 1×1 同权；字节闸补上「总量」维度，防止 temp 在
// 总预算（1024MB）内无界膨胀（纹理压力记账盲区的主项）。
function _temp_byte_error(w, h, need, alive, cap) {
    const err = new Error(`main temp canvas byte cap: ${alive}/${cap}B alive ` +
        `(request ${w}x${h} needs ${need}B; orphan reclaim found none)`);
    err.code = 'worker-memory';
    err.memory = true;
    err.temp_byte = true;
    err.retryable = true;
    return err;
}

// 孤儿判定的最小存活时长：活任务的 create→destroy 在同一算子段内同步完成
// （毫秒级），存活超过 5 秒的临时画布记录几乎必然是取消/失败掐断算子流后
// 永远等不到 destroy 的孤儿。reset 复用会刷新 born_at（活动即非孤儿）。
const TEMP_ORPHAN_MIN_AGE_MS = 5000;

function _classify_render_error(err) {
    const cancelled = err?.name === 'RenderingCancelledException';
    const tooLarge = err?.code === 'worker-too-large' || err?.too_large === true;
    const memory = err?.code === 'worker-memory' || err?.memory === true;
    const gpuText = String(err?.name || '') + ' ' + String(err?.message || '');
    const gpu = !cancelled && !tooLarge && !memory &&
        /context\s*(?:is\s*)?lost|lost\s*context|webglcontextlost|gpu|device\s*lost|driver\s*(?:reset|crash)/i.test(gpuText);
    const parse = !cancelled && !tooLarge && !memory && !gpu &&
        ['InvalidPDFException', 'PasswordException', 'XRefParseException',
            'FormatError', 'UnknownErrorException'].includes(err?.name);
    const out = new Error(String((err && err.message) || err));
    out.name = cancelled ? 'RenderingCancelledException' : 'WorkerRenderError';
    out.kind = cancelled ? 'cancelled' : tooLarge ? 'tooLarge'
        : memory ? (err?.page_count === true ? 'page-count'
            : err?.temp_count === true ? 'temp-count'
                : err?.temp_byte === true ? 'temp-byte' : 'memory')
            : gpu ? 'gpu' : parse ? 'parse' : 'other';
    out.code = err?.code || (cancelled ? null : 'worker-' + out.kind);
    out.memory = memory;
    out.too_large = tooLarge;
    out.gpu = gpu;
    out.parse = parse;
    out.retryable = memory || gpu || err?.retryable === true;
    return out;
}

export class MainThreadRenderHost {
    /**
     * @param {object} [opts]
     * @param {string} [opts.lane]
     * @param {object} [opts.memory_budget]
     * @param {Function} [opts.on_state_change]
     */
    constructor(opts = {}) {
        this.available = true;
        this._lane = opts.lane || 'display';
        // 阅读器据此对主线程栅格化套用主线程安全像素上限（render.js）。
        this.is_main_thread = true;
        this._memory_budget = opts.memory_budget || null;
        this._on_state_change = typeof opts.on_state_change === 'function'
            ? opts.on_state_change : null;
        this._cur_doc = null;
        this._open_failed_doc = null;
        this._req_id = 0;
        this._queue = [];
        this._pending = new Map();
        this._inflight = new Map();
        this._by_page = new Map();
        // 全局渲染并发 ≤ 8 的显示车道分区（含侧边栏缩略图车道；见 constants.js）。
        this._max_inflight = Math.max(1, Math.min(2, PDF_RENDER_DISPLAY_MAX_INFLIGHT));
        this._max_inflight_bytes = 0;
        this._inflight_bytes = 0;
        this._prerender_queue_max = 24;
        this._prerender_max_inflight = 1;
        this._thumb_queue = [];
        this._thumb_max_inflight = Math.max(1, PDF_RENDER_SIDEBAR_MAX_INFLIGHT);
        this._measure_queue = [];
        this._measure_pending = new Map();
        this._measure_max_inflight = 2;
        this._measure_queue_max = 32;
        // 页面对象缓存：复用主线程 pdf.js 已经解析好的 PDFPageProxy。
        // 同一页重复渲染（缩放/回视）不再走 getPage。
        const page_cache_max = Number(this._memory_budget?.page_cache_max) || 24;
        this._page_cache_max = Math.max(1, page_cache_max);
        this._page_cache = new Map();
        // 整页离屏画布账本（与旧显示 worker 同口径；不随线程合并放宽）。
        const canvas_budget = Number(this._memory_budget?.canvas_bytes) || 0;
        this._canvas_budget_bytes = Math.max(0, canvas_budget);
        this._canvas_bytes = 0;
        this._active_canvases = new Set();
        this._admitted_pages = new Set();
        // pdf.js 整页渲染内部申请的临时画布（透明组 / SMask / 平铺图案等）同样
        // 计入同一本 canvas 账本：字节闸/总预算闸结构拒绝（真内存压力），
        // 数量闸在有字节硬闸时只作金丝雀（拒绝会级联泄漏同伴画布，见
        // _admit_temp 注释）。
        this._temp_records = new Map();
        // 数量闸取「车道预算、主线程分区、全局主线程名额」三者最小：预算只能
        // 收紧，不能借主线程合并突破 20 画布的全局口径。此闸为金丝雀——有
        // temp_byte_cap 字节硬闸兜底时满员只触发回收+计量（见 _admit_temp）。
        this._temp_max = Math.max(1, Math.min(
            Number(this._memory_budget?.temp_canvas_max) || 32,
            MAIN_HOST_TEMP_CANVAS_MAX,
            PDF_CANVAS_MAIN_MAX_COUNT));
        this._page_max = MAIN_HOST_PAGE_CANVAS_MAX;
        // 临时画布独立字节闸（见 RENDER_LANE_BUDGETS.display.temp_byte_cap）：
        // _temp_bytes 只记 temp，与整页画布共用的 _canvas_bytes（总预算）并联生效。
        // 旧实现 temp 只有数量闸 + 896MB 总闸（现 1024MB），快滑孤儿积压时可占到数百 MB 且
        // 纹理压力守卫看不见（GPU 共享内存盲区）。0 = 不设字节闸（兼容旧调用方）。
        this._temp_byte_cap = Math.max(0, Number(this._memory_budget?.temp_byte_cap) || 0);
        // 弹性上限（2027-01-01 用户口径）：存在未满足渲染需求（has_demand）时
        // 暂时扩到 burst——大页透明组/扫描件的 temp 合法峰值会超常态闸（真机
        // 二案 95.7/96MB 误杀 9MB 申请）；空闲时 temp 归零自动收回常态闸。
        // 0/缺省 = 无弹性（等于常态闸）。
        this._temp_byte_cap_burst = Math.max(
            this._temp_byte_cap,
            Number(this._memory_budget?.temp_byte_cap_burst) || 0);
        this._temp_bytes = 0;
        // 孤儿回收计量（取证快照与诊断日志用）：累计回收条数 + 最近回收时刻
        this._temp_reclaims = 0;
        this._temp_last_reclaim_at = 0;
        // 软性超限准入计量（诊断口径）：满员/超字节时放行的小额画布条数
        this._temp_soft_overadmits = 0;
        // 渲染任务时间窗口（reqId → {start, cancelled_at, end}）：孤儿回收的
        // 归属判据。取消会掐断算子流，窗口内已建未毁的画布才是真孤儿（永不再
        // 被绘制，可安全清零）；活窗口/未知来源的画布可能仍被 pdf.js 持有
        // （透明组/SMask 跨 chunk、回退车道渲染），清零会让后续 endDrawing 对
        // 零尺寸画布 drawImage 抛 InvalidStateError（2027-01 真机五案）。
        this._task_windows = new Map();
        this._wrapped_factory = null;
        this._ocg_config = null;
        this._ocg_doc = null;
        this._destroyed = false;
    }

    _notify_state(type) {
        if (!this._on_state_change) return;
        try {
            this._on_state_change({
                lane: this._lane,
                type,
                available: this.available,
                restarting: false,
            });
        } catch (_) {}
    }

    _is_thumb_lane(opts) {
        if (opts?.lane === 'thumb') return true;
        return typeof opts?.coalesce_key === 'string' && opts.coalesce_key.startsWith('thumb');
    }

    set_inflight_byte_cap(bytes) {
        const v = Number(bytes);
        const next = (Number.isFinite(v) && v > 0) ? v : 0;
        if (this._max_inflight_bytes === next) return;
        this._max_inflight_bytes = next;
        this._drain();
    }

    is_restarting() { return false; }

    has_demand() {
        return this._pending.size > 0 || this._inflight.size > 0 ||
            this._queue.length > 0 || this._thumb_queue.length > 0 ||
            this._measure_pending.size > 0 || this._measure_queue.length > 0;
    }

    can_dispatch() {
        return this._inflight.size < this._max_inflight && this._queue.length > 0;
    }

    /** 测量车道是否还有可派发余量：只数已派发的（队列项也在等待表里）。 */
    _measure_can_dispatch() {
        const queued = this._measure_queue.length;
        return queued > 0 &&
            this._measure_pending.size - queued < this._measure_max_inflight;
    }

    can_dispatch_measure() {
        return this._measure_can_dispatch() &&
            this._inflight.size === 0 && this._queue.length === 0 &&
            this._thumb_queue.length === 0;
    }

    inflight_memory_report() {
        return {
            bytes: this._inflight_bytes,
            cap: this._max_inflight_bytes,
            count: this._inflight.size,
        };
    }

    has_document(pdfDoc) {
        return !!(pdfDoc && this.available && this._cur_doc === pdfDoc);
    }

    has_page_request(pageNum) {
        return this._by_page.has(pageNum) || this._by_page.has('thumb:' + pageNum);
    }

    /** 主线程已持有解析好的文档：立即就绪，零拷贝、零重启。 */
    ensure_document(pdfDoc) {
        if (!this.available || !pdfDoc) return Promise.resolve(false);
        if (this._cur_doc === pdfDoc) return Promise.resolve(true);
        this.close_document(false);
        this._cur_doc = pdfDoc;
        this._open_failed_doc = null;
        this._install_canvas_factory(pdfDoc);
        this._notify_state('opened');
        return Promise.resolve(true);
    }

    /**
     * pdf.js 渲染内部的临时画布取自 doc._transport.canvasFactory。包一层把它们的
     * 数量与字节也记入本宿主账本（与旧显示 worker 的 temp_canvas_max 同口径）；
     * 文档关闭时恢复原工厂。
     *
     * ⚠️ 账本键必须是 **canvas 对象** 而非 create 返回的 entry 对象：pdf.js 6.x
     * 的 endGroup（透明组合成）会构造全新的 `{canvas, context}` 包装对象调
     * destroy（min 源 `this.canvasFactory.destroy({canvas: n.canvas, context: n})`），
     * 按 entry 身份记账永远查不到 → 每渲染一页含透明组的内容就永久泄漏一笔
     * ~30MB 的记账（真实画布已被 orig.destroy 归零释放，只有账没销）。真机
     * 2027-01-01 两次事故（95.7/96MB、170/192MB alive + orphan reclaim found none）
     * 的账面数字都是这个泄漏堆出来的假象——连续滚动时每页 +30MB 伪造在账，
     * 5s 孤儿回收窗口内大量记录全是「<5s 的假活」。探针取证（probes/scripts/
     * temp-byte-real-pdf.mjs，139 页扫描版教科书）：entry 键残余 331MB/68 条，
     * canvas 键残余 0。
     */
    static _temp_key(entry) {
        return (entry && entry.canvas) ? entry.canvas : entry;
    }

    _install_canvas_factory(doc) {
        this._restore_canvas_factory();
        const transport = doc && doc._transport;
        const orig = transport && transport.canvasFactory;
        if (!orig || typeof orig.create !== 'function') return;
        const host = this;
        const wrapper = {
            create(width, height) {
                const rec = host._admit_temp(width, height);
                let entry = null;
                try {
                    entry = orig.create(width, height);
                } catch (err) {
                    host._release_temp(rec);
                    throw err;
                }
                const key = host.constructor._temp_key(entry);
                host._temp_records.set(key, rec);
                rec.canvas = key || null;
                return entry;
            },
            reset(entry, width, height) {
                host._check_size(width, height);
                const rec = host._temp_records.get(host.constructor._temp_key(entry));
                if (rec) host._resize_temp(rec, width, height);
                return orig.reset(entry, width, height);
            },
            destroy(entry) {
                const key = host.constructor._temp_key(entry);
                const rec = host._temp_records.get(key);
                if (rec) {
                    host._temp_records.delete(key);
                    host._release_temp(rec);
                }
                return orig.destroy(entry);
            },
            getNoAlphaContext(canvas) {
                return orig.getNoAlphaContext(canvas);
            },
        };
        transport.canvasFactory = wrapper;
        this._wrapped_factory = { transport, original: orig, wrapper };
    }

    _restore_canvas_factory() {
        const w = this._wrapped_factory;
        this._wrapped_factory = null;
        if (!w) return;
        try {
            if (w.transport.canvasFactory === w.wrapper) w.transport.canvasFactory = w.original;
        } catch (_) {}
    }

    _release_inflight_bytes(p) {
        const bytes = Math.max(0, p?.bytes | 0);
        if (bytes) this._inflight_bytes = Math.max(0, this._inflight_bytes - bytes);
    }

    _byte_gate_blocked(est_bytes) {
        return this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
            this._inflight_bytes + (est_bytes || 0) > this._max_inflight_bytes;
    }

    /* ===== 整页离屏画布 + 临时画布账本 ===== */

    _check_size(w, h) {
        const width = Number(w) | 0, height = Number(h) | 0;
        if (!(width > 0) || !(height > 0) || width > MAX_CANVAS_DIM ||
            height > MAX_CANVAS_DIM || width * height > MAX_CANVAS_PIXELS) {
            throw _too_large_error(width, height);
        }
    }

    _admit_page(w, h) {
        this._check_size(w, h);
        const bytes = w * h * 4;
        // 数量闸先于字节闸：在途整页画布同时受「最多几页在渲染」与全局画布
        // 名额约束。正常路径由 _max_inflight 兜住，这里防账本被旁路写穿。
        if (this._admitted_pages.size >= this._page_max) {
            throw _page_count_error(w, h, bytes, this._admitted_pages.size, this._page_max);
        }
        if (this._canvas_budget_bytes > 0 &&
            this._canvas_bytes + bytes > this._canvas_budget_bytes) {
            throw _memory_error(w, h, bytes, this._canvas_budget_bytes);
        }
        this._canvas_bytes += bytes;
        const rec = { bytes };
        this._admitted_pages.add(rec);
        return rec;
    }

    _release_page(rec) {
        if (!rec) return;
        if (!this._admitted_pages.delete(rec)) return;
        this._canvas_bytes = Math.max(0, this._canvas_bytes - (rec.bytes | 0));
        rec.bytes = 0;
    }

    _admit_temp(w, h) {
        this._check_size(w, h);
        const width = Number(w) | 0, height = Number(h) | 0;
        const bytes = width * height * 4;
        // 数量闸：名额满先回收孤儿（取消渲染掐断 pdf.js 算子流后已 create 未
        // destroy 的临时画布成为永久孤儿——快滑合流、抢占、预渲染取消每天都在
        // 产生孤儿，账本只增不减。回收判据只认「太老」，活任务画布毫秒级即毁）。
        const byte_guarded = this._temp_byte_cap > 0;
        // 字节闸生效值：有未满足渲染需求（排队/在途/缩略图/测量等待）时用弹性
        // 上限（且整个闸降级为金丝雀，见下方注释 2），空闲时收回常态闸执法。
        const byte_limit_demand = this.has_demand();
        const byte_limit = byte_limit_demand
            ? this._temp_byte_cap_burst : this._temp_byte_cap;
        let count_full = false;
        if (this._temp_records.size >= this._temp_max) {
            this._reclaim_temp_orphans();
            count_full = this._temp_records.size >= this._temp_max;
        }
        // 字节闸：超限先回收孤儿，仍超再判定拒绝。
        let byte_full = false;
        if (byte_guarded && this._temp_bytes + bytes > byte_limit) {
            this._reclaim_temp_orphans();
            byte_full = this._temp_bytes + bytes > byte_limit;
        }
        // 总预算闸：满也先回收孤儿（temp 记录是 _canvas_bytes 的组成部分）。
        let budget_full = false;
        if (this._canvas_budget_bytes > 0 &&
            this._canvas_bytes + bytes > this._canvas_budget_bytes) {
            this._reclaim_temp_orphans();
            budget_full = this._canvas_bytes + bytes > this._canvas_budget_bytes;
        }
        // 软性超限准入（2027-01 三起真机事故的最终形状）：
        //  1) 有字节硬闸（temp_byte_cap>0）时数量闸**纯金丝雀**——满员只触发
        //     回收 + 计量，任何尺寸放行。4 名额的静态分摊 vs 最高 ~17 并发渲染
        //     （2 正文 + 10 缩略图 + 侧边栏/阅读器回退旁路）根本罩不住，且
        //     透明组/SMask 可跨 chunk 合法持有 temp、回退渲染不经宿主并发记账，
        //     在账记录远超并发模型（真机二案：35418312B 的 2502x3539 大页在
        //     29/4 满员下被 4MB 软阈值误杀）。任何静态尺寸阈值都会误杀大页，
        //     内存安全由字节闸与总预算（1024MB）兜底，数量闸只留金丝雀职责。
        //  2) **有渲染需求时字节闸同样纯金丝雀**（四案：169/192MB alive 拒绝
        //     38.7MB 的 2616x3700 SMask 烘焙画布）：弹性放开并发后，2 个大页
        //     显示渲染各自合法持有 scratch/烘焙/组画布（探针实测单渲染峰值
        //     122.5MB），任何静态字节阈值都会继续被误杀。temp 画布是瞬态的
        //     （渲染结束即毁、真实画布经 canvas 键记账正确出账），需求期拒绝
        //     的代价（掐断算子流 → 级联泄漏同伴画布）远大于放行的代价；真内存
        //     压力由总预算闸（1024MB，始终执法）+ 5s 孤儿回收双重收口。
        //     空闲期字节闸（96MB）照常执法防泄漏。
        //  3) 空闲满员/超限时 ≤ SOFT_TEMP_ADMIT_BYTES 的小额申请一律放行：
        //     pdf.js 6.x 同步算子段内的拒绝会掐断算子流、泄漏同一 paint 调用里
        //     先前已建的同伴画布，连拒即级联 wedge（一案：43KB 的 102x107 缩略图
        //     申请被 4/4 alive 拒绝后缩略图成批永久空白）；小额超额远小于拒绝
        //     的代价。
        //  4) 无字节闸的旧调用方（temp_byte_cap=0）保持原硬闸语义（无兜底不放开）；
        //     总预算闸满时大额申请仍结构化拒绝——那是真内存压力，有界重试 +
        //     孤儿回收兜底。
        const soft_admissible = byte_guarded && (byte_limit_demand || bytes <= SOFT_TEMP_ADMIT_BYTES);
        if (count_full && !byte_guarded) {
            throw _temp_count_error(width, height, bytes, this._temp_records.size, this._temp_max);
        }
        if (byte_full && !soft_admissible) {
            throw _temp_byte_error(width, height, bytes, this._temp_bytes, byte_limit);
        }
        if (budget_full && !soft_admissible) {
            throw _memory_error(width, height, bytes, this._canvas_budget_bytes);
        }
        if (count_full || byte_full || budget_full) {
            this._temp_soft_overadmits++;
        }
        this._canvas_bytes += bytes;
        this._temp_bytes += bytes;
        return { bytes, canvas: null, born_at: performance.now() };
    }

    /**
     * 回收孤儿临时画布记录（存活超过 TEMP_ORPHAN_MIN_AGE_MS 且未被 destroy）。
     * **两级处置（2027-01 真机五案后修正）**：
     *  - 出生在**已取消任务窗口内**（cancel_at ≥ born_at）→ 真孤儿：取消掐断了
     *    算子流，画布永不再被绘制 → 清零 + 扣账 + 出表（确定性释放保留）；
     *  - 其余（活任务窗口内 / 未知来源，如回退车道渲染）→ **只出账不清零**：
     *    大页渲染可合法超过 5 秒（弹性并发 + 6 倍放大页实测），按年龄清零会把
     *    pdf.js 仍持有的透明组/SMask 画布变成零尺寸，后续 endDrawing 对它
     *    drawImage 抛 InvalidStateError 且渲染被腐蚀；backing store 交给 GC
     *    最终释放（账本引用已解除，不再钉住内存）。
     * @returns {number} 回收条数
     */
    _reclaim_temp_orphans() {
        const now = performance.now();
        let reclaimed = 0;
        for (const [entry, rec] of [...this._temp_records]) {
            if (now - (rec.born_at || 0) < TEMP_ORPHAN_MIN_AGE_MS) continue;
            this._temp_records.delete(entry);
            if (this._born_in_cancelled_window(rec.born_at || 0)) {
                try {
                    if (rec.canvas) { rec.canvas.width = 0; rec.canvas.height = 0; }
                } catch (_) {}
            }
            this._release_temp(rec);
            reclaimed++;
        }
        if (reclaimed) {
            this._temp_reclaims += reclaimed;
            this._temp_last_reclaim_at = now;
        }
        this._prune_task_windows(now);
        return reclaimed;
    }

    /** 画布是否出生在某个「已取消」任务的窗口内（取消时刻 ≥ 出生时刻）——
     * 只有这种画布能确定算子流已被掐断、永不再被绘制，可安全清零。 */
    _born_in_cancelled_window(born_at) {
        for (const win of this._task_windows.values()) {
            if (win.cancelled_at && win.start <= born_at && born_at <= win.cancelled_at) return true;
        }
        return false;
    }

    /** 窗口表防膨胀：已结束且超过保留期的窗口移除（超过期后再出现的画布
     * 只能走「未知来源」分支，只出账不清零，语义不变）。 */
    _prune_task_windows(now) {
        if (this._task_windows.size <= 64) return;
        for (const [id, win] of this._task_windows) {
            if (win.end && now - win.end > 120000) this._task_windows.delete(id);
        }
    }

    _release_temp(rec) {
        if (!rec) return;
        const bytes = Math.max(0, rec.bytes | 0);
        rec.bytes = 0;
        rec.entry = null;
        rec.canvas = null;
        if (bytes) {
            this._canvas_bytes = Math.max(0, this._canvas_bytes - bytes);
            this._temp_bytes = Math.max(0, this._temp_bytes - bytes);
        }
    }

    _resize_temp(rec, w, h) {
        const next = (Number(w) | 0) * (Number(h) | 0) * 4;
        // reset 复用 = 活动信号：刷新出生时刻，活任务反复 reset 的画布不会被
        // 孤儿回收误伤（回收判据只看「多久没动静」）。
        rec.born_at = performance.now();
        if (next > rec.bytes) {
            const add = next - rec.bytes;
            if (this._canvas_budget_bytes > 0 &&
                this._canvas_bytes + add > this._canvas_budget_bytes) {
                throw _memory_error(w, h, next, this._canvas_budget_bytes);
            }
            this._canvas_bytes += add;
            this._temp_bytes += add;
        } else if (next < rec.bytes) {
            const sub = rec.bytes - next;
            this._canvas_bytes = Math.max(0, this._canvas_bytes - sub);
            this._temp_bytes = Math.max(0, this._temp_bytes - sub);
        }
        rec.bytes = next;
    }

    _zero_canvas(canvas) {
        if (!canvas) return;
        this._active_canvases.delete(canvas);
        try { canvas.width = 0; canvas.height = 0; } catch (_) {}
    }

    /* ===== 队列入口 ===== */

    render(pageNum, cssW, dpr, is_prerender = false, rotation = 0, opts = {}) {
        if (!this.available || this._destroyed) {
            return Promise.reject(_unavailable_error());
        }
        if (!this._cur_doc) {
            return Promise.reject(new Error('main render: document not open'));
        }
        const is_thumb = this._is_thumb_lane(opts);
        const key = opts.coalesce_key
            ? `${opts.coalesce_key}:${pageNum}`
            : (is_thumb ? `thumb:${pageNum}` : pageNum);
        const promise = new Promise((resolve, reject) => {
            const reqId = ++this._req_id;
            const est_bytes = Math.max(0, Number(opts?.est_bytes) | 0);
            const raw_seq = Number(opts?.render_seq);
            const seq = Number.isFinite(raw_seq) ? raw_seq : null;
            const item = {
                reqId, pageNum, cssW, dpr, is_prerender, rotation, key, est_bytes, seq,
                // 渐进帧由调用方按可见性/状态门控后注入（仅活动页空白首次渲染）；
                // 回调随条目生命周期释放，不进持久化结构。
                partial_frames: opts.partial_frames === true &&
                    typeof opts.on_partial_frame === 'function',
                on_partial_frame: opts.on_partial_frame,
            };

            const prev_id = this._by_page.get(key);
            let coalesced_inflight_id = null;
            if (prev_id != null) {
                const prev_meta = this._pending.get(prev_id) || this._inflight.get(prev_id);
                if (seq != null && prev_meta?.seq != null && prev_meta.seq > seq) {
                    reject(_cancelled_error());
                    return;
                }
                const main_i = this._queue.findIndex(it => it.reqId === prev_id);
                const thumb_i = main_i >= 0 ? -1 : this._thumb_queue.findIndex(it => it.reqId === prev_id);
                if (main_i >= 0) this._queue.splice(main_i, 1);
                else if (thumb_i >= 0) this._thumb_queue.splice(thumb_i, 1);
                if (main_i >= 0 || thumb_i >= 0) {
                    const pp = this._pending.get(prev_id);
                    if (pp) {
                        this._pending.delete(prev_id);
                        pp.reject(_cancelled_error());
                    }
                } else if (this._inflight.has(prev_id)) {
                    this._cancel_inflight(prev_id, false);
                    coalesced_inflight_id = prev_id;
                }
            }

            const byte_blocked = !is_thumb && !is_prerender && this._byte_gate_blocked(est_bytes);

            const cap_queue = is_thumb ? this._thumb_queue : this._queue;
            if (is_prerender || is_thumb) {
                const limit = is_thumb ? this._thumb_max_inflight * 2 : this._prerender_queue_max;
                let count = 0, oldest = null;
                for (const it of cap_queue) {
                    if (!is_thumb && !it.is_prerender) continue;
                    count++;
                    if (!oldest) oldest = it;
                }
                if (count >= limit && oldest) {
                    if (!is_thumb && this._lane === 'prefetch') {
                        reject(_cancelled_error());
                        return;
                    }
                    const oi = cap_queue.indexOf(oldest);
                    if (oi >= 0) cap_queue.splice(oi, 1);
                    const op = this._pending.get(oldest.reqId);
                    this._pending.delete(oldest.reqId);
                    if (this._by_page.get(oldest.key) === oldest.reqId) {
                        this._by_page.delete(oldest.key);
                    }
                    if (op) op.reject(_cancelled_error());
                }
            }

            this._pending.set(reqId, { resolve, reject, pageNum, is_prerender, is_thumb, key, seq });
            this._by_page.set(key, reqId);
            if (is_thumb) this._thumb_queue.push(item);
            else if (is_prerender) this._queue.push(item);
            else this._queue.unshift(item);

            if (!is_thumb && !is_prerender && (this._inflight.size >= this._max_inflight || byte_blocked)) {
                let preempt_id = null;
                for (const [id, p] of this._inflight) {
                    if (id === coalesced_inflight_id) continue;
                    if (p.is_thumb) { preempt_id = id; break; }
                }
                if (preempt_id == null) {
                    for (const [id, p] of this._inflight) {
                        if (id === coalesced_inflight_id) continue;
                        if (p.is_prerender) preempt_id = id;
                    }
                }
                if (preempt_id != null) {
                    const old = this._inflight.get(preempt_id);
                    // 主线程上取消立即生效：直接把槽位/字节让出来，不等异步回执。
                    // 预渲染同样可以当场取消（旧 worker 等取消确认只是为了释放远程槽位）。
                    if (old) this._cancel_inflight(preempt_id, false);
                }
            }
            this._drain();
        });
        promise.catch(() => {});
        return promise;
    }

    /** 取消在途条目：先撤表并释放字节，再取消 pdf.js RenderTask。 */
    _cancel_inflight(reqId, drain = true) {
        const old = this._inflight.get(reqId);
        if (!old) return;
        this._inflight.delete(reqId);
        this._release_inflight_bytes(old);
        if (old.key != null && this._by_page.get(old.key) === reqId) this._by_page.delete(old.key);
        old.cancelled = true;
        old.settled = true;
        const win = this._task_windows.get(reqId);
        if (win && !win.cancelled_at) win.cancelled_at = performance.now();
        try { old.task?.cancel?.(); } catch (_) {}
        // 取消掐断算子流：被掐断段创建的临时画布记录永远等不到 destroy。
        // 这里顺手回收已老化的孤儿（刚创建的孤儿要等满 5 秒才够龄，由后续
        // 取消或 _admit_temp 的名额满路径收口）——账本在每个老化周期收敛。
        this._reclaim_temp_orphans();
        try { old.reject(_cancelled_error()); } catch (_) {}
        if (drain) this._drain();
    }

    _drain() {
        if (this._destroyed) return;
        let prerender_inflight = 0;
        for (const p of this._inflight.values()) {
            if (p.is_prerender) prerender_inflight++;
        }
        while (this._inflight.size < this._max_inflight && this._queue.length > 0) {
            const item = this._queue[0];
            // 侧边栏缩略图是用户可见内容：有缩略图等待时，预渲染让路。
            if (item.is_prerender && this._thumb_queue.length > 0) break;
            if (item.is_prerender && prerender_inflight >= this._prerender_max_inflight) break;
            if (this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
                this._byte_gate_blocked(item.est_bytes)) {
                break;
            }
            this._queue.shift();
            if (item.is_prerender) prerender_inflight++;
            this._dispatch(item);
        }
        this._drain_thumbs();
        if (this._inflight.size === 0 && this._queue.length === 0 && this._thumb_queue.length === 0) {
            while (this._measure_can_dispatch()) {
                const item = this._measure_queue.shift();
                const p = this._measure_pending.get(item.reqId);
                if (!p) continue;
                this._run_measure(item, p);
            }
        }
        this._notify_state('drain');
    }

    _drain_thumbs() {
        if (this._thumb_queue.length === 0) return;
        const head = this._queue[0];
        // 正文可见请求被字节闸门挡住时，缩略图不得抢空槽。
        if (head && !head.is_prerender && this._byte_gate_blocked(head.est_bytes)) return;
        // 可见正文仍在排队时让路；纯预渲染排队不阻塞缩略图（打开侧边栏时用户可见）。
        if (this._queue.some(it => !it.is_prerender)) return;
        let thumb_inflight = 0;
        for (const p of this._inflight.values()) {
            if (p?.is_thumb) thumb_inflight++;
        }
        // 侧边栏打开时缩略图可并行占用预算槽位（用户要求：20 画布中 10 个给侧边栏）。
        // 有可见正文排队时仍受常规总在途上限保护；无可见正文排队时允许扩到缩略图上限。
        const effectiveMax = this._queue.some(it => !it.is_prerender)
            ? this._max_inflight
            : Math.max(this._max_inflight, this._thumb_max_inflight);
        let budget = Math.min(this._thumb_max_inflight, effectiveMax - this._inflight.size) - thumb_inflight;
        while (budget > 0 && this._thumb_queue.length > 0) {
            const item = this._thumb_queue.shift();
            if (this._dispatch(item)) budget--;
        }
    }

    _dispatch(item) {
        const p = this._pending.get(item.reqId);
        if (!p) return false;
        this._pending.delete(item.reqId);
        p.reqId = item.reqId;
        p.bytes = item.est_bytes || 0;
        p.key = item.key;
        p.rotation = item.rotation;
        p.cssW = item.cssW;
        p.dpr = item.dpr;
        p.pageNum = item.pageNum;
        p.cancelled = false;
        p.settled = false;
        this._inflight_bytes += p.bytes;
        this._inflight.set(item.reqId, p);
        this._run_render(item, p);
        return true;
    }

    async _get_page(pageNum) {
        const existing = this._page_cache.get(pageNum);
        if (existing) {
            this._page_cache.delete(pageNum);
            this._page_cache.set(pageNum, existing);
            return existing;
        }
        const doc = this._cur_doc;
        if (!doc) throw new Error('main render: document not open');
        const promise = Promise.resolve(doc.getPage(pageNum));
        this._page_cache.set(pageNum, promise);
        promise.catch(() => {
            if (this._page_cache.get(pageNum) === promise) this._page_cache.delete(pageNum);
        });
        while (this._page_cache.size > this._page_cache_max) {
            const oldest_key = this._page_cache.keys().next().value;
            if (oldest_key === pageNum) break;
            // 不能对共享 PDFPageProxy 调 cleanup()：主线程路径与阅读器共用同一个
            // pdfDoc（pdf.js 内部也按页缓存），cleanup 会清掉正在使用的页资源。
            this._page_cache.delete(oldest_key);
        }
        return promise;
    }

    _ocg_for_doc(doc) {
        if (this._ocg_doc !== doc) {
            this._ocg_doc = doc;
            this._ocg_config = null;
        }
        if (!this._ocg_config && typeof doc?.getOptionalContentConfig === 'function') {
            const cfg = doc.getOptionalContentConfig().catch((err) => {
                if (this._ocg_config === cfg) this._ocg_config = null;
                throw err;
            });
            cfg.catch(() => {});
            this._ocg_config = cfg;
        }
        return this._ocg_config;
    }

    _create_canvas(w, h) {
        try {
            if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
        } catch (_) {}
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    async _run_render(item, entry) {
        const reqId = item.reqId;
        const task_window = { start: performance.now(), cancelled_at: 0, end: 0 };
        this._task_windows.set(reqId, task_window);
        let canvas = null;
        let admitted = null;
        try {
            const doc = this._cur_doc;
            if (!doc) throw new Error('main render: document not open');
            const page = await this._get_page(item.pageNum);
            if (entry.cancelled || entry.settled || this._cur_doc !== doc) throw _cancelled_error();
            const rot = ((((page.rotate | 0) + (entry.rotation | 0)) % 360) + 360) % 360;
            const base = page.getViewport({ scale: 1, rotation: rot });
            const css_scale = entry.cssW / base.width;
            const viewport = page.getViewport({ scale: css_scale * entry.dpr, rotation: rot });
            const w = Math.max(1, Math.ceil(viewport.width));
            const h = Math.max(1, Math.ceil(viewport.height));
            if (w > MAX_CANVAS_DIM || h > MAX_CANVAS_DIM || w * h > MAX_CANVAS_PIXELS) {
                throw _too_large_error(w, h);
            }
            // 账本准入在分配画布之前：超预算一块 backing store 都不建。
            admitted = this._admit_page(w, h);
            canvas = this._create_canvas(w, h);
            this._active_canvases.add(canvas);
            const ctx = canvas.getContext('2d', { alpha: false });
            if (!ctx) throw new Error('main render: 2d context unavailable');
            if (typeof ctx.reset === 'function') ctx.reset();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.fillStyle = '#fff';
            ctx.fillRect(0, 0, w, h);

            const ocg = this._ocg_for_doc(doc);
            const task = page.render({
                // ⚠️ 必须传 canvas 而不是 canvasContext：pdf.js 6.5 的 renderer
                // worker 路径（WorkerRenderTask）显式拒绝 canvasContext 参数
                // （createRenderTask 判定 `|| canvasContext ||` 直接 return null
                // 回退主线程）。传 canvas 时 pdf.js 在 worker 里建同尺寸
                // OffscreenCanvas 渲染，主线程收 RenderFrame bitmap blit；
                // worker 初始化失败时 pdf.js 自动回退主线程
                // （InternalRenderTask._canvasContext 为 null 时走
                // canvasFactory.getNoAlphaContext —— 已由上方 getContext 预建）。
                canvas,
                viewport,
                annotationMode: 0,
                // 渐进帧只给活动页空白首次渲染开启（render.js 传入）：worker
                // 模式下算子在离屏画布上跑，不传 partialFrames 就要等整页完成
                // 才一次性上屏（实测 p1 封面页 2845ms 白屏）；开启后 worker
                // 每 ≥500ms 回传一帧，经 onFrame 直接 blit 到显示画布。
                ...(item.partial_frames ? { partialFrames: true } : {}),
                ...(ocg ? { optionalContentConfigPromise: ocg } : {}),
            });
            if (item.partial_frames && typeof item.on_partial_frame === 'function' &&
                task.isWorkerRendering) {
                // 只在 worker 渲染时挂：主线程回退模式本就逐块渐进画到显示画布，
                // 再 blit 一次纯属重复。回调异常不得污染渲染主流程。
                task.onFrame = () => {
                    try { item.on_partial_frame(canvas, w, h); } catch (_) {}
                };
            }
            entry.task = task;
            const task_promise = task.promise;
            task_promise.catch(() => {});
            await task_promise;
            if (entry.cancelled || entry.settled || this._cur_doc !== doc) throw _cancelled_error();

            let bitmap = null;
            try {
                if (typeof canvas.transferToImageBitmap === 'function') {
                    bitmap = canvas.transferToImageBitmap();
                }
            } catch (_) { bitmap = null; }
            if (!bitmap && typeof createImageBitmap === 'function') {
                try { bitmap = await createImageBitmap(canvas); } catch (_) {}
            }
            if (!bitmap) {
                throw new Error(`main render bitmap failed (${w}x${h})`);
            }
            // 位图已经带走了画布内容：离屏画布账本与引用到此释放。
            this._zero_canvas(canvas);
            canvas = null;
            this._release_page(admitted);
            admitted = null;
            if (entry.cancelled || entry.settled || this._inflight.get(reqId) !== entry) {
                try { bitmap.close(); } catch (_) {}
                return;
            }
            this._inflight.delete(reqId);
            this._release_inflight_bytes(entry);
            if (this._by_page.get(entry.key) === reqId) this._by_page.delete(entry.key);
            entry.settled = true;
            entry.resolve({ bitmap, width: w, height: h, pageW: base.width, pageH: base.height });
        } catch (err) {
            if (canvas) {
                this._zero_canvas(canvas);
                canvas = null;
            }
            if (admitted) {
                this._release_page(admitted);
                admitted = null;
            }
            if (this._inflight.get(reqId) === entry) {
                this._inflight.delete(reqId);
                this._release_inflight_bytes(entry);
                if (this._by_page.get(entry.key) === reqId) this._by_page.delete(entry.key);
                entry.settled = true;
                entry.reject(_classify_render_error(err));
            }
        } finally {
            task_window.end = performance.now();
            this._notify_state('drain');
            this._drain();
        }
    }

    _run_measure(item, p) {
        (async () => {
            try {
                const doc = this._cur_doc;
                if (!doc) throw new Error('measure: document not open');
                const page = await this._get_page(item.pageNum);
                if (this._cur_doc !== doc) throw _cancelled_error();
                const rotation = ((((page.rotate | 0) + (item.rotation | 0)) % 360) + 360) % 360;
                const base = page.getViewport({ scale: 1, rotation });
                if (this._measure_pending.get(item.reqId) !== p) return;
                this._measure_pending.delete(item.reqId);
                p.resolve({ width: base.width, height: base.height });
            } catch (err) {
                if (this._measure_pending.get(item.reqId) !== p) return;
                this._measure_pending.delete(item.reqId);
                p.reject(err);
            } finally {
                this._drain();
            }
        })();
    }

    measure(pageNum, rotation = 0) {
        if (!this.available) return Promise.reject(_unavailable_error());
        if (!this._cur_doc) return Promise.reject(new Error('measure: document not open'));
        const promise = new Promise((resolve, reject) => {
            const reqId = ++this._req_id;
            if (this._measure_queue.length >= this._measure_queue_max) {
                const oldest = this._measure_queue.shift();
                const op = this._measure_pending.get(oldest.reqId);
                if (op) {
                    this._measure_pending.delete(oldest.reqId);
                    op.reject(_cancelled_error());
                }
            }
            this._measure_pending.set(reqId, { resolve, reject });
            this._measure_queue.push({ reqId, pageNum, rotation });
            this._drain();
        });
        promise.catch(() => {});
        return promise;
    }

    cancel_queued_prerenders(keep_page_indices = null) {
        const keep = [];
        for (const item of this._queue) {
            if (!item.is_prerender ||
                (keep_page_indices && keep_page_indices.has(item.pageNum - 1))) {
                keep.push(item);
                continue;
            }
            const p = this._pending.get(item.reqId);
            this._pending.delete(item.reqId);
            if (this._by_page.get(item.key) === item.reqId) this._by_page.delete(item.key);
            if (p) p.reject(_cancelled_error());
        }
        this._queue = keep;
    }

    set_throttled(on) {
        const next = Math.max(1, Math.min(on ? 1 : 2, PDF_RENDER_DISPLAY_MAX_INFLIGHT));
        if (this._max_inflight === next) return;
        this._max_inflight = next;
        if (!on) this._drain();
    }

    cancel_render(pageNum) {
        const reqId = this._by_page.get(pageNum);
        if (reqId == null) return;
        const queued_idx = this._queue.findIndex(it => it.reqId === reqId);
        if (queued_idx >= 0) {
            this._queue.splice(queued_idx, 1);
            const p = this._pending.get(reqId);
            if (p) {
                this._pending.delete(reqId);
                p.reject(_cancelled_error());
            }
            if (this._by_page.get(pageNum) === reqId) this._by_page.delete(pageNum);
            this._drain();
            return;
        }
        if (this._inflight.has(reqId)) {
            this._cancel_inflight(reqId, true);
        }
    }

    cancel_thumb(pageNum) {
        const key = `thumb:${pageNum}`;
        const reqId = this._by_page.get(key);
        if (reqId == null) return false;
        const idx = this._thumb_queue.findIndex(it => it.reqId === reqId);
        if (idx >= 0) {
            this._thumb_queue.splice(idx, 1);
            const p = this._pending.get(reqId);
            if (p) { this._pending.delete(reqId); p.reject(_cancelled_error()); }
            this._by_page.delete(key);
            this._drain();
            return true;
        }
        if (this._inflight.has(reqId)) {
            this._cancel_inflight(reqId, true);
            return true;
        }
        return false;
    }

    close_document(notify = true) {
        this._cur_doc = null;
        this._open_failed_doc = null;
        const err = _cancelled_error();
        for (const [, w] of this._pending) { try { w.reject(err); } catch (_) {} }
        this._pending.clear();
        for (const [id, p] of this._inflight) {
            p.cancelled = true;
            p.settled = true;
            try { p.task?.cancel?.(); } catch (_) {}
            try { p.reject(err); } catch (_) {}
            this._inflight.delete(id);
        }
        for (const [, p] of this._measure_pending) { try { p.reject(err); } catch (_) {} }
        this._measure_pending.clear();
        this._measure_queue.length = 0;
        this._queue.length = 0;
        this._thumb_queue.length = 0;
        this._by_page.clear();
        this._inflight_bytes = 0;
        // 立即归还仍在途/已取消的离屏画布 backing store。
        for (const c of [...this._active_canvases]) this._zero_canvas(c);
        this._active_canvases.clear();
        for (const rec of this._temp_records.values()) {
            try {
                if (rec.canvas) { rec.canvas.width = 0; rec.canvas.height = 0; }
            } catch (_) {}
        }
        this._temp_records.clear();
        this._admitted_pages.clear();
        this._canvas_bytes = 0;
        this._restore_canvas_factory();
        // 共享 PDFPageProxy 归 pdfDoc 所有：这里只清引用，不 cleanup。
        this._page_cache.clear();
        this._ocg_config = null;
        this._ocg_doc = null;
        if (notify) this._notify_state('closed');
    }

    destroy() {
        if (this._destroyed) return;
        this.close_document(false);
        this._destroyed = true;
        this.available = false;
        this._notify_state('closed');
    }
}
