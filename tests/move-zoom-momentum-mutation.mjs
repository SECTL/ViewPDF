// 断言 move-zoom-momentum.mjs 的守卫都能被对应变异触发。
//
// 只改 os.tmpdir() 里的源码副本：变异测试若直接写仓库源码，进程在中途被杀
// 就会把变异永久留在盘上（见 AGENTS.md「变异测试的副作用」）。
// harness 通过 READER_SRC 读这份拼接源码，因此不需要知道阅读器已拆分成多个文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/move-zoom-momentum.mjs';
const ORIG = read_reader_source().replace(/\r\n/g, '\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'move-zoom-mom-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const MUTATED = path.join(tmpDir, 'reader-mutated.mjs');

const M = [
    {
        label: '捏合结束后不清双指标记（移动模式永远不甩）',
        expect: '移动模式快速捏合 → 启动惯性',
        from: '            if (this.draw_mode === \'move\') this._dr_multi_touch_active = false;',
        to: '            /* 忘了结束双指标记 */',
    },
    {
        label: '移动模式纯缩放也启动惯性（没有速度门槛）',
        expect: '移动模式纯缩放 → 不启动惯性',
        from: '                    if (Math.abs(this._dr_gesture_vx) > 2 || Math.abs(this._dr_gesture_vy) > 2) {',
        to: '                    if (true) {',
    },
    {
        label: '批注模式丢掉 pinchMomentumEnabled 守卫',
        expect: '批注模式默认不启动双指惯性',
        from: '                window.DRAW_CONFIG?.pinchMomentumEnabled === true;',
        to: '                true;',
    },
    {
        label: '启动时不钳制速度',
        expect: '启动时速度被钳到上限',
        from: '            const speed = Math.hypot(this._dr_gesture_vx, this._dr_gesture_vy);',
        to: '            const speed = 0;',
    },
    {
        label: '钳制漏掉 vy（方向被改变 / 速度仍超限）',
        expect: '启动时速度被钳到上限',
        from: '                this._dr_gesture_vy *= k;',
        to: '                /* vy 忘了缩放 */',
    },
    {
        label: '惯性帧内不再钳制速度',
        expect: '惯性帧内速度不超过上限',
        from: '        const speed = Math.hypot(vx, vy);\n        if (speed > max_speed) {',
        to: '        const speed = Math.hypot(vx, vy);\n        if (false) {',
    },
    {
        label: '速度上限脱离源码（原型上写死 0）',
        expect: '上限随方法安装到原型',
        from: '    _dr_momentum_max_speed: DR_MOMENTUM_MAX_SPEED,',
        to: '    _dr_momentum_max_speed: 0,',
    },
    {
        label: '速度上限被改成极端小值',
        expect: '上限在合理区间',
        from: 'const DR_MOMENTUM_MAX_SPEED = 60;',
        to: 'const DR_MOMENTUM_MAX_SPEED = 1;',
    },
    {
        label: '不累计滚轮平移分量',
        expect: '滚轮缩放 burst 积累平移速度',
        from: '                    this._dr_wheel_pan_dx = (this._dr_wheel_pan_dx || 0) +\n                        (mouse_x - (this._dr_wheel_mouse_x ?? mouse_x));',
        to: '                    this._dr_wheel_pan_dx = 0;',
    },
    {
        label: '滚轮速度不交给惯性通道',
        expect: '速度已交给惯性通道',
        from: '            this._dr_gesture_vx = this._dr_wheel_vx;',
        to: '            this._dr_gesture_vx = 0;',
    },
    {
        label: '滚轮停手等待被改得极长（永远不启动）',
        expect: '停手约 110ms 后启动惯性',
        from: '            }, 110);',
        to: '            }, 100000);',
    },
    {
        label: '每帧重排定时器却不清旧的（孤儿定时器）',
        expect: '新手势取消后不再启动滚轮惯性',
        from: '            if (this._dr_wheel_momentum_timer != null) {\n                clearTimeout(this._dr_wheel_momentum_timer);\n            }\n            this._dr_wheel_momentum_timer = setTimeout(() => {',
        to: '            this._dr_wheel_momentum_timer = setTimeout(() => {',
    },
    {
        label: '_dr_cancel_momentum 不清滚轮待定定时器',
        expect: '新手势取消后不再启动滚轮惯性',
        from: '        if (this._dr_wheel_momentum_timer != null) {\n            clearTimeout(this._dr_wheel_momentum_timer);\n            this._dr_wheel_momentum_timer = null;\n        }\n        // 只重置「本轮滚轮 burst」的状态',
        to: '        // 只重置「本轮滚轮 burst」的状态',
    },
    {
        label: '普通滚轮不接管（旧的缩放惯性继续甩）',
        expect: '普通滚轮接管后不再启动缩放惯性',
        from: '            this._dr_cancel_wheel_momentum();',
        to: '            /* 忘了取消待定惯性 */',
    },
    {
        label: '滚轮惯性不区分模式（批注模式也甩）',
        expect: '批注模式滚轮缩放不启动惯性（本需求只覆盖移动模式）',
        from: "                if (this.draw_mode !== 'move') return;",
        to: '                if (false) return;',
    },
    {
        label: '_dr_cancel_zoom_debounce 不复位 _dr_is_zooming',
        expect: '_dr_is_zooming 被 _dr_cancel_zoom_debounce 收尾',
        from: '        if (this._dr_is_zooming) {\n            this._dr_is_zooming = false;',
        to: '        if (this._dr_is_zooming) {',
    },
    {
        label: '惯性没启动时不补收尾扫描',
        expect: '仍然补扫可见性',
        // P0-1 后 onPinchCompleted 的落盘扫描经 _dr_schedule_settle_scan（延后一帧），
        // harness 排空 rafQueue 后断言扫描确已发生——删掉预约即被抓。
        from: '                    this._dr_schedule_settle_scan();\n                    this._dr_schedule_disable_smooth_transform();\n                }\n            }\n        };',
        to: '                    this._dr_schedule_disable_smooth_transform();\n                }\n            }\n        };',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    fs.writeFileSync(MUTATED, mutated, 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: tmpDir,
            encoding: 'utf8',
            timeout: 120000,
            env: { ...process.env, READER_SRC: MUTATED },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
