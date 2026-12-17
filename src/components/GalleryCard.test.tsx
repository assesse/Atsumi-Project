import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadChangedEvent, InternalArtifactScanProgress } from "../api/contracts";
import type { Gallery, GalleryId } from "../core/types";
import { mockGalleries } from "../data/mockGalleries";
import { applyDownloadChanged } from "../state/downloadProjection";
import { browserFixtureThumbnailAdapter, ThumbnailClient } from "../thumbnail";
import { GalleryCard, compactFavoriteTagValues } from "./GalleryCard";
import { fitTagChips, sortGalleryTags, splitGalleryTitle } from "./galleryCardLayout";
import cardStyles from "../styles.css?raw";
import processingStyles from "./GalleryProcessingBadge.css?raw";

const defaultThumbnailClient = new ThumbnailClient(browserFixtureThumbnailAdapter);

const callbacks = {
  thumbnailClient: defaultThumbnailClient,
  onSelect: vi.fn(),
  onOpenDetail: vi.fn(),
  onOpenArtifact: vi.fn(),
  onOpenReview: vi.fn(),
  onOpenInternalReview: vi.fn(),
  onStatusDetail: vi.fn(),
  onMetadataSearch: vi.fn(),
  onMetadataFavorite: vi.fn(),
};

describe("GalleryCard event projection", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["explore", "detail"], ["auto-find", "detail"], ["downloads", "detail"],
    ["explore", "compact"], ["auto-find", "compact"], ["downloads", "compact"],
  ] as const)("never checks a single card in %s/%s, including the first click of a double click", async (view, displayMode) => {
    const host = document.createElement("div"), root = createRoot(host);
    const gallery = { ...mockGalleries[0]!, download: undefined };
    const render = (selected: boolean, selectionContext: boolean) => root.render(<GalleryCard gallery={gallery} view={view} displayMode={displayMode}
      selected={selected} selectionContext={selectionContext} favoriteMetadata={new Set()} {...callbacks} />);
    try {
      await act(async () => render(false, false));
      await act(async () => host.querySelector("article")!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
      expect(callbacks.onSelect).toHaveBeenCalledOnce();
      await act(async () => render(true, false));
      expect(host.querySelector(".card-select-toggle")).toBeNull();
      await act(async () => host.querySelector("article")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
      expect(callbacks.onOpenDetail).toHaveBeenCalledOnce();
      expect(host.querySelector(".card-select-toggle")).toBeNull();
      await act(async () => render(true, true));
      expect(host.querySelector(".card-select-toggle")).toHaveAttribute("aria-pressed", "true");
      await act(async () => render(true, false));
      expect(host.querySelector(".card-select-toggle")).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });

  it.each(["detail", "compact"] as const)("shows favorite collaborators first with independent actions in %s cards", async (displayMode) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!, artist: "primary artist",
      artists: ["primary artist", "favorite artist", "third artist", "fourth artist"],
    };
    try {
      await act(async () => root.render(
        <GalleryCard gallery={gallery} view="auto-find" displayMode={displayMode}
          selected={false} selectionContext={false} favoriteMetadata={new Set(["artist:favorite_artist"])} {...callbacks} />,
      ));
      const first = container.querySelector<HTMLButtonElement>(".gallery-artists > .gallery-artists-name")!;
      expect(first).toHaveTextContent("★favorite artist");
      expect(first).toHaveClass("favorite");
      await act(async () => first.click());
      expect(callbacks.onMetadataSearch).toHaveBeenCalledWith("artist:favorite artist");

      const more = container.querySelector<HTMLButtonElement>(".gallery-artists-more")!;
      await act(async () => more.click());
      const popover = document.body.querySelector<HTMLElement>(".gallery-artists-popover")!;
      expect(popover).toHaveTextContent("참여 작가 4명");
      expect(container.contains(popover)).toBe(false);
      const toggle = popover.querySelector<HTMLButtonElement>("button[aria-label='third artist 즐겨찾기 등록']")!;
      await act(async () => toggle.click());
      expect(callbacks.onMetadataFavorite).toHaveBeenCalledWith("artist:third artist");
      expect(callbacks.onSelect).not.toHaveBeenCalled();
      expect(callbacks.onOpenDetail).not.toHaveBeenCalled();
      expect(gallery.artist).toBe("primary artist");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
    expect(document.body.querySelector(".gallery-artists-popover")).toBeNull();
  });

  it("keeps Shift artist overflow clicks as range selection and never opens excluded artist popovers", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = { ...mockGalleries[0]!, artists: ["first", "second", "third"] };
    const render = (excluded: boolean) => root.render(
      <GalleryCard gallery={gallery} view="explore" displayMode="compact"
        explorationExcluded={excluded} selected={false} selectionContext={false}
        favoriteMetadata={new Set()} {...callbacks} />,
    );
    try {
      await act(async () => render(false));
      const more = container.querySelector<HTMLButtonElement>(".gallery-artists-more")!;
      await act(async () => more.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
      expect(callbacks.onSelect).toHaveBeenCalledWith(gallery.id, expect.objectContaining({ shiftKey: true }));
      expect(document.body.querySelector(".gallery-artists-popover")).toBeNull();
      expect(callbacks.onMetadataSearch).not.toHaveBeenCalled();
      await act(async () => render(true));
      expect(more).toBeDisabled();
      await act(async () => more.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
      expect(document.body.querySelector(".gallery-artists-popover")).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("does not paint the visible artist chip from a different Auto Find favorite match", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      artist: "chisunosuke",
      favorite: true,
    };
    const render = (favoriteMetadata: ReadonlySet<string>) => root.render(
      <GalleryCard
        gallery={gallery}
        view="auto-find"
        selected={false}
        selectionContext={false}
        favoriteMetadata={favoriteMetadata}
        {...callbacks}
      />,
    );

    try {
      await act(async () => render(new Set(["artist:horieros"])));
      expect(container.querySelector(".gallery-card")).toHaveClass("is-favorite");
      expect(container.querySelector(".card-byline .byline.artist")).not.toHaveClass("favorite");

      await act(async () => render(new Set(["artist:horieros", "artist:chisunosuke"])));
      expect(container.querySelector(".card-byline .byline.artist")).toHaveClass("favorite");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps the English tag label while exposing the shared Korean tooltip", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = { ...mockGalleries[0]!, tags: ["female:mind_control"] };
    try {
      await act(async () => root.render(
        <GalleryCard gallery={gallery} view="explore" selected={false} selectionContext={false} favoriteMetadata={new Set()} {...callbacks} />,
      ));
      const tag = container.querySelector<HTMLButtonElement>(".tag")!;
      expect(tag).toHaveTextContent("mind control");
      expect(tag).toHaveAttribute("data-tag-tooltip-language", "ko");
      await act(async () => tag.focus());
      expect(document.body.querySelector("[role='tooltip']")).toHaveTextContent("정신조종");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders a preview-first compact card without the ordinary tag and metadata DOM", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      tags: ["female:glasses", "female:long_hair", "full_color", "mystery"],
      download: { entryId: "compact-complete", state: "completed", progress: 100 },
    };
    try {
      await act(async () => root.render(
        <GalleryCard
          gallery={gallery}
          view="downloads"
          displayMode="compact"
          selected={false}
          selectionContext={false}
          favoriteMetadata={new Set()}
          {...callbacks}
        />,
      ));
      const card = container.querySelector<HTMLElement>(".gallery-card");
      expect(card).toHaveClass("is-compact");
      expect(card).toHaveAttribute("data-display-mode", "compact");
      expect(container.querySelector(".card-content")).toBeNull();
      expect(container.querySelector(".tag-list")).toBeNull();
      expect(container.querySelector(".compact-favorite-tags")).toBeNull();
      expect(container.querySelector(".compact-favorite-count-badge")).toBeNull();
      expect(container.querySelector(".compact-favorite-reveal")).toBeNull();
      expect(container.querySelector(".compact-card-summary")).toHaveTextContent(splitGalleryTitle(gallery.title, gallery.subtitle).primary);
      expect(container.querySelector(".compact-card-summary")).toHaveTextContent(gallery.artist);
      expect(container.querySelector(".compact-card-summary")).toHaveTextContent(`${gallery.pages}p · #${gallery.id}`);
      expect(container.querySelector(".compact-card-summary")).not.toHaveTextContent("완료");
      expect(container.querySelectorAll('.gallery-processing-badge')).toHaveLength(1);
      expect(container.querySelector('.gallery-processing-badge')).toHaveAccessibleName(expect.stringContaining("완료"));

      await act(async () => card?.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
      expect(callbacks.onSelect).toHaveBeenCalledWith(gallery.id, { ctrlKey: true, shiftKey: false });
      await act(async () => card?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
      expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([false, true])("protects compact selections until movement after the reveal (motion reduced: %s)", async reduced => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const gallery = { ...mockGalleries[0]!, tags: ["female:a"] };
    try {
      await act(async () => root.render(<GalleryCard gallery={gallery} view="explore" displayMode="compact"
        selected={false} selectionContext favoriteMetadata={new Set(gallery.tags)} {...callbacks} />));
      const card = container.querySelector<HTMLElement>(".gallery-card")!;
      const panel = card.querySelector<HTMLElement>(".compact-favorite-reveal")!;
      const tag = panel.querySelector<HTMLButtonElement>("button")!;
      let animating = !reduced;
      Object.defineProperty(panel, "getAnimations", { value: () => animating ? [{ playState: "running" }] : [] });
      const move = (type: string, clientX: number, buttons = 0) =>
        card.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX, buttons }));
      const click = (ctrlKey = false, shiftKey = false) =>
        tag.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ctrlKey, shiftKey }));
      move("pointerover", reduced ? 50 : 20);
      if (!reduced) move("pointermove", 50);
      click(true);
      expect(callbacks.onSelect).toHaveBeenCalledWith(gallery.id, { ctrlKey: true, shiftKey: false });
      animating = false;
      move("pointermove", 51);
      click();
      expect(callbacks.onSelect).toHaveBeenCalledTimes(2);
      expect(callbacks.onMetadataSearch).not.toHaveBeenCalled();
      move("pointermove", 68, 1);
      expect(panel).not.toHaveAttribute("data-pointer-ready");
      move("pointermove", 72);
      expect(panel).toHaveAttribute("data-pointer-ready", "true");
      click(true);
      expect(callbacks.onMetadataSearch).toHaveBeenCalledWith("female:a", { background: true });
      click(false, true);
      expect(callbacks.onSelect).toHaveBeenCalledTimes(3);
      move("pointerout", 90);
      expect(panel).not.toHaveAttribute("data-pointer-ready");
      tag.click();
      expect(callbacks.onMetadataSearch).toHaveBeenCalledTimes(2);
    } finally { await act(async () => root.unmount()); }
  });

  it("summarizes every favorite tag by count and exposes the larger compact hover panel", async () => {
    const tags = ["female:a", "female:b", "male:c", "neutral_d", "neutral_e"];
    const favorites = new Set(tags.slice(0, 4));
    expect(compactFavoriteTagValues(tags, favorites)).toEqual(tags.slice(0, 4));
    expect(compactFavoriteTagValues(tags, favorites, 3)).toEqual(tags.slice(0, 3));

    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <GalleryCard
          gallery={{ ...mockGalleries[0]!, tags }}
          view="explore"
          displayMode="compact"
          selected={false}
          selectionContext={false}
          favoriteMetadata={favorites}
          {...callbacks}
        />,
      ));
      const card = container.querySelector<HTMLElement>(".gallery-card")!;
      expect(card).toHaveClass("has-compact-favorites");
      expect(container.querySelector(".compact-favorite-count-badge")).toHaveAccessibleName("즐겨찾기 태그 4개");
      expect(container.querySelector(".compact-favorite-count-badge")).toHaveTextContent("★4");
      expect(container.querySelector(".compact-favorite-reveal")).toHaveAccessibleName(
        "즐겨찾기 태그 4개: female:a, female:b, male:c, neutral_d",
      );
      const rendered = [...container.querySelectorAll<HTMLButtonElement>(".compact-favorite-tags .tag")];
      expect(rendered).toHaveLength(4);
      expect(rendered.map((tag) => tag.getAttribute("aria-label"))).toEqual([
        expect.stringContaining("a, Female 태그, 즐겨찾기"),
        expect.stringContaining("b, Female 태그, 즐겨찾기"),
        expect.stringContaining("c, Male 태그, 즐겨찾기"),
        expect.stringContaining("neutral d, 중립 태그, 즐겨찾기"),
      ]);

      await act(async () => rendered[0]!.click());
      expect(callbacks.onMetadataSearch).toHaveBeenCalledWith("female:a");
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps favorite tags in the ordinary metadata layout for detail cards", async () => {
    const favoriteTag = "female:glasses";
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <GalleryCard
          gallery={{ ...mockGalleries[0]!, tags: [favoriteTag, "male:suit"] }}
          view="explore"
          displayMode="detail"
          selected={false}
          selectionContext={false}
          favoriteMetadata={new Set([favoriteTag])}
          {...callbacks}
        />,
      ));
      expect(container.querySelector(".compact-favorite-count-badge")).toBeNull();
      expect(container.querySelector(".compact-favorite-reveal")).toBeNull();
      expect(container.querySelector(".tag-list .tag.favorite")).toHaveAccessibleName(
        expect.stringContaining("glasses, Female 태그, 즐겨찾기"),
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("keeps compact review controls above the expanded favorite tags", async () => {
    const control = processingStyles.match(/\.gallery-processing-badge\.is-overlay\s*\{([^}]+)/)![1]!;
    const reveal = cardStyles.match(/\.compact-favorite-reveal\s*\{([^}]+)/)![1]!;
    const layer = (rule: string) => Number(rule.match(/z-index:\s*(\d+)/)![1]);
    expect(layer(control)).toBeGreaterThan(layer(reveal));
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      const gallery = { ...mockGalleries[0]!, tags: ["female:glasses"], download: { entryId: "compact-review", state: "review_required" as const, progress: 100, reviewKind: "gallery_duplicate" as const, reviewId: "review" } };
      await act(async () => root.render(<GalleryCard gallery={gallery} view="downloads" displayMode="compact" selected={false} selectionContext={false} favoriteMetadata={new Set(["female:glasses"])} {...callbacks} />));
      expect(container.querySelector(".compact-favorite-reveal")).not.toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>(".gallery-processing-badge")!.click());
      expect(callbacks.onOpenReview).toHaveBeenCalledWith(gallery.id);
    } finally { await act(async () => root.unmount()); }
  });

  it("blinds a quarantined Explore result and blocks ordinary actions but leaves the menu surface focusable", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "quarantined-explore-entry", state: "quarantined", progress: 100 },
    };
    try {
      await act(async () => root.render(
        <GalleryCard
          gallery={gallery}
          view="explore"
          selected={false}
          selectionContext={false}
          favoriteMetadata={new Set()}
          {...callbacks}
        />,
      ));
      const article = container.querySelector<HTMLElement>("article")!;
      expect(article).toHaveClass("is-quarantined-blind");
      expect(article).not.toHaveAttribute("aria-disabled");
      expect(article).toHaveAttribute("tabindex", "0");
      expect(article).toHaveAccessibleName(expect.stringContaining("격리된 앨범, 호버 미리보기·우클릭 관리"));
      expect(container.querySelector(".quarantined-blind-overlay")).toHaveTextContent("격리된 앨범");

      await act(async () => {
        article.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
        article.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
        article.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
        article.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        article.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
        container.querySelector<HTMLButtonElement>(".tag")?.click();
      });

      expect(callbacks.onSelect).not.toHaveBeenCalled();
      expect(callbacks.onOpenDetail).not.toHaveBeenCalled();
      expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();
      expect(callbacks.onOpenReview).not.toHaveBeenCalled();
      expect(callbacks.onMetadataSearch).not.toHaveBeenCalled();
      expect(callbacks.onMetadataFavorite).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("blinds a duplicate-removed Explore result even without a quarantined artifact", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "removed-staging-entry", state: "failed", progress: 100 },
    };
    try {
      await act(async () => root.render(
        <GalleryCard
          gallery={gallery}
          view="explore"
          explorationExcluded
          selected={false}
          selectionContext={false}
          favoriteMetadata={new Set()}
          {...callbacks}
        />,
      ));
      const article = container.querySelector<HTMLElement>("article")!;
      expect(article).toHaveClass("is-exploration-blind");
      expect(article).not.toHaveAttribute("aria-disabled");
      expect(article).toHaveAccessibleName(expect.stringContaining("중복 판정으로 제외, 호버 미리보기·우클릭 관리"));
      expect(container.querySelector(".quarantined-blind-overlay")).toHaveTextContent("중복 판정으로 제외");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("does not render an untouched memoized card for a target-only download event", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let untouchedTitleReads = 0;
    const target = mockGalleries[0]!;
    const untouched = new Proxy(mockGalleries[1]!, {
      get(gallery, property, receiver) {
        if (property === "title") untouchedTitleReads += 1;
        return Reflect.get(gallery, property, receiver);
      },
    });
    let galleries: ReadonlyMap<GalleryId, Gallery> = new Map([
      [target.id, target],
      [untouched.id, untouched],
    ]);
    const favorites = new Set<string>();
    const render = () => (
      <div>
        {[...galleries.values()].map((gallery) => (
          <GalleryCard
            key={gallery.id}
            gallery={gallery}
            view="downloads"
            selected={false}
            selectionContext={false}
            favoriteMetadata={favorites}
            {...callbacks}
          />
        ))}
      </div>
    );

    await act(async () => root.render(render()));
    untouchedTitleReads = 0;
    const event: DownloadChangedEvent = {
      entryId: "entry-target",
      galleryId: target.id,
      revision: 1,
      state: "downloading",
      progress: 37,
    };
    galleries = applyDownloadChanged(galleries, event).galleries;
    await act(async () => root.render(render()));

    expect(untouchedTitleReads).toBe(0);
    await act(async () => root.unmount());
    container.remove();
  });

  it.each(["explore", "auto-find"] as const)("opens detail from a double click in %s", async (view) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view={view}
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    const article = container.querySelector("article");
    await act(async () => {
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      article?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });

    expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);
    expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it("opens detail from a Downloads double click too", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[1]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    const article = container.querySelector("article");
    await act(async () => {
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      article?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });

    expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);
    expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it("uses a roving tab stop and toggles the focused card without replacing a multi-selection", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={true}
        selectionContext={true}
        favoriteMetadata={new Set()}
        keyboardFocusable={false}
        {...callbacks}
      />,
    ));
    const article = container.querySelector<HTMLElement>("article")!;
    expect(article).toHaveAttribute("tabindex", "-1");

    await act(async () => article.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })));
    expect(callbacks.onSelect).toHaveBeenCalledWith(gallery.id, { ctrlKey: true, shiftKey: false });

    await act(async () => root.unmount());
    container.remove();
  });

  it.each([
    ["explore", "onOpenDetail"],
    ["downloads", "onOpenArtifact"],
  ] as const)("opens the focused card with Enter in %s", async (view, callbackName) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view={view}
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    const article = container.querySelector<HTMLElement>("article")!;
    await act(async () => article.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(callbacks[callbackName]).toHaveBeenCalledWith(gallery.id);

    await act(async () => root.unmount());
    container.remove();
  });

  it("opens a completed Downloads folder with Enter when the folder action is available", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const openFolder = vi.fn();
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "keyboard-folder-entry", state: "completed", progress: 100 },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        onOpenDownloadFolder={openFolder}
        {...callbacks}
      />,
    ));
    const article = container.querySelector<HTMLElement>("article")!;
    await act(async () => article.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(openFolder).toHaveBeenCalledWith("keyboard-folder-entry");
    expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    container.remove();
  });

  it("marks duplicate counts and opens Review only from the warning or Downloads context action", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "entry-completed-duplicate", state: "completed", progress: 100 },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        duplicateCandidateCount={2}
        {...callbacks}
      />,
    ));
    const article = container.querySelector<HTMLElement>("article");
    const warning = container.querySelector<HTMLButtonElement>('.gallery-processing-badge[data-processing-state="duplicate"]');
    expect(warning?.textContent).toBe("");
    expect(warning).toHaveAccessibleName(expect.stringContaining("중복 후보 2개"));

    await act(async () => warning?.click());
    expect(callbacks.onOpenReview).toHaveBeenCalledWith(gallery.id);

    callbacks.onOpenReview.mockClear();
    await act(async () => article?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(callbacks.onOpenReview).not.toHaveBeenCalled();
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "중복 판본 검토")!.click());
    expect(callbacks.onOpenReview).toHaveBeenCalledWith(gallery.id);

    callbacks.onOpenReview.mockClear();
    callbacks.onOpenArtifact.mockClear();
    await act(async () => {
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      article?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });
    expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);
    expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();
    expect(callbacks.onOpenReview).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    container.remove();
  });

  it("prioritizes a typed download-overlap review over the global duplicate count", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: {
        entryId: "entry-overlap-review",
        state: "review_required",
        progress: 100,
        reviewKind: "gallery_duplicate",
        reviewId: "overlap-review-1",
      },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        duplicateCandidateCount={3}
        {...callbacks}
      />,
    ));

    const article = container.querySelector<HTMLElement>("article");
    const warning = container.querySelector<HTMLButtonElement>('.gallery-processing-badge[data-processing-state="duplicate"]');
    expect(warning).not.toBeNull();
    expect(warning).not.toHaveClass("has-duplicate-count");
    expect(warning).toHaveAccessibleName(expect.stringContaining("다운로드 판본 중복"));
    expect(warning).not.toHaveTextContent("3");

    await act(async () => warning?.click());
    expect(callbacks.onOpenReview).toHaveBeenCalledWith(gallery.id);

    callbacks.onOpenReview.mockClear();
    await act(async () => article?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    expect(callbacks.onOpenReview).not.toHaveBeenCalled();
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === "중복 판본 검토")!.click());
    expect(callbacks.onOpenReview).toHaveBeenCalledWith(gallery.id);

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps metadata search available for a singly selected card and reserves selection for modifiers", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".card-byline .byline")?.click();
    });

    expect(callbacks.onMetadataSearch).toHaveBeenCalledWith(`artist:${gallery.artist}`);
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".card-byline .byline")?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    expect(callbacks.onMetadataSearch).toHaveBeenLastCalledWith(`artist:${gallery.artist}`, { background: true });
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".card-byline .byline")?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true }));
    });
    expect(callbacks.onSelect).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps double-click opening available for a singly selected card", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;
    const render = (view: "explore" | "downloads", selectionContext = false) => root.render(
      <GalleryCard
        gallery={gallery}
        view={view}
        selected
        selectionContext={selectionContext}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    );

    await act(async () => render("explore", true));
    await act(async () => render("explore"));
    await act(async () => container.querySelector<HTMLElement>("article")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
    expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);

    callbacks.onOpenDetail.mockClear();
    await act(async () => render("downloads"));
    await act(async () => container.querySelector<HTMLElement>("article")?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 })));
    expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);
    expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps the normal metadata action when there is no selection context", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".card-byline .byline")?.click();
    });

    expect(callbacks.onMetadataSearch).toHaveBeenCalledWith(`artist:${gallery.artist}`);
    expect(callbacks.onSelect).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it("does not render the removed cover selection and detail buttons", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <GalleryCard
        gallery={mockGalleries[0]!}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    expect(container.querySelector(".card-selection-toggle")).toBeNull();
    expect(container.querySelector(".card-detail-open")).toBeNull();
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders the horizontal density hierarchy without date or score metadata", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = { ...mockGalleries[0]!, subtitle: "" };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const article = container.querySelector("article");
    const cover = article?.querySelector(":scope > .cover");
    const content = article?.querySelector(":scope > .card-content");
    const footer = content?.querySelector(".meta-bottom");

    expect(cover).not.toBeNull();
    expect(content).not.toBeNull();
    expect(cover?.nextElementSibling).toBe(content);
    expect(article?.querySelector(".meta-column")).toBeNull();
    expect(article?.querySelector(".score")).toBeNull();
    expect(article?.querySelector(".title-sub")).toBeNull();
    expect(footer).toHaveTextContent(`${gallery.pages}p`);
    expect(footer).toHaveTextContent(`#${gallery.id}`);
    expect(article).not.toHaveTextContent(gallery.publishedAt.slice(2));
    expect(article).not.toHaveTextContent(String(gallery.score));
    expect(article).toHaveAccessibleName(expect.not.stringContaining(", ,"));
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows an internal duplicate result marker at the left of a completed Downloads footer", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "verified-entry", state: "completed", progress: 100 },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        internalDuplicateResultCount={5}
        {...callbacks}
      />,
    ));

    const footer = container.querySelector(".meta-bottom");
    const marker = footer?.querySelector<HTMLButtonElement>(".internal-result-badge");
    expect(footer?.firstElementChild).toBe(marker);
    expect(marker).toHaveTextContent("내부 검토 5");
    expect(marker).toHaveAccessibleName(`${gallery.title}, 내부 중복 검토 결과 5개 열기`);
    expect(footer).toHaveTextContent(`${gallery.pages}p`);
    expect(footer).toHaveTextContent(`#${gallery.id}`);

    await act(async () => marker?.click());
    expect(callbacks.onOpenInternalReview).toHaveBeenCalledWith("verified-entry");
    expect(callbacks.onOpenArtifact).not.toHaveBeenCalled();
    expect(callbacks.onOpenDetail).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    container.remove();
  });

  it("does not show the internal result marker outside completed Downloads results", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "verified-entry", state: "completed", progress: 100 },
    };
    const render = (view: "explore" | "downloads", count: number, state: NonNullable<Gallery["download"]>["state"] = "completed") => root.render(
      <GalleryCard
        gallery={{ ...gallery, download: { ...gallery.download!, state } }}
        view={view}
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        internalDuplicateResultCount={count}
        {...callbacks}
      />,
    );

    await act(async () => render("explore", 5));
    expect(container.querySelector(".internal-result-badge")).toBeNull();
    await act(async () => render("downloads", 0));
    expect(container.querySelector(".internal-result-badge")).toBeNull();
    await act(async () => render("downloads", 5, "downloading"));
    expect(container.querySelector(".internal-result-badge")).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });

  it("reserves measured +N space without returning to a fixed tag count", () => {
    const overflow = [
      { width: 25, height: 24 },
      { width: 32, height: 24 },
      { width: 39, height: 24 },
    ];
    expect(fitTagChips(
      Array.from({ length: 3 }, () => ({ width: 40, height: 24 })),
      overflow,
      140,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 3, hiddenCount: 0, showOverflow: false });
    expect(fitTagChips(
      Array.from({ length: 4 }, () => ({ width: 45, height: 24 })),
      overflow,
      190,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 3, hiddenCount: 1, showOverflow: true });
    expect(fitTagChips(
      Array.from({ length: 4 }, () => ({ width: 50, height: 24 })),
      overflow,
      180,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 2, hiddenCount: 2, showOverflow: true });
    expect(fitTagChips(
      Array.from({ length: 10 }, () => ({ width: 30, height: 24 })),
      overflow,
      70,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 1, hiddenCount: 9, showOverflow: true });
    expect(fitTagChips(
      Array.from({ length: 11 }, () => ({ width: 30, height: 24 })),
      overflow,
      70,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 1, hiddenCount: 10, showOverflow: true });
    expect(fitTagChips(
      Array.from({ length: 101 }, () => ({ width: 30, height: 24 })),
      overflow,
      70,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 0, hiddenCount: 101, showOverflow: true });
    expect(fitTagChips([], overflow, 100, 24, 6, 4))
      .toEqual({ visibleCount: 0, hiddenCount: 0, showOverflow: false });
    expect(fitTagChips(
      [{ width: 80, height: 30 }],
      [{ width: 25, height: 24 }],
      60,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 0, hiddenCount: 1, showOverflow: true });
    expect(fitTagChips(
      [{ width: 80, height: 30 }],
      [{ width: 25, height: 30 }],
      60,
      24,
      6,
      4,
    )).toEqual({ visibleCount: 0, hiddenCount: 1, showOverflow: false });
  });

  it("sorts display tags by favorite then Female, Male and neutral without mutating input", () => {
    const input = ["neutral-1", "male:a", "female:a", "female:b", "male:b", "neutral-2"];
    const original = [...input];
    const sorted = sortGalleryTags(input, new Set(["female:b", "male:a", "neutral-2"]));
    expect(sorted.map((tag) => tag.value)).toEqual([
      "female:b",
      "male:a",
      "neutral-2",
      "female:a",
      "male:b",
      "neutral-1",
    ]);
    expect(input).toEqual(original);
  });

  it("prioritizes Korean in listing titles without discarding the original or other translations", () => {
    expect(splitGalleryTitle("Archive of Rain | 비 내리는 도시의 기록")).toEqual({
      primary: "비 내리는 도시의 기록",
      secondary: "Archive of Rain",
    });
    expect(splitGalleryTitle("Archive of Rain | Pipe subtitle", "Explicit subtitle")).toEqual({
      primary: "Archive of Rain",
      secondary: "Pipe subtitle · Explicit subtitle",
    });
    expect(splitGalleryTitle("Archive of Rain", "Archive of Rain")).toEqual({
      primary: "Archive of Rain",
      secondary: "",
    });
    expect(splitGalleryTitle("Archive of Rain | 한국어 | English", "English")).toEqual({
      primary: "한국어",
      secondary: "Archive of Rain · English",
    });
    expect(splitGalleryTitle("  한국어 | Original | 한국어 ", "Original")).toEqual({ primary: "한국어", secondary: "Original" });
    expect(splitGalleryTitle("Original ｜ 日本語 ｜ 한글 제목")).toEqual({ primary: "한글 제목", secondary: "Original · 日本語" });
    expect(splitGalleryTitle("Original", "한글 부제")).toEqual({ primary: "한글 부제", secondary: "Original" });
    expect(splitGalleryTitle(" | 한글 제목 | ")).toEqual({ primary: "한글 제목", secondary: "" });
    expect(splitGalleryTitle("A title without translations")).toEqual({ primary: "A title without translations", secondary: "" });
    expect(splitGalleryTitle("   ")).toEqual({ primary: "", secondary: "" });
  });

  it.each(["detail", "compact"] as const)("shows the Korean title first in %s cards, retaining the full title tooltip", async (displayMode) => {
    const container = document.createElement("div"), root = createRoot(container);
    const gallery = { ...mockGalleries[0]!, title: "Original title | 먼저 보여줄 한글 제목", subtitle: "" };
    try {
      await act(async () => root.render(<GalleryCard gallery={gallery} view="explore" displayMode={displayMode} selected={false} selectionContext={false} favoriteMetadata={new Set()} {...callbacks} />));
      const title = container.querySelector(displayMode === "compact" ? ".compact-card-summary strong" : ".card-title strong");
      expect(title).toHaveTextContent(/^먼저 보여줄 한글 제목$/);
      expect(title).toHaveAttribute("title", gallery.title);
      expect(gallery.title).toBe("Original title | 먼저 보여줄 한글 제목");
    } finally { await act(async () => root.unmount()); }
  });

  it("renders a non-color selection indicator while preserving selection in the card name", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected
        selectionContext
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const article = container.querySelector("article");
    const indicator = article?.querySelector(".card-select-toggle");
    expect(indicator).toHaveAttribute("aria-pressed", "true");
    expect(indicator).toHaveTextContent("✓");
    expect(article?.querySelectorAll(".card-select-toggle")).toHaveLength(1);
    expect(article?.querySelector(".selection-indicator")).toBeNull();
    expect(article).toHaveAccessibleName(expect.stringContaining("선택됨"));
    await act(async () => root.unmount());
    container.remove();
  });

  it("does not render a selection indicator for a singly selected card", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const article = container.querySelector("article");
    expect(article).toHaveAccessibleName(expect.stringContaining("선택됨"));
    expect(article?.querySelector(".selection-indicator")).toBeNull();
    expect(article?.querySelector(".card-select-toggle")).toBeNull();
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders a resolved thumbnail URL with intrinsic dimensions and accessible loading hints", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      thumbnailWidth: 720,
      thumbnailHeight: 1080,
    };
    const thumbnailClient = new ThumbnailClient({
      resolve: () => ({
        kind: "image",
        url: "https://images.example.test/gallery-4051038.jpg",
        width: 720,
        height: 1080,
      }),
    });

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        thumbnailPriority="visible"
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
        thumbnailClient={thumbnailClient}
      />,
    ));

    const cover = container.querySelector<HTMLElement>(".cover");
    const image = cover?.querySelector<HTMLImageElement>(".cover-image");

    expect(cover).toHaveClass("has-thumbnail-image");
    expect(cover).toHaveStyle({ aspectRatio: "720 / 1080" });
    expect(cover).toHaveAttribute("data-thumbnail-kind", "gallery-cover");
    expect(cover).toHaveAttribute("data-thumbnail-consumer", "explore");
    expect(cover).toHaveAttribute("data-thumbnail-priority", "visible");
    expect(image).toHaveAttribute("src", "https://images.example.test/gallery-4051038.jpg");
    expect(image).toHaveAttribute("width", "720");
    expect(image).toHaveAttribute("height", "1080");
    expect(image).toHaveAttribute("loading", "eager");
    expect(image).toHaveAttribute("decoding", "async");
    expect(image).toHaveAttribute("alt", `${gallery.title} 표지`);
    await act(async () => root.unmount());
    container.remove();
  });

  it.each(["pointer", "keyboard"] as const)("clears mouse focus after deselection while preserving keyboard navigation (%s)", async (input) => {
    const container = document.createElement("div"); document.body.append(container);
    const root = createRoot(container);
    const render = (selected: boolean) => root.render(<GalleryCard gallery={mockGalleries[0]!} view="explore" displayMode="compact" selected={selected} selectionContext={false} favoriteMetadata={new Set(mockGalleries[0]!.tags)} {...callbacks} />);
    try {
      await act(async () => render(true));
      const card = container.querySelector<HTMLElement>(".gallery-card")!;
      await act(async () => {
        card.dispatchEvent(new Event("pointerdown", { bubbles: true })); card.focus();
        if (input === "keyboard") card.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
      });
      expect(card.contains(document.activeElement)).toBe(true);
      await act(async () => render(false));
      expect(card.contains(document.activeElement)).toBe(input === "keyboard");
    } finally { await act(async () => root.unmount()); container.remove(); }
  });

  it("keeps an unusually tall cover from stretching its gallery row", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      thumbnailWidth: 400,
      thumbnailHeight: 1600,
    };
    const thumbnailClient = new ThumbnailClient({
      resolve: () => ({
        kind: "image",
        url: "https://images.example.test/very-tall-gallery.jpg",
        width: 400,
        height: 1600,
      }),
    });

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        thumbnailPriority="visible"
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
        thumbnailClient={thumbnailClient}
      />,
    ));

    const cover = container.querySelector<HTMLElement>(".cover");
    const image = cover?.querySelector<HTMLImageElement>(".cover-image");
    expect(cover).toHaveStyle({ aspectRatio: "400 / 600" });
    expect(cover).toHaveAttribute("data-thumbnail-intrinsic-height", "600");
    expect(cover).toHaveAttribute("data-thumbnail-crop", "bottom");
    expect(image).toHaveStyle({ objectFit: "cover", objectPosition: "center top" });

    await act(async () => root.unmount());
    thumbnailClient.dispose();
    container.remove();
  });

  it("keeps the sprite fallback square without treating an opaque thumbnail key as a URL", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      thumbnailKey: "opaque-thumbnail-key",
      thumbnailWidth: 720,
      thumbnailHeight: 1080,
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const cover = container.querySelector<HTMLElement>(".cover");
    const image = cover?.querySelector<HTMLImageElement>(".cover-image--sprite");
    expect(cover).toHaveClass("has-sprite-image");
    expect(cover).not.toHaveClass("has-thumbnail-image");
    expect(cover).toHaveStyle({ aspectRatio: "720 / 1080" });
    expect(image?.getAttribute("src")).not.toBe("opaque-thumbnail-key");
    expect(image).toHaveAttribute("width", "1536");
    expect(image).toHaveAttribute("height", "1024");
    expect(image).toHaveAttribute("alt", `${gallery.title} 표지`);
    await act(async () => root.unmount());
    container.remove();
  });

  it.each([
    [undefined, undefined],
    [720, undefined],
    [0, 1080],
    [Number.NaN, 1080],
  ])("uses a stable square thumbnail ratio for incomplete dimensions (%s × %s)", async (width, height) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      ...(width !== undefined ? { thumbnailWidth: width } : {}),
      ...(height !== undefined ? { thumbnailHeight: height } : {}),
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    expect(container.querySelector<HTMLElement>(".cover")).toHaveStyle({ aspectRatio: "1 / 1" });
    await act(async () => root.unmount());
    container.remove();
  });

  it("projects bottom-up download fill and progress onto the media pane", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[1]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const article = container.querySelector("article");
    const cover = article?.querySelector(":scope > .cover");
    const progress = cover?.querySelector<HTMLElement>(".progress-track");

    expect(article).toHaveClass("is-downloading");
    expect(article).toHaveStyle({ "--download-progress": "41%" });
    expect(cover?.querySelector(".processing-preview-wash")).not.toBeNull();
    expect(cover?.querySelector('.gallery-processing-badge [data-status-icon="downloading"]')).not.toBeNull();
    expect(progress).toHaveAttribute("aria-valuenow", "41");
    expect(progress?.querySelector("span")).toHaveStyle({ width: "41%" });
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows exact internal-scan stage progress beside existing Downloads status UI", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "entry-internal-progress", state: "completed", progress: 100 },
    };
    const internalDuplicateProgress: InternalArtifactScanProgress = {
      runId: "internal-run-progress",
      sequence: 7,
      entryId: "entry-internal-progress",
      galleryId: gallery.id,
      artifactIndex: 2,
      totalArtifacts: 4,
      processedPages: 208,
      totalPages: 208,
      comparedPairs: 10_764,
      totalPairs: 21_528,
      progressPercent: 78,
      stage: "comparing",
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        duplicateCandidateCount={2}
        internalDuplicateProgress={internalDuplicateProgress}
        {...callbacks}
      />,
    ));

    const article = container.querySelector<HTMLElement>("article");
    const internalProgress = container.querySelector<HTMLElement>(".internal-duplicate-card-progress");
    expect(article).toHaveClass("is-internal-scanning");
    expect(article).toHaveAccessibleName(expect.stringContaining("내부 중복 검사 78%"));
    expect(internalProgress).toHaveAttribute("role", "progressbar");
    expect(internalProgress).toHaveAccessibleName(`${gallery.title} 내부 중복 검사 · 비교 10764/21528`);
    expect(internalProgress).toHaveAttribute("aria-valuenow", "78");
    expect(internalProgress).toHaveTextContent("내부 검사 2/4");
    expect(internalProgress).toHaveTextContent("78%");
    expect(internalProgress).toHaveTextContent("비교 10764/21528");
    expect(internalProgress?.querySelector("i > b")).toHaveStyle({ width: "78%" });
    expect(container.querySelector(".cover .progress-track")).toHaveAttribute("aria-valuenow", "100");
    expect(container.querySelector('.gallery-processing-badge[data-processing-state="duplicate"]')).toHaveAccessibleName(expect.stringContaining("중복 후보 2개"));

    await act(async () => root.unmount());
    container.remove();
  });

  it("does not render the internal-scan progress row outside Downloads", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;
    const internalDuplicateProgress: InternalArtifactScanProgress = {
      runId: "internal-run-hidden",
      sequence: 1,
      entryId: "entry-hidden",
      galleryId: gallery.id,
      artifactIndex: 1,
      totalArtifacts: 1,
      processedPages: 3,
      totalPages: 24,
      comparedPairs: 0,
      totalPairs: 276,
      progressPercent: 12,
      stage: "hashing",
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        internalDuplicateProgress={internalDuplicateProgress}
        {...callbacks}
      />,
    ));

    expect(container.querySelector(".internal-duplicate-card-progress")).toBeNull();
    await act(async () => root.unmount());
    container.remove();
  });

  it.each([
    [140, 100],
    [-5, 0],
  ])("clamps an out-of-range progress value of %s to %s", async (reportedProgress, expectedProgress) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[1]!,
      download: { entryId: `entry-${reportedProgress}`, state: "downloading", progress: reportedProgress },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const article = container.querySelector("article");
    const progress = article?.querySelector<HTMLElement>(".progress-track");
    expect(article).toHaveStyle({ "--download-progress": `${expectedProgress}%` });
    expect(progress).toHaveAttribute("aria-valuenow", String(expectedProgress));
    expect(progress?.querySelector("span")).toHaveStyle({ width: `${expectedProgress}%` });
    await act(async () => root.unmount());
    container.remove();
  });

  it.each([
    ["downloading", "다운로드 중"],
    ["review_required", "중복 의심"],
  ] as const)("renders %s as an accessible icon-only status", async (state, label) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: `entry-${state}`, state, progress: state === "downloading" ? 41 : 0 },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="downloads"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const status = container.querySelector<HTMLButtonElement>(`.gallery-processing-badge[data-processing-state="${state}"]`);
    expect(status).not.toBeNull();
    expect(status).toHaveAccessibleName(expect.stringContaining(label));
    expect(status?.textContent).not.toContain(label);
    expect(status?.querySelector(".fluent")).toBeNull();
    expect(status?.querySelector(`[data-status-icon="${state}"]`)).not.toBeNull();
    await act(async () => root.unmount());
    container.remove();
  });

  it("uses the quiet completion icon instead of a text check", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      download: { entryId: "entry-complete", state: "completed", progress: 100 },
    };

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));

    const completion = container.querySelector(".gallery-processing-badge");
    expect(completion?.querySelector('[data-status-icon="completed"]')).not.toBeNull();
    expect(container.querySelectorAll('.gallery-processing-badge')).toHaveLength(1);
    expect(container.querySelector('.download-check')).toBeNull();
    expect(completion?.textContent).toBe("");
    expect(container.querySelector('article')).toHaveAttribute('data-processing-muted', 'true');
    expect(completion?.textContent).not.toContain("✓");
    expect(container.querySelector("article")).toHaveAccessibleName(expect.stringContaining("다운로드 완료"));
    await act(async () => root.unmount());
    container.remove();
  });

  it("opens detail on a plain double click even when a previous multi-selection existed", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected
        selectionContext
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    const article = container.querySelector("article");
    await act(async () => {
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }));
      article?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
    });

    expect(callbacks.onSelect).toHaveBeenCalledWith(gallery.id, expect.anything());
    expect(callbacks.onOpenDetail).toHaveBeenCalledWith(gallery.id);
    await act(async () => root.unmount());
    container.remove();
  });

  it("toggles selection once on Ctrl double click without opening a detail", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    const article = container.querySelector("article");
    await act(async () => {
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
      article?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 2 }));
      article?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ctrlKey: true, detail: 2 }));
    });

    expect(callbacks.onSelect).toHaveBeenCalledExactlyOnceWith(gallery.id, { ctrlKey: true, shiftKey: false });
    expect(callbacks.onOpenDetail).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it("opens one background artist search when an internal action is Ctrl-double-clicked", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set()}
        {...callbacks}
      />,
    ));
    const byline = container.querySelector<HTMLButtonElement>(".card-byline .byline");
    await act(async () => {
      byline?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 1 }));
      byline?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true, detail: 2 }));
      byline?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ctrlKey: true, detail: 2 }));
    });

    expect(callbacks.onSelect).not.toHaveBeenCalled();
    expect(callbacks.onMetadataSearch).toHaveBeenCalledExactlyOnceWith(`artist:${gallery.artist}`, { background: true });
    expect(callbacks.onOpenDetail).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    container.remove();
  });

  it("keeps Female and Male markers when favorite stars are shown and reorders immediately", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      tags: ["neutral-1", "male:a", "female:a", "female:b", "male:b", "neutral-2"],
    };
    const render = (favorites: ReadonlySet<string>) => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={favorites}
        {...callbacks}
      />,
    );

    await act(async () => render(new Set(["female:b", "male:a", "neutral-2"])));
    const tagValues = () => [...container.querySelectorAll<HTMLButtonElement>(".tag")]
      .map((tag) => tag.querySelector(".tag-label")?.textContent);
    expect(tagValues()).toEqual(["b", "a", "neutral-2", "a", "b", "neutral-1"]);

    const favoriteFemale = container.querySelector<HTMLButtonElement>('.tag[aria-label^="b, Female 태그, 즐겨찾기"]');
    const favoriteMale = container.querySelector<HTMLButtonElement>('.tag[aria-label^="a, Male 태그, 즐겨찾기"]');
    const favoriteNeutral = container.querySelector<HTMLButtonElement>('.tag[aria-label^="neutral-2, 중립 태그, 즐겨찾기"]');
    const normalFemale = container.querySelector<HTMLButtonElement>('.tag[aria-label^="a, Female 태그, 좌클릭"]');
    expect(favoriteFemale?.querySelector(".tag-namespace")).toHaveTextContent("F");
    expect(favoriteFemale?.querySelector(".tag-favorite")).toHaveTextContent("★");
    expect(favoriteMale?.querySelector(".tag-namespace")).toHaveTextContent("M");
    expect(favoriteMale?.querySelector(".tag-favorite")).toHaveTextContent("★");
    expect(favoriteNeutral?.querySelector(".tag-namespace")).toBeNull();
    expect(favoriteNeutral?.querySelector(".tag-favorite")).toHaveTextContent("★");
    expect(normalFemale?.querySelector(".tag-namespace")).toHaveTextContent("F");
    expect(normalFemale?.querySelector(".tag-favorite")).toBeNull();

    await act(async () => {
      favoriteFemale?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    });
    expect(callbacks.onMetadataFavorite).toHaveBeenCalledWith("female:b");

    await act(async () => render(new Set(["female:a"])));
    expect(tagValues().slice(0, 3)).toEqual(["a", "b", "a"]);

    await act(async () => root.unmount());
    container.remove();
  });

  it("uses canonical structured tokens for tag search while favorite mutations keep the original value", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = { ...mockGalleries[0]!, tags: ["webtoon", "story arc", "female:glasses", "male:business suit"] };
    try {
      await act(async () => root.render(
        <GalleryCard gallery={gallery} view="explore" selected={false} selectionContext={false} favoriteMetadata={new Set()} {...callbacks} />,
      ));
      const chips = [...container.querySelectorAll<HTMLButtonElement>(".tag")];
      await act(async () => {
        chips.find((chip) => chip.textContent?.includes("webtoon"))?.click();
        chips.find((chip) => chip.textContent?.includes("story arc"))?.click();
        chips.find((chip) => chip.textContent?.includes("glasses"))?.click();
        chips.find((chip) => chip.textContent?.includes("business suit"))?.click();
        chips.find((chip) => chip.textContent?.includes("webtoon"))?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      });
      expect(callbacks.onMetadataSearch).toHaveBeenNthCalledWith(1, "tag:webtoon");
      expect(callbacks.onMetadataSearch).toHaveBeenNthCalledWith(2, "tag:story_arc");
      expect(callbacks.onMetadataSearch).toHaveBeenNthCalledWith(3, "female:glasses");
      expect(callbacks.onMetadataSearch).toHaveBeenNthCalledWith(4, "male:business_suit");
      expect(callbacks.onMetadataFavorite).toHaveBeenCalledWith("webtoon");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("renders the measured maximum tags plus a non-interactive +N and recalculates on resize", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let availableWidth = 175;
    let resolveFonts: (() => void) | undefined;
    const fontReady = new Promise<void>((resolve) => { resolveFonts = resolve; });
    const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: { ready: fontReady },
    });
    const observed: Array<{ target: Element; callback: ResizeObserverCallback }> = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    class ControlledResizeObserver implements ResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) { observed.push({ target, callback: this.callback }); }
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = ControlledResizeObserver;
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("tag-list") || this.classList.contains("card-content") ? availableWidth : 300;
    });
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("tag-list") ? 24 : 220;
    });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const chipWidth = this.classList.contains("tag")
        ? 45
        : this.classList.contains("tag-overflow") ? 25 : 220;
      const chipHeight = this.classList.contains("tag") || this.classList.contains("tag-overflow") ? 24 : 220;
      return {
        x: 0,
        y: 0,
        width: chipWidth,
        height: chipHeight,
        top: 0,
        right: chipWidth,
        bottom: chipHeight,
        left: 0,
        toJSON: () => ({}),
      };
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...mockGalleries[0]!,
      tags: ["tag-1", "tag-2", "tag-3", "tag-4"],
    };

    try {
      await act(async () => root.render(
        <GalleryCard
          gallery={gallery}
          view="explore"
          selected={false}
          selectionContext={false}
          favoriteMetadata={new Set()}
          {...callbacks}
        />,
      ));
      expect(container.querySelectorAll(".tag")).toHaveLength(3);
      expect(container.querySelector(".tag-overflow:not(.tag-overflow-measure)")).toHaveTextContent("+1");
      expect(container.querySelector(".tag-overflow:not(.tag-overflow-measure)"))
        .toHaveAccessibleName("추가 태그 1개");
      expect(container.querySelector(".tag-overflow:not(.tag-overflow-measure)")).not.toHaveAttribute("tabindex");
      expect([...container.querySelectorAll(".tag-label")].map((label) => label.textContent))
        .not.toContain("tag-4");

      availableWidth = 100;
      const contentObserver = observed.find(({ target }) => target.classList.contains("card-content"));
      await act(async () => contentObserver?.callback([], {} as ResizeObserver));
      expect(container.querySelectorAll(".tag")).toHaveLength(3);
      await act(async () => vi.advanceTimersByTime(100));
      expect(container.querySelectorAll(".tag")).toHaveLength(1);
      expect(container.querySelector(".tag-overflow:not(.tag-overflow-measure)")).toHaveTextContent("+3");

      availableWidth = 175;
      await act(async () => { resolveFonts?.(); await fontReady; });
      expect(container.querySelectorAll(".tag")).toHaveLength(3);
      expect(container.querySelector(".tag-overflow:not(.tag-overflow-measure)")).toHaveTextContent("+1");

      await act(async () => contentObserver?.callback([], {} as ResizeObserver));
      expect(container.querySelector(".tag-overflow:not(.tag-overflow-measure)")).toHaveTextContent("+1");
    } finally {
      await act(async () => root.unmount());
      container.remove();
      rect.mockRestore();
      height.mockRestore();
      width.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
      if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
      else Reflect.deleteProperty(document, "fonts");
      vi.useRealTimers();
    }
  });

  it("refits a 60-card gallery once after a resize burst without resubscribing thumbnails", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let availableWidth = 175;
    let tagMeasurements = 0;
    const observed: Array<{ target: Element; callback: ResizeObserverCallback; disconnected: boolean }> = [];
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class implements ResizeObserver {
      private entry?: (typeof observed)[number];
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        this.entry = { target, callback: this.callback, disconnected: false };
        observed.push(this.entry);
      }
      unobserve() {}
      disconnect() { if (this.entry) this.entry.disconnected = true; }
    };
    const originalFonts = Object.getOwnPropertyDescriptor(document, "fonts");
    Object.defineProperty(document, "fonts", { configurable: true, value: undefined });
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("tag-list") || this.classList.contains("card-content") ? availableWidth : 300;
    });
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("tag-list") ? 24 : 220;
    });
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("tag") || this.classList.contains("tag-overflow")) tagMeasurements += 1;
      const chipWidth = this.classList.contains("tag") ? 45 : 25;
      return { x: 0, y: 0, width: chipWidth, height: 24, top: 0, right: chipWidth, bottom: 24, left: 0, toJSON: () => ({}) };
    });
    const client = new ThumbnailClient(browserFixtureThumbnailAdapter);
    const subscribe = vi.spyOn(client, "subscribe");
    const container = document.createElement("div");
    const root = createRoot(container);
    const gallery: Gallery = { ...mockGalleries[0]!, tags: ["tag-1", "tag-2", "tag-3", "tag-4"] };
    const favoriteMetadata = new Set<string>();
    const notifyResize = () => {
      for (const entry of observed) if (!entry.disconnected) entry.callback([], {} as ResizeObserver);
    };

    try {
      await act(async () => root.render(Array.from({ length: 60 }, (_, index) => (
        <GalleryCard key={index} gallery={gallery} view="explore" selected={false} selectionContext={false}
          favoriteMetadata={favoriteMetadata} {...callbacks} thumbnailClient={client} />
      ))));
      // Initial layout is synchronous, not delayed until the first timer.
      expect(container.querySelectorAll(".tag")).toHaveLength(60 * 3);
      expect(tagMeasurements).toBe(60 * 5);
      expect(subscribe).toHaveBeenCalledTimes(60);
      const cardObservers = observed.filter(({ target }) => target.classList.contains("card-content"));
      expect(cardObservers).toHaveLength(60);

      for (let step = 1; step <= 25; step += 1) {
        availableWidth = 175 - step * 3;
        await act(async () => { notifyResize(); vi.advanceTimersByTime(16); });
      }
      expect(tagMeasurements).toBe(60 * 5);
      expect(container.querySelectorAll(".tag")).toHaveLength(60 * 3);
      await act(async () => vi.advanceTimersByTime(100));
      expect(tagMeasurements).toBe(60 * 5 * 2);
      expect(container.querySelectorAll(".tag")).toHaveLength(60);
      expect(subscribe).toHaveBeenCalledTimes(60);

      // Identical-size notifications and unmounting a pending resize do no work.
      await act(async () => { notifyResize(); vi.advanceTimersByTime(100); });
      expect(tagMeasurements).toBe(60 * 5 * 2);
      availableWidth = 160;
      await act(async () => notifyResize());
      await act(async () => root.unmount());
      expect(cardObservers.every(({ disconnected }) => disconnected)).toBe(true);
      await act(async () => vi.advanceTimersByTime(100));
      expect(tagMeasurements).toBe(60 * 5 * 2);
    } finally {
      await act(async () => root.unmount());
      client.dispose();
      subscribe.mockRestore();
      rect.mockRestore();
      width.mockRestore();
      height.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
      if (originalFonts) Object.defineProperty(document, "fonts", originalFonts);
      else Reflect.deleteProperty(document, "fonts");
      vi.useRealTimers();
    }
  });

  it("keeps series and character metadata out of compact cards", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery = mockGalleries[0]!;

    await act(async () => root.render(
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={false}
        selectionContext={false}
        favoriteMetadata={new Set(["series:rain archives"])}
        {...callbacks}
      />,
    ));
    expect(container.querySelector('[title^="시리즈 · rain archives"]')).toBeNull();
    expect(container.querySelector('[title^="캐릭터 · mira lane"]')).toBeNull();

    await act(async () => root.unmount());
    container.remove();
  });
});

it.each(["detail","compact"] as const)("routes a completed download double-click to reading, with independent detail menu (%s)", async displayMode => {
  const container=document.createElement("div");document.body.append(container);const root=createRoot(container);
  const preview=vi.fn(),detail=vi.fn();
  const gallery={...mockGalleries[0]!,download:{entryId:"local",state:"completed" as const}};
  const render=(view:"downloads"|"explore",state:"completed"|"downloading"="completed")=>root.render(<GalleryCard {...callbacks}
    gallery={{...gallery,download:{...gallery.download,state}}} view={view} displayMode={displayMode}
    selected={false} selectionContext={false} favoriteMetadata={new Set()} onOpenDetail={detail} onOpenPreview={preview} />);
  try {
    await act(async()=>render("downloads"));
    const article=container.querySelector("article")!;
    await act(async()=>article.dispatchEvent(new MouseEvent("dblclick",{bubbles:true,detail:2})));
    expect(preview).toHaveBeenCalledWith(gallery.id);expect(detail).not.toHaveBeenCalled();
    await act(async()=>article.dispatchEvent(new MouseEvent("contextmenu",{bubbles:true,cancelable:true})));
    const open=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b=>b.textContent?.includes("상세 열기"))!;
    expect(open).toBeDefined();await act(async()=>open.click());expect(detail).toHaveBeenCalledWith(gallery.id);
    detail.mockClear();preview.mockClear();
    await act(async()=>article.dispatchEvent(new MouseEvent("dblclick",{bubbles:true,detail:2,ctrlKey:true})));
    expect(preview).not.toHaveBeenCalled();expect(detail).not.toHaveBeenCalled();
    await act(async()=>render("downloads","downloading"));
    await act(async()=>article.dispatchEvent(new MouseEvent("dblclick",{bubbles:true,detail:2})));
    expect(detail).toHaveBeenCalledOnce();expect(preview).not.toHaveBeenCalled();
    await act(async()=>render("explore"));
    await act(async()=>article.dispatchEvent(new MouseEvent("dblclick",{bubbles:true,detail:2})));
    expect(detail).toHaveBeenCalledTimes(2);expect(preview).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());container.remove();}
});

it("moves focus to the containing gallery viewport instead of document.body on pointer deselect", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const gallery = { ...mockGalleries[0]!, download: undefined };
  const render = (selected: boolean, selectionContext: boolean) => root.render(
    <section className="gallery-viewport" tabIndex={-1}>
      <GalleryCard
        gallery={gallery}
        view="explore"
        selected={selected}
        selectionContext={selectionContext}
        favoriteMetadata={new Set()}
        {...callbacks}
      />
    </section>,
  );
  try {
    await act(async () => render(true, true));
    const viewport = container.querySelector<HTMLElement>(".gallery-viewport")!;
    const article = container.querySelector<HTMLElement>("article.gallery-card")!;
    await act(async () => {
      article.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      article.focus();
    });
    expect(document.activeElement).toBe(article);
    await act(async () => render(false, true));
    expect(document.activeElement).toBe(viewport);

    const toggle = article.querySelector<HTMLButtonElement>(".card-select-toggle")!;
    await act(async () => {
      toggle.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      toggle.focus();
      toggle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(document.activeElement).toBe(article);

    await act(async () => render(true, true));
    const selectedToggle = article.querySelector<HTMLButtonElement>(".card-select-toggle")!;
    await act(async () => {
      selectedToggle.dispatchEvent(new Event("pointerdown", { bubbles: true }));
      selectedToggle.focus();
      selectedToggle.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    });
    expect(document.activeElement).toBe(viewport);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
