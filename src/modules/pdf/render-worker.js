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
        if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        return { canvas, context };
    }

    reset(canvasAndContext, width, height) {
        if (!canvasAndContext?.canvas) throw new Error('Canvas is not specified');
        if (width <= 0 || height <= 0) throw new Error('Invalid canvas size');
        canvasAndContext.canvas.width = width;
        canvasAndContext.canvas.height = height;
    }

    destroy(canvasAndContext) {
        if (!canvasAndContext?.canvas) throw new Error('Canvas is not specified');
        canvasAndContext.canvas.width = 0;
        canvasAndContext.canvas.height = 0;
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
// disableFontFace 必须为 true：字体注册依赖 document.fonts（FontFace API），
// worker 中没有 document——不关闭时文字回落到默认字体，渲染结果全是乱码。
// 该模式下 pdf.js 把字形按矢量路径绘制（同 Node.js 无 DOM 渲染路径），
// 不依赖任何 DOM 字体设施，代价是字形栅格化略慢（发生在线程内，不阻塞主线程）。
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
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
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

// pageNum -> PDFPageProxy 的小型 LRU（上限 4 页）：多指令并发下同页重复指令
// （档内缩放重渲染、被抢占后重排、位图缓存失效回源）直接复用已解析页对象，
// 免去重复 getPage 解析（每页 10~50ms，发生在渲染线程内但仍是总延迟）。
// 内存仍有界：仅在 LRU 驱逐时 cleanup；页面有未完成渲染任务时 pdf.js 的
// cleanup() 是安全空操作（内部会跳过在用数据），驱逐竞态无害。
const page_cache = new Map();
const PAGE_CACHE_MAX = 4;

async function _get_page(num) {
    let page = page_cache.get(num);
    if (page) {
        page_cache.delete(num);
        page_cache.set(num, page);
        return page;
    }
    page = await pdf_doc.getPage(num);
    page_cache.set(num, page);
    if (page_cache.size > PAGE_CACHE_MAX) {
        const oldest_num = page_cache.keys().next().value;
        const oldest = page_cache.get(oldest_num);
        page_cache.delete(oldest_num);
        try { oldest.cleanup(); } catch (_) {}
    }
    return page;
}

self.onmessage = async (e) => {
    const msg = e.data;
    try {
        switch (msg?.type) {
            case 'open': {
                // 换文档：先销毁旧文档（释放其解析缓存与内部 worker 侧数据）
                page_cache.clear();
                if (pdf_doc) {
                    try { await pdf_doc.destroy(); } catch (_) { /* 旧文档销毁失败不阻塞新文档 */ }
                    pdf_doc = null;
                }
                // 阶段 B：优先 URL —— pdf.js 在本 worker 内按 Range 自取字节，
                // 不再把整份文件 transfer 进来（192MB 时这是一次全量拷贝）。
                // 老路径（_vpSourceBytes / getData）保留作回退。
                pdf_doc = await pdfjsLib.getDocument({
                    ...BASE_OPTIONS,
                    // disableStream 让 pdf.js 主动取消首次全量流、改走 206 Range，
                    // 避免 Chromium ERR_CONTENT_LENGTH_MISMATCH（真机踩过）
                    // PDF.js 的 getUrlProp 对字符串 URL 会读 window.location ——
                    // worker 里没有 window，必须传 URL 对象（第一行 instanceof 直接返回）
                    ...(msg.url ? { url: new URL(msg.url), disableStream: true } : { data: msg.data }),
                    // 分片大小由主线程按文件大小算好后带过来（BASE_OPTIONS 里那个
                    // 固定值只是兜底）：pdf.js 要求 contentLength > 2*rangeChunkSize，
                    // 否则判定"不支持 Range"，文档根本打不开。
                    ...(Number(msg.chunkSize) > 0 ? { rangeChunkSize: Number(msg.chunkSize) } : {})
                }).promise;
                self.postMessage({ type: 'opened', id: msg.id, pages: pdf_doc.numPages });
                break;
            }

            case 'render': {
                const { req, pageNum, cssW, dpr, rotation } = msg;
                try {
                    if (!pdf_doc) throw new Error('render worker: document not open');
                    const page = await _get_page(pageNum);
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

                    // 每次渲染新建 OffscreenCanvas；transferToImageBitmap 后整体移交主线程
                    const canvas = new OffscreenCanvas(w, h);
                    const ctx = canvas.getContext('2d', { alpha: false });
                    ctx.setTransform(1, 0, 0, 1, 0, 0);
                    ctx.fillStyle = '#fff';
                    ctx.fillRect(0, 0, w, h);

                    const task = page.render({
                        canvasContext: ctx,
                        viewport,
                        annotationMode: 0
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

                    const bitmap = canvas.transferToImageBitmap();
                    self.postMessage(
                        { type: 'render-done', req, width: w, height: h, pageW: base.width, pageH: base.height, bitmap },
                        [bitmap]
                    );
                    // 页对象留在 page_cache（LRU 驱逐时才 cleanup）：
                    // 同页重复指令直接复用，不重复解析
                } catch (err) {
                    render_tasks.delete(req);
                    self.postMessage({
                        type: 'render-error',
                        req,
                        cancelled: err?.name === 'RenderingCancelledException',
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
                    const page = await _get_page(pageNum);
                    // 变量名不与渲染路径的 rot 重合：reader-rotation 守卫统计
                    // render-worker 中带 rotation 的 getViewport 恰好 2 处。
                    // 同样要加上 page.rotate：回填的宽高比必须与渲染路径一致，
                    // 否则页盒比例（进而 CSS 盒高）用的是另一套口径。
                    const measureRot = (((page.rotate | 0) + (rotation | 0)) % 360 + 360) % 360;
                    const base = page.getViewport({ scale: 1, rotation: measureRot });
                    self.postMessage({
                        type: 'measured', req,
                        width: base.width, height: base.height
                    });
                } catch (err) {
                    self.postMessage({
                        type: 'measure-error', req,
                        error: String((err && err.message) || err)
                    });
                }
                break;
            }

            case 'cancel': {
                const task = render_tasks.get(msg.req);
                if (task) { try { task.cancel(); } catch (_) { /* 取消竞态无害 */ } }
                break;
            }

            case 'close': {
                render_tasks.forEach(t => { try { t.cancel(); } catch (_) {} });
                render_tasks.clear();
                page_cache.clear();
                if (pdf_doc) {
                    try { pdf_doc.destroy(); } catch (_) {}
                    pdf_doc = null;
                }
                break;
            }
        }
    } catch (err) {
        if (msg?.type === 'open') {
            self.postMessage({ type: 'open-error', id: msg.id, error: String((err && err.message) || err) });
        } else {
            self.postMessage({ type: 'fatal', error: String((err && err.message) || err) });
        }
    }
};
