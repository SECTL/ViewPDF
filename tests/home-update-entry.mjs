/**
 * home-update-entry.mjs —— 主页「有可用更新」入口的执行型守卫
 *
 * 用法：node tests/home-update-entry.mjs
 */
import fs from 'node:fs';
import {
    should_show_entry,
    create_home_update_controller,
} from '../src/modules/update/home-update-entry.js';

const read = p => fs.readFileSync(p, 'utf8');
const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + `  got=${JSON.stringify(got)} want=${JSON.stringify(want)}`, Object.is(got, want));
}

function makeButton() {
    return {
        style: { display: 'none' },
        handlers: [],
        addEventListener(ev, fn) { this.handlers.push([ev, fn]); },
        click() { for (const [, fn] of this.handlers) fn(); },
    };
}
function makeDoc(button) {
    return { getElementById: id => id === 'sideUpdate' ? button : null };
}

/* ══════════ 1. 结果判据 ══════════ */
console.log('=== 1. should_show_entry ===');
{
    ok('has_update=true 才显示', should_show_entry({ has_update: true }) === true);
    ok('已是最新不显示', should_show_entry({ has_update: false }) === false);
    ok('空通道不显示', should_show_entry({ has_update: false, channel_empty: true }) === false);
    ok('失败结果不显示', should_show_entry(null) === false);
    ok('没有 has_update 字段不显示', should_show_entry({}) === false);
}

/* ══════════ 2. 控制器真跑 ══════════ */
console.log('\n=== 2. 控制器 ===');
{
    let calls = 0;
    const btn = makeButton();
    const opened = [];
    const c = create_home_update_controller({
        document: makeDoc(btn),
        check: async () => { calls++; return { has_update: true }; },
        open_update_settings: () => opened.push('open'),
    });
    c.start({ autoCheckUpdate: false });
    eq('默认关闭时不请求', calls, 0);
    eq('默认关闭时入口隐藏', btn.style.display, 'none');

    c.start({ autoCheckUpdate: true, updateChannel: 'stable' });
    await new Promise(r => setTimeout(r, 0));
    eq('开启后请求一次', calls, 1);
    eq('有更新时入口显示', btn.style.display, '');
    eq('控制器状态', JSON.stringify(c.get_state().hasUpdate), 'true');

    c.bind();
    btn.click();
    eq('点击入口打开设置', opened.length, 1);

    c.on_settings_changed({ autoCheckUpdate: false });
    eq('关闭后入口隐藏', btn.style.display, 'none');
    eq('关闭后不再请求', calls, 1);
}
{
    let calls = 0;
    const btn = makeButton();
    const c = create_home_update_controller({
        document: makeDoc(btn),
        check: async () => { calls++; throw new Error('网络失败'); },
    });
    c.start({ autoCheckUpdate: true });
    await new Promise(r => setTimeout(r, 0));
    eq('检查失败也只请求一次', calls, 1);
    eq('失败时入口保持隐藏', btn.style.display, 'none');
}
{
    const seen = [];
    const btn = makeButton();
    const c = create_home_update_controller({
        document: makeDoc(btn),
        check: async o => { seen.push(o.channel); return { has_update: false }; },
    });
    c.start({ autoCheckUpdate: true, updateChannel: 'stable' });
    await new Promise(r => setTimeout(r, 0));
    c.on_settings_changed({ updateChannel: 'prerelease' });
    await new Promise(r => setTimeout(r, 0));
    eq('通道切换后按新通道重新请求', JSON.stringify(seen), JSON.stringify(['stable', 'prerelease']));
    eq('无更新时入口隐藏', btn.style.display, 'none');
}

/* ══════════ 3. 接线与隔离 ══════════ */
console.log('\n=== 3. 接线 ===');
{
    const rust = strip(read('src-tauri/src/lib.rs'));
    ok('Rust 默认 false', /"autoCheckUpdate"\s*:\s*false/.test(rust));

    const main = strip(read('src/main.js'));
    ok('settings-changed 通知入口', /homeUpdateEntry\?\.on_settings_changed\(settings\)/.test(main));
    ok('启动 start 在 init.js', /homeUpdateEntry\?\.start\(settings\)/.test(strip(read('src/init.js'))));
    ok('入口点击走独立跳转函数', /open_update_settings:\s*\(\)\s*=>\s*main_open_update_settings\(\)/.test(main));
    ok('跳转函数等待 settings 初始化', /settings_open_update_page\?\.\(\)/.test(main));

    const settings = strip(read('src/modules/settings/settings.js'));
    ok('设置页导出了跳转函数', /export async function settings_open_update_page/.test(settings));
    // 必须锚定 _open_update_page 的函数体：setupCheckUpdate() 在别处也出现，
    // 宽泛的全文正则看不见这个变异。
    const openAt = settings.indexOf('_open_update_page = () =>');
    const openFn = settings.slice(openAt, openAt + 220);
    ok('跳转复用现有 show + check 流程',
        /settings_show_page\('pageUpdate'\)/.test(openFn) && /setupCheckUpdate\(\)/.test(openFn));
    ok('回显用 === true',
        /autoCheckUpdateToggle\.checked\s*=\s*settings\.autoCheckUpdate\s*===\s*true/.test(settings));
    ok('保存同一 key',
        /settings_save_all_local\(\{\s*autoCheckUpdate:\s*autoCheckUpdateToggle\.checked\s*\}\)/.test(settings));

    const html = read('src/index.html');
    ok('入口在设置按钮上方',
        html.indexOf('id="sideUpdate"') > 0 && html.indexOf('id="sideUpdate"') < html.indexOf('id="sideSettings"'));
    ok('入口默认隐藏', /id="sideUpdate"[^>]*style="display:none"/.test(html));
    const panel = read('src/modules/settings/settings-panel.js');
    ok('设置面板有开关', /id="autoCheckUpdateToggle"/.test(panel));
    ok('实验性文字开关仍在（未被覆盖）', /id="experimentalTextLayerToggle"/.test(panel));
    const css = strip(read('src/styles.css'));
    ok('入口有高亮样式', /#sideUpdate\s*\{[\s\S]{0,200}?color:\s*var\(--color-brand-accent/.test(css));

    const mod = strip(read('src/modules/update/home-update-entry.js'));
    ok('调用点没有解构 result（AGENTS.md 不变量）',
        !/const\s*\{\s*result\s*\}\s*=\s*await/.test(mod));
    ok('失败不显示入口', /hasUpdate = false; \/\/ 检查失败静默/.test(mod) || /hasUpdate = false;/.test(mod));

    const locales = fs.readdirSync('src/locales').filter(f => f.endsWith('.json'));
    eq('9 种语言', locales.length, 9);
    for (const f of locales) {
        const j = JSON.parse(read('src/locales/' + f));
        ok(`${f} 含新 key`,
            typeof j.settings?.autoCheckUpdate === 'string' &&
            typeof j.settings?.autoCheckUpdateHint === 'string' &&
            j.settings.autoCheckUpdate.length > 0 &&
            j.settings.autoCheckUpdateHint.length > 0);
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
