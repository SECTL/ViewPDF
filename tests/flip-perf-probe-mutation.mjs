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
        label: '_on_page_visible 重新让 _resize_page_layout 抢先派发渲染',
        expect: '没有同一目标的重复栅格化',
        from: '                    this._resize_page_layout(page_index, this._get_page_base_width(), false, true);',
        to: '                    this._resize_page_layout(page_index, this._get_page_base_width());',
    },
    {
        label: '_resize_page_layout 的渲染改回 force（绕过参数守卫）',
        expect: '没有同一目标的重复栅格化',
        from: '                // 在途的旧参数渲染由提交后的收敛检查跟进接管。\n                this._render_pdf_page_direct(page_index);',
        to: '                // 在途的旧参数渲染由提交后的收敛检查跟进接管。\n                this._render_pdf_page_direct(page_index, true);',
    },
    {
        label: '被 seq 接管的旧渲染仍落到主线程栅格化',
        expect: '没有单项比基线更高',
        from: '                // 只有「渲染线程不可用/打开失败」才该回退主线程，此时 seq 未变。\n                if (page_data.pdf_render_seq !== my_seq) return;',
        to: '',
    },
    // ===== 预渲染不白做 =====
    {
        label: '连点翻页期照常预渲染（每翻一次换一批，成果全被驱逐）',
        expect: '空白且无写入者',
        from: '        // 邻域；与紧急预渲染泵连点期屏蔽是同一条理由（见 _check_page_visibility）。\n        if (this._dr_flipping_rapidly()) return;',
        to: '',
    },
    {
        label: '离场留档不为「装不下的页」设上限（回读注定被驱逐的位图）',
        expect: '没有同一目标的重复栅格化',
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
