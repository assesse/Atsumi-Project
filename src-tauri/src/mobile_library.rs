//! Private control surface for the local Android library. Never return the
//! control pipe key, phone tokens or legacy invite file to the renderer.
use std::path::PathBuf;
use tauri::Manager;

#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MobileOperation {
    Info,
    Start,
    Stop,
    Accept,
    Cancel,
    Qr,
    Allow,
    Deny,
    Revoke,
    Enable,
    Disable,
}

impl MobileOperation {
    fn action(self) -> &'static str {
        match self {
            Self::Info | Self::Enable | Self::Disable => "info",
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Accept => "accept",
            Self::Cancel => "cancel",
            Self::Qr => "qr",
            Self::Allow => "allow",
            Self::Deny => "deny",
            Self::Revoke => "revoke",
        }
    }
    fn validate(self, id: Option<&str>) -> Result<(), String> {
        match (self, id) {
            (Self::Allow | Self::Deny | Self::Revoke, Some(s))
                if s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                Ok(())
            }
            (Self::Allow | Self::Deny | Self::Revoke, _) | (_, Some(_)) => {
                Err("연결할 기기를 다시 선택해 주세요.".into())
            }
            _ => Ok(()),
        }
    }
}

#[tauri::command]
pub async fn mobile_library_manage(
    window: tauri::Webview,
    operation: MobileOperation,
    id: Option<String>,
) -> Result<serde_json::Value, String> {
    let handle = window.app_handle();
    let url = window.url().map_err(|_| "앱 주소를 확인하지 못했습니다.")?;
    if !crate::frontend_origin::trusted_main(
        window.label(),
        &url,
        cfg!(debug_assertions),
        handle.config().build.dev_url.as_ref(),
    ) {
        return Err("모바일 연결은 기본 창에서만 관리할 수 있습니다.".into());
    }
    operation.validate(id.as_deref())?;
    let folder = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("mobile-library/pc")
    } else {
        handle
            .path()
            .resource_dir()
            .map_err(|_| "리소스 폴더 오류")?
            .join("media-tools/mobile")
    };
    let qa = handle.config().identifier != "local.atsumi.next";
    let data = handle
        .path()
        .app_data_dir()
        .map_err(|_| "보관함을 찾지 못했습니다.")?;
    tauri::async_runtime::spawn_blocking(move || manage(folder, qa, data, operation, id))
        .await
        .map_err(|_| "모바일 연결 관리가 중단됐습니다.".to_string())?
}

fn manage(
    folder: PathBuf,
    qa: bool,
    data: PathBuf,
    operation: MobileOperation,
    id: Option<String>,
) -> Result<serde_json::Value, String> {
    use MobileOperation::*;
    let manager = folder.join("pc-manager.mjs");
    let node =
        PathBuf::from(std::env::var_os("ProgramFiles").ok_or("Windows에서만 이용할 수 있습니다.")?)
            .join("nodejs/node.exe");
    if !manager.is_file() || !node.is_file() || !folder.join("server.mjs").is_file()
    {
        return Err("모바일 보관함 서비스 또는 Node.js 24를 찾지 못했습니다.".into());
    }
    let change = match operation {
        Enable => Some(true),
        Disable => Some(false),
        _ => None,
    };
    if qa && change.is_some() {
        return Err("격리 앱에서는 자동 시작을 변경하지 않습니다.".into());
    }
    let mut cmd = std::process::Command::new(&node);
    cmd.current_dir(&folder)
        .arg(&manager)
        .arg(operation.action());
    if let Some(s) = id {
        cmd.arg(s);
    }
    if qa {
        let dir = data.join("mobile-qa");
        cmd.env("LOCALAPPDATA", &dir)
            .env("ATSUMI_MOBILE_QA_DATA", data);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let out = cmd
        .output()
        .map_err(|_| "모바일 보관함을 열 수 없습니다.")?;
    if !out.status.success() {
        return Err(if matches!(operation, Start) {
            "공유를 시작하지 못했습니다. Node.js와 PowerShell 7을 확인해 주세요."
        } else {
            "요청이 만료됐거나 공유 상태가 바뀌었습니다. 다시 확인해 주세요."
        }
        .into());
    }
    let mut state: serde_json::Value =
        serde_json::from_slice(&out.stdout).map_err(|_| "공유 상태를 읽지 못했습니다.")?;
    if !state.is_object() {
        return Err("공유 상태 오류".into());
    }
    if !qa && matches!(operation, Info | Enable | Disable) {
        let startup = crate::autostart::mobile_registration(change, node, manager)?;
        state["startup"] = serde_json::json!(startup);
    }
    Ok(state)
}

#[cfg(test)]
mod tests {
    use super::MobileOperation::*;
    #[test]
    fn control_only_accepts_bounded_device_handles() {
        assert!(Revoke.validate(Some("0123456789abcdef01234567")).is_ok());
        assert!(Allow.validate(None).is_err());
        assert!(Deny.validate(Some("../outside")).is_err());
        assert!(Start.validate(Some("external")).is_err());
        assert!(Qr.validate(None).is_ok());
    }
}
