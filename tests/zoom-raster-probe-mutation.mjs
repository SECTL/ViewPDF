/**
 * zoom-raster-probe-mutation.mjs —— 证明 zoom-raster-probe.mjs 的每条上限守卫都能失败
 *
 * 做法与仓库其它变异测试一致：把探针与 _reader-source.mjs 复制到临时目录，
 * 在那边改写「拼接后的阅读器源码」，通过 READER_SRC 指给探针；仓库源码只读。
 *
 * 用法：node tests/zoom-raster-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/zoom-raster-probe.mjs';
const SRC = 'src/modules/pdf/document_reader.js';
const RES = 'src/modules/canvas/resolution-controller.js';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zrp-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
fs.mkdirSync(path.join(tmpDir, path.dirname(RES)), { recursive: true });
fs.copyFileSync(RES, path.join(tmpDir, RES));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: '同尺寸提交守卫被去掉（每次提交都重分配画布）',
        expect: 'A: 同尺寸提交零画布重分配（定点）',
        from: '        if (!_ph_stretch && (canvas.width !== src_w || canvas.height !== src_h)) {',
        to: '        if (!_ph_stretch) {',
    },
    {
        label: '显示画布池不再按尺寸复用',
        expect: 'A: 显示画布池按尺寸复用',
        from: '            if (c.width === w && c.height === h) {',
        to: '            if (false) {',
    },
    {
        label: '预尺寸守卫被去掉（每次渲染都换画布）',
        expect: 'A: 轨迹中只为 3 页预分配画布',
        from: '        if (!page_data.pdf_render_css_width) {',
        to: '        if (true) {',
    },
    {
        // 旧变异「活动页提交直通被去掉」在重复提交修复后不再可观测
        // （flip-perf-mutation 仍覆盖同一条直通不变量）；这里改锚到本探针
        // 定点执行的「隐藏页丢弃挂起提交」。
        label: '隐藏页不丢弃挂起提交（回视被阻塞）',
        expect: 'B: 页面隐藏时挂起提交被丢弃（定点：discard 且挂起表清空）',
        from: '        page_data._dr_blank_soft_at = 0;\n        this._dr_cancel_page_deferred_commit(page_index);',
        to: '        page_data._dr_blank_soft_at = 0;',
    },
    {
        label: '运动期 DPR 上限被去掉',
        expect: 'A: 运动期 cap 把未渲染页压到运动上限',
        from: '        return (Number.isFinite(v) && v > 0) ? v : Infinity;',
        to: '        return Infinity;',
    },
    {
        label: '升级定时器永不触发（停在低密度）',
        expect: 'A: 升级定时器到期补扫并清除自身',
        from: '        }, remain + 20);',
        to: '        }, remain + 200000);',
    },
    {
        label: '可见页也写位图缓存（离场留档被跳过）',
        expect: 'A: 可见页不写位图缓存',
        from: '            if (!page_data.is_visible || is_prerender) {',
        to: '            if (true) {',
    },
    {
        label: '隐藏页不归还显示画布',
        expect: 'A: 显示画布池按尺寸复用',
        from: '            this._archive_page_bitmap(page_index);\n            this._release_display_canvas(canvas);',
        to: '            this._archive_page_bitmap(page_index);',
    },
    {
        label: '占位渲染不再豁免手势门控',
        expect: 'C: 平移尾触发 0.5x 占位',
        from: '        if (!is_placeholder &&\n            !(this._pending_first_render && page_index === this.active_page_index) &&',
        to: '        if (\n            !(this._pending_first_render && page_index === this.active_page_index) &&',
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
            console.log(out.split('\n').filter(l => /C:|画布重分配|=== 场景 C/.test(l)).join('\n'));
        }
    }
    fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
