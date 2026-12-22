/**
 * 4k60-budget-mutation.mjs —— 证明 4k60-budget.mjs 的每条守卫都真的能失败
 *
 * 做法：把探针、_reader-source 与它读取的源码树复制到 os.tmpdir() 的隔离目录，
 * 每次只改写一个文件（仓库源码自始至终只读），在副本里跑探针，期望输出里出现
 * 指定的 FAIL 标签。锚点必须恰好出现一次：0 次（源码搬家）或多次（锚点不够
 * 特异）都当场失败，绝不把变异静默变成空操作。
 *
 * 用法：node tests/4k60-budget-mutation.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROBE = 'tests/4k60-budget.mjs';
const SOURCE_HELPER = 'tests/_reader-source.mjs';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), '4k60-mut-'));
function copy(rel) {
    const dst = path.join(TMP, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), dst);
}
// 整个 src/（探针从里面读常量、跑 ResolutionController、import 模块）+
// Rust 默认配置 + 探针自身与源码助手。
fs.cpSync(path.join(ROOT, 'src'), path.join(TMP, 'src'), { recursive: true });
copy('src-tauri/src/lib.rs');
copy(PROBE);
copy(SOURCE_HELPER);

/**
 * 每条变异 = 一处「真实回归」，expect 是它必须打红的检查 ID 前缀。
 * 这些不是文本守卫的自我满足：每条都对应一种会真实吃掉带宽/内存/CPU 的行为。
 */
const MUTATIONS = [
    {
        label: '提交节流常量被清零（全幅提交不再限频）',
        file: 'src/modules/pdf/document_reader.js',
        from: 'static get _DR_COMMIT_THROTTLE_MS() { return 48; }',
        to: 'static get _DR_COMMIT_THROTTLE_MS() { return 0; }',
        expect: 'K3',
    },
    {
        label: '提交路径绕过节流比较（常量还在但不执行）',
        file: 'src/modules/pdf/reader/render.js',
        from: 'if (!is_active_real && now_ms - (this._dr_last_full_commit_at || 0) < 48) {',
        to: 'if (false && now_ms - (this._dr_last_full_commit_at || 0) < 48) {',
        expect: 'B14s',
    },
    {
        label: '覆盖层清除退回整张画布（不是脏区）',
        file: 'src/modules/canvas/batch-draw.js',
        from: 'if (this.overlay) this.overlay.clear(this._dirtyBoundsCanvas);',
        to: 'if (this.overlay) this.overlay.clear();',
        expect: 'B9s',
    },
    {
        label: '覆盖层清空后不再空闲隐藏（全视口透明层每帧参与合成）',
        file: 'src/modules/canvas/overlay-manager.js',
        from: '        this._idleHidden = true;',
        to: '        this._idleHidden = false;',
        expect: 'B3s',
    },
    {
        label: '显示车道预算翻倍（两条车道不再等于全局上限）',
        file: 'src/modules/pdf/render-lanes.js',
        from: '        canvas_bytes: 896 * MB,',
        to: '        canvas_bytes: 1792 * MB,',
        expect: 'K7',
    },
    {
        label: 'L1 位图预算被砍到装不下一页 4K 页',
        file: 'src/modules/pdf/reader/constants.js',
        from: '        bitmap_cache_bytes: 96 * 1024 * 1024,',
        to: '        bitmap_cache_bytes: 8 * 1024 * 1024,',
        expect: 'W3c',
    },
    {
        label: '预取选中不做任何上限（整窗全部派发）',
        file: 'src/modules/pdf/reader/pages-render.js',
        from: '                    if (bytes > budget) {',
        to: '                    if (false) {',
        expect: 'W3',
    },
    {
        label: '预取不再给显示车道让路',
        file: 'src/modules/pdf/render-lanes.js',
        from: '        if (this._display_busy()) return false;',
        to: '        if (false) return false;',
        expect: 'W4',
    },
    {
        label: '文字选择层幂等判断被删（每帧重建上千 span）',
        file: 'src/modules/pdf/hybrid/pipeline.js',
        from: 'if (st?.container?.parentNode === el && st.css_w === css_w && st.rot === rot) {',
        to: 'if (false) {',
        expect: 'C5',
    },
    {
        label: '运动中可见集并集退回展开数组重建',
        file: 'src/modules/pdf/reader/pages-render.js',
        // 合并后是 if/else 两段式原地合并；变异回退成每帧展开数组重建。
        from: '            if (!prev_visible) {\n                this._dr_prev_visible = cur_visible;\n            } else {\n                for (const i of cur_visible) prev_visible.add(i);\n            }',
        to: '            this._dr_prev_visible = prev_visible ? new Set([...prev_visible, ...cur_visible]) : cur_visible;',
        expect: 'C4',
    },
    {
        label: '同尺寸提交也重写画布尺寸（每帧一次 backing store 重分配）',
        file: 'src/modules/pdf/reader/render.js',
        from: 'if (!_ph_stretch && (canvas.width !== src_w || canvas.height !== src_h)) {',
        to: 'if (!_ph_stretch) {',
        expect: 'B16',
    },
    {
        label: '效果开关默认开启（8GB 机器默认全效果）',
        file: 'src-tauri/src/lib.rs',
        from: '        "devL2BitmapCache": false,',
        to: '        "devL2BitmapCache": true,',
        expect: 'K2',
    },
    {
        label: '落笔中活动页仍直通提交节流',
        file: 'src/modules/pdf/reader/render.js',
        from: '            page_data.is_visible && page_index === this.active_page_index &&\n            !this.is_drawing;',
        to: '            page_data.is_visible && page_index === this.active_page_index;',
        expect: 'C8',
    },
    {
        label: 'flush 在落笔期间不再让出',
        file: 'src/modules/pdf/reader/render.js',
        from: '(this._dr_renders_paused() || this.is_drawing)) {',
        to: '(this._dr_renders_paused())) {',
        expect: 'C8b',
    },
];

let pass = 0, fail = 0;
const failed = [];
for (const m of MUTATIONS) {
    const file = path.join(TMP, m.file);
    const orig = fs.readFileSync(file, 'utf8');
    const hits = orig.split(m.from).length - 1;
    if (hits !== 1) {
        fail++;
        failed.push(`${m.label}（锚点出现 ${hits} 次，必须恰好 1 次）`);
        console.log(`FAIL  ${m.label}  (anchor hits=${hits})`);
        continue;
    }
    fs.writeFileSync(file, orig.replace(m.from, m.to));
    let out = '', code = 0;
    try {
        out = execFileSync(process.execPath, [PROBE], {
            cwd: TMP, encoding: 'utf8', timeout: 120000,
        });
    } catch (e) {
        code = e.status ?? 1;
        out = (e.stdout || '') + (e.stderr || '');
    } finally {
        fs.writeFileSync(file, orig);
    }
    const hit = out.split('\n').some((l) => l.includes('FAIL') && l.includes(m.expect));
    if (code !== 0 && hit) {
        pass++;
        console.log(`PASS  ${m.label}  → ${m.expect} 变红`);
    } else {
        fail++;
        failed.push(m.label);
        console.log(`FAIL  ${m.label}  (exit=${code}, 期望 ${m.expect} 变红但没有)`);
    }
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n==================== 汇总 ====================');
console.log(`  PASS ${pass}   FAIL ${fail}`);
if (failed.length) console.log('  失败: ' + failed.join('; '));
if (fail) process.exitCode = 1;
