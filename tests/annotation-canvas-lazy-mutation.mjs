// 逐个改坏批注画布懒加载的不变式，断言 annotation-canvas-lazy.mjs 变红。
//
// 所有变异都发生在 os.tmpdir() 的源码副本上，仓库源码自始至终只读
// （AGENTS.md 的教训：变异泄漏到真源码会留下与当前改动无关的红）。
// harness 通过 READER_SRC 读取拼接后的变异源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = path.resolve('tests/annotation-canvas-lazy.mjs');
const ORIG = read_reader_source();

const M = [
  {
    label: '删掉 _init_page_tiles 的懒加载闸门（运动期空页直接落 deferred）',
    expect: '运动期空页：不落 deferred 标记',
    from: '        if (!this._dr_annotation_canvas_allowed(page_data)) return;\n',
    to: '',
  },
  {
    label: '闸门连有笔迹页也挡（运动期笔迹页不再照常加载）',
    expect: '运动期有笔迹页：照常创建 TileRenderer',
    from: '        if ((page_data.stroke_history?.length || 0) > 0) return true;',
    to: '        if ((page_data.stroke_history?.length || 0) > 0) return false;',
  },
  {
    label: '去掉落笔 force 豁免（运动期写字没有画布）',
    expect: '运动期落笔（force）：必须立刻建画布',
    from: '        if (page_data._tiles_force) return true;\n',
    to: '',
  },
  {
    label: '运动判据丢掉渲染暂停窗口（拖拽/滚动不算运动）',
    expect: '运动判据：拖拽/滚动（渲染暂停窗口）为真',
    from: '        return this._dr_renders_paused() ||',
    to: '        return false ||',
  },
  {
    label: '运动判据丢掉惯性（滑行中空页被提前解析）',
    expect: '运动判据：惯性为真',
    from: '            this._dr_momentum_active === true ||\n',
    to: '',
  },
  {
    label: '运动判据丢掉翻页动画（动画中空页被提前解析）',
    expect: '运动判据：翻页动画为真',
    from: '            this._dr_flip_anim_timer !== null;',
    to: '            false;',
  },
  {
    label: '门控恒放行（懒加载等于不存在）',
    expect: '运动期空页：不落 deferred 标记',
    from: '        return !this._dr_annotation_motion_active();',
    to: '        return true;',
  },
  {
    label: '闸门挪到 deferred 标记之后（标记先落，收尾扫描再也进不来）',
    expect: '运动期空页：不落 deferred 标记',
    from: '        if (!this._dr_annotation_canvas_allowed(page_data)) return;\n\n'
      + '        // 无批注时延迟创建 tile（节省 GPU 显存和 DOM 节点），首次落笔时真正初始化。\n'
      + '        // 但缓存尚未恢复时禁止该判定：二次打开时可见性检查可能早于缓存 IPC 完成，\n'
      + '        // 若此时把"批注暂为空"的页面标记为 deferred+initialized，\n'
      + '        // 后续所有初始化入口（_on_page_visible/inputDown 门控）都会被\n'
      + '        // is_tiles_initialized=true 挡住，已恢复的批注将永远不可见（只能靠落笔解锁）\n'
      + '        if (page_data.stroke_history.length === 0 && !page_data._tiles_force) {\n'
      + '            this._dr_resolve_empty_annotation(page_data);\n'
      + '            return;\n'
      + '        }',
    to: '        // 无批注时延迟创建 tile（节省 GPU 显存和 DOM 节点），首次落笔时真正初始化。\n'
      + '        // 但缓存尚未恢复时禁止该判定：二次打开时可见性检查可能早于缓存 IPC 完成，\n'
      + '        // 若此时把"批注暂为空"的页面标记为 deferred+initialized，\n'
      + '        // 后续所有初始化入口（_on_page_visible/inputDown 门控）都会被\n'
      + '        // is_tiles_initialized=true 挡住，已恢复的批注将永远不可见（只能靠落笔解锁）\n'
      + '        if (page_data.stroke_history.length === 0 && !page_data._tiles_force) {\n'
      + '            this._dr_resolve_empty_annotation(page_data);\n'
      + '            return;\n'
      + '        }\n'
      + '        if (!this._dr_annotation_canvas_allowed(page_data)) return;',
  },
  {
    label: '_on_page_visible 的懒加载分支被关掉（运动期空页仍落 deferred）',
    expect: '运动期空页可见：不调 _dr_defer_tile_init',
    from: '                if (!this._dr_annotation_canvas_allowed(page_data)) {',
    to: '                if (false) {',
  },
  {
    label: '收尾解析不再跳过运动中（运动期同步建瓦片）',
    expect: '运动中收尾解析是 no-op',
    from: '        if (this._open_prerender_locked) return;\n'
      + '        if (this._dr_annotation_motion_active()) return;',
    to: '        if (this._open_prerender_locked) return;',
  },
  {
    label: '收尾解析不再尊重打开期预渲染锁（零几何下建瓦片）',
    expect: '打开期锁定：收尾解析是 no-op',
    from: '        if (this._open_prerender_locked) return;\n'
      + '        if (this._dr_annotation_motion_active()) return;',
    to: '        if (this._dr_annotation_motion_active()) return;',
  },
  {
    label: '收尾解析不再跳过已解析页（每次扫描全量重做）',
    expect: '收尾解析幂等：已解析页不再重做',
    from: '            if (pd.is_tiles_initialized) { pending.delete(i); continue; }',
    to: '',
  },
  {
    label: '收尾解析连有笔迹页也同步建（绕过错峰队列）',
    expect: '收尾：有笔迹页 1 不在这里同步建',
    from: '            if ((pd.stroke_history?.length || 0) > 0) { pending.delete(i); continue; }',
    to: '',
  },
  {
    label: '收尾解析不再校验可见性（残留登记的不可见页被解析）',
    expect: '收尾：不可见页 3 完全没被碰',
    from: '            if (!pd || !pd.is_visible) { pending.delete(i); continue; }',
    to: '            if (!pd) { pending.delete(i); continue; }',
  },
  {
    label: '收尾解析什么都不做（可见页永远等下一次交互）',
    expect: '收尾：可见空页 0 已解析',
    from: '        for (const i of pending) {',
    to: '        for (const i of []) {',
  },
  {
    label: '收尾解析的调用点被删（运动结束不再补扫）',
    expect: '扫描调用收尾解析',
    from: '        if (!this._dr_scan_visible_only) this._dr_settle_annotation_layers();\n',
    to: '',
  },
  {
    label: '收尾解析在运动补扫（visible_only）里也跑',
    expect: '收尾解析只在全量扫描里调用',
    from: '        if (!this._dr_scan_visible_only) this._dr_settle_annotation_layers();',
    to: '        this._dr_settle_annotation_layers();',
  },
  {
    label: '_render_page_strokes 丢掉页历史引用（重载后笔迹消失）',
    expect: '第一次加载的笔迹',
    from: '        page_data.tile_renderer._strokeHistoryRef = page_data.stroke_history;',
    to: '        page_data.tile_renderer._strokeHistoryRef = [];',
  },
  // ── 跨页瓦片预算（layout.js） ──
  {
    label: '空笔迹出口不执行跨页预算（漏掉一半增长点）',
    expect: '两条出口都执行跨页预算',
    from: '            this._enforce_annotation_canvas_budget?.(page_index);\n'
      + '            this._enforce_canvas_budget?.();\n'
      + '            return;',
    to: '            return;',
  },
  {
    label: '批注瓦片不按档位预算设单页上限',
    expect: '批注瓦片按档位预算设单页硬上限',
    from: '            maxBytes: this._canvas_budget_bytes,\n',
    to: '',
  },
  {
    label: '跨页预算不排除当前正在渲染的页',
    expect: '排除当前渲染页：不回收它',
    from: '            if (h.pd.is_visible || h.i === center || h.i === exclude_index) continue;',
    to: '            if (h.pd.is_visible || h.i === center) continue;',
  },
  {
    label: '跨页预算连可见/活动页也回收（白屏）',
    expect: '可见/活动页永不主动回收',
    from: '            if (h.pd.is_visible || h.i === center || h.i === exclude_index) continue;',
    to: '            if (h.i === exclude_index) continue;',
  },
  {
    label: '跨页预算把零字节页也当候选（懒分配空网格白跑）',
    expect: '零字节页不参与回收',
    from: '            if (bytes <= 0) continue;',
    to: '',
  },
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-lazy-mut-'));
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

// ===== 真实 TileRenderer 的懒分配变异（VP_APP_SRC 指向临时副本） =====
// 与上面同理：只在 os.tmpdir() 的副本上改文件，仓库源码只读。
const APP_TMP = path.join(tmpDir, 'app');
fs.mkdirSync(path.join(APP_TMP, 'modules/canvas'), { recursive: true });
for (const rel of ['modules/canvas/tile-renderer.js', 'modules/canvas/resolution-controller.js']) {
  fs.copyFileSync(path.join('src', rel), path.join(APP_TMP, rel));
}
const TILE_PATH = path.join(APP_TMP, 'modules/canvas/tile-renderer.js');
const TILE_ORIG = fs.readFileSync(TILE_PATH, 'utf8');
const READER_CLEAN = path.join(tmpDir, 'reader-clean.js');
fs.writeFileSync(READER_CLEAN, ORIG, 'utf8');

const TILE_M = [
  {
    label: '懒分配 resize_grid 仍同步读可见集（强制布局）',
    expect: '懒分配：init 不读页面布局',
    from: '        let visibleKeys = null;',
    to: '        let visibleKeys = this.get_visible_keys();',
  },
  {
    label: '空块的 dpr 不符仍把 needChange 顶成 true（每帧空转 rAF）',
    expect: '空块不触发 DPR 重建 rAF',
    from: `            if (!info.canvas) {
                info.dpr = targetDpr;
                continue;
            }`,
    to: `            if (false) {
                info.dpr = targetDpr;
                continue;
            }`,
  },
  {
    label: '首次分配仍用旧意图（1x 建完立刻重分配重画）',
    expect: '首次分配按目标 DPR',
    from: '        const target = (dpr > 0) ? dpr : this._calc_target_dpr(this._lastScale || 1);',
    to: '        const target = (dpr > 0) ? dpr : (info.dpr || 1);',
  },
  {
    label: '空块 idle 回收也算「回收成功」（白跑 rebuild + 分片）',
    expect: '空块回收不触发 rebuild',
    from: `                            info.dpr = 1;
                            continue;`,
    to: `                            this._recreate_tile(info, 1, true);
                            anyShrunk = true;
                            continue;`,
  },
  {
    label: '空块标脏仍排 idle 分片（每片都空转）',
    expect: '空块标脏不排 idle 分片',
    from: `            if (!info.canvas) continue;
            if (this.dirty.has(info.key) && !justHandledKeys.has(info.key)) {`,
    to: `            if (this.dirty.has(info.key) && !justHandledKeys.has(info.key)) {`,
  },
];

for (const m of TILE_M) {
  const hits = TILE_ORIG.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次（必须恰好 1 次）');
    continue;
  }
  const mutated = TILE_ORIG.replace(m.from, m.to);
  if (mutated === TILE_ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作变异'); continue; }
  fs.writeFileSync(TILE_PATH, mutated, 'utf8');

  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      cwd: process.cwd(), encoding: 'utf8', timeout: 120000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, READER_SRC: READER_CLEAN, VP_APP_SRC: APP_TMP },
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
  fs.writeFileSync(TILE_PATH, TILE_ORIG, 'utf8');
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;