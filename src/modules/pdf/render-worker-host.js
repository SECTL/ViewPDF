/**
 * PDF 渲染线程宿主（主线程侧单例）。
 *
 * 职责：
 * - worker 生命周期管理（懒创建、崩溃检测）
 * - 文档字节投递（优先 transfer main.js 留存的原始字节；取不到才 getData() 复制）
 * - 请求调度：三条车道按优先级分流 ——
 *     主队列（正文可见页 unshift 优先 / 预渲染 push 兜底）
 *     缩略图车道（侧边栏图片，只吃余量槽位，正文有活一律让路）
 *     尺寸测量车道（三条全空才派发）
 * - 按页取消：force 重渲染、虚拟化卸载、关文档时停掉在途任务
 *
 * 失败语义：渲染线程是纯加速层，不承担正确性。单次崩溃不判死刑：终止当前
 * worker，退避后由下一次请求懒重建并重开文档；同一时间窗内反复崩溃才彻底禁用。
 * 调用方（document_reader）在不可用/退避/内存拒绝时回退主线程渲染，并按安全
 * 像素上限收敛回退分辨率（8K 整页同步栅格化会冻死主线程）。
 */
import { open_trace } from '../perf/open-trace.js';
import {
    PDF_RENDER_DISPLAY_MAX_INFLIGHT,
    PDF_RENDER_SIDEBAR_MAX_INFLIGHT,
} from './reader/constants.js';

function _cancelled_error() {
    const err = new Error('render cancelled');
    err.name = 'RenderingCancelledException';
    return err;
}

/** 结构化错误：渲染线程被禁用（反复崩溃 / destroy / 构造失败）。不可重试。 */
function _worker_unavailable_error(cause) {
    const err = new Error('render worker unavailable'
        + (cause ? ': ' + String(cause.message || cause) : ''));
    err.name = 'WorkerUnavailableError';
    err.code = 'worker-unavailable';
    err.retryable = false;
    err.worker_unavailable = true;
    return err;
}

/** 结构化错误：崩溃后退避中，请求暂不派发。可重试（退避结束后下一次请求会懒重启）。 */
function _worker_restarting_error(retry_after_ms = 0) {
    const err = new Error('render worker restarting');
    err.name = 'WorkerRestartingError';
    err.code = 'worker-restarting';
    err.retryable = true;
    err.worker_restarting = true;
    err.retry_after_ms = Math.max(0, retry_after_ms | 0);
    return err;
}

/** 结构化错误：worker 崩溃，在途请求被拒绝。可重试（重启后重开文档）。 */
function _worker_crashed_error(reason) {
    const err = new Error('render worker crashed: ' + reason);
    err.name = 'WorkerCrashedError';
    err.code = 'worker-crashed';
    err.retryable = true;
    err.worker_crashed = true;
    return err;
}

/**
 * 结构化错误：请求在限定时间内没有任何结果（worker 可能已卡死）。
 *
 * 与取消刻意区分：取消是预期路径（调用方丢弃即可），超时必须**可重试**，
 * 否则一次驱动的 GPU 挂起就会让该页永远停在占位。
 */
function _worker_timeout_error(kind, timeout_ms) {
    const err = new Error('render worker ' + kind + ' timed out after ' + timeout_ms + 'ms');
    err.name = 'WorkerTimeoutError';
    err.code = 'worker-timeout';
    err.retryable = true;
    err.timed_out = true;
    err.kind = kind;
    err.timeout_ms = Math.max(0, timeout_ms | 0);
    return err;
}

/** 把 worker 的 render-error 字段还原成带结构的错误（取消语义不经过这里）。 */
function _worker_render_error(msg) {
    const err = new Error(msg?.error || 'worker render failed');
    err.name = 'WorkerRenderError';
    err.kind = msg?.kind || 'other';
    err.code = msg?.code || ('worker-' + err.kind);
    err.memory = msg?.memory === true;
    err.too_large = msg?.tooLarge === true;
    err.parse = msg?.parse === true;
    // GPU/上下文丢失类失败：调用方只做一次降 DPR 重试，绝不整页回主线程。
    err.gpu = msg?.gpu === true || err.kind === 'gpu';
    err.retryable = msg?.retryable === true;
    return err;
}

export class PdfRenderWorkerHost {
    /**
     * @param {object} [opts] 车道选项（单 worker 用法不传，行为与旧实现完全一致）
     * @param {'display'|'prefetch'} [opts.lane] 车道名（仅诊断/上报用）
     * @param {boolean} [opts.open_on_demand] 文档按需 Range 加载（预取车道的显式豁免，
     *   见 AGENTS.md「PDF 全量加载」：显示车道必须保持全量）
     * @param {object} [opts.memory_budget] 本 worker 的画布/解析预算（由车道管理器分摊）
     * @param {Function} [opts.on_state_change] 状态变化回调（供车道管理器仲裁）
     * @param {Function} [opts.dispatch_gate] 派发闸门：返回 false 时主队列不派发
     */
    constructor(opts = {}) {
        this.available = typeof Worker !== 'undefined';
        this._lane = opts.lane || 'display';
        this._open_on_demand = opts.open_on_demand === true;
        this._memory_budget = opts.memory_budget || null;
        this._on_state_change = typeof opts.on_state_change === 'function'
            ? opts.on_state_change : null;
        this._dispatch_gate = typeof opts.dispatch_gate === 'function'
            ? opts.dispatch_gate : null;
        this._worker = null;
        this._cur_doc = null;           // 当前已成功投递的 PDFDocumentProxy（身份键）
        this._open_failed_doc = null;   // 打开失败的文档：本会话内不再重试（快速失败）
        // 文档代号：close_document() 会 +1。open 等待者被 close 取消后，
        // catch 在微任务里才跑；靠代号区分「真的打开失败」和「只是被关闭」，
        // 避免把刚关闭的文档永久标记成失败（此后整份文档只能主线程渲染）。
        this._doc_generation = 0;
        this._open_serial = Promise.resolve(); // open 串行化：换文档先关旧再投新
        this._req_id = 0;
        this._open_waiters = new Map(); // openId -> {resolve, reject}
        this._queue = [];               // 待派发：{reqId, pageNum, cssW, dpr}
        this._pending = new Map();      // reqId -> {resolve, reject, pageNum}（已入队未派发）
        this._inflight = new Map();     // reqId -> {resolve, reject, pageNum}（已派发给 worker）
        this._by_page = new Map();      // 合流 key -> reqId（默认 pageNum；独立消费方带前缀），取消按页定位
        // 在途渲染上限：与主线程路径 _RENDER_MAX 口径一致，并受全局 ≤8 并发
        // 的显示车道分区约束（见 reader/constants.js 的 PDF_RENDER_* 常量）。
        this._max_inflight = Math.max(1, Math.min(2, PDF_RENDER_DISPLAY_MAX_INFLIGHT));
        // 在途位图的字节上限（0 = 只按条数，旧行为）。条数上限完全不懂位图多大：
        // 1080p 一页 ≈20MB、4K fit-width 一页 ≈78MB，两条在途就从 40MB 变成 156MB，
        // 且与显示画布、L1、挂起提交同时存在。由阅读器按位图缓存预算注入
        // （set_inflight_byte_cap），至少放行一条，避免单页超上限时永不派发。
        this._max_inflight_bytes = 0;
        this._inflight_bytes = 0;
        this._prerender_queue_max = 24; // 容纳 ±10 窗口的 20 页预渲染（换目标时由
                                        // cancel_queued_prerenders 清掉旧项，不靠上限丢弃）；
                                        // 并发仍受 _prerender_max_inflight=1 闸门限制
        this._prerender_max_inflight = 1; // 预渲染并发闸门：2 个在途槽位里最多 1 个给预渲染，
                                          // 永远留 1 个给正文（翻页/手势/批注），
                                          // 防止 ±10 的后台预渲染把正常操作挤到队尾。
        // 侧边栏缩略图专用车道（与主队列物理分开）。缩略图不是用户正在看的东西，
        // 绝不能把正文可见页的栅格化槽位占满：过去它和正文共用 2 个在途槽位，
        // 滚侧边栏时正文会排在整页栅格化后面，表现为一滚动页面就掉帧/翻页变慢。
        // 现在它只吃「主队列空出来的余量槽位」，且最多 1 个在途；正文请求到达
        // 时会优先牺牲缩略图（见 render() 的抢占段）。
        this._thumb_queue = [];
        this._thumb_max_inflight = Math.max(1, PDF_RENDER_SIDEBAR_MAX_INFLIGHT);
        // 页面尺寸回填（measure）走独立低优先级队列：三条车道全空才派发，
        // 绝不抢占可见页的栅格化槽位。上限 2，与渲染在途量同阶。
        this._measure_queue = [];
        this._measure_pending = new Map();
        this._measure_max_inflight = 2;
        // 排队上限：measure 是后台投机回填，积压再多也只会更过期。无上限时
        // 一次全文档回填 + 渲染车道长期饱和就能把它堆成无界内存（每条都持有
        // resolve/reject 与闭包）。超限丢最旧的一条（调用方已有 fetch 失败兜底）。
        this._measure_queue_max = 32;
        // ===== 崩溃重启（有界）=====
        // 渲染线程是加速层：一次崩溃不该让整条线程永久死亡（旧的 available=false
        // 会把后续每一页都赶回主线程全分辨率栅格化，高分屏下直接冻住应用）。
        // 策略：崩溃后在退避期内不重建；下一次请求（ensure_document）懒重建并
        // 重开文档。同一时间窗内崩溃到上限则彻底禁用，避免「崩溃-重启-再崩溃」。
        this._now = () => Date.now();   // 测试注入假时钟
        this._crash_window_ms = 60 * 1000;
        this._max_crashes_in_window = 2; // 第 1 次崩溃允许重启，第 2 次禁用
        this._crash_times = [];
        this._restart_backoff_ms = 500;
        this._restart_not_before = 0;
        this._disabled_reason = null;
        // ===== 看门狗（有界）=====
        // worker 是独立线程/全局：一条永不 settle 的 promise（病态 PDF 页、GPU
        // 驱动挂起、transfer 丢失）会让 _inflight 永不清空、字节账本永久占用，
        // 之后每条渲染都排在字节闸门后面永远不派发。超时必须远超正常慢渲染：
        // 4K 整页实测数百 ms 到数秒，CPU 满载时再放大一个量级，30s 不会误杀；
        // 真挂死的请求最多多等一个宽限期。
        this._render_timeout_ms = 30 * 1000;
        // open 含解析 xref/首页/字体：192MB 文档首屏实测 ~8s（含 IPC），
        // 留 2.5 倍余量；外部 Range 流卡住时也不至于永远占着 open 串行链。
        this._open_timeout_ms = 20 * 1000;
        // 超时后先发 cancel 再等这么久：pdf.js 的取消在 operator 边界生效，
        // 大图片算子可能要一会儿；宽限期内仍无任何回复才判定线程无响应，
        // 走既有的有界重启（终止 + 退避 + 按需懒重建）。
        this._watchdog_grace_ms = 3 * 1000;
        this._timed_out_requests = 0;   // 诊断计数（超时触发次数）
        // worker 自己兜住的异常（全局 error/unhandledrejection 守卫上报）：
        // 只记诊断，不重启、不失败在途请求。有界保存，避免刷屏。
        this._worker_faults = [];
    }

    /** 是否走缩略图专用车道。显式 lane:'thumb' 优先，兼容按合流通道名判定。 */
    _is_thumb_lane(opts) {
        if (opts?.lane === 'thumb') return true;
        return typeof opts?.coalesce_key === 'string' && opts.coalesce_key.startsWith('thumb');
    }

    /**
     * 设置在途位图字节上限（0 = 不限制）。阅读器在每次派发前按当前档位的位图
     * 缓存预算注入：4K 整页超过预算时正文栅格化自动串行（一次只保留一份在途
     * 位图），1080p 一页远小于预算时行为与只按条数完全一致。
     */
    set_inflight_byte_cap(bytes) {
        const v = Number(bytes);
        const next = (Number.isFinite(v) && v > 0) ? v : 0;
        if (this._max_inflight_bytes === next) return;
        this._max_inflight_bytes = next;
        // 上限变化可能让此前被字节闸门挡住的请求重新可派发（放宽时）。
        if (this._worker) this._drain();
    }

    _ensure_worker() {
        if (this._worker) return this._worker;
        if (!this.available) return null;
        // 崩溃退避期内不重建：懒重启由退避结束后的下一次请求触发。
        if (this._restart_not_before > this._now()) return null;
        this._restart_not_before = 0;
        // new URL(..., import.meta.url)：worker 地址相对本模块解析，而不是相对
        // 页面 URL。字符串路径只在页面位于站点根时才正确，一旦入口变了（子路径/
        // 内嵌页面）就会 404 成 HTML，worker 静默失败、整条渲染线程回退主线程。
        this._worker = new Worker(new URL('./render-worker.js', import.meta.url), { type: 'module' });
        this._worker.onmessage = (e) => this._on_message(e.data);
        this._worker.onerror = (e) => {
            this._on_worker_down('worker error: ' + (e?.message || 'unknown'));
        };
        this._worker.onmessageerror = () => this._on_worker_down('worker messageerror');
        return this._worker;
    }

    /** 是否处于「崩溃后等待懒重启」的退避窗口（阅读器据此保留占位/压低回退分辨率）。 */
    is_restarting() {
        return this.available && !this._worker && this._restart_not_before > this._now();
    }

    /**
     * 本车道是否还有未完成的工作（排队 / 已派发 / 打开中 / 测量中）。
     * 车道管理器用它做仲裁：显示车道有任何需求时，预取车道一律停止派发新任务。
     */
    has_demand() {
        return this._open_waiters.size > 0 ||
            this._pending.size > 0 ||
            this._inflight.size > 0 ||
            this._queue.length > 0 ||
            this._thumb_queue.length > 0 ||
            this._measure_pending.size > 0 ||
            this._measure_queue.length > 0;
    }

    /** 主队列此刻是否还有可派发的余量（有线程、有槽位、有排队项）。 */
    can_dispatch() {
        return !!this._worker && this._inflight.size < this._max_inflight &&
            this._queue.length > 0;
    }

    /**
     * 测量车道是否还有可派发的余量（_drain 与预取窗口共用）。
     * 并发闸门只数**已派发**的 measure：等待表同时装着排队项（measure()
     * 入队时就写进它），直接数表大小会让一批 8 条只派发 1 条、其余永远排不上；
     * has_demand() 也随之为真，把预取车道永久暂停。
     * 差值 = 在途数（每个排队项恰好对应一条队列项，派发只出队不删表，
     * 队列上限淘汰则两边同时删）。
     */
    _measure_can_dispatch() {
        const queued = this._measure_queue.length;
        return queued > 0 &&
            this._measure_pending.size - queued < this._measure_max_inflight;
    }

    /** 预取窗口调度用：measure 有活且三条 render 车道全空时才算「值得开窗」。 */
    can_dispatch_measure() {
        return !!this._worker && this._measure_can_dispatch() &&
            this._inflight.size === 0 && this._queue.length === 0 &&
            this._thumb_queue.length === 0;
    }

    /**
     * 状态变化上报（唯一出口，异常一律吞掉）。
     * 车道管理器据此知道「显示车道空了 → 可以让预取跑」「显示车道崩了 → 预取必须停」。
     * 绝不让回调的异常影响本线程的请求处理。
     */
    _notify_state(type) {
        if (!this._on_state_change) return;
        try {
            this._on_state_change({
                lane: this._lane,
                type,
                available: this.available,
                restarting: this.is_restarting(),
            });
        } catch (_) { /* 观察者的异常不得影响渲染线程 */ }
    }

    /** 本 worker 的内存预算（只带合法正数；未配置时返回 null = worker 用默认上限）。 */
    _memory_budget_message() {
        const b = this._memory_budget;
        if (!b) return null;
        const out = {};
        for (const k of ['canvas_bytes', 'parsed_bytes', 'page_cache_max',
            'near_term_radius', 'temp_canvas_max', 'pool_max_bytes']) {
            const v = Number(b[k]);
            if (Number.isFinite(v) && v > 0) out[k] = Math.floor(v);
        }
        return Object.keys(out).length ? out : null;
    }

    /* ===== 看门狗 ===== */

    /** Node 的定时器对象有 unref（浏览器是数字）。看门狗绝不能拖住进程退出。 */
    _unref_timer(t) {
        try { t?.unref?.(); } catch (_) {}
    }

    /** 给一条已派发的请求挂看门狗。entry 必须有 settled 字段与 watchdog_timer。 */
    _arm_watchdog(entry, kind, timeout_ms) {
        if (!entry) return;
        entry.watchdog_kind = kind;
        entry.timed_out = false;
        entry.watchdog_timer = setTimeout(() => this._on_watchdog_timeout(entry, kind), timeout_ms);
        this._unref_timer(entry.watchdog_timer);
    }

    /** 撤掉一条请求的看门狗（正常完成 / 出错 / 被清空时必须调用）。 */
    _clear_watchdog(entry) {
        if (!entry) return;
        if (entry.watchdog_timer != null) {
            clearTimeout(entry.watchdog_timer);
            entry.watchdog_timer = null;
        }
        if (entry.grace_timer != null) {
            clearTimeout(entry.grace_timer);
            entry.grace_timer = null;
        }
    }

    /** 请求收尾：标记 settled 并撤掉看门狗；迟到的定时器回调一律空转。 */
    _settle_entry(entry) {
        if (!entry || entry.settled) return false;
        entry.settled = true;
        this._clear_watchdog(entry);
        return true;
    }

    /**
     * 看门狗到期：先礼后兵。
     *  - render：先发 cancel（pdf.js 在 operator 边界检查），再等一个宽限期；
     *  - open / measure：没有可取消的句柄，只等宽限期。
     * 宽限期内任何回复都算「线程还活着」，由 _on_message 正常收尾。
     */
    _on_watchdog_timeout(entry, kind) {
        entry.watchdog_timer = null;
        if (entry.settled) return;
        entry.timed_out = true;
        this._timed_out_requests++;
        if (kind === 'render' && entry.reqId != null) {
            try { this._worker?.postMessage({ type: 'cancel', req: entry.reqId }); } catch (_) {}
        }
        entry.grace_timer = setTimeout(
            () => this._on_watchdog_grace_expired(entry, kind), this._watchdog_grace_ms);
        this._unref_timer(entry.grace_timer);
    }

    /**
     * 宽限期也过了：请求仍无任何回复 → 线程判定无响应。
     *
     * 顺序是关键：先把这条请求从各自的表里摘掉并释放字节账本，再走
     * _on_worker_down。否则 _fail_all 会先把它以「crashed」拒绝，调用方
     * 就分不清「线程崩溃」与「这条请求超时」（前者要重开文档，后者只重试该页）。
     */
    _on_watchdog_grace_expired(entry, kind) {
        entry.grace_timer = null;
        if (entry.settled) return;
        const timeout_ms = kind === 'open' ? this._open_timeout_ms : this._render_timeout_ms;
        const err = _worker_timeout_error(kind, timeout_ms);
        if (kind === 'open') {
            if (this._open_waiters.get(entry.id) === entry) this._open_waiters.delete(entry.id);
        } else if (kind === 'measure') {
            if (this._measure_pending.get(entry.reqId) === entry) this._measure_pending.delete(entry.reqId);
        } else {
            if (this._inflight.get(entry.reqId) === entry) this._inflight.delete(entry.reqId);
            this._release_inflight_bytes(entry);
            if (entry.key != null && this._by_page.get(entry.key) === entry.reqId) {
                this._by_page.delete(entry.key);
            }
        }
        this._settle_entry(entry);
        entry.reject(err);
        if (kind !== 'open') this._drain();
        // 宽限期内连一句回复都没有：按崩溃处理（终止 + 退避 + 有界懒重启）。
        this._on_worker_down('watchdog: ' + kind + ' timeout');
    }

    _on_message(msg) {
        switch (msg?.type) {
            case 'opened': {
                const w = this._open_waiters.get(msg.id);
                if (w) {
                    this._open_waiters.delete(msg.id);
                    // 宽限期内的迟到回复：线程还活着，正常收尾（看门狗撤掉）。
                    this._settle_entry(w);
                    w.resolve(true);
                }
                this._notify_state('opened');
                break;
            }
            case 'open-error': {
                const w = this._open_waiters.get(msg.id);
                if (w) {
                    this._open_waiters.delete(msg.id);
                    this._settle_entry(w);
                    w.reject(new Error(msg.error || 'open failed'));
                }
                break;
            }
            case 'render-done': {
                const p = this._inflight.get(msg.req);
                if (p) {
                    this._inflight.delete(msg.req);
                    this._release_inflight_bytes(p);
                    if (this._by_page.get(p.key) === msg.req) this._by_page.delete(p.key);
                    p.resolve({ bitmap: msg.bitmap, width: msg.width, height: msg.height, pageW: msg.pageW, pageH: msg.pageH });
                    // 结算放在 resolve 之后：不改变既有调用顺序，只撤看门狗/标记。
                    this._settle_entry(p);
                } else {
                    // 无人接收的位图（close_document/worker 崩溃时 _fail_all 已清空在途表，
                    // 而 worker 已完成的位图仍会 transfer 回来）。ImageBitmap 不吃 GC 提示，
                    // 不 close 就是一块常驻的位图内存，必须显式释放。
                    try { msg.bitmap?.close?.(); } catch (_) {}
                }
                this._drain();
                break;
            }
            case 'render-error': {
                const p = this._inflight.get(msg.req);
                if (p) {
                    this._inflight.delete(msg.req);
                    this._release_inflight_bytes(p);
                    if (this._by_page.get(p.key) === msg.req) this._by_page.delete(p.key);
                    // 取消语义完全不变；其余失败带回结构化分类（memory / tooLarge /
                    // parse / gpu / retryable），调用方据此决定回退分辨率或保留占位。
                    // 看门狗已经发过 cancel 的请求：即使 worker 回的是 cancelled，
                    // 也要报「超时（可重试）」而不是「取消」——取消会被调用方静默丢弃，
                    // 该页就永远停在占位上了。
                    const err = p.timed_out && msg.cancelled
                        ? _worker_timeout_error('render', this._render_timeout_ms)
                        : msg.cancelled
                            ? _cancelled_error()
                            : _worker_render_error(msg);
                    this._settle_entry(p);
                    p.reject(err);
                }
                this._drain();
                break;
            }
            case 'measured': {
                const p = this._measure_pending.get(msg.req);
                if (p) {
                    this._measure_pending.delete(msg.req);
                    this._settle_entry(p);
                    p.resolve({ width: msg.width, height: msg.height });
                }
                this._drain();
                break;
            }
            case 'measure-error': {
                const p = this._measure_pending.get(msg.req);
                if (p) {
                    this._measure_pending.delete(msg.req);
                    this._settle_entry(p);
                    p.reject(new Error(msg.error || 'worker measure failed'));
                }
                this._drain();
                break;
            }
            case 'worker-fault': {
                // 渲染线程内部已兜住的异常：线程仍在正常服务，
                // 绝不能当成崩溃重启（那会把“一条消息出错”升级成“整份文档重开”）。
                this._worker_faults.push({
                    kind: msg.kind || 'error',
                    error: String(msg.error || ''),
                    dropped_type: msg.dropped_type || null,
                    at: this._now(),
                });
                if (this._worker_faults.length > 10) {
                    this._worker_faults.splice(0, this._worker_faults.length - 10);
                }
                console.warn('[render-worker-host] worker 内部异常（线程继续）:', msg.kind, msg.error);
                break;
            }
            case 'fatal': {
                console.warn('[render-worker-host] worker 内部异常:', msg.error);
                this._on_worker_down('fatal: ' + msg.error);
                break;
            }
        }
    }

    /**
     * worker 崩溃/不可用：终止当前实例，所有在途请求按结构化错误拒绝。
     *
     * 有界重启（不是永久死亡）：同一时间窗内第 1 次崩溃只安排退避，下一次
     * ensure_document 懒重建并重开文档；窗口内第 2 次崩溃才彻底禁用。
     * 旧实现无条件 available=false，之后每一页都回退主线程全分辨率栅格化，
     * 高分屏下正是「渲染线程一崩整个应用就冻住」的那条链。
     */
    _on_worker_down(reason) {
        if (!this._worker) return;   // 已经下线：onerror + fatal 双报只记一次
        const worker = this._worker;
        // 先摘引用再 terminate：terminate 若同步触发 onerror，重入会看到 null，
        // 否则一次崩溃被记两次，第 2 次就直接禁用整条线程。
        this._worker = null;
        try { worker.terminate(); } catch (_) {}
        this._register_worker_failure(reason);
    }

    /** 崩溃记账（唯一实现）：有界重启 / 彻底禁用 / 清空全部表与账本。 */
    _register_worker_failure(reason) {
        const now = this._now();
        this._crash_times.push(now);
        this._crash_times = this._crash_times.filter(t => now - t <= this._crash_window_ms);
        const crashes = this._crash_times.length;
        const err = _worker_crashed_error(reason);
        // 在途 open 的 catch 靠代号认出「这次不是打开失败」：不自增的话它会把
        // 文档钉成永久失败，重启后再也打不开。
        this._doc_generation += 1;
        this._fail_all(err);
        this._cur_doc = null;
        this._open_failed_doc = null;
        if (crashes >= this._max_crashes_in_window) {
            this.available = false;
            this._disabled_reason = reason;
            console.warn('[render-worker-host] 渲染线程反复崩溃，本次会话禁用:', reason);
        } else {
            this._restart_not_before = now + this._restart_backoff_ms * (2 ** (crashes - 1));
            console.warn('[render-worker-host] 渲染线程崩溃，退避后按需重启:', reason,
                `(+${this._restart_not_before - now}ms)`);
        }
        this._notify_state('crash');
    }

    /**
     * 撤掉所有在途请求的看门狗。
     * _fail_all 必须在拒绝之前调用：拒绝后调用方的续体会在微任务里跑，
     * 而看门狗定时器仍会按原定时间触发；届时 worker 可能已经重启，
     * 迟到的看门狗会把新线程误杀。
     */
    _settle_all_watchdogs() {
        for (const w of this._open_waiters.values()) this._settle_entry(w);
        for (const p of this._inflight.values()) this._settle_entry(p);
        for (const p of this._measure_pending.values()) this._settle_entry(p);
    }

    _fail_all(err) {
        this._settle_all_watchdogs();
        for (const w of this._open_waiters.values()) w.reject(err);
        this._open_waiters.clear();
        for (const p of this._pending.values()) p.reject(err);
        this._pending.clear();
        for (const p of this._inflight.values()) p.reject(err);
        this._inflight.clear();
        // 在途表已清空：字节账本一并归零（否则一次 worker 崩溃就永久卡住字节闸门）
        this._inflight_bytes = 0;
        for (const p of this._measure_pending.values()) p.reject(err);
        this._measure_pending.clear();
        this._measure_queue.length = 0;
        this._queue.length = 0;
        this._thumb_queue.length = 0;
        this._by_page.clear();
    }

    /** 释放一条在途请求占用的字节额度（render-done / render-error 唯一出口） */
    _release_inflight_bytes(p) {
        const bytes = Math.max(0, p?.bytes | 0);
        if (bytes) this._inflight_bytes = Math.max(0, this._inflight_bytes - bytes);
    }

    /**
     * 字节闸门判定（唯一定义：_drain 的派发闸门与 render() 的抢占判定共用）。
     * 在途账本为空时永不拦截 = 「至少放行一条」：4K 单页本身就超上限时也必须能派发。
     */
    _byte_gate_blocked(est_bytes) {
        return this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
            this._inflight_bytes + (est_bytes || 0) > this._max_inflight_bytes;
    }

    /**
     * 在途位图内存快照（只读）。渲染线程跑在另一个线程/全局里，统一内存报告
     * 拿不到它的账本；这里把宿主侧的「已派发未完成的位图字节估计」暴露出来，
     * 高压测试可以一起审计。
     * @returns {{bytes:number, cap:number, count:number}} cap=0 表示只按条数限制
     */
    inflight_memory_report() {
        return {
            bytes: this._inflight_bytes,
            cap: this._max_inflight_bytes,
            count: this._inflight.size,
        };
    }

    /**
     * 同步查询：该文档是否已在渲染线程就绪（不等待、不触发打开）。
     * 首帧用它决定「等 worker 解析完」还是「先用主线程画出来」。
     */
    has_document(pdfDoc) {
        return !!(pdfDoc && this.available && this._cur_doc === pdfDoc);
    }

    /**
     * 同步查询：该页是否还有真实的渲染请求（排队或在途）。
     * 空白页补扫据此区分「正在慢慢画」与「承诺卡死、其实没有任何任务」。
     */
    has_page_request(pageNum) {
        return this._by_page.has(pageNum) || this._by_page.has('thumb:' + pageNum);
    }

    /**
     * 确保渲染线程已装载该文档。按 pdfDoc 对象身份记忆：
     * 同一文档重复调用零开销；换文档自动关闭旧文档；
     * 打开失败按文档记忆，本会话内快速失败（不再反复拷贝字节）。
     * @returns {Promise<boolean>} 是否可用（false = 调用方回退主线程路径）
     */
    ensure_document(pdfDoc) {
        if (!this.available || !pdfDoc) return Promise.resolve(false);
        if (this._cur_doc === pdfDoc) return Promise.resolve(true);
        if (this._open_failed_doc === pdfDoc) return Promise.resolve(false);
        const gen = this._doc_generation;
        this._open_serial = this._open_serial
            .then(() => this._open_doc(pdfDoc, gen))
            .catch(() => false);
        return this._open_serial;
    }

    /**
     * 有界等待：超过 ms 没有结果就按结构化 open 超时拒绝。
     * 原 promise 仍可能稍后失败，先挂 noop catch，绝不把超时变成 unhandled rejection。
     */
    _race_timeout(promise, ms, kind = 'open') {
        let timer = null;
        const guarded = Promise.resolve(promise);
        guarded.catch(() => {});
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(_worker_timeout_error(kind, ms)), ms);
            this._unref_timer(timer);
        });
        return Promise.race([guarded, timeout]).finally(() => {
            if (timer != null) clearTimeout(timer);
        });
    }

    /**
     * 建一个 open 等待者并挂看门狗。
     * open 没有逐请求的取消句柄：超时后只能等宽限期，仍无回复就按线程无响应
     * 走有界重启（_on_watchdog_grace_expired）。
     */
    _new_open_waiter(id) {
        let resolve, reject;
        const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        const entry = {
            id, resolve, reject, settled: false, timed_out: false,
            watchdog_timer: null, grace_timer: null,
        };
        this._open_waiters.set(id, entry);
        this._arm_watchdog(entry, 'open', this._open_timeout_ms);
        return promise;
    }

    async _open_doc(pdfDoc, gen = this._doc_generation) {
        // 串行链中前一个请求可能已把同一文档装载完成
        if (this._cur_doc === pdfDoc) return true;
        if (this._open_failed_doc === pdfDoc) return false;
        // close 可能发生在排队期间（此时连 open waiter 都还没建，_fail_all
        // 不会触达本次调用）。只看 catch 里的代号会漏这种竞态，直接放弃。
        if (gen !== this._doc_generation) return false;

        // 阶段 B：URL 路径 —— 只把地址交给 worker，它自己按 Range 从本地流服务取字节。
        // 192MB 的整份 transfer 是此前首屏最大的单项（实测 5.1s）。
        const docUrl = pdfDoc?._vpPdfUrl;
        if (typeof docUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d+\//.test(docUrl)) {
            const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
            open_trace('render:open-start');
            try {
                if (gen !== this._doc_generation) return false;
                // 退避中/已禁用时 _ensure_worker 返回 null：本次回退即可，
                // 绝不能把文档钉成永久失败（重启后还要用它）。
                const worker = this._ensure_worker();
                if (!worker) return false;
                const id = ++this._req_id;
                // chunkSize 必须与主线程同口径：pdf.js 要求 contentLength > 2*rangeChunkSize,
                // 否则判定"不支持 Range"，文档根本打不开。worker 侧无法自己知道文件大小，
                // 所以由主线程算好后随 open 消息带过来。
                const chunk = pdfDoc?._vpRangeChunk;
                // 系统字体补全开关随文档带过来（pdfDoc._vpUseSystemFonts，由 main.js attach 时挂上）。
                // 开启时 worker 用 FontFace 路径渲染特殊字符，不再回主线程。
                const useSystemFonts = pdfDoc?._vpUseSystemFonts === true;
                const budget = this._memory_budget_message();
                worker.postMessage({
                    type: 'open', id, url: docUrl,
                    ...(Number(chunk) > 0 ? { chunkSize: Number(chunk) } : {}),
                    ...(useSystemFonts ? { useSystemFonts: true } : {}),
                    ...(budget ? { memoryBudget: budget } : {}),
                    // 预取车道按需 Range 加载（AGENTS.md「PDF 全量加载」的显式豁免）：
                    // 预取只是加速层，拉整份文件会把内存与本地流服务都翻倍。
                    ...(this._open_on_demand ? { onDemand: true } : {}),
                });
                // 等待者必须在 postMessage 成功之后才建：post 同步抛错时若已建，
                // 它的看门狗会在宽限期后拒绝一条没人 await 的 promise（unhandled）。
                // worker 的回复永远异步，先发后建不会漏消息。
                await this._new_open_waiter(id);
                this._cur_doc = pdfDoc;
                open_trace('render:open-done', {
                    ms: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0),
                });
                return true;
            } catch (e) {
                console.warn('[render-worker-host] URL 投递失败，本次回退主线程渲染:', e);
                // 超时不钉死文档：worker 可能只是慢，下次仍可再试。
                // （_new_open_waiter 的看门狗抛 WorkerTimeoutError；旧的
                //   _with_timeout 路径抛 RenderTimeoutError，两者都算超时。）
                if (e?.name !== 'RenderTimeoutError' && e?.name !== 'WorkerTimeoutError'
                    && gen === this._doc_generation) {
                    this._open_failed_doc = pdfDoc;
                }
                return false;
            }
        }

        let bytes;
        let from_source = false;
        try {
            // main.js 在 getDocument 时给 pdf.js 的是副本，原始字节没人持有，
            // 可直接 transfer —— 省掉 getData() + set() 两次全量拷贝。
            // 取不到（老 pdfDoc / 非完整视图 / 已 transfer 过）就走原来的复制路径。
            const src = pdfDoc?._vpSourceBytes;
            if (src instanceof Uint8Array
                && src.byteOffset === 0
                && src.byteLength === src.buffer.byteLength) {
                bytes = src;
                from_source = true;
                // 必须在 postMessage 前清空：串行链里下一次 ensure_document
                // 不能再次 transfer 已经 detach 的 buffer。
                pdfDoc._vpSourceBytes = null;
            } else {
                // getData() 返回原字节副本；再复制一份以 transfer（零拷贝移交，
                // 避免与 pdf.js 内部持有的缓冲共享所有权）。
                // getData 也可能永不 settle（pdf.js 内部挂起）：有界等待，超时按
                // open 失败处理，而不是让整条 open 串行链永远卡住。
                const raw = await this._race_timeout(pdfDoc.getData(), this._open_timeout_ms, 'open');
                bytes = new Uint8Array(raw.length);
                bytes.set(raw);
            }
        } catch (e) {
            console.warn('[render-worker-host] 读取文档字节失败:', e);
            if (gen === this._doc_generation) this._open_failed_doc = pdfDoc;
            return false;
        }

        try {
            if (gen !== this._doc_generation) {
                // 期间被 close：字节还没 transfer，还回去供下次打开再用。
                if (from_source && bytes.byteLength > 0) { try { pdfDoc._vpSourceBytes = bytes; } catch (_) {} }
                return false;
            }
            const worker = this._ensure_worker();
            if (!worker) {
                if (from_source && bytes.byteLength > 0) { try { pdfDoc._vpSourceBytes = bytes; } catch (_) {} }
                return false;
            }
            const id = ++this._req_id;
            const useSystemFonts = pdfDoc?._vpUseSystemFonts === true;
            const budget = this._memory_budget_message();
            worker.postMessage({
                type: 'open', id, data: bytes,
                ...(useSystemFonts ? { useSystemFonts: true } : {}),
                ...(budget ? { memoryBudget: budget } : {}),
            }, [bytes.buffer]);
            // 同 URL 路径：post 成功后才建等待者（见上方说明）。
            await this._new_open_waiter(id);
            this._cur_doc = pdfDoc;
            return true;
        } catch (e) {
            // postMessage 同步抛错时 transfer 没发生 → 还回去供下次再试。
            // 但 catch 也覆盖「postMessage 之后、worker 回复之前 close_document()：
            // _fail_all 拒绝 waiter」—— 那时 buffer 已被 detach（byteLength===0），
            // 回写它会在下次打开时把空 buffer 当完整来源投递，把文档永久钉成失败。
            if (from_source && bytes.byteLength > 0) {
                try { pdfDoc._vpSourceBytes = bytes; } catch (_) {}
            }
            console.warn('[render-worker-host] 文档投递失败，回退主线程渲染:', e);
            // 超时不钉死文档：worker 可能只是慢，下次仍可再试。
            if (e?.name !== 'RenderTimeoutError' && e?.name !== 'WorkerTimeoutError'
                && gen === this._doc_generation) {
                this._open_failed_doc = pdfDoc;
            }
            return false;
        }
    }

    /**
     * 请求渲染一页。is_prerender=true 进入队尾（预渲染让位于可见页），
     * 否则插队首（翻页升清不被后台预渲染挤占）。
     *
     * opts.coalesce_key：合流通道。默认按页码合流（同一消费方改参数时旧请求作废）；
     * 侧边栏缩略图这类**独立消费方**必须给单独的 key。否则它与正文对同一页的请求
     * 共用一条合流记录，互相取消——正文可见页渲染被缩略图取消后静默吞掉、无人重试，
     * 表现就是滚侧边栏时页面变空白/闪烁。
     * @returns {Promise<{bitmap: ImageBitmap, width: number, height: number, pageW: number, pageH: number}>}
     *   取消时 reject（name=RenderingCancelledException）；其他错误 reject 普通异常。
     */
    render(pageNum, cssW, dpr, is_prerender = false, rotation = 0, opts = {}) {
        if (!this.available) {
            return Promise.reject(_worker_unavailable_error());
        }
        // 崩溃退避中：明确拒绝（可重试），而不是入队后永远等不到派发。
        // 退避结束后下一次 ensure_document 会懒重启，请求自然恢复。
        if (!this._worker) {
            try { this._ensure_worker(); }
            catch (e) {
                // Worker 构造失败（地址/安全策略）：本线程不可用，回退主线程。
                this.available = false;
                return Promise.reject(_worker_unavailable_error(e));
            }
            if (!this._worker) {
                return Promise.reject(_worker_restarting_error(this._restart_not_before - this._now()));
            }
        }
        // 合流 key：同一通道内同页合流，跨通道互不干扰。cancel_render(pageNum)
        // 只作用于默认通道（正文），这正是它的语义。
        const is_thumb = this._is_thumb_lane(opts);
        // lane:'thumb' 但没给 coalesce_key 时也必须落到 thumb 合流通道：
        // 否则和正文共用 key，cancel_thumb 按 `thumb:<page>` 查找会静默失效。
        const key = opts.coalesce_key
            ? `${opts.coalesce_key}:${pageNum}`
            : (is_thumb ? `thumb:${pageNum}` : pageNum);
        const promise = new Promise((resolve, reject) => {
            const reqId = ++this._req_id;
            // est_bytes：调用方对本次位图字节的估计（w×h×4）。只用于在途字节闸门，
            // 缺省 0 = 不参与（与旧行为一致）。
            const est_bytes = Math.max(0, Number(opts?.est_bytes) | 0);
            // render_seq：调用方的渲染代次（单调递增）。用于识别「旧请求晚到」：
            // 旧请求绝不能取消更新的请求，否则新渲染被掐死、页面停在空白。
            const raw_seq = Number(opts?.render_seq);
            const seq = Number.isFinite(raw_seq) ? raw_seq : null;
            const item = { reqId, pageNum, cssW, dpr, is_prerender, rotation, key, est_bytes, seq };

            // 按页合流：同页旧请求立即作废（队列中直接出队；在途中向 worker 发 cancel）。
            // 调用方（document_reader）的 seq 守卫本就会丢弃过期结果，提前取消把
            // 渲染槽位让给最新参数——频繁缩放时不再出现「worker 忙着栅格化
            // 注定被丢弃的过期请求」，最新画面更快就位。
            const prev_id = this._by_page.get(key);
            let coalesced_inflight_id = null;   // 本次已发过 cancel 的在途 id，抢占段不得重复发
            if (prev_id != null) {
                const prev_meta = this._pending.get(prev_id) || this._inflight.get(prev_id);
                // 旧请求晚到（例如占位渲染在升清请求之后才走到宿主）：直接作废
                // 本次，绝不能取消更新的那条。否则新渲染以取消告终、无人重试，
                // 页面就一直空白到下一次缩放。
                if (seq != null && prev_meta?.seq != null && prev_meta.seq > seq) {
                    reject(_cancelled_error());
                    return;
                }
                // 旧请求可能排在主队列，也可能排在缩略图车道：两条都要找。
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
                    // 旧请求已派发给 worker：立即让出槽位给新请求，不要等 worker 回复。
                    // worker 可能卡死、或正在 _get_page 阶段（cancel 会被静默丢弃），
                    // 否则旧请求会永久占住 max_inflight 槽位，新请求无法派发，页面白屏。
                    // 条目移出在途表后必须 settle 掉它的看门狗定时器，否则宽限期后
                    // 会把线程误判成无响应而重启（同 cancel_render / cancel_thumb）。
                    const old = this._inflight.get(prev_id);
                    this._inflight.delete(prev_id);
                    this._release_inflight_bytes(old);
                    if (this._by_page.get(old.key) === prev_id) this._by_page.delete(old.key);
                    this._settle_entry(old);
                    old.reject(_cancelled_error());
                    try { this._worker?.postMessage({ type: 'cancel', req: prev_id }); } catch (_) {}
                }
            }

            // 优先级抢占：可见页请求到达时若在途槽位全被预渲染/缩略图占用，
            // 先牺牲缩略图（它只是缩略图，让开），再牺牲最新插入的预渲染在途任务
            // （进度最少、浪费最小），worker 回 cancelled 后 _drain 会优先派发本
            // 请求（unshift 在队首）。否则可见页要排在整页栅格化（大页可达数百 ms）
            // 之后——多指令并发下翻页升清明显延迟。
            //
            // 预渲染请求本身**绝不**抢占（2026-12 双 worker 改造）：它是全队列最低
            // 优先级，抢占别的后台任务只会把已栅格化的成果作废重来。单 worker 时
            // 也一样：预渲染之间互相抢占曾让 ±10 窗口每来一页就取消上一页。
            //
            // 字节闸门挡住本条正文时也必须视同「槽位已满」：4K 一页 ≈78MB 对
            // 96MB 上限，条数上还有空槽（size 1 < 2），旧条件不成立，可见页只能
            // 等整份后台预渲染栅格化完（数百 ms 到 1s+）。
            const byte_blocked = !is_thumb && !is_prerender && this._byte_gate_blocked(est_bytes);

            // 预渲染/缩略图队列上限：长距离滚动时积压的预渲染多数已离开视口
            // （过期），保留只会被逐个栅格化浪费线程时间。超限丢最旧的那个
            // （push 序最早、最可能过期）。被丢请求按取消语义 reject——调用方的
            // 后台链路对 RenderingCancelledException 有专门处理，不会卡队列。
            const cap_queue = is_thumb ? this._thumb_queue : this._queue;
            if (is_prerender || is_thumb) {
                const limit = is_thumb ? this._thumb_max_inflight * 2 : this._prerender_queue_max;
                let count = 0, oldest = null;
                for (const it of cap_queue) {
                    // 主队列里可见页请求是 unshift 到队首的，它可能是「最新」的
                    // 请求而不是最旧的预渲染。只把预渲染计入上限，否则队列一满
                    // 就会误杀刚翻到的那一页（占位路径还留着 _dr_placeholder_done，
                    // 整段手势期白屏）。缩略图车道里的项全是缩略图，无需过滤。
                    if (!is_thumb && !it.is_prerender) continue;
                    count++;
                    if (!oldest) oldest = it;
                }
                if (count >= limit && oldest) {
                    // 预取车道只收翻页预渲染，pages-render 按距离由近到远派发：
                    // 新到的这一条比队列里任何一条都远，直接作废它才保住近页。
                    // （淘汰队首会先丢近页，最后留下的全是远页。）显示车道维持
                    // 原口径：它还要服务首屏阶段的混合队列，既有探针钉住 FIFO。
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
            // 抢占放在**入队之后**：取消确认（同步或异步）会触发 _drain，此时新请求
            // 必须已经在队首，否则刚腾出的槽位会被下一条后台请求抢走，可见页又被
            // 字节闸门挡住，白白多等一整页栅格化。
            if (!is_thumb && !is_prerender && (this._inflight.size >= this._max_inflight || byte_blocked)) {
                let preempt_id = null;
                for (const [id, p] of this._inflight) {
                    if (id === coalesced_inflight_id) continue;  // 合流段刚取消过，不重复发
                    if (p.is_thumb) { preempt_id = id; break; }  // 缩略图第一个让位
                }
                if (preempt_id == null) {
                    for (const [id, p] of this._inflight) {
                        if (id === coalesced_inflight_id) continue;
                        if (p.is_prerender) preempt_id = id; // Map 迭代序=插入序，取最新
                    }
                }
                if (preempt_id != null) {
                    const old = this._inflight.get(preempt_id);
                    // 缩略图先牺牲：它只是侧边栏图片，抢占就是把它作废，必须与
                    // 合流路径同口径地当场释放槽位/字节、清合流键并结清承诺。
                    // 只发 cancel 的话，worker 的取消确认到达前可见页仍排在它后面
                    // （大页可达数百 ms），条目迟迟不回复时更会永久占着槽位。
                    // 预渲染保留旧语义（只 cancel，由取消确认释放槽位）：它的整页
                    // 画布仍在 worker 手里，提前释放字节会让字节闸门再放行一整页。
                    if (old?.is_thumb) {
                        this._inflight.delete(preempt_id);
                        this._release_inflight_bytes(old);
                        if (this._by_page.get(old.key) === preempt_id) this._by_page.delete(old.key);
                        // 先撤看门狗再拒绝：已结算过的条目只撤表，不再二次拒绝。
                        if (this._settle_entry(old)) old.reject(_cancelled_error());
                    }
                    try { this._worker?.postMessage({ type: 'cancel', req: preempt_id }); } catch (_) {}
                }
            }
            this._drain();
        });
        // 取消（RenderingCancelledException）属预期路径：调用方可能因 seq 过期、
        // 页面卸载而不再 await 本 promise（force 取消发生在 _drain 派发之前）。
        // 先挂 noop catch 把 rejection 标记为已处理，消除 "Uncaught (in promise)"；
        // 真正 await 的地方不受影响，仍会收到 rejection 并按取消语义处理。
        promise.catch(() => {});
        return promise;
    }

    /**
     * 低优先级页面尺寸测量：只取 getViewport 宽高，不栅格化。
     * 与 render() 分离成独立队列，确保后台回填不会挤占可见页渲染槽位。
     * @returns {Promise<{width:number, height:number}>}
     */
    measure(pageNum, rotation = 0) {
        if (!this.available) return Promise.reject(_worker_unavailable_error());
        if (!this._worker) {
            try { this._ensure_worker(); }
            catch (e) {
                this.available = false;
                return Promise.reject(_worker_unavailable_error(e));
            }
            if (!this._worker) {
                return Promise.reject(_worker_restarting_error(this._restart_not_before - this._now()));
            }
        }
        const promise = new Promise((resolve, reject) => {
            const reqId = ++this._req_id;
            // 排队上限（见构造函数）：丢最旧的一条，按取消语义拒绝。
            if (this._measure_queue.length >= this._measure_queue_max) {
                const oldest = this._measure_queue.shift();
                const op = this._measure_pending.get(oldest.reqId);
                if (op) {
                    this._measure_pending.delete(oldest.reqId);
                    this._settle_entry(op);
                    op.reject(_cancelled_error());
                }
            }
            this._measure_pending.set(reqId, { resolve, reject, pageNum, reqId });
            this._measure_queue.push({ reqId, pageNum, rotation });
            this._drain();
        });
        promise.catch(() => {});
        // measure 取消属预期路径（与 render 同口径），避免 Uncaught (in promise)
        return promise;
    }

    _drain() {
        if (!this._worker) { this._notify_state('drain'); return; }
        // 派发闸门（车道管理器注入）：预取车道的闸门在显示车道有需求时关闭。
        // 只在派发前判定，已在途的任务不受影响（自然跑完）。
        if (this._dispatch_gate && !this._dispatch_gate()) {
            this._notify_state('gated');
            return;
        }
        // 1) 主队列：正文可见页（unshift）+ 预渲染（push）。
        //    ⚠️ 预渲染受独立并发闸门限制：最多 _prerender_max_inflight 个在途，
        //    永远给正文留至少一个槽位。否则 ±10 的 20 页预渲染会占满 2 个在途
        //    槽位，翻页/手势/批注的可见页请求只能等当前栅格化完（数百 ms），
        //    即使有抢占也是「cancel 再重来」，表现为预加载把正常操作挤卡。
        //    队列里正文总在队首（unshift），闸门挡住预渲染时正文照样能派发。
        let prerender_inflight = 0;
        for (const p of this._inflight.values()) {
            if (p.is_prerender) prerender_inflight++;
        }
        while (this._inflight.size < this._max_inflight && this._queue.length > 0) {
            const item = this._queue[0];
            // 侧边栏缩略图是用户可见内容：有缩略图等待时，预渲染让路。
            if (item.is_prerender && this._thumb_queue.length > 0) break;
            if (item.is_prerender && prerender_inflight >= this._prerender_max_inflight) break;
            // 字节闸门：已有在途位图时，不再叠加一份会超过上限的请求。
            // 条数上限（2）对位图大小一无所知，4K 两条在途 = 156MB 常驻。
            // 「至少放行一条」：单页本身就超上限时也不能永远不派发。
            // 这里只是让出派发，不抢占在途任务：在途位图完成（或取消）后本
            // 请求由下一次 _drain 继续派发，语义与 _max_inflight 满时一致。
            // （可见页到达时的抢占判定在 render() 里，两处共用 _byte_gate_blocked。）
            if (this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
                this._byte_gate_blocked(item.est_bytes)) {
                break;
            }
            this._queue.shift();
            if (item.is_prerender) prerender_inflight++;
            this._dispatch(item);
        }
        // 2) 缩略图车道：主队列空了才派发，且只拿余量槽位。
        //    这保证「侧边栏图片渲染不阻塞主画布渲染」。
        this._drain_thumbs();
        // 3) 低优先级尺寸测量：三条车道全空且没有在途时才派发。
        if (this._inflight.size === 0 && this._queue.length === 0 && this._thumb_queue.length === 0) {
            while (this._measure_can_dispatch()) {
                const item = this._measure_queue.shift();
                const p = this._measure_pending.get(item.reqId);
                if (!p) continue;
                try {
                    this._worker.postMessage({
                        type: 'measure', req: item.reqId,
                        pageNum: item.pageNum, rotation: item.rotation
                    });
                    // 尺寸测量同样可能永不回复（卡在同一份病态文档的 getPage 上）：
                    // 挂了看门狗才不会把 measure 车道和等待它的调用方永久卡住。
                    this._arm_watchdog(p, 'measure', this._render_timeout_ms);
                } catch (e) {
                    this._measure_pending.delete(item.reqId);
                    this._settle_entry(p);
                    p.reject(e);
                }
            }
        }
        this._notify_state('drain');
    }

    /** 派发一条 render 请求（主队列与缩略图车道共用）。 */
    _dispatch(item) {
        const p = this._pending.get(item.reqId);
        if (!p) return false; // 已被取消
        this._pending.delete(item.reqId);
        // 位图字节随请求进入在途账本；render-done / render-error 统一释放
        p.reqId = item.reqId;
        p.bytes = item.est_bytes || 0;
        this._inflight_bytes += p.bytes;
        this._inflight.set(item.reqId, p);
        // 派发即挂看门狗：worker 永不回复时由它在超时 + 宽限后重启线程，
        // 否则 _inflight 与字节账本永久占用，整条队列被字节闸门卡死。
        this._arm_watchdog(p, 'render', this._render_timeout_ms);
        try {
            this._worker.postMessage({
                type: 'render',
                req: item.reqId,
                pageNum: item.pageNum,
                cssW: item.cssW,
                dpr: item.dpr,
                rotation: item.rotation
            });
        } catch (e) {
            this._inflight.delete(item.reqId);
            this._release_inflight_bytes(p);
            this._settle_entry(p);
            if (this._by_page.get(p.key) === item.reqId) this._by_page.delete(p.key);
            p.reject(e);
        }
        return true;
    }

    _drain_thumbs() {
        if (this._thumb_queue.length === 0) return;
        // 正文队首正被字节闸门挡住（它还持有在途字节，只是派发不出去）：
        // 缩略图不得占空槽，否则取消确认到达后正文还要再等一次缩略图栅格化。
        const head = this._queue[0];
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
            if (!this._dispatch(item)) continue;
            budget--;
        }
    }

    /** 换翻页目标时清掉旧的排队预渲染（保留正文请求），避免 ±10 窗口
     *  跨多次翻页不断积压。在途的不动：它很快完成，且可能正是新窗口内的页。
     *
     *  @param {Set<number>|null} [keep_page_indices] - 仍然需要的页（页索引）。
     *    调用方目前只传「当前可见页」：它们的写入者可能正是排队中的预渲染，
     *    取消会让可见页变成「空白且无写入者」。其余排队项照常清掉。
     */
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

    /** 手势期限流：并发上限 2→1，降低后台栅格化与合成线程的 CPU/GPU 争用 */
    set_throttled(on) {
        const next = Math.max(1, Math.min(on ? 1 : 2, PDF_RENDER_DISPLAY_MAX_INFLIGHT));
        if (this._max_inflight === next) return;
        this._max_inflight = next;
        if (!on) this._drain(); // 解除限流后立即补发积压请求
    }

    /**
     * 取消所有在途/排队的主渲染任务（不含缩略图/测量队列）。
     * 用于快速滚动跨页时停止无用高清渲染，避免浪费 worker/GPU。
     */
    cancel_inflight_renders(reason = 'cancel_inflight_renders') {
        // 清空主队列
        for (const item of this._queue) {
            const p = this._pending.get(item.reqId);
            this._pending.delete(item.reqId);
            if (item.key != null && this._by_page.get(item.key) === item.reqId) this._by_page.delete(item.key);
            if (p) { try { p.reject(_cancelled_error()); } catch (_) {} }
        }
        this._queue.length = 0;

        // 取消在途主渲染（跳过 thumb；measure 不在 inflight）
        for (const [reqId, old] of Array.from(this._inflight.entries())) {
            const key = old?.key;
            if (typeof key === 'string' && key.startsWith('thumb:')) continue;
            this._inflight.delete(reqId);
            this._release_inflight_bytes(old);
            if (key != null && this._by_page.get(key) === reqId) this._by_page.delete(key);
            this._settle_entry(old);
            try { old.reject(_cancelled_error()); } catch (_) {}
            try { this._worker?.postMessage({ type: 'cancel', req: reqId }); } catch (_) {}
        }
        this._drain();
    }

    /** 取消指定页的最新一次请求（队列中直接出队；在途中向 worker 发 cancel） */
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
            return;
        }
        if (this._inflight.has(reqId)) {
            const old = this._inflight.get(reqId);
            this._inflight.delete(reqId);
            this._release_inflight_bytes(old);
            if (this._by_page.get(pageNum) === reqId) this._by_page.delete(pageNum);
            this._settle_entry(old); // 条目已离开在途表：先撤看门狗，免得宽限期后误重启线程
            old.reject(_cancelled_error());
            try { this._worker?.postMessage({ type: 'cancel', req: reqId }); } catch (_) {}
            this._drain(); // 槽位已空：让排队的请求立刻接上
            return;
        }
    }

    /**
     * 取消缩略图车道的一页请求（侧边栏虚拟窗口滚走后及时清理队列）。
     * 与 cancel_render 分开：缩略图的合流 key 是 `thumb:<pageNum>`，主队列的
     * cancel_render 只认默认通道，拿它取消缩略图会静默失效 —— 请求照样栅格化完，
     * 位图申请后又无人接收，正是要治的那类浪费。
     */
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
            return true;
        }
        if (this._inflight.has(reqId)) {
            const old = this._inflight.get(reqId);
            this._inflight.delete(reqId);
            this._release_inflight_bytes(old);
            this._by_page.delete(key);
            this._settle_entry(old); // 条目已离开在途表：先撤看门狗，免得宽限期后误重启线程
            old.reject(_cancelled_error());
            try { this._worker?.postMessage({ type: 'cancel', req: reqId }); } catch (_) {}
            this._drain(); // 槽位已空：让排队的请求立刻接上
            return true;
        }
        return false;
    }

    /** 关闭当前文档（丢弃渲染线程侧字节与解析缓存、取消全部在途请求），worker 保留复用 */
    close_document() {
        this._cur_doc = null;
        this._open_failed_doc = null;
        // 代号必须先加：_fail_all 会让在途 open 的等待者在微任务里 reject，
        // 其 catch 靠代号认出「这次只是被关闭」，不再把文档钉成永久失败。
        this._doc_generation++;
        this._fail_all(_cancelled_error());
        try { this._worker?.postMessage({ type: 'close' }); } catch (_) {}
        this._notify_state('closed');
    }

    /** 彻底销毁（应用退出/阅读器永不再用时才需要） */
    destroy() {
        this.close_document();
        this.available = false;
        try { this._worker?.terminate(); } catch (_) {}
        this._worker = null;
        this._notify_state('closed');
    }
}
