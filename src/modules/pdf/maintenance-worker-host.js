/**
 * 维护线程宿主（主线程侧懒创建单例用法）。
 *
 * 职责：
 * - worker 生命周期管理（懒创建、崩溃检测、失败置死）
 * - 批注缓存的 JSON.stringify / JSON.parse 派发与 Promise 配对
 *
 * 失败语义：本线程是纯加速层，不承担正确性——创建失败 / 崩溃 /
 * 单条消息处理失败时，available=false，调用方回退主线程
 * JSON.stringify / JSON.parse（见 document_reader 的 _maint_* 包装）。
 *
 * 与渲染线程（render-worker-host）刻意分离：序列化任务不得挤占
 * 栅格化线程的并发槽位——两类任务分属不同线程，互不排队。
 */

const CREATE_TIMEOUT_MS = 0; // Worker 创建本身同步失败由 try/catch 捕获
// 背压：worker 串行处理，每个在途请求都持有一份完整 payload 的结构化克隆，
// 返回时又是一整条字符串。不设上限的话，一次保存风暴会让堆按
// 「在途数 × 批注大小」增长（审计 F15）；超出的直接拒绝，调用方回退主线程。
const MAX_INFLIGHT = 2;
// 单条请求上限：worker 若卡死，等它的保存流程不能永远悬着。
const REQUEST_TIMEOUT_MS = 10000;

export class MaintenanceWorkerHost {
    constructor() {
        this.available = typeof Worker !== 'undefined';
        this._worker = null;
        this._failed = false;          // 创建/致命失败：本会话不再重试
        this._waiters = new Map();     // id -> {resolve, reject}
        this._req_id = 0;
    }

    _ensure_worker() {
        if (this._worker) return this._worker;
        if (this._failed) return null;
        try {
            // new URL(..., import.meta.url)：worker 地址相对本模块解析，而不是相对
            // 页面 URL（字符串路径只有在页面位于站点根时才正确）。
            this._worker = new Worker(new URL('./maintenance-worker.js', import.meta.url), { type: 'module' });
            this._worker.onmessage = (e) => this._on_message(e.data);
            this._worker.onerror = (e) => {
                this._on_worker_down('worker error: ' + (e?.message || 'unknown'));
            };
            this._worker.onmessageerror = () => this._on_worker_down('worker messageerror');
            return this._worker;
        } catch (e) {
            console.warn('[maintenance-worker-host] 创建失败，回退主线程:', e);
            this._failed = true;
            this.available = false;
            return null;
        }
    }

    _on_message(msg) {
        switch (msg?.type) {
            case 'stringify-done':
            case 'parse-done': {
                const w = this._waiters.get(msg.id);
                if (w) {
                    this._waiters.delete(msg.id);
                    w.resolve(msg.type === 'parse-done' ? msg.data : msg.json);
                }
                break;
            }
            case 'error': {
                const w = this._waiters.get(msg.id);
                if (w) {
                    this._waiters.delete(msg.id);
                    w.reject(new Error(msg.error || 'maintenance worker error'));
                }
                break;
            }
            case 'fatal': {
                console.warn('[maintenance-worker-host] 维护线程致命异常:', msg.error);
                this._on_worker_down('fatal: ' + msg.error);
                break;
            }
        }
    }

    /** 崩溃置死：所有在途请求拒绝（调用方回退主线程），本会话不再重试 */
    _on_worker_down(reason) {
        if (this._failed && !this._worker) return;
        console.warn('[maintenance-worker-host] 维护线程不可用，回退主线程:', reason);
        this._failed = true;
        this.available = false;
        const err = new Error(reason);
        for (const w of this._waiters.values()) w.reject(err);
        this._waiters.clear();
        try { this._worker?.terminate(); } catch (_) {}
        this._worker = null;
    }

    _post(msg, transfer) {
        const worker = this._ensure_worker();
        if (!worker) return Promise.reject(new Error('maintenance worker unavailable'));
        // 背压：在途请求各自复制一份完整 payload，超过上限就不再接收。
        if (this._waiters.size >= MAX_INFLIGHT) {
            return Promise.reject(new Error('maintenance worker busy'));
        }
        const id = ++this._req_id;
        return new Promise((resolve, reject) => {
            // 超时后拒绝本条并终止线程：卡死的 worker 不能让保存流程永远等下去。
            const timer = setTimeout(() => {
                if (!this._waiters.has(id)) return;
                this._waiters.delete(id);
                reject(new Error('maintenance worker timeout'));
                this._on_worker_down('timeout');
            }, REQUEST_TIMEOUT_MS);
            this._waiters.set(id, {
                resolve: (v) => { clearTimeout(timer); resolve(v); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            });
            try {
                worker.postMessage({ ...msg, id }, transfer || []);
            } catch (e) {
                // 结构化克隆失败（含不可克隆对象）：按单条失败处理
                const w = this._waiters.get(id);
                this._waiters.delete(id);
                clearTimeout(timer);
                if (w) w.reject(e); else reject(e);
            }
        });
    }

    /**
     * JSON.stringify 在维护线程执行。入参经结构化克隆发送
     * （native 序列化，主线程成本远低于 JS 级 stringify）。
     * @returns {Promise<string>}
     */
    stringify(data) {
        if (!this.available) return Promise.reject(new Error('maintenance worker unavailable'));
        return this._post({ type: 'stringify', data });
    }

    /**
     * JSON.parse 在维护线程执行。字符串按拷贝发送（native memcpy）。
     * @returns {Promise<object>}
     */
    parse(json) {
        if (!this.available) return Promise.reject(new Error('maintenance worker unavailable'));
        return this._post({ type: 'parse', json });
    }
}
