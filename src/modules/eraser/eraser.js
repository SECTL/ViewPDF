import { stroke_geometry_version } from '../canvas/stroke-cache.js';

/**
 * 橡皮擦路径缓存：擦除几何只由点集与各点宽度决定（内容坐标），
 * 与瓦片 / DPR / 缩放无关。同一笔在「命中瓦片数 × 重建次数」上复用同一条
 * Path2D，而不是每块瓦片都从第一个点重新逐段 rect/lineTo。
 *
 * 版本判据：点数组长度 + 首尾点标识 + 宽度数组标识/长度 + 共享几何代次
 *（原地改写坐标或宽度后由 invalidate_stroke_path_cache() 统一作废）。
 */
let _erasePathCache = new WeakMap();

function _erase_path(stroke, baseLineWidth) {
    const pts = stroke.points;
    const first = pts[0];
    const last = pts[pts.length - 1];
    const version = stroke_geometry_version();
    const cached = _erasePathCache.get(stroke);
    if (cached && cached.version === version &&
        cached.n === pts.length && cached.first === first && cached.last === last &&
        cached.stored === stroke.storedWidths &&
        cached.storedLen === (stroke.storedWidths ? stroke.storedWidths.length : 0) &&
        cached.variable === stroke.variableWidths &&
        cached.variableLen === (stroke.variableWidths ? stroke.variableWidths.length : 0) &&
        cached.base === baseLineWidth) {
        return cached.path;
    }

    const path = new Path2D();
    for (let i = 0; i < pts.length; i++) {
        const pt = pts[i];
        let w;
        if (stroke.storedWidths && stroke.storedWidths.length > 0 && stroke.storedWidths[i] !== undefined) {
            w = stroke.storedWidths[i];
        } else if (stroke.variableWidths && stroke.variableWidths.length > 0 && stroke.variableWidths[i] !== undefined) {
            w = stroke.variableWidths[i];
        } else {
            w = baseLineWidth;
        }
        renderEraseSegment(path, pt.fromX, pt.fromY, pt.toX, pt.toY, w);
    }

    _erasePathCache.set(stroke, {
        version,
        n: pts.length, first, last,
        stored: stroke.storedWidths,
        storedLen: stroke.storedWidths ? stroke.storedWidths.length : 0,
        variable: stroke.variableWidths,
        variableLen: stroke.variableWidths ? stroke.variableWidths.length : 0,
        base: baseLineWidth,
        path
    });
    return path;
}

/**
 * 把一段擦除几何追加到 target（CanvasRenderingContext2D 或 Path2D）。
 * 两者都实现 rect / moveTo / lineTo / closePath，所以同一个构建函数
 * 既能画进当前路径，也能画进可缓存的 Path2D。
 */
export function renderEraseSegment(target, fromX, fromY, toX, toY, lineWidth) {
    const hw = lineWidth / 2;
    const dx = toX - fromX;
    const dy = toY - fromY;
    target.rect(fromX - hw, fromY - hw, lineWidth, lineWidth);
    target.rect(toX - hw, toY - hw, lineWidth, lineWidth);
    if (dx !== 0 || dy !== 0) {
        if ((dx >= 0) === (dy >= 0)) {
            target.moveTo(fromX + hw, fromY - hw);
            target.lineTo(fromX - hw, fromY + hw);
            target.lineTo(toX - hw, toY + hw);
            target.lineTo(toX + hw, toY - hw);
        } else {
            target.moveTo(fromX - hw, fromY - hw);
            target.lineTo(fromX + hw, fromY + hw);
            target.lineTo(toX + hw, toY + hw);
            target.lineTo(toX - hw, toY - hw);
        }
        target.closePath();
    }
}

export function renderEraseStroke(ctx, stroke, baseLineWidth) {
    ctx.fill(_erase_path(stroke, baseLineWidth));
}
