import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cloudErrorText, type CloudLiveOperation } from '../../api/cloudRecording';
import { cloudLiveReplayApi, liveReplayPlayerApi, type CloudLiveReplayApi, type LiveReplayDescriptor, type LiveReplayPage, type LiveReplaySnapshot } from '../../api/cloudLiveReplay';
import type { YouTubeVodClock } from '../../api/youtubeOriginal';
import { YouTubeOriginalPlayer, type YouTubeOriginalPlayerHandle } from '../youtube/YouTubeOriginalPlayer';
import { PlatformReplayChat, type ReplayChatApi } from '../platforms/PlatformReplayChat';
import { LiveReplayChzzkChat } from '../streaming/RecordingReplayChat';
import { replayFocusableControls } from '../streaming/RecordingReplayModel';
import { canReplayLiveArchive } from './cloudLiveReplayModel';
import './CloudRecording.css';
import './CloudLiveReplay.css';

type Mode = 'current' | 'history' | 'untimed';
function generation(clock: YouTubeVodClock | null | undefined) {
  return clock ? JSON.stringify([clock.documentEpoch, clock.sourceId, clock.sourceGeneration, clock.seekGeneration]) : '';
}
function isFresh(clock: YouTubeVodClock | null) {
  return clock != null && clock.ageMs >= 0 && clock.ageMs <= 1500;
}
export function sameLivePageClock(page: LiveReplayPage, clock: YouTubeVodClock | null | undefined) {
  return !page.cursorGeneration || generation(page.cursorGeneration as YouTubeVodClock) === generation(clock);
}

/** The player owns the lease. Chat reads have no renderer-supplied playback time. */
export function CloudLiveReplay({ operation, title, active, privacyMode, onClose, api = cloudLiveReplayApi }: {
  operation: CloudLiveOperation; title: string; active: boolean; privacyMode: boolean; onClose(): void; api?: CloudLiveReplayApi;
}) {
  const [opened, setOpened] = useState<LiveReplayDescriptor | null>(null), [status, setStatus] = useState<LiveReplaySnapshot | null>(null);
  const [clock, setClock] = useState<YouTubeVodClock | null>(null), [mode, setMode] = useState<Mode>('history');
  const [page, setPage] = useState<LiveReplayPage | null>(null), [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState(''), [measuring, setMeasuring] = useState(false), [retry, setRetry] = useState(0);
  const latest = useRef({ active, privacyMode, clock });
  latest.current.active = active;
  latest.current.privacyMode = privacyMode;
  const chzzkClockListener = useRef<((value: YouTubeVodClock) => void) | null>(null);
  const alive = useRef(true), player = useRef<YouTubeOriginalPlayerHandle>(null), closeButton = useRef<HTMLButtonElement>(null), surface = useRef<HTMLDivElement>(null);
  const pendingMeasurement = useRef<string | null>(null), currentToken = useRef<string | null>(null);
  const heading = useId();
  const skippedClosingHold = useRef<string | null>(null);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const observed = useCallback((value: LiveReplayDescriptor | LiveReplaySnapshot) => {
    if (!alive.current) return;
    currentToken.current = value.token;
    setOpened(previous => previous?.token === value.token ? previous : value);
    if ('alignmentState' in value) setStatus(previous => previous?.token === value.token && previous.alignmentState === value.alignmentState
      && previous.historyState === value.historyState && previous.historyItems === value.historyItems && previous.untimedItems === value.untimedItems
      && previous.historyIncomplete === value.historyIncomplete && previous.error?.code === value.error?.code
      && previous.sourcePlaybackEndSeconds === value.sourcePlaybackEndSeconds && generation(previous.clock) === generation(value.clock) ? previous : value);
  }, []);
  const playerApi = useMemo(() => liveReplayPlayerApi(api, operation.selectionId, operation.revision, observed), [api, operation.selectionId, operation.revision, observed]);
  const onClock = useCallback((value: YouTubeVodClock | null) => {
    latest.current.clock = value;
    // A buffering/ad/stale observation must not rewind the chat or replace
    // the reader's history page. Native page admission still uses fresh time.
    if (!value) return;
    chzzkClockListener.current?.(value);
    setClock(previous => generation(previous) === generation(value) && previous?.videoId === value.videoId && previous?.token === value.token
      && previous?.adState === value.adState && previous?.duration === value.duration && previous?.paused === value?.paused && previous?.ended === value?.ended
      && previous?.seeking === value.seeking && previous?.buffering === value.buffering && isFresh(previous) === isFresh(value)
      && previous?.valid === value?.valid && Math.floor((previous?.currentTime ?? -1) * 5) === Math.floor((value?.currentTime ?? -1) * 5) ? previous : value);
  }, []);
  const clockGeneration = generation(clock);
  useEffect(() => {
    const end = status?.sourcePlaybackEndSeconds;
    if (!active || privacyMode || !clock?.valid || !isFresh(clock) || clock.adState !== 'content' || clock.paused || clock.seeking
      || clock.buffering || clock.ended || !clock.duration || clock.currentTime == null || end == null || !Number.isFinite(end)
      || clock.videoId !== status?.videoId || clock.token !== status.token || generation(status.clock) !== clockGeneration) return;
    if (clock.currentTime < end) { skippedClosingHold.current = null; return; }
    const key = clock.token + clockGeneration;
    if (clock.duration - clock.currentTime < 0.2 || skippedClosingHold.current === key || !player.current) return;
    skippedClosingHold.current = key;
    void player.current.seek(clock.duration - 0.05).catch(() => {
      if (skippedClosingHold.current === key) skippedClosingHold.current = null;
    });
  }, [active, privacyMode, status, clock, clockGeneration]);
  const effectiveMode: Mode = mode;
  useEffect(() => { setCursor(null); setPage(null); setError(''); }, [opened?.token, effectiveMode, clockGeneration]);
  const readPage = useCallback(async (token: string, requestedCursor: string | null, limit: number) => {
    const value = await api.page(token, effectiveMode, requestedCursor, limit);
    if (value.provider !== operation.provider || !sameLivePageClock(value, latest.current.clock)) throw new Error('재생 위치가 바뀌었습니다. 기록을 다시 불러와 주세요.');
    return value;
  }, [api, effectiveMode, operation.provider]);
  const timedPageReady = effectiveMode !== 'history' && status?.alignmentState === 'measured';
  useEffect(() => {
    if (!opened || operation.provider !== 'chzzk' || !active || privacyMode) return;
    let gone = false, reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextAtMs: number | null | undefined;
    let lastRequestPosition: number | null = null;
    const stablePosition = (value: YouTubeVodClock | null) =>
      value?.token === opened.token && value.videoId === opened.videoId && value.valid && value.adState === 'content' &&
      !value.seeking && !value.buffering && isFresh(value) &&
      generation(value) === clockGeneration && value.currentTime !== null && Number.isFinite(value.currentTime) && value.currentTime >= 0
        ? value.currentTime * 1000 : null;
    const onPosition = (value: YouTubeVodClock) => {
      if (!timedPageReady || effectiveMode !== 'current' || reading || gone || nextAtMs === null ||
          !latest.current.active || latest.current.privacyMode) return;
      const position = stablePosition(value);
      if (position === null || position === lastRequestPosition) return;
      if (nextAtMs !== undefined ? position < nextAtMs
        : lastRequestPosition !== null && Math.abs(position - lastRequestPosition) < 750) return;
      void read();
    };
    const read = async () => {
      if (gone || reading || !latest.current.active || latest.current.privacyMode) return;
      clearTimeout(timer);
      reading = true;
      lastRequestPosition = stablePosition(latest.current.clock);
      try {
        const value = await readPage(opened.token, cursor, 120);
        if (gone || value.provider !== 'chzzk') return;
        nextAtMs = value.page.nextAtMs;
        setPage(value);
        setError('');
      } catch (cause) {
        if (gone) return;
        nextAtMs = undefined;
        setError(cloudErrorText(cause));
      } finally {
        reading = false;
      }
      if (status?.historyState === 'preparing') timer = setTimeout(() => void read(), 750);
      // A newer native observation may already have arrived while the page was in flight.
      if (latest.current.clock) onPosition(latest.current.clock);
    };
    chzzkClockListener.current = onPosition;
    void read();
    return () => { gone = true; clearTimeout(timer); chzzkClockListener.current = null; };
  }, [opened, operation.provider, active, privacyMode, readPage, cursor, retry, effectiveMode, clockGeneration, status?.historyState, timedPageReady]);
  // A page without an archive time is static. Once the native time mapping
  // changes, refresh that reader even when playback is paused on the same row.
  const soopApi = useMemo<ReplayChatApi>(() => ({
    page: async (token, _positionMs, requestedCursor, limit) => {
      const value = await readPage(token, effectiveMode === 'current' ? null : requestedCursor, limit);
      if (value.provider !== 'soop') throw new Error('선택한 방송의 채팅이 아닙니다.');
      return value.page;
    },
    asset: async (token, id) => { const dataUrl = await api.asset(token, id); return { state: dataUrl ? 'ready' : 'missing', dataUrl }; },
  }), [api, readPage, effectiveMode, timedPageReady]);
  useEffect(() => {
    if (!active) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButton.current?.focus({ preventScroll: true });
    return () => { if (previous?.isConnected && !previous.closest('[hidden],[inert]')) previous.focus({ preventScroll: true }); };
  }, [active]);
  const measure = async () => {
    if (!opened || pendingMeasurement.current === opened.token || status?.alignmentState === 'measuring' || !active || privacyMode) return;
    const token = opened.token;
    pendingMeasurement.current = token;
    setMeasuring(true); setMode('current'); setCursor(null); setError('');
    try {
      const result = await api.measure(token);
      if (currentToken.current === token && latest.current.active && !latest.current.privacyMode) observed(result);
    } catch (cause) { if (alive.current && currentToken.current === token) setError(cloudErrorText(cause)); }
    finally {
      if (pendingMeasurement.current === token) {
        pendingMeasurement.current = null;
        if (alive.current) setMeasuring(false);
      }
    }
  };
  const selectMode = (value: Mode) => {
    setMode(value); setCursor(null);
    if (value === 'current' && status?.alignmentState !== 'measured') void measure();
  };
  const seek = (seconds: number) => { if (latest.current.active && !latest.current.privacyMode && Number.isFinite(seconds) && seconds >= 0) void player.current?.seek(seconds).catch(cause => setError(cloudErrorText(cause))); };
  const asset = useCallback((token: string, id: string) => api.asset(token, id), [api]);
  const allowed = canReplayLiveArchive(operation), chzzkPage = page?.provider === 'chzzk' ? page.page : null;
  const sent = opened?.acknowledgedVideoSeconds, archived = clock?.duration;
  const shorter = opened && clock?.token === opened.token && clock.videoId === opened.videoId && clock.valid
    && clock.adState === 'content' && typeof sent === 'number' && Number.isFinite(sent)
    && typeof archived === 'number' && archived > 0 && Math.abs(archived - opened.durationSeconds) <= 1 && sent - archived > 1;
  return createPortal(<div className="cloud-recording-replay-backdrop" hidden={!active}>
    <div ref={surface} className="cloud-recording-replay cloud-live-replay" role="dialog" aria-modal="true" aria-labelledby={heading} tabIndex={-1} onKeyDown={event => {
      event.stopPropagation(); if (event.defaultPrevented || event.nativeEvent.isComposing) return;
      if (event.key === 'Escape' && !surface.current?.querySelector('[data-platform-native-fullscreen="true"]')) { event.preventDefault(); onClose(); }
      if (event.key === 'Tab') { const controls = replayFocusableControls(event.currentTarget), first = controls[0], last = controls.at(-1), target = event.nativeEvent.composedPath()[0];
        if (first && (event.shiftKey && target === first || !event.shiftKey && target === last)) { event.preventDefault(); (event.shiftKey ? last : first)?.focus(); } }
    }}>
      <header className="cloud-recording-replay-heading"><h2 id={heading}>{privacyMode ? '프라이버시 모드' : title}</h2>
        <span>실시간 보관 영상</span><button ref={closeButton} type="button" className="cloud-recording-close" aria-label="보관 영상 닫기" onClick={onClose}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg></button></header>
      <div className="cloud-recording-replay-body">
        {allowed ? <YouTubeOriginalPlayer ref={player} channelId={operation.archiveVerification!.videoId!} title={title} playbackKind="vod" api={playerApi}
          allowAccountRecovery active={active} privacyMode={privacyMode} onClock={onClock} onClose={onClose} /> : <p role="alert">YouTube 영상 처리가 끝난 뒤 다시 열어 주세요.</p>}
        <div className="cloud-recording-chat" hidden={privacyMode}>
          {!privacyMode ? <><div className="cloud-live-replay-tools">
            <span role="status">{status?.alignmentState === 'measured' ? '장면 기준 동기화' : status?.alignmentState === 'measuring' ? '재생 장면 비교 중…' : '동기화 확인 전'}</span>
            {shorter ? <span className="cloud-live-replay-length">전송 영상 {Number(sent.toFixed(1))}초 · YouTube 보관본 {Number(archived.toFixed(1))}초</span> : null}
            <button type="button" disabled={!opened || measuring || status?.alignmentState === 'measuring' || !active} onClick={() => void measure()}>동기화 확인</button>
            <nav aria-label="보관 채팅 표시">{([['current', '재생 위치'], ['history', '전체 기록'], ['untimed', '시각 미확인']] as const).map(([value, label]) =>
              <button key={value} type="button" aria-pressed={mode === value} disabled={value === 'current' && !opened} onClick={() => selectMode(value)}>{label}</button>)}</nav>
            {status?.historyIncomplete ? <span role="status">일부 기록만 표시됨 · 원본 보존</span> : null}
            {error || status?.error ? <p role="alert">{error || status?.error?.message}<button type="button" onClick={() => { setError(''); setRetry(value => value + 1); }}>다시 시도</button></p> : null}
          </div>
          {opened && operation.provider === 'chzzk' ? <><LiveReplayChzzkChat token={opened.token} items={chzzkPage?.items ?? []} asset={asset} active={active} privacyMode={privacyMode} onSeek={seek} />
            {effectiveMode !== 'current' ? <nav className="cloud-live-replay-pages" aria-label="채팅 기록 페이지"><button type="button" disabled={!chzzkPage?.previousCursor} onClick={() => setCursor(chzzkPage?.previousCursor ?? null)}>이전 기록</button><button type="button" disabled={!chzzkPage?.cursor} onClick={() => setCursor(chzzkPage?.cursor ?? null)}>다음 기록</button></nav> : null}</> : null}
          {opened && operation.provider === 'soop' ? <PlatformReplayChat key={`${opened.token}:${effectiveMode}:${clockGeneration}:${retry}`} provider="soop" libraryId={opened.token} api={soopApi}
            currentTime={clock?.currentTime ?? 0} paused={clock?.paused} ended={clock?.ended} seekVersion={clock?.seekGeneration}
            followIndexedEvents={effectiveMode === 'current' && timedPageReady} active={active} privacyMode={privacyMode} /> : null}
          </> : null}
        </div>
      </div>
    </div>
  </div>, document.body);
}
