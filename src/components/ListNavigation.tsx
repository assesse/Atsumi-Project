import { useEffect, useRef, useState, type ReactNode } from "react";
import "./ListNavigation.css";

type ListPagerProps = {
  page: number;
  onPageChange: (page: number) => void;
  ariaLabel: string;
  className?: string;
  busy?: boolean;
  previousLabel?: string;
  nextLabel?: string;
} & (
  | { totalPages: number; pageLimit?: number; hasMore?: never }
  | { totalPages?: never; pageLimit: number; hasMore: boolean }
);

export function ListPager({
  page, totalPages, pageLimit, hasMore, onPageChange, ariaLabel, className = "",
  busy = false, previousLabel, nextLabel,
}: ListPagerProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const cancelBlur = useRef(false);
  // The server limit constrains requests, but is not the result count.
  const ceiling = Math.min(pageLimit ?? Infinity, totalPages ?? (hasMore ? Infinity : page));
  useEffect(() => { setDraft(null); }, [page, busy, ceiling, ariaLabel]);

  if (page <= 1 && ceiling <= 1) return null;

  const change = (target: number) => {
    setDraft(null);
    if (!busy && target !== page) onPageChange(target);
  };
  const commit = () => {
    if (draft === null) return;
    const parsed = Number(draft);
    if (!draft.trim() || !Number.isFinite(parsed)) return setDraft(null);
    change(Math.min(ceiling, Math.max(1, Math.floor(parsed))));
  };

  return (
    <nav className={`pager list-pager ${className}`.trim()} aria-label={ariaLabel} aria-busy={busy}>
      <button type="button" aria-label={previousLabel} disabled={busy || page <= 1}
        onClick={() => change(page - 1)}>이전</button>
      <div className="pager-page-form">
        <input
          className="pager-page-input"
          type="number"
          inputMode="numeric"
          min={1}
          max={ceiling}
          step={1}
          value={draft ?? String(page)}
          disabled={busy}
          aria-label={`${ariaLabel} 번호 직접 입력`}
          onChange={event => setDraft(event.currentTarget.value)}
          onFocus={event => event.currentTarget.select()}
          onBlur={event => {
            // Clicking an adjacent navigation button must issue a single request.
            if (cancelBlur.current || (event.relatedTarget instanceof HTMLButtonElement &&
              event.currentTarget.closest("nav")?.contains(event.relatedTarget))) {
              setDraft(null);
            } else {
              commit();
            }
          }}
          onKeyDown={event => {
            if (event.key === "Enter") {
              event.preventDefault();
              commit();
            } else if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              cancelBlur.current = true;
              setDraft(null);
              event.currentTarget.blur();
              cancelBlur.current = false;
            }
          }}
        />
        {totalPages !== undefined && <span className="pager-page-total" aria-hidden="true">/ {totalPages}</span>}
        <span className="sr-only" aria-live="polite">현재 {page}{totalPages !== undefined && ` / ${totalPages}`}</span>
      </div>
      <button type="button" aria-label={nextLabel} disabled={busy || page >= ceiling}
        onClick={() => change(page + 1)}>다음</button>
      {busy && <span className="pager-busy" role="status">불러오는 중</span>}
    </nav>
  );
}

type LoadMoreProps = {
  onClick: () => void;
  busy?: boolean;
  disabled?: boolean;
  onCancel?: () => void;
  retry?: boolean;
  ariaLabel?: string;
  count?: ReactNode;
  label?: string;
  className?: string;
};

/** Append in place. A provider that supports cancelling keeps the same button. */
export function LoadMoreButton({
  onClick, onCancel, disabled, busy = false, retry = false, ariaLabel, count, label = "더 보기", className = "",
}: LoadMoreProps) {
  const caption = busy ? (onCancel ? "취소" : "불러오는 중") : retry ? "다시 시도" : label;
  return (
    <button type="button" className={`list-more ${className}`.trim()}
      disabled={disabled || (busy && !onCancel)} aria-busy={busy}
      aria-label={busy && !onCancel ? caption : ariaLabel}
      onClick={busy && onCancel ? onCancel : onClick}>
      {busy && <span className="spinner" aria-hidden="true" />}
      {caption}{count != null && <span className="list-more-count">{count}</span>}
    </button>
  );
}
