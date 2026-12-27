/**
 * diag-analyze.mjs — 取证快照 × 系统事件日志的时间线对齐 + 自动判型。
 *
 * 配套：src/modules/pdf/reader/diag.js（快照组装）、lib.rs diag_write_snapshot
 * （落盘+crashdumps 注入）、probes/reports/gpu-forensics-matrix.md（判别矩阵 D1–D8）。
 *
 * 用法：
 *   node probes/scripts/diag-analyze.mjs                     # 默认最近 30 天
 *   node probes/scripts/diag-analyze.mjs --days 3            # 只看最近 3 天
 *   node probes/scripts/diag-analyze.mjs --json              # 机器可读输出
 *   node probes/scripts/diag-analyze.mjs --diag-dir <path>   # 自定义快照目录
 *
 * 只读：不改任何文件。事件日志经 PowerShell Get-WinEvent 拉取（Provider=Display，
 * 覆盖 4101 TDR 与 4107 模式重枚举）；PowerShell 不可用时降级为「仅快照」分析。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// ── 参数 ────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
    const i = argv.indexOf('--' + name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const AS_JSON = argv.includes('--json');
const DAYS = Math.max(1, Number(arg('days', 30)) || 30);
const DIAG_DIR = arg('diag-dir',
    path.join(process.env.APPDATA || '', 'SECTL.viewpdf', 'diag'));

// ── 1. 读快照 ───────────────────────────────────────────────────────────
function load_snapshots(dir) {
    if (!fs.existsSync(dir)) return { error: `快照目录不存在: ${dir}（尚未发生过触发点事件？）`, items: [] };
    const items = [];
    for (const name of fs.readdirSync(dir)) {
        if (!/^snapshot-\d+-.*\.json$/.test(name)) continue;
        const ms = Number(name.slice('snapshot-'.length, name.indexOf('-', 'snapshot-'.length)));
        let data = null;
        try { data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch (_) { continue; }
        items.push({ file: name, ms: Number.isFinite(ms) ? ms : (data?.at || 0), data });
    }
    items.sort((a, b) => a.ms - b.ms);
    return { items };
}

// ── 2. 拉系统显示事件（Display provider：4101 TDR / 4107 模式重枚举） ────
function load_display_events(days) {
    // 语句必须用分号连接（空格连接会让 PowerShell 把相邻 token 拼成非法表达式）；
    // ForEach 的脚本块是单个元素，块内的分号属于 hashtable 字面量。
    const ps = [
        '$ErrorActionPreference="SilentlyContinue"',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
        `$events = Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Display'; StartTime=(Get-Date).AddDays(-${days})}`,
        '$events | ForEach-Object { [PSCustomObject]@{ ms=[math]::Round(([DateTimeOffset]$_.TimeCreated.ToUniversalTime()).ToUnixTimeMilliseconds()); id=$_.Id; level=$_.LevelDisplayName } } | ConvertTo-Json -Compress',
    ].join('; ');
    for (const exe of ['pwsh', 'powershell']) {
        const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', ps],
            { encoding: 'utf8', timeout: 120000, maxBuffer: 32 * 1024 * 1024 });
        if (r.status !== 0 || !r.stdout || !r.stdout.trim()) continue;
        try {
            const parsed = JSON.parse(r.stdout.trim());
            const arr = Array.isArray(parsed) ? parsed : [parsed];
            return { items: arr.map((e) => ({ ms: Number(e.ms), id: Number(e.id), level: e.level })).filter((e) => Number.isFinite(e.ms)), degraded: false };
        } catch (_) { continue; }
    }
    return { items: [], degraded: true };
}

// ── 3. 判型（矩阵 D1–D7；D8 是「只有拓扑噪声」的阴性结论） ──────────────
const fmt = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

function analyze(snaps, sysEvents) {
    const findings = [];
    const incident_reasons = new Set(['gpu-lost', 'canvas-context-lost', 'sweep-soft-takeover', 'gpu-restored']);
    const AL = 10000; // ±10s 对齐窗口

    const add = (rule, snap, detail) => findings.push({
        rule, at: fmt(snap.ms), ms: snap.ms, reason: snap.data?.reason, file: snap.file, detail,
    });

    for (const s of snaps.items) {
        const d = s.data || {};
        // D1 崩溃转储
        const dumps = Array.isArray(d.crashdumps) ? d.crashdumps : [];
        if (dumps.length) {
            add('D1', s, `Crashpad 有 ${dumps.length} 份转储（进程级崩溃铁证）: ` +
                dumps.slice(0, 3).map((x) => x.name).join(', '));
        }
        // D4 软件渲染
        const gpu_info = String(d.gpu?.info || '') + ' ' + String(d.gpu?.name_hint || '');
        if (/swiftshader|warp|llvmpipe|software/i.test(gpu_info)) {
            add('D4', s, `渲染后端为软件光栅: ${gpu_info.trim().slice(0, 90)}`);
        }
        // D5 内存高压
        const mem = d.memory;
        const mem_ratio = mem && mem.limit > 0 ? mem.used / mem.limit : 0;
        const pressure = d.budgets?.pressure_level || 0;
        const streak = d.breaker?.fail_streak || 0;
        if ((mem_ratio > 0.9 || pressure >= 1) && streak >= 4) {
            add('D5', s, `内存高压+渲染连败: heap=${(mem_ratio * 100).toFixed(0)}% pressure=${pressure} streak=${streak}`);
        }
        // D6 临时账本高压（回收在工作）
        const host = d.host;
        if (host && host.temp_max > 0 && host.temp_size >= host.temp_max - 2) {
            add('D6', s, `临时画布账本接近上限: ${host.temp_size}/${host.temp_max}（累计回收 ${host.temp_reclaims}）`);
        }
        // D2 显示拓扑对齐（仅对事故类快照有意义）
        if (incident_reasons.has(String(d.reason || ''))) {
            const near = sysEvents.items.filter((e) => Math.abs(e.ms - s.ms) <= AL);
            if (near.length) {
                add('D2', s, `±10s 内系统显示事件 ${near.length} 条: ` +
                    near.slice(0, 4).map((e) => `${e.id}@${fmt(e.ms)}`).join(', '));
            }
        }
    }

    // D3 合成表面丢失：gpu-lost 成对且无 D1/D2 命中
    const lost = snaps.items.filter((s) => s.data?.reason === 'gpu-lost');
    const restored = snaps.items.filter((s) => s.data?.reason === 'gpu-restored');
    const d12 = new Set(findings.filter((f) => f.rule === 'D1' || f.rule === 'D2').map((f) => f.file));
    for (const l of lost) {
        const r = restored.find((x) => x.ms >= l.ms);
        const dur = r ? r.ms - l.ms : null;
        if (!d12.has(l.file)) {
            add('D3', l, `GPU 掉线（无崩溃转储、无显示拓扑事件${dur != null ? `；${dur}ms 后恢复` : '；未见恢复'}）→ 合成表面丢失/驱动重置`);
        }
    }

    // D7 熔断退避序列
    const reloads = snaps.items.filter((s) => ['doc-reload-attempt', 'reload-blocked', 'reload-unavailable'].includes(String(s.data?.reason || '')));
    if (reloads.length) {
        const seq = reloads.map((s) => `${fmt(s.ms)} ${s.data.reason}` +
            (s.data.extra?.backoff_ms != null ? ` backoff=${s.data.extra.backoff_ms}ms` : '') +
            (s.data.extra?.streak != null ? ` streak=${s.data.extra.streak}` : '') +
            (s.data.extra?.wait_ms != null ? ` wait=${s.data.extra.wait_ms}ms` : ''));
        findings.push({ rule: 'D7', at: fmt(reloads[0].ms), ms: reloads[0].ms, reason: 'fuse-trace', file: '-', detail: seq.join('\n    ') });
    }

    // D8 阴性：只有拓扑噪声
    const only_topology = snaps.items.length > 0 && snaps.items.every((s) => String(s.data?.reason || '').startsWith('display-topology-'));
    if (only_topology) {
        findings.push({ rule: 'D8', at: fmt(snaps.items[0].ms), ms: snaps.items[0].ms, reason: '-', file: '-', detail: '仅有显示拓扑快照（失焦/resize 噪声），无 GPU/内存/熔断异常 → 无需处置' });
    }
    return findings;
}

// ── 4. 汇总统计 ─────────────────────────────────────────────────────────
function summarize(snaps) {
    const by_reason = {};
    let mem_peak = 0, temp_max_seen = 0, reclaims_total = 0;
    for (const s of snaps.items) {
        const d = s.data || {};
        by_reason[d.reason || '?'] = (by_reason[d.reason || '?'] || 0) + 1;
        const mr = d.memory?.limit > 0 ? d.memory.used / d.memory.limit : 0;
        if (mr > mem_peak) mem_peak = mr;
        if (d.host?.temp_size > temp_max_seen) temp_max_seen = d.host.temp_size;
        if (d.host?.temp_reclaims > reclaims_total) reclaims_total = d.host.temp_reclaims;
    }
    return { count: snaps.items.length, by_reason, mem_peak, temp_max_seen, reclaims_total };
}

// ── 主流程 ──────────────────────────────────────────────────────────────
const snaps = load_snapshots(DIAG_DIR);
if (snaps.error && !AS_JSON) console.error('⚠ ' + snaps.error);
const sys = load_display_events(DAYS);
if (sys.degraded && !AS_JSON) console.error('⚠ PowerShell/事件日志不可用，降级为仅快照分析');

const findings = analyze(snaps, sys);
const summary = summarize(snaps);

if (AS_JSON) {
    console.log(JSON.stringify({
        diag_dir: DIAG_DIR, days: DAYS, degraded_events: sys.degraded,
        summary, findings,
        system_events: sys.items.length,
        snapshots: snaps.items.map((s) => ({ file: s.file, at: fmt(s.ms), reason: s.data?.reason })),
    }, null, 2));
} else {
    console.log(`diag 目录: ${DIAG_DIR}`);
    console.log(`快照 ${summary.count} 份 | 系统显示事件(最近${DAYS}天) ${sys.items.length} 条${sys.degraded ? '（降级：不可用）' : ''}`);
    console.log('reason 分布:', JSON.stringify(summary.by_reason));
    console.log(`堆峰值 ${(summary.mem_peak * 100).toFixed(0)}% | temp 账本峰值 ${summary.temp_max_seen} 条 | 累计孤儿回收 ${summary.reclaims_total}`);
    console.log('\n── 判型结果（矩阵见 probes/reports/gpu-forensics-matrix.md）──');
    if (!findings.length) console.log('  （无命中：快照里没有任何事故形态证据）');
    for (const f of findings) {
        console.log(`  [${f.rule}] ${f.at} ${f.reason || ''}`);
        console.log(`      ${String(f.detail).split('\n').join('\n      ')}`);
    }
    console.log('\n── 时间线（快照 + 系统事件，最近 40 条）──');
    const merged = [
        ...snaps.items.map((s) => ({ ms: s.ms, kind: 'snap', text: `快照 ${s.data?.reason || '?'}${s.data?.extra?.topology_kind ? ' (' + s.data.extra.topology_kind + ')' : ''}` })),
        ...sys.items.map((e) => ({ ms: e.ms, kind: 'sys', text: `系统事件 ${e.id} (${e.level || ''})` })),
    ].sort((a, b) => a.ms - b.ms).slice(-40);
    for (const m of merged) console.log(`  ${fmt(m.ms)}  ${m.kind === 'sys' ? '⚙' : '📸'} ${m.text}`);
}