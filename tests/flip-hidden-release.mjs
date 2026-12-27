// 翻页动画期间的 hidden 回收与位图留档。
//
// 为什么必须真跑：两处都是纯控制流 —— 「动画中提前摘画布」和「运动期跳过留档」
// 在源码里都只是一行 if，正则看不出对错；症状只在真机出现（旧页滑出途中变白 /
// 翻回上一页重新栅格化）。
//
// 做法：从真实 document_reader.js 里抠出 _check_page_visibility 的 hidden 差集块
// 与 _archive_page_bitmap 的方法体直接执行。测的是真代码，不是复刻品。
//
// READER_SRC 可指向别处 —— 变异测试靠它把改坏的源码喂进来。
import fs from 'node:fs';
import { read_reader_source_from_env } from './_reader-source.mjs';

const SRC = read_reader_source_from_env();

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const o = Object.is(got, want);
  if (o) pass++; else fail++;
  console.log((o ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};
const ok = (label, cond, extra = '') => eq(label + (extra ? '  ' + extra : ''), !!cond, true);

// ---- 抠出 hidden 差集块 ----
// 锚点是块的首尾两条语句；止点用「最终赋值 + 8 空格闭合」的完整模式，
// 因为动画分支里也有一处同样的赋值（只找赋值会截在 if 分支内部，
// 差集与收敛就根本没被提取）。
function extractHiddenBlock() {
  const a = SRC.indexOf('const prev_visible = this._dr_prev_visible;');
  if (a < 0) return null;
  const tail = 'this._dr_prev_visible = cur_visible;\n        }';
  const b = SRC.indexOf(tail, a);
  if (b < 0) return null;
  const body = SRC.slice(a, b + tail.length);
  try {
    return new Function('return function(cur_visible) {\n' + body + '\n};')();
  } catch (e) {
    console.log('FAIL  抠 hidden 块时编译失败: ' + e.message);
    return null;
  }
}

// ---- 抠出方法体（保留 this 语义） ----
function extractMethod(name, params = '') {
  const m = new RegExp('(?:^|\\n)\\s*' + name + '\\s*\\([^)]*\\)\\s*\\{([\\s\\S]*?)\\n    \\}').exec(SRC);
  if (!m) return null;
  return new Function(...params.split(',').filter(Boolean), m[1]);
}

const hiddenBlock = extractHiddenBlock();
ok('抠出 hidden 差集块', !!hiddenBlock);
if (!hiddenBlock) process.exit(1);

// ===== 1. 翻页动画中不得回收起点可见页 =====
{
  const self = {
    _dr_flip_anim_timer: 1,
    _dr_prev_visible: new Set([0]),
    hidden: [],
    _on_page_hidden(i) { this.hidden.push(i); },
  };
  hiddenBlock.call(self, new Set([1]));
  eq('动画中不隐藏起点可见页', self.hidden.length, 0);
  eq('  并集保留旧页', [...self._dr_prev_visible].sort((a, b) => a - b).join(), '0,1');

  // 动画中继续扫描（例如渲染提交触发的补扫）：并集继续累积
  hiddenBlock.call(self, new Set([1, 2]));
  eq('  多次扫描仍不回收', self.hidden.length, 0);
  eq('  并集累积', [...self._dr_prev_visible].sort((a, b) => a - b).join(), '0,1,2');

  // 动画结束：定时器清空后的补扫统一回收
  self._dr_flip_anim_timer = null;
  hiddenBlock.call(self, new Set([2]));
  eq('动画结束的补扫统一回收', self.hidden.sort((a, b) => a - b).join(), '0,1');
  eq('  可见集收敛', [...self._dr_prev_visible].join(), '2');
}

// ===== 2. 无动画时维持原行为（hidden 恰好一次） =====
{
  const self = {
    _dr_flip_anim_timer: null,
    _dr_prev_visible: new Set([5]),
    hidden: [],
    _on_page_hidden(i) { this.hidden.push(i); },
  };
  hiddenBlock.call(self, new Set([6]));
  eq('无动画：立即回收', self.hidden.join(), '5');
  eq('  可见集收敛', [...self._dr_prev_visible].join(), '6');
}

// ===== 3. 首帧（prev 为空）不炸，动画中也只取当前集 =====
{
  const self = { _dr_flip_anim_timer: 1, _dr_prev_visible: null, hidden: [], _on_page_hidden(i) { this.hidden.push(i); } };
  hiddenBlock.call(self, new Set([3]));
  eq('首帧动画中：无历史可见集', [...self._dr_prev_visible].join(), '3');
}

// ===== 4. 位图留档：连续滑动跳过，翻页动画中照常 =====
const archive = extractMethod('_archive_page_bitmap', 'page_index,createImageBitmap');
ok('抠出 _archive_page_bitmap 方法体', !!archive);
if (archive) {
  const fakeBm = { width: 100, height: 100 };
  const runArchive = ({ paused, cachePaused = paused, flipping, cap = 96 * 1024 * 1024, w = 100, h = 100 }) => {
    const puts = [];
    let calls = 0;
    const self = {
      _dr_renders_paused: () => paused,
      _dr_cache_paused: () => cachePaused,
      _dr_flip_anim_timer: flipping ? 1 : null,
      _bitmap_cache_max_bytes: cap,
      _bitmap_cache_max_entries: 8,
      page_manager: {
        pages_list: [{
          pdf_canvas: { width: w, height: h },
          pdf_render_css_width: 100,
          pdf_render_dpr: 1,
        }],
      },
      _bitmap_cache_peek: () => null,
      _bitmap_l2_lookup: () => null,
      _bitmap_cache_put: (...a) => puts.push(a),
    };
    const createImageBitmap = () => {
      calls++;
      // 同步 thenable：避免测试为了等一个微任务而引入异步竞速
      return { then(cb) { cb(fakeBm); return { catch() {} }; } };
    };
    archive.call(self, 0, createImageBitmap);
    return { calls, puts: puts.length };
  };

  eq('跨页连续滑动中不留档（同步回读代价）', runArchive({ paused: true, flipping: false }).calls, 0);
  eq('同页平移（渲染暂停但未跨页）照常留档',
    runArchive({ paused: true, cachePaused: false, flipping: false }).calls, 1);
  eq('翻页动画中仍留档位图', runArchive({ paused: true, flipping: true }).calls, 1);
  eq('  且真正写入缓存', runArchive({ paused: true, flipping: true }).puts, 1);
  eq('非手势期照常留档', runArchive({ paused: false, flipping: false }).calls, 1);
  // 单页位图就超过整个缓存上限（8K 整页 316MB vs 96MB 预算）：留档后必然被下一次
  // put 驱逐，同步 GPU 回读不白付。reach = 0 必须真的跳过。
  eq('单页超过整个缓存上限时不留档', runArchive({ paused: false, flipping: false, w: 8000, h: 8000 }).calls, 0);
}

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
