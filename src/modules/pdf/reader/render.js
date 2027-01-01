/**
 * 文档阅读器 · 渲染参数/DPR、_render_pdf_page_direct、提交与延迟提交、运动降级、页旋转
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_render()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { _pdf_quantize_render_dpr, NAV_PRERENDER_DISTANCE, MOUNT_IDLE_AFTER_MS, _pdf_raster_limit, _pdf_cap_render_dpr, _pdf_hard_limit_dpr } from './constants.js';

/**
 * 主线程回退的安全栅格上限（设备像素）。
 *
 * 渲染线程不可用 / 刚失败时，主线程要同步承担整页栅格化。8K fit-width A4
 * 一页 ≈ 82.4M px（≈316 MiB 画布 + 同样大的临时画布）：主线程被它堵住就是
 * 整个应用冻结，叠加显示画布与位图缓存后还极易 OOM。
 *
 * 取 24M px（96 MiB @4Bpp）的依据：
 *  - 4K fit-width A4 @1x ≈ 19.5M px 是常规高分场景里最大的页，必须原样通过；
 *  - 8K 整页被压到 ≈0.54x，仍是占位档（0.5x）以上的可用清晰度；
 *  - 96 MiB 同时也不超过一档位图缓存预算（balanced 96 MiB）。
 */
const MAIN_THREAD_SAFE_RASTER_PIXELS = 24 * 1024 * 1024;

const render_methods = {
    _create_pdf_page_layers(page_data) {
        const page_el = page_data?.page_element;
        if (!page_el) return;

        if (!page_el.querySelector('.doc-reader-pdf-canvas')) {
            // 全局 20 画布口径：满额时先不建画布（页保持无画布，可见性扫描
            // 会在名额释放后重试）；绝不绕过 cache.js 的 reserve 闸门新建。
            if (this._dr_pdf_canvas_reserve_slot?.() === false) return;
            const canvas = document.createElement('canvas');
            canvas.className = 'doc-reader-pdf-canvas';
            // 默认 300×150 画布没有有效 backing store：首次渲染的预尺寸化会把它
            // 换掉并送进显示画布池。若它也入池，几页之后池就被这些废画布占满
            // （数量上限 4），真正全尺寸的画布反而无处可放。
            canvas.__vp_default_canvas = true;
            canvas.setAttribute('aria-label', `第 ${page_data.page_num} 页`);
            page_el.appendChild(canvas);
            page_data.pdf_canvas = canvas;
            this._dr_track_live_canvas?.(page_data.index);
            page_data._dr_canvas_painted = false;
        } else {
            page_data.pdf_canvas = page_el.querySelector('.doc-reader-pdf-canvas');
            if (page_data.pdf_canvas) this._dr_track_live_canvas?.(page_data.index);
        }

    },

    /**
     * 页面栅格化 DPR——按页面角色分级，算法本体全部来自 ResolutionController。
     *
     * 本方法只做一件事：把「活动页 / 半可见邻页 / 离屏预渲染页」这一页面语义
     * 翻译成控制器的 role 分级参数。此前的 base*scale→ceil→cap4 计算是本文件
     * 的第二份 DPR 实现，与瓦片层/覆盖层各自漂移，且完全不响应「动态分辨率」
     * 开关（_adaptive_dpr_enabled 恒为 true）——现已收归控制器。
     *
     * @param {number} scale - 当前缩放级别
     * @param {boolean} is_active_page - 是否活动页
     * @param {boolean} is_visible - 是否（至少部分）在视口内
     * @returns {number} 该页的目标 DPR
     */
    _calculate_adaptive_dpr(scale, is_active_page = true, is_visible = true) {
        const res = window.ResolutionController;
        const role = is_active_page ? 'active' : (is_visible ? 'neighbor' : 'offscreen');
        if (res && typeof res.calc_tile_dpr === 'function') {
            // memoryGuard：堆内存超阈值时页面栅格化降到 1x，
            // 瓦片层无此策略，故只在此路径显式开启，保持两侧既有行为
            return res.calc_tile_dpr(scale, { role, memoryGuard: true });
        }
        // 控制器缺失属于加载顺序被破坏。此处不复刻一套公式——第二份实现会与
        // 控制器的口径静默漂移，而「页面清晰度与瓦片层不一致」极难定位。
        // 退回 1x 是安全降级（更省显存），报错让问题当场可见。
        console.error('[DocumentReader] ResolutionController 未就绪，页面栅格化降级为 1x');
        return 1;
    },

    /**
     * 运动期是否应降低页面栅格化密度（滑动 / 连续翻页）。
     *
     * 依据（真机 trace，2026-10-02）：卡顿**不在主线程**——CrRendererMain 在
     * 11.3s 跨度内没有任何 >=50ms 的任务（单次最长 49.2ms），29 个卡顿帧
     * （>50ms）中 29 个主线程都几乎空闲；GPU 进程的 >50ms 任务 100% 落在
     * 卡顿帧窗口内，单条 GPUTask 最长 314ms。即：瓶颈是 GPU 侧纹理吞吐，
     * 而主线程编排（栅格化扇出、瓦片错峰、DOM 挂载）全都不是瓶颈。
     *
     * 纹理量就是唯一有效的杠杆。1920 窗口 fit-width 的 A4 单页位图：
     *   1.5x = 2832×4005 = 45MB（静止目标密度）
     *   0.75x = 1416×2003 = 11MB（运动期上限，降 4 倍）
     * 而 _wrapper_keep_distance=8 让约 17 个包裹常驻，纹理常驻量随之
     * 从 ~765MB 降到 ~190MB。
     *
     * 进入运动即刻降、停止移动 150ms（_DR_MOTION_DPR_HOLD_MS）后升：
     * 窗口由每次手势帧续期，短暂停顿不会造成「降↔升」反复重栅格化。
     * 捏合缩放中不降密度——放大时降密度等于主动把画面做糊。
     */
    _pdf_motion_dpr_active() {
        if (this._dr_is_zooming) { this._dr_motion_dpr_until = 0; return false; }
        const now = performance.now();
        if (this._dr_renders_paused() || this._dr_flipping_rapidly()) {
            this._dr_motion_dpr_until = now + this._DR_MOTION_DPR_HOLD_MS;
            // 只有真实运动/惯性/翻页窗口续期过的 hold 才可信。纯暂停窗口
            // （例如程序化写入 _render_pause_until）不得把低密度留到手势之后：
            // 恢复补扫会先按 0.75x 栅格化，hold 到期后升清补扫又重渲一次。
            if (this._dr_motion_active?.() === true || this._dr_flipping_rapidly()) {
                this._dr_motion_dpr_gesture = true;
            }
            return true;
        }
        if (this._dr_motion_dpr_gesture !== true) this._dr_motion_dpr_until = 0;
        return now < this._dr_motion_dpr_until;
    },

    /** 运动期 DPR 上限（阶梯档值，故无需再量化；其余档位一律走向上取整保底）
     *  返回 0 / Infinity 表示「不设上限」，即完全关闭运动期降密度。 */
    _pdf_motion_dpr_cap() {
        if (!this._pdf_motion_dpr_active()) return Infinity;
        const v = Number(this._DR_MOTION_DPR_MAX);
        return (Number.isFinite(v) && v > 0) ? v : Infinity;
    },

    /**
     * 武装「运动期降密度 → 停止后升清」的补扫（勿删，否则页面永久停在低密度档）。
     *
     * 降密度在运动停止后还要维持 _DR_MOTION_DPR_HOLD_MS（长窗出，防抖动），
     * 而 _dr_on_render_resume 只在 170ms 后触发——**早于** hold 到期。此时补扫
     * 算出的 want.target_dpr 仍是低密度档，need_sharp=false，什么都不会升清。
     * 之后若用户不再有任何输入，就没有 transform 变化 → 没人再调
     * _check_page_visibility → 页面停在 0.75x 直到下次交互。
     * 故必须在 hold 到期后主动补扫一次。
     */
    _dr_arm_motion_upgrade() {
        // 缩放中不补扫（2026-12）：_dr_is_zooming 期间 _pdf_motion_dpr_active()
        // 恒为 false（缩放中不降密度），补扫算出来的也是全量目标；而缩放结束的
        // 批量刷新（_dr_set_zooming 的 finish）已经统一升清所有可见页。此处只在
        // 缩放中跳过，平移/惯性路径完全不受影响。
        if (this._dr_is_zooming) {
            if (this._dr_motion_upgrade_timer != null) {
                clearTimeout(this._dr_motion_upgrade_timer);
                this._dr_motion_upgrade_timer = null;
            }
            return;
        }
        // 已有一个在途定时器就交给它：回调到期时会按**当时**的 hold 状态复查，
        // 仍在运动就自己续排（见下方 setTimeout 回调），因此重复武装只是
        // clear+set 的定时器 churn，不改变最终补扫时刻。连续翻页时每次翻页都会
        // 走到这里（flip 探针：80 次 set + 72 次 clear，全部来自本方法）。
        if (this._dr_motion_upgrade_timer != null) return;
        const remain = Math.max(0, this._dr_motion_dpr_until - performance.now());
        // 视图代号：切标签 / 旋转 / 关文档都会经 _dr_abort_gesture 自增它并清掉
        // 本定时器；对已入队的回调（定时器刚被取出）代号是最后一道门，否则它会
        // 拿旧视图的 hold 在新文档上补扫。
        const gen = this._dr_view_generation || 0;
        this._dr_motion_upgrade_timer = setTimeout(() => {
            this._dr_motion_upgrade_timer = null;
            if (!this.is_open || gen !== (this._dr_view_generation || 0)) return;
            // 又开始动了：交给下一轮手势结束再补扫
            if (this._pdf_motion_dpr_active()) { this._dr_arm_motion_upgrade(); return; }
            this._check_page_visibility();
        }, remain + 20);
    },

    /** 计算某页当前期望的 PDF 渲染参数（渲染起点与完成后收敛检查共用，避免两处漂移）。
     *  target_dpr = 阶梯量化 → 位图宽度上限夹取 → 运动期上限夹取 → 帧缓冲硬上限夹取。
     *  四条通道都必须走，缺一条就会出现「收敛检查认为达标但实际超上限」的不一致
     *  （最后一条是画布能否存在，见 _pdf_apply_hard_limit）。 */
    _pdf_desired_render_params(page_index, page_data, is_prerender, is_placeholder = false) {
        const css_w = Math.round(parseFloat(page_data.page_element.style.width)) || page_data.page_element.clientWidth || 800;
        const scale = this.dr_scale || 1;
        // 唯一出口：帧缓冲硬上限（画布能否存在）→ 主线程安全上限（渲染线程
        // 不可用时主线程能承担多少）。两条都在所有返回路径上，避免某条分支
        // 漏夹后收敛检查与实际渲染口径不一致。
        const finish = (want) => this._pdf_apply_main_thread_cap(
            page_data, this._pdf_apply_hard_limit(page_data, want));
        if (is_placeholder) {
            // 滑动占位：手势期新进入视口的未加载页立即按固定 0.5x 栅格化——
            // 成本极低且提交豁免手势期挂起，滚动中就能上屏（先有内容再谈清晰）；
            // 停稳后由恢复补扫的 need_sharp force 判定接管升清（0.5x < 目标必触发）
            return finish({ css_w, target_dpr: 0.5 });
        }
        // 运动期上限：滑动/连点期间把「全量」压到 _DR_MOTION_DPR_MAX。
        // 占位（0.5x）比它低，不受此门影响；升清由恢复补扫的 need_sharp 驱动。
        const cap = this._pdf_motion_dpr_cap();
        // 位图宽上限随缩放增长（放大后才有清晰度余量，见 _pdf_raster_limit）。
        //
        // ⚠️ 余量只给**活动页**，不给邻页/预渲染页（2026-10-02，硬件前提：
        // 本机是 Intel UHD 核显 + 共享系统内存，无独立显存——纹理就在系统内存
        // 里，与渲染线程栅格化抢同一条内存总线）。
        // 原因：calc_tile_dpr 对邻页返回 role:'neighbor' → min(dpr,2)，放大态下
        // **窗口内每一页都会取到 dpr 2**。全页全量放大 = 常驻纹理 ×4：
        //   1920 窗口、±5 窗口约 11 页：1x 态 11×19.2MB=211MB
        //                                      2x 态 11×77MB =847MB
        // 共享内存下这是压垮性的。只给活动页则是：滚到哪页哪页才升到放大密度，
        // 邻页保持 1x，滚过去时再升——观感是渐进变清晰，而不是整屏一起暴涨。
        const is_active_page = (page_index === this.active_page_index);
        const raster_limit = _pdf_raster_limit(
            this._raster_max_dev_w, scale,
            is_active_page ? this._zoom_headroom : 1);
        // ⚠️ 运动期上限只作用于「从未渲染过、且不是预渲染」的页（2026-10-02
        // 用户实测「刚开始滑动时卡一下」，两档分辨率都复现）。另外两类页**必须
        // 排除**，否则降级省下的纹理远抵不过它带来的重分配：
        //
        // ① 已有内容的可见页：降级要一次新栅格化 + 一次画布 backing store
        //    重分配（1.25x→0.75x 即 31.5MB→11.3MB 的画布尺寸变更），而后者是
        //    本文件 _pdf_commit_render_result 注释记录的 ~200ms 帧饿头号成因。
        //    降级滞回守卫拦不住这一档（1.25 > 0.75×1.35=1.01）→ 直接触发。
        //    等于为省纹理，在滑动起手那一帧付了最大代价。
        //
        // ② 预渲染页：成果还没上屏，改小看着没事，但该页一进入视口
        //    need_sharp 立刻为真 → force 升清回全量。每页两次渲染 + 两次
        //    画布重分配，比不降级更糟。（预渲染分支的 target 同样过
        //    clamp_motion，由这里的 is_prerender 判据原样放行。）
        //
        // 真正需要「便宜」的场合已经由既有机制覆盖：滑动中新进入视口的页走
        // 0.5x 占位路径（is_placeholder，早于本函数返回，且提交豁免节流），
        // 停稳后由恢复补扫统一升清——这正是「运动期低清、停手后恢复」的正解，
        // 不需要第二套机制。
        //
        // ⚠️ 翻页目标页除外（2026-11-21）：原先连点期目标页按 0.75x 起步，
        // 停手 420ms 后 _dr_arm_motion_upgrade 再 force 升到全量 —— 实测每次
        // 连点翻页都是「两次栅格化 + 两次画布重分配 + 两次提交」，且第一下翻页
        // （_dr_note_flip 在 apply_scale 之后调用，此刻窗口尚未立起）走的却是
        // 全量，同一串连点里清晰度行为不一致。翻页是离散落点而非连续滑动，
        // 目标页按全量一次到位反而更省：省掉的那次升清重渲染正是最贵的部分。
        const clamp_motion = (d) => {
            if (page_index === this._dr_flip_target) return d;
            if (page_data.pdf_render_css_width > 0 || is_prerender) return d;
            // 翻页动画期间可见页同样豁免：程序化翻页是单帧冲量，可见页就在目标 ±1，
            // 按运动期上限先渲 0.75x 必在两帧内被全量升清取代（两次栅格化 + 两次
            // 画布换尺寸）。只在动画真的在进行时豁免（_dr_flip_anim_timer 非空），
            // 滚动/惯性中的离屏页、以及没有翻页动画时的可见页照常降密度。
            if (page_data.is_visible && this._dr_flip_anim_timer !== null) return d;
            return d > cap ? cap : d;
        };
        if (is_prerender) {
            // 预渲染分级：翻页窗口 ±10 内的页一律按全量 DPR 栅格化 ——
            // 翻页时目标页已经就绪、直接上屏，不用再等一次高清重渲染；
            // 只有窗口外的页才降 1x 省资源。
            const dist = Math.abs(page_index - (this.active_page_index || 0));
            if (dist > NAV_PRERENDER_DISTANCE) return finish({ css_w, target_dpr: 1 });
            const want = {
                css_w,
                target_dpr: _pdf_cap_render_dpr(
                    css_w,
                    _pdf_quantize_render_dpr(this._calculate_adaptive_dpr(scale, false, true)),
                    raster_limit)
            };
            // 预渲染也过运动上限：clamp_motion 的 is_prerender 分支让它原样返回
            // （预渲染页不得被降级，否则一入视口就 force 升清，每页两次渲染）。
            // 写在这里而不是省掉这次调用：调用的存在让「预渲染不得降级」由结构
            // 保证，而不是靠「这个分支恰好提前返回」。
            want.target_dpr = clamp_motion(want.target_dpr);
            return finish(want);
        }
        return finish({
            css_w,
            target_dpr: clamp_motion(_pdf_cap_render_dpr(
                css_w,
                _pdf_quantize_render_dpr(
                    this._calculate_adaptive_dpr(
                        scale,
                        page_index === this.active_page_index,
                        !!page_data.is_visible
                    )
                ),
                raster_limit))
        });
    },

    /**
     * 期望渲染参数的唯一出口：再夹一次帧缓冲硬上限（单边 16384 / 面积 2^28）。
     *
     * 前面的三条通道（阶梯量化、位图宽上限、运动期上限）都以「清晰度」为目标，
     * 唯独没有「这块画布是否可能存在」的概念。长页（高宽比很大的页面）在 8K
     * 视口下 dpr=1 就可能超过单边上限，Chromium 给黑画布且不抛异常。这里统一
     * 收敛，正常比例页在现有 DPR 下 cap 远大于目标值，结果逐项不变。
     */
    _pdf_apply_hard_limit(page_data, want) {
        want.target_dpr = _pdf_hard_limit_dpr(
            want.css_w, this._get_page_aspect(page_data), want.target_dpr);
        return want;
    },

    /**
     * 第二道上限：渲染线程不可用时，主线程最多承担多大的位图。
     *
     * 触发条件（任一）：
     *  - 宿主已永久不可用（反复崩溃被禁用 / 创建失败）；
     *  - 本页刚经历渲染线程的内存/尺寸失败（page_data._dr_main_cap_px）。
     * 渲染线程正常时恒等返回，逐项不变。
     *
     * 为什么必须进 _pdf_desired_render_params 而不是只在回退处夹一次：
     * 提交会把夹取后的 dpr 写进守卫，收敛检查再按「未夹取」的目标比较，
     * 两者不一致就会每帧安排一次重渲染（低清 → 重渲 → 低清 … 死循环）。
     */
    _pdf_main_thread_cap_px() {
        return MAIN_THREAD_SAFE_RASTER_PIXELS;
    },

    _pdf_apply_main_thread_cap(page_data, want) {
        const host = this._render_host;
        const host_dead = !!host && host.available === false;
        // 显示车道已合并到主线程：宿主恒可用但栅格化仍在主线程上，必须同样受
        // 主线程安全像素上限保护（否则 8K 整页会直接冻结 UI）。
        const host_main_thread = !!host && host.available !== false &&
            host.is_main_thread === true;
        const page_cap = Number(page_data?._dr_main_cap_px) || 0;
        if (!host_dead && !host_main_thread && !(page_cap > 0)) return want;
        const budget = page_cap > 0 ? page_cap : MAIN_THREAD_SAFE_RASTER_PIXELS;
        const aspect = this._get_page_aspect(page_data) || 0.70710678;
        // 面积 = (css_w·dpr) × (css_w·dpr / aspect) = css_w²·dpr² / aspect
        const max_dpr = Math.sqrt(budget * aspect) / Math.max(1, want.css_w);
        if (!(max_dpr > 0) || want.target_dpr <= max_dpr) return want;
        // 0.999：渲染尺寸是 ceil(viewport)，恰好等于上限时一次浮点进位就超了。
        return { ...want, target_dpr: Math.max(0.1, max_dpr * 0.999) };
    },

    /**
     * 是否 GPU/上下文丢失类渲染失败（驱动重置、设备丢失、WebGL 上下文丢失）。
     *
     * 这类失败与「PDF 解析失败」的处理完全不同：解析失败回退主线程是对的，
     * GPU 失败回退主线程却会把同一块坏掉的 GPU 路径再用一遍，而且主线程同步
     * 栅格化会直接冻结整个应用。调用方只做一次降 DPR 重试或保留占位。
     */
    _is_gpu_render_error(err) {
        if (!err) return false;
        if (err.gpu === true || err.kind === 'gpu') return true;
        return /context\s*(?:is\s*)?lost|webglcontextlost|gpu|device\s*lost|driver\s*(?:reset|crash)/i
            .test(String(err.name || '') + ' ' + String(err.message || ''));
    },

    // ====== GPU 掉线检测与统一自愈（v0.5.0 后滑动黑屏的根治点） ======
    //
    // 故障形态：滑动时 GPU/显存峰值导致 GPU 进程崩溃或驱动重置（TDR）→
    // 合成表面丢失 → 整窗短暂消失；GPU 进程重启后界面恢复，但已存在的
    // canvas（2D/bitmaprenderer）与 L1 ImageBitmap 的后备存储不会重建 →
    // 画布保持全黑。既有自愈（_dr_recover_lost_canvas）只覆盖「2D 画布
    // isContextLost + 该页恰好被重渲」这一条窄路，bitmaprenderer 画布、
    // 缺失 pdf_canvas 的零拷贝页、在途/挂起提交、L1 缓存全部在盲区里。
    //
    // 方案：一块常驻 1×1 WebGL 探针监听 webglcontextlost/restored +
    // isContextLost() 轮询兜底（部分驱动重置不发事件）+ 新探针创建成功
    // 轮询（GPU 进程重启慢于 400ms 时恢复事件可能不来）。掉线进入恢复态：
    // _dr_gpu_epoch 自增，旧代次的渲染结果/挂起提交/画布内容在提交与
    // 成图判定的每个入口被整体作废；恢复时重建显示层并强制重绘可见页。

    /** 建立常驻 GPU 探针（open 时调用；close 时 _dr_teardown_gpu_watch 成对清理）。
     *  探针本身极小（1×1，无纹理），创建失败（GPU 暂不可用）时定时器保留，
     *  每轮轮询重试创建 —— 掉线恢复后探针自动就位。 */
    _dr_setup_gpu_watch() {
        this._dr_teardown_gpu_watch();
        const watch = { canvas: null, gl: null, timer: null, on_lost: null, on_restored: null };
        this._dr_gpu_watch = watch;
        const attach = () => {
            let canvas = null;
            let gl = null;
            try {
                canvas = document.createElement('canvas');
                canvas.width = 1;
                canvas.height = 1;
                gl = canvas.getContext('webgl');
            } catch (_) { gl = null; }
            if (!gl) return false;
            watch.canvas = canvas;
            watch.gl = gl;
            watch.on_lost = (ev) => {
                // 必须 preventDefault：否则浏览器不会发 webglcontextrestored，
                // 上下文永远停在丢失态（本页探针之外别人的画布也一样）
                try { ev?.preventDefault?.(); } catch (_) {}
                this._dr_handle_gpu_lost('webglcontextlost');
            };
            watch.on_restored = () => {
                this._dr_recover_gpu_epoch('webglcontextrestored');
            };
            canvas.addEventListener('webglcontextlost', watch.on_lost);
            canvas.addEventListener('webglcontextrestored', watch.on_restored);
            return true;
        };
        attach();
        watch.timer = setInterval(() => {
            if (!this.is_open) return;
            if (this._dr_gpu_lost === true) {
                // 恢复轮询：新探针能创建且未丢失 = GPU 进程已回来。
                // webglcontextrestored 事件可能因驱动重置而缺失，这里兜底。
                if (this._dr_try_gpu_recover_probe()) this._dr_recover_gpu_epoch('probe');
                return;
            }
            if (!watch.gl) { attach(); return; }
            try {
                // 轮询兜底：部分驱动重置不发 webglcontextlost 事件
                if (watch.gl.isContextLost()) this._dr_handle_gpu_lost('poll');
            } catch (_) {}
        }, 1500);
    },

    /** 拆除 GPU 探针（close 时调用）。同时复位掉线标志：关闭期间发生的
     *  掉线不应把下一次打开钉在恢复态（下次打开会重建探针重新检测）。 */
    _dr_teardown_gpu_watch() {
        const w = this._dr_gpu_watch;
        this._dr_gpu_watch = null;
        this._dr_gpu_lost = false;
        if (!w) return;
        try {
            if (w.timer != null) clearInterval(w.timer);
            if (w.canvas) {
                if (w.on_lost) w.canvas.removeEventListener('webglcontextlost', w.on_lost);
                if (w.on_restored) w.canvas.removeEventListener('webglcontextrestored', w.on_restored);
            }
            w.gl?.getExtension?.('WEBGL_lose_context')?.loseContext?.();
        } catch (_) {}
    },

    /** 恢复探测：新建一块 1×1 探针，能创建且未丢失即视为 GPU 已恢复。
     *  探测完立即 loseContext 释放，不留常驻上下文。 */
    _dr_try_gpu_recover_probe() {
        let cv = null;
        let gl = null;
        try {
            cv = document.createElement('canvas');
            cv.width = 1;
            cv.height = 1;
            gl = cv.getContext('webgl');
            if (!gl || gl.isContextLost()) return false;
        } catch (_) { return false; }
        try { gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch (_) {}
        return true;
    },

    /**
     * GPU 掉线：进入恢复态。代次自增 + 暂停投机工作 + 作废 L1/挂起提交 +
     * 把全部页的显示层标记为「旧代次」（成图判定/提交入口按代次整体作废）。
     * L2 是 CPU 侧 PNG blob，不依赖 GPU，保留。
     * 幂等：恢复态中重复调用直接返回（轮询与事件可能同时触发）。
     */
    _dr_handle_gpu_lost(reason) {
        if (this._dr_gpu_lost === true) return;
        this._dr_gpu_lost = true;
        this._dr_gpu_epoch = (this._dr_gpu_epoch || 0) + 1;
        window.__vpOpenTrace?.mark?.('gpu:lost', { reason: String(reason || '') });
        // 取证快照（F4-A，critical 不受节流）：掉线瞬间是最有价值的现场——
        // 代次、占用、账本、滚动位置、拓扑环一并定格，落盘后再做清理。
        this._diag_flush?.('gpu-lost',
            { detail: String(reason || ''), epoch: this._dr_gpu_epoch }, true);
        console.warn('[DocumentReader] GPU 掉线，进入自愈（代次 '
            + this._dr_gpu_epoch + '）:', reason);
        // 1) 暂停投机工作：预渲染/预取/缩略图预取在恢复期只会产出黑位图，
        //    还和恢复后的重渲抢渲染线程槽位
        try { this._render_host?.cancel_queued_prerenders?.(new Set()); } catch (_) {}
        this._dr_stop_prerender_pump?.();
        this._cancel_sidebar_thumb_prefetch?.();
        // 2) L1 ImageBitmap 整体作废：GPU 进程重启后它们的后备存储已分离
        //    （宽高归零或内容全黑），留着只会在回贴时画出黑图。
        //    逐条 close 而不是 _bitmap_cache_clear：后者还会清 L2（CPU 侧，
        //    不受 GPU 掉线影响，回访加速价值仍在）。
        this._archive_epoch = (this._archive_epoch || 0) + 1;
        this._archive_queue = null;
        for (const c of this._archive_pinned || []) { c.width = 0; c.height = 0; }
        this._archive_pinned = null;
        for (const idx of [...(this._page_bitmap_cache?.keys() || [])]) {
            const e = this._page_bitmap_cache.get(idx);
            this._page_bitmap_cache.delete(idx);
            this._bitmap_cache_bytes = Math.max(0, (this._bitmap_cache_bytes || 0) - (e?.bytes || 0));
            try { e?.bitmap?.close?.(); } catch (_) {}
        }
        // 3) 挂起提交/回贴快照/离屏换帧全部丢弃：旧代次位图不得回贴，
        //    也不得按归属写进缓存（_dr_drop_commit_job 只 close 不写表）
        for (const job of [...this._deferred_commits.values()]) this._dr_drop_commit_job(job);
        this._deferred_commits.clear();
        for (const job of [...(this._dr_flush_jobs?.values() || [])]) this._dr_drop_commit_job(job);
        this._dr_flush_jobs?.clear();
        this._dr_flush_held_bytes = 0;
        this._idle_canvas_swaps?.clear();
        // 4) 逐页显示层复位：代次标记置 -1（旧内容立即判无效），守卫清零，
        //    渲染代次前移（在途旧结果在提交处被 seq/代次双重丢弃）。
        //    空白补扫的节流/打击计数一并清零：恢复后的重渲是新场景，
        //    不该继承掉线前攒下的 strikes（否则一恢复就落进 30s 软接管档）。
        for (const pd of this.page_manager?.pages_list || []) {
            if (!pd) continue;
            pd._dr_display_epoch = -1;
            pd._dr_bmp_epoch = -1;
            pd.pdf_render_css_width = 0;
            pd.pdf_render_dpr = 0;
            pd._dr_canvas_painted = false;
            pd._dr_commit_pending = false;
            pd.pdf_render_seq = (pd.pdf_render_seq || 0) + 1;
            pd.pdf_render_promise = null;
            pd.pdf_render_inflight = null;
            pd._dr_render_worker_active = false;
            pd._dr_placeholder_done = false;
            pd._dr_blank_force_at = 0;
            pd._dr_blank_rearm = 0;
            pd._dr_blank_strikes = 0;
            pd._dr_blank_strike_key = null;
            pd._dr_blank_soft_at = 0;
            pd._dr_blank_soft_next = 0;
        }
        // 5) 纹理压力状态复位：占用已随 L1/画布作废，恢复后重新测量
        this._texture_pressure_level = 0;
        this._texture_pressure_deferred = false;
    },

    /**
     * GPU 恢复（webglcontextrestored 或恢复探测成功）：退出恢复态，
     * 重建批注瓦片/覆盖层/侧边栏缩略图等画布模块，强制重绘可见页，
     * 重新武装空白补扫。幂等：非恢复态调用直接返回。
     */
    _dr_recover_gpu_epoch(reason) {
        if (this._dr_gpu_lost !== true) return;
        this._dr_gpu_lost = false;
        window.__vpOpenTrace?.mark?.('gpu:restored', { reason: String(reason || '') });
        // 取证快照（F4-A，critical）：恢复瞬间定格「掉线持续了多久、恢复后
        // 重建了什么」，与 gpu-lost 快照成对构成完整时间线。
        this._diag_flush?.('gpu-restored', { reason: String(reason || '') }, true);
        console.info('[DocumentReader] GPU 已恢复，重建显示层:', reason);
        // 探针重建：旧上下文已失效（restored 路径）或根本创建失败（掉线期间）
        this._dr_setup_gpu_watch();
        // 批注瓦片/覆盖层：tile 画布同样被掉线打黑，有笔迹的可见/活动页整体重建
        const pages = this.page_manager?.pages_list || [];
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd?.page_element || !(pd.stroke_history?.length > 0)) continue;
            if (!(pd.is_visible || i === this.active_page_index)) continue;
            this._destroy_page_tiles?.(i);
            pd._tiles_deferred = false;
            pd.is_tiles_initialized = false;
            this._resize_page_layout?.(i, this._get_page_base_width());
            this._init_page_tiles?.(i);
            this._update_overlay_size?.(i);
        }
        // 侧边栏缩略图缓存：内容来自已作废的 L1 位图，整体释放后按需重栅格化
        this._release_sidebar_thumbnail_cache?.();
        // 小黑板：可见瓦片整体重栅格化（其画布同样可能被掉线打黑）
        window.blackboardManager?._bb_refresh_dirty_visible?.();
        // 强制重绘可见页 + 重新武装空白补扫（GPU 重启可能慢于补扫的两轮 200ms，
        // 补扫的 force/软接管通道负责兜住迟到者）
        this._check_page_visibility();
        this._dr_arm_blank_sweep?.();
        this._dr_arm_motion_upgrade?.();
    },

    /**
     * 有界等待：外部依赖（渲染线程、pdf.js 任务）可能永不落地。
     *
     * 一个永不 settle 的 await 会让本函数的 finally 永不执行，
     * `_render_in_flight` 就永远不归还；几个这样的请求之后，整份文档的每一页
     * 都排在那道闸门前（真机日志：inflight 3 = cap 3，补扫反复接管同一页）。
     * 上限是性能参数不是正确性参数：超时只放弃**这一次**等待，计数在 finally
     * 归还，下一轮补扫/可见性扫描会重新发起。
     *
     * 不用 AbortController：底层是 Web worker 消息与 pdf.js RenderTask，
     * 它们没有统一的取消接口；调用方在超时后各自尽力取消（见使用处）。
     */
    _await_bounded(promise, ms, label) {
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error('渲染等待超时: ' + label);
                err.name = 'RenderTimeoutError';
                reject(err);
            }, ms);
        });
        return Promise.race([promise, timeout]).finally(() => {
            if (timer !== null) clearTimeout(timer);
        });
    },

    async _render_pdf_page_direct(page_index, force = false, is_prerender = false, is_placeholder = false) {
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data || page_data.render_mode !== 'pdfjs') return;

        // 实验性透明文字选择层：与栅格路径**并行**启动，不 await。
        // pipeline.render() 恒返回 false（视觉 100% 由下面的旧栅格路径提供，
        // 选择层只承载文本选择/搜索，见 pipeline.js 头注释）：
        //  - await 只会把「文本流读取 + TextLayer.render」的时长串行加在栅格派发
        //    之前，慢文本层 = 整页上屏被推迟，收益为零；
        //  - 生命周期不依赖这个 promise：在途构建由 __hybrid_pending 记号认领，
        //    release / close / on_hidden 会同步作废并摘掉它已插入的容器，
        //    alive() 再复核开关、页身份与容器（见 pipeline.js）；
        //  - catch 兜底：管线内部已 try/catch 恒 resolve(false)，这里只防将来
        //    回归成 reject 时冒出 Uncaught (in promise)。
        const hybrid_task = this._hybrid?.render(page_index, page_data, {
            is_prerender, is_placeholder,
        });
        hybrid_task?.catch?.(() => {});

        // 手势期暂停渲染启动：缩放全程 + 平移/惯性静默窗口（120ms）内，
        // 新渲染与升清接管一律挂起，把手势帧完整让给 transform 合成。
        // 恢复零遗漏：_check_page_visibility 每次都对可见页重触发
        // _on_page_visible，静默后由 _dr_on_render_resume / 缩放结束批量刷新
        // 统一补扫；失败重试、收敛跟进等 force 路径同样挂起（各自有补扫通道）。
        // 首屏渲染豁免：打开后的首帧内容不因用户立刻拖动而延迟。
        // 预渲染：静止时照常（低 DPR 后台栅格化是防白屏机制），但**连续运动期间
        // 一律暂停** —— 滑动时预渲染只会在窗口移动后作废，还和可见页抢渲染线程/GPU。
        // 停手后由恢复路径重新武装。
        // 低清占位不暂停：滑动到未加载页时白屏整段手势期不可接受，
        // 0.5x 占位渲染由 _on_page_visible 显式发起（触发点自控频次）。
        // GPU 掉线恢复期一律不启动：此刻任何栅格化都只产出黑位图，
        // 还白占渲染线程槽位；恢复入口（_dr_recover_gpu_epoch）会强制重绘。
        if (this._dr_gpu_lost === true) return;
        const motion_pause = is_prerender && this._dr_motion_active?.() === true;
        if (!is_placeholder &&
            !(this._pending_first_render && page_index === this.active_page_index) &&
            (motion_pause || (!is_prerender && this._dr_renders_paused()))) {
            return;
        }
        // 快速滑动渲染策略：
        // - aggressive(超低配)：滚动中暂停所有图片渲染；停止后仅低清；100ms后高清
        // - balanced(普通)：滚动中暂停高清、保留低清；停止后低清；100ms后高清
        // - highmem(高内存)：不禁低清晰（不强制降级），但仍遵守停稳100ms后再升高清
        const _scrollMode = (typeof this._dr_scroll_render_mode === 'function') ? this._dr_scroll_render_mode() : (this._dr_scroll_render_phase || 'highres');
        const _scrollProfile = (typeof this._dr_scroll_render_profile === 'function') ? this._dr_scroll_render_profile() : ((this._high_memory_mode === true) ? 'highmem' : (this._extreme_low_spec === true ? 'aggressive' : 'balanced'));
        if (_scrollMode === 'scrolling') {
            if (_scrollProfile === 'aggressive') return; // 超低配：暂停所有图片渲染
            if (!is_placeholder) return; // 普通/高内存：滚动中暂停高清，仅低清
        }
        if (_scrollMode === 'lowres' && !is_placeholder) {
            if (_scrollProfile !== 'highmem') {
                // 停止滑动后先出低清图：将高清请求降级为低分辨率占位渲染
                if (!(this._pending_first_render && page_index === this.active_page_index)) {
                    is_placeholder = true;
                }
            }
            // highmem: 不降清晰
        }
        // 翻页分级渲染窗口（flip-window.js）：stage 1 只放行 0.5x 占位，
        // stage 3 之前不放行任何预渲染 / 预暖。占位是防白屏路径，永远豁免。
        if (!is_placeholder && this._dr_flip_window_blocks_render?.(is_prerender, page_index) === true) {
            return;
        }

        if (page_data.pdf_render_promise && !force) return page_data.pdf_render_promise;

        // 该页渲染已完成但结果提交仍挂起（手势期）：位图待回贴、守卫值即将写入，
        // 不必（也不应）对相同参数重复栅格化。以挂起表为准：布尔标志在页面
        // 隐藏/卸载后可能残留，单看它会挡住回视后的渲染（偶发白屏）。
        if (!force && this._dr_has_pending_commit(page_index)) return;
        // force 也不重复栅格化「本代次已有完成结果、只是还没回贴」的页：
        // 回贴快照期间任务不在 _deferred_commits 里（见 _dr_flush_jobs），重渲会
        // 让页代次前移、快照里的成果全部按过期丢弃（位图白做、画布白换一次）。
        // 回贴后的收敛检查若发现参数仍不达标，会再发起升清。
        if (force && this._dr_pending_commit_seq(page_index) === page_data.pdf_render_seq) return;

        const folder = this._get_active_folder();
        if (!folder?.pdfDoc || !page_data.page_element) return;

        // GPU 崩溃/上下文丢失后先换掉已黑的画布，否则下面的渲染会画进一个
        // 永远黑着的上下文（尺寸守卫还会认为它已就绪）。
        this._dr_recover_lost_canvas(page_data);
        this._create_pdf_page_layers(page_data);
        // GPU 代次：本次渲染的结果只允许提交进当前代次的显示层。
        // 掉线后旧代次的在途结果在 _pdf_commit_render_result 入口整体丢弃
        // （调用方按未提交处理：位图 close、不入缓存）。
        page_data._dr_render_epoch = this._dr_gpu_epoch || 0;

        const desired = this._pdf_desired_render_params(page_index, page_data, is_prerender, is_placeholder);
        const css_w = desired.css_w;
        // 可变的：渲染线程失败时会在本次调用内重新夹到主线程安全上限
        let target_dpr = desired.target_dpr;
        if (!force &&
            page_data.pdf_render_css_width === css_w &&
            page_data.pdf_render_dpr === target_dpr &&
            this._dr_page_has_display_content(page_data)) {
            return;
        }

        // 降档滞回：缩小时若现有渲染仅高出目标一档以内（最多多花约 1.7 倍像素），
        // 保留现有位图不降档——阶梯边界附近来回缩放时，若每次跨界都重渲染，
        // 「放大↔缩小」振荡会让全部可见页反复栅格化。清晰度无损（现有渲染
        // 密度高于目标），只多占显存；跨页虚拟化卸载与位图缓存预算最终回收。
        // 放大方向不设滞回：模糊可感知，升清永远执行。
        if (!force && !is_prerender &&
            page_data.pdf_render_css_width === css_w &&
            page_data.pdf_render_dpr > target_dpr &&
            page_data.pdf_render_dpr <= target_dpr * 1.35 &&
            this._dr_page_has_display_content(page_data)) {
            return;
        }

        // 分配新画布之前先兜底总量：反复缩放时整页画布会一页页堆积，
        // 几块 8K 就能把 GPU 进程撑爆（整窗黑掉）。
        this._enforce_live_page_canvas_cap();

        // 显示画布预尺寸化（2026-11-21）：新页/回翻页的画布若无有效内容，换入
        // 一块**已按目标位图尺寸分配好 backing store** 的画布（来自虚拟化归还
        // 的池，池空才新建）。提交期同尺寸守卫命中 → 零重分配。真机单次重分配
        // 引起 ~200ms rAF 帧饿，是翻页卡顿的物理元凶（见提交处注释）。
        // 不在有内容时换：那会让页面在异步渲染期间空白，原子换帧只能在提交期。
        // 放在位图缓存快速路径之前：精确命中/旧位图回贴看到的已是目标尺寸。
        if (!page_data.pdf_render_css_width) {
            const pw = page_data.page_width || 595;
            const ph = page_data.page_height || 842;
            const expect_w = Math.ceil(css_w * target_dpr);
            const expect_h = Math.ceil(ph * css_w * target_dpr / pw);
            const old = page_data.pdf_canvas;
            if (expect_w > 0 && expect_h > 0 &&
                (!old || old.width !== expect_w || old.height !== expect_h)) {
                const fresh = this._acquire_display_canvas(expect_w, expect_h);
                if (fresh) {
                    fresh.style.width = '100%';
                    fresh.style.height = '100%';
                    if (old && old.parentNode) old.parentNode.replaceChild(fresh, old);
                    else if (page_data.page_element) page_data.page_element.prepend(fresh);
                    page_data.pdf_canvas = fresh;
                    this._dr_track_live_canvas?.(page_index);
                    page_data._dr_canvas_painted = false;
                    this._release_display_canvas(old);
                }
            }
        }

        // 位图缓存快速路径：该页曾以相同参数渲染、后被虚拟化卸载（守卫已清零，
        // 画布可能是 width=0 的旧元素或新建的默认 300px 元素）
        // → 直接回贴缓存位图，零重栅格化。卸载-重访循环不再触发重渲染。
        if (page_data.pdf_canvas && !page_data.pdf_render_css_width) {
            const cached = this._bitmap_cache_get(page_index, css_w, target_dpr);
            if (cached) {
                const my_seq0 = (page_data.pdf_render_seq = (page_data.pdf_render_seq || 0) + 1);
                // cacheable=false：位图本就在缓存中，commit 不得重复入缓存
                this._pdf_commit_render_result(
                    page_index, page_data, cached.bitmap,
                    cached.bitmap.width, cached.bitmap.height,
                    css_w, target_dpr, my_seq0, is_prerender || is_placeholder, false, is_placeholder);
                return;
            }
            // 防白屏：同宽度、较低 DPR 的旧位图先回贴占位，
            // 高清渲染在途期间该页立即有内容（翻页升清无空白窗口）
            const stale = this._bitmap_cache_peek(page_index, css_w);
            if (stale) {
                const c0 = page_data.pdf_canvas;
                // 绝不把刚按目标 DPR 预分配好的画布缩小去迁就旧位图：随后到来的
                // 全量提交还要把它放大回来，一次回翻就是两次 backing store 重分配。
                // 旧位图本就是低清占位，按现有画布尺寸拉伸绘制即可（视觉等价，
                // 零重分配）。只有画布确实无 backing store 时才按位图尺寸分配。
                if (!(c0.width > 0) || !(c0.height > 0)) {
                    c0.width = stale.bitmap.width;
                    c0.height = stale.bitmap.height;
                }
                const ctx0 = c0.getContext('2d', { alpha: false });
                ctx0.setTransform(1, 0, 0, 1, 0, 0);
                ctx0.fillStyle = '#fff';
                ctx0.fillRect(0, 0, c0.width, c0.height);
                ctx0.drawImage(stale.bitmap, 0, 0, c0.width, c0.height);
                page_data._dr_canvas_painted = true;
                // 代次标记：本路径不经过 _pdf_commit_render_result，必须自行写入，
                // 否则掉线后该页的旧代次内容会被成图判定误认为有效
                page_data._dr_display_epoch = this._dr_gpu_epoch || 0;
                c0.style.width = Math.ceil(css_w) + 'px';
                c0.style.height = Math.ceil(css_w / this._get_page_aspect(page_data)) + 'px';
                // 占位请求到此为止：缓存位图密度必然 >= 0.5x 占位目标，
                // 再跑一次 0.5x 渲染纯属浪费，还会把刚回贴的高清位图反向降级
                if (is_placeholder) return;
            }
        }

        // 渲染序列号：异步渲染期间若又启动了更新的渲染（连续缩放/可见化接管），
        // 旧结果在完成后必须丢弃——否则低分辨率的旧任务会反向覆盖新画面，
        // 或把守卫值改写成过期参数（表现为动态分辨率时好时坏、无法稳定复现）
        const my_seq = (page_data.pdf_render_seq = (page_data.pdf_render_seq || 0) + 1);
        // 阶段标记（只写字段，不改变行为）：promise 卡死时，补扫快照能直接说出
        // 它停在哪个 await 上，而不是只知道「挂了很久」。
        page_data._dr_render_stage = 'start';

        // 在途渲染参数快照：调用方（_on_page_visible 升清判定）据此区分
        // "正在渲染的已是目标清晰度"与"在途的是低清预渲染需 force 接管"，
        // 避免对已达标渲染重复 force 造成取消-重启抖动
        const my_inflight = { css_w, dpr: target_dpr };
        page_data.pdf_render_inflight = my_inflight;
        // 真实渲染（非占位）已启动：手势占位使命完成，恢复触发资格
        if (!is_placeholder && !is_prerender) page_data._dr_placeholder_done = false;

        // 记录被本次调用覆盖前的旧渲染 promise：force 路径下会 cancel 旧渲染任务，
        // 旧任务以 RenderingCancelledException reject。本调用自身用本地 const 引用其 promise，
        // 避免后续 force 调用改写 page_data.pdf_render_promise 后，原调用误 await 到新 promise、
        // 导致旧 promise 的取消异常无人捕获 → Uncaught (in promise)
        const prev_render_promise = page_data.pdf_render_promise;

        const render_promise = (async () => {
            // 并发节流：非首屏且已在途渲染达上限 → 让出主线程到下一帧再启动，
            // 摊平首屏/滚动时多页同现的渲染峰值（避免 getPage+drawImage 在主线程堆叠卡顿）。
            // 可见性驱动的真实渲染比预渲染多占一个槽位：翻页时下一页的升清渲染
            // 不会被后台预渲染队列挤占饿死（否则要等滚动停止才轮得到，表现为
            // "翻到两页中间时下一页持续模糊"）
            const _is_first = this._pending_first_render && page_index === this.active_page_index;
            const render_cap = is_prerender ? this._RENDER_MAX : this._RENDER_MAX + 1;
            // 槽位等待的逃生上限（见下方循环）。8 秒在正常并发闸门下绝无可能：
            // 一页整页栅格化是百毫秒级，8K 巨页也就数秒。
            const _SLOT_WAIT_MAX_MS = 8000;
            const slot_wait_start = performance.now();
            // 复查循环（不是单次 if）：多个请求会在同一帧排队等 rAF，下一帧全部
            // 从 await 恢复；不复查的话每个都无条件 `_render_in_flight++`，并发
            // 瞬间超上限数倍，闸门形同虚设。JS 单线程保证「复查 + 自增」之间
            // 不会被其它等待者插入，先醒来的占位、其余继续让出。
            while (!_is_first && this._render_in_flight >= render_cap) {
                page_data._dr_render_stage = 'slot';
                await new Promise(r => requestAnimationFrame(r));
                if (!this.is_open) return;
                const pd_chk = this.page_manager.pages_list[page_index];
                if (!pd_chk || pd_chk.render_mode !== 'pdfjs' || !pd_chk.page_element) {
                    // 等待期间页面被卸载：本次渲染作废。必须清空 2477 行已写入的
                    // pdf_render_promise，否则下次重建后 2458 行守卫会直接返回这个
                    // resolved 的空 promise，页面永久不渲染（远页空白的根因）。
                    page_data.pdf_render_promise = null;
                    return;
                }
                // 槽位可能已焊死：并发计数只在每个渲染的 finally 里归还，只要有一个
                // 在途渲染永不落地（渲染线程无响应 / 旧 promise 卡死），计数就永远
                // 停在上限，此后**整份文档的每一页**都排在这道闸门前，表现为整屏
                // 空白、且没有任何页面有失败可重试。上限是性能参数不是正确性参数：
                // 放行只会短暂多跑一个栅格化，而死等的代价是全部页面。
                // 每 8 秒最多放行一个，避免等待者同一帧集体冲出把峰值放大数倍。
                const now_wait = performance.now();
                if (now_wait - slot_wait_start >= _SLOT_WAIT_MAX_MS &&
                    now_wait - (this._render_slot_escape_at || 0) >= _SLOT_WAIT_MAX_MS) {
                    this._render_slot_escape_at = now_wait;
                    this._dr_diag?.('render-slot-wedge', {
                        page: page_index + 1, inflight: this._render_in_flight, cap: render_cap,
                    });
                    console.warn('[reader] 渲染槽位长时间未释放，放行本页渲染', {
                        page: page_index + 1, inflight: this._render_in_flight, cap: render_cap,
                    });
                    break;
                }
            }
            this._render_in_flight++;
            try {
            if (force && page_data.pdf_render_task) {
                // 先取出与本 task 同源的 promise，再 cancel：取消会同步 reject 它。
                // 两处兜底都要挂 —— task promise 是直接被 reject 的那个，外层
                // render_promise 是旧调用方 await 的那个。只兜其中一个仍可能漏。
                const cancelled_task_promise = page_data.pdf_render_task_promise;
                page_data.pdf_render_task.cancel?.();
                page_data.pdf_render_task = null;
                page_data.pdf_render_task_promise = null;
                try { cancelled_task_promise?.catch(() => {}); } catch (_) {}
                try { prev_render_promise?.catch(() => {}); } catch (_) {}
            }
            // force 取消：渲染线程在途请求一并停掉（旧结果同样会被 seq 丢弃，
            // 提前取消是为了释放 worker 渲染槽位给新请求）
            if (force && page_data._dr_render_worker_active) {
                this._render_host?.cancel_render(page_data.page_num);
                page_data._dr_render_worker_active = false;
            }

            // L2 位图缓存：L1 未命中时尝试解码之前无损压缩留存的副本。
            // 命中则按与真实渲染相同的代次/可见性守卫提交并结束本次渲染；
            // 未命中或竞态失败则继续正常栅格化（行为与没有 L2 时完全一致）。
            // 占位请求不查：L2 只存全清位图，占位目标是 0.5x，参数不会相等。
            // 先同步查一次再 await：没有条目时绝不能多让出一个微任务，
            // 那会改变渲染启动的时序（实测多出 3 次重复栅格化）。
            // 预算为 0（L2 关闭 / 未装配 L2 的局部测试）时直接跳过。
            if (!is_placeholder && this._bitmap_l2_max_bytes > 0) {
                // 只查一次：把命中条目直接交给 _bitmap_l2_restore，不在它内部再查
                // 一遍（二次查询会重复刷新 last_use，两处条件也容易静默漂移）。
                const l2_entry = this._bitmap_l2_lookup(page_index, css_w, target_dpr);
                if (l2_entry && await this._bitmap_l2_restore(
                    page_index, page_data, css_w, target_dpr, my_seq, is_prerender, l2_entry)) {
                    return;
                }
            }

            // ====== 渲染线程路径：栅格化完全离开主线程 ======
            // 任何失败（未创建成功/打开失败/渲染出错）都落回下方主线程 pdf.js 路径，
            // 渲染线程是纯加速层，不承担正确性。
            //
            // 系统字体补全（2026-12 改造）：worker 里已能用 document shim + FontFace
            // 正确渲染未嵌入字体的特殊字符（见 render-worker.js 的 _fontDocumentShim）。
            // 开关经 pdfDoc._vpUseSystemFonts 随 open 消息传给 worker，因此**不再**
            // 因开启补全就把每页渲染赶回主线程（那正是"加载后点击/批注卡"的真凶）。
            {
                const worker_host = (this._render_host && this._render_host.available)
                    ? this._render_host
                    : await this._ensure_render_host();
                if (!worker_host) {
                    this._note_render_fallback('host-unavailable');
                    // 渲染线程不可用：主线程回退必须带上安全像素上限，否则 8K
                    // 整页会同步堵死主线程。宿主对象存在时由它的 available 旗标
                    // 统一判定（_pdf_apply_main_thread_cap），不写页级标记，免得
                    // 渲染线程恢复后该页仍被旧标记压住；只有宿主对象整个不存在
                    // （模块加载失败）才需要页级兜底。
                    if (!this._render_host) {
                        const main_cap = this._pdf_main_thread_cap_px?.();
                        if (main_cap > 0) page_data._dr_main_cap_px = main_cap;
                    }
                }
                // 首帧绝不等渲染线程的文档解析：主线程已经有同一份解析好的文档，
                // 直接画出来。大文档在渲染线程里再解析一次可能比第一次还久，
                // 等它等于把首屏按两次解析结算。后台预热照常进行，后续页仍用 worker。
                const skip_worker_for_first = _is_first && !worker_host?.has_document?.(folder.pdfDoc);
                if (skip_worker_for_first) window.__vpOpenTrace?.mark?.('render:first-main');
                let worker_done = false;
                if (worker_host && !skip_worker_for_first && page_data.pdf_render_seq === my_seq) {
                    page_data._dr_render_stage = 'worker-open';
                    let opened = false;
                    try {
                        opened = await this._await_bounded(
                            worker_host.ensure_document(folder.pdfDoc),
                            this._render_wait_max_ms || 20000, 'worker-open');
                    } catch (_) {
                        // 打开超时 = 渲染线程本轮不可用：按未打开处理，走主线程，
                        // 而不是把整页渲染判失败（那会触发失败重试与全局连败）。
                        this._note_render_fallback('document-open-timeout');
                    }
                    if (!opened) {
                        this._note_render_fallback('document-open-failed');
                        // 打开失败/退避中：主线程是唯一路径，同样按安全上限栅格化。
                        const main_cap = this._pdf_main_thread_cap_px?.();
                        if (main_cap > 0) page_data._dr_main_cap_px = main_cap;
                    }
                    if (opened && page_data.pdf_render_seq === my_seq) {
                        page_data._dr_render_worker_active = true;
                        // GPU/上下文丢失时最多降一半 DPR 重试一次。attempt_dpr 是
                        // 本次真实请求的密度：重试成功后提交/守卫都按它记录，
                        // 不能让守卫写着全量而位图只有一半（收敛检查会因此每帧重渲）。
                        let attempt_dpr = target_dpr;
                        let gpu_retry_used = false;
                        try {
                            for (;;) {
                            // 在途位图字节闸门：条数上限（2）不懂位图多大，4K 一页
                            // ≈78MB，两条在途就是 156MB 常驻。上限取位图缓存预算
                            // （档位值），1080p 一页远小于它，行为与只按条数一致；
                            // 4K 自动串行成一次一份。
                            worker_host.set_inflight_byte_cap?.(this._bitmap_cache_max_bytes || 0);
                            const est_w = Math.ceil(css_w * attempt_dpr);
                            const est_h = est_w > 0
                                ? Math.ceil(est_w / (this._get_page_aspect(page_data) || 0.70710678))
                                : 0;
                            // 渐进帧门控：只给「用户正看着的空白页首次渲染」开。
                            // 已有内容的升清/占位页保留原画面，不闪中间态；
                            // 手势/落笔/非活动页/预渲染/缩略图一律不开（避免
                            // 中间帧纹理上传挤进手势帧或拖慢缩略图队列）。
                            // 实测 p1 封面页首帧 2845ms → 568ms，全程 LoAF/
                            // 帧饿仍为 0（单次显示画布 blit max 16.9ms）。
                            const can_partial = !is_prerender && !is_placeholder &&
                                page_index === this.active_page_index && page_data.is_visible &&
                                !page_data._dr_canvas_painted && !page_data._dr_bmp_active &&
                                !this._dr_renders_paused() &&
                                !this._dr_annotation_drawing_active() && !this.is_drawing;
                            page_data._dr_render_stage = 'worker-render';
                            let res;
                            try {
                                res = await this._await_bounded(worker_host.render(
                                    // 占位按可见页优先级派发（unshift 队首 + 不可被预渲染抢占）：
                                    // 它服务的是用户正看着的页面，不能排在预渲染后面
                                    page_data.page_num, css_w, attempt_dpr, is_prerender && !is_placeholder,
                                    this._page_rotation,
                                    // 渲染代次：旧请求晚到时不得取消更新的请求（白屏根因之一）。
                                    {
                                        est_bytes: est_w * est_h * 4, render_seq: my_seq,
                                        ...(can_partial ? {
                                            partial_frames: true,
                                            on_partial_frame: (src, w, h) =>
                                                this._dr_paint_partial_frame(
                                                    page_index, page_data, src, w, h, my_seq),
                                        } : {}),
                                    }),
                                    this._render_wait_max_ms || 20000, 'worker-render');
                            } catch (err) {
                                if (err?.name === 'RenderingCancelledException') throw err;
                                // 上下文丢失/GPU 类失败：空白页降一半密度重试一次；
                                // 已有内容的页直接保留现有画面（不折腾）。
                                if (!gpu_retry_used && this._is_gpu_render_error(err)
                                    && attempt_dpr > 0.5 && !(page_data.pdf_render_css_width > 0)) {
                                    gpu_retry_used = true;
                                    attempt_dpr = Math.max(0.5, attempt_dpr * 0.5);
                                    // 在途快照写真实密度：升清判定据此知道这次在途是低清的。
                                    my_inflight.dpr = attempt_dpr;
                                    this._note_render_fallback('gpu-retry', err);
                                    continue;
                                }
                                throw err;
                            }
                            target_dpr = attempt_dpr;
                            my_inflight.dpr = target_dpr;
                            page_data._dr_render_worker_active = false;
                            // 渲染线程证明可用：解除本页的主线程安全上限。
                            if (page_data._dr_main_cap_px) delete page_data._dr_main_cap_px;
                            // 渲染期间又被更新的渲染接管 → 丢弃结果（含位图）
                            if (page_data.pdf_render_seq !== my_seq) {
                                try { res.bitmap.close(); } catch (_) {}
                                return;
                            }
                            // 真实页面尺寸对齐（与主线程路径 base_viewport 赋值等价）
                            if (res.pageW && (page_data.page_width !== res.pageW ||
                                              page_data.page_height !== res.pageH)) {
                                page_data.page_width = res.pageW;
                                page_data.page_height = res.pageH;
                                this._refresh_page_aspect(page_data);
                            }
                            const committed = this._pdf_commit_render_result(
                                page_index, page_data, res.bitmap, res.width, res.height,
                                // 占位复用预渲染的提交豁免：手势期 ImageBitmap 立即换帧上屏
                                css_w, target_dpr, my_seq, is_prerender || is_placeholder, true, is_placeholder);
                            if (!committed) {
                                // 位图未入缓存（过期/不可见）：必须显式释放
                                try { res.bitmap.close(); } catch (_) {}
                            }
                            worker_done = true;
                            break;
                            }
                        } catch (err) {
                            page_data._dr_render_worker_active = false;
                            if (err?.name === 'RenderingCancelledException') {
                                throw err; // 取消属预期路径，交给上层统一吞掉
                            }
                            if (err?.name === 'RenderTimeoutError') {
                                // 超时只是本调用放弃；宿主里的条目还在，尽力取消，
                                // 让槽位立即释放（cancel_render 已同步清账）。
                                try { this._render_host?.cancel_render(page_data.page_num); } catch (_) {}
                            }
                            this._note_render_fallback('render-error', err);
                            if (this._is_gpu_render_error(err)) {
                                // GPU 类失败：记下主线程安全上限。已有内容 → 保留画面；
                                // 空白页 → 按已降到的最低密度在主线程补一张（绝不整页全量）。
                                const main_cap = this._pdf_main_thread_cap_px?.();
                                if (main_cap > 0) page_data._dr_main_cap_px = main_cap;
                                if (page_data.pdf_render_css_width > 0) return;
                                target_dpr = Math.max(0.5, Math.min(target_dpr, attempt_dpr));
                                my_inflight.dpr = target_dpr;
                            // 内存/尺寸类失败，或线程崩溃/退避中（retryable）：记下安全
                            // 上限（收敛检查据此看到同一个目标，不会每帧重渲）。内存/
                            // 尺寸类失败且已有内容时保留现状，不再折腾主线程。
                            } else if (err?.memory === true || err?.too_large === true || err?.retryable === true) {
                                const main_cap = this._pdf_main_thread_cap_px?.();
                                if (main_cap > 0) page_data._dr_main_cap_px = main_cap;
                                if ((err?.memory === true || err?.too_large === true) &&
                                    ((page_data.pdf_render_css_width > 0) ||
                                        (page_data.pdf_canvas?.width > 0))) {
                                    return;
                                }
                            }
                        }
                    }
                }
                if (worker_done) {
                    page_data._vp_render_path = 'worker';
                    return;
                }
                // 被更新的渲染接管（seq 前移）：旧结果在提交时注定被丢弃，
                // 不得再落到主线程栅格化一遍（那是同步阻塞渲染主线程的整页工作）。
                // 只有「渲染线程不可用/打开失败」才该回退主线程，此时 seq 未变。
                if (page_data.pdf_render_seq !== my_seq) return;
                // else：走下方主线程路径（worker 失败时才回退）
                // 本次调用里刚设置的页级安全上限要立即生效：重新按它夹一次目标，
                // 否则「内存失败 → 同一调用内主线程全分辨率栅格化」正好是要治的级联。
                // 可选调用：本方法可被单独切出执行（此时没有该扩展方法，保持原目标）。
                const capped = this._pdf_apply_main_thread_cap?.(page_data, { css_w, target_dpr });
                if (capped?.target_dpr > 0) target_dpr = capped.target_dpr;
                // 在途参数快照同步：升清判定按它区分「在途已是目标」与「在途是低清」
                my_inflight.dpr = target_dpr;
            }

            page_data._vp_render_path = 'main';

            let pdf_page = this._pdf_page_cache.get(page_index);
            if (!pdf_page) {
                page_data._dr_render_stage = 'main-getpage';
                pdf_page = await this._await_bounded(
                    folder.pdfDoc.getPage(page_data.page_num),
                    this._render_wait_max_ms || 20000, 'main-getpage');
                this._pdf_page_cache.set(page_index, pdf_page);
                this._pdf_page_cache_evict();
            } else {
                // 真 LRU touch：Map 迭代序 = 插入序，命中不重插会退化为 FIFO 驱逐
                this._pdf_page_cache.delete(page_index);
                this._pdf_page_cache.set(page_index, pdf_page);
            }
            try {
                // 有效旋转 = 页面自己的 /Rotate + 用户旋转。**不能**直接传
                // this._page_rotation（默认 0）——那会把 PDF 声明的 /Rotate 覆盖掉，
                // 于是 /Rotate 180 的页整页倒过来，而同文档 /Rotate 0 的页正常，
                // 表现为"部分页面会倒"（真机：194 页语料 155 页 /Rotate 180）。
                // 与渲染线程路径必须同口径，见 _page_view_rot。
                const rot = this._page_view_rot(pdf_page);
                const base_viewport = pdf_page.getViewport({ scale: 1, rotation: rot });
                const css_scale = css_w / base_viewport.width;
                const css_viewport = pdf_page.getViewport({ scale: css_scale, rotation: rot });

                // 渲染 DPR 已由 _pdf_desired_render_params 分级决定
                // （活动页/相邻预渲染页全量、远页 1x），此处不再按 is_prerender 一刀切
                const render_dpr = target_dpr;
                const render_viewport = pdf_page.getViewport({ scale: css_scale * render_dpr, rotation: rot });

                page_data.page_width = base_viewport.width;
                page_data.page_height = base_viewport.height;
                this._refresh_page_aspect(page_data);

                const canvas = page_data.pdf_canvas;
                if (!canvas) return;

                const render_w = Math.ceil(render_viewport.width);
                const render_h = Math.ceil(render_viewport.height);

                // 离屏预渲染：先渲染到临时 canvas，保留显示 canvas 旧内容避免白屏
                const tempCanvas = this._acquire_temp_canvas(render_w, render_h);
                if (!tempCanvas) throw new Error('pdf canvas budget exhausted');
                try {
                    const tempCtx = tempCanvas.getContext('2d', { alpha: false });
                    tempCtx.setTransform(1, 0, 0, 1, 0, 0);
                    tempCtx.fillStyle = '#fff';
                    tempCtx.fillRect(0, 0, render_w, render_h);

                    const render_task = pdf_page.render({
                        canvasContext: tempCtx,
                        viewport: render_viewport,
                        annotationMode: 0
                    });
                    // force 重渲染/页面卸载会在 await 之前 cancel 本任务，其 promise
                    // 会以 RenderingCancelledException reject。先挂 noop catch 兜住
                    // 「Uncaught (in promise)」；下方 await 仍能正常收到取消异常。
                    //
                    // 必须把「被 cancel 的对象」与「兜底 catch 的 promise」绑成同一对：
                    // task 引用会被后续 force 调用覆盖，若取消方从 page_data 上取到的
                    // promise 与本任务 promise 不同源，noop catch 就落空。这里把本次
                    // 任务的 promise 单独记在页上，取消方一律按它兜底（见 4092 / 5141）。
                    const task_promise = render_task.promise;
                    task_promise.catch(() => {});
                    page_data.pdf_render_task = render_task;
                    page_data.pdf_render_task_promise = task_promise;
                    page_data._dr_render_stage = 'main-render';
                    try {
                        await this._await_bounded(task_promise,
                            this._render_wait_max_ms || 30000, 'main-render');
                    } catch (task_err) {
                        // 超时：pdf.js 任务可能永不落地，尽力取消并交给外层失败恢复。
                        try { render_task.cancel?.(); } catch (_) {}
                        throw task_err;
                    }
                    page_data.pdf_render_task = null;
                    page_data.pdf_render_task_promise = null;

                    // 结果收尾统一走 _pdf_commit_render_result（与渲染线程路径共用）：
                    // 过期丢弃 → 原子换帧 → 守卫参数写入 → 位图缓存 → 页盒校验 →
                    // 首屏收尾 → 收敛检查
                    const committed = this._pdf_commit_render_result(
                        page_index, page_data, tempCanvas, render_w, render_h,
                        css_w, target_dpr, my_seq, is_prerender || is_placeholder, false, is_placeholder);
                    if (!committed) return;
                } finally {
                    // 确保 tempCanvas 始终归还池中，避免泄露
                    this._release_temp_canvas(tempCanvas);
                }
            } finally {
                // 缓存页不 cleanup，保持内部数据热就绪；移除缓存时才释放
            }
            } finally {
                this._render_in_flight--;
            }
        })();
        // 统一兜底：外层渲染 promise 可能与页上的 task 引用错位（force 并发改写），
        // 或调用方因 seq 过期提前放弃 await。此处 noop catch 只标记 rejection
        // 已处理，不会吞掉下方 await 收到的异常（取消仍走正常清理路径）。
        render_promise.catch(() => {});
        page_data.pdf_render_promise = render_promise;
        // 开始时刻：补扫据此判断「承诺挂着但可能只是还在早期异步阶段」，
        // 不能一看到没有 worker 请求就 force 取消（那会把慢页渲染反复掐死）。
        page_data.pdf_render_started_at = performance.now();

        try {
            // 必须 await 本地 render_promise 而非 page_data.pdf_render_promise：
            // 后者可能在并发 force 调用中被改写，届时本调用会误 await 到新 promise、
            // 导致自身 render_promise 的渲染取消异常（RenderingCancelledException）无人捕获
            return await render_promise;
        } catch (error) {
            if (error?.name !== 'RenderingCancelledException') {
                console.error(`直接渲染 PDF 页面 ${page_index + 1} 失败:`, error);
                // 高负载/worker 异常时渲染可能瞬态失败；不恢复会让已清空的画布永远白屏
                this._handle_render_failure(page_index);
            }
        } finally {
            page_data._dr_render_stage = 'done';
            // 仅当仍指向本调用创建的 promise 时才清空，避免覆盖并发 force 调用写入的新 promise
            if (page_data.pdf_render_promise === render_promise) {
            page_data.pdf_render_promise = null;
            page_data.pdf_render_started_at = 0;
            // 渲染结束却没有成图（被取消 / 提交被丢弃）：可见页不能停在空白。
            // 补扫是一次性的两轮，可能早于本 promise 落地；这里重新武装。
            this._dr_note_render_settled(page_index);
        }
            // 在途参数快照同理按引用清理：本调用被 force 接管后，快照已归属新调用
            if (page_data.pdf_render_inflight === my_inflight) {
                page_data.pdf_render_inflight = null;
            }
    }
    },

    /**
     * 一次渲染结束后的空白兜底：可见页没有成图、也没有挂起提交时，有界地
     * 重新武装补扫（每页最多 3 次，成图后清零）。
     *
     * 为什么需要：补扫只在停手/缩放收尾跑两轮，若那两轮之后某个被取消的渲染
     * 才落地，页面就再无人驱动 —— 表现正是「快速滑过几十页后整屏空白，
     * 缩放一下才恢复」。
     *
     * @returns {boolean} 是否重新武装了补扫
     */
    _dr_note_render_settled(page_index) {
        const pd = this.page_manager?.pages_list?.[page_index];
        if (!pd || pd.is_visible !== true) return false;
        if (this._dr_page_has_display_content(pd)) return false;
        if (this._dr_has_pending_commit(page_index)) return false;
        // 升级期豁免（2026-12-27）：strikes≥1（空白补扫已进入升级计数）时，
        // 阻尼由「strikes 升级 + 软接管退避」承担，不再受 rearm 上限约束——
        // 否则「提交永远不成图」的页会在 strikes=6 之前把补扫驱动饿死（仿真
        // 反例：force 停在 4 次、无升级）。strikes=0 的正常页维持原上限 3。
        if ((pd._dr_blank_rearm || 0) >= 3 && !(pd._dr_blank_strikes > 0)) return false;
        pd._dr_blank_rearm = (pd._dr_blank_rearm || 0) + 1;
        this._dr_arm_blank_sweep?.();
        return true;
    },

    /** 该页当前是否有可显示的成图：2D 画布或零拷贝位图画布。 */
    _dr_page_has_display_content(page_data) {
        if (!page_data) return false;
        // GPU 掉线代次守卫：掉线前的内容（旧代次）已全黑，必须判「无内容」
        // 让可见性扫描/补扫重渲。undefined（旧数据/尚未渲染过）按当前代次
        // 处理（代次从 0 起），零回归。
        const epoch = this._dr_gpu_epoch || 0;
        const cv = page_data.pdf_canvas;
        if (cv?.width > 0) {
            if ((page_data._dr_display_epoch || 0) !== epoch) return false;
            // GPU 进程崩溃/上下文丢失后画布尺寸仍在、像素全黑；守卫若只看
            // 尺寸会永远认为这一页已就绪 → 黑屏钉死。isContextLost 是 JS 侧
            // 唯一能看到的信号，丢失时按「无内容」处理，让可见性扫描重新渲染。
            try {
                const ctx = cv.getContext('2d');
                if (ctx && typeof ctx.isContextLost === 'function' && ctx.isContextLost()) {
                    // 取证快照（F4-A）：2D 上下文丢失不经过 webgl 探针，在成图
                    // 判定处就地捕获。非 critical：丢失态下该判定会被反复调用
                    // （补扫每轮每页），由全局节流防止撑爆磁盘。
                    this._diag_flush?.('canvas-context-lost', { page: page_data.index ?? -1 });
                    return false;
                }
            } catch (_) {}
            // 只有尺寸不代表有内容：新换入/刚清空的画布是白屏。
            // 显式 false 才算无内容；旧数据没有该字段时按有内容处理（零回归）。
            return page_data._dr_canvas_painted !== false;
        }
        // 零拷贝层必须是「挂在页上、且有尺寸」才算内容：只看 active 标志的话，
        // 画布被卸载/清空后守卫仍判已就绪，页面就会停在黑屏上不再重绘。
        const bmp = page_data._dr_bmp_canvas;
        if (!(page_data._dr_bmp_active === true && !!bmp &&
            bmp.parentNode === page_data.page_element &&
            bmp.width > 0 && bmp.height > 0)) return false;
        // bitmaprenderer 没有 isContextLost 可查：按提交时写入的代次标记判定
        // （_dr_handle_gpu_lost 把它置 -1，旧内容立即判无效）。
        return (page_data._dr_bmp_epoch || 0) === epoch;
    },

    /**
     * 登记「该页持有整页显示画布」，供 _enforce_live_page_canvas_cap 集合化检查。
     *
     * 上限兜底的是**在册整页画布**的数量，而旧实现每次派发都遍历全文读取
     * pdf_canvas：400 页文档就是每帧 400 次属性读取，而真正在册的画布只有个位数。
     * 集合化后成本只与「曾经渲染过的页」有关，与文档总页数无关。
     */
    _dr_track_live_canvas(page_index) {
        if (!(page_index >= 0)) return;
        (this._live_canvas_pages || (this._live_canvas_pages = new Set())).add(page_index);
    },

    /**
     * 常驻整页画布总量上限。
     *
     * 每块整页画布在 8K 压力下可达数百 MB，缩放会不断产生新尺寸的画布，而它们
     * 只在页面离场时才归还。反复缩放几轮就能把 GPU 进程撑爆（整窗黑掉）。
     * 超过上限时按「离活动页最远」优先释放**不可见**页：不在这里做 GPU 回读
     * 留档（那正是要避免的同步开销），内容若已在缓存里，回访零栅格化，
     * 否则重新渲染。
     */
    _enforce_live_page_canvas_cap() {
        const pages = this.page_manager?.pages_list;
        if (!pages) return;
        // 高纹理压力（level≥2）时收紧在册整页画布上限（2026-12-27 GPU 退出根因修复）：
        // 快滑振荡时守卫已升到 level 2，少驻留整页画布能直接压住显示画布分量
        // （102↔230MB 摆动的主体）。只在高压档生效、只回收「不可见 + 无在途渲染 +
        // 无挂起提交」的页（豁免条件与原逻辑完全一致，可见页绝不动），回访重渲、
        // 零正确性风险；常压保持原上限。
        const base_max = this._live_page_canvas_max || 4;
        const max = (this._texture_pressure_level || 0) >= 2 ? Math.min(2, base_max) : base_max;
        // 只检查登记过的候选页（见 _dr_track_live_canvas）：未登记 = 从未经本文件
        // 拿到过画布，不需要为它读一次属性。
        const tracked = this._live_canvas_pages;
        if (!tracked || tracked.size <= max) return;
        const live = [];
        for (const idx of [...tracked]) {
            const pd = pages[idx];
            if (!pd) { tracked.delete(idx); continue; }
            // 零拷贝页的 pdf_canvas 已被 _dr_transfer_to_display 让出（尺寸归零），
            // 真正的整页纹理在位图画布上：不把它计入的话「上限」对零拷贝页
            // 完全失守，快滑时隐藏页的位图纹理可以无界常驻。
            const bmp = pd._dr_bmp_canvas;
            const has_bmp = pd._dr_bmp_active === true && bmp &&
                bmp.width > 0 && bmp.height > 0;
            if (pd.pdf_canvas?.width > 0 || has_bmp) live.push(pd);
            else if (!pd.pdf_canvas && !bmp) tracked.delete(idx);
        }
        if (live.length <= max) return;
        live.sort((a, b) =>
            Math.abs(b.index - this.active_page_index) - Math.abs(a.index - this.active_page_index));
        let excess = live.length - max;
        for (const pd of live) {
            if (excess <= 0) break;
            if (pd.is_visible || pd.index === this.active_page_index) continue;
            if (pd.pdf_render_promise || this._dr_has_pending_commit(pd.index)) continue;
            const c = pd.pdf_canvas;
            pd.pdf_canvas = null;
            pd.pdf_render_css_width = 0;
            pd.pdf_render_dpr = 0;
            pd._dr_canvas_painted = false;
            this._live_canvas_pages?.delete(pd.index);
            // 零拷贝页：先清位图画布（归还整页纹理）再还 2D 画布（可能为 null）
            this._dr_clear_display_bitmap(pd);
            if (c) this._release_display_canvas(c);
            excess--;
        }
    },

    /** GPU 上下文丢失后的自愈：丢掉已黑的画布（2D 或零拷贝），随后的
     *  _create_pdf_page_layers / 下次提交重建。只重置尺寸没用（丢失的上下文
     *  不会因此恢复），必须换一个新元素。
     *  判废两条路：① 2D isContextLost()（显式信号）；② 代次标记不符
     *  （bitmaprenderer 没有 isContextLost，且 2D 画布掉线后尺寸仍在、
     *  像素全黑 —— 只看显式信号会漏掉两者）。pdf_canvas 缺失（零拷贝页
     *  让出 2D 画布后）同样要查位图画布，旧实现直接 return false 是盲区。
     *  @returns {boolean} 是否真的换掉了 */
    _dr_recover_lost_canvas(page_data) {
        if (!page_data) return false;
        const epoch = this._dr_gpu_epoch || 0;
        let changed = false;
        let ctx_lost_2d = false;
        const cv = page_data.pdf_canvas;
        if (cv) {
            let lost = false;
            try {
                const ctx = cv.getContext('2d');
                lost = !!(ctx && typeof ctx.isContextLost === 'function' && ctx.isContextLost());
            } catch (_) {}
            ctx_lost_2d = lost;
            if (lost || (page_data._dr_display_epoch || 0) !== epoch) {
                try {
                    cv.width = 0;
                    cv.height = 0;
                    cv.remove?.();
                } catch (_) {}
                page_data.pdf_canvas = null;
                this._live_canvas_pages?.delete(page_data.index);
                changed = true;
            }
        }
        // 位图画布按代次整体作废：GPU 崩溃后它的上下文同样可能失效，而
        // bitmaprenderer 没有可靠的 isContextLost 可查，重建一次最稳。
        // 2D 上下文显式丢失时一并丢弃（同一块 GPU 路径，不可信）。
        const bmp = page_data._dr_bmp_canvas;
        if (bmp && (ctx_lost_2d || (page_data._dr_bmp_epoch || 0) !== epoch)) {
            try {
                bmp.width = 0;
                bmp.height = 0;
                bmp.remove?.();
            } catch (_) {}
            page_data._dr_bmp_canvas = null;
            page_data._dr_bmp_ctx = null;
            page_data._dr_bmp_active = false;
            changed = true;
        }
        if (!changed) return false;
        page_data.pdf_render_css_width = 0;
        page_data.pdf_render_dpr = 0;
        // 代次前移：在途的旧渲染结果不得再写进重建后的页
        page_data.pdf_render_seq = (page_data.pdf_render_seq || 0) + 1;
        this._dr_clear_display_bitmap(page_data);
        return true;
    },

    /**
     * 取/建零拷贝显示画布（bitmaprenderer）。
     *
     * ImageBitmapRenderingContext.transferFromImageBitmap 把位图所有权直接交给
     * 画布，合成器直接用位图的纹理，不再经过一次整页 drawImage 上传。
     * 不支持的 WebView 返回 null，调用方回退 2D 路径（行为不变）。
     */
    _dr_bitmap_display_canvas(page_data) {
        if (page_data._dr_bmp_canvas) return page_data._dr_bmp_canvas;
        // 全局 20 画布口径：满额时放弃零拷贝层，回退 2D 画布路径
        // （行为与不支持 bitmaprenderer 时完全一致）。
        if (this._dr_pdf_canvas_reserve_slot?.() === false) return null;
        try {
            const c = document.createElement('canvas');
            c.className = 'doc-reader-pdf-bitmap';
            const ctx = c.getContext('bitmaprenderer');
            if (!ctx || typeof ctx.transferFromImageBitmap !== 'function') return null;
            page_data._dr_bmp_canvas = c;
            page_data._dr_bmp_ctx = ctx;
            return c;
        } catch (_) {
            return null;
        }
    },

    /**
     * 零拷贝上屏：把位图所有权交给 bitmaprenderer 画布。
     * @returns {boolean} true = 位图已被画布接管，调用方不得再 close 或入缓存。
     *   同时让出 2D 画布的 backing store：同一页只保留一份整页纹理。
     */
    _dr_transfer_to_display(page_data, bitmap, css_w) {
        if (!page_data?.page_element) return false;
        const c = this._dr_bitmap_display_canvas(page_data);
        const ctx = page_data._dr_bmp_ctx;
        if (!c || !ctx) return false;
        // 位图尺寸必须在 transfer 之前读取：transferFromImageBitmap 之后位图
        // 被 detach（[[Detached]]=true），width/height 读取不可靠。
        const bmp_w = bitmap.width, bmp_h = bitmap.height;
        try {
            // transferFromImageBitmap 不更新画布 width/height 属性（HTML 规范
            // 「set output bitmap」只替换输出位图、不触碰内容属性；Blink 源码
            // 注释：replaces the output bitmap without changing Size()）——只有
            // 内在尺寸跟随位图。成图判定与现场快照读的正是这两个属性：
            // _dr_clear_display_bitmap 把它们归零后，任何后续 transfer 都无法
            // 恢复 → 页面永判「无内容」→ 空白补扫 force 死循环（2026-12-27
            // 现场，DeepSeek_V4.pdf 页 31）。属性在 transfer 之前同步：
            // mode=valid 下改属性不重置内容（规范属性变更步骤仅 mode=blank 时
            // 重置输出位图），且 transfer 随后覆盖输出位图，两种引擎实现下
            // 语义都正确。同尺寸跳过赋值（属性重赋 = backing store 重分配，
            // 是快滑期最大的单点开销）。
            if (c.width !== bmp_w || c.height !== bmp_h) {
                c.width = bmp_w;
                c.height = bmp_h;
            }
            ctx.transferFromImageBitmap(bitmap);
        } catch (_) {
            // 上下文失效（GPU 崩溃后）时丢弃这块画布，下次重建；
            // 留着它只会一直黑。
            try {
                c.width = 0;
                c.height = 0;
            } catch (_) {}
            page_data._dr_bmp_canvas = null;
            page_data._dr_bmp_ctx = null;
            page_data._dr_bmp_active = false;
            return false;
        }
        if (c.parentNode !== page_data.page_element) page_data.page_element.appendChild(c);
        const style_w = Math.ceil(css_w) + 'px';
        const style_h = Math.ceil(css_w / this._get_page_aspect(page_data)) + 'px';
        if (c.style.width !== style_w) c.style.width = style_w;
        if (c.style.height !== style_h) c.style.height = style_h;
        if (c.style.display !== 'block') c.style.display = 'block';
        page_data._dr_bmp_active = true;
        // 代次标记：bitmaprenderer 没有 isContextLost 可查，成图判定与
        // _dr_recover_lost_canvas 都靠它识别「掉线前的旧内容」
        page_data._dr_bmp_epoch = this._dr_gpu_epoch || 0;
        // 在册登记：零拷贝页的整页纹理在位图画布上，_enforce_live_page_canvas_cap
        // 不登记它就永远约束不到（pdf_canvas 已被下面让出、尺寸归零）
        this._dr_track_live_canvas?.(page_data.index);
        const cv = page_data.pdf_canvas;
        if (cv && (cv.width || cv.height)) { cv.width = 0; cv.height = 0; }
        page_data._dr_canvas_painted = false;
        return true;
    },

    /** 2D 路径上屏前清掉零拷贝层：避免两层同时显示、两份整页纹理。 */
    _dr_clear_display_bitmap(page_data) {
        if (!page_data) return;
        page_data._dr_bmp_active = false;
        const c = page_data._dr_bmp_canvas;
        if (!c) return;
        if (c.width || c.height) { c.width = 0; c.height = 0; }
        if (c.style.display !== 'none') c.style.display = 'none';
    },

    /**
     * worker 渐进帧直绘：只把中间帧像素提前画到已预尺寸化的显示 2D 画布。
     * 刻意绕开 _pdf_commit_render_result 状态机——不写缓存、不改升级计数、
     * 不占 48ms 全局提交节流槽、不改 _dr_canvas_painted / pdf_render_css_width；
     * 最终帧仍走完整提交，接管全部守卫参数与位图所有权。
     * @param {OffscreenCanvas|HTMLCanvasElement} src - 主宿主离屏画布（已含新帧）
     */
    _dr_paint_partial_frame(page_index, page_data, src, src_w, src_h, my_seq) {
        if (!page_data || page_data.pdf_render_seq !== my_seq) return;
        if ((page_data._dr_render_epoch || 0) !== (this._dr_gpu_epoch || 0)) return;
        if (!page_data.is_visible || page_data._dr_canvas_painted || page_data._dr_bmp_active) return;
        if (this._dr_renders_paused() || this._dr_annotation_drawing_active() || this.is_drawing) return;
        const cv = page_data.pdf_canvas;
        if (!cv || !(src_w > 0) || !(src_h > 0) || cv.width !== src_w || cv.height !== src_h) return;
        try {
            const ctx = cv.getContext('2d', { alpha: false });
            if (!ctx || ctx.isContextLost?.()) return;
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.drawImage(src, 0, 0);
            // 代次标记：与 2D 提交路径同源，供成图判定识别掉线前旧内容
            page_data._dr_display_epoch = this._dr_gpu_epoch || 0;
        } catch (_) {}
    },

    /**
     * 渲染结果统一收尾（主线程路径 / 渲染线程路径共用，避免两处漂移）：
     * 过期丢弃 → 原子换帧 → 守卫参数写入 → 位图缓存 → 页盒校验 → 首屏收尾 → 收敛检查。
     * @param {Canvas|ImageBitmap} source - 已完成的渲染结果（tempCanvas 或 worker 位图）
     * @param {boolean} cacheable - 是否把该结果存入位图缓存（worker 位图 true；
     *                              主线程 tempCanvas/已在缓存中的位图 false）
     * @returns {boolean} 是否已提交。false = 结果过期（seq 前移）或页面已不可见，
     *                    调用方必须释放位图等资源，不得写守卫参数
     */
    _pdf_commit_render_result(page_index, page_data, source, src_w, src_h,
                              css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder = false) {
        // 过期结果丢弃：渲染期间又启动了更新的渲染（seq 已前移）。
        // 不换画布、不写守卫，避免旧任务反向覆盖新画面/污染守卫参数
        if (page_data.pdf_render_seq !== my_seq) return false;

        // GPU 掉线代次守卫：掉线前启动的渲染（旧代次）不得提交进新代次的
        // 显示层——画布上下文已丢失/内容全黑，回贴只会把黑屏钉死。
        // 渲染入口（_render_pdf_page_direct）在启动时写入 _dr_render_epoch。
        if ((page_data._dr_render_epoch || 0) !== (this._dr_gpu_epoch || 0)) return false;

        // 页面已不在视口 → 跳过 swap，保留旧内容（后续 virtualization 会清理）
        if (!page_data.is_visible && !is_prerender) return false;

        // 零尺寸位图拒收（与 _dr_drain_idle_swaps 的既有守卫同源）：0×0/已
        // close 的 ImageBitmap 不得算「提交成功」——否则 transfer 不抛错、bmp
        // 被「激活」却无内容，成功块还会复位升级计数，空白页进入 force 死循环
        // （2026-12-27 现场）。调用方按「未提交」处理（worker 路径 close 位图）。
        // 必须与 _dr_note_render_settled 的升级期 rearm 豁免同配，否则驱动饿死。
        if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap &&
            !(source.width > 0 && source.height > 0)) return false;

        // 手势期挂起提交：canvas 重分配 + 大位图 drawImage 落在手势帧内是
        // 平移/缩放掉帧的直接来源之一。仅挂起可安全持有的 ImageBitmap 结果
        // （渲染线程路径 / 位图缓存回贴路径）；主线程 tempCanvas 路径不可持有
        // （池化回收），且其渲染启动已被门控，到达提交的量极少。
        // 预渲染提交同样挂起（快滑实测 ~2.3 次换帧/手势帧，全幅位图 realloc+
        // drawImage 是可感阻塞的剩余大头）：停稳后 _dr_flush_deferred_commits
        // 以 6ms/帧回贴；溢出/过期的位图收入位图缓存，成果不白做。
        // 0.5x 占位豁免：它服务的是用户正在看的页（防白屏），位图小
        // （0.5x ≈ 0.25 面积），换帧 1~3ms 必须立即上屏。
        // 仅挂起 cacheable 位图（渲染线程产出、提交路径独占所有权）：
        // cacheable=false 的位图归位图缓存所有（缓存命中回贴路径），
        // 随时可能被 LRU 驱逐 close——挂起它会在回贴时拿到已分离位图。
        // 返回 true = 本次调用已接管位图生命周期（调用方不得 close）。
        if (!is_placeholder && cacheable && this._dr_renders_paused() &&
            !this._dr_force_blank_commit &&
            typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
            page_data._dr_commit_pending = true;
            window.__vpOpenTrace?.mark?.('commit:defer', {
                page: page_index + 1, reason: 'gesture', bytes: src_w * src_h * 4,
            });
            this._dr_defer_commit({ page_index, page_data, source, src_w, src_h,
                css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder,
                gpu_epoch: this._dr_gpu_epoch || 0 });
            return true;
        }

        // Annotation drawing is active: defer non-critical PDF bitmap commits briefly to
        // avoid competing with annotation RAF on the main thread. Same class as gesture
        // deferral (cacheable ImageBitmap, non-placeholder). Never drop: job stays queued
        // and flushes on end-draw / existing settle-highres/resume paths.
        if (!is_placeholder && cacheable && this._dr_annotation_drawing_active() &&
            !this._dr_force_blank_commit &&
            typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
            page_data._dr_commit_pending = true;
            window.__vpOpenTrace?.mark?.('commit:defer', {
                page: page_index + 1, reason: 'drawing', bytes: src_w * src_h * 4,
            });
            this._dr_defer_commit({ page_index, page_data, source, src_w, src_h,
                css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder,
                gpu_epoch: this._dr_gpu_epoch || 0 });
            return true;
        }

        // 全局提交节流（2026-09-25 真机数据驱动，勿删）：非手势期的全幅提交
        // 洪峰同样打爆合成器上传管线——真机实测每条「重分配+全幅 drawImage」
        // commit（8~20MB 纹理）前后跟随 300~600ms rAF 帧饿（rAF空洞计数随
        // commit 同步增长；主线程全程空闲：无脚本/无任务/无 GC，瓶颈在
        // 合成器/GPU 进程纹理上传排队）。政策：非占位全幅提交之间强制
        // ≥48ms（≈3 帧）间距；占位豁免（防白屏，1MB 级）；回贴路径经
        // _dr_flushing_commits 豁免本门（节奏由 flush 循环自身控制，防自递归）。
        // 挂起复用手势期机制：同页新结果取代旧结果、溢出入位图缓存、
        // seq 失效自动丢弃，位图生命周期语义不变。
        //
        // ⚠️ 可见活动页的真实渲染直通（2026-11-21）：48ms 门本是为了削全幅提交
        // 洪峰，但它不区分「用户正在看的页」与「背景预渲染页」——连点翻页时
        // 邻页预渲染结果常先于目标页完成并占走提交槽，目标页位图被挂起，
        // 要等回贴队列按 48ms 间距逐帧回贴才上屏（实测 8 次翻页 17 次提交中
        // 7 次被延迟）。给活动页真实渲染开直通：它仍会写 _dr_last_full_commit_at
        // 占住全局节奏，后续预渲染照常被节流；变的只是谁先上屏，提交总速率不变。
        // 手势期挂起（上一段）优先级更高，此处不改。
        //
        // 落笔期不直通（4K 总线模型）：覆盖层在落笔帧是整视口一遍合成，叠加一次
        // 全幅上传后单帧字节超过每帧总线预算（tests/4k60-budget.mjs 的 B 组）。
        // 笔画只持续数百毫秒，把这一页的升清让到抬笔之后用户无感：页面保持旧内容，
        // 笔迹照常落在覆盖层。非落笔时直通语义不变。
        const is_active_real = !is_prerender && !is_placeholder &&
            page_data.is_visible && page_index === this.active_page_index &&
            !this.is_drawing;
        if (!is_placeholder && cacheable && !this._dr_flushing_commits &&
            typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
            const now_ms = performance.now();
            if (!is_active_real && now_ms - (this._dr_last_full_commit_at || 0) < 48) {
                page_data._dr_commit_pending = true;
                window.__vpOpenTrace?.mark?.('commit:defer', {
                    page: page_index + 1, reason: 'throttle', bytes: src_w * src_h * 4,
                });
                this._dr_defer_commit({ page_index, page_data, source, src_w, src_h,
                    css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder,
                    gpu_epoch: this._dr_gpu_epoch || 0 });
                return true;
            }
            this._dr_last_full_commit_at = now_ms;
        }

        // ===== 零拷贝显示（bitmaprenderer）=====
        // 只在「位图本来就要在本次提交后 close」时启用：可见页的真实渲染与占位。
        // 需要入缓存的结果（预渲染/离屏）不走这里，位图所有权必须留给缓存；
        // cacheable=false 的回贴路径也不走（位图归位图缓存所有，不能转移）。
        // 失败（不支持 / 上下文异常）静默回退 2D 路径，行为与旧实现一致。
        const will_cache = cacheable && (!page_data.is_visible || is_prerender);
        const transfer_ok = !will_cache && cacheable && page_data.is_visible && !is_prerender &&
            typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap &&
            this._dr_transfer_to_display(page_data, source, css_w);
        if (transfer_ok) {
            window.__vpOpenTrace?.mark?.('commit:upload', {
                page: page_index + 1, path: 'zero-copy', bytes: src_w * src_h * 4, dpr: target_dpr,
            });
            // 代次标记：_dr_transfer_to_display 已写 _dr_bmp_epoch，这里补 2D 侧
            page_data._dr_display_epoch = this._dr_gpu_epoch || 0;
            page_data.pdf_render_css_width = css_w;
            page_data.pdf_render_dpr = target_dpr;
            page_data._render_retry_count = 0;
            this._note_render_success();
            page_data._dr_blank_rearm = 0;
            // 升级状态只在「成图判定确认可见内容」时复位（2026-12-27 现场
            // 根因）：此前任何 transfer 没抛错的提交都会无条件清零六项——提交
            // 若没留下可显示内容（如画布属性被归零未恢复），strikes 每周期被打
            // 回，>5 的软接管升级结构性不可达，空白页被无限 force 重渲。rearm
            // 保持无条件：它是补扫的驱动通道，gate 住会「永久白屏」（驱动饿死，
            // 见 _dr_note_render_settled 的升级期豁免）。
            if (this._dr_page_has_display_content(page_data)) {
                page_data._dr_blank_force_at = 0;
                page_data._dr_blank_strikes = 0;
                page_data._dr_blank_strike_key = null;
                page_data._dr_blank_soft_at = 0;
                page_data._dr_blank_soft_next = 0;
            }
        } else {
            let canvas = page_data.pdf_canvas;
            if (!canvas) return false;

            // 原子交换到显示 canvas（resize + drawImage 在同一帧完成）。
            // 同尺寸不重赋 width/height：canvas 尺寸赋值会重置并重新分配 backing
            // store（GPU 纹理），是快滑期间同参数重复提交时最大的单点开销；
            // 跳过赋值保留旧像素，下方 drawImage 为不透明全幅覆盖，像素级等价
            //
            // ⚠️ 占位零重分配（2026-09-25 真机数据，勿回退）：真机实测 1.1MB 占位
            // commit 与 19.8MB 全幅 commit 引起的帧饿同为 ~200ms——与上传体积无关，
            // 元凶是 canvas width/height 重分配本身（合成器层纹理重建）。
            // 占位本就是模糊上采样：直接把占位位图按画布现有尺寸 drawImage 拉伸
            // 覆盖，视觉与「小画布 CSS 放大」等价（同为双线性），管线零重分配。
            // pdf_render_dpr 仍记录 target_dpr（0.5）——它是内容质量语义（升清
            // 判定用），画布物理尺寸不参与任何判定。画布无尺寸（新页首挂）才分配。
            const _ph_stretch = is_placeholder && canvas.width > 0 && canvas.height > 0;
            // 离屏页换帧延到 idle（2026-12）：页面不在视口里，画布不在屏幕上，
            // 此刻做 backing-store 重分配 + 整页 drawImage 只是把纹理上传塞进
            // 手势/恢复帧。只在结果归本函数所有（cacheable 的 ImageBitmap）时
            // 延后：主线程 tempCanvas 是池化物件，提交一结束就归还，不能持有。
            // 与尺寸是否相同无关：相同的画布尺寸同样要付一次整页上传，而页根本
            // 不在屏幕上。可见时标记被 _on_page_visible 删掉，走缓存回贴。
            if (!page_data.is_visible && is_prerender && !is_placeholder &&
                cacheable && typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) {
                this._dr_defer_idle_swap({ page_index, page_data, source, src_w, src_h,
                    css_w, target_dpr, my_seq, is_prerender, cacheable, is_placeholder });
                return true;
            }
            const needs_resize = (canvas.width !== src_w || canvas.height !== src_h);
            // 页面 backing store 尺寸定死：仅窗口/全屏(容器几何变化)或首次初始化允许重配。
            const allow_backing_resize = !(canvas.width > 0 && canvas.height > 0)
                || page_data._dr_canvas_painted !== true
                || page_data._dr_backing_resize_ok === true
                || this._dr_resize_in_progress?.() === true;
            let resized_backing = false;
            if (!_ph_stretch && needs_resize) {
                if (allow_backing_resize) {
                    this._dr_swap_display_canvas(page_data, src_w, src_h);
                    // 换帧后必须从页上重取：局部变量还是被换下的旧画布，
                    // 把位图画进旧画布 = 新画布永远空白（换帧等于白换）。
                    canvas = page_data.pdf_canvas || canvas;
                    resized_backing = true;
                    page_data._dr_backing_resize_ok = false;
                }
                // else: backing store 固定，下面按现有画布尺寸缩放绘制（不清黑、不重分配）。
            } else if (needs_resize && allow_backing_resize) {
                // _ph_stretch 但首次无尺寸的情况不会走到这里；保留给未来分支安全。
                page_data._dr_backing_resize_ok = false;
            }
            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (_ph_stretch || (needs_resize && !resized_backing)) {
                ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
            } else {
                ctx.drawImage(source, 0, 0);
            }
            page_data._dr_canvas_painted = true;
            // 代次标记：成图判定（_dr_page_has_display_content）据此识别
            // 「掉线前的旧内容」；掉线时 _dr_handle_gpu_lost 把它置 -1
            page_data._dr_display_epoch = this._dr_gpu_epoch || 0;
            window.__vpOpenTrace?.mark?.('commit:upload', {
                page: page_index + 1, path: '2d', bytes: src_w * src_h * 4,
                dpr: target_dpr, placeholder: is_placeholder === true,
            });
            // 2D 内容画成功之后才撤掉零拷贝层：同一个任务里不会闪，
            // 而 drawImage 万一抛错时旧位图仍在（先撤就会留下黑屏）。
            this._dr_clear_display_bitmap(page_data);
            // 幂等样式写入先比较再写：本方法每次提交都会走到，同值赋值同样会打上
            // 样式重算标记（连续翻页/回贴时全是重复值）。
            const style_w = Math.ceil(css_w) + 'px';
            // css 高 = css_w / 宽高比（与 css_viewport.height 同值，见 _get_page_aspect）
            const style_h = Math.ceil(css_w / this._get_page_aspect(page_data)) + 'px';
            if (canvas.style.width !== style_w) canvas.style.width = style_w;
            if (canvas.style.height !== style_h) canvas.style.height = style_h;

            page_data.pdf_render_css_width = css_w;
            page_data.pdf_render_dpr = target_dpr;
            // 渲染成功：清零重试与连败计数
            page_data._render_retry_count = 0;
            this._note_render_success();
            page_data._dr_blank_rearm = 0;
            // 与零拷贝分支同理：升级状态只在成图判定确认可见内容时复位。
            // src_w=0 的边角（swap 成 0×0 画布、painted=true 但 cv.width>0 为
            // 假）同样被守卫拦住。
            if (this._dr_page_has_display_content(page_data)) {
                page_data._dr_blank_force_at = 0;
                page_data._dr_blank_strikes = 0;
                page_data._dr_blank_strike_key = null;
                page_data._dr_blank_soft_at = 0;
                page_data._dr_blank_soft_next = 0;
            }

            if (cacheable && src_w > 0) {
                // 可见页不写位图缓存（2026-12）：同一内容的显示画布就在 DOM 里，
                // 缓存一份副本等于把正在阅读的整页纹理常驻两份（2048 宽 A4 ≈ 23.7MB/份），
                // 而 _bitmap_cache_evict 的第一轮又刻意跳过可见页，重复副本会先占满预算、
                // 把真正需要留档的离屏回访页挤出去。可见页离场时由 _on_page_hidden 的
                // _archive_page_bitmap 从画布留档；预渲染页必须缓存（它可能永远不成为
                // 可见页，画布一旦回收，成果就只剩这里）。
                // 所有权：cacheable 的位图在提交成功时归本函数，不缓存就必须显式释放。
                if (!page_data.is_visible || is_prerender) {
                    this._bitmap_cache_put(page_index, source, css_w, target_dpr, src_w, src_h, is_placeholder,
                        page_data.is_visible === true);
                } else {
                    try { source.close?.(); } catch (_) {}
                }
            }
        }

        // 真实页面宽高已确定（渲染前赋值），按真实宽高比校页盒：
        // 导入期除首页外全部按首页尺寸估算（folder._pages_estimated），
        // 而后台回填只处理当时已挂载的页——渲染时才发现真实比例的页，
        // 页盒仍是估算比例，画布 CSS 却是真实比例，表现为页面下方
        // 留白/内容越出页盒（窗口 resize 后用估算比例重算盒高会固化错位）。
        // 走 _resize_page_layout 完成对齐：含批注纵向补偿、tile 重建与
        // 布局重算；宽高比一致时差值 <=1px，直接跳过（幂等空操作）
        if (!this._open_prerender_locked && this.is_open
            && this.page_manager?.pages_list?.[page_index] === page_data
            && page_data.page_element) {
            const box_w = parseFloat(page_data.page_element.style.width) || 0;
            const box_h = parseFloat(page_data.page_element.style.height) || 0;
            const want_h = box_w > 0 ? Math.round(box_w / this._get_page_aspect(page_data)) : 0;
            if (want_h > 0 && box_h > 0 && Math.abs(box_h - want_h) > 1) {
                this._resize_page_layout(page_index, this._get_page_base_width());
            }
        }

        // 首屏 DOM 加载完成：当前活动页真正渲染到显示 canvas 后，
        // 隐藏阅读器内加载层（满足"等待 DOM 加载成功才算加载完成"）
        if (this._pending_first_render && page_index === this.active_page_index) {
            if (this._vp_first_render_path == null) {
                this._vp_first_render_path = page_data._vp_render_path || 'main';
            }
            // 首屏可见的判定点：探针的终点（加载层在这里才隐藏）。
            window.__vpOpenTrace?.mark?.('reader:first-render', {
                page: page_index + 1,
                path: page_data._vp_render_path || 'main',
            });
            this._pending_first_render = false;
            this._hide_reader_loading();
        }

        // 收敛检查：异步渲染期间缩放继续变化 → 参数已过期，
        // 安排一次跟进重渲染（参数一致时空转，连续缩放由 zooming 门控拦截）。
        // 占位提交不参与：0.5x 是刻意的低清，与目标必然不等，排一次 rAF 只会
        // 在升清判定/手势门里空转（占位的升清由恢复补扫的 need_sharp 驱动）。
        if (!is_prerender && !is_placeholder && !this._dr_is_zooming) {
            const want = this._pdf_desired_render_params(page_index, page_data, false);
            if (want.css_w !== css_w || want.target_dpr !== target_dpr) {
                requestAnimationFrame(() => {
                    if (!this.is_open || this._dr_is_zooming) return;
                    if (this.page_manager.pages_list[page_index] !== page_data) return;
                    if (page_data.render_mode !== 'pdfjs') return;
                    // 排队期间页可能已离开视口：重入渲染只会白做（画布已释放、
                    // 提交必被 is_visible 守卫丢弃），还可能把回视后的新渲染挤掉。
                    if (!page_data.is_visible) return;
                    // 本页已有完成结果在等回贴：先让它上屏，参数不达标再由
                    // 回贴后的收敛检查接手。
                    if (this._dr_has_pending_commit(page_index)) return;
                    this._render_pdf_page_direct(page_index);
                });
            }
        }
        return true;
    },

    // ====== 手势期渲染暂停机制 ======
    // 目标：平移/缩放手势帧内不做任何重渲染启动与兆像素换帧，渲染让路给
    // transform 合成。三件事：
    //   1) _render_pdf_page_direct 入口按 _dr_renders_paused() 挂起新渲染；
    //   2) 渲染完成的结果提交（commit）在手势期挂起，静默后逐帧回贴；
    //   3) 渲染线程并发上限在手势期降到 1，限制后台栅格化的 CPU/GPU 争用。
    // 恢复通道：手势帧每次都会续期 120ms 静默期限并武装 _dr_on_render_resume
    // 定时器；触发时先逐帧回贴挂起提交，再补扫可见性——_check_page_visibility
    // 对每个可见页重触发 _on_page_visible（含升清 force 判定），被挂起的
    // 渲染全部恢复，无状态丢失。

    _dr_scroll_render_mode() {
        return this._dr_scroll_render_phase || 'highres';
    },

    _dr_scroll_render_profile() {
        if (this._high_memory_mode === true) return 'highmem';
        if (this._extreme_low_spec === true) return 'aggressive';
        return 'balanced';
    },

    _dr_request_highres_visible_pages() {
        if (!this.is_open) return;
        const pages = this.page_manager?.pages_list || [];
        for (let i = 0; i < pages.length; i++) {
            const pd = pages[i];
            if (!pd || !pd.is_visible || pd.render_mode !== 'pdfjs') continue;
            // 触发高清渲染（非 placeholder）；内部会按 desired_dpr/缓存判断是否需要
            try { this._render_pdf_page_direct(i, false, false, false); } catch (_) {}
        }
    },

    _dr_clear_scroll_highres_timer() {
        if (this._dr_scroll_highres_timer !== null && this._dr_scroll_highres_timer !== undefined) {
            clearTimeout(this._dr_scroll_highres_timer);
            this._dr_scroll_highres_timer = null;
        }
    },

    _dr_schedule_highres_after_settle(delay_ms = 100) {
        this._dr_clear_scroll_highres_timer?.();
        this._dr_scroll_highres_timer = setTimeout(() => {
            this._dr_scroll_highres_timer = null;
            if (!this.is_open) return;
            if (this._dr_scroll_render_mode() !== 'lowres') return;
            if (this._dr_motion_active?.() === true || this._dr_is_zooming || this._dr_resize_in_progress?.() === true || performance.now() < (this._render_pause_until || 0)) {
                // 还没真正停稳（例如缩放/resize/再次手势）则稍后再试
                this._dr_schedule_highres_after_settle(50);
                return;
            }
            this._dr_scroll_render_phase = 'highres';
            this._dr_highres_phase_started = true;
            this._dr_highres_started_anchor_page = Number.isInteger(this.active_page_index) ? this.active_page_index : 0;
            // 停稳 100ms 后开始高清渲染（先恢复/扫描，再强制触发可见页高清请求）
            this._dr_on_render_resume();
            this._dr_request_highres_visible_pages?.();
        }, delay_ms);
    },

    _dr_cancel_queued_prerenders_keep_visible() {
        const keep_visible = new Set();
        if (this._dr_prev_visible) {
            for (const pi of this._dr_prev_visible) {
                if (this.page_manager.pages_list[pi]?.is_visible) keep_visible.add(pi);
            }
        }
        this._render_host?.cancel_queued_prerenders?.(keep_visible);
    },

    _dr_cancel_highres_renders(reason = 'scroll-cross-page') {
        try {
            // 取消排队/在途主渲染（cancel_inflight_renders 会清主队列并取消在途主渲染）
            this._render_host?.cancel_inflight_renders?.('highres-scroll-cancel:' + reason);
        } catch (_) {}
    },

    _dr_note_scroll_render_frame() {
        const mode = this._dr_scroll_render_mode();
        const cur = Number.isInteger(this.active_page_index) ? this.active_page_index : 0;
        if (mode === 'scrolling') {
            if (!Number.isInteger(this._dr_scroll_stop_anchor_page)) this._dr_scroll_stop_anchor_page = cur;
            const anchor = Number.isInteger(this._dr_highres_started_anchor_page)
                ? this._dr_highres_started_anchor_page
                : (Number.isInteger(this._dr_scroll_stop_anchor_page) ? this._dr_scroll_stop_anchor_page : cur);
            const crossed = Math.abs(cur - anchor);
            if (this._dr_highres_phase_started && crossed > 8) {
                this._dr_cancel_highres_renders('crossed>8');
            }
            return;
        }
        // 非滚动态记录锚点
        this._dr_scroll_stop_anchor_page = cur;
    },

    _dr_annotation_drawing_active() {
        if (this.is_drawing) return true;
        if (typeof this._dr_is_drawing === 'function') {
            try { if (this._dr_is_drawing()) return true; } catch (_) {}
        }
        const bd = this.batch_draw;
        return !!(bd && (bd.is_drawing === true || bd._drawing === true || bd._active === true || bd.active === true));
    },

    _dr_renders_paused() {
        // 窗口尺寸变化期间同样暂停：resize 瞬态会产出中间尺寸栅格化结果，
        // 对于一帧后会立刻作废。位图随 CSS 缩放继续显示（分辨率不变，只是显示尺寸变了）；
        // 稳定后的那次 resize 统一重渲染。
        const scrolling = this._dr_scroll_render_mode() === 'scrolling';
        const aggressiveScrollBlock = scrolling && this._dr_scroll_render_profile() === 'aggressive';
        return this._dr_is_zooming
            || this._dr_resize_in_progress?.() === true
            || aggressiveScrollBlock
            || performance.now() < this._render_pause_until;
    },

    _dr_cache_paused() {
        if (this._dr_is_zooming === true || this._dr_resize_in_progress?.() === true) return true;
        if (this._dr_scroll_crossed_page !== true) return false;
        // 两个判据的顺序不可调换：motion.js 的 _dr_motion_active 首行是
        // `return this._dr_renders_paused() ||`——annotation-canvas-lazy-mutation
        // 的变异锚点按该前缀计数，本行若以同一前缀开头会出现第二个匹配，
        // 锚点不再唯一，变异守卫直接失效（真实发生过）。
        return this._dr_motion_active?.() === true || this._dr_renders_paused();
    },

    /** 手势帧标记：平移/惯性/滚轮每帧调用，续期静默期限并确保恢复定时器在途 */
    _dr_mark_render_gesture() {
        // 用户输入接管：将页码滚动的 duration 期间内的权重置零，
        // 以防止 transform 被一次失效的动画定时器合成出过期位置。
        this._dr_flip_animate_cancel();
        const now = performance.now();
        // 缩放抑制已开始移除：原先每帧取消排队中的预渲染在滚动期间只制造抖动
        // （不断撤销渲染线程），改为在可见页稳定后由队列预渲染补足。此处仅保留
        // 同页大写入（渲染线程忙时）：同 _prerender_for_navigation 的理由。
        const was_moving = now < (this._render_pause_until || 0);
        if (!was_moving) {
            // 新一段滚动运动起点：换页清冷锚点，同页平移不清空档案。
            this._dr_scroll_crossed_page = false;
            this._dr_scroll_stop_anchor_page = Number.isInteger(this.active_page_index) ? this.active_page_index : 0;
            this._dr_cancel_queued_prerenders_keep_visible?.();
        }
        // 滑动开始：暂停所有图片渲染；仅在停止滑动后进入低清渲染阶段。
        const wasHighres = this._dr_scroll_render_phase === 'highres' || (this._dr_scroll_render_phase == null);
        if (wasHighres) {
            this._dr_highres_started_anchor_page = Number.isInteger(this.active_page_index) ? this.active_page_index : (this._dr_scroll_stop_anchor_page || 0);
            this._dr_highres_phase_started = true;
        }
        this._dr_scroll_render_phase = 'scrolling';
        this._dr_clear_scroll_highres_timer?.();
        this._render_pause_until = now + 120;
        // 挂载门控的连续移动窗口挂在这里：这是「正在连续滑动」的唯一权威信号。
        // 单独维护、各输入源分别打戳会踩坑 —— 程序化翻页（impulse）根本不经过
        // 本方法，用「最近输入时刻」判定就会把翻页误判成仍在滑动。
        // 120ms 与 100ms 各自独立：渲染暂停的时长不能被挂载门控改，反之亦然。
        this._dr_mount_block_until = performance.now() + MOUNT_IDLE_AFTER_MS;
        this._render_host?.set_throttled?.(true);
        if (this._render_resume_timer === null) {
            // 按真实暂停期限定时，而非固定 170ms 轮询：固定轮询与 120ms 期限
            // 相位无关，实测让恢复延迟 190–290ms（用户读作「滑完还要等一下」）。
            const wait = Math.max(16, (this._render_pause_until || 0) - performance.now() + 8);
            this._render_resume_timer = setTimeout(() => {
                this._render_resume_timer = null;
                this._dr_on_render_resume();
            }, wait);
        }
    },

    _dr_on_render_resume() {
        if (!this.is_open) return;
        const pauseWindowActive = performance.now() < (this._render_pause_until || 0);
        const hardPaused = this._dr_is_zooming || this._dr_resize_in_progress?.() === true || pauseWindowActive;
        if (hardPaused) {
            // 仍在手势期：将超时的续期推到实际窗口；不再套固定 170ms
            const wait = Math.max(16, (this._render_pause_until || 0) - performance.now() + 8);
            this._render_resume_timer = setTimeout(() => {
                this._render_resume_timer = null;
                this._dr_on_render_resume();
            }, wait);
            return;
        }
        this._render_host?.set_throttled?.(false);
        // 本轮滚动已结束：换页清冷锚点，避免停顿期同扫回缓存预热。
        this._dr_scroll_crossed_page = false;

        const mode = (typeof this._dr_scroll_render_mode === 'function') ? this._dr_scroll_render_mode() : (this._dr_scroll_render_phase || 'highres');
        if (mode === 'scrolling') {
            // 停止滑动：先只渲染低分辨率图片
            this._dr_scroll_render_phase = 'lowres';
            this._dr_highres_phase_started = false;
            this._dr_scroll_stop_anchor_page = Number.isInteger(this.active_page_index) ? this.active_page_index : 0;
        }

        // 先回放暂存的提交（若有）
        this._dr_flush_deferred_commits();
        // 清空升级排队闸门：同步标记 draining 标志，阻止重启排队；
        // 本步两次扫描由本页作为 drain 起点跑完一整轮、每帧一页。
        this._dr_drain_tile_init_queue();
        // 补扫恢复可见页渲染需求 + 更新可见页批注瓦片（分辨率）
        this._check_page_visibility();
        // 运动内降质的瓦片 hold 到此已结束，恢复后必须补一轮升级，
        // 否则会留下无永不过期的低质画面（_dr_arm_motion_upgrade 的注释里写了
        // 这点，它是上一轮快扫后收尾的唯一正当通道；这里补的是那一跳）。
        this._dr_arm_motion_upgrade();
        // 停稳后空白页自愈兜底。前置补扫只在
        // 运动结束后立即装上了校正器，若某页被一直刷白，则要等这一轮才恢复。
        // 没有白页就没有开销。
        this._dr_arm_blank_sweep?.();
        // 补扫之后再做回收。这里 rIC 让出主线程恢复帧画面提交（按钮+瓦片升级
        // 已排入），同步回收会强占一轮 ~12ms，让交互继续卡顿。执行时再次
        // is_visible（已回可见页自动跳过）。
        if (this._recycle_worklist.length > 0) {
            const drain_fn = () => this._drain_recycle_worklist();
            if (window.requestIdleCallback) {
                window.requestIdleCallback(drain_fn, { timeout: 1000 });
            } else {
                setTimeout(drain_fn, 60);
            }
        }

        // 停稳后 100ms 才开始渲染高清图
        if (((typeof this._dr_scroll_render_mode === 'function') ? this._dr_scroll_render_mode() : (this._dr_scroll_render_phase || 'highres')) === 'lowres') {
            if (this._dr_scroll_highres_timer == null) {
                this._dr_schedule_highres_after_settle(100);
            }
        }
    },

    /** 手势期记录一页待补建的批注瓦片（去重；补建于恢复后错峰执行） */
    _dr_defer_tile_init(page_index) {
        // 无笔迹页零成本出队：直接标记 deferred 不入队（与 _init_page_tiles
        // 的空页判定同一条件）。快滑常连续穿过数十个无批注页，入队会让它们
        // 以 1页/帧 的排空速度挤占有批注页的初始化窗口。
        // 缓存未就绪时不做此判定：批注可能稍后经缓存恢复，仍入队由
        // _init_page_tiles 的真实判定兜底（那里 cache_ready=false 会原样返回）。
        const page_data = this.page_manager.pages_list[page_index];
        if (page_data && page_data.render_mode === 'pdfjs' && this._cache_ready &&
            page_data.stroke_history.length === 0) {
            page_data.is_tiles_initialized = true;
            page_data._tiles_deferred = true;
            return;
        }
        if (!this._dr_tile_init_queue) this._dr_tile_init_queue = new Set();
        this._dr_tile_init_queue.add(page_index);
    },

    /**
     * 错峰排空延后的批注瓦片初始化：每帧最多一页（rebuild_all 无法抢占，
     * 按页分段是唯一的错峰手段）。手势再次开始时暂停排空，等下一轮恢复。
     * 已滚离视口的页跳过（滚回时 _on_page_visible 会重新入队或直接同步建）。
     */
    _dr_drain_tile_init_queue() {
        if (this._dr_tile_init_draining) return;
        if (!this._dr_tile_init_queue || this._dr_tile_init_queue.size === 0) return;
        this._dr_tile_init_draining = true;
        const step = () => {
            this._dr_tile_init_draining = false;
            if (!this.is_open) {
                this._dr_tile_init_queue.clear();
                return;
            }
            // 新手势开始：剩余页等下一轮恢复补扫再排空
            if (this._dr_renders_paused()) return;
            // 同帧连续出队零成本页：无笔迹（→标记 deferred）、不可见、已初始化
            // 的页直接跳过不占帧槽；只有真实初始化（布局对齐 + TileRenderer 创建
            // + 全量栅格化）才占用当帧（每帧一页）。否则快滑穿过大量无批注页后，
            // 排空会先花几十帧消化空页，真正有批注的页迟迟建不了瓦片。
            while (true) {
                let page_index = -1;
                for (const i of this._dr_tile_init_queue) { page_index = i; break; }
                if (page_index < 0) break;
                this._dr_tile_init_queue.delete(page_index);
                const pd = this.page_manager.pages_list[page_index];
                if (!pd || !pd.is_visible || pd.is_tiles_initialized
                    || pd.render_mode !== 'pdfjs') continue;
                if (this._cache_ready && pd.stroke_history.length === 0) {
                    pd.is_tiles_initialized = true;
                    pd._tiles_deferred = true;
                    continue;
                }
                this._resize_page_layout(page_index, this._get_page_base_width());
                this._init_page_tiles(page_index);
                this._update_overlay_size(page_index);
                break;
            }
            if (this._dr_tile_init_queue.size > 0) {
                this._dr_tile_init_draining = true;
                requestAnimationFrame(step);
            }
        };
        requestAnimationFrame(step);
    },

    _dr_has_pending_commit(page_index) {
        // 回贴快照在途的任务同样算挂起：_dr_flush_deferred_commits 把整表搬进
        // 局部数组后 _deferred_commits 是空的（见 _dr_flush_jobs）。只认表的话，
        // 恢复补扫会对这些页重新派发渲染，把快照里尚未回贴的成果全部按代次丢弃。
        return this._deferred_commits.has(page_index)
            || this._dr_flush_jobs?.has(page_index) === true;
    },

    /** 挂起提交的权威序号（无挂起返回 -1）。
     *
     *  force 渲染据此判断「本代次的最新成果只是还没回贴」：此时重渲只会让快照
     *  任务因代次过期被丢弃，成果白做、画布白换一次。 */
    _dr_pending_commit_seq(page_index) {
        const job = this._deferred_commits.get(page_index)
            || this._dr_flush_jobs?.get(page_index);
        return job ? job.my_seq : -1;
    },

    /** 丢弃一页的挂起提交（位图按归属收进缓存，不白做栅格化）。
     *  页面离开视口/被卸载时调用：回视后走缓存快速路径回贴，且不会被
     *  残留的 pending 守卫挡住渲染。
     *
     *  归属校验：挂起表是实例级的，标签切换（viewKeepAlive 不经过 close）后
     *  可能还留着**上一份文档**的任务。那种位图绝不能按新文档的页码写进
     *  位图缓存（回贴出来就是另一份文档的内容），只能直接释放。 */
    _dr_cancel_page_deferred_commit(page_index) {
        const job = this._deferred_commits.get(page_index);
        if (!job) return false;
        this._deferred_commits.delete(page_index);
        if (this.page_manager?.pages_list?.[page_index] === job.page_data) {
            this._dr_discard_commit_job(job);
        } else {
            this._dr_drop_commit_job(job);
        }
        return true;
    },

    /** 单个挂起任务持有的位图字节数（与位图缓存的记账口径一致：w×h×4） */
    _dr_job_bytes(job) {
        return Math.max(0, (job?.src_w | 0) * (job?.src_h | 0) * 4);
    },

    /**
     * 挂起提交当前持有的位图总字节数 = 挂起表 + 正在回贴的快照。
     *
     * 快照必须计入：_dr_flush_deferred_commits 会把整表搬进局部数组再逐帧回贴，
     * 期间新完成的渲染仍会经 _dr_defer_commit 进表。只统计表的话同一批位图在
     * 「快照 + 表」里各存一份，8K 整页（≈316MiB）叠加起来可达数 GiB。
     * _dr_flush_held_bytes 用加减维护而非赋值：rAF 续批未跑完时
     * _dr_on_render_resume 可能再起一次 flush，两次快照会同时存在；减到 0 为止。
     */
    _dr_deferred_commit_bytes() {
        let bytes = this._dr_flush_held_bytes || 0;
        for (const job of this._deferred_commits.values()) {
            bytes += this._dr_job_bytes(job);
        }
        return bytes;
    },

    /** 挂起提交的字节上限：位图缓存预算的 1/4，至少 16MB（见 _dr_defer_commit） */
    _dr_deferred_cap_bytes() {
        return Math.max(16 * 1024 * 1024, (this._bitmap_cache_max_bytes || 0) / 4);
    },

    /**
     * 把挂起表裁回上限（条数 8 + 字节）。上限语义的唯一实现：入表后与
     * flush 的「手势期放回」两处都必须调用它。
     *
     * 手势期放回尤其需要：flush 期间表被清空、快照在局部数组里，新任务按
     * 旧上限（只看表）可以再填满一份；放回时两份合流，若无本函数总持有量
     * 就是上限的两倍。被丢的任务走取消路径（位图按归属收进位图缓存，不白做）。
     */
    _dr_enforce_deferred_cap() {
        const max_bytes = this._dr_deferred_cap_bytes();
        // 无例外：即使只剩最后一条，超上限也丢弃。位图不是被销毁，而是按归属
        // 转交 L1/L2（见 _dr_discard_commit_job）；留一条等于把「上限」变成
        // 「上限 + 单张最大位图」——8K 下就是 316MiB 的常驻超额，与「宁可关掉
        // 也不溢出」的硬规则冲突。预渲染任务同样封顶：手势期它们确实回贴不了，
        // 但豁免会让全预渲染的表无界增长（tests/scroll-stress-4k-framebuffer.mjs
        // 实测 72MB > 24MB 上限）；放不下时交给 L1/L2，实在放不下才释放重渲。
        while (this._deferred_commits.size > 8 ||
               this._dr_deferred_commit_bytes() > max_bytes) {
            const victim = this._dr_pick_deferred_victim();
            if (victim == null) break;
            const job = this._deferred_commits.get(victim);
            // 空白可见页：这条位图是唯一的写入者。丢掉它页面会白着等下一次
            // 可见性扫描（实测 21 帧、首内容 367ms），所以这里直接提交——
            // 一次性 1~3ms drawImage，比一段无写入者的白屏便宜得多。
            // 已有内容的页不受影响：它照常走「转交缓存」路径。
            if (job && job.page_data?.is_visible && !(job.page_data.pdf_render_css_width > 0) &&
                this.page_manager?.pages_list?.[victim] === job.page_data &&
                job.page_data.pdf_render_seq === job.my_seq) {
                this._deferred_commits.delete(victim);
                job.page_data._dr_commit_pending =
                    this._deferred_commits.has(victim)
                    || this._dr_flush_jobs?.has(victim) === true;
                const prev_flushing = this._dr_flushing_commits;
                this._dr_flushing_commits = true;   // 绕过 48ms 提交间距
                this._dr_force_blank_commit = true; // 绕过手势期挂起
                try {
                    const committed = this._pdf_commit_render_result(
                        victim, job.page_data, job.source, job.src_w, job.src_h,
                        job.css_w, job.target_dpr, job.my_seq, job.is_prerender,
                        job.cacheable, job.is_placeholder === true);
                    // 提交没接管（无画布/过期/不可见）：位图仍归本函数，必须按归属
                    // 处理掉，否则这条被移出表的位图会永久泄漏。
                    if (!committed) this._dr_discard_commit_job(job);
                } finally {
                    this._dr_flushing_commits = prev_flushing;
                    this._dr_force_blank_commit = false;
                }
                continue;
            }
            // 走取消路径而不是 discard+delete：它带文档归属校验，
            // 跨文档的残留任务只释放、不写进当前文档的位图缓存。
            this._dr_cancel_page_deferred_commit(victim);
        }
    },

    /** 超限时挑选要丢弃的挂起任务：先预渲染、再离活动页最远、同分取最旧（插入序） */
    _dr_pick_deferred_victim() {
        const active = this.active_page_index;
        let best = null;
        let best_score = -Infinity;
        for (const [idx, job] of this._deferred_commits) {
            const dist = active >= 0 ? Math.abs(idx - active) : 0;
            const score = (job.is_prerender ? 1e6 : 0) + dist;
            if (score > best_score) { best_score = score; best = idx; }
        }
        return best;
    },

    /** 挂起一个渲染结果提交。同页新结果取代旧结果（旧位图按归属释放） */
    _dr_defer_commit(job) {
        const prev = this._deferred_commits.get(job.page_index);
        if (prev) {
            // 归属校验（与 _dr_cancel_page_deferred_commit 同口径）：同页旧任务把
            // 位图按归属收进 L1；跨文档残留（切标签不经过 close）只能释放，绝不
            // 能带着新文档的 pm 写进 L1，否则回贴出来就是另一份文档的内容。
            if (prev.page_data === job.page_data) this._dr_discard_commit_job(prev);
            else this._dr_drop_commit_job(prev);
        }
        this._deferred_commits.set(job.page_index, job);
        // 布尔投影随权威表更新：入表即 true；若下面的上限保护当场把它丢弃，
        // 取消路径会把标志再同步回 false。
        job.page_data._dr_commit_pending = this._deferred_commits.has(job.page_index)
            || this._dr_flush_jobs?.has(job.page_index) === true;
        // 上限保护：条数 8 + 字节（位图缓存预算的 1/4）双重封顶。
        // 只按条数限不住内存：2048 宽 A4 一条就 ≈23.7MB，8 条 ≈190MB，且与
        // 显示画布、位图缓存同时存在（手势期正是位图集中的时候）；条目数一样
        // 但页面尺寸可差 4 倍以上（横版/竖版、DPR 不同）。
        // 超限时优先丢弃离活动页最远的预渲染条目，其次最旧的（插入序）；
        // 丢弃的位图按归属转交缓存，不白做栅格化。
        //
        // 无例外（2026-12，统一内存口径）：即使只剩一条，超上限也丢。旧实现
        // 保留最后一条，于是 8K 单张（≈316MiB）可以长期超过 24MiB 上限三倍以上，
        // 是当时唯一还允许超预算的结构。位图不会消失：_dr_discard_commit_job
        // 把它交给 L1，L1 按自己的上限驱逐时再交给 L2（能放下的话）。
        // 真正放不下（源位图超过 L1/L2 上限）时位图被释放、页面下次重渲。
        this._dr_enforce_deferred_cap();
        // 非手势期挂起（=48ms 节流门路径）：必须自动调度回贴。停稳补扫触发的
        // 升清渲染完成时，resume 的 flush 早已跑过（快照不含这些新 job），flush
        // 循环的 rAF 续批也只覆盖自己的快照——不自动调度的话位图滞留本表，
        // 页面停在模糊占位直到下一次手势（实测「快滑后模糊要点一下才刷新」根因）。
        // 手势期挂起不调度：手势帧内回贴正是手势门要避免的事，且 flush 内提交
        // 会撞手势门重新挂起白耗帧；交给 _dr_on_render_resume 统一回贴。
        if (!this._dr_renders_paused()) {
            if (this._dr_annotation_drawing_active()) this._dr_schedule_deferred_flush(32);
            else this._dr_schedule_deferred_flush();
        }
    },

    /** rAF 幂等调度一次挂起提交回贴。flush 内提交经 bypass 旗标直通节流门，
     * 不会再走挂起路径，无自递归；若 flush 运行中新手势开始，提交撞手势门
     * 由 flush 自身留在快照里重试（不重新挂起），等待恢复后继续。 */
    _dr_schedule_deferred_flush(delay_ms = 0) {
        if (this._dr_flush_scheduled) return;
        this._dr_flush_scheduled = true;
        const run = () => {
            this._dr_flush_scheduled = false;
            this._dr_flush_deferred_commits();
        };
        if (delay_ms > 0) setTimeout(run, delay_ms);
        else requestAnimationFrame(run);
    },

    /** 快照任务离开回贴循环（提交/丢弃/放回）：撤销它对 pending 守卫的占位。
     *  只按身份删除：同一页可能已被更新的快照任务接手（见 _dr_flush_jobs）。 */
    _dr_flush_job_release(job) {
        const jobs = this._dr_flush_jobs;
        if (jobs && jobs.get(job.page_index) === job) jobs.delete(job.page_index);
    },

    /**
     * 释放一个不再提交的挂起任务持有的位图（仅 cacheable=true 归调用方语义）。
     * cacheable 的位图（渲染线程产出）收入位图缓存而非丢弃：提交被更新的
     * 渲染取代或超出挂起上限时，位图内容仍然有效（同一页的合法渲染成果），
     * 入缓存后滚回/升清判定可直接复用，避免预渲染白做。
     */
    _dr_discard_commit_job(job) {
        // 布尔是挂起表的投影（_on_page_visible / 补扫只读它）：按「表 + 回贴快照」
        // 重算而不是无条件置 false —— 同页可能已有更新的任务接手，置 false 会
        // 让那个任务的 pending 守卫失真。
        job.page_data._dr_commit_pending = this._deferred_commits.has(job.page_index)
            || this._dr_flush_jobs?.has(job.page_index) === true;
        if (job.cacheable && job.src_w > 0 && job.src_h > 0 &&
            typeof ImageBitmap !== 'undefined' && job.source instanceof ImageBitmap) {
            this._bitmap_cache_put(job.page_index, job.source, job.css_w, job.target_dpr,
                job.src_w, job.src_h, job.is_placeholder === true,
                job.page_data?.is_visible === true);
        } else {
            try { job.source.close?.(); } catch (_) {}
        }
    },

    /** 丢弃一个已不属于当前文档的挂起任务：位图直接释放，绝不写缓存
     *  （此时 page_index 指向的是新文档的页，写进去就是跨文档污染）。 */
    _dr_drop_commit_job(job) {
        job.page_data._dr_commit_pending = this._deferred_commits.has(job.page_index)
            || this._dr_flush_jobs?.has(job.page_index) === true;
        try { job.source.close?.(); } catch (_) {}
    },

    /**
     * 回贴全部挂起提交。逐帧限量（每帧时间预算 6ms）：多页大位图换帧
     * 堆叠在同一帧正是掉帧来源，静默后的恢复刷新也要保持顺滑。
     * 另按全局提交间距节流（this.constructor._DR_COMMIT_THROTTLE_MS）：卡的不是 JS 时间
     * （commit 本身 1~3ms），是合成器纹理上传——只看 JS 预算会让一帧内
     * 连贴多条全幅位图重新制造上传洪峰。占位不受限。
     */
    _dr_flush_deferred_commits() {
        if (this._deferred_commits.size === 0) return;
        // 同帧回贴顺序：显示车道的挂起提交必须先于预取车道。
        // 预取位图是后台投机成果，晚一帧无感；可见页/占位的位图晚一帧就是可感延迟。
        // 显式分桶（不依赖 sort 的稳定性）：非预渲染保持插入序在前，预渲染在后。
        const jobs = [];
        const prefetch_jobs = [];
        for (const job of this._deferred_commits.values()) {
            (job.is_prerender ? prefetch_jobs : jobs).push(job);
        }
        jobs.push(...prefetch_jobs);
        this._deferred_commits.clear();
        // 快照持有的字节计入挂起总账（见 _dr_deferred_commit_bytes）：回贴跨帧
        // 期间新任务仍会入表，两处加起来才是真实持有量。
        // 同时登记到 _dr_flush_jobs：快照期间表是空的，pending 守卫必须还能看到
        // 这些任务（否则恢复补扫会重派页、快照成果按代次全丢）。
        const flush_jobs = this._dr_flush_jobs || (this._dr_flush_jobs = new Map());
        for (const job of jobs) {
            this._dr_flush_held_bytes = (this._dr_flush_held_bytes || 0) + this._dr_job_bytes(job);
            flush_jobs.set(job.page_index, job);
            // 表已搬空、快照接手：布尔投影按「表 + 快照」重算，顺带自愈此前
            // 任何「表里有、标志却是 false」的残留。
            job.page_data._dr_commit_pending = this._deferred_commits.has(job.page_index)
            || this._dr_flush_jobs?.has(job.page_index) === true;
        }
        // 快照所属文档：rAF 续批跨帧运行，期间 close()/换文档都已发生时
        // 局部 jobs 数组不会被 close 清掉，必须在这里按代次丢弃。
        const pm = this.page_manager;
        let i = 0;
        const step = () => {
            if (!this.is_open || this.page_manager !== pm) {
                for (; i < jobs.length; i++) {
                    this._dr_flush_held_bytes = Math.max(0,
                        (this._dr_flush_held_bytes || 0) - this._dr_job_bytes(jobs[i]));
                    this._dr_flush_job_release(jobs[i]);
                    this._dr_drop_commit_job(jobs[i]);
                }
                return;
            }
            const budget_end = performance.now() + 6;
            while (i < jobs.length && performance.now() < budget_end) {
                const job = jobs[i];
                // 页已重建/换文档：位图归属失效，不得提交也不得写进缓存
                if (pm.pages_list?.[job.page_index] !== job.page_data) {
                    i++;
                    this._dr_flush_job_release(job);
                    this._dr_drop_commit_job(job);
                    continue;
                }
                // 全幅提交间距节流：未到间距就整批让出本帧（下帧继续）。
                // 占位立即贴：防白屏优先，位图小（0.25 面积）上传可忽略。
                if (!job.is_placeholder &&
                    performance.now() - (this._dr_last_full_commit_at || 0)
                        < this.constructor._DR_COMMIT_THROTTLE_MS) {
                    break;
                }
                // 手势门：**不要**把任务交给 _pdf_commit_render_result 去重新挂起。
                // 挂起会把它放回 _deferred_commits（并返回 true），下一次 flush
                // 又提交一遍 —— 同一任务被计两次提交（实测 4 个唯一任务 6 次）。
                // 这里直接把剩余任务原样放回挂起表（不经过提交入口，不计一次
                // 提交），恢复后的 flush 再回贴：任务不丢、位图不复制、语义不变。
                if (!job.is_placeholder && job.cacheable &&
                    typeof ImageBitmap !== 'undefined' && job.source instanceof ImageBitmap &&
                    (this._dr_renders_paused() || this.is_drawing)) {
                    for (; i < jobs.length; i++) {
                        const rest = jobs[i];
                        this._dr_flush_held_bytes = Math.max(0,
                            (this._dr_flush_held_bytes || 0) - this._dr_job_bytes(rest));
                        this._dr_flush_job_release(rest);
                        if (pm.pages_list?.[rest.page_index] !== rest.page_data) {
                            this._dr_drop_commit_job(rest);
                        } else if (this._deferred_commits.has(rest.page_index)) {
                            // 已有更新的结果接手该页：旧位图按归属收进缓存
                            this._dr_discard_commit_job(rest);
                        } else {
                            this._deferred_commits.set(rest.page_index, rest);
                            rest.page_data._dr_commit_pending =
                                this._deferred_commits.has(rest.page_index)
                                || this._dr_flush_jobs?.has(rest.page_index) === true;
                        }
                    }
                    // 放回后重新封顶：期间新入表的任务与快照合流，只看表的话
                    // 总持有量会是上限的两倍（见 _dr_enforce_deferred_cap）。
                    this._dr_enforce_deferred_cap();
                    // 只因落笔而让出（不是手势暂停）：抬笔没有统一的 flush 入口，
                    // 用 rAF 续批自轮询，抬笔后的下一帧自动回贴。每帧一次空转，
                    // 无分配、无 DOM 读。
                    if (!this._dr_renders_paused()) {
                        // Drawing-active path: coalesce with a short delay (no per-frame storm).
                        // Not-paused means a resume callback is not guaranteed, so schedule here.
                        if (this._dr_annotation_drawing_active()) this._dr_schedule_deferred_flush(32);
                        else this._dr_schedule_deferred_flush();
                    }
                    return;
                }
                i++;
                this._dr_flush_held_bytes = Math.max(0,
                    (this._dr_flush_held_bytes || 0) - this._dr_job_bytes(job));
                this._dr_flush_job_release(job);
                job.page_data._dr_commit_pending = this._deferred_commits.has(job.page_index)
                    || this._dr_flush_jobs?.has(job.page_index) === true;
                if (job.page_data.pdf_render_seq !== job.my_seq) {
                    // 已被更新的渲染接管：位图按归属释放，不得回贴
                    this._dr_discard_commit_job(job);
                    continue;
                }
                // GPU 掉线代次守卫：快照期间发生掉线时，局部 jobs 数组不在
                // _dr_handle_gpu_lost 的清理范围内（它只清表与 _dr_flush_jobs）。
                // 旧代次位图既不得回贴新代次显示层，也不得按归属写进缓存
                // （内容可能已分离/全黑）——直接释放。
                if ((job.gpu_epoch || 0) !== (this._dr_gpu_epoch || 0)) {
                    this._dr_drop_commit_job(job);
                    continue;
                }
                if (!job.is_placeholder) {
                    this._dr_last_full_commit_at = performance.now();
                }
                // bypass 旗标：flush 内的提交不再进全局门（防自递归挂起）
                this._dr_flushing_commits = true;
                let committed;
                try {
                    committed = this._pdf_commit_render_result(
                        job.page_index, job.page_data, job.source, job.src_w, job.src_h,
                        job.css_w, job.target_dpr, job.my_seq, job.is_prerender, job.cacheable,
                        job.is_placeholder === true);
                } finally {
                    this._dr_flushing_commits = false;
                }
                if (!committed) this._dr_discard_commit_job(job);
            }
            if (i < jobs.length) requestAnimationFrame(step);
        };
        step();
    },

    /** 交换显示画布：目标尺寸与当前画布不符时，优先从显示画布池换一块**精确
     *  尺寸**的画布（像素 1:1、CSS 尺寸原样继承、DOM 位置不变），旧画布立即
     *  归还池；池里没有精确尺寸才退回就地 width/height 赋值（旧行为）。
     *
     *  为什么值得换：canvas 尺寸赋值会丢弃整个 backing store 并重建合成器
     *  纹理（AGENTS.md 记录的 ~200ms rAF 帧饿）。换入池中同尺寸画布后目标已
     *  就绪，唯一的重分配发生在建池那一次。只在池**已有**精确匹配时调用
     *  _acquire_display_canvas：池未命中就地重分配，不为一次提交新建画布
     *  （新建同样要付两次尺寸写，却多占池预算）。 */
    _dr_swap_display_canvas(page_data, src_w, src_h) {
        const canvas = page_data.pdf_canvas;
        if (!canvas) return null;
        // 只在确实需要换尺寸时查池：调用方已按同尺寸守卫过滤，这里再判一次
        // 是为了让「等尺寸调用」仍走下面的无条件赋值（真实浏览器给 width
        // 赋同值同样会重置 backing store，调用方必须自己守卫）。
        if (canvas.width !== src_w || canvas.height !== src_h) {
            const pool = this._display_canvas_pool || [];
            for (const c of pool) {
                if (c.width !== src_w || c.height !== src_h) continue;
                // 调用方在同一任务里会立刻用不透明 drawImage 全幅覆盖新画布
                // （_pdf_commit_render_result），抹白只是一次白付的整页 fillRect。
                const fresh = this._acquire_display_canvas(src_w, src_h, { wipe: false });
                if (fresh) {
                    fresh.style.width = canvas.style.width;
                    fresh.style.height = canvas.style.height;
                    if (canvas.parentNode) canvas.parentNode.replaceChild(fresh, canvas);
                    else page_data.page_element?.prepend?.(fresh);
                    page_data.pdf_canvas = fresh;
                    this._dr_track_live_canvas?.(page_data.index);
                    page_data._dr_canvas_painted = false;
                    this._release_display_canvas(canvas);
                    return fresh;
                }
                break;
            }
        }
        // 无同尺寸池画布时的兜底：仅在允许重配的调用路径下才原地 resize。
        // alpha:false canvas resize 会清成黑底；普通翻页/重渲染不应走到这里。
        if (canvas.width !== src_w || canvas.height !== src_h) {
            const allow = !(canvas.width > 0 && canvas.height > 0) || page_data._dr_backing_resize_ok === true || this._dr_resize_in_progress?.() === true;
            if (allow) {
                canvas.width = src_w;
                canvas.height = src_h;
            }
        }
        return canvas;
    },

    /** 离屏 idle 换帧：位图立即进位图缓存（所有权交给缓存），只留一条轻量标记；
     *  idle 时若页仍不可见、位图还在缓存里，再把画布换帧补上。
     *  可见页不受影响：它一进入视口就删掉标记，正常路径用缓存快速回贴
     *  （零栅格化、零重分配）；手势期也不在这里换帧。
     *  与挂起提交的区别：标记不持有位图，缓存 LRU 随时可驱逐，驱逐后只是
     *  少一次离屏补画，可见时照常栅格化，绝不会画出已 close 的位图。 */
    _dr_defer_idle_swap(job) {
        const pd = job.page_data;
        window.__vpOpenTrace?.mark?.('commit:idle-swap', {
            page: job.page_index + 1, bytes: (job.src_w | 0) * (job.src_h | 0) * 4,
        });
        if (job.cacheable) {
            this._bitmap_cache_put(job.page_index, job.source, job.css_w, job.target_dpr,
                job.src_w, job.src_h, job.is_placeholder === true,
                job.page_data?.is_visible === true);
        } else {
            try { job.source.close?.(); } catch (_) {}
        }
        pd._dr_commit_pending = this._deferred_commits.has(job.page_index)
            || this._dr_flush_jobs?.has(job.page_index) === true;
        if (!this._idle_canvas_swaps) this._idle_canvas_swaps = new Map();
        this._idle_canvas_swaps.set(job.page_index, {
            page_data: pd, css_w: job.css_w, target_dpr: job.target_dpr, my_seq: job.my_seq,
            // 持有位图引用：L1 条目可能先被 LRU 驱逐（并 close），而标记要等到
            // idle 才执行。位图仍可用时直接回贴，这次离屏换帧就不会静默丢失。
            source: job.cacheable ? job.source : null,
        });
        this._dr_schedule_idle_swap_drain();
    },

    _dr_schedule_idle_swap_drain() {
        if (this._dr_idle_swap_scheduled) return;
        this._dr_idle_swap_scheduled = true;
        const run = () => {
            this._dr_idle_swap_scheduled = false;
            this._dr_drain_idle_swaps();
        };
        if (typeof window.requestIdleCallback === 'function') {
            window.requestIdleCallback(run, { timeout: 1000 });
        } else {
            setTimeout(run, 0);
        }
    },

    /** 排空离屏换帧：一次 idle 回调只补一页（与 flush 的每帧预算同一思路），
     *  剩下的重新排 idle。页已换文档/已可见/被新渲染接管/位图已驱逐 → 丢弃标记。 */
    _dr_drain_idle_swaps() {
        const map = this._idle_canvas_swaps;
        if (!map || map.size === 0) return;
        // 不按 is_open 整批作废：关文档时 _cancel_prerender 已清空标记（它才是
        // 唯一的清理入口），而迟到的 idle 回调靠下面的页身份/代次校验逐条跳过。
        // 手势期不换帧：重分配正是手势门要避免的；留到恢复后的 idle。
        if (this._dr_renders_paused()) return;
        let drawn = 0;
        for (const [idx, marker] of [...map]) {
            map.delete(idx);
            const pd = this.page_manager?.pages_list?.[idx];
            if (pd !== marker.page_data || pd.is_visible || !pd.pdf_canvas) continue;
            if (pd.pdf_render_seq !== marker.my_seq) continue;
            const entry = this._bitmap_cache_get(idx, marker.css_w, marker.target_dpr);
            // L1 条目可能已被驱逐：标记自己持有的引用若仍可用就直接回贴
            // （被 cache 驱逐时位图已 close，宽高归零，自然落到丢弃分支）。
            const bitmap = entry ? entry.bitmap : marker.source;
            marker.source = null;
            if (!bitmap || !(bitmap.width > 0) || !(bitmap.height > 0)) continue;
            this._pdf_commit_render_result(idx, pd, bitmap, bitmap.width,
                bitmap.height, marker.css_w, marker.target_dpr, marker.my_seq,
                true, false, false);
            if (++drawn >= 1) break;
        }
        if (map.size > 0) this._dr_schedule_idle_swap_drain();
    },

    // ====== 渲染线程宿主（栅格化卸载到独立线程） ======

    /**
     * 传给 pdf.js 的有效旋转角 = 页面自己的 /Rotate + 用户旋转。
     *
     * 这是「部分页面会倒」的根因。pdf.js 的 viewport 参数里 rotation 有默认值
     * this.rotate —— **不传这个键时用页面自己的 /Rotate，显式传值就把它整个覆盖掉**。
     * 我们原来每一处都写 `rotation: this._page_rotation`（默认 0），于是 PDF 里声明
     * `/Rotate 180` 的页面被按 0 渲染，整页倒过来；同文档里 `/Rotate 0` 的页面
     * 正常——正好就是真机上的"部分页面会倒"（194 页语料：155 页 /Rotate 180 +
     * 61 页 /Rotate 0，用户实测第 20 页倒、第 21 页正常，与数据完全吻合）。
     *
     * 顺带修掉第二处不一致：document_loader 取初始页尺寸时不传 rotation 键，
     * 拿到的是**含 /Rotate** 的尺寸，而渲染路径拿的是不含的尺寸——凡是
     * /Rotate 90/270 的页，页盒比例会反过来，盒子形状跟着错。
     * @param {object} pdf_page - PDFPageProxy
     * @returns {number} 0/90/180/270
     */
    _page_view_rot(pdf_page) {
        const own = pdf_page?.rotate | 0;
        const total = own + (this._page_rotation | 0);
        return ((total % 360) + 360) % 360;
    },

    /**
     * 记录一次「渲染线程 → 主线程」回退的原因（S1 诊断）。
     *
     * WebView 的 console.warn 不进终端，真机上首帧走了哪条路、为何回退曾经完全
     * 不可见（worker 的 `window is not defined` 就是这样藏了几轮）。这里保留有界
     * 的结构化记录，跑分探针读它；正常打开时数组为空，零开销。
     *
     * console 侧只对**意外**回退告警：system-font-fallback 是用户显式打开的
     * 慢路径（每页都会走主线程，属预期），为它每页打一行 warn 只会把真正的
     * render-error 埋掉。原因聚合只做一次（首次出现时），数组仍然逐条记录。
     * @param {string} reason 稳定标识（不是给用户看的文案，便于报告里聚合）
     * @param {*} [detail]
     */
    _note_render_fallback(reason, detail) {
        if (this._render_fallback_reasons.length >= 20) return;
        this._render_fallback_reasons.push({
            reason,
            // 结构化字段：与 reason 字符串互补，探针按 code/retryable 断言
            code: detail?.code || null,
            retryable: detail?.retryable === true,
            detail: detail == null ? null : String(detail?.message || detail),
            page: this.active_page_index ?? null,
            at: Date.now()
        });
        if (reason === 'system-font-fallback-opted-in') {
            // 预期路径：只提示一次，别把 console 刷满
            if (this._fb_logged_intentional) return;
            this._fb_logged_intentional = true;
            console.info('[DocumentReader] 系统字体补全已开启：渲染线程用 FontFace 路径渲染特殊字符（不再回主线程）');
            return;
        }
        if (!this._fb_logged_reasons) this._fb_logged_reasons = new Set();
        if (this._fb_logged_reasons.has(reason)) return;   // 同类原因只告警一次
        this._fb_logged_reasons.add(reason);
        console.warn('[DocumentReader] 渲染线程回退:', reason, detail || '');
    },
};

export function install_render(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, render_methods);
}
