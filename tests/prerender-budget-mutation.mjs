// 断言 prerender-budget.mjs 的守卫都能被对应变异触发。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HARNESS = 'tests/prerender-budget.mjs';
const SRC = 'src/modules/pdf/render-worker-host.js';
const ORIG = fs.readFileSync(SRC, 'utf8').replace(/\r\n/g, '\n');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pb-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
// 宿主 import 的依赖：缺了它整份 harness 加载失败，所有变异都「没抓到」。
fs.mkdirSync(path.join(tmpDir, 'src/modules/perf'), { recursive: true });
fs.copyFileSync('src/modules/perf/open-trace.js', path.join(tmpDir, 'src/modules/perf/open-trace.js'));
const dst = path.join(tmpDir, SRC);
fs.mkdirSync(path.dirname(dst), { recursive: true });

const M = [
    {
        label: '预渲染并发闸门被放宽到 2（占满槽位，正文被挤到队尾）',
        expect: '两个预渲染只派发 1 个（另一个排队）',
        from: 'this._prerender_max_inflight = 1;',
        to: 'this._prerender_max_inflight = 2;',
    },
    {
        label: '闸门判断被删掉（预渲染吃满两个在途槽位）',
        expect: '正文无需抢占在途预渲染（不让后台渲染白做）',
        from: 'if (item.is_prerender && prerender_inflight >= this._prerender_max_inflight) break;',
        to: 'if (false) break;',
    },
    {
        label: '预渲染排队容量不足（±10 页面被丢弃）',
        expect: '20 页全部保留（在途 1 + 排队 19）',
        from: 'this._prerender_queue_max = 24;',
        to: 'this._prerender_queue_max = 6;',
    },
    {
        label: '换目标时无视保留集合（连可见页/仍选中的页一起取消重派）',
        expect: '保留集合里的页仍在队列',
        from: 'if (!item.is_prerender ||\n                (keep_page_indices && keep_page_indices.has(item.pageNum - 1))) {',
        to: 'if (!item.is_prerender) {',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const hits = ORIG.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
    const mutated = ORIG.replace(m.from, m.to);
    if (mutated === ORIG) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
    fs.writeFileSync(dst, mutated, 'utf8');
    let out = '';
    try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
    catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
    const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
    if (caught) { pass++; console.log('PASS  ' + m.label); }
    else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
    fs.writeFileSync(dst, ORIG, 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
