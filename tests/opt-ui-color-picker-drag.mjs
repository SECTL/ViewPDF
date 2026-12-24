/**
 * opt-ui-color-picker-drag.mjs —— 设置面板取色器拖动路径的冗余工作计数探针
 *
 * 真实 settings.js 里的拖动函数体被切出来，配 mock 的元素执行：
 *   · 每次 mousemove 都读一次 getBoundingClientRect（在上一帧的样式写之后读 =
 *     强制同步布局）；
 *   · 每次 mousemove 都把 6 个样式/属性全部重写一遍，即使拖动的是另一根轴
 *     （拖 SV 方块时色相没变，色相游标与底色却每次都写）。
 *
 * 用法：
 *   node tests/opt-ui-color-picker-drag.mjs                 # 测 src/modules/settings/settings.js
 *   node tests/opt-ui-color-picker-drag.mjs <settings.js>   # 测任意副本（A/B 对照）
 *
 * 退出码：20 次 move 里矩形读取 > 1，或存在跨轴冗余写 → 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_PATH = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'src/modules/settings/settings.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8').replace(/\r\n/g, '\n');

// ── 按大括号配对抽函数（跳过注释与字符串里的括号）──────────────────
function extract_fn(src, name) {
    const re = new RegExp('(?:^|\\n)[ \\t]*(?:async\\s+)?function\\s+' + name + '\\s*\\(');
    const m = re.exec(src);
    if (!m) return null;
    const start = m.index + (m[0].startsWith('\n') ? 1 : 0);
    let depth = 0, started = false, i = start;
    while (i < src.length) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
        if (c === "'" || c === '"' || c === '`') {
            const q = c;
            i++;
            while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; }
            i++;
            continue;
        }
        if (c === '{') { depth++; started = true; }
        else if (c === '}') { depth--; if (started && depth === 0) return src.slice(start, i + 1); }
        i++;
    }
    throw new Error('未闭合的函数 ' + name);
}

const NAMES = [
    'settings_calc_hsv_to_rgb',
    'settings_calc_rgb_to_hex',
    'settings_update_color_picker_ui',
    'settings_handle_sv_drag',
    'settings_handle_hue_drag',
    'settings_drag_rect',       // 仅在优化后的版本里存在
    '_set_style_if_changed',     // 仅在优化后的版本里存在
];
const bodies = [];
for (const n of NAMES) {
    const fn = extract_fn(SRC, n);
    if (fn) bodies.push(fn);
}

// ── mock 元素：每个属性写、每次矩形读取都计数 ──────────────────────
function make_scene() {
    const c = { rect: 0, byEl: {} };
    const style = (owner) => new Proxy({}, {
        set(t, k, v) { c.byEl[owner] = (c.byEl[owner] || 0) + 1; t[k] = v; return true; },
        get(t, k) { return t[k]; },
    });
    const el = (owner) => ({
        style: style(owner),
        getBoundingClientRect() { c.rect++; return { left: 10, top: 20, width: 240, height: 180 }; },
    });
    const input = {
        _v: '',
        get value() { return this._v; },
        set value(v) { c.byEl.input = (c.byEl.input || 0) + 1; this._v = v; },
    };
    const args = {
        colorPickerSV: el('sv'),
        colorPickerHue: el('hue'),
        colorPickerSVCursor: el('svCursor'),
        colorPickerHueCursor: el('hueCursor'),
        colorPickerPreview: el('preview'),
        colorPickerInput: input,
    };
    const code = `
        let current_hue = 200, current_saturation = 50, current_value = 50;
        ${bodies.join('\n')}
        return { sv: settings_handle_sv_drag, hue: settings_handle_hue_drag, ui: settings_update_color_picker_ui };
    `;
    const api = new Function(...Object.keys(args), code)(...Object.values(args));
    return { c, api, args };
}

function run(kind, moves = 20) {
    const { c, api } = make_scene();
    // 真实次序：settings_show_color_picker() 先整体渲染一次，然后才开始拖动。
    api.ui();
    const primed = { rect: c.rect, byEl: { ...c.byEl } };
    for (let i = 0; i < moves; i++) {
        if (kind === 'sv') api.sv({ clientX: 30 + i * 7, clientY: 40 + i * 5 });
        else api.hue({ clientX: 30 + i * 7 });
    }
    // 只统计拖动期间的增量（首帧渲染不算冗余）。
    const byEl = {};
    for (const k of Object.keys(c.byEl)) byEl[k] = c.byEl[k] - (primed.byEl[k] || 0);
    return { rect: c.rect - primed.rect, byEl };
}

console.log(`settings.js 源: ${path.relative(ROOT, SRC_PATH)}`);

const sv = run('sv');
const hue = run('hue');
console.log('  拖 SV（20 次 move）: rect 读取=%d, 写=%s', sv.rect, JSON.stringify(sv.byEl));
console.log('  拖 色相（20 次 move）: rect 读取=%d, 写=%s', hue.rect, JSON.stringify(hue.byEl));

const fails = [];
if (sv.rect > 1) fails.push(`SV 拖动读了 ${sv.rect} 次矩形（应 ≤ 1）`);
if (hue.rect > 1) fails.push(`色相拖动读了 ${hue.rect} 次矩形（应 ≤ 1）`);
if ((sv.byEl.hueCursor || 0) > 0) fails.push(`拖 SV 时重写了 ${sv.byEl.hueCursor} 次色相游标`);
if ((sv.byEl.hue || 0) > 0) fails.push(`拖 SV 时重写了 ${sv.byEl.hue} 次 SV 底色`);
if ((hue.byEl.svCursor || 0) > 0) fails.push(`拖色相时重写了 ${hue.byEl.svCursor} 次 SV 游标`);

console.log('');
if (fails.length) {
    console.log('FAIL  ' + fails.join('；'));
    process.exitCode = 1;
} else {
    console.log('PASS  拖动期间矩形只读一次，且没有跨轴冗余写');
}
