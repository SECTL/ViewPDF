// 断言 home-update-entry.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/home-update-entry.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-update-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(HARNESS, path.join(tmpDir, HARNESS));
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri/src/lib.rs'));

const M = [
    {
        label: 'Rust 默认改为开启',
        expect: 'Rust 默认 false',
        file: 'src-tauri/src/lib.rs',
        from: '"autoCheckUpdate": false,',
        to: '"autoCheckUpdate": true,',
    },
    {
        label: '判据恒为 true',
        expect: '已是最新不显示',
        file: 'src/modules/update/home-update-entry.js',
        from: '    return !!(result && result.has_update);',
        to: '    return true;',
    },
    {
        label: '入口恒显示（忽略开关）',
        expect: '默认关闭时入口隐藏',
        file: 'src/modules/update/home-update-entry.js',
        from: '        if (b) b.style.display = (enabled && hasUpdate) ? \'\' : \'none\';',
        to: "        if (b) b.style.display = '';",
    },
    {
        label: '检查失败不隐藏入口',
        expect: '失败时入口保持隐藏',
        file: 'src/modules/update/home-update-entry.js',
        from: '            hasUpdate = false; // 检查失败静默，不弹横幅',
        to: '            hasUpdate = true;',
    },
    {
        label: '调用点改成解构 result',
        expect: '调用点没有解构 result（AGENTS.md 不变量）',
        file: 'src/modules/update/home-update-entry.js',
        from: '            const result = await run({ channel });',
        to: '            const { result } = await run({ channel });',
    },
    {
        label: '通道切换不再重新检查',
        expect: '通道切换后按新通道重新请求',
        file: 'src/modules/update/home-update-entry.js',
        from: '            if (enabled && (!prevEnabled || prevChannel !== channel)) check();',
        to: '            if (enabled && !prevEnabled) check();',
    },
    {
        label: 'main.js 不再通知设置变更',
        expect: 'settings-changed 通知入口',
        file: 'src/main.js',
        from: '        window.homeUpdateEntry?.on_settings_changed(settings);',
        to: '        /* no notify */',
    },
    {
        label: '跳转回调被去掉',
        expect: '入口点击走独立跳转函数',
        file: 'src/main.js',
        from: '    open_update_settings: () => main_open_update_settings(),',
        to: '    /* no callback */',
    },
    {
        label: '跳转不再等 settings 初始化',
        expect: '跳转函数等待 settings 初始化',
        file: 'src/main.js',
        from: '        await m.settings_open_update_page?.();',
        to: '        /* not awaited */',
    },
    {
        label: 'init.js 不再启动入口',
        expect: '启动 start 在 init.js',
        file: 'src/init.js',
        from: '            window.homeUpdateEntry?.start(settings);',
        to: '            /* no start */',
    },
    {
        label: '设置页不再导出跳转函数',
        expect: '设置页导出了跳转函数',
        file: 'src/modules/settings/settings.js',
        from: 'export async function settings_open_update_page() {',
        to: 'async function settings_open_update_page() {',
    },
    {
        label: '跳转不再复用现有流程',
        expect: '跳转复用现有 show + check 流程',
        file: 'src/modules/settings/settings.js',
        from: "        setupCheckUpdate();\n    };\n\n    async function _doCheckUpdate()",
        to: "        /* no check */\n    };\n\n    async function _doCheckUpdate()",
    },
    {
        label: '回显不再用 === true',
        expect: '回显用 === true',
        file: 'src/modules/settings/settings.js',
        from: 'autoCheckUpdateToggle.checked = settings.autoCheckUpdate === true;',
        to: 'autoCheckUpdateToggle.checked = !!settings.autoCheckUpdate;',
    },
    {
        label: '保存不写该 key',
        expect: '保存同一 key',
        file: 'src/modules/settings/settings.js',
        from: 'settings_save_all_local({ autoCheckUpdate: autoCheckUpdateToggle.checked });',
        to: 'settings_save_all_local({});',
    },
    {
        label: '入口移到设置按钮下方',
        expect: '入口在设置按钮上方',
        file: 'src/index.html',
        from: '<button class="sidebar-item" id="sideUpdate"',
        to: '<button class="sidebar-item" id="sideSettingsCopy"',
    },
    {
        label: '入口不再默认隐藏',
        expect: '入口默认隐藏',
        file: 'src/index.html',
        from: 'id="sideUpdate" style="display:none"',
        to: 'id="sideUpdate"',
    },
    {
        label: '设置面板删掉开关',
        expect: '设置面板有开关',
        file: 'src/modules/settings/settings-panel.js',
        from: 'id="autoCheckUpdateToggle"',
        to: 'id="unusedToggle"',
    },
    {
        label: '覆盖掉实验性文字开关',
        expect: '实验性文字开关仍在（未被覆盖）',
        file: 'src/modules/settings/settings-panel.js',
        from: 'id="experimentalTextLayerToggle"',
        to: 'id="removedToggle"',
    },
    {
        label: '某语言缺失 key',
        expect: 'fr-FR.json 含新 key',
        file: 'src/locales/fr-FR.json',
        from: '    "autoCheckUpdate": "Rechercher automatiquement les mises à jour",',
        to: '    "unusedKey": "x",',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const full = path.join(tmpDir, m.file);
    const orig = fs.readFileSync(full, 'utf8');
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log(`FAIL  [${m.label}] 锚点出现 ${hits} 次`); continue; }
    fs.writeFileSync(full, orig.replace(m.from, m.to), 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 });
    } catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log(`FAIL  [${m.label}] 没抓到（预期 ${m.expect}）`); }
    fs.writeFileSync(full, orig, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
