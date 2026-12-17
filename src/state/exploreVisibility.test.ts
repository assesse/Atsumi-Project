import { afterEach, expect, it } from "vitest";
import { mockGalleries } from "../data/mockGalleries";
import type { Gallery } from "../core/types";
import { omittedExploreIds, readExploreVisibility, saveExploreVisibility } from "./exploreVisibility";

afterEach(() => localStorage.clear());

it("uses the displayed status when a downloaded album is also excluded or awaiting duplicate review", () => {
  const rows: Gallery[] = mockGalleries.slice(0, 5).map(g => ({...g, download: { entryId: String(g.id), state: "completed", revision: 1 }}));
  const [excluded, candidate, complete, quarantined, fresh] = rows as [Gallery, Gallery, Gallery, Gallery, Gallery];
  quarantined.download = {...quarantined.download!, state: "quarantined"};
  fresh.download = undefined;
  const albums = new Map(rows.map(g => [g.id, g]));
  const excludedIds = new Set([excluded.id]);
  const duplicates = new Map([excluded, candidate, quarantined].map(g => [g.id, 1]));
  const options = readExploreVisibility();
  expect(omittedExploreIds(options, albums, excludedIds, duplicates)).toEqual([]);
  saveExploreVisibility(false);
  expect(readExploreVisibility()).toBe(false);
  expect(omittedExploreIds(readExploreVisibility(), albums, excludedIds, duplicates))
    .toEqual([excluded.id, candidate.id, complete.id, quarantined.id].sort((a,b)=>a-b));
  saveExploreVisibility(true);
  expect(readExploreVisibility()).toBe(true);
});

it("migrates mixed filters without exposing hidden albums", () => {
  const key = "atsumi.hitomi.explore.visibility.v1";
  localStorage.setItem(key, JSON.stringify({ completed: true, excluded: false, duplicate: true }));
  expect(readExploreVisibility()).toBe(false);
  saveExploreVisibility(true);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ completed: true, excluded: true, duplicate: true });
});
