/**
 * 文档阅读器 · 页面侧边栏、虚拟列表、缩略图队列/缓存、大纲、页码同步
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_sidebar()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { create_outline_controller } from '../outline.js';
import { SIDEBAR_THUMB_MAX_W, SIDEBAR_ITEM_CONTENT_W, SIDEBAR_ITEM_GAP, SIDEBAR_ITEM_MIN_H, SIDEBAR_ITEM_MAX_H, SIDEBAR_ITEM_DEFAULT_ASPECT, SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO } from './constants.js';

/**
 * 高清缩略图的倍率区间。
 *
 * 普通档仍是 calc_ui_dpr(1,1)：缩略图不是阅读对象，1 CSS px 1 个位图 px 足够。
 * 高清档必须至少达到「显示设备像素 1:1」，也就是 css 宽 × 显示 DPR：
 *  - 显示 DPR ≤ 2 的屏幕保持原来的 2x 超采样（画质不降；DPR=2 时正好 1:1）；
 *  - DPR 3/4 的高分屏按显示密度栅格化。固定 2x 在 3x 屏上只有 2/3 密度，
 *    这正是「高清档仍然糊」的来源。
 * 上限 4 是倍率上限，面积另由 SIDEBAR_THUMB_MAX_DEV_PIXELS 兜底：
 * css 宽 ≤ SIDEBAR_THUMB_MAX_W(280) → 设备宽 ≤ 1120，A4 面积约
 * 1120×1586 ≈ 1.78M px，RGBA 临时画布约 7.1MB（DPR=2 时仅 1.8MB）。
 * 再高的倍率肉眼无增益，只增加栅格化与 JPEG 编码成本。
 */
const SIDEBAR_THUMB_HD_MIN_DPR = 2;
const SIDEBAR_THUMB_HD_MAX_DPR = 4;

/**
 * 单张缩略图的设备像素预算（宽 × 高）。
 *
 * 倍率上限 4 只管倍率，不管面积：长页（aspect 0.2）在 280 CSS 宽 × DPR4 时
 * 是 1120×5600 ≈ 6.2M px（RGBA 约 24.7MB），而缩略图走的是**串行**车道，
 * 一页的超大栅格化/编码就够让整屏缩略图排队等它。
 *
 * 取 2.0M 的依据：A4 在最大宽 1120、DPR4 时是 1120×1600 = 1.79M，正常页面
 * 完全不受影响（DPR≤2 时连一半都用不到）；只有「长页 × 高倍率」这种
 * 面积失控的组合会被压低。见 _sidebar_thumb_canvas_size。
 */
const SIDEBAR_THUMB_MAX_DEV_PIXELS = 2 * 1000 * 1000;

/**
 * 已编码缩略图的二级缓存（archive）预算。
 *
 * 缩略图 LRU（12/24/30，按性能档位）只保留「最近显示的页」；用户来回滚动时，
 * 被驱逐的页再次进入窗口就要重走 栅格化/复用绘制 + JPEG 编码。已编码的 JPEG
 * blob 本身很小（一张 556×794 的文本页约 30~80KB），按内容留在二级缓存里，
 * 重入就只是一次 Map 查找，不再重栅格化。
 *
 * 8MB ≈ 100~200 张高清缩略图；240 条是条目数上限，防止极小的 blob 占满 Map。
 * 预算放在实例字段（`_sidebar_thumb_archive()`）而不是直接读常量：内存紧张时
 * 可以运行时设成 0 关闭，行为与改动前完全一致。
 */
const SIDEBAR_THUMB_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024;
const SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES = 240;

/**
 * 预取/保留半径：只留「可见或紧邻」的页（当前页 ±1）。
 *
 * 以前预取窗口是 ±NAV_PRERENDER_DISTANCE（10 屏）：文档一打开就在后台把 20 页
 * 缩略图栅格化进缓存，即使侧边栏从未打开过。那是纯投机 —— 用户可能整场都在
 * 看正文。现在窗口跟随当前页，方向只决定先取哪一侧；窗口外的排队项按
 * `_sidebar_prefetch_window` 判失效，二级缓存也按同一窗口裁剪
 * （见 `_sidebar_thumb_archive_prune`）。
 */
const SIDEBAR_THUMB_KEEP_RADIUS = 1;

const sidebar_methods = {
    /**
     * 让页面侧边栏跟随当前页：标题、高亮项、并把活动项滚进视口。
     *
     * 此前 current_index 只在侧边栏打开那一刻被快照一次，之后所有翻页路径
     * 都只更新工具栏文字，侧边栏便永久停在打开时的页（通常是第 1 页）。
     * 虚拟化侧边栏更糟：滚动重绘复用同一个过期快照，每次都把旧页标成 active。
     *
     * 只在页码真正变化时滚动：用户手动滚侧边栏挑页时不应被反复拽回，
     * 页码没变的重复 _update_page_indicator（如防抖保存）也不写 scrollTop。
     */
    _sync_page_sidebar() {
        const sidebar = document.getElementById('drPageSidebar');
        if (!sidebar || !this.page_manager) return;
        const idx = this.page_manager.current_index;
        const total = this.page_manager.get_page_count();

        const title = sidebar.querySelector('.dr-page-sidebar-title');
        if (title) title.textContent = `页面 (${idx + 1}/${total})`;

        const content = sidebar.querySelector('.dr-page-sidebar-content');
        if (!content) return;

        let active_el = null;
        for (const item of content.querySelectorAll('.dr-page-sidebar-item')) {
            const on = Number(item.dataset.page) === idx;
            if (on) active_el = item;
            // 只在状态真的变化时 toggle：非活动项本来就没有 active，
            // 对最多 160 项逐个 toggle 会触碰每一项的样式失效集合，纯属白做。
            // 保留 querySelectorAll 遍历（而不是按页建 Map）是为了不改动
            // 虚拟/非虚拟两条建项路径共享的 DOM 契约。
            if (item.classList.contains('active') === on) continue;
            item.classList.toggle('active', on);
        }

        if (this._sidebar_last_synced_page === idx) return;
        this._sidebar_last_synced_page = idx;

        // D3：滚动跟随移出本次任务（rAF = 本帧布局之后），并且只读缓存的
        // content 视口矩形 —— 它只在侧边栏打开/窗口尺寸变化时才变，滚动
        // 改变的只是内容偏移。旧实现在扫描任务里刚写完 DOM 就 getBoundingClientRect
        // 两次，强制同步布局（惯性期每 33ms 一次）。
        // 没有 rAF 的执行型测试环境同步执行，行为与旧实现一致。
        const follow = () => {
            // 侧边栏已关闭（rAF 可能在 _close_page_sidebar 之后才落地）：
            // 内容容器脱离文档树，读矩形只会拿到 0。
            if (content.isConnected === false) return;
            if (active_el) {
                let cr = this._sidebar_content_rect;
                const band = document.documentElement?.style?.getPropertyValue?.('--dr-toolbar-band') || '';
                // 视口矩形与滚动偏移无关，但把 scrollTop 计入缓存键是刻意的保守项：
                // 我们刚写过 scrollTop 时旧矩形可能来自写之前（执行型守卫正是靠
                // 这一点分辨「重复同步是否真的又滚了一次」）。
                const st = content.scrollTop;
                if (!cr || cr.el !== content || cr.band !== band || cr.scroll_top !== st) {
                    const r = content.getBoundingClientRect();
                    cr = this._sidebar_content_rect = { el: content, band, scroll_top: st, top: r.top, bottom: r.bottom };
                }
                // 用视口矩形而非 offsetTop：非虚拟化下 content 不是定位祖先，
                // offsetTop 会把 header 高度算进去，滚动位置会偏一截。
                const ir = active_el.getBoundingClientRect();
                if (ir.top < cr.top) content.scrollTop = Math.max(0, content.scrollTop - (cr.top - ir.top));
                else if (ir.bottom > cr.bottom) content.scrollTop += ir.bottom - cr.bottom;
            } else {
                // 虚拟化侧边栏：活动项尚未渲染，按索引定位；scroll 事件触发的
                // 重绘会用实时 current_index 建项（见 _setup_virtual_page_sidebar）
                const off = this._sidebar_offsets?.[idx];
                const h = this._sidebar_heights?.[idx];
                content.scrollTop = Math.max(0, (off || 0) - (h || 0));
            }
        };
        if (typeof requestAnimationFrame === 'function') {
            if (this._sidebar_follow_raf != null && typeof cancelAnimationFrame === 'function') {
                cancelAnimationFrame(this._sidebar_follow_raf);
            }
            this._sidebar_follow_raf = requestAnimationFrame(() => {
                this._sidebar_follow_raf = null;
                follow();
            });
        } else {
            follow();
        }
    },

    _toggle_page_sidebar() {
        const existing_sidebar = document.getElementById('drPageSidebar');
        if (existing_sidebar) {
            this._close_page_sidebar();
            return;
        }

        // 真正打开：停掉后台预取，并让出排队的预取项（在途的跑完后结果仍进缓存，
        // 打开后的正常加载流程会命中它）。之后由 IntersectionObserver 接管。
        this._cancel_sidebar_thumb_prefetch();
        for (let i = this._sidebar_thumb_queue.length - 1; i >= 0; i--) {
            const it = this._sidebar_thumb_queue[i];
            if (!it.prefetch) continue;
            this._sidebar_thumb_queue.splice(i, 1);
            this._sidebar_thumb_queued.delete(it.page_index);
        }

        // 侧边栏建出来前先定好工具栏让位高度：它一插入就会按 bottom 布局，
        // 晚一步会让它在首帧压住工具栏，出现一帧跳动。
        this._sync_sidebar_toolbar_band();
        // 内容视口矩形按元素身份 + 工具栏让位高度缓存（D3），重开先作废。
        this._sidebar_content_rect = null;
        if (typeof window !== 'undefined' && window.addEventListener) {
            this._sidebar_rect_on_resize = () => { this._sidebar_content_rect = null; };
            window.addEventListener('resize', this._sidebar_rect_on_resize, { passive: true });
        }

        const sidebar = document.createElement('div');
        sidebar.id = 'drPageSidebar';
        sidebar.className = 'dr-page-sidebar';

        const pages = this.page_manager.pages_list;
        const current_index = this.page_manager.current_index;

        // 创建头部：标题在左，标签页（目录 / 书签）与旋转按钮在右 ——
        // 切换放右侧才不把标题挤成一条，300px 宽度下也放得下两个中文标签。
        const T = (key, fb) => window.i18n?.format_translate?.(key) || fb;
        const header = document.createElement('div');
        header.className = 'dr-page-sidebar-header';

        const tabs = document.createElement('div');
        tabs.className = 'dr-sidebar-tabs';
        tabs.setAttribute('role', 'tablist');
        const TAB_DEFS = [
            ['thumbs', T('reader.sidebar.thumbs', '目录')],
            ['outline', T('reader.sidebar.outline', '书签')],
        ];
        for (const [name, label] of TAB_DEFS) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'dr-sidebar-tab' + (name === 'thumbs' ? ' active' : '');
            b.dataset.tab = name;
            b.setAttribute('role', 'tab');
            b.setAttribute('aria-selected', name === 'thumbs' ? 'true' : 'false');
            b.textContent = label;
            tabs.appendChild(b);
        }

        // 标题文本仍由 textContent 写入 header_title，不能写在 header 自身上 —— 那会把按钮一起抹掉。
        const header_title = document.createElement('span');
        header_title.className = 'dr-page-sidebar-title';
        header_title.textContent = `页面 (${current_index + 1}/${pages.length})`;
        header.appendChild(header_title);
        // 标签页放标题之后（右侧）：与旋转按钮同一侧，切换不再占满整行。
        header.appendChild(tabs);

        const actions = document.createElement('div');
        actions.className = 'dr-sidebar-actions';
        const rot_btn = document.createElement('button');
        rot_btn.className = 'dr-sidebar-rotate-btn';
        rot_btn.type = 'button';
        rot_btn.title = T('reader.rotateTitle', '旋转页面');
        rot_btn.setAttribute('aria-haspopup', 'true');
        rot_btn.setAttribute('aria-expanded', 'false');
        rot_btn.innerHTML = '<img data-icon="arrow-clockwise" width="16" height="16" alt="">';
        actions.appendChild(rot_btn);
        header.appendChild(actions);
        sidebar.appendChild(header);

        // 旋转选项弹层挂在 header 内：随侧边栏一起被 overflow:hidden 裁剪，
        // 不会溢出到页面外，也不需要额外的全局关闭逻辑。
        const rot_menu = document.createElement('div');
        rot_menu.className = 'dr-sidebar-rotate-menu';
        rot_menu.hidden = true;
        rot_menu.setAttribute('role', 'menu');
        for (const deg of [90, 180, 270]) {
            const opt = document.createElement('button');
            opt.className = 'dr-sidebar-rotate-opt';
            opt.type = 'button';
            opt.dataset.deg = String(deg);
            opt.setAttribute('role', 'menuitemradio');
            opt.textContent = `${deg}°`;
            rot_menu.appendChild(opt);
        }
        const rot_reset = document.createElement('button');
        rot_reset.className = 'dr-sidebar-rotate-opt dr-sidebar-rotate-reset';
        rot_reset.type = 'button';
        rot_reset.dataset.deg = '0';
        rot_reset.setAttribute('role', 'menuitemradio');
        rot_reset.textContent = '复位 0°';
        rot_menu.appendChild(rot_reset);
        header.appendChild(rot_menu);

        const close_rotate_menu = () => {
            rot_menu.hidden = true;
            rot_btn.setAttribute('aria-expanded', 'false');
        };
        rot_btn.addEventListener('click', (e) => {
            e.stopPropagation();
            const will_open = rot_menu.hidden;
            rot_menu.hidden = !will_open;
            rot_btn.setAttribute('aria-expanded', will_open ? 'true' : 'false');
        });
        rot_menu.addEventListener('click', (e) => {
            const opt = e.target.closest('.dr-sidebar-rotate-opt');
            if (!opt) return;
            e.stopPropagation();
            close_rotate_menu();
            this.set_page_rotation(Number(opt.dataset.deg))
                .catch((err) => console.warn('[DocumentReader] 旋转失败:', err));
        });
        // 菜单在 document 上收口：点到页面别处时关闭。用 capture 且不阻止传播，
        // 避免与页面自身的点击处理打架（这里只处理 rot_menu 之外的点击）。
        this._rotate_menu_close = (e) => {
            if (rot_menu.hidden) return;
            if (!header.contains(e.target)) close_rotate_menu();
        };
        document.addEventListener('click', this._rotate_menu_close, true);

        // 内容区：三块面板叠放，靠 [hidden] 切换。缩略图沿用原 .dr-page-sidebar-content
        // 类名与结构（_sync_page_sidebar / 虚拟化 / 缩略图加载全依赖它），不受影响。
        const body = document.createElement('div');
        body.className = 'dr-page-sidebar-body';

        const content = document.createElement('div');
        content.className = 'dr-page-sidebar-content';
        content.dataset.tab = 'thumbs';

        const use_virtual_sidebar = pages.length > this._sidebar_virtual_threshold;
        // 条目高按页宽高比算：虚拟窗口的前缀和与非虚拟模式的流式布局共用这一份度量
        this._sidebar_build_metrics(pages);
        if (use_virtual_sidebar) {
            content.classList.add('virtualized');
        } else {
            // 非虚拟化（≤160 页）是一次性建全部条目：同样走条目缓存，
            // 否则每次开关侧边栏都把已解码的缩略图重新解码一遍
            for (let i = 0; i < pages.length; i++) {
                const item = this._sidebar_acquire_item(pages, i);
                content.appendChild(item);
                this._sidebar_apply_cached_thumb(item, i);
            }
        }

        const outline_panel = document.createElement('div');
        outline_panel.className = 'dr-sidebar-panel dr-outline-panel';
        outline_panel.dataset.tab = 'outline';
        outline_panel.hidden = true;

        body.appendChild(content);
        body.appendChild(outline_panel);
        sidebar.appendChild(body);
        document.body.appendChild(sidebar);
        // 主题图标是启动时扫全文档 [data-icon] 一次性加载的，而侧边栏是动态插入的
        // —— 不补这一次，旋转按钮的 <img data-icon> 会停在无 src 的空白。
        window.ThemeManager?.theme_load_icons?.();
        // 侧边栏建好后立刻同步一次按钮态：菜单可能在 open 之前就被旋转过
        this._update_sidebar_rotation_ui();
        // 打开时强制同步一次（不与上一次打开共享页码）：快照的 current_index
        // 可能滞后一帧，且非虚拟化侧边栏初始 scrollTop 为 0
        this._sidebar_last_synced_page = undefined;
        if (use_virtual_sidebar) {
            this._setup_virtual_page_sidebar(content, pages, current_index);
        } else {
            this._setup_page_sidebar_thumbnail_loading(content);
        }
        this._sync_page_sidebar();

        // ── 双标签页切换 ──
        const panels = { thumbs: content, outline: outline_panel };
        const activate_tab = (name) => {
            for (const b of tabs.querySelectorAll('.dr-sidebar-tab')) {
                const on = b.dataset.tab === name;
                b.classList.toggle('active', on);
                b.setAttribute('aria-selected', on ? 'true' : 'false');
            }
            for (const [k, el] of Object.entries(panels)) el.hidden = k !== name;
            if (name === 'outline') this._load_sidebar_outline(outline_panel);
        };
        tabs.addEventListener('click', (e) => {
            const b = e.target.closest('.dr-sidebar-tab');
            if (b) activate_tab(b.dataset.tab);
        });

        // 绑定点击事件
        content.addEventListener('click', (event) => {
            const item = event.target.closest('.dr-page-sidebar-item');
            if (!item || !content.contains(item)) return;
            const page_index = parseInt(item.dataset.page);
            this._scroll_to_page(page_index);
            this.page_manager.current_index = page_index;
            this.active_page_index = page_index;
            this._update_page_indicator();
            this._sync_page_buttons();
            this._close_page_sidebar();
        });

        // 点击外部关闭。handler 与延时句柄都挂在实例上，由 _close_page_sidebar
        // 统一摘除：通过缩略图条目/按钮关闭时这里不会执行，旧实现于是每次打开
        // 都叠加一个 document 监听，闭包还一直持有已移除的 sidebar 子树。
        this._sidebar_outside_handler = (e) => {
            if (!sidebar.contains(e.target) && e.target.id !== 'drPageIndicator') {
                this._close_page_sidebar();
            }
        };
        this._sidebar_outside_timer = setTimeout(() => {
            this._sidebar_outside_timer = null;
            document.addEventListener('click', this._sidebar_outside_handler);
        }, 100);
    },

    /** 侧边栏「书签」标签：懒加载 pdfDoc.getOutline() 并渲染树。 */
    async _load_sidebar_outline(panel) {
        if (!panel || panel.dataset.loaded === '1') return;
        if (!this._active_folder?.pdfDoc) return;
        panel.dataset.loaded = '1';
        if (!this._outline_ctrl) this._outline_ctrl = create_outline_controller();
        await this._outline_ctrl.load(this._active_folder.pdfDoc);
        this._outline_ctrl.render(panel, (page) => {
            // 跳页后保留侧边栏：书签是连续导航（点完一条通常还会点下一条），
            // 关掉等于每点一次都要重新打开。缩略图条目的点击仍保持关闭。
            this._scroll_to_page(page);
            this.page_manager.current_index = page;
            this.active_page_index = page;
            this._update_page_indicator();
            this._sync_page_buttons();
        });
    },

    /** 关侧边栏的统一收口（清 document 级监听）。 */
    _close_page_sidebar() {
        // 跟随的 rAF 与几何缓存一并作废（D3）：侧边栏走后回调不得再读矩形。
        if (this._sidebar_follow_raf != null) {
            if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this._sidebar_follow_raf);
            this._sidebar_follow_raf = null;
        }
        this._sidebar_content_rect = null;
        if (this._sidebar_rect_on_resize) {
            if (typeof window !== 'undefined') window.removeEventListener('resize', this._sidebar_rect_on_resize);
            this._sidebar_rect_on_resize = null;
        }
        // 「点击外部关闭」的延时句柄与监听必须在这里统一撤销：条目点击 /
        // 再次点按钮也会走到这里，旧实现只在 handler 自己触发时移除，
        // 其余关闭路径会把监听和闭包（连同旧 sidebar 子树）永久留下。
        if (this._sidebar_outside_timer != null) {
            clearTimeout(this._sidebar_outside_timer);
            this._sidebar_outside_timer = null;
        }
        if (this._sidebar_outside_handler) {
            document.removeEventListener('click', this._sidebar_outside_handler);
            this._sidebar_outside_handler = null;
        }
        const sidebar = document.getElementById('drPageSidebar');
        if (sidebar) sidebar.remove();
        // 关侧边栏是统一收口：作废代号 + 清空队列，旧位图到达后自行 close 丢弃
        this._sidebar_thumb_reset();
        // observer 的根是旧 content，节点移除后仍挂着会回调到已分离条目；一并断开，
        // 下次打开因 _thumbnail_observer_root 变化自然重建（不影响滚动时不重建）。
        this._thumbnail_observer?.disconnect();
        this._thumbnail_observer = null;
        this._thumbnail_observer_root = null;
        // observer 已断开：配对集合一并清空，下次打开重新登记
        this._observed_thumbs?.clear();
        this._sidebar_thumb_root = null;
        this._sidebar_last_synced_page = undefined;
        // 侧边栏没了：保留策略退回「当前页 ±1」，渲染窗口口径作废
        this._sidebar_rendered_range = null;
        // 关掉后继续在后台预热缩略图（下次打开即命中缓存）
        this._schedule_sidebar_thumb_prefetch();
        if (this._rotate_menu_close) {
            document.removeEventListener('click', this._rotate_menu_close, true);
            this._rotate_menu_close = null;
        }
    },

    /**
     * 缩略图栅格化倍率。
     *
     * 普通档：1x（calc_ui_dpr(1,1)，不随屏幕 DPR 翻倍）。
     * 高清档：至少「显示设备像素 1:1」，且不低于原来的 2x 超采样
     * （倍率区间见 SIDEBAR_THUMB_HD_* 注释；面积上限见 _sidebar_thumb_canvas_size）。
     * 显示 DPR 只从 ResolutionController 取，本文件不自行读 devicePixelRatio。
     * 极低配置模式（_extreme_low_spec）下恒 1x：高清档整体无效，即使设置里开着。
     *
     * 设置改动重启后生效（缓存里是本次会话的旧位图）。
     */
    _sidebar_thumb_dpr() {
        // 极低配置模式：缩略图高清档强制无效（恒 1x）。缩略图不是阅读对象，
        // 高清档是数倍像素；在这种机器上内存与栅格化都该省。
        if (this._extreme_low_spec === true) return 1;
        if (window.DRAW_CONFIG?.sidebarThumbHighRes === true) {
            const rc = window.ResolutionController;
            const display = rc && typeof rc.display_dpr === 'function' ? rc.display_dpr() : 1;
            return Math.min(SIDEBAR_THUMB_HD_MAX_DPR,
                Math.max(SIDEBAR_THUMB_HD_MIN_DPR, Number(display) || 1));
        }
        const rc = window.ResolutionController;
        return rc && rc.calc_ui_dpr ? rc.calc_ui_dpr(1, 1) : 1;
    },

    /**
     * 缩略图画布尺寸（CSS 宽 + 页面比例 → 设备像素）。
     *
     * 所有画布尺寸计算都必须走这里（图片页、位图复用、渲染线程、主线程回退），
     * 因为有两道上限不属于「倍率」本身：
     *  1) 高度夹到条目上限 SIDEBAR_ITEM_MAX_H：条目高度本来就由
     *     _sidebar_item_height_for 夹住了，画布再高只会被 CSS 裁掉，长卷轴页却要
     *     多栅格化/编码几百万像素；
     *  2) 设备像素预算 SIDEBAR_THUMB_MAX_DEV_PIXELS：超预算时按面积开方压低
     *     倍率（不低于 1x），见该常量的注释。A4 在 DPR≤4 时都不会触发。
     */
    _sidebar_thumb_canvas_size(css_w, aspect) {
        const a = aspect > 0 ? aspect : SIDEBAR_ITEM_DEFAULT_ASPECT;
        const css_h = Math.max(1, Math.min(SIDEBAR_ITEM_MAX_H, Math.round(css_w / a)));
        let dpr = this._sidebar_thumb_dpr();
        const px = css_w * css_h * dpr * dpr;
        if (px > SIDEBAR_THUMB_MAX_DEV_PIXELS) {
            dpr = Math.max(1, dpr * Math.sqrt(SIDEBAR_THUMB_MAX_DEV_PIXELS / px));
        }
        return {
            dpr,
            css_h,
            canvas_w: Math.max(1, Math.ceil(css_w * dpr)),
            canvas_h: Math.max(1, Math.ceil(css_h * dpr)),
        };
    },

    /**
     * 懒加载图片的显式尺寸属性（Chrome CLS 审计「Lazy-loaded images should
     * have explicit dimensions」的要求）：无属性时浏览器给 lazy 图分配 0×0
     * 初始盒，src 到达后突然扩张引发布局偏移、挤压/裁切相邻内容。
     * 缩略图的布局盒由条目高度决定（_sidebar_item_height_for 同源：页真实
     * 宽高比），属性从这里写入同一组数字；CSS 的 100%×100% 仍主导布局，
     * 属性只承担预分配与宽高比声明，二者不冲突。
     */
    _sidebar_thumb_img_dimensions(img, page) {
        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
        const size = this._sidebar_thumb_canvas_size(SIDEBAR_ITEM_CONTENT_W, aspect);
        img.width = SIDEBAR_ITEM_CONTENT_W;
        img.height = size.css_h;
    },

    /**
     * 第 i 页的条目高度（border-box）。缩略图区按该页真实宽高比算：
     * 横版页矮、竖版页高，条目本身就是一个缩小的页面。
     */
    _sidebar_item_height_for(page) {
        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
        const h = Math.round(SIDEBAR_ITEM_CONTENT_W / aspect) + 4; // + 上下边框
        return Math.max(SIDEBAR_ITEM_MIN_H, Math.min(SIDEBAR_ITEM_MAX_H, h));
    },

    /**
     * 建/刷新条目度量。heights 是含间距的步长，offsets 是每项起始位置（前缀和），
     * 虚拟窗口靠它们定位；改侧边栏宽度/间距必须同步这里与 CSS。
     */
    _sidebar_build_metrics(pages) {
        const n = pages.length;
        this._sidebar_heights = new Array(n);
        this._sidebar_offsets = new Array(n);
        let acc = 0;
        for (let i = 0; i < n; i++) {
            this._sidebar_offsets[i] = acc;
            this._sidebar_heights[i] = this._sidebar_item_height_for(pages[i]) + SIDEBAR_ITEM_GAP;
            acc += this._sidebar_heights[i];
        }
        this._sidebar_total_height = acc;
    },

    /** 二分：滚动偏移落在第几项（超出末尾时夹到最后一项）。 */
    _sidebar_index_at_offset(offset) {
        const offs = this._sidebar_offsets;
        if (!offs || offs.length === 0) return 0;
        let lo = 0, hi = offs.length - 1, ans = 0;
        while (lo <= hi) {
            const mid = (lo + hi) >> 1;
            if (offs[mid] <= offset) { ans = mid; lo = mid + 1; } else { hi = mid - 1; }
        }
        return ans;
    },

    _create_page_sidebar_item(page, index, current_index) {
        const is_active = index === current_index;
        const page_label = `第 ${page.page_num || index + 1} 页`;
        const item = document.createElement('div');
        item.className = `dr-page-sidebar-item ${is_active ? 'active' : ''}`;
        item.dataset.page = index;

        const thumbnail_src = page.thumbnail_url || page.image_url;
        let thumb_el;
        if (page.render_mode === 'pdfjs') {
            // 全局 20 画布口径：PDF 缩略图占位**不再是 canvas**。非虚拟化侧边栏
            // 一次可建 160 个条目，每页一块占位画布会直接击穿全局名额。占位用
            // 同 class/dataset 的 div（外观与加载态完全一致），真正栅格化时才从
            // 受限额的临时画布池取一块工作画布，编码成 blob 后立即归还。
            const placeholder = document.createElement('div');
            placeholder.className = 'dr-page-sidebar-thumb dr-page-sidebar-pdf-thumb is-loading';
            placeholder.dataset.page = index;
            placeholder.setAttribute('role', 'img');
            placeholder.setAttribute('aria-label', page_label);
            thumb_el = placeholder;
            item.classList.add('loading');
        } else if (thumbnail_src) {
            // 图片页不再直接使用全分辨率原图（正文的 image_url 可达数千像素，
            // 一个条目解码后就是几十 MB，条目缓存上限 200 个）。先放入无 src
            // 的 img 占位，由 _sidebar_apply_image_thumb 生成封顶 SIDEBAR_THUMB_MAX_W
            // 的缩略图；生成失败才回退原图。
            const img = document.createElement('img');
            img.className = 'dr-page-sidebar-thumb is-loading';
            img.dataset.page = index;
            img.alt = page_label;
            img.loading = 'lazy';
            // lazy 图必须带显式尺寸，否则 0×0 初始盒在 src 到达时引发布局偏移。
            // 可选调用：单切方法执行的测试沙箱没有该 helper 时静默跳过。
            this._sidebar_thumb_img_dimensions?.(img, page);
            thumb_el = img;
            item.classList.add('loading');
        } else {
            thumb_el = document.createElement('div');
            thumb_el.className = 'dr-page-sidebar-thumb is-loading';
            thumb_el.dataset.page = index;
            thumb_el.setAttribute('role', 'img');
            thumb_el.setAttribute('aria-label', page_label);
            item.classList.add('loading');
        }

        const label = document.createElement('span');
        label.textContent = page_label;

        item.appendChild(thumb_el);
        item.appendChild(label);
        return item;
    },

    _setup_virtual_page_sidebar(content, pages, current_index) {
        let render_raf = null;
        let thumb_timer = null;
        // 上一次真正重建的窗口范围 + 文档代号。滚动一像素也重建整窗
        // （replaceChildren + 缩略图调度）是白白放大下面那些并发问题的元凶。
        let last_start = -1, last_end = -1, last_gen = -1, last_scroll_top = -1;
        // 当前窗口内已挂到 spacer 上的条目：page_index -> element。
        // 窗口移动时只对差集做删/增，重叠部分保持不动（不重写 style.top、
        // 不重跑 _sidebar_acquire_item、不让条目缓存无谓走动）。
        let spacer = null;
        let spacer_height = -1;
        const rendered = new Map();

        // 缩略图加载在滚动中先压住：每帧都发新请求会把渲染队列塞满，
        // 挤掉正文预渲染。滚动空闲 120ms 后再按当前窗口补。
        const schedule_thumbs = (immediate) => {
            if (thumb_timer !== null) { clearTimeout(thumb_timer); thumb_timer = null; }
            if (immediate) {
                this._setup_page_sidebar_thumbnail_loading(content);
                return;
            }
            thumb_timer = setTimeout(() => {
                thumb_timer = null;
                // 侧边栏可能已被关闭（content 脱离文档树）：不能再往旧节点上派活
                if (!content.isConnected) return;
                this._setup_page_sidebar_thumbnail_loading(content);
            }, 120);
        };

        const render_window = (from_scroll = false) => {
            render_raf = null;
            // 侧边栏已关闭：排队的 rAF 可能在 _close_page_sidebar 之后才落地。
            // 此时 content 已脱离文档树，继续重建窗口会重新填充刚被
            // _release_sidebar_items 清空的条目缓存、并往游离节点上派缩略图。
            // 用 === false 而不是 !isConnected：测试替身没有该字段。
            if (content.isConnected === false) return;
            // 先比滚动位置：滚动事件成串到达，rAF 合并后位置常常没变，
            // 此时直接返回，省掉 clientHeight 的布局读与两次二分。
            // 视口高度单独变化不会触发重算（旧实现也只在 scroll 事件里重算），
            // 一次真实滚动必然带着新的 scrollTop 走完整路径。
            const scroll_top = content.scrollTop;
            if (scroll_top === last_scroll_top && this._sidebar_gen === last_gen) return;
            last_scroll_top = scroll_top;
            const viewport_h = content.clientHeight || 480;
            const start = Math.max(0, this._sidebar_index_at_offset(scroll_top) - this._sidebar_overscan);
            const end = Math.min(
                pages.length,
                this._sidebar_index_at_offset(scroll_top + viewport_h) + 1 + this._sidebar_overscan
            );

            // 窗口没变就不重建：条目复用后位置/尺寸/缩略图都已就位。
            // 代号变了（旋转/换文档调过 _release_sidebar_items）必须重建，
            // 否则旧朝向的条目会一直留在屏幕上。
            if (start === last_start && end === last_end && this._sidebar_gen === last_gen) return;
            // 渲染窗口是保留策略的「可见」口径（虚拟模式下 connected 条目即此范围）：
            // 记下来供 _sidebar_thumb_keep_window 使用。
            this._sidebar_rendered_range = [start, end];
            const gen_changed = this._sidebar_gen !== last_gen;
            last_start = start; last_end = end; last_gen = this._sidebar_gen;

            if (!spacer) {
                spacer = document.createElement('div');
                spacer.className = 'dr-page-sidebar-virtual-spacer';
            }
            // 同值不重写：spacer 高度在侧边栏存续期间是常量，每次窗口滑动
            // 都赋一次同样的字符串只会平白给样式表打脏标记。
            if (spacer_height !== this._sidebar_total_height) {
                spacer_height = this._sidebar_total_height;
                spacer.style.height = `${spacer_height}px`;
            }

            // 代号变化 = 旧朝向/旧文档：全部作废重建。否则只摘掉滚出窗口的。
            if (gen_changed) {
                for (const [i, el] of rendered) {
                    el.remove?.();
                    rendered.delete(i);
                }
            } else {
                for (const [i, el] of rendered) {
                    if (i < start || i >= end) {
                        el.remove?.();
                        rendered.delete(i);
                    }
                }
            }
            // 只补窗口里新出现的项；重叠项保持原节点与原样式。
            for (let i = start; i < end; i++) {
                if (rendered.has(i)) continue;
                const item = this._sidebar_acquire_item(pages, i);
                item.style.top = `${this._sidebar_offsets[i]}px`;
                // 必须先入文档树：_sidebar_apply_cached_thumb 内部用 replaceWith
                // 把 canvas 换成 img，游离节点上 replaceWith 是空操作
                spacer.appendChild(item);
                rendered.set(i, item);
                this._sidebar_apply_cached_thumb(item, i);
            }

            // spacer 已在树上时无需重挂（真实 DOM）。首次挂载/mock 未建模
            // parentNode 时照旧调用，保证内容容器里始终是这一个 spacer。
            if (!spacer.parentNode) content.replaceChildren(spacer);
            // 窗口移动后：留在窗口外的已编码缩略图不再保留（保留规则见
            // _sidebar_thumb_keep_window）。
            this._sidebar_thumb_archive_prune();
            schedule_thumbs(!from_scroll);
        };

        const schedule_render = () => {
            if (render_raf !== null) return;
            // 显式箭头：rAF 会给回调传时间戳，直接传 render_window 会让
            // from_scroll 恒为真（首帧也被当成滚动）。
            render_raf = requestAnimationFrame(() => render_window(true));
        };

        content.addEventListener('scroll', schedule_render, { passive: true });
        const ci = Math.max(0, Math.min(current_index, pages.length - 1));
        content.scrollTop = Math.max(0,
            (this._sidebar_offsets[ci] || 0) - (this._sidebar_heights[ci] || 0));
        render_window();
    },

    /**
     * 条目 DOM 缓存只保留最近若干个：缓存本身就是「近期会滚回来的页」的优化，
     * 让整份文档的条目全部常驻反而把虚拟化的意义抹掉。
     * Map 的迭代序即插入序；命中时由 _sidebar_acquire_item 刷新顺序（真 LRU），
     * 超出上限丢最久未用的那批。
     */
    _prune_sidebar_item_cache() {
        while (this._sidebar_item_cache.size > this._sidebar_item_cache_max) {
            const oldest_key = this._sidebar_item_cache.keys().next().value;
            const item = this._sidebar_item_cache.get(oldest_key);
            this._sidebar_item_cache.delete(oldest_key);
            // 条目离开缓存后不会再回到视口，observer 不该继续持有它的 thumb：
            // 旧实现只 observe 不 unobserve，快速滚动时观察集合随滚动距离线性增长。
            this._sidebar_forget_thumb_observers(item);
        }
    },

    /** 条目被淘汰/作废时，把它名下的 thumb 从观察集合里摘干净（含被替换过的节点） */
    _sidebar_forget_thumb_observers(item) {
        const observed = this._observed_thumbs;
        if (!item || !observed) return;
        for (const el of observed) {
            if (item.contains?.(el) || !el.isConnected) this._sidebar_unobserve_thumb(el);
        }
    },

    /**
     * 取（或建）第 i 页的侧边栏条目 —— 虚拟与非虚拟两条建项路径唯一的共同入口。
     *
     * 缓存命中时直接复用元素：<img> 上的解码位图与合成层状态都还在，平滑滚动
     * 不再每滑一屏就重建 DOM + 重新解码一遍缩略图；开关侧边栏同理。
     *
     * 返回的条目**尚未插入文档树**：调用方必须先 append 再让它贴缩略图 ——
     * `_set_sidebar_thumbnail_src` 内部用 replaceWith 把 canvas 换成 img，
     * 游离节点上 replaceWith 是空操作。
     */
    _sidebar_acquire_item(pages, i) {
        const active = i === this.page_manager.current_index;
        const item_h = this._sidebar_item_height_for(pages[i]);
        let item = this._sidebar_item_cache.get(i);
        if (item) {
            // 真 LRU：Map 的迭代序是插入序，命中不刷新的话淘汰的就是
            // 「最早插入」而不是「最久未用」——刚滚回来的页会被先清掉。
            this._sidebar_item_cache.delete(i);
            this._sidebar_item_cache.set(i, item);
            // 页码可能在建项后变化（翻页/滚动）—— 高亮按实时页码刷新
            item.classList.toggle('active', active);
            // 页尺寸可能是后来回填的：每次复用都按最新宽高比刷新高度
            item.style.height = `${item_h}px`;
            return item;
        }
        item = this._create_page_sidebar_item(pages[i], i, this.page_manager.current_index);
        item.style.height = `${item_h}px`;
        this._sidebar_item_cache.set(i, item);
        this._prune_sidebar_item_cache();
        return item;
    },

    /** 条目已在文档树里后调用：命中缩略图缓存就立即回贴，省掉一次 IO 往返 */
    _sidebar_apply_cached_thumb(item, i) {
        if (!item || item.dataset.thumb_src) return;
        let cached = this._sidebar_thumbnail_cache.get(i);
        if (cached === undefined) {
            // LRU 里没有：已编码的二级缓存命中同样零栅格化（见 archive 常量注释）
            cached = this._sidebar_thumb_archive_take?.(i) ?? undefined;
            if (cached === undefined) return;
        } else {
            // 命中即刷新 Map 顺序（真 LRU；迭代序是插入序）
            this._sidebar_thumbnail_cache.delete(i);
            this._sidebar_thumbnail_cache.set(i, cached);
        }
        this._set_sidebar_thumbnail_src(item.querySelector('.dr-page-sidebar-thumb'), i, cached);
        item.dataset.thumb_src = '1';
    },

    /** 作废旧朝向/旧文档的缩略图与条目缓存（旋转、关闭文档、重建侧边栏） */
    _release_sidebar_items() {
        // 后台预取一并取消：换文档/旋转后旧窗口的预取已无意义
        this._cancel_sidebar_thumb_prefetch();
        // 旧朝向/旧文档的在途缩略图必须作废：它们稍后 resolve 时会往已移除的
        // 条目节点上画，且位图已经申请好了——黑窗的那一类竞态就发生在这里。
        this._sidebar_thumb_reset();
        // 单飞缩略图工作画布：归还 temp 池（受池字节/数量上限约束）。
        if (this._sidebar_scratch_canvas) {
            const c = this._sidebar_scratch_canvas;
            this._sidebar_scratch_canvas = null;
            try { this._release_temp_canvas?.(c); } catch (_) {
                try { c.width = 0; c.height = 0; } catch (__) {}
            }
        }
        this._sidebar_item_cache.clear();
        // 度量数组是 O(页数) 的：条目都释放了就不该继续留着整份前缀和
        // （下次打开侧边栏时 _sidebar_build_metrics 会按新文档重建）。
        this._sidebar_offsets = null;
        this._sidebar_heights = null;
        this._sidebar_total_height = 0;
        this._sidebar_rendered_range = null;
        // 旧条目全部作废：observer 的观察集合一并清空（否则它会一直持有旧节点）
        if (this._observed_thumbs) {
            for (const el of this._observed_thumbs) this._thumbnail_observer?.unobserve(el);
            this._observed_thumbs.clear();
        }
        // 虚拟窗口按代号判断是否需要重建：缓存清空后旧窗口里的条目
        // 可能还带着旧朝向，下一次滚动必须强制重来。
        this._sidebar_gen++;
        this._release_sidebar_thumbnail_cache();
    },

    /**
     * 缩略图加载的唯一入队口。所有来源（活动页优先、IntersectionObserver、
     * 无 IO 兜底、失败重试）都必须走这里，由 _sidebar_thumb_drain 串行消费。
     * 同页去重：条目复用/重复 observe 不会让同一页栅格化两遍。
     */
    _sidebar_thumb_enqueue(page_index, img, prefetch = false) {
        if (!img || !Number.isInteger(page_index)) return;
        // 懒加载队列必须只装「用户还会看到的页」：已滚出虚拟窗口的节点从 DOM 移除，
        // 已缓存/已渲染的页没必要再排。先清理再入队，避免队列被永远不会消费的页撑满。
        // 后台预取用的是游离 canvas（不在 DOM 上），不能按 isConnected 拒绝。
        if (!prefetch && (!img.isConnected || img.dataset.rendered === 'true')) return;
        // 这里不能再按 cancelled 标记拒绝入队：标记要等旧渲染在 drain 的 finally
        // 里才清，而期间 IntersectionObserver 不会再次触发（节点仍 intersecting）。
        // 用户快速滚回同一页时那一项就被静默丢掉，缩略图永久空白，直到再次滚出/滚入。
        // 重复请求由 worker 的 coalesce_key('thumb:N') 合流：新请求会取消旧的，安全。
        if (this._sidebar_thumb_queued.has(page_index)) return;
        const page = this.page_manager.pages_list[page_index];
        if (!page) return;
        if (this._sidebar_thumbnail_cache.has(page_index)) return;
        // 已编码的二级缓存里有：直接回贴，不重新排队（否则驱逐后每次滚回都重栅格化）
        const archived = this._sidebar_thumb_archive_take?.(page_index);
        if (archived) {
            this._set_sidebar_thumbnail_src?.(img, page_index, archived);
            img.closest?.('.dr-page-sidebar-item')?.setAttribute('data-thumb_src', '1');
            return;
        }
        this._sidebar_thumb_prune();
        this._sidebar_thumb_queued.add(page_index);
        this._sidebar_thumb_queue.push({ page_index, img, page, gen: this._sidebar_thumb_gen, prefetch });
        this._sidebar_thumb_drain();
    },

    /** 队列项是否失效：预取项没有 DOM 节点，改按「是否还在预取窗口」判断。 */
    _sidebar_thumb_item_stale(it) {
        if (it.gen !== this._sidebar_thumb_gen) return true;
        if (this.page_manager.pages_list[it.page_index] !== it.page) return true;
        if (this._sidebar_thumbnail_cache.has(it.page_index)) return true;
        if (it.prefetch) {
            // 无窗口 = 预取已被手势/关闭取消（见 drain 的让出点），一律视为失效
            return !this._sidebar_prefetch_window ||
                !this._sidebar_prefetch_window.has(it.page_index);
        }
        const root = this._sidebar_thumb_root;
        const in_root = (img) => !root || !root.isConnected || root.contains(img);
        return !it.img.isConnected || !in_root(it.img);
    },

    /**
     * 队列及时清理：滚动/翻页后虚拟窗口会移走条目节点，旧队列项若继续等着被消费，
     * 就会白发一串渲染（位图/GPU 纹理申请后又被丢）。这里在每次入队前把已失效的
     * 项摘掉；正在渲染的那一项如果也失效，直接取消 worker 侧请求并标记作废。
     */
    _sidebar_thumb_prune() {
        // 1) 队列里的旧项：节点已脱离侧边栏、页对象已换、已有结果 → 出队
        for (let i = this._sidebar_thumb_queue.length - 1; i >= 0; i--) {
            const it = this._sidebar_thumb_queue[i];
            if (this._sidebar_thumb_item_stale(it)) {
                this._sidebar_thumb_queue.splice(i, 1);
                this._sidebar_thumb_queued.delete(it.page_index);
            }
        }
        // 2) 正在渲染的项：用户已经滚走/侧边栏关了/旋转了 → 取消在途渲染
        const active = this._sidebar_thumb_active;
        if (active && this._sidebar_thumb_item_stale(active)) {
            this._sidebar_thumb_cancel_render(active.page_index, active.page);
        }
    },

    /**
     * 离场不能立刻撤销：快速滚动时条目会反复进出预加载带，立刻取消会让 worker
     * 一直在「取消 → 重排」之间抖动，反而更慢。给一个延迟缓冲，期间再次进入
     * 视口就撤销这次取消；超时后仍在场外才真正摘队列/取消在途渲染。
     */
    _sidebar_thumb_defer_cancel(page_index, img) {
        if (!img) return;
        this._sidebar_thumb_cancel_defer(img); // 同一节点多次离场，以最后一次为准
        const gen = this._sidebar_thumb_gen;
        const timer = setTimeout(() => {
            this._sidebar_thumb_exit_timers.delete(img);
            if (gen !== this._sidebar_thumb_gen) return; // 关/换/旋转已由 reset 处理
            this._sidebar_thumb_cancel_queued(page_index, img);
        }, 500);
        this._sidebar_thumb_exit_timers.set(img, timer);
    },

    /** 重新进入视口：撤销待执行的离场取消 */
    _sidebar_thumb_cancel_defer(img) {
        const timer = this._sidebar_thumb_exit_timers.get(img);
        if (timer) {
            clearTimeout(timer);
            this._sidebar_thumb_exit_timers.delete(img);
        }
    },

    /** 按页 + 节点摘掉队列项；正在渲染的同页同节点一并取消 */
    _sidebar_thumb_cancel_queued(page_index, img) {
        for (let i = this._sidebar_thumb_queue.length - 1; i >= 0; i--) {
            const it = this._sidebar_thumb_queue[i];
            if (it.page_index === page_index && (!img || it.img === img)) {
                this._sidebar_thumb_queue.splice(i, 1);
                this._sidebar_thumb_queued.delete(it.page_index);
            }
        }
        const active = this._sidebar_thumb_active;
        if (active && active.page_index === page_index && (!img || active.img === img)) {
            this._sidebar_thumb_cancel_render(page_index, active.page);
        }
    },

    /** 作废一页在途缩略图：render-worker 侧发 cancel，结果到达后丢弃位图、不写 DOM */
    _sidebar_thumb_cancel_render(page_index, page) {
        if (!Number.isInteger(page_index)) return;
        this._sidebar_thumb_cancelled.add(page_index);
        if (!page) page = this.page_manager.pages_list[page_index];
        const host = this._render_host;
        if (page && host && host.available && typeof host.cancel_thumb === 'function') {
            try { host.cancel_thumb(page.page_num); } catch (_) {}
        }
    },

    /** 单飞消费：同一时刻只有一条缩略图渲染链在跑（canvas/bitmap/toBlob 不并发） */
    async _sidebar_thumb_drain() {
        if (this._sidebar_thumb_draining) return;
        this._sidebar_thumb_draining = true;
        try {
            while (this._sidebar_thumb_queue.length > 0) {
                // prune 只在该次入队时跑过；drain 期间条目又可能滚走，故这里也判一次
                this._sidebar_thumb_prune();
                if (this._sidebar_thumb_queue.length === 0) break;
                const item = this._sidebar_thumb_queue.shift();
                this._sidebar_thumb_active = item;
                try {
                    // 不再按 cancelled 标记跳过：该标记可能是上一条同页请求留下的，
                    // 新入队的这一项应当照常渲染（旧请求已被 coalesce_key 取消）。
                    await this._load_page_sidebar_thumbnail(item.page_index, item.img);
                } catch (_) {
                    // _load 内部已区分取消/失败并清理加载态，这里只保证队列继续走
                } finally {
                    this._sidebar_thumb_queued.delete(item.page_index);
                    // 被取消的页结果已丢弃；清标记，允许它下次滚回来重新入队
                    this._sidebar_thumb_cancelled.delete(item.page_index);
                    if (this._sidebar_thumb_active === item) this._sidebar_thumb_active = null;
                }
                // 后台预取让出主线程：每页之间等一个空闲期，连续 20 页也不会
                // 把主线程占满（用户输入/翻页始终优先）。在用户可见的加载路径上
                // 不加这段，避免给正常缩略图显示增加延迟。
                if (item.prefetch && this._sidebar_thumb_queue.length > 0) {
                    // 手势期不再继续预取：窗口已随 active 移动，剩余预取项作废，
                    // 交给 prune 摘掉；手势结束后重新调度。
                    if (this._dr_renders_paused?.()) {
                        this._sidebar_prefetch_window = null;
                        this._sidebar_thumb_prune();
                    } else {
                        await new Promise(r => window.requestIdleCallback
                            ? window.requestIdleCallback(r, { timeout: 50 })
                            : setTimeout(r, 0));
                    }
                }
            }
        } finally {
            this._sidebar_thumb_draining = false;
        }
        // drain 期间可能又有新项入队（失败重试），继续排空
        if (this._sidebar_thumb_queue.length > 0) this._sidebar_thumb_drain();
    },

    /** 生命周期重置：作废旧代号与去重集合，取消在途渲染，防止位图写回已移除的 DOM */
    _sidebar_thumb_reset() {
        // 只增代号、清去重集合；旧项留在队列里由 prune/drain 按代号逐条跳过。
        // 不能在 reset 里直接清空队列：旋转后新侧边栏会立刻入队，若此刻旧
        // drain 还在 await，一次清空会把新项也一起清掉（缩略图永不加载）。
        this._sidebar_thumb_gen++;
        this._sidebar_thumb_queued.clear();
        for (const timer of this._sidebar_thumb_exit_timers.values()) clearTimeout(timer);
        this._sidebar_thumb_exit_timers.clear();
        const active = this._sidebar_thumb_active;
        if (active) this._sidebar_thumb_cancel_render(active.page_index, active.page);
    },

    /**
     * 后台预取缩略图：侧边栏没打开时也按当前页 ±NAV_PRERENDER_DISTANCE
     * 逐步把缩略图渲染进缓存，打开侧边栏即可直接命中，不再从零栅格化。
     *
     * 全部走 _sidebar_thumb_enqueue 的单飞队列（同一时刻只有一条渲染链），
     * 空闲时每轮最多入队 4 页；缩略图走独立车道只吃余量槽位，不抢正文渲染。
     */
    _schedule_sidebar_thumb_prefetch() {
        // 保留策略：窗口外（既不可见也不紧邻）的已编码缩略图一律不保留。
        // 放在最前面：无论侧边栏开没开、预取是否被让路，保留规则都要生效。
        this._sidebar_thumb_archive_prune();
        if (!this.is_open || this._sidebar_prefetch_idle !== null) return;
        // 正文正在渲染（滑动/惯性/连点/可见页在途）或窗口尺寸变化中：缩略图是
        // 后台优化，先让路。让路不是永久停手：_sidebar_prefetch_retry 会在忙完后
        // 重新排队。
        if (this._sidebar_prefetch_should_yield()) { this._sidebar_prefetch_retry(); return; }
        if (document.getElementById('drPageSidebar')) return; // 已打开：交给正常加载流程
        const run = () => {
            this._sidebar_prefetch_idle = null;
            this._pump_sidebar_thumb_prefetch();
        };
        this._sidebar_prefetch_idle = window.requestIdleCallback
            ? window.requestIdleCallback(run, { timeout: 1000 })
            : setTimeout(run, 200);
    },

    /**
     * 正文渲染正忙时不预取缩略图。
     *
     * 缩略图是后台优化，而预取链的每一环都要占主线程（drawImage / JPEG 编码 /
     * DOM 回贴）和渲染线程槽位。连续运动（拖拽/滚轮/捏合）、惯性、连点翻页都算忙；
     * 另外只要还有可见页的渲染在途，也不插队。
     *
     * 此前只挡了连点翻页：滑动期间照样预取，正好与可见页的首帧争主线程。
     * 可见页扫描放最后：运动期的前几条已经短路，静止时才做 O(页数) 的检查。
     */
    _sidebar_prefetch_should_yield() {
        if (this._dr_renders_paused()) return true;
        if (this._dr_momentum_active === true) return true;
        if (this._dr_flipping_rapidly()) return true;
        // 窗口尺寸变化中：几何与页位置每帧都在变，预取窗口立即作废，
        // 且 resize 的轻量通道本身就在跑全量可见性扫描（LoAF 实测）。
        if (this._resize_heavy_timer != null) return true;
        const pages = this.page_manager?.pages_list;
        if (pages) {
            for (let i = 0; i < pages.length; i++) {
                const p = pages[i];
                if (p && p.is_visible && p.pdf_render_promise) return true;
            }
        }
        return false;
    },

    /** 让路后重新排队：忙完（或超时）再来，保证预取链不会永久断掉。 */
    _sidebar_prefetch_retry() {
        if (this._sidebar_prefetch_retry_timer != null) return;
        this._sidebar_prefetch_retry_timer = setTimeout(() => {
            this._sidebar_prefetch_retry_timer = null;
            this._schedule_sidebar_thumb_prefetch();
        }, 300);
    },

    _cancel_sidebar_thumb_prefetch() {
        if (this._sidebar_prefetch_retry_timer != null) {
            clearTimeout(this._sidebar_prefetch_retry_timer);
            this._sidebar_prefetch_retry_timer = null;
        }
        if (this._sidebar_prefetch_idle === null) return;
        if (window.cancelIdleCallback) window.cancelIdleCallback(this._sidebar_prefetch_idle);
        else clearTimeout(this._sidebar_prefetch_idle);
        this._sidebar_prefetch_idle = null;
    },

    _pump_sidebar_thumb_prefetch() {
        if (!this.is_open || document.getElementById('drPageSidebar')) return;
        // idle 回调可能在手势开始后才执行：调度时是空闲，执行时不是了。
        if (this._dr_renders_paused?.()) return;
        // 同 _schedule：idle 可能在 resize 开始后才触发，这一轮直接放弃。
        if (this._resize_heavy_timer != null) return;
        // 后台预取只在渲染线程可用时做：没有 worker 时宁可不预取，
        // 也不把缩略图栅格化压到主线程上（那会挤占正常操作）。
        if (!this._render_host?.available) return;
        const pages = this.page_manager?.pages_list || [];
        const center = this.active_page_index;
        if (center < 0 || pages.length === 0) return;
        if (this._sidebar_prefetch_should_yield()) { this._sidebar_prefetch_retry(); return; }

        // 保留策略：只预热「一定还会被看到」的页 —— 当前页 ±1（可见或紧邻），
        // 先取滚动方向那一侧。以前窗口是 ±NAV_PRERENDER_DISTANCE，且上限按缓存
        // 容量放宽，等于在用户可能永远不打开侧边栏时也持续栅格化二十页。
        // 超出窗口的排队项由 _sidebar_thumb_prune 经 _sidebar_prefetch_window 丢掉。
        const dir = this._dr_nav_dir === -1 ? -1 : 1;
        const win = new Set();
        for (let d = 0; d <= SIDEBAR_THUMB_KEEP_RADIUS; d++) {
            for (const side of (d === 0 ? [0] : [dir, -dir])) {
                const i = center + side * d;
                if (i >= 0 && i < pages.length) win.add(i);
            }
        }
        this._sidebar_prefetch_window = win;

        // 由近到远收集候选：只预取 PDF 页（图片页缩略图本来就有现成 src）
        const candidates = [];
        for (const i of win) {
            const page = pages[i];
            if (!page || page.render_mode !== 'pdfjs') continue;
            if (this._sidebar_thumbnail_cache.has(i) || this._sidebar_thumb_queued.has(i)) continue;
            // 二级缓存里已有编码产物：预取它纯属重复栅格化
            if (this._sidebar_thumb_archive_has?.(i)) continue;
            candidates.push(i);
        }

        let budget = 4;
        for (const i of candidates) {
            if (budget <= 0) break;
            budget--;
            // 全局 20 画布口径：预取排队项不再预先创建游离 canvas（一轮最多
            // 4 个、窗口 ±1 最多 3 个，积压时同样击穿名额）。入队的是无布局的
            // div 占位，消费时才从受限额临时画布池取工作画布；dataset.cssW
            // 保留与真实条目一致的栅格化宽度。
            const placeholder = document.createElement('div');
            placeholder.className = 'dr-page-sidebar-thumb dr-page-sidebar-pdf-thumb is-loading';
            placeholder.dataset.page = String(i);
            placeholder.dataset.cssW = String(SIDEBAR_THUMB_MAX_W);
            this._sidebar_thumb_enqueue(i, placeholder, true);
        }
        // 窗口很小（±1 最多 3 页），一轮就能全部入队；这条续期只在窗口
        // 被调大时才需要（旧 ±NAV_PRERENDER_DISTANCE 靠它排完剩余候选）。
        // 静止时预取链到此为止，页变了由 _update_page_indicator 重新调度。
        if (candidates.length > 4) this._schedule_sidebar_thumb_prefetch();
    },

    _setup_page_sidebar_thumbnail_loading(content) {
        this._sidebar_thumb_root = content;
        const unloaded_imgs = Array.from(content.querySelectorAll('.dr-page-sidebar-thumb.is-loading'));
        if (unloaded_imgs.length === 0) return;

        // 优先加载当前活动页的缩略图。
        // 不再把「正文可见页」拉进来：那是正文正在栅格化的页，侧边栏缩略图
        // 跟它们抢同一个渲染线程只会拖慢首屏；其余条目由下方 IntersectionObserver
        // 按侧边栏自身视口加载（root 是 content）。
        // 窗口里每页至多一个 thumb，所以 filter 最多命中一个元素：不需要再 sort
        // （对 0/1 个元素 sort 恒等，比较函数里的 parseInt 纯属白算）。
        const priority_imgs = unloaded_imgs
            .filter(img => parseInt(img.dataset.page) === this.active_page_index);

        // 所有来源统一走 _sidebar_thumb_enqueue（单飞串行队列）。
        // 老代码这里还有一个闭包版 load_next（max_concurrent=1），但下面的
        // observer 回调直接调 _load_page_sidebar_thumbnail，把那条限流整个绕过：
        // 200px margin 内十来个条目同时起渲染链 → 位图/画布/GPU 纹理并发申请，
        // 偶发黑窗。现在优先级只决定入队顺序，不再决定并发度。
        for (const img of priority_imgs) {
            this._sidebar_thumb_enqueue(parseInt(img.dataset.page), img);
        }

        const deferred_imgs = unloaded_imgs.filter(img => !priority_imgs.includes(img));
        if (deferred_imgs.length === 0) return;

        if (!window.IntersectionObserver) {
            // 不支持 IntersectionObserver 时同样入队（先前是直接并发调 8 个）
            deferred_imgs.slice(0, 8).forEach(img => {
                this._sidebar_thumb_enqueue(parseInt(img.dataset.page), img);
            });
            return;
        }

        // observer 只建一次：滚动重绘会反复走到这里，每次 new 一个再 disconnect
        // 是老的高频分配来源（条目复用以���，待加载的图已经很少，更不该为此重建）。
        // 唯一必须重建的情况是滚动容器换了（侧边栏关掉再打开是新的 content）。
        if (!this._thumbnail_observer || this._thumbnail_observer_root !== content) {
            this._thumbnail_observer?.disconnect();
            this._thumbnail_observer_root = content;
            // 使用IntersectionObserver加载可见区域的缩略图
            this._thumbnail_observer = new IntersectionObserver((entries) => {
                for (const entry of entries) {
                    const img = entry.target;
                    const page_index = parseInt(img.dataset.page);
                    if (!entry.isIntersecting) {
                        // 滚出「视口 + 前后预留带」的页用户短期不会再看到，但**不立刻**
                        // 取消：快速滚动会反复进出边界，立刻撤销会让 worker 在
                        // 取消↔重排之间抖动。延迟 500ms 再摘队列/取消在途渲染；
                        // 期间重新进入就由下面的分支撤销这次延迟。
                        // 不能在 intersect 时 unobserve —— 那样收不到离场事件。
                        this._sidebar_thumb_defer_cancel(page_index, img);
                        continue;
                    }
                    this._sidebar_thumb_cancel_defer(img); // 回来了，撤销待执行的取消
                    // 入队而不是直接渲染：一批 entry 可能同时十几个 intersecting，
                    // 直接调会瞬间叠起十几条渲染链（黑窗的根因）。
                    this._sidebar_thumb_enqueue(page_index, img);
                }
            }, {
                root: content,
                // 前后各留一页多的余量：用户来回滚一小段时条目始终算「在场」，
                // 不会刚出视口就被排进取消流程（配合上面的 500ms 时间缓冲）。
                rootMargin: '480px 0px',
                threshold: 0.01
            });
        }

        // 观察与登记必须成对：_observed_thumbs 是 prune/复位时能精确 unobserve
        // 的依据（observer 自身的目标集合只增不减）。
        this._observed_thumbs ??= new Set();
        deferred_imgs.forEach(img => {
            this._thumbnail_observer.observe(img);
            this._observed_thumbs.add(img);
        });
    },

    /** observe/unobserve 成对登记：目标集合只增不减会把已移除条目永久留住 */
    _sidebar_observe_thumb(el) {
        if (!el || !this._thumbnail_observer) return;
        this._observed_thumbs ??= new Set();
        this._thumbnail_observer.observe(el);
        this._observed_thumbs.add(el);
    },

    _sidebar_unobserve_thumb(el) {
        if (!el) return;
        this._thumbnail_observer?.unobserve(el);
        this._observed_thumbs?.delete(el);
    },

    /**
     * 有限次延迟重试（1.2s × 3）：取消降级与内存类失败（retryable=true）共用，
     * 避免快速滚动或账本孤儿回收窗口内留下永久空白缩略图。
     * @returns {boolean} 是否已安排重试（false = 重试额度用尽，调用方自行收尾）
     */
    _sidebar_thumb_limited_retry(page_index, img, page) {
        page._thumb_retry = (page._thumb_retry || 0) + 1;
        if (page._thumb_retry > 3) return false;
        const gen = this._sidebar_thumb_gen;
        setTimeout(() => {
            if (gen !== this._sidebar_thumb_gen) return; // 关/换/旋转后不再重试
            if (!this._sidebar_thumbnail_cache.has(page_index) &&
                this.page_manager.pages_list[page_index] === page &&
                img.isConnected) {
                // 重试同样入队：直接调会让取消重试与 observer 新条目叠加并发
                this._sidebar_thumb_enqueue(page_index, img);
            }
        }, 1200);
        return true;
    },

    async _load_page_sidebar_thumbnail(page_index, img) {
        const page = this.page_manager.pages_list[page_index];
        if (!page || !img) return;

        // 检查缓存（命中刷新 LRU 顺序）；LRU 未命中再看已编码的二级缓存
        let cached_url = this._sidebar_thumbnail_cache.get(page_index);
        if (cached_url !== undefined) {
            this._sidebar_thumbnail_cache.delete(page_index);
            this._sidebar_thumbnail_cache.set(page_index, cached_url);
        } else {
            cached_url = this._sidebar_thumb_archive_take?.(page_index) ?? null;
        }
        if (cached_url) {
            this._set_sidebar_thumbnail_src(img, page_index, cached_url);
            return;
        }

        if (page.render_mode === 'pdfjs') {
            if (img.dataset.rendered === 'true') return;
            if (page.sidebar_thumbnail_loading) return;

            page.sidebar_thumbnail_loading = true;
            try {
                // 正文/预渲染已经栅格化过这一页 → 借它的位图，不再派发 worker 渲染。
                // 复用仍在本单飞队列里（本方法只由 _sidebar_thumb_drain 串行调用）。
                if (await this._sidebar_apply_page_bitmap_thumb(page_index, img)) {
                    page._thumb_retry = 0;
                    return;
                }
                await this._render_page_sidebar_pdf_thumbnail(page_index, img);
                page._thumb_retry = 0;
            } catch (error) {
                // 队列清理主动取消：用户已经滚走，不要重试（否则每 1.2s 又排一次，
                // 队列永远清不干净）；直接清加载态，等真正滚回来再入队。
                if (this._sidebar_thumb_cancelled.has(page_index)) {
                    img.classList.remove('is-loading');
                    img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
                    return;
                }
                // 快速滚动时缩略图渲染被取消属预期，静默处理
                if (error?.name !== 'RenderingCancelledException') {
                    // 2027-01 真机事故（temp-count）：主线程宿主临时画布账本满员后
                    // 的结构化拒绝（kind=temp-count/temp-byte/memory，retryable=true）
                    // 旧实现只打日志不重试——账本孤儿回收窗口内（≤5s）成批缩略图
                    // 永久空白。可重试错误复用取消路径的有限次延迟重试，
                    // 等孤儿回收/字节闸回落后再试。
                    if (error?.retryable === true) {
                        if (this._sidebar_thumb_limited_retry(page_index, img, page)) {
                            return; // finally 会清 loading 标志，重试自行重置
                        }
                        console.error(`渲染 PDF 缩略图 ${page_index + 1} 失败（重试 3 次后放弃）:`, error);
                    } else {
                        console.error(`渲染 PDF 缩略图 ${page_index + 1} 失败:`, error);
                    }
                } else {
                    // 渲染线程预渲染队列拥挤时缩略图请求可能被降级丢弃
                    // （is_prerender 队列超限丢最旧）：有限次延迟重试，
                    // 避免快速滚侧边栏后留下永久空白缩略图
                    if (!this._sidebar_thumb_limited_retry(page_index, img, page)) {
                        // 重试额度用尽：静默放弃（与取消语义一致）
                    }
                }
                // 失败时移除加载态，避免无限 shimmer 动画常驻消耗 GPU
                img.classList.remove('is-loading');
                img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
            } finally {
                page.sidebar_thumbnail_loading = false;
            }
            return;
        }

        const existing_src = page.thumbnail_url || page.image_url;
        if (existing_src) {
            await this._sidebar_apply_image_thumb(page_index, img, existing_src);
            return;
        }
        if (page.sidebar_thumbnail_loading) return;

        page.sidebar_thumbnail_loading = true;
        try {
            await this._load_pdf_page(page_index);
            const loaded_src = page.thumbnail_url || page.image_url;
            if (loaded_src) {
                await this._update_page_sidebar_thumbnail(page_index, loaded_src);
            }
        } catch (error) {
            console.error(`加载侧边栏原图 ${page_index + 1} 失败:`, error);
            // 失败时移除加载态，避免无限 shimmer 动画常驻消耗 GPU
            img.classList.remove('is-loading');
            img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
        } finally {
            page.sidebar_thumbnail_loading = false;
        }
    },

    /**
     * 图片页缩略图：优先把原图缩小到侧边栏实际显示尺寸（≤ SIDEBAR_THUMB_MAX_W），
     * 结果作为 blob URL 进 _sidebar_thumbnail_cache（与 PDF 缩略图同一份上限/失效）。
     * 失败（跨源画布污染、解码失败、toBlob 返回空）时回退原图，外观不变。
     */
    async _sidebar_apply_image_thumb(page_index, thumb_el, src) {
        if (!thumb_el || !src) return;
        try {
            const url = await this._sidebar_make_image_thumb(page_index, src, thumb_el);
            if (url) {
                this._set_sidebar_thumbnail_src(thumb_el, page_index, url);
                return;
            }
        } catch (err) {
            console.warn('[DocumentReader] 图片缩略图生成失败，回退原图:', err);
        }
        this._set_sidebar_thumbnail_src(thumb_el, page_index, src);
    },

    /** 缩小图片页原图；返回 blob URL（同时写入缩略图缓存），无法生成时返回 null */
    async _sidebar_make_image_thumb(page_index, src, thumb_el = null) {
        const cached = this._sidebar_thumbnail_cache.get(page_index);
        if (cached !== undefined) {
            this._sidebar_thumbnail_cache.delete(page_index);
            this._sidebar_thumbnail_cache.set(page_index, cached);
            return cached;
        }
        const page = this.page_manager.pages_list[page_index];
        const image = new Image();
        image.decoding = 'async';
        await new Promise((resolve, reject) => {
            image.onload = resolve;
            image.onerror = () => reject(new Error('image load failed'));
            image.src = src;
        });
        if (!image.naturalWidth || !image.naturalHeight) return null;
        // 与 PDF 缩略图同一口径：以条目实际显示宽为准，量不到（节点未上屏）才回退常量。
        // 旧代码固定用常量，一旦常量小于 CSS 拉开的宽度，浏览器就会放大整张位图。
        const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
            Math.round(thumb_el?.clientWidth || thumb_el?.closest?.('.dr-page-sidebar-item')?.clientWidth || Number(thumb_el?.dataset?.cssW) || SIDEBAR_THUMB_MAX_W)));
        const aspect = page?.aspect_ratio > 0
            ? page.aspect_ratio
            : (image.naturalWidth / image.naturalHeight) || SIDEBAR_ITEM_DEFAULT_ASPECT;
        // 高度上限与设备像素预算统一在这里执行（见 _sidebar_thumb_canvas_size）
        const { canvas_w, canvas_h } = this._sidebar_thumb_canvas_size(css_w, aspect);
        // 全局 20 画布口径：图片页缩略图同样走受限额的临时画布池；局部测试
        // 沙箱没有池方法时退回直接创建（只此一处）。
        let canvas = null;
        let pooled = false;
        try {
            canvas = this._acquire_temp_canvas?.(canvas_w, canvas_h) || null;
            pooled = !!canvas;
        } catch (_) {
            canvas = null;
        }
        if (!canvas) {
            if (this._dr_pdf_canvas_reserve_slot?.() === false) return null;
            canvas = document.createElement('canvas');
        }
        this._sidebar_scratch_canvas = canvas;
        try {
        canvas.width = canvas_w;
        canvas.height = canvas_h;
        const ctx = canvas.getContext('2d', { alpha: false });
        if (!ctx) return null;
        // 原图（整页扫描可达数千像素）压到 ~280px：默认的 'low' 只做双线性采样，
        // 十倍以上的下采样会抹掉细笔画、出摩尔纹；'high' 走带 mipmap 的过滤，
        // 目标画布只有十几万像素，成本可忽略。
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas_w, canvas_h);
        // 等比装入框：与 PDF 缩略图路径同一口径（不裁切、不拉伸）
        const fit = Math.min(canvas_w / image.naturalWidth, canvas_h / image.naturalHeight);
        const dw = Math.max(1, Math.round(image.naturalWidth * fit));
        const dh = Math.max(1, Math.round(image.naturalHeight * fit));
        ctx.drawImage(image,
            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85));
        if (!blob) return null;
        const url = URL.createObjectURL(blob);
        // 字节账本：二级缓存按字节设预算，编码产物的真实大小只有这里知道
        (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);
        // 编码期间同页可能已被别的路径填进缓存（worker 渲染 / 位图复用）：
        // 不能覆盖，否则旧 URL 再无引用、只能等整体释放才撤销。
        // 与 _sidebar_apply_page_bitmap_thumb / 渲染线程路径的 raced 检查同一口径。
        const raced_cached = this._sidebar_thumbnail_cache.get(page_index);
        if (raced_cached !== undefined) {
            this._sidebar_thumbnail_cache.delete(page_index);
            this._sidebar_thumbnail_cache.set(page_index, raced_cached);
            this._sidebar_revoke_thumb_url(url);
            return raced_cached;
        }
        this._sidebar_thumbnail_cache.set(page_index, url);
        this._sidebar_thumbnail_cache_evict();
        return url;
        } finally {
            if (this._sidebar_scratch_canvas === canvas) this._sidebar_scratch_canvas = null;
            // 池画布必须回池（内部按字节/数量裁剪）；直接创建的画布只存在于
            // 没有池方法的局部测试沙箱，保持原尺寸供断言读取，生产路径不会走到。
            if (pooled) this._release_temp_canvas?.(canvas);
        }
    },

    /**
     * 为非 canvas 的缩略图占位（div）取一块受限额的工作画布。
     * 单飞队列同一时刻只处理一个缩略图，因此全局只需要 1 块工作画布：
     * 复用同一块可避免每张缩略图都做“借出/归还/再申请”的名额抖动，也避免
     * 页面画布占满主线程名额时 borrow 失败导致缩略图全空白。
     * @returns {{canvas: object, persistent: boolean}|null}
     */
    _sidebar_acquire_scratch(target) {
        const page = this.page_manager?.pages_list?.[Number(target?.dataset?.page)];
        const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
            Math.round(target?.clientWidth || target?.closest?.('.dr-page-sidebar-item')?.clientWidth || Number(target?.dataset?.cssW) || SIDEBAR_THUMB_MAX_W)));
        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
        const { canvas_w, canvas_h } = this._sidebar_thumb_canvas_size(css_w, aspect);

        // 复用单飞工作画布（已计入 live count，不重复占名额）。
        let canvas = this._sidebar_scratch_canvas || null;
        if (canvas && canvas.tagName === 'CANVAS') {
            if (canvas.width !== canvas_w) canvas.width = canvas_w;
            if (canvas.height !== canvas_h) canvas.height = canvas_h;
            if (canvas.dataset && typeof canvas.dataset === 'object') canvas.dataset.cssW = String(css_w);
            else canvas.dataset = { cssW: String(css_w) };
            return { canvas, persistent: true };
        }

        // 优先从 temp 池拿（pop 后不再算池内，改由 _sidebar_scratch_canvas 计入）。
        try {
            canvas = this._acquire_temp_canvas?.(canvas_w, canvas_h) || null;
        } catch (_) {
            canvas = null;
        }
        // 名额满但池里有可回收对象时，直接借用显示池/冷备里的 canvas（已计入 live count）。
        if (!canvas) {
            const pools = [this._display_canvas_pool, this._display_canvas_spill];
            for (const pool of pools) {
                if (!Array.isArray(pool) || pool.length === 0) continue;
                const c = pool.pop();
                if (!c) continue;
                if (pool === this._display_canvas_pool) {
                    this._display_canvas_pool_bytes = Math.max(0,
                        (this._display_canvas_pool_bytes || 0) - ((c.width || 0) * (c.height || 0) * 4));
                }
                if (c.width !== canvas_w) c.width = canvas_w;
                if (c.height !== canvas_h) c.height = canvas_h;
                canvas = c;
                break;
            }
        }
        if (!canvas) {
            // 最后才尝试新建：reserve 会先释放池/冷备/L2。
            if (this._dr_pdf_canvas_reserve_slot?.() !== false) {
                try { canvas = document.createElement('canvas'); } catch (_) { canvas = null; }
            }
        }
        if (!canvas) return null;
        if (canvas.width !== canvas_w) canvas.width = canvas_w;
        if (canvas.height !== canvas_h) canvas.height = canvas_h;
        if (canvas.dataset && typeof canvas.dataset === 'object') canvas.dataset.cssW = String(css_w);
        else canvas.dataset = { cssW: String(css_w) };
        this._sidebar_scratch_canvas = canvas;
        return { canvas, persistent: true };
    },

    /** 归还缩略图工作画布：单飞期间保持常驻复用，不立即释放名额。 */
    _sidebar_release_scratch(scratch) {
        const canvas = scratch?.canvas;
        if (!canvas) return;
        // persistent scratch: keep for reuse; only clear contents between uses.
        if (scratch.persistent && this._sidebar_scratch_canvas === canvas) return;
        if (this._sidebar_scratch_canvas === canvas) this._sidebar_scratch_canvas = null;
        this._release_temp_canvas?.(canvas);
    },

    /**
     * 复用正文/预渲染已经栅格化的整页位图生成缩略图。
     *
     * 命中返回 true（缩略图已进缓存并贴到元素上），未命中返回 false（调用方走渲染链路）。
     * 只由 _sidebar_thumb_drain 串行调用，因此复用同样受单飞队列的限流与去重约束。
     */
    async _sidebar_apply_page_bitmap_thumb(page_index, thumb_el) {
        const gen = this._sidebar_thumb_gen;
        // 占位是 div（全局画布名额）时，借用一块受限额的工作画布完成 drawImage
        // 与 toBlob；调用方传入 canvas 的旧路径（测试/历史调用）行为完全不变。
        const scratch = (thumb_el && thumb_el.tagName !== 'CANVAS')
            ? this._sidebar_acquire_scratch?.(thumb_el) : null;
        if (thumb_el && thumb_el.tagName !== 'CANVAS' && !scratch) return false;
        const paint_target = scratch ? scratch.canvas : thumb_el;
        const blob_promise = this._sidebar_paint_cached_bitmap(page_index, paint_target);
        if (!blob_promise) { this._sidebar_release_scratch?.(scratch); return false; }
        let blob_url = null;
        try {
            blob_url = await blob_promise;
        } finally {
            this._sidebar_release_scratch?.(scratch);
        }
        // 画布像素在同步段已拷贝完成：从这里起不再引用缓存位图，它随时可被 LRU 关闭。
        if (gen !== this._sidebar_thumb_gen) {
            // 期间关侧边栏/换文档/旋转：缓存已清空，旧朝向的缩略图不得写回。
            if (blob_url) URL.revokeObjectURL(blob_url);
            return true;
        }
        if (!blob_url) return false; // 编码失败：回退渲染链路（画布内容会被覆盖）
        // 编码期间同页已被别的路径填进缓存（worker 渲染 / 入队口命中）：不能覆盖，
        // 否则缓存里换成后到的 URL、先前的 URL 再无人引用（要等整体释放才撤销）。
        // 与 worker 路径的 raced 检查同一口径，区别是这里手里有一张要撤销的 URL。
        const raced_cached = this._sidebar_thumbnail_cache.get(page_index);
        if (raced_cached !== undefined) {
            this._sidebar_thumbnail_cache.delete(page_index);
            this._sidebar_thumbnail_cache.set(page_index, raced_cached);
            this._set_sidebar_thumbnail_src(thumb_el, page_index, raced_cached);
            this._sidebar_revoke_thumb_url(blob_url);
            return true;
        }
        this._sidebar_thumbnail_cache.set(page_index, blob_url);
        this._sidebar_thumbnail_cache_evict();
        this._set_sidebar_thumbnail_src(thumb_el, page_index, blob_url);
        return true;
    },

    /**
     * 把 _page_bitmap_cache 里的整页位图**同步**画进缩略图画布，返回 toBlob 的
     * promise（首个 await 之前 drawImage 已完成），未命中返回 null。
     *
     * 外观等价判据（宁可重渲染，也不接受更糊的缩略图）：
     *  - 只复用整页、完整的位图；缓存标记为 placeholder 的 0.5x 半成品一律不复用；
     *  - 位图必须至少覆盖目标画布（不放大）：缩放比 fit > 1 意味着每个目标像素
     *    要凭空插值，一定比侧边栏按 240px 直接矢量栅格化更糊。
     * 装入框/白底/JPEG 质量与 _render_page_sidebar_pdf_thumbnail 同一口径。
     *
     * 位图归 _page_bitmap_cache 所有：这里只 drawImage，绝不 close。
     */
    _sidebar_paint_cached_bitmap(page_index, thumb_el) {
        if (!thumb_el || thumb_el.tagName !== 'CANVAS') return null;
        const entry = this._bitmap_cache_borrow(page_index);
        if (!entry || entry.placeholder) return null;
        const bitmap = entry.bitmap;
        const page = this.page_manager.pages_list[page_index];
        const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
            Math.round(thumb_el.clientWidth || thumb_el.closest('.dr-page-sidebar-item')?.clientWidth || Number(thumb_el.dataset.cssW) || SIDEBAR_THUMB_MAX_W)));
        const aspect = page && page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
        // 高度上限与设备像素预算统一在这里执行（见 _sidebar_thumb_canvas_size）
        const { canvas_w, canvas_h } = this._sidebar_thumb_canvas_size(css_w, aspect);
        // 不放大：源位图必须覆盖目标画布，否则缩略图比矢量渲染更糊。
        if (!(bitmap.width >= canvas_w) || !(bitmap.height >= canvas_h)) return null;
        // 上界：源位图远大于目标时，复用并不便宜。高质量下采样要对整张源图
        // 生成 mipmap，成本 ∝ 源像素；目标只有十几万像素，直接矢量渲染的
        // 成本与源分辨率无关。8K 整页（≈95M px）是目标的近千倍，一次复用
        // 就能把 idle 回调拉到数秒（LoAF 实测）。超过面积上限就放弃复用，
        // 返回 null 让调用方走重渲染链路。
        if (bitmap.width * bitmap.height >
            canvas_w * canvas_h * SIDEBAR_THUMB_REUSE_MAX_AREA_RATIO) {
            return null;
        }
        thumb_el.width = canvas_w;
        thumb_el.height = canvas_h;
        thumb_el.style.width = '100%';
        thumb_el.style.height = '100%';
        const ctx = thumb_el.getContext('2d', { alpha: false });
        if (!ctx) return null;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        // 整页高清位图压到缩略图尺寸：下采样质量必须显式拉高。默认的 'low'
        // 每输出像素只读 2×2 源像素，6~8 倍缩小会把细笔画抹平；'high' 让 Skia
        // 走带 mipmap 的过滤。目标画布只有十几万像素，成本可忽略。
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, canvas_w, canvas_h);
        // 与渲染路径同一口径：等比装入框，不裁切、不拉伸
        const fit = Math.min(canvas_w / bitmap.width, canvas_h / bitmap.height);
        const dw = Math.max(1, Math.round(bitmap.width * fit));
        const dh = Math.max(1, Math.round(bitmap.height * fit));
        ctx.drawImage(bitmap,
            Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);
        // 位图引用到此结束：闭包只捕获画布，编码读的是画布像素。
        return new Promise(resolve => {
            thumb_el.toBlob(blob => {
                const url = blob ? URL.createObjectURL(blob) : null;
                if (url) (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);
                resolve(url);
            }, 'image/jpeg', 0.7);
        });
    },

    async _render_page_sidebar_pdf_thumbnail(page_index, canvas) {
        const page = this.page_manager.pages_list[page_index];
        const folder = this._get_active_folder();
        if (!page || !folder?.pdfDoc || !canvas) return;

        // 检查缓存（命中刷新 LRU 顺序）
        const cached_url = this._sidebar_thumbnail_cache.get(page_index);
        if (cached_url !== undefined) {
            this._sidebar_thumbnail_cache.delete(page_index);
            this._sidebar_thumbnail_cache.set(page_index, cached_url);
            this._set_sidebar_thumbnail_src(canvas, page_index, cached_url);
            return;
        }

        // 全局 20 画布口径：占位是 div 时借用受限额的工作画布；调用方直接传
        // canvas 的旧路径（测试/历史调用）work === canvas，行为完全不变。
        let scratch = null;
        let work = canvas;
        if (canvas.tagName !== 'CANVAS') {
            scratch = this._sidebar_acquire_scratch?.(canvas);
            if (!scratch) {
                canvas.classList?.remove('is-loading');
                canvas.closest?.('.dr-page-sidebar-item')?.classList?.remove('loading');
                return;
            }
            work = scratch.canvas;
        }
        try {
            // —— 优先：渲染线程路径 ——
            // 缩略图的 getPage + 栅格化整条管线原本跑在主线程（打开侧边栏时
            // 每页 24~45ms 的栅格化全落主线程）。渲染线程已持有该文档
            // （ensure_document 按文档身份记忆，零额外拷贝），缩略图复用之：
            // is_prerender 档 = 队尾派发、不抢占可见页渲染、队列有上限。
            // 主线程只剩小画布 drawImage + toBlob（~1ms）。
            const worker_host = (this._render_host && this._render_host.available)
                ? this._render_host
                : await this._ensure_render_host();
            if (worker_host) {
                const opened = await worker_host.ensure_document(folder.pdfDoc);
                if (opened) {
                    const render_gen = this._sidebar_thumb_gen;
                    let bitmap = null; // 任何路径拿到位图后都必须在 finally 里 close
                    try {
                        const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
                            Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || SIDEBAR_THUMB_MAX_W)));
                        const aspect = page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
                        // 尺寸/倍率统一算：高度夹到条目上限，并按设备像素预算压低倍率。
                        // 派发给 worker 的必须是压低后的 dpr，否则栅格化本身仍然超额。
                        const { dpr, canvas_w, canvas_h } = this._sidebar_thumb_canvas_size(css_w, aspect);
                        // coalesce_key：缩略图是独立消费方，不能与正文共用按页合流记录
                        // （共用时它会取消正文可见页的在途渲染，而那个取消无人重试 → 空白）。
                        // lane:'thumb' 让它进宿主的缩略图专用车道（只吃余量槽位），
                        // 侧边栏图片渲染不再与正文抢渲染槽位。
                        const res = await worker_host.render(
                            page.page_num, css_w, dpr, true, this._page_rotation,
                            { coalesce_key: 'thumb', lane: 'thumb' });
                        bitmap = res?.bitmap || null;
                        // 渲染期间关了侧边栏 / 换了文档 / 旋转了：位图直接丢弃，
                        // 不再申请画布 backing store，也不往已移除的 DOM 上画。
                        if (render_gen !== this._sidebar_thumb_gen) return;
                        // 渲染期间缓存已被其他路径填充：直接用缓存，丢弃位图
                        const raced_cached = this._sidebar_thumbnail_cache.get(page_index);
                        if (raced_cached !== undefined) {
                            this._sidebar_thumbnail_cache.delete(page_index);
                            this._sidebar_thumbnail_cache.set(page_index, raced_cached);
                            this._set_sidebar_thumbnail_src(canvas, page_index, raced_cached);
                            return;
                        }
                        // 倍率与画布尺寸已由上面的 _sidebar_thumb_canvas_size 定好
                        // （普通档 1x；高清档按显示密度，受设备像素预算约束）。
                        work.width = canvas_w;
                        work.height = canvas_h;
                        work.style.width = '100%';
                        work.style.height = '100%';
                        const ctx = work.getContext('2d', { alpha: false });
                        ctx.setTransform(1, 0, 0, 1, 0, 0);
                        // 与复用路径同一口径：缩放绘制一律高质量采样（默认 'low'）。
                        ctx.imageSmoothingEnabled = true;
                        ctx.imageSmoothingQuality = 'high';
                        ctx.fillStyle = '#fff';
                        ctx.fillRect(0, 0, canvas_w, canvas_h);
                        // 位图（页面原始比例）等比装入同比例框，正常情况正好铺满
                        if (res.width > 0 && res.height > 0) {
                            const fit = Math.min(canvas_w / res.width, canvas_h / res.height);
                            const dw = Math.max(1, Math.round(res.width * fit));
                            const dh = Math.max(1, Math.round(res.height * fit));
                            ctx.drawImage(bitmap,
                                Math.round((canvas_w - dw) / 2), Math.round((canvas_h - dh) / 2), dw, dh);
                        }
                        const blob_url = await new Promise(resolve => {
                            work.toBlob(blob => {
                                const url = blob ? URL.createObjectURL(blob) : null;
                                if (url) (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);
                                resolve(url);
                            }, 'image/jpeg', 0.7);
                        });
                        if (blob_url) {
                            this._sidebar_thumbnail_cache.set(page_index, blob_url);
                            this._sidebar_thumbnail_cache_evict();
                            this._set_sidebar_thumbnail_src(canvas, page_index, blob_url);
                        } else {
                            canvas.dataset.rendered = 'true';
                            canvas.classList.remove('is-loading');
                            canvas.closest('.dr-page-sidebar-item')?.classList.remove('loading');
                        }
                        return;
                    } catch (err) {
                        if (err?.name === 'RenderingCancelledException') {
                            throw err; // 取消属预期路径，交给上层统一吞掉
                        }
                        console.warn('[DocumentReader] 缩略图渲染线程失败，回退主线程:', err);
                    } finally {
                        // 位图只在这里释放：resolve 后任何异常/提前 return（缓存命中、
                        // 代号变更、drawImage/toBlob 抛错）都不会再漏 ImageBitmap。
                        // 漏一个位图就少释放一份 GPU 纹理，攒够几个足以把渲染进程拖崩。
                        if (bitmap) {
                            try { bitmap.close(); } catch (_) {}
                            bitmap = null;
                        }
                    }
                }
            }

            // —— 回退：主线程 pdf.js 渲染路径（渲染线程不可用/失败时） ——
            let pdf_page = this._pdf_page_cache.get(page_index);
            if (!pdf_page) {
                pdf_page = await folder.pdfDoc.getPage(page.page_num);
                this._pdf_page_cache.set(page_index, pdf_page);
                this._pdf_page_cache_evict();
            }
            try {
                // 与整页渲染同一口径：有效旋转 = /Rotate + 用户旋转（见 _page_view_rot）。
                // 少了 /Rotate，缩略图会和正文朝向不一致——正文倒的页缩略图却是正的。
                const rot = this._page_view_rot(pdf_page);
                const base_viewport = pdf_page.getViewport({ scale: 1, rotation: rot });
                // 与渲染线程路径同口径：宽封顶 + 页面自身比例 + 普通 1x / 高清按显示密度
                // （见 _sidebar_thumb_canvas_size）
                const css_w = Math.max(120, Math.min(SIDEBAR_THUMB_MAX_W,
                    Math.round(canvas.clientWidth || canvas.closest('.dr-page-sidebar-item')?.clientWidth || Number(canvas.dataset.cssW) || SIDEBAR_THUMB_MAX_W)));
                const aspect = page.aspect_ratio > 0 ? page.aspect_ratio : SIDEBAR_ITEM_DEFAULT_ASPECT;
                // 高度上限与设备像素预算统一在这里执行
                const { canvas_w, canvas_h } = this._sidebar_thumb_canvas_size(css_w, aspect);
                const page_scale = Math.min(canvas_w / base_viewport.width, canvas_h / base_viewport.height);
                const viewport = pdf_page.getViewport({ scale: page_scale, rotation: rot });
                const offset_x = Math.round((canvas_w - viewport.width) / 2);
                const offset_y = Math.round((canvas_h - viewport.height) / 2);

                work.width = canvas_w;
                work.height = canvas_h;
                work.style.width = '100%';
                work.style.height = '100%';

                const ctx = work.getContext('2d', { alpha: false });
                ctx.setTransform(1, 0, 0, 1, 0, 0);
                // 与复用路径同一口径：pdf.js 视口按目标尺寸算，但取整后仍可能缩放。
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.fillStyle = '#fff';
                ctx.fillRect(0, 0, canvas_w, canvas_h);

                // annotationMode 显式给 0（DISABLE）：缩略图不需要批注图形，省掉进
                // operator list 的那部分工作。
                // ⚠️ 它**挡不住** "AnnotationBorderStyle.setWidth" 告警刷屏：
                // pdf.js 6.5.438 的 worker getOperatorList 无条件
                // `await Promise.all([S, this._parsedAnnotations, q])` 解析整页 /Annots，
                // annotationMode 只决定图形是否进 list。真正的闸门是 verbosity
                // （见 main.js 的 PDFJS_VERBOSITY）。
                const task = pdf_page.render({
                    canvasContext: ctx,
                    viewport,
                    transform: [1, 0, 0, 1, offset_x, offset_y],
                    annotationMode: 0
                });
                // 与主线程整页渲染同口径：缩略图任务同样可能被取消（换文档时
                // pdfDoc.destroy() 会 cancel 该页所有在途任务，宿主侧也可能提前放弃）。
                // 创建后立刻挂 noop catch 消除 "Uncaught (in promise)"；下方 await
                // 仍收到取消异常，交给 _load_page_sidebar_thumbnail 的清理分支。
                const thumb_promise = task.promise;
                thumb_promise.catch(() => {});
                await thumb_promise;

                // 将渲染结果转换为blob URL并缓存
                const blob_url = await new Promise(resolve => {
                    work.toBlob(blob => {
                        const url = blob ? URL.createObjectURL(blob) : null;
                        if (url) (this._sidebar_thumb_blob_bytes ??= new Map()).set(url, Number(blob.size) || 0);
                        resolve(url);
                    }, 'image/jpeg', 0.7);
                });

                if (blob_url) {
                    this._sidebar_thumbnail_cache.set(page_index, blob_url);
                    this._sidebar_thumbnail_cache_evict();
                    // 使用缓存的blob URL替换canvas
                    this._set_sidebar_thumbnail_src(canvas, page_index, blob_url);
                } else {
                    canvas.dataset.rendered = 'true';
                    canvas.classList.remove('is-loading');
                    canvas.closest('.dr-page-sidebar-item')?.classList.remove('loading');
                }
            } finally {
                // 只在非缓存页 cleanup（缓存页保持内部数据就绪）
                if (!this._pdf_page_cache.has(page_index)) {
                    pdf_page.cleanup?.();
                }
            }
        } finally {
            this._sidebar_release_scratch?.(scratch);
        }
    },

    async _update_page_sidebar_thumbnail(page_index, src) {
        if (!src) return;
        // 可能在 DOM 里的（当前窗口内）
        let img = document.querySelector(`#drPageSidebar .dr-page-sidebar-thumb[data-page="${page_index}"]`);
        // 已滚出窗口：条目仍在 DOM 缓存里，一并回贴 —— 否则滚回来时明明有缓存
        // 却要重排一遍渲染（白缩略图 + 二次栅格化）
        if (!img) {
            const cached_item = this._sidebar_item_cache.get(page_index);
            if (cached_item) img = cached_item.querySelector('.dr-page-sidebar-thumb');
        }
        if (!img) return;
        // 图片页同样先缩小再贴（原图可能是整页扫描）；PDF 页由渲染路径负责。
        const page = this.page_manager.pages_list[page_index];
        if (page && page.render_mode !== 'pdfjs') {
            await this._sidebar_apply_image_thumb(page_index, img, src);
        } else {
            this._set_sidebar_thumbnail_src(img, page_index, src);
        }
        img.closest('.dr-page-sidebar-item')?.setAttribute('data-thumb_src', '1');
    },

    _set_sidebar_thumbnail_src(thumb_el, page_index, src) {
        if (!thumb_el || !src) return;
        // 缩略图已经就位：不再观察这个节点（条目复用/替换后 observer 不该继续持有它）
        this._sidebar_unobserve_thumb(thumb_el);
        let img = thumb_el;
        if (thumb_el.tagName !== 'IMG') {
            img = document.createElement('img');
            img.className = 'dr-page-sidebar-thumb';
            img.dataset.page = page_index;
            img.alt = `第 ${page_index + 1} 页`;
            img.loading = 'lazy';
            // 同上：lazy 图显式尺寸（页宽高比与条目高度同源；沙箱容错同上）
            this._sidebar_thumb_img_dimensions?.(img, this.page_manager?.pages_list?.[page_index]);
            thumb_el.replaceWith(img);
        }
        img.src = src;
        img.classList.remove('is-loading');
        img.closest('.dr-page-sidebar-item')?.classList.remove('loading');
    },

    _release_sidebar_thumbnail_cache() {
        // 释放所有缓存的 blob URL：LRU 与二级缓存都归这里收口
        for (const blob_url of this._sidebar_thumbnail_cache.values()) {
            if (blob_url && blob_url.startsWith('blob:')) {
                URL.revokeObjectURL(blob_url);
            }
        }
        this._sidebar_thumbnail_cache.clear();
        const arch = this._sidebar_thumb_archive_store;
        if (arch) {
            for (const hit of arch.entries.values()) {
                if (hit.url && hit.url.startsWith('blob:')) URL.revokeObjectURL(hit.url);
            }
            arch.entries.clear();
            arch.bytes = 0;
        }
        this._sidebar_thumb_blob_bytes?.clear();
    },

    /** 撤销一个缩略图 URL（连同字节账本）；所有 revoke 统一走这里 */
    _sidebar_revoke_thumb_url(url) {
        if (!url) return;
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
        this._sidebar_thumb_blob_bytes?.delete(url);
    },

    /**
     * 已编码缩略图的二级缓存（见 SIDEBAR_THUMB_ARCHIVE_* 注释）。
     * 预算放在实例字段而非常量直读：内存紧张时可运行时设成 0 关闭。
     */
    _sidebar_thumb_archive() {
        if (!this._sidebar_thumb_archive_store) {
            this._sidebar_thumb_archive_store = {
                entries: new Map(), bytes: 0,
                max_bytes: SIDEBAR_THUMB_ARCHIVE_MAX_BYTES,
                max_entries: SIDEBAR_THUMB_ARCHIVE_MAX_ENTRIES,
            };
        }
        // 极低配置模式：二级缓存整体关闭（内存第一）。不能只在创建时快照一次：
        // apply_perf_tier 可在缓存已建立之后运行时切档，所以每次取用时同步。
        // 退出该模式时恢复进入前的预算（探针/用户可能调过，不写死回常量）。
        const arch = this._sidebar_thumb_archive_store;
        if (this._extreme_low_spec === true) {
            if (arch._normal_max_bytes === undefined) arch._normal_max_bytes = arch.max_bytes;
            arch.max_bytes = 0;
        } else if (arch._normal_max_bytes !== undefined) {
            arch.max_bytes = arch._normal_max_bytes;
            delete arch._normal_max_bytes;
        }
        return arch;
    },

    _sidebar_thumb_archive_has(page_index) {
        return this._sidebar_thumb_archive().entries.has(page_index);
    },

    /**
     * LRU 驱逐出来的 URL 收进二级缓存，返回 true = URL 仍然有效。
     *
     * 预算为 0 / 单张就超过预算时立即撤销并返回 false：调用方据此复位条目
     * DOM，行为与改动前完全一致（这也是性能探针的基线开关）。
     * 超出预算时淘汰最旧的条目，并复位仍引用它的条目 DOM。
     */
    _sidebar_thumb_archive_put(page_index, url) {
        const arch = this._sidebar_thumb_archive();
        if (!url || !url.startsWith('blob:')) return false;
        const bytes = this._sidebar_thumb_blob_bytes?.get(url) || 0;
        if (!(arch.max_bytes > 0) || bytes > arch.max_bytes) {
            this._sidebar_revoke_thumb_url(url);
            return false;
        }
        const prev = arch.entries.get(page_index);
        if (prev) {
            arch.entries.delete(page_index);
            arch.bytes -= prev.bytes;
            if (prev.url !== url) this._sidebar_revoke_thumb_url(prev.url);
        }
        arch.entries.set(page_index, { url, bytes });
        arch.bytes += bytes;
        while (arch.entries.size > arch.max_entries || arch.bytes > arch.max_bytes) {
            const oldest = arch.entries.keys().next().value;
            const hit = arch.entries.get(oldest);
            arch.entries.delete(oldest);
            arch.bytes -= hit.bytes;
            this._sidebar_revoke_thumb_url(hit.url);
            // URL 真的没了：仍引用它的条目必须复位成待加载，否则是破图。
            this._sidebar_reset_thumb_for_reload(oldest);
        }
        return true;
    },

    /** 从二级缓存取回一页并放回 LRU（命中返回 URL，未命中 null） */
    _sidebar_thumb_archive_take(page_index) {
        const arch = this._sidebar_thumb_archive();
        const hit = arch.entries.get(page_index);
        if (!hit) return null;
        arch.entries.delete(page_index);
        arch.bytes -= hit.bytes;
        this._sidebar_thumbnail_cache.set(page_index, hit.url);
        this._sidebar_thumbnail_cache_evict();
        return hit.url;
    },

    /**
     * 保留窗口：只留「一定还会被看到」的页。
     *  - 当前页 ±1：可见或紧邻（SIDEBAR_THUMB_KEEP_RADIUS）；
     *  - 侧边栏渲染窗口：虚拟列表当前挂载的范围，用户正看着；
     *  - 已挂在 DOM 上的条目：编码产物正在被它引用，撤掉只会在可见时闪白。
     *
     * 其余一律视为投机保留。返回 null = 没有可判断的文档（调用方跳过裁剪）。
     */
    _sidebar_thumb_keep_window() {
        const total = this.page_manager?.pages_list?.length || 0;
        if (total <= 0) return null;
        const keep = new Set();
        const center = this.active_page_index;
        if (center >= 0) {
            for (let i = center - SIDEBAR_THUMB_KEEP_RADIUS; i <= center + SIDEBAR_THUMB_KEEP_RADIUS; i++) {
                if (i >= 0 && i < total) keep.add(i);
            }
        }
        const range = this._sidebar_rendered_range;
        if (range) {
            for (let i = Math.max(0, range[0]); i < Math.min(total, range[1]); i++) keep.add(i);
        }
        const items = this._sidebar_item_cache;
        if (items) {
            // 已挂在 DOM 上的条目不撤：它可能正显示着这张缩略图（撤 URL 再复位
            // 就是一次可见的闪白），而且这份编码产物本来就在它的引用之下。
            for (const [i, item] of items) {
                if (item?.isConnected) keep.add(i);
            }
        }
        return keep;
    },

    /**
     * 二级缓存保留策略：只留可见/紧邻的页（见 `_sidebar_thumb_keep_window`）。
     *
     * 二级缓存的存在理由是「刚滚过的一屏滚回来时不用重栅格化」，不是无限期
     * 记住整份文档。此前它只有字节预算（8MB / 240 条），滚过的每一页都可能
     * 被留着，冷回访反而命中一份过大的缓存、把真实工作量藏起来。
     * 窗口外的条目：撤销 URL；若仍有条目缓存里的 DOM 引用它，复位成待加载。
     *
     * 不主动初始化二级缓存存储：从未用过就没什么可裁的。
     * @returns {number} 本次丢弃的条目数
     */
    _sidebar_thumb_archive_prune(keep = null) {
        const arch = this._sidebar_thumb_archive_store;
        if (!arch || arch.entries.size === 0) return 0;
        keep = keep || this._sidebar_thumb_keep_window();
        if (!keep) return 0;
        let dropped = 0;
        for (const [page_index, hit] of arch.entries) {
            if (keep.has(page_index)) continue;
            arch.entries.delete(page_index);
            arch.bytes -= hit.bytes;
            this._sidebar_revoke_thumb_url(hit.url);
            // URL 真没了：仍引用它的条目必须复位成待加载，否则是破图。
            this._sidebar_reset_thumb_for_reload(page_index);
            dropped++;
        }
        return dropped;
    },

    /** LRU 驱逐：超出上限时把最久未用的缩略图移交二级缓存（装不下才撤销） */
    _sidebar_thumbnail_cache_evict() {
        while (this._sidebar_thumbnail_cache.size > this._sidebar_thumbnail_cache_max) {
            const oldest_key = this._sidebar_thumbnail_cache.keys().next().value;
            const blob_url = this._sidebar_thumbnail_cache.get(oldest_key);
            this._sidebar_thumbnail_cache.delete(oldest_key);
            // 先尝试留进二级缓存：条目 DOM 往往还引用着这张图，URL 保活就
            // 省掉一次「重新栅格化 + 编码」。只有装不下时才真正撤销并复位。
            // 复位的原因：条目缓存上限（200）远大于缩略图缓存上限（12/24/30），
            // 不重置的话 <img src="blob:…"> 指向已撤销 URL，而
            // _sidebar_apply_cached_thumb 只查缓存、_setup... 只收 is-loading 节点，
            // 这个条目再也不会重新入队 → 破图/空白，直到整页重栅格化。
            if (!this._sidebar_thumb_archive_put(oldest_key, blob_url)) {
                this._sidebar_reset_thumb_for_reload(oldest_key);
            }
        }
    },

    /**
     * 一页缩略图被驱逐/作废后，把引用它的条目 DOM 复位成「待加载」并重新观察。
     * 不直接入队：驱逐发生在渲染链内部，立即重排会形成
     * 「渲染 → 驱逐 → 重排同一页 → 再驱逐」的无限循环。
     * 交回 IntersectionObserver：仍在视口内的节点会立刻收到 intersecting，
     * 滚走的节点等滚回来再加载。
     */
    _sidebar_reset_thumb_for_reload(page_index) {
        // 条目缓存是屏幕上条目的唯一来源（建项必入缓存，虚拟窗口每次复用都刷新）。
        // 不在缓存里 = 没有任何节点引用这个 URL：驱逐发生在滚动路径的 rAF 里，
        // 不该为此再做一次全侧边栏 querySelector + DOM 替换。
        const item = this._sidebar_item_cache.get(page_index);
        if (!item) return;
        delete item.dataset.thumb_src;
        const thumb = item.querySelector?.('.dr-page-sidebar-thumb');
        if (!thumb) return;
        this._sidebar_unobserve_thumb(thumb);
        const page = this.page_manager?.pages_list?.[page_index];
        let placeholder = thumb;
        if (!page || page.render_mode === 'pdfjs') {
            // 与 _create_page_sidebar_item 同口径：占位不是 canvas（全局画布名额）。
            placeholder = document.createElement('div');
            placeholder.className = 'dr-page-sidebar-thumb dr-page-sidebar-pdf-thumb is-loading';
            placeholder.dataset.page = String(page_index);
            placeholder.setAttribute('role', 'img');
            placeholder.setAttribute('aria-label', `第 ${page_index + 1} 页`);
            thumb.replaceWith?.(placeholder);
        } else {
            // 图片页：保留 img 占位，去掉失效 URL，由加载队列重新生成缩略图
            placeholder.removeAttribute?.('src');
            placeholder.classList?.add('is-loading');
        }
        item.classList?.add('loading');
        this._sidebar_observe_thumb(placeholder);
    },
};

export function install_sidebar(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, sidebar_methods);
}
