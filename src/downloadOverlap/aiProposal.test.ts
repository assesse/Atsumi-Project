import { describe, expect, it } from "vitest";
import { pairFixture } from "../test/overlapReviewFixture";
import { aiSuggestion, type AiRow, type Category } from "./ai";
import { cachedFocus, proposeEditions } from "./aiProposal";
import { mergeOutputPages } from "./mergeSelection";
import { planEditionDisposition } from "./editionDisposition";

function fixture(a: Category[], b: Category[]) {
  const review = pairFixture();
  const edge = review.candidates[0]!;
  edge.existing.pageCount = 4 + a.length;
  edge.existingUniquePages = a.length;
  review.incoming.pageCount = 4 + b.length;
  edge.incomingUniquePages = b.length;
  const pages = (input: Category[], side: "A"|"B") => input.map((category, i) => ({
    side, category, number: i + 5, confidence: category === "review" ? 72 : 95, reason: "확인", peer: null,
  }));
  edge.aiFinding = { category:"review", ai:true, reason:"확인 필요", model:"fixture", tokens:77,
    pages:[...pages(a,"A"), ...pages(b,"B")] };
  const row = cachedFocus(review)!;
  const proposal = (value: AiRow = row, merge = true) => proposeEditions(value,review,edge,edge.pagePairs,merge);
  return { row, review, edge, proposal };
}

describe("manual edition proposal from existing evidence", () => {
  it("preserves unresolved scenes and removes only an accounted-for peer", () => {
    const a = fixture(["review"], ["extra","extra"]);
    expect(a.proposal()?.modes).toEqual({existing:"keep",incoming:"remove"});
    expect(aiSuggestion(a.row)).toBe("A 5쪽 보존");
    expect(fixture(["extra"],["review"]).proposal()?.modes).toEqual({existing:"remove",incoming:"keep"});
    expect(fixture([],["exclusive"]).proposal()?.modes).toEqual({existing:"remove",incoming:"keep"});
  });
  it("keeps both when both sides have uncertain material, conflicting editions or no merge option", () => {
    const f = fixture(["extra"], ["review"]);
    f.row.pages[0]!.confidence = 84;
    expect(f.proposal()?.modes).toEqual({existing:"keep",incoming:"keep"});
    const other = fixture(["review"],["exclusive"]);
    expect(other.proposal(other.row,false)?.modes).toEqual({existing:"keep",incoming:"keep"});
    other.edge.existing.language="korean";
    other.review.incoming.language="japanese";
    expect(other.proposal()?.modes).toEqual({existing:"keep",incoming:"keep"});
  });
  it("selects only donor originals and never adds reciprocal scenes or adverts", () => {
    const f = fixture(["exclusive","extra","same"], ["review","same"]);
    f.row.pages[2]!.peer = 6;
    f.row.pages[4]!.peer = 7;
    const draft = f.proposal()!;
    expect(draft.modes).toEqual({existing:"partial",incoming:"keep"});
    expect(draft.pages).toEqual({existing:[5],incoming:[]});
    const plan = planEditionDisposition(draft.modes, draft.pages, "incoming");
    if(plan.kind !== "merge") throw Error("missing merge");
    const output = mergeOutputPages(f.edge,f.review.incoming.pageCount,plan);
    expect(output.filter(p=>p.side==="existing")).toEqual([{side:"existing",page:5}]);
    expect(output.some(p=>p.side==="incoming" && p.page===5)).toBe(true);
  });
  it("respects the uncensored source without dropping an uncertain page from the peer", () => {
    const f = fixture(["extra"],["review","extra"]);
    f.edge.existing.title = "Uncensored";
    expect(f.proposal()).toMatchObject({modes:{existing:"keep",incoming:"partial"},pages:{existing:[],incoming:[5]}});
  });
  it("does not invent a winner when readability or a variant still needs review", () => {
    const f = fixture(["variant"],["variant"]);
    f.row.pages.forEach(page => { page.peer=5; page.confidence=98; });
    expect(f.proposal()?.modes).toEqual({existing:"keep",incoming:"keep"});
    f.edge.editionChoice={incoming:true,reason:"readability",matchedBodyPages:5,existingExtras:0,incomingExtras:0};
    expect(f.proposal()?.modes).toEqual({existing:"remove",incoming:"keep"});
  });
  it("blocks incomplete, stale, relabelled or conflicting evidence and finished reviews", () => {
    const f=fixture(["review"],["extra"]);
    for (const patch of [{pages:[]},{revision:50},{candidateId:"other"},{matched:5},{ai:false},{originalCategory:"review" as const},
      {pages:f.row.pages.slice(0,1)}, {pages:[...f.row.pages,f.row.pages[0]!]},{pages:[{...f.row.pages[0]!,number:3},f.row.pages[1]!]}]) {
      expect(f.proposal({...f.row,...patch})).toBeUndefined();
    }
    expect(aiSuggestion({...f.row,pages:[]})).toContain("추천 보류");
    f.edge.decision="keep_both";
    expect(f.proposal()).toBeUndefined();
    expect(cachedFocus(f.review)).toBeUndefined();
  });
});
