// filetype_elevated.rs —— 提权设置 PDF / Word 默认打开方式
//
// 与 legacy_cleanup 同一模式：IPC 命令用 ShellExecuteExW(runas) 启动**同一个 exe**，
// 带 --set-filetypes <报告路径> <资源目录>；提权子进程在 Tauri init / 单例插件之前
// 跑完注册表写入、写 JSON 报告后退出。主应用既不退出也不重启。
// 只传路径参数，绝不把来自 WebView 的命令字符串交给提权进程执行。

// 非 Windows 目标上本模块只是一组用于通过编译的桩（功能依赖 Windows 注册表与
// UAC 提权），因此「定义了但没人用 / 导入了但没使用」是预期状态。只在非 Windows
// 目标抑制这两个诊断，Windows 构建仍然保留全部检查。
#![cfg_attr(not(target_os = "windows"), allow(dead_code, unused_imports))]

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FiletypeReport {
    pub ok: bool,
    pub message: String,
}

const FLAG_ARG: &str = "--set-filetypes";

#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::path::Path;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_TIMEOUT};
    use windows::Win32::System::Threading::WaitForSingleObject;
    use windows::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
    use windows::Win32::UI::WindowsAndMessaging::SW_HIDE;

    // std::process::CommandExt::creation_flags 用；与 lib.rs 顶部常量同值
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    fn wide(s: &str) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        std::ffi::OsStr::new(s).encode_wide().chain(std::iter::once(0)).collect()
    }

    /// 提权启动同一个 exe（不重启主进程），等待其完成并读回报告。
    pub fn run_elevated(resource_dir: &Path) -> Result<FiletypeReport, String> {
        let report_path = std::env::temp_dir()
            .join(format!("viewpdf-filetype-{}.json", std::process::id()));
        let _ = std::fs::remove_file(&report_path);

        let exe = std::env::current_exe().map_err(|e| format!("找不到当前程序路径: {}", e))?;
        let exe_w = wide(&exe.to_string_lossy());
        let params = format!("{} \"{}\" \"{}\"", FLAG_ARG, report_path.display(), resource_dir.display());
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
                // ERROR_CANCELLED = 1223；HRESULT_FROM_WIN32 之后是 0x800704C7
                if code == 1223 || code == 0x800704C7u32 as i32 {
                    "UAC_CANCELLED".to_string()
                } else {
                    format!("提权失败({}): {}", code, e.message())
                }
            })?;
            if info.hProcess.0.is_null() {
                return Err("提权进程未返回句柄".to_string());
            }
            // 有界等待：注册表写入应在数秒内完成；1 分钟足够，不能让 IPC 永远挂着。
            let wait = WaitForSingleObject(HANDLE(info.hProcess.0), 60_000);
            let _ = CloseHandle(HANDLE(info.hProcess.0));
            if wait == WAIT_TIMEOUT {
                return Err("设置默认程序超时".to_string());
            }
        }

        let text = std::fs::read_to_string(&report_path)
            .map_err(|e| format!("读取设置结果失败: {}", e))?;
        let report: FiletypeReport = serde_json::from_str(&text)
            .map_err(|e| format!("解析设置结果失败: {}", e))?;
        let _ = std::fs::remove_file(&report_path);
        Ok(report)
    }

    /// 实际注册表写入（在提权子进程中调用）。
    pub fn set_associations(resource_dir: &Path) -> Result<(), String> {
        use std::os::windows::process::CommandExt;
        use std::process::Command;
        use winreg::RegKey;
        use winreg::enums::*;
        
        let pdf_icon = resource_dir.join("icons").join("pdf.ico").display().to_string();
        let word_icon = resource_dir.join("icons").join("word.ico").display().to_string();
        
        let exe_path = std::env::current_exe()
            .map_err(|e| format!("获取可执行文件路径失败: {}", e))?;
        let exe_path_str = exe_path.display().to_string();
        
        let app_id = "SECTL.ViewPDF";
        
        log::info!("开始设置文件关联");
        log::info!("可执行文件: {}", exe_path_str);
        log::info!("PDF 图标: {}", pdf_icon);
        log::info!("Word 图标: {}", word_icon);
        
        let hkcu = RegKey::predef(HKEY_CURRENT_USER);
        let classes_key = hkcu.create_subkey("Software\\Classes")
            .map_err(|e| format!("创建 Classes 键失败: {}", e))?.0;
        
        /// 在 HKCU\Software\Classes 下创建 ProgID，包含 DefaultIcon 和 shell/open/command
        fn filetype_create_progid(
            classes_key: &RegKey,
            prog_id: &str,
            icon_path: &str,
            exe_path: &str,
            friendly_name: &str,
        ) -> Result<(), String> {
            let (prog_key, _) = classes_key
                .create_subkey(prog_id)
                .map_err(|e| format!("创建 {} 键失败: {}", prog_id, e))?;
            
            prog_key
                .set_value("", &friendly_name)
                .map_err(|e| format!("设置 {} 友好名称失败: {}", prog_id, e))?;
            
            let (icon_key, _) = prog_key
                .create_subkey("DefaultIcon")
                .map_err(|e| format!("创建 {}\\DefaultIcon 键失败: {}", prog_id, e))?;
            icon_key
                .set_value("", &icon_path)
                .map_err(|e| format!("设置 {} 图标失败: {}", prog_id, e))?;
            
            let (command_key, _) = prog_key
                .create_subkey("shell\\open\\command")
                .map_err(|e| format!("创建 {}\\shell\\open\\command 键失败: {}", prog_id, e))?;
            let command = format!("\"{}\" \"%1\"", exe_path);
            command_key
                .set_value("", &command)
                .map_err(|e| format!("设置 {} 命令失败: {}", prog_id, e))?;
            
            log::info!("ProgID {} 设置完成", prog_id);
            Ok(())
        }
        
        filetype_create_progid(&classes_key, &format!("{}.pdf", app_id), &pdf_icon, &exe_path_str, "ViewPDF PDF Document")?;
        filetype_create_progid(&classes_key, &format!("{}.docx", app_id), &word_icon, &exe_path_str, "ViewPDF Word Document")?;
        filetype_create_progid(&classes_key, &format!("{}.doc", app_id), &word_icon, &exe_path_str, "ViewPDF Word 97-2003 Document")?;
        
        /// 在扩展名下注册关联，设置默认值使图标生效
        fn filetype_create_association(classes_key: &RegKey, ext: &str, prog_id: &str) -> Result<(), String> {
            let (ext_key, _) = classes_key
                .create_subkey(ext)
                .map_err(|e| format!("创建 {} 键失败: {}", ext, e))?;
            
            ext_key
                .set_value("", &prog_id)
                .map_err(|e| format!("设置 {} 默认值失败: {}", ext, e))?;
            
            let (openwith_key, _) = ext_key
                .create_subkey("OpenWithProgids")
                .map_err(|e| format!("创建 {}\\OpenWithProgids 键失败: {}", ext, e))?;
            
            openwith_key
                .set_value(prog_id, &"")
                .map_err(|e| format!("关联 {} 到 {} 失败: {}", ext, prog_id, e))?;
            
            log::info!("文件扩展名 {} 已关联到 {}", ext, prog_id);
            Ok(())
        }
        
        filetype_create_association(&classes_key, ".pdf", &format!("{}.pdf", app_id))?;
        filetype_create_association(&classes_key, ".docx", &format!("{}.docx", app_id))?;
        filetype_create_association(&classes_key, ".doc", &format!("{}.doc", app_id))?;
        
        /// 通过 UserChoice 设置扩展名的默认打开程序（可能需要管理员权限）
        fn filetype_update_default(hkcu: &RegKey, ext: &str, prog_id: &str) -> Result<(), String> {
            let user_choice_path = format!(
                "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\{}\\UserChoice",
                ext
            );
            
            let result = hkcu.create_subkey(&user_choice_path);
            
            match result {
                Ok((user_choice_key, _)) => {
                    match user_choice_key.set_value("ProgId", &prog_id) {
                        Ok(_) => {
                            log::info!("成功设置 {} 为 {} 的默认程序", prog_id, ext);
                            Ok(())
                        }
                        Err(e) => {
                            log::warn!("设置 UserChoice 失败（可能需要管理员权限）: {}", e);
                            Err(format!("设置默认程序失败，请手动在系统设置中设置: {}", e))
                        }
                    }
                }
                Err(e) => {
                    log::warn!("创建 UserChoice 键失败: {}", e);
                    Err(format!("无法设置默认程序，请手动在系统设置中设置: {}", e))
                }
            }
        }
        
        let mut errors = Vec::new();
        
        if let Err(e) = filetype_update_default(&hkcu, ".pdf", &format!("{}.pdf", app_id)) {
            errors.push(e);
        }
        
        if let Err(e) = filetype_update_default(&hkcu, ".docx", &format!("{}.docx", app_id)) {
            errors.push(e);
        }
        
        if let Err(e) = filetype_update_default(&hkcu, ".doc", &format!("{}.doc", app_id)) {
            errors.push(e);
        }
        
        let ps_script = r#"
            $code = @'
            [DllImport("shell32.dll")]
            public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);
    '@
            Add-Type -MemberDefinition $code -Name Shell -Namespace WinAPI
            [WinAPI.Shell]::SHChangeNotify(0x8000000, 0x1000, [IntPtr]::Zero, [IntPtr]::Zero)
            Write-Host "图标缓存已刷新"
        "#;
        
        let output = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .map_err(|e| format!("刷新图标缓存失败: {}", e))?;
        
        if !output.status.success() {
            log::warn!("刷新图标缓存失败");
        }
        
        if errors.is_empty() {
            log::info!("文件关联设置完成，已设置为默认程序");
            Ok(())
        } else {
            let error_msg = errors.join("\n");
            log::warn!("部分设置失败:\n{}", error_msg);
            Err(error_msg)
        }
    }

    /// 提权子进程入口：在 app_init_run 最顶部调用，处理完就退出。
    pub fn maybe_run_arg() {
        let args: Vec<String> = std::env::args().collect();
        if args.get(1).map(String::as_str) != Some(FLAG_ARG) { return; }
        let Some(report_path) = args.get(2) else {
            eprintln!("{} 缺少报告文件路径", FLAG_ARG);
            std::process::exit(2);
        };
        let Some(resource_dir) = args.get(3) else {
            eprintln!("{} 缺少资源目录", FLAG_ARG);
            std::process::exit(2);
        };
        let mut report = FiletypeReport::default();
        match set_associations(Path::new(resource_dir)) {
            Ok(()) => { report.ok = true; report.message = String::new(); }
            Err(e) => { report.message = e; }
        }
        if let Ok(json) = serde_json::to_string(&report) {
            let _ = std::fs::write(report_path, json);
        }
        std::process::exit(0);
    }
}

#[cfg(not(target_os = "windows"))]
mod imp {
    use super::*;
    use std::path::Path;

    pub fn run_elevated(_resource_dir: &Path) -> Result<FiletypeReport, String> {
        Err("此功能仅支持 Windows".to_string())
    }
    pub fn maybe_run_arg() {}
}

pub use imp::{maybe_run_arg, run_elevated};
