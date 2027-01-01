/**
 * 渲染车道管理器（主线程显示 / worker 预取）。
 *
 * 2026-12 合并：主渲染 worker 与主线程合并——显示车道改由 MainThreadRenderHost
 * 在主线程直接复用主线程已解析的 PDFDocumentProxy 完成栅格化；预取车道保持
 * 独立 worker（PdfRenderWorkerHost）不变。阅读器仍只调用本门面的同一套 API。
 *
 * 背景：两条车道共享同一个显示/预取调度与内存分摊口径，显示车道有需求时
 * 预取停止派发新任务，已在途的一页自然跑完；两处的崩溃/退避/队列互不影响。
 *
 * 职责划分：
 *  - 路由：is_prerender → 预取（缩略图除外，始终走显示车道以保证 cancel_thumb 可达）；
 *          其余（可见页 / 占位 / force / 缩略图）→ 显示；
 *          measure → 显示（2026-12-26 决策 A：measure 路由到预取实测为负收益，
 *          预取车道仅承担预渲染/缩略图取消等既有职责；宿主的 measure 机制仍在
 *          但管理器不再投递）。
 *  - 仲裁：显示车道有需求（排队或在途）时，预取**停止派发新任务**；已在途的
 *          一页自然跑完，不取消（用户口径）。恢复只在显示空闲后的空闲窗口。
 *  - 隔离：两条车道各自的 available / 崩溃窗口 / 退避 / 打开代号 / 看门狗 /
 *          队列 / 账本互不相干；预取崩溃绝不影响显示及其在途 promise。
 *  - 预算：把全局 worker 预算**分摊**给两条车道（不是各拿一份）。无 loopback
 *          URL（字节路径）时不创建预取 worker：原始字节只能 transfer 一次。
 *
 * 失败语义：与单 worker 相同——渲染线程是加速层。预取车道不可用时，预渲染请求
 * 按取消语义静默结束（调用方对 RenderingCancelledException 已有处理），绝不回退到
 * 显示车道抢占用户正在看的页。
 */

import { PdfRenderWorkerHost } from './render-worker-host.js';
import { MainThreadRenderHost } from './render-main-host.js';
import {
    PDF_RENDER_PREFETCH_MAX_INFLIGHT,
    PDF_RENDER_SIDEBAR_MAX_INFLIGHT,
} from './reader/constants.js';

const MB = 1024 * 1024;

/**
 * 全局 worker 内存口径（单 worker 时的声明上限，保持不变）。
 * 与 render-worker.js 的 WORKER_CANVAS_BUDGET_BYTES / WORKER_PARSED_CACHE_BUDGET_BYTES
 * 同源；tests/dual-worker-budget.mjs 交叉比对两处数值。
 */
export const RENDER_LANE_GLOBAL_BUDGET = Object.freeze({
    // 2027-01-01 保守上调（用户口径：预算留余量但兼顾低端机显存）：display 1024
    // + prefetch 128 = 1152，恰好顶格。canvas backing store 主要是 CPU 内存，
    // 但低端核显纹理上传共享系统内存，不宜给得更大——更大的重负载 PDF 靠
    // 需求期金丝雀化（数量/字节闸）消化，总预算只小幅放宽。
    canvas_bytes: 1152 * MB,
    parsed_bytes: 256 * MB,
});

/**
 * 两条车道的分摊预算。显示车道拿大头（它在栅格化用户正在看的内容，8K 整页
 * ≈316MiB 必须放得下），预取车道只拿小份（它只做投机预渲染，装不下就失败，
 * 宁可关掉预渲染也不挤占显示）。
 *
 * 硬不变量：display + prefetch ≤ RENDER_LANE_GLOBAL_BUDGET（逐项）。
 * 预取车道的其它小上限（页缓存 4~6、近邻半径 2~3、临时画布 8、整页池 16MiB）
 * 同样在这里声明，由 open 消息下发给 worker。
 */
export const RENDER_LANE_BUDGETS = Object.freeze({
    display: Object.freeze({
        // 2027-01-01 保守上调（用户口径：余量给足但兼顾低端机）：896 → 1024MB。
        // 仍是 256MB 纹理上限的 4 倍；更重的 PDF 靠需求期数量/字节闸金丝雀化消化，
        // 总预算作为最后一道始终执法的真内存闸不宜大幅放宽。
        canvas_bytes: 1024 * MB,
        parsed_bytes: 192 * MB,
        page_cache_max: 24,
        near_term_radius: 10,
        temp_canvas_max: 32,
        // 临时画布（SMask/透明组/图案内部画布）独立字节闸（2026-12-27 GPU 退出根因修复）：
        // 旧实现临时画布只受「数量 32」+ 显示车道 canvas_bytes 总闸（896MB，是 256MB 纹理
        // 上限的 3.5 倍）约束——快滑合流/取消渲染的孤儿积压时，temp 可在纹理压力记账之外
        // 占到数百 MB（GPU 进程共享内存盲区的主项）。这里加专用字节闸，与总预算并联生效，
        // 超限先回收孤儿再拒绝（retryable，有界重试兜底）。
        // **弹性**（2027-01-01 用户口径）：常态 96MB；存在未满足渲染需求（宿主
        // has_demand）时暂时扩到 256MB——大页透明组/扫描件 35MB 级 temp
        // 在多页并发下合法峰值远超常态闸（二案 95.7/96MB；四案 169/192MB）；
        // 且有需求时本闸金丝雀化（只回收+计量），此值主要约束 has_demand 抖动
        // 的边界时刻并作诊断口径。空闲时 temp 归零自动收回常态闸。0/缺省 = 无弹性。
        temp_byte_cap: 96 * MB,
        temp_byte_cap_burst: 256 * MB,
        pool_max_bytes: 32 * MB,
    }),
    prefetch: Object.freeze({
        canvas_bytes: 128 * MB,
        parsed_bytes: 64 * MB,
        page_cache_max: 6,
        near_term_radius: 3,
        temp_canvas_max: 8,
        pool_max_bytes: 16 * MB,
    }),
});

/** 在途位图字节上限的分摊比例：显示 3/4、预取 1/4（合计不超过阅读器给的值）。 */
const INFLIGHT_DISPLAY_SHARE = 0.75;

/**
 * 预取车道开关（开发者实验，默认开启）：只认显式 false。
 * 控制第二 worker/第二 PDF 文档的预取车道；与页面预渲染调度开关拆分。
 * 档位策略（_prefetch_memory_tier_allows）不受它影响。
 */
function _prefetch_switch_allows() {
    try {
        return typeof window === 'undefined' || window.__devPrerenderPrefetch !== false;
    } catch (_) {
        return true;
    }
}
function _prerender_switch_allows() { return _prefetch_switch_allows(); }

/** 预取车道按取消语义静默拒绝：调用方对 RenderingCancelledException 已有处理。 */
function _lane_cancelled_error() {
    const err = new Error('prefetch lane paused');
    err.name = 'RenderingCancelledException';
    return err;
}

function _silent_reject(err) {
    const p = Promise.reject(err);
    p.catch(() => {});
    return p;
}

/** 默认空闲调度：主线程空闲窗口（rIC），没有就下一轮宏任务。 */
function _default_idle_schedule(cb) {
    try {
        if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
            return window.requestIdleCallback(cb, { timeout: 200 });
        }
    } catch (_) { /* 落回 setTimeout */ }
    return setTimeout(cb, 0);
}

/**
 * 内存档位闸门（用户口径）：低内存设备默认关闭预取车道，高内存模式保留。
 *
 * 裁决顺序与 apply_perf_tier 一致：极低配置优先于高内存模式（两者互斥），
 * 其余按渲染档位，只有 low 关。读的是 init.js / main.js 写在 window 上的镜像：
 * 车道管理器由 render-hosts.js 创建，构造时拿不到 settings，这是本文件唯一
 * 可达的档位来源。没有 window（Node 测试/探针）时默认开启，保持既有行为。
 */
function _prefetch_memory_tier_allows() {
    try {
        if (typeof window === 'undefined') return true;
        if (window.__extremeLowSpecMode === true) return false;
        if (window.__highMemoryMode === true) {
            // 8GB+核显（共享内存）脆弱栈不建预取车道（2026-12-27 GPU 退出根因修复）：
            // 预取车道是独立 worker，带第二份 pdfDoc 解析 + 128MB 画布预算，全在
            // 256MB 纹理压力记账之外（盲区）。低内存核显机上这份盲区叠加快滑积压，
            // 把 GPU 进程共享内存推过临界。设备画像可用且 RAM≤8GB 且核显/共享内存/
            // 虚拟适配器时不建；设备信息缺失（ramMB=0）保持现状（允许）零回归。
            // 判型与 constants._gpu_texture_budget_auto_mb 同源。
            const ramMB = Number(window.__gpuTotalRamMB) || 0;
            const vramMB = Number(window.__gpuDedicatedVramMB) || 0;
            const name = String(window.__gpuNameHint || '');
            const sharedMem = !name
                || /intel|uhd|iris|hd graphics|radeon.*graphics|vega|apple|adreno|mali|powervr|virtual|vmware|hyper-v|basic/i.test(name)
                || vramMB <= 0;
            if (ramMB > 0 && ramMB <= 8 * 1024 && sharedMem) return false;
            return true;
        }
        return window.__renderPerfTier !== 'low';
    } catch (_) {
        return true;
    }
}

export class PdfRenderLaneManager {
    /**
     * @param {object} [opts]
     * @param {Function} [opts.create_host] 注入宿主工厂 (lane, config) => PdfRenderWorkerHost
     *   （测试用；默认 lazy import 的 PdfRenderWorkerHost）
     * @param {Function} [opts.idle_schedule] 注入空闲调度（测试用）
     */
    constructor(opts = {}) {
        this._opts = opts;
        this._idle_schedule = typeof opts.idle_schedule === 'function'
            ? opts.idle_schedule : _default_idle_schedule;
        this._destroyed = false;
        this._throttled = false;
        this._display_faulted = false;
        this._inflight_cap = 0;
        this._idle_scheduled = false;
        this._prefetch = null;
        this._prefetch_doc = null;        // 已投递给预取车道的文档（身份键）
        this._prefetch_target = null;     // 已排入空闲窗口、待打开的文档
        this._prefetch_ready = false;     // 预取车道已成功装好 _prefetch_doc
        this._prefetch_open_inflight = false;
        this._prefetch_open_failed = false;
        this._prefetch_idle_open = false; // 仅在空闲窗口回调内为 true

        // 显示车道=主线程宿主，恒定可用；预取车道在首屏打开之后懒创建（绝不阻塞首屏）。
        this._display = this._create_host('display', {
            lane: 'display',
            memory_budget: RENDER_LANE_BUDGETS.display,
            on_state_change: (ev) => this._on_lane_state('display', ev),
        });
    }

    /** 门面可用性 = 显示车道可用性（可见页永远走它）。 */
    get available() {
        return !!this._display && this._display.available;
    }

    /**
     * main.js 会直接写 `_render_host._open_failed_doc = null` 来清「本会话不再重试」
     * 的文档标记。门面必须把这次写穿透到两条车道，否则显示车道重启后仍被旧标记
     * 钉成永久失败（预取车道同理）。
     */
    get _open_failed_doc() { return this._display?._open_failed_doc || null; }
    set _open_failed_doc(v) {
        if (this._display) this._display._open_failed_doc = v;
        if (this._prefetch) this._prefetch._open_failed_doc = v;
    }

    _create_host(lane, config) {
        if (typeof this._opts.create_host === 'function') {
            return this._opts.create_host(lane, config);
        }
        // 显示车道 = 主线程（合并主渲染 worker）；预取车道维持独立 worker 不变。
        if (lane === 'display') return new MainThreadRenderHost(config);
        const Host = this._opts.HostClass || PdfRenderWorkerHost;
        return new Host(config);
    }

    /* ===== 预取车道生命周期 ===== */

    /** 预取车道能否服务这份文档：必须走 loopback URL（字节路径只能 transfer 一次）。 */
    _prefetch_can_serve(pdfDoc) {
        const url = pdfDoc?._vpPdfUrl;
        return typeof url === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(url);
    }

    /** 懒创建预取宿主（只在首屏打开之后、由空闲窗口调用）。 */
    _ensure_prefetch_host() {
        // 防御：空闲窗口可能排在档位切换之后才执行。
        if (!_prefetch_memory_tier_allows()) return null;
        if (this._prefetch) return this._prefetch;
        const host = this._create_host('prefetch', {
            lane: 'prefetch',
            // 文档按需 Range 加载：AGENTS.md「PDF 全量加载」对预取车道的显式豁免。
            open_on_demand: true,
            memory_budget: RENDER_LANE_BUDGETS.prefetch,
            on_state_change: (ev) => this._on_lane_state('prefetch', ev),
            dispatch_gate: () => this._prefetch_dispatch_allowed(),
        });
        if (!host || host.available === false) return null;
        // 预取车道节流：同时只跑一个任务，排队也收窄。并发分区见 constants.js
        // （全局 ≤8：显示宿主 2 + 预取 1 + 主线程回退 ≤3 + 侧边栏回退 1）。
        host._max_inflight = Math.max(1, PDF_RENDER_PREFETCH_MAX_INFLIGHT);
        host._prerender_max_inflight = 1;
        host._prerender_queue_max = 8;
        host._measure_max_inflight = Math.max(1, PDF_RENDER_SIDEBAR_MAX_INFLIGHT);
        host._measure_queue_max = 8;
        this._prefetch = host;
        if (this._inflight_cap > 0) {
            host.set_inflight_byte_cap(Math.floor(this._inflight_cap * (1 - INFLIGHT_DISPLAY_SHARE)));
        }
        return host;
    }

    /**
     * 关闭并释放预取车道（内存档位不允许时）。幂等：车道不存在就什么都不做。
     * 在途的预取请求按取消语义被拒绝（调用方对 RenderingCancelledException
     * 已有处理），显示车道完全不受影响。
     */
    _disable_prefetch_lane() {
        const host = this._prefetch;
        this._prefetch = null;
        this._prefetch_doc = null;
        this._prefetch_target = null;
        this._prefetch_ready = false;
        this._prefetch_open_inflight = false;
        this._prefetch_open_failed = false;
        if (!host) return;
        try { host.close_document(); } catch (_) {}
        try { host.destroy(); } catch (_) {}
    }

    /**
     * 显示车道确认可用之后，安排预取车道打开同一份文档。
     *  - 内存档位不允许：不创建预取（低内存设备，见 _prefetch_memory_tier_allows）。
     *  - 字节路径：不创建预取（原始字节只能 transfer 一次）；已存在的预取关闭文档。
     *  - 空闲窗口执行：绝不与首屏渲染争主线程/解析线程。
     */
    _schedule_prefetch_document(pdfDoc) {
        if (this._destroyed) return;
        // 内存档位闸门（用户口径）：低内存设备默认不养第二个 worker。
        // 预渲染请求随后被静默放弃（render() 在 !host 且档位不允许时的分支）。
        // 新增：仅在首次真正需要预渲染时再懒创建，受预取车道开关约束。
        if (!_prefetch_switch_allows()) return;
        if (!_prefetch_memory_tier_allows()) {
            this._disable_prefetch_lane();
            return;
        }
        if (!this._prefetch_can_serve(pdfDoc)) {
            if (this._prefetch && this._prefetch_doc && this._prefetch_doc !== pdfDoc) {
                this._prefetch.close_document();
            }
            this._prefetch_doc = null;
            this._prefetch_target = null;
            this._prefetch_ready = false;
            return;
        }
        if (this._prefetch_doc === pdfDoc && this._prefetch_ready) return;
        if (this._prefetch_target === pdfDoc) return;
        this._prefetch_target = pdfDoc;
        this._idle_schedule(() => {
            this._prefetch_target = null;
            if (this._destroyed || !this._prefetch_can_serve(pdfDoc)) return;
            const host = this._ensure_prefetch_host();
            if (!host) return;
            if (this._prefetch_doc && this._prefetch_doc !== pdfDoc) {
                // 换文档：旧文档的字节/解析缓存必须归还，再由新的 open 安装。
                host.close_document();
            }
            this._prefetch_doc = pdfDoc;
            this._prefetch_ready = false;
            this._prefetch_open_failed = false;
            this._open_prefetch_document();
        });
    }

    /** 打开（或重启后重开）预取车道的文档；退避中不重试，等下一次需求。 */
    _open_prefetch_document() {
        const host = this._prefetch;
        const doc = this._prefetch_doc;
        if (!host || !doc || this._prefetch_open_inflight) return;
        if (host.available === false || host.is_restarting()) return;
        if (host._cur_doc === doc) { this._prefetch_ready = true; return; }
        // 预取 open 也是一次派发：显示车道有需求 / 节流 / 故障时一律延后。
        // 不在这里重排窗口 —— 显示车道下一次 drain 会经 _on_lane_state 回到
        // _maybe_schedule_prefetch，那就是重试路径；在闸门关闭时重排只会空转。
        if (!this._prefetch_gate_idle()) return;
        this._prefetch_open_inflight = true;
        Promise.resolve(host.ensure_document(doc)).then((ok) => {
            this._prefetch_open_inflight = false;
            if (this._destroyed || this._prefetch !== host) return;
            if (this._prefetch_doc !== doc) {
                // 这条 open 已被换文档作废：它的迟到回调必须把新文档的打开续上，
                // 否则 _prefetch_open_inflight 会在新文档上永远为 false 之外的状态
                // 断链（新 open 在旧 open 未收尾时被挡下过）。
                this._maybe_schedule_prefetch();
                return;
            }
            this._prefetch_ready = ok === true;
            if (!this._prefetch_ready) this._prefetch_open_failed = true;
            this._maybe_schedule_prefetch();
        }, () => {
            this._prefetch_open_inflight = false;
        });
    }

    /* ===== 仲裁 ===== */

    /** 显示车道是否有需求（排队/在途/打开中）。节流是独立的闸门条件，不混在这里。 */
    _display_busy() {
        if (!this._display) return true;
        return this._display.has_demand();
    }

    /**
     * 空闲窗口的闸门（不含「窗口已打开」这个标志本身）：节流 / 显示故障 /
     * 显示有需求时一律关闭。
     *
     * 与 _prefetch_dispatch_allowed 里的同义判断分两处写是刻意的：那一处是
     * 派发时的最后一道闸，这里是「要不要再排一个窗口」的调度判定。合成一个
     * 条件会把「窗口内派发」和「窗口外续排」混为一谈。
     */
    _prefetch_gate_idle() {
        return !this._throttled && !this._display_faulted && !this._display_busy();
    }

    /** 预取宿主内部的派发闸门：只在主线程空闲窗口、且显示车道完全空闲时放行。 */
    _prefetch_dispatch_allowed() {
        if (!this._prefetch_idle_open) return false;
        if (this._throttled) return false;
        if (this._display_faulted) return false;
        if (this._display_busy()) return false;
        return true;
    }

    _prefetch_wanted() {
        // 预渲染总闸关闭：不再排空闲窗口（窗口内也派不出去，只会空转续排）。
        if (!_prerender_switch_allows()) return false;
        const p = this._prefetch;
        if (!p || p.available === false) return false;
        if (!this._prefetch_doc) return false;
        // 闸门已关闭时绝不再排窗口：窗口里的 drain 被闸门挡住会 notify('gated')，
        // 而 _on_lane_state 又会调回这里；若这里只问 can_dispatch()，就会每个
        // 窗口一次 gated drain 地无限自我续排。真正的恢复信号是显示车道的
        // drain 事件（显示空了才重新排窗），不是窗口本身。
        if (!this._prefetch_gate_idle()) return false;
        if (!this._prefetch_ready) {
            return !this._prefetch_open_inflight && !this._prefetch_open_failed
                && !p.is_restarting();
        }
        // measure 也算活：can_dispatch() 只看 render 队列，而 measure 有自己的
        // 低优先级队列；不为它开窗，路由到预取车道的 measure 永远派发不出去。
        return p.can_dispatch() || p.can_dispatch_measure();
    }

    /** 合并地排一个空闲窗口（绝不重入、绝不在窗口外派发）。 */
    _maybe_schedule_prefetch() {
        if (this._destroyed || this._idle_scheduled) return;
        if (!this._prefetch_wanted()) return;
        this._idle_scheduled = true;
        this._idle_schedule(() => {
            this._idle_scheduled = false;
            if (this._destroyed) return;
            this._run_prefetch_window();
        });
    }

    /** 空闲窗口：先补打开文档，再放行一次有界派发（闸门决定能不能真的派）。 */
    _run_prefetch_window() {
        // 预取是投机车道：任何异常都在本车道消化，绝不逃到事件循环，
        // 也绝不牵连显示车道。
        try {
            const p = this._prefetch;
            if (!p) return;
            if (!this._prefetch_ready) {
                this._open_prefetch_document();
                return;
            }
            this._prefetch_idle_open = true;
            try {
                p._drain();
            } finally {
                this._prefetch_idle_open = false;
            }
        } catch (e) {
            console.warn('[render-lanes] 预取窗口异常（显示车道不受影响）:', e);
        }
    }

    /**
     * 车道状态变化（由各宿主在 drain / 崩溃 / 打开 / 关闭时上报）。
     * 隔离的关键：任何处理都只碰本车道的字段；预取的事件绝不修改显示车道。
     */
    _on_lane_state(lane, ev) {
        if (this._destroyed) return;
        if (lane === 'display') {
            if (ev?.type === 'crash') this._display_faulted = true;
            else if (ev?.type === 'opened') this._display_faulted = false;
        } else if (lane === 'prefetch') {
            if (ev?.type === 'crash') {
                // 预取崩溃：只降级预取。显示车道及其在途 promise 完全不受影响。
                this._prefetch_ready = false;
                this._prefetch_open_failed = false;
            } else if (ev?.type === 'opened' && this._prefetch_doc
                && this._prefetch?._cur_doc === this._prefetch_doc) {
                this._prefetch_ready = true;
            }
        }
        this._maybe_schedule_prefetch();
    }

    /* ===== 门面 API（与 PdfRenderWorkerHost 同名同义） ===== */

    ensure_document(pdfDoc) {
        if (!pdfDoc) return Promise.resolve(false);
        const display_p = this._display.ensure_document(pdfDoc);
        return display_p.then((opened) => {
            // 只有显示车道真的打开了才安排预取：首屏绝不等待预取。
            if (opened === true) this._schedule_prefetch_document(pdfDoc);
            return opened;
        });
    }

    /**
     * 请求渲染一页。is_prerender=true 进入预取车道（显示车道有需求时停放），
     * 其余一律显示车道。
     */
    render(pageNum, cssW, dpr, is_prerender = false, rotation = 0, opts = {}) {
        // 缩略图走显示车道的专用 thumb 队列（即使调用方带 is_prerender=true）：
        // 侧边栏 cancel_thumb 只落到显示车道，路由到预取会让取消静默失效。
        const is_thumb = opts?.lane === 'thumb' ||
            (typeof opts?.coalesce_key === 'string' && opts.coalesce_key.startsWith('thumb'));
        if (is_thumb) {
            if (this._prefetch) this._prefetch.cancel_thumb(pageNum);
            return this._display.render(pageNum, cssW, dpr, false, rotation, opts);
        }
        if (is_prerender !== true) {
            // 跨车道同页：页变为可见/升清时显示车道接管，预取对该页的请求取消。
            // 预取是另一个宿主，取消绝不会触发显示车道的重启预算。
            if (this._prefetch) this._prefetch.cancel_render(pageNum);
            return this._display.render(pageNum, cssW, dpr, false, rotation, opts);
        }
        // 预渲染总闸（开发者实验开关）关闭：任何预渲染都不派发，也不回退到
        // 显示车道。可见页 / 占位 / 主渲染不带 is_prerender，完全不受影响。
        if (!_prerender_switch_allows()) {
            return _silent_reject(_lane_cancelled_error());
        }
        const host = this._prefetch;
        if (!host) {
            // 内存档位不允许预取车道：预渲染是投机工作，低内存设备直接放弃，
            // 绝不回落到显示车道抢占可见页。
            // （首屏尚未建车道时仍沿用单 worker 语义。）
            if (!_prefetch_memory_tier_allows()) return _silent_reject(_lane_cancelled_error());
            return this._display.render(pageNum, cssW, dpr, true, rotation, opts);
        }
        if (host.available === false || host.is_restarting()) {
            // 预取已禁用/退避中：预渲染静默停止，绝不回退到显示车道。
            this._maybe_schedule_prefetch();
            return _silent_reject(_lane_cancelled_error());
        }
        if (!this._prefetch_doc) {
            // 文档已关闭而预取宿主还在：没有可渲染的文档，静默取消。
            return _silent_reject(_lane_cancelled_error());
        }
        if (!this._prefetch_ready) {
            // 文档尚未（重）开好：请求先停在预取队列里，空闲窗口会先补开文档再派发。
            this._maybe_schedule_prefetch();
        }
        return host.render(pageNum, cssW, dpr, true, rotation, opts);
    }

    /** 页面尺寸测量：始终走显示车道（主线程共享 pdfDoc），预取仅作兜底。 */
    measure(pageNum, rotation = 0) {
        return this._display.measure(pageNum, rotation);
    }

    /**
     * 取证管线的车道诊断快照（F4-A）。阅读器侧禁止直接摸车道内部
     * （framebuffer-stress DL1 门面契约守卫），diag.js 需要的宿主账本
     * 状态一律经此门面方法取回。只读、无副作用；宿主缺失/字段缺失都
     * 以 null 呈现，快照各段自带容错。
     */
    lane_diag_snapshot() {
        const d = this._display;
        return {
            display: d ? {
                available: d.available === true,
                temp_size: d._temp_records?.size ?? null,
                temp_bytes: d._temp_bytes ?? null,
                temp_max: d._temp_max ?? null,
                temp_reclaims: d._temp_reclaims ?? null,
                temp_last_reclaim_at: d._temp_last_reclaim_at ?? null,
                canvas_bytes: d._canvas_bytes ?? null,
                canvas_budget: d._canvas_budget_bytes ?? null,
                admitted_pages: d._admitted_pages?.size ?? null,
                active_canvases: d._active_canvases?.size ?? null,
                inflight: d._inflight?.size ?? null,
                queue: d._queue?.length ?? null,
                thumb_queue: d._thumb_queue?.length ?? null,
            } : null,
            prefetch_available: this._prefetch?.available === true,
        };
    }

    /** 取消一页的正文请求：两条车道都要收，页面卸载不区分车道。 */
    cancel_render(pageNum) {
        this._display.cancel_render(pageNum);
        this._prefetch?.cancel_render(pageNum);
    }

    /** 缩略图只在显示车道。 */
    cancel_thumb(pageNum) {
        return this._display.cancel_thumb(pageNum);
    }

    cancel_queued_prerenders(keep_page_indices = null) {
        this._display.cancel_queued_prerenders(keep_page_indices);
        this._prefetch?.cancel_queued_prerenders(keep_page_indices);
        this._maybe_schedule_prefetch();
    }

    cancel_inflight_renders(reason = 'cancel_inflight_renders') {
        this._display?.cancel_inflight_renders?.(reason);
        this._prefetch?.cancel_inflight_renders?.(reason);
        this._maybe_schedule_prefetch?.();
    }

    set_throttled(on) {
        this._throttled = on === true;
        this._display.set_throttled(this._throttled);
        // 节流先压预取：手势期间预取窗口一律关闭，解除后再由空闲窗口恢复。
        this._maybe_schedule_prefetch();
    }

    /** 在途位图上限按 3:1 分摊：两个 worker 的合计不超过阅读器给的这一份。 */
    set_inflight_byte_cap(bytes) {
        const v = Number(bytes);
        const cap = (Number.isFinite(v) && v > 0) ? Math.floor(v) : 0;
        this._inflight_cap = cap;
        const display = cap > 0 ? Math.ceil(cap * INFLIGHT_DISPLAY_SHARE) : 0;
        const prefetch = cap > 0 ? Math.floor(cap * (1 - INFLIGHT_DISPLAY_SHARE)) : 0;
        this._display.set_inflight_byte_cap(display);
        this._prefetch?.set_inflight_byte_cap(prefetch);
    }

    /** 两条 worker 各一行（只读）。top-level 字段是两行之和，兼容旧的单行读取。 */
    inflight_memory_report() {
        const d = this._display.inflight_memory_report();
        const p = this._prefetch
            ? this._prefetch.inflight_memory_report()
            : { bytes: 0, cap: 0, count: 0 };
        return {
            bytes: d.bytes + p.bytes,
            cap: d.cap + p.cap,
            count: d.count + p.count,
            lanes: [
                { lane: 'display', active: true, ...d },
                { lane: 'prefetch', active: !!this._prefetch, ...p },
            ],
        };
    }

    /** 车道诊断（只读；测试与高压探针用）。 */
    lane_status() {
        const p = this._prefetch;
        return {
            display: {
                available: this._display.available,
                restarting: this._display.is_restarting(),
                demand: this._display.has_demand(),
                faulted: this._display_faulted,
            },
            prefetch: p ? {
                available: p.available,
                restarting: p.is_restarting(),
                demand: p.has_demand(),
                ready: this._prefetch_ready,
                doc_pending: !!this._prefetch_doc,
            } : null,
        };
    }

    /** 可见页语义只关心显示车道：预取重启不应让页面退回占位。 */
    is_restarting() {
        return this._display.is_restarting();
    }

    /**
     * 同步查询：显示车道是否已装载该文档（首帧据此决定等 worker 还是先主线程画）。
     * 只看显示车道：预取车道是投机渲染，它的打开状态不决定可见页走哪条路。
     */
    has_document(pdfDoc) {
        return this._display.has_document(pdfDoc) === true;
    }

    /**
     * 同步查询：该页是否还有真实请求（排队或在途）。空白页补扫据此区分
     * 「正在慢慢画」与「承诺卡死、其实没有任何任务」。两条车道都算：预取车道
     * 对同一页的在途栅格化同样是真实任务，force 接管只会把成果作废重来。
     */
    has_page_request(pageNum) {
        if (this._display.has_page_request(pageNum) === true) return true;
        return this._prefetch?.has_page_request(pageNum) === true;
    }

    close_document() {
        this._display.close_document();
        this._prefetch?.close_document();
        this._prefetch_doc = null;
        this._prefetch_target = null;
        this._prefetch_ready = false;
        this._prefetch_open_failed = false;
        this._display_faulted = false;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        try { this._display.destroy(); } catch (_) {}
        try { this._prefetch?.destroy(); } catch (_) {}
        this._prefetch = null;
        this._prefetch_doc = null;
        this._prefetch_ready = false;
    }
}
