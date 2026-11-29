/**
 * legacy-install.js —— 旧 perMachine 安装残留提示控制器
 *
 * 背景：新版 NSIS 改成 currentUser（装到 %LOCALAPPDATA%），老用户更新一次后
 * 会自动切过去，但 Program Files 里的旧安装 + HKLM 卸载项会残留。自动清需要
 * 管理员权限（回到 UAC），所以只做检测 + 提示，不自动卸载。
 *
 * 所有外部依赖（invoke / document / i18n）经 deps 注入，便于 node 真跑测试。
 */

/** 只有 Windows 且 Rust 检测到 HKLM 卸载项时才显示。 */
export function should_show_legacy_hint(result, platform) {
  return !!(platform === 'windows' && result === true);
}

export function create_legacy_install_controller(deps = {}) {
  const doc = deps.document || globalThis.document;
  let visible = false;

  function el() {
    return doc?.getElementById ? doc.getElementById('legacyInstallHint') : null;
  }

  function apply() {
    const node = el();
    if (node) node.style.display = visible ? '' : 'none';
  }

  function text(node) {
    const t = deps.translate || ((k, fb) => fb);
    node.textContent = t('settings.legacyInstallHint',
      '检测到旧版本残留在 Program Files，可在「设置 → 应用」中手动卸载，避免占用磁盘空间。');
  }

  return {
    /** 进更新页时调用。检测失败一律静默，不打扰用户。 */
    async check(platform) {
      visible = false;
      apply();
      try {
        const invoke = deps.invoke || window.__TAURI__?.core?.invoke;
        const p = platform || (invoke ? await invoke('app_fetch_platform') : '');
        const found = await invoke('update_check_legacy_install');
        visible = should_show_legacy_hint(found, p);
      } catch (_) {
        visible = false;
      }
      const node = el();
      if (visible && node) text(node);
      apply();
      return visible;
    },

    get_state() {
      return { visible };
    },
  };
}
