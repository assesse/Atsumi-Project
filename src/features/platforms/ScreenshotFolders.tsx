import { RoseSwitch } from '../../components/RoseSwitch';
import { useEffect, useMemo, useState } from 'react';
import { shotGroups, shotViews, type ShotMode, type GroupPhoto } from '../../../mobile-library/pc/shot-groups.mjs';
import './ScreenshotFolders.css';

export function useScreenshotFolders<T extends GroupPhoto>(
  all: T[], privacy: boolean, disabled: boolean, onNavigate: () => void, names?: Record<string,string>,
) {
  const [mode, setMode] = useState<ShotMode>('latest');
  const [key, setKey] = useState('');
  const groups = useMemo(() => privacy ? [] : shotGroups(all, mode, names), [all, mode, names, privacy]);
  const current = groups.find(group => group.key === key);
  const listing = mode !== 'latest' && !current && !privacy;
  useEffect(() => { if (key && !current) setKey(''); }, [key, current]);
  const navigate = (next: ShotMode, folder = '') => {
    if (disabled) return;
    setMode(next); setKey(folder); onNavigate();
  };
  const switcher = privacy ? null : (
    <RoseSwitch<ShotMode> className="shot-sort" label="스크린샷 정렬" value={mode}
      onChange={navigate} onReselect={navigate}
      options={(Object.keys(shotViews) as ShotMode[]).map(value => ({ value, label: shotViews[value], disabled }))} />
  );
  const bar = privacy ? null : <>
      {current && <nav className="shot-sort"> <button className="shot-parent" type="button" disabled={disabled} aria-label="상위 폴더" onClick={() => navigate(mode)}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="m15 5-7 7 7 7"/></svg>
        <span>{current.title}</span></button></nav>}
    {listing && groups.length > 0 && <div className="shot-folders">{groups.map(group =>
      <button key={group.key} type="button" disabled={disabled} title={group.title} onClick={() => navigate(mode,group.key)}>
        <svg viewBox="0 0 36 30" aria-hidden="true"><path fill="currentColor" opacity=".58" d="M1 5a4 4 0 0 1 4-4h9l4 4h13a4 4 0 0 1 4 4v15H1Z"/><rect x="1" y="9" width="34" height="20" rx="4" fill="currentColor"/></svg>
        <span><strong>{group.title}</strong><small>{group.detail}</small></span>
      </button>)}</div>}
  </>;
  return { mode, switcher, bar, listing, items: listing ? [] : current?.items ?? all, count: current?.items.length ?? all.length };
}
