import { ToastSlot } from "../app/ToastStack";
import { usd, type DownloadQuote } from "./ai";

export function DownloadAiNotice({ quote, respond }: {
  quote?: DownloadQuote;
  respond: (approve: boolean) => void;
}) {
  if (!quote) return null;
  const cost = quote.usd > 1 && quote.usd < 1.005 ? "$1.00 초과" : usd(quote.usd);
  return <ToastSlot>
    <div className="download-ai-notice" role="group" aria-label="AI 분석 승인" aria-live="polite">
      <span>AI 분석 예상 <strong>{cost}</strong></span>
      <button type="button" onClick={() => respond(false)}>건너뛰기</button>
      <button type="button" className="approve" onClick={() => respond(true)}>승인</button>
    </div>
  </ToastSlot>;
}
