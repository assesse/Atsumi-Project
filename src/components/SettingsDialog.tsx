import { LoadMoreButton } from "./ListNavigation";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { SettingRange } from "./SettingRange";
import { createPortal } from "react-dom";
import packageMetadata from "../../package.json";
import type {
  ApiError,
  ApiResult,
  ExplorationExclusion,
  ExplorationExclusionRestoreResult,
  MaintenanceAction,
  MaintenanceResult,
  ProcessingMode,
  SettingsPatch,
  SettingsSnapshot,
  StorageUsageSnapshot,
  TagCatalogStatus,
} from "../api/contracts";
import type { GalleryId } from "../core/types";
import { splitGalleryTitle } from "./galleryCardLayout";
import {
  DANBOORU_FILE_TYPES,
  DANBOORU_RATINGS,
  DANBOORU_SORTS,
  defaultDanbooruSearchFilters,
  loadDanbooruSearchPreferences,
  saveDanbooruSearchPreferences,
  type DanbooruFileType,
  type DanbooruRating,
  type DanbooruSearchFilters,
} from "../danbooru/searchPreferences";
import {
  GALLERY_PREVIEW_PRESETS,
  HITOMI_PREVIEW_PRESETS,
  RELATED_PREVIEW_WIDTHS,
  galleryPreviewPresetIndex,
} from "../layout/galleryPreviewPresets";
import { parseGlobalSearchTagInput } from "../search/globalSearchRules";
import { DOWNLOAD_OVERLAP_AUTO_HELP } from "../state/downloadOverlapAuto";
import { resolveProcessingMode } from "../state/processingMode";
import type { AppUpdateCheckResult } from "../update/useAppUpdater";
import { FluentIcon } from "./FluentIcon";
import { DropdownSelect } from "./DropdownSelect";
import { AutostartSetting } from "./AutostartSetting";
import { MobileConnection } from "./MobileConnection";
import { isContentSource, workspaces, type ContentSource } from "../app/workspaceRegistry";
import { useSettingsAutosave } from "../hooks/useSettingsAutosave";
import { VIDEO_PREVIEW_WIDTHS, saveVideoPreviewWidth, useVideoPreviewWidth, type VideoPreviewSource } from "../features/platforms/previewPreferences";
import { IMAGE_PREVIEW_WIDTHS, saveImagePreviewWidth, useImagePreviewWidth, type ImagePreviewSource } from "../features/platforms/imagePreviewPreferences";
import { savePixivSafeOnly, usePixivSafeOnly } from "../features/pixiv/displayPreferences";
import { platformIcons } from "../app/platformIcons";
import atsumiLogo from "../assets/atsumi.svg";
import { XCollectionSettings } from "../features/x/XCollectionSettings";
import { OverlapAiSettings } from "./OverlapAiSettings";
import "./SettingsDialog.css";

type SettingsDialogProps = {
  desktopAi?: boolean;
  focusAi?: boolean;
  open: boolean;
  settings: SettingsSnapshot;
  loading: boolean;
  error: ApiError | null;
  onClose: () => void;
  onSave: (patch: SettingsPatch) => Promise<boolean>;
  onReplayTutorial?: (source?: ContentSource) => void;
  tutorialSourceLabel?: string;
  onChooseDownloadRoot?: () => Promise<ApiResult<string | null>>;
  onLoadStorageUsage: () => Promise<ApiResult<StorageUsageSnapshot>>;
  onPreviewLayout: (layout: { maxColumns: number; previewWidth: number } | null) => void;
  onPreviewFolderName: (template: string) => Promise<ApiResult<string>>;
  onMaintenance: (action: MaintenanceAction) => Promise<ApiResult<MaintenanceResult>>;
  onCheckForUpdates: () => Promise<AppUpdateCheckResult>;
  onTagCatalogRefresh: () => Promise<void>;
  tagCatalogStatus?: TagCatalogStatus;
  tagCatalogRefreshing: boolean;
  onLoadExplorationExclusions: () => Promise<ApiResult<ExplorationExclusion[]>>;
  onRestoreExplorationExclusions: (galleryIds: GalleryId[]) => Promise<ApiResult<ExplorationExclusionRestoreResult>>;
};

const DEFAULT_FOLDER_NAME_TEMPLATE = "[{artist}] {title} [{group}] {id}";
const EXCLUSION_RENDER_BATCH = 50;
const PROCESSING_MODES = [
  { value: "basic", label: "기본 · 최소 사용" },
  { value: "game_priority", label: "중간 · 게임 우선" },
  { value: "atsumi_priority", label: "고성능 · Atsumi 우선" },
] as const;
const PROCESSING_SUMMARY: Record<ProcessingMode, string> = {
  basic: "적은 작업으로 자원 사용 최소화",
  game_priority: "게임·다른 작업에 먼저 자원 배정",
  atsumi_priority: "Atsumi 처리 속도 우선 · 다른 작업이 느려질 수 있음",
};
const exclusionReasonLabel = (kind: ExplorationExclusion["reasons"][number]["kind"]): string => ({
  manual: "직접 제외",
  duplicate_hidden: "중복 숨김",
  duplicate_resolved: "중복 판정",
  duplicate_pair: "중복 아님 쌍",
})[kind];

const formatBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const unit = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / (1024 ** unit);
  return `${value.toLocaleString("ko-KR", {
    maximumFractionDigits: value >= 100 || unit === 0 ? 0 : value >= 10 ? 1 : 2,
  })} ${units[unit]}`;
};

function SettingCopy({ title, summary, detail }: {
  title: string;
  summary: string;
  detail?: string;
}) {
  const tooltipId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tooltip, setTooltip] = useState<HTMLSpanElement | null>(null);
  const [position, setPosition] = useState({ left: -10_000, top: -10_000 });
  const open = Boolean(detail) && (hovered || focused);

  const clearHoverTimer = useCallback(() => {
    if (hoverTimer.current === undefined) return;
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = undefined;
  }, []);

  useEffect(() => () => clearHoverTimer(), [clearHoverTimer]);

  useLayoutEffect(() => {
    if (!open || !trigger.current || !tooltip) return undefined;
    const updatePlacement = () => {
      if (!trigger.current) return;
      const triggerRect = trigger.current.getBoundingClientRect();
      const tooltipRect = tooltip.getBoundingClientRect();
      const viewportPadding = 8;
      const gap = 8;
      const left = Math.max(
        viewportPadding,
        Math.min(
          triggerRect.left + triggerRect.width / 2 - tooltipRect.width / 2,
          window.innerWidth - tooltipRect.width - viewportPadding,
        ),
      );
      const above = triggerRect.top - tooltipRect.height - gap;
      const below = Math.min(
        triggerRect.bottom + gap,
        window.innerHeight - tooltipRect.height - viewportPadding,
      );
      setPosition({ left, top: Math.max(viewportPadding, above >= viewportPadding ? above : below) });
    };
    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    window.addEventListener("scroll", updatePlacement, true);
    return () => {
      window.removeEventListener("resize", updatePlacement);
      window.removeEventListener("scroll", updatePlacement, true);
    };
  }, [detail, open, tooltip]);

  const portalHost = trigger.current?.closest("dialog") ?? document.body;
  return (
    <div className={`setting-copy${detail ? " has-help" : ""}`}>
      <div className="setting-copy-heading">
        <strong>{title}</strong>
        {detail ? (
          <button
            ref={trigger}
            type="button"
            className="setting-help-trigger"
            aria-label={`${title} 자세한 설명`}
            aria-describedby={open ? tooltipId : undefined}
            onMouseEnter={() => {
              clearHoverTimer();
              hoverTimer.current = window.setTimeout(() => {
                hoverTimer.current = undefined;
                setHovered(true);
              }, 180);
            }}
            onMouseLeave={() => { clearHoverTimer(); setHovered(false); }}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return;
              event.preventDefault();
              clearHoverTimer();
              setHovered(false);
              setFocused(false);
              event.currentTarget.blur();
            }}
          >
            <FluentIcon glyph="\uE946" />
          </button>
        ) : null}
      </div>
      <span className="setting-summary">{summary}</span>
      {open && detail ? createPortal(
        <span
          ref={setTooltip}
          id={tooltipId}
          role="tooltip"
          className="setting-help-tooltip"
          style={position}
        >
          {detail}
        </span>,
        portalHost,
      ) : null}
    </div>
  );
}

export function SettingsDialog({
  desktopAi, focusAi,
  open,
  settings,
  loading,
  error,
  onClose,
  onSave,
  onReplayTutorial,
  onChooseDownloadRoot,
  onLoadStorageUsage,
  onPreviewLayout,
  onPreviewFolderName,
  onMaintenance,
  onCheckForUpdates,
  onTagCatalogRefresh,
  tagCatalogStatus,
  tagCatalogRefreshing,
  onLoadExplorationExclusions,
  onRestoreExplorationExclusions,
}: SettingsDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const scrollRoot = useRef<HTMLElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const closingInternally = useRef(false);
  const wasOpen = useRef(false);
  const aiJumpPending = useRef(false);
  const [draft, setDraft] = useState<SettingsSnapshot>(settings);
  const draftRef = useRef(draft);
  const inputEdits = useRef<SettingsPatch>({});
  const [validationError, setValidationError] = useState("");
  const [danbooruSaveError, setDanbooruSaveError] = useState(false);
  const autosave = useSettingsAutosave(onSave);
  const saving = autosave.status === "saving" || autosave.status === "pending";
  const commitInputsRef = useRef<() => boolean>(() => true);
  const [folderChoosing, setFolderChoosing] = useState(false);
  const [folderChoiceError, setFolderChoiceError] = useState("");
  const folderChoiceRequest = useRef(0);
  const folderChoiceBusy = useRef(false);
  const [folderPreview, setFolderPreview] = useState("");
  const [folderPreviewError, setFolderPreviewError] = useState("");
  const folderPreviewRequest = useRef(0);
  const [maintenanceBusy, setMaintenanceBusy] = useState<MaintenanceAction["kind"] | null>(null);
  const [maintenanceMessage, setMaintenanceMessage] = useState("");
  const [updateCheckBusy, setUpdateCheckBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState("");
  const [rebuildOptions, setRebuildOptions] = useState({ thumbnail: true, duplicate: false, internal: false, autoFind: false });
  const [activeTab, setActiveTab] = useState<"general" | ContentSource>("general");
  const [danbooruDraft, setDanbooruDraft] = useState<DanbooruSearchFilters>(defaultDanbooruSearchFilters);
  const [exclusions, setExclusions] = useState<ExplorationExclusion[]>([]);
  const [exclusionsLoading, setExclusionsLoading] = useState(false);
  const [exclusionsError, setExclusionsError] = useState("");
  const [selectedExclusionIds, setSelectedExclusionIds] = useState<Set<GalleryId>>(new Set());
  const [restoringExclusions, setRestoringExclusions] = useState(false);
  const [exclusionManagerOpen, setExclusionManagerOpen] = useState(false);
  const [visibleExclusionCount, setVisibleExclusionCount] = useState(EXCLUSION_RENDER_BATCH);
  const exclusionRequest = useRef(0);
  const [includeTagInput, setIncludeTagInput] = useState(settings.searchIncludeTags.join("\n"));
  const [excludeTagInput, setExcludeTagInput] = useState(settings.searchExcludeTags.join("\n"));
  const [storageUsage, setStorageUsage] = useState<StorageUsageSnapshot | null>(null);
  const [storageUsageLoading, setStorageUsageLoading] = useState(false);
  const [storageUsageError, setStorageUsageError] = useState("");
  const recordingStorage = storageUsage?.recordingStorage;
  const directSsd = recordingStorage?.destinationKind === "ssd";
  const recordingStorageSummary = !settings.downloadRoot.trim() ? "먼저 다운로드 폴더를 선택하세요."
    : directSsd ? "다운로드 폴더가 SSD입니다. 이곳에 바로 저장합니다."
    : !recordingStorage ? (storageUsageLoading ? "저장 디스크 확인 중…" : "저장 디스크를 확인하지 못했습니다.")
    : recordingStorage.destinationKind === "unknown" ? "다운로드 폴더의 디스크 종류를 확인하지 못했습니다."
    : recordingStorage.stagingAvailable ? "다운로드 폴더는 HDD · SSD에서 녹화 후 이동"
    : recordingStorage.detectedSsds > 0 ? "SSD 여유 공간 부족 · 이 옵션을 끄면 HDD에 직접 저장"
    : "사용 가능한 SSD 없음 · 이 옵션을 끄면 다운로드 폴더에 저장";
  const storageUsageRequest = useRef(0);
  const storageUsageLoadingRef = useRef(false);
  const storageUsageRequestedPath = useRef<string | null>(null);
  const storageUsagePath = useRef<string | null>(null);
  const storageUsageLoadedAt = useRef(0);

  useLayoutEffect(() => {
    // Each category starts at its first option; a different tab's offset is unrelated.
    if (open && scrollRoot.current) scrollRoot.current.scrollTop = 0;
  }, [activeTab, open]);

  useEffect(() => {
    if (open && !wasOpen.current) {
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const restored = { ...settings, ...autosave.unsaved(), ...inputEdits.current };
      draftRef.current = restored;
      setDraft(restored);
      setFolderChoiceError("");
      setMaintenanceMessage("");
      setUpdateMessage("");
      aiJumpPending.current = Boolean(focusAi);
      setActiveTab(focusAi ? "hitomi" : "general");
      setDanbooruDraft(loadDanbooruSearchPreferences());
      exclusionRequest.current += 1;
      setExclusionManagerOpen(false);
      setExclusions([]);
      setExclusionsLoading(false);
      setExclusionsError("");
      setSelectedExclusionIds(new Set());
      setRestoringExclusions(false);
      setVisibleExclusionCount(EXCLUSION_RENDER_BATCH);
      setIncludeTagInput(restored.searchIncludeTags.join("\n"));
      setExcludeTagInput(restored.searchExcludeTags.join("\n"));
      onPreviewLayout({ maxColumns: restored.maxColumns, previewWidth: restored.previewWidth });
      if (!dialog.current?.open) dialog.current?.showModal();
      if (!focusAi) window.requestAnimationFrame(() => closeButton.current?.focus());
    } else if (!open && wasOpen.current && dialog.current?.open) {
      commitInputsRef.current();
      void autosave.flush();
      closingInternally.current = true;
      dialog.current.close();
      onPreviewLayout(null);
      const target = opener.current;
      opener.current = null;
      window.requestAnimationFrame(() => {
        if (target?.isConnected) target.focus();
        else document.querySelector<HTMLElement>('[aria-label="설정"]')?.focus();
      });
    }
    wasOpen.current = open;
  }, [open, focusAi, onPreviewLayout, settings, autosave.flush, autosave.unsaved]);

  // The first open renders General before Hitomi. Wait for the destination
  // tab to mount and finish resetting its own scroll position.
  useEffect(() => {
    if (!open || activeTab !== "hitomi" || !aiJumpPending.current) return;
    const target = scrollRoot.current?.querySelector<HTMLElement>("#settings-overlap-ai");
    if (!target) return;
    const frame = window.requestAnimationFrame(() => {
      aiJumpPending.current = false;
      target.scrollIntoView?.({ block: "center" });
      (target.querySelector("select") ?? target).focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, activeTab]);

  useEffect(() => () => { folderChoiceRequest.current++; folderChoiceBusy.current = false; }, []);
  useEffect(() => {
    if (!open) { folderChoiceRequest.current++; folderChoiceBusy.current = false; setFolderChoosing(false); }
  }, [open]);

  const chooseDownloadRoot = async () => {
    if (!onChooseDownloadRoot || folderChoiceBusy.current) return;
    folderChoiceBusy.current = true; setFolderChoosing(true); setFolderChoiceError("");
    const request = ++folderChoiceRequest.current;
    try {
      const result = await onChooseDownloadRoot();
      if (request !== folderChoiceRequest.current) return;
      if (result.ok) {
        if (result.data !== null) patch("downloadRoot", result.data);
      } else setFolderChoiceError(result.error.message);
    } catch {
      if (request === folderChoiceRequest.current) setFolderChoiceError("폴더 선택 창을 열지 못했습니다. 경로를 직접 입력하거나 다시 시도해 주세요.");
    } finally {
      if (request === folderChoiceRequest.current) { folderChoiceBusy.current = false; setFolderChoosing(false); }
    }
  };

  const loadStorageUsage = useCallback((force = false) => {
    const requestedPath = settings.downloadRoot.trim();
    if (storageUsageLoadingRef.current && storageUsageRequestedPath.current === requestedPath) return;
    const fresh = storageUsagePath.current === requestedPath
      && Date.now() - storageUsageLoadedAt.current < 30_000;
    if (!force && fresh && !storageUsageLoadingRef.current) return;
    const request = ++storageUsageRequest.current;
    storageUsageRequestedPath.current = requestedPath;
    storageUsageLoadingRef.current = true;
    setStorageUsageLoading(true);
    setStorageUsageError("");
    if (storageUsagePath.current !== requestedPath) setStorageUsage(null);
    void onLoadStorageUsage().then((result) => {
      if (storageUsageRequest.current !== request) return;
      if (result.ok) {
        setStorageUsage(result.data);
        storageUsagePath.current = requestedPath;
        storageUsageLoadedAt.current = Date.now();
      } else {
        setStorageUsageError(result.error.message);
      }
      storageUsageLoadingRef.current = false;
      setStorageUsageLoading(false);
    }).catch(() => {
      if (storageUsageRequest.current !== request) return;
      setStorageUsageError("저장공간 사용량을 불러오지 못했습니다.");
      storageUsageLoadingRef.current = false;
      setStorageUsageLoading(false);
    });
  }, [onLoadStorageUsage, settings.downloadRoot]);

  useEffect(() => {
    if (!open) return;
    loadStorageUsage();
  }, [loadStorageUsage, open]);

  useEffect(() => {
    if (!open) return undefined;
    const request = ++folderPreviewRequest.current;
    const timer = window.setTimeout(() => {
      void onPreviewFolderName(draft.folderNameTemplate).then((result) => {
        if (folderPreviewRequest.current !== request) return;
        if (result.ok) {
          setFolderPreview(result.data);
          setFolderPreviewError("");
        } else {
          setFolderPreview("");
          setFolderPreviewError(result.error.message);
        }
      }).catch(() => {
        if (folderPreviewRequest.current !== request) return;
        setFolderPreview("");
        setFolderPreviewError("미리보기를 만들 수 없습니다.");
      });
    }, 125);
    return () => window.clearTimeout(timer);
  }, [draft.folderNameTemplate, onPreviewFolderName, open]);

  useEffect(() => {
    if (open && activeTab === "hitomi") return;
    exclusionRequest.current += 1;
    setExclusionManagerOpen(false);
    setExclusions([]);
    setExclusionsLoading(false);
    setExclusionsError("");
    setSelectedExclusionIds(new Set());
    setVisibleExclusionCount(EXCLUSION_RENDER_BATCH);
  }, [activeTab, open]);

  const loadExclusionManager = () => {
    const request = ++exclusionRequest.current;
    setExclusionManagerOpen(true);
    setExclusionsLoading(true);
    setExclusionsError("");
    setExclusions([]);
    setSelectedExclusionIds(new Set());
    setVisibleExclusionCount(EXCLUSION_RENDER_BATCH);
    void onLoadExplorationExclusions().then((result) => {
      if (exclusionRequest.current !== request) return;
      if (result.ok) setExclusions(result.data);
      else setExclusionsError(result.error.message);
      setExclusionsLoading(false);
    }).catch(() => {
      if (exclusionRequest.current !== request) return;
      setExclusionsError("탐색 제외 앨범을 불러오지 못했습니다.");
      setExclusionsLoading(false);
    });
  };

  const closeExclusionManager = () => {
    exclusionRequest.current += 1;
    setExclusionManagerOpen(false);
    setExclusions([]);
    setExclusionsLoading(false);
    setExclusionsError("");
    setSelectedExclusionIds(new Set());
    setVisibleExclusionCount(EXCLUSION_RENDER_BATCH);
  };

  const updateDraft = (changes: SettingsPatch) => {
    draftRef.current = { ...draftRef.current, ...changes };
    setDraft(draftRef.current);
  };
  const patch = <K extends keyof SettingsPatch>(key: K, value: SettingsSnapshot[K], deferred = false) => {
    const changes = { [key]: value } as SettingsPatch;
    updateDraft(changes);
    if (deferred) inputEdits.current = { ...inputEdits.current, ...changes };
    else {
      delete inputEdits.current[key];
      autosave.enqueue(changes, typeof value === "number" ? 180 : 0);
    }
  };
  const commitInputs = () => {
    const changes = { ...inputEdits.current };
    const errors: string[] = [];
    const reject = (key: keyof SettingsPatch, message: string) => { delete changes[key]; errors.push(message); };
    if (changes.downloadRoot !== undefined && !changes.downloadRoot.trim()) reject("downloadRoot", "다운로드 폴더를 선택하거나 경로를 입력하세요.");
    if (changes.folderNameTemplate !== undefined && !changes.folderNameTemplate.trim()) reject("folderNameTemplate", "폴더 이름을 입력하세요.");
    const limits = { concurrentImageRequests: [1, 30, "동시 이미지 요청"], downloadAdaptiveMaxRequests: [1, 8, "자동 조절 최대 요청"], requestStartIntervalMs: [0, 5000, "요청 시작 간격"] } as const;
    for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
      const value = changes[key], [min, max, label] = limits[key];
      if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) reject(key, `${label}: ${min}~${max} 사이의 정수를 입력하세요.`);
    }
    if (changes.searchIncludeTags || changes.searchExcludeTags) {
      const { searchIncludeTags, searchExcludeTags } = draftRef.current;
      if (searchIncludeTags.some(tag => searchExcludeTags.includes(tag))) {
        delete changes.searchIncludeTags; delete changes.searchExcludeTags;
        errors.push("같은 태그를 포함·제외에 동시에 지정할 수 없습니다.");
      } else {
        // These two lists form one rule; never persist half of an edit.
        changes.searchIncludeTags = searchIncludeTags;
        changes.searchExcludeTags = searchExcludeTags;
      }
    }
    for (const key of Object.keys(changes) as (keyof SettingsPatch)[]) delete inputEdits.current[key];
    if (Object.keys(changes).length) autosave.enqueue(changes);
    setValidationError(errors.join(" "));
    return !errors.length;
  };
  commitInputsRef.current = commitInputs;
  const changeDanbooru = (filters: DanbooruSearchFilters) => {
    setDanbooruDraft(filters);
    setDanbooruSaveError(!saveDanbooruSearchPreferences(filters));
  };

  const previewLayout = (maxColumns: number, previewWidth: number) => {
    onPreviewLayout({ maxColumns, previewWidth });
  };

  const close = () => {
    commitInputs();
    void autosave.flush();
    onPreviewLayout(null);
    onClose();
  };

  const restorePreferenceDefaults = () => {
    const maxColumns = 3;
    const previewWidth = 220;
    const defaults: SettingsPatch = {
      autoFindHistoryMode: "newer_than_latest_owned",
      downloadCheckMode: "local", downloadOverlapAutoMode: "off",
      explorePageSize: 50,
      danbooruPageSize: 60,
      maxColumns,
      previewWidth,
      danbooruPreviewWidth: 190,
      relatedPreviewWidth: 240,
      privacyOnStartup: true,
      concurrentImageRequests: 5,
      downloadAdaptiveConcurrency: true,
      processingMode: "basic",
      highPerformanceProcessing: false,
      downloadAdaptiveMaxRequests: 8,
      requestStartIntervalMs: 25,
    };
    updateDraft(defaults);
    for (const key of Object.keys(defaults) as (keyof SettingsPatch)[]) delete inputEdits.current[key];
    autosave.enqueue(defaults);
    setValidationError("");
    previewLayout(maxColumns, previewWidth);
    setMaintenanceMessage("화면·미리보기·네트워크 설정을 기본값으로 되돌렸습니다.");
  };

  const runMaintenance = async (action: MaintenanceAction) => {
    if (action.kind === "factoryReset" && !window.confirm("설정, 검색·다운로드 목록, 작가·그룹 즐겨찾기와 중복 판정 기록을 초기화할까요? 받은 파일, 앨범·페이지 즐겨찾기와 작성한 코멘트는 남습니다. 앱이 종료되며, 다시 열면 초기화가 적용됩니다.")) return;
    if (!commitInputs() || !await autosave.flush()) return;
    setMaintenanceBusy(action.kind);
    const result = await onMaintenance(action);
    setMaintenanceBusy(null);
    setMaintenanceMessage(result.ok ? result.data.completedSteps.join(" · ") : result.error.message);
  };

  const checkForUpdates = async () => {
    if (updateCheckBusy) return;
    setUpdateCheckBusy(true);
    setUpdateMessage("");
    try {
      const result = await onCheckForUpdates();
      if (result.status === "available") {
        setUpdateMessage(`v${result.info.version} 업데이트를 확인했습니다. 업데이트 창에서 설치할 수 있습니다.`);
      } else if (result.status === "current") {
        setUpdateMessage("현재 최신 버전입니다.");
      } else if (result.status === "unavailable") {
        setUpdateMessage("설치형 데스크톱 앱에서 업데이트를 확인할 수 있습니다.");
      } else {
        setUpdateMessage(result.message);
      }
    } catch {
      setUpdateMessage("업데이트 정보를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.");
    } finally {
      setUpdateCheckBusy(false);
    }
  };

  const restoreExclusions = async (galleryIds: GalleryId[]) => {
    if (!galleryIds.length) return;
    setRestoringExclusions(true);
    setExclusionsError("");
    const restored = new Set<GalleryId>();
    try {
      for (let offset = 0; offset < galleryIds.length; offset += 200) {
        const result = await onRestoreExplorationExclusions(galleryIds.slice(offset, offset + 200));
        if (!result.ok) {
          setExclusionsError(result.error.message);
          break;
        }
        result.data.restoredGalleryIds.forEach((id) => restored.add(id));
      }
    } catch {
      setExclusionsError("선택한 앨범의 제외 또는 숨김을 해제하지 못했습니다.");
    } finally {
      if (restored.size) {
        setExclusions((current) => current.filter((item) => !restored.has(item.galleryId)));
        setSelectedExclusionIds((current) => new Set([...current].filter((id) => !restored.has(id))));
      }
      setRestoringExclusions(false);
    }
  };

  const overlappingSearchTags = draft.searchIncludeTags.filter((tag) =>
    draft.searchExcludeTags.includes(tag));
  const visibleExclusions = exclusions.slice(0, visibleExclusionCount);
  const tagCatalogIncomplete = !tagCatalogStatus?.entryCount
    || tagCatalogStatus.artistCount === 0
    || tagCatalogStatus.groupCount === 0;

  return (
    <dialog
      className="settings-dialog"
      ref={dialog}
      aria-labelledby="settings-dialog-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClose={() => {
        if (closingInternally.current) {
          closingInternally.current = false;
          return;
        }
        onClose();
      }}
    >
      <div className="settings-form" onBlur={commitInputs} onKeyDown={event => {
        if (event.key === "Enter" && event.target instanceof HTMLInputElement && !["checkbox", "range"].includes(event.target.type)) {
          event.preventDefault(); event.target.blur();
        }
      }}>
        <header className="dialog-header">
          <div>
            <span className="eyebrow">SETTINGS</span>
            <h2 id="settings-dialog-title">설정</h2>
          </div>
          <div className="dialog-header-actions">
            <span className="settings-save-status" role="status" aria-live="polite">{validationError ? "입력 확인 필요" : autosave.status === "error" || danbooruSaveError ? "저장 실패" : saving ? "저장 중…" : autosave.status === "saved" ? "저장됨" : "자동 저장"}</span>
            <button ref={closeButton} type="button" data-tour="settings-close" className="icon-button small" title="닫기" aria-label="닫기" onClick={close}>
              <FluentIcon glyph="\uE711" />
            </button>
          </div>
        </header>
        <nav className="settings-nav" role="tablist" aria-label="설정 분류">
          <button type="button" role="tab" aria-selected={activeTab === "general"}
            className={activeTab === "general" ? "is-active" : ""} onClick={() => setActiveTab("general")}>
            <img className="settings-tab-icon" src={atsumiLogo} alt="" aria-hidden="true" /><span>일반</span>
          </button>
          {workspaces.map(workspace => (
            <button key={workspace.id} type="button" role="tab" aria-selected={activeTab === workspace.id}
              className={activeTab === workspace.id ? "is-active" : ""} onClick={() => setActiveTab(workspace.id)}>
              <img className="settings-tab-icon" src={platformIcons[workspace.id]} alt="" aria-hidden="true" />
              <span>{workspace.label}</span>
            </button>
          ))}
        </nav>
        <div className="settings-layout settings-layout-single">
          {error || validationError || autosave.status === "error" || danbooruSaveError ? <div className="settings-feedback">
            {error ? <div className="inline-error" role="alert">{error.message}</div> : null}
            {validationError ? <p className="inline-error" role="alert">{validationError}</p> : null}
            {autosave.status === "error" || danbooruSaveError ? <div className="settings-save-error" role="alert"><span>변경 내용을 저장하지 못했습니다.</span><button type="button" className="text-button" onClick={() => { void autosave.flush(); if (danbooruSaveError) changeDanbooru(danbooruDraft); }}>다시 시도</button></div> : null}
          </div> : null}
          <section ref={scrollRoot} className="settings-content" data-settings-scroll-root="true">
              {activeTab === "x" ? (
                <section className="settings-group" aria-labelledby="settings-x-display-title">
                  <h3 id="settings-x-display-title">수집과 표시</h3>
                  <XCollectionSettings />
                </section>
              ) : null}
              {activeTab === "soop" || activeTab === "youtube" ? (
                <section className="settings-group" aria-labelledby="settings-video-preview-title">
                  <h3 id="settings-video-preview-title">동영상 미리보기</h3>
                  <VideoPreviewSettings key={activeTab} source={activeTab} />
                </section>
              ) : null}
              {activeTab === "pinterest" || activeTab === "pixiv" ? (
                <section className="settings-group" aria-labelledby="settings-image-preview-title">
                  <h3 id="settings-image-preview-title">카드와 목록</h3>
                  <ImagePreviewSettings key={activeTab} source={activeTab} />
                </section>
              ) : null}
              {activeTab !== "danbooru" ? <>
                <section className="settings-group" aria-labelledby="settings-storage-title" hidden={activeTab !== "general"}>
                  <h3 id="settings-storage-title">저장 위치</h3>
                  <div className="setting-row download-folder-setting" data-tour="download-folder" hidden={activeTab !== "general"}>
                    <div><strong>다운로드 폴더</strong><span>앨범·이미지·녹화의 저장 위치</span></div>
                    <div className="setting-path-field">
                      <div className="setting-path-control">
                        <input value={draft.downloadRoot} placeholder="폴더를 선택하세요" aria-label="다운로드 폴더" disabled={loading || folderChoosing} onChange={(event) => patch("downloadRoot", event.target.value, true)} />
                        <button type="button" className="text-button" disabled={loading || saving || folderChoosing || !onChooseDownloadRoot} onClick={() => void chooseDownloadRoot()}><FluentIcon glyph="\uE8B7" />{folderChoosing ? "선택 중…" : "폴더 선택"}</button>
                      </div>
                      {folderChoiceError ? <span className="setting-validation-error" role="alert">{folderChoiceError}</span> : null}
                    </div>
                  </div>
                </section>
                <section className="settings-group" aria-labelledby="settings-startup-title" hidden={activeTab !== "general"}>
                  <h3 id="settings-startup-title">시작과 사용 안내</h3>
                  {onReplayTutorial ? <div className="setting-row settings-tutorial-row" hidden={activeTab !== "general"}>
                    <div><strong>튜토리얼</strong></div>
                    <DropdownSelect ariaLabel="튜토리얼 다시 보기" className="settings-tutorial-select" menuMinWidth={148} value="" options={[
                      { value: "", label: "다시 체험하기" },
                      ...workspaces.map(workspace => ({ value: workspace.id, label: workspace.label })),
                    ]} onChange={(source) => {
                      if (!loading && !saving && !folderChoosing && isContentSource(source)) { close(); onReplayTutorial(source); }
                    }} />
                  </div> : null}
                  <AutostartSetting active={open && activeTab === "general"} />
                  <div className="setting-row" hidden={activeTab !== "general"}>
                    <div>
                      <strong>프라이버시 모드 상태로 시작</strong>
                    </div>
                    <label className="setting-checkbox">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="프라이버시 모드 상태로 시작"
                        checked={draft.privacyOnStartup ?? true}
                        onChange={(event) => patch("privacyOnStartup", event.target.checked)}
                      />
                    </label>
                  </div>
                </section>
                <MobileConnection active={open && activeTab === "general"} />
                <section className="settings-group storage-usage-panel" aria-labelledby="storage-usage-title" hidden={activeTab !== "general"}>
                  <header className="storage-usage-header">
                    <div>
                      <h3 id="storage-usage-title">저장공간 사용량</h3>
                      <p>파일이 많으면 계산에 시간이 걸릴 수 있습니다.</p>
                    </div>
                    <button
                      type="button"
                      className="text-button"
                      disabled={storageUsageLoading}
                      onClick={() => loadStorageUsage(true)}
                    >{storageUsageLoading ? "계산 중" : "새로고침"}</button>
                  </header>
                  {storageUsageError ? <p className="storage-usage-error" role="alert">{storageUsageError}</p> : null}
                  {!storageUsage && storageUsageLoading ? <p className="storage-usage-loading" role="status">파일과 디스크 용량을 계산하고 있습니다.</p> : null}
                  {storageUsage ? <>
                    <div className="storage-summary-grid">
                      <article>
                        <span>시스템 데이터</span>
                        <data value={storageUsage.systemBytes ?? storageUsage.diskCache.bytes + storageUsage.appData.bytes}>{formatBytes(storageUsage.systemBytes ?? storageUsage.diskCache.bytes + storageUsage.appData.bytes)}</data>
                        <small>캐시·설정·DB</small>
                      </article>
                      <article>
                        <span>미디어</span>
                        <data value={storageUsage.mediaBytes ?? storageUsage.downloads.bytes}>{formatBytes(storageUsage.mediaBytes ?? storageUsage.downloads.bytes)}</data>
                        <small>다운로드·녹화·스크린샷</small>
                      </article>
                    </div>
                    {storageUsage.warnings.length ? <ul className="storage-usage-warnings">
                      {storageUsage.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                    </ul> : null}
                  </> : null}
                </section>
                <section className="settings-group" aria-labelledby="settings-reset-title" hidden={activeTab !== "general"}>
                  <h3 id="settings-reset-title">초기화</h3>
                  <div className="setting-row settings-reset-row" hidden={activeTab !== "general"}>
                    <div>
                      <strong>설정 초기화</strong>
                      <span>화면·미리보기·네트워크 설정만 되돌립니다.</span>
                    </div>
                    <button type="button" className="text-button" disabled={maintenanceBusy !== null} onClick={restorePreferenceDefaults}>설정 기본값</button>
                  </div>
                  {activeTab === "general" && maintenanceMessage ? <p className="maintenance-message" role="status">{maintenanceMessage}</p> : null}
                  <article className="maintenance-item maintenance-item--factory-reset" hidden={activeTab !== "general"}>
                    <div className="maintenance-copy">
                      <strong>앱 데이터 완전 초기화</strong>
                      <p>설정, 검색·다운로드 목록, 작가·그룹 즐겨찾기와 중복 판정 기록을 지웁니다.</p>
                      <p>받은 파일, 앨범·페이지 즐겨찾기와 작성한 코멘트는 남습니다. 코멘트 작성 권한도 유지됩니다.</p>
                      <p>앱이 종료되며, 다시 열면 초기화가 적용됩니다.</p>
                    </div>
                    <button type="button" className="text-button danger-button" disabled={maintenanceBusy !== null} onClick={() => void runMaintenance({ kind: "factoryReset", confirmation: "RESET_ALL_APP_DATA" })}>{maintenanceBusy === "factoryReset" ? "초기화 준비 중" : "앱 데이터 완전 초기화"}</button>
                  </article>
                </section>
                <section className="settings-group settings-about-panel" aria-labelledby="settings-about-title" hidden={activeTab !== "general"}>
                  <header>
                    <div>
                      <h3 id="settings-about-title">프로그램 정보</h3>
                    </div>
                    <span className="settings-about-version">v{packageMetadata.version}</span>
                  </header>
                  <dl className="settings-about-details">
                    <div><dt>프로그램</dt><dd>Atsumi</dd></div>
                    <div><dt>제작</dt><dd>assesse · Atsumi contributors</dd></div>
                    <div><dt>프로젝트</dt><dd>github.com/assesse/Atsumi-Project</dd></div>
                  </dl>
                  <div className="settings-about-actions">
                    <button type="button" className="text-button primary" disabled={updateCheckBusy} onClick={() => void checkForUpdates()}>{updateCheckBusy ? "확인 중" : "업데이트 확인"}</button>
                  </div>
                  <p className="settings-about-message" role="status" aria-live="polite">{updateMessage}</p>
                </section>
                <section className="settings-group" aria-labelledby="settings-hitomi-display-title" hidden={activeTab !== "hitomi"}>
                  <h3 id="settings-hitomi-display-title">카드와 목록</h3>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <div><strong>앨범 카드 최대 열 수</strong><span>창이 넓어도 설정한 열 수를 넘지 않습니다</span></div>
                    <div className="range-wrap"><SettingRange id="settings-max-columns" aria-label="앨범 카드 최대 열 수" min="1" max="4" step="1" value={draft.maxColumns} onChange={(event) => { const value = Number(event.target.value); patch("maxColumns", value); previewLayout(value, draft.previewWidth); }} /><output htmlFor="settings-max-columns">{draft.maxColumns}열</output></div>
                  </div>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <div><strong>Hitomi 카드 미리보기 크기</strong><span>Hitomi Explore·Auto Find·Downloads 카드에 적용</span></div>
                    <div className="range-wrap"><SettingRange id="settings-preview-width" aria-label="Hitomi 카드 미리보기 크기" min="0" max={HITOMI_PREVIEW_PRESETS.length - 1} step="1" value={galleryPreviewPresetIndex(draft.previewWidth)} onChange={(event) => { const preset = HITOMI_PREVIEW_PRESETS[Number(event.target.value)] ?? HITOMI_PREVIEW_PRESETS[2]!; patch("previewWidth", preset.width); previewLayout(draft.maxColumns, preset.width); }} /><output htmlFor="settings-preview-width">{draft.previewWidth}px</output></div>
                  </div>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <div><strong>Related galleries 미리보기 크기</strong><span>Floating Detail 안의 Related galleries에만 적용</span></div>
                    <div className="range-wrap"><SettingRange id="settings-related-preview-width" aria-label="Related galleries 미리보기 크기" min={RELATED_PREVIEW_WIDTHS[0]} max={RELATED_PREVIEW_WIDTHS.at(-1)} step="20" value={draft.relatedPreviewWidth} onChange={(event) => patch("relatedPreviewWidth", Number(event.target.value))} /><output htmlFor="settings-related-preview-width">{draft.relatedPreviewWidth}px</output></div>
                  </div>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <div>
                      <strong>Hitomi 페이지당 앨범 수</strong>
                      <span>한 페이지에 맞춰 자동으로 더 추가될 수 있음.</span>
                    </div>
                    <div className="range-wrap">
                      <SettingRange
                        id="settings-explore-page-size"
                        aria-label="Hitomi 페이지당 앨범 수"
                        min="10"
                        max="200"
                        step="10"
                        value={draft.explorePageSize}
                        onChange={(event) => patch("explorePageSize", Number(event.target.value))}
                      />
                      <output htmlFor="settings-explore-page-size">{draft.explorePageSize}개</output>
                    </div>
                  </div>
                </section>
                {activeTab === "hitomi" ? <>
                  <section className="settings-group" aria-labelledby="settings-rules-title">
                    <h3 id="settings-rules-title">탐색 규칙</h3>
                    <section className="search-rules-panel" aria-labelledby="search-rules-title">
                      <header>
                        <h4 id="search-rules-title">Explore·자동탐색에 적용할 태그</h4>
                        <p>한 줄에 하나씩 또는 쉼표로 구분. 새 검색과 자동탐색 후보에 적용됩니다.</p>
                      </header>
                      <div className="search-rule-fields">
                        <label>
                          <strong>필수 포함 태그</strong>
                          <span>모든 검색의 포함 조건에 자동으로 추가됩니다.</span>
                          <textarea
                            aria-label="모든 검색 필수 포함 태그"
                            value={includeTagInput}
                            placeholder={"female:glasses\nwebtoon"}
                            onChange={(event) => {
                              setIncludeTagInput(event.target.value);
                              patch("searchIncludeTags", parseGlobalSearchTagInput(event.target.value), true);
                            }}
                          />
                        </label>
                        <label>
                          <strong>항상 제외할 태그</strong>
                          <span>개별 검색이 같은 태그를 요구해도 제외 조건이 우선합니다.</span>
                          <textarea
                            aria-label="모든 검색 제외 태그"
                            value={excludeTagInput}
                            placeholder={"male:glasses\nfull_color"}
                            onChange={(event) => {
                              setExcludeTagInput(event.target.value);
                              patch("searchExcludeTags", parseGlobalSearchTagInput(event.target.value), true);
                            }}
                          />
                        </label>
                      </div>
                      {overlappingSearchTags.length ? (
                        <p className="inline-error" role="alert">포함과 제외에 동시에 지정된 태그를 정리하세요: {overlappingSearchTags.join(", ")}</p>
                      ) : null}
                    </section>
                    <div className="setting-row" hidden={activeTab !== "hitomi"}>
                      <SettingCopy
                        title="Auto Find 기록 기준"
                        summary="처음 탐색하는 작가·그룹의 시작점을 정합니다."
                        detail="‘새 작품만 추가’의 첫 탐색과 자동 재탐색에 적용됩니다. ‘가장 최근 소유 작품 이후’는 검증 완료·격리 소유본 중 가장 높은 작품번호를 기준으로 하며, 보유본이 없으면 전체 기간을 확인합니다."
                      />
                      <div className="settings-select-control">
                        <select
                          aria-label="Auto Find 기록 기준"
                          value={draft.autoFindHistoryMode}
                          onChange={(event) => patch("autoFindHistoryMode", event.target.value as SettingsSnapshot["autoFindHistoryMode"])}
                        >
                          <option value="include_all_history">전체 기록 포함</option>
                          <option value="newer_than_latest_owned">가장 최근 소유 작품 이후</option>
                        </select>
                        <FluentIcon glyph="\uE70D" />
                      </div>
                    </div>
                  </section>
                  <section className="settings-group search-catalog-panel" aria-labelledby="search-catalog-title">
                    <header>
                      <div>
                        <h3 id="search-catalog-title">검색어 자동완성 데이터</h3>
                        <p>Hitomi의 태그·작가·그룹 목록을 내려받아 Explore 검색 제안을 최신 상태로 유지합니다.</p>
                      </div>
                      <button
                        type="button"
                        className="text-button primary"
                        aria-busy={tagCatalogRefreshing || undefined}
                        disabled={tagCatalogRefreshing}
                        onClick={() => void onTagCatalogRefresh()}
                      >
                        {tagCatalogRefreshing ? <span className="spinner catalog-refresh-spinner" aria-hidden="true" /> : <FluentIcon glyph="\uE72C" />}
                        {tagCatalogRefreshing ? "최신화 중" : "지금 최신화"}
                      </button>
                    </header>
                    <div className={`search-catalog-status${tagCatalogIncomplete ? " is-incomplete" : ""}`} role="status" aria-live="polite">
                      <strong>{tagCatalogStatus?.entryCount
                        ? `${tagCatalogStatus.entryCount.toLocaleString()}개 항목 저장됨`
                        : "저장된 자동완성 데이터 없음"}</strong>
                      {tagCatalogStatus?.entryCount ? (
                        <span>
                          작가 {tagCatalogStatus.artistCount.toLocaleString()} · 그룹 {tagCatalogStatus.groupCount.toLocaleString()} · 일반 태그 {tagCatalogStatus.neutralCount.toLocaleString()} · F {tagCatalogStatus.femaleCount.toLocaleString()} · M {tagCatalogStatus.maleCount.toLocaleString()}
                        </span>
                      ) : <span>처음 최신화하기 전에도 검색 자체는 사용할 수 있습니다.</span>}
                      {tagCatalogStatus?.lastErrorMessage ? <small>최근 실패: {tagCatalogStatus.lastErrorMessage}</small> : null}
                    </div>
                  </section>
                  <section className="settings-group exclusion-manager" aria-labelledby="exclusion-manager-title">
                    <header className="exclusion-manager-header">
                      <div>
                        <h3 id="exclusion-manager-title">제외된 앨범</h3>
                      </div>
                      <div className="exclusion-manager-actions">
                        {exclusionManagerOpen ? (
                          <button
                            type="button"
                            className="text-button primary"
                            disabled={!selectedExclusionIds.size || restoringExclusions}
                            onClick={() => void restoreExclusions([...selectedExclusionIds])}
                          >{restoringExclusions ? "복원 중" : `선택 복원 (${selectedExclusionIds.size})`}</button>
                        ) : null}
                        <button
                          type="button"
                          className="text-button"
                          aria-expanded={exclusionManagerOpen}
                          aria-controls="exclusion-manager-body"
                          onClick={exclusionManagerOpen ? closeExclusionManager : loadExclusionManager}
                        >{exclusionManagerOpen ? "목록 닫기" : "제외 앨범 관리"}</button>
                      </div>
                    </header>
                    {exclusionManagerOpen ? (
                      <div id="exclusion-manager-body" className="exclusion-manager-body">
                        <p className="exclusion-manager-note">직접 제외했거나 중복 판정 때문에 Auto Find 또는 Downloads에서 숨겨진 앨범입니다. 해제해도 중복 판정 기록은 삭제되지 않습니다.</p>
                        {exclusionsError ? (
                          <div className="exclusion-load-error" role="alert">
                            <span>{exclusionsError}</span>
                            <button type="button" className="text-button" onClick={loadExclusionManager}>다시 불러오기</button>
                          </div>
                        ) : null}
                        {exclusionsLoading ? <p className="exclusion-empty" role="status">제외 앨범을 불러오는 중입니다.</p> : null}
                        {!exclusionsLoading && !exclusionsError && !exclusions.length ? <p className="exclusion-empty">현재 관리할 제외·숨김 앨범이 없습니다.</p> : null}
                        {exclusions.length ? (
                          <div className="exclusion-list">
                            <label className="exclusion-select-all">
                              <input
                                type="checkbox"
                                checked={exclusions.length > 0 && selectedExclusionIds.size === exclusions.length}
                                onChange={(event) => setSelectedExclusionIds(event.target.checked
                                  ? new Set(exclusions.map((item) => item.galleryId))
                                  : new Set())}
                              />
                              불러온 {exclusions.length.toLocaleString("ko-KR")}개 전체 선택
                            </label>
                            {visibleExclusions.map((item) => (
                              <article className="exclusion-item" key={item.galleryId}>
                                <input
                                  type="checkbox"
                                  aria-label={`${item.title} 선택`}
                                  checked={selectedExclusionIds.has(item.galleryId)}
                                  onChange={(event) => setSelectedExclusionIds((current) => {
                                    const next = new Set(current);
                                    if (event.target.checked) next.add(item.galleryId);
                                    else next.delete(item.galleryId);
                                    return next;
                                  })}
                                />
                                <div className="exclusion-copy">
                                  <strong title={item.title}>{splitGalleryTitle(item.title).primary}</strong>
                                  <span>{item.artist} · Gallery #{item.galleryId}</span>
                                  <div className="exclusion-reasons">
                                    {item.reasons.map((reason, index) => (
                                      <span key={`${reason.kind}-${reason.excludedAt}-${index}`} title={`${reason.detail} · ${reason.excludedAt}`}>
                                        {exclusionReasonLabel(reason.kind)}
                                      </span>
                                    ))}
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  className="text-button"
                                  disabled={restoringExclusions}
                                  onClick={() => void restoreExclusions([item.galleryId])}
                                >제외/숨김 해제</button>
                              </article>
                            ))}
                            {visibleExclusions.length < exclusions.length ? (
                              <LoadMoreButton
                                count={<> ({(exclusions.length - visibleExclusions.length).toLocaleString("ko-KR")}개 남음)</>}
                                onClick={() => setVisibleExclusionCount(current => current + EXCLUSION_RENDER_BATCH)}
                              />
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </section>
                </> : null}
                <section className="settings-group" aria-labelledby="settings-download-title" hidden={activeTab !== "hitomi"}>
                  <h3 id="settings-download-title">다운로드와 판본</h3>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <div>
                      <strong>갤러리 폴더 이름</strong>
                      <span>{"사용가능 인자 : {artist}, {title}, {group}, {id}"}</span>
                      <span aria-live="polite">미리보기 : {folderPreview || "(확인 중)"}</span>
                      {folderPreviewError ? <span className="setting-validation-error" role="alert">{folderPreviewError}</span> : null}
                    </div>
                    <div>
                      <input
                        value={draft.folderNameTemplate}
                        aria-label="갤러리 폴더 이름 템플릿"
                        maxLength={512}
                        onChange={(event) => patch("folderNameTemplate", event.target.value, true)}
                      />
                      <button
                        type="button"
                        className="text-button"
                        onClick={() => patch("folderNameTemplate", DEFAULT_FOLDER_NAME_TEMPLATE)}
                      >
                        기본값 복원
                      </button>
                    </div>
                  </div>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <SettingCopy
                      title="다운로드 검사"
                      summary={draft.downloadCheckMode === "download_only" ? "저장한 파일의 무결성만 확인합니다."
                        : draft.downloadCheckMode === "local_ai" ? "API 비용 발생 · 예상 $1 초과 시 승인"
                        : "기기에서 중복 판본을 찾습니다."}
                      detail="다운로드만 선택하면 지각해시와 판본 비교를 건너뜁니다. 로컬+AI는 큐가 비면 설정한 장수 안에서 차이와 가독성 표본을 전송합니다. 앱을 닫으면 다음 실행에서 이어갑니다. 묶음당 예상액이 $1을 넘으면 먼저 묻습니다."
                    />
                    <div className="settings-select-control">
                      <select aria-label="다운로드 검사" value={draft.downloadCheckMode ?? "local"}
                        onChange={event => patch("downloadCheckMode", event.target.value as SettingsSnapshot["downloadCheckMode"])}>
                        <option value="download_only">다운로드만</option>
                        <option value="local">중복 검사(로컬)</option>
                        <option value="local_ai">중복 검사(로컬+AI)</option>
                      </select>
                      <FluentIcon glyph="\uE70D" />
                    </div>
                  </div>
                  <div className="setting-row" hidden={activeTab !== "hitomi"}>
                    <SettingCopy
                      title="다운로드 판본 자동 판정"
                      summary="확실한 포함·거의 동일 판본만 자동 추천하거나 격리합니다."
                      detail={DOWNLOAD_OVERLAP_AUTO_HELP}
                    />
                    <div className="settings-select-control">
                      <select
                        aria-label="다운로드 판본 자동 판정"
                        value={draft.downloadOverlapAutoMode}
                        onChange={(event) => patch("downloadOverlapAutoMode", event.target.value as SettingsSnapshot["downloadOverlapAutoMode"])}
                      >
                        <option value="off">사용 안 함</option>
                        <option value="recommend">추천만 표시</option>
                        <option value="strict_quarantine">안전 기준 자동 정리</option>
                      </select>
                      <FluentIcon glyph="\uE70D" />
                    </div>
                  </div>
                  {open && desktopAi && activeTab === "hitomi" && <OverlapAiSettings />}
                </section>
                <section className="settings-group settings-performance-group" aria-labelledby="settings-performance-title" hidden={activeTab !== "hitomi"}>
                <h3 id="settings-performance-title">다운로드·처리 속도</h3>
                <div className="setting-row">
                  <div><strong>동시 이미지 요청</strong><span>안정 기본값 5</span></div>
                  <input type="number" min="1" max="30" value={Number.isNaN(draft.concurrentImageRequests) ? "" : draft.concurrentImageRequests} aria-label="동시 이미지 요청" onChange={(event) => patch("concurrentImageRequests", event.target.valueAsNumber, true)} />
                </div>
                <div className="setting-row" hidden={activeTab !== "hitomi"}>
                  <SettingCopy
                    title="다운로드 동시 요청 자동 조절"
                    summary="다운로드 속도에 맞춰 조절 · 재시작 후 적용"
                    detail="처음에는 5개, 기존 동시 이미지 요청 값, 설정한 최대 요청 수 중 가장 작은 값으로 시작하고, 속도와 오류를 살펴 동시 요청 수를 조절합니다. 학습한 안정값은 이 기기에 저장되어 다음 실행에 사용됩니다. 끄면 다운로드 요청 상한은 기존 동시 이미지 요청 값과 8 중 작은 값으로 고정되며, 서버의 대기 요구는 계속 따릅니다."
                  />
                  <label className="setting-checkbox"><input type="checkbox" checked={draft.downloadAdaptiveConcurrency} aria-label="다운로드 동시 요청 자동 조절" onChange={(event) => patch("downloadAdaptiveConcurrency", event.target.checked)} /></label>
                </div>
                <div className="setting-row" hidden={activeTab !== "hitomi"}>
                  <SettingCopy
                    title="자동 조절 최대 요청"
                    summary="최대 8개 · 재시작 후 적용"
                    detail="자동 조절 중 다운로드에 허용할 동시 요청 수의 상한입니다. 메모리 사용량을 제한하기 위해 1~8개로 설정할 수 있습니다. 일반 이미지 요청은 기존 동시 이미지 요청 설정을 따릅니다."
                  />
                  <input type="number" min="1" max="8" step="1" value={Number.isNaN(draft.downloadAdaptiveMaxRequests) ? "" : draft.downloadAdaptiveMaxRequests} disabled={!draft.downloadAdaptiveConcurrency} aria-label="자동 조절 최대 요청" onChange={(event) => patch("downloadAdaptiveMaxRequests", event.target.valueAsNumber, true)} />
                </div>
                <div className="setting-row" hidden={activeTab !== "hitomi"}>
                  <div><strong>요청 시작 간격</strong><span>안정 기본값 25ms</span></div>
                  <input type="number" min="0" max="5000" value={Number.isNaN(draft.requestStartIntervalMs) ? "" : draft.requestStartIntervalMs} aria-label="요청 시작 간격" onChange={(event) => patch("requestStartIntervalMs", event.target.valueAsNumber, true)} />
                </div>
                <div className="setting-row" hidden={activeTab !== "hitomi"}>
                  <SettingCopy
                    title="처리 성능 모드"
                    summary={PROCESSING_SUMMARY[resolveProcessingMode(draft)]}
                    detail="이미지 해시·검증·중복 대조의 동시 작업 수를 PC의 논리 CPU 수와 메모리 여유에 맞춥니다. 기본은 최대 2개, 중간은 CPU 수의 1/4 범위에서 최대 4개, 고성능은 CPU 수에서 2개를 뺀 범위에서 최대 16개입니다(최소 1개). 중간은 Windows에 CPU·디스크·메모리 후순위로 맡기고, 고성능은 계산 우선순위를 높입니다. 중간도 게임 성능 영향을 완전히 없애지는 못합니다. CPU 사용률을 고정하는 제한은 아니며, 저장 후 진행 중인 이미지를 안전하게 마치고 새 정책을 적용합니다."
                  />
                  <DropdownSelect<ProcessingMode>
                    ariaLabel="처리 성능 모드"
                    value={resolveProcessingMode(draft)}
                    options={PROCESSING_MODES}
                    onChange={(value) => patch("processingMode", value)}
                    menuMinWidth={250}
                  />
                </div>
                </section>
                <section className="settings-group maintenance-panel" aria-labelledby="maintenance-panel-title" hidden={activeTab !== "hitomi"}>
                  <header className="maintenance-panel-header">
                    <h3 id="maintenance-panel-title">저장 데이터 관리</h3>
                  </header>
                  {maintenanceMessage ? <p className="maintenance-message" role="status">{maintenanceMessage}</p> : null}
                  <div className="maintenance-list">
                    <article className="maintenance-item maintenance-item--quick-repair">
                      <div className="maintenance-copy">
                        <strong>빠른 복구</strong>
                        <p>다운로드, 검색 또는 미리보기가 멈출 때 캐시와 중단된 작업 상태를 정리합니다. 저장된 앨범과 원본 파일은 유지됩니다.</p>
                      </div>
                      <button type="button" className="text-button" disabled={maintenanceBusy !== null} onClick={() => void runMaintenance({ kind: "quickRepair" })}>{maintenanceBusy === "quickRepair" ? "복구 중" : "빠른 복구"}</button>
                    </article>
                    <article className="maintenance-item maintenance-item--rebuild">
                      <div className="maintenance-copy">
                        <strong>라이브러리 검사 및 재구축</strong>
                        <p>DB, manifest와 실제 파일을 검사하고 필요한 파생 데이터를 다시 만듭니다. 원본 파일과 사용자 판정은 유지됩니다.</p>
                      </div>
                      <fieldset className="maintenance-options">
                        <legend className="sr-only">재구축 항목</legend>
                        <label><input type="checkbox" checked={rebuildOptions.thumbnail} onChange={(event) => setRebuildOptions((current) => ({ ...current, thumbnail: event.target.checked }))} /> 미리보기 캐시 재생성</label>
                        <label><input type="checkbox" checked={rebuildOptions.duplicate} onChange={(event) => setRebuildOptions((current) => ({ ...current, duplicate: event.target.checked }))} /> 작품 중복 분석 재실행</label>
                        <label><input type="checkbox" checked={rebuildOptions.internal} onChange={(event) => setRebuildOptions((current) => ({ ...current, internal: event.target.checked }))} /> 내부 중복 분석 재실행</label>
                        <label><input type="checkbox" checked={rebuildOptions.autoFind} onChange={(event) => setRebuildOptions((current) => ({ ...current, autoFind: event.target.checked }))} /> Auto Find 결과 갱신</label>
                      </fieldset>
                      <button type="button" className="text-button" disabled={maintenanceBusy !== null} onClick={() => void runMaintenance({ kind: "rebuildLibrary", rebuildThumbnailData: rebuildOptions.thumbnail, rebuildDuplicateAnalysis: rebuildOptions.duplicate, rebuildInternalAnalysis: rebuildOptions.internal, rebuildAutoFindResults: rebuildOptions.autoFind })}>{maintenanceBusy === "rebuildLibrary" ? "검사 중" : "라이브러리 검사 및 재구축"}</button>
                    </article>
                  </div>
                </section>
                <section className="settings-group" aria-labelledby="settings-recording-title" hidden={activeTab !== "chzzk"}>
                  <h3 id="settings-recording-title">녹화 저장</h3>
                  <div className="setting-row" hidden={activeTab !== "chzzk"}>
                    <SettingCopy title="CHZZK 녹화에 SSD 사용" summary={recordingStorageSummary}
                      detail="다운로드 폴더가 SSD이면 다른 경로를 쓰지 않습니다. HDD일 때만 20 GB 이상 여유가 있는 SSD를 사용하고, 검증 후 다운로드 폴더로 이동합니다. 끄더라도 기존 녹화의 이동은 계속됩니다." />
                    <label className="setting-checkbox"><input type="checkbox" role="switch" aria-label="CHZZK 녹화에 SSD 사용" checked={directSsd || (draft.chzzkSsdStaging ?? false)} disabled={directSsd || !!recordingStorage && !recordingStorage.stagingAvailable && !draft.chzzkSsdStaging}
                      onChange={(event) => patch("chzzkSsdStaging", event.target.checked)} /><span>{directSsd ? "직접 저장" : draft.chzzkSsdStaging ? "사용 중" : "사용 안 함"}</span></label>
                  </div>
                </section>
              </> : null}
              {activeTab === "danbooru" ? (
                <DanbooruSettingsPanel
                  filters={danbooruDraft}
                  settings={draft}
                  onChange={changeDanbooru}
                  onSettingsChange={patch}
                  onReset={() => {
                    changeDanbooru(defaultDanbooruSearchFilters());
                    patch("danbooruPageSize", 60);
                    patch("danbooruPreviewWidth", 190);
                  }}
                />
              ) : null}
          </section>
        </div>
      </div>
    </dialog>
  );
}

function ImagePreviewSettings({ source }: { source: ImagePreviewSource }) {
  const width = useImagePreviewWidth(source);
  const [failedWidth, setFailedWidth] = useState<number | null>(null);
  const name = source === "pinterest" ? "Pinterest" : "Pixiv";
  const save = (next: number) => setFailedWidth(saveImagePreviewWidth(source, next) ? null : next);
  return <div className="settings-image-preview">
    {source === "pixiv" ? <PixivDisplaySettings /> : null}
    <div className="setting-row">
      <SettingCopy title="미리보기 크기" summary="탐색·즐겨찾기·다운로드 카드에 바로 적용" />
      <div className="range-wrap">
        <SettingRange id={`settings-${source}-preview-width`} aria-label={`${name} 카드 미리보기 크기`}
          min="0" max={IMAGE_PREVIEW_WIDTHS.length - 1} step="1" value={IMAGE_PREVIEW_WIDTHS.indexOf(width)}
          onChange={event => save(IMAGE_PREVIEW_WIDTHS[Number(event.target.value)] ?? 180)} />
        <output htmlFor={`settings-${source}-preview-width`}>{width}px</output>
      </div>
    </div>
    {failedWidth !== null ? <div className="settings-save-error" role="alert"><span>크기를 저장하지 못했습니다.</span><button type="button" className="text-button" onClick={() => save(failedWidth)}>다시 시도</button></div> : null}
  </div>;
}

function PixivDisplaySettings() {
  const safeOnly = usePixivSafeOnly();
  const [failedValue, setFailedValue] = useState<boolean | null>(null);
  const save = (next: boolean) => setFailedValue(savePixivSafeOnly(next) ? null : next);
  return <div className="settings-pixiv-display">
    <div className="setting-row">
      <SettingCopy title="일반 등급만 표시" summary="끄면 로그인한 계정의 열람 범위를 따릅니다. 검색·추천에 적용됩니다." />
      <label className="setting-checkbox"><input type="checkbox" role="switch" aria-label="Pixiv 일반 등급만 표시" checked={safeOnly} onChange={event => save(event.target.checked)} /></label>
    </div>
    {failedValue !== null ? <div className="settings-save-error" role="alert"><span>표시 설정을 저장하지 못했습니다.</span><button type="button" className="text-button" onClick={() => save(failedValue)}>다시 시도</button></div> : null}
  </div>;
}

function VideoPreviewSettings({ source }: { source: VideoPreviewSource }) {
  const width = useVideoPreviewWidth(source);
  const [failedWidth, setFailedWidth] = useState<number | null>(null);
  const name = source === "soop" ? "SOOP" : "YouTube";
  const save = (next: number) => setFailedWidth(saveVideoPreviewWidth(source, next) ? null : next);
  return <div className="settings-video-preview">
    <div className="setting-row">
      <SettingCopy title="미리보기 크기" summary="탐색 카드에 바로 적용" />
      <div className="range-wrap">
        <SettingRange id={`settings-${source}-preview-width`} aria-label={`${name} 카드 미리보기 크기`}
          min="0" max={VIDEO_PREVIEW_WIDTHS.length - 1} step="1" value={VIDEO_PREVIEW_WIDTHS.indexOf(width)}
          onChange={event => save(VIDEO_PREVIEW_WIDTHS[Number(event.target.value)] ?? 320)} />
        <output htmlFor={`settings-${source}-preview-width`}>{width}px</output>
      </div>
    </div>
    {failedWidth !== null ? <div className="settings-save-error" role="alert"><span>크기를 저장하지 못했습니다.</span><button type="button" className="text-button" onClick={() => save(failedWidth)}>다시 시도</button></div> : null}
  </div>;
}

function DanbooruSettingsPanel({
  filters,
  settings,
  onChange,
  onSettingsChange,
  onReset,
}: {
  filters: DanbooruSearchFilters;
  settings: SettingsSnapshot;
  onChange: (filters: DanbooruSearchFilters) => void;
  onSettingsChange: <K extends keyof SettingsPatch>(key: K, value: SettingsSnapshot[K]) => void;
  onReset: () => void;
}) {
  const toggleRating = (rating: DanbooruRating, checked: boolean) => onChange({
    ...filters,
    ratings: checked
      ? DANBOORU_RATINGS.map(({ value }) => value).filter((value) => filters.ratings.includes(value) || value === rating)
      : filters.ratings.filter((value) => value !== rating),
  });
  const toggleFileType = (fileType: DanbooruFileType, checked: boolean) => onChange({
    ...filters,
    fileTypes: checked
      ? DANBOORU_FILE_TYPES.map(({ value }) => value).filter((value) => filters.fileTypes.includes(value) || value === fileType)
      : filters.fileTypes.filter((value) => value !== fileType),
  });
  return (
    <div className="danbooru-settings-panel">
      <section className="settings-group" aria-labelledby="settings-danbooru-display-title">
        <h3 id="settings-danbooru-display-title">카드와 목록</h3>
        <div className="setting-row">
          <div><strong>카드 미리보기 크기</strong><span>Danbooru Explore·Downloads 카드에만 적용합니다.</span></div>
          <div className="range-wrap">
            <SettingRange id="settings-danbooru-preview-width" aria-label="Danbooru 카드 미리보기 크기" min="0" max={GALLERY_PREVIEW_PRESETS.length - 1} step="1" value={galleryPreviewPresetIndex(settings.danbooruPreviewWidth)} onChange={(event) => { const preset = GALLERY_PREVIEW_PRESETS[Number(event.target.value)] ?? GALLERY_PREVIEW_PRESETS[1]!; onSettingsChange("danbooruPreviewWidth", preset.width); }} />
            <output htmlFor="settings-danbooru-preview-width">{settings.danbooruPreviewWidth}px</output>
          </div>
        </div>
        <div className="setting-row">
          <div><strong>카드 이미지 품질</strong><span>고화질 미리보기 · 영상은 상세보기에서 재생</span></div>
          <span className="settings-fixed-value">고화질 고정</span>
        </div>
        <div className="setting-row">
          <div><strong>페이지당 post 수</strong><span>마지막 행이 차도록 개수를 조정합니다. 최대 100개.</span></div>
          <div className="range-wrap">
            <SettingRange id="settings-danbooru-page-size" aria-label="Danbooru 페이지당 post 수" min="10" max="100" step="10" value={settings.danbooruPageSize} onChange={(event) => onSettingsChange("danbooruPageSize", Number(event.target.value))} />
            <output htmlFor="settings-danbooru-page-size">{settings.danbooruPageSize}개</output>
          </div>
        </div>
      </section>
      <section className="settings-group" aria-labelledby="settings-danbooru-search-title">
        <h3 id="settings-danbooru-search-title">검색 기본값</h3>
        <div className="setting-row">
          <div><strong>기본 정렬</strong><span>최신순 외 정렬은 무료 검색의 일반 조건 1개를 사용합니다.</span></div>
          <DropdownSelect
            ariaLabel="Danbooru 기본 정렬"
            className="settings-dropdown"
            value={filters.sort}
            options={DANBOORU_SORTS}
            onChange={(sort) => onChange({ ...filters, sort })}
          />
        </div>
        <div className="setting-row">
          <div><strong>기본 등급</strong><span>4종: General(g), Sensitive(s), Questionable(q), Explicit(e)</span></div>
          <div className="danbooru-settings-checks">
            {DANBOORU_RATINGS.map((rating) => <label key={rating.value} title={rating.description}><input type="checkbox" checked={filters.ratings.includes(rating.value)} onChange={(event) => toggleRating(rating.value, event.target.checked)} /> {rating.label}</label>)}
          </div>
        </div>
        <div className="setting-row">
          <div><strong>기본 파일 형식</strong><span>미선택 또는 전체 선택은 형식을 제한하지 않습니다.</span></div>
          <div className="danbooru-settings-checks is-files">
            {DANBOORU_FILE_TYPES.map((fileType) => <label key={fileType.value}><input type="checkbox" checked={filters.fileTypes.includes(fileType.value)} onChange={(event) => toggleFileType(fileType.value, event.target.checked)} /> {fileType.label}</label>)}
          </div>
        </div>
        <details className="danbooru-metatag-guide" aria-labelledby="danbooru-metatag-guide-title">
          <summary id="danbooru-metatag-guide-title">검색 제한과 메타데이터 <FluentIcon glyph="\uE70D" /></summary>
          <p>익명·무료 Member는 제한 대상 조건을 최대 2개 사용할 수 있습니다.</p>
          <div className="danbooru-metatag-groups">
            <article><strong>고정 선택 값</strong><p>등급은 정확히 4종이며 관계는 존재 여부나 post ID를 받습니다.</p><code>rating:g|s|q|e · parent:any|none|ID · child:any|none|ID · filetype:jpg|png|gif|webp|avif|webm|mp4|zip</code></article>
            <article><strong>범위·비교 입력</strong><p>날짜 범위와 수치 비교를 같은 문법으로 조합할 수 있습니다.</p><code>date:2026-08-01..2026-08-31 · score:&gt;=20 · favcount:&gt;=5 · width:&gt;=1600 · ratio:&gt;1</code></article>
            <article><strong>제한에서 제외</strong><p>일반 태그 2개와 함께 추가해도 슬롯을 쓰지 않습니다.</p><code>status rating limit is id date age filesize filetype parent child md5 width height duration mpixels ratio score upvote downvotes favcount embedded tagcount pixiv_id pixiv</code></article>
            <article><strong>제한에 포함</strong><p>각 종류가 일반 태그와 같은 슬롯을 사용합니다.</p><code>order source pool user fav favgroup has ai note comment commentary search wildcards</code></article>
            <article><strong>정렬 값</strong><p>최근 2일은 점수·최신성, 일주일·한 달은 최근 7일·30일에 등록된 작품의 누적 점수순입니다.</p><code>order:id_asc · order:rank · order:score · order:filesize</code></article>
          </div>
        </details>
      </section>
      <section className="settings-group" aria-labelledby="settings-danbooru-reset-title">
        <h3 id="settings-danbooru-reset-title">초기화</h3>
        <div className="setting-row settings-reset-row">
          <div><strong>Danbooru 기본값 초기화</strong><span>카드·페이지·검색 기본값을 되돌립니다.</span></div>
          <button type="button" className="text-button" onClick={onReset}>Danbooru 기본값</button>
        </div>
      </section>
    </div>
  );
}
