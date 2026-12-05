import { describe, expect, it } from "vitest";
import {
  applyMagneticSnap,
  buildWindowResizeSnapProfile,
  DEFAULT_ASPECT_RATIO,
  madoDividerSnapTargets,
  paneGridSnapTargets,
  streamAspectRatio,
} from "./resizeSnap";

describe("resizeSnap", () => {
  it("uses actual stream aspect ratio for landscape and mobile portrait streams", () => {
    expect(streamAspectRatio(1920, 1080)).toBeCloseTo(16 / 9, 4);
    expect(streamAspectRatio(1080, 1920)).toBeCloseTo(9 / 16, 4);
    expect(streamAspectRatio(1080, 1080)).toBeCloseTo(1, 4);
    expect(streamAspectRatio(0, 0)).toBeCloseTo(DEFAULT_ASPECT_RATIO, 4);
    expect(streamAspectRatio(undefined, undefined)).toBeCloseTo(DEFAULT_ASPECT_RATIO, 4);
  });

  it("snaps magnetically within pixel threshold and bypasses when Alt is held", () => {
    // 1000px axis => 14px threshold = 1.4%
    expect(applyMagneticSnap(63.2, [64.0], 1000)).toEqual({ value: 64, snapped: true });
    expect(applyMagneticSnap(61.5, [64.0], 1000)).toEqual({ value: 61.5, snapped: false });
    expect(applyMagneticSnap(63.2, [64.0], 1000, 14, true)).toEqual({ value: 63.2, snapped: false });
  });

  it("computes exact 16:9 and 9:16 targets for MadoWorkspace horizontal divider", () => {
    // 1610x720 container -> availW = 1600, availH = 720
    // 16:9 video => idealW = 1280 => 1280 / 1600 = 80%
    const landscape = madoDividerSnapTargets({
      direction: "horizontal",
      boundsWidth: 1610,
      boundsHeight: 720,
      videoAspects: [16 / 9],
      channelCount: 1,
      appliedMode: "paired",
      videoSplit: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      windowHeight: 800,
    });
    expect(landscape).toEqual([80]);

    // 9:16 mobile portrait stream on 1610x720 -> idealW = 405 => 405 / 1600 = 25.31%
    const portrait = madoDividerSnapTargets({
      direction: "horizontal",
      boundsWidth: 1610,
      boundsHeight: 720,
      videoAspects: [9 / 16],
      channelCount: 1,
      appliedMode: "paired",
      videoSplit: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      windowHeight: 800,
    });
    expect(portrait).toEqual([25.31]);
  });

  it("computes exact targets for vertical split and multiview LivePaneGrid dividers", () => {
    // Vertical single channel: 1280x1010 -> availH = 1000, 16:9 => idealH = 720 => 72%
    const vertical = madoDividerSnapTargets({
      direction: "vertical",
      boundsWidth: 1280,
      boundsHeight: 1010,
      videoAspects: [16 / 9],
      channelCount: 1,
      appliedMode: "paired",
      videoSplit: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      windowHeight: 1010,
    });
    expect(vertical).toEqual([72]);

    // Channel pair divider (video | chat) on 1010x360 -> availW = 1000, 16:9 => idealW = 640 => 64%
    const channelTargets = paneGridSnapTargets({
      kind: "channel",
      axis: "columns",
      count: 2,
      boundsWidth: 1010,
      boundsHeight: 360,
      split: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      videoAspects: [16 / 9],
    });
    expect(channelTargets).toEqual([64]);

    // Mixed 16:9 + 9:16 two-video grid on 1010x360 -> availW = 1000:
    // left 16:9 idealW = 640 (64%), right 9:16 idealW = 202.5 => divider at 100 - 20.25 = 79.75%
    const mixedVideos = paneGridSnapTargets({
      kind: "video",
      axis: "columns",
      count: 2,
      boundsWidth: 1010,
      boundsHeight: 360,
      split: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      videoAspects: [16 / 9, 9 / 16],
    });
    expect(mixedVideos).toEqual([64, 79.75]);
  });

  it("builds window resize snap profile only while actively watching without privacy mode", () => {
    const base = {
      active: true,
      privacy: false,
      chromeX: 8,
      chromeY: 0,
      chatHidden: false,
      appliedMode: "paired" as const,
      arrangement: "grouped" as const,
      direction: "horizontal" as const,
      horizontalSharePct: 70,
      verticalSharePct: 50,
      channelCount: 1,
      videoAspects: [9 / 16],
      videoSplit: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      pairSplit: { columns: 50, rows: 50, strip: [25, 25, 25, 25] },
      channelColumnShares: [0.5, 0.5, 0.5, 0.5],
      windowHeight: 900,
    };

    const profile = buildWindowResizeSnapProfile(base);
    expect(profile?.targets).toEqual([
      {
        scaleX: 0.7,
        offsetX: 18,
        minW: 160,
        reserveX: 160,
        scaleY: 1,
        offsetY: 0,
        minH: 90,
        reserveY: 0,
        aspectRatio: 9 / 16,
      },
    ]);

    expect(buildWindowResizeSnapProfile({ ...base, active: false })).toBeNull();
    expect(buildWindowResizeSnapProfile({ ...base, privacy: true })).toBeNull();
  });
});
