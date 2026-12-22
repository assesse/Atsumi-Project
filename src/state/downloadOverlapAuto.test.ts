import { describe, expect, it } from "vitest";
import type { DownloadOverlapCandidate, DownloadOverlapReview } from "../api/contracts";
import { galleryId } from "../core/types";
import {
  buildStrictOverlapPlan,
  automaticUncensoredMerge,
  DOWNLOAD_OVERLAP_AUTO_REASON_CODE,
  DOWNLOAD_OVERLAP_AUTO_RULE_VERSION,
} from "./downloadOverlapAuto";

const candidate = (overrides: Partial<DownloadOverlapCandidate> = {}): DownloadOverlapCandidate => ({
  candidateId: "candidate-a",
  existing: { entryId: "entry-a", galleryId: galleryId(100), title: "A", artists: ["artist"], pageCount: 20 },
  existingFingerprint: "a".repeat(64),
  relation: "incoming_contains_existing",
  confidence: 0.99,
  matchedPages: 20,
  exactPages: 20,
  visualPages: 0,
  existingCoverage: 1,
  incomingCoverage: 0.8,
  existingUniquePages: 0,
  incomingUniquePages: 5,
  longestAlignedRun: 20,
  rank: 1,
  pagePairs: Array.from({ length: 20 }, (_, index) => ({
    incomingSourcePage: index + 1,
    existingSourcePage: index + 1,
    exactSha256: true,
    dHashDistance: 0,
    pHashDistance: 0,
    detailHashDistance: 0,
    edgeSimilarity: 1,
    visualSimilarity: 1,
    lowInformation: false,
  })),
  ...overrides,
});

const review = (candidates: DownloadOverlapCandidate[]): DownloadOverlapReview => ({
  reviewId: "review-a",
  entryId: "entry-b",
  incoming: { entryId: "entry-b", galleryId: galleryId(200), title: "B", artists: ["artist"], pageCount: 25 },
  revision: 4,
  state: "pending",
  profileVersion: 1,
  policyVersion: 1,
  incomingFingerprint: "b".repeat(64),
  candidates,
  createdAt: "2026-08-31T00:00:00Z",
  updatedAt: "2026-08-31T00:00:00Z",
});

describe("buildStrictOverlapPlan", () => {
  it("reserves both sides of a color difference even if a sibling could remove the incoming edition", () => {
    for (const flags of [{colorPending:true},{colorIncoming:true},{colorIncoming:false}]) {
      const color=candidate({...flags, existing:{...candidate().existing,title:"uncensored"}});
      const r=review([color,candidate({candidateId:"another"})]);
      expect(buildStrictOverlapPlan(r)).toBeNull();
      expect(automaticUncensoredMerge(r,color)).toBeNull();
    }
  });
  it("preserves the native one-way decision even if review page counts favor the other side", () => {
    const c = candidate({ existingUniquePages: 1, incomingUniquePages: 6, matchedPages: 19,
      relation: "partial_overlap", existing: { ...candidate().existing, language: "korean" },
      trustedMatch: true, editionChoice: { reason: "ai_containment", incoming: false, matchedBodyPages: 19,
        existingExtras: 1, incomingExtras: 6 } });
    const r = review([c]);
    r.incoming.language = "korean";
    const step = buildStrictOverlapPlan(r)!.steps[0]!;
    expect(step.action).toBe("remove_incoming");
    expect(JSON.parse(step.featureSnapshotJson).preferenceReason).toBe("ai_containment");
    c.trustedMatch = false;
    expect(buildStrictOverlapPlan(r)).toBeNull();
  });
  it("uses the validated native edition choice and counts afterwords separately", () => {
    const c = candidate({ existingUniquePages: 1, incomingUniquePages: 2, matchedPages: 19,
      relation: "translation_edition", existing: { ...candidate().existing, language: "korean" },
      trustedMatch: true, editionChoice: { reason: "uncensored", incoming: false, matchedBodyPages: 19,
        existingExtras: 1, incomingExtras: 2 } });
    const r = review([c]);
    r.incoming.pageCount = 21;
    r.incoming.language = "korean";
    c.existing.title = "Decensored";
    const plan = buildStrictOverlapPlan(r)!;
    expect(plan.winner).toBe("existing");
    expect(JSON.parse(plan.steps[0]!.featureSnapshotJson)).toMatchObject({
      preferenceReason:"uncensored", metrics:{matchedPages:19,existingExtras:1,incomingExtras:2},
    });
    c.editionChoice!.incomingExtras = 1;
    expect(buildStrictOverlapPlan(r)).toBeNull();
    r.incoming.pageCount = 20;
    c.editionChoice!.incoming = true;
    c.editionChoice!.reason = "readability";
    c.existing.title = "A";
    expect(buildStrictOverlapPlan(r)?.winner).toBe("incoming");
    c.trustedMatch = false;
    expect(buildStrictOverlapPlan(r)).toBeNull();
  });

  it.each([false, true])("uses the native one-to-one proof for all matched pages (AI %s)", ai => {
    const edge = candidate({ relation: "translation_edition", matchedPages: 19,
      existingUniquePages: 1, incomingUniquePages: 1, pagePairs: candidate().pagePairs.slice(0,19),
      exactPages: 19, confidence: .75, aiPairs: ai ? [[20, 20]] : [] });
    edge.existing.language = "korean";
    const data = review([edge]);
    data.incoming.pageCount = 20;
    data.incoming.language = edge.existing.language;
    expect(buildStrictOverlapPlan(data)).toBeNull();
    edge.trustedMatch = true;
    const plan = buildStrictOverlapPlan(data)!;
    expect(plan.winner).toBe("existing");
    expect(JSON.parse(plan.steps[0]!.featureSnapshotJson)).toMatchObject({
      decisionPath: "full_match", metrics: { matchedPages: 20, aiMatches: ai ? 1 : 0 },
    });
    data.incoming.title = "Uncensored";
    expect(buildStrictOverlapPlan(data)?.winner).toBe("incoming");
    data.incoming.language = null;
    expect(buildStrictOverlapPlan(data)).toBeNull();
  });
  it.each([
    { small: 7, extra: [1] }, { small: 24, extra: [1, 26] },
    { small: 6, extra: [1, 7] }, { small: 7, extra: [8, 9] },
  ])("checks the smaller edition in either direction for visual matches ($small pages, $extra)", ({ small, extra }) => {
    const large = small + extra.length;
    const pages = Array.from({ length: large }, (_, i) => i + 1).filter(page => !extra.includes(page));
    for (const incoming of [true, false]) {
      const c = candidate({
        relation: "translation_edition", matchedPages: small, exactPages: 0, visualPages: small,
        longestAlignedRun: small - 1, confidence: .88,
        existingCoverage: incoming ? 1 : small / large, incomingCoverage: incoming ? small / large : 1,
        existingUniquePages: incoming ? 0 : extra.length, incomingUniquePages: incoming ? extra.length : 0,
        existing: { ...candidate().existing, pageCount: incoming ? small : large, language: "korean", artists: ["Some_Artist"] },
        pagePairs: pages.map((page, index) => ({
          ...candidate().pagePairs[0]!, exactSha256: false,
          existingSourcePage: incoming ? index + 1 : page, incomingSourcePage: incoming ? page : index + 1,
        })),
      });
      const r = review([c]);
      r.incoming = { ...r.incoming, pageCount: incoming ? large : small, language: "korean", artists: ["some artist"] };
      expect(buildStrictOverlapPlan(r)?.winner).toBe(incoming ? "incoming" : "existing");
      for (const change of [{ language: null }, { language: "japanese" as const }, { artists: [] }, { artists: ["other"] }]) {
        expect(buildStrictOverlapPlan({ ...r, incoming: { ...r.incoming, ...change } })).toBeNull();
      }
      for (const change of [{ existingUniquePages: 1, incomingUniquePages: 1 }, { confidence: .84 },
        { pagePairs: c.pagePairs.slice(1) }, { pagePairs: c.pagePairs.slice().reverse() },
        { pagePairs: c.pagePairs.map((pair, i) => i ? pair : { ...pair, incomingSourcePage: 0 }) }]) {
        expect(buildStrictOverlapPlan({ ...r, candidates: [{ ...c, ...change }] })).toBeNull();
      }
    }
  });

  it("never automates when both editions have unique pages even above 95% coverage", () => {
    const c=candidate({relation:"near_equivalent",existingCoverage:.96,incomingCoverage:.96,existingUniquePages:1,incomingUniquePages:1});
    const r=review([c]);
    expect(buildStrictOverlapPlan(r)).toBeNull();
    expect(automaticUncensoredMerge(r,c)).toBeNull();
  });
  it("keeps an incoming edition only when it safely contains the existing edition", () => {
    const plan = buildStrictOverlapPlan(review([candidate()]));
    expect(plan?.winner).toBe("incoming");
    expect(plan?.steps).toMatchObject([{ action: "remove_existing_continue", candidateId: "candidate-a" }]);
    expect(plan?.summary).toBe("신규 B 유지 · 기존 #100 제외 (완전 포함)");
  });

  it("removes an incoming edition when one existing edition safely contains it", () => {
    const containingExisting = candidate({
      relation: "existing_contains_incoming",
      existing: { entryId: "entry-a", galleryId: galleryId(100), title: "A", artists: ["artist"], pageCount: 30 },
      existingCoverage: 5 / 6,
      incomingCoverage: 1,
      existingUniquePages: 5,
      incomingUniquePages: 0,
      matchedPages: 25,
      exactPages: 25,
      longestAlignedRun: 25,
      pagePairs: Array.from({ length: 25 }, (_, index) => ({
        incomingSourcePage: index + 1,
        existingSourcePage: index + 1,
        exactSha256: true,
        dHashDistance: 0,
        pHashDistance: 0,
        detailHashDistance: 0,
        edgeSimilarity: 1,
        visualSimilarity: 1,
        lowInformation: false,
      })),
    });
    const plan = buildStrictOverlapPlan(review([containingExisting]));
    expect(plan?.steps[0]?.action).toBe("remove_incoming");
    expect(plan?.summary).toBe("기존 #100 유지 · 신규 B 제외 (완전 포함)");
  });

  it("does not automate unsupported or predominantly low-information comparisons", () => {
    expect(buildStrictOverlapPlan(review([candidate({ relation: "partial_overlap" })]))).toBeNull();
    expect(buildStrictOverlapPlan(review([candidate({
      pagePairs: candidate().pagePairs.map((pair, index) => ({ ...pair, lowInformation: index < 6 })),
    })]))).toBeNull();
  });

  it("uses the 95% containment boundary and leaves page gaps over five for manual review", () => {
    expect(buildStrictOverlapPlan(review([candidate({ existingCoverage: 0.949 })]))).toBeNull();
    expect(buildStrictOverlapPlan(review([candidate({
      existing: { ...candidate().existing, pageCount: 19 },
    })]))).toBeNull();
  });

  it.each([true, false])("recognizes split 48/49 containment in a near pair (larger A: %s)", (largerA) => {
    const pairs = Array.from({ length: 48 }, (_, i) => {
      const page = i + 1;
      const shifted = page > 21 ? page + 1 : page;
      return {
        ...candidate().pagePairs[0]!, exactSha256: page <= 4,
        existingSourcePage: largerA ? shifted : page,
        incomingSourcePage: largerA ? page : shifted,
      };
    });
    const c = candidate({
      relation: "near_equivalent", confidence: .9551, matchedPages: 48, exactPages: 4, visualPages: 44,
      longestAlignedRun: 27, pagePairs: pairs,
      existing: { ...candidate().existing, pageCount: largerA ? 49 : 48 },
      existingCoverage: largerA ? 48 / 49 : 1, incomingCoverage: largerA ? 1 : 48 / 49,
      existingUniquePages: largerA ? 1 : 0, incomingUniquePages: largerA ? 0 : 1,
    });
    const r = review([c]);
    r.incoming = { ...r.incoming, pageCount: largerA ? 48 : 49 };
    const plan = buildStrictOverlapPlan(r)!;
    expect(plan.winner).toBe(largerA ? "existing" : "incoming");
    expect(JSON.parse(plan.steps[0]!.featureSnapshotJson)).toMatchObject({
      relation: "near_equivalent", decisionPath: "complete_containment",
    });
    for (const invalid of [
      { relation: "translation_edition" as const }, { relation: "partial_overlap" as const },
      { confidence: .84 }, { pagePairs: pairs.slice(1) },
      { existingCoverage: .949 }, { incomingCoverage: .949 },
      { existingUniquePages: 1, incomingUniquePages: 1 },
      { pagePairs: pairs.map((p, i) => ({ ...p, lowInformation: i < 13 })) },
      { pagePairs: pairs.map((p, i) => i === 21 ? pairs[20]! : p), longestAlignedRun: 47 },
      { pagePairs: pairs.map((p, i) => i === 47 ? { ...p, existingSourcePage: 50 } : p) },
    ]) {
      expect(buildStrictOverlapPlan({ ...r, candidates: [{ ...c, ...invalid }] })).toBeNull();
    }
  });

  it("automates near-equivalent editions and prefers an uncensored title marker", () => {
    const nearEquivalent = candidate({
      relation: "near_equivalent",
      existing: { ...candidate().existing, title: "Edition [Censored]", pageCount: 25 },
      existingCoverage: 1,
      incomingCoverage: 1,
      existingUniquePages: 0,
      incomingUniquePages: 0,
    });
    const incomingUncensored = review([nearEquivalent]);
    incomingUncensored.incoming = { ...incomingUncensored.incoming, title: "Edition [ＵＮＣＥＮＳＯＲＥＤ]" };
    expect(buildStrictOverlapPlan(incomingUncensored)?.winner).toBe("incoming");

    const unknownTitles = review([{ ...nearEquivalent, existing: { ...nearEquivalent.existing, title: "Edition" } }]);
    unknownTitles.incoming = { ...unknownTitles.incoming, title: "Edition" };
    expect(buildStrictOverlapPlan(unknownTitles)?.winner).toBe("existing");
  });

  it("merges uncensored contained editions before any ordinary removal, in both directions", () => {
    const value = review([candidate({ existing: { ...candidate().existing, title: "Chapter (decensored)" } })]);
    expect(buildStrictOverlapPlan(value)).toBeNull();
    expect(automaticUncensoredMerge(value, value.candidates[0]!)).toMatchObject({
      sourceSide: "existing", automation: true, excludeSource: true, sourcePages: Array.from({length:20},(_,i)=>i+1),
    });
    const c = candidate({ relation: "translation_edition", existing: {...candidate().existing, title:"A",pageCount:25},
      incomingCoverage: 1, existingCoverage:.8,incomingUniquePages:0,existingUniquePages:5 });
    const reverse = {...review([c]),incoming:{...value.incoming,title:"Chapter (decensored)",pageCount:20}};
    expect(buildStrictOverlapPlan(reverse)).toBeNull();
    expect(automaticUncensoredMerge(reverse,c)?.sourceSide).toBe("incoming");
    expect(automaticUncensoredMerge(reverse,{...c, incomingUniquePages:1})).toBeNull();
    expect(automaticUncensoredMerge(reverse,{...c, confidence:.84})).toBeNull();
    expect(automaticUncensoredMerge(reverse,{...c, existing:{...c.existing,title:"Already (decensored)"}})).toBeNull();
  });

  it("keeps uncertain size or containment evidence on the manual-review path", () => {
    const omnibusReview = (overrides: Partial<DownloadOverlapCandidate>) => {
      const value = review([candidate({
        existing: { ...candidate().existing, title: "Chapter [Uncensored]" },
        incomingCoverage: 1 / 3,
        incomingUniquePages: 40,
        ...overrides,
      })]);
      value.incoming = { ...value.incoming, title: "Collected [Censored]", pageCount: 60 };
      return value;
    };

    expect(buildStrictOverlapPlan(omnibusReview({ existingCoverage: 0.979 }))).toBeNull();
    expect(buildStrictOverlapPlan(omnibusReview({ confidence: 0.849 }))).toBeNull();
    expect(buildStrictOverlapPlan(omnibusReview({ existingUniquePages: 1 }))).toBeNull();
    expect(buildStrictOverlapPlan(omnibusReview({
      pagePairs: candidate().pagePairs.map((pair, index, pairs) => index === pairs.length - 1
        ? { ...pair, incomingSourcePage: pairs[index - 1]!.incomingSourcePage }
        : pair),
    }))).toBeNull();
    expect(buildStrictOverlapPlan(omnibusReview({
      existing: { ...candidate().existing, title: "Chapter [Uncensored]", pageCount: 45 },
      matchedPages: 20,
      exactPages: 20,
      longestAlignedRun: 20,
    }))).toBeNull();
  });

  it("accepts the observed clear-containment floor from prior manual classifications", () => {
    const pagePairs = Array.from({ length: 12 }, (_, index) => ({
      incomingSourcePage: index + 1,
      existingSourcePage: index + 1,
      exactSha256: index < 4,
      dHashDistance: index < 4 ? 0 : 2,
      pHashDistance: index < 4 ? 0 : 3,
      detailHashDistance: index < 4 ? 0 : 3,
      edgeSimilarity: index < 4 ? 1 : 0.98,
      visualSimilarity: index < 4 ? 1 : 0.98,
      lowInformation: false,
    }));
    const observed = review([candidate({
      existing: {
        ...candidate().existing,
        title: "Chapter [Decensored]",
        pageCount: 12,
      },
      confidence: 0.8646,
      matchedPages: 12,
      exactPages: 4,
      visualPages: 8,
      existingCoverage: 1,
      incomingCoverage: 0.6,
      existingUniquePages: 0,
      incomingUniquePages: 8,
      longestAlignedRun: 4,
      pagePairs,
    })]);
    observed.incoming = {
      ...observed.incoming,
      title: "Collected Edition [Censored]",
      pageCount: 20,
    };

    expect(buildStrictOverlapPlan(observed)).toBeNull();
    expect(automaticUncensoredMerge(observed, observed.candidates[0]!)).toMatchObject({sourceSide:"existing",automation:true});
  });

  it("covers the observed short, split-run, and asymmetric 100% containment cases", () => {
    const visualPairs = (count: number) => Array.from({ length: count }, (_, index) => ({
      incomingSourcePage: index + 1,
      existingSourcePage: index + 1,
      exactSha256: false,
      dHashDistance: 2,
      pHashDistance: 3,
      detailHashDistance: 3,
      edgeSimilarity: 0.98,
      visualSimilarity: 0.98,
      lowInformation: false,
    }));

    const fanbox = review([candidate({
      existing: { ...candidate().existing, galleryId: galleryId(1779804), pageCount: 4 },
      confidence: 0.8563517205886663,
      matchedPages: 4,
      exactPages: 0,
      visualPages: 4,
      incomingCoverage: 4 / 67,
      incomingUniquePages: 63,
      longestAlignedRun: 4,
      pagePairs: visualPairs(4),
    })]);
    fanbox.incoming = { ...fanbox.incoming, galleryId: galleryId(1585943), pageCount: 67 };
    expect(buildStrictOverlapPlan(fanbox)).toMatchObject({
      winner: "incoming",
      steps: [{ action: "remove_existing_continue" }],
    });

    const existingCompilation = review([candidate({
      relation: "existing_contains_incoming",
      existing: { ...candidate().existing, galleryId: galleryId(1900461), pageCount: 23 },
      confidence: 0.9063787097116464,
      matchedPages: 7,
      exactPages: 0,
      visualPages: 7,
      existingCoverage: 7 / 23,
      incomingCoverage: 1,
      existingUniquePages: 16,
      incomingUniquePages: 0,
      longestAlignedRun: 2,
      pagePairs: visualPairs(7),
    })]);
    existingCompilation.incoming = {
      ...existingCompilation.incoming,
      galleryId: galleryId(1890795),
      pageCount: 7,
    };
    expect(buildStrictOverlapPlan(existingCompilation)).toMatchObject({
      winner: "existing",
      steps: [{ action: "remove_incoming" }],
    });

    const largerCensored = review([candidate({
      existing: {
        ...candidate().existing,
        galleryId: galleryId(3809665),
        title: "Nightingale (decensored)",
        pageCount: 5,
      },
      confidence: 0.9398954950618024,
      matchedPages: 5,
      exactPages: 1,
      visualPages: 4,
      incomingCoverage: 5 / 9,
      incomingUniquePages: 4,
      longestAlignedRun: 5,
      pagePairs: visualPairs(5).map((pair, index) => ({ ...pair, exactSha256: index === 0 })),
    })]);
    largerCensored.incoming = {
      ...largerCensored.incoming,
      galleryId: galleryId(1860999),
      title: "Nightingale",
      pageCount: 9,
    };
    expect(buildStrictOverlapPlan(largerCensored)).toBeNull();
    expect(automaticUncensoredMerge(largerCensored, largerCensored.candidates[0]!)).toMatchObject({sourceSide:"existing"});
  });

  it("removes independently proven candidates and leaves uncertain comparisons pending", () => {
    const second = candidate({
      candidateId: "candidate-c",
      existing: { entryId: "entry-c", galleryId: galleryId(300), title: "C", artists: ["artist"], pageCount: 20 },
      existingFingerprint: "c".repeat(64),
      rank: 2,
    });
    expect(buildStrictOverlapPlan(review([candidate(), second]))?.steps).toHaveLength(2);
    expect(buildStrictOverlapPlan(review([candidate(), { ...second, relation: "partial_overlap" }]))).toMatchObject({
      winner: "incoming",
      steps: [{ candidateId: "candidate-a" }],
      pendingCandidateCount: 2,
      remainingCandidateCount: 1,
      isPartial: true,
    });
  });

  it("preserves an existing witness without removing other candidates in a mixed review", () => {
    const contained = candidate({
      existing: { ...candidate().existing, title: "Chapter", pageCount: 20 },
      incomingCoverage: 1 / 3,
      incomingUniquePages: 40,
    });
    const competingEdition = candidate({
      candidateId: "candidate-c",
      relation: "near_equivalent",
      existing: {
        ...candidate().existing,
        entryId: "entry-c",
        galleryId: galleryId(300),
        title: "Collected Edition [Uncensored]",
        pageCount: 60,
      },
      existingFingerprint: "c".repeat(64),
      existingCoverage: 1,
      incomingCoverage: 1,
      existingUniquePages: 0,
      incomingUniquePages: 0,
      rank: 2,
    });
    const mixed = review([contained, competingEdition]);
    mixed.incoming = { ...mixed.incoming, title: "Collected Edition [Censored]", pageCount: 60 };

    expect(buildStrictOverlapPlan(mixed)).toMatchObject({
      winner: "existing", steps: [{ action: "remove_incoming", candidateId: "candidate-c" }],
      isPartial: false,
    });
  });

  it("handles the 3103029 exact duplicate even with the unrelated partial 3208280 candidate", () => {
    const exact = candidate({
      existing: { ...candidate().existing, galleryId: galleryId(3103020), pageCount: 13 },
      relation: "near_equivalent", confidence: 1, matchedPages: 13, exactPages: 13,
      existingCoverage: 1, incomingCoverage: 1, existingUniquePages: 0, incomingUniquePages: 0,
      longestAlignedRun: 13, pagePairs: candidate().pagePairs.slice(0, 13),
    });
    const partial = candidate({
      candidateId: "candidate-3208280", rank: 2,
      existing: { ...candidate().existing, entryId: "entry-3208280", galleryId: galleryId(3208280), pageCount: 7 },
      relation: "partial_overlap", confidence: 0.6572022699991891, matchedPages: 6, exactPages: 0, visualPages: 6,
      existingCoverage: 6 / 7, incomingCoverage: 6 / 13, existingUniquePages: 1, incomingUniquePages: 7,
      longestAlignedRun: 6, pagePairs: candidate().pagePairs.slice(0, 6),
    });
    const observed = review([exact, partial]);
    observed.incoming = { ...observed.incoming, galleryId: galleryId(3103029), pageCount: 13 };
    expect(buildStrictOverlapPlan(observed)).toMatchObject({
      winner: "existing", steps: [{ action: "remove_incoming", candidateId: "candidate-a" }],
      pendingCandidateCount: 2, remainingCandidateCount: 0,
    });
  });

  it("never uses the incoming album itself or an already removed candidate as a preservation witness", () => {
    const self = candidate({
      relation: "near_equivalent", incomingCoverage: 1,
      existing: { ...candidate().existing, galleryId: galleryId(200), pageCount: 25 },
    });
    expect(buildStrictOverlapPlan(review([self]))).toBeNull();
    expect(buildStrictOverlapPlan(review([{ ...self, existing: { ...self.existing, galleryId: galleryId(100) }, decision: "existing_removed" }]))).toBeNull();
  });

  it("handles 2775264 through its complete 3003760 witness despite a separate translation candidate", () => {
    const compilation = candidate({
      existing: { ...candidate().existing, galleryId: galleryId(3003760), pageCount: 155 },
      relation: "existing_contains_incoming", confidence: 0.8769347622483706,
      matchedPages: 9, exactPages: 0, visualPages: 9, existingCoverage: 9 / 155,
      incomingCoverage: 1, existingUniquePages: 146, incomingUniquePages: 0, longestAlignedRun: 9,
      pagePairs: candidate().pagePairs.slice(0, 9).map((pair, index) => ({
        ...pair, exactSha256: false, existingSourcePage: 83 + index,
      })),
    });
    const translation = candidate({
      candidateId: "translation-3118349", rank: 2,
      existing: { ...candidate().existing, entryId: "entry-3118349", galleryId: galleryId(3118349), pageCount: 9 },
      relation: "translation_edition", confidence: 0.8995066114866955,
      matchedPages: 8, exactPages: 0, visualPages: 8, existingCoverage: 8 / 9, incomingCoverage: 8 / 9,
      existingUniquePages: 1, incomingUniquePages: 1, longestAlignedRun: 8,
      pagePairs: candidate().pagePairs.slice(0, 8),
    });
    const observed = review([compilation, translation]);
    observed.incoming = { ...observed.incoming, galleryId: galleryId(2775264), pageCount: 9 };
    const plan = buildStrictOverlapPlan(observed);
    expect(plan).toMatchObject({ winner: "existing", steps: [{ candidateId: "candidate-a", action: "remove_incoming" }] });
    expect(JSON.parse(plan!.steps[0]!.featureSnapshotJson)).toMatchObject({ decisionPath: "complete_containment" });
  });
});
