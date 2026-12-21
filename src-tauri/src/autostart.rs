//! Explicit, per-user login startup registration. Never called automatically at launch.
//! Windows owns startup approval; we inspect its override but never rewrite it.

use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::Manager;

const LINK_NAME: &str = "Atsumi.Autostart.lnk";
const OWNER_DESCRIPTION: &str = "Atsumi login startup [local.atsumi.next.autostart.v1]";
// A stable UI-startup scenario, separate from the old unqualified launch trace.
// This selects a Windows ALPF bucket; it does not disable caching or prefetch.
const RELEASE_PREFETCH_ARGUMENT: &str = "/prefetch:1";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LaunchMode {
    Development,
    Installed,
    #[cfg_attr(windows, allow(dead_code))]
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutostartStatus {
    pub supported: bool,
    /// An owned registration exists. Windows can independently suppress it.
    pub enabled: bool,
    pub launch_mode: LaunchMode,
    pub needs_repair: bool,
    pub disabled_by_windows: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LaunchSpec {
    executable: PathBuf,
    arguments: String,
    working_directory: PathBuf,
    hidden: bool,
}

fn require_main(window: &tauri::Webview) -> Result<(), String> {
    let url = window
        .url()
        .map_err(|_| "앱 창의 주소를 확인하지 못했습니다.")?;
    if !crate::frontend_origin::trusted_main(
        window.label(),
        &url,
        cfg!(debug_assertions),
        window.app_handle().config().build.dev_url.as_ref(),
    ) {
        return Err("자동 실행 설정은 Atsumi 기본 창에서만 변경할 수 있습니다.".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn autostart_status_get(window: tauri::Webview) -> Result<AutostartStatus, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(|| platform::run(None))
        .await
        .map_err(|_| "자동 실행 상태 확인 작업을 완료하지 못했습니다.".to_string())?
}

#[tauri::command]
pub async fn autostart_enabled_set(
    window: tauri::Webview,
    enabled: bool,
) -> Result<AutostartStatus, String> {
    require_main(&window)?;
    tauri::async_runtime::spawn_blocking(move || platform::run(Some(enabled)))
        .await
        .map_err(|_| "자동 실행 설정 작업을 완료하지 못했습니다.".to_string())?
}

/// Quote an argument for Windows' argv rules; no shell expression is constructed.
fn quote_argument(value: &str) -> String {
    let mut result = String::from("\"");
    let mut slashes = 0;
    for character in value.chars() {
        if character == '\\' {
            slashes += 1;
            continue;
        }
        if character == '"' {
            result.extend(std::iter::repeat_n('\\', slashes * 2 + 1));
        } else {
            result.extend(std::iter::repeat_n('\\', slashes));
        }
        slashes = 0;
        result.push(character);
    }
    result.extend(std::iter::repeat_n('\\', slashes * 2));
    result.push('"');
    result
}

fn launch_spec(
    mode: LaunchMode,
    executable: &Path,
    workspace: &Path,
    system_directory: &Path,
) -> Result<LaunchSpec, String> {
    match mode {
        LaunchMode::Development => {
            // The compile-time workspace is intentional: a relocated debug binary must
            // not discover and launch some other checkout through its ancestors.
            let launcher = workspace.join("tools/start_debug_app_hidden.ps1");
            let powershell = system_directory.join("WindowsPowerShell/v1.0/powershell.exe");
            if !workspace.is_absolute() || !launcher.is_file() || !powershell.is_file() {
                return Err(
                    "현재 개발 앱의 실행 스크립트 또는 Windows PowerShell을 찾지 못했습니다."
                        .into(),
                );
            }
            let launcher_text = launcher
                .to_str()
                .ok_or("개발 앱 실행 경로를 올바른 문자로 변환하지 못했습니다.")?;
            Ok(LaunchSpec {
                executable: powershell,
                arguments: format!(
                    "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File {}",
                    quote_argument(launcher_text)
                ),
                working_directory: workspace.to_path_buf(),
                hidden: true,
            })
        }
        LaunchMode::Installed => {
            if !executable.is_absolute() || !executable.is_file() {
                return Err("현재 설치 앱의 실행 파일을 찾지 못했습니다.".into());
            }
            let directory = executable
                .parent()
                .ok_or("앱 설치 경로를 찾지 못했습니다.")?;
            Ok(LaunchSpec {
                executable: executable.to_path_buf(),
                arguments: RELEASE_PREFETCH_ARGUMENT.into(),
                working_directory: directory.to_path_buf(),
                hidden: false,
            })
        }
        LaunchMode::Unsupported => Err("자동 실행은 Windows에서 지원합니다.".into()),
    }
}

/// StartupApproved is an OS implementation detail, not an app-owned setting.
/// Accept only recognized enabled records; unknown/malformed data is a warning.
fn approval_blocks_startup(value: Option<&[u8]>) -> bool {
    let Some(value) = value else { return false };
    value.len() != 12 || !matches!(u32::from_le_bytes(value[..4].try_into().unwrap()), 2 | 6)
}

#[cfg(windows)]
fn mobile_launch(node: PathBuf, manager: PathBuf) -> Result<LaunchSpec, String> {
    Ok(LaunchSpec {
        executable: node,
        arguments: format!("{} start", quote_argument(manager.to_str().ok_or("보관함 경로 오류")?)),
        working_directory: manager.parent().ok_or("보관함 폴더 오류")?.to_owned(),
        hidden: true,
    })
}

pub(crate) fn mobile_registration(
    change: Option<bool>, node: PathBuf, manager: PathBuf,
) -> Result<AutostartStatus, String> {
    #[cfg(windows)]
    {
        let spec = mobile_launch(node, manager)?;
        platform::run_for(change, Some(spec))
    }
    #[cfg(not(windows))]
    { let _ = (node, manager); platform::run(change) }
}

#[cfg(not(windows))]
mod platform {
    use super::*;

    pub(super) fn run(change: Option<bool>) -> Result<AutostartStatus, String> {
        if change.is_some() {
            return Err("자동 실행은 Windows에서 지원합니다.".into());
        }
        Ok(AutostartStatus {
            supported: false,
            enabled: false,
            launch_mode: LaunchMode::Unsupported,
            needs_repair: false,
            disabled_by_windows: false,
        })
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use serde::Deserialize;
    use sha2::{Digest, Sha256};
    use std::{fmt::Write as _, fs, os::windows::ffi::OsStringExt, sync::Mutex};
    use windows::{
        core::{Interface, HSTRING},
        Win32::{
            Foundation::{ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_PATH_NOT_FOUND},
            Storage::FileSystem::{MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH},
            System::{
                Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
                    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, STGM_READ,
                },
                Registry::{
                    RegGetValueW, HKEY_CURRENT_USER, REG_BINARY, REG_VALUE_TYPE, RRF_RT_ANY,
                },
                SystemInformation::GetSystemDirectoryW,
            },
            UI::{
                Shell::{
                    FOLDERID_Startup, IShellLinkW, SHGetKnownFolderPath, ShellLink,
                    KF_FLAG_DONT_VERIFY, SLGP_RAWPATH,
                },
                WindowsAndMessaging::{SW_SHOWMINNOACTIVE, SW_SHOWNORMAL},
            },
        },
    };

    static REGISTRATION_LOCK: Mutex<()> = Mutex::new(());

    fn native_error(context: &str, error: impl std::fmt::Display) -> String {
        format!("{context}: {error}")
    }

    // spawn_blocking workers can already be MTA. A short-lived dedicated STA avoids
    // RPC_E_CHANGED_MODE and ensures all ShellLink objects die before CoUninitialize.
    pub(super) fn run(change: Option<bool>) -> Result<AutostartStatus, String> {
        run_for(change, None)
    }

    pub(super) fn run_for(change: Option<bool>, mobile: Option<LaunchSpec>) -> Result<AutostartStatus, String> {
        std::thread::spawn(move || {
            let _lock = REGISTRATION_LOCK
                .lock()
                .map_err(|_| "자동 실행 설정 잠금을 획득하지 못했습니다.".to_string())?;
            with_com(|| {
                let link_name = if mobile.is_some() { "Atsumi.MobileLibrary.lnk" } else { LINK_NAME };
                let link_path = startup_directory()?.join(link_name);
                let mode = if cfg!(debug_assertions) {
                    LaunchMode::Development
                } else {
                    LaunchMode::Installed
                };
                let guard_root = std::env::var_os("USERPROFILE")
                    .map(PathBuf::from)
                    .map(|home| home.join(".bgdesk").join("startup-guard"));
                // Failure to find a moved/deleted launch target must not block OFF.
                let expected = mobile.map_or_else(|| expected_launch(mode), Ok);
                // A fallible approval read must precede ON, otherwise a successful
                // registration could be reported as failed. OFF never needs it.
                let blocked = match change {
                    Some(false) => false,
                    Some(true) => windows_disabled(link_name)?,
                    None if read_registration_with_guard(&link_path)?.is_some() => windows_disabled(link_name)?,
                    None => false,
                };
                if let Some(enabled) = change {
                    set_registration_with_guard(
                        &link_path,
                        enabled,
                        expected.as_ref(),
                        guard_root.as_deref(),
                    )?;
                }
                registration_status(&link_path, mode, expected.as_ref(), blocked)
            })
        })
        .join()
        .map_err(|_| "Windows 자동 실행 작업이 중단되었습니다.".to_string())?
    }

    fn with_com<T>(operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) {
                unsafe { CoUninitialize() };
            }
        }
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) }
            .ok()
            .map_err(|error| {
                native_error("Windows 시작 바로가기를 초기화하지 못했습니다", error)
            })?;
        let _apartment = Apartment;
        operation()
    }

    fn expected_launch(mode: LaunchMode) -> Result<LaunchSpec, String> {
        let executable = std::env::current_exe()
            .map_err(|error| native_error("현재 앱 경로를 확인하지 못했습니다", error))?;
        let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .ok_or("현재 개발 작업 폴더를 확인하지 못했습니다.")?;
        let system_directory = if mode == LaunchMode::Development {
            let mut buffer = vec![0u16; 32_768];
            let length = unsafe { GetSystemDirectoryW(Some(&mut buffer)) } as usize;
            if length == 0 || length >= buffer.len() {
                return Err("Windows 시스템 폴더를 확인하지 못했습니다.".into());
            }
            PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length]))
        } else {
            PathBuf::new()
        };
        launch_spec(mode, &executable, workspace, &system_directory)
    }

    fn startup_directory() -> Result<PathBuf, String> {
        let raw = unsafe { SHGetKnownFolderPath(&FOLDERID_Startup, KF_FLAG_DONT_VERIFY, None) }
            .map_err(|error| native_error("사용자 시작 프로그램 폴더를 찾지 못했습니다", error))?;
        let result = unsafe { raw.to_string() }
            .map(PathBuf::from)
            .map_err(|error| native_error("시작 프로그램 폴더 경로를 읽지 못했습니다", error));
        unsafe { CoTaskMemFree(Some(raw.0.cast())) };
        result
    }

    fn windows_disabled(link_name: &str) -> Result<bool, String> {
        let key = HSTRING::from(
            "Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder",
        );
        let mut value = [0u8; 64];
        let mut length = value.len() as u32;
        let mut kind = REG_VALUE_TYPE::default();
        let result = unsafe {
            RegGetValueW(
                HKEY_CURRENT_USER,
                &key,
                &HSTRING::from(link_name),
                RRF_RT_ANY,
                Some(&mut kind),
                Some(value.as_mut_ptr().cast()),
                Some(&mut length),
            )
        };
        if result == ERROR_FILE_NOT_FOUND || result == ERROR_PATH_NOT_FOUND {
            return Ok(false);
        }
        if result == ERROR_MORE_DATA {
            return Ok(true);
        }
        result.ok().map_err(|error| {
            native_error(
                "Windows 시작 프로그램 허용 상태를 확인하지 못했습니다",
                error,
            )
        })?;
        Ok(kind != REG_BINARY || approval_blocks_startup(Some(&value[..length as usize])))
    }

    fn create_link() -> Result<IShellLinkW, String> {
        unsafe { CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER) }
            .map_err(|error| native_error("Windows 시작 바로가기를 만들지 못했습니다", error))
    }

    fn wide_path(path: &Path) -> HSTRING {
        HSTRING::from(path.as_os_str())
    }

    fn read_text(
        read: impl FnOnce(&mut [u16]) -> windows::core::Result<()>,
    ) -> Result<String, String> {
        let mut buffer = vec![0u16; 32_768];
        read(&mut buffer)
            .map_err(|error| native_error("시작 바로가기 정보를 읽지 못했습니다", error))?;
        let length = buffer
            .iter()
            .position(|value| *value == 0)
            .ok_or("시작 바로가기 정보가 너무 깁니다.")?;
        String::from_utf16(&buffer[..length])
            .map_err(|_| "시작 바로가기 경로를 올바른 문자로 읽지 못했습니다.".into())
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct StartupGuardManifest {
        #[serde(default)]
        entries: Vec<StartupGuardEntry>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct StartupGuardEntry {
        id: String,
        name: String,
        kind: String,
        original_shortcut: Option<String>,
        expected_hash: Option<String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct StartupGuardBinding {
        original_shortcut: PathBuf,
        prepared_shortcut: PathBuf,
        expected_hash: String,
        inner_spec: LaunchSpec,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    enum RegisteredLink {
        Direct(LaunchSpec),
        Guarded(StartupGuardBinding),
    }

    impl RegisteredLink {
        fn into_spec(self) -> LaunchSpec {
            match self {
                Self::Direct(spec) => spec,
                Self::Guarded(binding) => binding.inner_spec,
            }
        }
    }

    fn read_raw_link(path: &Path) -> Result<Option<(String, LaunchSpec)>, String> {
        match fs::symlink_metadata(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(native_error("시작 바로가기를 확인하지 못했습니다", error)),
            Ok(metadata) if !metadata.file_type().is_file() => {
                return Err("같은 이름의 다른 시작 항목이 있어 변경하지 않았습니다.".into());
            }
            Ok(_) => {}
        }
        let link = create_link()?;
        let file: IPersistFile = link
            .cast()
            .map_err(|error| native_error("시작 바로가기를 열지 못했습니다", error))?;
        unsafe { file.Load(&wide_path(path), STGM_READ) }.map_err(|error| {
            native_error("기존 시작 바로가기를 읽지 못해 변경하지 않았습니다", error)
        })?;
        let description = read_text(|buffer| unsafe { link.GetDescription(buffer) })?;
        let executable = read_text(|buffer| unsafe {
            link.GetPath(buffer, std::ptr::null_mut(), SLGP_RAWPATH.0 as u32)
        })?;
        let arguments = read_text(|buffer| unsafe { link.GetArguments(buffer) })?;
        let directory = read_text(|buffer| unsafe { link.GetWorkingDirectory(buffer) })?;
        let hidden = unsafe { link.GetShowCmd() }
            .map_err(|error| native_error("시작 바로가기 표시 상태를 읽지 못했습니다", error))?
            == SW_SHOWMINNOACTIVE;
        Ok(Some((
            description,
            LaunchSpec {
                executable: executable.into(),
                arguments,
                working_directory: directory.into(),
                hidden,
            },
        )))
    }

    fn read_direct_registration(path: &Path) -> Result<Option<LaunchSpec>, String> {
        let Some((description, spec)) = read_raw_link(path)? else {
            return Ok(None);
        };
        if description != OWNER_DESCRIPTION {
            return Err("같은 이름의 다른 시작 바로가기가 있어 변경하지 않았습니다.".into());
        }
        Ok(Some(spec))
    }

    fn sha256_upper_hex(path: &Path) -> Result<String, String> {
        let metadata = fs::symlink_metadata(path)
            .map_err(|error| native_error("시작 바로가기 파일을 확인하지 못했습니다", error))?;
        if !metadata.file_type().is_file() || metadata.len() > 1_048_576 {
            return Err("시작 바로가기 파일 형식이 올바르지 않습니다.".into());
        }
        let bytes = fs::read(path)
            .map_err(|error| native_error("시작 바로가기 파일을 읽지 못했습니다", error))?;
        let digest = Sha256::digest(&bytes);
        let mut hex = String::with_capacity(64);
        for byte in digest {
            let _ = write!(&mut hex, "{byte:02X}");
        }
        Ok(hex)
    }

    fn path_within_directory(candidate: &Path, directory: &Path) -> bool {
        let Ok(root) = fs::canonicalize(directory) else {
            return false;
        };
        let Ok(metadata) = fs::symlink_metadata(candidate) else {
            return false;
        };
        if !metadata.file_type().is_file() {
            return false;
        }
        let Ok(canon) = fs::canonicalize(candidate) else {
            return false;
        };
        canon != root && canon.starts_with(&root)
    }

    fn verify_startup_guard_entry(
        guard_root: &Path,
        link_name: &str,
        entry_id_filter: Option<&str>,
    ) -> Result<Option<StartupGuardBinding>, String> {
        if !guard_root.is_absolute() || !guard_root.is_dir() {
            return Ok(None);
        }
        if !path_within_directory(&guard_root.join("StartupGuard.exe"), guard_root) {
            return Ok(None);
        }
        let manifest_path = guard_root.join("manifest.json");
        if !path_within_directory(&manifest_path, guard_root) {
            return Ok(None);
        }
        let Ok(manifest_bytes) = fs::read(&manifest_path) else {
            return Ok(None);
        };
        if manifest_bytes.len() > 262_144 {
            return Ok(None);
        }
        let Ok(manifest) = serde_json::from_slice::<StartupGuardManifest>(&manifest_bytes) else {
            return Ok(None);
        };
        let matching: Vec<&StartupGuardEntry> = manifest
            .entries
            .iter()
            .filter(|entry| {
                entry.kind == "Shortcut"
                    && entry.name.eq_ignore_ascii_case(link_name)
                    && entry_id_filter.is_none_or(|id| entry.id == id)
            })
            .collect();
        let [entry] = matching.as_slice() else {
            return Ok(None);
        };
        let Some(expected_hash) = entry
            .expected_hash
            .as_deref()
            .map(str::trim)
            .map(str::to_ascii_uppercase)
            .filter(|value| value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            return Ok(None);
        };
        let Some(original_raw) = entry.original_shortcut.as_deref() else {
            return Ok(None);
        };
        let original_shortcut = PathBuf::from(original_raw);
        if !original_shortcut.is_absolute() || !path_within_directory(&original_shortcut, guard_root)
        {
            return Ok(None);
        }
        let Ok(Some(inner_spec)) = read_direct_registration(&original_shortcut) else {
            return Ok(None);
        };
        let prepared_shortcut = guard_root.join("prepared-shortcuts").join(&entry.name);
        if !path_within_directory(&prepared_shortcut, guard_root) {
            return Ok(None);
        }
        let Ok(prepared_hash) = sha256_upper_hex(&prepared_shortcut) else {
            return Ok(None);
        };
        if prepared_hash != expected_hash {
            return Ok(None);
        }
        Ok(Some(StartupGuardBinding {
            original_shortcut,
            prepared_shortcut,
            expected_hash,
            inner_spec,
        }))
    }

    fn read_registration_with_guard(path: &Path) -> Result<Option<RegisteredLink>, String> {
        let Some((description, raw_spec)) = read_raw_link(path)? else {
            return Ok(None);
        };
        if description == OWNER_DESCRIPTION {
            return Ok(Some(RegisteredLink::Direct(raw_spec)));
        }
        let executable_matches = raw_spec
            .executable
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.eq_ignore_ascii_case("StartupGuard.exe"));
        let entry_id = raw_spec
            .arguments
            .strip_prefix("run ")
            .map(str::trim)
            .filter(|value| !value.is_empty() && !value.chars().any(char::is_whitespace));
        let link_name = path.file_name().and_then(|name| name.to_str());
        let parent_matches_workdir = raw_spec.executable.parent().is_some_and(|parent| {
            parent == raw_spec.working_directory
                || fs::canonicalize(parent).ok() == fs::canonicalize(&raw_spec.working_directory).ok()
        });
        if executable_matches && parent_matches_workdir {
            if let (Some(entry_id), Some(link_name)) = (entry_id, link_name) {
                if let Some(binding) =
                    verify_startup_guard_entry(&raw_spec.working_directory, link_name, Some(entry_id))?
                {
                    if sha256_upper_hex(path)? == binding.expected_hash {
                        return Ok(Some(RegisteredLink::Guarded(binding)));
                    }
                }
            }
        }
        Err("같은 이름의 다른 시작 바로가기가 있어 변경하지 않았습니다.".into())
    }

    fn read_registration(path: &Path) -> Result<Option<LaunchSpec>, String> {
        Ok(read_registration_with_guard(path)?.map(RegisteredLink::into_spec))
    }

    fn registration_status(
        path: &Path,
        mode: LaunchMode,
        expected: Result<&LaunchSpec, &String>,
        blocked: bool,
    ) -> Result<AutostartStatus, String> {
        let registered = read_registration(path)?;
        let needs_repair = registered
            .as_ref()
            .is_some_and(|actual| expected != Ok(actual));
        Ok(AutostartStatus {
            supported: true,
            enabled: registered.is_some(),
            launch_mode: mode,
            needs_repair,
            disabled_by_windows: registered.is_some() && blocked,
        })
    }

    fn write_link(path: &Path, spec: &LaunchSpec) -> Result<(), String> {
        let link = create_link()?;
        unsafe {
            link.SetPath(&wide_path(&spec.executable))
                .and_then(|_| link.SetArguments(&HSTRING::from(&spec.arguments)))
                .and_then(|_| link.SetWorkingDirectory(&wide_path(&spec.working_directory)))
                .and_then(|_| link.SetDescription(&HSTRING::from(OWNER_DESCRIPTION)))
                .and_then(|_| {
                    link.SetShowCmd(if spec.hidden {
                        // ShellLink normalizes unsupported SW_HIDE to normal; the
                        // launcher suppresses its window with -WindowStyle Hidden.
                        SW_SHOWMINNOACTIVE
                    } else {
                        SW_SHOWNORMAL
                    })
                })
        }
        .map_err(|error| native_error("시작 바로가기를 구성하지 못했습니다", error))?;
        let file: IPersistFile = link
            .cast()
            .map_err(|error| native_error("시작 바로가기를 저장하지 못했습니다", error))?;
        unsafe { file.Save(&wide_path(path), true) }
            .map_err(|error| native_error("시작 바로가기를 저장하지 못했습니다", error))
    }

    fn atomic_write_direct_link(
        path: &Path,
        spec: &LaunchSpec,
        expected_existing: Option<&LaunchSpec>,
    ) -> Result<(), String> {
        let directory = path
            .parent()
            .ok_or("시작 프로그램 폴더가 올바르지 않습니다.")?;
        fs::create_dir_all(directory)
            .map_err(|error| native_error("시작 프로그램 폴더를 준비하지 못했습니다", error))?;
        let temporary = directory.join(format!(".atsumi-startup-{}.tmp", uuid::Uuid::new_v4()));
        // Reserve only our unique temporary file. A failed Save/replace leaves the
        // previous registration intact; no entire folder is ever removed.
        let reserved = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temporary)
            .map_err(|error| {
                native_error("시작 바로가기 임시 파일을 준비하지 못했습니다", error)
            })?;
        drop(reserved);
        let result = (|| {
            write_link(&temporary, spec)?;
            if read_direct_registration(&temporary)?.as_ref() != Some(spec) {
                return Err(
                    "저장한 시작 바로가기의 대상이 일치하지 않아 변경하지 않았습니다.".into(),
                );
            }
            // Recheck ownership immediately before replacing an old registration.
            if read_direct_registration(path)?.as_ref() != expected_existing {
                return Err(
                    "시작 바로가기가 다른 곳에서 변경되었습니다. 다시 시도해 주세요.".into(),
                );
            }
            unsafe {
                MoveFileExW(
                    &wide_path(&temporary),
                    &wide_path(path),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            }
            .map_err(|error| native_error("시작 바로가기를 교체하지 못했습니다", error))
        })();
        if temporary.exists() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    fn atomic_copy_verified_link(
        source: &Path,
        expected_hash: &str,
        destination: &Path,
    ) -> Result<(), String> {
        let directory = destination
            .parent()
            .ok_or("시작 프로그램 폴더가 올바르지 않습니다.")?;
        fs::create_dir_all(directory)
            .map_err(|error| native_error("시작 프로그램 폴더를 준비하지 못했습니다", error))?;
        let temporary = directory.join(format!(".atsumi-startup-{}.tmp", uuid::Uuid::new_v4()));
        let bytes = fs::read(source)
            .map_err(|error| native_error("시작 바로가기를 읽지 못했습니다", error))?;
        let result = (|| {
            {
                use std::io::Write;
                let mut reserved = fs::OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&temporary)
                    .map_err(|error| {
                        native_error("시작 바로가기 임시 파일을 준비하지 못했습니다", error)
                    })?;
                reserved
                    .write_all(&bytes)
                    .map_err(|error| native_error("시작 바로가기를 저장하지 못했습니다", error))?;
            }
            if sha256_upper_hex(&temporary)? != expected_hash {
                return Err(
                    "저장한 시작 바로가기의 검증 값이 일치하지 않아 변경하지 않았습니다.".into(),
                );
            }
            if read_registration_with_guard(destination)?.is_some() {
                return Err(
                    "시작 바로가기가 다른 곳에서 변경되었습니다. 다시 시도해 주세요.".into(),
                );
            }
            unsafe {
                MoveFileExW(
                    &wide_path(&temporary),
                    &wide_path(destination),
                    MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
                )
            }
            .map_err(|error| native_error("시작 바로가기를 교체하지 못했습니다", error))
        })();
        if temporary.exists() {
            let _ = fs::remove_file(&temporary);
        }
        result
    }

    fn set_registration_with_guard(
        path: &Path,
        enabled: bool,
        expected: Result<&LaunchSpec, &String>,
        fallback_guard_root: Option<&Path>,
    ) -> Result<(), String> {
        let existing = read_registration_with_guard(path)?;
        if !enabled {
            if existing.is_some() {
                fs::remove_file(path).map_err(|error| {
                    native_error("Atsumi 시작 바로가기를 제거하지 못했습니다", error)
                })?;
            }
            return Ok(());
        }
        let expected = expected.map_err(Clone::clone)?;
        let guard_binding = match &existing {
            Some(RegisteredLink::Guarded(binding)) => Some(binding.clone()),
            Some(RegisteredLink::Direct(_)) => None,
            None => {
                if let (Some(guard_root), Some(link_name)) =
                    (fallback_guard_root, path.file_name().and_then(|n| n.to_str()))
                {
                    verify_startup_guard_entry(guard_root, link_name, None)?
                } else {
                    None
                }
            }
        };
        if let Some(binding) = guard_binding {
            if &binding.inner_spec != expected {
                atomic_write_direct_link(
                    &binding.original_shortcut,
                    expected,
                    Some(&binding.inner_spec),
                )?;
            }
            if existing.is_none() {
                atomic_copy_verified_link(&binding.prepared_shortcut, &binding.expected_hash, path)?;
            }
            return Ok(());
        }
        let expected_existing = existing.as_ref().map(|item| match item {
            RegisteredLink::Direct(spec) => spec,
            RegisteredLink::Guarded(binding) => &binding.inner_spec,
        });
        if expected_existing == Some(expected) {
            return Ok(());
        }
        atomic_write_direct_link(path, expected, expected_existing)
    }

    fn set_registration(
        path: &Path,
        enabled: bool,
        expected: Result<&LaunchSpec, &String>,
    ) -> Result<(), String> {
        set_registration_with_guard(path, enabled, expected, None)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn fixture(root: &Path) -> LaunchSpec {
            LaunchSpec {
                executable: root.join("한글 폴더/app file.exe"),
                arguments: "--title \"한글 & space\"".into(),
                working_directory: root.to_path_buf(),
                hidden: true,
            }
        }

        #[test]
        fn mobile_logon_shortcut_is_separate_and_roundtrips_in_tempdir() {
            with_com(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join("Atsumi.MobileLibrary.lnk");
                let desktop = directory.path().join(LINK_NAME);
                let root = directory.path().join("모바일 연결 테스트");
                let expected = mobile_launch(root.join("node.exe"), root.join("pc-manager.mjs"))?;
                assert!(expected.arguments.ends_with(" start"));
                assert!(!expected.arguments.contains("invite"));
                assert_eq!(expected.working_directory, root);
                assert!(expected.hidden);
                set_registration(&path, true, Ok(&expected))?;
                assert_eq!(read_registration(&path)?, Some(expected.clone()));
                set_registration(&path, false, Ok(&expected))?;
                assert!(!path.exists() && !desktop.exists());
                Ok(())
            }).unwrap();
        }

        #[test]
        fn real_development_command_and_long_arguments_roundtrip_only_in_tempdir() {
            use std::os::windows::ffi::OsStrExt;
            with_com(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join(LINK_NAME);
                let expected = expected_launch(LaunchMode::Development)?;
                assert!(expected.executable.is_file());
                eprintln!(
                    "development startup command length: {} UTF-16 characters",
                    expected.executable.as_os_str().encode_wide().count()
                        + expected.arguments.encode_utf16().count()
                        + 3
                );
                set_registration(&path, true, Ok(&expected))?;
                assert_eq!(read_registration(&path)?, Some(expected.clone()));
                // CI checkout paths can be shorter. Independently guarantee coverage
                // beyond Run's 260-character command limit without executing anything.
                let mut long = expected;
                long.arguments.push_str(&format!(" {}", "x".repeat(300)));
                assert!(long.arguments.encode_utf16().count() > 260);
                set_registration(&path, true, Ok(&long))?;
                assert_eq!(read_registration(&path)?, Some(long));
                Ok(())
            })
            .unwrap();
        }

        #[test]
        fn temporary_shortcut_roundtrip_idempotence_and_off_do_not_touch_startup() {
            with_com(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join(LINK_NAME);
                let spec = fixture(directory.path());
                let missing = "deleted developer launcher".to_string();
                set_registration(&path, false, Err(&missing))?;
                assert!(
                    !registration_status(&path, LaunchMode::Development, Err(&missing), true)?
                        .enabled
                );
                set_registration(&path, true, Ok(&spec))?;
                assert_eq!(read_registration(&path)?, Some(spec.clone()));
                let original = fs::read(&path).unwrap();
                set_registration(&path, true, Ok(&spec))?;
                assert_eq!(fs::read(&path).unwrap(), original);
                let status = registration_status(&path, LaunchMode::Development, Ok(&spec), true)?;
                assert!(status.enabled && status.disabled_by_windows && !status.needs_repair);
                assert!(
                    registration_status(&path, LaunchMode::Development, Err(&missing), false)?
                        .needs_repair
                );
                set_registration(&path, false, Err(&missing))?;
                assert!(!path.exists());
                assert!(directory.path().exists());
                Ok(())
            })
            .unwrap();
        }

        #[test]
        fn stale_registration_repairs_and_failed_enable_preserves_existing() {
            with_com(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join(LINK_NAME);
                let old = fixture(directory.path());
                set_registration(&path, true, Ok(&old))?;
                let mut current = old.clone();
                current.arguments = "--new-workspace".into();
                assert!(
                    registration_status(&path, LaunchMode::Development, Ok(&current), false)?
                        .needs_repair
                );
                let unavailable = "target missing".to_string();
                assert!(set_registration(&path, true, Err(&unavailable)).is_err());
                assert_eq!(read_registration(&path)?, Some(old));
                set_registration(&path, true, Ok(&current))?;
                assert_eq!(read_registration(&path)?, Some(current));
                assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
                Ok(())
            })
            .unwrap();
        }

        #[test]
        fn failed_atomic_replacement_preserves_previous_shortcut_and_cleans_temp() {
            with_com(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join(LINK_NAME);
                let original = fixture(directory.path());
                set_registration(&path, true, Ok(&original))?;
                let previous_bytes = fs::read(&path).unwrap();
                let mut changed = original.clone();
                changed.arguments = "--updated".into();
                let original_permissions = fs::metadata(&path).unwrap().permissions();
                let mut permissions = original_permissions.clone();
                permissions.set_readonly(true);
                fs::set_permissions(&path, permissions).unwrap();
                let result = set_registration(&path, true, Ok(&changed));
                fs::set_permissions(&path, original_permissions).unwrap();
                assert!(result.is_err());
                assert_eq!(fs::read(&path).unwrap(), previous_bytes);
                assert_eq!(read_registration(&path)?, Some(original));
                assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
                Ok(())
            })
            .unwrap();
        }

        #[test]
        fn foreign_link_and_unreadable_collision_are_never_overwritten_or_deleted() {
            with_com(|| {
                let directory = tempfile::tempdir().unwrap();
                let path = directory.path().join(LINK_NAME);
                let spec = fixture(directory.path());
                write_link(&path, &spec)?;
                let link = create_link()?;
                let file: IPersistFile = link.cast().unwrap();
                unsafe {
                    file.Load(&wide_path(&path), STGM_READ).unwrap();
                    link.SetDescription(&HSTRING::from("someone else's shortcut"))
                        .unwrap();
                    file.Save(&wide_path(&path), true).unwrap();
                }
                let original = fs::read(&path).unwrap();
                for enabled in [true, false] {
                    assert!(set_registration(&path, enabled, Ok(&spec)).is_err());
                    assert_eq!(fs::read(&path).unwrap(), original);
                }
                fs::write(&path, b"not a ShellLink").unwrap();
                assert!(set_registration(&path, false, Ok(&spec)).is_err());
                assert_eq!(fs::read(&path).unwrap(), b"not a ShellLink");
                Ok(())
            })
            .unwrap();
        }

        #[test]
        fn startup_guard_wrapped_shortcut_reads_repairs_disables_and_reenables_preserving_expected_hash()
        {
            with_com(|| {
                let root = tempfile::tempdir().unwrap();
                let startup_dir = root.path().join("Startup");
                let guard_root = root.path().join("startup-guard");
                let originals_dir = guard_root.join("original-shortcuts");
                let prepared_dir = guard_root.join("prepared-shortcuts");
                fs::create_dir_all(&startup_dir).unwrap();
                fs::create_dir_all(&originals_dir).unwrap();
                fs::create_dir_all(&prepared_dir).unwrap();

                let guard_exe = guard_root.join("StartupGuard.exe");
                fs::write(&guard_exe, b"guard-fixture").unwrap();

                let initial_target = fixture(root.path());
                let original_lnk = originals_dir.join(LINK_NAME);
                write_link(&original_lnk, &initial_target)?;

                let prepared_lnk = prepared_dir.join(LINK_NAME);
                let wrapper_spec = LaunchSpec {
                    executable: guard_exe.clone(),
                    arguments: "run link-11".into(),
                    working_directory: guard_root.clone(),
                    hidden: true,
                };
                // Save wrapper shortcut with StartupGuard's custom description.
                let link = create_link()?;
                unsafe {
                    link.SetPath(&wide_path(&wrapper_spec.executable))
                        .and_then(|_| link.SetArguments(&HSTRING::from(&wrapper_spec.arguments)))
                        .and_then(|_| {
                            link.SetWorkingDirectory(&wide_path(&wrapper_spec.working_directory))
                        })
                        .and_then(|_| {
                            link.SetDescription(&HSTRING::from(
                                "Start in the primary user session only: Atsumi.Autostart",
                            ))
                        })
                        .and_then(|_| link.SetShowCmd(SW_SHOWMINNOACTIVE))
                }
                .unwrap();
                let file: IPersistFile = link.cast().unwrap();
                unsafe { file.Save(&wide_path(&prepared_lnk), true) }.unwrap();
                let expected_hash = sha256_upper_hex(&prepared_lnk)?;

                let manifest = serde_json::json!({
                    "Version": 1,
                    "Entries": [{
                        "Id": "link-11",
                        "Name": LINK_NAME,
                        "Kind": "Shortcut",
                        "OriginalShortcut": original_lnk.to_string_lossy(),
                        "ExpectedHash": expected_hash,
                    }]
                });
                fs::write(
                    guard_root.join("manifest.json"),
                    serde_json::to_vec(&manifest).unwrap(),
                )
                .unwrap();

                let active_lnk = startup_dir.join(LINK_NAME);
                fs::copy(&prepared_lnk, &active_lnk).unwrap();

                let status = registration_status(
                    &active_lnk,
                    LaunchMode::Installed,
                    Ok(&initial_target),
                    false,
                )?;
                assert!(status.enabled && !status.needs_repair && !status.disabled_by_windows);

                let mut moved_target = initial_target.clone();
                moved_target.arguments = "--updated-location".into();
                let stale = registration_status(
                    &active_lnk,
                    LaunchMode::Installed,
                    Ok(&moved_target),
                    false,
                )?;
                assert!(stale.enabled && stale.needs_repair);

                // Repair keeps Startup\Atsumi.Autostart.lnk hash identical while updating original-shortcuts\Atsumi.Autostart.lnk.
                set_registration_with_guard(
                    &active_lnk,
                    true,
                    Ok(&moved_target),
                    Some(&guard_root),
                )?;
                assert_eq!(sha256_upper_hex(&active_lnk)?, expected_hash);
                assert_eq!(read_registration(&active_lnk)?, Some(moved_target.clone()));

                // Disable removes the active Startup shortcut, and re-enabling restores the verified prepared wrapper.
                set_registration_with_guard(
                    &active_lnk,
                    false,
                    Ok(&moved_target),
                    Some(&guard_root),
                )?;
                assert!(!active_lnk.exists());
                assert!(original_lnk.exists());

                set_registration_with_guard(
                    &active_lnk,
                    true,
                    Ok(&moved_target),
                    Some(&guard_root),
                )?;
                assert_eq!(sha256_upper_hex(&active_lnk)?, expected_hash);
                assert_eq!(read_registration(&active_lnk)?, Some(moved_target.clone()));

                // Tampered active wrapper is rejected and never removed or overwritten.
                fs::write(&active_lnk, b"tampered-shortcut").unwrap();
                for change in [None, Some(true), Some(false)] {
                    let result = match change {
                        None => registration_status(
                            &active_lnk,
                            LaunchMode::Installed,
                            Ok(&moved_target),
                            false,
                        )
                        .map(|_| ()),
                        Some(enabled) => set_registration_with_guard(
                            &active_lnk,
                            enabled,
                            Ok(&moved_target),
                            Some(&guard_root),
                        ),
                    };
                    assert!(result.is_err());
                    assert_eq!(fs::read(&active_lnk).unwrap(), b"tampered-shortcut");
                }
                Ok(())
            })
            .unwrap();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trusted_main(label: &str, url: &tauri::Url, development: bool) -> bool {
        crate::frontend_origin::trusted_main(
            label,
            url,
            development,
            Some(&"http://127.0.0.1:1420".parse().unwrap()),
        )
    }

    #[test]
    fn approval_missing_known_disabled_and_malformed_records() {
        assert!(!approval_blocks_startup(None));
        for state in [2u32, 6] {
            let mut value = [0u8; 12];
            value[..4].copy_from_slice(&state.to_le_bytes());
            assert!(!approval_blocks_startup(Some(&value)));
        }
        for state in [0u32, 1, 3, 7, 99] {
            let mut value = [0u8; 12];
            value[..4].copy_from_slice(&state.to_le_bytes());
            assert!(approval_blocks_startup(Some(&value)));
        }
        for value in [&[][..], &[2][..], &[2, 0, 0, 0][..], &[0; 32][..]] {
            assert!(approval_blocks_startup(Some(value)));
        }
    }

    #[test]
    fn argument_quoting_preserves_unicode_spaces_quotes_and_trailing_slashes() {
        assert_eq!(
            quote_argument("C:\\한글 폴더\\start.ps1"),
            "\"C:\\한글 폴더\\start.ps1\""
        );
        assert_eq!(quote_argument("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_argument("C:\\folder\\"), "\"C:\\folder\\\\\"");
    }

    #[test]
    fn development_uses_its_compiled_workspace_and_installed_uses_current_exe() {
        let directory = tempfile::tempdir().unwrap();
        let workspace = directory.path().join("한글 workspace");
        let system = directory.path().join("System32");
        let launcher = workspace.join("tools/start_debug_app_hidden.ps1");
        let powershell = system.join("WindowsPowerShell/v1.0/powershell.exe");
        std::fs::create_dir_all(launcher.parent().unwrap()).unwrap();
        std::fs::create_dir_all(powershell.parent().unwrap()).unwrap();
        std::fs::write(&launcher, "fixture only").unwrap();
        std::fs::write(&powershell, "fixture only").unwrap();
        let executable = workspace.join("atsumi.exe");
        std::fs::write(&executable, "fixture only").unwrap();
        let development =
            launch_spec(LaunchMode::Development, &executable, &workspace, &system).unwrap();
        assert_eq!(development.executable, powershell);
        assert!(development.hidden);
        assert!(development
            .arguments
            .ends_with(&quote_argument(launcher.to_str().unwrap())));
        assert_eq!(development.working_directory, workspace);
        let installed = launch_spec(
            LaunchMode::Installed,
            &executable,
            Path::new("missing"),
            Path::new("missing"),
        )
        .unwrap();
        assert_eq!(installed.executable, executable);
        assert_eq!(installed.arguments, "/prefetch:1");
        assert!(!installed.hidden);
        std::fs::remove_file(&launcher).unwrap();
        assert!(launch_spec(LaunchMode::Development, &executable, &workspace, &system).is_err());
    }

    #[test]
    fn status_serializes_native_frontend_contract_without_db_setting() {
        let status = AutostartStatus {
            supported: true,
            enabled: true,
            launch_mode: LaunchMode::Development,
            needs_repair: false,
            disabled_by_windows: true,
        };
        assert_eq!(
            serde_json::to_value(status).unwrap(),
            serde_json::json!({
                "supported": true,
                "enabled": true,
                "launchMode": "development",
                "needsRepair": false,
                "disabledByWindows": true
            })
        );
        assert_eq!(
            serde_json::to_value(LaunchMode::Unsupported).unwrap(),
            "unsupported"
        );
    }

    #[test]
    fn only_main_app_origins_can_read_or_change_startup() {
        for url in [
            "tauri://localhost/",
            "http://tauri.localhost/",
            "https://tauri.localhost/path",
        ] {
            let url = url.parse().unwrap();
            assert!(trusted_main("main", &url, false));
            assert!(!trusted_main("official-browser", &url, true));
        }
        let development = "http://127.0.0.1:1420/".parse().unwrap();
        assert!(trusted_main("main", &development, true));
        assert!(!trusted_main("main", &development, false));
        for url in [
            "https://chzzk.naver.com/",
            "http://tauri.localhost.evil.example/",
            "http://localhost:1420/",
            "http://127.0.0.1:9999/",
            "http://tauri.localhost:1420/",
            "http://user@tauri.localhost/",
        ] {
            assert!(!trusted_main("main", &url.parse().unwrap(), true), "{url}");
        }
    }
}
