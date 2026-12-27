// 断言 flip-perf.mjs 的翻页性能守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/flip-perf.mjs';
const SRC = 'src/modules/pdf/document_reader.js';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: '翻页目标不再豁免运动期降密度（退回双重栅格化）',
        expect: '翻页目标 target_dpr 不降密度',
        from: '            if (page_index === this._dr_flip_target) return d;\n            if (page_data.pdf_render_css_width > 0 || is_prerender) return d;',
        to: '            if (page_data.pdf_render_css_width > 0 || is_prerender) return d;',
    },
    {
        label: '收尾段不清理翻页目标（连点目标页被钉 0.75x 双栅格化）',
        expect: '收尾扫描后标记已复位',
        from: '        if (payload?.flip_target != null && this._dr_flip_target === payload.flip_target) {\n            this._dr_flip_target = -1;\n        }',
        to: '        // mutated: flip target clear removed',
    },
    {
        // 顺序变异（P0-3 硬约束）：清除块移到扫描之前 → 收尾扫描执行时目标页已
        // 失去豁免（clamp_motion 按运动期上限钉 0.75x）。被 flip-perf §2 的
        // 「收尾扫描执行时目标页豁免仍生效」顺序断言抓到。
        label: '收尾段先清标记再扫描（目标页失去豁免 → 0.75x + 升清补扫双栅格化）',
        expect: '收尾扫描执行时目标页豁免仍生效',
        from: '        this._check_page_visibility();\n        if (payload?.flip_target != null && this._dr_flip_target === payload.flip_target) {\n            this._dr_flip_target = -1;\n        }',
        to: '        if (payload?.flip_target != null && this._dr_flip_target === payload.flip_target) {\n            this._dr_flip_target = -1;\n        }\n        this._check_page_visibility();',
    },
    {
        label: '活动页提交直通被去掉（退回 48ms 挂起）',
        expect: '可见活动页的真实提交在 48ms 门内直通',
        from: '            if (!is_active_real && now_ms - (this._dr_last_full_commit_at || 0) < 48) {',
        to: '            if (now_ms - (this._dr_last_full_commit_at || 0) < 48) {',
    },
    {
        label: '活动页判据漏掉 page_index（可见页一律直通）',
        expect: '非活动可见页的真实提交仍被节流',
        from: '        const is_active_real = !is_prerender && !is_placeholder &&\n            page_data.is_visible && page_index === this.active_page_index &&\n            !this.is_drawing;',
        to: '        const is_active_real = !is_prerender && !is_placeholder &&\n            page_data.is_visible && !this.is_drawing;',
    },
    {
        label: '瓦片 DPR 刷新退回「同一缩放下也刷邻近页」（空转）',
        expect: '缩放未变时只刷新可见页',
        from: '                if (!pd.is_visible &&\n                    !(scale_changed && this._is_page_near_active(i, this._tile_keep_distance))) continue;',
        to: '                if (!(pd.is_visible || this._is_page_near_active(i, this._tile_keep_distance))) continue;',
    },
    {
        label: '缩放变化时不再刷新邻近页（滚入前没升清）',
        expect: '缩放变化时邻近页重新刷新',
        from: '                !(scale_changed && this._is_page_near_active(i, this._tile_keep_distance))) continue;',
        to: '                !(false && this._is_page_near_active(i, this._tile_keep_distance))) continue;',
    },
    {
        label: '瓦片 DPR 刷新不再限制邻近距离（远近全刷）',
        expect: '首次不碰远页',
        from: '                !(scale_changed && this._is_page_near_active(i, this._tile_keep_distance))) continue;',
        to: '                !(scale_changed && true)) continue;',
    },
    {
        label: '预渲染退回到连点窗口之后（±10 预暖被自己永久挡掉）',
        expect: '首次翻页真的走到预渲染（连点窗口未开启）',
        from: '        this._prerender_for_navigation(page_index);\n        this._dr_note_flip();',
        to: '        this._dr_note_flip();\n        this._prerender_for_navigation(page_index);',
    },
    {
        label: '闸门等待上限被删掉（长翻页 burst 等待链无界增长）',
        expect: '超过上限的请求按取消语义拒绝',
        from: '        if (gate.waiters.length >= max) {',
        to: '        if (false) {',
    },
    {
        label: '等待上限判断放宽一位（上限形同虚设）',
        expect: '超过上限的请求按取消语义拒绝',
        from: '        if (gate.waiters.length >= max) {',
        to: '        if (gate.waiters.length > max) {',
    },
    {
        label: '实例上限脱离源码常量（单一来源被破坏）',
        expect: '实例上限与源码常量一致',
        from: '    _dr_prerender_waiters_max: PRERENDER_GATE_MAX_WAITERS,',
        to: '    _dr_prerender_waiters_max: 1000000,',
    },
    {
        label: '可见页进入重复计算期望参数（同一组输入算两遍）',
        expect: '一次进入只算一次期望参数',
        from: '            const want = (vis_want && vis_box_w && parseFloat(vis_box_w) > 0 &&\n                page_data.page_element.style.width === vis_box_w)\n                ? vis_want\n                : this._pdf_desired_render_params(page_index, page_data, false);',
        to: '            const want = this._pdf_desired_render_params(page_index, page_data, false);',
    },
    {
        label: '文档 cleanup 退回 clear+rebuild（热路径每帧分配定时器）',
        expect: '连续 100 次扫描只建一个定时器',
        from: '        if (this._doc_cleanup_timer !== null) return;',
        to: '        if (false) return;',
    },
    {
        label: '到期不再按剩余时间续排（滚动中提前 cleanup）',
        expect: '未到截止时间不 cleanup',
        from: '            if (remain > 0) {\n                this._doc_cleanup_timer = setTimeout(finish, remain);\n                return;\n            }',
        to: '            if (false) {\n                this._doc_cleanup_timer = setTimeout(finish, remain);\n                return;\n            }',
    },
    {
        label: '笔迹重建后不再收敛画布预算（非空出口）',
        expect: '重建笔迹后立即收敛画布预算',
        from: '        this._enforce_canvas_budget?.();\n    },',
        to: '    },',
    },
    {
        label: '空笔迹早退路径不再收敛画布预算',
        expect: '空笔迹早退路径也收敛预算',
        from: '            this._enforce_annotation_canvas_budget?.(page_index);\n            this._enforce_canvas_budget?.();',
        to: '            this._enforce_annotation_canvas_budget?.(page_index);',
    },
    {
        label: '连点仍做 CSS 翻页插值（拖尾 + 并集膨胀）',
        expect: '连点不做 CSS 插值',
        // 2026-12：motion.js 的平滑改写给该分支加了 will-change 截止时间推后，
        // 原来的整块锚点已失效。锚定分支判据本身：把 !rapid 打开成 true，
        // 连点路径就会重新写 transitionDuration。
        from: '        if (!rapid) {',
        to: '        if (true) {',
    },
    {
        label: '连点期间仍重排预渲染（刚排出即过期）',
        expect: '连点期间不重排预渲染队列',
        from: `        // （flip-perf-probe 实测：放开后 raster_page 59→69，重复栅格化更多。）
        if (this._dr_flipping_rapidly()) return;`,
        to: `        // （flip-perf-probe 实测：放开后 raster_page 59→69，重复栅格化更多。）`,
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
