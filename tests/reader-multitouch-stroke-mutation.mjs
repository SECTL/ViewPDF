// 逐个改坏 reader-multitouch-stroke.mjs 所依赖的不变式，断言套件会变红。
//
// 判定标准是「报告里出现预期标签的 FAIL 行」，不是「退出码非 0」：
// 变异一旦让模块 import 崩掉，harness 会零 FAIL 行直接退出，那不叫守卫生效。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const SRC_PATH = 'src/modules/pdf/document_reader.js';
const HARNESS = 'tests/reader-multitouch-stroke.mjs';
const ORIGINAL = read_reader_source();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-stroke-mut-'));
const tmpSrc = path.join(tmpDir, 'document_reader.js');

// label 必须是在 harness 输出里能逐字看到的断言名，否则「抓到了」是自欺欺人
const MUTATIONS = [
  {
    label: '笔画不再记录归属指针',
    expect: '记录笔画归属',
    scope: 'down',
    from: 'this._strokeFingerId = ev.id;',
    to: 'this._strokeFingerId = null;',
  },
  {
    label: '起笔时刻不记录（100ms 规则失去基准）',
    expect: '记录起笔时刻',
    scope: 'down',
    from: 'this._strokeStartedAt = performance.now();',
    to: 'this._strokeStartedAt = 0;',
  },
  {
    label: '100ms 规则失效（超过 100ms 的新手指不被忽略）',
    expect: '150ms 时第二指被标记忽略',
    scope: 'down',
    from: 'performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS',
    to: 'false',
  },
  {
    label: '起笔就忽略新手指（100ms 内的双指也被吞掉）',
    expect: '50ms 时第二指不被忽略（留给 pinch）',
    scope: 'down',
    from: `if (this.is_drawing &&
                    performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS) {
                    this._ignoredFingerIds.add(ev.id);
                }`,
    to: 'this._ignoredFingerIds.add(ev.id);',
  },
  {
    label: '多指守卫不再 return（第二指重开笔画）',
    expect: '第二指抬起不结束笔画',
    scope: 'down',
    from: 'if (others.length > 0) return;',
    to: '',
  },
  {
    label: '笔画 move 不校验归属（第二指连出细线）',
    expect: '第二指 move 不产生点（旧代码会连出细线）',
    scope: 'move',
    from: 'if (this._strokeFingerId !== null && ev.id !== this._strokeFingerId) return;',
    to: '',
  },
  {
    label: '拖拽 move 不校验归属（第二指拽走画布）',
    expect: '第二指 move 不移动画布',
    scope: 'move',
    from: 'if (this._dragFingerId !== null && ev.id !== this._dragFingerId) return;',
    to: '',
  },
  {
    label: '第二指抬起被当成收笔',
    expect: '第二指抬起不结束笔画',
    scope: 'up',
    from: 'if (this._strokeFingerId !== null && ev.id !== this._strokeFingerId) return;',
    to: '',
  },
  {
    label: '被忽略的手指离场后仍留在集合里（id 复用时永久忽略）',
    expect: '被忽略的手指抬起：从集合移除',
    scope: 'up',
    from: 'this._ignoredFingerIds.delete(ev.id);',
    to: '',
  },
  {
    label: '拖拽结束时不清归属',
    expect: '拖拽归属清空',
    scope: 'up',
    from: `this.dr_is_dragging = false;
                this._dragFingerId = null;
                if (this.draw_mode === 'move'`,
    to: `this.dr_is_dragging = false;
                if (this.draw_mode === 'move'`,
  },
  {
    label: '收笔后不清笔画归属',
    expect: '归属清空',
    scope: 'up',
    from: `this._strokeFingerId = null;
            this.draw_canvas_rect = null;`,
    to: 'this.draw_canvas_rect = null;',
  },
  {
    label: 'pinch 没接上 blockStart（100ms 规则不生效）',
    expect: 'pinch 接上 blockStart（100ms 规则）',
    from: `pinch.blockStart = () => this.is_drawing &&
            performance.now() - this._strokeStartedAt > PINCH_IGNORE_NEW_FINGER_AFTER_MS;`,
    to: 'pinch.blockStart = () => false;',
  },
  {
    label: 'pinch 没接上 pointerFilter（被忽略的手指仍参与配对）',
    expect: 'pinch 接上 pointerFilter（排除被忽略的指针）',
    from: 'pinch.setPointerFilter((id) => !this._ignoredFingerIds.has(id));',
    to: 'pinch.setPointerFilter(null);',
  },
  {
    label: '最后一指抬起不启动双指惯性（两指先后抬起时惯性永远不触发）',
    expect: '最后一指抬起：启动双指惯性',
    scope: 'up',
    from: `if (!this.is_drawing) {
                // 双指惯性：两指通常先后抬起，pinch 在第一指抬起时就已结束
                // （activeCount=1），真正松手是最后一指。这里补上启动点，
                // 否则只有两指同一帧抬起才可能有惯性。
                if (input.activeCount === 0) this._dr_start_momentum();
                return;
            }`,
    to: `if (!this.is_drawing) {
                return;
            }`,
  },
];

function scopeRange(src, scope) {
  if (!scope) return [0, src.length];
  const anchor = `input.on('input${scope[0].toUpperCase()}${scope.slice(1)}',`;
  const a = src.indexOf(anchor);
  return a < 0 ? null : [a, src.indexOf('\n        });', a)];
}

let pass = 0, fail = 0;
fs.writeFileSync(tmpSrc, ORIGINAL, 'utf8');

for (const m of MUTATIONS) {
  const range = scopeRange(ORIGINAL, m.scope);
  if (!range || range[1] < 0) {
    fail++;
    console.log('FAIL  [' + m.label + '] 找不到作用域 ' + m.scope);
    continue;
  }
  const region = ORIGINAL.slice(range[0], range[1]);
  const hits = region.split(m.from).length - 1;
  if (hits !== 1) {
    fail++;
    console.log('FAIL  [' + m.label + '] 变异锚点在 ' + m.scope + ' 里出现 ' + hits + ' 次（必须恰好 1 次，否则测的是别的东西）');
    continue;
  }
  const mutated = ORIGINAL.slice(0, range[0]) + region.replace(m.from, m.to) + ORIGINAL.slice(range[1]);
  if (mutated === ORIGINAL) {
    fail++;
    console.log('FAIL  [' + m.label + '] 变异是空操作 —— 等于没改，却报「抓到了」');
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
    crashed = /SyntaxError|ReferenceError: .* is not defined|Cannot read/.test(out) && !/^FAIL/m.test(out);
  }

  const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) {
    pass++;
    console.log('PASS  ' + m.label + '   → ' + m.expect);
  } else if (crashed) {
    fail++;
    console.log('FAIL  [' + m.label + '] harness 崩了（模块加载失败），没走到断言 —— 这不算守卫生效:\n' +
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
