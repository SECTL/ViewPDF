/**
 * opt-tail-exemption.mjs
 *
 * RATIONALITY PROBE (A/B/C) for the document-tail mount settings:
 *
 *   arm A: tail exemption ON          MOUNT_TAIL_EXEMPT_PAGES = 4, MOUNT_TAIL_KEEP_PAGES = 3
 *   arm B: tail exemption OFF         MOUNT_TAIL_EXEMPT_PAGES = 0, MOUNT_TAIL_KEEP_PAGES = 0
 *   arm C: tail-keep only             MOUNT_TAIL_EXEMPT_PAGES = 0, MOUNT_TAIL_KEEP_PAGES = 3
 *
 * The recorded decision for this mechanism is "re-test then decide", so the
 * probe measures the three configurations separately: the gate exemption and
 * the window extension are two different mechanisms and C isolates the second.
 *
 * This is a MEASUREMENT, not a regression guard: it prints a decision table and
 * exits 0 when the measurement itself is valid (arms really toggle the real
 * predicates, counts are in range, no blank page without a writer). It never
 * asserts a winner.
 *
 * Workload (one run per arm, 400-page document, low-end profile: low tier,
 * 1080p DPR1 fit-width geometry, 4-core CPU model):
 *   phase 1 "hold near the end":  active sits at 352 for 12 moving frames with
 *       the window full up to 396 (the symmetric-window cutoff). 352 is the
 *       first active page whose pump window (active+50) reaches the last page,
 *       so the gate exemption actually has a tail candidate to admit.
 *   phase 2 "arrive":              fast approach 352 -> 399 (16 frames).
 *   phase 3 "settle":             30 frames at 399.
 *   phase 4 "retreat":            back to 346 (16 frames) + 10 settle frames;
 *       the window extension is what keeps the tail mounted here.
 *
 * What is real vs modelled
 * ------------------------
 * Executed from the real reader source (snapshot below, never the live tree):
 *   _in_mount_window, _mount_allowed_offscreen, _dr_mark_render_gesture,
 *   _dr_renders_paused, _dr_prerender_pump_tick, _dr_pump_span_pages,
 *   _is_page_near_active, _cleanup_hidden_page_gpu, _recycle_enqueue,
 *   _drain_recycle_worklist, _recycle_execute, _dom_virtualize.
 *
 * Modelled (workload, not mechanism): page geometry, the scroll profile, the
 * visible-page set, the 2-page/frame near-premount rate (the real block's own
 * cap), the rIC/setTimeout batching of the recycle queue and the render
 * dispatch (no rasterisation). Every A/B/C difference flows through an
 * executed real method.
 *
 * Usage: node tests/opt-tail-exemption.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ═══════════════════════════ 0. SNAPSHOT ═══════════════════════════ */

const ROOT = process.cwd();
const SNAP = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-tail-exemption-'));

function copy_best_effort(from, to) {
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            fs.cpSync(from, to, { recursive: true });
            return true;
        } catch (e) {
            if (attempt === 2) throw e;
        }
    }
    return false;
}
copy_best_effort(path.join(ROOT, 'src'), path.join(SNAP, 'src'));
copy_best_effort(path.join(ROOT, 'tests'), path.join(SNAP, 'tests'));

const READER_DIR = 'src/modules/pdf/reader';
const CORE_FILE = 'src/modules/pdf/document_reader.js';
function reader_files(root) {
    const dir = path.join(root, READER_DIR);
    const split = fs.existsSync(dir)
        ? fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()
            .map((f) => `${READER_DIR}/${f}`)
        : [];
    split.sort((a, b) => {
        const ac = a.endsWith('/constants.js') ? 0 : 1;
        const bc = b.endsWith('/constants.js') ? 0 : 1;
        return ac - bc || a.localeCompare(b);
    });
    return [...split, CORE_FILE];
}
const BASE_SRC = reader_files(SNAP)
    .map((f) => fs.readFileSync(path.join(SNAP, f), 'utf8').replace(/\r\n/g, '\n'))
    .join('\n');

const VARIANTS = path.join(SNAP, 'variants');
fs.mkdirSync(VARIANTS, { recursive: true });

/* ═══════════════════════════ 1. TOOLS ═══════════════════════════ */

function extract_method(src, name) {
    const re = new RegExp('(?:^|\\n)    (async )?' + name + '\\s*\\(([^)]*)\\)\\s*\\{');
    const m = re.exec(src);
    if (!m) throw new Error('method not found: ' + name);
    const brace_start = m.index + m[0].length - 1;
    let depth = 0;
    for (let i = brace_start; i < src.length; i++) {
        const c = src[i];
        if (c === '{') depth++;
        else if (c === '}') {
            depth--;
            if (depth === 0) {
                return { params: m[2], is_async: !!m[1], body: src.slice(brace_start + 1, i) };
            }
        }
    }
    throw new Error('unbalanced braces for ' + name);
}

function make_method(src, name, scope = {}) {
    const { params, is_async, body } = extract_method(src, name);
    const keys = Object.keys(scope);
    const factory = new Function(...keys,
        'return ' + (is_async ? 'async ' : '') + 'function(' + params + ') {\n' + body + '\n};');
    return factory(...keys.map((k) => scope[k]));
}

function read_const(src, name) {
    const m = new RegExp('(?:export )?const ' + name + '\\s*=\\s*([\\s\\S]*?);\\n').exec(src);
    if (!m) throw new Error('const not found: ' + name);
    return new Function('return (' + m[1] + ');')();
}

function patch_number_const(src, name, value) {
    const re = new RegExp('(const ' + name + ' = )\\d+;');
    if (!re.test(src)) throw new Error('constant anchor missing: ' + name);
    return src.replace(re, '$1' + value + ';');
}

function arm_source(arm_id, patches) {
    let src = BASE_SRC;
    for (const p of patches) src = p(src);
    const file = path.join(VARIANTS, arm_id + '.js');
    fs.writeFileSync(file, src);
    return fs.readFileSync(file, 'utf8');
}

/* ═══════════════════════════ 2. PROFILE + GEOMETRY ═══════════════════════════ */

const TIERS = read_const(BASE_SRC, 'RENDER_PERF_TIERS');
const PROFILE = {
    id: 'low', tier: 'low', cores: 4,
    keep: TIERS.low.wrapper_keep_distance,
    prerender_distance: TIERS.low.prerender_distance,
    urgent_span: TIERS.low.prerender_urgent_span,
    premount: read_const(BASE_SRC, 'PREMOUNT_NEAR_PAGES'),
};

const TOTAL = 400;
const TAIL_START = TOTAL - 4;          // 396: the last MOUNT_TAIL_EXEMPT_PAGES pages
const CUTOFF_ACTIVE = 346;             // 346 + 50 = 396 = symmetric-window hi (tail-keep starts here)
const HOLD_ACTIVE = 352;               // 352 + 50 > 399: the pump window now reaches the last page

let NOW = 1000;
const fakePerf = { now: () => NOW };
const WIN = { state: {} };

const PAGE_W = 1888;
const PAGE_H = Math.round(PAGE_W / 0.70710678);   // 2670
const GAP = 12;
const PAD = 24;
const VIEW_H = 1080;
const STRIDE = PAGE_H + GAP;
const top_of = (i) => PAD + i * STRIDE;
const FRAME_MS = 16.7;

function page_list(total) {
    return Array.from({ length: total }, (_, i) => ({
        page_num: i + 1,
        page_element: null,
        is_visible: false,
        is_virtualized: false,
        loaded: false,
        image_url: null,
        render_mode: 'pdfjs',
        pdf_render_promise: null,
        _dr_commit_pending: false,
        pdf_render_css_width: 0,
        _cached_top: top_of(i),
        _cached_h: PAGE_H,
    }));
}

let ACTIVE_SIM = null;
const fakeSetTimeout = (fn, ms) => ACTIVE_SIM.schedule_timer(fn, ms);
const raf_stub = () => 1;
const caf_stub = () => {};

class TailSim {
    constructor({ total, profile, M }) {
        this.total = total;
        this.profile = profile;
        this.M = M;
        this.pages = page_list(total);
        this.phase_name = 'init';
        this.phase = 'other';
        this.reads = { pump: 0, cleanup: 0 };
        const self = this;
        this.pages_proxy = new Proxy(this.pages, {
            get(t, p, r) {
                if (typeof p === 'string' && /^(0|[1-9]\d*)$/.test(p)) {
                    if (self.phase === 'pump') self.reads.pump++;
                    else if (self.phase === 'cleanup') self.reads.cleanup++;
                }
                return Reflect.get(t, p, r);
            },
        });
        this.page_manager = { pages_list: this.pages_proxy, current_index: 0 };
        this.active_page_index = 0;
        this.dr_scale = 1;

        this._wrapper_keep_distance = profile.keep;
        this._premount_near_pages = profile.premount;
        this._prerender_distance = profile.prerender_distance;
        this._prerender_urgent_span = profile.urgent_span;
        this._zoom_wrapper = {};
        this._page_positions = {
            tops: this.pages.map((p) => p._cached_top),
            heights: this.pages.map((p) => p._cached_h),
            total: top_of(total - 1) + PAGE_H,
            stale: false,
        };
        this._cached_container_rect = {
            top: 0, bottom: VIEW_H, left: 0, right: PAGE_W,
            wrapperTop: 0, base_wrapper_top: 0, base_canvas_y: 0,
        };
        this._dr_last_scroll_t = NOW;
        this._dr_scroll_dir = 1;
        this._dr_mount_block_until = 0;
        this._render_pause_until = 0;
        this._render_resume_timer = 1;
        this._render_host = null;
        this._dr_flip_animate_cancel = () => {};
        this._dr_is_zooming = false;
        this._dr_resize_in_progress = undefined;
        this._dr_prev_visible = new Set();
        this._dr_moving_frames = 0;
        this._dr_momentum_active = false;
        this._dr_flipping_rapidly = () => false;
        this._open_prerender_locked = false;

        this._dr_prerender_pumping = false;
        this._prerender_enabled = true;
        this._dr_prerender_pump_raf = null;
        this._render_pdf_page_direct = () => Promise.resolve();
        this._prerender_page = () => Promise.resolve();
        this._prerender_already_adequate = () => false;
        this._prerender_fits_budget = () => true;

        this._recycle_last_run = -Infinity;
        this._recycle_queued = false;
        this._pages_with_tiles = new Set();
        this._tile_keep_distance = 1e9;
        this._image_keep_distance = 1e9;
        this._blob_keep_distance = 1e9;
        this._recycle_keys = new Set();
        this._recycle_worklist = [];
        this._recycle_draining = false;
        this._recycle_batch_max = 3;
        this._virtualize_page = () => {};
        this._destroy_page_tiles = () => {};
        this._release_page_blob_url = () => {};
        this._unmount_page_element = (i) => this.unmount(i);

        this.pending_timers = [];
        this.timer_seq = 0;

        this.frames = 0;
        this.mounts = 0;
        this.unmounts = 0;
        this.kind_mounts = { init: 0, sync: 0, near: 0, pump: 0, idle: 0 };
        this.tail = {
            pump_motion: 0, near_motion: 0, sync: 0, unmount: 0,
        };
        this.blank_near_end = 0;
        this.blank_no_writer = 0;
        this.peak_mounted = 0;
        this.post_cleanup_mounted = [];
        this.ever_mounted = new Set();
        this.ever_visible = new Set();
        this.in_motion = false;
        this._last_active = -1;
        this.tail_mounted_before_arrival = 0;
        this.tail_ready_frame = -1;
    }

    bind_real() {
        const M = this.M;
        this._in_mount_window = (i) => M.in_mount_window.call(this, i);
        this._mount_allowed_offscreen = (i) => M.mount_allowed.call(this, i);
        this._dr_mark_render_gesture = () => M.mark_gesture.call(this);
        this._dr_renders_paused = () => M.renders_paused.call(this);
        this._dr_pump_span_pages = () => M.pump_span.call(this);
        this._is_page_near_active = (i, d) => M.near_active.call(this, i, d);
        this._recycle_enqueue = (i, k) => M.recycle_enqueue.call(this, i, k);
        this._drain_recycle_worklist = () => M.drain.call(this);
        this._recycle_execute = (w) => M.recycle_execute.call(this, w);
        this._dom_virtualize = () => M.dom_virtualize.call(this);
        this._cleanup_hidden_page_gpu = () => M.cleanup.call(this);
        this._dr_prerender_pump_tick = () => M.pump_tick.call(this);
        this._ensure_page_element = (i) => this.mount(i, 'pump');
    }

    schedule_timer(fn, ms) {
        this.pending_timers.push({ fn, at: NOW + (ms || 0), seq: this.timer_seq++ });
    }

    run_due_timer() {
        const t = this.pending_timers.find((x) => x.at <= NOW);
        if (!t) return;
        this.pending_timers = this.pending_timers.filter((x) => x !== t);
        t.fn();
    }

    mount(i, kind) {
        const pd = this.pages[i];
        if (!pd || pd.page_element) return false;
        pd.page_element = { dataset: { page: i }, style: {}, appendChild() {} };
        pd.loaded = true;
        this.mounts++;
        this.kind_mounts[kind] = (this.kind_mounts[kind] || 0) + 1;
        if (i >= TAIL_START) {
            if (this.in_motion && kind === 'pump') this.tail.pump_motion++;
            if (this.in_motion && kind === 'near') this.tail.near_motion++;
            if (kind === 'sync') this.tail.sync++;
        }
        this.ever_mounted.add(i);
        return true;
    }

    unmount(i) {
        const pd = this.pages[i];
        if (!pd || !pd.page_element) return false;
        pd.page_element = null;
        pd.loaded = false;
        this.unmounts++;
        if (i >= TAIL_START) this.tail.unmount++;
        return true;
    }

    mounted_count() {
        let n = 0;
        for (const p of this.pages) if (p.page_element) n++;
        return n;
    }

    tail_mounted() {
        let n = 0;
        for (let i = TAIL_START; i < this.total; i++) if (this.pages[i].page_element) n++;
        return n;
    }

    visible(scroll_top) {
        const out = [];
        const first = Math.max(0, Math.floor((scroll_top - PAD) / STRIDE) - 1);
        const last = Math.min(this.total - 1, Math.ceil((scroll_top + VIEW_H - PAD) / STRIDE) + 1);
        for (let i = first; i <= last; i++) {
            const t = this.pages[i]._cached_top;
            if (t + PAGE_H > scroll_top && t < scroll_top + VIEW_H) out.push(i);
        }
        return out;
    }

    near_premount() {
        const active = this.active_page_index;
        let mounted = 0;
        for (const step of [1, -1]) {
            if (mounted >= 2) break;
            for (let d = 1; d <= this._premount_near_pages; d++) {
                const idx = active + step * d;
                if (idx < 0 || idx >= this.total) break;
                const pd = this.pages[idx];
                if (!pd || pd.page_element) continue;
                this.mount(idx, 'near');
                if (++mounted >= 2) break;
            }
        }
    }

    pump() {
        this._dr_prerender_pumping = true;
        this.phase = 'pump';
        this._dr_prerender_pump_tick();
        this.phase = 'other';
        this._dr_prerender_pumping = false;
        this._dr_prerender_pump_raf = null;
    }

    cleanup() {
        this._recycle_last_run = -Infinity;
        this.phase = 'cleanup';
        this._cleanup_hidden_page_gpu();
        this.phase = 'other';
        this.post_cleanup_mounted.push(this.mounted_count());
    }

    frame({ moving, scroll_top, idle_mounts = 0 }) {
        this.run_due_timer();
        this.in_motion = moving;
        const active = Math.min(this.total - 1, Math.max(0, Math.floor(scroll_top / STRIDE)));
        this.active_page_index = active;
        if (moving) {
            if (this._last_active >= 0) {
                const lo = Math.min(this._last_active, active);
                const hi = Math.max(this._last_active, active);
                for (let i = lo; i <= hi; i++) this.ever_visible.add(i);
            }
            this._last_active = active;
            this._dr_last_scroll_t = NOW;
            this._dr_moving_frames++;
            this._dr_mark_render_gesture();
        } else {
            this._dr_moving_frames = 0;
        }

        const vis = this.visible(scroll_top);
        for (const p of this.pages) p.is_visible = false;
        for (const i of vis) { this.pages[i].is_visible = true; this.ever_visible.add(i); }
        this._dr_prev_visible = new Set(vis);

        for (const i of vis) {
            if (!this.pages[i].page_element) {
                if (i >= 390) this.blank_near_end++;
                if (!this.mount(i, 'sync')) this.blank_no_writer++;
            }
        }

        this.near_premount();
        if (moving || NOW - this._dr_last_scroll_t < 200) this.pump();

        if (!moving) {
            for (let n = 0; n < idle_mounts; n++) {
                let target = -1;
                for (let d = 1; d <= this._wrapper_keep_distance; d++) {
                    const i = active + d;
                    if (i >= this.total) break;
                    if (!this.pages[i].page_element && this._in_mount_window(i)
                        && this._mount_allowed_offscreen(i)) { target = i; break; }
                }
                if (target >= 0) this.mount(target, 'idle');
                else break;
            }
        }

        this.peak_mounted = Math.max(this.peak_mounted, this.mounted_count());
        this.cleanup();
        this.in_motion = false;
        this.frames++;
    }

    avg_mounted() {
        const a = this.post_cleanup_mounted;
        return a.length ? +(a.reduce((x, y) => x + y, 0) / a.length).toFixed(1) : 0;
    }

    never_displayed() {
        let n = 0;
        for (const i of this.ever_mounted) if (!this.ever_visible.has(i)) n++;
        return n;
    }
}

/* ═══════════════════════════ 3. ARM COMPILERS ═══════════════════════════ */

function compile_tail_methods(src) {
    return {
        in_mount_window: make_method(src, '_in_mount_window',
            { MOUNT_TAIL_KEEP_PAGES: read_const(src, 'MOUNT_TAIL_KEEP_PAGES') }),
        mount_allowed: make_method(src, '_mount_allowed_offscreen',
            { MOUNT_TAIL_EXEMPT_PAGES: read_const(src, 'MOUNT_TAIL_EXEMPT_PAGES'), performance: fakePerf }),
        mark_gesture: make_method(src, '_dr_mark_render_gesture',
            { MOUNT_IDLE_AFTER_MS: read_const(src, 'MOUNT_IDLE_AFTER_MS'), performance: fakePerf,
                setTimeout: fakeSetTimeout }),
        renders_paused: make_method(src, '_dr_renders_paused', { performance: fakePerf }),
        pump_tick: make_method(src, '_dr_prerender_pump_tick',
            { performance: fakePerf, requestAnimationFrame: raf_stub, cancelAnimationFrame: caf_stub }),
        pump_span: make_method(src, '_dr_pump_span_pages'),
        cleanup: make_method(src, '_cleanup_hidden_page_gpu',
            { performance: fakePerf, window: WIN, setTimeout: fakeSetTimeout }),
        near_active: make_method(src, '_is_page_near_active'),
        recycle_enqueue: make_method(src, '_recycle_enqueue'),
        drain: make_method(src, '_drain_recycle_worklist', { window: WIN, setTimeout: fakeSetTimeout }),
        recycle_execute: make_method(src, '_recycle_execute'),
        dom_virtualize: (() => {
            const m = /this\._dom_virtualize = \(\) => \{([\s\S]*?)\n        \};/.exec(src);
            if (!m) throw new Error('_dom_virtualize arrow not found');
            return new Function('window', 'DOM_VIRTUALIZE_MIN_PAGES',
                'return function () {' + m[1] + '\n};')(WIN, read_const(src, 'DOM_VIRTUALIZE_MIN_PAGES'));
        })(),
    };
}

const ARMS = [
    { id: 'A', label: 'on (4/3)', exempt: 4, keep: 3 },
    { id: 'B', label: 'off (0/0)', exempt: 0, keep: 0 },
    { id: 'C', label: 'keep-only (0/3)', exempt: 0, keep: 3 },
];

function arm_src(arm) {
    return arm_source('tail-' + arm.id, [
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', arm.exempt),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', arm.keep),
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', 100),
    ]);
}

/* ═══════════════════════════ 4. WORKLOAD ═══════════════════════════ */

const HOLD_FRAMES = 12;
const ARRIVE_FRAMES = 16;
const SETTLE_FRAMES = 30;
const RETREAT_FRAMES = 16;
const RETREAT_SETTLE = 10;
const HOLD_TOP = HOLD_ACTIVE * STRIDE;
const RETREAT_TOP = CUTOFF_ACTIVE * STRIDE;   // below 349: the symmetric window no longer covers 397-399
const END_TOP = (TOTAL - 1) * STRIDE;

function measure(arm) {
    NOW = 1000;
    const src = arm_src(arm);
    const sim = new TailSim({ total: TOTAL, profile: PROFILE, M: compile_tail_methods(src) });
    sim.bind_real();
    ACTIVE_SIM = sim;

    // settled near the end: the window is full up to the tail, but the tail
    // itself has only the page at the symmetric cutoff (396). This is exactly
    // the state in which the exemption has something left to pre-mount.
    for (let i = HOLD_ACTIVE - PROFILE.keep; i <= TAIL_START; i++) {
        sim.mount(i, 'init');
        sim.ever_visible.add(i);
    }

    // phase 1: hold at the cutoff while still panning (gate active)
    for (let f = 0; f < HOLD_FRAMES; f++) {
        NOW += FRAME_MS;
        sim.frame({ moving: true, scroll_top: HOLD_TOP });
        if (sim.tail_ready_frame < 0 && sim.tail_mounted() === 4) sim.tail_ready_frame = f + 1;
    }
    sim.tail_mounted_before_arrival = sim.tail_mounted();

    // phase 2: arrive at the last page
    for (let f = 1; f <= ARRIVE_FRAMES; f++) {
        NOW += FRAME_MS;
        const k = f / ARRIVE_FRAMES;
        sim.frame({ moving: true, scroll_top: HOLD_TOP + (END_TOP - HOLD_TOP) * (1 - Math.pow(1 - k, 2)) });
        if (sim.tail_ready_frame < 0 && sim.tail_mounted() === 4) sim.tail_ready_frame = HOLD_FRAMES + f;
    }

    // phase 3: settle at the end
    for (let f = 0; f < SETTLE_FRAMES; f++) {
        NOW += FRAME_MS;
        sim.frame({ moving: false, scroll_top: END_TOP, idle_mounts: 1 });
        if (sim.tail_ready_frame < 0 && sim.tail_mounted() === 4) sim.tail_ready_frame = HOLD_FRAMES + ARRIVE_FRAMES + f + 1;
    }

    // phase 4: retreat below the cutoff (the window extension retains the tail)
    for (let f = 1; f <= RETREAT_FRAMES; f++) {
        NOW += FRAME_MS;
        const k = f / RETREAT_FRAMES;
        sim.frame({ moving: true, scroll_top: END_TOP - (END_TOP - RETREAT_TOP) * (1 - Math.pow(1 - k, 2)) });
    }
    for (let f = 0; f < RETREAT_SETTLE; f++) {
        NOW += FRAME_MS;
        sim.frame({ moving: false, scroll_top: RETREAT_TOP, idle_mounts: 1 });
    }

    return {
        arm,
        metrics: {
            tail_pump_mounts_motion: sim.tail.pump_motion,
            tail_mounted_before_arrival: sim.tail_mounted_before_arrival,
            tail_sync_mounts: sim.tail.sync,
            tail_unmounts_on_retreat: sim.tail.unmount,
            blank_near_end: sim.blank_near_end,
            tail_ready_ms: sim.tail_ready_frame < 0 ? null : Math.round(sim.tail_ready_frame * FRAME_MS),
            peak_wrappers: sim.peak_mounted,
            avg_wrappers: sim.avg_mounted(),
            wasted_at_stop: sim.never_displayed(),
            pump_reads: sim.reads.pump,
        },
        sim,
    };
}

/* Predicate probe: where the window would otherwise cut off, and what the gate
 * lets through during motion, at active = 346. */
function predicate_probe(arm) {
    NOW = 1000;
    const src = arm_src(arm);
    const sim = new TailSim({ total: TOTAL, profile: PROFILE, M: compile_tail_methods(src) });
    sim.bind_real();
    ACTIVE_SIM = sim;
    sim.active_page_index = CUTOFF_ACTIVE;
    let hi = -1;
    for (let i = 0; i < TOTAL; i++) if (sim._in_mount_window(i)) hi = i;
    sim._dr_mount_block_until = NOW + 100;
    let allowed = 0;
    for (let i = TAIL_START; i < TOTAL; i++) if (sim._mount_allowed_offscreen(i)) allowed++;
    return { hi, allowed };
}

/* ═══════════════════════════ 5. RUN ═══════════════════════════ */

const structural = [];
function check(label, cond, detail = '') {
    structural.push({ label, ok: !!cond, detail });
    console.log((cond ? 'VALID ' : 'INVALID ') + label + (detail ? '  [' + detail + ']' : ''));
}

const rows = [];
for (const arm of ARMS) {
    const pred = predicate_probe(arm);
    const r = measure(arm);
    r.metrics.window_hi_at_cutoff = pred.hi;
    r.metrics.tail_gate_allowed = pred.allowed;
    rows.push(r);
}

{
    const [A, B, C] = rows;
    // With exempt=0 the *last* page is still allowed (total-1-page <= 0), so
    // "off" means "only the last page", not "nothing". That is the real predicate.
    check('arm A really enables the gate exemption (motion)',
        A.metrics.tail_gate_allowed === 4, 'allowed=' + A.metrics.tail_gate_allowed);
    check('arm B really disables gate exemption and window extension',
        B.metrics.tail_gate_allowed === 1 && B.metrics.window_hi_at_cutoff === 396,
        'allowed=' + B.metrics.tail_gate_allowed + ' hi=' + B.metrics.window_hi_at_cutoff);
    check('arm C keeps only the window extension',
        C.metrics.tail_gate_allowed === 1 && C.metrics.window_hi_at_cutoff === 399,
        'allowed=' + C.metrics.tail_gate_allowed + ' hi=' + C.metrics.window_hi_at_cutoff);
    check('arms A and C really extend the window past the symmetric cutoff',
        A.metrics.window_hi_at_cutoff === 399 && B.metrics.window_hi_at_cutoff === 396,
        'A=' + A.metrics.window_hi_at_cutoff + ' B=' + B.metrics.window_hi_at_cutoff);
    check('the A/B/C really reached the pump mount path (A > B == C)',
        A.metrics.tail_pump_mounts_motion > B.metrics.tail_pump_mounts_motion
        && B.metrics.tail_pump_mounts_motion === C.metrics.tail_pump_mounts_motion,
        'A=' + A.metrics.tail_pump_mounts_motion + ' B=' + B.metrics.tail_pump_mounts_motion
        + ' C=' + C.metrics.tail_pump_mounts_motion);
    check('no blank page without a writer',
        rows.every((r) => r.sim.blank_no_writer === 0));
    check('counts are in range',
        rows.every((r) => r.metrics.peak_wrappers <= TOTAL
            && r.metrics.tail_mounted_before_arrival <= 4
            && r.metrics.tail_sync_mounts <= 4
            && r.metrics.tail_unmounts_on_retreat <= 4
            && r.metrics.tail_ready_ms !== null && r.metrics.tail_ready_ms >= 0));
}

/* ═══════════════════════════ 6. DECISION TABLE ═══════════════════════════ */

const METRICS = [
    ['window_hi_at_cutoff', 'mount window hi at active=346'],
    ['tail_gate_allowed', 'tail mount allowed in motion (/4)'],
    ['tail_pump_mounts_motion', 'tail pump mounts in motion'],
    ['tail_mounted_before_arrival', 'tail mounted before arrival (/4)'],
    ['tail_sync_mounts', 'tail sync mounts (arrival)'],
    ['tail_unmounts_on_retreat', 'tail unmounts on retreat'],
    ['blank_near_end', 'blank frames near end'],
    ['tail_ready_ms', 'tail ready ms'],
    ['peak_wrappers', 'wrapper count peak'],
    ['avg_wrappers', 'avg wrappers'],
    ['wasted_at_stop', 'mounted, never displayed'],
    ['pump_reads', 'pump page-list reads'],
];

/*
 * Decision rule (documented, not asserted):
 * benefit = tail pages pre-mounted before arrival + tail pages retained on
 *            retreat - sync mounts forced at arrival
 * cost    = peak wrapper count
 * An arm is REMOVE-CANDIDATE when another arm strictly dominates it, KEEP when
 * it has the best benefit and nobody dominates it, INVESTIGATE otherwise.
 */
function verdicts() {
    const score = rows.map((r) => ({
        arm: r.arm,
        benefit: r.metrics.tail_mounted_before_arrival
            + (4 - r.metrics.tail_unmounts_on_retreat)
            - r.metrics.tail_sync_mounts,
        cost: r.metrics.peak_wrappers,
    }));
    const best_benefit = Math.max(...score.map((s) => s.benefit));
    return rows.map((r, idx) => {
        const me = score[idx];
        const dominator = score.find((s) => s !== me && s.benefit >= me.benefit && s.cost <= me.cost
            && (s.benefit > me.benefit || s.cost < me.cost));
        let verdict;
        if (dominator) verdict = 'REMOVE-CANDIDATE';
        else if (me.benefit === best_benefit) verdict = 'KEEP';
        else verdict = 'INVESTIGATE';
        return { arm: r.arm, verdict, benefit: me.benefit, cost: me.cost, dominator };
    });
}

console.log('\n================ TAIL EXEMPTION RATIONALITY PROBE ================');
console.log('snapshot: ' + SNAP);
console.log('profile: low tier, 1080p DPR1 fit-width, 4-core CPU model, 400 pages; '
    + 'hold at 352 then arrive at 399 then retreat to 346');
console.log('(probe output is a measurement; the only hard checks are structural)\n');

{
    const vs = verdicts();
    const name_w = 38;
    const col = 18;
    console.log('--- M2: tail exemption near the end, A=on(4/3) B=off(0/0) C=keep-only(0/3) ---');
    console.log('metric'.padEnd(name_w) + rows.map((r) => ('arm ' + r.arm.id + ' ' + r.arm.label).padStart(col)).join(''));
    for (const [key, label] of METRICS) {
        console.log(label.padEnd(name_w)
            + rows.map((r) => String(r.metrics[key]).padStart(col)).join(''));
    }
    const base = rows[0].metrics;
    for (const r of rows.slice(1)) {
        const d = (k) => r.metrics[k] - base[k];
        console.log('delta ' + r.arm.id + ' vs A: tail pre-mount ' + (d('tail_mounted_before_arrival') > 0 ? '+' : '') + d('tail_mounted_before_arrival')
            + ', sync ' + (d('tail_sync_mounts') > 0 ? '+' : '') + d('tail_sync_mounts')
            + ', retreat unmount ' + (d('tail_unmounts_on_retreat') > 0 ? '+' : '') + d('tail_unmounts_on_retreat')
            + ', peak ' + (d('peak_wrappers') > 0 ? '+' : '') + d('peak_wrappers')
            + ', ready ' + (d('tail_ready_ms') > 0 ? '+' : '') + d('tail_ready_ms') + ' ms');
    }
    console.log('benefit score (pre-mount + retained - sync): '
        + vs.map((v) => 'arm ' + v.arm.id + '=' + v.benefit).join(', ')
        + '   cost (peak wrappers): ' + vs.map((v) => 'arm ' + v.arm.id + '=' + v.cost).join(', '));
    for (const v of vs) {
        console.log('VERDICT [arm ' + v.arm.id + ' ' + v.arm.label + ']: ' + v.verdict
            + (v.dominator ? '  (dominated by arm ' + v.dominator.arm.id + ')' : ''));
    }
}

/* ═══════════════════════════ 7. STRUCTURAL RESULT ═══════════════════════════ */

const bad = structural.filter((s) => !s.ok);
console.log('\n==== structural: ' + (structural.length - bad.length) + ' valid, ' + bad.length + ' invalid ====');
if (bad.length) {
    console.log('invalid: ' + bad.map((b) => b.label).join('; '));
    process.exitCode = 1;
} else {
    try { fs.rmSync(SNAP, { recursive: true, force: true }); } catch { /* best effort */ }
}
