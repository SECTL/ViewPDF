import fs from 'node:fs';
import path from 'node:path';

let pass=0, fail=0;
function ok(name, cond, msg=''){ if(cond){pass++; console.log('PASS  '+name);} else {fail++; console.log('FAIL  '+name+(msg?'  '+msg:'')); } }
function eq(name, got, want){ ok(name, got===want, `got=${JSON.stringify(got)} want=${JSON.stringify(want)}`); }

const root = process.cwd();
const src = fs.readFileSync(path.join(root,'src/modules/pdf/reader/render.js'),'utf8');
function extract(name) {
  const marker = `    ${name}(`;
  const start = src.indexOf(marker);
  if (start < 0) throw new Error('not found: '+name);
  let depth = 0, i = start, began=false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (ch === '{') { depth++; began=true; }
    else if (ch === '}') { depth--; if (began && depth===0) { i++; break; } }
  }
  return src.slice(start, i);
}
function makeObj(profile='balanced') {
  const timers=[]; let now=1000; let tid=1;
  const perf={now:()=>now};
  const st=(fn,ms)=>{const id=++tid; timers.push({id,fn,at:now+ms}); return id;};
  const ct=(id)=>{const i=timers.findIndex(t=>t.id===id); if(i>=0) timers.splice(i,1);};
  const tickA=(ms)=>{ now+=ms; for(;;){ const due=timers.filter(t=>t.at<=now).sort((a,b)=>a.at-b.at); if(!due.length) break; const keep=timers.filter(t=>t.at>now); timers.length=0; timers.push(...keep); for(const t of due) t.fn(); } };
  const names = ['_dr_scroll_render_mode','_dr_scroll_render_profile','_dr_request_highres_visible_pages','_dr_clear_scroll_highres_timer','_dr_schedule_highres_after_settle','_dr_cancel_highres_renders','_dr_note_scroll_render_frame','_dr_renders_paused','_dr_mark_render_gesture','_dr_on_render_resume'];
  const methods = names.map(n=>extract(n));
  const o = new Function('performance','setTimeout','clearTimeout','MOUNT_IDLE_AFTER_MS', `return ({
    _dr_is_zooming:false,_render_pause_until:0,_render_resume_timer:null,_dr_flip_animate_cancel(){},_dr_resize_in_progress(){return false;},
    _dr_motion_active(){return this._dr_motion_active_flag;},_dr_motion_active_flag:false,_dr_scroll_crossed_page:false,_dr_prev_visible:new Set(),
    _dr_mount_block_until:0,_dr_flip_target:-1,
    _render_host:{throttled:false,calls:[],set_throttled(v){this.throttled=!!v;this.calls.push(v);},cancel_queued_prerenders(){this.cancelled=(this.cancelled||0)+1;},cancel_inflight_renders(){this.cancelInflight=(this.cancelInflight||0)+1;}},
    _dr_scroll_render_phase:'highres',_dr_scroll_stop_anchor_page:0,_dr_highres_started_anchor_page:0,_dr_highres_phase_started:false,_dr_scroll_highres_timer:null,
    active_page_index:0,page_manager:{pages_list:[]},_dr_flush_deferred_commits(){this._flushed=(this._flushed||0)+1;},_dr_drain_tile_init_queue(){},_check_page_visibility(){this._vis=(this._vis||0)+1;},_dr_arm_motion_upgrade(){},_dr_arm_blank_sweep(){},_dr_drain_recycle_worklist(){},_recycle_worklist:[],_dr_schedule_deferred_flush(){},is_open:true,
    _extreme_low_spec:${profile==='aggressive'}, _high_memory_mode:${profile==='highmem'},
    ${methods.join(',\n')}
  });`)(perf,st,ct,100);
  o._dr_allow_render_request = (is_placeholder=false)=>{
    const mode=o._dr_scroll_render_mode();
    const profile=o._dr_scroll_render_profile();
    if (mode==='scrolling'){ if(profile==='aggressive') return false; return !!is_placeholder; }
    if (mode==='lowres'){ if(profile==='highmem') return true; return !!is_placeholder; }
    return true;
  };
  return {o,tickA,nowRef:()=>now,setNow:(v)=>{now=v;}};
}

// balanced (default)
{
  const {o,tickA,setNow}=makeObj('balanced');
  eq('balanced initial', o._dr_scroll_render_mode(), 'highres');
  o.active_page_index=10; o._dr_motion_active_flag=true; o._dr_mark_render_gesture(); o._dr_note_scroll_render_frame();
  eq('balanced scrolling', o._dr_scroll_render_mode(), 'scrolling');
  ok('balanced scrolling blocks highres', o._dr_allow_render_request(false)===false);
  ok('balanced scrolling allows lowres', o._dr_allow_render_request(true)===true);
  o._dr_motion_active_flag=false; setNow(1130); o._render_pause_until=0; o._dr_on_render_resume();
  eq('balanced stop -> lowres', o._dr_scroll_render_mode(), 'lowres');
  ok('balanced lowres allows lowres', o._dr_allow_render_request(true)===true);
  ok('balanced lowres blocks highres', o._dr_allow_render_request(false)===false);
  tickA(110);
  eq('balanced after 100ms -> highres', o._dr_scroll_render_mode(), 'highres');
}

// aggressive (ultra-low-spec)
{
  const {o,tickA,setNow}=makeObj('aggressive');
  o.active_page_index=10; o._dr_motion_active_flag=true; o._dr_mark_render_gesture(); o._dr_note_scroll_render_frame();
  eq('aggressive scrolling', o._dr_scroll_render_mode(), 'scrolling');
  ok('aggressive scrolling blocks highres', o._dr_allow_render_request(false)===false);
  ok('aggressive scrolling blocks lowres too', o._dr_allow_render_request(true)===false);
  o._dr_motion_active_flag=false; setNow(1130); o._render_pause_until=0; o._dr_on_render_resume();
  eq('aggressive stop -> lowres', o._dr_scroll_render_mode(), 'lowres');
  ok('aggressive lowres allows lowres only', o._dr_allow_render_request(true)===true && o._dr_allow_render_request(false)===false);
  tickA(110);
  eq('aggressive after 100ms -> highres', o._dr_scroll_render_mode(), 'highres');
}

// highmem (no low clarity restriction)
{
  const {o,tickA,setNow}=makeObj('highmem');
  o.active_page_index=10; o._dr_motion_active_flag=true; o._dr_mark_render_gesture(); o._dr_note_scroll_render_frame();
  eq('highmem scrolling', o._dr_scroll_render_mode(), 'scrolling');
  ok('highmem scrolling allows lowres', o._dr_allow_render_request(true)===true);
  ok('highmem scrolling blocks highres', o._dr_allow_render_request(false)===false);
  o._dr_motion_active_flag=false; setNow(1130); o._render_pause_until=0; o._dr_on_render_resume();
  eq('highmem stop enters lowres phase', o._dr_scroll_render_mode(), 'lowres');
  ok('highmem lowres does NOT block highres (no clarity restriction)', o._dr_allow_render_request(false)===true);
  tickA(110);
  eq('highmem after 100ms highres', o._dr_scroll_render_mode(), 'highres');
}

// >8 pages cancel
{
  const {o}=makeObj('balanced');
  o._dr_scroll_render_phase='highres'; o._dr_highres_phase_started=true; o._dr_highres_started_anchor_page=10;
  o.active_page_index=10; o._dr_mark_render_gesture(); o._dr_note_scroll_render_frame();
  o._render_host.cancelled = 0; // ignore gesture-start cancel bookkeeping
  o.active_page_index=19; o._dr_note_scroll_render_frame();
  ok('>8 pages cancels inflight+queued main renders (real host API)', (o._render_host.cancelInflight||0) > 0, `cancelInflight=${o._render_host.cancelInflight}`);
  eq('after >8 pages still in scrolling mode (new renders paused)', o._dr_scroll_render_mode(), 'scrolling');
}

// <=8 pages does not cancel
{
  const {o}=makeObj('balanced');
  o._dr_scroll_render_phase='highres'; o._dr_highres_phase_started=true; o._dr_highres_started_anchor_page=10;
  o.active_page_index=10; o._dr_mark_render_gesture(); o._dr_note_scroll_render_frame();
  o._render_host.cancelled = 0;
  o.active_page_index=15; o._dr_note_scroll_render_frame(); // +5
  ok('<=8 pages does not cancel queued renders', (o._render_host.cancelled||0) === 0, `cancelled=${o._render_host.cancelled}`);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail?1:0);
