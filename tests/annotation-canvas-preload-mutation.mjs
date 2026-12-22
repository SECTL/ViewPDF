// 逐个改坏批注层临近预加载的不变式，断言 annotation-canvas-preload.mjs 变红。
//
// 所有变异都发生在 os.tmpdir() 的源码副本上，仓库源码自始至终只读
// （AGENTS.md 的教训：变异泄漏到真源码会留下与当前改动无关的红）。
// harness 通过 READER_SRC 读取拼接后的变异源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = path.resolve('tests/annotation-canvas-preload.mjs');
const ORIG = read_reader_source();

const M = [
  {
    label: '删掉空笔迹页的提前拒绝（空页也因预加载建层）',
    expect: '临近空页 6：不落 deferred 标记',
    from: '        if ((page_data.stroke_history?.length || 0) === 0) return false;\n',
    to: '',
  },
  {
    label: '窗口不设上界（距离 > N 的页也被预加载）',
    expect: '第 N+1 页（8）在窗口外：不建层',
    from: '        for (let d = 1; d <= span; d++) {\n            const i = center + forward * d;',
    to: '        for (let d = 1; d <= span + 100; d++) {\n            const i = center + forward * d;',
  },
  {
    label: '去掉并发上限 K',
    expect: '静止窗口按 K 截断',
    from: '                if (preload.size >= max) break;',
    to: '                if (preload.size >= max + 100) break;',
  },
  {
    label: '方向恒为正向（反转后仍铺旧侧）',
    expect: '反转后旧侧（11/12）全部释放',
    from: '        const forward = dir !== 0 ? (dir > 0 ? 1 : -1) : 1;',
    to: '        const forward = 1;',
  },
  {
    label: '窗口外的旧预加载不释放（两侧同时铺）',
    expect: '反转后旧侧（11/12）全部释放',
    from: '            this._dr_release_preloaded_annotation(i);\n',
    to: '',
  },
  {
    label: '运动中也为反方向收集目标（不再方向优先）',
    expect: '运动中只铺方向前方：后 1 页不在',
    from: '        if (dir === 0) {\n            for (let d = 1; d <= span; d++) {\n                const i = center - forward * d;',
    to: '        if (true) {\n            for (let d = 1; d <= span; d++) {\n                const i = center - forward * d;',
  },
  {
    label: '预加载分支被关掉（骨架直接标成已初始化并栅格化）',
    expect: '骨架未标记已初始化（进入视口时才补内容）',
    from: '        if (this._dr_preloading_annotation) {',
    to: '        if (false) {',
  },
  {
    label: '预加载分支顺手栅格化笔迹（骨架变成重活）',
    expect: '骨架不栅格化笔迹（没有重建指令）',
    from: '            page_data._dr_preload_grid_h = tile_h;\n            return;',
    to: '            page_data._dr_preload_grid_h = tile_h;\n            this._render_page_strokes(page_index);\n            return;',
  },
  {
    label: '预加载骨架计入 _pages_with_tiles（提前进入回收/DPR 生命周期）',
    expect: '骨架分支不进入 _pages_with_tiles',
    from: '            page_data._dr_preload_grid_h = tile_h;\n            return;',
    to: '            page_data._dr_preload_grid_h = tile_h;\n            this._pages_with_tiles.add(page_index);\n            return;',
  },
  {
    label: '进入视口时不复用骨架（同一页建两个 TileRenderer）',
    expect: '预加载 + 进入视口总共只创建一个 TileRenderer',
    from: '        if (page_data._dr_annotation_preloaded && page_data.tile_renderer) {',
    to: '        if (false && page_data.tile_renderer) {',
  },
  {
    label: '复用不校验网格尺寸（resize 后用旧网格落块）',
    expect: '尺寸变化后按新宽度重建网格',
    from: '            if (page_data._dr_preload_grid_w === cur_w &&\n                page_data._dr_preload_grid_h === cur_h &&',
    to: '            if (true &&\n                true &&',
  },
  {
    label: '可见页也走预加载',
    expect: '可见页 6 不因预加载建骨架',
    from: '        if (!page_data || page_data.is_visible || page_data.is_virtualized) return false;',
    to: '        if (!page_data || page_data.is_virtualized) return false;',
  },
  {
    label: '销毁路径不清预加载标志',
    expect: '标志全部复位、渲染器全部释放',
    from: `        page_data._dr_annotation_preloaded = false;
        page_data._dr_preload_grid_w = 0;
        page_data._dr_preload_grid_h = 0;
        this._dr_annotation_preload_set?.delete(page_index);
        // 集合被外部改动：早退签名作废（见 _dr_preload_near_annotation_layers）。`,
    to: `        page_data._dr_preload_grid_w = 0;
        page_data._dr_preload_grid_h = 0;
        this._dr_annotation_preload_set?.delete(page_index);
        // 集合被外部改动：早退签名作废（见 _dr_preload_near_annotation_layers）。`,
  },
  {
    label: '销毁路径不摘预加载集合',
    expect: '销毁全部瓦片后预加载集合清空',
    from: `        this._dr_annotation_preload_set?.delete(page_index);
        // 集合被外部改动：早退签名作废（见 _dr_preload_near_annotation_layers）。
        this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
        this._pages_with_tiles.delete(page_index);`,
    to: `        this._dr_preload_epoch = (this._dr_preload_epoch || 0) + 1;
        this._pages_with_tiles.delete(page_index);`,
  },
  {
    label: '运动期/补扫仍收敛窗口（闸门被绕过）',
    expect: '运动中不建骨架',
    from: '        if (this._dr_annotation_motion_active() || this._dr_scan_visible_only) {',
    to: '        if (false) {',
  },
  {
    label: 'visible_only 补扫仍收敛窗口',
    expect: 'visible_only 扫描不建骨架',
    from: '        if (this._dr_annotation_motion_active() || this._dr_scan_visible_only) {',
    to: '        if (this._dr_annotation_motion_active()) {',
  },
  {
    label: '开发者开关被绕过（关闭时仍预加载）',
    expect: '开关关闭：预加载集合清空',
    from: '        if (window.__devAnnotationPreload !== true) {',
    to: '        if (false) {',
  },
  {
    label: '开关关闭时不收回已有骨架',
    expect: '开关关闭：页上的骨架全部摘除',
    from: '                this._dr_preload_shutdown();\n',
    to: '',
  },
  {
    label: '把窗口 N 调成 99',
    expect: '预加载集合 = 前方两页',
    from: 'const ANNOTATION_PRELOAD_SPAN = 2;',
    to: 'const ANNOTATION_PRELOAD_SPAN = 99;',
  },
  {
    label: '把上限 K 调成 99',
    expect: '静止窗口按 K 截断',
    from: 'const ANNOTATION_PRELOAD_MAX = 3;',
    to: 'const ANNOTATION_PRELOAD_MAX = 99;',
  },
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-preload-mut-'));
const srcPath = path.join(tmpDir, 'reader-concat.js');

let pass = 0, fail = 0;
for (const m of M) {
  const hits = ORIG.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次（必须恰好 1 次）');
    continue;
  }
  const mutated = ORIG.replace(m.from, m.to);
  if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作变异'); continue; }
  fs.writeFileSync(srcPath, mutated, 'utf8');

  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, READER_SRC: srcPath },
    });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }

  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label + '   → ' + m.expect); }
  else {
    fail++;
    console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
    console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3)
      .map((l) => '        ' + l).join('\n'));
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
