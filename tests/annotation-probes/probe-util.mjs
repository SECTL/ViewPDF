import fs from 'node:fs';
import path from 'node:path';
import { performance as perfHooksPerformance } from 'node:perf_hooks';

export function makeCtx(w = 1024, h = 1024) {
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
    strokeStyle: '#000', fillStyle: '#000', shadowColor: '', shadowBlur: 0, shadowOffsetX: 0, shadowOffsetY: 0,
    imageSmoothingEnabled: true, imageSmoothingQuality: 'high', filter: 'none'
  };
  return ctx;
}
export function makeCanvas(w = 1024, h = 1024) {
  const ctx = makeCtx(w, h);
  return { width: w, height: h, style: {}, getContext() { return ctx; }, toDataURL() { return 'data:,'; }, remove() {} };
}
export function setupGlobals() {
  globalThis.window = globalThis;
  globalThis.document = { createElement() { return makeCanvas(256, 256); }, body: { appendChild() {}, removeChild() {} }, documentElement: { style: {} } };
  globalThis.performance = perfHooksPerformance;
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  globalThis.devicePixelRatio = 2;
  globalThis.Path2D = class { moveTo() {} lineTo() {} quadraticCurveTo() {} bezierCurveTo() {} closePath() {} rect() {} arc() {} };
  globalThis.OffscreenCanvas = class { constructor(w, h) { return makeCanvas(w, h); } };
  return { makeCanvas, makeCtx };
}
export function stats(samples) {
  const a = samples.slice().sort((x, y) => x - y);
  const sum = a.reduce((s, v) => s + v, 0);
  const pick = (p) => a[Math.min(a.length - 1, Math.floor((a.length - 1) * p))];
  const mean = sum / a.length;
  const variance = a.reduce((s, v) => s + (v - mean) * (v - mean), 0) / a.length;
  return { n: a.length, min: a[0], avg: mean, median: pick(0.5), p95: pick(0.95), p99: pick(0.99), max: a[a.length - 1], stddev: Math.sqrt(variance) };
}
export function fmtMs(x) { return Number(x).toFixed(4); }
export function fmtUs(x) { return (Number(x) * 1000).toFixed(2); }
export function printResult(r) {
  const s = r.stats;
  console.log(`${r.name}`);
  console.log(`  n=${s.n}  min=${fmtMs(s.min)}ms  avg=${fmtMs(s.avg)}ms  median=${fmtMs(s.median)}ms  p95=${fmtMs(s.p95)}ms  p99=${fmtMs(s.p99)}ms  max=${fmtMs(s.max)}ms  std=${fmtMs(s.stddev)}ms  avg/iter=${fmtUs(s.avg)}us${r.note ? '  ' + r.note : ''}`);
  return r;
}
export function bench(name, { warmup = 30, samples = 60, iters = 1000, fn, note = '' }) {
  for (let i = 0; i < warmup; i++) fn(i);
  const out = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) fn(i);
    out.push((performance.now() - t0) / iters);
  }
  return printResult({ name, stats: stats(out), note, kind: 'sync' });
}
export async function benchAsync(name, { warmup = 3, samples = 30, iters = 5, fn, note = '' }) {
  for (let i = 0; i < warmup; i++) await fn(i);
  const out = [];
  for (let s = 0; s < samples; s++) {
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) await fn(i);
    out.push((performance.now() - t0) / iters);
  }
  return printResult({ name, stats: stats(out), note, kind: 'async' });
}
export function makeStroke(seed, pts = 200, spread = 1600, stepWidthEvery = 1, opts = {}) {
  const points = []; const stored = []; let x = (seed * 37) % spread, y = (seed * 53) % spread;
  const pressureMode = opts.pressureMode || 'variable';
  for (let i = 0; i < pts; i++) {
    const nx = x + 1.2 + (i % 3) * 0.2;
    const ny = y + Math.sin((seed + i) / 7) * 1.5;
    points.push({ fromX: x, fromY: y, toX: nx, toY: ny });
    if (pressureMode === 'const') stored.push(3);
    else stored.push(2.2 + ((Math.floor(i / stepWidthEvery) + seed) % 10) * 0.15);
    x = nx; y = ny;
  }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of points) {
    if (p.fromX < minX) minX = p.fromX; if (p.fromY < minY) minY = p.fromY;
    if (p.toX < minX) minX = p.toX; if (p.toY < minY) minY = p.toY;
    if (p.fromX > maxX) maxX = p.fromX; if (p.fromY > maxY) maxY = p.fromY;
    if (p.toX > maxX) maxX = p.toX; if (p.toY > maxY) maxY = p.toY;
  }
  const stroke = {
    type: opts.type || 'draw', color: opts.color || '#1a1a1a', lineWidth: opts.lineWidth ?? 3,
    points, bounds: { minX, minY, maxX, maxY },
  };
  if (stroke.type === 'erase') { stroke.eraserSize = opts.eraserSize ?? 18; }
  if (opts.includeStoredWidths !== false) stroke.storedWidths = stored;
  if (opts.includeVariableWidths) stroke.variableWidths = stored.slice();
  if (opts.maxRenderWidth) stroke.maxRenderWidth = opts.maxRenderWidth;
  return stroke;
}
export function makeStrokes(count, pts = 200, opts = {}) {
  return Array.from({ length: count }, (_, i) => makeStroke(i + (opts.seedBase || 0), pts, opts.spread || 1600, opts.stepWidthEvery ?? 1, opts));
}
export function writeJsonResult(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(payload, null, 2));
}
export { performance } from 'node:perf_hooks';
