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
 * 单页累计文本字符上限。
 *
 * MAX_TEXT_DIVS 只数文本项个数，而一个 item 的 str 可以是任意长的字符串
 * （退化/恶意 PDF 里单个 item 就能带几 MB 文本）。span 的文本节点内存由字符数
 * 决定，所以字符数才是文本层内存的真实上界：超限同样整页不建选择层。
 * 正常页远达不到：4000 项 × 平均 20 字 ≈ 8 万字符。
 */
const MAX_TEXT_CHARS = 500000;

/**
 * 文字选择层的几何安全上限（CSS px，单边 + 面积）。
 *
 * viewport 的 scale = css_w / base.width，而 base.width 是 PDF 页的原始宽度。
 * 退化页（MediaBox 极窄、宽高比极小）会让 scale 爆炸：1pt 宽、842pt 高的页在
 * 800px 页盒里 scale=800，viewport 高 673600px。pdf.js 的 TextLayer 会把这个
 * 倍率乘进每个 span 的 font-size，并在隐藏度量画布上以
 * ctx.font = <font-height × scale>px 调 measureText：几十万 px 的字体在
 * Chromium 里就是字形缓存/纹理分配失控的入口（真机表现：PDF 画布先黑、
 * 继而整个应用窗口黑屏）。
 *
 * 单边取 Chromium 的画布/纹理上限 16384，面积取 2^28（268M 像素，同样是
 * Chromium 的画布面积上限）。选择层是纯加成功能：超限直接不建，旧栅格路径
 * 一行都不受影响。
 */
const MAX_TEXT_LAYER_PX = 16384;
const MAX_TEXT_LAYER_AREA = 268435456;

/** viewport 是否在浏览器可安全布局/栅格化的范围内（见 MAX_TEXT_LAYER_*）。 */
function _layer_viewport_ok(viewport) {
    const w = Number(viewport?.width);
    const h = Number(viewport?.height);
    if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return false;
    if (w > MAX_TEXT_LAYER_PX || h > MAX_TEXT_LAYER_PX) return false;
    return w * h <= MAX_TEXT_LAYER_AREA;
}

/**
 * 预读文本流并计数（见 MAX_TEXT_DIVS）。TextLayer 对每个带 str 的 item 建一个
 * span，所以 items 数是 span 数的上界：超限立即取消流，一个 span 都不建。
 * 未超限时返回 TextLayer 可直接消费的 TextContent（pump 只消费
 * items/styles/lang，与逐块投递原始流等价）；非流输入（测试桩/旧调用方
 * 直接给 TextContent）原样返回，只在带 items 时预判。
 */
async function _collect_text_content(source, limit) {
    if (!source || typeof source.getReader !== 'function') {
        if ((source?.items?.length || 0) > limit) return null;
        let chars = 0;
        for (const item of source?.items || []) chars += item?.str?.length || 0;
        return chars > MAX_TEXT_CHARS ? null : source;
    }
    const reader = source.getReader();
    const items = [];
    const styles = Object.create(null);
    let lang = null;
    let chars = 0;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            const chunk_items = value?.items || [];
            // 计数与收集同一趟完成：旧写法先整块数一遍字符、再整块 push 一遍，
            // 每块多走一次循环。超限时这一块本来就要整体丢弃，先 push 不影响结果。
            for (const item of chunk_items) {
                items.push(item);
                chars += item?.str?.length || 0;
            }
            if (items.length > limit || chars > MAX_TEXT_CHARS) {
                try { await reader.cancel(); } catch (_) {}
                return null;
            }
            if (value?.styles) Object.assign(styles, value.styles);
            if (lang == null) lang = value?.lang ?? null;
        }
    } catch (err) {
        // 读失败同样要取消：只 releaseLock 的话 pdf.js 的文本流还在后台产出，
        // 一页打不开就会把整条流挂在内存里直到文档关闭。
        try { await reader.cancel(); } catch (_) {}
        throw err;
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
        // 成功的模块表（pdf.min.mjs 的 { OPS, TextLayer }）。真实依赖每次调用都会
        // 重新构造一个对象：import() 本身有模块缓存，但 .then(...) 的回调与对象
        // 分配是每页一次。失败不缓存，下一页照常重试。
        this._mod = null;
    }

    is_active(page_data) {
        return !!(page_data?.__hybrid?.container || page_data?.__hybrid_pending?.container);
    }

    /**
     * 建立透明文字选择层，然后**交回**旧栅格路径（返回 false）。
     * 幂等：层已在 DOM 且尺寸/旋转未变时直接返回 false，不做任何工作。
     *
     * 同一页同一尺寸永远只有一个在途构建（__hybrid_pending）：
     *  - 首次打开时 _on_page_visible 与 _load_pdf_page 会在同一个 tick 各触发一次
     *    render，resize / force 抖动还会叠上更多。没有这道闸，每个调用都会往同一个
     *    page_element 里插一个容器，最后完成的覆盖 __hybrid，其余永远无人回收——
     *    每页每次显示泄漏一整个 TextLayer（最多 4000 span），正是「开纯文字直排后
     *    越用越卡、画布乃至整窗黑屏」的溢出源。
     *  - 在途构建由 token 认领；release / 新尺寸构建会把 token 作废并同步摘掉它已
     *    插入的容器，不必等它下一次检查。
     */
    async render(page_index, page_data, flags = {}) {
        const d = this.deps;
        // 整段包在 try 里：render 的返回值被旧栅格路径 await，任何异常穿出去都会
        // 中止整页渲染（画布保持空白/黑）。混合层失败只能退化为「没有选择层」，
        // 绝不能影响旧路径的可见性。
        let container = null, layer = null, token = null;
        try {
            if (!d.enabled()) { this._yield(page_data); return false; }
            if (d.paused()) return false;
            if (flags.is_placeholder) return false;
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
            const pending = page_data.__hybrid_pending;
            if (pending && pending.css_w === css_w && pending.rot === rot && pending.el === el) {
                return false; // 同参数构建已在途：合并，不叠第二个容器
            }
            if (st || pending) this.release(page_data);

            token = { css_w, rot, el, container: null, layer: null };
            page_data.__hybrid_pending = token;
            const alive = () => page_data.__hybrid_pending === token &&
                d.enabled() && d.is_open() && d.page_element(page_data) === el;

            if (!this._mod) this._mod = await d.modules();
            const mod = this._mod;
            if (!alive()) { this._settle(page_data, token); return false; }

            let pdf_page = d.get_pdf_page(page_index);
            if (!pdf_page) {
                const folder = d.get_folder();
                if (!folder?.pdfDoc) { this._settle(page_data, token); return false; }
                pdf_page = await folder.pdfDoc.getPage(page_data.page_num);
                d.put_pdf_page(page_index, pdf_page);
            }
            if (!alive()) { this._settle(page_data, token); return false; }

            const base = pdf_page.getViewport({ scale: 1, rotation: rot });
            const scale = css_w > 0 && base?.width > 0 ? css_w / base.width : 1;
            if (!(scale > 0) || !Number.isFinite(scale)) { this._settle(page_data, token); return false; }
            const viewport = pdf_page.getViewport({ scale, rotation: rot });
            // 退化页/异常页：几何超限时不建层（见 MAX_TEXT_LAYER_*）。必须在建容器
            // 之前判断，否则 pdf.js 已经按超大 viewport 写好 CSS 尺寸。
            if (!_layer_viewport_ok(viewport)) { this._settle(page_data, token); return false; }

            container = document.createElement('div');
            token.container = container;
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
                this._settle(page_data, token);
                return false;
            }
            if (!alive()) {
                this._cleanup(container, layer);
                this._settle(page_data, token);
                return false;
            }

            layer = new mod.TextLayer({
                textContentSource: text_content,
                container, viewport,
            });
            token.layer = layer;
            await layer.render();
            if (!alive()) {
                this._cleanup(container, layer);
                this._settle(page_data, token);
                return false;
            }
            // 兜底：MAX_TEXT_DIVS 的预判假设「一个文本项最多建一个 span」。
            // pdf.js 将来若拆分文本项，预判就不再是上界；按实际 textDivs 再验
            // 一次，超限宁可不要选择层，也不能把上万个 span 留在 DOM。
            if ((layer.textDivs?.length || 0) > MAX_TEXT_DIVS) {
                this._cleanup(container, layer);
                this._settle(page_data, token);
                return false;
            }

            // 不重写 font-family、不隐藏 span —— 透明层不需要字体正确，
            // 也不参与视觉，任何字体处理只会引入与栅格不一致的风险。
            page_data.__hybrid = { container, layer, css_w, rot, gen: page_data.__hybrid_gen || 0 };
            this._settle(page_data, token);
            return false; // ← 视觉完全交给旧栅格路径
        } catch (_) {
            this._cleanup(container, layer);
            this._settle(page_data, token);
            return false;
        }
    }

    /** 关闭开关：拆掉选择层（含在途构建）。管线不写任何渲染守卫，无需清零。 */
    _yield(page_data) {
        // 在途构建也必须回收：卡在文本流读取 / layer.render 上时，只等它下一次
        // alive() 检查就是无限期常驻一个最多 4000 span 的容器（release 的注释
        // 已说明这一点，但这里此前只看了 __hybrid）。
        if (!page_data?.__hybrid && !page_data?.__hybrid_pending) return;
        this.release(page_data);
    }

    /** 页面离开视口：立刻拆掉文字选择层，避免滚动过的页把 span 永远留在 DOM。
     *  翻回时 _render_pdf_page_direct 会重建，代价可接受（选择层本就是可选增强）。 */
    on_hidden(page_data) { this.release(page_data); }

    /** 虚拟化卸载 / 关闭：同步拆层，作废在途构建并摘掉它已插入的容器。 */
    release(page_data) {
        if (!page_data) return;
        const st = page_data.__hybrid;
        const pending = page_data.__hybrid_pending;
        page_data.__hybrid_gen = (page_data.__hybrid_gen || 0) + 1;
        // 在途构建：只清 __hybrid 的话，它的容器要等它下一次 alive() 检查才被移除
        // （卡在文本流读取上就是无限期常驻），此处同步作废并回收。
        page_data.__hybrid_pending = null;
        if (pending) this._cleanup(pending.container, pending.layer);
        if (!st) return;
        this._cleanup(st.container, st.layer);
        page_data.__hybrid = null;
    }

    close() {
        let pages = [];
        try { pages = this.deps.pages() || []; } catch (_) { pages = []; }
        for (const pd of pages) this.release(pd);
    }

    /** 只清理仍属于本次构建的 pending 记号（更新的构建已认领时不能误清）。 */
    _settle(page_data, token) {
        if (token && page_data?.__hybrid_pending === token) page_data.__hybrid_pending = null;
    }

    _cleanup(container, layer) {
        try { layer?.cancel?.(); } catch (_) {}
        // 主动松开 span 引用：TextLayer 对象可能被在途的 render 帧继续持有，
        // 只摘容器的话这些 span 要等那一帧结束才可回收。
        try { if (Array.isArray(layer?.textDivs)) layer.textDivs.length = 0; } catch (_) {}
        try { container?.remove?.(); } catch (_) {}
    }
}
