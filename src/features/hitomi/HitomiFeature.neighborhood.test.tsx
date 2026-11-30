import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { backend } from "../../api/backend";
import type { GallerySummary } from "../../api/contracts";
import { AppShell } from "../../app/AppShell";
import { galleryId } from "../../core/types";
import { mockGalleries } from "../../data/mockGalleries";
import { ThumbnailClient, ThumbnailProvider } from "../../thumbnail";
import { HitomiFeature } from "./HitomiFeature";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it("opens page-based neighborhood exploration with independent anchor highlight and full visibility ignoring download/duplicate/exclusion filters", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("atsumi.tutorial.dismissed.v1", "true");
  // Hide completed, excluded, and duplicate galleries in normal Explore.
  localStorage.setItem("atsumi.exploreVisibility.v1", JSON.stringify({
    completed: false,
    excluded: false,
    duplicate: false,
  }));

  const saved = await backend.settingsGet();
  if (!saved.ok) throw new Error("Missing fixture settings");
  vi.spyOn(backend, "settingsGet").mockResolvedValue({
    ok: true,
    data: { ...saved.data, downloadOverlapAutoMode: "off", privacyMode: false, privacyOnStartup: false },
  });

  const anchorId = galleryId(4_239_596);
  const neighborCompletedId = galleryId(4_239_593);
  const neighborExcludedId = galleryId(4_239_584);
  const neighborNewerId = galleryId(4_239_600);
  const makeSummary = (id: ReturnType<typeof galleryId>, title: string): GallerySummary => ({
    id,
    title,
    artist: "N/A",
    pages: 10,
    language: "korean",
    tags: [],
    series: [],
    characters: [],
    publishedRank: Number(id),
    popularity: 0,
    thumbnailWidth: 200,
    thumbnailHeight: 300,
  });
  const initialSummary = makeSummary(anchorId, "Anchor Work");
  const page2Items = [
    makeSummary(neighborNewerId, "Newer Neighbor"),
    initialSummary,
    makeSummary(neighborCompletedId, "Downloaded Sibling"),
    makeSummary(neighborExcludedId, "Excluded Sibling"),
  ];
  const page1Items = [makeSummary(galleryId(4_239_650), "Page 1 Newer")];

  vi.spyOn(backend, "searchSubmit").mockResolvedValue({
    ok: true,
    data: { queryId: "explore-initial", firstPage: { page: 1, totalPages: 1, items: [initialSummary] } },
  });
  vi.spyOn(backend, "downloadLibraryPageList").mockResolvedValue({
    ok: true,
    data: {
      page: 1,
      totalItems: 1,
      items: [{
        gallery: makeSummary(neighborCompletedId, "Downloaded Sibling"),
        download: {
          entryId: "dl-4239593",
          galleryId: neighborCompletedId,
          revision: 1,
          state: "completed",
          progress: 100,
        },
      }],
    },
  });
  vi.spyOn(backend, "downloadEntriesList").mockImplementation(async (req) => ({
    ok: true,
    data: {
      page: req.page,
      totalItems: 1,
      entries: req.page === 1 ? [{
        entryId: "dl-4239593",
        galleryId: neighborCompletedId,
        revision: 1,
        state: "completed",
        progress: 100,
      }] : [],
    },
  }));
  vi.spyOn(backend, "explorationExclusionsList").mockResolvedValue({
    ok: true,
    data: [{
      galleryId: neighborExcludedId,
      title: "Excluded Sibling",
      artist: "N/A",
      reasons: [{ kind: "manual", detail: "fixture", excludedAt: "2026-11-30T00:00:00Z" }],
    }],
  });
  const nbSubmit = vi.spyOn(backend, "searchNeighborhood").mockImplementation(async (req) => ({
    ok: true,
    data: {
      queryId: `nb-${req.scope}`,
      anchorId: req.anchorId,
      anchorPage: 2,
      firstPage: { page: 2, totalPages: 3, items: page2Items },
    },
  }));
  const pageGet = vi.spyOn(backend, "searchPageGet").mockImplementation(async (_queryId, page) => ({
    ok: true,
    data: page === 1
      ? { page: 1, totalPages: 3, items: page1Items }
      : { page: 2, totalPages: 3, items: page2Items },
  }));

  const client = new ThumbnailClient({ resolve: () => ({ kind: "missing", reason: "fixture" }) });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const flush = async () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });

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
    for (let i = 0; i < 20 && !container.querySelector(`.gallery-card[data-gallery-id="${anchorId}"]`); i++) await flush();

    // Right-click anchor card -> "인근 앨범 탐색 (#4239596 전후)"
    const initialCard = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${anchorId}"]`)!;
    await act(async () => {
      initialCard.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await flush();
    });
    const nbMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes(`인근 앨범 탐색 (#${anchorId} 전후)`))!;
    expect(nbMenuItem).toBeDefined();
    await act(async () => {
      nbMenuItem.click();
      await flush();
    });

    expect(nbSubmit).toHaveBeenCalledWith(expect.objectContaining({
      anchorId,
      scope: "selected_languages",
    }));

    // All 4 cards (including downloaded & excluded!) are visible and UN-BLINDED despite exploreVisibility all-false.
    const nbCards = [...container.querySelectorAll<HTMLElement>(".gallery-grid > .gallery-card")];
    expect(nbCards.map((card) => Number(card.dataset.galleryId))).toEqual([
      4_239_600,
      4_239_596,
      4_239_593,
      4_239_584,
    ]);
    for (const card of nbCards) {
      expect(card).not.toHaveClass("is-exploration-blind");
      expect(card).not.toHaveClass("is-quarantined-blind");
    }

    // Anchor card is highlighted independently of selection.
    const anchorCard = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${anchorId}"]`)!;
    const siblingCard = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${neighborNewerId}"]`)!;
    expect(anchorCard).toHaveClass("is-neighborhood-anchor");
    expect(anchorCard).not.toHaveClass("is-selected");
    expect(anchorCard.querySelector(".neighborhood-anchor-badge")).toHaveTextContent("기준");

    // Selecting another card keeps anchor highlight intact.
    await act(async () => siblingCard.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(siblingCard).toHaveClass("is-selected");
    expect(anchorCard).toHaveClass("is-neighborhood-anchor");
    expect(anchorCard).not.toHaveClass("is-selected");

    // Switching scope to "전체 언어" re-queries in-place.
    const allLangButton = [...container.querySelectorAll<HTMLButtonElement>(".neighborhood-scope-toggle button")]
      .find((button) => button.textContent === "전체 언어")!;
    await act(async () => {
      allLangButton.click();
      await flush();
    });
    expect(nbSubmit).toHaveBeenLastCalledWith(expect.objectContaining({
      anchorId,
      scope: "all_languages",
    }));

    // Paging to page 1 works and jumping back via "기준 #4239596" returns to page 2.
    const prevButton = [...container.querySelectorAll<HTMLButtonElement>(".explore-pager button")]
      .find((button) => button.textContent === "이전")!;
    expect(prevButton).toBeDefined();
    await act(async () => {
      prevButton.click();
      await flush();
    });
    expect(pageGet).toHaveBeenCalled();
    expect(container.querySelector(`.gallery-card[data-gallery-id="4239650"]`)).not.toBeNull();

    const jumpButton = container.querySelector<HTMLButtonElement>(".neighborhood-anchor-jump")!;
    await act(async () => {
      jumpButton.click();
      await flush();
    });
    expect(container.querySelector(`.gallery-card[data-gallery-id="${anchorId}"]`)).toHaveClass("is-neighborhood-anchor");
    expect(mockGalleries.length).toBeGreaterThan(0);
  } finally {
    await act(async () => root.unmount());
    client.dispose();
    container.remove();
  }
}, 20000);
