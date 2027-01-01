/**
 * 更新模块 — 检查、下载、安装
 *
 * 数据源全部走 SECTL 分发接口（`api/software/latest-tag` + `api/software/distribution`），
 * **不再直连 GitHub**：既避开 GitHub 限流，也避开国内直连不通的老问题，
 * 并且下载优先走服务器镜像（stk），速度与统计口径都更好。
 * 纯逻辑（版本比较 / 选包 / 候选链）在 `update-resolve.js`，那里可被验证脚本真跑。
 */

import {
  resolve_update,
  build_latest_tag_url,
  probe_channel,
  channel_probe_reason,
  build_download_candidates,
  DISTRIBUTION_PROJECT_SLUG,
  CHANNEL_STABLE,
  CHANNEL_PRERELEASE,
  CHANNEL_PROBE_OK,
  CHANNEL_PROBE_EMPTY,
  CHANNEL_PROBE_ERROR,
} from './update-resolve.js';
// 身份常量直接取自单一事实来源，不经 update-resolve.js 转手
import { SECTL_API_BASE, SECTL_CLIENT_ID } from '../sectl-client.js';
import { resolve_build_identity } from '../build-identity.js';
import {
  UPDATER_MARK,
  updaterPrepare,
  updaterInstallAndRestart,
} from './updater.js';

let _unlistenProgress = null;

/**
 * 分流判定（纯函数，可被 tests 真跑）：
 * 只有 stable 构建 + stable 通道 + Windows + 确实有更新，才走 updater。
 *
 * 注意 beta 构建即使切到 stable 通道也走旧路径 —— 用户明确要求
 * 「beta 必须走完整安装包」。platform 单独传入，不塞进 checkForUpdate 的返回形状，
 * 避免破坏既有契约（update-resolve.mjs / home-update-entry.mjs 都读它）。
 */
export function resolve_update_route(result, platform, enabled = true) {
  return !!(
    enabled === true &&
    platform === 'windows' &&
    result &&
    result.current_is_prerelease === false &&
    result.channel === CHANNEL_STABLE &&
    result.has_update === true
  );
}

// ── 接口调用 ───────────────────────────────────────────────────────

/**
 * Tauri IPC 的注入缝。
 *
 * 默认走 `window.__TAURI__`，但允许由 `opts.invoke` 覆盖 —— 验证脚本据此**真跑**
 * `checkForUpdate`（喂真实抓下来的响应），而不是拿正则去猜它的控制流。
 *
 * 这个缝不是「为了测试而加的可疑抽象」：`checkForUpdate` 的返回值形状是**两个
 * 调用点与 UI 之间的契约**，而它此前从第一天起就和调用点对不上
 * （返回 `{has_update, ...}`，调用点却写 `const { result } = await ...`，
 * 于是 `result` 恒为 `undefined`，`if (!result)` 把每次检查都判成失败）。
 * 纯函数层的测试再多也验不到跨这一层的形状不一致，只有把函数本身跑起来才行。
 */
function _ipc(opts) {
  return opts?.invoke || window.__TAURI__.core.invoke;
}

/**
 * 走 Tauri IPC 发 GET（绕开 WebView 的 CORS）。
 * Rust 侧只放行 `appwrite.sectl.cn`，且**不把非 2xx 当错误** ——
 * 404 + JSON 体是「该通道没有版本」这一正常业务结果的表达方式，
 * 所以状态码必须原样带回前端判断。
 *
 * 同一 URL 的在途请求只发一次：自动更新、主页入口、设置更新页、OOBE 四个入口
 * 都可能并发触发 checkForUpdate，各自打同一组接口（审计 F13）。
 * 只合并在途请求，不缓存已完成的结论：检查结果会因安装 / 切通道立刻过期，
 * 短 TTL 缓存会让「检查更新」按钮静默返回旧结论。
 */
const _inflight_gets = new Map();

async function _api_get(path_and_query, invoke) {
  const existing = _inflight_gets.get(path_and_query);
  if (existing) return existing;
  const run = (async () => {
    const raw = await invoke('update_http_get', { url: SECTL_API_BASE + path_and_query });
    const parsed = JSON.parse(raw);
    const status = parsed?.status ?? 0;
    let body = null;
    try {
      body = JSON.parse(parsed?.body || 'null');
    } catch (_) {
      body = null;
    }
    return { status, body };
  })();
  _inflight_gets.set(path_and_query, run);
  try {
    return await run;
  } finally {
    // 成功/失败都摘除：失败后下一次调用必须真的重试，不能被一个 rejected promise 永久卡住。
    if (_inflight_gets.get(path_and_query) === run) _inflight_gets.delete(path_and_query);
  }
}

/**
 * 拉软件包列表。
 *
 * 先按 Client ID 精确查（查询参数名叫 `platformId`，但值是 Client ID ——
 * 见 update-resolve.js 里的说明）；**返回 0 个项目时回退到全量 + 本地按 slug 筛**。
 *
 * 这个回退不是防御性冗余，是实测必需：把遥测的平台 ID 传进去，接口安静地返回
 * `{projects:[],versions:[],packages:[]}` + HTTP 200，不报错、不告警 ——
 * 症状就是「永远提示已是最新」。
 */
async function _fetch_distribution(invoke) {
  const by_id = await _api_get(`/api/software/distribution?platformId=${encodeURIComponent(SECTL_CLIENT_ID)}`, invoke);
  if (by_id.status === 200 && by_id.body?.projects?.length) return by_id.body;
  if (by_id.status !== 200) {
    console.warn('[update] distribution filtered query failed:', by_id.status, by_id.body);
  }

  console.warn('[update] distribution matched no project for the Client ID, falling back to unfiltered + slug match');
  const all = await _api_get('/api/software/distribution', invoke);
  if (all.status !== 200 || !Array.isArray(all.body?.projects)) return null;
  if (!all.body.projects.some(p => p?.slug === DISTRIBUTION_PROJECT_SLUG)) return null;

  // 全量响应里混着其它项目的数据，按项目过滤，否则会下到别人的安装包。
  // ⚠️ 本地过滤**不可省**：实测 ?projectSlug= 与 ?projectId= 服务端根本不生效
  // （照样返回全部 11 个项目），只有 platformId 这一个查询参数是真过滤。
  return {
    projects: all.body.projects.filter(p => p?.slug === DISTRIBUTION_PROJECT_SLUG),
    versions: (all.body.versions || []).filter(v => v?.project_slug === DISTRIBUTION_PROJECT_SLUG),
    packages: (all.body.packages || []).filter(p => p?.project_slug === DISTRIBUTION_PROJECT_SLUG),
  };
}

/**
 * 检查更新。
 *
 * @param opts.channel  'stable'（默认）| 'prerelease'
 * @param opts.platform 由 app_fetch_platform 提供
 * @param opts.arch     可选，用于在同平台多包时进一步收窄
 * @param opts.invoke   可选，覆盖 Tauri IPC（验证脚本注入假实现用）
 *
 * **返回值就是结果本身**（`{has_update, channel, ...}`），没有外层包装。
 * 调用点必须写 `const result = await checkForUpdate(...)`；写成
 * `const { result } = await ...` 会解构出 `undefined`，而两个 UI 都有
 * `if (!result) → 检查失败`，于是每次检查都被判成失败 —— 这个不匹配在纯函数
 * 层的测试里永远看不见，只有真跑这个函数才抓得到。
 */
export async function checkForUpdate(opts = {}) {
  const invoke = _ipc(opts);
  const channel = opts.channel === CHANNEL_PRERELEASE ? CHANNEL_PRERELEASE : CHANNEL_STABLE;
  // platform / 构建身份只是参数，与网络请求互不依赖：并行发出，
  // 不再让首个网络请求排在两次串行 IPC 之后（审计 F13）。
  const platform_p = opts.platform || invoke('app_fetch_platform');

  // 走 resolve_build_identity 而不是直接 invoke('app_fetch_build_info')：
  // 唯一的差别是它多给开发期覆盖留了个口子（ViewPDFDev.setVersion），
  // 于是「预发布构建不被要求重装自己」这类判定不必改 Cargo 版本重新打包就能验。
  // 形状与 AppBuildInfo 一致，resolve_update 那边一个字都不用改。
  const build_p = resolve_build_identity(invoke);

  const tag_url = build_latest_tag_url(channel);
  let [platform, build, tagRes, dist] = await Promise.all([
    platform_p, build_p, _api_get(tag_url, invoke), _fetch_distribution(invoke),
  ]);

  // ⚠️ 这一段的分岔是**整个更新检查里最要命的一处**：服务端「查不到」和
  // 「这个通道确实没版本」返回的 HTTP 码**都是 404**，body 形状却不同
  // （见 probe_channel 的注释）。早先的实现把非 2xx 一律当成「通道没版本」，
  // 于是任何服务端故障都被翻译成一句绿色的「已是最新」—— 所有版本的用户都被
  // 告知无需更新，而真相是检查压根没成功。故障必须往上抛，让 UI 弹红色横幅。
  let probe = probe_channel(tagRes.status, tagRes.body);
  if (probe === CHANNEL_PROBE_ERROR) {
    throw new Error(`latest-tag 查询失败：${channel_probe_reason(tagRes.status, tagRes.body)}`);
  }

  // 预发布通道没有领先的预发布版时，服务端返回 404 empty（实测：
  // "No leading prerelease version found for this project"）。
  // 此时回退查 stable 通道，让预发布通道也能收到正式版更新 ——
  // 它是「预发布优先 + 正式版兜底」，不是「只能收预发布」。
  // stable 也报 error 必须往上抛，不能伪装成「已是最新」。
  if (channel === CHANNEL_PRERELEASE && probe === CHANNEL_PROBE_EMPTY) {
    const stable = await _api_get(build_latest_tag_url(CHANNEL_STABLE), invoke);
    const stable_probe = probe_channel(stable.status, stable.body);
    if (stable_probe === CHANNEL_PROBE_ERROR) {
      throw new Error(`stable 回退查询失败：${channel_probe_reason(stable.status, stable.body)}`);
    }
    if (stable_probe === CHANNEL_PROBE_OK) {
      tagRes = stable;
      probe = CHANNEL_PROBE_OK;
    }
  }

  // 该通道没有任何版本（例如没发过领先的预发布版）—— 不是错误，别弹失败横幅
  if (probe === CHANNEL_PROBE_EMPTY) {
    return {
      has_update: false,
      channel_empty: true,
      channel,
      current_version: build.version,
      current_tag: build.tag,
      current_is_prerelease: build.prerelease,
      latest_version: '',
      latest_tag: '',
      release_notes: '',
      release_url: '',
      package: null,
      file_name: '',
      file_size: null,
      package_missing: false,
      prerelease_leading: !!tagRes.body?.prerelease_leading,
    };
  }

  if (!dist) throw new Error('获取软件分发信息失败');

  // probe_channel 只该产出 ok / empty / error 三种。真出了别的（例如以后加了
  // 新状态而这里没跟上），**不要**当成「正常」继续往下走 —— 那正好落回本次要修的
  // 那个坑：把判不出来说成「已是最新」。
  if (probe !== CHANNEL_PROBE_OK) {
    throw new Error(`latest-tag 响应无法判定：${channel_probe_reason(tagRes.status, tagRes.body)}`);
  }

  return resolve_update(tagRes.body, dist, build, { platform, arch: opts.arch || '', channel });
}

/**
 * 下载更新包。
 *
 * `result` 来自 `checkForUpdate()`。候选链按可信度排好（服务器镜像 → gh-proxy →
 * GitHub），Rust 侧逐个尝试。**先校验非空**：版本查到了但没匹配到本机的包时
 * `package` 为 null，早点抛错比让 Rust 收到空数组再报错好定位得多。
 */
export async function startDownload(result) {
  const { invoke } = window.__TAURI__.core;

  // platform 单独取，不写进 checkForUpdate 返回值（保持既有形状契约）
  const platform = await invoke('app_fetch_platform');
  // inAppUpdate 开关默认 true；只有显式 false（window 上被回显为 false）才回退旧路径。
  // 用 !== false 而不是 === true：测试环境/早期窗口没设这个全局时也默认开启。
  const inAppUpdate = window.__inAppUpdateEnabled !== false;
  if (resolve_update_route(result, platform, inAppUpdate)) {
    await updaterPrepare();
    return UPDATER_MARK;
  }

  // ---- 旧路径：beta / Linux / prerelease 通道，完整安装包 ----
  const pkg = result?.package;
  if (!pkg) throw new Error('没有可用于当前平台的更新包');

  const urls = build_download_candidates(pkg, result?.latest_tag);
  if (!urls.length) throw new Error('无法构造下载地址');

  console.log(`[update] downloading ${pkg.file_name} (${urls.length} candidate sources)`);
  return await invoke('update_download_file', {
    urls,
    fileName: pkg.file_name,
    versionTag: result?.latest_tag || '',
  });
}

export async function installDownload(filePath) {
  // 哨兵优先：绝不能把 UPDATER_MARK 传给 update_install_release（会去执行一个不存在的路径）
  if (filePath === UPDATER_MARK) {
    await updaterInstallAndRestart();
    return;
  }
  const { invoke } = window.__TAURI__.core;
  await invoke('update_install_release', { filePath });
}

/**
 * 退出应用时的自动安装（`autoUpdateMode = install` 的最后一环）。
 *
 * filePath 为 null 表示安装 updater 已验签暂存在内存里的包；否则是完整安装包路径。
 * 是否真的允许安装由 Rust 再判一次：预发布构建直接返回 false，路径也必须在
 * 更新目录内。任何失败都不应阻止关闭，调用方吞掉异常即可。
 */
export async function installOnExit(filePath) {
  const { invoke } = window.__TAURI__.core;
  return await invoke('auto_update_install_on_exit', { filePath: filePath ?? null });
}

export async function cancelDownload() {
  const { invoke } = window.__TAURI__.core;
  await invoke('update_download_cancel');
}

export async function onProgress(callback) {
  if (_unlistenProgress) _unlistenProgress();
  const { listen } = window.__TAURI__.event;
  _unlistenProgress = await listen('update-download-progress', (event) => {
    callback(event.payload);
  });
}

export function offProgress() {
  if (_unlistenProgress) {
    _unlistenProgress();
    _unlistenProgress = null;
  }
}
