import { LoadMoreButton } from "./ListNavigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { DownloadOverlapAutomationHistoryItem } from "../api/contracts";
import type { QueueSnapshot } from "../api/workConsole";
import { queueRemainingLabel } from "../state/queueRemainingLabel";
import type { DownloadState, Gallery, GalleryId } from "../core/types";
import { runningDownloadStates } from "../state/downloadCancellation";
import { linkedGalleryId } from "../state/downloadStatus";
import { DownloadProgressLabel } from "../state/downloadProgress";
import { FluentIcon } from "./FluentIcon";
import { GalleryProcessingBadge } from "./GalleryProcessingBadge";
import { splitGalleryTitle } from "./galleryCardLayout";
import type { DownloadOverlapContainmentGroup } from "../state/downloadOverlapContainment";
import { requiresManualOverlapApproval } from "../state/manualOverlapSequence";
import { loadAiView, type AiRow } from "../downloadOverlap/ai";
import type { ComparisonTarget } from "../downloadOverlap/comparisonPrefetch";
import { OverlapAiPanel } from "./OverlapAiPanel";
import { galleryCoverThumbnailKey, type ThumbnailClient } from "../thumbnail";
import { OverlapMergeHistory, type MergeHistoryItem } from "./OverlapMergeHistory";
import { ActivityAlbumPreview, editionText } from "./ActivityAlbumPreview";
import { DEFAULT_GALLERY_PREVIEW_WIDTH } from "../layout/galleryPreviewPresets";
import "./ActivityDrawer.css";

type ActivityDrawerProps = {
  coverCache?: ThumbnailClient;
  previewWidth?: number;
  queueEstimate?: QueueSnapshot | null;
  queueError?: string | null;
  queuePanel?: ReactNode;
  queueSummary?: ReactNode;
  containmentGroups?: DownloadOverlapContainmentGroup[];
  containmentLoading?: boolean;
  onReviewContainment?: (keeperId: GalleryId, reviewId: string) => void;
  open: boolean;
  galleries: Gallery[];
  sessionDownloads: SessionDownloadActivity[];
  automaticOverlapActivities?: AutomaticOverlapActivity[];
  automationHistory?: DownloadOverlapAutomationHistoryItem[];
  automationHistoryLoading?: boolean;
  automationHistoryError?: string | null;
  automationHistoryTotalItems?: number;
  automationHistoryUnacknowledgedItems?: number;
  automationHistoryPendingReviewIds?: ReadonlySet<string>;
  automationSequenceLoading?: boolean;
  applyingReviews?: ReadonlySet<string>;
  failedReviews?: ReadonlyMap<string, string>;
  danbooruActivities?: DanbooruSessionActivity[];
  duplicateExcludedGalleryIds?: ReadonlySet<GalleryId>;
  onClose: () => void;
  onReview: (id: GalleryId, following?: readonly ComparisonTarget[]) => void;
  onAiSettings?: () => void;
  analysisVersion?: string;
  onAiRows?: (rows?: readonly AiRow[]) => void;
  onOpenLinkedGallery?: (id: number) => void;
  onReviewOverlap?: (reviewId: string, galleryId: GalleryId) => void;
  onAcknowledgeAutomationHistory?: (reviewId: string) => void;
  onRestoreAutomationExclusions?: (reviewId: string, galleryIds: GalleryId[]) => void;
  onRetryAutomationHistory?: () => void;
  onLoadMoreAutomationHistory?: () => void;
  onStartAutomationSequence?: (reviewIds?: readonly string[]) => void;
  onMergeRestored?: (item: MergeHistoryItem) => void;
  onReviewAi?: (row: AiRow, following: readonly ComparisonTarget[]) => void;
  onRetry: (id: GalleryId) => void;
  onCancel: (id: GalleryId) => void;
  pendingEntryIds?: ReadonlySet<string>;
};

export type SessionDownloadActivity = {
  galleryId: GalleryId;
  occurredAt: number;
  state?: DownloadState;
};

export type AutomaticOverlapActivity = {
  id: string;
  reviewId: string;
  galleryId: GalleryId;
  existingId?: GalleryId;
  title: string;
  detail: string;
  occurredAt: number;
  state: "completed" | "failed";
};

export type DanbooruSessionActivity = {
  id: string;
  postId: number;
  title: string;
  detail: string;
  occurredAt: number;
  state: "completed" | "failed";
};

const RECENT_ACTIVITY_LIMIT = 50;
const sessionActivityGroups = ["검토", "해시 · 검증", "다운로드", "실패 · 중단", "완료"] as const;

const duplicateProcessedDetail = "중복 처리 완료 · 목록에서 제외";

// Separate decisions, image processing, transfers, stopped jobs, and finished work.
// Duplicate removal is finished unless the album has an active download again.
const sessionActivityPriority = (state: DownloadState, duplicateExcluded = false): number => {
  if (duplicateExcluded && !runningDownloadStates.has(state)) return 4;
  if (state === "review_required") return 0;
  if (state === "hashing" || state === "verifying") return 1;
  if (runningDownloadStates.has(state)) return 2;
  if (state === "failed" || state === "interrupted") return 3;
  return 4;
};

const stateDetail: Partial<Record<NonNullable<Gallery["download"]>["state"], string>> = {
  queued: "대기 중",
  resolving_metadata: "정보 확인 중",
  downloading: "다운로드 중",
  hashing: "해시 확인 중",
  verifying: "검증 중",
  retry_wait: "재시도 대기",
  review_required: "검토 필요",
  interrupted: "중단됨",
  failed: "실패",
  completed: "완료",
  quarantined: "격리 완료",
  cancelled: "취소 완료",
};

const downloadDetail = (download: NonNullable<Gallery["download"]>): string => {
  if (download.errorMessage) return download.errorMessage;
  if (download.state === "failed") return "다운로드 작업이 실패했습니다.";
  if (download.state === "interrupted") return "다운로드 작업이 중단되었습니다.";
  return stateDetail[download.state] ?? "다운로드 상태를 확인하고 있습니다.";
};

const automationReviewStateLabel: Record<DownloadOverlapAutomationHistoryItem["reviewState"], string> = {
  pending: "직접 검토 필요",
  resolved: "분류 완료",
  cancelled: "신규 판본 취소",
  stale: "상태 변경됨",
};

const automaticHistoryDetail = (item: DownloadOverlapAutomationHistoryItem): string => {
  const decisions = [
    item.removeExistingCount > 0 ? `기존 판본 ${item.removeExistingCount}개 제외` : "",
    item.removeIncomingCount > 0 ? `신규 판본 ${item.removeIncomingCount}개 제외` : "",
  ].filter(Boolean);
  return decisions.length > 0 ? `자동 분류 · ${decisions.join(" · ")}` : "자동 판본 분류 기록";
};

const formatOccurredAt = (occurredAt: string): string => {
  const timestamp = Date.parse(occurredAt);
  if (!Number.isFinite(timestamp)) return occurredAt;
  return new Intl.DateTimeFormat("ko-KR", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(timestamp);
};

// Snapshot only. Opening the history must never queue thumbnail requests or
// resurrect excluded media. The status icon remains if the blob is evicted.
function ActivityCover({ gallery, cache, children }: { gallery: Gallery; cache?: ThumbnailClient; children: ReactNode }) {
  const snapshot = cache?.getSnapshot(galleryCoverThumbnailKey(gallery));
  const asset = snapshot?.status === "resolved" ? snapshot.asset : null;
  if (asset?.kind !== "image" || !asset.url.startsWith("blob:")) return children;
  return <span className="activity-cover">
    <img key={asset.url} src={asset.url} alt="" decoding="async" onError={event => { event.currentTarget.hidden = true; }} />
    {children}
  </span>;
}

export function ActivityDrawer({
  coverCache,
  previewWidth = DEFAULT_GALLERY_PREVIEW_WIDTH,
  queueEstimate,
  queueError,
  queuePanel,
  queueSummary,
  containmentGroups = [],
  containmentLoading = false,
  onReviewContainment,
  open,
  galleries,
  sessionDownloads,
  automaticOverlapActivities = [],
  automationHistory = [],
  automationHistoryLoading = false,
  automationHistoryError = null,
  automationHistoryTotalItems = 0,
  automationHistoryPendingReviewIds = new Set(),
  automationSequenceLoading = false,
  applyingReviews,
  failedReviews,
  danbooruActivities = [],
  duplicateExcludedGalleryIds = new Set(),
  onClose,
  onReview,
  onOpenLinkedGallery,
  onReviewOverlap,
  onAcknowledgeAutomationHistory,
  onRestoreAutomationExclusions,
  onRetryAutomationHistory,
  onLoadMoreAutomationHistory,
  onStartAutomationSequence,
  onReviewAi,
  onMergeRestored,
  onAiRows,
  onAiSettings,
  analysisVersion,
  onRetry,
  onCancel,
  pendingEntryIds = new Set(),
}: ActivityDrawerProps) {
  const [section, setSection] = useState<"pending" | "history" | "merges">("pending");
  const [aiView, setAiView] = useState(loadAiView);
  const panel = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [activeSection, setActiveSection] = useState<"session" | "automation" | "queue">("session");

  useEffect(() => {
    if (open) window.requestAnimationFrame(() => closeButton.current?.focus());
  }, [open]);

  useEffect(() => {
    // Changing the budget, provider or key invalidates the current plan.
    const sync = () => {
      const { options } = loadAiView();
      setAiView(current => ({ ...current, options }));
    };
    window.addEventListener("atsumi-overlap-ai-options", sync);
    return () => window.removeEventListener("atsumi-overlap-ai-options", sync);
  }, []);

  if (!open) return null;
  const galleryById = new Map(galleries.map((gallery) => [gallery.id, gallery]));
  const downloadActivities = sessionDownloads.flatMap(({ galleryId, occurredAt }) => {
    const gallery = galleryById.get(galleryId);
    return gallery?.download ? [{
      kind: "download" as const,
      gallery,
      occurredAt,
      priority: sessionActivityPriority(gallery.download.state, duplicateExcludedGalleryIds.has(gallery.id)),
    }] : [];
  });
  const latestAutomaticActivities = [...automaticOverlapActivities]
    .sort((left, right) => right.occurredAt - left.occurredAt)
    .filter((activity, index, activities) =>
      activities.findIndex((candidate) => candidate.reviewId === activity.reviewId) === index);
  const allSessionActivities = [
    ...downloadActivities,
    ...latestAutomaticActivities.map((activity) => ({
      kind: "automatic-overlap" as const,
      activity,
      occurredAt: activity.occurredAt,
      priority: sessionActivityPriority(activity.state),
    })),
    ...danbooruActivities.map((activity) => ({
      kind: "danbooru" as const,
      activity,
      occurredAt: activity.occurredAt,
      priority: sessionActivityPriority(activity.state),
    })),
  ];
  // The drawer is a recent activity feed, not the complete download queue.
  // Take the newest window first so old unfinished jobs do not stay pinned forever.
  const feed = allSessionActivities
    .sort((left, right) => right.occurredAt - left.occurredAt)
    .slice(0, RECENT_ACTIVITY_LIMIT)
    .sort((left, right) => left.priority - right.priority || right.occurredAt - left.occurredAt);
  const feedGroups = sessionActivityGroups.map((label, priority) => ({
    label,
    priority,
    items: feed.filter((item) => item.priority === priority),
  })).filter((group) => group.items.length > 0);
  const needsReview = feedGroups.find(group => group.priority === 0)?.items.length ?? 0;
  const liveAutomaticByReviewId = new Map(latestAutomaticActivities.map((activity) => [activity.reviewId, activity]));
  const persistedReviewIds = new Set(automationHistory.map((item) => item.reviewId));
  const automationReviewRows = [
    ...automationHistory.map((item) => ({
      kind: "persisted" as const,
      item,
      live: liveAutomaticByReviewId.get(item.reviewId),
      occurredAt: Date.parse(item.occurredAt) || 0,
    })),
    ...latestAutomaticActivities
      .filter((activity) => !persistedReviewIds.has(activity.reviewId))
      .map((activity) => ({ kind: "live" as const, activity, occurredAt: activity.occurredAt })),
  ].sort((left, right) => right.occurredAt - left.occurredAt);

  const containment = (containmentGroups.length > 0 || containmentLoading) && (
        <section className="activity-containment-priority" aria-label="합본 우선 검토">
          <h3>합본 우선 검토</h3>
          {containmentLoading && <small role="status">연관 검토를 모으는 중…</small>}
          {containmentGroups.map((group) => (
            <article className="activity-item" key={group.keeper.galleryId}>
              <span className="activity-icon"><FluentIcon glyph="\uE8B7" /></span>
              <div data-activity-gallery={group.keeper.galleryId} data-album-title={group.keeper.title}><strong>{group.keeper.title}</strong><span>#{group.keeper.galleryId} · {group.keeper.pageCount}p · 포함 앨범 {group.items.length}개</span></div>
              <button type="button" className="text-button" disabled={containmentLoading}
                onClick={() => onReviewContainment?.(group.keeper.galleryId, group.items[0]!.review.reviewId)}>한 번에 검토</button>
            </article>
          ))}
        </section>
  );

  return (
    <aside
      ref={panel}
      id="activity-panel"
      className="activity-panel"
      aria-label="활동 기록"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose();
        }
      }}
    >
      {coverCache && <ActivityAlbumPreview panel={panel} galleries={galleryById} width={previewWidth} client={coverCache} />}
      <div className="sr-only" role="status" aria-live="polite">
        {feed.map((item) => {
          if (item.kind === "automatic-overlap") {
            return `${item.activity.title}: ${item.activity.detail}`;
          }
          if (item.kind === "danbooru") return `${item.activity.title}: ${item.activity.detail}`;
          const gallery = item.gallery;
          const processed = duplicateExcludedGalleryIds.has(gallery.id)
            && !runningDownloadStates.has(gallery.download!.state);
          return `${gallery.title}: ${processed ? duplicateProcessedDetail : downloadDetail(gallery.download!)}`;
        }).join(", ")}
      </div>
      <header>
        <div>
          <span className="eyebrow">ACTIVITY</span>
          <div className="activity-title-row">
            <h2>활동 기록</h2>
            <small className="activity-remaining" title="다운로드·해시·검증을 포함한 예상 시간">
              {queueRemainingLabel(queueEstimate, queueError)}
            </small>
          </div>
        </div>
        <button ref={closeButton} type="button" className="icon-button small" title="닫기" aria-label="활동 기록 닫기" onClick={onClose}>
          <FluentIcon glyph="\uE711" />
        </button>
      </header>
      {queueSummary}
      <nav className="activity-section-tabs" role="tablist" aria-label="활동 기록 분류">
        {queuePanel ? <button type="button" role="tab" aria-selected={activeSection === "queue"} className={`mini-command${activeSection === "queue" ? " is-active" : ""}`} onClick={() => setActiveSection("queue")}>대기 큐</button> : null}
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === "session"}
          aria-controls="activity-session-panel"
          className={`mini-command${activeSection === "session" ? " is-active" : ""}`}
          onClick={() => setActiveSection("session")}
        >다운로드 완료</button>
        <button
          type="button"
          role="tab"
          aria-selected={activeSection === "automation"}
          aria-controls="activity-automation-panel"
          className={`mini-command${activeSection === "automation" ? " is-active" : ""}`}
          onClick={() => setActiveSection("automation")}
        >
          판본 분석
        </button>
      </nav>
      <div className="activity-panel-content">
      {activeSection === "queue" ? queuePanel : null}
      {activeSection === "session" && containment}
      {activeSection === "session" ? <div id="activity-session-panel" role="tabpanel" className="activity-list">
        <div className="activity-session-summary">
          <span>최근 {feed.length}건</span>
          {needsReview > 0 && <strong title="이 목록에서 직접 판단이 필요한 작업">검토 필요 {needsReview}건</strong>}
        </div>
        {allSessionActivities.length > RECENT_ACTIVITY_LIMIT ? (
          <p className="activity-history-note" title="이전 작업은 대기 큐 또는 앨범 상세에서 확인·취소할 수 있습니다.">최근 {RECENT_ACTIVITY_LIMIT}개만 표시합니다.</p>
        ) : null}
        {feedGroups.map((group) => (
          <section key={group.priority} className="activity-state-group" aria-labelledby={`activity-state-${group.priority}`}>
            <h3 id={`activity-state-${group.priority}`} className="activity-state-heading">{group.label}</h3>
            {group.items.map((item, position) => {
              if (item.kind === "danbooru") {
                const { activity } = item;
                return (
                  <article key={activity.id} className={`activity-item${activity.state === "completed" ? " complete" : " warning"}`}>
                    <span className="activity-icon"><FluentIcon glyph={activity.state === "completed" ? "\uE73E" : "\uE7BA"} /></span>
                    <div>
                      <strong>{activity.title}</strong>
                      <span>{activity.detail}</span>
                      <small>Danbooru #{activity.postId}</small>
                    </div>
                  </article>
                );
              }
              if (item.kind === "automatic-overlap") {
                const { activity } = item;
                return (
                  <article
                    key={activity.id}
                    className={`activity-item automatic-overlap${activity.state === "completed" ? " complete" : " warning"}`}
                  >
                    <span className="activity-icon">
                      <FluentIcon glyph={activity.state === "completed" ? "\uE73E" : "\uE7BA"} />
                    </span>
                    <div data-activity-gallery={activity.galleryId} data-album-title={activity.title}>
                      <strong>{activity.title}</strong>
                      <span>{editionText(activity.detail, activity.existingId, activity.galleryId)}</span>
                      <small>자동 판본 분류 · {activity.state === "completed" ? "완료" : "실패"}</small>
                    </div>
                    <div className="activity-actions">
                      <button
                        type="button"
                        className="mini-command"
                        onClick={() => onReviewOverlap?.(activity.reviewId, activity.galleryId)}
                      >근거</button>
                    </div>
                  </article>
                );
              }
              const gallery = item.gallery;
              const download = gallery.download!;
              const linkedTarget = linkedGalleryId(download);
              const running = runningDownloadStates.has(download.state);
              const duplicateProcessed = duplicateExcludedGalleryIds.has(gallery.id) && !running;
              const complete = ["completed", "cancelled", "quarantined"].includes(download.state) || duplicateProcessed;
              const warning = !duplicateProcessed && ["review_required", "failed", "interrupted"].includes(download.state);
              const retryable = !linkedTarget && !duplicateProcessed && ["failed", "interrupted", "cancelled"].includes(download.state);
              const cancellable = !duplicateProcessed && (running || warning);
              const pending = pendingEntryIds.has(download.entryId);
              return (
                <article
                  key={download.entryId}
                  data-activity-gallery={gallery.id}
                  className={`activity-item${warning ? " warning" : ""}${complete ? " complete" : ""}${duplicateProcessed ? " duplicate-resolved" : ""}`}
                >
                  {duplicateProcessed ? <span className="activity-icon" role="img" title={duplicateProcessedDetail} aria-label={duplicateProcessedDetail}><FluentIcon glyph="\uE73E" /></span>
                    : <ActivityCover gallery={gallery} cache={download.state === "quarantined" || duplicateExcludedGalleryIds.has(gallery.id) ? undefined : coverCache}>
                        <GalleryProcessingBadge gallery={gallery} />
                      </ActivityCover>}
                  <div>
                    <strong title={gallery.title}>{splitGalleryTitle(gallery.title, gallery.subtitle).primary}</strong>
                    <span>{gallery.artist} · #{gallery.id}</span>
                    {!duplicateProcessed && (download.errorMessage || download.errorCode || download.attempt) ? (
                      <details className="activity-item-details">
                        <summary aria-label={`${gallery.title} 처리 상세`}>상세</summary>
                        <p>{editionText(downloadDetail(download))}</p>
                        <small>{download.attempt ? `시도 ${download.attempt} · ` : ""}{download.errorCode}</small>
                      </details>
                    ) : null}
                  </div>
                  <div className="activity-actions activity-download-actions">
                    <div className="activity-command-buttons">
                    {linkedTarget && onOpenLinkedGallery ? (
                      <button type="button" className="mini-command" data-activity-gallery={linkedTarget} onClick={() => onOpenLinkedGallery(linkedTarget)}>새 번호 #{linkedTarget}</button>
                    ) : null}
                    {!duplicateProcessed && download.state === "review_required" ? (
                      <button type="button" className="mini-command" disabled={pending} onClick={() => {
                        const following = group.items.slice(position + 1).flatMap(entry => {
                          if (entry.kind !== "download" || duplicateExcludedGalleryIds.has(entry.gallery.id)) return [];
                          const next = entry.gallery.download;
                          return next?.state === "review_required" && next.reviewKind === "gallery_duplicate"
                            && next.reviewId && !applyingReviews?.has(next.reviewId)
                            ? [{ reviewId: next.reviewId, incomingGalleryId: entry.gallery.id }] : [];
                        });
                        onReview(gallery.id, following);
                      }}>검토</button>
                    ) : null}
                    {retryable ? (
                      <button type="button" className="mini-command" disabled={pending} onClick={() => onRetry(gallery.id)}>재시도</button>
                    ) : null}
                    {cancellable ? (
                      <button type="button" className="mini-command" disabled={pending} onClick={() => onCancel(gallery.id)}>취소</button>
                    ) : null}
                    </div>
                    {!duplicateProcessed && running ? (
                      <DownloadProgressLabel gallery={gallery} />
                    ) : <small className="activity-outcome">{duplicateProcessed ? "중복 처리 완료" : linkedTarget ? "새 번호에 연결됨" : stateDetail[download.state]}</small>}
                  </div>
                </article>
              );
            })}
          </section>
        ))}
        {feed.length === 0 ? (
          <div className="activity-empty">
            <FluentIcon glyph="\uE823" />
            <strong>기록이 없습니다.</strong>
            <span>다운로드와 자동 처리가 여기에 표시됩니다.</span>
          </div>
        ) : null}
      </div> : activeSection === "automation" ? (
        <div id="activity-automation-panel" role="tabpanel" className="activity-list">
          {onStartAutomationSequence ? (
            <div className="activity-history-toolbar">
              {onReviewAi ? <>
                <button className="mini-command" type="button" aria-pressed={section === "pending"}
                  onClick={() => setSection("pending")}>검토 대기</button>
                <button className="mini-command" type="button" aria-pressed={section === "history"}
                  onClick={() => setSection("history")}>처리 기록</button>
              </> : <button type="button" className="mini-command" disabled={automationSequenceLoading || automationHistoryPendingReviewIds.size > 0}
                onClick={() => onStartAutomationSequence()} title="수기 판단이 필요한 다운로드만 순서대로 검토합니다.">
                {automationSequenceLoading ? <><span className="spinner" /> 검토 목록 준비 중…</> : <><FluentIcon glyph="\uE8FD" /> 검토 필요 목록</>}
              </button>}
              {onMergeRestored && <button className="mini-command" type="button" aria-pressed={section === "merges"}
                onClick={() => setSection("merges")}>병합 복구</button>}
            </div>
          ) : null}
          {section === "merges" && onMergeRestored ? <OverlapMergeHistory onRestored={onMergeRestored} />
            : section === "pending" && onReviewAi ? <>
              <OverlapAiPanel view={aiView} setView={setAiView} onReview={onReviewAi} onRows={onAiRows}
                onSettings={onAiSettings} analysisVersion={analysisVersion}
                applyingReviews={applyingReviews} failedReviews={failedReviews}
                onSequence={onStartAutomationSequence}
                sequenceBusy={automationSequenceLoading || automationHistoryPendingReviewIds.size > 0} />
              {containment}
            </> : <>
          {!onReviewAi && containment}
          <p className="activity-history-note" title="탐색·목록 제외만 해제하며 격리된 실제 파일은 복원하지 않습니다.">
            목록 복원 시 격리 파일은 복원되지 않습니다.
          </p>
          {automationReviewRows.map((row) => {
            if (row.kind === "live") {
              const { activity } = row;
              return (
                <article key={`live:${activity.reviewId}`} className={`activity-item automatic-overlap${activity.state === "completed" ? " complete" : " warning"}`}>
                  <span className="activity-icon"><FluentIcon glyph={activity.state === "completed" ? "\uE73E" : "\uE7BA"} /></span>
                  <div data-activity-gallery={activity.galleryId} data-album-title={activity.title}>
                    <strong>{activity.title}</strong>
                    <span>{editionText(activity.detail, activity.existingId, activity.galleryId)}</span>
                    <small>영구 기록 반영 대기</small>
                  </div>
                  <div className="activity-actions">
                    <button type="button" className="mini-command" onClick={() => onReviewOverlap?.(activity.reviewId, activity.galleryId)}>근거</button>
                  </div>
                </article>
              );
            }
            const { item, live } = row;
            const pending = automationHistoryPendingReviewIds.has(item.reviewId);
            const mutationBusy = pending || Boolean(applyingReviews?.size);
            const acknowledged = Boolean(item.acknowledgedAt);
            return (
              <article key={item.reviewId} className={`activity-item automatic-overlap activity-history-item${item.reviewState === "pending" || item.reviewState === "stale" ? " warning" : " complete"}`}>
                <span className="activity-icon"><FluentIcon glyph={item.reviewState === "pending" || item.reviewState === "stale" ? "\uE7BA" : "\uE73E"} /></span>
                <div data-activity-gallery={item.incomingGalleryId} data-album-title={item.title}>
                  <strong>{item.title}</strong>
                  <span>{editionText(live?.detail ?? automaticHistoryDetail(item), live?.existingId ??
                    (item.removeExistingCount === 1 ? item.removedGalleryIds.find(id => id !== item.incomingGalleryId) : undefined),
                    item.incomingGalleryId)}</span>
                  <small title={`${automationReviewStateLabel[item.reviewState]} · ${formatOccurredAt(item.occurredAt)}`}>{formatOccurredAt(item.occurredAt)}</small>
                </div>
                <div className="activity-actions automation-history-actions">
                  {acknowledged ? <span className="activity-resolution" role="img" aria-label="승인 완료" title="승인 완료"><FluentIcon glyph="\uE73E" /></span> : null}
                  <button type="button" className="mini-command" disabled={pending} onClick={() => onReviewOverlap?.(item.reviewId, item.incomingGalleryId)}>근거</button>
                  {!acknowledged && item.removedGalleryIds.length > 0 ? (
                    <button
                      type="button"
                      className="mini-command"
                      title="탐색·목록 제외만 해제합니다. 격리된 실제 파일은 복원하지 않습니다."
                      disabled={mutationBusy}
                      onClick={() => onRestoreAutomationExclusions?.(item.reviewId, item.removedGalleryIds)}
                    >복원</button>
                  ) : null}
                  {requiresManualOverlapApproval(item) ? (
                    <button type="button" className="mini-command" title="이 기록의 검토를 승인합니다. 남은 판본 판단은 그대로 유지됩니다." disabled={mutationBusy} onClick={() => onAcknowledgeAutomationHistory?.(item.reviewId)}>승인</button>
                  ) : null}
                </div>
              </article>
            );
          })}
          {automationHistoryLoading && automationReviewRows.length === 0 ? (
            <div className="activity-empty" role="status"><span className="spinner" /><strong>자동분류 기록을 불러오는 중입니다.</strong></div>
          ) : null}
          {automationHistoryError ? (
            <div className="activity-empty" role="alert">
              <FluentIcon glyph="\uE7BA" />
              <strong>자동분류 기록을 불러오지 못했습니다.</strong>
              <span>{automationHistoryError}</span>
              <button type="button" className="mini-command" onClick={onRetryAutomationHistory}>다시 시도</button>
            </div>
          ) : null}
          {!automationHistoryLoading && !automationHistoryError && automationReviewRows.length === 0 ? (
            <div className="activity-empty">
              <FluentIcon glyph="\uE823" />
              <strong>검토할 자동분류 기록이 없습니다.</strong>
              <span>자동 판본 분류 결과가 생기면 여기에 영구 보관됩니다.</span>
            </div>
          ) : null}
          {onLoadMoreAutomationHistory && automationHistory.length < automationHistoryTotalItems ? (
            <LoadMoreButton busy={automationHistoryLoading} onClick={onLoadMoreAutomationHistory} />
          ) : null}
          </>}
        </div>
      ) : null}
      </div>
    </aside>
  );
}
