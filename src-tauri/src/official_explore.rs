//! Official home pages are independent of players, recorders and the general browser.
//! Only the trusted main renderer can request a fixed site or open the current
//! native address in Atsumi. No remote page receives a command bridge.
use crate::media_search_navigation::{self, Destination};
use crate::platform_native_geometry::NativeViewport;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};
#[path = "youtube/explore.rs"]
mod yt;
#[path = "youtube/explore_menu.rs"]
mod yt_menu;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering},
    Arc,
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Emitter, Manager, Url, Webview, WebviewBuilder,
    WebviewUrl,
};

const MAX_TABS: usize = 24;
const FAILED: &str = "공식 홈페이지를 열지 못했습니다. 다시 시도해 주세요.";
const BLOCKED: &str = "이 사이트 밖의 링크는 탐색 탭에서 열 수 없습니다.";
const EVENT: &str = "atsumi:official-explore";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Site {
    Chzzk,
    Youtube,
    Soop,
}

impl Site {
    fn account_revision(self, app: &AppHandle) -> Option<u64> {
        match self {
            Self::Youtube => app.try_state::<crate::youtube::original::YouTubeOriginalHost>()?.explore_revision(),
            Self::Soop => app.try_state::<crate::soop::original::SoopOriginalHost>()?.explore_revision(),
            Self::Chzzk => None, // CHZZK uses its existing server-side status check.
        }
    }
    fn account_observation(self, app: &AppHandle, revision: u64, value: bool) -> Option<u64> {
        match self {
            Self::Youtube => app.try_state::<crate::youtube::original::YouTubeOriginalHost>()?.observe_explore(revision, value),
            Self::Soop => app.try_state::<crate::soop::original::SoopOriginalHost>()?.observe_explore(revision, value),
            Self::Chzzk => None,
        }
    }
    fn home(self) -> &'static str {
        match self {
            Self::Chzzk => "https://chzzk.naver.com/",
            Self::Youtube => "https://www.youtube.com/",
            Self::Soop => "https://www.sooplive.com/",
        }
    }
    fn label(self) -> &'static str {
        match self {
            Self::Chzzk => "official-explore-chzzk",
            Self::Youtube => "official-explore-youtube",
            Self::Soop => "official-explore-soop",
        }
    }
    fn allows(self, url: &Url) -> bool {
        if url.scheme() != "https"
            || url.port().is_some()
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        match self {
            Self::Chzzk => matches!(
                host,
                "chzzk.naver.com"
                    | "m.chzzk.naver.com"
                    | "nid.naver.com"
                    | "login.naver.com"
                    | "member.naver.com"
            ),
            Self::Youtube => matches!(
                host,
                "youtube.com"
                    | "www.youtube.com"
                    | "m.youtube.com"
                    | "youtu.be"
                    | "accounts.youtube.com"
                    | "accounts.google.com"
                    | "consent.youtube.com"
                    | "consent.google.com"
            ),
            Self::Soop => matches!(
                host,
                "sooplive.com"
                    | "www.sooplive.com"
                    | "m.sooplive.com"
                    | "ch.sooplive.com"
                    | "play.sooplive.com"
                    | "vod.sooplive.com"
                    | "live.sooplive.com"
                    | "catch.sooplive.com"
                    | "search.sooplive.com"
                    | "login.sooplive.com"
                    | "auth.sooplive.com"
                    | "member.sooplive.com"
            ),
        }
    }
    fn target(self, url: &Url) -> Option<Destination> {
        if !self.allows(url) {
            return None;
        }
        media_search_navigation::official_destination(url)
    }
    // Only the dedicated watch paths identify live broadcasts. Channel pages,
    // VODs, clips, search results and chat popouts stay in the official site.
    fn live_target(self, url: &Url) -> Option<Destination> {
        let path = url.path().trim_end_matches('/');
        if url.query_pairs().any(|(key, _)| matches!(key.as_ref(), "chat" | "chatOnly")) {
            return None;
        }
        match (self, url.host_str()?) {
            (Self::Chzzk, "chzzk.naver.com") if path.starts_with("/live/") => {}
            (Self::Soop, "play.sooplive.com") => {
                let mut parts = path.strip_prefix('/')?.split('/');
                let channel = parts.next()?;
                if channel.is_empty() || matches!(channel, "embed" | "vod" | "player" | "chat" | "catch" | "clip") {
                    return None;
                }
                if let Some(broadcast) = parts.next() {
                    if broadcast.is_empty() || !broadcast.bytes().all(|v| v.is_ascii_digit()) || parts.next().is_some() {
                        return None;
                    }
                }
            }
            _ => return None,
        }
        self.target(url)
    }

    fn start_url(self, value: &str) -> Option<Url> {
        if self == Self::Youtube {
            return yt::start_url(value);
        }
        if value.len() > 2048 {
            return None;
        }
        let url = Url::parse(value).ok()?;
        let target = self.target(&url)?;
        (self.live_target(&url).is_none() && target.canonical_url() == value).then_some(url)
    }

    fn can_sample(self, url: &Url) -> bool {
        // SOOP's exact home exposes account proof, but its SPA may retain the
        // last live title. checked_for still rejects home as media content.
        (self == Self::Soop && url.as_str() == self.home()) || self.content_page(url)
    }
    fn content_page(self, url: &Url) -> bool {
        // The SPA can leave the previous live title on the homepage even
        // after history has returned to /. Let the tab use its provider name.
        if self != Self::Youtube && url.as_str() == self.home() {
            return false;
        }
        self.allows(url) && match self {
            Self::Youtube => yt::content_page(url),
            Self::Chzzk => matches!(url.host_str(), Some("chzzk.naver.com" | "m.chzzk.naver.com")),
            Self::Soop => !matches!(url.host_str(), Some("auth.sooplive.com" | "login.sooplive.com" | "member.sooplive.com")),
        }
    }
    fn profile(self, app: &AppHandle) -> Result<std::path::PathBuf, String> {
        match self {
            Self::Youtube => crate::browser_identity::profile(app).map_err(String::from),
            Self::Soop => crate::soop::original::profile(app),
            Self::Chzzk => {
                let dir = app
                    .path()
                    .app_data_dir()
                    .map_err(|_| FAILED)?
                    .join("chzzk-browser-profile");
                std::fs::create_dir_all(&dir).map_err(|_| FAILED)?;
                Ok(dir)
            }
        }
    }
}

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Action {
    Present,
    Hide,
    Back,
    Forward,
    Home,
    Reload,
    Sample,
    Close,
}

#[derive(Default)]
struct Pane {
    tab: u32,
    visible: AtomicBool,
    back: AtomicBool,
    forward: AtomicBool,
    revision: AtomicU64,
    account_revision: Mutex<Option<u64>>,
}

#[derive(Default)]
pub(crate) struct Explore {
    chzzk: Mutex<HashMap<u32, Arc<Pane>>>,
    youtube: Mutex<HashMap<u32, Arc<Pane>>>,
    soop: Mutex<HashMap<u32, Arc<Pane>>>,
}

impl Explore {
    fn panes(&self, site: Site) -> &Mutex<HashMap<u32, Arc<Pane>>> {
        match site {
            Site::Chzzk => &self.chzzk,
            Site::Soop => &self.soop,
            Site::Youtube => &self.youtube,
        }
    }

    fn pane(&self, site: Site, tab: u32, create: bool) -> Result<Option<Arc<Pane>>, String> {
        if tab == 0 {
            return Err(FAILED.into());
        }
        let mut panes = self.panes(site).lock().map_err(|_| FAILED)?;
        if create && !panes.contains_key(&tab) {
            if panes.len() >= MAX_TABS {
                return Err(FAILED.into());
            }
            panes.insert(tab, Arc::new(Pane { tab, ..Pane::default() }));
        }
        Ok(panes.get(&tab).cloned())
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Page {
    tab: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    sample: Option<yt::Sample>,
    site: Site,
    back: bool,
    forward: bool,
    available: bool,
    error: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<Destination>,
}

impl Pane {
    fn label(&self, site: Site) -> String {
        format!("{}-{}", site.label(), self.tab)
    }
    fn page(&self, site: Site, url: Option<&Url>, error: Option<&'static str>) -> Page {
        Page {
            tab: self.tab,
            sample: None,
            site,
            back: self.back.load(Ordering::Acquire),
            forward: self.forward.load(Ordering::Acquire),
            available: url.and_then(|u| site.target(u)).is_some(),
            error,
            target: None,
        }
    }
    fn notify(&self, app: &AppHandle, site: Site, url: Option<&Url>, error: Option<&'static str>) {
        if self.visible.load(Ordering::Acquire) {
            let _ = app.emit_to("main", EVENT, self.page(site, url, error));
        }
    }
}

// YouTube changes the URL without reloading the document. Observe WebView2's
// actual history, not a site's title, script message or DOM navigation hints.
#[cfg(windows)]
fn observe_history(view: &Webview, site: Site, pane: Arc<Pane>, nonce: String) -> Result<(), String> {
    use webview2_com::{CoTaskMemPWSTR, HistoryChangedEventHandler};
    use windows::core::{BOOL, PWSTR};
    let app = view.app_handle().clone();
    view.with_webview(move |wv| unsafe {
        let Ok(core) = wv.controller().CoreWebView2() else {
            return;
        };
        if site == Site::Youtube && yt_menu::listen(&core, app.clone(), pane.clone(), nonce).is_err() {
            tracing::warn!("YouTube Explore menu listener unavailable");
        }
        let mut token = 0;
        let _ = core.add_HistoryChanged(
            &HistoryChangedEventHandler::create(Box::new(move |sender, _| {
                let Some(core) = sender else { return Ok(()) };
                let mut back = BOOL::default();
                let mut forward = BOOL::default();
                core.CanGoBack(&mut back)?;
                core.CanGoForward(&mut forward)?;
                pane.back.store(back.as_bool(), Ordering::Release);
                pane.forward.store(forward.as_bool(), Ordering::Release);
                let mut source = PWSTR::null();
                core.Source(&mut source)?;
                let url = Url::parse(&CoTaskMemPWSTR::from(source).to_string()).ok();
                pane.notify(&app, site, url.as_ref(), None);
                Ok(())
            })),
            &mut token,
        );
    })
    .map_err(|_| FAILED.to_owned())
}

fn create(
    app: &AppHandle,
    site: Site,
    pane: &Arc<Pane>,
    start: Option<&str>,
) -> Result<Webview, String> {
    let home = match start {
        Some(value) => site.start_url(value).ok_or(FAILED)?,
        None => Url::parse(site.home()).map_err(|_| FAILED)?,
    };
    let nav = pane.clone();
    let nav_app = app.clone();
    let popup = pane.clone();
    let popup_app = app.clone();
    let loaded = pane.clone();
    let args = if site == Site::Chzzk {
        crate::streaming::browser_compat::BROWSER_ARGS
    } else {
        crate::browser_identity::BROWSER_ARGS
    };
    let builder = WebviewBuilder::new(pane.label(site), WebviewUrl::External(home))
        .data_directory(site.profile(app)?)
        .focused(false)
        .browser_extensions_enabled(false)
        .additional_browser_args(args)
        .on_navigation(move |url| {
            if site.allows(url) {
                return true;
            }
            nav.notify(&nav_app, site, None, Some(BLOCKED));
            false
        })
        .on_download(|_, _| false)
        .on_new_window(move |url, _| {
            // A VOD can open its own tab. Live and account popups navigate the
            // originating pane so returning from Live restores its history.
            if popup.visible.load(Ordering::Acquire) && site.allows(&url) {
                if site == Site::Youtube || (site == Site::Soop && url.host_str() == Some("vod.sooplive.com") && url.query().is_none()) {
                    if let Some(target) = site.target(&url) {
                        let _ = popup_app.emit_to(
                            "main",
                            "atsumi:explore-new-tab",
                            (popup.tab, target),
                        );
                        return NewWindowResponse::Deny;
                    }
                }
                let revision = popup.revision.load(Ordering::Acquire);
                let owner = popup.clone();
                let app = popup_app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(child) = app.get_webview(&owner.label(site)) {
                        if owner.visible.load(Ordering::Acquire)
                            && owner.revision.load(Ordering::Acquire) == revision
                        {
                            let _ = child.navigate(url);
                        }
                    }
                });
            } else {
                popup.notify(&popup_app, site, None, Some(BLOCKED));
            }
            NewWindowResponse::Deny
        })
        .on_page_load(move |view, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                *loaded.account_revision.lock().unwrap_or_else(|e| e.into_inner()) = site.account_revision(view.app_handle());
            }
            loaded.notify(view.app_handle(), site, Some(payload.url()), None);
        });
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let builder = match site {
        Site::Youtube => builder
            .initialization_script(yt_menu::script(&nonce))
            .initialization_script(include_str!("youtube/ad_filter.js")),
        Site::Chzzk => builder.initialization_script(include_str!("explore_ads.js")),
        Site::Soop => builder.initialization_script(include_str!("explore_ads.js"))
            .initialization_script(include_str!("soop/original_account.js")
                .replace("__ATSUMI_SOOP_ACCOUNT_NONCE__", "null")),
    };
    let view = app
        .get_window("main")
        .ok_or(FAILED)?
        .add_child(
            builder,
            tauri::LogicalPosition::new(-10000., -10000.),
            tauri::LogicalSize::new(1., 1.),
        )
        .map_err(|_| FAILED)?;
    #[cfg(windows)]
    observe_history(&view, site, pane.clone(), nonce)?;
    Ok(view)
}

#[cfg(windows)]
fn paint(view: &Webview, pane: Arc<Pane>, viewport: Option<NativeViewport>) -> Result<(), String> {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_8;
    use windows::{
        core::Interface,
        Win32::{
            Foundation::{HWND, RECT},
            UI::WindowsAndMessaging::{
                SetWindowPos, ShowWindow, SWP_NOACTIVATE, SWP_NOZORDER, SW_HIDE, SW_SHOWNA,
            },
        },
    };
    let scale = view.window().scale_factor().map_err(|_| FAILED)?;
    let size = view.window().inner_size().map_err(|_| FAILED)?;
    let revision = pane.revision.fetch_add(1, Ordering::AcqRel) + 1;
    let rect = viewport
        .filter(|v| v.visible && v.occlusions.is_empty())
        .and_then(|v| v.player);
    pane.visible.store(rect.is_some(), Ordering::Release);
    view.with_webview(move |wv| unsafe {
        if pane.revision.load(Ordering::Acquire) != revision {
            return;
        }
        let controller = wv.controller();
        let mut hwnd = HWND::default();
        if controller.ParentWindow(&mut hwnd).is_err() {
            return;
        }
        let audio = controller
            .CoreWebView2()
            .and_then(|core| core.cast::<ICoreWebView2_8>());
        let show = || -> Result<(), ()> {
            let r = rect.as_ref().ok_or(())?;
            let x = (r.x * scale).round().max(0.) as i32;
            let y = (r.y * scale).round().max(0.) as i32;
            let w = ((r.x + r.width) * scale).round().min(size.width as f64) as i32 - x;
            let h = ((r.y + r.height) * scale).round().min(size.height as f64) as i32 - y;
            if w < 1 || h < 1 {
                return Err(());
            }
            SetWindowPos(hwnd, None, x, y, w, h, SWP_NOACTIVATE | SWP_NOZORDER).map_err(|_| ())?;
            controller
                .SetBounds(RECT {
                    left: 0,
                    top: 0,
                    right: w,
                    bottom: h,
                })
                .map_err(|_| ())?;
            if pane.revision.load(Ordering::Acquire) != revision {
                return Err(());
            }
            controller.SetIsVisible(true).map_err(|_| ())?;
            let _ = ShowWindow(hwnd, SW_SHOWNA);
            if let Ok(a) = &audio {
                let _ = a.SetIsMuted(false);
            }
            Ok(())
        };
        if show().is_err() {
            if let Ok(a) = audio {
                let _ = a.SetIsMuted(true);
            }
            let _ = controller.SetIsVisible(false);
            let _ = ShowWindow(hwnd, SW_HIDE);
        }
    })
    .map_err(|_| FAILED.into())
}

#[cfg(not(windows))]
fn paint(_: &Webview, _: Arc<Pane>, _: Option<NativeViewport>) -> Result<(), String> {
    Err(FAILED.into())
}

#[tauri::command]
pub(crate) async fn official_explore(
    window: Webview,
    state: tauri::State<'_, Explore>,
    site: Site,
    action: Action,
    viewport: Option<NativeViewport>,
    tab: Option<u32>,
    start: Option<String>,
) -> Result<Page, String> {
    let app = window.app_handle();
    if !crate::frontend_origin::trusted_main(
        window.label(),
        &window.url().map_err(|_| FAILED)?,
        cfg!(debug_assertions),
        app.config().build.dev_url.as_ref(),
    ) {
        return Err(FAILED.into());
    }
    let tab = tab.unwrap_or(0);
    if action == Action::Present {
        viewport.as_ref().ok_or(FAILED)?.validate()?;
    }
    let Some(pane) = state.pane(site, tab, action == Action::Present)? else {
        if matches!(action, Action::Hide | Action::Close) {
            return Ok(Pane {
                tab,
                ..Pane::default()
            }
            .page(site, None, None));
        }
        return Err(FAILED.into());
    };
    let label = pane.label(site);
    if action == Action::Close {
        pane.visible.store(false, Ordering::Release);
        pane.revision.fetch_add(1, Ordering::AcqRel);
        if let Some(view) = app.get_webview(&label) {
            view.close().map_err(|_| FAILED)?;
        }
        state.panes(site).lock().map_err(|_| FAILED)?.remove(&tab);
        return Ok(pane.page(site, None, None));
    }
    let view = match app.get_webview(&label) {
        Some(v) => v,
        None if action == Action::Present => create(app, site, &pane, start.as_deref())?,
        None if action == Action::Hide => return Ok(pane.page(site, None, None)),
        None => return Err(FAILED.into()),
    };
    if action != Action::Present && action != Action::Hide && !pane.visible.load(Ordering::Acquire)
    {
        return Err(FAILED.into());
    }
    match action {
        Action::Close => unreachable!(),
        Action::Sample => {
            let before = view.url().map_err(|_| FAILED)?;
            let mut result = pane.page(site, Some(&before), None);
            if site.can_sample(&before) {
                let revision = pane.revision.load(Ordering::Acquire);
                let account = *pane.account_revision.lock().unwrap_or_else(|e| e.into_inner());
                let sample = yt::read(&view, site).await;
                if pane.visible.load(Ordering::Acquire)
                    && pane.revision.load(Ordering::Acquire) == revision
                    && view.url().ok().as_ref() == Some(&before)
                {
                    result.target = site.live_target(&before);
                    // A stale/background document must not reverse a newer login or logout.
                    if let (Some(expected), Some(value)) = (account, sample.as_ref().and_then(|s| s.authenticated)) {
                        let mut current = pane.account_revision.lock().unwrap_or_else(|e| e.into_inner());
                        if *current == account && pane.revision.load(Ordering::Acquire) == revision {
                            *current = site.account_observation(view.app_handle(), expected, value);
                        }
                    }
                    result.sample = sample.and_then(|s| s.checked_for(site, &before));
                }
            }
            return Ok(result);
        }
        Action::Present => paint(&view, pane.clone(), viewport)?,
        Action::Hide => {
            paint(&view, pane.clone(), None)?;
            // Never touch the separate live/recording receivers.
            let _ = view
                .eval("document.querySelectorAll('video,audio').forEach(element=>element.pause())");
        }
        Action::Home => view
            .navigate(site.home().parse().map_err(|_| FAILED)?)
            .map_err(|_| FAILED)?,
        Action::Reload => view.reload().map_err(|_| FAILED)?,
        Action::Back | Action::Forward => {
            #[cfg(windows)]
            view.with_webview(move |wv| unsafe {
                if let Ok(core) = wv.controller().CoreWebView2() {
                    let _ = if action == Action::Back {
                        core.GoBack()
                    } else {
                        core.GoForward()
                    };
                }
            })
            .map_err(|_| FAILED)?;
        }
    }
    Ok(pane.page(site, view.url().ok().as_ref(), None))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn tabs_are_independent_even_with_identical_ids() {
        let state = Explore::default();
        let mut labels = std::collections::HashSet::new();
        for site in [Site::Chzzk, Site::Soop, Site::Youtube] {
            assert!(state.pane(site, 1, false).unwrap().is_none());
            for id in 1..=MAX_TABS as u32 {
                let pane = state.pane(site, id, true).unwrap().unwrap();
                assert!(labels.insert(pane.label(site)));
            }
            assert!(state.pane(site, 25, true).is_err());
            assert!(state.pane(site, 0, true).is_err());
        }
    }

    #[test]
    fn soop_home_allows_account_proof_without_media_or_title() {
        let home = Url::parse(Site::Soop.home()).unwrap();
        assert!(Site::Soop.can_sample(&home));
        assert!(!Site::Soop.content_page(&home));
        assert!(Site::Soop.live_target(&home).is_none());
        assert!(!Site::Soop.can_sample(&Url::parse("https://login.sooplive.com/").unwrap()));
        assert!(!Site::Soop.can_sample(&Url::parse("https://www.sooplive.com.evil.test/").unwrap()));
    }

    #[test]
    fn only_explicit_live_routes_trigger_a_handoff() {
        for site in [Site::Chzzk, Site::Soop] {
            assert!(!site.content_page(&Url::parse(site.home()).unwrap()));
        }
        let ch = "0123456789abcdef0123456789abcdef";
        for (site, url) in [
            (Site::Chzzk, format!("https://chzzk.naver.com/live/{ch}?from=home")),
            (Site::Soop, "https://play.sooplive.com/demo/1234".to_string()),
            (Site::Soop, "https://play.sooplive.com/demo".to_string()),
        ] {
            assert!(site.live_target(&Url::parse(&url).unwrap()).is_some());
        }
        for url in [
            format!("https://chzzk.naver.com/{ch}"), format!("https://chzzk.naver.com/live/{ch}?chat=true"),
            "https://chzzk.naver.com/video/123".into(), "https://chzzk.naver.com/clips/abcdef".into(),
            "https://ch.sooplive.com/demo".into(), "https://vod.sooplive.com/player/123".into(),
            "https://play.sooplive.com/demo/embed".into(), "https://play.sooplive.com/clip/123".into(),
            "https://catch.sooplive.com/demo".into(), "https://play.sooplive.com.evil.invalid/demo".into()
        ] {
            for site in [Site::Chzzk,Site::Soop,Site::Youtube] {
                assert!(site.live_target(&Url::parse(&url).unwrap()).is_none());
            }
        }
        assert!(Site::Soop.start_url("https://vod.sooplive.com/player/123").is_some());
        assert!(Site::Soop.start_url("https://vod.sooplive.com/player/123?ref=bad").is_none());
        assert!(Site::Soop.start_url("https://ch.sooplive.com/abc").is_none());
    }

    #[test]
    fn home_documents_and_popups_are_provider_local() {
        let sites = [Site::Youtube, Site::Soop, Site::Chzzk];
        for site in sites {
            for other in sites {
                let url = Url::parse(other.home()).unwrap();
                assert_eq!(site.allows(&url), site == other);
                assert!(site.target(&url).is_none());
            }
            for bad in [
                "https://www.youtube.com.evil.test/",
                "http://www.sooplive.com/",
                "https://www.sooplive.com:9443/",
                "https://name@chzzk.naver.com/",
                "https://chzzk.naver.com.example.org/",
                "javascript:void(0)",
                "file:///C:/test",
                "tauri://localhost",
                "http://127.0.0.1:1420",
                "about:blank",
            ] {
                let url = Url::parse(bad).unwrap();
                assert!(!site.allows(&url));
                assert!(site.target(&url).is_none());
            }
        }
    }
    #[test]
    fn official_search_and_account_return_paths_cannot_be_opened_as_a_video() {
        for (site, url) in [
            (
                Site::Youtube,
                "https://accounts.google.com/signin?v=abcdefghijk",
            ),
            (Site::Soop, "https://search.sooplive.com/?query=example"),
            (
                Site::Chzzk,
                "https://nid.naver.com/nidlogin.login?url=example",
            ),
            (
                Site::Youtube,
                "https://www.youtube.com/watch?v=abcdefghijk&v=ABCDEFGHIJK",
            ),
        ] {
            let url = Url::parse(url).unwrap();
            assert!(site.allows(&url));
            assert!(site.target(&url).is_none());
        }
    }
    #[test]
    fn passes_only_canonical_targets_after_user_handoff() {
        for (site, url, expected) in [
            (
                Site::Youtube,
                "https://www.youtube.com/watch?v=abcdefghijk&list=private",
                "https://www.youtube.com/watch?v=abcdefghijk",
            ),
            (
                Site::Youtube,
                "https://www.youtube.com/shorts/abcdefghijk?feature=test",
                "https://www.youtube.com/watch?v=abcdefghijk",
            ),
            (
                Site::Soop,
                "https://play.sooplive.com/Example/123",
                "https://play.sooplive.com/example",
            ),
            (
                Site::Soop,
                "https://vod.sooplive.com/player/124?ref=test",
                "https://vod.sooplive.com/player/124",
            ),
            (
                Site::Chzzk,
                "https://chzzk.naver.com/live/0123456789abcdef0123456789abcdef?from=example",
                "https://chzzk.naver.com/live/0123456789abcdef0123456789abcdef",
            ),
        ] {
            let url = Url::parse(url).unwrap();
            let pane = Pane::default();
            let page = serde_json::to_value(pane.page(site, Some(&url), None)).unwrap();
            assert_eq!(page["available"], true);
            assert!(page.get("target").is_none());
            let target = serde_json::to_value(site.target(&url).unwrap()).unwrap();
            assert_eq!(target["url"], expected);
        }
    }
}
