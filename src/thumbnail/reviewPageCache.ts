import { thumbnailKeyIdentity, type ThumbnailKey } from "./model";

export const REVIEW_CACHE_PAGES = 400;
export const REVIEW_CACHE_BYTES = 128 * 1024 * 1024;

export type ReviewImage = { blob: Blob; width: number; height: number };

/** A single comparison's encoded images. Never holds object URLs or decoded surfaces. */
export class ReviewPageCache {
  private readonly pages = new Map<string, ReviewImage & { key: ThumbnailKey }>();
  private bytes = 0;

  constructor(private readonly limit = REVIEW_CACHE_PAGES, private readonly byteLimit = REVIEW_CACHE_BYTES) {}

  has(key: ThumbnailKey) {
    return this.pages.has(thumbnailKeyIdentity(key));
  }

  get(key: ThumbnailKey) {
    const id = thumbnailKeyIdentity(key);
    const image = this.pages.get(id);
    if (image) {
      this.pages.delete(id);
      this.pages.set(id, image);
    }
    return image;
  }

  put(key: ThumbnailKey, { blob, width, height }: ReviewImage) {
    if (key.kind !== "overlap-review-page" && key.kind !== "artifact-page") return;
    const id = thumbnailKeyIdentity(key);
    this.remove(id);
    if (!blob.size || blob.size > this.byteLimit) return;
    this.pages.set(id, { key, blob, width, height });
    this.bytes += blob.size;
    while (this.pages.size > this.limit || this.bytes > this.byteLimit) {
      this.remove(this.pages.keys().next().value!);
    }
  }

  invalidate(predicate: (key: ThumbnailKey) => boolean) {
    for (const [id, image] of this.pages) if (predicate(image.key)) this.remove(id);
  }

  remove(id: string) {
    const image = this.pages.get(id);
    if (!image) return;
    this.bytes -= image.blob.size;
    this.pages.delete(id);
  }
}
