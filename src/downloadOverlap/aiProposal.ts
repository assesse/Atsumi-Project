import type { DownloadOverlapCandidate, DownloadOverlapPagePair, DownloadOverlapReview } from "../api/contracts";
import { editionPreference } from "../state/downloadOverlapAuto";
import { scenePairs, type AiRow } from "./ai";
import { keepEditions, type EditionDispositions } from "./editionDisposition";
import { emptyMergeSelection, mergeOutputPages, type MergeSelection, type MergeSide } from "./mergeSelection";

export type Proposal = { modes: EditionDispositions; pages: MergeSelection; reason: string };
const sides = ["existing", "incoming"] as const;
const opposite = (side: MergeSide) => side === "existing" ? "incoming" : "existing";
const name = (side: MergeSide) => side === "existing" ? "A" : "B";
const both = (reason: string): Proposal => ({ modes: keepEditions(), pages: emptyMergeSelection(), reason });

export function cachedFocus(review: DownloadOverlapReview, candidateId?: string): AiRow | undefined {
  if (review.state !== "pending") return;
  const saved = review.candidates.filter(c => !c.decision && c.aiFinding?.ai);
  const candidate = candidateId ? saved.find(c => c.candidateId === candidateId)
    : saved.find(c => c.aiFinding?.category === "review") ?? saved[0];
  return candidate && savedFinding(review, candidate);
}

/** Historical evidence can label columns, but cannot supply an editable proposal. */
export function savedFinding(review: DownloadOverlapReview, candidate: DownloadOverlapCandidate): AiRow | undefined {
  if (review.state === "stale" || candidate.personalCategory || candidate.personalScene || !candidate.aiFinding?.ai) return;
  return {
    ...candidate.aiFinding, reviewId: review.reviewId, revision: review.revision,
    candidateId: candidate.candidateId, a: candidate.existing.galleryId, b: review.incoming.galleryId,
    aUnique: candidate.existingUniquePages, bUnique: candidate.incomingUniquePages,
    matched: candidate.matchedPages,
  };
}

/** A proposal never authorizes a decision. Only a verified extra or a directly
 * paired scene may be omitted. Keep every unresolved page in the proposed output. */
export function proposeEditions(
  row: AiRow, review: DownloadOverlapReview, candidate: DownloadOverlapCandidate,
  pairs: readonly DownloadOverlapPagePair[], canMerge: boolean,
): Proposal | undefined {
  if (candidate.colorIncoming !== undefined || candidate.colorPending) return;
  if (!row.ai || row.originalCategory || !row.pages.length || review.state !== "pending" || candidate.decision
    || review.reviewId !== row.reviewId || review.revision !== row.revision
    || candidate.candidateId !== row.candidateId || candidate.existing.galleryId !== row.a
    || review.incoming.galleryId !== row.b || row.a === row.b || !row.matched
    || candidate.matchedPages !== row.matched || row.aUnique !== candidate.existingUniquePages
    || row.bUnique !== candidate.incomingUniquePages || row.matched !== candidate.pagePairs.length) return;
  const a = candidate.existing, b = review.incoming;
  if (a.pageCount !== row.matched + row.aUnique || b.pageCount !== row.matched + row.bUnique) return;
  const covered = { existing: new Set<number>(), incoming: new Set<number>() };
  const counts = { existing: a.pageCount, incoming: b.pageCount };
  const add = (side: MergeSide, page: number) => {
    if (!Number.isInteger(page) || page < 1 || page > counts[side] || covered[side].has(page)) return false;
    covered[side].add(page);
    return true;
  };
  for (const p of pairs) {
    if (!add("existing", p.existingSourcePage) || !add("incoming", p.incomingSourcePage)) return;
  }
  const scenes = scenePairs(row);
  const important = emptyMergeSelection();
  const uncertain = {existing: false, incoming: false};
  let variant = false;
  for (const p of row.pages) {
    const side = p.side === "A" ? "existing" : "incoming";
    if ((p.side !== "A" && p.side !== "B") || !add(side, p.number)
      || !Number.isInteger(p.confidence) || p.confidence < 0 || p.confidence > 100) return;
    if (p.category === "extra" && p.confidence >= 85 && p.peer === null) continue;
    if (scenes.some(scene => (side === "existing" ? scene.a : scene.b) === p.number)) {
      variant ||= p.category === "variant";
      continue;
    }
    important[side].push(p.number);
    if (p.category !== "exclusive" || p.confidence < 85) uncertain[side] = true;
  }
  if (sides.some(side => covered[side].size !== counts[side])) return;
  if (a.language && b.language && a.language !== b.language) return both("언어가 다름");
  if (uncertain.existing && uncertain.incoming) return both("양쪽 모두 확인 필요");
  const unA = editionPreference(a) === "uncensored", unB = editionPreference(b) === "uncensored";
  const choice = candidate.editionChoice;
  const hasA = important.existing.length > 0, hasB = important.incoming.length > 0;
  let target: MergeSide;
  if (unA !== unB) target = unA ? "existing" : "incoming";
  else if (variant && !choice) return both("표현 차이 확인");
  else if (hasA !== hasB) target = hasA ? "existing" : "incoming";
  else if (choice) target = choice.incoming ? "incoming" : "existing";
  else if (!hasA && !hasB) return both("가독성 확인");
  else if (uncertain.existing !== uncertain.incoming) target = uncertain.existing ? "existing" : "incoming";
  else target = important.existing.length > important.incoming.length ? "existing" : "incoming";

  const source = opposite(target);
  const modes = keepEditions(), pages = emptyMergeSelection();
  if (!important[source].length) {
    modes[source] = "remove";
    const reason = unA !== unB ? "무검열 우선" : uncertain[target] ? name(target) + " 확인할 쪽 보존"
      : important[target].length ? name(target) + " 고유 장면 보존" : "본문 전체 대응";
    return { modes, pages, reason };
  }
  if (!canMerge || important[source].length > 4000) return both("고유 장면 보존");
  modes[source] = "partial";
  pages[source] = important[source].sort((x, y) => x - y);
  try {
    mergeOutputPages(candidate, b.pageCount, { sourceSide: source, selectedPages: pages });
  } catch { return both("페이지 순서 확인"); }
  return { modes, pages, reason: name(source) + (uncertain[source] ? " 확인할 쪽 포함" : " 고유 장면 추가") };
}
