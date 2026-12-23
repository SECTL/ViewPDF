/**
 * opt-mount-gate-lowend.mjs
 *
 * RATIONALITY PROBE (A/B) for the continuous-motion DOM mount gate on the
 * LOW-END profile, with balanced as control:
 *
 *   arm A: MOUNT_IDLE_AFTER_MS = 100   (shipped: offscreen DOM mounting blocked
 *                                      while a continuous gesture is running)
 *   arm B: MOUNT_IDLE_AFTER_MS = 0     (gate effectively open)
 *
 * This is a MEASUREMENT, not a regression guard: it prints a decision table and
 * exits 0 when the measurement itself is valid (arms really toggle the real
 * predicate, counts are in range, no blank page without a writer). It never
 * asserts a winner.
 *
 * Profiles
 * --------
 * low      : RENDER_PERF_TIERS.low (checked against the LOW_SNAPSHOT pinned by
 *            tests/low-end-experience.mjs), 1080p DPR1 fit-width geometry
 *            (page 1888x2670 CSS px, one page taller than the viewport),
 *            PREMOUNT_NEAR_PAGES = 5 and a 4-core CPU model.
 * balanced : RENDER_PERF_TIERS.balanced on the same geometry (control).
 *
 * The 4-core CPU model cannot be emulated from Node. It is recorded as a
 * profile label and never turns into wall-clock claims: every number below is
 * either an operation count or a frame count converted at 16.7 ms/frame.
 *
 * What is real vs modelled
 * ------------------------
 * Executed from the real reader source (snapshot below, never the live tree):
 *   _mount_allowed_offscreen   the gate predicate
 *   _dr_mark_render_gesture    the only renewal point (reads MOUNT_IDLE_AFTER_MS)
 *   _dr_renders_paused         gesture state (also decides the pump's mode)
 *   _dr_pump_span_pages        real span arithmetic (screens -> pages)
 *   _dr_prerender_pump_tick    the real DOM premount loop + gate `break`
 *   _in_mount_window           the wrapper window
 *   _is_page_near_active
 *   _cleanup_hidden_page_gpu   unmount-outside-window decision
 *   _recycle_enqueue / _drain_recycle_worklist / _recycle_execute
 *   _dom_virtualize
 *
 * Modelled (workload, not mechanism): page geometry, the fling profile, the
 * visible-page set, the 2-page/frame near-premount rate (the real block's own
 * cap), the rIC/setTimeout batching of the recycle queue, and the render
 * dispatch itself (no rasterisation happens in this probe). Every A/B
 * difference flows through an executed real method.
 *
 * Two fling speeds are measured so the verdict is not an artefact of one
 * extreme: `walk` (60 pages / 160 frames, a hard but plausible quick scroll)
 * and `stress` (300 pages / 160 frames, the same stress fling as
 * tests/opt-mount-window.mjs).
 *
 * Usage: node tests/opt-mount-gate-lowend.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ═══════════════════════════ 0. SNAPSHOT ═══════════════════════════ */

const ROOT = process.cwd();
const SNAP = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-mount-gate-lowend-'));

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

// src/ is the subject; tests/ is snapshotted too because LOW_SNAPSHOT is read
// from the real low-end probe instead of being re-typed here.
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

// Every patched arm is written back into the snapshot before it is read, so a
// source patch can never touch the real tree even by accident.
const VARIANTS = path.join(SNAP, 'variants');
fs.mkdirSync(VARIANTS, { recursive: true });

/* ═══════════════════════════ 1. TOOLS ═══════════════════════════ */

/** Extract `    [async ]name(params) { ... }` brace-balanced. Missing/unbalanced throws. */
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

/** Compile a real method into a callable, injecting module-scope names it uses. */
function make_method(src, name, scope = {}) {
    const { params, is_async, body } = extract_method(src, name);
    const keys = Object.keys(scope);
    const factory = new Function(...keys,
        'return ' + (is_async ? 'async ' : '') + 'function(' + params + ') {\n' + body + '\n};');
    return factory(...keys.map((k) => scope[k]));
}

/** Read a module-level const expression (number / object / array) as a real value. */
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

function patch_keep_distance(src, value) {
    const hits = (src.match(/wrapper_keep_distance: \d+/g) || []).length;
    if (hits < 3) throw new Error('wrapper_keep_distance anchors: ' + hits);
    return src.replace(/wrapper_keep_distance: \d+/g, 'wrapper_keep_distance: ' + value);
}

/** Apply a patch set and persist it inside the snapshot; returns the arm source. */
function arm_source(arm_id, patches) {
    let src = BASE_SRC;
    for (const p of patches) src = p(src);
    const file = path.join(VARIANTS, arm_id + '.js');
    fs.writeFileSync(file, src);
    return fs.readFileSync(file, 'utf8');
}

/* ═══════════════════════════ 2. PROFILES ═══════════════════════════ */

// LOW_SNAPSHOT is the second, deliberately hard-coded expectation pinned by the
// low-end regression guard. Read it from the real file instead of re-typing it,
// then cross-check it against the live tier table.
const LOW_SNAPSHOT = (() => {
    const text = fs.readFileSync(path.join(SNAP, 'tests/low-end-experience.mjs'), 'utf8');
    const m = /const LOW_SNAPSHOT = \{([\s\S]*?)\n\};/.exec(text);
    if (!m) throw new Error('LOW_SNAPSHOT not found in tests/low-end-experience.mjs');
    return new Function('MB', 'return ({' + m[1] + '});')(1024 * 1024);
})();
const TIERS = read_const(BASE_SRC, 'RENDER_PERF_TIERS');
const PREMOUNT_NEAR_PAGES = read_const(BASE_SRC, 'PREMOUNT_NEAR_PAGES');

const PROFILES = [
    {
        id: 'low', tier: 'low', cores: 4,
        keep: LOW_SNAPSHOT.wrapper_keep_distance,
        prerender_distance: LOW_SNAPSHOT.prerender_distance,
        urgent_span: LOW_SNAPSHOT.prerender_urgent_span,
        premount: PREMOUNT_NEAR_PAGES,
    },
    {
        id: 'balanced', tier: 'balanced', cores: 4,
        keep: TIERS.balanced.wrapper_keep_distance,
        prerender_distance: TIERS.balanced.prerender_distance,
        urgent_span: TIERS.balanced.prerender_urgent_span,
        premount: PREMOUNT_NEAR_PAGES,
    },
];

/* ═══════════════════════════ 3. FAKE ENV + SIM ═══════════════════════════ */

let NOW = 1000;
const fakePerf = { now: () => NOW };
const WIN = { state: {} };

/* 1080p DPR1, fit-width A4: page CSS width = 1920 - 32 padding = 1888. */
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

/* The one sim running at a time: fake timers and the raf stub below reach it. */
let ACTIVE_SIM = null;
const fakeSetTimeout = (fn, ms) => ACTIVE_SIM.schedule_timer(fn, ms);
const raf_stub = () => 1;
const caf_stub = () => {};

class MountSim {
    constructor({ total, profile, M }) {
        this.total = total;
        this.profile = profile;
        this.M = M;
        this.pages = page_list(total);
        this.reads = { pump: 0, cleanup: 0 };
        this.phase = 'other';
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
        this._render_resume_timer = 1;       // non-null: mark_gesture skips setTimeout
        this._render_host = null;
        this._dr_flip_animate_cancel = () => {};
        this._dr_is_zooming = false;
        this._dr_resize_in_progress = undefined;
        this._dr_prev_visible = new Set();
        this._dr_moving_frames = 0;
        this._dr_momentum_active = false;
        this._dr_flipping_rapidly = () => false;
        this._open_prerender_locked = false;

        // pump
        this._dr_prerender_pumping = false;
        this._prerender_enabled = true;
        this._dr_prerender_pump_raf = null;
        this._render_pdf_page_direct = () => Promise.resolve();
        this._prerender_page = () => Promise.resolve();
        this._prerender_already_adequate = () => false;
        this._prerender_fits_budget = () => true;

        // cleanup / recycle
        this._recycle_last_run = -Infinity;
        this._recycle_queued = false;
        this._pages_with_tiles = new Set();
        this._tile_keep_distance = 1e9;
        this._image_keep_distance = 1e9;
        this._blob_keep_distance = 1e9;
        this._recycle_keys = new Set();
        this._recycle_worklist = [];
        this._recycle_draining = false;
        this._recycle_batch_max = 3;         // real default (document_reader.js:418)
        this._virtualize_page = () => {};
        this._destroy_page_tiles = () => {};
        this._release_page_blob_url = () => {};
        this._unmount_page_element = (i) => this.unmount(i);

        // fake timers (rIC is absent in this window mock -> setTimeout branch)
        this.pending_timers = [];
        this.timer_seq = 0;

        // stats
        this.frames = 0;
        this.mounts = 0;
        this.unmounts = 0;
        this.kind_mounts = { init: 0, sync: 0, near: 0, pump: 0, idle: 0 };
        this.motion = { sync: 0, near: 0, pump: 0, unmount: 0 };
        this.blank_page_frames = 0;
        this.blank_no_writer = 0;
        this.peak_mounted = 0;
        this.post_cleanup_mounted = [];
        this.ever_mounted = new Set();
        this.ever_visible = new Set();
        this.mounted_at_stop = 0;
        this.backlog_at_stop = 0;
        this.in_motion = false;
        this._last_active = -1;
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

    run_due_timers() {
        const due = this.pending_timers.filter((t) => t.at <= NOW);
        if (!due.length) return;
        const t = due[0];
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
        if (this.in_motion) this.motion[kind] = (this.motion[kind] || 0) + 1;
        this.ever_mounted.add(i);
        return true;
    }

    unmount(i) {
        const pd = this.pages[i];
        if (!pd || !pd.page_element) return false;
        pd.page_element = null;
        pd.loaded = false;
        this.unmounts++;
        if (this.in_motion) this.motion.unmount++;
        return true;
    }

    mounted_count() {
        let n = 0;
        for (const p of this.pages) if (p.page_element) n++;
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

    /** Mirrors the real near-premount block: alternating ±, 2 per pass, breaks at doc edge. */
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
        this.run_due_timers();
        this.in_motion = moving;
        const active = Math.min(this.total - 1, Math.max(0, Math.floor(scroll_top / STRIDE)));
        this.active_page_index = active;
        if (moving) {
            // Continuous motion sweeps every page between two sampled positions
            // through the viewport: mark them displayed even if no frame sample
            // ever had them as "the visible page".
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

        // visible first, exactly like _check_page_visibility: _on_page_visible
        // before the near-premount block and before the pump.
        for (const i of vis) {
            if (!this.pages[i].page_element) {
                this.blank_page_frames++;
                if (!this.mount(i, 'sync')) this.blank_no_writer++;
            }
        }

        this.near_premount();

        if (moving || NOW - this._dr_last_scroll_t < 200) this.pump();

        if (!moving) {
            // idle queue: one page per frame inside the window, and like the real
            // _prerender_page it is subject to the mount gate (pages-render.js:936-938)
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

/* ═══════════════════════════ 4. ARM COMPILERS ═══════════════════════════ */

function compile_mount_methods(src) {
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

const TOTAL = 400;
const FLING_T = 160;
const SETTLE_T = 240;
const SCENARIOS = [
    { id: 'walk', pages: 60, label: 'quick scroll' },
    { id: 'stress', pages: 300, label: 'stress fling' },
];
const fling_scroll = (f, pages) => pages * STRIDE * (1 - Math.pow(1 - f / FLING_T, 2));

function make_arm_src(profile, idle_ms) {
    return arm_source(profile.id + '-' + idle_ms, [
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', idle_ms),
        (s) => patch_keep_distance(s, profile.keep),
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', 4),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', 3),
    ]);
}

function measure(profile, idle_ms, scenario) {
    NOW = 1000;
    const src = make_arm_src(profile, idle_ms);
    const sim = new MountSim({ total: TOTAL, profile, M: compile_mount_methods(src) });
    sim.bind_real();
    ACTIVE_SIM = sim;
    const span_pages = sim._dr_pump_span_pages();   // at active=0, before the fling

    // settled start: the window around page 0 is mounted
    for (let i = 0; i <= profile.keep && i < TOTAL; i++) { sim.mount(i, 'init'); sim.ever_visible.add(i); }

    const end_page = scenario.pages;
    const band10_start = end_page + 1;
    let band10_ready_frame = -1;
    for (let f = 0; f < FLING_T; f++) {
        NOW += FRAME_MS;
        sim.frame({ moving: true, scroll_top: fling_scroll(f, scenario.pages) });
    }
    sim.mounted_at_stop = sim.mounted_count();
    sim.backlog_at_stop = sim._recycle_worklist.length;
    for (let f = 0; f < SETTLE_T; f++) {
        NOW += FRAME_MS;
        sim.frame({ moving: false, scroll_top: end_page * STRIDE, idle_mounts: 1 });
        if (band10_ready_frame < 0) {
            let ready = true;
            for (let d = 1; d <= 10; d++) {
                const i = band10_start + d - 1;
                if (i < TOTAL && !sim.pages[i].page_element) { ready = false; break; }
            }
            if (ready) band10_ready_frame = f + 1;
        }
    }
    const motion_ops = sim.motion.sync + sim.motion.near + sim.motion.pump + sim.motion.unmount;
    return {
        profile, idle_ms, scenario,
        metrics: {
            pump_span_pages: span_pages,
            pump_mounts_motion: sim.motion.pump,
            near_mounts_motion: sim.motion.near,
            sync_mounts_motion: sim.motion.sync,
            unmounts_motion: sim.motion.unmount,
            peak_wrappers: sim.peak_mounted,
            avg_wrappers: sim.avg_mounted(),
            blank_page_frames: sim.blank_page_frames,
            first_content_ms: band10_ready_frame < 0 ? null : Math.round(band10_ready_frame * FRAME_MS),
            backlog_at_stop: sim.backlog_at_stop,
            wasted_at_stop: sim.never_displayed(),
            mt_ops_per_scan: +((motion_ops + sim.reads.pump) / FLING_T).toFixed(2),
            pump_reads: sim.reads.pump,
        },
        sim,
    };
}

/* ═══════════════════════════ 5. RUN ═══════════════════════════ */

const structural = [];
function check(label, cond, detail = '') {
    structural.push({ label, ok: !!cond, detail });
    console.log((cond ? 'VALID ' : 'INVALID ') + label + (detail ? '  [' + detail + ']' : ''));
}

// The low profile must really be the live low tier (the pin lives in the other probe).
{
    const wrong = ['wrapper_keep_distance', 'prerender_distance', 'prerender_urgent_span']
        .filter((k) => !Object.is(TIERS.low[k], LOW_SNAPSHOT[k]))
        .map((k) => k + ': ' + TIERS.low[k] + ' != ' + LOW_SNAPSHOT[k]);
    check('profile: LOW_SNAPSHOT matches the live low tier', wrong.length === 0, wrong.join('; '));
}

const rows = [];
for (const profile of PROFILES) {
    // structural: the arms really toggle the real predicate mid-gesture
    const mid = Math.floor(TOTAL / 2);
    const allowed = (idle) => {
        NOW = 1000;
        const src = make_arm_src(profile, idle);
        const sim = new MountSim({ total: TOTAL, profile, M: compile_mount_methods(src) });
        sim.bind_real();
        ACTIVE_SIM = sim;
        sim._dr_mount_block_until = 0;
        sim._dr_mark_render_gesture();
        return sim._mount_allowed_offscreen(mid);
    };
    check(profile.id + ': arm A blocks offscreen mount mid-gesture', allowed(100) === false);
    check(profile.id + ': arm B allows offscreen mount mid-gesture', allowed(0) === true);

    for (const scenario of SCENARIOS) {
        const A = measure(profile, 100, scenario);
        const B = measure(profile, 0, scenario);
        const tag = profile.id + '/' + scenario.id;
        check(tag + ': the A/B really reached the pump mount loop',
            A.metrics.pump_mounts_motion < B.metrics.pump_mounts_motion,
            'A=' + A.metrics.pump_mounts_motion + ' B=' + B.metrics.pump_mounts_motion);
        check(tag + ': no blank page without a writer',
            A.sim.blank_no_writer === 0 && B.sim.blank_no_writer === 0);
        check(tag + ': counts are in range',
            [A, B].every((r) => r.metrics.peak_wrappers <= TOTAL
                && r.metrics.blank_page_frames <= FLING_T
                && r.metrics.first_content_ms !== null && r.metrics.first_content_ms >= 0));
        rows.push({ profile, scenario, A, B });
    }
}

// structural: the profile really changes the executed span arithmetic
{
    NOW = 1000;
    const src = make_arm_src(PROFILES[0], 100);
    const M = compile_mount_methods(src);
    const span = (profile) => {
        const sim = new MountSim({ total: TOTAL, profile, M });
        sim.bind_real();
        ACTIVE_SIM = sim;
        return sim._dr_pump_span_pages();
    };
    const s_low = span(PROFILES[0]);
    const s_bal = span(PROFILES[1]);
    check('profile: pump span differs low < balanced at 1080p fit-width',
        s_low < s_bal, 'low=' + s_low + ' balanced=' + s_bal);
}

/* ═══════════════════════════ 6. DECISION TABLE ═══════════════════════════ */

const METRICS = [
    ['pump_span_pages', 'pump span pages (profile)'],
    ['pump_mounts_motion', 'offscreen DOM mounts in motion'],
    ['near_mounts_motion', 'near-premount mounts in motion'],
    ['sync_mounts_motion', 'sync mounts in motion'],
    ['unmounts_motion', 'unmount ops in motion'],
    ['peak_wrappers', 'wrapper count peak'],
    ['avg_wrappers', 'avg wrappers after cleanup'],
    ['blank_page_frames', 'blank frames (visible, no DOM)'],
    ['first_content_ms', 'first content ms (post-stop +10)'],
    ['backlog_at_stop', 'recycle backlog at stop'],
    ['wasted_at_stop', 'mounted, never displayed'],
    ['mt_ops_per_scan', 'main-thread ops per scan'],
    ['pump_reads', 'pump page-list reads'],
];

/*
 * Decision rule (documented, not asserted):
 * The recorded decision is "the mount gate may be deleted ONLY after a low-end
 * comparison confirms no real impact". So the verdict asks exactly that
 * question: does deleting it (arm B = MOUNT_IDLE_AFTER_MS 0) measurably change
 * the executed work? Impact is total DOM mount work during motion plus peak
 * wrappers. The gate's own price -- post-stop prefetch latency -- is printed
 * next to it so KEEP is never mistaken for "free".
 */
function verdict_for(r) {
    const { A, B } = r;
    const motion_mounts = (m) => m.pump_mounts_motion + m.near_mounts_motion + m.sync_mounts_motion;
    const net_saved = motion_mounts(B.metrics) - motion_mounts(A.metrics);
    const peak_saved = B.metrics.peak_wrappers - A.metrics.peak_wrappers;
    const delay_ms = A.metrics.first_content_ms - B.metrics.first_content_ms;
    const extra_sync_ms = Math.round((A.metrics.blank_page_frames - B.metrics.blank_page_frames) * FRAME_MS);
    const latency_ms = delay_ms + extra_sync_ms;
    let verdict, reason;
    if (net_saved <= 1 && peak_saved <= 1) {
        verdict = 'REMOVE-CANDIDATE';
        reason = 'deleting the gate changes nothing measurable (motion mounts '
            + net_saved + ', peak ' + peak_saved + ')';
    } else {
        verdict = 'KEEP';
        reason = 'deleting the gate adds ' + Math.max(0, net_saved) + ' motion mounts and '
            + Math.max(0, peak_saved) + ' peak wrappers; the gate costs ' + latency_ms
            + ' ms (post-stop delay ' + delay_ms + ', sync frames ' + extra_sync_ms + ')';
    }
    return { verdict, reason, net_saved, peak_saved, delay_ms, latency_ms };
}

console.log('\n================ MOUNT GATE / LOW-END RATIONALITY PROBE ================');
console.log('snapshot: ' + SNAP);
console.log('profile: 1080p DPR1 fit-width, 4-core CPU model, 400 pages, fixed '
    + FLING_T + '-frame fling (walk=60 pages, stress=300 pages)');
console.log('(probe output is a measurement; the only hard checks are structural)\n');

const low_verdicts = [];
for (const row of rows) {
    const { profile, scenario, A, B } = row;
    const v = verdict_for(row);
    if (profile.id === 'low') low_verdicts.push({ scenario: scenario.id, ...v });
    console.log('\n--- M1 [' + profile.id + '/' + scenario.id + '] (' + scenario.label
        + '): mount gate, MOUNT_IDLE_AFTER_MS 100 (A) vs 0 (B) ---');
    console.log('profile params: keep=' + profile.keep + ' prerender_distance=' + profile.prerender_distance
        + ' urgent_span=' + profile.urgent_span + ' premount=' + profile.premount + ' cores=' + profile.cores);
    const name_w = 38;
    const col = 14;
    console.log('metric'.padEnd(name_w) + 'arm A (100)'.padStart(col) + 'arm B (0)'.padStart(col));
    for (const [key, label] of METRICS) {
        console.log(label.padEnd(name_w)
            + String(A.metrics[key]).padStart(col) + String(B.metrics[key]).padStart(col));
    }
    console.log('delta if the gate is deleted: motion mounts '
        + (v.net_saved > 0 ? '+' : '') + v.net_saved
        + ', peak wrappers ' + (v.peak_saved > 0 ? '+' : '') + v.peak_saved
        + ', latency ' + (v.latency_ms > 0 ? '-' : '+') + Math.abs(v.latency_ms) + ' ms');
    console.log('VERDICT [' + profile.id + '/' + scenario.id + ']: ' + v.verdict + '  (' + v.reason + ')');
}

{
    const walk = low_verdicts.find((v) => v.scenario === 'walk');
    const stress = low_verdicts.find((v) => v.scenario === 'stress');
    const keep = walk.verdict === 'KEEP' && stress.verdict === 'KEEP';
    console.log('\nnote: low and balanced rows differ only in `pump span pages`: the pump premount loop');
    console.log('mounts the first missing page regardless of span, so the tier does not change these counters.');
    console.log('\nLOW-END RECOMMENDATION (the requested two-way verdict): '
        + (keep ? 'KEEP' : 'REMOVE-CANDIDATE')
        + '  (walk: ' + walk.verdict + '; stress: ' + stress.verdict + ')');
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
