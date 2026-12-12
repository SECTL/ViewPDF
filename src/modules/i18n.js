/**
 * 国际化模块 - 提供多语言翻译、语言切换、页面文本渲染
 */
const i18n = {
    current_locale: 'zh-CN',
    messages: {},

    /**
     * 初始化国际化：读取已保存语言 → 加载翻译文件 → 渲染页面文本
     * @returns {Promise<Object>} i18n 实例
     */
    async init_start() {
        const saved_locale = await this.fetch_saved_locale();
        if (saved_locale) {
            this.current_locale = saved_locale;
        }
        await this.load_messages(this.current_locale);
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
        try {
            const response = await fetch(`locales/${locale}.json`);
            if (!response.ok) {
                throw new Error(`Failed to load locale: ${locale}`);
            }
            this.messages = await response.json();
            this.current_locale = locale;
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
        const keys_list = key.split('.');
        let value = this.messages;

        for (const key_item of keys_list) {
            if (value && typeof value === 'object' && key_item in value) {
                value = value[key_item];
            } else {
                console.warn(`Translation not found: ${key}`);
                return key;
            }
        }

        if (typeof value !== 'string') {
            return key;
        }

        return value.replace(/\{(\w+)\}/g, (match, param_key) => {
            return params[param_key] !== undefined ? params[param_key] : match;
        });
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
    render_page_texts() {
        document.querySelectorAll('[data-i18n]').forEach(el => {
            const key = el.getAttribute('data-i18n');
            el.textContent = this.format_translate(key);
        });

        document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
            const key = el.getAttribute('data-i18n-placeholder');
            el.placeholder = this.format_translate(key);
        });

        document.querySelectorAll('[data-i18n-title]').forEach(el => {
            const key = el.getAttribute('data-i18n-title');
            el.title = this.format_translate(key);
        });

        document.querySelectorAll('[data-i18n-aria-label]').forEach(el => {
            const key = el.getAttribute('data-i18n-aria-label');
            el.setAttribute('aria-label', this.format_translate(key));
        });
    },

};

window.i18n = i18n;
