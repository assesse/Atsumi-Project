import type { Gallery, GalleryId } from "../core/types";
import { galleryProcessingStatus } from "./downloadStatus";

const storageKey = "atsumi.hitomi.explore.visibility.v1";

export function readExploreVisibility(): boolean {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    // Preserve hidden results when upgrading a mixed set of legacy preferences.
    return saved?.excluded !== false && saved?.duplicate !== false && saved?.completed !== false;
  } catch { return true; }
}

export function saveExploreVisibility(include: boolean): void {
  // Keep the shared preference compatible with versions that read each status.
  try {
    localStorage.setItem(storageKey, JSON.stringify({ excluded: include, duplicate: include, completed: include }));
  } catch { /* Still usable for this session. */ }
}

export function omittedExploreIds(
  includeProcessed: boolean, galleries: ReadonlyMap<GalleryId, Gallery>,
  excludedIds: ReadonlySet<GalleryId>, duplicateCounts: ReadonlyMap<GalleryId, number>,
): GalleryId[] {
  if (includeProcessed) return [];
  const omitted = new Set<GalleryId>(excludedIds);
  for (const id of duplicateCounts.keys()) omitted.add(id);
  for (const [id, gallery] of galleries) {
    if (!gallery.download) continue;
    const state = galleryProcessingStatus(gallery.download, {
      duplicateCount: duplicateCounts.get(id),
      exclusionLabel: excludedIds.has(id) ? "제외됨" : undefined,
    })?.state;
    if (state === "quarantined" || state === "excluded" || state === "duplicate" || state === "completed") {
      omitted.add(id);
    }
  }
  return Array.from(omitted).sort((a, b) => a - b);
}
