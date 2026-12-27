/**
 * 文档阅读器 · 翻页、跳页、页指示器、_scroll_to_page、页面旋转
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_navigation()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { history_init_manager } from '../../history.js';
import { open_trace, open_trace_is_enabled } from '../../perf/open-trace.js';

const navigation_methods = {
    // ====== 导航分段计时（默认零成本） ======
    // LoAF 能指出长帧归因于 onkeydown，但指不出 715ms 花在哪一段。
    // 这里按段打点，只有显式开启探针（__vpOpenTrace.arm()）时才取时刻。
    // typeof 防御：局部 harness 通过 new Function 装载本模块、不定义这两个
    // 导入名；未声明标识符用 typeof 判安全，真实环境行为不变。
    _nav_trace_start() {
        return (typeof open_trace_is_enabled === 'function' && open_trace_is_enabled())
            ? { t: performance.now(), marks: {} } : null;
    },
    _nav_trace_mark(tr, name) {
        if (!tr) return;
        const now = performance.now();
        tr.marks[name] = Math.round(now - tr.t);
        tr.t = now;
    },
    _nav_trace_end(tr, tag, extra) {
        if (!tr) return;
        if (typeof open_trace === 'function') open_trace(tag, { ...tr.marks, ...extra });
    },

    // ====== 连续程序化翻页（只管批注层，不管渲染启动） ======
    // 背景：程序化翻页刻意不续期渲染暂停窗口（见 _dr_sync_transform 的 impulse
    // 说明），因为那条门控会让目标页等 290ms 才起步。但批注瓦片初始化是另一回事
    // ——它是 TileRenderer 创建 + 该页全部笔迹 rebuild_all 的同步栅格化，
    // 落在输入事件里就是按键到下一帧之间的硬阻塞。
    // 单次翻页只有一页要建，可以同步做（更快看到批注）；连续翻页则每点一次
    // 建一页，必须错峰。窗口取 260ms：低于它算「一次意图」，高于它算「在连点」。
    // 注意这与 _dr_renders_paused 是两套信号：渲染启动要立刻，批注层可以延后。
    _dr_flipping_rapidly() {
        return performance.now() < this._dr_flip_recent_until;
    },

    /** 标记一次程序化翻页，并保证错峰队列最终会被排空 */
    _dr_note_flip() {
        this._dr_flip_recent_until = performance.now() + this._dr_flip_rapid_window_ms;
        // 排空泵的触发点原本挂在 _dr_on_render_resume 上（由手势续期武装）。
        // 翻页不再续期手势窗口 ⇒ 队列可能入队后无人排空，批注要等下一次
        // 拖拽才出现（慢速单次翻页不会命中，但连点停下后的尾页会）。
        // 这里按窗口到期单独武装一次：_dr_drain_tile_init_queue 内部会自行
        // 逐帧续批直到队列空，无需重复武装。
        if (this._dr_flip_drain_timer != null) clearTimeout(this._dr_flip_drain_timer);
        // 视图代号：切标签 / 旋转 / 关文档都会经 _dr_abort_gesture 自增它。
        // 到点时若已换视图，队列里的页码属于旧视图，排空只会给新文档误建瓦片。
        const gen = this._dr_view_generation || 0;
        this._dr_flip_drain_timer = setTimeout(() => {
            this._dr_flip_drain_timer = null;
            if (this.is_open && gen === (this._dr_view_generation || 0)) this._dr_drain_tile_init_queue();
        }, this._dr_flip_rapid_window_ms + 20);
        // 连点同样会触发运动期降密度，故也要武装 hold 到期后的升清补扫
        this._dr_arm_motion_upgrade();
        // 翻页分级渲染窗口：从这里开始只放占位，主渲染 200ms、其余渲染 60000ms
        // 后分级恢复（详见 flip-window.js）。必须在 _prerender_for_navigation
        // 之后调用：那次预暖属于本次翻页冲量，不应被自己的窗口挡下。
        this._dr_flip_window_begin?.();
    },

    async handle_page_nav_prev() {
        if (this.is_drawing) return;
        const tr = this._nav_trace_start?.();
        await this._submit_stroke();
        this._nav_trace_mark?.(tr, 'submit');
        const moved = this.page_manager.nav_prev();
        if (moved) {
            // 滑动动画：工具栏翻页要有看得见的位移，否则用户以为没点到
            this._dr_flip_animate_start();
            this._nav_trace_mark?.(tr, 'anim');
            await this._scroll_to_page(this.page_manager.current_index);
            this._nav_trace_mark?.(tr, 'scroll');
            this._update_page_indicator();
            this._nav_trace_mark?.(tr, 'indicator');
            this._sync_page_buttons();
            this._update_button_status();
            this._nav_trace_mark?.(tr, 'buttons');
            this._nav_trace_end?.(tr, 'nav:prev');
        }
    },

    async handle_page_nav_next() {
        if (this.is_drawing) return;
        const tr = this._nav_trace_start?.();
        await this._submit_stroke();
        this._nav_trace_mark?.(tr, 'submit');
        const moved = this.page_manager.nav_next();
        if (moved) {
            // 滑动动画：工具栏翻页要有看得见的位移，否则用户以为没点到
            this._dr_flip_animate_start();
            this._nav_trace_mark?.(tr, 'anim');
            await this._scroll_to_page(this.page_manager.current_index);
            this._nav_trace_mark?.(tr, 'scroll');
            this._update_page_indicator();
            this._nav_trace_mark?.(tr, 'indicator');
            this._sync_page_buttons();
            this._update_button_status();
            this._nav_trace_mark?.(tr, 'buttons');
            this._nav_trace_end?.(tr, 'nav:next');
        }
    },

    async _scroll_to_page(page_index) {
        if (!this._scroll_container || !this._zoom_wrapper) return;
        const page_data = this.page_manager.pages_list[page_index];
        if (!page_data) return;
        const tr = this._nav_trace_start?.();

        // 候选2 懒建 DOM：open 时仅构建近活动页 ±K 的包裹，翻页目标可能尚未建。
        // 必须在滚动前确保目标页元素存在——否则视图永不移动，_check_page_visibility
        // 也不会把目标页纳入可见范围，导致"无法翻到下一页"（死锁：不滚动→永不可见→永建）。
        // 虚拟化模式按需懒建，非虚拟化模式 open 时已全量构建（page_element 必然存在）。
        let page_el = page_data.page_element;
        if (!page_el && this._dom_virtualize()) {
            page_el = this._ensure_page_element(page_index);
        }
        if (!page_el) return;
        this._nav_trace_mark?.(tr, 'ensureDom');

        const container = this._scroll_container;
        const s = this.dr_scale;

        // 用缓存布局坐标（_cached_top/_cached_h，所有页在 _compute_page_layout 均算好）
        // 计算页面中心，独立于页面是否已栅格化——避免依赖 offsetTop/offsetHeight
        // （未渲染时可能为 0）导致居中错位；虚拟化下 div 以 absolute top 定位，两者等价。
        const page_top = (page_data._cached_top != null) ? page_data._cached_top : page_el.offsetTop;
        const page_h = (page_data._cached_h != null) ? page_data._cached_h : page_el.offsetHeight;
        const page_center_y = page_top + page_h / 2;
        // 容器高度取几何缓存（可见性扫描维护的同一份）：clientHeight 是强制同步
        // 布局读，而这里每次翻页都要读一次；容器尺寸只在几何变化时变，那些入口
        // 都会把 _cached_container_rect 置 null。缓存缺失时才现场读。
        const cr = this._cached_container_rect;
        const viewport_center_y = cr ? (cr.bottom - cr.top) / 2 : container.clientHeight / 2;

        // X 方向也居中：页面按基准宽铺满时 (viewport_w - bounded_w)/2 是正留白，
        // 缩放后页面宽于视口时是负值（中心对齐）。旧实现固定 x=0，页面比视口宽
        // 时就变成左对齐——这正是「部分 PDF 打开后偏左」的根因。
        // 宽度与高度同源取几何缓存（容器尺寸只在几何变化时变，入口都会置空缓存）。
        // client_w 惰性填充：这次读到的值随该代 rect 缓存，后续翻页零布局读。
        let viewport_w = cr ? cr.client_w : null;
        if (viewport_w == null) {
            viewport_w = container.clientWidth;
            if (cr) cr.client_w = viewport_w;
        }
        const bounded_w = this._get_page_base_width() * s;
        this.dr_canvas_x = (viewport_w - bounded_w) / 2;
        this.dr_canvas_y = viewport_center_y - page_center_y * s;
        this._nav_trace_mark?.(tr, 'geom');
        // impulse：程序化翻页不是手势。传 true 后本次 transform 写入不再续期
        // 120ms 渲染暂停、不限流渲染线程、不武装 170ms 恢复定时器——目标页
        // 在下方 _check_page_visibility 中立即按目标清晰度启动渲染。
        // 旧行为（误判为平移手势帧）下，点「下一页」后目标页至少 290ms 内
        // 不启动任何全清渲染，只出 0.5x 模糊占位；连按几下则暂停窗口持续
        // 续期，页面一直停在模糊态。
        //
        // 目标页豁免运动期降密度：_render_pdf_page_direct 的期望参数在首个 await
        // 之前同步算出，而派发渲染的可见性扫描已延后到收尾 rAF（P0-3），故
        // _dr_flip_target 必须活到那次扫描之后——提前清除会让目标页失去豁免，
        // 连点期 _dr_flipping_rapidly 激活运动期上限，目标页被钉 0.75x、hold 到期
        // 升清补扫再 force 重渲 = 双栅格化。清除职责由收尾段承担（_dr_run_settle
        // 条件清除）；同步段只保证异常路径不残留（残留会让后续滚动中的远页永久走
        // 全量 DPR，显存失控）。
        this._dr_flip_target = page_index;
        if (this._dr_is_zooming) {
            // 捏合进行中：保持旧同步路径。缩放期可见性语义是 visible_only 补扫
            // （离场页画布留到缩放结束批量刷新，见 _dr_motion_scan 注释），收尾段的
            // 全量扫描会绕过该不变量；捏合期间的键盘导航是极端组合，语义安全优先。
            try {
                this._dr_apply_scale(true);
            } finally {
                this._dr_flip_target = -1;
            }
            this._nav_trace_mark?.(tr, 'apply');
            this._dr_finalize_navigation(page_index);
            this._nav_trace_mark?.(tr, 'prerender');
            this._nav_trace_end?.(tr, 'nav:scroll', { page: page_index + 1 });
            return;
        }
        // P0-3：keydown/导航路径拆分——同步段到 transform 写入为止（翻页动画依赖
        // 「整段无 await、同一同步块写完 transform」）；瓦片 DPR、可见性扫描、±10
        // 预渲染、连点窗口全部延后到收尾 rAF。一次 keydown 从「全量扫描 + 每可见页
        // gBCR 循环 + 预挂载扇出 + 派发」收缩到几何 + transform 簿记。
        try {
            this._dr_apply_scale(true, { defer_post_transform: true });
        } catch (err) {
            // 同步段异常：收尾段未武装，标记立即复位（残留会让后续滚动中的远页
            // 永久走全量 DPR），异常照旧外传。
            this._dr_flip_target = -1;
            throw err;
        }
        this._dr_schedule_settle_scan({
            flip_target: page_index,
            tiles_dpr: true,
            nav_page: page_index,
        });
        this._nav_trace_mark?.(tr, 'apply');
        this._nav_trace_end?.(tr, 'nav:scroll', { page: page_index + 1, deferred: true });
    },

    /**
     * 程序化翻页的落点收尾（同步路径与收尾延后路径共用；顺序是语义）。
     */
    _dr_finalize_navigation(page_index) {
        // 记录翻页方向：预渲染选页按方向优先（后退时先选 target-1，前进先选
        // target+1），否则字节预算只够一页时永远留给 +1，后退翻页反而没有就绪邻页。
        // active_page_index 此时通常仍是起点页（可见性扫描随后才更新），
        // 相等时保留上一次方向。
        const prev_page = this.active_page_index;
        if (page_index !== prev_page) this._dr_nav_dir = page_index < prev_page ? -1 : 1;

        // 翻页后预渲染相邻页面。
        // 顺序是语义的一部分：必须先预渲染、再记连点窗口。_dr_note_flip 会立刻
        // 把窗口开到 260ms 之后，而 _prerender_for_navigation 的第一道守卫正是
        // 「连点期间不预渲染」—— 旧顺序下窗口在调用前几微秒刚立起，每次程序化
        // 翻页都被自己判成连点，±10 预渲染 / DOM 预挂载 / 取消过期排队全部永久
        // 死掉。反过来则守卫看到的是**上一轮**翻页的状态：单次翻页放行，260ms
        // 内的连点仍被挡下（窗口由上一次 _dr_note_flip 开着）。
        this._prerender_for_navigation(page_index);
        this._dr_note_flip();
    },

    _update_page_indicator() {
        const el = this._el_page_indicator || document.getElementById('drPageIndicator');
        if (el) {
            el.textContent = `${this.page_manager.current_index + 1} / ${this.page_manager.get_page_count()}`;
        }
        // 连续运动（拖拽/惯性/滚轮/捏合）期间只更新文字：侧边栏跟随要读两次
        // getBoundingClientRect（强制布局），缩略图预取要遍历窗口并排队，而运动期
        // 当前页每 33ms 就可能变一次，这些工作都会在下一帧作废。落点后的权威扫描
        // （_check_page_visibility）看到本标志时统一收敛一次。
        if (this._dr_motion_active?.() === true) {
            this._dr_sidebar_follow_deferred = true;
            // 预取窗口立即作废（F3，2026-12 卡死事故）：运动期活动页每 33ms 就
            // 可能变一次，而预取泵全程被「正文渲染在忙」让路（窗口不更新）。
            // 窗口若停在旧页，排队的预取项会被判「仍新鲜」而继续栅格化用户
            // 早已离开的页（真机：深滚离开 168 页后，168 的缩略图仍在渲染并
            // 撞上已满的临时画布账本）。作废后 drain/prune 随即摘掉旧窗口项；
            // 落点后的泵重建新窗口。
            this._sidebar_prefetch_window = null;
            // 阅读位置保存不能省：它只写一个防抖定时器，不读布局。
            this._schedule_annotation_save();
            return;
        }
        // 预取窗口立即作废（F3）：与运动分支同理——idle 回调/泵真正重建窗口
        // 之前，旧窗口项不得继续占着渲染队列。放在 _sync_page_sidebar 之前：
        // sidebar-page-follow-mutation 的锚点钉住「sync + 预取调度 + 注释」
        // 连续块，插进块内会让锚点失配。
        this._sidebar_prefetch_window = null;
        // 侧边栏没有自己的翻页通道：所有当前页变化（滚动/滚轮/键盘/翻页/
        // 跳转/撤销/标签恢复）都汇到这里，跟随逻辑挂此处即可全覆盖。
        this._sync_page_sidebar();
        // 当前页变了：后台预取窗口跟着移动（侧边栏没打开时预热缩略图）
        this._schedule_sidebar_thumb_prefetch();
        // 翻页/滚动改变当前页 → 防抖保存阅读位置
        this._schedule_annotation_save();
    },

    /** 点击页码指示器时显示页码跳转输入框 */
    _show_page_jump_input() {
        const el = document.getElementById('drPageIndicator');
        if (!el || el.querySelector('input')) return;

        const max_page = this.page_manager.get_page_count();
        const current_page = this.page_manager.current_index + 1;

        const input = document.createElement('input');
        input.type = 'number';
        input.className = 'dr-page-jump-input';
        input.min = 1;
        input.max = max_page;
        input.value = current_page;
        input.setAttribute('aria-label', '跳转页码');

        el.textContent = '';
        el.appendChild(input);
        input.focus();
        input.select();

        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            input.removeEventListener('keydown', key_handler);
            input.removeEventListener('blur', blur_handler);
        };

        const jump_to_page = (page_num) => {
            cleanup();
            const index = page_num - 1;
            if (index >= 0 && index < max_page) {
                this.page_manager.current_index = index;
                this.active_page_index = index;
                this._scroll_to_page(index);
                this._sync_page_buttons();
            }
            this._update_page_indicator();
        };

        const key_handler = (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const val = parseInt(input.value, 10);
                if (!isNaN(val)) jump_to_page(val);
                else this._update_page_indicator();
            } else if (e.key === 'Escape') {
                e.preventDefault();
                cleanup();
                this._update_page_indicator();
            }
        };

        const blur_handler = () => {
            // 延迟执行，避免与 keydown Enter 冲突
            setTimeout(() => {
                if (cleaned) return;
                const val = parseInt(input.value, 10);
                if (!isNaN(val)) jump_to_page(val);
                else this._update_page_indicator();
            }, 100);
        };

        input.addEventListener('keydown', key_handler);
        input.addEventListener('blur', blur_handler);
    },

    /**
     * 设置页面旋转（0 / 90 / 180 / 270）。画布上还有笔迹时先确认 —— 清空不可撤销。
     *
     * ⚠️ 旋转会清空全部批注（当前设计，已与用户确认）。原因不是偷懒：
     * 笔迹存在**未旋转的页坐标系**里（coord_width/coord_height 为基准，
     * tile 按「当前页盒 / 坐标基准」的比例补偿绘制，见 _resize_page_layout）。
     * 90/270 会让页盒宽高互换，即坐标系轴向改变 —— 要保住笔迹就必须把每个点
     * (x,y) 按 (h-y, x) 变换并重算 bounds，还要处理瓦片重建与撤销栈里
     * 已持有的 stroke 引用。旋转是低频操作而笔迹可能上千条，迁移的风险
     * （坐标错位且难以回滚）远大于「旋转即清空」。
     *
     * @param {number} deg - 0/90/180/270，其它值按 mod 360 归一
     * @param {boolean} skip_confirm - 已在上层确认过时置 true，避免二次弹窗
     * @returns {Promise<number>} 实际生效的角度；被取消则返回原角度
     */
    async set_page_rotation(deg, skip_confirm = false) {
        const n = ((Number(deg) | 0) % 360 + 360) % 360;
        const next = (n === 90 || n === 180 || n === 270) ? n : 0;
        if (next === this._page_rotation) return this._page_rotation;

        const prev = this._page_rotation;

        // 只在「真的有笔迹要丢」时才打断：空白文档旋转是高频顺手操作，
        // 每弹一次确认框会把它变得很烦。反之只要有一页一笔就必须确认 ——
        // 清空不可撤销，而笔迹可能是用户几十分钟的输入。
        if (!skip_confirm && prev !== next && this._has_any_strokes()) {
            const t = (k, fb) => window.i18n?.format_translate(k) || fb;
            const ok = await this._show_reader_confirm(
                t('reader.rotateTitle', '旋转页面'),
                t('reader.rotateClearWarn', '旋转会清空当前文档的全部批注（因批注坐标与页面朝向绑定，无法随旋转保留）。确定继续？'));
            if (!ok) return prev;     // 取消：角度、批注、画面全部原样
        }

        // 旋转会重建全部页盒/瓦片，进行中的手势必须先就地作废：惯性 rAF 会在
        // 重建之后继续写 transform，pinch 的锚点也是旧布局下的值。
        this._dr_abort_gesture();
        this._page_rotation = next;
        // 90/270 让宽高互换，180 只是原地转 —— 比例是否要取倒数由这个奇偶决定。
        // 先就地翻 aspect 让页盒立刻重排（否则要等逐页渲染完成才纠正，
        // 期间用户看到的是「框还是旧比例、内容已转」的不一致状态）。
        const swaps = (prev % 180 !== 0) !== (next % 180 !== 0);

        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            const pd = this.page_manager.pages_list[i];
            if (!pd) continue;

            pd.stroke_history = [];
            // 坐标基准作废：批注已清空，但留着旧基准会让下一份批注按错误的
            // 补偿比例落笔（比例 = 当前页盒 / coord 基准）。
            pd.coord_width = 0;
            pd.coord_height = 0;
            pd._render_retry_count = 0;
            // 渲染守卫作废：css_w 与 target_dpr 在旋转后可能完全不变（fit-width
            // 下页宽恒为容器宽），守卫会判定「已达标」而拒绝重渲染 → 页面停在旧朝向。
            pd.pdf_render_css_width = null;
            pd.pdf_render_dpr = null;
            if (swaps && pd.aspect_ratio > 0) pd.aspect_ratio = 1 / pd.aspect_ratio;
        }

        // 旋转清空是设计行为（见函数头注释），但哨兵不知道：重对齐基线并记
        // 一条日志事件——否则下一次可见性扫描会把整组设计性清零误报成
        // 「笔画数异常收缩」（真机曾报 9->0 触发点 visibility）。
        this._diag_resync_lens();
        this._dr_diag('rotate-clear', { deg: next, pages: this.page_manager.pages_list.length });
        this._destroy_all_tiles();
        // 位图缓存里全是旧朝向的位图；留着会按 cache key 直接回贴。
        this._bitmap_cache_clear();
        // 撤销/重做栈里持有的是已清空的 stroke 引用，不重置的话一次 undo
        // 就会把已被丢弃的对象塞回 stroke_history。
        history_init_manager({
            on_state_change: () => {
                this._update_button_status();
                this._schedule_annotation_save();
            }
        });
        this.batch_draw?.batch_draw_delete_all?.();

        // 坐标缓存作废 → 全量按新比例重排页盒
        this._invalidate_page_positions();
        this._cached_container_rect = null;
        this._dr_transform_changed = true;
        const base_w = this._get_page_base_width();
        for (let i = 0; i < this.page_manager.pages_list.length; i++) {
            this._resize_page_layout(i, base_w, true);
        }
        // bulk=true 的约定是「全部页更新完后由调用方统一重算一次坐标」，那条
        // 重算在 _handle_reader_resize 的步骤 ③ 里；旋转自己不发 resize 事件，
        // 所以必须在这里补上，否则这个约定无人履行。
        //
        // 为什么必需：_compute_page_layout 的 top 是按 `base / aspect_ratio`
        // **累加**出来的，不读 DOM。上面刚把 aspect_ratio 取了倒数 → 每页高度全变，
        // 而缓存里的 top 还是旧值；虚拟化下 _apply_page_positions 把这些旧 top
        // 写成绝对定位，于是「旧 top + 新高度」→ 页面互相重叠。
        //
        // 为什么难自查：只有 >100 页（虚拟化生效、绝对定位）才重叠，短文档走
        // flex 流天然堆叠、看不出问题；而缩放一下就会好 —— 缩放走的是 bulk=false
        // 的 _resize_page_layout，正好会重算。
        if (this._dom_virtualize()) {
            this._compute_page_layout();
            this._apply_page_positions();
        }
        this._dr_apply_scale(true);
        this._check_page_visibility();
        this._update_button_status();

        console.log(`[DocumentReader] 页面旋转 ${prev}° → ${next}°（批注已清空）`);
        // 立即落盘：否则「清空」只存在于内存，下次打开文档会把旧笔迹读回来，
        // 用户会以为旋转把批注弄丢了却又出现了。
        this._save_annotations_to_cache({ awaitIdle: false });
        this._update_sidebar_rotation_ui();
        // 侧边栏缩略图缓的全是旧朝向：作废后按新角度重建条目（若侧边栏正开着）。
        // 只清缓存不重建的话，开着的侧边栏会一直显示旧朝向缩略图。
        this._release_sidebar_items();
        if (document.getElementById('drPageSidebar')) {
            this._toggle_page_sidebar();   // 关掉（连带清监听）
            this._toggle_page_sidebar();   // 按新朝向重开
        }
        return this._page_rotation;
    },

    /** 同步侧边栏旋转按钮的当前角度与菜单选中态（set_page_rotation 后调用） */
    _update_sidebar_rotation_ui() {
        const menu = document.querySelector('#drPageSidebar .dr-sidebar-rotate-menu');
        if (!menu) return;
        menu.querySelectorAll('.dr-sidebar-rotate-opt').forEach((opt) => {
            const on = Number(opt.dataset.deg) === this._page_rotation;
            opt.classList.toggle('active', on);
            opt.setAttribute('aria-checked', on ? 'true' : 'false');
        });
        const btn = document.querySelector('#drPageSidebar .dr-sidebar-rotate-btn');
        if (btn) {
            // 角度直接写进 title：无需打开菜单就能看出当前朝向，也给读屏一个名字
            btn.title = `旋转页面（当前 ${this._page_rotation}°）`;
            btn.setAttribute('aria-label', btn.title);
            btn.dataset.deg = String(this._page_rotation);
        }
    },
};

export function install_navigation(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, navigation_methods);
}
