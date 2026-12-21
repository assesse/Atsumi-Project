//! Explicit operations for an enrolled mobile device, forwarded by the loopback-only host.
mod browse;
use crate::interface::{self, ApiResult, AppState};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Action {
    SiteBrowse { request: browse::Browse },
    SiteImage { request: browse::Image },
    Favorite {
        key: crate::domain::FavoriteKey,
        enabled: bool,
    },
    Download {
        gallery: i64,
        request_id: String,
    },
    Refresh {
        mode: crate::application::AutoFindRefreshMode,
    },
    RecordingPortrait {
        platform: String,
        channel: String,
    },
    LiveFavorite { platform: String, channel: String, enabled: bool },
    Episode { platform: String, channel: String, resume: bool, job: Option<String>, confirmed: bool },
    Schedule {
        platform: String,
        channel: String,
        enabled: bool,
        confirmed: bool,
    },
    DeleteScreenshots {
        platform: String,
        ids: Vec<String>,
        confirmed: bool,
    },
    Recordings {
        platform: String,
    },
    Record {
        platform: String,
        channel: String,
        key: Option<String>,
        job: Option<String>,
        enabled: bool,
        confirmed: bool,
    },
    PlatformSave {
        platform: String,
        id: String,
    },
    SiteStars {
        platform: Site,
        operation: StarOperation,
        id: Option<String>,
        enabled: Option<bool>,
        offset: Option<u32>,
    },
}
#[derive(Clone, Copy, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Site {
    Pixiv,
    Pinterest,
}

#[derive(Clone, Copy, Deserialize, serde::Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
enum StarOperation {
    List,
    State,
    Set,
}

fn desktop_stars(app: &AppHandle, request: &Value) -> Result<Value, String> {
    let view = app.get_webview("main").ok_or("PC 화면이 준비 중입니다.")?;
    let current = view
        .url()
        .map_err(|_| "PC 화면 주소를 확인하지 못했습니다.")?;
    if !crate::frontend_origin::trusted_main(
        view.label(),
        &current,
        cfg!(debug_assertions),
        app.config().build.dev_url.as_ref(),
    ) {
        return Err("Atsumi 메인 화면을 열어 주세요.".into());
    }
    let origin = json!(current.origin().ascii_serialization());
    let script = format!("(() => {{ try {{ if (location.origin !== {origin} || !window.__atsumiMobileFavorites) return {{error:'PC 화면이 준비 중입니다.'}}; return window.__atsumiMobileFavorites({request}); }} catch(e) {{return {{error:String(e.message)}};}} }})()");
    let (send, recv) = std::sync::mpsc::sync_channel(1);
    view.eval_with_callback(script, move |v| {
        let _ = send.send(v);
    })
    .map_err(|_| "PC 화면에 연결하지 못했습니다.")?;
    let raw = recv
        .recv_timeout(Duration::from_secs(8))
        .map_err(|_| "PC 즐겨찾기 응답이 지연되고 있습니다.")?;
    let v: Value = serde_json::from_str(&raw).map_err(|_| "PC 즐겨찾기 응답을 읽지 못했습니다.")?;
    if let Some(e) = v["error"].as_str() {
        return Err(e.into());
    }
    if !v.is_object() {
        return Err("PC 화면을 다시 열어 주세요.".into());
    }
    Ok(v)
}
fn live_stars(app: &AppHandle, platform: &str) -> Result<Vec<Value>, String> {
    let value = match platform {
        "chzzk" => {
            let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
            result(tauri::async_runtime::block_on(crate::streaming::browser::live_channels::chzzk_live_favorites(app.clone(), w)))?
        }
        "soop" | "youtube" => desktop_stars(app, &json!({"platform":platform,"operation":"list"}))?["items"].take(),
        _ => return Err("플랫폼을 확인해 주세요.".into()),
    };
    value.as_array().cloned().ok_or_else(|| "채널 목록을 확인하지 못했습니다.".into())
}

fn add_live_stars(channels: &mut Value, favorites: Vec<Value>) {
    let Some(rows) = channels.as_array_mut() else { return };
    for row in rows.iter_mut() {row["favorite"] = false.into();}
    for mut favorite in favorites {
        let Some(id) = favorite["channelId"].as_str().filter(|id| !id.is_empty()) else {continue};
        if let Some(row) = rows.iter_mut().find(|row| row["channelId"] == id) {
            row["favorite"] = true.into();
        } else {
            favorite["favorite"] = true.into();
            favorite["enabled"] = false.into();
            favorite["status"] = "disabled".into();
            rows.push(favorite);
        }
    }
}

fn result<T: serde::Serialize>(v: ApiResult<T>) -> Result<Value, String> {
    match v {
        ApiResult::Success(d) => Ok(json!(d)),
        ApiResult::Failure(e) => Err(e.message),
    }
}
pub fn handle(app: &AppHandle, body: &[u8]) -> (u16, Value) {
    let Ok(action) = serde_json::from_slice::<Action>(body) else {
        return (400, json!({"error":"요청을 확인해 주세요."}));
    };
    match execute(app, action) {
        Ok(data) => (200, data),
        Err(e) => (409, json!({"error":e})),
    }
}
pub(crate) fn episode(app: &AppHandle, platform: String, channel: String, resume: bool, job: Option<String>) -> Result<(),String> {
    execute(app, Action::Episode {platform, channel, resume, job, confirmed:true}).map(|_| ())
}

#[cfg(test)]
#[test]
fn live_stars_preserve_recording_identity_and_absent_rules() {
    let mut rows = json!([{"channelId":"A","jobId":"run","enabled":true},{"channelId":"B","enabled":true}]);
    add_live_stars(&mut rows, vec![json!({"channelId":"A"}),json!({"channelId":"C","channelName":"채널"})]);
    assert_eq!(rows.as_array().unwrap().len(),3);
    assert!(rows[0]["jobId"]=="run" && rows[0]["favorite"]==true);
    assert!(rows[1]["enabled"]==true && rows[1]["favorite"]==false);
    assert!(rows[2]["favorite"]==true && rows[2]["enabled"]==false);
}

fn execute(app: &AppHandle, action: Action) -> Result<Value, String> {
    let s = app
        .try_state::<AppState>()
        .ok_or("PC 앱이 준비 중입니다.")?;
    if s.is_quitting() {
        return Err("PC 앱이 종료 중입니다.".into());
    }
    match action {
        Action::SiteBrowse { request } => browse::browse(app, request),
        Action::SiteImage { request } => browse::image(app, request),
        Action::Favorite { key, enabled } => result(
            tauri::async_runtime::block_on(interface::favorite_set(s, key, enabled))
                .map_err(|e| e.message)?,
        ),
        Action::Refresh { mode } => result(
            tauri::async_runtime::block_on(interface::auto_find_refresh(s, Some(mode)))
                .map_err(|e| e.message)?,
        ),
        Action::Download {
            gallery,
            request_id,
        } => {
            if uuid::Uuid::parse_str(&request_id).is_err()
                || gallery <= 0
                || s.settings_snapshot()
                    .map_err(|e| e.to_string())?
                    .download_root
                    .is_empty()
            {
                return Err("PC 저장 위치와 앨범 번호를 확인해 주세요.".into());
            }
            result(
                tauri::async_runtime::block_on(interface::download_queue_add(
                    app.clone(),
                    s,
                    vec![gallery],
                    request_id.to_string(),
                ))
                .map_err(|e| e.message)?,
            )?;
            Ok(json!({"queued":true}))
        }
        Action::SiteStars {
            platform,
            operation,
            id,
            enabled,
            offset,
        } => {
            let mut request = json!({"platform":platform,"operation":operation});
            if operation == StarOperation::List {
                request["offset"] = json!(offset.unwrap_or(0));
                return desktop_stars(app, &request);
            }
            let id = id
                .filter(|v| {
                    !v.starts_with('0')
                        && !v.is_empty()
                        && v.len() <= 25
                        && v.bytes().all(|b| b.is_ascii_digit())
                })
                .ok_or("작품 번호를 확인해 주세요.")?;
            request["id"] = json!(id);
            if operation == StarOperation::Set {
                let enabled = enabled.ok_or("즐겨찾기 상태를 확인해 주세요.")?;
                request["enabled"] = json!(enabled);
                if enabled {
                    let state = desktop_stars(
                        app,
                        &json!({"platform":platform,"operation":"state","id":id}),
                    )?;
                    if state["saved"] == true {
                        return Ok(state);
                    }
                    let w = app.get_webview("main").ok_or("PC 화면이 준비 중입니다.")?;
                    match platform {
                        Site::Pixiv => {
                            request["work"] = json!(
                                tauri::async_runtime::block_on(crate::pixiv::pixiv_work(
                                    w,
                                    app.state(),
                                    id
                                ))?
                                .work
                            )
                        }
                        Site::Pinterest => {
                            request["pin"] = json!(tauri::async_runtime::block_on(
                                crate::pinterest::pinterest_pin_get(
                                    w,
                                    s,
                                    id,
                                    uuid::Uuid::new_v4().to_string()
                                )
                            )?)
                        }
                    }
                }
            }
            desktop_stars(app, &request)
        }
        Action::PlatformSave { platform, id } => {
            if id.is_empty() || id.len() > 26 || !id.bytes().all(|b| b.is_ascii_digit()) {
                return Err("작품 번호를 확인해 주세요.".into());
            }
            let window = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
            match platform.as_str() {
                "danbooru" => {
                    result(
                        tauri::async_runtime::block_on(interface::danbooru_download(
                            s,
                            id.parse().map_err(|_| "작품 번호 오류")?,
                        ))
                        .map_err(|e| e.message)?,
                    )?;
                }
                "pixiv" => {
                    // A saved work can outlive a lost mobile acknowledgement.
                    if tauri::async_runtime::block_on(crate::pixiv::pixiv_local_work(
                        window.clone(),
                        app.state(),
                        id.clone(),
                    )).is_ok() {
                        return Ok(json!({"saved":true}));
                    }
                    tauri::async_runtime::block_on(crate::pixiv::pixiv_download(
                        window,
                        s,
                        app.state(),
                        id,
                    ))?;
                }
                "pinterest" => {
                    tauri::async_runtime::block_on(crate::pinterest::pinterest_download(
                        window,
                        s,
                        id,
                        uuid::Uuid::new_v4().to_string(),
                    ))?;
                }
                _ => return Err("지원하지 않는 플랫폼입니다.".into()),
            }
            Ok(json!({"saved":true}))
        }
        Action::RecordingPortrait { platform, channel } => {
            // Resolve only channels in the authenticated recording list, never a caller URL.
            let snapshot = execute(app, Action::Recordings { platform: platform.clone() })?;
            let known = [("channels", "channelId"), ("receivers", "channel")].iter().any(|(key, id)| {
                snapshot[*key].as_array().is_some_and(|rows| rows.iter().any(|row| row[*id] == channel))
            });
            if !known { return Err("녹화 목록을 새로고침해 주세요.".into()); }
            let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
            use tauri::async_runtime::block_on;
            match platform.as_str() {
                "chzzk" => {
                    let v = result(block_on(crate::streaming::browser::live_profiles::chzzk_live_channel_profile(
                        app.clone(), w, channel,
                    )))?;
                    Ok(json!({"image": v["image"], "liveStatus": v["liveStatus"]}))
                }
                "soop" => {
                    let v = json!(block_on(crate::soop::soop_channel_inspect(w, channel))?);
                    Ok(json!({"image": v["image"], "liveStatus": v["status"]}))
                }
                "youtube" => {
                    let id = if channel.starts_with("UC") { format!("channel/{channel}") } else { channel };
                    let image = block_on(crate::youtube::search::youtube_thumbnail(w, id))
                        .map_err(|_| "채널 사진을 불러오지 못했습니다.")?;
                    Ok(json!({"image": image}))
                }
                _ => Err("플랫폼을 확인해 주세요.".into()),
            }
        }
        Action::LiveFavorite { platform, channel, enabled } => {
            let snapshot = execute(app, Action::Recordings { platform: platform.clone() })?;
            let row = snapshot["channels"].as_array().and_then(|rows| rows.iter().find(|c| c["channelId"] == channel))
                .ok_or("저장된 채널 목록을 새로고침해 주세요.")?;
            if row["favorite"] == enabled { return Ok(json!({"saved":enabled})); }
            if platform == "chzzk" {
                let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
                result(tauri::async_runtime::block_on(crate::streaming::browser::live_channels::chzzk_live_favorite_set(app.clone(), w, channel, enabled)))?;
            } else {
                let name = row["name"].as_str().or_else(||row["channelName"].as_str()).unwrap_or(&channel);
                desktop_stars(app, &json!({"platform":platform, "operation":"set", "id":channel, "enabled":enabled,"name":name}))?;
            }
            Ok(json!({"saved":enabled}))
        }
        Action::Episode { platform, channel, resume, job, confirmed } => {
            if !confirmed { return Err("이번 방송 녹화 변경을 확인해 주세요.".into()); }
            if !resume {
                if job.as_deref().is_none_or(str::is_empty) {return Err("녹화 상태를 새로고침해 주세요.".into())}
                let key = (platform != "chzzk").then(|| "scheduled".to_string());
                return execute(app, Action::Record {platform, channel, key, job, enabled:false, confirmed});
            }
            match platform.as_str() {
                "chzzk" => {
                    use crate::streaming::browser::auto_record as auto;
                    let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
                    result(tauri::async_runtime::block_on(auto::chzzk_auto_record_update(app.clone(), w, channel, auto::Change::Resume)))?;
                }
                "soop" => s.soop_auto_recorder().resume_current(&channel)?,
                "youtube" => s.youtube_auto_recorder().resume_current(&channel)?,
                _ => return Err("플랫폼을 확인해 주세요.".into()),
            }
            Ok(json!({"accepted":true}))
        }
        Action::Schedule { platform, channel, enabled, confirmed } => {
            if !confirmed { return Err("녹화 예약 변경을 확인해 주세요.".into()); }
            let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
            use tauri::async_runtime::block_on;
            // The client can only switch a saved row. Resolve its name and revision on the PC.
            let stale = "예약 상태가 변경됐습니다. 새로고침해 주세요.";
            let star = || -> Result<String, String> {
                if !enabled { return Err(stale.into()); }
                live_stars(app, &platform)?.into_iter().find(|f| f["channelId"] == channel)
                    .and_then(|f|f["channelName"].as_str().map(str::to_owned)).ok_or_else(||stale.to_string())
            };
            match platform.as_str() {
                "chzzk" => {
                    use crate::streaming::browser::auto_record as auto;
                    let snap = result(block_on(auto::chzzk_auto_record_snapshot(app.clone(), w.clone())))?;
                    match snap["channels"].as_array().and_then(|rows|rows.iter().find(|r|r["channelId"] == channel)) {
                        Some(row) if row["enabled"] == !enabled => {
                            result(block_on(auto::chzzk_auto_record_update(app.clone(), w, channel, auto::Change::Enabled { enabled })))?;
                        }
                        None => {
                            star()?;
                            result(block_on(auto::chzzk_auto_record_add(app.clone(), w, channel)))?;
                        }
                        _ => return Err(stale.into()),
                    }
                }
                "youtube" => {
                    let snap = s.youtube_auto_recorder().snapshot();
                    let (id, name) = match snap.channels.iter().find(|c| c.channel_id == channel) {
                        Some(row) if row.enabled != enabled => (channel, row.name.clone()),
                        Some(_) => return Err(stale.into()),
                        None => {
                            let name = star()?;
                            if channel.starts_with("UC") && channel.len()==24 { (channel, name) } else {
                                let target = block_on(crate::youtube::auto_record::youtube_auto_record_resolve(
                                    w.clone(), format!("https://www.youtube.com/{channel}")))?;
                                desktop_stars(app, &json!({"platform":"youtube","operation":"alias","id":channel,"canonical":target.channel_id}))?;
                                if snap.channels.iter().any(|c| c.channel_id==target.channel_id && c.enabled){return Err(stale.into());}
                                (target.channel_id, target.name)
                            }
                        }
                    };
                    block_on(crate::youtube::auto_record::youtube_auto_record_set(w, id, name, enabled, snap.revision))?;
                }
                "soop" => {
                    let snap = s.soop_auto_recorder().snapshot();
                    let name = match snap.channels.into_iter().find(|c| c.channel_id == channel) {
                        Some(row) if row.enabled != enabled => row.name,
                        Some(_) => return Err(stale.into()),
                        None => star()?,
                    };
                    block_on(crate::platform_media_ipc::soop_auto_record_set(w, channel, name, enabled, snap.revision))?;
                }
                _ => return Err("플랫폼을 확인해 주세요.".into()),
            }
            Ok(json!({"accepted":true}))
        }
        Action::DeleteScreenshots { platform, ids, confirmed } => {
            if !confirmed || ids.is_empty() || ids.len() > 100 || ids.iter().collect::<std::collections::HashSet<_>>().len() != ids.len() {
                return Err("삭제할 스크린샷을 확인해 주세요.".into());
            }
            match platform.as_str() {
                "chzzk" => {
                    let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
                    result(tauri::async_runtime::block_on(
                        crate::streaming::browser::screenshot::library::chzzk_screenshots_delete(app.clone(), w, ids),
                    ))
                }
                "youtube" | "soop" => Ok(json!(s.platform_media(app)?.screenshot_delete(&platform, &ids)?)),
                _ => Err("플랫폼을 확인해 주세요.".into()),
            }
        }
        Action::Recordings { platform } => {
            let (mut channels, mut receivers) = match platform.as_str() {
                "chzzk" => {
                    let w = app.get_webview("main").ok_or("PC 앱이 준비 중입니다.")?;
                    let mut auto = result(tauri::async_runtime::block_on(
                        crate::streaming::browser::auto_record::chzzk_auto_record_snapshot(
                            app.clone(),
                            w,
                        ),
                    ))?;
                    (
                        auto["channels"].take(),
                        s.official_browser()
                            .map_err(|e| e.message)?
                            .mobile_receivers(),
                    )
                }
                "youtube" => (
                    json!(s.youtube_auto_recorder().snapshot().channels),
                    app.state::<crate::youtube::original::YouTubeOriginalHost>()
                        .mobile_receivers(),
                ),
                "soop" => (
                    json!(s.soop_auto_recorder().snapshot().channels),
                    app.state::<crate::soop::original::SoopOriginalHost>()
                        .mobile_receivers(),
                ),
                _ => return Err("지원하지 않는 플랫폼입니다.".into()),
            };
            let scheduled = match platform.as_str() {
                "youtube" => s.youtube_auto_recorder().mobile_scheduled(),
                "soop" => s.soop_auto_recorder().mobile_scheduled(),
                _ => vec![],
            };
            for row in scheduled {
                receivers.retain(|r| r["job"] != row["job"]);
                receivers.push(row);
            }
            // A transient webview reload must not hide running recordings.
            if let Ok(stars) = live_stars(app, &platform) {add_live_stars(&mut channels, stars);}
            Ok(json!({"channels":channels,"receivers":receivers}))
        }
        Action::Record {
            platform,
            channel,
            key,
            job,
            enabled,
            confirmed,
        } => {
            if !confirmed
                || channel.is_empty()
                || channel.len() > 80
                || !channel
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            {
                return Err("채널과 녹화 요청을 확인해 주세요.".into());
            }
            if !enabled && key.as_deref() == Some("scheduled") {
                let job = job.as_deref().ok_or("녹화 작업 번호가 없습니다.")?;
                match platform.as_str() {
                    "youtube" => s.youtube_auto_recorder().mobile_stop(app, &channel, job)?,
                    "soop" => s.soop_auto_recorder().mobile_stop(app, &channel, job)?,
                    _ => return Err("플랫폼을 확인해 주세요.".into()),
                }
                return Ok(json!({"accepted":true}));
            }
            if platform == "chzzk" {
                s.official_browser()
                    .map_err(|e| e.message)?
                    .mobile_record(app, &channel, job.as_deref(), enabled)
                    .map_err(|e| e.message)?;
            } else {
                macro_rules! record {
                    ($host:ty) => {{
                        let host=app.state::<$host>();
                        if !enabled {
                            let key=key.as_deref().ok_or("녹화 상태를 새로고침해 주세요.")?;
                            let snap=host.snapshot(key)?;
                            if snap.channel_id!=channel||job.is_none()||snap.recording_job!=job{return Err("녹화 작업이 바뀌었습니다.".into());}
                            s.begin_platform_work(||host.record(app,key,false))?;
                        }else{
                            let own=key.is_none();
                            let key=match key{
                                Some(k)=>k,
                                None=>{
                                    let root=s.settings_snapshot().map_err(|e|e.to_string())?.download_root;
                                    if root.is_empty(){return Err("PC 저장 위치를 설정해 주세요.".into());}
                                    s.begin_platform_work(||host.open(app,s.platform_media(app)?,channel.clone(),uuid::Uuid::new_v4().to_string(),root.into()))?.token
                                }
                            };
                            let until=Instant::now()+Duration::from_secs(40);
                            let attempt:Result<(),String>=(||loop{
                                let snap=host.snapshot(&key)?;
                                if snap.channel_id!=channel{return Err("방송이 변경되었습니다.".into());}
                                if snap.recording_job.is_some(){break Ok(());}
                                if snap.capture_ready{s.begin_platform_work(||host.record(app,&key,true))?;break Ok(());}
                                if Instant::now()>=until||snap.state=="ended"||snap.error.is_some(){return Err(snap.error.unwrap_or_else(||"방송을 녹화할 준비가 되지 않았습니다.".into()));}
                                thread::sleep(Duration::from_millis(200));
                            })();
                            if own{
                                if attempt.is_err(){let _=host.close(app,&key);}else{
                                    let app=app.clone();
                                    thread::spawn(move||{
                                        let host=app.state::<$host>();let mut active=false;let started=Instant::now();
                                        loop {thread::sleep(Duration::from_secs(2));let Ok(v)=host.snapshot(&key) else{break;};
                                            if v.recording_job.is_some(){active=true;continue;}
                                            if active||started.elapsed()>Duration::from_secs(90){let _=host.close(&app,&key);break;}
                                        }
                                    });
                                }
                            }
                            attempt?;
                        }
                    }}
                }
                match platform.as_str() {
                    "youtube" => record!(crate::youtube::original::YouTubeOriginalHost),
                    "soop" => record!(crate::soop::original::SoopOriginalHost),
                    _ => return Err("지원하지 않는 플랫폼입니다.".into()),
                }
            }
            Ok(json!({"accepted":true}))
        }
    }
}
