import { useEffect, useRef, useState } from "react";
import { credentialProvider, loadAiView, notifyAiSettings, overlapAi, saveAiModel, saveImageBudget, validLimit, type AiSettings } from "../downloadOverlap/ai";
import { FluentIcon } from "./FluentIcon";

export function OverlapAiSettings() {
  const [model, setModel] = useState(() => loadAiView().options.model);
  const [budget, setBudget] = useState(() => String(loadAiView().options.images));
  const valid = validLimit(Number(budget));
  const [catalog, setCatalog] = useState<AiSettings>();
  const [refresh, reload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const selected = catalog?.models.find(item => item.id === model);
  const registered = catalog?.keys.includes(model);
  const locked = saving || !!catalog?.running;

  useEffect(() => {
    let active = true;
    let timer: number;
    const read = async () => {
      try {
        const next = await overlapAi.settings();
        if (!active) return;
        setCatalog(next);
        if (next.running) timer = window.setTimeout(read, 1500);
      } catch {
        if (active) setError("모델과 키 등록 상태를 확인하지 못했습니다.");
      }
    };
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [refresh]);

  const changeKey = async (remove: boolean) => {
    if (locked || !selected || !input.current) return;
    const key = input.current.value.trim();
    if (!remove && !key) { input.current.focus(); return; }
    input.current.value = "";
    setSaving(true);
    setError("");
    try {
      await overlapAi.key(model, remove ? null : key);
      // A key change invalidates the current preview, even if this
      // dialog was closed before Windows finished protecting the secret.
      notifyAiSettings(model);
      setCatalog(undefined);
      reload(n => n + 1);
    } catch {
      setError("키를 변경하지 못했습니다. 키 형식과 Windows 사용자 권한을 확인하세요.");
    } finally { setSaving(false); }
  };
  const provider = selected && credentialProvider[selected.provider];
  return <>
    <div className="setting-row ai-model" id="settings-overlap-ai" tabIndex={-1}>
      <div><strong>판본 분석 AI 모델</strong>
        <span>{catalog?.running ? "분석 중 · 완료 후 변경 가능" : selected?.provider === "Google" ? "무료 등급은 전송 내용을 제품 개선에 사용할 수 있습니다." : "차이 페이지와 가독성 비교에 사용"}</span>
      </div>
      {catalog ? <div className="settings-select-control">
        <select aria-label="AI 모델" value={selected?.id ?? ""} disabled={locked}
          onChange={event => {
            const id = event.target.value;
            if (!catalog.models.some(item => item.id === id)) return;
            if (input.current) input.current.value = "";
            if (!saveAiModel(id)) { setError("모델 선택을 저장하지 못했습니다."); return; }
            setModel(id);
            setError("");
          }}>
          {!selected && <option value="" disabled>모델을 다시 선택하세요</option>}
          {Array.from(new Set(catalog.models.map(item => item.provider))).map(company =>
            <optgroup key={company} label={company}>
              {catalog.models.filter(item => item.provider === company).map(item =>
                <option key={item.id} value={item.id}>{item.name} · {item.tier}</option>)}
            </optgroup>)}
        </select>
        <FluentIcon glyph="\uE70D" />
      </div> : error ? <button type="button" className="text-button" onClick={() => { setError(""); reload(n => n + 1); }}>다시 시도</button>
        : <span role="status">불러오는 중…</span>}
    </div>
    {selected && <div className="setting-row ai-credential" key={model}>
      <div><strong>{provider} API 키</strong>
        <span role="status">{registered ? "등록됨" : "등록 필요"} · 회사별 Windows 계정 암호화</span>
      </div>
      <div className="ai-key">
        <input type="password" aria-label={"회사별 API 키 · " + provider} placeholder={registered ? "새 키로 교체" : provider + " 키 입력"}
          ref={input} autoComplete="off" spellCheck={false} disabled={locked} maxLength={512}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void changeKey(false);
            }
          }} />
        <button type="button" className="mini-command" disabled={locked} onClick={() => void changeKey(false)}>저장</button>
        {registered && <button type="button" className="mini-command" disabled={locked} onClick={() => void changeKey(true)}>키 삭제</button>}
      </div>
    </div>}
    <div className="setting-row ai-budget">
      <div><strong>분석당 총 장수</strong>
        {valid ? <span>가독성 샘플 포함 · 활동 기록에서 이번 범위 조절</span>
          : <span role="alert">1 이상의 정수를 입력하세요.</span>}
      </div>
      <label>
        <input type="number" aria-label="분석당 총 장수" min="1" step="1"
          value={budget} disabled={locked} aria-invalid={!valid}
          onChange={event => {
            const value = event.currentTarget.value;
            setBudget(value);
            if (!validLimit(Number(value))) return;
            setError(saveImageBudget(Number(value)) ? "" : "장수를 저장하지 못했습니다.");
          }}
          onBlur={() => setBudget(String(loadAiView().options.images))} />
        장
      </label>
    </div>
    <div className="setting-row">
      <div><strong>AI 요청·응답 기록</strong><span>분석 근거와 사용량 확인</span></div>
      <button type="button" className="text-button" onClick={() => void overlapAi.openLogs()
        .catch(() => setError("로그 폴더를 열지 못했습니다."))}>
        <FluentIcon glyph="\uE8B7" />로그 폴더
      </button>
    </div>
    {error && <p role="alert" className="maintenance-message">{error}</p>}
  </>;
}
