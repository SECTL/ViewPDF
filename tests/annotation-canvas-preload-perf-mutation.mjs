// 逐个改坏「批注层临近预加载」的性能优化，断言 annotation-canvas-preload-perf.mjs 变红。
//
// 所有变异都发生在 os.tmpdir() 的源码副本上，仓库源码自始至终只读
// （AGENTS.md 的教训：变异泄漏到真源码会留下与当前改动无关的红）。
// 探针通过 READER_SRC 读取拼接后的变异源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = path.resolve('tests/annotation-canvas-preload-perf.mjs');
const ORIG = read_reader_source();

const M = [
  {
    label: '去掉窗口未变化早退（每帧重做差集）',
    expect: 'G1 窗口未变化的重复帧',
    from: `        if (this._dr_preload_sig === sig &&
            this._dr_preload_sig_epoch === (this._dr_preload_epoch || 0)) {
            return;
        }`,
    to: `        if (false) {
            return;
        }`,
  },
  {
    label: '签名忽略集合世代（外部改动后仍早退）',
    expect: 'G1b 集合被外部改动后同一窗口必须重跑',
    from: '            this._dr_preload_sig_epoch === (this._dr_preload_epoch || 0)) {',
    to: '            true) {',
  },
  {
    label: '骨架池不再被取用（反转时销毁重建）',
    expect: 'G2 方向反转复用骨架',
    from: '        if (this._dr_preload_pool_take(page_index, page_data)) return true;',
    to: '        if (false) return true;',
  },
  {
    label: '释放时直接销毁、不入池',
    expect: 'G2 方向反转复用骨架',
    from: '        this._dr_preload_pool_put(page_index, page_data);',
    to: '        this._destroy_page_tiles(page_index);',
  },
  {
    label: '池不设上限',
    expect: 'G2b 新区域往复：池从不超过 K',
    from: '        while (pool.size > ANNOTATION_PRELOAD_MAX) {',
    to: '        while (pool.size > 1000) {',
  },
  {
    label: '让路快照恢复每帧展开（[...preload]）',
    expect: 'G3 让路快照实例级复用',
    from: '        for (const i of preload) scratch.push(i);',
    to: '        for (const i of [...preload]) scratch.push(i);',
  },
  {
    label: '目标数组恢复每帧新建',
    expect: 'G3 目标数组实例级复用',
    from: '        const targets = this._dr_preload_targets || (this._dr_preload_targets = []);',
    to: '        const targets = [];',
  },
  {
    label: '取消「让路与补位交错」（先全部释放再补位）',
    expect: 'G2b 新区域往复',
    from: `        this._dr_preload_cursor = 0;
        const scratch = this._dr_preload_scratch || (this._dr_preload_scratch = []);
        scratch.length = 0;
        for (const i of preload) scratch.push(i);
        let released = 0;
        while (true) {
            while (this._dr_preload_cursor < targets.length) {
                if (preload.size >= max) break;
                const i = targets[this._dr_preload_cursor++];
                if (preload.has(i)) continue;
                if (this._dr_preload_annotation_layer(i)) preload.add(i);
            }
            if (released >= scratch.length) break;
            const i = scratch[released++];
            if (targets.includes(i)) continue;
            if (pages[i]?.is_visible) continue;
            this._dr_release_preloaded_annotation(i);
        }`,
    to: `        for (const i of preload) {
            if (targets.includes(i)) continue;
            if (pages[i]?.is_visible) continue;
            this._dr_release_preloaded_annotation(i);
        }
        for (const i of targets) {
            if (preload.size >= max) break;
            if (preload.has(i)) continue;
            if (this._dr_preload_annotation_layer(i)) preload.add(i);
        }`,
  },
  {
    label: '关文档时不清理骨架池',
    expect: 'G6 清理后骨架池为空',
    from: `            this._destroy_page_tiles(i);
        }
        this._dr_preload_pool_clear();`,
    to: `            this._destroy_page_tiles(i);
        }`,
  },
  {
    label: '几何变化不作废窗口签名',
    expect: 'G8 几何变化作废预加载窗口签名',
    from: `        this._invalidate_base_width_cache();
        // 缩略图后台预取在尺寸变化期间没有意义：页位置每帧都在动，预取窗口
        // 立即作废，还会和 resize 的轻量重布局抢主线程（LoAF 实测 idle 回调
        // 386ms）。停手后由正常的当前页变化重新武装。
        this._cancel_sidebar_thumb_prefetch?.();
        // 预加载窗口的早退签名同样作废：页尺寸变了，同一窗口下的骨架网格
        // 可能已不匹配，必须重新走一遍差集/网格校验。
        this._dr_preload_sig = null;`,
    to: `        this._invalidate_base_width_cache();`,
  },
];

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ann-preload-perf-mut-'));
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
    console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 4)
      .map((l) => '        ' + l).join('\n'));
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
