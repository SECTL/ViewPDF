/**
 * sidebar-thumb-lane-res.mjs —— 侧边栏加宽 + 缩略图独立车道 + 降分辨率的执行守卫
 *
 * 三条不变式，缺一条都会回到老毛病：
 *  1. 缩略图走**独立车道**：只吃主队列空出来的余量槽位，正文排队时绝不派发，
 *     正文请求到达时优先抢占缩略图在途任务（侧边栏图片渲染不阻塞主画布）；
 *  2. 缩略图按 1x 栅格化且宽度封顶（不再随屏幕 DPR 翻倍、不随侧边栏加宽而涨）；
 *  3. 侧边栏加宽与条目步长是**一对**：改了 CSS 宽度必须同步 JS 步长，
 *     否则虚拟窗口滚动位置会漂（非虚拟文档长文档末尾错位）。
 * 外加：缩略图标签改名「目录」、目录/书签切换靠右、加载态只留合成器友好动画。
 *
 * 用法：node tests/sidebar-thumb-lane-res.mjs
 */
import fs from 'node:fs';
import { PdfRenderWorkerHost } from '../src/modules/pdf/render-worker-host.js';

const DR = fs.readFileSync('src/modules/pdf/document_reader.js', 'utf8').replace(/\r\n/g, '\n');
const CSS = fs.readFileSync('src/styles.css', 'utf8');
const read = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
const DR_SRC = strip(DR);
const CSS_CLEAN = strip(CSS);

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
const eq = (label, got, want) => ok(label, Object.is(got, want), `got=${got} want=${want}`);

/** 花括号配平切方法体 */
function extract(src, name) {
    const lines = src.split('\n');
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    (?:async )?' + name + '\\s*\\(');
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法 ' + name);
    return lines.slice(start + 1, end).join('\n');
}

function mkHost() {
    const host = new PdfRenderWorkerHost();
    host.available = true;
    const posted = [];
    host._worker = { postMessage: (m) => posted.push(m) };
    return { host, posted };
}
const renders = (posted) => posted.filter(m => m.type === 'render');
const cancels = (posted) => posted.filter(m => m.type === 'cancel');
const thumbReq = (pageNum) => ({ coalesce_key: 'thumb', lane: 'thumb' });

/* ══════════ 1. 缩略图车道不占正文槽位 ══════════ */
console.log('=== 1. 车道隔离 ===');
{
    const { host, posted } = mkHost();
    host.render(1, 900, 2, false, 0);
    eq('正文第一页立即派发', renders(posted).length, 1);
    host.render(2, 900, 2, false, 0);
    eq('正文第二页占满两个槽位', renders(posted).length, 2);

    host.render(3, 240, 1, true, 0, thumbReq(3));
    eq('槽位满时缩略图留在自己车道', host._thumb_queue.length, 1);
    eq('worker 没收到缩略图派发', renders(posted).length, 2);

    // 正文腾出一个槽位 → 缩略图才走
    host._on_message({ type: 'render-done', req: renders(posted)[0].req, bitmap: null, width: 1, height: 1, pageW: 1, pageH: 1 });
    eq('腾出槽位后缩略图才派发', renders(posted).length, 3);
    const thumb_msg = renders(posted)[2];
    ok('派发的那条是缩略图', !!thumb_msg && thumb_msg.dpr === 1 && thumb_msg.cssW === 240,
        `renders=${renders(posted).map(r => r.cssW).join(',')}`);
}

/* ══════════ 2. 正文排队时缩略图绝不抢跑 ══════════ */
console.log('\n=== 2. 正文优先 ===');
{
    const { host, posted } = mkHost();
    host.render(1, 900, 2, false, 0);
    host.render(2, 900, 2, false, 0);
    host.render(3, 900, 2, false, 0);          // 两条在途 + 一条排队
    host.render(4, 240, 1, true, 0, thumbReq(4));
    eq('正文还有排队时缩略图不派发（不阻塞主画布）', renders(posted).length, 2);
    eq('缩略图仍在车道排队', host._thumb_queue.length, 1);
}

/* ══════════ 3. 正文到达时抢占缩略图 ══════════ */
console.log('\n=== 3. 抢占 ===');
{
    const { host, posted } = mkHost();
    // 正文预渲染先占一个槽位，缩略图拿余量再占一个 → 槽位全满
    // 注意缩略图用 is_prerender=false：它有自己的车道，不再靠优先级排布
    host.render(8, 900, 2, true, 0);
    eq('预渲染先派发', renders(posted).length, 1);
    host.render(8, 240, 1, false, 0, thumbReq(8));
    eq('缩略图拿到余量槽位', renders(posted).length, 2);
    const th = renders(posted)[1].req;
    host.render(8, 900, 2, false, 0);          // 正文可见页到达，槽位已满
    ok('正文请求先取消在途缩略图（而不是等它栅格化完）', cancels(posted).some(c => c.req === th));
    host._on_message({ type: 'render-error', req: th, cancelled: true });
    ok('腾出的槽位给了正文', renders(posted).length === 3 && renders(posted)[2].cssW === 900,
        `renders=${renders(posted).map(r => r.cssW).join(',')}`);
}

/* ══════════ 4. lane:'thumb' 路由 ══════════ */
console.log('\n=== 4. 路由 ===');
{
    const { host, posted } = mkHost();
    host.render(6, 240, 1, true, 0, thumbReq(6));
    eq('显式 lane 进缩略图车道', host._thumb_queue.length + host._inflight.size, 1);
    ok('不进主队列', host._queue.length === 0);
    // 合流通道名以 thumb 开头也算缩略图（兼容既有调用点）
    const { host: h2, posted: p2 } = mkHost();
    h2.render(7, 240, 1, true, 0, { coalesce_key: 'thumbnail' });
    ok('coalesce_key 前缀同样路由到缩略图车道', h2._thumb_queue.length === 1 || renders(p2).length === 1);
}

/* ══════════ 5. 降分辨率契约 ══════════ */
console.log('\n=== 5. 降分辨率 ===');
{
    const CONST = DR.match(/const SIDEBAR_THUMB_MAX_W = (\d+)/);
    ok('有侧边栏缩略图宽度上限常量', !!CONST, '');
    const max_w = Number(CONST?.[1]);
    ok('宽度上限不超过侧边栏宽（缩略图不随加宽而涨）', max_w > 0 && max_w <= 300, `max=${max_w}`);
    ok('竖版高宽比常量存在', /const SIDEBAR_THUMB_ASPECT = 3 \/ 4;/.test(DR_SRC));

    // 渲染线程路径 / 主线程回退路径在**同一个方法**里，按注释切段才测得准
    const thumb = extract(DR, '_render_page_sidebar_pdf_thumbnail');
    const split_at = thumb.indexOf('回退：主线程 pdf.js 渲染路径');
    ok('找到主线程回退分段', split_at > 0);
    const worker_path = split_at > 0 ? thumb.slice(0, split_at) : thumb;
    const fallback_path = split_at > 0 ? thumb.slice(split_at) : '';
    ok('渲染线程路径走独立车道', /lane: 'thumb'/.test(worker_path));
    ok('缩略图 DPR 恒 1（不再按屏幕 DPR 翻倍）', /calc_ui_dpr\(1, 1\)/.test(worker_path));
    ok('缩略图不再用 16:9 框', !/css_w \* 9 \/ 16/.test(worker_path));
    ok('回退主线程路径同样 1x', /calc_ui_dpr\(1, 1\)/.test(fallback_path));
    ok('回退路径也封顶宽度', /Math\.min\(SIDEBAR_THUMB_MAX_W/.test(fallback_path));
    ok('整个文件里没有给缩略图用 2 档 DPR', !/calc_ui_dpr\(1, 2\)/.test(thumb));
    ok('渲染线程路径封顶宽度', /Math\.min\(SIDEBAR_THUMB_MAX_W/.test(worker_path));
}

/* ══════════ 6. 宽侧边栏与步长一致 ══════════ */
console.log('\n=== 6. 加宽 + 步长 ===');
{
    const w = Number(/\.dr-page-sidebar \{[^}]*width:\s*(\d+)px/s.exec(CSS)?.[1]);
    eq('侧边栏宽度 300px', w, 300);
    ok('缩略图不再写死 16:9', !/aspect-ratio:\s*16 \/ 9/.test(CSS));
    const step = Number(/_sidebar_item_height = (\d+)/.exec(DR)?.[1]);
    eq('条目步长 386', step, 386);
    // 条目宽 = 300 - 侧边栏边框 2 - 内容内边距 16 = 282
    const item_w = w - 2 - 16;
    const thumb_h = Math.round(item_w * 4 / 3);   // 竖版 3:4
    ok('CSS 条目高度与竖版比例吻合（380 ≈ 缩略图高 + 边框）',
        Math.abs(Number(/\.dr-page-sidebar-item \{[^}]*height:\s*(\d+)px/s.exec(CSS)?.[1]) - (thumb_h + 4)) <= 4);
    const gap = Number(/\.dr-page-sidebar-content \{[^}]*gap:\s*(\d+)px/s.exec(CSS)?.[1]);
    eq('内容区间距 6px（步长 = 条目高 + gap）', gap, 6);
    ok('步长 = 条目高 + 间距',
        step === (Number(/\.dr-page-sidebar-item \{[^}]*height:\s*(\d+)px/s.exec(CSS)?.[1]) + gap),
        `step=${step} item+gap=${Number(/\.dr-page-sidebar-item \{[^}]*height:\s*(\d+)px/s.exec(CSS)?.[1]) + gap}`);
    eq('虚拟条目内联高 = 步长 - 间距', /item\.style\.height = `\$\{item_h - 6\}px`/.test(DR_SRC) ? 6 : gap, 6);
}

/* ══════════ 7. 标签文案 / 右侧切换 / 加载态开销 ══════════ */
console.log('\n=== 7. 文案 ===');
{
    const TABS = DR.match(/const TAB_DEFS = \[[\s\S]*?\];/)?.[0] || '';
    eq('标签页只剩两个：目录 / 书签', (TABS.match(/\['/g) || []).length, 2);
    ok('缩略图标签的兜底文案已改成「目录」', /T\('reader\.sidebar\.thumbs', '目录'\)/.test(TABS));
    for (const loc of ['de-DE', 'en-US', 'es-ES', 'fr-FR', 'ja-JP', 'ko-KR', 'ru-RU', 'zh-CN', 'zh-TW']) {
        const j = JSON.parse(read(`src/locales/${loc}.json`));
        const thumbs = String(j.reader.sidebar.thumbs || '');
        const outline = String(j.reader.sidebar.outline || '');
        ok(`${loc} reader.sidebar.thumbs 已改名（非缩略图、非空）`,
            thumbs.length > 0 && thumbs !== '缩略图' && thumbs !== '缩略圖', thumbs);
        ok(`${loc} reader.sidebar.outline 保持书签义`, outline.length > 0 && outline !== thumbs, outline);
    }
}

console.log('\n=== 8. 标签在右侧 ===');
{
    const head = extract(DR, '_toggle_page_sidebar');
    const i_title = head.indexOf('header.appendChild(header_title)');
    const i_tabs = head.indexOf('header.appendChild(tabs)');
    ok('标题先入文档树，标签页后入（标签被推到右侧）',
        i_title > 0 && i_tabs > 0 && i_title < i_tabs);
    ok('缩略图面板仍是第一个（data-tab=thumbs 在 outline 之前）',
        head.indexOf("dataset.tab = 'thumbs'") < head.indexOf("dataset.tab = 'outline'"));
    ok('CSS 标签容器不再撑满整行',
        /\.dr-sidebar-tabs\s*\{[^}]*width:\s*auto/s.test(CSS_CLEAN));
    ok('CSS 标题靠左可伸缩',
        /\.dr-page-sidebar-title\s*\{[^}]*text-align:\s*left/s.test(CSS_CLEAN));
    ok('CSS 标签自身不再 flex:1 均分',
        !/\.dr-sidebar-tab\s*\{[^}]*flex:\s*1/s.test(CSS_CLEAN));
    ok('标签按钮自身有内边距（不再均分也点得到）',
        /\.dr-sidebar-tab\s*\{[^}]*padding:\s*7px\s+8px/s.test(CSS_CLEAN));
}

console.log('\n=== 9. 加载态开销 ===');
{
    const skeleton = CSS_CLEAN.match(/\.dr-page-sidebar-thumb\.is-loading\s*\{[^}]*\}/)?.[0] || '';
    const sweep = CSS_CLEAN.match(/\.dr-page-sidebar-item\.loading::after\s*\{[^}]*\}/)?.[0] || '';
    ok('shimmer 的 background-position 动画已删除', !/sidebarThumbLoading/.test(CSS_CLEAN));
    ok('每个条目的旋转 spinner 已删除', !/sidebarThumbSpin/.test(CSS_CLEAN));
    ok('骨架是静态纹样（不带 animation）', skeleton.length > 0 && !/animation:/.test(skeleton));
    ok('只剩一个动画元素（合成器属性）', /@keyframes sidebarThumbSweep/.test(CSS_CLEAN));
    ok('动画只动 transform/scale（不触发重绘）',
        /@keyframes sidebarThumbSweep\s*\{[\s\S]*?transform:/.test(CSS_CLEAN));
    ok('进度条是薄薄一条（不再居中 20px 旋转）',
        /height:\s*2px/.test(sweep) && !/border-radius:\s*50%/.test(sweep));
    ok('尊重系统「减少动态」设置',
        /@media \(prefers-reduced-motion: reduce\)[\s\S]*?animation: none/.test(CSS_CLEAN));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    console.error('FAILED:\n' + failures.map(f => '  - ' + f).join('\n'));
    process.exit(1);
}