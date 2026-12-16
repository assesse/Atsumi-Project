import { useEffect, useRef, useState } from "react";
import { aiDetail, aiSuggestion, categoryLabels, estimateAi, overlapAi, scenePairs, type AiRow, type AiView, type Category,
  type ModelPreset, type Options, type Preview, type Progress } from "../downloadOverlap/ai";
import "./OverlapAiPanel.css";

type Props = {
  view: AiView;
  setView: (view: AiView) => void;
  onReview: (row: AiRow) => void;
  omitted: Set<string>;
  setOmitted: (values: Set<string>) => void;
  onSequence?: (reviewIds: readonly string[]) => void;
  sequenceBusy: boolean;
  applyingReviews?: ReadonlySet<string>;
  failedReviews?: ReadonlyMap<string, string>;
};

const message = (error: unknown) => typeof error === "string" && error.length < 160
  ? error : "AI 분류에 연결하지 못했습니다. 데스크톱 앱에서 다시 시도하세요.";

const usd = (value: number) => value > 0 && value < 0.001 ? "$0.001 미만" : "$" + value.toFixed(value < 0.1 ? 3 : 2);

function Estimate({ model, count, images, title }: {
  model: ModelPreset; count: number; images: number; title: string;
}) {
  if (!count) return null;
  const estimate = estimateAi(model, count, images);
  return <div>
    <strong>{title} {count}쌍 · {images}장</strong>
    <p>입력 약 {estimate.input.toLocaleString()} · 출력 약 {estimate.output.toLocaleString()} 토큰</p>
    <p>짧은 답변 {usd(estimate.cost)} · 출력 한도 소진 시 {usd(estimate.fullOutputCost)}</p>
  </div>;
}

export function OverlapAiPanel({ view, setView, onReview, omitted, setOmitted, onSequence, sequenceBusy, applyingReviews, failedReviews }: Props) {
  const { options, filter } = view;
  const [snapshot, setSnapshot] = useState<Preview>();
  const [progress, setProgress] = useState<Progress>();
  const [refresh, reload] = useState(0);
  const [settled, refreshResults] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const lastQuery = useRef<{ view: AiView; refresh: number } | null>(null);
  const previousApplying = useRef(applyingReviews);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const keyInput = useRef<HTMLInputElement>(null);
  const busy = Boolean(progress?.running);
  const models = snapshot?.models ?? [];
  const selected = models.find(m => m.id === options.model);
  const modelName = (id: string | null) => models.find(m => m.id === id)?.name ?? id;
  const fresh = Boolean(selected && snapshot?.model === options.model);
  const locked = busy || saving || loading || refreshing || !fresh;
  const keySaved = fresh && snapshot?.keySaved;
  const valid = Number.isInteger(options.images) && options.images >= 1 && options.images <= 200
    && Number.isInteger(options.requests) && options.requests >= 1 && options.requests <= 100;
  const update = (values: Partial<AiView>) => setView({ ...view, page: 1, ...values });
  const limits = (values: Partial<Options>) => update({ options: { ...options, ...values } });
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
    if (!valid) return;
    const timer = window.setTimeout(() => {
      overlapAi.preview(view).then(next => {
        if (!current) return;
        lastQuery.current = { view, refresh };
        setRefreshing(false);
        setSnapshot(next);
        setProgress(next.progress);
        setLoading(false);
      }).catch(err => {
        if (!current) return;
        setRefreshing(false);
        if (!inPlace) setSnapshot(undefined);
        setError(message(err));
        setLoading(false);
      });
    }, 120);
    return () => { current = false; window.clearTimeout(timer); };
  }, [view, refresh, valid, settled]);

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

  const batch = (snapshot?.batch ?? []).filter(item => !omitted.has(item.candidateId));
  const images = batch.reduce((sum, item) => sum + item.images, 0);
  const changeKey = async (remove: boolean) => {
    if (locked) return;
    const input = keyInput.current;
    const key = input?.value.trim();
    if (!remove && !key) { input?.focus(); return; }
    setSaving(true);
    if (input) input.value = "";
    try {
      await overlapAi.key(options.model, remove ? null : key!);
      setLoading(true);
      refreshData();
    } catch { setError("키를 변경하지 못했습니다. API 키와 Windows 사용자 권한을 확인하세요."); }
    finally { setSaving(false); }
  };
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
    if (!snapshot || locked || !batch.length || !snapshot.keySaved || !valid) return;
    setError("");
    setSaving(true);
    try {
      const next = await overlapAi.start(snapshot.token, options.model, batch.map(item => item.candidateId));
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
  const waiting = snapshot?.counts.waiting ?? 0;
  const pages = Math.ceil((snapshot?.filtered ?? 0) / 20);
  const total = Object.values(snapshot?.counts ?? {}).reduce((a, b) => a + b, 0);

  const ready = !busy && !loading && valid && fresh && snapshot && selected;
  return <section className="overlap-ai" aria-label="중복 갤러리 AI 분류">
    <div className="ai-results-heading">
      <strong>수동 검토 {snapshot && <b>{total}쌍</b>}</strong>
      <button type="button" className="text-button" disabled={busy || saving || !valid || loading}
        onClick={refreshData}>새로 고침</button>
    </div>
    <div className="ai-settings">
      <details className="ai-options" open={!keySaved || !valid}>
        <summary>{selected ? selected.name : "모델"} · {fresh && !keySaved ? "API 키 등록" : "설정"} · {options.difference}장 이하</summary>
        <div className="ai-controls">
          {selected && <>
            <label className="ai-model">AI 모델
              <select aria-label="AI 모델" value={options.model} disabled={busy || saving}
                onChange={e => {
                  if (keyInput.current) keyInput.current.value = "";
                  setLoading(true);
                  limits({ model: e.target.value });
                }}>
                {Array.from(new Set(models.map(m => m.provider))).map(company =>
                  <optgroup key={company} label={company}>
                    {models.filter(m => m.provider === company).map(m =>
                      <option key={m.id} value={m.id}>{m.provider} · {m.name} ({m.tier})</option>)}
                  </optgroup>)}
              </select>
            </label>
            <div className="ai-credential" key={options.model + String(keySaved)}>
              <span>{selected.provider} API 키 · {fresh ? keySaved ? "등록됨" : "등록 필요" : "확인 중"}</span>
              <div className="ai-key">
                <input type="password" aria-label={selected.provider + " API 키"} placeholder="API 키 입력" ref={keyInput}
                  autoComplete="off" spellCheck={false} disabled={locked} maxLength={512} />
                <button type="button" className="mini-command" disabled={locked} onClick={() => void changeKey(false)}>저장</button>
                {keySaved && <button type="button" className="mini-command" disabled={locked} onClick={() => void changeKey(true)}>키 삭제</button>}
              </div>
              <p>회사별 저장 · Windows 계정 암호화</p>
            </div>
          </>}
          <div className="ai-limits">
            <label>쌍당 차이<select value={options.difference} disabled={busy || saving}
              onChange={e => limits({ difference: Number(e.target.value) })}>
              {Array.from({ length: 8 }, (_, i) => <option key={i} value={i + 1}>{i + 1}장 이하</option>)}
            </select></label>
            <label>요청 한도<input type="number" min={1} max={100} disabled={busy || saving}
              value={options.requests || ""} onChange={e => limits({ requests: Number(e.target.value) })} /></label>
            <label>전송 장수<input type="number" min={1} max={200} disabled={busy || saving}
              value={options.images || ""} onChange={e => limits({ images: Number(e.target.value) })} /></label>
          </div>
          {!valid && <p role="alert">한 번에 요청 1~100회, 이미지 1~200장까지 설정하세요.</p>}
          {(snapshot?.counts.unavailable || view.retry) && <label className="ai-check">
            <input type="checkbox" checked={view.retry} disabled={locked} onChange={e => update({ retry: e.target.checked })} />
            검증 보류 재시도
          </label>}
          <p>양쪽 차이 합계 기준 · 분류 완료 건 제외</p>
        </div>
      </details>
      {ready && !!snapshot.requests && <div className="ai-plan">
        <details className="ai-batch">
          <summary>선택 {batch.length}쌍 · 최대 {images}장</summary>
          <div className="ai-choices">
            {snapshot.batch.map(item => <label className="ai-check" key={item.candidateId}>
              <input type="checkbox" checked={!omitted.has(item.candidateId)} disabled={locked}
                onChange={e => {
                  const next = new Set(omitted);
                  if (e.target.checked) next.delete(item.candidateId); else next.add(item.candidateId);
                  setOmitted(next);
                }} />
              #{item.a} ↔ #{item.b}<span>{item.images}장</span>
            </label>)}
          </div>
        </details>
        <details className="ai-cost">
          <summary>예상 {usd(estimateAi(selected, batch.length, images).cost)}</summary>
          <Estimate model={selected} count={batch.length} images={images} title="이번 선택" />
          <Estimate model={selected} count={waiting} images={snapshot.waitingImages} title="미분석 전체" />
          <p>100만 토큰당 입력 ${selected.inputRate.toFixed(2)} · 출력 ${selected.outputRate.toFixed(2)} (2026.12.16 표준 요금)</p>
          <p>요청당 입력 450·출력 5토큰에 장당 입력 {selected.imageTokens + 15}·출력 40토큰을 더한 추정입니다.
            실제 장수, 추론량, 요금제에 따라 달라집니다. 미분석 전체는 검증 보류를 제외합니다.</p>
        </details>
      </div>}
      {!busy && <>
        {ready && !snapshot.requests && <p>{waiting ? "전송 장수 한도 초과" : "새 분석 대상 없음"}</p>}
        {ready && batch.length > 0 && <>
          <p>차이 이미지(최대 512px)·쪽 정보 → {selected.provider} · 유료</p>
          {selected.provider === "Google" && <p>Google 무료 등급은 전송 내용을 제품 개선에 사용할 수 있습니다.</p>}
        </>}
        <button type="button" className="primary-button ai-start"
          disabled={locked || !keySaved || !batch.length || !valid} onClick={() => void run()}>
          {loading && valid ? "대상 확인 중…" : batch.length && valid ? `분석 시작 · 최대 ${batch.length}회` : "분석 시작"}
        </button>
      </>}
      {progress && progress.total > 0 && <div className="ai-progress" role="status">
        <strong>{busy ? progress.stopping ? "중단 중" : "분석 중" : progress.stopping || progress.error ? "중단됨" : "분석 완료"}
          {" "}{progress.done}/{progress.total}쌍{progress.skipped > 0 && ` · 건너뜀 ${progress.skipped}쌍`}</strong>
        <span title={modelName(progress.model) ?? undefined}>{progress.calls}회 · {progress.images}장 · {progress.tokens.toLocaleString()} 토큰</span>
        {busy && <><progress value={progress.done + progress.skipped} max={progress.total} />
          <button type="button" className="mini-command" title="현재 요청까지 마치고 중단합니다."
            disabled={progress.stopping} onClick={() => void stop()}>분석 중단</button>
        </>}
        {progress.error && <p role="alert">{progress.error}</p>}
      </div>}
      {error && <p role="alert">{error}</p>}
    </div>
    {snapshot && <div className="ai-filters" role="group" aria-label="분류 결과 필터">
      <button type="button" className="mini-command" aria-pressed={!filter} disabled={busy || saving}
        onClick={() => update({ filter: null })}>전체 {total}</button>
      {(Object.keys(categoryLabels) as Category[]).filter(c => snapshot.counts[c] || c === filter).map(c =>
        <button key={c} type="button" className="mini-command" aria-pressed={filter === c} disabled={busy || saving}
          onClick={() => update({ filter: c })}>{categoryLabels[c]} {snapshot.counts[c] ?? 0}</button>)}
    </div>}
    {snapshot && !loading && filter && onSequence && snapshot.reviewIds.length > 0 &&
      <button type="button" className="mini-command" disabled={locked || sequenceBusy}
        title="선택한 분류가 있는 검토 전체를 엽니다. 한 검토에 여러 판본이 포함될 수 있습니다."
        onClick={() => onSequence(snapshot.reviewIds)}>
        {categoryLabels[filter]} · {snapshot.reviewIds.length}건 순차 검토
      </button>}
    {snapshot && !loading && <div className="ai-results">
      {snapshot.rows.map(row => {
        const pairs = scenePairs(row);
        const paired = pairs.length;
        const aGap = row.aUnique - paired, bGap = row.bUnique - paired;
        return <article key={row.candidateId}>
        <div className="ai-pair">
          <strong data-category={row.category}>{row.originalCategory ? "내 분류 · " : row.ai && "AI · "}{categoryLabels[row.category]}</strong>
          {applyingReviews?.has(row.reviewId) ? <span role="status">적용 중</span>
            : failedReviews?.has(row.reviewId) ? <strong title={failedReviews.get(row.reviewId)}>재검토 필요</strong>
            : row.ai && <span className="ai-suggestion">{aiSuggestion(row)}</span>}
          <button type="button" className="mini-command" onClick={() => onReview(row)}>비교</button>
        </div>
        <div className="ai-alignment">
          <span>A #{row.a} <b data-gap={aGap > 0}>{paired === 1 && !aGap ? pairs[0]!.a + "쪽" : "+" + aGap}</b></span>
          <span>대응 {row.matched + paired}</span>
          <span>B #{row.b} <b data-gap={bGap > 0}>{paired === 1 && !bGap ? pairs[0]!.b + "쪽" : "+" + bGap}</b></span>
        </div>
        {(row.ai || row.pages.length > 0 || row.category === "unavailable") && <details className="ai-evidence">
          <summary>근거 · {row.ai ? modelName(row.model) ?? "AI" : "로컬"}{row.tokens != null && ` · ${row.tokens} 토큰`}</summary>
          {row.ai && row.evidence && <label>내 분류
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
          <p>{row.reason}</p>
          {aiDetail(row).map((detail, i) => <p key={i}>{detail}</p>)}
        </details>}
        </article>;
      })}
      {!snapshot.rows.length && <p>해당하는 비교 쌍이 없습니다.</p>}
      {pages > 1 && <nav className="ai-pages" aria-label="AI 분류 결과 이동">
        <button type="button" className="mini-command" disabled={snapshot.page <= 1 || busy} onClick={() => update({ page: snapshot.page - 1 })}>이전</button>
        <span>{snapshot.page} / {pages}</span>
        <button type="button" className="mini-command" disabled={snapshot.page >= pages || busy} onClick={() => update({ page: snapshot.page + 1 })}>다음</button>
      </nav>}
    </div>}
  </section>;
}
