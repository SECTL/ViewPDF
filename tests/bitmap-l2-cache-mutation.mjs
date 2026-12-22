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
        from: '        if (this._dr_renders_paused() || this._dr_flip_anim_timer !== null) return;\n        if (typeof this._in_mount_window',
        to: '        if (typeof this._in_mount_window',
    },
    {
        label: '从未上过屏的页也编码（压缩副本没有消费者）',
        expect: '从未上过屏的页不编码',
        from: '        if (entry.seen !== true) return;',
        to: '',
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
        expect: '普通整页最多 1 份编码在途',
        from: '        if (this._bitmap_l2_encoding >= 1) return;',
        to: '        if (false) return;',
    },
    {
        label: '同页编码不去重（同页占两块整页编码画布）',
        expect: '同页第二次编码被去重',
        from: '        if (this._bitmap_l2_pending.has(page_index)) return;',
        to: '',
    },
    {
        label: '清空 L2 不重置在途编码计数（永不 settle 的编码占死上限）',
        expect: '清空 L2 时在途编码计数归零',
        from: '        this._page_bitmap_l2.clear();\n        this._bitmap_l2_bytes = 0;\n        // 在途编码计数归零：旧编码的 finally 仍会执行（并 clamp 到 0），不归零\n        // 则一份永不 settle 的编码会把上限永久占死（此后 L2 再也不编码）。\n        this._bitmap_l2_encoding = 0;',
        to: '        this._page_bitmap_l2.clear();\n        this._bitmap_l2_bytes = 0;',
    },
    {
        label: '编码计数自减不 clamp（迟到的 finally 把计数变负）',
        expect: 'clamp 在 0',
        from: '            }).finally(() => {\n                // clamp 到 0：_bitmap_l2_clear() 会把计数归零，旧编码的 finally\n                // 之后仍会执行；直接自减会变负，下一份编码就绕过上限。\n                this._bitmap_l2_encoding = Math.max(0, this._bitmap_l2_encoding - 1);',
        to: '            }).finally(() => { this._bitmap_l2_encoding--;',
    },
    {
        label: '在途编码画布不做字节记账（整页画布从总账里消失）',
        expect: '编码在途：画布字节已记账',
        from: '        this._bitmap_l2_encode_bytes = w * h * 4;',
        to: '        this._bitmap_l2_encode_bytes = 0;',
    },
    {
        label: '旧编码 finally 不清令牌（迟到结果把新编码记账清零）',
        expect: '迟到的旧编码不清新编码的记账',
        from: `                if (this._bitmap_l2_encode_token === token) {
                    this._bitmap_l2_encode_token = null;
                    this._bitmap_l2_encode_bytes = 0;
                }
            });`,
        to: `                this._bitmap_l2_encode_bytes = 0;
            });`,
    },
    {
        label: '上限归零后不先收敛旧条目（L2 永远超预算）',
        expect: '上限归零后',
        from: `        // 上限可能已收缩（切档/关开关/测试直接调参）：先按当前上限收敛旧条目，
        // 再做准入判断。否则「上限归零」后旧条目会一直留到下一次成功存入为止。
        this._bitmap_l2_evict();
        const bytes = blob.size || 0;`,
        to: '        const bytes = blob.size || 0;',
    },
    {
        label: '旧解码 finally 用页键删记账（清空后误删新解码）',
        expect: '迟到的旧解码 finally',
        from: `            if (this._bitmap_l2_decoding.get(page_index) === token) {
                this._bitmap_l2_decoding.delete(page_index);
                this._bitmap_l2_decoding_bytes.delete(page_index);
                this._bitmap_l2_decode_cap_bytes = 0;
            }`,
        to: `            this._bitmap_l2_decoding.delete(page_index);
            this._bitmap_l2_decoding_bytes.delete(page_index);`,
    },
    {
        label: 'L1 淘汰不兜底驱逐可见页（字节可以无限超过上限）',
        expect: '可见页也不得让字节超上限',
        from: `        for (const [idx] of entries) {
            if (!over_budget()) return;
            evict_one(idx, false);
        }`,
        to: '',
    },
    // ===== 投机条目策略 =====
    {
        label: '已满时仍插入投机条目（先挤掉近邻再被驱逐）',
        expect: '投机条目在插入前就被丢弃',
        from: `            if (would_overflow_bytes || would_overflow_count) {
                try { bitmap.close?.(); } catch (_) {}
                return;
            }`,
        to: '',
    },
    {
        label: '淘汰不再优先投机条目（LRU 先动近邻页）',
        expect: '无空位时：投机条目被先驱逐',
        from: `                (Number(b[1].speculative === true) - Number(a[1].speculative === true))
                || (Number(b[1].placeholder) - Number(a[1].placeholder))`,
        to: '                (Number(b[1].placeholder) - Number(a[1].placeholder))',
    },
    {
        label: '内存压力下不清投机条目',
        expect: '内存压力：投机条目被清掉',
        from: '                if (e.speculative === true) this._bitmap_cache_delete(idx);',
        to: '',
    },
    {
        label: '内存压力下不归还显示画布热池',
        expect: '内存压力：显示画布热池归还',
        from: '        while (this._display_canvas_pool?.length) {',
        to: '        while (false) {',
    },
    {
        label: 'L2 已满仍为新页启动编码（编完立刻被驱逐）',
        expect: 'L2 已满且无旧副本：不启动编码',
        from: '        if (this._bitmap_l2_bytes >= this._bitmap_l2_max_bytes\n            && !this._page_bitmap_l2.has(page_index)) return;',
        to: '',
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
        from: '        const victims = [...this._page_bitmap_l2.entries()].sort((a, b) => {\n            const seen_a = a[1].seen !== false;\n            const seen_b = b[1].seen !== false;\n            if (seen_a !== seen_b) return seen_a ? 1 : -1;\n            return a[1].last_use - b[1].last_use;\n        });',
        to: '        const victims = [...this._page_bitmap_l2.entries()].sort((a, b) =>\n            a[1].last_use - b[1].last_use);',
    },
    // ===== 留档 / L1 复活 =====
    {
        label: 'L2 命中就无条件跳过留档（L1 永远空着，回访仍要解码）',
        expect: '仍留档',
        from: '            this._bitmap_l2_peek(page_index, css_w, dpr) &&\n            this._bitmap_cache_bytes + w * h * 4 > this._bitmap_cache_max_bytes) return;',
        to: '            this._bitmap_l2_peek(page_index, css_w, dpr)) return;',
    },
    {
        label: '留档决策用刷新版查询（跳过的页永远保温）',
        expect: '不刷新 L2 的 LRU',
        from: '            this._bitmap_l2_peek(page_index, css_w, dpr) &&\n            this._bitmap_cache_bytes',
        to: '            this._bitmap_l2_lookup(page_index, css_w, dpr) &&\n            this._bitmap_cache_bytes',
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
        label: '便宜守卫不先于解码（已离场页也解码一整页位图）',
        expect: '且不发起解码',
        from: '        if (!page_data || !page_data.pdf_canvas || page_data.pdf_render_seq !== my_seq ||\n            (!page_data.is_visible && !is_prerender)) return false;',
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
        from: `        const cur = this._bitmap_l2_decoding.get(page_index);
        if (cur && cur.key === key) return false;`,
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
