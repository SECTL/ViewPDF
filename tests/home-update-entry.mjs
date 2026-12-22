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
    const span = { textContent: '有可用更新' };
    return {
        style: { display: 'none' },
        title: '',
        ariaLabel: '',
        handlers: [],
        addEventListener(ev, fn) { this.handlers.push([ev, fn]); },
        click() { for (const [, fn] of this.handlers) fn(); },
        // 真实 <button> 上这两个一定存在；入口文案就走它们。
        querySelector: (sel) => (sel === 'span' ? span : null),
        setAttribute(name, value) { if (name === 'aria-label') this.ariaLabel = value; },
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
    c.start({ autoUpdateMode: 'off' });
    eq('默认关闭时不请求', calls, 0);
    eq('默认关闭时入口隐藏', btn.style.display, 'none');

    c.start({ autoUpdateMode: 'check', updateChannel: 'stable' });
    await new Promise(r => setTimeout(r, 0));
    eq('开启后请求一次', calls, 1);
    eq('有更新时入口显示', btn.style.display, '');
    eq('控制器状态', JSON.stringify(c.get_state().hasUpdate), 'true');

    c.bind();
    btn.click();
    eq('点击入口打开设置', opened.length, 1);

    c.on_settings_changed({ autoUpdateMode: 'off' });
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
    c.start({ autoUpdateMode: 'check' });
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
    c.start({ autoUpdateMode: 'check', updateChannel: 'stable' });
    await new Promise(r => setTimeout(r, 0));
    c.on_settings_changed({ updateChannel: 'prerelease' });
    await new Promise(r => setTimeout(r, 0));
    eq('通道切换后按新通道重新请求', JSON.stringify(seen), JSON.stringify(['stable', 'prerelease']));
    eq('无更新时入口隐藏', btn.style.display, 'none');
}

/* ══════════ 2b. 自动更新控制器驱动（apply_result / set_ready） ══════════
   一次检查只发一份请求：控制器把结论推给入口渲染，两边不各查一次。 */
{
  // 控制器已经查过一次时，入口不再重复请求。window 上必须有 autoUpdate 且
  // checkedOnce 才跳过 —— 否则关掉控制器会让入口永远不检查。
  let calls = 0;
  const btn = makeButton();
  const c = create_home_update_controller({
    document: makeDoc(btn),
    check: async () => { calls++; return { has_update: true }; },
  });
  globalThis.window = { autoUpdate: { get_state: () => ({ checkedOnce: true }) } };
  c.start({ autoUpdateMode: 'check' });
  await new Promise(r => setTimeout(r, 0));
  eq('控制器已查过时不重复请求', calls, 0);
  // 结论由控制器异步推过来（init.js 先启动它）：推到时开关状态已经就位，
  // 入口照常显示。推之前保持隐藏是对的 —— 那一刻还没有任何结论。
  eq('结论未到之前入口保持隐藏', btn.style.display, 'none');
  c.apply_result({ has_update: true });
  eq('控制器结论到达后入口显示', btn.style.display, '');

  globalThis.window = undefined;
  c.start({ autoUpdateMode: 'check' });
  await new Promise(r => setTimeout(r, 0));
  eq('没有控制器时入口自己查', calls, 1);
}

console.log('\n=== 2b. apply_result / set_ready ===');
{
    const btn = makeButton();
    const c = create_home_update_controller({
        document: makeDoc(btn),
        check: async () => ({ has_update: false }),
        translate: (k, fb) => fb,
    });
    c.start({ autoUpdateMode: 'check' });
    await new Promise(r => setTimeout(r, 0));
    eq('自己检查没更新时不显示', btn.style.display, 'none');

    eq('apply_result 有更新 → 显示', c.apply_result({ has_update: true, latest_version: '0.7.0' }), true);
    eq('入口显示', btn.style.display, '');
    eq('文案是「有可用更新」', btn.querySelector('span').textContent, '有可用更新');
    eq('title 与 span 一致（否则悬停提示和看到的不是一个东西）', btn.title, '有可用更新');

    c.set_ready(true);
    eq('就绪后文案变成可安装', btn.querySelector('span').textContent, '更新已就绪，点击安装');
    eq('就绪态仍然显示', btn.style.display, '');

    eq('apply_result 空结果 → 不显示', c.apply_result({ has_update: false }), false);
    eq('无更新时入口隐藏', btn.style.display, 'none');
    eq('无更新时 ready 被清掉（否则文案停在「可安装」而按钮是隐藏的）',
        btn.querySelector('span').textContent, '有可用更新');

    c.apply_result({ has_update: true });
    c.set_ready(false);
    eq('取消 ready 回到「有可用更新」', btn.querySelector('span').textContent, '有可用更新');

    c.on_settings_changed({ autoUpdateMode: 'off' });
    eq('关开关后隐藏', btn.style.display, 'none');
}

/* ══════════ 3. 接线与隔离 ══════════ */
console.log('\n=== 3. 接线 ===');
{
    const rust = strip(read('src-tauri/src/lib.rs'));
    ok('Rust 默认 off', /"autoUpdateMode"\s*:\s*"off"/.test(rust));

    const main = strip(read('src/main.js'));
    ok('settings-changed 通知入口', /homeUpdateEntry\?\.on_settings_changed\(settings\)/.test(main));
    ok('启动 start 在 init.js', /homeUpdateEntry\?\.start\(settings\)/.test(strip(read('src/init.js'))));
  // 顺序是load-bearing：控制器先启动，它的一次检查结论推给入口；
  // 反过来（入口先启动）两边会各发一次请求。
  {
    const initSrc = strip(read('src/init.js'));
    const iAuto = initSrc.indexOf('window.autoUpdate?.start(settings)');
    const iHome = initSrc.indexOf('window.homeUpdateEntry?.start(settings)');
    ok('init.js 先启动 autoUpdate，再启动 homeUpdateEntry（否则重复请求）',
      iAuto > 0 && iHome > iAuto);
  }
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
    ok('回显只认四个合法档位',
        /_auto_update_mode = \['off', 'check', 'download', 'install'\]\.includes\(settings\.autoUpdateMode\)/.test(settings));
    ok('保存同一 key',
        /settings_save_all_local\(\{\s*autoUpdateMode:\s*option\.dataset\.value\s*\}\)/.test(settings));

    const html = read('src/index.html');
    ok('入口在设置按钮上方',
        html.indexOf('id="sideUpdate"') > 0 && html.indexOf('id="sideUpdate"') < html.indexOf('id="sideSettings"'));
    ok('入口默认隐藏', /id="sideUpdate"[^>]*style="display:none"/.test(html));
    const panel = read('src/modules/settings/settings-panel.js');
    ok('设置面板有自动更新下拉', /id="autoUpdateModeSelect"/.test(panel));
    ok('实验性文字开关仍在（未被覆盖）', /id="experimentalTextLayerToggle"/.test(panel));
    const css = strip(read('src/styles.css'));
    ok('入口有高亮样式', /#sideUpdate\s*\{[\s\S]{0,200}?color:\s*var\(--color-brand-accent/.test(css));

    // 首绘不能抢在 i18n 之前：main.js 末尾曾经在 DOMContentLoaded 后
    // setTimeout(main_update_tabs, 100)，常常早于 settings IPC + locale fetch，
    // 于是 format_translate('toolbar.home') 在语言未加载时告警。
    const mainRaw = strip(read('src/main.js'));
    ok('main.js 不再在 DOMContentLoaded 后用 100ms 定时器抢跑首绘',
        !/setTimeout\(main_update_tabs\s*,\s*100\)/.test(mainRaw));
    const initOrder = strip(read('src/init.js'));
    const iI18n = initOrder.indexOf('await window.i18n.init_from_settings(settings)');
    const iTabs = initOrder.indexOf('window.main_update_tabs()');
    ok('init.js 的首次 main_update_tabs 在 i18n 初始化之后',
        iI18n > 0 && iTabs > iI18n);

    const mod = strip(read('src/modules/update/home-update-entry.js'));
    ok('调用点没有解构 result（AGENTS.md 不变量）',
        !/const\s*\{\s*result\s*\}\s*=\s*await/.test(mod));
    ok('失败不显示入口', /hasUpdate = false; \/\/ 检查失败静默/.test(mod) || /hasUpdate = false;/.test(mod));

    const locales = fs.readdirSync('src/locales').filter(f => f.endsWith('.json'));
    eq('9 种语言', locales.length, 9);
    for (const f of locales) {
        const j = JSON.parse(read('src/locales/' + f));
        ok(`${f} 含新 key`,
            typeof j.settings?.autoUpdateMode === 'string' &&
            typeof j.settings?.autoUpdateModeHint === 'string' &&
            j.settings.autoUpdateMode.length > 0 &&
            j.settings.autoUpdateModeHint.length > 0);
    }
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
