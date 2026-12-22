import { describe, expect, it } from "vitest";
import { auditLayouts, layoutBrowser } from "../test/offlineLayoutBrowser";
import base from "../styles.css?raw";
import ink from "../atsumi-ink.css?raw";
import popover from "../danbooru/DanbooruSearchPopover.css?raw";
import community from "../features/community/CommunityWorkspace.css?raw";
import pixiv from "../features/pixiv/PixivWorkspace.css?raw";
import reader from "../features/pixiv/PixivPageReader.css?raw";
import pinterest from "../features/pinterest/PinterestWorkspace.css?raw";
import official from "../features/pinterest/PinterestOfficialSearch.css?raw";
import youtube from "../features/youtube/YouTubeWorkspace.css?raw";
import youtubeConnection from "../features/youtube/YouTubeConnection.css?raw";
import media from "../features/platforms/PlatformMediaLibrary.css?raw";
import screenshots from "../features/platforms/PlatformScreenshotLibrary.css?raw";
import search from "../features/x/XMediaSearchPanel.css?raw";

// Exercise the actual cascade, including component styles that compete with shared buttons.
const icon = '<span class="fluent" aria-hidden="true">\uE72C</span>';
const vector = '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M3 3L15 15M15 3L3 15" stroke="currentColor"/></svg>';
const action = (height: number, cls: string, label: string) =>
  `<button type="button" class="${cls}" data-check-center="${height}">${label}</button>`;
const scenes = [
  {
    name: "desktop",
    html: `<div class="community-feed-actions">${action(38, "icon-button", icon)}${action(38, "text-button", "내 글")}</div>
      <div class="danbooru-filter-popover"><header>${action(28, "icon-button", icon)}</header>
        <footer>${action(40, "icon-button", icon)}${action(40, "text-button primary", "적용")}</footer></div>
      <div class="download-overlap-action-with-help">${action(38, "primary-button", icon + "승인")}</div>
      <div class="page-preview-toolbar">${action(38, "text-button", "좌 → 우")}
        ${action(38, "text-button page-preview-spread-toggle", '<span class="page-preview-spread-icon"><i></i><i></i></span>두쪽 보기')}</div>`,
  },
  {
    name: "pinterest",
    html: `<div class="pinterest-workspace"><div class="pinterest-official-tools">
        ${action(40, "", "↻")}${action(40, "secondary-button", "설정")}</div></div>
    `,
  },
  {
    name: "youtube-detail-actions",
    html: `<div class="youtube-detail-actions">${action(40, "", vector)}${action(40, "", "다운로드")}</div>
      <div class="youtube-connection-heading">${action(32, "youtube-connection-help", "?")}
        ${action(32, "youtube-connection-close", vector)}</div>
    `,
  },
  {
    name: "pixiv-reader",
    html: `<div class="pixiv-reader"><div class="pixiv-discovery-issues">${action(34, "", "다시 시도")}</div></div>
    `,
  },
  {
    name: "x-media-search-dialog",
    html: `<div class="x-media-search-dialog"><footer>${action(38, "x-media-search-reset", "동의 초기화")}
        ${action(38, "", "취소")}${action(38, "", "검색")}</footer></div>`,
  },
  {
    name: "recordings",
    html: `<div class="platform-media-library">
        <div class="platform-media-jobs"><div><div>녹화</div><div class="platform-media-job-state">
          ${action(32, "", "YouTube 보관본 재생")}${action(32, "", "병합 재시도")}</div></div></div>
        <div class="platform-media-library-detail">${action(28, "platform-media-x", icon)}</div>
        <div class="platform-media-group-panel-toolbar">${action(34, "platform-media-x", "×")}</div>
      </div>`,
  },
  {
    name: "screenshots",
    html: `<div class="platform-screenshot-library"><header><div>
      ${action(38, "", '<span class="platform-shot-spinner"></span>')}${action(38, "", "삭제")}
    </div></header></div>`,
  },
];

describe.skipIf(!layoutBrowser)("Ink command alignment", () => {
  it("centers labels and icons and keeps the expected peer heights", async () => {
    const css = [popover, community, base, ink, pixiv, reader, pinterest, official,
      youtube, youtubeConnection, media, screenshots, search].join("\n");
    const results = await auditLayouts(scenes, css, 960, 640, "ink-actions");
    expect(results).toHaveLength(scenes.length);
    expect(results.flatMap(scene => scene.issues.map(issue => scene.name + " " + issue))).toEqual([]);
  }, 60_000);
});
