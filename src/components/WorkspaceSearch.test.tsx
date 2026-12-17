import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { backend } from "../api/backend";
import { createSoopApi } from "../api/soop";
import { PinterestWorkspace } from "../features/pinterest/PinterestWorkspace";
import { PixivWorkspace } from "../features/pixiv/PixivWorkspace";
import { SoopDiscovery } from "../features/soop/SoopDiscovery";
import { RecordingLibrary } from "../features/streaming/RecordingLibrary";
import { YouTubeWorkspace } from "../features/youtube/YouTubeWorkspace";
import { DanbooruWorkspace } from "./DanbooruWorkspace";
import { SideRail } from "./SideRail";

const common = { active: true, runtime: "browser-mock", privacyMode: false, view: "explore" } as const;
const noop = vi.fn();
const markup = (html: string) => new DOMParser().parseFromString(html, "text/html");

describe("Shared workspace search", () => {
  it.each([
    ["Danbooru", <DanbooruWorkspace backend={backend} pageSize={50} previewWidth={190} railCollapsed={false} onToggleRail={noop} onSourceChange={noop} onOpenSettings={noop} />, 0],
    ["SOOP", <SoopDiscovery {...common} api={createSoopApi("browser-mock")} onLive={noop} onFavoriteChannel={noop} isChannelFavorite={() => false} />, 1],
    ["YouTube", <YouTubeWorkspace {...common} />, 2],
    ["Pinterest", <PinterestWorkspace {...common} />, 1],
    ["pixiv", <PixivWorkspace {...common} />, 1],
  ] as const)("keeps the %s submit action outside the field and its options inside", (_, scene, controls) => {
    const page = markup(renderToStaticMarkup(scene));
    const box = page.querySelector("form.workspace-search > .search-box");
    expect(box?.querySelector(".fluent:first-child")).toBeTruthy();
    expect(box?.querySelector("input[aria-label]")).toBeTruthy();
    expect(box?.querySelectorAll(":scope > select[aria-label]")).toHaveLength(controls);
    expect(box?.nextElementSibling?.matches("button.icon-button.primary-soft[type=submit][aria-label]")).toBe(true);
  });

  it("keeps recording and saved-image filters local", () => {
    for (const scene of [<RecordingLibrary recordings={[]} selectedId={null} privacy={false} disabled={false} retrying={false} openingFolder={false} onSelect={noop} onFolder={noop} onReplay={noop} onRetryMerge={noop} onDelete={async()=>({deletedIds:[],failures:[]})}/>, <PixivWorkspace {...common} view="favorites" />, <PinterestWorkspace {...common} view="favorites" />]) {
      const box = markup(renderToStaticMarkup(scene)).querySelector(".workspace-search-field");
      expect(box?.querySelector("input[aria-label]")).toBeTruthy();
      expect(box?.parentElement?.querySelector(".workspace-search-action[type=submit]")).toBeNull();
    }
  });

  it("places Hitomi favorites before downloads for both keyboard and pointer users", () => {
    const page = markup(renderToStaticMarkup(<SideRail source="hitomi" view="explore" collapsed={false}
      autoFindCount={0} attentionCount={0} onNavigate={noop} onSourceChange={noop} onToggle={noop} onOpenPersonalLibrary={noop} />));
    expect([...page.querySelectorAll(".main-nav > button")].slice(0, 4).map(button => button.getAttribute("aria-label")))
      .toEqual(["Explore", "Auto Find", "내 즐겨찾기", "Downloads"]);
  });
});
