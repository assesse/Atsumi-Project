//! Local archived identity; opening a channel is an explicit trusted-UI action.
use super::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingProfile {
    name: Option<String>,
    image: Option<String>,
    current_image: bool,
}

fn recording(app: &AppHandle, id: &str) -> Result<BrowserRecording, StreamError> {
    host(app)?
        .inner
        .store
        .lock()
        .map_err(|_| unavailable())?
        .snapshot()?
        .into_iter()
        .find(|r| r.id == id && !r.deletion_pending)
        .ok_or_else(unavailable)
}
pub(crate) fn preview_source(app: &AppHandle, id: &str) -> Option<crate::recording_preview::Source> {
    let host = host(app).ok()?;
    let tools = host.inner.merges.relay_media_tools()?;
    let store = host.inner.store.lock().ok()?.clone();
    let (file, duration) = store.merged_preview_source(id).ok()?;
    Some((tools, file, duration))
}

#[tauri::command]
pub async fn chzzk_recording_thumbnail(
    app: AppHandle,
    window: Webview,
    recording_id: String,
) -> ApiResult<Option<String>> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    static DECODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    if let Err(error) = require_main(&window) {
        return Err::<Option<String>, _>(error).into();
    }
    let Ok(permit) = DECODERS.acquire().await else {
        return Ok::<Option<String>, StreamError>(None).into();
    };
    tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        Ok::<_, StreamError>(host(&app)?.inner.merges.recording_thumbnail(&recording_id)
            .map(|bytes| format!("data:image/jpeg;base64,{}", STANDARD.encode(bytes))))
    })
    .await
    .unwrap_or_else(|_| Err(unavailable()))
    .into()
}

#[tauri::command]
pub async fn chzzk_recording_profile(
    app: AppHandle,
    window: Webview,
    recording_id: String,
) -> ApiResult<RecordingProfile> {
    if let Err(error) = require_main(&window) {
        return Err::<RecordingProfile, _>(error).into();
    }
    tauri::async_runtime::spawn_blocking(move || {
        let r = recording(&app, &recording_id)?;
        let (name, image) = super::super::replay_assets::channel_profile::read(
            Path::new(&r.output_dir),
            &r.channel_id,
        );
        let current_image = super::super::replay_assets::channel_profile::uses_current_fallback(Path::new(&r.output_dir),&r.channel_id);
        Ok(RecordingProfile { name, image, current_image })
    })
    .await
    .unwrap_or_else(|_| Err(unavailable()))
    .into()
}
#[tauri::command]
pub async fn chzzk_recording_open_channel(
    app: AppHandle,
    window: Webview,
    recording_id: String,
) -> ApiResult<()> {
    if let Err(error) = require_main(&window) {
        return Err::<(), _>(error).into();
    }
    tauri::async_runtime::spawn_blocking(move || {
        let r = recording(&app, &recording_id)?;
        if r.channel_id.len() != 32 || !r.channel_id.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(unavailable());
        }
        let url = format!("https://chzzk.naver.com/{}", r.channel_id);
        #[cfg(windows)]
        {
            use windows::{
                core::PCWSTR,
                Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
            };
            let wide = url.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let result = unsafe {
                ShellExecuteW(
                    None,
                    windows::core::w!("open"),
                    PCWSTR(wide.as_ptr()),
                    None,
                    None,
                    SW_SHOWNORMAL,
                )
            };
            if result.0 as isize <= 32 {
                return Err(unavailable());
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = url;
            Err(unavailable())
        }
    })
    .await
    .unwrap_or_else(|_| Err(unavailable()))
    .into()
}
