//! Deterministic classification of verified public URLs by site role
//! (official retail/support store, original viewer/gallery/archive, reference,
//! or social repost). Classifies only observed URLs; never fabricates links.
use tauri::Url;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum SiteRole {
    Store,
    Viewer,
    Reference,
    Other,
    Social,
}

impl SiteRole {
    pub(crate) fn is_primary_source(self) -> bool {
        matches!(self, Self::Store | Self::Viewer)
    }

    pub(crate) fn label_ko(self) -> &'static str {
        match self {
            Self::Store => "판매·후원",
            Self::Viewer => "원본 열람",
            Self::Reference => "작품 정보",
            Self::Other => "일반 웹",
            Self::Social => "SNS·공유",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct SiteInfo {
    pub role: SiteRole,
    pub name: &'static str,
    pub in_app: bool,
}

fn host_matches(host: &str, domain: &str) -> bool {
    host == domain
        || host
            .strip_suffix(domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

pub(crate) fn is_x_host(url: &Url) -> bool {
    url.host_str().is_some_and(|raw| {
        let host = raw.to_ascii_lowercase();
        host_matches(&host, "x.com") || host_matches(&host, "twitter.com")
    })
}

pub(crate) fn normalized_site_host(url: &Url) -> String {
    let mut host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    for prefix in ["www.", "m.", "mobile."] {
        if let Some(stripped) = host.strip_prefix(prefix) {
            if stripped.contains('.') {
                host = stripped.to_owned();
                break;
            }
        }
    }
    if host == "twitter.com" {
        "x.com".to_owned()
    } else {
        host
    }
}

fn in_app_supported(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    let path = url.path();
    let non_root = path.len() > 1;
    if host_matches(&host, "pixiv.net") {
        let lower = path.to_ascii_lowercase();
        return lower.contains("/artworks/")
            || lower.contains("/users/")
            || lower.starts_with("/i/")
            || lower.starts_with("/u/")
            || lower.ends_with("/member_illust.php")
            || lower.ends_with("/member.php");
    }
    if host_matches(&host, "hitomi.la") {
        return path.ends_with(".html")
            && matches!(
                path.trim_start_matches('/').split('/').next(),
                Some(
                    "galleries"
                        | "reader"
                        | "doujinshi"
                        | "manga"
                        | "cg"
                        | "gamecg"
                        | "anime"
                        | "imageset"
                )
            );
    }
    if host == "danbooru.donmai.us" {
        return path.starts_with("/posts/") || path.starts_with("/post/show/");
    }
    if host_matches(&host, "youtube.com") || host_matches(&host, "youtu.be") {
        return non_root
            && (path.starts_with("/watch")
                || path.starts_with("/shorts/")
                || path.starts_with("/live/")
                || path.starts_with("/playlist")
                || path.starts_with("/@")
                || path.starts_with("/channel/")
                || host_matches(&host, "youtu.be"));
    }
    if host_matches(&host, "sooplive.com")
        || host_matches(&host, "sooplive.co.kr")
        || host_matches(&host, "afreecatv.com")
    {
        return non_root;
    }
    if host == "chzzk.naver.com" {
        return non_root;
    }
    if host_matches(&host, "pinterest.com") {
        return path.starts_with("/pin/");
    }
    if host_matches(&host, "x.com") || host_matches(&host, "twitter.com") {
        return non_root;
    }
    false
}

/// Recognizes additional booru / rule34 / doujin-reader / gallery mirrors by
/// explicit domain tokens (e.g., `*booru*`, `*rule34*`, `*hentai*`, `*doujin*`)
/// when not in the explicit named table.
fn pattern_viewer_name(host: &str) -> Option<&'static str> {
    let label = host.trim_start_matches("www.").split('.').next().unwrap_or("");
    if label.contains("booru") {
        return Some("Booru");
    }
    if label.contains("rule34") || label == "r34" {
        return Some("Rule34");
    }
    if label.contains("hentai") || label.contains("doujin") || label.contains("hitomi") {
        return Some("갤러리 열람");
    }
    None
}

pub(crate) fn classify_url(url: &Url) -> SiteInfo {
    let Some(raw_host) = url.host_str() else {
        return SiteInfo {
            role: SiteRole::Other,
            name: "",
            in_app: false,
        };
    };
    let host = raw_host.to_ascii_lowercase();
    let in_app = in_app_supported(url);

    // 1. Official retail stores, doujin marketplaces, e-book platforms, creator memberships
    const STORES: &[(&str, &str)] = &[
        // Doujin / digital / adult / indie retail
        ("ci-en.dlsite.com", "Ci-en"),
        ("ci-en.net", "Ci-en"),
        ("dlsite.com", "DLsite"),
        ("dmm.co.jp", "FANZA / DMM"),
        ("dmm.com", "DMM"),
        ("fanza.com", "FANZA"),
        ("booth.pm", "BOOTH"),
        ("melonbooks.co.jp", "Melonbooks"),
        ("toranoana.jp", "Toranoana"),
        ("getchu.com", "Getchu"),
        ("digiket.com", "DiGiket"),
        ("gyutto.com", "Gyutto"),
        ("komiflo.com", "Komiflo"),
        ("fakku.net", "FAKKU"),
        ("jlist.com", "J-List"),
        ("jastusa.com", "JAST"),
        ("denpasoft.com", "Denpasoft"),
        ("mangagamer.com", "MangaGamer"),
        ("kaguragames.com", "Kagura Games"),
        // Creator support / membership / commissions
        ("fanbox.cc", "PIXIV FANBOX"),
        ("fantia.jp", "Fantia"),
        ("patreon.com", "Patreon"),
        ("subscribestar.adult", "SubscribeStar"),
        ("subscribestar.com", "SubscribeStar"),
        ("gumroad.com", "Gumroad"),
        ("skeb.jp", "Skeb"),
        ("ko-fi.com", "Ko-fi"),
        ("buymeacoffee.com", "Buy Me a Coffee"),
        ("boosty.to", "Boosty"),
        ("enty.jp", "Enty"),
        ("unifans.io", "UniFans"),
        ("afdian.com", "Afdian"),
        ("afdian.net", "Afdian"),
        ("postype.com", "포스타입"),
        ("crepe.cm", "크레페"),
        ("vgen.co", "VGen"),
        // Books / manga / webtoons / games (JP / Global)
        ("bookwalker.jp", "BOOK☆WALKER"),
        ("cmoa.jp", "Comic Seymour"),
        ("renta.papy.co.jp", "Renta!"),
        ("ebookjapan.yahoo.co.jp", "ebookjapan"),
        ("mechacomic.jp", "Mecha Comic"),
        ("piccoma.com", "Piccoma"),
        ("comic-walker.com", "ComicWalker"),
        ("shonenjumpplus.com", "Jump+"),
        ("pocket.shonenmagazine.com", "Magapoke"),
        ("sunday-webry.com", "Sunday Webry"),
        ("tonarinoyj.jp", "Tonari no Young Jump"),
        ("store.steampowered.com", "Steam"),
        ("itch.io", "itch.io"),
        ("amazon.co.jp", "Amazon JP"),
        ("amazon.com", "Amazon"),
        ("amzn.to", "Amazon"),
        ("amzn.asia", "Amazon"),
        ("animate-onlineshop.jp", "Animate"),
        ("suruga-ya.jp", "Suruga-ya"),
        ("mandarake.co.jp", "Mandarake"),
        ("amiami.com", "AmiAmi"),
        ("amiami.jp", "AmiAmi"),
        ("goodsmile.info", "Good Smile"),
        ("goodsmile.com", "Good Smile"),
        ("gamers.co.jp", "Gamers"),
        ("books.rakuten.co.jp", "Rakuten Books"),
        ("rakuten.co.jp", "Rakuten"),
        // Korean official webtoon / e-book / book stores
        ("ridibooks.com", "리디북스"),
        ("bomtoon.com", "봄툰"),
        ("lezhin.com", "레진코믹스"),
        ("mrblue.com", "미스터블루"),
        ("series.naver.com", "네이버 시리즈"),
        ("comic.naver.com", "네이버 웹툰"),
        ("page.kakao.com", "카카오페이지"),
        ("webtoon.kakao.com", "카카오웹툰"),
        ("toptoon.com", "탑툰"),
        ("toomics.com", "투믹스"),
        ("aladin.co.kr", "알라딘"),
        ("yes24.com", "예스24"),
        ("kyobobook.co.kr", "교보문고"),
        ("munpia.com", "문피아"),
        ("novelpia.com", "노벨피아"),
    ];
    for &(domain, name) in STORES {
        if host_matches(&host, domain) {
            return SiteInfo {
                role: SiteRole::Store,
                name,
                in_app,
            };
        }
    }

    // 2. Original viewer, booru, doujin gallery, archive, and direct media platforms
    const VIEWERS: &[(&str, &str)] = &[
        // Built-in & major art / booru platforms
        ("pixiv.net", "Pixiv"),
        ("pixiv.me", "Pixiv"),
        ("hitomi.la", "Hitomi"),
        ("danbooru.donmai.us", "Danbooru"),
        ("safebooru.donmai.us", "Danbooru"),
        ("danbooru.me", "Danbooru"),
        ("aibooru.online", "AIBooru"),
        ("gelbooru.com", "Gelbooru"),
        ("gelbooru.org", "Gelbooru"),
        ("rule34.xxx", "Rule34"),
        ("rule34.paheal.net", "Rule34"),
        ("rule34.us", "Rule34"),
        ("rule34.xyz", "Rule34"),
        ("rule34.world", "Rule34"),
        ("rule34video.com", "Rule34Video"),
        ("r34.app", "Rule34"),
        ("yande.re", "yande.re"),
        ("konachan.com", "Konachan"),
        ("konachan.net", "Konachan"),
        ("sankakucomplex.com", "Sankaku"),
        ("safebooru.org", "Safebooru"),
        ("realbooru.com", "Realbooru"),
        ("xbooru.com", "XBooru"),
        ("tbib.org", "TBIB"),
        ("hypnohub.net", "HypnoHub"),
        ("derpibooru.org", "Derpibooru"),
        ("e621.net", "e621"),
        ("e926.net", "e926"),
        ("zerochan.net", "Zerochan"),
        ("e-shuushuu.net", "E-Shuushuu"),
        ("anime-pictures.net", "Anime-Pictures"),
        ("minitokyo.net", "MiniTokyo"),
        // Doujin / CG / manga direct-read galleries (Hitomi, ~era, ~paw, E-Hentai, nHentai, etc.)
        ("hentaiera.com", "HentaiEra"),
        ("hentaipaw.com", "HentaiPaw"),
        ("e-hentai.org", "E-Hentai"),
        ("exhentai.org", "ExHentai"),
        ("nhentai.net", "nHentai"),
        ("nhentai.to", "nHentai"),
        ("nhentai.xxx", "nHentai"),
        ("nhentai.website", "nHentai"),
        ("imhentai.xxx", "IMHentai"),
        ("hentaifox.com", "HentaiFox"),
        ("hentairox.com", "HentaiRox"),
        ("hentai2read.com", "Hentai2Read"),
        ("hentainexus.com", "HentaiNexus"),
        ("hentaizap.com", "HentaiZap"),
        ("hentaienvy.com", "HentaiEnvy"),
        ("hentai.name", "Hentai.name"),
        ("simply-hentai.com", "Simply Hentai"),
        ("tsumino.com", "Tsumino"),
        ("pururin.to", "Pururin"),
        ("pururin.me", "Pururin"),
        ("asmhentai.com", "ASMHentai"),
        ("3hentai.net", "3Hentai"),
        ("9hentai.to", "9Hentai"),
        ("9hentai.com", "9Hentai"),
        ("doujins.com", "Doujins"),
        ("hdoujin.org", "HDoujin"),
        ("koushoku.org", "Koushoku"),
        ("luscious.net", "Luscious"),
        ("multporn.net", "Multporn"),
        ("allporncomic.com", "AllPornComic"),
        ("8muses.com", "8muses"),
        ("anchira.to", "Anchira"),
        ("koharu.to", "Koharu"),
        ("schale.network", "Schale"),
        ("niyaniya.moe", "Niyaniya"),
        // Creator archives & manga readers
        ("kemono.su", "Kemono"),
        ("kemono.cr", "Kemono"),
        ("kemono.party", "Kemono"),
        ("coomer.su", "Coomer"),
        ("coomer.st", "Coomer"),
        ("coomer.party", "Coomer"),
        ("nekohouse.su", "Nekohouse"),
        ("poipiku.com", "Poipiku"),
        ("privatter.net", "Privatter"),
        ("privatter.me", "Privatter"),
        ("mangadex.org", "MangaDex"),
        ("dynasty-scans.com", "Dynasty"),
        ("bato.to", "Bato.to"),
        ("bato.si", "Bato.to"),
        ("xbato.com", "Bato.to"),
        ("comick.io", "ComicK"),
        ("comick.cc", "ComicK"),
        ("toonily.com", "Toonily"),
        ("manga18fx.com", "Manga18fx"),
        ("manhwa18.com", "Manhwa18"),
        ("webtoons.com", "WEBTOON"),
        ("cubari.moe", "Cubari"),
        ("sukebei.nyaa.si", "Nyaa"),
        ("nyaa.si", "Nyaa"),
        // Video / illustration / streaming platforms
        ("youtube.com", "YouTube"),
        ("youtu.be", "YouTube"),
        ("seiga.nicovideo.jp", "Niconico Seiga"),
        ("nicovideo.jp", "Niconico"),
        ("bilibili.com", "Bilibili"),
        ("artstation.com", "ArtStation"),
        ("deviantart.com", "DeviantArt"),
        ("newgrounds.com", "Newgrounds"),
        ("furaffinity.net", "FurAffinity"),
        ("inkbunny.net", "Inkbunny"),
        ("vimeo.com", "Vimeo"),
        ("iwara.tv", "Iwara"),
        ("hanime.tv", "hanime"),
        ("hentaihaven.xxx", "HentaiHaven"),
        ("sooplive.com", "SOOP"),
        ("sooplive.co.kr", "SOOP"),
        ("afreecatv.com", "SOOP"),
        ("chzzk.naver.com", "CHZZK"),
        ("pawoo.net", "Pawoo"),
        ("baraag.net", "Baraag"),
        ("misskey.io", "Misskey"),
        ("bsky.app", "Bluesky"),
        ("lofter.com", "LOFTER"),
    ];
    for &(domain, name) in VIEWERS {
        if host_matches(&host, domain) {
            return SiteInfo {
                role: SiteRole::Viewer,
                name,
                in_app,
            };
        }
    }

    // 3. Work databases, encyclopedias, creator link hubs
    const REFERENCES: &[(&str, &str)] = &[
        ("vndb.org", "VNDB"),
        ("anilist.co", "AniList"),
        ("myanimelist.net", "MyAnimeList"),
        ("bgm.tv", "Bangumi"),
        ("bangumi.tv", "Bangumi"),
        ("animenewsnetwork.com", "ANN"),
        ("namu.wiki", "나무위키"),
        ("wikipedia.org", "Wikipedia"),
        ("dic.pixiv.net", "Pixiv 백과사전"),
        ("lit.link", "lit.link"),
        ("linktr.ee", "Linktree"),
        ("potofu.me", "potofu"),
        ("profcard.info", "Profcard"),
        ("carrd.co", "Carrd"),
        ("bento.me", "Bento"),
        ("linkfly.to", "Linkfly"),
        ("bio.link", "Bio.link"),
        ("beacons.ai", "Beacons"),
        ("allmylinks.com", "AllMyLinks"),
    ];
    for &(domain, name) in REFERENCES {
        if host_matches(&host, domain) {
            return SiteInfo {
                role: SiteRole::Reference,
                name,
                in_app,
            };
        }
    }

    // 4. Social feeds, pins, and common repost platforms
    const SOCIAL: &[(&str, &str)] = &[
        ("x.com", "X"),
        ("twitter.com", "X"),
        ("pinterest.com", "Pinterest"),
        ("pin.it", "Pinterest"),
        ("tiktok.com", "TikTok"),
        ("instagram.com", "Instagram"),
        ("facebook.com", "Facebook"),
        ("fb.com", "Facebook"),
        ("threads.net", "Threads"),
        ("reddit.com", "Reddit"),
        ("redd.it", "Reddit"),
        ("tumblr.com", "Tumblr"),
        ("weibo.com", "Weibo"),
        ("imgur.com", "Imgur"),
        ("9gag.com", "9GAG"),
        ("knowyourmeme.com", "Know Your Meme"),
    ];
    for &(domain, name) in SOCIAL {
        if host_matches(&host, domain) {
            return SiteInfo {
                role: SiteRole::Social,
                name,
                in_app,
            };
        }
    }

    // 5. Fallback pattern recognition for additional booru / rule34 / doujin-viewer mirrors
    if let Some(name) = pattern_viewer_name(&host) {
        return SiteInfo {
            role: SiteRole::Viewer,
            name,
            in_app,
        };
    }

    SiteInfo {
        role: SiteRole::Other,
        name: "",
        in_app,
    }
}

/// Returns true when a URL points to a non-trivial page on a known Store or
/// Viewer domain (excluding bare homepages, login/cart/search/help pages).
pub(crate) fn is_direct_store_or_viewer_target(url: &Url) -> bool {
    let info = classify_url(url);
    if !info.role.is_primary_source() {
        return false;
    }
    let path = url.path();
    if path.is_empty() || path == "/" {
        return false;
    }
    let lower = path.to_ascii_lowercase();
    let segments = lower.trim_matches('/').split('/').collect::<Vec<_>>();
    if segments.iter().any(|seg| {
        matches!(
            *seg,
            "login"
                | "signin"
                | "signup"
                | "register"
                | "logout"
                | "cart"
                | "checkout"
                | "basket"
                | "search"
                | "help"
                | "faq"
                | "terms"
                | "privacy"
                | "about"
                | "contact"
                | "support"
                | "settings"
                | "account"
                | "mypage"
                | "ranking"
                | "rankings"
                | "tags"
                | "categories"
        )
    }) {
        return false;
    }
    true
}

/// Canonical deduplication key for comparing observed URLs without mutating
/// the original URL itself.
pub(crate) fn canonical_dedup_key(url: &Url) -> String {
    let mut host = url.host_str().unwrap_or_default().to_ascii_lowercase();
    for prefix in ["www.", "m.", "mobile."] {
        if let Some(stripped) = host.strip_prefix(prefix) {
            if stripped.contains('.') {
                host = stripped.to_owned();
                break;
            }
        }
    }
    if host == "twitter.com" {
        host = "x.com".to_owned();
    }
    let path = url.path().trim_end_matches('/');
    let mut params = url
        .query_pairs()
        .filter(|(k, _)| {
            let lower = k.to_ascii_lowercase();
            !(lower.starts_with("utm_")
                || matches!(
                    lower.as_str(),
                    "ref"
                        | "ref_src"
                        | "ref_url"
                        | "fbclid"
                        | "gclid"
                        | "s"
                        | "t"
                        | "locale"
                        | "hl"
                ))
        })
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>();
    params.sort();
    if params.is_empty() {
        format!("{host}{path}")
    } else {
        format!("{host}{path}?{}", params.join("&"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_retail_stores_viewers_references_and_social_truthfully() {
        for (raw, role, name, in_app) in [
            (
                "https://www.dlsite.com/maniax/work/=/product_id/RJ01234567.html",
                SiteRole::Store,
                "DLsite",
                false,
            ),
            (
                "https://www.dmm.co.jp/dc/doujin/-/detail/=/cid=d_123456/",
                SiteRole::Store,
                "FANZA / DMM",
                false,
            ),
            (
                "https://creator.booth.pm/items/5551234",
                SiteRole::Store,
                "BOOTH",
                false,
            ),
            (
                "https://artist.fanbox.cc/posts/777777",
                SiteRole::Store,
                "PIXIV FANBOX",
                false,
            ),
            (
                "https://fantia.jp/posts/999999",
                SiteRole::Store,
                "Fantia",
                false,
            ),
            (
                "https://ci-en.dlsite.com/creator/1234/article/5678",
                SiteRole::Store,
                "Ci-en",
                false,
            ),
            (
                "https://ridibooks.com/books/1234567890",
                SiteRole::Store,
                "리디북스",
                false,
            ),
            (
                "https://www.pixiv.net/artworks/151270214",
                SiteRole::Viewer,
                "Pixiv",
                true,
            ),
            (
                "https://hitomi.la/galleries/424242.html",
                SiteRole::Viewer,
                "Hitomi",
                true,
            ),
            (
                "https://danbooru.donmai.us/posts/123456",
                SiteRole::Viewer,
                "Danbooru",
                true,
            ),
            (
                "https://rule34.xxx/index.php?page=post&s=view&id=9999",
                SiteRole::Viewer,
                "Rule34",
                false,
            ),
            (
                "https://hentaiera.com/gallery/123456/",
                SiteRole::Viewer,
                "HentaiEra",
                false,
            ),
            (
                "https://hentaipaw.com/articles/123456",
                SiteRole::Viewer,
                "HentaiPaw",
                false,
            ),
            (
                "https://e-hentai.org/g/123456/abcdef0123/",
                SiteRole::Viewer,
                "E-Hentai",
                false,
            ),
            (
                "https://e621.net/posts/123456",
                SiteRole::Viewer,
                "e621",
                false,
            ),
            (
                "https://mangadex.org/title/abcd-1234",
                SiteRole::Viewer,
                "MangaDex",
                false,
            ),
            (
                "https://custombooru.example/posts/42",
                SiteRole::Viewer,
                "Booru",
                false,
            ),
            (
                "https://vndb.org/v12345",
                SiteRole::Reference,
                "VNDB",
                false,
            ),
            (
                "https://x.com/artist/status/123456789",
                SiteRole::Social,
                "X",
                true,
            ),
            (
                "https://www.pinterest.com/pin/621004236103700020/",
                SiteRole::Social,
                "Pinterest",
                true,
            ),
            ("https://example.org/blog/post", SiteRole::Other, "", false),
        ] {
            let url = Url::parse(raw).unwrap();
            let info = classify_url(&url);
            assert_eq!(info.role, role, "{raw}");
            assert_eq!(info.name, name, "{raw}");
            assert_eq!(info.in_app, in_app, "{raw}");
        }
    }

    #[test]
    fn direct_store_or_viewer_target_filters_generic_nav_and_keeps_work_pages() {
        assert!(is_direct_store_or_viewer_target(
            &Url::parse("https://www.dlsite.com/maniax/work/=/product_id/RJ01234567.html").unwrap()
        ));
        assert!(is_direct_store_or_viewer_target(
            &Url::parse("https://www.pixiv.net/artworks/151270214").unwrap()
        ));
        assert!(is_direct_store_or_viewer_target(
            &Url::parse("https://hentaiera.com/gallery/123456/").unwrap()
        ));
        assert!(is_direct_store_or_viewer_target(
            &Url::parse("https://hentaipaw.com/articles/123456").unwrap()
        ));
        assert!(is_direct_store_or_viewer_target(
            &Url::parse("https://rule34.xxx/index.php?page=post&s=view&id=9999").unwrap()
        ));
        for raw in [
            "https://www.dlsite.com/",
            "https://www.dlsite.com/maniax/login",
            "https://www.pixiv.net/search?q=test",
            "https://booth.pm/cart",
            "https://example.org/products/123",
        ] {
            assert!(
                !is_direct_store_or_viewer_target(&Url::parse(raw).unwrap()),
                "{raw}"
            );
        }
    }

    #[test]
    fn canonical_dedup_key_merges_tracking_and_mobile_aliases_without_mutating_ids() {
        let a = Url::parse("https://www.pixiv.net/artworks/12345/?utm_source=x&ref=abc").unwrap();
        let b = Url::parse("https://pixiv.net/artworks/12345#top").unwrap();
        assert_eq!(canonical_dedup_key(&a), canonical_dedup_key(&b));
        let c = Url::parse("https://www.dlsite.com/maniax/work/=/product_id/RJ111.html").unwrap();
        let d = Url::parse("https://www.dlsite.com/maniax/work/=/product_id/RJ222.html").unwrap();
        assert_ne!(canonical_dedup_key(&c), canonical_dedup_key(&d));
        assert!(is_x_host(&Url::parse("https://x.com/user/status/1").unwrap()));
        assert!(is_x_host(&Url::parse("https://mobile.twitter.com/user/status/1").unwrap()));
        assert!(!is_x_host(&Url::parse("https://hentaipaw.com/articles/1").unwrap()));
    }
}
