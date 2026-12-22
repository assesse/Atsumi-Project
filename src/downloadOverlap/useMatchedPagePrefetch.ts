import { useEffect, useMemo } from "react";
import type { DownloadOverlapReview } from "../api/contracts";
import { isCompletedPairReview } from "../state/completedPairReview";
import { artifactPageThumbnailKey, overlapReviewPageThumbnailKey, thumbnailKeyIdentity, type ThumbnailClient, type ThumbnailKey } from "../thumbnail";
import { REVIEW_CACHE_BYTES, REVIEW_CACHE_PAGES } from "../thumbnail/reviewPageCache";
import type { GroupAlignmentRow, GroupEdition } from "./groupReview";

export function reviewPageKey(review: Pick<DownloadOverlapReview, "reviewId" | "revision">,
  candidateId: string, side: "existing" | "incoming", entryId: string, page: number, fallbackIndex: number): ThumbnailKey {
  return isCompletedPairReview(review.reviewId)
    ? artifactPageThumbnailKey(entryId, page, fallbackIndex)
    : overlapReviewPageThumbnailKey(review.reviewId, candidateId, review.revision, side, page, fallbackIndex);
}

/** Warm encoded thumbnails, not a second, invisible copy of the grid. Subscribe
 * through the normal client so scrolling can promote an in-flight request. */
export function warmMatchedPages(client: ThumbnailClient, keys: ThumbnailKey[]) {
  const pending = new Set<() => void>();
  let cancelled = false;
  let index = 0;
  let bytes = 0;
  const next = () => {
    if (cancelled || bytes >= REVIEW_CACHE_BYTES) return;
    while (index < keys.length && client.hasReviewPage(keys[index]!)) index++;
    if (index === keys.length) return;
    const key = keys[index++]!;
    const settle = () => {
      if (cancelled || !pending.has(release)) return;
      const result = client.getSnapshot(key);
      if (result.status !== "resolved" && result.status !== "error") return;
      if (result.status === "resolved" && result.asset.kind === "image") {
        bytes += result.asset.blob?.size ?? result.asset.byteLength ?? 0;
      }
      // The comparison cache keeps compressed bytes. Don't pin URLs or failures.
      pending.delete(release);
      release();
      queueMicrotask(next);
    };
    const release = client.subscribe({ key, consumer: "review", priority: "prefetch" }, () => queueMicrotask(settle));
    pending.add(release);
    settle();
  };
  next();
  next();
  return () => {
    cancelled = true;
    for (const release of pending) release();
    pending.clear();
  };
}

export function useMatchedPagePrefetch(client: ThumbnailClient | undefined, matched: GroupAlignmentRow[],
  editions: GroupEdition[], active?: GroupEdition) {
  const keys = useMemo(() => {
    const result: ThumbnailKey[] = [];
    if (!client || !active) return result;
    const add = (edition: GroupEdition, keeper: boolean, page: number | undefined) => {
      if (!page) return;
      const { review, candidate } = edition;
      const side = keeper === edition.keeperIsIncoming ? "incoming" : "existing";
      const gallery = side === "incoming" ? review.incoming : candidate.existing;
      result.push(reviewPageKey(review, candidate.candidateId, side, gallery.entryId, page, page - 1));
    };
    // Fill by column so both sides of the first screen are available first.
    for (const row of matched) {
      if (result.length + editions.length + 1 > REVIEW_CACHE_PAGES) break;
      add(active, true, row.keeperPage);
      for (const edition of editions) add(edition, false, row.pages[edition.key]?.page);
    }
    return result;
  }, [client, matched, active, editions]);
  // Activity refreshes and hover previews may recreate an identical snapshot.
  const identity = useMemo(() => JSON.stringify([active?.review.revision, keys.map(thumbnailKeyIdentity)]), [active, keys]);
  useEffect(() => {
    if (client && keys.length) return warmMatchedPages(client, keys);
  }, [client, identity]);
}
