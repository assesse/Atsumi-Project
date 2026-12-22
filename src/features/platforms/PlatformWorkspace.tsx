import { useEffect, useRef, useState } from "react";
import type { SupportedLinkRequest } from "../../app/supportedLinkNavigation";
import { useAppShell } from "../../app/AppShell";
import type { ContentSource, WorkspaceViewId } from "../../app/workspaceRegistry";
import { SideRail } from "../../components/SideRail";
import { LiveEdgePanel } from "../streaming/LiveEdgePanel";
import { useExploreTabs } from "./ExploreTabs";
import type { YouTubeMetadata } from "../youtube/model";
import { useExploreRail } from "./useExploreRail";
import { OfficialExplore } from "./OfficialExplore";
import { ReloadableView } from "./ReloadableView";
import { useVideoPreviewWidth } from "./previewPreferences";
import { useImagePreviewWidth } from "./imagePreviewPreferences";
import "./PlatformWorkspace.css";

const loadYouTube = () => import("../youtube/YouTubeWorkspace").then(module => ({ default: module.YouTubeWorkspace }));
const loadSoop = () => import("../soop/SoopWorkspace").then(module => ({ default: module.SoopWorkspace }));
const loadPinterest = () => import("../pinterest/PinterestWorkspace").then(module => ({ default: module.PinterestWorkspace }));
const loadPixiv = () => import("../pixiv/PixivWorkspace").then(module => ({ default: module.PixivWorkspace }));
const loadX = () => import("../x/XWorkspace").then(module => ({ default: module.XWorkspace }));

export const platformSources = ["youtube", "soop", "pinterest", "pixiv", "x"] as const;
export type PlatformSource = typeof platformSources[number];
export const isPlatformSource = (source: ContentSource): source is PlatformSource => platformSources.some(item => item === source);

/** Only presentation is shared. Each provider owns its data and interaction state. */
export function PlatformWorkspace({ source, active, runtime, onSourceChange, supportedLinkRequest }: {
  source: PlatformSource; active: boolean; runtime: "tauri" | "browser-mock"; onSourceChange: (source: ContentSource) => void;
  supportedLinkRequest?: SupportedLinkRequest | null;
}) {
  const shell = useAppShell();
  const previewWidth = useVideoPreviewWidth(source === "youtube" || source === "soop" ? source : null);
  const imagePreviewWidth = useImagePreviewWidth(source === "pinterest" || source === "pixiv" ? source : null);
  // Retain the legacy route as an input for provider-owned saved-video migration.
  // It is no longer a separate navigation entry.
  const [videoView, setVideoView] = useState<"explore" | "live" | "favorites" | "screenshots" | "downloads">("live");
  const [imageView, setImageView] = useState<"explore" | "favorites" | "downloads">("explore");
  const [xView, setXView] = useState<WorkspaceViewId<"x">>("explore");
  const [xAccountTarget, setXAccountTarget] = useState<HTMLDivElement | null>(null);
  const [watching, setWatching] = useState(false);
  const [localExplore, setLocalExplore] = useState(false);
  const [videoTarget, setVideoTarget] = useState<SupportedLinkRequest | null>(null);
  const [officialChannel, setOfficialChannel] = useState<SupportedLinkRequest | null>(null);
  const [youtubeLive, setYoutubeLive] = useState<YouTubeMetadata>();
  const tabs = useExploreTabs(source === "soop" ? "soop" : "youtube", shell.showToast, item => {
    setYoutubeLive(item);
    setVideoView("live");
  });
  const delivered = useRef<string | null>(null);
  const openLocal = (target: SupportedLinkRequest) => {
    setVideoTarget(target);
    setLocalExplore(true);
    setVideoView("explore");
  };
  const openOfficial = (target: SupportedLinkRequest) => {
    if (target.source !== "soop" || target.kind !== "channel") return;
    setOfficialChannel(target);
    setVideoView("live");
  };
  const fromPlayer = (next: typeof videoView) => {
    if (next === "explore" || next === "favorites") setLocalExplore(next === "favorites");
    setVideoView(source === "youtube" && next === "favorites" ? "explore" : next);
  };
  useEffect(() => {
    if (!active || supportedLinkRequest?.source !== source) return;
    if (source === "youtube" || source === "soop") {
      if (delivered.current === supportedLinkRequest.id) return;
      delivered.current = supportedLinkRequest.id;
      if (runtime === "tauri" && (source === "youtube" || supportedLinkRequest.kind === "video")) {
        tabs.open(supportedLinkRequest.url);
        setLocalExplore(false);
        setVideoView("explore");
      } else openLocal(supportedLinkRequest);
    }
    else if (source === "x") setXView("explore");
    else setImageView("explore");
  }, [active, source, supportedLinkRequest]);
  const videoSource = source === "youtube" || source === "soop";
  const exploring = videoSource && videoView === "explore" && runtime === "tauri" && !shell.tutorialOpen;
  const savedOnly = localExplore;
  const immersive = videoSource && watching && videoView === "live" && !shell.tutorialOpen;
  const common = { active, runtime, privacyMode: shell.privacyMode, onNotice: shell.showToast };
  const videoProps = { ...common, active: active && (!exploring || localExplore), previewWidth, view: videoView,
    onViewChange: fromPlayer, onWatchingChange: setWatching, supportedLinkRequest: videoTarget };
  const menu = useExploreRail(active && exploring && !savedOnly, shell.railCollapsed, shell.toggleRail);
  const rail = {
    collapsed: immersive ? false : menu.collapsed, autoFindCount: 0, attentionCount: 0,
    onSourceChange, onToggle: menu.toggle, onSettings: () => shell.setSettingsOpen(true),
    privacyMode: shell.privacyMode, privacyModePending: shell.privacyModePending,
    onPrivacyModeToggle: () => void shell.togglePrivacyMode(),
  };
  return <div ref={menu.shellRef} className={`app-shell platform-shell${menu.className}${menu.collapsed && !immersive ? " sidebar-collapsed" : ""}${immersive ? " is-live-immersive" : ""}`} hidden={!active} inert={!active} style={active ? undefined : { display: "none" }}>
    <LiveEdgePanel edge="left" enabled={immersive} label="메뉴" closeKey={`${videoView}:${active}`} runtime={runtime}>
      {source === "x" ? <SideRail {...rail} source="x" view={xView} onNavigate={setXView} footer={<div className="x-sidebar-slot" ref={setXAccountTarget}/>} /> : source === "youtube" || source === "soop" ? <SideRail {...rail} source={source} view={videoView === "favorites" ? "explore" : videoView} onNavigate={next => { if (next === "explore") setLocalExplore(false); setVideoView(next); }} /> : <SideRail {...rail} source={source} view={imageView} onNavigate={setImageView} />}
    </LiveEdgePanel>
    <main aria-busy={menu.entering || undefined} className={exploring && !savedOnly ? "platform-main has-official-explore" : "platform-main"}>
      {exploring && active && !savedOnly && !menu.entering && <OfficialExplore site={source} tabs={tabs} runtime={runtime} privacy={shell.privacyMode}
        onOpen={openOfficial} />}
      {source === "youtube" ? <ReloadableView load={loadYouTube} viewProps={{ ...videoProps, officialLive: youtubeLive }} />
        : source === "x" ? <ReloadableView load={loadX} viewProps={{ ...common, view: xView, accountPortalTarget: xAccountTarget, supportedLinkRequest }} />
        : source === "soop" ? <ReloadableView load={loadSoop} viewProps={{ ...videoProps, officialLive: officialChannel }} />
        : source === "pinterest" ? <ReloadableView load={loadPinterest} viewProps={{ ...common, previewWidth: imagePreviewWidth, view: imageView, supportedLinkRequest }} />
        : <ReloadableView load={loadPixiv} viewProps={{ ...common, previewWidth: imagePreviewWidth, view: imageView, onViewChange: setImageView, supportedLinkRequest }} />}
    </main>
  </div>;
}
