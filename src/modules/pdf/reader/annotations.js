/**
 * 文档阅读器 · 批注缓存（保存/加载/历史重建）、last-doc 状态、撤销/重做/清空、批注丢失诊断
 *
 * 从 document_reader.js 拆分（纯搬家，行为不变）。方法通过 install_annotations()
 * 安装到 DocumentReaderManager.prototype 上，this 语义与拆分前一致。
 */
import { history_execute_command, history_validate_undo, history_validate_redo, history_handle_undo, history_handle_redo, history_trim_undo_front, history_peek_undo, history_peek_redo, DrawCommand, ClearCommand, history_state } from '../../history.js';

const annotations_methods = {
    /**
     * 防抖主动保存：批注/翻页变更后延迟 1.5s 落盘（复用幂等的全量快照保存），
     * 即使应用被直接关闭或崩溃，数据也已持久化。
     * 回调执行前校验 is_open 且调度时的目标文档未变，避免把内容写串到其他标签。
     */
    _schedule_annotation_save() {
        if (!this.is_open) return;
        if (this._ann_save_timer !== null) {
            clearTimeout(this._ann_save_timer);
        }
        const folder_at_schedule = this._active_folder;
        this._ann_save_timer = setTimeout(async () => {
            this._ann_save_timer = null;
            if (!this.is_open || this._active_folder !== folder_at_schedule) return;
            try {
                await this._save_annotations_to_cache();
                await this._save_last_doc_state();
            } catch (e) {
                console.error('[document_reader] 主动保存批注失败:', e);
            }
        }, 1500);
    },

    // ====== 批注丢失诊断（常驻开销极低：环形缓冲 + 长度哨兵） ======

    _dr_diag(event, data) {
        try {
            const j = this._diag_journal || (this._diag_journal = []);
            j.push({ t: Date.now() % 1000000, e: event, ...(data || {}) });
            if (j.length > 300) j.splice(0, 120);
        } catch (_) {}
    },

    _dr_diag_digest() {
        return (this.page_manager?.pages_list || []).map((p, i) => ({
            p: i + 1,
            n: p.stroke_history?.length ?? -1,
            tr: p.tile_renderer ? 1 : (p._tiles_deferred ? 'd' : (p.is_tiles_initialized ? '?' : 0)),
            cw: p.coord_width || 0
        }));
    },

    _dr_diag_dump(reason) {
        console.error(`[批注诊断] ${reason}`, {
            active: this.active_page_index + 1,
            digest: this._dr_diag_digest(),
            journal: (this._diag_journal || []).slice(-80)
        });
    },

    /**
     * 把哨兵基线长度与当前状态重新对齐。
     *
     * undo/redo/clear/缓存恢复在操作期间抑制哨兵，但抑制只覆盖操作窗口本身：
     * 哨兵节流 1s 一次，窗口内不一定有扫描——没有扫描时 `_diag_last_lens`
     * 停留在操作前的长度，操作结束、抑制解除后的第一次扫描拿旧值对比，
     * 就会误报「异常收缩」（真机签名：触发点 visibility，9->0）。旋转清空
     * 更是设计行为、连抑制窗口都没有。所有这些路径在解除抑制/清空完成后
     * 调用本方法重对齐基线；此后哨兵再报警就是真正的意外收缩。
     */
    _diag_resync_lens() {
        const lens = this._diag_last_lens;
        if (!lens) return;
        try {
            const pages = this.page_manager?.pages_list || [];
            const indices = this._pages_with_strokes
                ? this._pages_with_strokes
                : pages.map((_, i) => i);
            for (const i of indices) lens.set(i, pages[i]?.stroke_history?.length ?? 0);
        } catch (_) {}
    },

    /** 哨兵：stroke_history 长度非预期收缩时自动抓拍现场（undo/clear/缓存恢复期间抑制） */
    _dr_diag_sentinel(trigger) {
        this._diag_last_trigger = trigger;
        if (!this._diag_last_lens) return;
        // 快滑期间可见性扫描是 60Hz（拖拽/wheel）或 30Hz（惯性）。这里原本
        // 每帧全量遍历所有页的 stroke_history：400 页文档 = 每帧 400 次 Map
        // 读写、每秒 2.4 万次纯诊断开销，正是滑行帧的隐性固定成本。
        // 诊断只需抓「异常收缩」这种低频事件，节流到 1s 一次足够。
        const now = performance.now();
        if (now - (this._diag_sentinel_t || 0) < 1000) return;
        this._diag_sentinel_t = now;
        const pages = this.page_manager.pages_list;
        // 只扫「有批注的页」集合：大文档里绝大多数页从未落笔，
        // 全表 for 每帧 400 次 Map 读写是纯诊断开销。集合一旦进入即保留
        // （清空页也要检测收缩到 0），仅在换文档时随 open() 重建。
        // 集合缺失时退回逐页枚举下标（兼容尚未 open() 的调用方/测试 mock）。
        const indices = this._pages_with_strokes
            ? this._pages_with_strokes
            : pages.map((_, i) => i);
        for (const i of indices) {
            const len = pages[i]?.stroke_history?.length ?? 0;
            const prev = this._diag_last_lens.get(i);
            if (typeof prev === 'number' && len < prev && !this._diag_suppress) {
                this._dr_diag_dump(`第${i + 1}页笔画数异常收缩 ${prev}->${len}（触发点:${trigger}）`);
            }
            this._diag_last_lens.set(i, len);
        }
    },

    /**
     * 将所有页的批注序列化写入缓存文件（含全局 undo/redo 历史）
     * @param {Object} [options]
     * @param {boolean} [options.awaitIdle=true] - false 时跳过空闲调度立即写入。
     *   关闭文档/退出应用路径应传 false：高负载下 requestIdleCallback 可能被长时间饥饿，
     *   空等会拖慢退出，甚至超过 Rust 侧强关兜底时限导致写盘中断。
     */
    async _save_annotations_to_cache(options = {}) {
        const folder = this._get_active_folder();
        if (!folder) return;
        // 门闩：open() 未完整走完（切换加载中/刚放弃的打开）时禁止写缓存，
        // 否则会把未恢复完成的空批注状态写回，清空该文档历史数据
        if (!this._save_ready) return;
        // 细分开关（恢复上次文档状态）：
        //   includeStrokes  保存笔迹（stroke_history + undo/redo）
        //   includeViewport 保存预览状态（页码/缩放/位置）
        // 仅「应用退出」路径按用户设置传值；会话内的翻页/关闭阅读器保存
        // 恒全量（否则面板关闭再打开会丢失本次会话笔迹——缓存同时承担
        // 会话连续性职责，不能被跨重启的持久化开关误伤）
        const include_strokes = options.includeStrokes !== false;
        const include_viewport = options.includeViewport !== false;
        const await_idle = options?.awaitIdle !== false;
        const config_dir = window.configDir;
        if (!config_dir) return;
        const cache_id = this._get_annotations_cache_id();
        if (!cache_id) return;

        const pages = this.page_manager.pages_list;

        const serialize_cmd = (cmd) => {
            if (cmd.type === 'draw') {
                return { type: 'draw', page_index: cmd.page_index, stroke_uid: cmd.stroke?._cache_uid || null };
            } else if (cmd.type === 'clear') {
                return {
                    type: 'clear',
                    page_index: cmd.page_index,
                    saved_strokes: (cmd.savedStrokeHistory || []).map(s => ({
                        _cache_uid: s._cache_uid,
                        points: s.points,
                        color: s.color,
                        lineWidth: s.lineWidth,
                        eraserSize: s.eraserSize,
                        eraserSizeRaw: s.eraserSizeRaw,
                        storedWidths: s.storedWidths,
                        bounds: s.bounds,
                        type: s.type
                    }))
                };
            }
            return null;
        };

        const today = new Date().toISOString().split('T')[0];
        // v6：pages 改为稀疏结构，只写「有批注 或 有过坐标基准」的页。
        // 十万页文档里绝大多数页从未落笔，稠密数组会下拉 N 份空对象 + 坐标。
        const sparse_pages = [];
        for (let i = 0; i < pages.length; i++) {
            const p = pages[i];
            const has_strokes = include_strokes && p.stroke_history && p.stroke_history.length > 0;
            const has_coord = typeof p.coord_width === 'number' && p.coord_width > 0;
            if (!has_strokes && !has_coord) continue;
            sparse_pages.push({
                i,
                stroke_history: include_strokes ? p.stroke_history : [],
                coord_width: p.coord_width || null,
                coord_height: p.coord_height || null
            });
        }
        const cache_data = {
            version: 6,
            folder_index: this.folder_index,
            file_md5: folder?.fileMd5 || null,
            // 预览状态关闭时写 -1：open() 以 active_page_index >= 0 判定
            // 是否恢复页码/缩放/位置，-1 即整体跳过视口恢复
            active_page_index: include_viewport ? this.active_page_index : -1,
            dr_scale: include_viewport ? this.dr_scale : null,
            dr_canvas_x: include_viewport ? this.dr_canvas_x : null,
            dr_canvas_y: include_viewport ? this.dr_canvas_y : null,
            // 视图偏移的坐标基准（_get_page_base_width）：恢复时据此判断窗口尺寸
            // 是否变化，变化则丢弃绝对偏移、由 _scroll_to_page 重新锚定
            view_base_w: this._get_page_base_width(),
            // 页面旋转（0/90/180/270）。旋转会清空批注，故它必须与笔迹一起落盘：
            // 只存角度不存笔迹 → 下次打开角度回来了、笔迹也回来了（矛盾）；
            // 只清笔迹不存角度 → 下次打开以 0° 渲染，用户以为旋转没生效。
            page_rotation: include_viewport ? this._page_rotation : 0,
            last_open_date: today,
            pages: sparse_pages,
            // undo/redo 的每条命令都带 page_index，无需稠密 pages 数组即可还原
            undo_stack: include_strokes ? history_state.undo_list.map(serialize_cmd).filter(Boolean) : [],
            redo_stack: include_strokes ? history_state.redo_list.map(serialize_cmd).filter(Boolean) : []
        };
        this._dr_diag('save', {
            active: this.active_page_index + 1,
            // 诊断只记稀疏规模，不再无条件下拉全表 lens 字符串
            lens: 'sparse:' + sparse_pages.length
        });

        const doc_state_dir = `${config_dir}/doc_state`;
        const file_path = `${doc_state_dir}/doc_annotations_${cache_id}.json`;

        // 异步序列化：先确保目录存在，再在空闲时执行 JSON.stringify 避免阻塞
        const do_write = async (json_str) => {
            const { writeTextFile, mkdir } = window.__TAURI__.fs;
            try { await mkdir(doc_state_dir, { recursive: true }); } catch (_) {}
            await writeTextFile(file_path, json_str);
        };

        if (await_idle && window.requestIdleCallback) {
            await new Promise((resolve) => {
                window.requestIdleCallback(() => {
                    // stringify 在维护线程执行（大笔画文档可达数 MB，主线程
                    // stringify 会卡结算帧）；维护线程不可用时回退主线程
                    // 已改为主线程同步 JSON.stringify，直接获取字符串结果
                    const json_str = this._maint_stringify(cache_data);
                    do_write(json_str);
                    resolve();
                }, { timeout: 3000 });
            });
        } else {
            // 主线程同步 JSON.stringify，直接获取字符串
            const json_str = this._maint_stringify(cache_data);
            do_write(json_str);
        }
    },

    /** 从缓存文件恢复所有页的批注和全局 undo/redo 历史 */
    async _load_annotations_from_cache() {
        if (this.folder_index < 0) return null;
        const config_dir = window.configDir;
        const cache_dir = window.cacheDir;
        if (!config_dir && !cache_dir) return null;
        const cache_id = this._get_annotations_cache_id();
        if (!cache_id) return null;
        const folder = this._get_active_folder();
        const ids = folder?._annotations_cache_aliases?.length
            ? folder._annotations_cache_aliases : [cache_id];

        try {
            const { readTextFile } = window.__TAURI__.fs;
            let json_str = null;
            let used_id = null;
            for (const id of ids) {
                // 优先从 config_dir/doc_state 读取
                if (config_dir) {
                    try {
                        json_str = await readTextFile(`${config_dir}/doc_state/doc_annotations_${id}.json`);
                        if (json_str) { used_id = id; break; }
                    } catch (_) {}
                }
                // 兼容旧版：从缓存目录读取
                if (!json_str && cache_dir) {
                    try {
                        json_str = await readTextFile(`${cache_dir}/doc_annotations_${id}.json`);
                        if (json_str) { used_id = id; break; }
                    } catch (_) {}
                }
            }
            if (!json_str) return null;
            // 命中别名（这次 md5 已就绪、上次只有路径 id / 旧 index id）：
            // 把主 id 切到真实存在的那份，后续保存继续写它，不产生两份分裂的批注。
            if (used_id && folder && used_id !== folder._annotations_cache_id) {
                folder._annotations_cache_id = used_id;
            }
            // parse 改为主线程同步 JSON.parse（不再通过 Worker 结构化克隆）
            const cache_data = this._maint_parse(json_str);
            // 原始字符串不再需要：大缓存下它与解析结果同时常驻 = 两份整份缓存。
            json_str = null;
            if (!cache_data || !cache_data.pages) return null;

            const pages = this.page_manager.pages_list;
            const len = Math.min(cache_data.pages.length, pages.length);
            const is_sparse = cache_data.version >= 6;

            // 缓存恢复会整体替换数组，抑制哨兵误报
            this._diag_suppress = true;
            const restore_one = (i, src) => {
                if (!src) return;
                // v6 稀疏项带 i（原始页号）；v5 稠密数组下标即页号
                const page_index = typeof src?.i === 'number' ? src.i : i;
                const dst = pages[page_index];
                if (!dst) return;
                if (src.stroke_history) {
                    dst.stroke_history = src.stroke_history;
                    // 防御：若 tile 渲染器已持有旧数组引用，同步重指向，
                    // 避免重建时读到替换前的空数组导致批注不可见
                    if (dst.tile_renderer) {
                        dst.tile_renderer._strokeHistoryRef = dst.stroke_history;
                    }
                }
                // v5/v6：恢复批注的坐标基准（仅限尚未初始化 tile 的页）
                if (typeof src.coord_width === 'number' && src.coord_width > 0 &&
                    !dst.tile_renderer && !dst.is_tiles_initialized) {
                    dst.coord_width = src.coord_width;
                    if (typeof src.coord_height === 'number' && src.coord_height > 0) {
                        dst.coord_height = src.coord_height;
                    }
                }
                // 有批注的页进集合，供诊断哨兵只扫这些页
                if (dst.stroke_history && dst.stroke_history.length > 0) {
                    this._pages_with_strokes.add(page_index);
                }
            };
            if (is_sparse) {
                // v6：只遍历实际存储的稀疏项，不对全文档下拉 lens 字符串
                for (let i = 0; i < cache_data.pages.length; i++) {
                    restore_one(i, cache_data.pages[i]);
                }
            } else {
                // v5 及更早：稠密数组，按页号遍历
                for (let i = 0; i < len; i++) {
                    restore_one(i, cache_data.pages[i]);
                }
            }

            // v3 格式：重建全局 undo/redo 栈
            if (cache_data.version >= 3 && cache_data.undo_stack) {
                this._rebuild_history_from_cache(cache_data.undo_stack, pages, history_state.undo_list);
            }
            if (cache_data.version >= 3 && cache_data.redo_stack) {
                this._rebuild_history_from_cache(cache_data.redo_stack, pages, history_state.redo_list);
            }
            this._diag_suppress = false;
            // 恢复整体替换了 stroke_history：重对齐哨兵基线，避免下一次扫描
            // 拿恢复前的长度误报「异常收缩」。
            this._diag_resync_lens();
            this._dr_diag('cache-loaded', {
                lens: 'sparse:' + this._pages_with_strokes.size
            });

            // v4 格式：返回保存的视图状态
            if (cache_data.version >= 4) {
                return {
                    active_page_index: cache_data.active_page_index ?? -1,
                    dr_scale: cache_data.dr_scale ?? 1,
                    dr_canvas_x: cache_data.dr_canvas_x ?? 0,
                    dr_canvas_y: cache_data.dr_canvas_y ?? 0,
                    view_base_w: cache_data.view_base_w ?? null,
                    // 页面旋转随文档持久化：旋转会清空批注，若不记角度，
                    // 下次打开会以 0° 渲染一份「看起来没转过」的文档。
                    page_rotation: cache_data.page_rotation ?? 0
                };
            }
            return null;
        } catch (err) {
            this._diag_suppress = false;
            this._diag_resync_lens();   // 部分恢复也可能已替换数组：同样重对齐
            // 文件不存在或解析失败 → 无缓存，忽略
            if (err && err.code !== 'ENOENT' && !err.message?.includes('No such file')) {
                console.error('[document_reader] 恢复批注缓存失败:', err);
            }
            return null;
        }
    },

    /**
     * 从缓存数据重建 undo/redo 栈命令
     * 通过 stroke._cache_uid 匹配还原后的 stroke_history 中的对象引用
     */
    _rebuild_history_from_cache(serialized_list, pages, target_stack) {
        for (const entry of serialized_list) {
            const page = pages[entry.page_index];
            if (!page) continue;

            if (entry.type === 'draw' && entry.stroke_uid) {
                const stroke = page.stroke_history.find(s => s._cache_uid === entry.stroke_uid);
                if (stroke) {
                    const cmd = new DrawCommand({
                        stroke,
                        strokeHistoryRef: page.stroke_history,
                        redrawFn: () => this._render_all_strokes(stroke.bounds)
                    });
                    cmd.page_index = entry.page_index;
                    target_stack.push(cmd);
                }
            } else if (entry.type === 'clear' && entry.saved_strokes) {
                // 重建 ClearCommand：saved_strokes 为清空前的笔画快照
                const saved_strokes = entry.saved_strokes.map(s_data => {
                    // 尝试匹配 stroke_history 中的对象（若笔画未被清除）
                    const existing = page.stroke_history.find(s => s._cache_uid === s_data._cache_uid);
                    return existing || s_data;
                });
                const cmd = new ClearCommand({
                    savedStrokeHistory: saved_strokes,
                    strokeHistoryRef: page.stroke_history,
                    baseImageURLRef: { get value() { return null; }, set value(v) {} },
                    baseImageObjRef: { get value() { return null; }, set value(v) {} },
                    redrawFn: () => this._render_all_strokes(),
                    loadBaseImageFn: () => Promise.resolve()
                });
                cmd.page_index = entry.page_index;
                target_stack.push(cmd);
            }
        }
    },

    _get_annotations_cache_id() {
        const folder = this._get_active_folder();
        if (!folder) return null;
        // 缓存 id 必须在打开那一刻锁定，否则保存用 md5_xxx、下次加载用另一种 id，
        // 会丢一次批注。锁定后整个会话读写同一 id，稳定可复现。
        if (folder._annotations_cache_id) return folder._annotations_cache_id;
        // 候选顺序 = 主 id 优先级 = 加载时的探测顺序：
        //   1. md5_<md5>         升级前写下的缓存名；md5 已知时原样命中（与旧行为一致）
        //   2. fp_<fingerprint>  O(1) 采样指纹（大小 + 头/中/尾块）：URL 流式打开时
        //                        唯一同步可得的内容 id，与路径无关（改名/移动不失效）
        //   3. md5_<identity>    上次完整 MD5 的持久映射：让第 1 条旧缓存仍能命中
        //   4. path_<fnv>        同一路径恒定（无指纹时的兜底）
        //   5. index_N           仅当以上全无（无路径无 md5 的测试桩）。它绝不做别名：
        //                        标签重排后 index 指向**别的文档**，读到别人的笔迹。
        const ids = [];
        if (folder.fileMd5) ids.push(`md5_${folder.fileMd5}`);
        if (folder.fileFingerprint) ids.push(`fp_${folder.fileFingerprint}`);
        if (folder._identityMd5 && folder._identityMd5 !== folder.fileMd5) {
            ids.push(`md5_${folder._identityMd5}`);
        }
        const p = folder.filePath || folder.reloadPath;
        if (p) {
            const norm = String(p).replace(/\\/g, '/').toLowerCase();
            let h = 0x811c9dc5;
            for (let i = 0; i < norm.length; i++) {
                h = Math.imul(h ^ norm.charCodeAt(i), 0x01000193) >>> 0;
            }
            ids.push('path_' + h.toString(16).padStart(8, '0'));
        }
        if (ids.length === 0) {
            if (this.folder_index >= 0) ids.push(`index_${this.folder_index}`);
        }
        const id = ids[0] || null;
        if (id) {
            folder._annotations_cache_id = id;
            // 别名供加载时兜底：换了一条打开路径（字节路径立刻拿到 md5 / URL 路径
            // 只有路径 id）时仍能找到上次那份缓存，随后统一写到主 id 上。
            folder._annotations_cache_aliases = ids;
        }
        return id;
    },

    /**
     * 保存最后打开的文档信息到 config.json（用于重启后恢复）。
     * options.includeViewport: 是否写入预览状态（页码/缩放/位置）；
     * 缺省时按细分设置 restoreSavePreview 决定。文档标识（folder_index/
     * file_md5/文件名）始终写入——笔迹恢复也需要知道上次打开的是哪个文档。
     * 两个细分开关都关时整体跳过（由退出流程负责清理残留）。
     */
    async _save_last_doc_state(options = {}) {
        const folder = this._get_active_folder();
        if (!folder) return;

        const flags = window.__restoreFlags || { strokesMode: 'save', preview: true };
        const include_viewport = options.includeViewport !== undefined
            ? options.includeViewport
            : flags.preview !== false;
        if (options.includeViewport === undefined &&
            flags.strokesMode === 'discard' && flags.preview === false) {
            return;
        }

        const today = new Date().toISOString().split('T')[0];
        const lastDoc = {
            folder_index: this.folder_index,
            file_name: folder.name || null,
            // 后台 MD5 未到时用采样指纹映射出的已验证 md5：重启恢复按 md5 定位
            // 不再落空（此前这里恒为 null，只能退回会随标签顺序变化的 index）。
            file_md5: folder.fileMd5 || folder._identityMd5 || null,
            last_open_date: today
        };
        if (include_viewport) {
            lastDoc.page_index = this.active_page_index;
            lastDoc.dr_scale = this.dr_scale;
            lastDoc.dr_canvas_x = this.dr_canvas_x;
            lastDoc.dr_canvas_y = this.dr_canvas_y;
        }

        try {
            if (window.__TAURI__?.core?.invoke) {
                await window.__TAURI__.core.invoke('settings_save_all', {
                    settings: { lastOpenDoc: lastDoc }
                });
            }
        } catch (err) {
            console.error('[document_reader] 保存最后文档状态失败:', err);
        }
    },

    /** 从 config.json 读取最后打开的文档信息 */
    async _load_last_doc_state() {
        try {
            if (window.__TAURI__?.core?.invoke) {
                const result = await window.__TAURI__.core.invoke('settings_fetch_all');
                return result?.settings?.lastOpenDoc || null;
            }
        } catch (err) {
            console.error('[document_reader] 读取最后文档状态失败:', err);
        }
        return null;
    },

    /** 恢复上次打开的文档（重启后调用） */
    async restore_last_document() {
        const lastDoc = await this._load_last_doc_state();
        if (!lastDoc) return false;

        const { folder_index, file_name, file_md5, page_index, dr_scale, dr_canvas_x, dr_canvas_y } = lastDoc;

        // 查找匹配的文件夹（优先用 md5 匹配，其次用 index）
        let target_index = -1;
        const fileList = window.state?.fileList;
        if (!fileList || fileList.length === 0) return false;

        if (file_md5) {
            // _identityMd5：本次打开时采样指纹映射出的旧 md5（完整哈希还没算完）
            target_index = fileList.findIndex(f => f?.fileMd5 === file_md5 || f?._identityMd5 === file_md5);
        }
        if (target_index < 0 && folder_index >= 0 && folder_index < fileList.length) {
            // 仅当文件名也一致时才回退旧索引，避免重启后按索引打开错误的文档
            const candidate = fileList[folder_index];
            if (!file_name || candidate?.name === file_name) {
                target_index = folder_index;
            }
        }
        if (target_index < 0) return false;

        // 打开文档并恢复状态
        await this.open(target_index, page_index || 0);

        // open() 内部已从缓存恢复了缩放/位置，但如果缓存不存在则使用 config 中的值。
        // 「保存预览状态」关闭时 lastOpenDoc 不含视口字段（dr_scale 为 undefined），整段跳过
        if (lastDoc.dr_scale != null &&
            this.dr_scale === 1 && this.dr_canvas_x === 0 && this.dr_canvas_y === 0 &&
            (dr_scale !== 1 || dr_canvas_x !== 0 || dr_canvas_y !== 0)) {
            this.dr_scale = dr_scale || 1;
            this.dr_canvas_x = dr_canvas_x || 0;
            this.dr_canvas_y = dr_canvas_y || 0;
            this.dr_cached_inv_scale = 1 / this.dr_scale;
            this._dr_update_move_bound();
            this._dr_update_canvas_position();
            this._dr_sync_transform(true);
            // 恢复缩放后同步瓦片 DPR，否则已初始化的瓦片仍使用缩放=1 时的 DPR
            for (const i of this._pages_with_tiles) {
                const pd = this.page_manager.pages_list[i];
                if (pd?.tile_renderer) {
                    pd.tile_renderer.update_visible_tile_dpr(this.dr_scale, false, true);
                }
            }
        }

        return true;
    },

    async delete_annotation_cache_files() {
        if (!window.__TAURI__?.core?.invoke) return;
        try {
            await window.__TAURI__.core.invoke('cache_delete_doc_annotations');
        } catch (error) {
            console.error('[document_reader] 删除批注缓存失败:', error);
        }
    },

    // ====== 撤销与清空 ======

    /** 裁剪全局 undo 栈至 _max_history_steps 上限 */
    _trim_undo_stack() {
        history_trim_undo_front(this._max_history_steps);
    },

    async handle_undo() {
        if (!history_validate_undo()) return;
        if (this.is_drawing) return;

        // 检查栈顶命令所属页面，若与当前页不同则先切换
        const top_cmd = history_peek_undo();
        if (top_cmd && typeof top_cmd.page_index === 'number' &&
            top_cmd.page_index !== this.active_page_index) {
            this.active_page_index = top_cmd.page_index;
            this.page_manager.current_index = top_cmd.page_index;
            await this._scroll_to_page(top_cmd.page_index);
            this._update_page_indicator();
            this._sync_page_buttons();
        }

        this._diag_suppress = true;
        try {
            await history_handle_undo();
        } finally {
            this._diag_suppress = false;
            // 解除抑制的同时重对齐哨兵基线：窗口内没有扫描时基线停留在
            // 操作前长度，下一次扫描会误报「异常收缩」（见 _diag_resync_lens）。
            this._diag_resync_lens();
        }
        this._dr_diag('undo', { page: this.active_page_index + 1 });
        this._update_button_status();
    },

    async handle_redo() {
        if (!history_validate_redo()) return;
        if (this.is_drawing) return;

        // 检查栈顶命令所属页面，若与当前页不同则先切换（与 handle_undo 对称）
        const top_cmd = history_peek_redo();
        if (top_cmd && typeof top_cmd.page_index === 'number' &&
            top_cmd.page_index !== this.active_page_index) {
            this.active_page_index = top_cmd.page_index;
            this.page_manager.current_index = top_cmd.page_index;
            await this._scroll_to_page(top_cmd.page_index);
            this._update_page_indicator();
            this._sync_page_buttons();
        }

        this._diag_suppress = true;
        try {
            await history_handle_redo();
        } finally {
            this._diag_suppress = false;
            this._diag_resync_lens();   // 同 undo：解除抑制即重对齐基线
        }
        this._dr_diag('redo', { page: this.active_page_index + 1 });
        this._update_button_status();
    },

    async handle_clear() {
        if (this.is_drawing) return;

        const page = this.page_manager.get_current_page();
        if (!page || page.stroke_history.length === 0) return;

        const cmd = new ClearCommand({
            savedStrokeHistory: [...page.stroke_history],
            savedBaseImageURL: null,
            strokeHistoryRef: page.stroke_history,
            baseImageURLRef: {
                get value() { return null; },
                set value(v) {}
            },
            baseImageObjRef: {
                get value() { return null; },
                set value(v) {}
            },
            redrawFn: () => this._render_all_strokes(),
            loadBaseImageFn: () => Promise.resolve()
        });
        cmd.page_index = this.active_page_index;
        this._diag_suppress = true;
        try {
            await history_execute_command(cmd, false);
        } finally {
            this._diag_suppress = false;
            this._diag_resync_lens();   // 同 undo：解除抑制即重对齐基线
        }
        this._dr_diag('clear', { page: this.active_page_index + 1 });
        this._trim_undo_stack();

        this._update_button_status();
    },

    /** 画布（全部页面）上是否还有笔迹 —— 旋转清空前据此决定要不要提示 */
    _has_any_strokes() {
        const pages = this.page_manager.pages_list;
        for (let i = 0; i < pages.length; i++) {
            if (pages[i]?.stroke_history?.length) return true;
        }
        return false;
    },
};

export function install_annotations(DocumentReaderManager) {
    Object.assign(DocumentReaderManager.prototype, annotations_methods);
}
