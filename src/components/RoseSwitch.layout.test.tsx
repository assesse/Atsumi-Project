import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { auditLayouts, layoutBrowser } from "../test/offlineLayoutBrowser";
import { FavoriteKinds } from "./FavoritesHeader";
import { GalleryDisplayModeControl } from "./GalleryDisplayModeControl";
import { RoseSwitch } from "./RoseSwitch";
import appCss from "../styles.css?raw";
import inkCss from "../atsumi-ink.css?raw";
import scrollbarCss from "../scrollbars.css?raw";

type Box = { width: number; height: number; y: number; scrollWidth: number; clientWidth: number; fontSize: number };
const noop = () => {};

function scene(count: number, selected: boolean) {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(
    <div style={{ marginLeft: 236, marginRight: 22 }}>
      <button className="text-button" data-tour="hitomi-auto-find-refresh">신규 작품 갱신</button>
      <div className="context-row">
        <div className="context-left">
          <GalleryDisplayModeControl value={selected ? "compact" : "detail"} onChange={noop} />
          <div className="gallery-grouping-toolbar">
            <RoseSwitch className="gallery-grouping-control" label="표시 방식" value={selected ? "artist" : "all"}
              onChange={noop} options={[
                { value: "all", label: "전체" }, { value: "day", label: "기간별" }, { value: "artist", label: "작가별" },
              ]} />
            <button className="text-button dark gallery-groups-toggle-all">전부 접기</button>
          </div>
        </div>
      </div>
      <div className="context-row favorites-controls">
        <FavoriteKinds value={selected ? "page" : "album"} onChange={noop} counts={{ album: 1, page: count }} />
      </div>
      <div className="context-row favorites-controls">
        <FavoriteKinds value="boards" onChange={noop} boards={{ disabled: false, onSelect: noop }} />
      </div>
    </div>,
  );
  host.querySelectorAll(".text-button").forEach((el, i) => el.setAttribute("data-layout-probe", "action" + i));
  host.querySelectorAll(".rose-switch").forEach((el, i) => {
    el.setAttribute("data-layout-probe", "group" + i);
    el.querySelectorAll("button").forEach((item, j) => item.setAttribute("data-layout-probe", i + "-" + j));
  });
  return { name: "rose-" + count + "-" + selected, html: host.innerHTML };
}

describe.skipIf(!layoutBrowser)("아츠미 로즈 도구 크기", () => {
  it.each([960, 1280])("matches the adjacent actions and fits favorites at %ipx", async width => {
    const scenes = [scene(3, false), scene(3, true), scene(999999, true)];
    const results = await auditLayouts(scenes, appCss + inkCss + scrollbarCss, width, 640, "rose-" + width);
    expect(results.flatMap(r => r.issues)).toEqual([]);
    const layouts = results.map(result => (result.geometry as { probes: Record<string, Box> }).probes);
    for (const boxes of layouts) {
      for (const box of Object.values(boxes)) expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth);
      for (const key of ["action0", "action1", "group0", "group1", "group2", "group3"]) {
        expect(boxes[key]!.height).toBe(40);
      }
      expect(boxes.group0!.y).toBe(boxes.action1!.y);
      expect(boxes.group1!.y).toBe(boxes.action1!.y);
      expect(boxes.action0!.fontSize).toBe(16);
      expect(boxes.action1!.fontSize).toBe(16);
      for (const [i, count] of [2, 3, 2, 3].entries()) {
        for (let j = 0; j < count; j++) {
          const item = boxes[i + "-" + j]!;
          expect(item.fontSize).toBe(16);
          expect(item.width).toBeCloseTo(boxes[i + "-0"]!.width, 1);
        }
      }
      expect(boxes["0-0"]!.width).toBe(54);
      expect(boxes["1-0"]!.width).toBe(68);
      expect(boxes["3-0"]!.width).toBeLessThan(112);
    }
    expect(layouts[0]!.group2!.width).toBeLessThan(230);
    expect(layouts[0]!.group2!.width).toBe(layouts[1]!.group2!.width);
  }, 60000);
});
