/**
 * Stroke-renderer run segmentation should not break on micro width jitter.
 * (High-yield perf: fewer ctx.stroke() calls for variable-width strokes.)
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let pass = 0, fail = 0;
function ok(name, cond, msg='') { if (cond) { pass++; console.log('PASS  ' + name); } else { fail++; console.log('FAIL  ' + name + (msg?'  '+msg:'')); } }

globalThis.window = globalThis;
globalThis.document = { createElement() { return { getContext(){ return null; }, width:0, height:0, style:{} }; } };
globalThis.Path2D = class { moveTo(){} lineTo(){} quadraticCurveTo(){} bezierCurveTo(){} closePath(){} rect(){} };

function makeCtx() {
  let strokeCalls = 0;
  const widths = [];
  const ctx = {
    save(){}, restore(){}, beginPath(){}, moveTo(){}, lineTo(){}, quadraticCurveTo(){},
    bezierCurveTo(){}, fill(){}, clearRect(){}, rect(){}, clip(){}, closePath(){},
    setTransform(){}, translate(){}, scale(){}, rotate(){}, drawImage(){},
    setLineDash(){}, measureText(){ return {width:8}; }, fillText(){}, strokeText(){},
    getTransform(){ return {a:1,b:0,c:0,d:1,e:0,f:0}; },
    globalAlpha:1, globalCompositeOperation:'source-over', lineCap:'round', lineJoin:'round',
    strokeStyle:'#000', fillStyle:'#000', imageSmoothingEnabled:true, imageSmoothingQuality:'high',
    shadowColor:'', shadowBlur:0, shadowOffsetX:0, shadowOffsetY:0,
    _lineWidth:1,
    get lineWidth(){ return this._lineWidth; },
    set lineWidth(v){ this._lineWidth = v; widths.push(v); },
    stroke(){ strokeCalls++; },
  };
  return { ctx, get strokeCalls(){ return strokeCalls; }, widths };
}

const sr = await import(pathToFileURL(path.join(process.cwd(), 'src/modules/canvas/stroke-renderer.js')).href);

function makeStroke(widths) {
  const points = [];
  let x = 0, y = 0;
  for (let i = 0; i < widths.length; i++) {
    const nx = x + 1.5, ny = y + 0.5;
    points.push({ fromX:x, fromY:y, toX:nx, toY:ny });
    x = nx; y = ny;
  }
  return { type:'draw', color:'#000', lineWidth:3, points, storedWidths: widths.slice(), bounds:{minX:0,minY:0,maxX:x+5,maxY:y+5} };
}

async function render(stroke) {
  sr.invalidate_stroke_path_cache();
  const m = makeCtx();
  await sr.renderStrokesToContext(m.ctx, [stroke], { penManager: null });
  return m;
}

// Case 1: realistic noisy-slow-drift widths (real pen-feel like): small noise around a slowly changing center.
// Should merge into few runs, not one per point.
{
  const widths = Array.from({length:200}, (_,i)=> {
    const center = 2.8 + Math.sin(i / 40) * 0.3; // slow drift 2.5..3.1
    const noise = ((i % 5) - 2) * 0.04;            // tiny jitter +/-0.08
    return center + noise;
  });
  const m = await render(makeStroke(widths));
  ok('noisy slow-drift 200pts merges into <=10 runs', m.strokeCalls <= 10, 'strokeCalls=' + m.strokeCalls);
}

// Case 1b: sawtooth stepping (adversarial) should not explode.
{
  const widths = Array.from({length:200}, (_,i)=> 2.2 + (i % 10) * 0.15);
  const m = await render(makeStroke(widths));
  ok('sawtooth 200pts does not explode (<=80 runs)', m.strokeCalls <= 80, 'strokeCalls=' + m.strokeCalls);
}

// Case 2: real width change should still split.
{
  const widths = [...Array(50).fill(2), ...Array(50).fill(6), ...Array(50).fill(2)];
  const m = await render(makeStroke(widths));
  ok('large width steps still split into 3 runs', m.strokeCalls === 3, 'strokeCalls=' + m.strokeCalls);
}

// Case 3: gradual but meaningful change should not collapse into one giant wrong width.
{
  const widths = Array.from({length:100}, (_,i)=> 2 + i*0.05); // 2.0 -> 6.95
  const m = await render(makeStroke(widths));
  ok('gradual large change produces multiple runs (>=4)', m.strokeCalls >= 4, 'strokeCalls=' + m.strokeCalls);
  ok('gradual large change does not explode (>120 is bad)', m.strokeCalls <= 30, 'strokeCalls=' + m.strokeCalls);
}

// Case 4: constant width fast path unaffected.
{
  const stroke = makeStroke(Array(100).fill(3));
  delete stroke.storedWidths; delete stroke.variableWidths;
  const m = await render(stroke);
  ok('constant width uses single stroke call', m.strokeCalls === 1, 'strokeCalls=' + m.strokeCalls);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
