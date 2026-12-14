/**
 * open-perf-wiring.mjs —— 打开链路性能改动的接线守卫
 *
 * 守护三件事（都由实测数字驱动，见 dev-tools/perf/README.md）：
 *   A2 渲染线程预热：ensure_document 在 open() 起点 fire-and-forget 启动，
 *      不 await —— 否则它又变成首帧前的串行等待
 *   A4/S3 panelSettle：面板只做 transform 动画（不改变布局宽度），
*      等待从定值 400 → 120 → S3 的「连续两帧 clientWidth 相同」（≈1 帧），
*      只在宽度真的读不到的极端场面落到 900ms 上限
 *   缓存 id 锁定：URL 路径的 md5 后台回填，批注缓存 id 不能在会话中途漂移
 *
 * 纯源码守卫：这几条都是「调用是否带 await / 常量是多少 / id 是否锁定」的问题，
 * 文本断言足够；变异文件证明每条都能被对应改动触发。
 */
import fs from 'node:fs';
import { read_reader_source } from './_reader-source.mjs';

const DR = read_reader_source().replace(/\r\n/g, '\n');
let pass = 0, fail = 0;
const ok = (label, cond) => {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label); }
};

/** 花括号配平切方法体（仓库惯用）：缩进匹配 + 计数，不受方法内部 `}` 影响 */
function extractMethod(src, signature) {
    const lines = src.split('\n');
    const re = new RegExp('^    ' + signature.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    let depth = 0, start = -1, end = -1;
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法: ' + signature);
    return lines.slice(start, end + 1).join('\n');
}

const openBody = extractMethod(DR, 'async open(folder_index, page_index = 0) {');
const settleBody = extractMethod(DR, '_wait_panel_settled(panel) {');
const cacheIdBody = extractMethod(DR, '_get_annotations_cache_id() {');

ok('open() 里存在渲染线程预热', /_ensure_render_host\(\)/.test(openBody));
ok('预热 fire-and-forget：ensure_document 不带 await',
    /\.then\(\(host\) => \{[\s\S]{0,200}?host\.ensure_document\(folder\.pdfDoc\)\.catch\(/.test(openBody)
    && !/await\s+host\.ensure_document/.test(openBody));
ok('预热失败静默回退（不阻断 open）',
    /host\.ensure_document\(folder\.pdfDoc\)\.catch\(\(\) => \{\}\);[\s\S]{0,80}?\.catch\(\(\) => \{\}\)/.test(openBody));
ok('预热在加载层显示之前（与 DOM 构建并行）',
    openBody.indexOf('ensure_document') < openBody.indexOf('_show_reader_loading'));

// S3：兜底不再是定值 120ms，而是「连续两帧 clientWidth 相同」——transform 不改变
// 布局宽度，第一帧即可读到终态宽度；定值兜底只是把一个已稳定的事实再等 120ms。
// 900ms 是「宽度永远读不到」的极端上限，平时根本走不到。
ok('panelSettle 用连续两帧宽度判定稳定（不是定值 120ms）',
    /let last_w = -1;/.test(settleBody)
    && /const probe = \(\) => \{/.test(settleBody)
    && /const w = panel\.clientWidth;/.test(settleBody)
    && /if \(w > 0 && w === last_w\) \{ finish\(\); return; \}/.test(settleBody)
    && !/setTimeout\(finish, 120\)/.test(settleBody));
ok('panelSettle 仍有极端场面上限（宽度读不到时不会挂死首屏）',
    /setTimeout\(finish, 900\)/.test(settleBody));
ok('width 探针用 rAF 逐帧推进（读完一帧再读下一帧）',
    /last_w = w;\s*\n\s*this\._panel_settle_raf = requestAnimationFrame\(probe\);/.test(settleBody));
ok('finish 取消在途 rAF（否则 probe 在 settle 后继续排队）',
    /cancelAnimationFrame\(this\._panel_settle_raf\)/.test(settleBody));
ok('注释说明 transform 不改变布局宽度（防止有人改回等动画）',
    /transform \*\*不改变布局宽度\*\*/.test(DR));
ok('panelSettle 仍监听 transitionend（布局动画回来时仍生效）',
    /addEventListener\('transitionend'/.test(settleBody));

ok('批注缓存 id 在会话内锁定（早返回守卫存在）',
    /if \(folder\._annotations_cache_id\) return folder\._annotations_cache_id;/.test(cacheIdBody));
ok('缓存 id 锁定发生在 md5 之前判定',
    cacheIdBody.indexOf('_annotations_cache_id') < cacheIdBody.indexOf('fileMd5'));

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exitCode = fail ? 1 : 0;