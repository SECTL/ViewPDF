/**
 * Flow probe: batch-draw related hot costs (logic-level, no source modification).
 * Focuses on per-segment bookkeeping that happens during real-time drawing.
 * Run: node tests/annotation-probes/probe-batch-draw.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setupGlobals, bench, makeStroke, writeJsonResult } from './probe-util.mjs';
setupGlobals();
const root = process.cwd();
const penFeel = await import(pathToFileURL(path.join(root, 'src/modules/canvas/pen-feel.js')).href);

const results = [];
console.log('=== Flow: batch-draw (logic-level) ===');

// Simulate quantization + run break decision similar to batch-draw variable-width path.
function quantize(width) {
  // mirrors batch-draw quantize: 0.5 bucket <10, 1 bucket >=10
  const step = width >= 10 ? 1 : 0.5;
  return Math.round(width / step) * step;
}

results.push(bench('batch-draw width quantize (bucket rule)', { samples: 80, iters: 20000, fn: (i) => quantize(1 + (i % 120) * 0.1) }));

// Simulate per-segment processing: compute width, quantize, compare with last, maybe push
results.push(bench('batch-draw per-segment bookkeeping (quantize+compare+push)', { samples: 80, iters: 5000, fn: (i) => {
  const arr = [];
  let lastQ = -1;
  for (let k = 0; k < 10; k++) { // 10 segments chunk
    const w = 3 + Math.sin((i + k) * 0.2) * 0.8;
    const q = quantize(w);
    if (q !== lastQ) { lastQ = q; }
    arr.push(q);
  }
  return arr.length;
}, note: '10 segments' }));

// Simulate real-feel width compute + quantize per segment
results.push(bench('batch-draw per-segment real-feel+quantize', { samples: 80, iters: 2000, fn: (i) => {
  const st = { speed: 0.2, pressure: 0.5, segments: i % 20 };
  const widths = [];
  for (let k = 0; k < 10; k++) {
    const w = penFeel.segment_width(st, { base: 4, pressure: 0.45 + (k%5)*0.02, dist: 2.5, dt: 8 });
    widths.push(quantize(w));
  }
  return widths.length;
}, note: '10 segments incl pen-feel' }));

// Simulate tail pass
results.push(bench('batch-draw tail: apply_exit on 200 widths', { samples: 60, iters: 2000, fn: () => {
  const widths = Array.from({ length: 200 }, (_, i) => 2.4 + (i % 10) * 0.1);
  penFeel.apply_exit(widths, { paused: false });
  return widths[199];
}}));

// Simulate full stroke build (200 points) like batch draw produced storedWidths
results.push(bench('batch-draw simulated 200-segment stroke build (widths+points arrays)', { samples: 40, iters: 200, fn: (i) => {
  const st = { speed: 0.2, pressure: 0.5, segments: 0 };
  const storedWidths = [];
  const points = [];
  let x = 0, y = 0;
  for (let k = 0; k < 200; k++) {
    const nx = x + 1.2, ny = y + 0.6;
    const w = penFeel.segment_width(st, { base: 4, pressure: 0.5, dist: 1.34, dt: 8 });
    storedWidths.push(quantize(w));
    points.push({ fromX: x, fromY: y, toX: nx, toY: ny });
    x = nx; y = ny;
  }
  penFeel.apply_exit(storedWidths, { paused: false });
  return storedWidths.length + points.length;
}, note: 'one stroke, 200 segments'}));

results.push(bench('batch-draw simulated 1000 strokes x200 segments (build only)', { samples: 6, iters: 1, fn: () => {
  let total = 0;
  for (let s = 0; s < 1000; s++) {
    const st = { speed: 0.2, pressure: 0.5, segments: 0 };
    const storedWidths = new Array(200);
    for (let k = 0; k < 200; k++) {
      const w = penFeel.segment_width(st, { base: 4, pressure: 0.5, dist: 1.34, dt: 8 });
      storedWidths[k] = (w >= 10 ? Math.round(w) : Math.round(w * 2) / 2);
    }
    total += storedWidths.length;
  }
  return total;
}, note: '200k segments build cost (logic only)'}));

writeJsonResult(path.join(process.cwd(), 'tests/annotation-probes/results-batch-draw.json'), { when: new Date().toISOString(), results: results.map(r => ({ name: r.name, note: r.note||'', ...r.stats })) });
