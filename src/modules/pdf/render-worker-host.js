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
 * 失败语义：渲染线程是纯加速层，不承担正确性——任何失败（创建失败/崩溃/
 * 打开失败）只会让 available=false 或 ensure_document 返回 false，
 * 调用方（document_reader）回退到主线程 pdf.js 渲染路径。
 */
import { open_trace } from '../perf/open-trace.js';

function _cancelled_error() {
    const err = new Error('render cancelled');
    err.name = 'RenderingCancelledException';
    return err;
}

export class PdfRenderWorkerHost {
    constructor() {
        this.available = typeof Worker !== 'undefined';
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
        this._max_inflight = 2;         // 在途渲染上限：与主线程路径 _RENDER_MAX 口径一致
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
        this._thumb_max_inflight = 1;
        // 页面尺寸回填（measure）走独立低优先级队列：三条车道全空才派发，
        // 绝不抢占可见页的栅格化槽位。上限 2，与渲染在途量同阶。
        this._measure_queue = [];
        this._measure_pending = new Map();
        this._measure_max_inflight = 2;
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

    _on_message(msg) {
        switch (msg?.type) {
            case 'opened': {
                const w = this._open_waiters.get(msg.id);
                if (w) { this._open_waiters.delete(msg.id); w.resolve(true); }
                break;
            }
            case 'open-error': {
                const w = this._open_waiters.get(msg.id);
                if (w) { this._open_waiters.delete(msg.id); w.reject(new Error(msg.error || 'open failed')); }
                break;
            }
            case 'render-done': {
                const p = this._inflight.get(msg.req);
                if (p) {
                    this._inflight.delete(msg.req);
                    this._release_inflight_bytes(p);
                    if (this._by_page.get(p.key) === msg.req) this._by_page.delete(p.key);
                    p.resolve({ bitmap: msg.bitmap, width: msg.width, height: msg.height, pageW: msg.pageW, pageH: msg.pageH });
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
                    const err = msg.cancelled
                        ? _cancelled_error()
                        : new Error(msg.error || 'worker render failed');
                    p.reject(err);
                }
                this._drain();
                break;
            }
            case 'measured': {
                const p = this._measure_pending.get(msg.req);
                if (p) {
                    this._measure_pending.delete(msg.req);
                    p.resolve({ width: msg.width, height: msg.height });
                }
                this._drain();
                break;
            }
            case 'measure-error': {
                const p = this._measure_pending.get(msg.req);
                if (p) {
                    this._measure_pending.delete(msg.req);
                    p.reject(new Error(msg.error || 'worker measure failed'));
                }
                this._drain();
                break;
            }
            case 'fatal': {
                console.warn('[render-worker-host] worker 内部异常:', msg.error);
                this._on_worker_down('fatal: ' + msg.error);
                break;
            }
        }
    }

    /** worker 崩溃/不可用：置死本实例，所有在途请求按取消语义拒绝（调用方回退主线程路径） */
    _on_worker_down(reason) {
        if (!this.available && !this._worker) return;
        console.warn('[render-worker-host] 渲染线程不可用，回退主线程渲染:', reason);
        this.available = false;
        const err = _cancelled_error();
        this._fail_all(err);
        try { this._worker?.terminate(); } catch (_) {}
        this._worker = null;
        this._cur_doc = null;
    }

    _fail_all(err) {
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
     * 有界等待 worker 回复。
     *
     * open 的等待挂在 `_open_serial` 链上：worker 永不回复时整条链卡死，
     * 此后再也没有文档能打开（与渲染请求不同，它没有合流/取消来兜底）。
     * 超时只放弃这一次等待，`on_timeout` 负责清理等待者条目，链得以继续。
     */
    _with_timeout(promise, ms, label, on_timeout) {
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                try { on_timeout?.(); } catch (_) {}
                const err = new Error('渲染线程响应超时: ' + label);
                err.name = 'RenderTimeoutError';
                reject(err);
            }, ms);
        });
        return Promise.race([promise, timeout]).finally(() => {
            if (timer !== null) clearTimeout(timer);
        });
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
                this._ensure_worker();
                const open_id = ++this._req_id;
                await this._with_timeout(new Promise((resolve, reject) => {
                    this._open_waiters.set(open_id, { resolve, reject });
                    // chunkSize 必须与主线程同口径：pdf.js 要求 contentLength > 2*rangeChunkSize，
                // 否则判定"不支持 Range"，文档根本打不开。worker 侧无法自己知道文件大小，
                // 所以由主线程算好后随 open 消息带过来。
                const chunk = pdfDoc?._vpRangeChunk;
                // 系统字体补全开关随文档带过来（pdfDoc._vpUseSystemFonts，由 main.js attach 时挂上）。
                // 开启时 worker 用 FontFace 路径渲染特殊字符，不再回主线程。
                const useSystemFonts = pdfDoc?._vpUseSystemFonts === true;
                this._worker.postMessage({
                    type: 'open', id: open_id, url: docUrl,
                    ...(Number(chunk) > 0 ? { chunkSize: Number(chunk) } : {}),
                    ...(useSystemFonts ? { useSystemFonts: true } : {}),
                });
                }), 30000, 'open', () => this._open_waiters.delete(open_id));
                this._cur_doc = pdfDoc;
                open_trace('render:open-done', {
                    ms: Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0),
                });
                return true;
            } catch (e) {
                console.warn('[render-worker-host] URL 投递失败，回退字节路径:', e);
                // 超时不钉死文档：worker 可能只是慢，下次仍可再试。
                if (e?.name !== 'RenderTimeoutError' && gen === this._doc_generation) {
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
                // 避免与 pdf.js 内部持有的缓冲共享所有权）
                const raw = await pdfDoc.getData();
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
            this._ensure_worker();
            const open_id = ++this._req_id;
            await this._with_timeout(new Promise((resolve, reject) => {
                this._open_waiters.set(open_id, { resolve, reject });
                const useSystemFonts = pdfDoc?._vpUseSystemFonts === true;
                this._worker.postMessage({
                    type: 'open', id: open_id, data: bytes,
                    ...(useSystemFonts ? { useSystemFonts: true } : {}),
                }, [bytes.buffer]);
            }), 30000, 'open-bytes', () => this._open_waiters.delete(open_id));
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
            if (e?.name !== 'RenderTimeoutError' && gen === this._doc_generation) {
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
            return Promise.reject(new Error('render worker unavailable'));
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
                    const old = this._inflight.get(prev_id);
                    this._inflight.delete(prev_id);
                    this._release_inflight_bytes(old);
                    if (this._by_page.get(old.key) === prev_id) this._by_page.delete(old.key);
                    old.reject(_cancelled_error());
                    try { this._worker?.postMessage({ type: 'cancel', req: prev_id }); } catch (_) {}
                }
            }

            // 优先级抢占：可见页请求到达时若在途槽位全被预渲染/缩略图占用，
            // 先牺牲缩略图（它只是缩略图，让开），再牺牲最新插入的预渲染在途任务
            // （进度最少、浪费最小），worker 回 cancelled 后 _drain 会优先派发本
            // 请求（unshift 在队首）。否则可见页要排在整页栅格化（大页可达数百 ms）
            // 之后——多指令并发下翻页升清明显延迟。
            if (!is_thumb && this._inflight.size >= this._max_inflight) {
                let preempt_id = null;
                for (const [id, p] of this._inflight) {
                    if (p.is_thumb) { preempt_id = id; break; }  // 缩略图第一个让位
                }
                if (preempt_id == null) {
                    for (const [id, p] of this._inflight) {
                        if (p.is_prerender) preempt_id = id; // Map 迭代序=插入序，取最新
                    }
                }
                if (preempt_id != null) {
                    try { this._worker?.postMessage({ type: 'cancel', req: preempt_id }); } catch (_) {}
                }
            }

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
        if (!this.available) return Promise.reject(new Error('render worker unavailable'));
        const promise = new Promise((resolve, reject) => {
            const reqId = ++this._req_id;
            this._measure_pending.set(reqId, { resolve, reject, pageNum });
            this._measure_queue.push({ reqId, pageNum, rotation });
            this._drain();
        });
        promise.catch(() => {});
        // measure 取消属预期路径（与 render 同口径），避免 Uncaught (in promise)
        return promise;
    }

    _drain() {
        if (!this._worker) return;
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
            if (item.is_prerender && prerender_inflight >= this._prerender_max_inflight) break;
            // 字节闸门：已有在途位图时，不再叠加一份会超过上限的请求。
            // 条数上限（2）对位图大小一无所知，4K 两条在途 = 156MB 常驻。
            // 「至少放行一条」：单页本身就超上限时也不能永远不派发。
            // 这里只是让出派发，不抢占在途任务：在途位图完成（或取消）后本
            // 请求由下一次 _drain 继续派发，语义与 _max_inflight 满时一致。
            if (this._max_inflight_bytes > 0 && this._inflight.size > 0 &&
                this._inflight_bytes + (item.est_bytes || 0) > this._max_inflight_bytes) {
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
            while (this._measure_pending.size < this._measure_max_inflight && this._measure_queue.length > 0) {
                const item = this._measure_queue.shift();
                const p = this._measure_pending.get(item.reqId);
                if (!p) continue;
                try {
                    this._worker.postMessage({
                        type: 'measure', req: item.reqId,
                        pageNum: item.pageNum, rotation: item.rotation
                    });
                } catch (e) {
                    this._measure_pending.delete(item.reqId);
                    p.reject(e);
                }
            }
        }
    }

    /** 派发一条 render 请求（主队列与缩略图车道共用）。 */
    _dispatch(item) {
        const p = this._pending.get(item.reqId);
        if (!p) return false; // 已被取消
        this._pending.delete(item.reqId);
        // 位图字节随请求进入在途账本；render-done / render-error 统一释放
        p.bytes = item.est_bytes || 0;
        this._inflight_bytes += p.bytes;
        this._inflight.set(item.reqId, p);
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
            if (this._by_page.get(p.key) === item.reqId) this._by_page.delete(p.key);
            p.reject(e);
        }
        return true;
    }

    _drain_thumbs() {
        if (this._thumb_queue.length === 0) return;
        // 正文还有活：缩略图一律让路（哪怕槽位空着也不抢跑，免得
        // 正文下一帧到达时又要多等一次缩略图栅格化）。
        if (this._queue.length > 0) return;
        let thumb_inflight = 0;
        for (const p of this._inflight.values()) {
            if (p?.is_thumb) thumb_inflight++;
        }
        let budget = Math.min(this._thumb_max_inflight, this._max_inflight - this._inflight.size) - thumb_inflight;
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
        const next = on ? 1 : 2;
        if (this._max_inflight === next) return;
        this._max_inflight = next;
        if (!on) this._drain(); // 解除限流后立即补发积压请求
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
    }

    /** 彻底销毁（应用退出/阅读器永不再用时才需要） */
    destroy() {
        this.close_document();
        this.available = false;
        try { this._worker?.terminate(); } catch (_) {}
        this._worker = null;
    }
}
