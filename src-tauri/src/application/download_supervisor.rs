use std::{
    collections::{BTreeMap, HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::Sender,
        Arc, Condvar, Mutex, MutexGuard,
    },
    thread::{self, JoinHandle},
    time::{SystemTime, UNIX_EPOCH},
};
use unicode_normalization::UnicodeNormalization;
use uuid::Uuid;

#[path = "download_workers.rs"]
mod workers;
use workers::{FinalizationTask, PageTask, WorkQueue};
#[path = "download_supervisor/overlap_display.rs"]
mod overlap_display;
pub(crate) use overlap_display::recover_unordered_pairs;

use crate::{
    domain::{
        plan_artifact_relative_directory, ArtifactManifest, ArtifactRelativePath,
        ArtifactStorageFormat, DownloadArtifactState, DownloadEntry, DownloadEntryId,
        DownloadJobDescriptor, DownloadJobProjection, DownloadOverlapAutomationHistoryItem,
        DownloadOverlapAutomationHistoryListRequest, DownloadOverlapAutomationHistoryPage,
        DownloadOverlapDecisionAction, DownloadOverlapDecisionActor,
        DownloadOverlapDecisionApplyOutcome, DownloadOverlapDecisionRequest,
        DownloadOverlapDecisionResult, DownloadOverlapPairDecision, DownloadOverlapReview,
        DownloadOverlapReviewDraft, DownloadOverlapReviewState, DuplicateGalleryRef, HashProfile,
        JobRef, JobState, PageArtifactState, ARTIFACT_MANIFEST_SCHEMA_VERSION,
        DOWNLOAD_OVERLAP_POLICY_VERSION, HASH_PROFILE_VERSION,
    },
    source::{SourceCandidateDiagnostic, SourceContractError, SourceErrorCode},
    thumbnail::CancellationToken,
};

use super::{
    analyze_download_overlap_pair, duplicate_analyzer::compute_page_hash, hashed_artifact,
    normalized_artist_keys, overlap_artifact_fingerprint, overlap_artists_intersect,
    overlap_gallery_ref, verified_overlap_pages, ApplicationError, ArtifactLayout, ArtifactStore,
    DownloadArtifactPlan, DownloadOverlapRepository, DownloadPageAttempt,
    DownloadPageAttemptOutcome, DownloadPageAttemptResult, DownloadPipelineError,
    DownloadPipelineErrorCode, DownloadSourcePort, ExistingPageVerification, QuarantineSaga,
    QuarantineSagaState, ReconcileIssue, ReconcileReport, RepositoryError, StateRepository,
    StoredPage,
};

#[derive(Clone)]
pub struct DownloadSupervisor {
    inner: Arc<SupervisorInner>,
}

type DownloadCompletionHandler = Arc<dyn Fn(crate::domain::GalleryId) + Send + Sync>;

struct SupervisorInner {
    queue: Mutex<QueueState>,
    wake: Condvar,
    cancellations: Mutex<HashMap<String, ActiveCancellation>>,
    repository: Arc<dyn DownloadOverlapRepository>,
    settings: Arc<dyn StateRepository>,
    source: Arc<dyn DownloadSourcePort>,
    store: Arc<dyn ArtifactStore>,
    events: Sender<DownloadJobProjection>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    pages: WorkQueue<PageTask>,
    page_workers: usize,
    finalizing: WorkQueue<FinalizationTask>,
    finalization_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    postprocessing: Mutex<HashMap<String, (u64, &'static str)>>,
    overlap_decisions: Mutex<()>,
    completion_handler: Mutex<Option<DownloadCompletionHandler>>,
    exclusion_handler: Mutex<Option<Arc<dyn Fn() + Send + Sync>>>,
    shutting_down: AtomicBool,
}

struct QueueState {
    pending: VecDeque<DownloadJobDescriptor>,
    known: HashSet<String>,
    closed: bool,
}

struct ActiveCancellation {
    entry_id: String,
    token: CancellationToken,
}

const MAX_GALLERY_DOWNLOAD_WORKERS: usize = 8;
const FINALIZATION_WORKERS: usize = 2;
const MAX_PENDING_FINALIZATIONS: usize = 8;

impl DownloadSupervisor {
    pub fn worker_count_for_http_limit(limit: usize) -> usize {
        limit.clamp(1, MAX_GALLERY_DOWNLOAD_WORKERS)
    }

    pub fn new(
        repository: Arc<dyn DownloadOverlapRepository>,
        settings: Arc<dyn StateRepository>,
        source: Arc<dyn DownloadSourcePort>,
        store: Arc<dyn ArtifactStore>,
        events: Sender<DownloadJobProjection>,
        gallery_worker_count: usize,
    ) -> Result<Self, DownloadPipelineError> {
        if !(1..=8).contains(&gallery_worker_count) {
            return Err(DownloadPipelineError::new(
                DownloadPipelineErrorCode::WorkerUnavailable,
                "The gallery worker count must be between 1 and 8",
                false,
            ));
        }
        let inner = Arc::new(SupervisorInner {
            queue: Mutex::new(QueueState {
                pending: VecDeque::new(),
                known: HashSet::new(),
                closed: false,
            }),
            wake: Condvar::new(),
            cancellations: Mutex::new(HashMap::new()),
            repository,
            settings,
            source,
            store,
            events,
            workers: Mutex::new(Vec::new()),
            pages: WorkQueue::new(MAX_GALLERY_DOWNLOAD_WORKERS * gallery_worker_count),
            page_workers: gallery_worker_count,
            finalizing: WorkQueue::new(MAX_PENDING_FINALIZATIONS),
            finalization_locks: Mutex::new(HashMap::new()),
            postprocessing: Mutex::new(HashMap::new()),
            overlap_decisions: Mutex::new(()),
            completion_handler: Mutex::new(None),
            exclusion_handler: Mutex::new(None),
            shutting_down: AtomicBool::new(false),
        });
        let supervisor = Self {
            inner: Arc::clone(&inner),
        };
        let mut workers = unpoison(inner.workers.lock());
        for index in 0..gallery_worker_count + FINALIZATION_WORKERS {
            let worker_inner = Arc::clone(&inner);
            let is_page = index < gallery_worker_count;
            let handle = thread::Builder::new()
                .name(format!(
                    "atsumi-{}-{index}",
                    if is_page { "page" } else { "finalize" }
                ))
                .spawn(move || {
                    if is_page {
                        workers::page_worker(worker_inner)
                    } else {
                        workers::finalization_worker(worker_inner)
                    }
                });
            match handle {
                Ok(handle) => workers.push(handle),
                Err(_) => {
                    drop(workers);
                    supervisor.shutdown_and_wait();
                    return Err(DownloadPipelineError::new(
                        DownloadPipelineErrorCode::WorkerUnavailable,
                        "A download processing worker could not be started",
                        true,
                    ));
                }
            }
        }
        for index in 0..Self::worker_count_for_http_limit(gallery_worker_count) {
            let worker_inner = Arc::clone(&inner);
            let handle = thread::Builder::new()
                .name(format!("atsumi-download-{index}"))
                .spawn(move || worker_loop(worker_inner));
            match handle {
                Ok(handle) => workers.push(handle),
                Err(_) => {
                    drop(workers);
                    supervisor.shutdown_and_wait();
                    return Err(DownloadPipelineError::new(
                        DownloadPipelineErrorCode::WorkerUnavailable,
                        "A download worker thread could not be started",
                        true,
                    ));
                }
            }
        }
        drop(workers);
        Ok(supervisor)
    }

    /// The handler must enqueue background work and return promptly.
    pub fn set_completion_handler(
        &self,
        handler: Arc<dyn Fn(crate::domain::GalleryId) + Send + Sync>,
    ) {
        *unpoison(self.inner.completion_handler.lock()) = Some(handler);
    }


    pub fn set_exclusion_handler(&self, handler: Arc<dyn Fn() + Send + Sync>) {
        *unpoison(self.inner.exclusion_handler.lock()) = Some(handler);
    }

    pub fn enqueue(
        &self,
        descriptor: DownloadJobDescriptor,
    ) -> Result<bool, DownloadPipelineError> {
        let key = descriptor_key(&descriptor);
        let mut queue = unpoison(self.inner.queue.lock());
        if queue.closed || self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(DownloadPipelineError::new(
                DownloadPipelineErrorCode::WorkerUnavailable,
                "The download worker is shutting down",
                true,
            ));
        }
        if !queue.known.insert(key) {
            return Ok(false);
        }
        queue.pending.push_back(descriptor);
        self.inner.wake.notify_one();
        Ok(true)
    }

    pub fn enqueue_all(
        &self,
        descriptors: impl IntoIterator<Item = DownloadJobDescriptor>,
    ) -> Result<usize, DownloadPipelineError> {
        let mut added = 0;
        for descriptor in descriptors {
            added += usize::from(self.enqueue(descriptor)?);
        }
        Ok(added)
    }

    pub fn cancel_entries(&self, entry_ids: &[String]) -> usize {
        let entry_ids = entry_ids.iter().collect::<HashSet<_>>();
        let cancellations = unpoison(self.inner.cancellations.lock());
        let mut cancelled = 0;
        for active in cancellations.values() {
            if entry_ids.contains(&active.entry_id) {
                active.token.cancel();
                cancelled += 1;
            }
        }
        cancelled
    }

    pub fn resume_interrupted(&self) -> Result<usize, RepositoryError> {
        let jobs = self.inner.repository.pipeline_resume_interrupted()?;
        self.enqueue_all(jobs).map_err(|error| {
            RepositoryError::Other(format!("could not resume interrupted jobs: {error}"))
        })
    }

    pub fn enqueue_retries(&self, jobs: &[JobRef]) -> Result<usize, RepositoryError> {
        let descriptors = self.inner.repository.pipeline_descriptors_for_jobs(jobs)?;
        self.enqueue_all(descriptors).map_err(|error| {
            RepositoryError::Other(format!("could not launch retried jobs: {error}"))
        })
    }

    pub fn open_first(&self, entry_id: String) -> Result<(), ApplicationError> {
        let entry_id = DownloadEntryId::new(entry_id)?;
        let bundle = self
            .inner
            .repository
            .pipeline_artifact_bundle(&entry_id)?
            .ok_or_else(|| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ArtifactMissing,
                    "The completed download has no artifact record",
                    false,
                )
            })?;
        let root = self.inner.repository.pipeline_artifact_root(&entry_id)?;
        let path = self.inner.store.first_verified_page_path(&root, &bundle)?;
        self.inner.store.open_with_default_viewer(&path)?;
        Ok(())
    }

    pub fn open_folder(&self, entry_id: String) -> Result<(), ApplicationError> {
        let path = self.artifact_folder_path(&entry_id)?;
        self.inner.store.open_with_default_viewer(&path)?;
        Ok(())
    }

    fn artifact_folder_path(&self, entry_id: &str) -> Result<PathBuf, ApplicationError> {
        let entry_id = DownloadEntryId::new(entry_id.to_owned())?;
        let bundle = self
            .inner
            .repository
            .pipeline_artifact_bundle(&entry_id)?
            .ok_or_else(|| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ArtifactMissing,
                    "The gallery storage folder is not ready yet",
                    false,
                )
            })?;
        let root = self.inner.repository.pipeline_artifact_root(&entry_id)?;
        Ok(self
            .inner
            .store
            .artifact_directory_path(&root, &bundle.artifact.relative_directory)?)
    }

    pub fn quarantine_entries(
        &self,
        entry_ids: Vec<String>,
        reason: String,
    ) -> Result<Vec<DownloadEntry>, ApplicationError> {
        let _guard = unpoison(self.inner.overlap_decisions.lock());
        self.quarantine_locked(entry_ids, reason)
    }

    fn quarantine_locked(
        &self,
        entry_ids: Vec<String>,
        reason: String,
    ) -> Result<Vec<DownloadEntry>, ApplicationError> {
        let reason = reason.trim();
        if reason.is_empty() || reason.len() > 500 {
            return Err(DownloadPipelineError::new(
                DownloadPipelineErrorCode::QuarantineConflict,
                "A quarantine reason between 1 and 500 bytes is required",
                false,
            )
            .into());
        }
        let mut unique = BTreeMap::new();
        for raw in entry_ids {
            let entry_id = DownloadEntryId::new(raw)?;
            unique.insert(entry_id.to_string(), entry_id);
        }
        let mut entries = Vec::with_capacity(unique.len());
        for entry_id in unique.into_values() {
            let root = self.inner.store.validate_download_root(
                &self.inner.repository.pipeline_artifact_root(&entry_id)?,
            )?;
            let bundle = self
                .inner
                .repository
                .pipeline_artifact_bundle(&entry_id)?
                .ok_or_else(|| {
                    DownloadPipelineError::new(
                        DownloadPipelineErrorCode::ArtifactMissing,
                        "The download has no verified artifact to quarantine",
                        false,
                    )
                })?;
            if bundle.artifact.state != DownloadArtifactState::Complete {
                return Err(DownloadPipelineError::new(
                    DownloadPipelineErrorCode::QuarantineConflict,
                    "Only a verified complete artifact can be quarantined",
                    false,
                )
                .into());
            }
            let original_layout = layout_for_bundle(root.clone(), &bundle)?;
            let expected_manifest = ArtifactManifest::from_bundle(&bundle)?;
            match self.inner.store.read_manifest(&original_layout)? {
                Some(actual) if actual == expected_manifest => {}
                _ => {
                    return Err(DownloadPipelineError::new(
                        DownloadPipelineErrorCode::ManifestInvalid,
                        "The artifact manifest must be verified before quarantine",
                        false,
                    )
                    .into())
                }
            }
            // A failed atomic move leaves its durable journal pending. Reuse
            // that exact operation on an explicit retry; a second INSERT would
            // violate the one-active-quarantine-per-entry invariant forever.
            // The original manifest has just been verified above, and the store
            // still refuses missing sources, conflicting destinations and escapes.
            let pending = self.inner.repository.pipeline_pending_quarantine_sagas()?
                .into_iter().find(|saga| saga.entry_id == entry_id);
            let saga = if let Some(saga) = pending {
                if saga.state != QuarantineSagaState::PendingQuarantine
                    || saga.original_relative_path != bundle.artifact.relative_directory
                {
                    return Err(DownloadPipelineError::new(
                        DownloadPipelineErrorCode::QuarantineConflict,
                        "The pending quarantine operation does not match the verified artifact",
                        false,
                    ).into());
                }
                saga
            } else {
                let record_id = Uuid::new_v4().to_string();
                let quarantine_relative_path = ArtifactRelativePath::new(format!(
                    ".atsumi-quarantine/{record_id}/{}",
                    bundle.artifact.relative_directory.as_str()
                ))?;
                let saga = QuarantineSaga {
                    record_id,
                    entry_id: entry_id.clone(),
                    original_relative_path: bundle.artifact.relative_directory.clone(),
                    quarantine_relative_path,
                    reason: reason.to_owned(),
                    state: QuarantineSagaState::PendingQuarantine,
                };
                self.inner.repository.pipeline_quarantine_begin(&saga)?;
                saga
            };
            self.inner.store.move_managed_directory(
                &root,
                &saga.original_relative_path,
                &saga.quarantine_relative_path,
            )?;
            write_quarantine_manifest(
                &self.inner,
                &root,
                &saga.quarantine_relative_path,
                &saga.quarantine_relative_path,
                expected_manifest,
                true,
            )?;
            let projection = self
                .inner
                .repository
                .pipeline_quarantine_complete(&saga.record_id)?;
            entries.push(download_entry_from_projection(&projection)?);
            emit(&self.inner, projection);
        }
        Ok(entries)
    }

    pub fn restore_entries(
        &self,
        entry_ids: Vec<String>,
    ) -> Result<Vec<DownloadEntry>, ApplicationError> {
        let _guard = unpoison(self.inner.overlap_decisions.lock());
        self.restore_locked(entry_ids)
    }

    fn restore_locked(
        &self,
        entry_ids: Vec<String>,
    ) -> Result<Vec<DownloadEntry>, ApplicationError> {
        let mut unique = BTreeMap::new();
        for raw in entry_ids {
            let entry_id = DownloadEntryId::new(raw)?;
            unique.insert(entry_id.to_string(), entry_id);
        }
        let mut entries = Vec::with_capacity(unique.len());
        for entry_id in unique.into_values() {
            let saga = self.inner.repository.pipeline_restore_begin(&entry_id)?;
            let root = self.inner.store.validate_download_root(
                &self.inner.repository.pipeline_artifact_root(&entry_id)?,
            )?;
            let quarantine_layout =
                layout_for_directory(root.clone(), saga.quarantine_relative_path.clone())?;
            let manifest = self
                .inner
                .store
                .read_manifest(&quarantine_layout)?
                .ok_or_else(|| {
                    DownloadPipelineError::new(
                        DownloadPipelineErrorCode::ManifestInvalid,
                        "The quarantined artifact manifest is missing",
                        false,
                    )
                })?;
            write_quarantine_manifest(
                &self.inner,
                &root,
                &saga.quarantine_relative_path,
                &saga.original_relative_path,
                manifest,
                false,
            )?;
            self.inner.store.move_managed_directory(
                &root,
                &saga.quarantine_relative_path,
                &saga.original_relative_path,
            )?;
            let projection = self
                .inner
                .repository
                .pipeline_restore_complete(&saga.record_id)?;
            entries.push(download_entry_from_projection(&projection)?);
            emit(&self.inner, projection);
        }
        Ok(entries)
    }

    pub fn reconcile(&self) -> Result<ReconcileReport, ApplicationError> {
        let mut report = self.reconcile_without_resume()?;
        self.resume_after_reconcile(&mut report)?;
        Ok(report)
    }

    /// Performs filesystem/manifest reconciliation without changing an
    /// interrupted download into runnable work. Callers can do this long phase
    /// outside the app-exit gate and commit only `resume_after_reconcile` while
    /// holding the gate.
    pub fn reconcile_without_resume(&self) -> Result<ReconcileReport, ApplicationError> {
        let mut report = ReconcileReport {
            inspected_artifacts: 0,
            verified_artifacts: 0,
            resumed_jobs: 0,
            issues: Vec::new(),
        };
        self.reconcile_quarantine_sagas(&mut report)?;
        let bundles = self.inner.repository.pipeline_artifact_bundles()?;
        report.inspected_artifacts = u64::try_from(bundles.len()).unwrap_or(u64::MAX);
        for bundle in bundles {
            if bundle.artifact.state == DownloadArtifactState::Quarantined {
                continue;
            }
            let root = self.inner.store.validate_download_root(
                &self
                    .inner
                    .repository
                    .pipeline_artifact_root(&bundle.artifact.entry_id)?,
            )?;
            let mut artifact_issues = inspect_bundle(&self.inner, &root, &bundle);
            artifact_issues.sort_unstable();
            artifact_issues.dedup();
            if artifact_issues.is_empty() {
                if bundle.artifact.state == DownloadArtifactState::Complete {
                    report.verified_artifacts = report.verified_artifacts.saturating_add(1);
                }
                continue;
            }
            for (code, message) in artifact_issues {
                report.issues.push(ReconcileIssue {
                    entry_id: bundle.artifact.entry_id.to_string(),
                    code: code.to_owned(),
                    message: message.to_owned(),
                    recoverable: true,
                });
                if let Some(projection) = self.inner.repository.pipeline_mark_artifact_issue(
                    &bundle.artifact.entry_id,
                    Some(&bundle.artifact),
                    &code,
                    &message,
                )? {
                    emit(&self.inner, projection);
                }
            }
        }
        Ok(report)
    }

    /// Performs only the recovery work that must happen before downloads can
    /// resume. Full artifact hash/decode verification stays behind the
    /// explicit `app_reconcile` command so opening the application does not
    /// scale with the user's completed library.
    pub fn recover_startup_state(&self) -> Result<ReconcileReport, ApplicationError> {
        let mut report = self.recover_startup_state_without_resume()?;
        self.resume_after_reconcile(&mut report)?;
        Ok(report)
    }

    /// Reconciles pending quarantine state but deliberately leaves interrupted
    /// downloads non-runnable until `resume_after_reconcile` is committed.
    pub fn recover_startup_state_without_resume(
        &self,
    ) -> Result<ReconcileReport, ApplicationError> {
        let mut report = ReconcileReport {
            inspected_artifacts: 0,
            verified_artifacts: 0,
            resumed_jobs: 0,
            issues: Vec::new(),
        };
        self.reconcile_quarantine_sagas(&mut report)?;
        Ok(report)
    }

    /// The short state transition + enqueue phase of reconcile/recovery.
    pub fn resume_after_reconcile(
        &self,
        report: &mut ReconcileReport,
    ) -> Result<(), ApplicationError> {
        report.resumed_jobs = u64::try_from(self.resume_interrupted()?).unwrap_or(u64::MAX);
        Ok(())
    }

    fn reconcile_quarantine_sagas(
        &self,
        report: &mut ReconcileReport,
    ) -> Result<(), ApplicationError> {
        for saga in self.inner.repository.pipeline_pending_quarantine_sagas()? {
            let root = self.inner.store.validate_download_root(
                &self
                    .inner
                    .repository
                    .pipeline_artifact_root(&saga.entry_id)?,
            )?;
            match self.reconcile_quarantine_saga(&root, &saga) {
                Ok(projection) => emit(&self.inner, projection),
                Err(error) => {
                    let (code, message) = stable_application_issue(&error);
                    report.issues.push(ReconcileIssue {
                        entry_id: saga.entry_id.to_string(),
                        code: code.to_owned(),
                        message: message.to_owned(),
                        recoverable: true,
                    });
                }
            }
        }
        Ok(())
    }

    fn reconcile_quarantine_saga(
        &self,
        root: &std::path::Path,
        saga: &QuarantineSaga,
    ) -> Result<DownloadJobProjection, ApplicationError> {
        let original_exists = self
            .inner
            .store
            .managed_path_exists(root, &saga.original_relative_path)?;
        let quarantine_exists = self
            .inner
            .store
            .managed_path_exists(root, &saga.quarantine_relative_path)?;
        match saga.state {
            QuarantineSagaState::PendingQuarantine => {
                match (original_exists, quarantine_exists) {
                    (true, false) => self.inner.store.move_managed_directory(
                        root,
                        &saga.original_relative_path,
                        &saga.quarantine_relative_path,
                    )?,
                    (false, true) => {}
                    _ => return Err(quarantine_path_conflict().into()),
                }
                let bundle = self
                    .inner
                    .repository
                    .pipeline_artifact_bundle(&saga.entry_id)?
                    .ok_or_else(|| {
                        DownloadPipelineError::new(
                            DownloadPipelineErrorCode::ArtifactMissing,
                            "The pending quarantine artifact no longer exists",
                            false,
                        )
                    })?;
                let manifest = ArtifactManifest::from_bundle(&bundle)?;
                write_quarantine_manifest(
                    &self.inner,
                    root,
                    &saga.quarantine_relative_path,
                    &saga.quarantine_relative_path,
                    manifest,
                    true,
                )?;
                Ok(self
                    .inner
                    .repository
                    .pipeline_quarantine_complete(&saga.record_id)?)
            }
            QuarantineSagaState::PendingRestore => {
                match (original_exists, quarantine_exists) {
                    (false, true) => {
                        let layout = layout_for_directory(
                            root.to_path_buf(),
                            saga.quarantine_relative_path.clone(),
                        )?;
                        let manifest =
                            self.inner.store.read_manifest(&layout)?.ok_or_else(|| {
                                DownloadPipelineError::new(
                                    DownloadPipelineErrorCode::ManifestInvalid,
                                    "The pending restore manifest is missing",
                                    false,
                                )
                            })?;
                        write_quarantine_manifest(
                            &self.inner,
                            root,
                            &saga.quarantine_relative_path,
                            &saga.original_relative_path,
                            manifest,
                            false,
                        )?;
                        self.inner.store.move_managed_directory(
                            root,
                            &saga.quarantine_relative_path,
                            &saga.original_relative_path,
                        )?;
                    }
                    (true, false) => {}
                    _ => return Err(quarantine_path_conflict().into()),
                }
                Ok(self
                    .inner
                    .repository
                    .pipeline_restore_complete(&saga.record_id)?)
            }
            QuarantineSagaState::Quarantined | QuarantineSagaState::Restored => {
                Err(quarantine_path_conflict().into())
            }
        }
    }

    /// Runtime progress only; durable recovery states remain unchanged.
    pub fn postprocessing_snapshot(&self) -> HashMap<String, String> {
        unpoison(self.inner.postprocessing.lock()).iter().map(|(id, (_, phase))| (id.clone(), (*phase).to_owned())).collect()
    }

    /// Display-only read: no decision lock, reconciliation, resume or filesystem work.
    /// Applying a decision still takes the existing lock and revalidates all evidence.
    pub fn overlap_review_snapshot(&self, review_id: &str) -> Result<Option<DownloadOverlapReview>, ApplicationError> {
        if review_id.trim().is_empty() || review_id.len() > 200 {
            return Err(crate::domain::ValidationError::new("reviewId", "must contain between 1 and 200 bytes").into());
        }
        Ok(self.inner.repository.overlap_review_get(review_id.trim())?)
    }

    pub fn overlap_review_get(
        &self,
        review_id: &str,
    ) -> Result<Option<DownloadOverlapReview>, ApplicationError> {
        let review_id = review_id.trim();
        if review_id.is_empty() || review_id.len() > 200 {
            return Err(crate::domain::ValidationError::new(
                "reviewId",
                "must contain between 1 and 200 bytes",
            )
            .into());
        }
        let _decision_guard = unpoison(self.inner.overlap_decisions.lock());
        self.inner
            .repository
            .overlap_review_reconcile_removed(review_id)?;
        let Some(review) = self.inner.repository.overlap_review_get(review_id)? else {
            return Ok(None);
        };
        Ok(Some(self.resume_reconciled_overlap_review(review)?.review))
    }

    fn resume_reconciled_overlap_review(
        &self,
        review: DownloadOverlapReview,
    ) -> Result<DownloadOverlapDecisionResult, ApplicationError> {
        if review.state == DownloadOverlapReviewState::Pending
            && review
                .candidates
                .iter()
                .all(|candidate| candidate.decision.is_some())
        {
            let locks = self.overlap_artist_locks(&review);
            let _guards = locks.iter().map(|lock| unpoison(lock.lock())).collect::<Vec<_>>();
            let bundle = self.inner.repository.pipeline_artifact_bundle(
                &DownloadEntryId::new(review.entry_id.clone())?,
            )?.ok_or_else(|| ApplicationError::DownloadOverlapDecisionInvalid(
                "The review target is no longer available".into(),
            ))?;
            let same_generation = overlap_artifact_fingerprint(&bundle, HashProfile::current().profile_version)
                .as_ref() == Some(&review.incoming_fingerprint);
            let completion = same_generation.then(|| self.reviewed_artifact(bundle)).transpose()?;
            if let DownloadOverlapDecisionApplyOutcome::Applied(applied) = self
                .inner
                .repository
                .overlap_review_finish(&review.review_id, review.revision, completion)?
            {
                if let Some(projection) = applied.projection {
                    emit(&self.inner, projection);
                }
                if let Some(descriptor) = applied.resume {
                    self.enqueue(descriptor)?;
                } else if applied.result.resumed {
                    self.on_review_completed(review.incoming.gallery_id);
                }
                return Ok(applied.result);
            }
        }
        Ok(DownloadOverlapDecisionResult {
            cancelled: review.state == DownloadOverlapReviewState::Cancelled,
            review,
            resumed: false,
        })
    }

    pub fn overlap_automation_history_list(
        &self,
        request: DownloadOverlapAutomationHistoryListRequest,
    ) -> Result<DownloadOverlapAutomationHistoryPage, ApplicationError> {
        let request = request.normalized()?;
        self.inner
            .repository
            .overlap_automation_history_list(&request)
            .map_err(Into::into)
    }

    pub fn overlap_automation_history_acknowledge(
        &self,
        review_id: String,
    ) -> Result<DownloadOverlapAutomationHistoryItem, ApplicationError> {
        let review_id = review_id.trim().to_owned();
        if review_id.is_empty() || review_id.len() > 200 {
            return Err(crate::domain::ValidationError::new(
                "reviewId",
                "must contain between 1 and 200 bytes",
            )
            .into());
        }
        let _decision_guard = unpoison(self.inner.overlap_decisions.lock());
        self.inner
            .repository
            .overlap_automation_history_acknowledge(&review_id)?
            .ok_or(ApplicationError::DownloadOverlapAutomationHistoryNotFound(
                review_id,
            ))
    }

    /// Serialize file replacement with user decisions and all related-artist
    /// overlap workers. Database merge guards fence other artifact services.
    pub fn with_overlap_merge_lock(
        &self,
        review_id: &str,
        merge: impl FnOnce() -> Result<
            crate::infrastructure::DownloadOverlapMergeResult,
            ApplicationError,
        >,
    ) -> Result<crate::infrastructure::DownloadOverlapMergeResult, ApplicationError> {
        let result = self.with_overlap_review_lock(review_id, merge)?;
        for descriptor in &result.resume_jobs {
            if let Err(error) = self.enqueue(descriptor.clone()) {
                tracing::warn!(merge_id=%result.merge_id, entry_id=%descriptor.entry_id, %error, "merged overlap entry is durably queued for recovery");
            }
        }
        Ok(result)
    }

    pub fn with_overlap_review_lock<T>(
        &self,
        review_id: &str,
        action: impl FnOnce() -> Result<T, ApplicationError>,
    ) -> Result<T, ApplicationError> {
        let _decision_guard = unpoison(self.inner.overlap_decisions.lock());
        let review = self
            .inner
            .repository
            .overlap_review_get(review_id)?
            .ok_or_else(|| ApplicationError::DownloadOverlapReviewNotFound(review_id.into()))?;
        let locks = self.overlap_artist_locks(&review);
        let guards = locks
            .iter()
            .map(|lock| unpoison(lock.lock()))
            .collect::<Vec<_>>();
        let result = action()?;
        drop(guards);
        Ok(result)
    }

    fn overlap_artist_locks(&self, review: &DownloadOverlapReview) -> Vec<Arc<Mutex<()>>> {
        let artists = review
            .incoming
            .artists
            .iter()
            .chain(
                review
                    .candidates
                    .iter()
                    .flat_map(|candidate| candidate.existing.artists.iter()),
            )
            .cloned()
            .collect::<Vec<_>>();
        let keys = normalized_artist_keys(&artists);
        let mut locks = unpoison(self.inner.finalization_locks.lock());
        keys.into_iter()
            .map(|key| Arc::clone(locks.entry(key).or_insert_with(|| Arc::new(Mutex::new(())))))
            .collect()
    }

    fn reviewed_artifact(
        &self, mut bundle: crate::domain::ArtifactBundle,
    ) -> Result<super::ReviewedArtifact<'_>, ApplicationError> {
        let root = self.inner.repository.pipeline_artifact_root(&bundle.artifact.entry_id)?;
        let layout = layout_for_bundle(root, &bundle)?;
        let manifest = completion_manifest(&mut bundle, &layout)?;
        Ok(super::ReviewedArtifact { store: self.inner.store.as_ref(), layout, manifest })
    }

    fn on_review_completed(&self, gallery_id: crate::domain::GalleryId) {
        let handler = unpoison(self.inner.completion_handler.lock()).clone();
        if let Some(handler) = handler { handler(gallery_id); }
    }

    pub fn overlap_decision_apply(
        &self,
        mut request: DownloadOverlapDecisionRequest,
    ) -> Result<DownloadOverlapDecisionResult, ApplicationError> {
        let _decision_guard = unpoison(self.inner.overlap_decisions.lock());
        request.review_id = request.review_id.trim().to_owned();
        if let Some(candidate_id) = request.candidate_id.as_mut() {
            *candidate_id = candidate_id.trim().to_owned();
            if candidate_id.is_empty() {
                request.candidate_id = None;
            }
        }
        normalize_overlap_decision_audit(&mut request)?;
        let review = self
            .inner
            .repository
            .overlap_review_get(&request.review_id)?
            .ok_or_else(|| {
                ApplicationError::DownloadOverlapReviewNotFound(request.review_id.clone())
            })?;
        if request.actor == DownloadOverlapDecisionActor::Human
            && request.action == DownloadOverlapDecisionAction::RemoveExistingContinue
            && !is_manual_containment_batch(&request)
        {
            if let Some(candidate) = review.candidates.iter().find(|candidate| {
                request.candidate_id.as_deref() == Some(candidate.candidate_id.as_str())
                    && candidate.decision == Some(DownloadOverlapPairDecision::ExistingRemoved)
            }) {
                if self
                    .inner
                    .repository
                    .overlap_candidate_is_terminally_removed(&DownloadEntryId::new(
                        candidate.existing.entry_id.clone(),
                    )?)?
                {
                    return self.resume_reconciled_overlap_review(review);
                }
            }
        }
        if review.revision != request.expected_revision {
            return Err(ApplicationError::RevisionConflict {
                resource: "downloadOverlapReview",
                expected: request.expected_revision,
                actual: review.revision,
            });
        }
        if request.actor == DownloadOverlapDecisionActor::Automation {
            validate_strict_overlap_automatic_decision(&review, &request)?;
        } else if is_manual_containment_batch(&request) {
            validate_manual_containment_batch(&review, &request)?;
        }
        if request.action != DownloadOverlapDecisionAction::RemoveIncoming
            && request.candidate_id.is_none()
        {
            let unresolved = review
                .candidates
                .iter()
                .filter(|candidate| candidate.decision.is_none())
                .collect::<Vec<_>>();
            if let [candidate] = unresolved.as_slice() {
                request.candidate_id = Some(candidate.candidate_id.clone());
            }
        }
        // Merges and decisions share the global guard. Wait for any download
        // currently publishing a related artist before changing either album.
        let locks = self.overlap_artist_locks(&review);
        let _guards = locks.iter().map(|lock| unpoison(lock.lock())).collect::<Vec<_>>();
        let (incoming_fingerprint, existing_fingerprints, incoming) =
            self.verify_overlap_review_fingerprints(&review, &request)?;
        let fingerprints_changed = incoming_fingerprint != review.incoming_fingerprint
            || existing_fingerprints
                .iter()
                .any(|(candidate_id, fingerprint)| {
                    review
                        .candidates
                        .iter()
                        .find(|candidate| &candidate.candidate_id == candidate_id)
                        .is_none_or(|candidate| fingerprint != &candidate.existing_fingerprint)
                });
        let mut quarantined_existing = None;
        let outcome_result = if fingerprints_changed {
            self.inner
                .repository
                .overlap_review_finish(&review.review_id, review.revision, None)
        } else {
            // A sibling may already have been removed by another review. The
            // transaction knows whether this decision is actually the last.
            let completion = (request.action != DownloadOverlapDecisionAction::RemoveIncoming)
                .then(|| self.reviewed_artifact(incoming)).transpose()?;
            if request.action == DownloadOverlapDecisionAction::RemoveExistingContinue {
                let unresolved = review
                    .candidates
                    .iter()
                    .filter(|candidate| candidate.decision.is_none())
                    .collect::<Vec<_>>();
                let selected = match (request.candidate_id.as_deref(), unresolved.as_slice()) {
                    (Some(candidate_id), _) => unresolved
                        .iter()
                        .find(|candidate| candidate.candidate_id == candidate_id)
                        .copied(),
                    (None, [candidate]) => Some(*candidate),
                    _ => None,
                }
                .ok_or_else(|| {
                    ApplicationError::DownloadOverlapDecisionInvalid(
                        "Select one unresolved candidate before removing existing album A".into(),
                    )
                })?;
                let entry_id = selected.existing.entry_id.clone();
                let existing_bundle = self
                    .inner
                    .repository
                    .pipeline_artifact_bundle(&DownloadEntryId::new(entry_id.clone())?)?
                    .ok_or_else(|| {
                        ApplicationError::DownloadOverlapDecisionInvalid(
                            "기존 앨범 A의 파일 상태가 변경되었습니다. 목록을 새로고침한 뒤 다시 시도해 주세요."
                                .into(),
                        )
                    })?;
                match existing_bundle.artifact.state {
                    _ if self
                        .inner
                        .repository
                        .overlap_candidate_is_terminally_removed(&DownloadEntryId::new(
                            entry_id.clone(),
                        )?)? =>
                    {
                        // The same album was already removed elsewhere. Do not
                        // reopen its original directory or move it a second time.
                    }
                    DownloadArtifactState::Complete => {
                        self.quarantine_locked(
                            vec![entry_id.clone()],
                            format!(
                                "Removed existing album A during overlap review {}",
                                review.review_id
                            ),
                        )?;
                        quarantined_existing = Some(entry_id);
                    }
                    DownloadArtifactState::Incomplete => {
                        // A chained overlap candidate is another fully verified staging
                        // download. The repository cancels only that staging review in
                        // the same transaction as the current candidate decision.
                    }
                    DownloadArtifactState::Quarantined => {
                        // A different overlap review may already have removed this
                        // candidate. The repository records the same terminal pair
                        // decision without trying to move the artifact again.
                    }
                    DownloadArtifactState::MissingArtifacts => {
                        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
                            "기존 앨범 A의 파일 상태가 변경되었습니다. 목록을 새로고침한 뒤 다시 시도해 주세요."
                                .into(),
                        ));
                    }
                }
            }
            self.inner.repository.overlap_decision_apply(
                &request,
                &incoming_fingerprint,
                &existing_fingerprints,
                completion,
            )
        };
        let outcome = match outcome_result {
            Ok(outcome) => outcome,
            Err(error) => {
                if let Some(entry_id) = quarantined_existing.take() {
                    if let Err(restore_error) = self.restore_locked(vec![entry_id.clone()]) {
                        tracing::error!(
                            entry_id,
                            error = %restore_error,
                            "overlap decision failed after quarantine and automatic restore also failed"
                        );
                        return Err(restore_error);
                    }
                }
                return Err(error.into());
            }
        };
        if quarantined_existing.is_some()
            && !matches!(&outcome, DownloadOverlapDecisionApplyOutcome::Applied(_))
        {
            self.restore_locked(vec![quarantined_existing
                .take()
                .expect("checked existing quarantine")])?;
        }
        match outcome {
            DownloadOverlapDecisionApplyOutcome::Applied(applied) => {
                if matches!(
                    request.action,
                    DownloadOverlapDecisionAction::RemoveIncoming
                        | DownloadOverlapDecisionAction::RemoveExistingContinue
                ) {
                    let handler = unpoison(self.inner.exclusion_handler.lock()).clone();
                    if let Some(handler) = handler {
                        handler();
                    }
                }
                if let Some(projection) = applied.removed_existing_projection {
                    emit(&self.inner, projection);
                }
                if let Some(projection) = applied.projection {
                    emit(&self.inner, projection);
                }
                if let Some(descriptor) = applied.resume {
                    self.enqueue(descriptor)?;
                } else if applied.result.resumed {
                    self.on_review_completed(review.incoming.gallery_id);
                }
                Ok(applied.result)
            }
            DownloadOverlapDecisionApplyOutcome::ReviewNotFound => Err(
                ApplicationError::DownloadOverlapReviewNotFound(request.review_id),
            ),
            DownloadOverlapDecisionApplyOutcome::RevisionConflict { actual_revision } => {
                Err(ApplicationError::RevisionConflict {
                    resource: "downloadOverlapReview",
                    expected: request.expected_revision,
                    actual: actual_revision,
                })
            }
            DownloadOverlapDecisionApplyOutcome::InvalidCandidate => {
                Err(ApplicationError::DownloadOverlapDecisionInvalid(
                    "Select one unresolved candidate before applying a candidate decision".into(),
                ))
            }
        }
    }

    // Compare the database generation with the recorded review only. Never
    // reopen or hash page files here. New/merged downloads verify on ingest.
    fn verify_overlap_review_fingerprints(
        &self,
        review: &DownloadOverlapReview,
        request: &DownloadOverlapDecisionRequest,
    ) -> Result<(String, Vec<(String, String)>, crate::domain::ArtifactBundle), ApplicationError> {
        let profile = HashProfile::current();
        let incoming_entry = DownloadEntryId::new(review.entry_id.clone())?;
        let incoming = self
            .inner
            .repository
            .pipeline_artifact_bundle(&incoming_entry)?
            .ok_or_else(|| {
                ApplicationError::DownloadOverlapDecisionInvalid(
                    "The incoming staging artifact is no longer available".into(),
                )
            })?;
        if self
            .inner
            .repository
            .overlap_candidate_is_terminally_removed(&incoming_entry)?
        {
            return Err(ApplicationError::DownloadOverlapDecisionInvalid(
                "The incoming artifact has already been removed; refresh the review".into(),
            ));
        }

        let incoming_fingerprint = overlap_artifact_fingerprint(&incoming, profile.profile_version)
            .ok_or_else(|| {
                ApplicationError::DownloadOverlapDecisionInvalid(
                    "The incoming staging fingerprint could not be reproduced".into(),
                )
            })?;
        let mut existing = Vec::new();
        for candidate in review.candidates.iter().filter(|candidate| {
            candidate.decision.is_none()
                && request.candidate_id.as_deref() == Some(candidate.candidate_id.as_str())
                && (request.action != DownloadOverlapDecisionAction::RemoveIncoming
                    || request.actor == DownloadOverlapDecisionActor::Automation
                    || is_manual_containment_batch(request))
        }) {
            let entry_id = DownloadEntryId::new(candidate.existing.entry_id.clone())?;
            if request.action == DownloadOverlapDecisionAction::RemoveIncoming
                && !self
                    .inner
                    .repository
                    .overlap_candidate_is_eligible(&incoming_entry, &entry_id)?
            {
                return Err(ApplicationError::DownloadOverlapDecisionInvalid(
                    "The existing preservation witness is no longer available; the incoming album was kept".into(),
                ));
            }
            if self
                .inner
                .repository
                .overlap_candidate_is_terminally_removed(&entry_id)?
            {
                if request.action != DownloadOverlapDecisionAction::RemoveExistingContinue {
                    return Err(ApplicationError::DownloadOverlapDecisionInvalid(
                        "기존 앨범 A가 이미 제외되었습니다. 목록을 새로고침한 뒤 다시 확인해 주세요.".into(),
                    ));
                }
                existing.push((
                    candidate.candidate_id.clone(),
                    candidate.existing_fingerprint.clone(),
                ));
                continue;
            }
            let bundle = self
                .inner
                .repository
                .pipeline_artifact_bundle(&entry_id)?
                .ok_or_else(|| {
                    ApplicationError::DownloadOverlapDecisionInvalid(
                        "An existing comparison artifact is no longer available".into(),
                    )
                })?;

            let fingerprint = overlap_artifact_fingerprint(&bundle, profile.profile_version)
                .ok_or_else(|| {
                    ApplicationError::DownloadOverlapDecisionInvalid(
                        "An existing comparison fingerprint could not be reproduced".into(),
                    )
                })?;
            existing.push((candidate.candidate_id.clone(), fingerprint));
        }
        Ok((incoming_fingerprint, existing, incoming))
    }

    pub fn shutdown_and_wait(&self) {
        if self.inner.shutting_down.swap(true, Ordering::AcqRel) {
            return;
        }
        {
            let mut queue = unpoison(self.inner.queue.lock());
            queue.closed = true;
            queue.pending.clear();
        }
        {
            let cancellations = unpoison(self.inner.cancellations.lock());
            for active in cancellations.values() {
                active.token.cancel();
            }
        }
        self.inner.wake.notify_all();
        self.inner.pages.close();
        self.inner.finalizing.close();
        let workers = {
            let mut workers = unpoison(self.inner.workers.lock());
            std::mem::take(&mut *workers)
        };
        for worker in workers {
            if worker.thread().id() != thread::current().id() {
                let _ = worker.join();
            }
        }
    }

    #[cfg(test)]
    pub fn is_shutting_down(&self) -> bool {
        self.inner.shutting_down.load(Ordering::Acquire)
    }
}

fn layout_for_bundle(
    root: PathBuf,
    bundle: &crate::domain::ArtifactBundle,
) -> Result<ArtifactLayout, ApplicationError> {
    let manifest_relative_path =
        bundle
            .artifact
            .manifest_relative_path
            .clone()
            .unwrap_or(ArtifactRelativePath::new(format!(
                "{}/manifest.json",
                bundle.artifact.relative_directory.as_str()
            ))?);
    Ok(ArtifactLayout {
        root,
        relative_directory: bundle.artifact.relative_directory.clone(),
        manifest_relative_path,
    })
}

fn layout_for_directory(
    root: PathBuf,
    relative_directory: ArtifactRelativePath,
) -> Result<ArtifactLayout, ApplicationError> {
    let manifest_relative_path =
        ArtifactRelativePath::new(format!("{}/manifest.json", relative_directory.as_str()))?;
    Ok(ArtifactLayout {
        root,
        relative_directory,
        manifest_relative_path,
    })
}

fn write_quarantine_manifest(
    inner: &SupervisorInner,
    root: &std::path::Path,
    storage_directory: &ArtifactRelativePath,
    target_page_directory: &ArtifactRelativePath,
    mut manifest: ArtifactManifest,
    quarantined: bool,
) -> Result<(), ApplicationError> {
    for page in &mut manifest.pages {
        let file_name = std::path::Path::new(&page.relative_path)
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ManifestInvalid,
                    "A manifest page path is invalid",
                    false,
                )
            })?;
        page.relative_path = format!("{}/{file_name}", target_page_directory.as_str());
        page.quarantined = quarantined;
    }
    let layout = layout_for_directory(root.to_path_buf(), storage_directory.clone())?;
    inner.store.write_manifest(&layout, &manifest)?;
    Ok(())
}

fn download_entry_from_projection(
    projection: &DownloadJobProjection,
) -> Result<DownloadEntry, ApplicationError> {
    Ok(DownloadEntry {
        linked_gallery_id: projection.download.linked_gallery_id,
        entry_id: DownloadEntryId::new(projection.download.entry_id.clone())?,
        gallery_id: crate::domain::GalleryId::new(projection.download.gallery_id)?,
        revision: projection.download.revision,
        state: projection.download.state,
        progress: projection.download.progress,
        attempt: projection.download.attempt,
        error_code: projection.download.error_code.clone(),
        error_message: projection.download.error_message.clone(),
        error_retryable: None,
        review_kind: None,
        review_id: None,
        created_at: None,
        updated_at: None,
    })
}

fn inspect_bundle(
    inner: &SupervisorInner,
    root: &std::path::Path,
    bundle: &crate::domain::ArtifactBundle,
) -> Vec<(String, String)> {
    let layout = match layout_for_bundle(root.to_path_buf(), bundle) {
        Ok(layout) => layout,
        Err(error) => return vec![stable_application_issue_owned(&error)],
    };
    let mut issues = Vec::new();
    for page in &bundle.pages {
        let expected = page_verification(page);
        if page.state == PageArtifactState::Present && expected.is_none() {
            issues.push((
                "ARTIFACT_MANIFEST_INVALID".into(),
                "A present page is missing verification metadata".into(),
            ));
            continue;
        }
        let Some(expected) = expected.as_ref() else {
            continue;
        };
        match inner.store.verify_existing_page(
            &layout,
            page.page_id.source_page_number,
            &expected.source_revision,
            Some(expected),
        ) {
            Ok(ExistingPageVerification::Verified(_)) => {}
            Ok(ExistingPageVerification::Missing) => issues.push((
                "FILESYSTEM_MISSING".into(),
                "A verified page is missing from disk".into(),
            )),
            Ok(ExistingPageVerification::Invalid { .. }) => issues.push((
                "ARTIFACT_HASH_MISMATCH".into(),
                "A page no longer matches its verified digest".into(),
            )),
            Err(error) => issues.push((error.code.as_str().into(), error.message)),
        }
    }
    if bundle.artifact.state == DownloadArtifactState::Complete {
        match ArtifactManifest::from_bundle(bundle) {
            Ok(expected_manifest) => match inner.store.read_manifest(&layout) {
                Ok(Some(actual)) if actual == expected_manifest => {}
                Ok(Some(_)) => issues.push((
                    "ARTIFACT_MANIFEST_INVALID".into(),
                    "The artifact manifest does not match the database snapshot".into(),
                )),
                Ok(None) => issues.push((
                    "FILESYSTEM_MISSING".into(),
                    "The completed artifact manifest is missing".into(),
                )),
                Err(error) => issues.push((error.code.as_str().into(), error.message)),
            },
            Err(_) => issues.push((
                "ARTIFACT_MANIFEST_INVALID".into(),
                "The database artifact cannot produce a valid manifest".into(),
            )),
        }
    }
    issues
}

fn stable_application_issue(error: &ApplicationError) -> (&str, &str) {
    match error {
        ApplicationError::DownloadPipeline(error) => (error.code.as_str(), &error.message),
        ApplicationError::Repository(_) => (
            "DATABASE_ERROR",
            "The recovery state could not be updated safely",
        ),
        _ => (
            "QUARANTINE_CONFLICT",
            "The quarantine operation could not be reconciled safely",
        ),
    }
}

fn stable_application_issue_owned(error: &ApplicationError) -> (String, String) {
    let (code, message) = stable_application_issue(error);
    (code.to_owned(), message.to_owned())
}

fn quarantine_path_conflict() -> DownloadPipelineError {
    DownloadPipelineError::new(
        DownloadPipelineErrorCode::QuarantineConflict,
        "The original and quarantine paths are in an ambiguous state; no file was deleted",
        false,
    )
}

fn worker_loop(inner: Arc<SupervisorInner>) {
    loop {
        let descriptor = {
            let mut queue = unpoison(inner.queue.lock());
            loop {
                if let Some(descriptor) = queue.pending.pop_front() {
                    break Some(descriptor);
                }
                if queue.closed {
                    break None;
                }
                queue = unpoison(inner.wake.wait(queue));
            }
        };
        let Some(descriptor) = descriptor else {
            break;
        };
        let cancellation = CancellationToken::new();
        if !workers::claim_job(&inner, &descriptor, &cancellation) {
            workers::finish_job(&inner, &descriptor);
            continue;
        }
        if inner.shutting_down.load(Ordering::Acquire) {
            cancellation.cancel();
        }
        let receiving_started = std::time::Instant::now();
        let _diagnostic =
            crate::diagnostics::operation("download_receive", Some(&descriptor.entry_id)).entered();
        let result = run_download(&inner, &descriptor, &cancellation).and_then(|received| {
            let Some(layout) = received else {
                workers::finish_job(&inner, &descriptor);
                return Ok(());
            };
            tracing::info!(
                gallery_id = descriptor.gallery_id.get(),
                worker_attempt = descriptor.worker_attempt,
                elapsed_ms = receiving_started.elapsed().as_millis() as u64,
                "download pages persisted; handing off final verification"
            );
            postprocessing_phase(&inner, &descriptor, "waiting");
            inner.finalizing.push(
                FinalizationTask {
                    descriptor: descriptor.clone(),
                    layout,
                    cancellation: cancellation.clone(),
                    enqueued_at: std::time::Instant::now(),
                },
                &cancellation,
            )
        });
        tracing::info!(
            diag_stage = "finished",
            success = result.is_ok(),
            cancelled = cancellation.is_cancelled()
        );
        if let Err(error) = result {
            handle_download_error(&inner, &descriptor, &cancellation, error);
            workers::finish_job(&inner, &descriptor);
        }
    }
}

fn run_download(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    cancellation: &CancellationToken,
) -> Result<Option<ArtifactLayout>, RunError> {
    emit(inner, inner.repository.pipeline_begin(descriptor)?);
    check_cancelled(cancellation)?;
    let settings = inner.settings.settings_get()?;
    if settings.download_root.trim().is_empty() {
        return Err(DownloadPipelineError::root_required().into());
    }

    let snapshot = match inner.repository.pipeline_received_snapshot(descriptor)? {
        Some(snapshot) => {
            tracing::info!(
                gallery_id = descriptor.gallery_id.get(),
                pages = snapshot.pages.len(),
                "resuming fully received edition from durable checkpoints"
            );
            snapshot
        }
        None => match inner
            .source
            .resolve_gallery(descriptor.gallery_id, cancellation)?
        {
            super::DownloadGalleryResolution::Exact(snapshot) => snapshot,
            super::DownloadGalleryResolution::Replacement(proof) => {
                check_cancelled(cancellation)?;
                let linked = inner.repository.pipeline_link_gallery(descriptor, &proof)?;
                emit(inner, linked.projection);
                if let Some(target) = linked.start {
                    emit(inner, linked.target);
                    // The transaction admitted this exact target. Shutdown leaves
                    // it durable for normal startup recovery; never stop a reused worker.
                    let mut queue = unpoison(inner.queue.lock());
                    if !queue.closed
                        && !inner.shutting_down.load(Ordering::Acquire)
                        && queue.known.insert(descriptor_key(&target))
                    {
                        queue.pending.push_back(target);
                        inner.wake.notify_one();
                    }
                }
                return Ok(None);
            }
        },
    };
    check_cancelled(cancellation)?;
    let root = PathBuf::from(settings.download_root);
    let planned_relative_directory =
        plan_artifact_relative_directory(&settings.folder_name_template, &snapshot.gallery)
            .map_err(|error| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::PathOutsideRoot,
                    format!("The configured artifact folder template is invalid: {error}"),
                    false,
                )
            })?;
    let planned_manifest_relative_path = ArtifactRelativePath::new(format!(
        "{}/manifest.json",
        planned_relative_directory.as_str()
    ))
    .map_err(|error| {
        DownloadPipelineError::new(
            DownloadPipelineErrorCode::PathOutsideRoot,
            format!("The planned manifest path is invalid: {error}"),
            false,
        )
    })?;
    let prepared = inner.repository.pipeline_prepare(&DownloadArtifactPlan {
        descriptor: descriptor.clone(),
        gallery: snapshot.gallery,
        source_revision: snapshot.source_revision,
        root_snapshot: root.clone(),
        relative_directory: planned_relative_directory,
        manifest_relative_path: planned_manifest_relative_path,
        source_pages: snapshot.pages.clone(),
    })?;
    // A pre-existing row is the durable DB reservation for this immutable destination.
    // Files inside it are still verified against checkpoints or moved to recovery review.
    let allow_existing_directory = !prepared.artifact_created;
    let layout = inner.store.prepare_layout(
        &prepared.root_snapshot,
        &prepared.relative_directory,
        allow_existing_directory,
    )?;
    if layout.manifest_relative_path != prepared.manifest_relative_path {
        return Err(DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "The persisted artifact manifest path does not match its immutable directory",
            false,
        )
        .into());
    }
    emit(inner, prepared.projection);
    let checkpoints = prepared
        .checkpoints
        .into_iter()
        .map(|checkpoint| (checkpoint.page.source_page_number, checkpoint))
        .collect::<BTreeMap<_, _>>();

    workers::download_pages(
        inner,
        descriptor,
        &layout,
        &snapshot.pages,
        &checkpoints,
        cancellation,
    )?;
    // Pages and checkpoints are durable before handoff. Startup recovery
    // resumes Hashing jobs using the same verified page checkpoints.
    emit(
        inner,
        inner.repository.pipeline_stage(
            descriptor,
            JobState::Hashing,
            "Waiting for verification and overlap review",
        )?,
    );
    Ok(Some(layout))
}

fn download_one_page(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    layout: &ArtifactLayout,
    source_page: &super::DownloadSourcePage,
    checkpoint: Option<&super::DownloadCheckpoint>,
    cancellation: &CancellationToken,
) -> Result<Option<(StoredPage, usize)>, RunError> {
    check_cancelled(cancellation)?;
    let existing = inner.store.verify_existing_page(
        layout,
        source_page.source_page_number,
        &source_page.source_revision,
        checkpoint.map(|checkpoint| &checkpoint.page),
    )?;
    match existing {
        ExistingPageVerification::Verified(page) => {
            return Ok(checkpoint.is_none().then_some((page, 0)));
        }
        ExistingPageVerification::Invalid { .. } => {
            if let Some(projection) = inner.repository.pipeline_mark_artifact_issue(
                &DownloadEntryId::new(descriptor.entry_id.clone()).map_err(|_| {
                    DownloadPipelineError::new(
                        DownloadPipelineErrorCode::ManifestInvalid,
                        "The download entry identity is invalid",
                        false,
                    )
                })?,
                None,
                "RECOVERY_CONFLICT",
                "Ambiguous page files were moved aside for review",
            )? {
                emit(inner, projection);
            }
            return Err(DownloadPipelineError::new(
                DownloadPipelineErrorCode::HashMismatch,
                "A stored page does not match its verified checkpoint",
                false,
            )
            .into());
        }
        ExistingPageVerification::Missing => {}
    }

    if source_page
        .source_revision
        .starts_with("local-composition:")
    {
        return Err(DownloadPipelineError::new(DownloadPipelineErrorCode::ManifestInvalid,
            "A locally composed page is missing. Restore its merge backup; remote pages cannot replace a composed edition.", false).into());
    }

    let receiving_started = std::time::Instant::now();
    let payload = match inner.source.download_page(
        descriptor.gallery_id,
        source_page.source_page_number,
        cancellation,
    ) {
        Ok(payload) => payload,
        Err(error) => {
            let diagnostics = if error.candidate_diagnostics.is_empty() {
                vec![SourceCandidateDiagnostic {
                    detail: error.diagnostic_detail(),
                    candidate_index: 0,
                    format: "unknown".into(),
                    http_status: error.http_status,
                    content_type: None,
                    bytes_received: None,
                    error_code: Some(error.code),
                    retryable: error.retryable,
                }]
            } else {
                error.candidate_diagnostics.clone()
            };
            persist_candidate_diagnostics(
                inner,
                descriptor,
                source_page.source_page_number,
                &diagnostics,
            )?;
            return Err(error.into());
        }
    };
    let diagnostics = if payload.candidate_diagnostics.is_empty() {
        vec![SourceCandidateDiagnostic {
            detail: None,
            candidate_index: payload.candidate_index,
            format: payload.source_format.as_str().to_owned(),
            http_status: None,
            content_type: None,
            bytes_received: u64::try_from(payload.bytes.len()).ok(),
            error_code: None,
            retryable: false,
        }]
    } else {
        payload.candidate_diagnostics.clone()
    };
    persist_candidate_diagnostics(
        inner,
        descriptor,
        source_page.source_page_number,
        &diagnostics,
    )?;
    if payload.source_page_number != source_page.source_page_number
        || payload.source_revision != source_page.source_revision
    {
        return Err(DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "The downloaded page identity does not match the immutable source mapping",
            false,
        )
        .into());
    }
    let receiving_ms = receiving_started.elapsed().as_millis() as u64;
    let storing_started = std::time::Instant::now();
    let stored = inner.store.store_page(layout, &payload, cancellation)?;
    tracing::debug!(
        gallery_id = descriptor.gallery_id.get(),
        page = source_page.source_page_number.get(),
        source_and_validation_ms = receiving_ms,
        store_ms = storing_started.elapsed().as_millis() as u64,
        bytes = payload.bytes.len(),
        "download page stage timings"
    );
    Ok(Some((stored, payload.bytes.len())))
}

fn finalize_download(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    layout: &ArtifactLayout,
    cancellation: &CancellationToken,
) -> Result<(), RunError> {
    let _diagnostic =
        crate::diagnostics::operation("download_finalize", Some(&descriptor.entry_id)).entered();
    tracing::info!(diag_stage = "load_bundle");
    check_cancelled(cancellation)?;
    let mut bundle = inner
        .repository
        .pipeline_artifact_bundle(
            &DownloadEntryId::new(descriptor.entry_id.clone())
                .map_err(|error| RepositoryError::Other(error.to_string()))?,
        )?
        .ok_or_else(|| RepositoryError::Corrupt("prepared artifact is missing".into()))?;
    let check_mode = inner.settings.settings_get()?.download_check_mode;
    let artist_keys = if check_mode == crate::domain::DownloadCheckMode::DownloadOnly {
        Vec::new()
    } else {
        normalized_artist_keys(&bundle.gallery.metadata.artists)
    };
    let finalization_locks = {
        let mut locks = unpoison(inner.finalization_locks.lock());
        artist_keys
            .iter()
            .map(|artist| {
                Arc::clone(
                    locks
                        .entry(artist.clone())
                        .or_insert_with(|| Arc::new(Mutex::new(()))),
                )
            })
            .collect::<Vec<_>>()
    };
    let waiting_started = std::time::Instant::now();
    tracing::info!(diag_stage = "artist_lock_wait");
    let mut _finalization_guards = Vec::new();
    for lock in &finalization_locks {
        loop {
            check_cancelled(cancellation)?;
            match lock.try_lock() {
                Ok(guard) => {
                    _finalization_guards.push(guard);
                    break;
                }
                Err(std::sync::TryLockError::Poisoned(error)) => {
                    _finalization_guards.push(error.into_inner());
                    break;
                }
                Err(std::sync::TryLockError::WouldBlock) => {
                    thread::sleep(std::time::Duration::from_millis(25))
                }
            }
        }
    }
    tracing::info!(
        diag_stage = "artist_lock_acquired",
        wait_ms = waiting_started.elapsed().as_millis() as u64,
        gallery_id = descriptor.gallery_id.get(),
        artist_wait_ms = waiting_started.elapsed().as_millis() as u64,
        "download artist finalization locks acquired"
    );
    // Check once after the artist wait, including galleries without artists.
    postprocessing_phase(inner, descriptor, "verifying_files");
    tracing::info!(diag_stage = "verify_files");
    verify_bundle_files(inner, layout, &bundle, Some(cancellation))?;
    check_cancelled(cancellation)?;
    if check_mode != crate::domain::DownloadCheckMode::DownloadOnly {
        tracing::info!(diag_stage = "overlap_review");
        let auto_ai = check_mode == crate::domain::DownloadCheckMode::LocalAi;
        if let Some(projection) = run_overlap_review_gate(inner, descriptor, &bundle, cancellation, auto_ai)? {
            emit(inner, projection);
            tracing::info!(diag_stage = "overlap_handled", success = true);
            return Ok(());
        }
    }

    emit(
        inner,
        inner.repository.pipeline_stage(
            descriptor,
            JobState::Verifying,
            "Writing and verifying the artifact manifest",
        )?,
    );
    check_cancelled(cancellation)?;
    postprocessing_phase(inner, descriptor, "finalizing");
    let manifest = completion_manifest(&mut bundle, layout)?;
    tracing::info!(diag_stage = "write_manifest");
    inner.store.write_manifest(layout, &manifest)?;
    let persisted = inner.store.read_manifest(layout)?.ok_or_else(|| {
        DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "The artifact manifest disappeared before completion",
            false,
        )
    })?;
    if persisted != manifest {
        return Err(DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "The persisted artifact manifest does not match the verified snapshot",
            false,
        )
        .into());
    }
    emit(
        inner,
        inner.repository.pipeline_complete(
            descriptor,
            &manifest,
            &layout.manifest_relative_path,
        )?,
    );
    let handler = unpoison(inner.completion_handler.lock()).clone();
    if let Some(handler) = handler {
        handler(descriptor.gallery_id);
    }
    tracing::info!(diag_stage = "completed", success = true);
    Ok(())
}

fn completion_manifest(
    bundle: &mut crate::domain::ArtifactBundle, layout: &ArtifactLayout,
) -> Result<ArtifactManifest, RepositoryError> {
    let completed_at = now_unix_ms();
    bundle.artifact.state = DownloadArtifactState::Complete;
    bundle.artifact = bundle
        .artifact.clone()
        .with_manifest(
            layout.manifest_relative_path.clone(),
            ARTIFACT_MANIFEST_SCHEMA_VERSION,
            env!("CARGO_PKG_VERSION"),
            HASH_PROFILE_VERSION,
            completed_at,
        )
        .map_err(|error| RepositoryError::Other(error.to_string()))?;
    ArtifactManifest::from_bundle(bundle)
        .map_err(|error| RepositoryError::Other(error.to_string()))
}

fn run_overlap_review_gate(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    incoming_bundle: &crate::domain::ArtifactBundle,
    cancellation: &CancellationToken,
    auto_ai: bool,
) -> Result<Option<DownloadJobProjection>, DownloadPipelineError> {
    let incoming_artists = &incoming_bundle.gallery.metadata.artists;
    if normalized_artist_keys(incoming_artists).is_empty() {
        tracing::info!(
            entry_id = descriptor.entry_id,
            gallery_id = descriptor.gallery_id.get(),
            "download overlap gate skipped because the incoming gallery has no artist metadata"
        );
        return Ok(None);
    }
    let profile = HashProfile::current();
    let incoming_fingerprint =
        overlap_artifact_fingerprint(incoming_bundle, profile.profile_version).ok_or_else(
            || {
                overlap_gate_failure(
                    descriptor,
                    "fingerprint_incoming",
                    None,
                    None,
                    DownloadPipelineError::new(
                        DownloadPipelineErrorCode::ManifestInvalid,
                        "the verified incoming artifact cannot produce a stable fingerprint",
                        false,
                    )
                    .into(),
                )
            },
        )?;
    postprocessing_phase(inner, descriptor, "hashing");
    let incoming_hashed = prepare_overlap_hashes(inner, incoming_bundle, &profile, cancellation)
        .map_err(|error| overlap_gate_failure(descriptor, "hash_incoming", None, None, error))?;
    let identities = inner
        .repository
        .overlap_candidate_identities(&incoming_bundle.artifact.entry_id)
        .map_err(|error| {
            overlap_gate_failure(descriptor, "list_candidates", None, None, error.into())
        })?;
    let review_id = format!("download-overlap-{}", Uuid::new_v4());
    let mut candidates = Vec::new();
    let mut verify_ms = 0_u64;
    let mut compare_ms = 0_u64;
    let mut compared = 0_u64;

    for identity in identities {
        check_cancelled(cancellation).map_err(|_| DownloadPipelineError::cancelled())?;
        if !overlap_artists_intersect(incoming_artists, &identity.artists) {
            continue;
        }
        let existing_bundle = match inner
            .repository
            .pipeline_artifact_bundle(&identity.entry_id)
        {
            Ok(Some(bundle)) => bundle,
            Ok(None) => {
                handle_overlap_candidate_stage_failure(
                    inner,
                    descriptor,
                    &incoming_bundle.artifact.entry_id,
                    "load_candidate_bundle",
                    &identity,
                    RepositoryError::Corrupt(
                        "an eligible overlap candidate no longer has an artifact bundle".into(),
                    )
                    .into(),
                )?;
                continue;
            }
            Err(error) => {
                handle_overlap_candidate_stage_failure(
                    inner,
                    descriptor,
                    &incoming_bundle.artifact.entry_id,
                    "load_candidate_bundle",
                    &identity,
                    error.into(),
                )?;
                continue;
            }
        };
        if verified_overlap_pages(&existing_bundle).is_none() {
            handle_overlap_candidate_stage_failure(
                inner,
                descriptor,
                &incoming_bundle.artifact.entry_id,
                "validate_candidate_pages",
                &identity,
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ManifestInvalid,
                    "the candidate page checkpoints are not fully verified",
                    false,
                )
                .into(),
            )?;
            continue;
        }
        let existing_layout = match overlap_existing_layout_inner(inner, &existing_bundle) {
            Ok(layout) => layout,
            Err(error) => {
                handle_overlap_candidate_stage_failure(
                    inner,
                    descriptor,
                    &incoming_bundle.artifact.entry_id,
                    "prepare_candidate_layout",
                    &identity,
                    error,
                )?;
                continue;
            }
        };
        postprocessing_phase(inner, descriptor, "verifying_files");
        let verification_started = std::time::Instant::now();
        if let Err(error) = verify_bundle_files(
            inner,
            &existing_layout,
            &existing_bundle,
            Some(cancellation),
        ) {
            handle_overlap_candidate_stage_failure(
                inner,
                descriptor,
                &incoming_bundle.artifact.entry_id,
                "verify_candidate_files",
                &identity,
                error,
            )?;
            continue;
        }
        verify_ms += verification_started.elapsed().as_millis() as u64;
        let existing_fingerprint =
            overlap_artifact_fingerprint(&existing_bundle, profile.profile_version).ok_or_else(
                || {
                    overlap_gate_failure(
                        descriptor,
                        "fingerprint_candidate",
                        Some(identity.entry_id.as_str()),
                        Some(identity.gallery_id),
                        DownloadPipelineError::new(
                            DownloadPipelineErrorCode::ManifestInvalid,
                            "the candidate artifact cannot produce a stable fingerprint",
                            false,
                        )
                        .into(),
                    )
                },
            )?;
        if inner
            .repository
            .overlap_pair_policy_exists(
                &incoming_fingerprint,
                &existing_fingerprint,
                profile.profile_version,
                DOWNLOAD_OVERLAP_POLICY_VERSION,
            )
            .map_err(|error| {
                overlap_gate_failure(
                    descriptor,
                    "read_pair_policy",
                    Some(identity.entry_id.as_str()),
                    Some(identity.gallery_id),
                    error.into(),
                )
            })?
        {
            continue;
        }
        postprocessing_phase(inner, descriptor, "hashing");
        let existing_hashed =
            match prepare_overlap_hashes(inner, &existing_bundle, &profile, cancellation) {
                Ok(hashed) => hashed,
                Err(error) => {
                    handle_overlap_candidate_stage_failure(
                        inner,
                        descriptor,
                        &incoming_bundle.artifact.entry_id,
                        "hash_candidate",
                        &identity,
                        error,
                    )?;
                    continue;
                }
            };
        postprocessing_phase(inner, descriptor, "comparing");
        let comparison_started = std::time::Instant::now();
        let result = analyze_download_overlap_pair(
            &review_id,
            &incoming_hashed,
            &existing_hashed,
            existing_fingerprint,
            &profile,
        );
        compare_ms += comparison_started.elapsed().as_millis() as u64;
        compared += 1;
        if let Some(mut candidate) = result {
            match inner.repository.overlap_candidate_is_eligible(
                &incoming_bundle.artifact.entry_id,
                &identity.entry_id,
            ) {
                Ok(true) => {}
                Ok(false) => {
                    tracing::info!(
                        stage = "finalize_candidate",
                        incoming_entry_id = descriptor.entry_id,
                        incoming_gallery_id = descriptor.gallery_id.get(),
                        candidate_entry_id = identity.entry_id.as_str(),
                        candidate_gallery_id = identity.gallery_id.get(),
                        "download overlap candidate became ineligible before review persistence"
                    );
                    continue;
                }
                Err(error) => {
                    return Err(overlap_gate_failure(
                        descriptor,
                        "recheck_candidate_before_review",
                        Some(identity.entry_id.as_str()),
                        Some(identity.gallery_id),
                        error.into(),
                    ));
                }
            }
            candidate.existing = overlap_gallery_ref(&existing_bundle);
            candidates.push(candidate);
        }
    }
    tracing::info!(
        gallery_id = descriptor.gallery_id.get(),
        compared,
        verify_ms,
        compare_ms,
        "download overlap candidate stage timings"
    );
    if candidates.is_empty() {
        tracing::info!(
            entry_id = descriptor.entry_id,
            gallery_id = descriptor.gallery_id.get(),
            "download overlap gate completed without a blocking candidate"
        );
        return Ok(None);
    }
    candidates.sort_by(|left, right| {
        overlap_relation_severity(left.relation)
            .cmp(&overlap_relation_severity(right.relation))
            .then_with(|| {
                right
                    .existing_coverage
                    .max(right.incoming_coverage)
                    .total_cmp(&left.existing_coverage.max(left.incoming_coverage))
            })
            .then_with(|| right.matched_pages.cmp(&left.matched_pages))
            .then_with(|| right.confidence.total_cmp(&left.confidence))
            .then_with(|| left.existing.gallery_id.cmp(&right.existing.gallery_id))
    });
    for (index, candidate) in candidates.iter_mut().enumerate() {
        candidate.rank = u32::try_from(index + 1).unwrap_or(u32::MAX);
    }
    let draft = DownloadOverlapReviewDraft {
        review_id: review_id.clone(),
        entry_id: incoming_bundle.artifact.entry_id.clone(),
        incoming: overlap_gallery_ref(incoming_bundle),
        profile_version: profile.profile_version,
        policy_version: DOWNLOAD_OVERLAP_POLICY_VERSION,
        incoming_fingerprint,
        candidates,
    };
    let projection = inner
        .repository
        .overlap_review_pause(descriptor, &draft, auto_ai)
        .map_err(|error| {
            let candidate_entry_ids = draft
                .candidates
                .iter()
                .map(|candidate| candidate.existing.entry_id.as_str())
                .collect::<Vec<_>>();
            let candidate_gallery_ids = draft
                .candidates
                .iter()
                .map(|candidate| candidate.existing.gallery_id.get())
                .collect::<Vec<_>>();
            tracing::error!(
                stage = "persist_review",
                incoming_entry_id = descriptor.entry_id,
                incoming_gallery_id = descriptor.gallery_id.get(),
                candidate_count = draft.candidates.len(),
                candidate_entry_ids = ?candidate_entry_ids,
                candidate_gallery_ids = ?candidate_gallery_ids,
                underlying_error = %error,
                "download overlap review gate failed"
            );
            overlap_check_failed()
        })?;
    tracing::info!(
        entry_id = descriptor.entry_id,
        gallery_id = descriptor.gallery_id.get(),
        review_id,
        candidate_count = draft.candidates.len(),
        "download paused before manifest creation for edition overlap review"
    );

    Ok(Some(projection))
}

fn overlap_existing_layout_inner(
    inner: &SupervisorInner,
    bundle: &crate::domain::ArtifactBundle,
) -> Result<ArtifactLayout, RunError> {
    let root = inner
        .repository
        .pipeline_artifact_root(&bundle.artifact.entry_id)?;
    let layout = inner
        .store
        .prepare_existing_layout(&root, &bundle.artifact.relative_directory)?;
    if bundle
        .artifact
        .manifest_relative_path
        .as_ref()
        .is_some_and(|path| path != &layout.manifest_relative_path)
    {
        return Err(DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "the stored manifest path does not match the existing artifact layout",
            false,
        )
        .into());
    }
    Ok(layout)
}

fn prepare_overlap_hashes(
    inner: &SupervisorInner,
    bundle: &crate::domain::ArtifactBundle,
    profile: &HashProfile,
    cancellation: &CancellationToken,
) -> Result<super::duplicate_analyzer::HashedArtifact, RunError> {
    let pages = verified_overlap_pages(bundle).ok_or_else(|| {
        DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "the artifact page checkpoints are not fully verified",
            false,
        )
    })?;
    let root = inner
        .repository
        .pipeline_artifact_root(&bundle.artifact.entry_id)?;
    let started = std::time::Instant::now();
    let cached_pages = std::sync::atomic::AtomicUsize::new(0);
    let workers = super::image_work_budget::parallel_workers();
    let rotational = crate::storage_io_budget::is_solid_state(&root) == Some(false);
    let read_budget = crate::storage_io_budget::BulkReadBudget::for_path(&root);
    let hashes = super::processing_pool::try_map(&pages, workers, |page| -> Result<_, RunError> {
        check_cancelled(cancellation)?;
        let sha = page.sha256.as_ref().ok_or_else(|| {
            DownloadPipelineError::new(
                DownloadPipelineErrorCode::ManifestInvalid,
                "a verified page checkpoint is missing its SHA-256 digest",
                false,
            )
        })?;
        if let Some(cached) = inner.repository.overlap_page_hash_get(
            bundle.artifact.entry_id.as_str(),
            page.page_id.source_page_number,
            profile.profile_version,
            sha.as_str(),
        )? {
            cached_pages.fetch_add(1, Ordering::Relaxed);
            return Ok(cached);
        }
        let hash = {
            // Check path/length/SHA here; perceptual hashing performs the full
            // decode once under this slot. Release it before database work.
            let _image_work = super::image_work_budget::acquire(Some(cancellation))
                .ok_or_else(DownloadPipelineError::cancelled)?;
            let bytes = {
                let _read_slot = if rotational {
                    Some(
                        super::image_work_budget::acquire_hdd_read(cancellation)
                            .ok_or_else(DownloadPipelineError::cancelled)?,
                    )
                } else {
                    None
                };
                check_cancelled(cancellation)?;
                let read_started = std::time::Instant::now();
                let bytes = inner.store.read_integrity_checked_page_bytes(&root, page)?;
                if !read_budget.account(bytes.len(), read_started.elapsed(), || {
                    cancellation.is_cancelled()
                }) {
                    return Err(DownloadPipelineError::cancelled().into());
                }
                bytes
            };
            compute_page_hash(
                bundle.artifact.entry_id.as_str(),
                bundle.gallery.id,
                page.page_id.source_page_number,
                sha.clone(),
                &bytes,
                profile,
            )?
        };
        inner.repository.overlap_page_hash_upsert(&hash)?;
        Ok(hash)
    })?;
    tracing::info!(
        gallery_id = bundle.gallery.id.get(),
        pages = pages.len(),
        cached_pages = cached_pages.load(Ordering::Relaxed),
        workers,
        elapsed_ms = started.elapsed().as_millis() as u64,
        "download overlap page hashes prepared"
    );
    Ok(hashed_artifact(
        DuplicateGalleryRef {
            gallery_id: bundle.gallery.id,
            entry_id: bundle.artifact.entry_id.to_string(),
            title: bundle.gallery.metadata.title.clone(),
            artist: bundle.gallery.metadata.primary_artist.clone(),
            group: bundle.gallery.metadata.primary_group.clone(),
            page_count: u32::try_from(hashes.len()).unwrap_or(u32::MAX),
        },
        hashes,
    ))
}

fn overlap_relation_severity(relation: crate::domain::DownloadOverlapRelation) -> u8 {
    match relation {
        crate::domain::DownloadOverlapRelation::NearEquivalent => 0,
        crate::domain::DownloadOverlapRelation::IncomingContainsExisting
        | crate::domain::DownloadOverlapRelation::ExistingContainsIncoming => 1,
        crate::domain::DownloadOverlapRelation::TranslationEdition => 2,
        crate::domain::DownloadOverlapRelation::PartialOverlap => 3,
    }
}

fn is_manual_containment_batch(request: &DownloadOverlapDecisionRequest) -> bool {
    request.actor == DownloadOverlapDecisionActor::Human
        && request.reason_code.as_deref() == Some("manual_containment_batch_v1")
}

fn normalize_overlap_decision_audit(
    request: &mut DownloadOverlapDecisionRequest,
) -> Result<(), ApplicationError> {
    let manual_batch = is_manual_containment_batch(request);
    if request.actor == DownloadOverlapDecisionActor::Human && !manual_batch {
        request.reason_code = None;
        request.rule_version = None;
        request.feature_snapshot_json = None;
        return Ok(());
    }

    if !matches!(
        request.action,
        DownloadOverlapDecisionAction::RemoveExistingContinue
            | DownloadOverlapDecisionAction::RemoveIncoming
    ) {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "Automatic overlap decisions may only quarantine one side of a verified overlap match"
                .into(),
        ));
    }
    if request.candidate_id.is_none() {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "Automatic overlap decisions must identify the exact compared candidate".into(),
        ));
    }

    let reason = request
        .reason_code
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApplicationError::DownloadOverlapDecisionInvalid(
                "Automatic overlap decisions require a reason code".into(),
            )
        })?;
    let expected_rule = if manual_batch {
        "manual_containment_batch_v1"
    } else {
        "balanced_overlap_v5"
    };
    let expected_rule_version = if manual_batch { 1 } else { 5 };
    if reason != expected_rule {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "The requested automatic overlap rule is not supported by this build".into(),
        ));
    }
    request.reason_code = Some(reason.to_owned());
    if request.rule_version != Some(expected_rule_version) {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "The requested automatic overlap rule version is not supported by this build".into(),
        ));
    }

    let snapshot = request
        .feature_snapshot_json
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApplicationError::DownloadOverlapDecisionInvalid(
                "Automatic overlap decisions require an auditable feature snapshot".into(),
            )
        })?;
    if snapshot.len() > 65_536 {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "The automatic overlap feature snapshot is too large".into(),
        ));
    }
    let parsed: serde_json::Value = serde_json::from_str(snapshot).map_err(|_| {
        ApplicationError::DownloadOverlapDecisionInvalid(
            "The automatic overlap feature snapshot is not valid JSON".into(),
        )
    })?;
    if !parsed.is_object() {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "The automatic overlap feature snapshot must be a JSON object".into(),
        ));
    }
    let expected_candidate = request.candidate_id.as_deref().unwrap_or_default();
    if parsed.get("rule").and_then(serde_json::Value::as_str) != Some(expected_rule)
        || parsed
            .get("ruleVersion")
            .and_then(serde_json::Value::as_u64)
            != Some(u64::from(expected_rule_version))
        || parsed.get("reviewId").and_then(serde_json::Value::as_str)
            != Some(request.review_id.as_str())
        || parsed
            .get("reviewRevision")
            .and_then(serde_json::Value::as_u64)
            != Some(request.expected_revision)
        || parsed
            .get("candidateId")
            .and_then(serde_json::Value::as_str)
            != Some(expected_candidate)
    {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "The automatic overlap feature snapshot does not identify this review revision and candidate"
                .into(),
        ));
    }
    request.feature_snapshot_json = Some(serde_json::to_string(&parsed).map_err(|_| {
        ApplicationError::DownloadOverlapDecisionInvalid(
            "The automatic overlap feature snapshot could not be normalized".into(),
        )
    })?);
    Ok(())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StrictOverlapWinner {
    Incoming,
    Existing,
}

pub(crate) fn overlap_edition_preference(title: &str) -> i8 {
    let normalized = title
        .nfkc()
        .flat_map(char::to_lowercase)
        .collect::<String>();
    if [
        "uncensored",
        "decensored",
        "uncen",
        "無修正",
        "无修正",
        "無碼",
        "无码",
    ]
    .iter()
    .any(|marker| normalized.contains(marker))
    {
        1
    } else if ["censored", "mosaic", "モザイク", "修正版"]
        .iter()
        .any(|marker| normalized.contains(marker))
    {
        -1
    } else {
        0
    }
}

fn strict_overlap_winner(
    incoming: &crate::domain::DownloadOverlapGalleryRef,
    candidate: &crate::domain::DownloadOverlapCandidate,
) -> Option<StrictOverlapWinner> {
    if candidate.color_incoming.is_some() {
        return None;
    }
    // Both the UI and this guard use the same native proof. Preserve a
    // pending merge donor even when every scene has a counterpart.
    if crate::infrastructure::automatic_uncensored_merge_source(incoming, candidate).is_some() {
        return None;
    }
    if incoming.gallery_id == candidate.existing.gallery_id
        || incoming.entry_id == candidate.existing.entry_id
    {
        return None;
    }
    let incoming_page_count = incoming.page_count;
    let existing_page_count = candidate.existing.page_count;
    if candidate.trusted_match
        && incoming.language.is_some() && incoming.language == candidate.existing.language
        && overlap_artists_intersect(&incoming.artists, &candidate.existing.artists)
    {
        let choice = candidate.edition_choice.as_ref()?;
        if choice.matched_body_pages == 0
            || choice.matched_body_pages.checked_add(choice.existing_extras) != Some(existing_page_count)
            || choice.matched_body_pages.checked_add(choice.incoming_extras) != Some(incoming_page_count) {
            return None;
        }
        return Some(if choice.incoming { StrictOverlapWinner::Incoming } else { StrictOverlapWinner::Existing });
    }
    if candidate.existing_unique_pages > 0 && candidate.incoming_unique_pages > 0 {
        return None;
    }
    if candidate.matched_pages == 0 {
        return None;
    }
    let matched = f64::from(candidate.matched_pages);
    let aligned_run_ratio = f64::from(candidate.longest_aligned_run) / matched;
    let informative_matches = candidate
        .page_pairs
        .iter()
        .filter(|pair| !pair.low_information)
        .count();
    let informative_match_ratio = informative_matches as f64 / matched;

    // Complete directional containment is stronger evidence than an edition
    // title marker. Every page on the contained side must be accounted for by
    // a monotonic mapping, while match/run minima scale down for short works.
    // The detector labels high coverage on *both* sides NearEquivalent first.
    // An insertion in the middle can split a perfect smaller-side sequence.
    use crate::domain::DownloadOverlapRelation::{
        ExistingContainsIncoming, IncomingContainsExisting, NearEquivalent, TranslationEdition,
    };
    if candidate.relation == TranslationEdition
        && (incoming.language.is_none()
            || incoming.language != candidate.existing.language
            || !overlap_artists_intersect(&incoming.artists, &candidate.existing.artists))
    {
        return None;
    }
    if candidate.relation == NearEquivalent
        && candidate.existing_coverage.min(candidate.incoming_coverage) < 0.95
    {
        return None;
    }
    let complete_containment_direction = match candidate.relation {
        IncomingContainsExisting | NearEquivalent | TranslationEdition
            if incoming_page_count > existing_page_count =>
        {
            Some((
                StrictOverlapWinner::Incoming,
                candidate.existing_coverage,
                candidate.existing_unique_pages,
                incoming_page_count,
                existing_page_count,
            ))
        }
        ExistingContainsIncoming | NearEquivalent | TranslationEdition
            if existing_page_count > incoming_page_count =>
        {
            Some((
                StrictOverlapWinner::Existing,
                candidate.incoming_coverage,
                candidate.incoming_unique_pages,
                existing_page_count,
                incoming_page_count,
            ))
        }
        _ => None,
    };
    if let Some((winner, loser_coverage, contained_unique_pages, larger, smaller)) =
        complete_containment_direction
    {
        let in_bounds = candidate.page_pairs.iter().all(|pair| {
            (1..=incoming_page_count).contains(&pair.incoming_source_page)
                && (1..=existing_page_count).contains(&pair.existing_source_page)
        });
        let page_pairs_are_strictly_increasing = candidate.page_pairs.windows(2).all(|pair| {
            pair[0].incoming_source_page < pair[1].incoming_source_page
                && pair[0].existing_source_page < pair[1].existing_source_page
        });
        let required_matched_pages = 4_u32.min(smaller);
        let required_aligned_run = 2_u32.min(candidate.matched_pages);
        let claimed_full_match =
            candidate.matched_pages == smaller && contained_unique_pages == 0;
        if matches!(candidate.relation, NearEquivalent | TranslationEdition)
            && claimed_full_match
            && (!in_bounds
                || !page_pairs_are_strictly_increasing
                || candidate.page_pairs.len() != smaller as usize
                || candidate.existing_unique_pages.max(candidate.incoming_unique_pages)
                    != larger - smaller)
        {
            // Do not fall through to the balanced rule on inconsistent evidence.
            return None;
        }
        if loser_coverage >= 1.0
            && in_bounds
            && contained_unique_pages == 0
            && candidate.matched_pages == smaller
            && candidate.page_pairs.len() == candidate.matched_pages as usize
            && candidate.matched_pages >= required_matched_pages
            && candidate.confidence >= 0.85
            && candidate.longest_aligned_run >= required_aligned_run
            && informative_match_ratio >= 0.75
            && (smaller > 3 || candidate.exact_pages == candidate.matched_pages)
            && page_pairs_are_strictly_increasing
        {
            return Some(winner);
        }
    }

    let incoming_preference = overlap_edition_preference(&incoming.title);
    let existing_preference = overlap_edition_preference(&candidate.existing.title);
    let (winner, loser_coverage) = match candidate.relation {
        crate::domain::DownloadOverlapRelation::IncomingContainsExisting => {
            (StrictOverlapWinner::Incoming, candidate.existing_coverage)
        }
        crate::domain::DownloadOverlapRelation::ExistingContainsIncoming => {
            (StrictOverlapWinner::Existing, candidate.incoming_coverage)
        }
        crate::domain::DownloadOverlapRelation::NearEquivalent => {
            let winner = if incoming_preference != existing_preference {
                if incoming_preference > existing_preference {
                    StrictOverlapWinner::Incoming
                } else {
                    StrictOverlapWinner::Existing
                }
            } else if incoming_page_count != existing_page_count {
                if incoming_page_count > existing_page_count {
                    StrictOverlapWinner::Incoming
                } else {
                    StrictOverlapWinner::Existing
                }
            } else {
                StrictOverlapWinner::Existing
            };
            (
                winner,
                candidate.existing_coverage.min(candidate.incoming_coverage),
            )
        }
        _ => return None,
    };
    let smaller_page_count = incoming_page_count.min(existing_page_count);
    let required_matched_pages = 4_u32.min(smaller_page_count);
    (loser_coverage >= 0.95
        && incoming_page_count.abs_diff(existing_page_count) <= 5
        && candidate.matched_pages >= required_matched_pages
        && candidate.confidence >= 0.9
        && aligned_run_ratio >= 0.75
        && informative_match_ratio >= 0.75
        && (smaller_page_count > 3 || candidate.exact_pages == candidate.matched_pages))
        .then_some(winner)
}

pub(crate) fn needs_color_check(review: &DownloadOverlapReview) -> bool {
    review.candidates.iter().filter(|c| c.decision.is_none()).any(|c| {
        strict_overlap_winner(&review.incoming, c).is_some()
            || crate::infrastructure::automatic_uncensored_merge_source(&review.incoming, c).is_some()
            || !c.readability_sample.is_empty()
    })
}

/// Keep a single eligibility decision for the review list and the paid runner.
/// A merge changes the evidence. Removing the incoming album settles all its
/// edges. Keeping it resolves only the directly proven edges.
#[derive(Clone, Copy, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AppDecision {
    KeepExisting,
    KeepIncoming,
    Merge,
    Related,
}

pub(crate) fn overlap_app_decisions(review: &DownloadOverlapReview) -> HashMap<&str, AppDecision> {
    let pending = || review.candidates.iter().filter(|c| c.decision.is_none());
    let mut decisions = HashMap::new();
    for candidate in pending() {
        let decision = if crate::infrastructure::automatic_uncensored_merge_source(
            &review.incoming, candidate,
        ).is_some() {
            AppDecision::Merge
        } else {
            match strict_overlap_winner(&review.incoming, candidate) {
                Some(StrictOverlapWinner::Existing) => AppDecision::KeepExisting,
                Some(StrictOverlapWinner::Incoming) => AppDecision::KeepIncoming,
                None => continue,
            }
        };
        let id = candidate.candidate_id.as_str();
        if !matches!(decision, AppDecision::KeepIncoming) {
            decisions = pending().map(|c| (c.candidate_id.as_str(), AppDecision::Related)).collect();
            decisions.insert(id, decision);
            break;
        }
        decisions.insert(id, decision);
    }
    decisions
}

#[cfg(test)]
pub(crate) fn manual_overlap_candidate_ids(review: &DownloadOverlapReview) -> Vec<&str> {
    let decisions = overlap_app_decisions(review);
    review.candidates.iter()
        .filter(|c| c.decision.is_none() && !decisions.contains_key(c.candidate_id.as_str()))
        .map(|c| c.candidate_id.as_str()).collect()
}

fn validate_strict_overlap_automatic_decision(
    review: &DownloadOverlapReview,
    request: &DownloadOverlapDecisionRequest,
) -> Result<(), ApplicationError> {
    let pending = review
        .candidates
        .iter()
        .filter(|candidate| candidate.decision.is_none())
        .collect::<Vec<_>>();
    let candidate_id = request.candidate_id.as_deref().unwrap_or_default();
    let selected = pending
        .iter()
        .find(|candidate| candidate.candidate_id == candidate_id)
        .copied()
        .ok_or_else(|| {
            ApplicationError::DownloadOverlapDecisionInvalid(
                "The automatic overlap candidate is no longer pending".into(),
            )
        })?;
    if pending.iter().any(|c| c.color_incoming.is_some() || c.color_pending) {
        return Err(ApplicationError::DownloadOverlapDecisionInvalid("채색 차이를 먼저 확인해 주세요.".into()));
    }
    let selected_winner = strict_overlap_winner(&review.incoming, selected);
    let safe = match request.action {
        DownloadOverlapDecisionAction::RemoveExistingContinue => {
            selected_winner == Some(StrictOverlapWinner::Incoming)
                && !pending.iter().any(|candidate| {
                    strict_overlap_winner(&review.incoming, candidate)
                        == Some(StrictOverlapWinner::Existing)
                })
        }
        DownloadOverlapDecisionAction::RemoveIncoming => {
            selected_winner == Some(StrictOverlapWinner::Existing)
        }
        _ => false,
    };
    if safe {
        Ok(())
    } else {
        Err(ApplicationError::DownloadOverlapDecisionInvalid(
            "This review does not satisfy a supported automatic overlap safety rule; manual review is required"
                .into(),
        ))
    }
}

fn validate_manual_containment_batch(
    review: &DownloadOverlapReview,
    request: &DownloadOverlapDecisionRequest,
) -> Result<(), ApplicationError> {
    let invalid = || {
        ApplicationError::DownloadOverlapDecisionInvalid(
        "The selected albums no longer satisfy the confirmed complete-containment batch; no album was removed".into(),
    )
    };
    let selected = review
        .candidates
        .iter()
        .find(|candidate| {
            candidate.decision.is_none()
                && request.candidate_id.as_deref() == Some(candidate.candidate_id.as_str())
        })
        .ok_or_else(invalid)?;
    use crate::domain::DownloadOverlapRelation::{
        ExistingContainsIncoming, IncomingContainsExisting, NearEquivalent, TranslationEdition,
    };
    let (winner, keeper, excluded, coverage, unique) = match request.action {
        DownloadOverlapDecisionAction::RemoveExistingContinue
            if matches!(
                selected.relation,
                IncomingContainsExisting | NearEquivalent | TranslationEdition
            )
                && review.incoming.page_count > selected.existing.page_count =>
        {
            (
                StrictOverlapWinner::Incoming,
                &review.incoming,
                &selected.existing,
                selected.existing_coverage,
                selected.existing_unique_pages,
            )
        }
        DownloadOverlapDecisionAction::RemoveIncoming
            if matches!(
                selected.relation,
                ExistingContainsIncoming | NearEquivalent | TranslationEdition
            )
                && selected.existing.page_count > review.incoming.page_count =>
        {
            (
                StrictOverlapWinner::Existing,
                &selected.existing,
                &review.incoming,
                selected.incoming_coverage,
                selected.incoming_unique_pages,
            )
        }
        _ => return Err(invalid()),
    };
    let snapshot: serde_json::Value =
        serde_json::from_str(request.feature_snapshot_json.as_deref().unwrap_or("{}"))
            .map_err(|_| invalid())?;
    if review.candidates.iter().any(|c| c.decision.is_none() && (c.color_incoming.is_some() || c.color_pending))
        || strict_overlap_winner(&review.incoming, selected) != Some(winner)
        || coverage < 1.0
        || unique != 0
        || selected.matched_pages != excluded.page_count
        || selected.page_pairs.len() != selected.matched_pages as usize
        || selected.longest_aligned_run < 2_u32.min(selected.matched_pages)
        || !selected.page_pairs.windows(2).all(|pair| {
            pair[0].incoming_source_page < pair[1].incoming_source_page
                && pair[0].existing_source_page < pair[1].existing_source_page
        })
        || snapshot
            .get("keeperGalleryId")
            .and_then(serde_json::Value::as_i64)
            != Some(keeper.gallery_id.get())
        || snapshot
            .get("excludedGalleryId")
            .and_then(serde_json::Value::as_i64)
            != Some(excluded.gallery_id.get())
    {
        return Err(invalid());
    }
    Ok(())
}

fn overlap_check_failed() -> DownloadPipelineError {
    DownloadPipelineError::new(
        DownloadPipelineErrorCode::OverlapCheckFailed,
        "The verified download could not be compared safely with owned editions",
        true,
    )
}

fn overlap_gate_failure(
    descriptor: &DownloadJobDescriptor,
    stage: &'static str,
    candidate_entry_id: Option<&str>,
    candidate_gallery_id: Option<crate::domain::GalleryId>,
    error: RunError,
) -> DownloadPipelineError {
    match error {
        RunError::Pipeline(error) if error.code == DownloadPipelineErrorCode::Cancelled => error,
        error => {
            tracing::error!(
                stage,
                incoming_entry_id = descriptor.entry_id,
                incoming_gallery_id = descriptor.gallery_id.get(),
                candidate_entry_id = candidate_entry_id.unwrap_or(""),
                candidate_gallery_id = candidate_gallery_id.map(|id| id.get()).unwrap_or(0),
                underlying_error = %error,
                "download overlap review gate failed"
            );
            overlap_check_failed()
        }
    }
}

fn handle_overlap_candidate_stage_failure(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    incoming_entry_id: &DownloadEntryId,
    stage: &'static str,
    candidate: &crate::domain::DownloadOverlapCandidateIdentity,
    error: RunError,
) -> Result<(), DownloadPipelineError> {
    if let RunError::Pipeline(cancelled) = &error {
        if cancelled.code == DownloadPipelineErrorCode::Cancelled {
            return Err(DownloadPipelineError::cancelled());
        }
    }
    match inner
        .repository
        .overlap_candidate_is_eligible(incoming_entry_id, &candidate.entry_id)
    {
        Ok(false) => {
            tracing::info!(
                stage,
                incoming_entry_id = descriptor.entry_id,
                incoming_gallery_id = descriptor.gallery_id.get(),
                candidate_entry_id = candidate.entry_id.as_str(),
                candidate_gallery_id = candidate.gallery_id.get(),
                discarded_error = %error,
                "download overlap candidate became ineligible during comparison"
            );
            Ok(())
        }
        Ok(true) => Err(overlap_gate_failure(
            descriptor,
            stage,
            Some(candidate.entry_id.as_str()),
            Some(candidate.gallery_id),
            error,
        )),
        Err(recheck_error) => {
            tracing::error!(
                stage,
                incoming_entry_id = descriptor.entry_id,
                incoming_gallery_id = descriptor.gallery_id.get(),
                candidate_entry_id = candidate.entry_id.as_str(),
                candidate_gallery_id = candidate.gallery_id.get(),
                underlying_error = %error,
                eligibility_recheck_error = %recheck_error,
                "download overlap candidate eligibility could not be rechecked"
            );
            Err(overlap_check_failed())
        }
    }
}

fn verify_bundle_files(
    inner: &SupervisorInner,
    layout: &ArtifactLayout,
    bundle: &crate::domain::ArtifactBundle,
    cancellation: Option<&CancellationToken>,
) -> Result<(), RunError> {
    if bundle.pages.len() != bundle.artifact.expected_page_count as usize {
        return Err(DownloadPipelineError::new(
            DownloadPipelineErrorCode::ManifestInvalid,
            "The database page map does not match the expected page count",
            false,
        )
        .into());
    }
    for page in &bundle.pages {
        if let Some(cancellation) = cancellation {
            check_cancelled(cancellation)?;
        }
        if page.state != PageArtifactState::Present || page.excluded {
            return Err(DownloadPipelineError::new(
                DownloadPipelineErrorCode::ArtifactMissing,
                "A required artifact page is not present",
                false,
            )
            .into());
        }
        let expected = StoredPage {
            source_page_number: page.page_id.source_page_number,
            relative_path: page.relative_path.clone(),
            byte_length: page.byte_length.ok_or_else(|| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ManifestInvalid,
                    "A page checkpoint is missing its byte length",
                    false,
                )
            })?,
            sha256: page.sha256.clone().ok_or_else(|| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ManifestInvalid,
                    "A page checkpoint is missing its SHA-256 digest",
                    false,
                )
            })?,
            storage_format: page.storage_format.unwrap_or(ArtifactStorageFormat::Webp),
            source_revision: page.source_revision.clone().ok_or_else(|| {
                DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ManifestInvalid,
                    "A page checkpoint is missing its source revision",
                    false,
                )
            })?,
            verified_at: page.verified_at.clone().unwrap_or_default(),
        };
        match inner.store.verify_existing_page(
            layout,
            page.page_id.source_page_number,
            &expected.source_revision,
            Some(&expected),
        )? {
            ExistingPageVerification::Verified(_) => {}
            ExistingPageVerification::Missing => {
                return Err(DownloadPipelineError::new(
                    DownloadPipelineErrorCode::ArtifactMissing,
                    "A verified artifact page is missing from disk",
                    false,
                )
                .into())
            }
            ExistingPageVerification::Invalid { .. } => {
                return Err(DownloadPipelineError::new(
                    DownloadPipelineErrorCode::HashMismatch,
                    "A verified artifact page no longer matches its digest",
                    false,
                )
                .into())
            }
        }
    }
    Ok(())
}

fn page_verification(page: &crate::domain::PageArtifact) -> Option<StoredPage> {
    Some(StoredPage {
        source_page_number: page.page_id.source_page_number,
        relative_path: page.relative_path.clone(),
        byte_length: page.byte_length?,
        sha256: page.sha256.clone()?,
        storage_format: page.storage_format?,
        source_revision: page.source_revision.clone()?,
        verified_at: page.verified_at.clone()?,
    })
}

fn handle_download_error(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    cancellation: &CancellationToken,
    error: RunError,
) {
    if cancellation.is_cancelled() {
        tracing::info!(
            job_id = descriptor.job_id,
            worker_attempt = descriptor.worker_attempt,
            "download worker stopped after cancellation"
        );
        return;
    }
    let (code, message, retryable) = error.stable();
    let detail = match &error {
        RunError::Source(source) | RunError::Repository(RepositoryError::Source(source)) => {
            source.diagnostic_detail()
        }
        _ => None,
    };
    let message = detail
        .map(|reason| format!("{message}: {reason}"))
        .unwrap_or_else(|| message.to_owned());
    tracing::error!(
        job_id = descriptor.job_id,
        gallery_id = descriptor.gallery_id.get(),
        worker_attempt = descriptor.worker_attempt,
        error_code = code,
        retryable,
        "download worker stopped before verification"
    );
    match inner
        .repository
        .pipeline_fail(descriptor, code, &message, retryable)
    {
        Ok(Some(projection)) => emit(inner, projection),
        Ok(None) => {}
        Err(repository_error) => tracing::error!(
            job_id = descriptor.job_id,
            error_code = repository_error.stable_code(),
            "download failure state could not be persisted"
        ),
    }
}

fn emit(inner: &SupervisorInner, projection: DownloadJobProjection) {
    if inner.events.send(projection).is_err() {
        tracing::warn!("download event receiver is no longer available");
    }
}

fn descriptor_key(descriptor: &DownloadJobDescriptor) -> String {
    format!("{}:{}", descriptor.job_id, descriptor.worker_attempt)
}

fn check_cancelled(cancellation: &CancellationToken) -> Result<(), RunError> {
    if cancellation.is_cancelled() {
        Err(DownloadPipelineError::cancelled().into())
    } else {
        Ok(())
    }
}

enum RunError {
    Repository(RepositoryError),
    Source(SourceContractError),
    Pipeline(DownloadPipelineError),
}

impl std::fmt::Display for RunError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Repository(error) => error.fmt(formatter),
            Self::Source(error) => error.fmt(formatter),
            Self::Pipeline(error) => error.fmt(formatter),
        }
    }
}

impl RunError {
    fn stable(&self) -> (&str, &str, bool) {
        match self {
            Self::Repository(RepositoryError::GalleryReplacementConflict(message)) => {
                ("SOURCE_REPLACEMENT_REVIEW_REQUIRED", message, false)
            }
            Self::Repository(error) => {
                let busy = matches!(error, RepositoryError::Busy(_));
                (
                    if busy {
                        "DATABASE_BUSY"
                    } else {
                        "DATABASE_ERROR"
                    },
                    "The download state could not be updated safely",
                    busy,
                )
            }
            Self::Source(error) => {
                let (code, message) = stable_source_failure(error);
                (code, message, error.retryable)
            }
            Self::Pipeline(error) => (error.code.as_str(), &error.message, error.retryable),
        }
    }
}

impl From<RepositoryError> for RunError {
    fn from(error: RepositoryError) -> Self {
        Self::Repository(error)
    }
}

impl From<SourceContractError> for RunError {
    fn from(error: SourceContractError) -> Self {
        Self::Source(error)
    }
}

impl From<DownloadPipelineError> for RunError {
    fn from(error: DownloadPipelineError) -> Self {
        Self::Pipeline(error)
    }
}

fn persist_candidate_diagnostics(
    inner: &SupervisorInner,
    descriptor: &DownloadJobDescriptor,
    source_page_number: crate::domain::SourcePageNumber,
    diagnostics: &[SourceCandidateDiagnostic],
) -> Result<(), RepositoryError> {
    for diagnostic in diagnostics {
        let attempt = DownloadPageAttempt {
            descriptor: descriptor.clone(),
            source_page_number,
            candidate_index: diagnostic.candidate_index,
            candidate_format: diagnostic.format.clone(),
        };
        inner.repository.pipeline_page_attempt_start(&attempt)?;
        let outcome = match diagnostic.error_code {
            None => DownloadPageAttemptOutcome::Succeeded,
            Some(SourceErrorCode::Cancelled) => DownloadPageAttemptOutcome::Cancelled,
            Some(_) => DownloadPageAttemptOutcome::Failed,
        };
        inner
            .repository
            .pipeline_page_attempt_finish(&DownloadPageAttemptResult {
                attempt,
                outcome,
                bytes_received: diagnostic.bytes_received,
                http_status: diagnostic.http_status,
                content_type: diagnostic.content_type.clone(),
                error_code: diagnostic.error_code.map(|code| code.as_str().to_owned()),
                error_message: diagnostic.detail.clone(),
                retryable: diagnostic.retryable,
            })?;
    }
    Ok(())
}

fn stable_source_failure(error: &SourceContractError) -> (&'static str, &'static str) {
    match error.code {
        SourceErrorCode::Cancelled => ("REQUEST_CANCELLED", "The source request was cancelled"),
        SourceErrorCode::Validation => (
            "SOURCE_VALIDATION",
            "The source request did not pass validation",
        ),
        SourceErrorCode::NotFound => ("SOURCE_NOT_FOUND", "A required source page was not found"),
        SourceErrorCode::Protocol => (
            "SOURCE_PROTOCOL",
            "The source response did not match the supported protocol",
        ),
        SourceErrorCode::InvalidData => (
            "SOURCE_INVALID_DATA",
            "The source returned metadata that could not be read safely",
        ),
        SourceErrorCode::RateLimited => (
            "SOURCE_RATE_LIMITED",
            "The source is rate limiting page downloads",
        ),
        SourceErrorCode::TemporarilyUnavailable => (
            "SOURCE_TEMPORARILY_UNAVAILABLE",
            "The source is temporarily unavailable",
        ),
        SourceErrorCode::Timeout => (
            "SOURCE_TIMEOUT",
            "The source did not return the page in time",
        ),
        SourceErrorCode::Unauthorized => (
            "SOURCE_UNAUTHORIZED",
            "The source rejected the page request",
        ),
        SourceErrorCode::Transport => (
            "NETWORK_OFFLINE",
            "A connection to the source could not be established",
        ),
        SourceErrorCode::ImageCandidatesExhausted => (
            "IMAGE_CANDIDATES_EXHAUSTED",
            "All supported page image candidates were exhausted",
        ),
        SourceErrorCode::ImageResponseInvalid => (
            "IMAGE_RESPONSE_INVALID",
            "The source returned a response that is not a supported image",
        ),
        SourceErrorCode::ImageDecodeFailed => (
            "IMAGE_DECODE_FAILED",
            "The downloaded page could not be decoded safely",
        ),
        SourceErrorCode::ImageFormatUnsupported => (
            "IMAGE_FORMAT_UNSUPPORTED",
            "The downloaded page format is not supported safely",
        ),
    }
}

fn now_unix_ms() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis().to_string())
        .unwrap_or_else(|_| "0".to_owned())
}

fn unpoison<T>(result: std::sync::LockResult<MutexGuard<'_, T>>) -> MutexGuard<'_, T> {
    result.unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use crate::application::download_pipeline::DownloadPipelineRepository;
    use std::{
        io::Cursor,
        sync::{mpsc, Mutex},
        time::{Duration, Instant},
    };

    use image::{DynamicImage, ImageFormat, Rgba, RgbaImage};
    use tempfile::tempdir;

    use super::*;
    use crate::{
        application::{
            ApplicationService, AutomationRepository, DownloadGallerySnapshot, DownloadPagePayload,
            DownloadSourceImageFormat, DownloadSourcePage,
        },
        domain::{
            DownloadListRequest, DownloadOverlapDecisionAction, DownloadOverlapDecisionRequest,
            DownloadOverlapPairDecision, DownloadOverlapRelation, DownloadOverlapReviewState,
            DownloadReviewKind, Gallery, GalleryId, GalleryMetadata, SettingsPatch,
            SourcePageNumber,
        },
        infrastructure::{FilesystemArtifactStore, SqliteRepository},
    };

    fn strict_automatic_review() -> DownloadOverlapReview {
        let page_pairs = (1..=20)
            .map(|page| crate::domain::DownloadOverlapPagePair {
                incoming_source_page: page,
                existing_source_page: page,
                exact_sha256: true,
                d_hash_distance: 0,
                p_hash_distance: 0,
                detail_hash_distance: 0,
                edge_similarity: 1.0,
                visual_similarity: 1.0,
                low_information: false,
            })
            .collect();
        DownloadOverlapReview {
            review_id: "strict-review".to_owned(),
            entry_id: "incoming-entry".to_owned(),
            incoming: crate::domain::DownloadOverlapGalleryRef {
                entry_id: "incoming-entry".to_owned(),
                gallery_id: GalleryId::new(200).unwrap(),
                title: "Incoming B".to_owned(),
                language: None,
                artists: vec!["artist".to_owned()],
                page_count: 25,
            },
            revision: 4,
            state: DownloadOverlapReviewState::Pending,
            profile_version: 1,
            policy_version: 1,
            incoming_fingerprint: "b".repeat(64),
            candidates: vec![crate::domain::DownloadOverlapCandidate {
                color_pending: false, color_incoming: None, color_pages: vec![],
                trusted_match: false,
                edition_choice: None,
                personal_scene: false,
                personal_category: None,
                readability_sample: vec![],
                ai_pairs: Vec::new(),
                ai_finding: None,
                candidate_id: "strict-candidate".to_owned(),
                existing: crate::domain::DownloadOverlapGalleryRef {
                    entry_id: "existing-entry".to_owned(),
                    gallery_id: GalleryId::new(100).unwrap(),
                    title: "Existing A".to_owned(),
                    language: None,
                    artists: vec!["artist".to_owned()],
                    page_count: 20,
                },
                existing_fingerprint: "a".repeat(64),
                relation: DownloadOverlapRelation::IncomingContainsExisting,
                confidence: 0.99,
                matched_pages: 20,
                exact_pages: 20,
                visual_pages: 0,
                existing_coverage: 1.0,
                incoming_coverage: 0.8,
                existing_unique_pages: 0,
                incoming_unique_pages: 5,
                longest_aligned_run: 20,
                rank: 1,
                decision: None,
                page_pairs,
            }],
            decisions: Vec::new(),
            created_at: "2026-08-31T00:00:00Z".to_owned(),
            updated_at: "2026-08-31T00:00:00Z".to_owned(),
            resolved_at: None,
        }
    }

    fn strict_automatic_request() -> DownloadOverlapDecisionRequest {
        DownloadOverlapDecisionRequest {
            review_id: "strict-review".to_owned(),
            expected_revision: 4,
            action: DownloadOverlapDecisionAction::RemoveExistingContinue,
            candidate_id: Some("strict-candidate".to_owned()),
            actor: DownloadOverlapDecisionActor::Automation,
            reason_code: Some("balanced_overlap_v5".to_owned()),
            rule_version: Some(5),
            feature_snapshot_json: Some(
                serde_json::json!({
                    "rule": "balanced_overlap_v5",
                    "ruleVersion": 5,
                    "reviewId": "strict-review",
                    "reviewRevision": 4,
                    "candidateId": "strict-candidate"
                })
                .to_string(),
            ),
        }
    }

    fn strict_complete_containment_review() -> DownloadOverlapReview {
        let mut review = strict_automatic_review();
        review.incoming.title = "Collected Edition [Censored]".to_owned();
        review.incoming.page_count = 20;
        let candidate = &mut review.candidates[0];
        candidate.existing.title = "Chapter [Decensored]".to_owned();
        candidate.existing.page_count = 12;
        candidate.confidence = 0.8646;
        candidate.matched_pages = 12;
        candidate.exact_pages = 4;
        candidate.visual_pages = 8;
        candidate.existing_coverage = 1.0;
        candidate.incoming_coverage = 0.6;
        candidate.existing_unique_pages = 0;
        candidate.incoming_unique_pages = 8;
        candidate.longest_aligned_run = 4;
        candidate.page_pairs.truncate(12);
        for (index, pair) in candidate.page_pairs.iter_mut().enumerate() {
            pair.exact_sha256 = index < 4;
        }
        review
    }

    #[test]
    fn near_equivalent_with_one_middle_insertion_is_complete_in_both_directions() {
        let mut review = strict_automatic_review();
        review.incoming.page_count = 48;
        let c = &mut review.candidates[0];
        c.existing.page_count = 49;
        c.relation = DownloadOverlapRelation::NearEquivalent;
        c.confidence = 0.9551;
        c.matched_pages = 48;
        c.exact_pages = 4;
        c.visual_pages = 44;
        c.existing_coverage = 48.0 / 49.0;
        c.incoming_coverage = 1.0;
        c.existing_unique_pages = 1;
        c.incoming_unique_pages = 0;
        c.longest_aligned_run = 27;
        c.page_pairs = (1..=48)
            .map(|page| crate::domain::DownloadOverlapPagePair {
                incoming_source_page: page,
                existing_source_page: if page <= 21 { page } else { page + 1 },
                exact_sha256: page <= 4,
                ..c.page_pairs[0].clone()
            })
            .collect();
        let mut request = strict_automatic_request();
        request.action = DownloadOverlapDecisionAction::RemoveIncoming;
        validate_strict_overlap_automatic_decision(&review, &request).unwrap();
        assert!(manual_overlap_candidate_ids(&review).is_empty());
        let mut invalid = review.clone();
        invalid.candidates[0].page_pairs[21].existing_source_page = 21;
        assert!(validate_strict_overlap_automatic_decision(&invalid, &request).is_err());
        invalid.candidates[0].page_pairs[21].existing_source_page = 50;
        assert!(validate_strict_overlap_automatic_decision(&invalid, &request).is_err());
        invalid = review.clone();
        invalid.candidates[0].existing_coverage = 0.949;
        assert!(validate_strict_overlap_automatic_decision(&invalid, &request).is_err());
        invalid = review.clone();
        invalid.candidates[0].relation = DownloadOverlapRelation::TranslationEdition;
        assert!(validate_strict_overlap_automatic_decision(&invalid, &request).is_err());
        assert_eq!(manual_overlap_candidate_ids(&invalid), vec!["strict-candidate"]);
        invalid.incoming.language = Some(crate::domain::Language::Korean);
        invalid.candidates[0].existing.language = Some(crate::domain::Language::Japanese);
        assert!(validate_strict_overlap_automatic_decision(&invalid, &request).is_err());
        invalid.candidates[0].existing.language = invalid.incoming.language;
        validate_strict_overlap_automatic_decision(&invalid, &request).unwrap();
        assert!(manual_overlap_candidate_ids(&invalid).is_empty());
        invalid.candidates[0].existing.artists.clear();
        assert!(validate_strict_overlap_automatic_decision(&invalid, &request).is_err());
        let c = &mut review.candidates[0];
        std::mem::swap(&mut c.existing.page_count, &mut review.incoming.page_count);
        std::mem::swap(&mut c.existing_coverage, &mut c.incoming_coverage);
        std::mem::swap(&mut c.existing_unique_pages, &mut c.incoming_unique_pages);
        for p in &mut c.page_pairs {
            std::mem::swap(&mut p.existing_source_page, &mut p.incoming_source_page);
        }
        validate_strict_overlap_automatic_decision(&review, &strict_automatic_request()).unwrap();
        assert!(manual_overlap_candidate_ids(&review).is_empty());
    }

    #[test]
    fn strict_overlap_automation_is_rechecked_in_the_supervisor() {
        let review = strict_automatic_review();
        let mut request = strict_automatic_request();
        normalize_overlap_decision_audit(&mut request).expect("valid audit snapshot");
        validate_strict_overlap_automatic_decision(&review, &request)
            .expect("strict containment should be eligible");

        let mut near_equivalent = review.clone();
        near_equivalent.candidates[0].relation = DownloadOverlapRelation::NearEquivalent;
        near_equivalent.candidates[0].incoming_coverage = 0.95;
        near_equivalent.candidates[0].existing_coverage = 1.0;
        validate_strict_overlap_automatic_decision(&near_equivalent, &request)
            .expect("near-equivalent larger incoming should be eligible");

        let mut equal_unknown = near_equivalent.clone();
        equal_unknown.incoming.page_count = 20;
        equal_unknown.candidates[0].incoming_coverage = 1.0;
        assert!(validate_strict_overlap_automatic_decision(&equal_unknown, &request).is_err());
        let mut keep_existing = request.clone();
        keep_existing.action = DownloadOverlapDecisionAction::RemoveIncoming;
        validate_strict_overlap_automatic_decision(&equal_unknown, &keep_existing)
            .expect("equal unknown editions should keep the stable existing artifact");

        let mut uncensored_incoming = equal_unknown.clone();
        uncensored_incoming.incoming.title = "Edition [ＵＮＣＥＮＳＯＲＥＤ]".to_owned();
        uncensored_incoming.candidates[0].existing.title = "Edition [Censored]".to_owned();
        validate_strict_overlap_automatic_decision(&uncensored_incoming, &request)
            .expect("the NFKC-normalized uncensored marker should take priority");

        let mut weak_evidence = review.clone();
        weak_evidence.candidates[0].confidence = 0.849;
        assert!(validate_strict_overlap_automatic_decision(&weak_evidence, &request).is_err());

        let mut complete_page_gap = review.clone();
        complete_page_gap.incoming.page_count = 26;
        validate_strict_overlap_automatic_decision(&complete_page_gap, &request)
            .expect("complete containment is stronger than the old five-page gap guard");

        let mut incomplete_page_gap = complete_page_gap;
        incomplete_page_gap.candidates[0].existing_coverage = 0.99;
        assert!(
            validate_strict_overlap_automatic_decision(&incomplete_page_gap, &request).is_err()
        );

        let mut mismatched_snapshot = strict_automatic_request();
        mismatched_snapshot.feature_snapshot_json = Some(
            serde_json::json!({
                "rule": "balanced_overlap_v5",
                "ruleVersion": 5,
                "reviewId": "strict-review",
                "reviewRevision": 3,
                "candidateId": "strict-candidate"
            })
            .to_string(),
        );
        assert!(normalize_overlap_decision_audit(&mut mismatched_snapshot).is_err());
    }

    #[test]
    fn strict_overlap_automation_accepts_observed_complete_containment_boundary() {
        let review = strict_complete_containment_review();
        assert!(
            validate_strict_overlap_automatic_decision(&review, &strict_automatic_request())
                .is_err()
        );
        assert!(crate::infrastructure::automatic_uncensored_merge_source(
            &review.incoming,
            &review.candidates[0]
        )
        .is_some());
    }

    #[test]
    fn strict_overlap_automation_removes_a_small_uncensored_incoming_from_an_existing_compilation()
    {
        let mut review = strict_complete_containment_review();
        review.incoming.title = "Chapter [Decensored]".to_owned();
        review.incoming.page_count = 12;
        let candidate = &mut review.candidates[0];
        candidate.relation = DownloadOverlapRelation::ExistingContainsIncoming;
        candidate.existing.title = "Collected Edition [Censored]".to_owned();
        candidate.existing.page_count = 20;
        candidate.existing_coverage = 0.6;
        candidate.incoming_coverage = 1.0;
        candidate.existing_unique_pages = 8;
        candidate.incoming_unique_pages = 0;
        let mut request = strict_automatic_request();
        request.action = DownloadOverlapDecisionAction::RemoveIncoming;

        assert!(validate_strict_overlap_automatic_decision(&review, &request).is_err());
        assert!(crate::infrastructure::automatic_uncensored_merge_source(
            &review.incoming,
            &review.candidates[0]
        )
        .is_some());
    }

    #[test]
    fn strict_overlap_automation_rejects_complete_containment_unique_pages_or_nonmonotonic_pairs() {
        let mut unique_page = strict_complete_containment_review();
        unique_page.candidates[0].existing_unique_pages = 1;
        assert!(validate_strict_overlap_automatic_decision(
            &unique_page,
            &strict_automatic_request()
        )
        .is_err());

        let mut nonmonotonic = strict_complete_containment_review();
        let repeated_existing_page = nonmonotonic.candidates[0].page_pairs[3].existing_source_page;
        nonmonotonic.candidates[0].page_pairs[4].existing_source_page = repeated_existing_page;
        assert!(validate_strict_overlap_automatic_decision(
            &nonmonotonic,
            &strict_automatic_request()
        )
        .is_err());
    }

    #[test]
    fn strict_overlap_automation_accepts_observed_short_and_split_run_containment_cases() {
        let mut fanbox = strict_automatic_review();
        fanbox.incoming.gallery_id = GalleryId::new(1_585_943).unwrap();
        fanbox.incoming.page_count = 67;
        let candidate = &mut fanbox.candidates[0];
        candidate.existing.gallery_id = GalleryId::new(1_779_804).unwrap();
        candidate.existing.page_count = 4;
        candidate.confidence = 0.856_351_720_588_666_3;
        candidate.matched_pages = 4;
        candidate.exact_pages = 0;
        candidate.visual_pages = 4;
        candidate.existing_coverage = 1.0;
        candidate.incoming_coverage = 4.0 / 67.0;
        candidate.existing_unique_pages = 0;
        candidate.incoming_unique_pages = 63;
        candidate.longest_aligned_run = 4;
        candidate.page_pairs.truncate(4);
        for pair in &mut candidate.page_pairs {
            pair.exact_sha256 = false;
            pair.low_information = false;
        }
        validate_strict_overlap_automatic_decision(&fanbox, &strict_automatic_request())
            .expect("1585943 completely contains the four-page existing work");

        let mut split_run = strict_automatic_review();
        split_run.incoming.gallery_id = GalleryId::new(1_890_795).unwrap();
        split_run.incoming.page_count = 7;
        let candidate = &mut split_run.candidates[0];
        candidate.relation = DownloadOverlapRelation::ExistingContainsIncoming;
        candidate.existing.gallery_id = GalleryId::new(1_900_461).unwrap();
        candidate.existing.page_count = 23;
        candidate.confidence = 0.906_378_709_711_646_4;
        candidate.matched_pages = 7;
        candidate.exact_pages = 0;
        candidate.visual_pages = 7;
        candidate.existing_coverage = 7.0 / 23.0;
        candidate.incoming_coverage = 1.0;
        candidate.existing_unique_pages = 16;
        candidate.incoming_unique_pages = 0;
        candidate.longest_aligned_run = 2;
        candidate.page_pairs.truncate(7);
        for pair in &mut candidate.page_pairs {
            pair.exact_sha256 = false;
            pair.low_information = false;
        }
        let mut remove_incoming = strict_automatic_request();
        remove_incoming.action = DownloadOverlapDecisionAction::RemoveIncoming;
        validate_strict_overlap_automatic_decision(&split_run, &remove_incoming)
            .expect("1890795 is completely contained despite its split aligned run");

        let mut marker_conflict = strict_automatic_review();
        marker_conflict.incoming.gallery_id = GalleryId::new(1_860_999).unwrap();
        marker_conflict.incoming.title = "Nightingale [Censored]".to_owned();
        marker_conflict.incoming.page_count = 9;
        let candidate = &mut marker_conflict.candidates[0];
        candidate.existing.gallery_id = GalleryId::new(3_809_665).unwrap();
        candidate.existing.title = "Nightingale [Decensored]".to_owned();
        candidate.existing.page_count = 5;
        candidate.confidence = 0.939_895_495_061_802_4;
        candidate.matched_pages = 5;
        candidate.exact_pages = 1;
        candidate.visual_pages = 4;
        candidate.existing_coverage = 1.0;
        candidate.incoming_coverage = 5.0 / 9.0;
        candidate.existing_unique_pages = 0;
        candidate.incoming_unique_pages = 4;
        candidate.longest_aligned_run = 5;
        candidate.page_pairs.truncate(5);
        for (index, pair) in candidate.page_pairs.iter_mut().enumerate() {
            pair.exact_sha256 = index == 0;
            pair.low_information = false;
        }
        assert!(validate_strict_overlap_automatic_decision(
            &marker_conflict,
            &strict_automatic_request()
        )
        .is_err());
        assert!(crate::infrastructure::automatic_uncensored_merge_source(
            &marker_conflict.incoming,
            &marker_conflict.candidates[0]
        )
        .is_some());
    }

    #[test]
    fn strict_overlap_automation_preserves_a_witness_before_removing_other_candidates() {
        let mut all_incoming = strict_complete_containment_review();
        all_incoming.candidates[0].existing.title = "Chapter".into();
        let mut second = all_incoming.candidates[0].clone();
        second.candidate_id = "strict-candidate-2".to_owned();
        second.existing.entry_id = "existing-entry-2".to_owned();
        second.existing.gallery_id = GalleryId::new(101).unwrap();
        second.existing_fingerprint = "c".repeat(64);
        second.rank = 2;
        all_incoming.candidates.push(second);
        validate_strict_overlap_automatic_decision(&all_incoming, &strict_automatic_request())
            .expect("every pending candidate has the same safe incoming winner");

        all_incoming.candidates[1].relation = DownloadOverlapRelation::PartialOverlap;
        validate_strict_overlap_automatic_decision(&all_incoming, &strict_automatic_request())
            .expect("an unrelated partial candidate must not block a proven removal");

        let mixed = &mut all_incoming.candidates[1];
        mixed.relation = DownloadOverlapRelation::ExistingContainsIncoming;
        mixed.existing.page_count = 40;
        mixed.existing_coverage = 0.5;
        mixed.incoming_coverage = 1.0;
        mixed.existing_unique_pages = 20;
        mixed.incoming_unique_pages = 0;
        mixed.confidence = 0.99;
        mixed.matched_pages = 20;
        mixed.exact_pages = 20;
        mixed.visual_pages = 0;
        mixed.longest_aligned_run = 20;
        mixed.page_pairs = (1..=20)
            .map(|page| crate::domain::DownloadOverlapPagePair {
                incoming_source_page: page,
                existing_source_page: page,
                exact_sha256: true,
                d_hash_distance: 0,
                p_hash_distance: 0,
                detail_hash_distance: 0,
                edge_similarity: 1.0,
                visual_similarity: 1.0,
                low_information: false,
            })
            .collect();
        assert!(validate_strict_overlap_automatic_decision(
            &all_incoming,
            &strict_automatic_request()
        )
        .is_err());
        let mut preserve_witness = strict_automatic_request();
        preserve_witness.action = DownloadOverlapDecisionAction::RemoveIncoming;
        preserve_witness.candidate_id = Some("strict-candidate-2".to_owned());
        validate_strict_overlap_automatic_decision(&all_incoming, &preserve_witness)
            .expect("a direct preservation witness remains sufficient with multiple candidates");
    }

    #[test]
    fn strict_overlap_automation_accepts_exact_duplicate_with_an_unrelated_partial_candidate() {
        let mut review = strict_automatic_review();
        review.incoming.gallery_id = GalleryId::new(3_103_029).unwrap();
        review.incoming.page_count = 13;
        let exact = &mut review.candidates[0];
        exact.existing.gallery_id = GalleryId::new(3_103_020).unwrap();
        exact.existing.page_count = 13;
        exact.relation = DownloadOverlapRelation::NearEquivalent;
        exact.confidence = 1.0;
        exact.matched_pages = 13;
        exact.exact_pages = 13;
        exact.existing_coverage = 1.0;
        exact.incoming_coverage = 1.0;
        exact.incoming_unique_pages = 0;
        exact.longest_aligned_run = 13;
        exact.page_pairs.truncate(13);
        let mut partial = exact.clone();
        partial.candidate_id = "partial-3208280".to_owned();
        partial.existing.gallery_id = GalleryId::new(3_208_280).unwrap();
        partial.existing.entry_id = "partial-entry".to_owned();
        partial.existing.page_count = 7;
        partial.relation = DownloadOverlapRelation::PartialOverlap;
        partial.confidence = 0.657_202_269_999_189_1;
        partial.matched_pages = 6;
        partial.existing_coverage = 6.0 / 7.0;
        partial.incoming_coverage = 6.0 / 13.0;
        review.candidates.push(partial);
        let mut request = strict_automatic_request();
        request.action = DownloadOverlapDecisionAction::RemoveIncoming;
        validate_strict_overlap_automatic_decision(&review, &request)
            .expect("the 13-page exact duplicate supplies a direct surviving witness");
        review.candidates[0].existing.entry_id = review.incoming.entry_id.clone();
        assert!(validate_strict_overlap_automatic_decision(&review, &request).is_err());
    }

    struct FakeDownloadSource {
        pages: u32,
        block_page: Option<u32>,
        fail_page: Option<u32>,
        unavailable: bool,
        gallery_revision: u64,
        calls: Mutex<Vec<u32>>,
    }

    impl FakeDownloadSource {
        fn new(pages: u32, block_page: Option<u32>) -> Self {
            Self {
                pages,
                block_page,
                fail_page: None,
                unavailable: false,
                gallery_revision: 1,
                calls: Mutex::new(Vec::new()),
            }
        }

        fn with_gallery_revision(mut self, gallery_revision: u64) -> Self {
            self.gallery_revision = gallery_revision;
            self
        }

        fn calls(&self) -> Vec<u32> {
            unpoison(self.calls.lock()).clone()
        }
    }

    impl DownloadSourcePort for FakeDownloadSource {
        fn gallery_snapshot(
            &self,
            gallery_id: GalleryId,
            _cancellation: &CancellationToken,
        ) -> Result<DownloadGallerySnapshot, SourceContractError> {
            if self.unavailable {
                return Err(SourceContractError::invalid_data(
                    "galleryinfo.id",
                    "remote ID was replaced",
                ));
            }
            let metadata = GalleryMetadata::new(
                "Synthetic download fixture",
                Some("fixture artist".into()),
                Some("fixture group".into()),
                self.pages,
            )
            .unwrap();
            let pages = (1..=self.pages)
                .map(|number| DownloadSourcePage {
                    source_page_number: SourcePageNumber::new(number).unwrap(),
                    source_revision: format!("fixture-page-v1:{number}"),
                })
                .collect();
            Ok(DownloadGallerySnapshot {
                gallery: Gallery::new(gallery_id, self.gallery_revision, metadata),
                source_revision: format!("fixture-gallery:{:016x}", self.gallery_revision),
                pages,
            })
        }

        fn download_page(
            &self,
            _gallery_id: GalleryId,
            source_page_number: SourcePageNumber,
            cancellation: &CancellationToken,
        ) -> Result<DownloadPagePayload, SourceContractError> {
            unpoison(self.calls.lock()).push(source_page_number.get());
            if self.unavailable {
                return Err(SourceContractError::invalid_data(
                    "galleryinfo.id",
                    "remote ID was replaced",
                ));
            }
            if self.fail_page == Some(source_page_number.get()) {
                return Err(SourceContractError::image_decode_failed(
                    "synthetic page failure",
                ));
            }
            if self.block_page == Some(source_page_number.get()) {
                while !cancellation.is_cancelled() {
                    thread::sleep(Duration::from_millis(5));
                }
                return Err(SourceContractError::cancelled());
            }
            let color = u8::try_from(source_page_number.get()).unwrap_or(u8::MAX);
            let image =
                DynamicImage::ImageRgba8(RgbaImage::from_pixel(2, 2, Rgba([color, 20, 30, 255])));
            let mut bytes = Cursor::new(Vec::new());
            image.write_to(&mut bytes, ImageFormat::Png).unwrap();
            Ok(DownloadPagePayload {
                source_page_number,
                bytes: bytes.into_inner(),
                source_revision: format!("fixture-page-v1:{}", source_page_number.get()),
                source_format: DownloadSourceImageFormat::Png,
                width: 2,
                height: 2,
                candidate_index: 0,
                candidate_diagnostics: Vec::new(),
                decoded_sha256: None,
            })
        }
    }

    struct ReplacementSource {
        fixture: FakeDownloadSource,
        proof: crate::source::hitomi::GalleryReplacementProof,
        page_ids: Mutex<Vec<i64>>,
        release: AtomicBool,
    }

    impl ReplacementSource {
        fn new() -> Self {
            use crate::source::hitomi::{parse_galleryinfo_script, verify_gallery_replacement};
            let metadata = parse_galleryinfo_script(&format!(
                r#"var galleryinfo={{"id":20,"title":"Replacement worker fixture","files":[{{"name":"1.png","hash":"{}"}},{{"name":"2.png","hash":"{}"}}]}};"#,
                "a".repeat(64), "b".repeat(64),
            )).unwrap();
            Self {
                fixture: FakeDownloadSource::new(2, None),
                proof: verify_gallery_replacement(10, &metadata, 20, &metadata).unwrap(),
                page_ids: Mutex::new(Vec::new()),
                release: AtomicBool::new(true),
            }
        }
    }

    impl DownloadSourcePort for ReplacementSource {
        fn resolve_gallery(
            &self,
            id: GalleryId,
            cancellation: &CancellationToken,
        ) -> Result<super::super::DownloadGalleryResolution, SourceContractError> {
            if id.get() == 10 {
                Ok(super::super::DownloadGalleryResolution::Replacement(
                    self.proof.clone(),
                ))
            } else {
                self.gallery_snapshot(id, cancellation)
                    .map(super::super::DownloadGalleryResolution::Exact)
            }
        }

        fn gallery_snapshot(
            &self,
            id: GalleryId,
            cancellation: &CancellationToken,
        ) -> Result<DownloadGallerySnapshot, SourceContractError> {
            assert_eq!(
                id.get(),
                20,
                "obsolete ID must never reach the ordinary snapshot path"
            );
            let mut snapshot = self.fixture.gallery_snapshot(id, cancellation)?;
            snapshot.source_revision = self.proof.canonical_revision().into();
            for (page, revision) in snapshot.pages.iter_mut().zip(self.proof.page_revisions()) {
                page.source_revision = revision.clone();
            }
            Ok(snapshot)
        }

        fn download_page(
            &self,
            id: GalleryId,
            number: SourcePageNumber,
            cancellation: &CancellationToken,
        ) -> Result<DownloadPagePayload, SourceContractError> {
            unpoison(self.page_ids.lock()).push(id.get());
            while !self.release.load(Ordering::Acquire) {
                if cancellation.is_cancelled() {
                    return Err(SourceContractError::cancelled());
                }
                thread::sleep(Duration::from_millis(5));
            }
            let mut page = self.fixture.download_page(id, number, cancellation)?;
            page.source_revision = self.proof.page_revisions()[number.get() as usize - 1].clone();
            Ok(page)
        }
    }

    #[test]
    fn replacement_worker_creates_one_canonical_artifact_and_never_downloads_old_id() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(ReplacementSource::new());
        let (supervisor, events) = launch(&repository, source.clone());
        let old = service
            .download_queue_add(vec![10], "old-request".into())
            .unwrap();
        let old_id = old.jobs[0].entry_id.clone();
        supervisor.enqueue_all(old.jobs).unwrap();
        let linked = wait_for_state(&service, &old_id, JobState::Cancelled, 0.0);
        assert_eq!(linked.linked_gallery_id, Some(20));
        let target = service
            .download_entries_list(DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap()
            .entries
            .into_iter()
            .find(|entry| entry.gallery_id.get() == 20)
            .unwrap();
        wait_for_state(
            &service,
            target.entry_id.as_str(),
            JobState::Completed,
            100.0,
        );
        supervisor.shutdown_and_wait();
        assert_eq!(*unpoison(source.page_ids.lock()), vec![20, 20]);
        assert!(repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(old_id.clone()).unwrap())
            .unwrap()
            .is_none());
        let bundle = repository
            .pipeline_artifact_bundle(&target.entry_id)
            .unwrap()
            .unwrap();
        assert_eq!(bundle.artifact.state, DownloadArtifactState::Complete);
        let manifest: ArtifactManifest = serde_json::from_reader(
            std::fs::File::open(
                temporary
                    .path()
                    .join("downloads")
                    .join(bundle.artifact.manifest_relative_path.unwrap().as_str()),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(manifest.pages.len(), 2);
        let emitted: Vec<_> = events.try_iter().collect();
        assert!(
            !emitted.iter().any(|event| event.download.entry_id == old_id
                && event.download.state == JobState::Completed)
        );
        assert_eq!(
            emitted
                .iter()
                .filter(|event| event.download.linked_gallery_id == Some(20))
                .count(),
            1
        );
        assert!(service
            .download_queue_add(vec![20], "canonical-again".into())
            .unwrap()
            .jobs
            .is_empty());
    }

    #[test]
    fn replacement_worker_retains_an_active_target_without_cancellation_or_second_receiver() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(ReplacementSource::new());
        source.release.store(false, Ordering::Release);
        let (send, _receive) = mpsc::channel();
        let supervisor = DownloadSupervisor::new(
            repository.clone(),
            repository.clone(),
            source.clone(),
            Arc::new(FilesystemArtifactStore::new()),
            send,
            2,
        )
        .unwrap();
        let target = service
            .download_queue_add(vec![20], "canonical-first".into())
            .unwrap();
        let target_id = target.jobs[0].entry_id.clone();
        supervisor.enqueue_all(target.jobs).unwrap();
        let before = wait_for_state(&service, &target_id, JobState::Downloading, 0.0);
        let old = service
            .download_queue_add(vec![10], "old-after".into())
            .unwrap();
        let old_id = old.jobs[0].entry_id.clone();
        supervisor.enqueue_all(old.jobs).unwrap();
        let linked = wait_for_state(&service, &old_id, JobState::Cancelled, 0.0);
        let during = wait_for_state(&service, &target_id, JobState::Downloading, 0.0);
        source.release.store(true, Ordering::Release);
        wait_for_state(&service, &target_id, JobState::Completed, 100.0);
        supervisor.shutdown_and_wait();
        assert_eq!(linked.linked_gallery_id, Some(20));
        assert_eq!(
            (before.revision, before.attempt),
            (during.revision, during.attempt)
        );
        assert_eq!(*unpoison(source.page_ids.lock()), vec![20, 20]);
    }

    fn configured_repository(
        directory: &std::path::Path,
    ) -> (Arc<SqliteRepository>, ApplicationService) {
        let repository = Arc::new(SqliteRepository::open(directory.join("state.sqlite3")).unwrap());
        let service = ApplicationService::new(repository.clone())
            .with_download_repository(repository.clone());
        let settings = service.settings_get().unwrap();
        service
            .settings_update(
                SettingsPatch {
                    download_root: Some(directory.join("downloads").to_string_lossy().into_owned()),
                    ..SettingsPatch::default()
                },
                settings.revision,
            )
            .unwrap();
        (repository, service)
    }

    fn launch(
        repository: &Arc<SqliteRepository>,
        source: Arc<dyn DownloadSourcePort>,
    ) -> (DownloadSupervisor, mpsc::Receiver<DownloadJobProjection>) {
        let (events, receiver) = mpsc::channel();
        let pipeline_repository: Arc<dyn DownloadOverlapRepository> = repository.clone();
        let settings_repository: Arc<dyn StateRepository> = repository.clone();
        let store: Arc<dyn ArtifactStore> = Arc::new(FilesystemArtifactStore::new());
        (
            DownloadSupervisor::new(
                pipeline_repository,
                settings_repository,
                source,
                store,
                events,
                1,
            )
            .unwrap(),
            receiver,
        )
    }

    fn wait_for_state(
        service: &ApplicationService,
        entry_id: &str,
        expected: JobState,
        minimum_progress: f64,
    ) -> crate::domain::DownloadEntry {
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            let page = service
                .download_entries_list(DownloadListRequest {
                    state: None,
                    query: None,
                    page: 1,
                    page_size: 20,
                })
                .unwrap();
            if let Some(entry) = page.entries.into_iter().find(|entry| {
                entry.entry_id.as_str() == entry_id
                    && entry.state == expected
                    && entry.progress.unwrap_or_default() >= minimum_progress
            }) {
                return entry;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("download {entry_id} did not reach {expected}");
    }

    fn wait_for_stored_state(database_path: &std::path::Path, entry_id: &str, expected: JobState) {
        let deadline = Instant::now() + Duration::from_secs(10);
        let expected = expected.to_string();
        while Instant::now() < deadline {
            let stored = rusqlite::Connection::open(database_path)
                .and_then(|connection| {
                    connection.query_row(
                        "SELECT state FROM download_entries WHERE entry_id = ?1",
                        [entry_id],
                        |row| row.get::<_, String>(0),
                    )
                })
                .ok();
            if stored.as_deref() == Some(expected.as_str()) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("stored download {entry_id} did not reach {expected}");
    }

    #[test]
    fn gallery_workers_follow_the_http_limit_up_to_eight() {
        for (http_limit, expected_workers) in [(0, 1), (1, 1), (2, 2), (5, 5), (8, 8), (30, 8)] {
            assert_eq!(
                DownloadSupervisor::worker_count_for_http_limit(http_limit),
                expected_workers,
            );
        }
    }

    #[test]
    fn network_workers_can_reach_eight_while_additional_jobs_stay_queued() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(FakeDownloadSource::new(1, Some(1)));
        let (events, _receiver) = mpsc::channel();
        let supervisor = DownloadSupervisor::new(
            repository.clone(),
            repository.clone(),
            source.clone(),
            Arc::new(FilesystemArtifactStore::new()),
            events,
            8,
        )
        .unwrap();
        assert_eq!(
            unpoison(supervisor.inner.workers.lock()).len(),
            8 + 8 + FINALIZATION_WORKERS
        );
        let queued = service
            .download_queue_add(
                vec![101, 102, 103, 104, 105, 106, 107, 108, 109],
                "network-worker-budget".into(),
            )
            .unwrap();
        supervisor.enqueue_all(queued.jobs).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while source.calls().len() < 8 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let active_source_calls = source.calls().len();
        // Release the blocking fixture workers before asserting so a failure
        // cannot leave detached test threads waiting indefinitely.
        supervisor.shutdown_and_wait();
        assert_eq!(active_source_calls, 8);
        assert_eq!(source.calls().len(), 8);
    }

    #[test]
    fn one_gallery_downloads_later_pages_while_its_first_page_is_waiting() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(FakeDownloadSource::new(3, Some(1)));
        let (events, _receiver) = mpsc::channel();
        let supervisor = DownloadSupervisor::new(
            repository.clone(),
            repository.clone(),
            source.clone(),
            Arc::new(FilesystemArtifactStore::new()),
            events,
            2,
        )
        .unwrap();
        let queued = service
            .download_queue_add(vec![101], "parallel-pages".into())
            .unwrap();
        let entry = queued.jobs[0].entry_id.clone();
        supervisor.enqueue_all(queued.jobs).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while source.calls().len() < 3 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let calls = source.calls();
        supervisor.shutdown_and_wait();
        assert!(calls.contains(&1) && calls.contains(&2) && calls.contains(&3));
        let bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(entry).unwrap())
            .unwrap()
            .unwrap();
        assert!(bundle
            .pages
            .iter()
            .any(|p| p.page_id.source_page_number.get() == 2
                && p.state == PageArtifactState::Present));
    }

    #[test]
    fn artist_finalization_wait_does_not_occupy_the_network_worker_and_cancels_cleanly() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(FakeDownloadSource::new(1, None));
        let (supervisor, _events) = launch(&repository, source.clone());
        let artist_lock = Arc::new(Mutex::new(()));
        unpoison(supervisor.inner.finalization_locks.lock())
            .insert("fixture artist".into(), artist_lock.clone());
        let guard = artist_lock.lock().unwrap();
        let queued = service
            .download_queue_add(vec![101, 102], "separate-finalization".into())
            .unwrap();
        let entries = queued
            .jobs
            .iter()
            .map(|job| job.entry_id.clone())
            .collect::<Vec<_>>();
        supervisor.enqueue_all(queued.jobs).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while source.calls().len() < 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let calls = source.calls().len();
        while supervisor.postprocessing_snapshot().len() < 2 && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(5));
        }
        let waiting = supervisor.postprocessing_snapshot();
        // Shutdown must not wait for the unrelated artist lock to be released.
        supervisor.shutdown_and_wait();
        drop(guard);
        assert_eq!(calls, 2);
        assert_eq!(waiting.len(), 2);
        assert!(waiting.values().all(|phase| phase == "waiting"));
        assert!(supervisor.postprocessing_snapshot().is_empty());
        for entry in entries {
            let bundle = repository
                .pipeline_artifact_bundle(&DownloadEntryId::new(entry).unwrap())
                .unwrap()
                .unwrap();
            assert_ne!(bundle.artifact.state, DownloadArtifactState::Complete);
        }
        assert_eq!(service.download_recover_interrupted().unwrap(), 2);
        let (resumed, _events) = launch(&repository, Arc::new(FakeDownloadSource::new(1, None)));
        assert_eq!(resumed.resume_interrupted().unwrap(), 2);
        resumed.shutdown_and_wait();
    }

    #[test]
    fn parallel_page_failure_drains_siblings_and_preserves_the_original_failure() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let mut fixture = FakeDownloadSource::new(2, Some(1));
        fixture.fail_page = Some(2);
        let source = Arc::new(fixture);
        let (events, _receiver) = mpsc::channel();
        let supervisor = DownloadSupervisor::new(
            repository.clone(),
            repository.clone(),
            source.clone(),
            Arc::new(FilesystemArtifactStore::new()),
            events,
            2,
        )
        .unwrap();
        let queued = service
            .download_queue_add(vec![101], "parallel-failure".into())
            .unwrap();
        let entry = queued.jobs[0].entry_id.clone();
        supervisor.enqueue_all(queued.jobs).unwrap();
        let failed = wait_for_state(&service, &entry, JobState::Failed, 0.0);
        supervisor.shutdown_and_wait();
        assert_eq!(failed.error_code.as_deref(), Some("IMAGE_DECODE_FAILED"));
        assert!(unpoison(supervisor.inner.cancellations.lock()).is_empty());
        assert!(unpoison(supervisor.inner.queue.lock()).known.is_empty());
        // The blocked sibling has returned before the job becomes retryable.
        let bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(entry).unwrap())
            .unwrap()
            .unwrap();
        assert!(bundle
            .pages
            .iter()
            .all(|p| p.state != PageArtifactState::Present));
    }

    #[test]
    fn next_attempt_waits_for_cancelled_artifact_owner_to_finish() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(FakeDownloadSource::new(1, None));
        let (supervisor, _events) = launch(&repository, source.clone());
        let queued = service
            .download_queue_add(vec![101], "retry-owner-fence".into())
            .unwrap();
        let descriptor = queued.jobs[0].clone();
        let mut previous = descriptor.clone();
        previous.worker_attempt = 0;
        let cancellation = CancellationToken::new();
        assert!(workers::claim_job(
            &supervisor.inner,
            &previous,
            &cancellation
        ));
        cancellation.cancel();
        supervisor.enqueue_all(queued.jobs).unwrap();
        thread::sleep(Duration::from_millis(75));
        let premature_calls = source.calls();
        workers::finish_job(&supervisor.inner, &previous);
        wait_for_state(&service, &descriptor.entry_id, JobState::Completed, 100.0);
        supervisor.shutdown_and_wait();
        assert!(premature_calls.is_empty());
        assert_eq!(source.calls(), vec![1]);
    }

    #[test]
    fn shutdown_releases_a_coordinator_waiting_for_the_previous_attempt() {
        let temporary = tempdir().unwrap();
        let (repository, service) = configured_repository(temporary.path());
        let source = Arc::new(FakeDownloadSource::new(1, None));
        let (supervisor, _events) = launch(&repository, source.clone());
        let queued = service
            .download_queue_add(vec![101], "retry-owner-shutdown".into())
            .unwrap();
        let mut previous = queued.jobs[0].clone();
        previous.worker_attempt = 0;
        assert!(workers::claim_job(
            &supervisor.inner,
            &previous,
            &CancellationToken::new()
        ));
        supervisor.enqueue_all(queued.jobs).unwrap();
        supervisor.shutdown_and_wait();
        assert!(source.calls().is_empty());
        workers::finish_job(&supervisor.inner, &previous);
    }

    #[test]
    fn source_failures_are_redacted_and_stable() {
        let error = SourceContractError::image_response_invalid(
            "https://private.invalid/image?token=secret returned HTML",
        );
        let (code, message) = stable_source_failure(&error);
        assert_eq!(code, "IMAGE_RESPONSE_INVALID");
        assert!(!message.contains("private"));
        assert!(!message.contains("secret"));
    }

    #[test]
    fn candidate_stage_failure_is_skipped_after_eligibility_recheck_rejects_snapshot() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let queued = service
            .download_queue_add(vec![41], "overlap-race-recheck".into())
            .unwrap();
        let descriptor = queued.jobs.into_iter().next().unwrap();
        let incoming_entry_id = DownloadEntryId::new(descriptor.entry_id.clone()).unwrap();
        let candidate = crate::domain::DownloadOverlapCandidateIdentity {
            entry_id: DownloadEntryId::new("candidate-removed-after-snapshot").unwrap(),
            gallery_id: GalleryId::new(42).unwrap(),
            artists: vec!["fixture artist".into()],
        };
        let (supervisor, _events) = launch(&repository, Arc::new(FakeDownloadSource::new(1, None)));

        handle_overlap_candidate_stage_failure(
            &supervisor.inner,
            &descriptor,
            &incoming_entry_id,
            "verify_candidate_files",
            &candidate,
            RepositoryError::Corrupt("candidate changed concurrently".into()).into(),
        )
        .expect("an ineligible stale candidate is skipped");

        supervisor.shutdown_and_wait();
    }

    #[test]
    fn retryability_is_persisted_for_job_attempt_and_list_projection() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let queued = service
            .download_queue_add(vec![41], "retryability-persistence".into())
            .unwrap();
        let descriptor = queued.jobs.into_iter().next().unwrap();
        repository.pipeline_begin(&descriptor).unwrap();
        repository
            .pipeline_fail(&descriptor, "NETWORK_OFFLINE", "Source unavailable", true)
            .unwrap();

        let entries = service
            .download_entries_list(crate::domain::DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert_eq!(entries.entries[0].error_retryable, Some(true));
        let stored: i64 = rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .query_row(
                "SELECT error_retryable FROM download_attempts WHERE job_id = ?1 AND attempt = ?2",
                rusqlite::params![descriptor.job_id, descriptor.worker_attempt],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(stored, 1);
    }

    #[test]
    fn real_pipeline_writes_verified_webp_manifest_before_completed() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(2, None));
        let (supervisor, _events) = launch(&repository, source.clone());
        let queued = service
            .download_queue_add(vec![42], "pipeline-complete".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        let pending_error = supervisor.artifact_folder_path(&entry_id).unwrap_err();
        assert!(matches!(
            pending_error,
            ApplicationError::DownloadPipeline(DownloadPipelineError {
                code: DownloadPipelineErrorCode::ArtifactMissing,
                ..
            })
        ));
        supervisor.enqueue_all(queued.jobs).unwrap();

        let completed = wait_for_state(&service, &entry_id, JobState::Completed, 100.0);
        assert_eq!(completed.attempt, Some(1));
        supervisor.shutdown_and_wait();

        let diagnostics = rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .query_row(
                r#"
                    SELECT COUNT(*), MIN(candidate_format), SUM(retryable),
                           SUM(CASE WHEN finished_at IS NOT NULL THEN 1 ELSE 0 END)
                    FROM download_page_attempts
                "#,
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(diagnostics, (2, "png".into(), 0, 2));

        let bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(entry_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        let artifact_directory = supervisor.artifact_folder_path(&entry_id).unwrap();
        assert_eq!(
            artifact_directory,
            root.join("downloads")
                .join(bundle.artifact.relative_directory.as_str())
                .canonicalize()
                .unwrap()
        );
        assert_eq!(bundle.artifact.state, DownloadArtifactState::Complete);
        assert_eq!(bundle.pages.len(), 2);
        assert!(bundle.pages.iter().all(|page| {
            page.state == PageArtifactState::Present
                && page.sha256.is_some()
                && page.storage_format == Some(ArtifactStorageFormat::Webp)
        }));
        let manifest_path = root.join("downloads").join(
            bundle
                .artifact
                .manifest_relative_path
                .as_ref()
                .unwrap()
                .as_str(),
        );
        let manifest: ArtifactManifest =
            serde_json::from_reader(std::fs::File::open(manifest_path).unwrap()).unwrap();
        assert_eq!(manifest.schema_version, ARTIFACT_MANIFEST_SCHEMA_VERSION);
        assert_eq!(manifest.pages.len(), 2);
        let first_page = FilesystemArtifactStore::new()
            .first_verified_page_path(&root.join("downloads"), &bundle)
            .unwrap();
        assert_eq!(
            first_page.file_name().and_then(|name| name.to_str()),
            Some("0001.webp")
        );
        assert_eq!(source.calls(), vec![1, 2]);
        let part_files = std::fs::read_dir(
            root.join("downloads")
                .join(bundle.artifact.relative_directory.as_str()),
        )
        .unwrap()
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy().ends_with(".part"))
        .count();
        assert_eq!(part_files, 0);
    }

    #[test]
    fn overlap_download_check_modes_skip_hashes_and_only_signal_new_ai_reviews() {
        use crate::domain::DownloadCheckMode;
        let temp = tempdir().unwrap();
        let (repository, service) = configured_repository(temp.path());
        let (supervisor, _events) = launch(&repository, Arc::new(FakeDownloadSource::new(8, None)));

        let set_mode = |mode| {
            service.settings_update(SettingsPatch {
                download_check_mode: Some(mode),
                ..SettingsPatch::default()
            }, service.settings_get().unwrap().revision).unwrap();
            assert_eq!(service.settings_get().unwrap().download_check_mode, mode);
        };
        let download = |gallery, state| {
            let batch = service.download_queue_add(vec![gallery], format!("mode-{gallery}")).unwrap();
            supervisor.enqueue_all(batch.jobs).unwrap();
            wait_for_state(&service, batch.entries[0].entry_id.as_str(), state, 100.0)
        };
        assert_eq!(service.settings_get().unwrap().download_check_mode, DownloadCheckMode::Local);
        set_mode(DownloadCheckMode::DownloadOnly);
        let (updates, covers) = mpsc::channel();
        let previews = crate::application::GalleryPreviewService::new(
            repository.clone(), repository.clone(), repository.clone(),
            Arc::new(FilesystemArtifactStore::new()), updates,
        ).unwrap();
        supervisor.set_completion_handler(Arc::new(move |id| previews.enqueue(id)));
        for id in [581, 582] {
            download(id, JobState::Completed);
            let cover = covers.recv_timeout(std::time::Duration::from_secs(5)).unwrap().preview.unwrap();
            assert_eq!(cover.gallery_id.get(), id);
            assert_eq!(cover.source_page, Some(1));
            assert_eq!(cover.algorithm_version, 0);
        }
        let db = rusqlite::Connection::open(temp.path().join("state.sqlite3")).unwrap();
        for table in ["duplicate_page_hashes", "download_overlap_reviews"] {
            assert_eq!(db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        }
        set_mode(DownloadCheckMode::Local);
        download(583, JobState::ReviewRequired);
        set_mode(DownloadCheckMode::LocalAi);
        let paused = download(584, JobState::ReviewRequired);
        let pending = || db.query_row("SELECT COUNT(*), MIN(review_id) FROM hitomi_ai_pending", [],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<String>>(1)?))).unwrap();
        assert_eq!(pending(), (1, paused.review_id));
        set_mode(DownloadCheckMode::Local);
        set_mode(DownloadCheckMode::LocalAi);
        assert_eq!(pending(), (0, None));
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn overlap_display_api_preserves_review_and_rejects_stale_or_missing_evidence() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(8, None));
        let (supervisor, _events) = launch(&repository, source.clone());
        let first = service.download_queue_add(vec![581], "display-existing".into()).unwrap();
        supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(&service, first.entries[0].entry_id.as_str(), JobState::Completed, 100.0);
        let incoming = service.download_queue_add(vec![582], "display-incoming".into()).unwrap();
        let entry_id = incoming.entries[0].entry_id.to_string();
        supervisor.enqueue_all(incoming.jobs).unwrap();
        let paused = wait_for_state(&service, &entry_id, JobState::ReviewRequired, 100.0);
        let review_id = paused.review_id.unwrap();
        let review = repository.overlap_review_get(&review_id).unwrap().unwrap();
        let request = crate::domain::DownloadOverlapDisplayMatchRequest {
            review_id: review_id.clone(), expected_revision: review.revision,
            candidate_id: review.candidates[0].candidate_id.clone(),
        };
        let calls = source.calls();
        let result = supervisor.overlap_display_matches(request.clone()).unwrap();
        assert_eq!(result.revision, review.revision);
        assert!(result.additional_pairs.is_empty());
        assert_eq!(repository.overlap_review_get(&review_id).unwrap().unwrap(), review);
        assert_eq!(source.calls(), calls);
        let stale = crate::domain::DownloadOverlapDisplayMatchRequest {
            expected_revision: review.revision + 1, ..request.clone()
        };
        assert!(matches!(supervisor.overlap_display_matches(stale), Err(ApplicationError::RevisionConflict { .. })));
        let connection = rusqlite::Connection::open(root.join("state.sqlite3")).unwrap();
        let original: String = connection.query_row(
            "SELECT artifact_sha256 FROM duplicate_page_hashes WHERE entry_id=?1 AND source_page_number=1",
            [&entry_id], |row| row.get(0)).unwrap();
        connection.execute(
            "UPDATE duplicate_page_hashes SET artifact_sha256=?1 WHERE entry_id=?2 AND source_page_number=1",
            rusqlite::params!["0".repeat(64), entry_id]).unwrap();
        assert!(supervisor.overlap_display_matches(request.clone()).is_err());
        connection.execute(
            "UPDATE duplicate_page_hashes SET artifact_sha256=?1 WHERE entry_id=?2 AND source_page_number=1",
            rusqlite::params![original, entry_id]).unwrap();
        assert!(supervisor.overlap_display_matches(request.clone()).is_ok());
        // Only this disposable fixture is changed: a cached artifact fingerprint mismatch must fail closed.
        let bad = connection.execute(
            "UPDATE download_overlap_reviews SET incoming_fingerprint=?1 WHERE review_id=?2",
            rusqlite::params!["f".repeat(64), review_id]).unwrap();
        assert_eq!(bad, 1);
        assert!(supervisor.overlap_display_matches(request).is_err());
        assert_eq!(source.calls(), calls);
        supervisor.shutdown_and_wait();
    }


    #[test]
    fn strong_same_artist_overlap_pauses_before_manifest_and_resumes_without_redownload() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(8, None));
        let (supervisor, events) = launch(&repository, source.clone());

        let first = service
            .download_queue_add(vec![501], "overlap-existing".into())
            .unwrap();
        supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(
            &service,
            first.entries[0].entry_id.as_str(),
            JobState::Completed,
            100.0,
        );

        let removed = rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .execute(
                "DELETE FROM owned_gallery_artists WHERE gallery_id = ?1",
                [501_i64],
            )
            .unwrap();
        assert_eq!(
            removed, 1,
            "fixture must reproduce a legacy primary-artist-only artifact"
        );

        let incoming = service
            .download_queue_add(vec![502], "overlap-incoming".into())
            .unwrap();
        let incoming_id = incoming.entries[0].entry_id.to_string();
        supervisor.enqueue_all(incoming.jobs).unwrap();
        let paused = wait_for_state(&service, &incoming_id, JobState::ReviewRequired, 100.0);
        assert_eq!(
            paused.review_kind,
            Some(DownloadReviewKind::GalleryDuplicate)
        );
        let review_id = paused.review_id.expect("review id");
        let review_event = events
            .try_iter()
            .find(|projection| {
                projection.download.entry_id == incoming_id
                    && projection.download.state == JobState::ReviewRequired
            })
            .expect("review-required event");
        assert_eq!(
            review_event.download.review_kind,
            Some(DownloadReviewKind::GalleryDuplicate)
        );
        assert_eq!(
            review_event.download.review_id.as_deref(),
            Some(review_id.as_str())
        );
        let review = supervisor
            .overlap_review_get(&review_id)
            .unwrap()
            .expect("stored overlap review");
        assert_eq!(review.state, DownloadOverlapReviewState::Pending);
        assert_eq!(review.candidates.len(), 1);
        assert_eq!(
            review.candidates[0].relation,
            DownloadOverlapRelation::NearEquivalent
        );

        let paused_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(incoming_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            paused_bundle.artifact.state,
            DownloadArtifactState::Incomplete
        );
        let reserved_manifest = paused_bundle
            .artifact
            .manifest_relative_path
            .as_ref()
            .expect("manifest destination is reserved before completion");
        assert!(!root
            .join("downloads")
            .join(reserved_manifest.as_str())
            .exists());
        // Simulate an external change. A normal approval must never reopen
        // the pages or restart comparison with other albums.
        let page_path = root.join("downloads").join(paused_bundle.pages[0].relative_path.as_str());
        let held_page = page_path.with_extension("offline");
        std::fs::rename(&page_path, &held_page).unwrap();
        let calls_before_decision = source.calls();

        let candidate_id = review.candidates[0].candidate_id.clone();
        let decided = supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id,
                expected_revision: review.revision,
                action: DownloadOverlapDecisionAction::KeepBothContinue,
                candidate_id: Some(candidate_id),
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        assert!(decided.resumed);
        assert!(!decided.cancelled);
        assert_eq!(decided.review.state, DownloadOverlapReviewState::Resolved);
        let state = wait_for_state(&service, &incoming_id, JobState::Completed, 100.0);
        assert_eq!(state.attempt, paused.attempt);
        std::fs::rename(&held_page, &page_path).unwrap();
        assert_eq!(source.calls(), calls_before_decision);
        let completed_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(incoming_id).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(
            completed_bundle.artifact.state,
            DownloadArtifactState::Complete
        );
        assert!(completed_bundle.artifact.manifest_relative_path.is_some());

        let approved = service
            .download_queue_add(vec![503], "overlap-approved-pair".into())
            .unwrap();
        let approved_id = approved.entries[0].entry_id.to_string();
        supervisor.enqueue_all(approved.jobs).unwrap();
        let approved_entry = wait_for_state(&service, &approved_id, JobState::Completed, 100.0);
        assert_eq!(approved_entry.review_kind, None);
        assert_eq!(approved_entry.review_id, None);
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn removing_incoming_overlap_keeps_audit_row_but_omits_it_from_downloads() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let database_path = root.join("state.sqlite3");
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(8, None));
        let (supervisor, _events) = launch(&repository, source);

        let existing = service
            .download_queue_add(vec![551], "overlap-remove-incoming-existing".into())
            .unwrap();
        let existing_id = existing.entries[0].entry_id.to_string();
        supervisor.enqueue_all(existing.jobs).unwrap();
        wait_for_state(&service, &existing_id, JobState::Completed, 100.0);

        let incoming = service
            .download_queue_add(vec![552], "overlap-remove-incoming".into())
            .unwrap();
        let incoming_id = incoming.entries[0].entry_id.to_string();
        supervisor.enqueue_all(incoming.jobs).unwrap();
        let paused = wait_for_state(&service, &incoming_id, JobState::ReviewRequired, 100.0);
        let review_id = paused.review_id.expect("overlap review id");
        let review = supervisor
            .overlap_review_get(&review_id)
            .unwrap()
            .expect("overlap review");

        let decided = supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id,
                expected_revision: review.revision,
                action: DownloadOverlapDecisionAction::RemoveIncoming,
                candidate_id: None,
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        assert!(decided.cancelled);
        assert!(!decided.resumed);
        wait_for_stored_state(&database_path, &incoming_id, JobState::Cancelled);

        let visible = service
            .download_entries_list(DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert!(visible
            .entries
            .iter()
            .any(|entry| entry.entry_id.as_str() == existing_id));
        assert!(!visible
            .entries
            .iter()
            .any(|entry| entry.entry_id.as_str() == incoming_id));
        assert_eq!(visible.total_items, 1);

        let cancelled = service
            .download_entries_list(DownloadListRequest {
                state: Some(JobState::Cancelled),
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert!(cancelled.entries.is_empty());
        assert_eq!(cancelled.total_items, 0);
        let exclusions = repository
            .exploration_exclusions_list()
            .expect("list overlap removal exclusions");
        assert!(exclusions.iter().any(|exclusion| {
            exclusion.gallery_id.get() == 552
                && exclusion.reasons.iter().any(|reason| {
                    reason.kind == crate::domain::ExplorationExclusionKind::DuplicateHidden
                })
        }));
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn removing_existing_overlap_candidate_quarantines_it_and_resumes_incoming() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(8, None));
        let (supervisor, _events) = launch(&repository, source);

        let existing = service
            .download_queue_add(vec![601], "overlap-remove-existing".into())
            .unwrap();
        let existing_id = existing.entries[0].entry_id.to_string();
        supervisor.enqueue_all(existing.jobs).unwrap();
        wait_for_state(&service, &existing_id, JobState::Completed, 100.0);
        let existing_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(existing_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        let existing_relative_directory = existing_bundle.artifact.relative_directory.clone();

        let incoming = service
            .download_queue_add(vec![602], "overlap-replace-existing".into())
            .unwrap();
        let incoming_id = incoming.entries[0].entry_id.to_string();
        supervisor.enqueue_all(incoming.jobs).unwrap();
        let paused = wait_for_state(&service, &incoming_id, JobState::ReviewRequired, 100.0);
        let review_id = paused.review_id.expect("overlap review id");
        let review = supervisor
            .overlap_review_get(&review_id)
            .unwrap()
            .expect("overlap review");
        let candidate_id = review.candidates[0].candidate_id.clone();

        let decided = supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id,
                expected_revision: review.revision,
                action: DownloadOverlapDecisionAction::RemoveExistingContinue,
                candidate_id: Some(candidate_id),
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        assert!(decided.resumed);
        assert!(!decided.cancelled);
        assert_eq!(
            decided.review.candidates[0].decision,
            Some(DownloadOverlapPairDecision::ExistingRemoved)
        );
        wait_for_stored_state(
            &root.join("state.sqlite3"),
            &existing_id,
            JobState::Quarantined,
        );
        wait_for_state(&service, &incoming_id, JobState::Completed, 100.0);
        assert!(!root
            .join("downloads")
            .join(existing_relative_directory.as_str())
            .exists());
        assert!(root.join("downloads/.atsumi-quarantine").is_dir());

        let restored = supervisor
            .restore_entries(vec![existing_id.clone()])
            .unwrap();
        assert_eq!(restored[0].state, JobState::Completed);
        assert!(root
            .join("downloads")
            .join(existing_relative_directory.as_str())
            .join("manifest.json")
            .is_file());
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn removing_a_chained_staging_candidate_cancels_only_its_own_review() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(8, None));
        let (supervisor, events) = launch(&repository, source);

        let first = service
            .download_queue_add(vec![701], "overlap-chain-first".into())
            .unwrap();
        let first_id = first.entries[0].entry_id.to_string();
        supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);

        let second = service
            .download_queue_add(vec![702], "overlap-chain-second".into())
            .unwrap();
        let second_id = second.entries[0].entry_id.to_string();
        supervisor.enqueue_all(second.jobs).unwrap();
        let second_paused = wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        let second_review_id = second_paused.review_id.expect("second overlap review id");
        let second_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(second_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        let second_directory = root
            .join("downloads")
            .join(second_bundle.artifact.relative_directory.as_str());
        assert_eq!(
            second_bundle.artifact.state,
            DownloadArtifactState::Incomplete
        );
        assert!(second_directory.is_dir());

        let third = service
            .download_queue_add(vec![703], "overlap-chain-third".into())
            .unwrap();
        let third_id = third.entries[0].entry_id.to_string();
        supervisor.enqueue_all(third.jobs).unwrap();
        let third_paused = wait_for_state(&service, &third_id, JobState::ReviewRequired, 100.0);
        let third_review_id = third_paused.review_id.expect("third overlap review id");
        let third_review = supervisor
            .overlap_review_get(&third_review_id)
            .unwrap()
            .expect("third overlap review");
        assert_eq!(third_review.candidates.len(), 2);
        let staged_candidate = third_review
            .candidates
            .iter()
            .find(|candidate| candidate.existing.entry_id == second_id)
            .expect("second staging must be a chained candidate");

        let decided = supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id: third_review_id.clone(),
                expected_revision: third_review.revision,
                action: DownloadOverlapDecisionAction::RemoveExistingContinue,
                candidate_id: Some(staged_candidate.candidate_id.clone()),
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        assert!(
            !decided.resumed,
            "the completed first candidate remains pending"
        );
        assert!(
            !decided.cancelled,
            "the current incoming review remains active"
        );
        wait_for_stored_state(&root.join("state.sqlite3"), &second_id, JobState::Cancelled);
        let visible_after_removal = service
            .download_entries_list(DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert!(!visible_after_removal
            .entries
            .iter()
            .any(|entry| entry.entry_id.as_str() == second_id));
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);
        assert!(
            second_directory.is_dir(),
            "verified staging files are preserved"
        );
        assert_eq!(
            repository
                .pipeline_artifact_bundle(&DownloadEntryId::new(second_id.clone()).unwrap())
                .unwrap()
                .unwrap()
                .artifact
                .state,
            DownloadArtifactState::Incomplete
        );
        assert_eq!(
            supervisor
                .overlap_review_get(&second_review_id)
                .unwrap()
                .expect("cancelled chained review")
                .state,
            DownloadOverlapReviewState::Cancelled
        );
        assert!(events.try_iter().any(|projection| {
            projection.download.entry_id == second_id
                && projection.download.state == JobState::Cancelled
        }));

        let current = supervisor
            .overlap_review_get(&third_review_id)
            .unwrap()
            .expect("current overlap review");
        assert_eq!(current.state, DownloadOverlapReviewState::Pending);
        assert_eq!(
            current
                .candidates
                .iter()
                .find(|candidate| candidate.existing.entry_id == second_id)
                .and_then(|candidate| candidate.decision),
            Some(DownloadOverlapPairDecision::ExistingRemoved)
        );
        let remaining = current
            .candidates
            .iter()
            .find(|candidate| candidate.decision.is_none())
            .expect("completed first candidate remains");
        let finished = supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id: third_review_id,
                expected_revision: current.revision,
                action: DownloadOverlapDecisionAction::KeepBothContinue,
                candidate_id: Some(remaining.candidate_id.clone()),
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        assert!(finished.resumed);
        wait_for_state(&service, &third_id, JobState::Completed, 100.0);
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);
        wait_for_stored_state(&root.join("state.sqlite3"), &second_id, JobState::Cancelled);
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn removing_cancelled_candidate_is_idempotent_after_its_files_move() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let (supervisor, _) = launch(&repository, Arc::new(FakeDownloadSource::new(8, None)));
        let mut ids = Vec::new();
        let mut reviews = Vec::new();
        for gallery_id in [951, 952, 953] {
            let queued = service
                .download_queue_add(vec![gallery_id], format!("terminal-{gallery_id}"))
                .unwrap();
            let entry_id = queued.entries[0].entry_id.to_string();
            supervisor.enqueue_all(queued.jobs).unwrap();
            let state = if gallery_id == 951 {
                JobState::Completed
            } else {
                JobState::ReviewRequired
            };
            let entry = wait_for_state(&service, &entry_id, state, 100.0);
            if let Some(review_id) = entry.review_id {
                reviews.push(supervisor.overlap_review_get(&review_id).unwrap().unwrap());
            }
            ids.push(entry_id);
        }
        let incoming = &reviews[1];
        let selected = incoming
            .candidates
            .iter()
            .find(|candidate| candidate.existing.entry_id == ids[1])
            .unwrap();
        supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id: reviews[0].review_id.clone(),
                expected_revision: reviews[0].revision,
                action: DownloadOverlapDecisionAction::RemoveIncoming,
                candidate_id: None,
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        let removed_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(ids[1].clone()).unwrap())
            .unwrap()
            .unwrap();
        let removed_directory = root
            .join("downloads")
            .join(removed_bundle.artifact.relative_directory.as_str());
        std::fs::rename(&removed_directory, root.join("removed-staging")).unwrap();
        let unrelated_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(ids[0].clone()).unwrap())
            .unwrap()
            .unwrap();
        let unrelated_directory = root
            .join("downloads")
            .join(unrelated_bundle.artifact.relative_directory.as_str());
        std::fs::rename(&unrelated_directory, root.join("unrelated-unavailable")).unwrap();

        let result = supervisor.overlap_decision_apply(DownloadOverlapDecisionRequest {
            review_id: incoming.review_id.clone(), expected_revision: incoming.revision,
            action: DownloadOverlapDecisionAction::RemoveExistingContinue,
            candidate_id: Some(selected.candidate_id.clone()), actor: Default::default(),
            reason_code: None, rule_version: None, feature_snapshot_json: None,
        }).expect("the terminal selected album needs no files and unrelated candidates need no verification");
        assert!(!result.resumed);
        assert_eq!(result.review.state, DownloadOverlapReviewState::Pending);
        assert_eq!(
            result
                .review
                .candidates
                .iter()
                .find(|candidate| candidate.candidate_id == selected.candidate_id)
                .unwrap()
                .decision,
            Some(DownloadOverlapPairDecision::ExistingRemoved)
        );
        assert!(
            !removed_directory.exists(),
            "verification must not recreate a removed album directory"
        );
        assert!(!unrelated_directory.exists());
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn automatic_removal_rejects_a_preservation_witness_removed_elsewhere() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let (supervisor, _) = launch(&repository, Arc::new(FakeDownloadSource::new(8, None)));
        let first = service
            .download_queue_add(vec![961], "witness-first".into())
            .unwrap();
        let first_id = first.entries[0].entry_id.to_string();
        supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);
        let second = service
            .download_queue_add(vec![962], "witness-second".into())
            .unwrap();
        let second_id = second.entries[0].entry_id.to_string();
        supervisor.enqueue_all(second.jobs).unwrap();
        let paused = wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        let mut review = supervisor
            .overlap_review_get(&paused.review_id.unwrap())
            .unwrap()
            .unwrap();
        for pair in &mut review.candidates[0].page_pairs {
            pair.low_information = false;
        }
        rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .execute(
                "UPDATE download_overlap_page_pairs SET low_information=0 WHERE candidate_id=?1",
                [&review.candidates[0].candidate_id],
            )
            .unwrap();
        let candidate = &review.candidates[0];
        let request = DownloadOverlapDecisionRequest {
            review_id: review.review_id.clone(),
            expected_revision: review.revision,
            action: DownloadOverlapDecisionAction::RemoveIncoming,
            candidate_id: Some(candidate.candidate_id.clone()),
            actor: DownloadOverlapDecisionActor::Automation,
            reason_code: Some("balanced_overlap_v5".into()),
            rule_version: Some(5),
            feature_snapshot_json: Some(
                serde_json::json!({
                    "rule":"balanced_overlap_v5", "ruleVersion":5, "reviewId":review.review_id,
                    "reviewRevision":review.revision, "candidateId":candidate.candidate_id,
                })
                .to_string(),
            ),
        };
        validate_strict_overlap_automatic_decision(&review, &request).unwrap();
        supervisor
            .quarantine_entries(vec![first_id], "another review removed the witness".into())
            .unwrap();
        assert!(supervisor.overlap_decision_apply(request.clone()).is_err());
        assert!(
            repository
                .overlap_decision_apply(
                    &request,
                    &review.incoming_fingerprint,
                    &[(
                        candidate.candidate_id.clone(),
                        candidate.existing_fingerprint.clone()
                    )],
                    None,
                )
                .is_err(),
            "the transaction must recheck witness availability after filesystem verification"
        );
        wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        let surviving = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(second_id).unwrap())
            .unwrap()
            .unwrap();
        assert!(root
            .join("downloads")
            .join(surviving.artifact.relative_directory.as_str())
            .is_dir());
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn manual_containment_batch_checks_the_confirmed_keeper_and_its_current_files() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let (first_supervisor, _) = launch(&repository, Arc::new(FakeDownloadSource::new(8, None)));
        let first = service
            .download_queue_add(vec![981], "batch-witness-first".into())
            .unwrap();
        let first_id = first.entries[0].entry_id.to_string();
        first_supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);
        first_supervisor.shutdown_and_wait();
        let (supervisor, _) = launch(&repository, Arc::new(FakeDownloadSource::new(4, None)));
        let second = service
            .download_queue_add(vec![982], "batch-witness-second".into())
            .unwrap();
        let second_id = second.entries[0].entry_id.to_string();
        supervisor.enqueue_all(second.jobs).unwrap();
        let paused = wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        let mut review = supervisor
            .overlap_review_get(&paused.review_id.unwrap())
            .unwrap()
            .unwrap();
        for pair in &mut review.candidates[0].page_pairs {
            pair.low_information = false;
        }
        rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .execute(
                "UPDATE download_overlap_page_pairs SET low_information=0 WHERE candidate_id=?1",
                [&review.candidates[0].candidate_id],
            )
            .unwrap();
        let candidate = &review.candidates[0];
        let mut request = DownloadOverlapDecisionRequest {
            review_id: review.review_id.clone(), expected_revision: review.revision,
            action: DownloadOverlapDecisionAction::RemoveIncoming,
            candidate_id: Some(candidate.candidate_id.clone()), actor: DownloadOverlapDecisionActor::Human,
            reason_code: Some("manual_containment_batch_v1".into()), rule_version: Some(1),
            feature_snapshot_json: Some(serde_json::json!({
                "rule":"manual_containment_batch_v1", "ruleVersion":1, "reviewId":review.review_id,
                "reviewRevision":review.revision, "candidateId":candidate.candidate_id,
                "keeperGalleryId":981, "excludedGalleryId":982,
            }).to_string()),
        };
        normalize_overlap_decision_audit(&mut request).unwrap();
        validate_manual_containment_batch(&review, &request).unwrap();
        supervisor
            .verify_overlap_review_fingerprints(&review, &request)
            .unwrap();
        let mut wrong_keeper = request.clone();
        let mut snapshot: serde_json::Value =
            serde_json::from_str(wrong_keeper.feature_snapshot_json.as_deref().unwrap()).unwrap();
        snapshot["keeperGalleryId"] = serde_json::json!(982);
        wrong_keeper.feature_snapshot_json = Some(snapshot.to_string());
        assert!(validate_manual_containment_batch(&review, &wrong_keeper).is_err());
        supervisor
            .quarantine_entries(
                vec![first_id],
                "the batch keeper was removed elsewhere".into(),
            )
            .unwrap();
        let error = supervisor
            .overlap_decision_apply(request.clone())
            .unwrap_err();
        assert!(
            error.to_string().contains("preservation witness"),
            "{error}"
        );
        assert!(repository
            .overlap_decision_apply(
                &request,
                &review.incoming_fingerprint,
                &[(
                    candidate.candidate_id.clone(),
                    candidate.existing_fingerprint.clone()
                )],
                None,
            )
            .is_err());
        wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn reviewing_only_removed_candidates_requeues_a_fresh_library_comparison() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let (supervisor, _) = launch(&repository, Arc::new(FakeDownloadSource::new(8, None)));
        let first = service
            .download_queue_add(vec![971], "reconcile-first".into())
            .unwrap();
        let first_id = first.entries[0].entry_id.to_string();
        supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);
        let bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(first_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        let original_directory = root
            .join("downloads")
            .join(bundle.artifact.relative_directory.as_str());
        let second = service
            .download_queue_add(vec![972], "reconcile-second".into())
            .unwrap();
        let second_id = second.entries[0].entry_id.to_string();
        supervisor.enqueue_all(second.jobs).unwrap();
        let paused = wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        let review_id = paused.review_id.unwrap();
        let before = supervisor.overlap_review_get(&review_id).unwrap().unwrap();
        supervisor
            .quarantine_entries(vec![first_id], "removed by another review".into())
            .unwrap();
        let reconciled = supervisor.overlap_review_get(&review_id).unwrap().unwrap();
        assert_eq!(reconciled.state, DownloadOverlapReviewState::Resolved);
        assert!(reconciled.revision > before.revision);
        assert!(reconciled
            .candidates
            .iter()
            .all(|candidate| candidate.decision
                == Some(DownloadOverlapPairDecision::ExistingRemoved)));
        wait_for_state(&service, &second_id, JobState::Completed, 100.0);
        assert!(!original_directory.exists());
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn removing_failed_candidate_ignores_another_candidate_already_quarantined_elsewhere() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let database_path = root.join("state.sqlite3");
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(8, None));
        let (supervisor, _events) = launch(&repository, source);

        let first = service
            .download_queue_add(vec![801], "overlap-stale-first".into())
            .unwrap();
        let first_id = first.entries[0].entry_id.to_string();
        supervisor.enqueue_all(first.jobs).unwrap();
        wait_for_state(&service, &first_id, JobState::Completed, 100.0);

        let second = service
            .download_queue_add(vec![802], "overlap-stale-second".into())
            .unwrap();
        let second_id = second.entries[0].entry_id.to_string();
        supervisor.enqueue_all(second.jobs).unwrap();
        let second_paused = wait_for_state(&service, &second_id, JobState::ReviewRequired, 100.0);
        let second_review_id = second_paused.review_id.expect("second overlap review id");
        let second_bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(second_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        let second_directory = root
            .join("downloads")
            .join(second_bundle.artifact.relative_directory.as_str());

        let third = service
            .download_queue_add(vec![803], "overlap-stale-third".into())
            .unwrap();
        let third_id = third.entries[0].entry_id.to_string();
        supervisor.enqueue_all(third.jobs).unwrap();
        let third_paused = wait_for_state(&service, &third_id, JobState::ReviewRequired, 100.0);
        let third_review_id = third_paused.review_id.expect("third overlap review id");
        let third_review = supervisor
            .overlap_review_get(&third_review_id)
            .unwrap()
            .expect("third overlap review");
        assert_eq!(third_review.candidates.len(), 2);
        let failed_candidate = third_review
            .candidates
            .iter()
            .find(|candidate| candidate.existing.entry_id == second_id)
            .expect("second staging must be a candidate")
            .candidate_id
            .clone();

        supervisor
            .quarantine_entries(
                vec![first_id.clone()],
                "removed by an earlier overlap review".into(),
            )
            .unwrap();
        wait_for_state(&service, &first_id, JobState::Quarantined, 100.0);

        let connection = rusqlite::Connection::open(&database_path).unwrap();
        connection
            .execute(
                "UPDATE download_overlap_reviews SET revision=revision+1, state='resolved', resolved_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE review_id=?1",
                [&second_review_id],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE download_jobs SET revision=revision+1, state='failed', last_error_code='OVERLAP_CHECK_FAILED', last_error_message='fixture failure', finished_at=strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE entry_id=?1",
                [&second_id],
            )
            .unwrap();
        connection
            .execute(
                "UPDATE download_entries SET revision=revision+1, state='failed', review_kind=NULL, review_id=NULL WHERE entry_id=?1",
                [&second_id],
            )
            .unwrap();
        drop(connection);
        wait_for_state(&service, &second_id, JobState::Failed, 100.0);

        let decided = supervisor
            .overlap_decision_apply(DownloadOverlapDecisionRequest {
                review_id: third_review_id.clone(),
                expected_revision: third_review.revision,
                action: DownloadOverlapDecisionAction::RemoveExistingContinue,
                candidate_id: Some(failed_candidate),
                actor: Default::default(),
                reason_code: None,
                rule_version: None,
                feature_snapshot_json: None,
            })
            .unwrap();
        assert!(decided.resumed);
        assert!(!decided.cancelled);
        assert_eq!(decided.review.state, DownloadOverlapReviewState::Resolved);
        assert!(decided.review.candidates.iter().all(|candidate| {
            candidate.decision == Some(DownloadOverlapPairDecision::ExistingRemoved)
        }));
        wait_for_stored_state(&database_path, &second_id, JobState::Cancelled);
        wait_for_state(&service, &third_id, JobState::Completed, 100.0);
        wait_for_state(&service, &first_id, JobState::Quarantined, 100.0);
        assert!(
            second_directory.is_dir(),
            "failed staging files are preserved"
        );

        let visible = service
            .download_entries_list(DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert!(!visible
            .entries
            .iter()
            .any(|entry| entry.entry_id.as_str() == second_id));
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn unsigned_source_revision_never_overflows_sqlite_gallery_revision() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(1, None).with_gallery_revision(u64::MAX));
        let (supervisor, _events) = launch(&repository, source);
        let queued = service
            .download_queue_add(vec![4_113_714], "unsigned-source-revision".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        supervisor.enqueue_all(queued.jobs).unwrap();
        wait_for_state(&service, &entry_id, JobState::Completed, 100.0);
        supervisor.shutdown_and_wait();

        let stored: (i64, String) = rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .query_row(
                "SELECT revision, source_revision FROM galleries WHERE gallery_id=4113714",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(stored.0, 0);
        assert_eq!(stored.1, "fixture-gallery:ffffffffffffffff");
    }

    #[test]
    fn interrupted_pipeline_resumes_from_verified_page_checkpoint() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let blocking_source = Arc::new(FakeDownloadSource::new(2, Some(2)));
        let (first_supervisor, _events) = launch(&repository, blocking_source.clone());
        let queued = service
            .download_queue_add(vec![77], "pipeline-resume".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        first_supervisor.enqueue_all(queued.jobs).unwrap();
        wait_for_state(&service, &entry_id, JobState::Downloading, 50.0);
        first_supervisor.shutdown_and_wait();
        assert_eq!(blocking_source.calls(), vec![1, 2]);

        let entry_key = DownloadEntryId::new(entry_id.clone()).unwrap();
        let reserved_directory = repository
            .pipeline_artifact_bundle(&entry_key)
            .unwrap()
            .unwrap()
            .artifact
            .relative_directory;
        let settings = service.settings_get().unwrap();
        service
            .settings_update(
                SettingsPatch {
                    folder_name_template: Some("{id} renamed".into()),
                    ..SettingsPatch::default()
                },
                settings.revision,
            )
            .unwrap();

        assert_eq!(service.download_recover_interrupted().unwrap(), 1);
        let resumed_source = Arc::new(FakeDownloadSource::new(2, None));
        let (second_supervisor, _events) = launch(&repository, resumed_source.clone());
        let mut prepared = second_supervisor
            .recover_startup_state_without_resume()
            .expect("prepare startup recovery without starting work");
        assert_eq!(prepared.resumed_jobs, 0);
        assert_eq!(service.download_active_count().unwrap(), 0);
        second_supervisor
            .resume_after_reconcile(&mut prepared)
            .expect("commit interrupted download resume");
        assert_eq!(prepared.resumed_jobs, 1);
        let completed = wait_for_state(&service, &entry_id, JobState::Completed, 100.0);
        second_supervisor.shutdown_and_wait();

        assert_eq!(completed.attempt, Some(2));
        assert_eq!(resumed_source.calls(), vec![2]);
        let bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(entry_id).unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(bundle.artifact.relative_directory, reserved_directory);
        assert!(!root.join("downloads/77 renamed").exists());
        assert_eq!(bundle.pages.len(), 2);
        assert_eq!(bundle.pages[0].page_id.source_page_number.get(), 1);
        assert_eq!(bundle.pages[1].page_id.source_page_number.get(), 2);
    }

    fn received_download_fixture(
        repository: &Arc<SqliteRepository>,
        service: &ApplicationService,
    ) -> (DownloadJobDescriptor, ArtifactLayout) {
        let (supervisor, _events) = launch(repository, Arc::new(FakeDownloadSource::new(2, None)));
        let queued = service
            .download_queue_add(vec![77], "received-edition".into())
            .unwrap();
        let descriptor = queued.jobs[0].clone();
        let layout = run_download(
            &supervisor.inner,
            &descriptor,
            &CancellationToken::default(),
        )
        .unwrap_or_else(|error| panic!("could not seed received download: {error}"))
        .expect("exact source returns a layout");
        assert!(!layout
            .root
            .join(layout.manifest_relative_path.as_str())
            .exists());
        repository
            .pipeline_fail(
                &descriptor,
                "TEST_INTERRUPTION",
                "Received before finalization",
                true,
            )
            .unwrap();
        supervisor.shutdown_and_wait();
        (descriptor, layout)
    }

    #[test]
    fn received_retry_finishes_pinned_edition_without_remote_metadata() {
        let temp = tempdir().unwrap();
        let (repository, service) = configured_repository(temp.path());
        let (descriptor, layout) = received_download_fixture(&repository, &service);
        let settings = service.settings_get().unwrap();
        service
            .settings_update(
                SettingsPatch {
                    download_root: Some(
                        temp.path()
                            .join("different-root")
                            .to_string_lossy()
                            .into_owned(),
                    ),
                    folder_name_template: Some("{id} renamed".into()),
                    ..SettingsPatch::default()
                },
                settings.revision,
            )
            .unwrap();
        let mut unavailable = FakeDownloadSource::new(3, None);
        unavailable.unavailable = true;
        let unavailable = Arc::new(unavailable);
        let (supervisor, _events) = launch(&repository, unavailable.clone());
        let retried = service
            .download_retry(vec![descriptor.entry_id.clone()])
            .unwrap();
        supervisor.enqueue_retries(&retried).unwrap();
        let completed = wait_for_state(&service, &descriptor.entry_id, JobState::Completed, 100.0);
        supervisor.shutdown_and_wait();
        assert_eq!(completed.attempt, Some(2));
        assert!(unavailable.calls().is_empty());
        let manifest = FilesystemArtifactStore::new()
            .read_manifest(&layout)
            .unwrap()
            .unwrap();
        assert_eq!(manifest.expected_page_count, 2);
        assert_eq!(manifest.pages.len(), 2);
        assert!(!temp.path().join("different-root").exists());
    }

    #[test]
    fn received_retry_still_rejects_tampered_or_missing_files() {
        for missing in [false, true] {
            let temp = tempdir().unwrap();
            let (repository, service) = configured_repository(temp.path());
            let (descriptor, layout) = received_download_fixture(&repository, &service);
            let page = layout
                .root
                .join(layout.relative_directory.as_str())
                .join("0001.webp");
            if missing {
                std::fs::remove_file(&page).unwrap();
            } else {
                std::fs::write(&page, b"tampered checkpoint").unwrap();
            }
            let mut unavailable = FakeDownloadSource::new(2, None);
            unavailable.unavailable = true;
            let (supervisor, _events) = launch(&repository, Arc::new(unavailable));
            let retried = service
                .download_retry(vec![descriptor.entry_id.clone()])
                .unwrap();
            supervisor.enqueue_retries(&retried).unwrap();
            let failed = wait_for_state(&service, &descriptor.entry_id, JobState::Failed, 0.0);
            supervisor.shutdown_and_wait();
            assert_eq!(
                failed.error_code.as_deref(),
                Some(if missing {
                    "SOURCE_INVALID_DATA"
                } else {
                    "RECOVERY_CONFLICT"
                })
            );
            assert!(!layout
                .root
                .join(layout.manifest_relative_path.as_str())
                .exists());
        }
    }

    #[test]
    fn received_snapshot_requires_complete_verified_page_map_and_current_attempt() {
        for mutation in [
            "UPDATE download_pages SET state='pending' WHERE source_page_number=1",
            "UPDATE download_pages SET excluded=1 WHERE source_page_number=1",
            "DELETE FROM download_pages WHERE source_page_number=1",
            "UPDATE galleries SET source_page_count=3",
            "UPDATE download_pages SET source_revision=NULL,sha256=NULL,storage_format=NULL,verified_at=NULL WHERE source_page_number=1",
        ] {
            let temp = tempdir().unwrap();
            let (repository, service) = configured_repository(temp.path());
            let (old_descriptor, _layout) = received_download_fixture(&repository, &service);
            let connection = rusqlite::Connection::open(temp.path().join("state.sqlite3")).unwrap();
            connection.execute(mutation, []).unwrap();
            let retried = service.download_retry(vec![old_descriptor.entry_id.clone()]).unwrap();
            let descriptors = repository.pipeline_descriptors_for_jobs(&retried).unwrap();
            repository.pipeline_begin(&descriptors[0]).unwrap();
            assert!(repository.pipeline_received_snapshot(&old_descriptor).is_err());
            assert!(repository.pipeline_received_snapshot(&descriptors[0]).unwrap().is_none(), "{mutation}");
        }
    }

    #[test]
    fn restart_resumes_requested_jobs_before_the_first_file_but_not_cancelled_or_hidden_jobs() {
        let dir = tempdir().unwrap();
        let (repository, service) = configured_repository(dir.path());
        let queued = service.download_queue_add(vec![101, 102, 103], "never-started".into()).unwrap();
        let id = |i: usize| queued.entries[i].entry_id.to_string();
        service.download_cancel(vec![id(1)]).unwrap();
        assert_eq!(service.download_recover_interrupted().unwrap(), 2);
        let connection = rusqlite::Connection::open(dir.path().join("state.sqlite3")).unwrap();
        connection.execute("INSERT INTO duplicate_hidden_galleries(gallery_id,decision_id,created_at) VALUES(103,'hidden','now')", []).unwrap();
        let (worker, _events) = launch(&repository, Arc::new(FakeDownloadSource::new(1, None)));
        assert_eq!(worker.resume_interrupted().unwrap(), 1);
        wait_for_state(&service, &id(0), JobState::Completed, 100.0);
        assert_eq!(worker.resume_interrupted().unwrap(), 0);
        let state = |index| connection.query_row("SELECT state FROM download_entries WHERE entry_id=?1", [id(index)], |r| r.get::<_, String>(0)).unwrap();
        assert_eq!(state(1), "cancelled");
        assert_eq!(state(2), "interrupted");
        worker.shutdown_and_wait();
    }

    #[test]
    fn ambiguous_resume_file_is_preserved_and_reported_as_a_listable_failure() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let blocking_source = Arc::new(FakeDownloadSource::new(2, Some(2)));
        let (first_supervisor, _events) = launch(&repository, blocking_source);
        let queued = service
            .download_queue_add(vec![4_136_275], "pipeline-recovery-conflict".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        first_supervisor.enqueue_all(queued.jobs).unwrap();
        wait_for_state(&service, &entry_id, JobState::Downloading, 50.0);
        first_supervisor.shutdown_and_wait();

        let entry_key = DownloadEntryId::new(entry_id.clone()).unwrap();
        let relative_directory = repository
            .pipeline_artifact_bundle(&entry_key)
            .unwrap()
            .unwrap()
            .artifact
            .relative_directory;
        let part_path = root
            .join("downloads")
            .join(relative_directory.as_str())
            .join(".0002.webp.part");
        let ambiguous_bytes = b"preserve ambiguous staging bytes";
        std::fs::write(&part_path, ambiguous_bytes).unwrap();

        assert_eq!(service.download_recover_interrupted().unwrap(), 1);
        let resumed_source = Arc::new(FakeDownloadSource::new(2, None));
        let (second_supervisor, _events) = launch(&repository, resumed_source.clone());
        assert_eq!(second_supervisor.resume_interrupted().unwrap(), 1);
        let failed = wait_for_state(&service, &entry_id, JobState::Failed, 50.0);
        assert_eq!(second_supervisor.resume_interrupted().unwrap(), 0);
        second_supervisor.shutdown_and_wait();

        assert_eq!(failed.error_code.as_deref(), Some("RECOVERY_CONFLICT"));
        assert_eq!(failed.error_retryable, Some(false));
        assert_eq!(failed.review_kind, None);
        assert_eq!(failed.review_id, None);
        assert!(resumed_source.calls().is_empty());
        assert!(!part_path.exists());
        let conflict_root = root.join("downloads/.atsumi-recovery/conflicts");
        let recovered_part = std::fs::read_dir(&conflict_root)
            .unwrap()
            .filter_map(Result::ok)
            .map(|entry| entry.path().join(".0002.webp.part"))
            .find(|candidate| candidate.is_file())
            .expect("ambiguous staging file remains in unique recovery storage");
        assert_eq!(std::fs::read(recovered_part).unwrap(), ambiguous_bytes);
        assert_eq!(service.download_recover_interrupted().unwrap(), 0);
        let listed = service
            .download_entries_list(DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert_eq!(listed.total_items, 1);
        assert_eq!(listed.entries[0].state, JobState::Failed);
        let attempt: (String, String, i64) = rusqlite::Connection::open(root.join("state.sqlite3"))
            .unwrap()
            .query_row(
                r#"
                        SELECT outcome_state, error_code, error_retryable
                        FROM download_attempts
                        WHERE job_id = (
                            SELECT job_id FROM download_jobs WHERE entry_id = ?1
                        ) AND attempt = 2
                    "#,
                [&entry_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(attempt, ("failed".into(), "RECOVERY_CONFLICT".into(), 0));

        let retry = service.download_retry(vec![entry_id.clone()]).unwrap();
        assert_eq!(retry.len(), 1);
        assert_eq!(retry[0].worker_attempt, 3);
        let queued = service
            .download_entries_list(DownloadListRequest {
                state: None,
                query: None,
                page: 1,
                page_size: 20,
            })
            .unwrap();
        assert_eq!(queued.entries[0].state, JobState::Queued);
        assert_eq!(queued.entries[0].error_code, None);
        assert_eq!(queued.entries[0].error_message, None);
        assert_eq!(queued.entries[0].error_retryable, None);
    }

    #[test]
    fn occupied_first_destination_stays_typed_and_unmodified_across_retry() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let occupied = root
            .join("downloads")
            .join("[fixture artist] Synthetic download fixture [fixture group] 66");
        std::fs::create_dir_all(&occupied).unwrap();
        std::fs::write(occupied.join("user-owned.txt"), b"keep").unwrap();
        let source = Arc::new(FakeDownloadSource::new(1, None));
        let (supervisor, _events) = launch(&repository, source.clone());
        let queued = service
            .download_queue_add(vec![66], "pipeline-collision".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        supervisor.enqueue_all(queued.jobs).unwrap();

        let first = wait_for_state(&service, &entry_id, JobState::Failed, 0.0);
        assert_eq!(
            first.error_code.as_deref(),
            Some("ARTIFACT_DESTINATION_OCCUPIED")
        );
        let retry = service.download_retry(vec![entry_id.clone()]).unwrap();
        supervisor.enqueue_retries(&retry).unwrap();
        let second = wait_for_state(&service, &entry_id, JobState::Failed, 0.0);
        assert_eq!(second.attempt, Some(2));
        assert_eq!(
            second.error_code.as_deref(),
            Some("ARTIFACT_DESTINATION_OCCUPIED")
        );
        assert_eq!(
            std::fs::read(occupied.join("user-owned.txt")).unwrap(),
            b"keep"
        );
        assert!(source.calls().is_empty());
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn verified_artifact_quarantine_is_recoverable_and_never_purged_automatically() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(1, None));
        let (supervisor, _events) = launch(&repository, source);
        let queued = service
            .download_queue_add(vec![88], "pipeline-quarantine".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        supervisor.enqueue_all(queued.jobs).unwrap();
        wait_for_state(&service, &entry_id, JobState::Completed, 100.0);

        let replacement_root = root.join("replacement-downloads");
        std::fs::create_dir(&replacement_root).unwrap();
        let settings = service.settings_get().unwrap();
        service
            .settings_update(
                crate::domain::SettingsPatch {
                    download_root: Some(replacement_root.to_string_lossy().into_owned()),
                    ..crate::domain::SettingsPatch::default()
                },
                settings.revision,
            )
            .unwrap();

        let quarantined = supervisor
            .quarantine_entries(vec![entry_id.clone()], "integration test quarantine".into())
            .unwrap();
        assert_eq!(quarantined[0].state, JobState::Quarantined);
        let bundle = repository
            .pipeline_artifact_bundle(&DownloadEntryId::new(entry_id.clone()).unwrap())
            .unwrap()
            .unwrap();
        let relative_directory = bundle.artifact.relative_directory.as_str();
        assert!(!root.join("downloads").join(relative_directory).exists());
        let record_directory = std::fs::read_dir(root.join("downloads/.atsumi-quarantine"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let quarantine_directory = record_directory.join(relative_directory);
        assert!(quarantine_directory.join("0001.webp").is_file());
        let manifest: ArtifactManifest = serde_json::from_reader(
            std::fs::File::open(quarantine_directory.join("manifest.json")).unwrap(),
        )
        .unwrap();
        assert!(manifest.pages.iter().all(|page| page.quarantined));
        assert!(manifest
            .pages
            .iter()
            .all(|page| page.relative_path.starts_with(".atsumi-quarantine/")));

        let restored = supervisor.restore_entries(vec![entry_id.clone()]).unwrap();
        assert_eq!(restored[0].state, JobState::Completed);
        assert!(root
            .join("downloads")
            .join(relative_directory)
            .join("0001.webp")
            .is_file());
        assert!(!quarantine_directory.exists());
        let restored_manifest: ArtifactManifest = serde_json::from_reader(
            std::fs::File::open(
                root.join("downloads")
                    .join(relative_directory)
                    .join("manifest.json"),
            )
            .unwrap(),
        )
        .unwrap();
        assert!(restored_manifest.pages.iter().all(|page| !page.quarantined));
        assert!(restored_manifest
            .pages
            .iter()
            .all(|page| page.relative_path.starts_with(relative_directory)));
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn quarantine_retry_reuses_pending_journal_without_overwriting_destination() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let (supervisor, _events) = launch(&repository, Arc::new(FakeDownloadSource::new(1, None)));
        let queued = service.download_queue_add(vec![99], "quarantine-retry".into()).unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        supervisor.enqueue_all(queued.jobs).unwrap();
        wait_for_state(&service, &entry_id, JobState::Completed, 100.0);
        let entry = DownloadEntryId::new(entry_id.clone()).unwrap();
        let bundle = repository.pipeline_artifact_bundle(&entry).unwrap().unwrap();
        let saga = QuarantineSaga {
            record_id: "retry-existing-journal".into(), entry_id: entry.clone(),
            original_relative_path: bundle.artifact.relative_directory.clone(),
            quarantine_relative_path: ArtifactRelativePath::new(".atsumi-quarantine/retry-existing-journal/gallery-99").unwrap(),
            reason: "initial failed move".into(), state: QuarantineSagaState::PendingQuarantine,
        };
        repository.pipeline_quarantine_begin(&saga).unwrap();
        let download_root = root.join("downloads");
        let source = download_root.join(saga.original_relative_path.as_str());
        let destination = download_root.join(saga.quarantine_relative_path.as_str());
        // A competing destination must never be overwritten, and a failed retry
        // must keep the same recoverable journal rather than inserting another.
        std::fs::create_dir_all(&destination).unwrap();
        std::fs::write(destination.join("sentinel"), b"keep").unwrap();
        assert!(supervisor.quarantine_entries(vec![entry_id.clone()], "manual retry".into()).is_err());
        assert!(source.join("manifest.json").is_file());
        assert_eq!(std::fs::read(destination.join("sentinel")).unwrap(), b"keep");
        assert_eq!(repository.pipeline_pending_quarantine_sagas().unwrap().len(), 1);
        std::fs::remove_file(destination.join("sentinel")).unwrap();
        std::fs::remove_dir(&destination).unwrap();
        let original_manifest = std::fs::read(source.join("manifest.json")).unwrap();
        std::fs::write(source.join("manifest.json"), b"{}").unwrap();
        assert!(supervisor.quarantine_entries(vec![entry_id.clone()], "manual retry".into()).is_err());
        assert!(source.exists());
        assert!(!destination.exists());
        assert_eq!(repository.pipeline_pending_quarantine_sagas().unwrap().len(), 1);
        std::fs::write(source.join("manifest.json"), original_manifest).unwrap();
        let result = supervisor.quarantine_entries(vec![entry_id.clone()], "manual retry".into()).unwrap();
        assert_eq!(result.len(), 1);
        assert!(!source.exists());
        assert!(destination.join("manifest.json").is_file());
        assert!(repository.pipeline_pending_quarantine_sagas().unwrap().is_empty());
        let after = repository.pipeline_artifact_bundle(&entry).unwrap().unwrap();
        assert_eq!(after.artifact.state, DownloadArtifactState::Quarantined);
        assert_eq!(after.pages.len(), bundle.pages.len());
        for (before, after) in bundle.pages.iter().zip(after.pages.iter()) {
            assert_eq!(before.sha256, after.sha256);
        }
        // Original paths stay in the artifact for restore; the existing journal
        // (not a new UUID) owns the moved files and remains fully reversible.
        assert_eq!(after.artifact.relative_directory, saga.original_relative_path);
        assert_eq!(std::fs::read_dir(download_root.join(".atsumi-quarantine")).unwrap().count(), 1);
        let restored = supervisor.restore_entries(vec![entry_id]).unwrap();
        assert_eq!(restored[0].state, JobState::Completed);
        assert!(source.join("0001.webp").is_file());
        assert!(!destination.exists());
        supervisor.shutdown_and_wait();
    }

    #[test]
    fn startup_recovery_finishes_a_quarantine_move_without_scanning_completed_artifacts() {
        let temp = tempdir().unwrap();
        let root = temp.path().to_path_buf();
        let (repository, service) = configured_repository(&root);
        let source = Arc::new(FakeDownloadSource::new(1, None));
        let (supervisor, _events) = launch(&repository, source);
        let queued = service
            .download_queue_add(vec![99], "pipeline-quarantine-crash".into())
            .unwrap();
        let entry_id = queued.entries[0].entry_id.to_string();
        supervisor.enqueue_all(queued.jobs).unwrap();
        wait_for_state(&service, &entry_id, JobState::Completed, 100.0);

        let entry = DownloadEntryId::new(entry_id.clone()).unwrap();
        let bundle = repository
            .pipeline_artifact_bundle(&entry)
            .unwrap()
            .unwrap();
        let saga = QuarantineSaga {
            record_id: "crash-window-record".into(),
            entry_id: entry,
            original_relative_path: bundle.artifact.relative_directory.clone(),
            quarantine_relative_path: ArtifactRelativePath::new(
                ".atsumi-quarantine/crash-window-record/gallery-99",
            )
            .unwrap(),
            reason: "fault injection".into(),
            state: QuarantineSagaState::PendingQuarantine,
        };
        repository.pipeline_quarantine_begin(&saga).unwrap();
        let store = FilesystemArtifactStore::new();
        store
            .move_managed_directory(
                &root.join("downloads"),
                &saga.original_relative_path,
                &saga.quarantine_relative_path,
            )
            .unwrap();

        let report = supervisor.recover_startup_state().unwrap();
        assert_eq!(report.inspected_artifacts, 0);
        assert_eq!(report.verified_artifacts, 0);
        assert!(
            report.issues.iter().all(|issue| issue.entry_id != entry_id),
            "{:?}",
            report.issues
        );
        let quarantined = wait_for_state(&service, &entry_id, JobState::Quarantined, 100.0);
        assert_eq!(quarantined.state, JobState::Quarantined);
        assert!(root
            .join("downloads/.atsumi-quarantine/crash-window-record/gallery-99/manifest.json")
            .is_file());
        supervisor.shutdown_and_wait();
    }
}

fn postprocessing_phase(inner: &SupervisorInner, descriptor: &DownloadJobDescriptor, phase: &'static str) {
    unpoison(inner.postprocessing.lock()).insert(descriptor.entry_id.clone(), (descriptor.worker_attempt, phase));
}
