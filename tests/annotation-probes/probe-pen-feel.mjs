/**
 * Flow probe: pen-feel computation (per-segment / per-stroke tail).
 * Run: node tests/annotation-probes/probe-pen-feel.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setupGlobals, bench, writeJsonResult } from './probe-util.mjs';
setupGlobals();
const root = process.cwd();
const penFeel = await import(pathToFileURL(path.join(root, 'src/modules/canvas/pen-feel.js')).href);

const results = [];
console.log('=== Flow: pen-feel ===');
results.push(bench('pen-feel.segment_width (steady)', { samples: 80, iters: 5000, fn: (i) => {
  const st = { speed: 0.2, pressure: 0.5, segments: i % 20 };
  penFeel.segment_width(st, { base: 4, pressure: 0.5, dist: 2.5, dt: 8 });
}}));
results.push(bench('pen-feel.segment_width (fast jitter pressure)', { samples: 80, iters: 5000, fn: (i) => {
  const st = { speed: 0.8, pressure: 0.4 + (i % 5) * 0.1, segments: i % 20 };
  penFeel.segment_width(st, { base: 4, pressure: 0.1 + (i % 9) * 0.1, dist: 8, dt: 6 });
}}));
results.push(bench('pen-feel.width_ease', { samples: 80, iters: 20000, fn: (i) => penFeel.width_ease((i % 1000) / 1000) }));
results.push(bench('pen-feel.pressure_factor', { samples: 80, iters: 20000, fn: (i) => penFeel.pressure_factor((i % 1000) / 1000) }));
results.push(bench('pen-feel.speed_factor', { samples: 80, iters: 20000, fn: (i) => penFeel.speed_factor((i % 100) * 0.05, 4) }));
results.push(bench('pen-feel.tip_entry (first 20 segments)', { samples: 80, iters: 20000, fn: (i) => penFeel.tip_entry(i % 20) }));
results.push(bench('pen-feel.apply_exit (200 widths)', { samples: 60, iters: 1000, fn: () => {
  const widths = Array.from({ length: 200 }, (_, i) => 2 + i * 0.01);
  penFeel.apply_exit(widths, { paused: false });
}}));
results.push(bench('pen-feel.apply_exit (200 widths, paused)', { samples: 60, iters: 1000, fn: () => {
  const widths = Array.from({ length: 200 }, (_, i) => 2 + i * 0.01);
  penFeel.apply_exit(widths, { paused: true });
}}));

writeJsonResult(path.join(process.cwd(), 'tests/annotation-probes/results-pen-feel.json'), { when: new Date().toISOString(), results: results.map(r => ({ name: r.name, note: r.note||'', ...r.stats })) });
