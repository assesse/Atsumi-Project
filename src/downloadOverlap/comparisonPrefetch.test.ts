import { describe, expect, it, vi } from "vitest";
import { pairFixture } from "../test/overlapReviewFixture";
import { DownloadOverlapReviewCache } from "../state/downloadOverlapReviewCache";
import { ThumbnailClient, type ThumbnailRequest, type ThumbnailAsset } from "../thumbnail";
import { buildOverlapReviewGroup } from "./groupReview";
import { comparisonKeys, ComparisonPrefetch } from "./comparisonPrefetch";
import { warmMatchedPages } from "./useMatchedPagePrefetch";
import { cachedFocus } from "./aiProposal";
import type { PageEvidenceLoader } from "./useGroupPageEvidence";

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const fixture = () => {
  const review = pairFixture("next");
  const get = vi.fn(async () => ({ ok: true as const, data: review }));
  const cache = new DownloadOverlapReviewCache(get);
  const pending: Array<{ request: ThumbnailRequest; resolve: (asset: ThumbnailAsset) => void }> = [];
  const cancel = vi.fn(), release = vi.fn();
  const client = new ThumbnailClient({
    resolve: request => new Promise(resolve => pending.push({ request, resolve })), cancel, release,
  });
  const asset = { kind: "image" as const, url: "blob:fixture", width: 100, height: 150 };
  const finish = async (i: number) => { pending[i]!.resolve(asset); await settle(); };
  const job = new ComparisonPrefetch({ reviewId: "next", incomingGalleryId: 200 }, client);
  const load = vi.fn<PageEvidenceLoader>(async request => ({
    ok: true, data: { ...request, revision: request.expectedRevision, additionalPairs: [],
      existingFingerprint: review.candidates[0]!.existingFingerprint, incomingFingerprint: review.incomingFingerprint },
  }));
  const run = (busy = false, version = 4) => job.prepare(cache, version, [], 800, load, () => busy);
  return { review, get, cache, client, job, load, run, pending, finish, cancel, release, asset };
};

describe("next comparison", () => {
  it("prepares a single pair with two low priority readers, no gaps, and shares the handles with the new view", async () => {
    const f = fixture();
    await f.run();
    expect(f.pending).toHaveLength(2);
    await f.finish(1);
    expect(f.pending).toHaveLength(3);
    for (let i = 0; i < 10; i++) if (i !== 1) await f.finish(i);
    expect(f.get).toHaveBeenCalledTimes(1);
    expect(f.load).toHaveBeenCalledTimes(1);
    expect(f.pending).toHaveLength(10);
    for (const { request } of f.pending) {
      expect(request).toMatchObject({ priority: "prefetch", consumer: "review", key: {
        kind: "overlap-review-page", reviewId: "next", reviewRevision: 4, candidateId: "next-candidate",
      }});
      const key = request.key;
      if (key.kind === "overlap-review-page") expect(key.page).toBeLessThanOrEqual(key.side === "incoming" ? 6 : 4);
    }
    f.job.handoff();
    const visible = { ...f.pending[0]!.request, priority: "visible" as const };
    const stop = f.client.subscribe(visible, () => {});
    f.job.dispose();
    expect(f.client.getSnapshot(visible.key)).toMatchObject({ status: "resolved" });
    expect(f.pending).toHaveLength(10);
    expect(f.release).toHaveBeenCalledTimes(9);
    stop();
    expect(f.release).toHaveBeenCalledTimes(10);
    f.client.dispose();
  });

  it("does not load a stale revision, a completed review or an album under mutation", async () => {
    for (const reason of ["old", "busy", "completed"]) {
      const f = fixture();
      if (reason === "completed") f.review.state = "resolved";
      await f.run(reason === "busy", reason === "old" ? 5 : 4);
      expect(f.load).not.toHaveBeenCalled();
      expect(f.pending).toHaveLength(0);
      f.job.dispose(); f.client.dispose();
    }
  });

  it("fences delayed metadata and cancels only unclaimed images on a change of destination", async () => {
    const f = fixture();
    const old = f.run(); f.job.dispose(); await old;
    expect(f.load).not.toHaveBeenCalled();
    const g = fixture(); await g.run();
    g.job.dispose();
    expect(g.cancel).toHaveBeenCalledTimes(2);
    await g.finish(0); await g.finish(1);
    expect(g.pending).toHaveLength(2);
    f.client.dispose(); g.client.dispose();
  });

  it("prioritizes a remote addition, then warms the hidden first columns within the same budget", () => {
    const review = pairFixture("sparse");
    const peer = review.candidates[0]!;
    peer.existing.pageCount = 80;
    review.incoming.pageCount = 81;
    peer.pagePairs = Array.from({length: 80}, (_, i) => ({
      ...peer.pagePairs[0]!, incomingSourcePage: i + 1, existingSourcePage: i + 1,
    }));
    const group = buildOverlapReviewGroup(review)!;
    const keys = comparisonKeys(group, group.editions, undefined, 1100, {});
    const pages = keys.filter(k => k.side === "incoming").map(k => k.page);
    expect(pages.slice(0, 3)).toEqual([1, 81, 2]);
    expect(keys.length).toBeLessThanOrEqual(40);
  });

  it("stops both hidden readers and does not enqueue the next pair after closing", async () => {
    const f = fixture();
    const group = buildOverlapReviewGroup(pairFixture())!;
    const keys = comparisonKeys(group, group.editions, undefined, 1100, {});
    const stop = warmMatchedPages(f.client, keys);
    expect(f.pending).toHaveLength(2);
    stop();
    expect(f.cancel).toHaveBeenCalledTimes(2);
    await f.finish(0); await f.finish(1);
    expect(f.pending).toHaveLength(2);
    f.job.dispose(); f.client.dispose();
  });

  it("centres the bounded warm window on the AI observation rather than the beginning of a long album", () => {
    const review = pairFixture("long");
    review.incoming.pageCount = 400;
    const peer = review.candidates[0]!;
    peer.existing.pageCount = 400;
    peer.aiFinding = { ai: true, model: null, tokens: null, reason: "test", category: "review",
      pages: [{ side: "B", number: 315, peer: null, category: "review", confidence: 80, reason: "test" }] };
    const group = buildOverlapReviewGroup(review)!;
    const keys = comparisonKeys(group, group.editions, cachedFocus(review), 1300, {});
    expect(keys.some(k => k.page === 315 && k.side === "incoming")).toBe(true);
    expect(keys.some(k => k.page === 30)).toBe(false);
    expect(keys.length).toBeLessThanOrEqual(40);
  });
});
