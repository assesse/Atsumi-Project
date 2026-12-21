import { useCallback, useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import "./MobileConnection.css";

type Device = { id: string; name: string };
type LinkState = {
  running: boolean;
  legacy?: boolean;
  address?: string | null;
  discoverable?: boolean;
  devices: Device[];
  pending: (Device & { code: string })[];
  accepting: boolean;
  confirming?: boolean;
  qr?: string;
  until?: number;
  qrUntil?: number;
  startup?: { enabled: boolean; disabledByWindows: boolean; needsRepair: boolean };
};
type Operation = "start" | "stop" | "info" | "accept" | "cancel" | "qr" |
  "allow" | "deny" | "revoke" | "enable" | "disable";

function request(operation: Operation, id?: string) {
  return invoke<LinkState>("mobile_library_manage", { operation, id });
}

export function MobileConnection({ active }: { active: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const [state, setState] = useState<LinkState>();
  const [qr, setQR] = useState<{ src: string; until: number }>();
  const [confirm, setConfirm] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);
  const pending = useRef(false);
  const accepting = useRef(false);
  const run = useCallback(async (op: Operation, id?: string) => {
    if (pending.current && op === "info") return;
    const rev = ++seq.current;
    pending.current = true;
    if (op !== "info") setBusy(true);
    try {
      const next = await request(op, id);
      if (rev !== seq.current) {
        if (op === "accept" || op === "qr") void request("cancel").catch(() => {});
        return;
      }
      setError("");
      setState(old => ({ ...next, startup: next.startup ?? old?.startup }));
      if (op !== "info") setConfirm(undefined);
      if (next.qr && next.until) setQR({ src: next.qr, until: next.until });
      else if (op === "cancel" || !next.running || !next.address || op === "accept") setQR(undefined);
      else setQR(old => old && next.qrUntil === old.until && old.until > Date.now() ? old : undefined);
      accepting.current = next.accepting || Boolean(next.qrUntil);
    } catch (e) {
      if (rev === seq.current) setError(String(e));
    } finally {
      if (rev === seq.current) { pending.current = false; setBusy(false); }
    }
  }, []);
  useEffect(() => {
    if (!active) setExpanded(false);
    if (!active || !expanded) return;
    void run("info");
    return () => {
      ++seq.current;
      pending.current = false;
      if (accepting.current) void request("cancel").catch(() => {});
      accepting.current = false;
      setQR(undefined); setState(undefined); setBusy(false); setConfirm(undefined); setError("");
    };
  }, [active, expanded, run]);
  const watching = state?.accepting || state?.confirming || !!qr || (state?.running && !state.address && !state.legacy);
  useEffect(() => {
    if (!active || !expanded || !watching) return;
    const t = window.setInterval(() => void run("info"), 1500);
    return () => clearInterval(t);
  }, [active, expanded, watching, run]);
  if (!isTauri()) return null;
  const status = !state ? "상태 확인 중" : state.legacy ? "이전 버전 실행 중" :
    !state.running ? "꺼짐" : state.address ? "공유 중" : "네트워크 대기 중";
  const enrolling = state?.accepting || !!qr;
  return (
    <section className="settings-group mobile-link" hidden={!active} aria-labelledby="mobile-link-title">
      <div className="mobile-link-row">
        <h3 id="mobile-link-title">모바일 연결</h3>
        <button type="button" className="text-button" aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}>{expanded ? "접기" : "연결 관리"}</button>
      </div>
      {expanded && <>
        <div className="mobile-link-row">
          <span><span className={"mobile-link-dot" + (state?.address ? " on" : "")} />PC 보관함 · {status}</span>
          <button type="button" className="text-button" disabled={busy}
            onClick={() => void run("info")}>새로 고침</button>
          {state && <button type="button" disabled={busy}
            className={state.running ? "text-button" : "text-button mobile-link-primary"}
            onClick={() => void run(state.running ? "stop" : "start")}>{state.running ? "공유 중지" : "공유 시작"}</button>}
        </div>
        {state?.legacy && <p>기존 공유를 중지하고 다시 시작하면 등록된 휴대폰을 그대로 이용할 수 있습니다.</p>}
        {state?.startup && <div className="mobile-link-row">
          <span>Windows 로그인 시 보관함 공유 시작</span>
          <label className="setting-checkbox"><input type="checkbox" role="switch" disabled={busy}
            aria-label="Windows 로그인 시 보관함 공유 시작" checked={state.startup.enabled}
            onChange={e => void run(e.currentTarget.checked ? "enable" : "disable")} /></label>
        </div>}
        {state?.startup?.disabledByWindows && <p>Windows 시작 앱에서 모바일 보관함을 허용해 주세요.</p>}
        {state?.startup?.needsRepair && <p>실행 위치가 바뀌었습니다. 자동 시작을 껐다가 켜 주세요.</p>}
        {state?.running && !state.legacy && <>
          <div className="mobile-link-row">
            <strong>등록된 휴대폰 {state.devices.length}대</strong>
            {enrolling ? <button type="button" className="text-button" disabled={busy} onClick={() => void run("cancel")}>추가 취소</button> :
              <button type="button" className="text-button mobile-link-primary" disabled={!state.address || busy || state.confirming} onClick={() => void run("accept")}>휴대폰 추가</button>}
          </div>
          {state.confirming && <p role="status">휴대폰에서 연결을 확인하고 있습니다.</p>}
          {enrolling && <div className="mobile-link-join">
            <div className="mobile-link-row">
              <span>{qr ? "휴대폰에서 PC 연결 → QR 코드 스캔" : "휴대폰에서 PC 연결을 누르고 이 PC를 선택하세요."}</span>
              {!qr && <button type="button" className="text-button" disabled={busy} onClick={() => void run("qr")}>QR 코드 보기</button>}
            </div>
            {qr && <img alt="2분간 한 번만 사용할 수 있는 연결 QR 코드" src={qr.src} />}
            {state.pending.length > 0 && <p>두 화면의 번호가 같을 때만 승인하세요.</p>}
            {state.pending.map(d => <div key={d.id} className="mobile-link-row">
              <span>{d.name}</span><strong className="mobile-link-code">{d.code.slice(0,3)} {d.code.slice(3)}</strong>
              <button type="button" className="text-button" disabled={busy} onClick={() => void run("deny",d.id)}>거절</button>
              <button type="button" className="text-button mobile-link-primary" disabled={busy} onClick={() => void run("allow",d.id)}>승인</button>
            </div>)}
          </div>}
          {state.devices.map(d => <div className="mobile-link-row" key={d.id}>
            <span>{d.name} · {d.id.slice(-4).toUpperCase()}</span>
            {confirm === d.id ? <>
              <span>다시 등록해야 합니다.</span>
              <button type="button" className="text-button" disabled={busy} onClick={() => setConfirm(undefined)}>취소</button>
              <button type="button" className="text-button mobile-link-danger" disabled={busy} onClick={() => void run("revoke",d.id)}>등록 해제</button>
            </> : <button type="button" disabled={busy} className="text-button" onClick={() => setConfirm(d.id)}>해제</button>}
          </div>)}
        </>}
        {error && <p role="alert">{error}</p>}
      </>}
    </section>
  );
}
