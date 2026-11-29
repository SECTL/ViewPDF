// 断言 experimental-text-layer.mjs 的守卫都能被对应变异触发（新分层架构）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/experimental-text-layer.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-mut-'));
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
        from: '"experimentalTextLayer": false,',
        to: '"experimentalTextLayer": true,',
    },
    {
        label: 'main.js 不再同步全局值',
        expect: 'main.js 同步全局值',
        file: 'src/main.js',
        from: 'window.__experimentalTextLayer = settings.experimentalTextLayer === true;',
        to: 'void settings.experimentalTextLayer;',
    },
    {
        label: 'init.js 不再回放',
        expect: 'init.js 启动回放',
        file: 'src/init.js',
        from: 'window.__experimentalTextLayer = settings.experimentalTextLayer === true;',
        to: 'void settings.experimentalTextLayer;',
    },
    {
        label: '设置面板删掉开关',
        expect: '设置面板有手动开关',
        file: 'src/modules/settings/settings-panel.js',
        from: 'id="experimentalTextLayerToggle"',
        to: 'id="unusedToggle"',
    },
    {
        label: '回显改用 truthiness',
        expect: '回显用 === true',
        file: 'src/modules/settings/settings.js',
        from: 'experimentalTextLayerToggle.checked = settings.experimentalTextLayer === true;',
        to: 'experimentalTextLayerToggle.checked = !!settings.experimentalTextLayer;',
    },
    {
        label: '保存不写该 key',
        expect: '保存同一 key',
        file: 'src/modules/settings/settings.js',
        from: 'settings_save_all_local({ experimentalTextLayer: experimentalTextLayerToggle.checked });',
        to: 'settings_save_all_local({});',
    },
    {
        label: '抑制判据改回带引号家族名（ctx.font 匹配失败）',
        expect: '抑制判据用裸家族名（ctx.font 里的名字不带引号）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: 'result.push(bare(family));',
        to: 'result.push(quoted(family));',
    },
    {
        label: '占位渲染不再交给旧路径',
        expect: '占位渲染完全交给旧路径',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        if (flags.is_placeholder) return false;',
        to: '        /* placeholder handled */',
    },
    {
        label: '预渲染也栅格化背景 canvas',
        expect: '预渲染不栅格化背景 canvas',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: "            if (verdict.kind === 'mixed' && !flags.is_prerender) {",
        to: "            if (verdict.kind === 'mixed') {",
    },
    {
        label: '完全相同的扫描也强制 update',
        expect: '完全相同的扫描不调用 layer.update',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            if (st.css_w === css_w && st.rot === rot && !needsCanvas) {',
        to: '            if (false && st.css_w === css_w && st.rot === rot && !needsCanvas) {',
    },
    {
        label: 'ctx 判定不做缓存（每字形都遍历家族）',
        expect: '同一字体字符串只判定一次（不是每个字形）',
        file: 'src/modules/pdf/hybrid/ctx-suppress.js',
        from: '        if (cache.has(font)) return cache.get(font);',
        to: '        /* no cache lookup */',
    },
    {
        label: 'FontFaceSet 改回每 span 遍历',
        expect: 'FontFaceSet 只遍历一次（原实现每 span 一次）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        const registered = this._registered_font_families();',
        to: '        const registered = new Set(); for (let i = 0; i < divs.length; i++) { for (const f of this._registered_font_families()) registered.add(f); }',
    },
    {
        label: '尺寸变化不再原地更新（整层重建）',
        expect: '复用同一个 TextLayer 实例（不重建 span）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            if (await this._update(page_index, page_data, st, css_w, rot)) return true;',
        to: '            if (false && await this._update(page_index, page_data, st, css_w, rot)) return true;',
    },
    {
        label: '原地更新不再调用 layer.update()',
        expect: 'layer.update() 被调用',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            if (typeof st.layer?.update === \'function\') st.layer.update({ viewport });',
        to: '            /* no layer update */',
    },
    {
        label: 'ctx 抑制不区分字体（Type3 也被吞）',
        expect: '无 FontFace 的字形透传给 canvas',
        file: 'src/modules/pdf/hybrid/ctx-suppress.js',
        from: '        if (decide(ctx.font)) { calls.suppressed++; return; }',
        to: '        calls.suppressed++; return;',
    },
    {
        label: 'ctx 完全不抑制文字',
        expect: 'fillText + strokeText 共 2 次被抑制',
        file: 'src/modules/pdf/hybrid/ctx-suppress.js',
        from: '        if (decide(ctx.font)) { calls.suppressed++; return; }',
        to: '        if (false) { calls.suppressed++; return; }',
    },
    {
        label: 'restore 不恢复原型方法',
        expect: 'restore 后原型方法恢复',
        file: 'src/modules/pdf/hybrid/ctx-suppress.js',
        from: '            try { delete ctx.fillText; } catch (_) {}',
        to: '            /* keep override */',
    },
    // 注：禁表与「不在文字白名单即非文字」是双重保险，单独删禁表项不会改变
    // 判定结果，因此这里不做无效变异。
    {
        label: '未知 opcode 被当作文字',
        expect: '未知 opcode 保守非文字',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '                    if (!name || NON_TEXT_OPS.has(name) || !TEXT_OPS.has(name)) hasNonText = true;',
        to: '                    if (!name || NON_TEXT_OPS.has(name)) hasNonText = true;',
    },
    {
        label: '判定结果不缓存',
        expect: '同页判定缓存，只解析一次',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        if (page.__hybridClassify) return page.__hybridClassify;',
        to: '        /* no classify cache */',
    },
    {
        label: '热路径失效',
        expect: '热路径在独立管线里（不在旧 reader 里）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            if (st.css_w === css_w && st.rot === rot && !needsCanvas) {',
        to: '            if (false && st.css_w !== css_w && st.rot === rot && !needsCanvas) {',
    },
    {
        label: '混排页不再申请背景 canvas',
        expect: '混排页申请 1 块背景 canvas',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: "            if (verdict.kind === 'mixed' && !flags.is_prerender) {",
        to: "            if (false && verdict.kind === 'mixed' && !flags.is_prerender) {",
    },
    {
        label: '释放时归还 canvas 被去掉',
        expect: '释放时归还 canvas',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '            try { this.deps.release_canvas(st.bgCanvas); } catch (_) {}',
        to: '            /* leak */',
    },
    {
        label: '纯图页也被新管线接管',
        expect: '扫描/纯图页交回旧栅格路径',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: "            if (verdict.kind === 'raster') return false;",
        to: "            /* always handle */",
    },
    {
        label: '旧渲染路径删掉总入口',
        expect: 'document_reader.js 中 hybrid 总入口出现 1 次',
        file: 'src/modules/pdf/document_reader.js',
        from: '        if (await this._hybrid?.render(page_index, page_data, {\n            is_prerender, is_placeholder,\n        })) return;',
        to: '        /* dispatch removed */',
    },
    {
        label: '卸载页不再调用 release',
        expect: '卸载页只调用一行 release',
        file: 'src/modules/pdf/document_reader.js',
        from: '        this._hybrid?.release(page_data);',
        to: '        /* no release */',
    },
    {
        label: '关闭文档不再调用 close',
        expect: '关闭文档只调用一行 close',
        file: 'src/modules/pdf/document_reader.js',
        from: '        this._hybrid?.close();',
        to: '        /* no close */',
    },
    {
        label: '背景 canvas 层样式丢失',
        expect: '背景 canvas 层样式存在',
        file: 'src/styles.css',
        from: '.doc-reader-hybrid-bg {\n    position: absolute;',
        to: '.doc-reader-hybrid-bg-unused {\n    position: absolute;',
    },
    {
        label: '某语言缺失 key',
        expect: 'fr-FR.json 标签与提示齐全',
        file: 'src/locales/fr-FR.json',
        from: '    "experimentalTextLayer": "Expérimental : rendu direct du texte",',
        to: '    "unusedKey": "x",',
    },
    {
        label: '标签不再标注实验性',
        expect: 'en-US.json 标签与提示齐全',
        file: 'src/locales/en-US.json',
        from: '"experimentalTextLayer": "Experimental: direct text rendering"',
        to: '"experimentalTextLayer": "Direct text rendering"',
    },
    // 以下六条对应"新机制污染旧路径"的隔离契约
    {
        label: '文字层改回旧类名（会被旧路径清理误删）',
        expect: '文字层用独立类名',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: "            container.className = 'doc-reader-hybrid-text';",
        to: "            container.className = 'doc-reader-text-layer';",
    },
    {
        label: '接管页面不再打 hybrid-active 标记',
        expect: '页面被打上 hybrid-active 标记',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: "            el.classList.add('hybrid-active');",
        to: '            /* no marker */',
    },
    {
        label: '关闭开关不再拆层清守卫（旧路径空白页）',
        expect: '关闭后 css_width 守卫清零',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        if (!d.enabled()) { this._yield(page_data); return false; }',
        to: '        if (!d.enabled()) return false;',
    },
    {
        label: '池化画布不复原 className（旧路径找不到画布，重插白底）',
        expect: '池化画布取用时复原成老画布身份',
        file: 'src/modules/pdf/document_reader.js',
        from: "                c.className = 'doc-reader-pdf-canvas';\n                c.style.background = '';",
        to: '                /* pooled as-is */',
    },
    {
        label: '关文档时先清空池再 close（hybrid 画布残留）',
        expect: '关文档先 close 混合管线再清空画布池',
        file: 'src/modules/pdf/document_reader.js',
        from: "        this._hybrid?.close();\n\n        // 释放 canvas 池",
        to: "        // 释放 canvas 池",
    },
    {
        label: '并发 build 不去重（插两套图层）',
        expect: '并发只建一个文字层容器',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: '        if (inflight) return inflight;',
        to: '        /* no dedupe */',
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
