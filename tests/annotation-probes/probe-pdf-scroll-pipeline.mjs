/**
 * Probe: PDF page image pipeline (pdf.js -> display), fast-scroll pressure,
 * cap/throttle effectiveness, and current-page recognition anomalies.
 * No source modification.
 *
 * Run: node tests/annotation-probes/probe-pdf-scroll-pipeline.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const root = process.cwd();
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

function section(title) { console.log(`\n=== ${title} ===`); }
function ok(name, cond, detail='') { console.log(`${cond ? 'PASS' : 'WARN'}  ${name}${detail ? '  ' + detail : ''}`); }
function stat(name, value) { console.log(`STAT  ${name}: ${value}`); }

const render = read('src/modules/pdf/reader/render.js');
const motion = read('src/modules/pdf/reader/motion.js');
const nav = read('src/modules/pdf/reader/navigation.js');
const pagesRender = read('src/modules/pdf/reader/pages-render.js');
const constants = read('src/modules/pdf/reader/constants.js');
const cache = read('src/modules/pdf/reader/cache.js');
const host = read('src/modules/pdf/reader/render-hosts.js');

section('1) Pipeline stages (code map, pdf.js -> display)');
const stages = [
  ['getPage / page data acquisition', /getPage\(|pdfDoc\.getPage/],
  ['viewport/desired DPR calculation', /_pdf_desired_render_params\(|target_dpr|desired\.target_dpr/],
  ['render pause/throttle gate', /_dr_renders_paused\(|_dr_mark_render_gesture\(|set_throttled/],
  ['pdf.js render() to canvas/bitmap', /page\.render\(|render\(\{[\s\S]*?canvasContext/],
  ['bitmap/image conversion path', /createImageBitmap|transferToImageBitmap|toBlob\(|convertToBlob/],
  ['commit to display canvas', /_pdf_commit_render_result\(|commit/i],
  ['cache put / eviction / memory accounting', /_cache_pdf_page_render|_dr_pdf_cache_put|evict|memory/i],
  ['deferred commit flush after motion', /_dr_flush_deferred_commits\(|_dr_schedule_deferred_flush/],
];
for (const [name, re] of stages) ok(name, re.test(render + motion + cache), re.test(render + motion + cache) ? '' : 'NOT FOUND');

section('2) Static cap/throttle checks');
const capChecks = [
  ['render host max inflight exists', /max_inflight|PDF_RENDER_MAX_INFLIGHT|RENDER_HOST_MAX_INFLIGHT/],
  ['sidebar/thumb lane cap exists', /PDF_RENDER_SIDEBAR_MAX_INFLIGHT\s*=\s*(\d+)/],
  ['gesture render pause window exists (120ms)', /this\._render_pause_until\s*=\s*now\s*\+\s*120/],
  ['render host throttled during gesture', /_render_host\?\.\s*set_throttled\?\.\(true\)/],
  ['render host unthrottled on resume', /_render_host\?\.\s*set_throttled\?\.\(false\)/],
  ['placeholder render allowed during pause (guard)', /!is_placeholder\s*&&[\s\S]*?_dr_renders_paused\(\)/],
  ['motion/prerender pause guard exists', /motion_pause\s*=\s*is_prerender\s*&&\s*this\._dr_motion_active\?\.\(\)\s*===\s*true/],
  ['resize-in-progress pauses renders', /_dr_resize_in_progress\?\.\(\)\s*===\s*true/],
  ['live page canvas cap enforcement exists', /_enforce_live_page_canvas_cap\(/],
  ['deferred commits not flushed while paused', /if\s*\(this\._dr_renders_paused\(\)\)\s*return;/],
];
for (const [name, re] of capChecks) ok(name, re.test(render + motion + host + constants), '');

const sidebarCap = constants.match(/PDF_RENDER_SIDEBAR_MAX_INFLIGHT\s*=\s*(\d+)/);
const sidebarBudget = constants.match(/PDF_RENDER_SIDEBAR_CANVAS_BUDGET\s*=\s*(\d+)/);
stat('PDF_RENDER_SIDEBAR_MAX_INFLIGHT', sidebarCap ? sidebarCap[1] : 'NOT FOUND');
stat('PDF_RENDER_SIDEBAR_CANVAS_BUDGET', sidebarBudget ? sidebarBudget[1] : 'NOT FOUND');
const hostMax = host.match(/max_inflight\s*=\s*(\d+)/);
stat('render-host default max_inflight (source literal)', hostMax ? hostMax[1] : 'not literal/NOT FOUND');

section('3) Current-page recognition (static anomaly scan)');
const activeAssigns = [...(nav + pagesRender + motion + render + read('src/modules/pdf/reader/input.js')).matchAll(/this\.active_page_index\s*=\s*([^;]+);/g)].map(m=>m[1].trim());
stat('active_page_index assignment count (key files)', activeAssigns.length);
for (const a of activeAssigns) console.log('  - assign:', a);

const anomalies = [];
if (pagesRender.includes("if (nearest_page >= 0 && nearest_page !== this.active_page_index && has_scan_candidates) {")) {
  ok('active page updated from nearest visible/scan candidate', true);
} else {
  anomalies.push('active page nearest-page update block not found');
}
if (pagesRender.includes("Math.abs(nearest_page - this.active_page_index) > 1") && pagesRender.includes("_pending_far_target")) {
  ok('far-jump confirmation exists (>1 page needs same target twice)', true);
} else {
  anomalies.push('far-jump confirmation missing');
}
if (pagesRender.includes('has_scan_candidates = visible_pages.length > 0 || prerender_pages.length > 0') && pagesRender.includes('nearest_page >= 0 && nearest_page !== this.active_page_index && has_scan_candidates')) {
  anomalies.push('potential: when no visible/prerender candidates, active_page_index is not updated (can stay stale during transient scan gaps)');
}
if (nav.includes('this.active_page_index = index;') && nav.includes('this.page_manager.current_index = index;')) {
  ok('jump-to-page path updates both active_page_index and page_manager.current_index', true);
}
if (pagesRender.includes('this.active_page_index = nearest_page;') && pagesRender.includes('this.page_manager.current_index = nearest_page;')) {
  ok('visibility-scan path updates both active_page_index and page_manager.current_index', true);
}
if (read('src/modules/pdf/reader/input.js').includes('this.active_page_index = page_index;') && !read('src/modules/pdf/reader/input.js').includes('this.page_manager.current_index = page_index;')) {
  anomalies.push('potential: input sets active_page_index on pointer hit but does not sync page_manager.current_index (may diverge from indicator/navigation state)');
}
for (const a of anomalies) console.log('WARN  anomaly:', a);
if (anomalies.length === 0) console.log('PASS  no obvious static anomaly found');

section('4) Fast-scroll simulation (logic harness, CPU-only)');
function makeReaderHarness() {
  const events = [];
  const host = {
    throttled: false,
    max_inflight: 2,
    active: 0,
    queued: [],
    set_throttled(v) { this.throttled = !!v; events.push({ t:'throttle', v:this.throttled }); },
    can_dispatch() { return this.active < (this.throttled ? 1 : this.max_inflight); },
    try_start() { if (!this.can_dispatch()) return false; this.active++; return true; },
    finish() { this.active = Math.max(0, this.active-1); },
    cancel_queued_prerenders() { events.push({t:'cancel_queued_prerenders'}); },
  };
  const r = {
    _render_pause_until: 0,
    _dr_is_zooming: false,
    _dr_motion_active_flag: false,
    _render_resume_timer: null,
    _render_host: host,
    _dr_flip_animate_cancel() {},
    _dr_resize_in_progress() { return false; },
    _dr_motion_active() { return this._dr_motion_active_flag; },
    _dr_scroll_crossed_page: false,
    _dr_prev_visible: new Set(),
    page_manager: { pages_list: [] },
    MOUNT_IDLE_AFTER_MS: 100,
    _dr_renders_paused() {
      return this._dr_is_zooming || this._dr_resize_in_progress?.() === true || performance.now() < this._render_pause_until;
    },
    _dr_mark_render_gesture() {
      this._dr_flip_animate_cancel();
      const now = performance.now();
      const was_moving = now < (this._render_pause_until || 0);
      if (!was_moving) {
        this._dr_scroll_crossed_page = false;
        const keep_visible = new Set();
        const pages = this.page_manager?.pages_list || [];
        for (const i of this._dr_prev_visible || []) { if (pages[i]?.is_visible) keep_visible.add(i); }
        this._render_host?.cancel_queued_prerenders?.(keep_visible);
      }
      this._render_pause_until = now + 120;
      this._dr_mount_block_until = performance.now() + 100;
      this._render_host?.set_throttled?.(true);
      // timer omitted in harness
    },
    _dr_on_render_resume() {
      if (this._dr_renders_paused()) return 'reschedule';
      this._render_host?.set_throttled?.(false);
      return 'resume';
    }
  };
  return { r, host, events };
}

{
  const { r, host } = makeReaderHarness();
  // simulate fast scroll: gesture marks every 16ms for 1s
  let t = 0;
  let blocked = 0, allowed = 0;
  const origNow = performance.now;
  let now = 1000;
  performance.now = () => now;
  try {
    for (let i=0;i<60;i++) { // 960ms
      r._dr_motion_active_flag = true;
      r._dr_mark_render_gesture();
      // attempt to start renders at each frame
      for (let k=0;k<3;k++) {
        if (r._dr_renders_paused()) { blocked++; }
        else { if (host.try_start()) { allowed++; host.finish(); } else blocked++; }
      }
      now += 16;
    }
    // stop motion, wait past pause window
    r._dr_motion_active_flag = false;
    now += 130;
    const pausedAfter = r._dr_renders_paused();
    const resumed = r._dr_on_render_resume();
    stat('fast-scroll blocked render attempts (960ms)', blocked);
    stat('fast-scroll allowed render attempts (960ms)', allowed);
    ok('renders paused during fast-scroll window', allowed === 0, `allowed=${allowed}`);
    ok('pause expires after idle gap', pausedAfter === false, `pausedAfter=${pausedAfter}`);
    ok('resume unthrottles host', resumed === 'resume' && host.throttled === false, `resumed=${resumed} throttled=${host.throttled}`);
  } finally {
    performance.now = origNow;
  }
}

{
  // inflight cap simulation
  const { host } = makeReaderHarness();
  host.set_throttled(false);
  let started = 0;
  for (let i=0;i<10;i++) if (host.try_start()) started++;
  ok('inflight cap enforced (normal max=2)', started === 2, `started=${started} active=${host.active}`);
  while (host.active>0) host.finish();
  host.set_throttled(true);
  started = 0;
  for (let i=0;i<10;i++) if (host.try_start()) started++;
  ok('throttled inflight cap enforced (max=1)', started === 1, `started=${started}`);
}

section('5) CPU cost micro-benchmark (mock pipeline stages)');
function bench(name, fn, iters=2000) {
  for(let i=0;i<50;i++) fn(i);
  const t0 = performance.now();
  for(let i=0;i<iters;i++) fn(i);
  const ms = performance.now()-t0;
  console.log(`STAT  ${name}: total=${ms.toFixed(2)}ms avg=${(ms/iters*1000).toFixed(2)}us`);
}
// simulate bounds/viewport/commit bookkeeping cost
bench('desired-render-param-like math + object alloc', (i) => {
  const scale = 1 + (i%20)*0.1;
  const cssW = 800; const cssH = 1131;
  const dpr = Math.min(2, Math.max(1, windowLikeDpr(scale)));
  const outW = Math.ceil(cssW*dpr); const outH = Math.ceil(cssH*dpr);
  return outW*outH;
});
function windowLikeDpr(scale){ return scale >= 1.5 ? 2 : 1.25; }
bench('deferred-commit queue push/pop (1000 items churn)', () => {
  const q=[]; for(let i=0;i<1000;i++) q.push({page:i,bytes:1024*1024});
  while(q.length) q.pop();
}, 200);

section('6) GPU/CPU pressure estimate model (not real GPU measurement)');
function mb(bytes){ return (bytes/1024/1024).toFixed(1)+'MB'; }
for (const [label,w,h,dpr] of [['A4@1x',800,1131,1],['A4@2x',800,1131,2],['4K@2x',2160,3840,2]]) {
  const bytes = Math.ceil(w*dpr)*Math.ceil(h*dpr)*4;
  stat(`${label} single canvas RGBA`, `${Math.ceil(w*dpr)}x${Math.ceil(h*dpr)} = ${mb(bytes)}`);
  stat(`${label} 8 pages live`, mb(bytes*8));
  stat(`${label} 16 canvases budget (20 total - 4 prefetch)`, mb(bytes*16));
}
console.log('NOTE  Real GPU pressure needs browser/devtools/GPU profiler; this probe measures JS-side logic and memory estimates only.');

section('7) Related tests (targeted smoke run)');
import { spawnSync } from 'node:child_process';
const tests = [
  'tests/reader-blank-page.mjs',
  'tests/flip-render-window.mjs',
  'tests/page-base-width-cache.mjs',
  'tests/scroll-motion-page-mutation.mjs',
  'tests/render-host-scheduling.mjs',
  'tests/render-lane-scheduling.mjs',
  'tests/opt-motion-dpr-commit.mjs',
];
for (const t of tests) {
  const r = spawnSync(process.execPath, [path.join(root,t)], { cwd: root, encoding: 'utf8' });
  const out = (r.stdout||'') + (r.stderr||'');
  const last = out.trim().split(/\r?\n/).slice(-2).join(' | ');
  console.log(`${r.status===0?'PASS':'FAIL'}  ${t}  ${last}`);
}

section('8) Verdict hints');
console.log('HINT  If fast-scroll allowed render attempts > 0, pause gate is ineffective.');
console.log('HINT  If throttled inflight cap > 1, throttling is broken.');
console.log('HINT  "Current page recognition" warning means active page may lag when scan candidates are empty or input/nav paths diverge.');
console.log('HINT  For real pdf.js->display timing and GPU pressure, run in browser with performance marks around getPage/render/bitmap/commit and observe DevTools Performance/GPU memory.');
