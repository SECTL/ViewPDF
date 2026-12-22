/**
 * ctx-suppress.js —— 分层混合渲染的"只画非文字"机制（Stage 0 探针已验证）
 *
 * 探针结论（dev-tools/hybrid-probe-runner.mjs）：
 *   - pdf.js 6.5 **拒绝 Proxy canvas context**：它只取 ctx.canvas 然后自己
 *     重新 getContext，代理上的方法一次都没被调用。
 *   - 真 ctx 实例上覆盖 fillText/strokeText 后传给 page.render()：21 次
 *     文字调用全部命中覆盖，画布像素归零；其余绘制不受影响。
 *
 * 因此这里在真实 ctx 上做**实例级**覆盖，用完 delete 恢复原型方法。
 * shouldSuppress(ctx.font) 决定这一次 fillText 是否吞掉：
 *   - 字体已注册 FontFace → DOM 文字层会画，吞掉
 *   - 没有 FontFace（Type3 / 字体缺失）→ 不吞，让 pdf.js 画进 canvas
 *
 * 本模块是纯函数，不 import pdf.js，可直接 node 执行测试。
 */

/**
 * 字体判定缓存上限。font 字符串来自 PDF 内容流，种类与长度都由文档决定；
 * 不设上限时这个 Map 会随页面里出现的不同字体无界增长。超限后只做一次性
 * 判定、不再缓存（同一页的字体种类实际远小于该值）。
 */
const FONT_DECISION_CACHE_MAX = 256;

/**
 * @param {CanvasRenderingContext2D} ctx - 真实 2D context
 * @param {(font:string)=>boolean} shouldSuppress
 * @returns {{calls:{fillText:number,strokeText:number,suppressed:number}, restore:()=>void}}
 */
export function suppress_text_on_ctx(ctx, shouldSuppress) {
    const calls = { fillText: 0, strokeText: 0, suppressed: 0 };
    const origFill = ctx.fillText.bind(ctx);
    const origStroke = ctx.strokeText.bind(ctx);
    // pdf.js 每个字形都重设 ctx.font，但同一页里家族名高度重复。按 font 字符串
    // 缓存判定结果，避免每个字都跑一次 O(家族数) 的 includes。
    const cache = new Map();
    const decide = (font) => {
        if (cache.has(font)) return cache.get(font);
        let v = false;
        try { v = !!shouldSuppress(font); } catch (_) { /* 保守：不吞 */ }
        if (cache.size < FONT_DECISION_CACHE_MAX) cache.set(font, v);
        return v;
    };

    const make = (name, orig) => (...args) => {
        calls[name]++;
        if (decide(ctx.font)) { calls.suppressed++; return; }
        return orig(...args);
    };

    ctx.fillText = make('fillText', origFill);
    ctx.strokeText = make('strokeText', origStroke);

    return {
        calls,
        restore() {
            // 释放缓存的字体字符串：调用方可能长期持有返回句柄
            cache.clear();
            // 删掉实例自有属性，恢复原型上的原生方法
            try { delete ctx.fillText; } catch (_) {}
            try { delete ctx.strokeText; } catch (_) {}
        },
    };
}
