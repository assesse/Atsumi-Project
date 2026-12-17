import { useEffect, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { FluentIcon } from "./FluentIcon";
import "./WorkspaceSearch.css";

/** Inputs, suggestions and options stay with their provider. The outline belongs to the field. */
export function WorkspaceSearchField({ children }: { children: ReactNode }) {
  const field = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey ||
          !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f" || document.fullscreenElement) return;
      const input = field.current?.querySelector<HTMLInputElement>("input:not(:disabled)");
      if (!input?.getClientRects().length || input.closest("[hidden], [inert], [aria-hidden=true]")) return;
      if (event.target instanceof Element && event.target.closest("video, audio, iframe, [contenteditable=true], [role=menu]")) return;
      if ([...document.querySelectorAll('dialog[open], [role=dialog], [role=alertdialog], [role=menu]')]
        .some(el => el.getClientRects().length && !el.closest('[hidden], [inert], [aria-hidden=true]'))) return;
      event.preventDefault();
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  return <div ref={field} className="search-box workspace-search-field">
    <FluentIcon glyph="\uE721" />
    {children}
  </div>;
}

export function NoSearchMatches({ label, clear }: { label: string; clear(): void }) {
  return <div className="workspace-no-matches" role="status">
    <span>{label}</span>
    <button type="button" className="secondary-button" onClick={clear}>검색 지우기</button>
  </div>;
}

const symbols = { search: "\uE721", cancel: "\uE711", web: "\uE774", home: "\uE80F", refresh: "\uE72C" };

type SearchActionProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  action?: keyof typeof symbols;
  label?: string;
  pending?: boolean;
};

export function WorkspaceSearchAction({
  action = "search", label = "검색", pending, type = "button", title = label, ...props
}: SearchActionProps) {
  const primary = action !== "home" && action !== "refresh";
  return <button {...props} type={type} title={title} aria-label={props["aria-label"] ?? label}
    className={`icon-button workspace-search-action${primary ? " primary-soft" : ""}`}
    aria-busy={pending || undefined}>
    {pending ? <span className="spinner" aria-hidden="true" /> :
      <span className="fluent" data-symbol={symbols[action]} aria-hidden="true" />}
    <span className="sr-only">{label}</span>
  </button>;
}
