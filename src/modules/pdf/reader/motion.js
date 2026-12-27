/**
 * 文档阅读器 · 平移/缩放 transform、缩放状态、惯性、pinch 速度、滚轮
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_motion()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { PINCH_ANNOTATE_SCALE_ARM_PX } from '../../gesture/index.js';
import { PINCH_ANNOTATE_TOLERANCE, PINCH_ANNOTATE_DEAD_BAND_RATIO, PINCH_ANNOTATE_DEAD_BAND_MID_PX, PINCH_START_DELAY_ANNOTATE_MS } from './constants.js';

/**
 * 惯性速度上限（单位与 `_dr_gesture_vx/vy` 相同：每 16.7ms 的像素）。
 *
 * 60 ≈ 3600 px/s。摩擦每帧保留 0.94，几何级数下总滑行距离约
 * `60 / (1 - 0.94) ≈ 1000px`，正好一屏 1080p 的高度：再快就会一甩跳过
 * 一整屏，用户会丢失阅读位置。正常手速甩动（20~40）完全不受影响；
 * 滚轮缩放按画布平移估速时单帧可达数百，全靠这道上限收敛。
 * 钳制是矢量的（等比缩放），只压速度、不改方向。
 */
const DR_MOMENTUM_MAX_SPEED = 60;

/**
 * 惯性滑行的基础衰减（每 16.7ms 的速度保留比例）。
 *
 * 设置 `momentumLevel` 选档：slow / normal / fast / ultra。值越大阻力越小、
 * 松手后滑得越远；normal = 0.94 与历史行为一致。缺省/非法值一律按 normal。
 */
const DR_MOMENTUM_FRICTION = { slow: 0.90, normal: 0.94, fast: 0.96, ultra: 0.98 };

// ====== 按需扫描的二分工具 ======
//
// _page_positions.tops 单调递增，heights 非负，因此 bottom = top + height 与
// 矩形中心 top + height/2 同样单调不减。可见集与最近页只在这些序列的
// 「跨过某个值」处变化，二分就能在 O(log N) 内回答「现在与上次扫描是否同一段」，
// 不需要像 _check_page_visibility 那样逐页遍历。
//
// 四个谓词与扫描里的判据逐字对应：
//  - bottom >= v：扫描二分的起点（`pb < min_page_bottom → lo = mid + 1`）；
//  - bottom >  v：页与视口上沿相交（`visual_bottom > container_top`）；
//  - top    >  v：页顶越过视口下沿（`visual_top > container_bottom` 的提前收手）；
//  - top    <  v：页与视口下沿相交（`visual_top < container_bottom`）；
//  - mid    <= v：最近页的取整位置（argmin |mid - center|）。

function _first_page_bottom_ge(tops, heights, v) {
    let lo = 0, hi = tops.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((tops[mid] + heights[mid]) < v) lo = mid + 1; else hi = mid;
    }
    return lo;
}

function _first_page_bottom_gt(tops, heights, v) {
    let lo = 0, hi = tops.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((tops[mid] + heights[mid]) <= v) lo = mid + 1; else hi = mid;
    }
    return lo;
}

function _first_page_top_gt(tops, v) {
    let lo = 0, hi = tops.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tops[mid] <= v) lo = mid + 1; else hi = mid;
    }
    return lo;
}

function _last_page_top_lt(tops, v) {
    let lo = 0, hi = tops.length;   // 答案 ∈ [-1, n)
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tops[mid] < v) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
}

function _last_page_mid_le(tops, heights, v) {
    let lo = 0, hi = tops.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if ((tops[mid] + heights[mid] / 2) <= v) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
}

const motion_methods = {
    // 惯性速度上限随方法一起安装到原型上：方法体在测试里被单独切出执行时
    // 拿不到模块作用域常量，读实例字段才能既保持单一来源又可被测试注入。
    _dr_momentum_max_speed: DR_MOMENTUM_MAX_SPEED,

    /** 按当前工具模式配置两指缩放死区：批注模式放大，移动模式恢复默认。 */
    _apply_pinch_mode() {
        const pinch = this._pinch_source;
        if (!pinch) return;
        const annotate = this.draw_mode !== 'move';
        pinch.startDelayMs = annotate ? PINCH_START_DELAY_ANNOTATE_MS : 0;
        // 批注模式：两指间距变化不足 40px 前只平移不缩放；移动模式保持即时缩放
        pinch.scaleArmDistance = annotate ? PINCH_ANNOTATE_SCALE_ARM_PX : 0;
        if (annotate) {
            pinch.setToleranceSet(PINCH_ANNOTATE_TOLERANCE);
            pinch.setDeadBand(PINCH_ANNOTATE_DEAD_BAND_RATIO, PINCH_ANNOTATE_DEAD_BAND_MID_PX);
        } else {
            pinch.setToleranceSet(null);
            pinch.resetDeadBand();
        }
    },

    // ====== 缩放与 LOD ======

    /** 计算平移边界：缩放后内容是否超出视口，决定可拖动范围 */
    _dr_update_move_bound() {
        if (!this._zoom_wrapper || !this._scroll_container) return;
        const wrapper = this._zoom_wrapper;
        const container = this._scroll_container;
        const mb = this.dr_move_bound;
        const s = this.dr_scale;

// 读 DOM 布局属性（container.clientWidth/clientHeight 等）。
        //
        // 调用方是「捏合缩放逐次 delta」与 `_dr_apply_scale`（滚轮缩放、惯性收尾、
        // resize），**不是**惯性滑行逐帧 —— 惯性 tick 只调 _dr_update_canvas_position，
        // 用的是上一次算好的边界。所以这里的节流目标是 60~120Hz 的捏合/滚轮路径。
        //
        // 旧实现用 `now - _dr_mb_dom_time > 16` 做节流，注释写着「每帧最多读一次」，
        // 但这些路径的回调间隔本身就是 ~16.7ms，永远 > 16 → **该缓存从不命中**，
        // 每次都固定 3 次强制布局读（clientWidth ×2 + clientHeight）。意图对，实现错。
        //
        // 改为按「几何是否真的变了」失效：这几个取值只随容器尺寸 / 页面布局变化，
        // 与逐帧位移无关，两条变化源都有明确的代码入口（_invalidate_page_positions
        // 与 reader resize 轻量通道），由它们置脏即可。
        //
        // 500ms 时间兜底**保留**（2026-12 复核，不是没查）：
        //  - 常规路径确已被上面两条失效源覆盖；
        //  - 但 _restore_tab_view() 会整体替换 _page_positions（正是 ch 的输入）
        //    而不置 _dr_mb_dom_dirty：视图常驻下切换标签后，缓存会一直陈旧。
        //    兜底让它半秒内自愈，且只影响贴边钳制，不改变运动轨迹；
        //  - reader-momentum.mjs 的「超过 500ms 兜底阈值会重读一次」已把该行为
        //    钉成回归，删除它等于删掉一条既有守卫。
        // 成本：每 500ms 至多一次刷新 = clientWidth/clientHeight 各一次
        // （基准页宽本身已缓存，不再额外读 clientWidth）。
        const now = performance.now();
        if (!this._dr_mb_dom_cache || this._dr_mb_dom_dirty ||
            now - this._dr_mb_dom_time > 500) {
            this._dr_mb_dom_dirty = false;
            // 内容高度/宽度用权威布局值，不依赖 wrapper.scrollHeight：
            // flex 容器 + 绝对定位子项下 scrollHeight 可能不撑满显式 height（浏览器实现相关），
            // 会让移动边界被错误 clamp 到初始懒建窗口（≈±K 页），表现为"只能在前几页滑动、
            // 无法翻到下一页"。_page_positions.total 由 _compute_page_layout 按全文档页坐标算好，
            // 与 DOM/CSS 是否正确渲染无关，移动范围始终是完整文档。
            const pos = this._page_positions;
            const content_total = (pos && isFinite(pos.total) && pos.total > 0) ? pos.total : wrapper.scrollHeight;
            const content_w = this._get_page_base_width() || wrapper.scrollWidth;
            this._dr_mb_dom_cache = {
                cw: content_w,
                ch: content_total,
                vw: container.clientWidth,
                vh: container.clientHeight
            };
            this._dr_mb_dom_time = now;
        }
        const { cw: content_w, ch: content_h, vw: viewport_w, vh: viewport_h } = this._dr_mb_dom_cache;

        const needRecompute = this._dr_mb_cache_cw !== content_w ||
            this._dr_mb_cache_ch !== content_h ||
            this._dr_mb_cache_vw !== viewport_w ||
            this._dr_mb_cache_vh !== viewport_h;
        if (needRecompute) {
            this._dr_mb_cache_cw = content_w;
            this._dr_mb_cache_ch = content_h;
            this._dr_mb_cache_vw = viewport_w;
            this._dr_mb_cache_vh = viewport_h;
        }
        // scale 每帧变化时仍需重算 bounds，但跳过 DOM 读取（数学计算极快）

        // X 方向：内容 + padding 始终居中
        const bounded_w = content_w * s;
        if (bounded_w >= viewport_w) {
            mb.min_x = -(bounded_w - viewport_w);
            mb.max_x = 0;
        } else {
            mb.min_x = (viewport_w - bounded_w) / 2;
            mb.max_x = (viewport_w - bounded_w) / 2;
        }

        // Y 方向
        const bounded_h = content_h * s;
        if (bounded_h >= viewport_h) {
            mb.min_y = -(bounded_h - viewport_h);
            mb.max_y = 0;
        } else {
            mb.min_y = (viewport_h - bounded_h) / 2;
            mb.max_y = (viewport_h - bounded_h) / 2;
        }
    },

    /** 将 canvas_x/y 钳制在 move_bound 内 */
    _dr_update_canvas_position() {
        const eps = 0.001;
        const mb = this.dr_move_bound;
        this.dr_canvas_x = Math.max(mb.min_x - eps, Math.min(mb.max_x + eps, this.dr_canvas_x));
        this.dr_canvas_y = Math.max(mb.min_y - eps, Math.min(mb.max_y + eps, this.dr_canvas_y));
        // 边界本身可能是 NaN（页高未布局 / 容器未测量等几何瞬态），而
        // Math.max/min 会原样传播 NaN。非有限的 canvas_x/y 会让下面的
        // transform 字符串变成 translate3d(NaNpx,...) → 整页不绘制（白屏）。
        if (!Number.isFinite(this.dr_canvas_x)) this.dr_canvas_x = 0;
        if (!Number.isFinite(this.dr_canvas_y)) this.dr_canvas_y = 0;
    },

    /** 仅同步 transform（无 LOD 更新，用于高频拖拽）
     *  @param {boolean} impulse - 冲量位移（程序化翻页 / 窗口 resize / Ctrl+0 重置）。
     *   这些路径会连续调用本方法，但它们**不是手势**：既无手指输入也无惯性。
     *   若按「缩放未变 = 平移手势帧」的旧判据一律续期渲染暂停窗口，程序化翻页
     *   会给自己设 120ms 渲染暂停 + 把渲染线程限流到 1 并发 + 武装 170ms 恢复
     *   定时器——点「下一页」后目标页至少 290ms 内不启动任何全清渲染（只剩 0.5x
*   模糊占位），连按几下则暂停窗口持续续期、一直停在模糊态。冲量路径传
 *   true 后这些操作恢复为「立即按目标清晰度渲染」。
 *   仅缩放的分支另有 ResolutionController.mark_interaction() 冻结，本参数不影响。 */
    _dr_sync_transform(impulse = false) {
        if (!this._zoom_wrapper) return;
        // 仅缩放标记交互：冻结的目的是"缩放中目标 DPR 每帧都在变"；
        // 纯平移不冻结，平移中新进入视野的瓦片按可见块立即补齐分辨率
        if (this._dr_last_transform.scale !== this.dr_scale) {
            window.ResolutionController?.mark_interaction();
        } else if (!impulse) {
            // 纯平移也要冻结瓦片 DPR 重建：平移期间每帧调 update_visible_tile_dpr
            // 走完整 DPR 决策（含强制布局），而瓦片升级在滑行中本无意义。
            window.ResolutionController?.mark_interaction();
            // 纯平移手势帧（含惯性滚动）：续期渲染暂停窗口，渲染让路给合成
            this._dr_mark_render_gesture();
        }
        // 最后一道防线：任何非有限值写进 transform 都会让整页不再绘制
        // （白屏），宁可回退到安全几何也不能把 NaN 交给 DOM。
        const tx = Number.isFinite(this.dr_canvas_x) ? this.dr_canvas_x : 0;
        const ty = Number.isFinite(this.dr_canvas_y) ? this.dr_canvas_y : 0;
        const ts = (Number.isFinite(this.dr_scale) && this.dr_scale > 0) ? this.dr_scale : 1;
        this._zoom_wrapper.style.transform = 'translate3d(' + tx + 'px, ' + ty + 'px, 0) scale(' + ts + ')';
        this._dr_last_transform.x = tx;
        this._dr_last_transform.y = ty;
        this._dr_last_transform.scale = ts;
        this._dr_transform_changed = true;
    },

    /**
     * 连续运动（拖拽 / 捏合 / 滚轮缩放）中的限频可见性补扫（~33ms）。
     *
     * 缩放中必须传 visible_only：它只让**新进入**视口的页拿到写入者
     * （挂载 + 0.5x 占位/升清），不做隐藏差集。离场页的画布留到缩放结束的
     * 批量刷新统一留档/回收（那里不是手势期，可以做 GPU 回读），反向缩放时
     * 直接回贴，不出现整页白屏。缩放中原本一次扫描都不跑，滑入视口的页
     * 在整段手势里既不被标记也不渲染 —— 正是「缩放时白屏、松手恢复」的来源。
     *
     * 33ms 节流之外还有一道「按需」闸门（_dr_scan_redundant）：扫描的全部
     * 可见集/最近页结论只随「视口边与页边 / 视口中心与页矩形中心」的跨越而变，
     * 纯平移时绝大多数 33ms 槽位都没有跨越任何一条，整段跳过即可。跳过的只是
     * 逐页遍历；与时间相关的簿记（滚动方向/速度、文档清理期限）照常推进。
     */
    _dr_motion_scan() {
        const vt = performance.now();
        if (vt - (this._dr_drag_vis_t || 0) < 33) return false;
        // 时间戳只在真正扫描时推进（与旧实现一致）：被闸门跳过的槽位不占用限频窗口，
        // 下一个帧仍可立即响应真实的跨越。
        const scanned = this._dr_scan_slot(this._dr_is_zooming);
        if (scanned) this._dr_drag_vis_t = vt;
        return scanned;
    },

    /**
     * 33ms 扫描槽位的执行体：按需闸门 → 扫描 → 状态记账。
     *
     * 连续运动路径（拖拽 / 惯性 / 缩放补扫）共用一个闸门：
     * 两次扫描之间，可见集 / 最近页 / 遍历范围 / 几何输入的结论只可能在
     * 「视口边或中心跨过某页边或中心」时变化，其余槽位整段跳过。
     * 跳过时仍推进滚动簿记（方向 / 速度 / 时间戳）与文档清理期限，
     * 与照常扫描开头那一段完全一致（_dr_note_scroll_motion 是它的唯一来源）。
     *
     * @param {boolean} visible_only - 缩放中的补扫语义（见 _dr_motion_scan）
     * @returns {boolean} 本次是否真的执行了扫描
     */
    _dr_scan_slot(visible_only) {
        if (this._dr_scan_redundant()) {
            this._dr_note_scroll_motion(performance.now());
            this._dr_arm_doc_cleanup();
            return false;
        }
        this._check_page_visibility({ visible_only });
        this._dr_scan_state = this._dr_scan_state_now();
        return true;
    },

    /**
     * 复现扫描开头的滚动簿记（方向 / 速度 / 最近滚动时刻），不遍历页面。
     *
     * 跳过槽位时也要推进：否则 140ms 后 `moving` 会从真变假，预渲染窗口
     * 在用户仍在滑动时突然收窄，与「扫描照常跑」的行为分叉。
     */
    _dr_note_scroll_motion(now) {
        if (this._dr_last_vis_y !== undefined) {
            const dy = this.dr_canvas_y - this._dr_last_vis_y;
            if (dy !== 0) {
                this._dr_scroll_dir = dy < 0 ? 1 : -1;
                this._dr_scroll_vel = Math.abs(dy);
                this._dr_last_scroll_t = now;
            }
        }
        this._dr_last_vis_y = this.dr_canvas_y;
    },

    /**
     * 当前「离散扫描状态」：把 _check_page_visibility 的可见集/最近页/遍历范围
     * 压缩成几个整数。两次状态相同 ⇒ 扫描的全部几何结论相同。
     *
     * 只读缓存（_page_positions / _cached_container_rect），不读 DOM。
     * 返回 null 表示不可判定（必须照常扫描）：
     *  - 缓存缺失/脏（页位置或容器矩形尚未建立）；
     *  - 非虚拟化：扫描会按 page_element 是否存在跳过页，二分无法等价复现；
     *  - 遍历范围内没有可见页（扫描会走 active 兜底，那不是几何结论）。
     */
    _dr_scan_state_now() {
        const pos = this._page_positions;
        const tops = pos?.tops;
        const heights = pos?.heights;
        const cr = this._cached_container_rect;
        const pages = this.page_manager?.pages_list;
        if (!tops || !heights || !cr || !pages) return null;
        // 脏坐标只在「运动中」放行：_refresh_stale_page_positions 在运动/缩放期
        // 本来就只延期不重算（与这里读的是同一份数组），两次扫描的结论因此一致；
        // 一旦真正重算，_page_positions 会整体换新对象，下面的引用比较随即作废。
        if (pos.stale &&
            !(this._dr_motion_active?.() === true || this._dr_is_zooming === true)) return null;
        if (tops.length !== pages.length || tops.length < 2) return null;
        if (!this._dom_virtualize()) return null;
        const s = this.dr_scale;
        if (!(s > 0) || !Number.isFinite(s)) return null;
        const container_top = cr.top;
        const container_bottom = cr.bottom;
        const wrapper_top = cr.wrapperTop;
        if (!Number.isFinite(wrapper_top) || !(container_bottom > container_top)) return null;

        const vh = container_bottom - container_top;
        const ct = (container_top - wrapper_top) / s;
        const cb = (container_bottom - wrapper_top) / s;
        const center = ((container_top + container_bottom) / 2 - wrapper_top) / s;
        const now = performance.now();
        const moving = (now - (this._dr_last_scroll_t || 0) < 140) && (this._dr_scroll_vel || 0) > 1.5;
        const idle_span = this._prerender_distance || 10;
        const ahead = moving ? Math.max(idle_span, 12) : idle_span;
        const behind = moving ? Math.max(4, Math.floor(idle_span / 2)) : idle_span;
        const pr_top = (container_top - behind * vh - wrapper_top) / s;
        const pr_bottom = (container_bottom + ahead * vh - wrapper_top) / s;
        const zooming = this._dr_is_zooming === true;

        const start = _first_page_bottom_ge(tops, heights, Math.max(0, pr_top));
        const end = zooming
            ? _first_page_top_gt(tops, cb)
            : _first_page_top_gt(tops, pr_bottom);
        if (!(end > start)) return null;

        const first = Math.max(start, _first_page_bottom_gt(tops, heights, ct));
        const last = Math.min(end - 1, _last_page_top_lt(tops, cb));
        if (!(first <= last)) return null;
        if (!(heights[first] > 0) || !(heights[last] > 0)) return null;

        let nearest = _last_page_mid_le(tops, heights, center);
        if (nearest < start) nearest = start;
        if (nearest >= end) nearest = end - 1;
        if (nearest + 1 < end) {
            const d0 = Math.abs(tops[nearest] + heights[nearest] / 2 - center);
            const d1 = Math.abs(tops[nearest + 1] + heights[nearest + 1] / 2 - center);
            if (d1 < d0) nearest += 1;
        }
        if (!(heights[nearest] > 0)) return null;

        return {
            positions: pos,
            scale: s,
            container_top,
            container_bottom,
            zooming,
            flip: this._dr_flip_anim_timer !== null,
            prerender: this._prerender_enabled === true,
            start, end, first, last, nearest,
        };
    },

    /** 本次 33ms 槽位是否可以整段跳过扫描（状态与上次真实扫描完全一致）。 */
    _dr_scan_redundant() {
        const prev = this._dr_scan_state;
        if (!prev) return false;
        const cur = this._dr_scan_state_now();
        if (!cur) return false;
        return prev.positions === cur.positions &&
            prev.scale === cur.scale &&
            prev.container_top === cur.container_top &&
            prev.container_bottom === cur.container_bottom &&
            prev.zooming === cur.zooming &&
            prev.flip === cur.flip &&
            prev.prerender === cur.prerender &&
            prev.start === cur.start &&
            prev.end === cur.end &&
            prev.first === cur.first &&
            prev.last === cur.last &&
            prev.nearest === cur.nearest;
    },

    /**
     * 连续运动期判定：批注画布懒加载的唯一判据。
     *
     * 三个来源必须同时覆盖：
     *  - _dr_renders_paused()：拖拽/滚轮/捏合每帧续期的 120ms 静默窗口 + 缩放中；
     *  - _dr_momentum_active：惯性滑行（每帧只写 transform，可见性扫描间隔 ~33ms，
     *    静默窗口可能恰好过期，单看它会漏判）；
     *  - _dr_flip_anim_timer：翻页动画（360ms CSS 插值，期间没有手势帧续期窗口）。
     *
     * 不要用「最近一次输入时刻」：程序化翻页/跳页是冲量（impulse=true，见
     * _dr_sync_transform），不续期这些窗口，会被误判成仍在滑动。
     */
    _dr_annotation_motion_active() {
        return this._dr_renders_paused() ||
            this._dr_momentum_active === true ||
            this._dr_flip_anim_timer !== null;
    },

    /**
     * 批注画布懒加载闸门：连续运动期只允许**有笔迹**的页建批注画布。
     *
     * 空笔迹页没有可画的内容，运动期建整网格 canvas + backing store 纯属浪费；
     * 运动结束的收尾扫描（_dr_settle_annotation_layers）会立刻把它们解析掉。
     * 两道豁免：
     *  - 有笔迹：行为与懒加载前完全一致（运动期也照常加载/绘制）；
     *  - _tiles_force：用户正在该页落笔（_ensure_page_tiles），起笔必须立刻有画布。
     */
    _dr_annotation_canvas_allowed(page_data) {
        if (!page_data) return false;
        if (page_data._tiles_force) return true;
        if ((page_data.stroke_history?.length || 0) > 0) return true;
        return !this._dr_annotation_motion_active();
    },

    /** rAF 节流版 sync_transform：合并多帧调用，每帧最多一次 DOM 写入 */
    _dr_sync_transform_schedule(x, y, scale) {
        // 同一显示帧内的多次调用只会消费最后一个值：复用同一个对象，
        // 不要每个 pointermove 都分配一个新对象再丢掉（120–240Hz 下的纯 GC 压力）。
        const pt = this._dr_pending_transform || (this._dr_pending_transform = { x: 0, y: 0, scale: 1 });
        pt.x = x; pt.y = y; pt.scale = scale;
        if (this._dr_transform_raf_id === null) {
            this._dr_transform_raf_id = requestAnimationFrame(() => {
                this._dr_transform_raf_id = null;
                if (pt && this._zoom_wrapper) {
                    // 仅缩放标记交互（理由同 _dr_sync_transform）
                    if (this._dr_last_transform.scale !== pt.scale) {
                        window.ResolutionController?.mark_interaction();
                    } else {
                        // 纯平移帧同样冻结瓦片 DPR 重建（理由同 _dr_sync_transform）
                        window.ResolutionController?.mark_interaction();
                        // 纯平移帧（触摸拖拽）：续期渲染暂停窗口
                        this._dr_mark_render_gesture();
                    }
                    this._zoom_wrapper.style.transform = 'translate3d(' + pt.x + 'px, ' + pt.y + 'px, 0) scale(' + pt.scale + ')';
                    this._dr_last_transform.x = pt.x;
                    this._dr_last_transform.y = pt.y;
                    this._dr_last_transform.scale = pt.scale;
                    this._dr_transform_changed = true;
                    // 平移中同步刷新可见性：新进入视口的页立即触发 _on_page_visible
                    // 建瓦片（_on_page_visible 对已初始化页有 is_tiles_initialized 守卫，
                    // 仅新可见页有开销）。缩放进行中只做 visible_only 补扫，
                    // 瓦片 DPR 仍留给缩放结束的批量刷新（见 _dr_motion_scan）。
                    const scanned = this._dr_motion_scan();
                    if (scanned && !this._dr_is_zooming) {
                        // 平移中新进入视野的瓦片按可见块立即补齐 DPR
                        //（缩放结束路径由 _dr_set_zooming 的批量刷新负责）
                        for (const i of this._pages_with_tiles) {
                            const pd = this.page_manager.pages_list[i];
                            if (pd && pd.is_visible && pd.tile_renderer) {
                                pd.tile_renderer.update_visible_tile_dpr(this.dr_scale, false, true);
                            }
                        }
                    }
                }
            });
        }
    },

    /**
     * 是否处于连续运动（拖拽 / 惯性 / 缩放的手势帧）。
     *
     * `_dr_mount_block_until` 是「连续移动」的唯一权威信号（由
     * `_dr_mark_render_gesture` 每帧续期），再加上惯性的显式状态。
     * 程序化翻页（impulse）不经过手势标记，不会被误判成滑动。
     */
    _dr_motion_active() {
        return this._dr_momentum_active === true
            || (typeof performance !== 'undefined'
                && performance.now() < (this._dr_mount_block_until || 0));
    },

    /**
     * 可见页瓦片 DPR 刷新。P0-3 自 _dr_apply_scale 外提：keydown/导航路径把它延后到
     * 收尾 rAF（_schedule_dpr_update 内每可见页 gBCR 是 keydown 长帧的主要成分之一），
     * 同步段与延后段共用同一实现。
     *
     * 仅遍历已初始化 tile 的页面（跳过无 tile 页面，200+ 页文档性能提升显著）。
     * 缩放未变时只刷新**可见页**：完全离屏页的可见瓦片集为空（
     * _get_page_visible_rect 对空交集返回整页兜底，见那里的几何异常说明），
     * 对它们重算 DPR 只会把整页瓦片升到目标档再等 idle 回收——纯显存与
     * 重建开销。可见页进入视野时本就会走这里（is_visible 为真），
     * 缩放真的变化时才扫描邻近页，让它们在滚入前就绪。
     */
    _dr_refresh_tile_dpr() {
        // 窗口尺寸变化中不更新瓦片 DPR：每一帧的 scale 都是中间值，重建的瓦片
        // 下一帧就作废。重量级 resize 稳定后会以最终 scale 统一刷新。
        if (!this._dr_resize_in_progress?.()) {
            const s = this.dr_scale;
            const scale_changed = s !== this._dr_tile_dpr_scale;
            this._dr_tile_dpr_scale = s;
            for (const i of this._pages_with_tiles) {
                const pd = this.page_manager.pages_list[i];
                if (!pd) continue;
                if (!pd.is_visible &&
                    !(scale_changed && this._is_page_near_active(i, this._tile_keep_distance))) continue;
                pd.tile_renderer?.update_visible_tile_dpr(s, false, true);
            }
        }
    },

    /** 应用当前缩放比到 wrapper transform + TileRenderer LOD
     *  @param {boolean} impulse - 冲量位移，透传给 _dr_sync_transform（见其注释）。
     *   拖拽/惯性/滚轮/捏合等真实手势路径保持默认 false。 */
    _dr_apply_scale(impulse = false, opts = null) {
        const tr = this._nav_trace_start?.();
        const s = this.dr_scale;
        this.dr_cached_inv_scale = 1 / s;

        // 使 overlay 缓存失效
        if (this.batch_draw) {
            if (this.batch_draw?.overlay) this.batch_draw.overlay.invalidate_transform();
        }

        this._dr_update_move_bound();
        this._nav_trace_mark?.(tr, 'bound');
        this._dr_update_canvas_position();
        this._dr_sync_transform(impulse);
        this._nav_trace_mark?.(tr, 'transform');

        // 缩放进行中跳过 tile DPR 更新和覆盖层尺寸，由缩放结束后批量刷新；
        // 但可见性补扫不能停：进入视口的页必须在手势期内拿到占位写入者。
        if (this._dr_is_zooming) {
            this._dr_motion_scan();
            this._nav_trace_end?.(tr, 'scale:apply', { zooming: true });
            return;
        }

        // P0-3：keydown/导航路径——同步段到 transform 写入为止。瓦片 DPR 循环与可见性
        // 扫描延后到收尾 rAF（_dr_schedule_settle_scan 的 payload 驱动 _dr_run_settle）。
        // 翻页动画依赖「整段无 await、同一同步块写完 transform」（_dr_flip_animate_start
        // 注释），这段不能再拆。
        if (opts?.defer_post_transform === true) {
            // 交互后顺带复核纹理压力（内部 500ms 节流，开销可忽略）——与扫描无关，留在同步段。
            this._check_texture_pressure?.();
            this._nav_trace_end?.(tr, 'scale:apply', { scale: +s.toFixed(4), deferred: true });
            return;
        }

        // 瓦片 DPR 刷新（P0-3：块体移至 _dr_refresh_tile_dpr，同步段与收尾延后段共用）。
        this._dr_refresh_tile_dpr();
        this._nav_trace_mark?.(tr, 'tiles');

        // 更新 active 页面的 overlay 尺寸（getBoundingClientRect 已包含 transform 缩放）。
        // 只在几何真的变了时失效 overlay 变换缓存：滚轮平移每帧都会调到这里，而
        // 锚点/自身矩形只随「活动页、缩放、画布位移」变化；无条件失效会让同一帧的
        // flush 连做两次强制 getBoundingClientRect。冲量路径（翻页/resize/收尾）
        // 一律照旧，它们可能改变上面三项都没覆盖的布局。
        if (this.active_page_index >= 0 &&
            (impulse ||
                this._dr_overlay_page !== this.active_page_index ||
                this._dr_overlay_scale !== s ||
                this._dr_overlay_x !== this.dr_canvas_x ||
                this._dr_overlay_y !== this.dr_canvas_y)) {
            this._dr_overlay_page = this.active_page_index;
            this._dr_overlay_scale = s;
            this._dr_overlay_x = this.dr_canvas_x;
            this._dr_overlay_y = this.dr_canvas_y;
            this._update_overlay_size(this.active_page_index);
        }
        this._nav_trace_mark?.(tr, 'overlay');

        // 缩放/平移后检查页面可见性（已优化为纯数学计算，不触发每页布局）。
        // 连续手势中按 33ms 限频（与 _dr_motion_scan 同一口径、同一时间戳）：
        // 滚轮平移每帧都会落到这里，每帧全量扫描纯属重复。冲量路径与手势外的
        // 收尾仍走全量扫描（离散落点必须一次扫准）。
        if (!impulse && this._dr_motion_active()) {
            const vt = performance.now();
            if (vt - (this._dr_drag_vis_t || 0) >= 33) {
                this._dr_drag_vis_t = vt;
                this._check_page_visibility();
            }
        } else {
            this._check_page_visibility();
        }
        this._nav_trace_mark?.(tr, 'scan');
        // 交互后顺带复核纹理压力（内部 500ms 节流，开销可忽略）。
        this._check_texture_pressure?.();
        this._nav_trace_end?.(tr, 'scale:apply', { scale: +s.toFixed(4) });
    },

    /** 标记缩放进行中，延迟 150ms（自最后一次事件起算）后触发批量重绘 */
    _dr_set_zooming() {
        // 手势期渲染暂停：续期静默期限 + 限流渲染线程 + 武装恢复定时器
        this._dr_mark_render_gesture();
        if (!this._dr_is_zooming) {
            this._dr_is_zooming = true;
            if (this.batch_draw) {
                this.batch_draw.overlay.hide();
            }
        }
        // 只把截止时间后移，不 clear+重建定时器：每个 pinch 帧销毁重建一个
        // 定时器没有任何收益（截止时间本来就要被推后），却持续分配 Timer、
        // 维护宿主定时器堆。定时器只在没有在途时创建一次，到期时若截止时间
        // 又被推后，就按剩余时间续排。
        this._dr_zoom_deadline = performance.now() + 150;
        if (this._zoom_complete_timer !== null) return;
        // 记下这一轮收尾所属的视图代号：_dr_abort_gesture 会自增它（切标签 /
        // 关文档 / 旋转），迟到的定时器回调据此判定自己已不属于当前视图。
        this._dr_finish_armed_gen = this._dr_view_generation || 0;
        const finish = () => {
            const remain = this._dr_zoom_deadline - performance.now();
            if (remain > 0) {
                this._zoom_complete_timer = setTimeout(finish, remain);
                return;
            }
            this._zoom_complete_timer = null;
            this._dr_finish_zooming();
        };
        this._zoom_complete_timer = setTimeout(finish, 150);
    },

    /**
     * 缩放收尾：恢复 overlay（按最终比例重算 DPR）、批量重扫/升清、回贴挂起提交。
     *
     * 由两条路径共用：
     *   - `_dr_set_zooming` 的 150ms 延迟收尾（滚轮缩放：停手后可能还有下一格）；
     *   - `_dr_finish_zooming_now`（捏合抬手：手势已真正结束）。
     * 两条路径的收尾内容必须完全一致，否则「延迟收尾」与「立即收尾」会静默漂移。
     */
    _dr_finish_zooming() {
        this._dr_is_zooming = false;
        // 这轮收尾可能属于一个已经不存在的视图：_dr_abort_gesture（切标签 /
        // 关文档 / 旋转）自增代号，150ms 后才到的回调若继续执行，会拿旧页索引
        // 在新文档上同步 overlay DPR、回贴提交、补扫可见性并遍历 _pages_with_tiles。
        // is_open 兜住关文档，代号兜住「已切到另一个标签且 is_open 又为真」。
        const armed = this._dr_finish_armed_gen;
        this._dr_finish_armed_gen = null;
        if (!this.is_open || (armed != null && armed !== (this._dr_view_generation || 0))) return;
        // 记录收尾时刻：离场画布在缩放风暴里延迟释放（见 _on_page_hidden）。
        this._dr_last_zoom_finish_at = performance.now();
        // 反复缩放后的重锚：比例先夹回合法区间（NaN/越界会让后续几何全错），
        // 活动页的页盒与批注坐标基准再按当前基准宽幂等对齐。
        // 有漂移时 _scale_page_annotations 会用正确比例把笔迹缩回去；
        // 无漂移时 _resize_page_layout 直接返回，零开销。
        if (!Number.isFinite(this.dr_scale) || this.dr_scale <= 0) this.dr_scale = 1;
        this.dr_scale = Math.max(this.dr_min_scale || 0.5,
            Math.min(this.dr_max_scale || 3, this.dr_scale));
        this.dr_cached_inv_scale = 1 / this.dr_scale;
        {
            const act = this.active_page_index;
            const pd = act >= 0 ? this.page_manager?.pages_list?.[act] : null;
            if (pd?.page_element) {
                this._resize_page_layout(act, this._get_page_base_width(), false, true);
            }
        }
        // 手势已结束：静默窗口一并清掉。延迟收尾到期时它本就已过期，
        // 立即收尾（捏合抬手）时它可能还剩 ~120ms，留着会挡住下面的真实升清。
        this._render_pause_until = 0;
        if (this.batch_draw) {
            // 缩放结束后按统一控制器重算 overlay DPR 再恢复显示
            this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);
            this.batch_draw.overlay.show();
        }
        // 缩放结束后批量重绘可见页 + 更新 tile DPR
        this._check_page_visibility();
        // 先回贴手势期挂起的渲染结果（此时静默窗口已过，同步回贴；
        // 否则 _dr_commit_pending 守卫会挡住下方批量刷新）
        this._dr_flush_deferred_commits();
        this._render_host?.set_throttled?.(false);
        // 尺寸变化中：瓦片与补扫都交给稳定后的重量级通道，别按中间 scale 重建。
        if (!this._dr_resize_in_progress?.()) {
            for (const i of this._pages_with_tiles) {
                const pd = this.page_manager.pages_list[i];
                if (pd && (pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) {
                    pd.tile_renderer?.update_visible_tile_dpr(this.dr_scale, false, true);
                }
            }
        }
        // PDF 背景：按新缩放刷新可见页分辨率（非强制；守卫过滤参数未变化的页）。
        // 派发顺序 = 活动页最先：worker 队列是 unshift 插队（后调用先派发），
        // 因此按「距活动页由远到近」发起，让活动页最后入队、最先渲染——
        // 频繁缩放后用户视线所在页立即升清，边缘页随后跟上
        {
            const pages = this.page_manager.pages_list;
            const lo = Math.max(0, this.active_page_index - this._image_keep_distance);
            const hi = Math.min(pages.length - 1, this.active_page_index + this._image_keep_distance);
            const cands = [];
            for (let i = lo; i <= hi; i++) {
                const pd = pages[i];
                if (pd?.is_visible && pd.render_mode === 'pdfjs') cands.push(i);
            }
            cands.sort((a, b) =>
                Math.abs(b - this.active_page_index) - Math.abs(a - this.active_page_index));
            for (const i of cands) {
                this._render_pdf_page_direct(i);
            }
        }
        // 收尾完整性补扫：一旦某一页在批量刷新里漏掉（或写入者丢失），
        // 它会停在白屏直到下一次缩放改 vis_key。这里给一次有界的自愈机会。
        // 尺寸变化中不扫：几何是瞬态，扫出来的"空白"会在下一帧被推翻；
        // 重量级 resize 收尾时会重新武装。
        if (!this._dr_resize_in_progress?.()) this._dr_arm_blank_sweep?.();

        // 手势已结束：will-change 也该释放（否则这个合成层提示会一直留到下一次手势）。
        // 翻页动画（360ms CSS 插值）进行中例外：此刻摘掉合成层会让动画直接跳到
        // 终点。动画自己的结束回调会先清 timer 再释放（见 _dr_flip_animate_start）。
        if (this._dr_flip_anim_timer === null) this._dr_schedule_disable_smooth_transform();
    },

    /**
     * 立即完成缩放收尾，不等 150ms。
     *
     * 捏合抬手是「手势真的结束」，与滚轮缩放的「停手后可能还有下一格」不同。
     * 批注/擦除模式在捏合结束后**没有**任何拖拽/惯性分支会再次落盘几何：旧实现
     * 只调 `_dr_cancel_zoom_debounce()` 取消 150ms 收尾，等于把唯一一次批量刷新
     * 与补扫也取消了，只能等 120ms 的 `_dr_on_render_resume` 兜底（真机上常被
     * 手势帧挤后），overlay DPR 则永远停在旧密度。移动模式仍有拖拽/惯性续接，
     * 保持原来的取消语义。
     * @returns {boolean} 是否真的结束了一轮缩放
     */
    _dr_finish_zooming_now() {
        if (this._zoom_complete_timer !== null) {
            clearTimeout(this._zoom_complete_timer);
            this._zoom_complete_timer = null;
        }
        if (!this._dr_is_zooming) return false;
        // 恢复定时器（_dr_mark_render_gesture 武装）做的事下面全做了一遍：
        // 回贴挂起提交、排空批注队列、补扫可见性、武装升清。它 120–170ms 后再跑
        // 只会重复一轮；且 _dr_finish_zooming 会把暂停窗口清零，那次回调连限流
        // 都不会碰。字段与 render.js 共用同一对象，直接在这里取消。
        if (this._render_resume_timer !== null) {
            clearTimeout(this._render_resume_timer);
            this._render_resume_timer = null;
        }
        // 同步收尾不存在「迟到」：armed 代号属于上一轮也无妨，这次就是当前视图的收尾。
        this._dr_finish_armed_gen = null;
        // 最后一帧的 transform rAF 可能还没落地（它正是被 33ms 限频挡掉的那一帧），
        // 容器矩形缓存会停在上一次扫描的位移上。落点补扫必须强制重测，
        // 与翻页动画结束 / overscroll 回弹补扫同一口径。
        this._dr_transform_changed = true;
        this._dr_finish_zooming();
        return true;
    },

    /** 撤销、翻页等操作应强制立即重绘，取消缩放延迟 */
    _dr_cancel_zoom_debounce() {
        if (this._zoom_complete_timer !== null) {
            clearTimeout(this._zoom_complete_timer);
            this._zoom_complete_timer = null;
        }
        // 因缩放而隐藏的 overlay 需在此恢复，否则触控捏合（取消 150ms 定时器）
        // 后 overlay 会永久保持 hidden，导致之后书写无实时预览
        if (this._dr_is_zooming) {
            this._dr_is_zooming = false;
            if (this.batch_draw) {
                // 与 _dr_finish_zooming 同一口径：只 show 不重算 DPR 会让覆盖层
                // 停在旧密度（取消路径同样刚经历过缩放，如 Ctrl+0 / 翻页强制重绘）。
                this.batch_draw.overlay.sync_dpr_now(this.dr_scale || 1);
                this.batch_draw.overlay.show();
            }
            // 捏合被取消（翻页/撤销等强制路径）：挂起的渲染结果与暂停窗口
            // 一并收尾，否则 _dr_commit_pending 守卫会让页面滞留在旧画面
            this._render_pause_until = 0;
            this._render_host?.set_throttled?.(false);
            this._dr_flush_deferred_commits();
        }
    },

    _dr_enable_smooth_transform() {
        // 只后移截止时间，不 clear+重建在途定时器：截止时间本来就要被推后，
        // 定时器到期会按剩余时间自我续排（见 _dr_schedule_disable_smooth_transform
        // 的 finish）。每个滚轮事件销毁重建一个 Timer 没有任何收益。
        this._smooth_transform_deadline = performance.now() + 150;
        if (this._zoom_wrapper) {
            this._zoom_wrapper.classList.add('smooth-transform');
        }
    },

    /**
     * 开启工具栏翻页的滑动动画。
     *
     * 必须在 _scroll_to_page **之前**调用：翻页路径整段无 await（transform
     * 在同一同步块内写完），类与 duration 就位后这次写入才会被 CSS 过渡接手。
     * 位移本身由合成器插值，主线程照样去渲染目标页。
     *
     * ⚠️ 落点必须补扫可见性：动画期间没有任何 rAF 写入合成器，坐标是 CSS
     * 插值出来的，t≈0 时那次扫描按旧位置判定可见页 —— 和 overscroll 回弹
     * 同一个坑（动画结束时新可见的页仍是 hidden 记录、随后被虚拟化卸载，
     * 表现为「翻页后文档少一截」）。_dr_transform_changed 也要强制置脏，
     * 否则复用的是 t≈0 的过期容器矩形。
     */
    _dr_flip_animate_start() {
        const w = this._zoom_wrapper;
        if (!w) return;
        // 连点翻页：不做 CSS 插值，直接落位。
        //  · 30Hz 的目标移动下 360ms 插值永远追不上，每次重启都从当前插值位置继续，
        //    视觉上只是拖尾；
        //  · transition 存在时每帧写入的 transform 都被拖延，而可见性扫描按落点
        //    逻辑位置判定，屏幕上还在滑动的页已经被判离场；
        //  · 每次重启都把这段动画里的离场页并进 _dr_prev_visible（并集只增不减），
        //    停手后一次性收敛几十页 = 一次大卡顿。
        // 收尾扫描仍保留（timer 照建）：停手后由它重新扫描并调度预渲染。
        const rapid = this._dr_flipping_rapidly();
        // 连点翻页：动画中途改目标，CSS 过渡会从当前插值位置继续，视觉连续
        this._dr_flip_animate_cancel();
        if (!rapid) {
            this._dr_enable_smooth_transform();
            w.style.transitionDuration = this._dr_flip_anim_ms + 'ms';
            // 动画比 150ms 的 will-change 释放窗口长：把截止时间推到动画结束之后。
            // 否则（_dr_enable_smooth_transform 不再清定时器后）在途的旧定时器会在
            // 动画中途摘掉 smooth-transform，transition-property 一消失，动画直接
            // 跳到终点。
            this._smooth_transform_deadline = performance.now() + this._dr_flip_anim_ms + 150;
        }
        this._dr_flip_anim_timer = setTimeout(() => {
            this._dr_flip_anim_timer = null;
            w.style.transitionDuration = '';
            this._dr_schedule_disable_smooth_transform();
            this._dr_transform_changed = true;
            this._check_page_visibility();
        }, this._dr_flip_anim_ms);
    },

    /**
     * 取消翻页动画：清掉 duration（否则后续逐帧写出的 transform 会被过渡
     * 拖延一整个动画时长）与落点定时器。
     *
     * 用户中途介入（拖拽 / 滚轮 / 捏合 / 惯性）必须走这里，否则手势会被
     * 一个已失效的动画时长拖成橡皮糖。
     */
    _dr_flip_animate_cancel() {
        if (this._dr_flip_anim_timer !== null) {
            clearTimeout(this._dr_flip_anim_timer);
            this._dr_flip_anim_timer = null;
        }
        // 分级渲染窗口随动画一起作废：用户手势接管或视图切换后，窗口的
        // 200ms / 1000ms 计时不再有意义（手势有自己的一套暂停-恢复）。
        this._dr_flip_window_reset?.();
        // 只在真的有值时才写：手势帧每帧都会调到这里，而 style 写入本身
        // 就会让合成器重读样式；值已经是空串时这次写入纯属噪声。
        if (this._zoom_wrapper && this._zoom_wrapper.style.transitionDuration) {
            this._zoom_wrapper.style.transitionDuration = '';
        }
    },

    /** 延迟移除 will-change: transform（交互结束后 150ms 释放 GPU 资源） */
    _dr_schedule_disable_smooth_transform() {
        // 与 _dr_set_zooming 同一口径：只后移截止时间，定时器只建一次。
        // 滚轮 rAF 每帧都会调到这里，旧实现每帧 clear+set 一个定时器。
        this._smooth_transform_deadline = performance.now() + 150;
        if (this._smooth_transform_timeout_id !== null) return;
        const finish = () => {
            const remain = this._smooth_transform_deadline - performance.now();
            if (remain > 0) {
                this._smooth_transform_timeout_id = setTimeout(finish, remain);
                return;
            }
            this._smooth_transform_timeout_id = null;
            if (this._zoom_wrapper) {
                this._zoom_wrapper.classList.remove('smooth-transform');
            }
        };
        this._smooth_transform_timeout_id = setTimeout(finish, 150);
    },

    // ====== 惯性系统 ======

    /**
     * 作废一切未兑现的手势/运动状态：惯性 rAF、延后的惯性 idle 收尾、
     * 翻页动画定时器、滚轮/transform 的排队 rAF，以及逐指归属与模式标志。
     *
     * 这些状态是**阅读器级共享**的，不属于任何一个保活视图或文档。
     * 三个调用点都是「当前视图不再接收输入」的文档级操作：
     *   - close()：关闭文档；
     *   - _sever_active_refs()：视图常驻切标签（不经过 close）；
     *   - set_page_rotation()：旋转会重建全部页与瓦片。
     * 不作废的后果是具体的：惯性 rAF 和 doFinal 的 idle 回调没有 is_open 门控，
     * 会在新标签的 wrapper 上继续写 transform（新标签自己滑走），或在恢复后
     * 重新钳制位置；翻页动画的 duration 会把新手势拖成橡皮糖。
     *
     * 刻意**不**取消在途 pinch：PinchZoomSourceV2 的手指集合仍是真的，
     * 强行 cancelPinch 会在切换中途同步回调 onPinchCompleted（续拖拽/惯性/
     * 补扫），副作用比收益大。这里只复位消费者侧标志，pinch 在手指集合变化时
     * 自会重新起手（_startPinch 从当时的位置重算锚点）。
     */
    _dr_abort_gesture() {
        this.dr_is_scaling = false;
        this.dr_is_dragging = false;
        this._dragFingerId = null;
        this._strokeFingerId = null;
        this._ignoredFingerIds.clear();
        this._dr_multi_touch_active = false;
        this._pinchProcessedFirstDelta = false;
        this._dr_is_overscrolling = false;
        this.is_drawing = false;
        this._dr_gesture_vx = 0;
        this._dr_gesture_vy = 0;
        this._dr_scroll_crossed_page = false;

        // overscroll 回弹的 250ms 落点定时器（input.js 的 onPinchCompleted 武装）。
        // 它没有视图门控时会在切标签后对新 wrapper 摘 smooth-transform、并在关闭后
        // 解引用已置 null 的 _zoom_wrapper。视图不再接收输入，就地作废。
        if (this._dr_overscroll_timer != null) {
            clearTimeout(this._dr_overscroll_timer);
            this._dr_overscroll_timer = null;
        }

        // 可见差集的上帧快照属于刚被作废的视图：切标签后 page_manager 整个换掉，
        // 旧页索引参与 hidden 差集只会在新文档上误回收。close 本来也会置 null，
        // 但切标签/旋转不经过 close。下次扫描从空集重建。
        this._dr_prev_visible = null;

        // P0-1/P0-3：在途的收尾扫描预约与翻页目标同属「未兑现的运动」：切标签后
        // 旧预约不得落到新视图，旧翻页目标不得让新视图的同索引页被误豁免运动期降密度。
        // （_dr_flip_target 平时只在 _scroll_to_page 的 settle 窗口内有值，但 P0-3 把
        //  清除延后到了 settle rAF——视图切换可能落在窗口中间。）
        if (this._dr_settle_scan_raf != null) {
            cancelAnimationFrame(this._dr_settle_scan_raf);
            this._dr_settle_scan_raf = null;
        }
        this._dr_settle_scan_pending = false;
        this._dr_settle_payload = null;
        this._dr_flip_target = -1;

        this._dr_cancel_momentum();
        // 与 _dr_cancel_momentum 的区别：那里必须保留 _dr_wheel_vx/vy（其定时器
        // 回调正是靠它们起步），这里定时器已被取消，残值只会污染新文档的第一轮
        // 滚轮惯性估速，直接清掉。
        this._dr_wheel_vx = 0;
        this._dr_wheel_vy = 0;
        if (this._dr_momentum_final_id !== null) {
            if (window.cancelIdleCallback) window.cancelIdleCallback(this._dr_momentum_final_id);
            this._dr_momentum_final_id = null;
        }
        this._dr_flip_animate_cancel();
        // 缩放收尾与合成层释放同样是「未兑现的运动」：close() 另有清理，但切标签
        // （_sever_active_refs）与旋转只走本方法。150ms 后 _dr_finish_zooming 会对
        // **新**视图重跑 overlay DPR / 回贴 / 补扫 / 升清循环，而那是旧视图的缩放
        // 轮次；will-change 的释放同理，留着还会在下一份文档上手势期间摘掉合成层。
        if (this._zoom_complete_timer !== null) {
            clearTimeout(this._zoom_complete_timer);
            this._zoom_complete_timer = null;
        }
        if (this._smooth_transform_timeout_id !== null) {
            clearTimeout(this._smooth_transform_timeout_id);
            this._smooth_transform_timeout_id = null;
        }
        // 视图代号自增：即便某个回调已经入队（定时器刚被取出、或测试手动调用），
        // _dr_finish_zooming 的代号守卫也会让它作废。_dr_finish_armed_gen 刻意
        // 不在这里清空 —— 它正是那个守卫要比对的「旧代号」。
        this._dr_view_generation = (this._dr_view_generation || 0) + 1;
        // 运动期降密度的 hold 与升清补扫定时器同样是「未兑现的运动」：hold 是
        // 阅读器级共享状态，切标签后新视图会继承旧视图的 0.75x 上限（最多
        // 150ms 的一串低密度渲染）；定时器回调没有代号门控时还会在到期后对
        // 新视图补扫一遍旧轮次。gesture 标志一并复位：它记录「hold 由真实
        // 运动续期」，留着会让新视图的纯暂停窗口也被当成可信 hold。
        this._dr_motion_dpr_until = 0;
        this._dr_motion_dpr_gesture = false;
        if (this._dr_motion_upgrade_timer != null) {
            clearTimeout(this._dr_motion_upgrade_timer);
            this._dr_motion_upgrade_timer = null;
        }
        if (this._dr_transform_raf_id !== null) {
            cancelAnimationFrame(this._dr_transform_raf_id);
            this._dr_transform_raf_id = null;
        }
        this._dr_pending_transform = null;
        if (this._wheel_raf_id !== null) {
            cancelAnimationFrame(this._wheel_raf_id);
            this._wheel_raf_id = null;
        }
    },

    /**
     * 作废「滚轮缩放停手后起步」的待定惯性（连速度一起清）。
     *
     * 与 _dr_cancel_momentum 分开：那里只清定时器、保留已估好的速度，
     * 因为定时器回调正是靠 `_dr_gesture_vx/vy` 起步的。
     */
    _dr_cancel_wheel_momentum() {
        if (this._dr_wheel_momentum_timer != null) {
            clearTimeout(this._dr_wheel_momentum_timer);
            this._dr_wheel_momentum_timer = null;
        }
        this._dr_wheel_zoom_active = false;
        this._dr_wheel_last_ts = null;
        this._dr_wheel_pan_dx = 0;
        this._dr_wheel_pan_dy = 0;
        this._dr_wheel_vx = 0;
        this._dr_wheel_vy = 0;
    },

    _dr_cancel_momentum() {
        this._dr_momentum_active = false;
        // 滚轮缩放的「停手后起步」定时器也属于未兑现的运动：起笔、新手势、
        // 关闭文档都会走到这里，必须一并作废，否则它会在手势中途启动惯性。
        if (this._dr_wheel_momentum_timer != null) {
            clearTimeout(this._dr_wheel_momentum_timer);
            this._dr_wheel_momentum_timer = null;
        }
        // 只重置「本轮滚轮 burst」的状态，**不动速度**：定时器回调刚把
        // _dr_gesture_vx/vy 交给惯性，清掉它就甩不起来了。
        this._dr_wheel_zoom_active = false;
        this._dr_wheel_last_ts = null;
        this._dr_wheel_pan_dx = 0;
        this._dr_wheel_pan_dy = 0;
        if (this._dr_momentum_raf !== null) {
            cancelAnimationFrame(this._dr_momentum_raf);
            this._dr_momentum_raf = null;
        }
    },

    /**
     * 起笔前把所有「延后到未来」的视图运动一次性收敛到终态。
     *
     * 惯性收尾刻意延后到 requestIdleCallback（最迟 500ms），避免末帧做重活；
     * 但用户在这之前落笔，_dr_apply_scale() 就会在笔画进行中重新钳制位置、
     * 写 transform、清覆盖层并刷新瓦片 —— 笔迹坐标按起笔时的 rect 折算，
     * 画布一动就整体错位，那次重活又正好压在书写帧上（表现为顿挫）。
     * 同理 transform 的 rAF 排队若晚于起笔落地，会把画布写回旧位置。
     * 这里无条件取消两类延后回调并把当前状态立即写入 DOM；与小黑板的
     * _bb_snap_smooth_transform 同口径。
     */
    _dr_snap_deferred_motion() {
        this._dr_cancel_momentum();
        // 起笔即接管：翻页动画的 duration 一并清掉（书写期间 transform 逐帧
        // 在动会让笔画坐标整体错位，且被拖延的写入晚于起笔落地）
        this._dr_flip_animate_cancel();
        if (this._dr_momentum_final_id !== null) {
            if (window.cancelIdleCallback) window.cancelIdleCallback(this._dr_momentum_final_id);
            this._dr_momentum_final_id = null;
            // 收尾中的位置钳制现在就做；瓦片/可见性重活不在起笔帧里做。
            this._dr_update_move_bound();
            this._dr_update_canvas_position();
        }
        if (this._dr_transform_raf_id !== null) {
            cancelAnimationFrame(this._dr_transform_raf_id);
            this._dr_transform_raf_id = null;
            this._dr_pending_transform = null;
        }
        this.dr_cached_inv_scale = 1 / (this.dr_scale || 1);
        this._dr_sync_transform(true);
        this.batch_draw?.overlay?.invalidate_transform();
    },

    _dr_start_momentum() {
        if (window.DRAW_CONFIG && !window.DRAW_CONFIG.momentumEnabled) return false;
        // 双指手势默认不触发惯性；仅「批注模式 + 用户显式开启
        // pinchMomentumEnabled」时例外。移动模式在 onPinchCompleted 里
        // 结束双指标记后按两指平均速度滑行（纯缩放平均速度为 0，不甩）。
        if (this._dr_multi_touch_active) {
            const pinch_ok = this.draw_mode !== 'move' &&
                window.DRAW_CONFIG?.pinchMomentumEnabled === true;
            if (!pinch_ok) return;
        }
        // 手指松开前已停顿（>120ms 无位移）：旧速度不再代表手势意图，不触发惯性
        if (this._dr_last_move_time !== null && performance.now() - this._dr_last_move_time > 120) {
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            this._dr_schedule_disable_smooth_transform();
            // P0-1：停顿收尾扫描延后一帧（pointerup 事件任务不再同步全量扫描）。
            this._dr_schedule_settle_scan();
            return false;
        }
        this._dr_cancel_momentum();
        if (this._dr_momentum_raf !== null) return false;
        // 矢量钳制：等比缩放保持方向，只压速度（依据见 DR_MOMENTUM_MAX_SPEED）。
        {
            const max_speed = this._dr_momentum_max_speed ?? Infinity;
            const speed = Math.hypot(this._dr_gesture_vx, this._dr_gesture_vy);
            if (speed > max_speed) {
                const k = max_speed / speed;
                this._dr_gesture_vx *= k;
                this._dr_gesture_vy *= k;
            }
        }
        this._dr_momentum_active = true;
        // 预渲染泵必须停：它的停机条件是「距上次滚动 > 200ms」，而 _dr_last_scroll_t
        // 只由 _check_page_visibility() 推进——惯性期不再调用它（见 _dr_momentum_tick），
        // 于是时间戳立刻陈旧，泵却仍会再跑最多 200ms。这段时间里它按**早已失效**的
        // active_page_index / _dr_scroll_dir 派发预渲染：既抢走了渲染线程带宽
        // （正是滑行最需要带宽的时候），又大概率渲染了用户正在滑离的页。
        this._dr_stop_prerender_pump();
        this._dr_momentum_last_ts = null;   // 首帧用参考帧长
        // 从拖拽最后一次扫描起算：拖拽收手与惯性首帧只隔一帧，置 0 会让首帧
        // 必定重扫一次（与刚刚那次扫描完全重复）。
        this._dr_momentum_vis_t = this._dr_drag_vis_t || 0;
        this._dr_momentum_raf = requestAnimationFrame(() => this._dr_momentum_tick());
        return true;
    },

    _dr_momentum_tick() {
        const now = performance.now();
        const dt = this._dr_momentum_last_ts === null
            ? 16.7
            : Math.min(64, Math.max(1, now - this._dr_momentum_last_ts));
        this._dr_momentum_last_ts = now;

        // 指数衰减、帧率无关：每 16.7ms 保留 base（默认 94%）。
        // base 由设置 momentumLevel 选档（见 DR_MOMENTUM_FRICTION）。
        const base = DR_MOMENTUM_FRICTION[window.DRAW_CONFIG?.momentumLevel]
            || DR_MOMENTUM_FRICTION.normal;
        const friction = Math.pow(base, dt / 16.7);
        let vx = this._dr_gesture_vx * friction;
        let vy = this._dr_gesture_vy * friction;
        // 每帧再钳一次：边界反弹、重复启动或外部直接写速度都可能把速度
        // 叠加放大，只在起步钳一次挡不住。
        const max_speed = this._dr_momentum_max_speed ?? Infinity;
        const speed = Math.hypot(vx, vy);
        if (speed > max_speed) {
            const k = max_speed / speed;
            vx *= k;
            vy *= k;
        }
        this._dr_gesture_vx = vx;
        this._dr_gesture_vy = vy;

        // 位移同样按 dt 缩放（速度单位是「每 16.7ms 的像素」）
        const step = dt / 16.7;
        const prevX = this.dr_canvas_x;
        const prevY = this.dr_canvas_y;
        this.dr_canvas_x += vx * step;
        this.dr_canvas_y += vy * step;

        this._dr_update_canvas_position();

        // 边界碰撞处理：速度归零（防止贴边滑行）
        if (this.dr_canvas_x === prevX && vx !== 0) {
            this._dr_gesture_vx = 0;
            vx = 0;
        }
        if (this.dr_canvas_y === prevY && vy !== 0) {
            this._dr_gesture_vy = 0;
            vy = 0;
        }

        if (Math.abs(vx) > 0.5 || Math.abs(vy) > 0.5) {
            this._dr_sync_transform();
            // 惯性期也要刷新可见性，且必须限频。
            //
            // 旧实现整段惯性只写 transform：滑入视口的页一个都不挂载 → 滑行中
            // 是一段空白（用户读作「卡」），等 doFinal 里 _dr_apply_scale() 才
            // 一次性补挂全部新可见页 —— 那一下才是真正的顿挫所在；而且
            // _dr_last_scroll_t / _dr_scroll_dir 全程不推进，停手瞬间会被
            // 判定成「刚发生过大幅滚动」，让补扫按移动中的宽窗口再跑一遍。
            //
            // 限频到 ~33ms（滑动比拖拽快，每帧都扫会平白多花扫描），
            // 且落在手势期：_render_pdf_page_direct 在 _dr_renders_paused() 下
            // 对非占位渲染直接 return，重的栅格化仍被推迟到停手后统一补扫，
            // 这里只付几何扫描 + 骨架挂载 + 0.5x 占位（占位按设计豁免手势门控，
            // 正是它让滑行中的前缘页立刻有内容）。
            if (now - this._dr_momentum_vis_t >= 33) {
                // 惯性同样走按需闸门：滑行中一个 33ms 槽位里没有跨越时跳过
                // 扫描（M12 实测 33→7 次）。时间戳只在真正扫描时推进，
                // 被跳过的槽位不占用限频窗口（同 _dr_motion_scan）。
                if (this._dr_scan_slot(false)) this._dr_momentum_vis_t = now;
            }
            this._dr_momentum_raf = requestAnimationFrame(() => this._dr_momentum_tick());
        } else {
            this._dr_momentum_raf = null;
            // 延迟重量操作到浏览器空闲时，避免最后一帧 jank
            const doFinal = () => {
                this._dr_momentum_final_id = null;
                this._dr_momentum_active = false;
                // 这是离散的滑行落点（等同程序化翻页的冲量），不是新手势。
                // 若用默认 impulse=false，_dr_sync_transform 会续期渲染暂停并把
                // worker 重新限流到 1 并发——rIC 最迟 500ms 才到，恰好把刚在
                // resume 启动的全速渲染再次推后 ~170ms，用户读作「滑完还糊半秒」。
                this._dr_apply_scale(true);
                this._dr_schedule_disable_smooth_transform();
                // _dr_apply_scale 内部已按新几何重算边界并刷可见性；只有仍在
                // 缩放态时它会提前 return，才需要这里补一次（否则是重复全量扫描）
                if (this._dr_is_zooming) this._check_page_visibility();
            };
            if (window.requestIdleCallback) {
                this._dr_momentum_final_id = window.requestIdleCallback(doFinal, { timeout: 500 }) ?? null;
            } else {
                doFinal();
            }
        }
    },

    /**
     * 双指惯性速度：两根手指**分别**取样、各自平滑，再取平均。
     *
     * 不用画布位置：缩放时画布会因锚点变化而移动，纯缩放松手后也会被甩出去。
     * 分别取样保留了每根手指自己的速度：两指同向平移时平均就是平移速度；
     * 两指反向张开时互相抵消；一指静止时平均值恰好是中点速度。
     */
    _dr_update_pinch_velocity(f0, f1) {
        const now = performance.now();
        const dt = now - this._dr_last_move_time;
        this._dr_last_move_time = now;

        const last0 = this._dr_pinch_last0 || (this._dr_pinch_last0 = { x: f0.x, y: f0.y });
        const last1 = this._dr_pinch_last1 || (this._dr_pinch_last1 = { x: f1.x, y: f1.y });
        const dx0 = f0.x - last0.x, dy0 = f0.y - last0.y;
        const dx1 = f1.x - last1.x, dy1 = f1.y - last1.y;
        last0.x = f0.x; last0.y = f0.y;
        last1.x = f1.x; last1.y = f1.y;

        // 停顿 >200ms（拖住不动再继续）：旧速度作废，从零重新估计
        if (!(dt > 0) || dt > 200) {
            this._dr_pinch_v0x = 0; this._dr_pinch_v0y = 0;
            this._dr_pinch_v1x = 0; this._dr_pinch_v1y = 0;
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            return;
        }

        // 与单指同一套归一化：折算成「每 16.7ms 的位移」再做指数平滑
        const k = 16.7 / dt;
        const alpha = 0.5;
        this._dr_pinch_v0x = this._dr_pinch_v0x * (1 - alpha) + dx0 * k * alpha;
        this._dr_pinch_v0y = this._dr_pinch_v0y * (1 - alpha) + dy0 * k * alpha;
        this._dr_pinch_v1x = this._dr_pinch_v1x * (1 - alpha) + dx1 * k * alpha;
        this._dr_pinch_v1y = this._dr_pinch_v1y * (1 - alpha) + dy1 * k * alpha;

        // 两指速度取平均作为惯性速度
        this._dr_gesture_vx = (this._dr_pinch_v0x + this._dr_pinch_v1x) / 2;
        this._dr_gesture_vy = (this._dr_pinch_v0y + this._dr_pinch_v1y) / 2;
    },

    _dr_update_gesture_velocity() {
        const now = performance.now();
        const dt = now - this._dr_last_move_time;
        this._dr_last_move_time = now;
        const dx = this.dr_canvas_x - this._dr_last_canvas_x;
        const dy = this.dr_canvas_y - this._dr_last_canvas_y;
        this._dr_last_canvas_x = this.dr_canvas_x;
        this._dr_last_canvas_y = this.dr_canvas_y;
        // 停顿 >200ms（拖住不动再继续）：旧速度作废，从零重新估计
        if (!(dt > 0) || dt > 200) {
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            return;
        }
        // 事件频率归一化：折算成「每 16.7ms 的位移」，鼠标/触屏/手写笔事件率不同但手感一致
        const k = 16.7 / dt;
        const alpha = 0.5;
        this._dr_gesture_vx = this._dr_gesture_vx * (1 - alpha) + dx * k * alpha;
        this._dr_gesture_vy = this._dr_gesture_vy * (1 - alpha) + dy * k * alpha;
    },

    /** 滚轮缩放（以鼠标位置为中心，rAF 节流重计算） */
    _dr_handle_wheel(e) {
        if (!this.is_open) return;
        if (this.is_drawing) return;

        let changed = false;
        if (e.ctrlKey) {
            // Ctrl+滚轮 = 缩放
            e.preventDefault();

            const max_s = this.dr_max_scale;
            const min_s = this.dr_min_scale;
            const delta = e.deltaY > 0 ? -0.15 : 0.15;
            const new_s = Math.max(min_s, Math.min(max_s, this.dr_scale + delta));

            if (new_s !== this.dr_scale) {
                // 手势期渲染暂停（缩放全程由 _dr_is_zooming 门控，
                // 此处续期静默期限并限流渲染线程）
                this._dr_mark_render_gesture();
                const old_s = this.dr_scale;
                const ratio = new_s / old_s;

                if (!this._cached_container_rect) this._ensure_container_rect();
                const container_rect = this._cached_container_rect;
                const mouse_x = e.clientX - container_rect.left;
                const mouse_y = e.clientY - container_rect.top;

                // 滚轮缩放的惯性只作用于平移：纯缩放时画布位移是为了钉住锚点，
                // 不是平移意图。这里按**锚点自身**的位移累计平移分量（锚点不动
                // 就是 0），_dr_wheel_frame 再按 dt 归一化 + 指数平滑估速。
                // 触控板的捏合恰好表现为「ctrl+wheel 且质心在动」，正是这个分量。
                if (this._dr_wheel_zoom_active) {
                    this._dr_wheel_pan_dx = (this._dr_wheel_pan_dx || 0) +
                        (mouse_x - (this._dr_wheel_mouse_x ?? mouse_x));
                    this._dr_wheel_pan_dy = (this._dr_wheel_pan_dy || 0) +
                        (mouse_y - (this._dr_wheel_mouse_y ?? mouse_y));
                } else {
                    // 新一轮 burst：不从上一轮的锚点跨段累计（否则会凭空多出一大段位移）
                    this._dr_wheel_pan_dx = 0;
                    this._dr_wheel_pan_dy = 0;
                }
                this._dr_wheel_mouse_x = mouse_x;
                this._dr_wheel_mouse_y = mouse_y;
                this._dr_wheel_zoom_active = true;

                this.dr_canvas_x = mouse_x - (mouse_x - this.dr_canvas_x) * ratio;
                this.dr_canvas_y = mouse_y - (mouse_y - this.dr_canvas_y) * ratio;
                this.dr_scale = new_s;
                this.dr_cached_inv_scale = 1 / new_s;
                if (this.batch_draw) {
                    if (this.batch_draw?.overlay) this.batch_draw.overlay.invalidate_transform();
                }

                this._dr_enable_smooth_transform();
                this._dr_set_zooming();
                changed = true;
            }
        } else {
            // 普通滚轮 = 上下平移（clamp 由 rAF 中 _dr_apply_scale 处理，避免同步布局）
            e.preventDefault();
            // 普通滚动接管：作废上一轮缩放留下的待定惯性，否则它会在
            // 110ms 后按旧速度把画布再甩走一段。
            this._dr_cancel_wheel_momentum();
            // 手势期渲染暂停：平移期间新页渲染与结果提交全部挂起
            this._dr_mark_render_gesture();
            const scroll_speed = 2;
            this.dr_canvas_y -= e.deltaY * scroll_speed;

            this._dr_enable_smooth_transform();
            changed = true;
        }

        // 已有一帧在途时不再 cancel+重建：状态（scale/canvas_x/canvas_y）已在
        // 上面同步更新，rAF 回调读的就是最新值。高分辨率滚轮/触控板一次手势
        // 上百个事件，旧实现每个事件都销毁重建一个闭包与一个 rAF。
        if (changed && this._wheel_raf_id === null) {
            this._dr_wheel_frame_bound ||= this._dr_wheel_frame.bind(this);
            this._wheel_raf_id = requestAnimationFrame(this._dr_wheel_frame_bound);
        }
    },

    /** wheel 的 rAF 落点：一帧只应用一次最新 scale/位移（回调本身常驻，见 _dr_handle_wheel） */
    _dr_wheel_frame() {
        this._wheel_raf_id = null;

        if (this._dr_wheel_zoom_active) {
            const now = performance.now();
            const pan_dx = this._dr_wheel_pan_dx || 0;
            const pan_dy = this._dr_wheel_pan_dy || 0;
            this._dr_wheel_pan_dx = 0;
            this._dr_wheel_pan_dy = 0;

            const dt = this._dr_wheel_last_ts == null
                ? 16.7
                : Math.min(100, Math.max(1, now - this._dr_wheel_last_ts));
            this._dr_wheel_last_ts = now;

            // 与单指/双指同一套归一化：折算成「每 16.7ms 的位移」再指数平滑。
            const k = 16.7 / dt;
            const alpha = 0.5;
            this._dr_wheel_vx = (this._dr_wheel_vx || 0) * (1 - alpha) + pan_dx * k * alpha;
            this._dr_wheel_vy = (this._dr_wheel_vy || 0) * (1 - alpha) + pan_dy * k * alpha;
            this._dr_gesture_vx = this._dr_wheel_vx;
            this._dr_gesture_vy = this._dr_wheel_vy;
            this._dr_last_move_time = now;

            // 停手 110ms（一帧多一点，明显是「已经松手」而非事件抖动）后按
            // 最后速度起步。回调里重刷时间戳：这 110ms 是刻意等待，不该被
            // _dr_start_momentum 的「松手前已停顿 120ms」判据误杀。
            //
            // 先清掉上一帧排的定时器：每帧都排一个新的而不清旧的，会留下
            // 一串孤儿定时器，取消手势后它们照样按旧速度启动惯性。
            if (this._dr_wheel_momentum_timer != null) {
                clearTimeout(this._dr_wheel_momentum_timer);
            }
            this._dr_wheel_momentum_timer = setTimeout(() => {
                this._dr_wheel_momentum_timer = null;
                this._dr_wheel_zoom_active = false;
                this._dr_wheel_last_ts = null;
                if (this.draw_mode !== 'move') return;
                if (Math.hypot(this._dr_wheel_vx || 0, this._dr_wheel_vy || 0) <= 2) return;
                this._dr_last_move_time = performance.now();
                this._dr_multi_touch_active = false;
                this._dr_start_momentum();
            }, 110);
        }

        this._dr_apply_scale();
        this._dr_schedule_disable_smooth_transform();
    },
};

export function install_motion(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, motion_methods);
}
