/**
 * opt-ui-i18n-render.mjs —— i18n.render_page_texts 的冗余 DOM 写计数探针
 *
 * 真实 i18n.js 在 node:vm 里执行，document 用一个「按属性选择器过滤」的 mock：
 * 元素清单直接从真实的 settings-panel.js 模板里解析（设置面板是 data-i18n 的主要来源），
 * 每个元素记录自己被写了几次、写进去的值是否与原来相同。
 *
 * 度量的冗余：同一语言下第二次渲染（设置面板首次打开时确实会发生两次：
 * main.js 注入后一次 + settings.js init_start 一次）里，有多少次写是「写成同一个值」。
 * textContent 赋值即使内容相同也会替换文本节点并使样式/布局失效，所以这类写是纯浪费。
 *
 * 用法：
 *   node tests/opt-ui-i18n-render.mjs                 # 测 src/modules/i18n.js
 *   node tests/opt-ui-i18n-render.mjs <i18n.js 路径>   # 测任意副本（A/B 对照）
 *
 * 退出码：第二次渲染仍有 no-op 写 → 1（说明冗余仍在）。
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC_PATH = process.argv[2] ? path.resolve(process.argv[2]) : path.join(ROOT, 'src/modules/i18n.js');
const i18nSrc = fs.readFileSync(SRC_PATH, 'utf8');

// ── 1. 从真实面板模板收集 [data-i18n*] 元素 ────────────────────────
const { SETTINGS_PANEL_HTML } = await import(
    pathToFileURL(path.join(ROOT, 'src/modules/settings/settings-panel.js')).href
);

const ATTRS = ['data-i18n', 'data-i18n-placeholder', 'data-i18n-title', 'data-i18n-aria-label'];
const counters = { scans: 0, writes: 0, noop_writes: 0 };
const elements = [];
{
    const tagRe = /<([a-zA-Z][\w-]*)\b([^>]*)>/g;
    let m;
    while ((m = tagRe.exec(SETTINGS_PANEL_HTML))) {
        const attrs = {};
        for (const a of m[2].matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]] = a[2];
        if (!ATTRS.some(k => k in attrs)) continue;
        elements.push(make_element(attrs));
    }
}

function counting_prop(el, name, initial) {
    let v = initial;
    Object.defineProperty(el, name, {
        get() { return v; },
        set(next) {
            counters.writes++;
            if (String(next) === String(v)) counters.noop_writes++;
            v = String(next);
        },
    });
}

function make_element(attrs) {
    const el = {
        _attrs: { ...attrs },
        _text: '',
        firstElementChild: null,
        getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; },
        setAttribute(k, v) {
            counters.writes++;
            if (this._attrs[k] === String(v)) counters.noop_writes++;
            this._attrs[k] = String(v);
        },
    };
    Object.defineProperty(el, 'textContent', {
        get() { return this._text; },
        set(v) {
            counters.writes++;
            if (String(v) === this._text) counters.noop_writes++;
            this._text = String(v);
        },
    });
    counting_prop(el, 'placeholder', '');
    counting_prop(el, 'title', '');
    return el;
}

const documentMock = {
    documentElement: { lang: '' },
    querySelectorAll(selector) {
        counters.scans++;
        const names = String(selector).replace(/[[\]]/g, '').split(',').map(s => s.trim());
        return elements.filter(el => names.some(n => n in el._attrs));
    },
};

// ── 2. 真实 i18n.js 在 vm 里跑 ─────────────────────────────────────
const sandbox = {
    window: {},
    document: documentMock,
    localStorage: { getItem: () => null, setItem: () => {} },
    fetch: async (url) => {
        const file = path.join(ROOT, 'src', String(url));
        return {
            ok: fs.existsSync(file),
            json: async () => JSON.parse(fs.readFileSync(file, 'utf8')),
        };
    },
    console: { warn: () => {}, error: () => {}, log: () => {} },
};
vm.runInNewContext(i18nSrc, sandbox, { filename: SRC_PATH });
const i18n = sandbox.window.i18n;

function snapshot() { return { ...counters }; }
function delta(before) {
    const d = {};
    for (const k of Object.keys(counters)) d[k] = counters[k] - before[k];
    return d;
}
function line(label, d) {
    console.log(`  ${label.padEnd(34)} scans=${String(d.scans).padStart(3)}  writes=${String(d.writes).padStart(4)}  no-op writes=${String(d.noop_writes).padStart(4)}`);
}

console.log(`i18n 源: ${path.relative(ROOT, SRC_PATH)}`);
console.log(`面板元素: ${elements.length}（data-i18n* 属性节点，解析自真实 settings-panel.js）`);

// 第一次渲染（设置面板刚注入）
let before = snapshot();
await i18n.init_from_settings({ language: 'zh-CN' });
const first = delta(before);
line('首次渲染 zh-CN', first);

// 第二次渲染：同语言，内容一个都没变（首次打开设置面板的真实次序）
before = snapshot();
await i18n.init_from_settings({ language: 'zh-CN' });
const second = delta(before);
line('同语言再次渲染', second);

// 切语言：全部内容都变，写入是必要的
before = snapshot();
await i18n.update_locale('en-US', { save: async () => true });
const switchDelta = delta(before);
line('切换语言 zh-CN → en-US', switchDelta);

console.log('');
const pass = second.noop_writes === 0;
console.log(pass
    ? 'PASS  同语言再次渲染没有 no-op 写'
    : `FAIL  同语言再次渲染仍有 ${second.noop_writes} 次 no-op 写（${second.writes} 次写里）`);
if (!pass) process.exitCode = 1;
