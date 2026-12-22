// 逐个改坏小黑板笔迹移位的修复，断言 blackboard-stroke-shift.mjs 变红。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/blackboard-stroke-shift.mjs';
const FILES = [
  'src/modules/blackboard/blackboard.js',
  'src/modules/blackboard/drawing-engine.js',
  'src/modules/canvas/overlay-manager.js',
];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bss-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
for (const f of FILES) {
  const dst = path.join(tmpDir, f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(f, dst);
}

const M = [
  {
    label: 'snap 不再取消排队的 transform rAF',
    expect: 'snap 调用了 cancelAnimationFrame',
    from: '        if (this._bb_transform_raf_id !== null) {\n            cancelAnimationFrame(this._bb_transform_raf_id);\n            this._bb_transform_raf_id = null;\n        }\n        this._pending_bb_transform = null;\n        w.classList.remove(\'smooth-transform\');',
    to: '        w.classList.remove(\'smooth-transform\');',
  },
  {
    label: 'snap 清空 pending 的语句被删',
    expect: 'snap 清空 _pending_bb_transform',
    from: '        this._pending_bb_transform = null;\n        w.classList.remove(\'smooth-transform\');',
    to: '        w.classList.remove(\'smooth-transform\');',
  },
  {
    label: 'snap 不再把 DOM 落到 bb_state 终态',
    expect: 'snap 把 DOM 变换落到 bb_state 终态',
    from: "        w.style.transform = 'translate3d(' + s.canvas_x + 'px, ' + s.canvas_y + 'px, 0) scale(' + s.scale + ')';\n        s.last_transform = { x: s.canvas_x, y: s.canvas_y, scale: s.scale };",
    to: '        /* mutated: no fast-forward */',
  },
  {
    label: '惯性逐帧又做瓦片/脏块重活（滑行卡顿）',
    expect: '轻量帧不做瓦片 DPR 调度',
    from: '        if (s.is_zooming || skipHeavy) return;',
    to: '        if (s.is_zooming) return;',
  },
  {
    label: '惯性 tick 又用重量同步',
    expect: '惯性 tick 用的是轻量帧',
    from: '        this._sync_bb_transform(true);',
    to: '        this._sync_bb_transform();',
  },
  {
    label: '死变量 _bb_last_transform 回归',
    expect: '_bb_last_transform 已彻底移除',
    from: '        this._bb_transform_raf_id = null;\n        // 拖拽脏检查统一用',
    to: '        this._bb_transform_raf_id = null;\n        this._bb_last_transform = { x: 0, y: 0, scale: 1 };\n        // 拖拽脏检查统一用',
  },
  {
    label: '拖拽脏检查改回死变量',
    expect: '拖拽脏检查改用 s.last_transform',
    from: '                if (s.last_transform.x !== s.canvas_x ||',
    to: '                if (this._bb_last_transform.x !== s.canvas_x ||',
  },
  {
    label: 'overlay 的自身 rect 缓存不再失效',
    expect: 'invalidate_transform 清掉 _selfRect',
    file: 'src/modules/canvas/overlay-manager.js',
    from: '        this._selfRect = null;\n    }',
    to: '    }',
  },
  {
    label: '橡皮提示缓存改回屏幕单位（缩放态提示圈变 scale 倍）',
    expect: '缓存写的是内容单位',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: '        this.cached_draw_line_width = size / this._fetch_safe_scale();',
    to: '        this.cached_draw_line_width = size;',
  },
  {
    label: '页数收缩又调不存在的 remove_page',
    expect: '源码不再调用 remove_page',
    from: 'this.page_manager.delete_page(this.page_manager.get_page_count() - 1)',
    to: 'this.page_manager.remove_page(this.page_manager.get_page_count() - 1)',
  },
  {
    label: '文档快照不再带 undo 栈',
    expect: '快照包含 undos',
    from: '            undos: this.page_manager.pages_list.map(p => p.undo_list || []),\n',
    to: '',
  },
  {
    label: '快照门控改回 is_open（关闭路径同步失效）',
    expect: '快照门控用 __HISTORY_ISOLATED',
    from: 'if (window.__HISTORY_ISOLATED) {',
    to: 'if (this.is_open) {',
  },
  {
    label: '快照前不再同步当前页历史',
    expect: '快照前同步了当前页 undo',
    from: '        if (window.__HISTORY_ISOLATED) {\n            const cur = this.page_manager.get_current_page();\n            if (cur) {\n                cur.undo_list = [...history_state.undo_list];\n                cur.redo_list = [...history_state.redo_list];\n            }\n        }\n',
    to: '',
  },
  {
    label: '恢复时不再写回 undo 栈',
    expect: 'undo 恢复自快照',
    from: '                pd.undo_list = snap.undos?.[i] ? [...snap.undos[i]] : [];\n',
    to: '',
  },
  {
    label: '清空板时不再清 undo 栈',
    expect: '清空 undo',
    from: '            p.undo_list = [];\n',
    to: '',
  },
  {
    label: 'onPinchStarted 改回非 async',
    expect: 'onPinchStarted 是 async',
    from: '        pinch.onPinchStarted = async (ev) => {',
    to: '        pinch.onPinchStarted = (ev) => {',
  },
  {
    label: '捏合起手提交不再 await',
    expect: 'await 提交语句存在',
    from: '                        await this.drawing_engine._submit_stroke();',
    to: '                        this.drawing_engine._submit_stroke();',
  },
  {
    label: '清空 batch_draw 又回到 await 之前',
    expect: '清空 batch_draw 在 await 之后',
    from: '                        await this.drawing_engine._submit_stroke();\n                    } catch (err) {\n                        console.error(\'[blackboard] 捏合起手提交笔画失败:\', err);\n                    }\n                }\n                if (this.drawing_engine.batch_draw) {\n                    this.drawing_engine.batch_draw.batch_draw_delete_all();\n                }',
    to: '                    if (this.drawing_engine.batch_draw) {\n                        this.drawing_engine.batch_draw.batch_draw_delete_all();\n                    }\n                    await this.drawing_engine._submit_stroke();',
  },
  {
    label: '归属判断被改成永远放行（第二指可续画）',
    expect: '笔画中：非归属指针被拒',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: 'return e.pointerId === this._stroke_pointer_id;',
    to: 'return true;',
  },
  {
    label: 'move 入口不再校验归属',
    expect: 'move 入口校验归属',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: '    handle_pointer_move(e) {\n        e.preventDefault();\n        if (!this._painting_allowed) return;\n        if (!this._owns_pointer(e)) return;',
    to: '    handle_pointer_move(e) {\n        e.preventDefault();\n        if (!this._painting_allowed) return;',
  },
  {
    label: 'up 入口不再校验归属（第二指抬起收笔）',
    expect: 'up 入口校验归属',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: '    async handle_pointer_up(e) {\n        if (!this._owns_pointer(e)) return;',
    to: '    async handle_pointer_up(e) {',
  },
  {
    label: '起笔不记录归属指针',
    expect: '起笔记录归属指针',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: 'this._stroke_pointer_id = pid;',
    to: 'this._stroke_pointer_id = null;',
  },
  {
    label: 'pinch 没接上 blockStart（100ms 规则不生效）',
    expect: 'pinch 接上 blockStart（100ms 规则）',
    from: 'pinch.blockStart = () => !!this.drawing_engine?.is_drawing &&\n            performance.now() - this.drawing_engine._stroke_started_at > PINCH_IGNORE_NEW_FINGER_AFTER_MS;',
    to: 'pinch.blockStart = null;',
  },
  {
    label: 'pinch 没接上 pointerFilter',
    expect: 'pinch 接上 pointerFilter（排除被忽略的指针）',
    from: 'pinch.setPointerFilter((id) => !this._ignoredFingerIds.has(id));',
    to: 'pinch.setPointerFilter(null);',
  },
  {
    label: 'destroy 不再摘除键盘监听（闭包永生）',
    expect: 'destroy 摘除键盘监听',
    from: "        if (this._on_keydown) {\n            document.removeEventListener('keydown', this._on_keydown);\n            this._on_keydown = null;\n        }\n",
    to: '',
  },
  {
    label: '统一清理漏掉动画定时器',
    expect: '取消后 _animate_timer_id 归零',
    from: "        if (this._animate_timer_id !== null) {\n            clearTimeout(this._animate_timer_id);\n            this._animate_timer_id = null;\n        }\n        this._cancel_pending_wheel_zoom();",
    to: "        this._cancel_pending_wheel_zoom();",
  },
  {
    label: 'destroy 不调用统一定时器清理',
    expect: 'destroy 调用统一的定时器清理',
    from: "        this._teardown_panel_resize_observer();\n        // 取消所有待执行的 rAF / 定时器（动量、缩放补绘、滚轮、平滑过渡…），\n        // 否则 destroy 后它们仍会触发并写到已置 null 的画布/包装器上\n        this._cancel_pending_timers();",
    to: "        this._teardown_panel_resize_observer();",
  },
  {
    label: 'destroy 不清空按文档快照',
    expect: 'destroy 清空按文档快照',
    from: '        this._per_doc_bb.clear();\n',
    to: '',
  },
  {
    label: '关板直接改 _isPinching（留下排队的 rAF）',
    expect: '关板走 cancelPinch',
    from: '            if (this._pinch_source) {\n                this._pinch_source.cancelPinch();\n            }',
    to: '            if (this._pinch_source) {\n                this._pinch_source._isPinching = false;\n            }',
  },
  {
    label: '关板不清误触手指集合',
    expect: '关板清空误触手指集合',
    from: '            this._ignoredFingerIds.clear();\n            this._multi_touch_active = false;',
    to: '            this._multi_touch_active = false;',
  },
  {
    label: 'destroy 后 open 不再拦截',
    expect: 'destroy 后 open 直接返回',
    from: '        if (!this._el?.panel || !this.bb_wrapper) return;\n',
    to: '',
  },
  {
    label: '_submit_stroke 不先认领笔画',
    expect: '正常提交：批绘收尾一次',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: '        const stroke = this.current_stroke;\n        this.current_stroke = null;\n        try {',
    to: '        const stroke = this.current_stroke;\n        try {',
  },
  {
    label: '_submit_stroke 收尾不检查新手认领',
    expect: '并发起手：不替新笔画收尾批绘',
    file: 'src/modules/blackboard/drawing-engine.js',
    from: '            if (this.batch_draw && this.current_stroke === null) {',
    to: '            if (this.batch_draw) {',
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const f = m.file || FILES[0];
  const orig = ORIG[f];
  const hits = orig.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] 锚点在 ' + f + ' 出现 ' + hits + ' 次（必须恰好 1 次）');
    continue;
  }
  const mutated = orig.replace(m.from, m.to);
  if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作变异'); continue; }
  const dst = path.join(tmpDir, f);
  fs.writeFileSync(dst, mutated, 'utf8');

  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }

  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else {
    fail++;
    console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
    console.log(out.split('\n').filter((l) => l.startsWith('FAIL')).slice(0, 3).map((l) => '        ' + l).join('\n'));
  }
  fs.writeFileSync(dst, orig, 'utf8');   // 还原
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
