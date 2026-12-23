/**
 * zoom-commit-optimize-mutation.mjs —— 证明 zoom-commit-optimize.mjs 的每条守卫都能失败
 *
 * 做法与仓库其它变异测试一致：把探针与 _reader-source.mjs 复制到临时目录，
 * 在那边改写「拼接后的阅读器源码」，仓库源码自始至终只读。
 *
 * 用法：node tests/zoom-commit-optimize-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/zoom-commit-optimize.mjs';
const SRC = 'src/modules/pdf/document_reader.js';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zco-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: '离屏提交不再延到 idle（手势/恢复帧里重分配）',
        expect: '画布完全没动（零重分配）',
        from: '            if (!page_data.is_visible && is_prerender && !is_placeholder &&',
        to: '            if (false && is_prerender && !is_placeholder &&',
    },
    {
        label: '池命中也不换画布（退回就地重分配）',
        expect: '换入的是池里那块精确尺寸画布',
        from: '        if (canvas.width !== src_w || canvas.height !== src_h) {\n            const pool = this._display_canvas_pool || [];',
        to: '        if (false) {\n            const pool = this._display_canvas_pool || [];',
    },
    {
        label: '换帧后归还的是新画布而不是旧画布（池被污染）',
        expect: '旧画布已归还池',
        from: '                    page_data.pdf_canvas = fresh;\n                    this._dr_track_live_canvas?.(page_data.index);\n                    page_data._dr_canvas_painted = false;\n                    this._release_display_canvas(canvas);',
        to: '                    page_data.pdf_canvas = fresh;\n                    this._dr_track_live_canvas?.(page_data.index);\n                    page_data._dr_canvas_painted = false;\n                    this._release_display_canvas(fresh);',
    },
    {
        label: '换帧后仍往旧画布上绘制（新画布永远空白）',
        expect: '绘制落在换帧后的显示画布上（不是被换下的旧画布）',
        from: '            canvas = page_data.pdf_canvas || canvas;',
        to: '            canvas = canvas;',
    },
    {
        label: '换帧绘制被拉伸到画布尺寸（像素内容改变）',
        expect: 'drawImage 仍是 1:1 原尺寸（像素内容不变）',
        from: '            ctx.drawImage(source, 0, 0);',
        to: '            ctx.drawImage(source, 0, 0, canvas.width, canvas.height);',
    },
    {
        label: 'flush 撞手势门重新挂起（同一任务被提交两次）',
        expect: '手势期不提交',
        from: '                if (!job.is_placeholder && job.cacheable &&\n                    typeof ImageBitmap !== \'undefined\' && job.source instanceof ImageBitmap &&\n                    (this._dr_renders_paused() || this.is_drawing)) {\n                    for (; i < jobs.length; i++) {',
        to: '                if (false) {\n                    for (; i < jobs.length; i++) {',
    },
    {
        label: 'idle 换帧不先写位图缓存（位图悬空/丢失）',
        expect: '位图已进位图缓存',
        from: '        if (job.cacheable) {\n            this._bitmap_cache_put(job.page_index, job.source, job.css_w, job.target_dpr,\n                job.src_w, job.src_h, job.is_placeholder === true,\n                job.page_data?.is_visible === true);',
        to: '        if (false) {\n            this._bitmap_cache_put(job.page_index, job.source, job.css_w, job.target_dpr,\n                job.src_w, job.src_h, job.is_placeholder === true,\n                job.page_data?.is_visible === true);',
    },
    {
        label: 'idle 标记不持有位图引用（L1 条目消失后无法补画）',
        expect: 'L1 条目消失但位图仍有效时 idle 回填照常绘制',
        from: '            source: job.cacheable ? job.source : null,\n',
        to: '',
    },
    {
        label: 'idle 回填不丢弃已可见页（在可见画布上重分配）',
        expect: '页已可见时 idle 回填不再画',
        from: '            if (pd !== marker.page_data || pd.is_visible || !pd.pdf_canvas) continue;',
        to: '            if (pd !== marker.page_data || !pd.pdf_canvas) continue;',
    },
    {
        label: 'idle 回填不消费标记（无限续排）',
        expect: '标记已消费',
        from: '            map.delete(idx);\n            const pd = this.page_manager?.pages_list?.[idx];',
        to: '            const pd = this.page_manager?.pages_list?.[idx];',
    },
    {
        label: '缩放中照常武装升级补扫',
        expect: '缩放中不武装升级补扫',
        from: '        if (this._dr_is_zooming) {\n            if (this._dr_motion_upgrade_timer != null) {',
        to: '        if (false) {\n            if (this._dr_motion_upgrade_timer != null) {',
    },
    {
        label: '缩放中照常重排预渲染队列',
        expect: '缩放中不重排预渲染队列',
        from: '        if (this._dr_is_zooming) return;\n',
        to: '        if (false) return;\n',
    },
    {
        label: '缩放中照常派发预渲染',
        expect: '缩放中不派发整页预渲染',
        from: '                if (this._dr_is_zooming) {\n                    this._is_prerendering = false;\n                    return;\n                }',
        to: '                if (false) {\n                    this._is_prerendering = false;\n                    return;\n                }',
    },
    {
        label: '运动中补扫仍走完整预渲染窗口',
        expect: '运动中补扫只覆盖视口附近',
        from: '                    if (visual_top > container_bottom) break;',
        to: '                    if (visual_top > prerender_bottom) break;',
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
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: tmpDir, encoding: 'utf8', timeout: 120000,
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else {
        fail++;
        console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
        if (process.env.ZOOM_MUT_DEBUG) {
            console.log(out.split('\n').filter(l => /FAIL|汇总|PASS \d/.test(l)).join('\n'));
        }
    }
    fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
