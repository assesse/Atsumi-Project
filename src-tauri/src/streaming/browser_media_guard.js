// SPDX-License-Identifier: MIT
// Guard CHZZK live playback against non-user/audio-device pauses while preserving
// PZP's internal startup/warmup lifecycle, explicit player clicks, keyboard
// shortcuts, and native-approved keyboard/mouse media keys. Also synchronizes
// native auto-mute requests with the player UI.
((nonce) => {
  "use strict";
  const isLivePage = () =>
    window.location.origin === "https://chzzk.naver.com" &&
    /^\/live\/[a-f0-9]{32}\/?$/i.test(window.location.pathname);
  if (
    !isLivePage() ||
    window.top !== window ||
    typeof nonce !== "string" ||
    nonce.length < 16 ||
    window.__atsumiMediaGuardInstalled
  ) {
    return;
  }
  Object.defineProperty(window, "__atsumiMediaGuardInstalled", { value: true });

  const USER_PAUSE_WINDOW_MS = 900;
  const userPausedVideos = new WeakSet();
  const resumeTimers = new WeakMap();
  let pauseAllowedUntil = 0;
  let unloading = false;

  const allowUserPause = () => {
    pauseAllowedUntil = performance.now() + USER_PAUSE_WINDOW_MS;
  };
  const isPauseAllowed = () => unloading || performance.now() <= pauseAllowedUntil;

  // Guard only actively playing live videos. Never interfere with PZP's
  // `_warmUpInternal()` (beforeplay + playbackRate === 0 + internal pause()),
  // `srcObject` reloads, ad breaks, errors, or ended broadcasts.
  const isActiveLiveVideo = (element) => {
    if (
      !(element instanceof HTMLVideoElement) ||
      !element.isConnected ||
      element.ended ||
      element.error != null ||
      element.readyState < 2 ||
      element.videoWidth <= 0 ||
      element.videoHeight <= 0 ||
      !(element.playbackRate > 0)
    ) {
      return false;
    }
    const pzp = element.closest(".pzp-pc");
    if (pzp) {
      if (
        pzp.classList.contains("pzp-pc--beforeplay") ||
        pzp.classList.contains("pzp-pc--ended") ||
        pzp.classList.contains("pzp-pc--adbreak") ||
        !pzp.classList.contains("pzp-pc--playing")
      ) {
        return false;
      }
    }
    return true;
  };

  const findMainVideo = () =>
    [...document.querySelectorAll("video")]
      .filter((video) => isActiveLiveVideo(video))
      .sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return rb.width * rb.height - ra.width * ra.height;
      })[0] ?? null;

  const isEditing = (event) => {
    const path = event.composedPath ? event.composedPath() : [event.target];
    return [...path, document.activeElement].some(
      (node) =>
        node instanceof Element &&
        Boolean(
          node.closest(
            'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="combobox"]',
          ),
        ),
    );
  };

  const clearResumeTimers = (video) => {
    const timers = resumeTimers.get(video);
    if (!timers) return;
    for (const id of timers) clearTimeout(id);
    resumeTimers.delete(video);
  };

  const tryResumeVideo = (video) => {
    if (
      unloading ||
      !isLivePage() ||
      !isActiveLiveVideo(video) ||
      !video.paused ||
      userPausedVideos.has(video)
    ) {
      return;
    }
    try {
      const result = video.play();
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch { /* Ignore transient autoplay/audio-sink transitions. */ }
  };

  // Recover asynchronously so synchronous PZP source switches
  // (`pause(); removeAttribute("src"); load();`) settle into `readyState === 0`
  // or `pzp-pc--beforeplay` before any resume check runs.
  const scheduleResume = (video, delays = [60, 240]) => {
    clearResumeTimers(video);
    const ids = delays.map((delay) =>
      setTimeout(() => {
        tryResumeVideo(video);
      }, delay),
    );
    resumeTimers.set(video, ids);
  };

  // Never monkey-patch HTMLMediaElement.prototype.pause: CHZZK PZP's internal
  // `_warmUpInternal()` calls `video.pause()` and waits for the `"pause"` event
  // to clear `_preventPropagationEvents`, without which PZP gets trapped in
  // `pzp-pc--beforeplay` (hiding the entire bottom control bar).
  document.addEventListener(
    "pause",
    (event) => {
      const video = event.target;
      if (!isLivePage() || !isActiveLiveVideo(video)) return;
      if (isPauseAllowed()) {
        userPausedVideos.add(video);
        clearResumeTimers(video);
        return;
      }
      if (userPausedVideos.has(video)) return;
      scheduleResume(video);
    },
    true,
  );

  for (const name of ["play", "playing"]) {
    document.addEventListener(
      name,
      (event) => {
        const video = event.target;
        if (video instanceof HTMLVideoElement) {
          userPausedVideos.delete(video);
          clearResumeTimers(video);
        }
      },
      true,
    );
  }

  // Trusted user clicks on the player or play/pause button authorize pausing.
  const isPlayerPointerTarget = (event) => {
    const path = event.composedPath ? event.composedPath() : [event.target];
    return path.some(
      (node) =>
        node instanceof Element &&
        Boolean(
          node.closest(
            ".chzzk_player,.u_rmcplayer,.pzp-pc,.webplayer,video,.pzp-pc__playback-switch",
          ),
        ),
    );
  };
  for (const name of ["pointerdown", "click"]) {
    document.addEventListener(
      name,
      (event) => {
        if (!event.isTrusted || !isLivePage()) return;
        if (isPlayerPointerTarget(event)) allowUserPause();
      },
      true,
    );
  }

  // Trusted in-page keyboard shortcuts (Space / K) authorize pausing.
  // Hardware/virtual MediaPlayPause/MediaPause/MediaStop DOM keydowns are
  // intercepted here so Bluetooth AVRCP keys never leak into a focused player;
  // genuine keyboard/mouse media keys are routed via the authenticated native
  // event below after Win32 device classification.
  document.addEventListener(
    "keydown",
    (event) => {
      if (!isLivePage()) return;
      if (
        event.key === "MediaPlayPause" ||
        event.key === "MediaPause" ||
        event.key === "MediaStop" ||
        event.code === "MediaPlayPause" ||
        event.code === "MediaStop"
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
      if (
        !event.isTrusted ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        isEditing(event)
      ) {
        return;
      }
      if (
        event.code === "Space" ||
        event.code === "KeyK" ||
        event.key === " " ||
        event.key?.toLowerCase() === "k"
      ) {
        allowUserPause();
      }
    },
    true,
  );

  const togglePlayerPlayback = () => {
    const video = findMainVideo();
    if (!video) return;
    const player = video.closest(".chzzk_player,.u_rmcplayer,.pzp-pc,.webplayer");
    const button = player?.querySelector(".pzp-pc__playback-switch");
    const canClickButton =
      button instanceof HTMLElement &&
      !button.hasAttribute("disabled") &&
      typeof button.click === "function";
    if (video.paused) {
      userPausedVideos.delete(video);
      clearResumeTimers(video);
      if (canClickButton) {
        try {
          button.click();
        } catch { /* Fallback below. */ }
      }
      if (video.paused) {
        try {
          const result = video.play();
          if (result && typeof result.catch === "function") result.catch(() => {});
        } catch { /* Ignore. */ }
      }
      return;
    }
    allowUserPause();
    userPausedVideos.add(video);
    clearResumeTimers(video);
    if (canClickButton) {
      try {
        button.click();
      } catch { /* Fallback below. */ }
    }
    if (!video.paused) {
      try {
        video.pause();
      } catch { /* Ignore. */ }
    }
  };

  const mutePlayer = () => {
    const videos = [...document.querySelectorAll("video")].filter((v) => v.isConnected);
    if (videos.length === 0) return;
    for (const video of videos) {
      // Setting video.muted directly emits native `volumechange`, which PZP's
      // official store observes (`setMuted`) without double-toggling mute.
      if (!video.muted) {
        video.muted = true;
      }
      queueMicrotask(() => {
        if (video.isConnected && !video.muted) video.muted = true;
      });
      // If an audio endpoint switch paused the stream just before/during mute,
      // recover playback unless the user explicitly paused it.
      if (isActiveLiveVideo(video) && !userPausedVideos.has(video)) {
        scheduleResume(video, [0, 120, 350]);
      }
    }
  };

  window.addEventListener("atsumi-media-guard", (event) => {
    const detail = event?.detail;
    if (!detail || detail.nonce !== nonce || !isLivePage()) return;
    if (detail.action === "toggle_pause") {
      togglePlayerPlayback();
    } else if (detail.action === "auto_mute") {
      mutePlayer();
    }
  });

  for (const name of ["pagehide", "beforeunload"]) {
    window.addEventListener(name, () => {
      unloading = true;
    });
  }
  window.addEventListener("pageshow", () => {
    unloading = false;
  });
})
