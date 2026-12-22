import { useLayoutEffect, useRef, useState } from "react";
import { platformIcons } from "../../app/platformIcons";
import type { YouTubeMetadata } from "../youtube/model";

export const providers = { chzzk: "치지직", youtube: "YouTube", soop: "SOOP" } as const;
export type ExploreSite = keyof typeof providers;

export type YouTubeLive = { id: string; title: string; author: string; channel: string | null };
export type YouTubeSample = { title: string; live: YouTubeLive | null };
export type BrowserTab = { id: number; title: string; start?: string };
const LIMIT = 24;

// The workspace stays mounted during Live, library and provider switches. Do not
// store personal titles, URLs or previous navigation in the application database.
export function useExploreTabs(site: ExploreSite, notice?: (msg: string) => void, onLive?: (item: YouTubeMetadata) => void) {
  const home = (id: number): BrowserTab => ({ id, title: providers[site] });
  const [state, set] = useState(() => ({ items: [home(1)], selected: 1 }));
  const next = useRef(2);
  const selected = state.items.find(t => t.id === state.selected)!;
  const full = state.items.length >= LIMIT;
  const open = (start?: string) => {
    if (full) { notice?.("열린 탭 하나를 닫은 후 다시 시도해 주세요."); return; }
    const tab = { ...home(next.current++), start };
    set(old => old.items.length >= LIMIT ? old : { items: [...old.items, tab], selected: tab.id });
  };
  const remove = (id: number) => {
    const replacement = home(next.current++);
    set(old => {
      const index = old.items.findIndex(t => t.id === id);
      if (index < 0) return old;
      const items = old.items.filter(t => t.id !== id);
      if (!items.length) items.push(replacement);
      return { items, selected: id === old.selected ? items[Math.min(index, items.length - 1)]!.id : old.selected };
    });
  };
  const select = (id: number) => set(old => old.items.some(t => t.id === id) ? { ...old, selected: id } : old);
  const rename = (id: number, title: string) => set(old =>
    old.items.some(t => t.id === id && t.title !== title) ?
      { ...old, items: old.items.map(t => t.id === id ? { ...t, title } : t) } : old);
  return { site, items: state.items, selected, open, remove, rename, select, full, onLive };
}
export type ExploreTabs = ReturnType<typeof useExploreTabs>;

export function ExploreTabBar({ tabs, close, privacy }: {
  tabs: ExploreTabs; close: (id: number) => void; privacy: boolean;
}) {
  const label = providers[tabs.site];
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [tabs.selected.id]);
  return <div className="site-explore-tabs">
    <div ref={strip} role="tablist" className="site-explore-strip" aria-label={label + " 탐색 탭"}
      onWheel={ev => {
        if (!ev.deltaY || ev.ctrlKey || ev.currentTarget.scrollWidth <= ev.currentTarget.clientWidth) return;
        ev.currentTarget.scrollLeft += ev.deltaY;
      }}>
      {tabs.items.map((tab, i) => {
        const selected = tabs.selected.id === tab.id;
        const title = privacy ? label : tab.title;
        return <div key={tab.id} className="site-explore-tab" data-selected={selected}
          onMouseDown={ev => { if (ev.button === 1) ev.preventDefault(); }}
          onAuxClick={ev => { if (ev.button === 1 && !privacy) { ev.preventDefault(); close(tab.id); } }}>
          <button type="button" role="tab" title={title} aria-selected={selected} tabIndex={selected ? 0 : -1}
            disabled={privacy} onClick={() => tabs.select(tab.id)}
            onKeyDown={ev => {
              if (ev.key === "Delete") { ev.preventDefault(); close(tab.id); return; }
              const n = tabs.items.length;
              const at = ({ ArrowRight: (i+1)%n, ArrowLeft: (i+n-1)%n, Home: 0, End: n-1 } as Record<string,number>)[ev.key];
              if (at === undefined) return;
              ev.preventDefault();
              tabs.select(tabs.items[at]!.id);
              strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[at]?.focus();
            }}>
            <img alt="" width="16" height="16" src={platformIcons[tabs.site]} />
            <span>{title}</span>
          </button>
          <button className="site-explore-close" type="button" aria-label={title+" 탭 닫기"} title="탭 닫기"
            disabled={privacy} onClick={() => close(tab.id)}>
            <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><path d="m4 4 8 8m0-8-8 8"/></svg>
          </button>
        </div>;
      })}
    </div>
    <button type="button" className="official-explore-icon" aria-label="새 탭" title={tabs.full ? "탭을 하나 닫아 주세요" : "새 탭"}
      disabled={privacy || tabs.full} onClick={() => tabs.open()}>
      <svg aria-hidden="true" viewBox="0 0 20 20" stroke="currentColor" strokeLinecap="round" strokeWidth="1.6"><path d="M10 4v12M4 10h12"/></svg>
    </button>
  </div>;
}
