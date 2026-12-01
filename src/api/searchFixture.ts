import rawSearchFixture from "../../src-tauri/fixtures/search_galleries.json";
import { galleryId, type Language } from "../core/types";
import { extractGalleryIdFilters, matchesGalleryIdRangeFilter } from "../search/galleryIdRange";
import { normalizeTokenValue } from "../search/searchTokens";
import type {
  GalleryDetail,
  GalleryIdBounds,
  GalleryPage,
  GallerySummary,
  NeighborhoodSearchRequest,
  NeighborhoodSearchSubmission,
  SearchRequest,
} from "./contracts";

type FixtureGallery = {
  id: number;
  title: string;
  artist: string;
  artists?: string[];
  group: string | null;
  pages: number;
  language: Language;
  tags: string[];
  series?: string[];
  characters?: string[];
  publishedRank: number;
  popularity: number;
  related: number[];
};

export type SearchFixtureResult = {
  request: SearchRequest;
  items: GallerySummary[];
};

const fixture = rawSearchFixture as FixtureGallery[];
const utf8 = new TextEncoder();
const u64Mask = 0xffff_ffff_ffff_ffffn;
const languageRank: Record<Language, number> = {
  korean: 0,
  japanese: 1,
  chinese: 2,
  english: 3,
};

const compareRustStrings = (left: string, right: string): number => {
  const leftBytes = utf8.encode(left);
  const rightBytes = utf8.encode(right);
  const length = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < length; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference) return difference;
  }
  return leftBytes.length - rightBytes.length;
};

const normalizedTags = (values: string[]): string[] =>
  [...new Set(values.map((value) => value.trim().toLowerCase()))].sort(compareRustStrings);

export function normalizeSearchRequest(request: SearchRequest): SearchRequest {
  return {
    text: request.text.trim().toLowerCase().replace(/\\_/g, "_"),
    includeTags: normalizedTags(request.includeTags),
    excludeTags: normalizedTags(request.excludeTags),
    languages: [...new Set(request.languages)].sort((left, right) => languageRank[left] - languageRank[right]),
    sort: request.sort,
    pageSize: request.pageSize,
  };
}

export function searchRequestKey(request: SearchRequest): string {
  return JSON.stringify(normalizeSearchRequest(request));
}

const fnv1a = (bytes: Uint8Array, offset: bigint): bigint => {
  let hash = offset;
  for (const byte of bytes) {
    hash = ((hash ^ BigInt(byte)) * 0x0000_0100_0000_01b3n) & u64Mask;
  }
  return hash;
};

export function searchFixtureQueryId(request: SearchRequest): string {
  const canonical = utf8.encode(searchRequestKey(request));
  const first = fnv1a(canonical, 0xcbf2_9ce4_8422_2325n).toString(16).padStart(16, "0");
  const second = fnv1a(canonical, 0x8422_2325_cbf2_9ce4n).toString(16).padStart(16, "0");
  return `fixture-${first}${second}`;
}

const normalizedFixtureTags = (gallery: FixtureGallery): string[] => normalizedTags(gallery.tags);

const searchableText = (gallery: FixtureGallery): string => {
  const artist = gallery.artist.toLowerCase();
  const values = [gallery.title.toLowerCase(), artist, `artist:${normalizeTokenValue(artist)}`];
  if (gallery.group) {
    const group = gallery.group.toLowerCase();
    values.push(group, `group:${normalizeTokenValue(group)}`);
  }
  for (const series of normalizedTags(gallery.series ?? [])) {
    values.push(series, `series:${series.replace(/\s+/g, "_")}`);
  }
  for (const character of normalizedTags(gallery.characters ?? [])) {
    values.push(character, `character:${character.replace(/\s+/g, "_")}`);
  }
  values.push(...normalizedFixtureTags(gallery));
  return values.join(" ");
};

const toSummary = (gallery: FixtureGallery): GallerySummary => ({
  id: galleryId(gallery.id),
  title: gallery.title.trim(),
  artist: gallery.artist.trim(),
  artists: [...(gallery.artists ?? [gallery.artist.trim()])],
  ...(gallery.group?.trim() ? { group: gallery.group.trim() } : {}),
  pages: gallery.pages,
  language: gallery.language,
  tags: normalizedFixtureTags(gallery),
  series: normalizedTags(gallery.series ?? []),
  characters: normalizedTags(gallery.characters ?? []),
  publishedRank: gallery.publishedRank,
  popularity: gallery.popularity,
  thumbnailKey: `fixture-gallery-${gallery.id}-cover`,
  thumbnailWidth: 512,
  thumbnailHeight: 512,
});

const stableRandomRank = (id: number): bigint => {
  let value = (BigInt(id) ^ 0x9e37_79b9_7f4a_7c15n) & u64Mask;
  value = ((value ^ (value >> 30n)) * 0xbf58_476d_1ce4_e5b9n) & u64Mask;
  value = ((value ^ (value >> 27n)) * 0x94d0_49bb_1331_11ebn) & u64Mask;
  return (value ^ (value >> 31n)) & u64Mask;
};

export function runSearchFixture(input: SearchRequest): SearchFixtureResult {
  const request = normalizeSearchRequest(input);
  const included = new Set(request.includeTags);
  const excluded = new Set(request.excludeTags);
  const { filters: idFilters, remainingText } = extractGalleryIdFilters(request.text);

  const galleries = fixture.filter((gallery) => {
    if (request.languages.length && !request.languages.includes(gallery.language)) return false;
    const tags = new Set(normalizedFixtureTags(gallery));
    if ([...included].some((tag) => !tags.has(tag))) return false;
    if ([...excluded].some((tag) => tags.has(tag))) return false;
    if (idFilters.length && !idFilters.every((filter) => matchesGalleryIdRangeFilter(gallery.id, filter))) {
      return false;
    }
    return !remainingText || searchableText(gallery).includes(remainingText);
  });

  if (request.sort === "recent") {
    galleries.sort((left, right) => right.publishedRank - left.publishedRank || right.id - left.id);
  } else if (request.sort.startsWith("popular")) {
    galleries.sort((left, right) => right.popularity - left.popularity || right.id - left.id);
  } else {
    galleries.sort((left, right) => {
      const leftRank = stableRandomRank(left.id);
      const rightRank = stableRandomRank(right.id);
      return leftRank < rightRank ? -1 : leftRank > rightRank ? 1 : 0;
    });
  }

  return { request, items: galleries.map(toSummary) };
}

export function searchFixtureIdBounds(languages: readonly Language[]): GalleryIdBounds | null {
  let minId: number | undefined;
  let maxId: number | undefined;
  for (const gallery of fixture) {
    if (languages.length && !languages.includes(gallery.language)) continue;
    minId = minId === undefined ? gallery.id : Math.min(minId, gallery.id);
    maxId = maxId === undefined ? gallery.id : Math.max(maxId, gallery.id);
  }
  return minId !== undefined && maxId !== undefined ? { minId, maxId } : null;
}

export type NeighborhoodFixtureResult = {
  anchorId: GallerySummary["id"];
  items: GallerySummary[];
  pageSize: number;
  pageLeadOffset?: number;
  anchorPage: number;
};

export function runNeighborhoodFixture(
  request: NeighborhoodSearchRequest,
  omittedIds?: readonly GallerySummary["id"][],
): NeighborhoodFixtureResult {
  const pageSize = Math.max(1, request.pageSize);
  const hidden = omittedIds?.length ? new Set(omittedIds) : null;
  const matching = fixture
    .filter((gallery) => (request.scope === "all_languages"
      || !request.languages.length
      || request.languages.includes(gallery.language))
      && (gallery.id === Number(request.anchorId) || !hidden?.has(galleryId(gallery.id))))
    .sort((left, right) => right.id - left.id);
  const anchorGallery = fixture.find((gallery) => gallery.id === Number(request.anchorId));
  let items = matching.map(toSummary);
  let anchorIndex = items.findIndex((item) => item.id === request.anchorId);
  if (anchorIndex < 0 && anchorGallery) {
    const summary = toSummary(anchorGallery);
    const insertAt = items.findIndex((item) => item.id < request.anchorId);
    anchorIndex = insertAt < 0 ? items.length : insertAt;
    items = [...items.slice(0, anchorIndex), summary, ...items.slice(anchorIndex)];
  }
  const half = Math.floor((pageSize - 1) / 2);
  let anchorPage = 1;
  let pageLeadOffset: number | undefined;
  if (anchorIndex > half) {
    const anchorPageStart = anchorIndex - half;
    const fullBefore = Math.floor(anchorPageStart / pageSize);
    const leadRem = anchorPageStart % pageSize;
    if (leadRem === 0) anchorPage = fullBefore + 1;
    else {
      anchorPage = fullBefore + 2;
      pageLeadOffset = leadRem;
    }
  }
  return { anchorId: request.anchorId, items, pageSize, pageLeadOffset, anchorPage };
}

export function neighborhoodFixturePage(
  result: NeighborhoodFixtureResult,
  page: number,
  omittedIds?: readonly GallerySummary["id"][],
  pageSizeOverride?: number,
): GalleryPage {
  const pageSize = Math.max(1, pageSizeOverride ?? result.pageSize);
  const hidden = omittedIds?.length ? new Set(omittedIds) : null;
  const items = hidden
    ? result.items.filter((item) => item.id === result.anchorId || !hidden.has(item.id))
    : result.items;
  const total = items.length;
  if (total === 0) return { page, totalPages: 0, items: [] };
  const lead = result.pageLeadOffset && result.pageLeadOffset > 0 && result.pageLeadOffset < total
    ? result.pageLeadOffset
    : undefined;
  if (lead !== undefined) {
    const totalPages = 1 + Math.ceil((total - lead) / pageSize);
    if (page <= 1) return { page, totalPages, items: items.slice(0, lead) };
    const start = lead + (page - 2) * pageSize;
    return { page, totalPages, items: items.slice(start, start + pageSize) };
  }
  const totalPages = Math.ceil(total / pageSize);
  const start = (page - 1) * pageSize;
  return { page, totalPages, items: items.slice(start, start + pageSize) };
}

export function searchFixturePage(
  result: SearchFixtureResult,
  page: number,
  omittedIds?: readonly GallerySummary["id"][],
  pageSizeOverride?: number,
): GalleryPage {
  const hidden = omittedIds?.length ? new Set(omittedIds) : null;
  const items = hidden ? result.items.filter(item => !hidden.has(item.id)) : result.items;
  const pageSize = pageSizeOverride && Number.isInteger(pageSizeOverride) && pageSizeOverride >= 1
    ? pageSizeOverride
    : result.request.pageSize;
  const totalPages = items.length === 0
    ? 0
    : Math.ceil(items.length / pageSize);
  const offset = Math.max(0, page - 1) * pageSize;
  return {
    page,
    totalPages,
    items: items.slice(offset, offset + pageSize),
  };
}

export function gallerySummaryFixture(id: GallerySummary["id"]): GallerySummary | undefined {
  const gallery = fixture.find(item => item.id === id);
  return gallery && toSummary(gallery);
}

export function galleryDetailFixture(galleryIdValue: GallerySummary["id"]): GalleryDetail | undefined {
  const gallery = fixture.find((item) => item.id === galleryIdValue);
  if (!gallery) return undefined;
  const related = gallery.related
    .map((id) => fixture.find((item) => item.id === id))
    .filter((item): item is FixtureGallery => item !== undefined)
    .map(toSummary);
  return {
    ...toSummary(gallery),
    tags: normalizedFixtureTags(gallery),
    related,
    pageDimensions: Array.from({ length: gallery.pages }, (_, index) => ({
      sourcePage: index + 1,
      width: 512,
      height: 512,
    })),
  };
}

export function searchRequestValidationError(request: SearchRequest): { field: string; reason: string } | null {
  if (utf8.encode(request.text.trim().toLowerCase()).length > 500) {
    return { field: "text", reason: "must be at most 500 bytes" };
  }
  if (!Number.isInteger(request.pageSize) || request.pageSize < 1 || request.pageSize > 200) {
    return { field: "pageSize", reason: "must be between 1 and 200" };
  }
  for (const [field, tags] of [
    ["includeTags", request.includeTags],
    ["excludeTags", request.excludeTags],
  ] as const) {
    if (tags.length > 100) return { field, reason: "must contain at most 100 tags" };
    for (const tag of tags) {
      const normalized = tag.trim().toLowerCase();
      if (!normalized) return { field, reason: "must not contain empty tags" };
      if (utf8.encode(normalized).length > 200) {
        return { field, reason: "each tag must be at most 200 bytes" };
      }
    }
  }
  return null;
}
