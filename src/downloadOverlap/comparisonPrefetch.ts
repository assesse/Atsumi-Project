import type { DownloadOverlapReview } from "../api/contracts";
import { buildDownloadOverlapContainmentGroup, prepareDownloadOverlapContainment } from "../state/downloadOverlapContainment";
import type { DownloadOverlapReviewCache } from "../state/downloadOverlapReviewCache";
import { overlapReviewPageThumbnailKey, thumbnailKeyIdentity, type ThumbnailClient, type OverlapReviewPageThumbnailKey } from "../thumbnail";
import { thumbnailMemoryCost } from "../thumbnail/memoryCost";
import type { AiRow } from "./ai";
import { cachedFocus } from "./aiProposal";
import {
  buildGroupAlignment, buildOverlapReviewGroup, comparisonColumnKind, visibleGroupRelations, withScenePairs,
  type GroupAlignmentRow, type GroupEdition, type GroupSupplement, type OverlapReviewGroup,
} from "./groupReview";
import { evidenceKey, readPageEvidence, type PageEvidenceLoader, type PreparedEvidence } from "./useGroupPageEvidence";

export type ComparisonTarget = { reviewId: string; incomingGalleryId: number; focus?: AiRow; candidateId?: string };

export function initialEditions(group: OverlapReviewGroup) {
  // One visible row per current edition. Focus determines navigation only.
  return group.editions.filter(e => e.keeperCompatible && (e.canDecide || group.editions.length === 1))
    .map(e => e.key);
}

export function focusedColumn(rows: GroupAlignmentRow[], active: GroupEdition, focus: AiRow) {
  return rows.findIndex(row => focus.pages.some(p => p.number === ((p.side === "B") === active.keeperIsIncoming
    ? row.keeperPage : row.pages[active.key]?.page)));
}

export const comparisonPageWidth = 128;
export const comparisonLabelWidth = (width: number) => Math.min(276, Math.max(220, width * .28));
export const comparisonColumns = (width: number) =>
  Math.ceil(Math.max(comparisonPageWidth, width - comparisonLabelWidth(width)) / comparisonPageWidth) + 4;

const MAX_IMAGES = 40;
const MAX_BYTES = 16 * 1024 * 1024;

/** Only the pending pair's covers and first virtualized window, never the album. */
export function comparisonKeys(group: OverlapReviewGroup, editions: GroupEdition[], focus: AiRow | undefined,
  width: number, supplements: GroupSupplement) {
  const keys = new Map<string, OverlapReviewPageThumbnailKey>();
  const add = (edition: GroupEdition, keeper: boolean, page: number | undefined, index: number) => {
    if (!page || keys.size >= MAX_IMAGES || !edition.canDecide) return;
    const key = overlapReviewPageThumbnailKey(edition.review.reviewId, edition.candidate.candidateId, edition.review.revision,
      keeper === edition.keeperIsIncoming ? "incoming" : "existing", page, index);
    keys.set(thumbnailKeyIdentity(key), key);
  };
  const active = editions.find(e => e.candidate.candidateId === focus?.candidateId) ?? editions[0];
  const proof = group.editions.find(e => e.keeperIsIncoming && e.canDecide) ?? active ?? group.editions.find(e => e.canDecide);
  if (proof) add(proof, true, 1, 0);
  for (const edition of editions) add(edition, false, 1, 0);
  if (!active) return [...keys.values()];
  const relations = visibleGroupRelations(group, editions);
  const rows = withScenePairs(buildGroupAlignment(group.keeper, editions, relations, supplements), editions, focus);
  // Sparse differences can be hundreds of pages apart. Prepare what opens
  // first, then spend any remaining window slots on the hidden matches.
  const visible = rows.filter(row => comparisonColumnKind(row, editions) !== "matched");
  const index = focus && editions.length === 1 ? focusedColumn(visible, active, focus) : -1;
  const count = Math.min(18, comparisonColumns(width));
  const start = Math.min(Math.max(0, visible.length - count), Math.max(0, index - 3));
  const windowRows = visible.slice(start, start + count);
  if (windowRows.length < count) {
    for (const row of rows) {
      if (comparisonColumnKind(row, editions) === "matched") windowRows.push(row);
      if (windowRows.length === count) break;
    }
  }
  for (const [i, row] of windowRows.entries()) {
    add(active, true, row.keeperPage, i);
    for (const edition of editions) add(edition, false, row.pages[edition.key]?.page, i);
  }
  return [...keys.values()];
}

/** A single next comparison holds subscriptions through the new view's mount.
 * Releasing the final review subscriber normally revokes the URL immediately. */
export class ComparisonPrefetch {
  readonly evidence: PreparedEvidence = new Map();
  private releases = new Set<() => void>();
  private images: HTMLImageElement[] = [];
  private stopped = false;
  private handedOff = false;
  revision?: number;
  constructor(readonly target: ComparisonTarget, private client: ThumbnailClient) {}

  handoff() { this.handedOff = true; }
  get active() { return !this.stopped && !this.handedOff; }
  dispose() {
    this.stopped = true;
    for (const release of this.releases) release();
    this.releases.clear();
    for (const image of this.images) image.removeAttribute("src");
    this.images = [];
    this.evidence.clear();
  }

  async prepare(cache: DownloadOverlapReviewCache, version: number, inventory: readonly DownloadOverlapReview[],
    width: number, load: PageEvidenceLoader, busy: (ids: string[], entries: string[]) => boolean) {
    const { reviewId, incomingGalleryId, focus: requested } = this.target;
    const result = await cache.get(reviewId, version);
    if (!this.active || !result.ok) return;
    const review = result.data;
    if (review.state !== "pending" || review.reviewId !== reviewId || review.revision < version
      || review.incoming.galleryId !== incomingGalleryId || cache.peek(reviewId, version) !== review) return;
    this.revision = review.revision;
    if (requested && (requested.reviewId !== reviewId || requested.revision !== review.revision || requested.b !== incomingGalleryId
      || !review.candidates.some(c => !c.decision && c.candidateId === requested.candidateId && c.existing.galleryId === requested.a))) return;
    await prepareDownloadOverlapContainment([review], () => !this.active);
    if (!this.active || cache.peek(reviewId, version) !== review) return;
    const related = [review, ...inventory.filter(r => r.reviewId !== reviewId && r.state === "pending")];
    const containment = buildDownloadOverlapContainmentGroup(review.incoming.galleryId, related);
    const group = buildOverlapReviewGroup(review, containment ?? undefined, related);
    if (!group) return;
    const focus = requested ?? cachedFocus(review, this.target.candidateId);
    const focused = group.editions.find(e => e.canDecide && e.candidate.candidateId === (focus?.candidateId ?? this.target.candidateId));
    const shown = new Set(initialEditions(group));
    if (focused) shown.add(focused.key);
    const editions = group.editions.filter(e => e.canDecide && shown.has(e.key));
    const ids = [reviewId, ...editions.map(e => e.review.reviewId)];
    const entries = [group.keeper.entryId, ...editions.map(e => e.excluded.entryId)];
    const current = () => this.active && cache.peek(reviewId, version) === review && !busy(ids, entries);
    const supplements: GroupSupplement = {};
    if (!current()) return;
    const relations = visibleGroupRelations(group, editions);
    let cursor = 0;
    const read = async () => {
      while (current() && cursor < relations.length) {
        const r = relations[cursor++]!;
        const promise = readPageEvidence(r, load).catch(() => undefined);
        const slot: { promise: typeof promise; result?: Awaited<typeof promise> } = { promise };
        this.evidence.set(evidenceKey(r), slot);
        slot.result = await promise;
        if (slot.result) supplements[r.key] = slot.result;
      }
    };
    await Promise.all([read(), read()]);
    if (!current()) return;
    this.warm(comparisonKeys(group, editions, focus, width, supplements), current);
  }

  private warm(keys: OverlapReviewPageThumbnailKey[], current: () => boolean) {
    let index = 0;
    let remaining = MAX_BYTES;
    const next = () => {
      if (!current() || index >= keys.length || remaining <= 0) return;
      const key = keys[index++]!;
      let done = false;
      const settle = () => {
        if (done || this.stopped) return;
        const value = this.client.getSnapshot(key);
        if (value.status !== "resolved" && value.status !== "error") return;
        done = true;
        if (value.status === "resolved" && value.asset.kind === "image") {
          remaining -= thumbnailMemoryCost(value.asset);
          if (remaining >= 0 && typeof Image !== "undefined") {
            const image = new Image();
            this.images.push(image);
            image.decoding = "async";
            image.fetchPriority = "low";
            image.src = value.asset.url;
            void image.decode?.().catch(() => {});
          }
        } else {
          // A speculative failure must not become the visible page's error.
          this.releases.delete(release);
          release();
        }
        queueMicrotask(next);
      };
      const release = this.client.subscribe({ key, consumer: "review", priority: "prefetch" }, () => queueMicrotask(settle));
      this.releases.add(release);
      settle();
    };
    // Leave room for a foreground scroll, another review, and other downloads.
    next();
    next();
  }
}
