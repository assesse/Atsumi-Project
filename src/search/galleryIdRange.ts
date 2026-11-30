export type GalleryIdRange = {
  min?: number;
  max?: number;
};

export type GalleryIdRangeFilter = GalleryIdRange & {
  negative: boolean;
};

export function parseGalleryIdInput(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/^#+/, "").replace(/,/g, "");
  if (!cleaned || !/^\d+$/.test(cleaned)) return undefined;
  const parsed = Number(cleaned);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function normalizeGalleryIdRange(range: GalleryIdRange): GalleryIdRange {
  const min = range.min !== undefined && Number.isSafeInteger(range.min) && range.min > 0 ? range.min : undefined;
  const max = range.max !== undefined && Number.isSafeInteger(range.max) && range.max > 0 ? range.max : undefined;
  if (min !== undefined && max !== undefined && min > max) {
    return { min: max, max: min };
  }
  return {
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
  };
}

export function parseGalleryIdRangeToken(raw: string): GalleryIdRangeFilter | null {
  const trimmed = raw.trim();
  const negative = trimmed.startsWith("-");
  const body = negative ? trimmed.slice(1) : trimmed;
  const separator = body.indexOf(":");
  if (separator < 1) return null;
  if (body.slice(0, separator).toLocaleLowerCase() !== "id") return null;
  const expr = body.slice(separator + 1).trim();
  if (!expr) return null;

  const rangeIndex = expr.indexOf("..");
  if (rangeIndex >= 0) {
    const left = expr.slice(0, rangeIndex).trim();
    const right = expr.slice(rangeIndex + 2).trim();
    if (!left && !right) return null;
    const min = left ? parseGalleryIdInput(left) : undefined;
    const max = right ? parseGalleryIdInput(right) : undefined;
    if ((left && min === undefined) || (right && max === undefined)) return null;
    const normalized = normalizeGalleryIdRange({ min, max });
    return { ...normalized, negative };
  }

  if (expr.startsWith(">=")) {
    const min = parseGalleryIdInput(expr.slice(2));
    return min === undefined ? null : { min, negative };
  }
  if (expr.startsWith("<=")) {
    const max = parseGalleryIdInput(expr.slice(2));
    return max === undefined ? null : { max, negative };
  }
  if (expr.startsWith(">")) {
    const value = parseGalleryIdInput(expr.slice(1));
    return value === undefined ? null : { min: value + 1, negative };
  }
  if (expr.startsWith("<")) {
    const value = parseGalleryIdInput(expr.slice(1));
    return value === undefined ? null : { max: Math.max(0, value - 1), negative };
  }

  const exact = parseGalleryIdInput(expr);
  return exact === undefined ? null : { min: exact, max: exact, negative };
}

export function matchesGalleryIdRangeFilter(id: number, filter: GalleryIdRangeFilter): boolean {
  const inRange = (filter.min === undefined || id >= filter.min)
    && (filter.max === undefined || id <= filter.max);
  return filter.negative ? !inRange : inRange;
}

export function extractGalleryIdFilters(query: string): {
  filters: GalleryIdRangeFilter[];
  remainingText: string;
} {
  const filters: GalleryIdRangeFilter[] = [];
  const remaining: string[] = [];
  for (const token of query.trim().split(/\s+/).filter(Boolean)) {
    const parsed = parseGalleryIdRangeToken(token);
    if (parsed) filters.push(parsed);
    else remaining.push(token);
  }
  return { filters, remainingText: remaining.join(" ") };
}

export function extractPrimaryGalleryIdRange(query: string): GalleryIdRange {
  let min: number | undefined;
  let max: number | undefined;
  for (const token of query.trim().split(/\s+/).filter(Boolean)) {
    const parsed = parseGalleryIdRangeToken(token);
    if (!parsed || parsed.negative) continue;
    if (parsed.min !== undefined) {
      min = min === undefined ? parsed.min : Math.max(min, parsed.min);
    }
    if (parsed.max !== undefined) {
      max = max === undefined ? parsed.max : Math.min(max, parsed.max);
    }
  }
  return normalizeGalleryIdRange({ min, max });
}

export function formatGalleryIdRangeToken(range: GalleryIdRange): string {
  const normalized = normalizeGalleryIdRange(range);
  if (normalized.min === undefined && normalized.max === undefined) return "";
  if (normalized.min !== undefined && normalized.max !== undefined) {
    return normalized.min === normalized.max
      ? `id:${normalized.min}`
      : `id:${normalized.min}..${normalized.max}`;
  }
  if (normalized.min !== undefined) return `id:${normalized.min}..`;
  return `id:..${normalized.max}`;
}

export function replaceGalleryIdRangeInQuery(query: string, range: GalleryIdRange): string {
  const preserved: string[] = [];
  for (const token of query.trim().split(/\s+/).filter(Boolean)) {
    const parsed = parseGalleryIdRangeToken(token);
    if (parsed && !parsed.negative) continue;
    preserved.push(token);
  }
  const nextToken = formatGalleryIdRangeToken(range);
  if (nextToken) preserved.push(nextToken);
  return preserved.join(" ");
}

export function applyGalleryIdBoundFromCard(query: string, galleryId: number, edge: "min" | "max"): string {
  const current = extractPrimaryGalleryIdRange(query);
  if (edge === "min") {
    const max = current.max !== undefined && current.max >= galleryId ? current.max : undefined;
    return replaceGalleryIdRangeInQuery(query, { min: galleryId, max });
  }
  const min = current.min !== undefined && current.min <= galleryId ? current.min : undefined;
  return replaceGalleryIdRangeInQuery(query, { min, max: galleryId });
}

export function formatCompactGalleryId(id: number): string {
  if (id >= 100_000) {
    const man = id / 10_000;
    const rounded = Number.isInteger(man) ? String(man) : man.toFixed(1).replace(/\.0$/, "");
    return `#${rounded}만`;
  }
  return `#${id}`;
}

export function formatGalleryIdRangeBadge(range: GalleryIdRange): string {
  const normalized = normalizeGalleryIdRange(range);
  if (normalized.min === undefined && normalized.max === undefined) return "";
  if (normalized.min !== undefined && normalized.max !== undefined) {
    if (normalized.min === normalized.max) return `#${normalized.min}`;
    return `${formatCompactGalleryId(normalized.min)}~${formatCompactGalleryId(normalized.max)}`;
  }
  if (normalized.min !== undefined) return `${formatCompactGalleryId(normalized.min)}~최신`;
  return `처음~${formatCompactGalleryId(normalized.max!)}`;
}

export function formatGalleryIdRangeTitle(range: GalleryIdRange): string {
  const normalized = normalizeGalleryIdRange(range);
  if (normalized.min === undefined && normalized.max === undefined) return "갤러리 번호 범위 필터";
  const minLabel = normalized.min !== undefined ? `#${normalized.min}` : "처음";
  const maxLabel = normalized.max !== undefined ? `#${normalized.max}` : "최신";
  return `갤러리 번호 범위 · ${minLabel} ~ ${maxLabel}`;
}
