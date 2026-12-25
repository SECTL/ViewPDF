/**
 * framebuffer-stress-8k-reader-mutation.mjs
 *
 * 证明 framebuffer-stress-8k-reader.mjs 的每条守卫都能失败。
 *
 * 做法与仓库其它变异探针一致：把探针需要的源码**复制**到 os.tmpdir() 的隔离目录，
 * 变异、运行、还原全部发生在副本里；仓库源码自始至终只读（AGENTS.md：变异泄漏
 * 在真源码上排查代价极高）。
 *
 * 用法：node tests/framebuffer-stress-8k-reader-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/framebuffer-stress-8k-reader.mjs';
const ROOT = process.cwd();
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fb8k-mut-'));

// 只复制探针真正读取的文件（比整个 src/ 小得多，且都是仓库当前内容）
const COPY = [
    'src/modules/pdf/reader',
    'src/modules/pdf/document_reader.js',
    'src/modules/pdf/document_loader.js',
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
    'src/modules/pdf/render-worker-host.js',
    // render-worker-host.js 打开链路探针的静态 import（默认关闭时零开销）
    'src/modules/perf/open-trace.js',
    'src/modules/canvas/resolution-controller.js',
    'src/modules/canvas/overlay-manager.js',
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
        label: 'L2 编码不再按源位图大小跳过（8K 整页也编码）',
        file: 'src/modules/pdf/reader/cache.js',
        // 源上限现为 min(96MiB, L2 预算)，锚点随源码更新；变异仍整体短路该判据。
        from: 'if (bmp.width * bmp.height * 4 > sourceCap) return;',
        to: 'if (false) return;',
        expect: 'E2 8K 整页不建编码画布',
    },
    {
        label: '挂起提交字节不再把回贴快照算进去',
        file: 'src/modules/pdf/reader/render.js',
        from: 'let bytes = this._dr_flush_held_bytes || 0;',
        to: 'let bytes = 0;',
        expect: 'D3 快照在途时新任务被总量封顶',
    },
    // 原「手势期放回后不再重新封顶」变异已删除：挂起上限改为无例外后，入表时
    // 的强制封顶已经保证「快照 + 表 ≤ 上限」，放回处的再封顶是可证明冗余的
    // 安全网（表 ≤ 上限 − 入表时的快照 ≤ 上限 − 放回时的快照）。删掉它不再
    // 改变任何可观测行为，留着只会是一条永远抓不到东西的变异。
    {
        label: '挂起提交的字节上限变成无限',
        file: 'src/modules/pdf/reader/render.js',
        from: 'return Math.max(16 * 1024 * 1024, (this._bitmap_cache_max_bytes || 0) / 4);',
        to: 'return Infinity;',
        expect: 'D3 快照在途时新任务被总量封顶',
    },
    {
        // 预渲染预算现在由两处共同把关（_prerender_fits_budget 与导航窗口的
        // 选页循环），单独短路其中一处已不再改变行为。直接把预算变成无上限，
        // 考的仍是同一条不变量：装不下的整页预渲染一页都不派发。
        label: '翻页预渲染不再检查单页是否装得下（预算无上限）',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '        return Math.floor(cache * PRERENDER_CACHE_SHARE);',
        to: '        return Infinity;',
        expect: 'C2',
    },
    {
        label: 'document_loader 的动态 import 相对错目录',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: "await import('../document_loader.js')",
        to: "await import('./document_loader.js')",
        expect: '每个相对动态 import 都解析到真实文件',
    },
    {
        label: '页面栅格化不再夹帧缓冲硬上限',
        file: 'src/modules/pdf/reader/render.js',
        from: 'want.target_dpr = _pdf_hard_limit_dpr(\n            want.css_w, this._get_page_aspect(page_data), want.target_dpr);',
        to: 'want.target_dpr = want.target_dpr;',
        expect: 'H1 长页被硬上限夹住',
    },
    {
        // 渲染线程不可用时把 8K 整页（82.4M px）原样丢给主线程 = 应用冻结。
        // 变异去掉「宿主已死/本页刚失败」的判定，上限整条失效。
        label: '渲染线程不可用时不再夹主线程回退上限（8K 整页同步栅格化）',
        file: 'src/modules/pdf/reader/render.js',
        from: '        if (!host_dead && !host_main_thread && !(page_cap > 0)) return want;',
        to: '        if (true) return want;',
        expect: 'G1',
    },
    {
        label: '阅读器直接摸车道内部字段（绕过门面）',
        file: 'src/modules/pdf/reader/sidebar.js',
        from: '        if (!this._render_host?.available) return;',
        to: '        if (!this._render_host?._display?.available) return;',
        expect: 'DL1',
    },
    {
        label: '_ensure_render_host 退回单 worker 类（车道拆分失效）',
        file: 'src/modules/pdf/reader/render-hosts.js',
        from: '                    this._render_host = new m.PdfRenderLaneManager(',
        to: '                    this._render_host = new m.PdfRenderWorkerHost(',
        expect: 'DL2',
    },
    {
        label: '门面不可用时不再夹主线程回退上限',
        file: 'src/modules/pdf/reader/render.js',
        from: '        if (!host_dead && !host_main_thread && !(page_cap > 0)) return want;',
        to: '        if (true) return want;',
        expect: 'DL3',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const orig = read(m.file);
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = orig.replace(m.from, m.to);
    if (mutated === orig) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    write(m.file, mutated);
    let out = '';
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 300000 });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || '');
    }
    const caught = out.split('\n').some(l => l.includes('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    write(m.file, orig);
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
