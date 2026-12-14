import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { backend } from "../../api/backend";
import type { ApiResult, AutoFindExclusionResult, DownloadEntry, ExplorationExclusion, GallerySummary } from "../../api/contracts";
import { AppShell } from "../../app/AppShell";
import { mockGalleries } from "../../data/mockGalleries";
import { ThumbnailClient, ThumbnailProvider } from "../../thumbnail";
import { HitomiFeature } from "./HitomiFeature";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function pointerClickCard(card: HTMLElement, modifiers: { ctrlKey?: boolean; shiftKey?: boolean } = {}) {
  card.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  card.focus();
  card.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, ...modifiers }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it("shows card overlay + bottom-right notification while excluding/queuing and allows concurrent exclusions without redundant resync", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("atsumi.tutorial.dismissed.v1", "true");

  const saved = await backend.settingsGet();
  if (!saved.ok) throw new Error("Missing fixture settings");
  vi.spyOn(backend, "settingsGet").mockResolvedValue({
    ok: true,
    data: { ...saved.data, downloadOverlapAutoMode: "off", privacyMode: false, privacyOnStartup: false },
  });

  const summaries: GallerySummary[] = mockGalleries.slice(0, 4).map((gallery) => ({
    id: gallery.id,
    title: gallery.title,
    artist: gallery.artist,
    pages: 8,
    language: gallery.language,
    tags: [],
    series: [],
    characters: [],
    publishedRank: 20261129,
    popularity: 0,
    thumbnailWidth: 200,
    thumbnailHeight: 300,
  }));
  const ids = summaries.map((item) => item.id);
  const exclusions: ExplorationExclusion[] = [];

  vi.spyOn(backend, "searchSubmit").mockResolvedValue({
    ok: true,
    data: { queryId: "pending-feedback-fixture", firstPage: { page: 1, totalPages: 1, items: summaries } },
  });
  vi.spyOn(backend, "downloadEntriesList").mockImplementation(async (req) => ({
    ok: true,
    data: { page: req.page, totalItems: 0, entries: [] },
  }));
  const listExclusions = vi.spyOn(backend, "explorationExclusionsList").mockImplementation(async () => ({
    ok: true,
    data: [...exclusions],
  }));

  const autoFindSnap = await backend.autoFindSnapshot();
  if (!autoFindSnap.ok) throw new Error("Missing auto-find snapshot fixture");

  const excludeQueue: Array<{ ids: number[]; gate: ReturnType<typeof deferred<ApiResult<AutoFindExclusionResult>>> }> = [];
  const excludeSpy = vi.spyOn(backend, "autoFindExclude").mockImplementation((excludedIds) => {
    const gate = deferred<ApiResult<AutoFindExclusionResult>>();
    excludeQueue.push({ ids: excludedIds, gate });
    return gate.promise;
  });

  const downloadGate = deferred<ApiResult<DownloadEntry[]>>();
  const queueSpy = vi.spyOn(backend, "downloadQueueAdd").mockImplementation(() => downloadGate.promise);

  const client = new ThumbnailClient({ resolve: () => ({ kind: "missing", reason: "fixture" }) });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  const cards = () => [...container.querySelectorAll<HTMLElement>(".gallery-grid > .gallery-card")];

  try {
    await act(async () => root.render(
      <ThumbnailProvider client={client}>
        <AppShell api={backend}>
          <HitomiFeature active>{(bridge) => bridge.workspace}</HitomiFeature>
        </AppShell>
      </ThumbnailProvider>,
    ));
    await flush();
    await act(async () => container.querySelector("form.search-box")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    for (let i = 0; i < 20 && cards().length < 4; i++) await flush();
    expect(cards()).toHaveLength(4);

    const viewport = container.querySelector<HTMLElement>("#gallery-viewport")!;
    const initialListCalls = listExclusions.mock.calls.length;

    // Select cards [0, 1] and press Delete -> first exclusion enters pending state immediately.
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[1]!, { ctrlKey: true }));
    await act(async () => {
      viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    });
    expect(excludeSpy).toHaveBeenCalledTimes(1);
    expect(excludeQueue[0]!.ids).toEqual([ids[0], ids[1]]);
    expect(cards()[0]!).toHaveClass("is-pending-excluding");
    expect(cards()[1]!).toHaveClass("is-pending-excluding");
    expect(cards()[0]!.querySelector(".card-pending-overlay")?.textContent).toContain("제외 처리 중");
    expect(container.querySelector(".hitomi-pending-toast")?.textContent).toContain("2개 앨범 제외 처리 중");

    // While first exclusion is still pending, select card [2] and press Delete -> must NOT drop!
    await act(async () => pointerClickCard(cards()[2]!));
    await act(async () => {
      viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    });
    expect(excludeSpy).toHaveBeenCalledTimes(2);
    expect(excludeQueue[1]!.ids).toEqual([ids[2]]);
    expect(cards()[2]!).toHaveClass("is-pending-excluding");
    expect(container.querySelector(".hitomi-pending-toast")?.textContent).toContain("3개 앨범 제외 처리 중");

    // Select card [3] and press Ctrl+Enter -> download queue pending state appears alongside exclusion!
    await act(async () => pointerClickCard(cards()[3]!));
    await act(async () => {
      viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(queueSpy).toHaveBeenCalledOnce();
    expect(cards()[3]!).toHaveClass("is-pending-queuing");
    expect(cards()[3]!.querySelector(".card-pending-overlay")?.textContent).toContain("대기열 추가 중");
    expect(container.querySelector(".hitomi-pending-toast")?.textContent).toContain("3개 앨범 제외 처리 중");
    expect(container.querySelector(".hitomi-pending-toast")?.textContent).toContain("1개 앨범 대기열 추가 중");

    // Resolve first exclusion batch -> card [0, 1] become excluded, card [2] + [3] stay pending.
    await act(async () => {
      excludeQueue[0]!.gate.resolve({
        ok: true,
        data: { excludedGalleryIds: [ids[0]!, ids[1]!], snapshot: autoFindSnap.data },
      });
    });
    await flush();
    expect(cards()[0]!).toHaveClass("is-exploration-blind");
    expect(cards()[0]!).not.toHaveClass("is-pending-excluding");
    expect(cards()[1]!).toHaveClass("is-exploration-blind");
    expect(cards()[2]!).toHaveClass("is-pending-excluding");
    expect(container.querySelector(".hitomi-pending-toast")?.textContent).toContain("1개 앨범 제외 처리 중");

    // Resolve second exclusion and download queue.
    await act(async () => {
      excludeQueue[1]!.gate.resolve({
        ok: true,
        data: { excludedGalleryIds: [ids[2]!], snapshot: autoFindSnap.data },
      });
      downloadGate.resolve({
        ok: true,
        data: [{
          entryId: `queue-${ids[3]!}`,
          galleryId: ids[3]!,
          revision: 1,
          state: "queued",
          progress: 0,
          attempt: 1,
        }],
      });
    });
    await flush();

    expect(cards()[2]!).toHaveClass("is-exploration-blind");
    expect(cards()[3]!).not.toHaveClass("is-pending-queuing");
    expect(container.querySelector(".hitomi-pending-toast")).toBeNull();
    // Should update local exclusion state directly without re-querying full exclusions list.
    expect(listExclusions.mock.calls.length).toBe(initialListCalls);
  } finally {
    await act(async () => root.unmount());
    client.dispose();
    container.remove();
  }
});
