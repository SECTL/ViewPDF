class RealtimeBatchDrawManager {
    constructor() {
        this.pendingCommands = [];
        this.pendingCount = 0;
        this.drawRafId = null;
        this.drawInterval = 1000 / 60;
        this.lastDrawTime = 0;
        this.lastType = null;
        this.lastColor = null;
        this.lastLineWidth = null;

        this.currentFps = 60;
        this.minFps = 15;
        this.maxFps = 60;
        this.fpsStep = 5;

        this.drawTimes = [];
        this.drawTimesMax = 10;

        this.commandCounts = [];
        this.commandCountsMax = 5;

        this.frameRateMode = 'high';
        this.lastAdjustTime = 0;
        this.adjustCooldown = 100;

        this.LOW_LOAD_FPS = 60;
        this.MEDIUM_LOAD_FPS = 45;
        this.HIGH_LOAD_FPS = 30;
        this.CRITICAL_LOAD_FPS = 20;

        this.LOW_LOAD_THRESHOLD = 10;
        this.MEDIUM_LOAD_THRESHOLD = 30;
        this.HIGH_LOAD_THRESHOLD = 50;

        this.lastBatchMoveTime = 0;

        this._strokeStart = true;
        this._totalSegments = 0;
        this._lastMidX = null;
        this._lastMidY = null;
        this._lastToX = null;
        this._lastToY = null;
        this._speedBuffer = [];
        this._storedWidths = [];
        this._segmentTimes = [];
        this._penEffectMode = 'off';
        // 真实笔感（settings.penRealFeelEnabled）：独立状态，与 _penEffectMode 不共享。
        this._realFeelState = null;
        this._realFeelAllDraw = true;
        this._realFeelWarned = false;
        this._dirtyBoundsCanvas = null;
        this._limitedTailWidth = null;

        // 覆盖层统一交由 OverlayManager 管理；动态分辨率由 ResolutionController 控制
        this.overlay = new window.OverlayManager();
        // 最近绘制耗时滚动样本与外部性能回调（自适应帧率策略可消费）
        this._drawTimes = [];
        this._perfHook = null;
        this._perfLastEmit = 0;

        this._tileRenderer = null;
        // _tileRenderer 为空时是否回退到主画布渲染器（window.tileRenderer）。
        // 主画布场景保持 true；文档阅读器/黑板等多页场景必须置为 false，
        // 否则擦除段会误写入主画布或上一页的 tile，造成笔迹异常消失
        this.fallbackToMain = true;
        this.eraserShape = 'square';
        this.ellipseMode = false;
    }

    /**
     * 获取当前生效的 tile 渲染器（含可配置的主画布回退）
     * @returns {TileRenderer|null}
     */
    _get_active_tile_renderer() {
        return this._tileRenderer || (this.fallbackToMain ? window.tileRenderer : null);
    }

    /** 注册绘制性能采样回调（参数为最近 20 次 flush 的平均耗时 ms），节流 500ms */
    set_perf_hook(fn) {
        this._perfHook = typeof fn === 'function' ? fn : null;
    }

    // _apply_overlay_dpr 已下沉至 OverlayManager._apply_dpr

    clear_overlay() {
        if (this.overlay) this.overlay.clear(this._dirtyBoundsCanvas);
        this._dirtyBoundsCanvas = null;
    }

    _each_visible_tile(fn) {
        const tr = this._get_active_tile_renderer();
        if (!tr) return;
        const keys = tr.get_visible_keys();
        for (const info of tr.tileInfos) {
            if (keys.has(info.key)) {
                const ctx = info.ctx;
                if (!ctx) continue;
                const dpr = info.dpr;
                ctx.save();
                ctx.setTransform(dpr, 0, 0, dpr,
                    -info.rect.x * dpr, -info.rect.y * dpr);
                ctx.imageSmoothingEnabled = false;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                fn(ctx, info);
                ctx.restore();
            }
        }
    }

    _each_tile(x1, y1, x2, y2, fn, padding = 0) {
        const tr = this._get_active_tile_renderer();
        if (!tr) return;
        const infos = tr.infos_for_segment(x1, y1, x2, y2, padding);
        for (const info of infos) {
            const ctx = info.ctx;
            if (!ctx) continue;
            const dpr = info.dpr;
            ctx.save();
            ctx.setTransform(dpr, 0, 0, dpr,
                -info.rect.x * dpr, -info.rect.y * dpr);
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            fn(ctx);
            ctx.restore();
        }
    }

    batch_draw_update_frame_rate(mode) {
        this.frameRateMode = mode;

        if (mode === 'low') {
            this.currentFps = 30;
            this.drawInterval = 1000 / 30;
        } else if (mode === 'high') {
            this.currentFps = 60;
            this.drawInterval = 1000 / 60;
        } else {
            this.currentFps = 60;
            this.drawInterval = 1000 / 60;
        }
    }

    get is_adaptive() {
        return this.frameRateMode === 'adaptive';
    }

    batch_draw_calc_target_fps(commandCount) {
        if (commandCount < this.LOW_LOAD_THRESHOLD) {
            return this.LOW_LOAD_FPS;
        } else if (commandCount < this.MEDIUM_LOAD_THRESHOLD) {
            return this.MEDIUM_LOAD_FPS;
        } else if (commandCount < this.HIGH_LOAD_THRESHOLD) {
            return this.HIGH_LOAD_FPS;
        } else {
            return this.CRITICAL_LOAD_FPS;
        }
    }

    batch_draw_calc_adjust_fps(drawTime, commandCount) {
        const now = performance.now();
        if (now - this.lastAdjustTime < this.adjustCooldown) {
            return;
        }
        this.lastAdjustTime = now;

        this.drawTimes.push(drawTime);
        if (this.drawTimes.length > this.drawTimesMax) {
            this.drawTimes.shift();
        }

        this.commandCounts.push(commandCount);
        if (this.commandCounts.length > this.commandCountsMax) {
            this.commandCounts.shift();
        }

        const avgDrawTime = this.drawTimes.reduce((a, b) => a + b, 0) / this.drawTimes.length;
        const avgCommandCount = this.commandCounts.reduce((a, b) => a + b, 0) / this.commandCounts.length;

        const targetFps = this.batch_draw_calc_target_fps(avgCommandCount);
        const currentFrameTime = 1000 / this.currentFps;

        if (avgDrawTime > currentFrameTime * 1.5) {
            const newFps = Math.max(this.minFps, this.currentFps - this.fpsStep);
            if (newFps !== this.currentFps) {
                this.currentFps = newFps;
                this.drawInterval = 1000 / this.currentFps;
            }
        } else if (this.currentFps < targetFps && avgDrawTime < currentFrameTime * 0.7) {
            const newFps = Math.min(targetFps, this.currentFps + this.fpsStep);
            if (newFps !== this.currentFps) {
                this.currentFps = newFps;
                this.drawInterval = 1000 / this.currentFps;
            }
        }
    }

    batch_draw_fetch_stats() {
        return {
            currentFps: this.currentFps,
            targetFps: this.batch_draw_calc_target_fps(this.pendingCount),
            pendingCount: this.pendingCount,
            avgDrawTime: this.drawTimes.length > 0
                ? this.drawTimes.reduce((a, b) => a + b, 0) / this.drawTimes.length
                : 0,
            frameRateMode: this.frameRateMode
        };
    }

    batch_draw_create_command(type, fromX, fromY, toX, toY, color, lineWidth, pressure) {
        const now = performance.now();
        const idx = this.pendingCount++;
        if (idx >= this.pendingCommands.length) {
            this.pendingCommands.push({
                type, fromX, fromY, toX, toY, color, lineWidth, pressure,
                originalLineWidth: lineWidth,
                t: now
            });
        } else {
            const cmd = this.pendingCommands[idx];
            cmd.type = type;
            cmd.fromX = fromX;
            cmd.fromY = fromY;
            cmd.toX = toX;
            cmd.toY = toY;
            cmd.color = color;
            cmd.lineWidth = lineWidth;
            cmd.t = now;
            // 池化对象必须逐字段覆盖：上一笔的压力残留会让新笔画被误判
            cmd.pressure = pressure;
            cmd.originalLineWidth = lineWidth;
        }

        // 最后一次移动的时刻：收笔时据此判断尾部是否已经停顿。
        this._last_point_time = now;
        this._lastCmdTime = now;

        if (this.is_adaptive && this.pendingCount === 1) {
            const targetFps = this.batch_draw_calc_target_fps(1);
            if (this.currentFps > targetFps) {
                this.currentFps = targetFps;
                this.drawInterval = 1000 / this.currentFps;
            } else if (this.currentFps < targetFps) {
                /* 负载已降为单笔，快速恢复帧率降低感知延迟 */
                this.currentFps = Math.min(targetFps, this.currentFps + this.fpsStep * 2);
                this.drawInterval = 1000 / this.currentFps;
            }
        }

        this.batch_draw_setup_schedule();
    }

    batch_draw_setup_schedule() {
        if (this.drawRafId !== null) return;

        const now = performance.now();
        const timeSinceLastDraw = now - this.lastDrawTime;

        if (timeSinceLastDraw >= this.drawInterval) {
            this.batch_draw_handle_flush();
        } else {
            this.drawRafId = requestAnimationFrame(() => {
                this.drawRafId = null;
                this.batch_draw_handle_flush();
            });
        }
    }

    _calc_pen_line_width(speed, baseWidth, lastLineWidth, dist) {
        const minRatio = window.DRAW_CONFIG?.penMinWidthRatio ?? 0.4;
        const speedScale = Math.max(0.4, Math.min(2.5, baseWidth / 4));
        const maxSpeed = 2.5 * speedScale;
        const minSpeed = 0.2 * speedScale;

        let lineWidth;
        if (speed >= maxSpeed) {
            lineWidth = baseWidth * minRatio;
        } else if (speed <= minSpeed) {
            lineWidth = baseWidth;
        } else {
            const ratio = (speed - minSpeed) / (maxSpeed - minSpeed);
            const eased = ratio * ratio * (3 - 2 * ratio);
            lineWidth = baseWidth - eased * (baseWidth * minRatio);
        }

        const blend = Math.max(0.3, Math.min(0.85, 1 - dist / (baseWidth * 3)));
        lineWidth = lineWidth * (1 - blend) + lastLineWidth * blend;

        const maxDelta = baseWidth * 0.12;
        lineWidth = Math.min(lastLineWidth + maxDelta, Math.max(lastLineWidth - maxDelta, lineWidth));

        return Math.max(0.5, lineWidth);
    }

    _apply_start_taper(lineWidth, baseWidth, segmentIndex, totalInBatch) {
        const globalIndex = this._totalSegments + segmentIndex;
        if (globalIndex < 4) {
            const taperT = (globalIndex + 1) / 4;
            const eased = taperT * taperT * (3 - 2 * taperT);
            const minStart = baseWidth * 0.2;
            return minStart + (lineWidth - minStart) * eased;
        }
        return lineWidth;
    }


    _draw_segment_ellipse(ctx, fromX, fromY, toX, toY, lineWidth, color) {
        const dx = toX - fromX;
        const dy = toY - fromY;
        const segLen = Math.sqrt(dx * dx + dy * dy);
        const halfW = Math.max(0.5, lineWidth) / 2;
        const cx = (fromX + toX) / 2;
        const cy = (fromY + toY) / 2;
        ctx.fillStyle = color;
        ctx.beginPath();
        if (segLen < 0.5) {
            ctx.arc(cx, cy, halfW, 0, Math.PI * 2);
        } else {
            ctx.ellipse(cx, cy, segLen / 2, halfW, Math.atan2(dy, dx), 0, Math.PI * 2);
        }
        ctx.fill();
    }

    /**
     * 线段到轴对齐矩形的最近距离是否 ≤ pad。
     *
     * 擦除几何 = 两端方块（边长 lineWidth）+ 连接四边形，其上任何一点距
     * 中心线段都不超过 halfWidth*√2，所以更远的瓦片即使落在 bbox 里也
     * 不可能被擦到。两个凸集的最近点对必在某一方的顶点上取得，故取
     * 「线段端点到矩形」与「矩形四角到线段」的最小值即为精确距离。
     */
    _segment_reaches_rect(x1, y1, x2, y2, rect, pad) {
        const rl = rect.x, rt = rect.y;
        const rr = rect.x + rect.width, rb = rect.y + rect.height;
        // 快速拒绝：线段包围盒与扩展矩形不相交
        if (Math.max(x1, x2) < rl - pad || Math.min(x1, x2) > rr + pad ||
            Math.max(y1, y2) < rt - pad || Math.min(y1, y2) > rb + pad) {
            return false;
        }
        // 线段穿过矩形 → 距离 0。必须单独判：交点落在矩形边的内部，
        // 既不是线段端点也不是矩形角点，只比顶点会漏掉整块矩形。
        const dx = x2 - x1, dy = y2 - y1;
        let t0 = 0, t1 = 1;
        const clip = (p, q) => {   // 约束 p*t <= q
            if (p === 0) return q >= 0;
            const r = q / p;
            if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
            else { if (r < t0) return false; if (r < t1) t1 = r; }
            return true;
        };
        if (clip(-dx, x1 - rl) && clip(dx, rr - x1) &&
            clip(-dy, y1 - rt) && clip(dy, rb - y1)) {
            return true;
        }
        // 不相交时：两个凸集的最近点对必在某一方的顶点上
        const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));
        let best = Infinity;
        for (const p of [[x1, y1], [x2, y2]]) {
            const ddx = p[0] - clamp(p[0], rl, rr);
            const ddy = p[1] - clamp(p[1], rt, rb);
            const d = ddx * ddx + ddy * ddy;
            if (d < best) best = d;
        }
        const segLen2 = dx * dx + dy * dy;
        if (segLen2 > 0) {
            for (const c of [[rl, rt], [rr, rt], [rl, rb], [rr, rb]]) {
                let t = ((c[0] - x1) * dx + (c[1] - y1) * dy) / segLen2;
                t = clamp(t, 0, 1);
                const px = x1 + t * dx;
                const py = y1 + t * dy;
                const d = (c[0] - px) * (c[0] - px) + (c[1] - py) * (c[1] - py);
                if (d < best) best = d;
            }
        }
        return best <= pad * pad;
    }

    batch_draw_handle_flush() {
        const count = this.pendingCount;
        if (count === 0) return;
        this.pendingCount = 0;

        const drawStart = performance.now();

        this.overlay.sync_transform();

        const commands = this.pendingCommands;
        let currentType = this.lastType;
        let currentColor = this.lastColor;
        let currentLineWidth = this.lastLineWidth;

        const getPenEffect = window.get_pen_effect_mode;
        this._penEffectMode = getPenEffect ? getPenEffect() : 'off';
        const penEffectMode = this._penEffectMode;
        const realFeelState = this._realFeelState;
        const penFeelSegWidth = (realFeelState && window.PenFeel) ? window.PenFeel.segment_width : null;
        // Reusable object to avoid per-segment allocation in realFeel path.
        const rfSeg = penFeelSegWidth ? { base: 0, pressure: 0.5, dist: 0, dt: 0 } : null;

        let lastLineWidth = currentLineWidth || 5;
        let lastMoveTime = this.lastBatchMoveTime || performance.now() - 16;

        const curTime = performance.now();
        const batchTimeSpan = Math.max(1, curTime - lastMoveTime);
        const fallbackPerSegTime = Math.min(batchTimeSpan / count, 8);
        lastMoveTime = curTime;

        const overlayCtx = this.overlay.ctx;
        if (overlayCtx) {
            overlayCtx.globalCompositeOperation = 'source-over';
            overlayCtx.lineCap = 'round';
            overlayCtx.lineJoin = 'round';
        }

        // 擦除段只存一份扁平坐标 [x1,y1,x2,y2,w] × N，瓦片表只记段下标：
        // 原先每个（段 × 命中瓦片）都分配一个 {fromX,...} 对象并复制进两条数组，
        // 快速划动时每秒几十段 × 十几块瓦片全是重复拷贝。
        let eraseByTile = null;
        let eraseSegments = null;
        let batchFirst = true;
        let batchWidth = 0;
        let batchColor = null;
        let lastMidX = this._lastMidX;
        let lastMidY = this._lastMidY;
        let dirtyBounds = this._dirtyBoundsCanvas;
        const storedWidths = this._storedWidths;
        const segmentTimes = this._segmentTimes;
        const speedBuffer = this._speedBuffer;
        const ellipseMode = this.ellipseMode;
        let realFeelAllDraw = this._realFeelAllDraw;
        const strokeStart = this._strokeStart;

        // Use per-command timestamps for speed/width estimation.
        // Averaging batchTimeSpan/count makes speed depend on batch size and can
        // collapse width to the minimum (ink-break look) on normal strokes.
        let prevCmdTime = Number.isFinite(this._lastBatchCmdTime) ? this._lastBatchCmdTime : (curTime - Math.min(batchTimeSpan, 16));
        let lastCmdT = prevCmdTime;

        for (let i = 0; i < count; i++) {
            const cmd = commands[i];
            const cmdT = Number.isFinite(cmd.t) ? cmd.t : (prevCmdTime + fallbackPerSegTime);
            let dt = cmdT - prevCmdTime;
            if (!(dt > 0)) dt = fallbackPerSegTime;
            dt = Math.max(1, Math.min(32, dt));
            prevCmdTime = cmdT;
            if (cmdT > lastCmdT) lastCmdT = cmdT;

            if (penEffectMode === 'limited') {
                const prev = segmentTimes.length > 0 ? segmentTimes[segmentTimes.length - 1] : 0;
                segmentTimes.push(prev + dt);
            }

            const fromX = cmd.fromX, fromY = cmd.fromY;
            const toX = cmd.toX, toY = cmd.toY;
            const cType = cmd.type;

            let lineWidth = cmd.lineWidth;
            if (realFeelState && cType === 'draw') {
                // 真实笔感：独立模型（压力 0.6–1.4、速度曲线、首尾包络）。
                // 不经过旧模式的任何参数。
                const dx = toX - fromX;
                const dy = toY - fromY;
                const dist = Math.sqrt(dx * dx + dy * dy);
                rfSeg.base = cmd.lineWidth;
                rfSeg.pressure = cmd.pressure != null ? cmd.pressure : 0.5;
                rfSeg.dist = dist;
                rfSeg.dt = dt;
                lineWidth = penFeelSegWidth(realFeelState, rfSeg);
            } else if (penEffectMode === 'full' && cType === 'draw') {
                const dx = toX - fromX;
                const dy = toY - fromY;
                const dist = Math.sqrt(dx * dx + dy * dy);
                const rawSpeed = dist / dt;
                speedBuffer.push(rawSpeed);
                if (speedBuffer.length > 3) {
                    speedBuffer.shift();
                }
                const speed = speedBuffer.reduce((a, b) => a + b, 0) / speedBuffer.length;
                lineWidth = this._calc_pen_line_width(speed, cmd.lineWidth, lastLineWidth, dist);

                if (strokeStart) {
                    lineWidth = this._apply_start_taper(lineWidth, cmd.lineWidth, i, count);
                }
            }

            // 可变宽度量化：减少实时 stroke() 断批次数（同速抖动/微小变化会造成卡顿）。
            // 仅影响画笔段；橡皮宽度是命中半径，保持原值。
            if (cType === 'draw' && (realFeelState || penEffectMode === 'full' || penEffectMode === 'limited')) {
                const step = lineWidth >= 10 ? 1 : 0.5;
                lineWidth = Math.max(0.5, Math.round(lineWidth / step) * step);
            }

            lastLineWidth = lineWidth;
            // 真实笔感只给「画」笔画做收笔包络：橡皮的宽度是命中半径，不能收。
            if (realFeelState && cType !== 'draw') realFeelAllDraw = false;

            // 记录每段实际渲染宽度：收笔时作为 stroke.storedWidths 精确回放，
            // 保证烘焙结果与实时预览一致。缺失此记录会让提交时长度不匹配、
            // 烘焙回退到另一套宽度算法——落笔瞬间宽度轮廓跳变（预览≠成品）
            if (cType === 'draw' || cType === 'erase') {
                storedWidths.push(lineWidth);
            }

            if (cType !== currentType || cmd.color !== currentColor) {
                currentType = cType;
                currentColor = cmd.color;
            }

            if (cType === 'erase') {
                /* 刷出上一个绘制批处理 */
                if (overlayCtx && !batchFirst) {
                    overlayCtx.stroke();
                    batchFirst = true;
                }
                const tr = this._get_active_tile_renderer();
                if (tr) {
                    if (!eraseByTile) { eraseByTile = new Map(); eraseSegments = []; }
                    const halfWidth = (lineWidth || 20) / 2;
                    const segIndex = eraseSegments.length / 5;
                    eraseSegments.push(fromX, fromY, toX, toY, lineWidth);
                    const infos = tr.infos_for_segment(fromX, fromY, toX, toY, halfWidth);
                    for (const info of infos) {
                        // bbox 网格遍历会把对角线段的整个外接矩形都算进来；
                        // 擦除几何上任何一点距线段都不超过 halfWidth*√2，
                        // 更远的瓦片不可能被擦到，跳过它们（不改变像素结果）。
                        if (!this._segment_reaches_rect(fromX, fromY, toX, toY,
                            info.rect, halfWidth * Math.SQRT2)) continue;
                        let entry = eraseByTile.get(info.key);
                        if (!entry) { entry = []; eraseByTile.set(info.key, entry); }
                        entry.push(segIndex);
                    }
                }
            } else if (overlayCtx) {
                const ctx = overlayCtx;

                if (ellipseMode) {
                    this._draw_segment_ellipse(ctx, fromX, fromY, toX, toY, lineWidth, cmd.color || currentColor);
                } else {
                    const needsBreak = batchFirst ||
                        (cmd.color && cmd.color !== batchColor) ||
                        Math.abs(lineWidth - batchWidth) >= 0.5;

                    if (needsBreak) {
                        if (!batchFirst) ctx.stroke();
                        if (cmd.color) ctx.strokeStyle = cmd.color;
                        ctx.lineWidth = Math.max(0.5, lineWidth);
                        batchColor = cmd.color;
                        batchWidth = lineWidth;
                        ctx.beginPath();

                        const midX = (fromX + toX) * 0.5;
                        const midY = (fromY + toY) * 0.5;
                        const prevMx = (i === 0 ? (this._lastMidX ?? fromX) : ((commands[i - 1].fromX + commands[i - 1].toX) * 0.5));
                        const prevMy = (i === 0 ? (this._lastMidY ?? fromY) : ((commands[i - 1].fromY + commands[i - 1].toY) * 0.5));
                        ctx.moveTo(prevMx, prevMy);
                        ctx.quadraticCurveTo(fromX, fromY, midX, midY);
                        batchFirst = false;
                        lastMidX = midX;
                        lastMidY = midY;
                    } else {
                        const midX = (fromX + toX) * 0.5;
                        const midY = (fromY + toY) * 0.5;
                        ctx.quadraticCurveTo(fromX, fromY, midX, midY);
                        lastMidX = midX;
                        lastMidY = midY;
                    }
                }
            }

            const halfW = (lineWidth || 5) / 2;
            const minX = Math.min(fromX, toX) - halfW;
            const maxX = Math.max(fromX, toX) + halfW;
            const minY = Math.min(fromY, toY) - halfW;
            const maxY = Math.max(fromY, toY) + halfW;
            if (!dirtyBounds) {
                dirtyBounds = { x: minX, y: minY, x2: maxX, y2: maxY };
            } else {
                if (minX < dirtyBounds.x) dirtyBounds.x = minX;
                if (minY < dirtyBounds.y) dirtyBounds.y = minY;
                if (maxX > dirtyBounds.x2) dirtyBounds.x2 = maxX;
                if (maxY > dirtyBounds.y2) dirtyBounds.y2 = maxY;
            }

            if (i === count - 1) {
                this._lastMidX = lastMidX;
                this._lastMidY = lastMidY;
                this._lastToX = toX;
                this._lastToY = toY;
            }
        }

        /* 提交最后一个批处理路径 */
        if (overlayCtx && !batchFirst) {
            overlayCtx.stroke();
        }

        // 把本帧已画内容的包围盒交给覆盖层：DPR / 视口尺寸变化时
        // _apply_geometry 只快照这块区域，而不是 4K 下的整张覆盖层。
        this._dirtyBoundsCanvas = dirtyBounds;
        this._realFeelAllDraw = realFeelAllDraw;
        if (dirtyBounds && this.overlay.note_content_bounds) {
            this.overlay.note_content_bounds(dirtyBounds);
        }

        if (eraseByTile && eraseByTile.size > 0) {
            const tr = this._get_active_tile_renderer();
            if (tr) {
                for (const info of tr.tileInfos) {
                    const entry = eraseByTile.get(info.key);
                    if (!entry) continue;
                    const ctx = info.ctx;
                    const dpr = info.dpr;
                    ctx.save();
                    ctx.setTransform(dpr, 0, 0, dpr, -info.rect.x * dpr, -info.rect.y * dpr);
                    ctx.globalCompositeOperation = 'destination-out';
                    ctx.strokeStyle = 'rgba(0,0,0,1)';
                    
                    const eraser = window.__eraser;
                    if (eraser) {
                        ctx.beginPath();
                        for (let j = 0; j < entry.length; j++) {
                            const o = entry[j] * 5;
                            eraser.renderEraseSegment(ctx,
                                eraseSegments[o], eraseSegments[o + 1],
                                eraseSegments[o + 2], eraseSegments[o + 3],
                                eraseSegments[o + 4]);
                        }
                        ctx.fill();
                    }
                    ctx.restore();
                }
            }
        }

        this._totalSegments += count;
        this._strokeStart = false;

        this.lastBatchMoveTime = curTime;
        this._lastBatchCmdTime = (typeof lastCmdT === 'number' && Number.isFinite(lastCmdT)) ? lastCmdT : curTime;

        const drawEnd = performance.now();
        const drawTime = drawEnd - drawStart;
        this.lastDrawTime = drawEnd;

        this.lastType = currentType;
        this.lastColor = currentColor;
        this.lastLineWidth = lastLineWidth;

        // 滚动记录最近绘制耗时，节流上报给外部自适应策略
        this._drawTimes.push(drawTime);
        if (this._drawTimes.length > 20) {
            this._drawTimes.shift();
        }
        if (this._perfHook && drawEnd - this._perfLastEmit >= 500) {
            this._perfLastEmit = drawEnd;
            let sum = 0;
            for (let k = 0; k < this._drawTimes.length; k++) sum += this._drawTimes[k];
            this._perfHook(sum / this._drawTimes.length);
        }

        if (this.is_adaptive) {
            this.batch_draw_calc_adjust_fps(drawTime, count);
        }

        // 缩容：防止长笔画导致 pendingCommands 数组持续膨胀。
        // 保留前 256 个对象而不是整体清空：数组长度只会到「单帧最大段数」，
        // 高采样率下一帧轻易超过 256，整体清空等于在高负载时恰好把对象池
        // 丢掉，下一帧全部重新分配。
        if (this.pendingCommands.length > 256) {
            this.pendingCommands.length = 256;
        }
    }

    _apply_speed_taper(widths, points, baseWidth) {
        if (!points || points.length < 2 || widths.length !== points.length) return;
        const tailDuration = window.DRAW_CONFIG?.penTailDuration ?? 30;
        const totalDuration = this._segmentTimes.length > 0 ? this._segmentTimes[this._segmentTimes.length - 1] : 0;
        if (totalDuration <= 0) return;
        const tailStartTime = Math.max(0, totalDuration - tailDuration);
        let tailStart = -1;
        for (let i = 0; i < this._segmentTimes.length; i++) {
            if (this._segmentTimes[i] >= tailStartTime) { tailStart = i; break; }
        }
        if (tailStart < 0 || tailStart >= widths.length) return;
        let lastWidth = tailStart > 0 ? widths[tailStart - 1] : baseWidth;
        for (let i = tailStart; i < widths.length; i++) {
            const pt = points[i];
            const dx = pt.toX - pt.fromX;
            const dy = pt.toY - pt.fromY;
            const dist = Math.sqrt(dx * dx + dy * dy);
            const prevTime = i > 0 ? this._segmentTimes[i - 1] : 0;
            const segTime = Math.max(1, this._segmentTimes[i] - prevTime);
            const speed = dist / segTime;
            widths[i] = this._calc_pen_line_width(speed, baseWidth, lastWidth, dist);
            lastWidth = widths[i];
        }
    }

    reset_state() {
        this.pendingCount = 0;
        this.pendingCommands.length = 0;
        if (this.drawRafId !== null) {
            cancelAnimationFrame(this.drawRafId);
            this.drawRafId = null;
        }
        this.lastType = null;
        this.lastColor = null;
        this.lastLineWidth = null;
        this.lastBatchMoveTime = 0;
        this._lastCmdTime = 0;
        this._penEffectMode = 'off';
        this._strokeStart = true;
        this._totalSegments = 0;
        this._lastMidX = null;
        this._lastMidY = null;
        this._lastToX = null;
        this._lastToY = null;
        this._speedBuffer = [];
        this._storedWidths = [];
        this._segmentTimes = [];
        this._dirtyBoundsCanvas = null;
        this._limitedTailWidth = null;
        this.clear_overlay();
    }

    batch_draw_init_start() {
        this.pendingCount = 0;
        this.pendingCommands.length = 0;
        this.lastDrawTime = performance.now();
        this._penEffectMode = 'off';
        this._strokeStart = true;
        // 真实笔感优先于「钢笔效果」：开关开启时由新模型接管宽度，
        // 旧模式的选择保留但不再生效（见 flush 的分支顺序）。
        this._realFeelState = null;
        this._realFeelAllDraw = true;
        this._last_point_time = 0;
        this._lastCmdTime = performance.now();
        if (window.DRAW_CONFIG?.penRealFeelEnabled === true) {
            if (window.PenFeel) {
                this._realFeelState = window.PenFeel.create_state();
            } else if (!this._realFeelWarned) {
                this._realFeelWarned = true;
                console.error('[batch-draw] PenFeel 未就绪（加载顺序被破坏），真实笔感回退旧路径');
            }
        }
        this.ellipseMode = window.DRAW_CONFIG?.ellipseStrokeEnabled === true;
        this._totalSegments = 0;
        this._lastMidX = null;
        this._lastMidY = null;
        this._lastToX = null;
        this._lastToY = null;
        this._speedBuffer = [];
        this._storedWidths = [];
        this._segmentTimes = [];
        this._dirtyBoundsCanvas = null;
        this.eraserShape = 'square';

        if (this.is_adaptive) {
            this.currentFps = this.LOW_LOAD_FPS;
            this.drawInterval = 1000 / this.currentFps;
        }

        this._each_visible_tile((ctx, info) => {
            ctx.imageSmoothingEnabled = false;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
        });
    }

    /** 收笔：真实笔感开启时对最终宽度数组应用尾部包络（原地修改）。
     *  必须在读取 _storedWidths 之前调用（提交路径是「先 flush 再接管数组」）；
     *  橡皮笔画不参与。开关关闭时 _realFeelState 为 null，整段不执行。 */
    batch_draw_apply_real_feel_tail(pause_ms) {
        if (!this._realFeelState || !this._realFeelAllDraw || !window.PenFeel) return;
        // 尾部停顿（抬笔前最后一次移动已过去 > TAIL_PAUSE_MS）不做强制收尾：
        // 那是「停住再抬起」，不是「笔尖离纸」，强行变细既失真又与预览不符。
        // pause_ms 由调用方在 flush 之前量好传入：flush 本身在 8K 尾批上可能
        // 超过 20ms，用这里的 now 会把「抬笔很快」误判成「停住再抬」。
        const pause = Number.isFinite(pause_ms)
            ? pause_ms : (performance.now() - (this._last_point_time || 0));
        const paused = pause > (window.PenFeel.PEN_FEEL?.TAIL_PAUSE_MS ?? 20);
        window.PenFeel.apply_exit(this._storedWidths, { paused });
    }

    batch_draw_handle_end() {
        if (this.drawRafId !== null) {
            cancelAnimationFrame(this.drawRafId);
            this.drawRafId = null;
        }

        this.batch_draw_handle_flush();

        // 这里曾经再 sync_transform() 一次，只为随后的 clear_overlay()：
        // 清除本身不需要变换（有缓存就按缓存反算，没有才为脏区取一次），
        // 而 sync 会先把空闲隐藏的画布解除隐藏，紧接着又被清空隐藏 ——
        // 一次无意义的可见性翻转 + 矩阵写入，还让重复收尾的全量清无法短路。

        // 这里曾经先画「收笔尾巴」（最后一小段 quadratic），再在同一同步块里
        // clear_overlay() 把整片脏区清掉 —— 尾巴从未被呈现过一帧，纯属每笔
        // 一次的白光栅化；而且曲线控制点在 to 之外，反向收笔时还会越出脏区
        // 留下残影。脏区已由 flush 覆盖到最后一段，直接清即可。

        this.clear_overlay();

        if (this.is_adaptive) {
            this.drawTimes = [];
            this.commandCounts = [];
        }
    }

    batch_draw_delete_all() {
        this.reset_state();
    }
}

window.RealtimeBatchDrawManager = RealtimeBatchDrawManager;
window.batchDrawManager = new RealtimeBatchDrawManager();

// 主画布上下文注册到统一分辨率控制器：DPR 设置变更时无需外部逐处手写同步。
// 注：主画布**没有实时预览覆盖层**（笔迹直接落瓦片层，不产生 batch_draw
// 绘制指令），故这里只刷瓦片层。原先还跟着一行覆盖层刷新，那是空转
// （OverlayManager 在 canvas 为空时直接返回），只会给每次设置变更白排一个定时器。
if (window.ResolutionController) {
    window.ResolutionController.register_context({
        id: 'main',
        get_scale: () => (window.state?.scale || 1),
        on_dpr_change: (scale) => {
            window.tileRenderer?.update_visible_tile_dpr(scale, true, true);
        }
    });
}
