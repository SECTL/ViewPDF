/**
 * 文档阅读器 · 工具栏创建与事件、按钮状态、全屏、绘图模式、橡皮提示、确认弹窗
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_toolbar()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { history_validate_undo, history_validate_redo } from '../../history.js';

const toolbar_methods = {
    _apply_text_visibility() {
        const show = window.ThemeManager?.theme_fetch_toolbar_text?.() ?? true;
        const toolbar = document.getElementById('drToolbar');
        if (!toolbar) return;
        toolbar.querySelectorAll('.toolbar-btn span').forEach(span => {
            span.style.display = show ? '' : 'none';
        });
        toolbar.classList.toggle('hide-text', !show);
        // 文字显隐直接改变工具栏高度（按钮 min-height 之下还有图标+文字的排版高），
        // 侧边栏的让位高度必须跟着变，否则切换后侧边栏会重新压住工具栏。
        this._sync_sidebar_toolbar_band();
    },

    _create_toolbar() {
        // 检查是否已存在
        if (document.getElementById('drToolbar')) return;
        
        const toolbar = document.createElement('div');
        toolbar.id = 'drToolbar';
        toolbar.className = 'toolbar dr-toolbar';
        toolbar.style.display = 'none';
        toolbar.innerHTML = `
            <div class="toolbar-dr-group">
                <button class="toolbar-btn function-btn" id="drBtnMove" data-mode="move">
                    <img data-icon="move" width="16" height="16" alt="移动">
                    <span>移动</span>
                </button>
                <button class="toolbar-btn function-btn active" id="drBtnComment" data-mode="comment">
                    <img data-icon="pen" width="16" height="16" alt="批注">
                    <span>批注</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnEraser" data-mode="eraser">
                    <img data-icon="eraser" width="16" height="16" alt="橡皮">
                    <span>橡皮</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnUndo">
                    <img data-icon="reply" width="16" height="16" alt="撤销">
                    <span>撤销</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnRedo">
                    <img data-icon="arrow-repeat" width="16" height="16" alt="重做">
                    <span>重做</span>
                </button>
                <button class="toolbar-btn function-btn" id="drBtnBlackboard">
                    <img data-icon="blackboard" width="16" height="16" alt="小黑板">
                    <span>黑板</span>
                </button>
                <div class="toolbar-separator"></div>
                <div class="toolbar-nav-group">
                    <button class="toolbar-btn function-btn" id="drPagePrev" disabled>
                        <img data-icon="chevron-left" width="16" height="16" alt="上一页">
                        <span>上一页</span>
                    </button>
                    <span class="dr-page-indicator" id="drPageIndicator">1 / 1</span>
                    <button class="toolbar-btn function-btn" id="drPageNext">
                        <img data-icon="chevron-right" width="16" height="16" alt="下一页">
                        <span>下一页</span>
                    </button>
                </div>
                <div class="toolbar-separator"></div>
                <!-- 窗口全屏（窗口级动作，故与绘图工具之间用分隔线隔开）。两枚图标
                     常驻 DOM、靠 CSS 二选一，与标题栏最大化 ▢/❐ 同一套路。 -->
                <button class="toolbar-btn function-btn" id="drBtnFullscreen">
                    <img class="tb-glyph-enter" data-icon="fullscreen" width="16" height="16" alt="全屏">
                    <img class="tb-glyph-exit" data-icon="fullscreen-exit" width="16" height="16" alt="退出全屏">
                    <span>全屏</span>
                </button>
            </div>
        `;
        
        document.body.appendChild(toolbar);
        this._dr_tool_group = toolbar.querySelector('.toolbar-dr-group');
        // 主题图标是启动时扫全文档 [data-icon] 一次性加载的，而本工具栏是
        // documentReaderManager.init() 里现建的（晚于那次扫描）。不补这一次，
        // 按钮图标会停在无 src 的空白 —— 全屏按钮尤其明显：两个 <img> 靠 CSS
        // 二选一，缺 src 的那一个永远画不出来，退出图标也不会在切换时出现。
        window.ThemeManager?.theme_load_icons?.();
        this._apply_text_visibility();
    },

    /**
     * 观测工具栏尺寸，把「视口底部 → 工具栏上沿」的距离写进 --dr-toolbar-band，
     * 供 .dr-page-sidebar 的 bottom 让位。
     *
     * 为什么必须跟观测而不是只在建侧边栏时量一次：工具栏高度会随后续操作变化
     * ——「显示工具栏文字」开关切换（.hide-text，约 63px ↔ 54px）、窗口缩放、
     * 模式切换导致按钮数量变化。只量一次的话，侧边栏会在这些操作后重新压住工具栏，
     * 而这类问题只在真机上复现、代码里看不出来。
     */
    _observe_toolbar_band() {
        if (this._toolbar_band_observer) {
            try { this._toolbar_band_observer.disconnect(); } catch (_) {}
            this._toolbar_band_observer = null;
        }
        if (typeof ResizeObserver === 'undefined' || !this._dr_tool_group) return;
        this._toolbar_band_observer = new ResizeObserver(() => {
            if (!this.is_open) return;
            // 侧边栏没开时不必写：写变量本身无害，但避免无谓的样式失效
            if (document.getElementById('drPageSidebar')) this._sync_sidebar_toolbar_band();
        });
        this._toolbar_band_observer.observe(this._dr_tool_group);
    },

    _sync_page_buttons() {
        const prev = this._el_prev_btn || document.getElementById('drPagePrev');
        const next = this._el_next_btn || document.getElementById('drPageNext');
        if (prev) prev.disabled = this.page_manager.current_index <= 0;
        if (next) next.disabled = this.page_manager.current_index >= this.page_manager.get_page_count() - 1;
    },

    // ====== 工具栏切换 ======

    _switch_toolbar(reader_active) {
        const toolbar = document.getElementById('drToolbar');
        
        if (toolbar) {
            toolbar.style.display = reader_active ? '' : 'none';
        }
    },

    // ====== 工具栏事件 ======

    _setup_toolbar_events() {
        const minimize_btn = document.getElementById('drBtnMinimize');
        if (minimize_btn) {
            minimize_btn.addEventListener('click', async () => {
                if (window.__TAURI__?.window?.getCurrentWindow) {
                    window.main_hide_window?.();
                }
            });
        }

        this._el_prev_btn = document.getElementById('drPagePrev');
        this._el_next_btn = document.getElementById('drPageNext');
        if (this._el_prev_btn) this._el_prev_btn.addEventListener('click', () => this.handle_page_nav_prev());
        if (this._el_next_btn) this._el_next_btn.addEventListener('click', () => this.handle_page_nav_next());

        this._el_page_indicator = document.getElementById('drPageIndicator');
        if (this._el_page_indicator) {
            this._el_page_indicator.style.cursor = 'pointer';
            this._el_page_indicator.addEventListener('click', () => this._toggle_page_sidebar());
            this._el_page_indicator.addEventListener('dblclick', () => this._show_page_jump_input());
        }

        this._el_move_btn = document.getElementById('drBtnMove');
        this._el_comment_btn = document.getElementById('drBtnComment');
        this._el_eraser_btn = document.getElementById('drBtnEraser');
        this._el_undo_btn = document.getElementById('drBtnUndo');
        this._el_redo_btn = document.getElementById('drBtnRedo');
        if (this._el_redo_btn) this._el_redo_btn.addEventListener('click', () => this.handle_redo());

        if (this._el_move_btn) this._el_move_btn.addEventListener('click', () => this._set_draw_mode('move'));
        if (this._el_comment_btn) this._el_comment_btn.addEventListener('click', () => {
            const btn = this._el_comment_btn || document.getElementById('drBtnComment');
            if (this.draw_mode === 'comment') {
                if (window.main_show_pen_control_panel && btn) {
                    window.main_show_pen_control_panel(btn, 'comment');
                }
            } else {
                this._set_draw_mode('comment');
            }
        });
        if (this._el_eraser_btn) this._el_eraser_btn.addEventListener('click', () => {
            const btn = this._el_eraser_btn || document.getElementById('drBtnEraser');
            if (this.draw_mode === 'eraser') {
                if (window.main_show_pen_control_panel && btn) {
                    window.main_show_pen_control_panel(btn, 'eraser');
                }
            } else {
                this._set_draw_mode('eraser');
            }
        });
        if (this._el_undo_btn) this._el_undo_btn.addEventListener('click', () => this.handle_undo());

        const bb_btn = document.getElementById('drBtnBlackboard');
        if (bb_btn) {
            bb_btn.addEventListener('click', async () => {
                const bb = await window.blackboard_ensure_loaded(document.body);
                if (bb && !bb.is_open) {
                    bb.open();
                }
            });
        }

        const fs_btn = document.getElementById('drBtnFullscreen');
        if (fs_btn) {
            fs_btn.addEventListener('click', () => this._toggle_fullscreen());
        }
        this._setup_fullscreen_state_sync();

        this._update_minimize_btn_visibility();
        this._update_fullscreen_btn_visibility();
    },

    async _update_minimize_btn_visibility() {
        const minimize_btn = document.getElementById('drBtnMinimize');
        if (!minimize_btn) return;
        try {
            // 全屏按钮下一次读的是同一份配置：共用同一个请求，启动期只发一次 IPC
            // （字段见 _toolbar_settings_promise）。
            const result = await (this._toolbar_settings_promise ||=
                window.__TAURI__?.core?.invoke('settings_fetch_all'));
            if (result?.settings?.docReaderShowMinimize === false) {
                minimize_btn.style.display = 'none';
            }
        } catch (_) {}
    },

    // ====== 全屏按钮 ======

    /**
     * 切换窗口系统全屏，并立即把图标/提示刷新到新状态。
     * 不吞异常：main_toggle_fullscreen 已 try/catch 并回传实际结果，
     * 这里以返回值（而非乐观假设）驱动 UI，避免图标显示成错的。
     */
    async _toggle_fullscreen() {
        const now_fullscreen = await window.main_toggle_fullscreen?.();
        this._apply_fullscreen_state(now_fullscreen === true);
    },

    /**
     * 设置面板的「显示全屏按钮」开关。默认显示（show !== false），
     * 缺省方向与 Rust 的 config_fetch_default 保持一致。
     */
    _set_fullscreen_btn_visible(show) {
        this._show_fullscreen_btn = show !== false;
        const btn = document.getElementById('drBtnFullscreen');
        if (btn) btn.style.display = this._show_fullscreen_btn ? '' : 'none';
    },

    // 启动/重开文档时从配置回填一次。异常时保持标记里的默认值（显示），
    // 与 markup 未内联 display:none 一致 —— 配置读不到不该变成"按钮不见了"。
    async _update_fullscreen_btn_visibility() {
        try {
            // 与最小化按钮共用同一个 settings_fetch_all 请求（启动期只发一次 IPC）。
            const result = await (this._toolbar_settings_promise ||=
                window.__TAURI__?.core?.invoke('settings_fetch_all'));
            this._set_fullscreen_btn_visible(result?.settings?.showFullscreenButton !== false);
        } catch (_) {
            this._set_fullscreen_btn_visible(true);
        }
    },

    /**
     * 把 isFullscreen 的真值写进按钮：图标二选一 + title/aria-label 换文案。
     * 文案必须跟着状态走 —— 图标是 16px 的角括号，用户看不出当前点了是进还是退。
     */
    _apply_fullscreen_state(is_fullscreen) {
        const fs = is_fullscreen === true;
        // 全屏时隐藏自绘标题栏：系统全屏本就不该留一条标题栏；同时把
        // --app-titlebar-h 覆盖为 0，阅读器面板/侧栏的 top 引用它，自动顶到屏幕顶端。
        // 这段必须在按钮早退之前执行——设置里隐藏全屏按钮时标题栏照样要跟着切。
        document.documentElement?.classList.toggle('is-fullscreen', fs);
        const btn = document.getElementById('drBtnFullscreen');
        if (!btn) return;
        btn.classList.toggle('is-fullscreen', fs);
        const label = is_fullscreen === true
            ? (window.i18n?.format_translate('toolbar.exitFullscreen') || '退出全屏')
            : (window.i18n?.format_translate('toolbar.fullscreen') || '全屏');
        btn.title = label;
        btn.setAttribute('aria-label', label);
        const span = btn.querySelector('span');
        if (span) span.textContent = label;
    },

    /**
     * 跟随窗口真实全屏态刷新按钮。
     *
     * 为什么没有 onFullscreenChange：Tauri v2 的 JS 侧 Window 只暴露
     * onCloseRequested / onDragDropEvent / onFocusChanged / onMoved / onResized /
     * onScaleChanged / onThemeChanged，没有全屏事件（见官方 window 命名空间文档），
     * 所以只能由 resize / focus 事件驱动去查 isFullscreen()。Windows 上进出全屏
     * 都会改变窗口尺寸并伴随焦点变化，这两个事件足以覆盖；而「系统途径退出全屏」
     * （Win+↑、任务栏右键）走的是同一套 resize 通知，因此图标不会滞留在退出态。
     *
     * 代次令牌是必须的：onResized 在拖拽窗口 / 缩放时会高频触发，isFullscreen()
     * 是跨进程 IPC，慢回包会后到并覆盖新状态 —— 表现为全屏中图标突然闪回「进入」。
     */
    _setup_fullscreen_state_sync() {
        if (this._fullscreen_sync_bound || !window.__TAURI__) return;
        const { getCurrentWindow } = window.__TAURI__.window;
        if (!getCurrentWindow) return;
        const sync = async () => {
            const token = ++this._fullscreen_sync_token;
            const is_fs = await window.main_fetch_fullscreen?.();
            // 回包期间又触发了新一轮同步 → 丢弃本次，避免图标抖动
            if (token !== this._fullscreen_sync_token) return;
            this._apply_fullscreen_state(is_fs === true);
        };
        this._fullscreen_sync_bound = true;
        // 注册失败（无 Tauri / 权限缺失）不应阻断工具栏其余按钮的绑定
        Promise.resolve()
            .then(() => getCurrentWindow().onResized(sync))
            .catch(() => {})
            .then(() => getCurrentWindow().onFocusChanged(sync))
            .catch(() => {});
        this._sync_fullscreen_state = sync;
        sync();
    },

    async _set_draw_mode(mode) {
        if (this.is_drawing) {
            this.is_drawing = false;
            this._strokeFingerId = null;
            if (this.current_stroke) {
                await this._submit_stroke();
            }
            if (this.batch_draw) {
                this.batch_draw.batch_draw_delete_all();
            }
        }

        this.draw_mode = mode;
        this._apply_pinch_mode();
        this._sync_draw_mode_buttons(mode);

        // 无原生滚动条，touch-action 仅用于控制双指手势由 touch handler 接管
        if (this._scroll_container) {
            this._scroll_container.style.touchAction = 'none';
        }

        if (mode !== 'eraser') {
            this._hide_eraser_hint();
        }
    },

    /**
     * 把 draw_mode 的选中态同步到三枚工具按钮。
     *
     * 单独成一个方法是因为它有两个入口：用户切模式（_set_draw_mode）与
     * 视图常驻切标签（_restore_tab_view 直接恢复 draw_mode，不经过
     * _set_draw_mode）。漏掉后者时按钮高亮停在另一个标签的模式上，
     * 而点击「已高亮」的按钮走的是「打开笔面板」而不是切换模式。
     */
    _sync_draw_mode_buttons(mode = this.draw_mode) {
        const move = this._el_move_btn || document.getElementById('drBtnMove');
        const comment = this._el_comment_btn || document.getElementById('drBtnComment');
        const eraser = this._el_eraser_btn || document.getElementById('drBtnEraser');

        if (move) move.classList.toggle('active', mode === 'move');
        if (comment) comment.classList.toggle('active', mode === 'comment');
        if (eraser) eraser.classList.toggle('active', mode === 'eraser');
    },

    // ====== 橡皮擦提示 ======

    _create_eraser_hint() {
        // 移除旧的橡皮擦提示（如果有）
        if (this._eraser_hint && this._eraser_hint.parentNode) {
            this._eraser_hint.parentNode.removeChild(this._eraser_hint);
        }

        // 创建文档阅读器专用的橡皮擦提示元素
        this._eraser_hint = document.createElement('div');
        this._eraser_hint.className = 'eraser-hint';
        this._eraser_hint.style.width = (window.DRAW_CONFIG?.eraserSize || 15) + 'px';
        this._eraser_hint.style.height = (window.DRAW_CONFIG?.eraserSize || 15) + 'px';
        this._scroll_container.appendChild(this._eraser_hint);
        this._eraser_hint_rect_cache = null;
    },

    _show_eraser_hint() {
        if (!this._eraser_hint) return;
        // 提示圆圈是屏幕像素，实际擦除直径 = 内容尺寸 × 当前缩放，
        // 必须乘 scale 才能与真实擦除范围一致
        const eraser_size = (window.DRAW_CONFIG?.eraserSize || 15) * (this.dr_scale || 1);
        // 定位基准固定为包含块原点；逐帧位移改走合成层 transform（不触发布局）。
        // left/top 仅在提示首次显示时写一次，热路径里不再逐帧改写。
        this._eraser_hint.style.left = '0px';
        this._eraser_hint.style.top = '0px';
        this._eraser_hint.style.width = eraser_size + 'px';
        this._eraser_hint.style.height = eraser_size + 'px';
        // 新笔画开始：定位 rect 缓存作废，下一帧重新读取一次。
        this._eraser_hint_rect_cache = null;
        this._eraser_hint.classList.add('active');
    },

    _hide_eraser_hint() {
        if (!this._eraser_hint) return;
        this._eraser_hint.classList.remove('active');
        if (this._eraser_hint_raf_id !== null) {
            cancelAnimationFrame(this._eraser_hint_raf_id);
            this._eraser_hint_raf_id = null;
        }
        this._eraser_hint_pending_pos = null;
        this._eraser_hint_rect_cache = null;
    },

    _update_eraser_hint_position(clientX, clientY) {
        if (!this._eraser_hint) return;
        // 复用同一个坐标对象：本方法是 pointermove 的热路径（120–240Hz），
        // 每个事件 new 一个对象、下一帧就丢，是纯 GC 压力。scratch 常驻，
        // pending 只在「本帧待处理」期间指向它（处理后置 null，语义不变）。
        const pos = this._eraser_hint_pos_scratch ||
            (this._eraser_hint_pos_scratch = { clientX: 0, clientY: 0 });
        pos.clientX = clientX;
        pos.clientY = clientY;
        this._eraser_hint_pending_pos = pos;
        if (this._eraser_hint_raf_id !== null) return;

        this._eraser_hint_raf_id = requestAnimationFrame(() => {
            this._eraser_hint_raf_id = null;
            const p = this._eraser_hint_pending_pos;
            if (!p) return;
            this._eraser_hint_pending_pos = null;

            // ===== 读阶段：所有 DOM 读取必须在任何样式写入之前完成 =====
            // 尺寸：内容尺寸 × 当前缩放（与实际擦除直径一致）
            const eraser_size = (this.cached_draw_line_width || window.DRAW_CONFIG?.eraserSize || 15)
                * (this.dr_scale || 1);

            // 定位：以提示元素的真实包含块（offsetParent，即面板）为基准。
            // 之前减容器矩形，但容器无 position、不构成包含块，
            // 容器在面板内的 padding 会造成恒定 ~16px 偏移。
            // 基准 rect 在一次擦除笔画内不变（show/hide 与几何变化时失效），
            // 整段拖拽只读一次；关键是先读再写 width/height，否则每帧都会为
            // 刚写进去的宽高触发一次强制同步布局（Forced Synchronous Layout）。
            if (!this._eraser_hint_rect_cache) {
                const op = this._eraser_hint.offsetParent;
                if (op) {
                    const opr = op.getBoundingClientRect();
                    this._eraser_hint_rect_cache = { left: opr.left, top: opr.top };
                } else if (this._scroll_container) {
                    if (!this._cached_container_rect) this._ensure_container_rect();
                    this._eraser_hint_rect_cache = {
                        left: this._cached_container_rect.left,
                        top: this._cached_container_rect.top
                    };
                }
            }
            const base = this._eraser_hint_rect_cache;
            if (!base) return;
            const x = p.clientX - base.left;
            const y = p.clientY - base.top;

            // ===== 写阶段：全部集中在读之后，位移走合成层 transform =====
            // left/top 保持在 show 时写下的 0；translate3d 承担逐帧位移（GPU 合成，
            // 不触发布局/重绘），末尾的 translate(-50%,-50%) 仍让圆圈居中于指针。
            // 宽高只在缩放真的变化时写：同值赋值也会给元素打上布局失效标记，
            // 而擦除拖拽的每一帧都会进到这里。
            const hint = this._eraser_hint;
            const size_px = eraser_size + 'px';
            if (hint.style.width !== size_px) hint.style.width = size_px;
            if (hint.style.height !== size_px) hint.style.height = size_px;
            hint.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
        });
    },

    // ====== 页面侧边栏 ======

    /**
     * 实测工具栏上沿，写入 --dr-toolbar-band，供 .dr-page-sidebar 的 bottom 使用。
     *
     * 为什么必须实测而不能写死：工具栏与页面侧边栏同在右下角，侧边栏必须停在
     * 工具栏上沿之上，否则整块压住工具栏。工具栏高度不是常量 ——
     * 按钮 min-height:40px + padding:8px + 图标与文字，含标签约 63px，
     * 隐藏文字（.hide-text）时约 54px。两个模式差 9px，写死必有一个错。
     *
     * band 定义为「视口底部到工具栏上沿的距离 + 10px 间距」，侧边栏再叠自己的
     * 10px 下留白。工具栏未挂载 / 已隐藏时退回兜底值（此时侧边栏本就不该显示）。
     */
    _sync_sidebar_toolbar_band() {
        const GAP = 10;
        const FALLBACK = 64;
        let band = FALLBACK;
        const toolbar = document.getElementById('drToolbar');
        if (toolbar && toolbar.isConnected) {
            const cs = getComputedStyle(toolbar);
            const hidden = cs.display === 'none' || cs.visibility === 'hidden';
            if (!hidden) {
                const rect = toolbar.getBoundingClientRect();
                // rect.height > 0 是必要的：display 之外的隐藏方式（父级 display:none、
                // 面板 transform 移出视口）会让 getBoundingClientRect 返回全 0，
                // 那样算出的 band 会退化成「贴到视口底部」，正好复现要修的遮挡。
                if (rect.height > 0 && rect.top < window.innerHeight) {
                    band = Math.max(GAP, Math.round(window.innerHeight - rect.top + GAP));
                }
            }
        }
        document.documentElement.style.setProperty('--dr-toolbar-band', band + 'px');
        return band;
    },

    // ====== 页面旋转 ======

    /**
     * 阅读器内确认弹窗（确定 / 取消），返回 Promise<boolean>。
     *
     * 为什么不用 settings_show_confirm：它被模块作用域关在 settings.js 里，
     * 而设置面板是懒加载的 —— 阅读器不能依赖一个「可能还没被注入」的模块。
     *
     * @param {string} title
     * @param {string} message
     * @returns {Promise<boolean>}
     */
    _show_reader_confirm(title, message) {
        return new Promise((resolve) => {
            // 已有弹窗在飞：先把它按「取消」结算掉。
            // 只 remove 元素而不结算，会让上一个 Promise 永远 pending ——
            // 而旋转入口在菜单里连点两下就会走到这里，调用方会一直 await 悬着。
            if (this._reader_confirm_settle) {
                this._reader_confirm_settle(false);
            }
            const overlay = document.createElement('div');
            const t = (k, fb) => window.i18n?.format_translate(k) || fb;
            overlay.id = 'drReaderConfirm';
            overlay.className = 'dr-reader-confirm-overlay';
            // title/message 走 textContent 逐个赋值，不拼 innerHTML：
            // 文案含文档名/页数等动态内容，拼字符串等于给 XSS 开口子。
            const box = document.createElement('div');
            box.className = 'dr-reader-confirm';
            const h = document.createElement('div');
            h.className = 'dr-reader-confirm-title';
            h.textContent = title;
            const m = document.createElement('div');
            m.className = 'dr-reader-confirm-message';
            m.textContent = message;
            const row = document.createElement('div');
            row.className = 'dr-reader-confirm-buttons';
            const cancel = document.createElement('button');
            cancel.className = 'dr-reader-confirm-btn';
            cancel.type = 'button';
            cancel.textContent = t('common.cancel', '取消');
            const ok = document.createElement('button');
            ok.className = 'dr-reader-confirm-btn dr-reader-confirm-btn-danger';
            ok.type = 'button';
            ok.textContent = t('common.confirm', '确定');
            row.appendChild(cancel);
            row.appendChild(ok);
            box.appendChild(h);
            box.appendChild(m);
            box.appendChild(row);
            overlay.appendChild(box);
            document.body.appendChild(overlay);

            let done = false;
            const finish = (v) => {
                if (done) return;      // 三个出口（取消/确定/点遮罩）只能结算一次
                done = true;
                this._reader_confirm_settle = null;
                overlay.remove();
                document.removeEventListener('keydown', on_key);
                resolve(v);
            };
            this._reader_confirm_settle = finish;
            cancel.addEventListener('click', () => finish(false));
            ok.addEventListener('click', () => finish(true));
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) finish(false);   // 点遮罩 = 取消
            });
            const on_key = (e) => {
                if (e.key === 'Escape') { finish(false); return; }
                if (e.key === 'Enter') { finish(true); }
            };
            document.addEventListener('keydown', on_key);
            // 兜底：弹窗期间若元素被外部移除（阅读器关闭等），Promise 不能悬挂。
            // 阅读器关闭时同样结算：弹窗留在 body 上时这个轮询会永久持有
            // finish/overlay 并每 400ms 空转一次（关闭不经过本方法的任何出口）。
            const iv = setInterval(() => {
                if (!overlay.isConnected) {
                    clearInterval(iv);
                    finish(false);
                } else if (this.is_open === false) {
                    clearInterval(iv);
                    finish(false);
                }
            }, 400);
        });
    },

    // ====== 按钮状态 ======

    _update_button_status() {
        const btn = this._el_undo_btn || document.getElementById('drBtnUndo');
        if (btn) btn.disabled = !history_validate_undo();
        const redo_btn = this._el_redo_btn || document.getElementById('drBtnRedo');
        if (redo_btn) redo_btn.disabled = !history_validate_redo();
    },
};

export function install_toolbar(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, toolbar_methods);
}
