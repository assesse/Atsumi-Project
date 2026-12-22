import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { OverlapMergeHistory } from "./OverlapMergeHistory";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const row = { mergeId: "merge-fixture", reviewId: "review", sourceGalleryId: 101, targetGalleryId: 202,
  createdAt: "2026-12-17T18:44:44.555Z", sourcePages: 7, originalPages: 11, mergedPages: 12, available: true };
let el: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.mocked(invoke).mockReset();
  el = document.createElement("div");
  document.body.appendChild(el);
  root = createRoot(el);
});
afterEach(() => {
  act(() => root.unmount());
  el.remove();
});

it("filters original IDs, dispatches a single scoped undo and retains the restored row", async () => {
  const onRestored = vi.fn();
  const restored = { ...row, available: false, restored: true };
  vi.mocked(invoke).mockResolvedValueOnce({ ok: true, data: [row, { ...row, mergeId: "other", targetGalleryId: 203 }] })
    .mockResolvedValueOnce({ ok: true, data: restored }).mockResolvedValue({ ok: true, data: [restored] });
  await act(async () => root.render(<OverlapMergeHistory onRestored={onRestored} />));
  const field = el.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "#101 / #202");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(el.querySelectorAll("article")).toHaveLength(1);
  const button = el.querySelector<HTMLButtonElement>("article button")!;
  expect(el.textContent).toContain("12장 → 7장 + 11장");
  expect([...el.querySelectorAll<HTMLElement>("article [data-activity-gallery]")].map(node =>
    [node.textContent, node.dataset.activityGallery])).toEqual([
    ["#101", "101"], ["#202", "202"], ["12장", "202"], ["7장", "101"], ["11장", "202"],
  ]);
  await act(async () => { button.click(); button.click(); });
  expect(onRestored).toHaveBeenCalledWith(restored);
  expect(vi.mocked(invoke).mock.calls.filter(([name]) => name.endsWith("undo"))).toEqual([
    ["download_overlap_merge_undo", { mergeId: row.mergeId, reviewId: row.reviewId }],
  ]);
  expect(el.textContent).toContain("복구 완료");
});

it("leaves conflicted backups unmodified and reports a blocked attempt", async () => {
  const onRestored = vi.fn();
  vi.mocked(invoke).mockResolvedValueOnce({ ok: true, data: [row] })
    .mockResolvedValueOnce({ ok: false, error: { message: "백업 불일치" } });
  await act(async () => root.render(<OverlapMergeHistory onRestored={onRestored} />));
  await act(async () => el.querySelector<HTMLButtonElement>("article button")!.click());
  expect(el.querySelector("[role=alert]")?.textContent).toBe("백업 불일치");
  expect(onRestored).not.toHaveBeenCalled();
});
