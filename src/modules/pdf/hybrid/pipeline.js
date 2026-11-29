/**
 * pipeline.js —— 分层混合渲染管线（实验性，与旧栅格路径完全隔离）
 *
 * 页面按内容分三类：
 *   text   —— 只有 DOM 文字层
 *   mixed  —— DOM 文字层 + 背景 canvas（只画非文字内容）
 *   raster —— 交回旧栅格路径（扫描件、纯图、无文字页）
 *
 * 本模块自包含全部新逻辑（判定 / 文字层 / 字体 / 非文字 canvas / 生命周期）。
 * document_reader.js 只有一个总开关和一个总入口，不在旧逻辑里散落新判断。
 *
 * 与旧路径的三条隔离契约（都有执行型测试守卫）：
 *   1. 文字层用独立类名 doc-reader-hybrid-text，不带旧版遗留的
 *      .doc-reader-text-layer —— 后者会被旧路径 _create_pdf_page_layers 无条件删除。
 *   2. 接管页面时给 .doc-reader-page 加 hybrid-active，让空的老 pdf-canvas
 *      透明化（它和混合背景同为 z-index:1，否则白底会盖住背景 canvas）。
 *   3. 关闭开关时 _yield() 拆层并清掉渲染守卫，避免旧路径把空白页当成"已渲染"跳过。
 *
 * 不 import pdf.js：TextLayer / OPS 由 deps.modules() 惰性提供。
 */
import { suppress_text_on_ctx } from './ctx-suppress.js';

/** 非文字 opcode（图片 / 路径 / 填充 / 渐变 / 表单 / 标注 / 透明度组）。 */
const NON_TEXT_OPS = new Set([
    'beginInlineImage', 'beginImageData', 'endInlineImage',
    'paintXObject', 'paintImageXObject', 'paintJpegXObject',
    'paintInlineImageXObject', 'paintInlineImageXObjectGroup',
    'paintImageMaskXObject', 'paintImageMaskXObjectGroup',
    'paintImageXObjectRepeat', 'paintImageMaskXObjectRepeat',
    'paintSolidColorImageMask',
    'moveTo', 'lineTo', 'curveTo', 'curveTo2', 'curveTo3', 'closePath',
    'rectangle', 'stroke', 'closeStroke', 'fill', 'eoFill',
    'fillStroke', 'eoFillStroke', 'closeFillStroke', 'closeEOFillStroke',
    'endPath', 'clip', 'eoClip', 'shadingFill',
    'constructPath', 'rawFillPath', 'strokePath', 'fillPath', 'eoFillPath',
    'fillStrokePath', 'eoFillStrokePath', 'paintShading',
    'paintFormXObjectBegin', 'paintFormXObjectEnd',
    'beginGroup', 'endGroup', 'beginAnnotation', 'endAnnotation',
    'setStrokeTransparent', 'setFillTransparent',
]);

/** 文字 opcode 及"只改状态、不画东西"的无害 opcode。 */
const TEXT_OPS = new Set([
    'beginText', 'endText', 'setFont', 'showText', 'showSpacedText',
    'nextLineShowText', 'nextLineSetSpacingShowText',
    'setTextMatrix', 'moveText', 'setLeadingMoveText',
    'setCharSpacing', 'setWordSpacing', 'setHScale', 'setLeading',
    'setTextRenderingMode', 'setTextRise', 'setCharWidth', 'setCharWidthBounds',
    // 纯状态类，不产生可见图形
    'dependency', 'save', 'restore', 'transform',
    'setLineWidth', 'setLineCap', 'setLineJoin', 'setMiterLimit', 'setDash',
    'setRenderingIntent', 'setFlatness', 'setGState',
    'setStrokeColorSpace', 'setFillColorSpace', 'setStrokeColor', 'setStrokeColorN',
    'setFillColor', 'setFillColorN', 'setStrokeGray', 'setFillGray',
    'setStrokeRGBColor', 'setFillRGBColor', 'setStrokeCMYKColor', 'setFillCMYKColor',
    'markPoint', 'markPointProps', 'beginMarkedContent', 'beginMarkedContentProps',
    'endMarkedContent', 'beginCompat', 'endCompat',
]);

const FONT_LOAD_TIMEOUT_MS = 1500;
const MAX_TEXT_DIVS = 100000;

const bare = s => String(s).replace(/^["']|["']$/g, '');
const quoted = s => `"${bare(s).replace(/"/g, '')}"`;

export function create_hybrid_pipeline(deps) {
    return new HybridPagePipeline(deps);
}

class HybridPagePipeline {
    constructor(deps) {
        this.deps = deps;
    }

    is_active(page_data) {
        return !!(page_data?.__hybrid?.container || page_data?.__hybrid?.bgCanvas);
    }

    /**
     * 交回旧栅格路径：拆掉本页混合层，并把旧路径的渲染守卫清零。
     * 只清守卫还不够——混合页从未写过 pdf_canvas，旧路径的
     * `css_width===css_w && dpr===target && pdf_canvas.width>0` 会命中一个
     * 空白的默认画布而永久空白。关闭开关时必须让旧路径真正重渲染。
     */
    _yield(page_data) {
        if (!page_data?.__hybrid) return;
        this.release(page_data);
        page_data.pdf_render_css_width = 0;
        page_data.pdf_render_dpr = 0;
    }

    /** 唯一入口：返回 true 表示本页已由新管线处理，调用方必须跳过旧栅格路径。 */
    async render(page_index, page_data, flags = {}) {
        const d = this.deps;
        if (!d.enabled()) { this._yield(page_data); return false; }
        if (d.paused()) return false;
        // 手势期 0.5x 占位由旧路径负责：它只需要一张低清位图，
        // 在这里建文字层/背景 canvas 既浪费又会拖慢手势帧。
        if (flags.is_placeholder) return false;
        if (page_data.render_mode !== 'pdfjs') return false;
        const el = d.page_element(page_data);
        if (!el) return false;
        const css_w = d.css_width(page_data);
        if (!(css_w > 0)) return false;
        const rot = d.rotation();

        // 已建层：完全相同则零成本返回；只是页盒宽/旋转变化则原地更新，
        // 不销毁 span、不重建 TextLayer（密集文字页重建几千个 span 是主要开销）。
        const st = page_data.__hybrid;
        if (st && st.kind !== 'raster' && st.container?.parentNode === el) {
            // 混排页如果预渲染阶段只建了文字层、还没画背景 canvas，
            // 现在进入视口必须补上（不能因为尺寸没变就跳过）。
            const needsCanvas = st.kind === 'mixed' && !st.bgCanvas;
            if (st.css_w === css_w && st.rot === rot && !needsCanvas) {
                // 滚动进出会由旧路径补建一个空 pdf_canvas（白底），
                // 这里重新盖上透明标记，保证背景 canvas 始终可见。
                this._mask_old_canvas(page_data);
                page_data.pdf_render_css_width = css_w;
                return true;
            }
            if (await this._update(page_index, page_data, st, css_w, rot)) return true;
            // 原地更新失败（cancel / 文档关闭等）→ 释放后走完整重建
        }
        if (st) this.release(page_data);

        // 旧路径靠 pdf_render_promise 去重，而混合入口在它之前；这里必须自己挡住。
        // 否则两个并发 build 会各插一套图层，先插的那套变成孤儿，
        // 残留的白底 canvas 正好盖住后来者的背景。
        const inflight = page_data.__hybrid_build;
        if (inflight) return inflight;
        const build = this._build(page_index, page_data, flags, el, css_w, rot);
        page_data.__hybrid_build = build;
        try { return await build; }
        finally {
            if (page_data.__hybrid_build === build) page_data.__hybrid_build = null;
        }
    }

    /** 空的老 pdf-canvas 与混合背景同为 z-index:1；把它的白底透明化，
     *  否则旧路径在页面初始化时建的空画布会盖住混合背景 canvas。 */
    _mask_old_canvas(page_data) {
        const c = page_data?.pdf_canvas;
        if (c) c.style.background = 'transparent';
    }

    async _build(page_index, page_data, flags, el, css_w, rot) {
        const d = this.deps;
        const gen = page_data.__hybrid_gen || 0;
        const alive = () => gen === (page_data.__hybrid_gen || 0) &&
            d.is_open() && d.page_element(page_data) === el;

        let container = null, layer = null, bgCanvas = null, task = null, supp = null;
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

            const verdict = await this._classify(pdf_page, mod.OPS);
            if (!alive()) return false;
            if (verdict.kind === 'raster') return false;

            const base = pdf_page.getViewport({ scale: 1, rotation: rot });
            const viewport = pdf_page.getViewport({ scale: css_w / base.width, rotation: rot });
            d.set_page_dims(page_data, base.width, base.height);

            // 隔离契约 2：标记接管，CSS 让旧画布白底透明（滚动期新补建的画布也自动生效）
            el.classList.add('hybrid-active');
            this._mask_old_canvas(page_data);

            // 隔离契约 1：独立类名，旧路径的 .doc-reader-text-layer 清理不会删掉它
            container = document.createElement('div');
            container.className = 'doc-reader-hybrid-text';
            container.style.setProperty('--min-font-size', '1');
            container.style.setProperty('--total-scale-factor', String(viewport.scale));
            container.style.setProperty('--scale-round-x', '1px');
            container.style.setProperty('--scale-round-y', '1px');
            container.style.pointerEvents = 'none';
            container.style.visibility = 'hidden';
            el.insertBefore(container, el.firstChild);

            layer = new mod.TextLayer({
                textContentSource: pdf_page.streamTextContent(),
                container, viewport,
            });
            await layer.render();
            if (!alive() || (layer.textDivs?.length || 0) > MAX_TEXT_DIVS) {
                this._cleanup(page_data, container, layer, bgCanvas, task, supp);
                return false;
            }

            // 字体重写 + FontFace 判定：有字体的 span 交给 DOM，
            // 没字体的（Type3 / 字体缺失）隐藏，让背景 canvas 里的路径字形显示。
            const tc = await pdf_page.getTextContent({ disableNormalization: true });
            if (!alive()) { this._cleanup(page_data, container, layer, bgCanvas, task, supp); return false; }
            const domFamilies = this._rewrite_fonts(tc, layer.textDivs || []);
            await this._wait_fonts(domFamilies);
            if (!alive()) { this._cleanup(page_data, container, layer, bgCanvas, task, supp); return false; }
            container.style.visibility = '';

            // 离屏预渲染只建文字层：背景 canvas 是主线程栅格化，
            // 滑动期给几十页做这件事正是卡顿源；等真正进入视口再补画。
            if (verdict.kind === 'mixed' && !flags.is_prerender) {
                const dpr = d.desired_dpr(page_index, page_data);
                const w = Math.max(1, Math.ceil(viewport.width * dpr));
                const h = Math.max(1, Math.ceil(viewport.height * dpr));
                bgCanvas = d.acquire_canvas(w, h);
                if (!bgCanvas) {
                    this._cleanup(page_data, container, layer, null, null, null);
                    return false;
                }
                bgCanvas.className = 'doc-reader-hybrid-bg';
                bgCanvas.style.width = '100%';
                bgCanvas.style.height = '100%';
                el.insertBefore(bgCanvas, container); // 背景在文字之前（z-index 也更低）

                const ctx = bgCanvas.getContext('2d', { alpha: false });
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, w, h);
                supp = suppress_text_on_ctx(ctx,
                    font => domFamilies.some(f => String(font).includes(f)));
                const renderViewport = pdf_page.getViewport({
                    scale: css_w / base.width * dpr, rotation: rot,
                });
                task = pdf_page.render({
                    canvasContext: ctx, viewport: renderViewport, annotationMode: 0,
                });
                await task.promise;
                task = null;
                supp.restore();
                supp = null;
                if (!alive()) {
                    this._cleanup(page_data, container, layer, bgCanvas, null, null);
                    return false;
                }
            }

            page_data.__hybrid = {
                kind: verdict.kind, container, layer, bgCanvas,
                css_w, rot, gen, domFamilies, task: null, supp: null,
            };
            page_data.pdf_render_css_width = css_w;
            page_data.pdf_render_dpr = d.desired_dpr(page_index, page_data);
            return true;
        } catch (e) {
            this._cleanup(page_data, container, layer, bgCanvas, task, supp);
            return false; // 任何失败都交回旧栅格路径
        }
    }

    /** 页面隐藏：保留层（翻回零成本），不归还 canvas。 */
    on_hidden(page_data) { /* 有意留空：层在虚拟化卸载时才释放 */ }

    /** 虚拟化卸载 / 关闭：同步释放两层，递增代次让在途 build 自行丢弃。 */
    release(page_data) {
        const st = page_data?.__hybrid;
        page_data.__hybrid_gen = (page_data.__hybrid_gen || 0) + 1;
        if (!st) return;
        try { st.task?.cancel?.(); } catch (_) {}
        if (st.supp) { try { st.supp.restore(); } catch (_) {} }
        try { st.layer?.cancel?.(); } catch (_) {}
        try { st.container?.remove?.(); } catch (_) {}
        if (st.bgCanvas) {
            try { this.deps.release_canvas(st.bgCanvas); } catch (_) {}
        }
        // 撤销 hybrid-active：否则下次旧路径复用这页时老画布仍是透明的
        try { this.deps.page_element(page_data)?.classList?.remove?.('hybrid-active'); } catch (_) {}
        try { if (page_data.pdf_canvas) page_data.pdf_canvas.style.background = ''; } catch (_) {}
        page_data.__hybrid = null;
    }

    close() {
        for (const pd of (this.deps.pages() || [])) this.release(pd);
    }

    /** 页盒宽 / 旋转变化时的原地更新：复用 TextLayer 与 span，只更新
     *  CSS 缩放变量、页宽高和（混排页的）背景 canvas。 */
    async _update(page_index, page_data, st, css_w, rot) {
        const d = this.deps;
        const gen = st.gen;
        const alive = () => gen === (page_data.__hybrid_gen || 0) &&
            d.is_open() &&
            st.container?.parentNode === d.page_element(page_data);
        try {
            const mod = await d.modules();
            const pdf_page = d.get_pdf_page(page_index);
            if (!pdf_page || !alive()) return false;

            const base = pdf_page.getViewport({ scale: 1, rotation: rot });
            const viewport = pdf_page.getViewport({ scale: css_w / base.width, rotation: rot });
            st.container.style.setProperty('--total-scale-factor', String(viewport.scale));
            if (typeof st.layer?.update === 'function') st.layer.update({ viewport });
            d.set_page_dims(page_data, base.width, base.height);
            this._mask_old_canvas(page_data);

            if (st.kind === 'mixed') {
                // 先取消在途渲染并恢复被覆盖的 ctx 方法
                try { st.task?.cancel?.(); } catch (_) {}
                if (st.supp) { st.supp.restore(); st.supp = null; }

                const dpr = d.desired_dpr(page_index, page_data);
                const w = Math.max(1, Math.ceil(viewport.width * dpr));
                const h = Math.max(1, Math.ceil(viewport.height * dpr));
                let canvas = st.bgCanvas;
                if (!canvas || canvas.width !== w || canvas.height !== h) {
                    const old = canvas;
                    canvas = d.acquire_canvas(w, h);
                    if (!canvas) return false;
                    canvas.className = 'doc-reader-hybrid-bg';
                    canvas.style.width = '100%';
                    canvas.style.height = '100%';
                    st.container.parentNode.insertBefore(canvas, st.container);
                    if (old) d.release_canvas(old);
                    st.bgCanvas = canvas;
                }
                const ctx = canvas.getContext('2d', { alpha: false });
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, w, h);
                st.supp = suppress_text_on_ctx(ctx,
                    font => st.domFamilies.some(f => String(font).includes(f)));
                const renderViewport = pdf_page.getViewport({
                    scale: css_w / base.width * dpr, rotation: rot,
                });
                const task = pdf_page.render({
                    canvasContext: ctx, viewport: renderViewport, annotationMode: 0,
                });
                st.task = task;
                await task.promise;
                st.task = null;
                st.supp.restore();
                st.supp = null;
                if (!alive()) return false;
            }

            st.css_w = css_w;
            st.rot = rot;
            st.gen = gen;
            page_data.pdf_render_css_width = css_w;
            page_data.pdf_render_dpr = d.desired_dpr(page_index, page_data);
            return true;
        } catch (e) {
            return false;
        }
    }

    _cleanup(page_data, container, layer, bgCanvas, task, supp) {
        try { task?.cancel?.(); } catch (_) {}
        try { supp?.restore?.(); } catch (_) {}
        try { layer?.cancel?.(); } catch (_) {}
        try { container?.remove?.(); } catch (_) {}
        if (bgCanvas) { try { this.deps.release_canvas(bgCanvas); } catch (_) {} }
        try { this.deps.page_element(page_data)?.classList?.remove?.('hybrid-active'); } catch (_) {}
        try { if (page_data?.pdf_canvas) page_data.pdf_canvas.style.background = ''; } catch (_) {}
    }

    async _classify(page, OPS) {
        if (page.__hybridClassify) return page.__hybridClassify;
        const run = async () => {
            try {
                const ol = await page.getOperatorList({ annotationMode: 0 });
                const byCode = new Map();
                for (const name of Object.keys(OPS || {})) {
                    const code = OPS[name];
                    if (Number.isInteger(code) && !byCode.has(code)) byCode.set(code, name);
                }
                let hasText = false, hasNonText = false;
                for (const code of (ol?.fnArray || [])) {
                    const name = byCode.get(code);
                    // 未知 opcode 以及不在白名单里的 opcode 一律当作非文字（保守）
                    if (!name || NON_TEXT_OPS.has(name) || !TEXT_OPS.has(name)) hasNonText = true;
                    else hasText = true;
                }
                const anns = await page.getAnnotations({ intent: 'display' });
                if (anns?.length) hasNonText = true;
                const kind = hasNonText ? (hasText ? 'mixed' : 'raster')
                    : (hasText ? 'text' : 'raster');
                return { kind, hasText, hasNonText };
            } catch (e) {
                return { kind: 'raster', hasText: false, hasNonText: true, reason: 'error' };
            }
        };
        page.__hybridClassify = run();
        return page.__hybridClassify;
    }

    /** 一次性取出所有已注册家族。原实现每个 span 都遍历一次 FontFaceSet，
     *  密集文字页是 O(span数 × 家族数)；这里降为一次遍历 + Set 查表。 */
    _registered_font_families() {
        const set = new Set();
        const fonts = globalThis.document?.fonts;
        if (fonts && typeof fonts[Symbol.iterator] === 'function') {
            for (const face of fonts) set.add(bare(face.family));
        }
        return set;
    }

    /** 把每个 span 的 font-family 改成 pdf.js 实际注册的家族；
     *  没有 FontFace 的 span 隐藏（交给背景 canvas 画 Type3 字形）。 */
    _rewrite_fonts(tc, divs) {
        const styles = tc?.styles || {};
        const registered = this._registered_font_families();
        const result = [];
        let i = 0;
        for (const item of (tc?.items || [])) {
            if (typeof item.str !== 'string') continue;
            const span = divs[i++];
            if (!span) break;
            const st = styles[item.fontName] || {};
            const family = st.fontSubstitutionLoadedName || item.fontName;
            if (!family) continue;
            const f = quoted(family);
            span.style.fontFamily = f;
            // 存裸名：pdf.js 写进 ctx.font 的家族名常不带引号，
            // 带引号的判据（"g_d0_sf2"）永远匹配不上。
            if (registered.has(bare(family))) result.push(bare(family));
            else span.style.visibility = 'hidden';
        }
        return result;
    }

    async _wait_fonts(families) {
        const fonts = globalThis.document?.fonts;
        if (!families.length || !fonts?.load) return;
        const loads = families.map(f =>
            Promise.resolve(fonts.load(`16px "${f}"`)).catch(() => {}));
        await Promise.race([
            Promise.all(loads),
            new Promise(r => setTimeout(r, FONT_LOAD_TIMEOUT_MS)),
        ]);
    }
}
