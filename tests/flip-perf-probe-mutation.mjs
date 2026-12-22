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
        // 原「翻页动画期豁免被删」变异在当前轨迹上已不可见（目标页在翻页时已有预渲染内容，
        // 实测计数逐项不变）。改为直接绕过运动判据：静止时也按运动期上限降密度，
        // 可见页会被压在 0.75x 上重新栅格化。
        label: '运动期上限不再受运动判据约束（静止时也降密度）',
        expect: '运动期降密度不再作用在可见页上',
        from: '        if (!this._pdf_motion_dpr_active()) return Infinity;',
        to: '        if (false) return Infinity;',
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
    // ===== 100ms 可见页首内容预算 =====
    {
        // 手势期占位不再豁免：它变成普通渲染，被 _dr_renders_paused 门控挂起，
        // 可见页要等整段惯性结束才有第一帧内容（>100ms）。
        label: '手势期可见页不再派发 0.5x 占位（首内容拖到运动结束）',
        expect: '可见页首内容',
        from: '                this._render_pdf_page_direct(page_index, false, false, true);',
        to: '                this._render_pdf_page_direct(page_index, false, false, false);',
    },
    // ===== 预渲染不白做 =====
    {
        label: '连点翻页期照常预渲染（每翻一次换一批，成果全被驱逐）',
        expect: 'prerender_dispatch',
        from: '        // 邻域；与紧急预渲染泵连点期屏蔽是同一条理由（见 _check_page_visibility）。\n        if (this._dr_flipping_rapidly()) return;',
        to: '',
    },
    {
        label: '离场留档不为「装不下的页」设上限（回读注定被驱逐的位图）',
        // 期望落在 archive_readback 上而不是笼统的逐项检查：基线本身可能因别的
        // 改动先红，那样「expect: 没有单项比基线更高」会被已有失败满足，变异
        // 形同虚设。去掉 reach 上限后回读次数必然超过基线，才是本变异独有的信号。
        expect: 'archive_readback',
        from: '            if (reach < 1) return;\n            if (Math.abs(page_index - anchor) > reach) return;',
        to: '            if (reach < 1) return;',
    },
    // ===== 后台工作不抢翻页帧 =====
    {
        label: '连点翻页期照常预取缩略图',
        expect: '没有单项比基线更高',
        from: '        if (this._dr_flipping_rapidly()) return true;',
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
        label: 'L2 淘汰退回纯 LRU（未上屏副本挤掉已上屏页）',
        expect: 'L2 淘汰优先保留已上屏副本',
        from: '            if (seen_a !== seen_b) return seen_a ? 1 : -1;\n            return a[1].last_use - b[1].last_use;',
        to: '            return a[1].last_use - b[1].last_use;',
    },
    {
        label: 'L2 查询前多让出一个微任务（渲染启动时序改变）',
        expect: '没有单项比基线更高',
        from: '                const l2_entry = this._bitmap_l2_lookup(page_index, css_w, target_dpr);',
        to: '                const l2_entry = (await Promise.resolve(), this._bitmap_l2_lookup(page_index, css_w, target_dpr));',
    },
    {
        label: '离场留档不再跳过已有 L2 副本的页（白付回读）',
        expect: '没有单项比基线更高',
        from: '        if (this._bitmap_l2_max_bytes > 0 &&\n            this._bitmap_l2_peek(page_index, css_w, dpr) &&\n            this._bitmap_cache_bytes + w * h * 4 > this._bitmap_cache_max_bytes) return;',
        to: '',
    },
    // ===== 预览只服务从未渲染过的页（已渲染的页不再重复 0.5x，除非真实入口被暂停门挡住） =====
    {
        label: '已渲染过的页重新发 0.5x 预览（同一页重复栅格化）',
        expect: '总分不高于钉死的基线上限',
        from: '                (!prior_render || real_path_blocked) &&\n',
        to: '                true &&\n',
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
