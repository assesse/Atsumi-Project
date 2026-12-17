import { useEffect, useRef } from "react";
import type { ComparisonHandoff } from "./useNextComparison";

/** Wait for mounted images, including the WebView's load step after the Blob
 * arrives. Observe the active comparison only. No polling or hidden grid. */
export function useComparisonReady(handoff: ComparisonHandoff | undefined, enabled: boolean, width: number) {
  const root = useRef<HTMLElement>(null);
  const ready = handoff?.ready;
  useEffect(() => {
    const element = root.current;
    if (!enabled || !ready || !element) return;
    let frame = 0;
    const check = () => {
      frame = 0;
      if (!element.isConnected) return;
      if (element.querySelector('[data-thumbnail-state="loading"], [data-thumbnail-state="idle"]')) return;
      // Don't jump ahead of the first IntersectionObserver notification, or
      // wait for virtualized cells outside the visible pane.
      for (const cell of element.querySelectorAll<HTMLElement>('[data-thumbnail-state="deferred"]')) {
        const bounds = cell.getBoundingClientRect();
        const pane = cell.closest("[data-thumbnail-scroll-root], .review-scroll")?.getBoundingClientRect();
        if (bounds.width && bounds.height && pane && bounds.left < pane.right && bounds.right > pane.left
          && bounds.top < pane.bottom && bounds.bottom > pane.top) return;
      }
      for (const image of element.querySelectorAll<HTMLImageElement>("img.thumbnail-image")) {
        if (!image.complete && image.getClientRects().length) return;
      }
      stop();
      ready(width);
    };
    const schedule = () => { if (!frame) frame = window.requestAnimationFrame(check); };
    const observer = new MutationObserver(schedule);
    const stop = () => {
      observer.disconnect();
      window.cancelAnimationFrame(frame);
      element.removeEventListener("load", schedule, true);
      element.removeEventListener("error", schedule, true);
    };
    element.addEventListener("load", schedule, true);
    element.addEventListener("error", schedule, true);
    observer.observe(element, { attributes: true, attributeFilter: ["data-thumbnail-state"], childList: true, subtree: true });
    schedule();
    return stop;
  }, [enabled, ready, width]);
  return root;
}
