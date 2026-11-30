import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GalleryIdRangeControl } from "./GalleryIdRangeControl";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("GalleryIdRangeControl", () => {
  it("loads live bounds on open, snaps slider edges to unbounded, and applies open-ended presets", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onOpen = vi.fn();
    const onDraftRange = vi.fn();
    const onApplyRange = vi.fn();
    const bounds = { minId: 8_035, maxId: 4_367_066 };

    try {
      await act(async () => root.render(
        <GalleryIdRangeControl
          range={{}}
          bounds={bounds}
          onOpen={onOpen}
          onDraftRange={onDraftRange}
          onApplyRange={onApplyRange}
        />,
      ));

      const trigger = container.querySelector<HTMLButtonElement>("button.id-range-button")!;
      await act(async () => trigger.click());
      expect(onOpen).toHaveBeenCalledOnce();
      expect(container.querySelector(".id-range-popover")).not.toBeNull();
      expect(container.querySelector(".id-range-live-bounds")).toHaveTextContent("#8035 ~ #4367066");

      // Preset applies an open-ended range (max omitted so future uploads stay included).
      const recent500k = [...container.querySelectorAll<HTMLButtonElement>(".id-range-preset")]
        .find((button) => button.textContent === "최근 50만")!;
      expect(recent500k).toBeDefined();
      await act(async () => recent500k.click());
      expect(onApplyRange).toHaveBeenCalledWith({ min: 3_867_066 });
      expect(container.querySelector(".id-range-popover")).toBeNull();

      // Re-open with an active range and verify slider right edge snaps back to unbounded.
      await act(async () => root.render(
        <GalleryIdRangeControl
          range={{ min: 2_000_000, max: 3_500_000 }}
          bounds={bounds}
          onOpen={onOpen}
          onDraftRange={onDraftRange}
          onApplyRange={onApplyRange}
        />,
      ));
      expect(container.querySelector(".id-range-summary")).toHaveTextContent("#200만~#350만");
      await act(async () => container.querySelector<HTMLButtonElement>("button.id-range-button")!.click());

      const maxSlider = container.querySelector<HTMLInputElement>('input[aria-label="최대 번호 슬라이더"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(maxSlider, String(bounds.maxId));
        maxSlider.dispatchEvent(new Event("input", { bubbles: true }));
        maxSlider.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(onDraftRange).toHaveBeenLastCalledWith({ min: 2_000_000 });
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
