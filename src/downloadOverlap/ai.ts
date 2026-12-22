import { invoke } from "@tauri-apps/api/core";
import type { GalleryId } from "../core/types";

export const categoryLabels = {
  review: "추가 확인", exclusive: "판본 고유", extra: "후기·광고", variant: "같은 장면", same: "내용 동일",
  aligned: "전체 대응", local: "앱 판정", waiting: "AI 후보", unavailable: "검증 보류", over: "조건 외",
};
export type Category = keyof typeof categoryLabels;
export type Scope = "manual";
export type ModelPreset = {
  id: string; name: string; provider: "OpenAI" | "Google" | "Anthropic"; tier: "가성비" | "정밀";
  inputRate: number; outputRate: number; imageTokens: number; readingImageTokens: number;
};
export const credentialProvider: Record<ModelPreset["provider"], string> = {
  OpenAI: "OpenAI", Google: "Google Gemini", Anthropic: "Anthropic Claude",
};
export type Options = { model: string; scope: Scope; images: number };
export type AiView = { options: Options; filter: Category | null; page: number; retry: boolean };
export const initialAiView: AiView = {
  options: { model: "gpt-6.1-terra", scope: "manual", images: 20 },
  filter: null, page: 1, retry: false,
};

const modelKey = "atsumi.overlapAi.model.v1";
export function notifyAiSettings(model: string) {
  window.dispatchEvent(new CustomEvent("atsumi-overlap-ai-options", { detail: model }));
}

export function saveAiModel(model: string) {
  try { window.localStorage.setItem(modelKey, model); }
  catch { return false; }
  notifyAiSettings(model);
  return true;
}

const limitsKey = "atsumi.overlapAi.limits.v1";
export const validLimit = (value: number) => Number.isSafeInteger(value) && value > 0;

export function loadAiView(): AiView {
  const options = { ...initialAiView.options };
  try {
    options.model = window.localStorage.getItem(modelKey) || options.model;
    const saved = JSON.parse(window.localStorage.getItem(limitsKey) ?? "{}");
    // v1 used to hold three limits. Only the per-run image budget survives.
    if (validLimit(saved?.images)) options.images = saved.images;
  } catch { /* Storage can be unavailable in an embedded browser. */ }
  return { ...initialAiView, options };
}

export function saveImageBudget(images: number) {
  if (!validLimit(images)) return false;
  try { window.localStorage.setItem(limitsKey, JSON.stringify({ images })); }
  catch { return false; }
  notifyAiSettings(loadAiView().options.model);
  return true;
}

export const usd = (value: number) => value > 0 && value < 0.001 ? "$0.001 미만" : "$" + value.toFixed(value < 0.1 ? 3 : 2);

type Usage = { images: number; calls: number; input: number; output: number };

type Readability = {
  scores?: { scene: number; comparable: boolean; a: number; b: number }[];
  samples: [number, number][]; choice: "existing" | "incoming" | "tie" | "unsure";
  confidence: number; reason: string; model: string; tokens: number | null;
};

type Observation = {
  side: "A" | "B"; number: number; peer: number | null;
  category: Category; confidence: number; reason: string;
};
export const appDecisionLabels = {
  keep_existing: "A 보존 추천", keep_incoming: "B 보존 추천", merge: "페이지 병합 추천", related: "연관 판본 우선",
};
export type AiRow = {
  appDecision?: keyof typeof appDecisionLabels;
  colorIncoming?: boolean;
  readability?: Readability;
  evidence?: string; originalCategory?: Category | null;
  candidateId: string; reviewId: string; revision: number; a: GalleryId; b: GalleryId;
  aUnique: number; bUnique: number; matched: number; category: Category;
  ai: boolean; model: string | null; reason: string; tokens: number | null; pages: Observation[];
};
export function analysisLabel(row: AiRow): string {
  const category = categoryLabels[row.category];
  if (row.originalCategory) return "내 분류 · " + category;
  if (row.ai) return "AI · " + category;
  if (row.category === "local" || row.category === "waiting") return category;
  return "앱 · " + category;
}

export type AiFinding = Pick<AiRow, "ai" | "category" | "reason" | "model" | "tokens" | "pages" | "readability">;
export type Progress = {
  running: boolean; stopping: boolean; scope: Scope | "readability" | null; model: string | null;
  total: number; done: number; skipped: number; calls: number; images: number;
  tokens: number; error: string | null; retries?: number; retryAtMs?: number | null;
};
export type Preview = {
  aiCount?: number;
  usage?: Usage[]; readingUsage?: Usage[]; groupSize?: number;
  token: string; keySaved: boolean; model: string; models: ModelPreset[]; waitingImages: number;
  requests: number; images: number; counts: Partial<Record<Category, number>>;
  rows: AiRow[]; reviewIds: string[]; progress: Progress; page: number; filtered: number;
  following?: [reviewId: string, incomingGalleryId: GalleryId, candidateId: string][];
  batch: { candidateId: string; a: number; b: number; images: number; readingImages: number }[];
};

export type DownloadQuote = { token: string; usd: number };
export type AiSettings = { models: ModelPreset[]; keys: string[]; running: boolean };
export const overlapAi = {
  settings: () => invoke<AiSettings>("overlap_ai", { request: { kind: "settings" } }),
  classify: (candidate: string, evidence: string, category: Category | null) =>
    invoke<void>("overlap_ai", { request: { kind: "classify", candidate, evidence, category } }),
  preview: (view: AiView) => invoke<Preview>("overlap_ai", { request: { kind: "preview", ...view } }),
  key: (model: string, key: string | null) => invoke<void>("overlap_ai", { request: { kind: "key", model, key } }),
  start: (token: string, model: string, candidates: string[]) =>
    invoke<Progress>("overlap_ai", { request: { kind: "start", token, model, candidates } }),
  downloads: (options: Options | null, decision?: { token: string; approve: boolean }) =>
    invoke<Progress | DownloadQuote | null>("overlap_ai", { request: { kind: "downloads", options, decision } }),
  openLogs: () => invoke<void>("overlap_ai", { request: { kind: "open_logs" } }),
  status: () => invoke<Progress>("overlap_ai", { request: { kind: "status" } }),
  stop: () => invoke<Progress>("overlap_ai", { request: { kind: "stop" } }),
};

export function readabilityScores(reading: Readability) {
  const scores = reading.scores?.filter(s => s.comparable);
  if (!scores?.length) return reading.scores ? "판독 가능한 장면 없음" : "";
  const mean = (side: "a" | "b") => scores.reduce((sum, s) => sum + s[side], 0) / scores.length;
  return `A ${mean("a")}점 · B ${mean("b")}점`;
}

// The native classifier independently validates coverage and chooses the keeper.
export function aiSuggestion(row: AiRow): string {
  if (!row.ai) return "";
  if (!row.pages.length) return row.reason.includes("거절") ? "판정 거절 · 추천 보류" : "응답 불완전 · 추천 보류";
  if (row.originalCategory) return "내 분류 우선";
  if (row.readability) {
    const { choice, scores, confidence } = row.readability;
    if (choice === "unsure" || (!scores && confidence < 85)) return "가독성 직접 비교";
    return { existing: "A 가독성 우선", incoming: "B 가독성 우선", tie: "가독성 동점 · 최신본" }[choice];
  }
  switch (row.category) {
    case "same": return "한 판본 보존";
    case "variant": return "표현 차이 비교";
    case "exclusive": {
      const unique = row.pages.filter(page => page.category === "exclusive");
      return unique.length === 1
        ? `${unique[0]!.side} ${unique[0]!.number}쪽 보존`
        : "고유 페이지 보존";
    }
    case "extra": return "본문 우선";
    case "review": {
      const uncertain = row.pages.filter(p => p.category === "review" || p.confidence < 85);
      if (!uncertain.length) return "양쪽 확인";
      if (uncertain.some(p => p.side !== uncertain[0]!.side)) return "양쪽 보존";
      const page = uncertain[0]!;
      return uncertain.length === 1 ? `${page.side} ${page.number}쪽 보존` : `${page.side} 확인 대상 ${uncertain.length}장 보존`;
    }
    default: return "직접 대조";
  }
}

// Render the original response in the panel without affecting native eligibility.
export function scenePairs(row: AiRow): { a: number; b: number }[] {
  if (!row.ai || !row.aUnique || !row.bUnique) return [];
  if (row.originalCategory) {
    const a = row.pages.find(p => p.side === "A"), b = row.pages.find(p => p.side === "B");
    return row.category === "variant" && row.aUnique === 1 && row.bUnique === 1 && a && b
      ? [{ a: a.number, b: b.number }] : [];
  }
  return row.pages.flatMap(a => {
    if (a.side !== "A" || !a.peer || a.confidence < 85 || (a.category !== "variant" && a.category !== "same")) return [];
    const peer = row.pages.find(b => b.side === "B" && b.number === a.peer && b.peer === a.number
      && b.category === a.category && b.confidence >= 85);
    return peer ? [{ a: a.number, b: peer.number }] : [];
  });
}

export function aiDetail(row: AiRow) {
  return row.pages.map(p => `${p.side} ${p.number}쪽${p.peer ? " ↔ " + (p.side === "A" ? "B" : "A") + " " + p.peer + "쪽" : ""} · ${categoryLabels[p.category]} ${p.confidence}% · ${p.reason}`);
}

export function retryStatus(progress: Progress) {
  if (!progress.running || progress.stopping || !progress.retryAtMs) return null;
  const seconds = Math.ceil((progress.retryAtMs - Date.now()) / 1000);
  return seconds > 0 ? `요청 제한 · ${seconds}초 후 자동 재개` : "재개 중";
}

export function groupImages(sizes: number[]) {
  const groups: Record<number, number> = {};
  for (const n of sizes) groups[n] = (groups[n] ?? 0) + 1;
  return groups;
}

// Split each pair independently, before estimating fixed costs or matching
// measured usage. Never fill one pair's last request with another pair.
export function requestGroups(pairs: Record<number, number>, size?: number) {
  if (!size || !validLimit(size)) return pairs;
  const groups: Record<number, number> = {};
  for (const [key, count] of Object.entries(pairs)) {
    const images = Number(key);
    const full = Math.floor(images / size), rest = images % size;
    if (full) groups[size] = (groups[size] ?? 0) + full * count;
    if (rest) groups[rest] = (groups[rest] ?? 0) + count;
  }
  return groups;
}

// Native statistics are scoped to the model, task and current resolution.
// Only use a measured average for the same number of images in one request.
export function estimateAi(model: ModelPreset, groups: Record<number, number>, usage: Usage[] = [], reading = false) {
  const observed = new Map(usage.map(u => [u.images, u]));
  let input = 0, output = 0, measured = 0;
  for (const [size, count] of Object.entries(groups)) {
    const images = Number(size);
    const u = observed.get(images);
    if (u && u.calls > 0) {
      input += count * u.input / u.calls;
      output += count * u.output / u.calls;
      measured += count;
    } else {
      const imageTokens = reading ? model.readingImageTokens : model.imageTokens;
      input += count * ((reading ? 300 : 450) + (imageTokens + 15) * images);
      output += count * (reading ? 55 : 5 + 40 * images);
    }
  }
  const cost = (input * model.inputRate + output * model.outputRate) / 1_000_000;
  return { input, output, cost, measured };
}
