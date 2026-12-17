import { memo, useEffect, useMemo, useRef, useState } from "react";
import { ToastSlot } from "../app/ToastStack";
import { credentialProvider, estimateAi, groupImages, loadAiView, overlapAi, retryStatus, usd, type Progress, type ReadingPreview, type ReadingRow } from "../downloadOverlap/ai";
import { countImages, firstBatch, leadSeconds, recordPairDuration, type ReadingQueue } from "../downloadOverlap/readabilityTiming";
import { useReadabilityPopup } from "../downloadOverlap/useReadabilityPopup";
import "./OverlapReadabilityNotice.css";

type Props = {
  pending: ReadonlyMap<string, number>; queue: ReadingQueue | null;
  refresh: number; request: number; hidden: boolean; automatic: boolean;
  onCount: (n: number) => void;
  onFeedback: (message: string) => void;
};

export const OverlapReadabilityNotice = memo(function OverlapReadabilityNotice({
  pending, queue, refresh, request, hidden, automatic, onCount, onFeedback,
}: Props) {
  const [options, setOptions] = useState(() => loadAiView().options);
  const [snapshot, setSnapshot] = useState<ReadingPreview>();
  const [progress, setProgress] = useState<Progress>();
  const [selected, setSelected] = useState<Set<string>>();
  const [version, reload] = useState(0);
  const startedAt = useRef<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  const feedback = useRef(onFeedback);
  feedback.current = onFeedback;
  const busy = Boolean(progress?.running);
  const query = () => reload(v => v + 1);

  useEffect(() => {
    const edited = (event: Event) => {
      const saved = loadAiView().options;
      const model = (event as CustomEvent<string>).detail;
      setOptions({ ...saved, model: model || saved.model });
      setSelected(undefined);
      query();
    };
    const changed = () => query();
    window.addEventListener("atsumi-overlap-ai-options", edited);
    window.addEventListener("atsumi-overlap-classification-started", changed);
    return () => {
      window.removeEventListener("atsumi-overlap-ai-options", edited);
      window.removeEventListener("atsumi-overlap-classification-started", changed);
    };
  }, []);

  useEffect(() => {
    if (busy || acting || hidden) return;
    let current = true;
    setLoading(true);
    const timer = window.setTimeout(() => {
      void overlapAi.readability(options).then(next => {
        if (!current) return;
        setSnapshot(next);
        setError("");
        setProgress(next.progress);
        setLoading(false);
        if (!next.rows.length) setSelected(undefined);
      }).catch(() => {
        if (!current) return;
        setLoading(true);
        setError("가독성 비교 대상을 확인하지 못했습니다.");
      });
    }, 380);
    return () => { current = false; window.clearTimeout(timer); };
  }, [refresh, request, options, version, busy, acting, hidden]);

  // A download tick only affects eligibility and timing. The full local preview
  // is refreshed on new AI evidence, settings changes and explicit reopening.
  const rows = useMemo(() => (snapshot?.rows ?? []).filter(row => pending.has(row.reviewId)), [snapshot, pending]);
  const chosen = selected ?? firstBatch(rows, options);
  const batch = rows.filter(item => chosen.has(item.candidateId));
  const images = countImages(batch);
  const lead = leadSeconds(batch.length, options.model, automatic);
  const { open, dismiss, setHover, setFocused } = useReadabilityPopup({
    rows, queue, lead, request, hidden, blocked: loading || acting, busy,
  });
  useEffect(() => { onCount(rows.length); }, [onCount, rows.length]);
  useEffect(() => () => onCount(0), [onCount]);
  useEffect(() => {
    if (!open && !busy) setSelected(undefined);
  }, [open, busy]);

  useEffect(() => {
    if (!busy) return;
    let current = true;
    const timer = window.setInterval(() => {
      void overlapAi.status().then(next => {
        if (!current) return;
        setProgress(next);
        if (!next.running && next.scope === "readability") {
          if (startedAt.current !== null && next.model && next.done && !next.error && !next.stopping && !next.skipped && !next.retries) {
            recordPairDuration(performance.now() - startedAt.current, next.done, next.model);
          }
          startedAt.current = null;
          dismiss();
          setSelected(undefined);
          feedback.current(next.error ?? `가독성 비교 ${next.done}쌍 완료 · ${next.images}장 · ${next.tokens.toLocaleString()} 토큰`);
          window.dispatchEvent(new Event("atsumi-overlap-ai-status"));
        }
      }).catch(() => { if (current) setError("진행 상태를 확인하지 못했습니다."); });
    }, 1000);
    return () => { current = false; window.clearInterval(timer); };
  }, [busy, dismiss]);

  if (hidden || !open || !snapshot || !rows.length) return null;
  const model = snapshot.models.find(m => m.id === snapshot.model);
  if (!model) return null;
  const over = images > options.images || batch.length > options.requests;
  const ready = snapshot.keys.includes(model.id);
  const locked = busy || loading || acting || options.model !== model.id;
  const run = async () => {
    if (locked || !ready || over || !images) return;
    setActing(true);
    setError("");
    try {
      const startTime = performance.now();
      const next = await overlapAi.start(snapshot.token, model.id, batch.map(r => r.candidateId));
      if (next.running) startedAt.current = startTime;
      setProgress(next);
      window.dispatchEvent(new Event("atsumi-overlap-ai-status"));
    } catch { setError("전송 목록이 변경되었습니다. 다시 확인해 주세요."); }
    finally { setActing(false); }
  };
  const estimate = (items: ReadingRow[]) => usd(estimateAi(model,
    groupImages(items.map(r => r.samples.length * 2)), snapshot.usage, true).cost);
  const waiting = progress?.scope === "readability" && retryStatus(progress);

  return <ToastSlot>
    <aside className="reading-notice" aria-label="말풍선 가독성 비교 알림"
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => setFocused(true)} onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}>
      <header><strong role="status">말풍선 가독성 비교 필요</strong>
        <button type="button" className="text-button" onClick={dismiss}>{busy ? "닫기" : "나중에"}</button>
      </header>
      <div>전체 {rows.length}쌍 · {countImages(rows)}장 · 예상 {estimate(rows)}</div>
      <select aria-label="가독성 비교 모델" disabled={acting || busy}
        value={options.model} onChange={e => { setError(""); setOptions({ ...options, model: e.target.value }); }}>
        {snapshot.models.map(p => <option key={p.id} value={p.id}>{p.provider} · {p.name}{snapshot.keys.includes(p.id) ? "" : " (키 필요)"}</option>)}
      </select>
      <details>
        <summary>전송 선택 · {batch.length}쌍 · {images}장{lead > 0 && !over ? ` · 약 ${lead}초` : ""}</summary>
        <div className="reading-choices">
          <button type="button" className="text-button" disabled={locked} onClick={() => setSelected(batch.length ? new Set() : undefined)}>
            {batch.length ? "선택 해제" : "전송 조건만큼 선택"}
          </button>
          {rows.map(item => <label key={item.candidateId}>
            <input type="checkbox" checked={chosen.has(item.candidateId)} disabled={locked}
              onChange={event => {
                const copy = new Set(chosen);
                if (event.target.checked) copy.add(item.candidateId); else copy.delete(item.candidateId);
                setSelected(copy);
              }} />
            <span>#{item.a} ↔ #{item.b}
              <small>{item.samples.map(([a,b]) => `A ${a}쪽 / B ${b}쪽`).join(" · ")}</small>
            </span>
            {countImages([item])}장
          </label>)}
        </div>
      </details>
      <small>공통 장면(긴 변 최대 2048px) → {model.provider} · {automatic ? "판정 후 자동 정리" : "자동 정리 꺼짐"}</small>
      {model.provider === "Google" && <small>Google 무료 등급은 전송 내용을 제품 개선에 사용할 수 있습니다.</small>}
      {!ready && <small>AI 분류에서 {credentialProvider[model.provider]} API 키를 등록하세요.</small>}
      {(over || (!batch.length && firstBatch(rows, options).size === 0)) &&
        <small role="alert">현재 전송 조건은 {options.requests}쌍 · {options.images}장 이내입니다.</small>}
      {error && <span role="alert">{error} <button type="button" className="text-button" onClick={() => { setError(""); query(); }}>새로 고침</button></span>}
      {waiting && <small role="status">{waiting}</small>}
      {busy && progress?.scope === "readability" ? <button type="button" className="mini-command" disabled={progress.stopping}
        onClick={() => void overlapAi.stop().then(setProgress).catch(() => setError("중단 요청에 실패했습니다."))}>
        {progress.done}/{progress.total}쌍 · 비교 중단
      </button> : <button type="button" className="primary-button" onClick={() => void run()}
        disabled={locked || !ready || !images || over}>
        {busy ? "AI 분류 중" : `${images}장 전송 · 예상 ${estimate(batch)}`}
      </button>}
    </aside>
  </ToastSlot>;
});
