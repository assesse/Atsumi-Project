import { describe, expect, it } from "vitest";
import {
  applyGalleryIdBoundFromCard,
  extractGalleryIdFilters,
  extractPrimaryGalleryIdRange,
  formatGalleryIdRangeBadge,
  formatGalleryIdRangeToken,
  matchesGalleryIdRangeFilter,
  parseGalleryIdRangeToken,
  replaceGalleryIdRangeInQuery,
} from "./galleryIdRange";

describe("galleryIdRange", () => {
  it("parses open, closed, reversed, operator, and negated id range tokens", () => {
    const openMin = parseGalleryIdRangeToken("id:2000000..")!;
    expect(openMin).toEqual({ min: 2_000_000, negative: false });
    expect(matchesGalleryIdRangeFilter(2_000_000, openMin)).toBe(true);
    expect(matchesGalleryIdRangeFilter(4_367_066, openMin)).toBe(true);
    expect(matchesGalleryIdRangeFilter(1_999_999, openMin)).toBe(false);

    const openMax = parseGalleryIdRangeToken("id:..#2,500,000")!;
    expect(openMax).toEqual({ max: 2_500_000, negative: false });
    expect(matchesGalleryIdRangeFilter(8_035, openMax)).toBe(true);
    expect(matchesGalleryIdRangeFilter(2_500_001, openMax)).toBe(false);

    expect(parseGalleryIdRangeToken("id:3000000..1500000")).toEqual({
      min: 1_500_000,
      max: 3_000_000,
      negative: false,
    });
    expect(parseGalleryIdRangeToken("id:>100")).toEqual({ min: 101, negative: false });
    expect(parseGalleryIdRangeToken("id:<100")).toEqual({ max: 99, negative: false });
    expect(parseGalleryIdRangeToken("-id:..1500000")).toEqual({ max: 1_500_000, negative: true });
    expect(parseGalleryIdRangeToken("id:..")).toBeNull();
    expect(parseGalleryIdRangeToken("artist:foo")).toBeNull();
  });

  it("extracts, replaces, and formats open-ended tokens without disturbing other search terms", () => {
    const extracted = extractGalleryIdFilters("artist:alpha id:1500000.. -id:..1000000 sunlit");
    expect(extracted.filters).toHaveLength(2);
    expect(extracted.remainingText).toBe("artist:alpha sunlit");

    expect(extractPrimaryGalleryIdRange("artist:alpha id:1500000.. -id:..1000000")).toEqual({ min: 1_500_000 });
    expect(replaceGalleryIdRangeInQuery("artist:alpha id:100..200 -id:..50", { min: 2_000_000 })).toBe(
      "artist:alpha -id:..50 id:2000000..",
    );
    expect(replaceGalleryIdRangeInQuery("artist:alpha id:100..200", {})).toBe("artist:alpha");
    expect(formatGalleryIdRangeToken({ min: 1_500_000, max: 2_500_000 })).toBe("id:1500000..2500000");
    expect(formatGalleryIdRangeBadge({ min: 2_000_000 })).toBe("#200만~최신");
    expect(formatGalleryIdRangeBadge({ max: 2_500_000 })).toBe("처음~#250만");
  });

  it("combines card-based min/max bounds smartly when compatible", () => {
    const afterMin = applyGalleryIdBoundFromCard("artist:alpha", 1_500_000, "min");
    expect(afterMin).toBe("artist:alpha id:1500000..");
    const withMax = applyGalleryIdBoundFromCard(afterMin, 2_500_000, "max");
    expect(withMax).toBe("artist:alpha id:1500000..2500000");
    const incompatibleMax = applyGalleryIdBoundFromCard(afterMin, 1_000_000, "max");
    expect(incompatibleMax).toBe("artist:alpha id:..1000000");
  });
});
