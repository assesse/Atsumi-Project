import { useEffect, useRef, useState } from "react";
import type { BackendClient } from "../api/backend";
import type { DetailOriginalPrepared } from "../api/contracts";
import type { Gallery } from "../core/types";
import { galleryCoverThumbnailKey, type ThumbnailClient } from "../thumbnail";
import { GalleryThumbnail } from "./GalleryThumbnail";

type ProgressiveDetailHeroProps = {
  gallery: Gallery;
  pageDimension?: { readonly sourcePage: number; readonly width?: number; readonly height?: number };
  client?: ThumbnailClient;
  backend: BackendClient;
};

type OriginalState =
  | { kind: "idle" }
  | { kind: "preparing"; requestId: string }
  | { kind: "prepared"; requestId: string; entryId?: string; media: DetailOriginalPrepared }
  | { kind: "displayed"; requestId: string; entryId?: string; media: DetailOriginalPrepared }
  | { kind: "failed"; reason: string };

const newRequestId = (): string => crypto.randomUUID();

/**
 * A retained cover is always the first visual layer. The matching full image
 * is prepared through one terminal backend command and disposed on lifecycle
 * boundaries; no readiness event or automatic retry path is involved.
 */
export function ProgressiveDetailHero({ gallery, pageDimension, client, backend }: ProgressiveDetailHeroProps) {
  const [original, setOriginal] = useState<OriginalState>({ kind: "idle" });
  const generation = useRef(0);
  const originalImage = useRef<HTMLImageElement | null>(null);
  const thumbnailKey = galleryCoverThumbnailKey(gallery);
  const sourcePage = thumbnailKey.kind === "artifact-page" ? thumbnailKey.page : 1;
  const completedEntryId = gallery.download?.state === "completed" ? gallery.download.entryId : undefined;
  const representative = thumbnailKey.kind === "artifact-page" ? gallery.representativePreview : undefined;
  const ratio = pageDimension?.sourcePage === sourcePage
    ? pageDimension
    : gallery.pageDimensions?.find((page) => page.sourcePage === sourcePage);
  const expectedAspectRatio = ratio?.width !== undefined && ratio?.height !== undefined
    ? { width: ratio.width, height: ratio.height }
    : representative?.width && representative.height
      ? { width: representative.width, height: representative.height }
      : sourcePage === 1 && gallery.thumbnailWidth !== undefined && gallery.thumbnailHeight !== undefined
        ? { width: gallery.thumbnailWidth, height: gallery.thumbnailHeight }
        : { width: 1, height: 1 };

  useEffect(() => {
    const requestId = newRequestId();
    const currentGeneration = ++generation.current;
    let active = true;
    let terminal = false;
    const fail = (reason: string) => {
      if (!active || generation.current !== currentGeneration) return;
      setOriginal({ kind: "failed", reason });
    };
    setOriginal({ kind: "preparing", requestId });
    const timeout = window.setTimeout(() => {
      if (!active || generation.current !== currentGeneration) return;
      terminal = true;
      void backend.detailOriginalDispose(requestId);
      fail("timeout");
    }, 60_000);

    let started = false;
    void Promise.resolve().then(() => {
      if (!active) return;
      started = true;
      return backend.detailOriginalPrepare({
        requestId,
        galleryId: gallery.id,
        sourcePage,
        ...(completedEntryId ? { entryId: completedEntryId } : {}),
      });
    }).then((result) => {
      if (!result) return;
      if (!active || terminal || generation.current !== currentGeneration) {
        if (result.ok) void backend.detailOriginalDispose(requestId);
        return;
      }
      window.clearTimeout(timeout);
      if (!result.ok) {
        fail(result.error.code);
        return;
      }
      if (result.data.requestId !== requestId || result.data.galleryId !== gallery.id || result.data.sourcePage !== sourcePage) {
        void backend.detailOriginalDispose(requestId);
        fail("invalid-response");
        return;
      }
      setOriginal({ kind: "prepared", requestId, entryId: completedEntryId, media: result.data });
    }).catch(() => {
      window.clearTimeout(timeout);
      fail("unavailable");
    });

    return () => {
      active = false;
      terminal = true;
      window.clearTimeout(timeout);
      generation.current = Math.max(generation.current, currentGeneration + 1);
      if (started) void backend.detailOriginalDispose(requestId);
    };
  }, [backend, completedEntryId, gallery.id, sourcePage]);

  const abandon = (requestId: string, reason: string) => {
    setOriginal((current) => {
      if ((current.kind === "prepared" || current.kind === "displayed") && current.requestId === requestId) {
        return { kind: "failed", reason };
      }
      return current;
    });
    void backend.detailOriginalDispose(requestId);
  };
  const media = (original.kind === "prepared" || original.kind === "displayed")
    && original.entryId === completedEntryId
    && original.media.galleryId === gallery.id
    && original.media.sourcePage === sourcePage
    ? original.media
    : undefined;

  useEffect(() => {
    if (original.kind !== "prepared" || !media) return;
    const image = originalImage.current;
    if (image?.complete && image.naturalWidth > 0) {
      setOriginal((current) => current.kind === "prepared" && current.requestId === original.requestId
        ? { ...current, kind: "displayed" }
        : current);
    }
  }, [media, original]);

  return (
    <div
      className="detail-hero"
      data-original-state={original.kind}
      title={original.kind === "failed" ? "원본을 불러오지 못해 썸네일을 표시 중" : undefined}
      aria-live="polite"
      style={{ aspectRatio: `${expectedAspectRatio.width} / ${expectedAspectRatio.height}` }}
    >
      <GalleryThumbnail
        className="detail-cover"
        thumbnailKey={thumbnailKey}
        consumer="detail"
        priority="critical"
        client={client}
        sizing="container"
        expectedAspectRatio={expectedAspectRatio}
        alt={`${gallery.title} 표지`}
      />
      {media ? (
        <img
          key={media.requestId}
          ref={originalImage}
          className={`detail-hero-original${original.kind === "displayed" ? " is-ready" : ""}`}
          src={media.mediaUrl}
          width={media.width}
          height={media.height}
          alt=""
          onLoad={() => setOriginal((current) => current.kind === "prepared" && current.requestId === media.requestId
            && current.media.galleryId === gallery.id && current.media.sourcePage === sourcePage && current.entryId === completedEntryId
            ? { ...current, kind: "displayed" }
            : current)}
          onError={() => abandon(media.requestId, "display-error")}
        />
      ) : null}
    </div>
  );
}
