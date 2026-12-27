/**
 * scroll-motion-gesture-mutation.mjs
 *
 * 变异自检：把 src/ 与 tests/ 复制到 os.tmpdir() 的隔离目录，在副本上逐条
 * 撤销 scroll-motion-redundancy.mjs 里属于「滚动手势」的守卫（M1/M2/M4/M5/M6），
 * 断言对应 CLAIM 从 NOT-CONFIRMED 变回 CONFIRMED。真实源码全程只读。
 *
 * C6 分两段：cache-scroll-redundancy.mjs 的 C6 直接执行 layout.js 的
 * _update_overlay_size（签名记忆：基线 0 次失效，去掉记忆后 10 次）；另外
 * motion.js 侧的 overlay 守卫也单独执行 _dr_apply_scale 验证（10 帧不变几何
 * 只失效 1 次，去掉守卫后 10 次）。
 *
 * 用法：node tests/scroll-motion-gesture-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const MUT_REPO = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-scroll-motion-mut-'));

function copy_dir(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
        const s = path.join(src, entry.name);
        const d = path.join(dst, entry.name);
        if (entry.isDirectory()) copy_dir(s, d);
        else if (entry.isFile()) fs.copyFileSync(s, d);
    }
}

function run_probe_script(script) {
    const r = spawnSync(process.execPath, [script], {
        cwd: MUT_REPO,
        encoding: 'utf8',
        timeout: 120000,
    });
    const out = (r.stdout || '') + (r.stderr || '');
    const claims = new Map();
    for (const raw of out.split('\n')) {
        const line = raw.trim();
        const m = /^CLAIM (\S+) .*\| (CONFIRMED|NOT-CONFIRMED)(?: \(not executed\))?$/.exec(line);
        if (m) claims.set(m[1], m[2] === 'CONFIRMED' ? 'CONFIRMED' : 'NOT-CONFIRMED');
    }
    return { status: r.status, out, claims };
}

const run_probe = () => run_probe_script('tests/scroll-motion-redundancy.mjs');

function replace_once(text, from, to) {
    const hits = text.split(from).length - 1;
    if (hits !== 1) throw new Error('变异锚点出现 ' + hits + ' 次（必须恰好 1 次）:\n' + from);
    const mutated = text.replace(from, to);
    if (mutated === text) throw new Error('空操作变异:\n' + from);
    return mutated;
}

/* ── 隔离副本 ── */
copy_dir(path.join(ROOT, 'src'), path.join(MUT_REPO, 'src'));
copy_dir(path.join(ROOT, 'tests'), path.join(MUT_REPO, 'tests'));

const MUTATED_FILES = [
    'src/modules/pdf/reader/motion.js',
    'src/modules/pdf/reader/layout.js',
    'src/modules/canvas/tile-renderer.js',
];
const pristine = new Map(MUTATED_FILES.map((f) => [f, fs.readFileSync(path.join(MUT_REPO, f), 'utf8')]));
const restore_all = () => {
    for (const [f, text] of pristine) fs.writeFileSync(path.join(MUT_REPO, f), text);
};
restore_all();

let pass = 0, fail = 0;
const check = (label, cond, detail = '') => {
    if (cond) { pass++; console.log('PASS  ' + label + (detail ? '   ' + detail : '')); }
    else { fail++; console.log('FAIL  ' + label + (detail ? '   ' + detail : '')); }
};

/* ── 基线：未变异时这些 CLAIM 必须是 NOT-CONFIRMED（否则变异断言恒真） ── */
const PROBE_CASES = [
    {
        id: 'M1', name: '33ms 限频退化为每帧全量扫描',
        file: 'src/modules/pdf/reader/motion.js',
        from: 'if (vt - (this._dr_drag_vis_t || 0) >= 33) {',
        to: 'if (vt - (this._dr_drag_vis_t || 0) >= 0) {',
    },
    {
        id: 'M2', name: '_dr_enable_smooth_transform 重新 clear 在途定时器',
        file: 'src/modules/pdf/reader/motion.js',
        from:
            '        this._smooth_transform_deadline = performance.now() + 150;\n' +
            '        if (this._zoom_wrapper) {\n' +
            "            this._zoom_wrapper.classList.add('smooth-transform');",
        to:
            '        if (this._smooth_transform_timeout_id !== null) {\n' +
            '            clearTimeout(this._smooth_transform_timeout_id);\n' +
            '            this._smooth_transform_timeout_id = null;\n' +
            '        }\n' +
            '        this._smooth_transform_deadline = performance.now() + 150;\n' +
            '        if (this._zoom_wrapper) {\n' +
            "            this._zoom_wrapper.classList.add('smooth-transform');",
    },
    {
        id: 'M4', name: 'settle 定时器每次调用都重新武装',
        file: 'src/modules/canvas/tile-renderer.js',
        from: '            if (this._dprSettleTimerId === null) {',
        to: '            if (true) {',
    },
    {
        id: 'M5', name: 'transitionDuration 无条件写入',
        file: 'src/modules/pdf/reader/motion.js',
        from:
            '        if (this._zoom_wrapper && this._zoom_wrapper.style.transitionDuration) {\n' +
            "            this._zoom_wrapper.style.transitionDuration = '';\n" +
            '        }',
        to:
            "        if (this._zoom_wrapper) this._zoom_wrapper.style.transitionDuration = '';",
    },
    {
        id: 'M6', name: '惯性首帧时间戳置 0',
        file: 'src/modules/pdf/reader/motion.js',
        from: '        this._dr_momentum_vis_t = this._dr_drag_vis_t || 0;',
        to: '        this._dr_momentum_vis_t = 0;',
    },
    {
        id: 'M12', name: '按需闸门不再被咨询（惯性槽位恒扫描）',
        file: 'src/modules/pdf/reader/motion.js',
        from: '        if (this._dr_scan_redundant()) {',
        to: '        if (false) {',
    },
];

console.log('=== 基线（未变异）：我的 CLAIM 必须全部 NOT-CONFIRMED ===');
const baseline = run_probe();
for (const c of PROBE_CASES) {
    const verdict = baseline.claims.get(c.id);
    check('基线 ' + c.id + ' NOT-CONFIRMED', verdict === 'NOT-CONFIRMED', 'got=' + verdict);
}

console.log('\n=== 逐条变异：对应 CLAIM 必须变回 CONFIRMED ===');
for (const c of PROBE_CASES) {
    restore_all();
    const file = path.join(MUT_REPO, c.file);
    fs.writeFileSync(file, replace_once(fs.readFileSync(file, 'utf8'), c.from, c.to));
    const r = run_probe();
    const verdict = r.claims.get(c.id);
    check(c.id + ' ' + c.name + ' → 探针变红', verdict === 'CONFIRMED',
        'got=' + verdict);
    if (verdict !== 'CONFIRMED') {
        console.log('      ---- probe output ----\n' + r.out.split('\n').slice(0, 40).join('\n'));
    }
}

/* ══════════════════════════ C6（motion-side guard） ══════════════════════════ */

function extract_method(src, name) {
    const re = new RegExp('(?:^|\\n)    ' + name + '\\s*\\(([^)]*)\\)\\s*\\{');
    const m = re.exec(src);
    if (!m) throw new Error('method not found: ' + name);
    const brace_start = m.index + m[0].length - 1;
    let depth = 0;
    for (let i = brace_start; i < src.length; i++) {
        if (src[i] === '{') depth++;
        else if (src[i] === '}') {
            depth--;
            if (depth === 0) {
                return { params: m[1], body: src.slice(brace_start + 1, i) };
            }
        }
    }
    throw new Error('unbalanced braces for ' + name);
}

/** 执行真实 _dr_apply_scale 10 帧（几何完全不变），返回 _update_overlay_size 调用次数。 */
function c6_overlay_invalidations() {
    const src = fs.readFileSync(path.join(MUT_REPO, 'src/modules/pdf/reader/motion.js'), 'utf8')
        .replace(/\r\n/g, '\n');
    const { params, body } = extract_method(src, '_dr_apply_scale');
    const perf = { now: () => 1000 };
    const apply = new Function('performance',
        'return function(' + params + ') {\n' + body + '\n};')(perf);

    let calls = 0;
    const self = {
        dr_scale: 1, dr_cached_inv_scale: 1, batch_draw: null,
        _pages_with_tiles: new Set(), page_manager: { pages_list: [] },
        _dr_is_zooming: false, _dr_tile_dpr_scale: 1, active_page_index: 0,
        dr_canvas_x: 0, dr_canvas_y: 0,
        _dr_resize_in_progress: () => false,
        _dr_motion_active: () => true,
        _dr_update_move_bound() {}, _dr_update_canvas_position() {},
        _dr_sync_transform() {},
        _dr_motion_scan() {},
        _update_overlay_size() { calls++; },
        _check_page_visibility() {},
        _check_texture_pressure() {},
        // P0-3：_dr_apply_scale 经此刷瓦片 DPR（原内联块外提）。本场景瓦片集为空，
        // 真实方法也是 no-op；C6 只数 overlay 失效次数，桩即可。
        _dr_refresh_tile_dpr() {},
    };
    for (let i = 0; i < 10; i++) apply.call(self);
    return calls;
}

{
    restore_all();
    const base = c6_overlay_invalidations();
    check('C6-motion 基线：10 帧不变几何只失效 1 次', base === 1, 'got=' + base);

    const file = path.join(MUT_REPO, 'src/modules/pdf/reader/motion.js');
    fs.writeFileSync(file, replace_once(fs.readFileSync(file, 'utf8'),
        '        if (this.active_page_index >= 0 &&\n            (impulse ||',
        '        if (this.active_page_index >= 0 &&\n            (true ||'));
    const mutated = c6_overlay_invalidations();
    check('C6-motion 去掉守卫后每帧都失效（10 次）', mutated === 10, 'got=' + mutated);
}

/* ── C6 的共享探针部分：cache-scroll-redundancy.mjs 直接执行 layout.js 的
 *    _update_overlay_size。基线必须是 0 次失效，去掉记忆后回到 10 次。 ── */
console.log('\n=== C6（layout.js 签名记忆）：共享探针 cache-scroll-redundancy.mjs ===');
{
    restore_all();
    const base = run_probe_script('tests/cache-scroll-redundancy.mjs');
    check('C6 基线：10 帧不变几何 0 次失效（NOT-CONFIRMED）',
        base.claims.get('C6') === 'NOT-CONFIRMED', 'got=' + base.claims.get('C6'));

    const file = path.join(MUT_REPO, 'src/modules/pdf/reader/layout.js');
    fs.writeFileSync(file, replace_once(fs.readFileSync(file, 'utf8'),
        '        if (this._overlay_sig_page === this.active_page_index &&',
        '        if (false &&'));
    const mutated = run_probe_script('tests/cache-scroll-redundancy.mjs');
    check('C6 去掉 layout 记忆后每帧失效（CONFIRMED）',
        mutated.claims.get('C6') === 'CONFIRMED', 'got=' + mutated.claims.get('C6'));
}

restore_all();
fs.rmSync(MUT_REPO, { recursive: true, force: true });

console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
if (fail) process.exitCode = 1;
