import { beforeEach, describe, expect, it, vi } from "vitest";
import { mobilePlatformFavorites as request, watchSiteFavorites } from "./mobilePlatformFavorites";
import { loadBookmarks, PIXIV_BOOKMARK_KEY, type PixivWork } from "../features/pixiv/model";
import { loadPinterestFavorites, savePinterestFavorites } from "../features/pinterest/storage";
import type { PinterestPin } from "../features/pinterest/types";

const id = "125090";
const work: PixivWork = { id, title: "test work", artist: "artist", artistId: "321",
  pageCount: 2, width: 200, height: 310, bookmarkCount: 0, tags: [], createdAt: "", type: "manga" };
const pin: PinterestPin = { id, title: "test pin", description: "", sourceUrl: `https://www.pinterest.com/pin/${id}/`,
  unsupportedVideo: false, media: [{url:"https://i.pinimg.com/one.jpg"},{url:"https://i.pinimg.com/two.jpg"}] };

beforeEach(() => localStorage.clear());
describe.each(["youtube","soop"] as const)("%s mobile channel stars", platform => {
  it("shares the PC channel favorite without affecting other media or schedules", () => {
    const id = platform==="soop" ? "streamer" : "UC1234567890123456789012";
    const other = platform==="soop" ? "youtube" : "soop";
    const video = { url:"https://www.youtube.com/watch?v=abcdefghijk",title:"VOD",savedAt:3 };
    localStorage.setItem("atsumi.youtube.favorites.v1",JSON.stringify([video]));
    const changed = vi.fn(), off = watchSiteFavorites(platform,changed);
    const set = (enabled:boolean) => request({platform,operation:"set",id,enabled,name:"채널"});
    set(true); set(true);
    expect(request({platform,operation:"list"}).items).toEqual([{channelId:id,channelName:"채널"}]);
    expect(request({platform:other,operation:"list"}).items).toEqual([]);
    set(false);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(request({platform,operation:"list"}).items).toEqual([]);
    expect(localStorage.getItem("atsumi.youtube.favorites.v1")).toContain("abcdefghijk");
    off();
  });
});
describe.each(["pixiv", "pinterest"] as const)("%s shared favorites", (platform) => {
  it("reads desktop page entries and only changes the whole work on mobile", () => {
    if(platform === "pixiv") localStorage.setItem(PIXIV_BOOKMARK_KEY, JSON.stringify([{work, page:1, savedAt:1}]));
    else expect(savePinterestFavorites([{pin, page:1}])).toBe(true);
    const changed = vi.fn(), off = watchSiteFavorites(platform, changed);
    expect(request({platform,operation:"list"}).items).toMatchObject([{id,page:1}]);
    expect(request({platform,operation:"state",id}).saved).toBe(false);
    const set = (enabled:boolean) => request({platform,id,enabled,operation:"set",work,pin});
    set(true);set(true);
    expect(platform === "pixiv" ? loadBookmarks() : loadPinterestFavorites()).toHaveLength(2);
    expect(changed).toHaveBeenCalledTimes(1);
    set(false);off();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(request({platform,operation:"list"}).items).toMatchObject([{id,page:1}]);
    expect(request({platform:platform === "pixiv"?"pinterest":"pixiv",operation:"list"}).total).toEqual(0);
  });
  it("rejects metadata for another work without overwriting the list", () => {
    expect(()=>request({platform,id:"125091",enabled:true,operation:"set",work,pin})).toThrow();
    expect(request({platform,operation:"list"}).total).toEqual(0);
  });
});
it("paginates the current desktop list and never truncates it to make room for a new star", () => {
  localStorage.setItem(PIXIV_BOOKMARK_KEY, JSON.stringify(Array.from({length:2000}, (_,i)=>({work:{...work,id:String(1000+i)},savedAt:i}))));
  const result=request({platform:"pixiv",operation:"list",offset:40});
  expect(result.total).toEqual(2000);expect(result.next).toEqual(80);
  expect(result.items?.[0]?.id).toEqual("1040");
  expect(()=>request({platform:"pixiv",operation:"set",id,enabled:true,work})).toThrow("2,000");
  expect(loadBookmarks()).toHaveLength(2000);
});
