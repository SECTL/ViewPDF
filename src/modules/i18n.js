/**
 * 国际化模块 - 提供多语言翻译、语言切换、页面文本渲染
 */
const i18n = {
    current_locale: 'zh-CN',
    messages: {},
    // 已成功加载的语言。设置面板每次打开都会再调一次 init_start，
    // 据此跳过「再读一次配置 + 再 fetch 同一个 JSON」，只重放 DOM 渲染。
    _loaded_locale: null,
    // format_translate 的热路径缓存：messages 拍平成 Map<key, string>。
    // 以 messages 的对象身份为失效依据（load_messages 与外部直接赋值都会换对象）。
    _flat_messages_cache: null,
    _flat_messages_src: null,

    /**
     * 初始化国际化：读取已保存语言 → 加载翻译文件 → 渲染页面文本
     * @returns {Promise<Object>} i18n 实例
     */
    async init_start() {
        if (this._loaded_locale && this.messages) {
            // 语言文件已在内存里：新注入的 DOM（设置面板）仍要渲染，但不必再 IPC/fetch。
            this.render_page_texts();
            return this;
        }
        const saved_locale = await this.fetch_saved_locale();
        return this.init_from_settings({ language: saved_locale });
    },

    /**
     * 用一份已读到的配置初始化国际化。
     * 启动路径已经取过 settings，不能再为了语言单独 invoke 一次 settings_fetch_all。
     * @param {Object} [settings] - 含 language 键的配置对象
     * @returns {Promise<Object>} i18n 实例
     */
    async init_from_settings(settings) {
        const saved_locale = (settings && settings.language) || localStorage.getItem('language') || null;
        if (saved_locale) {
            this.current_locale = saved_locale;
        }
        await this.load_messages(this.current_locale);
        // 启动期 <html lang> 还是 index.html 里的静态默认值（zh-CN）。语言包加载
        // 完成后必须同步成实际生效的语言，否则读屏、断行、拼写检查一直按错误
        // 的语言判断（update_locale 会写，但启动路径此前从不写）。
        // 只写真正加载成功的 locale：连 zh-CN 都加载失败时不要声称用户请求的语言已生效。
        if (typeof document !== 'undefined' && document.documentElement && this._loaded_locale) {
            document.documentElement.lang = this._loaded_locale;
        }
        this.render_page_texts();
        return this;
    },

    // 从配置或 localStorage 读取已保存的语言设置
    async fetch_saved_locale() {
        if (window.__TAURI__) {
            try {
                const { invoke } = window.__TAURI__.core;
                const result = await invoke('settings_fetch_all');
                return result.settings.language || null;
            } catch (e) {
                console.error('Failed to get saved locale:', e);
            }
        }
        return localStorage.getItem('language') || null;
    },

    // 加载指定语言的翻译 JSON 文件，失败时回退到 zh-CN
    async load_messages(locale) {
        if (this._loaded_locale === locale && this.messages) return;
        try {
            const response = await fetch(`locales/${locale}.json`);
            if (!response.ok) {
                throw new Error(`Failed to load locale: ${locale}`);
            }
            this.messages = await response.json();
            this.current_locale = locale;
            this._loaded_locale = locale;
        } catch (e) {
            console.error('Failed to load messages:', e);
            if (locale !== 'zh-CN') {
                await this.load_messages('zh-CN');
            }
        }
    },

    /**
     * 根据 key 获取翻译文本，支持 {param} 模板替换
     * @param {string} key - 翻译键路径（如 'errors.initFailed'）
     * @param {Object} [params] - 模板替换参数
     * @returns {string} 翻译后的字符串，未找到时返回 key 本身
     */
    format_translate(key, params = {}) {
        // 拍平后的 Map 查找与旧的逐段 split('.') 遍历等价（见 _flat_messages 的注释），
        // 但不再为每个节点分配一次 split 数组、也不重复走对象层级。
        const flat = this._flat_messages();
        const value = flat.get(key);
        if (typeof value !== 'string') {
            // 启动期竞态：语言包还没加载（init.js 里 homeUpdateEntry.start /
            // main_update_tabs 都早于 i18n 初始化，settings IPC + locale fetch 仍在飞），
            // 此时任何 key 都查不到，逐条告警只是噪声。调用方本就有兜底文案，
            // 语言加载完成后 render_page_texts 会重渲染。
            // 注意：load_messages 自己的失败已由它内部的 console.error 报告，
            // 这里只静默「缺键告警」，不吞加载错误。
            if (this._loaded_locale == null && flat.size === 0) return key;
            console.warn(`Translation not found: ${key}`);
            return key;
        }

        // 绝大多数文案没有模板参数：连 replace 都不跑。
        if (value.indexOf('{') === -1) return value;
        return value.replace(/\{(\w+)\}/g, (match, param_key) => {
            return params[param_key] !== undefined ? params[param_key] : match;
        });
    },

    /**
     * messages 的拍平缓存（只含字符串叶子）。
     * 与旧查找语义**完全等价**的两条刻意规则：
     *  - 键名本身含 '.' 的条目不登记：旧实现 split('.') 后永远走不到它；
     *  - 非字符串叶子不登记：旧实现到达后返回 key。
     */
    _flat_messages() {
        if (this._flat_messages_cache && this._flat_messages_src === this.messages) {
            return this._flat_messages_cache;
        }
        const flat = new Map();
        const walk = (node, prefix) => {
            if (!node || typeof node !== 'object') return;
            for (const k of Object.keys(node)) {
                if (k.indexOf('.') !== -1) continue;
                const path = prefix ? prefix + '.' + k : k;
                const v = node[k];
                if (typeof v === 'string') flat.set(path, v);
                else if (v && typeof v === 'object') walk(v, path);
            }
        };
        walk(this.messages, '');
        this._flat_messages_cache = flat;
        this._flat_messages_src = this.messages;
        return flat;
    },

    /**
     * 切换语言的**唯一入口**：加载翻译 → 渲染页面 → 持久化 → 同步 lang 属性。
     * 主窗口设置页与 OOBE 都走这里，不再各自复制一遍这四步。
     * @param {string} locale - 语言代码（如 'zh-CN'）
     * @param {Object} [opts]
     * @param {Function} [opts.save] - 自定义持久化（OOBE 在最后统一保存配置，
     *   这里只写 localStorage）；不传则走 settings_save_all。
     * @returns {Promise<boolean>} 保存是否成功（调用方据此决定是否提示重试）
     */
    async update_locale(locale, opts = {}) {
        await this.load_messages(locale);
        this.render_page_texts();

        // 用实际加载到的语言：locale 文件缺失回落 zh-CN 时不能把 failed locale
        // 当作已生效语言写进配置/localStorage/document.lang。
        const applied = this.current_locale || locale;
        let saved = true;
        if (typeof opts.save === 'function') {
            try { saved = (await opts.save(applied)) !== false; }
            catch (e) { console.error('Failed to save locale:', e); saved = false; }
        } else if (window.__TAURI__) {
            try {
                const { invoke } = window.__TAURI__.core;
                await invoke('settings_save_all', { settings: { language: applied } });
            } catch (e) {
                console.error('Failed to save locale:', e);
                saved = false;
            }
        }
        localStorage.setItem('language', applied);
        document.documentElement.lang = applied;
        return saved;
    },

    // 遍历 DOM，替换 [data-i18n] 等属性对应的文本内容
    //
    // 只在值真的变了才写。textContent 赋值即使内容相同也会替换文本节点，并让该
    // 元素的样式 / 布局失效；而设置面板首次打开时会连续渲染两次（注入后一次、
    // init_start 一次），第二次绝大多数节点本来就是同样的值，无条件写入纯属浪费
    // （实测：同语言二次渲染 163 次写全部是 no-op）。
    render_page_texts() {
        document.querySelectorAll('[data-i18n]').forEach(el => {
            const key = el.getAttribute('data-i18n');
            const next = this.format_translate(key);
            // 有子元素时保持旧行为（无条件赋值）：旧实现正是把子树拍平成纯文本。
            if (el.firstElementChild || el.textContent !== next) el.textContent = next;
        });

        document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
            const key = el.getAttribute('data-i18n-placeholder');
            const next = this.format_translate(key);
            if (el.placeholder !== next) el.placeholder = next;
        });

        document.querySelectorAll('[data-i18n-title]').forEach(el => {
            const key = el.getAttribute('data-i18n-title');
            const next = this.format_translate(key);
            if (el.title !== next) el.title = next;
        });

        document.querySelectorAll('[data-i18n-aria-label]').forEach(el => {
            const key = el.getAttribute('data-i18n-aria-label');
            const next = this.format_translate(key);
            if (el.getAttribute('aria-label') !== next) el.setAttribute('aria-label', next);
        });
    },

};

window.i18n = i18n;
