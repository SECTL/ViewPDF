/**
 * KEY PROBE (requested): 1000 strokes x 200 points
 * Measures: full render cost and incremental render cost.
 * No source modification.
 *
 * Run: node tests/annotation-probes/probe-1000x200-full-vs-incremental.mjs
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setupGlobals, makeCanvas, benchAsync, makeStroke, makeStrokes, writeJsonResult } from './probe-util.mjs';

const root = process.cwd();
setupGlobals();

const sr = await import(pathToFileURL(path.join(root, 'src/modules/canvas/stroke-renderer.js')).href);

const STROKES = 1000;
const POINTS = 200;
const strokes = makeStrokes(STROKES, POINTS, { spread: 1600, stepWidthEvery: 1 }); // real-feel-like variable widths
const newStroke = makeStroke(999999, POINTS, 1600, 1);

const ctx = makeCanvas(2048, 2048).getContext('2d');

const results = [];
console.log('=== KEY PROBE: 1000 strokes x 200 points (full vs incremental) ===');
console.log(`strokes=${STROKES} pointsPerStroke=${POINTS} totalPoints=${STROKES * POINTS}`);
console.log('note: mock 2D context (no real GPU raster). Use for relative comparison / flow cost isolation.');
console.log('');

results.push(await benchAsync('FULL render: 1000x200 all strokes -> 1 ctx (cold cache)', {
  warmup: 1, samples: 10, iters: 1,
  fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, strokes, { penManager: null }); },
  note: '(full rebuild baseline)'
}));
results.push(await benchAsync('FULL render: 1000x200 all strokes -> 1 ctx (warm cache)', {
  warmup: 2, samples: 15, iters: 1,
  fn: async () => { await sr.renderStrokesToContext(ctx, strokes, { penManager: null }); },
  note: '(path cache warm)'
}));

results.push(await benchAsync('INCREMENTAL render: +1 stroke x200 -> 1 tile ctx (cold cache)', {
  warmup: 5, samples: 60, iters: 10,
  fn: async () => { sr.invalidate_stroke_path_cache(); await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); },
  note: '(new stroke added, 1 tile)'
}));
results.push(await benchAsync('INCREMENTAL render: +1 stroke x200 -> 1 tile ctx (warm cache)', {
  warmup: 10, samples: 60, iters: 20,
  fn: async () => { await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); },
  note: '(same stroke object cached)'
}));
results.push(await benchAsync('INCREMENTAL render: +1 stroke x200 -> 4 tiles (cold cache)', {
  warmup: 3, samples: 40, iters: 5,
  fn: async () => { sr.invalidate_stroke_path_cache(); for (let t = 0; t < 4; t++) await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); },
  note: '(stroke spans 4 tiles)'
}));
results.push(await benchAsync('INCREMENTAL render: +1 stroke x200 -> 9 tiles (cold cache)', {
  warmup: 2, samples: 30, iters: 3,
  fn: async () => { sr.invalidate_stroke_path_cache(); for (let t = 0; t < 9; t++) await sr.renderStrokesToContext(ctx, [newStroke], { penManager: null }); },
  note: '(worst-ish tile span case)'
}));

// Also report per-stroke cost derived
const fullCold = results[0].stats.avg;
const fullWarm = results[1].stats.avg;
const inc1Cold = results[2].stats.avg;
const inc1Warm = results[3].stats.avg;
const inc4Cold = results[4].stats.avg;
console.log('');
console.log('--- Derived ---');
console.log(`full cold avg: ${fullCold.toFixed(4)} ms total | ${(fullCold / STROKES * 1000).toFixed(2)} us/stroke`);
console.log(`full warm avg: ${fullWarm.toFixed(4)} ms total | ${(fullWarm / STROKES * 1000).toFixed(2)} us/stroke`);
console.log(`incremental 1-tile cold avg: ${inc1Cold.toFixed(4)} ms/stroke`);
console.log(`incremental 1-tile warm avg: ${inc1Warm.toFixed(4)} ms/stroke`);
console.log(`incremental 4-tile cold avg: ${inc4Cold.toFixed(4)} ms/stroke`);
console.log(`ratio full(cold)/incremental(1-tile cold): ${(fullCold / inc1Cold).toFixed(1)}x`);
console.log(`ratio full(warm)/incremental(1-tile warm): ${(fullWarm / inc1Warm).toFixed(1)}x`);

const out = path.join(root, 'tests/annotation-probes/results-1000x200-full-vs-incremental.json');
writeJsonResult(out, {
  when: new Date().toISOString(),
  node: process.version,
  platform: process.platform,
  arch: process.arch,
  case: { strokes: STROKES, pointsPerStroke: POINTS, totalPoints: STROKES * POINTS },
  derived: {
    fullColdMs: fullCold,
    fullWarmMs: fullWarm,
    fullColdUsPerStroke: fullCold / STROKES * 1000,
    fullWarmUsPerStroke: fullWarm / STROKES * 1000,
    incremental1TileColdMs: inc1Cold,
    incremental1TileWarmMs: inc1Warm,
    incremental4TileColdMs: inc4Cold,
    ratioFullColdToIncremental1TileCold: fullCold / inc1Cold,
    ratioFullWarmToIncremental1TileWarm: fullWarm / inc1Warm,
  },
  results: results.map(r => ({ name: r.name, note: r.note, ...r.stats }))
});
console.log(`Wrote ${out}`);
