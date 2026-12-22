//! A document-start closure sends only the chosen video ID, never a URL,
//! filename, command or credentials. Menu requests have no download authority
//! outside the visible tab and the trusted renderer's normal queue.
use super::{yt, AppHandle, Emitter, Pane, Url};
use std::sync::{atomic::Ordering, Arc};

pub(super) fn script(nonce: &str) -> String {
    include_str!("explore_menu.js").replace("__ATSUMI_MENU_NONCE__", nonce)
}

fn video<'a>(source: &Url, body: &'a str, nonce: &str) -> Option<(&'a str, &'a str)> {
    if !yt::content_page(source) || body.len() > 100 || nonce.is_empty() {
        return None;
    }
    let (action, id) = body
        .strip_prefix("ATSUMI_YT_MENU:")?
        .strip_prefix(nonce)?
        .strip_prefix(':')?
        .split_once(':')?;
    (matches!(action, "tab" | "download" | "live")
        && id.len() == 11
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
    .then_some((action, id))
}

#[cfg(windows)]
pub(super) unsafe fn listen(
    core: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2,
    app: AppHandle,
    pane: Arc<Pane>,
    nonce: String,
) -> windows::core::Result<()> {
    use webview2_com::{CoTaskMemPWSTR, WebMessageReceivedEventHandler};
    use windows::core::PWSTR;
    let mut token = 0;
    core.add_WebMessageReceived(
        &WebMessageReceivedEventHandler::create(Box::new(move |sender, event| {
            let (Some(sender), Some(event)) = (sender, event) else {
                return Ok(());
            };
            if !pane.visible.load(Ordering::Acquire) {
                return Ok(());
            }
            let mut raw = PWSTR::null();
            if event.TryGetWebMessageAsString(&mut raw).is_err() {
                return Ok(());
            }
            let body = CoTaskMemPWSTR::from(raw).to_string();
            if !body.starts_with("ATSUMI_YT_MENU:") {
                return Ok(());
            }
            let mut source = PWSTR::null();
            event.Source(&mut source)?;
            let Ok(url) = Url::parse(&CoTaskMemPWSTR::from(source).to_string()) else {
                return Ok(());
            };
            let Some((action, id)) = video(&url, &body, &nonce) else {
                return Ok(());
            };
            let mut current = PWSTR::null();
            sender.Source(&mut current)?;
            if Url::parse(&CoTaskMemPWSTR::from(current).to_string())
                .ok()
                .as_ref()
                == Some(&url)
                && pane.visible.load(Ordering::Acquire)
            {
                let _ = app.emit_to("main", "atsumi:youtube-video-menu", (pane.tab, action, id));
            }
            Ok(())
        })),
        &mut token,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn menu_only_accepts_bound_youtube_video_actions() {
        let url = Url::parse("https://www.youtube.com/results?search_query=demo").unwrap();
        let payload = "ATSUMI_YT_MENU:test:download:123456789_-";
        assert_eq!(
            video(&url, payload, "test"),
            Some(("download", "123456789_-"))
        );
        for action in ["tab", "live"] {
            assert!(video(&url, &payload.replace("download", action), "test").is_some());
        }
        assert!(video(&url, payload, "other").is_none());
        for bad in [
            "delete:123456789_-",
            "tab:123456789_/",
            "download:123456789_-&",
            "copy:1234",
        ] {
            assert!(video(&url, &format!("ATSUMI_YT_MENU:test:{bad}"), "test").is_none());
        }
        for host in [
            "accounts.google.com",
            "accounts.youtube.com",
            "www.youtube.com.example.org",
            "youtu.be",
        ] {
            let other = Url::parse(&format!("https://{host}/")).unwrap();
            assert!(video(&other, payload, "test").is_none());
        }
    }
}
