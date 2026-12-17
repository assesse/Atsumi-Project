import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { overlapAi, initialAiView, saveAiLimits, type ReadingPreview } from "../downloadOverlap/ai";
import { ToastStack } from "../app/ToastStack";
import type { ReadingQueue } from "../downloadOverlap/readabilityTiming";
import { OverlapReadabilityNotice } from "./OverlapReadabilityNotice";

const model = initialAiView.options.model;
const fixture: ReadingPreview = {
  token: "reading-token", keys: [model], model,
  models: [{ provider: "OpenAI", id: model, name: "GPT-6.1 Terra", tier: "정밀",
    inputRate: 1, outputRate: 5, imageTokens: 760, readingImageTokens: 3000 }],
  rows: [
    { reviewId:"r1", candidateId:"c1", a:101, b:102, samples:[[10,10],[18,19]] },
    { reviewId:"r2", candidateId:"c2", a:103, b:104, samples:[[4,4]] },
  ],
  progress: { running: false, stopping: false, total:0, scope:null, model:null,
    calls:0, images:0, done:0, skipped:0, tokens:0, error:null },
};

const idle = {globalActive: 0, etaSeconds: null, recentCompleted: 0};
const active = {globalActive: 6, etaSeconds: 100, recentCompleted: 3};
const wait = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.removeItem("atsumi.overlapAi.limits.v1");
  localStorage.removeItem("atsumi.overlapAi.readingNotified.v1");
  localStorage.removeItem("atsumi.overlapAi.duration.v1." + model);
});

async function setup(snapshot = fixture, initial: ReadingQueue | null = idle) {
  vi.useFakeTimers();
  const preview = vi.spyOn(overlapAi,"readability").mockResolvedValue(snapshot);
  const start = vi.spyOn(overlapAi,"start").mockResolvedValue({
    ...fixture.progress, scope:"readability", running:true,total:1, model,
  });
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  const count = vi.fn();
  const feedback = vi.fn();
  const render = async (queue: ReadingQueue | null, request = 0, refresh = 0, hidden = false, ids = ["r1", "r2"]) => {
    await act(async () => root.render(
      <ToastStack feedback={<div className="toast">완료</div>}>
        <OverlapReadabilityNotice pending={new Map(ids.map(id => [id, 1]))} queue={queue} request={request}
          refresh={refresh} hidden={hidden} automatic onCount={count} onFeedback={feedback} />
      </ToastStack>));
  };
  await render(initial);
  await wait(400);
  if (initial === idle) await wait(10_000);
  const banner = () => el.querySelector<HTMLElement>(".app-toast-stack .reading-notice")!;
  const click = async (element:HTMLElement) => { await act(async () => element.click()); };
  const send = () => banner().querySelector<HTMLButtonElement>(".primary-button")!;
  const dispose = async () => { await act(async () => root.unmount()); el.remove(); };
  return { start, get banner() { return banner(); }, send, click, dispose, render, preview, count, feedback };
}

describe("readability consent", () => {
  it("uses the reading resolution price, measured usage and an interruptible cooldown", async () => {
    const ui = await setup({ ...fixture, usage: [{ images: 4, calls: 2, input: 16000, output: 200 }] });
    try {
      expect(ui.banner).toHaveTextContent("긴 변 최대 2048px");
      expect(ui.send()).toHaveTextContent("6장 전송 · 예상 $0.015");
      const pending = { ...fixture.progress, running: true, scope: "readability" as const, model, total: 2,
        calls: 1, images: 4, retryAtMs: Date.now() + 5000 };
      const status = vi.spyOn(overlapAi, "status").mockResolvedValue(pending);
      await ui.click(ui.send());
      await wait(1000);
      expect(ui.banner).toHaveTextContent("4초 후 자동 재개");
      expect(ui.banner).toHaveTextContent("비교 중단");
      status.mockResolvedValue({ ...pending, running: false, done: 2, retries: 1, retryAtMs: null });
      await wait(1000);
      expect(localStorage.getItem("atsumi.overlapAi.duration.v1." + model)).toBeNull();
    } finally { await ui.dispose(); }
  });

  it("requires a click, allows deferral and sends exactly the selected scene pairs", async () => {
    const ui = await setup();
    try {
      expect(ui.banner.querySelector("select")).toHaveValue("gpt-6.1-terra");
      expect(ui.banner).toHaveTextContent("전체 2쌍 · 6장 · 예상 $");
      await ui.click(ui.banner.querySelector("header button")!);
      expect(ui.banner).toBeNull();
      expect(document.querySelector(".app-toast-stack .toast")).toHaveTextContent("완료");
      expect(ui.start).not.toHaveBeenCalled();
      await ui.render(active, 1);
      await wait(400);
      await ui.click(ui.banner.querySelector("input")!);
      expect(ui.send()).toHaveTextContent("2장 전송 · 예상 $");
      expect(ui.start).not.toHaveBeenCalled();
      await ui.click(ui.send());
      expect(ui.start).toHaveBeenCalledExactlyOnceWith("reading-token", model, ["c2"]);
      expect(ui.banner).toHaveTextContent("비교 중단");
    } finally { await ui.dispose(); }
  });
  it("honors both per-run ceilings and requires a saved key", async () => {
    saveAiLimits({requests:1,images:3});
    const ui = await setup({...fixture, keys:[]});
    try {
      expect(ui.send()).toHaveTextContent("2장 전송");
      expect(ui.send()).toBeDisabled();
      await ui.click(ui.banner.querySelector("input")!);
      expect(ui.banner).toHaveTextContent("현재 전송 조건은 1쌍 · 3장 이내");
      expect(ui.send()).toBeDisabled();
      expect(ui.start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });
  it("batches new evidence and only opens when remaining time reaches the selected batch duration", async () => {
    const ui = await setup({...fixture, rows: fixture.rows.slice(0,1)}, active);
    try {
      await wait(60_000);
      expect(ui.banner).toBeNull();
      await ui.render({...active, etaSeconds:18}, 0, 0, false, ["r1","r2","new-download"]);
      expect(ui.preview).toHaveBeenCalledTimes(1);
      ui.preview.mockResolvedValue(fixture);
      await ui.render({...active, etaSeconds:18}, 0, 1);
      await wait(400);
      expect(ui.count).toHaveBeenLastCalledWith(2);
      expect(ui.banner).toBeNull();
      await ui.render({...active, etaSeconds:17}, 0, 1);
      await wait(1);
      expect(ui.banner).toHaveTextContent("2쌍 · 6장 · 약 17초");
      await ui.click(ui.banner.querySelector("header button")!);
      await ui.render(idle, 0, 1);
      await wait(30_000);
      expect(ui.banner).toBeNull();
      expect(ui.start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });
  it("coalesces bursts, respects privacy and waits for a healthy snapshot when ETA is unknown", async () => {
    const ui = await setup(fixture, null);
    try {
      await wait(12_000);
      expect(ui.banner).toBeNull();
      await ui.render(idle);
      await wait(9_000);
      await ui.render({...active, etaSeconds:null});
      await wait(20_000);
      expect(ui.banner).toBeNull();
      await ui.render(idle, 0, 0, true);
      await wait(12_000);
      expect(ui.banner).toBeNull();
      await ui.render(idle);
      await wait(400);
      await wait(9999);
      expect(ui.banner).toBeNull();
      await wait(1);
      expect(ui.banner).toBeTruthy();
      expect(ui.start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });
  it("pauses expiry during interaction, and remembers dismissed rows across reloads", async () => {
    const ui = await setup();
    try {
      const select = ui.banner.querySelector("select")!;
      await act(async () => select.focus());
      await wait(30_000);
      expect(ui.banner).toBeTruthy();
      await act(async () => select.blur());
      await wait(20_000);
      expect(ui.banner).toBeNull();
      expect(ui.start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
    vi.restoreAllMocks();
    const reload = await setup();
    try {
      expect(reload.banner).toBeNull();
      await reload.render(idle, 1);
      await wait(400);
      expect(reload.banner).toHaveTextContent("2쌍");
      expect(reload.start).not.toHaveBeenCalled();
    } finally { await reload.dispose(); }
  });
  it("ignores completed reviews and rearms when new evidence arrives in a later run", async () => {
    const ui = await setup({...fixture, rows:fixture.rows.slice(0,1)});
    try {
      await ui.click(ui.banner.querySelector("header button")!);
      await ui.render(active, 0, 0, false, ["r2"]);
      expect(ui.count).toHaveBeenLastCalledWith(0);
      ui.preview.mockResolvedValue(fixture);
      await ui.render(idle, 0, 1, false, ["r2"]);
      await wait(400);
      await wait(10_000);
      expect(ui.banner).toHaveTextContent("전체 1쌍 · 2장");
      expect(ui.start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });
  it("folds late results into the same run without another prompt", async () => {
    const near = {...active, etaSeconds:5};
    const ui = await setup({...fixture, rows:fixture.rows.slice(0,1)}, near);
    try {
      await wait(1);
      await ui.click(ui.banner.querySelector("header button")!);
      ui.preview.mockResolvedValue(fixture);
      await ui.render(near, 0, 1);
      await wait(400);
      await wait(1);
      expect(ui.count).toHaveBeenLastCalledWith(2);
      expect(ui.banner).toBeNull();
      await ui.render(idle, 0, 1);
      await wait(10_000);
      await wait(15_000);
      expect(ui.banner).toBeNull();
      await ui.render(idle, 1, 1);
      await wait(400);
      expect(ui.banner).toHaveTextContent("2쌍 · 6장");
      expect(ui.start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });
  it("records a completed batch for this model without automatically starting the next one", async () => {
    saveAiLimits({requests:1,images:4});
    const ui = await setup();
    try {
      vi.spyOn(overlapAi,"status").mockResolvedValue({
        ...fixture.progress, scope:"readability", model, calls:1, images:4, total:1, done:1, tokens:302,
      });
      ui.preview.mockResolvedValue({...fixture, rows:fixture.rows.slice(1)});
      await ui.click(ui.send());
      await wait(1000);
      expect(ui.feedback).toHaveBeenCalledWith("가독성 비교 1쌍 완료 · 4장 · 302 토큰");
      expect(Number(localStorage.getItem("atsumi.overlapAi.duration.v1." + model))).toBeGreaterThan(0);
      await wait(400);
      await wait(12_000);
      expect(ui.count).toHaveBeenLastCalledWith(1);
      expect(ui.banner).toBeNull();
      expect(ui.start).toHaveBeenCalledExactlyOnceWith("reading-token", model, ["c1"]);
    } finally { await ui.dispose(); }
  });
});
