// 逐个改坏「工具粗细持久化」的不变式，断言 eraser-size-persist.mjs 变红。
//
// 判定看报告里是否出现**预期标签的 FAIL 行**，不是退出码：补丁若让模块无法解析，
// harness 会零 FAIL 行直接崩掉，那不叫守卫生效。
// 所有变异只发生在 os.tmpdir() 的源码副本上，仓库源码自始至终只读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/eraser-size-persist.mjs';
const FILES = [
    'src/main.js',
    'src/modules/settings/settings.js',
    'src/init.js',
];

const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const ORIG = Object.fromEntries(FILES.map(p => [p, readNorm(p)]));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-size-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, 'tests', 'eraser-size-persist.mjs'));
for (const p of FILES) {
    fs.mkdirSync(path.dirname(path.join(tmpDir, p)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, p), ORIG[p], 'utf8');
}

const runHarness = () => {
    try {
        return execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 });
    } catch (e) {
        return (e.stdout || '') + (e.stderr || '');
    }
};
const restore = (p) => fs.writeFileSync(path.join(tmpDir, p), ORIG[p], 'utf8');

const MAIN = 'src/main.js';
const SETTINGS = 'src/modules/settings/settings.js';
const INIT = 'src/init.js';

const MUTATIONS = [
    // ---------- main.js：唯一入口的行为 ----------
    {
        label: '改值后不刷新 UI',
        expect: '工具栏预设 active 切到 25',
        file: MAIN,
        from: `    DRAW_CONFIG[spec.key] = size;\n    main_refresh_tool_size_ui(kind);\n    return true;`,
        to: `    DRAW_CONFIG[spec.key] = size;\n    return true;`,
    },
    {
        label: '不做范围钳制',
        expect: '越界值写进 DRAW_CONFIG 前被钳制',
        file: MAIN,
        from: `    DRAW_CONFIG[spec.key] = size;`,
        to: `    DRAW_CONFIG[spec.key] = value;`,
    },
    {
        label: '改值后不落盘（本次 bug 本身）',
        expect: '工具栏选橡皮只落盘一次',
        file: MAIN,
        from: `        await main_persist_tool_size(spec.key, DRAW_CONFIG[spec.key]);\n`,
        to: ``,
    },
    {
        label: '去掉有限数校验（Infinity 也能进配置）',
        expect: '非法输入被拒绝: Infinity',
        file: MAIN,
        from: `    if (!Number.isFinite(n)) return null;`,
        to: `    if (Number.isNaN(n)) return null;`,
    },
    {
        label: '设置面板已加载时仍绕过它直写',
        expect: '设置面板已加载时不再走底层直写',
        file: MAIN,
        from: `    if (typeof window.settings_save_all_local === 'function') {`,
        to: `    if (false) {`,
    },
    {
        label: '设置面板未加载时干脆不落盘',
        expect: '兜底路径直接调用 settings_save_all',
        file: MAIN,
        from: `    return main_save_settings_patch(patch);`,
        to: `    return false;`,
    },
    {
        label: '刷新笔面板时不看当前模式',
        expect: '橡皮面板不显示画笔的尺寸',
        file: MAIN,
        from: `    if (panel && panel.dataset.mode === spec.mode) main_update_color_buttons(panel);`,
        to: `    if (panel) main_update_color_buttons(panel);`,
    },
    {
        label: '不刷新小黑板橡皮光标提示',
        expect: '橡皮光标提示刷新',
        file: MAIN,
        from: `        window.blackboardManager?.drawing_engine?.refresh_eraser_hint_size?.();\n`,
        to: ``,
    },
    {
        label: '不重绘阅读器橡皮提示圈',
        expect: '阅读器橡皮提示圈重绘',
        file: MAIN,
        from: `            reader._show_eraser_hint?.();\n`,
        to: ``,
    },
    {
        label: '不同步设置面板默认点',
        expect: '设置面板默认点收到同步',
        file: MAIN,
        from: `    window.settings_sync_tool_size?.(kind, DRAW_CONFIG[spec.key]);`,
        to: ``,
    },
    {
        label: '默认橡皮粗细被改掉',
        expect: '默认橡皮粗细 15',
        file: MAIN,
        from: `eraser: Object.freeze({ key: 'eraserSize', mode: 'eraser', default: 15, min: 1, max: 200 }),`,
        to: `eraser: Object.freeze({ key: 'eraserSize', mode: 'eraser', default: 25, min: 1, max: 200 }),`,
    },
    {
        label: '写入永远落到橡皮键（画笔改不动）',
        expect: '工具栏选画笔后 DRAW_CONFIG 更新',
        file: MAIN,
        from: `    DRAW_CONFIG[spec.key] = size;`,
        to: `    DRAW_CONFIG.eraserSize = size;`,
    },
    {
        label: '工具栏预设点击不再走唯一入口',
        expect: '工具栏预设点击走唯一入口',
        file: MAIN,
        from: `main_set_tool_size(mode === 'eraser' ? 'eraser' : 'pen', size);`,
        to: `main_update_color_buttons(panel);`,
    },

    // ---------- settings.js：圆点入口与写盘原语 ----------
    {
        label: '设置面板圆点绕过唯一入口直接保存',
        expect: '设置面板圆点调用唯一入口一次',
        file: SETTINGS,
        from: `            await window.main_set_tool_size?.(group, val);`,
        to: `            await window.settings_save_all_local({ [group === 'pen' ? 'penWidth' : 'eraserSize']: val });`,
    },
    {
        label: 'settings_save_all_local 不再委托唯一写盘原语',
        expect: '保存成功返回 true',
        file: SETTINGS,
        from: `        const saved = await window.main_save_settings_patch(settings);`,
        to: `        const saved = false;`,
    },
    {
        label: '保存成功后不更新设置快照',
        expect: '保存成功后更新设置快照',
        file: SETTINGS,
        from: `            _loadedSettings = { ..._loadedSettings, ...settings };\n`,
        to: ``,
    },
    {
        label: '默认点读旧快照而不是 DRAW_CONFIG',
        expect: '重启后设置面板默认点与工具栏一致（38）',
        file: SETTINGS,
        from: `        const saved = window.DRAW_CONFIG?.[spec.key] ?? _loadedSettings[spec.key] ?? spec.default;`,
        to: `        const saved = _loadedSettings[spec.key] ?? spec.default;`,
    },

    // ---------- init.js：启动回放 ----------
    {
        label: '启动不回放画笔粗细',
        expect: 'init.js 回放画笔粗细',
        file: INIT,
        from: `            window.main_apply_tool_size?.('pen', settings.penWidth);\n`,
        to: ``,
    },
    {
        label: '启动不回放橡皮粗细',
        expect: 'init.js 回放橡皮粗细',
        file: INIT,
        from: `            window.main_apply_tool_size?.('eraser', settings.eraserSize);\n`,
        to: ``,
    },
];

let pass = 0, fail = 0;
for (const mu of MUTATIONS) {
    const src = ORIG[mu.file];
    const count = src.split(mu.from).length - 1;
    if (count !== 1) {
        fail++;
        console.log('FAIL  ' + mu.label + '  锚点出现 ' + count + ' 次（应为 1）');
        continue;
    }
    fs.writeFileSync(path.join(tmpDir, mu.file), src.replace(mu.from, mu.to), 'utf8');
    const out = runHarness();
    restore(mu.file);

    const fired = out.includes('FAIL') && out.includes(mu.expect);
    if (fired) {
        pass++;
        console.log('PASS  ' + mu.label + '  →  ' + mu.expect);
    } else {
        fail++;
        console.log('FAIL  ' + mu.label + '  未按预期变红（期望 FAIL 行含: ' + mu.expect + '）');
        const fails = out.split('\n').filter(l => l.includes('FAIL')).slice(0, 6);
        if (fails.length) console.log(fails.map(l => '        ' + l.trim()).join('\n'));
    }
}

console.log('\n==================== 汇总 ====================');
console.log('  PASS ' + pass + '   FAIL ' + fail);
if (fail > 0) process.exit(1);
