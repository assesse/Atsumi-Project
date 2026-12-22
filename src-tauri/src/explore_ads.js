// Only the first-party video document. Never touch chat, authentication,
// recording clocks, ad-state flags or the programme timeline.
(() => {
  "use strict";
  if (window.top !== window || location.protocol !== "https:") return;
  const chzzk = ["chzzk.naver.com", "m.chzzk.naver.com"].includes(location.host);
  const soop = ["www.sooplive.com", "play.sooplive.com", "vod.sooplive.com",
    "ch.sooplive.com", "catch.sooplive.com", "m.sooplive.com"].includes(location.host);
  if ((!chzzk && !soop) || new URLSearchParams(location.search).has("chat") ||
      /\/(?:chat|chatting|login|auth)(?:\/|$)/i.test(location.pathname)) return;

  const css = document.createElement("style");
  css.textContent = (chzzk
    ? '[id^="div-gpt-ad-"],[data-ad-unit-id],#home_banner,#vod_end_banner,#live_end_banner,#vod_rs_banner,#live_rs_banner,div:has(> header + div > :is(#vod_rs_banner,#live_rs_banner)),div[class^="ad_banner__"],div[class^="ad_area__"],iframe[src^="https://adcr.naver.com/"]'
    : '[id^="div-gpt-ad-"],[data-ad-unit-id],.ad_banner,.banner_ad,#ad_broad_banner,iframe[src^="https://ad.sooplive.com/"]'
  ) + "{display:none!important}";
  const containers = chzzk
    ? ".pzp-pc--vod.pzp-pc--adbreak,.webplayer-internal-core-ad-ui,#preAdVideoContainer,#midAdVideoContainer,[data-role='adVideoContainerEl'],[data-role='gvAdContainerEl'],[data-role='imaAdContainerEl'],.pzp-ad-player,.pzp-pc__ad,.pzp-ad"
    : "video#da_video,#adPlayer,#ad_player,#videoAd,#adVideo,#video_ad,.video_ad,.ad-player,.video-ad,.player_ad,.preroll-ad";
  const skip = "button.btn_skip,button.skip,button.skip_ad,button.ad_skip,button.btn_skip_ad,button.btn_ad_skip,button[class*='skip_ad'],button[class*='skipAd'],button[class*='ad_skip'],button[aria-label='광고 건너뛰기'],button[aria-label='Skip ad'],.pzp-ad-skip-button";
  const attempted = new WeakMap();
  // In CHZZK's VOD player, the ad element has its own no-op currentTime
  // setter. Use the browser media timeline for this specific ad only.
  const seek = chzzk && typeof HTMLMediaElement !== "undefined"
    ? Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")?.set : null;
  function advanceReplayAd(video) {
    if (!seek || document.hidden || !location.pathname.startsWith("/video/") ||
        video?.getAttribute?.("data-role") !== "videoEl" ||
        !video.closest("[data-role='adVideoContainerEl']") ||
        !video.currentSrc || video.paused || video.ended || video.seeking || video.readyState < 1 ||
        !Number.isFinite(video.duration) || video.duration > 180 || video.duration - video.currentTime < 0.1 ||
        attempted.get(video) === video.currentSrc) return;
    // Leave a short tail so the site receives a natural end of playback.
    try {
      seek.call(video, video.duration - 0.07);
      attempted.set(video, video.currentSrc);
    } catch { /* The enabled native skip control remains available. */ }
  }
  if (chzzk) {
    const onReplayAd = event => advanceReplayAd(event.target);
    document.addEventListener("playing", onReplayAd, true);
    document.addEventListener("timeupdate", onReplayAd, true);
  }
  function check() {
    if (document.hidden) return;
    if (!css.isConnected) (document.head || document.documentElement)?.append(css);
    if (chzzk && !/^\/(video|clips?|live)\//.test(location.pathname)) return;
    if (soop && !/^(play|vod|catch)\./.test(location.host)) return;
    const live = soop && location.host === "play.sooplive.com";
    if (live) {
      // The adjacent da_btn_click opens the sponsor. Only skip_on is enabled.
      const button = document.querySelector("#da_btn_skip.skip_on");
      if (button?.getClientRects().length && !button.disabled && button.getAttribute("aria-disabled") !== "true") {
        button.click();
        return;
      }
    }
    for (const area of document.querySelectorAll(containers)) {
      if (!area.getClientRects().length) continue;
      const button = area.querySelector(skip);
      if (button && !button.disabled && !button.hidden && !button.classList.contains("hide") &&
          button.getAttribute("aria-disabled") !== "true" && button.getClientRects().length) {
        button.click();
        return;
      }
      // Distinct ad elements only. Never seek the underlying stream, even
      // when a stale overlay is present or an ad uses the same player.
      if (chzzk) {
        advanceReplayAd(area.querySelector("[data-role='adVideoContainerEl'] video[data-role='videoEl']"));
        continue;
      }
      const video = area.matches("video") ? area : area.querySelector("video");
      if (!video || !video.currentSrc || !video.getClientRects().length || video.ended || video.seeking ||
          video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0 ||
          video.duration > 180 || video.id === "livePlayer" || video.id === "vodPlayer" ||
          attempted.get(video) === video.currentSrc) continue;
      if (live) {
        // SOOP uses a dedicated #da_video even before the live stream exists.
        // The ordinary receiver and the timeshift video are never eligible.
        if (video.id !== "da_video" || !window.livePlayer) continue;
        try {
          const player = window.livePlayer;
          if (player.externalInterface?.getAdInfo?.()?.isAdViewing !== true ||
              player.getMainMedia?.() !== video) continue;
        } catch { continue; }
      }
      try {
        video.currentTime = video.duration;
        attempted.set(video, video.currentSrc);
      } catch { /* Keep a native skip control available. */ }
    }
  }
  let timer;
  function schedule() {
    if (timer || document.hidden) return;
    timer = setTimeout(() => { timer = undefined; check(); }, 160);
  }
  // SOOP turns the skip control on by class change only.
  const observer = new MutationObserver(schedule);
  observer.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "aria-disabled", "class"] });
  for (const name of ["DOMContentLoaded", "loadedmetadata", "playing", "visibilitychange", "pageshow"]) {
    document.addEventListener(name, schedule, true);
  }
  schedule();
})();
