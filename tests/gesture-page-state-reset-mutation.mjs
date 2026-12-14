// 断言 gesture-page-state-reset.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/gesture-page-state-reset.mjs';
const SRC = 'src/modules/pdf/document_reader.js';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpsr-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: '离屏不复位占位资格',
        expect: '占位资格复位（回视可重新发起 0.5x 占位）',
        from: '        page_data._dr_placeholder_done = false;\n        page_data.pdf_render_inflight = null;\n        this._dr_cancel_page_deferred_commit(page_index);',
        to: '        page_data.pdf_render_inflight = null;\n        this._dr_cancel_page_deferred_commit(page_index);',
    },
    {
        label: '离屏不清除在途参数快照',
        expect: '在途参数快照清除',
        from: '        page_data._dr_placeholder_done = false;\n        page_data.pdf_render_inflight = null;\n        this._dr_cancel_page_deferred_commit(page_index);',
        to: '        page_data._dr_placeholder_done = false;\n        this._dr_cancel_page_deferred_commit(page_index);',
    },
    {
        label: '离屏不丢弃挂起提交',
        expect: '挂起表已清空',
        from: '        page_data._dr_placeholder_done = false;\n        page_data.pdf_render_inflight = null;\n        this._dr_cancel_page_deferred_commit(page_index);',
        to: '        page_data._dr_placeholder_done = false;\n        page_data.pdf_render_inflight = null;',
    },
    {
        label: '虚拟化卸载不丢弃挂起提交',
        expect: '卸载后挂起表已清空',
        from: '        // 挂起提交同样作废：位图按归属入缓存，回视可零栅格化回贴；\n        // 否则 pending 守卫会挡住回视后的渲染（缩放/移动偶发白屏）。\n        this._dr_cancel_page_deferred_commit(page_index);',
        to: '',
    },
    {
        label: '占位分支退回标志守卫（残留标志可挡路）',
        expect: '占位分支以挂起表为权威',
        from: '                !this._dr_has_pending_commit(page_index) &&\n                !page_data.pdf_render_css_width &&',
        to: '                !page_data._dr_commit_pending &&\n                !page_data.pdf_render_css_width &&',
    },
    {
        label: '渲染入口退回标志守卫（残留标志可挡路）',
        expect: '渲染入口以挂起表为权威',
        from: '        if (!force && this._dr_has_pending_commit(page_index)) return;',
        to: '        if (!force && page_data._dr_commit_pending) return;',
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
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
