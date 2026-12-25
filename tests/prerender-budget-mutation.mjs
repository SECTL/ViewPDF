// 断言 prerender-budget.mjs 的守卫都能被对应变异触发。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/prerender-budget.mjs';
const FILES = [
    'src/modules/pdf/render-worker-host.js',
    'src/modules/pdf/render-lanes.js',
    'src/modules/pdf/render-main-host.js',
];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, ORIG[f], 'utf8');
}
// 宿主 import 的依赖：缺了它整份 harness 加载失败，所有变异都「没抓到」。
fs.mkdirSync(path.join(tmpDir, 'src/modules/perf'), { recursive: true });
fs.copyFileSync('src/modules/perf/open-trace.js', path.join(tmpDir, 'src/modules/perf/open-trace.js'));

const M = [
    {
        label: '预渲染并发闸门被放宽到 2（占满槽位，正文被挤到队尾）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '两个预渲染只派发 1 个（另一个排队）',
        from: 'this._prerender_max_inflight = 1;',
        to: 'this._prerender_max_inflight = 2;',
    },
    {
        label: '闸门判断被删掉（预渲染吃满两个在途槽位）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '正文无需抢占在途预渲染（不让后台渲染白做）',
        from: 'if (item.is_prerender && prerender_inflight >= this._prerender_max_inflight) break;',
        to: 'if (false) break;',
    },
    {
        label: '预渲染排队容量不足（±10 页面被丢弃）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '20 页全部保留（在途 1 + 排队 19）',
        from: 'this._prerender_queue_max = 24;',
        to: 'this._prerender_queue_max = 6;',
    },
    {
        label: '换目标时无视保留集合（连可见页/仍选中的页一起取消重派）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '保留集合里的页仍在队列',
        from: 'if (!item.is_prerender ||\n                (keep_page_indices && keep_page_indices.has(item.pageNum - 1))) {',
        to: 'if (!item.is_prerender) {',
    },
    {
        label: '预取车道排队上限被放宽（无界积压）',
        file: 'src/modules/pdf/render-lanes.js',
        expect: '预取车道排队上限收窄到 8',
        from: '        host._prerender_queue_max = 8;',
        to: '        host._prerender_queue_max = 24;',
    },
    {
        label: '预渲染被路由回显示车道（重新占用正文槽位）',
        file: 'src/modules/pdf/render-lanes.js',
        expect: '7.4 前置：预取在途 1',
        from: '        const host = this._prefetch;\n        if (!host) {',
        to: '        const host = null;\n        if (!host) {',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const src = ORIG[m.file];
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    fs.writeFileSync(path.join(tmpDir, m.file), src.replace(m.from, m.to), 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(path.join(tmpDir, m.file), src, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
