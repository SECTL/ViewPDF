// legacy_cleanup.rs —— 旧 perMachine 安装残留的检测与清理
//
// 检测：HKLM 卸载表（64 位 + WOW6432Node 32 位）里 DisplayName 含
//       viewpdf 的子项。ViewStage 是另一个产品，不算本应用残留。
//       新版是 currentUser，卸载项在 HKCU，
//       所以只查 HKLM 不会把自己算成残留（与 lib.rs 里的检测口径一致）。
//
// 清理规则（按用户要求）：
//   - 安装目录/卸载程序已不存在（纯注册表残留）→ 直接删 HKLM 子键
//   - 文件还在 → 运行该子项的 UninstallString，交给旧版卸载器自己清理
//
// 全程只弹一次 UAC：IPC 命令用 ShellExecuteExW(runas) 重新启动自己的 exe，
// 提权子进程在 Tauri init 之前处理 --cleanup-legacy-install 并退出。
// 前端传进来的只有报告文件路径；注册表值只在这个模块内部读，绝不把
// UninstallString 字符串从 WebView 传进来执行。

// 非 Windows 目标上本模块只是一组用于通过编译的桩（功能依赖 Windows 注册表与
// UAC 提权），因此「定义了但没人用」是预期状态。只在非 Windows 目标抑制该诊断，
// Windows 构建仍然保留全部 dead_code 检查。
#![cfg_attr(not(target_os = "windows"), allow(dead_code))]

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct LegacyEntry {
    /// 完整的 HKLM 注册表路径，例如 HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\ViewPDF
    pub key_path: String,
    pub display_name: String,
    pub display_version: String,
    pub install_location: String,
    pub uninstall_string: String,
    /// 安装目录或卸载程序是否还真实存在
    pub has_files: bool,
}

#[derive(Debug, Default, Serialize, serde::Deserialize)]
pub struct CleanupReport {
    pub removed: Vec<String>,
    pub uninstalled: Vec<String>,
    pub failed: Vec<String>,
}

const ROOTS: [&str; 2] = [
    "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
];
const FLAG_ARG: &str = "--cleanup-legacy-install";

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::path::{Path, PathBuf};
    use winreg::enums::{HKEY_LOCAL_MACHINE, KEY_READ, KEY_WRITE};
    use winreg::RegKey;

    fn is_legacy(name: &str) -> bool {
        let lower = name.to_ascii_lowercase();
        // 只认 ViewPDF：ViewStage 是另一个产品，把它当残留会去运行别人的卸载程序
        lower.contains("viewpdf")
    }

    /// 卸载表里常见写法会把路径用引号包起来；读 InstallLocation 时统一去掉。
    fn unquote(s: &str) -> String {
        let s = s.trim();
        if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
            s[1..s.len() - 1].trim().to_string()
        } else {
            s.to_string()
        }
    }

    /// 把 UninstallString 拆成「exe + 参数」。只允许绝对路径，或者已知的
    /// MsiExec.exe（走 PATH）—— 不接受从注册表里拿任意裸命令名去执行。
    fn parse_uninstall_command(raw: &str) -> Option<(PathBuf, Vec<String>)> {
        let s = raw.trim();
        if s.is_empty() { return None; }
        let (exe, rest) = if s.starts_with('"') {
            let end = s[1..].find('"')? + 1;
            (&s[1..end], &s[end + 1..])
        } else {
            let mut it = s.splitn(2, char::is_whitespace);
            let exe = it.next()?;
            (exe, it.next().unwrap_or(""))
        };
        let path = PathBuf::from(exe);
        let allowed = if path.is_absolute() {
            true
        } else {
            path.file_name()
                .map(|n| n.to_string_lossy().eq_ignore_ascii_case("msiexec.exe"))
                .unwrap_or(false)
        };
        if !allowed { return None; }
        let args = rest.split_whitespace().map(str::to_string).collect();
        Some((path, args))
    }

    /// InstallLocation 指向的目录，或从 UninstallString 还原出的卸载程序路径。
    fn files_exist(install_location: &str, uninstall_string: &str) -> bool {
        let loc = unquote(install_location);
        if !loc.is_empty() && Path::new(&loc).exists() {
            return true;
        }
        parse_uninstall_command(uninstall_string)
            .map(|(p, _)| p.exists())
            .unwrap_or(false)
    }

    pub fn list_entries() -> Vec<LegacyEntry> {
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let mut out = Vec::new();
        for root in ROOTS {
            let Ok(uninstall) = hklm.open_subkey_with_flags(root, KEY_READ) else { continue; };
            for key in uninstall.enum_keys().filter_map(|k| k.ok()) {
                let Ok(sub) = uninstall.open_subkey_with_flags(&key, KEY_READ) else { continue; };
                let name: String = sub.get_value("DisplayName").unwrap_or_default();
                if !is_legacy(&name) { continue; }
                let version: String = sub.get_value("DisplayVersion").unwrap_or_default();
                let location: String = sub.get_value("InstallLocation").unwrap_or_default();
                let uninstall_string: String = sub.get_value("UninstallString").unwrap_or_default();
                out.push(LegacyEntry {
                    key_path: format!("HKLM\\{}\\{}", root, key),
                    display_name: name,
                    display_version: version,
                    has_files: files_exist(&location, &uninstall_string),
                    install_location: location,
                    uninstall_string,
                });
            }
        }
        out
    }

    /// 某条 HKLM 子键是否还在（卸载器可能已经自己删掉了）。
    fn entry_still_exists(key_path: &str) -> bool {
        let prefix = "HKLM\\";
        let rest = key_path.strip_prefix(prefix).unwrap_or(key_path);
        let mut parts = rest.splitn(2, '\\');
        let root = parts.next().unwrap_or("");
        let key = parts.next().unwrap_or("");
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let Ok(parent) = hklm.open_subkey_with_flags(root, KEY_READ) else { return false; };
        parent.open_subkey_with_flags(key, KEY_READ).is_ok()
    }

    fn delete_entry(key_path: &str) -> Result<(), String> {
        let rest = key_path.strip_prefix("HKLM\\").unwrap_or(key_path);
        let mut parts = rest.splitn(2, '\\');
        let root = parts.next().unwrap_or("");
        let key = parts.next().ok_or_else(|| "注册表路径格式错误".to_string())?;
        let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
        let parent = hklm.open_subkey_with_flags(root, KEY_WRITE)
            .map_err(|e| format!("打开 HKLM 卸载表失败: {}", e))?;
        parent.delete_subkey(key).map_err(|e| format!("删除注册表项失败: {}", e))
    }

    pub fn run_cleanup(report: &mut CleanupReport) {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x08000000;

        // 先快照：卸载器可能删掉自己的注册表项，边遍历边改会漏。
        for e in list_entries() {
            if e.has_files {
                let Some((exe, args)) = parse_uninstall_command(&e.uninstall_string) else {
                    report.failed.push(format!("{}: 无法解析卸载程序 '{}'", e.key_path, e.uninstall_string));
                    continue;
                };
                match std::process::Command::new(&exe)
                    .args(&args)
                    .creation_flags(CREATE_NO_WINDOW)
                    .status()
                {
                    Ok(st) if st.success() => {
                        // 卸载器自己没删注册表项时补一刀（仍是纯 HKLM 残留）。
                        if entry_still_exists(&e.key_path) {
                            if let Err(msg) = delete_entry(&e.key_path) {
                                report.failed.push(format!("{}: {}", e.key_path, msg));
                            }
                        }
                        report.uninstalled.push(e.key_path);
                    }
                    Ok(st) => report.failed.push(format!("{}: 卸载程序退出码 {}", e.key_path, st)),
                    Err(err) => report.failed.push(format!("{}: 启动卸载程序失败 {}", e.key_path, err)),
                }
            } else {
                match delete_entry(&e.key_path) {
                    Ok(_) => report.removed.push(e.key_path),
                    Err(msg) => report.failed.push(format!("{}: {}", e.key_path, msg)),
                }
            }
        }
    }

    /// 提权启动自己，在 Tauri init 之前做清理，并通过报告文件把结果带回来。
    /// 只传报告路径这个参数给提权进程 —— 没有任何来自 WebView 的命令字符串。
    pub fn run_elevated(report_path: &Path) -> Result<CleanupReport, String> {
        use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT};
        use windows::Win32::System::Threading::WaitForSingleObject;
        use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;
        use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
        use windows::core::PCWSTR;

        fn wide(s: &str) -> Vec<u16> {
            use std::os::windows::ffi::OsStrExt;
            std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
        }

        let exe = std::env::current_exe().map_err(|e| format!("找不到当前程序路径: {}", e))?;
        let exe_w = wide(&exe.to_string_lossy());
        let params = format!("{} \"{}\"", FLAG_ARG, report_path.display());
        let params_w = wide(&params);
        let verb_w = wide("runas");

        unsafe {
            let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
            info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
            info.fMask = SEE_MASK_NOCLOSEPROCESS;
            info.lpVerb = PCWSTR(verb_w.as_ptr());
            info.lpFile = PCWSTR(exe_w.as_ptr());
            info.lpParameters = PCWSTR(params_w.as_ptr());
            info.nShow = SW_HIDE.0;
            ShellExecuteExW(&mut info).map_err(|e| {
                let code = e.code().0;
                // ERROR_CANCELLED = 1223，HRESULT_FROM_WIN32 之后是 0x800704C7
                if code == 1223 || code == 0x800704C7u32 as i32 {
                    "UAC_CANCELLED".to_string()
                } else {
                    format!("提权失败({}): {}", code, e.message())
                }
            })?;
            if info.hProcess.0.is_null() {
                return Err("提权进程未返回句柄".to_string());
            }
            // 有界等待：旧卸载器若停在某个确认框上，IPC 不能永远挂着。
            // 5 分钟足够人工点完卸载；超时就按失败返回，重启后再检测。
            let wait = WaitForSingleObject(HANDLE(info.hProcess.0), 300_000);
            let _ = CloseHandle(HANDLE(info.hProcess.0));
            if wait == WAIT_TIMEOUT {
                return Err("清理超时（旧卸载程序未在 5 分钟内退出）".to_string());
            }
        }

        let text = std::fs::read_to_string(report_path)
            .map_err(|e| format!("读取清理结果失败: {}", e))?;
        serde_json::from_str::<CleanupReport>(&text)
            .map_err(|e| format!("解析清理结果失败: {}", e))
    }

    pub fn maybe_run_arg() {
        let args: Vec<String> = std::env::args().collect();
        if args.get(1).map(String::as_str) != Some(FLAG_ARG) { return; }
        let Some(path) = args.get(2) else {
            eprintln!("{} 缺少报告文件路径", FLAG_ARG);
            std::process::exit(2);
        };
        let mut report = CleanupReport::default();
        run_cleanup(&mut report);
        if let Ok(json) = serde_json::to_string(&report) {
            let _ = std::fs::write(path, json);
        }
        std::process::exit(0);
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;
    use std::path::Path;

    pub fn list_entries() -> Vec<LegacyEntry> { Vec::new() }
    pub fn run_cleanup(_report: &mut CleanupReport) {}
    pub fn run_elevated(_report_path: &Path) -> Result<CleanupReport, String> {
        Ok(CleanupReport::default())
    }
    pub fn maybe_run_arg() {}
}

pub use imp::{list_entries, maybe_run_arg, run_elevated};
