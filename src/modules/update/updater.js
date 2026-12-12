/**
 * updater.js —— 应用内更新（tauri-plugin-updater）的前端薄封装
 *
 * 只服务 stable + Windows：检查仍由 update.js 的 checkForUpdate（SECTL）决定，
 * 这里只负责「把已确认的更新下载 + 验签 + 静默安装 + 自动重启」。
 * beta / Linux 走 update.js 里的旧完整安装包路径，不经过本模块。
 *
 * 两段 UI 流程保持不变：
 *   startDownload() → updaterPrepare()（只 check，秒回）→ 返回 UPDATER_MARK
 *   installDownload(UPDATER_MARK) → updaterInstallAndRestart()（一段式下载安装）
 *
 * 哨兵 UPDATER_MARK 不是真实文件路径，installDownload 必须优先识别它，
 * 绝不能把它传给 update_install_release（那会去执行一个不存在的路径）。
 */
/** 哨兵：表示这个「下载」走 updater， installDownload 据此分流。 */
export const UPDATER_MARK = 'updater:managed';

/** 进度事件名。Rust 侧 updater_install_and_restart 用同一个名字 emit。 */
export const UPDATER_PROGRESS_EVENT = 'updater-progress';

/**
 * 只 check，不下载。返回 { version, notes, date } 或抛错。
 * 注意：调用方必须从 checkForUpdate 拿到 has_update=true 才走到这里，
 * 所以这里若返回「没有可用的更新」是异常（manifest 漂移），往上抛即可。
 */
export async function updaterPrepare() {
  const { invoke } = window.__TAURI__.core;
  return await invoke('updater_prepare');
}

/**
 * 一段式：check → download_and_install。
 * 下载阶段会通过 UPDATER_PROGRESS_EVENT 发 0-100 的进度。
 * Windows 上 install 成功后 plugin 会自动重启应用，本 Promise 可能不会再 resolve。
 */
export async function updaterInstallAndRestart() {
  const { invoke } = window.__TAURI__.core;
  await invoke('updater_install_and_restart');
}

/**
 * 订阅进度。返回取消订阅函数，语义与 update.js 的 onProgress 一致。
 */
export async function onUpdaterProgress(callback) {
  const { listen } = window.__TAURI__.event;
  return await listen(UPDATER_PROGRESS_EVENT, (event) => callback(event.payload));
}

/**
 * 只 check + 下载 + 验签，不安装（Rust: updater_download）。
 * 自动更新的「后台静默下载」走这条：下载阶段就完成签名校验，成功后安装包驻留 Rust 侧，
 * 安装由 updaterInstallStashed 取出执行。
 */
export async function updaterDownload() {
  const { invoke } = window.__TAURI__.core;
  return await invoke('updater_download');
}

/**
 * 安装已下载并验签的更新包（Rust: updater_install_stashed）。
 * 没有存档时抛错 —— 调用方（设置面板）据此回退到「点一次按钮走完整下载安装」。
 */
export async function updaterInstallStashed() {
  const { invoke } = window.__TAURI__.core;
  await invoke('updater_install_stashed');
}
