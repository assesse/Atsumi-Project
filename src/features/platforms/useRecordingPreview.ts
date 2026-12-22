import { invoke } from '@tauri-apps/api/core';
import { useLayoutEffect, useState, type RefObject } from 'react';

type Provider = 'chzzk' | 'youtube' | 'soop';
type Batch = { frames: string[]; duration: number; done: boolean };
type Scene = { src: string; time: string; progress: number };
const COUNT = 12;
const DWELL = 400;
const STEP = 700;
let release: (() => void) | undefined;

function timestamp(seconds: number) {
  const pair = (value: number) => String(Math.floor(value) % 60).padStart(2, '0');
  return (seconds >= 3600 ? Math.floor(seconds / 3600) + ':' : '') + pair(seconds / 60) + ':' + pair(seconds);
}

// One owner across all mounted libraries. Only the hovered card retains a sheet.
export function useRecordingPreview(ref: RefObject<HTMLSpanElement | null>, provider: Provider, id: string, enabled: boolean) {
  const [scene, setScene] = useState<Scene>();
  useLayoutEffect(() => {
    const cover = ref.current;
    if (!enabled || !cover) return;
    let cancel: (() => void) | undefined;
    function enter(event: PointerEvent) {
      if (event.pointerType === 'touch' || event.buttons || document.hidden || cancel) return;
      release?.();
      const frames: string[] = [];
      let duration = 0, wanted = 0, previous = -1, lastX = event.clientX;
      let primed = false, stopped = false;
      let load: number, step: number;
      const stop = () => {
        if (stopped) return;
        stopped = true;
        window.clearTimeout(step);
        window.clearTimeout(load);
        window.removeEventListener('blur', stop);
        window.removeEventListener('scroll', stop, true);
        document.removeEventListener('visibilitychange', stop);
        cover?.removeEventListener('pointermove', move);
        if (release === stop) release = undefined;
        cancel = undefined;
        setScene(undefined);
      };
      function show() {
        const index = Math.min(wanted, frames.length - 1);
        if (index < 0 || previous === index) return;
        previous = index;
        const progress = (index + 0.5) / COUNT;
        const seconds = Math.min(duration * progress, Math.max(0, duration - 0.08));
        setScene({ src: 'data:image/jpeg;base64,' + frames[index], progress, time: timestamp(seconds) });
      }
      function advance() {
        wanted = (previous + 1) % COUNT;
        show();
        step = window.setTimeout(advance, STEP);
      }
      function move(e: PointerEvent) {
        if (!primed || !cover || Math.abs(e.clientX - lastX) < 3) return;
        const rect = cover.getBoundingClientRect();
        if (!rect.width) return;
        lastX = e.clientX;
        wanted = Math.max(0, Math.min(COUNT - 1, Math.floor(COUNT * (lastX - rect.left) / rect.width)));
        show();
        window.clearTimeout(step);
        step = window.setTimeout(advance, STEP * 2);
      }
      async function request() {
        primed = true;
        try {
          const batch = await invoke<Batch | null>('recording_preview', { provider, recordingId: id, known: frames.length });
          if (stopped) return;
          if (!batch || !(batch.duration > 0) || frames.length + batch.frames.length > COUNT) return stop();
          duration = batch.duration;
          const first = !frames.length;
          frames.push(...batch.frames);
          show();
          if (first && frames.length) step = window.setTimeout(advance, STEP);
          if (!batch.done && frames.length < COUNT) {
            load = window.setTimeout(request, batch.frames.length ? 400 : 1000);
          } else if (frames.length !== COUNT) stop();
        } catch { stop(); }
      }
      release = cancel = stop;
      window.addEventListener('blur', stop);
      window.addEventListener('scroll', stop, true);
      document.addEventListener('visibilitychange', stop);
      cover?.addEventListener('pointermove', move);
      load = window.setTimeout(request, DWELL);
    }
    const leave = () => cancel?.();
    cover.addEventListener('pointerenter', enter);
    cover.addEventListener('pointerleave', leave);
    cover.addEventListener('pointercancel', leave);
    cover.addEventListener('pointerdown', leave);
    return () => {
      leave();
      cover.removeEventListener('pointerenter', enter);
      cover.removeEventListener('pointerleave', leave);
      cover.removeEventListener('pointercancel', leave);
      cover.removeEventListener('pointerdown', leave);
    };
  }, [enabled, id, provider, ref]);
  return enabled ? scene : undefined;
}
