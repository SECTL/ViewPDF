import { resetContextState, updateContextState } from './context-state.js';
import { bump_stroke_geometry_version, stroke_geometry_version } from './stroke-cache.js';

export function getPenEffectMode() {
    return window.DRAW_CONFIG?.penEffectMode || 'off';
}

/**
 * 常量宽度笔画的 Path2D 缓存。
 *
 * Path2D 的几何只由 stroke.points 决定，且以**内容坐标**书写（瓦片偏移与
 * DPR 都由 ctx 的变换承担），因此与瓦片、DPR、缩放全都无关 —— 同一笔画的
 * 路径在所有瓦片、所有重建之间都是同一个。此前每块瓦片每次重建都对每条
 * 相交笔画重新 new Path2D 并逐点 lineTo，同一笔画被重复构建
 * 「命中瓦片数 × 重建次数」次。
 *
 * 以「点数组长度 + 首尾点对象标识」作版本判据：笔画被追加点（长度变）或
 * 原地替换端点（首尾标识变）时自动失效，避免沿用过期路径画出错误笔迹。
 *
 * ⚠️ 该判据**看不到「原地改写坐标值」**（长度不变、点对象标识也不变）。
 * 任何原地改写已有 stroke.points 的代码都必须显式调用
 * invalidate_stroke_path_cache()（或统一入口
 * window.main_invalidate_stroke_geometry_caches()），否则会继续按旧坐标绘制。
 */
let _strokePathCache = new WeakMap();

/**
 * 作废全部常量宽度笔画的 Path2D 缓存。
 * 与 RealPenManager.invalidate_cache() 一起由 main.js 的统一入口调用。
 */
export function invalidate_stroke_path_cache() {
    _strokePathCache = new WeakMap();
    _runSegCache = new WeakMap();
    bump_stroke_geometry_version();
}

function _get_stroke_path(stroke) {
    const pts = stroke.points;
    const last = pts[pts.length - 1];
    const cached = _strokePathCache.get(stroke);
    if (cached && cached.n === pts.length && cached.first === pts[0] && cached.last === last) {
        return cached.path;
    }
    const path = new Path2D();
    path.moveTo(pts[0].fromX, pts[0].fromY);
    path.lineTo(pts[0].toX, pts[0].toY);
    for (let i = 1; i < pts.length; i++) {
        const p = pts[i];
        path.lineTo(p.fromX, p.fromY);
        path.lineTo(p.toX, p.toY);
    }
    _strokePathCache.set(stroke, { n: pts.length, first: pts[0], last, path });
    return path;
}

/**
 * 变宽笔画的「线宽 run 分段 + 每段 Path2D」缓存。
 *
 * 变宽分支把每个点都与当前 run 的起始线宽比较（差 ≥ 0.5 就另起一段），
 * 所以 run 的边界只由点集与宽度数组决定，与瓦片 / DPR / 缩放全都无关。
 * 此前只缓存每段 run 的 Path2D，分段本身（逐点读 storedWidths、比较线宽）
 * 每次渲染都重跑：同一笔在「命中瓦片数 × 重建次数」上被反复扫描。
 * 现在分段结果整体缓存，Path2D 挂在 run 条目上，一次几何只算一遍。
 *
 * 版本判据与 _strokePathCache 相同（点数组长度 + 首尾点标识 + 宽度数组标识），
 * 另外带共享几何代次：原地改写 points/widths 后由
 * invalidate_stroke_path_cache() 统一作废。
 *
 * run.path 每笔最多保留 _RUN_PATH_KEEP_MAX 段：分段数正常只有个位数，
 * 上限只防病态笔画（每点都换宽）把 Path2D 对象数量顶爆；超出部分每次重建，
 * 不影响正确性。
 */
let _runSegCache = new WeakMap();
const _RUN_PATH_KEEP_MAX = 64;

const _mid_x = (p) => (p.fromX + p.toX) / 2;
const _mid_y = (p) => (p.fromY + p.toY) / 2;

function _build_run_path(pts, start, end) {
    const path = new Path2D();
    if (start === 0) {
        path.moveTo(pts[0].fromX, pts[0].fromY);
        path.lineTo(_mid_x(pts[0]), _mid_y(pts[0]));
    } else {
        path.moveTo(_mid_x(pts[start - 1]), _mid_y(pts[start - 1]));
        path.quadraticCurveTo(pts[start].fromX, pts[start].fromY,
            _mid_x(pts[start]), _mid_y(pts[start]));
    }
    for (let i = start + 1; i <= end; i++) {
        path.quadraticCurveTo(pts[i].fromX, pts[i].fromY, _mid_x(pts[i]), _mid_y(pts[i]));
    }
    return path;
}

function _segment_runs(stroke, pts, hasStoredWidths, hasVariableWidths, baseLineWidth) {
    const version = stroke_geometry_version();
    const last = pts[pts.length - 1];
    const cached = _runSegCache.get(stroke);
    if (cached && cached.version === version && cached.n === pts.length &&
        cached.first === pts[0] && cached.last === last &&
        cached.sw === stroke.storedWidths && cached.vw === stroke.variableWidths &&
        cached.base === baseLineWidth) {
        return cached.runs;
    }
    const runs = [];
    let runStart = 0;
    let runWidth = _point_width(stroke, 0, hasStoredWidths, hasVariableWidths, baseLineWidth);
    for (let i = 1; i < pts.length; i++) {
        const w = _point_width(stroke, i, hasStoredWidths, hasVariableWidths, baseLineWidth);
        if (Math.abs(w - runWidth) >= 0.5) {
            runs.push({ start: runStart, end: i - 1, width: runWidth, path: null });
            runStart = i;
            runWidth = w;
        }
    }
    runs.push({ start: runStart, end: pts.length - 1, width: runWidth, path: null });
    _runSegCache.set(stroke, {
        version, n: pts.length, first: pts[0], last,
        sw: stroke.storedWidths, vw: stroke.variableWidths, base: baseLineWidth, runs
    });
    return runs;
}

function _run_path(stroke, run, index) {
    if (run.path) return run.path;
    const path = _build_run_path(stroke.points, run.start, run.end);
    if (index < _RUN_PATH_KEEP_MAX) run.path = path;
    return path;
}

function _point_width(stroke, i, hasStoredWidths, hasVariableWidths, baseLineWidth) {
    if (hasStoredWidths && stroke.storedWidths[i] !== undefined) {
        return stroke.storedWidths[i];
    }
    if (hasVariableWidths && stroke.variableWidths[i] !== undefined) {
        return stroke.variableWidths[i];
    }
    return baseLineWidth;
}

function _render_segment_ellipse(ctx, fromX, fromY, toX, toY, lineWidth, color) {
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
 * 按原始顺序逐个绘制笔画：draw/comment 用 source-over，erase 用 destination-out
 * 优化：可变宽度段按线宽分组合并连续段到同一条路径，减少 stroke() 调用
 * @param {CanvasRenderingContext2D} ctx
 * @param {Array} strokes - 笔画数组
 * @param {Object} options
 * @param {Object} [options.penManager] - RealPenManager 实例（笔锋渲染）
 *
 * 注意：这里曾经声明过一个 `options.renderScale`（JSDoc 有、函数体从未读取）。
 * 线宽在书写时已按当时的缩放折算进 `stroke.lineWidth`，渲染侧不需要再乘缩放。
 * 若将来真要按缩放重算线宽，必须连 `PenTessellator._build_runs(ts, scaleRatio)`
 * 一起改（该参数当前恒为 1，见 `tessellator_render_stroke(ctx, ts, 1)`）。
 */
export async function renderStrokesToContext(ctx, strokes, options = {}) {
    if (strokes.length === 0) return;

    const DRAW_CONFIG = window.DRAW_CONFIG;
    const penManager = options.penManager || null;

    resetContextState();

    updateContextState(ctx, {
        lineCap: 'round',
        lineJoin: 'round'
    });

    let currentEraserShape = 'round';
    const pen_effect = getPenEffectMode();

    let batchActive = false;
    let batchColor = null;
    let batchLineWidth = 0;
    let batchIsErase = false;
    let batchPrevMidX = 0;
    let batchPrevMidY = 0;

    const batch_flush = () => {
        if (batchActive) {
            ctx.stroke();
            batchActive = false;
        }
    };

    for (const stroke of strokes) {
        if (!stroke.points || stroke.points.length < 1) continue;

        const hasStoredWidths = stroke.storedWidths && stroke.storedWidths.length > 0;
        const hasVariableWidths = stroke.variableWidths && stroke.variableWidths.length > 0;
        const strokeColor = stroke.color || DRAW_CONFIG.penColor;
        let baseLineWidth;
        if (stroke.type === 'erase') {
            baseLineWidth = stroke.eraserSize || (stroke.eraserSizeRaw / (stroke.scale || 1));
        } else if (stroke.type === 'draw') {
            baseLineWidth = stroke.lineWidth || DRAW_CONFIG.penWidth;
        } else {
            baseLineWidth = stroke.lineWidth || (stroke.type === 'erase' ? DRAW_CONFIG.eraserSize : DRAW_CONFIG.penWidth);
        }

        if (stroke.type === 'erase') {
            batch_flush();
            updateContextState(ctx, {
                globalCompositeOperation: 'destination-out',
                fillStyle: '#000000',
                strokeStyle: '#000000'
            });
        } else {
            if (batchIsErase) batch_flush();
            updateContextState(ctx, {
                globalCompositeOperation: 'source-over'
            });

            if (pen_effect !== 'off' && stroke.type === 'draw' && penManager) {
                batch_flush();
                if (!window.batchDrawManager?.ellipseMode) {
                    const tessellated = penManager.build_tessellated_stroke(stroke, pen_effect);
                    if (tessellated) {
                        penManager.render_tessellated_stroke(ctx, tessellated, 1);
                        continue;
                    }
                }
            }

            updateContextState(ctx, {
                strokeStyle: strokeColor
            });
            batchColor = strokeColor;
            batchIsErase = false;
        }

        if (hasStoredWidths || hasVariableWidths) {
            batch_flush();
            if (stroke.type === 'erase') {
                const eraser = window.__eraser;
                if (eraser) eraser.renderEraseStroke(ctx, stroke, baseLineWidth);
                continue;
            }

            if (window.batchDrawManager?.ellipseMode) {
                for (let i = 0; i < stroke.points.length; i++) {
                    const point = stroke.points[i];
                    const lineWidth = _point_width(stroke, i, hasStoredWidths, hasVariableWidths, baseLineWidth);
                    _render_segment_ellipse(ctx, point.fromX, point.fromY, point.toX, point.toY, lineWidth, strokeColor);
                }
                continue;
            }

            // 按「线宽 run」渲染：run 的切分判据与逐点版本完全一致
            //（每个点都与 run 起始宽度比较，差 ≥ 0.5 另起一段），分段结果
            // 与每段 Path2D 都按笔画缓存，同一笔在多块瓦片/多次重建间只算一遍。
            const runs = _segment_runs(stroke, stroke.points, hasStoredWidths, hasVariableWidths, baseLineWidth);
            for (let r = 0; r < runs.length; r++) {
                const run = runs[r];
                updateContextState(ctx, { lineWidth: run.width });
                ctx.stroke(_run_path(stroke, run, r));
            }
            continue;
        }

        if (stroke.type === 'erase') {
            batch_flush();
            const eraser = window.__eraser;
            if (eraser) eraser.renderEraseStroke(ctx, stroke, baseLineWidth);
            continue;
        }

        if (window.batchDrawManager?.ellipseMode) {
            if (batchActive) batch_flush();
            batchColor = strokeColor;
            batchIsErase = (stroke.type === 'erase');
            for (let i = 0; i < stroke.points.length; i++) {
                const p = stroke.points[i];
                _render_segment_ellipse(ctx, p.fromX, p.fromY, p.toX, p.toY, baseLineWidth, strokeColor);
            }
            continue;
        }

        if (!batchActive ||
            batchIsErase !== (stroke.type === 'erase') ||
            batchColor !== strokeColor ||
            Math.abs(baseLineWidth - batchLineWidth) >= 0.5) {
            batch_flush();
            updateContextState(ctx, { lineWidth: baseLineWidth });
            batchLineWidth = baseLineWidth;
            batchColor = strokeColor;
            batchIsErase = (stroke.type === 'erase');

            const pts = stroke.points;
            const path = _get_stroke_path(stroke);
            ctx.stroke(path);
            const lastPt = pts[pts.length - 1];
            batchPrevMidX = (lastPt.fromX + lastPt.toX) / 2;
            batchPrevMidY = (lastPt.fromY + lastPt.toY) / 2;
            // ⚠️ 这里**绝不能**置 batchActive=true 去"激活"下面的 else 分支：
            // 那条分支是按「同一笔的连续段」写的，拿它拼接**不同笔画**会
            //  1) 用 lineTo 把上一笔末点连到本笔首点（两笔间出现直线）；
            //  2) 整批只在最后一次 stroke() 上色，换色的笔会被最后一种颜色吞掉。
            // 每笔各走一次缓存 Path2D 才是正确且更快的路径（没有逐段 JS 建路径）。
        } else {
            const pts = stroke.points;
            if (!batchActive) {
                batchActive = true;
                ctx.beginPath();
                ctx.moveTo(batchPrevMidX, batchPrevMidY);
            }
            ctx.lineTo(pts[0].fromX, pts[0].fromY);
            let midX = (pts[0].fromX + pts[0].toX) / 2;
            let midY = (pts[0].fromY + pts[0].toY) / 2;
            ctx.lineTo(midX, midY);
            for (let i = 1; i < pts.length; i++) {
                const nmidX = (pts[i].fromX + pts[i].toX) / 2;
                const nmidY = (pts[i].fromY + pts[i].toY) / 2;
                ctx.moveTo(midX, midY);
                ctx.quadraticCurveTo(pts[i].fromX, pts[i].fromY, nmidX, nmidY);
                midX = nmidX;
                midY = nmidY;
            }
            batchPrevMidX = midX;
            batchPrevMidY = midY;
        }
    }

    batch_flush();

    updateContextState(ctx, {
        globalCompositeOperation: 'source-over',
        lineCap: 'round',
        lineJoin: 'round'
    });
}
