/**
 * pipeline.js —— 实验性「透明文字选择层」（与旧栅格路径完全隔离）
 *
 * 2026-11-29 设计变更（真实文档截图暴露的问题）：
 *   原实现让 DOM TextLayer 的**可见文字**替代栅格文字，试图省掉文字栅格化。
 *   真机多份文档证明这条路无法保证一致性：
 *     - 重影：老画布里的 0.5x 占位栅格文字 + DOM 文字叠加（截图 1/2/5）
 *     - 巨大方框字：嵌入字体子集未随 getOperatorList 注册 / 字体名匹配失败，
 *       span 落到回退字体，字符宽度与 pdf.js 定位不符（截图 3）
 *     - 数学符号错位：q-dot 这类组合字形浏览器无法用 DOM 复现（截图 5）
 *   自造夹具的像素探针只验证了"文字被剥离/图片零差"，验证不了字体度量一致性。
 *
 *   现改为 pdf.js 官方用法：DOM 文字层保持**透明**，只承载文本选择/搜索；
 *   **视觉 100% 由旧栅格路径提供**。开启实验功能不会出现任何渲染异常，
 *   翻页性能继续由占位渲染 / canvas 池 / rAF 预渲染等机制保障。
 *
 * 管线对旧路径的唯一接触点仍是 document_reader.js 顶部的总入口，且新方案下
 * render() 恒返回 false（旧路径照常栅格化），不存在两套视觉叠加的可能。
 */
// 单页 span 上限：密集文字页成千上万个 span 是 DOM 卡顿源，超过就不建选择层
const MAX_TEXT_DIVS = 4000;

/**
 * 预读文本流并计数（见 MAX_TEXT_DIVS）。TextLayer 对每个带 str 的 item 建一个
 * span，所以 items 数是 span 数的上界：超限立即取消流，一个 span 都不建。
 * 未超限时返回 TextLayer 可直接消费的 TextContent（pump 只消费
 * items/styles/lang，与逐块投递原始流等价）；非流输入（测试桩/旧调用方
 * 直接给 TextContent）原样返回，只在带 items 时预判。
 */
async function _collect_text_content(source, limit) {
    if (!source || typeof source.getReader !== 'function') {
        return (source?.items?.length || 0) > limit ? null : source;
    }
    const reader = source.getReader();
    const items = [];
    const styles = Object.create(null);
    let lang = null;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk_items = value?.items || [];
            if (items.length + chunk_items.length > limit) {
                try { await reader.cancel(); } catch (_) {}
                return null;
            }
            for (const item of chunk_items) items.push(item);
            if (value?.styles) Object.assign(styles, value.styles);
            if (lang == null) lang = value?.lang ?? null;
        }
    } finally {
        try { reader.releaseLock(); } catch (_) {}
    }
    return { items, styles, lang };
}

export function create_hybrid_pipeline(deps) {
    return new HybridPagePipeline(deps);
}

class HybridPagePipeline {
    constructor(deps) {
        this.deps = deps;
    }

    is_active(page_data) {
        return !!page_data?.__hybrid?.container;
    }

    /**
     * 建立透明文字选择层，然后**交回**旧栅格路径（返回 false）。
     * 幂等：层已在 DOM 且尺寸/旋转未变时直接返回 false，不做任何工作。
     */
    async render(page_index, page_data, flags = {}) {
        const d = this.deps;
        if (!d.enabled()) { this._yield(page_data); return false; }
        if (d.paused()) return false;
        if (flags.is_placeholder) return false;
        // 离屏预渲染不需要文本选择：给它建 TextLayer 会让几十页的 span 常驻 DOM
        if (flags.is_prerender) return false;
        if (page_data.render_mode !== 'pdfjs') return false;
        const el = d.page_element(page_data);
        if (!el) return false;

        const css_w = d.css_width(page_data);
        // 取 pdf_page 自己的 /Rotate + 用户旋转（见 document_reader._page_view_rot）。
        // 只取用户旋转会把 PDF 声明的 /Rotate 覆盖掉，文字层与栅格层会错位。
        const rot = d.rotation(d.get_pdf_page(page_index));
        const st = page_data.__hybrid;
        if (st?.container?.parentNode === el && st.css_w === css_w && st.rot === rot) {
            return false;
        }
        if (st) this.release(page_data);

        const gen = page_data.__hybrid_gen || 0;
        const alive = () => gen === (page_data.__hybrid_gen || 0) &&
            d.is_open() && d.page_element(page_data) === el;

        let container = null, layer = null;
        try {
            const mod = await d.modules();
            if (!alive()) return false;

            let pdf_page = d.get_pdf_page(page_index);
            if (!pdf_page) {
                const folder = d.get_folder();
                if (!folder?.pdfDoc) return false;
                pdf_page = await folder.pdfDoc.getPage(page_data.page_num);
                d.put_pdf_page(page_index, pdf_page);
            }
            if (!alive()) return false;

            const base = pdf_page.getViewport({ scale: 1, rotation: rot });
            const scale = css_w > 0 ? css_w / base.width : 1;
            const viewport = pdf_page.getViewport({ scale, rotation: rot });

            container = document.createElement('div');
            container.className = 'doc-reader-hybrid-text';
            container.style.setProperty('--min-font-size', '1');
            container.style.setProperty('--total-scale-factor', String(scale));
            container.style.setProperty('--scale-round-x', '1px');
            container.style.setProperty('--scale-round-y', '1px');
            container.style.pointerEvents = 'none';
            el.insertBefore(container, el.firstChild);

            // MAX_TEXT_DIVS 的语义是「密集页不建选择层」，必须在建 span 之前判断：
            // 先逐块读文本流计数，超限立即取消。
            const text_content = await _collect_text_content(pdf_page.streamTextContent(), MAX_TEXT_DIVS);
            if (!text_content) {
                this._cleanup(container, layer);
                return false;
            }
            if (!alive()) {
                this._cleanup(container, layer);
                return false;
            }

            layer = new mod.TextLayer({
                textContentSource: text_content,
                container, viewport,
            });
            await layer.render();
            if (!alive()) {
                this._cleanup(container, layer);
                return false;
            }

            // 不重写 font-family、不隐藏 span —— 透明层不需要字体正确，
            // 也不参与视觉，任何字体处理只会引入与栅格不一致的风险。
            page_data.__hybrid = { container, layer, css_w, rot, gen };
            return false; // ← 视觉完全交给旧栅格路径
        } catch (e) {
            this._cleanup(container, layer);
            return false;
        }
    }

    /** 关闭开关：拆掉选择层。管线不写任何渲染守卫，无需清零。 */
    _yield(page_data) {
        if (!page_data?.__hybrid) return;
        this.release(page_data);
    }

    /** 页面离开视口：立刻拆掉文字选择层，避免滚动过的页把 span 永远留在 DOM。
     *  翻回时 _render_pdf_page_direct 会重建，代价可接受（选择层本就是可选增强）。 */
    on_hidden(page_data) { this.release(page_data); }

    /** 虚拟化卸载 / 关闭：同步拆层，递增代次让在途 build 自行丢弃。 */
    release(page_data) {
        const st = page_data?.__hybrid;
        page_data.__hybrid_gen = (page_data.__hybrid_gen || 0) + 1;
        if (!st) return;
        try { st.layer?.cancel?.(); } catch (_) {}
        try { st.container?.remove?.(); } catch (_) {}
        page_data.__hybrid = null;
    }

    close() {
        for (const pd of (this.deps.pages() || [])) this.release(pd);
    }

    _cleanup(container, layer) {
        try { layer?.cancel?.(); } catch (_) {}
        try { container?.remove?.(); } catch (_) {}
    }
}
