/**
 * Canvas 2D 上下文属性写入去重。
 *
 * 缓存按 **ctx 各一份**（WeakMap），而不是全局单例：同一帧里瓦片 ctx、
 * 离屏 ctx、覆盖层 ctx 会交错使用，单缓存记的是「上一次写过的上下文」，
 * 交错时会把 A 的 lineWidth 当成 B 的当前值而跳过写入（省一次写换来
 * 一次画错的颜色/线宽）。
 *
 * resetContextState() 保留原签名（外部模块直接改写 ctx 属性后要作废缓存），
 * 用代次实现：不需要枚举 WeakMap，下一次 updateContextState 发现代次
 * 不符就重建该 ctx 的缓存。
 */
const STATE_KEYS = ['strokeStyle', 'fillStyle', 'lineWidth',
    'lineCap', 'lineJoin', 'globalCompositeOperation'];

const _ctxStates = new WeakMap();
let _generation = 0;

function _fresh_state() {
    const s = { generation: _generation };
    for (const key of STATE_KEYS) s[key] = null;
    return s;
}

export function resetContextState() {
    _generation++;
}

export function updateContextState(ctx, props) {
    if (!ctx || !props || typeof ctx !== 'object') return;
    let state = _ctxStates.get(ctx);
    if (!state || state.generation !== _generation) {
        state = _fresh_state();
        _ctxStates.set(ctx, state);
    }
    // 调用方传的都是**部分**对象（如 {lineWidth}、{lineCap,lineJoin}）。
    // 未提及的键绝不能当成 undefined 写进 ctx、更不能把 undefined 记进缓存：
    //   - 浏览器虽会忽略 ctx.x = undefined（无效值），但每次调用都白写 4~6 次；
    //   - 缓存被毒成 undefined 后，去重优化完全失效；
    //   - 其它模块直接写 ctx.strokeStyle 时缓存会与真实 ctx 分叉。
    // 只处理 props 里真实存在的键。
    for (const key of STATE_KEYS) {
        if (!(key in props)) continue;
        if (state[key] !== props[key]) {
            ctx[key] = props[key];
            state[key] = props[key];
        }
    }
}
