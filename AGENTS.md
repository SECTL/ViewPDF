# ViewPDF — Agent Instructions

## Build & Run

**Build (no Node.js needed):**
```
cargo tauri build
```

**Dev:**
```
cargo tauri dev
```
Frontend lives in `src/` and is served directly (no bundler). No `package.json`.



**CI** triggers on `v*` tags and manual dispatch. Requires `cargo install tauri-cli --locked` first.

## Rust Backend (`src-tauri/`)

- Lib crate is `viewstage_lib` (`_lib` suffix avoids Cargo issue #8519 on Windows, see `Cargo.toml:10-14`).
- `main.rs` calls `viewstage_lib::run()`.
- All Tauri commands registered in `lib.rs:2928-2971` — check there before adding new ones.
- Logging: `simplelog` writes to `%APPDATA%/SECTL/ViewPDF/log/viewpdf_{date}.log`.
- Config: `%APPDATA%/SECTL/ViewPDF/config.json`, with a config version migration system (`migrate_config`/`get_migrations`).
- Image save path: `~/Pictures/ViewPDF/`.

## Frontend (`src/`)

- **Entrypoint**: `src/index.html` loads `JS/pdf.min.js`, `JS/pdf.worker.min.js`, `i18n.js`, then module scripts `themes/theme.js`, `main.js`, `init.js`.
- **No bundler** — ES modules loaded directly; use `type="module"` for imports.
- Init flow: `init.js` DOMContentLoaded → init i18n → initDOM → initCanvas → bindAllEvents → load settings → openCamera.
- Architecture: image layer (`<img>`) + annotation layer (`<canvas>`) in a `canvas-wrapper`.
- `tauri.conf.json` enables `"withGlobalTauri": true` — access via `window.__TAURI__`.
- State management: global `state` object + global `dom` cache on `window`.
- Tauri v2 IPC: `window.__TAURI__.core.invoke(...)`.
- CSP currently allows `'unsafe-inline'` and `'unsafe-eval'`.

## Windows

- `oobe.html` — first-run setup window (960×540, no decorations).
- Settings — lazy-loaded in-app panel `#settingsPanel` (markup exported as a template string from `src/modules/settings/settings-panel.js` + styles `src/modules/settings/settings.css`; injected on first open by `settings_ensure_dom()` in `main.js`). Logic lives in `src/modules/settings/settings.js`, dynamically imported once by `main_show_settings_window()`; cross-window sync via `settings-changed` event.
- 文档扫描子应用（`src/doc-scan/index.html`）已不存在：仓库里既没有该目录也没有创建该窗口的代码。
  `src-tauri/capabilities/default.json` 的 `windows` 列表与 `theme.js` 的 `ICON_ALIASES`
  不再登记 `doc-scan`，别按旧文档恢复它。

## i18n

Locale files in `src/locales/{zh-CN,zh-TW,en-US}.json`. Setting stored in `config.json` under `language` key. i18n.init() called in init.js before anything else.

## Tests

No test framework / bundler / `package.json`.

**完整测试集**用统一入口跑（白名单制：只登记真正的测试；一次性 i18n writer、性能探针、截图留在 `dev-tools/`，不入库也不跑）：

```
node tests/run-all.mjs                  # 全部（含需要 cargo 的 build-identity）
node tests/run-all.mjs --skip-slow      # CI 用：跳过 build-identity*
node tests/run-all.mjs --group=core     # 只跑一组：core / mutation / sim / extra / slow / spec / legacy
```
- `legacy` 组的 `stroke-width-invariant*.mjs` 期望的是已废弃的 `drawnScale/renderScale` 设计，与当前口径冲突（19 failed），保留作历史记录但不跑。
- `tests/` 是普通入库目录（无需 `.gitignore` 例外）；`.github/workflows/rust.yml` 的 `test` job 在 `build` 前跑 `--skip-slow`。
- `build-identity-mutation.mjs` 单跑约 14 分钟（14 次 `cargo build`），**超过 run-all 单个测试 600s 的超时**。CI 用 `--skip-slow` 所以不卡流水线；本地要跑就单独跑并留足超时。

Individual verification is:

1. **Syntax**: `for f in $(git diff --name-only -- '*.js'); do node --check "$f"; done`
2. **Logic + architecture invariants**: `tests/dpr-harness.mjs`
   ```
   node tests/dpr-harness.mjs   # exits non-zero on failure
   ```
   Stubs `window`/`document`/`performance` in a `node:vm` sandbox, then loads the **real**
   `resolution-controller.js` + `overlay-manager.js` + `batch-draw.js` and runs assertions.
   Its tail section scans `src/` (comments stripped) and asserts single-source invariants:
   `devicePixelRatio` only in `resolution-controller.js`, `DRAW_CONFIG.dpr =` only there,
   `_transform* =` only in `overlay-manager.js`, no retired overlay APIs left behind.
   **When you change rendering/DPR/overlay code, extend this file rather than re-deriving
   the audit by hand.**

### Render perf tiers (`settings.renderPerfTier`)

Seven extra scripts, all `node <file>`, all exit non-zero on failure:

| Script | What it proves |
|---|---|
| `tests/perf-tier-apply.mjs` | Executes the real `apply_perf_tier` against a mock reader: all 13 params land on the right instance fields, invalid tiers fall back to `balanced`, canvas pool is trimmed, render-host throttle is released, no visibility rescan while closed |
| `tests/perf-tier-scoring.mjs` | OOBE `_autoPerfTier()` against fixed hardware profiles — incl. the 5th-gen i5 target and "WMI returned nothing" (must stay `balanced`, never silently `low`) |
| `tests/reader-momentum.mjs` | Inertial fling: per-frame cost is bounded, bounds are **not** recomputed mid-fling (DOM reads = 0), prerender pump is stopped on fling start, visibility is refreshed but rate-limited to ~33 ms, the closing pass doesn't scan twice |
| `tests/reader-rotation.mjs` | Page rotation: all three render paths (worker / main-thread / thumbnail) pass the same `rotation`, rotation invalidates the render guards, annotations + undo stack + coord base are cleared, rotation rides along with the tab view and persists |
| `tests/reader-confirm.mjs` | The reader's confirm dialog **executed** against a mock DOM: all exits settle, `done` is idempotent, re-opening settles the previous promise, no `keydown` leak |
| `tests/reader-offpage-pan.mjs` | Panning from the **grey margin around the page**, **executed**: the `inputDown` / `inputMove` handlers and `_dr_begin_pan` are cut out of the real source and run against a mock. The fix is one control-flow line (`if (!target) return;`), which no regex can judge — and it only shows up at runtime (drag on the margin and nothing happens). Covers: margin pans in **all three** modes, margin does *not* switch page, in-page behaviour unchanged per mode, the anchor math, gesture-velocity reset, and that the margin never starts a stroke |
| `tests/reader-offpage-pan-mutation.mjs` | Mutates each invariant and asserts `reader-offpage-pan.mjs` goes red (20 mutations). **The two riskiest are scope-bound**: `dr_start_drag_x = …` and `_dr_gesture_vy = 0` also appear in the pinch-recovery path, so an unscoped `replace` mutates the *wrong* copy and the assertions still pass |
| `tests/move-cursor-icon.mjs` | The optional Windows-cursor icon for the **Move** tool, **executed**: `theme_fetch_icon_path` / `theme_set_user_move_cursor_icon` / `theme_fetch_move_cursor_icon` are cut out of the real `theme.js` and run against a mock theme package. Covers the redirect (only `move`, exact match, idempotent), value normalisation in **both** setter and getter, the setter actually reloading already-inserted `<img>`s, both built-in themes shipping an identical `move-cursor.svg`, and the full wiring (panel → save → apply → startup → Rust default → 9 locales) |
| `tests/move-cursor-icon-mutation.mjs` | Mutates each invariant and asserts `move-cursor-icon.mjs` goes red (21 mutations). Several exist because the first draft of the guards was **tautological** and would have shipped green: a missing `setMoveCursor(true)` made the "other icons unaffected" group vacuous, and asserting the setter *through* the getter's `=== true` hid a setter that stored values unnormalised. Assert the **stored** value, not the getter's reading |
| `tests/fullscreen-button.mjs` | The reader toolbar's **fullscreen** button + the `showFullscreenButton` settings switch, **executed**: `_toggle_fullscreen` / `_set_fullscreen_btn_visible` / `_apply_fullscreen_state` / `_setup_fullscreen_state_sync` / `_update_fullscreen_btn_visibility` are cut out of `document_reader.js` and `main_toggle_fullscreen` / `main_fetch_fullscreen` out of `main.js`, then run against mocks. Covers the four things static guards cannot see: the icon must be driven by the helper's **returned** state (a rejected `setFullscreen` otherwise leaves it claiming fullscreen, and the user can then never get out), the **generation token** that drops stale `isFullscreen()` IPC replies, the `show !== false` default direction (must stay same-sense as the Rust default, or every pre-upgrade config hides the button), and the i18n keys the code actually references existing in all 9 locales (scanned out of the extracted body, not hand-copied) |
| `tests/fullscreen-button-mutation.mjs` | Mutates each invariant and asserts `fullscreen-button.mjs` goes red (49 mutations). Two exist because the first draft had **real holes**: the mock's `classList` lacked `remove`, so a mutation swapping `toggle` for `remove` crashed the harness instead of tripping a guard; and the toolbar markup carried an **HTML comment inside a template literal** naming `theme_load_icons()` — `stripComments` only removes `/* */` and `//`, so `includes('theme_load_icons')` matched the comment and the "did `_create_toolbar` fill the icons" guard stayed green with the call deleted. **HTML comments inside template literals are not stripped** — keep implementation identifiers out of them, or put them in a `/* */` comment |
| `tests/mount-gate.mjs` | The continuous-motion DOM mount gate, **executed**: `_mount_allowed_offscreen` and `_dr_mark_render_gesture` are cut out of the real source and run against a mock. Constants are **parsed from the source**, not re-declared locally — a local copy means "someone changed the idle window to 2000ms" passes, because the behaviour assertions were only verifying the harness. Also pins both mount paths (`_prerender_page` **and** the pump's own premount loop), the tail exemptions, and that `_prerender_for_navigation` stays ungated |
| `tests/mount-gate-mutation.mjs` | Mutates each invariant and asserts `mount-gate.mjs` goes red (12 mutations), including the two real bugs from the first draft: the pump's premount loop ungated (a **no-op exactly while scrolling**) and the gate placed after the mount. Both initially passed — the surrounding explanatory comments *name the identifiers*, so `includes()` matched the comment text. Hence `stripComments` before every source-text assertion |
| `tests/stroke-width-scale.mjs` | Stroke width vs. zoom, **executed**: `_start_stroke` / `_save_stroke_point` are cut out of the real source and run against a mock reader. The load-bearing assertion is the **aspect ratio** (width ÷ length) coming out identical at scale 1/2/4/0.5/3, with a counter-proof that leaving the width unfolded makes it scale linearly. Also pins `eraserSizeRaw` staying unfolded (so the renderer's `eraserSizeRaw / scale` fallback reconstructs the same value) and the eraser hint (`cached_draw_line_width * dr_scale`) still equalling the real erase diameter |
| `tests/stroke-width-scale-mutation.mjs` | Mutates each invariant and asserts `stroke-width-scale.mjs` goes red (13 mutations). Two exist because the first draft had **real coverage holes**: the zoom list omitted 4, and nothing touched the eraser branch of `_save_stroke_point` — so "that branch unfolded" was undetectable until the mutation runner named it |
| `tests/oobe-skip-check.mjs` | All 9 locales carry `oobe.updateSkipCheck`, and it stays **distinct** from `updateLater` — the two mean different things ("abandon the check" vs "skip this update"), so reusing one key silently merges them and no error surfaces |
| `tests/perf-tier-mutation.mjs` | Mutates each invariant and asserts the suite goes red (68 mutations). **Run it after editing any of the above or the tier table** — a guard that can't fail is worthless |
| `tests/telemetry-heartbeat.mjs` | Stats heartbeat scheduling, **executed** against the real telemetry modules with a fake clock: 4-minute cadence keeps ≥20% margin under the server's 5-minute online window, one interval per launch (serial *and* concurrent `telemetryInit`), in-flight gate, `finally`-released gate, `telemetry_stop` clears both timers, toggle honored at every exit, request bodies match the API contract, version sanitization |
| `tests/telemetry-mutation.mjs` | Mutates each heartbeat/telemetry invariant and asserts `telemetry-heartbeat.mjs` (or `dpr-harness.mjs` for the single-send-choke-point guard) goes red (20 mutations). **Run it after editing the scheduler, the API layer, or either harness** |
| `tests/update-resolve.mjs` | Update resolution, **executed** against the real `update-resolve.js`: semver precedence incl. prerelease, "beta build must not be nagged to install itself", Windows `.exe` beats `.msi` regardless of array order, generic (`os=通用`) packages must not outrank platform-specific ones, `$id`→`package_id` normalization, candidate chain order (mirror → gh-proxy → GitHub), "up to date shows the *current* version's notes". Plus the two that shipped broken once: `build_latest_tag_url` must keep the `repo` slash **literal** (`%2F` → server 404s), and `probe_channel` must keep the two same-status 404s apart — empty channel (has a `channel` field) vs. lookup failure (doesn't) — so a server failure can never again be reported as "已是最新". Both 404 bodies in the fixtures are **verbatim production responses**, not invented. Also **runs the real `checkForUpdate`** (via its `opts.invoke` seam) across all four paths — normal / up-to-date / empty channel / lookup failure — asserting the returned shape and that neither call site destructures it |
| `tests/update-mutation.mjs` | Mutates each update invariant and asserts `update-resolve.mjs` goes red (36 mutations; `ORCHESTRATOR` / `ORCHESTRATOR_CALLER_*` mutations patch `update.js` and the two call sites, the rest patch `update-resolve.js`). **Run it after touching `update-resolve.js`, `update.js`, `oobe.js`'s update step, or `settings.js`'s update panel** |
| `tests/oobe-titlebar.mjs` | OOBE's **standalone switch steps**, **executed**: the switches that each own a step (currently the macOS title bar and toolbar text labels) live in one `SWITCHES` table, and `gatherStepData` / `mergeSettings` / `setupTitleBar` / `setupToolbarText` are extracted from the real `oobe.js` and run against a stub DOM — the `change` listeners are dispatched for real, because a regex over the source can't tell a live listener from the same assignment sitting in `gatherStepData`. Guards the silent-failure modes: key missing from `mergeSettings`, `checked` falling back the **wrong way** when the element is absent, an imported value being overwritten by the default. Also pins each JS default against `lib.rs` `settings_defaults` (and against the `default` recorded in `SWITCHES`), checks all 9 locales carry the label + hint, and checks `STEP` / `STEPS` / `STEP_TPL` / the `renderStepContent` dispatch stay consistent (a missing entry = a blank page; a stale index = a silently wrong page). **Adding a third standalone switch = one row in `SWITCHES`**, both the behaviour and the source guards follow |
| `tests/oobe-titlebar-mutation.mjs` | Mutates each wiring and asserts `oobe-titlebar.mjs` goes red (26 mutations, generated per switch from the `SW` table). **Run it after touching OOBE's step table or settings wiring** |
| `tests/build-identity.mjs` | Build-channel declaration, **by compiling the real `build.rs`**: copies it into a throwaway crate, rewrites `build-info.json` per scenario, runs `cargo build`, and reads the actual emitted `VIEWPDF_BUILD_TAG` out of the build-script output. Covers stable / beta 1,2,3,12, the four declaration errors (beta 0, missing `prerelease`, non-boolean, malformed JSON, absent file), `VIEWPDF_BUILD_TAG` override + trim, and — read from the artifact, not the source — that `rerun-if-changed` really points at the declaration file. **It deliberately does not re-implement the logic**: a copy is always green, so it would prove nothing |
| `tests/build-identity-mutation.mjs` | Mutates each declaration invariant and asserts `build-identity.mjs` goes red (14 mutations). Every failure mode here is **silent**: a bad declaration ships a beta as stable, or `beta:0`/`missing field`/`missing file` quietly fall back to `0.3.0`. The two riskiest mutations are "drop the `rerun-if-changed` line" and "don't panic on a bad declaration" |
| `dev-tools/verify/add-update-channel-i18n.mjs` | One-shot writer + checker for locale keys across all 9 locales. **Refuses to silently overwrite an existing key with a different value** — that collision is invisible in the diff (it looks like "a value changed"), and the symptom only surfaces much later as a UI string that makes no sense. Register an intentional override in `OVERRIDE`. `add-oobe-toolbar-text-i18n.mjs` and `add-missing-settings-labels-i18n.mjs` are the same pattern for the two most recent key batches |
| `tests/_strip-mutation-check.mjs` | Self-check for the harness itself: reverts `stripSrc` to the broken version and asserts the URL guards go red. Run it after editing the comment stripper |

**目录分工**：回归测试集全部在仓库根 `tests/`（入库；CI 在 `build` 前跑
`node tests/run-all.mjs --skip-slow`）。本地一次性工具（i18n writer、性能探针、
截图、内部拆分脚本）在 `dev-tools/`，整体 gitignored、不入库也不跑。
`.workbuddy/` 只剩需要保留的本地记录：`memory/`（不动）、`audit/`、`reports/`、
`tmp/`，同样 gitignored。`git ls-files tests/` 能看到全部测试。

Static regex guards cannot see control-flow bugs. A real shipped regression — `const overlay` reassigned, throwing `TypeError` on every dialog open — passed **every** regex guard in `reader-rotation.mjs`. When you touch a code path that only manifests at runtime, add a test that *runs* it (`perf-tier-apply.mjs` and `reader-confirm.mjs` are the two examples).

Never `await` a promise in a test without a timeout race: a promise that never settles leaves an empty event loop, and Node exits **0** — the assertion is silently skipped and the test passes. `reader-confirm.mjs` has a `settle()` helper for exactly this.

Invariants they collectively defend (edit the table, not the field list):

- `RENDER_PERF_TIERS` in `document_reader.js` is the **only** param source; `apply_perf_tier` is its **only** runtime sink. Adding a param without consuming it is a silent no-op.
- Cost params must stay `low ≤ balanced ≤ high`. A typo that makes `low` costlier than `balanced` defeats the whole feature.
- Only `init.js` (startup replay) and `main.js` (`settings-changed`) may call `apply_perf_tier`. Calling it in the settings panel too would run the clear-cache + rescan pass twice per change.
- The per-tier hint text has exactly one writer (JS). Don't put `data-i18n` on `#renderPerfTierHint` — `render_page_texts()` would overwrite the tier-specific copy and language switching wouldn't refresh it.
- `_dr_update_move_bound()` reads DOM and is driven by **pinch/wheel (60–120 Hz)** plus `_dr_apply_scale`, *not* by the momentum tick (`_dr_update_canvas_position` only clamps). Its cache is invalidated by `_dr_mb_dom_dirty`, set from `_invalidate_page_positions()` and `_on_reader_geometry_changed()`. A `16ms TTL` "read once per frame" throttle can never hit at ~16.7 ms frames — that was the bug.
- **The grey margin around the page pans the document in every tool mode, not just `move`.** The default mode is `comment` (`draw_mode` initial value), so gating it on `move` leaves the default state unfixable. It must also *not* switch page or start a stroke — the batch/eraser branches run **only** when a page was hit, and the "stroke started in-page, dragged off-page" case still goes through `inputMove`'s out-of-bounds auto-commit, untouched.
- **Icon swaps go through `theme_fetch_icon_path`, never through `data-icon` attributes.** `drBtnMove` and `bbBtnMove` are two independently created DOM nodes and the blackboard toolbar is lazy-loaded, so rewriting the attribute in either place misses the other — and misses icons that don't exist yet. The redirect there (`move` → `move-cursor`) is exact-match and must stay idempotent: a `startsWith('move')` check plus a concatenated output turns `move-cursor` into `move-cursor-cursor`, which renders blank **only while the toggle is on**. `theme_set_user_move_cursor_icon` must call `theme_load_icons()` — refreshing existing `<img>`s is the only thing that makes the toggle take effect without a restart, and the next load may never come.
- **DOM virtualisation is gated on page count, and the gate has to be that one predicate.** `_dom_virtualize()` used to read `window.state.domVirtualize`, which had **zero writers** — so it was permanently true and every `!this._dom_virtualize()` branch was dead code. It now also requires `> DOM_VIRTUALIZE_MIN_PAGES` (100). Two things that silently produce a blank document if undone: `_build_page_dom`'s `K = 2` first-screen window is only valid *while virtualising* (a non-virtualised document must build every page, or the rest stay at `page_element = null` **and** get skipped by the visibility scan); and `position: absolute` is set in `_ensure_page_element`, not `_spawn_page_element`, so flex flow only works because the former is never reached.
- **Mount window is ±50 pages, and ±50 is deliberately not a tier parameter.** `_wrapper_keep_distance` is 50 in all three `RENDER_PERF_TIERS` (was 3/6/8). It counts *empty wrappers*; render cost is governed by `raster_max_dev_w` / `*_keep_distance` / cache bytes. Splitting it across tiers means low-end machines re-experience the same stutter during scrolls — the exact thing the wide window fixes.
- **`_in_mount_window` exists because a symmetric window empties the document end.** A ±N window is `active ± N` and `active` can at most reach `total - 1`, so near the tail the window can no longer cover what the user is looking at — the closer to the end, the emptier it gets, exactly where content matters most. Within `MOUNT_TAIL_KEEP_PAGES` of the end the tail is included whole.
- **The continuous-motion mount gate lives in `_dr_mark_render_gesture` and gates *offscreen* pages only.** Two things are easy to mistake here. First, the **urgent prerender pump** has its own DOM premount loop (`_dr_prerender_pump_tick`) *and* dispatches `_render_pdf_page_direct` during gestures — neither goes through `_prerender_page`, so a gate placed only there is a **no-op exactly while scrolling**, which is the only case it exists for. Second, visible pages must never be gated (they have nowhere to draw otherwise), and `_prerender_for_navigation` must stay ungated: page turns are single-frame impulses that mount their target neighbourhood by direct `_ensure_page_element` call, and gating them shows up as a blank page right after a page turn.
- **Renew the mount window in `_dr_mark_render_gesture`, never per pan input source.** Impulse operations (page turns, jumps) go through `_dr_sync_transform(true)` and skip that method entirely, so per-input timestamps make a page turn look like "still sliding". `MOUNT_IDLE_AFTER_MS` (100) is deliberately separate from the render-pause window (120): they answer different questions, and moving either one drags a different subsystem along.
- **A programmatic page-flip target is never motion-downgraded.** `_scroll_to_page` sets `_dr_flip_target` only around `_dr_apply_scale(true)` (try/finally — residue would make every later scrolled-to far page render at full DPR forever), and `_pdf_desired_render_params` exempts that page from the motion cap. Continuous scrolling still uses the 0.75x cap; the discrete落点 the user is about to read does not. Without the exemption every rapid flip renders the target at 0.75x, then `_dr_arm_motion_upgrade` force-renders it at full 420 ms later — two rasterisations, two canvas backing-store reallocs, two commits per page, and the first flip of a burst is inconsistent (its `_dr_note_flip` runs *after* apply_scale, so it was already full). `tests/flip-perf.mjs` executes both methods; `tests/flip-perf-mutation.mjs` proves each guard can fail.
- **The 48 ms global commit throttle is not blind to page role.** `_pdf_commit_render_result` still throttles every full ImageBitmap commit, but the visible **active page's real render** bypasses the gap check (while still stamping `_dr_last_full_commit_at`, so the global rate is unchanged). Background prerenders and non-active visible pages remain throttled, and the gesture-pause gate keeps priority. This exists because a neighbour prerender finishing first used to occupy the slot and defer the page the user just flipped to behind a 48 ms-per-frame flush tail (7 of 17 commits in an 8-flip burst). Bypassing on mere `is_visible`, or dropping the timestamp stamp, reintroduces the upload storm.
- **`_scroll_to_page` must call `_prerender_for_navigation` BEFORE `_dr_note_flip`.** `_dr_note_flip()` opens the 260 ms rapid-flip window and `_prerender_for_navigation` returns while that window is open. With the old order every page turn stamped the window microseconds before checking it, so the ±10 prewarm, DOM premount and `cancel_queued_prerenders` never ran for ANY flip — a deterministic dead-code regression that the flip probe missed because it called the prewarm directly instead of going through `_scroll_to_page`. The guard must keep seeing the *previous* flip state: the first flip after a pause prewarms, flips inside the window are suppressed. `tests/flip-perf.mjs` §2b executes the order; `tests/flip-perf-mutation.mjs` proves it can fail.
- **Flip-neighbour prerendering uses rAF, not `requestIdleCallback`.** `_prerender_for_navigation` dispatches its ±1 pages in a `requestAnimationFrame` callback, with `skip_mount_gate=true` because those pages were already explicitly mounted and checked against the wrapper-keep window in the impulse. rIC is starved by exactly the continuous transform+commit rAF work that a flip burst produces and only fires at its 1000 ms timeout — by then the user has flipped several pages on and the prerender is pure waste. `_prerender_page`'s default `skip_mount_gate=false` must stay: the idle queue and emergency pump still need the offscreen mount gate. `tests/flip-prerender-layout.mjs` executes the dispatch; its mutation file proves both the scheduler and the gate bypass are observable.
- **`_set_page_box_size` invalidates page positions only when dimensions actually change.** It is called from every `_on_page_visible` via `_resize_page_layout`, which legitimately early-returns on `box_ok && coords_ok`. An unconditional `_invalidate_page_positions()` there made that no-op call dirty both `_page_positions` and `_dr_mb_dom_dirty`, so the next scan paid an O(N) `_compute_page_layout` and the next `_dr_update_move_bound` paid forced layout reads. Compare width *and* height before writing — a rotation/height-only change must still invalidate.
- **Display canvases are pooled and returned the moment a page leaves the viewport.** `_on_page_hidden` releases `pdf_canvas` immediately (the rendered bitmap is already in `_page_bitmap_cache`, so flip-back is a cheap cache-hit redraw), and `_render_pdf_page_direct` acquires an exact-size pre-allocated canvas before the cache hit / worker dispatch. This is what actually eliminates the ~200 ms rAF starvation from canvas `width/height` reallocation: an 8-flip burst went from 28 reallocations to 6 (only the cold pages). Two load-bearing details: empty `0×0` canvases must **not** be pooled (zero bytes never trigger budget eviction, so they fill the count cap and evict the useful full-size canvases), and `_check_page_visibility` processes the hidden diff **before** calling `_on_page_visible`, so the outgoing page's canvas is available to the incoming page in the same frame. `tests/display-canvas-pool.mjs` executes the acquire/release/hidden paths; its mutation file proves each invariant is observable.
- **覆盖层像素预算是任何时刻的硬上限**：主画布与快照 scratch 不得同时越过 `MAX_OVERLAY_PIXELS`；装不下时宁可放弃这一帧的快照（预览笔迹下一帧由 batch-draw 按脏区重画），也不让两块整覆盖层并存。`_snapshotCanvas` 显式初始化为 null，`_apply_geometry` 在放大主画布前先归还装不下的旧 scratch。`tests/framebuffer-stress-8k.mjs` 同时钉住稳态与峰值；`tests/4k-overlay-probe.mjs` 按预算逐步骤断言「该取快照才取、该跳过必跳过」。
- **L2 位图缓存、显示画布冷备、批注临近预加载是默认关闭的开发者实验开关**（`settings.devL2BitmapCache` / `devCanvasSpill` / `devAnnotationPreload`，镜像为 `window.__devL2BitmapCache` / `__devCanvasSpill` / `__devAnnotationPreload`，一律严格 `=== true`）。关闭时 `apply_perf_tier` 把对应预算写成 0，冷备当场归还 backing store，预加载在入口整体收起（含已建骨架与小池）。三者都是「用内存换回访/重分配」的投机优化：默认关闭让普通用户回到 beta2 的基线内存，开关打开才按档位预算生效。打开 L2 后捕获只收「已上屏」页、编码并发 1、连续运动与翻页动画期不编码、同页不重复在途。
- **`frameRateMode` 的默认值在三处必须一致为 `high`**：`src-tauri/src/lib.rs` 的 `settings_defaults`、`src/main.js` 的 `DRAW_CONFIG`、`src/oobe.js` 的 state。此前 Rust 默认是 `adaptive` 而另外两处是 `high`，且该设置直到 v0.7.5 才真正接线；接线后 `adaptive` 会在平均绘制耗时长时把笔迹预览降到最低 15fps（`batch_draw_calc_adjust_fps`），用户感知就是写字卡顿。
- **`_dr_finish_zooming` 必须带视图代次守卫，且 `_dr_abort_gesture` 要清缩放/合成层定时器。** 150ms 延迟收尾会重算 overlay DPR、回贴提交、补扫并遍历 `_pages_with_tiles`；切标签（`_sever_active_refs`）与旋转不经过 `close()`，没有守卫时旧视图的收尾会落到新视图上。`_dr_view_generation` 由 `_dr_abort_gesture` 自增、`_dr_set_zooming` 记录，迟到回调据此作废；捏合抬手的立即收尾还要取消已武装的 `_render_resume_timer`，否则 120~170ms 后同一轮工作会再做一遍。
- **翻页动画期间不得按落点位置回收起点可见页；离散翻页也不得跳过位图留档。** `_check_page_visibility` 的 hidden 差集在 `_dr_flip_anim_timer` 非空时只把当前可见集**并入** `_dr_prev_visible`、不调 `_on_page_hidden`：动画是 360ms 的 CSS 插值，而扫描用的是落点逻辑位置，第一帧就判 hidden 会把还在滑出的旧页画布摘掉（`_release_display_canvas` 直接 `removeChild`）→ 旧页白一下。动画结束的补扫统一回收。`_archive_page_bitmap` 的运动期门控改用 `_dr_renders_paused()`（连续滑动）而不是 `_pdf_motion_dpr_active()`（还含翻页后的降密度保持窗口）：翻页动画中主线程空闲，一次同步回读换来「翻回上一页零栅格化」。`tests/flip-hidden-release.mjs` 执行真实的差集块与方法体，`-mutation` 证明每条守卫可失败。
- **Gesture-pending per-page state must be reset when a page leaves the viewport, or zoom/pan can leave a page permanently blank for the rest of the gesture.** `_dr_placeholder_done` and `_dr_commit_pending` are only meaningful while the page is visible. If a placeholder render's result is dropped by the commit `is_visible` guard (page hid mid-render) or a deferred commit is discarded, and the flags are left set, re-entry during the *same* gesture gets: placeholder skipped by `_dr_placeholder_done`, real render rejected by `_dr_renders_paused()`, and (if the flag is stale) the pending guard returning early — the freshly mounted blank canvas has no writer. Both `_on_page_hidden` and `_release_pdf_page_render` therefore reset `_dr_placeholder_done`, drop any deferred commit via `_dr_cancel_page_deferred_commit` (bitmap goes to `_page_bitmap_cache`, so回访 is a cache-hit redraw), and the `_dr_commit_pending` guards in `_on_page_visible` / `_render_pdf_page_direct` use `_dr_has_pending_commit()` — the deferred-commit map — as the authority, not the boolean flag. `tests/gesture-page-state-reset.mjs` executes the hidden/unmount paths and the re-entry guard; its mutation file proves each reset and guard can fail.
- **The sidebar's virtual list must reuse its item DOM, not rebuild it per scroll.** `_setup_virtual_page_sidebar`'s `render_window()` used to `replaceChildren` freshly created items on every scroll tick, so every re-entry re-created the `<img>` and made the browser re-decode the already-cached JPEG — "每滑一屏缩略图就重新加载". Item elements now live in `_sidebar_item_cache` (page_index → element, capped) and both the virtual and the non-virtual build paths go through `_sidebar_acquire_item()` / `_sidebar_apply_cached_thumb()`. Four load-bearing details: the item must be **appended to the DOM before** its thumbnail is patched (`_set_sidebar_thumbnail_src` uses `replaceWith` to swap canvas→img, a no-op on a detached node); reuse must re-toggle `active` from the live `page_manager.current_index` (not the open-time snapshot); the IntersectionObserver is created **once** per content container (tracked via `_thumbnail_observer_root`) instead of new+disconnect per scroll; and rotation / doc-close must `_release_sidebar_items()` — old-orientation thumbnails would otherwise stay on screen forever, since the sidebar is not rebuilt on rotation unless forced. `tests/sidebar-page-follow.mjs` executes the sync path and asserts these; its mutation file proves each guard can fail.
- **Experimental layered rendering is opt-in and now a TRANSPARENT text-selection layer, isolated from the raster path.** settings.experimentalTextLayer defaults to false in Rust settings_defaults, mirrored into window.__experimentalTextLayer by init.js and main.js, and only affects documents opened afterwards. ALL new logic lives in src/modules/pdf/hybrid/pipeline.js. document_reader.js has exactly ONE touch point at the top of _render_pdf_page_direct, plus one-line release/close in lifecycle. 2026-11-29 design change: the earlier implementation made the DOM TextLayer VISIBLE to replace rasterized text (three-way text/mixed/raster classification, ctx-suppress.js text-op suppression, font rewrite, non-text background canvas). Real-document screenshots disproved it: ghosting (0.5x placeholder raster text plus DOM text), giant tofu glyphs (embedded font subsets not registered / font-name mismatch), broken math glyph alignment (q-dot). Self-made pixel probes only checked text removed / image unchanged, never font-metric consistency. The pipeline now builds a TRANSPARENT TextLayer (pdf.js official usage) purely for text selection/search, and render() ALWAYS returns false - all visuals come from the old raster path, so enabling the switch can never cause a rendering anomaly. ctx-suppress.js remains in the repo but is no longer used by the pipeline. CSS contract for pdf.js 6.5.438 lives in styles.css under .doc-reader-hybrid-text; spans stay color transparent, the layer keeps pointer-events none, and the old .doc-reader-pdf-canvas is never hidden (it provides all visuals). tests/experimental-text-layer.mjs executes the new behaviour plus 9 locales and the isolation boundary; its mutation file proves each guard can fail.

- **The hybrid pipeline must never corrupt the old raster path.** tests/experimental-text-layer.mjs executes these isolation contracts (and tests/experimental-text-layer-mutation.mjs proves each can fail):
  - render() always returns false; the pipeline never paints visuals, so there is no second layer to overlap the raster canvas. It only inserts a transparent TextLayer with its own class doc-reader-hybrid-text (the old _create_pdf_page_layers removes .doc-reader-text-layer as legacy cleanup).
  - It never writes pdf_render_css_width/pdf_render_dpr, never acquires canvases, never overrides ctx text ops, never rewrites span fonts. Build is idempotent (same container plus size/rotation means no work); size/rotation changes rebuild only the selection layer.
  - Disabling the switch calls _yield() to remove the layer; release()/close() do the same on virtualization and document close.
  - _acquire_display_canvas resets className and inline background for pooled nodes, not just newly created ones - the pool is shared with the old path.
  - close() releases the hybrid pipeline before clearing the display canvas pool.
- **Home-page update entry is opt-in and only shown for a real update.** `settings.autoCheckUpdate` defaults to `false` in Rust defaults; `init.js` calls `window.homeUpdateEntry.start(settings)` and `main.js` calls `on_settings_changed` on `settings-changed`, both via `src/modules/update/home-update-entry.js`. The controller calls `checkForUpdate` (never destructure its return — see the update contract above) and shows `#sideUpdate` only when `result.has_update === true`; failures and `channel_empty` stay silent. `#sideUpdate` sits above `#sideSettings` in `index.html` and is `display:none` by default. Clicking it goes through `main_open_update_settings()` → `settings_open_update_page()` in `settings.js`, which awaits the idempotent `init_settings_panel()` promise and reuses `settings_show_page('pageUpdate')` + `setupCheckUpdate()` so no second network request is made. `tests/home-update-entry.mjs` executes the controller with a mock check/DOM; its mutation file proves each guard can fail.
- **Stroke width is folded into document coordinates at authoring time, and so is `stroke.scale`.** Points are already converted with `dr_cached_inv_scale` in `inputMove`, so the width must use the *same* factor — otherwise the same 100 px swipe renders as 100×5 at scale 1 but 100×10 at scale 2. Three places independently confirm this is the intended design: the `stroke-renderer.js` header ("线宽在书写时已按当时的缩放折算进 `stroke.lineWidth`，渲染侧不需要再乘缩放"), its `eraserSizeRaw / stroke.scale` fallback, and `drawing-engine.js` (the blackboard) which has always written `* inv_scale`. The reader was the only one of the three missing it. Fold `lineWidth`, `eraserSize`, `current_line_width`, `last_line_width` **and** both `cached_draw_line_width` resets in `_save_stroke_point` — the reset runs per point, so leaving it unfolded makes the line jump at lift-off. Leave `eraserSizeRaw` unfolded: it is the pre-fold original that the renderer divides back out.
- **一笔画、一次拖拽各自归属于起手的那根指针。** `inputMove` / `inputUp` 必须校验 `ev.id === _strokeFingerId` / `_dragFingerId`（小黑板是 `drawing_engine._stroke_pointer_id`）：`last_x/last_y` 是共享的，第二指（掌托/误触）的 move 会在两指之间来回连线（"很多细线"），第二指抬起还会直接收笔/结束拖拽。配套的误触闸门是 `PinchZoomSourceV2` 的 `pointerFilter` + `blockStart`：起笔超过 `PINCH_IGNORE_NEW_FINGER_AFTER_MS`（100ms，唯一定义在 `gesture/tolerance.js`）后落下的手指被加入 `_ignoredFingerIds` 直到抬起——不缩放、不打断笔画、不挡住后续起笔；100ms 内的第二指仍按双指手势处理（此时笔画最多一个点）。`tests/reader-multitouch-stroke.mjs` 执行真实 handler，`-mutation` 证明每条守卫可失败。
- **批注模式的两指缩放有启动距离，未达到前只平移。** `PINCH_ANNOTATE_SCALE_ARM_PX`（40px，`gesture/tolerance.js`）由 `_apply_pinch_mode` 写进 `pinch.scaleArmDistance`（移动模式为 0）。`_emit_pinch_frame` 在间距相对初始值的变化不足该值时把增量比钳成 1，但**参考距离照常跟随当前值** —— 否则过阈值那一帧会把攒下的比值一次性兑现，页面猛跳。启动标志 `_scaleArmed` 每轮 pinch 在 `_startPinch` 复位。`gesture-pinch.mjs` 钉住启动平滑性，`pinch-momentum.mjs` 钉住两种模式的接线。
- **Strip comments before any source-text assertion.** The explanatory comments here are unusually long, and they *name the identifiers they explain* — a comment saying "`_mount_allowed_offscreen` 的门控必须在这里也接一道" makes `includes('_mount_allowed_offscreen')` pass on the comment, and makes `indexOf` measure comment-vs-code ordering. Both "delete the gate" and "move the gate after the mount" mutations then pass silently while the report reads green.
- **Never `git checkout <commit>` / `git checkout -- .` with uncommitted work.** Both discard it silently — the lost edit is not in `git reflog` and not recoverable. This cost a full round of `AGENTS.md` + `CHANGELOG.md` edits once already. To verify that intermediate commits stand on their own, check them out in a **separate worktree** (`git worktree add <tmp> <sha>`), or copy the files out first.
- Sidebar geometry is anchored to two single sources of truth: `--app-titlebar-h` (top) and `--dr-toolbar-band` (bottom, measured at runtime because the toolbar is ~63 px with labels and ~54 px without). Both are body-level overlays sharing the bottom-right corner.
- Stats heartbeats belong to the **main window** (`init.js`), never to `oobe.js`: `oobe_submit_complete` calls `app_restart`, so a timer started there dies with the process before it ever fires. This is not theoretical — it is exactly why the console showed near-zero online/peak for months.
- The heartbeat cadence must stay **below** the server's 5-minute online window, not equal to it. `setInterval` drift plus request RTT guarantees the real gap between two received heartbeats exceeds the period; at 1:1 the device drops out of the window every cycle and the peak under-reports. `telemetry-heartbeat.mjs` enforces ≥20% margin.
- `telemetry_post` in `telemetry-api.js` is the **only** send path and the only place the user toggle is checked. Keep the switch check there, not in individual reporters — that is why `reportVersion` didn't need a second copy, and why the dpr-harness guard counts `telemetry_http_post` call sites.
- `_tick_inflight` must be cleared in a `finally`. Clearing it only on the success path converts one failed heartbeat into "no heartbeat ever again", which is indistinguishable from the original bug.

## PDF view features (2026-12-09)

Two features, no new settings key: encrypted-PDF password and a doc-info dialog on
the homepage, plus a two-tab reader sidebar (thumbnails / bookmarks). The app only
opens and annotates documents — **no form filling, no editing, no OCR, and no
in-document full-text search** (the homepage's file-name search is unrelated and
stays).

- **Password never touches disk.** `sessionPasswords` (`create_password_cache()` in
  `pdf-password.js`) is a session `Map<filePath, password>`; `main_close_tab` clears it.
  The retry loop (`open_doc_with_password`) first tries the cached password or `''`,
  so **unencrypted documents never see a dialog**; only a `PasswordException`
  (checked both by `err.name` and `err.code` 1/2) prompts. **There is no attempt
  limit**: a wrong password just asks again until it is right or the user cancels.
  The `enterPassword` copy has no "(at most N attempts)" suffix, and no
  `max_attempts` / `exceeded` / `PasswordAttemptsExceeded` path remains. Cancellation
  is thrown as a typed error out of `main_open_pdf_doc` so each call site's catch can
  tell it apart from a plain open failure. `tests/pdf-password.mjs` runs 10 wrong
  answers then succeeds; `tests/doc-cache-id.mjs` guards the absence of any limit.
- **The three original `getDocument({...})` calls in `main.js` must stay inline.**
  They are guarded by occurrence counts in `native-file-io.mjs` /
  `pdfjs-wasm-assets.mjs` / `worker-source-bytes.mjs` / `large-doc-harness.mjs`
  (`await main_get_pdf_source(` = 4 — Word 转换产物 / PDF 首次打开 / 后台 LRU 重载 /
  主页「文件属性」的临时读取；前三条是历史三条，第四条为文件属性新增，
  `verbosity: pdfjs_verbosity()` = 3, `rangeChunkSize: pdfjs_range_chunk(` = 3,
  `disableStream: true` = 3, `data: X.slice()` = 3, `useSystemFonts: true` = 2 …).
  The password retry therefore goes through `catch (e) { if (!is_password_error(e)) throw e; ... }`
  and builds its params in **`pdf-password.js`'s `build_retry_params`** — never
  re-type those option literals in `main.js` (not even in a comment: the harnesses
  count raw source text). Values that must be computed per-document (`verbosity`,
  `rangeChunkSize`) are assigned to locals first in `main_open_pdf_doc`.
- **Metadata reads are case-insensitive and never throw.** `pdfDoc.getMetadata()`'s
  `info` keys vary in case; `pick()` in `doc-info.js` lowercases both sides.
  `format_pdf_date` handles the PDF `D:YYYYMMDDHHmmSS` form and falls back to the raw
  string on a parse failure — a broken date must not break the dialog. Permissions are
  the 8 pdf.js `PermissionFlag` bits (PRINT=4 … PRINT_HIGH_QUALITY=2048).
- **「文件属性」挂在每个文件行上，不在侧边栏、也不在阅读器工具栏。** There is no
  `drBtnDocInfo` / `dr-sidebar-info-btn` / `_show_doc_info` in `document_reader.js`
  and no `#sideDocInfo` in the homepage sidebar. `init.js`'s file-row builder appends
  `btnInfo` into the same `.file-row-actions` container as star / delete, and calls
  `window.main_show_file_info(entry.path)` — so **every file row has it**, opened or
  not. That function (`main_show_file_info`) first looks the file up in
  `state.fileList`: a hit goes through `main_ensure_folder_doc` (which already carries
  password / chunking), a miss opens a **transient** pdfDoc via
  `main_get_pdf_source` + `main_open_pdf_doc`, shows `create_doc_info_dialog()`, and
  destroys it in an `onClose` hook (plus `main_clear_doc_password`) so nothing is
  left resident and no password is cached for a file the user only inspected.
  `.docx`/`.doc` needs conversion first, so it shows `reader.docInfoOpenFirst`
  instead of trying to read it as PDF. Word docs that are already open still work
  (they hit the `state.fileList` branch). `tests/file-properties.mjs` executes the
  real function; `tests/file-properties-mutation.mjs` proves each guard can fail.
- **The sidebar's two tabs share one DOM, and the thumbnails panel keeps its old
  class/structure.** `_toggle_page_sidebar` builds `#drPageSidebar >
  .dr-page-sidebar-body > { .dr-page-sidebar-content[data-tab=thumbs],
  .dr-sidebar-panel[data-tab=outline] }` and switches with `[hidden]`. Every existing
  selector that mattered (`_sync_page_sidebar`, `_setup_virtual_page_sidebar`,
  `_setup_page_sidebar_thumbnail_loading`, `#drPageSidebar .dr-page-sidebar-thumb`)
  still resolves unchanged — **do not rename `.dr-page-sidebar-content`**. The
  virtualization threshold still applies to thumbnails only. There is **no search
  tab** and no `pdf-search.js`: no `search_document` import, no `.dr-search-*` /
  `flashHighlight` CSS, no `reader.search.*` i18n keys in any locale. The homepage
  `#fileSearch` is a separate file-name filter and must not be confused with it.
- **One close path: `_close_page_sidebar()`.** It removes the sidebar and the rotate
  menu's `document`-level capture listener (adding one per open is an unbounded
  leak). `close()`, the thumb click, and the outside click all go through it.
- **侧边栏宽度与条目步长是一对常量，改一个必须改另一个。** `.dr-page-sidebar` 宽
  300px、条目高 380px（竖版格）、内容区间距 6px，于是虚拟窗口的步长是
  `_sidebar_item_height = 386`（380 + 6）。CSS 用**固定高度**而不是 aspect-ratio：
  非虚拟文档的条目没有内联高度，两种模式的步长必须一致，否则长文档往下滚会累积
  漂移（每页差 1px，五百页就差半个视口）。`tests/sidebar-thumb-lane-res.mjs`
  把这三处一起钉死；`-mutation` 证明每条守卫能失败。
- **侧边栏图片走渲染线程的独立车道（第三优先级），不再与正文抢槽位。**
  `render-worker-host.js` 里有 `_queue`（正文可见页 unshift / 预渲染 push）、
  `_thumb_queue`（缩略图，只吃主队列空出来的余量槽位，最多 1 个在途）、
  `_measure_queue`（尺寸回填，三条全空才派发）。三条规则：主队列非空时缩略图一律
  让路；正文请求到达而槽位满时**先牺牲缩略图**再牺牲预渲染；缩略图文档在
  `lane: 'thumb'`（`coalesce_key` 以 thumb 开头同样判定）。缩略图继续传
  `coalesce_key: 'thumb'`（独立合流通道，否则会取消正文在途渲染 → 空白页），
  那两条既有守卫一条都没动。
- **缩略图栅格化恒 1x 且宽度封顶（`SIDEBAR_THUMB_MAX_W`）。** 早先按
  `calc_ui_dpr(1, 2)` 栅格化，DPR=2 的屏幕上是 4 倍像素；现在缩略图走
  `calc_ui_dpr(1, 1)`，宽 ≤ 240，格子放大交给 CSS。渲染框也从 16:9 改成竖版
  3:4 —— 16:9 把一页 PDF 压成窄条，等于拿最短边当宽度上限，白栅格化一次。
- **「缩略图」标签已改名「目录」**（`reader.sidebar.thumbs`，9 个语言包同步），
  目录/书签两个标签靠右侧排布（标题 `flex:1` 在左，标签与旋转按钮同侧）。
  标签选择器仍是 `.dr-sidebar-tab[data-tab=thumbs|outline]`，**改名只改文案，
  不改 data-tab**，否则 `_toggle_page_sidebar` 的面板切换会失效。
- **缩略图加载态只留合成器友好的动画。** 早先是「每条目一个无限 shimmer
  （动画 `background-position`，**非合成属性**）+ 一个居中旋转 spinner」，
  一屏近十个条目等栅格化时每帧重绘十几次，正好撞在滚动卡顿上。现在骨架是
  静态纹样（`repeating-linear-gradient` 文字行），只保留条目底部一条 2px
  进度条，动 `transform/scaleX`（合成属性，不触发重绘），并有
  `prefers-reduced-motion` 兜底。页码角标本来就已经告诉用户在等哪一页。
- **缩略图加载必须单飞：所有来源只走 `_sidebar_thumb_enqueue` 一条队列。**
  偶发黑窗的根因不是单条渲染慢，而是并发：老代码只有「活动页优先」那条闭包
  队列限到 1，IntersectionObserver 对 200px margin 内的 ~10 个条目**直接**调
  `_load_page_sidebar_thumbnail`，无 IO 兜底和失败重试也是直接调——限流被整个
  绕过。每条链末端都申请 canvas backing store + 收 ImageBitmap + `toBlob`，
  十几条同时跑顶爆渲染进程的位图/纹理预算。现在 observer / 兜底 / 重试全部入队，
  `_sidebar_thumb_drain` 串行消费并按页去重；`_sidebar_thumb_reset()` 在关侧边栏、
  关文档、旋转时**只增代号并清去重集合**（不清整条队列——旋转后新侧边栏会立刻
  入队，旧 drain 若在这时回到 while 会连新项一起清掉，缩略图永不加载）；旧项由
  drain 按 `item.gen` 逐条跳过，位图到达后直接丢弃（不再往已移除的条目上画）。
  ImageBitmap 只在 `finally` 里 close：早先 close 只在成功分支，缓存命中/`drawImage`
  抛错等路径会漏位图，漏几个就足以拖崩渲染进程。
  `tests/sidebar-thumb-singleflight.mjs` 把队列方法切出来配 mock 真跑（一批 10 条
  entry 同时只有一条链、去重、reset 作废），`-mutation.mjs` 证明每条守卫可失败。
- **懒加载队列只装「用户还会看到的页」，且离场要留前后空间 + 延迟撤销。**
  虚拟窗口滚走后条目节点被移除，旧队列项若继续等着消费，就会白发一串渲染
  （位图/GPU 纹理申请后又被丢）。`_sidebar_thumb_enqueue` 入队前拒绝已分离/
  已渲染/已缓存的页并跑 `_sidebar_thumb_prune()`：摘掉失效排队项，正在渲染的
  那一项失效时经 `_sidebar_thumb_cancel_render()` → `render-worker-host.cancel_thumb`
  取消 worker 侧请求（**必须认 `thumb:<pageNum>` 合流 key**，用正文的
  `cancel_render` 会静默失效），结果到达后按 `_sidebar_thumb_cancelled` 丢位图、
  且不再走 1.2s 重试（否则队列永远清不干净）。
  离场用 `rootMargin: '480px 0px'`（前后各留一页多的余量）+ 500ms 延迟撤销
  `_sidebar_thumb_defer_cancel`：快速滚动反复进出边界时不会在「取消↔重排」之间
  抖动，期间重新进入由 `_sidebar_thumb_cancel_defer` 撤销该次取消。
  **不能在 intersect 时就 unobserve**，否则收不到离场事件；缩略图真正就位后
  才在 `_set_sidebar_thumbnail_src` 里 unobserve。同一个执行守卫已覆盖这部分
  （33 项），变异 21 项全红。
- **Outline dest resolution is `getDestination` → `getPageIndex`, not `dest` as a
  page number.** `getDestination` yields `[ref, ...]` with a 1-based `ref`; skipping
  `getPageIndex` hands pdf.js the wrong thing and jumping lands on page 1 or nothing.
  Any unresolvable dest returns `-1` and the click is silently ignored — one broken
  node must not take the whole tree down.
- **Strip comments before any source-text assertion in the new tests.** The explanatory
  comments in `pdf-password.js` and the retry block in `main.js` literally name the
  option literals they warn about; counting raw source text counts the comment too.

## Appearance (theme refactor, 2026-12)

The theme packages are gone. `src/themes/` now holds exactly `theme.css`, `theme.js`, `icons/`.

- **One stylesheet, three attributes on `<html>`.** `src/themes/theme.css` is linked **statically** by `index.html` and `oobe.html`; nothing appends `<link>` at runtime any more (the old code re-appended a link on *every* settings save, because `settings-changed` carries the full settings object). Mode lives in `:root` (light) + `:root[data-mode="dark"]`, accent in `:root[data-accent="…"]`, toolbar position in `:root[data-toolbar-pos="…"]` — all written by `ThemeManager`, never by components.
- **`styles.css` is the dark base and must keep loading first.** It ships dark tokens; `theme.css` loads after it and its `:root` (light) overrides them. Swapping the order makes light mode render dark. `index.html` also seeds `data-mode="light"` so the first paint is not a dark flash before `theme.js` runs.
- **Every light/dark difference between the two old packages is a token now** (`--tint-*`, `--shadow-*`, `--overlay-scrim`, `--control-*`, `--slider-hover-overlay`). If a rule needs a different alpha in dark mode, add a token with both values — do not add a second copy of the rule. `tests/theme-mode.mjs` pins that `:root[data-mode="dark"]` really carries the tokens.
- **Accent has exactly two entry variables**: `--color-brand-accent` and `--color-brand-accent-rgb`. A custom colour is written as inline style on `<html>` (inline beats the attribute selectors), so switching back to a preset **must** `removeProperty` all three inline properties, otherwise the custom colour silently wins over every preset forever. `theme_hex_to_rgb` is the only producer of the `R G B` triplet form.
- **`ICON_ALIASES` in `theme.js` is the icon-name mapping** (it used to live in each package's `theme.json`). `data-icon="about"/"undo"/"update"/"canvas"/"theme-icon"/"app-settings"` only resolve through it; dropping it blanks six buttons with a 404 and no console error. `tests/icon-refs-resolve.mjs` asserts every reference resolves through it.
- **The reader toolbar position rules must stay in `@layer utilities`**, next to the base `.dr-toolbar` rule in `styles.css`. An attribute selector adds specificity but never layer priority, so moving them into `@layer theme` makes the switch a no-op.
- **`--dr-toolbar-band` stays a runtime measurement.** `_sync_sidebar_toolbar_band()` measures the toolbar's real top edge, so it still works for any bottom position — but it must be re-run after a move (`main.js`'s `settings-changed` branch and the settings panel's click handler both do; a centred toolbar is also *wider*). Three positions only: `right-bottom` / `left-bottom` / `bottom-center`.
- **`theme_apply_settings(settings)` is the single entry point.** It takes the whole settings object and keeps the previous value for absent keys, so a partial payload cannot reset the appearance. `settings-changed`, panel open, startup and OOBE all go through it.
- **The old `theme` key is migrated once, in Rust** (`settings_fetch_all`): `com.viewstage.theme.simplify` → `themeMode: light`, `…dark` → `dark`, anything else → `light`; the key is then removed from `config.json`. The user-theme commands (`dir_fetch_theme`, `theme_list_user`, `theme_delete`, `theme_get_preview`, `theme_import_vst`) and the `zip` dependency are gone — do not "restore" `.vst` import without also restoring a package format.
- **Aurora stays off.** Both old packages had `showAuroraEffect: false`; it is now the `THEME_AURORA_EFFECT` constant. Flipping it to `true` makes every settings-panel open animate.

## Auto update (2026-12)

- **One owner per job.** `auto-update.js` checks/downloads/installs; `home-update-entry.js` only renders `#sideUpdate` (visibility, label, click) and receives conclusions through `apply_result` / `set_ready`. Two controllers touching one button is how the two drift apart.
- **`autoUpdateMode` is the single switch** (`off` / `check` / `download` / `install`). The old `autoCheckUpdate` / `autoDownloadUpdate` keys are migrated once in Rust (`config_migrate_legacy_keys`) and then deleted; the controller's `enabled` / `autoDownload` are derived values, never independent state. Unknown values fall back to `off` in both Rust validation and `normalize_auto_update_mode`.
- **`install` means install on exit, never while running.** The close flow saves annotations/viewport first, then calls `window.autoUpdate.install_on_exit()` before `app_confirm_close`; any failure is swallowed so an update can never block closing. The Rust entry `auto_update_install_on_exit` refuses prerelease builds, reuses `update_install_release`'s path whitelist for full installers, and installs the updater stash with `restart_after_install(false)` (restarting during exit would make the app impossible to close).
- **The stable-only gate is enforced twice**: `settings_sync_auto_update_mode` hides the `install` option on prerelease builds, and Rust refuses the install regardless of what the config says. Showing the option on a beta and silently doing nothing is the failure mode to avoid.
- **`init.js` starts the controller BEFORE the entry** (`tests/home-update-entry.mjs` pins the order). The entry then skips its own request when the controller has already checked (`checkedOnce`), so one launch sends one check — not two.
- **The timer lives only in the main window** (`init.js`), for the same reason as the telemetry heartbeat: OOBE and the settings panel are short-lived windows whose timers would never fire again.
- **The toggle is honoured at every exit**, not only at construction: `start()` and `on_settings_changed()` both bail out of the disabled branch (clearing the timer and dropping state) before anything else.
- **Silent download uses the same route decision as the manual path** (`resolve_update_route`): stable + Windows + in-app-update on → the updater, everything else → the full installer. Rust splits the plugin's one-shot `download_and_install` into `updater_download` (download + verify, stash the bytes) and `updater_install_stashed` (install from the stash). The stash holds **verified** bytes, so install does not re-download; it is in-memory only, and a lost stash falls back to the manual flow.
- **A same-version re-check keeps the ready package; a new version invalidates it.** Without the version comparison every 6-hour tick re-downloads the same installer, and a stale package can install a version the user was told was superseded.
- **Download failure keeps `has_update`.** Phase goes back to idle with the error recorded and the entry still lit, so the manual path remains available. Check failure is silent (no banner, no entry).
- **`UPDATER_MARK` and the new `AUTO_READY_MARK` are sentinels, never paths.** `installDownload` dispatches on the former; the settings panel dispatches on the latter and must never hand either to `update_install_release`.

## Updates / distribution

Data source is the SECTL distribution API, **not** GitHub. See `https://sectl.cn/docs?doc=API/分发/软件分发.md`.

- `GET /api/software/latest-tag?repo=SECTL/ViewPDF&channel=stable|prerelease` gives the authoritative tag and whether a prerelease leads, but **carries no changelog and no assets**.
- **`repo`'s `/` must go out literally — never `encodeURIComponent` it.** The server compares the raw string against its configured repo and does *not* decode, so `SECTL%2FViewPDF` misses and returns `404 {"error":"not_found","error_description":"Software project or GitHub repository is not configured"}`. Probed 2026-10-03, A/B 4/4 rounds: `%2F` → 404, literal slash → 200 `latest.tag=v0.3.0`. `build_latest_tag_url` uses `encodeURI` for exactly this reason.
- **That endpoint returns HTTP 404 for two completely different things**, and conflating them reports a server failure to the user as "你已是最新":
  | | body | must be treated as |
  |---|---|---|
  | channel genuinely empty | `error:not_found` + `"No leading prerelease version found…"` + **`channel` and `project` fields present** | business result — `channel_empty`, no red banner |
  | lookup failed | `error:not_found` + `"…repository is not configured"`, **no `channel` / `project`** | **failure — throw**, red banner |
  Distinguish on the **presence of the `channel` field**, not on `error_description` text — the wording is the server's to change, the field structure is not. `probe_channel` is the only place that decides; `checkForUpdate` throws on `error`, sets `channel_empty` on `empty`, and re-throws on any *unrecognised* state rather than letting it fall through to "up to date".
- `GET /api/software/distribution?platformId=…` carries `versions[].changelog` and `packages[]` (installer name/size/os/arch/`$id`). All logic lives in `modules/update/update-resolve.js` (pure, testable); Rust only transports.
- **SECTL identity lives in exactly one place: `src/modules/sectl-client.js`.** Do not re-export it from a feature module — two import paths to one value is how this went wrong before. There are two similar-looking IDs and **the Client ID is the only one a client ever sends**:
  - Platform ID `platform_9c8003bb30f77c70` — the server's canonical id, only echoed back in responses
  - Client ID `6a48ced10013cdd594f8` — **send this**

  Measured behaviour (probed 2026-10-03): `POST /api/stats/online` rejects the Platform ID with `400 invalid_client`; `GET /api/software/distribution?platformId=<Platform ID>` returns **HTTP 200 with three empty arrays**. `/api/stats/version` is the trap — it **accepts either** and silently normalises to the canonical id, so a green version report proves nothing about the online endpoint. Never use it as a probe.
- **`?projectSlug=` and `?projectId=` are silently ignored by `/api/software/distribution`** — both return all 11 projects (probed). `platformId` is the only parameter that actually filters. Don't "improve readability" by switching to them; that disables filtering and leaves correctness to the local slug match.
- `packages[].$id` is the `packageId` the download endpoint wants. `select_package` normalizes it; without that, the mirror candidate silently vanishes from the chain.
- **A package must be resolved client-side, then downloaded by `packageId`.** `download?projectSlug=…&tag=…&os=Windows&arch=x64` returns **409 `ambiguous_package`** because both `viewpdf_…_x64-setup.exe` and `viewpdf_…_x64_en-US.msi` are Windows/x64. Never pick by array order (`assets.find(regex)` got the `.exe` purely by luck).
- Prerelease builds share the **Cargo version** with the stable release (`v0.3.0-Bata2` and `v0.3.0` are both `0.3.0`), so `app_fetch_version` cannot identify the channel. Use `app_fetch_build_info`, never the bare version, for update decisions.
- **The build channel is declared in `src-tauri/build-info.json`** (`{ "prerelease": false, "beta": 0 }`), next to `build.rs` — *not* inferred from `git describe --exact-match` any more. That inference required building from a tagged commit; missing the tag didn't error, it just turned a `-Bata2` build into stable `v0.3.0` (wrong in both directions, clean console). `prerelease:false` → `v{Cargo version}`; `prerelease:true, beta:N` → `v{Cargo version}-BataN`. `VIEWPDF_BUILD_TAG` still overrides for CI. **A wrong declaration must fail the build** (`beta: 0` with `prerelease: true`, malformed JSON, missing file) — never fall back to stable. The `rerun-if-changed` on that file is load-bearing: without it, editing the declaration and re-running `cargo tauri dev` reuses the old artifact, which compiles, runs, and shows nothing wrong.
- **`build-identity.js` is the single reader of build identity on the frontend**, and the **only** place that calls `invoke('app_fetch_build_info')`. Both `settings.js` and `update.js` go through `resolve_build_identity()`; `update-resolve.mjs` counts the real call sites to keep it at one. Its `ViewPDFDev` global (`setVersion` / `clearVersion` / `getVersion` / `isOverridden`) is a **dev-only, in-memory** override — `init.js` side-loads the module so the global exists at startup, since both consumers are lazy and the settings panel is only imported once the user opens it. Three boundaries, each guarded: memory only (persisting it would ship a user-triggerable fake version that then drives update decisions), shape identical to Rust's `AppBuildInfo` with `version` set to the **core** version so an overridden beta behaves exactly like a real one, and **telemetry stays on `app_fetch_version`** — routing `reportVersion` through the override would report fake versions to the server on every preview. Invalid input **throws**: silently treating `Bata3` as stable `0.0.0` makes the next step be "wonder why the override didn't work".
- The download artifact is **executed** by `update_install_release`, so `url_validate_update_source` is a trust boundary. It checks the initial URL *and* the post-redirect URL — validating only the initial one turns any 302 into a whitelist bypass.
- Semver caveat pinned by a test: alphanumeric prerelease identifiers compare as **strings**, so `-Bata10` sorts *below* `-Bata2`. Use `-beta.N` if the 10th prerelease ever ships.
- **The update page's release-notes area must never render as an empty box.** `resolve_update` carries `release_url` (from the distribution API's `github_release_url` / latest-tag's `html_url`) alongside `release_notes`; the UI puts the sanitized changelog **directly on `#updateNotes`** (no intermediate card wrapper — nesting `.sp-release-notes-content` inside `.sp-release-notes` produced a double box with duplicated scroll rules) plus an inline GitHub Release link (host-checked to `https://github.com/`, `target=_blank` + `noopener`). When `changelog` is missing the panel stays **visible** with an explicit empty state instead of `display:none` — a blank area is indistinguishable from a load failure. Two case-sensitive gotchas: the native `Sanitizer` config's `elements` must be **lowercase** (`['h3','p',…]`) while the local DOMParser fallback compares `tagName.toUpperCase()` and therefore needs a separate uppercase set (uppercase names never match in `Sanitizer`, so the whole body gets stripped and the panel goes blank in Chromium WebViews that support `setHTML`); and stripping comments with a `//` regex also eats the `//` inside a `^https:\/\/github\.com\/` regex, so assert on the raw source for that one. `tests/update-release-notes.mjs` executes `_show_notes` / `_showUpdateResult` against mocks; its mutation file proves each guard can fail.
- **`checkForUpdate` returns the result object itself — there is no `{ result }` wrapper.** Both call sites must read `const result = await checkForUpdate(...)`. Writing `const { result } = await ...` destructures `undefined`, and both UIs open with `if (!result) → 检查更新失败`, so *every* check is reported as failed while nothing throws and the console stays clean. This shipped once: it lives **across** the boundary between the function's return value and the call site, so no amount of testing inside `update-resolve.js` can see it. `checkForUpdate` therefore takes an `opts.invoke` seam (defaulting to `window.__TAURI__`) purely so the real function can be executed in tests — normal / up-to-date / empty-channel / lookup-failure paths are all run, not just regex-matched.
- If you add a scenario to `update-resolve.mjs`, wrap it in `settle()`. A single uncaught throw skips **every later assertion**, and the mutation runner then reports "went red but missed the expected label" — which reads like a broken guard when actually the guard never ran. Same reason mutation patches must stay **syntactically valid**: a malformed patch makes the module fail to import, the harness crashes with zero FAIL lines, and "crashed" is not "guard fired".

## OOBE

- **Step indices live in one table: `STEP` in `oobe.js`.** Never write a bare step number
  elsewhere. Inserting a step silently re-points every `doTransition(7)` that meant "go to
  Complete" — the number is unchanged, the meaning is not, and nothing throws. `STEPS` is
  derived from `STEP`, so the two cannot drift; `renderStepContent` must dispatch every
  entry, `STEP_TPL` must have exactly one template per entry, and `STEPS_WITHOUT_NAV`
  must **not** contain any step the user has to click through. `oobe-titlebar.mjs` checks all of it.
- The standalone switch steps sit **after** Check Update, in table order (`titleBar: 7`,
  `toolbarText: 8`). Completing the update check must therefore land on `STEP.titleBar`, never
  on `STEP.complete` — `STEP.complete` is reachable only from the install-failure retry.
  Skipping one looks like "the new step never appeared".
- **Each standalone switch's missing-element fallback is its own Rust default, and the two
  current ones point opposite ways**: `macosTitleBar` falls back to `true`, `showToolbarText`
  to `false`. There is no single "safe" direction — the invariant is *"fall back to whatever
  `settings_defaults` says"*, which `oobe-titlebar.mjs` checks by reading `lib.rs` rather than
  by trusting a constant written twice. Getting it wrong silently rewrites a preference for
  users who never touched the switch.
- `importConfig` adopts an imported `macosTitleBar` / `showToolbarText`: `mergeSettings` lets
  OOBE-managed keys override the imported config, so without this an imported `false` is
  quietly rewritten to the default with nothing visible happening (same reason
  `renderPerfTier` adopts it). `importConfig` runs Tauri's dialog/fs so the harness can only
  assert this at source level — anchor the regex on the **function body**, otherwise the same
  `typeof settings.X === 'boolean'` written anywhere else satisfies it.
- Every i18n key referenced by a step must exist in **all 9 locales**, not just zh-CN/en-US.
  `format_translate` returns the **key itself** on a miss, so a gap renders the literal string
  `settings.toolbarText` in the UI — it does not blank out and does not log as an error the
  user would notice. `oobe-titlebar.mjs` checks every locale; that check is what caught
  `settings.macosTitleBar` / `settings.toolbarText` missing from 6 locales.

Also note: grep the whole repo **must** be scoped to `src/` — `src-tauri/` has ~25k files
and will time out.

### 变异测试的副作用（2026-12-06 真机踩过，代价一天）

`perf-tier-mutation.mjs` **曾经直接改仓库源码**再 `restore()`。进程一旦在
`writeFileSync` 之后、`restore()` 之前被杀（Ctrl+C / 超时 / OOM），变异就**永久留在盘上**：
`lib.rs` 的 `"renderPerfTier": "balanced"` 被换成 `"someOtherKey": "balanced"`
留了一整天，症状是 `dpr-harness.mjs` 无来由地红一条（`Rust 默认配置含 renderPerfTier`），
而那条红和当时改的代码毫无关系——极易误判成"我哪里又弄坏了"。
现已改为仓库标准做法：把 `src/`、`src-tauri/src/`、`tests/` 复制到 `os.tmpdir()`
的隔离目录，mutate / run / restore 全在那边发生，仓库源码自始至终只读。
**教训：任何会改文件的测试，宁可多复制一份，也不要在真源码上写。**
排查手段：`git diff` 看可疑文件的 `-`/`+` 行——变异泄漏一定是一次可疑的键名/常量改写。

### 首屏后全量加载 / Range 分片大小（2026-12-06 产品硬性要求）

- **PDF 必须「首屏到位后全量加载」，不能一次只加载一点。** 2026-12 显示车道合并到
  主线程后，口径是 `disableStream: true` + **主线程文档的 `disableAutoFetch: false`**
  （全量加载的唯一负责人：main.js 三处 getDocument + 密码重试都是 false）。
  前者让首屏只取 xref + 首页；后者让 pdf.js 的 `ChunkedStreamManager` 在首屏后持续请求
  `nextEmptyChunk`，直到整份进内存。
  - 历史口径（"渲染 worker 全量、主线程按需"）已在显示车道合并到主线程时反转：显示车道
    的栅格化直接复用主线程的 `pdfDoc`，再由主线程文档按需取字节就没人做全量加载了。
  - ⚠️ 主线程三处 + 密码重试的 `disableAutoFetch` 改回 `true` = 没人做全量加载（扫描件滑到就白）。
  - ⚠️ **预取车道是唯一豁免**：`render-lanes.js` 的预取 worker 以 `open_on_demand: true`
    打开，worker 把它映射为 `disableAutoFetch: true`（按需 Range，只预渲染视口附近的页，
    全量加载等于第二份文件常驻）。`render-worker.js` 的 `BASE_OPTIONS disableAutoFetch:false`
    仍保留为默认兜底；不要删掉 onDemand 覆盖，也不要把豁免扩大到主线程显示车道。
  - ⚠️ `disableStream` 改回 `false` 也不行：pdf.js 会执行
    `f.disableAutoFetch ||= u.isStreamingSupported` 把全量加载**关掉**，且非线型
    PDF 的 xref 在文件尾，首屏会被整份读取阻塞。
- **`rangeChunkSize` 必须按文件大小算，不能写固定大常数。** pdf.js 默认 **64KB**，
  不设的话全量加载一份 138MB 文档要发 ~2200 次 HTTP 请求，每次一个新 TCP 连接 +
  Rust 一个新线程 + 一次 `File::open`——连接与线程的开销完全压过字节搬运，
  真机表现为"PDF 加载到 webview 太慢"。改成自适应后 138MB 只要 **65 次**。
  - ⚠️ 硬门槛：pdf.js 的 `validateRangeRequestCapabilities` 有一条
    `if (contentLength <= 2 * rangeChunkSize) → isRangeSupported = false`。
    踩到它 worker 的 `getPdfManager` **永远不 resolve 也不 reject**，文档直接打不开。
    所以 `pdfjs_range_chunk(size)` 保证 `2*chunk < size`；4MB 固定值会让所有
    ≤8MB 的文件打不开（实测过）。
  - 渲染线程的 `BASE_OPTIONS` 只留保守兜底值，真实值由主线程算好后随 `open` 消息
    （`msg.chunkSize`）带过来——worker 无法自己知道文件大小。
- **有效旋转 = 页面自己的 `/Rotate` + 用户旋转（`_page_view_rot`）。** pdf.js 的
  `getViewport` 里 rotation 有默认值 `this.rotate`：**不传这个键**才用页面自己的
  `/Rotate`，**显式传值就把它整个覆盖掉**。我们原来每处都写
  `rotation: this._page_rotation`（默认 0），于是 `/Rotate 180` 的页被按 0 渲染、
  整页倒过来，而 `/Rotate 0` 的页正常——真机 194 页语料（155 页 180 + 61 页 0），
  用户实测第 20 页倒、第 21 页正常，与数据完全吻合。
- **渲染线程的 Canvas/Filter Factory 必须齐平 pdf.js 的 `Base*Factory` 接口。**
  pdf.js 6.5.438 给 `BaseCanvasFactory` 加了 `getNoAlphaContext(canvas)`，我们的
  `WorkerCanvasFactory` 没实现 → `InternalRenderTask` 里
  `this._canvasContext || this.canvasFactory.getNoAlphaContext(this._canvas)`
  抛 TypeError，整页渲染失败回退主线程。`tests/native-file-io.mjs` 现在直接从
  `pdf.min.mjs` **解析方法表**逐个比对——这类接口漂移没有任何源码守卫看得见。
- **`file_md5` 为 null 是设计使然，但不是终点。** URL 路径的 MD5 故意放在后台算
  （`file_hash_compute`），不在首屏关键路径上，所以打开那一刻 `folder.fileMd5` 是
  null、写进 config.json 的 `file_md5` 也是 null。**哈希到达后必须重写一次
  last-doc 状态**（`reader._save_last_doc_state()`），否则重启后按 md5 定位文档的
  分支全部失效，只能退回 `folder_index`——而它会随标签顺序变化。
- **批注缓存 id 绝不能退化成 `index_N`。** 大文档的后台 MD5 偶发失败时
  `folder.fileMd5` 会永久为 null；早先 `_get_annotations_cache_id()` 就退回
  `index_${folder_index}`，标签一重排就读写到**别的文档**的缓存，表现为翻页时
  笔迹张冠李戴/丢失。现在主 id 依次取 `md5_<md5>`（打开时已知）、
  `path_<归一化路径的 FNV 哈希>`（稳定，与 md5 和标签顺序都无关）、最后才
  `index_N`（仅无路径无 md5 的测试桩）。id 在打开那一刻锁定，md5 迟到也不改；
  同时把候选 id 存进 `folder._annotations_cache_aliases`，加载时按候选兜底读取，
  命中别名就把主 id 切过去，避免同一份文档出现两份分裂缓存。
- **大文档 MD5 必须流式算 + 重试。** `file_hash_compute` 不再 `std::fs::read`
  整份进内存（192MB 时再复制一份补齐缓冲，多标签并发会偶发失败），改为
  `hash_file_streaming`：1MB 固定缓冲 + `md5::Md5::update` 增量哈希，常量内存；
  读失败短重试一次（Windows 文件被短暂锁住是常见原因）。前端 `computeHash()`
  在失败时再试一次，两次都失败才返回 null——此时靠上面的 path id，批注照样正确。
  `tests/doc-cache-id.mjs` 执行选 id 与哈希重试；`tests/doc-cache-id-mutation.mjs`
  证明每条守卫可失败；`md5.rs` 的 `padding_boundaries` 还逐项校验分块喂入结果与
  一次性 MD5 完全一致。
- **预渲染队列深度必须跟档位窗口同源。** 窗口是 `prerender_distance` 屏
  （balanced=10 屏、滑动时前倾 12 屏），而 `_schedule_prerender` 曾经写死
  `slice(0, 5)`——窗口里九成的页进不了队列，只能等用户快滑到了才现场栅格化。
  现在取 `prerender_urgent_span`（low 10 / balanced 16 / high 22），
  上限仍由渲染线程宿主的 `_prerender_queue_max`（6）兜底。
- **pdf.js 的告警刷屏只有 verbosity 一个闸门，`annotationMode` 不是。**
  pdf.js 6.5.438 的 worker `getOperatorList` 里
  `await Promise.all([S, this._parsedAnnotations, q])` 是**无条件**的——annotationMode
  只决定批注图形是否进 operator list，不决定批注对象是否被解析。设
  `annotationMode: 0` 挡不住 `AnnotationBorderStyle.setWidth - ignoring width: 1.5`
  刷屏（第一版守卫就是这么误判的）。主线程三处 getDocument 都要传
  `verbosity: pdfjs_verbosity()`（取 ERRORTS），渲染线程的 BASE_OPTIONS 早就有了。

- **打开 PDF 时 `pdfSource` 被置 null 之后不能再读它的字段。** 来源对象里可能握着整份文件
  字节（`data`），attach 之后设 `pdfSource = null` 是为了释放这份引用；但 `folder._pdfSize`
  后来又被加了一行 `pdfSource.size`，于是一次 `TypeError` 让**每一个 PDF 打开**都落入
  `main_load_pdf_from_path` 的 catch，变成「导入失败」弹窗（Word 分支用独立的 `const
  pdfSource`，所以只有 PDF 中招）。任何要在 attach 之后用的字段，必须在置 null 前抄到局部
  变量（`sourceSize`）。这是控制流错误：源码里 `pdfSource.size` 确实存在，静态正则看不见；
  `tests/pdf-open-source-lifetime.mjs` 把真实 `main_load_pdf_from_path` 切出来配 mock 执行，
  断言「不弹错 / folder 拿到 size」，变异版证明它能变红。
- **LRU 后台重载复用 `folder.pdfUrl` 时，`chunkSize` 必须和 `url`、`size` 一起带上。**
  `main_attach_pdf_source` 只在这个字段 >0 时才往 pdfDoc 上挂 `_vpRangeChunk`；渲染 worker
  靠它覆盖 `BASE_OPTIONS.rangeChunkSize = 64KB` 兜底。漏传不会报错，只是重载后的文档又发
  几千次小 Range 请求，正好退回这次要治的那个病。

### Loopback 流服务（`src-tauri/src/pdf_stream.rs`）与渲染取消

- **accept 出来的子 socket 必须显式 `set_nonblocking(false)`。** 监听器如今是阻塞 accept
  （进程级常驻、无停止旗标），但这条不变量不能删：一旦监听路径改回非阻塞轮询，
  **Windows 上 accept 出的 socket 会继承非阻塞标志** → 写出缓冲区一满就拿到
  `WouldBlock` → 提前 return → body 被截断 → Chromium 报 `net::ERR_CONTENT_LENGTH_MISMATCH`
  → pdf.js 抛 `UnknownErrorException: network error`，文档直接打不开。小文件因 socket
  缓冲区吸收而**侥幸通过**，192MB 满量流必现——这也是它躲过全部单测的原因（测试的
  `request()` helper 读得飞快，永远不触发背压）。回归单测
  `accepted_socket_is_blocking_slow_reader_gets_full_body` 在**读之前先睡 1.5s** 强制触发
  背压；`tests/native-file-io.mjs` 另有一条源码守卫 + 变异自检。
  教训：**「服务端能跑通小请求」完全不能证明「大响应不被截断」**，压测必须造背压。
- **Keep-Alive 是默认行为，不要改回每请求 `Connection: close`。** 138MB 文档全量加载约
  65 个 Range 请求，每请求一次 TCP 握手/挥手 + 一个新线程是「加载慢」里除字节搬运外的
  剩余固定成本。`handle_client` 在同一连接上循环服务（HTTP/1.1 默认复用，`Connection:
  close` 才关闭），空闲连接靠 30s 读超时回收。守卫：`native-file-io.mjs` 的 Keep-Alive 断言
  + 单测 `keep_alive_serves_two_requests_on_one_connection`。
- **全进程只有一个监听端口，按 URL 里的 token 路由。** `PORT: OnceLock<u16>` +
  `TOKENS`（token → FileEntry）+ `BY_PATH`（路径 → token）。`PdfStreamServer` 只是登记句柄，
  **Drop 时摘除自己的路由项**（且只摘仍指向自己的映射，防止并发重开同路径时误删新登记）。
  别再退回「每文件一个 TcpListener」：端口/线程数会随文档数线性增长，多标签共享不了连接。
- **零拷贝发送的两条约束。** Windows 走 `TransmitFile`（8MB 分块），失败必须回退
  `copy_buffered`；**两条路径都要累加 `sent`**，否则 `file_stream_progress` 进度条在一条
  路径上永远不动（守卫统计 fetch_add 出现次数 ≥2）。零拷贝依赖阻塞 socket 的背压语义，
  与上面的 `set_nonblocking(false)` 是同一条命。
- **URL 路径必须 `disableStream: true`。** pdf.js `PDFFetchStreamReader` 首次 fetch 不带
  Range、`disableAutoFetch` 又让它在读够后 cancel；若服务端按真实 `Content-Length` 写满，
  Chromium 也报 mismatch。所以三处 `getDocument`（主线程 / Word 转换产物 / 后台重载）与
  worker 都要 `disableStream: true`，让 pdf.js 主动取消首次流并改走 206 Range。
  反过来只发 1MB 前缀也不行：`getDocument({url})` 没有 length 参数，总长只能来自响应头，
  pdf.js 会误判文件大小 → xref 定位错误 → `InvalidPDFException`。两个方向都真机踩过。
- **worker 里必须传 `new URL(msg.url)`。** pdf.js `getUrlProp` 对字符串 URL 会读
  `window.location`，worker 里没有 `window` → `ReferenceError` → `ensure_document` 返回
  false → **每一帧都静默回退主线程栅格化**。这就是 S1「132MB 首帧在主线程花 1.51s、
  worker 明明 46ms 就绪」的真相。回退原因现在由 `_render_fallback_reasons` 记结构化记录，
  探针读得到（`_note_render_fallback`），但 `system-font-fallback-opted-in` 只
  `console.info` 一次：那是用户显式开的慢路径，每页 warn 会把真问题埋掉。
  ⚠️ **这个开关是全局持久化的**（`config.json.systemFontFallback`），一旦启用会影响所有后续文档。
  **历史 bug（2026-12-12 修复）**：旧实现里开启它会让 `document_reader.js` 跳过 worker 路径、
  每页回主线程栅格化 → 交互期帧间隔 p95 从 16.8ms 飙到 49.9ms、>50ms 卡顿帧 10 个、长任务 13 次
  （"加载后点击/批注/滑动都卡"的真凶；"开发机测不到"是因为没启用过该开关）。
  **现已根治**：worker 用 `_fontDocumentShim`（FontFace/FontFaceSet 在 worker 实测可用）+ FontFace 路径
  渲染未嵌入字体，`_vpUseSystemFonts` 随 open 消息传给 worker，**不再回主线程**。修复后交互期 p95=16.8ms、
  卡顿帧 0、长任务 0，截图确认数学符号/特殊字符渲染正确。探针：`dev-tools/perf/stream-load-probe.js`。
- **缩略图渲染必须显式 `annotationMode: 0`。** pdf.js 的默认值是 ENABLE，于是缩略图会让
  worker 处理整页批注——滚侧边栏时几十行 `AnnotationBorderStyle.setWidth - ignoring
  width: 1.5` 刷屏，且纯属缩略图不需要的工作。
- **pdf.js 的渲染取消例外由 `init.js` 的 `unhandledrejection` 兜底（只兜这一种）。**
  翻页/滚动/force/虚拟化卸载/关文档都会 cancel 在途 RenderTask；我们给每个自建
  `task.promise` 都挂了 noop catch，但 pdf.js 内部仍会把取消异常曝到 window（真机：滚到
  第 18/19 页时刷 `Uncaught (in promise) RenderingCancelledException`，页面渲染正常）。
  **绝不能放宽成吞所有拒绝**——那会埋掉真 bug。守卫是执行型的：把真实 handler 切出来对
  合成事件跑，`const r = e.reason` 改成 `const r = {}` 这类"源码一字不差但行为全变"的
  改动必须能被抓到。

## Key Quirks

- Office document conversion uses PowerShell COM interop (Word/WPS/LibreOffice) — **Windows only**.
- `tauri.conf.json:bundle.targets` is `"all"` — produces both MSI and NSIS installers.
- NSIS installer hooks at `installer-hooks.nsh` — runs `ViewPDF.exe --uninstall-cleanup` on uninstall.
- `model/` and `cache/` dirs are gitignored; ONNX model files go under `%APPDATA%/SECTL/ViewPDF/models/`.
- `gen/` under `src-tauri/` is generated by Tauri build (schema files).
- **pdf.js is vendored, currently `6.5.438`** (`pdf.min.mjs` + `pdf.worker.min.mjs` in `src/modules/pdf/`, verbatim from `pdfjs-dist@<version>/build/`). The main package and its parsing worker handshake on an API-version string, so **they must be replaced as a pair**; a mismatched pair refuses to open any document.
- **All pdf.js shipped resource directories live in `src/modules/pdf/`**: `wasm/` (JBIG2/OpenJPEG/QCMS/QuickJS decoders), `cmaps/` (packed Adobe CMaps), `standard_fonts/` (fallback fonts), `iccs/` (`CGATS001Compat-v2-micro.icc` for DeviceCMYK), and `image_decoders/` (separate decoder bundle for pdf.js's opt-in renderer worker; kept complete for that path, not fetched by our current render path). All four `getDocument` sites (three in `main.js`, one in `render-worker.js` `BASE_OPTIONS`) must pass `wasmUrl`, `cMapUrl`+`cMapPacked`, `standardFontDataUrl` and `iccUrl`, each ending in `/`, and the CSP must allow `'wasm-unsafe-eval'`. A missing/stale resource does **not** throw in the UI: scanned pages go **blank white** (`ignoring XObject: Jbig2Error`), CJK text falls back or disappears, unmapped fonts render wrong, and CMYK colours shift. `tests/pdfjs-assets-manifest.json` pins the SHA-256 of **every** shipped file; `tests/pdfjs-wasm-assets.mjs` verifies the exact file set/hashes, compiles every `.wasm` over HTTP, and checks all four wiring sites; `tests/pdfjs-assets-mutation.mjs` proves each guard can fail.
- **Upgrading pdf.js**: copy `build/pdf.min.mjs` + `build/pdf.worker.min.mjs`, replace the five asset directories wholesale from the npm tarball, regenerate `tests/pdfjs-assets-manifest.json` (it records `version`/`build` plus every file hash), then run `node tests/pdfjs-wasm-assets.mjs` and `node tests/pdfjs-assets-mutation.mjs`. Never copy only the build files — that is exactly how the scanned-page white screen shipped.
- **`render-worker.js` must set `useWorkerFetch: true`.** pdf.js otherwise derives that default by reading `document.baseURI`, and our module worker has no `document`: `getDocument` throws `ReferenceError`, `open` fails, and the whole render thread is silently retired (everything falls back to main-thread rendering with no visible error). `tests/pdfjs-wasm-assets.mjs` guards this line.
- **渲染线程是「主线程显示车道 + worker 预取车道」两车道门面，且任何错误都不得让线程退出。** 2026-12 合并后，`render-lanes.js` 的 `PdfRenderLaneManager` 默认显示车道实例为 `render-main-host.js` 的 `MainThreadRenderHost`（主线程直接复用主线程已解析的 `pdfDoc`，不再转移/复制文档字节、不调用共享 `PDFPageProxy.cleanup()`；整页/临时画布计入 896MiB 账本，`doc._transport.canvasFactory` 临时包装并在关文档时恢复；`is_main_thread=true` 触发主线程安全像素上限）；预取车道仍是 `render-worker-host.js` 的独立 `PdfRenderWorkerHost`（看门狗 30s 渲染 / 20s 打开 / 3s 宽限、字节闸门、有界重启、内存账本都在它里面）。两者对阅读器暴露同一套门面 API。显示车道接可见页/占位/force/缩略图（`opts.lane==='thumb'` 或 `coalesce_key` 以 `thumb` 开头始终走显示车道并同步取消预取同页），预取车道只接预渲染与 measure；**显示车道有需求时预取暂停派发（不取消在途页）**，恢复后再次让路，预取只在空闲窗口派发。两车道各有独立的 available/崩溃窗口/文档代次/打开失败/账本：一个车道崩溃不得拒绝另一个车道的在途请求，首次崩溃不永久禁用（每车道 60s 内两次才禁用）。worker 内全局 `error`/`unhandledrejection` 只报告不退出；release 构建同样成立（不得依赖任何 dev-only 行为）。`tests/render-main-host.mjs` 覆盖主线程宿主的默认路由/画布账本/取消/缩略图；`tests/dual-render-arbiter.mjs`、`tests/dual-worker-crash-isolation.mjs`、`tests/dual-worker-pause-resume.mjs` 执行两车道守卫，各自的变异文件证明每条守卫可失败。
- **两车道的内存预算必须拆分，不能加倍。** 显示 896MiB canvas + 192MiB parsed（`MainThreadRenderHost` 主线程账本）、预取 128MiB + 64MiB（`PdfRenderWorkerHost` worker 账本），合计等于声明的全局 1GiB + 256MiB；worker 只接受更小的预算（clamp 到单 worker 常量），`memory_structure_report()` 通过 `inflight_memory_report()` 把两条车道各作一行并入总账。字节路径（无 loopback URL）不创建预取车道（`_vpSourceBytes` 只能 transfer 一次）。
- **Big PDFs must NOT cross the process boundary as one IPC payload.** Measured on a 192 MB / 442-page scan (release, `dev-tools/perf/`): moving 192 MB from Rust into the WebView via `tauri::ipc::Response` cost **5.1 s** — 66% of the ~8 s first-screen time, while Rust read+MD5 was only 1.75 s. pdf.js now opens via `getDocument({ url })` against a per-file loopback HTTP server (`src-tauri/src/pdf_stream.rs`, command `file_stream_start`), which streams full GET / 206 Range with a one-shot token and only serves the registered file. **pdf.js requires `http(s)://`** — `PDFFetchStream` asserts on the protocol, so a Tauri custom scheme will not work; CSP needs `http://127.0.0.1:*` in `connect-src`. The worker must receive the same URL (`_vpPdfUrl` → `render-worker-host` → `render-worker.js`); byte transfer stays as fallback, and `main_load_pdf_bytes` stays for fallback only. One server **per path** (`PDF_STREAM` HashMap) — a single global would kill background tabs' URLs on the next open. MD5 is no longer on the critical path: `file_hash_compute` runs in `spawn_blocking` and returns only 32 chars; it later fills `folder.fileMd5`, but the annotation cache id is **locked at open time** (`folder._annotations_cache_id`) or annotations would be saved under `md5_xxx` and loaded under `index_N`. `allowed_doc_path()` is mandatory on both new commands.
- **File read + MD5 fallback stays native.** `main_load_pdf_bytes()` (URL-path fallback) invokes `file_read_with_hash` → binary IPC then `file_hash_take`. The 45 MB JS MD5 took ~1.2 s; Rust `src-tauri/src/md5.rs` takes ~0.34 s. Word conversion prefers `office_convert_docx_to_pdf_path`; the old `..._bytes` command with `Array.from(uint8Array)` is fallback only (`_WORD_MAX_BYTES` guards that branch). Never make the native commands a correctness dependency: fall back to `fs.readFile` + `main_file_md5`. `tests/native-file-io.mjs` guards all of this; `tests/worker-source-bytes.mjs` guards the URL-first / bytes-fallback wiring.
- **Fixed open-path costs that are not about file size:** `_wait_panel_settled` used to wait for `transitionend` with a 400 ms hard floor — but the panel only animates `transform: translateY`, which **does not change layout width**, so the geometry is final from frame one. Floor is now 120 ms (transitionend still honored in case a layout animation is added later). `_ensure_render_host` + `ensure_document` are now kicked off **fire-and-forget at the start of `open()`** so the worker's parse overlaps the main-thread DOM build; `await`ing there would just make it serial again. `tests/open-perf-wiring.mjs` + `-mutation.mjs` guard both. The font-fallback probe and GPU probe must stay before the first render — they decide render path and DPR; deferring them would ship tofu glyphs or wrong resolution, so the obvious-looking "defer all probes past first paint" idea was rejected.
- **Fallback path only: pdf.js gets a copy; the render worker gets the original bytes.** With the loopback URL path active this is the fallback; if `file_stream_start` fails, all three `getDocument` sites in `main.js` pass `data.slice()` to pdf.js and attach the untouched original to the resulting doc via `main_attach_worker_source` (`_vpSourceBytes`, non-enumerable). `render-worker-host.js:_open_doc` transfers that original buffer (clearing the property **before** `postMessage`, so a second `ensure_document` can't re-transfer a detached buffer); only when it's missing or a partial view does it fall back to `getData()` + `new Uint8Array` + `set()`. This removes two full-size copies (45 MB scan ≈ 90 MB of transient allocations) per document open. Never hand pdf.js the buffer you intend to transfer — its own worker may detach it. `tests/worker-source-bytes.mjs` executes both halves against mocks; `tests/worker-source-bytes-mutation.mjs` proves each guard can fail.



## Uninstall Cleanup

> 早期文档写过 `--uninstall-cleanup` / `uninstall_cleanup_perform`，但当前仓库里**并不存在**
> 这段代码，`installer-hooks.nsh` 的 `NSIS_HOOK_PREUNINSTALL` 也是空的。以下才是现状。

- **旧 perMachine 残留清理是「一次 UAC + 提权自进程」**：`legacy_cleanup_run` IPC 用
  `ShellExecuteExW(runas)` 以 `--cleanup-legacy-install <报告路径>` 重新启动自己的 exe；
  提权子进程在 `app_init_run` 的**最顶部**（Tauri init / 单例插件之前）跑完清理就退出，
  结果写 JSON 报告文件，父进程 `WaitForSingleObject` 有界等待（5 分钟）后读回。
  前端传进去的只有随机报告路径——**注册表里的 `UninstallString` 绝不经 WebView 传递**，
  提权进程自己从注册表读、自己解析（只认绝对路径或 `MsiExec.exe`）。
- **清理规则按用户要求**：先判文件是否还在（`InstallLocation` 目录或卸载程序文件），
  **还在 → 运行它的卸载程序**（卸载器若没删自己的 HKLM 键再补删）；**只剩注册表 → 直接
  删 HKLM 子键**。检测与清理都只看 HKLM 的两个视图（64 位 + WOW6432Node），新版是
  currentUser 写在 HKCU，所以不会把自己算成残留。
- 前端横幅 `#legacyInstallHint` 上的 `#btnLegacyCleanup` 走 `legacy-install.js` 的
  `cleanup()`：确认框列出每一项及「将运行卸载程序 / 仅注册表将直接删除」，确认后才提权；
  UAC 取消、清理失败都保持横幅可见并把原因写回横幅，不静默吞掉。
  旧 NSIS 卸载器可能 `taskkill viewpdf.exe`，确认框里已告知应用可能被关闭。
- 执行型守卫在 `tests/legacy-install.mjs`（按钮/确认/取消/失败/重查 + Rust 源码契约），
  `legacy-install-mutation.mjs` 证明每条守卫都能变红。新增的 6 个 i18n 键必须进全部 9 个 locale。
