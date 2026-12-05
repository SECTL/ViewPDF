// 断言 update-release-notes.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/update-release-notes.mjs';
const FILES = ['src/modules/settings/settings.js', 'src/modules/update/update-resolve.js'];
const ORIG = {};
for (const f of FILES) ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'urn-mut-'));
// 整个 src/ 复制过去：harness 用 VP_APP_SRC 指向副本，模块间 import 才能解析
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));

const M = [
    {
        label: '有更新分支不再渲染更新日志',
        file: 'src/modules/settings/settings.js',
        expect: '有更新分支渲染更新日志',
        from: "        if (result.has_update) {\n            _upd.banner.style.display = 'none';\n            _show_notes(result);",
        to: "        if (result.has_update) {\n            _upd.banner.style.display = 'none';",
    },
    {
        label: '无 changelog 时整块 display:none（回到「看起来像加载失败」）',
        file: 'src/modules/settings/settings.js',
        expect: '无 changelog 时面板仍显示',
        from: "        if (!result || result.channel_empty) {\n            notes.replaceChildren();\n            notes.style.display = 'none';\n            return;\n        }",
        to: "        if (!result || result.channel_empty || !result.release_notes) {\n            notes.replaceChildren();\n            notes.style.display = 'none';\n            return;\n        }",
    },
    {
        label: '正文不再摊进面板（套容器或整块丢失）',
        file: 'src/modules/settings/settings.js',
        expect: '正文直接摊在面板上（无中间容器）',
        from: "            sanitize_html(notes, _render_changelog(result.release_notes));",
        to: "            { const c = document.createElement('div'); sanitize_html(c, _render_changelog(result.release_notes)); notes.replaceChildren(c); }",
    },
    {
        label: '丢掉 GitHub Release 链接',
        file: 'src/modules/settings/settings.js',
        expect: 'GitHub Release 链接存在',
        from: "            notes.appendChild(link);",
        to: "            void link;",
    },
    {
        label: '链接不再校验主机（可被远端内容塞任意协议）',
        file: 'src/modules/settings/settings.js',
        expect: '不可信协议不生成链接',
        from: '        if (/^https:\\/\\/github\\.com\\//i.test(url)) {',
        to: '        if (true) {',
    },
    {
        label: 'resolve_update 不再透出 github_release_url',
        file: 'src/modules/update/update-resolve.js',
        expect: 'resolve_update 带出 github_release_url / html_url',
        from: '    release_url: (version_row?.github_release_url || current_row?.github_release_url ||',
        to: '    release_url: (current_row?.github_release_url ||',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const src = ORIG[m.file];
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    let mutated = src.replace(m.from, m.to);
    if (mutated === ORIG[m.file]) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    for (const f of FILES) fs.writeFileSync(path.join(tmpDir, f), f === m.file ? mutated : ORIG[f], 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000,
        env: { ...process.env, VP_APP_SRC: path.join(tmpDir, 'src') } }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    for (const f of FILES) fs.writeFileSync(path.join(tmpDir, f), ORIG[f], 'utf8');
    void mutated;
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;