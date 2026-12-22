import { describe, expect, it } from "vitest";
import { overlapReviewPageThumbnailKey } from "./model";
import { ReviewPageCache } from "./reviewPageCache";

const page = (n: number, revision = 1) => overlapReviewPageThumbnailKey("r", "c", revision, "incoming", n);
const image = (size: number) => ({blob:new Blob([new Uint8Array(size)]), width:1024, height:800});

describe("comparison image buffer", () => {
  it("keeps 400 recent pages and evicts the least recently visited one on the 401st", () => {
    const cache = new ReviewPageCache();
    for (let i = 1; i <= 400; i++) cache.put(page(i), image(32));
    expect(cache.get(page(1))).toBeDefined();
    cache.put(page(401), image(32));
    expect(cache.has(page(2))).toBe(false);
    expect(cache.has(page(1))).toBe(true);
    expect(cache.has(page(401))).toBe(true);
    expect(cache.has(page(401, 2))).toBe(false);
  });
  it("bounds encoded bytes even when replacing an entry or receiving a very large file", () => {
    const cache = new ReviewPageCache(400, 10);
    cache.put(page(1),image(6));cache.put(page(1),image(4));cache.put(page(2),image(6));
    expect(cache.has(page(1))).toBe(true);
    cache.put(page(3),image(11));expect(cache.has(page(3))).toBe(false);
    cache.put(page(4),image(5));expect(cache.has(page(1))).toBe(false);
    expect(cache.has(page(2))).toBe(false);expect(cache.has(page(4))).toBe(true);
  });
});
