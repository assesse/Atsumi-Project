import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { GalleryIdBounds } from "../api/contracts";
import { FluentIcon } from "./FluentIcon";
import {
  formatGalleryIdRangeBadge,
  formatGalleryIdRangeTitle,
  normalizeGalleryIdRange,
  parseGalleryIdInput,
  type GalleryIdRange,
} from "../search/galleryIdRange";
import "./GalleryIdRangeControl.css";

type Props = {
  range: GalleryIdRange;
  bounds: GalleryIdBounds | null;
  boundsLoading?: boolean;
  disabled?: boolean;
  onOpen?: () => void;
  onDraftRange: (range: GalleryIdRange) => void;
  onApplyRange: (range: GalleryIdRange) => void;
};

function sliderStepForSpan(span: number): number {
  if (span >= 1_000_000) return 10_000;
  if (span >= 100_000) return 1_000;
  if (span >= 10_000) return 100;
  if (span >= 1_000) return 10;
  return 1;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function GalleryIdRangeControl({
  range,
  bounds,
  boundsLoading = false,
  disabled = false,
  onOpen,
  onDraftRange,
  onApplyRange,
}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const minInput = useRef<HTMLInputElement>(null);
  const headingId = useId();
  const [open, setOpen] = useState(false);
  const [minText, setMinText] = useState(range.min !== undefined ? String(range.min) : "");
  const [maxText, setMaxText] = useState(range.max !== undefined ? String(range.max) : "");

  useEffect(() => {
    setMinText(range.min !== undefined ? String(range.min) : "");
    setMaxText(range.max !== undefined ? String(range.max) : "");
  }, [range.max, range.min]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!host.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setOpen(false);
      window.requestAnimationFrame(() => trigger.current?.focus());
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const badge = formatGalleryIdRangeBadge(range);
  const title = formatGalleryIdRangeTitle(range);
  const hasRange = range.min !== undefined || range.max !== undefined;

  const commitText = (nextMinText: string, nextMaxText: string, applyNow: boolean) => {
    setMinText(nextMinText);
    setMaxText(nextMaxText);
    const parsedMin = parseGalleryIdInput(nextMinText);
    const parsedMax = parseGalleryIdInput(nextMaxText);
    const nextRange = normalizeGalleryIdRange({ min: parsedMin, max: parsedMax });
    if (applyNow) {
      onApplyRange(nextRange);
      setOpen(false);
    } else {
      onDraftRange(nextRange);
    }
  };

  const applyAndClose = (nextRange: GalleryIdRange) => {
    const normalized = normalizeGalleryIdRange(nextRange);
    setMinText(normalized.min !== undefined ? String(normalized.min) : "");
    setMaxText(normalized.max !== undefined ? String(normalized.max) : "");
    onApplyRange(normalized);
    setOpen(false);
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    commitText(minText, maxText, true);
  };

  const slider = useMemo(() => {
    if (!bounds || bounds.maxId <= bounds.minId) return null;
    const span = bounds.maxId - bounds.minId;
    const step = sliderStepForSpan(span);
    const rawMin = range.min !== undefined ? clamp(range.min, bounds.minId, bounds.maxId) : bounds.minId;
    const rawMax = range.max !== undefined ? clamp(range.max, bounds.minId, bounds.maxId) : bounds.maxId;
    const low = Math.min(rawMin, rawMax);
    const high = Math.max(rawMin, rawMax);
    const startPercent = ((low - bounds.minId) / span) * 100;
    const endPercent = ((high - bounds.minId) / span) * 100;
    return { min: bounds.minId, max: bounds.maxId, step, low, high, startPercent, endPercent };
  }, [bounds, range.max, range.min]);

  const presets = useMemo(() => {
    if (!bounds || bounds.maxId <= bounds.minId) return [];
    const span = bounds.maxId - bounds.minId;
    const candidates = [
      { label: "최근 10만", delta: 100_000 },
      { label: "최근 50만", delta: 500_000 },
      { label: "최근 100만", delta: 1_000_000 },
    ];
    return candidates
      .filter((item) => span > item.delta)
      .map((item) => ({
        label: item.label,
        min: Math.max(bounds.minId, bounds.maxId - item.delta),
      }));
  }, [bounds]);

  const toggleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      onOpen?.();
      window.requestAnimationFrame(() => minInput.current?.focus());
    }
  };

  return (
    <div className="menu-anchor id-range-anchor" ref={host}>
      <button
        type="button"
        ref={trigger}
        className={`id-range-button${hasRange ? " is-active" : ""}${open ? " is-open" : ""}`}
        title={title}
        aria-label={hasRange ? title : "갤러리 번호 범위"}
        aria-expanded={open}
        disabled={disabled}
        onClick={toggleOpen}
      >
        <span className="id-range-summary">{badge || "번호 범위"}</span>
        <FluentIcon glyph="\uE70D" />
      </button>
      {open ? (
        <div className="popover id-range-popover" role="dialog" aria-labelledby={headingId}>
          <header className="id-range-header">
            <strong id={headingId}>갤러리 번호 범위</strong>
            <span className="id-range-live-bounds">
              {boundsLoading && !bounds
                ? "최신 범위 확인 중…"
                : bounds
                  ? `#${bounds.minId} ~ #${bounds.maxId}`
                  : "비우면 처음·최신까지"}
            </span>
          </header>

          <div className="id-range-inputs">
            <label className="id-range-field">
              <span>최소</span>
              <input
                ref={minInput}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                aria-label="최소 갤러리 번호"
                placeholder={bounds ? `처음 (${bounds.minId})` : "처음"}
                value={minText}
                onKeyDown={onInputKeyDown}
                onChange={(event) => commitText(event.target.value, maxText, false)}
              />
            </label>
            <span className="id-range-tilde" aria-hidden="true">~</span>
            <label className="id-range-field">
              <span>최대</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="off"
                aria-label="최대 갤러리 번호"
                placeholder={bounds ? `최신 (${bounds.maxId})` : "최신"}
                value={maxText}
                onKeyDown={onInputKeyDown}
                onChange={(event) => commitText(minText, event.target.value, false)}
              />
            </label>
          </div>

          {slider ? (
            <div className="id-range-slider-block">
              <div
                className="id-range-slider"
                style={{
                  "--id-range-start": `${slider.startPercent}%`,
                  "--id-range-end": `${slider.endPercent}%`,
                } as CSSProperties}
              >
                <div className="id-range-slider-track" aria-hidden="true">
                  <div className="id-range-slider-fill" />
                </div>
                <input
                  type="range"
                  aria-label="최소 번호 슬라이더"
                  min={slider.min}
                  max={slider.max}
                  step={slider.step}
                  value={slider.low}
                  onChange={(event) => {
                    const value = Math.min(Number(event.target.value), slider.high);
                    const nextMin = value <= slider.min ? undefined : value;
                    const nextRange = normalizeGalleryIdRange({ min: nextMin, max: range.max });
                    setMinText(nextRange.min !== undefined ? String(nextRange.min) : "");
                    onDraftRange(nextRange);
                  }}
                />
                <input
                  type="range"
                  aria-label="최대 번호 슬라이더"
                  min={slider.min}
                  max={slider.max}
                  step={slider.step}
                  value={slider.high}
                  onChange={(event) => {
                    const value = Math.max(Number(event.target.value), slider.low);
                    const nextMax = value >= slider.max ? undefined : value;
                    const nextRange = normalizeGalleryIdRange({ min: range.min, max: nextMax });
                    setMaxText(nextRange.max !== undefined ? String(nextRange.max) : "");
                    onDraftRange(nextRange);
                  }}
                />
              </div>
              <div className="id-range-slider-labels">
                <span>{range.min === undefined ? "처음(무제한)" : `#${range.min}`}</span>
                <span>{range.max === undefined ? "최신(무제한)" : `#${range.max}`}</span>
              </div>
            </div>
          ) : null}

          {presets.length ? (
            <div className="id-range-presets" role="group" aria-label="빠른 범위 선택">
              {presets.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className="id-range-preset"
                  onClick={() => applyAndClose({ min: preset.min })}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          ) : null}

          <footer className="id-range-actions">
            <button
              type="button"
              className="text-button"
              disabled={!hasRange && !minText && !maxText}
              onClick={() => applyAndClose({})}
            >
              초기화
            </button>
            <button
              type="button"
              className="text-button primary"
              onClick={() => commitText(minText, maxText, true)}
            >
              적용
            </button>
          </footer>
        </div>
      ) : null}
    </div>
  );
}
