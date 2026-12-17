import { afterEach, describe, expect, it } from "vitest";
import { initialAiView, type ReadingRow } from "./ai";
import { countImages, firstBatch, leadSeconds, readingDue, recordPairDuration } from "./readabilityTiming";

afterEach(() => {
  for (const id of ["m1", "m2", "local"]) localStorage.removeItem("atsumi.overlapAi.duration.v1." + id);
});

describe("reading notification timing", () => {
  it("estimates only a sendable batch within both limits", () => {
    const rows = Array.from({ length: 15 }, (_, i): ReadingRow => ({
      candidateId: String(i), reviewId: "r" + i, a: 2*i, b: 2*i+1,
      samples: i === 2 ? [[2, 3]] : [[3, 4], [5, 6]],
    }));
    const selected = firstBatch(rows, initialAiView.options);
    expect(countImages(rows)).toBe(58);
    expect(selected.size).toBe(5);
    expect(countImages(rows.filter(row => selected.has(row.candidateId)))).toBe(18);
    expect(leadSeconds(selected.size, "m1", true)).toBe(41);
    expect(leadSeconds(selected.size, "m1", false)).toBe(25);
    expect(firstBatch(rows, { ...initialAiView.options, requests: 2 }).size).toBe(2);
    expect([...firstBatch(rows, { ...initialAiView.options, images: 2 })]).toEqual(["2"]);
  });
  it("learns model and local times independently, skipping invalid measurements", () => {
    recordPairDuration(24_000, 2, "m1");
    recordPairDuration(2_000, 1);
    recordPairDuration(0, 0, "m1");
    recordPairDuration(NaN, 1);
    expect(leadSeconds(3, "m1", true)).toBe(42);
    expect(leadSeconds(3, "m1", false)).toBe(36);
    expect(leadSeconds(3, "m2", true)).toBe(21);
    recordPairDuration(2000, 1, "m1");
    expect(leadSeconds(1, "m1", false)).toBe(9);
  });
  it("waits for reliable whole-queue ETA or observed idle", () => {
    const queue = {globalActive: 4, etaSeconds: 41, recentCompleted: 3};
    expect(readingDue(queue, 41)).toBe(true);
    expect(readingDue(queue, 40)).toBe(false);
    expect(readingDue({...queue, recentCompleted: 2}, 41)).toBe(false);
    for (const etaSeconds of [null, 0, -1, NaN]) {
      expect(readingDue({...queue, etaSeconds}, 41)).toBe(false);
    }
    expect(readingDue(null, 41)).toBe(false);
    expect(readingDue({...queue, globalActive: 0, etaSeconds: null}, 41)).toBe(true);
  });
});
