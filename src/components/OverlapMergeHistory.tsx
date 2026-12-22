import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { ApiResult } from "../api/contracts";
import type { GalleryId } from "../core/types";

export type MergeHistoryItem = {
  mergeId: string; reviewId: string; createdAt: string;
  sourceGalleryId: GalleryId; targetGalleryId: GalleryId;
  sourceEntryId: string; targetEntryId: string;
  sourcePages: number; originalPages: number; mergedPages: number;
  restored: boolean; available: boolean;
};

export function OverlapMergeHistory({ onRestored }: { onRestored: (item: MergeHistoryItem) => void }) {
  const [rows, setRows] = useState<MergeHistoryItem[]>([]);
  const [query, setQuery] = useState("");
  const [version, refresh] = useState(0);
  const [pending, setPending] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const busy = useRef(false);
  useEffect(() => {
    let active = true;
    setLoading(true);
    void invoke<ApiResult<MergeHistoryItem[]>>("download_overlap_merge_history").then(result => {
      if (!active) return;
      if (result.ok) setRows(result.data);
      else setError(result.error.message);
    }).catch(() => { if (active) setError("병합 기록을 불러오지 못했습니다."); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [version]);

  const undo = async ({ mergeId, reviewId }: MergeHistoryItem) => {
    if (busy.current) return;
    busy.current = true;
    setError("");
    setPending(mergeId);
    try {
      const result = await invoke<ApiResult<MergeHistoryItem>>("download_overlap_merge_undo", { mergeId, reviewId });
      if (result.ok) {
        setRows(items => items.map(item => item.mergeId === mergeId ? result.data : item));
        onRestored(result.data);
        refresh(v => v + 1);
      } else setError(result.error.message);
    } catch { setError("복구 결과를 확인할 수 없습니다. 기록을 새로 고쳐주세요."); }
    finally { setPending(""); busy.current = false; }
  };
  const numbers = query.match(/\d+/g) ?? [];
  const shown = rows.filter(r => numbers.every(n => [r.sourceGalleryId, r.targetGalleryId].some(id => String(id).includes(n))));
  return <section className="merge-history" aria-label="병합 복구">
    <div>
      <input type="search" placeholder="앨범 번호" aria-label="병합 앨범 번호" value={query} onChange={e => setQuery(e.target.value)} />
      <button type="button" className="mini-command" disabled={loading || Boolean(pending)}
        onClick={() => { setError(""); refresh(v => v + 1); }}>새로 고침</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!shown.length && !error && <small>{loading ? "불러오는 중…" : "해당 병합 기록이 없습니다."}</small>}
    {shown.map(r => <article key={r.mergeId}>
      <div>
        <strong><span data-activity-gallery={r.sourceGalleryId}>#{r.sourceGalleryId}</span> · <span data-activity-gallery={r.targetGalleryId}>#{r.targetGalleryId}</span></strong>
        <span><span data-activity-gallery={r.targetGalleryId}>{r.mergedPages}장</span> → <span data-activity-gallery={r.sourceGalleryId}>{r.sourcePages}장</span> + <span data-activity-gallery={r.targetGalleryId}>{r.originalPages}장</span></span>
        <time dateTime={r.createdAt}>{new Date(r.createdAt).toLocaleString("ko-KR", { dateStyle: "short", timeStyle: "short" })}</time>
      </div>
      {r.restored ? <b>복구 완료</b> : r.available ?
        <button type="button" className="mini-command" disabled={Boolean(pending) || loading}
          title="병합 전 두 앨범을 복원하고 현재 병합본은 백업합니다" onClick={() => void undo(r)}>
          {pending === r.mergeId ? "복구 중…" : "두 원본 복구"}
        </button> : <small title="최근 병합과 앨범 상태를 확인하세요">복구 보류</small>}
    </article>)}
  </section>;
}
