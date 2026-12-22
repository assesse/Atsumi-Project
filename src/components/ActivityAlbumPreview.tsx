import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { galleryId, type Gallery, type GalleryId } from "../core/types";
import { overlapReviewPageThumbnailKey, type ThumbnailClient } from "../thumbnail";
import { QueueAlbumPreview } from "./QueueAlbumPreview";

// Keep each explicit number and each side of a recommendation independently hoverable.
export function editionText(text: string, a?: GalleryId, b?: GalleryId) {
  return text.split(/(#\d+|기존 앨범 A|신규 앨범 B|기존 판본|신규 판본|[AB] (?:\d+쪽|[^·↔#]+))/g)
    .map((part, index) => {
      if (index % 2 === 0) return part;
      const id = part.startsWith("#") ? Number(part.slice(1)) : /^(A |기존)/.test(part) ? a : b;
      return id ? <span key={index} data-activity-gallery={id}>{part}</span> : part;
    });
}

type Hover = { element: HTMLElement; id: GalleryId };
function targetAt(target: EventTarget | null) {
  if (!(target instanceof Element)) return null;
  const album = target.closest<HTMLElement>("[data-activity-gallery]");
  // Actions like retry and cancel can share the album row. A linked ID has its own button.
  const action = target.closest("button, summary, select, input");
  return action && action !== album ? null : album;
}

// One floating image across the session, comparison, automation and restore lists.
// No gallery page subscriptions until the pointer actually reaches an album.
export function ActivityAlbumPreview({ panel, galleries, width, client }: {
  panel: RefObject<HTMLElement | null>; galleries: ReadonlyMap<GalleryId, Gallery>;
  width: number; client: ThumbnailClient;
}) {
  const tooltip = useId();
  const [hover, setHover] = useState<Hover>();
  const current = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const root = panel.current;
    if (!root) return;
    let x = -1, y = -1, scrolled = false;
    const clear = () => {
      if (!current.current) return;
      current.current = null;
      setHover(undefined);
    };
    const show = (element: HTMLElement | null) => {
      if (!element || !root.contains(element)) return clear();
      if (current.current === element) return;
      const id = Number(element.dataset.activityGallery);
      if (!Number.isSafeInteger(id) || id < 1) return clear();
      current.current = element;
      setHover({ element, id: galleryId(id) });
    };
    const move = (event: MouseEvent) => {
      if (scrolled && x === event.clientX && y === event.clientY) return;
      x = event.clientX;
      y = event.clientY;
      scrolled = false;
      show(targetAt(event.target));
    };
    const leave = (event: MouseEvent) => {
      if (targetAt(event.relatedTarget) !== current.current) clear();
    };
    const focus = (event: FocusEvent) => {
      const album = targetAt(event.target);
      if (album) show(album);
    };
    const blur = (event: FocusEvent) => {
      if (targetAt(event.target) === current.current) clear();
    };
    const scroll = () => { scrolled = true; clear(); };
    root.addEventListener("mouseover", move);
    root.addEventListener("mousemove", move);
    root.addEventListener("mouseout", leave);
    root.addEventListener("focusin", focus);
    root.addEventListener("focusout", blur);
    root.addEventListener("click", clear, true);
    root.addEventListener("scroll", scroll, true);
    window.addEventListener("blur", clear);
    return () => {
      root.removeEventListener("mouseover", move);
      root.removeEventListener("mousemove", move);
      root.removeEventListener("mouseout", leave);
      root.removeEventListener("focusin", focus);
      root.removeEventListener("focusout", blur);
      root.removeEventListener("click", clear, true);
      root.removeEventListener("scroll", scroll, true);
      window.removeEventListener("blur", clear);
    };
  }, [panel]);

  useEffect(() => {
    const root = panel.current;
    if (!root || !hover) return;
    const verify = () => {
      if (!root.contains(hover.element) || Number(hover.element.dataset.activityGallery) !== hover.id) {
        current.current = null;
        setHover(undefined);
      }
    };
    const observer = new MutationObserver(verify);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-activity-gallery"] });
    verify();
    return () => observer.disconnect();
  }, [panel, hover]);

  if (!hover) return null;
  const { id, element } = hover;
  const gallery = galleries.get(id);
  const pair = element.closest<HTMLElement>("[data-activity-review]")?.dataset;
  const side = id === Number(pair?.a) ? "existing" : id === Number(pair?.b) ? "incoming" : undefined;
  const reviewKey = side && pair?.activityReview && pair.candidate && Number.isSafeInteger(Number(pair.revision))
    ? overlapReviewPageThumbnailKey(pair.activityReview, pair.candidate, Number(pair.revision), side, 1, gallery?.coverIndex)
    : undefined;
  const label = gallery?.title || element.dataset.albumTitle;
  return <QueueAlbumPreview key={id} id={tooltip} element={element} gallery={gallery} width={width} client={client}
    reviewKey={reviewKey} row={{ galleryId: id }} title={label ? "#" + id + " · " + label : "#" + id} />;
}
