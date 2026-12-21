import { useLayoutEffect, useState } from "react";
import "./RecordingRows.css";

export function rowCapacity(columns: number, available: number, height: number, gap: number) {
  return columns * Math.max(1, Math.floor((available + gap) / (height + gap)));
}

// CSS determines the real column count. API cursor boundaries are not display boundaries.
export function useRecordingRows(scope: string) {
  const [grid, setGrid] = useState<HTMLDivElement | null>(null);
  const [shape, setShape] = useState({ columns: 0, base: 0 });
  const [requested, setRequested] = useState({ scope, minimum: 0 });
  useLayoutEffect(() => {
    setRequested(old => old.scope === scope ? old : { scope, minimum: 0 });
  }, [scope]);
  useLayoutEffect(() => {
    if (!grid) return;
    const viewport = grid.closest<HTMLElement>(".platform-media-library,.streaming-workspace");
    const measure = () => {
      const card = grid.firstElementChild as HTMLElement | null;
      if (!grid.clientWidth || !card?.offsetHeight) return;
      const style = getComputedStyle(grid);
      const columns = style.gridTemplateColumns.split(/\s+/).filter(t => parseFloat(t) > 0).length;
      if (!columns) return;
      const top = grid.getBoundingClientRect().top;
      const bottom = viewport ? viewport.getBoundingClientRect().bottom - viewport.scrollTop : window.innerHeight - window.scrollY;
      const base = rowCapacity(columns, bottom - top - 62, card.offsetHeight, parseFloat(style.rowGap) || 0);
      setShape(old => old.columns === columns && old.base === base ? old : { columns, base });
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    const watch = () => {
      ro?.disconnect(); ro?.observe(grid);
      if (viewport) ro?.observe(viewport);
      if (grid.firstElementChild) ro?.observe(grid.firstElementChild);
      measure();
    };
    const changes = new MutationObserver(watch);
    changes.observe(grid, { childList: true });
    window.addEventListener("resize", measure);
    watch();
    return () => { changes.disconnect(); ro?.disconnect(); window.removeEventListener("resize", measure); };
  }, [grid, scope]);
  const { columns, base } = shape;
  const minimum = requested.scope === scope ? requested.minimum : 0;
  // Showing the detail or selection pane must not drop cards (or their selection).
  useLayoutEffect(() => {
    if (base > minimum) setRequested({ scope, minimum: base });
  }, [scope, base, minimum]);
  const limit = columns ? Math.max(base, Math.ceil(minimum / columns) * columns) : Infinity;
  const batch = columns ? Math.ceil(12 / columns) * columns : 12;
  return { gridRef: setGrid, columns, limit, batch, more: () => {
    if (columns) setRequested({ scope, minimum: limit + batch });
  } };
}
