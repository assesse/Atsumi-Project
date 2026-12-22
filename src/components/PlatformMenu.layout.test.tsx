import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { SideRail } from "./SideRail";
import { auditLayouts, layoutBrowser, type LayoutScene } from "../test/offlineLayoutBrowser";
import appCss from "../styles.css?raw";
import inkCss from "../atsumi-ink.css?raw";
import scrollbarCss from "../scrollbars.css?raw";
import exploreCss from "../features/platforms/OfficialExplore.css?raw";

const noop = () => {};
type Box = { x: number; y: number; width: number; height: number; scrollWidth: number; clientWidth: number };

async function menuScene(collapsed: boolean, railWidth?: number, official = false): Promise<LayoutScene> {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<div id="root"><div className={`app-shell${collapsed ? " sidebar-collapsed" : ""}`}>
      <SideRail source="youtube" view="live" collapsed={collapsed} autoFindCount={0} attentionCount={0}
        privacyMode onPrivacyModeToggle={noop} onSettings={noop} onNavigate={noop} onSourceChange={noop} onToggle={noop} />
      <main className="workspace"><h1>YouTube</h1></main>
    </div></div>));
    await act(async () => container.querySelector<HTMLButtonElement>(".brand")!.click());
    for (const name of ["sidebar", "brand", "brand-mark", "source-switcher"]) {
      container.querySelector(`.${name}`)!.setAttribute("data-layout-probe", name);
    }
    const rows = container.querySelectorAll('.source-switcher [role="menuitemradio"]');
    expect(rows).toHaveLength(8);
    rows.forEach((row, i) => {
      row.setAttribute("data-layout-probe", `row-${i}`);
      row.querySelector(".platform-icon")!.setAttribute("data-layout-probe", `icon-${i}`);
      row.querySelector("strong")!.setAttribute("data-layout-probe", `label-${i}`);
    });
    if (official) container.querySelector(".app-shell")!.classList.add("has-explore-rail");
    if (railWidth) {
      if (official) container.querySelector<HTMLElement>(".sidebar")!.style.width = railWidth + "px";
      container.querySelector<HTMLElement>(".app-shell")!.style.gridTemplateColumns = `${railWidth}px minmax(0, 1fr)`;
    }
    const name = collapsed ? "collapsed" : "expanded";
    return { name: `platform-icons-${official ? "official-" : ""}${name}-${railWidth ?? "rest"}`, html: container.innerHTML };
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it.each([false, true])("keeps a borderless, fixed-size mark with the picker open or closed (collapsed=%s)", async collapsed => {
  const style = document.createElement("style");
  style.textContent = appCss + inkCss;
  const host = document.createElement("div");
  document.head.append(style);
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<div className={`app-shell${collapsed ? " sidebar-collapsed" : ""}`}>
      <SideRail source="hitomi" view="explore" collapsed={collapsed} autoFindCount={0} attentionCount={0}
        onNavigate={noop} onSourceChange={noop} onToggle={noop} />
    </div>));
    const banner = host.querySelector<HTMLButtonElement>(".brand")!;
    for (const open of [false, true]) {
      if (open) await act(async () => banner.click());
      expect(banner).toHaveAccessibleName("현재 Hitomi 모드. 소스 전환");
      expect(banner).toHaveAttribute("aria-expanded", String(open));
      const mark = banner.querySelector(".brand-mark")!;
      expect(mark).toBeVisible();
      expect(mark.querySelector("path.brand-notch")).toBeInTheDocument();
      expect(banner.querySelector(".platform-icon")).toBeNull();
      for (const part of [".brand-copy", ".brand-chevron"]) {
        if (collapsed) expect(banner.querySelector(part)).not.toBeVisible();
        else expect(banner.querySelector(part)).toBeVisible();
      }
      const frame = getComputedStyle(banner);
      expect(frame.backgroundColor).toBe("rgba(0, 0, 0, 0)");
      expect(frame.borderTopColor).toBe("rgba(0, 0, 0, 0)");
      expect(frame.boxShadow).toBe("none");
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    style.remove();
  }
});

describe.skipIf(!layoutBrowser)("eight-platform banner", () => {
  it.each([[960, 640], [1280, 800]])("keeps the icon menu inside the rail at %ix%i", async (width, height) => {
    // During a transition the class already names the destination, but the
    // menu may still have only a fraction of that width available.
    const scenes = [
      await menuScene(false), await menuScene(true), await menuScene(false, 90), await menuScene(true, 185),
      await menuScene(false, undefined, true), await menuScene(true, undefined, true),
    ];
    const results = await auditLayouts(scenes, appCss + inkCss + scrollbarCss + exploreCss, width, height, `platform-icons-${width}`);
    expect(results.flatMap(result => result.issues.map(issue => `${result.name}: ${issue}`))).toEqual([]);
    const layouts = results.map(result => (result.geometry as { probes: Record<string, Box> }).probes);
    const expanded = layouts[0]!;
    for (const probes of layouts) {
      const menu = probes["source-switcher"]!;
      const banner = probes.brand!;
      expect(probes["brand-mark"]).toMatchObject({ width: 44, height: 44 });
      expect(probes["brand-mark"]).toEqual(expanded["brand-mark"]);
      expect(menu.y).toBeGreaterThan(banner.y + banner.height);
      expect(menu.x + menu.width).toBeLessThanOrEqual(probes.sidebar!.width);
      expect(menu.scrollWidth).toBe(menu.clientWidth);
      let bottom = menu.y;
      for (let i = 0; i < 8; i++) {
        const row = probes[`row-${i}`]!;
        const icon = probes[`icon-${i}`]!;
        const label = probes[`label-${i}`]!;
        expect(row.y).toBeGreaterThanOrEqual(bottom);
        expect(row.y).toBe(expanded[`row-${i}`]!.y);
        bottom = row.y + row.height;
        expect(icon).toMatchObject({ width: 22, height: 22 });
        expect(label.width).toBeGreaterThan(0);
        expect(label.height).toBeLessThanOrEqual(22);
        expect(label.x).toBeGreaterThanOrEqual(menu.x);
        expect(label.x + label.width).toBeLessThanOrEqual(menu.x + menu.width);
        if (probes.sidebar!.width === expanded.sidebar!.width) {
          expect(icon.x + icon.width).toBeLessThan(label.x);
          expect(icon.y + icon.height / 2).toBeCloseTo(label.y + label.height / 2, 0);
        } else {
          expect(icon.y + icon.height).toBeLessThan(label.y);
        }
      }
      expect(bottom).toBeLessThanOrEqual(menu.y + menu.height);
    }
  }, 60000);
});
