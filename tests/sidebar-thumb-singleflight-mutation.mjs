// 断言 sidebar-thumb-singleflight.mjs 的每条守卫都能被对应变异触发。
// 严格照仓库惯例：复制到临时目录改，仓库源码自始至终只读。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { read_reader_source } from './_reader-source.mjs';

const HARNESS = 'tests/sidebar-thumb-singleflight.mjs';
const SRC = 'src/modules/pdf/document_reader.js';
const HOST = 'src/modules/pdf/render-worker-host.js';
const FILES = [SRC, HOST];
const ORIG = {};
for (const f of FILES) ORIG[f] = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
// 阅读器源码已拆分：SRC 换成全部 reader 模块的拼接源码（变异锚点照旧唯一匹配）。
ORIG[SRC] = read_reader_source();

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sts-mut-'));
fs.mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
fs.copyFileSync(HARNESS, path.join(tmpDir, HARNESS));
fs.copyFileSync('tests/_reader-source.mjs', path.join(tmpDir, 'tests', '_reader-source.mjs'));
for (const f of FILES) {
    const dst = path.join(tmpDir, f);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, ORIG[f], 'utf8');
}

const M = [
  {
    label: 'observer 又直接并发调渲染（黑窗根因）',
    expect: '10 条 entry 只启动 1 条渲染链',
    from: '                    this._sidebar_thumb_enqueue(page_index, img);\n                }\n            }, {',
    to: '                    this._load_page_sidebar_thumbnail(page_index, img);\n                }\n            }, {',
  },
  {
    label: '同页去重被删（一次滚动栅格化多遍）',
    expect: '同一页重复入队只渲染一次',
    from: '        if (this._sidebar_thumb_queued.has(page_index)) return;',
    to: '        if (false) return;',
  },
  {
    label: '已分离条目不再跳过（旧位图写回移除的 DOM）',
    expect: '入队时拒绝已分离/已渲染条目',
    from: "        if (!prefetch && (!img.isConnected || img.dataset.rendered === 'true')) return;",
    to: '        if (false) return;',
  },
  {
    label: 'reset 不再清空去重集合（同页新项被误判重复）',
    expect: 'reset 自增代号并清空去重集合',
    from: '        this._sidebar_thumb_gen++;\n        this._sidebar_thumb_queued.clear();\n        for (const timer of this._sidebar_thumb_exit_timers.values()) clearTimeout(timer);',
    to: '        this._sidebar_thumb_gen++;\n        for (const timer of this._sidebar_thumb_exit_timers.values()) clearTimeout(timer);',
  },
  {
    label: 'prune 不再检查代号（旧项继续渲染）',
    expect: 'prune 按代号丢弃旧项',
    from: '        if (it.gen !== this._sidebar_thumb_gen) return true;',
    to: '        if (false) return true;',
  },
  {
    label: '代号变更时整条清空（旋转后的新项被旧 drain 带走）',
    expect: 'reset 后旧队列不再派活，新代号项照常加载',
    from: '    _sidebar_thumb_prune() {',
    to: '    _sidebar_thumb_prune() {\n        this._sidebar_thumb_queue.length = 0; return;',
  },
  {
    label: '入队项不再带代号（新旧项无法区分）',
    expect: 'reset 后旧队列不再派活，新代号项照常加载',
    from: '        this._sidebar_thumb_queue.push({ page_index, img, page, gen: this._sidebar_thumb_gen, prefetch });',
    to: '        this._sidebar_thumb_queue.push({ page_index, img, page, prefetch });',
  },
  {
    label: '位图不再在 finally 里 close',
    expect: '位图在 finally 里无条件 close',
    from: '                        try { bitmap.close(); } catch (_) {}',
    to: '                        try { /* MUT: 位图不释放 */ } catch (_) {}',
  },
  {
    label: '成功分支又单独 close（异常路径仍漏位图）',
    expect: '不再只有成功分支才 close',
    from: '                    bitmap = res?.bitmap || null;',
    to: '                    bitmap = res?.bitmap || null;\n                    try { res.bitmap.close(); } catch (_) {}',
  },
  {
    label: '代号变更后仍照常分配画布',
    expect: '代号变更后不再分配画布 backing store',
    from: '                    if (render_gen !== this._sidebar_thumb_gen) return;',
    to: '                    if (false) return;',
  },
  {
    label: '位图不再记入 finally 可及的局部变量',
    expect: '拿到位图后记入局部 bitmap 变量',
    from: '                    bitmap = res?.bitmap || null;',
    to: '                    bitmap = null;',
  },
  {
    label: '失败重试回到直接并发调',
    expect: '失败重试也入队',
    from: '                                this._sidebar_thumb_enqueue(page_index, img);',
    to: '                                this._load_page_sidebar_thumbnail(page_index, img);',
  },
  {
    label: '关侧边栏不再作废在途队列',
    expect: '关侧边栏统一收口会作废在途队列',
    from: '        // 关侧边栏是统一收口：作废代号 + 清空队列，旧位图到达后自行 close 丢弃\n        this._sidebar_thumb_reset();',
    to: '        // MUT: 不作废在途队列',
  },
  {
    label: '旋转/换文档不再作废在途队列',
    expect: '旋转/换文档释放条目时作废在途队列',
    from: '        // 旧朝向/旧文档的在途缩略图必须作废：它们稍后 resolve 时会往已移除的\n        // 条目节点上画，且位图已经申请好了——黑窗的那一类竞态就发生在这里。\n        this._sidebar_thumb_reset();',
    to: '        // MUT: 不作废在途队列',
  },
  {
    label: '前后预留空间被砍掉（一离开边界就取消）',
    expect: '视口前后留一页多的余量',
    from: "                rootMargin: '480px 0px',",
    to: "                rootMargin: '0px',",
  },
  {
    label: '离场立刻取消（没有时间缓冲）',
    expect: '离场走延迟撤销，不立刻取消',
    from: '                        this._sidebar_thumb_defer_cancel(page_index, img);',
    to: '                        this._sidebar_thumb_cancel_queued(page_index, img);',
  },
  {
    label: '重新进入视口不再撤销延迟取消',
    expect: '重新进入视口撤销待执行的取消',
    from: '                    this._sidebar_thumb_cancel_defer(img); // 回来了，撤销待执行的取消',
    to: '                    // MUT: 不撤销延迟取消',
  },
  {
    label: 'prune 不取消已失效的在途渲染',
    expect: 'prune 会取消已失效的在途渲染',
    from: '            this._sidebar_thumb_cancel_render(active.page_index, active.page);',
    to: '            /* MUT: 不取消在途渲染 */',
  },
  {
    label: '取消在途渲染不通知 worker（请求照样栅格化）',
    expect: '取消在途渲染会通知 worker 的缩略图车道',
    from: '            try { host.cancel_thumb(page.page_num); } catch (_) {}',
    to: '            /* MUT: 不通知 worker */',
  },
  {
    label: '队列清理取消的页又会重试（队列永远清不干净）',
    expect: '队列清理取消的页不再重试',
    from: '                if (this._sidebar_thumb_cancelled.has(page_index)) {',
    to: '                if (false) {',
  },
  {
    label: 'worker 侧取消退化为正文通道（静默失效）',
    file: HOST,
    expect: 'worker 侧取消认 thumb 合流通道',
    from: '        const key = `thumb:${pageNum}`;',
    to: '        const key = `${pageNum}`;',
  },
];

let pass = 0, fail = 0;
for (const m of M) {
  const file = m.file || SRC;
  const src = ORIG[file];
  const hits = src.split(m.from).length - 1;
  if (hits !== 1) { fail++; console.log('FAIL  [' + m.label + '] 锚点出现 ' + hits + ' 次'); continue; }
  const mutated = src.replace(m.from, m.to);
  if (mutated === src) { fail++; console.log('FAIL  [' + m.label + '] 空操作'); continue; }
  fs.writeFileSync(path.join(tmpDir, file), mutated, 'utf8');
  let out = '';
  try { out = execFileSync(process.execPath, [HARNESS], { cwd: tmpDir, encoding: 'utf8', timeout: 60000 }); }
  catch (e) { out = (e.stdout || '') + (e.stderr || ''); }
  const caught = out.split('\n').some(l => l.startsWith('FAIL') && l.includes(m.expect));
  if (caught) { pass++; console.log('PASS  ' + m.label); }
  else { fail++; console.log('FAIL  [' + m.label + '] 没抓到（预期 ' + m.expect + '）'); }
  fs.writeFileSync(path.join(tmpDir, file), ORIG[file], 'utf8');
}
fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
