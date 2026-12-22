import { useCallback, useEffect, useRef, useState } from "react";
import { loadAiView, overlapAi, type DownloadQuote } from "./ai";

// Native storage owns the eligible review IDs. A wake-up must never turn the
// current history list into a paid scope, even after closing and reopening.
export function useDownloadAi(enabled: boolean, idle: boolean, inventory: string,
  evidence: number, notify: (message: string) => void) {
  const [run, setRun] = useState(0);
  const [quote, setQuote] = useState<DownloadQuote>();
  const [settingsVersion, setSettingsVersion] = useState(0);
  const previous = useRef(false);
  const version = useRef(0);
  const toast = useRef(notify);
  toast.current = notify;

  const request = useCallback(async (decision?: { token: string; approve: boolean }) => {
    const current = ++version.current;
    try {
      const options = loadAiView().options;
      const result = await (decision ? overlapAi.downloads(options, decision) : overlapAi.downloads(options));
      if (current !== version.current) return;
      if (result && "token" in result) setQuote(result);
      else if (result) setRun(value => value + 1);
    } catch (error) {
      if (current === version.current) toast.current(typeof error === "string" ? error : "새 판본을 자동 분석하지 못했습니다.");
    }
  }, []);

  useEffect(() => {
    const refresh = () => setSettingsVersion(v => v + 1);
    window.addEventListener("atsumi-overlap-ai-options", refresh);
    return () => window.removeEventListener("atsumi-overlap-ai-options", refresh);
  }, []);

  useEffect(() => {
    if (previous.current && !enabled) {
      void overlapAi.downloads(null).catch(() => toast.current("자동 분석 중단 상태를 확인해 주세요."));
    }
    previous.current = enabled;
    setQuote(undefined);
    if (!enabled || !idle) return;
    // Also runs on the first idle snapshot after launch, even without a new download.
    const timer = window.setTimeout(() => void request(), 900);
    return () => {
      version.current++;
      window.clearTimeout(timer);
    };
  }, [enabled, idle, inventory, evidence, settingsVersion, request]);

  const answer = useRef<string | undefined>(undefined);
  function respond(approve: boolean) {
    if (!enabled || !idle || !quote || answer.current === quote.token) return;
    answer.current = quote.token;
    setQuote(undefined);
    void request({ token: quote.token, approve }).finally(() => {
      if (answer.current === quote.token) answer.current = undefined;
    });
  }
  return { run, quote: enabled && idle ? quote : undefined, respond };
}
