/**
 * 文档阅读器 · 事件绑定、键盘、笔画起手/采样/提交
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_input()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { InputSource, PinchZoomSourceV2, ZoomWallDamper, PINCH_IGNORE_NEW_FINGER_AFTER_MS } from '../../gesture/index.js';
import { history_execute_command, DrawCommand } from '../../history.js';

const input_methods = {
    // ====== 绘制事件 ======

    _setup_events() {
        if (!this._scroll_container) return;
        // 已绑定就复用：视图常驻切标签、或 open 被中途关闭后重开，都会在
        // 不经过 close() 的情况下再次走到这里。重复创建会让每个事件被两份
        // handler 处理（pinch 增量应用两次），旧输入源也再没人 detach。
        if (this._input_source) return;

        const input = new InputSource(this._scroll_container);
        this._input_source = input;
        input.attach();

        // ====== 输入事件（绘制、手掌擦除、拖拽平移） ======
        input.on('inputDown', async (ev) => {
            if (!this.is_open) return;
            // 快进并取消所有延后的惯性收尾 / transform 排队，否则起笔后画布
            // 还在动，笔迹按旧 rect 折算后整体错位，且重活压在书写帧上卡顿。
            this._dr_snap_deferred_motion();

            // 起笔即收纳笔工具面板（选色框/橡皮框）：
            // pointerdown 被 preventDefault 后不产生兼容 mousedown，
            // 面板的"点击外部关闭"在触屏/手写笔下不会触发
            window.main_hide_pen_control_panel?.();

            // 缩放中不处理任何状态切换，直到手势结束重置
            if (this.dr_is_scaling) return;

            // 多指：除本次手势内已被忽略的误触手指外，其余在屏手指都要让路
            // （后续手指留给 PinchZoomSourceV2）。
            if (input.activeCount > 1) {
                const others = [];
                for (const e of input.activeEvents) {
                    if (e.id !== ev.id && !this._ignoredFingerIds.has(e.id)) others.push(e);
                }
                // 起笔已超过 100ms：新落下的手指是掌托/误触，本轮手势内忽略它。
                // 必须在 PinchZoomSourceV2 的 inputDown 之前标记（本 handler 先注册），
                // 它的 pointerFilter 才来得及把这根手指排除出 pinch 配对。
                if (this.is_drawing &&
                    performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS) {
                    this._ignoredFingerIds.add(ev.id);
                }
                if (others.length > 0) return;
            }

            // 页面选择。**命中页面才切页，未命中不 return** —— 页面以外要落到
            // 下面的平移分支去。旧实现在这里 `if (!target) return;`，于是纸张
            // 以外的灰色留白既不切页也不平移，拖上去一点反应都没有。
            const target = ev.originEvent?.target?.closest?.('.doc-reader-page');
            if (target) {
                const page_index = parseInt(target.dataset.page);
                if (isNaN(page_index)) return;

                const page_data = this.page_manager.pages_list[page_index];
                if (!page_data?.is_tiles_initialized) {
                    this._on_page_visible(page_index);
                    // 手势静默窗口/错峰排空中，上面的调用可能只把本页送进了延后
                    // 队列而没有真正建瓦片。落笔前瓦片必须就位（单页同步成本
                    // 可接受，且仅发生在与滚动窗口竞态的罕见时刻）：
                    if (page_data && !page_data.is_tiles_initialized) {
                        this._dr_tile_init_queue.delete(page_index);
                        this._resize_page_layout(page_index, this._get_page_base_width());
                        this._init_page_tiles(page_index);
                        this._update_overlay_size(page_index);
                    }
                }

                this.active_page_index = page_index;
                // 只有页码真的变了才刷新指示器/按钮：switch_page 返回是否变化。
                // 同页落笔是批注的常态，而 _update_page_indicator 会连带扫一遍
                // 侧边栏条目、排预取、排保存 —— 每次落笔白做一遍。
                if (this.page_manager.switch_page(page_index)) {
                    this._update_page_indicator();
                    this._sync_page_buttons();
                }
            }

            // 拖拽平移（move 模式）
            if (this.draw_mode === 'move') {
                this._dr_begin_pan(ev);
                return;
            }

            // 纸张以外的留白：当作「抓手」平移文档，**与当前模式无关**。
            //
            // 与模式无关是刻意的。默认模式恰恰是 comment（draw_mode 初值），
            // 而批注 / 橡皮在页面外本就没有可作用的对象 —— 若只在 move 模式下
            // 生效，用户在默认状态下依然滑不动，等于没改。
            //
            // 这不是功能回退，理由两条：
            // - 「页面内起笔、拖出页外」走的是 inputMove 的越界自动提交，
            //   不经过这里，行为未变；
            // - 页面外起笔本来也落不到任何页上，改前是纯粹的无响应。
            if (!target) {
                this._dr_begin_pan(ev);
                return;
            }

            // 批注 / 擦除模式
            if (this.draw_mode === 'comment' || this.draw_mode === 'eraser') {
                this.is_drawing = true;
                // 笔画归属：后续只认这根手指的 move/up（见 inputMove/inputUp）
                this._strokeFingerId = ev.id;
                this._strokeStartedAt = performance.now();
                // 先读页面矩形再写样式：反过来的话 touchAction 的样式失效会让
                // 这次 getBoundingClientRect 变成一次强制同步布局（起笔首点延迟）。
                const rect = target.getBoundingClientRect();
                if (this._scroll_container) {
                    this._scroll_container.style.touchAction = 'none';
                }
                this.draw_canvas_rect = rect;
                const inv = this.dr_cached_inv_scale;
                this.last_x = (ev.position.x - rect.left) * inv;
                this.last_y = (ev.position.y - rect.top) * inv;
                this._ensure_page_tiles(this.active_page_index);
                // `page_data` 在上面的命中块里是块内 const，这里按 active_page_index
                // 重新取一次 —— 两者此刻相等，但 page_index 已出作用域。
                const page_data = this.page_manager.pages_list[this.active_page_index];
                // tile 就绪后再绑定（延迟创建的页此时才有 tile_renderer）
                if (this.batch_draw) {
                    this.batch_draw._tileRenderer = page_data?.tile_renderer || null;
                }
                this._start_stroke(this.draw_mode === 'comment' ? 'draw' : 'erase');
                if (this.draw_mode === 'eraser') {
                    this._show_eraser_hint();
                    this._update_eraser_hint_position(ev.position.x, ev.position.y);
                }
            }
        });

        input.on('inputMove', async (ev) => {
            if (!this.is_open) return;

            // 拖拽平移
            if (this.dr_is_dragging) {
                // 缩放进行中：拖拽与缩放锚点冲突，完全交由 pinch 处理位置
                if (this.dr_is_scaling) return;

                // 只认起手的那根手指：第二指（掌托/误触）的 move 不能把画布拽走
                if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;

                this.dr_canvas_x = ev.position.x - this.dr_start_drag_x;
                this.dr_canvas_y = ev.position.y - this.dr_start_drag_y;
                this._dr_update_canvas_position();
                this._dr_update_gesture_velocity();
                // 脏检查 + rAF 节流
                if (this._dr_last_transform.x !== this.dr_canvas_x ||
                    this._dr_last_transform.y !== this.dr_canvas_y ||
                    this._dr_last_transform.scale !== this.dr_scale) {
                    this._dr_sync_transform_schedule(this.dr_canvas_x, this.dr_canvas_y, this.dr_scale);
                }
                return;
            }

            if (!this.is_drawing || this.active_page_index < 0) return;

            // 笔画归属：被忽略的第二指/掌托的 move 不得写进同一笔画
            // （last_x/last_y 是共享的，不过滤就会在两指之间来回连线）
            if (this._strokeFingerId !== null && ev.id !== this._strokeFingerId) return;

            this.current_pressure = ev.originEvent?.pressure || 0.5;

            if (this.draw_mode === 'eraser') {
                this._update_eraser_hint_position(ev.position.x, ev.position.y);
            }

            const page_data = this.page_manager.pages_list[this.active_page_index];
            if (!page_data?.page_element) return;

            const rect = this.draw_canvas_rect || page_data.page_element.getBoundingClientRect();
            const inv = this.dr_cached_inv_scale;
            // 用缓存的 rect 做边界检测，避免 elementFromPoint 触发 hit-test
            const px = ev.position.x, py = ev.position.y;
            if (px < rect.left || px > rect.right || py < rect.top || py > rect.bottom) {
                this.is_drawing = false;
                this._strokeFingerId = null;
                this.draw_canvas_rect = null;
                // 越界自动提交也是本次擦除的终点：不收起提示圆圈，它会一直停在
                // 离屏的最后位置，直到下一帧输入或抬指。
                if (this.draw_mode === 'eraser') this._hide_eraser_hint();
                await this._submit_stroke();
                return;
            }
            const x = (ev.position.x - rect.left) * inv;
            const y = (ev.position.y - rect.top) * inv;
            const dx = x - this.last_x;
            const dy = y - this.last_y;

            const dist2 = dx * dx + dy * dy;
            if (dist2 > 1) {
                // 快速移动时相邻采样点可能隔几十像素：只连两点会画成一段一段的
                // 长胶囊。按屏幕约 3px 的步长细分（上限 _STROKE_INTERP_MAX），
                // 压力在两端之间线性插值。轨迹形状不变，只让圆角连接与逐段宽度
                // 连续；点数与命令数同步增加，storedWidths 的长度契约不受影响。
                const dist = Math.sqrt(dist2);
                const nowTs = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
                const rawDt = this._interp_last_ts > 0 ? (nowTs - this._interp_last_ts) : 16;
                const moveDt = (rawDt > 0 && rawDt < 500) ? rawDt : 16;
                this._interp_last_ts = nowTs;
                let step = Math.max(0.5, 3 * inv);
                let maxSeg = this._STROKE_INTERP_MAX || 16;
                // 高刷新率/快速连发时事件本身已很密集：提高步长并收紧上限，避免段数爆炸；
                // 慢速书写（常见 16ms+）保持原有细分，避免折线感。
                if (moveDt < 8) {
                    step = Math.max(0.5, 5 * inv);
                    maxSeg = 6;
                } else if (moveDt < 14) {
                    step = Math.max(0.5, 4 * inv);
                    maxSeg = 10;
                }
                const n = Math.max(1, Math.min(maxSeg, Math.ceil(dist / step)));
                const p0 = this._interp_pressure ?? this.current_pressure ?? 0.5;
                const p1 = this.current_pressure ?? 0.5;
                let px = this.last_x, py = this.last_y;
                for (let k = 1; k <= n; k++) {
                    const t = k / n;
                    const nx = this.last_x + dx * t;
                    const ny = this.last_y + dy * t;
                    // 宽度（压力）走三次贝塞尔缓动而不是线性 t：
                    // 控制点 (1/3,0)、(2/3,1)，两端切线为零，采样点处宽度导数
                    // 连续，不会每到一个采样点就折一次。位置仍按线性 t 均分。
                    const te = t * t * (3 - 2 * t);
                    const np = p0 + (p1 - p0) * te;
                    this._save_stroke_point(px, py, nx, ny, np);
                    if (this.batch_draw) {
                        // draw 仅绘制到 overlay，无需 tile_renderer；erase 仍需 tile 命中计算
                        if (this.cached_draw_type === 'draw' || page_data.tile_renderer) {
                            this.batch_draw.batch_draw_create_command(
                                this.cached_draw_type, px, py, nx, ny,
                                this.cached_draw_color, this.cached_draw_line_width, np
                            );
                        }
                    }
                    px = nx;
                    py = ny;
                }
                this._interp_pressure = p1;
                this.last_x = x;
                this.last_y = y;
            }
        });

        input.on('inputUp', async (ev) => {
            // 该误触手指离场：后续手势不再需要忽略它
            this._ignoredFingerIds.delete(ev.id);

            if (this.dr_is_dragging) {
                // 只认起手的那根手指：第二指抬起不能结束拖拽
                if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;
                // 缩放进行中：拖拽位置已不准确，跳过 momentum 避免抖动
                if (this.dr_is_scaling) {
                    this.dr_is_dragging = false;
                    this._dragFingerId = null;
                    this._dr_schedule_disable_smooth_transform();
                    return;
                }
                this.dr_is_dragging = false;
                this._dragFingerId = null;
                if (this.draw_mode === 'move' && (Math.abs(this._dr_gesture_vx) > 2 || Math.abs(this._dr_gesture_vy) > 2)) {
                    this._dr_update_move_bound();
                    this._dr_update_canvas_position();
                    this._dr_start_momentum();
                } else {
                    this._dr_schedule_disable_smooth_transform();
                    // P0-1：收尾扫描延后一帧（事件任务只留 O(1) 簿记）。手势已结束、
                    // transform 已写完，延后一帧不改几何；resume（+120ms）兜底照旧。
                    this._dr_schedule_settle_scan();
                }
                return;
            }

            if (!this.is_drawing) {
                // 双指惯性：两指通常先后抬起，pinch 在第一指抬起时就已结束
                // （activeCount=1），真正松手是最后一指。这里补上启动点，
                // 否则只有两指同一帧抬起才可能有惯性。
                if (input.activeCount === 0) this._dr_start_momentum();
                return;
            }
            // 笔画归属：第二指（掌托/误触）抬起不得收笔
            if (this._strokeFingerId !== null && ev.id !== this._strokeFingerId) return;
            this.is_drawing = false;
            this._strokeFingerId = null;
            this.draw_canvas_rect = null;
            if (this.draw_mode === 'eraser') this._hide_eraser_hint();
            await this._submit_stroke();
        });

        // ====== 两指捏合缩放（V2 增量式算法，中点锚点） ======
        const pinch = new PinchZoomSourceV2(input);
        this._pinch_source = pinch;
        this._apply_pinch_mode();

        // 误触防护（两条互补的闸门）：
        // - blockStart：起笔超过 100ms 后落下的手指不启动 pinch，笔画继续；
        // - pointerFilter：被忽略的手指不参与 pinch 配对，也不挡住后续起笔。
        pinch.blockStart = () => this.is_drawing &&
            performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS;
        pinch.setPointerFilter((id) => !this._ignoredFingerIds.has(id));

        pinch.onPinchStarted = (ev) => {
            if (!this.is_open) return;

            this._dr_multi_touch_active = true;  // 双指手势：松手不触发惯性
            this._dr_cancel_momentum();
            this._dr_last_canvas_x = this.dr_canvas_x;
            this._dr_last_canvas_y = this.dr_canvas_y;
            this._dr_gesture_vx = 0;
            this._dr_gesture_vy = 0;
            this._dr_last_move_time = performance.now();
            // 双指惯性按每根手指分别取样：记下两指当前位置与各自的速度估计
            this._dr_pinch_last0 = { x: ev?.finger0?.x ?? 0, y: ev?.finger0?.y ?? 0 };
            this._dr_pinch_last1 = { x: ev?.finger1?.x ?? 0, y: ev?.finger1?.y ?? 0 };
            this._dr_pinch_v0x = 0;
            this._dr_pinch_v0y = 0;
            this._dr_pinch_v1x = 0;
            this._dr_pinch_v1y = 0;

            // 取消当前笔画
            if (this.is_drawing) {
                this.is_drawing = false;
                this._strokeFingerId = null;
                this.draw_canvas_rect = null;
                this._submit_stroke();
                if (this.batch_draw) {
                    this.batch_draw.batch_draw_delete_all();
                }
            }

            this.dr_is_scaling = true;
            // 不立即杀死拖拽：fingers 可能在 tolerance 阈值内，
            // 让原始拖拽手指继续移动直到收到第一个缩放 delta
            this.dr_start_scale = this.dr_scale;
            this._pinchProcessedFirstDelta = false;

            // 缩放边界阻尼器：消除贴墙时的触控噪声"呼吸"抖动
            this._dr_zoom_damper ??= new ZoomWallDamper();
            this._dr_zoom_damper.reset(this.dr_scale, this.dr_min_scale, this.dr_max_scale);

            // 以两指中点为缩放中心（替代只用 finger0，两指操作更自然）
            const positions = input.getActivePositions();
            if (positions.length >= 2) {
                const midX = (positions[0].x + positions[1].x) / 2;
                const midY = (positions[0].y + positions[1].y) / 2;
                this.dr_start_finger0_cx = (midX - this.dr_canvas_x) / this.dr_scale;
                this.dr_start_finger0_cy = (midY - this.dr_canvas_y) / this.dr_scale;
            }
            this.dr_start_canvas_x = this.dr_canvas_x;
            this.dr_start_canvas_y = this.dr_canvas_y;

            this._dr_enable_smooth_transform();
            this._dr_set_zooming();
        };

        pinch.onPinchDelta = (ev) => {
            if (!this.is_open || !this.dr_is_scaling) return;

            // 收到第一个缩放 delta：结束拖拽，切换到缩放模式
            if (!this._pinchProcessedFirstDelta) {
                this._pinchProcessedFirstDelta = true;
                this.dr_is_dragging = false;
                // 此时手指可能已移动，以当前中点为基准重算缩放中心
                this.dr_start_finger0_cx = (ev.centerX - this.dr_canvas_x) / this.dr_scale;
                this.dr_start_finger0_cy = (ev.centerY - this.dr_canvas_y) / this.dr_scale;
                this.dr_start_scale = this.dr_scale;
            }

            // V2: 增量式缩放（中点锚点）+ 边界阻尼（贴墙吸收噪声，累计越界 2% 才脱离）
            this.dr_scale = this._dr_zoom_damper.update(ev.scale);
            this.dr_cached_inv_scale = 1 / this.dr_scale;
            if (this.batch_draw) {
                this.batch_draw.overlay?.invalidate_transform();
            }
            this.dr_canvas_x = ev.centerX - this.dr_start_finger0_cx * this.dr_scale;
            this.dr_canvas_y = ev.centerY - this.dr_start_finger0_cy * this.dr_scale;

            // 同步到 window.state（供 batch_draw overlay 变换使用）
            if (window.state) {
                window.state.scale = this.dr_scale;
                window.state.canvasX = this.dr_canvas_x;
                window.state.canvasY = this.dr_canvas_y;
            }

            this._dr_update_move_bound();
            this._dr_update_canvas_position();

            // 弹性 overscroll（仅显示层）
            const mb = this.dr_move_bound;
            this._dr_is_overscrolling = false;
            let display_x = this.dr_canvas_x;
            let display_y = this.dr_canvas_y;

            if (this.dr_canvas_x < mb.min_x) {
                display_x = mb.min_x + (this.dr_canvas_x - mb.min_x) * 0.3;
                this._dr_is_overscrolling = true;
            } else if (this.dr_canvas_x > mb.max_x) {
                display_x = mb.max_x + (this.dr_canvas_x - mb.max_x) * 0.3;
                this._dr_is_overscrolling = true;
            }

            if (this.dr_canvas_y < mb.min_y) {
                display_y = mb.min_y + (this.dr_canvas_y - mb.min_y) * 0.3;
                this._dr_is_overscrolling = true;
            } else if (this.dr_canvas_y > mb.max_y) {
                display_y = mb.max_y + (this.dr_canvas_y - mb.max_y) * 0.3;
                this._dr_is_overscrolling = true;
            }

            if (this._dr_is_overscrolling) {
                this._dr_overscroll_display_x = display_x;
                this._dr_overscroll_display_y = display_y;
            }

            this._dr_set_zooming();
            // 双指惯性：分别取样两根手指的速度再取平均（纯缩放时两指反向、
            // 平均为 0 → 松手不甩；同向平移时平均就是平移速度）。
            this._dr_update_pinch_velocity(ev.finger0, ev.finger1);

            // rAF 节流更新 transform（缩放中跳过 tile/overlay，仅写 DOM）
            this._dr_sync_transform_schedule(display_x, display_y, this.dr_scale);
        };

        pinch.onPinchCompleted = () => {
            if (!this.is_open) return;
            this.dr_is_scaling = false;
            if (this.draw_mode === 'move') {
                this._dr_cancel_zoom_debounce();
            } else {
                // 批注/擦除模式没有后续的拖拽/惯性分支来落盘几何：捏合抬手就是
                // 手势终点，必须立即跑完同一次收尾（overlay DPR / 补扫 / 升清）。
                // 只取消 150ms 收尾会让可见新页停在「空白且无写入者」，直到
                // 120ms 的恢复补扫兜底（真机上常被手势帧挤后）或下一次触摸。
                this._dr_finish_zooming_now();
            }

            // 双指手势到此结束。移动模式下紧接着的只剩单指拖拽或松手，
            // 都属于新手势：不清掉这个标记，_dr_start_momentum 的双指守卫
            // 会把移动模式捏合后的惯性永远挡掉。
            // 批注模式刻意保留：_dr_start_momentum 用它判断双指惯性开关。
            if (this.draw_mode === 'move') this._dr_multi_touch_active = false;

            // 没有处理过缩放 delta（误触或两指平移刚过 tolerance 但未缩放）
            // 拖拽状态未丢失，无需额外处理
            if (!this._pinchProcessedFirstDelta) {
                this._pinchProcessedFirstDelta = false;
                // 缩放结束后：如果剩一指且在 move 模式，继续拖拽
                if (input.activeCount === 1 && this.draw_mode === 'move') {
                    const ev = input.activeEvents[0];
                    if (ev) {
                        this.dr_is_dragging = true;
                        this._dragFingerId = ev.id;
                        this.dr_start_drag_x = ev.position.x - this.dr_canvas_x;
                        this.dr_start_drag_y = ev.position.y - this.dr_canvas_y;
                        // 双指速度取样不写画布基准，重新锚定拖拽时同步一次，
                        // 否则第一个 move 会用缩放前的基准算出巨大速度
                        this._dr_last_canvas_x = this.dr_canvas_x;
                        this._dr_last_canvas_y = this.dr_canvas_y;
                        this._dr_last_move_time = performance.now();
                    }
                } else {
                    this._dragFingerId = null;
                }
                return;
            }
            this._pinchProcessedFirstDelta = false;

            // 缩放结束后：如果剩一指且在 move 模式，继续拖拽
            if (input.activeCount === 1 && this.draw_mode === 'move') {
                const ev = input.activeEvents[0];
                if (ev) {
                    this.dr_is_dragging = true;
                    this._dragFingerId = ev.id;
                    this.dr_start_drag_x = ev.position.x - this.dr_canvas_x;
                    this.dr_start_drag_y = ev.position.y - this.dr_canvas_y;
                    this._dr_last_canvas_x = this.dr_canvas_x;
                    this._dr_last_canvas_y = this.dr_canvas_y;
                    this._dr_last_move_time = performance.now();
                }
            } else if (input.activeCount === 0) {
                if (this._dr_is_overscrolling) {
                    this._dr_is_overscrolling = false;
                    const mb = this.dr_move_bound;
                    const snap_x = Math.max(mb.min_x, Math.min(mb.max_x, this._dr_overscroll_display_x));
                    const snap_y = Math.max(mb.min_y, Math.min(mb.max_y, this._dr_overscroll_display_y));
                    this.dr_canvas_x = snap_x;
                    this.dr_canvas_y = snap_y;
                    if (this._zoom_wrapper) {
                        this._zoom_wrapper.style.transitionDuration = '250ms';
                        this._zoom_wrapper.classList.add('smooth-transform');
                    }
                    this._dr_apply_scale();
                    const snap_wrapper = this._zoom_wrapper;
                    if (snap_wrapper) {
                        // 先撤掉上一轮尚未兑现的回弹收尾：连续两次 overscroll 松手
                        // 会叠加多个 250ms 定时器，各自对新 wrapper 摘类、清 duration。
                        if (this._dr_overscroll_timer != null) clearTimeout(this._dr_overscroll_timer);
                        // 代号守卫：close/切标签/旋转会经 _dr_abort_gesture 自增代号并清
                        // 定时器；即便回调已入队，也不能再落到新视图上。
                        const gen = this._dr_view_generation || 0;
                        this._dr_overscroll_timer = setTimeout(() => {
                            this._dr_overscroll_timer = null;
                            if (gen !== (this._dr_view_generation || 0)) return;
                            snap_wrapper.classList.remove('smooth-transform');
                            snap_wrapper.style.transitionDuration = '';
                            // 回弹落点补扫（勿删）：transform 回弹是 CSS 过渡动画，
                            // 上面 _dr_apply_scale 的可见性扫描发生在 t≈0（弹性越界
                            // 位置）——落点处真正可见的页被判 hidden 并记入 800ms
                            // 回收定时器，随后被虚拟化卸载；且动画期间无任何 rAF
                            // transform 写入（纯 CSS 插值），不补扫就永远没有下一次
                            // 扫描 → 表现为「缩放时移动松手后文档整片消失，点一下才恢复」。
                            // 动画结束位置与逻辑值已一致，但 _dr_transform_changed 为
                            // false 会让扫描复用 t≈0 的过期容器矩形，必须强制重测。
                            this._dr_transform_changed = true;
                            this._check_page_visibility();
                        }, 250);
                    }
                    this._dr_schedule_disable_smooth_transform();
                } else {
                    if (Math.abs(this._dr_gesture_vx) > 2 || Math.abs(this._dr_gesture_vy) > 2) {
                        this._dr_update_move_bound();
                        this._dr_update_canvas_position();
                        this._dr_start_momentum();
                    }
                    // 惯性无论启不启动，最终几何都必须落盘：上面
                    // _dr_cancel_zoom_debounce() 已取消了 150ms 的批量重绘，
                    // 早退（纯缩放 / 批注模式未开双指惯性 / 总开关关闭）不补这一步
                    // 就停在旧比例与旧 LOD 上。
                    // P0-1：落盘扫描延后一帧（settle rAF），事件任务不再同步跑全量后处理。
                    this._dr_schedule_settle_scan();
                    this._dr_schedule_disable_smooth_transform();
                }
            }
        };

        // ====== 滚轮缩放（独立于 gesture 模块） ======
        this._bound_dr_handle_wheel = (e) => this._dr_handle_wheel(e);
        this._scroll_container.addEventListener('wheel', this._bound_dr_handle_wheel, { passive: false });
    },

    /** 起手拖拽平移：打锚点、速度归零。
     *
     *  两个调用点共用同一份实现 —— 页面内（move 模式）与页面外的灰色留白。
     *  必须字面相同：锚点算错会让文档在按下的瞬间跳一下，而这两种起手位置
     *  相邻、用户根本分不出自己在哪，如果两边行为有细微差异，"页面内好使、
     *  页面外会跳一下"这种症状会显得像 bug 而不像实现细节。
     *
     *  锚点是 `按下点 − 当前位移`，所以起手那一刻内容不动，之后 1:1 跟手。
     */
    _dr_begin_pan(ev) {
        this.dr_is_dragging = true;
        this._dr_multi_touch_active = false;  // 全新单指拖拽：允许惯性
        this._dragFingerId = ev.id;
        this.dr_start_drag_x = ev.position.x - this.dr_canvas_x;
        this.dr_start_drag_y = ev.position.y - this.dr_canvas_y;
        this._dr_last_canvas_x = this.dr_canvas_x;
        this._dr_last_canvas_y = this.dr_canvas_y;
        this._dr_gesture_vx = 0;
        this._dr_gesture_vy = 0;
        this._dr_last_move_time = performance.now();
        this._dr_enable_smooth_transform();
    },

    _teardown_gesture() {
        if (this._pinch_source) {
            this._pinch_source.destroy();
            this._pinch_source = null;
        }
        if (this._input_source) {
            this._input_source.detach();
            this._input_source = null;
        }
        if (this._bound_dr_handle_wheel) {
            this._scroll_container?.removeEventListener('wheel', this._bound_dr_handle_wheel);
            this._bound_dr_handle_wheel = null;
        }
    },

    _setup_keyboard_events() {
        // 先摘旧的：不经过 close() 的再次 open（视图常驻切标签）会重复注册，
        // 每多一份监听，Esc/翻页/缩放快捷键就多执行一次。
        if (this._bound_handle_keydown) {
            document.removeEventListener('keydown', this._bound_handle_keydown);
        }
        this._bound_handle_keydown = (e) => this._handle_keydown(e);
        document.addEventListener('keydown', this._bound_handle_keydown);
    },

    _handle_keydown(e) {
        if (!this.is_open) return;

        // 设置面板作为伪标签覆盖在阅读器上方时，忽略阅读器快捷键：
        // 否则 Esc 会误关底层文档、翻页/缩放键会操作被遮挡的阅读器并劫持设置页滚动
        const settings_panel_el = document.getElementById('settingsPanel');
        if (settings_panel_el && settings_panel_el.style.display === 'flex') return;

        // 输入框聚焦时跳过快捷键（避免干扰页面跳转输入）
        const active_tag = document.activeElement?.tagName;
        const is_input_focused = active_tag === 'INPUT' || active_tag === 'TEXTAREA';

        if (e.key === 'Escape') {
            e.preventDefault();
            // 若页面跳转输入框聚焦，由输入框自身处理 Escape
            if (is_input_focused && document.activeElement?.classList?.contains('dr-page-jump-input')) return;
            this.close();
        }

        // Ctrl+0 / Cmd+0 重置缩放
        if ((e.ctrlKey || e.metaKey) && e.key === '0') {
            e.preventDefault();
            if (this.dr_scale !== 1 || this.dr_canvas_x !== 0 || this.dr_canvas_y !== 0) {
                this._dr_cancel_zoom_debounce();
                this.dr_scale = 1;
                this.dr_canvas_x = 0;
                this.dr_canvas_y = 0;
                // impulse：重置缩放是冲量操作。此时 dr_scale 必从 !=1 变为 1，
                // 走的是 mark_interaction 分支本就不会续期暂停窗口；但若本来
                // 就在 scale=1（只重置位移），缩放未变 → 旧判据会误当平移手势帧。
                // 先 _dr_cancel_zoom_debounce 清掉遗留暂停窗口，保证重置后立即
                // 按目标清晰度渲染，而不是停 120ms 模糊占位。
                this._dr_apply_scale(true);
            }
            return;
        }

        if (is_input_focused) return;

        // Ctrl+Z 撤销 / Ctrl+Y 或 Ctrl+Shift+Z 重做（与黑板一致）
        if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
            e.preventDefault();
            if (e.shiftKey) {
                this.handle_redo();
            } else {
                this.handle_undo();
            }
            return;
        }
        if ((e.ctrlKey || e.metaKey) && (e.key === 'y' || e.key === 'Y')) {
            e.preventDefault();
            this.handle_redo();
            return;
        }

        // Home → 第一页，End → 最后一页
        if (e.key === 'Home') {
            e.preventDefault();
            this._scroll_to_page(0);
            this.page_manager.current_index = 0;
            this.active_page_index = 0;
            this._update_page_indicator();
            this._sync_page_buttons();
            return;
        }
        if (e.key === 'End') {
            e.preventDefault();
            const last = this.page_manager.get_page_count() - 1;
            this._scroll_to_page(last);
            this.page_manager.current_index = last;
            this.active_page_index = last;
            this._update_page_indicator();
            this._sync_page_buttons();
            return;
        }

        // PageUp / ArrowUp / ArrowLeft → 上一页，PageDown / ArrowDown / ArrowRight → 下一页
        if (e.key === 'PageUp' || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
            e.preventDefault();
            this.handle_page_nav_prev();
            return;
        }
        if (e.key === 'PageDown' || e.key === 'ArrowDown' || e.key === 'ArrowRight') {
            e.preventDefault();
            this.handle_page_nav_next();
            return;
        }

        // +/- 缩放（0.15 步长）
        if (e.key === '+' || e.key === '=') {
            e.preventDefault();
            this._dr_zoom_by_step(0.15);
            return;
        }
        if (e.key === '-' || e.key === '_') {
            e.preventDefault();
            this._dr_zoom_by_step(-0.15);
            return;
        }
    },

    /** 以视口中心为基准缩放指定步长 */
    _dr_zoom_by_step(delta) {
        const new_s = Math.max(this.dr_min_scale, Math.min(this.dr_max_scale, this.dr_scale + delta));
        if (new_s === this.dr_scale) return;

        const ratio = new_s / this.dr_scale;
        const cx = this._scroll_container?.clientWidth / 2 || 0;
        const cy = this._scroll_container?.clientHeight / 2 || 0;

        this.dr_canvas_x = cx - (cx - this.dr_canvas_x) * ratio;
        this.dr_canvas_y = cy - (cy - this.dr_canvas_y) * ratio;
        this.dr_scale = new_s;
        this._dr_apply_scale();
    },

    // ====== 笔画生命周期 — 复制自 main.js ======

    _start_stroke(type) {
        const DRAW_CONFIG = window.DRAW_CONFIG;
        // 线宽必须与坐标用**同一个** inv_scale 折算。
        //
        // 坐标已经折算过了（inputMove 里 `(ev.position.x - rect.left) * inv`），
        // 而线宽此前是配置原值。两者不同步的结果：同样划 100px 的线，
        // scale=1 时屏幕上是 100×5，scale=2 时是 100×10 —— 放大后画的线在
        // 屏幕上明显更粗，长宽比也失真。
        //
        // 折算后长宽比与缩放无关：scale=2 时文档坐标长度 50、线宽 2.5，
        // 渲染乘 2 回到屏幕 100×5，与 scale=1 一致。
        //
        // 三处佐证这一向是原设计：stroke-renderer.js 的注释「线宽在书写时已按
        // 当时的缩放折算进 stroke.lineWidth，渲染侧不需要再乘缩放」；它还原
        // eraserSize 时用的 `eraserSizeRaw / stroke.scale`；以及小黑板
        // drawing-engine.js 的同名方法本来就写着 `* inv_scale`（三件里只有
        // 阅读器漏了）。
        const inv_scale = this.dr_cached_inv_scale || 1;
        const baseEraserSize = DRAW_CONFIG.eraserSize * inv_scale;
        this.current_stroke = {
            type: type,
            points: [],
            color: type === 'draw' ? DRAW_CONFIG.penColor : '#000000',
            lineWidth: type === 'draw' ? DRAW_CONFIG.penWidth * inv_scale : baseEraserSize,
            eraserSize: baseEraserSize,
            eraserSizeRaw: DRAW_CONFIG.eraserSize,
            eraserShape: 'square',
            // 真实书写缩放。此前硬编码 1，等于让 stroke-renderer 的
            // `eraserSizeRaw / scale` 兜底永远算出原值 —— 该字段形同虚设。
            scale: this.dr_scale || 1,
            bounds: { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity },
            variableWidths: [],
            _cache_uid: `${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
        };

        this.current_pressure = 0.5;
        this.current_line_width = DRAW_CONFIG.penWidth * inv_scale;
        this.last_line_width = DRAW_CONFIG.penWidth * inv_scale;
        this._interp_last_ts = 0;
        this._interp_last_dist = 0;
        this._interp_pressure = undefined;

        this.cached_draw_type = type;
        this.cached_draw_color = type === 'draw' ? DRAW_CONFIG.penColor : '#000000';
        this.cached_draw_line_width = type === 'draw' ? DRAW_CONFIG.penWidth * inv_scale : baseEraserSize;

        if (this.batch_draw) {
            this.batch_draw.batch_draw_init_start();
        }
    },

    _save_stroke_point(from_x, from_y, to_x, to_y, pressure) {
        const stroke = this.current_stroke;
        if (!stroke) return;

        const bounds = stroke.bounds;
        if (from_x < bounds.minX) bounds.minX = from_x;
        if (from_y < bounds.minY) bounds.minY = from_y;
        if (from_x > bounds.maxX) bounds.maxX = from_x;
        if (from_y > bounds.maxY) bounds.maxY = from_y;
        if (to_x < bounds.minX) bounds.minX = to_x;
        if (to_y < bounds.minY) bounds.minY = to_y;
        if (to_x > bounds.maxX) bounds.maxX = to_x;
        if (to_y > bounds.maxY) bounds.maxY = to_y;

        // 更新输入状态（插值/批绘依赖这些值）；batch_draw 存在时仅维护必要状态，
        // 不重复构建 variableWidths（实时宽度由 batch-draw 维护，提交时接管 storedWidths）。
        if (stroke.type === 'draw') {
            this.current_pressure = Number.isFinite(Number(pressure)) ? Number(pressure) : 0.5;
            this.last_line_width = this.current_line_width;
            const currentWidth = stroke.lineWidth * (0.9 + this.current_pressure * 0.2);
            this.current_line_width = currentWidth;
            if (this._stroke_width_inv !== this.dr_cached_inv_scale) {
                const inv = this.dr_cached_inv_scale;
                this._stroke_width_inv = (inv && inv > 0) ? inv : 1;
                const DRAW_CONFIG = window.DRAW_CONFIG;
                if (DRAW_CONFIG) this.cached_draw_line_width = DRAW_CONFIG.penWidth * this._stroke_width_inv;
            }
            if (!this.batch_draw) stroke.variableWidths.push(currentWidth);
        } else if (stroke.type === 'erase') {
            if (this._stroke_width_inv !== this.dr_cached_inv_scale) {
                const inv = this.dr_cached_inv_scale;
                this._stroke_width_inv = (inv && inv > 0) ? inv : 1;
                const DRAW_CONFIG = window.DRAW_CONFIG;
                if (DRAW_CONFIG) this.cached_draw_line_width = DRAW_CONFIG.eraserSize * this._stroke_width_inv;
            }
            if (!this.batch_draw) stroke.variableWidths.push(stroke.lineWidth);
        } else {
            if (!this.batch_draw) stroke.variableWidths.push(stroke.lineWidth);
        }

        stroke.points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
    },

    async _submit_stroke() {
        // 先取走再置空：本方法会被并发调用（同一帧里 inputUp 与 close /
        // pinch 起手都可能在等 history）。共享字段若留到 await 之后才清，
        // 第二份调用会把同一笔再压一条 undo 记录（DrawCommand.execute 的
        // includes 守卫只防重复入数组，不防重复入栈），并读到已被置空的字段。
        const stroke = this.current_stroke;
        this.current_stroke = null;
        if (stroke && stroke.points.length > 0) {
            if (this.batch_draw) {
                // 停顿必须在 flush 之前量（见 batch_draw_apply_real_feel_tail）
                const tail_pause = performance.now() - (this.batch_draw._last_point_time || 0);
                this.batch_draw.batch_draw_handle_flush();
                // 真实笔感：收笔包络必须赶在下面接管 _storedWidths 之前
                this.batch_draw.batch_draw_apply_real_feel_tail?.(tail_pause);
                const penMode = window.get_pen_effect_mode ? window.get_pen_effect_mode() : 'off';
                // 真实笔感开启时不再叠 limited 模式的尾部重算：两者都改尾宽会双重收缩，
                // 也违背「新开关优先、与旧效果隔离」。
                if (penMode === 'limited' && !this.batch_draw._realFeelState
                    && this.batch_draw._storedWidths.length > 0) {
                    const baseW = stroke.lineWidth || 5;
                    this.batch_draw._apply_speed_taper(this.batch_draw._storedWidths, stroke.points, baseW);
                }
                const stored_widths = this.batch_draw._storedWidths;
                if (stored_widths &&
                    stored_widths.length === stroke.points.length) {
                    // 不复制：batch_draw_handle_end() 会把 _storedWidths 整体换成
                    // 新数组（不是原地清空），旧数组自此只属于这一笔。
                    // 小黑板 drawing-engine.js 早已按同一约定直接接管引用。
                    stroke.storedWidths = stored_widths;
                } else if (window.DRAW_CONFIG?.penRealFeelEnabled && stored_widths?.length) {
                    // 长度不一致 = 成品会回退压力宽度，与预览明显不同。
                    // 不再静默：带上两个长度方便定位是哪条路径漏了段。
                    console.warn('[真实笔感] storedWidths 与 points 长度不一致，成品回退压力宽度',
                        stored_widths.length, stroke.points.length);
                }
            }

            // 预计算最大渲染宽度：tile-renderer.add_stroke 命中测试用，避免每笔再全量扫描宽度数组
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

            const page = this.page_manager.get_current_page();
            if (page) {
                const hw = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5) / 2;
                const raw = stroke.bounds;
                const stroke_bounds = raw ? {
                    minX: raw.minX - hw, minY: raw.minY - hw,
                    maxX: raw.maxX + hw, maxY: raw.maxY + hw
                } : null;
                const cmd = new DrawCommand({
                    stroke: stroke,
                    strokeHistoryRef: page.stroke_history,
                    redrawFn: () => this._render_all_strokes(stroke_bounds)
                });
                cmd.page_index = this.active_page_index;
                await history_execute_command(cmd, false);
                // 落笔成功：登记到「有批注的页」集合，诊断哨兵只扫这里
                this._pages_with_strokes.add(this.active_page_index);
                this._trim_undo_stack();
                this._dr_diag('submit', {
                    page: this.active_page_index + 1,
                    type: stroke.type,
                    hist: page.stroke_history.length,
                    tr: !!page.tile_renderer
                });

                if (page.tile_renderer) {
                    const tr = page.tile_renderer;
                    tr._strokeHistoryRef = page.stroke_history;
                    const orig_scale = window.state?.scale;
                    if (window.state) window.state.scale = this.dr_scale;
                    tr.add_stroke(stroke);
                    if (window.state) window.state.scale = orig_scale;
                    this._dr_diag('probe-submit', {
                        page: this.active_page_index + 1,
                        ...tr.diag_content_ratio()
                    });
                } else if (page._tiles_deferred) {
                    // 延迟创建的 tile 在落笔后初始化
                    this._ensure_page_tiles(this.active_page_index);
                    if (page.tile_renderer) {
                        page.tile_renderer._strokeHistoryRef = page.stroke_history;
                        const orig_scale = window.state?.scale;
                        if (window.state) window.state.scale = this.dr_scale;
                        page.tile_renderer.add_stroke(stroke);
                        if (window.state) window.state.scale = orig_scale;
                    }
                }
            }
        }

        if (this.batch_draw) {
            await this.batch_draw.batch_draw_handle_end();
            this.batch_draw.batch_draw_delete_all();
        }
        // Drawing ended: allow deferred PDF commits to flush on existing paths.
        // Coalesced flush is harmless when there is nothing pending.
        this._dr_schedule_deferred_flush?.();
        this._update_button_status();
    },
};

export function install_input(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, input_methods);
}
