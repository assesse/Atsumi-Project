import { useEffect, useMemo, useRef, useState } from "react";
import { analysisLabel, aiDetail, aiSuggestion, categoryLabels, appDecisionLabels, overlapAi, readabilityScores, retryStatus, scenePairs, usd,
  type AiRow, type AiView, type Category, type Options, type Preview, type Progress } from "../downloadOverlap/ai";
import { AnalysisBudget, budgetIndex, budgetSteps } from "./AnalysisBudget";
import type { ComparisonTarget } from "../downloadOverlap/comparisonPrefetch";
import { FluentIcon } from "./FluentIcon";
import { editionText } from "./ActivityAlbumPreview";
import "./OverlapAiPanel.css";

type Props = {
  view: AiView;
  setView: (view: AiView) => void;
  onReview: (row: AiRow, following: readonly ComparisonTarget[]) => void;
  onRows?: (rows?: readonly AiRow[]) => void;
  onSequence?: (reviewIds?: readonly string[]) => void;
  onSettings?: () => void;
  analysisVersion?: string;
  sequenceBusy: boolean;
  applyingReviews?: ReadonlySet<string>;
  failedReviews?: ReadonlyMap<string, string>;
};

const message = (error: unknown) => typeof error === "string" && error.length < 160
  ? error : "판본 분석을 불러오지 못했습니다. 데스크톱 앱에서 다시 시도하세요.";

export function OverlapAiPanel({ view, setView, onReview, onRows, onSequence, onSettings, analysisVersion, sequenceBusy, applyingReviews, failedReviews }: Props) {
  const { options, filter } = view;
  const [snapshot, setSnapshot] = useState<Preview>();
  const [progress, setProgress] = useState<Progress>();
  const [refresh, reload] = useState(0);
  const [settled, refreshResults] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const lastQuery = useRef<{ view: AiView; refresh: number; limit: number } | null>(null);
  const previousApplying = useRef(applyingReviews);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  // A drag changes this run only. A settings change replaces the options object.
  const [budget, setBudget] = useState<{ options: Options; images: number }>();
  const target = budget?.options === options ? budget.images : options.images;
  const limit = target || options.images;
  const [loading, setLoading] = useState(true);
  const busy = Boolean(progress?.running);
  useEffect(() => {
    if (!onRows || loading || !snapshot) return;
    onRows(snapshot.rows);
    return () => onRows(undefined);
  }, [onRows, loading, snapshot?.rows]);
  const models = snapshot?.models ?? [];
  const selected = models.find(m => m.id === options.model);
  const modelName = (id: string | null) => models.find(m => m.id === id)?.name
    ?? (id === "gpt-5.4-mini" ? "GPT-5.4 mini" : id);
  const fresh = Boolean(selected && snapshot?.model === options.model && lastQuery.current?.view === view && lastQuery.current.limit === limit);
  const locked = busy || saving || loading || refreshing || !fresh;
  const keySaved = snapshot?.model === options.model && snapshot.keySaved;

  const update = (values: Partial<AiView>) => setView({ ...view, page: 1, ...values });

  const refreshData = () => reload(i => i + 1);

  // A comparison must not unmount the drawer or reset its list. Once a
  // decision settles, update the local preview in place without sending images.
  useEffect(() => {
    const finished = previousApplying.current && [...previousApplying.current].some(id => !applyingReviews?.has(id));
    previousApplying.current = applyingReviews;
    if (finished) refreshResults(n => n + 1);
  }, [applyingReviews]);

  useEffect(() => {
    let current = true;
    const inPlace = lastQuery.current?.view === view && lastQuery.current.refresh === refresh;
    setError("");
    setLoading(!inPlace);
    setRefreshing(inPlace);
    const timer = window.setTimeout(() => {
      overlapAi.preview({ ...view, options: { ...options, images: limit } }).then(next => {
        if (!current) return;
        lastQuery.current = { view, refresh, limit };
        setRefreshing(false);
        setSnapshot(next);
        setProgress(next.progress);
        setLoading(false);
      }).catch(err => {
        if (!current) return;
        lastQuery.current = null;
        setRefreshing(false);
        if (!inPlace) setSnapshot(undefined);
        setError(message(err));
        setLoading(false);
      });
    }, 120);
    return () => { current = false; window.clearTimeout(timer); };
  }, [view, refresh, limit, settled, analysisVersion]);

  useEffect(() => {
    if (!busy) return;
    let current = true;
    let timer: number;
    const check = async () => {
      try {
        const next = await overlapAi.status();
        if (!current) return;
        setProgress(next);
        setError("");
        if (!next.running) { refreshData(); return; }
      } catch (err) {
        if (current) setError(message(err));
      }
      if (current) timer = window.setTimeout(check, 1000);
    };
    timer = window.setTimeout(check, 600);
    return () => { current = false; window.clearTimeout(timer); };
  }, [busy]);

  const steps = useMemo(() => snapshot && selected ? budgetSteps(snapshot, selected) : [], [snapshot, selected]);
  const count = budgetIndex(steps, target);
  const step = steps[count];
  const quoted = count > 0 && count === snapshot?.requests && step?.images === snapshot?.images;

  const classify = async (row: AiRow, category: Category | null) => {
    if (locked || !row.evidence) return;
    setError("");
    setSaving(true);
    try {
      await overlapAi.classify(row.candidateId, row.evidence, category);
      refreshResults(n => n + 1);
    } catch (err) { setError(message(err)); }
    finally { setSaving(false); }
  };
  const run = async () => {
    if (!snapshot || locked || !snapshot.keySaved || !quoted) return;
    setError("");
    setSaving(true);
    try {
      const next = await overlapAi.start(snapshot.token, options.model, snapshot.batch.slice(0, count).map(item => item.candidateId));
      setBudget(undefined);
      setProgress(next);
      if (!next.running) refreshData();
    } catch (err) { setError(message(err)); }
    finally { setSaving(false); }
  };
  const stop = async () => {
    try {
      const next = await overlapAi.stop();
      setProgress(next);
      if (!next.running) refreshData();
    } catch (err) { setError(message(err)); }
  };

  const pages = Math.ceil((snapshot?.filtered ?? 0) / 20);
  const total = Object.values(snapshot?.counts ?? {}).reduce((a, b) => a + b, 0);

  return <section className="overlap-ai" aria-label="판본 분석 결과">
    <div className="ai-settings">
      {!busy && <div className="ai-actions">
        <button type="button" className="text-button ai-model-link" disabled={saving || !onSettings} onClick={onSettings}
          aria-label={"AI 설정 · " + (selected?.name ?? options.model)}
          title="설정 → Hitomi → 다운로드와 판본">
          <FluentIcon glyph="\uE713" /><span>{selected?.name ?? options.model}</span>
        </button>
        {step && <output className="ai-cost" title={`${count}세트 · 최대 ${step.images}장 (가독성 최대 ${step.reading}장 포함) · 최대 ${step.calls}회\n관련 판본의 중복 이미지와 불필요한 샘플은 전송하지 않습니다.`}>
          예상 <b>{usd(step.cost)}</b>
        </output>}
        {snapshot?.model === options.model && !keySaved && steps.length > 1 && onSettings
          ? <button type="button" className="mini-command" onClick={onSettings}>API 키 등록 필요</button>
          : <button type="button" className="primary-button ai-start"
              title={selected ? selected.provider + " 유료 분석 · 차이 1024px · 필요 시 가독성 2048px" : undefined}
              disabled={locked || !keySaved || !quoted} onClick={() => void run()}>
              {loading ? "확인 중…" : "분석 시작"}
            </button>}
      </div>}
      {!busy && step && <AnalysisBudget steps={steps} index={count} disabled={saving || loading}
        onChange={images => { if (images !== target) setBudget({ options, images }); }} />}
      {busy && progress && <div className="ai-progress" role="status">
        <strong>{progress.stopping ? "중단 중" : retryStatus(progress) ?? "분석 중"} {progress.done + progress.skipped}/{progress.total}세트</strong>
        <progress value={progress.done + progress.skipped} max={progress.total || 1} />
        <button type="button" className="mini-command" title={progress.retryAtMs ? "자동 재개를 취소합니다." : "현재 요청까지 마치고 중단합니다."}
          disabled={progress.stopping} onClick={() => void stop()}>분석 중단</button>
      </div>}
      {progress?.error && progress.model === options.model && fresh && keySaved && <p role="alert">{progress.error}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    <div className="ai-filters">
      {snapshot && (total > 0 || filter) && <select aria-label="분류 결과 필터" value={filter ?? ""} disabled={busy || saving}
        onChange={event => update({ filter: (event.target.value || null) as Category | null })}>
        <option value="">전체 {total}</option>
        {(Object.keys(categoryLabels) as Category[]).filter(c => snapshot.counts[c] || c === filter).map(c =>
          <option key={c} value={c}>{categoryLabels[c]} {snapshot.counts[c] ?? 0}</option>)}
      </select>}
      {onSequence && (!filter ? !snapshot || total > 0 : !!snapshot?.reviewIds.length) &&
        <button type="button" className="mini-command" disabled={sequenceBusy || saving || busy || (!!filter && locked)}
          title="현재 분류의 대기 판본을 순서대로 엽니다."
          onClick={() => onSequence(filter ? snapshot?.reviewIds : undefined)}>
          <FluentIcon glyph="\uE8FD" />순차 검토
        </button>}
      <button type="button" className="text-button" aria-label="새로 고침" title="새로 고침"
        disabled={busy || saving || loading} onClick={refreshData}><FluentIcon glyph="\uE72C" /></button>
    </div>
    {(view.retry || (filter === "unavailable" && !!snapshot?.counts.unavailable)) && <label className="ai-check">
      <input type="checkbox" checked={view.retry} disabled={locked} onChange={e => update({ retry: e.target.checked })} />
      검증 보류 재시도
    </label>}
    {snapshot && !loading && <div className="ai-results">
      {snapshot.rows.map((row, index) => {
        const pairs = scenePairs(row);
        const paired = pairs.length;
        const aGap = row.aUnique - paired, bGap = row.bUnique - paired;
        return <article key={row.candidateId} data-activity-review={row.reviewId} data-candidate={row.candidateId}
          data-revision={row.revision} data-a={row.a} data-b={row.b}>
        <div className="ai-pair">
          <strong data-activity-gallery={row.b} data-category={row.category}>{analysisLabel(row)}</strong>
          {applyingReviews?.has(row.reviewId) ? <span role="status">적용 중</span>
            : failedReviews?.has(row.reviewId) ? <strong title={failedReviews.get(row.reviewId)}>재검토 필요</strong>
            : row.colorIncoming !== undefined ? <span className="ai-suggestion" data-activity-gallery={row.b}>{editionText(row.colorIncoming ? "A 흑백 · B 컬러" : "A 컬러 · B 흑백", row.a, row.b)}</span>
            : row.appDecision ? <span className="ai-suggestion" data-activity-gallery={row.b}>{editionText(appDecisionLabels[row.appDecision], row.a, row.b)}</span>
            : row.category === "over" ? <span className="ai-suggestion" data-activity-gallery={row.b}>차이 {row.aUnique + row.bUnique}장 · 미전송</span>
            : row.ai && <span className="ai-suggestion" data-activity-gallery={row.b}>{editionText(aiSuggestion(row), row.a, row.b)}</span>}
          <button type="button" className="mini-command" onClick={() => onReview(row, [
            ...snapshot.rows.slice(index + 1).map(focus => ({ reviewId: focus.reviewId, incomingGalleryId: focus.b, focus })),
            ...(snapshot.following ?? []).map(([reviewId, incomingGalleryId, candidateId]) => ({ reviewId, incomingGalleryId, candidateId })),
          ])}>비교</button>
        </div>
        <div className="ai-alignment">
          <span data-activity-gallery={row.a}>A #{row.a} <b data-gap={aGap > 0}>{paired === 1 && !aGap ? pairs[0]!.a + "쪽" : "+" + aGap}</b></span>
          <span>대응 {row.matched + paired}
            {paired > 0 && <small>앱 {row.matched} + {row.originalCategory ? "직접" : "AI"} {paired}</small>}
          </span>
          <span data-activity-gallery={row.b}>B #{row.b} <b data-gap={bGap > 0}>{paired === 1 && !bGap ? pairs[0]!.b + "쪽" : "+" + bGap}</b></span>
        </div>
        {(row.reason || row.ai || row.pages.length > 0) && <details className="ai-evidence">
          <summary><span>근거 · {row.ai ? modelName(row.model) ?? "AI" : "앱"}{row.tokens != null && ` · ${row.tokens} 토큰`}</span></summary>
          {row.ai && !row.appDecision && row.evidence && <label>내 분류
            <select disabled={locked || applyingReviews?.has(row.reviewId)}
              value={row.originalCategory ? row.category : ""}
              onChange={event => void classify(row, (event.target.value || null) as Category | null)}>
              <option value="">AI 원본 · {categoryLabels[row.originalCategory ?? row.category]}</option>
              {row.aUnique === 1 && row.bUnique === 1 && row.pages.length === 2 && <option value="variant">같은 장면</option>}
              <option value="extra">후기·광고</option>
              <option value="exclusive">판본 고유</option>
              <option value="review">추가 확인</option>
            </select>
          </label>}
          {row.readability && <p data-activity-gallery={row.b}>가독성 · {editionText(readabilityScores(row.readability) || modelName(row.readability.model) || "", row.a, row.b)}
            {" · "}확신도 {row.readability.confidence}% · {row.readability.reason}</p>}
          <p data-activity-gallery={row.b}>{editionText(row.reason, row.a, row.b)}</p>
          {aiDetail(row).map((detail, i) => <p key={i} data-activity-gallery={row.pages[i]?.side === "A" ? row.a : row.b}>{editionText(detail, row.a, row.b)}</p>)}
        </details>}
        </article>;
      })}
      {!snapshot.rows.length && <p>{filter ? "해당하는 비교 쌍이 없습니다." : "검토 대기 중인 판본이 없습니다."}</p>}
      {pages > 1 && <nav className="ai-pages" aria-label="판본 분석 결과 이동">
        <button type="button" className="mini-command" disabled={snapshot.page <= 1 || busy} onClick={() => update({ page: snapshot.page - 1 })}>이전</button>
        <span>{snapshot.page} / {pages}</span>
        <button type="button" className="mini-command" disabled={snapshot.page >= pages || busy} onClick={() => update({ page: snapshot.page + 1 })}>다음</button>
      </nav>}
    </div>}
  </section>;
}
