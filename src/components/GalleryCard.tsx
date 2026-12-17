import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from "react";
import type { Gallery, GalleryDisplayMode, GalleryId, ViewId } from "../core/types";
import type { ExplorationExclusionContext, InternalArtifactScanProgress } from "../api/contracts";
import { languagePresentation } from "../data/languages";
import {
  galleryCoverThumbnailKey,
  thumbnailConsumerForView,
  type ThumbnailClient,
  type ThumbnailPriority,
} from "../thumbnail";
import { GalleryThumbnail } from "./GalleryThumbnail";
import { BookmarkButton } from "../features/personalLibrary/BookmarkButton";
import { useGalleryDownload } from "../state/downloadProgress";
import { GalleryStatusIcon } from "./GalleryStatusIcon";
import { GalleryArtists } from "./GalleryArtists";
import { MetadataChip } from "./MetadataChip";
import { GalleryProcessingBadge, processingSurfaceAttributes } from "./GalleryProcessingBadge";
import type { BackgroundOpenOptions } from "../state/downloadStatus";
import { fitTagChips, sortGalleryTags, splitGalleryTitle, type TagFitResult } from "./galleryCardLayout";
import { isCardControl, useCardContextMenu } from "./CardContextMenu";
import { AlbumContextMenu } from "./AlbumContextMenu";
import { galleryCreator } from "../state/galleryCreator";
import { ExcludedAlbumMenu } from "./ExcludedAlbumMenu";

type GalleryCardProps = {
  gallery: Gallery;
  thumbnailPriority?: ThumbnailPriority;
  thumbnailClient?: ThumbnailClient;
  view: ViewId;
  displayMode?: GalleryDisplayMode;
  explorationExcluded?: boolean;
  explorationExcludedLabel?: string;
  selected: boolean;
  /** Highlights the anchor gallery during neighborhood exploration independently of selection. */
  neighborhoodAnchor?: boolean;
  /** Disables excluded/quarantined blind overlays during neighborhood exploration. */
  disableBlindOverlay?: boolean;
  /** True only for the derived two-or-more-card batch selection mode. */
  selectionContext: boolean;
  favoriteMetadata: ReadonlySet<string>;
  duplicateCandidateCount?: number;
  internalDuplicateResultCount?: number;
  internalDuplicateProgress?: InternalArtifactScanProgress;
  keyboardFocusable?: boolean;
  onKeyboardFocus?: (id: GalleryId) => void;
  onSelect: (id: GalleryId, modifiers: { ctrlKey: boolean; shiftKey: boolean }) => void;
  onOpenDetail: (id: GalleryId, options?: BackgroundOpenOptions) => void;
  onOpenPreview?: (id: GalleryId) => void;
  onOpenArtifact: (id: GalleryId) => void;
  onOpenDownloadFolder?: (entryId: string) => void;
  onOpenReview: (id: GalleryId) => void;
  onOpenInternalReview?: (entryId: string) => void;
  onStatusDetail: (id: GalleryId) => void;
  onMetadataSearch: (value: string, options?: BackgroundOpenOptions) => void;
  onMetadataFavorite: (value: string) => void;
  onQueue?: (id: GalleryId) => void;
  onOpenNeighborhood?: (id: GalleryId) => void;
  onSetIdRangeBound?: (id: GalleryId, edge: "min" | "max") => void;
  onExclude?: (id: GalleryId) => void;
  onInspectExclusion?: (id: GalleryId, context: ExplorationExclusionContext) => void;
  onRestoreExclusion?: (id: GalleryId) => void;
  pendingAction?: boolean;
  pendingOperation?: "excluding" | "queuing" | "restoring";
};

const workLabel: Partial<Record<NonNullable<Gallery["download"]>["state"], string>> = {
  queued: "대기",
  resolving_metadata: "정보 확인 중",
  downloading: "다운로드 중",
  hashing: "해시 중",
  verifying: "검사 중",
  retry_wait: "재시도 대기",
  review_required: "검토 필요",
  interrupted: "중단됨",
  failed: "실패",
  completed: "완료",
  quarantined: "격리됨",
  cancelled: "취소됨",
};

const galleryCardMaximumCoverHeightRatio = 3 / 2;

export function compactFavoriteTagValues(
  tags: readonly string[],
  favoriteMetadata: ReadonlySet<string>,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  if (limit <= 0) return [];
  return tags.filter((tag) => favoriteMetadata.has(tag)).slice(0, limit);
}

function GalleryCardComponent({
  gallery,
  thumbnailPriority = "prefetch",
  thumbnailClient,
  view,
  displayMode = "detail",
  explorationExcluded = false,
  explorationExcludedLabel = "중복 판정으로 제외",
  selected,
  neighborhoodAnchor = false,
  disableBlindOverlay = false,
  selectionContext,
  favoriteMetadata,
  duplicateCandidateCount = 0,
  internalDuplicateResultCount = 0,
  internalDuplicateProgress,
  keyboardFocusable = true,
  onKeyboardFocus,
  onSelect,
  onOpenDetail,
  onOpenPreview,
  onOpenArtifact,
  onOpenDownloadFolder,
  onOpenReview,
  onOpenInternalReview,
  onStatusDetail,
  onMetadataSearch,
  onMetadataFavorite,
  onQueue,
  onOpenNeighborhood,
  onSetIdRangeBound,
  onExclude,
  onInspectExclusion,
  onRestoreExclusion,
  pendingAction,
  pendingOperation,
}: GalleryCardProps) {
  const menu = useCardContextMenu();
  const download = useGalleryDownload(gallery.id, gallery.download);
  const isExplorationBlind = !disableBlindOverlay && (download?.state === "quarantined" || explorationExcluded);
  const explorationBlindLabel = download?.state === "quarantined"
    ? "격리된 앨범"
    : explorationExcludedLabel;
  const progress = Math.min(
    100,
    Math.max(0, download?.state === "completed" ? 100 : download?.progress ?? 0),
  );
  const language = gallery.languageKnown === false
    ? { label: "언어 확인 중", icon: null, fallback: "?" }
    : languagePresentation[gallery.language];
  const { primary: displayTitle, secondary: subtitle } = splitGalleryTitle(gallery.title, gallery.subtitle);
  const thumbnailKey = useMemo(() => galleryCoverThumbnailKey(gallery), [gallery]);
  const thumbnailConsumer = thumbnailConsumerForView(view);
  const sortedTags = useMemo(() => displayMode === "detail"
    ? sortGalleryTags(gallery.tags, favoriteMetadata)
    : [], [displayMode, gallery.tags, favoriteMetadata]);
  const compactFavoriteTags = displayMode === "compact"
    ? compactFavoriteTagValues(gallery.tags, favoriteMetadata)
    : [];
  const compactFavoriteTagCount = compactFavoriteTags.length;
  const tagLayoutKey = `${gallery.title}\u0000${gallery.subtitle ?? ""}\u0000${sortedTags
    .map((tag) => `${tag.namespace}:${Number(tag.favorite)}:${tag.value}`)
    .join("\u0001")}`;
  const [tagLayout, setTagLayout] = useState<{ key: string; result: TagFitResult } | null>(null);
  const currentTagLayout = tagLayout?.key === tagLayoutKey
    ? tagLayout.result
    : { visibleCount: sortedTags.length, hiddenCount: 0, showOverflow: false };
  const visibleTags = sortedTags.slice(0, currentTagLayout.visibleCount);
  const hiddenTags = sortedTags.slice(currentTagLayout.visibleCount);
  const overflowDigitCount = String(Math.max(1, sortedTags.length)).length;
  const cardRef = useRef<HTMLElement>(null);
  const wasSelected = useRef(selected);
  const pointerFocus = useRef(false);
  const revealRef = useRef<HTMLDivElement>(null);
  const lastPoint = useRef<{ x: number; y: number } | null>(null);
  const resetTagPointer = useCallback(() => {
    lastPoint.current = null;
    revealRef.current?.removeAttribute("data-pointer-ready");
  }, []);
  useLayoutEffect(resetTagPointer, [resetTagPointer, gallery.id, displayMode, compactFavoriteTagCount]);

  // The reveal moves over the thumbnail. Wait for a new pointer movement
  // after it settles, even if the user has paused in the middle of a click.
  const trackTagPointer = (event: PointerEvent<HTMLElement>) => {
    const panel = revealRef.current;
    if (!panel || panel.hasAttribute("data-pointer-ready") || event.pointerType === "touch") return;
    const last = lastPoint.current;
    const { clientX: x, clientY: y } = event;
    if (!last || event.buttons || panel.getAnimations?.().some(a => a.pending || a.playState === "running")) {
      lastPoint.current = { x, y };
      return;
    }
    if (Math.hypot(x - last.x, y - last.y) >= 3) panel.dataset.pointerReady = "true";
  };

  const contentRef = useRef<HTMLDivElement>(null);
  const tagListRef = useRef<HTMLDivElement>(null);
  const tagChipRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const overflowMeasureRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const hasDuplicateCandidates = duplicateCandidateCount > 0;
  const hasInternalDuplicateResult = view === "downloads"
    && download?.state === "completed"
    && internalDuplicateResultCount > 0
    && Boolean(download.entryId)
    && Boolean(onOpenInternalReview);
  const visibleInternalDuplicateProgress = view === "downloads" ? internalDuplicateProgress : undefined;
  const internalScanPercent = Math.min(100, Math.max(0, visibleInternalDuplicateProgress?.progressPercent ?? 0));
  const internalScanStage = visibleInternalDuplicateProgress?.stage === "hashing"
    ? visibleInternalDuplicateProgress.totalPages > 0
      ? `페이지 ${visibleInternalDuplicateProgress.processedPages}/${visibleInternalDuplicateProgress.totalPages}`
      : "페이지 해시 계산"
    : visibleInternalDuplicateProgress?.stage === "comparing"
      ? visibleInternalDuplicateProgress.totalPairs > 0
        ? `비교 ${visibleInternalDuplicateProgress.comparedPairs}/${visibleInternalDuplicateProgress.totalPairs}`
        : "페이지 비교"
      : visibleInternalDuplicateProgress ? "결과 정리" : "";
  const isDownloadOverlapReview = download?.state === "review_required" && download.reviewKind === "gallery_duplicate";
  const showsGlobalDuplicate = hasDuplicateCandidates && !isDownloadOverlapReview;
  const cardStatusClass = download?.state === "completed"
    ? " is-complete"
    : download?.state === "downloading"
      ? " is-downloading"
      : showsGlobalDuplicate || ["review_required", "interrupted", "failed", "quarantined", "cancelled"].includes(download?.state ?? "")
        ? " has-problem"
        : "";
  const statusLabel = isDownloadOverlapReview
      ? `${gallery.title}, 다운로드 판본 중복, 검토 열기`
    : showsGlobalDuplicate
      ? `${gallery.title}, 중복 후보 ${duplicateCandidateCount}개, 검토 열기`
    : download?.state === "downloading"
    ? `${gallery.title}, 다운로드 중 ${progress}%, 작업 상태 열기`
    : download?.state === "review_required"
      ? `${gallery.title}, ${isDownloadOverlapReview ? "다운로드 판본 중복" : "중복 의심"}, 검토 열기`
      : download ? `${gallery.title}, ${workLabel[download.state]}, 작업 상태 열기` : "";

  const invalidateTagLayout = useCallback(() => {
    setTagLayout((current) => current ? null : current);
  }, []);

  useLayoutEffect(() => {
    // Keep the card itself available to context-menu/keyboard interaction,
    // while its ordinary download, bookmark and metadata controls stay inert.
    for (const child of Array.from(cardRef.current?.children ?? [])) {
      if (child instanceof HTMLElement) child.inert = isExplorationBlind;
    }
  }, [isExplorationBlind, displayMode, selectionContext]);

  const focusContainingViewport = useCallback(() => {
    const viewport = cardRef.current?.closest<HTMLElement>(
      ".gallery-viewport, .download-artist-folder-window-scroll",
    );
    if (viewport) {
      viewport.focus({ preventScroll: true });
      return true;
    }
    return false;
  }, []);

  useLayoutEffect(() => {
    if (wasSelected.current && !selected && pointerFocus.current) {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && cardRef.current?.contains(focused)) {
        if (!focusContainingViewport()) focused.blur();
      }
    }
    wasSelected.current = selected;
  }, [focusContainingViewport, selected]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    const tagList = tagListRef.current;
    if (!content || !tagList || !sortedTags.length || tagLayout?.key === tagLayoutKey) return;

    const style = getComputedStyle(tagList);
    const gapX = Number.parseFloat(style.columnGap) || 0;
    const gapY = Number.parseFloat(style.rowGap) || 0;
    if (tagList.clientWidth <= 0 || tagList.clientHeight <= 0) return;
    const measurements = tagChipRefs.current.slice(0, sortedTags.length).map((chip) => {
      const rect = chip?.getBoundingClientRect();
      return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
    });
    const overflowMeasurements = overflowMeasureRefs.current.slice(0, overflowDigitCount).map((chip) => {
      const rect = chip?.getBoundingClientRect();
      return { width: rect?.width ?? 0, height: rect?.height ?? 0 };
    });
    if (measurements.some(({ width, height }) => width <= 0 || height <= 0)
      || overflowMeasurements.some(({ width, height }) => width <= 0 || height <= 0)) return;
    const result = fitTagChips(
      measurements,
      overflowMeasurements,
      tagList.clientWidth,
      tagList.clientHeight,
      gapX,
      gapY,
    );
    setTagLayout({ key: tagLayoutKey, result });
  }, [overflowDigitCount, sortedTags.length, tagLayout, tagLayoutKey]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content || !sortedTags.length || typeof ResizeObserver === "undefined") return;
    let lastContentSize = { width: content.clientWidth, height: content.clientHeight };
    let resizeTimer: number | undefined;
    const observer = new ResizeObserver(() => {
      const next = { width: content.clientWidth, height: content.clientHeight };
      if (next.width === lastContentSize.width && next.height === lastContentSize.height) return;
      lastContentSize = next;
      window.clearTimeout(resizeTimer);
      // CSS and responsive columns still resize immediately. Mounting every
      // hidden chip and reading its geometry can wait until the drag settles.
      resizeTimer = window.setTimeout(invalidateTagLayout, 100);
    });
    observer.observe(content);
    let disposed = false;
    document.fonts?.ready.then(() => {
      if (!disposed) {
        window.clearTimeout(resizeTimer);
        invalidateTagLayout();
      }
    });
    return () => {
      disposed = true;
      window.clearTimeout(resizeTimer);
      observer.disconnect();
    };
  }, [displayMode, invalidateTagLayout, sortedTags.length]);

  const selectFromInteractiveTarget = (event: MouseEvent<HTMLElement>) => {
    if (isExplorationBlind) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    // A selected-card context still permits metadata navigation. Shift alone
    // selects a range; Ctrl/Meta metadata clicks keep background navigation.
    if (!event.shiftKey || event.ctrlKey || event.metaKey) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.detail <= 1) onSelect(gallery.id, event);
    return true;
  };

  const openStatus = (event: MouseEvent<HTMLButtonElement>) => {
    if (isExplorationBlind) return;
    if (selectFromInteractiveTarget(event)) return;
    event.stopPropagation();
    if (showsGlobalDuplicate || download?.state === "review_required") onOpenReview(gallery.id);
    else onStatusDetail(gallery.id);
  };

  const selectFromKeyboard = (event: KeyboardEvent<HTMLElement>) => {
    if (isExplorationBlind) return;
    if (event.target !== event.currentTarget) return;
    if (event.key === " ") {
      event.preventDefault();
      onSelect(gallery.id, { ctrlKey: true, shiftKey: false });
      return;
    }
    if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      if (view === "downloads" && download?.state === "completed" && onOpenDownloadFolder) {
        onOpenDownloadFolder(download.entryId);
      }
      else if (view === "downloads") onOpenArtifact(gallery.id);
      else onOpenDetail(gallery.id);
    }
  };

  const menuActions = {
    open: () => onOpenDetail(gallery.id),
    background: () => onOpenDetail(gallery.id, { background: true }),
    queue: onQueue ? () => onQueue(gallery.id) : undefined,
    folder: onOpenDownloadFolder && download ? () => onOpenDownloadFolder(download.entryId) : undefined,
    artifact: () => onOpenArtifact(gallery.id),
    review: hasDuplicateCandidates || isDownloadOverlapReview ? () => onOpenReview(gallery.id) : undefined,
    internalReview: hasInternalDuplicateResult && download && onOpenInternalReview ? () => onOpenInternalReview(download.entryId) : undefined,
    status: () => onStatusDetail(gallery.id),
    openNeighborhood: onOpenNeighborhood ? () => onOpenNeighborhood(gallery.id) : undefined,
    setIdRangeMin: onSetIdRangeBound ? () => onSetIdRangeBound(gallery.id, "min") : undefined,
    setIdRangeMax: onSetIdRangeBound ? () => onSetIdRangeBound(gallery.id, "max") : undefined,
    exclude: onExclude ? () => onExclude(gallery.id) : undefined,
    excludeLabel: view === "downloads" ? download?.state === "quarantined" ? "격리 해제·복원" : "목록에서 제외·격리…" : "앞으로 탐색에서 제외",
    excludeDisabled: view === "downloads" && download?.state !== "completed" && download?.state !== "quarantined",
    pending: Boolean(pendingAction || pendingOperation),
  };
  const pendingStatusLabel = pendingOperation === "excluding"
    ? "제외 처리 중…"
    : pendingOperation === "queuing"
      ? "대기열 추가 중…"
      : pendingOperation === "restoring"
        ? "복원 처리 중…"
        : pendingAction
          ? "처리 중…"
          : undefined;
  return (
    <>
    <article
      className={`gallery-card${displayMode === "compact" ? " is-compact" : ""}${compactFavoriteTagCount ? " has-compact-favorites" : ""}${selected ? " is-selected" : ""}${neighborhoodAnchor ? " is-neighborhood-anchor" : ""}${gallery.favorite ? " is-favorite" : ""}${cardStatusClass}${visibleInternalDuplicateProgress ? " is-internal-scanning" : ""}${isExplorationBlind ? " is-quarantined-blind is-exploration-blind" : ""}${isExplorationBlind && menu.anchor ? " is-exclusion-menu-open" : ""}${pendingOperation ? ` is-pending-action is-pending-${pendingOperation}` : ""}`}
      ref={cardRef}
      data-gallery-id={gallery.id}
      data-neighborhood-anchor={neighborhoodAnchor ? "true" : undefined}
      data-pending-operation={pendingOperation}
      aria-busy={pendingStatusLabel ? true : undefined}
      data-tour="hitomi-album"
      {...processingSurfaceAttributes(download, view === "explore" && !disableBlindOverlay, { duplicateCount: showsGlobalDuplicate ? duplicateCandidateCount : 0, exclusionLabel: explorationExcluded ? explorationExcludedLabel : undefined })}
      data-display-mode={displayMode}
      style={{ "--download-progress": `${progress}%` } as CSSProperties}
      role="listitem"
      tabIndex={keyboardFocusable || isExplorationBlind ? 0 : -1}
      aria-label={[
        gallery.title,
        subtitle || null,
        neighborhoodAnchor ? "기준 앨범" : null,
        download?.state === "completed" ? "다운로드 완료" : null,
        visibleInternalDuplicateProgress ? `내부 중복 검사 ${internalScanPercent}%` : null,
        pendingStatusLabel ?? null,
        isExplorationBlind ? `${explorationBlindLabel}, 호버 미리보기·우클릭 관리` : null,
        selected ? "선택됨" : "선택 안 됨",
      ].filter(Boolean).join(", ")}
      onKeyDown={(event) => { if (!menu.onKeyDown(event)) selectFromKeyboard(event); }}
      onKeyDownCapture={() => { pointerFocus.current = false; }}
      onPointerEnter={compactFavoriteTagCount ? trackTagPointer : undefined}
      onPointerMove={compactFavoriteTagCount ? trackTagPointer : undefined}
      onPointerLeave={compactFavoriteTagCount ? resetTagPointer : undefined}
      onPointerCancel={compactFavoriteTagCount ? resetTagPointer : undefined}
      onPointerDownCapture={() => { pointerFocus.current = true; }}
      onFocus={() => onKeyboardFocus?.(gallery.id)}
      onClick={(event) => {
        if (isExplorationBlind) return;
        if (isCardControl(event.target)) return;
        if (event.detail > 1) return;
        const modifiers = { ctrlKey: event.ctrlKey || event.metaKey, shiftKey: event.shiftKey };
        onSelect(gallery.id, modifiers);
      }}
      onDoubleClick={(event) => {
        if (isExplorationBlind) return;
        if (isCardControl(event.target)) return;
        if (event.ctrlKey || event.metaKey || event.shiftKey) return;
        event.currentTarget.focus();
        if (view === "downloads" && download?.state === "completed" && gallery.pages > 0 && onOpenPreview) onOpenPreview(gallery.id);
        else onOpenDetail(gallery.id);
      }}
      onContextMenu={(event) => {
        if (!isExplorationBlind && isCardControl(event.target)) return;
        menu.open(event);
      }}
    >
      {/* Both card layouts use the same rule: a single selection is a focus
          highlight; checkboxes only appear in a multi-selection context. */}
      {!isExplorationBlind && selectionContext ? <button type="button" className="card-select-toggle"
        aria-label={`${gallery.title} 선택 전환`} aria-pressed={selected}
        onClick={(event) => {
          event.stopPropagation();
          if (event.detail > 0) {
            if (selected && !event.shiftKey) focusContainingViewport();
            else cardRef.current?.focus({ preventScroll: true });
          }
          onSelect(gallery.id, { ctrlKey: true, shiftKey: event.shiftKey });
        }}>
        {selected ? "✓" : ""}
      </button> : null}
      <GalleryThumbnail
        className="cover"
        thumbnailKey={thumbnailKey}
        consumer={thumbnailConsumer}
        priority={thumbnailPriority}
        client={thumbnailClient}
        sizing="intrinsic"
        maxHeightToWidthRatio={galleryCardMaximumCoverHeightRatio}
        expectedAspectRatio={gallery.thumbnailWidth !== undefined && gallery.thumbnailHeight !== undefined
          ? { width: gallery.thumbnailWidth, height: gallery.thumbnailHeight }
          : undefined}
        alt={`${gallery.title} 표지`}
      >
        <span className="processing-preview-wash" aria-hidden="true" />
        {neighborhoodAnchor ? (
          <span className="neighborhood-anchor-badge" aria-hidden="true">기준</span>
        ) : null}
        <GalleryProcessingBadge gallery={gallery} overlay duplicateCount={showsGlobalDuplicate ? duplicateCandidateCount : 0}
          exclusionLabel={explorationExcluded ? explorationExcludedLabel : undefined}
          label={isExplorationBlind ? gallery.title + ", " + explorationBlindLabel : statusLabel} onClick={openStatus} />
        {language.icon || language.fallback ? (
          <span className="language-flag">
            {language.icon ? <img src={language.icon} alt={language.label} /> : <span>{language.fallback}</span>}
          </span>
        ) : null}
        {view === "downloads" ? (
          <div
            className="progress-track"
            role="progressbar"
            aria-label={`${download ? workLabel[download.state] : "다운로드"} 진행률`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={progress}
          >
            <span style={{ width: `${progress}%` }} />
          </div>
        ) : null}
        {displayMode === "compact" && compactFavoriteTagCount ? (
          <>
            <span
              className="compact-favorite-count-badge"
              role="note"
              aria-label={`즐겨찾기 태그 ${compactFavoriteTagCount}개`}
              title={`즐겨찾기 태그 ${compactFavoriteTagCount}개 · 카드에 마우스를 올리거나 초점을 두면 태그를 볼 수 있습니다`}
            >
              <span aria-hidden="true">★</span>
              <b>{compactFavoriteTagCount}</b>
            </span>
            <div
              ref={revealRef}
              className="compact-favorite-reveal"
              onClickCapture={event => {
                // Keyboard activation has no click count and remains available.
                if (!event.detail || event.currentTarget.dataset.pointerReady) return;
                event.preventDefault();
                event.stopPropagation();
                if (!isExplorationBlind && event.detail === 1) {
                  onSelect(gallery.id, { ctrlKey: event.ctrlKey || event.metaKey, shiftKey: event.shiftKey });
                }
              }}
              aria-label={`즐겨찾기 태그 ${compactFavoriteTagCount}개: ${compactFavoriteTags.join(", ")}`}
            >
              <div className="compact-favorite-reveal-heading" aria-hidden="true">
                <strong>즐겨찾기 태그</strong>
                <span>{compactFavoriteTagCount}</span>
              </div>
              <div className="compact-favorite-tags">
                {compactFavoriteTags.map((tag) => (
                  <MetadataChip
                    key={tag}
                    value={tag}
                    favorite
                    kind="tag"
                    onClickCapture={selectFromInteractiveTarget}
                    onSearch={onMetadataSearch}
                    onToggleFavorite={onMetadataFavorite}
                  />
                ))}
              </div>
            </div>
          </>
        ) : null}
        {displayMode === "compact" ? (
          <div className="compact-card-summary">
            <strong title={gallery.title}>{displayTitle}</strong>
            <GalleryArtists
              key={gallery.id}
              artist={gallery.artist}
              artists={gallery.artists}
              group={gallery.group ?? ""}
              compact
              disabled={isExplorationBlind}
              favoriteMetadata={favoriteMetadata}
              onClickCapture={selectFromInteractiveTarget}
              onSearch={onMetadataSearch}
              onToggleFavorite={onMetadataFavorite}
            />
            <small>
              <span>{gallery.pages}p · #{gallery.id}</span>
              {visibleInternalDuplicateProgress ? <b>내부 검사 {internalScanPercent}%</b> : null}
            </small>
          </div>
        ) : null}
        {displayMode === "compact" && hasInternalDuplicateResult ? (
          <button
            type="button"
            className="compact-internal-result-badge"
            aria-label={`${gallery.title}, 내부 중복 검토 결과 ${internalDuplicateResultCount}개 열기`}
            title={`내부 중복 검토 결과 ${internalDuplicateResultCount}개 · 클릭하여 검토`}
            onClick={(event) => {
              if (selectFromInteractiveTarget(event)) return;
              event.stopPropagation();
              onOpenInternalReview?.(download.entryId!);
            }}
          >
            <GalleryStatusIcon kind="warning" />
            <span>{internalDuplicateResultCount}</span>
          </button>
        ) : null}
        {!isExplorationBlind ? <span className="card-bookmark"><BookmarkButton gallery={gallery} compact /></span> : null}
      </GalleryThumbnail>
      {displayMode === "detail" ? <div ref={contentRef} className={`card-content${visibleInternalDuplicateProgress ? " has-internal-scan" : ""}`}>
        <div className="card-title" title={gallery.title}>
          <strong title={gallery.title}>{displayTitle}</strong>
          {subtitle ? <span className="title-sub">{subtitle}</span> : null}
        </div>
        <div className="card-byline" aria-label="작가 및 그룹">
          <GalleryArtists
            key={gallery.id}
            artist={gallery.artist}
            artists={gallery.artists}
            group={gallery.group ?? ""}
            disabled={isExplorationBlind}
            favoriteMetadata={favoriteMetadata}
            onClickCapture={selectFromInteractiveTarget}
            onSearch={onMetadataSearch}
            onToggleFavorite={onMetadataFavorite}
          />
          {gallery.group && galleryCreator(gallery).kind === "artist" ? (
            <>
              <span className="byline-separator" aria-hidden="true">·</span>
              <MetadataChip
                value={`group:${gallery.group}`}
                label={gallery.group}
                kind="byline"
                favorite={favoriteMetadata.has(`group:${gallery.group}`)}
                onClickCapture={selectFromInteractiveTarget}
                onSearch={onMetadataSearch}
                onToggleFavorite={onMetadataFavorite}
              />
            </>
          ) : null}
        </div>
        {visibleInternalDuplicateProgress ? (
          <div
            className="internal-duplicate-card-progress"
            role="progressbar"
            aria-label={`${gallery.title} 내부 중복 검사 · ${internalScanStage}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={internalScanPercent}
          >
            <span>내부 검사 {visibleInternalDuplicateProgress.artifactIndex}/{visibleInternalDuplicateProgress.totalArtifacts}</span>
            <i aria-hidden="true"><b style={{ width: `${internalScanPercent}%` }} /></i>
            <strong>{internalScanPercent}%</strong>
            <small>{internalScanStage}</small>
          </div>
        ) : null}
        <div ref={tagListRef} className="tag-list" aria-label={`태그: ${sortedTags.map((tag) => tag.value).join(", ")}`}>
          {visibleTags.map((tag, index) => (
            <MetadataChip
              key={`${tag.value}\u0000${index}`}
              ref={(chip) => { tagChipRefs.current[index] = chip; }}
              value={tag.value}
              favorite={tag.favorite}
              kind="tag"
              onClickCapture={selectFromInteractiveTarget}
              onSearch={onMetadataSearch}
              onToggleFavorite={onMetadataFavorite}
            />
          ))}
          {currentTagLayout.showOverflow ? (
            <span
              className="tag-overflow"
              role="note"
              aria-label={`추가 태그 ${currentTagLayout.hiddenCount}개`}
              title={hiddenTags.map((tag) => tag.value).join(", ")}
            >
              +{currentTagLayout.hiddenCount}
            </span>
          ) : null}
          {Array.from({ length: overflowDigitCount }, (_, index) => (
            <span
              key={`overflow-measure-${index + 1}`}
              ref={(chip) => { overflowMeasureRefs.current[index] = chip; }}
              className="tag-overflow tag-overflow-measure"
              aria-hidden="true"
            >
              +{"8".repeat(index + 1)}
            </span>
          ))}
        </div>
        <div className="meta-bottom">
          {hasInternalDuplicateResult ? (
            <button
              type="button"
              className="internal-result-badge"
              aria-label={`${gallery.title}, 내부 중복 검토 결과 ${internalDuplicateResultCount}개 열기`}
              title={`내부 중복 검토 결과 ${internalDuplicateResultCount}개 · 클릭하여 검토`}
              onClick={(event) => {
                if (selectFromInteractiveTarget(event)) return;
                event.stopPropagation();
                onOpenInternalReview?.(download.entryId!);
              }}
            >
              <GalleryStatusIcon kind="warning" />
              <span>내부 검토 {internalDuplicateResultCount}</span>
            </button>
          ) : null}
          <span>{gallery.pages}p</span>
          <span>#{gallery.id}</span>
        </div>
      </div> : null}
      {pendingStatusLabel ? (
        <div className="card-pending-overlay" aria-hidden="true">
          <span className="card-pending-spinner" />
          <strong>{pendingStatusLabel}</strong>
        </div>
      ) : null}
      {isExplorationBlind ? (
        <div className="quarantined-blind-overlay" aria-hidden="true">
          <GalleryStatusIcon kind="warning" />
          <strong>{explorationBlindLabel}</strong>
          <span>호버로 미리보기 · 우클릭으로 관리</span>
        </div>
      ) : null}
    </article>
    {menu.anchor && !isExplorationBlind ? <AlbumContextMenu anchor={menu.anchor} close={menu.close} label={displayTitle} gallery={{ ...gallery, download }} actions={menuActions} /> : null}
    {menu.anchor && isExplorationBlind && onInspectExclusion && onRestoreExclusion ? <ExcludedAlbumMenu
      anchor={menu.anchor} close={menu.close} label={displayTitle} galleryId={gallery.id} pending={pendingAction}
      onInspect={onInspectExclusion} onRestore={onRestoreExclusion} onOpenRetained={(id) => onOpenDetail(id)}
      onOpenNeighborhood={onOpenNeighborhood} /> : null}
    </>
  );
}

export const GalleryCard = memo(GalleryCardComponent);
