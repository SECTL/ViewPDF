// 渲染取消的执行型回归：真跑源码里 page.render() 的三条路径，验证
//   1) 被 cancel 的 task.promise 不会产生 "Uncaught (in promise)"；
//   2) 真正 await 的地方仍收到 RenderingCancelledException（清理链路不被吞掉）。
//
// 静态正则看不见控制流：noop catch 挂错 promise（task 引用被并发 force 覆盖）
// 只有把真代码跑起来、让 cancel 真的 reject 才能暴露。
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { read_reader_source } from './_reader-source.mjs';

const DR = read_reader_source();
const RW = fs.readFileSync('src/modules/pdf/render-worker.js', 'utf8');

// 侧边栏尺寸常量从源码里解析，不在测试里重抄一份（改了源码守卫要跟着动）。
const SIDEBAR_THUMB_MAX_W = Number(/const SIDEBAR_THUMB_MAX_W = (\d+)/.exec(DR)?.[1]);
const SIDEBAR_ITEM_MAX_H = Number(/const SIDEBAR_ITEM_MAX_H = (\d+)/.exec(DR)?.[1]);
const SIDEBAR_ITEM_DEFAULT_ASPECT = Number(/const SIDEBAR_ITEM_DEFAULT_ASPECT = ([\d.]+)/.exec(DR)?.[1]);
const SIDEBAR_THUMB_MAX_DEV_PIXELS = Number(/const SIDEBAR_THUMB_MAX_DEV_PIXELS = ([^;]+);/.exec(DR)?.[1]
  ?.replace(/\s/g, '').split('*').reduce((a, b) => a * Number(b), 1));

let pass = 0, fail = 0;
const eq = (label, got, want) => {
  const good = Object.is(got, want);
  if (good) pass++; else fail++;
  console.log((good ? 'PASS  ' : 'FAIL  ') + label + '   got=' + String(got) + ' want=' + String(want));
};

const unhandled = [];
const onUnhandled = (e) => unhandled.push(e);
process.on('unhandledRejection', onUnhandled);
const tick = () => new Promise(r => setTimeout(r, 0));
const settle = (p, label) => Promise.race([
  Promise.resolve(p).then(v => ({ v }), e => ({ e })),
  new Promise(r => setTimeout(() => r({ timeout: label }), 400)),
]);
const resetUnhandled = async () => { unhandled.length = 0; await tick(); await tick(); };

// pdf.js 的 RenderingCancelledException（extraDelay:0 = RenderTask.cancel() 无参调用）
function mkTask(pageNum) {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  const err = new Error('Rendering cancelled, page ' + pageNum);
  err.name = 'RenderingCancelledException';
  err.extraDelay = 0;
  return {
    promise,
    cancel() { reject(err); },
    finish() { resolve(); },
  };
}

const ctx2d = () => ({ setTransform() {}, fillRect() {}, drawImage() {}, set fillStyle(v) {} });

function mkCanvas() {
  return {
    tagName: 'CANVAS', width: 800, height: 1000, clientWidth: 800,
    style: {}, dataset: {}, className: '', parentNode: null,
    getContext: () => ctx2d(),
    toBlob(cb) { cb({}); },
    classList: { remove() {} }, closest() { return null; },
  };
}

// 按大括号配平抽出类方法（比正则可靠：方法内有嵌套 try / IIFE）
function extractMethod(src, name) {
  const lines = src.split(/\r?\n/);
  let depth = 0, start = -1, end = -1;
  const re = new RegExp('^    (?:async )?' + name + '\\s*\\(');
  for (let i = 0; i < lines.length; i++) {
    if (start < 0 && re.test(lines[i])) { start = i; depth = 0; }
    if (start >= 0) {
      for (const c of lines[i]) { if (c === '{') depth++; else if (c === '}') depth--; }
      if (depth === 0 && i > start) { end = i; break; }
    }
  }
  if (start < 0) return null;
  return lines.slice(start + 1, end).join('\n');
}

/** 从拼接源码里取方法体，配 scope 里的常量重新编译成函数（仓库惯用做法）。 */
function methodFromSource(name, params = [], scope = {}) {
  const body = extractMethod(DR, name);
  if (body == null) throw new Error('找不到方法 ' + name);
  const keys = Object.keys(scope);
  const outer = new Function(...keys,
    'return function(' + params.join(', ') + '){\n' + body + '\n}');
  return outer(...keys.map(k => scope[k]));
}

// ===== 1. 整页主线程渲染：force 取消旧任务 =====
{
  await resetUnhandled();
  const body = extractMethod(DR, '_render_pdf_page_direct');
  eq('抽出 _render_pdf_page_direct', !!body, true);
  if (body) {
    const win = { __systemFontFallback: true };
    const render = new Function('window', 'requestAnimationFrame',
      'return async function (page_index, force=false, is_prerender=false, is_placeholder=false){\n' + body + '\n}')(
      win, (cb) => setTimeout(cb, 0));

    const tasks = [];
    const pdf_page = {
      getViewport: (o) => ({ width: 800 * (o?.scale || 1), height: 1000 * (o?.scale || 1) }),
      render() { const t = mkTask(67); tasks.push(t); return t; },
    };
    const pd = {
      page_num: 67, render_mode: 'pdfjs', page_element: {}, is_visible: true,
      page_width: 800, page_height: 1000, pdf_canvas: mkCanvas(), pdf_render_seq: 0,
    };
    const r = {
      is_open: true, _RENDER_MAX: 8, _render_in_flight: 0, _hybrid: null,
      _page_rotation: 0, _pending_first_render: false, active_page_index: 0,
      _deferred_commits: new Map(), _dr_has_pending_commit: () => false,
      _dr_pending_commit_seq: () => -1,
      page_manager: { pages_list: [pd] },
      _pdf_page_cache: new Map([[0, pdf_page]]),
      _dr_renders_paused: () => false,
      _get_active_folder: () => ({ pdfDoc: {} }),
      _create_pdf_page_layers() {},
      _pdf_desired_render_params: () => ({ css_w: 800, target_dpr: 1 }),
      _acquire_display_canvas: () => pd.pdf_canvas,
      _release_display_canvas() {},
      _acquire_temp_canvas: () => mkCanvas(),
      _release_temp_canvas() {},
      // 本用例只验证取消语义：有界等待直接透传，不引入超时
      _await_bounded: (p) => p,
      _dr_recover_lost_canvas() {},
      _enforce_live_page_canvas_cap() {},
      _bitmap_cache_get: () => null,
      _bitmap_cache_peek: () => null,
      _pdf_commit_render_result: () => true,
      _refresh_page_aspect() {},
      _handle_render_failure() {},
      _ensure_render_host: async () => null,
      // S1 诊断记录：真机上渲染线程回退就靠它留痕（探针读 _render_fallback_reasons）
      _render_fallback_reasons: [],
      _vp_first_render_path: null,
      _note_render_fallback(reason, detail) {
        this._render_fallback_reasons.push({ reason, detail: String(detail?.message || detail || '') });
      },
      // 有效旋转 = 页面 /Rotate + 用户旋转（PDF 里 /Rotate 180 的页不能按 0 渲染）
      _page_rotation: 0,
      _page_view_rot(pdf_page) {
        const own = pdf_page?.rotate | 0;
        return ((own + (this._page_rotation | 0)) % 360 + 360) % 360;
      },
    };
    const p1 = render.call(r, 0);
    await tick();
    eq('旧任务已创建', tasks.length, 1);
    const p2 = render.call(r, 0, true); // force → cancel 旧任务
    await tick(); await tick();
    // 收尾：让新任务完成，避免测试进程挂起
    tasks.forEach(t => { try { t.finish(); } catch (_) {} });
    const s1 = await settle(p1, 'p1');
    const s2 = await settle(p2, 'p2');
    eq('整页 force 取消：旧调用正常 settle', Object.hasOwn(s1, 'v') || Object.hasOwn(s1, 'e'), true);
    eq('整页 force 取消：没有未捕获 rejection', unhandled.length, 0,
      unhandled.map(e => String(e?.message || e)).join(' | '));
    eq('整页新渲染完成', Object.hasOwn(s2, 'v') || Object.hasOwn(s2, 'e'), true);
  }
}

// ===== 2. 侧边栏缩略图渲染：文档销毁时 pdf.js 自己 cancel =====
{
  await resetUnhandled();
  const body = extractMethod(DR, '_render_page_sidebar_pdf_thumbnail');
  eq('抽出 _render_page_sidebar_pdf_thumbnail', !!body, true);
  if (body) {
    const tasks = [];
    const pdf_page = {
      getViewport: () => ({ width: 800, height: 1000 }),
      render() { const t = mkTask(67); tasks.push(t); return t; },
    };
    const canvas = mkCanvas();
    const page = { page_num: 67, render_mode: 'pdfjs', page_width: 800, page_height: 1000, aspect_ratio: 0.8 };
    const r = {
      page_manager: { pages_list: [page] },
      _get_active_folder: () => ({ pdfDoc: { getPage: async () => pdf_page } }),
      _sidebar_thumbnail_cache: new Map(),
      _set_sidebar_thumbnail_src() {},
      _render_host: null,
      _ensure_render_host: async () => null,
      _pdf_page_cache: new Map(),
      _pdf_page_cache_evict() {},
      _sidebar_thumbnail_cache_evict() {},
      // 缩略图倍率统一入口（本用例只验证取消语义，恒 1x）
      _sidebar_thumb_dpr: () => 1,
      // 有效旋转 = /Rotate + 用户旋转（缩略图必须与正文同口径）
      _page_rotation: 0,
      _page_view_rot(pdf_page) {
        const own = pdf_page?.rotate | 0;
        return ((own + (this._page_rotation | 0)) % 360 + 360) % 360;
      },
    };
    // 真实方法从源码切出来，不重写一份尺寸公式（重写份永远会和源码一致地错）。
    r._sidebar_thumb_canvas_size = methodFromSource('_sidebar_thumb_canvas_size', ['css_w', 'aspect'], {
      SIDEBAR_ITEM_MAX_H,
      SIDEBAR_ITEM_DEFAULT_ASPECT,
      SIDEBAR_THUMB_MAX_DEV_PIXELS,
    }).bind(r);
    const sandboxWindow = { ResolutionController: { calc_ui_dpr: () => 1 } };
    const thumb = new Function('window', 'URL', 'SIDEBAR_THUMB_MAX_W', 'SIDEBAR_ITEM_DEFAULT_ASPECT',
      'return async function (page_index, canvas){\n' + body + '\n}')(
      sandboxWindow, { createObjectURL: () => 'blob:x' }, SIDEBAR_THUMB_MAX_W, SIDEBAR_ITEM_DEFAULT_ASPECT);
    const p = thumb.call(r, 0, canvas);
    await tick();
    eq('缩略图任务已创建', tasks.length, 1);
    tasks[0].cancel(); // 模拟 pdfDoc.destroy() 取消在途页渲染
    const s = await settle(p, 'thumb');
    eq('缩略图取消：调用方收到异常（未被 noop catch 吞掉）', s.e?.name, 'RenderingCancelledException');
    eq('缩略图取消：没有未捕获 rejection', unhandled.length, 0);
  }
}

// ===== 3. 渲染线程：cancel 消息 / close 取消在途 render =====
{
  await resetUnhandled();
  const m = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(RW);
  eq('抽出 render-worker onmessage', !!m, true);
  if (m) {
    globalThis.OffscreenCanvas = class {
      constructor(w, h) { this.width = w; this.height = h; }
      getContext() { return ctx2d(); }
      transferToImageBitmap() { return {}; }
    };
    const tasks = [];
    const page = {
      getViewport: (o) => ({ width: 800 * (o?.scale || 1), height: 1000 * (o?.scale || 1) }),
      render() { const t = mkTask(67); tasks.push(t); return t; },
    };
    const posted = [];
    const render_tasks = new Map();
    const page_cache = new Map();
    const pdf_doc = { numPages: 70, getPage: async () => page, destroy: async () => {} };
    const onmessage = new Function('self', 'pdfjsLib', 'BASE_OPTIONS', 'render_tasks', 'page_cache',
      'PAGE_CACHE_MAX', '_get_page', 'OffscreenCanvas', 'pdf_doc',
      'return async (e) => {' + m[1] + '\n}')(
      { postMessage: (msg) => posted.push(msg) },
      {}, {}, render_tasks, page_cache, 4, async () => page, globalThis.OffscreenCanvas, pdf_doc);
    const pRender = onmessage({ data: { type: 'render', req: 1, pageNum: 67, cssW: 800, dpr: 1, rotation: 0 } });
    await tick();
    eq('渲染线程任务已创建', tasks.length, 1);
    await settle(onmessage({ data: { type: 'cancel', req: 1 } }), 'cancel-msg');
    await settle(pRender, 'worker-render');
    await tick(); await tick();
    eq('渲染线程回 render-error(cancelled)', posted.some(p => p.type === 'render-error' && p.cancelled), true);
    eq('渲染线程取消：没有未捕获 rejection', unhandled.length, 0);
  }
}

// ===== 3b. 渲染线程：transferToImageBitmap 失败 =====
// 失败必须回 render-error（带尺寸），不能留下悬空请求或未捕获 rejection；
// 画布清零且不得放回池（真机上这条失败会让整页回退主线程，2494ms 帧饿）。
{
  await resetUnhandled();
  const m = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(RW);
  eq('抽出 render-worker onmessage（transfer 失败）', !!m, true);
  if (m) {
    globalThis.OffscreenCanvas = class {
      constructor(w, h) { this.width = w; this.height = h; }
      getContext() { return ctx2d(); }
      transferToImageBitmap() { throw new Error('ImageBitmap construction failed'); }
    };
    const page = {
      getViewport: (o) => ({ width: 800 * (o?.scale || 1), height: 1000 * (o?.scale || 1) }),
      render() { const t = mkTask(83); setTimeout(() => t.finish(), 0); return t; },
    };
    const posted = [];
    const selfStub = { postMessage: (msg) => posted.push(msg) };
    const tasks = new Map();
    const onmessage = new Function('self', 'pdfjsLib', 'BASE_OPTIONS', 'render_tasks', 'page_cache',
      'PAGE_CACHE_MAX', '_get_page', 'OffscreenCanvas', 'pdf_doc',
      'return async (e) => {' + m[1] + '\n}')(
      selfStub, {}, {}, tasks, new Map(), 4, async () => page, globalThis.OffscreenCanvas,
      { numPages: 90, getPage: async () => page, destroy: async () => {} });
    await settle(onmessage({ data: { type: 'render', req: 9, pageNum: 83, cssW: 800, dpr: 1, rotation: 0 } }), 'transfer-fail');
    const err = posted.find(p => p.type === 'render-error');
    eq('transfer 失败回 render-error', !!err, true);
    eq('错误消息带画布尺寸', err?.error?.includes('800x1000'), true);
    eq('失败不发 render-done', posted.some(p => p.type === 'render-done'), false);
    eq('失败后任务登记已清理', tasks.size, 0);
    eq('失败后不把画布放回池', selfStub.__vp_render_canvas_pool?.map?.size ?? 0, 0);
    eq('失败没有未捕获 rejection', unhandled.length, 0);
  }
}

// ===== 3c. transfer 失败但有 createImageBitmap：复制兜底，画布仍可复用 =====
// GPU 侧移交失败时，复制路径走另一条构造；画布没有被移交，必须留在池里，
// 否则每一页都会重新分配整页 backing store。
{
  await resetUnhandled();
  const m = /self\.onmessage = async \(e\) => \{([\s\S]*?)\n\};/.exec(RW);
  eq('抽出 render-worker onmessage（复制兜底）', !!m, true);
  if (m) {
    globalThis.OffscreenCanvas = class {
      constructor(w, h) { this.width = w; this.height = h; }
      getContext() { return ctx2d(); }
      transferToImageBitmap() { throw new Error('ImageBitmap construction failed'); }
    };
    globalThis.createImageBitmap = async () => ({ copied: true });
    try {
      const page = {
        getViewport: (o) => ({ width: 800 * (o?.scale || 1), height: 1000 * (o?.scale || 1) }),
        render() { const t = mkTask(84); setTimeout(() => t.finish(), 0); return t; },
      };
      const posted = [];
      const selfStub = { postMessage: (msg) => posted.push(msg) };
      const onmessage = new Function('self', 'pdfjsLib', 'BASE_OPTIONS', 'render_tasks', 'page_cache',
        'PAGE_CACHE_MAX', '_get_page', 'OffscreenCanvas', 'pdf_doc',
        'return async (e) => {' + m[1] + '\n}')(
        selfStub, {}, {}, new Map(), new Map(), 4, async () => page, globalThis.OffscreenCanvas,
        { numPages: 90, getPage: async () => page, destroy: async () => {} });
      await settle(onmessage({ data: { type: 'render', req: 10, pageNum: 84, cssW: 800, dpr: 1, rotation: 0 } }), 'copy-fallback');
      eq('复制兜底回 render-done', posted.some(p => p.type === 'render-done'), true);
      eq('复制兜底不发 render-error', posted.some(p => p.type === 'render-error'), false);
      eq('复制兜底后画布留在池里可复用', selfStub.__vp_render_canvas_pool?.map?.size ?? 0, 1);
      eq('复制兜底没有未捕获 rejection', unhandled.length, 0);
    } finally {
      delete globalThis.createImageBitmap;
    }
  }
}

// ===== 4. 源码守卫：三处 page.render() 都在 await 之前给同一个 promise 挂了 noop catch =====
// 执行用例证明「await 仍能收到取消异常」，这三条静态守卫负责让「删掉 noop catch」
// 立刻变红 —— 纯行为测试对删除不敏感（await 本身也算一个 rejection handler）。
{
  const strip = (t) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
  const dr = strip(DR), rw = strip(RW);
  const near = (src, anchor, re, windowChars = 700) => {
    const i = src.indexOf(anchor);
    if (i < 0) return false;
    return re.test(src.slice(i, i + windowChars));
  };
  eq('整页主线程 render：task promise 创建即挂 noop catch',
    near(dr, 'const render_task = pdf_page.render({', /const task_promise = render_task\.promise;\s*task_promise\.catch\(\(\) => \{\}\)/), true);
  eq('整页主线程 render：await 的就是被兜底的 promise',
    dr.includes('await this._await_bounded(task_promise,'), true);
  eq('整页顶层渲染 promise 统一兜底', dr.includes('render_promise.catch(() => {});'), true);
  eq('缩略图 render：task promise 创建即挂 noop catch',
    near(dr, 'const task = pdf_page.render({', /const thumb_promise = task\.promise;\s*thumb_promise\.catch\(\(\) => \{\}\)/), true);
  eq('缩略图 render：await 的就是被兜底的 promise',
    near(dr, 'const task = pdf_page.render({', /await thumb_promise;/), true);
  eq('渲染线程 render：task promise 创建即挂 noop catch',
    near(rw, 'const task = page.render({', /const task_promise = task\.promise;\s*task_promise\.catch\(\(\) => \{\}\)/), true);
  eq('渲染线程 render：await 的就是被兜底的 promise',
    near(rw, 'const task = page.render({', /await task_promise;/), true);
  // 两处取消点都必须按「同源 task promise」兜底，不能只靠外层 render_promise
  eq('force 取消按同源 task promise 兜底',
    near(dr, 'const cancelled_task_promise = page_data.pdf_render_task_promise;\n                page_data.pdf_render_task.cancel?.();',
      /cancelled_task_promise\?\.catch\(\(\) => \{\}\)/, 400), true);
  eq('卸载取消按同源 task promise 兜底',
    near(dr, 'const cancelled_task_promise = page_data.pdf_render_task_promise;\n            page_data.pdf_render_task.cancel?.();',
      /cancelled_task_promise\?\.catch\(\(\) => \{\}\)/, 400), true);
}

process.off('unhandledRejection', onUnhandled);
console.log('');
console.log('==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
