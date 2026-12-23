/**
 * opt-mount-window.mjs
 *
 * RATIONALITY PROBE (A/B) for the mount / virtualisation family.
 *
 * It is a MEASUREMENT, not a regression guard: it prints a decision table and
 * exits 0 as long as the measurement itself is valid (the arms really change
 * the real predicate, every count is in range, no budget is violated). It never
 * asserts a winner.
 *
 * What is real vs. modelled
 * -------------------------
 * Executed from the real reader source (snapshot below, never the live tree):
 *   _in_mount_window            (W1 / W3 window)
 *   _mount_allowed_offscreen    (W2 / W3 gate)
 *   _dr_mark_render_gesture     (W2 renew point, reads MOUNT_IDLE_AFTER_MS)
 *   _dr_prerender_pump_tick     (the real DOM premount loop + gate `break`)
 *   _dr_pump_span_pages         (real span arithmetic)
 *   _cleanup_hidden_page_gpu    (the real unmount-outside-window decision)
 *   _recycle_enqueue / _drain_recycle_worklist / _recycle_execute
 *   _is_page_near_active
 *   _dom_virtualize            (W4 threshold)
 *   _build_page_dom            (W4 / W5 first-screen window)
 *
 * Modelled (documented in each place): page geometry, the per-frame fling
 * profile, the visible-page set, and the ±K near-premount mount rate (2/frame,
 * the real block's own cap). Those are workload, not mechanism: every A/B
 * difference below flows through an executed real method.
 *
 * The probe snapshots src/ + tests/ into a fresh os.tmpdir() directory first,
 * and applies every arm's source patch to a copy inside that snapshot only.
 *
 * Usage: node tests/opt-mount-window.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* ═══════════════════════════ 0. SNAPSHOT ═══════════════════════════ */

const ROOT = process.cwd();
const SNAP = fs.mkdtempSync(path.join(os.tmpdir(), 'opt-mount-window-'));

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

// src/ is the subject; tests/ is snapshotted too (the convention: everything
// runs there), but nothing from tests/ is executed except the reader-source
// helper, which is read as a file convention re-implemented below.
copy_best_effort(path.join(ROOT, 'src'), path.join(SNAP, 'src'));
try { copy_best_effort(path.join(ROOT, 'tests'), path.join(SNAP, 'tests')); } catch { /* a concurrent write; src/ is what matters */ }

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

/** The `_dom_virtualize` arrow lives in document_reader.js, not in a method. */
function make_dom_virtualize(src, window_obj) {
    const m = /this\._dom_virtualize = \(\) => \{([\s\S]*?)\n        \};/.exec(src);
    if (!m) throw new Error('_dom_virtualize arrow not found');
    return new Function('window', 'DOM_VIRTUALIZE_MIN_PAGES',
        'return function () {' + m[1] + '\n};')(window_obj, read_const(src, 'DOM_VIRTUALIZE_MIN_PAGES'));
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

/* ═══════════════════════════ 2. SHARED FAKE ENV ═══════════════════════════ */

let NOW = 1000;
const fakePerf = { now: () => NOW };
const WIN = { state: {}, requestIdleCallback: () => 0 };
const raf_stub = () => 1;
const caf_stub = () => {};

/* Geometry: A4 at 1000 CSS px wide, one page fills a 1080p viewport. */
const PAGE_W = 1000;
const PAGE_H = Math.round(PAGE_W / 0.70710678);   // 1414
const GAP = 12;
const PAD = 24;
const VIEW_H = 1080;
const top_of = (i) => PAD + i * (PAGE_H + GAP);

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

/* ═══════════════════════════ 3. THE SIM ═══════════════════════════
 *
 * One frame = one visibility pass + one pump tick + one cleanup pass.
 * The real methods are bound from the arm's compiled set M.
 */
class MountSim {
    constructor({ total, keep, premount, M }) {
        this.total = total;
        this.keep = keep;
        this.premount = premount;
        this.M = M;
        this.pages = page_list(total);
        this.page_manager = { pages_list: this.pages, current_index: 0 };
        this.active_page_index = 0;
        this.dr_scale = 1;

        // reader fields the real methods touch
        this._wrapper_keep_distance = keep;
        this._premount_near_pages = premount;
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
        this._render_resume_timer = 1;       // non-null: _dr_mark_render_gesture skips setTimeout
        this._render_host = null;
        this._dr_flip_animate_cancel = () => {};

        // pump
        this._dr_prerender_pumping = true;
        this._prerender_enabled = true;
        this._open_prerender_locked = false;
        this._dr_prerender_pump_raf = null;
        this._prerender_urgent_span = 16;
        this._prerender_distance = 10;
        this._dr_renders_paused = () => this._renders_paused === true;
        this._renders_paused = false;
        this._render_pdf_page_direct = () => Promise.resolve();
        this._prerender_page = () => Promise.resolve();
        this._prerender_already_adequate = () => true;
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
        this._recycle_batch_max = 1e9;
        this._virtualize_page = () => {};
        this._unmount_page_element = (i) => this.unmount(i);

        // stats
        this.frames = 0;
        this.mounts = 0;
        this.unmounts = 0;
        this.sync_mounts = 0;
        this.near_mounts = 0;
        this.pump_mounts = 0;
        this.init_mounts = 0;
        this.idle_mounts = 0;
        this.blank_page_frames = 0;
        this.blank_near_end = 0;
        this.peak_mounted = 0;
        this.post_cleanup_mounted = [];
        this.ever_mounted = new Set();
        this.ever_visible = new Set();
        this.pump_mounts_pages = [];
        this.pump_mounts_tail = 0;
        this.pump_mounts_during_motion = 0;
        this.sync_mounts_during_motion = 0;
        this.near_mounts_during_motion = 0;
        this.mounted_at_stop = 0;
        this.wasted_at_stop = 0;
    }

    bind_real() {
        const M = this.M;
        this._in_mount_window = (i) => M.in_mount_window.call(this, i);
        this._mount_allowed_offscreen = (i) => M.mount_allowed.call(this, i);
        this._dr_mark_render_gesture = () => M.mark_gesture.call(this);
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

    mount(i, kind) {
        const pd = this.pages[i];
        if (!pd || pd.page_element) return false;
        pd.page_element = { dataset: { page: i }, style: {}, appendChild() {} };
        pd.loaded = true;
        this.mounts++;
        this[kind + '_mounts'] = (this[kind + '_mounts'] || 0) + 1;
        this.ever_mounted.add(i);
        return true;
    }

    unmount(i) {
        const pd = this.pages[i];
        if (!pd?.page_element) return;
        pd.page_element = null;
        pd.loaded = false;
        this.unmounts++;
    }

    mounted_count() {
        let n = 0;
        for (const p of this.pages) if (p.page_element) n++;
        return n;
    }

    mounted_ahead(active) {
        let n = 0;
        for (let i = active + 1; i < this.total; i++) if (this.pages[i].page_element) n++;
        return n;
    }

    visible(active) {
        const top = this.pages[active]._cached_top;
        const out = [];
        for (let i = Math.max(0, active - 2); i <= Math.min(this.total - 1, active + 3); i++) {
            const t = this.pages[i]._cached_top;
            if (t + PAGE_H > top && t < top + VIEW_H) out.push(i);
        }
        return out;
    }

    /** Mirrors the real near-premount block: alternating ±, 2 per pass, breaks at doc edge. */
    near_premount() {
        const active = this.active_page_index;
        let mounted = 0;
        for (const step of [1, -1]) {
            if (mounted >= 2) break;
            for (let d = 1; d <= this.premount; d++) {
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
        this._dr_prerender_pump_tick();
        this._dr_prerender_pumping = false;
        this._dr_prerender_pump_raf = null;
    }

    cleanup() {
        this._recycle_last_run = -Infinity;
        this._cleanup_hidden_page_gpu();
        this.post_cleanup_mounted.push(this.mounted_count());
    }

    frame({ active, moving, idle_mounts = 0, tail_start = -1 }) {
        // Continuous motion sweeps every page between two sampled positions
        // through the viewport: mark them displayed even if the discrete frame
        // sample never had them as "the visible page".
        if (moving && this._last_active >= 0) {
            const lo = Math.min(this._last_active, active);
            const hi = Math.max(this._last_active, active);
            for (let i = lo; i <= hi; i++) this.ever_visible.add(i);
        }
        this._last_active = active;
        this.active_page_index = active;
        if (moving) {
            this._dr_last_scroll_t = NOW;
            this._dr_mark_render_gesture();
        }
        this._renders_paused = moving;

        const vis = this.visible(active);
        for (const p of this.pages) p.is_visible = false;
        for (const i of vis) { this.pages[i].is_visible = true; this.ever_visible.add(i); }

        for (const i of vis) {
            if (!this.pages[i].page_element) {
                this.blank_page_frames++;
                if (tail_start >= 0 && i >= tail_start) this.blank_near_end++;
                this.mount(i, 'sync');
                if (moving) this.sync_mounts_during_motion++;
            }
        }

        this.near_premount();
        if (moving) this.near_mounts_during_motion += 0; // near mounts counted below

        const pumpBefore = this.pump_mounts;
        this.pump();
        if (moving) this.pump_mounts_during_motion += this.pump_mounts - pumpBefore;

        // idle queue: one page per frame inside the window, and like the real
        // _prerender_page it is subject to the mount gate (pages-render.js:916)
        for (let n = 0; n < idle_mounts; n++) {
            let target = -1;
            for (let d = 1; d <= this.keep; d++) {
                const i = active + d;
                if (i >= this.total) break;
                if (!this.pages[i].page_element && this._in_mount_window(i)
                    && this._mount_allowed_offscreen(i)) { target = i; break; }
            }
            if (target >= 0) this.mount(target, 'idle');
            else break;
        }

        this.peak_mounted = Math.max(this.peak_mounted, this.mounted_count());
        this.cleanup();
        this.frames++;
    }

    /* ---- summaries ---- */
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
            { MOUNT_IDLE_AFTER_MS: read_const(src, 'MOUNT_IDLE_AFTER_MS'), performance: fakePerf, setTimeout: () => 1 }),
        pump_tick: make_method(src, '_dr_prerender_pump_tick',
            { performance: fakePerf, requestAnimationFrame: raf_stub, cancelAnimationFrame: caf_stub }),
        pump_span: make_method(src, '_dr_pump_span_pages'),
        cleanup: make_method(src, '_cleanup_hidden_page_gpu', { performance: fakePerf, window: WIN }),
        near_active: make_method(src, '_is_page_near_active'),
        recycle_enqueue: make_method(src, '_recycle_enqueue'),
        drain: make_method(src, '_drain_recycle_worklist', { window: WIN }),
        recycle_execute: make_method(src, '_recycle_execute'),
        dom_virtualize: make_dom_virtualize(src, WIN),
    };
}

function make_sim(src, { total, keep, premount }) {
    NOW = 1000;
    const sim = new MountSim({ total, keep, premount, M: compile_mount_methods(src) });
    sim.bind_real();
    return sim;
}

/* ═══════════════════════════ 5. MECHANISMS ═══════════════════════════ */

const results = [];
function record(mech, scenario, arms, metrics, benefit, cost, reason_keys) {
    results.push({ mech, scenario, arms, metrics, benefit, cost, reason_keys });
}

const FLING_T = 160;
const fling_active = (f) => Math.round(300 * (1 - Math.pow(1 - f / FLING_T, 2)));

/* ───────────── W1: mount window ───────────── */
function measure_w1(keep) {
    const src = arm_source('w1-' + keep, [
        (s) => patch_keep_distance(s, keep),
        // other mechanisms pinned at their shipped values
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', 100),
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', 4),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', 3),
    ]);
    const tiered = read_const(src, 'RENDER_PERF_TIERS');
    const effective_keep = tiered.balanced.wrapper_keep_distance;
    const sim = make_sim(src, { total: 400, keep: effective_keep, premount: 5 });

    // settled start: the idle queue has filled the window around page 0
    for (let i = 0; i <= effective_keep && i < 400; i++) { sim.mount(i, 'init'); sim.ever_visible.add(i); }
    for (let f = 0; f < FLING_T; f++) {
        NOW += 16.7;
        sim.frame({ active: fling_active(f), moving: true });
    }
    sim.mounted_at_stop = sim.mounted_count();
    sim.wasted_at_stop = sim.never_displayed();
    for (let f = 0; f < 60; f++) {
        NOW += 16.7;
        sim.frame({ active: 300, moving: false, idle_mounts: 1 });
    }
    return {
        keep: effective_keep,
        metrics: {
            peak_wrappers: sim.peak_mounted,
            avg_wrappers: sim.avg_mounted(),
            settled_wrappers: sim.mounted_count(),
            ahead_at_settle: sim.mounted_ahead(300),
            blank_page_frames: sim.blank_page_frames,
            sync_mounts: sim.sync_mounts_during_motion,
            pump_mounts_motion: sim.pump_mounts_during_motion,
            pump_mounts_settle: sim.pump_mounts - sim.pump_mounts_during_motion,
            near_mounts: sim.near_mounts_during_motion,
            never_displayed: sim.never_displayed(),
        },
    };
}

/* ───────────── W2: mount gate ───────────── */
function measure_w2(idle_ms) {
    const src = arm_source('w2-' + idle_ms, [
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', idle_ms),
        (s) => patch_keep_distance(s, 50),
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', 4),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', 3),
    ]);
    const sim = make_sim(src, { total: 400, keep: 50, premount: 5 });
    for (let i = 0; i <= 50; i++) { sim.mount(i, 'init'); sim.ever_visible.add(i); }

    for (let f = 0; f < FLING_T; f++) {
        NOW += 16.7;
        sim.frame({ active: fling_active(f), moving: true });
    }
    sim.mounted_at_stop = sim.mounted_count();
    sim.wasted_at_stop = sim.never_displayed();

    // catch-up: forward ±10 ready again (the pump fills ahead one page per tick)
    let catch_up = -1;
    const stop = NOW;
    for (let f = 0; f < 300; f++) {
        NOW += 16.7;
        sim.frame({ active: 300, moving: false, idle_mounts: 1 });
        let ready = true;
        for (let d = 1; d <= 10; d++) {
            const i = 300 + d;
            if (i < 400 && !sim.pages[i].page_element) { ready = false; break; }
        }
        if (ready) { catch_up = f + 1; break; }
    }
    return {
        idle_ms,
        metrics: {
            offscreen_mounts_motion: sim.pump_mounts_during_motion,
            sync_mounts_motion: sim.sync_mounts_during_motion,
            blank_page_frames: sim.blank_page_frames,
            catch_up_frames: catch_up,
            wasted_at_stop: sim.wasted_at_stop,
            ops_after_stop: sim.mounts - sim.mounted_at_stop,
            peak_wrappers: sim.peak_mounted,
        },
        stop,
    };
}

/* ───────────── W3: tail exemption / tail keep ───────────── */
function measure_w3(on) {
    const exempt = on ? 4 : 0;
    const tailkeep = on ? 3 : 0;
    const src = arm_source('w3-' + (on ? 'on' : 'off'), [
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', exempt),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', tailkeep),
        (s) => patch_keep_distance(s, 50),
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', 100),
    ]);
    const M = compile_mount_methods(src);
    NOW = 1000;
    // predicate probes at the two places the tail settings act
    const probe = new MountSim({ total: 400, keep: 50, premount: 5, M });
    probe.bind_real();
    probe.active_page_index = 346;
    const hi_at_346 = (() => {
        let hi = -1;
        for (let i = 0; i < 400; i++) if (probe._in_mount_window(i)) hi = i;
        return hi;
    })();
    probe.active_page_index = 340;
    probe._dr_mount_block_until = NOW + 100;
    const tail_allowed_during_motion = probe._mount_allowed_offscreen(396);

    const sim = new MountSim({ total: 400, keep: 50, premount: 5, M });
    sim.bind_real();
    for (let i = 0; i <= 50; i++) { sim.mount(i, 'init'); sim.ever_visible.add(i); }
    // fast approach into the tail (3.45 pages/frame): faster than the ungated
    // near-premount rate (2/frame), which is the case the tail exemption exists for
    for (let f = 0; f < 20; f++) {
        NOW += 16.7;
        const active = Math.round(330 + 69 * (f / 19));
        sim.frame({ active, moving: true, tail_start: 395 });
    }
    for (let f = 0; f < 20; f++) {
        NOW += 16.7;
        sim.frame({ active: 399, moving: false, idle_mounts: 1, tail_start: 395 });
    }
    let tail_mounted = 0;
    for (let i = 396; i < 400; i++) if (sim.pages[i].page_element) tail_mounted++;
    return {
        on,
        metrics: {
            window_hi_at_346: hi_at_346,
            tail_allowed_motion: tail_allowed_during_motion ? 1 : 0,
            pump_tail_mounts: sim.pump_mounts_tail,
            blank_near_end: sim.blank_near_end,
            tail_mounted_at_end: tail_mounted,
            unmounts_total: sim.unmounts,
        },
    };
}

/* ───────────── W4: virtualisation threshold ───────────── */
function measure_w4(threshold, total) {
    const src = arm_source('w4-' + threshold + '-' + total, [
        (s) => patch_number_const(s, 'DOM_VIRTUALIZE_MIN_PAGES', threshold),
        (s) => patch_keep_distance(s, 50),
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', 100),
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', 4),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', 3),
    ]);
    const M = compile_mount_methods(src);
    const virtualize = (() => {
        NOW = 1000;
        const probe = { page_manager: { pages_list: new Array(total) } };
        return !!M.dom_virtualize.call(probe);
    })();
    const built = run_build_page_dom(src, { total, active: 0, premount: 5, virtualize });

    NOW = 1000;
    const sim = new MountSim({ total, keep: 50, premount: 5, M });
    sim.bind_real();
    for (const i of built.mounted_indices) { sim.mount(i, 'init'); sim.ever_visible.add(i); }
    for (let f = 0; f < 60; f++) {
        NOW += 16.7;
        const active = Math.round((total - 1) * (f / 59));
        sim.frame({ active, moving: true });
    }
    return {
        threshold, total,
        metrics: {
            virtualize: virtualize ? 1 : 0,
            built_at_open: built.built,
            build_ops_at_open: built.ops,
            peak_wrappers: sim.peak_mounted,
            avg_wrappers: sim.avg_mounted(),
            settled_wrappers: sim.mounted_count(),
            mount_ops: sim.mounts - built.built,
            unmount_ops: sim.unmounts,
            blank_page_frames: sim.blank_page_frames,
        },
    };
}

/* ───────────── W5: near premount ───────────── */
function measure_w5(k) {
    const src = arm_source('w5-' + k, [
        (s) => patch_number_const(s, 'PREMOUNT_NEAR_PAGES', k),
        (s) => patch_keep_distance(s, 50),
        (s) => patch_number_const(s, 'MOUNT_IDLE_AFTER_MS', 100),
        (s) => patch_number_const(s, 'MOUNT_TAIL_EXEMPT_PAGES', 4),
        (s) => patch_number_const(s, 'MOUNT_TAIL_KEEP_PAGES', 3),
    ]);
    const premount = read_const(src, 'PREMOUNT_NEAR_PAGES');
    const M = compile_mount_methods(src);
    const built = run_build_page_dom(src, { total: 400, active: 100, premount, virtualize: true });

    NOW = 1000;
    const sim = new MountSim({ total: 400, keep: 50, premount, M });
    sim.bind_real();
    for (const i of built.mounted_indices) { sim.mount(i, 'init'); sim.ever_visible.add(i); }
    for (let f = 0; f < 40; f++) {
        NOW += 16.7;
        sim.frame({ active: 100 + f, moving: true });
    }
    return {
        k: premount,
        metrics: {
            built_at_open: built.built,
            peak_wrappers: sim.peak_mounted,
            sync_mounts: sim.sync_mounts_during_motion,
            near_mounts: sim.near_mounts,
            blank_page_frames: sim.blank_page_frames,
            never_displayed: sim.never_displayed(),
        },
    };
}

/* ═══════════════════════════ 6. _build_page_dom (real) ═══════════════════════════ */

function run_build_page_dom(src, { total, active, premount, virtualize }) {
    const pages = page_list(total);
    const el = () => ({
        className: '', style: {}, dataset: {}, children: [],
        appendChild(c) { this.children.push(c); },
    });
    const wrapper = el();
    const fragment = { children: [], appendChild(c) { this.children.push(c); } };
    const document_mock = {
        createElement: () => el(),
        createDocumentFragment: () => fragment,
    };
    const build = make_method(src, '_build_page_dom', { document: document_mock });
    let ops = 0;
    const self = {
        _scroll_container: { innerHTML: '', appendChild() {} },
        _zoom_wrapper: wrapper,
        _get_page_base_width: () => PAGE_W,
        page_manager: { pages_list: pages },
        _refresh_page_aspect() {},
        _premount_near_pages: premount,
        active_page_index: active,
        _dom_virtualize: () => virtualize,
        _spawn_page_element(i) {
            ops++;
            pages[i].page_element = el();
            return pages[i].page_element;
        },
        _batch_read_page_positions() {},
        _sync_layout_constants() {},
        _compute_page_layout() {},
        _apply_page_positions() {},
        dr_scale: 1,
        _dr_sync_transform() {},
    };
    build.call(self);
    const mounted_indices = [];
    pages.forEach((p, i) => { if (p.page_element) mounted_indices.push(i); });
    return { built: mounted_indices.length, mounted_indices, ops };
}

/* ═══════════════════════════ 7. RUN ═══════════════════════════ */

const structural = [];
function check(label, cond, detail = '') {
    structural.push({ label, ok: !!cond, detail });
    console.log((cond ? 'VALID ' : 'INVALID ') + label + (detail ? '  [' + detail + ']' : ''));
}

// W1
{
    const arms = [50, 8, 100].map((keep) => {
        const r = measure_w1(keep);
        return { name: 'A=50'.replace('50', String(keep)), label: String(keep), metrics: r.metrics, keep: r.keep };
    });
    const metrics = [
        ['peak_wrappers', 'peak wrappers (memory proxy)'],
        ['avg_wrappers', 'avg wrappers after cleanup'],
        ['settled_wrappers', 'wrappers after settle'],
        ['ahead_at_settle', 'mounted ahead at settle'],
        ['blank_page_frames', 'blank page frames (fling)'],
        ['sync_mounts', 'sync mounts during fling'],
        ['pump_mounts_motion', 'pump mounts during fling'],
        ['pump_mounts_settle', 'pump mounts after stop'],
        ['never_displayed', 'mounted, never displayed'],
    ];
    const benefit = (a) => -a.metrics.sync_mounts - a.metrics.blank_page_frames + 0.1 * a.metrics.ahead_at_settle;
    const cost = (a) => a.metrics.peak_wrappers;
    record('W1', '400-page fling, window 50 vs 8 vs 100', arms, metrics, benefit, cost);
    const sig = new Set(arms.map((a) => a.metrics.peak_wrappers + ':' + a.metrics.ahead_at_settle));
    check('W1 arms really differ (peak/ ahead signature)', sig.size >= 2, [...sig].join(' | '));
    check('W1 no wrapper budget violation (peak <= 400)',
        arms.every((a) => a.metrics.peak_wrappers <= 400),
        arms.map((a) => a.metrics.peak_wrappers).join(','));
    check('W1 settled wrappers within the window budget (2W+1+tail)',
        arms.every((a) => a.metrics.settled_wrappers <= 2 * a.keep + 1 + 3),
        arms.map((a) => a.keep + ':' + a.metrics.settled_wrappers).join(','));
}

// W2
{
    const arms = [100, 0, 1000].map((idle) => {
        const r = measure_w2(idle);
        return { name: String(idle), label: String(idle), metrics: r.metrics };
    });
    const metrics = [
        ['offscreen_mounts_motion', 'pump mounts during motion'],
        ['sync_mounts_motion', 'sync mounts during motion'],
        ['blank_page_frames', 'blank page frames'],
        ['catch_up_frames', 'frames to +10 ready after stop'],
        ['wasted_at_stop', 'mounted never shown (at stop)'],
        ['ops_after_stop', 'mount ops after stop'],
        ['peak_wrappers', 'peak wrappers'],
    ];
    const benefit = (a) => -a.metrics.sync_mounts_motion - a.metrics.blank_page_frames;
    const cost = (a) => a.metrics.offscreen_mounts_motion + a.metrics.catch_up_frames / 10;
    record('W2', '400-page fling, MOUNT_IDLE_AFTER_MS 100 vs 0 vs 1000', arms, metrics, benefit, cost);
    const sig = new Set(arms.map((a) => a.metrics.offscreen_mounts_motion + ':' + a.metrics.catch_up_frames));
    check('W2 arms really differ (pump mounts / catch-up)', sig.size >= 2, [...sig].join(' | '));
    check('W2 counts are in range',
        arms.every((a) => a.metrics.blank_page_frames >= 0 && a.metrics.catch_up_frames >= 0
            && a.metrics.peak_wrappers <= 400));
}

// W3
{
    const arms = [true, false].map((on) => {
        const r = measure_w3(on);
        return { name: on ? 'on' : 'off', label: on ? 'on (4/3)' : 'off (0/0)', metrics: r.metrics, on };
    });
    const metrics = [
        ['window_hi_at_346', 'window hi at active=346'],
        ['tail_allowed_motion', 'tail mount allowed in motion'],
        ['pump_tail_mounts', 'pump mounts in last 4 pages'],
        ['blank_near_end', 'blank frames near end'],
        ['tail_mounted_at_end', 'last 4 pages mounted at end'],
        ['unmounts_total', 'unmount ops'],
    ];
    const benefit = (a) => -a.metrics.blank_near_end;
    const cost = (a) => a.metrics.pump_tail_mounts;
    record('W3', 'fling into the document tail, tail exemption/keep on vs off', arms, metrics, benefit, cost);
    check('W3 arms really differ (window hi / tail gate)',
        arms[0].metrics.window_hi_at_346 !== arms[1].metrics.window_hi_at_346
        || arms[0].metrics.tail_allowed_motion !== arms[1].metrics.tail_allowed_motion,
        arms.map((a) => a.metrics.window_hi_at_346).join(','));
    check('W3 tail pages are within the document', arms.every((a) => a.metrics.tail_mounted_at_end <= 4));
}

// W4
for (const total of [60, 100, 101]) {
    const arms = [100, 0, 1e9].map((th) => {
        const r = measure_w4(th, total);
        return { name: String(th), label: String(th), metrics: r.metrics };
    });
    const metrics = [
        ['virtualize', 'virtualised (1/0)'],
        ['built_at_open', 'wrappers built at open'],
        ['build_ops_at_open', 'build ops at open'],
        ['peak_wrappers', 'peak wrappers (pan)'],
        ['avg_wrappers', 'avg wrappers'],
        ['settled_wrappers', 'wrappers after pan'],
        ['mount_ops', 'mount ops during pan'],
        ['unmount_ops', 'unmount ops during pan'],
        ['blank_page_frames', 'blank page frames'],
    ];
    const benefit = (a) => -a.metrics.avg_wrappers;
    const cost = (a) => a.metrics.mount_ops + a.metrics.unmount_ops;
    record('W4', total + '-page document, DOM_VIRTUALIZE_MIN_PAGES 100 vs 0 vs huge', arms, metrics, benefit, cost);
    const sig = new Set(arms.map((a) => a.metrics.virtualize + ':' + a.metrics.built_at_open));
    check('W4(' + total + ') arms really differ (virtualize/build)', sig.size >= 2, [...sig].join(' | '));
    check('W4(' + total + ') build never exceeds the document',
        arms.every((a) => a.metrics.built_at_open <= total && a.metrics.peak_wrappers <= total));
    check('W4(' + total + ') settled wrappers within budget (window or whole document)',
        arms.every((a) => a.metrics.settled_wrappers <= (a.metrics.virtualize ? 2 * 50 + 1 + 3 : total)),
        arms.map((a) => a.metrics.virtualize + ':' + a.metrics.settled_wrappers).join(','));
}

// W5
{
    const arms = [5, 0, 10].map((k) => {
        const r = measure_w5(k);
        return { name: String(k), label: String(k), metrics: r.metrics };
    });
    const metrics = [
        ['built_at_open', 'wrappers built at open'],
        ['peak_wrappers', 'peak wrappers'],
        ['sync_mounts', 'sync mounts during pan'],
        ['near_mounts', 'near-premount mounts'],
        ['blank_page_frames', 'blank page frames'],
        ['never_displayed', 'mounted, never displayed'],
    ];
    const benefit = (a) => -a.metrics.sync_mounts - a.metrics.blank_page_frames;
    const cost = (a) => a.metrics.peak_wrappers;
    record('W5', 'first screen at page 100, PREMOUNT_NEAR_PAGES 5 vs 0 vs 10', arms, metrics, benefit, cost);
    const sig = new Set(arms.map((a) => a.metrics.built_at_open));
    check('W5 arms really differ (built at open)', sig.size === 3, [...sig].join(' | '));
    check('W5 built window <= 2K+1',
        [5, 0, 10].every((k, i) => arms[i].metrics.built_at_open <= 2 * k + 1),
        arms.map((a) => a.metrics.built_at_open).join(','));
}

/* ═══════════════════════════ 8. DECISION TABLE ═══════════════════════════ */

const NOISE = 1;   // one mount / one frame is measurement noise at this scale

function decide(entry) {
    const { arms, benefit, cost } = entry;
    const base = arms[0];
    const deltas = arms.slice(1).map((a) => ({
        name: a.name,
        db: +(benefit(a) - benefit(base)).toFixed(2),
        dc: +(cost(a) - cost(base)).toFixed(2),
    }));
    const values = arms.map(benefit);
    const spread = +(Math.max(...values) - Math.min(...values)).toFixed(2);
    const improves = deltas.filter((d) => d.db > NOISE);
    const dominates = improves.find((d) => d.dc <= 0);
    let verdict, reason;
    if (spread <= NOISE) {
        verdict = 'REMOVE-CANDIDATE';
        reason = 'benefit spread across arms is ' + spread + ' (<= ' + NOISE + '): the knob buys nothing';
    } else if (dominates) {
        verdict = 'KEEP';
        reason = 'arm ' + dominates.name + ' improves benefit by ' + dominates.db + ' at no extra cost';
    } else if (!improves.length) {
        verdict = 'KEEP';
        reason = 'arm A is Pareto-optimal: no arm improves the benefit metric over it';
    } else {
        verdict = 'INVESTIGATE';
        const dominated = deltas.filter((d) => d.db <= NOISE && d.dc > 0);
        reason = 'benefit only improves together with cost: '
            + improves.map((d) => d.name + ' (db=' + d.db + ' dc=' + d.dc + ')').join(', ')
            + (dominated.length ? '; dominated: ' + dominated.map((d) => d.name + ' (dc=' + d.dc + ')').join(', ') : '');
    }
    return { verdict, reason, deltas, spread };
}

console.log('\n================ MOUNT / VIRTUALISATION RATIONALITY PROBE ================');
console.log('snapshot: ' + SNAP);
console.log('(probe output is a measurement; the only hard checks are structural)\n');

for (const entry of results) {
    const { verdict, reason, deltas } = decide(entry);
    console.log('\n--- ' + entry.mech + ': ' + entry.scenario + ' ---');
    const name_w = 31;
    const col = 13;
    console.log('metric'.padEnd(name_w) + entry.arms.map((a) => a.label.padStart(col)).join(''));
    for (const [key, label] of entry.metrics) {
        console.log(label.padEnd(name_w) + entry.arms.map((a) => String(a.metrics[key]).padStart(col)).join(''));
    }
    console.log('Δ vs A:  ' + deltas.map((d) => 'arm ' + d.name + ' benefit ' + (d.db > 0 ? '+' : '') + d.db + ', cost ' + (d.dc > 0 ? '+' : '') + d.dc).join('  |  '));
    console.log('VERDICT: ' + verdict + '  (' + reason + ')');
}

/* ═══════════════════════════ 9. STRUCTURAL RESULT ═══════════════════════════ */

const bad = structural.filter((s) => !s.ok);
console.log('\n==== structural: ' + (structural.length - bad.length) + ' valid, ' + bad.length + ' invalid ====');
if (bad.length) {
    console.log('invalid: ' + bad.map((b) => b.label).join('; '));
    process.exitCode = 1;
} else {
    // measurement valid: remove the snapshot
    try { fs.rmSync(SNAP, { recursive: true, force: true }); } catch { /* best effort */ }
}
