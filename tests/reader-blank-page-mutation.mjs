/**
 * reader-blank-page-mutation.mjs —— 证明 reader-blank-page.mjs 的每条守卫都能变红
 *
 * 做法：把「变异后的完整阅读器源码」写成临时文件，用 READER_SRC 指给被测
 * harness（_reader-source.mjs 的 read_reader_source_from_env）。仓库源码只读。
 *
 * 用法：node tests/reader-blank-page-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/reader-blank-page.mjs';
const ORIG = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rbp-mut-'));
const srcFile = path.join(tmpDir, 'reader-src.js');

const M = [
    {
        label: 'vis_key 早退退回「只看参数」',
        expect: '空白可见页必须重新驱动渲染',
        from: `            if (was_visible && key !== null && page_data._vis_key === key &&
                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index))) return;`,
        to: `            if (was_visible && key !== null && page_data._vis_key === key) return;`,
    },
    {
        label: '早退忽略在途承诺',
        expect: '在途页不重复渲染',
        from: `                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index))) return;`,
        to: `                (has_content ||
                 this._dr_has_pending_commit(page_index))) return;`,
    },
    {
        label: '早退忽略挂起提交',
        expect: '挂起提交的页不重复渲染',
        from: `                (has_content || page_data.pdf_render_promise ||
                 this._dr_has_pending_commit(page_index))) return;`,
        to: `                (has_content || page_data.pdf_render_promise)) return;`,
    },
    {
        label: '内容判定忽略密度（0.5x 占位被当成达标）',
        expect: '0.5x 占位必须继续升清',
        from: `            const has_content = (!!page_data.pdf_canvas || page_data._dr_bmp_active === true) &&
                page_data._dr_canvas_painted !== false &&
                page_data.pdf_render_css_width > 0 &&
                (page_data.pdf_render_dpr || 0) >= want.target_dpr - 0.001;`,
        to: `            const has_content = (!!page_data.pdf_canvas || page_data._dr_bmp_active === true) &&
                page_data._dr_canvas_painted !== false &&
                page_data.pdf_render_css_width > 0;`,
    },
    {
        label: '留档守卫退回「比较已清零的参数」',
        expect: '离场留档入缓存',
        from: `                if (!pd_now || pd_now !== page_data || pd_now.pdf_render_seq !== seq) {`,
        to: `                if (!pd_now || pd_now !== page_data || pd_now.pdf_render_css_width !== css_w || pd_now.pdf_render_dpr !== dpr) {`,
    },
    {
        label: '留档不校验文档代次',
        expect: '跨文档快照不得入缓存',
        from: `                const pd_now = this.page_manager === pm ? pm?.pages_list?.[page_index] : null;`,
        to: `                const pd_now = pm?.pages_list?.[page_index];`,
    },
    {
        label: '翻页动画期照常回收',
        expect: '动画中不回收起点可见页',
        from: `        const prev_visible = this._dr_prev_visible;
        if (this._dr_scan_visible_only || this._dr_flip_anim_timer !== null) {`,
        to: `        const prev_visible = this._dr_prev_visible;
        if (false) {`,
    },
    {
        label: '画布池漏记账',
        expect: '池字节 = 逐块求和',
        from: `        this._display_canvas_pool.push(c);
        this._display_canvas_pool_bytes += bytes;`,
        to: `        this._display_canvas_pool.push(c);`,
    },
    {
        label: '缓存驱逐不保护可见页',
        expect: '可见页条目保留',
        from: `            if (pd?.is_visible || idx === this.active_page_index) continue;`,
        to: `            if (false) continue;`,
    },
    {
        label: '闸门不校验代号（迟到释放误开新持有者）',
        expect: '迟到释放不影响新持有者',
        from: `        if (!gate || gen !== gate.gen) return;   // reset 之前持有者的迟到释放：作废`,
        to: `        if (!gate) return;   // mutated`,
    },
    {
        label: '位图精确命中不校验文档代次',
        expect: '切到新文档后精确命中作废',
        from: `        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr !== dpr) return null;`,
        to: `        if (!e || e.css_w !== css_w || e.dpr !== dpr) return null;`,
    },
    {
        label: '位图宽松命中不校验文档代次',
        expect: '切到新文档后宽松命中作废',
        from: `        if (!e || e.pm !== this.page_manager || e.css_w !== css_w || e.dpr < min_dpr) return null;`,
        to: `        if (!e || e.css_w !== css_w || e.dpr < min_dpr) return null;`,
    },
    {
        label: '挂起提交丢弃不校验归属',
        expect: '跨文档挂起提交不入缓存',
        from: `        if (this.page_manager?.pages_list?.[page_index] === job.page_data) {
            this._dr_discard_commit_job(job);
        } else {
            this._dr_drop_commit_job(job);
        }`,
        to: `        this._dr_discard_commit_job(job);`,
    },
    {
        label: '本文档的挂起提交被当成跨文档释放',
        expect: '当前文档挂起提交入缓存',
        from: `        if (this.page_manager?.pages_list?.[page_index] === job.page_data) {
            this._dr_discard_commit_job(job);
        } else {
            this._dr_drop_commit_job(job);
        }`,
        to: `        this._dr_drop_commit_job(job);`,
    },
    {
        label: '标签切走时不清 PDFPage 缓存',
        expect: '切换后 PDFPage 命中作废',
        from: `        this._pdf_page_cache?.clear();`,
        to: `        // mutated`,
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次（必须恰好 1 次）`); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log(`FAIL  [${m.label}] 空操作变异`); continue; }
    fs.writeFileSync(srcFile, mutated, 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: process.cwd(), encoding: 'utf8', timeout: 120000,
            env: { ...process.env, READER_SRC: srcFile },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log(`FAIL  [${m.label}] 没抓到（预期 ${m.expect}）`); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
