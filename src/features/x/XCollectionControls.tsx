import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { xError, type XCollectionView, type XSurfaceApi } from "./api";
import {
  loadXCollectionPreference, saveXCollectionPreference, saveXCollectionCardWidth,
  useXCollectionCardWidth, X_CARD_WIDTH, type XCollection,
} from "./collectionPreferences";

const views = [["original", "기본"], ["posts", "게시물 카드"], ["media", "미디어 카드"]] as const;
const pinKey = "atsumi.x.collection-split-pinned.v1";
function readPin() {
  try { return localStorage.getItem(pinKey) === "true"; } catch { return false; }
}

type Props = {
  api: XSurfaceApi;
  feed: XCollection;
  generation: number | null;
  enabled: boolean;
  onError: (message: string) => void;
  feedPane?: RefObject<HTMLDivElement | null>;
  onExpandChange?: (expanded: boolean) => void;
};

export function XCollectionControls({ api, feed, generation, enabled, onError, feedPane, onExpandChange }: Props) {
  const [preference, setPreference] = useState(() => loadXCollectionPreference(feed));
  const [pinned, setPinned] = useState(readPin);
  const [paneWidth, setPaneWidth] = useState(0);
  const width = useXCollectionCardWidth();
  const report = useRef(onError);
  report.current = onError;
  const mode: XCollectionView = preference.cards ? preference.basis : "original";
  const disabled = !enabled || !api.collectionView;
  // The native grid has 12 px padding and a 12 px gap. The visible count
  // can be smaller for a short collection or a scrollbar at the breakpoint.
  const columns = Math.max(1, Math.floor((paneWidth - 12) / (width + 12)));

  useLayoutEffect(() => {
    onExpandChange?.(preference.cards && !pinned && !disabled);
  }, [preference.cards, pinned, disabled, onExpandChange]);

  // The toolbar precedes the split pane. Wait until both sibling refs have
  // been attached, including when reopening a saved card mode on startup.
  useEffect(() => {
    const pane = feedPane?.current;
    if (!pane || !preference.cards) return;
    const measure = () => setPaneWidth(pane.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [feedPane, preference.cards]);

  useEffect(() => {
    if (!enabled || generation === null || !api.collectionView) return;
    let cancelled = false;
    void api.collectionView(generation, feed, mode, nextCollectionOrder(), width).catch(cause => {
      if (cancelled) return;
      report.current(xError(cause));
      if (mode !== "original") setPreference(previous => ({ ...previous, cards: false }));
    });
    return () => { cancelled = true; };
  }, [api, feed, generation, enabled, mode, width]);

  const change = (value: XCollectionView) => {
    const next = { cards: value !== "original", basis: value === "original" ? preference.basis : value, width };
    setPreference(next);
    if (!saveXCollectionPreference(feed, next)) onError("보기 방식을 저장하지 못했습니다.");
  };
  const togglePin = () => {
    setPinned(!pinned);
    try { localStorage.setItem(pinKey, String(!pinned)); }
    catch { onError("분할 고정 설정을 저장하지 못했습니다."); }
  };

  return <div className="x-collection-view-controls" aria-label="모음 보기 방식">
    <div className="ink-switch ink-switch-three" role="group" aria-label="보기 방식">
      {views.map(([value, text]) => <button key={value} type="button" aria-pressed={mode === value}
        disabled={disabled} onClick={() => change(value)}>{text}</button>)}
    </div>
    {preference.cards && <>
      <label className="x-card-scale">
        <span>카드 폭</span>
        <input type="range" aria-label="모음 카드 폭" min={X_CARD_WIDTH.min} max={X_CARD_WIDTH.max}
          step={X_CARD_WIDTH.step} value={width} aria-valuetext={width + "픽셀"} disabled={disabled}
          onChange={event => {
            if (!saveXCollectionCardWidth(event.currentTarget.valueAsNumber)) onError("카드 크기를 저장하지 못했습니다.");
          }} />
        <span className="x-card-measure">{width}px{paneWidth > 0 && <small>약 {columns}열</small>}</span>
      </label>
      <button type="button" className="x-split-pin" disabled={disabled} aria-pressed={pinned}
        title="선택한 게시물이 없어도 미리보기 공간 유지" onClick={togglePin}>
        <svg aria-hidden="true" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4">
          <rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M8 3v10"/>
        </svg>분할 고정
      </button>
    </>}
  </div>;
}
let collectionOrder=0;
function nextCollectionOrder(){return collectionOrder=Math.max(Date.now(),collectionOrder+1);}
