import { afterEach, expect, it, vi } from "vitest";
import { mockGalleries } from "../data/mockGalleries";
import { ThumbnailClient, type ThumbnailAsset } from "./client";
import { detailPageKey, prefetchDetailPages } from "./detailPagePrefetch";
import { adjacentPreviewPages } from "../state/detailPositions";

const gallery = { ...mockGalleries[0]!, download: undefined, pages: 40 };
const clients: ThumbnailClient[] = [];
afterEach(() => { clients.splice(0).forEach(c => c.dispose()); vi.useRealTimers(); });

function setup() {
  const requests: number[] = [];
  const pending = new Map<number, (result: ThumbnailAsset) => void>();
  const promote = vi.fn();
  const client = new ThumbnailClient({ resolve: ({ key }) => {
    if (key.kind !== "source-page" && key.kind !== "artifact-page") throw Error("unexpected cover");
    requests.push(key.page);
    return new Promise<ThumbnailAsset>(resolve => pending.set(key.page, resolve));
  }, reprioritize: promote });
  clients.push(client);
  const finish = async (page: number) => {
    pending.get(page)!({kind:"missing",reason:"fixture"});
    pending.delete(page);
    await Promise.resolve();
  };
  return { requests, pending, client, finish, promote };
}

it.each([8, 9])("opens exactly one next slot per settled thumbnail in a %ip sheet", async size => {
  const f = setup();
  const pages = Array.from({length:size * 2}, (_, i) => i + 1);
  const stop = prefetchDetailPages(f.client, gallery, pages, size);
  expect(f.requests).toEqual(pages.slice(0,size));
  await f.finish(size);
  expect(f.requests.at(-1)).toBe(size + 1);
  await f.finish(size + 1);
  expect(f.requests).toHaveLength(size + 1);
  await f.finish(2);
  expect(f.requests.at(-1)).toBe(size + 2);
  for (const page of pages.slice(0,size)) if (f.pending.has(page)) await f.finish(page);
  expect(f.requests).toEqual(pages);
  const release = f.client.subscribe({key: detailPageKey(gallery,size+2), consumer:"detail", priority:"visible"}, () => {});
  expect(f.promote).toHaveBeenCalledOnce();
  expect(f.requests).toHaveLength(size * 2);
  release(); stop();
});

it("uses cached results, stops at the final partial sheet and cannot chain after disposal", async () => {
  const f = setup();
  const release = f.client.subscribe({key: detailPageKey(gallery,37), consumer:"detail", priority:"visible"}, () => {});
  await f.finish(37);
  const stop = prefetchDetailPages(f.client, gallery, [37,38,39,40], 3);
  expect(f.requests).toEqual([37,38,39,40]);
  release(); stop();
  const close = prefetchDetailPages(f.client, gallery, [1,2,3,4], 2);
  close(); await f.finish(2);
  expect(f.requests.slice(-2)).toEqual([1,2]);
});

it("limits speculative work, reuses nearby keys after a turn and uses artifact pages for saved albums", async () => {
  const f = setup();
  const local = { ...gallery, download:{state:"completed" as const,entryId:"saved",revision:1} };
  expect(detailPageKey(local,17)).toMatchObject({kind:"artifact-page",entryId:"saved",page:17});
  const stop = prefetchDetailPages(f.client, local, adjacentPreviewPages(20,21,40));
  expect(f.requests).toEqual([22,19,23,18]);
  await f.finish(23);
  expect(f.requests).toEqual([22,19,23,18,24]);
  stop();
  const close = prefetchDetailPages(f.client, local, adjacentPreviewPages(22,23,40));
  expect(f.requests.slice(5)).toEqual([21,25,20]);
  close(); await f.finish(24);
  expect(f.requests).toHaveLength(8);
});
