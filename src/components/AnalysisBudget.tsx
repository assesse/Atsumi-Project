import { useState, type PointerEvent } from "react";
import { estimateAi, groupImages, requestGroups, type ModelPreset, type Preview } from "../downloadOverlap/ai";

export type BudgetStep = { images: number; cost: number; reading: number; calls: number };

// The native order is authoritative, including ties. Compute each distinct
// size once so a drag does not reprice every comparison in a large library.
export function budgetSteps(snapshot: Preview, model: ModelPreset) {
  const costs = new Map<number, { cost: number; calls: number }>();
  const quote = (size: number, reading: boolean) => {
    const key = reading ? -size : size;
    let price = costs.get(key);
    if (!price) {
      const groups = requestGroups(groupImages(size ? [size] : []), reading ? undefined : snapshot.groupSize);
      const usage = reading ? snapshot.readingUsage : snapshot.usage;
      price = { cost: estimateAi(model, groups, usage, reading).cost,
        calls: Object.values(groups).reduce((sum, count) => sum + count, 0) };
      costs.set(key, price);
    }
    return price;
  };
  const steps: BudgetStep[] = [{ images: 0, cost: 0, reading: 0, calls: 0 }];
  for (const item of snapshot.batch) {
    const last = steps[steps.length - 1]!;
    const diff = quote(item.images, false);
    const samples = item.readingImages ?? 0;
    const reading = quote(samples, true);
    steps.push({
      images: last.images + item.images + samples,
      cost: last.cost + diff.cost + reading.cost,
      reading: last.reading + samples,
      calls: last.calls + diff.calls + reading.calls,
    });
  }
  return steps;
}

// A saved budget rounds down. A pointer snaps to the nearest set boundary.
export function budgetIndex(steps: BudgetStep[], value: number, nearest = false) {
  let low = 0, high = steps.length;
  while (high - low > 1) {
    const mid = Math.floor((high + low) / 2);
    if (steps[mid]!.images > value) high = mid;
    else low = mid;
  }
  if (nearest && high < steps.length && steps[high]!.images - value <= value - steps[low]!.images) return high;
  return low;
}

const describe = (count: number, images: number) => count.toLocaleString() + "세트 · 최대 " + images.toLocaleString() + "장";

export function AnalysisBudget({ steps, index, onChange, disabled }: {
  steps: BudgetStep[]; index: number; onChange: (value: number) => void; disabled: boolean;
}) {
  const [hover, setHover] = useState<number>();
  const [focus, setFocus] = useState(false);
  const total = steps[steps.length - 1]!.images;
  const value = steps[index]!.images;
  if (!total) return null;
  const point = (event: PointerEvent<HTMLInputElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    setHover(Math.max(0, Math.min(1, (event.clientX - left - 8) / Math.max(width - 16, 1))));
  };
  const position = hover ?? value / total;
  const preview = hover == null ? index : budgetIndex(steps, Math.round(position * total), true);
  return <div className="ai-range">
    <div className="ai-rail">
      <input aria-label="이번 분석 장수" type="range" min="0" max={total} step="1" value={value}
        aria-valuetext={describe(index, value) + " / 전체 " + total.toLocaleString() + "장"}
        disabled={disabled}
        onPointerMove={point} onPointerDown={point} onPointerLeave={() => setHover(undefined)}
        onPointerCancel={() => setHover(undefined)} onBlur={() => setFocus(false)}
        onFocus={event => setFocus(event.currentTarget.matches(":focus-visible"))}
        onChange={event => onChange(steps[budgetIndex(steps, event.currentTarget.valueAsNumber, true)]!.images)}
        onKeyDown={event => {
          const target = ({ ArrowRight: index + 1, ArrowUp: index + 1, ArrowLeft: index - 1, ArrowDown: index - 1,
            Home: 0, End: steps.length - 1, PageUp: index + 10, PageDown: index - 10 } as Record<string, number>)[event.key];
          if (target == null) return;
          event.preventDefault();
          setFocus(true);
          setHover(undefined);
          onChange(steps[Math.max(0, Math.min(target, steps.length - 1))]!.images);
        }} />
      {(hover != null || focus) && <span className="ai-tip" role="tooltip"
        style={{ left: "clamp(76px, " + position * 100 + "%, 100% - 76px)" }}>
        {describe(preview, steps[preview]!.images)}
      </span>}
    </div>
    <span className="ai-quantity" title={describe(index, value)}><b>{value.toLocaleString()}</b> / {total.toLocaleString()}장</span>
  </div>;
}
