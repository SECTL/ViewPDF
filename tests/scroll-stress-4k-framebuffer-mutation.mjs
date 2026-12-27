/**
 * scroll-stress-4k-framebuffer-mutation.mjs
 *
 * 证明 scroll-stress-4k-framebuffer.mjs 的每条守卫都能失败。
 *
 * 做法与仓库其它变异探针一致：把探针需要的源码**复制**到 os.tmpdir() 的隔离目录，
 * 变异、运行、还原全部发生在副本里；仓库源码自始至终只读（AGENTS.md：变异泄漏
 * 在真源码上排查代价极高）。
 *
 * 用法：node tests/scroll-stress-4k-framebuffer-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/scroll-stress-4k-framebuffer.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scroll4k-mut-'));

// 只复制探针真正读取的文件（都是仓库当前内容）。
const COPY = [
    'src/modules/pdf/reader',
    'src/modules/pdf/document_reader.js',
    'src/modules/canvas/resolution-controller.js',
    'src/modules/canvas/tile-renderer.js',
    'tests/_reader-source.mjs',
    HARNESS,
];
for (const rel of COPY) {
    const from = path.join(ROOT, rel);
    const to = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
}

const read = (rel) => fs.readFileSync(path.join(tmpDir, rel), 'utf8');
const write = (rel, text) => fs.writeFileSync(path.join(tmpDir, rel), text, 'utf8');

const M = [
    {
        label: '显示画布池字节淘汰不进冷备也不归还（只丢引用）',
        file: 'src/modules/pdf/reader/cache.js',
        // 4K 整页超过热池上限，新的「单块超上限直接交冷备」判据不会再让它入池，
        // 字节淘汰因此不再发生。为了让「淘汰必须交冷备/显式归还」仍然可证：
        // 先禁用该判据把整页放回热池，再丢掉淘汰时的冷备归还。
        edits: [
            {
                from: '        if (bytes > max_bytes) {\n            this._spill_display_canvas(c);\n            return;\n        }',
                to: '',
            },
            { from: '            this._spill_display_canvas(victim);', to: '' },
        ],
        expect: '没有任何结构持有的游离画布',
    },
    {
        label: '显示画布池数量上限淘汰不进冷备',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            this._spill_display_canvas(min);',
        to: '',
        expect: '数量上限淘汰的画布进入冷备',
    },
    {
        label: '显示画布池字节记账漏记',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        this._display_canvas_pool_bytes += bytes;',
        to: '        this._display_canvas_pool_bytes += 0;',
        expect: '显示池字节记账 == 池内容',
    },
    {
        label: '临时画布池不受字节预算约束',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (bytes > 0 && this._canvas_pool.length < max_count\n            && pooled + bytes <= max_bytes) {',
        to: '        if (bytes > 0) {',
        expect: '临时画布池 ≤ 档位字节预算',
    },
    {
        label: 'L2 编码源上限与 L2 预算脱钩（4K 整页照样编码）',
        file: 'src/modules/pdf/reader/cache.js',
        // 2026-12-27 锚点跟随源码演化：GPU 退出根因修复把 sourceCap 改成 let 并在
        // 其后追加「低内存设备（RAM≤8GB）再夹 16MB 编码源」块（见 cache.js
        // _bitmap_l2_capture）。不变式不变——源上限仍与 _bitmap_l2_max_bytes 取小，
        // 本变异依旧把它脱钩成裸常量；夹块在探针环境是 no-op（harness 无
        // __gpuTotalRamMB 镜像 → ramMB=0），不影响「脱钩后守卫变红」的可证性。
        from: '        let sourceCap = this._bitmap_l2_max_bytes > 0\n'
            + '            ? Math.min(BITMAP_L2_MAX_SOURCE_BYTES, this._bitmap_l2_max_bytes)\n'
            + '            : BITMAP_L2_MAX_SOURCE_BYTES;',
        to: '        let sourceCap = BITMAP_L2_MAX_SOURCE_BYTES;',
        expect: '4K 整页超过 L2 预算：不建编码画布',
    },
    {
        label: '解码并发不按字节封顶（多页整页位图同时解码）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            if (decodingBytes > 0 &&\n                decodingBytes + decodedBytes > (this._bitmap_l2_max_bytes || 0)) return false;',
        to: '            if (false) return false;',
        expect: '解码位图峰值不超过 max(一页, L2 预算)',
    },
    {
        label: '跨页滑行期不暂停 L2 编码（滑行中持续 encode）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (this._dr_cache_paused?.() === true || this._dr_flip_anim_timer !== null) return;',
        to: '',
        expect: '惯性期同样不发起 L2 编码（按 motion 判定）',
    },
    {
        label: 'L2 解码位图又写进 L1（双份常驻）',
        file: 'src/modules/pdf/reader/cache.js',
        from: 'entry.css_w, entry.dpr, my_seq, is_prerender, false, false);',
        to: 'entry.css_w, entry.dpr, my_seq, is_prerender, true, false);',
        expect: '解码出来的位图不会再被写进 L1',
    },
    {
        label: 'L2 解码位图用完不释放',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            if (bm) { try { bm.close?.(); } catch (_) {} }',
        to: '',
        expect: '停稳后没有遗留的解码位图',
    },
    {
        label: 'L2 不按字节预算淘汰',
        file: 'src/modules/pdf/reader/cache.js',
        // 新的 _bitmap_l2_evict 是「一次收集 + 排序 + 按序删除」：首行的提前返回
        // 就是唯一的预算判据（循环里的 break 只是同条件的二次检查）。
        from: '        if (this._bitmap_l2_bytes <= this._bitmap_l2_max_bytes) return;',
        to: '        if (true) return;',
        expect: 'L2 ≤ 预算',
    },
    {
        label: '挂起提交总账不把 flush 快照算进去',
        file: 'src/modules/pdf/reader/render.js',
        from: 'let bytes = this._dr_flush_held_bytes || 0;',
        to: 'let bytes = 0;',
        expect: '快照计入总账',
    },
    {
        label: '亚 1x 位图也进 L2（4K 下白编码半页）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '        if (!(entry.dpr >= 1)) return;',
        to: '        if (false) return;',
        expect: '亚 1x 位图不进 L2',
    },
    {
        label: '空瓦片也分配画布（4K 整网格 78.3MiB 常驻）',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '        if (!hasContent) {',
        to: '        if (false) {',
        expect: '瓦片层峰值 ≤ 一页的 1/20',
    },
    {
        label: '显示画布池按先进先出淘汰（预算内丢掉最大的那块）',
        file: 'src/modules/pdf/reader/cache.js',
        from: '            for (let i = 1; i < this._display_canvas_pool.length; i++) {',
        to: '            for (let i = 1; i < 0; i++) {',
        expect: '预算内按面积淘汰最小者',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = read(m.file);
    const edits = m.edits || [{ from: m.from, to: m.to }];
    let mutated = orig;
    let anchorFail = null;
    for (const e of edits) {
        const hits = mutated.split(e.from).length - 1;
        if (hits !== 1) { anchorFail = '锚点出现 ' + hits + ' 次'; break; }
        mutated = mutated.replace(e.from, e.to);
    }
    if (anchorFail) { fail++; console.log('FAIL  [' + m.label + '] ' + anchorFail); continue; }
    if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    write(m.file, mutated);
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 300000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some((l) => l.includes('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else {
        fail++;
        console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）');
        // 留下现场：崩溃与“断言没红”看起来一样，堆栈是唯一区分手段。
        console.log(out.split('\n').filter((l) => /FAIL|Error|at /.test(l)).slice(-12).join('\n'));
    }
    write(m.file, orig);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
