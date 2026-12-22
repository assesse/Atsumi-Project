use std::path::{Path, PathBuf};

use serde::Serialize;
use thiserror::Error;

use crate::{
    domain::{
        ArtifactBundle, ArtifactManifest, ArtifactRelativePath, ArtifactSha256,
        ArtifactStorageFormat, DownloadArtifact, DownloadEntryId, DownloadJobDescriptor,
        DownloadJobProjection, DownloadOverlapAutomationHistoryItem,
        DownloadOverlapAutomationHistoryListRequest, DownloadOverlapAutomationHistoryPage,
        DownloadOverlapCandidateIdentity, DownloadOverlapDecisionApplyOutcome,
        DownloadOverlapDecisionRequest, DownloadOverlapReview, DownloadOverlapReviewDraft,
        DuplicatePageHash, Gallery, GalleryId, JobRef, JobState, PageArtifact, SourcePageNumber,
    },
    source::{SourceCandidateDiagnostic, SourceContractError},
    thumbnail::CancellationToken,
};

use super::RepositoryError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadSourceImageFormat {
    Webp,
    Jpeg,
    Png,
    Avif,
}

impl DownloadSourceImageFormat {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Webp => "webp",
            Self::Jpeg => "jpeg",
            Self::Png => "png",
            Self::Avif => "avif",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadSourcePage {
    pub source_page_number: SourcePageNumber,
    pub source_revision: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadGallerySnapshot {
    pub gallery: Gallery,
    pub source_revision: String,
    pub pages: Vec<DownloadSourcePage>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DownloadGalleryResolution {
    Exact(DownloadGallerySnapshot),
    Replacement(crate::source::hitomi::GalleryReplacementProof),
}

#[derive(Debug, Clone, PartialEq)]
pub struct DownloadGalleryLink {
    pub projection: DownloadJobProjection,
    pub target: DownloadJobProjection,
    /// None when the canonical worker/artifact already exists.
    pub start: Option<DownloadJobDescriptor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadPagePayload {
    pub source_page_number: SourcePageNumber,
    pub bytes: Vec<u8>,
    pub source_revision: String,
    pub source_format: DownloadSourceImageFormat,
    pub width: u32,
    pub height: u32,
    pub candidate_index: u32,
    pub candidate_diagnostics: Vec<SourceCandidateDiagnostic>,
    /// Process-local decoder proof, never deserialized or persisted. A changed
    /// byte buffer invalidates this proof at the storage boundary.
    pub(crate) decoded_sha256: Option<[u8; 32]>,
}

impl DownloadPagePayload {
    /// Raw input for isolated desktop QA examples, never a source-decoder proof.
    /// The normal artifact store still decodes, hashes and verifies these bytes.
    #[cfg(debug_assertions)]
    pub fn for_isolated_qa(
        source_page_number: SourcePageNumber,
        bytes: Vec<u8>,
        source_revision: String,
        source_format: DownloadSourceImageFormat,
        width: u32,
        height: u32,
    ) -> Self {
        Self {
            source_page_number,
            bytes,
            source_revision,
            source_format,
            width,
            height,
            candidate_index: 0,
            candidate_diagnostics: Vec::new(),
            decoded_sha256: None,
        }
    }

    pub(crate) fn mark_decoded(&mut self) {
        use sha2::{Digest, Sha256};
        if self.source_format == DownloadSourceImageFormat::Webp {
            self.decoded_sha256 = Some(Sha256::digest(&self.bytes).into());
        }
    }

    pub(crate) fn has_unchanged_decoded_webp(&self) -> bool {
        use sha2::{Digest, Sha256};
        self.source_format == DownloadSourceImageFormat::Webp
            && self
                .decoded_sha256
                .is_some_and(|digest| digest == <[u8; 32]>::from(Sha256::digest(&self.bytes)))
    }
}

#[cfg(all(test, debug_assertions))]
mod isolated_qa_payload_tests {
    use super::*;

    #[test]
    fn isolated_qa_payload_never_claims_a_decoder_proof() {
        for format in [
            DownloadSourceImageFormat::Png,
            DownloadSourceImageFormat::Webp,
        ] {
            let mut payload = DownloadPagePayload::for_isolated_qa(
                SourcePageNumber::new(1).unwrap(),
                b"invalid image bytes must still be decoded".to_vec(),
                "isolated-fixture:1".into(),
                format,
                2,
                2,
            );
            assert!(payload.decoded_sha256.is_none());
            assert!(!payload.has_unchanged_decoded_webp());
            payload.bytes.push(0);
            assert!(!payload.has_unchanged_decoded_webp());
            assert_eq!(payload.candidate_index, 0);
            assert!(payload.candidate_diagnostics.is_empty());
        }
    }
}

pub trait DownloadSourcePort: Send + Sync {
    fn resolve_gallery(
        &self,
        gallery_id: GalleryId,
        cancellation: &CancellationToken,
    ) -> Result<DownloadGalleryResolution, SourceContractError> {
        self.gallery_snapshot(gallery_id, cancellation)
            .map(DownloadGalleryResolution::Exact)
    }

    fn gallery_snapshot(
        &self,
        gallery_id: GalleryId,
        cancellation: &CancellationToken,
    ) -> Result<DownloadGallerySnapshot, SourceContractError>;

    fn download_page(
        &self,
        gallery_id: GalleryId,
        source_page_number: SourcePageNumber,
        cancellation: &CancellationToken,
    ) -> Result<DownloadPagePayload, SourceContractError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArtifactLayout {
    pub root: PathBuf,
    pub relative_directory: ArtifactRelativePath,
    pub manifest_relative_path: ArtifactRelativePath,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredPage {
    pub source_page_number: SourcePageNumber,
    pub relative_path: ArtifactRelativePath,
    pub byte_length: u64,
    pub sha256: ArtifactSha256,
    pub storage_format: ArtifactStorageFormat,
    pub source_revision: String,
    pub verified_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExistingPageVerification {
    Missing,
    Verified(StoredPage),
    Invalid {
        relative_path: ArtifactRelativePath,
        reason: &'static str,
    },
}

pub trait ArtifactStore: Send + Sync {
    fn validate_download_root(&self, root: &Path) -> Result<PathBuf, DownloadPipelineError>;

    fn prepare_layout(
        &self,
        root: &Path,
        relative_directory: &ArtifactRelativePath,
        allow_existing: bool,
    ) -> Result<ArtifactLayout, DownloadPipelineError>;

    /// Resolves an artifact directory that must already exist without probing
    /// or otherwise mutating the download root.
    fn prepare_existing_layout(
        &self,
        root: &Path,
        relative_directory: &ArtifactRelativePath,
    ) -> Result<ArtifactLayout, DownloadPipelineError>;

    fn verify_existing_page(
        &self,
        layout: &ArtifactLayout,
        source_page_number: SourcePageNumber,
        source_revision: &str,
        expected: Option<&StoredPage>,
    ) -> Result<ExistingPageVerification, DownloadPipelineError>;

    fn store_page(
        &self,
        layout: &ArtifactLayout,
        page: &DownloadPagePayload,
        cancellation: &CancellationToken,
    ) -> Result<StoredPage, DownloadPipelineError>;

    fn write_manifest(
        &self,
        layout: &ArtifactLayout,
        manifest: &ArtifactManifest,
    ) -> Result<(), DownloadPipelineError>;

    fn read_manifest(
        &self,
        layout: &ArtifactLayout,
    ) -> Result<Option<ArtifactManifest>, DownloadPipelineError>;

    fn first_verified_page_path(
        &self,
        root: &Path,
        bundle: &ArtifactBundle,
    ) -> Result<PathBuf, DownloadPipelineError>;

    fn artifact_directory_path(
        &self,
        root: &Path,
        relative_directory: &ArtifactRelativePath,
    ) -> Result<PathBuf, DownloadPipelineError>;

    fn open_with_default_viewer(&self, path: &Path) -> Result<(), DownloadPipelineError>;

    fn move_managed_directory(
        &self,
        root: &Path,
        source: &ArtifactRelativePath,
        destination: &ArtifactRelativePath,
    ) -> Result<(), DownloadPipelineError>;

    fn move_managed_file(
        &self,
        root: &Path,
        source: &ArtifactRelativePath,
        destination: &ArtifactRelativePath,
    ) -> Result<(), DownloadPipelineError>;

    fn managed_path_exists(
        &self,
        root: &Path,
        relative_path: &ArtifactRelativePath,
    ) -> Result<bool, DownloadPipelineError>;

    fn read_verified_page_bytes(
        &self,
        root: &Path,
        page: &PageArtifact,
    ) -> Result<Vec<u8>, DownloadPipelineError>;

    /// For consumers immediately performing a bounded full decode themselves.
    /// Path, byte length and SHA still have to be checked on every read.
    fn read_integrity_checked_page_bytes(
        &self,
        root: &Path,
        page: &PageArtifact,
    ) -> Result<Vec<u8>, DownloadPipelineError> {
        self.read_verified_page_bytes(root, page)
    }
}

pub trait DownloadRootPicker: Send + Sync {
    fn pick_download_root(&self) -> Result<Option<PathBuf>, DownloadPipelineError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadArtifactPlan {
    pub descriptor: DownloadJobDescriptor,
    pub gallery: Gallery,
    pub source_revision: String,
    pub root_snapshot: PathBuf,
    pub relative_directory: ArtifactRelativePath,
    pub manifest_relative_path: ArtifactRelativePath,
    pub source_pages: Vec<DownloadSourcePage>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadCheckpoint {
    pub page: StoredPage,
    pub excluded: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct DownloadPrepared {
    pub projection: DownloadJobProjection,
    pub checkpoints: Vec<DownloadCheckpoint>,
    pub relative_directory: ArtifactRelativePath,
    pub manifest_relative_path: ArtifactRelativePath,
    pub root_snapshot: PathBuf,
    pub artifact_created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadPageAttempt {
    pub descriptor: DownloadJobDescriptor,
    pub source_page_number: SourcePageNumber,
    pub candidate_index: u32,
    pub candidate_format: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DownloadPageAttemptResult {
    pub attempt: DownloadPageAttempt,
    pub outcome: DownloadPageAttemptOutcome,
    pub bytes_received: Option<u64>,
    pub http_status: Option<u16>,
    pub content_type: Option<String>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub retryable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadPageAttemptOutcome {
    Succeeded,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuarantineSagaState {
    PendingQuarantine,
    Quarantined,
    PendingRestore,
    Restored,
}

impl QuarantineSagaState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PendingQuarantine => "pending_quarantine",
            Self::Quarantined => "quarantined",
            Self::PendingRestore => "pending_restore",
            Self::Restored => "restored",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuarantineSaga {
    pub record_id: String,
    pub entry_id: DownloadEntryId,
    pub original_relative_path: ArtifactRelativePath,
    pub quarantine_relative_path: ArtifactRelativePath,
    pub reason: String,
    pub state: QuarantineSagaState,
}

impl DownloadPageAttemptOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }
}

pub trait DownloadPipelineRepository: Send + Sync {
    fn pipeline_link_gallery(
        &self,
        _descriptor: &DownloadJobDescriptor,
        _proof: &crate::source::hitomi::GalleryReplacementProof,
    ) -> Result<DownloadGalleryLink, RepositoryError> {
        Err(RepositoryError::Other(
            "Verified gallery replacement is not supported by this repository".into(),
        ))
    }

    fn pipeline_begin(
        &self,
        descriptor: &DownloadJobDescriptor,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    /// Reuse the immutable received edition, not whatever edition the remote
    /// ID resolves to today. Only complete checkpoint maps qualify. This is not
    /// an integrity proof: page bytes and the overlap gate still run normally.
    fn pipeline_received_snapshot(
        &self,
        descriptor: &DownloadJobDescriptor,
    ) -> Result<Option<DownloadGallerySnapshot>, RepositoryError>;

    fn pipeline_prepare(
        &self,
        plan: &DownloadArtifactPlan,
    ) -> Result<DownloadPrepared, RepositoryError>;

    fn pipeline_page_attempt_start(
        &self,
        attempt: &DownloadPageAttempt,
    ) -> Result<(), RepositoryError>;

    fn pipeline_page_attempt_finish(
        &self,
        result: &DownloadPageAttemptResult,
    ) -> Result<(), RepositoryError>;

    fn pipeline_page_verified(
        &self,
        descriptor: &DownloadJobDescriptor,
        page: &StoredPage,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    fn pipeline_stage(
        &self,
        descriptor: &DownloadJobDescriptor,
        state: JobState,
        message: &'static str,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    fn pipeline_complete(
        &self,
        descriptor: &DownloadJobDescriptor,
        manifest: &ArtifactManifest,
        manifest_relative_path: &ArtifactRelativePath,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    fn pipeline_fail(
        &self,
        descriptor: &DownloadJobDescriptor,
        code: &str,
        message: &str,
        retryable: bool,
    ) -> Result<Option<DownloadJobProjection>, RepositoryError>;

    fn pipeline_resume_interrupted(&self) -> Result<Vec<DownloadJobDescriptor>, RepositoryError>;

    fn pipeline_descriptors_for_jobs(
        &self,
        jobs: &[JobRef],
    ) -> Result<Vec<DownloadJobDescriptor>, RepositoryError>;

    /// Background inspections must pass their artifact snapshot. `None` is only
    /// for a current worker's checkpoint failure; pending relocations are always skipped.
    fn pipeline_mark_artifact_issue(
        &self,
        entry_id: &DownloadEntryId,
        expected_artifact: Option<&DownloadArtifact>,
        code: &str,
        message: &str,
    ) -> Result<Option<DownloadJobProjection>, RepositoryError>;

    fn pipeline_artifact_bundle(
        &self,
        entry_id: &DownloadEntryId,
    ) -> Result<Option<ArtifactBundle>, RepositoryError>;

    fn pipeline_artifact_root(
        &self,
        entry_id: &DownloadEntryId,
    ) -> Result<PathBuf, RepositoryError>;

    fn pipeline_artifact_bundles(&self) -> Result<Vec<ArtifactBundle>, RepositoryError>;

    fn pipeline_quarantine_begin(&self, saga: &QuarantineSaga) -> Result<(), RepositoryError>;

    fn pipeline_quarantine_complete(
        &self,
        record_id: &str,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    fn pipeline_restore_begin(
        &self,
        entry_id: &DownloadEntryId,
    ) -> Result<QuarantineSaga, RepositoryError>;

    fn pipeline_restore_complete(
        &self,
        record_id: &str,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    fn pipeline_pending_quarantine_sagas(&self) -> Result<Vec<QuarantineSaga>, RepositoryError>;
}

/// A paused download already passed page verification. Only its manifest
/// is left to publish when the last decision commits.
pub struct ReviewedArtifact<'a> {
    pub store: &'a dyn ArtifactStore,
    pub layout: ArtifactLayout,
    pub manifest: ArtifactManifest,
}

pub trait DownloadOverlapRepository: DownloadPipelineRepository {
    fn overlap_candidate_identities(
        &self,
        incoming_entry_id: &DownloadEntryId,
    ) -> Result<Vec<DownloadOverlapCandidateIdentity>, RepositoryError>;

    fn overlap_candidate_is_eligible(
        &self,
        incoming_entry_id: &DownloadEntryId,
        candidate_entry_id: &DownloadEntryId,
    ) -> Result<bool, RepositoryError>;

    fn overlap_candidate_is_terminally_removed(
        &self,
        candidate_entry_id: &DownloadEntryId,
    ) -> Result<bool, RepositoryError>;

    /// Reconcile candidates removed by another review and advance the review CAS.
    /// A supervisor rechecks the library when no pending candidate remains.
    fn overlap_review_reconcile_removed(&self, review_id: &str) -> Result<(), RepositoryError>;

    fn overlap_page_hash_get(
        &self,
        entry_id: &str,
        source_page_number: SourcePageNumber,
        profile_version: u32,
        artifact_sha256: &str,
    ) -> Result<Option<DuplicatePageHash>, RepositoryError>;

    fn overlap_page_hash_upsert(&self, hash: &DuplicatePageHash) -> Result<(), RepositoryError>;

    fn overlap_pair_policy_exists(
        &self,
        incoming_fingerprint: &str,
        existing_fingerprint: &str,
        profile_version: u32,
        policy_version: u32,
    ) -> Result<bool, RepositoryError>;

    fn overlap_review_pause(
        &self,
        descriptor: &DownloadJobDescriptor,
        draft: &DownloadOverlapReviewDraft,
        auto_ai: bool,
    ) -> Result<DownloadJobProjection, RepositoryError>;

    fn overlap_review_get(
        &self,
        review_id: &str,
    ) -> Result<Option<DownloadOverlapReview>, RepositoryError>;

    fn overlap_automation_history_list(
        &self,
        request: &DownloadOverlapAutomationHistoryListRequest,
    ) -> Result<DownloadOverlapAutomationHistoryPage, RepositoryError>;

    fn overlap_automation_history_acknowledge(
        &self,
        review_id: &str,
    ) -> Result<Option<DownloadOverlapAutomationHistoryItem>, RepositoryError>;

    fn overlap_decision_apply(
        &self,
        request: &DownloadOverlapDecisionRequest,
        verified_incoming_fingerprint: &str,
        verified_existing_fingerprints: &[(String, String)],
        completion: Option<crate::application::ReviewedArtifact<'_>>,
    ) -> Result<DownloadOverlapDecisionApplyOutcome, RepositoryError>;

    fn overlap_review_finish(
        &self,
        review_id: &str,
        expected_revision: u64,
        completion: Option<crate::application::ReviewedArtifact<'_>>,
    ) -> Result<DownloadOverlapDecisionApplyOutcome, RepositoryError>;
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileIssue {
    pub entry_id: String,
    pub code: String,
    pub message: String,
    pub recoverable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileReport {
    pub inspected_artifacts: u64,
    pub verified_artifacts: u64,
    pub resumed_jobs: u64,
    pub issues: Vec<ReconcileIssue>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DownloadPipelineErrorCode {
    RootRequired,
    RootSelectionCancelled,
    RootUnavailable,
    PathOutsideRoot,
    Filesystem,
    ImageDecodeFailed,
    ImageEncodeFailed,
    ManifestInvalid,
    HashMismatch,
    ArtifactMissing,
    Cancelled,
    WorkerUnavailable,
    QuarantineConflict,
    DestinationOccupied,
    OverlapCheckFailed,
}

impl DownloadPipelineErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::RootRequired => "DOWNLOAD_ROOT_REQUIRED",
            Self::RootSelectionCancelled => "DOWNLOAD_ROOT_SELECTION_CANCELLED",
            Self::RootUnavailable => "DOWNLOAD_ROOT_UNAVAILABLE",
            Self::PathOutsideRoot => "FILESYSTEM_PATH_OUTSIDE_ROOT",
            Self::Filesystem => "FILESYSTEM_ERROR",
            Self::ImageDecodeFailed => "IMAGE_DECODE_FAILED",
            Self::ImageEncodeFailed => "IMAGE_ENCODE_FAILED",
            Self::ManifestInvalid => "ARTIFACT_MANIFEST_INVALID",
            Self::HashMismatch => "ARTIFACT_HASH_MISMATCH",
            Self::ArtifactMissing => "FILESYSTEM_MISSING",
            Self::Cancelled => "REQUEST_CANCELLED",
            Self::WorkerUnavailable => "DOWNLOAD_WORKER_UNAVAILABLE",
            Self::QuarantineConflict => "QUARANTINE_CONFLICT",
            Self::DestinationOccupied => "ARTIFACT_DESTINATION_OCCUPIED",
            Self::OverlapCheckFailed => "DOWNLOAD_OVERLAP_CHECK_FAILED",
        }
    }
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct DownloadPipelineError {
    pub code: DownloadPipelineErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl DownloadPipelineError {
    pub fn new(
        code: DownloadPipelineErrorCode,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
        }
    }

    pub fn root_required() -> Self {
        Self::new(
            DownloadPipelineErrorCode::RootRequired,
            "Choose a download folder before starting a download",
            false,
        )
    }

    pub fn cancelled() -> Self {
        Self::new(
            DownloadPipelineErrorCode::Cancelled,
            "The download was cancelled",
            false,
        )
    }
}
