import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { DownloadOverlapReview } from "../api/contracts";
import type { DownloadOverlapReviewCache } from "../state/downloadOverlapReviewCache";
import type { SerializedReviewWork } from "../state/manualReviewFlow";
import type { ThumbnailClient } from "../thumbnail";
import type { AiRow } from "./ai";
import type { PageEvidenceLoader, PreparedEvidence } from "./useGroupPageEvidence";
import { ComparisonPrefetch, type ComparisonTarget } from "./comparisonPrefetch";

export type ComparisonHandoff = {
  prepared?: PreparedEvidence;
  ready?: (width: number) => void;
};
type Slot = { job: ComparisonPrefetch; from: string; key: string; direct: boolean; expires?: number };

type Options = {
  current?: DownloadOverlapReview;
  openingId: string | null;
  focusId?: string;
  next?: ComparisonTarget;
  open: boolean;
  direct: boolean;
  listOpen: boolean;
  aiRows?: readonly AiRow[];
  versions: ReadonlyMap<string, number>;
  reconcile: ReadonlySet<string>;
  pending: ReadonlySet<string>;
  work: SerializedReviewWork;
  inventory: DownloadOverlapReview[];
  cache: DownloadOverlapReviewCache;
  client: ThumbnailClient;
  load: PageEvidenceLoader;
  refresh: number;
};

export function useNextComparison({ current, openingId, focusId, next, open, direct, listOpen, aiRows, versions, reconcile, pending,
  work, inventory, cache, client, load, refresh }: Options): ComparisonHandoff {
  const slot = useRef<Slot | null>(null);
  const clear = useCallback(() => {
    const held = slot.current;
    if (!held) return;
    window.clearTimeout(held.expires);
    held.job.dispose();
    slot.current = null;
  }, []);
  useEffect(() => clear, [client, clear]);

  const target = next && !pending.has(next.reviewId) && !reconcile.has(next.reviewId) ? next : undefined;
  const version = target ? versions.get(target.reviewId) ?? 0 : 0;
  const key = JSON.stringify([current?.reviewId, current?.revision, focusId, target?.reviewId, target?.incomingGalleryId,
    target?.focus?.candidateId ?? target?.candidateId, target?.focus?.revision, target?.focus?.evidence, version]);
  const incoming = slot.current?.job;
  const matches = Boolean(current && current.state === "pending" && incoming
    && incoming.target.reviewId === current.reviewId && incoming.revision === current.revision
    && (!incoming.target.focus || incoming.target.focus.candidateId === focusId));

  useLayoutEffect(() => {
    const held = slot.current;
    if (!held) return;
    const { job } = held;
    const id = job.target.reviewId;
    if (pending.has(id) || reconcile.has(id) || (job.revision !== undefined
      && ((versions.get(id) ?? 0) > job.revision || cache.peek(id)?.revision !== job.revision))) {
      clear();
      return;
    }
    if (!open) {
      // A direct list comparison closes between clicks. Retain ONLY its
      // unopened successor, briefly, while the source list remains visible.
      const focus = job.target.focus;
      const listed = !focus || aiRows?.some(row => row.reviewId === id && row.candidateId === focus.candidateId
        && row.revision === focus.revision && row.evidence === focus.evidence);
      if (!listOpen || !held.direct || !job.active || !listed) clear();
      else held.expires ??= window.setTimeout(clear, 30_000);
    } else if (openingId === id && (held.from !== id || job.target.focus?.candidateId === focusId)) {
      window.clearTimeout(held.expires);
      held.expires = undefined;
      if (current && !matches) clear();
      else job.handoff();
    } else if (held.key !== key || !job.active) clear();
  }, [key, open, listOpen, aiRows, openingId, focusId, matches, current, versions, reconcile, pending, cache, refresh, clear]);

  const ready = useCallback((width: number) => {
    if (!open || current?.state !== "pending" || current.reviewId !== openingId) return;
    if (slot.current?.job.active && slot.current.key === key) return;
    // New cells now own their handles, including promoted in-flight requests.
    clear();
    if (!target || work.ids.has(target.reviewId)) return;
    const job = new ComparisonPrefetch(target, client);
    slot.current = { job, key, from: current.reviewId, direct };
    void job.prepare(cache, version, inventory, width, load, (ids, entries) => work.conflicts(ids, entries))
      .catch(() => { if (slot.current?.job === job) clear(); });
  }, [open, current, openingId, key, target, client, direct, work, cache, version, inventory, load, refresh, clear]);

  return { prepared: matches ? incoming?.evidence : undefined, ready: target || incoming ? ready : undefined };
}
