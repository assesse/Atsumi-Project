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

it("pins only the anchor gallery during neighborhood exploration while letting neighbors toggle via visibility filters", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("atsumi.tutorial.dismissed.v1", "true");
  // Start with completed/excluded/duplicate hidden in Explore.
  localStorage.setItem("atsumi.hitomi.explore.visibility.v1", JSON.stringify({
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
  const initialSummary = makeSummary(anchorId, "Completed Anchor Work");
  const allPage2Items = [
    makeSummary(neighborNewerId, "Newer Neighbor"),
    initialSummary,
    makeSummary(neighborCompletedId, "Downloaded Sibling"),
    makeSummary(neighborExcludedId, "Excluded Sibling"),
  ];
  const page1Items = [makeSummary(galleryId(4_239_650), "Page 1 Newer")];

  // Put both anchor (completed!) and completed sibling into Downloads,
  // and open neighborhood from Downloads tab where completed cards are shown.
  vi.spyOn(backend, "searchSubmit").mockResolvedValue({
    ok: true,
    data: { queryId: "explore-initial", firstPage: { page: 1, totalPages: 1, items: [makeSummary(neighborNewerId, "Newer Neighbor")] } },
  });
  vi.spyOn(backend, "downloadLibraryPageList").mockResolvedValue({
    ok: true,
    data: {
      page: 1,
      totalItems: 2,
      items: [
        {
          gallery: initialSummary,
          download: {
            entryId: "dl-4239596",
            galleryId: anchorId,
            revision: 1,
            state: "completed",
            progress: 100,
          },
        },
        {
          gallery: makeSummary(neighborCompletedId, "Downloaded Sibling"),
          download: {
            entryId: "dl-4239593",
            galleryId: neighborCompletedId,
            revision: 1,
            state: "completed",
            progress: 100,
          },
        },
      ],
    },
  });
  vi.spyOn(backend, "downloadEntriesList").mockImplementation(async (req) => ({
    ok: true,
    data: {
      page: req.page,
      totalItems: 2,
      entries: req.page === 1 ? [
        {
          entryId: "dl-4239596",
          galleryId: anchorId,
          revision: 1,
          state: "completed",
          progress: 100,
        },
        {
          entryId: "dl-4239593",
          galleryId: neighborCompletedId,
          revision: 1,
          state: "completed",
          progress: 100,
        },
      ] : [],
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
  const nbSubmit = vi.spyOn(backend, "searchNeighborhood").mockImplementation(async (req, omittedIds) => {
    const hidden = new Set(omittedIds ?? []);
    const filtered = allPage2Items.filter((item) => item.id === req.anchorId || !hidden.has(item.id));
    return {
      ok: true,
      data: {
        queryId: `nb-${req.scope}-${omittedIds?.join(",") ?? "all"}`,
        anchorId: req.anchorId,
        anchorPage: 2,
        firstPage: { page: 2, totalPages: 3, items: filtered },
      },
    };
  });
  const pageGet = vi.spyOn(backend, "searchPageGet").mockImplementation(async (_queryId, page, _requestId, omittedIds) => {
    const hidden = new Set(omittedIds ?? []);
    const items = page === 1
      ? page1Items.filter((item) => item.id === anchorId || !hidden.has(item.id))
      : allPage2Items.filter((item) => item.id === anchorId || !hidden.has(item.id));
    return { ok: true, data: { page, totalPages: 3, items } };
  });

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

    // Navigate to Downloads so we can right-click the completed anchor gallery.
    const downloadsNav = container.querySelector<HTMLButtonElement>('button[data-tour="hitomi-nav-downloads"]')!;
    await act(async () => {
      downloadsNav.click();
      await flush();
    });
    for (let i = 0; i < 20 && !container.querySelector(`.gallery-card[data-gallery-id="${anchorId}"]`); i++) await flush();

    // Right-click the completed anchor card -> "인근 앨범 탐색 (#4239596 전후)"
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

    // Omissions sent to backend must include completed/excluded neighbors, NEVER the anchor!
    expect(nbSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ anchorId, scope: "selected_languages" }),
      [neighborExcludedId, neighborCompletedId],
    );

    // Completed anchor (#4239596) stays pinned & un-blinded, while completed (#4239593) & excluded (#4239584) neighbors stay hidden!
    const filteredCards = [...container.querySelectorAll<HTMLElement>(".gallery-grid > .gallery-card")];
    expect(filteredCards.map((card) => Number(card.dataset.galleryId))).toEqual([
      4_239_600,
      4_239_596,
    ]);

    const anchorCard = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${anchorId}"]`)!;
    expect(anchorCard).toHaveClass("is-neighborhood-anchor");
    expect(anchorCard).toHaveAttribute("data-neighborhood-anchor", "true");
    expect(anchorCard).not.toHaveClass("is-selected");
    expect(anchorCard).not.toHaveAttribute("data-processing-muted");
    expect(anchorCard.querySelector(".neighborhood-anchor-badge")).toHaveTextContent("기준");

    // Visibility checkboxes are available inside the neighborhood context strip.
    const findVisibilityCheckbox = (labelText: string) =>
      [...container.querySelectorAll<HTMLLabelElement>(".neighborhood-context-strip .explore-visibility label")]
        .find((label) => label.textContent?.includes(labelText))
        ?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    const completedCheckbox = findVisibilityCheckbox("다운로드 완료")!;
    const excludedCheckbox = findVisibilityCheckbox("제외됨")!;
    expect(completedCheckbox).toBeDefined();
    expect(excludedCheckbox).toBeDefined();
    expect(completedCheckbox.checked).toBe(false);
    expect(excludedCheckbox.checked).toBe(false);

    // Toggling "다운로드 완료" ON re-queries and reveals the completed neighbor (#4239593) while keeping excluded (#4239584) hidden.
    await act(async () => {
      completedCheckbox.click();
      await flush();
    });
    expect(nbSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ anchorId, scope: "selected_languages" }),
      [neighborExcludedId],
    );
    expect([...container.querySelectorAll<HTMLElement>(".gallery-grid > .gallery-card")].map((card) => Number(card.dataset.galleryId))).toEqual([
      4_239_600,
      4_239_596,
      4_239_593,
    ]);

    // Toggling "제외됨" ON reveals the excluded neighbor (#4239584) WITH its normal blind overlay, while anchor stays un-blinded.
    await act(async () => {
      excludedCheckbox.click();
      await flush();
    });
    expect([...container.querySelectorAll<HTMLElement>(".gallery-grid > .gallery-card")].map((card) => Number(card.dataset.galleryId))).toEqual([
      4_239_600,
      4_239_596,
      4_239_593,
      4_239_584,
    ]);
    const excludedCard = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${neighborExcludedId}"]`)!;
    expect(excludedCard).toHaveClass("is-exploration-blind");
    const refreshedAnchor = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${anchorId}"]`)!;
    expect(refreshedAnchor).not.toHaveClass("is-exploration-blind");
    expect(refreshedAnchor).toHaveClass("is-neighborhood-anchor");

    // Selecting a neighbor card leaves the anchor highlight intact.
    const siblingCard = container.querySelector<HTMLElement>(`.gallery-card[data-gallery-id="${neighborNewerId}"]`)!;
    await act(async () => siblingCard.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(siblingCard).toHaveClass("is-selected");
    expect(refreshedAnchor).toHaveClass("is-neighborhood-anchor");
    expect(refreshedAnchor).not.toHaveClass("is-selected");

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
