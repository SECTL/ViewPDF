// 断言 pinch-momentum.mjs 的守卫都能被对应变异触发（临时目录，不改仓库源码）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/pinch-momentum.mjs';
const FILES = [
    'src/modules/gesture/types.js',
    'src/modules/gesture/tolerance.js',
    'src/modules/gesture/pinch-zoom-v2.js',
    'src/modules/pdf/document_reader.js',
    'src/modules/blackboard/blackboard.js',
    'src/modules/settings/settings.js',
    'src/modules/settings/settings-panel.js',
    'src/main.js',
    'src-tauri/src/lib.rs',
    ...['zh-CN', 'zh-TW', 'en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'de-DE', 'es-ES', 'ru-RU']
        .map(l => 'src/locales/' + l + '.json'),
];
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pinch-mom-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
const ORIG = {};
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(f, dst);
    ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
}
// 阅读器源码已拆分：document_reader.js 这一项换成全部 reader 模块的拼接源码，
// 临时目录里也只放这份拼接文件（harness 从 cwd 读到的就是它）。
{
    const f = 'src/modules/pdf/document_reader.js';
    ORIG[f] = read_reader_source();
    fs.writeFileSync(path.join(tmpDir, f), ORIG[f], 'utf8');
}

const M = [
    {
        label: 'setDeadBand 不生效（批注模式死区没放大）',
        expect: '批注死区：0.3px 距离变化被吞掉',
        file: 'src/modules/gesture/pinch-zoom-v2.js',
        from: 'this._emitDeadBandRatio = Math.max(0, ratio);',
        to: 'this._emitDeadBandRatio = 0;',
    },
    {
        label: '移动模式不恢复默认死区（切回 move 仍迟钝）',
        expect: '移动模式：死区 reset（不受影响）',
        file: 'src/modules/pdf/document_reader.js',
        from: '            pinch.resetDeadBand();',
        to: '            /* 不恢复 */;',
    },
    {
        label: '阅读器批注模式不设缩放启动距离（一挪就缩放）',
        expect: '批注模式：缩放启动距离 40px',
        file: 'src/modules/pdf/document_reader.js',
        from: 'pinch.scaleArmDistance = annotate ? PINCH_ANNOTATE_SCALE_ARM_PX : 0;',
        to: 'pinch.scaleArmDistance = 0;',
    },
    {
        label: '小黑板批注模式不设缩放启动距离',
        expect: '小黑板批注模式同样设置启动距离',
        file: 'src/modules/blackboard/blackboard.js',
        from: "this._pinch_source.scaleArmDistance = mode !== 'move' ? PINCH_ANNOTATE_SCALE_ARM_PX : 0;",
        to: 'this._pinch_source.scaleArmDistance = 0;',
    },
    {
        label: 'onPinchDelta 不用两指取样（退回画布位置估速度）',
        expect: 'onPinchDelta 分别取样两指',
        file: 'src/modules/pdf/document_reader.js',
        from: 'this._dr_update_pinch_velocity(ev.finger0, ev.finger1);',
        to: 'this._dr_update_gesture_velocity();',
    },
    {
        label: 'pinch 起手不初始化两指采样基准',
        expect: 'onPinchStarted 初始化两指采样基准',
        file: 'src/modules/pdf/document_reader.js',
        from: 'this._dr_pinch_last0 = { x: ev?.finger0?.x ?? 0, y: ev?.finger0?.y ?? 0 };',
        to: 'this._dr_pinch_last0 = { x: 0, y: 0 };',
    },
    {
        label: '两指速度不取平均（只用手 0）',
        expect: '两指反向张开：平均速度为 0（不甩）',
        file: 'src/modules/pdf/document_reader.js',
        from: 'this._dr_gesture_vx = (this._dr_pinch_v0x + this._dr_pinch_v1x) / 2;',
        to: 'this._dr_gesture_vx = this._dr_pinch_v0x;',
    },
    {
        label: '双指惯性守卫被删（关着设置也触发惯性）',
        expect: '双指 + 批注 + 新设置关闭：无惯性',
        file: 'src/modules/pdf/document_reader.js',
        from: '            if (!pinch_ok) return;',
        to: '            if (false) return;',
    },
    {
        label: 'Rust 默认改成 true（升级即所有人开启双指惯性）',
        expect: 'Rust 默认 pinchMomentumEnabled: false',
        file: 'src-tauri/src/lib.rs',
        from: '"pinchMomentumEnabled": false,',
        to: '"pinchMomentumEnabled": true,',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = ORIG[m.file];
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    fs.writeFileSync(path.join(tmpDir, m.file), mutated, 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(path.join(tmpDir, m.file), orig, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
