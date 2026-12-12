/**
 * update-release-notes.mjs —— 更新页「更新日志」区域的执行型守卫
 *
 * 症状：更新页更新日志区域一片空白。数据链路本身是好的（实测接口返回 2056 字
 * changelog），问题在 UI：#updateNotes 是一块没有任何标题/空态的裸盒子，取不到
 * changelog 就整块 display:none；接口里本来就带的 GitHub Release 地址
 * （latest-tag 的 html_url / distribution 的 github_release_url）也被直接丢掉。
 *
 * 用法：node tests/update-release-notes.mjs
 */
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const APP = process.env.VP_APP_SRC || fileURLToPath(new URL('../src', import.meta.url));
globalThis.window = globalThis.window || {};
const SRC = fs.readFileSync(path.join(APP, 'modules/settings/settings.js'), 'utf8');
const RESOLVE = fs.readFileSync(path.join(APP, 'modules/update/update-resolve.js'), 'utf8');

let pass = 0, fail = 0;
const failures = [];
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want) {
    ok(label + '  got=' + JSON.stringify(got) + ' want=' + JSON.stringify(want), Object.is(got, want));
}

function extractMethod(src, name) {
    const lines = src.split(/\r?\n/);
    let depth = 0, start = -1, end = -1;
    const re = new RegExp('^    function ' + name + '\\s*\\(');
    for (let i = 0; i < lines.length; i++) {
        if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
        if (start >= 0) {
            for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
            if (depth === 0 && i > start) { end = i; break; }
        }
    }
    if (start < 0 || end < 0) throw new Error('找不到方法 ' + name);
    return lines.slice(start + 1, end).join('\n');
}

/* ══════════ 1. resolve_update 把 GitHub Release 地址带出来 ══════════ */
console.log('=== 1. resolve_update 输出 release_url ===');
{
    const { resolve_update } = await import(pathToFileURL(path.join(APP, 'modules/update/update-resolve.js')).href);
    const latest = { latest: { tag: 'v0.5.0', prerelease: false, html_url: 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0' }, tag: 'v0.5.0' };
    const dist = {
        versions: [{ project_slug: 'ViewPDF', tag: 'v0.5.0', changelog: '# 新版说明',
            github_release_url: 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0' }],
        packages: [],
    };
    const build = { version: '0.4.5', tag: 'v0.4.5', semver: '0.4.5', prerelease: false };
    const r = resolve_update(latest, dist, build, { platform: 'windows' });
    eq('有更新时 release_url 取新版地址', r.release_url, 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0');
    eq('changelog 照常带出', r.release_notes, '# 新版说明');

    const uptodate = resolve_update(latest, dist, { version: '0.5.0', tag: 'v0.5.0', semver: '0.5.0', prerelease: false }, { platform: 'windows' });
    ok('已是最新时也给出 release_url', uptodate.release_url.startsWith('https://github.com/'));
}

/* ══════════ 2. _show_notes 执行：标题 / 内容 / 空态 / 链接 ══════════ */
console.log('\n=== 2. _show_notes 渲染 ===');
{
    const body = extractMethod(SRC, '_show_notes');
    function mkDom() {
        return {
            createElement(tag) {
                return { tagName: tag.toUpperCase(), className: '', textContent: '', href: '', target: '', rel: '',
                    children: [], appendChild(...c) { this.children.push(...c); } };
            },
        };
    }
    const i18n = { format_translate: k => ({ 'settings.releaseNotes': '更新日志', 'settings.clickToCheck': '点击查看更新内容' })[k] || k };
    const win = { i18n };
    let sanitized = null;
    const sanitize_html = (el, html) => { sanitized = html; el.appendChild({ tagName: 'RENDERED', html }); };
    const render = md => '<p>' + md + '</p>';
    const notes = { children: [], style: { display: 'none' },
        replaceChildren(...c) { this.children = c; },
        appendChild(c) { this.children.push(c); } };
    const upd = { notes };
    const show = new Function('document', 'window', 'sanitize_html', '_render_changelog', '_upd',
        'return function(result) {\n' + body + '\n};')(mkDom(), win, sanitize_html, render, upd);

    show({ release_notes: '# 说明', release_url: 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0' });
    eq('面板显示（不再整块隐藏）', notes.style.display, '');
    ok('正文直接摊在面板上（无中间容器）', (notes.children[0] || {}).tagName === 'RENDERED');
    eq('正文过 sanitize_html', sanitized, '<p># 说明</p>');
    eq('GitHub Release 链接存在',
        (notes.children[1] || {}).href, 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0');
    eq('外链新窗口打开', (notes.children[1] || {}).target, '_blank');
    eq('外链带 noopener', (notes.children[1] || {}).rel, 'noopener noreferrer');

    show({ release_notes: '', release_url: '' });
    eq('无 changelog 时面板仍显示', notes.style.display, '');
    eq('无 changelog 时给明确空态', (notes.children[0] || {}).textContent, '点击查看更新内容');
    ok('空态使用 placeholder 样式', (notes.children[0] || {}).className === 'sp-release-notes-placeholder');

    show({ release_notes: 'x', release_url: 'javascript:alert(1)' });
    eq('不可信协议不生成链接', notes.children.length, 2);

    show({ channel_empty: true });
    eq('空通道隐藏面板', notes.style.display, 'none');
    eq('空通道清空旧内容', notes.children.length, 0);
}

/* ══════════ 2b. _showUpdateResult 真跑：三个分支都进出 _show_notes ══════════ */
console.log('\n=== 2b. _showUpdateResult 分支执行 ===');
{
    const body = extractMethod(SRC, '_showUpdateResult');
    function mkEl() {
        return { className: '', textContent: '', style: { display: '' }, replaceChildren() {} };
    }
    const upd = {
        banner: mkEl(), notes: mkEl(), status: mkEl(), progress: mkEl(),
        progressBar: mkEl(), progressText: mkEl(), btnDownload: mkEl(), appInfo: mkEl(),
    };
    const ctx = {
        _upd: upd,
        _show_notes: (r) => { calls.push(r); },
        _show_build_identity: () => {},
        // 后台静默下载的就绪态由独立函数反映（见 auto-update 控制器接线）；
        // 这里只要求「有更新时也会去看一眼自动更新状态」。
        _apply_auto_update_state: (st) => { autoStates.push(st); },
        _auto_state: { phase: 'idle' },
        window: {},
        document: mkEl(),
    };
    const calls = [];
    const autoStates = [];
    const show = new Function(
        '_upd', '_show_notes', '_show_build_identity', '_apply_auto_update_state', '_auto_state',
        'window', 'document',
        'return function(result) {\n' + body + '\n};'
    )(ctx._upd, ctx._show_notes, ctx._show_build_identity,
        ctx._apply_auto_update_state, ctx._auto_state, ctx.window, ctx.document);

    show({ has_update: true, release_notes: 'n' });
    ok('有更新分支渲染更新日志', calls.length === 1);
    ok('有更新时会查询自动更新就绪态（后台已下完则按钮变安装）', autoStates.length === 1);
    show({ has_update: false, release_notes: 'n' });
    ok('已最新分支渲染更新日志', calls.length === 2);
    show({ channel_empty: true });
    ok('空通道走同一出口（清空并隐藏）', calls.length === 3);
    ok('无更新 / 空通道不查自动更新态', autoStates.length === 1);
    ok('更新日志不再被 display:none 尾巴挡掉（两处均由 _show_notes 负责）',
        !/\.notes\.style\.display = 'none'/.test(body));
}

/* ══════════ 3. 源码接线守卫 ══════════ */
console.log('\n=== 3. 源码接线 ===');
{
    const strip = t => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    const ss = strip(SRC);
    const sr = strip(RESOLVE);
    ok('sanitizer 元素名用小写（Sanitizer API 规范）',
        /CHANGELOG_ELEMENTS = \['h3', 'h4', 'p'/.test(ss));
    ok('本地 DOMParser 兜底仍用大写比对', ss.includes('new Set(CHANGELOG_ELEMENTS_UPPER)'));
    ok('两个分支都走 _show_notes', (ss.match(/_show_notes\(result\)/g) || []).length >= 2);
    // 注释剥离会把正则里的 // 也吃掉，这里改用原始源码判定
    ok('release_url 只接受 GitHub 主机', /\/\^https:\\\/\\\/github\\\.com\\\/\//i.test(SRC));
    ok('resolve_update 带出 github_release_url / html_url',
        sr.includes('version_row?.github_release_url') && sr.includes('latest?.html_url'));

    const OOBE = fs.readFileSync(path.join(APP, 'oobe.js'), 'utf8');
    const os = OOBE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/[^\n]*$/gm, '');
    ok('OOBE 的 Sanitizer 元素名也是小写（否则原生 setHTML 剥空正文）',
        /RELEASE_NOTES_ELEMENTS = \['h3'/.test(os));
    ok('OOBE 本地 DOMParser 兜底用大写集合', os.includes('new Set(RELEASE_NOTES_ELEMENTS_UPPER)'));
}

console.log('');
console.log('==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failures.length) console.log('  失败: ' + failures.join('; '));
if (fail) process.exitCode = 1;
