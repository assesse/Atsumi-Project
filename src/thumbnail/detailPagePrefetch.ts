import type { Gallery } from "../core/types";
import type { ThumbnailClient } from "./client";
import { artifactPageThumbnailKey, sourcePageThumbnailKey } from "./model";
import { thumbnailMemoryCost } from "./memoryCost";

export function detailPageKey(gallery: Gallery, page: number) {
  const local = gallery.download?.state === "completed" && gallery.download.entryId;
  return local
    ? artifactPageThumbnailKey(local, page, gallery.coverIndex + page - 1)
    : sourcePageThumbnailKey(gallery, page);
}

const PREVIEW_READS = 4;
const DECODE_BYTES = 16 * 1024 * 1024;

/**
 * Keep the existing client's handles alive only for this view. In the sheet,
 * each settled current slot unlocks ONE following slot. In the reader, keep
 * four background requests moving in distance order behind critical pages.
 */
export function prefetchDetailPages(
  client: ThumbnailClient, gallery: Gallery, pages: readonly number[], sheetSize = 0,
): () => void {
  const releases: Array<() => void> = [];
  const images: HTMLImageElement[] = [];
  let remaining = DECODE_BYTES;
  let allowed = sheetSize || PREVIEW_READS;
  let next = 0;
  let pumping = false;
  let disposed = false;

  const pump = () => {
    if (pumping || disposed) return;
    pumping = true;
    while (next < pages.length && next < allowed) {
      const index = next++;
      const key = detailPageKey(gallery, pages[index]!);
      let settled = false;
      const update = () => {
        if (disposed || settled) return;
        const result = client.getSnapshot(key);
        if (result.status !== "resolved" && result.status !== "error") return;
        settled = true;
        // Keep distant thumbnails as client-owned Blobs. Rapid turns should
        // not restart a full window of decoders on every key press.
        const decode = sheetSize ? index >= sheetSize : index < PREVIEW_READS;
        if (decode && result.status === "resolved" && result.asset.kind === "image") {
          const cost = thumbnailMemoryCost(result.asset);
          if (cost <= remaining && typeof Image !== "undefined") {
            remaining -= cost;
            const image = new Image();
            images.push(image);
            image.decoding = "async";
            image.fetchPriority = "low";
            image.src = result.asset.url;
            void image.decode?.().catch(() => {});
          }
        }
        if (!sheetSize || index < sheetSize) {
          allowed++;
          pump();
        }
      };
      releases.push(client.subscribe({ key, consumer: "detail", priority: "prefetch" }, update));
      update(); // Cache hits do not necessarily publish an event.
    }
    pumping = false;
  };
  pump();

  return () => {
    disposed = true;
    for (const release of releases) release();
    for (const image of images) image.removeAttribute("src");
  };
}
