(() => {
  "use strict";
  if (window.top !== window || !["https://www.youtube.com", "https://youtube.com", "https://m.youtube.com"].includes(location.origin)) return null;
  const result = { title: document.title.replace(/\s*-\s*YouTube\s*$/, "").slice(0, 128), live: null };
  try {
    const loggedIn = window.ytcfg?.get?.("LOGGED_IN");
    if (typeof loggedIn === "boolean") result.authenticated = loggedIn;
  } catch {}
  const url = new URL(location.href);
  // The SPA can keep a live broadcast's title after returning to search.
  // Only use the submitted query, never text being edited in the search box.
  const query = url.pathname === "/results" ? url.searchParams.get("search_query")?.trim() : "";
  if (query) result.title = query.slice(0, 128);
  const id = url.pathname === "/watch" ? url.searchParams.get("v") : /^\/(?:live|shorts)\/([\w-]{11})\/?$/.exec(url.pathname)?.[1];
  if (!/^[\w-]{11}$/.test(id ?? "") || document.hidden) return result;
  const player = document.getElementById("movie_player");
  if (!player || player.classList.contains("ad-showing") || player.classList.contains("ad-interrupting")) return result;
  try {
    const current = player.getVideoData?.();
    if (current?.video_id && current.video_id !== id) return result;
    const response = player.getPlayerResponse?.() ?? window.ytInitialPlayerResponse;
    const data = response?.videoDetails;
    const live = response?.microformat?.playerMicroformatRenderer?.liveBroadcastDetails;
    // isLiveContent remains true on replays. Neither the path nor a badge is proof.
    if (data?.videoId !== id || data.isUpcoming || live?.endTimestamp ||
        live?.isLiveNow === false || data.isLive === false ||
        (data.isLive !== true && live?.isLiveNow !== true) ||
        (response.playabilityStatus?.status && response.playabilityStatus.status !== "OK")) return result;
    if (player.getPlayerState?.() === 0) return result;
    result.live = {
      id, title: String(data.title || result.title).slice(0, 180),
      author: String(data.author || "").slice(0, 100), channel: typeof data.channelId === "string" ? data.channelId.slice(0, 32) : null,
    };
  } catch { /* Navigation may replace the player between reads. */ }
  return result;
})()
