import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { DownloadOverlapDecisionRequest, DownloadOverlapMergeRequest, DownloadOverlapPagePair } from "../api/contracts";
import type { AiRow } from "../downloadOverlap/ai";
import { proposeEditions, savedFinding } from "../downloadOverlap/aiProposal";
import type { ThumbnailClient } from "../thumbnail";
import { useMatchedPagePrefetch } from "../downloadOverlap/useMatchedPagePrefetch";
import { withScenePairs, comparisonColumnKind, buildGroupAlignment, groupEditionStatus, relationDisplayPairs, visibleGroupRelations, type GroupEdition, type OverlapReviewGroup } from "../downloadOverlap/groupReview";
import { emptyMergeSelection, mergeOutputPages, selectMergePages, type MergeSelection } from "../downloadOverlap/mergeSelection";
import { keepEditions, planEditionDisposition, type EditionDisposition, type EditionDispositions } from "../downloadOverlap/editionDisposition";
import { type EditionBatchHandler, type EditionBatchProgress } from '../downloadOverlap/editionBatch';
import { planGroupEditionBatch } from '../downloadOverlap/groupEditionDisposition';
import { FluentIcon } from "./FluentIcon";
import "./OverlapGroupReview.css";
import { useDifferenceNavigation } from "./DifferenceNavigator";
import { routeOverlapWheel } from "./overlapReviewViewport";
import { comparisonColumns, comparisonLabelWidth, comparisonPageWidth, focusedColumn, initialEditions } from "../downloadOverlap/comparisonPrefetch";
import { useComparisonReady } from "../downloadOverlap/useComparisonReady";
import type { ComparisonHandoff } from "../downloadOverlap/useNextComparison";
import { useGroupPageEvidence, type PageEvidenceLoader } from "../downloadOverlap/useGroupPageEvidence";

type Side = DownloadOverlapMergeRequest["sourceSide"];
export type GroupPageSelection = {
  evidence: string; reviewId: string; reviewRevision: number; candidateId: string;
  pages: MergeSelection; anchor: { side: Side; page: number };
};
export type GroupPageRender = {
  edition: GroupEdition; side: Side; page?: number; pair?: DownloadOverlapPagePair; index: number;
  label: string; displayMatch: { advice?: { label: string; detail: string; category: string }; matched: boolean; ai?: boolean; scene?: boolean; extra?: boolean; partial?: boolean; reordered?: boolean; counterparts?: string[]; pending?: boolean; unverified?: boolean }; selection?: GroupPageSelection; canSelect: boolean;
  onToggle: (side: Side, page: number, pair?: DownloadOverlapPagePair, range?: boolean) => void;
};
type KeeperDraft = { evidence: string; mode: EditionDisposition; pages: number[]; anchor?: number };
export type GroupReviewDraft = {
  keeper?: KeeperDraft;
  shown: string[]; activeKey: string | null;
  selections: Record<string, GroupPageSelection>;
  dispositions: Record<string, { evidence: string; modes: EditionDispositions }>;
  excludeOverrides: Record<string, boolean>;
  visibility: { matched: boolean; ai: boolean; unique: boolean };
};
type Props = {
  thumbnailClient?: ThumbnailClient;
  record?: { overview: ReactNode; evidence: ReactNode; labels: Record<Side, string> };
  focusCandidate?: string;
  aiFocus?: AiRow;
  initialDraft?: GroupReviewDraft;
  onDraftChange?: (draft: GroupReviewDraft) => void;
  loadPageEvidence?: PageEvidenceLoader;
  handoff?: ComparisonHandoff;
  suspended?: boolean;
  group: OverlapReviewGroup; disabled: boolean; loading: boolean;
  progress?: { completed: number; total: number; failure?: string; completedKeys?: string[]; failedKey?: string };
  renderPage: (props: GroupPageRender) => ReactNode;
  renderCover: (edition: GroupEdition, keeper?: boolean) => ReactNode;
  onClearPreview: () => void;
  onApply?: (keys: string[]) => void;
  onApplyEditions?: EditionBatchHandler;
  onDecision?: (request: DownloadOverlapDecisionRequest) => void;
  onMerge?: (request: DownloadOverlapMergeRequest) => void;
};
const count = (selection?: GroupPageSelection) => selection
  ? selection.pages.incoming.length + selection.pages.existing.length : 0;
const isDone = (item: GroupEdition) => ["excluded", "kept", "different"].includes(item.status);

export function OverlapGroupReview({ thumbnailClient, record, aiFocus, focusCandidate, initialDraft, onDraftChange, group, disabled, loading, progress, renderPage, renderCover,
  onClearPreview, onApply, onApplyEditions, onDecision, onMerge, loadPageEvidence, handoff, suspended = false }: Props) {
  const focusKey = group.editions.find(item => item.keeperCompatible && item.candidate.candidateId === focusCandidate)?.key;
  const [shown, setShown] = useState<Set<string>>(() => new Set(
    initialDraft?.shown ?? initialEditions(group)));
  const knownRows = useRef(new Set(initialEditions(group)));
  // The related-review inventory can arrive after the main review. Only add
  // previously unknown rows. Do not undo a fold on every inventory refresh.
  useEffect(() => {
    const visible = initialEditions(group);
    const added = visible.filter(key => !knownRows.current.has(key));
    knownRows.current = new Set(visible);
    if (added.length) setShown(current => new Set([...current, ...added]));
  }, [group]);
  const [activeKey, setActiveKey] = useState<string | null>(initialDraft?.activeKey ?? focusKey ?? null);
  const previousFocus = useRef(initialDraft ? focusKey : undefined);
  useEffect(() => {
    if (!focusKey || previousFocus.current === focusKey) return;
    previousFocus.current = focusKey;
    setShown(current => new Set([...current, focusKey]));
    setActiveKey(focusKey);
  }, [focusKey]);
  const [selections, setSelections] = useState<Record<string, GroupPageSelection>>(initialDraft?.selections ?? {});
  const [dispositions, setDispositions] = useState<Record<string, { evidence: string; modes: EditionDispositions }>>(initialDraft?.dispositions ?? {});
  const keeperProof = group.editions.find(item => item.keeperCompatible);
  const keeperEvidence = JSON.stringify([group.keeper.entryId, group.keeper.galleryId, group.keeper.pageCount,
    keeperProof?.keeperIsIncoming ? keeperProof.review.incomingFingerprint : keeperProof?.candidate.existingFingerprint,
    keeperProof?.review.profileVersion, keeperProof?.review.policyVersion]);
  const [keeperDraft, setKeeperDraft] = useState<KeeperDraft | undefined>(() => {
    if (initialDraft?.keeper) return initialDraft.keeper;
    const item = group.editions.find(e => e.key === initialDraft?.activeKey) ?? keeperProof;
    if (!item || !initialDraft) return undefined;
    const side = item.keeperIsIncoming ? 'incoming' : 'existing';
    const disposition = initialDraft.dispositions[item.key], selection = initialDraft.selections[item.key];
    if (!disposition && !selection) return undefined;
    return { evidence: keeperEvidence, mode: disposition?.evidence === item.evidence ? disposition.modes[side] : 'keep',
      pages: selection?.evidence === item.evidence ? selection.pages[side] : [],
      anchor: selection?.evidence === item.evidence && selection.anchor.side === side ? selection.anchor.page : undefined };
  });
  const [excludeOverrides, setExcludeOverrides] = useState<Record<string, boolean>>(initialDraft?.excludeOverrides ?? {});
  const [submitted, setSubmitted] = useState<string[]>([]);
  const [visibility, setVisibility] = useState(initialDraft?.visibility ?? { matched: false, ai: true, unique: true });
  const draftSink = useRef(onDraftChange); draftSink.current = onDraftChange;
  useEffect(() => { draftSink.current?.({ shown:[...shown], activeKey, selections, dispositions, keeper:keeperDraft, excludeOverrides, visibility }); },
    [shown, activeKey, selections, dispositions, keeperDraft, excludeOverrides, visibility]);
  const [editionProgress, setEditionProgress] = useState<EditionBatchProgress | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  disabled ||= batchBusy;
  const [hint, setHint] = useState<string | null>(null);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(1024);
  const scroller = useRef<HTMLDivElement>(null);
  const clearPreview = useRef(onClearPreview);
  clearPreview.current = onClearPreview;
  const compared = useMemo(() => group.editions.filter((item) => shown.has(item.key) && item.keeperCompatible), [group.editions, shown]);
  const relations = useMemo(() => visibleGroupRelations(group, compared), [group, compared]);
  const evidence = useGroupPageEvidence(relations, loadPageEvidence, handoff?.prepared);
  const groupRoot = useComparisonReady(handoff, !loading && !suspended && !evidence.pending && !disabled, viewportWidth);
  const allPairsKnown = relations.length === compared.length * (compared.length + 1) / 2;
  const pairsFor = (item: GroupEdition) => relationDisplayPairs({key:item.key,review:item.review,candidate:item.candidate,evidence:item.evidence}, evidence.supplements[item.key]);
  const active = compared.find((item) => item.key === activeKey) ?? compared[0];
  // Only the visible pair owns this suggestion. A second edition shares the
  // baseline, so never let an inferred removal leak into another comparison.
  const inspected = compared.length === 1 && active?.keeperCompatible
    && aiFocus?.candidateId === active.candidate.candidateId && aiFocus.reviewId === active.review.reviewId
    && aiFocus.revision === active.review.revision && aiFocus.a === active.candidate.existing.galleryId
    && aiFocus.b === active.review.incoming.galleryId ? active : undefined;
  const colorSide = group.editions.find(item => item.canDecide && item.candidate.colorIncoming !== undefined);
  const keeperColor = colorSide ? colorSide.keeperIsIncoming === colorSide.candidate.colorIncoming : undefined;
  const colorLabel = (item: GroupEdition, keeper: boolean) => {
    const color = keeper ? keeperColor : item.candidate.colorIncoming === undefined ? undefined
      : item.candidate.colorIncoming !== item.keeperIsIncoming;
    return color === undefined ? null : <span className="overlap-group-badge is-uncertain">{color ? "컬러" : "흑백"}</span>;
  };
  const single = !record && !colorSide && inspected?.canDecide ? inspected : undefined;
  const findings = useMemo(() => new Map(compared.map(item => [item.key, item === inspected
    ? aiFocus : savedFinding(item.review, item.candidate)])), [compared, inspected, aiFocus]);
  const advice = useMemo(() => {
    if (!single || !aiFocus) return;
    const relation = { key: single.key, review: single.review, candidate: single.candidate, evidence: single.evidence };
    const pairs = relationDisplayPairs(relation, evidence.supplements[single.key]);
    return proposeEditions(aiFocus, single.review, single.candidate, pairs, Boolean(onMerge));
  }, [single, aiFocus, evidence.supplements, Boolean(onMerge)]);
  const otherDraft = Object.keys({ ...dispositions, ...selections }).some(key => key !== single?.key);
  const offer = single && advice && !otherDraft && !editionProgress?.completedKeys.includes(single.key) ? advice : undefined;
  const suggested = offer && !keeperDraft && !Object.keys(dispositions).length && !Object.keys(selections).length
    ? offer : undefined;
  const primary: Side = single?.keeperIsIncoming ? "incoming" : "existing";
  const secondary: Side = primary === "incoming" ? "existing" : "incoming";
  const suggestedKeeper: KeeperDraft | undefined = suggested && {
    evidence:keeperEvidence, mode:suggested.modes[primary], pages:suggested.pages[primary], anchor:suggested.pages[primary][0],
  };
  const validKeeper = keeperDraft?.evidence === keeperEvidence ? keeperDraft : suggestedKeeper;
  const suggestedPages: GroupPageSelection | undefined = single && suggested && suggested.pages[secondary].length ? {
    evidence: single.evidence, reviewId: single.review.reviewId, reviewRevision: single.review.revision,
    candidateId: single.candidate.candidateId, pages: suggested.pages, anchor: {side:secondary, page:suggested.pages[secondary][0]!},
  } : undefined;
  const resetAdvice = () => {
    setHint(null);
    setSelections({});
    setDispositions({});
    setKeeperDraft(suggested ? {evidence:keeperEvidence, mode:"keep", pages:[]} : undefined);
  };
  const validSelection = (item: GroupEdition): GroupPageSelection | undefined => {
    const saved = selections[item.key] ?? (item === single ? suggestedPages : undefined);
    const side = item.keeperIsIncoming ? 'incoming' : 'existing';
    if (saved && saved.evidence !== item.evidence) return undefined;
    if (!saved && !validKeeper?.pages.length) return undefined;
    return { evidence:item.evidence, reviewId:item.review.reviewId, reviewRevision:item.review.revision,
      candidateId:item.candidate.candidateId, anchor:saved?.anchor ?? {side,page:validKeeper?.anchor ?? 1},
      pages:{...(saved?.pages ?? emptyMergeSelection()), [side]:validKeeper?.pages ?? []} };
  };
  const modesFor = (item: GroupEdition): EditionDispositions => ({
    ...(dispositions[item.key]?.evidence === item.evidence ? dispositions[item.key]!.modes
      : item === single && suggested ? suggested.modes : keepEditions()),
    [item.keeperIsIncoming ? 'incoming' : 'existing']:validKeeper?.mode ?? 'keep',
  });
  const setMode = (item: GroupEdition, side: Side, mode: EditionDisposition) => {
    setActiveKey(item.key); setHint(null);
    // Freeze the other side as well when the reviewer first changes a proposal.
    if (suggested && single && suggestedKeeper) {
      setKeeperDraft(suggestedKeeper);
      setDispositions({[single.key]: {evidence: single.evidence, modes: suggested.modes}});
      if (suggestedPages && (side !== secondary || mode === "partial")) setSelections({[single.key]: suggestedPages});
    }
    if (side === (item.keeperIsIncoming ? 'incoming' : 'existing')) {
      const keepPages = !suggested || mode === "partial";
      setKeeperDraft({evidence:keeperEvidence, mode, pages:keepPages ? validKeeper?.pages ?? [] : [],
        anchor:keepPages ? validKeeper?.anchor : undefined});
    } else setDispositions(current => ({...current,[item.key]: {evidence:item.evidence,modes:{...(current[item.key]?.evidence===item.evidence?current[item.key]!.modes:keepEditions()),[side]:mode}}}));
  };
  const activeSelection = active ? validSelection(active) : undefined;
  const appliedKeys = new Set(editionProgress?.completedKeys ?? []);
  // Closing a comparison does not discard a deliberately changed draft.
  const applyScope = group.editions.filter(item => item.canDecide && !appliedKeys.has(item.key)
    && (shown.has(item.key) || dispositions[item.key] !== undefined || selections[item.key] !== undefined));
  const processed = new Set(progress?.completedKeys ?? (progress?.total === submitted.length ? submitted.slice(0, progress.completed) : []));
  const selectedExclusions = group.editions.filter((item) => item.canBatchExclude && !processed.has(item.key) && excludeOverrides[item.key] !== false);
  const pending = group.editions.filter((item) => !isDone(item) && !processed.has(item.key));
  const done = group.editions.filter((item) => isDone(item) || processed.has(item.key));
  const selectionCount = group.editions.reduce((sum, item) => sum + (validSelection(item)?.pages[item.keeperIsIncoming ? 'existing' : 'incoming'].length ?? 0), validKeeper?.pages.length ?? 0);
  const invalidSelections = group.editions.filter((item) => selections[item.key] && !validSelection(item));
  const rows = useMemo(() => suspended ? [] : withScenePairs(
    buildGroupAlignment(group.keeper, compared, relations, evidence.supplements), compared, aiFocus,
  ), [suspended, group.keeper, compared, relations, evidence.supplements, aiFocus]);
  const keeperPairs = useMemo(() => new Map(active?.candidate.pagePairs.map((pair) =>
    [active.keeperIsIncoming ? pair.incomingSourcePage : pair.existingSourcePage, pair]) ?? []), [active]);
  const activePair = (page?: number) => page ? keeperPairs.get(page) : undefined;
  // Filter entire alignment columns. A direct match between two editions must
  // stay visible next to a gap in a third edition, whichever row is the keeper.
  const { gaps, matched, aiMatches } = useMemo(() => {
    const gaps = new Set<(typeof rows)[number]>(), matched: typeof rows = [], aiMatches = new Set<(typeof rows)[number]>();
    for (const row of rows) {
      switch (comparisonColumnKind(row, compared)) {
        case "unique": gaps.add(row); break;
        case "ai": aiMatches.add(row); break;
        case "matched": matched.push(row); break;
      }
    }
    return { gaps, matched, aiMatches };
  }, [rows, compared]);
  useMatchedPagePrefetch(suspended || evidence.pending ? undefined : thumbnailClient, matched, compared, active);
  const visibleRows = useMemo(() => rows.filter(row =>
    gaps.has(row) ? visibility.unique : aiMatches.has(row) ? visibility.ai : visibility.matched),
    [rows, gaps, aiMatches, visibility]);
  const showSelectionGuide = Boolean(onMerge) && compared.some(item => item.canDecide);
  // Alignment slots run left to right; editions remain independent rows.
  // Only viewport columns mount thumbnails. Selection outlives virtualization.
  const pageWidth = comparisonPageWidth, labelWidth = comparisonLabelWidth(viewportWidth);
  const [rowHeight, setRowHeight] = useState(184);
  useLayoutEffect(() => {
    const grid = scroller.current;
    const panel = grid?.closest<HTMLElement>(".review-scroll");
    if (!grid || !panel || compared.length < 2) { setRowHeight(184); return; }
    const measure = () => {
      if (!panel.clientHeight) return;
      const top = grid.getBoundingClientRect().top - panel.getBoundingClientRect().top + panel.scrollTop;
      const footer = grid.nextElementSibling?.getBoundingClientRect().height ?? 0;
      const available = Math.min(panel.clientHeight - top - footer - 10, window.innerHeight * .64);
      // Keep legible controls and vertical scrolling on unusually large groups.
      setRowHeight(Math.max(110, Math.min(184, Math.floor(available / (compared.length + 1)))));
    };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    if (grid.nextElementSibling) observer.observe(grid.nextElementSibling);
    const covers = panel.querySelector(".overlap-group-overview");
    if (covers) observer.observe(covers);
    return () => observer.disconnect();
  }, [compared.length, suspended]);
  const navigation = useDifferenceNavigation({
    scope: JSON.stringify([group.keeper.entryId, compared.map(item => item.key)]),
    columns: rows, visible: visibleRows, differences: gaps,
    ready: !suspended && !evidence.pending && !evidence.failed,
    scroller, stride: pageWidth, fixedWidth: labelWidth,
    onMove: left => { setScrollLeft(left); onClearPreview(); },
  });
  const located = useRef<string | null>(null);
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || !aiFocus?.pages.length || !active || active.candidate.candidateId !== aiFocus.candidateId
      || evidence.pending || suspended) return;
    const target = aiFocus.evidence ?? aiFocus.candidateId;
    if (located.current === target) return;
    const index = focusedColumn(visibleRows, active, aiFocus);
    if (index < 0) return;
    element.scrollLeft = Math.max(0, (index - 1) * pageWidth);
    setScrollLeft(element.scrollLeft);
    navigation.focus(rows.indexOf(visibleRows[index]!));
    located.current = target;
  }, [aiFocus, active, compared.length, evidence.pending, suspended, visibleRows]);
  const windowSize = comparisonColumns(viewportWidth);
  const start = Math.min(Math.max(0, visibleRows.length - windowSize), Math.max(0, Math.floor(scrollLeft / pageWidth) - 2));
  const end = Math.min(visibleRows.length, start + windowSize);
  const gridStyle = { minWidth: Math.max(viewportWidth, labelWidth + visibleRows.length * pageWidth),
    "--comparison-page-width": pageWidth + "px", "--comparison-label-width": labelWidth + "px",
    "--comparison-row-height": rowHeight + "px" } as CSSProperties;
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const measure = () => { if (element.clientWidth > 0) setViewportWidth(element.clientWidth); };
    measure();
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(measure); observer.observe(element);
    return () => observer.disconnect();
  }, [compared.length > 0, suspended]);
  useEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => { if (routeOverlapWheel(event, element)) clearPreview.current(); };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [compared.length > 0, suspended]);
  const resetScroll = () => { if (scroller.current) scroller.current.scrollLeft = 0; setScrollLeft(0); onClearPreview(); };
  const toggleShown = (key: string) => {
    setShown((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
    setActiveKey(key); resetScroll();
  };
  const togglePage = (item: GroupEdition, side: Side, page: number, _pair?: DownloadOverlapPagePair, range = false) => {
    if (disabled || !item.canDecide || !onMerge) return;
    try { mergeOutputPages(item.candidate, item.review.incoming.pageCount, { sourceSide: side, selectedPages: emptyMergeSelection() }); }
    catch { setHint("#" + item.excluded.galleryId + " · 페이지 대응 다시 확인"); return; }
    const keeperSide: Side = item.keeperIsIncoming ? 'incoming' : 'existing';
    const saved = validSelection(item);
    const anchor = side === keeperSide && validKeeper?.anchor ? {side,page:validKeeper.anchor} : saved?.anchor;
    const pages = selectMergePages({...item.candidate, pagePairs:pairsFor(item)}, saved?.pages ?? emptyMergeSelection(), side, page, anchor, range);
    if (pages.existing.length + pages.incoming.length > 4000) { setHint('최대 4,000장 선택'); return; }
    setMode(item, side, 'partial');
    setKeeperDraft({evidence:keeperEvidence, mode:side === keeperSide ? 'partial' : validKeeper?.mode ?? 'keep',
      pages:pages[keeperSide], anchor:side === keeperSide ? range && validKeeper?.anchor ? validKeeper.anchor : page : validKeeper?.anchor});
    setSelections(current => {
      const next = {...current};
      // One baseline selection is shared. Selecting its page deselects only directly
      // corresponding peer pages; no indirect/transitive page mapping is invented.
      if (side === keeperSide) for (const other of group.editions) {
        const prior = current[other.key];
        if (!prior || prior.evidence !== other.evidence) continue;
        const own: Side = other.keeperIsIncoming ? 'incoming' : 'existing', peer: Side = own === 'incoming' ? 'existing' : 'incoming';
        const selected = new Set(pages[keeperSide]);
        const replaced = new Set(pairsFor(other).filter(p => selected.has(own === 'incoming' ? p.incomingSourcePage : p.existingSourcePage))
          .map(p => peer === 'incoming' ? p.incomingSourcePage : p.existingSourcePage));
        next[other.key] = {...prior,pages:{...prior.pages,[own]:pages[keeperSide],[peer]:prior.pages[peer].filter(p => !replaced.has(p))}};
      }
      next[item.key] = {evidence:item.evidence,reviewId:item.review.reviewId,reviewRevision:item.review.revision,candidateId:item.candidate.candidateId,
        pages,anchor:range && anchor ? anchor : {side,page}};
      return next;
    });
    setHint(null);
  };
  const applySingleDisposition = () => {
    if (!active || disabled || !active.canDecide || !onDecision) return;
    if ((selections[active.key] && !activeSelection) || (keeperDraft && !validKeeper)) { setHint('페이지가 변경되어 다시 선택해야 합니다.'); return; }
    const keeperSide: Side = active.keeperIsIncoming ? 'incoming' : 'existing';
    try {
      const plan = planEditionDisposition(modesFor(active), activeSelection?.pages ?? emptyMergeSelection(), keeperSide);
      if (plan.kind === 'decision') {
        onDecision({reviewId:active.review.reviewId,expectedRevision:active.review.revision,candidateId:active.candidate.candidateId,action:plan.action});
        return;
      }
      if(!onMerge)return;
      const originalPairs = new Set(active.candidate.pagePairs.map(p=>p.incomingSourcePage+':'+p.existingSourcePage));
      const selectedRecovered = pairsFor(active).some(p=>!originalPairs.has(p.incomingSourcePage+':'+p.existingSourcePage)
        && (plan.selectedPages.incoming.includes(p.incomingSourcePage)||plan.selectedPages.existing.includes(p.existingSourcePage)));
      if(selectedRecovered){setHint('순서가 다른 선택 페이지는 병합할 수 없습니다. 선택은 유지됩니다.');return;}
      const {kind:_,...composition}=plan;
      const request:DownloadOverlapMergeRequest={reviewId:active.review.reviewId,expectedRevision:active.review.revision,candidateId:active.candidate.candidateId,...composition,excludeSource:true};
      const output=mergeOutputPages(active.candidate,active.review.incoming.pageCount,request);
      if(!output.length)throw Error('남길 페이지를 하나 이상 선택해 주세요.');
      onMerge(request);
    }catch(error){setHint(error instanceof Error?error.message:'페이지 대응을 다시 확인해 주세요.');}
  };
  const applyDisposition = async () => {
    if (!onApplyEditions) { applySingleDisposition(); return; }
    if (disabled || !applyScope.length) return;
    try {
      if (keeperDraft && !validKeeper) throw Error('기준 판본이 변경되어 다시 선택해야 합니다.');
      const ordered = planGroupEditionBatch(group, applyScope.map(item => {
        const selection = validSelection(item);
        if ((selections[item.key] && !selection) || (dispositions[item.key] && dispositions[item.key]!.evidence !== item.evidence))
          throw Error('#'+item.excluded.galleryId+' · 페이지가 변경되어 다시 선택해야 합니다.');
        return {edition:item,modes:modesFor(item),pages:selection?.pages ?? emptyMergeSelection(),displayPairs:pairsFor(item)};
      }));
      setHint(null);setBatchBusy(true);setEditionProgress({completedKeys:[],total:ordered.length});
      setEditionProgress(await onApplyEditions(ordered,setEditionProgress));
    } catch(error) {setHint(error instanceof Error?error.message:'처리 결과를 확인하지 못했습니다.');}
    finally {setBatchBusy(false);}
  };
  const editionRow = (item: GroupEdition, completed = false) => <article key={item.key} className={"overlap-group-edition is-" + item.status} data-edition-id={item.excluded.galleryId}>
    {!completed && item.canBatchExclude && onApply ? <input type="checkbox" aria-label={"#" + item.excluded.galleryId + " 제외 선택"} title="완전 포함 판본 제외 선택"
      checked={!completed && item.canBatchExclude && excludeOverrides[item.key] !== false}
      disabled={disabled}
      onChange={(event) => setExcludeOverrides((current) => ({ ...current, [item.key]: event.target.checked }))} /> : null}
    {renderCover(item)}
    <div className="overlap-group-edition-info">
      <strong title={item.excluded.title}>{item.excluded.title}</strong>
      <span>#{item.excluded.galleryId} · {item.excluded.pageCount}p
        <small title={"SHA-256 " + item.candidate.exactPages + " · 시각 일치 " + item.candidate.visualPages}>
          일치 {item.candidate.matchedPages}/{item.excluded.pageCount}
        </small>
      </span>
    </div>
    <div className="overlap-group-edition-actions"><span className={"overlap-group-badge is-" + (progress?.failedKey === item.key ? "failed" : item.status)}>{progress?.failedKey === item.key ? "처리 실패" : completed && item.status === "contained" ? "제외 완료" : groupEditionStatus[item.status]}</span>
    {count(validSelection(item)) > 0 ? <span className="overlap-group-selection-count" title="이 판본과 기준 판본의 선택">선택 {count(validSelection(item))}</span> : null}
    <button type="button" className="text-button" aria-label={"#" + item.excluded.galleryId + " 비교"} aria-pressed={shown.has(item.key)} disabled={!item.keeperCompatible}
      onClick={() => toggleShown(item.key)}>{shown.has(item.key) ? "비교 닫기" : "비교"}</button></div>
  </article>;

  if (suspended) return null;
  const coverEdition = group.editions.find(item => item.keeperIsIncoming && item.keeperCompatible) ?? keeperProof;
  return <section ref={groupRoot} className={"overlap-group" + (group.editions.length > 1 ? " is-multiple" : "")} aria-label={group.editions.length === 1 ? "두 판본 검토" : "합본 중심 판본 검토"} aria-busy={loading || disabled}>
    <div className={"overlap-group-overview" + (group.editions.length === 1 ? " is-pair" : "")} aria-label="관련 판본">
    {record ? record.overview : <>
        <article className="overlap-group-keeper">
          {coverEdition && renderCover(coverEdition, true)}
          <div>
            <span><FluentIcon glyph="\uE73E" /> {group.confirmed ? group.editions.length > 1 ? "보존 합본" : "포함 판본" : "기준 판본"}</span>
            <strong>{group.keeper.title}</strong>
            <small>#{group.keeper.galleryId} · {group.keeper.pageCount}p</small>
          </div>
          {group.editions.length > 1 && <span className="overlap-group-total">비교 대상 {group.editions.length}</span>}
        </article>
        {pending.map(item => editionRow(item))}
      </>}
    </div>
    {!record && done.length ? <details className="overlap-group-completed"><summary>이미 처리된 판본 {done.length}</summary><div className="overlap-group-completed-grid">{done.map((item) => editionRow(item, true))}</div></details> : null}
    {onApply && group.editions.some((item) => item.canBatchExclude || processed.has(item.key)) ? <div className="overlap-group-batch">
      <span role="status">{progress ? progress.completed + "/" + progress.total + " 처리" : "완전 포함 " + selectedExclusions.length + "개"}
        {disabled ? <span className="spinner" /> : null}</span>
      <button type="button" className="danger-button text-button" disabled={disabled || loading || !selectedExclusions.length}
        onClick={() => { const keys = selectedExclusions.map((item) => item.key); setSubmitted(keys); onApply(keys); }}>
        {disabled ? "처리 중" : selectedExclusions.length + "개 제외"}
      </button>
    </div> : null}
    {progress?.failure ? <div className="inline-error" role="alert">{progress.failure}</div> : null}
    {compared.length ? <section className="overlap-group-comparison" aria-label="여러 판본 페이지 비교">
      <header className="overlap-comparison-header">
        <div className="overlap-comparison-summary">
          <strong>페이지 비교</strong>
          {record?.evidence}
          {!record && colorSide && <strong className="overlap-manual-selection">채색 차이</strong>}
          {offer && !suggested && <strong className="overlap-manual-selection">직접 선택</strong>}
          <span role="status" className="overlap-group-selection-count">{selectionCount ? selectionCount + "장 선택" : ""}</span>
          {evidence.pending ? <small role="status">대응 확인 중</small> : evidence.failed ? <button type="button" className="text-button" onClick={evidence.retry}>대응 다시 확인</button> : null}
        </div>
        {offer && <button type="button" className="text-button" title={offer.reason} disabled={disabled} onClick={resetAdvice}>
          {suggested ? "추천 해제" : "추천 복원"}
        </button>}
      </header>
      {navigation.navigator(
        <div className="difference-filters" role="group" aria-label="페이지 표시 필터">
          {([
            ["matched", "동일함", matched.length, "모든 판본에서 대응한 일반 일치"],
            ["unique", "추가됨", gaps.size, "일부 판본에만 있는 쪽과 대응하는 빈칸, 채색 차이"],
            ["ai", "AI판별", aiMatches.size, "AI가 같은 장면으로 짝지은 열 · 짝이 없는 페이지는 추가됨에 표시"],
          ] as const).map(([key, label, count, explanation]) =>
            <button type="button" key={key} className={"download-overlap-page-filter filter-" + key}
              aria-pressed={visibility[key]} data-columns={count} aria-label={label + " " + count + "열"}
              title={explanation + " · " + count + "열 " + (visibility[key] ? "숨기기" : "표시하기")}
              onClick={() => navigation.changeFilters(() => setVisibility({ ...visibility, [key]: !visibility[key] }))}>
              {label}
              {visibility[key] && (
                <svg className="overlap-filter-corner" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
                  <path fill="currentColor" d="M0 0h15a5 5 0 0 1 5 5v15Z" />
                  <path fill="none" stroke="var(--check-ink, var(--ink-rail))" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" d="m10.5 6.5 2 2 4.5-5" />
                </svg>
              )}
            </button>)}
        </div>
      )}
      {invalidSelections.length ? <div className="inline-error" role="alert">페이지 변경 · {invalidSelections.map((item) => "#" + item.excluded.galleryId).join(", ")} 재선택 필요</div> : null}
      {hint ? <div className="inline-error" role="alert">{hint}</div> : null}
      <div className="overlap-group-grid-scroll" ref={scroller} data-thumbnail-scroll-root tabIndex={0}
        style={{ "--comparison-height": (compared.length + 1) * rowHeight + "px" } as CSSProperties}
        aria-label={record ? "판정 기록 페이지 비교표" : "합본 기준 페이지 비교표"} onScroll={(event) => { setScrollLeft(event.currentTarget.scrollLeft); navigation.onScroll(event.currentTarget.scrollLeft); onClearPreview(); }}>
        {!visibleRows.length && <div className="overlap-group-empty" role="status" style={{ left: labelWidth }}>
          {matched.length && matched.length === rows.length
            ? "모든 페이지가 일치합니다. 동일함을 켜면 " + matched.length + "장을 볼 수 있습니다."
            : "표시할 페이지 없음"}
        </div>}
        {[null, ...compared].map((item) => {
          const edition = item ?? active;
          if (!edition) return null;
          const keeper = item === null, selected = keeper ? activeSelection : validSelection(edition);
          const side = keeper === edition.keeperIsIncoming ? "incoming" : "existing";
          const gallery = keeper ? group.keeper : edition.excluded;
          const title = <>
            <span className="overlap-group-row-meta"><b>#{gallery.galleryId}</b><span>{gallery.pageCount}p</span>{colorLabel(edition, keeper)}
              {!record && keeper && keeperColor === undefined && <span>{group.confirmed ? group.editions.length > 1 ? "보존 합본" : "포함 판본" : "기준 판본"}</span>}
            </span>
            <strong title={gallery.title}>{gallery.title}</strong>
          </>;
          return <div className={"overlap-group-grid-row" + (record ? " is-record" : keeper ? " is-keeper" : active?.key === edition.key ? " is-active" : "")}
            style={gridStyle} key={keeper ? "keeper" : edition.key} data-edition-row={gallery.galleryId}>
            <div className="overlap-group-row-head">
              {record ? <div className="overlap-group-row-title">
                {title}
                <span className="overlap-record-row-outcome">{record.labels[side]}</span>
              </div> : <>
                <button type="button" className="overlap-group-row-title" aria-label={"#" + gallery.galleryId + " 페이지 선택 활성화"}
                  aria-pressed={keeper || active?.key === edition.key} onClick={() => setActiveKey(edition.key)}>
                  {title}
                </button>
                <div className="overlap-edition-modes" role="group" aria-label={"#" + gallery.galleryId + " 남길 범위"} data-mode={modesFor(edition)[side]}>
                  {([["keep","남기기"],["partial","일부만"],["remove","제거"]] as const).map(([mode,label]) =>
                    <button type="button" key={mode} aria-pressed={modesFor(edition)[side] === mode}
                      disabled={disabled || !edition.canDecide || (mode === "partial" && !onMerge)}
                      onClick={() => setMode(edition, side, mode)}>{label}</button>)}
                </div>
              </>}
            </div>
            <div className="overlap-group-page-spacer" style={{ width: start * pageWidth }} aria-hidden="true" />
            {visibleRows.slice(start, end).map((row, offset) => {
              const cell = row.pages[edition.key], page = keeper ? row.keeperPage : cell?.page;
              const pair = keeper ? activePair(page) : cell?.pair;
              const matched = keeper ? row.keeperMatched : cell?.matched;
              // A shared keeper can have a different verdict against each edition.
              // Its annotation follows the active row. Other rows own their evidence.
              const finding = findings.get(edition.key);
              const observation = !matched && !finding?.originalCategory
                ? finding?.pages.find(p => p.number === page && (p.side === "B") === (keeper === edition.keeperIsIncoming))
                : undefined;
              const category = observation && (observation.confidence < 85 ? "review" : observation.category);
              const label = category === "extra" ? "후기·광고" : category === "exclusive" ? "판본 고유" : category === "review" ? "확인 필요" : null;
              const colorSample = page && (keeper ? compared : [edition]).some(item =>
                item.candidate.colorPages?.some(([a,b]) => (item.keeperIsIncoming === keeper ? b : a) === page));
              const advice = colorSample
                ? {label:"채색 차이",category:"color",detail:"같은 장면의 흑백·컬러 판본"}
                : observation && label && category
                ? { label, category, detail: label + " " + observation.confidence + "% · " + observation.reason } : undefined;
              const extra = Boolean(observation && finding?.category === "extra");
              const displayMatch = {matched:Boolean(matched),ai:keeper?row.keeperAi:cell?.ai,scene:row.scene,extra,advice,partial:gaps.has(row) && (!row.keeperPage || compared.some(item => !row.pages[item.key])),reordered:keeper?row.keeperReordered:cell?.reordered,
                counterparts:keeper?row.keeperCounterparts:cell?.counterparts, pending:!matched&&evidence.pending,
                unverified:!matched&&Boolean(loadPageEvidence)&&(evidence.failed||!allPairsKnown)};
              return <div className="overlap-group-grid-cell" key={row.key} data-page-slot={row.key}>
                {renderPage({ edition, side,
                  page, pair, index: start + offset, label: "#" + gallery.galleryId,
                  displayMatch, selection: selected, canSelect: edition.canDecide && Boolean(onMerge),
                  onToggle: (...args) => togglePage(edition, ...args) })}
              </div>;
            })}
            <div className="overlap-group-page-spacer" style={{ width: (visibleRows.length - end) * pageWidth }} aria-hidden="true" />
          </div>;
        })}
      </div>
      {!record && (onApplyEditions ? applyScope.length > 0 || editionProgress !== null : active?.canDecide) ? <footer className="overlap-group-actions">
        {showSelectionGuide && <span className="overlap-group-selection-guide">
          <kbd>Ctrl</kbd> 선택　<kbd>Shift</kbd> 범위
        </span>}
        {!onApplyEditions && <strong>#{active?.excluded.galleryId}</strong>}
        <span>#{group.keeper.galleryId}와 비교</span>
        {editionProgress ? <span role="status">{editionProgress.completedKeys.length}/{editionProgress.total} 처리</span> : null}
        {count(activeSelection)>0?<><span>{count(activeSelection)}장 선택</span><button type="button" className="text-button" disabled={disabled} onClick={()=>{if(suggested){resetAdvice();return;} setSelections(current=>{const next={...current};if(active)delete next[active.key];return next;});setKeeperDraft(current=>current?{...current,pages:[],anchor:undefined}:current);}}>선택 해제</button></>:null}
        <button type="button" className="primary-button" disabled={disabled || (Boolean(onApplyEditions) && !applyScope.length)} onClick={()=>void applyDisposition()}>{onApplyEditions ? applyScope.length + "개 적용하기" : "적용하기"}</button>
      </footer> : null}
      {editionProgress?.failure ? <div className="inline-error" role="alert">{editionProgress.failure} · 처리하지 못한 선택은 유지됩니다.</div> : null}
    </section> : null}
  </section>;
}
