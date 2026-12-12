const _state = {
    strokeStyle: null,
    fillStyle: null,
    lineWidth: null,
    lineCap: null,
    lineJoin: null,
    globalCompositeOperation: null
};

export function resetContextState() {
    _state.strokeStyle = null;
    _state.fillStyle = null;
    _state.lineWidth = null;
    _state.lineCap = null;
    _state.lineJoin = null;
    _state.globalCompositeOperation = null;
}

export function updateContextState(ctx, props) {
    if (!props) return;
    // 调用方传的都是**部分**对象（如 {lineWidth}、{lineCap,lineJoin}）。
    // 未提及的键绝不能当成 undefined 写进 ctx、更不能把 undefined 记进缓存：
    //   - 浏览器虽会忽略 ctx.x = undefined（无效值），但每次调用都白写 4~6 次；
    //   - 缓存被毒成 undefined 后，去重优化完全失效；
    //   - 其它模块直接写 ctx.strokeStyle 时缓存会与真实 ctx 分叉。
    // 只处理 props 里真实存在的键。
    for (const key of ['strokeStyle', 'fillStyle', 'lineWidth',
        'lineCap', 'lineJoin', 'globalCompositeOperation']) {
        if (!(key in props)) continue;
        if (_state[key] !== props[key]) {
            ctx[key] = props[key];
            _state[key] = props[key];
        }
    }
}
