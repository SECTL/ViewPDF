/**
 * 文档阅读器 · 位图缓存、显示/临时 canvas 池、像素预算淘汰、页资源释放、blob URL
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_cache()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { PDF_CANVAS_MAIN_MAX_COUNT, PDF_CANVAS_MAIN_MAX_COUNT_BURST } from './constants.js';

/**
 * L2 可编码源位图的原始字节上限（宽 × 高 × 4）。
 *
 * 为什么需要它：L2 存的是**压缩副本**，但编码前必须先把位图原样画进一块
 * 同尺寸的 OffscreenCanvas（编码器内部峰值通常再翻一倍）。8K 视口按 fit-width
 * 是 7648 CSS px 宽，@DPR1 一页 = 7648×10818 ≈ 316MiB：一次编码 = 316MiB 画布
 * + 数百 MiB 编码缓冲，而整个 L2 预算只有 48MiB（balanced）——即便 PNG 压到能
 * 放进 L2，这笔瞬时开销也远超它换来的收益，且与显示画布、L1 同时存在。
 *
 * 取 96MiB：4K 整页（3808×5389 ≈ 78MiB）仍可编码（文本页 PNG 可压到几 MiB，
 * 回访收益真实存在），8K 整页被跳过。超过本上限的页不进 L2 也不报错：
 * L2 只是回访加速层，跳过后行为与「没有 L2」完全一致。
 */
const BITMAP_L2_MAX_SOURCE_BYTES = 96 * 1024 * 1024;

/**
 * 显示画布冷备的条数上限（字节上限由档位表 display_canvas_spill_bytes 下发）。
 *
 * 为什么需要它：热池按档位预算裁剪（4K 下整页就超过预算），被裁掉的画布若当场
 * `width/height = 0`，下一轮同尺寸取用只能重新分配 —— 真机每次重分配 ≈ 200ms rAF
 * 帧饿。翻页 burst 一次会释放十几块同尺寸画布，全部丢弃等于把池的意义抹平。
 * 冷备至多留几块「即将被再次取用」的画布：命中时零重分配，超出上限时才显式归还。
 *
 * 字节上限按档位给（low 32MiB / balanced·high 128MiB）：1080p 整页 ~20MiB →
 * 能吸收一次 burst 的多数画布；4K 整页 78MiB → 只留一块（与热池「至少保留一块
 * 整页」同一原则）；8K 整页 316MiB 单块就超上限 → 一块都不留（冷备不是第二份
 * 常驻，绝不为它翻倍）。它受开发者实验开关 __devCanvasSpill 控制，默认关闭。
 */
const DISPLAY_CANVAS_SPILL_MAX_COUNT = 8;

/**
 * 近邻窗口（页）：活动页前后 N 页内的位图视为「马上会用」。
 *
 * 策略（2026-12）：缓存只为**确定/接近确定**的复用而增长。一个从未上过屏、
 * 又不在活动页近邻的位图（远窗预渲染的产物）只是「可能会用」：
 *  - 缓存还有空余时允许留下（不挤占别人），但标记 speculative，压力下第一个走；
 *  - 没有空余时**直接丢弃**（连一次插入-驱逐往返都不做）：它一定会先把
 *    「看过 / 紧邻」的条目挤出去，而那正是缓存存在的理由。
 * ±2 覆盖一次翻页能到达的全部页（上一页/下一页 + 再一页缓冲）；更远的页
 * 由预渲染负责把画布先画好，位图副本对它们没有额外价值。
 */
const BITMAP_CACHE_NEAR_PAGES = 2;

/**
 * ===== 内存结构总账（memory_structure_report）的估算与镜像常量 =====
 *
 * 无法精确字节记账的结构按「单条保守上界 × 条数」估算，并把 条数上限 × 同一上界
 * 作为它的字节上限：这样 `bytes <= cap` 等价于 `count <= count_cap`（真正被执行的
 * 那条不变量），既不会伪造精度，也不会让未记账的大对象从总账里消失。
 *
 * PDF_PAGE_CACHE_EST_BYTES：PDFPageProxy 持有解析后的操作符列表与页级对象引用
 * （字体/图像本身经 pdf.js 的 commonObjs 跨页共享）。4MiB 是「一页矢量内容 +
 * 一页对象引用」的保守上界，远大于正常页、又远小于一页 4K 位图。
 *
 * SIDEBAR_*_EST_BYTES：一页缩略图 = 编码后的 blob（JPEG，≤280 CSS 宽）+ 浏览器
 * 解码纹理（280×~400×4 ≈ 0.45MiB）+ 条目 DOM。1MiB 覆盖两者。
 */
const PDF_PAGE_CACHE_EST_BYTES = 4 * 1024 * 1024;
const SIDEBAR_THUMB_EST_BYTES = 1 * 1024 * 1024;
const SIDEBAR_ITEM_EST_BYTES = 1 * 1024 * 1024;
/** 挂起提交的条数上限（镜像 render.js `_dr_enforce_deferred_cap` 的 `size > 8`）。 */
const DR_DEFERRED_COMMIT_MAX_COUNT = 8;


const cache_methods = {
    _release_page_image(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        const img = page_data?._img_el;
        if (!img || !img.hasAttribute('src')) return;

        img.onload = null;
        img.removeAttribute('src');
        // blob URL 保留在 dataset.src，页面再次可见时复用；移除 src 后浏览器可回收解码纹理。
    },

    // ====== PDF 画布全局名额（主线程分区，见 constants.js 的 20 画布口径） ======

    /**
     * 主线程当前持有的 PDF 相关画布数。口径 = 仍有 backing store / 仍被 DOM 或
     * 队列引用的画布：在册整页画布、临时池、显示池、冷备、L2 编码画布、显示
     * 渲染宿主的在途整页与临时画布、侧边栏 DOM 占位与排队中的工作画布。
     * 批注瓦片与全局批注覆盖层不属于 PDF.js 栅格化产物，不计入。
     */
    _dr_pdf_canvas_live_count() {
        let n = 0;
        const pages = this.page_manager?.pages_list;
        const tracked = this._live_canvas_pages;
        if (tracked && pages) {
            for (const idx of tracked) {
                const pd = pages[idx];
                if (!pd) continue;
                const bmp = pd._dr_bmp_canvas;
                const has_bmp = pd._dr_bmp_active === true && bmp &&
                    bmp.width > 0 && bmp.height > 0;
                if (pd.pdf_canvas?.width > 0 || has_bmp) n++;
            }
        }
        n += (this._canvas_pool?.length || 0);
        n += (this._display_canvas_pool?.length || 0);
        n += (this._display_canvas_spill?.length || 0);
        if ((this._bitmap_l2_encoding || 0) > 0) n++;
        // 显示渲染宿主（门面或宿主本体）的账本：整页在途 + pdf.js 临时画布。
        const host = this._render_host?._display || this._render_host;
        n += (host?._admitted_pages?.size || 0);
        n += (host?._temp_records?.size || 0);
        // 侧边栏：DOM 里的占位画布 + 队列/在途里尚未上屏的工作画布。
        if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
            const list = document.querySelectorAll('.dr-page-sidebar-thumb');
            for (const el of list) {
                if (el && el.tagName === 'CANVAS') n++;
            }
        }
        const seen = new Set();
        const count_item = (it) => {
            const el = it?.img;
            if (el && el.tagName === 'CANVAS' && !seen.has(el)) {
                seen.add(el);
                n++;
            }
        };
        for (const it of (this._sidebar_thumb_queue || [])) count_item(it);
        count_item(this._sidebar_thumb_active);
        // 侧边栏单飞工作画布（div 占位经 _sidebar_acquire_scratch 借出）。
        if (this._sidebar_scratch_canvas) n++;
        return n;
    },

    _dr_pdf_canvas_max() {
        const v = Number(this._pdf_canvas_main_max);
        const base = (Number.isFinite(v) && v > 0) ? v : PDF_CANVAS_MAIN_MAX_COUNT;
        const live = this._dr_pdf_canvas_live_count();
        if (live < base) return base;
        // 弹性上限（2027-01-01 用户口径）：常态名额已满、且仍有**未满足的渲染
        // 需求**（宿主排队/在途，或侧边栏缩略图等待）时，主线程分区暂时扩到
        // burst（全局 32 = 主线程 28 + worker 4）；需求消失后本方法回到 base，
        // 既有回收（make_room / 页画布回收）自然收敛回常态 20。
        // burst 字段误配（有限但 ≤ base）= 弹性关闭（不是回退全局默认 26）；
        // 达到 burst 顶后仍返回 burst（can_create=false，但 make_room 的腾位
        // 目标是 burst-1，不会把池过度回收穿）。
        const burst = Number(this._pdf_canvas_main_max_burst);
        const demand = this._dr_pdf_canvas_render_demand();
        if (Number.isFinite(burst) && burst > base) {
            if (live >= burst) return demand ? burst : base;
            if (demand) return burst;
        } else if (Number.isFinite(burst)) {
            return base;    // 误配：弹性关闭
        }
        if (demand) return Math.max(base, PDF_CANVAS_MAIN_MAX_COUNT_BURST);
        return base;
    },

    /** 是否存在未满足的渲染需求（弹性上限的判据）：宿主有排队/在途渲染，
     * 或侧边栏缩略图队列非空。两者都是「特别需要渲染」的直接信号。 */
    _dr_pdf_canvas_render_demand() {
        const host = this._render_host?._display || this._render_host;
        if (typeof host?.has_demand === 'function' && host.has_demand()) return true;
        return (this._sidebar_thumb_queue?.length || 0) > 0;
    },

    /** 还能再新建一块主线程 PDF 画布吗（不创建、不记账，只判定）。 */
    _dr_pdf_canvas_can_create() {
        return this._dr_pdf_canvas_live_count() < this._dr_pdf_canvas_max();
    },

    /**
     * 为一次新建腾出名额：先回收最不可用的在册整页画布，再按「冷备 → 临时池
     * → 显示池最小者」的顺序显式归还 backing store。返回是否已腾出（调用方
     * 之后必须再判一次 can_create，宿主账本/队列画布可能无法由本方法回收）。
     */
    _dr_pdf_canvas_make_room(needed = 1) {
        const max = this._dr_pdf_canvas_max();
        const target = max - Math.max(1, needed | 0);
        this._enforce_live_page_canvas_cap?.();
        const release = (c) => {
            if (!c) return;
            try { c.width = 0; c.height = 0; } catch (_) {}
        };
        for (;;) {
            if (this._dr_pdf_canvas_live_count() <= target) return true;
            if (this._display_canvas_spill?.length) {
                release(this._display_canvas_spill.shift());
                continue;
            }
            if (this._canvas_pool?.length) {
                release(this._canvas_pool.shift());
                continue;
            }
            if (this._display_canvas_pool?.length) {
                let mi = 0;
                for (let i = 1; i < this._display_canvas_pool.length; i++) {
                    if (this._display_canvas_pool[i].width * this._display_canvas_pool[i].height <
                        this._display_canvas_pool[mi].width * this._display_canvas_pool[mi].height) mi = i;
                }
                const victim = this._display_canvas_pool.splice(mi, 1)[0];
                this._display_canvas_pool_bytes = Math.max(0,
                    this._display_canvas_pool_bytes - victim.width * victim.height * 4);
                victim.__pooled = false;
                release(victim);
                continue;
            }
            // 剩下的都是「正在用」的画布（在册页 / 宿主在途 / 侧边栏工作画布）：
            // 本方法不强行掐断，交给调用方拒绝或降级。
            return false;
        }
    },

    /**
     * 新建前的统一闸门：有空额直接放行；满额先腾池；仍满返回 false。
     * 调用方必须按各自语义降级（拒绝渲染 / 返回 null / 跳过 L2 / 用 div 占位），
     * 绝不能绕过本方法直接 createElement。
     */
    _dr_pdf_canvas_reserve_slot() {
        if (this._dr_pdf_canvas_can_create()) return true;
        this._dr_pdf_canvas_make_room(1);
        return this._dr_pdf_canvas_live_count() < this._dr_pdf_canvas_max();
    },

    // ====== Canvas 池（复用离屏 canvas，减少 GC 压力） ======

    _acquire_temp_canvas(width, height) {
        let canvas = this._canvas_pool.pop();
        if (!canvas) {
            // 全局 20 画布口径：满额时先归还池/冷备/在册画布，仍满才拒绝。
            // 主线程回退渲染依赖它抛错走失败重试，绝不无上限新建。
            if (!this._dr_pdf_canvas_reserve_slot()) {
                throw new Error(`pdf canvas budget exhausted: ${this._dr_pdf_canvas_live_count()}/${this._dr_pdf_canvas_max()}`);
            }
            canvas = document.createElement('canvas');
        }
        // 同尺寸不重赋：canvas.width/height 赋值会重新分配 backing store，
        // 与 _pdf_commit_render_result 的「同尺寸守卫」同一条口径。
        const w = Math.ceil(width), h = Math.ceil(height);
        if (canvas.width !== w) canvas.width = w;
        if (canvas.height !== h) canvas.height = h;
        return canvas;
    },

    /** 池化画布的字节求和（显示池 / 冷备 / 临时画布池共用同一口径）。 */
    _sum_canvas_bytes(list) {
        let bytes = 0;
        for (const c of list || []) bytes += (c?.width || 0) * (c?.height || 0) * 4;
        return bytes;
    },

    /** 临时画布池的字节上限：与显示画布池同源（同一份档位预算值）。
     *  未初始化（局部测试）时才用 48MiB 兜底；显式 0 就是 0（不得被兜底重新打开）。 */
    _temp_canvas_pool_max_bytes() {
        return Number.isFinite(this._display_canvas_pool_max_bytes)
            ? this._display_canvas_pool_max_bytes
            : 48 * 1024 * 1024;
    },

    _release_temp_canvas(canvas) {
        if (!canvas) return;
        // 只按条数封顶时，池里每块整页画布（2048×2896 ≈ 23.7MB）会常驻到关闭，
        // 而池的复用又要按尺寸重设 width/height（尺寸不同反而重分配）。
        // 与显示画布池同源封顶字节，超预算的画布立即置零释放 backing store。
        const max_bytes = this._temp_canvas_pool_max_bytes();
        const max_count = this._canvas_pool_max || 0;
        // 上限可能已收缩（切档 / 关开关）：先把池里超预算的旧画布归还，
        // 而不是只拒绝新画布、让旧的继续常驻。
        let pooled = this._sum_canvas_bytes(this._canvas_pool);
        while (this._canvas_pool.length &&
               (pooled > max_bytes || this._canvas_pool.length > max_count)) {
            const old = this._canvas_pool.shift();
            pooled -= (old.width || 0) * (old.height || 0) * 4;
            old.width = 0;
            old.height = 0;
        }
        const bytes = (canvas.width || 0) * (canvas.height || 0) * 4;
        if (bytes > 0 && this._canvas_pool.length < max_count
            && pooled + bytes <= max_bytes) {
            this._canvas_pool.push(canvas);
            return;
        }
        // 装不下就当场归还 backing store（宁可关掉，不保留超预算的画布）。
        if (canvas.width) canvas.width = 0;
        if (canvas.height) canvas.height = 0;
    },

    /**
     * 抹掉池化画布上的旧像素。
     *
     * 池化画布保留着上一页的整页内容；取用后它会先挂到新页面上，异步渲染完成
     * 前用户看到的就是别的页面的图（"错用其他页面内容"的闪现）。fillRect 不重
     * 分配 backing store，成本远低于一次 ~200ms 的重分配；白底与 PDF 纸张一致
     * （alpha:false 下 clearRect 是黑色，更突兀）。
     */
    _wipe_display_canvas(c) {
        if (!c || !(c.width > 0) || !(c.height > 0)) return;
        try {
            const g = c.getContext('2d', { alpha: false });
            if (!g || typeof g.fillRect !== 'function') return;
            g.setTransform(1, 0, 0, 1, 0, 0);
            g.fillStyle = '#ffffff';
            g.fillRect(0, 0, c.width, c.height);
        } catch (_) { /* 取不到上下文：保持旧行为 */ }
    },

    /** 取一块已按 (w,h) 分配好 backing store 的显示画布；复用时绝不重赋
     *  width/height——那会重新分配，正是要消掉的开销。池空才新建（唯一一次分配）。
     *
     *  @param {{wipe?: boolean}} [opts] - opts.wipe === false 表示调用方在同一个
     *    任务里会整幅重画（不透明 drawImage 全幅覆盖），此时抹白只是白付一次
     *    整页 fillRect。默认（不传 / wipe !== false）仍然抹：占位/回贴等只画部分
     *    的路径必须抹掉上一页的内容，否则会闪现别的页面。
     *    注：参数不用解构默认值，因为测试的统一方法切片在参数表里遇到第一个
     *    `{` 就会把方法体截断（tests/_reader-source.mjs）。 */
    _acquire_display_canvas(w, h, opts) {
        const wipe = !opts || opts.wipe !== false;
        if (!(w > 0) || !(h > 0)) return null;
        for (let i = 0; i < this._display_canvas_pool.length; i++) {
            const c = this._display_canvas_pool[i];
            if (c.width === w && c.height === h) {
                this._display_canvas_pool.splice(i, 1);
                this._display_canvas_pool_bytes -= c.width * c.height * 4;
                c.__pooled = false;
                // 混合管线归还的画布带着 doc-reader-hybrid-bg / 透明背景。
                // 池是旧路径与新管线共用的，取用时无条件复原成老画布身份，
                // 否则 querySelector('.doc-reader-pdf-canvas') 找不到它，
                // 旧路径会再插一块白底画布盖住真正的内容。
                c.className = 'doc-reader-pdf-canvas';
                c.style.background = '';
                if (wipe) this._wipe_display_canvas(c);
                return c;
            }
        }
        // 冷备：热池预算装不下的画布还没有被归还，同尺寸取用优先复用它
        //（4K 一页就超过热池预算，"淘汰即归零"会让每次离场都真丢一块整页画布）。
        for (let i = 0; i < (this._display_canvas_spill || []).length; i++) {
            const s = this._display_canvas_spill[i];
            if (s.width !== w || s.height !== h) continue;
            this._display_canvas_spill.splice(i, 1);
            s.__pooled = false;
            s.className = 'doc-reader-pdf-canvas';
            s.style.background = '';
            if (wipe) this._wipe_display_canvas(s);
            return s;
        }
        // 全局 20 画布口径：满额时先归还池/冷备/在册画布；仍满返回 null，
        // 调用方（预尺寸化/提交）按「暂不换画布」处理，下一轮可见性扫描重试。
        if (!this._dr_pdf_canvas_reserve_slot()) return null;
        const c = document.createElement('canvas');
        c.className = 'doc-reader-pdf-canvas';
        c.width = w;
        c.height = h;
        return c;
    },

    /**
     * 冷备：被热池预算挤出的画布不立即归还 backing store，先留作下一轮同尺寸
     * 取用的候选；超过字节/条数上限时才显式归还最旧的一块。
     *
     * 冷备不是第二份常驻缓存：字节上限由档位表下发（且受开发者实验开关控制），
     * 关闭时为 0 → 当场归还。它只负责「刚离场、马上又要用」的那一小段窗口，
     * 让显式归还不落在热路径上。
     */
    _spill_display_canvas(c) {
        if (!c || c.__pooled === true) return;
        if (!(c.width && c.height)) return;
        const cap = this._display_canvas_spill_max_bytes || 0;
        // 冷备关闭（开关关闭/极低配置）：它不是必需品，立即显式归还。
        if (!(cap > 0)) {
            c.width = 0;
            c.height = 0;
            return;
        }
        if (!this._display_canvas_spill) this._display_canvas_spill = [];
        const bytes = c.width * c.height * 4;
        // 单块就超上限：不留（4K 留一块；8K 一块都不留）。
        if (bytes > cap) {
            c.width = 0;
            c.height = 0;
            return;
        }
        let total = 0;
        for (const s of this._display_canvas_spill) total += s.width * s.height * 4;
        while (this._display_canvas_spill.length > 0 &&
               (total + bytes > cap ||
                this._display_canvas_spill.length >= DISPLAY_CANVAS_SPILL_MAX_COUNT)) {
            const old = this._display_canvas_spill.shift();
            total -= old.width * old.height * 4;
            old.width = 0;
            old.height = 0;
        }
        this._display_canvas_spill.push(c);
    },

    /** 归还显示画布（仅无有效内容时调用）。先摘出 DOM 再入池，避免同一节点
     *  挂在两个页面上；超字节/数量预算的画布按「最小者先出」裁剪。
     *
     *  为什么按面积而不是按入池先后：池的价值 = 省下的一次 backing-store 重分配，
     *  而重分配代价与像素数成正比。4K 视口下同一池里会同时出现 0.5x 占位
     *  （1904×2695 ≈ 20MB）与整页（3808×5389 ≈ 78MB）：FIFO 裁剪会把 78MB 那块
     *  丢掉、留下两块占位，于是下一次整页获取必然 miss（实测池命中 0/8）。
     *  按最小者先出后，整页画布始终留在池里，占位画布在需要时再分配。
     *
     *  字节预算**没有任何例外**：单块超过上限时就归还它（宁可关掉池），
     *  不保留「至少一块」。4K 单页 78MB > balanced 48MB 时热池为空，
     *  靠冷备（开发者开关打开时）承接；冷备也装不下就当场释放。
     *  1080p 下单块 ~20MB 远低于上限，裁剪结果与旧行为逐项一致。 */
    _release_display_canvas(c) {
        if (!c || c.__pooled) return;
        // 留档批次还持有这块画布（微任务里才做同步快照）：先寄存，批次结束后由
        // 它按正常预算归还。否则 4K 整页在这里就被置零，回读只能拿到空画布。
        if (c.__archive_pin > 0) {
            (this._archive_pinned || (this._archive_pinned = [])).push(c);
            return;
        }
        // 默认 300×150 / 空画布没有可复用 backing store，入池只会用零字节
        // 占满数量上限、把真正有用的全尺寸画布挤出去
        if (!(c.width > 0) || !(c.height > 0)) return;
        if (c.__vp_default_canvas) {
            // 名义上的「默认 300×150 画布」不入池（零复用价值，还会占满数量上限）。
            // 但它可能已被按真实位图尺寸使用过（尺寸被就地重赋），此时它的
            // backing store 是整页量级，必须显式归还：只丢引用就要等 GC，
            // 4K 一次快滑就能堆出十几块整页画布。
            if (c.width * c.height > 300 * 150) {
                c.width = 0;
                c.height = 0;
            }
            return;
        }
        if (c.parentNode) c.parentNode.removeChild(c);
        const bytes = c.width * c.height * 4;
        const max_bytes = this._display_canvas_pool_max_bytes || 0;
        const max_count = this._display_canvas_pool_max_count || 0;
        // 上限为 0 也是合法配置（「这个池关掉」）：把已有的也一并归还，
        // 不得因空池而越界读 undefined，也不得让旧画布留在已关闭的池里。
        if (!(max_bytes > 0) || !(max_count > 0)) {
            while (this._display_canvas_pool.length) {
                const old = this._display_canvas_pool.pop();
                this._display_canvas_pool_bytes -= old.width * old.height * 4;
                old.__pooled = false;
                this._spill_display_canvas(old);   // 冷备也关闭时当场归还
            }
            this._display_canvas_pool_bytes = 0;
            this._spill_display_canvas(c);
            return;
        }
        // 单块就超过上限：直接交给冷备（关闭时当场归还），不要 push 再让下面的
        // smallest() 循环把它和池里更小的画布一起清掉。4K 整页 78MiB > balanced
        // 48MiB，每块整页离场都会把两块 0.5x 占位（≈20MiB）赶尽，热池永远是空的。
        if (bytes > max_bytes) {
            this._spill_display_canvas(c);
            return;
        }
        const smallest = () => {
            let mi = 0;
            for (let i = 1; i < this._display_canvas_pool.length; i++) {
                if (this._display_canvas_pool[i].width * this._display_canvas_pool[i].height <
                    this._display_canvas_pool[mi].width * this._display_canvas_pool[mi].height) mi = i;
            }
            return mi;
        };
        if (this._display_canvas_pool.length >= max_count) {
            const mi = smallest();
            const min = this._display_canvas_pool[mi];
            if (min.width * min.height >= c.width * c.height) {
                // 新块更小：不留也罢。但必须显式归还它的 backing store：
                // 调用方已不再持有这块画布，只丢引用就要等 GC 才释放显存。
                c.width = 0;
                c.height = 0;
                return;
            }
            this._display_canvas_pool.splice(mi, 1);
            this._display_canvas_pool_bytes -= min.width * min.height * 4;
            min.__pooled = false;
            // 被数量上限挤出的画布进冷备（不在热路径上归还 backing store）。
            this._spill_display_canvas(min);
        }
        c.__pooled = true;
        this._display_canvas_pool.push(c);
        this._display_canvas_pool_bytes += bytes;
        // 无例外：超预算就淘汰（含刚入池的这块）。
        while (this._display_canvas_pool.length > 0 &&
               (this._display_canvas_pool_bytes > max_bytes ||
                this._display_canvas_pool.length > max_count)) {
            const mi = smallest();
            const victim = this._display_canvas_pool.splice(mi, 1)[0];
            this._display_canvas_pool_bytes -= victim.width * victim.height * 4;
            victim.__pooled = false;
            // 从池里淘汰 ≠ 立即释放：先进冷备，下一轮同尺寸取用可零重分配复用；
            // 冷备再被挤出时才显式归还 backing store。不这样做的话，4K 下每次
            // 离场都要等 GC 才归还整页显存，快滑几十页就能堆到上 GB。
            this._spill_display_canvas(victim);
        }
    },

    // ====== 已渲染页位图缓存（字节预算 LRU） ======
    // 目标：页面被虚拟化卸载（_release_pdf_page_render）时把渲染结果收进缓存，
    // 翻回时直接回贴——卸载不再意味着重新栅格化。ImageBitmap 常驻 GPU/共享内存，
    // 回贴只是一次 drawImage，远比重新解析+栅格化便宜；总字节有硬上限。

    /** 精确命中：参数（css_w、dpr）完全一致才返回。
     *  入口按文档代次（page_manager 对象身份）过滤：viewKeepAlive 的标签切换
     *  不经过 close()，缓存表是实例级、按 page_index 索引的，不校验代次就会把
     *  A 文档第 N 页的位图回贴到 B 文档第 N 页（守卫值一并写满，不再重渲染）。 */
    _bitmap_cache_get(page_index, css_w, dpr) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr !== dpr) return null;
        e.last_use = performance.now();
        return e;
    },

    /**
     * 宽松命中：只要求 css_w 一致（用于低清占位防白屏）。
     * @param {number} [min_dpr] - 最低可接受密度。留档路径必须传当前渲染 dpr：
     *   否则一条同宽的 0.5x 占位条目会让 1x 画布的留档被跳过，回访拿到糊图后
     *   need_sharp 必然再栅格化一次（同一页同一缩放两次不同质量的光栅化）。
     *   占位回贴路径不传，保持「任意密度都比空白好」的旧语义。
     */
    _bitmap_cache_peek(page_index, css_w, min_dpr = 0) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr < min_dpr) return null;
        e.last_use = performance.now();
        return e;
    },

    /**
     * 只读借用：给缩略图这类**次级消费方**用——它只把位图画进自己的小画布，
     * 不参与正文的渲染/回贴决策。
     *
     * 与 get/peek 的区别：
     *  - 不要求 css_w/dpr 匹配：缩略图框最大 240px，任何密度的整页位图都够用；
     *  - **不刷新 last_use**：侧边栏一次扫过十几页，若把它们的 LRU 顺序全部提前，
     *    真正要被回访的正文页反而被挤出去。缩略图是顺手复用，不该改变正文缓存的
     *    淘汰顺序。
     *
     * 尺寸无效（含已被 close 的位图，其 width/height 归零）一律视为未命中。
     * 调用方只许 drawImage，**绝不能 close**：位图归 _page_bitmap_cache 所有，
     * 随时可能被 LRU 驱逐并关闭，因此必须同步画完、不能跨 await 持有引用。
     */
    _bitmap_cache_borrow(page_index) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e || e.pm !== this.page_manager) return null;
        if (!e.bitmap || !(e.bitmap.width > 0) || !(e.bitmap.height > 0)) return null;
        return e;
    },

    _bitmap_cache_put(page_index, bitmap, css_w, dpr, width, height, is_placeholder = false, seen = false) {
        if (!bitmap || !(width > 0) || !(height > 0)) return;
        const bytes = width * height * 4;
        // 准入：单张位图就超过整个 L1 上限时，插进去只会让 _bitmap_cache_evict
        // 为了回到预算把全表（含可见页与刚插入的这条）清空。镜像 _bitmap_l2_put
        // 的准入判断：先按当前上限收敛旧条目（上限可能已收缩），再当场拒绝并
        // 显式归还位图（调用方已转移所有权），既有条目原样保留。
        if (bytes > (this._bitmap_cache_max_bytes || 0)) {
            this._bitmap_cache_evict();
            try { bitmap.close?.(); } catch (_) {}
            return;
        }
        const prev = this._page_bitmap_cache.get(page_index);
        // 0.5x 占位图不能顶替同页已有的全清位图：否则回翻那一页会拿到糊图。
        // 这里直接收掉位图（调用方以 committed=true 认定所有权已转移）。
        // 只与本文档的旧条目比较：别的文档的条目不是「同页已有的全清位图」。
        if (is_placeholder && prev && prev.pm === this.page_manager && !prev.placeholder) {
            try { bitmap.close?.(); } catch (_) {}
            return;
        }
        // 投机条目：从未上过屏，且不在活动页近邻（见 BITMAP_CACHE_NEAR_PAGES）。
        // 「可能有用」不等于「有用」：没有空余空间时它一定会挤掉
        // 「看过 / 紧邻」的条目，所以直接丢弃（调用方已转移所有权，这里 close）。
        const anchor = this.active_page_index >= 0 ? this.active_page_index : page_index;
        const near = Math.abs(page_index - anchor) <= BITMAP_CACHE_NEAR_PAGES;
        const speculative = seen !== true && !near;
        if (speculative) {
            const replacing = prev ? prev.bytes : 0;
            const would_overflow_bytes =
                this._bitmap_cache_bytes - replacing + bytes > this._bitmap_cache_max_bytes;
            const would_overflow_count =
                this._page_bitmap_cache.size - (prev ? 1 : 0) + 1 > this._bitmap_cache_max_entries;
            if (would_overflow_bytes || would_overflow_count) {
                try { bitmap.close?.(); } catch (_) {}
                return;
            }
        }
        // 同页旧条目作废（参数已变化，保留无意义）
        this._bitmap_cache_delete(page_index);
        this._page_bitmap_cache.set(page_index, {
            bitmap, css_w, dpr, bytes, last_use: performance.now(),
            pm: this.page_manager,
            // 占位/运动期低密度位图在 LRU 中优先被驱逐，别挤掉可用的全清图。
            // 阈值是 dpr < 1：停稳后的目标 DPR 恒 ≥ 1（dprMin 默认 1），亚 1x 的
            // 运动期副本永远精确命中不了，与 L2 的准入判据（_bitmap_l2_capture）一致。
            placeholder: is_placeholder || dpr < 1,
            // 「用户真的看到过」：L2 只收这类页（_bitmap_l2_capture 首部即拒
            // seen !== true）。从未上过屏的预渲染页被驱逐后会在接近时重新预渲染，
            // 压缩副本没有消费者；而看过的页正是回翻的目标。
            seen: seen === true,
            // 压力下最先丢：远窗预渲染的副本。
            speculative,
        });
        this._bitmap_cache_bytes += bytes;
        this._bitmap_cache_evict();
        // 瓦片像素面积预算独立于位图 LRU 是否超限：它管的是瓦片纹理，挂在
        // _bitmap_cache_evict 末尾时只有位图缓存超预算才会被顺带执行，而两轮
        // 淘汰又总先清到预算以下并 return —— 192MB 的瓦片预算等于永不运行。
        // 节流 1s：高频 put 不重复统计。
        const now = performance.now();
        if (now - (this._canvas_budget_last_at || 0) > 1000) {
            this._canvas_budget_last_at = now;
            this._enforce_canvas_budget();
            this._bitmap_l2_trim_under_pressure();
        }
        // 聚合纹理压力：90% 起清理过时缓存，清理后仍超上限才关缓存（内部节流）。
        this._check_texture_pressure?.();
    },

    _bitmap_cache_delete(page_index) {
        const e = this._page_bitmap_cache.get(page_index);
        if (!e) return;
        this._page_bitmap_cache.delete(page_index);
        this._bitmap_cache_bytes -= e.bytes;
        // 记账不得变负（与 _bitmap_l2_delete 同口径）：负数会让后续 put 低估占用。
        if (this._bitmap_cache_bytes < 0) this._bitmap_cache_bytes = 0;
        try { e.bitmap.close(); } catch (_) {}
    },

    /**
     * 收集瓦片层像素字节：**可显示**（可见页/活动页）与**可缓存**（其余页）分开。
     *
     * 为什么必须分开：可见页的瓦片就是屏幕上的批注本身，不是缓存副本；
     * 为像素预算把它擦掉，用户看到的是批注消失。其余页的瓦片是纯保留
     * （离开视口后本可重建），预算不足时必须先降 DPR、再整体销毁。
     * 也统计挂载窗口之外的页：它们更该被释放（窗口外本来就会被回收，
     * 只是回收队列可能还没跑到）。
     */
    _collect_tile_bytes() {
        const pages = this.page_manager?.pages_list || [];
        const center = this.active_page_index >= 0 ? this.active_page_index : 0;
        const keep = this._wrapper_keep_distance || 0;
        let live = 0;
        const retained = [];
        const visit = (i) => {
            const pd = pages[i];
            const tr = pd?.tile_renderer;
            if (!tr) return;
            const bytes = typeof tr.estimate_bytes === 'function' ? tr.estimate_bytes() : 0;
            if (pd.is_visible || i === this.active_page_index) {
                if (bytes > 0) live += bytes;
                return;
            }
            if (!(bytes > 0)) return;
            retained.push({ i, pd, bytes, in_window: Math.abs(i - center) <= keep });
        };
        // 遍历「有瓦片的页」索引，而不是全部页：长文档里 99% 的页没有
        // tile_renderer，逐页判空是热路径上的 O(N)（_enforce_canvas_budget 每次
        // 运行都要走一遍）。集合由 _init_page_tiles / _destroy_page_tiles 维护，
        // 窗口外的页在回收队列排空之前仍留在集合里（严格预算仍能释放它们）。
        // 集合尚未建立（局部测试 / 尚未初始化）时回退全表扫描。
        const index = this._pages_with_tiles instanceof Set ? this._pages_with_tiles : null;
        if (index) {
            for (const i of index) visit(i);
        } else {
            for (let i = 0; i < pages.length; i++) visit(i);
        }
        return { live, retained };
    },

    /** 释放一页的瓦片层。真实类里有 layout.js 的 _destroy_page_tiles（含集合维护）；
     *  局部测试只装了 cache.js 时按同一语义就地归还 backing store。 */
    _destroy_page_tiles_strict(page_index, page_data) {
        if (typeof this._destroy_page_tiles === 'function') {
            this._destroy_page_tiles(page_index);
            return;
        }
        const tr = page_data?.tile_renderer;
        for (const info of tr?.tileInfos || []) {
            if (!info.canvas) continue;
            info.canvas.width = 0;
            info.canvas.height = 0;
        }
        tr?.destroy?.();
        if (page_data) page_data.tile_renderer = null;
    },

    /**
     * 画布像素面积预算：可缓存的瓦片字节必须 ≤ max(0, 预算 − 可显示瓦片字节)。
     *
     * 与旧实现的区别（旧实现会在候选耗尽时放弃，于是预算只是建议）：
     *  - 统计全部页，不只挂载窗口：窗口外的瓦片是纯保留，最该先放掉；
     *  - 先降 DPR 到 1x（最轻的释放方式，按实际释放字节记账）；
     *  - 仍然超预算就整体销毁保留的瓦片（先窗口外、再最大者），直到装下；
     *    装不下就一块都不留（宁可关掉），而不是「反正已经超了」。
     * 可见页的瓦片不参与释放：那是显示内容，不是缓存。
     */
    _enforce_canvas_budget() {
        const pages = this.page_manager?.pages_list;
        if (!pages?.length) return { live: 0, retained: 0, cap: 0, released: 0, over: 0 };
        const budget = Number.isFinite(this._canvas_budget_bytes)
            ? this._canvas_budget_bytes
            : 192 * 1024 * 1024;
        const { live, retained } = this._collect_tile_bytes();
        const cap = Math.max(0, budget - live);
        let total = 0;
        for (const c of retained) total += c.bytes;
        const before = total;
        if (total > cap) {
            // 第一轮：降 DPR 到 1x。
            retained.sort((a, b) => a.bytes - b.bytes);
            for (const c of retained) {
                if (total <= cap) break;
                const tr = c.pd.tile_renderer;
                if (!tr) continue;
                const has_estimate = typeof tr.estimate_bytes === 'function';
                const b0 = has_estimate ? tr.estimate_bytes() : 0;
                let recreated = 0;
                // 整页瓦片降回 1x：只动不可见页，显式判空防止空网格抛错。
                // 懒分配的空块没有 backing store，_recreate_tile 对它只改 dpr 不分配，
                // 记进 recreated 会让循环误以为已经释放了东西。
                for (const info of tr.tileInfos || []) {
                    if (!info.canvas) continue;
                    if (info.dpr > 1) { tr._recreate_tile(info, 1, false); recreated++; }
                }
                if (!recreated) continue;   // 本来就全是 1x：没有释放任何东西，不得记账
                // 按**实际**释放的字节记账：无脑减 c.bytes 会在该页几乎没变时虚报释放，
                // 让循环提前以为达标、后面的可降页不再处理。
                const b1 = has_estimate ? tr.estimate_bytes() : 0;
                total -= Math.max(0, b0 - b1);
            }
            // 第二轮：整体销毁。先窗口外（最不可能被回访）、再最大者。
            if (total > cap) {
                retained.sort((a, b) => (Number(a.in_window) - Number(b.in_window)) || (b.bytes - a.bytes));
                for (const c of retained) {
                    if (total <= cap) break;
                    const tr = c.pd.tile_renderer;
                    if (!tr) continue;
                    const b = typeof tr.estimate_bytes === 'function' ? tr.estimate_bytes() : 0;
                    this._destroy_page_tiles_strict(c.i, c.pd);
                    total -= b;
                    if (total < 0) total = 0;
                }
            }
        }
        return { live, retained: total, cap, released: before - total, over: Math.max(0, total - cap) };
    },

    _bitmap_cache_evict() {
        const over_budget = () => this._bitmap_cache_bytes > this._bitmap_cache_max_bytes
            || this._page_bitmap_cache.size > this._bitmap_cache_max_entries;
        if (!over_budget()) return;
        const entries = [...this._page_bitmap_cache.entries()]
            // 先按「确定性」分档：投机副本（从未上屏、远离活动页）最先走，
            // 其次是占位/低密度位图，同档再按 LRU。
            .sort((a, b) =>
                (Number(b[1].speculative === true) - Number(a[1].speculative === true))
                || (Number(b[1].placeholder) - Number(a[1].placeholder))
                || (a[1].last_use - b[1].last_use));
        const evict_one = (idx, capture) => {
            const victim = this._page_bitmap_cache.get(idx);
            if (!victim) return;
            // 驱逐前先留一份无损压缩副本（同步 drawImage，异步编码；
            // _bitmap_cache_delete 随后 close 位图，所以必须在此之前）。
            // 归属校验：viewKeepAlive 切标签不经过 close()，L1 是实例级、按页索引的，
            // 表里可能还留着**上一份文档**的条目。它的位图绝不能按当前文档的代次
            // 编码进 L2 —— 回贴时 pm 校验会通过，把另一份文档的内容画到这一页。
            if (capture && victim.pm === this.page_manager) this._bitmap_l2_capture(idx, victim);
            this._bitmap_cache_delete(idx);
        };
        // 第一轮：不可见页（正常情况这一轮就够）。
        for (const [idx] of entries) {
            if (!over_budget()) return;
            const pd = this.page_manager?.pages_list?.[idx];
            if (pd?.is_visible || idx === this.active_page_index) continue;
            evict_one(idx, true);
        }
        // 第二轮（兜底）：可见页/活动页也驱逐。它们是缓存的**使用者**，不是所有者：
        // 显示画布就在 DOM 里，删掉缓存条目不改变屏幕内容（回访只是重新栅格化）。
        // 不删则超预算量 = 可见页数 × 单页字节（4K 下可见 4 页就超预算数百 MB），
        // 与「缓存永不超过上限」的硬规则冲突。单张位图就超过整个上限时，
        // 这一轮会把刚写入的那一条也删掉（宁可关掉，不留超预算条目）。
        // 不做 L2 留档：可见页的像素仍在显示画布上，离场时 _archive_page_bitmap
        // 会从画布留档；这里再同步回读一次整页只是白付一次 drawImage。
        for (const [idx] of entries) {
            if (!over_budget()) return;
            evict_one(idx, false);
        }
    },

    _bitmap_cache_clear() {
        // 旧视图的留档批次整体作废：pin 住的画布直接归还（close() 紧接着会清空池，
        // 等微任务再放回去就是关闭后的泄漏），微任务里的 epoch 比对让结果落不了地。
        this._archive_epoch = (this._archive_epoch || 0) + 1;
        for (const c of this._archive_pinned || []) { c.width = 0; c.height = 0; }
        this._archive_pinned = null;
        for (const idx of [...this._page_bitmap_cache.keys()]) {
            this._bitmap_cache_delete(idx);
        }
        // L2 与 L1 同生命周期：关文档、换档、旋转后旧位图（旧朝向/旧预算）
        // 一律作废。代号自增让在途的编码结果落地时被丢弃。
        this._bitmap_l2_clear();
    },

    // ====== 二级位图缓存（L2：无损压缩副本，独立字节预算） ======
    //
    // 为什么需要它：L1 的字节预算只装得下几页整页位图（1080p ≈20MB/页、
    // 4K ≈78MB/页），一次「去 10 页再回来 10 页」的翻页 burst 就把刚看过的
    // 页全部挤出 L1，回翻只能重新解析 + 栅格化（flip-perf-probe：47 次
    // 栅格化里 22 次是同一页同一参数的重复）。把被驱逐页的像素**无损**编码
    // 成 PNG 存进 L2，回访时解码回贴：解码是几十毫秒量级，重新栅格化是
    // 数百毫秒到一秒量级，且不必再占渲染线程槽位与提交节流。
    //
    // 为什么是 PNG 而不是 WebP/JPEG：PNG 按定义无损；canvas 的 WebP 编码器
    // 在 quality=1 时是否无损依赖实现（本仓库的 Node 环境无法实测确认），
    // 而本方案的红线是「任何有损编码直接判失败」，所以只用可证明无损的格式。
    // 画布往返本身也是精确的：进 L2 的位图全部来自不透明画布（渲染线程与
    // 主线程临时画布都先铺白底，显示画布是 alpha:false 上下文），不透明像素的
    // premultiply/unpremultiply 是恒等变换，PNG 的 RGBA 往返逐字节相等。
    // tests/bitmap-l2-cache.mjs 用真实 PNG（filter 0 + zlib）对固定页位图做
    // encode→decode 的像素哈希比对，并证明换成有损编码会当场变红。

    _bitmap_l2_clear() {
        this._bitmap_l2_epoch++;
        this._bitmap_l2_pending.clear();
        this._page_bitmap_l2.clear();
        this._bitmap_l2_bytes = 0;
        // 在途编码/解码的计数、字节与令牌**不在这里归零**：clear 作废的是
        // 「结果」（epoch / 令牌比对让迟到的 blob 与位图都落不了地），而不是
        // 已经分配在内存里的编码画布 / 解码位图。归零等于把并发闸门一并拆掉：
        // 下一份整页编码会在上一块画布仍存活时启动（4K 两份 ≈156MiB）。
        // 旧编码/解码的 finally 仍会执行，并凭令牌比对清理自己的记账。
    },

    _bitmap_l2_delete(page_index) {
        const e = this._page_bitmap_l2.get(page_index);
        if (!e) return;
        this._page_bitmap_l2.delete(page_index);
        this._bitmap_l2_bytes -= e.bytes;
        if (this._bitmap_l2_bytes < 0) this._bitmap_l2_bytes = 0;
    },

    /**
     * L1 驱逐前调用：把该页像素无损编码进 L2（同步 drawImage，异步编码）。
     *
     * 只在「可回访」时做：页已不在挂载窗口内，解出来也永远不会再被看到，
     * 编码纯属浪费（与 _archive_page_bitmap 的 reach 判据同一理由）。
     * 与留档同口径：连续滑动、翻页动画期间都不做。
     */
    _bitmap_l2_capture(page_index, entry) {
        if (!(this._bitmap_l2_max_bytes > 0)) return;
        // GPU 掉线恢复期不编码：L1 位图的后备存储可能已分离（GPU 进程重启），
        // 同步 drawImage 回读只会产出黑图或抛错；L2 里已有的 CPU 侧副本不受影响。
        if (this._dr_gpu_lost === true) return;
        // 连续滑动/缩放期间不编码（与留档同口径）：PNG 编码是主线程 CPU，
        // 运动帧优先给渲染。仅同页平移不暂停；跨页滑动才暂停。翻页动画虽然
        // 主线程空闲，但编码的同步 drawImage + PNG 压缩会与动画抢同一帧预算。
        if (this._dr_cache_paused?.() === true || this._dr_flip_anim_timer !== null) return;
        if (!entry || entry.placeholder) return;   // 0.5x 占位不值得进 L2（回贴也只是糊图）
        // 只收用户真正看过的页：从未上屏的预渲染页被驱逐后会在接近时重新预渲染，
        // 压缩副本没有消费者；而看过的页正是回翻的目标（也是淘汰时优先保住的）。
        if (entry.seen !== true) return;
        // 亚 1x 的运动位图同样不进：L2 的消费者是「停稳后回访」，而停稳后的目标
        // DPR 恒 ≥ 1（dprMin 默认 1），0.75x 的副本按参数根本匹配不上。4K 下
        // 0.75x 整页仍有 44MiB，编码一次就是一块半个 L2 预算的瞬时画布。
        if (!(entry.dpr >= 1)) return;
        const bmp = entry.bitmap;
        if (!bmp || !(bmp.width > 0) || !(bmp.height > 0)) return;
        // 源位图本身超过编码上限：跳过（编码还要再分配一块同尺寸画布，见常量注释）。
        // 上限还必须与 L2 自己的字节预算取小：4K 视口整页 78.3MiB 小于固定的
        // 96MiB，却远大于 balanced 的 48MiB 预算——编码它等于为一份永远装不进
        // L2 的副本付「整页编码画布 + 同步 drawImage + 全页 PNG 压缩」。
        // 预算为 0（L2 关闭）时没有可比较的预算，只按固定上限；关闭本身由上一行负责。
        // 放在 OffscreenCanvas 创建之前：被跳过的页连编码画布都不该分配。
        let sourceCap = this._bitmap_l2_max_bytes > 0
            ? Math.min(BITMAP_L2_MAX_SOURCE_BYTES, this._bitmap_l2_max_bytes)
            : BITMAP_L2_MAX_SOURCE_BYTES;
        // 低内存设备（RAM≤8GB）再夹编码画布（2026-12-27 GPU 退出根因修复）：单块 4K
        // ~78MB 是 GPU 共享内存盲区的最大单项。事故缩放（0.61）下整页仅 ~3MB，本夹不
        // 影响正常回访加速，只挡超大高 DPR 编码。设备信息缺失（Node 测试/未探测）不夹，
        // 零回归。
        if (sourceCap > 16 * 1024 * 1024) {
            try {
                const ramMB = (typeof window !== 'undefined') ? (Number(window.__gpuTotalRamMB) || 0) : 0;
                if (ramMB > 0 && ramMB <= 8 * 1024) sourceCap = 16 * 1024 * 1024;
            } catch (_) { /* 按不可用处理，不夹 */ }
        }
        if (bmp.width * bmp.height * 4 > sourceCap) return;
        if (typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap !== 'function') return;
        // 编码在途恒为 1：每份是一块整页 OffscreenCanvas（1080p ≈20MB、4K ≈78MB），
        // 无上限的话一次快滑的驱逐风暴会把十几块同时压在内存里。
        if (this._bitmap_l2_encoding >= 1) return;
        if (typeof this._in_mount_window === 'function' && !this._in_mount_window(page_index)) return;
        // 同参数的副本已在 L2：不重复编码（离场与驱逐两个入口都可能到达这里）。
        {
            const have = this._page_bitmap_l2.get(page_index);
            if (have && have.pm === this.page_manager
                && have.css_w === entry.css_w && have.dpr === entry.dpr) return;
        }
        // 同页已有编码在途：再编一份只会重复占一块整页画布，结果还会互相覆盖令牌。
        if (this._bitmap_l2_pending.has(page_index)) return;
        // 内存压力下不新增 L2（低内存机不得因本缓存更差）；已有条目由
        // _bitmap_l2_trim_under_pressure 在预算检查的同一节流点回收。
        if (this._bitmap_l2_memory_pressured()) return;
        // 纹理压力级别 ≥1 时不新增 L2（2026-12-27 GPU 退出根因修复）：编码画布
        // （整页 OffscreenCanvas）是 GPU 共享内存盲区，JS 堆压力（上一行）看不见它。
        // 纹理守卫已升级时不得反手新增盲区——L2 纯为回访加速，跳过零正确性风险。
        if ((this._texture_pressure_level || 0) >= 1) return;
        // 准入控制：L2 已满且本页没有旧副本时，编出来也会立刻被 evict 掉，
        // 白白付出编码画布 + 压缩成本。有旧副本则允许（put 会替换它）。
        if (this._bitmap_l2_bytes >= this._bitmap_l2_max_bytes
            && !this._page_bitmap_l2.has(page_index)) return;

        const w = bmp.width, h = bmp.height;
        // 全局 20 画布口径：编码画布也要占一个主线程名额。满额时跳过 L2
        // （它只是回访加速层，跳过后行为与没有 L2 完全一致）。
        if (!this._dr_pdf_canvas_reserve_slot()) return;
        let canvas;
        try {
            canvas = new OffscreenCanvas(w, h);
            const ctx = canvas.getContext('2d');
            if (!ctx) return;
            // 1:1 原尺寸、无变换、无背景填充：任何缩放/留白都会让「无损」不成立。
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(bmp, 0, 0);
        } catch (_) {
            return;   // 编码器不可用：按无 L2 处理
        }

        const token = {};
        const pm = this.page_manager;
        this._bitmap_l2_pending.set(page_index, token);
        this._bitmap_l2_encoding++;
        // 在途编码画布也是常驻字节：它不在这份 L2 的 blob 账本里，
        // 但 4K 一块就是 78MiB。单独记账、并发恒 1（见 _bitmap_l2_encode_bytes）。
        this._bitmap_l2_encode_bytes = w * h * 4;
        this._bitmap_l2_encode_token = token;
        try {
            canvas.convertToBlob({ type: 'image/png' }).then((blob) => {
                // 令牌是唯一的代次权威：_bitmap_l2_clear() 会清空 pending，
                // 同页新编码会覆盖令牌，迟到的旧结果两条都过不去。
                if (this.page_manager !== pm) return;
                if (this._bitmap_l2_pending.get(page_index) !== token) return;
                this._bitmap_l2_pending.delete(page_index);
                if (!blob || !(blob.size > 0)) return;
                this._bitmap_l2_put(page_index, blob, entry.css_w, entry.dpr, w, h, pm,
                    entry.seen === true);
            }).catch(() => {
                if (this._bitmap_l2_pending.get(page_index) === token) {
                    this._bitmap_l2_pending.delete(page_index);
                }
            }).finally(() => {
                // clamp 到 0：_bitmap_l2_clear() 会把计数归零，旧编码的 finally
                // 之后仍会执行；直接自减会变负，下一份编码就绕过上限。
                this._bitmap_l2_encoding = Math.max(0, this._bitmap_l2_encoding - 1);
                // 令牌比对：清空后已开始的新编码持有新令牌，旧 finally 不得把它记账清零。
                if (this._bitmap_l2_encode_token === token) {
                    this._bitmap_l2_encode_token = null;
                    this._bitmap_l2_encode_bytes = 0;
                }
            });
        } catch (_) {
            this._bitmap_l2_pending.delete(page_index);
            this._bitmap_l2_encoding = Math.max(0, this._bitmap_l2_encoding - 1);
            if (this._bitmap_l2_encode_token === token) {
                this._bitmap_l2_encode_token = null;
                this._bitmap_l2_encode_bytes = 0;
            }
        }
    },

    _bitmap_l2_put(page_index, blob, css_w, dpr, width, height, pm, seen = true) {
        // 上限可能已收缩（切档/关开关/测试直接调参）：先按当前上限收敛旧条目，
        // 再做准入判断。否则「上限归零」后旧条目会一直留到下一次成功存入为止。
        this._bitmap_l2_evict();
        const bytes = blob.size || 0;
        if (!(bytes > 0)) return;
        // 单条就超预算：存进去只会在下一次 evict 被立刻删掉，白占一次编码。
        if (bytes > this._bitmap_l2_max_bytes) return;
        this._bitmap_l2_delete(page_index);
        this._page_bitmap_l2.set(page_index, {
            blob, css_w, dpr, width, height, bytes,
            last_use: performance.now(), pm,
            // 低优先级（从未上过屏）：只是「刚好要变成可见页」的兜底。
            seen: seen === true,
        });
        this._bitmap_l2_bytes += bytes;
        this._bitmap_l2_evict();
    },

    _bitmap_l2_evict() {
        if (this._bitmap_l2_bytes <= this._bitmap_l2_max_bytes) return;
        // 两档优先级（从未上过屏的副本先淘汰，它们只是兜底），同档内 LRU。
        // 只按 LRU 的话，一串预渲染会把真正会被回翻的页挤出去（实测 L2 命中
        // 从 30 掉到 9）。旧实现每删一个受害者就重新全表扫描一次，一次驱逐
        // 风暴是 O(N²)；这里只收集、排序一次，再按顺序删到预算以内。
        const victims = [...this._page_bitmap_l2.entries()].sort((a, b) => {
            const seen_a = a[1].seen !== false;
            const seen_b = b[1].seen !== false;
            if (seen_a !== seen_b) return seen_a ? 1 : -1;
            return a[1].last_use - b[1].last_use;
        });
        for (const [idx] of victims) {
            if (this._bitmap_l2_bytes <= this._bitmap_l2_max_bytes) break;
            this._bitmap_l2_delete(idx);
        }
    },

    /** 精确命中：与 L1 同口径（参数完全一致、同一份文档）。刷新 LRU 顺序。 */
    _bitmap_l2_lookup(page_index, css_w, dpr) {
        const e = this._bitmap_l2_peek(page_index, css_w, dpr);
        if (!e) return null;
        e.last_use = performance.now();
        return e;
    },

    /** 只读命中：参数一致且同一份文档才返回，**不刷新 LRU**。
     *  用于「L2 已有副本，还要不要留档进 L1」这类决策：跳过不能把条目永远保温。 */
    _bitmap_l2_peek(page_index, css_w, dpr) {
        const e = this._page_bitmap_l2.get(page_index);
        if (!e) return null;
        if (e.pm !== this.page_manager) return null;
        if (e.css_w !== css_w || e.dpr !== dpr) return null;
        return e;
    },

    /** 内存压力信号（与页面栅格化降级同源）：压力下 L2 整个让出。 */
    _bitmap_l2_memory_pressured() {
        try {
            return window.ResolutionController?.is_memory_pressured?.() === true;
        } catch (_) {
            return false;
        }
    },

    /** 节流点调用：内存压力下清空 L2、冷备与 L1 的投机条目（先还内存）。 */
    _bitmap_l2_trim_under_pressure() {
        if (!this._bitmap_l2_memory_pressured()) return;
        if (this._page_bitmap_l2.size) this._bitmap_l2_clear();
        // 冷备也是「还没显式归还」的画布：压力下整体归还 backing store。
        if (this._display_canvas_spill?.length) {
            for (const c of this._display_canvas_spill) {
                c.width = 0;
                c.height = 0;
            }
            this._display_canvas_spill = [];
        }
        // L1 的投机条目同样先放掉：压力下只留「看过 / 紧邻活动页」的副本。
        // 它们本来就是最不可能被用到的那批，占着字节只会逼 LRU 去动有用的条目。
        if (this._page_bitmap_cache?.size) {
            for (const [idx, e] of [...this._page_bitmap_cache]) {
                if (e.speculative === true) this._bitmap_cache_delete(idx);
            }
        }
        // 热池 / 临时画布池也是「为了下次复用」的投机保留：压力下整体归还。
        // 这两块画布都已脱离 DOM，释放它们不会影响任何正在显示的内容。
        while (this._display_canvas_pool?.length) {
            const c = this._display_canvas_pool.pop();
            this._display_canvas_pool_bytes -= c.width * c.height * 4;
            c.__pooled = false;
            c.width = 0;
            c.height = 0;
        }
        this._display_canvas_pool_bytes = 0;
        while (this._canvas_pool?.length) {
            const c = this._canvas_pool.pop();
            c.width = 0;
            c.height = 0;
        }
    },

    /**
     * L2 回访：解码压缩副本，并按**与原渲染相同的参数**提交。
     *
     * 解码是异步的，期间页面可能已隐藏、文档已换、或被更新的渲染取代，
     * 所以结果必须过三道代号校验再上屏：
     *  - epoch：关文档/换档/旋转会自增，旧文档的 blob 不得回贴到新文档；
     *  - page_manager 与 page_data 身份：viewKeepAlive 的标签切换不经过 close()；
     *  - my_seq：渲染代次，解码期间有更新的渲染启动时旧结果必须丢弃。
     *
     * @returns {Promise<boolean>} true = 已提交（本次渲染到此结束）；
     *   false = 未命中/竞态失败/不可见，调用方继续正常栅格化。
     */
    async _bitmap_l2_restore(page_index, page_data, css_w, target_dpr, my_seq, is_prerender, entry = null) {
        if (!entry) entry = this._bitmap_l2_lookup(page_index, css_w, target_dpr);
        if (!entry) return false;
        // 同页只解一份：解码期间同一页的第二次调用直接走正常栅格化，
        // 不重复占用解码/内存（其结果也会被 seq 守卫丢弃）。
        const key = css_w + '|' + target_dpr;
        const cur = this._bitmap_l2_decoding.get(page_index);
        if (cur && cur.key === key) return false;
        // 便宜守卫先于解码：解码出一整页位图（4K ≈78MiB）才发现页面已离场/换代，
        // 这份位图就白申请了一次峰值内存。解码后仍会再查一遍（期间世界会变）。
        if (!page_data || !page_data.pdf_canvas || page_data.pdf_render_seq !== my_seq ||
            (!page_data.is_visible && !is_prerender)) return false;
        // 解码在途字节上限：解码出的是一整页位图（4K ≈78MiB），多页同时解码就是
        // 数份整页位图常驻。单份允许超过 L2 预算（预算装不下一页时否则 4K 下 L2
        // 完全失效），但只在**没有其它解码在途**时：两份整页同时常驻就是两倍预算。
        const decodedBytes = Math.max(0, (entry.width | 0) * (entry.height | 0) * 4);
        if (decodedBytes > 0) {
            let decodingBytes = 0;
            for (const b of this._bitmap_l2_decoding_bytes.values()) decodingBytes += b;
            if (decodingBytes > 0 &&
                decodingBytes + decodedBytes > (this._bitmap_l2_max_bytes || 0)) return false;
        }

        const epoch = this._bitmap_l2_epoch;
        const pm = this.page_manager;
        // 令牌（而不是 key 字符串）是本次解码的身份：_bitmap_l2_clear() 之后同页
        // 同参数的新解码会拿到新令牌，旧 finally 不得删除/清零新解码的记账。
        const token = { key, bytes: decodedBytes };
        this._bitmap_l2_decoding.set(page_index, token);
        this._bitmap_l2_decoding_bytes.set(page_index, decodedBytes);
        // 报告用的在途上限：单份解码允许超过压缩预算（预算算的是压缩字节，
        // 解出来是整页像素），准入时记下本次允许的峰值，见 memory_structure_report。
        this._bitmap_l2_decode_cap_bytes = Math.max(this._bitmap_l2_max_bytes || 0, decodedBytes);
        let bm = null;
        try {
            bm = await createImageBitmap(entry.blob);
            if (epoch !== this._bitmap_l2_epoch || this.page_manager !== pm) return false;
            if (this.page_manager.pages_list?.[page_index] !== page_data) return false;
            if (page_data.pdf_render_seq !== my_seq) return false;
            if (!page_data.pdf_canvas) return false;
            if (!page_data.is_visible && !is_prerender) return false;
            // 尺寸与条目记录不符 = 位图不是按该参数渲染的，宁可重渲也不回贴错的。
            if (!bm || bm.width !== entry.width || bm.height !== entry.height) return false;
            const committed = this._pdf_commit_render_result(
                page_index, page_data, bm, bm.width, bm.height,
                entry.css_w, entry.dpr, my_seq, is_prerender, false, false);
            if (!committed) return false;
            // 已上屏。条目**刻意保留**：画布内容与它相同，留着让下一次回访仍然
            // 命中（删掉的话下一次回访要等重新留档/编码），而它的字节上限本来
            // 就是为常驻设计的。LRU 已在 lookup 时刷新。
            return true;
        } catch (_) {
            return false;
        } finally {
            if (this._bitmap_l2_decoding.get(page_index) === token) {
                this._bitmap_l2_decoding.delete(page_index);
                this._bitmap_l2_decoding_bytes.delete(page_index);
                this._bitmap_l2_decode_cap_bytes = 0;
            }
            // cacheable=false：提交路径从不接管位图所有权，用完即还。
            if (bm) { try { bm.close?.(); } catch (_) {} }
        }
    },

    /**
     * 卸载/隐藏前把已渲染内容收进位图缓存，回翻走缓存快速路径。
     * 必须在释放显示画布**之前**调用：_on_page_hidden 会先把 pdf_canvas 还池并
     * 置 null，等 _virtualize_page → _release_pdf_page_render 再看时画布早已不在，
     * 那段留档对真正看过的页（含主线程渲染的页）形同虚设。
     */
    _archive_page_bitmap(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        // GPU 掉线恢复期不留档：createImageBitmap 是同步 GPU 回读，掉线后
        // 画布内容已全黑/上下文已丢失，回读只会把黑图存进 L1。
        if (this._dr_gpu_lost === true) return;
        // 零拷贝显示生效时内容在位图画布上，2D 画布已被让出（width=0）。
        const canvas = page_data?._dr_bmp_active ? page_data._dr_bmp_canvas : page_data?.pdf_canvas;
        if (!canvas || !(canvas.width > 0) || !(canvas.height > 0)) return;
        if (!(page_data.pdf_render_css_width > 0) || !(page_data.pdf_render_dpr > 0)) return;
        // 只在缓存里已有**不低于**当前密度的条目时跳过：同宽的 0.5x 占位条目
        // 不该挡住 1x 画布的留档（见 _bitmap_cache_peek 的 min_dpr）。
        if (this._bitmap_cache_peek(page_index, page_data.pdf_render_css_width, page_data.pdf_render_dpr)) return;
        // 连续滑动期 createImageBitmap 是 GPU→CPU 同步回读：只有滑到其它页时
        // 才暂停，同页内平移不暂停（节省的帧预算本该给跨页渲染，而非每次平移
        // 都无条件停掉缓存）。跨页标记在 hidden 差集之前置位，这里能覆盖同帧。
        // 但离散翻页不在此列：翻页动画（_dr_flip_anim_timer 非空）期间主线程是空闲的，
        // 而翻回上一页是常见操作 —— 跳过留档会让它必然重新栅格化（白一下再重渲）。
        // 用 _dr_cache_paused 而不是 _pdf_motion_dpr_active：后者还包含翻页后的
        // 降密度保持窗口，那不是「正在连续滑动」。
        if (this._dr_cache_paused?.() === true && this._dr_flip_anim_timer === null) return;
        const css_w = page_data.pdf_render_css_width;
        const dpr = page_data.pdf_render_dpr;
        const w = canvas.width, h = canvas.height;
        // L2 已有同参数的压缩副本时是否还要留档？留档的唯一价值是重建 L1：
        //   · L1 还有空间 → 照常留档，让这页重新热进 LRU（否则 L2 命中会一直跳过
        //     回读，L1 永远空着，下次回访仍要付一次解码）；
        //   · L1 装不下 → 跳过（同步回读是大开销，编进 L1 也会被下一次 put 驱逐）。
        // 用非刷新的 peek：跳过不能把 L2 条目的 last_use 一直续命（否则它永不淘汰）。
        // 预算为 0（L2 关闭 / 未装配 L2 的局部测试）时没有可跳过的副本，短路不查。
        if (this._bitmap_l2_max_bytes > 0 &&
            this._bitmap_l2_peek(page_index, css_w, dpr) &&
            this._bitmap_cache_bytes + w * h * 4 > this._bitmap_cache_max_bytes) return;
        // 缓存装不下的页不留档：位图缓存最多保留 reach 页，比 active 更远的页即使
        // 此刻留档，下一次 put 也会把它驱逐；而 GPU→CPU 回读（createImageBitmap）
        // 是同步的大开销，为一张注定被扔掉、回访时照常重栅格化的位图付它不值。
        // reach 用当前页字节保守估算（与 _bitmap_cache_put 的记账同口径）。
        // active_page_index 为 -1（无活动页）时以本页为锚点：?? 只在 null/undefined
        // 时兜底，-1 会被当成真实锚点，让每一页都距锚点很远而被判「装不下」。
        {
            const anchor = this.active_page_index >= 0 ? this.active_page_index : page_index;
            const reach = Math.min(this._bitmap_cache_max_entries || 1,
                Math.floor((this._bitmap_cache_max_bytes || 0) / Math.max(1, w * h * 4)));
            // reach = 0：单页位图就超过整个缓存预算，留档后必然被下一次 put 驱逐
            // （极低配置 / 8K 整页）。同步 GPU 回读不白付。
            if (reach < 1) return;
            if (Math.abs(page_index - anchor) > reach) return;
        }
        // 快照是异步的：回调里必须复查「还是同一份文档、同一页、同一代内容」。
        // 旧实现比较 pdf_render_css_width/dpr：但 _on_page_hidden 在发起快照后
        // 同步就把守卫清零了，于是每一次离场留档都被判成「页面已变」丢弃
        // （翻回上一页必然重新栅格化）；唯一能通过的反而是「回调前又重渲染到
        // 同一参数」的竞态，那会用旧快照覆盖新位图。以 seq（每次渲染/回贴自增）
        // 为代次：离场本身不换代，重渲染才换代。
        const seq = page_data.pdf_render_seq;
        const pm = this.page_manager;

        // 一次在途回读占住的容量（条数 + 字节）。回读的 put 是异步落地的，
        // 批次在同一任务里看不到它；不记账的话同步回读与批次会各按「整份剩余
        // 容量」再回读一轮，合计超过容量。结算恰好一次。
        const reserve = (it) => {
            const bytes = it.w * it.h * 4;
            this._archive_reserved_count = (this._archive_reserved_count || 0) + 1;
            this._archive_reserved_bytes = (this._archive_reserved_bytes || 0) + bytes;
            let done = false;
            return () => {
                if (done) return;
                done = true;
                this._archive_reserved_count = Math.max(0, (this._archive_reserved_count || 0) - 1);
                this._archive_reserved_bytes = Math.max(0, (this._archive_reserved_bytes || 0) - bytes);
            };
        };
        // 快照落地后的统一收尾：守卫全部通过才写进 L1。bm 的所有权在这里终结
        // （要么进缓存，要么当场 close）。
        const commit = (it, bm) => {
            const pd_after = this.page_manager === it.pm ? it.pm?.pages_list?.[it.page_index] : null;
            if (!pd_after || pd_after !== it.page_data || pd_after.pdf_render_seq !== it.seq) {
                try { bm.close?.(); } catch (_) {}
                return;
            }
            // 回读期间页重新可见：它的内容就在显示画布上，提交路径
            // 从不给可见页写缓存。插进去只会白占一份整页字节、还会
            // 顶掉离场时真正会被回访的条目。
            if (pd_after.is_visible) {
                try { bm.close?.(); } catch (_) {}
                return;
            }
            // 亚 1x（运动期降密度）由 _bitmap_cache_put 统一标成占位：
            // 停稳后的目标 DPR 恒 ≥ 1，它永远精确命中不了，只能当低清兜底。
            this._bitmap_cache_put(it.page_index, bm, it.css_w, it.dpr, it.w, it.h, it.dpr <= 0.5, true);
        };
        // 同步取快照并回填。it 携带回调要复查的全部身份字段；settle 释放容量记账。
        const read_back = (it, settle) => {
            try {
                createImageBitmap(it.canvas).then(bm => {
                    settle();
                    commit(it, bm);
                }).catch(() => settle());
            } catch (_) { settle(); }
        };

        const item = {
            page_index, page_data, canvas, css_w, dpr, w, h, seq, pm,
            epoch: this._archive_epoch || 0,
        };
        const anchor = this.active_page_index >= 0 ? this.active_page_index : page_index;
        // 距离 0 的页一定是整批里最近的（不存在更近的页）：立即回读，保持
        // 「单页留档当场完成」的旧可观察行为，不把它拖进批次。其余页必须等
        // 本轮任务结束才能排序，见下面的批次。
        const free_count_now = Math.max(0, (this._bitmap_cache_max_entries || 0)
            - (this._page_bitmap_cache?.size || 0) - (this._archive_reserved_count || 0));
        const free_bytes_now = Math.max(0, (this._bitmap_cache_max_bytes || 0)
            - (this._bitmap_cache_bytes || 0) - (this._archive_reserved_bytes || 0));
        if (page_index === anchor && free_count_now > 0 && w * h * 4 <= free_bytes_now) {
            read_back(item, reserve(item));
            return;
        }
        // 同一轮任务内的其余留档请求合并成一批再回读：一次隐藏 9 页会连续调用
        // 本方法，逐页立刻 createImageBitmap 会生成 9 张整页位图（1080p 20MB、
        // 4K 78MB），而 L1 只装得下 reach 张，其余注定被下一次 put 驱逐 ——
        // 同步 GPU 回读全白付。
        // 入队时给画布打 pin：调用方紧接着就会 _release_display_canvas
        //（_on_page_hidden），不 pin 的话 4K 整页当场被置零，微任务里拿到空画布。
        if (!this._archive_queue) this._archive_queue = new Map();
        if (!this._archive_queue.has(page_index)) {
            canvas.__archive_pin = (canvas.__archive_pin || 0) + 1;
            this._archive_queue.set(page_index, item);
        }
        if (this._archive_flush_scheduled) return;
        this._archive_flush_scheduled = true;
        queueMicrotask(() => {
            this._archive_flush_scheduled = false;
            const batch = this._archive_queue;
            this._archive_queue = null;
            if (!batch || batch.size === 0) return;
            const items = [...batch.values()];
            // 批次攒了一轮，期间可能关文档/旋转/换档（_bitmap_cache_clear）：
            // 旧视图的位图不得回读，更不得写进已经清空的缓存。
            const epoch = this._archive_epoch || 0;
            // 离活动页最近优先：容量只够 reach 张时，留下的必须是马上会被翻到的页。
            const batch_anchor = this.active_page_index >= 0
                ? this.active_page_index : items[0].page_index;
            items.sort((a, b) =>
                Math.abs(a.page_index - batch_anchor) - Math.abs(b.page_index - batch_anchor));
            // 整批的判据是「L1 装得下多少页」，而不是「此刻还剩多少空位」：
            // 缓存已满时按剩余空位准入会直接放弃整批留档，而 put 本来就会按
            // LRU 驱逐旧条目（快滑回访正是靠这一批命中，实测按剩余空位会让
            // raster_repeat 从 20 涨到 30）。容量 = 上限本身，减去已经在途的
            // 回读（它们的 put 还没落地，必须预留），所以每个批次最多回读
            // 「L1 能装下的页数」，不会无界回读。
            let free_bytes = Math.max(0, (this._bitmap_cache_max_bytes || 0)
                - (this._archive_reserved_bytes || 0));
            let free_count = Math.max(0, (this._bitmap_cache_max_entries || 0)
                - (this._archive_reserved_count || 0));
            const chosen = [];
            for (const it of items) {
                if (it.epoch !== epoch) continue;
                // 批次攒了一轮：页/文档/内容可能已换代，与回调里的守卫同口径，
                // 过期条目连回读都不做。
                const pd_now = this.page_manager === it.pm ? it.pm?.pages_list?.[it.page_index] : null;
                if (!pd_now || pd_now !== it.page_data || pd_now.pdf_render_seq !== it.seq) continue;
                const replacing = this._page_bitmap_cache?.get(it.page_index);
                const extra_bytes = it.w * it.h * 4 - (replacing?.bytes || 0);
                const extra_count = replacing ? 0 : 1;
                if (extra_count > free_count || extra_bytes > free_bytes) continue;
                free_count -= extra_count;
                free_bytes -= Math.max(0, extra_bytes);
                chosen.push(it);
            }
            // 回读按最近优先发起，但**写进 L1 的顺序反过来**（最远先写、最近最后写）：
            // L1 按 LRU 淘汰，最后写的最近页正是最可能被回访的那张，让它成为 MRU。
            // 位图要等这批回读全部落地才能按反序提交；任何一份失败都不阻塞其余份。
            const waits = chosen.map((it) => {
                const settle = reserve(it);
                try {
                    return createImageBitmap(it.canvas).then((bm) => ({ it, bm, settle }),
                        () => { settle(); return null; });
                } catch (_) { settle(); return null; }
            });
            Promise.all(waits).then((res) => {
                for (let k = res.length - 1; k >= 0; k--) {
                    const hit = res[k];
                    if (!hit) continue;
                    const { it, bm, settle } = hit;
                    settle();
                    commit(it, bm);
                }
            });
            // 解除 pin；期间被 _release_display_canvas 寄存的画布现在才按正常预算归还。
            for (const it of items) {
                if (it.canvas.__archive_pin > 0) it.canvas.__archive_pin--;
            }
            const pinned = this._archive_pinned;
            this._archive_pinned = null;
            if (pinned) for (const c of pinned) this._release_display_canvas(c);
        });
    },

    _release_pdf_page_render(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;
        // 延迟释放定时器必须撤销：否则它会在画布已归还之后再触发一次。
        if (page_data._canvas_release_timer) {
            clearTimeout(page_data._canvas_release_timer);
            page_data._canvas_release_timer = null;
        }

        // 实验性分层管线：卸载页时统一释放（旧栅格逻辑不感知其内部状态）
        this._hybrid?.release(page_data);

        if (page_data.pdf_render_task) {
            const cancelled_task_promise = page_data.pdf_render_task_promise;
            page_data.pdf_render_task.cancel?.();
            page_data.pdf_render_task = null;
            page_data.pdf_render_task_promise = null;
            // 兜底吞掉被取消任务 promise 的预期 reject（见 _render_pdf_page_direct 同类处理）。
            // task promise 与外层渲染 promise 都要兜：前者被 cancel 直接 reject，
            // 后者是调用方 await 的对象；任一处缺失都会留下 Uncaught (in promise)。
            try { cancelled_task_promise?.catch(() => {}); } catch (_) {}
            try { page_data.pdf_render_promise?.catch(() => {}); } catch (_) {}
        }
        // 渲染线程在途请求一并取消（释放 worker 渲染槽位）
        if (page_data._dr_render_worker_active) {
            this._render_host?.cancel_render(page_data.page_num);
            page_data._dr_render_worker_active = false;
        }

        // 零拷贝显示层与 2D 画布同生命周期：先清位图并复位标志，
        // 避免已卸载页的画布继续持有整页纹理。
        this._dr_clear_display_bitmap(page_data);
        // 同步从「在册整页画布」集合注销（2026-12-27 GPU 退出根因修复）：
        // _dr_clear_display_bitmap 只把位图画布尺寸归零、不置 null 引用，而
        // _enforce_live_page_canvas_cap 的剪除条件是 (!pdf_canvas && !bmp)——
        // 二者不同时成立 → 集合条目永久累积。快照里 live=108/265 全是陈旧计数：
        // 既误导取证读数，又让 cap/usage 遍历白走一遍已释放页。这里显式注销。
        this._live_canvas_pages?.delete(page_index);

        // 位图留档只在 _on_page_hidden 做一次（画布仍挂着内容、尚未还池）。
        // 这里不再重复调用：离开视口的页 pdf_canvas 早已置 null，重复调用
        // 只会白走一遍无效守卫；预渲染页的留档由它自己的路径负责。
        const canvas = page_data.pdf_canvas;

        // 归还池而非把 width/height 置 0（那本身是一次重分配，翻回还要再分配回来）
        if (canvas) this._release_display_canvas(canvas);
        // 页里可能还挂着换帧残留的旧画布（pdf_canvas 只指向最新一块）。虚拟化
        // 紧接着 replaceChildren 会把它们整体摘出 DOM，只丢引用就要等 GC 才归还
        // 显存：4K 单块整页/占位画布 20~78MB。只收回直接子节点（批注瓦片在独立
        // 容器里，由 _destroy_page_tiles 负责）。
        if (page_data.page_element?.children) {
            for (const child of page_data.page_element.children) {
                if (child === canvas || child.tagName !== 'CANVAS') continue;
                child.width = 0;
                child.height = 0;
            }
        }
        page_data.pdf_canvas = null;
        page_data._dr_canvas_painted = false;
        page_data.pdf_render_css_width = 0;
        // 关键：必须清空渲染守卫 promise，否则页面被虚拟化卸载后重建时，
        // _render_pdf_page_direct 会因 pdf_render_promise 残留（truthy）而直接
        // return 旧 promise、跳过重新栅格化 → 已浏览/翻回的页永久空白（下滑翻页失效）
        page_data.pdf_render_promise = null;
        page_data.pdf_render_inflight = null;
        page_data._dr_render_worker_active = false;
        // 滑动占位资格复位：页面重新滚回视口时允许再次 0.5x 占位
        page_data._dr_placeholder_done = false;
        // 挂起提交同样作废：位图按归属入缓存，回视可零栅格化回贴；
        // 否则 pending 守卫会挡住回视后的渲染（缩放/移动偶发白屏）。
        this._dr_cancel_page_deferred_commit(page_index);

        // PDFPage 不再随虚拟化驱逐：由 _pdf_page_cache 的 LRU（上限 12）统一管理。
        // 虚拟化是高频路径，驱逐意味着翻回该页必须重新 getPage + 解析 + 栅格化
        // ——正是「卸载后反复重新渲染」的来源之一；LRU 上限已保证内存有界。
    },

    /**
     * 读命中时刷新 LRU 顺序。
     * Map 的迭代序是插入序：不 delete+set 的话，一个刚被访问过的页仍按第一次
     * 插入的时间被 _pdf_page_cache_evict 淘汰（注释自称 LRU、行为却是 FIFO），
     * 回访时白白重新 getPage + 解析 + 栅格化。
     */
    _pdf_page_cache_get(page_index) {
        const page = this._pdf_page_cache.get(page_index);
        if (page) {
            this._pdf_page_cache.delete(page_index);
            this._pdf_page_cache.set(page_index, page);
        }
        return page;
    },

    /** 写入并按 LRU 上限驱逐（重复写入同一页也要移到最新位置）。 */
    _pdf_page_cache_put(page_index, page) {
        this._pdf_page_cache.delete(page_index);
        this._pdf_page_cache.set(page_index, page);
        this._pdf_page_cache_evict();
    },

    /** LRU 驱逐：超出上限时清理最久未访问的 PDFPage */
    _pdf_page_cache_evict() {
        while (this._pdf_page_cache.size > this._pdf_page_cache_max) {
            const oldest_key = this._pdf_page_cache.keys().next().value;
            const oldest = this._pdf_page_cache.get(oldest_key);
            oldest?.cleanup?.();
            this._pdf_page_cache.delete(oldest_key);
        }
    },

    _release_page_blob_url(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.is_visible || page_index === this.active_page_index) return;
        if (page_data.render_mode === 'pdfjs') return;

        const image_url = page_data.image_url;
        const thumbnail_url = page_data.thumbnail_url;
        if (!image_url && !thumbnail_url) return;

        const revoke_urls = new Set();
        if (image_url?.startsWith('blob:')) revoke_urls.add(image_url);
        if (thumbnail_url?.startsWith('blob:')) revoke_urls.add(thumbnail_url);
        if (revoke_urls.size === 0) return;

        const img = page_data._img_el;
        if (img) {
            img.onload = null;
            img.removeAttribute('src');
            img.removeAttribute('data-src');
        }

        // 侧边栏查询限定在侧边栏根内：本函数由回收队列逐页调用，侧边栏未打开时
        // document.querySelector 仍会遍历整棵文档树（一次长滚动 = 几十次全文档匹配）。
        const sidebar = document.getElementById('drPageSidebar');
        if (sidebar) {
            const sidebar_img = sidebar.querySelector(`.dr-page-sidebar-thumb[data-page="${page_index}"]`);
            if (sidebar_img) {
                sidebar_img.removeAttribute('src');
                sidebar_img.classList.add('is-loading');
                sidebar_img.closest('.dr-page-sidebar-item')?.classList.add('loading');
            }
        }

        revoke_urls.forEach(url => URL.revokeObjectURL(url));

        page_data.image_url = null;
        page_data.thumbnail_url = null;
        page_data.loaded = false;

        const folder_page = this._get_active_folder()?.pages?.[page_index];
        if (folder_page) {
            folder_page.full = null;
            folder_page.thumbnail = null;
            folder_page.loaded = false;
        }

        const has_placeholder = page_data.page_element?.querySelector('.doc-reader-page-placeholder');
        if (page_data.page_element && !has_placeholder) {
            const placeholder = document.createElement('div');
            placeholder.className = 'doc-reader-page-placeholder';
            placeholder.textContent = `第 ${page_data.page_num} 页`;
            page_data.page_element.appendChild(placeholder);
        }
    },

    /* ====== 内存结构总账 ====== */

    /**
     * 挂起提交当前持有的位图字节（表 + flush 快照）。
     * 真实类里 render.js 的 _dr_deferred_commit_bytes 是权威实现；局部测试只装了
     * cache.js 时按同一口径就地计算（两处必须一致，测试会逐项比对）。
     */
    _deferred_commit_held_bytes() {
        if (typeof this._dr_deferred_commit_bytes === 'function') {
            return this._dr_deferred_commit_bytes();
        }
        let bytes = this._dr_flush_held_bytes || 0;
        for (const job of this._deferred_commits?.values?.() || []) {
            bytes += Math.max(0, (job?.src_w | 0) * (job?.src_h | 0) * 4);
        }
        return bytes;
    },

    /** 挂起提交的字节上限（镜像 render.js _dr_deferred_cap_bytes：位图缓存预算的
     *  1/4，至少 16MB）。存在真实方法时以它为准。 */
    _deferred_commit_cap_bytes() {
        if (typeof this._dr_deferred_cap_bytes === 'function') {
            return this._dr_deferred_cap_bytes();
        }
        return Math.max(16 * 1024 * 1024, (this._bitmap_cache_max_bytes || 0) / 4);
    },

    /**
     * 内存结构总账：**每一个**保留在内存里的缓存结构的已用字节与上限。
     *
     * 为什么要有：各项预算散落在十几个字段里（L1/L2/编码/解码/显示池/冷备/
     * 临时画布/挂起提交/瓦片/计数型 Map），任何一项单独看都「有上限」，
     * 合起来却没人能回答「现在总共占了多少、每一项是否都在上限内」。
     * 这里把它们收进一张表，测试对每一步操作后断言：
     *   - 每一行 bytes ≤ cap（计数型等价于 count ≤ count_cap）；
     *   - cache_bytes ≤ cache_cap 且 transient_bytes ≤ transient_cap
     *     （单个结构超限会被总数掩盖，所以两者都要断言）。
     *
     * kind 的语义（测试按它决定断言口径）：
     *   cache     常驻缓存，必须严格 ≤ 上限；
     *   transient 在途工作集（编码画布/解码位图/挂起提交），同样有上限；
     *   count     只按条数封顶的结构，bytes 是保守估算；
     *   live      正在显示的内容（可见页瓦片），不是缓存，不参与缓存总账。
     *
     * @returns {{rows: Array, cache_bytes: number, cache_cap: number,
     *            transient_bytes: number, transient_cap: number,
     *            total_bytes: number, total_cap: number,
     *            over: string[], count_over: string[]}}
     */
    memory_structure_report() {
        const rows = [];
        const add = (id, kind, bytes, cap, extra) => {
            rows.push(Object.assign({
                id, kind,
                bytes: Math.max(0, Math.round(Number(bytes) || 0)),
                cap: Math.max(0, Math.round(Number(cap) || 0)),
            }, extra || {}));
        };
        const sum = (list) => {
            let n = 0;
            for (const c of list || []) n += (c?.width || 0) * (c?.height || 0) * 4;
            return n;
        };

        // ===== L1：已渲染页位图 =====
        // 以「计数器」与「条目求和」的较大者为准：任一方向失真都不该让上限检查通过
        // （计数器少记 = 真实占用被低估；条目求和更大 = 确实还留着这些字节）。
        let l1_sum = 0;
        for (const e of this._page_bitmap_cache?.values() || []) l1_sum += e.bytes || 0;
        add('l1_bitmap', 'cache', Math.max(this._bitmap_cache_bytes || 0, l1_sum),
            this._bitmap_cache_max_bytes,
            { count: this._page_bitmap_cache?.size || 0, count_cap: this._bitmap_cache_max_entries });

        // ===== L2：压缩副本 + 在途编码画布 + 在途解码位图 =====
        let l2_sum = 0;
        for (const e of this._page_bitmap_l2?.values() || []) l2_sum += e.bytes || 0;
        add('l2_bitmap', 'cache', Math.max(this._bitmap_l2_bytes || 0, l2_sum),
            this._bitmap_l2_max_bytes, { count: this._page_bitmap_l2?.size || 0 });
        add('l2_encode', 'transient', this._bitmap_l2_encode_bytes || 0,
            Math.min(BITMAP_L2_MAX_SOURCE_BYTES, this._bitmap_l2_max_bytes || 0),
            { count: this._bitmap_l2_encoding || 0, count_cap: 1 });
        {
            let dec = 0;
            for (const b of this._bitmap_l2_decoding_bytes?.values() || []) dec += b;
            // 单份解码允许超过压缩预算（预算算的是压缩字节，解出来是整页像素），
            // 并发恒 1；上限在准入时记下（_bitmap_l2_restore）。
            add('l2_decode', 'transient', dec,
                Math.max(this._bitmap_l2_max_bytes || 0, this._bitmap_l2_decode_cap_bytes || 0),
                { count: this._bitmap_l2_decoding?.size || 0, count_cap: 1 });
        }

        // ===== 显示画布：热池 / 冷备 / 临时画布池 =====
        add('display_pool', 'cache',
            Math.max(this._display_canvas_pool_bytes || 0, sum(this._display_canvas_pool)),
            this._display_canvas_pool_max_bytes,
            { count: this._display_canvas_pool?.length || 0, count_cap: this._display_canvas_pool_max_count });
        add('display_spill', 'cache', sum(this._display_canvas_spill),
            this._display_canvas_spill_max_bytes,
            { count: this._display_canvas_spill?.length || 0, count_cap: DISPLAY_CANVAS_SPILL_MAX_COUNT });
        add('temp_canvas_pool', 'cache', sum(this._canvas_pool),
            this._temp_canvas_pool_max_bytes(),
            { count: this._canvas_pool?.length || 0, count_cap: this._canvas_pool_max });

        // ===== 挂起提交：表 + flush 快照 =====
        add('deferred_commits', 'transient', this._deferred_commit_held_bytes(),
            this._deferred_commit_cap_bytes(),
            { count: this._deferred_commits?.size || 0, count_cap: DR_DEFERRED_COMMIT_MAX_COUNT,
              flush_held: this._dr_flush_held_bytes || 0 });

        // ===== 渲染线程在途位图：两条车道各自一行 =====
        // worker 跑在另一个全局里，账本不在本对象上；宿主暴露只读快照，这里把它并入
        // 同一份总账，否则「所有资源都在可控范围内」的断言只能覆盖主线程一侧。
        // 车道未启用（无预取 worker）时没有对应行。
        {
            const w = this._render_host?.inflight_memory_report?.();
            if (w) {
                const lanes = Array.isArray(w.lanes)
                    ? w.lanes
                    : [{ lane: 'display', active: true, bytes: w.bytes, cap: w.cap, count: w.count }];
                for (const l of lanes) {
                    if (!l || l.active === false) continue;
                    add('worker_' + (l.lane || 'display'), 'transient', l.bytes, l.cap,
                        { count: l.count || 0 });
                }
            }
        }

        // ===== 瓦片像素预算 =====
        {
            const t = this._collect_tile_bytes();
            let retained = 0;
            for (const c of t.retained) retained += c.bytes;
            const budget = Number.isFinite(this._canvas_budget_bytes)
                ? this._canvas_budget_bytes : 192 * 1024 * 1024;
            add('tiles_retained', 'cache', retained, Math.max(0, budget - t.live));
            // 可见页瓦片是屏幕内容本身，不是缓存：单独一行，不参与缓存总账。
            add('tiles_live', 'live', t.live, budget);
        }

        // ===== 计数封顶的结构（无法精确记账，按保守常数估算） =====
        add('pdf_page_cache', 'count',
            (this._pdf_page_cache?.size || 0) * PDF_PAGE_CACHE_EST_BYTES,
            (this._pdf_page_cache_max || 0) * PDF_PAGE_CACHE_EST_BYTES,
            { count: this._pdf_page_cache?.size || 0, count_cap: this._pdf_page_cache_max });
        add('sidebar_thumbnail_cache', 'count',
            (this._sidebar_thumbnail_cache?.size || 0) * SIDEBAR_THUMB_EST_BYTES,
            (this._sidebar_thumbnail_cache_max || 0) * SIDEBAR_THUMB_EST_BYTES,
            { count: this._sidebar_thumbnail_cache?.size || 0, count_cap: this._sidebar_thumbnail_cache_max });
        add('sidebar_item_cache', 'count',
            (this._sidebar_item_cache?.size || 0) * SIDEBAR_ITEM_EST_BYTES,
            (this._sidebar_item_cache_max || 0) * SIDEBAR_ITEM_EST_BYTES,
            { count: this._sidebar_item_cache?.size || 0, count_cap: this._sidebar_item_cache_max });
        {
            const arch = this._sidebar_thumb_archive_store;
            if (arch) {
                add('sidebar_thumb_archive', 'cache', arch.bytes, arch.max_bytes,
                    { count: arch.entries?.size || 0, count_cap: arch.max_entries });
            }
        }

        // ===== 汇总 =====
        const capped = rows.filter((r) => r.kind === 'cache' || r.kind === 'transient' || r.kind === 'count');
        const cache_rows = rows.filter((r) => r.kind === 'cache');
        const transient_rows = rows.filter((r) => r.kind === 'transient');
        const total = (list) => list.reduce((n, r) => n + r.bytes, 0);
        const cap = (list) => list.reduce((n, r) => n + r.cap, 0);
        return {
            rows,
            cache_bytes: total(cache_rows),
            cache_cap: cap(cache_rows),
            transient_bytes: total(transient_rows),
            transient_cap: cap(transient_rows),
            total_bytes: total(capped),
            total_cap: cap(capped),
            over: capped.filter((r) => r.bytes > r.cap).map((r) => r.id),
            count_over: rows.filter((r) => r.count_cap != null && (r.count || 0) > r.count_cap).map((r) => r.id),
        };
    },
};

export function install_cache(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, cache_methods);
}
