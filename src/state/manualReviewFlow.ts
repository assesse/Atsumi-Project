import type { DownloadOverlapReview } from "../api/contracts";
import type { ComparisonTarget } from "../downloadOverlap/comparisonPrefetch";
import type { DownloadOverlapReviewCache } from "./downloadOverlapReviewCache";
import type { ManualOverlapItem } from "./manualOverlapSequence";

export type ManualReviewSession = { items: ManualOverlapItem[]; index: number };

/** Follow the list as opened, even when completed jobs cause the drawer to repaginate. */
export function nextDirectComparison(
  following: readonly ComparisonTarget[], submitted: readonly string[], work: SerializedReviewWork,
  versions: ReadonlyMap<string, number> | undefined, reconcile: ReadonlySet<string>, cache: DownloadOverlapReviewCache,
) {
  const skip = new Set(submitted);
  const index = following.findIndex(({ reviewId, incomingGalleryId, focus, candidateId }) => {
    if (skip.has(reviewId) || reconcile.has(reviewId) || (versions && !versions.has(reviewId))) return false;
    const review = cache.peek(reviewId, versions?.get(reviewId));
    if (!review) return !work.conflicts([reviewId], []);
    const candidate = focus?.candidateId ?? candidateId;
    const pending = review.candidates.filter(c => !c.decision);
    return review.state === "pending" && review.incoming.galleryId === incomingGalleryId
      && pending.some(c => !candidate || c.candidateId === candidate)
      && !work.conflictsWithReview(review);
  });
  if (index < 0) return;
  const target = following[index]!;
  skip.add(target.reviewId);
  return { target, following: following.slice(index + 1).filter(item => !skip.has(item.reviewId)) };
}

/** Submitted work is unavailable for another action, but is not completed yet. */
export function nextManualReviewIndex(session: ManualReviewSession, unavailable: ReadonlySet<string>): number {
  for (let step = 1; step < session.items.length; step++) {
    const index = (session.index + step) % session.items.length;
    if (!unavailable.has(session.items[index]!.reviewId)) return index;
  }
  return -1;
}

export function settleManualReviewSession(session: ManualReviewSession, completed: ReadonlySet<string>): ManualReviewSession | null {
  const current = session.items[session.index]?.reviewId;
  const items = session.items.filter(item => !completed.has(item.reviewId));
  if (!items.length) return null;
  const retained = items.findIndex(item => item.reviewId === current);
  return { items, index: retained >= 0 ? retained : Math.min(session.index, items.length - 1) };
}

/** User choices queue immediately, while filesystem mutations stay strictly serial. */
export class SerializedReviewWork {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = new Set<string>();
  private entries = new Set<string>();
  private jobs = 0;
  onChange?: (ids: ReadonlySet<string>, jobs: number) => void;

  get size() { return this.jobs; }
  get ids(): ReadonlySet<string> { return new Set(this.pending); }

  conflicts(ids: readonly string[], entries: readonly string[]) {
    return ids.some(id => this.pending.has(id)) || entries.some(id => this.entries.has(id));
  }

  conflictsWithReview(review: DownloadOverlapReview) {
    return this.conflicts([review.reviewId], [
      review.incoming.entryId,
      ...review.candidates.filter(c => !c.decision).map(c => c.existing.entryId),
    ]);
  }

  enqueue<T>(ids: readonly string[], run: () => Promise<T>, entries: readonly string[] = []): Promise<T> {
    const unique = [...new Set(ids)];
    if (this.conflicts(unique, entries)) return Promise.reject(Error("이미 적용 중인 판본입니다."));
    for (const id of unique) this.pending.add(id);
    for (const entry of entries) this.entries.add(entry);
    this.jobs++;
    this.onChange?.(this.ids, this.jobs);

    const result = this.tail.then(run).finally(() => {
      for (const id of unique) this.pending.delete(id);
      for (const entry of entries) this.entries.delete(entry);
      this.jobs--;
      this.onChange?.(this.ids, this.jobs);
    });
    this.tail = result.catch(() => undefined);
    return result;
  }
}
