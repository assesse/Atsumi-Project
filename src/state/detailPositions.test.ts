import { beforeEach, describe, expect, it } from "vitest";
import { adjacentPreviewPages, readDetailPositions, saveDetailPosition } from "./detailPositions";
beforeEach(() => sessionStorage.clear());
describe("bounded detail navigation memory", () => {
  it("orders twelve neighbors on either side by distance, skipping visible and blank slots", () => {
    expect(adjacentPreviewPages(20,20,40)).toHaveLength(24);
    expect(adjacentPreviewPages(20,21,40).slice(0,6)).toEqual([22,19,23,18,24,17]);
    expect(adjacentPreviewPages(5,6,20,2,true)).toEqual([4,7,3,8]);
    expect(adjacentPreviewPages(1,1,2)).toEqual([2]);
    expect(adjacentPreviewPages(20,20,20).slice(0,3)).toEqual([19,18,17]);
    expect(adjacentPreviewPages(0,0,2)).toEqual([]);
  });
  it("preserves both preview and scroll and retains at most 96 recently touched albums", () => {
    for(let id=1;id<=120;id++) saveDetailPosition(id,{previewStart:10});
    saveDetailPosition(120,{scrollTop:450});
    expect(readDetailPositions().size).toBe(96);
    expect(readDetailPositions().has(1)).toBe(false);
    expect(readDetailPositions().get(120)).toEqual({previewStart:10,scrollTop:450});
  });
});
