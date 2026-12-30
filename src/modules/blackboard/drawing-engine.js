/**
 * ViewPDF 公共绘制引擎
 * 封装笔画生命周期、batch_draw 集成、橡皮擦、历史管理
 * 通过 CoordinateProvider 抽象与具体坐标系解耦
 *
 * CoordinateProvider 接口:
 *   get_rect()              -> { left, top }      绘制区域的屏幕 bounding rect
 *   get_scale()             -> number              当前缩放比
 *   get_origin()            -> { x, y }            画布平移偏移
 *   set_origin(x, y)        -> void                设置画布平移偏移（move 模式用）
 *   get_stroke_history()    -> Array               笔画历史引用
 *   get_eraser_hint_rect()  -> { left, top }       橡皮擦提示定位用 rect（可选）
 *   on_stroke_finalized(stroke, bounds?) -> void   笔画提交回调
 *   render_all_strokes(bounds?)          -> void   全量/局部重绘
 */

import {
    history_execute_command,
    history_init_manager,
    history_validate_undo,
    history_validate_redo,
    history_handle_undo,
    history_handle_redo,
    history_handle_state_change,
    DrawCommand,
    ClearCommand,
    history_state
} from '../history.js';

export class DrawingEngine {
    /**
     * @param {Object} coord - CoordinateProvider
     */
    constructor(coord) {
        this.coord = coord;

        // 绘制模式
        this.draw_mode = 'move'; // 'move' | 'comment' | 'eraser'

        // 当前笔画状态
        this.is_drawing = false;
        this.current_stroke = null;
        // 笔画归属指针：只有按下时的那根手指能续画/收笔。
        // 第二指（掌托/误触）的 move/up 不得写进同一笔画或提前收笔。
        this._stroke_pointer_id = null;
        this._stroke_started_at = 0;
        this._move_pointer_id = null;
        this.last_x = 0;
        this.last_y = 0;
        this.cached_draw_type = null;
        this.cached_draw_color = null;
        this.cached_draw_line_width = null;
        this.current_pressure = 0.5;
        this.current_line_width = 5;
        this.last_line_width = 5;

        // 缓存鼠标/触摸位置的 rect（减少 getBoundingClientRect 调用）
        this.draw_canvas_rect = null;

        // batch_draw
        this.batch_draw = null;

        // 面板过渡标记：过渡中禁止绘制（防止坐标偏移）
        this._painting_allowed = false;

        // 保存的历史快照（用于隔离）
        this.saved_history_state = null;

        // 橡皮擦提示
        this._eraser_hint = null;
        this._eraser_hint_raf_id = null;
        // 待写位置复用两个字段：同一 rAF 内只保留最后一个事件的位置，
        // 不再每个 move 事件分配一个 {clientX, clientY} 对象
        this._eraser_hint_pending_x = null;
        this._eraser_hint_pending_y = 0;
        // 最近一次写进 style 的提示直径：width/height 是布局属性，只在变化时写
        this._eraser_hint_last_size = null;
        // 提示定位基准 rect：一次擦除笔画内不变，show/hide 时失效。
        // 逐帧只读一次且在写样式之前读，避免 read→write 交替触发强制同步布局。
        this._eraser_hint_rect_cache = null;
    }

    /**
     * 设置为可绘制状态（面板过渡完成后调用，修复坐标偏移 bug）
     */
    set_painting_allowed(allowed) {
        this._painting_allowed = allowed;
    }

    // ====== 初始化 ======

    init_batch_draw(overlay_canvas, screenW, screenH) {
        this.batch_draw = new window.RealtimeBatchDrawManager();
        // 黑板为多页架构：禁止回退到主画布渲染器，防止擦除误伤主画布笔迹
        this.batch_draw.fallbackToMain = false;
        // 统一经 OverlayManager 注入已有 canvas：完成「创建 2D 上下文 + 登记展示
        // 尺寸 + 按控制器计算覆盖层 DPR + 落地像素/CSS 尺寸 + imageSmoothingEnabled」。
        // 变换锚点由调用方通过 overlay.set_rect_anchor 注入（见 blackboard.js），
        // 覆盖层自身的 sync_transform 即最终实现，此处不得再覆盖该方法。
        this.batch_draw.overlay.attach(overlay_canvas, null, screenW, screenH);

        if (window.DRAW_CONFIG?.frameRateMode) {
            this.batch_draw.batch_draw_update_frame_rate(window.DRAW_CONFIG.frameRateMode);
        }
    }

    // 预览层变换同步不再在此重写实现：OverlayManager.sync_transform 已是
    // 唯一实现，其取数来源是 blackboard 通过 set_transform_provider 注入的
    // 「bb_wrapper 实时 gBCR + 当前缩放」——与本文件原覆盖版逐项等价
    // （coord.get_rect() 即 bb_wrapper.getBoundingClientRect()，
    //   coord.get_scale() 即 bb_state.scale）。
    // 保留两份的代价是：覆盖层新增能力（比如新的变换锚定策略）时
    // 黑板会静默继续走老路径，正是此前"预览偏移 ~112px"那类问题的温床。

    init_history(on_state_change) {
        history_init_manager({ on_state_change });
    }

    /** 保存全局历史快照并创建隔离历史 */
    push_history_isolate(on_state_change) {
        // 已有未 pop 的隔离快照时拒绝覆盖：再存一次会把"真正的全局历史"
        // 换成黑板自己的隔离历史，close() 恢复时就把黑板栈写进了主程序
        // —— 表现为主程序撤销历史永久丢失。
        if (this.saved_history_state) {
            console.warn('[drawing-engine] 历史隔离快照已存在，忽略重复 push_history_isolate');
            return;
        }
        window.__HISTORY_ISOLATED = true;
        this.saved_history_state = {
            undo_list: [...history_state.undo_list],
            redo_list: [...history_state.redo_list],
            on_state_change: history_state.on_state_change
        };
        this.init_history(on_state_change);
    }

    /** 恢复全局历史 */
    pop_history_isolate() {
        window.__HISTORY_ISOLATED = false;
        if (this.saved_history_state) {
            history_state.undo_list = this.saved_history_state.undo_list;
            history_state.redo_list = this.saved_history_state.redo_list;
            history_state.on_state_change = this.saved_history_state.on_state_change;
            this.saved_history_state = null;
            history_handle_state_change();
        }
    }

    // ====== 工具方法 ======

    _fetch_safe_scale() {
        return Math.max(0.001, this.coord.get_scale() || 1);
    }

    _get_canvas_rect() {
        return this.coord.get_rect();
    }

    // ====== 设置绘制模式 ======

    set_draw_mode(mode) {
        this.draw_mode = mode;
    }

    // ====== 笔画生命周期 ======

    _start_stroke(type) {
        const DRAW_CONFIG = window.DRAW_CONFIG || {};
        const inv_scale = 1 / this._fetch_safe_scale();
        const baseEraserSize = DRAW_CONFIG.eraserSize * inv_scale;
        this.current_stroke = {
            type: type,
            points: [],
            color: type === 'draw' ? DRAW_CONFIG.penColor : '#000000',
            lineWidth: type === 'draw' ? DRAW_CONFIG.penWidth * inv_scale : baseEraserSize,
            eraserSize: baseEraserSize,
            eraserSizeRaw: DRAW_CONFIG.eraserSize,

            scale: this.coord.get_scale() || 1,
            bounds: {
                minX: Infinity, minY: Infinity,
                maxX: -Infinity, maxY: -Infinity
            },
            variableWidths: []
        };

        this.current_pressure = 0.5;
        this.current_line_width = DRAW_CONFIG.penWidth * inv_scale;
        this.last_line_width = DRAW_CONFIG.penWidth * inv_scale;

        this.cached_draw_type = type;
        this.cached_draw_color = type === 'draw' ? DRAW_CONFIG.penColor : '#000000';
        const currentScale = this._fetch_safe_scale();
        this.cached_draw_line_width = type === 'draw' ? DRAW_CONFIG.penWidth / currentScale : DRAW_CONFIG.eraserSize / currentScale;

        if (this.batch_draw) {
            this.batch_draw.batch_draw_init_start();
        }
    }

    _save_stroke_point(from_x, from_y, to_x, to_y, pressure) {
        const stroke = this.current_stroke;
        if (!stroke) return;

        const bounds = stroke.bounds;
        if (from_x < bounds.minX) bounds.minX = from_x;
        if (to_x < bounds.minX) bounds.minX = to_x;
        if (from_y < bounds.minY) bounds.minY = from_y;
        if (to_y < bounds.minY) bounds.minY = to_y;
        if (from_x > bounds.maxX) bounds.maxX = from_x;
        if (to_x > bounds.maxX) bounds.maxX = to_x;
        if (from_y > bounds.maxY) bounds.maxY = from_y;
        if (to_y > bounds.maxY) bounds.maxY = to_y;

        let currentWidth = stroke.lineWidth;

        if (stroke.type === 'draw') {
            this.current_pressure = pressure;
            this.last_line_width = this.current_line_width;
            currentWidth = stroke.lineWidth * (0.9 + pressure * 0.2);
            this.current_line_width = currentWidth;
        }
        // cached_draw_line_width 是「整笔不变」的量（缩放已在 _start_stroke 锁存，
        // 捏合会先取消笔画），不在此逐点重算：每点一次 _fetch_safe_scale() 只是
        // 属性读取 + 分支 + 除法，却发生在 120–240Hz 的书写热路径上。

        stroke.variableWidths.push(currentWidth);
        stroke.points.push({
            fromX: from_x, fromY: from_y,
            toX: to_x, toY: to_y
        });
    }

    async _submit_stroke() {
        // 先认领再 await：history_execute_command 期间可能已有新笔画起手
        // （抬笔时 is_drawing 已置 false），若继续按 this.current_stroke 收尾，
        // 就会把新笔画当旧笔画提交、再把它清掉。认领后旧提交只碰旧对象。
        const stroke = this.current_stroke;
        this.current_stroke = null;
        try {
            if (stroke && stroke.points.length > 0) {
                if (this.batch_draw) {
                    // 停顿必须在 flush 之前量（见 batch_draw_apply_real_feel_tail）
                    const tail_pause = performance.now() - (this.batch_draw._last_point_time || 0);
                    this.batch_draw.batch_draw_handle_flush();
                    // 真实笔感：收笔包络必须赶在下面接管 _storedWidths 之前
                    this.batch_draw.batch_draw_apply_real_feel_tail?.(tail_pause);
                    const penMode = window.get_pen_effect_mode ? window.get_pen_effect_mode() : 'off';
                    // 真实笔感开启时不再叠 limited 模式的尾部重算（双重收缩）
                    if (penMode === 'limited' && !this.batch_draw._realFeelState
                        && this.batch_draw._storedWidths.length > 0) {
                        const baseW = stroke.lineWidth || 5;
                        this.batch_draw._apply_speed_taper(this.batch_draw._storedWidths, stroke.points, baseW);
                    }
                    const stored_widths = this.batch_draw._storedWidths;
                    if (stored_widths &&
                        stored_widths.length === stroke.points.length) {
                        // _storedWidths 在 batch_draw_handle_end() 里整体换成新数组
                        // （不是原地清空），此后不会再被写入，直接接管即可；
                        // 再复制一份只会让同一组宽度长期驻留两份内存。
                        stroke.storedWidths = stored_widths;
                    } else if (window.DRAW_CONFIG?.penRealFeelEnabled && stored_widths?.length) {
                        console.warn('[真实笔感] storedWidths 与 points 长度不一致，成品回退压力宽度',
                            stored_widths.length, stroke.points.length);
                    }

                    // 预计算最大渲染宽度：tile-renderer.add_stroke 命中测试用，避免全量扫描宽度数组
                    {
                        const widthsForMax = (stroke.storedWidths && stroke.storedWidths.length === stroke.points.length)
                            ? stroke.storedWidths
                            : (stroke.variableWidths && stroke.variableWidths.length === stroke.points.length ? stroke.variableWidths : null);
                        let maxRenderWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
                        if (widthsForMax) {
                            for (let i = 0; i < widthsForMax.length; i++) {
                                const w = widthsForMax[i];
                                if (w > maxRenderWidth) maxRenderWidth = w;
                            }
                        }
                        stroke.maxRenderWidth = maxRenderWidth;
                    }
                }

                const stroke_history = this.coord.get_stroke_history();
                if (stroke_history) {
                    const hw = Math.max(
                        stroke.lineWidth || 5,
                        stroke.eraserSize || 5
                    ) / 2;
                    const raw = stroke.bounds;
                    const stroke_bounds = raw ? {
                        minX: raw.minX - hw, minY: raw.minY - hw,
                        maxX: raw.maxX + hw, maxY: raw.maxY + hw
                    } : null;
                    const cmd = new DrawCommand({
                        stroke,
                        strokeHistoryRef: stroke_history,
                        redrawFn: () => this.coord.render_all_strokes(stroke_bounds)
                    });
                    await history_execute_command(cmd, false);

                    // 通知消费者笔画已提交
                    this.coord.on_stroke_finalized?.(stroke, stroke_bounds);
                }
            }
        } finally {
            // 异常安全：历史命令抛错时也必须收掉预览与批绘状态。
            // 若已有新笔画认领 batch_draw（current_stroke 非空），不能替它收尾。
            if (this.batch_draw && this.current_stroke === null) {
                await this.batch_draw.batch_draw_handle_end();
                this.batch_draw.batch_draw_delete_all();
            }
        }
    }

    // ====== 撤销 & 清空 ======

    async handle_undo() {
        if (history_validate_undo() && !this.is_drawing) {
            try {
                await history_handle_undo();
            } catch (err) {
                // 命令 undo 内部抛错时栈已自行回滚，这里只保证画布与栈重新对齐
                console.error('[drawing-engine] 撤销失败:', err);
            }
            await this.coord.render_all_strokes();
        }
    }

    async handle_redo() {
        if (history_validate_redo() && !this.is_drawing) {
            try {
                await history_handle_redo();
            } catch (err) {
                console.error('[drawing-engine] 重做失败:', err);
            }
            await this.coord.render_all_strokes();
        }
    }

    async handle_clear(strokeHistoryRef) {
        if (this.is_drawing) return;
        if (!strokeHistoryRef || strokeHistoryRef.length === 0) return;

        const cmd = new ClearCommand({
            savedStrokeHistory: [...strokeHistoryRef],
            savedBaseImageURL: null,
            strokeHistoryRef: strokeHistoryRef,
            baseImageURLRef: {
                get value() { return null; },
                set value(v) {}
            },
            baseImageObjRef: {
                get value() { return null; },
                set value(v) {}
            },
            redrawFn: () => this.coord.render_all_strokes(),
            loadBaseImageFn: () => Promise.resolve()
        });
        await history_execute_command(cmd, false);
        await this.coord.render_all_strokes();
    }

    // ====== 事件处理器 ======

    // --- PointerEvent ---

    handle_pointer_down(e) {
        e.preventDefault();
        if (!this._painting_allowed) return;
        this.draw_canvas_rect = this._get_canvas_rect();
        if (!this.draw_canvas_rect) return;

        const pid = e.pointerId !== undefined ? e.pointerId : null;
        // 已有笔画/平移在手：另一根指针（第二指）不得接管
        if (this.is_drawing && this._stroke_pointer_id !== null && pid !== null &&
            pid !== this._stroke_pointer_id) return;
        if (this._move_state && this._move_pointer_id !== null && pid !== null &&
            pid !== this._move_pointer_id) return;

        const inv = 1 / this._fetch_safe_scale();

        if (this.draw_mode === 'move') {
            const s_origin = this.coord.get_origin();
            this._move_pointer_id = pid;
            this._move_state = {
                start_x: e.clientX - (s_origin?.x || 0),
                start_y: e.clientY - (s_origin?.y || 0)
            };
        } else if (this.draw_mode === 'comment' || this.draw_mode === 'eraser') {
            this.is_drawing = true;
            this._stroke_pointer_id = pid;
            this._stroke_started_at = performance.now();
            this.last_x = (e.clientX - this.draw_canvas_rect.left) * inv;
            this.last_y = (e.clientY - this.draw_canvas_rect.top) * inv;
            this._start_stroke(this.draw_mode === 'comment' ? 'draw' : 'erase');
            if (this.draw_mode === 'eraser') {
                this._show_eraser_hint();
                this._update_eraser_hint_position(e.clientX, e.clientY);
            }
        }
    }

    /** 事件是否属于当前笔画/平移的归属指针（mouse 事件没有 pointerId，视为属于） */
    _owns_pointer(e) {
        if (e.pointerId === undefined) return true;
        if (this.is_drawing && this._stroke_pointer_id !== null) {
            return e.pointerId === this._stroke_pointer_id;
        }
        if (this._move_state && this._move_pointer_id !== null) {
            return e.pointerId === this._move_pointer_id;
        }
        return true;
    }

    handle_pointer_move(e) {
        e.preventDefault();
        if (!this._painting_allowed) return;
        if (!this._owns_pointer(e)) return;

        if (this.draw_mode === 'eraser' && this.is_drawing) {
            this._update_eraser_hint_position(e.clientX, e.clientY);
        }

        if (this._move_state) {
            const origin = this.coord.get_origin();
            const new_x = e.clientX - this._move_state.start_x;
            const new_y = e.clientY - this._move_state.start_y;
            if (origin.x !== new_x || origin.y !== new_y) {
                this.coord.set_origin?.(new_x, new_y);
            }
            return;
        }

        if (!this.is_drawing || !this.draw_canvas_rect) return;

        const inv = 1 / this._fetch_safe_scale();
        const x = (e.clientX - this.draw_canvas_rect.left) * inv;
        const y = (e.clientY - this.draw_canvas_rect.top) * inv;
        const dx = x - this.last_x;
        const dy = y - this.last_y;

        if (dx * dx + dy * dy > 1) {
            this._save_stroke_point(this.last_x, this.last_y, x, y, e.pressure || 0.5);
            if (this.batch_draw) {
                this.batch_draw.batch_draw_create_command(
                    this.cached_draw_type,
                    this.last_x, this.last_y,
                    x, y,
                    this.cached_draw_color,
                    this.cached_draw_line_width,
                    e.pressure || 0.5
                );
            }
            this.last_x = x;
            this.last_y = y;
        }
    }

    async handle_pointer_up(e) {
        if (!this._owns_pointer(e)) return;
        if (this._move_state) {
            this._move_state = null;
            this._move_pointer_id = null;
            return;
        }
        if (!this.is_drawing) return;
        this.is_drawing = false;
        this._stroke_pointer_id = null;
        this.draw_canvas_rect = null;
        if (this.draw_mode === 'eraser') this._hide_eraser_hint();
        await this._submit_stroke();
    }

    // --- MouseEvent fallback ---

    handle_mouse_down(e) {
        this.handle_pointer_down(Object.assign(e, { pressure: 0.5 }));
    }

    handle_mouse_move(e) {
        e.preventDefault();
        if (!this._painting_allowed) return;
        if (this.draw_mode === 'eraser' && this.is_drawing) {
            this._update_eraser_hint_position(e.clientX, e.clientY);
        }
        if (this._move_state) {
            const origin = this.coord.get_origin();
            const new_x = e.clientX - this._move_state.start_x;
            const new_y = e.clientY - this._move_state.start_y;
            if (origin.x !== new_x || origin.y !== new_y) {
                this.coord.set_origin?.(new_x, new_y);
            }
            return;
        }
        if (!this.is_drawing || !this.draw_canvas_rect) return;
        const inv = 1 / this._fetch_safe_scale();
        const x = (e.clientX - this.draw_canvas_rect.left) * inv;
        const y = (e.clientY - this.draw_canvas_rect.top) * inv;
        const dx = x - this.last_x;
        const dy = y - this.last_y;
        if (dx * dx + dy * dy > 1) {
            this._save_stroke_point(this.last_x, this.last_y, x, y, 0.5);
            if (this.batch_draw) {
                this.batch_draw.batch_draw_create_command(
                    this.cached_draw_type,
                    this.last_x, this.last_y,
                    x, y,
                    this.cached_draw_color,
                    this.cached_draw_line_width,
                    0.5
                );
            }
            this.last_x = x;
            this.last_y = y;
        }
    }

    /** 为消费者提供的单指绘制处理（用于 touch 事件） */
    _handle_single_touch_draw(touch) {
        if (!this._painting_allowed || !this.draw_canvas_rect) return;
        const inv = 1 / this._fetch_safe_scale();
        const x = (touch.clientX - this.draw_canvas_rect.left) * inv;
        const y = (touch.clientY - this.draw_canvas_rect.top) * inv;
        const pressure = (touch.force > 0) ? touch.force : 0.5;
        const dx = x - this.last_x;
        const dy = y - this.last_y;
        if (dx * dx + dy * dy > 1) {
            this._save_stroke_point(this.last_x, this.last_y, x, y, pressure);
            if (this.batch_draw) {
                this.batch_draw.batch_draw_create_command(
                    this.cached_draw_type,
                    this.last_x, this.last_y,
                    x, y,
                    this.cached_draw_color,
                    this.cached_draw_line_width,
                    pressure
                );
            }
            this.last_x = x;
            this.last_y = y;
        }
    }

    // ====== 橡皮擦提示 ======

    init_eraser_hint(container) {
        this._eraser_hint = document.createElement('div');
        this._eraser_hint.className = 'eraser-hint';
        this._eraser_hint.style.width = (window.DRAW_CONFIG?.eraserSize || 15) + 'px';
        this._eraser_hint.style.height = (window.DRAW_CONFIG?.eraserSize || 15) + 'px';
        container.appendChild(this._eraser_hint);
    }

    _show_eraser_hint() {
        if (!this._eraser_hint) return;
        // 定位基准固定为包含块原点；逐帧位移改走合成层 transform（不触发布局）。
        // left/top 仅在提示首次显示时写一次，热路径里不再逐帧改写。
        this._eraser_hint.style.left = '0px';
        this._eraser_hint.style.top = '0px';
        // 新笔画开始：定位 rect 缓存作废，下一帧重新读取一次。
        this._eraser_hint_rect_cache = null;
        this._eraser_hint_last_size = null;
        this._eraser_hint.classList.add('active');
    }

    _hide_eraser_hint() {
        if (!this._eraser_hint) return;
        this._eraser_hint.classList.remove('active');
        if (this._eraser_hint_raf_id !== null) {
            cancelAnimationFrame(this._eraser_hint_raf_id);
            this._eraser_hint_raf_id = null;
        }
        this._eraser_hint_pending_x = null;
        this._eraser_hint_pending_y = 0;
        this._eraser_hint_rect_cache = null;
    }

    _update_eraser_hint_position(clientX, clientY) {
        if (!this._eraser_hint) return;
        this._eraser_hint_pending_x = clientX;
        this._eraser_hint_pending_y = clientY;
        if (this._eraser_hint_raf_id !== null) return;

        this._eraser_hint_raf_id = requestAnimationFrame(() => {
            this._eraser_hint_raf_id = null;
            const clientX = this._eraser_hint_pending_x;
            const clientY = this._eraser_hint_pending_y;
            if (clientX === null) return;
            this._eraser_hint_pending_x = null;
            this._eraser_hint_pending_y = 0;

            // ===== 读阶段：所有 DOM 读取必须在任何样式写入之前完成 =====
            const scale = this._fetch_safe_scale();
            const eraser_size = (this.cached_draw_line_width
                || window.DRAW_CONFIG?.eraserSize || 15) * scale;

            // 定位 rect 在一次擦除笔画内不变（show/hide 时失效），整段拖拽只读一次。
            // 关键：先读 rect 再写 width/height —— 反过来会为「刚写进去的宽高」
            // 触发一次强制同步布局（Forced Synchronous Layout），每帧一次卡顿。
            if (!this._eraser_hint_rect_cache) {
                this._eraser_hint_rect_cache = this.coord.get_eraser_hint_rect
                    ? this.coord.get_eraser_hint_rect()
                    : this._get_canvas_rect();
            }
            const rect = this._eraser_hint_rect_cache;
            if (!rect) return;

            const x = clientX - rect.left;
            const y = clientY - rect.top;

            // ===== 写阶段：全部集中在读之后，位移走合成层 transform =====
            // left/top 保持在 show 时写下的 0；translate3d 承担逐帧位移（GPU 合成，
            // 不触发布局/重绘），末尾的 translate(-50%,-50%) 仍让圆圈居中于指针。
            const hint = this._eraser_hint;
            // width/height 是布局属性：一笔之内擦除尺寸不变，只在真正变化时写，
            // 否则每帧写尺寸会抵消位移走合成层的收益（重新布局 + 重绘）。
            if (eraser_size !== this._eraser_hint_last_size) {
                this._eraser_hint_last_size = eraser_size;
                hint.style.width = eraser_size + 'px';
                hint.style.height = eraser_size + 'px';
            }
            hint.style.transform = `translate3d(${x}px, ${y}px, 0) translate(-50%, -50%)`;
        });
    }

    /**
     * 外部切换橡皮擦尺寸后立即刷新提示大小和缓存。
     * 由 main.js 的 main_set_tool_size（唯一粗细入口）在改值后调用。
     */
    refresh_eraser_hint_size() {
        if (!this._eraser_hint) return;
        const size = window.DRAW_CONFIG?.eraserSize || 15;
        // 与 _start_stroke 保持同一单位（内容坐标）：_update_eraser_hint_position
        // 会乘回 scale 得到屏幕直径。直接写屏幕单位的 size，会让缩放态下改预设后
        // 提示圈变成实际擦除直径的 scale 倍（起笔会重算缓存，擦除宽度本身不受影响）。
        this.cached_draw_line_width = size / this._fetch_safe_scale();
        this._eraser_hint.style.width = size + 'px';
        this._eraser_hint.style.height = size + 'px';
        this._eraser_hint_last_size = size;
    }

    // ====== 手掌擦除 ======

    // ====== 清理 ======

    destroy() {
        if (this._eraser_hint_raf_id !== null) {
            cancelAnimationFrame(this._eraser_hint_raf_id);
            this._eraser_hint_raf_id = null;
        }
        if (this._eraser_hint?.parentNode) {
            this._eraser_hint.parentNode.removeChild(this._eraser_hint);
        }
        this._eraser_hint = null;
        this._eraser_hint_pending_x = null;
        this._eraser_hint_pending_y = 0;
        this._eraser_hint_last_size = null;
        this._eraser_hint_rect_cache = null;
        // 笔画/平移归属状态清零：残留引用会让已销毁的引擎继续占着一整笔点集，
        // 也会让下一次起手被当作「第二指」
        this.is_drawing = false;
        this.current_stroke = null;
        this._stroke_pointer_id = null;
        this._move_state = null;
        this._move_pointer_id = null;
        this.draw_canvas_rect = null;
        // 覆盖层像素释放 + DOM 摘除统一走 OverlayManager.destroy；
        // 直接置 null 只是丢引用，backing store 要等 GC，长会话反复开关会驻留显存
        this.batch_draw?.overlay?.destroy();
        this.batch_draw = null;
        this.coord = null;
    }
}
