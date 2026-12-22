// 断言 gesture-pinch.mjs 的每条守卫都能被对应变异触发。
// 临时目录复制 harness + gesture 源码，逐项变异后运行 harness（不改变仓库源码）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/gesture-pinch.mjs';
const GESTURE = 'src/modules/gesture';
const FILES = ['types.js', 'tolerance.js', 'pinch-zoom-v2.js'];
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-pinch-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, GESTURE), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
const ORIG = {};
for (const f of FILES) {
  fs.copyFileSync(path.join(GESTURE, f), path.join(tmpDir, GESTURE, f));
  ORIG[f] = fs.readFileSync(path.join(GESTURE, f), 'utf8').replace(/\r\n/g, '\n');
}

const M = [
  {
    label: '单帧增量比上限钳制被去掉',
    expect: '高于上限被钳到 PINCH_FRAME_RATIO_MAX',
    file: 'pinch-zoom-v2.js',
    from: `if (incrementalRatio > PINCH_FRAME_RATIO_MAX) incrementalRatio = PINCH_FRAME_RATIO_MAX;`,
    to: `if (false) incrementalRatio = PINCH_FRAME_RATIO_MAX;`,
  },
  {
    label: '单帧增量比下限钳制被去掉',
    expect: '低于下限被钳到 PINCH_FRAME_RATIO_MIN',
    file: 'pinch-zoom-v2.js',
    from: `else if (incrementalRatio < PINCH_FRAME_RATIO_MIN) incrementalRatio = PINCH_FRAME_RATIO_MIN;`,
    to: `else if (false) incrementalRatio = PINCH_FRAME_RATIO_MIN;`,
  },
  {
    label: '两指最小距离冻结被去掉（并拢时比值爆炸）',
    expect: '两指距离<MIN 时不发射',
    file: 'pinch-zoom-v2.js',
    from: `if (currentDist < PINCH_MIN_DISTANCE) return;`,
    to: `/* 最小距离冻结被移除 */ ;`,
  },
  {
    label: '微动死区跳过被去掉（触控噪声逐帧发射）',
    expect: '超容差但比值≈1 帧不发射',
    file: 'pinch-zoom-v2.js',
    from: `if (Math.abs(incrementalRatio - 1) < this._emitDeadBandRatio &&\n            emitMidDx * emitMidDx + emitMidDy * emitMidDy < this._emitDeadBandMidSq) {\n            return;\n        }`,
    to: `/* 微动死区被移除 */ ;`,
  },
  {
    label: '待激活的 BOTH 语义被改成 OR（一指动即误触缩放）',
    expect: '仅一指移动不激活',
    file: 'pinch-zoom-v2.js',
    from: `if (f0Moved && f1Moved) {`,
    to: `if (f0Moved || f1Moved) {`,
  },
  {
    label: '起手拦截被去掉（100ms 后的误触仍启动 pinch）',
    expect: 'blockStart 为真：第二指不启动 pinch',
    file: 'pinch-zoom-v2.js',
    from: `        if (this.blockStart && this.blockStart()) return;`,
    to: `        /* 起手拦截被移除 */ ;`,
  },
  {
    label: 'pending 阶段不检查起手拦截（等待中照样升级成 pinch）',
    expect: 'pending 期间被 blockStart 拦下：不激活',
    file: 'pinch-zoom-v2.js',
    from: `            if (this.blockStart && this.blockStart()) {
                this._isPending = false;
                this._pendingPinchIds = [];
                return;
            }`,
    to: `            /* pending 拦截被移除 */ ;`,
  },
  {
    label: '指针过滤被去掉（被忽略的手指仍参与配对）',
    expect: '过滤后只剩一个有效指针：不启动',
    file: 'pinch-zoom-v2.js',
    from: `            if (this._pointerFilter(events[i].id)) out[n++] = events[i];`,
    to: `            out[n++] = events[i];`,
  },
  {
    label: '缩放启动距离被忽略（未到阈值就缩放）',
    expect: '未达启动距离：不缩放',
    file: 'pinch-zoom-v2.js',
    from: `        if (this._scaleArmDistance > 0 && !this._scaleArmed) {`,
    to: `        if (false) {`,
  },
  {
    label: '启动距离的 setter 不生效（永远 0）',
    expect: '未达启动距离：不缩放',
    file: 'pinch-zoom-v2.js',
    from: `        this._scaleArmDistance = Math.max(0, v || 0);`,
    to: `        this._scaleArmDistance = 0;`,
  },
  {
    label: '未启动期间参考距离不跟随（过阈值猛跳一下）',
    expect: '未达启动距离：参考距离持续跟随',
    file: 'pinch-zoom-v2.js',
    from: `            if (Math.abs(currentDist - this._initialDistance) < this._scaleArmDistance) {
                this._prevDistance = Math.max(currentDist, PINCH_MIN_DISTANCE);
                incrementalRatio = 1;`,
    to: `            if (Math.abs(currentDist - this._initialDistance) < this._scaleArmDistance) {
                incrementalRatio = 1;`,
  },
  {
    label: '新一轮 pinch 不复位启动标志（第二次不再等待）',
    expect: '新一轮 pinch 重新等待启动',
    file: 'pinch-zoom-v2.js',
    from: `        this._beyondTolerance = false;
        this._scaleArmed = false;`,
    to: `        this._beyondTolerance = false;
        this._scaleArmed = true;`,
  },
  {
    label: 'rAF 调度不再单飞（每帧排一个回调）',
    expect: '风暴中只排了一个 rAF',
    file: 'pinch-zoom-v2.js',
    from: `        if (this._emitRafId !== null) return;`,
    to: `        /* no single-flight */ ;`,
  },
  {
    label: 'destroy 不释放过滤缓存',
    expect: 'destroy 释放过滤缓存',
    file: 'pinch-zoom-v2.js',
    from: `        this._eligibleCache.length = 0;`,
    to: `        /* cache kept */ ;`,
  },
  {
    label: 'destroy 不复位缓存版本',
    expect: 'destroy 复位缓存版本',
    file: 'pinch-zoom-v2.js',
    from: `        this._eligibleVersion = -1;
        this._pointerFilter = null;`,
    to: `        this._pointerFilter = null;`,
  },
  {
    label: 'destroy 不清空 pinchIds',
    expect: 'destroy 清空 pinchIds',
    file: 'pinch-zoom-v2.js',
    from: `        this._pendingPinchIds = [];
        this._pinchIds = [];
        // 过滤缓存持有`,
    to: `        this._pendingPinchIds = [];
        // 过滤缓存持有`,
  },
  {
    label: 'cancelPinch 不清 pending（重开后首捏被忽略）',
    expect: 'cancelPinch 清 pending 标志',
    file: 'pinch-zoom-v2.js',
    from: `        this._isPending = false;
        this._pendingPinchIds = [];
        if (this._isPinching) {
            this._finishPinch(VirtualDeviceType.LostCapture);
        }`,
    to: `        if (this._isPinching) {
            this._finishPinch(VirtualDeviceType.LostCapture);
        }`,
  },
];

let pass = 0, fail = 0, skip = 0;
try {
  for (const m of M) {
    const orig = ORIG[m.file];
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { skip++; console.log('SKIP  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) { skip++; console.log('SKIP  [' + m.label + '] 空操作'); continue; }
    const dst = path.join(tmpDir, GESTURE, m.file);
    try {
      fs.writeFileSync(dst, mutated, 'utf8');
      let out = '', code = 0;
      try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
      catch (e) { code = e.status ?? 1; out = (e.stdout || '') + (e.stderr || ''); }
      const lines = out.split('\n');
      const failLines = lines.filter((l) => l.startsWith('FAIL'));
      const hit = failLines.find((l) => l.includes(m.expect));
      const caught = !!hit || (code !== 0 && failLines.length === 0);
      if (caught) {
        pass++;
        console.log('PASS  ' + m.label + (hit ? '\n      -> ' + hit.trim().slice(0, 160) : '  [崩溃]'));
      }
      else {
        fail++;
        console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
        console.log('      ' + (failLines[0] || out.split('\n').slice(0, 3).join(' | ')).slice(0, 300));
      }
    } finally {
      fs.writeFileSync(dst, orig, 'utf8');
    }
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
console.log('\n==== ' + pass + ' caught, ' + fail + ' missed, ' + skip + ' skip ====');
if (fail || skip) process.exitCode = 1;
