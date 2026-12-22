// 断言 experimental-text-layer.mjs 的守卫都能被对应变异触发（透明选择层架构）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/experimental-text-layer.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src-tauri', 'src'), { recursive: true });
fs.cpSync('src-tauri/src/lib.rs', path.join(tmpDir, 'src-tauri/src/lib.rs'));

const P = 'src/modules/pdf/hybrid/pipeline.js';
const R = 'src/modules/pdf/document_reader.js';
const C = 'src/styles.css';
// 阅读器源码已拆分：临时树里删掉 reader 目录，只留拼接后的 document_reader.js，
// harness 从 cwd 读到的就是这份（变异 R 时也只改它）。
fs.rmSync(path.join(tmpDir, 'src/modules/pdf/reader'), { recursive: true, force: true });
fs.writeFileSync(path.join(tmpDir, R), read_reader_source(), 'utf8');
const M = [
    {
        label: '管线改为接管视觉（return true）',
        expect: 'render 恒返回 false',
        file: P,
        from: '            return false; // ← 视觉完全交给旧栅格路径',
        to: '            return true;',
    },
    {
        label: '选择层改回旧类名（被旧路径清理误删）',
        expect: '文字层类名独立',
        file: P,
        from: "            container.className = 'doc-reader-hybrid-text';",
        to: "            container.className = 'doc-reader-text-layer';",
    },
    {
        label: '去掉幂等检查（重复建层）',
        expect: '重复 render 复用同一容器',
        file: P,
        from: '            if (st?.container?.parentNode === el && st.css_w === css_w && st.rot === rot) {\n                return false;\n            }',
        to: '            /* no idempotence */',
    },
    {
        label: '尺寸变化不重建（坐标错位）',
        expect: '旧容器已移除',
        file: P,
        from: '            if (st || pending) this.release(page_data);',
        to: '            /* keep stale layer */',
    },
    {
        label: '预渲染也建文字层（DOM 堆积）',
        expect: '离屏预渲染不建层',
        file: P,
        from: '        if (flags.is_prerender) return false;',
        to: '        /* prerender builds layer */',
    },
    {
        label: '隐藏页不拆层（span 常驻 DOM）',
        expect: '隐藏后拆层',
        file: P,
        from: '    on_hidden(page_data) { this.release(page_data); }',
        to: '    on_hidden(page_data) { /* keep */ }',
    },
    {
        label: 'span 上限放宽回去',
        expect: 'span 上限收紧到 4000',
        file: P,
        from: 'const MAX_TEXT_DIVS = 4000;',
        to: 'const MAX_TEXT_DIVS = 100000;',
    },
    {
        label: '关闭开关不拆层',
        expect: '关闭开关后拆除选择层',
        file: P,
        from: '        if (!page_data?.__hybrid && !page_data?.__hybrid_pending) return;\n        this.release(page_data);',
        to: '        if (!page_data?.__hybrid && !page_data?.__hybrid_pending) return;',
    },
    {
        label: 'release 不拆层',
        expect: 'release 后容器已从 DOM 移除',
        file: P,
        from: '        if (!st) return;\n        this._cleanup(st.container, st.layer);\n        page_data.__hybrid = null;',
        to: '        if (!st) return;\n        page_data.__hybrid = null;',
    },
    {
        label: 'release 不松开 span 引用',
        expect: 'release 松开 TextLayer 的 span 引用',
        file: P,
        from: '        try { if (Array.isArray(layer?.textDivs)) layer.textDivs.length = 0; } catch (_) {}',
        to: '        /* spans kept */',
    },
    {
        label: '占位渲染也建层',
        expect: '占位渲染不建层',
        file: P,
        from: '        if (flags.is_placeholder) return false;',
        to: '        /* placeholder handled */',
    },
    {
        label: '总入口改回 await（慢文字层串行拖住栅格）',
        expect: '慢文字层未完成时栅格已开始',
        file: R,
        from: '        const hybrid_task = this._hybrid?.render(page_index, page_data, {\n            is_prerender, is_placeholder,\n        });\n        hybrid_task?.catch?.(() => {});',
        to: '        if (await this._hybrid?.render(page_index, page_data, {\n            is_prerender, is_placeholder,\n        })) return;',
    },
    {
        label: '总入口从旧 reader 删除',
        expect: 'document_reader.js 中 hybrid 总入口出现 1 次',
        file: R,
        from: '        const hybrid_task = this._hybrid?.render(page_index, page_data, {\n            is_prerender, is_placeholder,\n        });\n        hybrid_task?.catch?.(() => {});',
        to: '        /* dispatch removed */',
    },
    {
        label: '去掉文字层 promise 的 catch 兜底',
        expect: '文字层拒绝被 catch 兜住',
        file: R,
        from: '        hybrid_task?.catch?.(() => {});',
        to: '',
    },
    {
        label: 'release 不清在途构建的容器',
        expect: '切标签后在途容器立即移除',
        file: P,
        from: '        if (pending) this._cleanup(pending.container, pending.layer);',
        to: '        /* pending kept */',
    },
    {
        label: '池化画布不复原 className',
        expect: '池化画布取用时复原成老画布身份',
        file: R,
        from: "                c.className = 'doc-reader-pdf-canvas';\n                c.style.background = '';",
        to: '                /* pooled as-is */',
    },
    {
        label: '关文档时先清空池再 close',
        expect: '关文档先 close 再清池',
        file: R,
        from: "        this._hybrid?.close();\n\n        // 释放 canvas 池",
        to: "        // 释放 canvas 池",
    },
    {
        label: 'CSS 文字层改回可见（重影）',
        expect: '选择层 span 透明',
        file: C,
        from: '.doc-reader-hybrid-text span,\n.doc-reader-hybrid-text br {\n    color: transparent;',
        to: '.doc-reader-hybrid-text span,\n.doc-reader-hybrid-text br {\n    color: #000;',
    },
    {
        label: 'CSS 重新隐藏老画布（视觉丢失）',
        expect: '不再隐藏老画布',
        file: C,
        from: '/* pdf.js 6.5.438 的 TextLayer CSS 契约（实验性：透明文字选择层）。',
        to: '.doc-reader-page.hybrid-active .doc-reader-pdf-canvas { visibility: hidden; }\n/* pdf.js 6.5.438 的 TextLayer CSS 契约（实验性：透明文字选择层）。',
    },
    {
        label: 'CSS 禁止文本选择（功能失效）',
        expect: '选择层文本可选中',
        file: C,
        from: '    /* 全局规则已禁用所有文本选择（含这一层），无需在此重复声明。 */',
        to: '    /* 全局规则已禁用所有文本选择（含这一层），无需在此重复声明。 */\n.doc-reader-hybrid-text span { user-select: none; }',
    },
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
        label: '某语言缺失 key',
        expect: 'fr-FR.json 标签与提示齐全',
        file: 'src/locales/fr-FR.json',
        from: '    "experimentalTextLayerHint":',
        to: '    "unusedKey":',
    },
    {
        label: '标签又被标注实验性',
        expect: '标签不再标注实验性',
        file: 'src/modules/settings/settings-panel.js',
        from: '<span data-i18n="settings.experimentalTextLayer">纯文字页直排</span>',
        to: '<span data-i18n="settings.experimentalTextLayer">纯文字页直排</span><span class="sp-exp-badge">实验性</span>',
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
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8' });
    } catch (e) {
        out = String(e.stdout || '') + String(e.stderr || '');
    }
    fs.writeFileSync(full, orig, 'utf8');
    const tripped = out.includes('FAIL  ' + m.expect);
    if (tripped) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log(`FAIL  [${m.label}] 没抓到（预期 ${m.expect}）`); }
}
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
