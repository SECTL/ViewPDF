/**
 * 文档阅读器 · 可见性扫描、预渲染队列与泵、页可见/隐藏生命周期、页加载、空闲预加载
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_pages_render()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { NAV_PRERENDER_DISTANCE } from './constants.js';

// 预渲染只占位图缓存的一半：另一半留给可见页与刚离场的回访页。
// 预渲染成果最终都进同一个缓存（render.js:_pdf_commit_render_result 提交即
// _bitmap_cache_put），4K 下单页 ≈34.5MiB、一次 ±10 扇出 ≈724MiB，远超 96MiB
// 预算 → 后栅格化的驱逐先前的，用户到达时几乎全部已被驱逐（白栅格化 + 驱逐）。
const PRERENDER_CACHE_SHARE = 0.5;

/**
 * 预渲染串行闸门的等待上限。
 *
 * 每次 `_prerender_page` 派发都在闸门上占一个等待位：翻页邻域一次 ±10（最多
 * 21 页）、idle 队列与紧急泵各一条。渲染线程每页数十到数百毫秒，长翻页 burst
 * 里「旧批还没排空、新批又进来」时等待链会持续增长 —— 每项都是一个待兑现的
 * 渲染意图（闭包 + 页码），而其中绝大多数在轮到时早已过期。
 *
 * 预渲染是**投机工作**：所有调用方都对拒绝做了 catch，超限按取消语义拒绝
 * 只会让它少做一页，绝不会影响正文（正文不经过这道闸门）。宁可少预渲染，
 * 也不让等待链无界增长。
 */
const PRERENDER_GATE_MAX_WAITERS = 32;

/**
 * 批注层临近预加载（只针对**有笔迹**的页）。
 *
 * 窗口 N = 2：阅读器一屏通常 1~2 页，以视口中心页为圆心 ±2 页正好覆盖
 * 「下一屏 + 再下一屏的入口」；它比近邻预挂载窗口（±5）更窄，所以窗口内的页
 * 必然已有 DOM（预加载只建骨架，不负责挂载）。再大就退化成整章铺开。
 *
 * 上限 K = 3：每页骨架是一个 TileRenderer + 网格信息（4K 页 88 块，懒分配
 * 不申请 backing store）。3 页把「单方向前 2 页」之外的波动（静止窗口两侧、
 * 方向反转的过渡帧）也限制在常量级，避免 4K 下整页瓦片开销随窗口线性增长。
 */
const ANNOTATION_PRELOAD_SPAN = 2;
const ANNOTATION_PRELOAD_MAX = 3;

const pages_render_methods = {
    // 闸门等待上限随方法一起安装到原型上：方法体在测试里被单独切出执行时
    // 拿不到模块作用域常量，读实例字段才能既保持单一来源又可被测试注入
    // （与 motion.js 的 _dr_momentum_max_speed 同一约定）。
    _dr_prerender_waiters_max: PRERENDER_GATE_MAX_WAITERS,

    /** 手动检查每页是否在视口中（用 offsetTop 数学推算，避免 getBoundingClientRect 布局抖动）
     *
     *  @param {{visible_only?: boolean}} [options] - visible_only：运动中的补扫。
     *    只处理**进入**视口的页（挂载 + 占位/升清），不做 hidden 差集：
     *    离场页的画布必须保留到运动结束的批量刷新，那里才允许位图留档
     *    （GPU 回读）与回收。运动中途摘画布会让反向运动时整页白屏。
     *    可见集以并集记入 _dr_prev_visible，结束时由正常扫描统一收敛
     *    （与翻页动画的并集保护同一语义），避免「只标记不收敛」的僵尸可见页。
     */
    /**
     * 页位置缓存脏时刷新它。
     *
     * ⚠️ 虚拟化下 `_cached_top/_cached_h` 是布局的唯一来源：只调
     * `_batch_read_page_positions` 等于把旧值再抄一遍并顺手清掉 stale，
     * 错误布局会一直沿用到下一次 resize/缩放（"隔几页空白、缩放才恢复"）。
     * 所以虚拟化必须真正 `_compute_page_layout`。
     *
     * 运动期间例外：O(N) 重算正是滑动掉帧来源，旧数组继续服务窗口扫描，
     * 停手后的权威扫描统一收敛（_page_positions_deferred 标记）。
     *
     * @returns {boolean} 是否已刷新（运动中延后时为 false）
     */
    _refresh_stale_page_positions() {
        if (!this._page_positions?.stale) return false;
        // 运动/缩放期间都延后：缩放收尾的重量级通道会统一重算（旧行为也是如此）。
        // 窗口 resize 期间同理：容器宽度已变但页盒/锚点尚未由重量通道统一重算，
        // 此时按新宽度重算 _page_positions 会让可见性扫描把 active_page_index 漂走。
        if (((this._dr_motion_active?.() === true || this._dr_is_zooming === true) ||
            this._dr_resize_in_progress?.() === true) &&
            this._page_positions.tops?.length === this.page_manager.pages_list.length) {
            this._page_positions_deferred = true;
            window.__vpOpenTrace?.mark?.('positions:deferred');
            return false;
        }
        if (this._dom_virtualize()) {
            this._compute_page_layout();
            this._apply_page_positions();
        } else {
            this._batch_read_page_positions();
        }
        return true;
    },

    /**
     * P0-1：收尾扫描延后一帧（幂等 rAF 预约）。
     *
     * pointerup 慢收尾 / 捏合抬手 / 惯性停顿分支三处事件任务里的同步全量扫描改经本方法：
     * 手势已结束、transform 已写完，扫描延后一帧不改几何；渲染启动受 120ms 暂停门控
     * （占位豁免门控，render.js _render_pdf_page_direct 入口），实际启动时刻不变；
     * resume 扫描（+120ms）兜底照旧。事件任务从「扫描+全套后处理+派发」收缩到 O(1) 簿记。
     *
     * 扫描语义与原调用点**完全一致**（裸全量扫描，不挂按需闸门）：按需闸门
     * （_dr_scan_slot）依赖 33ms 槽位状态快照，而捏合抬手处最近一次扫描可能是
     * visible_only（无 hidden 差集），挂闸门会错误跳过收尾所需的全量扫描。
     * 扫描次数削减是 P1-1/P2-1 的职责，本方法只负责把扫描移出事件任务。
     *
     * @param {object|null} payload - P0-3 附加工作（见 _dr_run_settle）。同帧多次预约
     *        合并（幂等），payload 后到覆盖先到（连点翻页取最后落点）；裸扫描请求
     *        不清除已有 payload。
     */
    _dr_schedule_settle_scan(payload = null) {
        if (payload) this._dr_settle_payload = payload;
        if (this._dr_settle_scan_pending === true) return;
        this._dr_settle_scan_pending = true;
        // 视图代号：切标签/旋转/关文档都经 _dr_abort_gesture 自增；已入队的预约
        // 不得落到新视图（abort 同时复位本预约的 pending/raf/payload 与 flip_target）。
        const gen = this._dr_view_generation || 0;
        const run = () => {
            this._dr_settle_scan_raf = null;
            if (gen !== (this._dr_view_generation || 0)) return;
            this._dr_settle_scan_pending = false;
            if (!this.is_open) return;
            const pay = this._dr_settle_payload;
            this._dr_settle_payload = null;
            this._dr_run_settle(pay);
        };
        if (typeof requestAnimationFrame === 'function') {
            this._dr_settle_scan_raf = requestAnimationFrame(run);
        } else {
            run();   // 测试桩/无 rAF 环境：降级同步执行（与 _prerender_for_navigation 的兜底同例）
        }
    },

    /**
     * 收尾 rAF 执行体。顺序是语义：
     *  1. 瓦片 DPR 循环（P0-3 自 _dr_apply_scale 同步段延后；与原相对顺序「瓦片先于扫描」一致）；
     *  2. 可见性扫描——翻页目标页的渲染派发在首个 await 前同步算期望参数，
     *     clamp_motion 的 _dr_flip_target 豁免此刻必须仍生效；
     *  3. 清除 _dr_flip_target——**必须在扫描之后**：提前清除会让目标页失去豁免，
     *     连点期 _dr_flipping_rapidly 激活运动期上限（render.js _pdf_motion_dpr_active），
     *     目标页被钉 0.75x、hold 到期升清补扫再 force 重渲 = 双栅格化；
     *  4. 导航收尾（nav_dir → 预渲染 → 连点窗口；预渲染必须先于 note_flip，
     *     顺序约束钉在 _dr_finalize_navigation 注释）。
     */
    _dr_run_settle(payload) {
        if (payload?.tiles_dpr === true) this._dr_refresh_tile_dpr();
        this._check_page_visibility();
        if (payload?.flip_target != null && this._dr_flip_target === payload.flip_target) {
            this._dr_flip_target = -1;
        }
        if (payload?.nav_page != null) this._dr_finalize_navigation(payload.nav_page);
    },

    _check_page_visibility(options) {
        // visible_only 记在实例字段上：hidden 差集块被多个测试按源码切片单独
        // 执行（flip-hidden-release / reader-blank-page），块内不能引用方法参数。
        this._dr_scan_visible_only = options?.visible_only === true;
        if (!this._scroll_container || !this.page_manager || !this._zoom_wrapper) return;
        // 每帧都读的判据只取一次：扫描循环逐页调用它们，而函数本身每次都要读
        // window.state / 页数 / 实例字段。文档页数在一次同步扫描内不可能变化。
        const visible_only = this._dr_scan_visible_only;
        const virtualize = this._dom_virtualize();
        const prerender_enabled = this._prerender_enabled;

        // 安全网：页数变化（惰性加载/动态增页）时重算布局，保证 _page_positions.total
        // 与 _cached_top 覆盖全部页，移动边界与可见性扫描坐标不脱节。
        const pl = this.page_manager.pages_list;
        if (pl && pl.length && pl.length !== (this._page_positions?.tops?.length || 0)) {
            this._compute_page_layout();
            this._apply_page_positions();
        }

        this._dr_diag_sentinel('visibility');

        if (this._dr_transform_changed || !this._cached_container_rect) {
            this._ensure_container_rect();
        }
        const container_top = this._cached_container_rect.top;
        const container_bottom = this._cached_container_rect.bottom;

        const wrapper_top = this._cached_container_rect.wrapperTop;
        const s = this.dr_scale;

        let nearest_page = -1;
        let nearest_dist = Infinity;
        const viewport_center = (container_top + container_bottom) / 2;
        const viewport_height = container_bottom - container_top;

        // 滚动方向/速度感知：活动滚动时让预渲染窗口向滚动方向前倾，
        // 使即将到达的页在入场前就完成栅格化（低 DPR 预渲染），避免白屏/卡顿被用户察觉。
        // 方向约定（与初始化注释、紧急预渲染泵一致）：1=向文档后方（页码增大，
        // dr_canvas_y 递减），-1=向文档开头。此前写成 dy>0→1 与约定相反，
        // 导致下滑时紧急泵向「已滚过的后方页」预渲染——那些页随即被虚拟化
        // 清理，再预渲染再清理，是快滑期间 mount/unmount 循环的直接燃料。
        const now = performance.now();
        let dir = 0;
        let moving = false;
        if (this._dr_last_vis_y !== undefined) {
            const dy = this.dr_canvas_y - this._dr_last_vis_y;
            if (dy !== 0) {
                dir = dy < 0 ? 1 : -1;
                this._dr_scroll_dir = dir;
                this._dr_scroll_vel = Math.abs(dy);
                this._dr_last_scroll_t = now;
            }
        }
        this._dr_last_vis_y = this.dr_canvas_y;
        if (now - (this._dr_last_scroll_t || 0) < 140 && (this._dr_scroll_vel || 0) > 1.5) {
            moving = true;
        }
        // 预加载窗口：静止时前后各 prerender_distance 屏；滑动时前倾更多、
        // 后方仍保留相当范围（旧实现 behind=1，往回滑一屏就触发现场加载）。
        // 前倾窗口基于档位而非硬编码，低配机不会因过大窗口而栅格化过载。
        const idle_span = this._prerender_distance || 10;
        const ahead_screens = moving ? Math.max(idle_span, 12) : idle_span;
        const behind_screens = moving ? Math.max(4, Math.floor(idle_span / 2)) : idle_span;
        const prerender_top = container_top - behind_screens * viewport_height;
        const prerender_bottom = container_bottom + ahead_screens * viewport_height;

        this._refresh_stale_page_positions();
        const total_pages = this.page_manager.pages_list.length;

        // 运动结束的收尾解析：空笔迹页在运动期被懒加载闸门挂起（不落 deferred
        // 标记，只登记在 _dr_annotation_pending），这里立刻解析。只在全量扫描里
        // 做（visible_only 是运动中的补扫），闸门内部还会再判一次运动状态，
        // 翻页动画/惯性未收尾时自然跳过、由各自的收尾扫描接上。
        if (!this._dr_scan_visible_only) this._dr_settle_annotation_layers();

        let visible_pages = [];
        let prerender_pages = [];
        // 本帧可见集：hidden 改为差集式触发（见扫描循环后的说明），
        // is_intersecting 的页先收集，扫描结束后与上一帧集合对比
        const cur_visible = new Set();

        // 退化防御：正常文档的扫描必然产出最近页（nearest 对所有扫描页无条件更新）。
        // 全空只可能是位置缓存失效（如面板离屏/content-visibility 未布局时读到的
        // offsetTop/Height 异常，二分起点越过全部页面）→ 强制重读位置并重扫一次。
        // 否则首批渲染整体漏空：批注/瓦片/背景全部不初始化，需用户交互才恢复。
        for (let attempt = 0; attempt < 2; attempt++) {
            const page_tops = this._page_positions.tops;
            const page_heights = this._page_positions.heights;

            // 二分查找第一个可能在预渲染范围内的页（page_bottom * s + wrapper_top > prerender_top）
            const inv_s = s || 1;
            const min_page_bottom = Math.max(0, (prerender_top - wrapper_top) * inv_s);
            let start_i = 0;
            {
                let lo = 0, hi = total_pages;
                while (lo < hi) {
                    const mid = (lo + hi) >> 1;
                    const pb = (page_tops[mid] ?? 0) + (page_heights[mid] ?? 0);
                    if (pb < min_page_bottom) lo = mid + 1; else hi = mid;
                }
                start_i = lo;
            }

            for (let i = start_i; i < total_pages; i++) {
                const page_data = this.page_manager.pages_list[i];
                if (!page_data) continue;
                // 虚拟化下远页可能已卸载（page_element 为 null），但缓存坐标仍有效，
                // 必须继续扫描以在滚回视口时重新挂载；非虚拟化时无卸载，保持原守卫
                if (!virtualize && !page_data.page_element) continue;

                const page_top = page_tops[i] ?? 0;
                const page_h = page_heights[i] ?? 0;
                // 未完成布局的页（零尺寸）不参与可见性/最近页判定，避免把页码器拉到错误页
                if (!(page_h > 0)) continue;
                const page_bottom = page_top + page_h;

                const visual_top = wrapper_top + page_top * s;
                const visual_bottom = wrapper_top + page_bottom * s;

                if (visible_only) {
                    // 运动中的补扫只服务可见页：页顶越过视口下沿后不可能再有
                    // 可见页，提前收手。否则每次补扫都要走完整个预渲染窗口
                    // （缩小到 0.25x 时上百页），也正是缩放期 page_visit 的来源。
                    if (visual_top > container_bottom) break;
                } else if (visual_top > prerender_bottom) break;

                const is_intersecting = visual_bottom > container_top && visual_top < container_bottom;
                const is_in_prerender_range = visual_bottom > prerender_top && visual_top < prerender_bottom;

                if (is_intersecting) {
                    // 只收集，扫描结束后按距视口中心由近到远统一驱动：
                    // 当前页必须最先拿到渲染资源（见 _order_visible_by_priority）。
                    visible_pages.push(i);
                    cur_visible.add(i);
                } else if (!visible_only && is_in_prerender_range && prerender_enabled) {
                    prerender_pages.push(i);
                    // hidden 不在此处调用：窗口外的页永远扫不到、窗口内的页会被
                    // 每帧无条件 hidden（重置清理定时器）——统一由扫描后的差集处理
                }

                const visual_center = (visual_top + visual_bottom) / 2;
                const dist = Math.abs(visual_center - viewport_center);
                if (dist < nearest_dist) {
                    nearest_dist = dist;
                    nearest_page = i;
                }
            }

            if (total_pages > 0 && nearest_page === -1 && attempt === 0) {
                // 首次扫描常在 transform 写入前测量容器矩形（面板离屏期），
                // 重读位置与容器矩形后即可命中；仍空则由下方 active 兜底接管
                //
                // 只在位置缓存真的脏时才刷新（2026-12，4K 探针）：本分支的判据
                // 是 nearest_page === -1，而它也可能由几何瞬态（scale≠1 时二分起点
                // 偏后）造成。此时重读会逐个访问全部页面（200 页文档 = 每帧 200 次），
                // 读回来的却与现有缓存完全相同，重扫结果也仍然为空 —— 纯浪费。
                this._refresh_stale_page_positions();
                this._ensure_container_rect();
                visible_pages = [];
                prerender_pages = [];
                nearest_page = -1;
                nearest_dist = Infinity;
                continue;
            }
            break;
        }

        // 终极兜底：两次扫描都空（缓存位置与真实布局在目标区域存在偏差）时，
        // 至少保证当前页进入渲染管线——否则打开后目标页批注/DPR 全部缺失，
        // 必须等用户交互触发一次成功扫描才恢复。
        if (total_pages > 0 && visible_pages.length === 0 &&
            this.active_page_index >= 0 && this.active_page_index < total_pages) {
            const act = this.active_page_index;
            if (this.page_manager.pages_list[act]?.page_element) {
                this._dr_diag('visibility-active-fallback', { page: act + 1 });
                cur_visible.add(act);
                this._on_page_visible(act);
            }
        }

        // ===== 精确 hidden（差集式） =====
        // 扫描用二分起点 + 提前 break，只覆盖预渲染窗口内的页：窗口外的页永远
        // 不会被 _on_page_hidden 扫到，is_visible 卡在 true（僵尸可见页）——逃过
        // tile 销毁/虚拟化/blob 释放等全部 GPU 清理，DOM 与画布层只增不减，长文档
        // 快速滚动时合成层内存暴涨（真机滑动卡顿的主源）；而窗口内的非可见页又被
        // 每帧无条件 hidden，_gpu_cleanup_delay_ms 防抖定时器被反复重置、形同虚设。
        // 改为：上帧可见、本帧不在可见集 → 才算真正离开视口，hidden 恰好一次。
        //
        // 顺序是不变量：hidden 差集必须在 visible 循环**之前**（AGENTS.md）——
        // 离场页的画布/槽位先归还，紧接着进入视口的页才能在同一帧里复用它们。
        //
        // 翻页动画期间例外（2026-12 真机）：动画是 360ms 的 CSS 插值，而本扫描按
        // **落点逻辑位置**判定。动画第一帧就把「起点可见、落点不可见」的旧页判 hidden，
        // _on_page_hidden 会立即摘掉它的画布，可屏幕上旧页还在滑出 → 白一下。
        // 所以动画中只合并进 _dr_prev_visible、不回收；动画结束的补扫（_dr_flip_animate_start
        // 的定时器）再统一 hidden。
        //
        // 运动中的 visible_only 补扫同一语义（缩放 rAF 每 33ms 调一次）：它只负责
        // 让**新进入**视口的页拿到写入者（挂载 + 0.5x 占位/升清），可见集并进
        // _dr_prev_visible 就返回。离场页的画布必须留到运动结束的批量刷新：
        // 那里 _dr_renders_paused() 已为假，_archive_page_bitmap 才能做 GPU 回读
        // 留档，回翻零栅格化；在运动中摘掉画布，缩回去时就是整页白屏。
        // 滑动跨页判定：必须在 hidden 差集之前置位，否则同一帧里离场页的
        // 留档仍会按旧 active 页被当成「同页滑动」而放行。只有连续运动
        // （拖拽/惯性，不含缩放与程序化冲量）跨页时才暂停缓存；同页平移不暂停。
        // 缩放（_dr_is_zooming）本身已由 _dr_cache_paused 直接门控，这里不重复标记。
        if (nearest_page >= 0 &&
            nearest_page !== this.active_page_index &&
            (visible_pages.length > 0 || prerender_pages.length > 0) &&
            this._dr_is_zooming !== true &&
            this._dr_motion_active?.() === true) {
            this._dr_scroll_crossed_page = true;
        }

        const prev_visible = this._dr_prev_visible;
        if (this._dr_scan_visible_only || this._dr_flip_anim_timer !== null) {
            // 原地合并：旧写法每帧 new Set([...old, ...new]) 是 O(n) 复制 + 分配，
            // 而集合只增不减（连点/缩放可持续数百帧，n 到几百）。内容完全相同。
            // 运动补扫在缩放期每 33ms 一次；_dr_prev_visible 只有本方法与
            // _prerender_for_navigation 的遍历会读，没有持有旧引用的读者。
            if (!prev_visible) {
                this._dr_prev_visible = cur_visible;
            } else {
                for (const i of cur_visible) prev_visible.add(i);
            }
        } else {
            if (prev_visible) {
                for (const i of prev_visible) {
                    if (!cur_visible.has(i)) this._on_page_hidden(i);
                }
            }
            this._dr_prev_visible = cur_visible;
        }

        // 可见页按「距视口中心」由近到远驱动：当前页先挂载/先发渲染请求，
        // 邻页随后。扫描本身必须按文档顺序推进（二分 + 提前 break），
        // 所以优先级只能在这里补。放在 hidden 差集之后：离场页刚归还的
        // 画布/渲染槽位，紧接着的入场页当帧就能拿到。
        for (const i of this._order_visible_by_priority(visible_pages, nearest_page)) {
            this._on_page_visible(i);
        }

        // 近邻预挂载：活动页前后各 PREMOUNT_NEAR_PAGES 页的真实 DOM 直接建好，
        // 翻页/小幅滑动时它们已在文档树里，不必等进入视口才现场建 canvas（卡顿源）。
        // 不走 _mount_allowed_offscreen 门控——那是为「远离视口的大量空壳页」设计的；
        // 这里只挂 10 页近邻且每帧至多 2 页，成本可控，正是「直接放上去」的诉求。
        if (virtualize && this._zoom_wrapper && nearest_page >= 0) {
            let mounted = 0;
            // 交替向前/向后，保证两侧同时被覆盖（最多 2 帧挂满前后各 5 页）
            for (const step of [1, -1]) {
                if (mounted >= 2) break;
                for (let d = 1; d <= this._premount_near_pages; d++) {
                    const idx = nearest_page + step * d;
                    if (idx < 0 || idx >= total_pages) break;
                    const pd = this.page_manager.pages_list[idx];
                    if (!pd || pd.page_element) continue;
                    if (pd.render_mode !== 'pdfjs' && !pd.loaded && !pd.image_url) continue;
                    this._ensure_page_element(idx);
                    if (++mounted >= 2) break;
                }
            }
        }

        // 主动预加载 keep_distance 范围内的图片（避免滚动到时白屏）
        this._preload_nearby_images(nearest_page);

        // 触发预渲染（按距离排序，优先渲染最近的页面）
        if (prerender_pages.length > 0) {
            this._schedule_prerender(prerender_pages, nearest_page);
        }

        // 活动滚动时启动"紧急预渲染泵"：用 rAF（每帧都触发，区别于 requestIdleCallback
        // 在滚动期间会被浏览器节流/饿死）把滚动方向前方窗口内的页按低 DPR 预先栅格化，
        // 确保它们真正进入视口前已就绪，用户完全无白屏感知。静止时由上方 idle 队列兜底。
        //
        // 必须要求**连续**两帧都在动（勿简化为 `if (moving)`）：单帧冲量不算。
        // 程序化翻页（点按钮/按键）在几何上就是「一帧内 dy 巨大」，同样满足
        // moving，泵随即按 _prerender_urgent_span=8 的窗口连续派发 1x 预渲染
        // 并持续 200ms——实测一次「下一页」连带 4 页 1x 预渲染（80MB 位图、
        // 4 次画布重分配），全部挤在同一条 48ms 全局提交节流上，翻页后有
        // ~26 帧的提交尾巴。翻页是离散的、用户下一步只会去相邻页（那一张由
        // _prerender_for_navigation 按全量 DPR 覆盖），不需要 8 页深的低清前瞻。
        // 拖拽/惯性/滚轮/捏合的连续运动每帧都满足两帧判据，覆盖不受影响。
        this._dr_moving_frames = moving ? ((this._dr_moving_frames || 0) + 1) : 0;
        // 连点期间同样屏蔽泵：连点在几何上表现为连续运动帧，会满足上面的两帧
        // 判据。但泵派发的是 _prerender_urgent_span=8 页深的 1x 预渲染
        // （实测连点 8 次多出 p11~p14 四张 1x 位图 ≈ 80MB），这些页远在 4 次
        // 点击之外，却要和「用户正要看的那一页」抢渲染线程槽位与 48ms 提交
        // 节流。连点时真正需要的相邻页已由 _prerender_for_navigation 按全量
        // DPR 覆盖，泵的深前瞻在这里是纯负收益。
        // 惯性期不得重启紧急泵：_dr_start_momentum 已停泵，但本扫描每 33ms 推进
        // _dr_last_scroll_t 会把 moving 重新判成 true，令泵在滑行中复活，派发 0.5x
        // 占位图抢占被限流到 1 的 worker 槽位——正是 stop 想避免的情形。
        if (moving && this._dr_moving_frames >= 2 && !this._dr_flipping_rapidly()
            && !this._dr_momentum_active) {
            this._dr_start_prerender_pump();
        }

        // 同步翻页器到距离视口中心最近的页。
        // 防误切护栏：扫描未发现任何可见/预渲染候选（几何瞬态，如面板离屏、
        // 容器矩形与 transform 不同步）时，nearest 不可信——此时切换 active
        // 会把"当前页"拉到文档错误端，后续 near_active 门控全部失效
        // （批注补建/预加载/预渲染都指向错误页），需交互才能恢复。
        const has_scan_candidates = visible_pages.length > 0 || prerender_pages.length > 0;
        if (nearest_page >= 0 && nearest_page !== this.active_page_index && has_scan_candidates) {
            // 远跳两样本确认：布局/变换瞬态期间几何缓存可能单帧算出错误页
            // （如 4→5 时闪 1/24）。跳变 >1 页需连续两帧一致才应用；
            // 正常滚动/拖动滚动条每帧位移 ≤1 页，不受影响
            if (Math.abs(nearest_page - this.active_page_index) > 1 &&
                nearest_page !== this._pending_far_target) {
                this._pending_far_target = nearest_page;
            } else {
                this._pending_far_target = -1;
                this.active_page_index = nearest_page;
                this.page_manager.current_index = nearest_page;
                this._dr_diag('page', {
                    to: nearest_page + 1,
                    ...(this.page_manager.pages_list[nearest_page]?.tile_renderer?.diag_content_ratio?.() || {})
                });
                this._update_page_indicator();
                this._sync_page_buttons();

                // 切换 batch_draw 的 tileRenderer 引用到新页
                // （无条件赋值：新页尚未建 tile 时置 null 也优于残留上一页引用）
                if (this.batch_draw && nearest_page < this.page_manager.pages_list.length) {
                    const pd = this.page_manager.pages_list[nearest_page];
                    this.batch_draw._tileRenderer = pd.tile_renderer || null;
                }
            }
        } else if (nearest_page === this.active_page_index) {
            // 停留在原页：清除未确认的远跳登记
            this._pending_far_target = -1;
        }

        // 运动期 _update_page_indicator 只更新文字（侧边栏跟随要读两次
        // getBoundingClientRect、缩略图预取要遍历窗口，全都会在下一帧作废，见
        // navigation.js）。运动结束后的这次权威扫描把那次工作补上：落点即当前页。
        if (this._dr_sidebar_follow_deferred && this._dr_motion_active?.() !== true) {
            this._dr_sidebar_follow_deferred = false;
            this._sync_page_sidebar();
            this._schedule_sidebar_thumb_prefetch();
        }

        // 批注层临近预加载（只针对有笔迹页）：不等页进入视口，在停稳的可见性
        // 扫描里收敛一次窗口（运动期/补扫在方法内部跳过）。放在 active 页
        // 同步之后：中心页与本帧方向都已确定。
        this._dr_preload_near_annotation_layers(
            nearest_page >= 0 ? nearest_page : this.active_page_index, dir);

        // 去抖文档级 cleanup（滚动停止约 3 秒后释放 PDF.js 内部缓存）
        // 快速滑动渲染策略：记录跨页距离（>8页时取消当前高清渲染）
        this._dr_note_scroll_render_frame?.();
        this._dr_arm_doc_cleanup();
    },

    /**
     * 去抖文档级 cleanup：滚动/翻页停止约 3 秒后释放 PDF.js 内部缓存。
     *
     * 本方法每次可见性扫描都会被调用（滚动手势下 33ms 一次），所以热路径只能
     * 后移截止时间，不能 clear+重建定时器 —— 旧实现每次调用都分配一个新 Timer
     * 并重排宿主定时器堆。定时器只在没有在途时创建一次；到期时若截止时间又被
     * 推后，就按剩余时间续排（与 _dr_set_zooming 同一口径）。
     */
    _dr_arm_doc_cleanup() {
        const folder = this._get_active_folder();
        if (!folder?.pdfDoc?.cleanup) return;
        this._doc_cleanup_deadline = performance.now() + 3000;
        if (this._doc_cleanup_timer !== null) return;
        const finish = () => {
            const remain = this._doc_cleanup_deadline - performance.now();
            if (remain > 0) {
                this._doc_cleanup_timer = setTimeout(finish, remain);
                return;
            }
            this._doc_cleanup_timer = null;
            // 落点再取当前文档：等待期间可能切过标签，不保留旧文件夹引用
            const active = this._get_active_folder();
            try {
                // cleanup() 返回 Promise，悬空调用在内部取消渲染时会抛 Uncaught
                active?.pdfDoc?.cleanup?.()?.catch?.(() => {});
            } catch (_) {}
        };
        this._doc_cleanup_timer = setTimeout(finish, 3000);
    },

    /**
     * 运动结束的收尾解析（批注画布懒加载的另一半）。
     *
     * 运动期空笔迹页被闸门留在「未初始化」状态（不落 deferred 标记，只登记在
     * _dr_annotation_pending），必须在这里立刻解析，否则要等下一次用户交互。边界：
     *  - 只处理挂起集合里的页：不可见页在离场时已移除，绝不在这里加载；
     *  - 有笔迹的页不在这里同步初始化（那会绕过错峰队列，多页同帧重建 = 可感
     *    卡顿），它们在 _dr_tile_init_queue 里，由 _dr_on_render_resume 的排空接管；
     *  - 打开期预渲染锁未解除时不做（几何为 0，此刻建瓦片只会得到错位内容）。
     *
     * 幂等：解析过的页 is_tiles_initialized 为真，下一次扫描直接跳过。
     */
    _dr_settle_annotation_layers() {
        if (this._open_prerender_locked) return;
        if (this._dr_annotation_motion_active()) return;
        const pending = this._dr_annotation_pending;
        if (!pending || pending.size === 0) return;
        const pages = this.page_manager?.pages_list;
        if (!pages) return;
        // 边遍历边删是安全的（Set 迭代器跳过已删除项，且本循环内不会有新增）：
        // 每帧分配一份快照在滚动热路径上纯属 GC 压力。
        for (const i of pending) {
            const pd = pages[i];
            if (!pd || !pd.is_visible) { pending.delete(i); continue; }
            if (pd.is_tiles_initialized) { pending.delete(i); continue; }
            // 有笔迹页：错峰队列负责（见方法头注释）
            if ((pd.stroke_history?.length || 0) > 0) { pending.delete(i); continue; }
            // 空页只需要图层最终态：不建画布、不申请 backing store。
            // 缓存未就绪时保留登记，下一次扫描重试。
            if (this._dr_resolve_empty_annotation(pd)) pending.delete(i);
        }
    },

    /**
     * 批注层临近预加载的窗口收敛（每次可见性扫描调用，但只在停稳的全量扫描里
     * 真正工作；开发者实验开关关闭时整段不工作，见方法体）。
     *
     * 只碰**有笔迹**的页（判据在 _dr_preload_annotation_layer），空笔迹页永远
     * 不会因预加载而分配画布。窗口以视口中心页为圆心前后各 N 页，数量上限 K。
     *
     * 方向策略：
     *  - 本帧有位移（dir≠0）时只铺方向前方 N 页；反方向已预加载的页在下方
     *    差集里被释放 —— 方向反转时旧侧整体让路，不会两个方向同时铺。
     *  - 静止时两侧交替（前 1、后 1、前 2、后 2），K 截断。
     *
     * 成本：骨架 = TileRenderer + 懒分配网格信息，不栅格化笔迹（那一步留给
     * 页进入视口后的 _init_page_tiles 复用分支）。每帧最多新增 K 页、且集合
     * 已满时零新增；运动期不收敛，避免在建骨架时同步读布局。
     */
    _dr_preload_near_annotation_layers(center, dir) {
        // 开发者实验开关（默认关）：接线在别处，这里只读全局。
        // 关闭时预加载没有任何收益（骨架 = 整页网格 info + 容器写入），已建的
        // 骨架也必须现在收回：只停止新增会让旧骨架永久占着网格与小池。
        // 每次扫描都会调到这里，已经收干净时就别重复写字段（默认关闭是常态）。
        if (window.__devAnnotationPreload !== true) {
            if (this._dr_preload_sig !== null ||
                (this._dr_annotation_preload_set?.size || 0) > 0 ||
                (this._dr_preload_pool?.size || 0) > 0) {
                this._dr_preload_shutdown();
            }
            return;
        }
        // 运动期不收敛窗口（拖拽/滚动/惯性/捏合/翻页动画，判据见
        // _dr_annotation_motion_active）。建骨架要写容器尺寸、建整网格 info，
        // 而行进中每帧都在写 transform；它此前还会在 resize_grid 里同步读布局
        // （get_visible_keys → getBoundingClientRect），一次读就把整帧布局强制
        // 出来。停稳后的第一帧扫描会把窗口一次补齐。visible_only 是运动中的
        // 补扫（缩放/拖拽），同理跳过。
        if (this._dr_annotation_motion_active() || this._dr_scan_visible_only) {
            // 条件解除后同一个窗口必须重跑一遍（不能命中早退签名）。
            this._dr_preload_sig = null;
            return;
        }
        const preload = this._dr_annotation_preload_set;
        const pages = this.page_manager?.pages_list;
        if (!preload || !pages || center < 0 || center >= pages.length) return;
        // 打开期几何为 0（建骨架会得到错位网格）；批注缓存未恢复时笔迹为空，
        // 预加载会把有笔迹页误判成空页。两者都等下一次扫描。
        if (this._open_prerender_locked || !this._cache_ready) {
            // 条件解除后同一个窗口必须重跑一遍（不能命中早退签名）。
            this._dr_preload_sig = null;
            return;
        }

        // 窗口未变化时整段早退：上一轮已对同一个 (center, dir, 页数) 完整收敛，
        // 且预加载集合自那以后没有被外部改动（进入视口的消费、销毁、清空都会
        // 推进 epoch）→ 没有差集可做，也没有目标可补。
        // 每帧扫描都会调用本方法，而绝大多数帧窗口不变，这一段是纯重复工作。
        const sig = center + '|' + dir + '|' + pages.length;
        if (this._dr_preload_sig === sig &&
            this._dr_preload_sig_epoch === (this._dr_preload_epoch || 0)) {
            return;
        }

        const span = ANNOTATION_PRELOAD_SPAN;
        const max = ANNOTATION_PRELOAD_MAX;
        const forward = dir !== 0 ? (dir > 0 ? 1 : -1) : 1;
        // 实例级复用数组：每帧 new 一次 targets/快照在 120–240Hz 的扫描里是纯 GC 压力。
        const targets = this._dr_preload_targets || (this._dr_preload_targets = []);
        targets.length = 0;
        for (let d = 1; d <= span; d++) {
            const i = center + forward * d;
            if (i >= 0 && i < pages.length) targets.push(i);
        }
        if (dir === 0) {
            for (let d = 1; d <= span; d++) {
                const i = center - forward * d;
                if (i >= 0 && i < pages.length) targets.push(i);
            }
        }

        // 让路与补位交错：每释放一页就立刻按优先级补位。最终集合与「先全部
        // 释放再补」是同一个固定点，但小池命中发生在旧侧入池之前 —— 池恰好
        // 装着「下一次反转要用的那侧」时，不会被刚释放的页挤掉。
        this._dr_preload_cursor = 0;
        const scratch = this._dr_preload_scratch || (this._dr_preload_scratch = []);
        scratch.length = 0;
        for (const i of preload) scratch.push(i);
        let released = 0;
        while (true) {
            while (this._dr_preload_cursor < targets.length) {
                if (preload.size >= max) break;
                const i = targets[this._dr_preload_cursor++];
                if (preload.has(i)) continue;
                if (this._dr_preload_annotation_layer(i)) preload.add(i);
            }
            if (released >= scratch.length) break;
            const i = scratch[released++];
            if (targets.includes(i)) continue;
            if (pages[i]?.is_visible) continue;
            this._dr_release_preloaded_annotation(i);
        }

        this._dr_preload_sig = sig;
        this._dr_preload_sig_epoch = this._dr_preload_epoch || 0;
    },

    /**
     * 预加载骨架小池（page_index → { renderer, w, h }，最多 K 条）。
     *
     * 为什么池化：骨架是纯网格元数据（懒分配，全部 tile 无 canvas）。方向反转时
     * 旧侧整体让路，下一次反转回来又要按相同页尺寸重建同一张 88 格网格。池里只存
     * 「已从页上摘除」的空骨架 —— 语义上旧侧已经让路（页上 tile_renderer 为 null、
     * 标志复位、集合摘除），对象留给同页复用。
     *
     * 上限 K：与并发骨架数同一个常数，最坏多占 K 份空网格元数据（零 backing store）。
     * 池按 page_index 保留：只有回到同一页才命中；尺寸不一致时当场销毁（旧网格
     * 绝不能用于新尺寸，否则批注按旧网格落块）。
     */
    _dr_preload_pool_take(page_index, page_data) {
        const pool = this._dr_preload_pool;
        if (!pool || pool.size === 0) return false;
        const entry = pool.get(page_index);
        if (!entry) return false;
        pool.delete(page_index);
        const el = page_data.page_element;
        const w = Math.round(parseFloat(el?.style?.width) || el?.clientWidth || 800);
        const h = Math.round(parseFloat(el?.style?.height) || el?.clientHeight ||
            (w / this._get_page_aspect(page_data)));
        const renderer = entry.renderer;
        if (entry.w !== w || entry.h !== h ||
            typeof renderer.rebase_preload !== 'function' ||
            !renderer.rebase_preload({
                strokeHistoryRef: page_data.stroke_history,
                getVisibleRect: () => this._get_page_visible_rect(page_index),
                wrapper: page_data._tiles_container,
                canvasW: w,
                canvasH: h,
                scale: this.dr_scale || 1,
            })) {
            renderer.destroy();
            return false;
        }
        page_data.tile_renderer = renderer;
        page_data._dr_annotation_preloaded = true;
        page_data._dr_preload_grid_w = w;
        page_data._dr_preload_grid_h = h;
        return true;
    },

    /** 骨架进池（见 _dr_preload_pool_take）。从页上摘除的动作在这里完成。 */
    _dr_preload_pool_put(page_index, page_data) {
        const renderer = page_data.tile_renderer;
        const w = page_data._dr_preload_grid_w;
        const h = page_data._dr_preload_grid_h;
        // 先摘除：页状态与集合都回到「未预加载」，让路的语义与直接销毁时逐项一致。
        page_data.tile_renderer = null;
        page_data._dr_annotation_preloaded = false;
        page_data._dr_preload_grid_w = 0;
        page_data._dr_preload_grid_h = 0;
        this._dr_annotation_preload_set?.delete(page_index);
        this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
        const pool = this._dr_preload_pool;
        // 只有「零内容」的骨架能换页/回池：任何一块有 canvas 都意味着它已参与
        // 过真实渲染，像素不能随对象搬走。
        const empty = renderer && renderer.tileInfos &&
            renderer.tileInfos.every((info) => !info.canvas);
        if (!renderer || !pool || !w || !h || !empty ||
            typeof renderer.rebase_preload !== 'function') {
            renderer?.destroy?.();
            return;
        }
        const prev = pool.get(page_index);
        if (prev) {
            pool.delete(page_index);
            prev.renderer.destroy();
        }
        // 不占已卸载页的 DOM：容器引用由下一次 take 重新绑定。
        renderer._wrapper = null;
        pool.set(page_index, { renderer, w, h });
        while (pool.size > ANNOTATION_PRELOAD_MAX) {
            const oldest = pool.keys().next().value;
            pool.get(oldest).renderer.destroy();
            pool.delete(oldest);
        }
    },

    /** 关文档/切标签时连同骨架池一起释放。 */
    _dr_preload_pool_clear() {
        const pool = this._dr_preload_pool;
        if (!pool || pool.size === 0) return;
        for (const entry of pool.values()) entry.renderer.destroy();
        pool.clear();
    },

    /**
     * 开发者实验开关关闭时的收回：骨架全部销毁、小池清空、窗口签名复位。
     *
     * 不能走 _dr_preload_pool_put：小池只服务于「下一次预加载」，开关关着就没有
     * 下一次，入池等于把空网格永久挂住。这里与关文档同一口径地销毁。
     */
    _dr_preload_shutdown() {
        const preload = this._dr_annotation_preload_set;
        if (preload && preload.size > 0) {
            const pages = this.page_manager?.pages_list;
            for (const i of [...preload]) {
                if (pages?.[i]?._dr_annotation_preloaded) this._destroy_page_tiles(i);
            }
            preload.clear();
        }
        this._dr_preload_pool_clear();
        this._dr_preload_sig = null;
        this._dr_preload_sig_epoch = -1;
    },

    /** 主动预加载 keep_distance 范围内的图片（避免滚动到时白屏） */
    _preload_nearby_images(active_page) {
        if (active_page < 0) return;
        const pages = this.page_manager.pages_list;
        const start = Math.max(0, active_page - this._image_keep_distance);
        const end = Math.min(pages.length - 1, active_page + this._image_keep_distance);

        for (let i = start; i <= end; i++) {
            if (i === active_page) continue;
            const pd = pages[i];
            if (!pd || pd.is_virtualized) continue;

            const img = pd._img_el;
            if (img && !img.hasAttribute('src') && img.dataset.src) {
                img.src = img.dataset.src;
            }

            // PDF 页面不在这里加载：_load_pdf_page 对 pdfjs 页会以「可见页」身份
            // 紧急栅格化（worker 队首），而该页此刻并不在视口，提交时会被
            // `!is_visible && !is_prerender` 整帧丢弃——打开文档一圈 ±keep_distance
            // 的页全部白栅格化一遍，还插到真正可见页请求前面。
            // 离屏页统一交给 _schedule_prerender / 紧急预渲染泵（is_prerender=true，
            // 结果会进位图缓存），这里只负责图片页。
            //
            // 条件顺序即短路顺序：loaded 的页 _load_pdf_page 自身也会立即返回，
            // 先判它意味着纯 PDF 文档（页都已初始化）整段不触碰 render_mode。
            if (!pd.loaded && this.folder_index >= 0 && pd.render_mode !== 'pdfjs') {
                this._load_pdf_page(i);
            }
        }
    },

    // ====== 预渲染调度 ======

    /** 预渲染候选判据（窗口内单页）：可见/在途/已卸载/无 DOM/已达标/方向后方一律跳过 */
    _prerender_candidate_ok(i) {
        const pd = this.page_manager.pages_list[i];
        if (!pd || pd.is_visible || pd.pdf_render_promise) return false;
        // 已虚拟化卸载的页不预渲染：主动重建（挂载→渲染）会被
        // _cleanup_hidden_page_gpu 再次卸载，快滑期间形成每页多次的
        // mount/unmount 循环（实测 40 页文档下滑一次 ~320 次无效挂载）。
        // 滚回需要时由位图缓存快速回贴兜底，无需提前重建。
        if (pd.is_virtualized || !pd.page_element) return false;
        // 已渲染达标（或密度更高）的页不重复预渲染
        if (this._prerender_already_adequate(i, pd)) return false;
        // 已滚离视口（滚动方向后方）的页不预渲染：用户经过时已渲染过，
        // 此处重渲染的成果只会被随后的虚拟化清掉。方向未知时放行
        //（此时队列多来自静态 idle 补扫，无方向性浪费）。
        const dir = this._dr_scroll_dir || 0;
        if (dir > 0 && i < this.active_page_index) return false;
        if (dir < 0 && i > this.active_page_index) return false;
        return true;
    },

    /** page_indices 由扫描循环按页序 push（升序）；二分确认 idx 真在窗口里
     *  ——窗口可能因零尺寸页/缺页而不连续，不能只靠首尾边界。 */
    _prerender_window_has(arr, idx) {
        let l = 0, r = arr.length - 1;
        while (l <= r) {
            const m = (l + r) >> 1;
            const v = arr[m];
            if (v === idx) return true;
            if (v < idx) l = m + 1; else r = m - 1;
        }
        return false;
    },

    /** 调度预渲染任务（按距离排序，使用 requestIdleCallback 或 rAF） */
    _schedule_prerender(page_indices, active_page) {
        // 预渲染总闸（开发者开关 / 翻页分级窗口 stage 3），见 flip-window.js。
        if (this._prerender_allowed?.() === false) return;
        // 缩放停靠中不派发整页预渲染（2026-12）：缩放期间目标尺寸每帧都在变，
        // 此刻排出去的整页预渲染几乎必然在完成前过期（探针：9 次派发只完成
        // 2 次，画布抖动 +26.5MB）。缩放结束的批量刷新会重新扫描并调度，
        // 按距离排序天然先 ±2 页，不丢任何页、也不改变最终可见结果。
        if (this._dr_is_zooming) return;
        // 连点翻页期间同样不派发：目标每按一次就移动，刚排出的窗口立即过期，
        // 还要和「用户正要看的那一页」抢渲染线程。与 _prerender_for_navigation
        // 的连点屏蔽是同一条决策；停手后（260ms 窗口过期）的收尾扫描会重算。
        // （flip-perf-probe 实测：放开后 raster_page 59→69，重复栅格化更多。）
        if (this._dr_flipping_rapidly()) return;
        // 连续运动（拖拽/惯性/滚轮/捏合）期间同样不派发整页预渲染：运动扫描每
        // 33ms 就重填一次队列，而每个 _prerender_page 又会被挂载窗口
        // （_mount_allowed_offscreen）与渲染入口的运动门控（_dr_motion_active）
        // 整片丢回。运动期的机制是紧急预渲染泵（只做前缘低清占位）；停手后的
        // 权威补扫（_dr_on_render_resume → _check_page_visibility）会重新调度。
        if (this._dr_motion_active?.() === true) return;
        // 队列深度：与档位的预渲染窗口同源（prerender_urgent_span：low 10 / balanced 16
        // / high 22），**不要**写死一个小常数。
        // 曾经写死 5，而预渲染窗口是 prerender_distance 屏（balanced=10 屏）——
        // 窗口内 90% 的页进不了队列，只能等用户快滑到了才现场栅格化。扫描件
        // （每页一张 DCTDecode JPEG）那种页的耗时几乎全在解码上，表现就是
        // 「滑到才加载、滑到就白一下」。队列填满窗口后，翻页/快滑的落点早已就绪。
        // 上限仍由渲染线程宿主的 _prerender_queue_max（6）兜底，不会无限堆积。
        const queue_max = Math.max(5, this._prerender_urgent_span || 8);
        // 按距离从近到远向外收集，收满 queue_max 立即停止：旧实现对整个窗口
        // filter（每页一次 _prerender_already_adequate → DPR 计算）再 sort，
        // 缩到 0.25x 时窗口上百页 = 每帧上百次纯计算 + 排序 + 两次数组分配。
        // 向外推进（同距离先小页）与旧「稳定 sort by |i-active|」的产出逐项一致。
        const sorted = [];
        const lo = page_indices[0];
        const hi = page_indices[page_indices.length - 1];
        const push = (idx) => {
            if (idx < lo || idx > hi) return;
            if (!this._prerender_window_has(page_indices, idx)) return;
            if (this._prerender_candidate_ok(idx)) sorted.push(idx);
        };
        for (let d = 0; sorted.length < queue_max
            && (active_page - d >= lo || active_page + d <= hi); d++) {
            if (d === 0) push(active_page);
            else {
                push(active_page - d);
                if (sorted.length < queue_max) push(active_page + d);
            }
        }
        this._prerender_queue = sorted;

        // 如果没有正在预渲染的任务，启动预渲染
        if (!this._is_prerendering && this._prerender_queue.length > 0) {
            this._process_prerender_queue();
        }
    },

    /**
     * 该页的预渲染位图是否放得进预渲染字节份额。
     * 单页超过整个份额（4K 整页 ≈78MB > 48MB）时，一张就占满预算、最多复用
     * 一次，期望收益 ≤ 成本，还会驱逐更值钱的回访页 —— 各预渲染派发点统一据此收敛。
     */
    _prerender_fits_budget(page_index) {
        const budget = this._prerender_byte_budget();
        if (!Number.isFinite(budget)) return true;
        const bytes = this._estimate_page_bitmap_bytes(
            page_index, this.page_manager.pages_list[page_index], true);
        return !(bytes > budget);
    },

    /** 处理预渲染队列（使用 requestIdleCallback 避免阻塞主线程） */
    _process_prerender_queue() {
        // 总闸关闭（开发者开关 / 翻页窗口未到 stage 3）：保留队列、停止消费；
        // 恢复时由 stage 3 / _dr_on_prerender_switch 重新驱动。
        if (this._prerender_allowed?.() === false) {
            this._is_prerendering = false;
            return;
        }
        if (this._prerender_queue.length === 0 || !this._prerender_enabled) {
            this._is_prerendering = false;
            return;
        }
        // 4K：单页位图超过整个预渲染份额（见 _prerender_fits_budget）。一张就
        // 吃掉全部预算、复用至多一次，却会驱逐更可能被再打开的回访页 →
        // 整段队列不再消费。1080p 单页 ≈20MB 远小于份额，此判定恒放行，
        // 行为与旧实现逐项一致。
        if (!this._prerender_fits_budget(this._prerender_queue[0])) {
            this._prerender_queue = [];
            this._is_prerendering = false;
            return;
        }

        this._is_prerendering = true;

        const process_next = () => {
            if (this._prerender_queue.length === 0 || !this._prerender_enabled) {
                this._is_prerendering = false;
                return;
            }

            const page_index = this._prerender_queue.shift();
            const page_data = this.page_manager.pages_list[page_index];

            // 如果页面已可见或正在渲染，跳过
            if (!page_data || page_data.is_visible || page_data.pdf_render_promise) {
                this._process_prerender_queue();
                return;
            }

            // 使用 requestIdleCallback 在空闲时预渲染
            const prerender_fn = () => {
                if (this._dr_is_zooming) {
                    this._is_prerendering = false;
                    return;
                }
                this._prerender_page(page_index).then(() => {
                    // 继续处理下一个
                    this._process_prerender_queue();
                }).catch((err) => {
                    // 预渲染被取消（页面转为可见、被 force 渲染接管）是预期路径：
                    // 必须捕获并继续驱动队列，否则既抛 Uncaught 又会让队列永久卡死
                    if (err?.name !== 'RenderingCancelledException') {
                        console.warn('[document_reader] 预渲染失败:', err);
                    }
                    this._process_prerender_queue();
                });
            };

            if (this._idle_batch_left > 0 &&
                performance.now() < (this._idle_batch_until || 0)) {
                // 同一个 idle 回调里继续消费：旧实现每页申请一个 idle 回调
                // （rIC + timeout 记账），队列 16 页就是 16 个回调。一次空闲里
                // 连做几页（受下面 rIC 的 deadline 语义约束的是单页栅格化本身，
                // 它跑在渲染线程上）不改变顺序，只减少回调开销。
                this._idle_batch_left--;
                prerender_fn();
                return;
            }
            if (window.requestIdleCallback) {
                window.requestIdleCallback((deadline) => {
                    // 用 deadline 而不是固定「连做 3 页」：单页成本随分辨率与
                    // 文档复杂度变化，固定 2 在 8K 下会把三块整页提交拼成一个
                    // 数秒回调（LoAF 实测 1.7~4.8s），在轻文档上又做得太少。
                    // 留 4ms 收尾余量，剩余时间才继续批处理。
                    const remain = deadline && typeof deadline.timeRemaining === 'function'
                        ? Math.max(0, deadline.timeRemaining() - 4)
                        : 16;   // 没有 deadline 的旧环境：按一帧预算保守处理
                    this._idle_batch_until = performance.now() + remain;
                    this._idle_batch_left = 2;
                    prerender_fn();
                }, { timeout: 1000 });
            } else {
                // 降级：使用 setTimeout
                setTimeout(prerender_fn, 50);
            }
        };

        process_next();
    },

    /** 预渲染单个页面（PDF 渲染 / 图片预加载）
     *  @param {boolean} skip_mount_gate - 翻页邻页专用：目标邻域已由调用方在冲量里
     *   显式挂载并校验过 wrapper_keep 窗口，不能再被「连续移动窗口」挡下——
     *   那道门是为滚动路径设计的，翻页前若刚滑过一次，100ms 窗口未到期会
     *   把翻页预渲染整片挡掉，正是「翻页后短暂空白」的成因。默认 false，
     *   idle 队列 / 紧急泵等其余调用点行为不变。 */
    async _prerender_page(page_index, skip_mount_gate = false) {
        // 总闸（开发者开关 / 翻页分级窗口）：不进入任何预渲染状态机。
        if (this._prerender_allowed?.() === false) return;
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.is_visible || page_data.pdf_render_promise) return;

        // 已虚拟化/已滚离的页不预渲染（理由同 _schedule_prerender 的过滤）：
        // 重建成果会被虚拟化清理再次卸载，形成 mount/unmount 循环
        if (page_data.is_virtualized) return;
        if (this._dom_virtualize() && !this._in_mount_window(page_index)) return;
        // 滑动期不挂视口外的页：现场建 DOM 正是滑动卡顿的主源，等停手 100ms 再追平
        if (!skip_mount_gate && !this._mount_allowed_offscreen(page_index)) return;
        // 已有不低于预渲染目标的成图：重复派发只会空转一轮守卫判定
        if (this._prerender_already_adequate(page_index, page_data)) return;

        // 确保页面 DOM 已创建：虚拟化下须先建外层包裹（page_element），
        // 否则 _render_pdf_page_direct 会因 page_element 为 null 直接 return（白预渲染）
        if (this._dom_virtualize()) this._ensure_page_element(page_index);
        this._ensure_page_runtime_dom(page_index);

        // 串行闸门（LD-04）：翻页邻域一次覆盖 ±10 = 20 页，dispatch 同帧全部起跑。
        // 每个 _render_pdf_page_direct 在第一个 await 之前就同步申请一块按目标 DPR
        // 分配的显示画布（4K 下每页数十 MB），20 块压在同一帧就是一次显存/内存尖峰；
        // 而宿主本来就把预渲染在途限到 1，实际栅格化仍是逐个执行。闸门只包住
        // 「进入渲染」这一段：总量与顺序不变，尖峰从 20 页摊成 1 页。FIFO 保证
        // 先来先渲染（与旧的实际执行顺序一致），finally 释放，取消也不会焊死。
        //
        // 关文档时 _cancel_prerender 会 _dr_prerender_reset()：一次永不 resolve 的
        // 渲染不能让后续预渲染永久排队。代号（gen）用来让 reset 之前持有者的迟到
        // 释放变成空操作，不会误把新持有者的闸门打开。
        const gen = await this._dr_prerender_acquire();
        try {
            // 等闸门期间状态可能已变（闸门一次只放一页，4K 下前一页可达数百 ms）。
            // 不复查就以 is_prerender=true 进入渲染入口：
            //  - 页已可见：新调用会把 pdf_render_seq 前移，正在栅格化的可见页结果
            //    在提交时被判过期丢弃；若可见页刚画完，预渲染还会用低一档的
            //    邻页密度覆盖它（预渲染分支不享受活动页余量），表现为闪一下变糊；
            //  - 页已有在途承诺：入口的 promise 守卫本就返回旧承诺，这次预渲染
            //    只是白占闸门；
            //  - 页已达标/已卸载/滚出挂载窗口：同 _schedule_prerender 的过滤理由。
            if (page_data.is_visible || page_data.pdf_render_promise) return;
            if (page_data.is_virtualized || !page_data.page_element) return;
            if (this._dom_virtualize() && !this._in_mount_window(page_index)) return;
            if (this._prerender_already_adequate(page_index, page_data)) return;
            // 如果是 PDF 页面，提前渲染
            if (page_data.render_mode === 'pdfjs') {
                // 与 _load_pdf_page 对 pdfjs 页的语义一致（loaded = 页已初始化）：
                // 预渲染已建好完整页 DOM 与背景画布，必须让 _cleanup_hidden_page_gpu 的
                // 虚拟化/卸载判据覆盖它。否则它永远不会被回收（从未成为可见页、也没有
                // image_url），整页画布常驻到关闭文档。置位后远离窗口时照常 virtualize /
                // unmount，成图仍由位图缓存与回贴快速路径保留。
                page_data.loaded = true;
                await this._render_pdf_page_direct(page_index, false, true);
            } else {
                // 图片页面：预加载图片（不初始化 tiles，留给 _on_page_visible 处理）
                const img = page_data._img_el;
                if (img && !img.hasAttribute('src') && img.dataset.src) {
                    img.src = img.dataset.src;
                }
            }
        } finally {
            this._dr_prerender_release(gen);
        }
    },

    /** 预渲染串行闸门：拿到「进入渲染」的许可（前一个持有者释放后 resolve）。
     *  resolve 值是本次持有者的代号；reset 之后旧持有者的释放按代号作废。 */
    _dr_prerender_acquire() {
        const gate = this._dr_prerender_gate
            || (this._dr_prerender_gate = { busy: false, waiters: [], gen: 0 });
        if (!gate.busy) {
            gate.busy = true;
            return Promise.resolve(gate.gen);
        }
        // 严格上限：等待链只装「已派发但还没轮到」的投机预渲染。超过上限按
        // 取消语义拒绝（调用方全部 catch），见 PRERENDER_GATE_MAX_WAITERS。
        const max = this._dr_prerender_waiters_max ?? PRERENDER_GATE_MAX_WAITERS;
        if (gate.waiters.length >= max) {
            const err = new Error('prerender gate full');
            err.name = 'RenderingCancelledException';
            return Promise.reject(err);
        }
        return new Promise((resolve, reject) => gate.waiters.push({ resolve, reject }));
    },

    /** 释放闸门：直接把许可交给下一个等待者（保持 busy），无人等待才置闲。 */
    _dr_prerender_release(gen) {
        const gate = this._dr_prerender_gate;
        if (!gate || gen !== gate.gen) return;   // reset 之前持有者的迟到释放：作废
        const next = gate.waiters.shift();
        if (next) next.resolve(gen);
        else gate.busy = false;
    },

    /**
     * 复位闸门（关文档/销毁）：拒绝所有等待者并让下一次预渲染立刻可进入。
     * 不这样做的话，一个永不 resolve 的渲染会让闸门永久 busy，
     * 之后每次预渲染都挂在等待链上（关掉的文档不再有渲染来唤醒它们）。
     * 拒绝而不是 resolve：等待者此时已无页可渲染，继续进入只会空转；
     * 拒绝值按取消语义（RenderingCancelledException），调用方的 catch 都已存在。
     */
    _dr_prerender_reset() {
        const gate = this._dr_prerender_gate;
        if (!gate) return;
        gate.gen++;
        gate.busy = false;
        const waiters = gate.waiters.splice(0);
        for (const w of waiters) {
            const err = new Error('prerender cancelled');
            err.name = 'RenderingCancelledException';
            w.reject(err);
        }
    },

    /** 预渲染字节预算：位图缓存的一半（另一半留给可见页与回访页）。
     *  预算未知（未跑 apply_perf_tier / 测试桩）时返回 Infinity，保持旧行为。 */
    _prerender_byte_budget() {
        const cache = this._bitmap_cache_max_bytes || 0;
        if (!(cache > 0)) return Infinity;
        return Math.floor(cache * PRERENDER_CACHE_SHARE);
    },

    /**
     * 估算一页按目标参数栅格化后的位图字节（w*h*4，与 _bitmap_cache_put 的记账
     * 口径一致）。估不出来（无页盒/测试桩）返回 0 = 不参与预算，绝不因此少渲染。
     */
    _estimate_page_bitmap_bytes(page_index, page_data, is_prerender) {
        try {
            if (!page_data?.page_element?.style) return 0;
            const want = this._pdf_desired_render_params(page_index, page_data, is_prerender);
            const w = Math.ceil((want?.css_w || 0) * (want?.target_dpr || 0));
            if (!(w > 0)) return 0;
            const aspect = this._get_page_aspect(page_data) || 0.70710678;
            return w * Math.ceil(w / aspect) * 4;
        } catch (_) {
            return 0;
        }
    },

    /** 翻页时预渲染前后 10 页，翻到即上屏（不等翻页才渲染）
     *
     * 历史：窗口曾是 ±1，理由是避免一次翻页连带 6 次整页栅格化、163MB 位图、
     * ~26 帧提交尾巴（2026-10-02 实测）。但代价是翻到邻页/远页时经常还是
     * 白屏或模糊 —— 产品要求改为「前后 10 页直接就绪、翻页零等待」，
     * 用内存换响应速度。渲染线程宿主仍以 _prerender_queue_max 限制在途数量，
     * 不会一口气派发 20 页。
     *
     * 这些页在 _pdf_desired_render_params 的预渲染分支里按全量 DPR 栅格化
     * （dist <= NAV_PRERENDER_DISTANCE），翻到时无需再升清一次。 */
    _prerender_for_navigation(target_index) {
        if (!this._prerender_enabled) return;
        // 总闸：开发者开关关闭 / 翻页分级窗口未到 stage 3 时整段不派发。
        if (this._prerender_nav_allowed?.() === false) return;
        // 连点期间不预渲染：翻页是每帧一次的目标移动，预渲染每翻一次就换一批
        // （上一批刚排队就被下一次取消），而位图缓存只装得下最近几页，成果在
        // 到达前必然被驱逐。此时唯一真正需要的是目标页自己的渲染，它由
        // _on_page_visible 立即派发（worker 里可见页还优先于预渲染）。
        // 停手 260ms 后 _dr_flipping_rapidly() 归假，落点补扫与常规预渲染接管
        // 邻域；与紧急预渲染泵连点期屏蔽是同一条理由（见 _check_page_visibility）。
        if (this._dr_flipping_rapidly()) return;
        const pages = this.page_manager.pages_list;
        const prerender_indices = [];

        // 预渲染新页前后各 10 页：翻页后立刻补齐窗口，下次翻页时目标页已就绪
        for (let offset = -NAV_PRERENDER_DISTANCE; offset <= NAV_PRERENDER_DISTANCE; offset++) {
            const idx = target_index + offset;
            if (idx >= 0 && idx < pages.length && idx !== this.active_page_index) {
                const pd = pages[idx];
                if (pd && !pd.is_visible && !pd.pdf_render_promise) {
                    // DOM 预挂载（翻页语义专有，勿删）：
                    // _schedule_prerender 的过滤条件是 `pd.is_virtualized ||
                    // !pd.page_element → 丢弃`，理由是「主动重建的页会被随后的
                    // 虚拟化清理再次卸载，形成 mount/unmount 循环」。该理由只对
                    // **滚动中**成立——滚动方向的 DOM 预挂载由紧急预渲染泵按
                    // 1 页/帧推进，而泵仅在 moving 时运转。
                    // 程序化翻页是单帧冲量：moving 只在那一帧为真，泵来不及
                    // 把目标邻域挂上，于是 p24~p34 全部因「无 DOM」被过滤掉
                    // （实测跳转到远页：13 次 _render_pdf_page_direct 里只有
                    // 2 次真正派发，p31~p35 一个都没预渲染）——跳转之后紧接着
                    // 的下一页必然重新栅格化，正是「翻页有明显延迟」的来源。
                    //
                    // 这里显式挂载是安全的：目标邻域落在 wrapper_keep 窗口内，
                    // _recycle_execute('unmount') 的卸载判据同为该窗口，
                    // 挂载后不会被回收；且本次是冲量（无手势暂停），泵不会
                    // 与本处形成对抗抖动。
                    //
                    // 窗口基准必须用 target_index 而非 active_page_index：
                    // 远跳时 _check_page_visibility 的「远跳两样本确认」会让
                    // active_page_index 滞后一帧（本函数正是紧跟在其后调用），
                    // 用旧 active 量距会把目标邻域整片判到窗口外，远跳后预渲染
                    // 覆盖仍然为零——正是要修的那个症状本身。
                    if (this._dom_virtualize() && !pd.page_element && this._zoom_wrapper &&
                        Math.abs(idx - target_index) <= this._wrapper_keep_distance) {
                        this._ensure_page_element(idx);
                    }
                    prerender_indices.push(idx);
                }
            }
        }

        // 换目标：上一批 ±10 的排队预渲染已过期，清掉避免跨翻页不断积压；
        // 正文请求不受影响（cancel_queued_prerenders 只剔除 is_prerender 项）。
        // 例外：当前**可见**页的排队预渲染不能取消——可见页的写入者可能正是它
        // （_on_page_visible 在已有在途承诺且参数一致时不再另派），取消后这一页
        // 就变成「可见、空白、无写入者」，要等下一次扫描才恢复。
        // 可见集取扫描维护的 _dr_prev_visible（动画期是并集，再按 is_visible 收敛），
        // 不遍历全文档：翻页是热路径，O(页数) 的循环在长文档上纯属浪费。
        {
            this._dr_cancel_queued_prerenders_keep_visible?.();
        }

        if (prerender_indices.length === 0) return;

        // 字节预算内选页（K4-10）：按距离由近到远、同距离先前向，选到预算用完为止。
        // 只决定「哪些页真的去栅格化」，±10 窗口本身与派发顺序都不变（下面仍按
        // prerender_indices 的页序派发）。估不出字节（测试桩）时 budget=Infinity，
        // 全部选中，行为与旧版完全一致。
        // 为什么必须按预算而不是纯条数：预渲染成果全部进同一个位图缓存，4K 下
        // 21 页 ≈724MiB > 96MiB，多栅格化的每一页都在驱逐另一页（包括刚离场的
        // 回访页），用户到达时反而几乎无页可命中。
        const budget = this._prerender_byte_budget();
        // L1 的硬上限（不是份额）：单页例外只能在整块缓存装得下时使用。
        const cache_bytes = this._bitmap_cache_max_bytes || 0;
        const selected = new Set();
        if (Number.isFinite(budget)) {
            const in_window = new Set(prerender_indices);
            // 方向优先：前进先选 +d，后退先选 -d（最近页在翻页方向上）。
            const dir = this._dr_nav_dir === -1 ? -1 : 1;
            let used = 0, done = false;
            for (let d = 0; d <= NAV_PRERENDER_DISTANCE && !done; d++) {
                for (const idx of (d === 0 ? [target_index] : [target_index + dir * d, target_index - dir * d])) {
                    if (!in_window.has(idx)) continue;
                    const bytes = this._estimate_page_bitmap_bytes(idx, this.page_manager.pages_list[idx], true);
                    // 单页就超过整个份额：份额是「多页常驻」的软分配，不是硬上限。
                    // 4K 整页（≈78MiB）> balanced 份额（48MiB）时，若照旧跳过，
                    // 整个 ±10 窗口一页都选不中（预取机制在 4K 上等于不存在），
                    // 每次翻页都只能现场整页栅格化（4K 实测 2.4–4.9 s）。
                    // 允许**恰好一页**超份额：它正是用户即将翻到的页；L1 的硬上限
                    // 仍未突破（下面的 bytes <= cache_bytes），代价只是窗口内其余
                    // 投机页被挤出 L1。
                    if (bytes > budget) {
                        if (selected.size === 0 && bytes <= cache_bytes) {
                            selected.add(idx);
                            used += bytes;
                        }
                        continue;
                    }
                    // 最近的一页无条件派发：预算再紧也要保证翻页有一个就绪邻页
                    if (selected.size > 0 && used + bytes > budget) { done = true; break; }
                    selected.add(idx);
                    used += bytes;
                }
            }
        } else {
            for (const idx of prerender_indices) selected.add(idx);
        }

        // rAF 而非 rIC（2026-11-21）：_schedule_prerender 用 requestIdleCallback
        // （timeout 1000ms）派发，但连点翻页本身在持续写 transform + 回贴提交，
        // 浏览器几乎没有 idle 期——回调要等到 1000ms 超时才跑，那时用户早已
        // 翻过好几页，预渲染全成废工；紧接着翻到目标页又得现场栅格化，正是
        // 「翻页卡顿」的直接来源。这里 ±1 最多两页，按 rAF 派发（下一个合成帧
        // 前必执行），使邻页在用户真正翻到之前就绪。
        // 不复用 _prerender_queue：那是有方向过滤 + 长度上限的通用队列，
        // 翻页邻域已在此处显式判定，且 _prerender_page 自带 in-flight /
        // 虚拟化 / 挂载窗口 / 已达标四重守卫，重复入队反而摊薄目标页带宽。
        //
        // 20 页同帧起跑的突发由 _prerender_page 内部的串行闸门收口（见那里）：
        // 每个 _render_pdf_page_direct 都会在第一个 await 之前同步申请一块按目标
        // DPR 分配的显示画布，4K 下每页数十 MB，尖峰不该压在同一帧。
        // 派发顺序按「距目标页由近到远」：渲染线程的预取队列有长度上限
        // （_prerender_queue_max），先派发的先入队；队列超限时宿主按距离保留
        // 最近的页、淘汰最远的排队项。旧实现按页序升序派发，等于把最近的邻页
        // 排在队尾最先被淘汰。集合不变，只改顺序；同距离仍是先小页（稳定排序
        // 保留原升序）。
        prerender_indices.sort((a, b) =>
            Math.abs(a - target_index) - Math.abs(b - target_index));
        const dispatch = () => {
            if (!this.is_open || !this._prerender_enabled) return;
            if (this._prerender_nav_allowed?.() === false) return;
            for (const idx of prerender_indices) {
                if (!selected.has(idx)) continue;
                const pd = this.page_manager.pages_list[idx];
                if (!pd || pd.is_visible || pd.pdf_render_promise) continue;
                // 已有不低预渲染目标的成图：_prerender_page 入口第一件事就是同样的
                // 判定并原样早退（flip 探针实测 51 次派发里 12 次空转）。在这里跳过
                // 与调用后早退逐项等价，但省掉一次派发记账与一次闸门等待。
                // 必须在 selected 之后判：窗口/预算的分配保持原样，否则更远的页
                // 会顶上空出的预算槽（实测低清帧 22→30）。
                if (this._prerender_already_adequate(idx, pd)) continue;
                // 邻域已在本方法里显式挂载并校验过 wrapper_keep 窗口，
                // 不能再被「连续移动窗口」挡下（那道门为滚动设计）：
                // 翻页前若刚滑过一次，100ms 未到期会挡掉整片翻页预渲染。
                Promise.resolve(this._prerender_page(idx, true)).catch(() => {});
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(dispatch);
        } else {
            this._schedule_prerender(prerender_indices, target_index);
        }
    },

    /**
     * 该页是否已有不低于预渲染目标的成图（预渲染调度去重判据）。
     * 渲染完成后 pdf_render_promise 会被 finally 清空，「无在途承诺」
     * 不能推出「没渲染过」——泵/队列若不加此判据，每帧都会把已渲染页
     * 重新捞出来空转一轮（虚拟化过的页更会引发重渲染循环）。
     */
    _prerender_already_adequate(page_index, page_data) {
        if (!page_data.page_element) return false;
        // 提交挂起中（手势期）：成图已在路上，回贴时才写守卫参数
        if (page_data._dr_commit_pending) return true;
        if (!(page_data.pdf_render_css_width > 0)) return false;
        const want = this._pdf_desired_render_params(page_index, page_data, true);
        return page_data.pdf_render_css_width === want.css_w &&
            (page_data.pdf_render_dpr || 0) >= want.target_dpr - 0.001;
    },

    /** 取消所有预渲染任务 */
    _cancel_prerender() {
        this._prerender_queue = [];
        this._is_prerendering = false;
        this._idle_batch_left = 0;
        this._idle_batch_until = 0;
        if (this._dr_blank_sweep_timer) {
            clearTimeout(this._dr_blank_sweep_timer);
            this._dr_blank_sweep_timer = null;
        }
        this._dr_stop_prerender_pump();
        // 关文档：离屏 idle 换帧的标记一并作废（它不持有位图，位图归位图缓存，
        // 关闭时由 _bitmap_cache_clear 统一释放；跨文档的旧标记只会指向已销毁的页）
        this._idle_canvas_swaps?.clear();
        // 关文档：在途预渲染的闸门可能永远等不到释放（渲染被取消/永不 resolve），
        // 必须拒绝等待者并复位，否则下一次打开文档的预渲染全部永久排队。
        this._dr_prerender_reset();
    },

    // ====== 紧急预渲染泵（滚动方向前瞻，rAF 驱动，无感知懒加载核心） ======

    /** 启动紧急预渲染泵（幂等） */
    _dr_start_prerender_pump() {
        if (this._dr_prerender_pumping || !this._prerender_enabled || this._open_prerender_locked) return;
        if (this._prerender_allowed?.() === false) return;
        this._dr_prerender_pumping = true;
        this._dr_pump_last_dispatch_t = 0;   // P0-2：新泵会话首次派发立即（前缘优先）
        this._dr_prerender_pump_tick();
    },

    /**
     * 紧急泵的前瞻页数：按「屏」换算，而不是直接取页数。
     *
     * `_prerender_urgent_span` 是**页数**（balanced 16）。在 1080p 视口下 16 页 ≈ 6.5 屏，
     * 尚在前瞻窗口的量级内；4K 视口下 16 页 = 16 × 2.5 = 40 屏，泵会为几十屏之外的页栅格化
     * 0.5x 占位并各占一块画布。那些页在用户到达前早已被位图缓存驱逐，而 4K 下每页
     * 占位是 5.1Mpx 画布 + 5.1Mpx 缓存位图（1080p 的 5.4 倍）——纯浪费。
     *
     * 扫描窗口本来就是按屏定义的（`_prerender_distance`），泵与它同源才与分辨率
     * 无关：同样的 10 屏在 4K 只等于 1.3 页、在 1080p 是 4 页。取 min 保留页数上限
     * （低分辨率下屏换算可能很大，仍受档位页数约束）。
     */
    _dr_pump_span_pages() {
        const span_pages = this._prerender_urgent_span || 9;
        // 视口高取扫描缓存（容器几何变化的唯一失效入口已维护它）：泵每个 rAF
        // 都跑，直接读 clientHeight 是每帧一次强制同步布局。
        const cr = this._cached_container_rect;
        const vh = cr ? (cr.bottom - cr.top) : (this._scroll_container?.clientHeight || 0);
        const active = this.active_page_index;
        const page_h = this._page_positions?.heights?.[active] || 0;
        const visual_h = page_h * (this.dr_scale || 1);
        if (!(vh > 0) || !(visual_h > 0)) return span_pages;
        const screens = this._prerender_distance || 10;
        return Math.max(1, Math.min(span_pages, Math.ceil(screens * vh / visual_h)));
    },

    /** 停止紧急预渲染泵并清理 rAF */
    _dr_stop_prerender_pump() {
        this._dr_prerender_pumping = false;
        if (this._dr_prerender_pump_raf !== null) {
            cancelAnimationFrame(this._dr_prerender_pump_raf);
            this._dr_prerender_pump_raf = null;
        }
    },

    /** 泵单帧：在滚动方向前方窗口内挑出最近一个"未渲染且未可见"的页，低 DPR 预渲染 */
    _dr_prerender_pump_tick() {
        if (!this._dr_prerender_pumping || !this._prerender_enabled) {
            this._dr_prerender_pumping = false;
            return;
        }
        // 总闸：翻页窗口 stage 1/2 或开发者开关关闭时停泵（占位由可见性扫描的
        // 占位分支负责，泵是预渲染入口）。stage 3 后由滚动事件重新启动。
        if (this._prerender_allowed?.() === false) {
            this._dr_prerender_pumping = false;
            return;
        }
        // 滚动已停止（超过容差窗口）→ 交还 idle 队列兜底，停止占用 rAF
        if (performance.now() - (this._dr_last_scroll_t || 0) >= 200) {
            this._dr_prerender_pumping = false;
            return;
        }
        if (this._open_prerender_locked) {
            this._dr_prerender_pumping = false;
            return;
        }

        const pages = this.page_manager.pages_list;
        const dir = this._dr_scroll_dir || 1;
        const active = this.active_page_index;
        const span = this._dr_pump_span_pages();
        const step = dir > 0 ? 1 : -1;
        const lo = Math.min(active, active + dir * span);
        const hi = Math.max(active, active + dir * span);
        // 手势期（滚动/惯性）切换泵的产出形态：1x 预渲染成果在停稳前既不上屏
        // 也不入位图缓存（提交挂起），对滑行中的前缘页毫无即时价值；改派
        // 0.5x 占位预渲染——占位豁免手势门控与提交挂起，完成立即上屏（页
        // 尚未入视口就先画好），入视口瞬间有内容，停稳后恢复补扫统一升清。
        // 占位位图小（0.25 面积）+ worker 队首优先派发，前缘覆盖随泵逐页推进。
        const gesture = this._dr_renders_paused();

        // DOM 预挂载（每 tick 至多 1 页，成本摊到帧间）：滚动方向前缘若存在
        // 尚无包裹元素的页（被回收卸载过/虚拟化清理过），先重建骨架。只预挂
        // wrapper_keep 窗口内的页——与回收窗口对齐，避免「预挂载→立刻被回收」
        // 的对抗抖动。挂载后这些页进入占位预渲染候选，且入视口时
        // _on_page_visible 的同步建层成本随之消失。
        if (this._dom_virtualize() && this._zoom_wrapper) {
            const keep = this._wrapper_keep_distance;
            const plo = Math.min(active, active + dir * keep);
            const phi = Math.max(active, active + dir * keep);
            for (let i = active + step; i >= plo && i <= phi; i += step) {
                const pd = pages[i];
                if (!pd || pd.is_visible || pd.page_element) continue;
                if (pd.render_mode !== 'pdfjs' && !pd.loaded && !pd.image_url) continue;
                // 连续移动期不预挂 DOM。这一段是泵自己的挂载路径，**不经过**
                // _prerender_page，所以 _mount_allowed_offscreen 的门控必须
                // 在这里也接一道 —— 而滑动期恰好是这里在跑（gesture=true 时
                // 泵走 _render_pdf_page_direct，同样绕过 _prerender_page）。
                // 漏掉这一处，「滑动时不加载 DOM」在滑动路径上完全落空。
                //
                // 用 break 而非 continue：候选是按滚动方向逐页推进的，第一个
                // 没有 DOM 的页就是最该挂的；它被挡说明门控生效，后面各页更远，
                // 没有理由退而求其次去挂更远的页。末尾豁免由判据内部的
                // MOUNT_TAIL_EXEMPT_PAGES 负责，真滑到最后几页时这里照样放行。
                if (!this._mount_allowed_offscreen(i)) break;
                this._ensure_page_element(i);
                break;
            }
        }

        let target = -1;
        let budget_blocked = false;
        for (let i = active + step; i >= lo && i <= hi; i += step) {
            const pd = pages[i];
            if (!pd) continue;
            if (pd.is_visible || pd.is_virtualized || pd.pdf_render_promise ||
                pd._dr_commit_pending) continue;
            // 两种模式通用：未挂载的页 _render_pdf_page_direct 会因 page_element 为
            // null 直接 return，选它只会每帧空转同一目标（实测跳转到远页时
            // 一次翻页 13 次调用里有 10 次是这类空转）。DOM 预挂载由本方法
            // 上方的循环按 1 页/帧推进，挂上后自然进入候选。
            if (!pd.page_element) continue;
            if (gesture) {
                // 占位只服务 pdfjs 页（渲染入口对其它模式直接 return）
                if (pd.render_mode !== 'pdfjs') continue;
                // 平移手势中 css_w 恒定：守卫非空 = 已有任何内容（含低清旧占位），
                // 不重画，继续向前找真正空白的页——泵的意义是前缘覆盖；
                // 变清晰/换参数由停稳后的恢复补扫统一处理
                if (pd.pdf_render_css_width > 0) continue;
                target = i;
                break;
            }
            const can_pre = pd.render_mode === 'pdfjs'
                ? true
                : !!(pd._img_el && pd._img_el.dataset && pd._img_el.dataset.src);
            // 非手势（结算尾段）：维持原 1x 预渲染。已渲染达标的页跳过
            // （渲染完成后承诺即清空，仅凭承诺判重会每帧空转）；
            // 未发起过渲染的页纳入前瞻预渲染。
            if (can_pre && !this._prerender_already_adequate(i, pd)) {
                // 单页超过预渲染份额（4K）：派发只会占满缓存并驱逐回访页。
                // 记下来并在本帧停泵，避免同一个必然不达标的页被每帧重选。
                if (!this._prerender_fits_budget(i)) { budget_blocked = true; continue; }
                target = i;
                break;
            }
        }

        if (target < 0) {
            if (budget_blocked) {
                this._dr_prerender_pumping = false;
                return;
            }
            // 当前窗口内无待渲染页：若仍在滚动，下一帧继续扫描（span 随 active 推进）；
            // 否则停止。用 rAF 续帧而非立即退出，覆盖"翻到新页后窗口前移"的情况。
            this._dr_prerender_pump_raf = requestAnimationFrame(() => {
                this._dr_prerender_pump_raf = null;
                this._dr_prerender_pump_tick();
            });
            return;
        }

        // P0-2：快滑期泵派发限流，把帧预算还给 transform rAF。
        // 泵自身已 promise 串行（占位整页栅格化完成才派下一页，见宿主 _run_render）；
        // 本门控补的是「泵 × 可见性扫描」的并发维度：快滑期 33ms 扫描持续为新入视口页
        // 派发占位，泵若同时派发，主线程并行两条栅格化 rAF 算子流（真机实测每块
        // 109-226ms），与 transform rAF 争同一帧预算（帧饿 619ms 的主要流入源之一）。
        // 两道门，均默认放行（mock 无 lane_status / 无派发时间戳时行为与改动前全同——
        // M9 / opt-* / 4k-perf-probe 等抽取执行真实泵 tick 的探针依赖这一点）：
        //  ① 显示车道有需求（排队/在途，含扫描注入的占位）→ 本帧不派发、rAF 续帧等待；
        //     前缘覆盖由泵 1-3 屏前瞻窗口 + 扫描占位兜底（3600px/s 极快滑 150ms 才走
        //     540px < 1 屏，占位仍赶在页入视口前完成）。
        //  ② 最小派发间隔（速度自适应 60-200ms）：首次派发不受间隔限制（前缘优先）。
        const pump_now = performance.now();
        const lane_demand = this._render_host?.lane_status?.().display?.demand === true;
        const last_dispatch = this._dr_pump_last_dispatch_t || 0;
        const first_dispatch = !(last_dispatch > 0);
        const min_interval = Math.min(200, Math.max(60,
            4000 / (Math.abs(this._dr_scroll_vel || 0) + 1)));
        if (lane_demand || (!first_dispatch && pump_now - last_dispatch < min_interval)) {
            this._dr_prerender_pump_raf = requestAnimationFrame(() => {
                this._dr_prerender_pump_raf = null;
                this._dr_prerender_pump_tick();
            });
            return;
        }
        this._dr_pump_last_dispatch_t = pump_now;

        this._dr_prerender_pump_raf = requestAnimationFrame(() => {
            this._dr_prerender_pump_raf = null;
            const work = gesture
                ? this._render_pdf_page_direct(target, false, false, true)
                : this._prerender_page(target);
            Promise.resolve(work).catch(() => {}).finally(() => {
                if (this._dr_prerender_pumping) {
                    this._dr_prerender_pump_raf = requestAnimationFrame(() => {
                        this._dr_prerender_pump_raf = null;
                        this._dr_prerender_pump_tick();
                    });
                }
            });
        });
    },

    /** 可见页幂等 key：影响 _on_page_visible 后续全部判定的参数集合。
     *  同一 key 下重跑 _ensure_page_runtime_dom / _resize_page_layout /
     *  _pdf_desired_render_params / 渲染入口守卫的结果完全一致（见 _on_page_visible 早退）。
     *  注意 key 只描述**输入**，不描述上一次的结局：渲染可能被手势门控跳过、
     *  在途承诺可能被取消、挂起提交可能被上限丢弃。早退必须另行确认该页
     *  已有内容或在途/挂起的写入者，否则空白页会被永久钉死（见 _on_page_visible）。 */
    _page_vis_key(page_index, page_data, want) {
        const el = page_data?.page_element;
        if (!el) return null;
        want = want || this._pdf_desired_render_params(page_index, page_data, false);
        // 模板字符串而非数组 + join：本方法每个可见页每次扫描都会跑，
        // 数组分配是纯 GC 压力（字符串内容完全相同）。
        return want.css_w + '|' + want.target_dpr + '|' + (this._page_rotation | 0) + '|' +
            this._get_page_base_width() + '|' +
            (this._open_prerender_locked ? 1 : 0) + '|' +
            (this._cache_ready ? 1 : 0) + '|' + (page_data.render_mode || '');
    },

    /**
     * 可见页按距视口中心（nearest）由近到远排序：当前页最先进入渲染管线。
     * 无中心（几何瞬态）时保持扫描顺序；不改原数组。
     */
    _order_visible_by_priority(pages, nearest) {
        const center = nearest >= 0 ? nearest : this.active_page_index;
        if (!(center >= 0)) return pages;
        return pages.slice().sort((a, b) => Math.abs(a - center) - Math.abs(b - center));
    },

    _on_page_visible(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;
        const was_visible = page_data.is_visible === true;
        page_data.is_visible = true;
        // 可见集登记：_dr_prev_visible 由扫描整体替换，但本方法也会被输入路径
        // 直接调用（落笔前补建瓦片，不经扫描）。不登记的话，空白页补扫按可见集
        // 遍历时看不到这一页，直到下一次扫描才恢复。Set 缺失（首扫之前）无操作，
        // 补扫此时走全表兜底；扫描循环内的登记随后会被 cur_visible 整体替换。
        this._dr_prev_visible?.add?.(page_index);
        // 缩放风暴中延迟释放的画布：页回来了，撤销释放
        if (page_data._canvas_release_timer) {
            clearTimeout(page_data._canvas_release_timer);
            page_data._canvas_release_timer = null;
        }
        // L2 准入标记：这一页真的上过屏。位图缓存里若有它的条目就标成「看过的页」，
        // 从未上屏的预渲染页保持未标记、被驱逐时不进 L2（见 _bitmap_l2_capture）。
        {
            const seen_entry = this._page_bitmap_cache.get(page_index);
            if (seen_entry) seen_entry.seen = true;
            // L2 里的副本同样升级为高优先级：这一页刚上过屏，回翻概率高于纯预渲染页。
            const seen_l2 = this._page_bitmap_l2?.get(page_index);
            if (seen_l2) seen_l2.seen = true;
        }
        // 离屏 idle 换帧：页一进入视口就让位——可见路径会从位图缓存回贴，
        // 这里只清标记；手势期更不做重分配。
        if (this._idle_canvas_swaps?.has(page_index)) {
            this._idle_canvas_swaps.delete(page_index);
        }
        if (this._dom_virtualize()) this._ensure_page_element(page_index);

        // 已可见且参数未变：下面的流程在同一参数下完全幂等（DOM 初始化、页盒对齐、
        // 瓦片补建、DPR 判定、渲染入口守卫都是同一组输入），而拖拽/惯性/滚轮缩放
        // 会以 30–60Hz 反复扫描同一批可见页。key 覆盖所有会改变判定结果的输入
        // （含打开期预渲染锁与批注缓存就绪），任一变化都会重新进入完整流程。
        //
        // 但 key 只描述输入，不描述上一次的结局：同一参数下上一次可能什么都没做成
        // （手势门控跳过渲染、在途承诺被合流取消、挂起提交被字节上限丢弃）。此时
        // 页面仍是空白且没有任何写入者，早退会把白屏钉死到下一次缩放/旋转改变 key
        // 为止。所以只有「已有达标内容，或已有在途/挂起的写入者」才允许早退。
        //
        // 期望参数只算一次：下面的升清判定与这里读的是同一组输入，唯一可能在
        // 中途变化的是页盒宽（_ensure_page_runtime_dom / _resize_page_layout 会
        // 改写它），所以记下当时的 style.width，未变就复用。
        let vis_want = null;
        let vis_box_w = '';
        if (page_data.render_mode === 'pdfjs') {
            const want = this._pdf_desired_render_params(page_index, page_data, false);
            const key = this._page_vis_key(page_index, page_data, want);
            // 成图可能在 2D 画布，也可能在零拷贝位图画布上（后者会把 2D 画布让出）。
            // 必须与补扫共用同一个判定（_dr_page_has_display_content）：两处各写
            // 一套时，「这里算有内容、补扫算没有」的页会两头落空。
            // 画布必须「画过内容」才算就绪：只判「画布存在」会把白屏（有尺寸
            // 无内容）当成已完成，早退后只能靠缩放改 key 才恢复。
            const has_content = this._dr_page_has_display_content(page_data) &&
                page_data.pdf_render_css_width > 0 &&
                (page_data.pdf_render_dpr || 0) >= want.target_dpr - 0.001;
            // 手势暂停期（拖拽/惯性/缩放静默窗口）：已有任何成图（哪怕密度低于
            // 目标）也不再重跑下面的前置流程。此刻渲染入口本就会整段拒绝
            // （_dr_renders_paused，见 render.js），DOM 对齐/瓦片补建/DPR 分级全是
            // 白做；恢复补扫会以同一页重新进入本方法（那时不再暂停），按
            // need_sharp 正常升清。
            const paused_with_content = this._dr_renders_paused() &&
                page_data.pdf_render_css_width > 0;
            if (was_visible && key !== null && page_data._vis_key === key &&
                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index) || paused_with_content)) return;
            page_data._vis_key = key;
            vis_want = want;
            vis_box_w = page_data.page_element?.style?.width || '';
        } else {
            page_data._vis_key = null;
        }

        this._ensure_page_runtime_dom(page_index);

        // 取消「该页」待销毁的 tiles（页面快速滚回可见区域时避免闪烁）。
        // 定时器必须按页存放：用单个全局 id 时，这里会误取消**另一页**待执行的清理，
        // 让已隐藏页的瓦片显存一直不回收。
        if (page_data._visible_cleanup_timeout_id != null) {
            clearTimeout(page_data._visible_cleanup_timeout_id);
            page_data._visible_cleanup_timeout_id = null;
        }

        // 打开期预渲染锁：面板未激活时几何为 0，此时栅格化只会得到错位瓦片、
        // 并在面板稳定后二次重建。锁定期间只标记可见性，等 _dr_apply_scale 统一渲染。
        if (this._open_prerender_locked) return;

        if (page_data.render_mode === 'pdfjs') {
            // 自愈兜底：页面若在缓存恢复前被误标为"空页面延迟创建"，
            // 而缓存恢复后该页实际有批注，必须清除误标并允许重新初始化，
            // 否则 is_tiles_initialized=true 会让下方初始化分支永久跳过
            if (page_data._tiles_deferred && page_data.stroke_history.length > 0) {
                page_data._tiles_deferred = false;
                page_data.is_tiles_initialized = false;
            }
            if (!page_data.is_tiles_initialized) {
                // 窗口 resize 发生在该页无 tile 期间时，批注坐标仍是旧基准；
                // 先对齐布局（尺寸未变时为幂等操作）再初始化 tile，
                // 避免 tile 用新宽度而笔画坐标是旧值导致批注错位/越界不可见
                //
                // 手势期延后：批注瓦片初始化 = TileRenderer 创建 + 全部笔迹
                // rebuild_all 栅格化，重批注页同步成本可达数十 ms——落在滚动帧内
                // 就是可感卡顿（快速滑动的最大单点开销）。PDF 背景（0.5x 占位）
                // 不依赖瓦片层可先行上屏；停稳后恢复补扫重入本分支，经错峰队列补建
                // （首屏豁免：打开后立即拖动不推迟首屏批注）。
                //
                // _dr_flipping_rapidly 与手势同权，但**只用于批注层**：程序化翻页
                // 刻意不续期渲染暂停窗口（否则目标页要等 290ms，见 _dr_sync_transform），
                // 那条门控一撤，快速连点就变成「每点一次在输入事件里同步栅格化
                // 该页全部笔迹」——实测每页 120 笔时是 2×120 笔的 rebuild_all，
                // 直接落在按键到下一帧之间（用户感知：快速翻页明显卡一下）。
                // 批注画布懒加载（2026-12）：连续运动期空笔迹页保持未初始化，既不建
                // 画布也不落 deferred 标记。若在这里调 _dr_defer_tile_init，标记会把
                // 运动结束的收尾扫描永久挡在门外（要等下一次用户交互才恢复）。
                // 登记到挂起集合，收尾扫描（_dr_settle_annotation_layers）会立即解析它。
                if (!this._dr_annotation_canvas_allowed(page_data)) {
                    this._dr_annotation_pending.add(page_index);
                } else if ((this._dr_renders_paused() || this._dr_flipping_rapidly() || this._dr_tile_init_draining) &&
                    !(this._pending_first_render && page_index === this.active_page_index)) {
                    this._dr_defer_tile_init(page_index);
                } else {
                    this._resize_page_layout(page_index, this._get_page_base_width(), false, true);
                    // 不得无条件再初始化一次：_resize_page_layout 在盒尺寸/批注
                    // 基准需要对齐时会自行 _init_page_tiles（内部还会先 destroy），
                    // 此处再无条件补一次 = 同一页同一帧被完整重建两遍。
                    // 仅当它走了 box_ok && coords_ok 的幂等提前返回、确实没建时才补。
                    if (!page_data.is_tiles_initialized) {
                        this._init_page_tiles(page_index);
                    }
                    this._update_overlay_size(page_index);
                }
            }
            // 背景渲染必须放在盒尺寸对齐之后：_ensure_page_runtime_dom 会把盒宽
            // 暂时置回 coord_width（旧基准，见 2471 行），先渲染会把 canvas CSS
            // 尺寸定格在旧宽度，随后 _resize_page_layout 校正盒宽后非强制渲染
            // 会被参数守卫跳过——画布比页盒窄/矮一截（部分页面长宽错位）
            //
            // 升清判定：在途/已完成的渲染达不到当前期望（如相邻页此前只做了
            // 1x 远景预渲染）时用 force 接管——取消低清任务立即按目标 DPR 重渲染，
            // 翻到两页中间即开始变清晰，无需等完全翻过去；已达标（含在途的全量
            // DPR 预渲染）则保持非 force，避免取消-重启抖动
            //
            // 页盒宽是本函数唯一的可变输入（上面可能刚被 _ensure_page_runtime_dom
            // 或 _resize_page_layout 改写）：style.width 未变就复用入口算好的期望，
            // 不再重复一遍 DPR 分级 + 上限夹取。
            const want = (vis_want && vis_box_w && parseFloat(vis_box_w) > 0 &&
                page_data.page_element.style.width === vis_box_w)
                ? vis_want
                : this._pdf_desired_render_params(page_index, page_data, false);
            const inflight = page_data.pdf_render_promise ? page_data.pdf_render_inflight : null;
            const have_w = inflight ? inflight.css_w : (page_data.pdf_render_css_width || 0);
            const have_dpr = inflight ? (inflight.dpr || 0) : (page_data.pdf_render_dpr || 0);
            // 在途但快照缺失（被并发调用改写/清理的中间态）：不 force。
            // force 会取消这条在途渲染，而每次扫描都判 need_sharp 就变成
            // 「每帧取消一次、永远画不完」；陈旧承诺由空白补扫按 age 接管。
            const need_sharp = inflight
                ? (inflight.css_w !== want.css_w || (inflight.dpr || 0) < want.target_dpr - 0.001)
                : page_data.pdf_render_promise
                    ? false
                    : (have_w !== want.css_w || have_dpr < want.target_dpr - 0.001);

            // 滑动低清占位：手势期（滚动/惯性）渲染启动被统一门控挂起，此处若
            // 直接触发升清只会静默 return——未加载页在整个手势期都是白屏。
            // 页面完全无内容（守卫为空 = 从未渲染或已虚拟化卸载、无在途渲染、
            // 无待回贴提交）时，立即按 0.5x 渲染并即时上屏；渲染线程返回的
            // ImageBitmap 走预渲染的提交豁免，手势帧内 1~3ms 换帧完成。
            // 停稳后恢复补扫：inflight/守卫 dpr=0.5 < want → need_sharp force 升清。
            // _dr_placeholder_done 防止手势期每次可见性扫描重复触发
            // （位图缓存命中路径/占位渲染承诺已给出内容）。
            // 占位资格的自愈：标志只在「占位在途」时有意义。没有在途渲染也没有内容时，
            // 它就是上一次占位被 force 接管/取消后的残留（接管者在暂停门控处直接
            // 返回，不会重置它）→ 清掉，让本次扫描重新发起占位。否则同一手势内
            // 占位分支被永久跳过，真实渲染又被 _dr_renders_paused 拦住 →
            // 新挂的空白画布整段手势无人上屏（缩放/移动偶发白屏的残留路径）。
            if (page_data._dr_placeholder_done && !page_data.pdf_render_promise
                && !page_data.pdf_render_css_width) {
                page_data._dr_placeholder_done = false;
            }
            // 翻页同样先给低清：程序化翻页不续期渲染暂停窗口，但目标页若还没
            // 栅格化过，直接发全量 DPR 请求会让用户盯着一片空白等整页画完
            // （8K 可达数百 ms），读作「程序卡死」。先 0.5x 上屏，提交后的
            // 收敛检查会紧接着按目标 DPR 升清（同一个 key 不能并发，必须分两步）。
            // _dr_flip_target 只在 _scroll_to_page 的 _dr_apply_scale 期间等于落点页。
            // 翻页分级窗口 stage 1 同样先给低清：整页被窗口挂起，若这里不放行
            // 占位，新进入视口的页整段窗口都是空白。
            const wants_quick_preview = this._dr_renders_paused()
                || this._dr_flip_window_active?.() === true
                || this._dr_flip_target === page_index;
            // 预览只服务「从未渲染过」的页：已经渲染过的页直接走下面的真实入口，
            // 它要么回贴缓存位图（精确命中/旧位图先上屏），要么当场按目标 DPR
            // 栅格化一次。再发一次 0.5x 预览只是同一页多栅格化一遍（翻页探针
            // 实测整页栅格化 66→50、同参重复 33→20）。
            // 例外：手势暂停期真实入口会被入口门控整段挂起（连 force 也不例外），
            // 此时预览是唯一能创建写入者的路径。prior_render 只说明「曾经渲染过」：
            // 离场释放后画布可以是 0x0、css 宽为 0（既无像素也无在途），跳过预览
            // 就留下「标记可见、无像素、无写入者」的页，而补扫在运动期不跑。
            // 判据与 _render_pdf_page_direct 的暂停门逐字同源（含首屏豁免）。
            const prior_render = (page_data.pdf_render_dpr || 0) > 0;
            const real_path_blocked = (this._dr_renders_paused()
                || this._dr_flip_window_active?.() === true) &&
                !(this._pending_first_render && page_index === this.active_page_index);
            if (need_sharp &&
                wants_quick_preview &&
                (!prior_render || real_path_blocked) &&
                !page_data.pdf_render_promise &&
                !this._dr_has_pending_commit(page_index) &&
                !page_data.pdf_render_css_width &&
                !page_data._dr_placeholder_done) {
                page_data._dr_placeholder_done = true;
                this._render_pdf_page_direct(page_index, false, false, true);
                return;
            }

            this._render_pdf_page_direct(page_index, need_sharp);
            return;
        }

        // 懒加载图片
        const img = page_data._img_el;
        const has_img_src = img?.hasAttribute('src') && img.getAttribute('src');
        if (img && !has_img_src && img.dataset.src) {
            img.src = img.dataset.src;
            img.onload = () => {
                // 图片加载后设置页面尺寸并初始化 tiles
                page_data.page_width = img.naturalWidth || img.clientWidth;
                page_data.page_height = img.naturalHeight || img.clientHeight;
                this._refresh_page_aspect(page_data);
                this._resize_page_layout(page_index, this._get_page_base_width());
                if (!page_data.is_tiles_initialized) {
                    this._init_page_tiles(page_index);
                    this._update_overlay_size(page_index);
                }
            };
        } else if (img && has_img_src) {
            // 已有图片 → 立即初始化 tiles（无延迟，避免白屏）
            page_data.page_width = img.naturalWidth || img.clientWidth;
            page_data.page_height = img.naturalHeight || img.clientHeight;
            this._refresh_page_aspect(page_data);
            this._resize_page_layout(page_index, this._get_page_base_width());
            if (!page_data.is_tiles_initialized) {
                this._init_page_tiles(page_index);
                this._update_overlay_size(page_index);
            }
        }

        // PDF 懒加载：如果页面未加载，则加载
        if (!page_data.loaded && this.folder_index >= 0) {
            this._load_pdf_page(page_index);
        }
    },

    /**
     * 缩放收尾的完整性补扫。
     *
     * 缩放期间渲染被统一挂起；收尾批量刷新一旦漏掉某一页（或它的在途承诺 /
     * 挂起提交丢失），这页就停在白屏，直到下一次缩放改变 vis_key。
     * 这里在收尾后补两轮：可见页若既无成图也无写入者，强制重渲染一次。
     * 有承诺 / 挂起提交的页视为有写入者，不碰（避免取消正常在途渲染）。
     */
    _dr_arm_blank_sweep() {
        if (this._dr_blank_sweep_timer) clearTimeout(this._dr_blank_sweep_timer);
        let round = 0;
        const tick = () => {
            this._dr_blank_sweep_timer = null;
            if (!this.is_open) return;
            // 运动中/尺寸变化中不补扫：此刻的"空白"是瞬态，扫了只会白栅格化；
            // 等几何与渲染都稳定后再来。
            if (this._dr_motion_active?.() === true || this._dr_resize_in_progress?.() === true) {
                this._dr_blank_sweep_timer = setTimeout(tick, 200);
                return;
            }
            let again = false;
            // 只遍历可见页：本循环对每一页的第一条判据就是 pd.is_visible，不可见页
            // 只做一次判空就跳过。长文档里这是每 200ms 一次的 O(N) 白扫
            // （1000 页 = 1000 次页级迭代），而真正需要处理的页永远只是可见集。
            // 可见集的唯一维护者是扫描（_dr_prev_visible）：全量扫描后与 is_visible
            // 等价；翻页动画/运动补扫期间它是并集（超集），循环内仍逐页复核
            // is_visible，超集只会多一次判空，不会误处理。
            // 集合缺失（尚未扫描过 / 局部测试）时退回全表，语义不变。
            const pages = this.page_manager?.pages_list || [];
            const visible_set = this._dr_prev_visible instanceof Set ? this._dr_prev_visible : null;
            const candidates = visible_set
                ? [...visible_set].map((i) => pages[i]).filter(Boolean)
                : pages;
            for (const pd of candidates) {
                if (!pd?.is_visible || pd.render_mode !== 'pdfjs') continue;
                if (this._dr_page_has_display_content(pd)) continue;
                // 有写入者：先给它时间。第二轮仍挂着、却没有任何真实任务
                // （worker 队列/在途、主线程 task）→ 承诺已卡死，force 接管。
                // 只等不接管就是「滑到空白页，缩放一下才恢复」的根因：
                // 缩放会 force 取消旧任务，而普通补扫永远不会。
                const now = performance.now();
                if (pd.pdf_render_promise || this._dr_has_pending_commit(pd.index)) {
                    const worker_busy = pd._dr_render_worker_active === true
                        || this._render_host?.has_page_request?.(pd.page_num) === true;
                    const main_busy = !!pd.pdf_render_task;
                    // 只有「挂了很久、且确实没有任何任务」才算陈旧。刚发起的
                    // 渲染可能还在早期异步阶段（没有 worker 请求），force 会
                    // 把它掐死、再发起、再掐死 —— 慢页（整页图片）永远画不完。
                    const age = now - (pd.pdf_render_started_at || now);
                    const stuck = round >= 1 && !!pd.pdf_render_promise
                        && !worker_busy && !main_busy
                        && !this._dr_has_pending_commit(pd.index)
                        && age > 3000;
                    if (!stuck) {
                        // 挂起提交若没人负责回贴，顺手排一次 flush，而不是无限等。
                        if (this._dr_has_pending_commit(pd.index)
                            && !this._dr_renders_paused()
                            && !this._dr_flush_scheduled && !this._dr_flushing_commits) {
                            this._dr_schedule_deferred_flush();
                        }
                        again = true;
                        continue;
                    }
                    this._dr_diag('blank-sweep-stuck', {
                        page: pd.index + 1, worker_active: worker_busy, has_task: main_busy, age,
                    });
                    console.warn('[reader] 空白页补扫：接管无真实任务的陈旧渲染', {
                        page: pd.index + 1, worker_active: worker_busy, has_task: main_busy, age,
                    });
                } else {
                    // 同一页 3 秒内只 force 一次：force 会取消上一次渲染，
                    // 对慢页连续 force 等于永远画不完（打开即黑屏的真凶）。
                    if (pd._dr_blank_force_at && now - pd._dr_blank_force_at < 3000) {
                        again = true;
                        continue;
                    }
                    // 同一页、同一组参数下，force 过多次仍不成图就必须停手：
                    // 每次 force 都会取消上一次渲染，无上限地强推只会让这一页
                    // 永远停在半途（真机：同一 scale 对同一页每 3 秒刷一行，
                    // 持续数分钟，painted 始终 false），同时占掉渲染线程。
                    // 参数（vis_key：css 宽、目标 DPR、旋转、页宽、缓存就绪…）
                    // 一变就重置计数：那才是一次新的、有意义的尝试。
                    if (pd._dr_blank_strike_key !== pd._vis_key) {
                        pd._dr_blank_strike_key = pd._vis_key;
                        pd._dr_blank_strikes = 0;
                        pd._dr_blank_soft_at = 0;
                        pd._dr_blank_soft_next = 0;
                    }
                    const strikes = (pd._dr_blank_strikes = (pd._dr_blank_strikes || 0) + 1);
                    if (strikes > 5) {
                        // 不能永久停手：force 反复取消确实会让页永远画不完，但完全
                        // 放弃就是「这页永远白，直到缩放/离场」。改为**不取消**的
                        // 软接管：先摘掉卡死的承诺引用（不 cancel 旧任务，它可能
                        // 马上完成），再以非 force 发起新渲染；旧结果因代次过期在
                        // 提交时被丢弃。
                        // 软接管间隔指数退避（2026-12 卡死事故 F2）：30s→60s→…→300s
                        // 封顶。尝试次数仍然无界（不能永久停手），但持久性失败不再
                        // 每 30 秒烧一次渲染。渲染成功（提交块）或参数变化（vis_key）
                        // 或离场（_on_page_hidden）都会把间隔复位回 30s。
                        if (strikes === 6) {
                            console.warn('[reader] 空白页补扫：多次强制重渲仍无内容，转为低频软接管'
                                + ' ' + JSON.stringify(this._dr_blank_snapshot(pd, now)));
                            // 取证快照（F4-A，critical）：进入软接管 = 「多次强制
                            // 重渲仍不成图」，卡死事故的现场标志之一。每个 vis_key
                            // 周期只 fires 一次（strikes 精确等于 6），不会刷屏。
                            this._diag_flush?.('sweep-soft-takeover',
                                { page: pd.index + 1, strikes, vis_key: pd._vis_key ?? null }, true);
                        }
                        const soft_every = Math.min(pd._dr_blank_soft_next || 30000, 300000);
                        if (now - (pd._dr_blank_soft_at || 0) >= soft_every) {
                            pd._dr_blank_soft_at = now;
                            pd._dr_blank_soft_next = soft_every * 2;
                            pd.pdf_render_promise = null;
                            pd.pdf_render_started_at = 0;
                            this._render_pdf_page_direct(pd.index, false);
                        } else if (pd._dr_blank_soft_check == null) {
                            // 退避未到点：自排一次「到点复查」定时器（2026-12-27）。
                            // 否则升级后的静置节奏断裂——软接管派发的渲染落地 →
                            // settled → rearm 只驱动一轮 tick（两轮即耗尽），下一次
                            // 软接管到点时没有检查者（仿真对照：无此分支则第 2 次
                            // 软接管永不发生）。回调自带到点复查（定时器合并/后台
                            // 节流只会晚于排程时刻触发，复查是保险）：到点且页仍
                            // 无内容才重新武装补扫；关文档/离场后的陈旧定时器靠
                            // 闭包守卫无害化。
                            const remain = Math.max(0, soft_every - (now - (pd._dr_blank_soft_at || 0)));
                            pd._dr_blank_soft_check = setTimeout(() => {
                                pd._dr_blank_soft_check = null;
                                const t_now = performance.now();
                                const t_every = Math.min(pd._dr_blank_soft_next || 30000, 300000);
                                if (this.is_open && pd.is_visible &&
                                    t_now - (pd._dr_blank_soft_at || 0) >= t_every &&
                                    !this._dr_page_has_display_content(pd)) {
                                    this._dr_arm_blank_sweep();
                                }
                            }, remain);
                        }
                        again = true;
                        continue;
                    }
                    pd._dr_blank_force_at = now;
                    this._dr_diag('blank-sweep', { page: pd.index + 1 });
                    // 现场快照：这类白屏难以稳定复现，下一次出现时这条日志就是证据。
                    // 单行 JSON：控制台会把嵌套对象折叠成 {…}，而这里每个字段都是判据。
                    console.warn('[reader] 空白页补扫：强制重渲 '
                        + JSON.stringify(this._dr_blank_snapshot(pd, now)));
                }
                this._render_pdf_page_direct(pd.index, true);
                again = true;
            }
            if (again && ++round < 2) this._dr_blank_sweep_timer = setTimeout(tick, 200);
        };
        this._dr_blank_sweep_timer = setTimeout(tick, 200);
    },

    /**
     * 空白页快照：区分「从未提交」「提交过但被清空/覆盖」「画在别处（几何错）」
     * 「承诺卡死」所需的最小字段集。输出纯字符串/数字，避免控制台折叠。
     */
    _dr_blank_snapshot(pd, now = performance.now()) {
        const c = pd.pdf_canvas;
        const b = pd._dr_bmp_canvas;
        const pos = this._page_positions;
        const ptop = pos?.tops?.[pd.index] ?? pd._cached_top ?? 0;
        const ph = pos?.heights?.[pd.index] ?? pd._cached_h ?? 0;
        const cr = this._cached_container_rect;
        const s = this.dr_scale || 1;
        const vtop = cr ? cr.wrapperTop + ptop * s : 0;
        const vbot = cr ? cr.wrapperTop + (ptop + ph) * s : 0;
        const visual = cr
            ? `${Math.round(vtop)}..${Math.round(vbot)}`
              + ` of ${Math.round(cr.top)}..${Math.round(cr.bottom)}`
            : 'no-rect';
        // 僵尸可见页：标着可见，但按当前几何根本不在视口里。它逃过 hidden 差集
        // （is_visible 卡 true）、逃过虚拟化回收，还会被本补扫每 3 秒强推一次。
        const zombie = !!(cr && pd.is_visible && !(vbot > cr.top && vtop < cr.bottom));
        return {
            page: pd.index + 1,
            scale: +s.toFixed(4),
            active: this.active_page_index + 1,
            visible: pd.is_visible,
            zombie,
            // 渲染闸门现场：seq 不涨就说明每次 force 都在进渲染前被挡回来了。
            // paused=true 而 motion=false 持续存在 = 手势期暂停没有解除。
            paused: this._dr_renders_paused(),
            zooming: this._dr_is_zooming === true,
            pauseLeft: Math.round(Math.max(0, (this._render_pause_until || 0) - now)),
            motion: this._dr_motion_active?.() === true,
            resize: this._dr_resize_in_progress?.() === true,
            resumeTimer: this._render_resume_timer != null,
            inFlight: this._render_in_flight,
            canvas: c
                ? `${c.width}x${c.height} painted=${pd._dr_canvas_painted}`
                  + ` inDom=${c.parentNode === pd.page_element}`
                : 'none',
            bmp: b
                ? `active=${pd._dr_bmp_active} attached=${b.parentNode === pd.page_element}`
                  + ` ${b.width}x${b.height} display=${b.style.display || 'default'}`
                : 'none',
            cssW: pd.pdf_render_css_width,
            dpr: pd.pdf_render_dpr,
            seq: pd.pdf_render_seq,
            promise: pd.pdf_render_promise
                ? Math.round(now - (pd.pdf_render_started_at || now)) + 'ms'
                : 'none',
            // 承诺卡在哪个 await（slot / worker-open / worker-render /
            // main-getpage / main-render / done）：只有它不落地才会泄漏并发计数。
            stage: pd._dr_render_stage || '',
            pendingCommit: this._dr_has_pending_commit(pd.index),
            workerReq: this._render_host?.has_page_request?.(pd.page_num) === true,
            box: `${Math.round(ptop)}x${Math.round(ph)}`,
            visual,
        };
    },

    _on_page_hidden(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;
        page_data.is_visible = false;
        // 懒加载挂起集合只装可见页：离场即移除，回视时由 _on_page_visible 重新登记
        this._dr_annotation_pending?.delete(page_index);

        // 实验性文字选择层：离屏即拆，防止滚动过的页把成千 span 留在 DOM 里
        this._hybrid?.on_hidden(page_data);

        // 立即归还显示画布到复用池（2026-11-21）：位图在提交时已入 _page_bitmap_cache，
        // 回翻该页会走缓存快速路径直接回贴，无需重新栅格化；画布本身继续占着
        // backing store 毫无意义（页面已完全离开视口）。早归还才能让**紧接着的
        // 下一页**在翻页风暴中直接复用同尺寸画布，省掉每次 ~200ms 的重分配。
        // 若页面在下面 800ms 清理窗口内重新可见，_on_page_visible 会取消定时器，
        // 下次渲染重新从池取画布即可。
        const canvas = page_data.pdf_canvas;
        const release_canvas = () => {
            if (!canvas || page_data.pdf_canvas !== canvas) return;   // 已被别的路径处理
            // 必须在还池之前留档：还池后画布可能被复用/清空，且 pdf_canvas 置 null
            // 会让 _virtualize_page → _release_pdf_page_render 里的留档完全失效。
            this._archive_page_bitmap(page_index);
            this._release_display_canvas(canvas);
            this._dr_clear_display_bitmap(page_data);
            page_data.pdf_canvas = null;
            page_data._dr_canvas_painted = false;
            page_data.pdf_render_css_width = 0;
            // 页内换帧残留的其它画布：离场是最后一个「页元素还挂着」的时刻，
            // 在这里一并归还（4K 单块 20~78MB，只丢引用要等 GC）。
            for (const child of page_data.page_element?.children || []) {
                if (child.tagName !== 'CANVAS' || child === canvas) continue;
                child.width = 0;
                child.height = 0;
            }
        };
        if (canvas) {
            // 缩放风暴中刚离场的页很可能马上回来：延迟 400ms 再释放，期间若重新
            // 可见由 _on_page_visible 撤销。否则「释放 → 重新取画布 → 重贴位图」
            // 之间会露出黑底（反复缩放时的闪黑）。
            const in_zoom_burst = performance.now() - (this._dr_last_zoom_finish_at || 0) < 600;
            if (in_zoom_burst) {
                if (page_data._canvas_release_timer) clearTimeout(page_data._canvas_release_timer);
                page_data._canvas_release_timer = setTimeout(() => {
                    page_data._canvas_release_timer = null;
                    release_canvas();
                }, 400);
            } else {
                release_canvas();
            }
        } else if (page_data._dr_bmp_active === true && page_data._dr_bmp_canvas) {
            // 零拷贝页：pdf_canvas 已被 _dr_transfer_to_display 让出（尺寸归零），
            // 但位图画布仍持有整页纹理。上面 release_canvas 只在有 2D 画布时执行，
            // 这里是它的对应分支：离场即归还（不等缩放风暴的 400ms 延迟——那只是
            // 为了避免显示帧 swap 闪黑，位图画布隐藏后回视走缓存回贴路径）。
            // 快滑手势期间隐藏页的零拷贝 backing store 必须立即归还，否则
            // 隐藏页的整页纹理无界常驻（正是 GPU 进程被杀的燃料之一）。
            this._archive_page_bitmap(page_index);
            this._dr_clear_display_bitmap(page_data);
        }

        // 手势期逐页状态复位（缩放/移动偶发白屏）：占位图与挂起提交都只在
        // 「页面当前可见」这一前提下才有意义——离开视口的占位结果会被 commit
        // 的 is_visible 守卫丢弃，挂起提交持的也是旧几何下的位图。若把这两个
        // 标志原样留给回视路径：
        //   _dr_placeholder_done 残留 → 占位分支被跳过，而真实渲染又被
        //     _dr_renders_paused 拦住 → 新挂的画布整段手势期全白；
        //   _dr_commit_pending 残留 → pending 守卫让 _on_page_visible 与
        //     _render_pdf_page_direct 直接返回，白屏一直钉到手势结束。
        // 位图按归属收进位图缓存，回视走缓存快速路径即可零栅格化回贴。
        page_data._dr_placeholder_done = false;
        // 离场页的在途渲染：结果必然在提交时被 is_visible 守卫丢弃
        // （_pdf_commit_render_result），却仍占着被手势限流到 1 的渲染线程槽位，
        // 后续可见页的请求排在它后面。收尾与 _release_pdf_page_render 同一套：
        // 只取消「占位/低清」在途（回视会重新发高优先级请求），已按全量 DPR
        // 升清的请求保留（成果仍可进位图缓存）。
        if (page_data.pdf_render_inflight && page_data.pdf_render_promise && page_data.page_element) {
            const want = this._pdf_desired_render_params(page_index, page_data, false);
            if ((page_data.pdf_render_inflight.dpr || 0) < (want.target_dpr || 0) - 0.001) {
                const cancelled_task_promise = page_data.pdf_render_task_promise;
                page_data.pdf_render_task?.cancel?.();
                page_data.pdf_render_task = null;
                page_data.pdf_render_task_promise = null;
                try { cancelled_task_promise?.catch(() => {}); } catch (_) {}
                try { page_data.pdf_render_promise?.catch(() => {}); } catch (_) {}
                if (page_data._dr_render_worker_active) {
                    this._render_host?.cancel_render(page_data.page_num);
                    page_data._dr_render_worker_active = false;
                }
                page_data.pdf_render_promise = null;
            }
        }
        page_data.pdf_render_inflight = null;
        // 空白兜底的节流/计数按页重置：回视是一个新场景，不该继承离场前的等待。
        page_data._dr_blank_force_at = 0;
        page_data._dr_blank_rearm = 0;
        page_data._dr_blank_strikes = 0;
        page_data._dr_blank_strike_key = null;
        page_data._dr_blank_soft_at = 0;
        this._dr_cancel_page_deferred_commit(page_index);
        // 软接管间隔随整组空白状态复位（回视是新场景）。放在 cancel 行之后：
        // zoom-raster-probe-mutation 的锚点是「soft_at 清零 + cancel」相邻对，
        // 插进中间会让锚点失配。
        page_data._dr_blank_soft_next = 0;

        // 离开视口后延迟释放页面 GPU 资源（防抖动 + requestIdleCallback 降 GPU 峰值）。
        // 定时器挂在 page_data 上（而非全局单变量）：隐藏 A 页后再显示 B 页时，
        // B 页只该取消自己的清理，不应把 A 页的清理一起取消掉。
        if (page_data._visible_cleanup_timeout_id != null) {
            clearTimeout(page_data._visible_cleanup_timeout_id);
        }
        page_data._visible_cleanup_timeout_id = setTimeout(() => {
            page_data._visible_cleanup_timeout_id = null;
            const destroy_fn = () => this._cleanup_hidden_page_gpu();
            if (window.requestIdleCallback) {
                window.requestIdleCallback(destroy_fn, { timeout: 2000 });
            } else {
                destroy_fn();
            }
        }, this._gpu_cleanup_delay_ms);
    },

    // ====== PDF 懒加载 ======

    async _load_pdf_page(page_index) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.loaded) return;
        if (page_data.render_mode === 'pdfjs') {
            page_data.loaded = true;
            return this._render_pdf_page_direct(page_index);
        }
        if (page_data.loading_promise) return page_data.loading_promise;

        const folder = this._get_active_folder();
        if (!folder || !folder.pdfDoc) return;

        page_data.loading_promise = (async () => {
            const page_num = page_data.page_num;
            const doc_number = folder.docNumber ?? null;

            const { get_pdf_page_info } = await import('../document_loader.js');
            const result = await get_pdf_page_info(folder.pdfDoc, page_num, doc_number);

            // 更新页面数据
            page_data.image_url = null;
            page_data.thumbnail_url = null;
            page_data.render_mode = 'pdfjs';
            page_data.loaded = true;
            page_data.page_width = result.width;
            page_data.page_height = result.height;
            this._refresh_page_aspect(page_data);

            // 移除占位符
            const placeholder = page_data.page_element?.querySelector('.doc-reader-page-placeholder:not(.doc-reader-page-virtual-placeholder)');
            if (placeholder) {
                placeholder.remove();
            }

            page_data._img_el?.remove();
            page_data._img_el = null;
            this._create_pdf_page_layers(page_data);
            if (!page_data._tiles_container) {
                const tiles_container = document.createElement('div');
                tiles_container.className = 'doc-reader-page-tiles';
                page_data.page_element?.appendChild(tiles_container);
                page_data._tiles_container = tiles_container;
            }
            this._resize_page_layout(page_index, this._get_page_base_width());

            // 更新侧边栏中的页面数据
            if (folder.pages[page_index]) {
                folder.pages[page_index].full = null;
                folder.pages[page_index].thumbnail = null;
                folder.pages[page_index].loaded = true;
                folder.pages[page_index].width = result.width;
                folder.pages[page_index].height = result.height;
                folder.pages[page_index].renderMode = 'pdfjs';
            }

            await this._render_pdf_page_direct(page_index);
        })();

        try {
            return await page_data.loading_promise;
        } catch (error) {
            // 快速滚动时页面被虚拟化/取消渲染属预期，静默处理
            if (error?.name !== 'RenderingCancelledException') {
                console.error(`加载 PDF 页面 ${page_index + 1} 失败:`, error);
            }
        } finally {
            page_data.loading_promise = null;
        }
    },

    /** 空闲时间预加载附近页面的 PDFPage 到缓存，减少后续滚动/缩放时的 getPage() 延迟 */
    _idle_preload_pages(center_page) {
        const folder = this._get_active_folder();
        if (!folder?.pdfDoc?.getPage) return;
        // 文档代次：idle 回调可能在 viewKeepAlive 切标签之后才执行（切换不经过
        // close，也不取消本回调）。旧 pdfDoc 的 PDFPage 绝不能写进新文档的
        // _pdf_page_cache（按页索引命中 → 把另一份文档的内容画到这一页）。
        const pm = this.page_manager;

        // 预载窗口与 _pdf_page_cache 上限对齐（2r+1 必须显著小于上限）：
        // 旧实现半径 10（21 页）> 缓存上限 12，预载自己会把自己装载的页
        // 不断驱逐出去——getPage 反复装载/清理，纯浪费且抖动解析缓存
        const radius = Math.min(6, Math.max(3, (this._pdf_page_cache_max >> 1) - 1)); // 12 → 5
        let yield_count = 0;

        const preload_fn = () => {
            const total = this.page_manager?.pages_list?.length || 0;
            if (total === 0 || !this.is_open) return;
            // 文档已换（切标签/重开）：本回调排的是旧文档的号，直接作废。
            if (this.page_manager !== pm) return;

            // 活动滚动期让路：与可见性扫描/紧急预渲染泵抢主线程得不偿失，
            // 推迟到滚动静止后的空闲窗口（最多让路 3 次，长滚动下不至永不执行）
            if (performance.now() - (this._dr_last_scroll_t || 0) < 400) {
                if (yield_count++ < 3) {
                    this._preload_idle_id = window.requestIdleCallback
                        ? window.requestIdleCallback(preload_fn, { timeout: 3000 })
                        : setTimeout(preload_fn, 500);
                }
                return;
            }

            const start = Math.max(0, center_page - radius);
            const end = Math.min(total - 1, center_page + radius);
            const pages_to_load = [];
            for (let i = start; i <= end; i++) {
                if (!this._pdf_page_cache.has(i)) {
                    const pd = this.page_manager.pages_list[i];
                    if (pd?.render_mode === 'pdfjs') {
                        pages_to_load.push(i);
                    }
                }
            }

            // 分批加载，每批并发 3 个，避免阻塞主线程
            const batch_size = 3;
            const load_batch = async (indices) => {
                for (let i = 0; i < indices.length; i += batch_size) {
                    const batch = indices.slice(i, i + batch_size);
                    await Promise.all(batch.map(async (idx) => {
                        if (this._pdf_page_cache.has(idx)) return;
                        if (!this.is_open) return;
                        const pd = this.page_manager.pages_list[idx];
                        if (!pd) return;
                        try {
                            const pdf_page = await folder.pdfDoc.getPage(pd.page_num);
                            if (this.is_open && this.page_manager === pm) {
                                this._pdf_page_cache.set(idx, pdf_page);
                                this._pdf_page_cache_evict();
                            } else {
                                pdf_page.cleanup?.();
                            }
                        } catch (_) {
                            // 单个页面加载失败不影响其他页
                        }
                    }));
                }
            };

            load_batch(pages_to_load);
        };

        if (window.requestIdleCallback) {
            this._preload_idle_id = window.requestIdleCallback(preload_fn, { timeout: 3000 });
        } else {
            this._preload_idle_id = setTimeout(preload_fn, 500);
        }
    },
};

export function install_pages_render(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, pages_render_methods);
}
