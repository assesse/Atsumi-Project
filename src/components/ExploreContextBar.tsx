import { useEffect, useLayoutEffect, useRef } from "react";
import { FluentIcon } from "./FluentIcon";
import { MovingTabs } from "./WindowMotion";

export type ExploreContextTab = {
  id: string;
  label: string;
  page?: number;
  totalPages?: number;
  busy: boolean;
};

type ExploreContextBarProps = {
  tabs: ExploreContextTab[];
  activeId: string;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
};

export function ExploreContextBar({
  tabs,
  activeId,
  onActivate,
  onClose,
}: ExploreContextBarProps) {
  const tabList = useRef<HTMLDivElement>(null);
  const present = tabs.some(tab => tab.id === activeId);
  useLayoutEffect(() => {
    const strip = tabList.current;
    const active = strip?.querySelector<HTMLElement>(".window-motion:not([inert]) > .explore-context-tab-shell.is-active");
    if (!strip || !active) return;
    const reveal = () => {
      // The positioned strip is the offset parent. Use the full tab width,
      // including close, independent of the entrance animation's transform.
      const left = active.offsetLeft;
      const right = left + active.offsetWidth;
      if (left < strip.scrollLeft) strip.scrollLeft = left;
      else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(active);
    return () => observer.disconnect();
  }, [activeId, present]);
  useEffect(() => {
    const strip = tabList.current;
    if (!strip) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) return;
      const before = strip.scrollLeft;
      strip.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1);
      if (strip.scrollLeft !== before) event.preventDefault();
    };
    strip.addEventListener("wheel", onWheel, { passive: false });
    return () => strip.removeEventListener("wheel", onWheel);
  }, [present]);
  if (!present) return null;

  return (
    <section className="explore-context-bar" aria-label="열린 탐색">
      <div ref={tabList} className="explore-context-tabs" role="tablist" aria-label="탐색 세션">
        <MovingTabs>{tabs.map((tab) => {
          const active = tab.id === activeId;
          const label = tab.label.trim() || "전체 탐색";
          const pageDescription = tab.page === undefined
            ? null
            : `${tab.page} / ${Math.max(1, tab.totalPages ?? 1)} 페이지`;
          const accessibleStatus = [tab.busy ? "불러오는 중" : null, pageDescription]
            .filter(Boolean)
            .join(", ");
          return (
            <div className={`explore-context-tab-shell${active ? " is-active" : ""}`} key={tab.id}>
              <button
                type="button"
                className="explore-context-tab"
                role="tab"
                aria-selected={active}
                aria-controls="gallery-viewport"
                aria-busy={tab.busy || undefined}
                aria-label={accessibleStatus ? `${label}, ${accessibleStatus}` : label}
                data-explore-context-id={tab.id}
                onClick={() => onActivate(tab.id)}
              >
                <i className={`spinner explore-context-spinner${tab.busy ? " is-busy" : ""}`} aria-hidden="true" />
                <span>{label}</span>
              </button>
              <button
                type="button"
                className="explore-context-close"
                aria-label={`${label} 탐색 닫기`}
                title="탐색 닫기"
                onClick={() => onClose(tab.id)}
              >
                <FluentIcon glyph="\uE711" />
              </button>
            </div>
          );
        })}</MovingTabs>
      </div>
    </section>
  );
}
