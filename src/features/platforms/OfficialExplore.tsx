import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useLayoutEffect, useRef, useState } from "react";
import { isSupportedLinkRequest, type SupportedLinkRequest } from "../../app/supportedLinkNavigation";
import { measureNativePlayerGeometry, observeNativePlayerGeometry, type NativeViewport } from "./nativePlayerGeometry";
import { ExploreTabBar, providers, type ExploreTabs, type YouTubeSample } from "./ExploreTabs";
import { createYouTubeApi } from "../youtube/api";
import { mediaJobActive, platformMediaApi } from "./platformMedia";
import "./OfficialExplore.css";

type Site = keyof typeof providers;
type Action = "present" | "hide" | "back" | "forward" | "home" | "reload" | "close";
type Page = {
  tab?: number; sample?: YouTubeSample;
  site: Site; back: boolean; forward: boolean; available: boolean;
  error: string | null; target?: SupportedLinkRequest;
};
type Props = {
  site: Site;
  runtime: "tauri" | "browser-mock";
  privacy: boolean;
  tabs: ExploreTabs;
  onOpen?: (target: SupportedLinkRequest) => void;
};

// Serialize the native window operations across rapid tab switches and React
// remounts. Page loads happen independently and never hold this queue.
let pending: Promise<void> = Promise.resolve();
function request(site: Site, action: Action, viewport: NativeViewport | null, current: () => boolean, tab?: number, start?: string) {
  const result = pending.then(() => current()
    ? invoke<Page>("official_explore", { site, action, viewport, tab, start })
    : undefined);
  pending = result.then(() => {}, () => {});
  return result;
}

function NavigationIcon({ name }: { name: "back" | "forward" | "home" | "reload" }) {
  const data = {
    back: "m11 5-7 7 7 7M4 12h16",
    forward: "m13 5 7 7-7 7M4 12h16",
    home: "M3 10 12 3l9 7v10h-6v-6H9v6H3z",
    reload: "M20 5v6h-6M20 11a8 8 0 1 0-2 6",
  };
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d={data[name]} /></svg>;
}

export function OfficialExplore({ site, runtime, privacy, onOpen, tabs }: Props) {
  const tab = tabs.selected.id;
  const initial = tabs.selected.start;
  const callbacks = useRef({ ...tabs, onOpen });
  useLayoutEffect(() => { callbacks.current = { ...tabs, onOpen }; });
  const slot = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState("");
  const [menuNotice, setMenuNotice] = useState("");
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const enabled = runtime === "tauri" && !privacy && site === tabs.site;
  const title = providers[site];
  useLayoutEffect(() => {
    const host = slot.current;
    setError(""); setPage(undefined); setMenuNotice("");
    if (!enabled || !host) return;
    const epoch = ++generation.current;
    const current = () => generation.current === epoch;
    let latest = "", sequence = 0, attached = false, version = 0;
    let timer: number | undefined, transferring = false, visible = false;
    // Only the foreground tab is sampled. Never serialize a remote script
    // roundtrip ahead of a privacy change, a close or a normal tab switch.
    const schedule = (ms: number) => {
      window.clearTimeout(timer);
      if (tab && current() && visible && !transferring) timer = window.setTimeout(readPage, ms);
    };
    const readPage = async () => {
      if (!current() || !visible || !tab || transferring) return;
      const observed = version;
      let delay = 1600;
      try {
        const value = await invoke<Page>("official_explore", { site, action: "sample", tab });
        if (!current() || !visible || transferring || value.tab !== tab || observed !== version || document.hidden) return;
        const sample = value.sample;
        const owner = callbacks.current;
        if (!owner || owner.selected.id !== tab) return;
        const label = sample?.title.trim() || title;
        if (label !== owner.selected.title) owner.rename(tab, label);
        const live = site === "youtube" ? sample?.live : null;
        const target = site !== "youtube" && isSupportedLinkRequest(value.target)
          && value.target.source === site && value.target.kind === "channel" ? value.target : null;
        if (!target && (!live || !/^[A-Za-z0-9_-]{11}$/.test(live.id))) {
          if (value.available) delay = 950;
          return;
        }
        transferring = true;
        // Restore the results underneath the live handoff. Going back to
        // Explore cannot immediately reopen the same live player.
        void request(site, value.back ? "back" : "home", null, () => true, tab).catch(() => {});
        if (target) owner.onOpen?.(target);
        else if (live) owner.onLive?.({ kind: "video", id: live.id, isLive: true, title: live.title || label, author: live.author,
          url: "https://www.youtube.com/watch?v=" + live.id,
          ...(live.channel ? { authorUrl: "https://www.youtube.com/channel/" + live.channel } : {}) });
      } catch { /* A changing document is sampled again after navigation. */ }
      finally { if (current() && version === observed) schedule(delay); }
    };
    const foreground = () => current() && visible && !transferring && !document.hidden && callbacks.current.selected.id === tab;
    const downloading = new Set<string>();
    let hideNotice: number | undefined;
    const notify = (value: string) => {
      if (!foreground()) return;
      setMenuNotice(value);
      window.clearTimeout(hideNotice);
      hideNotice = window.setTimeout(() => { if (current()) setMenuNotice(""); }, 5000);
    };
    const videoMenu = site === "youtube" ? listen<[number, string, string]>("atsumi:youtube-video-menu", ({ payload }) => {
      if (!foreground() || !Array.isArray(payload) || payload.length !== 3 || payload[0] !== tab) return;
      const [, action, id] = payload;
      if (typeof id !== "string" || !/^[A-Za-z0-9_-]{11}$/.test(id)) return;
      const url = "https://www.youtube.com/watch?v=" + id;
      if (action === "tab") {
        if (callbacks.current.full) notify("열린 탭 하나를 닫은 후 다시 시도해 주세요.");
        else callbacks.current.open(url);
      } else if (action === "live") {
        // Use the same player handoff as a normal live link. A stale badge
        // must not start a recording or turn an archived stream into a live.
        void createYouTubeApi(runtime).metadata({ kind: "video", id, url }).then(item => {
          if (!foreground()) return;
          if (item.id === id && item.isLive) callbacks.current.onLive?.(item);
          else callbacks.current.open(url);
        }).catch(() => { if (foreground()) callbacks.current.open(url); });
      } else if (action === "download" && !downloading.has(id)) {
        downloading.add(id);
        notify("다운로드 준비 중…");
        // The existing queue resolves the source and rejects live/upcoming
        // streams. No page-supplied path, URL or browser download is accepted.
        void platformMediaApi.download({ provider: "youtube", kind: "video", externalId: id }, crypto.randomUUID())
          .then(job => {
            if (job.state === "completed") notify("이미 녹화 목록에 저장된 영상입니다.");
            else if (job.state !== "queued" && mediaJobActive(job)) notify("이미 다운로드 중인 영상입니다.");
            else notify("다운로드 대기열에 추가했습니다.");
          })
          .catch(reason => notify(typeof reason === "string" && reason ? reason : "다운로드를 시작하지 못했습니다."))
          .finally(() => downloading.delete(id));
      }
    }).catch(() => undefined) : undefined;
    const popup = listen<[number, SupportedLinkRequest]>("atsumi:explore-new-tab", ({ payload }) => {
      if (!current() || !visible || payload[0] !== tab || !isSupportedLinkRequest(payload[1]) || payload[1].source !== site) return;
      callbacks.current?.open(payload[1].url);
    }).catch(() => undefined);
    const subscription = listen<Page>("atsumi:official-explore", ({ payload }) => {
      if (!current() || payload.site !== site || (tab && payload.tab !== tab)) return;
      schedule(150);
      version++;
      setPage(payload);
    }).catch(() => undefined);
    const refresh = () => {
      if (!current()) return;
      const geometry = measureNativePlayerGeometry(host, null, { visible: !document.hidden, muted: false, sequence: 1 });
      const key = JSON.stringify(geometry);
      if (key === latest) return;
      latest = key;
      if (!attached && (!geometry.visible || !geometry.player || geometry.occlusions.length)) return;
      attached = true;
      visible = !!geometry.player && geometry.visible && geometry.occlusions.length === 0;
      const id = ++sequence, start = version;
      geometry.sequence = id;
      const valid = () => current() && id === sequence;
      void request(site, "present", geometry, valid, tab, initial).then(value => {
        if (valid()) schedule(200);
        if (valid() && value && version === start) setPage(value);
      }).catch(() => {
        if (valid()) setError("공식 홈페이지를 열지 못했습니다.");
      });
    };
    const stop = observeNativePlayerGeometry([host], refresh);
    document.addEventListener("visibilitychange", refresh);
    void subscription.then(refresh);
    return () => {
      generation.current++;
      window.clearTimeout(timer);
      window.clearTimeout(hideNotice);
      void videoMenu?.then(unlisten => unlisten?.());
      void popup?.then(unlisten => unlisten?.());
      stop();
      document.removeEventListener("visibilitychange", refresh);
      void subscription.then(unlisten => unlisten?.());
      if (attached) void request(site, "hide", null, () => true, tab).catch(() => {});
    };
  }, [enabled, site, retry, tab, initial]);

  const closeTab = (id: number) => {
    if (!enabled) return;
    tabs.remove(id);
    void request(site, "close", null, () => true, id).catch(() => {
      setError("탭을 닫지 못했습니다.");
    });
  };

  const navigate = async (action: "back" | "forward" | "reload" | "home") => {
    if (!enabled) return;
    const epoch = generation.current;
    const current = () => generation.current === epoch;
    setPage(old => old && ({ ...old, error: null }));
    try {
      await request(site, action, null, current, tab);
    } catch {
      if (current()) setPage(old => old && ({ ...old, error: "페이지가 변경됐습니다. 다시 시도해 주세요." }));
    }
  };

  const notice = menuNotice || page?.error;
  return <section className="official-explore" aria-label={title + " 탐색"}>
    <div className="official-explore-bar" role="group" aria-label={title + " 탐색 도구"}>
      {(["back", "forward", "reload", "home"] as const).map(action => {
        const label = { back: "뒤로", forward: "앞으로", reload: "새로고침", home: title + " 홈으로" }[action];
        return <button className="official-explore-icon" type="button" key={action} title={label} aria-label={label}
          disabled={!enabled || !page || (action === "back" || action === "forward") && !page[action]}
          onClick={() => void navigate(action)}><NavigationIcon name={action} /></button>;
      })}
      <ExploreTabBar tabs={tabs} privacy={privacy} close={closeTab} />
      {notice && !privacy && <span className="official-explore-notice" role="status" title={notice}>{notice}</span>}
    </div>
    <div ref={slot} className="official-explore-host" aria-label={title + " 공식 홈페이지"}>
      {privacy ? <span>프라이버시 모드</span> : runtime !== "tauri" ? <span>공식 홈은 데스크톱 앱에서 열립니다.</span>
        : error ? <div role="alert">{error} <button type="button" onClick={() => setRetry(v => v + 1)}>다시 시도</button></div>
        : !page && <span role="status">{title} 불러오는 중…</span>}
    </div>
  </section>;
}
