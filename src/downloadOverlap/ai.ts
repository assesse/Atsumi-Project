import { invoke } from "@tauri-apps/api/core";
import type { GalleryId } from "../core/types";

export const categoryLabels = {
  review: "추가 확인", exclusive: "판본 고유", extra: "후기·광고", variant: "같은 장면", same: "내용 동일",
  aligned: "전체 대응", waiting: "미분석", unavailable: "검증 보류", over: "한도 초과",
};
export type Category = keyof typeof categoryLabels;
export type Scope = "manual";
export type ModelPreset = {
  id: string; name: string; provider: "OpenAI" | "Google" | "Anthropic"; tier: "가성비" | "정밀" | "기존";
  inputRate: number; outputRate: number; imageTokens: number; outputBase: number; outputPerImage: number;
};
export type Options = { model: string; scope: Scope; difference: number; requests: number; images: number };
export type AiView = { options: Options; filter: Category | null; page: number; retry: boolean };
export const initialAiView: AiView = {
  options: { model: "gpt-5.4-mini", scope: "manual", difference: 4, requests: 10, images: 20 },
  filter: null, page: 1, retry: false,
};

type Observation = {
  side: "A" | "B"; number: number; peer: number | null;
  category: Category; confidence: number; reason: string;
};
export type AiRow = {
  evidence?: string; originalCategory?: Category | null;
  candidateId: string; reviewId: string; revision: number; a: GalleryId; b: GalleryId;
  aUnique: number; bUnique: number; matched: number; category: Category;
  ai: boolean; model: string | null; reason: string; tokens: number | null; pages: Observation[];
};
export type Progress = {
  running: boolean; stopping: boolean; scope: Scope | null; model: string | null;
  total: number; done: number; skipped: number; calls: number; images: number;
  tokens: number; error: string | null;
};
export type Preview = {
  token: string; keySaved: boolean; model: string; models: ModelPreset[]; waitingImages: number;
  requests: number; images: number; counts: Partial<Record<Category, number>>;
  rows: AiRow[]; reviewIds: string[]; progress: Progress; page: number; filtered: number;
  batch: { candidateId: string; a: number; b: number; images: number }[];
};

export const overlapAi = {
  classify: (candidate: string, evidence: string, category: Category | null) =>
    invoke<void>("overlap_ai", { request: { kind: "classify", candidate, evidence, category } }),
  preview: (view: AiView) => invoke<Preview>("overlap_ai", { request: { kind: "preview", ...view } }),
  key: (model: string, key: string | null) => invoke<void>("overlap_ai", { request: { kind: "key", model, key } }),
  start: (token: string, model: string, candidates: string[]) =>
    invoke<Progress>("overlap_ai", { request: { kind: "start", token, model, candidates } }),
  status: () => invoke<Progress>("overlap_ai", { request: { kind: "status" } }),
  stop: () => invoke<Progress>("overlap_ai", { request: { kind: "stop" } }),
};

// The provider classifies pages. Guidance is derived locally and never
// changes the selected edition or grants permission to exclude an album.
export function aiSuggestion(row: AiRow): string {
  if (!row.ai) return "";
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
    default: return "직접 대조";
  }
}

// Display associations only. Never create a native page match or an exclusion.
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

// Scenario based on the Korean prompt, the schema and a short reason per page.
// The service reports actual usage separately. A model's tokenizer, reasoning,
// cache and the final number of pages can all change the bill.
export function estimateAi(model: ModelPreset, requests: number, images: number) {
  const input = 450 * requests + (model.imageTokens + 15) * images;
  const output = 5 * requests + 40 * images;
  const maxOutput = model.outputBase * requests + model.outputPerImage * images;
  const cost = (tokens: number) => (input * model.inputRate + tokens * model.outputRate) / 1_000_000;
  return { input, output, cost: cost(output), fullOutputCost: cost(maxOutput) };
}
