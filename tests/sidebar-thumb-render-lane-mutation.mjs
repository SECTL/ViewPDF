// 变异测试：逐个破坏 sidebar-thumb-render-lane.mjs 的守卫，确认每条真的会变红。
// 只在 os.tmpdir() 的隔离副本里改文件，绝不碰仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/sidebar-thumb-render-lane.mjs';
const FILES = ['src/modules/pdf/render-worker-host.js', 'src/modules/pdf/document_reader.js'];
const ORIG = Object.fromEntries(FILES.map(f => [f, fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n')]));
// 阅读器源码已拆分：这一项换成全部 reader 模块的拼接源码（变异锚点照旧唯一匹配）。
ORIG['src/modules/pdf/document_reader.js'] = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'thumb-lane-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'pdf'), { recursive: true });
fs.mkdirSync(path.join(tmpDir, 'src', 'modules', 'perf'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
// 宿主 import 的依赖必须一起复制：缺了它整份 harness 加载失败，
// 全部变异看起来都「未触发」，实际一条断言都没跑。
fs.copyFileSync('src/modules/perf/open-trace.js', path.join(tmpDir, 'src', 'modules', 'perf', 'open-trace.js'));
for (const f of FILES) fs.writeFileSync(path.join(tmpDir, f), ORIG[f], 'utf8');

const M = [
    {
        label: '合流 key 退回裸页码（缩略图又取消正文）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '缩略图请求不取消同页的正文请求',
        from: "        const key = opts.coalesce_key\n            ? `${opts.coalesce_key}:${pageNum}`\n            : (is_thumb ? `thumb:${pageNum}` : pageNum);",
        to: '        const key = pageNum;',
    },
    {
        label: '完成清理用页码而不是记录的 key',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '缩略图完成后清理自己的合流记录',
        from: "if (this._by_page.get(p.key) === msg.req) this._by_page.delete(p.key);\n                    p.resolve(",
        to: "if (this._by_page.get(p.pageNum) === msg.req) this._by_page.delete(p.pageNum);\n                    p.resolve(",
    },
    {
        label: '同通道合流被误删（同页旧请求不再作废）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '同页新正文请求取消旧正文请求',
        from: 'const prev_id = this._by_page.get(key);',
        to: 'const prev_id = null;',
    },
    {
        label: 'cancel_render 改成碰缩略图通道',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: 'cancel_render(9) 取消正文请求',
        from: 'const reqId = this._by_page.get(pageNum);',
        to: "const reqId = this._by_page.get('thumb:' + pageNum);",
    },
    {
        label: '缩略图不再使用独立通道',
        file: 'src/modules/pdf/document_reader.js',
        expect: '缩略图请求走独立合流通道',
        from: "{ coalesce_key: 'thumb', lane: 'thumb' }", to: '{ lane: "thumb" }',
    },
    {
        label: '窗口范围判断被删（每帧重建）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '滚动但窗口范围没变 → 不重建 DOM',
        from: 'if (start === last_start && end === last_end && this._sidebar_gen === last_gen) return;',
        to: 'if (false) return;',
    },
    {
        label: '代号不参与判断（旋转后残留旧条目）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '缓存释放后同范围也必须重建',
        from: 'if (start === last_start && end === last_end && this._sidebar_gen === last_gen) return;',
        to: 'if (start === last_start && end === last_end) return;',
    },
    {
        label: '滚动中也立刻加载缩略图',
        file: 'src/modules/pdf/document_reader.js',
        expect: '滚动中不立即加载缩略图',
        from: 'schedule_thumbs(!from_scroll);', to: 'schedule_thumbs(true);',
    },
    {
        label: '关闭后定时器照样派活',
        file: 'src/modules/pdf/document_reader.js',
        expect: '侧边栏关闭后空闲定时器不再往旧节点上派活',
        from: 'if (!content.isConnected) return;', to: '',
    },
    {
        label: '关闭后排队的 rAF 照样重建条目（回填已释放的缓存）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '侧边栏关闭后排队的 rAF 不再重建条目',
        // 带上方那条注释一起锚定：D3 在 _sync_page_sidebar 的 rAF 跟随里也有
        // 一句同样的 `if (content.isConnected === false) return;`，裸语句不再是
        // 唯一匹配。这里删的仍是 render_window 的同一条早退，语义不变。
        from: '            // 用 === false 而不是 !isConnected：测试替身没有该字段。\n            if (content.isConnected === false) return;',
        to: '            // 用 === false 而不是 !isConnected：测试替身没有该字段。',
    },
    {
        label: 'observer 又直接并发调渲染（限流被绕过 → 黑窗）',
        file: 'src/modules/pdf/document_reader.js',
        expect: 'observer 不再直接调渲染（无并发旁路）',
        from: '                    this._sidebar_thumb_enqueue(page_index, img);\n                }\n            }, {',
        to: '                    this._load_page_sidebar_thumbnail(page_index, img);\n                }\n            }, {',
    },
    {
        label: '窗口变化后不再裁剪二级缓存（投机条目常驻）',
        file: 'src/modules/pdf/document_reader.js',
        expect: '窗口范围变化 → 重新裁剪二级缓存',
        from: '            this._sidebar_thumb_archive_prune();\n            schedule_thumbs(!from_scroll);',
        to: '            schedule_thumbs(!from_scroll);',
    },
    {
        // L3 修复后，被抢占的缩略图当场离开在途表：变异触发的是「缩略图提前占了空位」，
        // 由「正文车道空出来后缩略图才派发」这条断言抓到（posted 里根本没有第二次派发）。
        label: '缩略图无视空余槽位（正文占满也派发）',
        file: 'src/modules/pdf/render-worker-host.js',
        expect: '正文车道空出来后缩略图才派发',
        from: '        let budget = Math.min(this._thumb_max_inflight, this._max_inflight - this._inflight.size) - thumb_inflight;',
        to: '        let budget = this._thumb_max_inflight - thumb_inflight;',
    },
];

let pass = 0, fail = 0;
for (const m of M) {
    const dest = path.join(tmpDir, m.file);
    fs.writeFileSync(dest, ORIG[m.file], 'utf8');
    const src = fs.readFileSync(dest, 'utf8');
    const hits = src.split(m.from).length - 1;
    if (hits !== 1) { fail++; console.log(`FAIL  ${m.label}  (锚点出现 ${hits} 次)`); continue; }
    fs.writeFileSync(dest, src.replace(m.from, m.to), 'utf8');
    let out = '', code = 0;
    try {
        out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
        out = (e.stdout || '') + (e.stderr || ''); code = e.status ?? 1;
    }
    const red = code !== 0 && out.includes('FAIL  ' + m.expect);
    if (red) { pass++; console.log(`PASS  ${m.label}`); }
    else { fail++; console.log(`FAIL  ${m.label}  (未触发 ${m.expect}, code=${code})`); }
    fs.writeFileSync(dest, ORIG[m.file], 'utf8');
}

console.log(`\n${pass} passed, ${fail} failed (${M.length} mutations)`);
fs.rmSync(tmpDir, { recursive: true, force: true });
if (fail) process.exit(1);
