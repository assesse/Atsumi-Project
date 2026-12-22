//! Local recording contact sheets. Only the recording stores resolve media paths.
//! No directory scans of the library, no writes beside the original recording.
use crate::{
    interface::commands::AppState,
    streaming::{
        browser,
        browser_merge::{self, MediaTools},
    },
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    fs,
    path::{Path, PathBuf},
    sync::{atomic::AtomicBool, Condvar, Mutex, OnceLock},
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const COUNT: usize = 12;
const MAX_SHEET: u64 = 4 * 1024 * 1024;
const MAX_CACHE: u64 = 128 * 1024 * 1024;
const MAX_WAITING: usize = 32;
pub(crate) type Source = (MediaTools, PathBuf, f64);

#[derive(Clone, Debug, PartialEq, Eq)]
struct Key {
    provider: String,
    id: String,
}
impl Key {
    fn source(&self, app: &AppHandle) -> Option<Source> {
        match self.provider.as_str() {
            "chzzk" => browser::recording_profile::preview_source(app, &self.id),
            "soop" | "youtube" => app
                .try_state::<AppState>()?
                .existing_platform_media()?
                .preview_source(&self.provider, &self.id),
            _ => None,
        }
        .filter(|(_, _, duration)| duration.is_finite() && *duration > 0.0)
    }

    fn cache_file(&self, root: &Path, (_, media, duration): &Source) -> Option<PathBuf> {
        let meta = fs::metadata(media).ok()?;
        let stamp = meta
            .modified()
            .ok()?
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_nanos();
        let mut digest = Sha256::new();
        for field in [&self.provider[..], &self.id, &media.to_string_lossy()] {
            digest.update(field.as_bytes());
            digest.update([0]);
        }
        digest.update(meta.len().to_le_bytes());
        digest.update(stamp.to_le_bytes());
        digest.update(duration.to_le_bytes());
        Some(root.join(format!("{:x}.frames", digest.finalize())))
    }
}

#[derive(Default)]
struct Queue {
    warm: VecDeque<Key>,
    // Replace stale hover requests instead of accumulating work as the mouse moves.
    hover: Option<Key>,
    active: Option<(Key, PathBuf, Vec<String>)>,
    failed: Option<(PathBuf, Instant)>,
}
impl Queue {
    fn enqueue(&mut self, key: Key, visible: bool) {
        if self.active.as_ref().is_some_and(|a| a.0 == key) {
            return;
        }
        if visible {
            self.hover = Some(key);
        } else if !self.warm.contains(&key) {
            if self.warm.len() >= MAX_WAITING {
                self.warm.pop_front();
            }
            self.warm.push_back(key);
        }
    }
    fn next(&mut self) -> Option<Key> {
        if let Some(key) = self.hover.take() {
            self.warm.retain(|k| *k != key);
            Some(key)
        } else {
            self.warm.pop_front()
        }
    }
}

#[derive(Default)]
struct Worker {
    queue: Mutex<Queue>,
    ready: Condvar,
}
static WORKER: OnceLock<Worker> = OnceLock::new();

pub(crate) fn install(app: &AppHandle) {
    let Ok(root) = app.path().app_cache_dir() else {
        return;
    };
    let root = root.join("recording-scenes-v1");
    let app = app.clone();
    if WORKER.set(Worker::default()).is_err() {
        return;
    }
    if std::thread::Builder::new()
        .name("recording-scenes".into())
        .spawn(move || {
            if let Some(worker) = WORKER.get() {
                worker.run(&app, &root);
            }
        })
        .is_err()
    {
        tracing::warn!("recording preview worker unavailable");
    }
}

/// Completion hooks only enqueue IDs. The worker rechecks ownership after archival moves.
pub(crate) fn completed(provider: &str, id: &str) {
    let Some(worker) = WORKER.get() else { return };
    if let Ok(mut q) = worker.queue.lock() {
        q.enqueue(
            Key {
                provider: provider.into(),
                id: id.into(),
            },
            false,
        );
        worker.ready.notify_one();
    }
}

fn sample_time(duration: f64, index: usize) -> f64 {
    (duration * (index as f64 + 0.5) / COUNT as f64).min((duration - 0.08).max(0.0))
}

fn sample((tools, media, duration): &Source, index: usize) -> Option<String> {
    let bytes = browser_merge::preview_frame_at(
        tools,
        media,
        &AtomicBool::new(false),
        sample_time(*duration, index),
    )?;
    Some(STANDARD.encode(bytes))
}

fn cached(file: &Path) -> Option<Vec<String>> {
    if fs::symlink_metadata(file)
        .ok()
        .filter(|m| m.is_file())?
        .len()
        > MAX_SHEET
    {
        return None;
    }
    let frames: Vec<String> = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    (frames.len() == COUNT && frames.iter().all(|f| f.starts_with("/9j/"))).then_some(frames)
}

fn save(file: &Path, frames: &[String]) -> Option<()> {
    let root = file.parent()?;
    fs::create_dir_all(root).ok()?;
    let mut tmp = tempfile::NamedTempFile::new_in(root).ok()?;
    serde_json::to_writer(&mut tmp, frames).ok()?;
    if tmp.as_file().metadata().ok()?.len() > MAX_SHEET {
        return None;
    }
    tmp.persist(file).ok()?;
    trim(root, MAX_CACHE);
    Some(())
}

fn trim(root: &Path, limit: u64) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut total = 0u64;
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(stem) = name.to_str().and_then(|n| n.strip_suffix(".frames")) else {
            continue;
        };
        if stem.len() != 64 || !stem.bytes().all(|b| b.is_ascii_hexdigit()) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        total = total.saturating_add(meta.len());
        files.push((
            meta.modified().unwrap_or(UNIX_EPOCH),
            meta.len(),
            entry.path(),
        ));
    }
    files.sort_unstable();
    for (_, size, path) in files {
        if total <= limit {
            break;
        }
        if fs::remove_file(path).is_ok() {
            total -= size;
        }
    }
}

impl Worker {
    fn run(&self, app: &AppHandle, root: &Path) {
        loop {
            let Ok(queue) = self.queue.lock() else { return };
            let Ok(q) = self
                .ready
                .wait_while(queue, |q| q.hover.is_none() && q.warm.is_empty())
            else {
                return;
            };
            drop(q);
            if app.try_state::<AppState>().is_none_or(|s| s.preview_busy()) {
                std::thread::sleep(Duration::from_millis(900));
                continue;
            }
            let Some((key, warm)) = self.queue.lock().ok().and_then(|mut q| {
                let warm = q.hover.as_ref().is_none_or(|k| q.warm.contains(k));
                q.next().map(|k| (k, warm))
            }) else {
                continue;
            };
            let Some(source) = key.source(app) else {
                continue;
            };
            let Some(file) = key.cache_file(root, &source) else {
                continue;
            };
            if cached(&file).is_some() {
                continue;
            }
            {
                let Ok(mut q) = self.queue.lock() else { return };
                if q.hover.as_ref() == Some(&key) {
                    q.hover = None;
                }
                q.active = Some((key.clone(), file.clone(), Vec::with_capacity(COUNT)));
            }
            let mut failed = false;
            for index in 0..COUNT {
                // At most one bounded, single-threaded seek between priority checks.
                let Some(frame) = sample(&source, index) else {
                    failed = true;
                    break;
                };
                let Ok(mut q) = self.queue.lock() else { return };
                if let Some((_, _, frames)) = &mut q.active {
                    frames.push(frame);
                }
                if index + 1 == COUNT {
                    break;
                }
                drop(q);
                while app.try_state::<AppState>().is_none_or(|s| s.preview_busy()) {
                    std::thread::sleep(Duration::from_millis(900));
                }
                if self.queue.lock().is_ok_and(|q| q.hover.is_some()) {
                    break;
                }
                if key
                    .source(app)
                    .and_then(|src| key.cache_file(root, &src))
                    .as_ref()
                    != Some(&file)
                {
                    break;
                }
            }
            let Ok(mut q) = self.queue.lock() else { return };
            let Some((_, _, frames)) = q.active.take() else {
                continue;
            };
            if warm && frames.len() < COUNT && !failed {
                q.enqueue(key.clone(), false);
            }
            if failed {
                q.failed = Some((file.clone(), Instant::now()));
            }
            drop(q);
            if frames.len() == COUNT
                && key
                    .source(app)
                    .and_then(|src| key.cache_file(root, &src))
                    .as_ref()
                    == Some(&file)
            {
                if save(&file, &frames).is_none() {
                    if let Ok(mut q) = self.queue.lock() {
                        q.failed = Some((file, Instant::now()));
                    }
                }
            }
        }
    }
}

#[derive(serde::Serialize)]
pub(crate) struct Preview {
    duration: f64,
    frames: Vec<String>,
    done: bool,
}

/// Clients ask for a verified library ID, never a file path, URL or timestamp.
/// Return only new frames while a legacy recording is being sampled.
pub(crate) fn read(app: &AppHandle, provider: String, id: String, known: usize) -> Option<Preview> {
    let worker = WORKER.get()?;
    let key = Key { provider, id };
    let root = app.path().app_cache_dir().ok()?.join("recording-scenes-v1");
    let source = key.source(app)?;
    let file = key.cache_file(&root, &source)?;
    let duration = source.2;
    if let Some(frames) = cached(&file) {
        return Some(Preview {
            duration,
            frames: frames.into_iter().skip(known).collect(),
            done: true,
        });
    }
    let mut q = worker.queue.lock().ok()?;
    if q.failed
        .as_ref()
        .is_some_and(|(path, at)| path == &file && at.elapsed() < Duration::from_secs(90))
    {
        return None;
    }
    if let Some((_, _, frames)) = q.active.as_ref().filter(|a| a.1 == file) {
        return Some(Preview {
            duration,
            frames: frames.iter().skip(known).cloned().collect(),
            done: false,
        });
    }
    q.enqueue(key, true);
    worker.ready.notify_one();
    Some(Preview {
        duration,
        frames: vec![],
        done: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn key(provider: &str, id: &str) -> Key {
        Key {
            provider: provider.into(),
            id: id.into(),
        }
    }
    #[test]
    fn one_visible_request_wins_over_warmups_and_stale_hovers() {
        let mut queue = Queue::default();
        for index in 0..=MAX_WAITING {
            queue.enqueue(key("chzzk", &index.to_string()), false);
        }
        let visible = key("youtube", "1");
        queue.enqueue(visible.clone(), false);
        queue.enqueue(visible.clone(), false);
        queue.enqueue(key("soop", "1"), true);
        queue.enqueue(visible.clone(), true);
        assert_eq!(queue.warm.len(), MAX_WAITING);
        assert_eq!(queue.next(), Some(visible.clone()));
        assert!(!queue.warm.contains(&visible));
        queue.active = Some((visible.clone(), PathBuf::new(), vec![]));
        queue.enqueue(visible, true);
        assert!(queue.hover.is_none());
        assert_eq!(queue.next(), Some(key("chzzk", "2")));
    }
    #[test]
    fn samples_are_bin_centres_and_never_request_the_end() {
        assert_eq!(sample_time(120., 0), 5.);
        assert_eq!(sample_time(120., 11), 115.);
        assert_eq!(sample_time(0.02, 11), 0.);
        assert!(sample_time(36000., 11) < 36000.);
    }
    #[test]
    fn private_cache_is_bounded_and_tied_to_source_and_provider() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let media = root.join("test.mp4");
        let tools = MediaTools {
            ffmpeg: PathBuf::new(),
            ffprobe: PathBuf::new(),
        };
        fs::write(&media, b"fixture").unwrap();
        let source = (tools, media.clone(), 123.);
        let path = key("soop", "a").cache_file(root, &source).unwrap();
        assert_ne!(path, key("youtube", "a").cache_file(root, &source).unwrap());
        fs::write(&media, b"new recording").unwrap();
        assert_ne!(path, key("soop", "a").cache_file(root, &source).unwrap());
        fs::write(&path, b"[1").unwrap();
        assert!(cached(&path).is_none());
        let frames = vec!["/9j/AA==".to_string(); COUNT];
        save(&path, &frames).unwrap();
        assert_eq!(cached(&path).unwrap(), frames);
        let other = root.join("user.frames");
        fs::write(&other, b"keep").unwrap();
        trim(root, 0);
        assert!(!path.exists() && other.is_file() && media.is_file());
    }
    #[test]
    fn sample_existing_qa_recording_when_supplied() {
        let Some(media) = std::env::var_os("ATSUMI_RECORDING_PREVIEW_QA") else {
            return;
        };
        let bin = PathBuf::from(std::env::var_os("ATSUMI_MERGE_TEST_TOOLS_DIR").unwrap());
        let tools = MediaTools {
            ffmpeg: bin.join("ffmpeg.exe"),
            ffprobe: bin.join("ffprobe.exe"),
        };
        let path = PathBuf::from(media);
        let duration = std::env::var("ATSUMI_RECORDING_PREVIEW_SECONDS")
            .unwrap()
            .parse::<f64>()
            .unwrap();
        let source = (tools, path, duration);
        let dir = tempfile::tempdir().unwrap();
        let file = key("youtube", "qa")
            .cache_file(dir.path(), &source)
            .unwrap();
        let start = Instant::now();
        let frames: Vec<_> = (0..COUNT).map(|n| sample(&source, n).unwrap()).collect();
        let elapsed = start.elapsed();
        for frame in &frames {
            let image = image::load_from_memory(&STANDARD.decode(frame).unwrap()).unwrap();
            assert!(image.width() <= 640 && image.height() <= 360);
        }
        assert!(
            frames
                .iter()
                .collect::<std::collections::HashSet<_>>()
                .len()
                > 1
        );
        save(&file, &frames).unwrap();
        let read = Instant::now();
        assert_eq!(cached(&file).unwrap(), frames);
        eprintln!(
            "recording preview QA: {} samples {:?}, cache read {:?}, {} bytes",
            frames.len(),
            elapsed,
            read.elapsed(),
            fs::metadata(file).unwrap().len()
        );
    }
}
