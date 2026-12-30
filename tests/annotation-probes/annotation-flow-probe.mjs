/**
 * Annotation flow speed probe (no app source modification).
 * Measures each flow separately with min/avg/median/p95/max.
 *
 * Run: node tests/annotation-probes/annotation-flow-probe.mjs
 */
import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.cwd();

function makeCanvas(w = 1024, h = 1024) {
  const ctx = {
    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {},
    bezierCurveTo() {}, stroke() {}, fill() {}, clearRect() {}, rect() {}, clip() {}, closePath() {},
    setTransform() {}, translate() {}, scale() {}, rotate() {}, drawImage() {},
    fillRect() {}, strokeRect() {}, setLineDash() {}, measureText() { return { width: 8 }; },
    fillText() {}, strokeText() {}, getImageData() { return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
    putImageData() {}, createLinearGradient() { return { addColorStop() {} }; },
    isPointInPath() { return false; },
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    globalAlpha: 1, globalCompositeOperation: 'source-over', lineWidth: 1, lineCap: 'round', lineJoin: 'round',
    strokeStyle: '#000', fillStyle: '#000', imageSmoothingEnabled: true, imageSmoothingQuality: 'high', filter: 'none'
  };
  return { width: w, height: h, style: {}, getContext() { return ctx; } };
}

function setupGlobals() {
  globalThis.window = globalThis;
  globalThis.document = { createElement() { return makeCanvas(256, 256); }, body: { appendChild() {} }, documentElement: { style: {} } };
  globalThis.performance = performance;
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.devicePixelRatio = 2;
  globalThis.Path2D = class { moveTo() {} lineTo() {} quadraticCurveTo() {} bezierCurveTo() {} closePath() {} rect() {} arc() {} };
  globalThis.OffscreenCanvas = class { constructor(w, h) { return makeCanvas(w, h); } };
}
setupGlobals();

const penFeel = await import(pathToFileURL(path.join(root, 'src/modules/canvas/pen-feel.js')).href);
const sr = await import(pathToFileURL(path.join(root, 'src/modules/canvas/stroke-renderer.js')).href);

function stats(samples) {
  const a = samples.slice().sort((x, y) => x - y);
  const sum = a.reduce((s, v) => s + v, 0);
  const pick = (p) => a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))];
  return { n: a.length, min: a[0], avg: sum / a.length, median: pick(0.5), p95: pick(0.95), max: a[a.length - 1] };
}
function fmtMs(x) { return x.toFixed(3); }
function fmtUs(x) { return (x * 1000).toFixed(2); }
function printResult(r) {
  const s = r.stats;
  console.log(`${r.name}`);
  console.log(`  n=${s.n}  min=${fmtMs(s.min)}ms  avg=${fmtMs(s.avg)}ms  median=${fmtMs(s.median)}ms  p95=${fmtMs(s.p95)}ms  max=${fmtMs(s.max)}ms  avg/iter=${fmtUs(s.avg)}us  ${r.note || ''}`);
}
function bench(name, { warmup = 20, samples = 40, iters = 1000, fn, note = '' }) {
  for (let i = 0; i < warmup; i++) fn(i);
  const out = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn(i);
    out.push((performance.now() - t0) / iters);
  }
  const r = { name, stats: stats(out), note };
  printResult(r);
  return r;
}
async function benchAsync(name, { warmup = 2, samples = 20, iters = 10, fn, note = '' }) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const out = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) await fn(i);
    out.push((performance.now() - t0) / iters);
  }
  const r = { name, stats: stats(out), note };
  printResult(r);
  return r;
}

function makeStroke(seed, pts = 200, spread = 1600, stepWidthEvery = 1) {
  const points = []; const stored = []; let x = (seed * 37) % spread, y = (seed * 53) % spread;
  for (let i = 0; i < pts; i++) {
    const nx = x + 1.2 + (i % 3) * 0.2;
    const ny = y + Math.sin((seed + i) / 7) * 1.5;
    points.push({ fromX: x, fromY: y, toX: nx, toY: ny });
    stored.push(2.2 + ((Math.floor(i / stepWidthEvery) + seed) % 10) * 0.15);
    x = nx; y = ny;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.fromX < minX) minX = p.fromX; if (p.fromY < minY) minY = p.fromY;
    if (p.toX < minX) minX = p.toX; if (p.toY < minY) minY = p.toY;
    if (p.fromX > maxX) maxX = p.fromX; if (p.fromY > maxY) maxY = p.fromY;
    if (p.toX > maxX) maxX = p.toX; if (p.toY > maxY) maxY = p.toY;
  }
  return {
    type: 'draw', color: '#1a1a1a', lineWidth: 3,
    points, storedWidths: stored, variableWidths: stored.slice(),
    bounds: { minX, minY, maxX, maxY }
  };
}

function maxWidthScanBoth(stroke) {
  let maxWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
  for (const widths of [stroke.storedWidths, stroke.variableWidths]) {
    if (!widths) continue;
    for (let i = 0; i < widths.length; i++) if (widths[i] > maxWidth) maxWidth = widths[i];
  }
  return maxWidth;
}
function maxWidthScanOne(stroke) {
  let maxWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
  const widths = (stroke.storedWidths && stroke.storedWidths.length)
    ? stroke.storedWidths : (stroke.variableWidths && stroke.variableWidths.length ? stroke.variableWidths : null);
  if (widths) for (let i = 0; i < widths.length; i++) if (widths[i] > maxWidth) maxWidth = widths[i];
  return maxWidth;
}

async function main() {
  const results = [];
  console.log('=== Annotation Flow Probe (mock canvas, no source modification) ===');
  console.log(`Node=${process.version}  platform=${process.platform}  arch=${process.arch}`);
  console.log('');

  // F1 pen-feel
  results.push(bench('F1 pen-feel.segment_width', { samples: 60, iters: 5000, fn: (i) => {
    const st = { speed: 0.2, pressure: 0.5, segments: i % 20 };
    penFeel.segment_width(st, { base: 4, pressure: 0.45 + (i % 10) * 0.01, dist: 2.5, dt: 8 });
  }, note: '(per segment)' }));
  results.push(bench('F1 pen-feel.width_ease', { samples: 60, iters: 20000, fn: (i) => penFeel.width_ease((i % 100) / 100) }));
  results.push(bench('F1 pen-feel.pressure_factor', { samples: 60, iters: 20000, fn: (i) => penFeel.pressure_factor((i % 100) / 100) }));

  // F2 input save-point logic
  results.push(bench('F2 save-point (batch_draw present: bounds+points only)', { samples: 60, iters: 5000, fn: (i) => {
    const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    const from_x = i * 0.5, from_y = i * 0.3, to_x = from_x + 1, to_y = from_y + 1;
    if (from_x < bounds.minX) bounds.minX = from_x; if (from_y < bounds.minY) bounds.minY = from_y;
    if (from_x > bounds.maxX) bounds.maxX = from_x; if (from_y > bounds.maxY) bounds.maxY = from_y;
    if (to_x < bounds.minX) bounds.minX = to_x; if (to_y < bounds.minY) bounds.minY = to_y;
    if (to_x > bounds.maxX) bounds.maxX = to_x; if (to_y > bounds.maxY) bounds.maxY = to_y;
    const points = [];
    points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
  }, note: '(new path)' }));
  results.push(bench('F2 save-point (legacy: bounds+pressure width+variableWidths+points)', { samples: 60, iters: 5000, fn: (i) => {
    const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
    const from_x = i * 0.5, from_y = i * 0.3, to_x = from_x + 1, to_y = from_y + 1;
    if (from_x < bounds.minX) bounds.minX = from_x; if (from_y < bounds.minY) bounds.minY = from_y;
    if (from_x > bounds.maxX) bounds.maxX = from_x; if (from_y > bounds.maxY) bounds.maxY = from_y;
    if (to_x < bounds.minX) bounds.minX = to_x; if (to_y < bounds.minY) bounds.minY = to_y;
    if (to_x > bounds.maxX) bounds.maxX = to_x; if (to_y > bounds.maxY) bounds.maxY = to_y;
    const variableWidths = []; const p = 0.5; variableWidths.push(3 * (0.9 + p * 0.2));
    const points = []; points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
  }, note: '(old path reference)' }));

  // F3 command create
  results.push(bench('F3 command object create (draw)', { samples: 60, iters: 10000, fn: (i) => {
    const cmd = { type: 'draw', fromX: i, fromY: i, toX: i + 1, toY: i + 1, color: '#111', lineWidth: 3, pressure: 0.5 };
    return cmd.type;
  }}));

  // F4 stroke-renderer: width-run sensitivity
  const ctx = makeCanvas(1024, 1024).getContext('2d');
  const s200_run1 = makeStroke(1, 200, 1600, 1);
  const s200_run10 = makeStroke(2, 200, 1600, 10);
  const s200_run50 = makeStroke(3, 200, 1600, 50);
  results.push(await benchAsync('F4 render 1 stroke x200 (width change every 1pt)', { samples: 30, iters: 20, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [s200_run1], { penManager: null }); } }));
  results.push(await benchAsync('F4 render 1 stroke x200 (width change every 10pt)', { samples: 30, iters: 20, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [s200_run10], { penManager: null }); } }));
  results.push(await benchAsync('F4 render 1 stroke x200 (width change every 50pt)', { samples: 30, iters: 20, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [s200_run50], { penManager: null }); } }));

  // F5 full render 1000x200
  const strokes1000 = Array.from({ length: 1000 }, (_, i) => makeStroke(i, 200, 1600, 1));
  results.push(await benchAsync('F5 full render 1000 strokes x200 (cold cache)', { samples: 8, iters: 1, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, strokes1000, { penManager: null }); }, note: '(200k points)' }));
  results.push(await benchAsync('F5 full render 1000 strokes x200 (warm cache)', { samples: 12, iters: 1, fn: async () => { await sr.renderStrokesToContext(ctx, strokes1000, { penManager: null }); }, note: '(200k points)' }));

  // F6 incremental
  const newStroke = makeStroke(9999, 200, 1600, 1);
  results.push(await benchAsync('F6 incremental +1 stroke x200 (1 tile, cold)', { samples: 40, iters: 10, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); } }));
  results.push(await benchAsync('F6 incremental +1 stroke x200 (4 tiles, cold)', { samples: 40, iters: 5, fn: async () => { sr.invalidate_stroke_path_cache(); for (let t = 0; t < 4; t++) await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); } }));
  results.push(await benchAsync('F6 incremental +1 stroke x200 (1 tile, warm)', { samples: 40, iters: 20, fn: async () => { await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); } }));

  // F7 subset rebuild
  const subset = strokes1000.filter((_, i) => i % 13 === 0);
  results.push(await benchAsync(`F7 tile rebuild subset ${subset.length} strokes x200 (cold)`, { samples: 20, iters: 2, fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, subset, { penManager: null }); } }));
  results.push(await benchAsync(`F7 tile rebuild subset ${subset.length} strokes x200 (warm)`, { samples: 30, iters: 2, fn: async () => { await sr.renderStrokesToContext(ctx, subset, { penManager: null }); } }));

  // F8 maxWidth
  const s200 = strokes1000[0];
  results.push(bench('F8 maxWidth scan stored+variable (200pts)', { samples: 60, iters: 5000, fn: () => maxWidthScanBoth(s200) }));
  results.push(bench('F8 maxWidth scan stored only (200pts)', { samples: 60, iters: 5000, fn: () => maxWidthScanOne(s200) }));
  results.push(bench('F8 maxWidth precomputed field access', { samples: 60, iters: 20000, fn: () => { const s = s200; return Number.isFinite(s.maxRenderWidth) ? s.maxRenderWidth : 0; } }));

  // F9 commit-like precompute
  results.push(bench('F9 commit precompute maxRenderWidth (200pts storedWidths)', { samples: 60, iters: 5000, fn: () => {
    const stroke = s200;
    const widthsForMax = (stroke.storedWidths && stroke.storedWidths.length === stroke.points.length) ? stroke.storedWidths : null;
    let maxRenderWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
    if (widthsForMax) { for (let i = 0; i < widthsForMax.length; i++) { const w = widthsForMax[i]; if (w > maxRenderWidth) maxRenderWidth = w; } }
    stroke.maxRenderWidth = maxRenderWidth;
  }, note: '(once per stroke submit)' }));

  // summary JSON
  const summary = results.map(r => ({ name: r.name, ...r.stats, note: r.note || '' }));
  const out = path.join(root, 'tests/annotation-probes/last-result.json');
  fs.writeFileSync(out, JSON.stringify({ when: new Date().toISOString(), node: process.version, results: summary }, null, 2));
  console.log('');
  console.log(`Wrote ${out}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
