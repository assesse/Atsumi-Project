import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type {
  ApiResult,
  ExplorationExclusion,
  ExplorationExclusionRestoreResult,
  MaintenanceAction,
  MaintenanceResult,
  SettingsSnapshot,
  StorageUsageSnapshot,
} from "../api/contracts";
import { galleryId, type GalleryId } from "../core/types";
import { SettingsDialog } from "./SettingsDialog";
import { initialAiView, overlapAi } from "../downloadOverlap/ai";

beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => vi.unstubAllGlobals());

const settings: SettingsSnapshot = {
  revision: 1,
  downloadRoot: "C:\\Atsumi",
  folderNameTemplate: "[{artist}] {title} [{group}] {id}",
  autoFindHistoryMode: "include_all_history",
  explorePageSize: 50,
  danbooruPageSize: 60,
  downloadCheckMode: "local", downloadOverlapAutoMode: "off",
  maxColumns: 3,
  previewWidth: 220,
  danbooruPreviewWidth: 190,
  relatedPreviewWidth: 240,
  privacyMode: false,
  cacheLimitGb: 5,
  concurrentImageRequests: 5,
  downloadAdaptiveConcurrency: true,
  downloadAdaptiveMaxRequests: 8,
  requestStartIntervalMs: 25,
  autoFindGrouping: "all",
  downloadsGrouping: "all",
  exploreDisplayMode: "detail",
  autoFindDisplayMode: "detail",
  downloadsDisplayMode: "detail",
  collapsedGroupKeys: [],
  searchIncludeTags: [],
  searchExcludeTags: [],
};

describe("SettingsDialog operational boundaries", () => {
  it("opens the Hitomi model section from Activity without requesting a batch and discards unsaved secrets on tab change", async () => {
    const previous = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value() { this.setAttribute("open", ""); } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const save = vi.fn(async () => true);
    const preview = vi.spyOn(overlapAi, "preview");
    const start = vi.spyOn(overlapAi, "start");
    const key = vi.spyOn(overlapAi, "key");
    const id = initialAiView.options.model;
    vi.spyOn(overlapAi, "settings").mockResolvedValue({ running: false, keys: [id], models: [
      { id, name: "Terra", tier: "정밀", provider: "OpenAI", inputRate: 1, outputRate: 1, imageTokens: 1, readingImageTokens: 1 },
    ] });
    try {
      await act(async () => root.render(<SettingsDialog open desktopAi focusAi settings={settings} loading={false} error={null}
        onClose={vi.fn()} onSave={save} onLoadStorageUsage={vi.fn<() => Promise<ApiResult<StorageUsageSnapshot>>>(() => new Promise(() => {}))}
        onPreviewLayout={vi.fn()} onPreviewFolderName={async () => ({ ok: true, data: "preview" })}
        onMaintenance={vi.fn()} onCheckForUpdates={vi.fn()} onTagCatalogRefresh={vi.fn()} tagCatalogRefreshing={false}
        onLoadExplorationExclusions={vi.fn()} onRestoreExplorationExclusions={vi.fn()} />));
      const tabs = [...container.querySelectorAll<HTMLButtonElement>(".settings-nav [role=tab]")];
      const active = tabs.find(tab => tab.getAttribute("aria-selected") === "true")!;
      expect(active).toHaveTextContent(/hitomi/i);
      const model = container.querySelector('[aria-label="AI 모델"]')!;
      expect(model.closest(".settings-group")).toHaveAttribute("aria-labelledby", "settings-download-title");
      expect(model).toHaveValue(id);
      await act(async () => { await new Promise<void>(resolve => window.requestAnimationFrame(() => resolve())); });
      expect(document.activeElement?.closest("#settings-overlap-ai")).toBe(model.closest("#settings-overlap-ai"));
      const field = () => container.querySelector<HTMLInputElement>(".ai-key input");
      field()!.value = "not-saved";
      await act(async () => tabs[0]!.click());
      expect(field()).toBeNull();
      await act(async () => active.click());
      expect(field()).toHaveValue("");
      for (const fn of [preview, start, key, save]) expect(fn).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount()); container.remove();
      vi.restoreAllMocks();
      if (previous) Object.defineProperty(HTMLDialogElement.prototype, "showModal", previous);
      else delete (HTMLDialogElement.prototype as { showModal?: () => void }).showModal;
    }
  });
  it.each([
    { destinationKind: "ssd", detectedSsds: 1, stagingAvailable: true, text: "이곳에 바로 저장", checked: true, disabled: true },
    { destinationKind: "hdd", detectedSsds: 1, stagingAvailable: true, text: "다운로드 폴더는 HDD", checked: false, disabled: false },
    { destinationKind: "hdd", detectedSsds: 0, stagingAvailable: false, text: "사용 가능한 SSD 없음", checked: false, disabled: true },
    { destinationKind: "unknown", detectedSsds: 0, stagingAvailable: false, text: "디스크 종류를 확인하지 못했습니다", checked: false, disabled: true },
  ] as const)("reports actual recording storage: $destinationKind / $detectedSsds SSDs", async status => {
    const previous = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value() { this.setAttribute("open", ""); } });
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container), save = vi.fn(async () => true);
    try {
      await act(async () => root.render(<SettingsDialog open settings={settings} loading={false} error={null}
        onClose={vi.fn()} onSave={save} onLoadStorageUsage={async () => ({ ok: true, data: {
          recordingStorage: status, systemBytes: 10, mediaBytes: 20, memoryCacheBytes: 0,
          diskCache: { bytes: 0, exists: true, scanComplete: true }, appData: { bytes: 0, exists: true, scanComplete: true },
          downloads: { bytes: 0, exists: true, scanComplete: true }, volumes: [], warnings: [],
        } })} onPreviewLayout={vi.fn()} onPreviewFolderName={async () => ({ ok: true, data: "preview" })}
        onMaintenance={vi.fn()} onCheckForUpdates={vi.fn()} onTagCatalogRefresh={vi.fn()} tagCatalogRefreshing={false}
        onLoadExplorationExclusions={vi.fn()} onRestoreExplorationExclusions={vi.fn()} />));
      const toggle = container.querySelector<HTMLInputElement>('[aria-label="CHZZK 녹화에 SSD 사용"]')!;
      expect(toggle.checked).toBe(status.checked);
      expect(toggle.disabled).toBe(status.disabled);
      expect(toggle.closest('.setting-row')).toHaveTextContent(status.text);
      expect(toggle.closest('.setting-row')).not.toHaveAttribute('title');
      expect(save).not.toHaveBeenCalled(); // discovery never rewrites the saved preference
    } finally {
      await act(async () => root.unmount()); container.remove();
      if (previous) Object.defineProperty(HTMLDialogElement.prototype, "showModal", previous);
      else delete (HTMLDialogElement.prototype as { showModal?: () => void }).showModal;
    }
  });
  it("exposes preset sizing and only safe, implemented reset operations", async () => {
    const previousShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const writeText = vi.fn<(value: string) => Promise<void>>(async (_value) => undefined);
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value: vi.fn(function (this: HTMLDialogElement) {
        this.setAttribute("open", "");
      }),
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const onSave = vi.fn(async (_patch: import("../api/contracts").SettingsPatch) => true);
    const onChooseDownloadRoot = vi.fn<() => Promise<ApiResult<string | null>>>()
      .mockResolvedValueOnce({ ok: true, data: "D:\\Selected Albums" })
      .mockResolvedValueOnce({ ok: true, data: null })
      .mockRejectedValueOnce(new Error("picker unavailable"));
    const onPreviewFolderName = vi.fn(async () => ({
      ok: true,
      data: "[작가] 작품 제목 [그룹] 4113714",
    } as const));
    const onMaintenance = vi.fn(async (action: MaintenanceAction): Promise<ApiResult<MaintenanceResult>> => ({
      ok: true,
      data: { action, completedSteps: ["done"], warnings: [], restartRequired: false },
    }));
    const onCheckForUpdates = vi.fn(async () => ({ status: "current" } as const));
    const onReplayTutorial = vi.fn();
    const onTagCatalogRefresh = vi.fn(async () => undefined);
    const onLoadStorageUsage = vi.fn(async (): Promise<ApiResult<StorageUsageSnapshot>> => ({
      ok: true,
      data: {
        memoryCacheBytes: 18 * 1024 * 1024,
        diskCache: { bytes: 6 * 1024 * 1024, exists: true, scanComplete: true, volumeRoot: "C:\\" },
        appData: { bytes: 164 * 1024 * 1024, exists: true, scanComplete: true, volumeRoot: "C:\\" },
        downloads: { bytes: 37 * 1024 * 1024 * 1024, exists: true, scanComplete: true, volumeRoot: "D:\\" },
        volumes: [{
          root: "D:\\",
          totalBytes: 2 * 1024 * 1024 * 1024 * 1024,
          availableBytes: 1_163 * 1024 * 1024 * 1024,
          atsumiBytes: 37 * 1024 * 1024 * 1024,
        }],
        warnings: [],
      },
    }));
    const excludedGalleryId = galleryId(4_113_714);
    const onLoadExplorationExclusions = vi.fn(async (): Promise<ApiResult<ExplorationExclusion[]>> => ({
      ok: true,
      data: [{
        galleryId: excludedGalleryId,
        title: "제외된 작품",
        artist: "작가",
        reasons: [{
          kind: "duplicate_resolved",
          detail: "중복 판정 완료: fixture",
          excludedAt: "2026-08-27T00:00:00Z",
        }],
      }],
    }));
    const onRestoreExplorationExclusions = vi.fn(async (galleryIds: GalleryId[]): Promise<ApiResult<ExplorationExclusionRestoreResult>> => ({
      ok: true,
      data: {
        restoredGalleryIds: galleryIds,
        snapshot: { candidates: [], cutoffEvidence: [], truncations: [] },
      },
    }));

    try {
      await act(async () => root.render(
        <SettingsDialog
          open
          settings={settings}
          loading={false}
          error={null}
          onClose={vi.fn()}
          onSave={onSave}
          onChooseDownloadRoot={onChooseDownloadRoot}
          onLoadStorageUsage={onLoadStorageUsage}
          onPreviewLayout={vi.fn()}
          onPreviewFolderName={onPreviewFolderName}
          onMaintenance={onMaintenance}
          onCheckForUpdates={onCheckForUpdates}
          onReplayTutorial={onReplayTutorial}
          onTagCatalogRefresh={onTagCatalogRefresh}
          tagCatalogStatus={{ revision: 3, entryCount: 10_000, neutralCount: 4_000, femaleCount: 3_000, maleCount: 1_000, artistCount: 1_500, groupCount: 500 }}
          tagCatalogRefreshing={false}
          onLoadExplorationExclusions={onLoadExplorationExclusions}
          onRestoreExplorationExclusions={onRestoreExplorationExclusions}
        />,
      ));
      await act(async () => {
        await new Promise((resolve) => window.setTimeout(resolve, 140));
      });

      expect(container.querySelector(".settings-nav")).not.toBeNull();
      const settingsScroll = container.querySelector<HTMLElement>('[data-settings-scroll-root="true"]')!;
      for (const category of ["Hitomi", "Danbooru", "CHZZK", "YouTube", "SOOP", "Pinterest", "pixiv", "일반"]) {
        settingsScroll.scrollTop = 300;
        await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find(tab => tab.textContent === category)!.click());
        expect(settingsScroll.scrollTop).toBe(0);
      }
      const folder = container.querySelector<HTMLInputElement>('[aria-label="다운로드 폴더"]')!;
      const chooseFolder = container.querySelector<HTMLButtonElement>(".setting-path-control button")!;
      await act(async () => chooseFolder.click());
      expect(folder.value).toBe("D:\\Selected Albums");
      expect(onSave).toHaveBeenCalledWith({ downloadRoot: "D:\\Selected Albums" });
      await act(async () => chooseFolder.click());
      expect(folder.value).toBe("D:\\Selected Albums"); // Cancelling does not clear the draft.
      await act(async () => chooseFolder.click());
      expect(container.querySelector(".download-folder-setting")).toHaveTextContent("폴더 선택 창을 열지 못했습니다");
      expect(folder.value).toBe("D:\\Selected Albums");
      expect(chooseFolder).toBeEnabled();
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "Danbooru")!.click());
      expect(container.querySelector("details.danbooru-metatag-guide")).not.toHaveAttribute("open");
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "일반")!.click());
      const ssdStaging = container.querySelector<HTMLInputElement>('[aria-label="CHZZK 녹화에 SSD 사용"]');
      expect(ssdStaging).not.toBeVisible();
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "CHZZK")!.click());
      expect(ssdStaging).toBeVisible();
      expect(container.querySelector('[aria-label="다운로드 폴더"]')).not.toBeVisible();
      expect(container.querySelector(".settings-scope-intro")).toBeNull();
      expect([...container.querySelectorAll<HTMLElement>(".setting-row")].filter(row => !row.closest("[hidden]"))).toHaveLength(1);
      expect(ssdStaging).toHaveAttribute("role", "switch");
      expect(ssdStaging).not.toBeChecked();
      await act(async () => ssdStaging!.click());
      expect(ssdStaging).toBeChecked();
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "일반")!.click());
      const autostart = container.querySelector<HTMLInputElement>('[aria-label="Windows 로그인 시 자동 실행"]');
      expect(autostart).toHaveAttribute("role", "switch");
      expect(autostart).toBeDisabled(); // A browser preview cannot register a Windows startup entry.
      expect(autostart).not.toBeChecked();
      expect([...container.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)).toEqual(["일반", "Hitomi", "Danbooru", "CHZZK", "YouTube", "SOOP", "Pinterest", "pixiv", "X"]);
      localStorage.removeItem("atsumi.soop.preview-width.v1");
      localStorage.removeItem("atsumi.youtube.preview-width.v1");
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "SOOP")!.click());
      const soopSize = container.querySelector<HTMLInputElement>('[aria-label="SOOP 카드 미리보기 크기"]')!;
      expect(soopSize.value).toBe("1");
      const setRangeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      await act(async () => { setRangeValue.call(soopSize, "2"); soopSize.dispatchEvent(new Event("input", { bubbles: true })); });
      expect(container.querySelector('output[for="settings-soop-preview-width"]')).toHaveTextContent("400px");
      expect(localStorage.getItem("atsumi.soop.preview-width.v1")).toBe("400");
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "YouTube")!.click());
      expect(container.querySelector('output[for="settings-youtube-preview-width"]')).toHaveTextContent("320px");
      const storageFailure = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
      try {
        const youtubeSize = container.querySelector<HTMLInputElement>('[aria-label="YouTube 카드 미리보기 크기"]')!;
        await act(async () => { setRangeValue.call(youtubeSize, "2"); youtubeSize.dispatchEvent(new Event("input", { bubbles: true })); });
        expect(container.querySelector('.settings-video-preview [role="alert"]')).toHaveTextContent("크기를 저장하지 못했습니다");
        expect(container.querySelector('output[for="settings-youtube-preview-width"]')).toHaveTextContent("320px");
      } finally { storageFailure.mockRestore(); }
      await act(async () => container.querySelector<HTMLButtonElement>('.settings-video-preview [role="alert"] button')!.click());
      expect(container.querySelector('.settings-video-preview [role="alert"]')).toBeNull();
      expect(localStorage.getItem("atsumi.youtube.preview-width.v1")).toBe("400");
      localStorage.removeItem("atsumi.pinterest.preview-width.v1");
      localStorage.removeItem("atsumi.pixiv.preview-width.v1");
      for (const [category, source, step, width] of [["Pinterest", "pinterest", "4", "340"], ["pixiv", "pixiv", "2", "220"]]) {
        await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === category)!.click());
        expect(container.querySelector('.settings-platform-empty')).toBeNull();
        expect(container.querySelector('.settings-video-preview')).toBeNull();
        const imageSize = container.querySelector<HTMLInputElement>(`#settings-${source}-preview-width`)!;
        expect(imageSize.value).toBe("1");
        expect(container.querySelector(`output[for="settings-${source}-preview-width"]`)).toHaveTextContent("180px");
        await act(async () => { setRangeValue.call(imageSize, step); imageSize.dispatchEvent(new Event("input", { bubbles: true })); });
        expect(container.querySelector(`output[for="settings-${source}-preview-width"]`)).toHaveTextContent(`${width}px`);
        expect(localStorage.getItem(`atsumi.${source}.preview-width.v1`)).toBe(width);
      }
      const pixivSafeOnly = container.querySelector<HTMLInputElement>('[aria-label="Pixiv 일반 등급만 표시"]')!;
      expect(pixivSafeOnly.checked).toBe(false);
      await act(async () => pixivSafeOnly.click());
      expect(pixivSafeOnly.checked).toBe(true);
      expect(localStorage.getItem("atsumi.pixiv.safe-only.v1")).toBe("true");
      const displayFailure = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
      await act(async () => pixivSafeOnly.click());
      expect(pixivSafeOnly.checked).toBe(true);
      expect(container.querySelector('.settings-pixiv-display [role="alert"]')).toHaveTextContent("표시 설정을 저장하지 못했습니다");
      displayFailure.mockRestore();
      await act(async () => container.querySelector<HTMLButtonElement>('.settings-pixiv-display [role="alert"] button')!.click());
      expect(pixivSafeOnly.checked).toBe(false);
      expect(container.querySelector('.settings-pixiv-display [role="alert"]')).toBeNull();
      const imageStorageFailure = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("quota"); });
      try {
        const pixivSize = container.querySelector<HTMLInputElement>('#settings-pixiv-preview-width')!;
        await act(async () => { setRangeValue.call(pixivSize, "3"); pixivSize.dispatchEvent(new Event("input", { bubbles: true })); });
        expect(container.querySelector('.settings-image-preview [role="alert"]')).toHaveTextContent("크기를 저장하지 못했습니다");
        expect(container.querySelector('output[for="settings-pixiv-preview-width"]')).toHaveTextContent("220px");
      } finally { imageStorageFailure.mockRestore(); }
      await act(async () => container.querySelector<HTMLButtonElement>('.settings-image-preview [role="alert"] button')!.click());
      expect(container.querySelector('.settings-image-preview [role="alert"]')).toBeNull();
      expect(localStorage.getItem("atsumi.pixiv.preview-width.v1")).toBe("280");
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "Pinterest")!.click());
      expect(container.querySelector('output[for="settings-pinterest-preview-width"]')).toHaveTextContent("340px");
      expect(container.querySelector('[aria-label="Pixiv 일반 등급만 표시"]')).toBeNull();
      expect(localStorage.getItem("atsumi.soop.preview-width.v1")).toBe("400");
      expect(localStorage.getItem("atsumi.youtube.preview-width.v1")).toBe("400");
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "일반")!.click());
      expect(container.querySelector(".settings-scope-intro")).toBeNull();
      expect([...container.querySelectorAll<HTMLElement>(".setting-row")].filter(row => !row.closest("[hidden]")).map(row => row.querySelector("strong")?.textContent)).toEqual(["다운로드 폴더", "튜토리얼", "Windows 로그인 시 자동 실행", "프라이버시 모드 상태로 시작", "설정 초기화"]);
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="튜토리얼 다시 보기"]')!.click());
      expect([...container.querySelectorAll('[role="option"]')].map(option => option.lastElementChild?.textContent)).toEqual(["다시 체험하기", "Hitomi", "Danbooru", "CHZZK", "YouTube", "SOOP", "Pinterest", "pixiv", "X"]);
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(option => option.textContent === "CHZZK")!.click());
      expect(onReplayTutorial).toHaveBeenCalledWith("chzzk");
      expect(container.textContent).not.toContain("다음 단계");
      expect(container.querySelectorAll('[data-settings-scroll-root="true"]')).toHaveLength(1);
      expect(container.querySelector(".settings-dialog > .settings-form")).not.toBeNull();
      const storage = container.querySelector<HTMLElement>(".storage-usage-panel");
      expect(onLoadStorageUsage).toHaveBeenCalledTimes(1);
      expect(storage?.querySelectorAll(".storage-summary-grid article")).toHaveLength(2);
      expect(storage).toHaveTextContent("시스템 데이터");
      expect(storage).toHaveTextContent("170 MB");
      expect(storage).toHaveTextContent("미디어");
      expect(storage).not.toHaveTextContent("18 MB");
      expect(storage).toHaveTextContent("37 GB");
      expect(storage?.querySelector(".storage-volume-meter")).toBeNull();
      await act(async () => {
        [...storage?.querySelectorAll<HTMLButtonElement>("button") ?? []]
          .find((button) => button.textContent === "새로고침")
          ?.click();
        await Promise.resolve();
      });
      expect(onLoadStorageUsage).toHaveBeenCalledTimes(2);
      const about = container.querySelector<HTMLElement>(".settings-about-panel");
      expect(about).toHaveTextContent("Atsumi");
      expect(about).toHaveTextContent("assesse · Atsumi contributors");
      expect(about).not.toHaveTextContent(/진단 정보|GitHub 이슈|피드백 주소 복사/);
      const aboutButtons = [...about?.querySelectorAll<HTMLButtonElement>("button") ?? []];
      await act(async () => aboutButtons.find((button) => button.textContent === "업데이트 확인")?.click());
      expect(onCheckForUpdates).toHaveBeenCalledOnce();
      expect(about).toHaveTextContent("현재 최신 버전입니다.");
      expect(aboutButtons.some(button => /진단|피드백|이슈/.test(button.textContent ?? ""))).toBe(false);
      expect(writeText).not.toHaveBeenCalled();

      expect(container.querySelector(".settings-reset-row")).not.toBeNull();
      expect(container.querySelector(".maintenance-panel .settings-reset-row")).toBeNull();
      const factoryReset = container.querySelector<HTMLElement>(".maintenance-item--factory-reset");
      expect(factoryReset).toBeVisible();
      await act(async () => factoryReset?.querySelector<HTMLButtonElement>("button")?.click());
      expect(confirm).toHaveBeenCalledWith(expect.stringContaining("받은 파일, 앨범·페이지 즐겨찾기와 작성한 코멘트는 남습니다"));
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "Hitomi")!.click());
      expect(factoryReset).not.toBeVisible();
      expect(container.querySelector(".settings-performance-group")).toBeVisible();
      expect(container.querySelector(".settings-performance-group")?.querySelectorAll(".setting-row")).toHaveLength(5);
      expect(container.querySelector(".settings-performance-group")).toHaveTextContent("다운로드·처리 속도");
      expect(container.querySelector(".exclusion-manager")).toHaveTextContent("제외된 앨범");
      expect(container).not.toHaveTextContent("관리를 열면 50개씩 표시합니다.");
      expect(container).toHaveTextContent("한 페이지에 맞춰 자동으로 더 추가될 수 있음.");
      expect(container.querySelector(".settings-scope-intro")).toBeNull();
      const maintenanceItems = [...container.querySelectorAll<HTMLElement>(".maintenance-panel .maintenance-item")];
      expect(maintenanceItems).toHaveLength(2);
      const [quickRepair, rebuild] = maintenanceItems;
      const orderedHitomiLabels = [...container.querySelectorAll<HTMLElement>(".setting-row")].filter(row => !row.closest("[hidden]")).map(row => row.querySelector("strong")?.textContent);
      expect(orderedHitomiLabels).toEqual(["앨범 카드 최대 열 수", "Hitomi 카드 미리보기 크기", "Related galleries 미리보기 크기", "Hitomi 페이지당 앨범 수", "Auto Find 기록 기준", "갤러리 폴더 이름", "다운로드 검사", "다운로드 판본 자동 판정", "동시 이미지 요청", "다운로드 동시 요청 자동 조절", "자동 조절 최대 요청", "요청 시작 간격", "처리 성능 모드"]);
      expect(container.querySelector(".search-rules-panel")!.compareDocumentPosition(container.querySelector(".search-catalog-panel")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(container.querySelector(".exclusion-manager")!.compareDocumentPosition(container.querySelector(".maintenance-panel")!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      expect(quickRepair).toHaveTextContent("빠른 복구");
      expect(quickRepair?.querySelectorAll("button")).toHaveLength(1);
      expect(rebuild).toHaveTextContent("라이브러리 검사 및 재구축");
      expect(rebuild?.querySelectorAll('input[type="checkbox"]')).toHaveLength(4);
      expect([...rebuild?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]') ?? []].map((input) => input.checked)).toEqual([true, false, false, false]);
      expect(factoryReset).toHaveTextContent("앱 데이터 완전 초기화");
      expect(factoryReset).toHaveTextContent("받은 파일, 앨범·페이지 즐겨찾기와 작성한 코멘트는 남습니다.");
      expect(factoryReset).toHaveTextContent("앱이 종료되며, 다시 열면 초기화가 적용됩니다.");
      expect(factoryReset).toHaveClass("maintenance-item--factory-reset");
      const maintenance = [...container.querySelectorAll<HTMLButtonElement>(".maintenance-panel .maintenance-item > button")];
      expect(maintenance.map((button) => button.textContent)).toEqual(["빠른 복구", "라이브러리 검사 및 재구축"]);
      await act(async () => maintenance[0]?.click());
      expect(onMaintenance).toHaveBeenCalledWith({ kind: "quickRepair" });
      const duplicateOption = rebuild?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1];
      await act(async () => duplicateOption?.click());
      await act(async () => maintenance[1]?.click());
      expect(onMaintenance).toHaveBeenLastCalledWith({
        kind: "rebuildLibrary",
        rebuildThumbnailData: true,
        rebuildDuplicateAnalysis: true,
        rebuildInternalAnalysis: false,
        rebuildAutoFindResults: false,
      });

      const template = container.querySelector<HTMLInputElement>('[aria-label="갤러리 폴더 이름 템플릿"]');
      expect(template?.value).toBe("[{artist}] {title} [{group}] {id}");
      const historyMode = container.querySelector<HTMLSelectElement>('[aria-label="Auto Find 기록 기준"]');
      expect(historyMode?.value).toBe("include_all_history");
      expect([...historyMode!.options].map((option) => [option.value, option.textContent])).toEqual([
        ["include_all_history", "전체 기록 포함"],
        ["newer_than_latest_owned", "가장 최근 소유 작품 이후"],
      ]);
      expect(historyMode?.closest(".settings-select-control")?.querySelector(".fluent")).not.toBeNull();
      const explorePageSize = container.querySelector<HTMLInputElement>('[aria-label="Hitomi 페이지당 앨범 수"]');
      expect(explorePageSize?.min).toBe("10");
      expect(explorePageSize?.max).toBe("200");
      expect(explorePageSize?.step).toBe("10");
      expect(explorePageSize?.value).toBe("50");
      await act(async () => {
        if (!explorePageSize) throw new Error("Explore page size input missing");
        const setRangeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setRangeValue?.call(explorePageSize, "80");
        explorePageSize.dispatchEvent(new Event("input", { bubbles: true }));
        explorePageSize.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const previewRange = container.querySelector<HTMLInputElement>('[aria-label="Hitomi 카드 미리보기 크기"]');
      expect(previewRange?.min).toBe("0");
      expect(previewRange?.max).toBe("9");
      expect(previewRange?.value).toBe("2");
      const relatedPreviewRange = container.querySelector<HTMLInputElement>('[aria-label="Related galleries 미리보기 크기"]');
      expect(relatedPreviewRange?.min).toBe("180");
      expect(relatedPreviewRange?.max).toBe("480");
      expect(relatedPreviewRange?.value).toBe("240");
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(tab => tab.textContent === "일반")!.click());
      const privacyMode = container.querySelector<HTMLInputElement>('[aria-label="프라이버시 모드 상태로 시작"]');
      expect(privacyMode).toBeChecked();
      await act(async () => privacyMode?.click());
      expect(privacyMode).not.toBeChecked();
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "설정 기본값")
          ?.click();
      });
      expect(privacyMode).toBeChecked();
      expect(container.textContent).toContain("사용가능 인자 : {artist}, {title}, {group}, {id}");
      expect(container.textContent).toContain("미리보기 : [작가] 작품 제목 [그룹] 4113714");
      expect(container.textContent).not.toContain("{id}는 필수입니다");
      expect(container.textContent).not.toContain("사용할 수 있으며");
      expect(onPreviewFolderName).toHaveBeenCalledTimes(1);
      await act(async () => {
        if (!template) throw new Error("template input missing");
        template.value = "{title} {id}";
        template.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "기본값 복원")
          ?.click();
      });
      await act(async () => {
        privacyMode?.click();
      });
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((button) => button.textContent === "Hitomi")
          ?.click();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(onLoadExplorationExclusions).not.toHaveBeenCalled();
      const adaptive = container.querySelector<HTMLInputElement>('[aria-label="다운로드 동시 요청 자동 조절"]');
      const adaptiveMaximum = container.querySelector<HTMLInputElement>('[aria-label="자동 조절 최대 요청"]');
      expect(adaptive).toBeChecked();
      const performance = container.querySelector<HTMLButtonElement>('[aria-label="처리 성능 모드"]');
      expect(performance).toHaveTextContent("기본 · 최소 사용");
      await act(async () => performance?.click());
      expect(container.querySelectorAll('[role="option"]')).toHaveLength(3);
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(option => option.textContent === "중간 · 게임 우선")!.click());
      expect(performance).toHaveTextContent("중간 · 게임 우선");
      expect(onSave).toHaveBeenCalledWith({ processingMode: "game_priority" });
      expect(performance?.closest('.setting-row')).toHaveTextContent("게임·다른 작업에 먼저 자원 배정");
      await act(async () => performance?.click());
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(option => option.textContent === "고성능 · Atsumi 우선")!.click());
      expect(performance).toHaveTextContent("고성능 · Atsumi 우선");
      expect(onSave).toHaveBeenCalledWith({ processingMode: "atsumi_priority" });
      expect(performance?.closest('.setting-row')).toHaveTextContent("다른 작업이 느려질 수 있음");
      expect(adaptiveMaximum).toHaveValue(8);
      expect(adaptiveMaximum).toHaveAttribute("min", "1");
      expect(adaptiveMaximum).toHaveAttribute("max", "8");
      expect(adaptiveMaximum?.closest(".setting-row")).toHaveTextContent("재시작 후 적용");
      await act(async () => {
        if (!adaptiveMaximum) throw new Error("adaptive maximum input missing");
        const setInputValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setInputValue?.call(adaptiveMaximum, "6");
        adaptiveMaximum.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => adaptive?.click());
      expect(adaptive).not.toBeChecked();
      expect(adaptiveMaximum).toBeDisabled();
      expect(container.querySelector('[aria-label="동시 이미지 요청"]')).toHaveValue(5);
      expect(container.textContent).toContain("확실한 포함·거의 동일 판본만 자동 추천하거나 격리합니다.");
      expect(container.textContent).toContain("처음 탐색하는 작가·그룹의 시작점을 정합니다.");
      expect(container.textContent).not.toContain("일반 판본은 포함률 95% 이상");
      expect(container.textContent).not.toContain("‘새 작품만 추가’의 첫 탐색과 자동 재탐색에 적용됩니다.");

      const overlapHelp = container.querySelector<HTMLButtonElement>(
        '[aria-label="다운로드 판본 자동 판정 자세한 설명"]',
      );
      expect(overlapHelp).not.toBeNull();
      expect(overlapHelp).not.toHaveAttribute("aria-describedby");
      await act(async () => overlapHelp?.focus());
      const focusedTooltip = container.querySelector<HTMLElement>('[role="tooltip"]');
      expect(focusedTooltip).not.toBeNull();
      expect(overlapHelp).toHaveAttribute("aria-describedby", focusedTooltip?.id);
      expect(focusedTooltip).toHaveTextContent("포함률 95% 이상");
      expect(focusedTooltip).toHaveTextContent("작은 판본의 모든 페이지 대응");
      expect(focusedTooltip).toHaveTextContent("신뢰도 85% 이상");
      expect(focusedTooltip).toHaveTextContent("완료본은 격리, 신규·대기본은 취소·제외 처리");
      expect(focusedTooltip).not.toHaveTextContent("1.5배·8장 이상");
      await act(async () => {
        overlapHelp?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(container.querySelector('[role="tooltip"]')).toBeNull();

      const overlapCopy = overlapHelp?.closest<HTMLElement>(".setting-copy");
      await act(async () => {
        overlapCopy?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        await new Promise((resolve) => window.setTimeout(resolve, 200));
      });
      expect(container.querySelector('[role="tooltip"]')).toBeNull();
      await act(async () => {
        overlapHelp?.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        await new Promise(resolve => window.setTimeout(resolve, 200));
      });
      expect(container.querySelector('[role="tooltip"]')).toHaveTextContent("일반 판본: 포함률 95% 이상");
      await act(async () => {
        overlapHelp?.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
      });
      expect(container.querySelector('[role="tooltip"]')).toBeNull();
      const searchCatalog = container.querySelector<HTMLElement>(".search-catalog-panel");
      expect(searchCatalog).toHaveTextContent("검색어 자동완성 데이터");
      expect(searchCatalog).toHaveTextContent("10,000개 항목 저장됨");
      expect(searchCatalog).toHaveTextContent("작가 1,500 · 그룹 500");
      await act(async () => {
        [...searchCatalog?.querySelectorAll<HTMLButtonElement>("button") ?? []]
          .find((button) => button.textContent?.includes("지금 최신화"))
          ?.click();
        await Promise.resolve();
      });
      expect(onTagCatalogRefresh).toHaveBeenCalledOnce();
      const includeTags = container.querySelector<HTMLTextAreaElement>('[aria-label="모든 검색 필수 포함 태그"]');
      const excludeTags = container.querySelector<HTMLTextAreaElement>('[aria-label="모든 검색 제외 태그"]');
      await act(async () => {
        if (!includeTags || !excludeTags) throw new Error("global search tag inputs missing");
        const setTextareaValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setTextareaValue?.call(includeTags, "Female:Glasses\nwebtoon");
        includeTags.dispatchEvent(new Event("input", { bubbles: true }));
        setTextareaValue?.call(excludeTags, "male:glasses");
        excludeTags.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const exclusionManagerButton = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "제외 앨범 관리");
      expect(exclusionManagerButton).toHaveAttribute("aria-expanded", "false");
      expect(container.textContent).not.toContain("제외된 작품");
      await act(async () => {
        exclusionManagerButton?.click();
        await Promise.resolve();
      });
      expect(onLoadExplorationExclusions).toHaveBeenCalledTimes(1);
      expect(exclusionManagerButton).toHaveAttribute("aria-expanded", "true");
      expect(container.textContent).toContain("제외된 작품");
      expect(container.textContent).toContain("중복 판정");
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "제외/숨김 해제")
          ?.click();
        await Promise.resolve();
      });
      expect(onRestoreExplorationExclusions).toHaveBeenCalledWith([excludedGalleryId]);
      expect(container.textContent).not.toContain("제외된 작품");
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((button) => button.textContent === "Danbooru")
          ?.click();
      });
      const danbooruSettings = container.querySelector<HTMLElement>(".danbooru-settings-panel");
      expect(danbooruSettings).toBeVisible();
      expect(container.querySelector(".settings-scope-intro")).toBeNull();
      expect([...danbooruSettings!.querySelectorAll(".settings-group > h3")].map(title => title.textContent))
        .toEqual(["카드와 목록", "검색 기본값", "초기화"]);
      expect([...danbooruSettings!.querySelectorAll<HTMLElement>(".setting-row")].map(row => row.querySelector("strong")?.textContent)).toEqual(["카드 미리보기 크기", "카드 이미지 품질", "페이지당 post 수", "기본 정렬", "기본 등급", "기본 파일 형식", "Danbooru 기본값 초기화"]);
      expect(danbooruSettings).toHaveTextContent("4종: General(g), Sensitive(s), Questionable(q), Explicit(e)");
      expect(danbooruSettings).toHaveTextContent("status rating limit is id date age filesize filetype");
      expect(danbooruSettings?.querySelectorAll('.danbooru-settings-checks:not(.is-files) input[type="checkbox"]')).toHaveLength(4);
      const danbooruSort = danbooruSettings?.querySelector<HTMLButtonElement>('[aria-label="Danbooru 기본 정렬"]');
      expect(danbooruSort).toHaveTextContent("최신 등록순");
      expect(danbooruSort).toHaveAttribute("aria-expanded", "false");
      const danbooruPageSize = danbooruSettings?.querySelector<HTMLInputElement>('[aria-label="Danbooru 페이지당 post 수"]');
      const danbooruPreviewWidth = danbooruSettings?.querySelector<HTMLInputElement>('[aria-label="Danbooru 카드 미리보기 크기"]');
      expect(danbooruPageSize).toHaveValue("60");
      expect(danbooruPreviewWidth).toHaveValue("1");
      expect([...container.querySelectorAll<HTMLButtonElement>("button")].some(button => button.textContent === "저장")).toBe(false);
      await act(async () => container.querySelector<HTMLButtonElement>('[data-tour="settings-close"]')!.click());
      expect(Object.assign({}, ...onSave.mock.calls.map(([patch]) => patch))).toMatchObject({
        chzzkSsdStaging: true,
        autoFindHistoryMode: "newer_than_latest_owned",
        explorePageSize: 50,
        danbooruPageSize: 60,
        danbooruPreviewWidth: 190,
        relatedPreviewWidth: 240,
        privacyOnStartup: false,
        downloadAdaptiveConcurrency: false,
        processingMode: "atsumi_priority",
        downloadAdaptiveMaxRequests: 6,
        searchIncludeTags: ["female:glasses", "webtoon"],
        searchExcludeTags: ["male:glasses"],
      });
    } finally {
      await act(async () => root.unmount());
      container.remove();
      if (previousShowModal) {
        Object.defineProperty(HTMLDialogElement.prototype, "showModal", previousShowModal);
      } else {
        Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
      }
      if (previousClipboard) {
        Object.defineProperty(navigator, "clipboard", previousClipboard);
      } else {
        Reflect.deleteProperty(navigator, "clipboard");
      }
      confirm.mockRestore();
    }
  });

  it("loads excluded albums only on demand and reveals large lists in batches", async () => {
    const previousShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value() { this.setAttribute("open", ""); },
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const exclusions = Array.from({ length: 55 }, (_, index): ExplorationExclusion => ({
      galleryId: galleryId(1_000_000 + index),
      title: `제외 앨범 ${index + 1}`,
      artist: "작가",
      reasons: [{
        kind: "manual",
        detail: "직접 제외",
        excludedAt: "2026-09-04T00:00:00Z",
      }],
    }));
    const onLoadExplorationExclusions = vi.fn(async (): Promise<ApiResult<ExplorationExclusion[]>> => ({
      ok: true,
      data: exclusions,
    }));
    try {
      await act(async () => root.render(
        <SettingsDialog
          open
          settings={settings}
          loading={false}
          error={null}
          onClose={vi.fn()}
          onSave={vi.fn(async () => false)}
          onLoadStorageUsage={vi.fn(async () => ({
            ok: true as const,
            data: {
              memoryCacheBytes: 0,
              diskCache: { bytes: 0, exists: false, scanComplete: true },
              appData: { bytes: 0, exists: false, scanComplete: true },
              downloads: { bytes: 0, exists: false, scanComplete: true },
              volumes: [],
              warnings: [],
            },
          }))}
          onPreviewLayout={vi.fn()}
          onPreviewFolderName={vi.fn(async () => ({ ok: true as const, data: "preview" }))}
          onMaintenance={vi.fn()}
          onCheckForUpdates={vi.fn()}
          onTagCatalogRefresh={vi.fn()}
          tagCatalogRefreshing={false}
          onLoadExplorationExclusions={onLoadExplorationExclusions}
          onRestoreExplorationExclusions={vi.fn()}
        />,
      ));
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((button) => button.textContent === "Hitomi")
          ?.click();
        await Promise.resolve();
      });

      expect(onLoadExplorationExclusions).not.toHaveBeenCalled();
      expect(container.querySelectorAll(".exclusion-item")).toHaveLength(0);
      const manage = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "제외 앨범 관리");
      await act(async () => {
        manage?.click();
        await Promise.resolve();
      });

      expect(onLoadExplorationExclusions).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll(".exclusion-item")).toHaveLength(50);
      expect(container.textContent).toContain("더 보기 (5개 남음)");
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "더 보기 (5개 남음)")
          ?.click();
      });
      expect(container.querySelectorAll(".exclusion-item")).toHaveLength(55);

      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>("button")]
          .find((button) => button.textContent === "목록 닫기")
          ?.click();
      });
      expect(container.querySelectorAll(".exclusion-item")).toHaveLength(0);
      expect(container.querySelector("#exclusion-manager-body")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
      if (previousShowModal) Object.defineProperty(HTMLDialogElement.prototype, "showModal", previousShowModal);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    }
  });

  it("keeps autocomplete refresh status and busy state inside Search management", async () => {
    const previousShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value() { this.setAttribute("open", ""); },
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <SettingsDialog
          open
          settings={settings}
          loading={false}
          error={null}
          onClose={vi.fn()}
          onSave={vi.fn(async () => false)}
          onLoadStorageUsage={vi.fn(async () => ({
            ok: true as const,
            data: {
              memoryCacheBytes: 0,
              diskCache: { bytes: 0, exists: false, scanComplete: true },
              appData: { bytes: 0, exists: false, scanComplete: true },
              downloads: { bytes: 0, exists: false, scanComplete: true },
              volumes: [],
              warnings: [],
            },
          }))}
          onPreviewLayout={vi.fn()}
          onPreviewFolderName={vi.fn(async () => ({ ok: true as const, data: "preview" }))}
          onMaintenance={vi.fn()}
          onCheckForUpdates={vi.fn()}
          onTagCatalogRefresh={vi.fn()}
          tagCatalogStatus={{ revision: 2, entryCount: 0, neutralCount: 0, femaleCount: 0, maleCount: 0, artistCount: 0, groupCount: 0 }}
          tagCatalogRefreshing
          onLoadExplorationExclusions={vi.fn(async () => ({ ok: true as const, data: [] }))}
          onRestoreExplorationExclusions={vi.fn()}
        />,
      ));
      await act(async () => {
        [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((button) => button.textContent === "Hitomi")
          ?.click();
        await Promise.resolve();
      });
      const refresh = [...container.querySelectorAll<HTMLButtonElement>(".search-catalog-panel button")]
        .find((button) => button.textContent?.includes("최신화 중"));
      expect(refresh).toBeDisabled();
      expect(refresh).toHaveAttribute("aria-busy", "true");
      expect(refresh?.querySelector(".catalog-refresh-spinner")).not.toBeNull();
      expect(container.querySelector(".search-catalog-status")).toHaveTextContent("저장된 자동완성 데이터 없음");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      if (previousShowModal) Object.defineProperty(HTMLDialogElement.prototype, "showModal", previousShowModal);
      else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    }
  });
});
