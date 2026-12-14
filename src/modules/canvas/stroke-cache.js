/**
 * 笔画几何缓存的共享代次。
 *
 * Path2D / 擦除路径都以**笔画对象标识**作键缓存，判据只看点数组长度与
 * 首尾点标识，看不到「原地改写坐标/线宽」。因此任何原地改写已有
 * stroke.points / storedWidths / variableWidths 的代码都必须让代次 +1
 * （统一入口 window.main_invalidate_stroke_geometry_caches 已接到
 * stroke-renderer.invalidate_stroke_path_cache）。
 *
 * 各缓存模块自己持有 WeakMap，代次只负责让所有缓存一起失效。
 */
let _version = 0;

export function stroke_geometry_version() {
    return _version;
}

export function bump_stroke_geometry_version() {
    _version++;
}
