import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { galleryId } from "../core/types";
import { overlapAi, initialAiView, estimateAi, type ModelPreset, type Preview } from "../downloadOverlap/ai";
import { ActivityDrawer } from "./ActivityDrawer";
import { auditLayouts, layoutBrowser } from "../test/offlineLayoutBrowser";
import appCss from "../styles.css?raw";
import inkCss from "../atsumi-ink.css?raw";
import activityCss from "./ActivityDrawer.css?raw";
import aiCss from "./OverlapAiPanel.css?raw";

const idle = {
  running: false, stopping: false, total: 0, scope: null, model: null,
  calls: 0, images: 0, done: 0, skipped: 0, tokens: 0, error: null,
};
const mini: ModelPreset = {
  provider: "OpenAI", id: "gpt-5.4-mini", name: "GPT-5.4 mini", tier: "기존",
  inputRate: 0.75, outputRate: 4.5, imageTokens: 230, outputBase: 128, outputPerImage: 128,
};
const lite: ModelPreset = {
  provider: "Google", id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", tier: "가성비",
  inputRate: 0.3, outputRate: 2.5, imageTokens: 280, outputBase: 384, outputPerImage: 128,
};
const opus: ModelPreset = {
  provider: "Anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", tier: "정밀",
  inputRate: 4, outputRate: 20, imageTokens: 250, outputBase: 1152, outputPerImage: 128,
};
const result: Preview = {
  models: [mini, lite, opus], waitingImages: 817,
  reviewIds: ["r1", "r9"], token: "scope-1", keySaved: true, model: "gpt-5.4-mini", requests: 2, images: 4, page: 1, filtered: 716,
  counts: { waiting: 299, review: 1, exclusive: 1, over: 414, extra: 1 }, progress: idle,
  batch: [{ candidateId: "c1", a: 1111111, b: 2222222, images: 1 }, { candidateId: "c2", a: 3333333, b: 4444444, images: 3 }],
  rows: [{ candidateId: "c0", reviewId: "r1", revision: 2, a: galleryId(5555555), b: galleryId(6666666),
    aUnique: 1, bUnique: 0, matched: 32, category: "exclusive", reason: "한쪽에만 있는 삽화가 있습니다.", ai: true, model: mini.id,
    tokens: 431, pages: [{ side: "A", number: 33, category: "exclusive", peer: null, confidence: 91, reason: "특전 삽화" }] }],
};

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

async function mount(snapshot = result) {
  vi.useFakeTimers();
  const preview = vi.spyOn(overlapAi, "preview").mockResolvedValue(snapshot);
  const review = vi.fn(), sequence = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const byText = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.includes(text))!;
  const click = async (text: string) => { await act(async () => byText(text).click()); };
  const tick = async (t = 130) => { await act(async () => vi.advanceTimersByTimeAsync(t)); };
  await act(async () => root.render(<ActivityDrawer open galleries={[]} sessionDownloads={[]} onReview={vi.fn()}
    onClose={vi.fn()} onStartAutomationSequence={sequence} onRetry={vi.fn()} onCancel={vi.fn()}
    onReviewAi={review} queuePanel={<div/>} />));
  await click("자동분류 검토");
  expect(preview).not.toHaveBeenCalled();
  await click("AI 분류");
  await tick();
  const dispose = async () => { await act(async () => root.unmount()); container.remove(); };
  return { container, preview, review, sequence, byText, click, tick, dispose };
}

describe("overlap AI", () => {
  it("keeps provider evidence readable and lets the user pair the scene without another request", async () => {
    const classify = vi.spyOn(overlapAi, "classify").mockResolvedValue();
    const start = vi.spyOn(overlapAi, "start");
    const row = { ...result.rows[0]!, category: "review" as const, evidence: "current", reason: "판별 보류",
      matched: 30, bUnique: 1, pages: (["A", "B"] as const).map(side => ({
        side, number: 12, peer: null, category: "review" as const, confidence: 99, reason: "같은 장면의 검열 차이",
      })) };
    const ui = await mount({ ...result, rows: [row] });
    try {
      const select = ui.container.querySelector<HTMLSelectElement>(".ai-evidence select")!;
      const set = async (value: string) => {
        await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
        await ui.tick();
      };
      ui.preview.mockResolvedValueOnce({ ...result, rows: [{ ...row, originalCategory: "review", category: "variant" }] });
      await set("variant");
      expect(classify).toHaveBeenCalledWith("c0", "current", "variant");
      expect(ui.container.querySelector(".ai-pair")).toHaveTextContent("내 분류 · 같은 장면");
      expect(ui.container.querySelector(".ai-alignment")).toHaveTextContent("대응 31");
      expect(ui.container.querySelector(".ai-alignment")).not.toHaveTextContent("+1");
      expect(ui.container.querySelector(".ai-evidence")).toHaveTextContent("같은 장면의 검열 차이");
      await set("");
      expect(classify).toHaveBeenLastCalledWith("c0", "current", null);
      expect(ui.container.querySelector(".ai-alignment")).toHaveTextContent("+1");
      expect(start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });

  it("previews locally and submits only the explicitly retained candidate IDs, then stops", async () => {
    const started = { ...idle, running: true, total: 1, scope: "manual" as const };
    const start = vi.spyOn(overlapAi, "start").mockResolvedValue(started);
    const stop = vi.spyOn(overlapAi, "stop").mockResolvedValue({ ...started, stopping: true });
    const status = vi.spyOn(overlapAi, "status").mockResolvedValue({ ...started, running: false, done: 1 });
    const ui = await mount();
    try {
      expect(ui.preview).toHaveBeenCalledWith(initialAiView);
      expect(start).not.toHaveBeenCalled();
      await act(async () => ui.container.querySelector<HTMLInputElement>(".ai-choices input")!.click());
      expect(ui.container).toHaveTextContent("선택 1쌍 · 최대 3장");
      await ui.click("분석 시작");
      expect(start).toHaveBeenCalledWith("scope-1", mini.id, ["c2"]);
      expect(ui.container).toHaveTextContent("분석 중");
      await ui.click("분석 중단");
      expect(stop).toHaveBeenCalledOnce();
      await ui.tick(610);
      expect(status).toHaveBeenCalledOnce();
      await ui.tick();
      expect(ui.preview).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { await ui.dispose(); }
  });

  it("only offers manual reviews, shows guidance and links the exact candidate across pages", async () => {
    const ui = await mount();
    try {
      expect(ui.container).toHaveTextContent("A 33쪽 · 판본 고유 91% · 특전 삽화");
      await ui.click("비교");
      expect(ui.review).toHaveBeenCalledWith(result.rows[0]);
      await ui.click("판본 고유");
      await ui.tick();
      await ui.click("2건 순차 검토");
      expect(ui.sequence).toHaveBeenCalledWith(["r1", "r9"]);
      await ui.click("전체 716");
      await ui.tick();
      await ui.click("다음");
      await ui.tick();
      expect(ui.preview).toHaveBeenLastCalledWith({ ...initialAiView, page: 2 });
      expect(ui.byText("자동 처리 이력")).toBeUndefined();
      expect(ui.container.querySelector(".ai-options")).not.toHaveAttribute("open");
      expect(ui.container.querySelector(".ai-suggestion")).toHaveTextContent("A 33쪽 보존");
      expect(ui.container.querySelector(".ai-alignment")).toHaveTextContent("대응 32");
      expect(ui.container.querySelector(".ai-filters")).not.toHaveTextContent("내용 동일 0");
      expect(ui.preview.mock.calls.every(([view]) => view.options.scope === "manual")).toBe(true);
    } finally { await ui.dispose(); }
  });

  it("estimates all eligible work independently from the selected batch and includes model output limits", async () => {
    const estimate = estimateAi(mini, 301, 823);
    expect(estimate.input).toBe(337085);
    expect(estimate.output).toBe(34425);
    expect(estimate.cost).toBeCloseTo(0.4077, 3);
    expect(estimate.fullOutputCost).toBeCloseTo(0.9002, 3);
    expect(estimateAi(opus, 301, 823).fullOutputCost).toBeGreaterThan(10);
    const ui = await mount();
    try {
      const costs = ui.container.querySelector(".ai-cost")!;
      expect(costs).toHaveTextContent("이번 선택 2쌍 · 4장");
      expect(costs).toHaveTextContent("미분석 전체 299쌍 · 817장");
      await act(async () => ui.container.querySelector<HTMLInputElement>(".ai-choices input")!.click());
      expect(costs).toHaveTextContent("이번 선택 1쌍 · 3장");
      expect(costs).toHaveTextContent("미분석 전체 299쌍 · 817장");
    } finally { await ui.dispose(); }
  });

  it("clears unsaved keys on model changes, requires a fresh matching preview and retains the source of old findings", async () => {
    const save = vi.spyOn(overlapAi, "key").mockResolvedValue(undefined);
    const start = vi.spyOn(overlapAi, "start").mockResolvedValue({ ...idle, running: true });
    const ui = await mount();
    const select = ui.container.querySelector<HTMLSelectElement>(".ai-model select")!;
    const input = () => ui.container.querySelector<HTMLInputElement>(".ai-key input")!;
    try {
      expect(select.querySelectorAll("optgroup")).toHaveLength(3);
      input().value = "not-for-google";
      ui.preview.mockResolvedValue({ ...result, model: lite.id, token: "google", keySaved: false });
      await act(async () => {
        select.value = lite.id;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(input().value).toBe("");
      expect(ui.byText("대상 확인 중")).toBeDisabled();
      await ui.tick();
      expect(ui.preview).toHaveBeenLastCalledWith({ ...initialAiView, options: { ...initialAiView.options, model: lite.id } });
      expect(ui.byText("분석 시작")).toBeDisabled();
      expect(input().getAttribute("aria-label")).toBe("Google API 키");
      expect(ui.container).toHaveTextContent("Google 무료 등급");
      expect(ui.container.querySelector(".ai-results")).toHaveTextContent("GPT-5.4 mini");
      input().value = "google-test-credential";
      ui.preview.mockResolvedValue({ ...result, model: lite.id, token: "google2", keySaved: true });
      await ui.click("저장");
      expect(save).toHaveBeenCalledWith(lite.id, "google-test-credential");
      await ui.tick();
      expect(start).not.toHaveBeenCalled();
      await ui.click("분석 시작");
      expect(start).toHaveBeenCalledWith("google2", lite.id, ["c1", "c2"]);
      expect(select).toBeDisabled();
    } finally { await ui.dispose(); }
  });

  it("does not enable paid work without a saved key and clears input even on failure", async () => {
    const save = vi.spyOn(overlapAi, "key").mockRejectedValue("do-not-print");
    const ui = await mount({ ...result, keySaved: false });
    try {
      expect(ui.byText("분석 시작")).toBeDisabled();
      const input = ui.container.querySelector<HTMLInputElement>('input[type="password"]')!;
      input.value = "do-not-print";
      await ui.click("저장");
      expect(save).toHaveBeenCalledOnce();
      expect(input.value).toBe("");
      expect(ui.container.innerHTML).not.toContain("do-not-print");
    } finally { await ui.dispose(); }
  });
});

describe.skipIf(!layoutBrowser)("overlap AI drawer layout", () => {
  it.each([[960, 640], [1280, 720]])("keeps the budget and result controls inside the panel at %ix%i", async (width, height) => {
    const ui = await mount();
    const select = ui.container.querySelector<HTMLSelectElement>(".ai-limits select")!;
    expect(select.value).toBe("4");
    select.selectedOptions[0]!.setAttribute("selected", "");
    const scenes = [{ name: "results", html: ui.container.innerHTML }];
    ui.container.querySelectorAll("details").forEach(el => { el.open = true; });
    scenes.push({ name: "expanded", html: ui.container.innerHTML });
    await ui.dispose();
    vi.useRealTimers();
    const results = await auditLayouts(scenes, appCss + inkCss + activityCss + aiCss, width, height, "overlap-ai");
    expect(results.flatMap(s => s.issues)).toEqual([]);
  }, 60000);
});
