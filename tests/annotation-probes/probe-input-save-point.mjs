/**
 * Flow probe: input save-point path (hot path during drawing).
 * Compares legacy per-point width calc vs current batch_draw-present path.
 * Run: node tests/annotation-probes/probe-input-save-point.mjs
 */
import path from 'node:path';
import { setupGlobals, bench, writeJsonResult } from './probe-util.mjs';
setupGlobals();

const results = [];
console.log('=== Flow: input save-point (per point) ===');

function savePointNewPath(i) {
  // mirrors current code when this.batch_draw exists
  const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
  const from_x = i * 0.5, from_y = i * 0.3, to_x = from_x + 1.2, to_y = from_y + 0.8;
  if (from_x < bounds.minX) bounds.minX = from_x; if (from_y < bounds.minY) bounds.minY = from_y;
  if (from_x > bounds.maxX) bounds.maxX = from_x; if (from_y > bounds.maxY) bounds.maxY = from_y;
  if (to_x < bounds.minX) bounds.minX = to_x; if (to_y < bounds.minY) bounds.minY = to_y;
  if (to_x > bounds.maxX) bounds.maxX = to_x; if (to_y > bounds.maxY) bounds.maxY = to_y;
  // no variableWidths push (batch_draw path)
  const points = [];
  points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
  return points.length;
}
function savePointLegacyPath(i) {
  const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
  const from_x = i * 0.5, from_y = i * 0.3, to_x = from_x + 1.2, to_y = from_y + 0.8;
  if (from_x < bounds.minX) bounds.minX = from_x; if (from_y < bounds.minY) bounds.minY = from_y;
  if (from_x > bounds.maxX) bounds.maxX = from_x; if (from_y > bounds.maxY) bounds.maxY = from_y;
  if (to_x < bounds.minX) bounds.minX = to_x; if (to_y < bounds.minY) bounds.minY = to_y;
  if (to_x > bounds.maxX) bounds.maxX = to_x; if (to_y > bounds.maxY) bounds.maxY = to_y;
  const variableWidths = [];
  let currentWidth = 3;
  const p = 0.5;
  currentWidth = 3 * (0.9 + p * 0.2);
  currentWidth *= 1; // inv scale
  variableWidths.push(currentWidth);
  const points = [];
  points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
  return points.length + variableWidths.length;
}
function savePointLegacyNoBatchDrawSim(i) {
  // simulates current !batch_draw branch (after fix)
  const bounds = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
  const stroke = { lineWidth: 3, variableWidths: [], points: [], bounds, type: 'draw' };
  const from_x = i * 0.5, from_y = i * 0.3, to_x = from_x + 1.2, to_y = from_y + 0.8;
  const b = stroke.bounds;
  if (from_x < b.minX) b.minX = from_x; if (from_y < b.minY) b.minY = from_y;
  if (from_x > b.maxX) b.maxX = from_x; if (from_y > b.maxY) b.maxY = from_y;
  if (to_x < b.minX) b.minX = to_x; if (to_y < b.minY) b.minY = to_y;
  if (to_x > b.maxX) b.maxX = to_x; if (to_y > b.maxY) b.maxY = to_y;
  let currentWidth = stroke.lineWidth;
  const p = 0.5;
  currentWidth = stroke.lineWidth * (0.9 + p * 0.2);
  const inv = 1;
  currentWidth *= inv;
  stroke.variableWidths.push(currentWidth);
  stroke.points.push({ fromX: from_x, fromY: from_y, toX: to_x, toY: to_y });
  return stroke.points.length;
}

results.push(bench('input._save_stroke_point hot path (batch_draw present, current)', { samples: 80, iters: 10000, fn: savePointNewPath }));
results.push(bench('input._save_stroke_point legacy (old behavior reference)', { samples: 80, iters: 10000, fn: savePointLegacyPath }));
results.push(bench('input._save_stroke_point no-batch_draw fallback (current code shape)', { samples: 80, iters: 10000, fn: savePointLegacyNoBatchDrawSim }));

// aggregate: 200-point stroke / 1000 strokes
results.push(bench('aggregate: 200 points save-point (batch_draw present)', { samples: 60, iters: 200, fn: (i) => { for (let k=0;k<200;k++) savePointNewPath(i+k); } , note:'(one stroke)'}));
results.push(bench('aggregate: 1000 strokes x 200 points save-point (batch_draw present)', { samples: 10, iters: 1, fn: () => { for (let s=0;s<1000;s++) for (let k=0;k<200;k++) savePointNewPath(s+k); }, note:'(200k points total)'}));

writeJsonResult(path.join(process.cwd(), 'tests/annotation-probes/results-input-save-point.json'), { when: new Date().toISOString(), results: results.map(r => ({ name: r.name, note: r.note||'', ...r.stats })) });
