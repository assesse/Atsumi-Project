import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import "./DifferenceNavigator.css";

type Options<T> = {
  scope: string;
  columns: readonly T[];
  visible: readonly T[];
  differences: ReadonlySet<T>;
  scroller: RefObject<HTMLDivElement | null>;
  stride: number;
  fixedWidth: number;
  onMove: (scrollLeft: number) => void;
  ready?: boolean;
};

function closest(indices: readonly number[], target: number) {
  return indices.reduce((best, index) =>
    Math.abs(index - target) < Math.abs(best - target) ? index : best, indices[0] ?? -1);
}

// The cursor identifies a source column. The window measures the scrollable
// portion of the filtered grid, excluding its sticky labels and overscan.
export function useDifferenceNavigation<T extends { key: string }>({
  scope, columns, visible, differences, scroller, stride, fixedWidth, onMove, ready = true,
}: Options<T>) {
  const [cursor, setCursor] = useState<{ scope: string; key: string }>();
  const [frame, setFrame] = useState({ left: 0, width: 1 });
  const pending = useRef<number | null>(null);
  const lastScroll = useRef<number | null>(null);
  const source = useMemo(() => new Map(columns.map((item, i) => [item.key, i])), [columns]);
  const indices = useMemo(() => visible.map(item => source.get(item.key)!), [visible, source]);
  const marks = useMemo(() => visible.flatMap((item, i) => differences.has(item) ? [i] : []), [visible, differences]);
  const current = cursor?.scope === scope && ready ? source.get(cursor.key) ?? -1 : -1;
  const position = indices.indexOf(current);
  const total = visible.length;

  useLayoutEffect(() => {
    pending.current = null;
    lastScroll.current = null;
    setCursor(undefined);
  }, [scope, ready]);

  const focus = (index: number) => {
    const item = columns[index];
    setCursor(item ? { scope, key: item.key } : undefined);
  };
  const measure = (pane: HTMLDivElement) => {
    const usable = Math.max(1, pane.clientWidth - fixedWidth);
    const content = total * stride;
    const max = pane.scrollWidth > 0 ? pane.scrollWidth - pane.clientWidth : content - usable;
    const width = max > 0 && total ? usable / (max + usable) : 1;
    const left = max > 0 ? Math.max(0, Math.min(1, pane.scrollLeft / max)) * (1 - width) : 0;
    setFrame(old => old.left === left && old.width === width ? old : { left, width });
    return { usable, max: Math.max(0, max) };
  };

  useLayoutEffect(() => {
    const pane = scroller.current;
    if (!pane || !ready) return;
    const resize = () => measure(pane);
    resize();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(resize);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [scope, ready, scroller, fixedWidth, stride, total]);

  useLayoutEffect(() => {
    const pane = scroller.current;
    if (!pane || pending.current === null) return;
    const target = closest(indices, pending.current);
    pending.current = null;
    if (target < 0) { focus(-1); measure(pane); return; }
    const { usable, max } = measure(pane);
    const index = indices.indexOf(target);
    const centered = (index + .5) * stride - usable / 2;
    const atEnd = total - index <= Math.min(3, Math.floor(usable / stride));
    pane.scrollLeft = atEnd ? max : Math.min(max, Math.max(0, centered));
    lastScroll.current = pane.scrollLeft;
    measure(pane);
    const viewport = pane.closest<HTMLElement>(".review-scroll");
    const toolbar = pane.parentElement?.querySelector<HTMLElement>(".difference-nav");
    if (viewport && toolbar) {
      const bounds = viewport.getBoundingClientRect();
      const room = toolbar.getBoundingClientRect().top - bounds.top;
      const hidden = pane.getBoundingClientRect().bottom - bounds.bottom;
      if (room > 0 && hidden > 0) viewport.scrollTop += Math.min(room, hidden);
    }
    onMove(pane.scrollLeft);
    if (current !== target) focus(target);
  });

  const onScroll = (left: number) => {
    const pane = scroller.current;
    if (!ready || !pane) return;
    const { usable } = measure(pane);
    if (lastScroll.current === left) return;
    lastScroll.current = left;
    const middle = Math.floor((left + usable / 2) / stride);
    focus(indices[Math.min(total - 1, middle)] ?? -1);
  };
  const go = (index: number) => {
    const target = indices[index];
    if (target === undefined) return;
    pending.current = target;
    focus(target);
  };
  const slide = (fraction: number) => {
    const pane = scroller.current;
    if (!pane) return;
    const { max } = measure(pane);
    pane.scrollLeft = Math.max(0, Math.min(1, fraction)) * max;
    onScroll(pane.scrollLeft);
    onMove(pane.scrollLeft);
  };
  const changeFilters = (update: () => void) => {
    pending.current = Math.max(0, current);
    update();
  };
  const navigator = (filters?: ReactNode) => !ready || !columns.length ? filters ?? null : (
    <DifferenceNavigator total={total} marks={marks} position={position} frame={frame}
      filters={filters}
      go={go} slide={slide} />
  );
  return { navigator, onScroll, changeFilters, focus };
}

function DifferenceNavigator({ total, marks, position, frame, filters, go, slide }: {
  total: number; marks: number[]; position: number; frame: { left: number; width: number };
  filters?: ReactNode; go: (i: number) => void; slide: (fraction: number) => void;
}) {
  const drag = useRef<{ start: number; fraction: number; moved: boolean } | null>(null);
  const steps = Math.min(total, 120);
  const buckets = useMemo(() => new Set(marks.map(i => Math.floor(i * steps / total))), [marks, steps, total]);
  const step = (direction: number) => {
    const next = direction > 0
      ? marks.find(i => i > position) ?? marks[0]
      : marks[marks.findIndex(i => i >= position) - 1] ?? marks.at(-1);
    if (next !== undefined) go(next);
  };
  const first = Math.floor(frame.left * total + .00001) + 1;
  const last = Math.ceil((frame.left + frame.width) * total - .00001);
  const range = total ? "표시 중 " + first + "–" + last + " / " + total + "열" : "표시할 열 없음";
  return <div className="difference-nav" role="group" aria-label="판본 차이 탐색"
    onKeyDown={event => {
      if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      event.stopPropagation();
      step(event.key === "ArrowRight" ? 1 : -1);
    }}>
    {filters}
    <button type="button" className="difference-track" aria-label="차이 위치 선택" disabled={!total}
      title={range + " · 클릭으로 이동 · 테두리를 끌어 스크롤 · 좌우 키로 차이 순회"}
      onPointerDown={event => {
        drag.current = null;
        if (event.button !== 0 || frame.width >= 1 || !(event.target as Element).closest(".difference-window")) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { start: event.clientX, fraction: frame.left / (1 - frame.width), moved: false };
      }}
      onPointerMove={event => {
        if (!drag.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const delta = event.clientX - drag.current.start;
        if (!drag.current.moved && Math.abs(delta) < 3) return;
        drag.current.moved = true;
        slide(drag.current.fraction + delta / (event.currentTarget.clientWidth * (1 - frame.width)));
      }}
      onPointerCancel={() => { drag.current = null; }}
      onClick={event => {
        const box = event.currentTarget.getBoundingClientRect();
        if (!event.detail || !box.width) return step(1);
        if (drag.current?.moved) { drag.current = null; return; }
        go(Math.min(total - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * total))));
      }}>
      {Array.from({ length: steps }, (_, i) => <i key={i} data-change={buckets.has(i) || undefined} />)}
      {total > 0 && <span className="difference-window" aria-hidden="true"
        data-range={first + "-" + last} data-scrollable={frame.width < 1 || undefined}
        style={{ left: frame.left * 100 + "%", width: frame.width * 100 + "%" }} />}
    </button>
    <span className="sr-only" role="status">{range}</span>
    <div className="difference-arrows">
      <button type="button" disabled={!marks.length} aria-label="이전 차이" title="이전 차이 (←)" onClick={() => step(-1)}>‹</button>
      <button type="button" disabled={!marks.length} aria-label="다음 차이" title="다음 차이 (→)" onClick={() => step(1)}>›</button>
    </div>
  </div>;
}
