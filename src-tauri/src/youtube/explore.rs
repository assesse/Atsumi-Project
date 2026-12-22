//! Sampling is requested by the foreground Atsumi tab. YouTube has no IPC
//! command access. Only the selected watch page can supply live metadata.
use super::{Site, Url, Webview};
use serde::{Deserialize, Serialize};


pub(super) fn content_page(url: &Url) -> bool {
    Site::Youtube.allows(url)
        && matches!(
            url.host_str(),
            Some("www.youtube.com" | "youtube.com" | "m.youtube.com")
        )
}

// Inbound links have already been selected in Atsumi or a site popup. Recompute
// the canonical address here. Never accept login redirects or caller query data.
pub(super) fn start_url(value: &str) -> Option<Url> {
    if value.len() > 2048 {
        return None;
    }
    let url = Url::parse(value).ok()?;
    let target = Site::Youtube.target(&url)?;
    (target.canonical_url() == value).then_some(url)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Sample {
    #[serde(default, skip_serializing)]
    pub(super) authenticated: Option<bool>,
    title: String,
    live: Option<Live>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Live {
    id: String,
    title: String,
    author: String,
    channel: Option<String>,
}

fn limited(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|ch| {
            !ch.is_control() && !matches!(*ch,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(max)
        .collect()
}

impl Sample {
    pub(super) fn checked_for(mut self, site: Site, url: &Url) -> Option<Self> {
        if !site.content_page(url) {
            return None;
        }
        self.title = limited(&self.title, 128);
        if site != Site::Youtube {
            self.live = None;
            return Some(self);
        }
        self.live = self.live.and_then(|mut live| {
            let target = Site::Youtube.target(url)?;
            if target.youtube_video_id()? != live.id {
                return None;
            }
            live.title = limited(&live.title, 180);
            live.author = limited(&live.author, 100);
            live.channel = live.channel.filter(|c| {
                c.starts_with("UC")
                    && c.len() == 24
                    && c.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            });
            Some(live)
        });
        Some(self)
    }
}

#[cfg(windows)]
pub(super) async fn read(view: &Webview, site: Site) -> Option<Sample> {
    use webview2_com::ExecuteScriptCompletedHandler;
    use windows::core::HSTRING;
    let (tx, rx) = tokio::sync::oneshot::channel();
    view.with_webview(move |wv| unsafe {
        let Ok(core) = wv.controller().CoreWebView2() else {
            return;
        };
        let script = if site == Site::Youtube {
            include_str!("explore_sample.js")
        } else if site == Site::Soop {
            r#"(() => {
                const state = {title: document.title.slice(0, 128), live: null};
                if (window === window.top && ["https://www.sooplive.com","https://sooplive.com","https://m.sooplive.com","https://play.sooplive.com"].includes(location.origin)) {
                    try {
                        const proof = window.__atsumiSoopExploreStatus;
                        const flag = typeof proof === "boolean" ? proof : window.isLogin;
                        if (typeof flag === "boolean") state.authenticated = flag;
                    } catch {}
                }
                return state;
            })()"#
        } else {
            "({title: document.title.slice(0, 128), live: null})"
        };
        let _ = core.ExecuteScript(
            &HSTRING::from(script),
            &ExecuteScriptCompletedHandler::create(Box::new(move |status, value| {
                let sample = if status.is_ok() && value.len() <= 4096 {
                    serde_json::from_str::<Sample>(&value).ok()
                } else {
                    None
                };
                let _ = tx.send(sample);
                Ok(())
            })),
        );
    })
    .ok()?;
    tokio::time::timeout(std::time::Duration::from_millis(1200), rx)
        .await
        .ok()?
        .ok()?
}
#[cfg(not(windows))]
pub(super) async fn read(_: &Webview, _: Site) -> Option<Sample> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_canonical_incoming_youtube_targets() {
        assert!(start_url("https://www.youtube.com/watch?v=abcdefghijk").is_some());
        for input in [
            "https://www.youtube.com/watch?v=abcdefghijk&redirect=evil",
            "https://accounts.google.com/",
            "https://www.youtube.com/redirect",
            "https://play.sooplive.com/foo",
            "javascript:void(0)",
            "https://www.youtube.com.evil.invalid/watch?v=abcdefghijk",
        ] {
            assert!(start_url(input).is_none());
        }
    }
    #[test]
    fn exact_live_identity_only_and_no_account_document_title() {
        let sample = Sample {
            authenticated: Some(true),
            title: "ab\u{202e}c".into(),
            live: Some(Live {
                id: "abcdefghijk".into(),
                title: "Title".into(),
                author: "A".into(),
                channel: Some("../bad".into()),
            }),
        };
        let read = |url: &str| sample.clone().checked_for(Site::Youtube, &Url::parse(url).unwrap());
        assert!(read("https://accounts.google.com/").is_none());
        assert!(read("https://www.youtube.com/results?search_query=live")
            .unwrap()
            .live
            .is_none());
        assert!(read("https://www.youtube.com/watch?v=ABCDEFGHIJK")
            .unwrap()
            .live
            .is_none());
        let watch = read("https://www.youtube.com/watch?v=abcdefghijk&t=22").unwrap();
        assert_eq!(watch.title, "abc");
        assert!(watch.live.unwrap().channel.is_none());
    }
    #[test]
    fn tabs_do_not_share_navigation_or_the_other_platforms() {
        let state = super::super::Explore::default();
        let first = state.pane(Site::Youtube, 1, true).unwrap().unwrap();
        let other = state.pane(Site::Youtube, 2, true).unwrap().unwrap();
        first.back.store(true, std::sync::atomic::Ordering::Release);
        assert_ne!(first.label(Site::Youtube), other.label(Site::Youtube));
        assert!(!other.page(Site::Youtube, None, None).back);
        for site in [Site::Chzzk, Site::Soop] {
            let peer = state.pane(site, 1, true).unwrap().unwrap();
            assert_ne!(first.label(Site::Youtube), peer.label(site));
            assert!(!peer.page(site, None, None).back);
        }
        assert!(state.pane(Site::Youtube, 0, true).is_err());
        assert!(state.pane(Site::Youtube, 3, false).unwrap().is_none());
    }
}
