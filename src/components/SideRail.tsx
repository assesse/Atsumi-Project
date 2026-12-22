import { BrowserLauncher } from "../features/browser/BrowserLauncher";
import { Fragment, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  workspaceRegistry,
  hasCommunity,
  workspaces,
  type ContentSource,
  type WorkspaceNavigationItem,
  type WorkspaceViewId,
} from "../app/workspaceRegistry";
import { FluentIcon } from "./FluentIcon";
import { useCommonNavigation } from "../app/CommonNavigation";
import { OPEN_FEEDBACK } from "../features/feedback/api";
import { platformIcons } from "../app/platformIcons";

// Only the notch turns. The two circles and the tile stay in place.
function AtsumiMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 256 256" aria-hidden="true" focusable="false">
      <rect x="8" y="8" width="240" height="240" rx="54" fill="#34313D" />
      <circle cx="128" cy="128" r="77" fill="#FFFFFF" />
      <path className="brand-notch" d="M106 214 L128 184 L150 214 Z" fill="#34313D" />
      <circle cx="128" cy="128" r="43" fill="#D97A8D" />
    </svg>
  );
}

function XNavigationIcon({view}:{view:string}) {
  const path=view==="likes"?"M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z"
    :view==="bookmarks"?"M6 3h12v18l-6-4-6 4V3Z"
    :view==="local"?"M3 4h5v16H3V4Zm7 0h5v16h-5V4Zm7 1 4 15"
    :"m3 10 9-7 9 7M5 9v12h5v-7h4v7h5V9";
  return <svg className="x-navigation-icon" width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={path}/></svg>;
}

type SideRailProps<Source extends ContentSource> = {
  view: WorkspaceViewId<Source>;
  collapsed: boolean;
  autoFindCount: number;
  attentionCount: number;
  source: Source;
  onNavigate: (view: WorkspaceViewId<Source>) => void;
  onSourceChange: (source: ContentSource) => void;
  onToggle: () => void;
  onSettings?: () => void;
  privacyMode?: boolean;
  privacyModePending?: boolean;
  onPrivacyModeToggle?: () => void;
  personalLibraryOpen?: boolean;
  onOpenPersonalLibrary?: () => void;
  onOpenLiveChannels?: () => void;
  liveChannelsOpen?: boolean;
  footer?: ReactNode;
};

export function SideRail<Source extends ContentSource>({
  view,
  collapsed,
  autoFindCount,
  attentionCount,
  source,
  onNavigate,
  onSourceChange,
  onToggle,
  onSettings,
  privacyMode = false,
  privacyModePending = false,
  onPrivacyModeToggle,
  personalLibraryOpen = false,
  onOpenPersonalLibrary,
  onOpenLiveChannels,
  liveChannelsOpen = false,
  footer,
}: SideRailProps<Source>) {
  const [picker, setPicker] = useState<"closed" | "open" | { next?: ContentSource }>("closed");
  const sourceMenuOpen = picker === "open";
  const pickerRef = useRef<HTMLDivElement>(null);
  const switchSource = useEffectEvent(onSourceChange);

  useLayoutEffect(() => {
    if (typeof picker === "string") return;
    // Keep the outgoing menu inert. Selecting a different platform replaces
    // this rail, so finish the short exit before handing off to that workspace.
    const exit = pickerRef.current?.getAnimations?.().find(animation =>
      "transitionProperty" in animation && animation.transitionProperty === "opacity");
    let cancelled = false;
    const finish = () => {
      if (cancelled) return;
      setPicker("closed");
      if (picker.next) switchSource(picker.next);
    };
    if (exit) void exit.finished.then(finish, finish);
    else finish();
    return () => { cancelled = true; };
  }, [picker]);

  const common = useCommonNavigation();
  const railRef = useRef<HTMLElement>(null);
  const navigationRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = navigationRef.current;
    if (!nav) return;
    const selected = nav.querySelector<HTMLElement>(".nav-item.is-active");
    if (!selected) {
      nav.removeAttribute("data-indicator");
      return;
    }
    // Live-channel disclosures can wrap a button in a separate row.
    const measure = () => {
      const rect = selected.getBoundingClientRect();
      nav.style.setProperty("--item-top", rect.top - nav.getBoundingClientRect().top + nav.scrollTop + "px");
      nav.style.setProperty("--item-height", rect.height + "px");
      nav.toggleAttribute("data-indicator", rect.height > 0);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    observer.observe(selected);
    return () => observer.disconnect();
  }, [view, source, collapsed, personalLibraryOpen, common?.communityOpen, liveChannelsOpen]);
  useEffect(() => {
    if (!sourceMenuOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (railRef.current?.closest("[inert]") || document.querySelector('dialog[open], [data-tutorial-active="true"]')) return;
      // The same Escape must not also close the active workspace or request exit.
      event.preventDefault();
      event.stopPropagation();
      setPicker({});
      railRef.current?.querySelector<HTMLButtonElement>(".brand")?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", close, true);
    const pointerDown = (event: PointerEvent) => {
      // The tour's Back/Next controls must not dismiss the menu they are explaining.
      if (event.target instanceof Element && event.target.closest('[data-tutorial-active="true"]')) return;
      if (event.target instanceof Node && !railRef.current?.contains(event.target)) setPicker({});
    };
    const pointerMove = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const target = event.target;
      if (target instanceof Element && target.closest('[data-tutorial-active="true"]')) return;
      const banner = railRef.current?.querySelector(".brand"), menu = railRef.current?.querySelector(".source-switcher");
      if (target instanceof Node && (banner?.contains(target) || menu?.contains(target))) return;
      // Include the small gap between banner and popup, so crossing it does not
      // dismiss the destination before the pointer can reach a platform.
      const a = banner?.getBoundingClientRect(), b = menu?.getBoundingClientRect();
      if (a && b && a.width > 0 && b.width > 0 && event.clientX >= Math.min(a.left, b.left)
        && event.clientX <= Math.max(a.right, b.right) && event.clientY >= Math.min(a.top, b.top)
        && event.clientY <= Math.max(a.bottom, b.bottom)) return;
      setPicker({});
    };
    const pointerOut = (event: PointerEvent) => {
      if (event.pointerType !== "touch" && event.relatedTarget === null) setPicker({});
    };
    window.addEventListener("pointerdown", pointerDown);
    window.addEventListener("pointermove", pointerMove);
    window.addEventListener("pointerout", pointerOut);
    return () => {
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("pointerdown", pointerDown);
      window.removeEventListener("pointermove", pointerMove);
      window.removeEventListener("pointerout", pointerOut);
    };
  }, [sourceMenuOpen]);
  const workspace = workspaceRegistry[source];
  const personalLibraryItem = onOpenPersonalLibrary ? <button type="button" data-tour={`${source}-favorites`} className={`nav-item${personalLibraryOpen ? " is-active" : ""}`} aria-label="내 즐겨찾기" aria-current={personalLibraryOpen ? "page" : undefined} onClick={onOpenPersonalLibrary}><FluentIcon glyph="\uE8A4" /><span className="nav-label">내 즐겨찾기</span></button> : null;
  const visibleItems = workspace.navigation as readonly WorkspaceNavigationItem<WorkspaceViewId<Source>>[];
  const badgeCounts = { autoFindCount, attentionCount };
  return (
    <aside ref={railRef} className="sidebar" aria-label="주 메뉴" data-collapsed={collapsed}>
      <button
        type="button"
        className={`brand${sourceMenuOpen ? " is-open" : ""}`}
        data-tour="source-menu"
        title="Atsumi 소스 전환"
        aria-label={`현재 ${workspace.label} 모드. 소스 전환`}
        aria-haspopup="menu"
        aria-expanded={sourceMenuOpen}
        onClick={() => setPicker(sourceMenuOpen ? {} : "open")}
      >
        <AtsumiMark />
        <div className="brand-copy">
          <strong>Atsumi</strong>
          <span className="brand-platform"><span>{workspace.label}</span></span>
        </div>
        <FluentIcon glyph="\uE70D" className="brand-chevron" />
      </button>
      {picker !== "closed" ? (
        <div ref={pickerRef} className="source-switcher" role="menu" aria-label="콘텐츠 소스 선택"
          aria-hidden={!sourceMenuOpen || undefined} inert={!sourceMenuOpen}>
          {workspaces.map((option) => (
            <button
              key={option.id}
              type="button"
              role="menuitemradio"
              data-tour={`source-${option.id}`}
              aria-checked={source === option.id}
              className={source === option.id ? "is-active" : ""}
              onClick={() => setPicker({ next: option.id })}
            >
              <img className="platform-icon" src={platformIcons[option.id]} alt="" aria-hidden="true" />
              <strong>{option.label}</strong>
            </button>
          ))}
        </div>
      ) : null}

      <nav className="main-nav" ref={navigationRef}>
        {visibleItems.map((item) => {
          const count = item.badgeKey ? badgeCounts[item.badgeKey] : 0;
          const liveDisclosure = source === "chzzk" && item.view === "live" && !!onOpenLiveChannels;
          const navigation = (
            <button
              key={item.view}
              type="button"
              className={`nav-item${!personalLibraryOpen && !common?.communityOpen && view === item.view ? " is-active" : ""}`}
              aria-current={!personalLibraryOpen && !common?.communityOpen && view === item.view ? "page" : undefined}
              aria-label={item.label}
              data-tour={`${source}-nav-${item.view}`}
              aria-expanded={liveDisclosure ? liveChannelsOpen : undefined}
              aria-controls={liveDisclosure && liveChannelsOpen ? "chzzk-connection-panel" : undefined}
              onClick={() => liveDisclosure ? onOpenLiveChannels?.() : onNavigate(item.view)}
            >
              {source==="x"?<XNavigationIcon view={item.view}/>:<FluentIcon glyph={item.icon} />}
              <span className="nav-caption">
                <span className="nav-label">{item.label}</span>
                {count > 0 ? (
                  <span className={`nav-count${item.badgeWarning ? " warning" : ""}`}>{count}</span>
                ) : null}
              </span>
              {liveDisclosure ? <span className="nav-live-disclosure" data-tour="chzzk-channels" aria-hidden="true" data-expanded={liveChannelsOpen}><FluentIcon glyph="\uE76C" /></span> : null}
            </button>
          );
          if (item.view === "downloads" && personalLibraryItem) {
            return <Fragment key={item.view}>{personalLibraryItem}{navigation}</Fragment>;
          }
          return liveDisclosure ? <div className="nav-live-item" key={item.view}>{navigation}</div> : navigation;
        })}
        {!visibleItems.some(item => item.view === "downloads") && personalLibraryItem}
        {common && hasCommunity(source) ? <button type="button" data-tour="community-nav" className={`nav-item community-nav${common.communityOpen ? " is-active" : ""}`} aria-label="커뮤니티" aria-current={common.communityOpen ? "page" : undefined} onClick={() => common.openCommunity()}><FluentIcon glyph="\uE8F2" /><span className="nav-label">커뮤니티</span></button> : null}
      </nav>

      <div className="sidebar-foot">
        {footer}
        <BrowserLauncher />
        <button type="button" className="nav-item" title="오류·의견 보내기" aria-label="오류·의견 보내기" onClick={() => window.dispatchEvent(new Event(OPEN_FEEDBACK))}><FluentIcon glyph="\uE8F2" /><span className="nav-label">오류·의견 보내기</span></button>
        {onPrivacyModeToggle ? <button
          type="button" className={`nav-item sidebar-privacy${privacyMode ? " is-active" : ""}`}
          title={`프라이버시 모드 ${privacyMode ? "켜짐" : "꺼짐"}`}
          aria-label="프라이버시 모드" data-tour="privacy-mode" aria-pressed={privacyMode}
          aria-busy={privacyModePending || undefined} disabled={privacyModePending} onClick={onPrivacyModeToggle}
        ><FluentIcon glyph="\uE890" /><span className="nav-label">프라이버시 모드</span></button> : null}
        {onSettings ? <button type="button" className="nav-item" data-tour="hitomi-settings" title="설정" aria-label="설정" onClick={onSettings}><FluentIcon glyph="\uE713" /><span className="nav-label">설정</span></button> : null}
      </div>
      <button
        type="button" className="sidebar-boundary"
        title={collapsed ? "메뉴 펼치기" : "메뉴 접기"}
        aria-label={collapsed ? "메뉴 펼치기" : "메뉴 접기"} aria-expanded={!collapsed}
        onClick={onToggle}
      ><FluentIcon glyph={collapsed ? "\uE76C" : "\uE76B"} /></button>
    </aside>
  );
}
