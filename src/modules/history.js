/**
 * 撤销/重做系统 - 命令模式实现
 * 管理 undo/redo 栈，支持命令压缩快照
 */
export const MAX_HISTORY_STEPS = 50;

/**
 * 历史栈的字节预算。
 *
 * 条数上限看不见「单条有多重」：SnapshotCommand 持有两张整画布 PNG
 * data URL（各可达数 MB）与两份笔画数组，ClearCommand 持有整份笔画 +
 * 底图 URL。只按 100 条裁剪时，栈可以长期占住数百 MB 内存。
 * 预算按命令的**估算负载**裁剪最旧的命令（与条数上限同一方向：
 * 丢掉的都是最老、最不可能是用户下一步要撤销的）。
 */
export const MAX_HISTORY_BYTES = 32 * 1024 * 1024;

const _command_bytes_cache = new WeakMap();

function _estimate_stroke_bytes(stroke) {
    if (!stroke || typeof stroke !== 'object') return 0;
    // 粗粒度估算即可：目的是给栈一个量级正确的上限，不是精确统计。
    let bytes = 64;
    if (Array.isArray(stroke.points)) bytes += stroke.points.length * 64;
    if (Array.isArray(stroke.storedWidths)) bytes += stroke.storedWidths.length * 8;
    if (Array.isArray(stroke.variableWidths)) bytes += stroke.variableWidths.length * 8;
    return bytes;
}

function _estimate_command_bytes(cmd) {
    if (!cmd || typeof cmd !== 'object') return 0;
    const cached = _command_bytes_cache.get(cmd);
    if (cached !== undefined) return cached;
    let bytes = 0;
    for (const key of ['beforeImageURL', 'afterImageURL', 'savedBaseImageURL']) {
        const v = cmd[key];
        // data URL 是 UTF-16 字符串，按每字符 2 字节计
        if (typeof v === 'string') bytes += v.length * 2;
    }
    for (const key of ['beforeStrokes', 'afterStrokes', 'savedStrokeHistory']) {
        const arr = cmd[key];
        if (Array.isArray(arr)) {
            for (const s of arr) bytes += _estimate_stroke_bytes(s);
        }
    }
    if (cmd.stroke) bytes += _estimate_stroke_bytes(cmd.stroke);
    _command_bytes_cache.set(cmd, bytes);
    return bytes;
}

/**
 * 按字节预算裁剪列表首部（最旧的命令），至少保留最新一条：
 * 刚执行的那条是用户下一步要撤销的，不能因为单条超预算就丢掉。
 */
function _history_trim_list_by_bytes(list) {
    let total = 0;
    for (const cmd of list) total += _estimate_command_bytes(cmd);
    while (list.length > 1 && total > MAX_HISTORY_BYTES) {
        total -= _estimate_command_bytes(list.shift());
    }
}

let history_state = {
    undo_list: [],
    redo_list: [],
    is_executing: false,
    on_state_change: null
};

/**
 * 初始化历史管理器
 * @param {Object} [options] - 配置项，on_state_change: 状态变化回调
 */
export function history_init_manager(options = {}) {
    // 切文档 / 首次打开：在途命令属于旧状态，作废但不让它的等待方挂起。
    _history_generation++;
    history_state.undo_list = [];
    history_state.redo_list = [];
    history_state.is_executing = false;
    history_state.on_state_change = options.on_state_change || null;
}

// 命令基类，定义 execute/undo/redo 接口
class Command {
    constructor(type) {
        this.type = type;
        this.timestamp = Date.now();
    }

    execute() {
        throw new Error('Command.execute() must be implemented');
    }

    undo() {
        throw new Error('Command.undo() must be implemented');
    }

    redo() {
        return this.execute();
    }

    can_compact() {
        return true;
    }
}

// 绘制命令：向 strokeHistory 添加或移除一笔
export class DrawCommand extends Command {
    constructor(options) {
        super('draw');
        this.stroke = options.stroke;
        this.strokeHistoryRef = options.strokeHistoryRef;
        this.redrawFn = options.redrawFn;
    }

    async execute(needRedraw = true) {
        if (!this.strokeHistoryRef.includes(this.stroke)) {
            this.strokeHistoryRef.push(this.stroke);
        }
        if (needRedraw && this.redrawFn) await this.redrawFn();
    }

    async undo() {
        const index = this.strokeHistoryRef.indexOf(this.stroke);
        if (index > -1) {
            this.strokeHistoryRef.splice(index, 1);
        }
        if (this.redrawFn) await this.redrawFn();
    }

    async redo() {
        await this.execute(true);
    }

    can_compact() {
        return true;
    }
}

// 清空命令：记录清空前全部笔画和底图，可一键恢复
export class ClearCommand extends Command {
    constructor(options) {
        super('clear');
        this.savedStrokeHistory = options.savedStrokeHistory || [];
        this.savedBaseImageURL = options.savedBaseImageURL || null;
        this.strokeHistoryRef = options.strokeHistoryRef;
        this.baseImageURLRef = options.baseImageURLRef;
        this.baseImageObjRef = options.baseImageObjRef;
        this.redrawFn = options.redrawFn;
        this.loadBaseImageFn = options.loadBaseImageFn;
    }

    async execute() {
        this.strokeHistoryRef.length = 0;
        this.baseImageURLRef.value = null;
        this.baseImageObjRef.value = null;
        if (this.redrawFn) await this.redrawFn();
    }

    async undo() {
        this.strokeHistoryRef.length = 0;
        this.savedStrokeHistory.forEach(s => this.strokeHistoryRef.push(s));

        this.baseImageURLRef.value = this.savedBaseImageURL;
        this.baseImageObjRef.value = null;

        if (this.savedBaseImageURL && this.loadBaseImageFn) {
            await this.loadBaseImageFn(this.savedBaseImageURL);
        } else if (this.redrawFn) {
            await this.redrawFn();
        }
    }

    async redo() {
        await this.execute();
    }

    can_compact() {
        return false;
    }
}

// 快照命令：用于压缩历史时的状态快照，记录压缩前后的状态
export class SnapshotCommand extends Command {
    constructor(options) {
        super('snapshot');
        this.beforeImageURL = options.beforeImageURL;
        this.afterImageURL = options.afterImageURL;
        this.beforeStrokes = options.beforeStrokes || [];
        this.afterStrokes = options.afterStrokes || [];
        this.strokeHistoryRef = options.strokeHistoryRef;
        this.baseImageURLRef = options.baseImageURLRef;
        this.baseImageObjRef = options.baseImageObjRef;
        this.redrawFn = options.redrawFn;
        this.loadBaseImageFn = options.loadBaseImageFn;
    }

    async execute() {
        this.strokeHistoryRef.length = 0;
        this.afterStrokes.forEach(s => this.strokeHistoryRef.push(s));
        this.baseImageURLRef.value = this.afterImageURL;
        this.baseImageObjRef.value = null;
        if (this.afterImageURL && this.loadBaseImageFn) {
            await this.loadBaseImageFn(this.afterImageURL);
        }
        if (this.redrawFn) await this.redrawFn();
    }

    async undo() {
        this.strokeHistoryRef.length = 0;
        this.beforeStrokes.forEach(s => this.strokeHistoryRef.push(s));
        this.baseImageURLRef.value = this.beforeImageURL;
        this.baseImageObjRef.value = null;
        if (this.beforeImageURL && this.loadBaseImageFn) {
            await this.loadBaseImageFn(this.beforeImageURL);
        }
        if (this.redrawFn) await this.redrawFn();
    }

    async redo() {
        await this.execute();
    }

    can_compact() {
        return false;
    }
}

const _history_pending_queue = [];
// 代次：切源 / 切页 / 清空历史时 +1。在途或排队的命令带着旧代次，
// 恢复执行时只结算 Promise、不再写进新栈（它们的 strokeHistoryRef 指向旧页）。
let _history_generation = 0;

/**
 * 执行命令并压入 undo 栈，清空 redo 栈
 * 当 undo 栈超过硬性上限（MAX_HISTORY_STEPS * 2）时强制裁剪
 * 若正在执行其他命令，命令会进入待执行队列；此时返回的 Promise
 * 会在该命令真正执行完成后才 resolve，保证调用方可以依赖
 * "命令已生效"这一事实再进行后续操作（如将笔画烘焙进 tile）
 * @param {Command} command - 待执行命令
 * @param {boolean} [needRedraw=true] - 是否需要重绘
 * @returns {Promise<void>}
 */
export function history_execute_command(command, needRedraw = true) {
    if (history_state.is_executing) {
        // Promise.withResolvers 在旧 WebView 中不可用，按能力检测回退到经典构造式。
        // resolve/reject 由 _history_run_command 出队后在 executor 之外调用，
        // 队列顺序与结算行为保持不变。
        let promise, resolve, reject;
        if (typeof Promise.withResolvers === 'function') {
            ({ promise, resolve, reject } = Promise.withResolvers());
        } else {
            promise = new Promise((res, rej) => { resolve = res; reject = rej; });
        }
        _history_pending_queue.push({ command, needRedraw, gen: _history_generation, resolve, reject });
        return promise;
    }
    return _history_run_command(command, needRedraw, _history_generation);
}

async function _history_run_command(command, needRedraw, gen = _history_generation) {
    let error = null;
    history_state.is_executing = true;
    // 排队期间发生了切源/切页/清空：这条命令的 strokeHistoryRef 指向旧页，
    // 根本不能执行（执行了就会把笔画写进旧数组/新栈），只结算 Promise。
    const stale = gen !== _history_generation;
    try {
        if (!stale) {
            await command.execute(needRedraw);
            // await 期间又发生了切换：同样不能回填新栈。
            if (gen === _history_generation) {
                history_state.undo_list.push(command);
                history_state.redo_list = [];

                const HARD_LIMIT = MAX_HISTORY_STEPS * 2;
                if (history_state.undo_list.length > HARD_LIMIT) {
                    console.warn(`undoStack 超过硬性上限(${HARD_LIMIT}), 强制裁剪`);
                    const excessCount = history_state.undo_list.length - MAX_HISTORY_STEPS;
                    history_state.undo_list.splice(0, excessCount);
                }
                _history_trim_list_by_bytes(history_state.undo_list);
            }
        }
    } catch (err) {
        error = err;
    } finally {
        history_state.is_executing = false;
    }

    history_handle_state_change();

    // 无论本条成功、失败还是已过期，都要结算队列里的下一条：
    // 调用方是 `await history_execute_command(...)`，漏掉一个就永久挂起。
    if (_history_pending_queue.length > 0) {
        const next = _history_pending_queue.shift();
        try {
            await _history_run_command(next.command, next.needRedraw, next.gen);
            next.resolve();
        } catch (err) {
            next.reject(err);
        }
    }
    if (error) throw error;
}

/**
 * 检查是否可以撤销
 * @returns {boolean}
 */
export function history_validate_undo() {
    return history_state.undo_list.length > 0;
}

/**
 * 检查是否可以重做
 * @returns {boolean}
 */
export function history_validate_redo() {
    return history_state.redo_list.length > 0;
}

/**
 * 执行撤销：弹出 undo 栈顶命令并调用 undo()
 *
 * 命令真正撤销失败时会把命令放回 undo 栈、从 redo 栈弹出，
 * 保证「栈的形状」与「画布实际状态」始终一致（否则会出现
 * 「redo 栈里躺着一条并未被撤销的命令」这种不可自愈的错位）。
 * @returns {Promise<Command|null>} 被撤销的命令，无命令可撤销时返回 null
 */
export async function history_handle_undo() {
    if (history_state.is_executing || history_state.undo_list.length === 0) return null;

    history_state.is_executing = true;
    let command;
    try {
        command = history_state.undo_list.pop();
        history_state.redo_list.push(command);
        // redo 栈同样设硬上限：它会被序列化进缓存文件，不能无界增长。
        // 超限时丢弃队首：redo_list 是 push 进来的，队首是**最早被撤销**的那条，
        // 队尾才是刚撤销、下一次 redo 会先拿到的那条。丢队首保留队尾，
        // 才不会让用户刚撤销的东西无法重做。
        const REDO_HARD_LIMIT = MAX_HISTORY_STEPS * 2;
        if (history_state.redo_list.length > REDO_HARD_LIMIT) {
            history_state.redo_list.shift();
        }
        _history_trim_list_by_bytes(history_state.redo_list);
        await command.undo();
    } catch (err) {
        if (command !== undefined) {
            history_state.redo_list.pop();
            history_state.undo_list.push(command);
        }
        throw err;
    } finally {
        history_state.is_executing = false;
    }

    history_handle_state_change();
    return command;
}

/**
 * 执行重做：弹出 redo 栈顶命令并调用 redo()
 *
 * 与 history_handle_undo 严格对称（undo 把命令从 undo 挪到 redo，本函数挪回来）。
 * 失败时同样回滚栈，理由见 history_handle_undo。
 * @returns {Promise<Command|null>} 被重做的命令，无命令可重做时返回 null
 */
export async function history_handle_redo() {
    if (history_state.is_executing || history_state.redo_list.length === 0) return null;

    history_state.is_executing = true;
    let command;
    try {
        command = history_state.redo_list.pop();
        history_state.undo_list.push(command);
        _history_trim_list_by_bytes(history_state.undo_list);
        await command.redo();
    } catch (err) {
        if (command !== undefined) {
            history_state.undo_list.pop();
            history_state.redo_list.push(command);
        }
        throw err;
    } finally {
        history_state.is_executing = false;
    }

    history_handle_state_change();
    return command;
}

/**
 * 清空 undo/redo 栈
 */
export function history_delete_all() {
    _history_generation++;   // 在途命令不再回填新栈
    history_state.undo_list = [];
    history_state.redo_list = [];
    history_handle_state_change();
}

/**
 * 获取 undo 栈引用
 * @returns {Array}
 */
export function history_fetch_undo_stack() {
    return history_state.undo_list;
}

export function history_handle_state_change() {
    if (history_state.on_state_change) {
        history_state.on_state_change({
            can_undo: history_validate_undo(),
            can_redo: history_validate_redo(),
            undoCount: history_state.undo_list.length,
            redoCount: history_state.redo_list.length
        });
    }
}

/**
 * 检查是否需要压缩（undo 栈超过 MAX_HISTORY_STEPS）
 * @returns {boolean}
 */
export function history_validate_compact() {
    return history_state.undo_list.length > MAX_HISTORY_STEPS;
}

/**
 * 获取需压缩的旧命令列表（超出 MAX_HISTORY_STEPS 的部分）
 * @returns {Array<Command>}
 */
export function history_fetch_commands_to_compact() {
    if (history_state.undo_list.length <= MAX_HISTORY_STEPS) {
        return [];
    }

    const compactCount = history_state.undo_list.length - MAX_HISTORY_STEPS;
    return history_state.undo_list.slice(0, compactCount);
}

/**
 * 将前 N 条旧命令替换为一条快照命令，完成压缩
 * @param {SnapshotCommand} snapshotCommand - 替换用的快照命令
 * @param {number} [explicitCount] - 显式指定压缩条数，不传则自动计算
 * @returns {boolean} 是否成功压缩
 */
export function history_format_compact(snapshotCommand, explicitCount) {
    const compactCount = explicitCount ?? (history_state.undo_list.length - MAX_HISTORY_STEPS);
    if (compactCount <= 0) return false;

    history_state.undo_list = [
        snapshotCommand,
        ...history_state.undo_list.slice(compactCount)
    ];
    // 压缩本身可能让栈越过字节预算（一条快照可持整画布图片），立即按预算收敛
    _history_trim_list_by_bytes(history_state.undo_list);

    history_handle_state_change();
    return true;
}

/**
 * 安全地重置执行锁定状态
 * 外部模块（如 blackboard 切换页面）需解锁时调用此方法而非直接修改 history_state
 */
export function history_reset_executing() {
    _history_generation++;   // 外部切页解锁：旧页的在途/排队命令全部作废
    history_state.is_executing = false;
}

/**
 * 裁剪 undo 栈首部 N 条记录（用于文档阅读器限制历史步数）
 * @param {number} maxSteps - 保留的最大步数
 */
export function history_trim_undo_front(maxSteps) {
    while (history_state.undo_list.length > maxSteps) {
        history_state.undo_list.shift();
    }
}

/**
 * 获取 undo 栈顶部命令（不移除）
 * @returns {Command|undefined}
 */
export function history_peek_undo() {
    return history_state.undo_list[history_state.undo_list.length - 1];
}

/**
 * 获取 redo 栈顶部命令（不移除）——重做跨页切换时需要先看栈顶命令属于哪页
 * @returns {Command|undefined}
 */
export function history_peek_redo() {
    return history_state.redo_list[history_state.redo_list.length - 1];
}

export { history_state };
