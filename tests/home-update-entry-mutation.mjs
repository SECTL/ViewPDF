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
        from: '        b.style.display = (enabled && hasUpdate) ? \'\' : \'none\';',
        to: "        b.style.display = '';",
    },
    {
        label: '就绪文案与 span 不一致（悬停看到的和界面上的不是一件事）',
        expect: 'title 与 span 一致',
        file: 'src/modules/update/home-update-entry.js',
        from: '        b.title = label;',
        to: '        b.title = label + \'(x)\';',
    },
    {
        label: '无更新时不清 ready（按钮隐藏却停�?�可安装�?文案）',
        expect: '无更新时 ready 被清掉',
        file: 'src/modules/update/home-update-entry.js',
        from: '            hasUpdate = should_show_entry(result);\n            if (!hasUpdate) ready = false;',
        to: '            hasUpdate = should_show_entry(result);',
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
        from: '            if (enabled && !alreadyChecked && (!prevEnabled || prevChannel !== channel)) check();',
        to: '            if (enabled && !alreadyChecked && !prevEnabled) check();',
    },
    {
        label: 'main.js 不再通知设置变更',
        expect: 'settings-changed 通知入口',
        file: 'src/main.js',
        from: '        window.homeUpdateEntry?.on_settings_changed(settings);',
        to: '        /* no notify */',
    },
    {
        // 两个控制器都要改：只改 homeUpdateEntry 那一处，autoUpdate 里同样的回调
        // 会让「入口点击走独立跳转函数」这条守卫照样命中——变异就成了空操作。
        label: '跳转回调被去掉',
        expect: '入口点击走独立跳转函数',
        file: 'src/main.js',
        from: [
            'const homeUpdateEntry = create_home_update_controller({',
            '    open_update_settings: () => main_open_update_settings(),',
            '});',
            'homeUpdateEntry.bind();',
            'window.homeUpdateEntry = homeUpdateEntry;',
            '',
            '// 自动更新控制器：周期检查 + 后台静默下载。按钮的显隐仍归 homeUpdateEntry',
            '// （一次检查的结论通过 apply_result 交给它），这里只负责「查 / 下 / 装」。',
            '// 定时器只活在主窗口：OOBE 与设置面板都是短生命周期窗口，定时器等不到下一次触发。',
            'const autoUpdate = create_auto_update_controller({',
            '    home: homeUpdateEntry,',
            '    open_update_settings: () => main_open_update_settings(),',
            '});',
        ].join('\n'),
        to: [
            'const homeUpdateEntry = create_home_update_controller({',
            '    /* no callback */',
            '});',
            'homeUpdateEntry.bind();',
            'window.homeUpdateEntry = homeUpdateEntry;',
            '',
            '// 自动更新控制器：周期检查 + 后台静默下载。按钮的显隐仍归 homeUpdateEntry',
            '// （一次检查的结论通过 apply_result 交给它），这里只负责「查 / 下 / 装」。',
            '// 定时器只活在主窗口：OOBE 与设置面板都是短生命周期窗口，定时器等不到下一次触发。',
            'const autoUpdate = create_auto_update_controller({',
            '    home: homeUpdateEntry,',
            '    /* no callback */',
            '});',
        ].join('\n'),
    },
    {
        label: '跳转不再等 settings 初始化',
        expect: '跳转函数等待 settings 初始化',
        file: 'src/main.js',
        from: '        await m.settings_open_update_page?.();',
        to: '        /* not awaited */',
    },
    {
        // the guard only holds when BOTH halves are in place: without it the entry
        // issues a second request at every launch.
        label: '入口不再复用控制器的检查结论',
        expect: '控制器已查过时不重复请求',
        file: 'src/modules/update/home-update-entry.js',
        from: `            const ctlState = (typeof window !== 'undefined')
                ? window.autoUpdate?.get_state?.() : null;
            // checkedOnce 要等网络返回；checkStarted 是 check() 同步置位的。
            // 只看 checkedOnce 会让入口在控制器请求还在飞时再发一条同样的请求。
            const alreadyChecked = ctlState && (ctlState.checkedOnce === true || ctlState.checkStarted === true);
            if (enabled && !alreadyChecked) check();`,
        to: `            if (enabled) check();`,
      },
      {
        // the order is load-bearing: the controller pushes its result to the entry,
        // so it has to start first. Reversing the two lines is invisible in review.
        label: '启动顺序反了（两边各发一次请求）',
        expect: 'init.js 先启动 autoUpdate，再启动 homeUpdateEntry',
        file: 'src/init.js',
        from: `            window.autoUpdate?.start(settings);
            // 主页更新入口：默认关闭，只有开启后才静默检查
            window.homeUpdateEntry?.start(settings);`,
        to: `            // 主页更新入口：默认关闭，只有开启后才静默检查
            window.homeUpdateEntry?.start(settings);
            window.autoUpdate?.start(settings);`,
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
        label: 'main.js 恢复 100ms 抢跑首绘',
        expect: 'main.js 不再在 DOMContentLoaded 后用 100ms 定时器抢跑首绘',
        file: 'src/main.js',
        from: 'window.main_update_tabs = main_update_tabs;',
        to: 'window.main_update_tabs = main_update_tabs;\nsetTimeout(main_update_tabs, 100);',
    },
    {
        label: 'init.js 在 i18n 初始化前就调 main_update_tabs',
        expect: 'init.js 的首次 main_update_tabs 在 i18n 初始化之后',
        file: 'src/init.js',
        from: `        const settings = await settings_load_config();
        if (window.i18n) {
            await window.i18n.init_from_settings(settings);
        }`,
        to: `        window.main_update_tabs();
        const settings = await settings_load_config();
        if (window.i18n) {
            await window.i18n.init_from_settings(settings);
        }`,
    },
    {
        label: 'init.js 不再调首次 main_update_tabs',
        expect: 'init.js 的首次 main_update_tabs 在 i18n 初始化之后',
        file: 'src/init.js',
        from: `        if (window.main_update_tabs) {
            window.main_update_tabs();
        }`,
        to: `        if (window.main_update_tabs) {
            /* no first paint */
        }`,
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
