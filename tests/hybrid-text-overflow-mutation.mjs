// 断言 hybrid-text-overflow.mjs 的每条守卫都能被对应变异触发。
// 变异只在 os.tmpdir() 的源码副本上发生，仓库源码自始至终只读
// （见 AGENTS.md「变异测试的副作用」）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/hybrid-text-overflow.mjs';
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-overflow-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.cpSync('src', path.join(tmpDir, 'src'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));

const P = 'src/modules/pdf/hybrid/pipeline.js';
const M = [
    {
        label: '去掉同尺寸在途构建的合并',
        expect: '同尺寸重复调用不重启在途构建',
        from: '            if (pending && pending.css_w === css_w && pending.rot === rot && pending.el === el) {\n                return false; // 同参数构建已在途：合并，不叠第二个容器\n            }',
        to: '            /* no coalescing */',
    },
    {
        label: 'release 不回收在途构建的容器',
        expect: 'release 同步摘掉在途构建的容器',
        from: '        if (pending) this._cleanup(pending.container, pending.layer);',
        to: '        /* pending leaked */',
    },
    {
        label: '去掉几何上限判定',
        expect: '退化页不建文字层（viewport 超限）',
        from: '            if (!_layer_viewport_ok(viewport)) { this._settle(page_data, token); return false; }',
        to: '            /* unlimited geometry */',
    },
    {
        label: '单边上限放大到无效',
        expect: '超高页不建文字层（单边超限）',
        from: 'const MAX_TEXT_LAYER_PX = 16384;',
        to: 'const MAX_TEXT_LAYER_PX = 1e9;',
    },
    {
        label: '异常向外抛（中止旧栅格路径）',
        expect: '依赖抛错时 render 不 reject（隔离）',
        from: '        } catch (_) {\n            this._cleanup(container, layer);\n            this._settle(page_data, token);\n            return false;\n        }',
        to: '        } catch (e) {\n            this._cleanup(container, layer);\n            this._settle(page_data, token);\n            throw e;\n        }',
    },
    {
        label: '在途容器不登记（release 摘不掉）',
        expect: 'release 同步摘掉在途构建的容器',
        from: '            token.container = container;',
        to: '            /* token does not track container */',
    },
    {
        label: '管线申请整页大画布',
        expect: '文字层不申请整页画布',
        from: '            const css_w = d.css_width(page_data);',
        to: '            const css_w = d.css_width(page_data);\n            d.acquire_canvas?.(css_w, css_w);',
    },
    {
        label: 'span 上限放宽',
        expect: '密集页在建 span 之前中止',
        from: 'const MAX_TEXT_DIVS = 4000;',
        to: 'const MAX_TEXT_DIVS = 100000;',
    },
    {
        label: '字符上限放大到无效（单个超长 item 放行）',
        expect: '超长文本页不建文字层',
        from: 'const MAX_TEXT_CHARS = 500000;',
        to: 'const MAX_TEXT_CHARS = Number.MAX_SAFE_INTEGER;',
    },
    {
        label: '文本流读失败不取消（流常驻内存）',
        expect: '读失败：取消底层文本流',
        from: '        try { await reader.cancel(); } catch (_) {}\n        throw err;',
        to: '        throw err;',
    },
    {
        label: '提交前不复核实际 span 数',
        expect: '实际 span 超限：不提交选择层',
        from: '            if ((layer.textDivs?.length || 0) > MAX_TEXT_DIVS) {',
        to: '            if (false) {',
    },
    {
        label: 'release 不松开 span 引用',
        expect: '切标签后：TextLayer 的 span 引用被松开',
        from: '        try { if (Array.isArray(layer?.textDivs)) layer.textDivs.length = 0; } catch (_) {}',
        to: '        /* spans kept */',
    },
    {
        label: '尺寸变化不释放旧层',
        expect: '尺寸变化后旧容器已移除',
        from: '            if (st || pending) this.release(page_data);',
        to: '            /* keep stale layer */',
    },
    {
        label: 'alive 不检查开关（关闭后在途仍提交）',
        expect: '关闭开关且无人再 render',
        from: '            const alive = () => page_data.__hybrid_pending === token &&\n                d.enabled() && d.is_open() && d.page_element(page_data) === el;',
        to: '            const alive = () => page_data.__hybrid_pending === token &&\n                d.is_open() && d.page_element(page_data) === el;',
    },
    {
        label: '每页重新取模块表（不缓存）',
        expect: '同一管线两次建层只取一次模块表',
        from: '            if (!this._mod) this._mod = await d.modules();\n            const mod = this._mod;',
        to: '            const mod = await d.modules();',
    },
    {
        label: '缓存失败的模块表（一次失败永久禁用）',
        expect: '模块表失败不缓存：第二次重试并成功',
        from: '            if (!this._mod) this._mod = await d.modules();\n            const mod = this._mod;',
        to: '            this._mod = this._mod || d.modules();\n            const mod = await this._mod;',
    },
];

// 基线：未变异的副本必须全绿，否则下面的「变红」没有意义。
execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8' });

let pass = 0, fail = 0;
for (const m of M) {
    const full = path.join(tmpDir, P);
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
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log(`\n==== ${pass} passed, ${fail} failed ====`);
if (fail) process.exitCode = 1;
