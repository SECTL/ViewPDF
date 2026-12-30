/**
 * Flow probe: submit/commit cost (no DOM, logic-only).
 * Measures storedWidths handoff + maxRenderWidth precompute.
 * Run: node tests/annotation-probes/probe-submit-commit.mjs
 */
import path from 'node:path';
import { setupGlobals, bench, makeStroke, writeJsonResult } from './probe-util.mjs';
setupGlobals();

const results = [];
console.log('=== Flow: submit/commit (logic only) ===');

function submitPrecompute(stroke) {
  const widthsForMax = (stroke.storedWidths && stroke.storedWidths.length === stroke.points.length)
    ? stroke.storedWidths
    : (stroke.variableWidths && stroke.variableWidths.length === stroke.points.length ? stroke.variableWidths : null);
  let maxRenderWidth = Math.max(stroke.lineWidth || 5, stroke.eraserSize || 5);
  if (widthsForMax) {
    for (let i = 0; i < widthsForMax.length; i++) {
      const w = widthsForMax[i];
      if (w > maxRenderWidth) maxRenderWidth = w;
    }
  }
  stroke.maxRenderWidth = maxRenderWidth;
  return maxRenderWidth;
}

const s200 = makeStroke(1, 200, 1600, 1, { includeVariableWidths: false });
const s200both = makeStroke(2, 200, 1600, 1, { includeVariableWidths: true });
const s40 = makeStroke(3, 40, 800, 1, { includeVariableWidths: false });

results.push(bench('submit: maxRenderWidth precompute (200pts, storedWidths only)', { samples: 80, iters: 5000, fn: () => submitPrecompute(s200) }));
results.push(bench('submit: maxRenderWidth precompute (200pts, fallback to variableWidths)', { samples: 80, iters: 5000, fn: () => submitPrecompute({ ...s200both, storedWidths: null }) }));
results.push(bench('submit: maxRenderWidth precompute (40pts)', { samples: 80, iters: 10000, fn: () => submitPrecompute(s40) }));

results.push(bench('submit: storedWidths handoff reference assign (no copy)', { samples: 80, iters: 20000, fn: () => {
  const stroke = { points: new Array(200) };
  const stored_widths = new Array(200).fill(3);
  if (stored_widths && stored_widths.length === stroke.points.length) stroke.storedWidths = stored_widths;
  return stroke.storedWidths.length;
}}));
results.push(bench('submit: old copy style slice(200pts) [reference cost]', { samples: 80, iters: 20000, fn: () => {
  const stored_widths = new Array(200).fill(3);
  const copy = stored_widths.slice();
  return copy.length;
}}));

results.push(bench('submit: full logic for 1000 strokes x200 (precompute only)', { samples: 10, iters: 1, fn: () => {
  for (let i=0;i<1000;i++) { const s = makeStroke(i,200,1600,1,{includeVariableWidths:false}); submitPrecompute(s); }
}, note: 'includes stroke creation cost (upper-bound synthetic)'}));

writeJsonResult(path.join(process.cwd(), 'tests/annotation-probes/results-submit-commit.json'), { when: new Date().toISOString(), results: results.map(r => ({ name: r.name, note: r.note||'', ...r.stats })) });
