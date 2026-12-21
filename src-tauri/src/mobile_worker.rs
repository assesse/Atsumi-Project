//! Private stdin/stdout adapter for the paired mobile library host.
use crate::{
    application::{DownloadSourcePort, SearchRepository},
    domain::{GalleryId, SearchRequest, SourcePageNumber},
    infrastructure::{HitomiLiveAdapter, HitomiLiveConfig},
    thumbnail::{CancellationToken, ThumbnailKey, ThumbnailResolver},
};
use serde_json::{json, Value};
use std::{error::Error, fs, io::{self, BufRead, Write}, path::Path, sync::{mpsc, Arc, Mutex}, thread};

type Fallible<T> = Result<T, Box<dyn Error + Send + Sync>>;
fn field<'a>(v: &'a Value, name: &str) -> Fallible<&'a str> {
    v[name].as_str().ok_or_else(|| "missing field".into())
}
fn perform(live: &HitomiLiveAdapter, data: &Path, spool: &Path, v: &Value) -> Fallible<Value> {
    let op = field(v, "op")?;
    match op {
        "search" => {
            let request: SearchRequest = serde_json::from_value(v["request"].clone())?;
            Ok(serde_json::to_value(live.search_submit(&request.normalized()?)?)?)
        }
        "more" => Ok(serde_json::to_value(live.search_page_get(field(v, "query")?,
            u32::try_from(v["page"].as_u64().ok_or("missing page")?)?)?.ok_or("expired query")?)?),
        "xsave" => {
            let state=crate::x_feed::archive::XArchiveState::default();
            let doc=serde_json::from_value(v["document"].clone())?;
            let observed:Vec<String>=serde_json::from_value(v["observed"].clone())?;
            let record=state.save_mobile_post(&data.join("x-archives"),field(v,"url")?,field(v,"post")?,doc,&observed)?;
            Ok(json!({"saved":true,"assets":record.assets.len(),"issues":record.issues.len()}))
        }
        "bookmarks" => Ok(crate::mobile_bookmarks(data, v["request"].clone())?),
        "detail" | "related" | "cover" | "preview" | "image" => {
            let id = GalleryId::new(v["gallery"].as_i64().ok_or("missing gallery")?)?;
            if op == "detail" {
                return Ok(serde_json::to_value(live.gallery_detail_main_get(id)?.ok_or("gallery missing")?)?);
            }
            // Keep related metadata off the path used when the reader opens.
            if op == "related" {
                let gallery = live.gallery_detail_get(id)?.ok_or("gallery missing")?;
                return Ok(serde_json::to_value(gallery.related)?);
            }
            let cancel = CancellationToken::new();
            let (mime, bytes) = if op == "cover" || op == "preview" {
                let key = if op == "cover" {
                    ThumbnailKey::gallery_cover(id.get())?
                } else {
                    let page = u32::try_from(v["page"].as_u64().ok_or("missing page")?)?;
                    ThumbnailKey::gallery_page(id.get(), page)?
                };
                let image = live.resolve(&key, &cancel)
                    .map_err(|e| e.message)?;
                (image.content_type, image.bytes)
            } else {
                let page = SourcePageNumber::new(u32::try_from(v["page"].as_u64().ok_or("missing page")?)?)?;
                let image = live.download_page(id, page, &cancel)?;
                (format!("image/{}", image.source_format.as_str()), image.bytes)
            };
            let name = uuid::Uuid::new_v4().to_string();
            fs::write(spool.join(&name), bytes)?;
            Ok(json!({"name":name,"mime":mime}))
        }
        _ => Err("unknown operation".into()),
    }
}
pub fn run(standalone: bool) -> Fallible<()> {
    let paths: Vec<_> = std::env::args_os().skip(if standalone { 1 } else { 2 }).map(std::path::PathBuf::from).collect();
    if paths.len() != 2 { return Err("two host directories required".into()); }
    let live = Arc::new(HitomiLiveAdapter::new(HitomiLiveConfig::default())?);
    let (tx, rx) = mpsc::sync_channel::<Value>(24);
    let rx = Arc::new(Mutex::new(rx));
    let mut workers = Vec::new();
    for _ in 0..4 {
        let (live, rx, paths) = (Arc::clone(&live), Arc::clone(&rx), paths.clone());
        workers.push(thread::spawn(move || loop {
            let msg = rx.lock().expect("queue").recv();
            let Ok(msg) = msg else {break};
            let result = match perform(&live, &paths[0], &paths[1], &msg) {
                Ok(value) => json!({"id":msg["id"], "value":value}),
                Err(e) => json!({"id":msg["id"], "error":e.to_string()}),
            };
            let mut out = io::stdout().lock();
            if writeln!(out, "{result}").and_then(|_|out.flush()).is_err() {break}
        }));
    }
    for line in io::stdin().lock().lines() {
        let line = line?;
        if line.len() <= 524288 {tx.send(serde_json::from_str(&line)?)?;}
    }
    drop(tx);
    for worker in workers {let _ = worker.join();}
    Ok(())
}
