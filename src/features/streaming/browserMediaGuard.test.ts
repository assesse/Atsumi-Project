import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import source from "../../../src-tauri/src/streaming/browser_media_guard.js?raw";

const vmName = "node:vm";
const { runInNewContext } = (await import(vmName)) as {
  runInNewContext(code: string, context: Record<string, unknown>): unknown;
};

const CHANNEL = "b3e262a2795f17734c149afc738ad250";
const NONCE = "0123456789abcdef0123456789abcdef";

function createFixture(pzpClass = "pzp-pc pzp-pc--playing") {
  const page = document.implementation.createHTMLDocument("fixture");
  page.body.innerHTML = `<div class="${pzpClass}"><video></video><button class="pzp-pc__playback-switch" type="button">Pause</button><button class="pzp-pc__volume-button" type="button">Mute</button></div><textarea id="chat-input"></textarea>`;
  const pzp = page.querySelector(".pzp-pc")! as HTMLDivElement;
  const video = page.querySelector("video")! as HTMLVideoElement;
  const playBtn = page.querySelector(".pzp-pc__playback-switch")! as HTMLButtonElement;
  const muteBtn = page.querySelector(".pzp-pc__volume-button")! as HTMLButtonElement;

  let paused = false;
  let muted = false;
  let readyState = 4;
  let playbackRate = 1;
  let nativePauseCalls = 0;
  let nativePlayCalls = 0;

  const HTMLMediaElementCtor = video.constructor as unknown as {
    prototype: { pause: () => void; play: () => Promise<void> };
  };
  const origPause = HTMLMediaElementCtor.prototype.pause;
  const origPlay = HTMLMediaElementCtor.prototype.play;

  const windowListeners = new Map<string, EventListener[]>();
  const docListeners = new Map<string, EventListener[]>();
  const origDocAdd = page.addEventListener.bind(page);
  vi.spyOn(page, "addEventListener").mockImplementation(((name: string, listener: EventListener, options?: boolean) => {
    const list = docListeners.get(name) ?? [];
    list.push(listener);
    docListeners.set(name, list);
    origDocAdd(name, listener, options);
  }) as typeof page.addEventListener);

  const emitVideoEvent = (name: string) => {
    for (const listener of docListeners.get(name) ?? []) {
      listener({ target: video } as unknown as Event);
    }
  };

  const pauseFn = function () {
    nativePauseCalls++;
    const wasPaused = paused;
    paused = true;
    if (!wasPaused) emitVideoEvent("pause");
  };
  const playFn = function () {
    nativePlayCalls++;
    paused = false;
    emitVideoEvent("play");
    emitVideoEvent("playing");
    return Promise.resolve();
  };

  Object.defineProperty(HTMLMediaElementCtor.prototype, "pause", {
    configurable: true,
    writable: true,
    value: pauseFn,
  });
  Object.defineProperty(HTMLMediaElementCtor.prototype, "play", {
    configurable: true,
    writable: true,
    value: playFn,
  });

  Object.defineProperties(video, {
    readyState: { get: () => readyState, configurable: true },
    videoWidth: { value: 1920, configurable: true },
    videoHeight: { value: 1080, configurable: true },
    ended: { value: false, configurable: true },
    error: { value: null, configurable: true },
    playbackRate: {
      get: () => playbackRate,
      set: (value: number) => {
        playbackRate = value;
      },
      configurable: true,
    },
    paused: { get: () => paused, configurable: true },
    muted: {
      get: () => muted,
      set: (value: boolean) => {
        muted = Boolean(value);
      },
      configurable: true,
    },
  });

  let playBtnClicks = 0;
  playBtn.addEventListener("click", () => {
    playBtnClicks++;
    if (paused) {
      void video.play();
    } else {
      video.pause();
    }
  });

  let muteBtnClicks = 0;
  muteBtn.addEventListener("click", () => {
    muteBtnClicks++;
    muted = !muted;
  });

  let now = 1000;
  const mockWindow: Record<string, unknown> = {
    location: { origin: "https://chzzk.naver.com", pathname: `/live/${CHANNEL}` },
    addEventListener: (name: string, listener: EventListener) => {
      const list = windowListeners.get(name) ?? [];
      list.push(listener);
      windowListeners.set(name, list);
    },
    dispatchEvent: (event: Event) => {
      for (const listener of windowListeners.get(event.type) ?? []) listener(event);
      return true;
    },
  };
  mockWindow.top = mockWindow;

  const context: Record<string, unknown> = {
    window: mockWindow,
    document: page,
    Element,
    HTMLElement,
    HTMLVideoElement: video.constructor,
    HTMLMediaElement: HTMLMediaElementCtor,
    performance: { now: () => now },
    setTimeout,
    clearTimeout,
    queueMicrotask,
    WeakSet,
    WeakMap,
    Object,
  };

  runInNewContext(`(${source})(${JSON.stringify(NONCE)});`, context);

  return {
    page,
    pzp,
    video,
    playBtn,
    muteBtn,
    mockWindow,
    docListeners,
    pauseFn,
    HTMLMediaElementCtor,
    emitVideoEvent,
    advanceTime: (ms: number) => {
      now += ms;
    },
    getPaused: () => paused,
    setPausedInternally: (value: boolean) => {
      paused = value;
    },
    setReadyState: (value: number) => {
      readyState = value;
    },
    getMuted: () => muted,
    setMuted: (value: boolean) => {
      muted = value;
    },
    getNativePauseCalls: () => nativePauseCalls,
    getNativePlayCalls: () => nativePlayCalls,
    getPlayBtnClicks: () => playBtnClicks,
    getMuteBtnClicks: () => muteBtnClicks,
    cleanup: () => {
      Object.defineProperty(HTMLMediaElementCtor.prototype, "pause", {
        configurable: true,
        writable: true,
        value: origPause,
      });
      Object.defineProperty(HTMLMediaElementCtor.prototype, "play", {
        configurable: true,
        writable: true,
        value: origPlay,
      });
    },
  };
}

describe("browser_media_guard.js", () => {
  let cleanups: (() => void)[] = [];
  beforeEach(() => {
    vi.useFakeTimers();
    cleanups = [];
  });
  afterEach(() => {
    for (const fn of cleanups) fn();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("never patches HTMLMediaElement.prototype.pause or interferes with PZP _warmUpInternal beforeplay", () => {
    const f = createFixture("pzp-pc pzp-pc--beforeplay");
    cleanups.push(f.cleanup);

    // Prototype pause must remain untouched so PZP's internal warmup fires "pause"
    // and clears `_preventPropagationEvents` before transitioning to `playing`.
    expect(f.HTMLMediaElementCtor.prototype.pause).toBe(f.pauseFn);

    let warmupPauseObserved = false;
    const origPauseListeners = f.docListeners.get("pause") ?? [];
    origPauseListeners.push(() => {
      warmupPauseObserved = true;
    });

    f.video.playbackRate = 0;
    f.video.pause();
    expect(f.getPaused()).toBe(true);
    expect(f.getNativePauseCalls()).toBe(1);
    expect(warmupPauseObserved).toBe(true);

    vi.advanceTimersByTime(500);
    expect(f.getNativePlayCalls()).toBe(0);
    expect(f.getPaused()).toBe(true);
  });

  it("does not interfere when PZP pauses and synchronously resets readyState during source reload", () => {
    const f = createFixture();
    cleanups.push(f.cleanup);

    f.video.pause();
    f.setReadyState(0); // Simulates PZP `removeAttribute('src'); load();`
    vi.advanceTimersByTime(500);
    expect(f.getNativePlayCalls()).toBe(0);
    expect(f.getPaused()).toBe(true);
  });

  it("auto-resumes unintended pauses on active live playback without user interaction", () => {
    const f = createFixture();
    cleanups.push(f.cleanup);

    // Chromium-internal pause event (e.g. earphone unplug / audio sink hiccup).
    f.setPausedInternally(true);
    f.emitVideoEvent("pause");
    vi.advanceTimersByTime(80);
    expect(f.getNativePlayCalls()).toBe(1);
    expect(f.getPaused()).toBe(false);
  });

  it("allows explicit trusted user click on the player to pause and stay paused", () => {
    const f = createFixture();
    cleanups.push(f.cleanup);

    for (const listener of f.docListeners.get("pointerdown") ?? []) {
      listener({ isTrusted: true, target: f.playBtn, composedPath: () => [f.playBtn] } as unknown as Event);
    }
    f.video.pause();
    vi.advanceTimersByTime(500);
    expect(f.getPaused()).toBe(true);
    expect(f.getNativePauseCalls()).toBe(1);
    expect(f.getNativePlayCalls()).toBe(0);

    // After resuming and user-intent window expires, unexpected pauses auto-resume again.
    void f.video.play();
    f.advanceTime(1200);
    f.setPausedInternally(true);
    f.emitVideoEvent("pause");
    vi.advanceTimersByTime(80);
    expect(f.getPaused()).toBe(false);
  });

  it("blocks raw DOM MediaPlayPause keydown and honors only nonce-verified native toggle_pause", () => {
    const f = createFixture();
    cleanups.push(f.cleanup);

    let prevented = false;
    let stopped = false;
    for (const listener of f.docListeners.get("keydown") ?? []) {
      listener({
        isTrusted: true,
        key: "MediaPlayPause",
        code: "MediaPlayPause",
        target: f.video,
        composedPath: () => [f.video],
        preventDefault: () => { prevented = true; },
        stopImmediatePropagation: () => { stopped = true; },
      } as unknown as Event);
    }
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);

    // Spoofed event with wrong nonce is ignored.
    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: "wrong", action: "toggle_pause" } }),
    );
    expect(f.getPaused()).toBe(false);

    // Authenticated native toggle_pause from approved keyboard/mouse key pauses then resumes.
    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: NONCE, action: "toggle_pause" } }),
    );
    vi.advanceTimersByTime(500);
    expect(f.getPaused()).toBe(true);
    expect(f.getPlayBtnClicks()).toBe(1);

    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: NONCE, action: "toggle_pause" } }),
    );
    expect(f.getPaused()).toBe(false);
    expect(f.getPlayBtnClicks()).toBe(2);
  });

  it("auto-mutes directly without double-toggling and recovers unintended pause while respecting manual pause", () => {
    const f = createFixture();
    cleanups.push(f.cleanup);

    // Unintended pause concurrent with audio disconnect recovers while muting.
    f.setPausedInternally(true);
    expect(f.getMuted()).toBe(false);
    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: NONCE, action: "auto_mute" } }),
    );
    expect(f.getMuted()).toBe(true);
    expect(f.getMuteBtnClicks()).toBe(0);
    vi.advanceTimersByTime(50);
    expect(f.getPaused()).toBe(false);

    // Repeated auto_mute must NEVER unmute.
    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: NONCE, action: "auto_mute" } }),
    );
    expect(f.getMuted()).toBe(true);

    // If user explicitly paused first, subsequent auto_mute must NOT unpause.
    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: NONCE, action: "toggle_pause" } }),
    );
    expect(f.getPaused()).toBe(true);
    (f.mockWindow.dispatchEvent as (e: Event) => boolean)(
      new CustomEvent("atsumi-media-guard", { detail: { nonce: NONCE, action: "auto_mute" } }),
    );
    vi.advanceTimersByTime(500);
    expect(f.getPaused()).toBe(true);
  });
});
