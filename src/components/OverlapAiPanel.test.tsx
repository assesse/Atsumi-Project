import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { galleryId } from "../core/types";
import { overlapAi, initialAiView, loadAiView, estimateAi, requestGroups, type ModelPreset, type Preview } from "../downloadOverlap/ai";
import { OverlapAiSettings } from "./OverlapAiSettings";
import { ActivityDrawer } from "./ActivityDrawer";
import { ThumbnailClient } from "../thumbnail";
import { auditLayouts, layoutBrowser } from "../test/offlineLayoutBrowser";
import appCss from "../styles.css?raw";
import inkCss from "../atsumi-ink.css?raw";
import activityCss from "./ActivityDrawer.css?raw";
import aiCss from "./OverlapAiPanel.css?raw";

const idle = {
  running: false, stopping: false, total: 0, scope: null, model: null,
  calls: 0, images: 0, done: 0, skipped: 0, tokens: 0, error: null,
};
const terra: ModelPreset = {
  provider: "OpenAI", id: "gpt-6.1-terra", name: "GPT-6.1 Terra", tier: "정밀",
  inputRate: 1, outputRate: 5, imageTokens: 760, readingImageTokens: 3000,
};
const lite: ModelPreset = {
  provider: "Google", id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash-Lite", tier: "가성비",
  inputRate: 0.3, outputRate: 2.5, imageTokens: 1120, readingImageTokens: 2240,
};
const opus: ModelPreset = {
  provider: "Anthropic", id: "claude-opus-5-5", name: "Claude Opus 5.5", tier: "정밀",
  inputRate: 4, outputRate: 20, imageTokens: 990, readingImageTokens: 3950,
};
const result: Preview = {
  models: [terra, lite, opus], waitingImages: 4,
  reviewIds: ["r1", "r9"], token: "scope-1", keySaved: true, model: terra.id, requests: 2, images: 4, page: 1, filtered: 716,
  counts: { waiting: 713, review: 1, exclusive: 1, extra: 1 }, progress: idle,
  batch: [{ candidateId: "c1", a: 1111111, b: 2222222, readingImages: 0, images: 1 }, { candidateId: "c2", a: 3333333, b: 4444444, readingImages: 0, images: 3 }],
  rows: [{ candidateId: "c0", reviewId: "r1", revision: 2, a: galleryId(5555555), b: galleryId(6666666),
    aUnique: 1, bUnique: 0, matched: 32, category: "exclusive", reason: "한쪽에만 있는 삽화가 있습니다.", ai: true, model: "gpt-5.4-mini",
    tokens: 431, pages: [{ side: "A", number: 33, category: "exclusive", peer: null, confidence: 91, reason: "특전 삽화" }] }],
};

afterEach(() => {
  vi.restoreAllMocks(); vi.useRealTimers();
  window.localStorage.removeItem("atsumi.overlapAi.model.v1");
  window.localStorage.removeItem("atsumi.overlapAi.limits.v1");
});

async function mount(snapshot = result, coverCache?: ThumbnailClient) {
  vi.useFakeTimers();
  const preview = vi.spyOn(overlapAi, "preview").mockResolvedValue(snapshot);
  const review = vi.fn(), sequence = vi.fn(), settings = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const byText = (text: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.includes(text) || b.getAttribute("aria-label")?.includes(text))!;
  const click = async (text: string) => { await act(async () => byText(text).click()); };
  const tick = async (t = 130) => { await act(async () => vi.advanceTimersByTimeAsync(t)); };
  const render = async (openSettings = false) => act(async () => root.render(<>
    <ActivityDrawer open coverCache={coverCache} galleries={[]} sessionDownloads={[]} onReview={vi.fn()}
      onClose={vi.fn()} onStartAutomationSequence={sequence} onRetry={vi.fn()} onCancel={vi.fn()}
      onAiSettings={settings} onReviewAi={review} queuePanel={<div/>} />
    {openSettings && <OverlapAiSettings />}
  </>));
  const showSettings = async (keys = [terra.id], running = false) => {
    const read = vi.spyOn(overlapAi, "settings").mockResolvedValue({ models: result.models, keys, running });
    await render(true);
    return read;
  };
  await render();
  expect(preview).not.toHaveBeenCalled();
  await click("판본 분석");
  await tick();
  const dispose = async () => { await act(async () => root.unmount()); container.remove(); };
  const range = () => container.querySelector<HTMLInputElement>(".ai-rail input")!;
  const key = (key: string) => act(async () => {
    range().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  const filter = (value: string) => act(async () => {
    const select = container.querySelector<HTMLSelectElement>(".ai-filters select")!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  return { range, key, filter, container, preview, review, sequence, byText, click, tick, dispose, settings, showSettings };
}

describe("overlap AI", () => {
  it("uses the correct review identity and side for A, B and specific recommendations", async () => {
    const client = new ThumbnailClient({ resolve: () => new Promise(() => {}) });
    const snapshot = vi.spyOn(client, "getSnapshot");
    const ui = await mount(result, client);
    try {
      for (const [selector, side, id] of [
        [".ai-alignment > span:first-child b", "existing", 5555555],
        [".ai-alignment > span:last-child b", "incoming", 6666666],
        [".ai-suggestion [data-activity-gallery]", "existing", 5555555],
      ] as const) {
        await act(async () => { ui.container.querySelector(selector)!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
        expect(document.querySelectorAll(".queue-album-preview")).toHaveLength(1);
        expect(document.querySelector(".queue-album-preview")).toHaveTextContent("#" + id);
        expect(snapshot).toHaveBeenLastCalledWith(expect.objectContaining({
          kind: "overlap-review-page", reviewId: "r1", candidateId: "c0", reviewRevision: 2, side, page: 1,
        }));
      }
    } finally { await ui.dispose(); client.dispose(); }
  });
  it.each([
    { choice: "existing", second: 81, label: "A 가독성 우선", text: "A 85.5점 · B 85점" },
    { choice: "tie", second: 80, label: "가독성 동점 · 최신본", text: "A 85점 · B 85점" },
  ] as const)("distinguishes scores from confidence for $choice", async ({ choice, second, label, text }) => {
    const ui = await mount({ ...result, rows: [{ ...result.rows[0]!, category: "extra", readability: {
      choice, confidence: 75, reason: "장면별 우세가 다름", model: terra.id, tokens: 201,
      samples: [[11,11],[22,22]], scores: [
        { scene: 1, comparable: true, a: 90, b: 80 },
        { scene: 2, comparable: true, a: second, b: 90 },
      ],
    } }] });
    try {
      expect(ui.container.querySelector(".ai-suggestion")).toHaveTextContent(label);
      expect(ui.container.querySelector(".ai-evidence")).toHaveTextContent(text + " · 확신도 75%");
    } finally { await ui.dispose(); }
  });

  it("shows unsent rows and preserves filtered comparison order across pages", async () => {
    const start = vi.spyOn(overlapAi, "start");
    const ui = await mount({ ...result, following: [["r2", galleryId(101), "c2"]],
      rows: [{ ...result.rows[0]!, aUnique: 2, bUnique: 3, ai: false, category: "waiting", pages: [] }] });
    try {
      expect(ui.container).not.toHaveTextContent("조건 외");
      expect(ui.container.querySelector(".ai-pair")).toHaveTextContent("AI 후보");
      expect(ui.container).not.toHaveTextContent("한도 초과");
      await ui.click("비교");
      expect(ui.review).toHaveBeenCalledWith(expect.anything(), [{reviewId:"r2",incomingGalleryId:101,candidateId:"c2"}]);
      expect(start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });

  it("shows only the selected model's failed request with a registered key", async () => {
    const progress = { ...idle, total: 1, model: lite.id, error: "인증 거절 (401)" };
    const ui = await mount({ ...result, progress });
    try {
      expect(ui.container).not.toHaveTextContent("인증 거절");
      expect(ui.container).not.toHaveTextContent("등록 필요");
      ui.preview.mockResolvedValue({ ...result, progress: { ...progress, model: terra.id } });
      await ui.click("새로 고침"); await ui.tick();
      expect(ui.container).toHaveTextContent("인증 거절 (401)");
      expect(ui.container).not.toHaveTextContent("등록 필요");
      ui.preview.mockResolvedValue({ ...result, keySaved: false, progress: { ...progress, model: terra.id } });
      await ui.click("새로 고침"); await ui.tick();
      expect(ui.container).toHaveTextContent("등록 필요");
      expect(ui.container).not.toHaveTextContent("인증 거절");
    } finally { await ui.dispose(); }
  });
  it("opens only the native log directory without starting a paid review", async () => {
    const open = vi.spyOn(overlapAi, "openLogs").mockResolvedValue(undefined);
    const start = vi.spyOn(overlapAi, "start");
    const ui = await mount();
    try {
      expect(ui.byText("로그 폴더")).toBeUndefined();
      await ui.showSettings();
      await ui.click("로그 폴더");
      expect(open).toHaveBeenCalledExactlyOnceWith();
      expect(start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });

  it("includes local verdicts and prior AI on the same queue even without keys and separates completed records", async () => {
    const start = vi.spyOn(overlapAi, "start");
    const row = { ...result.rows[0]!, candidateId: "local", category: "local" as const, appDecision: "keep_existing" as const,
      ai: false, model: null, reason: "앱 판정", pages: [] };
    const ui = await mount({ ...result, rows: [row, ...result.rows], aiCount: 1, keySaved: false });
    try {
      expect(ui.byText("AI 분류")).toBeUndefined();
      expect(ui.container.querySelector(".ai-model, .ai-key, input[type=password]")).toBeNull();
      expect(ui.container).toHaveTextContent("A 보존 추천");
      expect(ui.container).toHaveTextContent("AI · 판본 고유");
      await ui.click("순차 검토");
      expect(ui.sequence).toHaveBeenCalledWith(undefined);
      await ui.click("등록 필요");
      expect(ui.settings).toHaveBeenCalledOnce();
      await ui.click("처리 기록");
      expect(ui.container.querySelector(".ai-results")).toBeNull();
      await ui.click("검토 대기"); await ui.tick();
      expect(ui.container.querySelectorAll(".ai-pair")).toHaveLength(2);
      expect(start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });

  it("keeps local review available without asking for a key when the app matched every page", async () => {
    const ui = await mount({ ...result, keySaved: false, requests: 0, filtered: 1,
      counts: { same: 1 }, batch: [], images: 0, rows: [{ ...result.rows[0]!, ai: false,
        aUnique: 0, bUnique: 0, model: null, pages: [], category: "same", appDecision: "keep_existing" }] });
    try {
      expect(ui.container).toHaveTextContent("앱 · 내용 동일");
      expect(ui.container).not.toHaveTextContent("등록 필요");
      expect(ui.byText("AI 설정")).toBeEnabled();
      expect(ui.byText("분석 시작")).toBeDisabled();
      expect(ui.byText("비교")).toBeEnabled();
    } finally { await ui.dispose(); }
  });

  it("shows the incremental AI matches alongside app matches without counting a scene twice", async () => {
    const ui = await mount({ ...result, rows: [{ ...result.rows[0]!, category: "variant", bUnique: 1,
      pages: ([ "A", "B" ] as const).map(side => ({
        side, number: 33, peer: 33, category: "variant", confidence: 99, reason: "일치",
      })) }] });
    try {
      const line = ui.container.querySelector(".ai-alignment");
      expect(line).toHaveTextContent("대응 33");
      expect(line).toHaveTextContent("앱 32 + AI 1");
      expect(line).not.toHaveTextContent("+1");
    } finally { await ui.dispose(); }
  });

  it("disables the old approval after removing a provider key without changing the model", async () => {
    const ui = await mount();
    const key = vi.spyOn(overlapAi, "key").mockResolvedValue();
    const start = vi.spyOn(overlapAi, "start");
    try {
      const read = await ui.showSettings([terra.id, lite.id]);
      read.mockResolvedValue({ models: result.models, keys: [lite.id], running: false });
      ui.preview.mockResolvedValue({ ...result, keySaved: false, token: "removed" });
      await ui.click("키 삭제");
      expect(key).toHaveBeenCalledExactlyOnceWith(terra.id, null);
      expect(ui.byText("확인 중")).toBeDisabled();
      await ui.tick();
      expect(ui.byText("API 키 등록 필요")).toBeEnabled();
      expect(ui.container.querySelector(".ai-credential")).toHaveTextContent("등록 필요");
      expect(start).not.toHaveBeenCalled();
    } finally { await ui.dispose(); }
  });

  it("keeps model selection and protected keys locked during a paid batch", async () => {
    const ui = await mount();
    try {
      const read = await ui.showSettings([terra.id], true);
      expect(ui.container.querySelector(".ai-model select")).toBeDisabled();
      expect(ui.container.querySelector(".ai-key input")).toBeDisabled();
      read.mockResolvedValue({ models: result.models, keys: [terra.id], running: false });
      await ui.tick(1500);
      expect(ui.container.querySelector(".ai-model select")).toBeEnabled();
      expect(ui.preview).toHaveBeenCalledOnce();
    } finally { await ui.dispose(); }
  });

  it("migrates only the remembered image budget and saves one positive field in settings", async () => {
    window.localStorage.setItem("atsumi.overlapAi.limits.v1", JSON.stringify({ difference: 9, requests: 13, images: 1204 }));
    const ui = await mount();
    try {
      expect(ui.container.querySelector(".overlap-ai input[type=number]")).toBeNull();
      await ui.showSettings();
      const input = ui.container.querySelector<HTMLInputElement>(".ai-budget input")!;
      expect(input.value).toBe("1204");
      expect(input.hasAttribute("max")).toBe(false);
      const change = async (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await change("2345");
      await ui.tick();
      const saved = { ...initialAiView.options, images: 2345 };
      expect(ui.preview).toHaveBeenLastCalledWith({ ...initialAiView, options: saved });
      expect(loadAiView().options).toEqual(saved);
      for (const invalid of ["", "0", "1.5"]) {
        await change(invalid);
        expect(input).toHaveAttribute("aria-invalid", "true");
        expect(loadAiView().options).toEqual(saved);
      }
    } finally { await ui.dispose(); }
  });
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
      ui.preview.mockResolvedValueOnce({ ...result, requests: 1, images: 1, token: "scope-2" });
      await ui.key("ArrowLeft");
      expect(ui.container).toHaveTextContent("1 / 4장");
      expect(ui.byText("분석 시작")).toBeDisabled();
      await ui.tick();
      expect(ui.preview).toHaveBeenLastCalledWith({ ...initialAiView, options: { ...initialAiView.options, images: 1 } });
      expect(loadAiView().options.images).toBe(20);
      await ui.click("분석 시작");
      expect(start).toHaveBeenCalledWith("scope-2", terra.id, ["c1"]);
      expect(ui.container).toHaveTextContent("분석 중");
      await ui.click("분석 중단");
      expect(stop).toHaveBeenCalledOnce();
      await ui.tick(610);
      expect(status).toHaveBeenCalledOnce();
      await ui.tick();
      expect(ui.preview).toHaveBeenLastCalledWith(initialAiView);
      expect(start).toHaveBeenCalledTimes(1);
    } finally { await ui.dispose(); }
  });

  it("only offers manual reviews, shows guidance and links the exact candidate across pages", async () => {
    const ui = await mount();
    try {
      expect(ui.container).toHaveTextContent("A 33쪽 · 판본 고유 91% · 특전 삽화");
      await ui.click("비교");
      expect(ui.review).toHaveBeenCalledWith(result.rows[0], []);
      await ui.filter("exclusive");
      await ui.tick();
      await ui.click("순차 검토");
      expect(ui.sequence).toHaveBeenCalledWith(["r1", "r9"]);
      await ui.filter("");
      await ui.tick();
      await ui.click("다음");
      await ui.tick();
      expect(ui.preview).toHaveBeenLastCalledWith({ ...initialAiView, page: 2 });
      expect(ui.byText("자동 처리 이력")).toBeUndefined();
      expect(ui.container.querySelector(".ai-options")).toBeNull();
      expect(ui.container.querySelector(".ai-suggestion")).toHaveTextContent("A 33쪽 보존");
      expect(ui.container.querySelector(".ai-alignment")).toHaveTextContent("대응 32");
      expect(ui.container.querySelector(".ai-filters")).not.toHaveTextContent("내용 동일 0");
      expect(ui.preview.mock.calls.every(([view]) => view.options.scope === "manual")).toBe(true);
    } finally { await ui.dispose(); }
  });

  it("prices the matching buckets from measured usage and estimates missing buckets independently", () => {
    const pair = estimateAi(terra, { 2: 1 });
    expect(pair.input).toBe(2000);
    expect(pair.output).toBe(85);
    expect(pair.cost).toBeCloseTo(0.002425, 7);
    const mixed = estimateAi(terra, { 1: 2, 2: 1 }, [
      { images: 1, calls: 4, input: 4000, output: 200 },
      { images: 3, calls: 1, input: 8000, output: 700 },
    ]);
    expect(mixed).toMatchObject({ input: 4000, output: 185, measured: 2 });
    expect(estimateAi(terra, { 2: 1 }, [], true)).toMatchObject({ input: 6330, output: 55 });
  });

  it("prices split requests and live pointer changes with no half-set selection", async () => {
    expect(requestGroups({ 8: 2, 12: 1, 26: 2 }, 12)).toEqual({ 2: 2, 8: 2, 12: 5 });
    const ui = await mount({ ...result, groupSize: 12, images: 3, requests: 1, waitingImages: 29,
      counts: { waiting: 2 }, batch: [result.batch[1]!, { ...result.batch[0]!, images: 26 }],
      usage: [{ images: 12, calls: 2, input: 10000, output: 200 }],
    });
    try {
      const cost = ui.container.querySelector<HTMLOutputElement>("output.ai-cost")!;
      expect(cost).toHaveTextContent(/^예상 \$0\.003$/);
      const slider = ui.range();
      vi.spyOn(slider, "getBoundingClientRect").mockReturnValue({ left: 0, width: 306 } as DOMRect);
      await act(async () => {
        slider.dispatchEvent(new MouseEvent("pointermove", { clientX: 288, bubbles: true }));
      });
      expect(ui.container.querySelector('[role="tooltip"]')).toHaveTextContent("2세트 · 최대 29장");
      expect(slider.value).toBe("3");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "28");
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(slider.value).toBe("29");
      expect(cost).toHaveTextContent("예상 $0.017");
      expect(cost.title).toContain("최대 4회");
    } finally { await ui.dispose(); }
  });

  it("shows an updated price and keeps stop available during a rate limit", async () => {
    const limited = { ...idle, scope: "manual" as const, running: true, total: 2, calls: 1, retryAtMs: Date.now() + 5000 };
    vi.spyOn(overlapAi, "start").mockResolvedValue(limited);
    vi.spyOn(overlapAi, "status").mockResolvedValue(limited);
    const stop = vi.spyOn(overlapAi, "stop").mockResolvedValue({ ...limited, stopping: true });
    const ui = await mount({ ...result, usage: [{ images: 3, calls: 2, input: 10000, output: 200 }] });
    try {
      const cost = ui.container.querySelector<HTMLOutputElement>("output.ai-cost")!;
      expect(cost).toHaveTextContent("예상 $0.007");
      expect(cost.title).toContain("2세트");
      await ui.click("분석 시작");
      await ui.tick(650);
      expect(ui.container).toHaveTextContent("초 후 자동 재개");
      await ui.click("분석 중단");
      expect(stop).toHaveBeenCalledOnce();
      expect(ui.container).not.toHaveTextContent("자동 재개");
    } finally { await ui.dispose(); }
  });

  it("includes optional and cached reading samples, priced separately, in the same slider", async () => {
    const ui = await mount({ ...result, images: 10, waitingImages: 10,
      batch: [{ ...result.batch[0]!, images: 0, readingImages: 4 }, { ...result.batch[1]!, images: 2, readingImages: 4 }],
      readingUsage: [{ images: 4, calls: 2, input: 20000, output: 400 }],
    });
    try {
      const cost = ui.container.querySelector<HTMLOutputElement>("output.ai-cost")!;
      expect(cost.closest("details")).toBeNull();
      expect(cost).toHaveTextContent("예상 $0.024");
      expect(cost.title).toContain("가독성 최대 8장 포함");
      expect(ui.container.querySelector(".ai-options, .ai-batch, .ai-choices, .ai-limits")).toBeNull();
      await ui.key("ArrowLeft");
      expect(ui.range().value).toBe("4");
      expect(cost).toHaveTextContent("예상 $0.011");
      await ui.key("Home");
      expect(ui.range().value).toBe("0");
      expect(cost).toHaveTextContent("예상 $0.000");
      expect(ui.byText("분석 시작")).toBeDisabled();
      await ui.key("End");
      expect(ui.range()).toHaveAttribute("aria-valuetext", "2세트 · 최대 10장 / 전체 10장");
      expect(ui.preview).toHaveBeenCalledOnce();
    } finally { await ui.dispose(); }
  });

  it("clears unsaved keys on model changes, requires a fresh matching preview and retains the source of old findings", async () => {
    const save = vi.spyOn(overlapAi, "key").mockResolvedValue(undefined);
    const start = vi.spyOn(overlapAi, "start").mockResolvedValue({ ...idle, running: true });
    const ui = await mount();
    const read = await ui.showSettings();
    const select = ui.container.querySelector<HTMLSelectElement>(".ai-model select")!;
    const input = () => ui.container.querySelector<HTMLInputElement>(".ai-key input")!;
    try {
      expect(select.querySelectorAll("optgroup")).toHaveLength(3);
      expect(select.value).toBe(terra.id);
      expect(select.querySelector('option[value="gpt-5.4-mini"]')).toBeNull();
      expect(input()).toHaveAccessibleName("회사별 API 키 · OpenAI");
      expect(ui.byText("분석 시작").title).toContain("1024px");
      input().value = "not-for-google";
      ui.preview.mockResolvedValue({ ...result, model: lite.id, token: "google", keySaved: false });
      await act(async () => {
        select.value = lite.id;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(input().value).toBe("");
      expect(ui.byText("확인 중")).toBeDisabled();
      await ui.tick();
      expect(ui.preview).toHaveBeenLastCalledWith({ ...initialAiView, options: { ...initialAiView.options, model: lite.id } });
      expect(ui.byText("API 키 등록 필요")).toBeEnabled();
      expect(input()).toHaveAccessibleName("회사별 API 키 · Google Gemini");
      expect(input().placeholder).toBe("Google Gemini 키 입력");
      expect(ui.container.querySelector(".ai-credential")).toHaveTextContent("등록 필요");
      expect(loadAiView().options.model).toBe(lite.id);
      expect(JSON.stringify(window.localStorage)).not.toContain("not-for-google");
      expect(ui.container).toHaveTextContent("무료 등급");
      expect(ui.container.querySelector("output.ai-cost")).toHaveTextContent(/^예상 \$0\.002$/);
      expect(ui.container.querySelector(".ai-results")).toHaveTextContent("GPT-5.4 mini");
      input().value = "google-test-credential";
      read.mockResolvedValue({ models: result.models, keys: [terra.id, lite.id], running: false });
      ui.preview.mockResolvedValue({ ...result, model: lite.id, token: "google2", keySaved: true });
      await ui.click("저장");
      expect(save).toHaveBeenCalledWith(lite.id, "google-test-credential");
      await ui.tick();
      expect(start).not.toHaveBeenCalled();
      await ui.click("분석 시작");
      expect(start).toHaveBeenCalledWith("google2", lite.id, ["c1", "c2"]);
      expect(JSON.stringify(window.localStorage)).not.toContain("google-test-credential");
      expect(ui.container.querySelector(".ai-credential")).toHaveTextContent("등록됨");
      expect(ui.container.querySelector(".ai-model select")).toHaveValue(lite.id);
    } finally { await ui.dispose(); }
  });

  it("does not enable paid work without a saved key and clears input even on failure", async () => {
    const save = vi.spyOn(overlapAi, "key").mockRejectedValue("do-not-print");
    const ui = await mount({ ...result, keySaved: false });
    try {
      expect(ui.byText("API 키 등록 필요")).toBeEnabled();
      expect(ui.byText("분석 시작")).toBeUndefined();
      await ui.showSettings([]);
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
    const input = ui.range();
    expect(input.value).toBe("4");
    input.setAttribute("value", input.value);
    const markControls = () => {
      const buttons = ui.container.querySelectorAll<HTMLButtonElement>(
        ".activity-section-tabs button, .activity-history-toolbar button, .overlap-ai button",
      );
      expect(buttons.length).toBeGreaterThan(10);
      buttons.forEach(button => { button.dataset.checkCenter = "32"; });
    };
    markControls();
    const scenes = [{ name: "results", html: ui.container.innerHTML }];
    vi.spyOn(input, "getBoundingClientRect").mockReturnValue({ left: 0, width: 316 } as DOMRect);
    await act(async () => { input.dispatchEvent(new MouseEvent("pointermove", { clientX: 198, bubbles: true })); });
    for (const [id, selector] of Object.entries({ cost: ".ai-cost", tip: ".ai-tip", slider: ".ai-rail" })) {
      ui.container.querySelector<HTMLElement>(selector)!.dataset.layoutProbe = id;
    }
    scenes.push({ name: "hover", html: ui.container.innerHTML });
    ui.container.querySelectorAll("details").forEach(el => { el.open = true; });
    scenes.push({ name: "expanded", html: ui.container.innerHTML });
    ui.container.querySelectorAll("details").forEach(el => { el.open = false; });
    const drawer = ui.container.querySelector<HTMLElement>(".activity-panel")!;
    drawer.style.width = "320px";
    const filters = drawer.querySelector<HTMLElement>(".ai-filters")!;
    filters.querySelectorAll("option").forEach(option => { option.textContent += "12345"; });
    scenes.push({ name: "narrow-counts", html: ui.container.innerHTML });
    await ui.dispose();
    vi.useRealTimers();
    const results = await auditLayouts(scenes, appCss + inkCss + activityCss + aiCss, width, height, "overlap-ai");
    expect(results.flatMap(s => s.issues)).toEqual([]);
    for (const scene of results.filter(s => s.name === "hover" || s.name === "narrow-counts")) {
      const { probes } = scene.geometry as { probes: Record<"cost" | "tip" | "slider", { y: number; height: number }> };
      expect(probes.tip.y).toBeGreaterThan(probes.cost.y + probes.cost.height);
      expect(probes.tip.y).toBeGreaterThanOrEqual(probes.slider.y + probes.slider.height);
    }
  }, 60000);
});
