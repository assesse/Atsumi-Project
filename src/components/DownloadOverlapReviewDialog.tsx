import { useDifferenceNavigation } from "./DifferenceNavigator";
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import type {
  DownloadOverlapAutomationHistoryItem,
  DownloadOverlapCandidate,
  DownloadOverlapDecisionAudit,
  DownloadOverlapDecisionRequest,
  DownloadOverlapGalleryRef,
  DownloadOverlapMergeRequest,
  DownloadOverlapPagePair,
  DownloadOverlapReview,
  SettingsSnapshot,
} from "../api/contracts";
import type { GalleryId } from "../core/types";
import {
  buildDownloadOverlapAlignment,
  filterDownloadOverlapAlignment,
  formatPageRanges,
  uniquePagesForSide,
  type DownloadOverlapPageVisibility,
} from "../downloadOverlap/alignment";
import { galleryPreviewPreset } from "../layout/galleryPreviewPresets";
import { selectMergePages, emptyMergeSelection, mergeOutputPages, type MergeSelection } from "../downloadOverlap/mergeSelection";
import "./OverlapMergeControls.css";
import { automaticUncensoredMerge, buildStrictOverlapPlan, DOWNLOAD_OVERLAP_AUTO_HELP } from "../state/downloadOverlapAuto";
import { isCompletedPairReview } from "../state/completedPairReview";
import {
  buildDownloadOverlapContainmentGroup,
  type DownloadOverlapContainmentGroup,
  type DownloadOverlapContainmentItem,
} from "../state/downloadOverlapContainment";
import { artifactPageThumbnailKey, overlapReviewPageThumbnailKey, type ThumbnailClient, type ThumbnailKey } from "../thumbnail";
import { FluentIcon } from "./FluentIcon";
import { GalleryThumbnail } from "./GalleryThumbnail";
import "./DownloadOverlapReviewDialog.css";
import { buildOverlapReviewGroup, overlapEvidenceKey } from "../downloadOverlap/groupReview";
import { useOverlapReviewSize } from "./overlapReviewViewport";
import type { EditionBatchHandler } from "../downloadOverlap/editionBatch";
import { OverlapGroupReview, type GroupPageRender, type GroupReviewDraft } from "./OverlapGroupReview";
import type { ComparisonHandoff } from "../downloadOverlap/useNextComparison";
import type { PageEvidenceLoader } from "../downloadOverlap/useGroupPageEvidence";
import { aiDetail, aiSuggestion, categoryLabels, type AiRow } from "../downloadOverlap/ai";
import { cachedFocus } from "../downloadOverlap/aiProposal";
import { requiresManualOverlapApproval } from "../state/manualOverlapSequence";

type Props = {
  aiFocus?: AiRow;
  handoff?: ComparisonHandoff;
  loadPageEvidence?: PageEvidenceLoader;
  completedPair?: boolean;
  processingCount?: number;
  failedCount?: number;
  onFailedReview?: () => void;
  open: boolean;
  review?: DownloadOverlapReview;
  loading?: boolean;
  error?: string | null;
  decisionPending?: boolean;
  automationHistoryItem?: DownloadOverlapAutomationHistoryItem;
  automationHistoryPending?: boolean;
  automationReviewSequence?: { position: number; total: number; canPrevious: boolean; canNext: boolean; manual?: boolean };
  containmentGroup?: DownloadOverlapContainmentGroup;
  relatedReviews?: readonly DownloadOverlapReview[];
  containmentLoading?: boolean;
  batchProgress?: { completed: number; total: number; failure?: string; completedKeys?: string[]; failedKey?: string };
  browserFixture?: boolean;
  autoMode?: SettingsSnapshot["downloadOverlapAutoMode"];
  previewWidth: number;
  thumbnailClient?: ThumbnailClient;
  onClose: () => void;
  onRetry: () => void;
  onRescan?: () => void;
  onDecision: (request: DownloadOverlapDecisionRequest) => void;
  onApplyContainmentBatch?: (itemKeys: string[]) => void;
  onApplyEditions?: EditionBatchHandler;
  preserveDraftOnHide?: boolean;
  onMergePages?: (request: DownloadOverlapMergeRequest) => void;
  onAcknowledgeAutomationHistory?: (reviewId: string) => void;
  onRestoreAutomationExclusions?: (reviewId: string, galleryIds: GalleryId[]) => void;
  onPreviousAutomationReview?: () => void;
  onNextAutomationReview?: () => void;
};

const relationLabel: Record<DownloadOverlapCandidate["relation"], string> = {
  near_equivalent: "거의 같은 판본",
  incoming_contains_existing: "신규 앨범 B가 기존 앨범 A를 포함",
  existing_contains_incoming: "기존 앨범 A가 신규 앨범 B를 포함",
  partial_overlap: "강한 부분 겹침",
  translation_edition: "번역·가공 판본으로 보이는 일치",
};

const percent = (value: number) => `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;

type ArtifactOutcome = "kept" | "excluded" | "pending" | "uncertain";

type ArtifactPresentation = {
  outcome: ArtifactOutcome;
  reason: string;
};

type ComparisonOutcome = {
  existing?: ArtifactPresentation;
  incoming?: ArtifactPresentation;
};

type AutomaticDecisionSnapshot = {
  candidateId?: string;
  incomingGalleryId?: number;
  existingGalleryId?: number;
  winner: "incoming" | "existing";
  preferenceReason:
    | "containment"
    | "complete_containment"
    | "omnibus_containment"
    | "uncensored"
    | "uncensored_merge"
    | "page_count"
    | "readability"
    | "latest"
    | "stable_existing";
  metrics?: {
    loserCoverage?: number;
    pageDifference?: number;
  };
};

const latestDecision = (
  review: DownloadOverlapReview,
  predicate: (decision: DownloadOverlapDecisionAudit) => boolean,
): DownloadOverlapDecisionAudit | undefined => {
  const decisions = review.decisions ?? [];
  for (let index = decisions.length - 1; index >= 0; index -= 1) {
    if (predicate(decisions[index]!)) return decisions[index];
  }
  return undefined;
};

const candidateDecisionAudit = (
  review: DownloadOverlapReview,
  candidate: DownloadOverlapCandidate,
): DownloadOverlapDecisionAudit | undefined => {
  const expectedAction = candidate.decision === "existing_removed"
    ? "remove_existing_continue"
    : candidate.decision === "keep_both"
      ? "keep_both_continue"
      : candidate.decision === "false_positive"
        ? "false_positive_continue"
        : null;
  if (!expectedAction) return undefined;
  return latestDecision(review, (decision) =>
    decision.candidateId === candidate.candidateId && decision.action === expectedAction);
};

const terminalIncomingAudit = (
  review: DownloadOverlapReview,
): DownloadOverlapDecisionAudit | undefined => latestDecision(review, (decision) =>
  decision.action === "remove_incoming");

const automaticDecisionSnapshot = (
  audit: DownloadOverlapDecisionAudit,
  review: DownloadOverlapReview,
  candidate: DownloadOverlapCandidate,
): AutomaticDecisionSnapshot | null => {
  if (audit.actor !== "automation" || !audit.featureSnapshotJson) return null;
  try {
    const parsed = JSON.parse(audit.featureSnapshotJson) as Record<string, unknown>;
    const winner = parsed.winner;
    const preferenceReason = parsed.preferenceReason;
    const expectedWinner = audit.action === "remove_existing_continue"
      ? "incoming"
      : audit.action === "remove_incoming"
        ? "existing"
        : null;
    if ((winner !== "incoming" && winner !== "existing")
      || winner !== expectedWinner
      || ![
        "containment",
        "complete_containment",
        "omnibus_containment",
        "uncensored",
        "uncensored_merge",
        "page_count",
        "readability",
        "latest",
        "stable_existing",
      ].includes(String(preferenceReason))) return null;
    if (typeof parsed.candidateId === "string" && parsed.candidateId !== candidate.candidateId) return null;
    if (typeof parsed.incomingGalleryId === "number"
      && parsed.incomingGalleryId !== Number(review.incoming.galleryId)) return null;
    if (typeof parsed.existingGalleryId === "number"
      && parsed.existingGalleryId !== Number(candidate.existing.galleryId)) return null;
    const rawMetrics = parsed.metrics;
    const metrics = typeof rawMetrics === "object" && rawMetrics !== null && !Array.isArray(rawMetrics)
      ? rawMetrics as Record<string, unknown>
      : undefined;
    return {
      ...(typeof parsed.candidateId === "string" ? { candidateId: parsed.candidateId } : {}),
      ...(typeof parsed.incomingGalleryId === "number" ? { incomingGalleryId: parsed.incomingGalleryId } : {}),
      ...(typeof parsed.existingGalleryId === "number" ? { existingGalleryId: parsed.existingGalleryId } : {}),
      winner,
      preferenceReason: preferenceReason as AutomaticDecisionSnapshot["preferenceReason"],
      ...(metrics ? {
        metrics: {
          ...(typeof metrics.loserCoverage === "number" ? { loserCoverage: metrics.loserCoverage } : {}),
          ...(typeof metrics.pageDifference === "number" ? { pageDifference: metrics.pageDifference } : {}),
        },
      } : {}),
    };
  } catch {
    return null;
  }
};

const automaticArtifactReason = (
  snapshot: AutomaticDecisionSnapshot,
  review: DownloadOverlapReview,
  candidate: DownloadOverlapCandidate,
  side: "existing" | "incoming",
): string => {
  const isWinner = snapshot.winner === side;
  const pageDifference = Math.max(
    0,
    Math.round(snapshot.metrics?.pageDifference
      ?? Math.abs(candidate.existing.pageCount - review.incoming.pageCount)),
  );
  const loserCoverage = snapshot.metrics?.loserCoverage
    ?? (snapshot.winner === "incoming" ? candidate.existingCoverage : candidate.incomingCoverage);
  switch (snapshot.preferenceReason) {
    case "uncensored_merge":
      return isWinner ? "무검열 페이지 병합 · 추가 페이지 유지" : "보존판에 무검열 페이지 제공 · 원본 보관";
    case "uncensored":
      return isWinner
        ? `무검열 표식 우선 · 신뢰도 ${percent(candidate.confidence)}`
        : "상대 판본의 무검열 표식 우선";
    case "page_count":
      return isWinner
        ? `추가 ${pageDifference}장 · 신뢰도 ${percent(candidate.confidence)}`
        : `상대 판본이 ${pageDifference}장 더 많음`;
    case "readability":
      return isWinner ? "말풍선 가독성 우선" : "상대 판본의 말풍선이 더 읽기 쉬움";
    case "latest":
      return isWinner ? "동일 조건 · 최신본 우선" : "상대 판본이 최신본";
    case "stable_existing":
      return isWinner ? "동일 조건 · 기존 보유본 우선" : "동일 조건 · 기존 보유본 우선";
    case "containment":
      return isWinner
        ? `상대 판본 ${percent(loserCoverage)} 포함`
        : `보존판에 ${percent(loserCoverage)} 포함`;
    case "complete_containment":
      return isWinner
        ? `완전 포함 · 상대 판본 ${percent(loserCoverage)} 포함`
        : `보존판에 모든 페이지 포함`;
    case "omnibus_containment":
      return isWinner
        ? `큰 합본 · 상대 판본 ${percent(loserCoverage)} 포함`
        : `큰 합본에 ${percent(loserCoverage)} 포함`;
  }
};

const artifactReason = (
  review: DownloadOverlapReview,
  candidate: DownloadOverlapCandidate,
  side: "existing" | "incoming",
  outcome: ArtifactOutcome,
): string => {
  if (outcome === "pending") return "남은 후보 검토 중";
  if (outcome === "uncertain") return "현재 상태 재확인 필요";

  const candidateAudit = candidateDecisionAudit(review, candidate);
  const incomingAudit = review.state === "cancelled"
    ? terminalIncomingAudit(review)
    : undefined;
  const terminalIncomingDecisionApplies = Boolean(incomingAudit)
    && review.state === "cancelled"
    && !(side === "existing" && outcome === "excluded");
  if (terminalIncomingDecisionApplies
    && incomingAudit?.candidateId
    && incomingAudit.candidateId !== candidate.candidateId) {
    return side === "incoming"
      ? "다른 후보 판정으로 신규 B 최종 제외"
      : "신규 B 최종 제외로 유지";
  }
  const audit = terminalIncomingDecisionApplies ? incomingAudit : candidateAudit;
  if (audit?.actor === "automation") {
    const snapshot = automaticDecisionSnapshot(audit, review, candidate);
    return snapshot
      ? automaticArtifactReason(snapshot, review, candidate, side)
      : `자동 판정 · 신뢰도 ${percent(candidate.confidence)}`;
  }
  if (audit?.action === "remove_existing_continue") {
    return side === "existing" ? "수동 제거 선택" : "기존 A 제거 후 계속";
  }
  if (audit?.action === "remove_incoming") {
    return side === "incoming" ? "수동 제거 선택" : "신규 B 제거 선택";
  }

  if (review.state !== "cancelled"
    && candidate.decision === "false_positive"
    && outcome === "kept") return "오탐 판정 · 둘 다 보존";
  if (review.state !== "cancelled"
    && candidate.decision === "keep_both"
    && outcome === "kept") return "둘 다 보존 선택";

  if (side === "existing" && candidate.decision === "existing_removed") {
    return "기존 제외 상태 반영";
  }
  if (side === "incoming" && review.state === "cancelled") return "신규 제거 판정";
  if (side === "existing" && review.state === "cancelled") return "신규 B 제거 후 유지";
  return outcome === "kept" ? "검토 완료" : "제외 판정";
};

const comparisonOutcome = (
  review: DownloadOverlapReview,
  candidate: DownloadOverlapCandidate,
): ComparisonOutcome | null => {
  const mergeAudit = latestDecision(review, (audit) => audit.candidateId === candidate.candidateId && audit.reasonCode === "uncensored_containment_merge_v1");
  const merged = mergeAudit && automaticDecisionSnapshot(mergeAudit, review, candidate);
  if (merged) return {
    existing: { outcome: merged.winner === "existing" ? "kept" : "excluded", reason: automaticArtifactReason(merged, review, candidate, "existing") },
    incoming: { outcome: merged.winner === "incoming" ? "kept" : "excluded", reason: automaticArtifactReason(merged, review, candidate, "incoming") },
  };
  const incomingOutcome: ArtifactOutcome | undefined = review.state === "resolved"
    ? "kept"
    : review.state === "cancelled"
      ? "excluded"
      : candidate.decision
        ? review.state === "pending" ? "pending" : "uncertain"
        : undefined;
  const existingOutcome: ArtifactOutcome | undefined = candidate.decision === "existing_removed"
    ? "excluded"
    : candidate.decision === "keep_both" || candidate.decision === "false_positive"
      ? "kept"
      : review.state === "cancelled"
        ? "kept"
        : undefined;

  if (!existingOutcome && !incomingOutcome) return null;
  return {
    ...(existingOutcome ? {
      existing: {
        outcome: existingOutcome,
        reason: artifactReason(review, candidate, "existing", existingOutcome),
      },
    } : {}),
    ...(incomingOutcome ? {
      incoming: {
        outcome: incomingOutcome,
        reason: artifactReason(review, candidate, "incoming", incomingOutcome),
      },
    } : {}),
  };
};

const candidateOutcomeLabel = (
  review: DownloadOverlapReview,
  candidate: DownloadOverlapCandidate,
): { label: string; tone: "kept" | "excluded" | "pending" } | null => {
  const outcome = comparisonOutcome(review, candidate);
  if (!outcome) return null;
  if (outcome.existing?.outcome === "excluded" && outcome.incoming?.outcome === "kept") {
    return { label: "A 제외", tone: "excluded" };
  }
  if (outcome.existing?.outcome === "kept" && outcome.incoming?.outcome === "excluded") {
    return { label: "B 제외", tone: "excluded" };
  }
  if (outcome.existing?.outcome === "kept" && outcome.incoming?.outcome === "kept") {
    return {
      label: candidate.decision === "false_positive" ? "오탐 · 둘 다 유지" : "둘 다 유지",
      tone: "kept",
    };
  }
  if (outcome.existing?.outcome === "excluded" && outcome.incoming?.outcome === "excluded") {
    return { label: "둘 다 제외", tone: "excluded" };
  }
  if (outcome.incoming?.outcome === "pending") {
    return {
      label: outcome.existing?.outcome === "excluded" ? "A 제외 · 계속 검토" : "A 유지 · 계속 검토",
      tone: "pending",
    };
  }
  if (outcome.incoming?.outcome === "uncertain") {
    return {
      label: outcome.existing?.outcome === "excluded" ? "A 제외 · 상태 확인" : "A 유지 · 상태 확인",
      tone: "pending",
    };
  }
  return outcome.incoming?.outcome === "kept" ? { label: "B 유지", tone: "kept" } : null;
};

type PageHoverPreview = {
  anchor: HTMLElement;
  portalHost: HTMLDialogElement;
  thumbnailKey: ThumbnailKey;
  alt: string;
  caption: string;
  identity: string;
};

type PreviewDimensions = { width: number; height: number };

const HOVER_PREVIEW_GAP = 12;
const HOVER_PREVIEW_MARGIN = 10;

const hoverPreviewLayout = (
  preview: PageHoverPreview,
  desiredWidth: number,
  intrinsic: PreviewDimensions,
) => {
  const viewport = {
    left: 0,
    top: 0,
    right: Math.max(1, window.innerWidth),
    bottom: Math.max(1, window.innerHeight),
  };
  const dialogRect = preview.portalHost.getBoundingClientRect();
  const hasDialogBounds = dialogRect.width > 0 && dialogRect.height > 0;
  const bounds = hasDialogBounds ? {
    left: Math.max(viewport.left, dialogRect.left),
    top: Math.max(viewport.top, dialogRect.top),
    right: Math.min(viewport.right, dialogRect.right),
    bottom: Math.min(viewport.bottom, dialogRect.bottom),
  } : viewport;
  const availableWidth = Math.max(1, bounds.right - bounds.left - HOVER_PREVIEW_MARGIN * 2);
  const availableHeight = Math.max(1, bounds.bottom - bounds.top - HOVER_PREVIEW_MARGIN * 2);
  const aspectRatio = intrinsic.width > 0 && intrinsic.height > 0
    ? intrinsic.width / intrinsic.height
    : 2 / 3;
  let width = Math.min(desiredWidth, availableWidth);
  let height = width / aspectRatio;
  if (height > availableHeight) {
    height = availableHeight;
    width = height * aspectRatio;
  }

  const anchor = preview.anchor.getBoundingClientRect();
  const minimumLeft = bounds.left + HOVER_PREVIEW_MARGIN;
  const maximumLeft = bounds.right - HOVER_PREVIEW_MARGIN - width;
  const preferredRight = anchor.right + HOVER_PREVIEW_GAP;
  const preferredLeft = anchor.left - HOVER_PREVIEW_GAP - width;
  const left = preferredRight + width <= bounds.right - HOVER_PREVIEW_MARGIN
    ? preferredRight
    : preferredLeft >= minimumLeft
      ? preferredLeft
      : Math.max(minimumLeft, Math.min(anchor.left + anchor.width / 2 - width / 2, maximumLeft));
  const minimumTop = bounds.top + HOVER_PREVIEW_MARGIN;
  const maximumTop = bounds.bottom - HOVER_PREVIEW_MARGIN - height;
  const top = Math.max(
    minimumTop,
    Math.min(anchor.top + anchor.height / 2 - height / 2, maximumTop),
  );

  return { left, top, width, height };
};

function PageHoverPreviewLayer({ preview, previewWidth, thumbnailClient }: {
  preview: PageHoverPreview;
  previewWidth: number;
  thumbnailClient?: ThumbnailClient;
}) {
  const [intrinsic, setIntrinsic] = useState<PreviewDimensions>({ width: 2, height: 3 });
  const [, setLayoutRevision] = useState(0);
  const normalizedPreviewWidth = galleryPreviewPreset(previewWidth).width;
  const layout = hoverPreviewLayout(preview, normalizedPreviewWidth, intrinsic);
  const handleTerminalSnapshot = useCallback((snapshot: {
    status: "resolved" | "error";
    width?: number;
    height?: number;
  }) => {
    const width = snapshot.width;
    const height = snapshot.height;
    if (snapshot.status !== "resolved" || !width || !height) return;
    setIntrinsic((current) => current.width === width && current.height === height
      ? current
      : { width, height });
  }, []);

  useLayoutEffect(() => {
    const refresh = () => setLayoutRevision((revision) => revision + 1);
    window.addEventListener("resize", refresh);
    document.addEventListener("scroll", refresh, true);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(refresh) : null;
    observer?.observe(preview.anchor);
    observer?.observe(preview.portalHost);
    return () => {
      window.removeEventListener("resize", refresh);
      document.removeEventListener("scroll", refresh, true);
      observer?.disconnect();
    };
  }, [preview.anchor, preview.portalHost]);

  return (
    <GalleryThumbnail
      className="download-overlap-page-hover-preview"
      thumbnailKey={preview.thumbnailKey}
      consumer="review"
      priority="critical"
      client={thumbnailClient}
      alt={preview.alt}
      aria-hidden="true"
      data-preview-width={normalizedPreviewWidth}
      onTerminalSnapshot={handleTerminalSnapshot}
      style={{
        position: "fixed",
        left: layout.left,
        top: layout.top,
        width: layout.width,
        height: layout.height,
      }}
    >
      <span className="download-overlap-page-hover-caption">{preview.caption}</span>
    </GalleryThumbnail>
  );
}

type ReviewImageContext = Pick<DownloadOverlapReview, "reviewId" | "revision">;

const reviewPageKey = (review: ReviewImageContext, candidateId: string, side: "existing" | "incoming", entryId: string, page: number, fallbackIndex: number): ThumbnailKey =>
  isCompletedPairReview(review.reviewId)
    ? artifactPageThumbnailKey(entryId, page, fallbackIndex)
    : overlapReviewPageThumbnailKey(review.reviewId, candidateId, review.revision, side, page, fallbackIndex);

function ArtifactSummary({ gallery, review, candidateId, side, label, page, presentation, thumbnailClient }: {
  gallery: DownloadOverlapGalleryRef;
  review: ReviewImageContext;
  candidateId: string;
  side: "existing" | "incoming";
  label: string;
  page: number;
  presentation?: ArtifactPresentation;
  thumbnailClient?: ThumbnailClient;
}) {
  const outcome = presentation?.outcome;
  const thumbnailKey = useMemo(() => reviewPageKey(review, candidateId, side, gallery.entryId, page, Number(gallery.galleryId) % 6),
    [review.reviewId, review.revision, candidateId, side, gallery.entryId, gallery.galleryId, page]);
  const outcomeLabel = outcome === "kept"
    ? "이 검토에서 보존"
    : outcome === "excluded"
      ? "이 검토에서 제외"
      : outcome === "pending"
        ? "검토 계속 중"
        : outcome === "uncertain"
          ? "상태 확인 필요"
          : null;
  return (
    <article
      className={`download-overlap-artifact${outcome ? ` is-${outcome}` : ""}`}
      aria-label={`${label}${outcomeLabel ? ` · ${outcomeLabel}` : ""}${presentation?.reason ? ` · 근거 ${presentation.reason}` : ""}`}
    >
      <GalleryThumbnail
        className="download-overlap-cover"
        thumbnailKey={thumbnailKey}
        consumer="review"
        priority="critical"
        client={thumbnailClient}
        alt={`${gallery.title} ${page}페이지`}
      />
      <div>
        <div className="download-overlap-artifact-label-row">
          <strong className="download-overlap-edition-label">{label}</strong>
          {outcomeLabel ? (
            <span className={`download-overlap-artifact-outcome is-${outcome}`}>
              <FluentIcon glyph={outcome === "kept" ? "\uE73E" : outcome === "excluded" ? "\uE711" : "\uE7BA"} />
              {outcomeLabel}
            </span>
          ) : null}
        </div>
        {presentation?.reason ? (
          <p className="download-overlap-artifact-reason">
            <span>근거</span>
            {presentation.reason}
          </p>
        ) : null}
        <strong className="download-overlap-artifact-title">{gallery.title}</strong>
        <span>{gallery.artists.join(", ") || "작가 정보 없음"}</span>
        <span>#{gallery.galleryId} · {gallery.pageCount}p</span>
      </div>
    </article>
  );
}

type MergePageSide = DownloadOverlapMergeRequest["sourceSide"];
type PageMergeSelection = {
  reviewId: string;
  reviewRevision: number;
  candidateId: string;
  evidence?: string;
  pages: MergeSelection;
  anchor: { side: MergePageSide; page: number };
};

function PageCell({ displayLabel, displayMatch, entryId, review, candidateId, page, side, pair, index, visible = true, mergeEnabled, mergeDisabled, mergeSourceBlocked, mergeSelection, thumbnailClient, onPreviewOpen, onPreviewClose, onMergeToggle }: {
  displayLabel?: string;
  displayMatch?: GroupPageRender["displayMatch"];
  entryId: string;
  review: ReviewImageContext;
  candidateId: string;
  page?: number;
  side: MergePageSide;
  pair?: DownloadOverlapPagePair;
  index: number;
  visible?: boolean;
  mergeEnabled?: boolean;
  mergeDisabled?: boolean;
  mergeSourceBlocked?: boolean;
  mergeSelection?: PageMergeSelection | null;
  thumbnailClient?: ThumbnailClient;
  onPreviewOpen: (preview: PageHoverPreview) => void;
  onPreviewClose: () => void;
  onMergeToggle?: (side: MergePageSide, page: number, pair?: DownloadOverlapPagePair, range?: boolean) => void;
}) {
  const thumbnailKey = useMemo(() => page ? reviewPageKey(review, candidateId, side, entryId, page, index) : null,
    [review.reviewId, review.revision, candidateId, side, entryId, page, index]);
  // Keep the counterpart in its original row/column without loading hidden images.
  if (!visible) return <div className="download-overlap-page-cell is-filtered" aria-hidden="true" />;
  if (!page || !thumbnailKey) {
    const label = displayMatch?.pending ? "대응 확인 중" : displayMatch?.unverified ? "대응 미확인" : "대응 없음";
    return <div className="download-overlap-page-cell is-gap" role="img"
      aria-label={(displayLabel ?? (side === "existing" ? "기존 A" : "신규 B")) + " 빈칸 · " + label}
      title="이 열에 대응하는 페이지를 찾지 못했습니다."><span>{displayMatch ? label : "—"}</span></div>;
  }
  const matched = displayMatch?.matched ?? Boolean(pair);
  const uncertain = displayMatch?.pending || displayMatch?.unverified;
  const finding = displayMatch?.advice?.label ?? (displayMatch?.ai ? "AI 일치" : displayMatch?.scene ? "같은 장면" : displayMatch?.extra ? "후기·광고" : null);
  const matchLabel = displayMatch?.advice?.detail ?? finding ?? (displayMatch ? (displayMatch.matched ? (displayMatch.counterparts?.join(" · ") ?? "직접 대응 확인") + (displayMatch.reordered ? " · 순서 다름" : "")
    : displayMatch.pending ? "페이지 대응 확인 중" : displayMatch.unverified ? "페이지 대응 미확인" : "현재 비교 판본에서 대응 없음") : pair
    ? pair.exactSha256 ? "SHA-256 일치" : `시각 ${percent(pair.visualSimilarity)}`
    : "이 판본에만 있음");
  const sideLabel = displayLabel ?? (side === "existing" ? "기존 A" : "신규 B");
  const selected = mergeSelection?.pages[side].includes(page);
  const opposite = pair && mergeSelection?.pages[side === "existing" ? "incoming" : "existing"].includes(
    side === "existing" ? pair.incomingSourcePage : pair.existingSourcePage);
  const mergeState = selected ? "source" : opposite ? "target" : undefined;
  const sideLocked = false;
  const mergeLabel = selected ? " · 보존 선택됨" : opposite ? " · 반대쪽 선택됨"
    : mergeEnabled ? " · Ctrl+클릭 선택 · Shift+클릭 범위 선택" : "";
  return (
    <GalleryThumbnail
      className={`download-overlap-page-cell ${matched ? "is-matched" : uncertain ? "is-unverified" : "is-unique"}${mergeEnabled && !mergeSourceBlocked ? " can-merge" : ""}${mergeEnabled && mergeSourceBlocked ? " is-merge-source-blocked" : ""}${sideLocked ? " is-merge-side-locked" : ""}${mergeState ? ` is-merge-${mergeState}` : ""}`}
      thumbnailKey={thumbnailKey}
      consumer="review"
      eager={Boolean(displayMatch && thumbnailClient && thumbnailClient.getSnapshot(thumbnailKey).status !== "idle")}
      priority={index < 6 ? "visible" : "prefetch"}
      client={thumbnailClient}
      alt={`${sideLabel} ${page}페이지`}
      aria-label={`${sideLabel} ${page}페이지 · ${matchLabel}${mergeLabel}`}
      data-merge-state={mergeState}
      data-page-verdict={displayMatch?.advice?.category}
      onClick={(event) => {
        if ((!event.ctrlKey && !event.shiftKey) || event.button !== 0 || !mergeEnabled || mergeDisabled) return;
        event.preventDefault();
        event.stopPropagation();
        onMergeToggle?.(side, page, pair, event.shiftKey);
      }}
      onMouseEnter={(event) => {
        const portalHost = event.currentTarget.closest("dialog");
        if (!portalHost) return;
        onPreviewOpen({
          anchor: event.currentTarget,
          portalHost,
          thumbnailKey,
          alt: `${sideLabel} ${page}페이지 확대 미리보기`,
          caption: `${sideLabel} ${page}p · ${matchLabel}`,
          identity: `${side}:${entryId}:${page}`,
        });
      }}
      onMouseLeave={onPreviewClose}
    >
      {mergeState ? <span className="download-overlap-page-merge-state">{mergeState === "source" ? "보존" : "미선택"}</span> : null}
      <span className="download-overlap-page-number">{sideLabel} {page}p</span>
      <span className="download-overlap-page-status" title={matchLabel}>{finding ?? (matched ? <>{displayMatch?.partial ? "일부 일치" : "일치"}{displayMatch?.reordered ? <span aria-label="순서 다름" title="원본 페이지 순서 다름"> ↔</span> : null}</> : displayMatch?.pending ? "확인 중" : displayMatch?.unverified ? "미확인" : displayMatch ? "추가 후보" : "추가")}</span>
    </GalleryThumbnail>
  );
}

function PageAlignment({ candidate, review, incoming, previewWidth, mergeEnabled = false, mergeDisabled = false, mergeSelection, mergeHint, thumbnailClient, onMergeToggle }: {
  candidate: DownloadOverlapCandidate;
  review: ReviewImageContext;
  incoming: DownloadOverlapGalleryRef;
  previewWidth: number;
  mergeEnabled?: boolean;
  mergeDisabled?: boolean;
  mergeSelection?: PageMergeSelection | null;
  mergeHint?: string | null;
  thumbnailClient?: ThumbnailClient;
  onMergeToggle?: (side: MergePageSide, page: number, pair?: DownloadOverlapPagePair, range?: boolean) => void;
}) {
  const [hoverPreview, setHoverPreview] = useState<PageHoverPreview | null>(null);
  const [pageVisibility, setPageVisibility] = useState<DownloadOverlapPageVisibility>({
    matched: true, unique: true, gap: true,
  });
  const columns = useMemo(
    () => buildDownloadOverlapAlignment(candidate, incoming.pageCount),
    [candidate, incoming.pageCount],
  );
  const visibleColumns = useMemo(
    () => filterDownloadOverlapAlignment(columns, pageVisibility),
    [columns, pageVisibility],
  );
  const scroller = useRef<HTMLDivElement>(null);
  const differences = useMemo(() => new Set(columns.filter(column => !column.pair)), [columns]);
  const visible = useMemo(() => visibleColumns.map(item => item.column), [visibleColumns]);
  const navigation = useDifferenceNavigation({
    scope: JSON.stringify([review.reviewId, candidate.candidateId, incoming.entryId]),
    columns, visible, differences,
    // 82px cells, 7px gap, 72px sticky label and 10px scroll padding per edge.
    scroller, stride: 89, fixedWidth: 99, onMove: () => setHoverPreview(null),
  });
  const hiddenSelectionCount = useMemo(() => {
    if (!mergeSelection) return 0;
    const existing = new Set(visibleColumns.filter((item) => item.existingVisible).map((item) => item.column.existingPage));
    const incoming = new Set(visibleColumns.filter((item) => item.incomingVisible).map((item) => item.column.incomingPage));
    return mergeSelection.pages.existing.filter((page) => !existing.has(page)).length
      + mergeSelection.pages.incoming.filter((page) => !incoming.has(page)).length;
  }, [visibleColumns, mergeSelection]);
  const existingUnique = uniquePagesForSide(columns, "existing");
  const incomingUnique = uniquePagesForSide(columns, "incoming");
  const gridStyle = { "--overlap-page-columns": visibleColumns.length } as CSSProperties;

  useEffect(() => setHoverPreview(null), [candidate.candidateId, incoming.entryId]);

  return (
    <>
      <section className="download-overlap-page-map" aria-labelledby="download-overlap-page-map-title">
        <header>
          <div>
            <strong id="download-overlap-page-map-title">판본 페이지 정렬 · {candidate.pagePairs.length}쌍 일치</strong>
            <span>
              기존 A에만 {formatPageRanges(existingUnique)} · {existingUnique.length}장
              <b aria-hidden="true"> / </b>
              신규 B에만 {formatPageRanges(incomingUnique)} · {incomingUnique.length}장
            </span>
          </div>
          <div className="download-overlap-page-legend" role="group" aria-label="페이지 표시 필터">
            {([
              ["matched", "일치"],
              ["unique", "한쪽에만 있음"],
              ["gap", "대응 없음"],
            ] as const).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                className={`download-overlap-page-filter is-${kind}`}
                aria-pressed={pageVisibility[kind]}
                title={`${label} ${pageVisibility[kind] ? "숨기기" : "표시하기"}`}
                onClick={() => {
                  setHoverPreview(null);
                  navigation.changeFilters(() => setPageVisibility({ ...pageVisibility, [kind]: !pageVisibility[kind] }));
                }}
              >{label}</button>
            ))}
          </div>
        </header>
        {mergeEnabled ? (
          <div className={`download-overlap-merge-guide${mergeHint ? " has-message" : ""}`} role={mergeHint ? "alert" : "note"}>
            <FluentIcon glyph={mergeHint ? "\uE7BA" : "\uE946"} />
            <span>
              {mergeHint ?? "Ctrl+클릭으로 보존할 페이지 선택 · Shift+클릭으로 범위 선택 · 대응 페이지는 A/B 중 하나만 선택"}
            </span>
          </div>
        ) : null}
        {hiddenSelectionCount > 0 ? (
          <div className="download-overlap-hidden-selection" role="status" title="숨긴 페이지도 선택과 병합에 포함됩니다.">
            선택 {hiddenSelectionCount}장 숨김
          </div>
        ) : null}
        {navigation.navigator()}
        <div className="download-overlap-alignment-scroll" ref={scroller}
          onScroll={event => { navigation.onScroll(event.currentTarget.scrollLeft); setHoverPreview(null); }}
          data-thumbnail-scroll-root tabIndex={0} aria-label="기존 A와 신규 B 페이지 정렬표">
          {visibleColumns.length ? <div className="download-overlap-alignment-grid" style={gridStyle}>
            <strong className="download-overlap-row-label">기존 A</strong>
            {visibleColumns.map(({ column, sourceIndex, existingVisible }) => (
              <PageCell key={`existing:${column.key}`} review={review} candidateId={candidate.candidateId} entryId={candidate.existing.entryId} page={column.existingPage} side="existing" pair={column.pair} index={sourceIndex} visible={existingVisible} mergeEnabled={mergeEnabled} mergeDisabled={mergeDisabled} mergeSelection={mergeSelection} thumbnailClient={thumbnailClient} onPreviewOpen={setHoverPreview} onPreviewClose={() => setHoverPreview(null)} onMergeToggle={onMergeToggle} />
            ))}
            <strong className="download-overlap-row-label">신규 B</strong>
            {visibleColumns.map(({ column, sourceIndex, incomingVisible }) => (
              <PageCell key={`incoming:${column.key}`} review={review} candidateId={candidate.candidateId} entryId={incoming.entryId} page={column.incomingPage} side="incoming" pair={column.pair} index={sourceIndex} visible={incomingVisible} mergeEnabled={mergeEnabled} mergeDisabled={mergeDisabled} mergeSelection={mergeSelection} thumbnailClient={thumbnailClient} onPreviewOpen={setHoverPreview} onPreviewClose={() => setHoverPreview(null)} onMergeToggle={onMergeToggle} />
            ))}
          </div> : <p className="download-overlap-page-filter-empty">표시할 페이지가 없습니다.</p>}
        </div>
      </section>
      {hoverPreview ? createPortal(
        <PageHoverPreviewLayer
          key={hoverPreview.identity}
          preview={hoverPreview}
          previewWidth={previewWidth}
          thumbnailClient={thumbnailClient}
        />,
        hoverPreview.portalHost,
      ) : null}
    </>
  );
}

const pairedPages = (
  item: DownloadOverlapContainmentItem,
  side: "keeper" | "excluded",
): number[] => {
  const useIncoming = side === "keeper"
    ? item.keeperIsIncoming
    : !item.keeperIsIncoming;
  return item.candidate.pagePairs.map((pair) => useIncoming
    ? pair.incomingSourcePage
    : pair.existingSourcePage);
};

const containmentCoverage = (item: DownloadOverlapContainmentItem): number => (
  item.keeperIsIncoming
    ? item.candidate.existingCoverage
    : item.candidate.incomingCoverage
);

function ContainmentCandidateRow({ item, keeper, selected, processed, disabled, previewWidth, thumbnailClient, onSelected }: {
  item: DownloadOverlapContainmentItem;
  keeper: DownloadOverlapGalleryRef;
  selected: boolean;
  processed: boolean;
  disabled: boolean;
  previewWidth: number;
  thumbnailClient?: ThumbnailClient;
  onSelected: (selected: boolean) => void;
}) {
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const excludedPages = pairedPages(item, "excluded");
  const keeperPages = pairedPages(item, "keeper");
  const previewPage = excludedPages[0] ?? 1;
  const thumbnailKey = useMemo(() => reviewPageKey(item.review, item.candidate.candidateId, item.keeperIsIncoming ? "existing" : "incoming", item.excluded.entryId, previewPage, Number(item.excluded.galleryId) % 6),
    [item.review.reviewId, item.review.revision, item.candidate.candidateId, item.keeperIsIncoming, item.excluded.entryId, item.excluded.galleryId, previewPage]);
  const actionLabel = item.action === "remove_existing_continue"
    ? "기존 A 제외 · 완료본은 격리"
    : "신규 B 제외 · 검토 staging 취소";

  return (
    <article className={`download-overlap-containment-item${selected ? " is-selected" : ""}${processed ? " is-processed" : ""}`}>
      <label className="download-overlap-containment-check">
        <input
          type="checkbox"
          checked={selected}
          disabled={disabled || processed}
          onChange={(event) => onSelected(event.currentTarget.checked)}
        />
        <span className="download-overlap-containment-checkmark" aria-hidden="true"><FluentIcon glyph="\uE73E" /></span>
        <span className="sr-only">#{item.excluded.galleryId} 제외 대상으로 선택</span>
      </label>
      <GalleryThumbnail
        className="download-overlap-containment-cover"
        thumbnailKey={thumbnailKey}
        consumer="review"
        priority="visible"
        client={thumbnailClient}
        alt={`${item.excluded.title} 대표 페이지`}
      />
      <div className="download-overlap-containment-copy">
        <div className="download-overlap-containment-heading">
          <span className="download-overlap-containment-exclude"><FluentIcon glyph="\uE711" /> 제외 대상</span>
          <strong>{item.excluded.title}</strong>
          <small>#{item.excluded.galleryId}</small>
        </div>
        <div className="download-overlap-containment-facts" aria-label={`포함률 ${percent(containmentCoverage(item))}, 제외 ${item.excluded.pageCount}페이지, 보존 ${keeper.pageCount}페이지`}>
          <span><b>완전 포함 검증</b> {percent(containmentCoverage(item))}</span>
          <span><b>분량</b> {item.excluded.pageCount}p → 합본 {keeper.pageCount}p</span>
          <span><b>대응</b> 제외본 {formatPageRanges(excludedPages)} · 합본 {formatPageRanges(keeperPages)}</span>
        </div>
        <div className="download-overlap-containment-row-actions">
          <span>{processed ? "처리 완료" : actionLabel}</span>
          <button
            type="button"
            className="text-button"
            aria-expanded={evidenceOpen}
            onClick={() => setEvidenceOpen((current) => !current)}
          >
            {evidenceOpen ? "페이지 근거 접기" : "페이지 근거 보기"}
          </button>
        </div>
      </div>
      {evidenceOpen ? (
        <div className="download-overlap-containment-evidence">
          <PageAlignment
            review={item.review}
            candidate={item.candidate}
            incoming={item.review.incoming}
            previewWidth={previewWidth}
            thumbnailClient={thumbnailClient}
          />
        </div>
      ) : null}
    </article>
  );
}

function ContainmentBatchReview({ group, ambiguousCandidates, loading, disabled, error, progress, previewWidth, thumbnailClient, selectionOverrides, onSelectionOverride, onReviewCandidate, onApply }: {
  group?: DownloadOverlapContainmentGroup;
  ambiguousCandidates: DownloadOverlapCandidate[];
  loading: boolean;
  disabled: boolean;
  error?: string | null;
  progress?: { completed: number; total: number; failure?: string; completedKeys?: string[]; failedKey?: string };
  previewWidth: number;
  thumbnailClient?: ThumbnailClient;
  selectionOverrides: ReadonlyMap<string, boolean>;
  onSelectionOverride: (key: string, selected: boolean) => void;
  onReviewCandidate: (candidateId: string) => void;
  onApply?: (itemKeys: string[]) => void;
}) {
  const [submittedKeys, setSubmittedKeys] = useState<string[]>([]);
  const keeperKey = group?.keeper.entryId ?? null;
  useEffect(() => setSubmittedKeys([]), [keeperKey]);

  if (loading && !group) {
    return (
      <section className="download-overlap-containment" aria-labelledby="download-overlap-containment-title" aria-busy="true">
        <header><div><span className="eyebrow">COMBINED EDITION</span><h3 id="download-overlap-containment-title">합본 포함 검토</h3></div></header>
        <div className="download-overlap-containment-loading" role="status"><span className="spinner" /> 포함 후보를 모으는 중</div>
      </section>
    );
  }
  if (!group || group.items.length < 2) return null;

  const completed = Math.max(0, Math.min(progress?.completed ?? 0, progress?.total ?? 0));
  const total = Math.max(0, progress?.total ?? 0);
  const processedKeys = new Set(
    progress?.total === submittedKeys.length
      ? submittedKeys.slice(0, completed)
      : [],
  );
  const selectedKeys = group.items
    .filter((item) => !processedKeys.has(item.key) && selectionOverrides.get(item.key) !== false)
    .map((item) => item.key);
  const first = group.items[0];
  const keeperPage = first ? pairedPages(first, "keeper")[0] ?? 1 : 1;
  const inProgress = Boolean(progress && progress.total > 0 && progress.completed < progress.total && disabled);
  const partialFailure = Boolean(error && progress && progress.total > 0 && progress.completed < progress.total);

  return (
    <section className="download-overlap-containment" aria-labelledby="download-overlap-containment-title" aria-busy={loading || inProgress}>
      <header>
        <div>
          <span className="eyebrow">COMBINED EDITION</span>
          <h3 id="download-overlap-containment-title">합본 포함 검토</h3>
          <p>한 합본에 완전히 들어 있는 작은 판본을 한 화면에서 확인하고 함께 정리합니다.</p>
        </div>
        <span className="download-overlap-containment-count">완전 포함 {group.items.length}개</span>
      </header>

      <article className="download-overlap-containment-keeper">
        <GalleryThumbnail
          className="download-overlap-containment-keeper-cover"
          thumbnailKey={artifactPageThumbnailKey(group.keeper.entryId, keeperPage, Number(group.keeper.galleryId) % 6)}
          consumer="review"
          priority="critical"
          client={thumbnailClient}
          alt={`${group.keeper.title} 대표 페이지`}
        />
        <div>
          <span><FluentIcon glyph="\uE73E" /> 보존 합본</span>
          <strong>{group.keeper.title}</strong>
          <small>#{group.keeper.galleryId} · {group.keeper.pageCount}p · 이 판본은 유지됩니다</small>
        </div>
      </article>

      <div className="download-overlap-containment-list" aria-label="완전 포함 제외 후보">
        {group.items.map((item) => (
          <ContainmentCandidateRow
            key={item.key}
            item={item}
            keeper={group.keeper}
            selected={!processedKeys.has(item.key) && selectionOverrides.get(item.key) !== false}
            processed={processedKeys.has(item.key)}
            disabled={disabled || loading}
            previewWidth={previewWidth}
            thumbnailClient={thumbnailClient}
            onSelected={(selected) => onSelectionOverride(item.key, selected)}
          />
        ))}
      </div>

      {ambiguousCandidates.length ? (
        <section className="download-overlap-containment-ambiguous" aria-labelledby="download-overlap-ambiguous-title">
          <div>
            <strong id="download-overlap-ambiguous-title">별도 직접 검토 {ambiguousCandidates.length}개</strong>
            <span>완전 포함이 확인되지 않아 일괄 제외에 포함하지 않았습니다.</span>
          </div>
          <div>
            {ambiguousCandidates.map((candidate) => (
              <button
                type="button"
                className="text-button"
                key={candidate.candidateId}
                disabled={disabled}
                onClick={() => onReviewCandidate(candidate.candidateId)}
              >
                후보 {candidate.rank} · #{candidate.existing.galleryId} · {relationLabel[candidate.relation]}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <footer>
        <div className="download-overlap-containment-status" role="status" aria-live="polite">
          {inProgress ? (
            <><span className="spinner" /> 선택 항목 처리 중 · {completed}/{total}</>
          ) : partialFailure ? (
            <><FluentIcon glyph="\uE7BA" /><span>일부 처리 후 중단 · {completed}/{total} 완료 · 처리되지 않은 선택은 유지됩니다.<br />{progress?.failure ?? error}</span></>
          ) : loading ? (
            <><span className="spinner" /> 포함 후보를 다시 확인하는 중</>
          ) : (
            <><FluentIcon glyph="\uE946" /> 체크된 완전 포함 판본만 제외되며, 보존 합본은 변경되지 않습니다.</>
          )}
        </div>
        <button
          type="button"
          className="primary-button download-overlap-containment-apply"
          disabled={disabled || loading || selectedKeys.length === 0 || !onApply}
          onClick={() => {
            setSubmittedKeys(selectedKeys);
            onApply?.(selectedKeys);
          }}
        >
          {inProgress
            ? `제외 처리 중 ${completed}/${total}`
            : `선택한 ${selectedKeys.length}개 제외 · 합본 보존`}
        </button>
      </footer>
    </section>
  );
}

function ReviewAction({ help, children }: {
  help: string;
  children: ReactElement<ButtonHTMLAttributes<HTMLButtonElement>>;
}) {
  const tooltipId = useId();
  return (
    <div className="download-overlap-action-with-help">
      {cloneElement(children, { "aria-describedby": tooltipId })}
      <span id={tooltipId} role="tooltip">{help}</span>
    </div>
  );
}

function AutoPlanHelp() {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tooltip, setTooltip] = useState<HTMLSpanElement | null>(null);
  const [position, setPosition] = useState({ left: -10_000, top: -10_000 });
  const open = hovered || focused;
  const host = trigger.current?.closest("dialog") ?? document.body;

  useLayoutEffect(() => {
    if (!open || !tooltip || !trigger.current) return;
    const place = () => {
      if (!trigger.current) return;
      const anchor = trigger.current.getBoundingClientRect();
      const bounds = host.getBoundingClientRect();
      const inset = 8;
      const leftEdge = bounds.width > 0 ? Math.max(inset, bounds.left + inset) : inset;
      const rightEdge = bounds.width > 0 ? Math.min(window.innerWidth - inset, bounds.right - inset) : window.innerWidth - inset;
      const topEdge = bounds.height > 0 ? Math.max(inset, bounds.top + inset) : inset;
      const bottomEdge = bounds.height > 0 ? Math.min(window.innerHeight - inset, bounds.bottom - inset) : window.innerHeight - inset;
      const box = tooltip.getBoundingClientRect();
      const preferredTop = anchor.bottom + inset + box.height <= bottomEdge
        ? anchor.bottom + inset : anchor.top - inset - box.height;
      setPosition({
        left: Math.max(leftEdge, Math.min(anchor.right - box.width, rightEdge - box.width)),
        top: Math.max(topEdge, Math.min(preferredTop, bottomEdge - box.height)),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [host, open, tooltip]);

  return <>
    <button
      ref={trigger}
      type="button"
      className="setting-help-trigger"
      aria-label="자동 판정 기준"
      aria-describedby={open ? id : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        setHovered(false);
        setFocused(false);
        event.currentTarget.blur();
      }}
    ><FluentIcon glyph="\uE946" /></button>
    {open ? createPortal(
      <span ref={setTooltip} id={id} role="tooltip" className="setting-help-tooltip" style={{ ...position, whiteSpace: "pre-line" }}>
        {DOWNLOAD_OVERLAP_AUTO_HELP}
      </span>, host,
    ) : null}
  </>;
}

export function DownloadOverlapReviewDialog({ aiFocus, handoff, open, review, loadPageEvidence, loading = false, error = null, decisionPending: reviewDecisionPending = false, automationHistoryItem, automationHistoryPending = false, automationReviewSequence, containmentGroup, relatedReviews = [], containmentLoading = false, batchProgress, browserFixture = false, autoMode = "off", previewWidth, thumbnailClient, onClose, onRetry, onRescan, onDecision, onApplyContainmentBatch, onApplyEditions, preserveDraftOnHide = false, onMergePages, onAcknowledgeAutomationHistory, onRestoreAutomationExclusions, onPreviousAutomationReview, onNextAutomationReview, completedPair = false, processingCount = 0, failedCount = 0, onFailedReview }: Props) {
  const decisionPending = reviewDecisionPending || automationHistoryPending;
  const historyItem = automationHistoryItem?.reviewId === review?.reviewId
    && automationHistoryItem?.incomingGalleryId === review?.incoming.galleryId
    ? automationHistoryItem : undefined;
  const historyNeedsApproval = historyItem && requiresManualOverlapApproval({
    ...historyItem, reviewState: review?.state ?? historyItem.reviewState,
  });
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const focus = useMemo(() => {
    if (!review || historyItem || completedPair) return;
    if (aiFocus && review.reviewId === aiFocus.reviewId && review.revision === aiFocus.revision
      && review.incoming.galleryId === aiFocus.b && review.candidates.some(item => !item.decision
        && item.candidateId === aiFocus.candidateId && item.existing.galleryId === aiFocus.a)) return aiFocus;
    return cachedFocus(review);
  }, [aiFocus, review, historyItem, completedPair]);
  const [candidateId, setCandidateId] = useState<string | null>(null);
  const [containmentSelectionOverrides, setContainmentSelectionOverrides] = useState<Map<string, boolean>>(() => new Map());
  const containmentSelectionScope = useRef<string | null>(null);
  const [pageSelections, setPageSelections] = useState<Record<string, PageMergeSelection>>({});
  const [groupHover, setGroupHover] = useState<PageHoverPreview | null>(null);
  const [groupExpanded, setGroupExpanded] = useState(false);
  const [pageMergeHint, setPageMergeHint] = useState<string | null>(null);
  const previousOpen = useRef(open);

  const pendingCandidates = useMemo(
    () => review?.candidates.filter((candidate) => candidate.decision === undefined) ?? [],
    [review],
  );
  const candidate = review?.candidates.find((item) => item.candidateId === candidateId)
    ?? pendingCandidates[0]
    ?? review?.candidates[0];
  const pageSelectionKey = review && candidate ? review.reviewId + ":" + candidate.candidateId : "";
  const pageMergeSelection = pageSelections[pageSelectionKey];
  const setPageMergeSelection = (value: PageMergeSelection | null) => setPageSelections((current) => {
    const next = { ...current }; if (value) next[pageSelectionKey] = value; else delete next[pageSelectionKey]; return next;
  });
  const activePageMergeSelection = pageMergeSelection
    && pageMergeSelection.reviewId === review?.reviewId
    && review && candidate && pageMergeSelection.evidence === overlapEvidenceKey(review, candidate)
    && pageMergeSelection.candidateId === candidate?.candidateId
    ? pageMergeSelection
    : null;
  const autoPlan = useMemo(() => {
    if (!review) return null;
    const merge = review.candidates.map((item) => automaticUncensoredMerge(review,item)).find(Boolean);
    return merge ? {winner: merge.sourceSide === "incoming" ? "existing" : "incoming",
      summary: `무검열 ${merge.sourcePages.length}장 → ${merge.sourceSide === "incoming" ? "A" : "B"}에 병합 · 원본 보관`} : buildStrictOverlapPlan(review);
  }, [review]);
  const fallbackContainmentGroup = useMemo(
    () => review ? buildDownloadOverlapContainmentGroup(review.incoming.galleryId, [review]) ?? undefined : undefined,
    [review],
  );
  const resolvedContainmentGroup = containmentGroup ?? fallbackContainmentGroup;
  const groupView = useMemo(() => !historyItem && review?.state === "pending" ? buildOverlapReviewGroup(review, resolvedContainmentGroup, relatedReviews) : null,
    [completedPair, historyItem, review, resolvedContainmentGroup, relatedReviews]);
  const groupDrafts = useRef(new Map<string, GroupReviewDraft>());
  const groupDraftKey = (review?.reviewId ?? "") + ":" + (groupView?.keeper.entryId ?? "");
  const saveGroupDraft = useCallback((draft: GroupReviewDraft) => { groupDrafts.current.set(groupDraftKey, draft); }, [groupDraftKey]);
  useOverlapReviewSize(dialog, open && Boolean(groupView));
  const containmentScopeKey = resolvedContainmentGroup?.keeper.entryId ?? null;
  useEffect(() => {
    if (!containmentScopeKey || containmentSelectionScope.current === containmentScopeKey) return;
    containmentSelectionScope.current = containmentScopeKey;
    setContainmentSelectionOverrides(new Map());
  }, [containmentScopeKey]);
  const groupedCurrentCandidateIds = useMemo(() => new Set(
    resolvedContainmentGroup?.items
      .filter((item) => item.review.reviewId === review?.reviewId)
      .map((item) => item.candidate.candidateId) ?? [],
  ), [resolvedContainmentGroup, review?.reviewId]);
  const ambiguousContainmentCandidates = useMemo(
    () => review?.candidates.filter((item) =>
      item.decision === undefined && !groupedCurrentCandidateIds.has(item.candidateId)) ?? [],
    [groupedCurrentCandidateIds, review],
  );
  const outcome = useMemo(
    () => review && candidate ? comparisonOutcome(review, candidate) : null,
    [candidate, review],
  );
  const reviewPending = review?.state === "pending";
  const pageMergeAvailable = Boolean(reviewPending && candidate && !candidate.decision && onMergePages);
  const pageMergeCount = activePageMergeSelection ? activePageMergeSelection.pages.existing.length + activePageMergeSelection.pages.incoming.length : 0;
  const remainingAfterCandidate = pendingCandidates.filter((item) =>
    item.candidateId !== candidate?.candidateId).length;

  useEffect(() => {
    setCandidateId(focus?.candidateId ?? review?.candidates.find((item) => item.decision === undefined)?.candidateId ?? review?.candidates[0]?.candidateId ?? null);
  }, [review?.reviewId, focus?.candidateId]);

  useEffect(() => {
    setPageMergeHint(null);
  }, [candidate?.candidateId, review?.reviewId, review?.revision]);

  useEffect(() => {
    if (previousOpen.current && !open && !preserveDraftOnHide) {
      groupDrafts.current.clear();
      setPageSelections({});
      setGroupExpanded(false);
      setGroupHover(null);
      setPageMergeHint(null);
    }
    previousOpen.current = open;
  }, [open,preserveDraftOnHide]);

  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.current?.open) {
      if (typeof dialog.current?.showModal === "function") dialog.current.showModal();
      else dialog.current?.setAttribute("open", "");
    }
    const focusFrame = window.requestAnimationFrame(() => closeButton.current?.focus({ preventScroll: true }));
    return () => {
      window.cancelAnimationFrame(focusFrame);
      if (dialog.current?.open) {
        if (typeof dialog.current.close === "function") dialog.current.close();
        else dialog.current.removeAttribute("open");
      }
      if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      opener.current = null;
    };
  }, [open]);

  const titleId = useId();
  const safetyId = useId();
  const decide = (action: DownloadOverlapDecisionRequest["action"], currentCandidateId?: string) => {
    if (!review || !reviewPending || decisionPending) return;
    if (completedPair && ["remove_existing_continue", "remove_incoming"].includes(action) && !window.confirm(`완료 앨범 ${action === "remove_incoming" ? "B" : "A"}를 목록에서 제외하고 파일을 제외 폴더로 이동할까요? 반대쪽 완료 앨범은 보존하며, 파일은 영구 삭제하지 않습니다.`)) return;
    if (!completedPair && action === "remove_existing_continue" && !window.confirm(`기존 앨범 A를 제거 처리할까요? 완료 앨범은 영구 삭제하지 않고 격리 영역으로 이동하며, 다른 중복 검토에 멈춘 staging이면 그 다운로드만 취소합니다.${candidate?.existingUniquePages ? ` A에만 있는 ${candidate.existingUniquePages}장도 해당 처리에 포함됩니다.` : ""} 신규 앨범 B는 남은 후보 검토 후 완료됩니다.`)) return;
    if (!completedPair && action === "remove_incoming" && !window.confirm(`신규 앨범 B 다운로드를 취소할까요?${candidate?.incomingUniquePages ? ` B에만 있는 ${candidate.incomingUniquePages}장도 완료되지 않습니다.` : ""} 기존 앨범 A와 다른 보유 파일은 변경하지 않습니다.`)) return;
    onDecision({
      reviewId: review.reviewId,
      expectedRevision: review.revision,
      action,
      ...(completedPair && candidate ? { candidateId: candidate.candidateId } : currentCandidateId ? { candidateId: currentCandidateId } : {}),
    });
  };

  const toggleMergePage = (side: MergePageSide, page: number, _pair?: DownloadOverlapPagePair, range = false) => {
    if (!review || !candidate || !pageMergeAvailable || decisionPending) return;
    try { mergeOutputPages(candidate, review.incoming.pageCount, {sourceSide: side, selectedPages: emptyMergeSelection()}); }
    catch { setPageMergeHint("페이지 대응 개수나 순서가 달라졌습니다. 다시 대조해 주세요."); return; }
    const pages = selectMergePages(candidate, activePageMergeSelection?.pages ?? emptyMergeSelection(),
      side, page, activePageMergeSelection?.anchor, range);
    if (pages.existing.length + pages.incoming.length > 4000) {
      setPageMergeHint("한 번에 4,000장까지 선택할 수 있습니다."); return;
    }
    setPageMergeSelection(pages.existing.length + pages.incoming.length ? {
      reviewId: review.reviewId, reviewRevision: review.revision, candidateId: candidate.candidateId,
      evidence: overlapEvidenceKey(review, candidate),
      pages, anchor: range && activePageMergeSelection ? activePageMergeSelection.anchor : { side, page },
    } : null);
    setPageMergeHint(null);
  };

  const clearPageMergeSelection = () => {
    setPageMergeSelection(null);
    setPageMergeHint(null);
  };

  const applyPageMerge = (targetSide: MergePageSide) => {
    if (!review || !candidate || !activePageMergeSelection || !onMergePages || decisionPending) return;
    const sourceSide = targetSide === "existing" ? "incoming" : "existing";
    const request: DownloadOverlapMergeRequest = {
      reviewId: review.reviewId, expectedRevision: review.revision, candidateId: candidate.candidateId,
      sourceSide, sourcePages: activePageMergeSelection.pages[sourceSide],
      selectedPages: activePageMergeSelection.pages,
    };
    try { mergeOutputPages(candidate, review.incoming.pageCount, request); }
    catch (error) { setPageMergeHint(error instanceof Error ? error.message : "페이지 대응을 확인해 주세요."); return; }
    onMergePages(request);
  };

  if (!open && !review) return null;

  return (
    <dialog className={"review-dialog download-overlap-dialog" + (groupView ? " is-group-review" + (groupExpanded ? " is-expanded" : "") : "")} ref={dialog} aria-labelledby={titleId} aria-describedby={review && !groupView ? safetyId : undefined} aria-busy={loading || decisionPending || containmentLoading} onCancel={(event) => { event.preventDefault(); onClose(); }} onClose={event => { if (open && !event.currentTarget.open) onClose(); }}>
      <div className="review-form">
        <header className="dialog-header">
          <div>
            {!groupView && <span className="eyebrow">DOWNLOAD OVERLAP REVIEW</span>}
            <h2 id={titleId}>{groupView ? groupView.confirmed && groupView.editions.length > 1 ? "합본 검토" : "판본 비교" : "다운로드 판본 중복 검토"}</h2>
            {focus && (groupView || focus.candidateId === candidate?.candidateId) &&
              <span className="overlap-ai-focus" title={[focus.reason, ...aiDetail(focus)].join("\n")}>
                {focus.originalCategory ? "내 분류" : focus.ai ? "AI" : "로컬"} · {categoryLabels[focus.category]}
                {focus.ai && (!groupView || !focus.pages.length) && <b> · {aiSuggestion(focus)}</b>}
                {" · "}A #{focus.a} / B #{focus.b}
              </span>}
            {groupView && autoMode === "strict_quarantine" ? <small className="overlap-group-auto" title="창을 닫으면 기존 자동 정리 기준으로 다시 검증합니다.">자동 정리</small> : null}
            {!automationReviewSequence && reviewDecisionPending && <small role="status" title="다른 비교를 계속할 수 있습니다."><span className="spinner" /> 판본 적용 중</small>}
            {automationReviewSequence ? (
              <nav className="download-overlap-sequence" aria-label={automationReviewSequence.manual ? "수동 판단 순차 검토" : "자동 분류 순차 검토"}>
                <button type="button" className="text-button" aria-label={automationReviewSequence.manual ? "이전 검토" : "이전 자동 분류"} title="판정하지 않고 이전 항목으로 이동합니다." disabled={(!automationReviewSequence.manual && decisionPending) || !automationReviewSequence.canPrevious || !onPreviousAutomationReview} onClick={onPreviousAutomationReview}>
                  <FluentIcon glyph="\uE76B" /> 이전
                </button>
                <span role="status">순차 검토 · {automationReviewSequence.position} / {automationReviewSequence.total}</span>
                <button type="button" className="text-button" aria-label={automationReviewSequence.manual ? "다음 검토" : "다음 자동 분류"} title="판정하지 않고 다음 항목으로 이동합니다." disabled={(!automationReviewSequence.manual && decisionPending) || !automationReviewSequence.canNext || !onNextAutomationReview} onClick={onNextAutomationReview}>
                  다음 <FluentIcon glyph="\uE76C" />
                </button>
                {processingCount > 0 || failedCount > 0 ? <div className="download-overlap-sequence-work" role="status">
                  {processingCount > 0 ? <span><span className="spinner" /> 적용 중 {processingCount}개</span> : null}
                  {failedCount > 0 ? <button type="button" className="text-button" onClick={onFailedReview}>재검토 {failedCount}개</button> : null}
                </div> : null}
              </nav>
            ) : null}
          </div>
          <div className="overlap-group-window-actions">
            {completedPair && onRescan && <button type="button" className="text-button" disabled={loading || decisionPending} onClick={onRescan}>두 앨범 다시 대조</button>}
            {groupView ? <button type="button" className="icon-button small" title={groupExpanded ? "창 크기 복원" : "창 확대"} aria-label={groupExpanded ? "창 크기 복원" : "창 확대"} aria-pressed={groupExpanded} onClick={() => { setGroupExpanded((value) => !value); setGroupHover(null); }}><FluentIcon glyph={groupExpanded ? "\uE73F" : "\uE740"} /></button> : null}
            <button ref={closeButton} type="button" className="icon-button small" title="닫기" aria-label="닫기" disabled={decisionPending && !preserveDraftOnHide} onClick={onClose}><FluentIcon glyph="\uE711" /></button>
          </div>
        </header>

        {loading && !review ? (
          <div className="review-loading" role="status"><span className="spinner" /> 판본 겹침 근거를 불러오는 중</div>
        ) : error && !review ? (
          <div className="review-loading" role="alert">
            <FluentIcon glyph="\uE7BA" />
            <strong>다운로드 검토를 불러오지 못했습니다.</strong>
            <span>{error}</span>
            <button type="button" className="text-button" onClick={onRetry}>다시 불러오기</button>
          </div>
        ) : review && candidate ? (
          <div className="review-scroll">
            {error && !(groupView && batchProgress?.failure) ? <div className="inline-error review-inline-error" role="alert">{error}</div> : null}
            {groupView ? <OverlapGroupReview key={groupDraftKey} handoff={open ? (loading ? { prepared: handoff?.prepared } : handoff) : undefined}
              aiFocus={focus} focusCandidate={focus?.candidateId} initialDraft={groupDrafts.current.get(groupDraftKey)} onDraftChange={saveGroupDraft} loadPageEvidence={open ? loadPageEvidence : undefined} group={groupView} disabled={decisionPending} loading={containmentLoading} suspended={!open && preserveDraftOnHide}
              progress={batchProgress} onApply={onApplyContainmentBatch} onApplyEditions={onApplyEditions} onDecision={onDecision} onMerge={onMergePages}
              onClearPreview={() => setGroupHover(null)}
              renderCover={(item, keeper) => <GalleryThumbnail className="overlap-group-cover"
                thumbnailKey={reviewPageKey(item.review, item.candidate.candidateId,
                  Boolean(keeper) === item.keeperIsIncoming ? "incoming" : "existing",
                  keeper ? groupView.keeper.entryId : item.excluded.entryId, 1, 0)}
                consumer="review" priority="visible" client={thumbnailClient} alt={(keeper ? groupView.keeper.title : item.excluded.title) + " 대표 페이지"} />}
              renderPage={(props) => <PageCell displayLabel={props.label} displayMatch={props.displayMatch} entryId={props.side === "incoming" ? props.edition.review.incoming.entryId : props.edition.candidate.existing.entryId}
                review={props.edition.review} candidateId={props.edition.candidate.candidateId} page={props.page} side={props.side} pair={props.pair}
                index={props.index} mergeEnabled={props.canSelect} mergeDisabled={decisionPending}
                mergeSelection={props.selection} thumbnailClient={thumbnailClient} onPreviewOpen={setGroupHover}
                onPreviewClose={() => setGroupHover(null)} onMergeToggle={props.onToggle} />}
            /> : <>
            <div className="review-summary">
              <span className="review-signal">{completedPair ? "완료 앨범 A/B 수동 대조" : historyItem ? "자동 처리 기록" : reviewPending ? "완료 전 일시 정지" : review.state === "stale" ? "보유 목록 재검사 중" : "처리된 판본 검토"}</span>
              <strong>{relationLabel[candidate.relation]} · 신뢰도 {percent(candidate.confidence)}</strong>
              <span id={safetyId}>
                {completedPair ? "제거한 앨범은 제외 폴더로 이동합니다. 영구 삭제하지 않습니다."
                  : reviewPending ? "제거한 판본은 격리·취소 상태로 보존됩니다. 영구 삭제하지 않습니다."
                    : "목록 복원은 격리된 실제 파일을 복원하지 않습니다."}
              </span>
              <details className="download-overlap-safety-detail">
                <summary>파일 보존·복원 상세</summary>
                <p>
                {completedPair ? "A와 B 모두 이미 다운로드가 완료된 앨범입니다. 보존·오탐 판정은 재다운로드하지 않으며, 제거는 선택한 앨범만 목록에서 제외하고 파일을 제외 폴더로 이동합니다. 병합은 검증 후 제공 앨범을 제외합니다." : reviewPending
                  ? "신규 B 파일은 검증됐지만 아직 완료 manifest를 만들지 않았습니다. 제거는 영구 삭제가 아니며, 완료된 기존 A는 격리 영역으로 이동하고 검토 중 staging A와 신규 B는 취소 상태로 보존합니다."
                  : historyItem
                    ? "자동 분류 당시의 비교 근거입니다. 목록 복원은 격리된 실제 파일을 복원하지 않습니다."
                    : "이 화면은 판정 당시의 A/B 비교 근거와 선택을 읽기 전용으로 보여줍니다. 탐색·목록 제외는 활동 기록이나 설정에서 해제할 수 있지만, 격리된 실제 파일은 이 판정 기록에서 복원되지 않습니다."}
                {browserFixture ? " · 브라우저 검토 fixture" : ""}
                </p>
              </details>
            </div>

            {review.state === "stale" && !historyItem ? (
              <div className="download-overlap-stale-note" role="status">
                <FluentIcon glyph="\uE895" />
                <div>
                  <strong>이미 제외된 상대를 정리하고 현재 보유 목록으로 다시 검사 중입니다.</strong>
                  <span>이전 비교 근거는 확인용으로만 남아 있으며, 재검사가 끝나기 전에는 이 기록에서 추가 판정을 적용하지 않습니다.</span>
                </div>
              </div>
            ) : null}

            {autoMode !== "off" && autoPlan ? (
              <div className={`download-overlap-auto-recommendation${autoMode === "strict_quarantine" ? " is-automatic" : ""}`} role="status">
                <FluentIcon glyph={autoPlan.winner === "incoming" ? "\uE73A" : "\uE74D"} />
                <div>
                  <div className="download-overlap-auto-heading">
                    <strong>{autoMode === "strict_quarantine" ? "자동 정리 예정" : "추천"}</strong>
                    <span>{autoPlan.summary}</span>
                  </div>
                  <small>{autoMode === "strict_quarantine" ? "닫으면 자동 적용 · 영구 삭제 없음" : "직접 선택해야 적용됩니다."}</small>
                </div>
                <AutoPlanHelp />
              </div>
            ) : null}

            <ContainmentBatchReview
              group={resolvedContainmentGroup}
              ambiguousCandidates={ambiguousContainmentCandidates}
              loading={containmentLoading}
              disabled={decisionPending || pageMergeCount > 0}
              error={error}
              progress={batchProgress}
              previewWidth={previewWidth}
              thumbnailClient={thumbnailClient}
              selectionOverrides={containmentSelectionOverrides}
              onSelectionOverride={(key, selected) => {
                setContainmentSelectionOverrides((current) => {
                  const next = new Map(current);
                  next.set(key, selected);
                  return next;
                });
              }}
              onReviewCandidate={setCandidateId}
              onApply={onApplyContainmentBatch}
            />

            {review.candidates.length > 1 ? (
              <div className="download-overlap-candidate-tabs" role="tablist" aria-label="겹침 후보">
                {review.candidates.map((item) => {
                  const tabOutcome = candidateOutcomeLabel(review, item);
                  return (
                    <button type="button" role="tab" aria-selected={item.candidateId === candidate.candidateId} className={item.candidateId === candidate.candidateId ? "is-active" : ""} key={item.candidateId} disabled={automationHistoryPending} onClick={() => setCandidateId(item.candidateId)}>
                      후보 {item.rank} · #{item.existing.galleryId}
                      {tabOutcome ? <small className={`is-${tabOutcome.tone}`}>{tabOutcome.label}</small> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="download-overlap-artifacts">
              <ArtifactSummary review={review} candidateId={candidate.candidateId} side="existing" gallery={candidate.existing} label={completedPair ? "완료 앨범 A" : "기존 앨범 A"} page={candidate.pagePairs[0]?.existingSourcePage ?? 1} presentation={outcome?.existing} thumbnailClient={thumbnailClient} />
              <ArtifactSummary review={review} candidateId={candidate.candidateId} side="incoming" gallery={review.incoming} label={completedPair ? "완료 앨범 B" : "신규 앨범 B"} page={candidate.pagePairs[0]?.incomingSourcePage ?? 1} presentation={outcome?.incoming} thumbnailClient={thumbnailClient} />
            </div>
            {!completedPair && !reviewPending ? <p className="download-overlap-evidence-note">격리·제외된 원본도 복원 없이 비교합니다. 판정 당시 원본이 없거나 변경되었다면 미리보기에 표시합니다.</p> : null}

            <dl className="download-overlap-metrics">
              <div><dt>일치 페이지</dt><dd>{candidate.matchedPages}장</dd></div>
              <div><dt>SHA-256 / 시각</dt><dd>{candidate.exactPages} / {candidate.visualPages}</dd></div>
              <div><dt>기존 A 범위</dt><dd>{percent(candidate.existingCoverage)}</dd></div>
              <div><dt>신규 B 범위</dt><dd>{percent(candidate.incomingCoverage)}</dd></div>
              <div><dt>연속 일치</dt><dd>{candidate.longestAlignedRun}장</dd></div>
              <div><dt>고유 페이지</dt><dd>기존 A {candidate.existingUniquePages} · 신규 B {candidate.incomingUniquePages}</dd></div>
            </dl>

            <PageAlignment
              review={review}
              candidate={candidate}
              incoming={review.incoming}
              previewWidth={previewWidth}
              mergeEnabled={pageMergeAvailable}
              mergeDisabled={decisionPending}
              mergeSelection={activePageMergeSelection}
              mergeHint={pageMergeHint}
              thumbnailClient={thumbnailClient}
              onMergeToggle={toggleMergePage}
            />
            </>}
          </div>
        ) : null}

        {reviewPending && !groupView ? (
          <div className="review-actions download-overlap-actions">
            <div className={`download-overlap-action-note${pageMergeCount ? " is-page-merge" : ""}`} role="note">
              {pageMergeCount ? <>
                <span><strong>A {activePageMergeSelection?.pages.existing.length}장 · B {activePageMergeSelection?.pages.incoming.length}장 선택</strong>
                  {' '}미선택 대응 페이지는 대상 판본을 유지합니다. 다른 쪽의 고유 페이지는 선택한 것만 대응 구간 뒤에 추가합니다. 병합 성공 후 다른 앨범은 제외되며 원본은 보존됩니다.
                  {decisionPending ? <span role="status"> 백업·병합·검증 중…</span> : null}
                </span>
                <button type="button" className="text-button download-overlap-merge-clear" disabled={decisionPending} onClick={clearPageMergeSelection}>선택 해제</button>
              </> : <span>현재 A/B에만 적용 · 제외해도 원본 파일은 보존됩니다.{remainingAfterCandidate ? ` 남은 후보 ${remainingAfterCandidate}개` : ""}</span>}
            </div>
            <ReviewAction help="판정을 저장하지 않고 창을 닫습니다. 자동 모드에서는 자동 기준에 맞는 항목이 이후 처리될 수 있습니다.">
              <button type="button" className="text-button" disabled={decisionPending} onClick={onClose}>검토 미루기</button>
            </ReviewAction>
            {(["existing", "incoming"] as const).map((side) => {
              const label = side === "existing" ? "A" : "B";
              return <ReviewAction key={side} help={pageMergeCount
                ? `선택한 페이지를 반영해 ${label}에 병합합니다. 대상의 나머지 페이지는 유지하고, 성공 후 반대 앨범만 제외합니다. 교체 전 폴더는 백업에 보존됩니다.`
                : `${label}만 제외합니다. 반대 앨범은 유지하며 영구 삭제하지 않습니다.`}>
                <button type="button" className={`text-button overlap-destination-button ${pageMergeCount ? "is-merge download-overlap-merge-apply" : "danger-button"}`}
                  disabled={!candidate || decisionPending || Boolean(candidate.decision)}
                  onClick={() => pageMergeCount ? applyPageMerge(side)
                    : decide(side === "existing" ? "remove_existing_continue" : "remove_incoming", side === "existing" ? candidate?.candidateId : undefined)}>
                  <span key={pageMergeCount ? "merge" : "remove"}>{pageMergeCount ? `${label}에 병합` : completedPair ? `${label} 제외` : side === "existing" ? "기존 A 제거" : "신규 B 제거"}</span>
                </button>
              </ReviewAction>;
            })}
            <ReviewAction help="현재 A/B 후보가 중복이 아니라고 기록하고 둘 다 보존합니다. 같은 판본 지문 쌍은 다음 탐지에서 제외되며, 기존 제외나 격리를 복구하지 않습니다."><button type="button" className="text-button" disabled={!candidate || decisionPending || pageMergeCount > 0 || Boolean(candidate.decision)} onClick={() => candidate && decide("false_positive_continue", candidate.candidateId)}>오탐 판정</button></ReviewAction>
            <ReviewAction help={completedPair ? "현재 A/B를 둘 다 보존으로 확정합니다. 완료 상태를 유지하며 다시 다운로드하거나 기존 제외를 복구하지 않습니다." : "현재 A/B 후보를 둘 다 보존으로 확정합니다. 기존에 제외·격리된 앨범을 복구하는 기능은 아닙니다. 남은 후보가 있으면 계속 검토하고, 마지막 후보이면 신규 B 완료 절차를 재개합니다."}><button type="button" className="primary-button" disabled={!candidate || decisionPending || pageMergeCount > 0 || Boolean(candidate.decision)} onClick={() => candidate && decide("keep_both_continue", candidate.candidateId)}>둘 다 보존</button></ReviewAction>
          </div>
        ) : !historyItem && !groupView ? (
          <div className="review-actions download-overlap-readonly-actions">
            <div role="note">
              <FluentIcon glyph="\uE8A5" />
              <span>
                <strong>읽기 전용 판정 기록</strong>
                이 창에서는 판정을 바꾸거나 제외를 복구하지 않습니다. 탐색·목록 제외는 활동 기록이나 설정에서 해제할 수 있지만, 격리된 실제 파일은 이 판정 기록에서 복원되지 않습니다.
              </span>
            </div>
          </div>
        ) : null}
        {historyItem ? (
          <div className="review-actions download-overlap-history-actions" aria-label="자동 분류 기록 처리" aria-busy={automationHistoryPending}>
            <div className="download-overlap-history-status" role="status">
              <FluentIcon glyph={historyNeedsApproval ? "\uE7BA" : "\uE73E"} />
              <span>{automationHistoryPending ? "처리 중…" : historyItem.acknowledgedAt ? "승인 완료" : `${historyNeedsApproval ? "검토 필요" : "자동 분류"} · 제외 ${historyItem.removedGalleryIds.length}개`}</span>
            </div>
            {!historyItem.acknowledgedAt ? (
              <div className="download-overlap-history-commands">
                {historyItem.removedGalleryIds.length > 0 ? (
                  <ReviewAction help="이 자동 분류로 제외된 앨범의 탐색·목록 제외를 해제하고 확인 완료합니다. 격리된 실제 파일은 복원하지 않습니다.">
                    <button type="button" className="text-button" disabled={loading || decisionPending || !onRestoreAutomationExclusions} onClick={() => onRestoreAutomationExclusions?.(historyItem.reviewId, historyItem.removedGalleryIds)}>
                      <FluentIcon glyph="\uE777" /> 복원
                    </button>
                  </ReviewAction>
                ) : null}
                {historyNeedsApproval ? <ReviewAction help="이 기록의 검토를 승인하고 창을 닫습니다. 남은 판본 판단이나 앨범·파일은 변경하지 않습니다.">
                  <button type="button" className="primary-button" disabled={loading || decisionPending || !onAcknowledgeAutomationHistory} onClick={() => onAcknowledgeAutomationHistory?.(historyItem.reviewId)}>
                    <FluentIcon glyph="\uE73E" /> 승인
                  </button>
                </ReviewAction> : null}
              </div>
            ) : null}
          </div>
        ) : null}
        {groupView && groupHover ? createPortal(<PageHoverPreviewLayer key={groupHover.identity} preview={groupHover} previewWidth={previewWidth} thumbnailClient={thumbnailClient} />, groupHover.portalHost) : null}
      </div>
    </dialog>
  );
}
