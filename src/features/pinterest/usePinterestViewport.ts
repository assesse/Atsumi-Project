import { useLayoutEffect, useRef, useState, type RefObject } from "react";

const DEFAULT_SIZE = 48;
type Options = {
  scope: string; enabled: boolean; explore: boolean; count: number;
  cursor?: string | null; loadMore: () => Promise<void>;
};

// Fill the first viewport, independent of scroll position. Never issue requests
// for hidden tabs, local libraries, or an exhausted/looping continuation.
export function usePinterestViewport(workspace: RefObject<HTMLElement | null>, options: Options) {
  const { scope, enabled, count, cursor, explore } = options;
  const [expanded, setExpanded] = useState({ scope, size: DEFAULT_SIZE });
  const size = explore && expanded.scope === scope ? expanded.size : DEFAULT_SIZE;
  const recent = useRef({ scope, seen: new Set<string>() });
  const latest = useRef(options);
  latest.current = options;
  useLayoutEffect(() => {
    if (recent.current.scope !== scope) recent.current = { scope, seen: new Set() };
    const root = workspace.current;
    const grid = root?.querySelector<HTMLElement>(".pinterest-grid");
    if (!enabled || !root || !grid || !count) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!latest.current.enabled || latest.current.scope !== scope || !grid.isConnected || !root.clientHeight || !grid.clientWidth) return;
      const available = root.getBoundingClientRect().top + root.clientHeight - grid.getBoundingClientRect().top - root.scrollTop;
      const floor = Number(grid.dataset.masonryFloor), columns = Number(grid.dataset.masonryColumns);
      if (!columns || !Number.isFinite(floor) || available <= floor + 1) return;
      if (count > size) {
        setExpanded({ scope, size: Math.min(1200, size + columns) });
      } else if (cursor && count < 1200 && !recent.current.seen.has(cursor) && recent.current.seen.size < 12) {
        recent.current.seen.add(cursor);
        void latest.current.loadMore();
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    observer?.observe(root);
    observer?.observe(grid);
    const mutations = new MutationObserver(schedule);
    mutations.observe(grid, { attributes: true, attributeFilter: ["data-masonry-floor", "data-masonry-columns"] });
    schedule();
    return () => { if (frame) cancelAnimationFrame(frame); observer?.disconnect(); mutations.disconnect(); };
  }, [scope, size, count, enabled, cursor, workspace]);
  return size;
}
