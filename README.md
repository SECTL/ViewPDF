<div align="center">
    <img src="https://github.com/SECTL/ViewPDF/blob/main/src-tauri/icons/Square1024x1024Logo.png" width=15%>
    <h1>ViewPDF</h1>
    <p>基于 <strong>Tauri v2</strong> 构建的桌面演示批注应用，适用于教学、会议、产品展示等多种场景。</p>
    <p>无需 Node.js 构建前端 — 原生 ES Module 直接加载，零 bundler 依赖。</p>
    <p>此项目目前进入维护状态，暂时不添加新功能，计划状态维持到2027年6月</p>
    <p>（开发者目前高三开发时间减少）</p>
    <p>画饼：预计在明年6月后迎来架构调整，以优化批注与使用体验</p>
</div>

<p align="center">
    <img src="https://img.shields.io/badge/version-0.6.1-blue.svg" alt="版本">
    <img src="https://img.shields.io/badge/Tauri-2-ffc131.svg" alt="Tauri v2">
    <img src="https://img.shields.io/badge/license-Apache--2.0-green.svg" alt="许可证">
</p>

## 功能概览

| 类别 | 功能 |
|------|------|
| 🖼 **图片** | 导入本地图片，支持旋转与删除 |
| 📄 **文档** | 基于 PDF.js（随包内置 6.5.438）渲染 PDF；通过 PowerShell COM 自动将 Word 文档（支持 Office/WPS/LibreOffice）转换为 PDF；支持系统文件关联直接打开 |
| ✏️ **批注** | 移动、批注、橡皮擦三种模式；支持压感笔锋与贝塞尔曲线平滑；可自定义颜色与粗细 |
| ↩️ **撤销** | 采用 Command 模式实现撤销与重做，上限 50 步，超限自动合并快照以控制内存 |
| 🔄 **更新** | 检查更新、后台静默下载、应用内安装；支持正式版/预发布通道切换 |
| 🌐 **国际化** | 支持简体中文、繁体中文、英文、德语、西班牙语、法语、日语、韩语、俄语共九种界面语言 |
| ⚙️ **设置** | 统一管理画布、画笔、信号源、文件关联、缓存与日志；支持设置导入导出为 JSON 文件 |


## 技术栈

| 层级 | 技术 |
|------|------|
| **前端** | Vanilla HTML5 + CSS3 + JavaScript (ES Module) — 无 bundler、无 Node.js 构建 |
| **后端** | Rust |
| **桌面框架** | Tauri v2 |
| **PDF 渲染** | PDF.js |
| **Word 转换** | PowerShell COM 互操作 (Office/WPS/LibreOffice) |
| **日志** | simplelog |

> 项目无需 `npm` / `package.json`，前端直接以 ES Module 方式加载。

## 安装

从 [Releases](https://github.com/SECTL/ViewPDF/releases) 下载最新安装包（支持 MSI 和 NSIS 安装器），运行即用。

### 系统要求

- **操作系统**：Windows 10 或更高版本、Linux（x86_64）
- **运行时**：WebView2（[下载地址](https://developer.microsoft.com/en-us/microsoft-edge/webview2/#download-section)）

### 硬件要求

- **摄像头**：用于展台功能（可选）
- **内存**：建议 4GB 以上
- **存储**：约 100MB（含运行时）

### 可选依赖

- **Microsoft Office** / **WPS Office** / **LibreOffice**：用于 Word 文档转换

## 开发

### 环境要求

- **Rust** 稳定版（[安装](https://rustup.rs/)）
- **Tauri CLI**：`cargo install tauri-cli --locked`

### 构建与运行

```bash
# 开发模式
cargo tauri dev

# 生产构建
cargo tauri build
```

CI 自动构建：推送 `v*` 标签触发，手动也可在 Actions 页面触发。

## 开源许可

本项目采用Apache-2.0 license开源许可证，详见 [LICENSE](LICENSE) 文件。使用本仓库代码构建的应用也必须开源。

## 致谢

### 核心框架

- [Tauri](https://tauri.app/) — 构建更安全、更轻量的桌面应用
- [Tokio](https://tokio.rs/) — Rust 异步运行时

### 前端库

- [PDF.js](https://mozilla.github.io/pdf.js/) — Mozilla 的 PDF 渲染库（随包内置 6.5.438）

### 图标

- [Fluent System Icons](https://github.com/microsoft/fluentui-system-icons) — MIT，© 2020 Microsoft Corporation。用于阅读器工具栏的「全屏 / 退出全屏」与「移动」光标造型图标（`Full Screen Maximize`、`Full Screen Minimize`、`Cursor`，均为 24 filled）。路径数据逐字照搬，仅将 `fill="#212121"` 改为 `fill="currentColor"` 以跟随主题；光标图标额外保留白色填充 + 黑色描边。

### Rust 库

- [serde](https://serde.rs/) / [serde_json](https://serde.rs/) — 序列化框架
- [tokio](https://tokio.rs/) / [futures](https://docs.rs/futures) — 异步运行时与工具
- [reqwest](https://github.com/seanmonstar/reqwest) / [url](https://docs.rs/url) — HTTP 客户端与 URL 解析
- [chrono](https://github.com/chronotope/chrono) — 日期时间库
- [winreg](https://github.com/gentoo90/winreg-rs) / [windows](https://github.com/microsoft/windows-rs) — Windows 注册表与 Win32 API（文件关联、零拷贝发送）
- [sysinfo](https://github.com/GuillaumeGomez/sysinfo) / [uuid](https://github.com/uuid-rs/uuid) / [once_cell](https://github.com/matklad/once_cell) / [dirs](https://github.com/dirs-dev/dirs-rs) — 系统信息、标识与全局状态
- [simplelog](https://github.com/dermesser/simplelog) — 日志记录
### Tauri 插件

- [tauri-plugin-opener](https://github.com/tauri-apps/plugins-workspace) — 文件打开
- [tauri-plugin-fs](https://github.com/tauri-apps/plugins-workspace) — 文件系统
- [tauri-plugin-dialog](https://github.com/tauri-apps/plugins-workspace) — 对话框
- [tauri-plugin-single-instance](https://github.com/tauri-apps/plugins-workspace) — 单实例
- [tauri-plugin-updater](https://github.com/tauri-apps/plugins-workspace) — 应用内更新

感谢所有开源社区的贡献！
