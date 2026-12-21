import { forwardRef, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import './MediaLibraryControls.css';

const icons = {
  search: 'M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
  folder: 'M3 18V6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2M3 19l3-8h16l-3 9H4Z',
  locate: 'M14 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h5l2 3h8a2 2 0 0 1 2 2V11m-10 6 5-5m-5 0h5v5',
  refresh: 'M20 5v6h-6M4 19v-6h6M20 11a8 8 0 0 0-14-4M4 13a8 8 0 0 0 14 4',
  jobs: 'M3 6l1.5 1.5L7.5 4M11 6h10M3 13l1.5 1.5L7.5 11M11 13h10M4 20h2m5 0h10',
  retry: 'M4 5v6h6m-6 0a8 8 0 1 1 2 7M11 9l5 3-5 3Z',
  delete: 'M3 6h18m-12 0V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7',
  clear: 'M6 6l12 12M18 6 6 18',
  all: 'M4 4h16v16H4ZM8 12l3 3 5-6',
};
type IconProps = ButtonHTMLAttributes<HTMLButtonElement> & { icon: keyof typeof icons; label: string; count?: number };
export const LibraryButton = forwardRef<HTMLButtonElement, IconProps>(function LibraryButton(
  { icon, label, count, className = '', title = label, ...rest }, ref,
) {
  return <button type="button" ref={ref} className={'library-icon ' + className} data-icon={icon}
    aria-label={label} title={title} {...rest}>
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[icon]} /></svg>
    {!!count && <span className="library-icon-count" aria-hidden="true">{count > 99 ? '99+' : count}</span>}
  </button>;
});

export function WorkPanel({ children, count, title = '녹화 작업', icon = 'jobs' }: {
  children: ReactNode; count: number; title?: string; icon?: 'jobs' | 'search';
}) {
  const id = useId(), root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    if (icon === 'search') root.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus();
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('dialog[open], [aria-modal=true]')) return;
      e.preventDefault(); e.stopPropagation(); setOpen(false); trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape, true);
    };
  }, [open, icon]);
  return <div ref={root} className="library-work" data-tool={icon}>
    <LibraryButton icon={icon} label={title} ref={trigger} count={count} aria-expanded={open}
      aria-controls={id} title={count ? title + ' · ' + count + (icon === 'search' ? '개 조건 적용' : '건') : title} onClick={() => setOpen(v => !v)} />
    <section className="library-work-panel" hidden={!open} id={id} aria-label={title}>
      <div className="library-work-heading"><strong>{title}</strong>
        <LibraryButton icon="clear" label={icon === 'search' ? '검색 패널 닫기' : '작업 패널 닫기'} onClick={() => { setOpen(false); trigger.current?.focus(); }} />
      </div>
      {children}
    </section>
  </div>;
}

export function GroupCheck({ selected, total, label, toggle, disabled = false }: {
  selected: number; total: number; label: string; toggle(): void; disabled?: boolean;
}) {
  return <label className="library-tick" title={label} onClick={e => e.stopPropagation()} onDoubleClick={e => e.stopPropagation()}>
    <input type="checkbox" checked={total > 0 && selected === total}
      ref={el => { if (el) el.indeterminate = selected > 0 && selected < total; }}
      aria-label={label} disabled={disabled || !total} onChange={toggle} />
  </label>;
}
