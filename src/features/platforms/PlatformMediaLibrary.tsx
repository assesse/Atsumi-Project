import { GroupCheck, LibraryButton, WorkPanel } from './MediaLibraryControls';
import { LibraryCover, LibrarySummary, SelectionPanel, SelectionReview } from './LibraryRow';
import { useMediaGroupSelection } from './useMediaGroupSelection';
import { useRecordingHover } from './useRecordingHover';
import { useRecordingRows } from "./RecordingRows";
import { LoadMoreButton } from "../../components/ListNavigation";
import { lazy, Suspense, useEffect, useLayoutEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { listen } from '@tauri-apps/api/event';
import { splitGalleryTitle } from '../../components/galleryCardLayout';
import { ContextMenuLabel } from '../../components/ContextMenuLabel';
import { mediaJobActive, platformMediaApi, type MediaJob, type MediaLibraryItem, type MediaPlayback, type MediaProvider, type MediaRecordingGroup, type PlatformMediaApi } from './platformMedia';
import { PlatformMediaJobs } from './PlatformMediaJobs';
import { capturePresentation } from './mediaCaptureOutcome';
import { subscribeCardProfile } from './currentProfile';
import { WindowMotion } from '../../components/WindowMotion';
import { FluentIcon } from '../../components/FluentIcon';
import { PlatformReplayChat } from './PlatformReplayChat';
import { PlatformReplayPlayer } from './PlatformReplayPlayer';
import { emptyMediaSelection, retainMediaSelection, selectMedia } from './mediaSelection';
import { emptyMediaGroups, groupPanelPosition, readMediaGroups, readMediaMembers, readOpenMediaGroup, saveOpenMediaGroup, type MediaGroupSnapshot, type MediaMemberSnapshot } from './mediaGroupPaging';
import './PlatformMediaLibrary.css';

export interface PlatformMediaLibraryProps { provider: MediaProvider; active: boolean; privacyMode: boolean; api?: PlatformMediaApi; onNotice?: (message: string) => void }
const CloudRecordingDialog = lazy(() => import('../cloudRecording/CloudRecordingDialog').then(module => ({ default: module.CloudRecordingDialog })));
const message = (error: unknown) => error instanceof Error ? error.message : typeof error === 'string' ? error : '작업을 마치지 못했습니다.';
const time = (seconds: number) => { const s = Math.max(0, Math.floor(seconds || 0)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const displayTitle = (title: string) => splitGalleryTitle(title).primary;
const size = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(bytes < 1e6 ? 2 : 1)} MB`;
const savedDate = (atSeconds: number) => new Date(atSeconds * 1000).toLocaleString('ko-KR', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
function ChatStorageWarning({ item }: { item: MediaLibraryItem }) {
  const status = item.chatArchive;
  if (!status) return null;
  const failure = status.reasons.includes('archive_limit') ? '채팅 저장 한도에 도달했습니다.'
    : status.reasons.includes('write_failed') ? '일부 채팅을 저장하지 못했습니다.'
    : status.reasons.includes('flush_failed') ? '채팅의 최종 저장을 확인하지 못했습니다.'
    : status.reasons.includes('interrupted') ? '채팅 기록이 중단되었습니다.' : null;
  // The native first-reason latch can retain status_unknown after a later failure.
  // Uncertainty is still a warning, never proof of complete or unavailable chat.
  const unverified = status.state !== 'complete' || status.reasons.length > 0;
  if (!unverified && !status.assetsIncomplete) return null;
  const label = failure ? '채팅 일부 누락' : unverified ? '채팅 상태 확인 필요' : '이모티콘 일부 누락';
  const reason = [failure ?? (unverified ? '이 녹화의 채팅 보존 상태를 확인하지 못했습니다.' : ''), status.assetsIncomplete ? '일부 이모티콘은 문자로 표시됩니다.' : ''].filter(Boolean).join(' ');
  return <span className="platform-media-chat-warning" title={`${reason}${status.originalsRetained ? ' 원본 보존.' : ''}`} aria-label={`${label}${status.originalsRetained ? ' · 원본 보존' : ''}`}> · {label}</span>;
}
function CaptureState({ item }: { item: MediaLibraryItem }) {
  const status = capturePresentation(item);
  return <span className={`platform-media-saved-state${status ? ` is-${status.tone}` : ''}`} title={status?.detail}>{status?.label ?? '저장됨'}</span>;
}
function SavedChannel({ item, active, privacyMode, api }: { item: MediaLibraryItem; active: boolean; privacyMode: boolean; api: PlatformMediaApi }) {
  const [image, setImage] = useState<{ id: string; source: string; current: boolean } | null>(null), ref = useRef<HTMLDivElement>(null);
  const source = image?.id === item.libraryId ? image.source : null;
  useEffect(() => {
    setImage(null);
    if (!active || privacyMode || !api.profile) return;
    let gone = false, release: (() => void) | undefined;
    const load = () => { if (!gone && !release) release = subscribeCardProfile(api, item.libraryId, value => {
      if (!gone && value) setImage({ id: item.libraryId, source: value.image, current: value.current });
    }); };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer!.disconnect(); load(); }
    }, { rootMargin: '100px' });
    if (observer && ref.current) observer.observe(ref.current); else load();
    return () => { gone = true; release?.(); observer?.disconnect(); };
  }, [item.libraryId, active, privacyMode, api]);
  return <div ref={ref} className="platform-media-channel"><span className="platform-media-channel-avatar" title={!privacyMode && source && image?.current ? '현재 채널 사진 · 녹화 당시 사진 아님' : undefined} aria-hidden="true">{!privacyMode && source ? <img src={source} alt="" onError={() => setImage(null)} /> : privacyMode ? '' : Array.from(item.channelName)[0] || '◯'}</span><span>{privacyMode ? '' : item.channelName}</span></div>;
}

type GroupReadIntent = 'poll' | 'refresh' | 'moreGroups' | 'members' | 'moreMembers';
type GroupView = { provider: MediaProvider; groups: MediaGroupSnapshot; members: MediaMemberSnapshot | null };
export function PlatformMediaLibrary({ provider, active, privacyMode, api = platformMediaApi, onNotice }: PlatformMediaLibraryProps) {
  const [cloudSource, setCloudSource] = useState<MediaLibraryItem | MediaJob | null>(null);
  const groupPanelId = useId();
  const [jobs, setJobs] = useState<MediaJob[]>([]), [flatItems, setItems] = useState<MediaLibraryItem[]>([]);
  const grouped = !!api.groups && !!api.groupMembers;
  const [groupView, setGroupView] = useState<GroupView>(() => ({ provider, groups: emptyMediaGroups(), members: null }));
  const groupViewRef = useRef(groupView);
  const commitGroupView = (next: GroupView) => { groupViewRef.current = next; setGroupView(next); };
  const [openChoice, setOpenChoice] = useState(() => ({ provider, key: readOpenMediaGroup(provider) }));
  const hover = useRecordingHover(JSON.stringify([provider, privacyMode]), active && grouped);
  const pinnedKey = openChoice.provider === provider ? openChoice.key : readOpenMediaGroup(provider);
  const previewKey = groupView.provider === provider && groupView.groups.entries.some(entry => entry.key === hover.key) ? hover.key : null;
  const openKey = previewKey ?? pinnedKey;
  const openGroupRef = useRef({ provider, key: openKey });
  const pinnedRef = useRef(pinnedKey);
  pinnedRef.current = pinnedKey;
  const [deletedIds, setDeletedIds] = useState<Set<string>>(() => new Set());
  const groups = groupView.provider === provider ? groupView.groups : emptyMediaGroups();
  const { limit, columns, gridRef, batch, more } = useRecordingRows(provider);
  const shownEntries = useMemo(() => groups.entries.slice(0, limit), [groups.entries, limit]);
  const currentGroup = shownEntries.find((entry): entry is MediaRecordingGroup => entry.type === 'recordingGroup' && entry.key === openKey);
  const members = currentGroup && groupView.members?.group.key === openKey && currentGroup.groupRevision === groupView.members.group.groupRevision ? groupView.members : null;
  const items = useMemo(() => grouped ? shownEntries.flatMap(entry => entry.type === 'video' ? [entry.item] : entry.key === openKey && members ? members.items : []).filter(item => !deletedIds.has(item.libraryId)) : flatItems.slice(0, limit),
    [grouped, shownEntries, openKey, members, deletedIds, flatItems, limit]);
  const [readIntent, setReadIntent] = useState<GroupReadIntent | null>(null), [memberError, setMemberError] = useState('');
  const groupReading = readIntent !== null;
  const [appending, setAppending] = useState(false);
  const groupFlight = useRef(false), pendingGroupRead = useRef<GroupReadIntent | null>(null), groupLifetime = useRef(0), expansionEpoch = useRef(0);
  const groupReadRef = useRef<(intent: GroupReadIntent) => Promise<void>>(async () => undefined);
  const groupPanel = useRef<HTMLDivElement>(null), groupHeadings = useRef(new Map<string, HTMLButtonElement>());
  const [panelStyle, setPanelStyle] = useState<React.CSSProperties | null>(null);
  const [loaded, setLoaded] = useState(false), [error, setError] = useState(''), [refreshError, setRefreshError] = useState(''), [busy, setBusy] = useState(false);
  const refreshEpoch = useRef(0), mutationActive = useRef(false);
  const [cursor, setCursor] = useState<string | null>(null), [selection, setSelection] = useState(emptyMediaSelection), pagesLoaded = useRef(1), openRequest = useRef(0);
  const groupChecks = useMediaGroupSelection(api, provider, active, privacyMode, shownEntries, members, items,
    deletedIds, selection, setSelection, setError);
  const available = groupChecks.available;
  const visibleIds = useMemo(() => items.map(item => item.libraryId), [items]);
  const eligibleIds = useMemo(() => available.map(item => item.libraryId), [available]);
  const visibleSelection = useMemo(() => retainMediaSelection(selection, eligibleIds), [selection, eligibleIds]);
  const selected = visibleSelection.ids;
  const [checking, setChecking] = useState(false);
  const compactSingle = checking && selected.length === 1;
  useEffect(() => { if (!selected.length) setChecking(false); }, [selected.length]);
  const setSelected = (update: string[] | ((previous: string[]) => string[])) => setSelection(previous => {
    const current = retainMediaSelection(previous, eligibleIds);
    return { ...current, ids: typeof update === 'function' ? update(current.ids) : update };
  });
  useEffect(() => {
    setSelection(previous => {
      const next = retainMediaSelection(previous, eligibleIds);
      return next.anchorId && !visibleIds.includes(next.anchorId) ? { ...next, anchorId: null } : next;
    });
  }, [eligibleIds, visibleIds]);
  const [deletion, setDeletion] = useState<MediaLibraryItem[] | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const confirm = deletion !== null;
  const setConfirm = (value: boolean) => {
    if (!value) { setDeletion(null); return; }
    const targets = available.filter(item => selected.includes(item.libraryId));
    if (targets.length && !busy && !groupChecks.reading && targets.length === selected.length) setDeletion(targets);
  };
  useEffect(() => { setDeletion(null); setSelection(emptyMediaSelection()); }, [provider, privacyMode]);
  const [playback, setPlayback] = useState<MediaPlayback | null>(null), playbackRef = useRef<MediaPlayback | null>(null);
  const video = useRef<HTMLVideoElement>(null), surface = useRef<HTMLDivElement>(null), [paused, setPaused] = useState(true), [ended, setEnded] = useState(false);
  const [position, setPosition] = useState(0), [seekVersion, setSeekVersion] = useState(0), [duration, setDuration] = useState(0), [volume, setVolume] = useState(1), [trayMuted, setTrayMuted] = useState(false);
  const [muted, setMuted] = useState(false), [playbackError, setPlaybackError] = useState('');
  const [controls, setControls] = useState(true), hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const library = useRef<HTMLElement>(null), contextMenu = useRef<HTMLDivElement>(null), confirmation = useRef<HTMLDivElement>(null);
  const chatApi = useMemo(() => ({ page: (id: string, ms: number, cursor: string | null, limit: number) => api.replayChat ? api.replayChat(id, ms, cursor ?? undefined, limit) : Promise.reject(new Error('채팅 읽기를 지원하지 않습니다.')), asset: api.replayChatAsset }), [api]);
  const hasChat = playback?.item.reference.kind === 'live' || playback?.item.chatArchive != null;
  useEffect(() => { playbackRef.current = playback; }, [playback]);
  useEffect(() => () => { openRequest.current++; refreshEpoch.current++; if (playbackRef.current) void api.close(playbackRef.current.token).catch(() => undefined); if (hideTimer.current) clearTimeout(hideTimer.current); }, [api]);
  useEffect(() => { let gone = false; let unlisten: (() => void) | undefined; void listen<boolean>('platform-media:tray-muted', event => setTrayMuted(event.payload)).then(fn => { if (gone) fn(); else unlisten = fn; }).catch(() => undefined); return () => { gone = true; unlisten?.(); }; }, []);
  useEffect(() => { if (video.current) { video.current.muted = privacyMode || trayMuted || muted; video.current.volume = volume; } }, [privacyMode, trayMuted, muted, volume, playback]);
  useEffect(() => { if (privacyMode && video.current) { video.current.pause(); setPaused(true); } }, [privacyMode, playback?.token]);
  useEffect(() => {
    if (busy || confirm || menu || playback || cloudSource) hover.reset();
  }, [busy, confirm, menu, playback, cloudSource, hover.reset]);
  const chooseGroup = (key: string | null) => {
    hover.reset();
    if (!key && previewKey && previewKey !== pinnedKey) return;
    setOpenChoice({ provider, key }); saveOpenMediaGroup(provider, key);
    if (!key && openKey) groupHeadings.current.get(openKey)?.focus({ preventScroll: true });
  };
  // Only an explicit click updates storage. A transient card uses the same
  // revision checks as the pinned group, including when crossing cards quickly.
  useLayoutEffect(() => {
    const previous = openGroupRef.current;
    if (previous.provider === provider && previous.key === openKey) return;
    expansionEpoch.current++;
    openGroupRef.current = { provider, key: openKey };
    setMemberError('');
    // Reopening while deletion is pending cannot reuse an earlier page.
    if (mutationActive.current) commitGroupView({ ...groupViewRef.current, members: null });
    if (openKey && previous.provider === provider) void groupReadRef.current('members');
  }, [openKey, provider]);
  groupReadRef.current = async intent => {
    if (!active || !grouped || !api.groups || !api.groupMembers) return;
    if (mutationActive.current) return;
    // Coalesce explicit user intents only. Polls never queue or recursively retry.
    if (groupFlight.current) { if (intent !== 'poll') pendingGroupRead.current = intent; return; }
    groupFlight.current = true; setReadIntent(intent);
    const lifetime = groupLifetime.current, epoch = refreshEpoch.current, expansion = expansionEpoch.current;
    const current = () => lifetime === groupLifetime.current && epoch === refreshEpoch.current;
    try {
      if (intent !== 'members' && intent !== 'moreMembers') {
        const previous = groupViewRef.current.groups;
        const result = await readMediaGroups(api.groups, provider, previous, previous.pages + (intent === 'moreGroups' ? 1 : 0), current);
        if (!current()) return;
        if (result.status === 'changed') setRefreshError('목록이 변경되어 갱신을 기다리고 있습니다. 다시 확인해 주세요.');
        else if (result.status === 'ready') {
          commitGroupView({ ...groupViewRef.current, groups: result.snapshot }); setRefreshError(''); setLoaded(true);
        }
        try { const nextJobs = await api.jobs(provider); if (current()) setJobs(nextJobs); }
        catch (cause) { if (current()) setRefreshError(message(cause)); }
      }
      if (!current() || expansion !== expansionEpoch.current) return;
      const key = openGroupRef.current.provider === provider ? openGroupRef.current.key : null;
      const entry = groupViewRef.current.groups.entries.find(value => value.type === 'recordingGroup' && value.key === key);
      if (!key || !entry) { setDeletedIds(new Set()); return; }
      const memberCurrent = () => current() && expansion === expansionEpoch.current && openGroupRef.current.provider === provider && openGroupRef.current.key === key;
      const prior = groupViewRef.current.members;
      const pages = (prior?.group.key === key ? prior.pages : 1) + (intent === 'moreMembers' ? 1 : 0);
      try {
        const result = await readMediaMembers(api.groupMembers, provider, key, pages, memberCurrent);
        if (!memberCurrent()) return;
        if (result.status === 'ready') {
          // The fresh summary and every loaded member page enter the UI together.
          const previous = groupViewRef.current;
          commitGroupView({ ...previous, groups: { ...previous.groups, entries: previous.groups.entries.map(value => value.key === key ? result.snapshot.group : value) }, members: result.snapshot });
          setMemberError(''); setDeletedIds(new Set());
        } else if (result.status === 'missing') {
          const previous = groupViewRef.current;
          commitGroupView({ ...previous, groups: { ...previous.groups, revision: '', entries: previous.groups.entries.filter(value => value.key !== key) }, members: null });
          hover.reset();
          if (pinnedRef.current === key) {
            setOpenChoice({ provider, key: null }); saveOpenMediaGroup(provider, null);
          }
          setMemberError(''); setDeletedIds(new Set());
        } else if (result.status === 'changed') setMemberError('녹화 파일 목록이 변경됐습니다. 다시 확인해 주세요.');
      } catch (cause) { if (memberCurrent()) setMemberError(message(cause)); }
    } catch (cause) { if (current()) { setRefreshError(message(cause)); setLoaded(true); } }
    finally {
      groupFlight.current = false;
      if (lifetime === groupLifetime.current) setReadIntent(null);
      const pending = pendingGroupRead.current; pendingGroupRead.current = null;
      if (pending) void groupReadRef.current(pending);
    }
  };
  useEffect(() => {
    groupLifetime.current++;
    setReadIntent(null);
    if (!grouped) return;
    if (groupViewRef.current.provider !== provider) {
      commitGroupView({ provider, groups: emptyMediaGroups(), members: null });
      const key = readOpenMediaGroup(provider); openGroupRef.current = { provider, key }; setOpenChoice({ provider, key });
      setLoaded(false); setDeletedIds(new Set()); setMemberError(''); setRefreshError(''); setSelection(emptyMediaSelection());
    }
    if (!active) return;
    void groupReadRef.current('refresh');
    const timer = setInterval(() => void groupReadRef.current('poll'), 3000);
    return () => { groupLifetime.current++; pendingGroupRead.current = null; clearInterval(timer); };
  }, [active, api, provider, grouped]);
  useLayoutEffect(() => {
    if (!active || !grouped || !currentGroup || !openKey) { setPanelStyle(null); return; }
    const position = () => {
      const heading = groupHeadings.current.get(openKey);
      if (!heading) return;
      const rect = heading.getBoundingClientRect();
      const pos = groupPanelPosition(rect, window.innerWidth, window.innerHeight);
      // Short lists placed above the card must still touch its edge.
      setPanelStyle(pos.top < rect.top
        ? { ...pos, top: 'auto', bottom: window.innerHeight - rect.top - 4 }
        : pos);
    };
    position(); window.addEventListener('resize', position); document.addEventListener('scroll', position, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    const heading = groupHeadings.current.get(openKey); if (heading) observer?.observe(heading);
    const work = library.current?.querySelector('.platform-media-work'), header = library.current?.querySelector(':scope > header');
    if (work) observer?.observe(work); if (header) observer?.observe(header);
    return () => { observer?.disconnect(); window.removeEventListener('resize', position); document.removeEventListener('scroll', position, true); };
  }, [active, grouped, openKey, currentGroup?.key, groups.entries, jobs, selected.length]);
  useEffect(() => {
    if (!active || grouped) return;
    let cancelled = false, running = false;
    const refresh = async () => { if (running) return; running = true; const epoch = refreshEpoch.current; try {
      const [nextJobs, page] = await Promise.all([api.jobs(provider), api.library(provider)]);
      if (!cancelled && epoch === refreshEpoch.current) { setJobs(nextJobs); setItems(old => { if (!page.cursor || pagesLoaded.current === 1) return page.items; const current = new Map(old.map(item => [item.libraryId, item])); for (const item of page.items) current.set(item.libraryId, item); return [...current.values()].sort((a, b) => b.completedAt - a.completedAt); }); if (pagesLoaded.current === 1) setCursor(page.cursor ?? null); setLoaded(true); setRefreshError(''); }
    } catch (cause) { if (!cancelled && epoch === refreshEpoch.current) { setRefreshError(message(cause)); setLoaded(true); } } finally { running = false; } };
    void refresh(); const timer = setInterval(() => void refresh(), 3000); return () => { cancelled = true; clearInterval(timer); };
  }, [active, api, provider, grouped]);
  const close = async () => { openRequest.current++; const current = playbackRef.current; video.current?.pause(); setPlayback(null); playbackRef.current = null; setBusy(false); setPlaybackError(''); if (current) await api.close(current.token).catch(() => undefined); };
  const play = async (item: MediaLibraryItem) => { if (privacyMode) { onNotice?.('프라이버시 모드를 끄면 재생할 수 있습니다.'); return; } const request = ++openRequest.current; setBusy(true); setError(''); setPlaybackError(''); try { const next = await api.open(item.libraryId); if (request !== openRequest.current) { await api.close(next.token); return; } const old = playbackRef.current; video.current?.pause(); playbackRef.current = next; setSelected([]); setPaused(true); setEnded(false); setSeekVersion(0); setPlayback(next); setPosition(0); setDuration(item.duration); setControls(true); if (old) await api.close(old.token); } catch (cause) { if (request === openRequest.current) (playbackRef.current ? setPlaybackError : setError)(message(cause)); } finally { if (request === openRequest.current) setBusy(false); } };
  const run = async (action: () => Promise<unknown>) => { refreshEpoch.current++; mutationActive.current = true; setBusy(true); setError(''); try { await action(); setJobs(await api.jobs(provider)); } catch (cause) { setError(message(cause)); } finally { refreshEpoch.current++; mutationActive.current = false; setBusy(false); if (grouped) void groupReadRef.current('refresh'); } };
  const nextCursor = grouped ? groups.cursor : cursor;
  const loadedEntries = grouped ? groups.entries.length : flatItems.length;
  const requestNext = () => {
    if (grouped) { void groupReadRef.current('moreGroups'); return; }
    if (!cursor) return;
    setAppending(true);
    void run(async () => {
      const page = await api.library(provider, cursor);
      pagesLoaded.current++;
      setItems(old => [...old, ...page.items.filter(item => !old.some(value => value.libraryId === item.libraryId))]);
      setCursor(page.cursor ?? null);
    }).finally(() => setAppending(false));
  };
  const requestedPage = useRef('');
  useEffect(() => {
    if (!active || !loaded || busy || groupReading || appending || error || refreshError || !columns ||
        !nextCursor || loadedEntries >= limit || !loadedEntries) return;
    const key = JSON.stringify([provider, nextCursor, limit]);
    if (requestedPage.current === key) return;
    requestedPage.current = key;
    requestNext();
  }, [active, provider, loaded, limit, columns, loadedEntries, nextCursor, busy, groupReading, appending, error, refreshError]);
  const clearSelection = () => { setChecking(false); setSelection(emptyMediaSelection()); if (document.activeElement instanceof HTMLElement && (library.current?.contains(document.activeElement) || groupPanel.current?.contains(document.activeElement))) document.activeElement.blur(); };
  const select = (id: string, ctrl: boolean, shift: boolean, node: HTMLElement) => {
    if (busy || groupChecks.reading) return;
    setChecking(ctrl || shift);
    setSelection(previous => {
      if (!shift) return selectMedia(previous, id, eligibleIds, { ctrl, shift });
      const range = selectMedia(previous, id, visibleIds, { ctrl, shift });
      if (!previous.anchorId || !visibleIds.includes(previous.anchorId)) return range;
      return { ...range, ids: [...new Set([...previous.ids, ...range.ids])] };
    });
    if (!shift && selected.includes(id) && (ctrl || selected.length === 1)) node.blur();
  };
  const remove = async () => {
    if (!deletion || !deletion.length || mutationActive.current || busy) return;
    const targets = deletion;
    setConfirm(false);
    if (targets.length !== selected.length || targets.some(item => !selected.includes(item.libraryId)
        || !available.some(current => current.libraryId === item.libraryId && current.revision === item.revision))) {
      setError('선택한 파일이 변경됐습니다. 대상을 다시 확인해 주세요.'); return;
    }
    await run(async () => {
      for (const item of targets) {
        await api.delete(item.libraryId, item.revision);
        setItems(old => old.filter(value => value.libraryId !== item.libraryId));
        if (grouped) setDeletedIds(old => new Set([...old, item.libraryId]));
        setSelected(old => old.filter(id => id !== item.libraryId));
      }
    });
  };
  const showControls = () => { setControls(true); if (hideTimer.current) clearTimeout(hideTimer.current); hideTimer.current = setTimeout(() => { if (!video.current?.paused && !video.current?.ended) setControls(false); }, 2200); };
  const startPlayback = () => { if (video.current && !privacyMode) void video.current.play().catch(() => setPlaybackError('재생 버튼을 다시 눌러 주세요.')); };
  const togglePlayback = () => { if (video.current?.paused) startPlayback(); else video.current?.pause(); showControls(); };
  const replay = () => { if (video.current && !privacyMode) { video.current.currentTime = 0; setEnded(false); startPlayback(); } };
  const seek = (seconds: number) => { if (video.current && !privacyMode) { const limit = Number.isFinite(video.current.duration) ? video.current.duration : duration; const next = Math.max(0, Math.min(limit, seconds)); video.current.currentTime = next; setPosition(next); setEnded(false); showControls(); } };
  const fullscreen = () => { const action = document.fullscreenElement ? document.exitFullscreen?.() : surface.current?.requestFullscreen?.(); void action?.catch(() => setPlaybackError('전체화면으로 전환하지 못했습니다.')); };
  useEffect(() => {
    if (!active) { setMenu(null); return; }
    const own = () => confirmation.current ?? surface.current ?? contextMenu.current;
    const foreignOverlay = () => document.documentElement.dataset.tutorialOpen === 'true' || [...document.querySelectorAll<HTMLElement>('dialog[open], [aria-modal="true"], [data-card-context-menu]')].some(node => node !== own() && !own()?.contains(node) && !node.closest('[hidden],[inert]') && getComputedStyle(node).display !== 'none');
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || foreignOverlay()) return;
      if (!own() && (groupChecks.reading || library.current?.querySelector('.library-work-panel:not([hidden]), .vault-selection-content:not([hidden])'))) return;
      const overlay = own();
      if (event.key === 'Escape') { if (surface.current?.querySelector('.platform-replay-chat [role="dialog"], .platform-replay-chat-settings, .platform-replay-settings')) return; event.preventDefault(); event.stopPropagation(); if (confirm) setConfirm(false); else if (menu) setMenu(null); else if (playbackRef.current && document.fullscreenElement) fullscreen(); else if (playbackRef.current) void close(); else if (previewKey && previewKey !== pinnedKey) hover.reset(); else if (selected.length) clearSelection(); else if (grouped && openKey) chooseGroup(null); else clearSelection(); return; }
      if (overlay) {
        if (event.key === 'Tab') { const controls = [...overlay.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]')]; const first = controls[0], last = controls.at(-1); if (first && (event.shiftKey ? document.activeElement === first : document.activeElement === last)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus(); } }
        if (menu && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) { const entries = [...overlay.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]; const current = entries.indexOf(document.activeElement as HTMLButtonElement); const next = event.key === 'Home' ? 0 : event.key === 'End' ? entries.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + entries.length) % entries.length; event.preventDefault(); entries[next]?.focus(); }
        if (playbackRef.current && !confirm && !menu && !privacyMode && !event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !(event.target instanceof Element && event.target.closest('input,textarea,select,button,[contenteditable],.platform-replay-chat'))) {
          const key = event.key.toLowerCase();
          if ([' ', 'k', 'arrowleft', 'arrowright', 'm', 'f'].includes(key)) {
            event.preventDefault(); event.stopPropagation();
            if (key === ' ' || key === 'k') togglePlayback();
            else if (key === 'arrowleft' || key === 'arrowright') seek((video.current?.currentTime ?? 0) + (key === 'arrowleft' ? -5 : 5));
            else if (key === 'm') setMuted(value => !value);
            else fullscreen();
          }
        }
        return;
      }
      if (busy || event.target instanceof Element && event.target.closest('input:not([type=checkbox]),textarea,select,button,[contenteditable]')) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); if (event.shiftKey) clearSelection(); else setSelection({ ids: visibleIds, anchorId: visibleIds[0] ?? null }); }
      else if (event.key === 'Delete' && selected.length) { event.preventDefault(); setConfirm(true); }
      else if (event.key === 'Enter' && selected.length === 1) { event.preventDefault(); const item = available.find(item => item.libraryId === selected[0]); if (item) void play(item); }
    };
    window.addEventListener('keydown', key, true); return () => window.removeEventListener('keydown', key, true);
  }, [active, selected, items, available, groupChecks.reading, confirm, menu, busy, playback, privacyMode, duration, grouped, openKey, previewKey, pinnedKey]);
  useEffect(() => {
    if (!active || (!confirm && !menu && !playback)) return;
    const previous = document.activeElement as HTMLElement | null;
    const overlay = confirm ? confirmation.current : playback ? surface.current : contextMenu.current;
    (playback && !confirm ? overlay : overlay?.querySelector<HTMLElement>('button:not(:disabled)'))?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected && !previous.closest('[hidden],[inert]')) previous.focus({ preventScroll: true }); };
  }, [active, confirm, !!menu, playback?.token]);
  const jobsByFile = useMemo(() => new Map(jobs.map(job => [job.library?.libraryId ?? job.jobId, job])), [jobs]);
  const partLabel = (item: MediaLibraryItem) => {
    const part = groupChecks.partNumbers.get(item.libraryId);
    return part ? "파일 " + part + " · " : "";
  };
  const fileDate = (item: MediaLibraryItem) => {
    if (privacyMode) return '';
    const job = item.reference.kind === 'live' ? jobsByFile.get(item.libraryId) : undefined;
    const start = job?.startedAtMs ? job.startedAtMs / 1000 : job?.createdAt;
    return start ? savedDate(start) : '저장 ' + savedDate(item.completedAt);
  };
  const summary = (item: MediaLibraryItem, group?: MediaRecordingGroup) => <>
    <LibraryCover key={item.libraryId + ":" + item.revision} id={item.libraryId} duration={privacyMode ? '' : time(item.duration)}
      read={active && !privacyMode ? api.thumbnail : undefined} />
    <LibrarySummary date={fileDate(item)} title={privacyMode ? '프라이버시 모드' : displayTitle(item.title)}
      count={group?.fileCount ?? 1} bytes={size(group?.totalBytes ?? item.bytes)}
      checked={group ? groupChecks.count(group.key) : Number(selected.includes(item.libraryId))}
      state={<span><CaptureState item={item} /><ChatStorageWarning item={item} /></span>} expandable={!!group} />
  </>;
  const fileCard = (item: MediaLibraryItem, part = 0) => {
    const checked = selected.includes(item.libraryId);
    return <article key={item.libraryId} data-library-id={item.libraryId} tabIndex={0}
      className={(part ? 'vault-part' : 'vault-row') + (checked ? ' is-focused' : '')}
      onClick={event => {
        if (event.detail > 1) return;
        if (event.ctrlKey || event.metaKey || event.shiftKey) event.preventDefault();
        select(item.libraryId, event.ctrlKey || event.metaKey, event.shiftKey, event.currentTarget);
      }}
      onDoubleClick={() => { if (!mutationActive.current && !groupChecks.reading) void play(item); }}
      onContextMenu={event => {
        event.preventDefault(); if (busy || groupChecks.reading) return;
        if (!checked) { setChecking(false); setSelected([item.libraryId]); }
        setMenu({ id: item.libraryId, x: Math.max(8, Math.min(event.clientX, window.innerWidth - 210)), y: Math.max(8, Math.min(event.clientY, window.innerHeight - 170)) });
      }}>
      <SavedChannel item={item} active={active} privacyMode={privacyMode} api={api} />
      {selected.length > 1 && <GroupCheck selected={Number(checked)} total={1} disabled={busy || !!groupChecks.reading}
        label={(privacyMode ? '녹화 영상' : part ? '파일 ' + part : displayTitle(item.title)) + ' 선택'}
        toggle={() => { setChecking(true); setSelection(old => selectMedia(old, item.libraryId, eligibleIds, { ctrl: true, shift: false })); }} />}
      {part ? <div className="platform-media-file-content">
        <span className="platform-media-file-top"><strong>파일 {part} · {privacyMode ? "프라이버시 모드" : displayTitle(item.title)}</strong><span>{time(item.duration)}</span></span>
        <span className="platform-media-file-bottom"><time>{fileDate(item)}</time><span>{size(item.bytes)} <CaptureState item={item} /><ChatStorageWarning item={item} /></span></span>
      </div> : <div className="vault-body">{summary(item)}</div>}
    </article>;
  };
  const shownGroup = members?.group ?? currentGroup;
  const hasEntries = grouped ? groups.entries.length > 0 : items.length > 0;
  const selectedItem = selected.length === 1 ? available.find(item => item.libraryId === selected[0]) : undefined;
  const singleDetail = selectedItem ? <aside className="platform-media-library-detail" aria-label="선택한 녹화 정보">
    <button className="platform-media-x" aria-label="녹화 정보 닫기" onClick={clearSelection}><FluentIcon glyph="\uE711" /></button>
    <span>저장 영상</span><h2>{privacyMode ? '프라이버시 모드' : selectedItem.title}</h2>
    <p>{time(selectedItem.duration)} · {size(selectedItem.bytes)}</p>
    <button className="platform-media-detail-play" disabled={busy || privacyMode} onClick={() => void play(selectedItem)}>재생</button>
    <button className="recording-library-cloud" disabled={busy || privacyMode} onClick={() => setCloudSource(selectedItem)}>YouTube 보관</button>
    <button className="danger" disabled={busy} onClick={() => setConfirm(true)}>삭제</button>
  </aside> : null;
  const savedCount = grouped ? groups.entries.reduce((total, entry) => total + (entry.type === 'recordingGroup' ? entry.fileCount : 1), 0) : flatItems.length;
  const cloudId = cloudSource && ('libraryId' in cloudSource ? cloudSource.libraryId : cloudSource.jobId);
  const cloudJob = jobs.find(job => job.jobId === cloudId);
  const cloudPending = cloudJob ? mediaJobActive(cloudJob) : !!cloudSource && 'jobId' in cloudSource && mediaJobActive(cloudSource);
  return <section ref={library} className="platform-media-library" data-media-provider={provider} hidden={!active} aria-label="녹화 목록">
    <header className="platform-media-library-heading library-toolbar vault-toolbar">
      <div><h1>녹화 목록</h1><p>저장 영상 {savedCount.toLocaleString('ko-KR')}개</p></div>
      <div className="library-tools">
        {compactSingle && <SelectionPanel count={1}>{singleDetail}</SelectionPanel>}
        {selected.length > 1 && <div className="media-selection vault-selection" role="toolbar" aria-label="선택한 녹화 작업">
          <SelectionPanel count={selected.length}>
            <SelectionReview disabled={busy || !!groupChecks.reading} uncheck={id => setSelected(ids => ids.filter(value => value !== id))}
              files={available.filter(item => selected.includes(item.libraryId)).map(item => ({
                id: item.libraryId, title: privacyMode ? "녹화 영상" : displayTitle(item.title),
                info: privacyMode ? "녹화 영상" : partLabel(item) + fileDate(item) + " · " + time(item.duration), bytes: item.bytes,
              }))} />
          </SelectionPanel>
          <LibraryButton icon="delete" label="삭제" disabled={busy || !!groupChecks.reading} onClick={() => setConfirm(true)} />
          <LibraryButton icon="clear" label="선택 해제" disabled={busy || !!groupChecks.reading} onClick={clearSelection} />
        </div>}
        <LibraryButton icon="folder" label="저장 폴더 열기" disabled={busy || !selectedItem}
          title={selectedItem ? "선택한 녹화의 저장 폴더 열기" : "녹화 파일 1개를 선택하세요"}
          onClick={() => selectedItem && void run(() => api.openFolder(selectedItem.libraryId))} />
        <WorkPanel count={jobs.filter(job => mediaJobActive(job) || job.state === 'failed' || job.state === 'interrupted').length}>
          {!jobs.length ? <p className="library-work-empty">진행 중인 작업이 없습니다.</p> :
            <PlatformMediaJobs key={provider} jobs={jobs} privacyMode={privacyMode} stale={!!refreshError} busy={busy}
              onCancel={job => void run(() => api.cancel(job.jobId, job.revision))}
              onRetry={job => void run(() => api.retry(job.jobId, job.revision))}
              onRetrySelected={batch => void run(async () => {
                let failed = 0;
                for (const job of batch) {
                  try { await api.retry(job.jobId, job.revision); }
                  catch { failed++; }
                }
                if (failed) setError(`병합 재시도 ${batch.length}개 중 ${failed}개를 접수하지 못했습니다. 작업 상태를 확인해 주세요.`);
              })}
              onArchive={job => setCloudSource(job)} />}
        </WorkPanel>
      </div>
    </header>
    <div className="platform-media-library-layout"><div className="platform-media-library-browse">
    {!loaded ? <p role="status"><span className="platform-media-spinner" /> 보관함을 불러오는 중</p> : hasEntries ? <div ref={gridRef} className="platform-media-grid">{grouped ? shownEntries.map(entry => {
      if (entry.type === 'video') return deletedIds.has(entry.item.libraryId) ? null : fileCard(entry.item);
      const group = entry.key === openKey && members ? members.group : entry;
      const checked = groupChecks.count(group.key);
      const name = privacyMode ? '녹화 영상' : displayTitle(group.representative.title);
      const toggle = () => { if (!busy && !refreshError) { setChecking(true); void groupChecks.toggle(group); } };
      return <section key={group.key} className={'platform-media-group vault-row' + (checked ? ' is-checked' : '')}
        {...(!busy && !confirm && !menu && !playback && !cloudSource ? hover.card(group.key) : {})} data-group-key={group.key} aria-busy={groupChecks.reading === group.key}>
        <SavedChannel item={group.representative} active={active} privacyMode={privacyMode} api={api} />
        {selected.length > 1 && <GroupCheck selected={checked} total={group.fileCount} label={name + ' 묶음 선택 · ' + group.fileCount + '개'}
          disabled={busy || !!groupChecks.reading || !!refreshError} toggle={toggle} />}
        <button type="button" className="platform-media-group-heading vault-body" title="클릭으로 목록 고정/해제 · Ctrl+클릭으로 묶음 선택/해제"
          ref={node => { if (node) groupHeadings.current.set(group.key, node); else groupHeadings.current.delete(group.key); }}
          aria-expanded={group.key === openKey} aria-controls={group.key === openKey ? groupPanelId : undefined}
          onClick={event => {
            event.stopPropagation();
            if (event.detail > 1 || groupChecks.reading) return;
            if (event.ctrlKey || event.metaKey) toggle();
            else chooseGroup(group.key === pinnedKey && group.key === openKey ? null : group.key);
          }}
          onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); }}
          onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}>
          {summary(group.representative, group)}
        </button>
      </section>;
    }) : items.map(item => fileCard(item))}</div> : !error && !refreshError ? <p className="platform-media-empty">저장한 영상이 없습니다.</p> : null}
    {((grouped ? groups.entries.length : flatItems.length) > limit || nextCursor) && (
      <LoadMoreButton count={columns && !nextCursor ? <> · {Math.min(batch, loadedEntries - limit)}개</> : undefined} disabled={busy || groupReading} busy={appending || readIntent === 'moreGroups'} onClick={() => {
        if (!columns) { requestNext(); return; }
        if (loadedEntries < limit && nextCursor) requestNext();
        else more();
      }} />
    )}
    {error ? <p role="alert" className="platform-media-error">{error}</p> : null}
    {refreshError ? <p role="alert" className="platform-media-error">{refreshError}{grouped ? <button disabled={groupReading || busy} onClick={() => void groupReadRef.current('refresh')}>다시 확인</button> : null}</p> : null}
    </div>{compactSingle ? null : singleDetail}</div>
    {active && grouped ? createPortal(<WindowMotion key={privacyMode ? 'private' : 'visible'} show={!!shownGroup && !!openKey && !!panelStyle}>{shownGroup && openKey && panelStyle ? <div key={openKey} ref={groupPanel} {...hover.panel} id={groupPanelId} data-media-provider={provider} role="region" aria-label="묶인 녹화 파일" className="platform-media-group-panel" style={panelStyle}>
      <div className="platform-media-group-panel-toolbar"><span>{members?.items.filter(item => !deletedIds.has(item.libraryId)).length ?? 0} / {shownGroup.fileCount}개 파일</span>{groupReading ? <span className="platform-media-spinner" role="status" aria-label="녹화 파일 갱신 중" /> : null}<button className="platform-media-x" aria-label="녹화 묶음 닫기" onClick={() => chooseGroup(null)}>×</button></div>
      <div className="platform-media-group-panel-scroll">{!members && !memberError ? <p role="status">녹화 파일을 불러오는 중</p> : null}{memberError ? <div role="alert" className="platform-media-error">{memberError}<button disabled={groupReading || busy} onClick={() => void groupReadRef.current('members')}>다시 확인</button></div> : null}<div className="platform-media-group-files">{members?.items.filter(item => !deletedIds.has(item.libraryId)).map((item, index) => fileCard(item, index + 1))}</div>{members?.cursor ? <LoadMoreButton label="파일 더 보기" disabled={busy || groupReading} busy={readIntent === 'moreMembers'} onClick={() => void groupReadRef.current('moreMembers')} /> : null}</div>
    </div> : null}</WindowMotion>, document.body) : null}
    {menu ? <><div className="platform-media-dismiss" onClick={() => setMenu(null)} /><div ref={contextMenu} role="menu" className="platform-media-menu" style={{ left: menu.x, top: menu.y }}><button role="menuitem" disabled={busy} onClick={() => { const item = items.find(item => item.libraryId === menu.id); setMenu(null); if (item) void play(item); }}><ContextMenuLabel icon="play">재생</ContextMenuLabel></button><button role="menuitem" disabled={busy || privacyMode} onClick={() => { const item = items.find(item => item.libraryId === menu.id); setMenu(null); if (item) setCloudSource(item); }}><ContextMenuLabel icon="folder">YouTube 보관</ContextMenuLabel></button><button role="menuitem" disabled={busy} onClick={() => { const id = menu.id; setMenu(null); void run(() => api.openFolder(id)); }}><ContextMenuLabel icon="folder">저장 폴더 열기</ContextMenuLabel></button><button role="menuitem" disabled={busy} onClick={() => { setMenu(null); setConfirm(true); }}><ContextMenuLabel icon="remove">삭제</ContextMenuLabel></button></div></> : null}
    <WindowMotion show={confirm}>{confirm ? <div className="platform-media-confirm-backdrop"><div ref={confirmation} role="alertdialog" aria-modal={active} aria-label="영상 삭제" className="platform-media-confirm"><button className="platform-media-x" aria-label="닫기" onClick={() => setConfirm(false)}>×</button><h2>{deletion.length}개 영상을 삭제할까요?</h2><p>저장 파일이 삭제됩니다.</p>
      <ul className="vault-delete-targets">{deletion.map(item => <li key={item.libraryId}>{privacyMode ? "녹화 영상" : partLabel(item) + item.title + " · " + savedDate(item.completedAt)} · {size(item.bytes)}</li>)}</ul><button className="danger" disabled={busy} onClick={() => void remove()}>삭제</button></div></div> : null}</WindowMotion>
    <WindowMotion show={!!playback}>{playback ? <div className={`platform-media-player-backdrop${privacyMode ? ' is-private' : ''}`}><div ref={surface} role="dialog" tabIndex={-1} aria-modal={active} aria-label="저장 영상 재생" className={`platform-media-player${hasChat ? ' has-chat' : ''}${controls || paused || ended || playbackError ? ' show-controls' : ''}`}>
      <PlatformReplayPlayer provider={provider} url={playback.url} videoRef={video} active={active} privacyMode={privacyMode}
        title={<>{privacyMode ? '프라이버시 모드' : playback.item.title}<ChatStorageWarning item={playback.item} /></>}
        paused={paused} ended={ended} position={position} duration={duration} volume={volume} muted={muted} busy={busy} error={playbackError}
        mediaEvents={{ onPlay: () => { setPaused(false); setEnded(false); setPlaybackError(''); showControls(); }, onPause: event => { if (playbackRef.current?.token !== playback.token) return; setPosition(event.currentTarget.currentTime); setPaused(true); }, onEnded: event => { if (playbackRef.current?.token !== playback.token) return; setPosition(event.currentTarget.currentTime); setEnded(true); setControls(true); }, onSeeked: event => { if (playbackRef.current?.token !== playback.token) return; setPosition(event.currentTarget.currentTime); setSeekVersion(value => value + 1); }, onLoadedMetadata: event => { const value = event.currentTarget.duration; if (Number.isFinite(value)) setDuration(value); }, onTimeUpdate: event => setPosition(event.currentTarget.currentTime), onError: () => setPlaybackError('저장 영상을 재생하지 못했습니다. 파일 상태를 확인해 주세요.') }}
        onShowControls={showControls} onLeaveControls={() => { if (!paused && !ended) setControls(false); }} onToggle={togglePlayback} onReplay={replay}
        onSeek={seek} onVolume={value => { setVolume(value); setMuted(false); }} onMute={() => setMuted(value => !value)}
        onFullscreen={fullscreen} onRetry={() => void play(playback.item)} onClose={!hasChat ? () => void close() : undefined} />
      {hasChat ? <PlatformReplayChat provider={provider} libraryId={playback.item.libraryId} currentTime={position} paused={paused} ended={ended} seekVersion={seekVersion} active={active} privacyMode={privacyMode} onClose={() => void close()} api={chatApi} /> : null}
    </div></div> : null}</WindowMotion>
    {cloudSource && cloudId ? <Suspense fallback={null}><CloudRecordingDialog source={{ provider: cloudSource.reference.provider, recordingId: cloudId }} title={cloudSource.title} pendingRecording={cloudPending} allowAutomatic={cloudSource.reference.provider === 'soop' && cloudSource.reference.kind === 'live'} active={active} privacyMode={privacyMode} onClose={() => setCloudSource(null)} /></Suspense> : null}
  </section>;
}
