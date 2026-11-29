export type SourceSiteRole = "store" | "viewer" | "reference" | "social" | "other";

export type SourceSiteInfo = {
  role: SourceSiteRole;
  roleLabel: string;
  siteName: string;
  inApp: boolean;
  isX: boolean;
  unresolvedRedirect: boolean;
};

export type SiteVisual = {
  displayName: string;
  iconText: string;
  iconBg: string;
  iconFg: string;
};

const STORES: readonly [string, string][] = [
  ["ci-en.dlsite.com", "Ci-en"],
  ["ci-en.net", "Ci-en"],
  ["dlsite.com", "DLsite"],
  ["dmm.co.jp", "FANZA / DMM"],
  ["dmm.com", "DMM"],
  ["fanza.com", "FANZA"],
  ["booth.pm", "BOOTH"],
  ["melonbooks.co.jp", "Melonbooks"],
  ["toranoana.jp", "Toranoana"],
  ["getchu.com", "Getchu"],
  ["digiket.com", "DiGiket"],
  ["gyutto.com", "Gyutto"],
  ["komiflo.com", "Komiflo"],
  ["fakku.net", "FAKKU"],
  ["jlist.com", "J-List"],
  ["jastusa.com", "JAST"],
  ["denpasoft.com", "Denpasoft"],
  ["mangagamer.com", "MangaGamer"],
  ["kaguragames.com", "Kagura Games"],
  ["fanbox.cc", "PIXIV FANBOX"],
  ["fantia.jp", "Fantia"],
  ["patreon.com", "Patreon"],
  ["subscribestar.adult", "SubscribeStar"],
  ["subscribestar.com", "SubscribeStar"],
  ["gumroad.com", "Gumroad"],
  ["skeb.jp", "Skeb"],
  ["ko-fi.com", "Ko-fi"],
  ["buymeacoffee.com", "Buy Me a Coffee"],
  ["boosty.to", "Boosty"],
  ["enty.jp", "Enty"],
  ["unifans.io", "UniFans"],
  ["afdian.com", "Afdian"],
  ["afdian.net", "Afdian"],
  ["postype.com", "포스타입"],
  ["crepe.cm", "크레페"],
  ["vgen.co", "VGen"],
  ["bookwalker.jp", "BOOK☆WALKER"],
  ["cmoa.jp", "Comic Seymour"],
  ["renta.papy.co.jp", "Renta!"],
  ["ebookjapan.yahoo.co.jp", "ebookjapan"],
  ["mechacomic.jp", "Mecha Comic"],
  ["piccoma.com", "Piccoma"],
  ["comic-walker.com", "ComicWalker"],
  ["shonenjumpplus.com", "Jump+"],
  ["pocket.shonenmagazine.com", "Magapoke"],
  ["sunday-webry.com", "Sunday Webry"],
  ["tonarinoyj.jp", "Tonari no Young Jump"],
  ["store.steampowered.com", "Steam"],
  ["itch.io", "itch.io"],
  ["amazon.co.jp", "Amazon JP"],
  ["amazon.com", "Amazon"],
  ["amzn.to", "Amazon"],
  ["amzn.asia", "Amazon"],
  ["animate-onlineshop.jp", "Animate"],
  ["suruga-ya.jp", "Suruga-ya"],
  ["mandarake.co.jp", "Mandarake"],
  ["amiami.com", "AmiAmi"],
  ["amiami.jp", "AmiAmi"],
  ["goodsmile.info", "Good Smile"],
  ["goodsmile.com", "Good Smile"],
  ["gamers.co.jp", "Gamers"],
  ["books.rakuten.co.jp", "Rakuten Books"],
  ["rakuten.co.jp", "Rakuten"],
  ["ridibooks.com", "리디북스"],
  ["bomtoon.com", "봄툰"],
  ["lezhin.com", "레진코믹스"],
  ["mrblue.com", "미스터블루"],
  ["series.naver.com", "네이버 시리즈"],
  ["comic.naver.com", "네이버 웹툰"],
  ["page.kakao.com", "카카오페이지"],
  ["webtoon.kakao.com", "카카오웹툰"],
  ["toptoon.com", "탑툰"],
  ["toomics.com", "투믹스"],
  ["aladin.co.kr", "알라딘"],
  ["yes24.com", "예스24"],
  ["kyobobook.co.kr", "교보문고"],
  ["munpia.com", "문피아"],
  ["novelpia.com", "노벨피아"],
];

const VIEWERS: readonly [string, string][] = [
  ["pixiv.net", "Pixiv"],
  ["pixiv.me", "Pixiv"],
  ["hitomi.la", "Hitomi"],
  ["danbooru.donmai.us", "Danbooru"],
  ["safebooru.donmai.us", "Danbooru"],
  ["danbooru.me", "Danbooru"],
  ["aibooru.online", "AIBooru"],
  ["gelbooru.com", "Gelbooru"],
  ["gelbooru.org", "Gelbooru"],
  ["rule34.xxx", "Rule34"],
  ["rule34.paheal.net", "Rule34"],
  ["rule34.us", "Rule34"],
  ["rule34.xyz", "Rule34"],
  ["rule34.world", "Rule34"],
  ["rule34video.com", "Rule34Video"],
  ["r34.app", "Rule34"],
  ["yande.re", "yande.re"],
  ["konachan.com", "Konachan"],
  ["konachan.net", "Konachan"],
  ["sankakucomplex.com", "Sankaku"],
  ["safebooru.org", "Safebooru"],
  ["realbooru.com", "Realbooru"],
  ["xbooru.com", "XBooru"],
  ["tbib.org", "TBIB"],
  ["hypnohub.net", "HypnoHub"],
  ["derpibooru.org", "Derpibooru"],
  ["e621.net", "e621"],
  ["e926.net", "e926"],
  ["zerochan.net", "Zerochan"],
  ["e-shuushuu.net", "E-Shuushuu"],
  ["anime-pictures.net", "Anime-Pictures"],
  ["minitokyo.net", "MiniTokyo"],
  ["hentaiera.com", "HentaiEra"],
  ["hentaipaw.com", "HentaiPaw"],
  ["e-hentai.org", "E-Hentai"],
  ["exhentai.org", "ExHentai"],
  ["nhentai.net", "nHentai"],
  ["nhentai.to", "nHentai"],
  ["nhentai.xxx", "nHentai"],
  ["nhentai.website", "nHentai"],
  ["imhentai.xxx", "IMHentai"],
  ["hentaifox.com", "HentaiFox"],
  ["hentairox.com", "HentaiRox"],
  ["hentai2read.com", "Hentai2Read"],
  ["hentainexus.com", "HentaiNexus"],
  ["hentaizap.com", "HentaiZap"],
  ["hentaienvy.com", "HentaiEnvy"],
  ["hentai.name", "Hentai.name"],
  ["simply-hentai.com", "Simply Hentai"],
  ["tsumino.com", "Tsumino"],
  ["pururin.to", "Pururin"],
  ["pururin.me", "Pururin"],
  ["asmhentai.com", "ASMHentai"],
  ["3hentai.net", "3Hentai"],
  ["9hentai.to", "9Hentai"],
  ["9hentai.com", "9Hentai"],
  ["doujins.com", "Doujins"],
  ["hdoujin.org", "HDoujin"],
  ["koushoku.org", "Koushoku"],
  ["luscious.net", "Luscious"],
  ["multporn.net", "Multporn"],
  ["allporncomic.com", "AllPornComic"],
  ["8muses.com", "8muses"],
  ["anchira.to", "Anchira"],
  ["koharu.to", "Koharu"],
  ["schale.network", "Schale"],
  ["niyaniya.moe", "Niyaniya"],
  ["kemono.su", "Kemono"],
  ["kemono.cr", "Kemono"],
  ["kemono.party", "Kemono"],
  ["coomer.su", "Coomer"],
  ["coomer.st", "Coomer"],
  ["coomer.party", "Coomer"],
  ["nekohouse.su", "Nekohouse"],
  ["poipiku.com", "Poipiku"],
  ["privatter.net", "Privatter"],
  ["privatter.me", "Privatter"],
  ["mangadex.org", "MangaDex"],
  ["dynasty-scans.com", "Dynasty"],
  ["bato.to", "Bato.to"],
  ["bato.si", "Bato.to"],
  ["xbato.com", "Bato.to"],
  ["comick.io", "ComicK"],
  ["comick.cc", "ComicK"],
  ["toonily.com", "Toonily"],
  ["manga18fx.com", "Manga18fx"],
  ["manhwa18.com", "Manhwa18"],
  ["webtoons.com", "WEBTOON"],
  ["cubari.moe", "Cubari"],
  ["sukebei.nyaa.si", "Nyaa"],
  ["nyaa.si", "Nyaa"],
  ["youtube.com", "YouTube"],
  ["youtu.be", "YouTube"],
  ["seiga.nicovideo.jp", "Niconico Seiga"],
  ["nicovideo.jp", "Niconico"],
  ["bilibili.com", "Bilibili"],
  ["artstation.com", "ArtStation"],
  ["deviantart.com", "DeviantArt"],
  ["newgrounds.com", "Newgrounds"],
  ["furaffinity.net", "FurAffinity"],
  ["inkbunny.net", "Inkbunny"],
  ["vimeo.com", "Vimeo"],
  ["iwara.tv", "Iwara"],
  ["hanime.tv", "hanime"],
  ["hentaihaven.xxx", "HentaiHaven"],
  ["sooplive.com", "SOOP"],
  ["sooplive.co.kr", "SOOP"],
  ["afreecatv.com", "SOOP"],
  ["chzzk.naver.com", "CHZZK"],
  ["pawoo.net", "Pawoo"],
  ["baraag.net", "Baraag"],
  ["misskey.io", "Misskey"],
  ["bsky.app", "Bluesky"],
  ["lofter.com", "LOFTER"],
];

const REFERENCES: readonly [string, string][] = [
  ["vndb.org", "VNDB"],
  ["anilist.co", "AniList"],
  ["myanimelist.net", "MyAnimeList"],
  ["bgm.tv", "Bangumi"],
  ["bangumi.tv", "Bangumi"],
  ["animenewsnetwork.com", "ANN"],
  ["namu.wiki", "나무위키"],
  ["wikipedia.org", "Wikipedia"],
  ["dic.pixiv.net", "Pixiv 백과사전"],
  ["lit.link", "lit.link"],
  ["linktr.ee", "Linktree"],
  ["potofu.me", "potofu"],
  ["profcard.info", "Profcard"],
  ["carrd.co", "Carrd"],
  ["bento.me", "Bento"],
  ["linkfly.to", "Linkfly"],
  ["bio.link", "Bio.link"],
  ["beacons.ai", "Beacons"],
  ["allmylinks.com", "AllMyLinks"],
];

const SOCIAL: readonly [string, string][] = [
  ["x.com", "X"],
  ["twitter.com", "X"],
  ["pinterest.com", "Pinterest"],
  ["pin.it", "Pinterest"],
  ["tiktok.com", "TikTok"],
  ["instagram.com", "Instagram"],
  ["facebook.com", "Facebook"],
  ["fb.com", "Facebook"],
  ["threads.net", "Threads"],
  ["reddit.com", "Reddit"],
  ["redd.it", "Reddit"],
  ["tumblr.com", "Tumblr"],
  ["weibo.com", "Weibo"],
  ["imgur.com", "Imgur"],
  ["9gag.com", "9GAG"],
  ["knowyourmeme.com", "Know Your Meme"],
];

const hostMatches = (host: string, domain: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

function patternViewerName(host: string): string | null {
  const label = host.replace(/^www\./, "").split(".")[0] ?? "";
  if (label.includes("booru")) return "Booru";
  if (label.includes("rule34") || label === "r34") return "Rule34";
  if (label.includes("hentai") || label.includes("doujin") || label.includes("hitomi")) return "갤러리 열람";
  return null;
}

function isInAppSupported(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  const nonRoot = path.length > 1;
  if (hostMatches(host, "pixiv.net")) {
    const lower = path.toLowerCase();
    return (
      lower.includes("/artworks/") ||
      lower.includes("/users/") ||
      lower.startsWith("/i/") ||
      lower.startsWith("/u/") ||
      lower.endsWith("/member_illust.php") ||
      lower.endsWith("/member.php")
    );
  }
  if (hostMatches(host, "hitomi.la")) {
    const first = path.replace(/^\//, "").split("/")[0];
    return (
      path.endsWith(".html") &&
      !!first &&
      ["galleries", "reader", "doujinshi", "manga", "cg", "gamecg", "anime", "imageset"].includes(first)
    );
  }
  if (host === "danbooru.donmai.us") {
    return path.startsWith("/posts/") || path.startsWith("/post/show/");
  }
  if (hostMatches(host, "youtube.com") || hostMatches(host, "youtu.be")) {
    return (
      nonRoot &&
      (path.startsWith("/watch") ||
        path.startsWith("/shorts/") ||
        path.startsWith("/live/") ||
        path.startsWith("/playlist") ||
        path.startsWith("/@") ||
        path.startsWith("/channel/") ||
        hostMatches(host, "youtu.be"))
    );
  }
  if (hostMatches(host, "sooplive.com") || hostMatches(host, "sooplive.co.kr") || hostMatches(host, "afreecatv.com")) {
    return nonRoot;
  }
  if (host === "chzzk.naver.com") return nonRoot;
  if (hostMatches(host, "pinterest.com")) return path.startsWith("/pin/");
  if (hostMatches(host, "x.com") || hostMatches(host, "twitter.com")) return nonRoot;
  return false;
}

export function classifySourceUrl(rawUrl: string): SourceSiteInfo {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { role: "other", roleLabel: "일반 웹", siteName: "", inApp: false, isX: false, unresolvedRedirect: false };
  }
  const host = url.hostname.toLowerCase();
  const isX = hostMatches(host, "x.com") || hostMatches(host, "twitter.com");
  const unresolvedRedirect = host === "www.google.com" && (url.pathname === "/goto" || url.pathname === "/url");
  if (unresolvedRedirect) {
    return { role: "other", roleLabel: "주소 확인 필요", siteName: "", inApp: false, isX: false, unresolvedRedirect: true };
  }
  const inApp = isInAppSupported(url);
  for (const [domain, siteName] of STORES) {
    if (hostMatches(host, domain)) {
      return { role: "store", roleLabel: "판매·후원", siteName, inApp, isX, unresolvedRedirect: false };
    }
  }
  for (const [domain, siteName] of VIEWERS) {
    if (hostMatches(host, domain)) {
      return { role: "viewer", roleLabel: "원본 열람", siteName, inApp, isX, unresolvedRedirect: false };
    }
  }
  for (const [domain, siteName] of REFERENCES) {
    if (hostMatches(host, domain)) {
      return { role: "reference", roleLabel: "작품 정보", siteName, inApp, isX, unresolvedRedirect: false };
    }
  }
  for (const [domain, siteName] of SOCIAL) {
    if (hostMatches(host, domain)) {
      return { role: "social", roleLabel: "SNS·공유", siteName, inApp, isX, unresolvedRedirect: false };
    }
  }
  const fallbackViewer = patternViewerName(host);
  if (fallbackViewer) {
    return { role: "viewer", roleLabel: "원본 열람", siteName: fallbackViewer, inApp, isX, unresolvedRedirect: false };
  }
  return { role: "other", roleLabel: "일반 웹", siteName: "", inApp, isX, unresolvedRedirect: false };
}

export function sourceRoleBadgeText(info: SourceSiteInfo): string | null {
  if (info.role === "store" || info.role === "viewer" || info.role === "reference") {
    return info.siteName ? `${info.roleLabel} · ${info.siteName}` : info.roleLabel;
  }
  return null;
}

const BRAND_ICONS: Readonly<Record<string, readonly [string, string, string]>> = {
  Pixiv: ["P", "#0096fa", "#ffffff"],
  Hitomi: ["H", "#e04f70", "#ffffff"],
  Danbooru: ["D", "#2b7de9", "#ffffff"],
  Gelbooru: ["G", "#006ffa", "#ffffff"],
  Rule34: ["34", "#5bb86b", "#091a0c"],
  Rule34Video: ["34", "#5bb86b", "#091a0c"],
  HentaiPaw: ["HP", "#e86a4a", "#ffffff"],
  HentaiEra: ["HE", "#7c5ce6", "#ffffff"],
  "E-Hentai": ["EH", "#8d5fd3", "#ffffff"],
  ExHentai: ["EX", "#6c4aa3", "#ffffff"],
  nHentai: ["nH", "#ed2553", "#ffffff"],
  IMHentai: ["IM", "#d94862", "#ffffff"],
  HentaiFox: ["HF", "#d96b38", "#ffffff"],
  HentaiNexus: ["HN", "#b84d7a", "#ffffff"],
  Kemono: ["K", "#e5883b", "#140b03"],
  Coomer: ["C", "#d97b3e", "#140b03"],
  "yande.re": ["Y", "#d96b88", "#ffffff"],
  Konachan: ["K", "#6d83d9", "#ffffff"],
  Sankaku: ["S", "#ff7a33", "#ffffff"],
  Safebooru: ["SB", "#4ea3d1", "#ffffff"],
  e621: ["e6", "#1e4f8a", "#ffffff"],
  MangaDex: ["MD", "#ff6740", "#ffffff"],
  YouTube: ["YT", "#e62117", "#ffffff"],
  DLsite: ["DL", "#f0a92b", "#1a1102"],
  "FANZA / DMM": ["FZ", "#e63946", "#ffffff"],
  FANZA: ["FZ", "#e63946", "#ffffff"],
  DMM: ["DM", "#e63946", "#ffffff"],
  BOOTH: ["B", "#fc4d50", "#ffffff"],
  "PIXIV FANBOX": ["FB", "#f6c93b", "#1b1402"],
  Fantia: ["Ft", "#43b581", "#081b12"],
  "Ci-en": ["Ci", "#f59e0b", "#1a1002"],
  Patreon: ["Pt", "#ff5b47", "#ffffff"],
  Melonbooks: ["M", "#45b864", "#071a0c"],
  Toranoana: ["T", "#e5b93c", "#1a1402"],
  리디북스: ["R", "#1f8ce6", "#ffffff"],
  봄툰: ["봄", "#ff5b7f", "#ffffff"],
  레진코믹스: ["L", "#ed1c24", "#ffffff"],
  포스타입: ["P", "#3478ff", "#ffffff"],
  VNDB: ["VN", "#4d6fa9", "#ffffff"],
  AniList: ["AL", "#02a9ff", "#ffffff"],
  나무위키: ["나", "#00a495", "#ffffff"],
  Pinterest: ["P", "#bd2833", "#ffffff"],
  Reddit: ["r/", "#ff5414", "#ffffff"],
  X: ["X", "#262b30", "#9aa5b1"],
};

const FALLBACK_PALETTE: readonly (readonly [string, string])[] = [
  ["#29475c", "#cfeaff"],
  ["#3c345c", "#ddd6ff"],
  ["#264d3e", "#c9f5e1"],
  ["#544024", "#fae0b0"],
  ["#4d2e3d", "#ffd2e6"],
  ["#2f3e4d", "#d3e2f0"],
];

export function siteVisual(rawUrl: string, info: SourceSiteInfo): SiteVisual {
  if (info.unresolvedRedirect) {
    return { displayName: "google.com", iconText: "?", iconBg: "#252b31", iconFg: "#8b98a5" };
  }
  let cleanHost = "";
  try {
    cleanHost = new URL(rawUrl).hostname.toLowerCase().replace(/^(?:www|m|mobile)\./, "");
  } catch {
    cleanHost = "";
  }
  const displayName =
    info.siteName && info.siteName !== "갤러리 열람"
      ? info.siteName
      : cleanHost || info.siteName || "웹 페이지";
  const brand = BRAND_ICONS[info.siteName];
  if (brand) {
    return { displayName, iconText: brand[0], iconBg: brand[1], iconFg: brand[2] };
  }
  const seed = cleanHost || displayName;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const [iconBg, iconFg] = FALLBACK_PALETTE[hash % FALLBACK_PALETTE.length]!;
  const initial = (displayName.replace(/^[^A-Za-z0-9가-힣]+/, "")[0] ?? "W").toUpperCase();
  return { displayName, iconText: initial, iconBg, iconFg };
}
