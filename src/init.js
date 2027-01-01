/**
 * ViewPDF 初始化 —— 文件管理
 */
import ThemeManager from './themes/theme.js';
import * as Eraser from './modules/eraser/eraser.js';
// 侧载导入，只为把 window.ViewPDFDev 挂上。
//
// ⚠️ 必须在这里、也就是**主窗口启动就加载**的地方导入，不能只靠消费方
// （设置面板 / 更新模块）间接带进来：那两个都是懒加载的 —— 设置面板要用户
// 打开才 `import()`，于是应用刚启动、控制台里敲 `ViewPDFDev.setVersion(...)`
// 只会得到 `ViewPDFDev is not defined`。而这恰恰是它唯一的使用场景：
// 开发者打开控制台就是为了在**还没进设置面板**的时候改版本看效果。
// 本模块无副作用（除注册全局），挂进来没有代价。
import './modules/build-identity.js';
// 缩放白屏探针：只在控制台命令开启后才跑（默认零成本），见模块头注释。
import { init_zoom_blank_probe } from './modules/perf/zoom-blank-probe.js';

console.log('[init] module loaded, readyState:', document.readyState);
init_zoom_blank_probe();

let currentView = 'recent'; // 'recent' | 'starred'

// 星标状态管理（缓存避免每次 is_starred 重复 JSON.parse）
let _starredCache = null;
function get_starred_set() {
    if (_starredCache) return _starredCache;
    try {
        _starredCache = new Set(JSON.parse(localStorage.getItem('starred_files') || '[]'));
    } catch(e) { _starredCache = new Set(); }
    return _starredCache;
}
function save_starred_set(set) {
    localStorage.setItem('starred_files', JSON.stringify([...set]));
    _starredCache = set;
}
function toggle_starred(path) {
    const set = get_starred_set();
    if (set.has(path)) set.delete(path); else set.add(path);
    save_starred_set(set);
    return set.has(path);
}
function is_starred(path) {
    return get_starred_set().has(path);
}

// pdf.js 的渲染取消在本应用里是**结构性预期**：翻页/滚动/强制重渲染/虚拟化卸载/
// 关文档都会 cancel 在途 RenderTask，pdf.js 于是抛 RenderingCancelledException。
// 我们把每个自己创建的 task.promise 都挂了 noop catch，但 pdf.js 内部
// （InternalRenderTask.#eo、PDFPageProxy._destroy() 的 Promise.all、以及
// PDFPageProxy.render 里 Promise.all([displayReadyCapability, l]) 的派生链）
// 仍有路径把取消异常曝到 window。真机实测：滚到第 18/19 页时刷出
// `Uncaught (in promise) RenderingCancelledException`，页面本身渲染正常。
// 因此这里对**只有** RenderingCancelledException 的未处理拒绝做兜底：
// 不 preventDefault 之外的任何处理、绝不吞其它类型的拒绝（真 bug 照常上报）。
window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    if (r && r.name === 'RenderingCancelledException') e.preventDefault();
});

// pdf.js 由 main_preload_pdfjs 在启动空闲时统一预加载（见 main_init_all）。
// 若此刻已经就绪（预加载先于本段执行 / 测试环境），立即配置 workerSrc 与 verbosity。
if (window.pdfjsLib) window.main_init_pdfjs();

// ---- 启动闪屏（移植自 ViewStage）----
// 向 splashscreen 窗口发射启动进度事件（闪屏关闭后静音，避免无意义 IPC）。
// progress 为 0-100 的真实完成度（按初始化各阶段实际耗时加权），不是动画假进度。
function app_emit_splash_progress(step, message, progress) {
    if (window.__TAURI__ && !window.__splashHidden) {
        const emit = window.__TAURI__.event?.emit;
        if (emit) {
            emit('splash-progress', { step, message, progress })
                .catch(e => console.warn('[init] 发射启动进度失败:', e));
        }
    }
}

// 真实进度累加器：每完成一段真实工作 +delta，随事件发送。
// 权重按各阶段实测耗时比例分配（settings/i18n ≈ 18%，DOM/主题 ≈ 30%，恢复文档 ≈ 22%）。
let __splash_percent = 0;
function app_splash_advance(delta, message, step) {
    __splash_percent = Math.min(100, __splash_percent + delta);
    app_emit_splash_progress(step, message, Math.round(__splash_percent * 10) / 10);
}

// 关闭闪屏并拉起主窗口。showMain=false 用于 OOBE 首启路径：只关闪屏，
// 主窗口保持隐藏（Rust setup 里已 hide），由 OOBE 窗口独占显示。
async function main_hide_splashscreen(showMain = true) {
    if (!window.__TAURI__ || window.__splashHidden) return;
    try {
        const t_splash = performance.now();
        await window.__TAURI__.core.invoke('window_hide_splashscreen', { showMain });
        window.__splashHidden = true; // 仅在成功后静音进度事件，失败时闪屏仍可显示诊断
        console.log(`[init] window_hide_splashscreen done in ${(performance.now() - t_splash).toFixed(0)}ms`);
    } catch (e) {
        console.warn('[init] window_hide_splashscreen failed:', e);
    }
}

// 恢复文档的等待上限：卡死的损坏文档不能把用户永远困在启动页
const RESTORE_WAIT_TIMEOUT_MS = 10000;

// 初始化缓存路径（并行获取）
async function dir_init_cache_path() {
    if (window.__TAURI__) {
        try {
            const [cacheDir, configDir] = await Promise.all([
                window.__TAURI__.core.invoke('dir_fetch_cache'),
                window.__TAURI__.core.invoke('dir_fetch_config'),
            ]);
            window.cacheDir = cacheDir;
            window.configDir = configDir;
        } catch (error) {
            console.error('获取缓存目录失败:', error);
        }
    }
}

// 缓存 DOM 元素引用
function dom_init_all() {
    const dom = window.dom;
    dom.canvasContainer = document.getElementById('canvasContainer');
    dom.canvasWrapper = document.getElementById('canvasWrapper');
    dom.imageElement = document.getElementById('imageElement');
    dom.startupScreen = document.getElementById('startupScreen');
    dom.recentFileList = document.getElementById('recentFileList');
    dom.recentFileEmpty = document.getElementById('recentFileEmpty');
    
    // 侧边栏按钮
    dom.sideImportPdf = document.getElementById('sideImportPdf');
    dom.sideRecent = document.getElementById('sideRecent');
    dom.sideStarred = document.getElementById('sideStarred');
    dom.sideSettings = document.getElementById('sideSettings');
    
    // 顶栏按钮（「切换主题」按钮随主题包模型一起取消，不再有对应 DOM 与 API）
    dom.btnGlobalSettings = document.getElementById('btnGlobalSettings');

    // 文档阅读器面板
    dom.documentReaderPanel = document.getElementById('documentReaderPanel');
    dom.docReaderScrollContainer = document.getElementById('docReaderScrollContainer');

    if (!dom.canvasContainer) {
        console.error('必需的元素未找到');
        return false;
    }

    return true;
}

// 加载设置，返回 settings 对象供后续复用
async function settings_load_config() {
    if (window.__TAURI__) {
        try {
            const { invoke } = window.__TAURI__.core;
            const result = await invoke('settings_fetch_all');
            const settings = (result && typeof result === 'object' && result.settings)
                ? result.settings : {};

            // 加载黑板启用状态（主题在 DOM 创建后应用，见 main_init_all）
            window.__blackboardEnabled = settings.blackboardEnabled !== false;

            // 复杂文字兼容模式：必须在任何 PDF 打开前落位。
            // main.js 的 getDocument 用它决定 useSystemFonts，
            // document_reader 的渲染路径用它决定是否绕过渲染线程。
            window.__systemFontFallback = settings.systemFontFallback === true;

            // 钢笔效果模式：DRAW_CONFIG 默认 'full'，运行期唯一来源是它，
            // 此前只有设置面板初始化时才回读保存值，导致 OOBE/设置中关闭后
            // 重启仍按 'full' 生效
            if (['off', 'limited', 'full'].includes(settings.penEffectMode)) {
                window.DRAW_CONFIG.penEffectMode = settings.penEffectMode;
            }

            // 真实笔感：与钢笔效果同一类问题（默认关、只有设置面板打开时才回写），
            // 不在首帧前回放就会「每次重启都要重开一次才生效」。
            window.DRAW_CONFIG.penRealFeelEnabled = settings.penRealFeelEnabled === true;

            // 惯性三项同理：设置页打开时才写 DRAW_CONFIG，重启后要重新拨一次。
            window.DRAW_CONFIG.momentumEnabled = settings.momentumEnabled !== false;
            window.DRAW_CONFIG.pinchMomentumEnabled = settings.pinchMomentumEnabled === true;
            window.DRAW_CONFIG.momentumLevel = settings.momentumLevel || 'normal';

            // 帧率模式：batch_draw 的默认值是 high，设置保存后必须在这里回放，
            // 否则重启即丢 —— 阅读器 layout 与黑板 drawing engine 都读
            // DRAW_CONFIG.frameRateMode，而此前**没有任何地方写过它**，
            // 于是「帧率模式」是个只落盘、永不生效的开关。
            if (['low', 'adaptive', 'high'].includes(settings.frameRateMode)) {
                window.DRAW_CONFIG.frameRateMode = settings.frameRateMode;
            }

            // 工具粗细（画笔 / 橡皮）：与 DPR 同理，这是首帧前唯一一次回放机会。
            // 取值范围/默认值只在 main.js 的 TOOL_SIZE_SPEC 里定义，这里不重复写 5/15；
            // 配置里没有这两个键时 DRAW_CONFIG 保留 TOOL_SIZE_SPEC 的默认值。
            window.main_apply_tool_size?.('pen', settings.penWidth);
            window.main_apply_tool_size?.('eraser', settings.eraserSize);

            // DPR 相关设置回放到 DRAW_CONFIG：这是唯一一次在首帧渲染前
            // 把持久化画质设置落地的机会。此前只由设置面板在"被打开并改动"
            // 时写入，导致「画面精度已更改，建议重启应用」的提示实际不成立
            // ——重启后一律回落到默认值。必须在任何瓦片初始化之前执行。
            window.ResolutionController?.apply_persisted(settings);
            // 跟随显示器 DPR 变化（跨屏拖动 / 系统缩放调整）
            window.ResolutionController?.watch_display_dpr();

            // 渲染性能档位：必须在阅读器打开任何页面**之前**回放。
            // 档位决定位图宽上限、位图缓存预算与虚拟化窗口——首屏渲染一旦开始
            // 再改，就会先按默认档分配一轮纹理再全部丢弃（正是本项目反复出现
            // 的「首屏分配 → 重分配 → 帧饿」形态）。
            //
            // frameRateMode 之前没在这里回放，是个现成的反面教材：
            // document_reader.js 与 blackboard 都读 window.DRAW_CONFIG.frameRateMode，
            // 而 DRAW_CONFIG 从未定义该键 → 实际永远收不到。档位不能重蹈覆辙，
            // 所以直接把值下发到唯一消费者 documentReaderManager，不经 DRAW_CONFIG
            // 这类中间层（多一份可变镜像就多一处可能不同步的地方）。
            // 用 window. 前缀而非裸标识符：可选链挡不住「标识符未声明」的 ReferenceError。
            // 总是调用：apply_perf_tier 内部自带非法档位回退到 balanced。
            // 若这里用 if 过滤，档位缺失时高内存模式也会被一起跳过。
            window.__renderPerfTier = settings.renderPerfTier;
            window.__highMemoryMode = settings.highMemoryMode === true;
            // 极低配置模式：与高内存模式互斥（极低优先），由 apply_perf_tier 裁决。
            window.__extremeLowSpecMode = settings.extremeLowSpecMode === true;
            // 实验性渲染开关（L2 位图缓存 / 批注预加载 / 画布冷备）：默认关闭，
            // 只认显式 true。apply_perf_tier 从这三个全局读取，必须在下面下发档位之前写好。
            window.__devL2BitmapCache = settings.devL2BitmapCache === true;
            window.__devAnnotationPreload = settings.devAnnotationPreload === true;
            window.__devCanvasSpill = settings.devCanvasSpill === true;
            // 预渲染开关（正向键，按功能拆分）：缺省/undefined = 开，只有显式 false 才关。
            // 兼容旧 devPrerender：旧开关为 false 时，新开关默认也关闭。
            const _devPrerenderMaster = settings.devPrerender !== false;
            window.__devPrerenderNav = (settings.devPrerenderNav ?? _devPrerenderMaster) !== false;
            window.__devPrerenderScroll = (settings.devPrerenderScroll ?? _devPrerenderMaster) !== false;
            window.__devPrerenderPrefetch = (settings.devPrerenderPrefetch ?? _devPrerenderMaster) !== false;
            // 兼容旧镜像（表示“任一预渲染功能开启”）
            window.__devPrerender = window.__devPrerenderNav && window.__devPrerenderScroll && window.__devPrerenderPrefetch;
            // 聚合纹理预算上限（MB）：L1/L2/显示池/瓦片四项总和的天花板。
            // 缺省 1024 与 Rust 默认值一致；非法值回落到常量。
            window.__gpuTextureBudgetMB = Number(settings.gpuTextureBudgetMB) > 0
                ? Number(settings.gpuTextureBudgetMB) : 1024;
            // 实验性纯文字直排：默认关闭，只影响本次启动后打开的文档。
            window.__experimentalTextLayer = settings.experimentalTextLayer === true;
            // 应用内快捷更新开关：默认开启，只有显式 false 才回退到完整安装包路径。
            // 唯一消费者是 update.js 的 resolve_update_route（经 startDownload 传入）。
            window.__inAppUpdateEnabled = settings.inAppUpdate !== false;
            // 自动更新控制器：周期复查 + 后台静默下载。定时器只存在于主窗口 ——
            // OOBE / 设置面板都是短生命周期窗口，定时器活不到下一次触发。
            // 必须先于 homeUpdateEntry 启动：一次检查的结论由它推给主页入口，
            // 主页入口只负责渲染，不再各自发一次请求。
            window.autoUpdate?.start(settings);
            // 主页更新入口：默认关闭，只有开启后才静默检查
            window.homeUpdateEntry?.start(settings);
            // 渲染性能档位回放：**唯一调用点**（启动回放与下方设备提示回放共用）。
            // 变异守卫（perf-tier-mutation「init.js 不再回放档位」）靠文件级扫描
            // 判定落点：若存在两个调用点，删掉其一守卫不会察觉，故必须收口成一处。
            const reapply_perf_tier = () => window.documentReaderManager?.apply_perf_tier?.(
                window.__renderPerfTier, window.__highMemoryMode, window.__extremeLowSpecMode);
            reapply_perf_tier();

            // 设备自动收紧（v0.5.0 后滑动黑屏治理）：读 OOBE 缓存的 device.json
            // （异步、不阻塞启动；文件不存在时 Rust 返回 null，保持既有上限）。
            // 提示到达后重放一次档位：此时文档尚未打开，代价≈0；apply_perf_tier
            // 内部取 min(用户设置, 设备自动值) 作为生效天花板（见 constants.js）。
            window.__TAURI__?.core?.invoke('device_gpu_budget_hint').then((hint) => {
                if (!hint || typeof hint !== 'object') return;
                const vram = Number(hint.gpu_dedicated_memory_mb) || 0;
                const ram = Number(hint.total_ram_mb) || 0;
                const name = String(hint.gpu_name || '');
                const changed = window.__gpuDedicatedVramMB !== vram
                    || window.__gpuTotalRamMB !== ram
                    || window.__gpuNameHint !== name;
                window.__gpuDedicatedVramMB = vram;
                window.__gpuTotalRamMB = ram;
                window.__gpuNameHint = name;
                if (!changed) return;
                // WebGL renderer 串同步探测一次（探针即用即弃）：apply_perf_tier
                // 的自动收紧以它为主判据（核显/软件光栅识别）
                try { window.__probeGpu?.(); } catch (_) {}
                reapply_perf_tier();
            }).catch(() => {});

            console.log('[init] 配置加载完成 (档位=' +
                (settings.renderPerfTier || 'balanced(默认，未落盘)') + ')');
            return settings;
        } catch (error) {
            console.error('加载配置失败:', error);
        }
    }
    return {};
}

// 绑定事件
function main_setup_events() {
    const dom = window.dom;
    
    // 侧边栏 - 新建导入
    if (dom.sideImportPdf) {
        dom.sideImportPdf.addEventListener('click', () => {
            window.main_load_pdf();
        });
    }
    
    // 侧边栏 - 文件视图
    if (dom.sideRecent) {
        dom.sideRecent.addEventListener('click', () => {
            document.querySelectorAll('.sidebar-item.active').forEach(el => el.classList.remove('active'));
            dom.sideRecent.classList.add('active');
            currentView = 'recent';
            apply_view_filter();
        });
    }
    if (dom.sideStarred) {
        dom.sideStarred.addEventListener('click', () => {
            document.querySelectorAll('.sidebar-item.active').forEach(el => el.classList.remove('active'));
            dom.sideStarred.classList.add('active');
            currentView = 'starred';
            apply_view_filter();
        });
    }
    
    // 视图筛选（在 main_setup_events 中调用，也需暴露给星标按钮）
    window.apply_view_filter = window.apply_view_filter || function() {
        const rows = document.querySelectorAll('.file-row');
        const groups = document.querySelectorAll('.file-time-group');
        if (currentView === 'starred') {
            groups.forEach(g => {
                let hasMatch = false;
                g.querySelectorAll('.file-row').forEach(r => {
                    const path = r.dataset.path;
                    const starred = path && is_starred(path);
                    r.style.display = starred ? '' : 'none';
                    if (starred) hasMatch = true;
                });
                g.style.display = hasMatch ? '' : 'none';
            });
        } else {
            rows.forEach(r => r.style.display = '');
            groups.forEach(g => g.style.display = '');
        }
        const fileList = document.getElementById('recentFileList');
        const empty = fileList?.querySelector('.file-list-empty');
        if (currentView === 'starred' && fileList) {
            const visible = fileList.querySelectorAll('.file-row:not([style*="display: none"])').length === 0;
            if (visible) {
                if (!empty) {
                    const el = document.createElement('div');
                    el.className = 'file-list-empty';
                    el.innerHTML = '<div class="file-list-empty-icon">★</div><span class="file-list-empty-title">暂无星标文件</span><span class="file-list-empty-sub">在文件行上点击 ☆ 即可添加星标</span>';
                    fileList.appendChild(el);
                }
            } else {
                empty?.remove();
            }
        } else {
            empty?.remove();
        }
    };
    const apply_view_filter = window.apply_view_filter;
    
    // 侧边栏 - 底部设置
    if (dom.sideSettings) {
        dom.sideSettings.addEventListener('click', () => {
            window.main_show_settings_window();
        });
    }
    
    // 顶栏按钮
    if (dom.btnGlobalSettings) {
        dom.btnGlobalSettings.addEventListener('click', () => {
            window.main_show_settings_window();
        });
    }
    // 顶栏「切换主题」按钮已随主题包模型一起取消：index.html 里没有 #btnToggleTheme，
    // 这段监听器从来没有注册过，且调用的 theme_list / theme_apply / current_theme_id
    // 在当前 ThemeManager 上根本不存在（真被点到就是 ReferenceError）。
    // 深浅色现在有设置面板「外观」页 + OOBE 一步，不再需要顶栏快捷切换。
    
    // 标题栏按钮事件
    if (window.main_setup_all_events) {
        window.main_setup_all_events();
    }
    
    // 视图切换
    const viewList = document.getElementById('viewList');
    const viewGrid = document.getElementById('viewGrid');
    const fileListEl = document.getElementById('recentFileList');
    if (viewList) {
        viewList.addEventListener('click', () => {
            viewList.classList.add('active');
            viewGrid?.classList.remove('active');
            fileListEl?.classList.remove('grid-view');
        });
    }
    if (viewGrid) {
        viewGrid.addEventListener('click', () => {
            viewGrid.classList.add('active');
            viewList?.classList.remove('active');
            fileListEl?.classList.add('grid-view');
        });
    }
    
    // 搜索过滤
    const fileSearch = document.getElementById('fileSearch');
    if (fileSearch) {
        const clearBtn = document.getElementById('searchClear');
        const doFilter = () => {
            const q = fileSearch.value.trim().toLowerCase();
            if (clearBtn) clearBtn.style.display = q ? 'flex' : 'none';
            const rows = document.querySelectorAll('.file-row');
            const groups = document.querySelectorAll('.file-time-group');
            if (!q) {
                rows.forEach(r => r.style.display = '');
                groups.forEach(g => g.style.display = '');
                return;
            }
            groups.forEach(g => {
                let groupHasMatch = false;
                g.querySelectorAll('.file-row').forEach(r => {
                    const nameEl = r.querySelector('.name-text');
                    const match = nameEl && nameEl.textContent.toLowerCase().includes(q);
                    r.style.display = match ? '' : 'none';
                    if (match) groupHasMatch = true;
                });
                g.style.display = groupHasMatch ? '' : 'none';
            });
        };
        // 列表重渲染后必须重放：main_render_recent_files 只重放了视图/工具栏筛选，
        // 不重放搜索的话，搜索框里还有字，列表却全部显示出来。
        window.apply_file_search_filter = doFilter;
        fileSearch.addEventListener('input', doFilter);
        if (clearBtn) {
            clearBtn.addEventListener('click', () => {
                fileSearch.value = '';
                if (clearBtn) clearBtn.style.display = 'none';
                const rows = document.querySelectorAll('.file-row');
                const groups = document.querySelectorAll('.file-time-group');
                rows.forEach(r => r.style.display = '');
                groups.forEach(g => g.style.display = '');
                fileSearch.focus();
            });
        }
    }
    
    // 工具栏筛选（时间/大小/排序）— 自定义下拉栏
    const filterTimeDrop = document.getElementById('filterTimeDrop');
    const filterSizeDrop = document.getElementById('filterSizeDrop');
    const filterSortDrop = document.getElementById('filterSortDrop');
    let openDropdown = null;
    
    // 关闭单个下拉栏：原生 popover（顶层）状态、.open 类与 aria-expanded 必须同步。
    // 旧 WebView 没有 showPopover/hidePopover 时退化为纯 .open 类切换。
    function hideDropdown(dropEl) {
        if (!dropEl) return;
        const trigger = dropEl.querySelector('.dropdown-trigger');
        const menu = dropEl.querySelector('.dropdown-menu');
        // 只对 :popover-open 的元素调用 hidePopover：对未打开的元素调用会抛 InvalidStateError。
        // matches/选择器在旧 WebView 可能缺失或不支持，统一用 try/catch 兜底。
        try {
            if (menu && typeof menu.hidePopover === 'function' &&
                (!menu.matches || menu.matches(':popover-open'))) {
                menu.hidePopover();
            }
        } catch (_) { /* 非 popover 或已关闭，忽略 */ }
        trigger?.classList.remove('open');
        menu?.classList.remove('open');
        trigger?.setAttribute('aria-expanded', 'false');
    }

    function closeAllDropdowns() {
        if (openDropdown) {
            hideDropdown(openDropdown);
            openDropdown = null;
        }
    }
    
    function init_dropdown(dropEl) {
        if (!dropEl) return;
        const trigger = dropEl.querySelector('.dropdown-trigger');
        const menu = dropEl.querySelector('.dropdown-menu');
        const options = menu.querySelectorAll('.dropdown-option');
        const label = trigger.querySelector('.dropdown-label');
        
        trigger.addEventListener('click', (e) => {
            e.stopPropagation();
            // 阻止 popovertarget 的原生默认切换：否则原生 toggle 会与下面显式的
            // showPopover/hidePopover 相互抵消（开→立刻被关、关→又弹出）。
            e.preventDefault();
            const wasOpen = trigger.classList.contains('open');
            closeAllDropdowns();
            if (!wasOpen) {
                trigger.classList.add('open');
                menu.classList.add('open');
                // 原生 popover 进入顶层；不支持时保留 .open 类作为唯一可见性来源。
                try {
                    if (typeof menu.showPopover === 'function' &&
                        (!menu.matches || !menu.matches(':popover-open'))) {
                        menu.showPopover();
                    }
                } catch (_) { /* 非 popover 或已打开，忽略 */ }
                trigger.setAttribute('aria-expanded', 'true');
                openDropdown = dropEl;
            }
        });

        // 原生 popover 可被 Escape / 点击外部自行关闭（light dismiss）。
        // 此时必须把 .open 类、aria-expanded 与 openDropdown 一起收回，
        // 否则下一次点击会因 wasOpen 误判为“已打开”而只做清理、不再展开。
        menu.addEventListener('toggle', () => {
            let isOpen = false;
            try {
                isOpen = typeof menu.matches === 'function'
                    ? menu.matches(':popover-open')
                    : menu.classList.contains('open');
            } catch (_) {
                isOpen = menu.classList.contains('open');
            }
            if (isOpen) {
                trigger.classList.add('open');
                menu.classList.add('open');
                trigger.setAttribute('aria-expanded', 'true');
            } else {
                trigger.classList.remove('open');
                menu.classList.remove('open');
                trigger.setAttribute('aria-expanded', 'false');
                if (openDropdown === dropEl) openDropdown = null;
            }
        });
        
        // 选中路径抽出来给 click 与键盘 Enter/Space 共用，避免两条路径行为漂移。
        function selectOption(opt) {
            const value = opt.dataset.value;
            // 更新选中状态（.selected 与 aria-selected 同步）
            options.forEach(o => {
                o.classList.remove('selected');
                o.setAttribute('aria-selected', 'false');
            });
            opt.classList.add('selected');
            opt.setAttribute('aria-selected', 'true');
            // 更新 trigger 显示
            trigger.dataset.value = value;
            label.textContent = opt.textContent.replace('✓', '').trim();
            // 关闭菜单：原生 popover 与 .open 类一起收起，否则只靠 CSS 隐藏
            // 会让 popover 仍停留在顶层，挡住后续交互。
            closeAllDropdowns();
            // 触发筛选
            apply_toolbar_filters();
        }

        options.forEach(opt => {
            opt.addEventListener('click', (e) => {
                e.stopPropagation();
                selectOption(opt);
            });
            // <div role="option" tabindex="0"> 不会因 Enter/Space 自动派发 click，
            // 必须手动接管，否则键盘用户能聚焦却无法选中。
            opt.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
                    e.preventDefault();
                    e.stopPropagation();
                    selectOption(opt);
                    return;
                }
                // 顺带支持上下键在选项间移动焦点（不选中、不关闭菜单）。
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    const idx = Array.prototype.indexOf.call(options, opt);
                    const next = e.key === 'ArrowDown'
                        ? Math.min(idx + 1, options.length - 1)
                        : Math.max(idx - 1, 0);
                    options[next]?.focus();
                }
            });
        });
    }
    
    init_dropdown(filterTimeDrop);
    init_dropdown(filterSizeDrop);
    init_dropdown(filterSortDrop);
    
    // 点击外部关闭下拉栏
    document.addEventListener('click', closeAllDropdowns);
    
    function getDropdownValue(dropEl) {
        return dropEl?.querySelector('.dropdown-trigger')?.dataset.value || 'all';
    }
    
    function apply_toolbar_filters() {
        const rows = document.querySelectorAll('.file-row');
        const groups = document.querySelectorAll('.file-time-group');
        const timeVal = getDropdownValue(filterTimeDrop);
        const sizeVal = getDropdownValue(filterSizeDrop);
        const sortVal = getDropdownValue(filterSortDrop);
        const now = Date.now();
        const DAY = 86400000;

        // 1. 时间 + 大小过滤
        // 分组可见性在同一次遍历里算出来。旧写法先写完全部行，再用
        // `g.querySelector('.file-row:not([style*="display: none"])')` 回读内联样式：
        // 写完立刻读，浏览器必须同步重算样式，且每条都做一次内联样式字符串匹配。
        const groupVisible = new Map();
        rows.forEach(r => {
            let show = true;
            // 时间过滤
            if (timeVal !== 'all') {
                const t = parseInt(r.dataset.time) || 0;
                if (!t) { show = false; } else {
                    const age = now - t;
                    if (timeVal === 'today' && age > DAY) show = false;
                    else if (timeVal === 'yesterday' && (age <= DAY || age > 2 * DAY)) show = false;
                    else if (timeVal === 'week' && age > 7 * DAY) show = false;
                    else if (timeVal === 'month' && age > 30 * DAY) show = false;
                }
            }
            // 大小过滤
            if (show && sizeVal !== 'all') {
                const sz = parseInt(r.dataset.size) || 0;
                if (sizeVal === 'small' && sz > 1048576) show = false;
                else if (sizeVal === 'medium' && (sz <= 1048576 || sz > 10485760)) show = false;
                else if (sizeVal === 'large' && (sz <= 10485760 || sz > 104857600)) show = false;
                else if (sizeVal === 'huge' && sz <= 104857600) show = false;
            }
            r.style.display = show ? '' : 'none';
            const g = r.closest('.file-time-group');
            if (g && (show || groupVisible.get(g))) groupVisible.set(g, true);
            else if (g && !groupVisible.has(g)) groupVisible.set(g, false);
        });

        // 隐藏空分组（纯写，不读回样式）
        groups.forEach(g => {
            g.style.display = groupVisible.get(g) ? '' : 'none';
        });

        // 2. 排序：顺序没变就什么都不动。appendChild 对已有节点是「先摘除再插入」，
        // 重复应用同一排序也会让整组 DOM 失效、重新布局。
        const apply_order = (g, rowsArr) => {
            if (rowsArr.length < 2) return;
            const current = Array.from(g.children).filter(n => n.classList.contains('file-row'));
            if (current.length === rowsArr.length && current.every((n, i) => n === rowsArr[i])) return;
            const header = g.querySelector('.file-time-header');
            rowsArr.forEach(r => g.appendChild(r));
            if (header) g.insertBefore(header, g.firstChild);
        };
        if (sortVal !== 'time') {
            groups.forEach(g => {
                const rowsArr = Array.from(g.querySelectorAll('.file-row'));
                rowsArr.sort((a, b) => {
                    if (sortVal === 'name') return (a.dataset.name || '').localeCompare(b.dataset.name || '');
                    if (sortVal === 'size') return (parseInt(b.dataset.size) || 0) - (parseInt(a.dataset.size) || 0);
                    return 0;
                });
                apply_order(g, rowsArr);
            });
        } else {
            // 按时间排序（恢复原始顺序：每组内按时间降序）
            groups.forEach(g => {
                const rowsArr = Array.from(g.querySelectorAll('.file-row'));
                rowsArr.sort((a, b) => (parseInt(b.dataset.time) || 0) - (parseInt(a.dataset.time) || 0));
                apply_order(g, rowsArr);
            });
        }
    }
    
    window.apply_toolbar_filters = apply_toolbar_filters;
    
    // 文件打开事件
    window.main_setup_pdf_file_open();
    
    // 加载最近打开文件列表
    window.main_load_recent_files?.();
    
    // 拖拽导入
    main_setup_dragdrop();
    
    console.log('[init] 事件绑定完成');
}

// 拖拽导入支持
function main_setup_dragdrop() {
    const dropZone = document.getElementById('startupScreen') || document.querySelector('.app-main');
    if (!dropZone) return;

    // HTML5 回退链：只在没有原生拖拽通道时注册。
    const bindHtml5 = () => {
        dropZone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropZone.classList.add('drag-over');
        });

        dropZone.addEventListener('dragleave', (e) => {
            e.preventDefault();
            dropZone.classList.remove('drag-over');
        });

        dropZone.addEventListener('drop', (e) => {
            e.preventDefault();
            dropZone.classList.remove('drag-over');
            const files = e.dataTransfer?.files;
            if (files && files.length > 0) {
                const file = files[0];
                if (file.name.toLowerCase().endsWith('.pdf')) {
                    const path = file.path || file.name;
                    window.main_load_pdf_from_path?.(path, true);
                }
            }
        });
    };

    // Tauri v2 在 Windows 上默认 dragDropEnabled=true：原生层接管拖拽，
    // HTML5 的 drop 根本不会触发，而且 File.path 也不再提供（会把裸文件名
    // 当路径传给打开函数，必然失败）。必须走 webview 事件拿绝对路径。
    // 两条链写同一个 drag-over class、读同一个 dropZone：原生通道可用时
    // 只保留它，不再常驻一份永远不会触发的 HTML5 状态机。
    if (window.__TAURI__?.webview?.getCurrentWebview) {
        try {
            const webview = window.__TAURI__.webview.getCurrentWebview();
            webview.onDragDropEvent((event) => {
                const p = event?.payload;
                if (!p) return;
                if (p.type === 'enter' || p.type === 'over') {
                    dropZone.classList.add('drag-over');
                } else if (p.type === 'leave') {
                    dropZone.classList.remove('drag-over');
                } else if (p.type === 'drop') {
                    dropZone.classList.remove('drag-over');
                    const path = Array.isArray(p.paths) ? p.paths[0] : null;
                    if (!path) return;
                    const ext = String(path).split('.').pop()?.toLowerCase();
                    if (ext === 'pdf' || ext === 'doc' || ext === 'docx') {
                        window.main_load_pdf_from_path?.(path, true);
                    }
                }
            }).catch(() => bindHtml5());
            return;
        } catch (_) { /* 老 WebView / 无 API：保留 HTML5 回退 */ }
    }
    bindHtml5();
}

// 渲染最近打开文件列表
const FILE_EXT_COLORS = {
    pdf: { cls: 'type-pdf', label: 'PDF' },
    doc: { cls: 'type-doc', label: 'WD' },
    docx: { cls: 'type-doc', label: 'WD' },
    xls: { cls: 'type-xls', label: 'XL' },
    xlsx: { cls: 'type-xls', label: 'XL' },
    ppt: { cls: 'type-ppt', label: 'PP' },
    pptx: { cls: 'type-ppt', label: 'PP' },
    png: { cls: 'type-image', label: 'PN' },
    jpg: { cls: 'type-image', label: 'JP' },
    jpeg: { cls: 'type-image', label: 'JP' },
    gif: { cls: 'type-image', label: 'GF' },
    bmp: { cls: 'type-image', label: 'BM' },
    webp: { cls: 'type-image', label: 'WP' },
    xmind: { cls: 'type-mindmap', label: 'XM' },
    mindnode: { cls: 'type-mindmap', label: 'MN' },
};

function file_type_info(ext) {
    // ext 由调用方解析好（同一行还要用它选图标），这里不再重复 split/toLowerCase。
    const known = FILE_EXT_COLORS[ext];
    return known || { cls: 'type-other', label: ext ? ext.toUpperCase().slice(0, 2) : '??' };
}

function format_file_size(bytes) {
    if (!bytes || bytes <= 0) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
    if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

/**
 * 两个自然日之间的天数差（按本地日历日，而非 24 小时滚动窗口）。
 * 例：08:40 看昨天 16:45 —— 只隔 15h55m，但跨了一个自然日，必须是「昨天」。
 * 旧实现用 now - time < 86400000，把昨天下午的文件算成「今天」，
 * 于是出现「08:40 显示今天 16:45」这种未来时间。
 * 未来时间（时钟偏差）视为 0 天，归入「今天」。
 */
// 「今天零点」在同一自然日内的所有行之间共享：列表每行都调一次
// _calendar_day_delta，旧实现每行都重新构造 now / d / 零点三个 Date。
let _today_midnight_key = '';
let _today_midnight_value = 0;
function _today_midnight(now) {
    const key = now.getFullYear() + '-' + now.getMonth() + '-' + now.getDate();
    if (key !== _today_midnight_key) {
        _today_midnight_key = key;
        _today_midnight_value = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    }
    return _today_midnight_value;
}

function _calendar_day_delta(time) {
    if (!time) return Infinity;
    const d = new Date(time);
    const now = new Date();  // 直接读取系统时间
    // 用本地年月日构造当天零点，避免夏令时/时区下 86400000 不精确
    const dayOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const delta = Math.round((_today_midnight(now) - dayOf(d)) / 86400000);
    return delta < 0 ? 0 : delta; // 未来时间归今天
}

function time_group_label(time) {
    const days = _calendar_day_delta(time);
    if (days === Infinity) return '更早';
    if (days === 0) return '今天';
    if (days === 1) return '昨天';
    if (days < 7) return '本周';
    if (days < 30) return '本月';
    return '更早';
}

// 日期格式化器只建一次：带 options 的 toLocale*String 每次调用都会新建一个
// Intl.DateTimeFormat（构造比格式化本身贵一个数量级），而列表每行都要格式化。
const TIME_HHMM_FMT = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const MONTH_DAY_FMT = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const FULL_DATE_FMT = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });

function format_access_time(time) {
    if (!time) return '';
    const d = new Date(time);
    const now = new Date();
    const days = _calendar_day_delta(time);
    const hhmm = TIME_HHMM_FMT.format(d);
    if (days === 0) return '今天 ' + hhmm;
    if (days === 1) return '昨天 ' + hhmm;
    if (d.getFullYear() === now.getFullYear()) {
        return MONTH_DAY_FMT.format(d) + ' ' + hhmm;
    }
    return FULL_DATE_FMT.format(d);
}

function norm_file_entry(f) {
    if (typeof f === 'string') {
        return { path: f, name: f.split(/[/\\]/).pop(), time: null, size: null };
    }
    return { path: f.path || '', name: f.name || f.path?.split(/[/\\]/).pop() || '', time: f.time || null, size: f.size || null };
}

window.main_render_recent_files = (files) => {
    const dom = window.dom;
    if (!dom.recentFileList) return;
    dom.recentFileList.replaceChildren();

    if (!files || files.length === 0) {
        // replaceChildren 把 index.html 里的静态空态节点也一并移除了；
        // 不挂回去的话，新装/清空最近列表后主页就是一块空白。
        if (dom.recentFileEmpty && !dom.recentFileEmpty.isConnected) {
            dom.recentFileList.appendChild(dom.recentFileEmpty);
        }
        return;
    }

    const entries = files.map(norm_file_entry);
    const fragment = document.createDocumentFragment();

    // 按时间分组：Object.groupBy 在旧 WebView 中不可用，按能力检测回退到累加器。
    // Object.groupBy 返回无原型对象，Object.assign 归一化，消除下游原型假设差异。
    const grouped = (typeof Object.groupBy === 'function')
        ? Object.groupBy(entries, (e) => time_group_label(e.time))
        : (() => {
            const acc = {};
            for (const e of entries) {
                const label = time_group_label(e.time);
                if (!acc[label]) acc[label] = [];
                acc[label].push(e);
            }
            return acc;
        })();
    const groups = Object.assign({}, grouped);
    const groupOrder = ['今天', '昨天', '本周', '本月', '更早'];
    // 每行属性按钮的标题/aria-label 是同一个文案：旧实现每行查一次 i18n 并写两次属性。
    // 一次渲染只取一次，循环里复用。
    const file_props_label = window.i18n?.format_translate?.('reader.fileProperties') || '文件属性';

    for (const label of groupOrder) {
        const items = groups[label];
        if (!items || items.length === 0) continue;

        const groupDiv = document.createElement('div');
        groupDiv.className = 'file-time-group';

        const header = document.createElement('div');
        header.className = 'file-time-header';
        header.innerHTML = label + ' <span class="file-time-count">' + items.length + '</span>';
        groupDiv.appendChild(header);

        for (const entry of items) {
            // 扩展名解析一次，图标与类型徽标共用（旧实现每行 split 两次）。
            const ext = (entry.path || '').split('.').pop().toLowerCase();
            const info = file_type_info(ext);

            const row = document.createElement('div');
            row.className = 'file-row';
            row.tabIndex = 0;
            row.dataset.path = entry.path;
            row.dataset.name = entry.name.toLowerCase();
            row.dataset.time = entry.time || '';
            row.dataset.size = entry.size != null ? String(entry.size) : '';
            row.dataset.group = label;

            const icon = document.createElement('div');
            icon.className = 'file-type-icon ' + info.cls;
            if (ext === 'pdf') {
                icon.innerHTML = '<img src="assets/pdf.ico" style="width:20px;height:20px">';
            } else if (ext === 'doc' || ext === 'docx') {
                icon.innerHTML = '<img src="assets/word.ico" style="width:20px;height:20px">';
            } else {
                icon.textContent = info.label;
            }

            const infoDiv = document.createElement('div');
            infoDiv.className = 'file-row-info';

            const nameDiv = document.createElement('div');
            nameDiv.className = 'file-row-name';

            const nameSpan = document.createElement('span');
            nameSpan.className = 'name-text';
            nameSpan.textContent = entry.name;

            nameDiv.appendChild(nameSpan);

            const extBadge = document.createElement('span');
            extBadge.className = 'file-ext-badge';
            extBadge.textContent = ext || '?';
            nameDiv.appendChild(extBadge);

            infoDiv.appendChild(nameDiv);

            const metaDiv = document.createElement('div');
            metaDiv.className = 'file-row-meta';

            const sourceSpan = document.createElement('span');
            sourceSpan.className = 'meta-item';
            sourceSpan.textContent = '本地';
            metaDiv.appendChild(sourceSpan);

            if (entry.time) {
                const timeSpan = document.createElement('span');
                timeSpan.className = 'meta-item';
                timeSpan.textContent = format_access_time(entry.time);
                metaDiv.appendChild(timeSpan);
            } else {
                const emptySpan = document.createElement('span');
                emptySpan.className = 'meta-item';
                metaDiv.appendChild(emptySpan);
            }

            if (entry.size != null) {
                const sizeSpan = document.createElement('span');
                sizeSpan.className = 'meta-item';
                // 标记：file_fetch_stat 回来后就地改这一格，不重渲染整表。
                sizeSpan.dataset.meta = 'size';
                sizeSpan.textContent = format_file_size(entry.size);
                metaDiv.appendChild(sizeSpan);
            } else {
                const emptySpan = document.createElement('span');
                emptySpan.className = 'meta-item';
                emptySpan.dataset.meta = 'size';
                metaDiv.appendChild(emptySpan);
            }

            infoDiv.appendChild(metaDiv);

            const actionsDiv = document.createElement('div');
            actionsDiv.className = 'file-row-actions';

            const btnStar = document.createElement('button');
            btnStar.className = 'row-action' + (is_starred(entry.path) ? ' starred' : '');
            btnStar.innerHTML = '★';
            btnStar.title = '星标';
            btnStar.addEventListener('click', (e) => {
                e.stopPropagation();
                toggle_starred(entry.path);
                btnStar.classList.toggle('starred');
                if (currentView === 'starred') window.apply_view_filter?.();
            });

            // 文件属性：每个文件行都有，不需要先打开文档
            const btnInfo = document.createElement('button');
            btnInfo.className = 'row-action';
            btnInfo.innerHTML = 'ⓘ';
            btnInfo.title = file_props_label;
            btnInfo.setAttribute('aria-label', file_props_label);
            btnInfo.addEventListener('click', (e) => {
                e.stopPropagation();
                window.main_show_file_info?.(entry.path);
            });

            const btnDelete = document.createElement('button');
            btnDelete.className = 'row-action';
            btnDelete.innerHTML = '✕';
            btnDelete.title = '删除';
            btnDelete.addEventListener('click', (e) => {
                e.stopPropagation();
                window.main_remove_recent_file?.(entry.path);
            });

            actionsDiv.appendChild(btnStar);
            actionsDiv.appendChild(btnInfo);
            actionsDiv.appendChild(btnDelete);

            row.appendChild(icon);
            row.appendChild(infoDiv);
            row.appendChild(actionsDiv);

            row.addEventListener('click', () => {
                window.main_load_pdf_from_path?.(entry.path, true);
            });

            groupDiv.appendChild(row);
        }

        fragment.appendChild(groupDiv);
    }

    dom.recentFileList.appendChild(fragment);

    // 这里不再 theme_load_icons()：文件行里没有 [data-icon]（图标是 assets/*.ico
    // 的 <img>），旧调用只是每次渲染都全文档扫一遍图标。
    
    // 渲染后根据当前视图过滤
    if (currentView !== 'recent') window.apply_view_filter?.();
    // 渲染后应用工具栏筛选与文件名搜索
    window.apply_toolbar_filters?.();
    window.apply_file_search_filter?.();
};

/**
 * 只更新一行的文件大小（file_fetch_stat 返回后调用）。
 * 整表重渲染会重建每一行的节点与监听，而这里只变了「大小」这一个字段。
 * @returns {boolean} 是否找到并更新了该行（false 时调用方回退整表渲染）
 */
window.main_update_recent_file_row = (filePath, size) => {
    const list = window.dom?.recentFileList;
    if (!list || size == null) return false;
    const rows = list.querySelectorAll('.file-row');
    let row = null;
    for (const r of rows) {
        if (r.dataset.path === filePath) { row = r; break; }
    }
    if (!row) return false;
    row.dataset.size = String(size);
    const meta = row.querySelector('[data-meta="size"]');
    if (meta) meta.textContent = format_file_size(size);
    // 大小筛选与「按大小」排序都读 dataset.size，必须重放一次。
    window.apply_toolbar_filters?.();
    return true;
};

// 黑板懒加载函数
window.blackboard_ensure_loaded = (async (container) => {
    if (window.blackboardManager) {
        if (!window.blackboardManager.bb_wrapper) {
            window.blackboardManager.init(container);
        }
        return window.blackboardManager;
    }
    try {
        await import('./modules/blackboard/blackboard.js');
        if (!window.blackboardManager.bb_wrapper) {
            window.blackboardManager.init(container);
        }
        return window.blackboardManager;
    } catch (e) {
        console.error('[blackboard] failed to load:', e);
        return null;
    }
});

// 主初始化入口
async function main_init_all() {
    console.log('[init] main_init_all start');
    try {
        window.__eraser = Eraser;

        app_emit_splash_progress(0, '正在启动 ViewPDF...', 0);

        // 三个互不依赖的 IPC 先发出去：旧顺序把它们排在 i18n（内部又一次
        // settings_fetch_all + locale fetch）之后，白白串行化。
        const oobePromise = window.__TAURI__
            ? window.__TAURI__.core.invoke('oobe_check_active').catch(() => false)
            : Promise.resolve(false);
        const cachePromise = dir_init_cache_path();

        // 全进程只读一次配置：i18n 的语言也从这份结果里取，不再自己 invoke。
        app_emit_splash_progress(1, '正在加载设置...', __splash_percent);
        const settings = await settings_load_config();
        app_splash_advance(12, '设置加载完成');
        if (window.i18n) {
            await window.i18n.init_from_settings(settings);
        }
        app_splash_advance(6, '多语言加载完成');

        const isOobeActive = await oobePromise;
        await cachePromise;
        app_splash_advance(7, '运行环境检查完成');
        if (isOobeActive) {
            app_emit_splash_progress(0, '正在准备首次配置...', 100);
            // OOBE 首启：只关闪屏，主窗口保持隐藏，OOBE 窗口独占显示
            await main_hide_splashscreen(false);
            return;
        }

        app_emit_splash_progress(2, '正在初始化界面...', __splash_percent);
        if (!dom_init_all()) {
            throw new Error('DOM 初始化失败');
        }
        app_splash_advance(15, '界面初始化完成');

        // 用户级工具栏文字提示开关（设置面板），优先于主题包内置配置；
        // 须在主题应用前设置，主题应用内部的文字显隐刷新即携带该偏好
        window.ThemeManager?.theme_set_user_toolbar_text?.(settings?.showToolbarText === true);

        // 「移动」图标改用 Windows 光标造型。同样的理由必须在主题应用前设置，
        // 但比工具栏文字多一步：theme_load_icons() 扫的是**当时已在 DOM 里**的
        // [data-icon]，而阅读器工具栏要到 open() 才建 —— 所以这里只保证开关值
        // 已就位，具体生效由 theme_fetch_icon_path 在建图标那一刻读它。
        window.ThemeManager?.theme_set_user_move_cursor_icon?.(settings?.moveCursorIcon === true);

        // 标题栏窗口控件样式（macOS 红绿灯默认开启，关闭后为 Windows 经典右置）
        window.main_apply_titlebar_style?.(settings?.macosTitleBar !== false);

        // DOM 就绪后应用外观（深浅色 / 强调色 / 工具栏位置 / 工具栏文字 / 光标图标）。
        // theme_update_toolbar_text_visibility 与主题包时代一样依赖 DOM 元素。
        app_emit_splash_progress(3, '正在加载主题...', __splash_percent);
        try {
            await ThemeManager.theme_apply_settings(settings);
        } catch (e) {
            console.warn('[init] 外观应用失败:', e);
        }
        app_splash_advance(15, '主题加载完成');

        // 初始化文档阅读器
        if (window.documentReaderManager) {
            window.documentReaderManager.init();
        }
        app_splash_advance(8, '阅读器就绪');

        // 绑定事件
        main_setup_events();
        app_splash_advance(4, '事件绑定完成');

        // pdf.js 在启动期统一预加载（idle 调度，不抢首屏）：首次打开文档
        // 不再付 100ms 级的模块解析成本；预加载失败仍由 main_wait_pdfjs 重试。
        window.main_preload_pdfjs?.();

        // 注册退出保存流程（Rust 拦截关闭 → 保存批注/位置 → 确认退出）
        init_app_close_flow();

        // 遥测心跳：启动即发一次版本 + 在线，之后按 HEARTBEAT_INTERVAL_MS 周期发在线心跳。
        // 必须在这里（主窗口）起，不能留在 OOBE —— oobe_submit_complete 会重启进程，
        // OOBE 窗口里挂的定时器连第一次都发不出去。
        import('./modules/telemetry/telemetry.js')
            .then(m => m.telemetryInit())
            .catch(e => console.warn('[init] telemetry start failed:', e));

        // 初始化标签管理器和UI状态
        if (window.main_update_tabs) {
            window.main_update_tabs();
        }
        if (window.main_update_ui_state) {
            window.main_update_ui_state();
        }
        app_splash_advance(6, '界面状态就绪');

        // 黑板改为按需懒加载：首次点击工具栏黑板按钮（document_reader.js:3893）
        // 才 ensure_loaded + open，启动期不再构建整套面板/工具栏 DOM 与瓦片，
        // 缩短冷启动并降低空板内存峰值。

        // 恢复上次打开的文档（复用已获取的 settings，省掉重复 IPC）。
        // 笔迹保存三选一（save/discard/ask），浏览记录（页码/缩放/位置）纯开关。
        // 旧键迁移链：restoreStrokesMode → restoreSaveStrokes/restoreAskOnClose
        // → restoreLastDoc，与 settings.js 的加载逻辑保持一致。
        // 此处同步初始化退出保存分支使用的标志（此前只在设置面板切换时赋值，
        // 导致每次启动后直接关窗会误入"删除批注缓存"分支）
        const legacyRestore = settings?.restoreLastDoc !== false;
        let strokesMode;
        if (settings?.restoreStrokesMode !== undefined) {
            strokesMode = settings.restoreStrokesMode;
        } else if (settings?.restoreSaveStrokes !== undefined) {
            strokesMode = settings.restoreSaveStrokes ? 'save' : 'discard';
        } else if (settings?.restoreAskOnClose === true) {
            strokesMode = 'ask';
        } else {
            strokesMode = legacyRestore ? 'save' : 'discard';
        }
        window.__restoreFlags = {
            strokesMode,
            preview: settings?.restoreSavePreview !== undefined ? settings.restoreSavePreview : legacyRestore
        };
        if (window.documentReaderManager &&
            (window.__restoreFlags.strokesMode !== 'discard' || window.__restoreFlags.preview)) {
            app_emit_splash_progress(4, '正在恢复文档...', __splash_percent);
            // 真实等待：恢复完成后才继续（超时 10s 兜底，损坏文档不能困住启动页）
            const restorePromise = window.documentReaderManager.restore_last_document().catch(e => {
                console.log('[init] 恢复上次文档失败:', e);
            });
            await Promise.race([
                restorePromise,
                new Promise((res) => setTimeout(() => {
                    console.warn('[init] 恢复文档等待超时(10s)，继续启动');
                    res();
                }, RESTORE_WAIT_TIMEOUT_MS))
            ]);
        }
        app_splash_advance(22, '文档恢复完成');

        // 全部真实工作完成：进度置 100 后才关闪屏、显示并聚焦主窗口
        __splash_percent = 100;
        app_emit_splash_progress(5, '正在完成...', 100);
        // 置位 MAIN_SCRIPT_LOADED，闪屏的 5s 诊断据此判断主脚本是否卡死
        window.__TAURI__?.core.invoke('main_signal_loaded').catch(() => {});
        await main_hide_splashscreen(true);

    } catch (error) {
        console.error('初始化失败:', error);
        // 闪屏还开着就把错误送过去显示，避免用户面对一个永远停在"正在启动"的白屏
        app_emit_splash_progress(-1, '初始化失败: ' + (error?.message || error));
        await main_hide_splashscreen(true);
        window.main_show_error_dialog(
            window.i18n?.format_translate('errors.initFailed') || '初始化失败',
            window.i18n?.format_translate('errors.initFailedDesc') || '应用初始化失败，请刷新页面重试'
        );
    }
}

// 启动
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => main_init_all());
} else {
    main_init_all();
}

// 【虚拟桌面/最小化返回黑屏保险层】
// WebView2 渲染器被系统挂起后（虚拟桌面切换、遮挡误判），恢复时可能残留
// 冻结帧。Rust 侧已禁用遮挡判定根治；此处再在重新可见时强制合成器重绘一次。
document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    try {
        document.body.style.transform = 'translateZ(0)';
        requestAnimationFrame(() => {
            requestAnimationFrame(() => {
                document.body.style.removeProperty('transform');
            });
        });
    } catch (_) {}
});

/**
 * 应用退出保存流程：
 * Rust 侧拦截主窗口 CloseRequested 并发出 app-close-requested，
 * 前端完成批注/阅读位置保存后调用 app_confirm_close 放行关闭。
 * Rust 侧另有 3 秒超时兜底，前端异常时也能退出。
 */
function init_app_close_flow() {
    if (!window.__TAURI__) return;
    const { listen } = window.__TAURI__.event;
    const { invoke } = window.__TAURI__.core;
    let _closing = false;
    window.__appCloseSaveDone = false;

    listen('app-close-requested', async () => {
        if (_closing) return;
        _closing = true;
        try {
            const flags = window.__restoreFlags || { strokesMode: 'save', preview: true };
            const mode = flags.strokesMode || 'save';
            // 笔迹保存：仅 mode==='ask' 时弹窗；浏览记录永远由自身开关决定，
            // 不参与弹窗（「每次关闭时询问」只针对笔迹）
            let save_strokes;
            if (mode === 'ask') {
                // 对话框会阻塞远超 6 秒：先通知 Rust 切换到对话框专用的长兜底计时
                try { await invoke('app_close_dialog_mode'); } catch (_) {}
                const choice = await window.main_show_close_confirm_dialog?.();
                // 对话框缺失/异常时按不保存处理（保守：不写也不删）
                save_strokes = choice === 'save';
            } else {
                save_strokes = mode === 'save';
            }
            const save_preview = flags.preview !== false;

            const reader = window.documentReaderManager;
            if (reader && (save_strokes || save_preview)) {
                // 退出路径跳过空闲调度立即写盘（高负载下 idle 回调可能被长期饥饿）
                if (save_strokes) {
                    await reader._save_annotations_to_cache?.({
                        awaitIdle: false,
                        includeStrokes: true,
                        includeViewport: save_preview
                    });
                } else {
                    // 不保存笔迹：覆盖写会保留旧笔迹，必须清掉缓存文件，
                    // 否则下次启动旧笔迹在「笔迹保存已关」的状态下复活
                    await reader.delete_annotation_cache_files?.();
                }
                await reader._save_last_doc_state?.({ includeViewport: save_preview });
            } else if (reader) {
                // 笔迹与浏览记录都不保存 = 等同旧版关闭总开关：清理残留状态
                await reader.delete_annotation_cache_files?.();
                try {
                    await invoke('settings_save_all', { settings: { lastOpenDoc: null } });
                } catch (_) {}
            }
            // 标记已完成，beforeunload 兜底保存可跳过（避免大文档退出时双倍序列化+写盘）
            window.__appCloseSaveDone = true;

            // 自动更新（完全自动档位）：数据都保存完了，退出前静默安装。
            // 失败只记日志、绝不阻止关闭；正式版门控与路径白名单在 Rust 侧。
            try {
                await window.autoUpdate?.install_on_exit?.();
            } catch (e) {
                console.warn('[close-flow] 退出时自动安装更新失败:', e);
            }
        } catch (e) {
            console.error('[close-flow] 退出保存失败:', e);
        } finally {
            try {
                await invoke('app_confirm_close');
            } catch (e) {
                console.error('[close-flow] 确认关闭失败:', e);
            }
        }
    }).catch(e => console.error('[close-flow] 注册关闭监听失败:', e));
}

// 清理：仅做 best-effort 兜底快照保存。
// 注意：退出路径绝不删除批注缓存（delete_annotation_cache_files 只能由显式用户操作触发），
// 正常关闭由 init_app_close_flow 的拦截流程保证保存完成，此处覆盖极端情况；
// close-flow 已成功保存时跳过，避免大文档退出时双倍序列化+写盘
document.addEventListener('beforeunload', () => {
    if (window.__appCloseSaveDone) return;
    const flags = window.__restoreFlags;
    const mode = flags?.strokesMode || 'save';
    // 询问模式：笔迹保存与否由关闭对话框决定，兜底路径不得擅自替用户做主写盘
    if (mode === 'ask') return;
    const save_strokes = mode === 'save';
    const save_preview = !flags || flags.preview !== false;
    const reader = window.documentReaderManager;
    if (!reader) return;
    try {
        if (save_strokes || save_preview) {
            if (save_strokes) {
                reader._save_annotations_to_cache?.({ awaitIdle: false, includeViewport: save_preview });
            } else {
                reader.delete_annotation_cache_files?.();
            }
            reader._save_last_doc_state?.({ includeViewport: save_preview });
        }
    } catch (e) {
        console.error('[beforeunload] 保存失败:', e);
    }
});
