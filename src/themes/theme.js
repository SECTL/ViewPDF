/**
 * 主题管理器（2026-12 重构）
 *
 * 旧模型：一个「主题包」同时决定深浅色、背景色、图标集，切换 = 运行时 append <link>。
 * 新模型：三个正交维度，全部写在 <html> 的属性上，CSS 用属性选择器响应：
 *
 *   <html data-mode="light|dark">       深浅色（system 由 matchMedia 解析后写成实色）
 *   <html data-accent="blue|…|custom">  强调色（custom 的 Hex 由 JS 写 inline 变量）
 *   <html data-toolbar-pos="right-bottom|left-bottom|bottom-center">  阅读器工具栏位置
 *
 * 唯一样式表 src/themes/theme.css 已由 index.html / oobe.html 静态引入，
 * 因此这里不再 append/移除任何 <link> —— 旧实现每次保存设置都会再多一个 <link>
 * （settings-changed 的 payload 是全量 settings，任何键变化都走主题分支）。
 */
const THEME_MODES = ['light', 'dark', 'system'];

/** 预设强调色。hex/rgb/light 三件套必须与 theme.css 的 [data-accent] 一一对应。 */
const ACCENT_PRESETS = {
    blue:   { hex: '#3b82f6', rgb: '59 130 246', light: '#6bb3ff' },
    green:  { hex: '#10b981', rgb: '16 185 129', light: '#4ade80' },
    orange: { hex: '#f59e0b', rgb: '245 158 11', light: '#fbbf24' },
    red:    { hex: '#ef4444', rgb: '239 68 68',   light: '#f87171' },
    violet: { hex: '#8b5cf6', rgb: '139 92 246',  light: '#a78bfa' },
    cyan:   { hex: '#06b6d4', rgb: '6 182 212',   light: '#22d3ee' },
    pink:   { hex: '#ec4899', rgb: '236 72 153',  light: '#f472b6' },
    slate:  { hex: '#64748b', rgb: '100 116 139', light: '#94a3b8' },
};

const TOOLBAR_POSITIONS = ['right-bottom', 'left-bottom', 'bottom-center'];

/** 画布底色按模式给（旧 theme.json 的 canvasBgColor）。 */
const CANVAS_BG_BY_MODE = { light: '#ffffff', dark: '#1a1a1a' };

/**
 * 极光背景：两个旧主题包的 theme.json 都是 showAuroraEffect:false，即功能上线起
 * 就是关的。主题包删除后不能悄悄变成 true（那会让每次打开设置面板都出现会动的
 * 背景），所以作为固定常量保留原状。
 */
const THEME_AURORA_EFFECT = false;

/**
 * 图标别名表：代码用的名字 → 实际文件名。
 * 主题包删除后原 theme.json 的 icons 映射没有地方放了，但它不是可以顺手丢的
 * 「配置」——data-icon="about" / "undo" / "update" 等 6 个引用靠它才能落到
 * 真实文件（info / reply / arrow-repeat）。少了它，这些按钮的 <img> 会拿到 404，
 * 图标空白且控制台无报错。tests/icon-refs-resolve.mjs 守住这一条。
 */
const ICON_ALIASES = {
    menu: 'justify',
    minimize: 'box-arrow-in-down-left',
    undo: 'reply',
    clear: 'file-earmark-break',
    settings: 'gear',
    image: 'file-earmark-medical',
    file: 'File',
    close: 'arrow-bar-left',
    collapse: 'caret-down-fill',
    addFile: 'file-earmark',
    word: 'file-earmark-word-fill',
    scan: 'scan',
    'app-settings': 'gear',
    canvas: 'shapes',
    source: 'video',
    'theme-icon': 'color',
    about: 'info',
    update: 'arrow-repeat',
};

/** 目标视为函数的属性链调用：window.matchMedia 等。 */
function _call(obj, method, ...args) {
    if (obj && typeof obj[method] === 'function') return obj[method](...args);
    return undefined;
}

const ThemeManager = {
    _mode: 'light',
    _accent: 'blue',
    _accentCustom: '',
    _toolbarPos: 'right-bottom',
    _user_toolbar_text: undefined,
    _user_move_cursor_icon: false,
    _mediaQuery: null,
    _mediaListener: null,
    _modeListeners: [],

    // ==================== 模式 ====================

    /**
     * system → 按 matchMedia 解析成 light/dark。拿不到 matchMedia 时回落 light
     * （与 Rust 默认值一致，不能悄悄变成 dark）。
     */
    theme_resolve_mode(mode) {
        if (mode === 'dark' || mode === 'light') return mode;
        const mq = typeof window !== 'undefined' ? window.matchMedia : undefined;
        if (mq && typeof mq === 'function') {
            try {
                if (mq('(prefers-color-scheme: dark)').matches) return 'dark';
            } catch (_) { /* 老 WebView 不支持该查询，回落 light */ }
        }
        return 'light';
    },

    theme_apply_mode(mode) {
        const next = THEME_MODES.includes(mode) ? mode : 'light';
        this._mode = next;
        const resolved = this.theme_resolve_mode(next);

        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root) {
            root.dataset.mode = resolved;
            // data-mode 已经写入实色，system 只是「记录用户偏好」用；跟随系统变化时
            // 由下面的监听重新写入。
            this._sync_media_query(resolved);
        }
        this._emit_mode(resolved);
        return resolved;
    },

    /** system 模式下监听系统深浅色变化；非 system 时摘掉监听。 */
    _sync_media_query(resolved) {
        if (this._mode !== 'system') {
            if (this._mediaQuery && this._mediaListener) {
                try {
                    if (this._mediaQuery.removeEventListener) this._mediaQuery.removeEventListener('change', this._mediaListener);
                    else if (this._mediaQuery.removeListener) this._mediaQuery.removeListener(this._mediaListener);
                } catch (_) { /* ignore */ }
            }
            this._mediaQuery = null;
            this._mediaListener = null;
            return;
        }
        if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
        try {
            if (!this._mediaQuery) {
                this._mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
                this._mediaListener = () => {
                    const next = this.theme_resolve_mode('system');
                    if (document.documentElement) document.documentElement.dataset.mode = next;
                    this._emit_mode(next);
                };
            }
            if (this._mediaQuery.addEventListener) this._mediaQuery.addEventListener('change', this._mediaListener);
            else if (this._mediaQuery.addListener) this._mediaQuery.addListener(this._mediaListener);
        } catch (_) { /* ignore */ }
        void resolved;
    },

    /** 模式解析结果变化时通知（画布底色是 JS 写 inline style 的，必须重刷）。 */
    theme_on_mode_change(fn) {
        if (typeof fn === 'function') this._modeListeners.push(fn);
    },

    _emit_mode(resolved) {
        this._modeListeners.forEach(fn => {
            try { fn(resolved); } catch (_) { /* 单个监听器出错不影响其它 */ }
        });
    },

    theme_fetch_mode() { return this._mode; },

    /** 当前实际生效的深浅色（system 已被解析）。 */
    theme_fetch_resolved_mode() {
        return this.theme_resolve_mode(this._mode);
    },

    // ==================== 强调色 ====================

    /** '#3b82f6' / '3b82f6' → '#3b82f6'；不合法返回 ''。 */
    theme_normalize_hex(value) {
        if (typeof value !== 'string') return '';
        const v = value.trim().replace(/^#/, '');
        if (!/^[0-9a-fA-f]{6}$/.test(v)) return '';
        return '#' + v.toLowerCase();
    },

    /** '#3b82f6' → '59 130 246'（供 rgb(... / alpha) 形式使用）。 */
    theme_hex_to_rgb(hex) {
        const norm = this.theme_normalize_hex(hex);
        if (!norm) return '';
        const n = norm.slice(1);
        return [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)).join(' ');
    },

    theme_apply_accent(accent, customHex) {
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        const custom = this.theme_normalize_hex(customHex);
        if (accent === 'custom' && custom) {
            this._accent = 'custom';
            this._accentCustom = custom;
            if (root) {
                root.dataset.accent = 'custom';
                root.style.setProperty('--color-brand-accent', custom);
                root.style.setProperty('--color-brand-accent-rgb', this.theme_hex_to_rgb(custom));
                root.style.setProperty('--color-brand-accent-light',
                    `color-mix(in srgb, ${custom} 65%, white)`);
            }
            return this._accent;
        }
        const key = ACCENT_PRESETS[accent] ? accent : 'blue';
        this._accent = key;
        if (root) {
            root.dataset.accent = key;
            // 自定义色写的是 inline style，撤掉才能让 [data-accent] 生效。
            root.style.removeProperty('--color-brand-accent');
            root.style.removeProperty('--color-brand-accent-rgb');
            root.style.removeProperty('--color-brand-accent-light');
        }
        return this._accent;
    },

    theme_fetch_accent() { return this._accent; },

    theme_fetch_accent_hex() {
        if (this._accent === 'custom' && this._accentCustom) return this._accentCustom;
        return ACCENT_PRESETS[this._accent] ? ACCENT_PRESETS[this._accent].hex : ACCENT_PRESETS.blue.hex;
    },

    // ==================== 阅读器工具栏位置 ====================

    theme_apply_toolbar_position(pos) {
        const next = TOOLBAR_POSITIONS.includes(pos) ? pos : 'right-bottom';
        this._toolbarPos = next;
        const root = typeof document !== 'undefined' ? document.documentElement : null;
        if (root) root.dataset.toolbarPos = next;
        return next;
    },

    theme_fetch_toolbar_position() { return this._toolbarPos; },

    // ==================== 工具栏文字 / 移动光标图标 ====================

    /**
     * 用户级工具栏文字开关（设置面板），优先于一切默认值。
     */
    theme_set_user_toolbar_text(show) {
        this._user_toolbar_text = show !== false;
        this.theme_update_toolbar_text_visibility();
    },

    theme_fetch_toolbar_text() {
        if (this._user_toolbar_text !== undefined) return this._user_toolbar_text;
        return true;
    },

    /**
     * 「移动」图标是否改用 Windows 光标造型，并立即刷新已插入的图标。
     */
    theme_set_user_move_cursor_icon(enabled) {
        this._user_move_cursor_icon = enabled === true;
        // 已插入 DOM 的 <img> 必须重设 src：drBtnMove 与 bbBtnMove 是两处独立创建的
        // DOM，黑板工具栏还是懒加载的，不刷就要等到下次全量加载，而「下次」可能永不来。
        this.theme_load_icons();
    },

    theme_fetch_move_cursor_icon() {
        return this._user_move_cursor_icon === true;
    },

    theme_update_toolbar_text_visibility() {
        const show = this.theme_fetch_toolbar_text();
        if (typeof document === 'undefined') return;
        // 一趟全文档查询取工具栏，再在容器内找文字节点：旧写法是两个复杂选择器
        // 各扫一遍全文档。写入前比较，值没变就不碰 DOM（settings-changed 一次
        // 保存会应用多轮，无谓的 style/class 写入每轮都是一次样式失效）。
        document.querySelectorAll('.toolbar, .bb-toolbar').forEach(bar => {
            bar.querySelectorAll('.toolbar-btn span:not(img)').forEach(span => {
                const next = show ? '' : 'none';
                if (span.style.display !== next) span.style.display = next;
            });
            // .hide-text 保留给 CSS 调按钮尺寸（min-height/min-width/padding）。
            bar.classList.toggle('hide-text', !show);
        });
    },

    // ==================== 图标 ====================

    /**
     * 图标解析唯一入口。主题包删除后图标统一放在 themes/icons/；
     * 「移动」→ 光标造型的重定向仍放在这里（不在 data-icon 上改）。
     */
    theme_fetch_icon_path(iconName) {
        // 「移动」→ 光标造型的重定向放在解析口，而不是去改两处按钮的 data-icon：
        // drBtnMove 与 bbBtnMove 是两处独立创建的 DOM，黑板工具栏还是懒加载的，
        // 只有「谁用 data-icon="move" 都自动跟随」这一种写法不会漏。
        let name = (iconName === 'move' && this.theme_fetch_move_cursor_icon()) ? 'move-cursor' : iconName;
        name = ICON_ALIASES[name] || name;
        return `themes/icons/${name}.svg`;
    },

    theme_fetch_icon(iconName, options = {}) {
        const { width = 16, height = 16, alt = '', style = '' } = options;
        const src = this.theme_fetch_icon_path(iconName);
        return `<img src="${src}" width="${width}" height="${height}" alt="${alt}" style="${style}">`;
    },

    theme_load_icons() {
        if (typeof document === 'undefined') return;
        document.querySelectorAll('[data-icon]').forEach(img => {
            const src = this.theme_fetch_icon_path(img.getAttribute('data-icon'));
            // 路径没变就不写：给 src 赋同一个值也会让浏览器重新取图/解码，
            // 而一次设置保存会经过「面板直接应用 + settings-changed 回放」多轮。
            if (img.getAttribute('src') !== src) img.src = src;
        });
    },

    // ==================== 其它查询 ====================

    theme_fetch_canvas_bg_color() {
        return CANVAS_BG_BY_MODE[this.theme_fetch_resolved_mode()] || CANVAS_BG_BY_MODE.light;
    },

    theme_fetch_aurora_effect() {
        return THEME_AURORA_EFFECT;
    },

    theme_fetch_current() {
        return this.theme_fetch_resolved_mode();
    },

    // ==================== 统一入口 ====================

    /**
     * 一次性应用全部外观设置。settings 通常是全量对象（settings-changed 的
     * payload 就是全量），缺省的键沿用上一次的值，不重置。
     */
    theme_apply_settings(settings) {
        const s = settings || {};
        if (s.themeMode !== undefined) this.theme_apply_mode(s.themeMode);
        if (s.themeAccent !== undefined || s.themeAccentCustom !== undefined) {
            this.theme_apply_accent(s.themeAccent, s.themeAccentCustom);
        }
        if (s.toolbarPosition !== undefined) this.theme_apply_toolbar_position(s.toolbarPosition);
        if (s.showToolbarText !== undefined) this.theme_set_user_toolbar_text(s.showToolbarText);
        if (s.moveCursorIcon !== undefined) this.theme_set_user_move_cursor_icon(s.moveCursorIcon);
        this.theme_load_icons();
        this.theme_update_toolbar_text_visibility();
        return {
            mode: this.theme_fetch_resolved_mode(),
            accent: this.theme_fetch_accent(),
            toolbarPos: this.theme_fetch_toolbar_position(),
            canvasBgColor: this.theme_fetch_canvas_bg_color(),
        };
    },
};

// 模块加载即套默认值：styles.css 的基准是暗色，不先写 light 的话首屏会闪一下深色。
ThemeManager.theme_apply_mode('light');
ThemeManager.theme_apply_accent('blue', '');
ThemeManager.theme_apply_toolbar_position('right-bottom');

window.ThemeManager = ThemeManager;
export default ThemeManager;
export { THEME_MODES, ACCENT_PRESETS, TOOLBAR_POSITIONS };