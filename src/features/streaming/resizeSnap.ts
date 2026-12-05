/**
 * Dynamic video aspect-ratio snapping for CHZZK internal dividers and outer
 * window resizing. Uses each stream's actual `videoWidth / videoHeight`
 * (supporting landscape 16:9, mobile portrait 9:16, ultrawide, etc.).
 */

export const DIVIDER_SIZE_PX = 10;
export const DEFAULT_SNAP_THRESHOLD_PX = 14;
export const DEFAULT_ASPECT_RATIO = 16 / 9;

export type PaneSplitState = { columns: number; rows: number; strip: number[] };

export type VideoSnapTargetPayload = {
  scaleX: number;
  offsetX: number;
  minW: number;
  reserveX: number;
  scaleY: number;
  offsetY: number;
  minH: number;
  reserveY: number;
  aspectRatio: number;
};

export type WindowResizeSnapProfilePayload = {
  targets: VideoSnapTargetPayload[];
};

export function roundRatio(value: number): number {
  return Math.round(value * 100) / 100;
}

export function streamAspectRatio(videoWidth?: number, videoHeight?: number): number {
  if (
    typeof videoWidth === "number" &&
    typeof videoHeight === "number" &&
    Number.isFinite(videoWidth) &&
    Number.isFinite(videoHeight) &&
    videoWidth > 0 &&
    videoHeight > 0 &&
    videoWidth <= 16384 &&
    videoHeight <= 16384
  ) {
    const ratio = videoWidth / videoHeight;
    if (ratio >= 0.2 && ratio <= 5.0) return ratio;
  }
  return DEFAULT_ASPECT_RATIO;
}

export function applyMagneticSnap(
  rawPct: number,
  targetsPct: readonly number[],
  axisPx: number,
  thresholdPx = DEFAULT_SNAP_THRESHOLD_PX,
  bypass = false,
): { value: number; snapped: boolean } {
  if (bypass || !Number.isFinite(axisPx) || axisPx <= 0 || targetsPct.length === 0) {
    return { value: roundRatio(rawPct), snapped: false };
  }
  const thresholdPct = (thresholdPx / axisPx) * 100;
  let bestTarget: number | null = null;
  let bestDelta = Infinity;
  for (const target of targetsPct) {
    if (!Number.isFinite(target)) continue;
    const delta = Math.abs(target - rawPct);
    if (delta <= thresholdPct && delta < bestDelta) {
      bestDelta = delta;
      bestTarget = target;
    }
  }
  if (bestTarget !== null) {
    return { value: roundRatio(bestTarget), snapped: true };
  }
  return { value: roundRatio(rawPct), snapped: false };
}

function dedupeTargets(values: number[], minPct: number, maxPct: number): number[] {
  const unique: number[] = [];
  for (const raw of values) {
    if (!Number.isFinite(raw) || raw < minPct || raw > maxPct) continue;
    const value = roundRatio(raw);
    if (unique.every((prev) => Math.abs(prev - value) > 0.15)) {
      unique.push(value);
    }
  }
  return unique;
}

export function readStoredPaneSplit(storageId: string): PaneSplitState {
  try {
    const value = JSON.parse(localStorage.getItem(`atsumi.live.panes.${storageId}.v1`) ?? "null");
    if (Number.isFinite(value?.columns) && Number.isFinite(value?.rows)) {
      const clamp = (v: number) => Math.max(20, Math.min(80, roundRatio(v)));
      const strip =
        Array.isArray(value.strip) &&
        value.strip.length === 4 &&
        value.strip.every((w: unknown) => typeof w === "number" && Number.isFinite(w) && w >= 5 && w <= 100)
          ? value.strip
          : [25, 25, 25, 25];
      return { columns: clamp(value.columns), rows: clamp(value.rows), strip };
    }
  } catch { /* Optional presentation preference. */ }
  return { columns: 50, rows: 50, strip: [25, 25, 25, 25] };
}

/**
 * Compute zero-letterbox video-ratio snap targets (in % of available space)
 * for MadoWorkspace's main video <-> chat divider.
 */
export function madoDividerSnapTargets(params: {
  direction: "horizontal" | "vertical";
  boundsWidth: number;
  boundsHeight: number;
  videoAspects: readonly number[];
  channelCount: number;
  appliedMode: "paired" | "chats";
  videoSplit: PaneSplitState;
  windowHeight: number;
}): number[] {
  const { direction, boundsWidth, boundsHeight, videoAspects, channelCount, appliedMode, videoSplit, windowHeight } = params;
  const count = videoAspects.length;
  if (count === 0) return [];
  const targets: number[] = [];

  if (direction === "horizontal") {
    const availW = boundsWidth - DIVIDER_SIZE_PX;
    const availH = boundsHeight;
    if (availW <= 1 || availH <= 1) return [];
    const minVideo = channelCount > 1 && appliedMode === "paired" ? 330 : 160;
    const minChat = channelCount === 1 ? 160 : 220;
    const maxVideo = availW - minChat;
    if (maxVideo < minVideo) return [];

    const pushVideoAreaWidth = (videoAreaW: number) => {
      if (videoAreaW >= minVideo - 0.5 && videoAreaW <= maxVideo + 0.5) {
        targets.push((videoAreaW / availW) * 100);
      }
    };

    if (count === 1) {
      pushVideoAreaWidth(availH * videoAspects[0]!);
    } else if (count === 2) {
      const c = videoSplit.columns / 100;
      pushVideoAreaWidth((availH * videoAspects[0]!) / c + DIVIDER_SIZE_PX);
      pushVideoAreaWidth((availH * videoAspects[1]!) / (1 - c) + DIVIDER_SIZE_PX);
    } else {
      const c = videoSplit.columns / 100;
      const r = videoSplit.rows / 100;
      const topH = Math.max(1, (availH - DIVIDER_SIZE_PX) * r);
      const botH = Math.max(1, (availH - DIVIDER_SIZE_PX) * (1 - r));
      for (let i = 0; i < count; i++) {
        const colShare = i % 2 === 0 ? c : 1 - c;
        const cellH = i < 2 ? topH : botH;
        pushVideoAreaWidth((cellH * videoAspects[i]!) / colShare + DIVIDER_SIZE_PX);
      }
    }
    return dedupeTargets(targets, 10, 94);
  }

  // Vertical direction: video above, chat below.
  const availW = boundsWidth;
  const availH = boundsHeight - DIVIDER_SIZE_PX;
  if (availW <= 1 || availH <= 1) return [];
  const minVideoH = channelCount > 1 && appliedMode === "paired" ? (windowHeight <= 720 ? 90 : 190) : 90;
  const minChatH = channelCount === 1 ? 200 : 236;
  const maxVideoH = availH - minChatH;
  if (maxVideoH < minVideoH) return [];

  const pushVideoAreaHeight = (videoAreaH: number) => {
    if (videoAreaH >= minVideoH - 0.5 && videoAreaH <= maxVideoH + 0.5) {
      targets.push((videoAreaH / availH) * 100);
    }
  };

  if (count === 1) {
    pushVideoAreaHeight(availW / videoAspects[0]!);
  } else if (count === 2) {
    const c = videoSplit.columns / 100;
    const leftW = Math.max(1, (availW - DIVIDER_SIZE_PX) * c);
    const rightW = Math.max(1, (availW - DIVIDER_SIZE_PX) * (1 - c));
    pushVideoAreaHeight(leftW / videoAspects[0]!);
    pushVideoAreaHeight(rightW / videoAspects[1]!);
  } else if (windowHeight <= 720) {
    // Strip mode: 3 or 4 videos side-by-side in 1 row.
    const stripAvailW = Math.max(1, availW - (count - 1) * DIVIDER_SIZE_PX);
    const weights = videoSplit.strip.slice(0, count);
    const sum = weights.reduce((a, b) => a + b, 0) || 1;
    for (let i = 0; i < count; i++) {
      const cellW = stripAvailW * (weights[i]! / sum);
      pushVideoAreaHeight(cellW / videoAspects[i]!);
    }
  } else {
    const c = videoSplit.columns / 100;
    const r = videoSplit.rows / 100;
    const leftW = Math.max(1, (availW - DIVIDER_SIZE_PX) * c);
    const rightW = Math.max(1, (availW - DIVIDER_SIZE_PX) * (1 - c));
    for (let i = 0; i < count; i++) {
      const cellW = i % 2 === 0 ? leftW : rightW;
      const rowShare = i < 2 ? r : 1 - r;
      pushVideoAreaHeight(cellW / videoAspects[i]! / rowShare + DIVIDER_SIZE_PX);
    }
  }
  return dedupeTargets(targets, 10, 94);
}

/**
 * Compute zero-letterbox video-ratio snap targets for LivePaneGrid dividers.
 */
export function paneGridSnapTargets(params: {
  kind: "video" | "chat" | "pair" | "channel";
  axis: "columns" | "rows" | `strip-${number}`;
  count: number;
  boundsWidth: number;
  boundsHeight: number;
  split: PaneSplitState;
  videoAspects?: readonly number[];
  channelColumnShares?: readonly number[];
}): number[] {
  const { kind, axis, count, boundsWidth, boundsHeight, split, videoAspects, channelColumnShares } = params;
  if (kind === "chat" || !videoAspects || videoAspects.length === 0 || count < 2) return [];

  if (kind === "channel") {
    if (axis !== "columns") return [];
    const availW = boundsWidth - DIVIDER_SIZE_PX;
    if (availW <= 1 || boundsHeight <= 1) return [];
    const aspect = videoAspects[0]!;
    const idealW = boundsHeight * aspect;
    if (idealW < 160 - 0.5 || idealW > availW - 220 + 0.5) return [];
    return dedupeTargets([(idealW / availW) * 100], 20, 80);
  }

  if (kind === "video") {
    const targets: number[] = [];
    if (axis === "columns") {
      const availW = boundsWidth - DIVIDER_SIZE_PX;
      if (availW <= 1 || boundsHeight <= 1) return [];
      const rowCount = count > 2 ? 2 : 1;
      const topH = rowCount === 1 ? boundsHeight : Math.max(1, (boundsHeight - DIVIDER_SIZE_PX) * (split.rows / 100));
      const botH = rowCount === 1 ? boundsHeight : Math.max(1, (boundsHeight - DIVIDER_SIZE_PX) * (1 - split.rows / 100));
      for (let i = 0; i < Math.min(count, videoAspects.length); i++) {
        const cellH = i < 2 ? topH : botH;
        const idealW = cellH * videoAspects[i]!;
        if (idealW < 160 - 0.5 || idealW > availW - 160 + 0.5) continue;
        targets.push(i % 2 === 0 ? (idealW / availW) * 100 : (1 - idealW / availW) * 100);
      }
      return dedupeTargets(targets, 20, 80);
    }
    if (axis === "rows" && count > 2) {
      const availH = boundsHeight - DIVIDER_SIZE_PX;
      if (availH <= 1 || boundsWidth <= 1) return [];
      const leftW = Math.max(1, (boundsWidth - DIVIDER_SIZE_PX) * (split.columns / 100));
      const rightW = Math.max(1, (boundsWidth - DIVIDER_SIZE_PX) * (1 - split.columns / 100));
      for (let i = 0; i < Math.min(count, videoAspects.length); i++) {
        const cellW = i % 2 === 0 ? leftW : rightW;
        const idealH = cellW / videoAspects[i]!;
        if (idealH < 90 - 0.5 || idealH > availH - 90 + 0.5) continue;
        targets.push(i < 2 ? (idealH / availH) * 100 : (1 - idealH / availH) * 100);
      }
      return dedupeTargets(targets, 20, 80);
    }
    if (axis.startsWith("strip-")) {
      const index = Number(axis.slice(6));
      const availW = boundsWidth - (count - 1) * DIVIDER_SIZE_PX;
      if (availW <= 1 || boundsHeight <= 1 || index < 0 || index + 1 >= count) return [];
      const weights = split.strip.slice(0, count);
      const total = weights.reduce((a, b) => a + b, 0) || 1;
      const before = weights.slice(0, index).reduce((a, b) => a + b, 0);
      const pair = (weights[index] ?? 25) + (weights[index + 1] ?? 25);
      const minPct = ((before + 5) / total) * 100;
      const maxPct = ((before + pair - 5) / total) * 100;
      const leftIdealW = boundsHeight * (videoAspects[index] ?? DEFAULT_ASPECT_RATIO);
      const rightIdealW = boundsHeight * (videoAspects[index + 1] ?? DEFAULT_ASPECT_RATIO);
      targets.push((before / total + leftIdealW / availW) * 100);
      targets.push(((before + pair) / total - rightIdealW / availW) * 100);
      return dedupeTargets(targets, minPct, maxPct);
    }
    return [];
  }

  if (kind === "pair") {
    const targets: number[] = [];
    const shareOf = (i: number) => {
      const value = channelColumnShares?.[i];
      return typeof value === "number" && Number.isFinite(value) && value >= 0.2 && value <= 0.8 ? value : 0.5;
    };
    if (axis === "columns") {
      const availW = boundsWidth - DIVIDER_SIZE_PX;
      if (availW <= 1 || boundsHeight <= 1) return [];
      const rowCount = count > 2 ? 2 : 1;
      const topH = rowCount === 1 ? boundsHeight : Math.max(1, (boundsHeight - DIVIDER_SIZE_PX) * (split.rows / 100));
      const botH = rowCount === 1 ? boundsHeight : Math.max(1, (boundsHeight - DIVIDER_SIZE_PX) * (1 - split.rows / 100));
      for (let i = 0; i < Math.min(count, videoAspects.length); i++) {
        const cellH = i < 2 ? topH : botH;
        const c = shareOf(i);
        const idealVideoW = cellH * videoAspects[i]!;
        const idealPairW = idealVideoW / c + DIVIDER_SIZE_PX;
        if (idealPairW < 390 - 0.5 || idealPairW > availW - 390 + 0.5) continue;
        targets.push(i % 2 === 0 ? (idealPairW / availW) * 100 : (1 - idealPairW / availW) * 100);
      }
      return dedupeTargets(targets, 20, 80);
    }
    if (axis === "rows" && count > 2) {
      const availH = boundsHeight - DIVIDER_SIZE_PX;
      if (availH <= 1 || boundsWidth <= 1) return [];
      const leftPairW = Math.max(1, (boundsWidth - DIVIDER_SIZE_PX) * (split.columns / 100));
      const rightPairW = Math.max(1, (boundsWidth - DIVIDER_SIZE_PX) * (1 - split.columns / 100));
      for (let i = 0; i < Math.min(count, videoAspects.length); i++) {
        const pairW = i % 2 === 0 ? leftPairW : rightPairW;
        const c = shareOf(i);
        const videoW = Math.max(160, Math.min(pairW - DIVIDER_SIZE_PX - 220, (pairW - DIVIDER_SIZE_PX) * c));
        const idealH = videoW / videoAspects[i]!;
        if (idealH < 200 - 0.5 || idealH > availH - 200 + 0.5) continue;
        targets.push(i < 2 ? (idealH / availH) * 100 : (1 - idealH / availH) * 100);
      }
      return dedupeTargets(targets, 20, 80);
    }
  }

  return [];
}

/**
 * Build the affine VideoSnapTarget profile sent to native Windows WM_SIZING
 * so resizing the outer app window snaps smoothly to zero-letterbox boundaries
 * for the currently playing CHZZK stream(s).
 */
export function buildWindowResizeSnapProfile(params: {
  active: boolean;
  privacy: boolean;
  chromeX: number;
  chromeY: number;
  chatHidden: boolean;
  appliedMode: "paired" | "chats";
  arrangement: "channels" | "grouped";
  direction: "horizontal" | "vertical";
  horizontalSharePct: number;
  verticalSharePct: number;
  channelCount: number;
  videoAspects: readonly number[];
  videoSplit: PaneSplitState;
  pairSplit: PaneSplitState;
  channelColumnShares: readonly number[];
  windowHeight: number;
}): WindowResizeSnapProfilePayload | null {
  const {
    active,
    privacy,
    chromeX,
    chromeY,
    chatHidden,
    appliedMode,
    arrangement,
    direction,
    horizontalSharePct,
    verticalSharePct,
    channelCount,
    videoAspects,
    videoSplit,
    pairSplit,
    channelColumnShares,
    windowHeight,
  } = params;

  if (!active || privacy || videoAspects.length === 0) return null;
  const cx = Math.max(0, chromeX);
  const cy = Math.max(0, chromeY);
  const count = videoAspects.length;
  const targets: VideoSnapTargetPayload[] = [];

  // Paired channels-side-by-side layout (2..4 channels, each video beside its chat).
  if (appliedMode === "paired" && channelCount > 1 && arrangement === "channels") {
    const colShare = pairSplit.columns / 100;
    const rowShare = pairSplit.rows / 100;
    const rows = count > 2 ? 2 : 1;
    for (let i = 0; i < count; i++) {
      const outerX = i % 2 === 0 ? colShare : 1 - colShare;
      const outerY = rows === 1 ? 1 : i < 2 ? rowShare : 1 - rowShare;
      const innerX = chatHidden ? 1 : (channelColumnShares[i] ?? 0.5);
      const scaleX = outerX * innerX;
      const offsetX = chatHidden
        ? cx + DIVIDER_SIZE_PX
        : cx + DIVIDER_SIZE_PX + DIVIDER_SIZE_PX / Math.max(0.1, outerX);
      targets.push({
        scaleX,
        offsetX,
        minW: 160,
        reserveX: chatHidden ? 0 : 220,
        scaleY: outerY,
        offsetY: rows === 1 ? cy : cy + DIVIDER_SIZE_PX,
        minH: 200,
        reserveY: rows === 1 ? 0 : 200,
        aspectRatio: videoAspects[i]!,
      });
    }
    return { targets };
  }

  // Grouped / single / chats mode (`mado-surfaces`).
  let outerScaleX = 1;
  let outerOffsetX = cx;
  let outerMinX = 160;
  let outerReserveX = 0;

  let outerScaleY = 1;
  let outerOffsetY = cy;
  let outerMinY = 90;
  let outerReserveY = 0;

  if (!chatHidden) {
    if (direction === "horizontal") {
      outerScaleX = horizontalSharePct / 100;
      outerOffsetX = cx + DIVIDER_SIZE_PX;
      outerMinX = channelCount > 1 && appliedMode === "paired" ? 330 : 160;
      outerReserveX = channelCount === 1 ? 160 : 220;
    } else {
      outerScaleY = verticalSharePct / 100;
      outerOffsetY = cy + DIVIDER_SIZE_PX;
      outerMinY = channelCount > 1 && appliedMode === "paired" ? (windowHeight <= 720 ? 90 : 190) : 90;
      outerReserveY = channelCount === 1 ? 200 : 236;
    }
  }

  if (count === 1) {
    targets.push({
      scaleX: outerScaleX,
      offsetX: outerOffsetX,
      minW: chatHidden ? 0 : outerMinX,
      reserveX: outerReserveX,
      scaleY: outerScaleY,
      offsetY: outerOffsetY,
      minH: chatHidden ? 0 : outerMinY,
      reserveY: outerReserveY,
      aspectRatio: videoAspects[0]!,
    });
    return { targets };
  }

  // Multiple videos inside `.mado-lead` LivePaneGrid.
  if (count === 2) {
    const c = videoSplit.columns / 100;
    for (let i = 0; i < 2; i++) {
      const innerX = i === 0 ? c : 1 - c;
      targets.push({
        scaleX: outerScaleX * innerX,
        offsetX: outerOffsetX + DIVIDER_SIZE_PX / Math.max(0.1, outerScaleX),
        minW: 160,
        reserveX: outerReserveX,
        scaleY: outerScaleY,
        offsetY: outerOffsetY,
        minH: outerMinY,
        reserveY: outerReserveY,
        aspectRatio: videoAspects[i]!,
      });
    }
    return { targets };
  }

  if (!chatHidden && direction === "vertical" && windowHeight <= 720) {
    const weights = videoSplit.strip.slice(0, count);
    const sum = weights.reduce((a, b) => a + b, 0) || 1;
    for (let i = 0; i < count; i++) {
      targets.push({
        scaleX: weights[i]! / sum,
        offsetX: cx + (count - 1) * DIVIDER_SIZE_PX,
        minW: 160,
        reserveX: 0,
        scaleY: outerScaleY,
        offsetY: outerOffsetY,
        minH: outerMinY,
        reserveY: outerReserveY,
        aspectRatio: videoAspects[i]!,
      });
    }
    return { targets };
  }

  const c = videoSplit.columns / 100;
  const r = videoSplit.rows / 100;
  for (let i = 0; i < count; i++) {
    const innerX = i % 2 === 0 ? c : 1 - c;
    const innerY = i < 2 ? r : 1 - r;
    targets.push({
      scaleX: outerScaleX * innerX,
      offsetX: outerOffsetX + DIVIDER_SIZE_PX / Math.max(0.1, outerScaleX),
      minW: 160,
      reserveX: outerReserveX,
      scaleY: outerScaleY * innerY,
      offsetY: outerOffsetY + DIVIDER_SIZE_PX / Math.max(0.1, outerScaleY),
      minH: 90,
      reserveY: outerReserveY,
      aspectRatio: videoAspects[i]!,
    });
  }
  return { targets };
}
