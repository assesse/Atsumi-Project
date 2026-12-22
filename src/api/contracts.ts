import type { DownloadState, GalleryId, Language, SearchSort } from "../core/types";

export type { ArtistPreview, GalleryPreview } from "../core/types";

export type GalleryPreviewSetRequest = {
  galleryId: GalleryId;
  sourcePage: number | null;
};

export type ApiErrorAction = "retry" | "review" | "reconnect" | "reveal" | "none";

export type ApiError = {
  code: string;
  message: string;
  retryable: boolean;
  action?: ApiErrorAction;
  details?: Record<string, unknown>;
};

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

export type DanbooruPost = {
  id: number;
  createdAt: string;
  rating: string;
  score: number;
  favoriteCount: number;
  imageWidth: number;
  imageHeight: number;
  fileExt: string;
  fileSize: number;
  md5?: string;
  source?: string;
  previewUrl?: string;
  largeUrl?: string;
  fileUrl?: string;
  artists: string[];
  copyrights: string[];
  characters: string[];
  tags: string[];
  parentId?: number;
  hasChildren: boolean;
};

export type DanbooruSearchRequest = {
  tags: string;
  page: number;
  pageSize: number;
};

export type DanbooruSearchPage = {
  items: DanbooruPost[];
  page: number;
  hasMore: boolean;
};

export type DanbooruRelatedRequest = {
  postId: number;
  parentId?: number;
  hasChildren: boolean;
};

export type DanbooruPoolRelation = {
  id: number;
  name: string;
  category: string;
  postCount: number;
  currentIndex: number;
  items: DanbooruPost[];
};

export type DanbooruRelatedPosts = {
  parent?: DanbooruPost;
  siblings: DanbooruPost[];
  children: DanbooruPost[];
  pools: DanbooruPoolRelation[];
};

export type DanbooruAutocompleteItem = {
  label: string;
  value: string;
  category: number;
  postCount: number;
};

export type DanbooruDownloadRecord = {
  post: DanbooruPost;
  fileName: string;
  downloadedAt: string;
  bytes: number;
};

export type DanbooruDownloadsRequest = {
  page: number;
  pageSize: number;
  query: string;
};

export type DanbooruDownloadsPage = {
  items: DanbooruDownloadRecord[];
  page: number;
  total: number;
  totalPages: number;
};

export type AppActiveDownloadSource =
  | "hitomi"
  | "x"
  | "pinterest"
  | "pixiv"
  | "platform_media"
  | "cloud_recording"
  | "auto_record"
  | "initializing";

export type AppActiveDownloadSourceSnapshot = {
  source: AppActiveDownloadSource | string;
  activeCount: number;
};

export type AppActiveWorkSnapshot = {
  queriedAt: string;
  workSetFingerprint: string;
  downloads: {
    activeCount: number;
    sources?: AppActiveDownloadSourceSnapshot[];
  };
  recordings?: { activeCount: number };
  liveReceivers?: { activeCount: number };
  autoFind?: {
    runId: string;
    completedFavorites: number;
    totalFavorites: number;
    candidatesFound: number;
  };
  duplicateScan?: {
    runId: string;
    hashedArtifacts: number;
    totalArtifacts: number;
    comparedPairs: number;
    totalPairs: number;
    candidatesFound: number;
  };
  internalDuplicateScan?: {
    runId: string;
    scannedArtifacts: number;
    totalArtifacts: number;
    skippedArtifacts: number;
    groupsFound: number;
  };
};

export const hasActiveWork = (snapshot: AppActiveWorkSnapshot): boolean =>
  snapshot.downloads.activeCount > 0
  || (snapshot.recordings?.activeCount ?? 0) > 0
  || (snapshot.liveReceivers?.activeCount ?? 0) > 0
  || snapshot.autoFind !== undefined
  || snapshot.duplicateScan !== undefined
  || snapshot.internalDuplicateScan !== undefined;

export type AppQuitRequest = {
  expectedWorkSetFingerprint: string;
  confirmActiveWork: boolean;
  forceWhenStatusUnknown?: boolean;
};

export type AppQuitResult = {
  accepted: boolean;
  reason?: "active_work_confirmation_required" | "active_work_changed";
  snapshot?: AppActiveWorkSnapshot;
};

export type AppExitRequestedEvent = {
  source: "window_close" | "tray_menu";
};

export type ProcessingMode = "basic" | "game_priority" | "atsumi_priority";

export type SettingsSnapshot = {
  /** Missing on older backends; SSD staging is opt-in. */
  chzzkSsdStaging?: boolean;
  /** Hardware-bounded image work policy; missing on older backends. */
  processingMode?: ProcessingMode;
  /** Legacy compatibility only. true migrates to game_priority, not atsumi_priority. */
  highPerformanceProcessing?: boolean;
  revision: number;
  downloadRoot: string;
  folderNameTemplate: string;
  autoFindHistoryMode: AutoFindHistoryMode;
  downloadCheckMode: "download_only" | "local" | "local_ai";
  /** Controls conservative containment recommendations and optional quarantine automation. */
  downloadOverlapAutoMode: "off" | "recommend" | "strict_quarantine";
  /** Number of albums requested for each Explore result page. */
  explorePageSize: number;
  /** Danbooru posts requested per page before row-alignment adjustment. */
  danbooruPageSize: number;
  maxColumns: number;
  previewWidth: number;
  danbooruPreviewWidth: number;
  relatedPreviewWidth: number;
  privacyMode: boolean;
  privacyOnStartup?: boolean;
  cacheLimitGb: number;
  concurrentImageRequests: number;
  downloadAdaptiveConcurrency: boolean;
  downloadAdaptiveMaxRequests: number;
  requestStartIntervalMs: number;
  /** Persisted Auto Find list projection; defaults to the flat list. */
  autoFindGrouping: "all" | "day" | "artist";
  /** Persisted Downloads list projection; defaults to the flat list. */
  downloadsGrouping: "all" | "day" | "artist";
  /** Card density is persisted independently because each view serves a different browsing flow. */
  exploreDisplayMode: "detail" | "compact";
  autoFindDisplayMode: "detail" | "compact";
  downloadsDisplayMode: "detail" | "compact";
  /** Persisted accordion sections for Auto Find and Downloads. */
  collapsedGroupKeys: string[];
  /** Tags that are added to every Explore search. */
  searchIncludeTags: string[];
  /** Tags that are excluded from every Explore search. */
  searchExcludeTags: string[];
};

export type SettingsPatch = Partial<Omit<SettingsSnapshot, "revision">>;

export type StorageAreaUsage = {
  bytes: number;
  exists: boolean;
  scanComplete: boolean;
  volumeRoot?: string;
};

export type StorageVolumeUsage = {
  root: string;
  totalBytes?: number;
  availableBytes?: number;
  /** Unique bytes below the configured Atsumi-managed paths on this volume. */
  atsumiBytes: number;
};

export type StorageUsageSnapshot = {
  systemBytes?: number;
  mediaBytes?: number;
  recordingStorage?: { destinationKind: "ssd" | "hdd" | "unknown"; detectedSsds: number; stagingAvailable: boolean };
  /** In-process thumbnail cache; this does not consume disk space. */
  memoryCacheBytes: number;
  /** Temporary original images retained while a page preview is open. */
  diskCache: StorageAreaUsage;
  /** Database, migration backups, and other durable app-owned data. */
  appData: StorageAreaUsage;
  /** All physical files under the configured download root. */
  downloads: StorageAreaUsage;
  volumes: StorageVolumeUsage[];
  warnings: string[];
};

export type ThumbnailCacheClearResult = {
  successEntriesRemoved: number;
  successBytesRemoved: number;
  negativeEntriesRemoved: number;
};

export type MaintenanceAction =
  | { kind: "quickRepair" }
  | {
    kind: "rebuildLibrary";
    rebuildThumbnailData: boolean;
    rebuildDuplicateAnalysis: boolean;
    rebuildInternalAnalysis: boolean;
    rebuildAutoFindResults: boolean;
  }
  | { kind: "factoryReset"; confirmation: string };

export type MaintenancePreview = {
  previewId: string;
  action: MaintenanceAction;
  originalFilesDeleted: boolean;
  userDecisionsPreserved: boolean;
  restartRequired: boolean;
  warnings: string[];
  steps: string[];
};

export type MaintenanceResult = {
  action: MaintenanceAction;
  completedSteps: string[];
  warnings: string[];
  restartRequired: boolean;
};

export type ExplorationDataResetRequest = {
  confirmation: "RESET_EXPLORATION_DATA";
};

export type ExplorationDataResetResult = {
  favoritesRemoved: number;
  searchHistoryRemoved: number;
  autoFindRunsRemoved: number;
  autoFindCandidatesRemoved: number;
  autoFindExclusionsRemoved: number;
};

export type WindowPlacementSnapshot = {
  revision: number;
  x: number | null;
  y: number | null;
  width: number;
  height: number;
  maximized: boolean;
};

export type WindowPlacement = Omit<WindowPlacementSnapshot, "revision">;

export type JobRef = {
  jobId: string;
  reused: boolean;
};

export type BackendThumbnailKey =
  | { kind: "galleryCover"; galleryId: number }
  | { kind: "galleryPage"; galleryId: number; sourcePage: number }
  | { kind: "artifactPage"; entryId: string; sourcePage: number }
  | { kind: "overlapReviewPage"; reviewId: string; candidateId: string; reviewRevision: number; side: "existing" | "incoming"; sourcePage: number };

export type ThumbnailRequestDto = {
  key: BackendThumbnailKey;
  consumer: "explore" | "downloads" | "detail" | "review";
  priority: "critical" | "visible" | "prefetch";
};

export type ThumbnailRequestToken = {
  requestId: string;
  key: BackendThumbnailKey;
};

export type ThumbnailInvalidation = {
  key: BackendThumbnailKey;
  successCacheRemoved: boolean;
  negativeCacheRemoved: boolean;
};

type ThumbnailDescription = {
  contentType: string;
  width: number;
  height: number;
  sourceRevision?: string | null;
};

// Numeric fixture bodies are retained for browser-only tests. The native wire
// format contains only a capability; thumbnail_read returns an ArrayBuffer.
export type ResolvedThumbnail = ThumbnailDescription & (
  | { bytes: number[]; resourceToken?: never }
  | { resourceToken: string; byteLength: number; bytes?: never }
);

export type ThumbnailDelivery = {
  key: BackendThumbnailKey;
  thumbnail: ResolvedThumbnail;
  cacheStatus: "resolved" | "memory";
};

export type ThumbnailFailure = {
  key: BackendThumbnailKey;
  code:
    | "cancelled"
    | "notFound"
    | "candidatesExhausted"
    | "responseInvalid"
    | "decodeFailed"
    | "temporarilyUnavailable"
    | "unauthorized"
    | "invalidData"
    | "evidenceUnavailable"
    | "evidenceChanged"
    | "resolver"
    | "coordinatorClosed";
  message: string;
  retryable: boolean;
  negativeCacheHit: boolean;
};

export type ThumbnailCompletionEvent = {
  requestId: string;
  key: BackendThumbnailKey;
  outcome:
    | { status: "ready"; delivery: ThumbnailDelivery }
    | { status: "failed"; failure: ThumbnailFailure };
};

export type ThumbnailWorkerStats = {
  workerCount: number;
  concurrencyLimit: number;
  requestStartIntervalMs: number;
  activeWorkers: number;
  queuedKeys: number;
  inFlightKeys: number;
  subscriberCount: number;
  successCacheEntries: number;
  successCacheBytes: number;
  negativeCacheEntries: number;
  requestsTotal: number;
  successCacheHits: number;
  negativeCacheHits: number;
  joinedInFlight: number;
  resolvedSuccess: number;
  resolvedFailure: number;
  cancelledSubscribers: number;
  cancelledWork: number;
};

export type DetailOriginalPrepareRequest = {
  requestId: string;
  galleryId: GalleryId;
  sourcePage: number;
  /** Completed download entry used to serve the verified local original. */
  entryId?: string;
};

/** Opaque custom-protocol URL only; no filesystem path is exposed to the UI. */
export type DetailOriginalPrepared = {
  requestId: string;
  galleryId: GalleryId;
  sourcePage: number;
  mediaUrl: string;
  contentType: "image/webp" | "image/jpeg" | "image/png";
  width: number;
  height: number;
};

export type JobEvent = {
  jobId: string;
  galleryId?: number;
  revision: number;
  state: DownloadState;
  completedUnits?: number;
  totalUnits?: number;
  message?: string;
};

export type DownloadChangedEvent = {
  linkedGalleryId?: number;
  entryId: string;
  galleryId: number;
  revision: number;
  state: DownloadState;
  progress?: number;
  attempt?: number;
  errorCode?: string;
  errorMessage?: string;
  errorRetryable?: boolean;
  reviewKind?: "gallery_duplicate" | "internal_pages";
  reviewId?: string;
};

export type SearchRequest = {
  text: string;
  includeTags: string[];
  excludeTags: string[];
  languages: Language[];
  sort: SearchSort;
  pageSize: number;
};

export type TagNamespace = "artist" | "group" | "tag" | "female" | "male";
export type TagCatalogStatus = {
  revision: number;
  entryCount: number;
  neutralCount: number;
  femaleCount: number;
  maleCount: number;
  artistCount: number;
  groupCount: number;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastErrorCode?: string;
  lastErrorMessage?: string;
};
export type TagSuggestionRequest = { query: string; namespace?: TagNamespace; limit: number };
export type TagSuggestion = { namespace: TagNamespace; name: string; token: string; galleryCount: number; favorite: boolean };

export type GallerySummary = {
  id: GalleryId;
  title: string;
  artist: string;
  /** Omitted by legacy caches which only retained the primary artist. */
  artists?: string[];
  group?: string;
  pages: number;
  language: Language;
  tags: string[];
  series: string[];
  characters: string[];
  publishedRank: number;
  popularity: number;
  thumbnailKey?: string;
  thumbnailWidth: number;
  thumbnailHeight: number;
};

export type GalleryPage = {
  page: number;
  totalPages: number;
  items: GallerySummary[];
};

export type SearchSubmission = {
  queryId: string;
  firstPage: GalleryPage;
};

export type GalleryIdBounds = {
  minId: number;
  maxId: number;
};

export type NeighborhoodScope = "selected_languages" | "all_languages";

export type NeighborhoodSearchRequest = {
  anchorId: GalleryId;
  scope: NeighborhoodScope;
  languages: Language[];
  pageSize: number;
};

export type NeighborhoodSearchSubmission = {
  queryId: string;
  anchorId: GalleryId;
  anchorPage: number;
  firstPage: GalleryPage;
};

export type FavoriteNamespace = "artist" | "group" | "series" | "character" | "tag";

export type FavoriteKey = {
  namespace: FavoriteNamespace;
  value: string;
};

export type FavoriteRecord = FavoriteKey & {
  revision: number;
  createdAt: string;
  updatedAt: string;
};

export type FavoriteMutationResult = {
  enabled: boolean;
  favorite?: FavoriteRecord;
};

export type SearchHistoryEntry = {
  historyId: number;
  text: string;
  includeTags: string[];
  excludeTags: string[];
  languages: Language[];
  sort: SearchSort;
  pageSize: number;
  useCount: number;
  lastUsedAt: string;
};

export type AutoFindRunState = "running" | "completed" | "failed" | "cancelled";

export type AutoFindRefreshMode = "incremental" | "full";
export type AutoFindHistoryMode = "include_all_history" | "newer_than_latest_owned" | "newer_than_oldest_downloaded";

export type AutoFindCutoffEvidence = {
  namespace?: FavoriteNamespace;
  artist: string;
  oldestOwnedGalleryId?: GalleryId;
  latestOwnedGalleryId?: GalleryId;
  qualifiedOwnedCount: number;
  source: "verified_owned_artifact";
  policyVersion: 1 | 2;
};

export type AutoFindTruncation = {
  namespace?: FavoriteNamespace;
  artist: string;
  reason: "candidate_limit_after_cutoff";
  eligibleCount: number;
  limit: number;
};

export type AutoFindRun = {
  runId: string;
  revision: number;
  state: AutoFindRunState;
  totalFavorites: number;
  completedFavorites: number;
  candidatesFound: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  errorCode?: string;
  errorMessage?: string;
  historyMode: AutoFindHistoryMode;
};

export type AutoFindCandidate = GallerySummary & {
  runId: string;
  matchedFavorite: FavoriteKey;
  matchedFavorites?: FavoriteKey[];
  discoveredAt: string;
};

export type AutoFindCandidateChanges = {
  matchCursor: number;
  more: boolean;
  changedIds: GalleryId[];
  candidates: AutoFindCandidate[];
  truncations: AutoFindTruncation[];
};

export type AutoFindSnapshot = {
  matchCursor?: number;
  run?: AutoFindRun;
  candidates: AutoFindCandidate[];
  cutoffEvidence: AutoFindCutoffEvidence[];
  truncations: AutoFindTruncation[];
};

export type AutoFindExclusionResult = {
  excludedGalleryIds: GalleryId[];
  snapshot: AutoFindSnapshot;
};

export type ExplorationExclusionKind =
  | "manual"
  | "duplicate_hidden"
  | "duplicate_resolved"
  | "duplicate_pair";

export type ExplorationExclusionReason = {
  kind: ExplorationExclusionKind;
  detail: string;
  excludedAt: string;
};

export type ExplorationExclusion = {
  galleryId: GalleryId;
  title: string;
  artist: string;
  reasons: ExplorationExclusionReason[];
};

export type ExplorationExclusionRestoreResult = {
  restoredGalleryIds: GalleryId[];
  snapshot: AutoFindSnapshot;
};

export type ExplorationExclusionContext = {
  galleryId: GalleryId;
  reasons: ExplorationExclusionReason[];
  quarantined: boolean;
  quarantineEntryId: string | null;
  reviewId: string | null;
  reviewGalleryId: GalleryId | null;
  legacyCandidateId: string | null;
  retainedGallery: { galleryId: GalleryId; title: string } | null;
};

export type HashProfile = {
  profileVersion: number;
  algorithmVersion: number;
  dHashBits: number;
  pHashBits: number;
  visualMatchThreshold: number;
  lowInformationStdDevThreshold: number;
};

export type DuplicateScanState = "running" | "completed" | "failed" | "cancelled";

export type DuplicateScanRun = {
  runId: string;
  revision: number;
  state: DuplicateScanState;
  totalArtifacts: number;
  hashedArtifacts: number;
  totalPairs: number;
  comparedPairs: number;
  candidatesFound: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  errorCode?: string;
  errorMessage?: string;
};

export type DuplicateRelation = "exact" | "contains" | "partial" | "translation_visual";

export type DuplicateGalleryRef = {
  galleryId: GalleryId;
  entryId: string;
  title: string;
  artist?: string;
  group?: string;
  pageCount: number;
};

export type DuplicateCandidate = {
  candidateId: string;
  revision: number;
  parent: DuplicateGalleryRef;
  candidate: DuplicateGalleryRef;
  relation: DuplicateRelation;
  confidence: number;
  matchedPages: number;
  parentCoverage: number;
  candidateCoverage: number;
  createdAt: string;
  updatedAt: string;
};

export type DuplicateEvidenceKind =
  | "exact_sha256"
  | "visual_hash"
  | "sequence_alignment"
  | "e_hentai_relation";

export type DuplicateEvidence = {
  evidenceId: string;
  kind: DuplicateEvidenceKind;
  confidence: number;
  matchedPages: number;
  description: string;
};

export type DuplicatePagePair = {
  parentSourcePage: number;
  candidateSourcePage: number;
  exactSha256: boolean;
  dHashDistance: number;
  pHashDistance: number;
  detailHashDistance: number;
  edgeSimilarity: number;
  visualSimilarity: number;
  lowInformation: boolean;
};

export type DuplicateDecisionAction =
  | "hide_parent"
  | "hide_candidate"
  | "series_link"
  | "series_unlink"
  | "exclude_pair";

export type DuplicateDecisionRequest = {
  candidateId: string;
  expectedRevision: number;
  action: DuplicateDecisionAction;
  targetGalleryId?: GalleryId;
  seriesGroupId?: string;
  seriesName?: string;
};

export type DuplicateDecisionHistory = {
  decisionId: string;
  candidateId: string;
  candidateRevision: number;
  action: DuplicateDecisionAction;
  targetGalleryId?: GalleryId;
  seriesGroupId?: string;
  createdAt: string;
};

export type SeriesGroup = {
  seriesGroupId: string;
  name: string;
  revision: number;
  members: DuplicateGalleryRef[];
  createdAt: string;
  updatedAt: string;
};

export type DuplicateReview = {
  resolved?: boolean;
  artifactStale?: boolean;
  candidate: DuplicateCandidate;
  evidence: DuplicateEvidence[];
  pagePairs: DuplicatePagePair[];
  decisions: DuplicateDecisionHistory[];
  seriesGroups: SeriesGroup[];
};

export type DownloadOverlapRelation =
  | "near_equivalent"
  | "incoming_contains_existing"
  | "existing_contains_incoming"
  | "partial_overlap"
  | "translation_edition";

export type DownloadOverlapGalleryRef = {
  language?: Language | null;
  entryId: string;
  galleryId: GalleryId;
  title: string;
  artists: string[];
  pageCount: number;
};

export type DownloadOverlapPagePair = {
  incomingSourcePage: number;
  existingSourcePage: number;
  exactSha256: boolean;
  dHashDistance: number;
  pHashDistance: number;
  detailHashDistance: number;
  edgeSimilarity: number;
  visualSimilarity: number;
  lowInformation: boolean;
};


export type DownloadOverlapDisplayMatchRequest = { reviewId: string; expectedRevision: number; candidateId: string };
export type DownloadOverlapDisplayMatches = { reviewId: string; revision: number; candidateId: string; incomingFingerprint: string; existingFingerprint: string; additionalPairs: DownloadOverlapPagePair[] };

export type DownloadOverlapCandidate = {
  colorIncoming?: boolean;
  colorPages?: [existing: number, incoming: number][];
  colorPending?: boolean;
  aiFinding?: import("../downloadOverlap/ai").AiFinding;
  trustedMatch?: boolean;
  personalScene?: boolean;
  personalCategory?: import("../downloadOverlap/ai").Category;
  editionChoice?: {
    incoming: boolean; reason: "uncensored" | "page_count" | "readability" | "latest" | "ai_containment" | "exact_containment";
    matchedBodyPages: number; existingExtras: number; incomingExtras: number;
  };
  aiPairs?: [existingPage: number, incomingPage: number][];
  candidateId: string;
  existing: DownloadOverlapGalleryRef;
  existingFingerprint: string;
  relation: DownloadOverlapRelation;
  confidence: number;
  matchedPages: number;
  exactPages: number;
  visualPages: number;
  existingCoverage: number;
  incomingCoverage: number;
  existingUniquePages: number;
  incomingUniquePages: number;
  longestAlignedRun: number;
  rank: number;
  decision?: "keep_both" | "false_positive" | "existing_removed";
  pagePairs: DownloadOverlapPagePair[];
};

export type DownloadOverlapDecisionAction =
  | "keep_both_continue"
  | "false_positive_continue"
  | "remove_existing_continue"
  | "remove_incoming";

export type DownloadOverlapDecisionAudit = {
  candidateId?: string;
  action: DownloadOverlapDecisionAction;
  actor: "human" | "automation";
  reasonCode?: string;
  ruleVersion?: number;
  featureSnapshotJson?: string;
  createdAt: string;
};

export type DownloadOverlapReview = {
  reviewId: string;
  entryId: string;
  incoming: DownloadOverlapGalleryRef;
  revision: number;
  state: "pending" | "resolved" | "cancelled" | "stale";
  profileVersion: number;
  policyVersion: number;
  incomingFingerprint: string;
  candidates: DownloadOverlapCandidate[];
  decisions?: DownloadOverlapDecisionAudit[];
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
};

export type DownloadOverlapAutomationHistoryRequest = {
  page: number;
  pageSize: number;
};

export type DownloadOverlapAutomationHistoryItem = {
  reviewId: string;
  incomingGalleryId: GalleryId;
  title: string;
  occurredAt: string;
  reviewState: DownloadOverlapReview["state"];
  removeIncomingCount: number;
  removeExistingCount: number;
  removedGalleryIds: GalleryId[];
  acknowledgedAt?: string;
};

export type DownloadOverlapAutomationHistoryPage = {
  page: number;
  pageSize: number;
  totalItems: number;
  unacknowledgedItems: number;
  items: DownloadOverlapAutomationHistoryItem[];
};

export type DownloadOverlapDecisionRequest = {
  reviewId: string;
  expectedRevision: number;
  action: DownloadOverlapDecisionAction;
  candidateId?: string;
  actor?: "human" | "automation";
  reasonCode?: string;
  ruleVersion?: number;
  featureSnapshotJson?: string;
};

export type DownloadOverlapDecisionResult = {
  review: DownloadOverlapReview;
  resumed: boolean;
  cancelled: boolean;
};

/** Copy selected source pages over their verified counterparts in the other edition. */
export type DownloadOverlapMergeRequest = {
  reviewId: string;
  expectedRevision: number;
  candidateId: string;
  sourceSide: "existing" | "incoming";
  sourcePages: number[];
  /** Explicit choices on both sides. Unselected counterparts retain destination bytes. */
  selectedPages?: { existing: number[]; incoming: number[] };
  /** Explicit partial destination: retain only its selected pages, plus selected donor pages. */
  targetSelectionOnly?: boolean;
  /** The server independently validates the automatic uncensored-containment rule. */
  automation?: boolean;
  excludeSource?: boolean;
};

export type DownloadOverlapMergeResult = {
  mergeId: string;
  sourceGalleryId: GalleryId;
  targetGalleryId: GalleryId;
  replacedPages: number;
  addedPages?: number;
  backupPath: string;
  affectedReviewIds: string[];
  sourceExcluded: boolean;
};

export type DuplicateSnapshot = {
  profile: HashProfile;
  run?: DuplicateScanRun;
  candidates: DuplicateCandidate[];
};

export type InternalScanState = "running" | "completed" | "failed" | "cancelled";

export type InternalScanRequest = {
  entryIds: string[];
};

export type InternalArtifactScanStage = "hashing" | "comparing" | "finalizing";

export type InternalArtifactScanProgress = {
  runId: string;
  sequence: number;
  entryId: string;
  galleryId: GalleryId;
  artifactIndex: number;
  totalArtifacts: number;
  processedPages: number;
  totalPages: number;
  comparedPairs: number;
  totalPairs: number;
  progressPercent: number;
  stage: InternalArtifactScanStage;
};

export type InternalScanRun = {
  runId: string;
  revision: number;
  state: InternalScanState;
  totalArtifacts: number;
  scannedArtifacts: number;
  totalPages: number;
  comparedPairs: number;
  groupsFound: number;
  algorithmVersion: number;
  skippedArtifacts: number;
  skippedPages: number;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  errorCode?: string;
  errorMessage?: string;
};

export type InternalScanSkip = {
  entryId: string;
  galleryId: GalleryId;
  title: string;
  pageCount: number;
  reason: "page_limit";
};

export type InternalMatchKind = "exact" | "translation_visual";

export type InternalPageEvidence = {
  sourcePage: number;
  exactSha256: boolean;
  visualSimilarity: number;
  detailHashDistance: number;
  lowInformation: boolean;
  editionTrackId?: string;
  editionTrackOrdinal?: number;
};

export type InternalDuplicateGroup = {
  groupId: string;
  blockId: string;
  sequenceIndex: number;
  revision: number;
  entryId: string;
  galleryId: GalleryId;
  relation: InternalMatchKind;
  confidence: number;
  recommendedKeepSourcePage: number;
  pages: InternalPageEvidence[];
  resolved: boolean;
  createdAt: string;
  updatedAt: string;
};

export type PageQuarantineState =
  | "pending_quarantine"
  | "quarantined"
  | "pending_restore"
  | "restored";

export type PageQuarantineRecord = {
  recordId: string;
  planId: string;
  entryId: string;
  galleryId: GalleryId;
  sourcePage: number;
  originalRelativePath: string;
  quarantineRelativePath: string;
  reason: string;
  state: PageQuarantineState;
  createdAt: string;
  updatedAt: string;
};

export type InternalDuplicateSnapshot = {
  run?: InternalScanRun;
  groups: InternalDuplicateGroup[];
  quarantineRecords: PageQuarantineRecord[];
  skips: InternalScanSkip[];
};

export type InternalDuplicateReview = {
  entryId: string;
  galleryId: GalleryId;
  title: string;
  groups: InternalDuplicateGroup[];
  quarantineRecords: PageQuarantineRecord[];
};

export type InternalRemovalSelection = {
  groupId: string;
  expectedRevision: number;
  keepSourcePage: number;
  removeSourcePages: number[];
};

export type InternalRemovalPlanRequest = {
  entryId: string;
  selections: InternalRemovalSelection[];
};

export type InternalRemovalPlan = InternalRemovalPlanRequest & {
  planId: string;
  filesToQuarantine: number;
  bytesToQuarantine: number;
  expiresAt: string;
};

export type InternalRemovalApplyRequest = {
  plan: InternalRemovalPlan;
  reason: string;
};

export type InternalRemovalUndoRequest = {
  recordIds: string[];
};

export type InternalRemovalResult = {
  review: InternalDuplicateReview;
  records: PageQuarantineRecord[];
};

export type GalleryPageDimension = {
  /** Immutable one-based source page number. */
  sourcePage: number;
  width?: number;
  height?: number;
};

export type GalleryDetail = GallerySummary & {
  related: GallerySummary[];
  pageDimensions: GalleryPageDimension[];
};

export type DownloadEntry = {
  linkedGalleryId?: number;
  entryId: string;
  galleryId: GalleryId;
  revision: number;
  state: DownloadState;
  progress?: number;
  attempt?: number;
  errorCode?: string;
  errorMessage?: string;
  errorRetryable?: boolean;
  reviewKind?: "gallery_duplicate" | "internal_pages";
  reviewId?: string;
  /** Creation and latest activity timestamps are used for Downloads daily grouping. */
  createdAt?: string;
  updatedAt?: string;
};

export type DownloadListRequest = {
  state?: DownloadState;
  query?: string;
  page: number;
  pageSize: number;
};

export type DownloadPage = {
  page: number;
  totalItems: number;
  entries: DownloadEntry[];
};

/** Locally persisted Downloads list metadata. Fields are optional for queued
 * jobs and legacy rows that have not yet been enriched from source metadata. */
export type DownloadLibraryGallery = {
  id: GalleryId;
  title?: string;
  artist?: string;
  artists?: string[];
  group?: string;
  pages?: number;
  language?: Language;
  publishedRank?: number;
  /** Omitted when no valid saved summary exists; [] is a known empty tag list. */
  tags?: string[];
};

export type DownloadLibraryItem = {
  gallery: DownloadLibraryGallery;
  download: DownloadEntry;
};

export type DownloadLibraryPage = {
  page: number;
  totalItems: number;
  items: DownloadLibraryItem[];
};

export type ReconcileIssue = {
  entryId: string;
  code: string;
  message: string;
  recoverable: boolean;
};

export type ReconcileReport = {
  inspectedArtifacts: number;
  verifiedArtifacts: number;
  resumedJobs: number;
  issues: ReconcileIssue[];
};

export type RemovalPlan = {
  planId: string;
  entryIds: string[];
  filesToQuarantine: number;
  bytesToQuarantine: number;
  expiresAt: string;
};

export type OpenResult = { opened: boolean; path?: string };

export type ActivityItem = {
  id: string;
  label: string;
  detail: string;
  severity: "neutral" | "info" | "warning" | "danger" | "success";
  progress?: number;
};
