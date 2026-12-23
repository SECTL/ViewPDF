/**
 * zoom-blank-probe-mutation.mjs —— 证明 zoom-blank-probe.mjs 的每条守卫都能变红
 *
 * 做法：把「变异后的完整阅读器源码」写成临时文件，用 READER_SRC 指给被测
 * harness（_reader-source.mjs 的 read_reader_source_from_env）。仓库源码只读，
 * 变异只发生在 os.tmpdir() 里。
 *
 * 用法：node tests/zoom-blank-probe-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/zoom-blank-probe.mjs';
const ORIG = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zbp-mut-'));
const srcFile = path.join(tmpDir, 'reader-src.js');

const M = [
    {
        label: '暂停期已渲染过的空白页不再发预览（页面无写入者）',
        expect: 'S10 24×140 步随机序列无',
        from: `                (!prior_render || real_path_blocked) &&`,
        to: `                !prior_render &&`,
    },
    {
        label: '缩放补扫退回「全量扫描」（运动中提前回收离场页）',
        expect: 'S11 捏合中离场的页仍标记可见',
        from: `        this._check_page_visibility({ visible_only: this._dr_is_zooming });
        this._dr_scan_state = this._dr_scan_state_now();`,
        to: `        this._check_page_visibility();
        this._dr_scan_state = this._dr_scan_state_now();`,
    },
    {
        label: '缩放中完全不补扫（旧行为：进入页整段手势白屏）',
        expect: 'S11 捏合中进入视口的页被标记可见',
        from: `        this._check_page_visibility({ visible_only: this._dr_is_zooming });
        this._dr_scan_state = this._dr_scan_state_now();
        return true;`,
        to: `        this._dr_scan_state = this._dr_scan_state_now();
        return true;`,
    },
    {
        label: 'visible_only 泄漏到所有扫描（hidden 差集永不执行）',
        expect: 'S2 放大确实隐藏过页',
        from: `        this._dr_scan_visible_only = options?.visible_only === true;`,
        to: `        this._dr_scan_visible_only = true;`,
    },
    {
        label: '隐藏差集忽略 visible_only（运动中回收离场页）',
        expect: 'S11 捏合中离场的页仍标记可见',
        from: `        if (this._dr_scan_visible_only || this._dr_flip_anim_timer !== null) {`,
        to: `        if (this._dr_flip_anim_timer !== null) {`,
    },
    {
        label: '残留占位资格不再自愈（空白页同一手势内无写入者）',
        expect: 'S12 残留占位资格被自愈',
        from: `            if (page_data._dr_placeholder_done && !page_data.pdf_render_promise
                && !page_data.pdf_render_css_width) {
                page_data._dr_placeholder_done = false;
            }
`,
        to: '',
    },
    {
        label: '滚轮缩放路径停止补扫',
        expect: 'S12 滚轮缩放（_dr_apply_scale）也做可见性补扫',
        from: `        if (this._dr_is_zooming) {
            this._dr_motion_scan();`,
        to: `        if (this._dr_is_zooming) {
            return;`,
    },
    {
        label: '运动期照常做位图留档（GPU 同步回读）',
        expect: 'S3 连续缩放期不留档',
        // 带前缀注释定位到 _archive_page_bitmap（_bitmap_l2_capture 里有同条件的门控）。
        from: `// 降密度保持窗口，那不是「正在连续滑动」。
        if (this._dr_renders_paused() && this._dr_flip_anim_timer === null) return;`,
        to: `// 降密度保持窗口，那不是「正在连续滑动」。
        if (false) return;`,
    },
    {
        label: '离场不复位占位资格（回视后占位被永久跳过）',
        expect: 'S1a 离屏复位占位资格',
        from: `        // 位图按归属收进位图缓存，回视走缓存快速路径即可零栅格化回贴。
        page_data._dr_placeholder_done = false;`,
        to: `        // 位图按归属收进位图缓存，回视走缓存快速路径即可零栅格化回贴。`,
    },
    {
        label: '画布池取用不扣字节账',
        expect: 'S5 池字节 = 逐块求和',
        from: `                this._display_canvas_pool.splice(i, 1);
                this._display_canvas_pool_bytes -= c.width * c.height * 4;`,
        to: `                this._display_canvas_pool.splice(i, 1);`,
    },
    {
        label: '仅高度变化的页盒不再失效位置缓存',
        expect: 'S7 高度变化必须失效',
        from: `        const size_changed = cur_w !== safe_w || cur_h !== safe_h;`,
        to: `        const size_changed = cur_w !== safe_w;`,
    },
    {
        label: '守卫参数在绘制之前写入（绘制失败留下「已达标」假象）',
        expect: 'S8 失败提交不得写入达标守卫',
        from: `            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (_ph_stretch) {`,
        to: `            page_data.pdf_render_css_width = css_w;
            page_data.pdf_render_dpr = target_dpr;
            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            if (_ph_stretch) {`,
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
