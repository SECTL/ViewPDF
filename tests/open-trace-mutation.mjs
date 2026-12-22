// 变异测试：逐条破坏打开链路探针的守卫，确认 tests/open-trace.mjs 真的会变红。
// ⚠️ 与仓库其它变异测试同规：只在 os.tmpdir() 的源码副本上 mutate/run/restore，
// 绝不写仓库源码。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const TARGET = 'tests/open-trace.mjs';
const F = {
  trace: 'src/modules/perf/open-trace.js',
  render: 'src/modules/pdf/reader/render.js',
  host: 'src/modules/pdf/render-worker-host.js',
  init: 'src/init.js',
  main: 'src/main.js',
  cache: 'src/modules/pdf/reader/cache.js',
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'open-trace-mut-'));
for (const d of ['src', 'tests']) {
  fs.cpSync(d, path.join(tmpDir, d), { recursive: true });
}

const run = () => {
  let out = '';
  try {
    out = execFileSync('node', [TARGET], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], cwd: tmpDir, timeout: 120000 });
  } catch (e) {
    out = String(e.stdout || '') + String(e.stderr || '');
  }
  const failed = out.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
    .filter((l) => l.startsWith('FAIL')).map((l) => l.trim());
  return { failed, out };
};

const MUTATIONS = [
  ['关闭时也记录',
    F.trace, (t) => t.replace('    if (!_enabled) return;\n', ''),
    /关闭时不记录/],
  ['环形缓冲不再裁剪',
    F.trace, (t) => t.replace(
      '    if (_events.length > OPEN_TRACE_MAX_EVENTS) {\n        _events.splice(0, _events.length - OPEN_TRACE_MAX_EVENTS);\n    }\n', ''),
    /环形缓冲有上限/],
  ['本段差值写成距起点',
    F.trace, (t) => t.replace('delta: i === 0 ? e.rel : e.rel - evs[i - 1].rel,', 'delta: e.rel,'),
    /delta 之和等于最后一个 rel/],
  ['disarm 不清持久开关',
    F.trace, (t) => t.replace("    try { localStorage.removeItem(STORAGE_KEY); } catch (_) { /* 同上 */ }\n", ''),
    /disarm 清除持久开关/],
  ['首帧打点被删',
    F.render, (t) => t.replace("window.__vpOpenTrace?.mark?.('reader:first-render'", "void ('reader:first-render'"),
    /render\.js 打点首帧/],
  ['首帧也等 worker 解析',
    F.render, (t) => t.replace('_is_first && !worker_host?.has_document?.(folder.pdfDoc)', 'false'),
    /首帧在 worker 文档未就绪时不等它/],
  ['跳过等待的探针标记被删',
    F.render, (t) => t.replace("window.__vpOpenTrace?.mark?.('render:first-main')", ''),
    /跳过等待时留探针标记/],
  ['位图上传打点被删',
    F.render, (t) => t.replace("path: 'zero-copy'", "path: 'mutated'"),
    /render\.js 打点 commit:upload/],
  ['停手后不再补扫空白页',
    // 全部删掉：只删第一处时另一处仍满足「存在任意一处」的守卫，
    // 变异就永远抓不到（守卫是“有没有”，不是“第几行”）。
    F.render, (t) => t.split('        this._dr_arm_blank_sweep?.();\n').join(''),
    /停手后武装空白页补扫/],
  ['运动中仍预渲染',
    F.render, (t) => t.replace('const motion_pause = is_prerender && this._dr_motion_active?.() === true;', 'const motion_pause = false;'),
    /运动中暂停预渲染/],
  ['运动中仍编码 L2',
    F.cache, (t) => t.replace('        if (this._dr_motion_active?.() === true && this._dr_flip_anim_timer == null) return;\n', ''),
    /运动中不编码 L2/],
  ['渲染线程打开耗时打点被删',
    F.host, (t) => t.replace("open_trace('render:open-done'", "void ('render:open-done'"),
    /render-worker-host\.js 打点 render:open-done/],
  ['启动期不再预加载 pdf.js',
    F.init, (t) => t.replace('window.main_preload_pdfjs?.();', ''),
    /启动期统一预加载 pdf\.js/],
  ['字体探测不再等首帧',
    F.main, (t) => t.replace('reader._pending_first_render', 'false'),
    /字体探测延后到首帧之后/],
];

const before = run();
let bad = 0;
if (before.failed.length) {
  bad++;
  console.log('FAIL  基线就不干净: ' + before.failed.join('; '));
} else {
  console.log('PASS  基线全绿');
}
for (const [label, file, mutate, expect] of MUTATIONS) {
  const full = path.join(tmpDir, file);
  const src = fs.readFileSync(full, 'utf8');
  const next = mutate(src);
  if (next === src) {
    bad++;
    console.log('FAIL  [' + label + '] 变异没有生效（锚点未找到）');
    continue;
  }
  fs.writeFileSync(full, next, 'utf8');
  const r = run();
  fs.writeFileSync(full, src, 'utf8');
  const caught = r.failed.some((l) => expect.test(l));
  if (caught) console.log('PASS  ' + label);
  else { bad++; console.log('FAIL  [' + label + '] 没被抓到（预期 ' + expect + '）；实际: ' + r.failed.slice(0, 3).join(' | ')); }
}

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('\n' + (MUTATIONS.length + 1 - bad) + ' passed, ' + bad + ' failed');
if (bad) process.exitCode = 1;
