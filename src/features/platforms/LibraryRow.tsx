import { useEffect, useId, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { useRecordingPreview } from './useRecordingPreview';
import './LibraryRow.css';

type ReadPreview = (id: string) => Promise<string | null>;
const pending: (() => Promise<void>)[] = [];
let running = 0;
function pump() {
  while (running < 2 && pending.length) {
    running++;
    void pending.shift()!().finally(() => { running--; pump(); });
  }
}

// A row reads just one representative, only when visible. Closing the library releases the image.
export function LibraryCover({ id, read, duration, provider, paused }: {
  id: string; read?: ReadPreview; duration: string; provider: 'chzzk' | 'youtube' | 'soop'; paused?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const scene = useRecordingPreview(ref, provider, id, !!read && !paused);
  const [frame, setFrame] = useState<{ id: string; data: string }>();
  useEffect(() => {
    setFrame(undefined);
    if (!read) return;
    let gone = false, requested = false;
    const request = async () => {
      if (gone) return;
      try {
        const data = await read(id);
        if (!gone && data?.startsWith('data:image/jpeg;base64,')) setFrame({ id, data });
      } catch { /* Missing or incomplete files still have a selectable row. */ }
    };
    const start = () => {
      if (requested || gone) return;
      requested = true;
      pending.push(request); pump();
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); start(); }
    }, { rootMargin: '120px' });
    if (observer && ref.current) observer.observe(ref.current); else start();
    return () => {
      gone = true; observer?.disconnect();
      const index = pending.indexOf(request);
      if (index !== -1) pending.splice(index, 1);
    };
  }, [id, read]);
  return <span className="vault-cover" ref={ref} aria-hidden="true">
    {read && frame?.id === id ? <img alt="" src={frame.data} onError={() => setFrame(undefined)} /> :
      <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" strokeWidth="1.45">
        <rect x="2" y="5" width="20" height="14" rx="3" /><path d="M10 9l5 3-5 3z" fill="currentColor" />
      </svg>}
    {scene && <><img alt="" className="vault-scene" src={scene.src} />
      <i className="vault-timeline"><i style={{ transform: 'scaleX(' + scene.progress + ')' }} /></i></>}
    {(duration || scene) && <span>{scene?.time ?? duration}</span>}
  </span>;
}

export function LibrarySummary({ title, count, bytes, date, state, checked, expandable = false, fileHover }: {
  fileHover?: HTMLAttributes<HTMLSpanElement>;
  title: string; count: number; bytes: string; date: string; state: ReactNode; checked: number; expandable?: boolean;
}) {
  return <>
    <span className="vault-copy"><strong>{title}</strong>
      <span className="vault-meta">{date && <time>{date}</time>}<span>{bytes}</span></span>
    </span>
    <span className="vault-tail">{state}
      <span {...fileHover} className={count === 1 && !checked && !expandable ? "vault-files is-single" : "vault-files"}>{checked ? <b aria-label={checked + '개 선택'}>{checked} / {count} 선택</b> : '파일 ' + count + '개'}
        {expandable && <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg>}
      </span>
    </span>
  </>;
}

/** Keep the grid in place while the user checks files across broadcasts. */
export function SelectionPanel({ count, children }: { count: number; children: ReactNode }) {
  const panel = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || document.querySelector('dialog[open],[aria-modal=true]')) return;
      event.preventDefault(); event.stopPropagation();
      setOpen(false); trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open]);
  return <div ref={root} className="vault-selection-panel">
    <button type="button" ref={trigger} aria-label="선택한 파일 확인" aria-controls={panel}
      aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span role="status">{count}개 선택</span>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m3 6 5 5 5-5" /></svg>
    </button>
    <div id={panel} className="vault-selection-content" hidden={!open}>{children}</div>
  </div>;
}

/** An explicit list remains available when the checked files are behind closed headings. */
export function SelectionReview({ files, disabled, uncheck }: {
  files: { id: string; title: string; info: string; bytes: number }[];
  disabled: boolean;
  uncheck(id: string): void;
}) {
  const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const total = bytes >= 1e9 ? (bytes / 1e9).toFixed(2) + ' GB' : (bytes / 1e6).toFixed(1) + ' MB';
  return <aside className="vault-review" aria-label="선택 파일 확인">
    <div><strong>선택한 파일 {files.length}개</strong><span>{total}</span></div>
    <ul>{files.map(file => <li key={file.id}>
      <div><strong title={file.title}>{file.title}</strong><small>{file.info}</small></div>
      <button type="button" disabled={disabled} title="선택에서 빼기" aria-label={file.title + ' 선택에서 빼기'} onClick={() => uncheck(file.id)}>
        <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M5 5l10 10M15 5 5 15" />
        </svg>
      </button>
    </li>)}</ul>
  </aside>;
}
