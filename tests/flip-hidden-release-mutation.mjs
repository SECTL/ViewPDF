// 逐个改坏 flip-hidden-release.mjs 依赖的不变式，断言套件会变红。
//
// 判定标准是「报告里出现预期标签的 FAIL 行」，不是「退出码非 0」：
// 变异一旦让源码编译不过，harness 会零 FAIL 行直接退出，那不叫守卫生效。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const SRC_PATH = 'src/modules/pdf/document_reader.js';
const HARNESS = 'tests/flip-hidden-release.mjs';
const ORIGINAL = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flip-hidden-mut-'));
const tmpSrc = path.join(tmpDir, 'document_reader.js');

const MUTATIONS = [
  {
    label: '动画期间照常回收（旧页滑出途中被摘画布）',
    expect: '动画中不隐藏起点可见页',
    from: `        const prev_visible = this._dr_prev_visible;
        if (this._dr_scan_visible_only || this._dr_flip_anim_timer !== null) {`,
    to: `        const prev_visible = this._dr_prev_visible;
        if (false) {`,
  },
  {
    label: '动画期间不保留并集（只留当前可见集）',
    expect: '动画结束的补扫统一回收',
    // 合并后的源码是 if/else 形式（不是就地并入的单行），变异仍按「只留当前集」：
    // 把并集整体替换成当前可见集，动画起点可见页不再被保留，动画结束的补扫就漏掉它们。
    from: `            if (!prev_visible) {
                this._dr_prev_visible = cur_visible;
            } else {
                for (const i of cur_visible) prev_visible.add(i);
            }`,
    to: `            this._dr_prev_visible = cur_visible;`,
  },
  {
    label: '翻页动画中仍按运动期跳过留档（翻回必重渲）',
    expect: '翻页动画中仍留档位图',
    // 带上一行注释定位到 _archive_page_bitmap：同样的条件在 _bitmap_l2_capture
    // 里也有一份（编码前的运动期门控），裸条件会命中两处。
    from: '// 降密度保持窗口，那不是「正在连续滑动」。\n        if (this._dr_cache_paused?.() === true && this._dr_flip_anim_timer === null) return;',
    to: '// 降密度保持窗口，那不是「正在连续滑动」。\n        if (this._dr_cache_paused?.() === true) return;',
  },
  {
    label: '跨页滑动期也做同步回读留档（滑行卡顿）',
    expect: '跨页连续滑动中不留档（同步回读代价）',
    from: '// 降密度保持窗口，那不是「正在连续滑动」。\n        if (this._dr_cache_paused?.() === true && this._dr_flip_anim_timer === null) return;',
    to: '// 降密度保持窗口，那不是「正在连续滑动」。\n        if (false) return;',
  },
  {
    label: '整页位图超过整个缓存上限仍做同步回读（留档必被驱逐）',
    expect: '单页超过整个缓存上限时不留档',
    // reach 预筛与新容量准入是串联的两道尺寸判据：单独拆掉一道，另一道
    // 仍会拒绝这次回读，探针就抓不到。因此这条变异同时拆两道，证明
    // 「按真实画布尺寸准入」整体上是留档的硬前提。
    edits: [
      { from: '            if (reach < 1) return;', to: '            if (false) return;' },
      {
        from: 'if (page_index === anchor && free_count_now > 0 && w * h * 4 <= free_bytes_now) {',
        to: 'if (page_index === anchor) {',
      },
    ],
  },
];

let pass = 0, fail = 0;
fs.writeFileSync(tmpSrc, ORIGINAL, 'utf8');

for (const m of MUTATIONS) {
  const edits = m.edits || [{ from: m.from, to: m.to }];
  let mutated = ORIGINAL;
  let anchorFail = null;
  for (const e of edits) {
    const hits = mutated.split(e.from).length - 1;
    if (hits !== 1) { anchorFail = '变异锚点出现 ' + hits + ' 次（必须恰好 1 次，否则测的是别的东西）'; break; }
    mutated = mutated.replace(e.from, e.to);
  }
  if (anchorFail) {
    fail++;
    console.log('FAIL  [' + m.label + '] ' + anchorFail);
    continue;
  }
  if (mutated === ORIGINAL) {
    fail++;
    console.log('FAIL  [' + m.label + '] 变异是空操作');
    continue;
  }
  fs.writeFileSync(tmpSrc, mutated, 'utf8');

  let out = '', crashed = false;
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      encoding: 'utf8', env: { ...process.env, READER_SRC: tmpSrc }, timeout: 60000,
    });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
    crashed = /SyntaxError|ReferenceError: .* is not defined|Cannot read|not iterable/.test(out) && !/^FAIL/m.test(out);
  }

  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) {
    pass++;
    console.log('PASS  ' + m.label + '   → ' + m.expect);
  } else if (crashed) {
    fail++;
    console.log('FAIL  [' + m.label + '] harness 崩了（不是断言失败），不算守卫生效:\n' +
      out.split('\n').filter((l) => /Error/.test(l)).slice(0, 3).join('\n'));
  } else {
    fail++;
    console.log('FAIL  [' + m.label + '] 没抓到（预期标签：' + m.expect + '）\n' +
      out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 6).join('\n'));
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
