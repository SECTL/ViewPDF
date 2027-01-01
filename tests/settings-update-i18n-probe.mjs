/**
 * settings-update-i18n-probe.mjs —— 设置 / 配置回放 / 更新检查 / i18n 的深度探针
 *
 * 全部是执行型守卫：真实模块配 mock 真跑（更新解析、checkForUpdate、自动更新控制器、
 * 主页入口、构建身份、i18n in node:vm、设置清洗/写盘/通道回显），只有「Rust 默认值
 * 是否登记」这类跨语言契约读 lib.rs 源码（本任务不改 Rust）。
 *
 * 约定：
 *   · 每个 await 都经 settle() 与超时竞速 —— 永挂的 promise 必须打成 TIMEOUT FAIL，
 *     而不是让 node 在空事件循环上静默退出 0；
 *   · VP_APP_SRC / VP_RUST_LIB 指向临时源码副本，变异测试据此打补丁，绝不改仓库源码。
 *
 * 用法：node tests/settings-update-i18n-probe.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const APP = process.env.VP_APP_SRC || path.join(ROOT, 'src');
const RUST_LIB = process.env.VP_RUST_LIB || path.join(ROOT, 'src-tauri', 'src', 'lib.rs');

// update / build-identity 在 import 期就会碰 window，必须先就位。
globalThis.window = globalThis.window || {};

let pass = 0, fail = 0;
const failures = [];
const str = (v) => (typeof v === 'string' ? v : (() => { try { return JSON.stringify(v); } catch { return String(v); } })());
function ok(label, cond, extra = '') {
    if (cond) { pass++; console.log('PASS  ' + label); }
    else { fail++; failures.push(label); console.log('FAIL  ' + label + (extra ? '  ' + extra : '')); }
}
function eq(label, got, want, extra = '') {
    ok(label + '   got=' + str(got) + ' want=' + str(want), Object.is(got, want) || (got === want), extra);
}

// ── 异步：所有 await 都带超时；永挂 = TIMEOUT FAIL ─────────────────
const TIMEOUT_MS = 2000;
async function settle(promise) {
    let timer;
    const guard = new Promise((resolve) => { timer = setTimeout(() => resolve({ status: 'timeout' }), TIMEOUT_MS); });
    try {
        return await Promise.race([
            Promise.resolve(promise).then(v => ({ status: 'ok', v }), e => ({ status: 'error', e })),
            guard,
        ]);
    } finally {
        clearTimeout(timer);
    }
}
async function settle_ok(label, promise) {
    const r = await settle(promise);
    if (r.status === 'ok') { pass++; console.log('PASS  ' + label); return r.v; }
    ok(label + (r.status === 'timeout' ? '（TIMEOUT：promise 永不结算）' : '（抛错：' + String(r.e) + '）'), false);
    return undefined;
}
async function settle_error(label, promise) {
    const r = await settle(promise);
    if (r.status === 'error') { pass++; console.log('PASS  ' + label); return r.e; }
    ok(label + (r.status === 'timeout' ? '（TIMEOUT：promise 永不结算）' : '（应抛错却成功：' + str(r.v) + '）'), false);
    return undefined;
}
const flush = () => new Promise(r => setTimeout(r, 0));
async function flush_many(n = 8) { for (let i = 0; i < n; i++) await flush(); }

// ── 源码工具：一律按 LF 归一，抽函数时跳过注释与字符串 ────────────
function read_app(rel) {
    return fs.readFileSync(path.join(APP, rel), 'utf8').replace(/\r\n/g, '\n');
}
function strip_comments(src) {
    return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}
/** 按大括号配对抽出一个 function 的完整源码（跳过注释 / 字符串里的括号）。 */
function extract_fn(src, name) {
    const re = new RegExp('(?:^|\\n)[ \\t]*(?:async\\s+)?function\\s+' + name + '\\s*\\(');
    const m = re.exec(src);
    if (!m) throw new Error('找不到函数 ' + name);
    const start = m.index + (m[0].startsWith('\n') ? 1 : 0);
    let depth = 0, started = false, i = start;
    while (i < src.length) {
        const c = src[i];
        if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
        if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
        if (c === "'" || c === '"' || c === '`') {
            const q = c;
            i++;
            while (i < src.length && src[i] !== q) { if (src[i] === '\\') i++; i++; }
            i++;
            continue;
        }
        if (c === '{') { depth++; started = true; }
        else if (c === '}') { depth--; if (started && depth === 0) return src.slice(start, i + 1); }
        i++;
    }
    throw new Error('未闭合的函数 ' + name);
}
function mk_class_list() {
    const s = new Set();
    return {
        add: (c) => s.add(c),
        remove: (c) => s.delete(c),
        contains: (c) => s.has(c),
        toggle(c, on) {
            if (on === undefined) { if (s.has(c)) { s.delete(c); return false; } s.add(c); return true; }
            if (on) s.add(c); else s.delete(c);
            return on;
        },
    };
}

/* ══════════════════════════════════════════════════════════════════
 * A. 版本解析 / 比较（真实 update-resolve.js）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== A. 版本解析 / 比较 ===');
const U = await import(pathToFileURL(path.join(APP, 'modules/update/update-resolve.js')).href);

{
    // Number 只有 2^53 精度：这两个段会被舍入成同一个 double。
    eq('A1 超长数字段按真实数值比较（core）',
        U.compare_versions('1.0.9007199254740993', '1.0.9007199254740992'), 1);
    eq('A2 超长数字段按真实数值比较（预发布段）',
        U.compare_versions('1.0.0-1.9007199254740993', '1.0.0-1.9007199254740992'), 1);
    eq('A3 前导零不改变数值（超长段）',
        U.compare_versions('1.0.00000000000000000009', '1.0.9'), 0);
    eq('A4 Bata10 仍按 ASCII 串低于 Bata2（AGENTS.md 钉住的 caveat）',
        U.compare_versions('0.3.0-Bata10', '0.3.0-Bata2'), -1);
    eq('A5 v 前缀 / 空白 / 大小写归一后相等',
        U.compare_versions('  V0.7.5BETA1 ', '0.7.5-Bata1'), 0);
    eq('A6 build metadata 不参与优先级',
        U.compare_versions('0.3.0+build.1', '0.3.0+build.2'), 0);
    eq('A7 正式版高于同核心预发布版',
        U.compare_versions('0.3.0-Bata2', '0.3.0'), -1);
    eq('A8 预发布段多者更大（rc.1 > rc）',
        U.compare_versions('0.3.0-rc.1', '0.3.0-rc'), 1);
    eq('A9 数字标识符低于字母标识符',
        U.compare_versions('0.3.0-1', '0.3.0-alpha'), -1);
    eq('A10 畸形 latest 不产生更新提示', U.is_newer('0.3.0', 'garbage'), false);
    eq('A11 畸形 current 不产生更新提示', U.is_newer('garbage', '0.4.0'), false);
    eq('A12 空串 tag 不产生更新提示', U.is_newer('0.3.0', ''), false);

    eq('A13 2xx 且 latest 有 tag → ok',
        U.probe_channel(200, { success: true, latest: { tag: 'v0.5.0' } }), U.CHANNEL_PROBE_OK);
    eq('A14 2xx 但 latest 没有 tag → error（不能显示成「已是最新」）',
        U.probe_channel(200, { success: true, latest: {} }), U.CHANNEL_PROBE_ERROR);
    eq('A15 2xx 但 latest 为 null → error',
        U.probe_channel(200, { success: true, latest: null }), U.CHANNEL_PROBE_ERROR);
    eq('A16 2xx 且只有顶层 tag → ok（resolve_update 会用它）',
        U.probe_channel(200, { success: true, tag: 'v0.5.0' }), U.CHANNEL_PROBE_OK);
    eq('A17 404 + channel 字段 → 空通道（正常业务结果）',
        U.probe_channel(404, { error: 'not_found', channel: 'prerelease' }), U.CHANNEL_PROBE_EMPTY);
    eq('A18 404 无 channel 字段 → 查询失败',
        U.probe_channel(404, { error: 'not_found', error_description: 'repository is not configured' }), U.CHANNEL_PROBE_ERROR);
    eq('A19 404 channel 非字符串 → 查询失败',
        U.probe_channel(404, { error: 'not_found', channel: null }), U.CHANNEL_PROBE_ERROR);
    eq('A20 500 即使带 channel 字段 → 查询失败',
        U.probe_channel(500, { error: 'not_found', channel: 'stable' }), U.CHANNEL_PROBE_ERROR);
}

/* ══════════════════════════════════════════════════════════════════
 * B. resolve_update / select_package（真实纯函数）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== B. resolve_update / select_package ===');
const BUILD_045 = { version: '0.4.5', tag: 'v0.4.5', semver: '0.4.5', prerelease: false };
const BUILD_050 = { version: '0.5.0', tag: 'v0.5.0', semver: '0.5.0', prerelease: false };
const BUILD_060_B1 = { version: '0.6.0', tag: 'v0.6.0-Bata1', semver: '0.6.0-Bata1', prerelease: true };
const LATEST_050 = { latest: { tag: 'v0.5.0', prerelease: false }, tag: 'v0.5.0' };
const LATEST_PRE_060 = {
    latest: { tag: 'v0.5.0' }, latest_prerelease: { tag: 'v0.6.0-Bata1', prerelease: true }, tag: 'v0.5.0',
};
const PKG_MSI = { $id: 'msi', version_tag: 'v0.5.0', file_name: 'viewpdf.msi', os: 'Windows', arch: 'x64', enabled: true, primary_file: true };
const PKG_EXE = { $id: 'exe', version_tag: 'v0.5.0', file_name: 'viewpdf.exe', os: 'Windows', arch: 'x64', enabled: true, primary_file: true };
const PKG_OFF = { $id: 'off', version_tag: 'v0.5.0', file_name: 'viewpdf-off.exe', os: 'Windows', arch: 'x64', enabled: false, primary_file: true };
const PKG_GENERIC = { $id: 'generic', version_tag: 'v0.5.0', file_name: 'viewpdf-portable.exe', os: '通用', arch: 'x64', enabled: true, primary_file: true };
const DIST_MIX = {
    versions: [
        { project_slug: 'ViewPDF', tag: 'v0.5.0', changelog: '新版说明', github_release_url: 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0' },
        { project_slug: 'ViewPDF', tag: 'v0.4.5', changelog: '当前版说明' },
    ],
    packages: [PKG_GENERIC, PKG_MSI, PKG_EXE, PKG_OFF],
};

{
    const r = U.resolve_update(LATEST_050, DIST_MIX, BUILD_045, { platform: 'windows', arch: 'x64' });
    eq('B1 有新版本时 has_update', r.has_update, true);
    eq('B2 Windows 优先 .exe 而不是 .msi', r.package?.file_name, 'viewpdf.exe');
    eq('B3 $id 归一成 package_id', r.package?.package_id, 'exe');
    eq('B4 有新版本时用新版说明', r.release_notes, '新版说明');
    eq('B5 有新版本时带出 GitHub Release 地址', r.release_url, 'https://github.com/SECTL/ViewPDF/releases/tag/v0.5.0');

    const up = U.resolve_update(LATEST_050, DIST_MIX, BUILD_050, { platform: 'windows', arch: 'x64' });
    eq('B6 已是最新时 has_update=false', up.has_update, false);
    eq('B7 已是最新时用当前版本说明（不拿最新版冒充）', up.release_notes, '新版说明');

    const upOld = U.resolve_update(LATEST_050, {
        versions: [...DIST_MIX.versions, { project_slug: 'ViewPDF', tag: 'v0.6.0', changelog: '更新版说明' }],
        packages: DIST_MIX.packages,
    }, { version: '0.6.0', tag: 'v0.6.0', semver: '0.6.0' }, { platform: 'windows' });
    eq('B8 当前版本高于通道最新时取当前版本说明（不是最新版说明）', upOld.release_notes, '更新版说明');

    const unknown = U.resolve_update(LATEST_050, DIST_MIX, { version: '0.9.0', tag: 'v0.9.0', semver: '0.9.0' }, { platform: 'windows' });
    eq('B9 当前版本没有记录时说明留空（不冒充）', unknown.release_notes, '');

    const pre = U.resolve_update(LATEST_PRE_060, DIST_MIX, BUILD_045, { platform: 'windows', channel: 'prerelease' });
    eq('B10 预发布通道取 latest_prerelease', pre.latest_tag, 'v0.6.0-Bata1');

    const beta = U.resolve_update(LATEST_050, DIST_MIX, BUILD_060_B1, { platform: 'windows', channel: 'stable' });
    eq('B11 beta 构建在 stable 通道不被要求降级', beta.has_update, false);

    const missing = U.resolve_update(LATEST_050, { versions: DIST_MIX.versions, packages: [] }, BUILD_045, { platform: 'windows' });
    eq('B12 有新版但无匹配包时 package_missing', missing.package_missing, true);
    eq('B13 有新版但无匹配包时 package 为 null', missing.package, null);

    eq('B14 只有 disabled 包时不选任何包', U.select_package([PKG_OFF], 'v0.5.0', 'windows', 'x64'), null);
    eq('B15 空输入不抛错', (() => { try { return U.resolve_update(null, null, null, undefined).has_update; } catch { return 'threw'; } })(), false);
}

/* ══════════════════════════════════════════════════════════════════
 * C. checkForUpdate 真跑（opts.invoke 注入，真实的 update.js）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== C. checkForUpdate 真跑 ===');
const UPDATE = await import(pathToFileURL(path.join(APP, 'modules/update/update.js')).href);
const BUILD_STABLE = { version: '0.3.0', tag: 'v0.3.0', semver: '0.3.0', prerelease: false };

/**
 * 最小 IPC mock：http(url) 决定每个 update_http_get 的响应；返回 {status, body}。
 * 记录每次调用，供「合并在途请求」「失败后重试」断言。
 */
function mk_update_invoke({ http, platform = 'windows', build = BUILD_STABLE } = {}) {
    const calls = [];
    const invoke = async (cmd, args) => {
        calls.push([cmd, args]);
        if (cmd === 'app_fetch_platform') return platform;
        if (cmd === 'app_fetch_build_info') return build;
        if (cmd === 'update_http_get') {
            const url = String(args?.url || '');
            const r = await http(url);
            return JSON.stringify({ status: r.status, body: typeof r.body === 'string' ? r.body : JSON.stringify(r.body) });
        }
        throw new Error('unexpected command ' + cmd);
    };
    return { invoke, calls, httpCalls: () => calls.filter(([c]) => c === 'update_http_get').map(([, a]) => String(a?.url || '')) };
}
const dist_ok = { status: 200, body: { projects: [{ slug: 'ViewPDF' }], versions: [], packages: [] } };

{
    // 2xx 但 latest 没有 tag：旧代码会一路走到 resolve_update → has_update=false → 「已是最新」
    const env = mk_update_invoke({
        http: async (url) => url.includes('latest-tag')
            ? { status: 200, body: { success: true, latest: {} } }
            : dist_ok,
    });
    await settle_error('C1 2xx 但 latest 无 tag：checkForUpdate 必须抛错而不是报「已是最新」',
        UPDATE.checkForUpdate({ invoke: env.invoke }));
}

{
    const env = mk_update_invoke({
        http: async (url) => url.includes('latest-tag')
            ? { status: 404, body: { error: 'not_found', channel: 'prerelease', project: { slug: 'ViewPDF' } } }
            : dist_ok,
    });
    const r = await settle_ok('C2 空通道 404：正常结算', UPDATE.checkForUpdate({ invoke: env.invoke, channel: 'prerelease' }));
    eq('C3 空通道标记 channel_empty', r?.channel_empty, true);
    eq('C4 空通道不算有更新', r?.has_update, false);
}

{
    const env = mk_update_invoke({
        http: async (url) => url.includes('latest-tag')
            ? { status: 404, body: { error: 'not_found', error_description: 'repository is not configured' } }
            : dist_ok,
    });
    await settle_error('C5 查询失败 404：checkForUpdate 抛错', UPDATE.checkForUpdate({ invoke: env.invoke }));
}

{
    const env = mk_update_invoke({ http: async () => { throw new Error('network down'); } });
    await settle_error('C6 网络失败：checkForUpdate 抛错', UPDATE.checkForUpdate({ invoke: env.invoke }));
}

{
    // 两个并发检查：同一 URL 的在途请求只能发一次。
    const releases = [];
    let tagCount = 0, distCount = 0;
    const env = mk_update_invoke({
        http: async (url) => {
            await new Promise(r => releases.push(r));
            return url.includes('latest-tag') ? { status: 200, body: LATEST_050 } : dist_ok;
        },
    });
    const rawInvoke = env.invoke;
    const counting = async (cmd, args) => {
        if (cmd === 'update_http_get') {
            if (String(args?.url || '').includes('latest-tag')) tagCount++;
            else distCount++;
        }
        return rawInvoke(cmd, args);
    };
    const p1 = UPDATE.checkForUpdate({ invoke: counting });
    const p2 = UPDATE.checkForUpdate({ invoke: counting });
    await flush();
    eq('C7 并发检查：latest-tag 只发一次', tagCount, 1);
    eq('C8 并发检查：distribution 只发一次', distCount, 1);
    releases.forEach(r => r());
    const [r1, r2] = await Promise.all([
        settle_ok('C9 并发检查 1 正常结算', p1),
        settle_ok('C10 并发检查 2 正常结算', p2),
    ]);
    eq('C11 两个并发检查拿到同一结论', r1?.latest_tag, r2?.latest_tag);
}

{
    // 失败后必须摘掉在途表项，否则一次网络错误会让更新检查永久卡在 rejected promise 上。
    let first = true;
    const env = mk_update_invoke({
        http: async (url) => {
            if (first) { first = false; throw new Error('first fails'); }
            return url.includes('latest-tag') ? { status: 200, body: LATEST_050 } : dist_ok;
        },
    });
    await settle_error('C12 第一次检查失败', UPDATE.checkForUpdate({ invoke: env.invoke }));
    const r = await settle_ok('C13 失败后第二次检查真的重试并成功', UPDATE.checkForUpdate({ invoke: env.invoke }));
    eq('C14 重试拿到结论', r?.has_update, true);
    eq('C15 latest-tag 被调用了两次（失败没有被永久缓存）',
        env.httpCalls().filter(u => u.includes('latest-tag')).length, 2);
}

{
    // 按 Client ID 过滤的请求返回 0 个项目 → 回退全量 + 本地按 slug 筛选。
    const OTHER = { $id: 'other', version_tag: 'v9.9.9', file_name: 'other.exe', os: 'Windows', arch: 'x64', enabled: true, primary_file: true };
    const env = mk_update_invoke({
        http: async (url) => {
            if (url.includes('latest-tag')) return { status: 200, body: LATEST_050 };
            if (url.includes('platformId=')) return { status: 200, body: { projects: [], versions: [], packages: [] } };
            return {
                status: 200,
                body: {
                    projects: [{ slug: 'ViewPDF' }, { slug: 'Wanderer' }],
                    versions: [
                        { project_slug: 'ViewPDF', tag: 'v0.5.0', changelog: 'ViewPDF 说明' },
                        { project_slug: 'Wanderer', tag: 'v0.5.0', changelog: '别人的说明' },
                    ],
                    packages: [
                        OTHER,
                        { ...PKG_EXE, project_slug: 'ViewPDF' },
                    ],
                },
            };
        },
    });
    const r = await settle_ok('C16 过滤查询为空时回退全量', UPDATE.checkForUpdate({ invoke: env.invoke }));
    eq('C17 回退后只认 ViewPDF 的包', r?.package?.file_name, 'viewpdf.exe');
    eq('C18 回退后只认 ViewPDF 的说明', r?.release_notes, 'ViewPDF 说明');
}

/* ══════════════════════════════════════════════════════════════════
 * D. 自动更新控制器（真实 auto-update.js，依赖注入）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== D. 自动更新控制器 ===');
const { create_auto_update_controller } = await import(pathToFileURL(path.join(APP, 'modules/update/auto-update.js')).href);

function mk_auto_deps(over = {}) {
    const timers = [];
    const log = { checks: 0, downloads: 0, updaterDownloads: 0, applied: [], ready: [] };
    const home = { apply_result: (r) => log.applied.push(r), set_ready: (v) => log.ready.push(v) };
    const deps = {
        check: async () => { log.checks++; return { has_update: false }; },
        route: () => true,
        updater_progress: async () => () => {},
        updater_download: async () => { log.updaterDownloads++; },
        download: async () => { log.downloads++; return 'C:/updates/x.exe'; },
        install: async () => {},
        updater_install: async () => {},
        home,
        set_timer: (fn, ms) => { const h = { fn, ms }; timers.push(h); return h; },
        clear_timer: (h) => { const i = timers.indexOf(h); if (i >= 0) timers.splice(i, 1); },
    };
    return { deps: Object.assign(deps, over), log, timers, home };
}

{
    // 检查在飞时用户关掉自动更新：旧代码仍会发布结论并启动静默下载。
    let release;
    const gate = new Promise(r => { release = r; });
    const env = mk_auto_deps();
    env.deps.check = async () => { env.log.checks++; await gate; return { has_update: true, channel: 'stable', current_is_prerelease: false, latest_version: '0.9.0' }; };
    const c = create_auto_update_controller(env.deps);
    c.start({ autoUpdateMode: 'download', updateChannel: 'stable' });
    await flush();
    c.on_settings_changed({ autoUpdateMode: 'off' });
    release();
    await flush_many();
    eq('D1 检查途中关闭自动更新：不启动静默下载', env.log.updaterDownloads, 0);
    eq('D2 检查途中关闭自动更新：不进入就绪态', c.get_state().phase, 'idle');
    eq('D3 检查途中关闭自动更新：不点亮「有更新」', c.get_state().hasUpdate, false);
}

{
    // 检查在飞时切通道：旧通道的结论既不能发布给入口，也不能触发下载。
    const resolvers = [];
    const env = mk_auto_deps();
    env.deps.check = (opts) => new Promise(r => resolvers.push({ channel: opts?.channel, r }));
    const c = create_auto_update_controller(env.deps);
    c.start({ autoUpdateMode: 'check', updateChannel: 'prerelease' });
    await flush();
    c.on_settings_changed({ autoUpdateMode: 'check', updateChannel: 'stable' });
    await flush();
    eq('D4 切通道时第二次检查被排队而不是并发', resolvers.length, 1);
    resolvers[0].r({ has_update: true, channel: 'prerelease', latest_version: '0.9.0-beta' });
    await flush_many();
    eq('D5 切通道后旧通道结论不推给主页入口', env.log.applied.some(r => r && r.has_update === true), false);
    eq('D6 切通道后控制器不把旧结论当成当前结论', c.get_state().hasUpdate, false);
    eq('D7 旧检查结束后按新通道重查', resolvers.length, 2);
    eq('D8 重查用的是新通道', resolvers[1].channel, 'stable');
    resolvers[1].r({ has_update: false, channel: 'stable' });
    await flush_many();
    eq('D9 新通道结论落地后状态正确', c.get_state().hasUpdate, false);
}

{
    const env = mk_auto_deps();
    env.deps.check = async () => { throw new Error('offline'); };
    const c = create_auto_update_controller(env.deps);
    c.start({ autoUpdateMode: 'check' });
    await flush_many();
    eq('D10 检查失败后不点亮入口', c.get_state().hasUpdate, false);
    eq('D11 检查失败后回到 idle', c.get_state().phase, 'idle');
    eq('D12 检查失败不保留旧结论', env.log.applied[env.log.applied.length - 1], null);
}

{
    const env = mk_auto_deps();
    const c = create_auto_update_controller(env.deps);
    c.start({ autoUpdateMode: 'check' });
    await flush();
    eq('D13 一个启动只排一个定时器', env.timers.length, 1);
    c.on_settings_changed({ telemetryEnabled: true });
    eq('D14 无关设置不重排定时器', env.timers.length, 1);
    eq('D15 无关设置不触发检查', env.log.checks, 1);
    c.on_settings_changed({ updateChannel: 'prerelease' });
    eq('D16 切通道重排定时器（仍只有一个）', env.timers.length, 1);
    c.stop();
    eq('D17 stop 清掉定时器', env.timers.length, 0);
}

{
    // 同版本复查保留已下载的包（否则每 6 小时重下一遍），版本变了才作废。
    let version = '0.9.0';
    const env = mk_auto_deps();
    env.deps.check = async () => ({ has_update: true, latest_version: version });
    const c = create_auto_update_controller(env.deps);
    c.start({ autoUpdateMode: 'download' });
    await flush_many();
    eq('D18 自动下载完成后进入 ready', c.get_state().phase, 'ready');
    const readyPath = c.get_state().filePath;
    await env.timers[0].fn();
    await flush_many();
    eq('D19 同版本复查保留已下载的包', c.get_state().filePath, readyPath);
    eq('D20 同版本复查不重复下载', env.log.updaterDownloads, 1);
    version = '0.9.1';
    await env.timers[0].fn();
    await flush_many();
    eq('D21 版本变化后重新下载', env.log.updaterDownloads, 2);
}

{
    // 高压：500 次设置变更（开关/通道来回切）。定时器任意时刻最多一个，
    // 结束后 stop 必须归零 —— 一个漏清的定时器就是一条永不停止的周期检查。
    const env = mk_auto_deps();
    const c = create_auto_update_controller(env.deps);
    c.start({ autoCheckUpdate: true, updateChannel: 'stable' });
    let max_timers = env.timers.length;
    for (let i = 0; i < 500; i++) {
        c.on_settings_changed({
            autoCheckUpdate: i % 3 !== 0,
            updateChannel: i % 2 ? 'prerelease' : 'stable',
        });
        max_timers = Math.max(max_timers, env.timers.length);
        if (i % 25 === 0) await flush_many(4);
    }
    await flush_many();
    eq('D22 高压 500 次设置变更：定时器任意时刻最多 1 个', max_timers <= 1, true);
    c.stop();
    eq('D23 高压之后 stop 归零', env.timers.length, 0);
}

/* ══════════════════════════════════════════════════════════════════
 * E. 主页更新入口（真实 home-update-entry.js）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== E. 主页更新入口 ===');
const HOME = await import(pathToFileURL(path.join(APP, 'modules/update/home-update-entry.js')).href);

function mk_home_btn() {
    const span = { textContent: '有可用更新' };
    return {
        style: { display: 'none' },
        title: '',
        ariaLabel: '',
        handlers: [],
        addEventListener(ev, fn) { this.handlers.push([ev, fn]); },
        click() { for (const [, fn] of this.handlers) fn(); },
        querySelector: (sel) => (sel === 'span' ? span : null),
        setAttribute(name, value) { if (name === 'aria-label') this.ariaLabel = value; },
    };
}
const mk_home_doc = (btn) => ({ getElementById: id => id === 'sideUpdate' ? btn : null });

{
    let release;
    const btn = mk_home_btn();
    const c = HOME.create_home_update_controller({
        document: mk_home_doc(btn),
        check: async () => { await new Promise(r => { release = r; }); return { has_update: true }; },
    });
    c.start({ autoUpdateMode: 'check' });
    await flush();
    c.on_settings_changed({ autoUpdateMode: 'off' });
    release();
    await flush_many();
    eq('E1 检查途中关闭后，在途结论不能重新点亮 hasUpdate', c.get_state().hasUpdate, false);
    eq('E2 检查途中关闭后按钮保持隐藏', btn.style.display, 'none');
}

{
    const btn = mk_home_btn();
    const c = HOME.create_home_update_controller({ document: mk_home_doc(btn), check: async () => ({ has_update: false }), translate: (k, fb) => fb });
    c.start({ autoUpdateMode: 'check' });
    eq('E3 空通道不点入口', c.apply_result({ has_update: false, channel_empty: true }), false);
    eq('E4 有更新才点入口', c.apply_result({ has_update: true }), true);
    eq('E5 有更新时按钮显示', btn.style.display, '');
    c.set_ready(true);
    eq('E6 就绪态文案', btn.querySelector('span').textContent, '更新已就绪，点击安装');
    c.apply_result({ has_update: false });
    eq('E7 无更新时按钮隐藏', btn.style.display, 'none');
    eq('E8 无更新时 ready 被清掉', btn.querySelector('span').textContent, '有可用更新');
}

{
    const btn = mk_home_btn();
    const c = HOME.create_home_update_controller({ document: mk_home_doc(btn), check: async () => { throw new Error('offline'); } });
    c.start({ autoUpdateMode: 'check' });
    await flush_many();
    eq('E9 检查失败静默（按钮保持隐藏）', btn.style.display, 'none');
}

{
    let threw = null;
    try {
        const c = HOME.create_home_update_controller({ document: { getElementById: () => null }, check: async () => ({ has_update: true }) });
        c.start({ autoUpdateMode: 'check' });
        c.apply_result({ has_update: true });
        c.set_ready(true);
        c.on_settings_changed({ autoUpdateMode: 'off' });
    } catch (e) { threw = e; }
    eq('E10 入口按钮缺失时不抛错', threw, null);
}

/* ══════════════════════════════════════════════════════════════════
 * F. 构建身份覆盖（真实 build-identity.js）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== F. 构建身份覆盖 ===');
const BI = await import(pathToFileURL(path.join(APP, 'modules/build-identity.js')).href);

{
    // 内存 only：任何持久化调用都计数。
    let persisted = 0;
    Object.defineProperty(globalThis, 'localStorage', {
        configurable: true,
        writable: true,
        value: { setItem() { persisted++; }, getItem() { persisted++; return null; }, removeItem() { persisted++; } },
    });
    try {
        BI.set_version_override('v1.2.3-Bata2');
        BI.get_version_override();
        BI.clear_version_override();
    } finally {
        delete globalThis.localStorage;
    }
    eq('F1 覆盖不写任何持久化存储（仅内存）', persisted, 0);
}

{
    BI.clear_version_override();
    const o = BI.set_version_override('v1.2.3-Bata2');
    eq('F2 覆盖 version 是核心版本', o.version, '1.2.3');
    eq('F3 覆盖保留 tag 原文', o.tag, 'v1.2.3-Bata2');
    eq('F4 覆盖 semver 不含 v 前缀', o.semver, '1.2.3-Bata2');
    eq('F5 覆盖 prerelease 为真', o.prerelease, true);
    eq('F6 覆盖对象形状与 AppBuildInfo 一致', ['version', 'tag', 'semver', 'prerelease'].every(k => k in o), true);
}

{
    BI.set_version_override('v2.0.0');
    let threw = false;
    try { BI.set_version_override('abc'); } catch (_) { threw = true; }
    eq('F7 非法覆盖抛错', threw, true);
    eq('F8 非法覆盖不改变已有值', BI.get_version_override()?.tag, 'v2.0.0');
}

{
    const got = BI.get_version_override();
    got.tag = 'v9.9.9';
    eq('F9 get_version_override 返回副本（改它不污染状态）', BI.get_version_override()?.tag, 'v2.0.0');
}

{
    let calls = 0;
    const r = await settle_ok('F10 覆盖生效时 resolve 正常返回',
        BI.resolve_build_identity(async () => { calls++; return { tag: 'v0.0.1', version: '0.0.1', semver: '0.0.1', prerelease: false }; }));
    eq('F11 覆盖生效时不发 IPC', calls, 0);
    eq('F12 覆盖生效时返回覆盖值', r?.tag, 'v2.0.0');
    eq('F13 clear 有覆盖时返回 true', BI.clear_version_override(), true);
    eq('F14 再 clear 返回 false', BI.clear_version_override(), false);
}

{
    // 与遥测的口径分离：开发期覆盖只影响构建身份显示 / 更新判定，
    // 绝不能污染上报给服务端的版本分布。
    const telemetry = read_app('modules/telemetry/telemetry-api.js');
    ok('F15 遥测版本走 app_fetch_version，不经过开发期覆盖',
        /app_fetch_version/.test(telemetry) && !/build-identity|resolve_build_identity/.test(telemetry));
    const dev = globalThis.window?.ViewPDFDev;
    eq('F16 控制台入口挂在 window 上', typeof dev?.setVersion, 'function');
    eq('F17 无覆盖时 getVersion 返回空形状', dev?.getVersion?.().tag, '');
}

/* ══════════════════════════════════════════════════════════════════
 * G. i18n（真实 i18n.js 跑在 node:vm 里，每个场景全新实例）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== G. i18n ===');
const I18N_SRC = read_app('modules/i18n.js');
const LOCALE_NAMES = fs.readdirSync(path.join(APP, 'locales')).filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).sort();
const LOCALES = {};
for (const n of LOCALE_NAMES) LOCALES[n] = JSON.parse(fs.readFileSync(path.join(APP, 'locales', n + '.json'), 'utf8'));

function boot_i18n({ savedLocale, invoke, fetchImpl, lang = 'zh-CN' } = {}) {
    const store = new Map();
    if (savedLocale !== undefined) store.set('language', savedLocale);
    const warns = [], errors = [], invokeCalls = [];
    const doc = { documentElement: { lang }, querySelectorAll: () => [] };
    const defaultFetch = async (url) => {
        const m = /^locales\/([\w-]+)\.json$/.exec(String(url));
        if (m && LOCALES[m[1]]) return { ok: true, json: async () => LOCALES[m[1]] };
        return { ok: false, status: 404 };
    };
    const sandbox = {
        window: { __TAURI__: invoke ? { core: { invoke: async (cmd, args) => { invokeCalls.push([cmd, args]); return invoke(cmd, args); } } } : undefined },
        localStorage: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => { store.set(k, String(v)); },
            removeItem: (k) => { store.delete(k); },
        },
        fetch: fetchImpl || defaultFetch,
        document: doc,
        console: { warn: (...a) => warns.push(a.join(' ')), error: (...a) => errors.push(a.join(' ')), log: () => {} },
    };
    vm.runInNewContext(I18N_SRC, sandbox, { filename: 'i18n.js' });
    return { i18n: sandbox.window.i18n, doc, store, warns, errors, invokeCalls };
}

{
    const ctx = boot_i18n({ lang: 'zh-CN' });
    await settle_ok('G1 启动加载完成', ctx.i18n.init_from_settings({ language: 'en-US' }));
    eq('G2 启动后 <html lang> 跟随实际加载的语言（不是模板默认 zh-CN）', ctx.doc.documentElement.lang, 'en-US');
    eq('G3 启动后 current_locale 是配置语言', ctx.i18n.current_locale, 'en-US');
}

{
    const ctx = boot_i18n({ savedLocale: 'ja-JP' });
    await settle_ok('G4 启动加载完成（配置与 localStorage 冲突）', ctx.i18n.init_from_settings({ language: 'de-DE' }));
    eq('G5 配置语言优先于 localStorage', ctx.i18n.current_locale, 'de-DE');
}

{
    const ctx = boot_i18n();
    await settle_ok('G6 非法语言名不挂起', ctx.i18n.init_from_settings({ language: 'xx-XX' }));
    eq('G7 非法语言回落 zh-CN', ctx.i18n.current_locale, 'zh-CN');
    eq('G8 非法语言不把失败值记成已加载', ctx.i18n._loaded_locale, 'zh-CN');
    eq('G9 回落时 <html lang> 是实际语言 zh-CN', ctx.doc.documentElement.lang, 'zh-CN');
}

{
    const ctx = boot_i18n();
    await settle_ok('G10 非字符串 language 不挂起', ctx.i18n.init_from_settings({ language: 42 }));
    eq('G11 非字符串 language 回落 zh-CN', ctx.i18n.current_locale, 'zh-CN');
}

{
    // 连 zh-CN 都加载失败：不能把用户请求的语言写进 <html lang> 冒充已生效。
    const ctx = boot_i18n({ lang: 'zh-CN', fetchImpl: async () => ({ ok: false }) });
    await settle_ok('G26 语言包全部加载失败也不挂起', ctx.i18n.init_from_settings({ language: 'xx-XX' }));
    eq('G27 全部加载失败时不声称请求的语言已生效', ctx.doc.documentElement.lang, 'zh-CN');
}

{
    const ctx = boot_i18n();
    const saves = [];
    const ret = await settle_ok('G12 update_locale 正常结算', ctx.i18n.update_locale('xx-XX', { save: async (l) => { saves.push(l); return true; } }));
    eq('G13 保存的是实际生效语言而不是加载失败的 locale', saves[0], 'zh-CN');
    eq('G14 保存成功返回 true', ret, true);
}

{
    const ctx = boot_i18n();
    const ret = await settle_ok('G15 保存失败也正常结算', ctx.i18n.update_locale('de-DE', { save: async () => false }));
    eq('G16 保存失败返回 false（调用方据此提示重试）', ret, false);
}

{
    const ctx = boot_i18n();
    ctx.warns.length = 0;
    eq('G17 未加载语言包时静默回退 key', ctx.i18n.format_translate('toolbar.home'), 'toolbar.home');
    eq('G18 未加载语言包时不刷缺键告警', ctx.warns.length, 0);
    await settle_ok('G19 加载 en-US', ctx.i18n.load_messages('en-US'));
    eq('G20 缺键回退为 key 本身', ctx.i18n.format_translate('no.such.key'), 'no.such.key');
    eq('G21 存在的键正常翻译', ctx.i18n.format_translate('common.confirm'), LOCALES['en-US'].common.confirm);
}

{
    // 语言包部分缺失（将来某个 key 还没翻译）：存在的键必须可用，
    // 缺的那个回退 key，且不能把整个语言包判成加载失败。
    const partial = { common: { confirm: 'Confirm-PARTIAL' } };
    const ctx = boot_i18n({ fetchImpl: async () => ({ ok: true, json: async () => partial }) });
    await settle_ok('G23 部分缺失的语言包正常加载', ctx.i18n.load_messages('en-US'));
    eq('G24 部分缺失语言包：存在的键可用', ctx.i18n.format_translate('common.confirm'), 'Confirm-PARTIAL');
    eq('G25 部分缺失语言包：缺键回退 key', ctx.i18n.format_translate('settings.language'), 'settings.language');
}

{
    // 源码里引用的每个字面 i18n key 都必须在 9 个语言包里存在。
    // 缺一个的表现是界面直接显示 key 文本（format_translate 的静默回退）。
    const flat = (obj, prefix = '', out = new Set()) => {
        for (const k of Object.keys(obj)) {
            const v = obj[k];
            const key = prefix ? prefix + '.' + k : k;
            if (v && typeof v === 'object' && !Array.isArray(v)) flat(v, key, out);
            else out.add(key);
        }
        return out;
    };
    const sets = Object.fromEntries(Object.entries(LOCALES).map(([n, j]) => [n, flat(j)]));
    const walk = (dir, out = []) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) { if (e.name !== 'locales') walk(p, out); }
            else if (/\.(js|html)$/.test(e.name)) out.push(p);
        }
        return out;
    };
    const re = /(?:format_translate|translate)\(\s*'([^']+)'|data-i18n(?:-placeholder|-title|-aria-label)?="([^"]+)"/g;
    const missing = [];
    for (const f of walk(APP)) {
        const s = fs.readFileSync(f, 'utf8');
        let m;
        while ((m = re.exec(s))) {
            const key = m[1] || m[2];
            // 动态拼接的 key（'settings.' + x、模板字符串）不是字面 key。
            if (!key.includes('.') || key.endsWith('.') || key.includes('${')) continue;
            for (const [loc, set] of Object.entries(sets)) {
                if (!set.has(key)) missing.push(loc + ':' + key + ' @' + path.basename(f));
            }
        }
    }
    eq('G22 源码引用的每个字面 i18n key 在 9 个语言包里都存在', missing.slice(0, 8).join(', '), '');
}

/* ══════════════════════════════════════════════════════════════════
 * G2. 启动设置回放（真实 init.js 的 settings_load_config）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== G2. 启动设置回放（init.js 真跑） ===');
const INIT_SRC = read_app('init.js');
{
    const fn = extract_fn(INIT_SRC, 'settings_load_config');
    const run_replay = async (settings) => {
        const order = [];
        const applied = { tool: [], perf: [] };
        const win = {
            __TAURI__: { core: { invoke: async (cmd) => (cmd === 'settings_fetch_all' ? { settings } : undefined) } },
            // 与 main.js 的 DRAW_CONFIG 默认值一致：回放只覆盖合法值。
            DRAW_CONFIG: { frameRateMode: 'high', penEffectMode: 'full' },
            main_apply_tool_size: (kind, v) => applied.tool.push([kind, v]),
            ResolutionController: { apply_persisted: () => {}, watch_display_dpr: () => {} },
            autoUpdate: { start: () => order.push('auto') },
            homeUpdateEntry: { start: () => order.push('home') },
            documentReaderManager: { apply_perf_tier: (...a) => applied.perf.push(a) },
        };
        const run = new Function('window', fn + '\nreturn settings_load_config;')(win);
        const out = await settle_ok('R0 启动配置回放正常结算', run());
        return { win, out, order, applied };
    };

    {
        const { win, applied, order } = await run_replay({
            frameRateMode: 'adaptive', penEffectMode: 'off', penWidth: 12, eraserSize: 30,
            renderPerfTier: 'low', highMemoryMode: true, extremeLowSpecMode: true,
            inAppUpdate: false,
        });
        eq('R1 启动回放帧率模式到 DRAW_CONFIG', win.DRAW_CONFIG.frameRateMode, 'adaptive');
        eq('R2 启动回放钢笔效果模式', win.DRAW_CONFIG.penEffectMode, 'off');
        eq('R3 启动回放画笔/橡皮粗细', applied.tool.map(t => t.join(':')).join(','), 'pen:12,eraser:30');
        eq('R4 启动回放渲染档位与两个覆盖开关', (applied.perf[0] || []).join(','), 'low,true,true');
        eq('R5 应用内更新只有显式 false 才关闭', win.__inAppUpdateEnabled, false);
        eq('R6 自动更新先于主页入口启动（否则重复请求）', order.join(','), 'auto,home');
    }
    {
        const { win } = await run_replay({ frameRateMode: 'turbo' });
        eq('R7 非法帧率模式不覆盖 DRAW_CONFIG 默认值', win.DRAW_CONFIG.frameRateMode, 'high');
        eq('R8 缺省 inAppUpdate 时默认开启', win.__inAppUpdateEnabled, true);
    }
}

/* ══════════════════════════════════════════════════════════════════
 * H. 更新日志清洗（真实 settings.js 的函数体 + mock DOM 执行）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== H. 更新日志清洗 ===');
const SETTINGS_SRC = read_app('modules/settings/settings.js');

// ── 迷你 DOM：只实现清洗代码用到的那几个 API ──────────────────────
/** 属性表：对外像 NamedNodeMap（可迭代出 {name, value}），同时保留 Map 风格查询。 */
class AttrList {
    constructor() { this._m = new Map(); }
    set(k, v) { this._m.set(String(k).toLowerCase(), String(v)); }
    has(k) { return this._m.has(String(k).toLowerCase()); }
    get(k) { return this._m.get(String(k).toLowerCase()); }
    delete(k) { this._m.delete(String(k).toLowerCase()); }
    keys() { return this._m.keys(); }
    *[Symbol.iterator]() { for (const [name, value] of this._m) yield { name, value }; }
}
function mk_node(tag) {
    const el = {
        nodeType: 1,
        tagName: String(tag).toUpperCase(),
        childNodes: [],
        attributes: new AttrList(),
        appendChild(n) { this.childNodes.push(n); return n; },
        setAttribute(k, v) { this.attributes.set(k, v); },
        getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
        removeAttribute(k) { this.attributes.delete(k); },
        replaceChildren(...n) { this.childNodes = n; },
        querySelectorAll(sel) {
            const out = [];
            const walk = (node) => {
                for (const c of node.childNodes) {
                    if (c.nodeType !== 1) continue;
                    if (matches(c, sel)) out.push(c);
                    walk(c);
                }
            };
            walk(this);
            return out;
        },
    };
    return el;
}
function matches(el, sel) {
    if (sel === 'a[href]') return el.tagName === 'A' && el.attributes.has('href');
    if (sel === '[class]') return el.attributes.has('class');
    return false;
}
const DOCUMENT_MOCK = {
    createElement: (t) => mk_node(t),
    createTextNode: (v) => ({ nodeType: 3, nodeValue: String(v) }),
    createDocumentFragment: () => mk_node('#fragment'),
};
/** 极简 HTML 解析：标签 / 属性 / 文本 / 注释，够喂清洗逻辑。 */
function parse_html(html) {
    const root = mk_node('#root');
    const stack = [root];
    const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*\/?>|([^<]+)/g;
    let m;
    while ((m = re.exec(html))) {
        if (m[0].startsWith('<!--')) continue;
        if (m[1]) {
            const tag = m[1].toUpperCase();
            for (let i = stack.length - 1; i > 0; i--) {
                if (stack[i].tagName === tag) { stack.length = i; break; }
            }
            continue;
        }
        if (m[2]) {
            const el = mk_node(m[2]);
            const attrRe = /([^\s>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
            let am;
            while ((am = attrRe.exec(m[3] || ''))) el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
            stack[stack.length - 1].appendChild(el);
            if (!['BR', 'IMG', 'INPUT', 'HR', 'META', 'LINK'].includes(el.tagName)) stack.push(el);
            continue;
        }
        if (m[4] !== undefined) stack[stack.length - 1].appendChild({ nodeType: 3, nodeValue: m[4] });
    }
    return root;
}
const DOMParserMock = class { parseFromString(html) { return { body: parse_html(html) }; } };

/**
 * 原生 Sanitizer 的 mock：按规范只做「标签 / 属性名」白名单，不处理属性值。
 * 这正是两条路径行为不一致的地方：本地兜底还额外过滤 href 协议与 class 取值。
 */
function mk_native_env() {
    function Element() {}
    Element.prototype.setHTML = function (html, opts) {
        const conf = opts.sanitizer.conf;
        const parsed = parse_html(html);
        const out = [];
        const walk = (node, into) => {
            for (const c of node.childNodes) {
                if (c.nodeType === 3) { into.push(c); continue; }
                if (c.nodeType !== 1) continue;
                if (!conf.elements.includes(c.tagName.toLowerCase())) { walk(c, into); continue; }
                const el = mk_node(c.tagName);
                for (const attr of c.attributes) if (conf.attributes.includes(attr.name)) el.setAttribute(attr.name, attr.value);
                walk(c, el.childNodes);
                into.push(el);
            }
        };
        walk(parsed, out);
        this.childNodes = out;
    };
    function Sanitizer(conf) { this.conf = conf; }
    return { Element, Sanitizer };
}

function make_sanitizer_api({ native = false } = {}) {
    const constBlock = /const CHANGELOG_ELEMENTS = [\s\S]*?const CHANGELOG_ATTRS = \[[^\]]*\];/.exec(SETTINGS_SRC);
    if (!constBlock) throw new Error('找不到 CHANGELOG 常量块');
    const fns = ['settings_safe_update_href', 'settings_scrub_sanitized_html', 'settings_sanitize_fragment', 'sanitize_html', '_render_changelog']
        .map(n => extract_fn(SETTINGS_SRC, n)).join('\n');
    const env = native ? mk_native_env() : { Element: undefined, Sanitizer: undefined };
    const renderMarkdown = (md) => {
        // 模拟真实 renderMarkdownSimple：非字符串会在 split 上抛错。
        if (typeof md !== 'string') throw new TypeError('md.split is not a function');
        return md ? '<p>' + md + '</p>' : '<p class="changelog-empty">暂无更新说明</p>';
    };
    const factory = new Function('document', 'DOMParser', 'window', 'Sanitizer', 'Element', 'renderMarkdownSimple',
        constBlock[0] + '\n' + fns + '\nreturn { sanitize_html, settings_sanitize_fragment, _render_changelog };');
    return factory(DOCUMENT_MOCK, DOMParserMock, {}, env.Sanitizer, env.Element, renderMarkdown);
}
function collect(node, pred, out = []) {
    for (const c of node.childNodes || []) {
        if (c.nodeType !== 1) continue;
        if (pred(c)) out.push(c);
        collect(c, pred, out);
    }
    return out;
}
const text_of = (node) => (node.nodeType === 3 ? node.nodeValue : (node.childNodes || []).map(text_of).join(''));

{
    const api = make_sanitizer_api();
    const target = mk_node('div');
    api.sanitize_html(target, '<p onclick="x()">hi <a href="javascript:alert(1)">click</a></p>');
    eq('H1 本地兜底：javascript: href 被丢弃', collect(target, n => n.tagName === 'A' && n.attributes.has('href')).length, 0);
    eq('H2 本地兜底：链接文字保留', collect(target, n => n.tagName === 'A').map(text_of).join(''), 'click');
    eq('H3 本地兜底：on* 属性被丢弃', collect(target, n => [...n.attributes.keys()].some(k => k.startsWith('on'))).length, 0);
}

{
    const api = make_sanitizer_api({ native: true });
    const target = mk_node('div');
    target.setHTML = mk_native_env().Element.prototype.setHTML;
    api.sanitize_html(target, '<p>hi <a href="javascript:alert(1)">click</a></p>');
    eq('H4 原生 Sanitizer 路径：javascript: href 同样被丢弃', collect(target, n => n.tagName === 'A' && n.attributes.has('href')).length, 0);
    eq('H5 原生 Sanitizer 路径：链接文字保留', collect(target, n => n.tagName === 'A').map(text_of).join(''), 'click');
}

{
    const api = make_sanitizer_api({ native: true });
    const target = mk_node('div');
    target.setHTML = mk_native_env().Element.prototype.setHTML;
    api.sanitize_html(target, '<p class="evil-class changelog-empty">x</p><p class="evil">y</p>');
    const classes = collect(target, n => n.tagName === 'P').map(n => n.getAttribute('class'));
    eq('H6 原生路径：class 只保留 changelog-empty', classes.join('|'), 'changelog-empty|');
}

{
    const api = make_sanitizer_api();
    const target = mk_node('div');
    api.sanitize_html(target, '<script>alert(1)</script><!-- hidden --><p>ok</p>');
    eq('H7 脚本内容连文本一起丢弃', text_of(target).includes('alert'), false);
    eq('H8 HTML 注释不进入 DOM', text_of(target).includes('hidden'), false);
    eq('H9 正常文本保留', text_of(target).includes('ok'), true);
}

{
    // 标签/属性大小写混写：白名单按大写 tagName 比对，不能因为大小写漏掉过滤。
    const api = make_sanitizer_api();
    const target = mk_node('div');
    api.sanitize_html(target, '<A HrEf="javascript:alert(1)">x</A><P ClAsS="evil">y</P>');
    eq('H13 大小写混写的标签仍按白名单处理（危险 href 被丢）',
        collect(target, n => n.tagName === 'A' && n.attributes.has('href')).length, 0);
    eq('H14 大小写混写的 class 仍被过滤', collect(target, n => n.tagName === 'P').map(n => n.getAttribute('class')).join('|'), '');
}

{
    const api = make_sanitizer_api();
    let out, err = null;
    try { out = api._render_changelog({ not: 'a string' }); } catch (e) { err = e; }
    eq('H10 非字符串 changelog 不抛错', err, null);
    eq('H11 非字符串 changelog 仍返回字符串', typeof out, 'string');
    eq('H12 空 changelog 给出空态而不是空白', api._render_changelog(''), '<p class="changelog-empty">暂无更新说明</p>');
}

/* ══════════════════════════════════════════════════════════════════
 * I. 设置写盘 / 通道回显（真实 main.js / settings.js 函数体）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== I. 设置写盘 / 通道回显 ===');
const MAIN_SRC = read_app('main.js');

{
    const fn = extract_fn(MAIN_SRC, 'main_save_settings_patch');
    const mk = ({ invoke, emit }) => {
        const win = { __TAURI__: { core: { invoke }, event: { emit } } };
        return new Function('window', fn + '\nreturn main_save_settings_patch;')(win);
    };
    {
        const save = mk({
            invoke: async () => {},
            emit: async () => { throw new Error('event bus down'); },
        });
        const ret = await settle_ok('I1 保存设置：广播失败也正常结算', save({ a: 1 }));
        eq('I2 落盘成功但广播失败仍返回 true（不能谎报保存失败）', ret, true);
    }
    {
        const save = mk({ invoke: async () => { throw new Error('disk full'); }, emit: async () => { throw new Error('must not emit'); } });
        eq('I3 落盘失败返回 false', await settle_ok('I4 保存设置：落盘失败正常结算', save({ a: 1 })), false);
    }
    {
        const save = mk({ invoke: async () => {}, emit: async () => {} });
        eq('I5 正常保存返回 true', await settle_ok('I6 保存设置：正常路径', save({ a: 1 })), true);
    }
    {
        // 事件通道整个缺失：保存已经成功，不能因为广播不了就谎报失败。
        const win = { __TAURI__: { core: { invoke: async () => {} } } };
        const save = new Function('window', fn + '\nreturn main_save_settings_patch;')(win);
        eq('I5b 事件通道缺失也不谎报保存失败', await settle_ok('I6b 保存设置：无事件通道', save({ a: 1 })), true);
    }
}

{
    const fn = extract_fn(SETTINGS_SRC, 'settings_save_all_local');
    const renderFn = extract_fn(SETTINGS_SRC, '_render_update_channel');
    const mk = (impl) => new Function('window', 'document',
        'let _loadedSettings = { language: "zh-CN" };\n' + renderFn + '\n' + fn +
        '\nreturn { settings_save_all_local, snap: () => _loadedSettings };')(
        { main_save_settings_patch: impl }, { getElementById: () => null });
    const okCtx = mk(async () => true);
    eq('I7 设置保存成功返回 true', await settle_ok('I8 设置保存成功', okCtx.settings_save_all_local({ language: 'de-DE' })), true);
    eq('I9 保存成功才更新内存快照', okCtx.snap().language, 'de-DE');
    const failCtx = mk(async () => false);
    eq('I10 设置保存失败返回 false', await settle_ok('I11 设置保存失败', failCtx.settings_save_all_local({ language: 'ja-JP' })), false);
    eq('I12 保存失败不更新内存快照（回显不能停在未落盘的值上）', failCtx.snap().language, 'zh-CN');
}

{
    // 通道保存失败：必须提示、不按未保存的通道重查、回显回已保存值。
    const fn = extract_fn(SETTINGS_SRC, '_setup_update_channel');
    const mk = (saveResult) => {
        const dialogs = [];
        let rechecks = 0, resets = 0;
        const optStable = { dataset: { value: 'stable' }, textContent: '正式版', classList: mk_class_list(), setAttribute() {} };
        const optPre = { dataset: { value: 'prerelease' }, textContent: '预发布版', classList: mk_class_list(), setAttribute() {} };
        const opts = [optStable, optPre];
        const options = {
            querySelectorAll: (sel) => sel === '.sp-select-option' ? opts : [],
            addEventListener(t, cb) { if (t === 'click') this.handler = cb; },
            contains: () => true,
        };
        const selected = { textContent: '' };
        const sel = { contains: () => true, dataset: {} };
        const document = {
            getElementById: (id) => id === 'updateChannelSelect' ? sel
                : id === 'updateChannelSelected' ? selected
                    : id === 'updateChannelOptions' ? options : null,
        };
        const window = { settings_close_select: () => {}, i18n: { format_translate: (k) => k } };
        const renderFn = extract_fn(SETTINGS_SRC, '_render_update_channel');
        const factory = new Function('document', 'window', '_loadedSettings', 'settings_save_all_local', 'settings_show_dialog', 'setupCheckUpdate', '_resetUpdateUI',
            `let _channel_bound = false;
             let _updateChecked = false;
             let _updateResult = null;
             let _checkSeq = 0;
             ${renderFn}
             ${fn}
             return { setup: _setup_update_channel, get: () => ({ _channel_bound, _updateChecked, _updateResult, _checkSeq }) };`);
        const ctl = factory(
            document, window, { updateChannel: 'stable' },
            async () => saveResult,
            (title, msg) => dialogs.push([title, msg]),
            () => { rechecks++; },
            () => { resets++; });
        return { ctl, dialogs, rechecks: () => rechecks, resets: () => resets, optPre, options, selected };
    };

    {
        const t = mk(false);
        t.ctl.setup();
        await settle_ok('I13 通道保存失败：点击正常结算',
            t.options.handler({ target: { closest: () => t.optPre } }));
        eq('I14 通道保存失败：弹出错误提示', t.dialogs.length, 1);
        eq('I15 通道保存失败：不按未保存的通道重新检查', t.rechecks(), 0);
        eq('I16 通道保存失败：回显回已保存的通道', t.selected.textContent, '正式版');
    }
    {
        const t = mk(true);
        t.ctl.setup();
        await settle_ok('I17 通道保存成功：点击正常结算',
            t.options.handler({ target: { closest: () => t.optPre } }));
        eq('I18 通道保存成功：重新检查一次', t.rechecks(), 1);
        eq('I19 通道保存成功：旧结论作废', t.ctl.get()._updateChecked, false);
        eq('I20 通道保存成功：不弹错误提示', t.dialogs.length, 0);
    }
}

{
    // 检查失败不能被缓存成「已有结论」：更新页没有任何重试入口，
    // 缓存后用户只能切通道或重启应用。
    const fn = extract_fn(SETTINGS_SRC, '_doCheckUpdate');
    const env = (() => {
        let calls = 0;
        const check = async () => { calls++; throw new Error('offline'); };
        const upd = { status: { replaceChildren() {} }, banner: { className: '', textContent: '', style: { display: 'none' } } };
        const win = { i18n: { format_translate: (k) => k } };
        const factory = new Function('checkForUpdate', '_update_channel', '_showUpdateResult', '_upd', 'window',
            `let _updateChecking = false;
             let _checkPending = false;
             let _checkSeq = 0;
             let _updateChecked = false;
             let _updateResult = null;
             ${fn}
             return { run: _doCheckUpdate, get: () => ({ _updateChecking, _checkPending, _checkSeq, _updateChecked, _updateResult }) };`);
        const api = factory(check, () => 'stable', () => {}, upd, win);
        return { api, upd, calls: () => calls };
    })();
    await settle_ok('I21 检查失败正常结算', env.api.run());
    eq('I22 检查失败不被缓存成已有结论', env.api.get()._updateChecked, false);
    eq('I23 检查失败显示错误横幅', env.upd.banner.className.includes('banner-error') && env.upd.banner.style.display === '', true);
    await settle_ok('I24 失败后再次进入更新页', env.api.run());
    eq('I25 失败后再次进入会真的重查', env.calls(), 2);
}

/* ══════════════════════════════════════════════════════════════════
 * I2. 确认框被替换时旧 Promise 必须结算（不能悬挂）
 * ══════════════════════════════════════════════════════════════════ */
{
    const fn = extract_fn(SETTINGS_SRC, 'settings_show_confirm');
    const overlays = [];
    const mkNode = () => ({
        className: '', children: [], listeners: {},
        append(...cs) { this.children.push(...cs); },
        appendChild(c) { this.children.push(c); return c; },
        querySelector: () => null,
        addEventListener(t, cb) { this.listeners[t] = cb; },
        remove() { const i = overlays.indexOf(this); if (i >= 0) overlays.splice(i, 1); },
    });
    const document = {
        querySelector: () => overlays.find(o => String(o.className).includes('sp-confirm-dialog')) || null,
        createElement: () => mkNode(),
        body: { appendChild: (n) => overlays.push(n) },
    };
    const show = new Function('document', 'settings_show_modal', 'settings_hide_modal', 'window',
        fn + '\nreturn settings_show_confirm;')(
        document, () => {}, () => {}, { i18n: { format_translate: (k) => k } });

    let first = 'unsettled';
    const p1 = show('t1', 'm1').then((r) => { first = r; });
    eq('I2a 第一个确认框已挂到 DOM', overlays.length, 1);
    const p2 = show('t2', 'm2');
    await flush_many();
    // 旧实现直接 existing.remove()：第一个 await 永远不结算。
    eq('I2b 被替换的确认框结算为 false（旧 await 不悬挂）', first, false);
    overlays[0]?._vp_settle?.(true);
    eq('I2c 新确认框仍可正常结算', await settle_ok('I2d 新确认框结算', p2), true);
    await p1;
}

/* ══════════════════════════════════════════════════════════════════
 * J. Rust 配置契约（只读源码：默认值登记决定类型校验是否生效）
 * ══════════════════════════════════════════════════════════════════ */
console.log('\n=== J. Rust 配置契约 ===');
{
    const rust = fs.readFileSync(RUST_LIB, 'utf8');
    // 只看函数体：lib.rs 里的 Rust 单测夹具也含 `"themeMode":"light"` 这类字面量，
    // 全文件匹配会让「默认值被改掉」的变异被夹具顶住（并行改动也可能新增夹具）。
    const fn_body = (name) => {
        const at = rust.indexOf('fn ' + name + '(');
        if (at < 0) return '';
        const end = rust.indexOf('\n}', at);
        return end < 0 ? '' : rust.slice(at, end);
    };
    const defaults = fn_body('config_fetch_default');
    ok('J0 找到 config_fetch_default 函数体', defaults.length > 0);
    for (const key of ['autoUpdateMode', 'updateChannel', 'inAppUpdate', 'highMemoryMode', 'extremeLowSpecMode', 'renderPerfTier']) {
        ok('J1 Rust defaults 登记 ' + key + '（否则既无默认值也无类型校验）',
            new RegExp('"' + key + '"\\s*:').test(defaults));
    }
    const migration = fn_body('config_migrate_legacy_keys') || rust;
    ok('J2 旧 theme 键只在 themeMode 缺失时迁移（不覆盖新值）', /if\s*!\s*m\.contains_key\("themeMode"\)/.test(migration));
    ok('J3 迁移后删除旧 theme 键', /m\.remove\("theme"\)/.test(migration));
    ok('J3b 旧的自动更新开关迁移为档位并删除旧键',
        /autoCheckUpdate/.test(migration)
        && /m\.remove\("autoCheckUpdate"\)/.test(migration)
        && /m\.remove\("autoDownloadUpdate"\)/.test(migration));
    ok('J4 配置读改写共用一把进程内锁', /config_lock\(\)/.test(rust));
    ok('J5 写配置是临时文件 + rename 的原子替换', /fn write_atomic\([\s\S]{0,400}?std::fs::rename\(/.test(rust));
}

console.log('\n=== K. 更新通道回显与保存契约 ===');
{
    const panel = read_app('modules/settings/settings-panel.js');
    const tag = panel.match(/<[^>]*id="updateChannelSelected"[^>]*>/)?.[0] || '';
    ok('K1 通道选中文案不挂静态 data-i18n（否则 render_page_texts 会拍回正式版）',
        tag.length > 0 && !/data-i18n/.test(tag));
    const loadFn = extract_fn(SETTINGS_SRC, 'settings_load_all');
    const saveFn = extract_fn(SETTINGS_SRC, 'settings_save_all_local');
    const refreshAt = SETTINGS_SRC.indexOf('window.settings_refresh_dynamic_labels =');
    const refreshFn = SETTINGS_SRC.slice(refreshAt, SETTINGS_SRC.indexOf('// DPR 限制选择', refreshAt));
    ok('K2 settings_load_all 加载后回显通道', /_render_update_channel\(\)/.test(loadFn));
    ok('K3 settings_save_all_local 保存成功后回显通道', /_render_update_channel\(\)/.test(saveFn));
    ok('K4 语言切换刷新动态文案时回显通道', /_render_update_channel\(\)/.test(refreshFn));

    const renderFn = extract_fn(SETTINGS_SRC, '_render_update_channel');
    const optStable = { dataset: { value: 'stable' }, textContent: '正式版', classList: mk_class_list(), setAttribute() {} };
    const optPre = { dataset: { value: 'prerelease' }, textContent: '预发布版', classList: mk_class_list(), setAttribute() {} };
    const selected = { textContent: '' };
    const options = { querySelectorAll: () => [optStable, optPre] };
    const document = { getElementById: (id) => id === 'updateChannelSelected' ? selected : id === 'updateChannelOptions' ? options : null };
    const run = (channel) => {
        const c = new Function('document', '_loadedSettings', 'selected', 'optStable', 'optPre',
            renderFn + '\nreturn { run: _render_update_channel, selected, optStable, optPre };');
        const ctx = c(document, { updateChannel: channel }, selected, optStable, optPre);
        ctx.run();
        return ctx;
    };
    const c1 = run('prerelease');
    eq('K5 快照为 prerelease 时回显「预发布版」', c1.selected.textContent, '预发布版');
    eq('K6 快照为 prerelease 时选中预发布项', c1.optPre.classList.contains('sp-selected'), true);
    const c2 = run('stable');
    eq('K7 快照为 stable 时回显「正式版」', c2.selected.textContent, '正式版');
    eq('K8 快照为 stable 时取消预发布项选中', c2.optPre.classList.contains('sp-selected'), false);

    const rust = fs.readFileSync(RUST_LIB, 'utf8');
    const sanitize = rust.slice(rust.indexOf('fn config_sanitize_value('), rust.indexOf('/// settings_fetch_all'));
    ok('K9 Rust 校验 updateChannel 白名单', /"updateChannel"\s*=>[\s\S]{0,160}?"prerelease"/.test(sanitize));
}

/* ══════════════════════════════════════════════════════════════════ */
console.log('\n==================== 汇总 ====================');
console.log('  PASS ' + pass + '   FAIL ' + fail);
if (fail > 0) {
    console.log('  失败项：');
    for (const f of failures) console.log('   - ' + f);
    process.exitCode = 1;
}
