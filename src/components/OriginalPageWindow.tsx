import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from "react";
import type { BackendClient } from "../api/backend";
import type { DetailOriginalPrepared } from "../api/contracts";
import type { Gallery } from "../core/types";
import { adjacentPreviewPages } from "../state/detailPositions";

const ORIGINAL_RADIUS = 10;
const MAX_READS = 2;
const DECODE_RADIUS = 4;
const MAX_DECODED_PIXELS = 12_000_000;

type Entry = {
  id: string;
  page: number;
  promise: Promise<DetailOriginalPrepared>;
  resolve(media: DetailOriginalPrepared): void;
  reject(error: Error): void;
  started: boolean;
  expired?: boolean;
  media?: DetailOriginalPrepared;
  image?: HTMLImageElement;
  decoded?: boolean;
};

/** Scoped to the open reader. Only the closest small originals hold decoded pixels. */
export class OriginalPagePool {
  private entries = new Map<number, Entry>();
  private running = 0;
  private first = 0;
  private last = 0;

  constructor(private backend: BackendClient, private gallery: Gallery) {}

  setRange(pages: number[], count: number) {
    const visible = new Set(pages.filter(page => Number.isInteger(page) && page >= 1 && page <= count));
    if (!visible.size) { this.dispose(); return; }
    const first = Math.min(...visible);
    const last = Math.max(...visible);
    const neighbors = adjacentPreviewPages(first, last, count, ORIGINAL_RADIUS, first < this.first);
    const wanted = new Set([...visible, ...neighbors]);
    for (const [page, entry] of this.entries) {
      // A speculative failure may be tried once when explicitly opened.
      const newlyVisible = visible.has(page) && (page < this.first || page > this.last);
      if (!wanted.has(page) || (newlyVisible && entry.expired)) this.remove(entry);
    }
    this.first = first;
    this.last = last;

    // A jump within the existing buffer can otherwise leave both readers busy
    // with distant pages. Cancel only the farthest reads needed to serve it.
    const reading = [...wanted].filter(page => {
      const entry = this.entries.get(page);
      return entry?.started && !entry.media && !entry.expired;
    });
    const waiting = [...visible].filter(page => !this.entries.get(page)?.started).length;
    for (const page of reading.slice(MAX_READS - waiting)) {
      if (!visible.has(page)) this.remove(this.entries.get(page)!);
    }

    for (const page of wanted) if (!this.entries.has(page)) {
      let resolve!: Entry["resolve"], reject!: Entry["reject"];
      const promise = new Promise<DetailOriginalPrepared>((yes, no) => { resolve = yes; reject = no; });
      void promise.catch(() => {}); // A speculative page may never be opened.
      this.entries.set(page, { id: crypto.randomUUID(), page, promise, resolve, reject, started: false });
    }
    this.entries = new Map([...wanted].map(page => [page, this.entries.get(page)!]));
    this.balanceImages();
    this.pump();
  }

  get(page: number) { return this.entries.get(page)?.promise; }

  decoded(page: number) {
    const entry = this.entries.get(page);
    return entry?.decoded && entry.image && entry.media
      ? { image: entry.image, media: entry.media }
      : undefined;
  }

  private releaseImage(entry: Entry) {
    entry.image?.removeAttribute("src");
    entry.image = undefined;
    entry.decoded = false;
  }

  private balanceImages() {
    let remaining = MAX_DECODED_PIXELS;
    for (const entry of this.entries.values()) {
      const media = entry.media;
      if (!media) continue;
      const distance = Math.max(this.first - entry.page, entry.page - this.last, 0);
      const cost = media.width * media.height;
      // The mounted component handles a cold visible image itself.
      if (distance === 0 && !entry.image) continue;
      if (distance > DECODE_RADIUS || !(cost > 0 && cost <= 4_000_000 && cost <= remaining)) {
        this.releaseImage(entry);
        continue;
      }
      remaining -= cost;
      if (entry.image || typeof Image === "undefined") continue;
      const image = new Image();
      if (typeof image.decode !== "function") continue;
      entry.image = image;
      image.fetchPriority = "low";
      image.decoding = "async";
      image.src = media.mediaUrl;
      void image.decode().then(() => {
        if (entry.image === image && !entry.expired) entry.decoded = true;
      }, () => { /* A normal visible load can still recover. */ });
    }
  }

  private remove(entry: Entry) {
    this.entries.delete(entry.page);
    if (entry.started && !entry.expired) void this.backend.detailOriginalDispose(entry.id).catch(() => {});
    entry.expired = true;
    entry.reject(new Error("preview closed"));
    this.releaseImage(entry);
  }

  dispose() {
    for (const entry of this.entries.values()) this.remove(entry);
    this.first = this.last = 0;
  }

  private pump() {
    for (const entry of this.entries.values()) {
      if (this.running >= MAX_READS) break;
      if (entry.started) continue;
      entry.started = true;
      this.running++;
      void this.prepare(entry);
    }
  }

  private async prepare(entry: Entry) {
    const entryId = this.gallery.download?.state === "completed" ? this.gallery.download.entryId : undefined;
    const fail = (error: Error) => {
      if (entry.expired) return;
      entry.expired = true;
      entry.reject(error);
      void this.backend.detailOriginalDispose(entry.id).catch(() => {});
    };
    const timeout = setTimeout(() => fail(new Error("original timeout")), 60_000);
    try {
      const result = await this.backend.detailOriginalPrepare({
        requestId: entry.id, galleryId: this.gallery.id, sourcePage: entry.page, entryId,
      });
      if (entry.expired || this.entries.get(entry.page) !== entry) {
        if (result.ok) void this.backend.detailOriginalDispose(entry.id).catch(() => {});
        return;
      }
      if (!result.ok) throw new Error(result.error.code);
      const media = result.data;
      if (media.requestId !== entry.id || media.galleryId !== this.gallery.id || media.sourcePage !== entry.page) {
        throw new Error("invalid original response");
      }
      entry.media = media;
      entry.resolve(media);
      this.balanceImages();
    } catch (error) {
      fail(error instanceof Error ? error : new Error("original unavailable"));
    } finally {
      clearTimeout(timeout);
      this.running--;
      this.pump();
    }
  }
}

const Context = createContext<OriginalPagePool | null>(null);
export const useOriginalPagePool = () => useContext(Context);
export function OriginalPageWindow({ gallery, pages, count, backend, children }: { gallery: Gallery; pages: number[]; count: number; backend: BackendClient; children: ReactNode }) {
  const pool = useMemo(() => new OriginalPagePool(backend, gallery), [backend, gallery.id, gallery.download?.state, gallery.download?.entryId, gallery.download?.revision]);
  // Queue before the children's passive subscriptions. A StrictMode mount
  // replay or an abandoned render must not dispatch two original reads.
  const key = pages.join(":");
  useLayoutEffect(() => {
    let current = true;
    void Promise.resolve().then(() => { if (current) pool.setRange(pages, count); });
    return () => { current = false; };
  }, [pool, key, count]);
  useLayoutEffect(() => () => pool.dispose(), [pool]);
  return <Context.Provider value={pool}>{children}</Context.Provider>;
}
