// 断言 pinch-momentum.mjs 的守卫都能被对应变异触发（临时目录，不改仓库源码）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/pinch-momentum.mjs';
const FILES = [
    'src/modules/gesture/types.js',
    'src/modules/gesture/tolerance.js',
    'src/modules/gesture/pinch-zoom-v2.js',
    'src/modules/pdf/document_reader.js',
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
const ORIG = {};
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(f, dst);
    ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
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
