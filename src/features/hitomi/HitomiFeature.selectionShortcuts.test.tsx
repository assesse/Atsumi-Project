import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { backend } from "../../api/backend";
import type { ExplorationExclusion, GallerySummary } from "../../api/contracts";
import { AppShell } from "../../app/AppShell";
import { mockGalleries } from "../../data/mockGalleries";
import { ThumbnailClient, ThumbnailProvider } from "../../thumbnail";
import { HitomiFeature } from "./HitomiFeature";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

function pointerClickCard(card: HTMLElement, modifiers: { ctrlKey?: boolean; shiftKey?: boolean } = {}) {
  card.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  card.focus();
  card.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, ...modifiers }));
}

async function mountExploreFixture() {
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
    data: { queryId: "selection-shortcuts-fixture", firstPage: { page: 1, totalPages: 1, items: summaries } },
  });
  vi.spyOn(backend, "downloadEntriesList").mockImplementation(async (req) => ({
    ok: true,
    data: { page: req.page, totalItems: 0, entries: [] },
  }));
  vi.spyOn(backend, "explorationExclusionsList").mockImplementation(async () => ({
    ok: true,
    data: [...exclusions],
  }));
  const queue = vi.spyOn(backend, "downloadQueueAdd").mockImplementation(async (queuedIds) => ({
    ok: true,
    data: queuedIds.map((id, index) => ({
      entryId: `queue-${id}`,
      galleryId: id,
      revision: 1,
      state: "queued" as const,
      progress: 0,
      attempt: index + 1,
    })),
  }));
  const autoFindSnap = await backend.autoFindSnapshot();
  if (!autoFindSnap.ok) throw new Error("Missing auto-find snapshot fixture");
  const exclude = vi.spyOn(backend, "autoFindExclude").mockImplementation(async (excludedIds, reason) => {
    for (const id of excludedIds) {
      if (exclusions.some((item) => item.galleryId === id)) continue;
      const summary = summaries.find((item) => item.id === id);
      exclusions.push({
        galleryId: id,
        title: summary?.title ?? `#${id}`,
        artist: summary?.artist ?? "fixture",
        reasons: [{ kind: "manual", detail: reason ?? "excluded", excludedAt: "2026-11-29T10:00:00Z" }],
      });
    }
    return {
      ok: true,
      data: { excludedGalleryIds: excludedIds, snapshot: autoFindSnap.data },
    };
  });

  const client = new ThumbnailClient({ resolve: () => ({ kind: "missing", reason: "fixture" }) });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
  const cards = () => [...container.querySelectorAll<HTMLElement>(".gallery-grid > .gallery-card")];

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

  return {
    ids,
    queue,
    exclude,
    container,
    viewport: container.querySelector<HTMLElement>("#gallery-viewport")!,
    cards,
    flush,
    cleanup: async () => {
      await act(async () => root.unmount());
      client.dispose();
      container.remove();
    },
  };
}

it("keeps Ctrl+Enter and Delete working after Shift-range select and Ctrl-click deselect", async () => {
  const fixture = await mountExploreFixture();
  try {
    const { ids, queue, exclude, container, viewport, cards, flush } = fixture;

    // 1. Shift-select range [0..3], Ctrl-click card[1] to deselect -> Ctrl+Enter queues [0, 2, 3].
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[3]!, { shiftKey: true }));
    await act(async () => pointerClickCard(cards()[1]!, { ctrlKey: true }));
    expect(document.activeElement).toBe(viewport);

    const ctrlEnter = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => {
      document.activeElement!.dispatchEvent(ctrlEnter);
      await flush();
    });
    expect(ctrlEnter.defaultPrevented).toBe(true);
    expect(queue).toHaveBeenCalledWith([ids[0], ids[2], ids[3]], expect.any(String));

    // 2. Shift-select range [0..3], Ctrl-click card[2] to deselect -> Delete excludes [0, 1, 3].
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[3]!, { shiftKey: true }));
    await act(async () => pointerClickCard(cards()[2]!, { ctrlKey: true }));
    expect(document.activeElement).toBe(viewport);

    const deleteAfterCtrlDeselect = new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true });
    await act(async () => {
      document.activeElement!.dispatchEvent(deleteAfterCtrlDeselect);
      await flush();
    });
    expect(deleteAfterCtrlDeselect.defaultPrevented).toBe(true);
    expect(exclude).toHaveBeenCalledWith([ids[0], ids[1], ids[3]], "사용자가 Explore 탐색에서 제외함");
    expect(container.querySelectorAll(".gallery-card.is-exploration-blind")).toHaveLength(3);
  } finally {
    await fixture.cleanup();
  }
}, 20000);

it("keeps shortcuts working for checkbox toggles, body focus fallback, and multi-select Enter while guarding overlays and text inputs", async () => {
  const fixture = await mountExploreFixture();
  try {
    const { ids, queue, exclude, container, viewport, cards, flush } = fixture;

    // 1. Multi-selection Enter works right after Shift-range + Ctrl-deselect (focus on viewport).
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[2]!, { shiftKey: true }));
    await act(async () => pointerClickCard(cards()[1]!, { ctrlKey: true }));
    expect(document.activeElement).toBe(viewport);
    await act(async () => {
      viewport.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(container.querySelectorAll(".detail-tabs [role=tab]")).toHaveLength(2);

    // While Floating Detail is open, body-level Ctrl+Enter must NOT act on background selection.
    await act(async () => {
      (document.activeElement as HTMLElement | null)?.blur?.();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
      await flush();
    });
    expect(queue).not.toHaveBeenCalled();

    // Close both Floating Detail tabs cleanly (separate renders).
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(container.querySelectorAll(".detail-tabs [role=tab]")).toHaveLength(0);

    // 2. When focus drops to document.body (e.g. checkbox unmounts on 2 -> 1), search input stays guarded
    // while body-level Ctrl+Enter still operates on the active selection.
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[1]!, { ctrlKey: true }));
    const checkbox1 = cards()[1]!.querySelector<HTMLButtonElement>(".card-select-toggle")!;
    await act(async () => {
      checkbox1.focus();
      checkbox1.click();
    });
    expect(document.activeElement).toBe(document.body);

    const searchInput = container.querySelector<HTMLInputElement>('.view-header input[aria-label="검색"]')!;
    await act(async () => {
      searchInput.focus();
      searchInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(exclude).not.toHaveBeenCalled();

    await act(async () => {
      searchInput.blur();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, cancelable: true }));
      await flush();
    });
    expect(queue).toHaveBeenCalledWith([ids[0]], expect.any(String));

    // 3. Body-level multi-selection Enter opens all selected albums.
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[1]!, { ctrlKey: true }));
    await act(async () => {
      (document.activeElement as HTMLElement | null)?.blur?.();
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      await flush();
    });
    expect(container.querySelectorAll(".detail-tabs [role=tab]")).toHaveLength(2);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await flush();
    });

    // 4. Selecting via checkbox button keeps Delete working even when focus remains on .card-select-toggle.
    await act(async () => pointerClickCard(cards()[0]!));
    await act(async () => pointerClickCard(cards()[1]!, { ctrlKey: true }));
    const checkbox2 = cards()[2]!.querySelector<HTMLButtonElement>(".card-select-toggle")!;
    await act(async () => {
      checkbox2.focus();
      checkbox2.click();
    });
    expect(document.activeElement).toBe(checkbox2);
    const deleteOnCheckbox = new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true });
    await act(async () => {
      checkbox2.dispatchEvent(deleteOnCheckbox);
      await flush();
    });
    expect(deleteOnCheckbox.defaultPrevented).toBe(true);
    expect(exclude).toHaveBeenCalledWith([ids[0], ids[1], ids[2]], "사용자가 Explore 탐색에서 제외함");
  } finally {
    await fixture.cleanup();
  }
}, 20000);
