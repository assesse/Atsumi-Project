import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readingDue, type ReadingQueue } from "./readabilityTiming";
import type { ReadingRow } from "./ai";

// Two queue polls without work separate consecutive bursts of short downloads.
const idleDelay = 10_000;
const popupLifetime = 20_000;
const seenKey = "atsumi.overlapAi.readingNotified.v1";
function previous() {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(seenKey) ?? "[]");
    if (Array.isArray(values)) return new Set<string>(values.filter(id => typeof id === "string"));
  } catch { /* Fall back to this session. */ }
  return new Set<string>();
}

type Reminder = {
  rows: ReadingRow[]; queue: ReadingQueue | null; lead: number;
  request: number; hidden: boolean; blocked: boolean; busy: boolean;
};

export function useReadabilityPopup({ rows, queue, lead, request, hidden, blocked, busy }: Reminder) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const [seen, setSeen] = useState(previous);
  const requested = useRef(request);
  const notifiedWhileDownloading = useRef(false);
  const active = queue ? queue.globalActive > 0 : null;
  const due = readingDue(queue, lead);
  const ids = useMemo(() => JSON.stringify(rows.map(row => row.candidateId).sort()), [rows]);
  const fresh = rows.some(row => !seen.has(row.candidateId));

  const remember = useCallback(() => {
    if (ids === "[]") return;
    setSeen(new Set<string>(JSON.parse(ids)));
    try { localStorage.setItem(seenKey, ids); } catch { /* Keep the in-memory copy. */ }
  }, [ids]);
  const dismiss = useCallback(() => {
    remember();
    setOpen(false);
    setHover(false);
    setFocused(false);
  }, [remember]);

  useEffect(() => {
    if (request === requested.current) return;
    requested.current = request;
    if (active) notifiedWhileDownloading.current = true;
    setOpen(true);
  }, [request, active]);

  useEffect(() => {
    if (open && active) notifiedWhileDownloading.current = true;
    if (hidden || !open) { setHover(false); setFocused(false); }
    if (ids === "[]" && !blocked) setOpen(false);
  }, [hidden, active, open, ids, blocked]);

  // No second prompt for late arrivals in an already announced download run.
  // Keep them accessible through Activity even after the popup has expired.
  useEffect(() => {
    if (active !== false || !notifiedWhileDownloading.current) return;
    const timer = window.setTimeout(() => {
      notifiedWhileDownloading.current = false;
      remember();
    }, idleDelay);
    return () => window.clearTimeout(timer);
  }, [active, remember]);

  useEffect(() => {
    if (!fresh || hidden || blocked || busy || open || !due || notifiedWhileDownloading.current) return;
    const timer = window.setTimeout(() => {
      if (active) notifiedWhileDownloading.current = true;
      setOpen(true);
    }, active ? 0 : idleDelay);
    return () => window.clearTimeout(timer);
  }, [active, fresh, hidden, blocked, busy, open, due, ids]);

  useEffect(() => {
    if (!open || hidden || hover || focused || busy || blocked) return;
    const timer = window.setTimeout(dismiss, popupLifetime);
    return () => window.clearTimeout(timer);
  }, [open, hidden, hover, focused, busy, blocked, dismiss]);

  return { open, dismiss, setHover, setFocused };
}
