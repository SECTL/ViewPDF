// 逐个改坏 reader-lifecycle-probe.mjs 依赖的不变式，断言探针会变红。
//
// 判定标准是「报告里出现预期标签的 FAIL 行」，不是「退出码非 0」：
// 变异一旦让模块加载失败，harness 会零 FAIL 行直接退出，那不叫守卫生效。
//
// 变异只发生在 os.tmpdir() 的源码副本上（AGENTS.md：任何会改文件的测试，
// 宁可多复制一份，也不要在真源码上写）。
//
// 用法：node tests/reader-lifecycle-probe-mutation.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/reader-lifecycle-probe.mjs';
const ORIGINAL = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-lifecycle-mut-'));
const tmpSrc = path.join(tmpDir, 'reader-concat.js');

const MUTATIONS = [
  {
    label: '_setup_events 不再幂等（重复绑定输入源）',
    expect: '只创建一个 InputSource',
    from: '        if (this._input_source) return;',
    to: '',
  },
  {
    label: '键盘监听不再先摘旧的（切标签重复注册）',
    expect: '净 keydown 监听数为 1',
    from: `        if (this._bound_handle_keydown) {
            document.removeEventListener('keydown', this._bound_handle_keydown);
        }
        this._bound_handle_keydown = (e) => this._handle_keydown(e);`,
    to: `        this._bound_handle_keydown = (e) => this._handle_keydown(e);`,
  },
  {
    label: 'close() 不作废手势态',
    expect: '双指标记归零',
    from: `        // 手势态/运动定时器一并作废：惯性 idle 收尾、排队中的 transform rAF、
        // 翻页动画与双指标记都没有 is_open 门控，留着会在下一次打开的文档上
        // 继续写 transform 或钳制位置（详见 _dr_abort_gesture 注释）。
        this._dr_abort_gesture();`,
    to: '',
  },
  {
    label: '作废手势时不取消延后的惯性 idle 收尾',
    expect: '延后 idle 收尾已取消',
    from: `        if (this._dr_momentum_final_id !== null) {
            if (window.cancelIdleCallback) window.cancelIdleCallback(this._dr_momentum_final_id);
            this._dr_momentum_final_id = null;
        }
        this._dr_flip_animate_cancel();`,
    to: `        this._dr_flip_animate_cancel();`,
  },
  {
    label: '作废手势时不取消排队的 transform rAF',
    expect: 'transform rAF 已取消',
    from: `        if (this._dr_transform_raf_id !== null) {
            cancelAnimationFrame(this._dr_transform_raf_id);
            this._dr_transform_raf_id = null;
        }
        this._dr_pending_transform = null;`,
    to: `        this._dr_pending_transform = null;`,
  },
  {
    label: '作废手势时不复位双指标记',
    expect: '双指标记归零',
    from: `        this._ignoredFingerIds.clear();
        this._dr_multi_touch_active = false;
        this._pinchProcessedFirstDelta = false;`,
    to: `        this._ignoredFingerIds.clear();
        this._pinchProcessedFirstDelta = false;`,
  },
  {
    label: '恢复保活视图后不重配 pinch 死区',
    expect: 'move 模式 pinch 无启动延迟',
    from: `        this._apply_pinch_mode();
        this._sync_draw_mode_buttons();`,
    to: `        this._sync_draw_mode_buttons();`,
  },
  {
    label: '恢复保活视图后不同步工具按钮高亮',
    expect: '移动按钮高亮跟随恢复的模式',
    from: `        this._sync_draw_mode_buttons();
`,
    to: '',
  },
  {
    label: '_submit_stroke 不在 await 前取走笔画（并发重复提交）',
    expect: '只压入一条绘制命令',
    from: `        const stroke = this.current_stroke;
        this.current_stroke = null;`,
    to: `        const stroke = this.current_stroke;`,
  },
  {
    label: '切标签前不提交进行中的笔画（写进新文档）',
    expect: '笔迹留在起笔文档 A',
    from: `        if (this.is_drawing) {
            this.is_drawing = false;
            this._strokeFingerId = null;
            this.draw_canvas_rect = null;
            await this._submit_stroke();
            this.batch_draw?.batch_draw_delete_all?.();
        }
        if (this.is_open) {`,
    to: `        if (this.is_open) {`,
  },
  {
    label: '切标签（保活视图）不作废运动状态',
    expect: '惯性 rAF 已取消',
    from: `        this._dr_abort_gesture();
        // 懒加载挂起集合是按当前 page_manager 的页索引登记的：切标签即作废
        // （与 close 同一理由，_dr_prev_visible 由下一次扫描重建）
        this._dr_annotation_pending.clear();
        this.page_manager = new DocumentReaderPageManager();`,
    to: `        // 懒加载挂起集合是按当前 page_manager 的页索引登记的：切标签即作废
        // （与 close 同一理由，_dr_prev_visible 由下一次扫描重建）
        this._dr_annotation_pending.clear();
        this.page_manager = new DocumentReaderPageManager();`,
  },
  {
    label: '旋转前不作废手势',
    expect: '惯性 rAF 已取消',
    from: `        this._dr_abort_gesture();
        this._page_rotation = next;`,
    to: `        this._page_rotation = next;`,
  },
  {
    label: '擦除越界提交不收起橡皮提示',
    expect: '越界提交后橡皮提示收起',
    from: `                if (this.draw_mode === 'eraser') this._hide_eraser_hint();
                await this._submit_stroke();`,
    to: `                await this._submit_stroke();`,
  },
];

let pass = 0, fail = 0;
for (const m of MUTATIONS) {
  const hits = ORIGINAL.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] 变异锚点出现 ' + hits + ' 次（必须恰好 1 次，否则测的是别的东西）');
    continue;
  }
  const mutated = ORIGINAL.replace(m.from, m.to);
  if (mutated === ORIGINAL) {
    fail++;
    console.log('FAIL  [' + m.label + '] 变异是空操作 —— 等于没改，却报「抓到了」');
    continue;
  }
  fs.writeFileSync(tmpSrc, mutated, 'utf8');

  let out = '';
  try {
    out = execFileSync(process.execPath, [HARNESS], {
      encoding: 'utf8',
      env: { ...process.env, READER_SRC: tmpSrc },
      timeout: 180000,
    });
  } catch (e) {
    out = (e.stdout || '') + (e.stderr || '');
  }

  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) {
    pass++;
    console.log('PASS  ' + m.label + '   → ' + m.expect);
  } else {
    fail++;
    console.log('FAIL  [' + m.label + '] 没抓到（预期标签：' + m.expect + '）\n' +
      out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 6).join('\n'));
  }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
