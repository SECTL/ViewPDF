// 断言 sidebar-thumb-perf-probe.mjs 的每条守卫都能被对应变异触发。
// 严格照仓库惯例：把变异后的**源码副本**写到 os.tmpdir()，仓库源码自始至终只读。
// 被测 harness 通过 READER_SRC 环境变量读那份副本（见 _reader-source.mjs）；
// 它同时读取的 CSS 也一并复制到沙箱，保证变异只发生在阅读器源码上。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/sidebar-thumb-perf-probe.mjs';
const ORIG = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stp-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'themes'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
fs.copyFileSync('src/styles.css', path.join(tmpDir, 'src', 'styles.css'));
fs.copyFileSync('src/themes/theme.css', path.join(tmpDir, 'src', 'themes', 'theme.css'));
const mutated_file = path.join(tmpDir, 'reader-mutated.js');

const M = [
    {
        label: '二级缓存预算判断被短路（永不保留）',
        expect: '加权工作量 ≤ 基线的 50%',
        from: '        if (!(arch.max_bytes > 0) || bytes > arch.max_bytes) {\n            this._sidebar_revoke_thumb_url(url);\n            return false;\n        }',
        to: '        if (true) {\n            this._sidebar_revoke_thumb_url(url);\n            return false;\n        }',
    },
    {
        label: '二级缓存取回永远未命中',
        expect: '加权工作量 ≤ 基线的 50%',
        from: '        const hit = arch.entries.get(page_index);\n        if (!hit) return null;',
        to: '        const hit = arch.entries.get(page_index);\n        if (!hit || true) return null;',
    },
    {
        label: '取回后不放回 LRU（下次又未命中）',
        expect: '加权工作量 ≤ 基线的 50%',
        from: '        arch.bytes -= hit.bytes;\n        this._sidebar_thumbnail_cache.set(page_index, hit.url);\n        this._sidebar_thumbnail_cache_evict();',
        to: '        arch.bytes -= hit.bytes;\n        this._sidebar_thumbnail_cache_evict();',
    },
    {
        label: 'LRU 驱逐仍直接撤销（不进二级缓存）',
        expect: '加权工作量 ≤ 基线的 50%',
        from: '            if (!this._sidebar_thumb_archive_put(oldest_key, blob_url)) {\n                this._sidebar_reset_thumb_for_reload(oldest_key);\n            }',
        to: '            this._sidebar_revoke_thumb_url(blob_url);\n            this._sidebar_reset_thumb_for_reload(oldest_key);',
    },
    {
        label: '二级缓存不按预算淘汰',
        expect: '按字节预算驱逐最旧条目',
        from: '        while (arch.entries.size > arch.max_entries || arch.bytes > arch.max_bytes) {',
        to: '        while (false) {',
    },
    {
        label: '释放时漏掉二级缓存的 URL',
        expect: '优化后：释放后所有 blob URL 都被撤销',
        from: '        const arch = this._sidebar_thumb_archive_store;\n        if (arch) {\n            for (const hit of arch.entries.values()) {\n                if (hit.url && hit.url.startsWith(\'blob:\')) URL.revokeObjectURL(hit.url);\n            }\n            arch.entries.clear();',
        to: '        const arch = this._sidebar_thumb_archive_store;\n        if (arch) {\n            arch.entries.clear();',
    },
    {
        label: '入队口不再查二级缓存',
        expect: '入队口：二级缓存命中直接回贴，不再排队',
        from: '        const archived = this._sidebar_thumb_archive_take?.(page_index);\n        if (archived) {\n            this._set_sidebar_thumbnail_src?.(img, page_index, archived);\n            img.closest?.(\'.dr-page-sidebar-item\')?.setAttribute(\'data-thumb_src\', \'1\');\n            return;\n        }\n',
        to: '',
    },
    {
        label: '预取不跳过已编码的页',
        expect: '预取跳过二级缓存里已有的页',
        from: '                if (this._sidebar_thumb_archive_has?.(i)) continue;\n',
        to: '',
    },
    {
        label: '高清档退回固定 2x（高分屏又不达标）',
        expect: '显示 DPR=3：高清档 backing = 显示宽 × 3',
        from: '            const display = rc && typeof rc.display_dpr === \'function\' ? rc.display_dpr() : 1;\n            return Math.min(SIDEBAR_THUMB_HD_MAX_DPR,\n                Math.max(SIDEBAR_THUMB_HD_MIN_DPR, Number(display) || 1));',
        to: '            return 2;',
    },
    {
        label: '高清档丢掉 2x 下限（DPR=1 时反而变糊）',
        expect: 'DPR=1 时仍是 2x 超采样',
        from: 'const SIDEBAR_THUMB_HD_MIN_DPR = 2;',
        to: 'const SIDEBAR_THUMB_HD_MIN_DPR = 1;',
    },
    {
        label: '普通档也被高清化（改动外溢）',
        expect: '普通档保持 1x',
        from: '        return rc && rc.calc_ui_dpr ? rc.calc_ui_dpr(1, 1) : 1;',
        to: '        return 2;',
    },
    {
        label: '复用路径下采样质量降回 low',
        expect: '复用路径：平滑开启且质量 high',
        from: '        ctx.imageSmoothingQuality = \'high\';\n        ctx.fillStyle = \'#fff\';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径',
        to: '        ctx.imageSmoothingQuality = \'low\';\n        ctx.fillStyle = \'#fff\';\n        ctx.fillRect(0, 0, canvas_w, canvas_h);\n        // 与渲染路径同一口径',
    },
    {
        label: '装入框从 min 改成 max（裁切/越界）',
        expect: '高清档：源比例不一致时装入框不越界',
        from: '        const fit = Math.min(canvas_w / bitmap.width, canvas_h / bitmap.height);',
        to: '        const fit = Math.max(canvas_w / bitmap.width, canvas_h / bitmap.height);',
    },
    {
        label: '编码出口漏记字节（预算账本失真）',
        expect: '每个编码出口都记了真实字节',
        from: '        const url = URL.createObjectURL(blob);\n        // 字节账本：二级缓存按字节设预算，编码产物的真实大小只有这里知道\n        (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);',
        to: '        const url = URL.createObjectURL(blob);',
    },
    {
        label: 'URL 仍有效却复位条目（白清已解码缩略图）',
        expect: 'URL 留在二级缓存里时条目不复位',
        from: '            if (!this._sidebar_thumb_archive_put(oldest_key, blob_url)) {\n                this._sidebar_reset_thumb_for_reload(oldest_key);\n            }',
        to: '            this._sidebar_thumb_archive_put(oldest_key, blob_url);\n            this._sidebar_reset_thumb_for_reload(oldest_key);',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    fs.writeFileSync(mutated_file, mutated, 'utf8');
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], {
            cwd: tmpDir, encoding: 'utf8', timeout: 120000,
            env: { ...process.env, READER_SRC: mutated_file },
        });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
