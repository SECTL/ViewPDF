/**
 * 文档加载器 —— PDF/Word 文件加载、渲染、Blob URL 管理的纯工具函数
 * 从 main.js 提取，无状态耦合，供 document_reader.js 和 main.js 共用
 */

/**
 * 初始化 PDF.js worker 路径
 * @returns {boolean} 是否初始化成功
 */
export function init_pdfjs() {
    if (window.pdfjsLib) {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'modules/pdf/pdf.worker.min.mjs';
        // Renderer worker（pdf.js 6.5 PR #21860）：算子执行与光栅化全部在
        // OffscreenCanvas worker 里跑，主线程只收成品 bitmap 做一次 blit
        // （RenderFrame → drawFrame）。多图扫描页（每页几十次 >10MP 的
        // drawImage）不再把主线程 rAF 顶出 800ms 长帧 / 数百 ms 帧饿。
        //  - 每个文档一个 renderer worker（getDocument 内建），失败自动回退
        //    主线程渲染（initialize 失败即置空 worker task）；
        //  - 诊断开关：localStorage 'vp_disable_renderer_worker' = '1' 时
        //    不设 rendererSrc，pdf.js 全部回退主线程（回退语义不变）；
        //    localStorage 不可用（隐私模式 / 测试环境）时默认启用。
        let renderer_worker_disabled = false;
        try {
            renderer_worker_disabled = localStorage.getItem('vp_disable_renderer_worker') === '1';
        } catch (_) { /* localStorage 不可用：默认启用 */ }
        if (!renderer_worker_disabled) {
            window.pdfjsLib.GlobalWorkerOptions.rendererSrc = 'modules/pdf/pdf.renderer.min.mjs';
        }
        // 抑制 PDF.js 的 CMap/ToUnicode 警告（不影响功能）
        window.pdfjsLib.verbosity = window.pdfjsLib.VerbosityLevel?.ERRORS ?? 0;
        return true;
    }
    console.warn('[DocLoader] PDF.js 库未加载');
    return false;
}

/**
 * 计算 PDF.js 附属资源（标准字体 / CMaps）的基 URL。
 * 基于本模块自身路径推导，与 workerSrc 的加载基准一致，且对文档子路径鲁棒。
 * @returns {string} 以 "/" 结尾的基 URL
 */
export function get_pdfjs_assets_base() {
    try {
        const base = new URL('./', import.meta.url).href;
        return base.endsWith('/') ? base : base + '/';
    } catch (_) {
        // import.meta.url 不可用时回退到与 workerSrc 相同的相对目录
        return 'modules/pdf/';
    }
}

/**
 * 等待 PDF.js 库加载完成
 * @param {number} max_wait - 最大等待毫秒数
 * @returns {Promise<boolean>} 是否加载成功
 */
export async function wait_pdfjs(max_wait = 10000) {
    const start_time = Date.now();
    while (!window.pdfjsLib && (Date.now() - start_time) < max_wait) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (window.pdfjsLib) {
        init_pdfjs();
        return true;
    }
    return false;
}

/**
 * 读取单个 PDF 页面的元数据，不把页面转成图片。
 * @param {Object} pdf - PDF.js document 对象
 * @param {number} page_num - 页码（1-based）
 * @param {number|null} doc_number - 文档编号（用于生成 sourceId）
 * @returns {Promise<{full: null, thumbnail: null, pageNum: number, sourceId: string|null, loaded: boolean, width: number, height: number, renderMode: string}>}
 */
export async function get_pdf_page_info(pdf, page_num, doc_number) {
    const page = await pdf.getPage(page_num);
    const viewport = page.getViewport({ scale: 1 });
    const source_id = doc_number !== null ? `doc-${doc_number}-${page_num}` : null;
    page.cleanup?.();

    return {
        full: null,
        thumbnail: null,
        pageNum: page_num,
        sourceId: source_id,
        loaded: true,
        width: viewport.width,
        height: viewport.height,
        renderMode: 'pdfjs'
    };
}

/**
 * 构建 PDF 页面列表：只读取页尺寸，页面内容在阅读器中按需直接渲染。
 * @param {Object} pdf - PDF.js document 对象
 * @param {number} total_pages - 总页数
 * @param {number} initial_pages - 保留旧调用签名，不再用于预渲染
 * @param {number|null} doc_number - 文档编号
 * @returns {Promise<Array>} 页面数据数组
 */
export async function render_pdf_pages_lazy(pdf, total_pages, initial_pages = 3, doc_number = null) {
    const pages = [];
    const BATCH_SIZE = 8;

    for (let i = 1; i <= total_pages; i += BATCH_SIZE) {
        const batch_end = Math.min(i + BATCH_SIZE, total_pages + 1);
        const batch = [];
        for (let j = i; j < batch_end; j++) {
            batch.push(get_pdf_page_info(pdf, j, doc_number));
        }
        const batch_results = await Promise.all(batch);
        pages.push(...batch_results);

        update_loading_progress(
            window.i18n?.format_translate('loading.processingPage', { current: batch_end - 1, total: total_pages })
            || `正在处理 ${batch_end - 1}/${total_pages} 页`
        );
    }

    return pages;
}

// ====== 加载/错误 UI ======

// 并发加载计数：多个文件同时加载时共享一个遮罩，
// 只有全部完成后才隐藏，避免先完成的一方提前撤掉遮罩（高负载下加载窗口拉长时尤其明显）
let _loading_ref_count = 0;

/**
 * 显示加载遮罩
 * @param {string} message - 显示的加载消息
 */
export function show_loading_overlay(message) {
    _loading_ref_count++;
    const existing = document.getElementById('loadingOverlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'loadingOverlay';
    overlay.className = 'loading-overlay';
    // 骨架用静态模板，动态 message 走 textContent —— 消息可能来自不可信文本
    // （文件名、解析错误详情），插值进 innerHTML 会开注入口子。
    overlay.innerHTML = `
        <div class="loading-content">
            <div class="loading-spinner"></div>
            <div class="loading-message" id="loadingMessage"></div>
        </div>
    `;
    overlay.querySelector('#loadingMessage').textContent = message ?? '';
    document.body.appendChild(overlay);
}

/**
 * 更新加载进度消息
 * @param {string} message - 新的进度消息
 */
export function update_loading_progress(message) {
    const el = document.getElementById('loadingMessage');
    if (el) el.textContent = message;
}

/**
 * 隐藏加载遮罩（引用计数，归零才真正隐藏）
 */
export function hide_loading_overlay() {
    if (_loading_ref_count > 0) _loading_ref_count--;
    if (_loading_ref_count > 0) return;
    const overlay = document.getElementById('loadingOverlay');
    if (overlay) overlay.remove();
}

/**
 * 显示错误弹窗
 * @param {string} title - 错误标题
 * @param {string} message - 错误消息
 * @param {Function|null} retry_callback - 重试回调（可选）
 */
export function show_error_dialog(title, message, retry_callback = null) {
    const existing = document.getElementById('errorDialog');
    if (existing) existing.remove();

    const retry_text = window.i18n?.format_translate('common.retry') || '重试';
    const close_text = window.i18n?.format_translate('common.close') || '关闭';

    const dialog = document.createElement('div');
    dialog.id = 'errorDialog';
    dialog.className = 'error-dialog-overlay';
    // 同 show_loading_overlay：title/message 可能含不可信文本，
    // 静态骨架 + textContent 填值，绝不把插值拼进 innerHTML。
    dialog.innerHTML = `
        <div class="error-dialog">
            <div class="error-icon">⚠️</div>
            <div class="error-title"></div>
            <div class="error-message"></div>
            <div class="error-buttons">
                ${retry_callback ? '<button class="error-btn error-btn-retry" id="errorRetry"></button>' : ''}
                <button class="error-btn error-btn-close" id="errorClose"></button>
            </div>
        </div>
    `;
    dialog.querySelector('.error-title').textContent = title ?? '';
    dialog.querySelector('.error-message').textContent = message ?? '';
    if (retry_callback) dialog.querySelector('#errorRetry').textContent = retry_text;
    dialog.querySelector('#errorClose').textContent = close_text;
    document.body.appendChild(dialog);

    document.getElementById('errorClose')?.addEventListener('click', () => dialog.remove());
    document.getElementById('errorRetry')?.addEventListener('click', () => {
        dialog.remove();
        if (retry_callback) retry_callback();
    });
    dialog.addEventListener('click', (e) => {
        if (e.target === dialog) dialog.remove();
    });
}

// ====== Blob URL 管理 ======

/**
 * 释放所有文档的全部页面 blob URL
 */
export function revoke_all_document_blob_urls() {
    if (!window.state?.fileList) return;
    window.state.fileList.forEach(folder => {
        // pages 在文档尚未构建完 / 已被释放时可能缺失，单个坏条目不能
        // 让整轮回收中断（否则其余文档的 blob URL 全部泄漏）。
        for (const page of (folder?.pages || [])) {
            if (typeof page?.full === 'string' && page.full.startsWith('blob:')) {
                URL.revokeObjectURL(page.full);
            }
            if (typeof page?.thumbnail === 'string' && page.thumbnail.startsWith('blob:') && page.thumbnail !== page.full) {
                URL.revokeObjectURL(page.thumbnail);
            }
        }
    });
}

export const DocLoader = {
    init_pdfjs,
    wait_pdfjs,
    get_pdf_page_info,
    render_pdf_pages_lazy,
    show_loading_overlay,
    update_loading_progress,
    hide_loading_overlay,
    show_error_dialog,
    revoke_all_document_blob_urls
};
