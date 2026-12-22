import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DropdownSelect } from "../components/DropdownSelect";
import { GalleryDisplayModeControl } from "../components/GalleryDisplayModeControl";
import { ResultDetails } from "../components/ResultDetails";
import { RoseSwitch } from "../components/RoseSwitch";
import { LibraryButton } from "../features/platforms/MediaLibraryControls";
import { auditLayouts, layoutBrowser } from "../test/offlineLayoutBrowser";
import base from "../styles.css?raw";
import ink from "../atsumi-ink.css?raw";

const components = Object.values(import.meta.glob("../features/**/*.css", {
  query: "?raw", import: "default", eager: true,
})).join("\n");
const noop = () => {};
type Box = { width: number; height: number; y: number; fontSize: number; scrollWidth: number; clientWidth: number };

function fixture(width: number) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <div style={{ width: width - 258 }}>
      <div className="app-shell" data-hitomi-view="downloads" style={{ display: "block", height: "auto", width: "100%" }}>
        <div className="heading-actions download-actions">
          <div className="download-inspections"><button className="text-button">작가 내 검사</button></div>
          <button className="text-button primary">전체 다운로드</button>
        </div>
        <section className="context-row">
          <div className="context-left">
            <GalleryDisplayModeControl value="detail" onChange={noop} />
            <div className="gallery-grouping-toolbar">
              <RoseSwitch className="gallery-grouping-control" label="표시 방식" value="all" onChange={noop}
                options={[{ value: "all", label: "전체" }, { value: "artist", label: "작가별" }]} />
              <div className="select-control downloads-sort-control">
                <label htmlFor="sort">보관함 정렬</label>
                <select id="sort"><option>최근 다운로드</option></select>
              </div>
            </div>
            <div className="select-control download-status-filter-control">
              <select aria-label="상태"><option>검토 필요</option></select>
            </div>
          </div>
          <ResultDetails count={1234}>상태</ResultDetails>
        </section>
      </div>
      <div className="danbooru-search-tools">
        <button className="danbooru-filter-button"><span className="fluent">☰</span>상세 조건<span className="danbooru-filter-count">2</span></button>
        <DropdownSelect className="danbooru-sort-dropdown" variant="toolbar" prefix="정렬"
          ariaLabel="정렬 기준" value="rank" options={[{ value: "rank", label: "인기순 · 최근 2일" }]} onChange={noop} />
      </div>
      <div className="pinterest-workspace" style={{ height: "auto" }}>
        <header className="pinterest-toolbar"><button className="secondary-button">제외된 핀</button></header>
      </div>
      <div className="pixiv-workspace" style={{ height: "auto" }}>
        <div className="pixiv-account-controls"><button>로그아웃</button></div>
      </div>
      <div className="library-tools"><LibraryButton icon="refresh" label="새로고침" /></div>
      {["connection-setup", "youtube-connection-setup", "soop-connection-setup"].map((scope, i) =>
        <div key={scope} className={scope} style={{ position: "static", display: "block", transform: "none" }}>
          <div className={["official-browser-account", "youtube-connection-account", "soop-connection-account"][i]}><button>로그인</button></div>
          <div className={["connection-session-actions", "youtube-session-actions", "soop-connection-session-actions"][i]}><button>시청 시작</button></div>
        </div>)}
      <div className="x-collection-view-controls">
        <div role="group" className="ink-switch ink-switch-three"><button aria-pressed="true">목록</button></div>
      </div>
    </div>,
  );
  const probes = ["button:not(.rose-switch > button, .ink-switch > button)", ".rose-switch", ".select-control"];
  const controls = host.querySelectorAll(probes.join(","));
  controls.forEach((node, index) => node.setAttribute("data-layout-probe", "tool-" + index));
  for (const selector of [".gallery-display-mode-control", ".gallery-display-mode-control > button", ".downloads-sort-control", ".download-status-filter-control",
    ".atsumi-dropdown-value", ".danbooru-filter-button .fluent", ".library-icon", ".ink-switch > button", "summary"]) {
    host.querySelector(selector)!.setAttribute("data-layout-probe", selector);
  }
  return { name: "app-actions-" + width, html: host.innerHTML };
}

describe.skipIf(!layoutBrowser)("Platform controls", () => {
  it.each([960, 1280])("aligns list, filter, account and live commands at %ipx regardless of CSS order", async width => {
    for (const css of [[base, ink, components], [components, base, ink]]) {
      const [result] = await auditLayouts([fixture(width)], css.join("\n"), width, 960, "platform-controls-" + width);
      expect(result!.issues).toEqual([]);
      const boxes = (result!.geometry as { probes: Record<string, Box> }).probes;
      const top = boxes[".gallery-display-mode-control"]!.y;
      for (const [name, box] of Object.entries(boxes)) {
        if (name.startsWith("tool-") || name.endsWith("-control")) {
          expect(box.height, name).toBe(40);
          expect(box.fontSize, name).toBe(16);
          expect(box.scrollWidth, name).toBeLessThanOrEqual(box.clientWidth);
        }
      }
      expect(boxes[".gallery-display-mode-control > button"]!.fontSize).toBe(16);
      expect(boxes[".downloads-sort-control"]!.y).toBe(top);
      expect(boxes[".download-status-filter-control"]!.y).toBe(top);
      if (width >= 1280) expect(boxes.summary!.y).toBe(top);
      expect(boxes[".atsumi-dropdown-value"]!.scrollWidth).toBeLessThanOrEqual(boxes[".atsumi-dropdown-value"]!.clientWidth);
      expect(boxes[".danbooru-filter-button .fluent"]!.fontSize).toBe(18);
      expect(boxes[".library-icon"]).toMatchObject({ height: 40, width: 40 });
      expect(boxes[".ink-switch > button"]!.height).toBe(30);
    }
  }, 60000);
});
