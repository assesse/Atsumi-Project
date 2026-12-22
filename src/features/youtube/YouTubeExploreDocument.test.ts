// @ts-expect-error Node-only VM for isolated player-script tests, like YouTubeOriginalVodPage.test.ts.
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import koreanAds from "../../../src-tauri/src/explore_ads.js?raw";
import ads from "../../../src-tauri/src/youtube/ad_filter.js?raw";
import menu from "../../../src-tauri/src/youtube/explore_menu.js?raw";
import sample from "../../../src-tauri/src/youtube/explore_sample.js?raw";

const id = "abcdefghijk";
const url = "https://www.youtube.com/watch?v=" + id;
function fixture({ page = url, ad = false, overlay = true, duration = 30, length = "210" } = {}) {
  const media = { currentTime: 3, currentSrc: "blob:ad", readyState: 2, duration, ended: false, seeking: false };
  const data: Record<string, unknown> = { videoId: id, isLiveContent: true, lengthSeconds: length };
  const live: Record<string, unknown> = {};
  const response = { videoDetails: data, microformat: { playerMicroformatRenderer: { liveBroadcastDetails: live } }, playabilityStatus: {status:"OK"} };
  const player = {
    classList: { contains: () => ad }, isConnected: true, matches: () => ad,
    querySelectorAll: () => [], querySelector: (selector:string) => selector.startsWith("video") ? media : (overlay ? {} : null),
    getVideoData: () => ({video_id:id}), getPlayerResponse: () => response, getPlayerState: () => 1,
  };
  const window: Record<string, unknown> = {};
  window.top = window;
  const document = { title:"test - YouTube", hidden:false, getElementById: () => player,
    createElement: () => ({}), documentElement:{append:vi.fn()}, addEventListener:vi.fn() };
  const context = {document, window, location:new URL(page), URL, clearTimeout:vi.fn(), setTimeout:vi.fn(),
    MutationObserver: class { observe(){} disconnect(){} } };
  return { data, live, media, response, window, read: () => runInNewContext(sample, context),
    install: () => runInNewContext(ads, context), decode: (value:unknown) => runInNewContext("JSON.parse(" + JSON.stringify(JSON.stringify(value)) + ")",context) };
}

describe("YouTube Explore player documents", () => {
  it("reads the official home login flag only when it is an explicit boolean", () => {
    const f = fixture({ page: "https://www.youtube.com/" });
    for (const value of [true, false, undefined, "false"]) {
      f.window.ytcfg = { get: (key: string) => key === "LOGGED_IN" ? value : undefined };
      expect(f.read().authenticated).toBe(typeof value === "boolean" ? value : undefined);
    }
  });
  it("restores the submitted search title even when a live player remains in the page", () => {
    const f = fixture({ page: "https://www.youtube.com/results?search_query=lofi+girl" });
    f.data.isLive = true;
    expect(f.read()).toEqual({ title: "lofi girl", live: null });
  });
  it("requires a positive live signal and the exact original video", () => {
    const f = fixture();
    expect(f.read().live).toBeNull();
    f.data.isLive=true;
    expect(f.read().live.id).toBe(id);
    f.data.videoId="zyxwvutsrqp";
    expect(f.read().live).toBeNull();
  });
  it("does not forward replays, future broadcasts, offline players or ads", () => {
    const f=fixture();
    f.live.isLiveNow=true;
    expect(f.read().live.id).toBe(id);
    f.data.isUpcoming=true;
    expect(f.read().live).toBeNull();
    f.data.isUpcoming=false; f.live.endTimestamp="2026-12-01";
    expect(f.read().live).toBeNull();
    delete f.live.endTimestamp; f.response.playabilityStatus.status="LIVE_STREAM_OFFLINE";
    expect(f.read().live).toBeNull();
    const ad = fixture({ad:true}); ad.data.isLive=true;
    expect(ad.read().live).toBeNull();
  });
  it("prunes ad inventories in fresh and SPA documents while retaining streams and playability", () => {
    const f=fixture();
    f.install();
    const playable = { ...f.response, streamingData:{formats:[{itag:18}]} };
    const input = { ...playable, adSlots:[1],adPlacements:[2],playerAds:[3] };
    expect(f.decode({playerResponse:input})).toEqual({playerResponse:playable});
    expect(f.decode([{playerResponse:input}])).toEqual([{playerResponse:playable}]);
    expect(f.decode({adSlots:[2]})).toEqual({adSlots:[2]});
    f.window.ytInitialPlayerResponse = input;
    expect(f.window.ytInitialPlayerResponse).toEqual(playable);
  });
  it("leaves live chat and account pages untouched", () => {
    for (const page of ["https://www.youtube.com/live_chat?v=" + id,"https://accounts.google.com/"]) {
      const f=fixture({page,ad:true}); f.install();
      expect("ytInitialPlayerResponse" in f.window).toBe(false);
      expect(f.media.currentTime).toBe(3);
    }
  });
  it.each(["organic","sponsored","inactive","hidden","unrelated"])("Shorts skips only a visible sponsored reel (%s)", kind => {
    const next = {click:vi.fn(),getAttribute:()=>null,getClientRects:()=>[1]};
    const video = {pause:vi.fn(),currentSrc:"blob:short",currentTime:4};
    const reel = {getClientRects:()=>kind==="inactive" ? [] : [1],matches:()=>false,
      querySelector:(s:string)=>s==="video"?video:s.includes("ytd-ad-slot-renderer") && kind!=="organic" ? {} : null};
    const w:Record<string,unknown>={}; w.top=w;
    const doc = {hidden:kind==="hidden", addEventListener:vi.fn(), createElement:()=>({}), querySelectorAll:()=>[],
      querySelector:(s:string)=>s.includes("[is-active]") ? reel : next};
    runInNewContext(ads,{window:w,location:new URL("https://www.youtube.com/"+(kind==="unrelated"?"watch?v=aaa":"shorts/abcdefghijk")),
      document:doc,URL,clearTimeout:vi.fn(),setTimeout:vi.fn()});
    expect(next.click).toHaveBeenCalledTimes(kind==="sponsored"?1:0);
    expect(video.pause).toHaveBeenCalledTimes(kind==="sponsored"?1:0);
    expect(video.currentTime).toBe(4);
  });

  it.each(["https://chzzk.naver.com/video/123", "https://vod.sooplive.com/player/123", "https://play.sooplive.com/demo/123"])("limits ad seeking on %s to a separate ad element", page => {
    const main={currentTime:2,currentSrc:"blob:main",id:"livePlayer",readyState:2,duration:40,getClientRects:()=>[1]};
    const ad={...main,id:"da_video",currentSrc:"blob:ad"};
    const w:Record<string,unknown>={livePlayer:{getMainMedia:()=>ad,getLiveMainMedia:()=>main,externalInterface:{getAdInfo:()=>({isAdViewing:true})}}};w.top=w;
    const doc={addEventListener:vi.fn(),createElement:()=>({}),querySelector:()=>null,querySelectorAll:()=>[main,ad].map(video=>({
      matches:()=>false, getClientRects:()=>[1], querySelector:(s:string)=>s==="video"?video:null}))};
    runInNewContext(koreanAds,{window:w,location:new URL(page),document:doc,URLSearchParams,
      MutationObserver:class{observe(){}},setTimeout:(check:()=>void)=>check()});
    expect(main.currentTime).toBe(2);
    expect(ad.currentTime).toBe(page.includes("chzzk") ? 2 : 40);
  });
  it.each(["dedicated", "program", "outside", "hidden"])("targets the CHZZK ad's own playing event (%s)", kind => {
    const on = new Map<string, ((event: { target: unknown }) => void)[]>();
    class ReplayMedia {
      position = 1;
      get currentTime() { return this.position; }
      set currentTime(value: number) { this.position = value; }
    }
    const media = Object.assign(new ReplayMedia(), {
      currentSrc: "blob:clip", readyState: 4, duration: 15,
      getAttribute: (key: string) => kind !== "program" && key === "data-role" ? "videoEl" : null,
      closest: (selector: string) => kind !== "outside" && selector.includes("adVideoContainerEl") ? {} : null,
    });
    // The ad element ignores assignments to its own currentTime property.
    Object.defineProperty(media, "currentTime", { get: () => media.position, set: () => {} });
    const w: Record<string, unknown> = {};
    w.top = w;
    const doc = {
      hidden: kind === "hidden", createElement: () => ({}),
      addEventListener: (name: string, callback: (e: { target: unknown }) => void) =>
        on.set(name, [...(on.get(name) ?? []), callback]),
    };
    runInNewContext(koreanAds, { window: w, location: new URL("https://chzzk.naver.com/video/123"), document: doc,
      URLSearchParams, HTMLMediaElement: ReplayMedia, MutationObserver: class { observe() {} }, setTimeout: vi.fn() });
    for (const listener of on.get("playing") ?? []) listener({ target: media });
    expect(media.currentTime).toBeCloseTo(kind === "dedicated" ? 14.93 : 1);
  });
  it.each(["ad", "program", "same", "ambiguous"])("preserves the CHZZK PZP timeline (%s)", kind => {
    const primary = { currentTime: 26346, currentSrc: "blob:program", duration: 41981, readyState: 3,
      paused: kind !== "program", getClientRects: () => [1] };
    const ad = { ...primary, currentTime: 3, currentSrc: "blob:ad", duration: 30, paused: false };
    const root = {
      matches: (s: string) => s.includes(".pzp-pc--adbreak"), getClientRects: () => [1],
      querySelector: (s: string) => s.includes("videoEl") && kind !== "same" ? ad : null,
      querySelectorAll: () => kind === "same" ? [primary] : kind === "ambiguous" ? [primary, ad, { ...ad }] : [primary, ad],
    };
    const w: Record<string, unknown> = {};
    w.top = w;
    const doc = { addEventListener: vi.fn(), createElement: () => ({}),
      querySelectorAll: (s: string) => s.includes(".pzp-pc--adbreak") ? [root] : [] };
    runInNewContext(koreanAds, { window: w, location: new URL("https://chzzk.naver.com/video/123"), document: doc,
      URLSearchParams, MutationObserver: class { observe() {} }, setTimeout: (check: () => void) => check() });
    expect(primary.currentTime).toBe(26346);
    // A short, separate video without the confirmed ad role is insufficient.
    expect(ad.currentTime).toBe(3);
  });
  it.each([true, false])("follows the active desktop Shorts player with a sibling ad overlay (sponsor = %s)", sponsor => {
    const next = { click: vi.fn(), getAttribute: () => null, getClientRects: () => [1] };
    const video = { pause: vi.fn(), paused: false, currentTime: 2 };
    function slide(top: number, ad: boolean) {
      // Both types expose adsOverlay in the page data. The actual sponsored
      // slide has is-ads-overlay on the renderer and a separate sibling slot.
      const owner = {
        data: { adsOverlay: {} },
        getClientRects: () => [1],
        matches: (s: string) => ad && s.includes("[is-ads-overlay]"),
        querySelector: (s: string) => s === "video" ? video : null,
      };
      return { closest: () => owner, getBoundingClientRect: () => ({ top, bottom: top + 600, height: 600, width: 340 }) };
    }
    const w: Record<string, unknown> = {};
    w.top = w;
    const doc = {
      hidden: false, addEventListener: vi.fn(), createElement: () => ({}),
      querySelector: (s: string) => s.includes("navigation-button-down") ? next : null,
      querySelectorAll: (s: string) => s === "#shorts-player" ? [slide(-610, true), slide(60, sponsor), slide(680, true)] : [],
    };
    runInNewContext(ads, { window: w, location: new URL("https://www.youtube.com/shorts/" + id), innerHeight: 720,
      document: doc, URL, clearTimeout: vi.fn(), setTimeout: vi.fn() });
    expect(next.click).toHaveBeenCalledTimes(sponsor ? 1 : 0);
    expect(video.pause).toHaveBeenCalledTimes(sponsor ? 1 : 0);
    expect(video.currentTime).toBe(2);
  });
  it.each([true, false])("SOOP only activates the enabled skip control (enabled = %s)", enabled => {
    const skip = { click: vi.fn(), disabled: !enabled, getClientRects: () => [1], getAttribute: () => null };
    const sponsorLink = { ...skip, click: vi.fn(), disabled: false };
    const w: Record<string, unknown> = {};
    w.top = w;
    const doc = {
      addEventListener: vi.fn(), createElement: () => ({}), querySelectorAll: () => [],
      querySelector: (selector: string) => selector === "#da_btn_skip.skip_on" ? skip : sponsorLink,
    };
    runInNewContext(koreanAds, { window: w, location: new URL("https://play.sooplive.com/demo/123"), document: doc,
      URLSearchParams, MutationObserver: class { observe() {} }, setTimeout: (check: () => void) => check() });
    expect(skip.click).toHaveBeenCalledTimes(enabled ? 1 : 0);
    expect(sponsorLink.click).not.toHaveBeenCalled();
  });
  it("only advances a distinct, finite in-stream ad with a visible ad context", () => {
    for (const options of [{ad:false},{ad:true,overlay:false},{ad:true,duration:Infinity},{ad:true,duration:210}]) {
      const f=fixture(options); f.install();
      expect(f.media.currentTime).toBe(3);
    }
    const ad=fixture({ad:true}); ad.install();
    expect(ad.media.currentTime).toBe(ad.media.duration);
  });
});

describe("YouTube Explore video menu", () => {
  function scene(body: string, page = url) {
    const doc = document.implementation.createHTMLDocument("Explore");
    doc.body.innerHTML = body;
    const handlers = new Map<string, (e: object) => void>();
    const postMessage = vi.fn();
    const selection = {isCollapsed: true};
    const window: Record<string, unknown> = { chrome: { webview: {postMessage} }, getSelection: () => selection,
      addEventListener: (name:string, handler:(e:object)=>void) => handlers.set(name,handler) };
    window.top = window;
    runInNewContext(menu, {document:doc, window, Element, URL, location:new URL(page), innerWidth:800,innerHeight:480});
    const show = (selector:string, trusted=true) => {
      const preventDefault = vi.fn();
      const shadow = vi.spyOn(Element.prototype,"attachShadow");
      try {
        handlers.get("contextmenu")?.({ target: doc.querySelector(selector), isTrusted: trusted, clientX:799, clientY:479,
          preventDefault, stopImmediatePropagation:vi.fn() });
        const root = shadow.mock.results[0]?.value as ShadowRoot | undefined;
        expect(preventDefault).toHaveBeenCalledTimes(root ? 1 : 0);
        return root;
      } finally { shadow.mockRestore(); }
    };
    return {show, postMessage, handlers, selection};
  }
  it.each(["/watch?v=abcdefghijk&list=PL123456", "/shorts/abcdefghijk", "/live/abcdefghijk",
    "https://youtu.be/abcdefghijk?t=10"])("finds a video at %s, including its inline preview", href => {
    const f = scene(`<yt-lockup-view-model><a href="${href}"><img></a><video></video></yt-lockup-view-model>`);
    expect(f.show("img",false)).toBeUndefined();
    expect(f.show("img")?.textContent).toContain("새 탭에서 열기");
    const root = f.show("video")!;
    const buttons = root.querySelectorAll("button");
    expect(Array.from(buttons, el => el.textContent)).toEqual(["새 탭에서 열기","다운로드","영상 링크 복사"]);
    buttons[1]!.click();
    expect(f.postMessage).not.toHaveBeenCalled();
    f.handlers.get("yt-navigate-start")?.({});
    expect(root.host.isConnected).toBe(false);
  });
  it("does not steal edit, channel, malformed link, ad or text-selection menus", () => {
    const f = scene(`<ytd-video-renderer><a href="${url}">Video</a><input><button>More</button>
      <a id="channel" href="https://youtube.com/@sample">Channel</a>
      <a id="other" href="https://notyoutube.test/watch?v=abcdefghijk">External</a>
      <a id="bad" href="${url}&v=other">Ambiguous</a>
      <ytd-ad-slot-renderer><a href="${url}">Ad</a></ytd-ad-slot-renderer></ytd-video-renderer>`);
    for (const selector of ["input","button","#channel","#other","#bad","ytd-ad-slot-renderer a"])
      expect(f.show(selector)).toBeUndefined();
    f.selection.isCollapsed = false;
    expect(f.show("a")).toBeUndefined();
    expect(scene('<a href="'+url+'"></a>',"https://accounts.google.com/").show("a")).toBeUndefined();
  });
  it("replaces download with watch for an on-air card and recognizes the current player", () => {
    const live = scene(`<ytd-video-renderer><a href="${url}"></a><span overlay-style="LIVE"></span></ytd-video-renderer>`);
    const body = live.show("a")?.querySelector('[role=menu]')?.textContent;
    expect(body).toContain("라이브에서 보기");
    expect(body).not.toContain("다운로드");
    expect(scene('<div id="movie_player"><video></video></div>').show("video")).toBeDefined();
    expect(scene('<div id="movie_player" class="ad-showing"><video></video></div>').show("video")).toBeUndefined();
  });
});
