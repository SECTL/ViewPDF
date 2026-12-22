import { renderStrokesToContext } from './stroke-renderer.js';

let _compactIdleId = null;

/**
 * 把画布编码成 PNG data URL，但优先走异步的 canvas.toBlob：
 * toDataURL 是**同步**整画布编码（离屏上限 3840 物理像素，主线程可被独占
 * 数百毫秒），toBlob 的编码由浏览器异步完成，期间主线程可以继续处理输入
 * 与合成。结果仍是 data URL 字符串 —— SnapshotCommand 的图片字段会被
 * 页面缩放（layout）与缓存序列化按字符串消费，表示形式不能改。
 * @param {HTMLCanvasElement} canvas
 * @returns {Promise<string>}
 */
function _canvas_to_data_url(canvas) {
    if (typeof canvas.toBlob !== 'function' || typeof FileReader === 'undefined') {
        return Promise.resolve(canvas.toDataURL('image/png'));
    }
    return new Promise((resolve) => {
        canvas.toBlob((blob) => {
            if (!blob) {
                resolve(canvas.toDataURL('image/png'));
                return;
            }
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => resolve(canvas.toDataURL('image/png'));
            reader.readAsDataURL(blob);
        }, 'image/png');
    });
}

/**
 * 创建历史压缩器
 * @param {Object} deps
 * @param {Object} deps.state - 全局状态
 * @param {Function} deps.cloneStrokeDeep
 * @param {Function} deps.fetchOffscreenCanvas
 * @param {Function} deps.releaseOffscreenCanvas
 * @param {Function} deps.renderAllStrokes
 * @param {Function} deps.loadBaseImage
 * @param {Function} deps.penManager
 * @param {Function} deps.historyValidateCompact
 * @param {Function} deps.historyFetchUndoStack
 * @param {Function} deps.historyFetchCommandsToCompact
 * @param {Function} deps.historyFormatCompact
 * @param {Function} deps.SnapshotCommand
 * @returns {{ initCompaction(), handleCompactStrokes(), cancelCompaction(), compactIdleId }}
 */
export function createHistoryCompactor(deps) {
    return {
        get compactIdleId() { return _compactIdleId; },

        initCompaction() {
            if (window.__HISTORY_ISOLATED) return;
            if (!deps.historyValidateCompact()) return;
            if (_compactIdleId !== null) return;

            const undoStack = deps.historyFetchUndoStack();
            if (undoStack.some(cmd => cmd.can_compact && !cmd.can_compact())) {
                console.log('检测到不可压缩的操作，跳过压缩');
                return;
            }

            _compactIdleId = requestIdleCallback(() => {
                _compactIdleId = null;
                this.handleCompactStrokes();
            }, { timeout: 2000 });
        },

        async handleCompactStrokes() {
            if (window.__HISTORY_ISOLATED) return;
            if (!deps.historyValidateCompact()) return;

            const undoStack = deps.historyFetchUndoStack();
            if (undoStack.some(cmd => cmd.can_compact && !cmd.can_compact())) {
                console.log('压缩执行前检测到不可压缩的操作，取消压缩');
                return;
            }

            const commandsToCompact = deps.historyFetchCommandsToCompact();
            if (commandsToCompact.length === 0) return;
            const compactTargetCount = commandsToCompact.length;

            const state = deps.state;
            const loadId = ++state.baseImageLoadId;
            state.compactSnapshotId = (state.compactSnapshotId || 0) + 1;
            const compactSnapshotId = state.compactSnapshotId;

            const frozenImageURL = state.baseImageURL;

            const strokesToCompactSet = new Set();
            commandsToCompact.forEach(cmd => {
                if (cmd.stroke) strokesToCompactSet.add(cmd.stroke);
            });
            const strokesToCompact = Array.from(strokesToCompactSet);

            if (!deps.historyValidateCompact()) {
                console.log('压缩期间撤销栈已变化，取消压缩');
                return;
            }

            const offscreen = deps.fetchOffscreenCanvas();
            const tempCtx = offscreen.ctx;
            const DRAW_CONFIG = window.DRAW_CONFIG;

            if (state.baseImageObj) {
                tempCtx.drawImage(state.baseImageObj, 0, 0, DRAW_CONFIG.canvasW, DRAW_CONFIG.canvasH);
            }

            // 渲染 + 异步编码都在同一个 try 里：任何一步抛错都必须归还离屏画布，
            // 否则它会永远被这个闭包引用（池也就少一张整页画布）。
            let afterImageURL;
            try {
                await renderStrokesToContext(tempCtx, strokesToCompact, {
                    penManager: deps.penManager()
                });
                // 异步编码：把整画布 PNG 编码移出同步块（见 _canvas_to_data_url）
                afterImageURL = await _canvas_to_data_url(offscreen.canvas);
            } catch (err) {
                deps.releaseOffscreenCanvas(offscreen);
                throw err;
            }

            // 校验放在异步编码之后：编码期间底图 / 快照可能被抢占，
            // 此时提交旧快照会覆盖更新的状态。编码本身只是白做一次。
            if (loadId !== state.baseImageLoadId) {
                deps.releaseOffscreenCanvas(offscreen);
                return;
            }
            if (compactSnapshotId !== state.compactSnapshotId) {
                console.log('压缩快照已过期,取消操作');
                deps.releaseOffscreenCanvas(offscreen);
                return;
            }
            // 编码一结束离屏画布就不再需要（图片从 data URL 加载，不读画布），
            // 立即归还池，而不是等 img.onload 才还。
            deps.releaseOffscreenCanvas(offscreen);

            // 深拷贝只在确定要提交时做：整份 strokeHistory 的点数组克隆是
            // 与画布面积无关的主线程重活，压缩被取消（loadId/快照过期）时
            // 原先也照付不误。必须深拷贝而不是引用：页面缩放会原地改写
            // 快照里的 beforeStrokes/afterStrokes，共享点对象会被缩放两次。
            const beforeStrokes = deps.cloneStrokeDeep(state.strokeHistory);

            const remainingStrokes = state.strokeHistory.filter(s => !strokesToCompactSet.has(s));
            state.strokeHistory.length = 0;
            remainingStrokes.forEach(s => state.strokeHistory.push(s));

            const afterStrokes = [...state.strokeHistory];

            const snapshotCmd = new deps.SnapshotCommand({
                beforeImageURL: frozenImageURL,
                afterImageURL,
                beforeStrokes,
                afterStrokes,
                strokeHistoryRef: state.strokeHistory,
                baseImageURLRef: { get value() { return state.baseImageURL; }, set value(v) { state.baseImageURL = v; } },
                baseImageObjRef: { get value() { return state.baseImageObj; }, set value(v) { state.baseImageObj = v; } },
                redrawFn: () => deps.renderAllStrokes(),
                loadBaseImageFn: (url) => deps.loadBaseImage(url)
            });

            deps.historyFormatCompact(snapshotCmd, compactTargetCount);

            state.baseImageURL = afterImageURL;
            state.baseImageObj = null;
            const img = new Image();
            img.onload = () => {
                if (loadId === state.baseImageLoadId) {
                    state.baseImageObj = img;
                    if (window.tileRenderer) window.tileRenderer.mark_all();
                }
            };
            img.onerror = () => {};
            img.src = afterImageURL;

            console.log('笔画已异步压缩，保留最近', deps.historyFetchUndoStack().length, '步可撤销');
        },

        cancelCompaction() {
            if (_compactIdleId !== null) {
                cancelIdleCallback(_compactIdleId);
                _compactIdleId = null;
            }
        }
    };
}
