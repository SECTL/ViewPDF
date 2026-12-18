// 断言 flip-perf-probe.mjs 的每条守卫都能被对应变异触发。
//
// 变异只在 os.tmpdir() 的隔离副本上进行（仓库源码自始至终只读）：
// 把「全部阅读器源码拼接后的文本」写进临时根下的 document_reader.js，
// 探针的 _reader-source 在临时根里找不到 reader/ 目录时正好只读这一个文件。
//
// 每加一条翻页优化，就在这里加一条变异：删掉/改回那条优化，探针必须变红。
// 只加「探针真的能看见」的变异（改完总数与逐项都不变 = 守卫是空的，不许写进来）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/flip-perf-probe.mjs';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-probe-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
fs.mkdirSync(path.join(tmpDir, 'src/modules/canvas'), { recursive: true });
fs.copyFileSync('src/modules/canvas/resolution-controller.js',
    path.join(tmpDir, 'src/modules/canvas/resolution-controller.js'));
const dst = path.join(tmpDir, 'src/modules/pdf/document_reader.js');
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    // ===== 清晰度 / 落点 / 不空白 =====
    {
        label: '翻页动画期不再豁免可见页的运动期降密度',
        expect: '运动期降密度不再作用在可见页上',
        from: '            if (page_data.is_visible && this._dr_flip_anim_timer !== null) return d;\n',
        to: '',
    },
    // ===== 翻页帧不做强制布局读 =====
    {
        label: '翻页重新读容器 clientHeight（不走几何缓存）',
        expect: '翻页帧不读容器布局属性',
        from: '        const viewport_center_y = cr ? (cr.bottom - cr.top) / 2 : container.clientHeight / 2;',
        to: '        const viewport_center_y = container.clientHeight / 2;',
    },
    {
        label: '翻页重新读容器 clientWidth（不走几何缓存）',
        expect: '翻页帧不读容器布局属性',
        from: '        let viewport_w = cr ? cr.client_w : null;\n        if (viewport_w == null) {\n            viewport_w = container.clientWidth;\n            if (cr) cr.client_w = viewport_w;\n        }',
        to: '        const viewport_w = container.clientWidth;',
    },
    // ===== 同一页同一参数只栅格化一次 =====
    {
        // 懒加载把空页的 deferred 标记从运动期挪到收尾扫描后，这条变异先撞上
        // 逐项基线（bitmap_get +1），不再触发重复栅格化守卫；下一条变异直击该守卫。
        label: '_on_page_visible 重新让 _resize_page_layout 抢先派发渲染',
        expect: '没有单项比基线更高',
        from: '                    this._resize_page_layout(page_index, this._get_page_base_width(), false, true);',
        to: '                    this._resize_page_layout(page_index, this._get_page_base_width());',
    },
    {
        label: '_resize_page_layout 无视 skip_render 抢先派发渲染',
        expect: '没有单项比基线更高',
        from: 'if (page_data.render_mode === \'pdfjs\' && page_data.is_visible && !skip_render) {',
        to: 'if (page_data.render_mode === \'pdfjs\' && page_data.is_visible) {',
    },
    {
        label: '同一页同一目标连续派发两次渲染',
        expect: '没有同一目标的重复栅格化',
        from: '            this._render_pdf_page_direct(page_index, need_sharp);',
        to: '            this._render_pdf_page_direct(page_index, need_sharp);\n            this._render_pdf_page_direct(page_index, need_sharp);',
    },
    // 「被 seq 接管的旧渲染仍落到主线程栅格化」这条变异已移除：
    // L2 引入后那条回退路径的代价会被压缩副本命中吸收，探针不再能区分
    //（变异后 25 passed / 0 failed）。保留一条永远不会红的变异没有意义。
    // ===== 预渲染不白做 =====
    {
        label: '连点翻页期照常预渲染（每翻一次换一批，成果全被驱逐）',
        expect: '空白且无写入者',
        from: '        // 邻域；与紧急预渲染泵连点期屏蔽是同一条理由（见 _check_page_visibility）。\n        if (this._dr_flipping_rapidly()) return;',
        to: '',
    },
    {
        label: '离场留档不为「装不下的页」设上限（回读注定被驱逐的位图）',
        expect: '没有单项比基线更高',
        from: '        {\n            const reach = Math.max(1, Math.min(this._bitmap_cache_max_entries || 1,\n                Math.floor((this._bitmap_cache_max_bytes || 0) / Math.max(1, w * h * 4))));\n            if (Math.abs(page_index - (this.active_page_index ?? page_index)) > reach) return;\n        }',
        to: '',
    },
    // ===== 后台工作不抢翻页帧 =====
    {
        label: '连点翻页期照常预取缩略图',
        expect: '没有单项比基线更高',
        from: '        // 渲染还要和正文抢渲染线程。停手后落点补扫会重新武装。\n        if (this._dr_flipping_rapidly()) return;',
        to: '',
    },
    {
        label: 'idle 队列回到「一页一个 idle 回调」',
        expect: '没有单项比基线更高',
        from: '                    this._idle_batch_left = 2;',
        to: '                    this._idle_batch_left = 0;',
    },
    // ===== L2 压缩副本缓存 =====
    {
        label: 'L2 关闭（驱逐即丢弃，回访重新栅格化）',
        expect: '没有单项比基线更高',
        from: '    _bitmap_l2_capture(page_index, entry) {\n        if (!(this._bitmap_l2_max_bytes > 0)) return;',
        to: '    _bitmap_l2_capture(page_index, entry) {\n        return;\n        if (!(this._bitmap_l2_max_bytes > 0)) return;',
    },
    {
        label: 'L2 淘汰退回纯 LRU（预渲染副本挤掉回翻页）',
        expect: '没有单项比基线更高',
        from: '                const seen = e.seen !== false;\n                if (victim < 0 || (victim_seen && !seen) ||\n                    (seen === victim_seen && e.last_use < oldest)) {',
        to: '                const seen = true;\n                if (victim < 0 ||\n                    (seen === victim_seen && e.last_use < oldest)) {',
    },
    {
        label: 'L2 查询前多让出一个微任务（渲染启动时序改变）',
        expect: '没有单项比基线更高',
        from: '            if (!is_placeholder && this._bitmap_l2_max_bytes > 0 &&\n                this._bitmap_l2_lookup(page_index, css_w, target_dpr) &&',
        to: '            if (!is_placeholder && this._bitmap_l2_max_bytes > 0 &&\n                (await Promise.resolve(), this._bitmap_l2_lookup(page_index, css_w, target_dpr)) &&',
    },
    {
        label: '离场留档不再跳过已有 L2 副本的页（白付回读）',
        expect: '没有单项比基线更高',
        from: '        if (this._bitmap_l2_max_bytes > 0 &&\n            this._bitmap_l2_lookup(page_index, page_data.pdf_render_css_width, page_data.pdf_render_dpr)) return;',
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
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 120000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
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
