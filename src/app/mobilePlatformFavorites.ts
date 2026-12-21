import { artworkId, loadBookmarks, PIXIV_BOOKMARK_KEY, type PixivWork } from "../features/pixiv/model";
import { loadPinterestFavorites, savePinterestFavorites } from "../features/pinterest/storage";
import { normalizePinterestInput, type PinterestPin } from "../features/pinterest/types";

import { readSoopFavorites, writeSoopFavorites, SOOP_FAVORITES_LIMIT } from "../features/soop/soopFavorites";
import { normalizeSoopChannel } from "../features/soop/soopLinks";
import { readYouTubeFavorites, saveYouTubeFavorites, type YouTubeFavorite } from "../features/youtube/model";

type Site = "pixiv" | "pinterest";
type VideoSite = "youtube" | "soop";
type ChannelRequest = { platform: VideoSite; operation: "list" | "alias" | "set"; id?: string; canonical?: string; name?: string; enabled?: boolean };
const youtubeAliases = new Map<string, string>();
const canonicalId = /^UC[\w-]{22}$/;
export function rememberVideoIdentity(id: string, canonical: string) {
  if (id.length > 160 || !canonicalId.test(canonical)) return;
  if (youtubeAliases.size >= 150) youtubeAliases.clear();
  youtubeAliases.set(id, canonical);
}
const ytChannelId = ({ id }: YouTubeFavorite) => id.startsWith("channel/") ? id.slice(8) : youtubeAliases.get(id) ?? id;
function videoStars({platform,operation,id,canonical,name,enabled}:ChannelRequest) {
  const saved = platform === "youtube" ? readYouTubeFavorites(localStorage) : [];
  const soop = platform === "soop" ? readSoopFavorites() : [];
  if (operation === "alias" && platform === "youtube" && id && canonical && saved.some(item => item.kind === "channel" && item.id === id)) {
    rememberVideoIdentity(id, canonical);
    return { saved: true };
  }
  const items = platform === "soop" ? soop.map(c=>({ channelId:c.channelId, channelName:c.name }))
    : saved.filter(item=>item.kind==="channel").map(item=>({channelId:ytChannelId(item),channelName:item.author||item.title}));
  if (operation === "list") return {items};
  if (operation !== "set" || !id || typeof enabled !== "boolean") throw new Error("채널 요청을 확인해 주세요.");
  if (items.some(row=>row.channelId===id)===enabled) return {saved:enabled};
  const label = name?.trim().slice(0,120) || id;
  if (platform === "soop") {
    if (normalizeSoopChannel(id)!==id) throw new Error("SOOP 채널을 확인해 주세요.");
    if (enabled && soop.length>=SOOP_FAVORITES_LIMIT) throw new Error("즐겨찾기는 100개까지 저장할 수 있습니다.");
    const next = enabled ? [...soop,{channelId:id,name:label}] : soop.filter(c=>c.channelId!==id);
    if (!writeSoopFavorites(next)) throw new Error("PC 즐겨찾기를 저장하지 못했습니다.");
  } else {
    if (enabled && !canonicalId.test(id)) throw new Error("YouTube 채널을 확인해 주세요.");
    if (enabled && saved.length>=100) throw new Error("즐겨찾기는 100개까지 저장할 수 있습니다.");
    const next = saved.filter(item=>item.kind!=="channel"||ytChannelId(item)!==id);
    if (enabled) next.unshift({kind:"channel",id:"channel/"+id,url:"https://www.youtube.com/channel/"+id,title:label,author:"",savedAt:Date.now()});
    saveYouTubeFavorites(localStorage,next);
  }
  window.dispatchEvent(new Event("atsumi-mobile-favorites-"+platform));
  return {saved:enabled};
}
export type FavoriteRequest = {
  platform: Site; operation: "list" | "state" | "set"; offset?: number;
  id?: string; enabled?: boolean; work?: PixivWork; pin?: PinterestPin;
};

export function watchSiteFavorites(platform: Site | VideoSite, update: () => void) {
  const name = `atsumi-mobile-favorites-${platform}`;
  window.addEventListener(name, update);
  return () => window.removeEventListener(name, update);
}

// All reads and the final synchronous edit use the same live store as the desktop workspace.
export function mobilePlatformFavorites(request: FavoriteRequest): ReturnType<typeof artworkStars>;
export function mobilePlatformFavorites(request: ChannelRequest): ReturnType<typeof videoStars>;
export function mobilePlatformFavorites(request: FavoriteRequest | ChannelRequest) {
  if (request.platform === "youtube" || request.platform === "soop") return videoStars(request);
  return artworkStars(request as FavoriteRequest);
}
function artworkStars(request: FavoriteRequest) {
  const { platform, operation, id, enabled } = request;
  if (platform !== "pixiv" && platform !== "pinterest") throw new Error("플랫폼을 확인해 주세요.");
  const works = platform === "pixiv" ? loadBookmarks() : [];
  const pins = platform === "pinterest" ? loadPinterestFavorites() : [];
  const rows = platform === "pixiv"
    ? works.map(({ work, page }) => ({ id: work.id, title: work.title.slice(0, 300), page: page ?? null }))
    : pins.map(({ pin, page }) => ({ id: pin.id, title: pin.title.slice(0, 300), page }));
  if (operation === "list") {
    const offset = request.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0 || offset > 2000) throw new Error("목록 위치를 확인해 주세요.");
    return { items: rows.slice(offset, offset + 40), total: rows.length, next: offset + 40 < rows.length ? offset + 40 : null };
  }
  if (!id || (platform === "pixiv" ? artworkId(id) : normalizePinterestInput(id)) !== id) throw new Error("작품 번호를 확인해 주세요.");
  const saved = rows.some(row => row.id === id && row.page === null);
  if (operation === "state") return { saved };
  if (operation !== "set" || typeof enabled !== "boolean") throw new Error("즐겨찾기 요청을 확인해 주세요.");
  if (saved === enabled) return { saved };
  if (enabled && rows.length >= 2000) throw new Error("즐겨찾기는 최대 2,000개까지 저장할 수 있습니다.");
  if (platform === "pixiv") {
    const next = works.filter(row => row.work.id !== id || row.page !== undefined);
    if (enabled) {
      if (request.work?.id !== id || typeof request.work.artist !== "string" || typeof request.work.title !== "string") throw new Error("작품 정보를 확인하지 못했습니다.");
      next.unshift({ work: request.work, savedAt: Date.now() });
    }
    localStorage.setItem(PIXIV_BOOKMARK_KEY, JSON.stringify(next));
  } else {
    const next = pins.filter(row => row.pin.id !== id || row.page !== null);
    if (enabled) {
      if (request.pin?.id !== id) throw new Error("핀 정보를 확인하지 못했습니다.");
      next.unshift({ pin: request.pin, page: null });
    }
    if (!savePinterestFavorites(next)) throw new Error("PC 즐겨찾기를 저장하지 못했습니다.");
  }
  window.dispatchEvent(new Event(`atsumi-mobile-favorites-${platform}`));
  return { saved: enabled };
}

declare global {
  interface Window { __atsumiMobileFavorites?: typeof mobilePlatformFavorites }
}

