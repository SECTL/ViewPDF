import fs from 'fs';
import vm from 'vm';

const src = fs.readFileSync('src/modules/canvas/batch-draw.js', 'utf8');
const pen = fs.readFileSync('src/modules/canvas/pen-feel.js', 'utf8');

function makeSandbox() {
  const sandbox = { console, performance: { now: () => sandbox.__now }, window: {}, globalThis: null, DRAW_CONFIG: { penRealFeelEnabled: true, penWidth: 4, penColor: '#000', eraserSize: 20 } };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  sandbox.window.DRAW_CONFIG = sandbox.DRAW_CONFIG;
  sandbox.window.get_pen_effect_mode = () => 'off';
  sandbox.window.OverlayManager = class { constructor(){ this.ctx=null;} sync_transform(){} clear(){} };
  sandbox.window.PenFeel = null;
  sandbox.__now = 1000;
  sandbox.requestAnimationFrame = (fn) => { return 1; };
  sandbox.cancelAnimationFrame = () => {};
  return sandbox;
}

function loadBatch() {
  const sandbox = makeSandbox();
  vm.runInNewContext(pen.replace(/export /g,'') + '\n;globalThis.__PenFeel={PEN_FEEL,width_ease,pressure_factor,speed_factor,entry_factor,create_state,segment_width,apply_exit};', sandbox);
  sandbox.window.PenFeel = sandbox.__PenFeel;
  vm.runInNewContext(src.replace(/export /g,'').replace(/class RealtimeBatchDrawManager/, 'globalThis.RealtimeBatchDrawManager = class RealtimeBatchDrawManager') + '\n;', sandbox);
  return { sandbox, Cls: sandbox.RealtimeBatchDrawManager };
}

function runCase({count, batchSpanMs, distPerCmd, baseWidth=4}) {
  const { sandbox, Cls } = loadBatch();
  const m = new Cls();
  m._tileRenderer = { get_visible_keys:()=>new Set(), tileInfos:[], infos_for_segment:()=>[] };
  m.fallbackToMain = false;
  sandbox.window.DRAW_CONFIG.penRealFeelEnabled = true;
  sandbox.window.DRAW_CONFIG.penWidth = baseWidth;
  m.batch_draw_init_start();
  sandbox.__now = 1000;
  m.lastBatchMoveTime = 1000 - batchSpanMs;
  m._last_point_time = 1000 - batchSpanMs;
  for (let i=0;i<count;i++) {
    const t = 1000 - batchSpanMs + (batchSpanMs * (i+1) / count);
    sandbox.__now = t;
    m.batch_draw_create_command('draw', i*distPerCmd, 0, (i+1)*distPerCmd, 0, '#000', baseWidth, 0.5);
  }
  sandbox.__now = 1000;
  m.drawRafId = null;
  m.batch_draw_handle_flush();
  return m._storedWidths.slice();
}

const few = runCase({count:2, batchSpanMs:16, distPerCmd:2.5, baseWidth:4});
const many = runCase({count:16, batchSpanMs:16, distPerCmd:2.5, baseWidth:4});
const avgFew = few.reduce((a,b)=>a+b,0)/few.length;
const avgMany = many.reduce((a,b)=>a+b,0)/many.length;
const minFew = Math.min(...few);
const minMany = Math.min(...many);
console.log(JSON.stringify({few, many, avgFew, avgMany, minFew, minMany}));
let ok=true;
function assert(name, cond){ if(!cond){ ok=false; console.log('FAIL', name); } else { console.log('PASS', name); } }
// same hand speed over same total time should not collapse widths just because batch is larger
assert('avgMany not collapse (<20% thinner than avgFew)', avgMany >= avgFew * 0.80);
assert('minMany not ink-break (>=45% of base)', minMany >= 4 * 0.45);
assert('minMany much better than old collapse (>=1.5px)', minMany >= 1.5);
process.exit(ok?0:1);
