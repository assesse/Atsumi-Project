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

it("applies gallery ID ranges from both the header popover and card context menu", async () => {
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

  const ids = [galleryId(1_500_000), galleryId(2_200_000), galleryId(3_400_000)];
  const summaries: GallerySummary[] = ids.map((id, index) => ({
    id,
    title: `Range Fixture ${index + 1}`,
    artist: mockGalleries[index]!.artist,
    pages: 8,
    language: "korean",
    tags: [],
    series: [],
    characters: [],
    publishedRank: 20261130 - index,
    popularity: 0,
    thumbnailWidth: 200,
    thumbnailHeight: 300,
  }));

  const submit = vi.spyOn(backend, "searchSubmit").mockResolvedValue({
    ok: true,
    data: { queryId: "id-range-fixture", firstPage: { page: 1, totalPages: 1, items: summaries } },
  });
  const boundsSpy = vi.spyOn(backend, "searchIdBounds").mockResolvedValue({
    ok: true,
    data: { minId: 8_035, maxId: 4_367_066 },
  });
  vi.spyOn(backend, "downloadEntriesList").mockImplementation(async (req) => ({
    ok: true,
    data: { page: req.page, totalItems: 0, entries: [] },
  }));
  vi.spyOn(backend, "explorationExclusionsList").mockResolvedValue({ ok: true, data: [] });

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

    // 0. Verify range control sits inside .search-box immediately to the left of .search-sort-control.
    const searchBox = container.querySelector<HTMLElement>("form.search-box")!;
    const rangeAnchor = searchBox.querySelector<HTMLElement>(".id-range-anchor")!;
    const sortControl = searchBox.querySelector<HTMLElement>(".search-sort-control")!;
    expect(rangeAnchor).not.toBeNull();
    expect(rangeAnchor.nextElementSibling).toBe(sortControl);

    // 1. Open popover -> fetches live bounds -> apply recent 500k preset -> submits open-ended token.
    await act(async () => {
      container.querySelector<HTMLButtonElement>("button.id-range-button")!.click();
      await flush();
    });
    expect(boundsSpy).toHaveBeenCalledWith(["korean"]);
    expect(container.querySelector(".id-range-live-bounds")).toHaveTextContent("#8035 ~ #4367066");
    const preset = [...container.querySelectorAll<HTMLButtonElement>(".id-range-preset")]
      .find((button) => button.textContent === "최근 50만")!;
    await act(async () => {
      preset.click();
      await flush();
    });
    expect(submit.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ text: "id:3867066.." }),
    );
    expect(container.querySelector(".id-range-summary")).toHaveTextContent("#386.7만~최신");

    // 2. Right-click card #1,500,000 -> "이 번호 이후만 검색" -> right-click #3,400,000 -> "이 번호 이전만 검색".
    const card0 = container.querySelector<HTMLElement>('.gallery-card[data-gallery-id="1500000"]')!;
    await act(async () => {
      card0.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await flush();
    });
    const minMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes("이 번호 이후만 검색"))!;
    expect(minMenuItem).toBeDefined();
    await act(async () => {
      minMenuItem.click();
      await flush();
    });
    expect(submit.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ text: "id:1500000.." }),
    );

    const card2 = container.querySelector<HTMLElement>('.gallery-card[data-gallery-id="3400000"]')!;
    await act(async () => {
      card2.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      await flush();
    });
    const maxMenuItem = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes("이 번호 이전만 검색"))!;
    expect(maxMenuItem).toBeDefined();
    await act(async () => {
      maxMenuItem.click();
      await flush();
    });
    expect(submit.mock.lastCall?.[0]).toEqual(
      expect.objectContaining({ text: "id:1500000..3400000" }),
    );
    expect(container.querySelector(".id-range-summary")).toHaveTextContent("#150만~#340만");
  } finally {
    await act(async () => root.unmount());
    client.dispose();
    container.remove();
  }
}, 20000);
