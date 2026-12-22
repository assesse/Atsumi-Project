// Document-start filter, scoped to the YouTube video surface. No profile,
// authentication, chat, media stream or recording state is read or rewritten.
(() => {
  "use strict";
  if (window.top !== window || !["https://www.youtube.com", "https://youtube.com", "https://m.youtube.com"].includes(location.origin)
    || /^\/(?:live_chat|live_chat_replay|signin|account|logout)(?:\/|$)/.test(location.pathname)) return;

  // Retain the real playback response, including all video/format and validity
  // information. Remove only optional ad inventories on this player.
  function clean(player) {
    if (!player || typeof player !== "object" || !player.videoDetails?.videoId) return;
    for (const key of ["adPlacements", "adSlots", "playerAds"]) {
      if (Array.isArray(player[key]) && player[key].length) Reflect.deleteProperty(player, key);
    }
  }
  function filter(data) {
    try {
      if (Array.isArray(data)) {
        for (const row of data) clean(row?.playerResponse);
      } else {
        clean(data?.playerResponse ?? data);
      }
    } catch { /* Nonstandard response. Leave playback to the site. */ }
    return data;
  }
  const descriptor = Object.getOwnPropertyDescriptor(window, "ytInitialPlayerResponse");
  if (!descriptor || (descriptor.configurable && descriptor.writable)) {
    let initial = filter(descriptor?.value);
    Object.defineProperty(window, "ytInitialPlayerResponse", {
      configurable: true, enumerable: true,
      get: () => initial, set: response => { initial = filter(response); },
    });
  }
  // SPA navigation loads fresh player JSON without reloading the document.
  const isPlayer = address => {
    try {
      const url = new URL(address, location.href);
      return url.origin === location.origin && /^\/(?:youtubei\/v1\/player|watch|youtubei\/v1\/next)\/?$/.test(url.pathname);
    } catch { return false; }
  };
  if (typeof Response !== "undefined") {
    const json = Response.prototype.json;
    Response.prototype.json = function (...args) {
      const body = json.apply(this, args);
      return isPlayer(this.url) ? body.then(filter) : body;
    };
  }
  // Some SPA player calls use a text/XHR transport and decode the JSON
  // themselves. Only act on the resulting top-level video player envelope.
  const parse = JSON.parse;
  JSON.parse = function (...args) {
    const value = parse.apply(this, args);
    if (value?.videoDetails?.videoId || value?.playerResponse?.videoDetails?.videoId) return filter(value);
    if (Array.isArray(value) && value.length <= 12 && value.some(item => item?.playerResponse?.videoDetails?.videoId)) return filter(value);
    return value;
  };

  // Shorts interleaves dedicated sponsored reels with ordinary videos. Removing
  // their overlay alone leaves a full-screen playing ad. Treat the active item
  // as one unit and use the same next-reel control as the viewer.
  const reelSelector = "ytd-reel-video-renderer,ytm-reel-video-renderer";
  const adMarker = [
    "ytd-ad-slot-renderer", "ytm-ad-slot-renderer", "ytd-reel-player-overlay-renderer[is-ad]",
    "ytd-shorts-ad-renderer", "ytm-shorts-ad-renderer", "ytd-ad-engagement-panel-content-renderer",
    "ad-button-view-model", "ad-badge-view-model", "yt-ad-badge-view-model",
    ".ytp-ad-player-overlay-layout", ".ytp-ad-player-overlay-instream-info",
  ].join(",");
  const shorts = () => /^\/shorts(?:\/|$)/.test(location.pathname);
  // The desktop feed moves #shorts-player into the current slide. In the
  // new layout it is the only active pointer: the renderer has no is-active
  // and the ad slot is a sibling, not a child, of the renderer.
  function playingReel() {
    for (const player of document.querySelectorAll("#shorts-player")) {
      const rect = player.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 ||
          rect.bottom <= innerHeight / 2 || rect.top >= innerHeight / 2) continue;
      const owner = player.closest(reelSelector);
      if (owner) return owner;
    }
    return document.querySelector("ytd-reel-video-renderer[is-active],ytm-reel-video-renderer[is-active]");
  }
  let lastReel, lastStep = 0, reelTimer;
  function checkShort() {
    clearTimeout(reelTimer);
    if (!shorts() || document.hidden) return;
    reelTimer = setTimeout(checkShort, 450);
    const reel = playingReel();
    if (!reel || !reel.getClientRects().length) return;
    const video = reel.querySelector("video");
    const sponsored = reel.matches("[is-ads-overlay]:not([is-ads-overlay='false']),[is-ad],[is-advertisement]") ||
      reel.querySelector(adMarker) ||
      reel.querySelector("#shorts-player.ad-showing,#shorts-player.ad-interrupting,.html5-video-player.ad-showing") ||
      reel.data?.adSlotRenderer || reel.data?.adPlacementRenderer ||
      reel.data?.reelPlayerOverlayRenderer?.adOverlay;
    if (!sponsored) {
      lastReel = null;
      return;
    }
    if (reel === lastReel && Date.now() - lastStep < 950) return;
    const next = document.querySelector("#navigation-button-down button,button#navigation-button-down");
    const sibling = reel.nextElementSibling;
    const canAdvance = next && next.getClientRects().length && !next.disabled && next.getAttribute("aria-disabled") !== "true";
    if (!canAdvance && !sibling?.matches(reelSelector)) return;
    lastReel = reel; lastStep = Date.now();
    if (video && !video.paused) video.pause();
    if (canAdvance) next.click();
    else sibling.scrollIntoView({ block: "start", behavior: "instant" });
  }
  // Follow SPA transitions, including recycled slides and player swaps.
  for (const name of ["yt-navigate-finish", "yt-player-updated", "visibilitychange", "yt-page-data-updated"]) {
    document.addEventListener(name, checkShort);
  }
  document.addEventListener("playing", checkShort, true);
  checkShort();

  // Use only ad-specific containers. Do not remove an organic shelf, a creator
  // sponsorship, player controls, notices, or any ad-state marker used by capture.
  const css = document.createElement("style");
  css.textContent = [
    "ytd-ad-slot-renderer", "ytm-ad-slot-renderer", "ytd-promoted-sparkles-web-renderer",
    "ytd-promoted-video-renderer", "ytd-display-ad-renderer", "ytd-in-feed-ad-layout-renderer",
    "ytd-banner-promo-renderer", "ytd-companion-slot-renderer", "ytd-player-legacy-desktop-watch-ads-renderer",
    "ytd-rich-item-renderer:has(ytd-ad-slot-renderer)", "ytd-rich-section-renderer:has(ytd-banner-promo-renderer)",
    "#masthead-ad", "#player-ads", ".ytp-ad-overlay-container", ".ytp-ad-image-overlay"
  ].map(selector => selector + ":not(ytd-shorts *,ytm-shorts *,ytd-reel-video-renderer *,ytm-reel-video-renderer *)").join(",") + "{display:none!important}";
  let current, observer, timer;
  const attempted = new WeakMap();
  const adSelector = ".ad-showing,.ad-interrupting";
  function skip() {
    clearTimeout(timer);
    if (shorts() || !current?.isConnected || !current.matches(adSelector)) return;
    // Buttons and the media timeline can become actionable without another
    // class change. Only monitor closely for the duration of the ad state.
    timer = setTimeout(skip, 240);
    for (const button of current.querySelectorAll("button.ytp-skip-ad-button,button.ytp-ad-skip-button-modern,button.ytp-ad-skip-button,button.ytp-ad-skip-button-slot,button.ytp-ad-skip-button-container")) {
      if (button.getClientRects().length && !button.disabled && button.getAttribute("aria-disabled") !== "true") {
        button.click();
        return;
      }
    }
    // Never seek the programme. Require the in-stream ad state plus its own
    // active overlay, and a finite timeline distinct from the main programme.
    if (!current.classList.contains("ad-showing") ||
        !current.querySelector(".ytp-ad-player-overlay,.ytp-ad-preview-container,.ytp-ad-text,.ytp-ad-player-overlay-instream-info")) return;
    const media = current.querySelector("video.html5-main-video");
    if (!media || media.readyState < 1 || !Number.isFinite(media.duration) || media.duration <= 0 ||
        media.ended || media.seeking || media.duration - media.currentTime < .08) return;
    const program = current.getPlayerResponse?.()?.videoDetails;
    if (program && Math.abs(Number(program.lengthSeconds) - media.duration) < 1.5) return;
    if (attempted.get(media) === media.currentSrc) return;
    try {
      attempted.set(media, media.currentSrc);
      media.currentTime = media.duration;
    } catch { attempted.delete(media); }
  }
  const attach = () => {
    if (!css.isConnected) (document.head || document.documentElement)?.append(css);
    const player = document.getElementById("movie_player");
    if (current !== player) {
      observer?.disconnect();
      current = player;
      if (!player) return;
      observer = new MutationObserver(skip);
      observer.observe(player, { attributes: true, attributeFilter: ["class"] });
    }
    skip();
  };
  if (document.documentElement) attach();
  document.addEventListener("DOMContentLoaded", attach, { once: true });
  document.addEventListener("yt-navigate-finish", attach);
  document.addEventListener("yt-player-updated", attach);
  for (const name of ["loadedmetadata", "playing", "durationchange"]) document.addEventListener(name, attach, true);
})();
