/**
 * legacy-install.js —— 旧 perMachine 安装残留提示 + 清理控制器
 *
 * 背景：新版 NSIS 改成 currentUser（装到 %LOCALAPPDATA%），老用户更新一次后
 * 会自动切过去，但 Program Files 里的旧安装 + HKLM 卸载项会残留。自动清需要
 * 管理员权限（回到 UAC），所以由用户在横幅上点一次按钮，触发一次提权进程：
 *   - 文件还在 → 跑旧卸载程序
 *   - 只剩注册表 → 直接删 HKLM 子键（提权进程里做，不需要前端给命令字符串）
 *
 * 所有外部依赖（invoke / document / i18n / confirm）经 deps 注入，便于 node 真跑测试。
 */

/** 只有 Windows 且 Rust 检测到 HKLM 卸载项时才显示。 */
export function should_show_legacy_hint(result, platform) {
  return !!(platform === 'windows' && result === true);
}

export function create_legacy_install_controller(deps = {}) {
  const doc = deps.document || globalThis.document;
  let visible = false;
  // 在途的清理流程：双击/连点只允许一次确认框、一次提权进程（审计 F16）。
  let cleaning = null;

  function el(id) {
    return doc?.getElementById ? doc.getElementById(id) : null;
  }
  function banner() { return el('legacyInstallHint'); }
  function button() {
    const b = el('btnLegacyCleanup');
    return b && b !== banner() ? b : null;
  }

  /** translate(key, params) 是 i18n.format_translate 的口径；测试里传的是 (k, fb) => fb。 */
  function tr(key, fallback, params) {
    const fill = (s) => {
      let out = String(s);
      if (params) {
        for (const [k, v] of Object.entries(params)) out = out.replaceAll('{' + k + '}', String(v));
      }
      return out;
    };
    const t = deps.translate;
    if (typeof t !== 'function') return fill(fallback);
    try {
      const v = params === undefined ? t(key, fallback) : t(key, params);
      return fill(typeof v === 'string' && v && v !== key ? v : fallback);
    } catch (_) {
      return fill(fallback);
    }
  }

  function apply() {
    const node = banner();
    if (node) node.style.display = visible ? '' : 'none';
    const btn = button();
    if (btn) btn.style.display = visible ? '' : 'none';
  }

  function text(node) {
    const slot = node.querySelector?.('.sp-banner-text') || node;
    slot.textContent = tr('settings.legacyInstallHint',
      '检测到旧版本残留在 Program Files，可在「设置 → 应用」中手动卸载，避免占用磁盘空间。');
  }

  function bindButton(api) {
    const btn = button();
    if (!btn || typeof btn.addEventListener !== 'function' || btn._vpLegacyBound) return;
    btn._vpLegacyBound = true;
    btn.addEventListener('click', () => { void api.cleanup(); });
  }

  function describe(entries) {
    return entries.map(e => {
      const name = e.display_name || '(未知名称)';
      const version = e.display_version ? ' ' + e.display_version : '';
      const where = e.install_location ? ' @ ' + e.install_location : '';
      const action = e.has_files
        ? tr('settings.legacyCleanupRunUninstaller', '将运行其卸载程序')
        : tr('settings.legacyCleanupRegistryOnly', '仅注册表残留，将直接删除');
      return name + version + where + '（' + action + '）';
    }).join('\n');
  }

  function notify(msg) {
    if (typeof deps.notify === 'function') {
      try { deps.notify(msg); } catch (_) {}
      return;
    }
    // 没有 toast 通道时就地写回横幅：失败时横幅本来就留着，用户能看到原因。
    const node = banner();
    const slot = node?.querySelector?.('.sp-banner-text') || node;
    if (slot) slot.textContent = msg;
  }

  /** 清理流程本体（不重入）：由 api.cleanup 的在途闸保证同时只有一份在跑。 */
  async function cleanup_once(platform) {
    const entries = await api.inspect();
    if (!entries.length) {
      // 检测说有、列表却空了（例如用户刚在设置里手动卸掉）→ 重新判一次
      await api.check(platform);
      return false;
    }
    const list = describe(entries);
    const msg = tr('settings.legacyCleanupConfirm',
      '检测到以下旧版本残留：\n{list}\n\n清理需要管理员权限（会弹出 UAC）。清理过程中本应用可能被关闭。是否继续？',
      { list });
    const confirmFn = deps.confirm || ((m) => globalThis.confirm?.(m) === true);
    let approved = false;
    try { approved = await confirmFn(msg); } catch (_) { approved = false; }
    if (!approved) return false;

    try {
      const invoke = deps.invoke || window.__TAURI__?.core?.invoke;
      await invoke('legacy_cleanup_run');
    } catch (e) {
      const err = String(e);
      if (err.includes('UAC_CANCELLED')) {
        notify(tr('settings.legacyCleanupUacCancelled', '已取消权限确认，未做任何清理。'));
      } else {
        notify(tr('settings.legacyCleanupFailed', '清理失败：{error}', { error: err }));
      }
      return false;
    }
    await api.check(platform);
    return !visible;
  }

  const api = {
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
      const node = banner();
      if (visible && node) text(node);
      apply();
      return visible;
    },

    /** 读具体残留项，供确认框展示。失败返回空数组，不影响横幅。 */
    async inspect() {
      try {
        const invoke = deps.invoke || window.__TAURI__?.core?.invoke;
        const found = await invoke('update_list_legacy_installs');
        return Array.isArray(found) ? found : [];
      } catch (_) {
        return [];
      }
    },

    /**
     * 横幅按钮入口：确认 → 一次 UAC → 清理 → 重查 → 干净就隐藏横幅。
     * 用户取消 / UAC 拒绝 / 清理失败都保持原状，不抛给调用方。
     * @returns {Promise<boolean>} 是否清干净了
     */
    async cleanup(platform) {
      if (!visible) return false;
      // 双击/连点：复用第一次的流程，不能再弹一个确认框、再起一个提权进程。
      if (cleaning) return cleaning;
      const run = cleanup_once(platform);
      cleaning = run;
      try {
        return await run;
      } finally {
        // 成功 / 取消 / 失败都复位：下一次点击仍能重试。
        cleaning = null;
      }
    },

    get_state() {
      return { visible };
    },
  };

  bindButton(api);
  return api;
}
