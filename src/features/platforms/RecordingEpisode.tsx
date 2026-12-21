import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./RecordingEpisode.css";

type Props = {
  provider: "chzzk" | "soop" | "youtube"; channel: string; job?: string | null;
  status?: string; enabled?: boolean; disabled?: boolean; count?: number;
};

export function RecordingEpisode({ provider, channel, job, status, enabled, disabled, count }: Props) {
  const [pending, setPending] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const resume = status === "skipped";
  if (!enabled || (!resume && (!job || status !== "recording" || (count ?? 1) > 1))) return null;
  const confirmStop = !resume && confirming === job;
  async function apply() {
    if (!resume && !confirmStop) { setConfirming(job!); return; }
    setPending(true);
    try {
      await invoke("live_recording_episode", { platform:provider, channel, resume, job:resume ? null : job });
    } catch (error) {
      window.alert(typeof error === "string" ? error : "녹화 상태를 새로고침해 주세요.");
    } finally { setPending(false); setConfirming(null); }
  }
  return <button type="button" className="live-episode" disabled={disabled || pending}
    onClick={() => void apply()} onBlur={() => setConfirming(null)}
    onKeyDown={event => { if (event.key === "Escape") setConfirming(null); }}
    title={resume ? "이번 방송의 자동 녹화를 재개합니다" : "현재까지 저장하고 이번 방송만 중지합니다. 다음 방송 예약은 유지됩니다."}
  >{pending ? "처리 중" : resume ? "재개" : confirmStop ? "중지 확인" : "이번만 중지"}</button>;
}
