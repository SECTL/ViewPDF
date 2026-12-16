// 断言 bitmap-l2-cache.mjs 的每条 L2 守卫都能被对应变异触发。
//
// 变异只在 os.tmpdir() 的隔离副本上进行（仓库源码自始至终只读）：把「全部阅读器
// 源码拼接后的文本」写进临时根下的 document_reader.js，harness 的 _reader-source
// 在临时根里找不到 reader/ 目录时正好只读这一个文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/bitmap-l2-cache.mjs';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'l2-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const dst = path.join(tmpDir, 'src/modules/pdf/document_reader.js');
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    // ===== 无损 =====
    {
        label: '编码格式换成 WebP（不能证明无损）',
        expect: '编码格式是 PNG',
        from: "canvas.convertToBlob({ type: 'image/png' })",
        to: "canvas.convertToBlob({ type: 'image/webp', quality: 1 })",
    },
    {
        label: '编码时把位图缩放绘制（1:1 不再成立）',
        expect: '固定页位图已进入 L2',
        from: '            ctx.drawImage(bmp, 0, 0);',
        to: '            ctx.drawImage(bmp, 0, 0, w / 2, h / 2);',
    },
    {
        label: '编码前不做单位变换复位（沿用画布上次的变换）',
        expect: '固定页位图已进入 L2',
        from: '            ctx.setTransform(1, 0, 0, 1, 0, 0);\n            ctx.drawImage(bmp, 0, 0);',
        to: '            ctx.setTransform(2, 0, 0, 2, 0, 0);\n            ctx.drawImage(bmp, 0, 0);',
    },
    // ===== 准入 =====
    {
        label: '占位位图也进 L2（糊图挤掉全清图）',
        expect: '0.5x 占位图不进 L2',
        from: "        if (!entry || entry.placeholder) return;   // 0.5x 占位不值得进 L2（回贴也只是糊图）",
        to: "        if (!entry) return;",
    },
    {
        label: '手势期照常编码',
        expect: '手势期不编码',
        from: '        if (this._dr_renders_paused() && this._dr_flip_anim_timer === null) return;\n        if (typeof this._in_mount_window',
        to: '        if (typeof this._in_mount_window',
    },
    {
        label: '挂载窗口外的页也编码（永远用不到）',
        expect: '挂载窗口外的页不编码',
        from: '        if (typeof this._in_mount_window === \'function\' && !this._in_mount_window(page_index)) return;',
        to: '',
    },
    {
        label: '同参数副本已存在时重复编码',
        expect: '同参数副本已在 L2 时不重复编码',
        from: '            if (have && have.pm === this.page_manager\n                && have.css_w === entry.css_w && have.dpr === entry.dpr) return;',
        to: '',
    },
    {
        label: '内存压力下照常新增 L2',
        expect: '内存压力下不新增 L2 条目',
        from: '        if (this._bitmap_l2_memory_pressured()) return;',
        to: '',
    },
    {
        label: '编码在途不再封顶（瞬时内存无上限）',
        expect: '普通整页最多 2 份编码在途',
        from: '        if (this._bitmap_l2_encoding >= encode_cap) return;',
        to: '        if (false) return;',
    },
    {
        label: '大页也允许 2 份编码在途（4K 双份整页画布）',
        expect: '单页超过 32MB 时只允许 1 份在途',
        from: '        const encode_cap = (bmp.width * bmp.height * 4 > 32 * 1024 * 1024) ? 1 : 2;',
        to: '        const encode_cap = 2;',
    },
    // ===== 编码竞态 =====
    {
        label: '迟到的编码不校验令牌（旧编码覆盖新条目）',
        expect: '被取代的旧编码不覆盖新条目',
        from: '                if (this._bitmap_l2_pending.get(page_index) !== token) return;',
        to: '',
    },
    // ===== 淘汰 =====
    {
        label: '淘汰退回纯 LRU（预渲染挤掉回翻页）',
        expect: '超字节上限时按两档优先级淘汰',
        from: '                const seen = e.seen !== false;\n                if (victim < 0 || (victim_seen && !seen) ||\n                    (seen === victim_seen && e.last_use < oldest)) {',
        to: '                const seen = true;\n                if (victim < 0 ||\n                    (seen === victim_seen && e.last_use < oldest)) {',
    },
    // ===== 解码回贴竞态 =====
    {
        label: '解码回贴不校验 seq（旧位图覆盖新画面）',
        expect: '解码期间 seq 前移 → 不提交',
        from: '            if (page_data.pdf_render_seq !== my_seq) return false;',
        to: '',
    },
    {
        label: '解码回贴不校验页对象身份（跨虚拟化重建回贴）',
        expect: '解码期间页对象被替换 → 不提交',
        from: '            if (this.page_manager.pages_list?.[page_index] !== page_data) return false;',
        to: '',
    },
    {
        label: '解码回贴不校验可见性（页已离场仍上屏）',
        expect: '解码期间页已不可见 → 不提交',
        from: '            if (!page_data.is_visible && !is_prerender) return false;',
        to: '',
    },
    {
        label: '解码回贴不校验 epoch（换文档后旧 blob 回贴）',
        expect: '解码期间关文档（epoch 自增）→ 不提交',
        from: '            if (epoch !== this._bitmap_l2_epoch || this.page_manager !== pm) return false;',
        to: '',
    },
    {
        label: '解码回贴不校验尺寸（参数不符的位图也贴）',
        expect: '解码尺寸与条目记录不符 → 不提交',
        from: '            if (!bm || bm.width !== entry.width || bm.height !== entry.height) return false;',
        to: '',
    },
    {
        label: '同页重复解码（并发申请位图）',
        expect: '同页第二次调用不重复解码',
        from: '        if (this._bitmap_l2_decoding.get(page_index) === key) return false;',
        to: '',
    },
    {
        label: '解码位图不再释放（泄漏）',
        expect: '失败路径解码位图已释放（seq 前移）',
        from: '            if (bm) { try { bm.close?.(); } catch (_) {} }',
        to: '',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    fs.writeFileSync(dst, mutated, 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some((l) => l.includes('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else {
        fail++;
        console.log('FAIL  [' + m.label + '] 没抓到（预期包含 "' + m.expect + '" 的 FAIL 行）');
        console.log(out.split('\n').filter((l) => l.includes('FAIL')).slice(0, 5).map((l) => '      ' + l).join('\n'));
    }
    fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
