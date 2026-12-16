// 工具粗细（橡皮 / 画笔）持久化 + 双 UI 同步 —— 执行型守卫。
//
// 为什么要真跑：这条链路上的错误几乎全是控制流错误，静态正则看不见：
//   · 工具栏点预设只写 DRAW_CONFIG、不落盘 → 重启即丢（本次 bug）
//   · 落盘了但启动不回放 → 重启仍回默认值（同一个症状的另一半）
//   · 设置面板圆点与工具栏各写各的 → 两处显示互相矛盾
//   · 越界/非法值直接进 DRAW_CONFIG → 宽度 NaN 或超出画布
// 所以下面的函数体全部从真实源码抠出来执行，断言的是行为而不是文本。
import fs from 'node:fs';

// 工作区可能是 CRLF；源码断言/锚点一律按 LF 处理。
const readNorm = (p) => fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const MAIN_SRC = readNorm('src/main.js');
const SETTINGS_SRC = readNorm('src/modules/settings/settings.js');
const INIT_SRC = readNorm('src/init.js');

let pass = 0, fail = 0;
const eq = (label, got, want) => {
    const o = Object.is(got, want) || JSON.stringify(got) === JSON.stringify(want);
    if (o) pass++; else fail++;
    console.log((o ? 'PASS  ' : 'FAIL  ') + label + '   got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want));
};
const ok = (label, got) => eq(label, !!got, true);

// 源码断言前剥注释：注释里点名了被删掉的旧写法，不剥会命中注释。
const stripComments = (s) => s
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');

// 模块级 function（main.js）与 initSettings 内部的 function（settings.js 缩进 4 格）
// 都支持：闭合 } 必须与 function 同缩进，否则会把内层块的 } 当成函数结尾。
function fnSource(src, name) {
    const re = new RegExp('(?:^|\\n)([ \\t]*)((?:async )?function ' + name + '\\s*\\([^)]*\\)\\s*\\{[\\s\\S]*?\\n\\1\\})');
    const m = re.exec(src);
    if (!m) { console.log('FAIL  未找到函数 ' + name); return null; }
    return m[2];
}

const SPEC_BLOCK = /const TOOL_SIZE_SPEC = Object\.freeze\(\{[\s\S]*?\n\}\);/.exec(MAIN_SRC);
ok('main.js 有 TOOL_SIZE_SPEC 单一来源', !!SPEC_BLOCK);

// ==================== 沙箱：真实函数体 + mock window/document ====================

function makePanel(mode, presets) {
    const buttons = presets.map((size) => ({
        dataset: { size: String(size) },
        classList: {
            active: false,
            toggle(name, on) { if (name === 'active') this.active = on; },
        },
    }));
    const label = { textContent: '' };
    return {
        dataset: { mode },
        buttons,
        label,
        querySelectorAll(sel) {
            return sel === '.size-preset-btn' ? buttons : [];
        },
        querySelector(sel) {
            return sel === '.pen-size-label' ? label : null;
        },
    };
}

function makeEnv() {
    const saves = [];       // settings_save_all_local(patch)
    const invokes = [];     // 直接 settings_save_all
    const emits = [];       // settings-changed
    const syncs = [];       // 设置面板同步
    const hintRefreshes = [];
    const readerHint = { active: true, shows: 0 };
    const win = {
        __TAURI__: {
            core: { invoke: async (cmd, args) => { invokes.push([cmd, args]); } },
            event: { emit: async (name, payload) => { emits.push([name, payload]); } },
        },
        settings_save_all_local: async (patch) => { saves.push(patch); return true; },
        settings_sync_tool_size: (kind, size) => syncs.push([kind, size]),
        blackboardManager: {
            drawing_engine: { refresh_eraser_hint_size: () => hintRefreshes.push('bb') },
        },
        documentReaderManager: {
            _eraser_hint: { classList: { contains: (c) => c === 'active' && readerHint.active } },
            _show_eraser_hint: () => { readerHint.shows++; },
        },
    };
    const doc = { querySelector: (sel) => (sel === '.pen-control-panel' ? env.panel : null) };
    const env = { win, doc, saves, invokes, emits, syncs, hintRefreshes, readerHint, panel: null };
    return env;
}

function makeSandbox(env = makeEnv()) {
    const code = [
        SPEC_BLOCK[0],
        'const DRAW_CONFIG = { penWidth: TOOL_SIZE_SPEC.pen.default, eraserSize: TOOL_SIZE_SPEC.eraser.default };',
        fnSource(MAIN_SRC, 'main_clamp_tool_size'),
        fnSource(MAIN_SRC, 'main_apply_tool_size'),
        fnSource(MAIN_SRC, 'main_set_tool_size'),
        fnSource(MAIN_SRC, 'main_refresh_tool_size_ui'),
        fnSource(MAIN_SRC, 'main_save_settings_patch'),
        fnSource(MAIN_SRC, 'main_persist_tool_size'),
        fnSource(MAIN_SRC, 'main_update_color_buttons'),
        'return { DRAW_CONFIG, TOOL_SIZE_SPEC, main_clamp_tool_size, main_apply_tool_size, main_set_tool_size, main_refresh_tool_size_ui, main_update_color_buttons };',
    ].join('\n');
    env.api = new Function('window', 'document', code)(env.win, env.doc);
    // 与真实 main.js 一样：window 上持有同一份引用。
    env.win.DRAW_CONFIG = env.api.DRAW_CONFIG;
    env.win.TOOL_SIZE_SPEC = env.api.TOOL_SIZE_SPEC;
    return env;
}

// ==================== 1. 默认值来自单一来源 ====================
{
    const env = makeSandbox();
    const { DRAW_CONFIG, TOOL_SIZE_SPEC } = env.api;
    eq('默认橡皮粗细 15', DRAW_CONFIG.eraserSize, 15);
    eq('默认画笔粗细 5', DRAW_CONFIG.penWidth, 5);
    eq('默认值与 TOOL_SIZE_SPEC 同源（橡皮）', TOOL_SIZE_SPEC.eraser.default, DRAW_CONFIG.eraserSize);
    eq('默认值与 TOOL_SIZE_SPEC 同源（画笔）', TOOL_SIZE_SPEC.pen.default, DRAW_CONFIG.penWidth);
}

// ==================== 2. 工具栏选橡皮：写值 + 一次落盘 + 全部 UI ====================
{
    const env = makeSandbox();
    env.panel = makePanel('eraser', [5, 15, 25, 38, 50]);
    await env.api.main_set_tool_size('eraser', 25);

    eq('工具栏选橡皮后 DRAW_CONFIG 更新', env.api.DRAW_CONFIG.eraserSize, 25);
    eq('工具栏选橡皮只落盘一次', env.saves.length, 1);
    eq('落盘的键与值正确', env.saves[0], { eraserSize: 25 });
    eq('设置面板已加载时不再走底层直写', env.invokes.length, 0);
    eq('橡皮光标提示刷新', env.hintRefreshes.length, 1);
    eq('阅读器橡皮提示圈重绘', env.readerHint.shows, 1);
    eq('设置面板默认点收到同步', env.syncs[env.syncs.length - 1], ['eraser', 25]);
    eq('工具栏预设 active 切到 25', env.panel.buttons.find(b => b.dataset.size === '25').classList.active, true);
    eq('工具栏尺寸标签更新', env.panel.label.textContent, '25px');
}

// ==================== 3. 工具栏选画笔：同样一次落盘 ====================
{
    const env = makeSandbox();
    env.panel = makePanel('comment', [2, 5, 10, 15, 21]);
    await env.api.main_set_tool_size('pen', 21);

    eq('工具栏选画笔后 DRAW_CONFIG 更新', env.api.DRAW_CONFIG.penWidth, 21);
    eq('工具栏选画笔只落盘一次', env.saves.length, 1);
    eq('画笔落盘的键与值正确', env.saves[0], { penWidth: 21 });
    eq('画笔不刷新橡皮提示', env.hintRefreshes.length, 0);
    eq('画笔不重绘橡皮提示圈', env.readerHint.shows, 0);
    eq('画笔预设 active 切到 21', env.panel.buttons.find(b => b.dataset.size === '21').classList.active, true);
    eq('画笔尺寸标签更新', env.panel.label.textContent, '21px');
}

// ==================== 4. 只刷新当前模式的笔面板 ====================
{
    const env = makeSandbox();
    env.panel = makePanel('eraser', [5, 15, 25, 38, 50]);
    await env.api.main_set_tool_size('pen', 10);
    eq('橡皮面板不显示画笔的尺寸', env.panel.label.textContent, '');
}

// ==================== 5. 越界值被钳制（含落盘值） ====================
{
    eq('橡皮上限 200', makeSandbox().api.main_clamp_tool_size('eraser', 9999), 200);
    eq('橡皮下限 1', makeSandbox().api.main_clamp_tool_size('eraser', -5), 1);
    eq('画笔上限 100', makeSandbox().api.main_clamp_tool_size('pen', 999), 100);
    eq('画笔下限 1', makeSandbox().api.main_clamp_tool_size('pen', 0), 1);
    eq('小数四舍五入', makeSandbox().api.main_clamp_tool_size('eraser', '12.6'), 13);
    eq('未知类型返回 null', makeSandbox().api.main_clamp_tool_size('nope', 5), null);

    const env = makeSandbox();
    await env.api.main_set_tool_size('eraser', 9999);
    eq('越界值写进 DRAW_CONFIG 前被钳制', env.api.DRAW_CONFIG.eraserSize, 200);
    eq('落盘的是钳制后的值', env.saves[0], { eraserSize: 200 });
}

// ==================== 6. 无效输入不写状态、不落盘 ====================
{
    for (const bad of ['abc', Infinity, NaN, {}, null, undefined]) {
        const env = makeSandbox();
        const ret = await env.api.main_set_tool_size('eraser', bad);
        eq('非法输入被拒绝: ' + String(bad), ret, false);
        eq('非法输入不改 DRAW_CONFIG: ' + String(bad), env.api.DRAW_CONFIG.eraserSize, 15);
        eq('非法输入不落盘: ' + String(bad), env.saves.length, 0);
    }
    const env = makeSandbox();
    eq('未知类型被拒绝', await env.api.main_set_tool_size('nope', 5), false);
    eq('未知类型不落盘', env.saves.length, 0);
    eq('回放 undefined 不覆盖已有值', env.api.main_apply_tool_size('eraser', undefined), false);
    eq('回放 undefined 后保持默认', env.api.DRAW_CONFIG.eraserSize, 15);
}

// ==================== 7. 设置面板未加载时的兜底落盘路径 ====================
{
    const env = makeSandbox();
    delete env.win.settings_save_all_local;
    await env.api.main_set_tool_size('eraser', 5);
    eq('兜底路径直接调用 settings_save_all', env.invokes.length, 1);
    eq('兜底路径写入同一键值', env.invokes[0], ['settings_save_all', { settings: { eraserSize: 5 } }]);
    eq('兜底路径广播 settings-changed', env.emits[0], ['settings-changed', { eraserSize: 5 }]);
    eq('兜底路径仍只写一次', env.saves.length, 0);
}

// ==================== 8. 重启回放：内存与两处 UI 一致 ====================
{
    const env = makeSandbox();
    eq('回放保存值成功', env.api.main_apply_tool_size('eraser', 38), true);
    eq('回放后 DRAW_CONFIG = 保存值', env.api.DRAW_CONFIG.eraserSize, 38);
    eq('回放本身不落盘', env.saves.length, 0);
    eq('回放通知设置面板', env.syncs[env.syncs.length - 1], ['eraser', 38]);

    // 工具栏：面板打开时按 DRAW_CONFIG 回填（main_show_pen_control_panel 用的就是这个函数）
    env.panel = makePanel('eraser', [5, 15, 25, 38, 50]);
    env.api.main_update_color_buttons(env.panel);
    eq('重启后工具栏预设 38 高亮', env.panel.buttons.find(b => b.dataset.size === '38').classList.active, true);
    eq('重启后工具栏尺寸标签 38px', env.panel.label.textContent, '38px');

    // 设置面板：settings_update_default_dots 以 DRAW_CONFIG 为准
    const dotsSrc = fnSource(SETTINGS_SRC, 'settings_update_default_dots');
    ok('设置面板有默认点同步函数', !!dotsSrc);
    const makeDotsDoc = (group, values) => {
        const dots = values.map((v, i) => ({
            dataset: { default: group, index: String(i) },
            classList: {
                active: false,
                toggle(name, on) { if (name === 'sp-active') this.active = on; },
            },
        }));
        const inputs = values.map(v => ({ value: String(v) }));
        const doc = {
            querySelectorAll: (sel) => (sel.includes('data-default="' + group + '"') ? dots : []),
            getElementById: (id) => {
                const m = new RegExp((group === 'pen' ? 'penPreset' : 'eraserPreset') + '(\\d+)').exec(id);
                return m ? inputs[+m[1]] : null;
            },
        };
        return { doc, dots };
    };
    const { doc, dots } = makeDotsDoc('eraser', [5, 15, 25, 38, 50]);
    const runDots = new Function('window', 'document',
        'let _loadedSettings = {};\n' + dotsSrc + '\nreturn settings_update_default_dots;')(
        { DRAW_CONFIG: env.api.DRAW_CONFIG, TOOL_SIZE_SPEC: env.api.TOOL_SIZE_SPEC }, doc);
    runDots('eraser');
    eq('重启后设置面板默认点与工具栏一致（38）', dots[3].classList.active, true);
    eq('其它默认点不亮', dots.filter((d, i) => i !== 3 && d.classList.active).length, 0);
}

// ==================== 9. 设置面板圆点：走同一入口、同一次保存 ====================
{
    const DOT_BLOCK = /document\.querySelectorAll\('\.sp-preset-default-dot'\)\.forEach\(dot => \{[\s\S]*?\n    \}\);/.exec(SETTINGS_SRC);
    ok('能抠出设置面板圆点点击块', !!DOT_BLOCK);

    const calls = [];
    const directSaves = [];
    const input = { value: '38' };
    const dot = {
        dataset: { default: 'eraser', index: '3' },
        addEventListener: (type, cb) => { if (type === 'click') dot.click = cb; },
    };
    const doc = {
        querySelectorAll: (sel) => (sel === '.sp-preset-default-dot' ? [dot] : []),
        getElementById: (id) => (id === 'eraserPreset3' ? input : null),
    };
    const win = {
        main_set_tool_size: async (kind, val) => { calls.push([kind, val]); return true; },
        settings_save_all_local: (patch) => { directSaves.push(patch); return true; },
    };
    new Function('document', 'window', DOT_BLOCK[0])(doc, win);
    await dot.click();

    eq('设置面板圆点调用唯一入口一次', calls, [['eraser', 38]]);
    eq('圆点不直接保存', directSaves, []);
    eq('圆点块不再直接调用 settings_save_all_local',
        /settings_save_all_local/.test(stripComments(DOT_BLOCK[0])), false);
}

// ==================== 10. settings_save_all_local 委托唯一写盘原语 ====================
{
    const saveSrc = fnSource(SETTINGS_SRC, 'settings_save_all_local');
    ok('设置模块保留 settings_save_all_local 入口', !!saveSrc);
    const patches = [];
    const win = {
        main_save_settings_patch: async (p) => { patches.push(p); return true; },
    };
    const run = new Function('window',
        'let _loadedSettings = {};\n' + saveSrc +
        '\nreturn { settings_save_all_local, snapshot: () => _loadedSettings };')(win);
    const ret = await run.settings_save_all_local({ eraserSize: 7 });
    eq('保存成功返回 true', ret, true);
    eq('只调用一次底层写盘', patches, [{ eraserSize: 7 }]);
    eq('保存成功后更新设置快照', run.snapshot().eraserSize, 7);
}

// ==================== 11. 启动回放与无散点写入（源码接线） ====================
{
    const init = stripComments(INIT_SRC);
    ok('init.js 回放画笔粗细', init.includes("main_apply_tool_size?.('pen', settings.penWidth)"));
    ok('init.js 回放橡皮粗细', init.includes("main_apply_tool_size?.('eraser', settings.eraserSize)"));
    eq('init.js 回放不写死默认值', /main_apply_tool_size\?\.\('(?:pen|eraser)',\s*(?:\d+|settings\.\w+\s*\?\?)/.test(init), false);

    const main = stripComments(MAIN_SRC);
    eq('main.js 不再散点直写 eraserSize/penWidth',
        /DRAW_CONFIG\.(?:eraserSize|penWidth)\s*=/.test(main), false);
    ok('工具栏预设点击走唯一入口',
        /main_set_tool_size\(\s*mode === 'eraser' \? 'eraser' : 'pen',\s*size\s*\)/.test(main));
}

// ======================== 汇总 ========================
console.log('\n==================== 汇总 ====================');
console.log('  PASS ' + pass + '   FAIL ' + fail);
if (fail > 0) process.exit(1);
