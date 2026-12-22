//! Offline derivatives of completed official-browser recordings. Source cleanup
//! requires durable verified output; no network, shell or remote paths are used.
//! FFmpeg concat requires equal stream parameters and correct per-file duration:
//! https://ffmpeg.org/ffmpeg-formats.html#concat-1
use super::{
    browser_store::{
        self, BrowserCaptureStore, BrowserMergeJob, BrowserMergeStatus, BrowserMergedOutput,
        BrowserSegment,
    },
    model::StreamError,
};
use serde_json::{json, Value};
use std::{
    fs::{self, File, OpenOptions},
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Condvar, Mutex,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

const RESERVE: u64 = 512 * 1024 * 1024;
const MAX_INFO: usize = 256 * 1024;
const MAX_TIMELINE: u64 = 128 * 1024 * 1024;
const MAX_SEGMENT: u64 = 64 * 1024 * 1024;
// FFmpeg's max_alloc limits ONE allocation, not process RSS. MP4 sample
// indexes grow with playback duration even during stream-copy. Keep short
// untrusted chunks at 64 MiB; allow bounded index headroom for long exports.
fn media_allocation_limit(duration: f64) -> u64 {
    const MIB: u64 = 1024 * 1024;
    if !duration.is_finite() || duration <= 0.0 {
        return 64 * MIB;
    }
    let hours = (duration / 3600.0).ceil() as u64;
    (hours.saturating_mul(32).saturating_add(32))
        .clamp(64, 1024)
        .next_power_of_two()
        * MIB
}
const POLL: Duration = Duration::from_millis(40);
// Historical disk recovery is not part of launching a viewer. Keep it outside
// Windows' initial launch prediction window; newly recorded segments and explicit
// user operations never wait for this archive-only startup grace period.
const HISTORY_RECOVERY_GRACE: Duration = Duration::from_secs(20);

#[path = "browser_cloud_upload.rs"]
mod cloud_upload;
pub(crate) use cloud_upload::{cloud_upload_cuts, cloud_upload_remux};

/// The host supplies verified, application-managed executables. Never resolve
/// executables through PATH or the media directory. Missing tools are retryable.
#[derive(Clone, Debug)]
pub struct MediaTools {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

#[derive(Clone, Copy)]
pub(crate) enum MaintenanceProbe {
    Running,
    Admission { check_platform: bool },
}
pub(crate) type PriorityWork = Arc<dyn Fn(MaintenanceProbe) -> bool + Send + Sync>;
const PRIORITY_POLL: Duration = Duration::from_secs(2);

struct WorkerState {
    wake: bool,
}
struct Shared {
    priority_work: PriorityWork,
    store: Arc<Mutex<BrowserCaptureStore>>,
    tools: Option<MediaTools>,
    cancel: AtomicBool,
    state: Mutex<WorkerState>,
    changed: Condvar,
}
#[derive(Clone)]
pub struct BrowserMergeWorker {
    shared: Arc<Shared>,
    handle: Arc<Mutex<Option<JoinHandle<()>>>>,
}
impl BrowserMergeWorker {
    /// Reuse the managed startup tools; optional relay analysis never resolves PATH.
    pub(crate) fn relay_media_tools(&self) -> Option<MediaTools> { self.shared.tools.clone() }

    /// Only the store can choose the local, validated, completed file.
    pub(crate) fn recording_thumbnail(&self, id: &str) -> Option<Vec<u8>> {
        let tools = tools_available(self.shared.tools.as_ref()).ok()?;
        let path = self.shared.store.lock().ok()?.merged_file(id).ok()?;
        // Never hold the capture store lock while decoding.
        preview_frame(tools, &path, &self.shared.cancel)
    }
    pub fn start(
        store: Arc<Mutex<BrowserCaptureStore>>,
        tools: Option<MediaTools>,
    ) -> Result<Self, StreamError> {
        Self::start_with_priority(store, tools, Arc::new(|_| false))
    }
    pub(crate) fn start_with_priority(
        store: Arc<Mutex<BrowserCaptureStore>>,
        tools: Option<MediaTools>,
        priority_work: PriorityWork,
    ) -> Result<Self, StreamError> {
        Self::start_with_mode(store, tools, false, priority_work)
    }

    /// For the explicit offline maintenance CLI, after it checks the app is
    /// closed. One stopped recording only; keeps every validation/cleanup gate.
    pub fn start_offline_maintenance(
        store: Arc<Mutex<BrowserCaptureStore>>,
        tools: Option<MediaTools>,
    ) -> Result<Self, StreamError> {
        let records = store
            .lock()
            .map_err(|_| failure("녹화 목록을 확인하지 못했습니다."))?
            .snapshot()?;
        if records.len() != 1
            || records[0].status == browser_store::BrowserRecordingStatus::Recording
        {
            return Err(failure(
                "오프라인 복구는 종료된 녹화 한 개만 처리할 수 있습니다.",
            ));
        }
        Self::start_with_mode(store, tools, true, Arc::new(|_| false))
    }
    fn start_with_mode(
        store: Arc<Mutex<BrowserCaptureStore>>,
        tools: Option<MediaTools>,
        offline: bool,
        priority_work: PriorityWork,
    ) -> Result<Self, StreamError> {
        let shared = Arc::new(Shared {
            priority_work,
            store,
            tools,
            cancel: AtomicBool::new(false),
            state: Mutex::new(WorkerState { wake: true }),
            changed: Condvar::new(),
        });
        let run = shared.clone();
        let handle = thread::Builder::new()
            .name("browser-merge".into())
            .spawn(move || {
                let _offline = offline.then(crate::storage_io_budget::OfflineMaintenance::enter);
                worker(run)
            })
            .map_err(|_| failure("병합 작업자를 시작하지 못했습니다."))?;
        Ok(Self {
            shared,
            handle: Arc::new(Mutex::new(Some(handle))),
        })
    }
    pub fn wake(&self) {
        if let Ok(mut state) = self.shared.state.lock() {
            state.wake = true;
            self.shared.changed.notify_one();
        }
    }
    pub fn retry(&self, recording_id: Option<&str>) -> Result<usize, StreamError> {
        if self.shared.cancel.load(Ordering::Acquire) {
            return Err(cancelled());
        }
        let count = self
            .shared
            .store
            .lock()
            .map_err(|_| failure("녹화 목록을 확인하지 못했습니다."))?
            .retry_merges(recording_id)?;
        self.wake();
        Ok(count)
    }
    /// Kill/wait the owned tool first, then join. Never hold a host/store mutex
    /// while calling this method. Unverified sources survive cancellation;
    /// already-committed cleanup is not rolled back.
    pub fn shutdown_and_wait(&self) {
        self.shared.cancel.store(true, Ordering::Release);
        self.shared.changed.notify_all();
        if let Some(handle) = self.handle.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = handle.join();
        }
    }
}
impl Drop for BrowserMergeWorker {
    fn drop(&mut self) {
        // Thread owns Shared, not this handle Arc; the last host handle owns exit.
        if Arc::strong_count(&self.handle) == 1 {
            self.shutdown_and_wait();
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum JobKind {
    Final,
    Cleanup,
    Part,
    Archive,
    Offload,
}

// Live range work takes precedence over unbounded historical final exports.
// A final export already running is cooperatively cancelled if capture starts.
fn next_job(
    store: &BrowserCaptureStore,
    cursor: &mut usize,
    priority_busy: bool,
) -> Result<Option<(JobKind, BrowserMergeJob)>, StreamError> {
    const KINDS: [JobKind; 5] = [
        JobKind::Final,
        JobKind::Cleanup,
        JobKind::Part,
        JobKind::Archive,
        JobKind::Offload,
    ];
    let live = store.has_active();
    if priority_busy && !live {
        return Ok(None);
    }
    for step in 0..KINDS.len() {
        let index = (*cursor + step) % KINDS.len();
        if live
            && matches!(
                KINDS[index],
                JobKind::Final | JobKind::Cleanup | JobKind::Archive
            )
        {
            continue;
        }
        let job = match KINDS[index] {
            JobKind::Final => store.take_merge_job()?,
            JobKind::Cleanup => store.take_cleanup_job()?,
            JobKind::Part => store.take_part_job()?,
            JobKind::Archive => store.take_archive_job()?,
            JobKind::Offload => store.take_offload_job()?,
        };
        if let Some(job) = job {
            *cursor = (index + 1) % KINDS.len();
            return Ok(Some((KINDS[index], job)));
        }
    }
    Ok(None)
}

/// Job-owned cancellation, distinct from application shutdown. Polling never
/// holds a capture mutex during media I/O and never cancels the live capture.
struct BackgroundGuard {
    cancel: Arc<AtomicBool>,
    preempted: Arc<AtomicBool>,
    done: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
}
impl BackgroundGuard {
    fn new(shared: &Arc<Shared>, store: BrowserCaptureStore) -> Self {
        let cancel = Arc::new(AtomicBool::new(false));
        let preempted = Arc::new(AtomicBool::new(false));
        let done = Arc::new(AtomicBool::new(false));
        let (token, flag, finished, shared) = (
            cancel.clone(),
            preempted.clone(),
            done.clone(),
            shared.clone(),
        );
        let handle = thread::Builder::new()
            .name("browser-merge-preempt".into())
            .spawn(move || {
                let mut next_probe = Instant::now();
                while !finished.load(Ordering::Acquire) {
                    if shared.cancel.load(Ordering::Acquire) {
                        token.store(true, Ordering::Release);
                        break;
                    }
                    let now = Instant::now();
                    let priority_busy = now >= next_probe && {
                        next_probe = now + PRIORITY_POLL;
                        (shared.priority_work)(MaintenanceProbe::Running)
                    };
                    if store.has_active() || priority_busy {
                        flag.store(true, Ordering::Release);
                        token.store(true, Ordering::Release);
                        break;
                    }
                    thread::park_timeout(Duration::from_millis(100));
                }
            })
            .ok();
        // Failure to create the cancellation watcher must not admit unbounded
        // work that can starve a capture; retry later without claiming failure.
        if handle.is_none() {
            cancel.store(true, Ordering::Release);
        }
        Self {
            cancel,
            preempted,
            done,
            handle,
        }
    }
}
impl Drop for BackgroundGuard {
    fn drop(&mut self) {
        self.done.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            handle.thread().unpark();
            let _ = handle.join();
        }
    }
}

fn worker(shared: Arc<Shared>) {
    #[cfg(windows)]
    unsafe {
        use windows::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
        };
        let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
    let history_ready_at = Instant::now() + HISTORY_RECOVERY_GRACE;
    let mut job_cursor = 0;
    let mut initial_retry = true;
    let mut next_platform_check = history_ready_at;
    let mut next_blocked_retry = history_ready_at + Duration::from_secs(600);
    loop {
        if shared.cancel.load(Ordering::Acquire) {
            break;
        }
        // Query other services outside either recording-store lock.
        let capture_busy = shared.store.lock().map_or(true, |store| store.has_active());
        let now = Instant::now();
        let check_platform = !capture_busy && now >= next_platform_check;
        if check_platform {
            next_platform_check = now + Duration::from_secs(30);
        }
        let priority_busy = (shared.priority_work)(MaintenanceProbe::Admission { check_platform });
        let idle = !priority_busy && !capture_busy;
        let mut recovered_history = false;
        if idle && (initial_retry || now >= next_blocked_retry) {
            if let Some(store) = shared.store.lock().ok().map(|store| store.clone()) {
                if initial_retry {
                    let _ = store.retry_loaded_merges(None);
                    initial_retry = false;
                } else {
                    let _ = store.retry_blocked_maintenance();
                }
                next_blocked_retry = now + Duration::from_secs(600);
            }
        }
        if idle && now >= history_ready_at {
            let store = shared.store.lock().ok().map(|store| store.clone());
            if let Some(store) = store {
                match store.recover_next_pending() {
                    Ok(Some(id)) if !shared.cancel.load(Ordering::Acquire) => {
                        recovered_history = true;
                        let _ = store.retry_loaded_merges(Some(&id));
                    }
                    Err(error) => {
                        tracing::warn!(code = %error.code, "historical recording recovery deferred")
                    }
                    _ => {}
                }
            }
        }
        let work = shared
            .store
            .lock()
            .ok()
            .and_then(|store| next_job(&store, &mut job_cursor, priority_busy).ok())
            .flatten();
        let _progress = work.as_ref().map(|(_, job)| browser_store::work_progress::Scope::enter(&job.recording.id, "preparing"));
        if let Some((JobKind::Archive, job)) = work {
            let store = shared.store.lock().ok().map(|s| s.clone());
            if let Some(store) = store {
                let guard = BackgroundGuard::new(&shared, store.clone());
                browser_store::archive::run_background(
                    &store,
                    &job,
                    &guard.cancel,
                    &guard.preempted,
                );
            }
            continue;
        }
        if let Some((JobKind::Offload, job)) = work {
            let store = shared.store.lock().ok().map(|s| s.clone());
            if let Some(store) = store {
                if job.recording.status == browser_store::BrowserRecordingStatus::Recording {
                    browser_store::archive::offload::run(&store, &job, &shared.cancel);
                } else {
                    let guard = BackgroundGuard::new(&shared, store.clone());
                    browser_store::archive::run_background(
                        &store,
                        &job,
                        &guard.cancel,
                        &guard.preempted,
                    );
                }
            }
            continue;
        }
        if let Some((JobKind::Part, job)) = work {
            let Some(store) = shared.store.lock().ok().map(|s| s.clone()) else { continue };
            let guard = (job.recording.status != browser_store::BrowserRecordingStatus::Recording)
                .then(|| BackgroundGuard::new(&shared, store));
            let cancel = guard.as_ref().map_or(&shared.cancel, |g| g.cancel.as_ref());
            let result = merge_recording(&job, shared.tools.as_ref(), cancel);
            if let Ok(store) = shared.store.lock() {
                let _ = store.finish_part_job(&job, result);
            }
            continue;
        }
        if let Some((JobKind::Cleanup, job)) = work {
            // Media hashing/deletion never holds either shared store mutex.
            let store = shared.store.lock().ok().map(|s| s.clone());
            if let Some(store) = store {
                let guard = BackgroundGuard::new(&shared, store.clone());
                let result = browser_store::cleanup::remove_verified_sources(&job, &guard.cancel);
                let _ = store.finish_cleanup_preempted(
                    &job,
                    result,
                    guard.preempted.load(Ordering::Acquire),
                );
            }
            continue;
        }
        if let Some((JobKind::Final, job)) = work {
            let store = shared.store.lock().ok().map(|s| s.clone());
            let Some(store) = store else {
                continue;
            };
            let guard = BackgroundGuard::new(&shared, store.clone());
            let result = merge_recording(&job, shared.tools.as_ref(), &guard.cancel);
            if let Ok(store) = shared.store.lock() {
                match result {
                    Ok(output) => {
                        if store.complete_merge(&job, output).is_ok() {
                            crate::recording_preview::completed("chzzk", &job.recording.id);
                        } else {
                            let _ = store.fail_merge(
                                &job,
                                BrowserMergeStatus::Failed,
                                "병합 결과를 확정하지 못했습니다. 원본과 생성된 파일은 보존됩니다.",
                            );
                        }
                    }
                    Err(error) => {
                        let status = if guard.handle.is_none() {
                            BrowserMergeStatus::Blocked
                        } else if guard.preempted.load(Ordering::Acquire)
                            || error.code == "BROWSER_MERGE_CANCELLED"
                        {
                            BrowserMergeStatus::Queued
                        } else if matches!(
                            error.code.as_str(),
                            "BROWSER_MERGE_TOOL_MISSING" | "BROWSER_MERGE_SPACE"
                        ) {
                            BrowserMergeStatus::Blocked
                        } else {
                            BrowserMergeStatus::Failed
                        };
                        let _ = store.fail_merge(&job, status, &error.message);
                    }
                }
            }
            continue;
        }
        let state = shared.state.lock().unwrap_or_else(|p| p.into_inner());
        let until_history = history_ready_at.saturating_duration_since(Instant::now());
        let wait = if !until_history.is_zero() {
            until_history.min(Duration::from_secs(30))
        } else if priority_busy {
            PRIORITY_POLL
        } else if recovered_history {
            Duration::from_secs(1)
        } else {
            Duration::from_secs(30)
        };
        let mut state = shared
            .changed
            .wait_timeout_while(state, wait, |s| {
                !s.wake && !shared.cancel.load(Ordering::Acquire)
            })
            .unwrap_or_else(|p| p.into_inner())
            .0;
        state.wake = false;
    }
}
fn failure(message: &str) -> StreamError {
    StreamError::new("BROWSER_MERGE_FAILED", message, true)
}
fn cancelled() -> StreamError {
    StreamError::new(
        "BROWSER_MERGE_CANCELLED",
        "병합이 중단되어 다음 실행에서 다시 시도합니다. 원본 조각은 보존됩니다.",
        true,
    )
}
fn check_cancel(cancel: &AtomicBool) -> Result<(), StreamError> {
    if cancel.load(Ordering::Acquire) {
        Err(cancelled())
    } else {
        Ok(())
    }
}

fn verification_threads(logical_cpus: usize) -> usize {
    // Keep viewers/capture responsive while avoiding a strictly serial
    // full-broadcast decode on many-core machines. The child is below-normal
    // priority, and decoder parallelism never exceeds a quarter of CPUs or 4.
    (logical_cpus / 4).clamp(1, 4)
}

fn verify_full_decode(
    tools: &MediaTools,
    file: &Path,
    duration: f64,
    cancel: &AtomicBool,
) -> Result<(), StreamError> {
    let threads =
        verification_threads(thread::available_parallelism().map_or(1, |count| count.get()))
            .to_string();
    let mut command = Command::new(&tools.ffmpeg);
    let allocation_limit = media_allocation_limit(duration).to_string();
    command.args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-xerror",
        "-err_detect",
        "explode",
        "-threads",
        &threads,
        "-filter_threads",
        "1",
        "-max_alloc",
        &allocation_limit,
        "-protocol_whitelist",
        "file",
    ]);
    if let Some(rate) = crate::storage_io_budget::media_read_rate(
        file,
        fs::metadata(file).map_or(0, |m| m.len()),
        duration,
    ) {
        command.args(["-readrate", &rate]);
    }
    command.arg("-i").arg(file).args([
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        // Decode every frame using the stored clock. The null sink must
        // not quantize fractional source PTS to a guessed output FPS.
        "-fps_mode:v",
        "passthrough",
        "-enc_time_base:v",
        "demux",
        "-progress",
        "pipe:1",
        "-stats_period",
        "1",
        "-f",
        "null",
        "-",
    ]);
    let timeout = Duration::from_secs(
        (duration.ceil() as u64)
            .saturating_mul(2)
            .saturating_add(60)
            .clamp(60, 7200),
    );
    let ToolOutput::Bytes(bytes) = run_tool(command, cancel, timeout, false, None)? else {
        unreachable!()
    };
    let progress = std::str::from_utf8(&bytes)
        .map_err(|_| failure("병합 영상의 전체 재생 검증 결과를 읽지 못했습니다."))?;
    let decoded = progress
        .lines()
        .filter_map(|line| line.strip_prefix("out_time_us=")?.parse::<f64>().ok())
        .next_back()
        .unwrap_or(0.0)
        / 1_000_000.0;
    if !progress.lines().any(|line| line == "progress=end")
        || !decoded.is_finite()
        || (decoded - duration).abs() > 0.5
    {
        return Err(failure(
            "병합 영상의 전체 재생 길이를 검증하지 못했습니다. 원본 조각은 보존됩니다.",
        ));
    }
    Ok(())
}
fn regular(path: &Path, max: u64) -> Result<fs::Metadata, StreamError> {
    let metadata = fs::symlink_metadata(path)
        .map_err(|_| failure("병합에 필요한 파일을 확인하지 못했습니다."))?;
    #[cfg(windows)]
    let linked = {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    };
    #[cfg(not(windows))]
    let linked = metadata.file_type().is_symlink();
    if !metadata.is_file() || linked || metadata.len() > max {
        return Err(failure("병합 파일의 형식이나 크기가 올바르지 않습니다."));
    }
    Ok(metadata)
}
fn tools_available(tools: Option<&MediaTools>) -> Result<&MediaTools, StreamError> {
    tools.filter(|t| [&t.ffmpeg, &t.ffprobe].iter().all(|p| p.is_absolute() && regular(p, 512 * 1024 * 1024).is_ok()))
        .ok_or_else(|| StreamError::new("BROWSER_MERGE_TOOL_MISSING", "병합 도구를 찾지 못했습니다. FFmpeg와 ffprobe를 준비한 뒤 다시 시도해 주세요. 원본 조각은 보존됩니다.", true))
}
fn space(root: &Path, extra: u64) -> Result<(), StreamError> {
    if fs2::available_space(root)
        .map_err(|_| failure("병합 디스크의 여유 공간을 확인하지 못했습니다."))?
        < RESERVE.saturating_add(extra)
    {
        Err(StreamError::new(
            "BROWSER_MERGE_SPACE",
            "병합할 여유 공간이 부족합니다. 원본 크기만큼의 추가 공간과 512MiB 여유가 필요합니다.",
            true,
        ))
    } else {
        Ok(())
    }
}
#[derive(Default)]
struct PacketClock {
    first: Option<f64>,
    end: f64,
    count: u64,
    invalid: bool,
    presentation_end: Option<f64>,
    presentation_overlap: bool,
    presentation_gap: bool,
}
impl PacketClock {
    fn line(&mut self, line: &str) {
        let mut pts = None;
        let mut dts = None;
        let mut duration = None;
        let mut discarded = false;
        for field in line.trim().split('|') {
            let Some((key, value)) = field.split_once('=') else {
                continue;
            };
            if key == "flags" { discarded = value.contains('D'); continue; }
            let value = value.parse::<f64>().ok().filter(|v| v.is_finite());
            match key {
                "pts_time" => pts = value,
                "dts_time" => dts = value,
                "duration_time" => duration = value,
                _ => {}
            }
        }
        if let Some(at) = pts.or(dts) {
            let duration = duration.unwrap_or(0.0);
            if at.abs() > 1e9 || !(0.0..=120.0).contains(&duration) {
                self.invalid = true;
                return;
            }
            self.first = Some(self.first.map_or(at, |v| v.min(at)));
            self.end = self.end.max(at + duration);
            self.count += 1;
            // Optional diagnostic for a single audio stream. Existing mixed
            // A/V duration probing deliberately does not use these fields.
            if !discarded && at >= 0.0 && duration > 0.0 {
                if let Some(previous) = self.presentation_end {
                    self.presentation_overlap |= at < previous - 0.000_002;
                    self.presentation_gap |= at > previous + 0.000_002;
                }
                self.presentation_end = Some(at + duration);
            }
        }
    }
    fn duration(&self) -> Result<f64, StreamError> {
        let duration = self.end - self.first.unwrap_or(self.end);
        if self.invalid || self.count == 0 || !duration.is_finite() || duration <= 0.0 {
            Err(failure("미디어 시간축을 확인하지 못했습니다."))
        } else {
            Ok(duration)
        }
    }
}
enum ToolOutput {
    Bytes(Vec<u8>),
    Packets(PacketClock),
}
/// Drain both pipes even when their retained data reaches its bound. There is
/// exactly one child and two short-lived readers, and every exit joins all three.
// Check only small local JPEGs. The 5th..95th percentile range ignores
// compression noise, small watermarks and logos on an otherwise flat intro.
pub(crate) fn blank_preview(bytes: &[u8]) -> bool {
    use image::{ImageFormat, ImageReader};
    if bytes.len() > MAX_INFO {
        return false;
    }
    let reader = ImageReader::with_format(std::io::Cursor::new(bytes), ImageFormat::Jpeg);
    if !matches!(reader.into_dimensions(), Ok((1..=1024, 1..=1024))) {
        return false;
    }
    let Ok(image) = image::load_from_memory_with_format(bytes, ImageFormat::Jpeg) else {
        return false;
    };
    let gray = image.into_luma8();
    let mut levels = [0u32; 256];
    for &luma in gray.as_raw() {
        levels[luma as usize] += 1;
    }
    let trim = gray.as_raw().len() as u32 / 20;
    let mut sum = 0;
    let dark = levels.iter().position(|&n| { sum += n; sum > trim }).unwrap_or(0);
    sum = 0;
    let light = levels.iter().rposition(|&n| { sum += n; sum > trim }).unwrap_or(255);
    light.saturating_sub(dark) < 12
}

// Keep the original frame for normal starts and very short recordings. An
// empty title card gets a single bounded seek without changing the source.
pub(crate) fn preview_frame(tools: &MediaTools, path: &Path, cancel: &AtomicBool) -> Option<Vec<u8>> {
    let first = preview_frame_at(tools, path, cancel, 0.0)?;
    if blank_preview(&first) && !cancel.load(Ordering::Acquire) {
        if let Some(later) = preview_frame_at(tools, path, cancel, 5.0) {
            if !blank_preview(&later) {
                return Some(later);
            }
        }
    }
    (!cancel.load(Ordering::Acquire)).then_some(first)
}

pub(crate) fn preview_frame_at(
    tools: &MediaTools,
    path: &Path,
    cancel: &AtomicBool,
    seconds: f64,
) -> Option<Vec<u8>> {
    let mut cmd = Command::new(&tools.ffmpeg);
    if seconds.is_finite() && seconds > 0.0 {
        cmd.args(["-ss", &format!("{seconds:.3}")]);
    }
    cmd.args(["-nostdin", "-v", "error", "-protocol_whitelist", "file",
        "-format_whitelist", "mov,matroska,webm", "-threads", "1", "-i"])
        .arg(path)
        .args(["-an", "-sn", "-dn", "-map", "0:v:0", "-frames:v", "1",
            "-filter_threads", "1", "-vf",
            "scale=640:360:force_original_aspect_ratio=decrease:force_divisible_by=2",
            "-threads", "1", "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "4", "pipe:1"]);
    let ToolOutput::Bytes(bytes) = run_tool(cmd, cancel, Duration::from_secs(9), false, None).ok()? else {
        return None;
    };
    (bytes.starts_with(&[0xff, 0xd8, 0xff]) && bytes.ends_with(&[0xff, 0xd9])).then_some(bytes)
}

fn run_tool(
    mut command: Command,
    cancel: &AtomicBool,
    timeout: Duration,
    packets: bool,
    output_limit: Option<(&Path, u64)>,
) -> Result<ToolOutput, StreamError> {
    run_tool_observed(command, cancel, timeout, packets, output_limit, None)
}
fn run_tool_observed(
    mut command: Command,
    cancel: &AtomicBool,
    timeout: Duration,
    packets: bool,
    output_limit: Option<(&Path, u64)>,
    observer: Option<Arc<dyn Fn(f64) + Send + Sync>>,
) -> Result<ToolOutput, StreamError> {
    check_cancel(cancel)?;
    let reports_progress = command.get_args().any(|arg| arg == "-progress");
    command
        .stdin(if observer.is_some() { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000 | 0x00004000); // hidden, BELOW_NORMAL_PRIORITY_CLASS
    }
    let mut child = command
        .spawn()
        .map_err(|_| failure("병합 도구를 실행하지 못했습니다."))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let started = Instant::now();
    let last_advance = Arc::new(AtomicU64::new(0));
    let reader_advance = last_advance.clone();
    let progress_entry = browser_store::work_progress::current();
    let progress_observer = observer.clone();
    let read_out = thread::spawn(move || -> Result<ToolOutput, ()> {
        let mut reader = BufReader::new(stdout);
        if packets {
            let mut stats = PacketClock::default();
            let mut reported = Instant::now();
            loop {
                let mut line = Vec::new();
                let n = (&mut reader)
                    .take(4097)
                    .read_until(b'\n', &mut line)
                    .map_err(|_| ())?;
                if n == 0 {
                    break;
                }
                if n > 4096 {
                    stats.invalid = true;
                } else {
                    stats.line(std::str::from_utf8(&line).map_err(|_| ())?);
                    if reported.elapsed() >= Duration::from_secs(1) {
                        if let Some(observer) = &progress_observer { observer(stats.end); }
                        reported = Instant::now();
                    }
                }
            }
            Ok(ToolOutput::Packets(stats))
        } else if reports_progress {
            // Bounded tail, unlimited draining: long jobs must not overflow the
            // small JSON response bound used by ffprobe.
            let mut bytes = Vec::new();
            let mut last_micros = 0;
            loop {
                let mut line = Vec::new();
                let n = (&mut reader).take(4097).read_until(b'\n', &mut line).map_err(|_| ())?;
                if n == 0 { break; }
                if n > 4096 { return Err(()); }
                let text = std::str::from_utf8(&line).map_err(|_| ())?;
                if let Some(micros) = text.trim().strip_prefix("out_time_us=")
                    .and_then(|v| v.parse::<u64>().ok()) {
                    if micros > last_micros {
                        last_micros = micros;
                        reader_advance.store(started.elapsed().as_secs(), Ordering::Relaxed);
                        browser_store::work_progress::tool_progress(&progress_entry, micros);
                        if let Some(observer) = &progress_observer { observer(micros as f64 / 1_000_000.0); }
                    }
                }
                bytes.extend_from_slice(&line);
                if bytes.len() > MAX_INFO {
                    let trim = bytes.len() - MAX_INFO / 2;
                    let end = bytes[trim..].iter().position(|b| *b == b'\n')
                        .map_or(trim, |n| trim + n + 1);
                    bytes.drain(..end);
                }
            }
            Ok(ToolOutput::Bytes(bytes))
        } else {
            let mut bytes = Vec::new();
            let mut buffer = [0; 8192];
            let mut oversized = false;
            loop {
                let n = reader.read(&mut buffer).map_err(|_| ())?;
                if n == 0 { break; }
                if bytes.len() + n <= MAX_INFO { bytes.extend_from_slice(&buffer[..n]); }
                else { oversized = true; }
            }
            if oversized { Err(()) } else { Ok(ToolOutput::Bytes(bytes)) }
        }
    });
    let read_err = thread::spawn(move || {
        let mut stderr = stderr;
        let mut buffer = [0; 8192];
        let mut diagnostic = Vec::new();
        loop {
            let n = stderr.read(&mut buffer).unwrap_or(0);
            if n == 0 {
                break;
            }
            diagnostic.extend_from_slice(&buffer[..n]);
            if diagnostic.len() > 16 * 1024 {
                diagnostic.drain(..diagnostic.len() - 16 * 1024);
            }
        }
        diagnostic
    });
    let mut exit_code = None;
    let outcome = loop {
        let guard = check_cancel(cancel).and_then(|()| {
            let elapsed = started.elapsed();
            let idle = elapsed.as_secs().saturating_sub(last_advance.load(Ordering::Relaxed));
            let hard_limit = if reports_progress { timeout.max(Duration::from_secs(48 * 3600)) } else { timeout };
            if elapsed > hard_limit || (reports_progress && idle > 300) {
                return Err(StreamError::new(
                    "BROWSER_MERGE_TIMEOUT",
                    if reports_progress && idle > 300 {
                        "미디어 처리가 5분 동안 진행되지 않았습니다. 원본 조각은 보존됩니다."
                    } else {
                        "병합 도구의 안전 제한 시간이 초과되었습니다. 원본 조각은 보존됩니다."
                    },
                    true,
                ));
            }
            if let Some((path, limit)) = output_limit {
                if path.exists() && regular(path, limit).is_err() {
                    return Err(failure("병합 결과의 크기 제한을 초과했습니다."));
                }
                space(
                    path.parent()
                        .ok_or_else(|| failure("병합 경로가 올바르지 않습니다."))?,
                    0,
                )?;
            }
            Ok(())
        });
        if let Err(error) = guard {
            if observer.is_some() {
                if let Some(mut stdin) = child.stdin.take() { let _ = stdin.write_all(b"q\n"); }
                let until = Instant::now() + Duration::from_millis(750);
                while Instant::now() < until {
                    if child.try_wait().ok().flatten().is_some() { break; }
                    thread::sleep(POLL);
                }
            }
            let _ = child.kill();
            let _ = child.wait();
            break Err(error);
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break if status.success() {
                    Ok(())
                } else {
                    Err(failure(
                        "미디어 조각을 병합하거나 검증하지 못했습니다. 원본 조각은 보존됩니다.",
                    ))
                };
            }
            Ok(None) => thread::sleep(POLL),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(failure("병합 도구 상태를 확인하지 못했습니다."));
            }
        }
    };
    let output = read_out
        .join()
        .map_err(|_| failure("병합 도구 응답을 확인하지 못했습니다."));
    let diagnostic = read_err.join().unwrap_or_default();
    // Retain only a bounded tail in memory. Production logs a fixed category,
    // never raw stderr (which can contain paths or other private input).
    let category = tool_error_category(&diagnostic);
    if outcome.is_err() {
        tracing::warn!(
            ?exit_code,
            category,
            elapsed_seconds = started.elapsed().as_secs(),
            "browser media tool failed"
        );
    }
    #[cfg(test)]
    if outcome.is_err() && std::env::var_os("ATSUMI_MERGE_TEST_TOOLS_DIR").is_some() {
        eprintln!(
            "synthetic media tool: {}",
            String::from_utf8_lossy(&diagnostic)
        );
    }
    if outcome.is_err() && exit_code.is_some() && category == "allocation_limit" {
        return Err(StreamError::new("BROWSER_MERGE_MEMORY_LIMIT", "장시간 영상의 병합 색인에 필요한 메모리를 확보하지 못했습니다. 원본 조각은 보존됩니다.", true));
    }
    outcome?;
    output?.map_err(|_| failure("병합 도구 응답이 제한을 초과했거나 올바르지 않습니다."))
}
fn decoded_progress_seconds(bytes: &[u8]) -> f64 {
    String::from_utf8_lossy(bytes)
        .lines()
        .filter_map(|line| line.strip_prefix("out_time_us=")?.parse::<f64>().ok())
        .rfind(|value| value.is_finite() && *value >= 0.0)
        .unwrap_or(0.0)
        / 1_000_000.0
}
fn tool_error_category(stderr: &[u8]) -> &'static str {
    let message = String::from_utf8_lossy(stderr).to_ascii_lowercase();
    if message.contains("cannot allocate memory") || message.contains("out of memory") {
        "allocation_limit"
    } else if message.contains("no space left") || message.contains("disk full") {
        "disk_full"
    } else if message.contains("permission denied") || message.contains("access is denied") {
        "access_denied"
    } else if message.contains("invalid data")
        || message.contains("error while decoding")
        || message.contains("moov atom not found")
    {
        "invalid_media"
    } else {
        "unclassified"
    }
}
#[derive(Clone)]
struct MediaInfo {
    signature: Value,
    duration: f64,
}
fn numeric(value: &Value) -> Option<f64> {
    value
        .as_str()
        .and_then(|v| v.parse().ok())
        .or_else(|| value.as_f64())
        .filter(|v| v.is_finite())
}
fn parse_info(value: &Value) -> Result<(Value, Option<f64>), StreamError> {
    let streams = value["streams"]
        .as_array()
        .ok_or_else(|| failure("영상·음성 트랙을 확인하지 못했습니다."))?;
    if streams.len() != 2 {
        return Err(failure(
            "영상 한 개와 음성 한 개가 있는 녹화만 자동 병합할 수 있습니다.",
        ));
    }
    let mut signature = Vec::new();
    for (index, expected) in ["video", "audio"].iter().enumerate() {
        let s = streams
            .iter()
            .find(|s| s["codec_type"] == *expected)
            .ok_or_else(|| failure("녹화의 영상·음성 트랙 구성이 다릅니다."))?;
        let codec = s["codec_name"].as_str().unwrap_or("");
        if !(if index == 0 {
            matches!(codec, "h264" | "vp8" | "vp9")
        } else {
            matches!(codec, "aac" | "opus")
        }) || s["time_base"].as_str().is_none()
        {
            return Err(failure("자동 병합이 지원하지 않는 코덱입니다."));
        }
        signature.push(json!({"index":s["index"],"type":s["codec_type"],"codec":s["codec_name"],"profile":s["profile"],
            "timeBase":s["time_base"],"width":s["width"],"height":s["height"],"sampleRate":s["sample_rate"],
            "channels":s["channels"],"channelLayout":s["channel_layout"],"extra":s["extradata_hash"]}));
    }
    Ok((
        Value::Array(signature),
        numeric(&value["format"]["duration"]).filter(|v| *v > 0.0),
    ))
}
// A metadata-only child may be delayed by Windows scheduling or disk contention.
// Retry that read once, with more headroom. Never retry mux/cleanup, cancellation,
// malformed media, or a failed decoder as though it were a transient timeout.
fn retry_probe_timeout<T>(
    initial: Duration,
    mut attempt: impl FnMut(Duration) -> Result<T, StreamError>,
) -> Result<T, StreamError> {
    match attempt(initial) {
        Err(error) if error.code == "BROWSER_MERGE_TIMEOUT" => {
            tracing::warn!(
                timeout_seconds = initial.as_secs(),
                "media probe timed out; retrying read once"
            );
            attempt(Duration::from_secs(90))
        }
        result => result,
    }
}

fn probe(
    tools: &MediaTools,
    file: &Path,
    mime: &str,
    cancel: &AtomicBool,
    max_duration: f64,
    packet_clock: bool,
) -> Result<MediaInfo, StreamError> {
    let io_budget = crate::storage_io_budget::BulkReadBudget::for_path(file);
    let probe_started = Instant::now();
    let format = if mime.starts_with("video/webm") {
        "matroska"
    } else {
        "mov"
    };
    let allocation_limit = media_allocation_limit(max_duration).to_string();
    let output = retry_probe_timeout(Duration::from_secs(20), |timeout| {
        let mut cmd = Command::new(&tools.ffprobe);
        cmd.args(["-v","error","-max_alloc",&allocation_limit,"-protocol_whitelist","file","-f",format,"-show_data_hash","sha256","-show_entries",
        "stream=index,codec_type,codec_name,profile,time_base,width,height,sample_rate,channels,channel_layout,extradata_hash:format=duration","-of","json"]).arg(file);
        run_tool(cmd, cancel, timeout, false, None)
    })?;
    let ToolOutput::Bytes(bytes) = output else {
        unreachable!()
    };
    let (signature, duration) = parse_info(
        &serde_json::from_slice::<Value>(&bytes)
            .map_err(|_| failure("미디어 검사 응답이 올바르지 않습니다."))?,
    )?;
    // MediaRecorder WebM often has no Duration header. Even when ffprobe
    // estimates a container duration, derive source boundaries from packets.
    let duration = if let Some(duration) = duration.filter(|_| !packet_clock) {
        duration
    } else {
        let output = retry_probe_timeout(Duration::from_secs(30), |timeout| {
            let mut cmd = Command::new(&tools.ffprobe);
            cmd.args([
                "-v",
                "error",
                "-max_alloc",
                &allocation_limit,
                "-protocol_whitelist",
                "file",
                "-f",
                format,
                "-show_packets",
                "-show_entries",
                "packet=pts_time,dts_time,duration_time",
                "-of",
                "compact=p=0:nk=0",
            ])
            .arg(file);
            run_tool(cmd, cancel, timeout, true, None)
        })?;
        let ToolOutput::Packets(clock) = output else {
            unreachable!()
        };
        clock.duration()?
    };
    if duration > max_duration || duration <= 0.0 {
        return Err(failure("녹화 미디어의 재생 시간이 올바르지 않습니다."));
    }
    // Thousands of tiny segment probes can saturate a seeking HDD without
    // ever reaching the byte-rate ceiling. Leave a cancellable gap between
    // successful local probes; SSD probes remain unchanged.
    if !io_budget.account(
        0,
        probe_started.elapsed().min(Duration::from_millis(250)),
        || cancel.load(Ordering::Acquire),
    ) {
        return Err(cancelled());
    }
    Ok(MediaInfo {
        signature,
        duration,
    })
}
pub(super) fn timeline_duration(
    segments: &[BrowserSegment],
    index: usize,
    media_duration: f64,
) -> Result<f64, StreamError> {
    let segment = &segments[index];
    if (media_duration - segment.duration_seconds).abs()
        > 1.0_f64.max(segment.duration_seconds * 0.05)
    {
        return Err(failure(
            "저장 기록과 실제 조각의 재생 시간이 다릅니다. 원본을 보존했습니다.",
        ));
    }
    match (segment.source_start_seconds, segment.source_end_seconds) {
        (Some(start), Some(end)) => {
            let next = segments
                .get(index + 1)
                .map(|s| s.source_start_seconds)
                .unwrap_or(Some(end))
                .ok_or_else(|| failure("원본 시간축이 서로 다른 조각은 병합하지 않습니다."))?;
            let duration = next - start;
            // AAC can cross the video cut by one frame. Use source cut points,
            // not the max(A/V) segment duration, which accumulates audio drift.
            if duration <= 0.0 || (next - end).abs() > 0.25 {
                return Err(failure("조각 사이의 원본 시간축이 연속적이지 않습니다."));
            }
            Ok(duration)
        }
        (None, None)
            if segments.get(index + 1).is_none_or(|s| {
                s.source_start_seconds.is_none() && s.source_end_seconds.is_none()
            }) =>
        {
            Ok(media_duration)
        }
        _ => Err(failure("원본 시간축이 서로 다른 조각은 병합하지 않습니다.")),
    }
}
fn new_file(path: &Path) -> Result<File, StreamError> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| failure("새 병합 파일을 만들지 못했습니다. 기존 파일은 덮어쓰지 않습니다."))
}
fn rename_new(source: &Path, target: &Path) -> Result<(), StreamError> {
    if fs::symlink_metadata(target).is_ok() {
        return Err(failure("같은 이름의 병합 파일이 이미 있습니다."));
    }
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows::{
            core::PCWSTR,
            Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH},
        };
        let from = source
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let to = target
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        unsafe {
            MoveFileExW(
                PCWSTR(from.as_ptr()),
                PCWSTR(to.as_ptr()),
                MOVEFILE_WRITE_THROUGH,
            )
        }
        .map_err(|_| failure("병합 결과를 확정하지 못했습니다."))?;
    }
    #[cfg(not(windows))]
    {
        fs::hard_link(source, target).map_err(|_| failure("병합 결과를 확정하지 못했습니다."))?;
    }
    Ok(())
}
fn merge_recording(
    job: &BrowserMergeJob,
    tools: Option<&MediaTools>,
    cancel: &AtomicBool,
) -> Result<BrowserMergedOutput, StreamError> {
    let _diagnostic =
        crate::diagnostics::operation("recording_merge", Some(&job.recording.id)).entered();
    let started = Instant::now();
    check_cancel(cancel)?;
    let tools = tools_available(tools)?;
    let root = browser_store::validate_merge_generation(job)?;
    let sources = browser_store::read_merge_segments(job)?;
    let segments = if job.part.is_none() {
        browser_store::parts::export_segments(&job.recording, &sources)?
            .unwrap_or_else(|| sources.clone())
    } else {
        sources.clone()
    };
    if segments.is_empty() {
        return Err(failure("확정된 녹화 조각이 없습니다."));
    }
    let encoded = segments[0].source_start_seconds.is_some();
    if segments.iter().any(|s| {
        s.source_start_seconds.is_some() != encoded || s.source_end_seconds.is_some() != encoded
    }) {
        return Err(failure("원본 시간축이 서로 다른 조각은 병합하지 않습니다."));
    }
    let input_bytes: u64 = segments.iter().map(|s| s.bytes).sum();
    let extra = input_bytes / 20 + 64 * 1024 * 1024;
    let max_output = input_bytes
        .checked_add(extra)
        .ok_or_else(|| failure("병합 크기 한도를 초과했습니다."))?;
    space(&root, max_output)?;
    let list_name = format!("merge-{}.ffconcat", job.token);
    let timeline_name = format!("merged-{}.timeline.jsonl", job.token);
    let ext = if job.recording.mime_type.starts_with("video/webm") {
        "webm"
    } else {
        "mp4"
    };
    let name = format!("merged-{}.{}", job.token, ext);
    let partial = root.join(format!("{name}.partial"));
    let timeline_partial = root.join(format!("{timeline_name}.partial"));
    // Remember this attempt before the first output: a crash/retry must not
    // strand its partial movie after a later, fully verified export succeeds.
    browser_store::cleanup::artifacts::register(job)?;
    let mut manifest = new_file(&root.join(&list_name))?;
    let mut timeline = new_file(&timeline_partial)?;
    manifest
        .write_all(b"ffconcat version 1.0\n")
        .map_err(|_| failure("병합 목록을 저장하지 못했습니다."))?;
    let mut first_signature = None;
    let mut source_hashes = Vec::with_capacity(sources.len());
    let range_parts = if job.part.is_none() && job.recording.progressive.is_some() {
        let parts = browser_store::parts::load(&job.recording)?;
        if parts
            .last()
            .is_some_and(|p| p.end == job.recording.segment_count)
        {
            parts
        } else {
            Vec::new()
        }
    } else {
        Vec::new()
    };
    // Keep final-export inputs immutable while the external muxer reads them.
    let _range_guards = if job.part.is_none() && job.recording.progressive.is_some() {
        segments
            .iter()
            .take(range_parts.len())
            .map(|s| browser_store::cleanup::verification_guard(&root.join(&s.file)))
            .collect::<Result<Vec<_>, _>>()?
    } else {
        Vec::new()
    };
    browser_store::work_progress::phase("source_verification", None, "bytes");
    let (range_hashes, _) = browser_store::cleanup::verified_range_inputs(job, cancel)?;
    let mut offset = 0.0;
    for (index, segment) in segments.iter().enumerate() {
        check_cancel(cancel)?;
        if started.elapsed() > Duration::from_secs(7200) {
            return Err(failure(
                "병합 사전 검사의 제한 시간을 초과했습니다. 원본 조각은 보존됩니다.",
            ));
        }
        let path = root.join(&segment.file);
        if regular(
            &path,
            if index < range_parts.len() {
                256 * 1024 * 1024
            } else {
                MAX_SEGMENT
            },
        )?
        .len()
            != segment.bytes
        {
            return Err(failure("원본 조각의 크기가 저장 기록과 다릅니다."));
        }
        let info = probe(
            tools,
            &path,
            &job.recording.mime_type,
            cancel,
            segment.duration_seconds + 2.0,
            job.recording.mime_type.starts_with("video/webm"),
        )?;
        if first_signature
            .as_ref()
            .is_some_and(|s| *s != info.signature)
        {
            return Err(failure("조각의 코덱·해상도·음성 형식이 달라 무손실 자동 병합을 중단했습니다. 원본 조각은 보존됩니다."));
        }
        if first_signature.is_none() {
            first_signature = Some(info.signature);
        }
        let duration = timeline_duration(&segments, index, info.duration)?;
        // Only fixed native-generated basenames enter the safe concat grammar.
        writeln!(
            manifest,
            "file '{}'\nduration {:.9}",
            segment.file, duration
        )
        .map_err(|_| failure("병합 목록을 저장하지 못했습니다."))?;
        let row = json!({"segmentIndex":segment.index,"sourceFile":segment.file,"mergedStartSeconds":offset,"mergedDurationSeconds":duration,
            "mediaDurationSeconds":info.duration,"recordedDurationSeconds":segment.duration_seconds,
            "sourceStartSeconds":segment.source_start_seconds,"sourceEndSeconds":segment.source_end_seconds,
            "clock":if segment.source_start_seconds.is_some(){"encoded_source"}else{"media_duration"},
            "chatClock":"original_recording_receive_time","chatRewritten":false});
        if let Some(part) = range_parts.get(index) {
            let rows = browser_store::parts::timeline_rows(&root, part, offset, duration)?;
            timeline
                .write_all(&rows)
                .map_err(|_| failure("병합 시간표를 저장하지 못했습니다."))?;
        } else {
            serde_json::to_writer(&mut timeline, &row)
                .map_err(|_| failure("병합 시간표를 저장하지 못했습니다."))?;
            timeline
                .write_all(b"\n")
                .map_err(|_| failure("병합 시간표를 저장하지 못했습니다."))?;
        }
        if timeline
            .metadata()
            .map_err(|_| failure("병합 시간표를 확인하지 못했습니다."))?
            .len()
            > MAX_TIMELINE
        {
            return Err(failure("병합 시간표의 크기 제한을 초과했습니다."));
        }
        offset += duration;
    }
    manifest
        .sync_all()
        .and_then(|()| timeline.sync_all())
        .map_err(|_| failure("병합 목록을 확정하지 못했습니다."))?;
    drop(manifest);
    drop(timeline);
    // Fail incompatible metadata BEFORE reading many GB of media for hashes.
    tracing::info!(recording_id = %job.recording.id, sources = sources.len(), phase = "source_verification", "browser merge progress");
    browser_store::work_progress::phase("source_verification", Some(sources.iter().map(|s| s.bytes).sum()), "bytes");
    for (index, source) in sources.iter().enumerate() {
        check_cancel(cancel)?;
        let hash =
            browser_store::cleanup::source_hash(&root.join(&source.file), source.bytes, cancel)?;
        if range_hashes
            .get(index)
            .is_some_and(|expected| expected != &hash)
        {
            return Err(failure(
                "구간 병합 후 원본 조각이 변경되었습니다. 원본을 보존합니다.",
            ));
        }
        source_hashes.push(hash);
    }
    browser_store::validate_merge_generation(job)?;
    check_cancel(cancel)?;
    tracing::info!(recording_id = %job.recording.id, phase = "mux", "browser merge progress");
    browser_store::work_progress::phase("merging", Some(offset.ceil() as u64), "seconds");
    // Reserve a unique, native-generated derivative first. A killed child
    // leaves a clearly named .partial; finalized/source names are never reused.
    let output = new_file(&partial)?;
    drop(output);
    let mut cmd = Command::new(&tools.ffmpeg);
    let allocation_limit = media_allocation_limit(offset).to_string();
    cmd.current_dir(&root).args([
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-max_alloc",
        &allocation_limit,
        "-xerror",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "concat,mov,matroska,webm",
        "-f",
        "concat",
        "-safe",
        "1",
    ]);
    if let Some(rate) = crate::storage_io_budget::media_read_rate(
        &root,
        sources.iter().map(|source| source.bytes).sum(),
        offset,
    ) {
        cmd.args(["-readrate", &rate]);
    }
    cmd.arg("-i").arg(&list_name).args([
        "-map",
        "0:v:0",
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
        "-map_chapters",
        "-1",
        "-c",
        "copy",
    ]);
    if ext == "mp4" {
        // Local replay already supports byte-range seeks. Relocating moov for
        // HTTP progressive download needlessly rereads/rewrites the full movie.
        cmd.args(["-f", "mp4"]);
    } else {
        cmd.args(["-f", "webm"]);
    }
    // This one exclusive, just-created empty derivative is the only overwrite.
    cmd.args(["-progress", "pipe:1", "-stats_period", "1"]);
    cmd.arg("-y").arg(&partial);
    let timeout = Duration::from_secs(
        (max_output / (1024 * 1024))
            .saturating_add(60)
            .clamp(60, 7200),
    );
    run_tool(cmd, cancel, timeout, false, Some((&partial, max_output)))?;
    browser_store::validate_merge_generation(job)?;
    let bytes = regular(&partial, max_output)?.len();
    if bytes == 0 {
        return Err(failure("병합 결과가 비어 있습니다."));
    }
    let merged = probe(
        tools,
        &partial,
        &job.recording.mime_type,
        cancel,
        offset + 2.0,
        false,
    )?;
    // Muxers can normalize track order/timebase, so final verification compares
    // codecs and media dimensions separately from the strict input signature.
    if (merged.duration - offset).abs() > 0.5 {
        return Err(failure(
            "병합 결과의 재생 시간이 전체 조각과 일치하지 않습니다.",
        ));
    }
    let input = first_signature.unwrap();
    for index in 0..2 {
        for key in ["codec", "width", "height", "sampleRate", "channels"] {
            if merged.signature[index][key] != input[index][key] {
                return Err(failure("병합 후 영상·음성 형식을 검증하지 못했습니다."));
            }
        }
    }
    OpenOptions::new()
        .write(true)
        .open(&partial)
        .and_then(|file| file.sync_all())
        .map_err(|_| failure("병합 영상을 디스크에 확정하지 못했습니다."))?;
    let verification_guard = browser_store::cleanup::verification_guard(&partial)?;
    tracing::info!(recording_id = %job.recording.id, phase = "full_decode", duration_seconds = offset, "browser merge progress");
    browser_store::work_progress::phase("verifying", Some(offset.ceil() as u64), "seconds");
    verify_full_decode(tools, &partial, offset, cancel)?;
    browser_store::work_progress::phase("final_verification", None, "bytes");
    tracing::info!(recording_id = %job.recording.id, phase = "proof", "browser merge progress");
    let cleanup = Some(browser_store::cleanup::write_proof(
        job,
        &source_hashes,
        &partial,
        &timeline_partial,
        cancel,
    )?);
    browser_store::work_progress::phase("finalizing", None, "files");
    drop(verification_guard);
    check_cancel(cancel)?;
    browser_store::validate_merge_generation(job)?;
    rename_new(&timeline_partial, &root.join(&timeline_name))?;
    rename_new(&partial, &root.join(&name))?;
    Ok(BrowserMergedOutput {
        file: name,
        timeline_file: timeline_name,
        bytes,
        duration_seconds: if job.part.is_some() {
            offset
        } else {
            merged.duration
        },
        cleanup,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn long_mp4_indexes_get_bounded_headroom_in_all_media_phases() {
        let mib = 1024 * 1024;
        for duration in [0.0, -1.0, f64::NAN, f64::INFINITY, 15.0, 180.0, 3600.0] {
            assert_eq!(media_allocation_limit(duration), 64 * mib);
        }
        assert_eq!(media_allocation_limit(39877.249313), 512 * mib);
        assert_eq!(media_allocation_limit(24.0 * 3600.0), 1024 * mib);
        assert_eq!(media_allocation_limit(f64::MAX), 1024 * mib);
    }

    #[test]
    fn tool_diagnostics_classify_without_returning_private_input() {
        for (message, category) in [
            (
                "C:/private/name.mp4: Cannot allocate memory",
                "allocation_limit",
            ),
            ("No space left on device", "disk_full"),
            ("Permission denied", "access_denied"),
            ("moov atom not found", "invalid_media"),
            ("secret signed url", "unclassified"),
        ] {
            assert_eq!(tool_error_category(message.as_bytes()), category);
        }
    }
    #[test]
    fn decode_progress_accepts_only_bounded_numeric_tool_fields() {
        assert_eq!(
            decoded_progress_seconds(
                b"out_time_us=2000000\nprogress=continue\nout_time_us=4500000\n"
            ),
            4.5
        );
        assert_eq!(
            decoded_progress_seconds(b"out_time_us=NaN\nout_time_us=-1\nprivate path"),
            0.0
        );
    }

    #[test]
    fn live_ranges_preempt_final_export_admission_until_capture_stops() {
        let dir = tempfile::tempdir().unwrap();
        let store = BrowserCaptureStore::new(dir.path()).unwrap();
        let channel = "a".repeat(32);
        let live = store
            .begin_progressive(dir.path(), &channel, "live", "video/webm")
            .unwrap();
        let stopped = store
            .begin_progressive(dir.path(), &channel, "stopped", "video/webm")
            .unwrap();
        let webm = [
            0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 1, 0, 0, 0, 0, 0, 0, 0,
        ];
        for recording in [&live, &stopped] {
            for index in 0..3 {
                store.append(&recording.id, index, 0, &webm).unwrap();
                store.finish_segment(&recording.id, index, 60.0).unwrap();
            }
        }
        store.finish(&stopped.id, false, None).unwrap();
        // The newest contract prioritizes bounded live SSD evacuation over a
        // potentially hours-long final decode. Final export resumes when idle.
        let mut cursor = 2;
        let (kind, part) = next_job(&store, &mut cursor, true).unwrap().unwrap();
        assert_eq!(kind, JobKind::Part);
        assert_eq!(part.recording.id, live.id);
        browser_store::parts::tests::publish_fixture(&store, &part);
        assert!(next_job(&store, &mut cursor, false).unwrap().is_none());
        store.finish(&live.id, false, None).unwrap();
        assert!(next_job(&store, &mut cursor, true).unwrap().is_none());
        let (kind, final_job) = next_job(&store, &mut cursor, false).unwrap().unwrap();
        assert_eq!(kind, JobKind::Final);
        assert!([live.id, stopped.id].contains(&final_job.recording.id));
        assert!(final_job.part.is_none());
    }
    #[test]
    fn background_job_token_is_preempted_without_stopping_capture_or_global_worker() {
        let dir = tempfile::tempdir().unwrap();
        let store = BrowserCaptureStore::new(dir.path()).unwrap();
        let busy = Arc::new(AtomicBool::new(false));
        let observed = busy.clone();
        let shared = Arc::new(Shared {
            priority_work: Arc::new(move |_| observed.load(Ordering::Acquire)),
            store: Arc::new(Mutex::new(store.clone())),
            tools: None,
            cancel: AtomicBool::new(false),
            state: Mutex::new(WorkerState { wake: false }),
            changed: Condvar::new(),
        });
        let guard = BackgroundGuard::new(&shared, store.clone());
        let record = store
            .begin_progressive(dir.path(), &"a".repeat(32), "preempt fixture", "video/webm")
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        while !guard.cancel.load(Ordering::Acquire) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(guard.cancel.load(Ordering::Acquire));
        assert!(guard.preempted.load(Ordering::Acquire));
        assert!(!shared.cancel.load(Ordering::Acquire));
        assert!(store.has_active());
        store.finish(&record.id, false, None).unwrap();
        drop(guard);
        busy.store(true, Ordering::Release);
        let for_download = BackgroundGuard::new(&shared, store.clone());
        let deadline = Instant::now() + Duration::from_secs(4);
        while !for_download.cancel.load(Ordering::Acquire) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(for_download.preempted.load(Ordering::Acquire));
        assert!(!shared.cancel.load(Ordering::Acquire));
        drop(for_download);
        busy.store(false, Ordering::Release);
        let shutdown = BackgroundGuard::new(&shared, store);
        shared.cancel.store(true, Ordering::Release);
        let deadline = Instant::now() + Duration::from_secs(3);
        while !shutdown.cancel.load(Ordering::Acquire) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(shutdown.cancel.load(Ordering::Acquire));
        assert!(!shutdown.preempted.load(Ordering::Acquire));
    }
    fn segment(index: u64, start: Option<f64>, end: Option<f64>, duration: f64) -> BrowserSegment {
        BrowserSegment {
            index,
            file: format!("segment-{index:012}.mp4"),
            bytes: 20,
            duration_seconds: duration,
            source_start_seconds: start,
            source_end_seconds: end,
        }
    }
    #[test]
    fn encoded_clock_uses_cut_points_not_crossing_aac_frame_duration() {
        let segments = vec![
            segment(0, Some(100.0), Some(112.02), 12.02),
            segment(1, Some(112.0), Some(124.0), 12.0),
        ];
        assert_eq!(timeline_duration(&segments, 0, 12.02).unwrap(), 12.0);
        assert_eq!(timeline_duration(&segments, 1, 12.0).unwrap(), 12.0);
        let mut gap = segments;
        gap[1].source_start_seconds = Some(113.0);
        assert!(timeline_duration(&gap, 0, 12.02).is_err());
    }
    #[test]
    fn legacy_uses_media_clock_and_mixed_or_implausible_clocks_fail() {
        let mut segments = vec![segment(0, None, None, 15.01), segment(1, None, None, 15.02)];
        assert_eq!(timeline_duration(&segments, 0, 14.9).unwrap(), 14.9);
        assert!(timeline_duration(&segments, 0, 3.0).is_err());
        segments[1].source_start_seconds = Some(10.0);
        assert!(timeline_duration(&segments, 0, 15.0).is_err());
    }
    #[test]
    fn packet_clock_handles_unknown_container_duration_without_collecting_packets() {
        let mut clock = PacketClock::default();
        clock.line("pts_time=-0.007000|dts_time=N/A|duration_time=0.020000");
        clock.line("pts_time=14.973000|dts_time=14.973000|duration_time=0.020000");
        assert!((clock.duration().unwrap() - 15.0).abs() < 1e-8);
        clock.line("pts_time=nan|dts_time=N/A|duration_time=0.02");
        assert_eq!(clock.count, 2);
    }
    #[test]
    fn probe_retries_only_timeout_once_with_bounded_headroom() {
        let mut calls = Vec::new();
        let result = retry_probe_timeout(Duration::from_secs(20), |timeout| {
            calls.push(timeout.as_secs());
            if calls.len() == 1 {
                Err(StreamError::new("BROWSER_MERGE_TIMEOUT", "timeout", true))
            } else {
                Ok(42)
            }
        });
        assert_eq!(result.unwrap(), 42);
        assert_eq!(calls, [20, 90]);
        for code in [
            "BROWSER_MERGE_CANCELLED",
            "BROWSER_MERGE_FAILED",
            "BROWSER_MERGE_TIMEOUT",
        ] {
            let mut calls = 0;
            let result: Result<(), _> = retry_probe_timeout(Duration::from_secs(20), |_| {
                calls += 1;
                Err(StreamError::new(code, "fixture", true))
            });
            assert_eq!(result.unwrap_err().code, code);
            assert_eq!(
                calls,
                if code == "BROWSER_MERGE_TIMEOUT" {
                    2
                } else {
                    1
                }
            );
        }
    }
    #[test]
    fn full_decode_parallelism_leaves_most_cpu_capacity_for_viewing() {
        for (cpus, expected) in [(0, 1), (1, 1), (4, 1), (8, 2), (16, 4), (128, 4)] {
            assert_eq!(verification_threads(cpus), expected);
        }
    }
    #[test]
    fn missing_or_relative_tools_never_execute() {
        assert_eq!(
            tools_available(None).unwrap_err().code,
            "BROWSER_MERGE_TOOL_MISSING"
        );
        assert!(tools_available(Some(&MediaTools {
            ffmpeg: "ffmpeg.exe".into(),
            ffprobe: "ffprobe.exe".into()
        }))
        .is_err());
    }
    #[test]
    fn cancelled_job_never_creates_derivatives_and_existing_targets_survive() {
        assert_eq!(
            check_cancel(&AtomicBool::new(true)).unwrap_err().code,
            "BROWSER_MERGE_CANCELLED"
        );
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("existing");
        fs::write(&path, b"original").unwrap();
        assert!(new_file(&path).is_err());
        assert!(rename_new(&dir.path().join("absent"), &path).is_err());
        assert_eq!(fs::read(path).unwrap(), b"original");
    }

    #[test]
    fn process_fixture_child() {
        match std::env::var("ATSUMI_MERGE_TEST_CHILD").as_deref() {
            Ok("wait") => thread::sleep(Duration::from_secs(30)),
            Ok("large") => {
                let block = "x".repeat(8192);
                for _ in 0..64 {
                    println!("{block}");
                }
            }
            _ => {}
        }
    }
    fn child_fixture(mode: &str) -> Command {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args([
            "--exact",
            "streaming::browser_merge::tests::process_fixture_child",
            "--nocapture",
        ])
        .env("ATSUMI_MERGE_TEST_CHILD", mode);
        cmd
    }
    #[test]
    fn tool_cancellation_kills_waits_and_joins_pipes_without_holding_store() {
        let cancel = Arc::new(AtomicBool::new(false));
        let trigger = cancel.clone();
        let notifier = thread::spawn(move || {
            thread::sleep(Duration::from_millis(250));
            trigger.store(true, Ordering::Release);
        });
        let started = Instant::now();
        let result = run_tool(
            child_fixture("wait"),
            &cancel,
            Duration::from_secs(10),
            false,
            None,
        );
        notifier.join().unwrap();
        assert_eq!(result.err().unwrap().code, "BROWSER_MERGE_CANCELLED");
        assert!(started.elapsed() < Duration::from_secs(5));
    }
    #[test]
    fn oversized_tool_stdout_is_drained_but_never_retained_unbounded() {
        assert!(run_tool(
            child_fixture("large"),
            &AtomicBool::new(false),
            Duration::from_secs(10),
            false,
            None
        )
        .is_err());
    }
    #[test]
    fn missing_tools_background_job_preserves_terminal_video_and_can_be_retried() {
        let dir = tempfile::tempdir().unwrap();
        let store = BrowserCaptureStore::new(dir.path()).unwrap();
        let recording = store
            .begin(
                dir.path(),
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "synthetic",
                "video/webm",
            )
            .unwrap();
        let bytes = [0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        store.append(&recording.id, 0, 0, &bytes).unwrap();
        store.finish_segment(&recording.id, 0, 15.0).unwrap();
        store.finish(&recording.id, false, None).unwrap();
        let store = Arc::new(Mutex::new(store));
        let worker = BrowserMergeWorker::start(store.clone(), None).unwrap();
        let started = Instant::now();
        loop {
            let recording = store.lock().unwrap().snapshot().unwrap().remove(0);
            if recording
                .merge
                .is_some_and(|m| m.status == BrowserMergeStatus::Blocked)
            {
                break;
            }
            assert!(started.elapsed() < Duration::from_secs(3));
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(worker.retry(Some(&recording.id)).unwrap(), 1);
        worker.shutdown_and_wait();
        let snapshot = store.lock().unwrap().snapshot().unwrap().remove(0);
        assert_eq!(
            snapshot.status,
            super::super::browser_store::BrowserRecordingStatus::Stopped
        );
        assert_eq!(
            fs::read(Path::new(&recording.output_dir).join("segment-000000000000.webm")).unwrap(),
            bytes
        );
        assert!(worker.retry(None).is_err());
    }

    fn e2e_tools() -> MediaTools {
        let bin = PathBuf::from(
            std::env::var_os("ATSUMI_MERGE_TEST_TOOLS_DIR")
                .expect("explicit synthetic-only media-tools directory is required"),
        );
        let tools = MediaTools {
            ffmpeg: bin.join("ffmpeg.exe"),
            ffprobe: bin.join("ffprobe.exe"),
        };
        tools_available(Some(&tools)).unwrap();
        tools
    }
    #[test]
    #[ignore = "requires managed media tools"]
    fn library_preview_is_jpeg_and_leaves_no_artifact() {
        let tools = e2e_tools();
        let root = tempfile::tempdir().unwrap();
        let video = root.path().join("녹화 시험.webm");
        let original = synthetic_webm(&tools);
        fs::write(&video, &original).unwrap();
        let bytes = preview_frame(&tools, &video, &AtomicBool::new(false)).unwrap();
        assert!(bytes.len() > 100 && bytes.len() <= MAX_INFO);
        assert_eq!(fs::read(&video).unwrap(), original);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
        assert!(preview_frame(&tools, &video, &AtomicBool::new(true)).is_none());
    }

    fn synthetic_webm(tools: &MediaTools) -> Vec<u8> {
        let mut cmd = Command::new(&tools.ffmpeg);
        cmd.args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=160x90:r=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000",
            "-t",
            "1",
            "-c:v",
            "libvpx",
            "-threads",
            "1",
            "-deadline",
            "realtime",
            "-cpu-used",
            "8",
            "-b:v",
            "200k",
            "-c:a",
            "libopus",
            "-b:a",
            "48k",
            "-live",
            "1",
            "-f",
            "webm",
            "pipe:1",
        ]);
        let ToolOutput::Bytes(bytes) = run_tool(
            cmd,
            &AtomicBool::new(false),
            Duration::from_secs(20),
            false,
            None,
        )
        .unwrap() else {
            unreachable!()
        };
        assert!(bytes.starts_with(&[0x1a, 0x45, 0xdf, 0xa3]));
        bytes
    }
    fn verify_decode(tools: &MediaTools, file: &Path) {
        let mut cmd = Command::new(&tools.ffmpeg);
        cmd.args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-xerror",
            "-protocol_whitelist",
            "file",
            "-i",
        ])
        .arg(file)
        .args(["-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"]);
        run_tool(
            cmd,
            &AtomicBool::new(false),
            Duration::from_secs(20),
            false,
            None,
        )
        .unwrap();
    }

    fn synthetic_mp4(tools: &MediaTools) -> Vec<u8> {
        synthetic_mp4_seconds(tools, 15)
    }
    #[test]
    #[ignore = "explicit verified tools; creates temporary synthetic 12-hour sample-index regression"]
    fn synthetic_ffmpeg_twelve_hour_mp4_index_exceeds_old_limit_and_new_limit_succeeds() {
        let tools = e2e_tools();
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("minute.mp4");
        fs::write(&source, synthetic_mp4_seconds(&tools, 60)).unwrap();
        let output = directory.path().join("twelve-hours.mp4");
        let duration = 12.0 * 3600.0;
        let mux = |limit: u64, target: &Path| {
            let mut cmd = Command::new(&tools.ffmpeg);
            cmd.args([
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-xerror",
                "-max_alloc",
                &limit.to_string(),
                "-stream_loop",
                "-1",
                "-i",
            ])
            .arg(&source)
            .args([
                "-t", "43200", "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "mp4", "-y",
            ])
            .arg(target);
            run_tool(
                cmd,
                &AtomicBool::new(false),
                Duration::from_secs(600),
                false,
                None,
            )
        };
        #[cfg(windows)]
        let sink = Path::new("NUL");
        #[cfg(not(windows))]
        let sink = Path::new("/dev/null");
        assert_eq!(
            mux(64 * 1024 * 1024, sink).err().unwrap().code,
            "BROWSER_MERGE_MEMORY_LIMIT"
        );
        mux(media_allocation_limit(duration), &output).unwrap();
        let info = probe(
            &tools,
            &output,
            "video/mp4",
            &AtomicBool::new(false),
            duration + 2.0,
            false,
        )
        .unwrap();
        assert!((info.duration - duration).abs() < 0.5);
        assert!(fs::metadata(output).unwrap().len() > 0);
    }
    fn synthetic_mp4_seconds(tools: &MediaTools, seconds: u32) -> Vec<u8> {
        let video = format!("color=c=blue:s=160x90:r=25:duration={seconds}");
        let audio = format!("sine=frequency=440:sample_rate=48000:duration={seconds}.1");
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("synthetic.mp4");
        let mut cmd = Command::new(&tools.ffmpeg);
        cmd.args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            &video,
            "-f",
            "lavfi",
            "-i",
            // Supply complete audio coverage beyond the last video frame. A
            // shared output cutoff can truncate AAC before the video's end.
            &audio,
            "-c:v",
            "libopenh264",
            "-threads",
            "1",
            "-g",
            "25",
            "-b:v",
            "200k",
            "-c:a",
            "aac",
            "-b:a",
            "64k",
            "-video_track_timescale",
            "6000",
            "-movflags",
            "+frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
        ])
        .arg(&output);
        run_tool(
            cmd,
            &AtomicBool::new(false),
            Duration::from_secs(20),
            false,
            None,
        )
        .unwrap();
        assert!(fs::metadata(&output).unwrap().len() < 16 * 1024 * 1024);
        let bytes = fs::read(output).unwrap();
        assert_eq!(&bytes[4..8], b"ftyp");
        assert!(bytes.windows(4).any(|window| window == b"moof"));
        bytes
    }

    fn fixture_atoms(mut bytes: &[u8]) -> Vec<(&[u8], &[u8])> {
        let mut result = Vec::new();
        while !bytes.is_empty() {
            assert!(bytes.len() >= 8);
            let size = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
            assert!((8..=bytes.len()).contains(&size));
            result.push((&bytes[4..8], &bytes[..size]));
            bytes = &bytes[size..];
        }
        result
    }
    fn native_encoded_fixture(
        media: &[u8],
        expected_segments: usize,
    ) -> Vec<super::super::browser::encoded::fmp4::EncodedSegment> {
        use super::super::browser::encoded::fmp4::{EncodedMuxer, EncodedTrackInput};
        let mut init = Vec::new();
        let mut fragments = Vec::new();
        for (kind, atom) in fixture_atoms(media) {
            match kind {
                b"ftyp" => init.extend_from_slice(atom),
                b"moov" => {
                    // FFmpeg's encoder-name metadata is not part of the site's
                    // supported init subset. Strip only that synthetic udta box;
                    // compressed samples and timestamps are untouched.
                    let children = fixture_atoms(&atom[8..])
                        .into_iter()
                        .filter(|(kind, _)| *kind != b"udta")
                        .flat_map(|(_, bytes)| bytes.iter().copied())
                        .collect::<Vec<_>>();
                    init.extend_from_slice(&((children.len() + 8) as u32).to_be_bytes());
                    init.extend_from_slice(b"moov");
                    init.extend(children);
                }
                b"moof" | b"mdat" => fragments.push(atom),
                b"mfra" | b"free" => {}
                _ => panic!("unexpected synthetic top-level atom"),
            }
        }
        let mut muxer = EncodedMuxer::new(vec![EncodedTrackInput {
            track_index: 0,
            mime_type: "video/mp4;codecs=avc1.42E01E,mp4a.40.2".into(),
            init,
        }])
        .unwrap();
        let mut segments = Vec::new();
        for fragment in fragments {
            segments.extend(muxer.push(0, fragment).unwrap());
        }
        segments.extend(muxer.finish().unwrap());
        assert_eq!(segments.len(), expected_segments);
        segments
    }

    #[test]
    #[ignore = "explicit verified media tools; temporary encoded-clock AVC/AAC concat and decode"]
    fn synthetic_ffmpeg_fragmented_mp4_uses_source_cut_points_then_cleans_verified_originals() {
        let tools = e2e_tools();
        let media = synthetic_mp4(&tools);
        let segments = native_encoded_fixture(&media, 2);
        let dir = tempfile::tempdir().unwrap();
        let store = BrowserCaptureStore::new(dir.path()).unwrap();
        let recording = store
            .begin(
                dir.path(),
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "synthetic encoded clock",
                "video/mp4",
            )
            .unwrap();
        for (index, segment) in segments.iter().enumerate() {
            store
                .append(&recording.id, index as u64, 0, &segment.bytes)
                .unwrap();
            store
                .finish_segment_source(
                    &recording.id,
                    index as u64,
                    segment.duration_seconds,
                    Some(segment.source_start_seconds),
                    Some(segment.source_end_seconds),
                )
                .unwrap();
        }
        store.finish(&recording.id, false, None).unwrap();
        let output_root = Path::new(&recording.output_dir);
        let journal = fs::read(output_root.join("segments.jsonl")).unwrap();
        let job = store.take_merge_job().unwrap().unwrap();
        let result = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
        let timeline = fs::read_to_string(output_root.join(&result.timeline_file)).unwrap();
        let rows = timeline
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap())
            .collect::<Vec<_>>();
        assert_eq!(rows.len(), 2);
        let cut = segments[1].source_start_seconds - segments[0].source_start_seconds;
        assert_eq!(rows[0]["mergedDurationSeconds"], cut);
        assert_eq!(rows[1]["mergedStartSeconds"], cut);
        assert_eq!(rows[0]["clock"], "encoded_source");
        verify_decode(&tools, &output_root.join(&result.file));
        store.complete_merge(&job, result).unwrap();
        for (index, segment) in segments.iter().enumerate() {
            assert_eq!(
                fs::read(output_root.join(format!("segment-{index:012}.mp4"))).unwrap(),
                segment.bytes
            );
        }
        assert_eq!(
            fs::read(output_root.join("segments.jsonl")).unwrap(),
            journal
        );
        let replay = store.replay_source(&recording.id).unwrap();
        assert!(replay.media.metadata().unwrap().len() > 0);
        assert!(store.take_cleanup_job().unwrap().is_none());
        drop(replay);
        let cleanup_job = store.take_cleanup_job().unwrap().unwrap();
        let result =
            browser_store::cleanup::remove_verified_sources(&cleanup_job, &AtomicBool::new(false));
        assert!(result.complete);
        assert_eq!(result.deleted, 2);
        store.finish_cleanup(&cleanup_job, result).unwrap();
        for index in 0..2 {
            assert!(!output_root
                .join(format!("segment-{index:012}.mp4"))
                .exists());
        }
        assert!(store.replay_source(&recording.id).unwrap().media.metadata().unwrap().len() > 0);
        let reopened = BrowserCaptureStore::new(dir.path())
            .unwrap()
            .snapshot()
            .unwrap()
            .remove(0);
        assert_eq!(reopened.merge.unwrap().status, BrowserMergeStatus::Complete);
    }

    #[test]
    #[ignore = "explicit verified tools; offline live-range publish, replay and final export"]
    fn synthetic_ffmpeg_progressive_ranges_replay_while_recording_and_export_once() {
        use tauri::http::{header, Request, StatusCode};
        let tools = e2e_tools();
        let media = synthetic_mp4(&tools);
        let segments = native_encoded_fixture(&media, 2);
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Mutex::new(BrowserCaptureStore::new(dir.path()).unwrap()));
        let recording = store
            .lock()
            .unwrap()
            .begin_progressive(
                dir.path(),
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "progressive fixture",
                "video/mp4",
            )
            .unwrap();
        let root = Path::new(&recording.output_dir);
        fs::write(root.join("chat.jsonl"), b"").unwrap();
        let mut retired_part_files = Vec::new();
        for (index, segment) in segments.iter().enumerate() {
            let store = store.lock().unwrap();
            store
                .append(&recording.id, index as u64, 0, &segment.bytes)
                .unwrap();
            store
                .finish_segment_source(
                    &recording.id,
                    index as u64,
                    segment.duration_seconds,
                    Some(segment.source_start_seconds),
                    Some(segment.source_end_seconds),
                )
                .unwrap();
            let job = store.take_short_part_job().unwrap().unwrap();
            let output = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
            assert!(
                output.cleanup.is_some(),
                "range evidence is saved but does not authorize source deletion yet"
            );
            retired_part_files.extend([
                output.file.clone(),
                output.timeline_file.clone(),
                format!("merge-{}.ffconcat", job.token),
                output.cleanup.as_ref().unwrap().file.clone(),
            ]);
            store.finish_part_job(&job, Ok(output)).unwrap();
            assert!(store.has_active());
            assert!(store.take_short_part_job().unwrap().is_none());
        }
        let replay = super::super::replay::ReplayService::new(dir.path(), store.clone());
        let session = replay.open(&recording.id).unwrap();
        assert!(session.recording_active);
        assert_eq!(session.parts.len(), 2);
        assert!((session.parts[1].start_seconds - segments[0].duration_seconds).abs() < 0.1);
        for part in 0..2 {
            let request = Request::builder()
                .uri(format!(
                    "http://atsumi-replay.localhost/{}/part/{part}",
                    session.token
                ))
                .header(header::ORIGIN, "http://tauri.localhost")
                .header(header::RANGE, "bytes=0-127")
                .body(vec![])
                .unwrap();
            let response = replay.media_response(&request, "main");
            assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(&response.body()[4..8], b"ftyp");
        }
        // Continued chat capture must not invalidate the immutable replay prefix.
        fs::OpenOptions::new()
            .append(true)
            .open(root.join("chat.jsonl"))
            .unwrap()
            .write_all(b"{\"future\":true}\n")
            .unwrap();
        let request = Request::builder()
            .uri(format!(
                "http://atsumi-replay.localhost/{}/part/0",
                session.token
            ))
            .header(header::RANGE, "bytes=0-127")
            .body(vec![])
            .unwrap();
        assert_eq!(
            replay.media_response(&request, "main").status(),
            StatusCode::PARTIAL_CONTENT
        );
        for route in ["part/2", "part/-1", "part/%2e%2e", "part/0/extra"] {
            let request = Request::builder()
                .uri(format!(
                    "http://atsumi-replay.localhost/{}/{route}",
                    session.token
                ))
                .body(vec![])
                .unwrap();
            assert!(!replay
                .media_response(&request, "main")
                .status()
                .is_success());
        }
        store
            .lock()
            .unwrap()
            .finish(&recording.id, false, None)
            .unwrap();
        let job = store.lock().unwrap().take_merge_job().unwrap().unwrap();
        // A previous attempt can leave a reserved empty media file after a
        // crash. A later verified export must clean it, not keep copying it to
        // the archive. No partial is discarded before the final proof exists.
        browser_store::cleanup::artifacts::register(&job).unwrap();
        let failed_partial = format!("merged-{}.mp4.partial", job.token);
        fs::write(root.join(&failed_partial), b"").unwrap();
        store
            .lock()
            .unwrap()
            .fail_merge(
                &job,
                BrowserMergeStatus::Failed,
                "synthetic interrupted mux",
            )
            .unwrap();
        assert!(store.lock().unwrap().take_cleanup_job().unwrap().is_none());
        assert!(root.join(&failed_partial).is_file());
        store
            .lock()
            .unwrap()
            .retry_merges(Some(&recording.id))
            .unwrap();
        let job = store.lock().unwrap().take_merge_job().unwrap().unwrap();
        let output = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
        verify_decode(&tools, &root.join(&output.file));
        store.lock().unwrap().complete_merge(&job, output).unwrap();
        assert!(store.lock().unwrap().take_merge_job().unwrap().is_none());
        assert!(store.lock().unwrap().take_part_job().unwrap().is_none());
        // A live-prefix reader remains valid through publication of the full MP4.
        assert_eq!(
            replay.media_response(&request, "main").status(),
            StatusCode::PARTIAL_CONTENT
        );
        let cleanup = store.lock().unwrap().take_cleanup_job().unwrap().unwrap();
        let outcome =
            browser_store::cleanup::remove_verified_sources(&cleanup, &AtomicBool::new(false));
        assert!(outcome.complete, "verified raw segments and range derivatives retire after final publication (sources: {})", outcome.deleted);
        store
            .lock()
            .unwrap()
            .finish_cleanup(&cleanup, outcome)
            .unwrap();
        assert!(!root.join("segment-000000000000.mp4").exists());
        assert_eq!(
            replay.media_response(&request, "main").status(),
            StatusCode::PARTIAL_CONTENT
        );
        replay.close(&session.token).unwrap();
        replay.shutdown_and_wait();
        drop(replay);
        assert!(!root.join(&failed_partial).exists());
        assert!(!root.join(format!("merge-{}.ffconcat", job.token)).exists());
        for file in retired_part_files {
            assert!(!root.join(&file).exists(), "{file}");
        }
        assert_eq!(
            fs::read(root.join("chat.jsonl")).unwrap(),
            b"{\"future\":true}\n"
        );
        drop(store);
        let recovered = BrowserCaptureStore::new(dir.path()).unwrap();
        assert_eq!(
            recovered.snapshot().unwrap()[0]
                .progressive
                .as_ref()
                .unwrap()
                .part_count,
            2
        );
        assert_eq!(
            recovered.snapshot().unwrap()[0]
                .merge
                .as_ref()
                .unwrap()
                .status,
            BrowserMergeStatus::Complete
        );
    }

    #[test]
    #[ignore = "explicit verified tools and ATSUMI_ARCHIVE_TEST_ROOT; synthetic cross-volume rolling capture only"]
    fn synthetic_ffmpeg_rolling_ssd_offload_tail_export_and_cleanup() {
        rolling_archive_e2e(false);
    }

    #[test]
    #[ignore = "explicit verified tools and synthetic cross-volume source-preserving repair"]
    fn synthetic_ffmpeg_repair_retains_ssd_and_hdd_originals() {
        rolling_archive_e2e(true);
    }

    fn rolling_archive_e2e(preserve: bool) {
        let tools = e2e_tools();
        let parent = PathBuf::from(
            std::env::var_os("ATSUMI_ARCHIVE_TEST_ROOT")
                .expect("explicit synthetic archive destination"),
        );
        let archive = tempfile::Builder::new()
            .prefix("atsumi-rolling-fixture-")
            .tempdir_in(&parent)
            .unwrap();
        let dir = tempfile::tempdir().unwrap();
        let store = BrowserCaptureStore::new(dir.path()).unwrap();
        let record = store
            .begin_with_storage(
                dir.path(),
                Some(archive.path()),
                &"a".repeat(32),
                "synthetic rolling capture",
                "video/mp4",
                true,
            )
            .unwrap();
        let segments = native_encoded_fixture(&synthetic_mp4(&tools), 2);
        assert_eq!(segments.len(), 2);
        for (i, segment) in segments.iter().enumerate() {
            store
                .append(&record.id, i as u64, 0, &segment.bytes)
                .unwrap();
            store
                .finish_segment_source(
                    &record.id,
                    i as u64,
                    segment.duration_seconds,
                    Some(segment.source_start_seconds),
                    Some(segment.source_end_seconds),
                )
                .unwrap();
            if i == 0 {
                let job = store.take_short_part_job().unwrap().unwrap();
                let output = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
                store.finish_part_job(&job, Ok(output)).unwrap();
                let offload = store.take_offload_job().unwrap().unwrap();
                browser_store::archive::offload::run(&store, &offload, &AtomicBool::new(false));
                let snapshot = store.snapshot().unwrap().remove(0);
                assert_eq!(
                    snapshot
                        .progressive
                        .as_ref()
                        .unwrap()
                        .offloaded_segment_count,
                    1,
                    "{:?}",
                    snapshot.archive
                );
                assert!(!Path::new(&record.output_dir)
                    .join("segment-000000000000.mp4")
                    .exists());
                let mut replay = store.replay_source(&record.id).unwrap();
                assert_eq!(replay.parts.len(), 1);
                let mut header = [0u8; 8];
                replay.media.read_exact(&mut header).unwrap();
                assert_eq!(&header[4..8], b"ftyp");
                drop(replay);
            }
        }
        let chat = b"{\"fixture\":\"original chat retained\"}\n";
        fs::write(Path::new(&record.output_dir).join("chat.jsonl"), chat).unwrap();
        store.finish(&record.id, false, None).unwrap();
        if preserve { store.preserve_recording_sources(&record.id).unwrap(); }
        let offload = store.take_offload_job().unwrap().unwrap();
        browser_store::archive::offload::run(&store, &offload, &AtomicBool::new(false));
        let ready = store.snapshot().unwrap().remove(0);
        assert_eq!(
            ready.archive.as_ref().unwrap().status,
            browser_store::archive::ArchiveStatus::Complete,
            "{:?}",
            ready.archive
        );
        assert!(Path::new(&ready.output_dir).starts_with(fs::canonicalize(archive.path()).unwrap()));
        assert_eq!(Path::new(&record.output_dir).join("segment-000000000001.mp4").exists(), preserve);
        let tail = store.take_part_job().unwrap().unwrap();
        let output = merge_recording(&tail, Some(&tools), &AtomicBool::new(false)).unwrap();
        store.finish_part_job(&tail, Ok(output)).unwrap();
        let job = store.take_merge_job().unwrap().unwrap();
        let output = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
        let media = Path::new(&ready.output_dir).join(&output.file);
        verify_decode(&tools, &media);
        let timeline =
            fs::read_to_string(Path::new(&ready.output_dir).join(&output.timeline_file)).unwrap();
        assert_eq!(timeline.lines().count(), segments.len());
        store.complete_merge(&job, output).unwrap();
        if preserve {
            assert!(store.take_cleanup_job().unwrap().is_none());
            for (i, original) in segments.iter().enumerate() {
                assert_eq!(fs::read(Path::new(&ready.output_dir).join(format!("segment-{i:012}.mp4"))).unwrap(), original.bytes);
            }
        } else {
            let cleanup = store.take_cleanup_job().unwrap().unwrap();
            let outcome = browser_store::cleanup::remove_verified_sources(&cleanup, &AtomicBool::new(false));
            assert!(outcome.complete);
            assert_eq!(outcome.deleted, 2);
            store.finish_cleanup(&cleanup, outcome).unwrap();
        }
        assert_eq!(
            fs::read(Path::new(&ready.output_dir).join("chat.jsonl")).unwrap(),
            chat
        );
        for i in 0..2 {
            assert_eq!(Path::new(&ready.output_dir)
                .join(format!("segment-{i:012}.mp4"))
                .exists(), preserve);
        }
        for _ in 0..2 {
            let reopened = BrowserCaptureStore::new(dir.path()).unwrap();
            assert_eq!(reopened.merged_file(&record.id).unwrap(), media);
        }
        println!("Synthetic SSD -> HDD: live verified range, original fragments, unmerged tail, full A/V decode, timeline, cleanup, twice-recovery passed");
    }

    #[test]
    #[ignore = "explicit verified media tools; generates and merges temporary synthetic media only"]
    fn synthetic_ffmpeg_long_ranges_keep_original_chat_timeline_and_discard_prefix_cache() {
        let tools = e2e_tools();
        let segments = native_encoded_fixture(&synthetic_mp4_seconds(&tools, 190), 16);
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Mutex::new(BrowserCaptureStore::new(dir.path()).unwrap()));
        let recording = store
            .lock()
            .unwrap()
            .begin_progressive(
                dir.path(),
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "long range fixture",
                "video/mp4",
            )
            .unwrap();
        let root = Path::new(&recording.output_dir);
        for (index, segment) in segments.iter().enumerate() {
            let store = store.lock().unwrap();
            store
                .append(&recording.id, index as u64, 0, &segment.bytes)
                .unwrap();
            store
                .finish_segment_source(
                    &recording.id,
                    index as u64,
                    segment.duration_seconds,
                    Some(segment.source_start_seconds),
                    Some(segment.source_end_seconds),
                )
                .unwrap();
        }
        fs::write(root.join("chat.jsonl"), b"{\"sequence\":1,\"sender\":\"fixture\",\"text\":\"saved chat\",\"serverTime\":null,\"receivedAt\":1,\"offsetSeconds\":5,\"broadcastOffsetSeconds\":null}\n").unwrap();
        let job = store.lock().unwrap().take_part_job().unwrap().unwrap();
        let output = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
        assert!(output.duration_seconds >= 180.0);
        store
            .lock()
            .unwrap()
            .finish_part_job(&job, Ok(output))
            .unwrap();
        let replay = super::super::replay::ReplayService::new(dir.path(), store.clone());
        let ready = |token: &str| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let page = replay.chat_at(token, 10.0, 1, None).unwrap();
                assert_ne!(page.index_state, "failed", "{:?}", page.warnings);
                if page.index_state == "ready" {
                    assert_eq!(page.items.len(), 1);
                    break;
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(5));
            }
        };
        let prefix = replay.open(&recording.id).unwrap();
        ready(&prefix.token);
        store
            .lock()
            .unwrap()
            .finish(&recording.id, false, None)
            .unwrap();
        // The final short range must be normalized too; mixing raw tail clocks
        // with normalized ranges previously forced a full raw fallback.
        assert!(store.lock().unwrap().take_merge_job().unwrap().is_none());
        let tail = store.lock().unwrap().take_part_job().unwrap().unwrap();
        let output = merge_recording(&tail, Some(&tools), &AtomicBool::new(false)).unwrap();
        store.lock().unwrap().finish_part_job(&tail, Ok(output)).unwrap();
        assert!(store.lock().unwrap().take_part_job().unwrap().is_none());
        let job = store.lock().unwrap().take_merge_job().unwrap().unwrap();
        assert_eq!(
            job.recording.progressive.as_ref().unwrap().segment_count, job.recording.segment_count
        );
        let output = merge_recording(&job, Some(&tools), &AtomicBool::new(false)).unwrap();
        let timeline = fs::read_to_string(root.join(&output.timeline_file)).unwrap();
        assert_eq!(
            timeline.lines().count(),
            segments.len(),
            "final timeline must keep original tiny-segment rows"
        );
        store.lock().unwrap().complete_merge(&job, output).unwrap();
        let final_session = replay.open(&recording.id).unwrap();
        ready(&final_session.token);
        assert!(final_session.parts.is_empty());
        replay.close(&prefix.token).unwrap();
        replay.close(&final_session.token).unwrap();
        replay.shutdown_and_wait();
        drop(replay);
        let cleanup_job = store.lock().unwrap().take_cleanup_job().unwrap().unwrap();
        let cleaned =
            browser_store::cleanup::remove_verified_sources(&cleanup_job, &AtomicBool::new(false));
        assert!(cleaned.complete);
        assert_eq!(cleaned.deleted, segments.len() as u64);
        store
            .lock()
            .unwrap()
            .finish_cleanup(&cleanup_job, cleaned)
            .unwrap();
        assert!(!root.join("segment-000000000000.mp4").exists());
        assert!(root.join("chat.jsonl").exists());
        let files: Vec<_> = fs::read_dir(dir.path().join("streaming/replay"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(
            !files.iter().any(|n| n.starts_with("prefix-")),
            "temporary prefix snapshots retire when closed"
        );
        assert_eq!(
            files.iter().filter(|n| n.starts_with("index-v2-")).count(),
            1,
            "only the stable final index persists"
        );
    }

    #[test]
    #[ignore = "explicit verified media tools; generates and merges temporary synthetic media only"]
    fn synthetic_ffmpeg_webm_without_duration_korean_path_single_and_multiple_readonly_sources() {
        let tools = e2e_tools();
        let media = synthetic_webm(&tools);
        let first_cluster = media
            .windows(4)
            .position(|w| w == [0x1f, 0x43, 0xb6, 0x75])
            .unwrap();
        assert!(
            !media[..first_cluster].windows(2).any(|w| w == [0x44, 0x89]),
            "pipe fixture has no EBML Duration element"
        );
        for count in [1u64, 2] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("한국어 녹화 병합 검사");
            fs::create_dir(&root).unwrap();
            let store = BrowserCaptureStore::new(&root).unwrap();
            let recording = store
                .begin(
                    &root,
                    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "synthetic only",
                    "video/webm;codecs=vp8,opus",
                )
                .unwrap();
            for index in 0..count {
                store.append(&recording.id, index, 0, &media).unwrap();
                store.finish_segment(&recording.id, index, 1.0).unwrap();
            }
            store
                .finish_with_chat(&recording.id, false, None, true, "partial", 2)
                .unwrap();
            let output_root = Path::new(&recording.output_dir);
            fs::write(
                output_root.join("chat.jsonl"),
                b"synthetic chat preserved\n",
            )
            .unwrap();
            let first = output_root.join("segment-000000000000.webm");
            let original_permissions = fs::metadata(&first).unwrap().permissions();
            let mut readonly = original_permissions.clone();
            readonly.set_readonly(true);
            fs::set_permissions(&first, readonly).unwrap();
            let job = store.take_merge_job().unwrap().unwrap();
            let result = merge_recording(&job, Some(&tools), &AtomicBool::new(false));
            // Restore only this temporary fixture's flag so cleanup remains portable.
            fs::set_permissions(&first, original_permissions).unwrap();
            let merged = result.unwrap();
            assert!((merged.duration_seconds - count as f64).abs() < 0.15);
            assert_eq!(fs::read(&first).unwrap(), media);
            assert_eq!(
                fs::read(output_root.join("chat.jsonl")).unwrap(),
                b"synthetic chat preserved\n"
            );
            let timeline = fs::read_to_string(output_root.join(&merged.timeline_file)).unwrap();
            assert_eq!(timeline.lines().count(), count as usize);
            for line in timeline.lines() {
                assert_eq!(
                    serde_json::from_str::<Value>(line).unwrap()["chatRewritten"],
                    false
                );
            }
            let merged_path = output_root.join(&merged.file);
            verify_decode(&tools, &merged_path);
            store.complete_merge(&job, merged).unwrap();
            assert_eq!(store.merged_file(&recording.id).unwrap(), merged_path);
            let cleanup_job = store.take_cleanup_job().unwrap().unwrap();
            let result = browser_store::cleanup::remove_verified_sources(
                &cleanup_job,
                &AtomicBool::new(false),
            );
            assert!(result.complete);
            assert_eq!(result.deleted, count);
            store.finish_cleanup(&cleanup_job, result).unwrap();
            for index in 0..count {
                assert!(!output_root
                    .join(format!("segment-{index:012}.webm"))
                    .exists());
            }
            assert_eq!(
                fs::read(output_root.join("chat.jsonl")).unwrap(),
                b"synthetic chat preserved\n"
            );
            let reopened = BrowserCaptureStore::new(&root)
                .unwrap()
                .snapshot()
                .unwrap()
                .remove(0);
            assert_eq!(reopened.merge.unwrap().status, BrowserMergeStatus::Complete);
            assert_eq!(reopened.chat_status.as_deref(), Some("partial"));
        }
    }

    #[test]
    #[ignore = "explicit verified media tools; corrupts only a middle sample of temporary synthetic media"]
    fn synthetic_ffmpeg_full_decode_rejects_corrupt_middle_with_intact_container_metadata() {
        let tools = e2e_tools();
        let mut media = synthetic_mp4(&tools);
        let mut offset = 0;
        let mut regions = Vec::new();
        for (kind, atom) in fixture_atoms(&media) {
            if kind == b"mdat" {
                regions.push((offset + 8, offset + atom.len()));
            }
            offset += atom.len();
        }
        let (start, end) = regions[regions.len() / 2];
        media[start..end].fill(0xff);
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("corrupt-middle-only.mp4");
        fs::write(&path, media).unwrap();
        let cancel = AtomicBool::new(false);
        assert!(probe(&tools, &path, "video/mp4", &cancel, 20.0, false).is_ok());
        assert!(verify_full_decode(&tools, &path, 15.0, &cancel).is_err());
        assert!(path.is_file());
    }

    #[test]
    #[ignore = "explicit verified media tools; malformed temporary containers only"]
    fn synthetic_ffmpeg_container_mismatch_and_cancel_never_publish_success() {
        let tools = e2e_tools();
        let dir = tempfile::tempdir().unwrap();
        let store = BrowserCaptureStore::new(dir.path()).unwrap();
        let recording = store
            .begin(
                dir.path(),
                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "synthetic malformed",
                "video/mp4",
            )
            .unwrap();
        let bytes = b"\0\0\0\x18ftypisom\0\0\0\0not-a-valid-movie";
        store.append(&recording.id, 0, 0, bytes).unwrap();
        store.finish_segment(&recording.id, 0, 1.0).unwrap();
        store.finish(&recording.id, false, None).unwrap();
        let job = store.take_merge_job().unwrap().unwrap();
        assert!(merge_recording(&job, Some(&tools), &AtomicBool::new(false)).is_err());
        assert_eq!(
            merge_recording(&job, Some(&tools), &AtomicBool::new(true))
                .err()
                .unwrap()
                .code,
            "BROWSER_MERGE_CANCELLED"
        );
        store
            .fail_merge(
                &job,
                BrowserMergeStatus::Failed,
                "synthetic invalid container",
            )
            .unwrap();
        assert!(store.merged_file(&recording.id).is_err());
        assert_eq!(
            fs::read(Path::new(&recording.output_dir).join("segment-000000000000.mp4")).unwrap(),
            bytes
        );
        assert_eq!(
            store.snapshot().unwrap()[0].status,
            super::super::browser_store::BrowserRecordingStatus::Stopped
        );
    }
}
