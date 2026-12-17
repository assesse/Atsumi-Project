import type { QueueSnapshot } from "../api/workConsole";
import type { Options, ReadingRow } from "./ai";

export type ReadingQueue = Pick<QueueSnapshot, "globalActive" | "etaSeconds" | "recentCompleted">;
export const countImages = (rows: ReadingRow[]) =>
  rows.reduce((sum, item) => sum + item.samples.length * 2, 0);

export function firstBatch(rows: ReadingRow[], limits: Options) {
  const selected = new Set<string>();
  let remaining = limits.images;
  for (const row of rows) {
    if (selected.size >= limits.requests) break;
    const needed = row.samples.length * 2;
    if (needed > remaining) continue;
    selected.add(row.candidateId);
    remaining -= needed;
  }
  return selected;
}

// The first 17 local decisions spanned 50.58 s over 16 intervals. Provider
// latency starts as an assumption. Replace it with observations of the chosen model.
const keyFor = (model?: string) => "atsumi.overlapAi.duration.v1." + (model ?? "local");
function secondsPerPair(model?: string) {
  try {
    const value = Number(localStorage.getItem(keyFor(model)));
    if (Number.isFinite(value) && value > 0) return value;
  } catch { /* Browser storage is optional. */ }
  return model ? 5 : 3.2;
}

export function recordPairDuration(elapsedMs: number, pairs: number, model?: string) {
  if (pairs <= 0 || !Number.isFinite(elapsedMs) || elapsedMs <= 0) return;
  const sample = elapsedMs / 1000 / pairs;
  try {
    const key = keyFor(model);
    const seconds = localStorage.getItem(key) ? secondsPerPair(model) * 0.7 + sample * 0.3 : sample;
    localStorage.setItem(key, String(seconds));
  } catch { /* Retain the initial estimate if storage is unavailable. */ }
}

export function leadSeconds(pairs: number, model: string, automatic: boolean) {
  return Math.ceil(pairs * (secondsPerPair(model) + (automatic ? secondsPerPair() : 0)));
}

export function readingDue(queue: ReadingQueue | null, lead: number) {
  if (!queue) return false;
  if (queue.globalActive === 0) return true;
  const eta = queue.etaSeconds;
  return queue.recentCompleted >= 3 && eta !== null && Number.isFinite(eta) && eta > 0 && eta <= lead;
}
