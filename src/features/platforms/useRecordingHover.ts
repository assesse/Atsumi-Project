import { useCallback, useLayoutEffect, useRef, useState, type PointerEvent } from 'react';

// Pointer previews never write the user's explicit expansion preference.
export function useRecordingHover(scope: string, enabled: boolean) {
  const [key, setKey] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hold = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const reset = useCallback(() => { hold(); setKey(null); }, [hold]);
  useLayoutEffect(() => { reset(); return hold; }, [scope, enabled, reset, hold]);

  const leave = () => {
    hold();
    if (key) timer.current = setTimeout(reset, 230);
  };
  const badge = (id: string) => ({
    onPointerEnter(event: PointerEvent<HTMLElement>) {
      if (!enabled || event.pointerType === 'touch') return;
      hold();
      if (key !== id) timer.current = setTimeout(() => setKey(id), 160);
    },
    onPointerLeave: leave,
    onPointerCancel: reset,
  });
  return { key: enabled ? key : null, reset, badge, panel: { onPointerEnter: hold, onPointerLeave: leave } };
}
