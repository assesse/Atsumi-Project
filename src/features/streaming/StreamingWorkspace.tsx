import { useEffect, useRef, useState } from "react";
import type { SupportedLinkRequest } from "../../app/supportedLinkNavigation";
import { createOfficialBrowserApi, type OfficialBrowserApi } from "../../api/officialBrowser";
import type { ContentSource, WorkspaceViewId } from "../../app/workspaceRegistry";
import { useExploreTabs } from "../platforms/ExploreTabs";
import { useExploreRail } from "../platforms/useExploreRail";
import { OfficialExplore } from "../platforms/OfficialExplore";
import { SideRail } from "../../components/SideRail";
import { OfficialBrowserPanel } from "./OfficialBrowserPanel";
import { MadoWorkspace } from "./MadoWorkspace";
import { LiveEdgePanel } from "./LiveEdgePanel";
import { ScreenshotLibrary } from "./ScreenshotLibrary";
import "./StreamingWorkspace.css";

type StreamingView = WorkspaceViewId<"chzzk">;
const viewStorageKey = "atsumi.chzzk.view.v1";
const normalizeStreamingView = (view: unknown): StreamingView | null => view === "explore" || view === "recordings" || view === "screenshots" ? view : view === "live" || view === "auto-record" ? "live" : null;
function readStreamingView(): StreamingView {
  try {
    const saved = localStorage.getItem(viewStorageKey);
    const view = normalizeStreamingView(saved);
    if (view) return view;
  } catch { /* Optional presentation preference; navigation remains available. */ }
  return "live";
}

export type StreamingWorkspaceProps = {
  tutorialActive?: boolean;
  navigationRequest?: import("../../app/CommonNavigation").NavigationRequest | null;
  supportedLinkRequest?: SupportedLinkRequest | null;
  runtime: OfficialBrowserApi["runtime"];
  active: boolean;
  railCollapsed: boolean;
  onToggleRail: () => void;
  onSourceChange: (source: ContentSource) => void;
  onOpenSettings?: () => void;
  privacyMode?: boolean;
  privacyModePending?: boolean;
  onPrivacyModeToggle?: () => void;
};

export function StreamingWorkspace({ runtime, active, railCollapsed, onToggleRail, onSourceChange, navigationRequest, supportedLinkRequest, onOpenSettings, tutorialActive = false, privacyMode = false, privacyModePending = false, onPrivacyModeToggle }: StreamingWorkspaceProps) {
  const requestedView = navigationRequest?.source === "chzzk" ? normalizeStreamingView(navigationRequest.view) : null;
  const [view, setView] = useState<StreamingView>(() => requestedView ?? readStreamingView());
  const [watching, setWatching] = useState(false);
  const handledSupportedLink = useRef<string | null>(null);
  const tabs = useExploreTabs("chzzk");
  const [officialLive, setOfficialLive] = useState<SupportedLinkRequest | null>(null);
  const [channelRequest, setChannelRequest] = useState<SupportedLinkRequest | null>(null);
  useEffect(() => {
    if (!active || supportedLinkRequest?.source !== "chzzk" || handledSupportedLink.current === supportedLinkRequest.id) return;
    handledSupportedLink.current = supportedLinkRequest.id;
    setOfficialLive(null); setChannelRequest(supportedLinkRequest); setView("live");
  }, [active, supportedLinkRequest]);
  const immersive = watching && view === "live" && !tutorialActive;
  // Live is the only presentation entry. Bookmarks and scheduled recordings
  // use that same channel selector; leaving it never owns recording lifetime.
  const navigate = (next: WorkspaceViewId<"chzzk">) => {
    const target = normalizeStreamingView(next) ?? "live";
    setView(target);
  };
  useEffect(() => {
    if (navigationRequest?.source !== "chzzk") return;
    const next = normalizeStreamingView(navigationRequest.view);
    if (next) setView(next);
  }, [navigationRequest]);
  useEffect(() => {
    try { localStorage.setItem(viewStorageKey, view); } catch { /* Keep navigation usable when preferences cannot be saved. */ }
  }, [view]);
  const enteredExplore = useRef(false);
  useEffect(() => {
    if (runtime !== "tauri" || !active || privacyMode) return;
    if (view === "explore") enteredExplore.current = true;
    else if (enteredExplore.current && (view === "live" || view === "recordings")) {
      enteredExplore.current = false;
      // CHZZK uses its own verified profile check. Keep the first render non-blocking.
      void createOfficialBrowserApi(runtime).snapshot(true).catch(() => {});
    }
  }, [active, runtime, view, privacyMode]);
  const rail = useExploreRail(active && view === "explore" && runtime === "tauri" && !tutorialActive, railCollapsed, onToggleRail);
  if (!active) return null;
  return <div ref={rail.shellRef} className={`app-shell streaming-shell${rail.className}${rail.collapsed && !immersive ? " sidebar-collapsed" : ""}${immersive ? " is-live-immersive" : ""}`} hidden={!active} style={active ? undefined : { display: "none" }}>
    <LiveEdgePanel edge="left" enabled={immersive} label="메뉴" closeKey={view} runtime={runtime}>
      <SideRail source="chzzk" view={view} collapsed={immersive ? false : rail.collapsed} autoFindCount={0} attentionCount={0} onNavigate={navigate} onSourceChange={onSourceChange} onToggle={rail.toggle} onSettings={onOpenSettings} privacyMode={privacyMode} privacyModePending={privacyModePending} onPrivacyModeToggle={onPrivacyModeToggle} />
    </LiveEdgePanel>
    <main aria-busy={rail.entering || undefined} className={`streaming-workspace${view === "live" ? " is-official-view is-unified-live" : view === "explore" ? " is-official-explore" : ""}`}>
      {view === "live" ? <MadoWorkspace runtime={runtime} privacy={privacyMode} tutorialActive={tutorialActive} onWatchingChange={setWatching} unifiedLive onLeave={() => {}} supportedLinkRequest={channelRequest} onSupportedLinkHandled={() => setChannelRequest(null)} officialLive={officialLive} onOfficialLiveHandled={() => setOfficialLive(null)} />
        : view === "explore" ? !rail.entering && <OfficialExplore site="chzzk" runtime={runtime} privacy={privacyMode}
          tabs={tabs} onOpen={target => { setChannelRequest(null); setOfficialLive(target); setView("live"); }} />
        : view === "screenshots" ? <ScreenshotLibrary runtime={runtime} privacy={privacyMode} />
        : <OfficialBrowserPanel runtime={runtime} active={active} view="recordings" privacyMode={privacyMode} />}
    </main>
  </div>;
}
