//! Read through the PC's existing platform clients. No exported session,
//! arbitrary target URL, external HTML or generic web proxy.
use crate::{pinterest, pinterest_session::PinterestSession, pixiv, x_feed};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Manager};

#[derive(Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub(super) enum Source {
    Pixiv,
    Pinterest,
    X,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Browse {
    platform: Source,
    feed: String,
    #[serde(default)]
    query: String,
    page: u32,
    cursor: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Image {
    platform: Source,
    id: String,
    page: u32,
    generation: u64,
    thumbnail: bool,
}
fn valid_id(s: &str) -> bool {
    !s.is_empty() && !s.starts_with('0') && s.len() <= 25 && s.bytes().all(|b| b.is_ascii_digit())
}
impl Browse {
    fn valid(&self) -> bool {
        (1..=100).contains(&self.page)
            && self.query.chars().count() <= 120
            && !self.query.chars().any(char::is_control)
            && self.cursor.as_deref().is_none_or(|v| {
                self.page > 1
                    && !v.is_empty()
                    && v.len() <= 96
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b':'))
            })
            && match self.platform {
                Source::X => {
                    matches!(self.feed.as_str(), "web" | "likes" | "xmarks")
                        && self.query.is_empty()
                }
                _ => {
                    self.feed == "web"
                        || (self.feed == "work"
                            && valid_id(&self.query)
                            && self.page == 1
                            && self.cursor.is_none())
                }
            }
    }
}
fn pixiv_preference(view: &tauri::Webview) -> Result<bool, String> {
    let current = view.url().map_err(|_| "PC 화면을 확인해 주세요.")?;
    if !crate::frontend_origin::trusted_main(
        view.label(),
        &current,
        cfg!(debug_assertions),
        view.app_handle().config().build.dev_url.as_ref(),
    ) {
        return Err("PC 화면을 확인해 주세요.".into());
    }
    let origin = json!(current.origin().ascii_serialization());
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    view.eval_with_callback(format!("location.origin==={origin}?localStorage.getItem('atsumi.pixiv.safe-only.v1')==='true':null"),move|v|{let _=tx.send(v);}).map_err(|_|"PC 설정을 읽지 못했습니다.")?;
    rx.recv_timeout(std::time::Duration::from_secs(5))
        .ok()
        .and_then(|v| serde_json::from_str::<bool>(&v).ok())
        .ok_or_else(|| "PC 설정을 읽지 못했습니다.".into())
}
// Project only the fields used by the mobile UI. Exclude media URLs, account
// registry, request headers, profile paths and site-specific continuation plans.
fn post_card(v: &Value) -> Option<Value> {
    let id = v["id"].as_str().filter(|s| valid_id(s))?;
    let name = v["name"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| v["handle"].as_str())
        .unwrap_or("X");
    let pages = v["media"].as_array().map_or(0, |v| v.len().min(4));
    Some(
        json!({"id":id,"title":v["text"].as_str().unwrap_or(""),"artist":name,"pages":pages,"video":v["video"]==true}),
    )
}
pub(super) fn browse(app: &AppHandle, r: Browse) -> Result<Value, String> {
    if !r.valid() {
        return Err("탐색 조건을 확인해 주세요.".into());
    }
    let w = app.get_webview("main").ok_or("PC 화면이 준비 중입니다.")?;
    let new_id = || uuid::Uuid::new_v4().to_string();
    let query = r.query.trim().to_string();
    let home = query.is_empty();
    let safe = r.platform == Source::Pixiv && pixiv_preference(&w)?;
    tauri::async_runtime::block_on(async move {
        if r.feed == "work" {
            // The favorite list stores a page number, not a remote image link.
            return match r.platform {
                Source::Pixiv => {
                    let account =
                        pixiv::account::pixiv_account_status(w.clone(), app.state()).await?;
                    let work = pixiv::pixiv_work(w, app.state(), query).await?.work;
                    Ok(
                        json!({"items":[{"id":work.id,"title":work.title,"artist":work.artist,"pages":work.page_count}],
                        "generation":account.revision,"status":match account.authenticated {Some(true)=>"signedIn",Some(false)=>"signedOut",None=>"unknown"}}),
                    )
                }
                Source::Pinterest => {
                    let pin = pinterest::pinterest_pin_get(w, app.state(), query, new_id()).await?;
                    Ok(
                        json!({"items":[{"id":pin.id,"title":pin.title,"artist":pin.creator_name,"pages":pin.media.len(),"video":pin.unsupported_video}],
                        "generation":app.state::<PinterestSession>().generation(),"status":"unknown"}),
                    )
                }
                Source::X => Err("X 피드를 선택해 주세요.".into()),
            };
        }
        let (items, more, cursor, status, generation) = match r.platform {
            Source::Pixiv => {
                let request = pixiv::PixivSearchRequest {
                    mode: if home { "home" } else { "latest" }.into(),
                    query,
                    page: r.page,
                    home_cursor: r.cursor,
                    safe_only: safe,
                };
                let (page, signed, generation) =
                    pixiv::mobile_search(w, app.state(), request).await?;
                let items=page.items.into_iter().map(|v|json!({"id":v.id,"title":v.title,"artist":v.artist,"pages":v.page_count})).collect::<Vec<_>>();
                (
                    items,
                    page.has_more,
                    page.home_cursor,
                    if signed { "signedIn" } else { "signedOut" },
                    generation,
                )
            }
            Source::Pinterest => {
                let p = pinterest::pinterest_discover(
                    w,
                    app.state(),
                    query,
                    if home { "home" } else { "keyword" }.into(),
                    new_id(),
                    r.cursor,
                )
                .await?;
                let status = match p.auth_status.as_deref() {
                    Some("signedIn") => "signedIn",
                    Some("signedOut") => "signedOut",
                    _ => "unknown",
                };
                let items=p.pins.into_iter().map(|v|json!({"id":v.id,"title":if v.title.is_empty(){v.description}else{v.title},"artist":v.creator_name,"pages":v.media.len().max(1),"video":v.unsupported_video})).collect();
                (
                    items,
                    p.cursor.is_some(),
                    p.cursor,
                    status,
                    p.generation.ok_or("새로고침해 주세요.")?,
                )
            }
            Source::X => {
                let feed = match r.feed.as_str() {
                    "likes" => "likes",
                    "xmarks" => "bookmarks",
                    _ => "foryou",
                };
                let p = x_feed::read_feed(
                    w,
                    app.state(),
                    app.state(),
                    feed.into(),
                    r.cursor,
                    new_id(),
                    true,
                )
                .await?;
                let data = serde_json::to_value(p).map_err(|_| "X 응답을 읽지 못했습니다.")?;
                let status = match data["status"].as_str() {
                    Some("signedIn") => "signedIn",
                    Some("signedOut") => "signedOut",
                    _ => "unknown",
                };
                let items = data["posts"]
                    .as_array()
                    .ok_or("X 응답을 확인해 주세요.")?
                    .iter()
                    .filter_map(post_card)
                    .collect();
                let cursor = data["cursor"].as_str().map(str::to_owned);
                (
                    items,
                    cursor.is_some(),
                    cursor,
                    status,
                    data["generation"].as_u64().ok_or("새로고침해 주세요.")?,
                )
            }
        };
        Ok(
            json!({"items":items,"more":more&&r.page<100,"cursor":cursor,"status":status,"generation":generation}),
        )
    })
}
pub(super) fn image(app: &AppHandle, r: Image) -> Result<Value, String> {
    if !valid_id(&r.id) || r.page >= 10000 || r.thumbnail && r.page != 0 {
        return Err("작품 번호를 확인해 주세요.".into());
    }
    let w = app.get_webview("main").ok_or("PC 화면이 준비 중입니다.")?;
    let data = tauri::async_runtime::block_on(async move {
        match r.platform {
            Source::Pixiv => {
                pixiv::mobile_image(w, app.state(), r.id, r.generation, r.page, r.thumbnail).await
            }
            Source::Pinterest => {
                let session = app.state::<PinterestSession>();
                if session.generation() != r.generation {
                    return Err("다시 탐색해 주세요.".into());
                }
                let data = pinterest::pinterest_preview_get(
                    w,
                    app.state(),
                    r.id,
                    r.page as usize,
                    uuid::Uuid::new_v4().to_string(),
                    r.thumbnail,
                    None,
                )
                .await?;
                if session.generation() != r.generation {
                    return Err("다시 탐색해 주세요.".into());
                }
                Ok(data)
            }
            Source::X if r.page <= 3 => {
                x_feed::x_image_get(
                    w,
                    app.state(),
                    app.state(),
                    r.id,
                    r.page as i32,
                    r.generation,
                )
                .await
            }
            _ => Err("이미지 번호를 확인해 주세요.".into()),
        }
    })?;
    Ok(json!({"data":data}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn narrow_reads() {
        for bad in [
            json!({"platform":"x","feed":"login","page":1}),
            json!({"platform":"x","feed":"web","page":1,"cursor":"url"}),
            json!({"platform":"pixiv","feed":"likes","page":1}),
            json!({"platform":"pinterest","feed":"web","page":0}),
        ] {
            assert!(!serde_json::from_value::<Browse>(bad).unwrap().valid());
        }
        assert!(serde_json::from_value::<Browse>(
            json!({"platform":"x","feed":"web","page":1,"url":"https://invalid.invalid"})
        )
        .is_err());
        assert!(
            serde_json::from_value::<Browse>(json!({"platform":"x","feed":"xmarks","page":1}))
                .unwrap()
                .valid()
        );
        let p=post_card(&json!({"id":"123","text":"hello","name":"Sample","media":["secret"],"extra":"secret","avatar":"secret"})).unwrap();
        assert_eq!(p["pages"], 1);
        assert!(!p.to_string().contains("secret"));
    }
}
