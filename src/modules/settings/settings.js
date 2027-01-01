/**
 * ViewPDF 设置面板模块
 *
 * 面板标记由 modules/settings/settings-panel.js 导出（模板字符串）、样式位于同目录 settings.css，
 * 均由 main.js 的 settings_ensure_dom 在首次打开时懒加载注入（#settingsPanel）。
 * 本模块由 main.js 在首次打开设置面板时动态 import 并初始化。
 *
 * 功能分区：
 * - 弹窗工具：提示 / 确认
 * - 数据层：版本加载、设置读取与保存（invoke + settings-changed 事件）
 * - 主题：内置与用户主题卡片渲染、应用、删除
 * - 下拉框框架：portal 定位（window.settings_init_all_selects 供开发者选项复用）
 * - 各页绑定：语言 / Canvas / 文档阅读器 / 存储 / 关于 / 更新
 * - 极光背景动画、开发者选项入口
 */

import { checkForUpdate, startDownload, installDownload, onProgress, offProgress } from '../update/update.js';
import { THEME_MODES, TOOLBAR_POSITIONS } from '../../themes/theme.js';
import { create_legacy_install_controller } from '../update/legacy-install.js';
import { resolve_build_identity, on_build_identity_change } from '../build-identity.js';

let _init_promise = null;
let _open_update_page = null;
let _auto_unsub = null;   // 面板初始化失败重试时，先退订旧监听再重新订阅
// 自动更新档位的回显状态：设置与构建身份是两个异步来源，谁后到谁触发同步。
let _auto_update_mode = 'off';
let _build_prerelease = null; // null = 未知（按正式版展示；Rust 安装前仍会复核）

/**
 * 初始化设置面板（幂等：重复调用返回同一个 Promise，避免"正在初始化时
 * 被主页入口再调一次"导致 pageUpdate 的回调还没绑好）。
 * @returns {Promise<void>}
 */
export function init_settings_panel() {
    if (!_init_promise) {
        // 失败必须清掉 Promise，否则一次 i18n 加载失败会让本次会话里
        // 所有设置页打开（含主页更新入口跳转）永久 reject。
        _init_promise = initSettings().catch(err => {
            _init_promise = null;
            throw err;
        });
    }
    return _init_promise;
}

/** 主页「有可用更新」入口调用：打开设置并跳到更新页。 */
export async function settings_open_update_page() {
    await init_settings_panel();
    if (_open_update_page) _open_update_page();
}

async function initSettings() {
    await window.i18n?.init_start?.();

    // ==================== 模态框显示 / 隐藏 ====================
    // 原生 <dialog>.showModal() 是首选；旧版 WebView 没有时退回 sp-active class 切换。
    // 静态的 #modalOverlay / #restartModal 与运行时创建的确认框共用这一对函数。
    function settings_show_modal(el) {
        if (!el) return;
        if (typeof el.showModal === 'function' && !el.open) {
            try { el.showModal(); return; } catch (_) { /* 落到 class 切换 */ }
        }
        el.classList.add('sp-active');
    }
    function settings_hide_modal(el) {
        if (!el) return;
        if (typeof el.close === 'function' && el.open) {
            try { el.close(); return; } catch (_) { /* 落到 class 切换 */ }
        }
        el.classList.remove('sp-active');
    }

    // ==================== 自定义弹窗函数 ====================
    function settings_show_dialog(title, message, type = 'info') {
        const existing = document.getElementById('settingsDialog');
        if (existing) existing.remove();
        
        const dialog = document.createElement('div');
        dialog.id = 'settingsDialog';
        dialog.className = 'sp-settings-dialog-overlay';

        const icon = type === 'error' ? '❌' : type === 'success' ? '✅' : 'ℹ️';

        // 标题/消息来自 IPC 错误对象或用户主题名 —— 一律走 textContent，绝不拼进 HTML。
        const card = document.createElement('div');
        card.className = 'sp-settings-dialog';
        const iconEl = document.createElement('div');
        iconEl.className = 'sp-settings-dialog-icon';
        iconEl.textContent = icon;
        const titleEl = document.createElement('div');
        titleEl.className = 'sp-settings-dialog-title';
        titleEl.textContent = title == null ? '' : String(title);
        const messageEl = document.createElement('div');
        messageEl.className = 'sp-settings-dialog-message';
        messageEl.textContent = message == null ? '' : String(message);
        const closeBtn = document.createElement('button');
        closeBtn.className = 'sp-settings-dialog-btn';
        closeBtn.id = 'settingsDialogClose';
        closeBtn.type = 'button';
        closeBtn.textContent = window.i18n?.format_translate('common.confirm') || '确定';

        card.append(iconEl, titleEl, messageEl, closeBtn);
        dialog.appendChild(card);
        document.body.appendChild(dialog);

        closeBtn.addEventListener('click', () => dialog.remove());
        dialog.addEventListener('click', (e) => {
            if (e.target === dialog) dialog.remove();
        });
    }
    
    /**
     * 显示自定义确认弹窗（确定/取消）
     * @param {string} title - 标题
     * @param {string} message - 消息内容
     * @returns {Promise<boolean>} true=确认, false=取消
     */
    function settings_show_confirm(title, message) {
        return new Promise((resolve) => {
            // 只结算一次：替换旧弹窗与被正常点击都可能尝试 resolve。
            let settled = false;
            const settle = (result) => {
                if (settled) return;
                settled = true;
                resolve(result);
            };
            const existing = document.querySelector('.sp-modal-overlay.sp-confirm-dialog');
            if (existing) {
                // 旧弹窗的 await 必须先结算再移除，否则它会永远挂着
                // （同一个确认框再弹一次 = 上一个调用方被静默丢弃）。
                existing._vp_settle?.(false);
                existing.remove();
            }
            
            const overlay = document.createElement('dialog');
            overlay.className = 'sp-modal-overlay sp-confirm-dialog';
            overlay._vp_settle = settle;

            const card = document.createElement('div');
            card.className = 'sp-modal-dialog';
            const titleEl = document.createElement('div');
            titleEl.className = 'sp-modal-title';
            titleEl.textContent = title == null ? '' : String(title);
            const messageEl = document.createElement('div');
            messageEl.className = 'sp-modal-message';
            messageEl.textContent = message == null ? '' : String(message);
            const buttons = document.createElement('div');
            buttons.className = 'sp-modal-buttons';
            const cancelBtn = document.createElement('button');
            cancelBtn.className = 'sp-modal-btn sp-modal-btn-cancel';
            cancelBtn.id = 'confirmCancel';
            cancelBtn.type = 'button';
            cancelBtn.textContent = window.i18n?.format_translate('common.cancel') || '取消';
            const okBtn = document.createElement('button');
            okBtn.className = 'sp-modal-btn sp-modal-btn-confirm';
            okBtn.id = 'confirmOk';
            okBtn.type = 'button';
            okBtn.textContent = window.i18n?.format_translate('common.confirm') || '确认';
            buttons.append(cancelBtn, okBtn);
            card.append(titleEl, messageEl, buttons);
            overlay.appendChild(card);
            document.body.appendChild(overlay);
            settings_show_modal(overlay);

            const cleanup = (result) => {
                settle(result);
                settings_hide_modal(overlay);
                // 等关闭动画结束再移除节点；动画 API 缺失或卡住时最多等 2s。
                // resolve 的时机保持原样：同步返回，不跟动画走。
                const animated = overlay.querySelector('.sp-modal-dialog') || overlay;
                const finished = (animated && typeof animated.getAnimations === 'function')
                    ? animated.getAnimations().map(a => a.finished) : [];
                Promise.race([
                    Promise.allSettled(finished),
                    new Promise(r => setTimeout(r, 2000)),
                ]).then(() => overlay.remove());
            };

            okBtn.addEventListener('click', () => cleanup(true));
            cancelBtn.addEventListener('click', () => cleanup(false));
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) cleanup(false);
            });
        });
    }
    
    // ==================== 共享状态与常量 ====================
    // 最近一次从后端加载的设置快照（供各绑定回调读取）
    let _loadedSettings = {};
    const DEFAULT_PRESETS = [2, 5, 10, 15, 21];
    const DEFAULT_ERASER_PRESETS = [5, 15, 25, 38, 50];

    /**
     * 同步"默认粗细"指示点（画笔/橡皮擦）
     *
     * 当前值以 DRAW_CONFIG 为准（工具粗细的唯一运行期事实来源），设置快照只在
     * DRAW_CONFIG 尚未初始化时兜底；默认值/键名来自 main.js 的 TOOL_SIZE_SPEC，
     * 这里不再各写一份 5 / 15。
     * @param {string} group - 'pen' | 'eraser'
     */
    function settings_update_default_dots(group) {
        const spec = window.TOOL_SIZE_SPEC?.[group];
        if (!spec) return;
        const saved = window.DRAW_CONFIG?.[spec.key] ?? _loadedSettings[spec.key] ?? spec.default;
        document.querySelectorAll(`.sp-preset-default-dot[data-default="${group}"]`).forEach(dot => {
            const idx = parseInt(dot.dataset.index);
            const input = document.getElementById((group === 'pen' ? 'penPreset' : 'eraserPreset') + idx);
            const val = input ? parseInt(input.value) : 0;
            dot.classList.toggle('sp-active', val === saved);
        });
    }

    /**
     * 工具粗细变化后回写设置面板（由 main.js 的 main_refresh_tool_size_ui 调用）。
     * 面板未打开时 DOM 查询为空，安全。
     */
    function settings_sync_tool_size(group, size) {
        const spec = window.TOOL_SIZE_SPEC?.[group];
        if (spec) _loadedSettings = { ..._loadedSettings, [spec.key]: size };
        settings_update_default_dots(group);
    }
    window.settings_sync_tool_size = settings_sync_tool_size;

    // ==================== DOM 元素引用 ====================
    const auroraBg = document.getElementById('auroraBg');
    
    // ==================== 构建身份 / 版本信息  ====================
    /**
     * 加载构建身份：版本号、预发布横幅、版权年份。
     *
     * 用 `resolve_build_identity()` 而不是 `app_fetch_version`：后者只返回
     * `CARGO_PKG_VERSION`，而预发布 tag（`v0.3.0-Bata2`）与正式版 tag
     * （`v0.3.0`）的 Cargo 版本**都是 `0.3.0`** —— 分不出通道。只有 build.rs
     * 编译期注入的 tag 才是事实来源。走 `resolve_build_identity` 同时让开发期
     * 覆盖（ViewPDFDev）能预览这套显示，而不必改 Cargo 版本重新打包。
     *
     * 「版本」那栏的显示规则：**预发布构建显示 tag 原文**（`v0.3.0-Bata2`），
     * 正式版仍显示 Cargo 版本（`0.3.0`）。这样对正式版用户完全无变化 ——
     * 不能无条件显示 tag，否则所有正式版用户的版本号会凭空多出个 `v` 前缀。
     *
     * 版本号与横幅共用这一次 IPC：两者问的是同一个问题，拆成两次调用只会
     * 多一轮 IPC，还留下「两处可能读到不同结果」的空间。
     */
    async function settings_load_version() {
        const copyrightYear = document.getElementById('copyrightYear');
        if (copyrightYear) {
            copyrightYear.textContent = new Date().getFullYear();
        }

        const banner = document.getElementById('prereleaseBanner');
        const versionNumber = document.getElementById('versionNumber');
        if (!window.__TAURI__) return;

        try {
            const { invoke } = window.__TAURI__.core;
            const info = await resolve_build_identity(invoke);
            const v = info?.version || '';
            if (versionNumber) {
                versionNumber.textContent = info?.prerelease ? (info.tag || v) : v;
            }
            // 「完全自动」档位只在正式版构建上出现；预发布构建按「检查并下载」回显。
            _build_prerelease = info?.prerelease === true;
            settings_sync_auto_update_mode();

            if (banner) {
                if (info?.prerelease) {
                    const tagEl = document.getElementById('prereleaseBannerTag');
                    if (tagEl) tagEl.textContent = info.tag || '';
                    banner.style.display = '';
                } else {
                    banner.style.display = 'none';
                }
            }
        } catch (error) {
            // 查不到构建身份：横幅必须隐藏 —— 正式版用户看到「预发布版」比看不到
            // 更糟。版本号保持模板里的占位符，也不要拿空串把「版本」清空。
            console.warn('获取构建身份失败:', error);
            if (banner) banner.style.display = 'none';
        }
    }

    /**
     * 回显自动更新档位。设置与构建身份异步到达，两边各调用一次。
     *
     * 预发布构建不提供「完全自动」：选项隐藏，已保存的 install 按 download
     * 回显（实际安装也会被 Rust 拒绝）。这里只改显示，不改写配置。
     */
    function settings_sync_auto_update_mode() {
        const selected = document.getElementById('autoUpdateModeSelected');
        const options = document.getElementById('autoUpdateModeOptions');
        if (!selected || !options) return;
        const stable = _build_prerelease !== true;
        const installOption = document.getElementById('autoUpdateInstallOption');
        if (installOption) installOption.style.display = stable ? '' : 'none';
        const effective = (_auto_update_mode === 'install' && !stable) ? 'download' : _auto_update_mode;
        options.querySelectorAll('.sp-select-option').forEach(opt => {
            const on = opt.dataset.value === effective;
            opt.classList.toggle('sp-selected', on);
            opt.setAttribute('aria-selected', on ? 'true' : 'false');
            if (on) selected.textContent = opt.textContent;
        });
    }

    // ==================== 设置加载 ====================
    /**
     * 按设置快照回显更新通道下拉框。
     * 选中文案是动态值，不能挂 data-i18n：render_page_texts 会把它拍回静态
     * 「正式版」，让用户误以为通道改动没保存。统一由本函数 + 语言切换时的
     * settings_refresh_dynamic_labels 刷新。
     */
    function _render_update_channel() {
        const selected = document.getElementById('updateChannelSelected');
        const options = document.getElementById('updateChannelOptions');
        if (!selected || !options) return;
        const saved = _loadedSettings?.updateChannel === 'prerelease' ? 'prerelease' : 'stable';
        options.querySelectorAll('.sp-select-option').forEach(opt => {
            const on = opt.dataset.value === saved;
            opt.classList.toggle('sp-selected', on);
            opt.setAttribute('aria-selected', on ? 'true' : 'false');
            if (on) selected.textContent = opt.textContent;
        });
    }

    /**
     * 从后端加载设置并更新UI
     */
    async function settings_load_all() {
        if (window.__TAURI__) {
            try {
                const { invoke } = window.__TAURI__.core;
                const result = await invoke('settings_fetch_all');
                const settings = (result && typeof result === 'object' && result.settings)
                    ? result.settings : {};
                _loadedSettings = settings;
                _render_update_channel();

                const selectSelected = document.getElementById('selectSelected');
                const languageOptions = document.querySelectorAll('#selectOptions .sp-select-option');
                
                if (settings.language && selectSelected) {
                    languageOptions.forEach(option => {
                        if (option.dataset.value === settings.language) {
                            selectSelected.textContent = option.textContent;
                            option.classList.add('sp-selected');
                        } else {
                            option.classList.remove('sp-selected');
                        }
                    });
                }
                
                const dprLimitSelected = document.getElementById('dprLimitSelected');
                const dprLimitOptionsContainer = document.getElementById('dprLimitOptions');

                if (dprLimitSelected && dprLimitOptionsContainer) {
                    const savedDprLimit = settings.dprLimit !== undefined ? settings.dprLimit : 2;
                    const dprLimitOptions = dprLimitOptionsContainer.querySelectorAll('.sp-select-option');
                    dprLimitOptions.forEach(option => {
                        if (parseFloat(option.dataset.value) === savedDprLimit) {
                            dprLimitSelected.textContent = option.textContent;
                            option.classList.add('sp-selected');
                        } else {
                            option.classList.remove('sp-selected');
                        }
                    });
                }

                const overlayDprSelected = document.getElementById('overlayDprSelected');
                const overlayDprOptionsContainer = document.getElementById('overlayDprOptions');
                if (overlayDprSelected && overlayDprOptionsContainer) {
                    const savedOverlayDpr = settings.overlayDpr !== undefined ? settings.overlayDpr : 0;
                    const overlayDprOptions = overlayDprOptionsContainer.querySelectorAll('.sp-select-option');
                    overlayDprOptions.forEach(option => {
                        if (parseFloat(option.dataset.value) === savedOverlayDpr) {
                            overlayDprSelected.textContent = option.textContent;
                            option.classList.add('sp-selected');
                        } else {
                            option.classList.remove('sp-selected');
                        }
                    });
                }

                const dynamicDprEnabled = settings.dynamicDprEnabled !== undefined ? settings.dynamicDprEnabled : true;
                const dprToggle = document.getElementById('dynamicDprToggle');
                if (dprToggle) {
                    dprToggle.checked = dynamicDprEnabled;
                }

                // 惯性移动开关：仅单指拖拽松手后触发惯性滑行（双指手势由 gesture 模块跳过）
                const momentumEnabled = settings.momentumEnabled !== undefined ? settings.momentumEnabled : true;
                const momentumToggle = document.getElementById('momentumToggle');
                if (momentumToggle) {
                    momentumToggle.checked = momentumEnabled;
                    if (window.DRAW_CONFIG) window.DRAW_CONFIG.momentumEnabled = momentumEnabled;
                }

                // 批注模式两指缩放惯性（可选功能，默认关；移动模式双指始终无惯性）
                const pinchMomentumEnabled = settings.pinchMomentumEnabled === true;
                const pinchMomentumToggle = document.getElementById('pinchMomentumToggle');
                if (pinchMomentumToggle) {
                    pinchMomentumToggle.checked = pinchMomentumEnabled;
                    if (window.DRAW_CONFIG) window.DRAW_CONFIG.pinchMomentumEnabled = pinchMomentumEnabled;
                }

                // 惯性速率：4 档对应不同阻力（映射在 motion.js 的 DR_MOMENTUM_FRICTION）
                const momentumLevel = settings.momentumLevel || 'normal';
                if (window.DRAW_CONFIG) window.DRAW_CONFIG.momentumLevel = momentumLevel;
                const momentumLevelSelected = document.getElementById('momentumLevelSelected');
                const momentumLevelOptions = document.getElementById('momentumLevelOptions');
                if (momentumLevelSelected && momentumLevelOptions) {
                    momentumLevelOptions.querySelectorAll('.sp-select-option').forEach(opt => {
                        const on = opt.dataset.value === momentumLevel;
                        opt.classList.toggle('sp-selected', on);
                        opt.setAttribute('aria-selected', on ? 'true' : 'false');
                        if (on) momentumLevelSelected.textContent = opt.textContent;
                    });
                }

                const sidebarThumbHighResToggle = document.getElementById('sidebarThumbHighResToggle');
                if (sidebarThumbHighResToggle) {
                    sidebarThumbHighResToggle.checked = settings.sidebarThumbHighRes === true;
                }

                const dprRangeItem = document.getElementById('dprRangeItem');
                if (dprRangeItem) {
                    dprRangeItem.style.display = dynamicDprEnabled ? '' : 'none';
                }
                const dprLimitItem = document.getElementById('dprLimitItem');
                if (dprLimitItem) {
                    dprLimitItem.style.display = dynamicDprEnabled ? 'none' : '';
                }

                function settings_load_dpr_select(id, key, defaultVal) {
                    const selSelected = document.getElementById(id.replace('Select', 'Selected'));
                    const selOptions = document.getElementById(id.replace('Select', 'Options'));
                    if (selSelected && selOptions) {
                        const saved = settings[key] !== undefined ? parseFloat(settings[key]) : defaultVal;
                        selOptions.querySelectorAll('.sp-select-option').forEach(opt => {
                            if (parseFloat(opt.dataset.value) === saved) {
                                selSelected.textContent = opt.textContent;
                                opt.classList.add('sp-selected');
                            } else {
                                opt.classList.remove('sp-selected');
                            }
                        });
                    }
                }

                settings_load_dpr_select('dprMinSelect', 'dprMin', 1);
                settings_load_dpr_select('dprMaxSelect', 'dprMax', 4);

                const DEFAULT_COLORS = [
                    '#ef4444', '#f97316', '#eab308', '#22c55e', '#06b6d4',
                    '#3b82f6', '#6366f1', '#a855f7', '#ec4899', '#f43f5e',
                    '#14b8a6', '#64748b', '#1e293b', '#000000', '#ffffff'
                ];
                const savedColors = settings.penColors || DEFAULT_COLORS;
                
                // 颜色格式转换函数
                function settings_calc_color_to_hex(color) {
                    if (typeof color === 'string') {
                        return color;
                    }
                    if (typeof color === 'object' && color.r !== undefined) {
                        return settings_calc_rgb_to_hex(color.r, color.g, color.b);
                    }
                    return '#000000';
                }
                
                for (let i = 1; i <= 15; i++) {
                    const colorBtn = document.querySelector(`.sp-color-edit-item[data-index="${i - 1}"] .sp-color-edit-btn`);
                    if (colorBtn) {
                        const color = savedColors[i - 1] || DEFAULT_COLORS[i - 1];
                        const hexColor = settings_calc_color_to_hex(color);
                        colorBtn.style.backgroundColor = hexColor;
                        colorBtn.dataset.color = hexColor;
                    }
                }
                
                const savedPresets = settings.penSizePresets || DEFAULT_PRESETS;
                for (let i = 0; i < 5; i++) {
                    const input = document.getElementById('penPreset' + i);
                    if (input) {
                        input.value = savedPresets[i] !== undefined ? savedPresets[i] : DEFAULT_PRESETS[i];
                    }
                }

                const savedEraserPresets = settings.eraserSizePresets || DEFAULT_ERASER_PRESETS;
                for (let i = 0; i < 5; i++) {
                    const input = document.getElementById('eraserPreset' + i);
                    if (input) {
                        input.value = savedEraserPresets[i] !== undefined ? savedEraserPresets[i] : DEFAULT_ERASER_PRESETS[i];
                    }
                }

                settings_update_default_dots('pen');
                settings_update_default_dots('eraser');

                // 恢复上次文档状态：笔迹保存为三选一（保存/不保存/每次关闭时询问），
                // 浏览记录（页码/缩放/位置）为纯开关、不参与弹窗询问。
                // 旧键迁移链：restoreStrokesMode → restoreSaveStrokes/restoreAskOnClose
                // → restoreLastDoc，逐级回退，保证升级后行为与旧版一致
                {
                    const legacyRestore = settings.restoreLastDoc !== false;
                    let strokesMode;
                    if (settings.restoreStrokesMode !== undefined) {
                        strokesMode = settings.restoreStrokesMode;
                    } else if (settings.restoreSaveStrokes !== undefined) {
                        strokesMode = settings.restoreSaveStrokes ? 'save' : 'discard';
                    } else if (settings.restoreAskOnClose === true) {
                        strokesMode = 'ask';
                    } else {
                        strokesMode = legacyRestore ? 'save' : 'discard';
                    }
                    const savePreview = settings.restoreSavePreview !== undefined
                        ? settings.restoreSavePreview : legacyRestore;
                    const restoreStrokesSelected = document.getElementById('restoreStrokesSelected');
                    const restoreStrokesOptions = document.getElementById('restoreStrokesOptions');
                    if (restoreStrokesSelected && restoreStrokesOptions) {
                        restoreStrokesOptions.querySelectorAll('.sp-select-option').forEach(option => {
                            if (option.dataset.value === strokesMode) {
                                restoreStrokesSelected.textContent = option.textContent;
                                option.classList.add('sp-selected');
                            } else {
                                option.classList.remove('sp-selected');
                            }
                        });
                    }
                    const restorePreviewToggle = document.getElementById('restoreSavePreviewToggle');
                    if (restorePreviewToggle) restorePreviewToggle.checked = savePreview;
                    // 全局标志：启动恢复门控与退出保存流程都读这里
                    // （设置面板可能从未打开，init.js 会先算一份同结构的默认值）
                    window.__restoreFlags = { strokesMode, preview: savePreview };
                }

                const frameRateModeGroup = document.getElementById('frameRateModeGroup');
                if (frameRateModeGroup) {
                    const mode = settings.frameRateMode || 'high';
                    frameRateModeGroup.dataset.active = mode;
                    const buttons = frameRateModeGroup.querySelectorAll('.sp-option-btn');
                    buttons.forEach(btn => {
                        btn.classList.toggle('sp-active', btn.dataset.value === mode);
                    });
                    if (window.batchDrawManager) {
                        window.batchDrawManager.batch_draw_update_frame_rate(mode);
                    }
                }
                
                // 真实笔感：独立开关，开启时接管钢笔效果（旧选择保留）。
                const penRealFeelToggle = document.getElementById('penRealFeelToggle');
                if (penRealFeelToggle) {
                    const on = settings.penRealFeelEnabled === true;
                    penRealFeelToggle.checked = on;
                    if (window.DRAW_CONFIG) window.DRAW_CONFIG.penRealFeelEnabled = on;
                }

                const penEffectModeGroup = document.getElementById('penEffectModeGroup');
                if (penEffectModeGroup) {
                    const mode = settings.penEffectMode || 'full';
                    penEffectModeGroup.dataset.active = mode;
                    const buttons = penEffectModeGroup.querySelectorAll('.sp-option-btn');
                    buttons.forEach(btn => {
                        btn.classList.toggle('sp-active', btn.dataset.value === mode);
                    });
                    if (window.DRAW_CONFIG) {
                        window.DRAW_CONFIG.penEffectMode = mode;
                        // 切模式＝换渲染分支，必须作废旧几何缓存。
                        // （此前写 window.realPenManager，而该全局从未被赋值 → 静默空操作）
                        window.main_invalidate_stroke_geometry_caches?.();
                    }
                }

                const docReaderZoomGroup = document.getElementById('docReaderZoomGroup');
                if (docReaderZoomGroup) {
                    const zoom = settings.docReaderDefaultZoom || 'fitWidth';
                    docReaderZoomGroup.dataset.active = zoom;
                    const buttons = docReaderZoomGroup.querySelectorAll('.sp-option-btn');
                    buttons.forEach(btn => {
                        btn.classList.toggle('sp-active', btn.dataset.value === zoom);
                    });
                }

                // 渲染性能档位。回显的是**运行时实际生效**的值而非仅 config：
                // 非法/缺失的存档值会被 apply_perf_tier 兜到 balanced，UI 若显示
                // 存档原值会与真实行为不符（正是 frameRateMode 那类问题的翻版）。
                const perfTierGroup = document.getElementById('renderPerfTierGroup');
                if (perfTierGroup) {
                    const live = window.documentReaderManager?.render_perf_tier
                        || settings.renderPerfTier
                        || 'balanced';
                    perfTierGroup.dataset.active = live;
                    perfTierGroup.querySelectorAll('.sp-option-btn').forEach(btn => {
                        btn.classList.toggle('sp-active', btn.dataset.value === live);
                    });
                    const hint = document.getElementById('renderPerfTierHint');
                    if (hint) {
                        const k = { low: 'renderPerfTierHintLow', balanced: 'renderPerfTierHintBalanced', high: 'renderPerfTierHintHigh' }[live];
                        const txt = k ? window.i18n?.format_translate('settings.' + k) : '';
                        if (txt) hint.textContent = txt;
                    }
                }

                // 聚合纹理预算上限（MB）：回显存档值，缺省 1024。
                const texBudgetSelected = document.getElementById('gpuTextureBudgetSelected');
                const texBudgetOptions = document.getElementById('gpuTextureBudgetOptions');
                if (texBudgetSelected && texBudgetOptions) {
                    const saved = String(Number(settings.gpuTextureBudgetMB) || 1024);
                    texBudgetOptions.querySelectorAll('.sp-select-option').forEach(opt => {
                        const on = opt.dataset.value === saved;
                        opt.classList.toggle('sp-selected', on);
                        opt.setAttribute('aria-selected', on ? 'true' : 'false');
                        if (on) texBudgetSelected.textContent = opt.textContent;
                    });
                }

                // 外观设置 — 深浅色 / 强调色 / 工具栏位置（写 <html> 属性，立即生效）
                if (window.ThemeManager?.theme_apply_settings) {
                    window.ThemeManager.theme_apply_settings(settings);
                }
                _reflect_appearance_settings(settings);
                
                const defaultRotationSelected = document.getElementById('defaultRotationSelected');
                const defaultRotationOptionsContainer = document.getElementById('defaultRotationOptions');
                if (defaultRotationSelected && defaultRotationOptionsContainer) {
                    const savedRotation = settings.defaultRotation || 0;
                    const rotationOptions = defaultRotationOptionsContainer.querySelectorAll('.sp-select-option');
                    rotationOptions.forEach(option => {
                        if (parseInt(option.dataset.value) === savedRotation) {
                            defaultRotationSelected.textContent = option.textContent;
                            option.classList.add('sp-selected');
                        } else {
                            option.classList.remove('sp-selected');
                        }
                    });
                }
                
                const autoClearCacheDays = settings.autoClearCacheDays ?? 15;
                const autoClearCacheSelected = document.getElementById('autoClearCacheSelected');
                const autoClearCacheOptions = document.getElementById('autoClearCacheOptions');
                if (autoClearCacheSelected && autoClearCacheOptions) {
                    const options = autoClearCacheOptions.querySelectorAll('.sp-select-option');
                    options.forEach(opt => {
                        if (parseInt(opt.dataset.value) === autoClearCacheDays) {
                            autoClearCacheSelected.textContent = opt.textContent;
                        }
                    });
                }
                
                const wordCacheClearDays = settings.wordCacheClearDays ?? 30;
                const autoClearWordCacheSelected = document.getElementById('autoClearWordCacheSelected');
                const autoClearWordCacheOptions = document.getElementById('autoClearWordCacheOptions');
                if (autoClearWordCacheSelected && autoClearWordCacheOptions) {
                    const options = autoClearWordCacheOptions.querySelectorAll('.sp-select-option');
                    options.forEach(opt => {
                        if (parseInt(opt.dataset.value) === wordCacheClearDays) {
                            autoClearWordCacheSelected.textContent = opt.textContent;
                        }
                    });
                }

                const blackboardEnabled = settings.blackboardEnabled !== false;
                const blackboardToggle = document.getElementById('blackboardEnabledToggle');
                if (blackboardToggle) {
                    blackboardToggle.checked = blackboardEnabled;
                }

                // 默认关闭：只有显式开启过（=== true）才回显为开。
                // 与 telemetry-api.js 的默认判据需保持一致；该文件由遥测 agent 负责。
                const telemetryEnabled = settings.telemetryEnabled === true;
                const telemetryToggle = document.getElementById('telemetryToggle');
                if (telemetryToggle) {
                    telemetryToggle.checked = telemetryEnabled;
                }

                // 自动更新档位：off / check / download / install（默认关闭）。
                // 选项文本由 i18n 负责，这里只同步选中态。
                _auto_update_mode = ['off', 'check', 'download', 'install'].includes(settings.autoUpdateMode)
                    ? settings.autoUpdateMode : 'off';
                settings_sync_auto_update_mode();

                // 复杂文字兼容模式：只有显式开启过（=== true）才回显为开。
                const systemFontFallbackToggle = document.getElementById('systemFontFallbackToggle');
                if (systemFontFallbackToggle) {
                    systemFontFallbackToggle.checked = settings.systemFontFallback === true;
                }

                // 实验性纯文字直排：默认关闭，只有显式 true 才回显为开。
                const experimentalTextLayerToggle = document.getElementById('experimentalTextLayerToggle');
                if (experimentalTextLayerToggle) {
                    experimentalTextLayerToggle.checked = settings.experimentalTextLayer === true;
                }

                // 高内存模式：默认关闭，只有显式开启才回显为开
                const highMemoryModeToggle = document.getElementById('highMemoryModeToggle');
                if (highMemoryModeToggle) {
                    highMemoryModeToggle.checked = settings.highMemoryMode === true;
                }

                // 极低配置模式：默认关闭，只有显式开启才回显为开
                const extremeLowSpecModeToggle = document.getElementById('extremeLowSpecModeToggle');
                if (extremeLowSpecModeToggle) {
                    extremeLowSpecModeToggle.checked = settings.extremeLowSpecMode === true;
                }

                const macosTitleBarToggle = document.getElementById('macosTitleBarToggle');
                if (macosTitleBarToggle) {
                    macosTitleBarToggle.checked = settings.macosTitleBar !== false;
                }

                const toolbarTextToggle = document.getElementById('toolbarTextToggle');
                if (toolbarTextToggle) {
                    toolbarTextToggle.checked = settings.showToolbarText === true;
                }
                const moveCursorIconToggle = document.getElementById('moveCursorIconToggle');
                if (moveCursorIconToggle) {
                    moveCursorIconToggle.checked = settings.moveCursorIcon === true;
                }
                // 与 Rust 的 config_fetch_default 同向：缺省即显示。
                // 写成 === true 的话老配置（没有这个键）会把按钮藏掉，
                // 而用户从没碰过这个开关。
                const fullscreenButtonToggle = document.getElementById('fullscreenButtonToggle');
                if (fullscreenButtonToggle) {
                    fullscreenButtonToggle.checked = settings.showFullscreenButton !== false;
                }


                // 文档关联状态检测（功能检测）
                async function checkAssociation(ext, statusElId) {
                    const statusEl = document.getElementById(statusElId);
                    if (!statusEl || !window.__TAURI__) return;
                    try {
                        const { invoke } = window.__TAURI__.core;
                        const cmd = ext === 'pdf' ? 'filetype_validate_pdf_default' : 'filetype_validate_word_default';
                        const ok = await invoke(cmd);
                        statusEl.textContent = ok ? '✓' : '✗';
                        statusEl.className = 'sp-association-status ' + (ok ? 'sp-associated' : 'sp-not-associated');
                        statusEl.title = ok
                            ? (window.i18n?.format_translate('settings.defaultSet') || '已设为默认')
                            : (window.i18n?.format_translate('settings.defaultNotSet') || '未关联');
                    } catch (_) {
                        statusEl.textContent = '✗';
                        statusEl.className = 'sp-association-status sp-not-associated';
                    }
                }
                checkAssociation('pdf', 'pdfDefaultStatus');
                checkAssociation('word', 'wordDefaultStatus');
                
                return settings;
            } catch (error) {
                console.error('加载设置失败:', error);
                return {};
            }
        }
        return {};
    }
    
    async function settings_save_all_local(settings) {
        // 写盘原语只有一份，住在常驻的 main.js（工具栏改粗细时本模块可能还没加载）。
        if (typeof window.main_save_settings_patch !== 'function') {
            console.error('设置写盘入口未初始化');
            return false;
        }
        const saved = await window.main_save_settings_patch(settings);
        if (saved) {
            // 同步内存快照：默认粗细指示点、更新通道回显等都把它当「当前值」读。
            // 只写盘不更新快照的话，切完通道再进更新页会被旧值弹回去。
            _loadedSettings = { ..._loadedSettings, ...settings };
            _render_update_channel();
        }
        return saved;
    }
    // 工具粗细的持久化入口在 main.js；它优先复用这里的保存函数（面板已加载时），
    // 所以必须挂到全局，否则工具栏改粗细会走另一条没有快照更新的路径。
    window.settings_save_all_local = settings_save_all_local;

    // 横幅与版本号共用这一次构建身份查询，见 settings_load_version 的注释。
    settings_load_version();
    // 开发期覆盖（ViewPDFDev.setVersion）后就地刷新，不必重开设置面板。
    // 面板未打开时元素不存在，settings_load_version 会安全地什么都不做。
    on_build_identity_change(() => settings_load_version());
    settings_load_all().then(settings => {
        if (settings.developerMode) {
            developer_options_activate();
        }
    });
    
    // 统一接管所有自定义下拉框的展开/关闭（stopPropagation 防止事件冲突）
    function settings_init_all_selects() {
        function closeOneSelect(s) {
            s.classList.remove('sp-open');
            const selEl = s.querySelector('.sp-select-selected');
            if (selEl) selEl.setAttribute('aria-expanded', 'false');
            const opts = document.querySelector('body > .sp-select-options[data-owner="' + s.dataset.selectId + '"]');
            if (opts) {
                opts.style.opacity = '0';
                opts.style.visibility = 'hidden';
                setTimeout(() => {
                    if (!s.classList.contains('sp-open')) {
                        s.appendChild(opts);
                        opts.classList.remove('sp-up');
                        opts.style.position = '';
                        opts.style.left = '';
                        opts.style.top = '';
                        opts.style.bottom = '';
                        opts.style.minWidth = '';
                        opts.style.maxHeight = '';
                        opts.style.overflowY = '';
                        opts.style.transform = '';
                    }
                }, 200);
            }
        }
        function closeAllSelects() {
            document.querySelectorAll('.sp-custom-select.sp-open').forEach(s => closeOneSelect(s));
        }
        // 元素用 dataset 去重，document 级监听也必须去重：开发者选项页会再调
        // 一次本函数，旧写法每调一次就多一个永久监听，点一下空白就重复执行。
        if (!settings_init_all_selects._docClickBound) {
            settings_init_all_selects._docClickBound = true;
            document.addEventListener('click', closeAllSelects);
        }
        // 下拉是 portal 到 body + fixed 定位：页面一滚就与触发项脱节，直接收起。
        // scroll 不冒泡，必须在捕获阶段监听；选项列表自身可滚动（max-height +
        // overflowY:auto），那一种滚动要放过，否则列表一长就滚不动。
        if (!settings_init_all_selects._scrollBound) {
            settings_init_all_selects._scrollBound = true;
            document.addEventListener('scroll', (e) => {
                const t = e.target;
                if (t && t.nodeType === 1 && t.closest?.('.sp-select-options')) return;
                closeAllSelects();
            }, true);
        }
        let selectId = 0;
        document.querySelectorAll('.sp-custom-select').forEach(select => {
            const selected = select.querySelector('.sp-select-selected');
            if (!selected || select.dataset.selectInitialized) return;
            select.dataset.selectInitialized = 'true';
            const id = 'sel_' + (selectId++);
            select.dataset.selectId = id;
            const opts = select.querySelector('.sp-select-options');
            if (opts) opts.dataset.owner = id;
            selected.addEventListener('click', (e) => {
                e.stopPropagation();
                document.querySelectorAll('.sp-custom-select.sp-open').forEach(s => {
                    if (s !== select) closeOneSelect(s);
                });
                const isOpen = select.classList.toggle('sp-open');
                selected.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
                if (opts) {
                    if (isOpen) {
                        // 先读几何，再写样式：写完再读 rect 就是一次强制同步布局。
                        let rect = selected.getBoundingClientRect();
                        if (opts.parentNode !== document.body) {
                            document.body.appendChild(opts);
                        }
                        opts.style.visibility = 'hidden';
                        opts.style.opacity = '1';
                        // 读 scrollHeight 本身就会强制布局，不需要再 void offsetHeight 一次。
                        const needed = opts.scrollHeight || 180;
                        // 设置页里永不向上展开：窗口最小高 600px，先把触发项滚到
                        // 视口中部再展开，下方一定够用。上翻会盖住上面的设置项，
                        // 而页面下方本来就有大片空白。其他位置沿用旧的方向判断。
                        const inPanel = !!select.closest?.('#settingsPanel');
                        // 滚动后位置会变，下面的 rect 必须重读。
                        if (inPanel && window.innerHeight - rect.bottom < needed) {
                            selected.scrollIntoView?.({ block: 'center' });
                            rect = selected.getBoundingClientRect();
                        }
                        const spaceBelow = window.innerHeight - rect.bottom;
                        const spaceAbove = rect.top;
                        const showUp = !inPanel && spaceBelow < needed && spaceAbove > spaceBelow;
                        opts.classList.toggle('sp-up', showUp);
                        opts.style.position = 'fixed';
                        opts.style.left = rect.left + 'px';
                        // 可用空间封顶：不设 max-height 时列表会伸出窗口被裁掉
                        opts.style.maxHeight = Math.max(96, (showUp ? spaceAbove : spaceBelow) - 8) + 'px';
                        opts.style.overflowY = 'auto';
                        if (showUp) {
                            opts.style.top = '';
                            opts.style.bottom = (window.innerHeight - rect.top + 4) + 'px';
                        } else {
                            opts.style.top = (rect.bottom + 4) + 'px';
                            opts.style.bottom = '';
                        }
                        opts.style.minWidth = rect.width + 'px';
                        opts.style.opacity = '1';
                        opts.style.visibility = 'visible';
                        opts.style.transform = 'translateY(0)';
                    } else {
                        if (opts.parentNode !== select) {
                            select.appendChild(opts);
                        }
                        opts.classList.remove('sp-up');
                        opts.style.position = '';
                        opts.style.left = '';
                        opts.style.top = '';
                        opts.style.bottom = '';
                        opts.style.minWidth = '';
                        opts.style.maxHeight = '';
                        opts.style.overflowY = '';
                        opts.style.opacity = '';
                        opts.style.visibility = '';
                        opts.style.transform = '';
                    }
                }
            });
        });

        // 完整 combobox 语义 + 键盘操作（ARIA 1.2 pattern）。
        // 这些下拉框用了 portal + 动态 i18n，且 window.settings_init_all_selects
        // 还被开发者选项复用，所以原地增强而不是换成原生 <select>。
        document.querySelectorAll('.sp-custom-select').forEach(select => {
            if (select.dataset.comboboxReady) return;
            const selected = select.querySelector('.sp-select-selected');
            const opts = select.querySelector('.sp-select-options');
            if (!selected || !opts) return;
            select.dataset.comboboxReady = 'true';

            const optsId = opts.id || ((select.id || 'sel') + 'Options');
            if (!opts.id) opts.id = optsId;
            selected.setAttribute('role', 'combobox');
            selected.setAttribute('tabindex', '0');
            selected.setAttribute('aria-haspopup', 'listbox');
            selected.setAttribute('aria-controls', optsId);
            selected.setAttribute('aria-expanded', 'false');
            opts.setAttribute('role', 'listbox');

            const label = select.closest('.sp-setting-item')?.querySelector('.sp-setting-label');
            if (label) {
                if (!label.id) label.id = (select.id || optsId) + 'Label';
                selected.setAttribute('aria-labelledby', label.id);
                opts.setAttribute('aria-labelledby', label.id);
            }

            const options = Array.from(opts.querySelectorAll('.sp-select-option'));
            options.forEach((opt, i) => {
                opt.id = optsId + '-opt-' + i;
                opt.setAttribute('role', 'option');
                opt.setAttribute('aria-selected', opt.classList.contains('sp-selected') ? 'true' : 'false');
            });
            const syncSelected = () => options.forEach(opt =>
                opt.setAttribute('aria-selected', opt.classList.contains('sp-selected') ? 'true' : 'false'));
            opts.addEventListener('click', () => queueMicrotask(syncSelected));

            const selectedIndex = () => {
                const i = options.findIndex(o => o.classList.contains('sp-selected'));
                return i >= 0 ? i : 0;
            };
            const setActive = (i) => {
                const opt = options[i];
                if (!opt) return;
                selected.setAttribute('aria-activedescendant', opt.id);
                opt.scrollIntoView?.({ block: 'nearest' });
            };
            const open = () => {
                if (select.classList.contains('sp-open')) return;
                selected.click();
                setActive(selectedIndex());
            };
            const close = () => {
                if (!select.classList.contains('sp-open')) return;
                selected.click();
                selected.removeAttribute('aria-activedescendant');
            };

            selected.addEventListener('keydown', (e) => {
                const isOpen = select.classList.contains('sp-open');
                switch (e.key) {
                    case 'ArrowDown':
                    case 'ArrowUp':
                        e.preventDefault();
                        if (!isOpen) { open(); break; }
                        {
                            const dir = e.key === 'ArrowDown' ? 1 : -1;
                            const cur = parseInt(selected.dataset.activeIndex ?? selectedIndex(), 10);
                            const next = (cur + dir + options.length) % options.length;
                            selected.dataset.activeIndex = next;
                            setActive(next);
                        }
                        break;
                    case 'Home':
                    case 'End':
                        e.preventDefault();
                        if (!isOpen) open();
                        {
                            const next = e.key === 'Home' ? 0 : options.length - 1;
                            selected.dataset.activeIndex = next;
                            setActive(next);
                        }
                        break;
                    case 'Enter':
                    case ' ':
                        e.preventDefault();
                        if (!isOpen) open();
                        else {
                            const i = parseInt(selected.dataset.activeIndex ?? selectedIndex(), 10);
                            options[i]?.click();
                            close();
                        }
                        break;
                    case 'Escape':
                        if (isOpen) { e.preventDefault(); close(); }
                        break;
                    case 'Tab':
                        if (isOpen) close();
                        break;
                    default:
                        break;
                }
            });

            selected.addEventListener('blur', () => {
                setTimeout(() => {
                    const active = document.activeElement;
                    if (select.classList.contains('sp-open') && !select.contains(active) && !opts.contains(active)) {
                        close();
                    }
                }, 0);
            });
        });
    }
    window.settings_init_all_selects = settings_init_all_selects;
    window.settings_close_select = closeSelect;
    settings_init_all_selects();

    // 选项按钮组 = 单选语义；开关复选框在不支持 switch 属性的 WebView 里补 role。
    function settings_init_a11y() {
        if (!('switch' in HTMLInputElement.prototype)) {
            document.querySelectorAll('input[type="checkbox"][switch]').forEach(el => {
                if (!el.hasAttribute('role')) el.setAttribute('role', 'switch');
            });
        }
        document.querySelectorAll('.sp-option-group').forEach(group => {
            if (group.dataset.a11yReady) return;
            group.dataset.a11yReady = 'true';
            group.setAttribute('role', 'radiogroup');
            const label = group.closest('.sp-setting-item')?.querySelector('.sp-setting-label');
            if (label) {
                if (!label.id) label.id = (group.id || 'spGroup') + 'Label';
                group.setAttribute('aria-labelledby', label.id);
            }
            const btns = Array.from(group.querySelectorAll('.sp-option-btn'));
            btns.forEach((btn, i) => {
                btn.setAttribute('role', 'radio');
                const on = btn.classList.contains('sp-active');
                btn.setAttribute('aria-checked', on ? 'true' : 'false');
                // radio 用 aria-checked 表达选中态；aria-pressed 属于 toggle
                // button 语义，两者并存会让屏幕阅读器读出互相矛盾的状态。
                btn.removeAttribute('aria-pressed');
                btn.tabIndex = on ? 0 : -1;
                btn.addEventListener('keydown', (e) => {
                    let next = -1;
                    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (i + 1) % btns.length;
                    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (i - 1 + btns.length) % btns.length;
                    else if (e.key === 'Home') next = 0;
                    else if (e.key === 'End') next = btns.length - 1;
                    else return;
                    e.preventDefault();
                    btns[next].focus();
                    btns[next].click(); // 复用已有的保存 / 应用处理器
                });
            });
            const sync = () => {
                const anyActive = btns.some(b => b.classList.contains('sp-active'));
                btns.forEach(b => {
                    const on = b.classList.contains('sp-active');
                    b.setAttribute('aria-checked', on ? 'true' : 'false');
                    b.removeAttribute('aria-pressed');
                    // 没有回显值时保持全部可达，别让整组退出 Tab 顺序。
                    const tabIndex = (!anyActive || on) ? 0 : -1;
                    if (b.tabIndex !== tabIndex) b.tabIndex = tabIndex;
                });
            };
            sync();
            if (typeof MutationObserver !== 'undefined') {
                // 一个观察器看整组（只收 class 变更）而不是每个按钮一个目标，
                // 回调经微任务合批：一次点击可能连着改多个 class，旧写法每次
                // 回调都对全组重写一遍 aria/tabIndex。
                let syncQueued = false;
                const obs = new MutationObserver(() => {
                    if (syncQueued) return;
                    syncQueued = true;
                    queueMicrotask(() => { syncQueued = false; sync(); });
                });
                obs.observe(group, { attributes: true, attributeFilter: ['class'], subtree: true });
            }
        });
    }
    settings_init_a11y();

    // 辅助函数：关闭下拉框并归位 portal 元素
    function closeSelect(selectEl) {
        selectEl.classList.remove('sp-open');
        const selEl = selectEl.querySelector('.sp-select-selected');
        if (selEl) selEl.setAttribute('aria-expanded', 'false');
        const opts = selectEl.querySelector('.sp-select-options') || document.querySelector('body > .sp-select-options[data-owner="' + selectEl.dataset.selectId + '"]');
        if (opts && opts.parentNode !== selectEl) {
            selectEl.appendChild(opts);
        }
        if (opts) {
            opts.classList.remove('sp-up');
            opts.style.position = '';
            opts.style.left = '';
            opts.style.top = '';
            opts.style.bottom = '';
            opts.style.minWidth = '';
            opts.style.maxHeight = '';
            opts.style.overflowY = '';
            opts.style.opacity = '';
            opts.style.visibility = '';
            opts.style.transform = '';
        }
    }

    // 语言选择
    const languageSelect = document.getElementById('languageSelect');
    const selectSelected = document.getElementById('selectSelected');
    const languageOptions = document.querySelectorAll('#selectOptions .sp-select-option');
    if (languageSelect && selectSelected) {
        languageOptions.forEach(option => {
            option.addEventListener('click', async () => {
                const value = option.dataset.value;
                selectSelected.textContent = option.textContent;
                languageOptions.forEach(opt => opt.classList.remove('sp-selected'));
                option.classList.add('sp-selected');
                closeSelect(languageSelect);
                // 语言切换统一走 i18n.update_locale：加载/渲染/持久化/localStorage/
                // document.lang 五步只有一处实现，OOBE 与设置页不再各抄一份。
                let saved;
                if (window.i18n?.update_locale) {
                    saved = await window.i18n.update_locale(value, {
                        save: (l) => settings_save_all_local({ language: l }),
                    });
                } else {
                    saved = await settings_save_all_local({ language: value });
                }
                if (saved) {
                    if (window.i18n) {
                        // render_page_texts 只能填 data-i18n 静态文案；渲染档位的
                        // 说明是「随档位变」的动态文案（无 data-i18n），切语言后必须
                        // 重刷，否则停留在旧语言。
                        window.settings_refresh_perf_tier_hint?.();
                        window.settings_refresh_dynamic_labels?.();
                    }
                    const restartModal = document.getElementById('restartModal');
                    if (restartModal) settings_show_modal(restartModal);
                } else {
                    settings_show_dialog(window.i18n?.format_translate('settings.saveFailed') || '保存失败', window.i18n?.format_translate('settings.saveFailedRetry') || '保存设置失败，请重试', 'error');
                }
            });
        });
    }
    
    
    /**
     * 部分下拉框的「已选文案」是 JS 按当前状态写入的（更新通道、自动清理周期），
     * 但它们带 data-i18n，语言切换时 render_page_texts() 会把它们重置成静态默认
     * 文案（例如预发布版被改回「正式版」）。这里按新语言 + 当前值重刷一次。
     */
    window.settings_refresh_dynamic_labels = () => {
        const syncOption = (selectedId, optionsId, value) => {
            const el = document.getElementById(selectedId);
            const opts = document.getElementById(optionsId);
            if (!el || !opts) return;
            opts.querySelectorAll('.sp-select-option').forEach(opt => {
                if (parseInt(opt.dataset.value, 10) === value) el.textContent = opt.textContent;
            });
        };
        syncOption('autoClearCacheSelected', 'autoClearCacheOptions', _loadedSettings.autoClearCacheDays ?? 15);
        syncOption('autoClearWordCacheSelected', 'autoClearWordCacheOptions', _loadedSettings.wordCacheClearDays ?? 30);
        _render_update_channel();
    };

    // DPR 限制选择
    const dprLimitSelect = document.getElementById('dprLimitSelect');
    const dprLimitSelected = document.getElementById('dprLimitSelected');
    const dprLimitOptions = document.getElementById('dprLimitOptions');
    if (dprLimitSelect && dprLimitSelected && dprLimitOptions) {
        dprLimitOptions.addEventListener('click', async (e) => {
            const option = e.target.closest('.sp-select-option');
            if (!option) return;
            const value = parseFloat(option.dataset.value);
            dprLimitSelected.textContent = option.textContent;
            dprLimitOptions.querySelectorAll('.sp-select-option').forEach(opt => opt.classList.remove('sp-selected'));
            option.classList.add('sp-selected');
            closeSelect(dprLimitSelect);
            // 画面精度（静态倍率上限，0=自动）：经控制器写入并立即重算
            // DRAW_CONFIG.dpr + 刷新各上下文，动态分辨率关闭时无需重启即生效；
            // 重启后由 init.js 的设置回放保持一致
            if (window.ResolutionController) {
                window.ResolutionController.update_settings({ dprLimit: value });
            } else if (window.DRAW_CONFIG) {
                window.DRAW_CONFIG.dprLimit = value;
            }
            const saved = await settings_save_all_local({ dprLimit: value });
            window.ResolutionController?.refresh_all(true);
            if (saved) {
                const restartModal = document.getElementById('restartModal');
                const modalMessage = restartModal?.querySelector('.sp-modal-message');
                if (modalMessage) modalMessage.textContent = window.i18n?.format_translate('settings.dprChanged') || '画面精度已更改，建议重启应用以确保完全生效。';
                if (restartModal) settings_show_modal(restartModal);
            } else {
                settings_show_dialog(window.i18n?.format_translate('settings.saveFailed') || '保存失败', window.i18n?.format_translate('settings.saveFailedRetry') || '保存设置失败，请重试', 'error');
            }
        });
    }

    // 通用选择保存（dprMin / dprMax）
    function settings_bind_select_save(id, settingsKey) {
        const sel = document.getElementById(id);
        const selSelected = document.getElementById(id.replace('Select', 'Selected'));
        const selOptions = document.getElementById(id.replace('Select', 'Options'));
        if (!sel || !selSelected || !selOptions) return;
        selOptions.addEventListener('click', async (e) => {
            const option = e.target.closest('.sp-select-option');
            if (!option) return;
            const value = parseFloat(option.dataset.value);
            selSelected.textContent = option.textContent;
            selOptions.querySelectorAll('.sp-select-option').forEach(opt => opt.classList.remove('sp-selected'));
            option.classList.add('sp-selected');
            closeSelect(sel);
            await settings_save_all_local({ [settingsKey]: value });
        });
    }
    settings_bind_select_save('dprMinSelect', 'dprMin');
    settings_bind_select_save('dprMaxSelect', 'dprMax');

    const overlayDprSel = document.getElementById('overlayDprSelect');
    const overlayDprSelectedEl = document.getElementById('overlayDprSelected');
    const overlayDprOpts = document.getElementById('overlayDprOptions');
    if (overlayDprSel && overlayDprSelectedEl && overlayDprOpts) {
        overlayDprOpts.addEventListener('click', async (e) => {
            const option = e.target.closest('.sp-select-option');
            if (!option) return;
            const value = parseFloat(option.dataset.value);
            overlayDprSelectedEl.textContent = option.textContent;
            overlayDprOpts.querySelectorAll('.sp-select-option').forEach(opt => opt.classList.remove('sp-selected'));
            option.classList.add('sp-selected');
            closeSelect(overlayDprSel);
            // 覆盖层倍率经 ResolutionController 统一写入（外部不再直写 DRAW_CONFIG），
            // 随后广播刷新；settings-changed 会再走一次同一入口，届时键值未变故为空转
            if (window.ResolutionController) {
                window.ResolutionController.update_settings({ overlayDpr: value });
            } else if (window.DRAW_CONFIG) {
                window.DRAW_CONFIG.overlayDpr = value;
            }
            await settings_save_all_local({ overlayDpr: value });
            window.ResolutionController?.refresh_all(true);
        });
    }

    const dprToggle = document.getElementById('dynamicDprToggle');
    if (dprToggle) {
        dprToggle.addEventListener('change', async () => {
            const value = dprToggle.checked;
            const dprRangeItem = document.getElementById('dprRangeItem');
            if (dprRangeItem) dprRangeItem.style.display = value ? '' : 'none';
            const dprLimitItem = document.getElementById('dprLimitItem');
            if (dprLimitItem) dprLimitItem.style.display = value ? 'none' : '';
            await settings_save_all_local({ dynamicDprEnabled: value });
        });
    }

    const momentumToggle = document.getElementById('momentumToggle');
    if (momentumToggle) {
        momentumToggle.addEventListener('change', async () => {
            const value = momentumToggle.checked;
            if (window.DRAW_CONFIG) window.DRAW_CONFIG.momentumEnabled = value;
            await settings_save_all_local({ momentumEnabled: value });
        });
    }

    const pinchMomentumToggle = document.getElementById('pinchMomentumToggle');
    if (pinchMomentumToggle) {
        pinchMomentumToggle.addEventListener('change', async () => {
            const value = pinchMomentumToggle.checked;
            if (window.DRAW_CONFIG) window.DRAW_CONFIG.pinchMomentumEnabled = value;
            await settings_save_all_local({ pinchMomentumEnabled: value });
        });
    }

    // 惯性速率：档位 → DR_MOMENTUM_FRICTION（motion.js 消费）
    const momentumLevelSelect = document.getElementById('momentumLevelSelect');
    const momentumLevelSelected = document.getElementById('momentumLevelSelected');
    const momentumLevelOptions = document.getElementById('momentumLevelOptions');
    if (momentumLevelSelect && momentumLevelSelected && momentumLevelOptions) {
        momentumLevelOptions.querySelectorAll('.sp-select-option').forEach(option => {
            option.addEventListener('click', async () => {
                momentumLevelSelected.textContent = option.textContent;
                closeSelect(momentumLevelSelect);
                if (window.DRAW_CONFIG) window.DRAW_CONFIG.momentumLevel = option.dataset.value;
                await settings_save_all_local({ momentumLevel: option.dataset.value });
            });
        });
    }

    const sidebarThumbHighResToggle = document.getElementById('sidebarThumbHighResToggle');
    if (sidebarThumbHighResToggle) {
        sidebarThumbHighResToggle.addEventListener('change', async () => {
            await settings_save_all_local({ sidebarThumbHighRes: sidebarThumbHighResToggle.checked });
        });
    }

    // 自定义颜色选择器
    const colorPickerPopup = document.getElementById('colorPickerPopup');
    const colorPickerSV = document.getElementById('colorPickerSV');
    const colorPickerSVCursor = document.getElementById('colorPickerSVCursor');
    const colorPickerHue = document.getElementById('colorPickerHue');
    const colorPickerHueCursor = document.getElementById('colorPickerHueCursor');
    const colorPickerPresets = document.getElementById('colorPickerPresets');
    const colorPickerPreview = document.getElementById('colorPickerPreview');
    const colorPickerInput = document.getElementById('colorPickerInput');
    const colorPickerConfirm = document.getElementById('colorPickerConfirm');
    const colorPickerCancel = document.getElementById('colorPickerCancel');
    
    let current_color_index = 0;
    let current_hue = 0;
    let current_saturation = 100;
    let current_value = 100;
    let color_picker_overlay = null;
    
    const PRESET_COLORS = [
        '#e74c3c', '#e91e63', '#9b59b6', '#673ab7',
        '#3498db', '#00bcd4', '#1abc9c', '#2ecc71',
        '#8bc34a', '#f39c12', '#ff5722', '#795548',
        '#34495e', '#000000', '#ffffff'
    ];
    
    function settings_init_color_picker_presets() {
        if (!colorPickerPresets) return;
        colorPickerPresets.replaceChildren();
        PRESET_COLORS.forEach(color => {
            const preset = document.createElement('div');
            preset.className = 'sp-color-picker-preset';
            preset.style.backgroundColor = color;
            preset.addEventListener('click', () => {
                const rgb = settings_calc_hex_to_rgb(color);
                if (rgb) {
                    const hsv = settings_calc_rgb_to_hsv(rgb.r, rgb.g, rgb.b);
                    current_hue = hsv.h;
                    current_saturation = hsv.s;
                    current_value = hsv.v;
                    settings_update_color_picker_ui();
                }
            });
            colorPickerPresets.appendChild(preset);
        });
    }
    
    function settings_calc_hsv_to_rgb(h, s, v) {
        s /= 100;
        v /= 100;
        const c = v * s;
        const x = c * (1 - Math.abs((h / 60) % 2 - 1));
        const m = v - c;
        let r = 0, g = 0, b = 0;
        if (h < 60) { r = c; g = x; b = 0; }
        else if (h < 120) { r = x; g = c; b = 0; }
        else if (h < 180) { r = 0; g = c; b = x; }
        else if (h < 240) { r = 0; g = x; b = c; }
        else if (h < 300) { r = x; g = 0; b = c; }
        else { r = c; g = 0; b = x; }
        return {
            r: Math.round((r + m) * 255),
            g: Math.round((g + m) * 255),
            b: Math.round((b + m) * 255)
        };
    }
    
    function settings_calc_rgb_to_hsv(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b);
        let h = 0, s = max === 0 ? 0 : (max - min) / max, v = max;
        if (max !== min) {
            const d = max - min;
            if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
            else if (max === g) h = ((b - r) / d + 2) * 60;
            else h = ((r - g) / d + 4) * 60;
        }
        return { h, s: s * 100, v: v * 100 };
    }
    
    function settings_calc_rgb_to_hex(r, g, b) {
        return '#' + [r, g, b].map(x => {
            const hex = x.toString(16);
            return hex.length === 1 ? '0' + hex : hex;
        }).join('');
    }
    
    function settings_calc_hex_to_rgb(hex) {
        const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
        return result ? {
            r: parseInt(result[1], 16),
            g: parseInt(result[2], 16),
            b: parseInt(result[3], 16)
        } : null;
    }
    
    function settings_calc_current_hex_color() {
        const rgb = settings_calc_hsv_to_rgb(current_hue, current_saturation, current_value);
        return settings_calc_rgb_to_hex(rgb.r, rgb.g, rgb.b);
    }
    
    // 只写真正变化了的样式属性：拖一根轴时另一根轴的样式完全没变，而每次
    // style 赋值都会让该元素失效。备忘值挂在元素自身上，始终等于最后一次写入的值。
    function _set_style_if_changed(el, prop, value) {
        if (!el || el['_vp_' + prop] === value) return;
        el['_vp_' + prop] = value;
        el.style[prop] = value;
    }

    function settings_update_color_picker_ui() {
        const rgb = settings_calc_hsv_to_rgb(current_hue, current_saturation, current_value);
        const hex = settings_calc_rgb_to_hex(rgb.r, rgb.g, rgb.b);
        
        if (colorPickerSVCursor) {
            const x = (current_saturation / 100) * 240;
            const y = (1 - current_value / 100) * 180;
            // 拖色相时 SV 游标完全不动，反之亦然：写之前比一次，省掉跨轴的无效写
            // （每次 style 赋值都会让该元素失效）。
            _set_style_if_changed(colorPickerSVCursor, 'left', x + 'px');
            _set_style_if_changed(colorPickerSVCursor, 'top', y + 'px');
        }
        
        if (colorPickerHueCursor) {
            const hueX = (current_hue / 360) * 240;
            _set_style_if_changed(colorPickerHueCursor, 'left', hueX + 'px');
        }
        
        if (colorPickerSV) {
            const hueRgb = settings_calc_hsv_to_rgb(current_hue, 100, 100);
            const hueHex = settings_calc_rgb_to_hex(hueRgb.r, hueRgb.g, hueRgb.b);
            _set_style_if_changed(colorPickerSV, 'backgroundColor', hueHex);
        }
        
        if (colorPickerPreview) {
            _set_style_if_changed(colorPickerPreview, 'backgroundColor', hex);
        }
        
        if (colorPickerInput && colorPickerInput.value !== hex) {
            colorPickerInput.value = hex;
        }
    }
    
    function settings_show_color_picker(index) {
        current_color_index = index;
        const colorBtn = document.querySelector(`.sp-color-edit-item[data-index="${index}"] .sp-color-edit-btn`);
        if (colorBtn) {
            const hex = colorBtn.dataset.color || '#3498db';
            const rgb = settings_calc_hex_to_rgb(hex);
            if (rgb) {
                const hsv = settings_calc_rgb_to_hsv(rgb.r, rgb.g, rgb.b);
                current_hue = hsv.h;
                current_saturation = hsv.s;
                current_value = hsv.v;
            }
        }
        
        settings_update_color_picker_ui();
        settings_init_color_picker_presets();
        
        if (colorPickerPopup) {
            colorPickerPopup.classList.add('sp-active');
        }
        
        if (!color_picker_overlay) {
            color_picker_overlay = document.createElement('div');
            color_picker_overlay.className = 'sp-color-picker-overlay';
            // 遮罩仅作视觉遮挡与点击屏障，点击遮罩不关闭，只能通过取消/确定退出
            // 必须挂在面板根节点内：#settingsPanel(z-index:15) 是独立层叠上下文，
            // 弹窗的 z-index 只在面板内生效；挂到 body 的话遮罩会盖住整个面板
            // 子树，弹窗内部点击也被吞掉（表现为点哪都关闭）
            const overlayHost = colorPickerPopup?.closest('#settingsPanel');
            (overlayHost || document.body).appendChild(color_picker_overlay);
        }
        color_picker_overlay.style.display = 'block';
    }
    
    function settings_hide_color_picker() {
        if (colorPickerPopup) {
            colorPickerPopup.classList.remove('sp-active');
        }
        if (color_picker_overlay) {
            color_picker_overlay.style.display = 'none';
        }
    }
    
    /**
     * 拖动期间的取色器矩形。
     *
     * 按下之后连续 move 期间布局不会变（弹窗位置固定，游标是它内部的绝对定位
     * 子元素），而每次 move 都读一次 getBoundingClientRect，就是在上一帧的样式
     * 写之后强制一次同步布局。缓存在元素上：拖动开始、窗口缩放、面板滚动时作废。
     */
    function settings_drag_rect(el) {
        if (!el) return null;
        if (el._vpDragRect) return el._vpDragRect;
        return (el._vpDragRect = el.getBoundingClientRect());
    }

    function settings_invalidate_drag_rects() {
        if (colorPickerSV) colorPickerSV._vpDragRect = null;
        if (colorPickerHue) colorPickerHue._vpDragRect = null;
    }

    function settings_handle_sv_drag(e) {
        if (!colorPickerSV) return;
        const rect = settings_drag_rect(colorPickerSV);
        if (!rect) return;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        let x = Math.max(0, Math.min(clientX - rect.left, rect.width));
        let y = Math.max(0, Math.min(clientY - rect.top, rect.height));
        current_saturation = (x / rect.width) * 100;
        current_value = (1 - y / rect.height) * 100;
        settings_update_color_picker_ui();
    }
    
    function settings_handle_hue_drag(e) {
        if (!colorPickerHue) return;
        const rect = settings_drag_rect(colorPickerHue);
        if (!rect) return;
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        let x = Math.max(0, Math.min(clientX - rect.left, rect.width));
        current_hue = (x / rect.width) * 360;
        settings_update_color_picker_ui();
    }
    
    if (colorPickerSV) {
        let is_sv_dragging = false;
        // 每次按下都丢掉上一次拖动的矩形：弹窗可能已被滚动 / 窗口已缩放。
        colorPickerSV.addEventListener('mousedown', (e) => { is_sv_dragging = true; colorPickerSV._vpDragRect = null; settings_handle_sv_drag(e); });
        colorPickerSV.addEventListener('touchstart', (e) => { is_sv_dragging = true; colorPickerSV._vpDragRect = null; settings_handle_sv_drag(e); }, { passive: true });
        document.addEventListener('mousemove', (e) => { if (is_sv_dragging) settings_handle_sv_drag(e); });
        document.addEventListener('touchmove', (e) => { if (is_sv_dragging) settings_handle_sv_drag(e); }, { passive: true });
        document.addEventListener('mouseup', () => { is_sv_dragging = false; });
        document.addEventListener('touchend', () => { is_sv_dragging = false; });
    }
    
    if (colorPickerHue) {
        let is_hue_dragging = false;
        colorPickerHue.addEventListener('mousedown', (e) => { is_hue_dragging = true; colorPickerHue._vpDragRect = null; settings_handle_hue_drag(e); });
        colorPickerHue.addEventListener('touchstart', (e) => { is_hue_dragging = true; colorPickerHue._vpDragRect = null; settings_handle_hue_drag(e); }, { passive: true });
        document.addEventListener('mousemove', (e) => { if (is_hue_dragging) settings_handle_hue_drag(e); });
        document.addEventListener('touchmove', (e) => { if (is_hue_dragging) settings_handle_hue_drag(e); }, { passive: true });
        document.addEventListener('mouseup', () => { is_hue_dragging = false; });
        document.addEventListener('touchend', () => { is_hue_dragging = false; });
    }

    // 拖动途中滚轮滚动 / 窗口缩放都会移动取色器：缓存的矩形必须当场作废，
    // 否则游标按旧坐标偏移。两个监听只在拖动时有实际作用，平时是两次空判。
    window.addEventListener('resize', settings_invalidate_drag_rects);
    document.addEventListener('scroll', settings_invalidate_drag_rects, true);
    
    if (colorPickerInput) {
        colorPickerInput.addEventListener('input', () => {
            const hex = colorPickerInput.value;
            if (/^#[0-9A-Fa-f]{6}$/.test(hex)) {
                const rgb = settings_calc_hex_to_rgb(hex);
                if (rgb) {
                    const hsv = settings_calc_rgb_to_hsv(rgb.r, rgb.g, rgb.b);
                    current_hue = hsv.h;
                    current_saturation = hsv.s;
                    current_value = hsv.v;
                    settings_update_color_picker_ui();
                }
            }
        });
    }
    
    if (colorPickerConfirm) {
        colorPickerConfirm.addEventListener('click', async () => {
            const hex = settings_calc_current_hex_color();
            const colorBtn = document.querySelector(`.sp-color-edit-item[data-index="${current_color_index}"] .sp-color-edit-btn`);
            if (colorBtn) {
                colorBtn.style.backgroundColor = hex;
                colorBtn.dataset.color = hex;
            }
            
            const colors = [];
            for (let i = 0; i < 15; i++) {
                const btn = document.querySelector(`.sp-color-edit-item[data-index="${i}"] .sp-color-edit-btn`);
                const hexColor = btn ? btn.dataset.color : '#000000';
                const rgb = settings_calc_hex_to_rgb(hexColor);
                colors.push(rgb || { r: 0, g: 0, b: 0 });
            }
            await settings_save_all_local({ penColors: colors });
            
            settings_hide_color_picker();
        });
    }
    
    if (colorPickerCancel) {
        colorPickerCancel.addEventListener('click', settings_hide_color_picker);
    }
    
    document.querySelectorAll('.sp-color-edit-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            const item = btn.closest('.sp-color-edit-item');
            if (item) {
                const index = parseInt(item.dataset.index);
                settings_show_color_picker(index);
            }
        });
    });
    
    // 默认粗细选择点
    document.querySelectorAll('.sp-preset-default-dot').forEach(dot => {
        dot.addEventListener('click', async () => {
            const group = dot.dataset.default;
            const idx = parseInt(dot.dataset.index);
            const input = document.getElementById((group === 'pen' ? 'penPreset' : 'eraserPreset') + idx);
            if (!input) return;
            const val = parseInt(input.value);
            if (isNaN(val)) return;
            // 唯一入口：校验、写 DRAW_CONFIG、刷新工具栏/光标/圆点并落盘一次。
            await window.main_set_tool_size?.(group, val);
        });
    });

    // 画笔预设粗细
    function settings_read_presets_from_ui() {
        const values = [];
        for (let i = 0; i < 5; i++) {
            const input = document.getElementById('penPreset' + i);
            values.push(input ? parseInt(input.value) || DEFAULT_PRESETS[i] : DEFAULT_PRESETS[i]);
        }
        return values;
    }
    for (let i = 0; i < 5; i++) {
        const input = document.getElementById('penPreset' + i);
        if (input) {
            input.addEventListener('change', async () => {
                let val = parseInt(input.value);
                if (isNaN(val) || val < 0) val = 0;
                if (val > 100) val = 100;
                input.value = val;
                const presets = settings_read_presets_from_ui();
                await settings_save_all_local({ penSizePresets: presets });
                settings_update_default_dots('pen');
            });
        }
    }
    const presetRestore = document.getElementById('penPresetRestore');
    if (presetRestore) {
        presetRestore.addEventListener('click', async () => {
            const defaults = DEFAULT_PRESETS;
            for (let i = 0; i < 5; i++) {
                const input = document.getElementById('penPreset' + i);
                if (input) input.value = defaults[i];
            }
            await settings_save_all_local({ penSizePresets: defaults });
            settings_update_default_dots('pen');
        });
    }

    // 橡皮擦预设粗细
    function settings_read_eraser_presets_from_ui() {
        const values = [];
        for (let i = 0; i < 5; i++) {
            const input = document.getElementById('eraserPreset' + i);
            values.push(input ? parseInt(input.value) || DEFAULT_ERASER_PRESETS[i] : DEFAULT_ERASER_PRESETS[i]);
        }
        return values;
    }
    for (let i = 0; i < 5; i++) {
        const input = document.getElementById('eraserPreset' + i);
        if (input) {
            input.addEventListener('change', async () => {
                let val = parseInt(input.value);
                if (isNaN(val) || val < 0) val = 0;
                if (val > 200) val = 200;
                input.value = val;
                const presets = settings_read_eraser_presets_from_ui();
                await settings_save_all_local({ eraserSizePresets: presets });
                settings_update_default_dots('eraser');
            });
        }
    }
    const eraserPresetRestore = document.getElementById('eraserPresetRestore');
    if (eraserPresetRestore) {
        eraserPresetRestore.addEventListener('click', async () => {
            const defaults = DEFAULT_ERASER_PRESETS;
            for (let i = 0; i < 5; i++) {
                const input = document.getElementById('eraserPreset' + i);
                if (input) input.value = defaults[i];
            }
            await settings_save_all_local({ eraserSizePresets: defaults });
            settings_update_default_dots('eraser');
        });
    }

    // 恢复上次文档状态：笔迹保存三选一（保存/不保存/每次关闭时询问）
    const restoreStrokesSelect = document.getElementById('restoreStrokesSelect');
    const restoreStrokesSelected = document.getElementById('restoreStrokesSelected');
    const restoreStrokesOptions = document.getElementById('restoreStrokesOptions');
    if (restoreStrokesSelect && restoreStrokesSelected && restoreStrokesOptions) {
        restoreStrokesOptions.addEventListener('click', async (e) => {
            const option = e.target.closest('.sp-select-option');
            if (!option) return;
            const mode = option.dataset.value;
            restoreStrokesSelected.textContent = option.textContent;
            restoreStrokesOptions.querySelectorAll('.sp-select-option').forEach(opt => opt.classList.remove('sp-selected'));
            option.classList.add('sp-selected');
            closeSelect(restoreStrokesSelect);
            await settings_save_all_local({ restoreStrokesMode: mode });
            if (window.__restoreFlags) window.__restoreFlags.strokesMode = mode;
            // 切到「不保存」：立即清理已保存的批注缓存（与旧版关闭总开关行为一致）
            const flags = window.__restoreFlags;
            if (mode === 'discard' && window.documentReaderManager) {
                await window.documentReaderManager.delete_annotation_cache_files?.();
            }
            // 笔迹不保存且浏览记录也关 = 不再恢复任何内容，清掉残留的文档标识
            if (flags && mode === 'discard' && flags.preview === false) {
                await settings_save_all_local({ lastOpenDoc: null });
            }
        });
    }
    // 浏览记录（页码/缩放/位置）：纯开关，不参与关闭弹窗
    const restorePreviewToggle = document.getElementById('restoreSavePreviewToggle');
    if (restorePreviewToggle) {
        restorePreviewToggle.addEventListener('change', async () => {
            const enabled = restorePreviewToggle.checked;
            await settings_save_all_local({ restoreSavePreview: enabled });
            if (window.__restoreFlags) window.__restoreFlags.preview = enabled;
            const flags = window.__restoreFlags;
            if (flags && flags.strokesMode === 'discard' && !enabled) {
                await settings_save_all_local({ lastOpenDoc: null });
            }
        });
    }

    // macOS 样式标题栏开关
    const macosTitleBarToggle = document.getElementById('macosTitleBarToggle');
    if (macosTitleBarToggle) {
        macosTitleBarToggle.addEventListener('change', async () => {
            const enabled = macosTitleBarToggle.checked;
            await settings_save_all_local({ macosTitleBar: enabled });
            window.main_apply_titlebar_style?.(enabled);
        });
    }

    // 工具栏文字提示开关（覆盖主题包配置，立即应用到主工具栏与黑板工具栏）
    const toolbarTextToggle = document.getElementById('toolbarTextToggle');
    if (toolbarTextToggle) {
        toolbarTextToggle.addEventListener('change', async () => {
            const show = toolbarTextToggle.checked;
            await settings_save_all_local({ showToolbarText: show });
            window.ThemeManager?.theme_set_user_toolbar_text?.(show);
        });
    }

    // 「移动」图标换成 Windows 光标造型。setter 内部会 theme_load_icons()，
    // 所以阅读器与小黑板两处工具栏、包括已打开的黑板面板，一次全刷。
    const moveCursorIconToggle = document.getElementById('moveCursorIconToggle');
    if (moveCursorIconToggle) {
        moveCursorIconToggle.addEventListener('change', async () => {
            const enabled = moveCursorIconToggle.checked;
            await settings_save_all_local({ moveCursorIcon: enabled });
            window.ThemeManager?.theme_set_user_move_cursor_icon?.(enabled);
        });
    }

    // 「显示全屏按钮」：只管阅读器工具栏上那个按钮的显隐，不碰窗口当前是否全屏。
    // 立即应用（不必重开应用）—— 阅读器工具栏是 init() 里建一次就常驻的，
    // 设置面板与它同属一个窗口，所以直接推给阅读器即可。
    const fullscreenButtonToggle = document.getElementById('fullscreenButtonToggle');
    if (fullscreenButtonToggle) {
        fullscreenButtonToggle.addEventListener('change', async () => {
            const enabled = fullscreenButtonToggle.checked;
            await settings_save_all_local({ showFullscreenButton: enabled });
            window.documentReaderManager?._set_fullscreen_btn_visible?.(enabled);
        });
    }

    // 帧率模式选择
    const frameRateModeGroup = document.getElementById('frameRateModeGroup');
    if (frameRateModeGroup) {
        const buttons = frameRateModeGroup.querySelectorAll('.sp-option-btn');
        buttons.forEach(btn => {
            btn.addEventListener('click', async () => {
                const mode = btn.dataset.value;
                frameRateModeGroup.dataset.active = mode;
                buttons.forEach(b => b.classList.toggle('sp-active', b === btn));
                await settings_save_all_local({ frameRateMode: mode });
                // 同步到 DRAW_CONFIG：阅读器 / 黑板各自新建 batch_draw 时读它，
                // 只更新现有的 batchDrawManager 的话，之后打开的文档仍是旧模式。
                if (window.DRAW_CONFIG) window.DRAW_CONFIG.frameRateMode = mode;
                if (window.batchDrawManager) {
                    window.batchDrawManager.batch_draw_update_frame_rate(mode);
                }
            });
        });
    }
    
    // 钢笔效果模式选择
    const penRealFeelToggle = document.getElementById('penRealFeelToggle');
    if (penRealFeelToggle) {
        penRealFeelToggle.addEventListener('change', async () => {
            const value = penRealFeelToggle.checked;
            if (window.DRAW_CONFIG) window.DRAW_CONFIG.penRealFeelEnabled = value;
            await settings_save_all_local({ penRealFeelEnabled: value });
        });
    }

    const penEffectModeGroup = document.getElementById('penEffectModeGroup');
    if (penEffectModeGroup) {
        const buttons = penEffectModeGroup.querySelectorAll('.sp-option-btn');
        buttons.forEach(btn => {
            btn.addEventListener('click', async () => {
                const mode = btn.dataset.value;
                penEffectModeGroup.dataset.active = mode;
                buttons.forEach(b => b.classList.toggle('sp-active', b === btn));
                await settings_save_all_local({ penEffectMode: mode });
                if (window.DRAW_CONFIG) {
                    window.DRAW_CONFIG.penEffectMode = mode;
                    // 同上：切换渲染分支必须作废旧几何缓存
                    window.main_invalidate_stroke_geometry_caches?.();
                }
            });
        });
    }

    // 文档阅读器默认缩放
    const docReaderZoomGroup = document.getElementById('docReaderZoomGroup');
    if (docReaderZoomGroup) {
        const buttons = docReaderZoomGroup.querySelectorAll('.sp-option-btn');
        buttons.forEach(btn => {
            btn.addEventListener('click', async () => {
                const zoom = btn.dataset.value;
                docReaderZoomGroup.dataset.active = zoom;
                buttons.forEach(b => b.classList.toggle('sp-active', b === btn));
                await settings_save_all_local({ docReaderDefaultZoom: zoom });
            });
        });
    }

    // 渲染性能档位。保存走 settings_save_all_local → 它会 emit('settings-changed')
    // → main.js 的监听转调 documentReaderManager.apply_perf_tier()，
    // **不要在这里再直接调 apply_perf_tier**：会与监听器重复执行一次
    // （每次都要清位图缓存 + 按新窗口回收 + 可见页重渲染，重复执行是白烧）。
    // 这里只负责 UI 回显 + 落盘。
    const perfTierGroup = document.getElementById('renderPerfTierGroup');
    if (perfTierGroup) {
        const buttons = perfTierGroup.querySelectorAll('.sp-option-btn');
        const hint = document.getElementById('renderPerfTierHint');
        const setHint = (tier) => {
            if (!hint) return;
            const k = { low: 'renderPerfTierHintLow', balanced: 'renderPerfTierHintBalanced', high: 'renderPerfTierHintHigh' }[tier];
            const txt = k ? window.i18n?.format_translate('settings.' + k) : '';
            if (txt) hint.textContent = txt;
        };
        // 说明文案是「随档位变」的，不能靠 data-i18n：那会被 render_page_texts
        // 用一档静态文案盖掉，且切语言后也不跟着刷新。改为单一写者 = 本函数，
        // 并挂到 window 供切语言路径调用。
        window.settings_refresh_perf_tier_hint = () => setHint(perfTierGroup.dataset.active || 'balanced');
        window.settings_refresh_perf_tier_hint();
        buttons.forEach(btn => {
            btn.addEventListener('click', async () => {
                const tier = btn.dataset.value;
                perfTierGroup.dataset.active = tier;
                buttons.forEach(b => b.classList.toggle('sp-active', b === btn));
                setHint(tier);
                await settings_save_all_local({ renderPerfTier: tier });
            });
        });
    }

    // 聚合纹理预算上限：保存后由 main.js 的 settings-changed 重放 apply_perf_tier。
    const texBudgetSelect = document.getElementById('gpuTextureBudgetSelect');
    const texBudgetSelected = document.getElementById('gpuTextureBudgetSelected');
    const texBudgetOptions = document.getElementById('gpuTextureBudgetOptions');
    if (texBudgetSelect && texBudgetSelected && texBudgetOptions) {
        texBudgetOptions.querySelectorAll('.sp-select-option').forEach(option => {
            option.addEventListener('click', async () => {
                texBudgetSelected.textContent = option.textContent;
                closeSelect(texBudgetSelect);
                await settings_save_all_local({ gpuTextureBudgetMB: Number(option.dataset.value) });
            });
        });
    }

    // ==================== 外观：深浅色 / 强调色 / 工具栏位置 ====================
    // 三者都写 <html> 属性、theme.css 用属性选择器响应，因此立即生效、无需重启。
    // 落盘 + emit settings-changed 仍要走（OOBE 之外的窗口靠它同步）。
    function _appearance_set_group(group, value) {
        if (!group) return;
        group.dataset.active = value;
        group.querySelectorAll('.sp-option-btn').forEach(btn => {
            const on = btn.dataset.value === value;
            btn.classList.toggle('sp-active', on);
            // a11y 后这些按钮是 role=radio，选中态只能用 aria-checked；
            // 写 aria-pressed 会与它冲突（见 settings_init_a11y 注释）。
            btn.setAttribute('aria-checked', on ? 'true' : 'false');
            const check = btn.querySelector('.sp-check');
            if (check) check.textContent = on ? '✓' : '';
        });
    }

    const themeModeGroup = document.getElementById('themeModeGroup');
    if (themeModeGroup) {
        themeModeGroup.addEventListener('click', async (e) => {
            const btn = e.target.closest('.sp-option-btn');
            if (!btn) return;
            const mode = btn.dataset.value;
            if (!THEME_MODES.includes(mode)) return;
            _appearance_set_group(themeModeGroup, mode);
            await settings_save_all_local({ themeMode: mode });
            window.ThemeManager?.theme_apply_settings?.({ themeMode: mode });
        });
    }

    const toolbarPosGroup = document.getElementById('toolbarPosGroup');
    if (toolbarPosGroup) {
        toolbarPosGroup.addEventListener('click', async (e) => {
            const btn = e.target.closest('.sp-option-btn');
            if (!btn) return;
            const pos = btn.dataset.value;
            if (!TOOLBAR_POSITIONS.includes(pos)) return;
            _appearance_set_group(toolbarPosGroup, pos);
            await settings_save_all_local({ toolbarPosition: pos });
            window.ThemeManager?.theme_apply_settings?.({ toolbarPosition: pos });
            // 工具栏换了位置（底部居中时还会变宽），侧边栏的 bottom 让位要按新几何重算。
            window.documentReaderManager?._sync_sidebar_toolbar_band?.();
        });
    }

    /** 强调色选中态 + 自定义行展开/回填。 */
    function _appearance_set_accent(value) {
        const row = document.getElementById('accentRow');
        if (row) {
            row.querySelectorAll('.sp-accent-swatch').forEach(sw => {
                sw.setAttribute('aria-pressed', sw.dataset.value === value ? 'true' : 'false');
            });
        }
        const customRow = document.getElementById('accentCustomRow');
        if (customRow) customRow.style.display = (value === 'custom') ? '' : 'none';
        if (value === 'custom') {
            const cur = window.ThemeManager?.theme_fetch_accent_hex?.() || '#3b82f6';
            const colorInput = document.getElementById('accentCustomColor');
            const hexInput = document.getElementById('accentCustomHex');
            if (colorInput) colorInput.value = cur;
            // 正在输入时不抢焦点/改值，否则每敲一个字符都被重置。
            if (hexInput && document.activeElement !== hexInput) hexInput.value = cur;
        }
    }

    /** 把 settings 里的外观值回填到控件（面板每次打开都调用）。 */
    function _reflect_appearance_settings(settings) {
        const modeGroup = document.getElementById('themeModeGroup');
        if (modeGroup) {
            const mode = THEME_MODES.includes(settings?.themeMode) ? settings.themeMode : 'light';
            _appearance_set_group(modeGroup, mode);
        }
        const posGroup = document.getElementById('toolbarPosGroup');
        if (posGroup) {
            const pos = TOOLBAR_POSITIONS.includes(settings?.toolbarPosition) ? settings.toolbarPosition : 'right-bottom';
            _appearance_set_group(posGroup, pos);
        }
        // 强调色以 **settings 的值**为准，不能读 ThemeManager 的当前值：
        // 另一个窗口改过配置时，界面显示的和配置存的会是两回事。
        // 预设清单从 markup 的色块上取，避免在 JS 里再抄一份。
        const accentRowEl = document.getElementById('accentRow');
        const presets = accentRowEl
            ? Array.from(accentRowEl.querySelectorAll('.sp-accent-swatch')).map(s => s.dataset.value)
            : [];
        if (settings?.themeAccent === 'custom') {
            _appearance_set_accent('custom');
        } else if (presets.includes(settings?.themeAccent)) {
            _appearance_set_accent(settings.themeAccent);
        } else {
            _appearance_set_accent(window.ThemeManager?.theme_fetch_accent?.() || 'blue');
        }
    }

    const accentRow = document.getElementById('accentRow');
    if (accentRow) {
        accentRow.addEventListener('click', (e) => {
            const sw = e.target.closest('.sp-accent-swatch');
            if (!sw) return;
            const value = sw.dataset.value;
            if (value === 'custom') {
                // 自定义：只展开输入行，等用户真的给了一个颜色再落盘。
                _appearance_set_accent('custom');
                const hexInput = document.getElementById('accentCustomHex');
                hexInput?.focus();
                hexInput?.select();
                return;
            }
            _appearance_set_accent(value);
            settings_save_all_local({ themeAccent: value });
            window.ThemeManager?.theme_apply_settings?.({ themeAccent: value });
        });
    }

    /**
     * 自定义强调色：取色器 input 与 Hex 输入双向同步。
     * 非法 Hex 一律还原成当前生效值 —— 写坏值进配置的话用户界面会停在一个
     * 「看起来选了自定义、实际谁也没应用」的状态。
     */
    function _appearance_apply_custom_accent(hex, persist = true) {
        const norm = window.ThemeManager?.theme_normalize_hex?.(hex);
        if (!norm) return false;
        _appearance_set_accent('custom');
        // persist=false 只做实时预览：settings_save_all_local 会发 settings-changed，
        // main.js 收到后又应用一遍主题（含全文档图标扫描 + 两轮 querySelectorAll）。
        // 取色器每拖一格都走两遍这条链，开着文档时就是连续掉帧。落盘只在 change。
        if (persist) {
            settings_save_all_local({ themeAccent: 'custom', themeAccentCustom: norm });
            // 落盘路径仍走完整应用：还要刷新图标别名 / 工具栏文字显隐。
            window.ThemeManager?.theme_apply_settings?.({ themeAccent: 'custom', themeAccentCustom: norm });
        } else {
            // 拖动预览只改强调色变量。theme_apply_settings 会无条件跑
            // theme_load_icons()（全文档 [data-icon] 扫描）和工具栏文字扫描，
            // 取色器每拖一格都跑一遍会直接卡住拖动。
            window.ThemeManager?.theme_apply_accent?.('custom', norm);
        }
        return true;
    }

    const accentCustomColor = document.getElementById('accentCustomColor');
    if (accentCustomColor) {
        accentCustomColor.addEventListener('input', () => {
            const hexInput = document.getElementById('accentCustomHex');
            if (hexInput) hexInput.value = accentCustomColor.value;
            _appearance_apply_custom_accent(accentCustomColor.value, false);
        });
        // 松手（或选完颜色）才落盘一次；原生取色器在拖动时只发 input。
        accentCustomColor.addEventListener('change', () => {
            _appearance_apply_custom_accent(accentCustomColor.value, true);
        });
    }

    const accentCustomHex = document.getElementById('accentCustomHex');
    if (accentCustomHex) {
        accentCustomHex.addEventListener('change', () => {
            const hex = accentCustomHex.value.trim();
            if (!window.ThemeManager?.theme_normalize_hex?.(hex)) {
                accentCustomHex.value = window.ThemeManager?.theme_fetch_accent_hex?.() || '#3b82f6';
                return;
            }
            _appearance_apply_custom_accent(hex);
        });
    }

    // 默认旋转角度选择
    const defaultRotationSelect = document.getElementById('defaultRotationSelect');
    const defaultRotationSelected = document.getElementById('defaultRotationSelected');
    if (defaultRotationSelect && defaultRotationSelected) {
        document.querySelectorAll('#defaultRotationOptions .sp-select-option').forEach(option => {
            option.addEventListener('click', async () => {
                const value = parseInt(option.dataset.value);
                defaultRotationSelected.textContent = option.textContent;
                document.querySelectorAll('#defaultRotationOptions .sp-select-option').forEach(opt => opt.classList.remove('sp-selected'));
                option.classList.add('sp-selected');
                closeSelect(defaultRotationSelect);
                await settings_save_all_local({ defaultRotation: value });
            });
        });
    }
    
    // 默认打开方式按钮
    const btnSetPdf = document.getElementById('btnSetPdf');
    if (btnSetPdf) {
        btnSetPdf.addEventListener('click', async () => {
            if (!window.__TAURI__) return;
            const { invoke } = window.__TAURI__.core;
            const origText = btnSetPdf.textContent;
            btnSetPdf.disabled = true;
            btnSetPdf.textContent = window.i18n?.format_translate('settings.setSetting') || '设置中...';
            try {
                await invoke('filetype_set_icons');
                settings_show_dialog(
                    window.i18n?.format_translate('common.success') || '成功',
                    window.i18n?.format_translate('settings.pdfDefaultSetSuccess') || 'PDF 已设置为默认打开方式',
                    'success'
                );
            } catch (e) {
                console.error('设置 PDF 默认打开方式:', e);
                const errMsg = String(e?.message || e || '');
                if (errMsg.includes('UAC_CANCELLED')) {
                    settings_show_dialog(
                        window.i18n?.format_translate('common.warning') || '提示',
                        window.i18n?.format_translate('settings.setDefaultUacCancelled') || '已取消管理员权限请求，未更改默认打开方式',
                        'info'
                    );
                } else {
                    settings_show_dialog(
                        window.i18n?.format_translate('common.success') || '成功',
                        window.i18n?.format_translate('settings.setDefaultManual') || '部分关联已注册，请在系统设置中手动设置默认程序',
                        'info'
                    );
                }
            } finally {
                btnSetPdf.disabled = false;
                btnSetPdf.textContent = origText;
            }
        });
    }

    const btnSetWord = document.getElementById('btnSetWord');
    if (btnSetWord) {
        btnSetWord.addEventListener('click', async () => {
            if (!window.__TAURI__) return;
            const { invoke } = window.__TAURI__.core;
            const origText = btnSetWord.textContent;
            btnSetWord.disabled = true;
            btnSetWord.textContent = window.i18n?.format_translate('settings.setSetting') || '设置中...';
            try {
                await invoke('filetype_set_icons');
                settings_show_dialog(
                    window.i18n?.format_translate('common.success') || '成功',
                    window.i18n?.format_translate('settings.wordDefaultSetSuccess') || 'Word 文档已设置为默认打开方式',
                    'success'
                );
            } catch (e) {
                console.error('设置 Word 默认打开方式:', e);
                const errMsg = String(e?.message || e || '');
                if (errMsg.includes('UAC_CANCELLED')) {
                    settings_show_dialog(
                        window.i18n?.format_translate('common.warning') || '提示',
                        window.i18n?.format_translate('settings.setDefaultUacCancelled') || '已取消管理员权限请求，未更改默认打开方式',
                        'info'
                    );
                } else {
                    settings_show_dialog(
                        window.i18n?.format_translate('common.success') || '成功',
                        window.i18n?.format_translate('settings.setDefaultManual') || '部分关联已注册，请在系统设置中手动设置默认程序',
                        'info'
                    );
                }
            } finally {
                btnSetWord.disabled = false;
                btnSetWord.textContent = origText;
            }
        });
    }
    
    const btnReset = document.getElementById('btnReset');
    const modalOverlay = document.getElementById('modalOverlay');
    const modalCancel = document.getElementById('modalCancel');
    const modalConfirm = document.getElementById('modalConfirm');
    
    // 导出设置
    const btnExportSettings = document.getElementById('btnExportSettings');
    if (btnExportSettings && window.__TAURI__) {
        btnExportSettings.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                const { save } = window.__TAURI__.dialog;
                const { writeTextFile } = window.__TAURI__.fs;
                
                const result = await invoke('settings_fetch_all');
                const jsonStr = JSON.stringify(result.settings, null, 2);
                
                const filePath = await save({
                    defaultPath: 'viewstage-settings.json',
                    filters: [{ name: 'JSON', extensions: ['json'] }]
                });
                
                if (filePath) {
                    await writeTextFile(filePath, jsonStr);
                    console.log('设置已导出:', filePath);
                }
            } catch (error) {
                console.error('导出设置失败:', error);
                settings_show_dialog(window.i18n?.format_translate('settings.exportFailed') || '导出失败', String(error), 'error');
            }
        });
    }
    
    // 导入设置
    const btnImportSettings = document.getElementById('btnImportSettings');
    if (btnImportSettings && window.__TAURI__) {
        btnImportSettings.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                const { open } = window.__TAURI__.dialog;
                const { readTextFile } = window.__TAURI__.fs;
                
                const filePath = await open({
                    filters: [{ name: 'JSON', extensions: ['json'] }]
                });
                
                if (filePath) {
                    const jsonStr = await readTextFile(filePath);
                    const settings = JSON.parse(jsonStr);
                    
                await invoke('settings_save_all', { settings });
                    console.log('设置已导入:', filePath);
                    
                    // 重新加载页面以应用新设置
                    location.reload();
                }
            } catch (error) {
                console.error('导入设置失败:', error);
                settings_show_dialog(window.i18n?.format_translate('settings.importFailed') || '导入失败', String(error), 'error');
            }
        });
    }



    if (btnReset && modalOverlay && window.__TAURI__) {
        btnReset.addEventListener('click', () => {
            const modalTitle = modalOverlay.querySelector('.sp-modal-title');
            const modalMessage = modalOverlay.querySelector('.sp-modal-message');
            if (modalTitle && modalMessage) {
                modalTitle.textContent = window.i18n?.format_translate('settings.confirmReset') || '确认重置';
                modalMessage.textContent = window.i18n?.format_translate('settings.resetWarning') || '确定要重置应用吗？这将删除所有设置并重启应用。';
            }
            modalConfirm.dataset.action = 'reset';
            settings_show_modal(modalOverlay);
        });
        
        modalCancel.addEventListener('click', () => {
            settings_hide_modal(modalOverlay);
            delete modalConfirm.dataset.action;
        });
        
        modalOverlay.addEventListener('click', (e) => {
            if (e.target === modalOverlay) {
                settings_hide_modal(modalOverlay);
                delete modalConfirm.dataset.action;
            }
        });
        
        modalConfirm.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                const { getCurrentWebview } = window.__TAURI__.webview;
                const webview = getCurrentWebview();
                await webview.clearAllBrowsingData();
                await invoke('settings_delete_all');
            } catch (error) {
                console.error('重置失败:', error);
                settings_show_dialog(window.i18n?.format_translate('settings.saveFailed') || '保存失败', String(error), 'error');
                settings_hide_modal(modalOverlay);
            }
        });
    }
    
    // 缓存管理
    const cacheSizeEl = document.getElementById('cacheSize');
    const btnClearCache = document.getElementById('btnClearCache');
    
    async function settings_update_cache_size() {
        if (!window.__TAURI__) return;
        try {
            const { invoke } = window.__TAURI__.core;
            const size = await invoke('cache_fetch_size');
            if (cacheSizeEl) {
                if (size === 0) {
                    cacheSizeEl.textContent = '(0 B)';
                } else if (size < 1024) {
                    cacheSizeEl.textContent = `(${size} B)`;
                } else if (size < 1024 * 1024) {
                    cacheSizeEl.textContent = `(${(size / 1024).toFixed(1)} KB)`;
                } else if (size < 1024 * 1024 * 1024) {
                    cacheSizeEl.textContent = `(${(size / 1024 / 1024).toFixed(1)} MB)`;
                } else {
                    cacheSizeEl.textContent = `(${(size / 1024 / 1024 / 1024).toFixed(2)} GB)`;
                }
            }
        } catch (error) {
            console.error('获取缓存大小失败:', error);
        }
    }
    
    settings_update_cache_size();
    
    if (btnClearCache && window.__TAURI__) {
        btnClearCache.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                const result = await invoke('cache_delete_all');
                settings_show_dialog(window.i18n?.format_translate('settings.clearComplete') || '清除完成', result, 'success');
                settings_update_cache_size();
            } catch (error) {
                console.error('清除缓存失败:', error);
                settings_show_dialog(window.i18n?.format_translate('settings.clearFailed') || '清除失败', String(error), 'error');
            }
        });
    }
    
    // 自动清除缓存设置
    const autoClearCacheSelect = document.getElementById('autoClearCacheSelect');
    const autoClearCacheSelected = document.getElementById('autoClearCacheSelected');
    const autoClearCacheOptions = document.getElementById('autoClearCacheOptions');
    
    if (autoClearCacheSelect && autoClearCacheSelected && autoClearCacheOptions && window.__TAURI__) {
        autoClearCacheOptions.querySelectorAll('.sp-select-option').forEach(option => {
            option.addEventListener('click', async () => {
                const days = parseInt(option.dataset.value);
                autoClearCacheSelected.textContent = option.textContent;
                closeSelect(autoClearCacheSelect);
                
                if (days === 0) {
                    settings_show_dialog(window.i18n?.format_translate('common.warning') || '警告', window.i18n?.format_translate('errors.autoClearWarning') || '若关闭自动清理可能导致C盘异常，强烈建议打开自动清理功能', 'error');
                }
                await settings_save_all_local({ autoClearCacheDays: days });
            });
        });
    }
    
    // Word 转换缓存管理
    const wordCacheSizeEl = document.getElementById('wordCacheSize');
    const btnClearWordCache = document.getElementById('btnClearWordCache');
    
    async function settings_update_word_cache_size() {
        if (!window.__TAURI__) return;
        try {
            const { invoke } = window.__TAURI__.core;
            const size = await invoke('word_cache_fetch_size');
            if (wordCacheSizeEl) {
                if (size === 0) {
                    wordCacheSizeEl.textContent = '(0 B)';
                } else if (size < 1024) {
                    wordCacheSizeEl.textContent = `(${size} B)`;
                } else if (size < 1024 * 1024) {
                    wordCacheSizeEl.textContent = `(${(size / 1024).toFixed(1)} KB)`;
                } else if (size < 1024 * 1024 * 1024) {
                    wordCacheSizeEl.textContent = `(${(size / 1024 / 1024).toFixed(1)} MB)`;
                } else {
                    wordCacheSizeEl.textContent = `(${(size / 1024 / 1024 / 1024).toFixed(2)} GB)`;
                }
            }
        } catch (error) {
            console.error('获取 Word 转换缓存大小失败:', error);
        }
    }
    
    settings_update_word_cache_size();
    
    // 自动清理 Word 转换缓存（仅首次加载时执行）
    if (window.__TAURI__) {
        window.__TAURI__.core.invoke('word_cache_validate_auto_clear').catch(e => {
            console.error('自动清除 Word 转换缓存失败:', e);
        });
    }
    
    if (btnClearWordCache && window.__TAURI__) {
        btnClearWordCache.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                const result = await invoke('word_cache_delete_all');
                settings_show_dialog(window.i18n?.format_translate('settings.clearComplete') || '清除完成', result, 'success');
                settings_update_word_cache_size();
            } catch (error) {
                console.error('清除 Word 转换缓存失败:', error);
                settings_show_dialog(window.i18n?.format_translate('settings.clearFailed') || '清除失败', String(error), 'error');
            }
        });
    }
    
    // 自动清除 Word 转换缓存设置
    const autoClearWordCacheSelect = document.getElementById('autoClearWordCacheSelect');
    const autoClearWordCacheSelected = document.getElementById('autoClearWordCacheSelected');
    const autoClearWordCacheOptions = document.getElementById('autoClearWordCacheOptions');
    
    if (autoClearWordCacheSelect && autoClearWordCacheSelected && autoClearWordCacheOptions && window.__TAURI__) {
        autoClearWordCacheOptions.querySelectorAll('.sp-select-option').forEach(option => {
            option.addEventListener('click', async () => {
                const days = parseInt(option.dataset.value);
                autoClearWordCacheSelected.textContent = option.textContent;
                closeSelect(autoClearWordCacheSelect);
                await settings_save_all_local({ wordCacheClearDays: days });
            });
        });
    }
    
    // 打开日志目录
    const btnOpenLogDir = document.getElementById('btnOpenLogDir');

    // 小黑板开关
    const blackboardToggle = document.getElementById('blackboardEnabledToggle');
    if (blackboardToggle) {
        blackboardToggle.addEventListener('change', async () => {
            await settings_save_all_local({ blackboardEnabled: blackboardToggle.checked });
            const restartModal = document.getElementById('restartModal');
            const modalMessage = restartModal?.querySelector('.sp-modal-message');
            if (modalMessage) {
                modalMessage.textContent = window.i18n?.format_translate('settings.languageChanged') || '需要重启应用才能生效。';
            }
            if (restartModal) settings_show_modal(restartModal);
        });
    }

    // 遥测功能开关
    const telemetryToggle = document.getElementById('telemetryToggle');
    if (telemetryToggle) {
        telemetryToggle.addEventListener('change', async () => {
            await settings_save_all_local({ telemetryEnabled: telemetryToggle.checked });
        });
    }

    // 自动更新档位：一个下拉同时决定 检查 / 下载 / 退出时安装。
    // 保存后 settings-changed 会通知控制器与主页入口按新档位重排。
    const autoUpdateModeSelect = document.getElementById('autoUpdateModeSelect');
    const autoUpdateModeOptions = document.getElementById('autoUpdateModeOptions');
    if (autoUpdateModeSelect && autoUpdateModeOptions) {
        autoUpdateModeOptions.querySelectorAll('.sp-select-option').forEach(option => {
            option.addEventListener('click', async () => {
                // 预发布构建上「完全自动」不允许选中（Rust 安装前还会复核一次）。
                if (_build_prerelease === true && option.dataset.value === 'install') return;
                _auto_update_mode = option.dataset.value;
                settings_sync_auto_update_mode();
                closeSelect(autoUpdateModeSelect);
                await settings_save_all_local({ autoUpdateMode: option.dataset.value });
            });
        });
    }

    // 复杂文字兼容模式开关。新文档按此决定 pdf.js 是否启用系统字体，
    // 已打开的文档仍是打开时的取值（提示文案已写明需重新打开）。
    const systemFontFallbackToggle = document.getElementById('systemFontFallbackToggle');
    if (systemFontFallbackToggle) {
        systemFontFallbackToggle.addEventListener('change', async () => {
            await settings_save_all_local({ systemFontFallback: systemFontFallbackToggle.checked });
        });
    }

    // 实验性纯文字直排：只影响之后打开的文档，不做运行时热切换。
    const experimentalTextLayerToggle = document.getElementById('experimentalTextLayerToggle');
    if (experimentalTextLayerToggle) {
        experimentalTextLayerToggle.addEventListener('change', async () => {
            await settings_save_all_local({ experimentalTextLayer: experimentalTextLayerToggle.checked });
        });
    }

    // 高内存模式：保存后 settings-changed 会用当前档位重放 apply_perf_tier，立即生效
    const highMemoryModeToggle = document.getElementById('highMemoryModeToggle');
    if (highMemoryModeToggle) {
        highMemoryModeToggle.addEventListener('change', async () => {
            await settings_save_all_local({ highMemoryMode: highMemoryModeToggle.checked });
        });
    }

    // 极低配置模式：同上，settings-changed 重放 apply_perf_tier（与高内存模式互斥）
    const extremeLowSpecModeToggle = document.getElementById('extremeLowSpecModeToggle');
    if (extremeLowSpecModeToggle) {
        extremeLowSpecModeToggle.addEventListener('change', async () => {
            await settings_save_all_local({ extremeLowSpecMode: extremeLowSpecModeToggle.checked });
        });
    }

    if (btnOpenLogDir && window.__TAURI__) {
        btnOpenLogDir.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                const { openPath } = window.__TAURI__.opener;
                
                const logDir = await invoke('dir_fetch_log');
                
                await openPath(logDir);
            } catch (error) {
                console.error('打开日志目录失败:', error);
                settings_show_dialog(window.i18n?.format_translate('common.error') || '错误', window.i18n?.format_translate('settings.openLogDirFailed') || '打开日志目录失败', 'error');
            }
        });
    }
    
    const restartModal = document.getElementById('restartModal');
    const restartLater = document.getElementById('restartLater');
    const restartNow = document.getElementById('restartNow');
    
    if (restartModal && window.__TAURI__) {
        restartLater.addEventListener('click', () => {
            settings_hide_modal(restartModal);
        });
        
        restartModal.addEventListener('click', (e) => {
            if (e.target === restartModal) {
                settings_hide_modal(restartModal);
            }
        });
        
        restartNow.addEventListener('click', async () => {
            try {
                const { invoke } = window.__TAURI__.core;
                await invoke('app_restart_process');
            } catch (error) {
                console.error('重启失败:', error);
                settings_show_dialog(window.i18n?.format_translate('settings.saveFailed') || '保存失败', String(error), 'error');
            }
        });
    }
    
    let blobs = [];
    let animationId = null;
    let lastFrameTime = 0;
    const frameInterval = 33; // ~30 FPS
    
    function settings_calc_random_color() {
        const hue = Math.floor(Math.random() * 360);
        const saturation = 55 + Math.floor(Math.random() * 25);
        const lightness = 45 + Math.floor(Math.random() * 20);
        return `hsla(${hue}, ${saturation}%, ${lightness}%, 0.6)`;
    }
    
    function settings_create_blobs() {
        if (!auroraBg) return;
        
        auroraBg.replaceChildren();
        blobs = [];
        
        const blobCount = 5;
        const width = window.innerWidth;
        const height = window.innerHeight;
        
        for (let i = 0; i < blobCount; i++) {
            const blob = document.createElement('div');
            blob.className = 'sp-aurora-blob';
            
            const size = 400 + Math.random() * 300;
            blob.style.width = size + 'px';
            blob.style.height = size + 'px';
            blob.style.background = settings_calc_random_color();
            
            auroraBg.appendChild(blob);
            
            const x = Math.random() * width;
            const y = Math.random() * height;
            const angle = Math.random() * Math.PI * 2;
            const speed = 0.5 + Math.random() * 1.5;
            
            blobs.push({
                element: blob,
                x: x,
                y: y,
                vx: Math.cos(angle) * speed,
                vy: Math.sin(angle) * speed,
                speed: speed
            });
        }
    }
    
    function settings_update_blobs(currentTime) {
        if (currentTime - lastFrameTime < frameInterval) {
            animationId = requestAnimationFrame(settings_update_blobs);
            return;
        }
        lastFrameTime = currentTime;
        
        const width = window.innerWidth;
        const height = window.innerHeight;
        
        blobs.forEach(blob => {
            blob.x += blob.vx;
            blob.y += blob.vy;
            
            // 边界反弹
            if (blob.x < -200 || blob.x > width + 200) {
                blob.vx = -blob.vx;
                blob.x = Math.max(-200, Math.min(width + 200, blob.x));
            }
            if (blob.y < -200 || blob.y > height + 200) {
                blob.vy = -blob.vy;
                blob.y = Math.max(-200, Math.min(height + 200, blob.y));
            }
            
            blob.element.style.transform = `translate(${blob.x}px, ${blob.y}px)`;
        });
        
        animationId = requestAnimationFrame(settings_update_blobs);
    }
    
    function settings_start_aurora() {
        if (blobs.length === 0) {
            settings_create_blobs();
        }
        if (!animationId) {
            lastFrameTime = 0;
            settings_update_blobs(performance.now());
        }
    }
    
    function settings_hide_aurora() {
        if (animationId) {
            cancelAnimationFrame(animationId);
            animationId = null;
        }
    }
    
    const sidebarBtns = document.querySelectorAll('#settingsPanel .sidebar-item');
    const pages = document.querySelectorAll('.sp-page');
    
    function settings_show_page(pageId) {
        pages.forEach(page => page.classList.remove('sp-active'));
        const targetPage = document.getElementById(pageId);
        if (targetPage) {
            targetPage.classList.add('sp-active');
        }
        
        if (auroraBg) {
            const showAurora = window.ThemeManager?.theme_fetch_aurora_effect?.() ?? true;
            if ((pageId === 'pageAbout' || pageId === 'pageUpdate') && showAurora) {
                settings_start_aurora();
                auroraBg.classList.add('sp-active');
            } else {
                auroraBg.classList.remove('sp-active');
                settings_hide_aurora();
            }
        }

        const btnAbout = document.getElementById('btnAbout');
        if (btnAbout) {
            if (pageId === 'pageUpdate') {
                const icon = btnAbout.querySelector('.btn-icon img');
                if (icon) icon.setAttribute('data-icon', 'arrow-left-short');
                const text = btnAbout.querySelector('.btn-text');
                if (text) text.textContent = '返回';
            } else {
                const icon = btnAbout.querySelector('.btn-icon img');
                if (icon) icon.setAttribute('data-icon', 'about');
                const text = btnAbout.querySelector('.btn-text');
                if (text) {
                    text.textContent = window.i18n?.format_translate('settings.about') || '关于';
                }
            }
            window.ThemeManager?.theme_load_icons?.();
        }
    }

    sidebarBtns.forEach(btn => {
        btn.addEventListener('click', () => {
            sidebarBtns.forEach(b => b.classList.remove('sp-active'));
            btn.classList.add('sp-active');
            
            const pageMap = {
                'btnApp': 'pageApp',
                'btnStorage': 'pageStorage',
                'btnCanvas': 'pageCanvas',
                'btnSource': 'pageSource',
                'btnDocReader': 'pageDocReader',
                'btnAnnotation': 'pageAnnotation',
                'btnTheme': 'pageTheme',
                'btnAbout': 'pageAbout'
            };
            
            const pageId = pageMap[btn.id];
            if (pageId) {
                settings_show_page(pageId);
            }
        });
    });

    const btnUpdate = document.getElementById('btnUpdate');
    if (btnUpdate) {
        btnUpdate.addEventListener('click', () => {
            settings_show_page('pageUpdate');
            setupCheckUpdate();
        });
    }

    // ==================== 更新功能（OOBE 风格） ====================

    let _latestRelease = null;
    let _downloadFilePath = null;
    let _downloadCancelled = false;
    let _updateChecked = false;
    let _updateResult = null;
    let _channel_bound = false;
    // 更新检查单飞：快速重复进更新页 / 检查中切通道时，不能让旧通道的结果
    // 后到覆盖新通道，也不能并发发两条 checkForUpdate。
    let _updateChecking = false;
    let _checkPending = false;
    let _checkSeq = 0;

    const _upd = {
        banner: document.getElementById('updateBanner'),
        notes: document.getElementById('updateNotes'),
        status: document.getElementById('updateStatus'),
        progress: document.getElementById('updateDownloadProgress'),
        progressBar: document.getElementById('updateProgressBar'),
        progressText: document.getElementById('updateProgressText'),
        btnDownload: document.getElementById('btnUpdateDownload'),
        appInfo: document.getElementById('updateAppInfo'),
    };

    function _resetUpdateUI() {
        _upd.banner.style.display = 'none';
        _upd.banner.className = 'sp-update-banner';
        _upd.notes.style.display = 'none';
        _upd.notes.replaceChildren();
        _upd.progress.style.display = 'none';
        _upd.btnDownload.style.display = 'none';
        _upd.appInfo.style.display = 'none';
        _downloadCancelled = false;
        _latestRelease = null;
        _downloadFilePath = null;
        // 不要在这里给按钮再挂 onclick：下载点击已经在下方用 addEventListener
        // 绑过一次。onclick 不会替换那个监听器，而 _startDownload 里的
        // .click() 会同时触发两者 → 同步无限递归（切过通道后必现栈溢出 +
        // 每层挂起的监听器各自再下载一次）。
    }

    /**
     * 后台静默下载已完成（updater 路径的暂存包）时，「下载更新」按钮直接变
     * 「立即安装」，点它调 autoUpdate.install() —— 绝不再走一次完整下载。
     * 这个哨兵不是文件路径，不能传给 update_install_release。
     */
    const AUTO_READY_MARK = 'auto:ready';
    let _auto_state = null;

    /** 把自动更新控制器的状态反映到更新页（下载中 / 已就绪 / 回到可下载）。 */
    function _apply_auto_update_state(st) {
        if (!st || !_latestRelease?.has_update) return;
        if (st.phase === 'downloading') {
            _upd.progress.style.display = '';
            _upd.btnDownload.style.display = 'none';
            _upd.progressBar.value = st.progress || 0;
            _upd.progressText.textContent = Math.round(st.progress || 0) + '%';
            return;
        }
        if (st.phase === 'ready') {
            _upd.progress.style.display = 'none';
            _downloadFilePath = AUTO_READY_MARK;
            _upd.btnDownload.style.display = '';
            _upd.btnDownload.disabled = false;
            _upd.btnDownload.textContent = window.i18n?.format_translate('settings.installNow') || '立即安装';
            _upd.banner.className = 'sp-update-banner banner-latest';
            _upd.banner.textContent = window.i18n?.format_translate('settings.updateDownloadedHint') || '新版本已下载完成，点击「立即安装」重启后生效';
            _upd.banner.style.display = '';
            return;
        }
        // 其它阶段（idle / 检查失败后重试等）：回到「可下载」状态，清掉哨兵，
        // 否则按钮会一直以为有就绪的包可装。
        if (_downloadFilePath === AUTO_READY_MARK) {
            _downloadFilePath = null;
            _upd.btnDownload.textContent = window.i18n?.format_translate('settings.downloadUpdate') || '下载更新';
        }
    }

    // 控制器是 main.js 建的，面板初始化时可能已经在跑了；订阅越晚，状态越新。
    // init_settings_panel 失败会重置 Promise、下次打开重跑本函数；不退订
    // 就会每重试一次多一个 _apply_auto_update_state 闭包写同一批 DOM。
    if (_auto_unsub) {
        try { _auto_unsub(); } catch (_) {}
        _auto_unsub = null;
    }
    if (window.autoUpdate?.subscribe) {
        _auto_state = window.autoUpdate.get_state?.() || null;
        _auto_unsub = window.autoUpdate.subscribe((st) => {
            _auto_state = st;
            _apply_auto_update_state(st);
        }) || null;
    }

    /**
     * 通道选择：正式版 / 预发布版。
     * 从设置读，用户改了就落盘 —— 切换后必须重新检查（`_updateChecked` 复位），
     * 否则面板会拿上一个通道的结论继续显示。
     */
    /** 从自定义下拉框当前选中项读通道（.sp-selected 的 data-value）。 */
    function _update_channel() {
        const sel = document.getElementById('updateChannelSelect');
        const chosen = sel?.querySelector('.sp-select-option.sp-selected');
        return chosen?.dataset.value === 'prerelease' ? 'prerelease' : 'stable';
    }

    function _setup_update_channel() {
        const sel = document.getElementById('updateChannelSelect');
        const selected = document.getElementById('updateChannelSelected');
        const options = document.getElementById('updateChannelOptions');
        if (!sel || !selected || !options) return;
        // 回显：统一走 _render_update_channel，避免静态 data-i18n 或异步加载
        // 把选中文案拍回「正式版」。
        _render_update_channel();
        // 每次进更新页都会调 setupCheckUpdate → 这里。重复绑定会让一次点击
        // 触发 N 次「保存 + 重新检查」，请求量翻 N 倍。
        if (_channel_bound) return;
        _channel_bound = true;
        options.addEventListener('click', async (e) => {
            const opt = e.target.closest('.sp-select-option');
            if (!opt || !sel.contains(opt) && !options.contains(opt)) return;
            const channel = opt.dataset.value === 'prerelease' ? 'prerelease' : 'stable';
            options.querySelectorAll('.sp-select-option').forEach(o => {
                const on = o === opt;
                o.classList.toggle('sp-selected', on);
                o.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            selected.textContent = opt.textContent;
            window.settings_close_select?.(sel);
            const saved = await settings_save_all_local({ updateChannel: channel });
            if (!saved) {
                // 没落盘就不能让界面停在未保存的通道上：回显回已保存值，
                // 也不按这个通道重查（否则本次会话的结论与下次启动不一致）。
                settings_show_dialog(
                    window.i18n?.format_translate('settings.saveFailed') || '保存失败',
                    window.i18n?.format_translate('settings.saveFailedRetry') || '保存设置失败，请重试',
                    'error'
                );
                _render_update_channel();
                return;
            }
            // 通道变了，之前的结论作废，重新检查
            _updateChecked = false;
            _updateResult = null;
            // 让在途的旧通道检查失效（其结论即使后到也不能写进 UI）。
            _checkSeq++;
            _resetUpdateUI();
            setupCheckUpdate();
        });
    }

    // 旧残留横幅：把真正的 i18n 注入控制器（否则文案永远是中文兜底）。
    // 按钮的 click 由控制器自己绑，避免设置面板里再散一份 UI 逻辑。
    const _legacyCtl = create_legacy_install_controller({
        translate: (key, params) => {
            const v = window.i18n?.format_translate?.(key, params);
            return (typeof v === 'string' && v && v !== key) ? v : '';
        },
    });

    function setupCheckUpdate() {
        _setup_update_channel();
        // 旧 perMachine 残留提示：检测失败静默，不阻塞更新检查
        _legacyCtl.check();
        if (_updateChecked) {
            _showUpdateResult(_updateResult);
        } else {
            // 用 <div> 而不是 <progress>：WebView2 里原生 <progress> 即便
            // appearance:none 仍显示成方块/立方体，CSS 的 border-radius + 旋转动画
            // 对它无效。普通 div 才能画出真正的圆环 spinner。
            const spinner = document.createElement('div');
            spinner.className = 'sp-spinner';
            spinner.setAttribute('role', 'progressbar');
            spinner.setAttribute('aria-label', 'Loading');
            const checkingText = document.createElement('div');
            checkingText.className = 'sp-update-text';
            checkingText.textContent = window.i18n?.format_translate('settings.checkingForUpdates') || '检查更新...';
            _upd.status.replaceChildren(spinner, checkingText);
            _doCheckUpdate();
        }
    }

    // 供主页入口跳转用：复用同一个 show + check 流程，不重复请求。
    _open_update_page = () => {
        settings_show_page('pageUpdate');
        setupCheckUpdate();
    };

    async function _doCheckUpdate() {
        if (_updateChecking) {
            // 通道可能刚被切走：记下待办，上一轮结束后按新通道重新查。
            _checkPending = true;
            return;
        }
        _updateChecking = true;
        const seq = ++_checkSeq;
        try {
            // ⚠️ 不能写 `const { result } = await ...` —— checkForUpdate 直接
            // 返回结果对象，没有外层 result 字段，解构出来恒为 undefined，
            // `if (!result)` 会把每次检查都判成失败。verify/update-resolve.mjs
            // 有对应守卫（真跑 checkForUpdate 并比对调用点的读法）。
            const channel = _update_channel();
            const result = await checkForUpdate({ channel });
            if (seq !== _checkSeq) return; // 期间切了通道：旧结论作废
            _updateChecked = true;
            _updateResult = result;
            _showUpdateResult(result);
        } catch (err) {
            if (seq !== _checkSeq) return;
            console.warn('Update check failed:', err);
            // 失败不是「已得出结论」：不能缓存它。缓存后重新进入更新页只会
            // 再显示同一条错误横幅，而页面上没有任何重试入口，用户只能切通道
            // 或重启应用。保持 false，下次进入（或切通道）就会真的重查。
            _updateChecked = false;
            _updateResult = null;
            _upd.status.replaceChildren();
            _upd.banner.className = 'sp-update-banner banner-error';
            _upd.banner.textContent = err
                ? String(err)
                : (window.i18n?.format_translate('settings.updateCheckFailedDetail') || '检查更新失败，请稍后重试');
            _upd.banner.style.display = '';
        } finally {
            _updateChecking = false;
            if (_checkPending) {
                _checkPending = false;
                _doCheckUpdate();
            }
        }
    }

    /**
     * 远端更新说明来自分发 API，属于不可信输入。写进 DOM 前必须过白名单。
     * 三档引擎、同一份白名单：原生 Sanitizer(setHTML) → DOMPurify → 本地
     * DOMParser 白名单（无网络、无依赖，自己实现）。绝不把原始字符串塞进 innerHTML。
     */
    // Sanitizer API 的元素名按规范是小写；本地 DOMParser 兜底仍按 tagName.toUpperCase()
    // 比对，因此保留大写集合供后者使用（见 settings_sanitize_fragment）。
    const CHANGELOG_ELEMENTS = ['h3', 'h4', 'p', 'ul', 'ol', 'li', 'strong', 'code', 'a', 'br', 'em'];
    const CHANGELOG_ELEMENTS_UPPER = CHANGELOG_ELEMENTS.map(t => t.toUpperCase());
    const CHANGELOG_ATTRS = ['href', 'title', 'class'];

    /**
     * href 值的协议白名单（本地兜底与原生 Sanitizer 两条路径共用）。
     * 先去掉控制字符（java\nscript: 这类绕过），再走正向白名单。
     */
    function settings_safe_update_href(value) {
        const v = String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
        return /^(?:https?:\/\/|mailto:|\/|\.{1,2}\/|#)/i.test(v);
    }

    /**
     * 原生 Sanitizer 路径的补刀：它只按标签/属性名过滤，不看属性值。
     * href 的协议与 class 的取值必须和本地兜底同一口径，否则同一份更新日志
     * 在支持 Sanitizer 的 WebView 上会留下可点击的 `javascript:` 链接、
     * 以及远端任意指定的 class。
     */
    function settings_scrub_sanitized_html(root) {
        if (!root || typeof root.querySelectorAll !== 'function') return;
        root.querySelectorAll('a[href]').forEach(a => {
            if (!settings_safe_update_href(a.getAttribute('href'))) a.removeAttribute('href');
        });
        root.querySelectorAll('[class]').forEach(el => {
            // 只保留渲染器自己用到的类名，不照单全收远端 class
            const keep = String(el.getAttribute('class') || '').split(/\s+/).filter(c => c === 'changelog-empty');
            if (keep.length) el.setAttribute('class', keep.join(' '));
            else el.removeAttribute('class');
        });
    }

    function settings_sanitize_fragment(input) {
        const raw = typeof input === 'string' ? input : '';
        const doc = new DOMParser().parseFromString(raw, 'text/html');
        const allowed = new Set(CHANGELOG_ELEMENTS_UPPER);
        const frag = document.createDocumentFragment();

        function copy(from, to) {
            for (const node of Array.from(from.childNodes)) {
                if (node.nodeType === 3) {
                    to.appendChild(document.createTextNode(node.nodeValue));
                    continue;
                }
                if (node.nodeType !== 1) continue; // 注释等一律丢弃
                const tag = node.tagName.toUpperCase();
                // 脚本/样式容器连文本一起丢，避免把代码当文案显示。
                if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'IFRAME' || tag === 'OBJECT') continue;
                if (allowed.has(tag)) {
                    const el = document.createElement(tag.toLowerCase());
                    for (const attr of Array.from(node.attributes)) {
                        const name = attr.name.toLowerCase();
                        if (!CHANGELOG_ATTRS.includes(name)) continue; // on*, src, style 全丢
                        if (name === 'href') {
                            if (settings_safe_update_href(attr.value)) el.setAttribute('href', attr.value);
                        } else if (name === 'class') {
                            // 只保留渲染器自己用到的类名，不照单全收远端 class
                            const keep = attr.value.split(/\s+/).filter(c => c === 'changelog-empty');
                            if (keep.length) el.setAttribute('class', keep.join(' '));
                        } else {
                            el.setAttribute(name, attr.value);
                        }
                    }
                    copy(node, el);
                    to.appendChild(el);
                } else {
                    // 未知包裹元素：丢标签，保留其已净化的文本子节点。
                    copy(node, to);
                }
            }
        }
        copy(doc.body, frag);
        return frag;
    }

    function sanitize_html(targetEl, html) {
        if (!targetEl) return;
        const raw = typeof html === 'string' ? html : '';
        // (a) 原生 HTML Sanitizer API
        if (typeof Element !== 'undefined' && typeof Element.prototype.setHTML === 'function' && typeof Sanitizer !== 'undefined') {
            try {
                targetEl.setHTML(raw, {
                    sanitizer: new Sanitizer({ elements: CHANGELOG_ELEMENTS, attributes: CHANGELOG_ATTRS })
                });
                settings_scrub_sanitized_html(targetEl);
                return;
            } catch (_) { /* 当前 WebView 未实现或配置不兼容，继续兜底 */ }
        }
        // (b) DOMPurify（若页面恰好引入）
        if (window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
            try {
                const clean = window.DOMPurify.sanitize(raw, { RETURN_TRUSTED_TYPE: false });
                targetEl.replaceChildren(settings_sanitize_fragment(clean));
                return;
            } catch (_) { /* 继续本地兜底 */ }
        }
        // (c) 本地 DOMParser 白名单
        targetEl.replaceChildren(settings_sanitize_fragment(raw));
    }

    // 安全地渲染更新日志：优先用全局 renderMarkdownSimple（index.html 已引入），
    // 若脚本未加载则退化为纯文本转义，避免 ReferenceError 导致整次检查失败。
    // 输出仍是 HTML 字符串，但最终由 sanitize_html() 净化后才落 DOM。
    function _render_changelog(md) {
        // 远端 changelog 是任意 JSON：非字符串会让下面的纯文本兜底也抛
        // TypeError，于是一次成功的检查被上层 catch 成「检查更新失败」。
        const text = typeof md === 'string' ? md : (md == null ? '' : String(md));
        try {
            if (typeof renderMarkdownSimple === 'function') {
                return renderMarkdownSimple(text);
            }
        } catch (_) { /* 落到下面的纯文本兜底 */ }
        const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        return esc ? '<p>' + esc + '</p>' : '<p class="changelog-empty">暂无更新说明</p>';
    }

    /**
     * 渲染更新日志区域。
     *
     * 此前取不到 changelog 就把 #updateNotes 整块 display:none —— 用户看到的是
     * 一块什么都没有的区域，和网络加载失败完全无法区分。现在内容为空时保留
     * 面板并给出明确提示；接口里本就带着的 GitHub Release 地址也一并展示，
     * 让「到 GitHub 看完整说明」成为可用出口（不直连 GitHub API）。
     *
     * 内容直接摊在 #updateNotes 上，不再套一层容器：`.sp-release-notes-content`
     * 自己也是一块带背景/内边距的卡片，套在 `.sp-release-notes` 里就是双层盒，
     * 内层盒的滚动与最大高度还要和外层各配一套，纯属多余。
     */
    function _show_notes(result) {
        const notes = _upd.notes;
        if (!notes) return;
        if (!result || result.channel_empty) {
            notes.replaceChildren();
            notes.style.display = 'none';
            return;
        }
        notes.style.display = '';

        if (result.release_notes) {
            sanitize_html(notes, _render_changelog(result.release_notes));
        } else {
            const empty = document.createElement('p');
            empty.className = 'sp-release-notes-placeholder';
            empty.textContent = window.i18n?.format_translate('settings.clickToCheck') || '暂无更新说明';
            notes.replaceChildren(empty);
        }

        // 远端地址只接受 GitHub 上的 release 页面，避免把不可信协议塞进 href
        const url = typeof result.release_url === 'string' ? result.release_url : '';
        if (/^https:\/\/github\.com\//i.test(url)) {
            const link = document.createElement('a');
            link.className = 'sp-release-notes-link';
            link.href = url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = 'GitHub Release ↗';
            notes.appendChild(link);
        }
    }

    function _showUpdateResult(result) {
        _upd.status.replaceChildren();

        if (!result) {
            _upd.banner.className = 'sp-update-banner banner-error';
            _upd.banner.textContent = window.i18n?.format_translate('settings.updateCheckFailedDetail') || '检查更新失败，请稍后重试';
            _upd.banner.style.display = '';
            return;
        }

        _upd.appInfo.style.display = '';
        _show_build_identity(result);

        // 该通道没有版本（例如没有领先的预发布版）—— 不是失败，别弹红色横幅
        if (result.channel_empty) {
            _upd.banner.className = 'sp-update-banner banner-latest';
            _upd.banner.textContent = window.i18n?.format_translate('settings.noVersionOnChannel') || '该通道当前没有可用版本';
            _upd.banner.style.display = '';
            _show_notes(result);
            return;
        }

        if (result.has_update) {
            _upd.banner.style.display = 'none';
            _show_notes(result);
            _latestRelease = result;
            // 有新版但服务端没镜像本平台的包 —— 必须区别于「可更新」，
            // 否则用户点下载才报错，且不知道是分发侧的问题
            if (result.package_missing) {
                _upd.btnDownload.style.display = 'none';
                _upd.banner.className = 'sp-update-banner banner-error';
                _upd.banner.textContent = window.i18n?.format_translate('settings.updateNoPackage') || '发现新版本，但服务端暂未提供当前平台的安装包';
                _upd.banner.style.display = '';
            } else {
                _upd.btnDownload.style.display = '';
                _upd.btnDownload.textContent = window.i18n?.format_translate('settings.downloadUpdate') || '下载更新';
                // 后台可能已经静默下载完了：按钮要直接变「立即安装」。
                _apply_auto_update_state(_auto_state);
            }
        } else {
            _upd.banner.className = 'sp-update-banner banner-latest';
            _upd.banner.textContent = window.i18n?.format_translate('settings.alreadyLatest') || '当前已是最新版本';
            _upd.banner.style.display = '';
            _show_notes(result);
        }
    }

    /**
     * 显示当前构建身份。
     * 预发布构建必须显式标出来：Cargo 版本与正式版完全相同（都是 0.3.0），
     * 只显示版本号的话，测试版用户看不出自己跑的不是正式版。
     */
    function _show_build_identity(result) {
        const el = document.getElementById('updateBuildInfo');
        if (!el) return;
        const v = result?.current_version || '';
        const t = window.i18n?.format_translate('settings.updateCurrentVersion') || '当前版本';
        if (result?.current_is_prerelease) {
            const pre = window.i18n?.format_translate('settings.prereleaseBadge') || '预发布版';
            el.textContent = `${t} ${v} (${pre} ${result.current_tag || ''})`.trim();
        } else {
            el.textContent = `${t} ${v}`;
        }
    }

    _upd.btnDownload?.addEventListener('click', async () => {
        if (!_latestRelease || !_latestRelease.package) return;

        if (_downloadFilePath) {
            _startInstall();
            return;
        }

        try {
            _upd.btnDownload.style.display = 'none';
            _upd.progress.style.display = '';
            _upd.progressBar.value = 0;
            _upd.progressText.textContent = '0%';

            offProgress();
            await onProgress((p) => {
                if (_downloadCancelled) return;
                _upd.progressBar.value = p;
                _upd.progressText.textContent = Math.round(p) + '%';
            });

            _downloadFilePath = await startDownload(_latestRelease);

            offProgress();

            _upd.progress.style.display = 'none';
            _upd.btnDownload.style.display = '';
            _upd.btnDownload.disabled = false;
            _upd.btnDownload.textContent = window.i18n?.format_translate('settings.installNow') || '立即安装';
        } catch (err) {
            console.error('Download failed:', err);
            _upd.btnDownload.style.display = '';
            _upd.btnDownload.disabled = false;
            _upd.btnDownload.textContent = window.i18n?.format_translate('settings.downloadUpdate') || '下载更新';
            _upd.progress.style.display = 'none';
        }
    });

    async function _startInstall() {
        if (!_downloadFilePath) return;
        try {
            _upd.btnDownload.disabled = true;
            _upd.btnDownload.textContent = window.i18n?.format_translate('settings.installing') || '正在安装...';
            // 后台静默下载已完成：装暂存包，不再重下。
            // 暂存包不在时（进程重启过）install() 抛错，下面回落到完整流程。
            if (_downloadFilePath === AUTO_READY_MARK && window.autoUpdate?.install) {
                try {
                    await window.autoUpdate.install();
                    return;
                } catch (e) {
                    console.warn('暂存安装包不可用，回退到完整下载安装:', e);
                    _downloadFilePath = null;
                    _upd.btnDownload.click();
                    return;
                }
            }
            await installDownload(_downloadFilePath);
        } catch (error) {
            console.error('安装更新失败:', error);
            _upd.btnDownload.disabled = false;
            _upd.btnDownload.textContent = window.i18n?.format_translate('settings.installNow') || '立即安装';
            settings_show_dialog(window.i18n?.format_translate('settings.installFailed') || '安装失败', String(error), 'error');
        }
    }

    const linkGithub = document.getElementById('linkGithub');
    if (linkGithub && window.__TAURI__) {
        linkGithub.addEventListener('click', (e) => {
            e.preventDefault();
            window.__TAURI__.opener.openUrl('https://github.com/SECTL/ViewPDF');
        });
    }

    const linkLicense = document.getElementById('linkLicense');
    if (linkLicense && window.__TAURI__) {
        linkLicense.addEventListener('click', (e) => {
            e.preventDefault();
            window.__TAURI__.opener.openUrl('https://github.com/SECTL/ViewPDF?tab=Apache-2.0-1-ov-file');
        });
    }

    // ==================== 开发者选项 ====================
    let dev_loaded = false;

    function developer_options_activate(navigate) {
        const devBtn = document.getElementById('btnDevOptions');
        const devPage = document.getElementById('pageDevOptions');
        if (!devBtn || !devPage) return;
        devBtn.style.display = '';
        if (dev_loaded) {
            // 已加载过：仅确保按钮可见/可再次进入，不重复绑事件、不重复插脚本
            if (navigate) devBtn.click();
            return;
        }
        dev_loaded = true;

        devBtn.addEventListener('click', () => {
            sidebarBtns.forEach(b => b.classList.remove('sp-active'));
            devBtn.classList.add('sp-active');
            settings_show_page('pageDevOptions');
        });

        const script = document.createElement('script');
        script.src = './modules/developer/developer-options.js';
        script.onload = () => {
            if (typeof developer_options_init === 'function') {
                developer_options_init();
            }
            if (navigate) {
                devBtn.click();
            }
        };
        document.body.appendChild(script);
    }

    /**
     * 开发者模式开/关的唯一 UI 入口，供开发者选项页内的开关调用。
     * 关闭时：隐藏侧栏按钮、复位 dev_loaded（下次开启能重新绑定）、
     * 若当前正停在开发者页则跳回关于页——否则关掉后页面还开着、入口又没了，
     * 表现为「关不掉/再也打不开」。
     */
    window.developer_options_set_active = (enabled, navigate = false) => {
        const devBtn = document.getElementById('btnDevOptions');
        if (enabled) {
            developer_options_activate(navigate);
            return;
        }
        if (devBtn) devBtn.style.display = 'none';
        dev_loaded = false;
        const activeBtn = document.querySelector('#settingsPanel .sidebar-item.sp-active');
        if (activeBtn?.id === 'btnDevOptions') {
            sidebarBtns.forEach(b => b.classList.remove('sp-active'));
            document.getElementById('btnAbout')?.classList.add('sp-active');
            settings_show_page('pageAbout');
        }
    };

    // 点击关于页图标5次打开
    let dev_click_count = 0;
    const logoIcon = document.querySelector('.sp-logo-icon');
    if (logoIcon) {
        logoIcon.style.cursor = 'pointer';
        logoIcon.addEventListener('click', () => {
            dev_click_count++;
            if (dev_click_count >= 5) {
                dev_click_count = 0;
                developer_options_activate(true);
                settings_save_all_local({ developerMode: true });
            }
        });
    }

    settings_show_page('pageApp');
    document.getElementById('btnApp')?.classList.add('sp-active');
}
