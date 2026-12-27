/**
 * bitmap-display-transfer.mjs
 *
 * 守卫：零拷贝显示（ImageBitmapRenderingContext.transferFromImageBitmap）。
 *
 * 可见页的真实渲染在提交后本来就要 close 位图；把它直接交给 bitmaprenderer
 * 画布，合成器复用位图纹理，省掉一次整页 drawImage 上传（8K 下 409ms 量级）。
 * 本文件把真实的四个方法从阅读器源码切出来配 mock 执行，证明：
 *   1. transfer 成功时位图被画布接管、bmp 画布挂进页面、CSS 尺寸按页写入；
 *   2. 2D 画布被让出 backing store（width/height 归零），同一页只有一份纹理；
 *   3. 成图判定同时认 2D 画布和位图画布；
 *   4. 不支持 bitmaprenderer 时返回 false 且不动任何状态（回退 2D）；
 *   5. 清除后标志复位、位图画布释放。
 *
 * 用法：node tests/bitmap-display-transfer.mjs
 */
import { read_reader_source, extract_reader_method } from './_reader-source.mjs';

const ROOT = process.cwd();
const RAW = read_reader_source(ROOT);

let pass = 0, fail = 0;
function eq(label, got, want) {
    const good = Object.is(got, want);
    good ? pass++ : fail++;
    console.log((good ? 'PASS  ' : 'FAIL  ') + label +
        '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
}
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}

/* ══════════ mock ══════════ */

function make_bitmap_ctx(canvas) {
    return {
        transferred: [],
        transferFromImageBitmap(b) {
            this.transferred.push(b);
            b.transferred = true;
            // Chromium 真实语义：transfer 只替换输出位图，**不**更新画布的
            // width/height 内容属性（HTML 规范「set output bitmap」不触碰属性；
            // Blink 注释：replaces the output bitmap without changing Size()；
            // 只有内在尺寸跟随位图）。旧桩在这里把「属性变成位图尺寸」当成
            // 真实语义建模——守卫全绿却保护不了真机（2026-12-27 现场：属性被
            // clear 归零后任何 transfer 都无法恢复 → 成图判定永判「无内容」→
            // 补扫 force 死循环）。属性恢复是 _dr_transfer_to_display 自己的
            // 职责（用例 5 守卫的正是它）。
        },
    };
}

function make_canvas(support_bitmap = true, ctx2d = null) {
    return {
        width: 0,
        height: 0,
        style: {},
        className: '',
        parentNode: null,
        _ctx: null,
        getContext(kind) {
            if (kind === '2d') return ctx2d;
            if (kind !== 'bitmaprenderer' || !support_bitmap) return null;
            return this._ctx || (this._ctx = make_bitmap_ctx(this));
        },
    };
}

function make_document(support_bitmap = true) {
    return {
        created: [],
        createElement(tag) {
            const c = make_canvas(support_bitmap);
            c.tag = tag;
            this.created.push(c);
            return c;
        },
    };
}

function make_page_element() {
    return {
        children: [],
        appendChild(c) {
            c.parentNode = this;
            this.children.push(c);
        },
    };
}

/* ══════════ 从真实源码切方法 ══════════ */

function make_reader(doc) {
    const M = (name, params = []) => new Function('document',
        'return function ' + extract_reader_method(name).trim() + ';')(doc);
    const r = {
        _get_page_aspect: () => 595 / 842,
        _dr_bitmap_display_canvas: M('_dr_bitmap_display_canvas', ['page_data']),
        _dr_transfer_to_display: M('_dr_transfer_to_display', ['page_data', 'bitmap', 'css_w']),
        _dr_clear_display_bitmap: M('_dr_clear_display_bitmap', ['page_data']),
        _dr_page_has_display_content: M('_dr_page_has_display_content', ['page_data']),
    };
    return r;
}

function make_page_data() {
    return {
        page_element: make_page_element(),
        pdf_canvas: make_canvas(),
    };
}

/* ══════════ 1. 成功转移 ══════════ */
console.log('=== 1. transfer 成功 ===');
{
    const doc = make_document(true);
    const r = make_reader(doc);
    const pd = make_page_data();
    pd.pdf_canvas.width = 2048;
    pd.pdf_canvas.height = 2900;
    const bm = { width: 2048, height: 2900 };

    ok('transfer 返回 true', r._dr_transfer_to_display(pd, bm, 800) === true);
    ok('位图被画布接管', bm.transferred === true && pd._dr_bmp_ctx.transferred[0] === bm);
    ok('位图画布挂进页面', pd._dr_bmp_canvas.parentNode === pd.page_element);
    eq('CSS 宽按页宽写入', pd._dr_bmp_canvas.style.width, '800px');
    eq('CSS 高按宽高比写入', pd._dr_bmp_canvas.style.height,
        Math.ceil(800 / (595 / 842)) + 'px');
    eq('位图标志置位', pd._dr_bmp_active, true);
    eq('2D 画布让出 backing store（宽）', pd.pdf_canvas.width, 0);
    eq('2D 画布让出 backing store（高）', pd.pdf_canvas.height, 0);
    ok('成图判定认位图画布', r._dr_page_has_display_content(pd) === true);

    // 第二次转移复用同一块位图画布
    const bm2 = { width: 2048, height: 2900 };
    r._dr_transfer_to_display(pd, bm2, 800);
    eq('复用同一块位图画布', doc.created.length, 1);
    ok('第二次也交给同一上下文', pd._dr_bmp_ctx.transferred[1] === bm2);
}

/* ══════════ 2. 成图判定 ══════════ */
console.log('\n=== 2. 成图判定 ===');
{
    const doc = make_document(true);
    const r = make_reader(doc);
    const pd = make_page_data();
    eq('空页判 false', r._dr_page_has_display_content(pd), false);
    pd.pdf_canvas.width = 10;
    eq('2D 画布有尺寸判 true', r._dr_page_has_display_content(pd), true);
    // active 只是标志：画布必须真的挂在页上且有尺寸
    const pd3 = make_page_data();
    r._dr_transfer_to_display(pd3, { width: 100, height: 100 }, 800);
    pd3._dr_bmp_canvas.width = 100;
    pd3._dr_bmp_canvas.height = 140;
    eq('位图画布挂在页上且有尺寸判 true', r._dr_page_has_display_content(pd3), true);
    pd3._dr_bmp_canvas.parentNode = null;
    eq('位图画布脱离页面判 false（触发重建）', r._dr_page_has_display_content(pd3), false);
    pd3._dr_bmp_canvas.parentNode = pd3.page_element;
    pd3._dr_bmp_canvas.width = 0;
    eq('位图画布无尺寸判 false', r._dr_page_has_display_content(pd3), false);
    eq('null 判 false', r._dr_page_has_display_content(null), false);

    // GPU 崩溃后：画布尺寸仍在，但 2D 上下文已丢失 → 必须判为无内容
    const lost = make_canvas(true, { isContextLost: () => true });
    lost.width = 100;
    eq('上下文丢失时判 false（触发重渲染）',
        r._dr_page_has_display_content({ pdf_canvas: lost }), false);
    const alive = make_canvas(true, { isContextLost: () => false });
    alive.width = 100;
    eq('上下文正常时仍判 true',
        r._dr_page_has_display_content({ pdf_canvas: alive }), true);
    // 只有尺寸、没有画过内容 = 白屏：必须判 false 才能触发重绘
    eq('画布有尺寸但未画过内容判 false（白屏守卫）',
        r._dr_page_has_display_content({ pdf_canvas: alive, _dr_canvas_painted: false }), false);
}

/* ══════════ 2b. 转移失败：丢弃已坏的画布 ══════════ */
console.log('\n=== 2b. 转移失败的自愈 ===');
{
    const doc = make_document(true);
    const r = make_reader(doc);
    const pd = make_page_data();
    r._dr_transfer_to_display(pd, { width: 10, height: 10 }, 800);
    pd._dr_bmp_ctx.transferFromImageBitmap = () => { throw new Error('lost'); };
    eq('转移失败返回 false', r._dr_transfer_to_display(pd, { width: 10, height: 10 }, 800), false);
    eq('失败后丢弃位图画布（下次重建）', pd._dr_bmp_canvas, null);
    eq('失败后标志复位', pd._dr_bmp_active, false);
}

/* ══════════ 3. 清除 ══════════ */
console.log('\n=== 3. 清除 ===');
{
    const doc = make_document(true);
    const r = make_reader(doc);
    const pd = make_page_data();
    r._dr_transfer_to_display(pd, { width: 2048, height: 2900 }, 800);
    r._dr_clear_display_bitmap(pd);
    eq('标志复位', pd._dr_bmp_active, false);
    eq('位图画布宽归零', pd._dr_bmp_canvas.width, 0);
    eq('位图画布高归零', pd._dr_bmp_canvas.height, 0);
    eq('显示样式收回', pd._dr_bmp_canvas.style.display, 'none');
    eq('成图判定回到 false', r._dr_page_has_display_content(pd), false);
}

/* ══════════ 4. 不支持时回退 ══════════ */
console.log('\n=== 4. 不支持 bitmaprenderer ===');
{
    const doc = make_document(false);
    const r = make_reader(doc);
    const pd = make_page_data();
    pd.pdf_canvas.width = 100;
    pd.pdf_canvas.height = 140;
    const bm = { width: 100, height: 140 };
    eq('transfer 返回 false', r._dr_transfer_to_display(pd, bm, 800), false);
    eq('位图未被接管', bm.transferred, undefined);
    eq('2D 画布原样保留（宽）', pd.pdf_canvas.width, 100);
    eq('2D 画布原样保留（高）', pd.pdf_canvas.height, 140);
    eq('不建位图画布', pd._dr_bmp_canvas, undefined);
    eq('标志保持 false', pd._dr_bmp_active, undefined);
}

/* ══════════ 5. 清除后再转移：属性必须恢复（2026-12-27 现场根因） ══════════ */
console.log('\n=== 5. 清除后再转移的属性恢复 ===');
{
    const doc = make_document(true);
    const r = make_reader(doc);
    const pd = make_page_data();
    r._dr_transfer_to_display(pd, { width: 2048, height: 2900 }, 800);
    r._dr_clear_display_bitmap(pd);           // 离场/2D 提交撤层：属性归零、引用保留
    eq('清除后成图判定为 false', r._dr_page_has_display_content(pd), false);
    r._dr_transfer_to_display(pd, { width: 2048, height: 2900 }, 800);  // 零拷贝再提交
    eq('再转移恢复属性宽为位图宽', pd._dr_bmp_canvas.width, 2048);
    eq('再转移恢复属性高为位图高', pd._dr_bmp_canvas.height, 2900);
    ok('再转移后成图判定为 true（死循环根因守卫）',
        r._dr_page_has_display_content(pd) === true);
    eq('再转移复用同一块位图画布', doc.created.length, 1);
}

console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
