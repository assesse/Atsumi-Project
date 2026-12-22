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
import { galleryPreviewPreset } from "../layout/galleryPreviewPresets";
import "./OverlapMergeControls.css";
import { reviewPageKey } from "../downloadOverlap/useMatchedPagePrefetch";
import {
  buildDownloadOverlapContainmentGroup,
  type DownloadOverlapContainmentGroup,
} from "../state/downloadOverlapContainment";
import type { ThumbnailClient, ThumbnailKey } from "../thumbnail";
import { FluentIcon } from "./FluentIcon";
import { GalleryThumbnail } from "./GalleryThumbnail";
import "./DownloadOverlapReviewDialog.css";
import { buildOverlapReviewGroup, recordedPair } from "../downloadOverlap/groupReview";
import { useOverlapReviewSize } from "./overlapReviewViewport";
import type { EditionBatchHandler } from "../downloadOverlap/editionBatch";
import { OverlapGroupReview, type GroupPageRender, type GroupReviewDraft } from "./OverlapGroupReview";
import type { ComparisonHandoff } from "../downloadOverlap/useNextComparison";
import type { PageEvidenceLoader } from "../downloadOverlap/useGroupPageEvidence";
import { analysisLabel, aiDetail, aiSuggestion, appDecisionLabels, categoryLabels, type AiRow } from "../downloadOverlap/ai";
import { cachedFocus, savedFinding } from "../downloadOverlap/aiProposal";
import { requiresManualOverlapApproval } from "../state/manualOverlapSequence";

type Props = {
  aiFocus?: AiRow;
  focusCandidateId?: string;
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
    | "ai_containment"
    | "exact_containment"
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
        "ai_containment",
        "exact_containment",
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
    case "ai_containment":
      return isWinner ? "AI · 고유 장면 보존" : "AI · 고유 장면 없음";
    case "exact_containment":
      return isWinner ? "원본 파일 순서까지 완전 포함" : "상대 판본에 모든 파일 포함";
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
    return side === "existing" ? "수동 제거 선택" : "A 제외 후 B 유지";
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

const outcomeLabels: Record<ArtifactOutcome, string> = {
  kept: "이 검토에서 보존", excluded: "이 검토에서 제외", pending: "검토 계속 중", uncertain: "상태 확인 필요",
};

function RecordedEdition({ gallery, side, label, presentation, cover }: {
  side: "existing" | "incoming";
  gallery: DownloadOverlapGalleryRef;
  label: string;
  presentation?: ArtifactPresentation;
  cover: ReactElement;
}) {
  const outcome = presentation?.outcome ?? "uncertain";
  const reason = presentation?.reason;
  return (
    <article className={"overlap-group-edition overlap-record-edition is-" + outcome} data-record-side={side}
      aria-label={[label, outcomeLabels[outcome], reason].filter(Boolean).join(" · ")}>
      {cover}
      <div className="overlap-group-edition-info">
        <span><b>{label}</b> #{gallery.galleryId} · {gallery.pageCount}p</span>
        <strong title={gallery.title}>{gallery.title}</strong>
        <span>{gallery.artists.join(", ") || "작가 정보 없음"}</span>
      </div>
      <div className="overlap-record-decision">
        <b>{outcomeLabels[outcome]}</b>
        {reason && <span>{reason}</span>}
      </div>
    </article>
  );
}

function RecordEvidence({ candidate, focus, completedPair }: {
  candidate: DownloadOverlapCandidate;
  focus?: AiRow;
  completedPair: boolean;
}) {
  return (
    <details className="overlap-record-evidence">
      <summary>판정 근거 · {relationLabel[candidate.relation]} · 일치 {candidate.matchedPages}장 · 신뢰도 {percent(candidate.confidence)}</summary>
      <div>
        <span>SHA-256 일치 {candidate.exactPages}장 · 시각 일치 {candidate.visualPages}장 · 연속 일치 {candidate.longestAlignedRun}장</span>
        <span>A 일치 범위 {percent(candidate.existingCoverage)} · 고유 {candidate.existingUniquePages}장</span>
        <span>B 일치 범위 {percent(candidate.incomingCoverage)} · 고유 {candidate.incomingUniquePages}장</span>
        {focus && <>
          <strong>{focus.ai && focus.model ? focus.model + " · " + categoryLabels[focus.category] : analysisLabel(focus)}</strong>
          {focus.appDecision && <span>{appDecisionLabels[focus.appDecision]}</span>}
          <span>{focus.reason}</span>
          {aiDetail(focus).map((line, index) => <span key={index}>{line}</span>)}
        </>}
        {!completedPair && <span>격리·제외된 원본도 복원 없이 비교합니다. 판정 당시 원본이 없거나 변경되었다면 미리보기에 표시합니다. 목록 복원으로 격리된 실제 파일이 복원되지는 않습니다.</span>}
      </div>
    </details>
  );
}

type MergePageSide = DownloadOverlapMergeRequest["sourceSide"];

function PageCell({ displayLabel: sideLabel, displayMatch, entryId, review, candidateId, page, side, pair, index, mergeEnabled, mergeDisabled, mergeSelection, thumbnailClient, onPreviewOpen, onPreviewClose, onMergeToggle }: {
  displayLabel: string;
  displayMatch: GroupPageRender["displayMatch"];
  entryId: string;
  review: ReviewImageContext;
  candidateId: string;
  page?: number;
  side: MergePageSide;
  pair?: DownloadOverlapPagePair;
  index: number;
  mergeEnabled?: boolean;
  mergeDisabled?: boolean;
  mergeSelection?: GroupPageRender["selection"];
  thumbnailClient?: ThumbnailClient;
  onPreviewOpen: (preview: PageHoverPreview) => void;
  onPreviewClose: () => void;
  onMergeToggle?: (side: MergePageSide, page: number, pair?: DownloadOverlapPagePair, range?: boolean) => void;
}) {
  const thumbnailKey = useMemo(() => page ? reviewPageKey(review, candidateId, side, entryId, page, index) : null,
    [review.reviewId, review.revision, candidateId, side, entryId, page, index]);
  if (!page || !thumbnailKey) {
    const label = displayMatch.pending ? "대응 확인 중" : displayMatch.unverified ? "대응 미확인" : "대응 없음";
    return <div className="download-overlap-page-cell is-gap" role="img"
      aria-label={sideLabel + " 빈칸 · " + label}
      title="이 열에 대응하는 페이지를 찾지 못했습니다."><span>{label}</span></div>;
  }
  const matched = displayMatch.matched;
  const uncertain = displayMatch.pending || displayMatch.unverified;
  const finding = displayMatch.advice?.label ?? (displayMatch.ai ? "AI 일치" : displayMatch.scene ? "같은 장면" : displayMatch.extra ? "후기·광고" : null);
  const matchLabel = displayMatch.advice?.detail ?? finding ?? (matched ? (displayMatch.counterparts?.join(" · ") ?? "직접 대응 확인") + (displayMatch.reordered ? " · 순서 다름" : "")
    : displayMatch.pending ? "페이지 대응 확인 중" : displayMatch.unverified ? "페이지 대응 미확인" : "현재 비교 판본에서 대응 없음");
  const selected = mergeSelection?.pages[side].includes(page);
  const opposite = pair && mergeSelection?.pages[side === "existing" ? "incoming" : "existing"].includes(
    side === "existing" ? pair.incomingSourcePage : pair.existingSourcePage);
  const mergeState = selected ? "source" : opposite ? "target" : undefined;
  const mergeLabel = selected ? " · 보존 선택됨" : opposite ? " · 반대쪽 선택됨"
    : mergeEnabled ? " · Ctrl+클릭 선택 · Shift+클릭 범위 선택" : "";
  return (
    <GalleryThumbnail
      className={`download-overlap-page-cell ${matched ? "is-matched" : uncertain ? "is-unverified" : "is-unique"}${mergeEnabled ? " can-merge" : ""}${mergeState ? ` is-merge-${mergeState}` : ""}`}
      thumbnailKey={thumbnailKey}
      consumer="review"
      eager={Boolean(thumbnailClient && (thumbnailClient.hasReviewPage(thumbnailKey) || thumbnailClient.getSnapshot(thumbnailKey).status !== "idle"))}
      priority={index < 6 ? "visible" : "prefetch"}
      client={thumbnailClient}
      alt={`${sideLabel} ${page}페이지`}
      aria-label={`${sideLabel} ${page}페이지 · ${matchLabel}${mergeLabel}`}
      data-merge-state={mergeState}
      data-page-verdict={displayMatch.advice?.category}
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
      <span className="download-overlap-page-status" title={matchLabel}>{finding ?? (matched ? <>{displayMatch.partial ? "일부 일치" : "일치"}{displayMatch.reordered ? <span aria-label="순서 다름" title="원본 페이지 순서 다름"> ↔</span> : null}</> : displayMatch.pending ? "확인 중" : displayMatch.unverified ? "미확인" : "추가 후보")}</span>
    </GalleryThumbnail>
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

export function DownloadOverlapReviewDialog({ aiFocus, focusCandidateId, handoff, open, review, loadPageEvidence, loading = false, error = null, decisionPending: reviewDecisionPending = false, automationHistoryItem, automationHistoryPending = false, automationReviewSequence, containmentGroup, relatedReviews = [], containmentLoading = false, batchProgress, browserFixture = false, autoMode = "off", previewWidth, thumbnailClient, onClose, onRetry, onRescan, onDecision, onApplyContainmentBatch, onApplyEditions, preserveDraftOnHide = false, onMergePages, onAcknowledgeAutomationHistory, onRestoreAutomationExclusions, onPreviousAutomationReview, onNextAutomationReview, completedPair = false, processingCount = 0, failedCount = 0, onFailedReview }: Props) {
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
  const [candidateId, setCandidateId] = useState<string | null>(null);
  const [groupHover, setGroupHover] = useState<PageHoverPreview | null>(null);
  const [groupExpanded, setGroupExpanded] = useState(false);
  const previousOpen = useRef(open);
  const [session, setSession] = useState(0);
  const candidate = review?.candidates.find(item => item.candidateId === (candidateId ?? focusCandidateId))
    ?? (review?.state === "pending" ? review.candidates.find(item => !item.decision) : undefined)
    ?? review?.candidates[0];
  const isolated = Boolean(historyItem || review?.state !== "pending");
  const readOnly = review?.state !== "pending" || Boolean(historyItem && (historyItem.acknowledgedAt || candidate?.decision));
  const focus = useMemo(() => {
    if (!review || completedPair) return;
    if (isolated) return candidate && savedFinding(review, candidate);
    if (aiFocus && review.reviewId === aiFocus.reviewId && review.revision === aiFocus.revision
      && review.incoming.galleryId === aiFocus.b && review.candidates.some(item => !item.decision
        && item.candidateId === aiFocus.candidateId && item.existing.galleryId === aiFocus.a)) return aiFocus;
    return cachedFocus(review, focusCandidateId);
  }, [aiFocus, focusCandidateId, review, candidate, isolated, completedPair]);
  const groupView = useMemo(() => {
    if (!review || !candidate) return null;
    if (readOnly) return recordedPair(review, candidate);
    // Unresolved candidates in automation history remain actionable, one pair at a time.
    if (isolated) return buildOverlapReviewGroup({ ...review, candidates: [candidate] });
    const containment = containmentGroup ?? buildDownloadOverlapContainmentGroup(review.incoming.galleryId, [review]) ?? undefined;
    return buildOverlapReviewGroup(review, containment, relatedReviews);
  }, [review, candidate, readOnly, isolated, containmentGroup, relatedReviews]);
  const groupDrafts = useRef(new Map<string, GroupReviewDraft>());
  const groupDraftKey = JSON.stringify([session, review?.reviewId, groupView?.keeper.entryId,
    isolated ? candidate?.candidateId : null, readOnly ? review?.revision : null, readOnly]);
  useLayoutEffect(() => {
    setGroupHover(null);
    const body = dialog.current?.querySelector(".review-scroll");
    if (body) body.scrollTop = 0;
  }, [groupDraftKey]);
  useEffect(() => { setCandidateId(null); }, [review?.reviewId, focusCandidateId, isolated]);
  const saveGroupDraft = useCallback((draft: GroupReviewDraft) => { groupDrafts.current.set(groupDraftKey, draft); }, [groupDraftKey]);
  useLayoutEffect(() => {
    if (open && review) return thumbnailClient?.beginComparison();
  }, [thumbnailClient, open, review?.reviewId, review?.revision]);
  useOverlapReviewSize(dialog, open && Boolean(groupView));
  const outcome = useMemo(
    () => review && candidate ? comparisonOutcome(review, candidate) : null,
    [candidate, review],
  );

  useEffect(() => {
    if (previousOpen.current && !open && !preserveDraftOnHide) {
      groupDrafts.current.clear();
      setSession(value => value + 1);
      setCandidateId(null);
      setGroupExpanded(false);
      setGroupHover(null);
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
  const record = readOnly && review && candidate ? {
    evidence: <RecordEvidence candidate={candidate} focus={focus} completedPair={completedPair} />,
    labels: {
      existing: "A · " + outcomeLabels[outcome?.existing?.outcome ?? "uncertain"],
      incoming: "B · " + outcomeLabels[outcome?.incoming?.outcome ?? "uncertain"],
    },
    overview: <>
      {(["incoming", "existing"] as const).map(side => {
        const gallery = side === "existing" ? candidate.existing : review.incoming;
        const label = side === "existing" ? (completedPair ? "완료 앨범 A" : "기존 앨범 A") : (completedPair ? "완료 앨범 B" : "신규 앨범 B");
        return <RecordedEdition key={side} side={side} gallery={gallery} label={label} presentation={outcome?.[side]}
          cover={<GalleryThumbnail className="overlap-group-cover"
            thumbnailKey={reviewPageKey(review, candidate.candidateId, side, gallery.entryId, 1, 0)}
            consumer="review" priority="visible" client={thumbnailClient} alt={gallery.title + " 대표 페이지"} />} />;
      })}
    </>,
  } : undefined;
  if (!open && !review) return null;

  return (
    <dialog className={"review-dialog download-overlap-dialog" + (groupView ? " is-group-review" + (groupExpanded ? " is-expanded" : "") : "")} ref={dialog} aria-labelledby={titleId} aria-busy={loading || decisionPending || containmentLoading} onCancel={(event) => { event.preventDefault(); onClose(); }} onClose={event => { if (open && !event.currentTarget.open) onClose(); }}>
      <div className="review-form">
        <header className="dialog-header">
          <div>
            <h2 id={titleId}>{groupView?.confirmed && groupView.editions.length > 1 ? "합본 검토" : "판본 비교"}</h2>
            {groupView && readOnly && <span className="overlap-record-mode">{review?.state === "stale" ? "보유 목록 재검사 중" : historyItem ? "자동 분류 기록" : "판정 기록"} · 읽기 전용</span>}
            {focus ? <span className="overlap-ai-focus" title={[focus.reason, ...aiDetail(focus)].join("\n")}>
              {analysisLabel(focus)}
              {!readOnly && focus.appDecision && <b> · {appDecisionLabels[focus.appDecision]}</b>}
              {!readOnly && focus.ai && !focus.pages.length && <b> · {aiSuggestion(focus)}</b>}
              {" · "}A #{focus.a} / B #{focus.b}
            </span> : groupView?.editions.length === 1 && candidate && (
              <span className="overlap-ai-focus">
                {review?.state === "stale" ? "이전 비교 근거" : candidate.personalCategory ? "내 분류 · " + categoryLabels[candidate.personalCategory]
                  : candidate.personalScene ? "내 분류 · 같은 장면" : candidate.aiPairs?.length ? "AI · 같은 장면"
                  : "일반 비교 · 저장된 AI 판정 없음"}
              </span>
            )}
            {browserFixture && <small>브라우저 검토 fixture</small>}
            {groupView && !readOnly && autoMode === "strict_quarantine" ? <small className="overlap-group-auto" title="창을 닫으면 기존 자동 정리 기준으로 다시 검증합니다.">자동 정리</small> : null}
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
            {!readOnly && completedPair && onRescan && <button type="button" className="text-button" disabled={loading || decisionPending} onClick={onRescan}>두 앨범 다시 대조</button>}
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
            {error && !(!isolated && groupView && batchProgress?.failure) ? <div className="inline-error review-inline-error" role="alert">{error}</div> : null}
            {review.state === "stale" ? (
              <div className="download-overlap-stale-note" role="status">
                <FluentIcon glyph="\uE895" />
                <div>
                  <strong>이미 제외된 상대를 정리하고 현재 보유 목록으로 다시 검사 중입니다.</strong>
                  <span>이전 비교 근거는 확인용으로만 남아 있으며, 재검사가 끝나기 전에는 이 기록에서 추가 판정을 적용하지 않습니다.</span>
                </div>
              </div>
            ) : null}
            {isolated && review.candidates.length > 1 ? (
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
            {groupView ? <OverlapGroupReview key={groupDraftKey} record={record} thumbnailClient={open ? thumbnailClient : undefined}
              aiFocus={focus} focusCandidate={isolated ? candidate.candidateId : focus?.candidateId ?? focusCandidateId}
              group={groupView} disabled={decisionPending} loading={!isolated && containmentLoading} suspended={!open && preserveDraftOnHide}
              {...(!readOnly && {
                handoff: open ? (loading ? { prepared: handoff?.prepared } : handoff) : undefined,
                initialDraft: groupDrafts.current.get(groupDraftKey), onDraftChange: saveGroupDraft,
                loadPageEvidence: open ? loadPageEvidence : undefined,
                progress: isolated ? undefined : batchProgress, onApply: isolated ? undefined : onApplyContainmentBatch,
                onApplyEditions: isolated ? undefined : onApplyEditions, onDecision, onMerge: onMergePages,
              })}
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
            /> : <div className="inline-error" role="alert">비교 가능한 판본을 찾지 못했습니다.</div>}
          </div>
        ) : null}

        {readOnly && review && candidate && !historyItem ? (
          <div className="review-actions download-overlap-readonly-actions">
            <div role="note">
              <FluentIcon glyph="\uE8A5" />
              <span>
                <strong>읽기 전용 판정 기록</strong>
                <span>이 창에서는 판정을 바꾸거나 제외를 복구하지 않습니다. 목록에서 제외한 항목은 활동 기록이나 설정에서 관리할 수 있습니다.</span>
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
