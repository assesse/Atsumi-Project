import { invoke } from '@tauri-apps/api/core';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  cloudErrorText, cloudRecordingReplayApi,
  type CloudLiveOperation, type CloudLiveSnapshot, type CloudRecordingJob,
  type CloudSnapshot, type CloudSourceDescription, type CloudSourceRef,
} from '../../api/cloudRecording';
import { cloudDuration, cloudJobPlayable, sameCloudRecording } from './cloudRecordingModel';
import { canReplayLiveArchive } from './cloudLiveReplayModel';
import './CloudRecording.css';
import './CloudLiveControls.css';
import './CloudAutoUploadControls.css';

const Recording = lazy(() => import('./CloudRecordingReplay').then(x => ({ default: x.CloudRecordingReplay })));
const Live = lazy(() => import('./CloudLiveReplay').then(x => ({ default: x.CloudLiveReplay })));

type Scope = { active: boolean; privacy: boolean };
type Channels = Scope & {provider: 'chzzk' | 'soop'; channels: {id: string; name: string}[]};
type Library = {source: CloudSourceRef; title: string; active?: boolean; privacyMode: boolean; onClose(): void};

// The public library only reads existing receipts. Reading the catalog must not
// authorize a new account, resolve local media for upload or resume a queue.
function useCatalog<T extends 'cloud_recording_snapshot' | 'cloud_live_snapshot'>(key: T, enabled: boolean) {
  type Result = T extends 'cloud_recording_snapshot' ? CloudSnapshot : CloudLiveSnapshot;
  const [state, setState] = useState<{data?: Result; error?: string}>({});
  useEffect(() => {
    setState({});
    if (!enabled) return;
    let live = true;
    void invoke<Result>(key).then(data => {
      if (live) setState({data});
    }, error => { if (live) setState({error: cloudErrorText(error)}); });
    return () => { live = false; };
  }, [enabled, key]);
  return state;
}

function Close({onClose}: {onClose(): void}) {
  return <button aria-label="보관본 닫기" className="cloud-recording-close" type="button" autoFocus onClick={onClose}>
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
  </button>;
}

function Modal({title,children,onClose}: {title: string; children: React.ReactNode; onClose(): void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (!el.open) {
      if (typeof el.showModal === 'function') el.showModal();
      else el.setAttribute('open', '');
    }
    return () => { if (el.open) el.close?.(); };
  }, []);
  return createPortal(<dialog ref={dialog} className="cloud-automatic-dialog" aria-label={title} data-native-preserve-video="true"
    onKeyDown={e => e.stopPropagation()} onCancel={e => {e.preventDefault(); onClose();}}>
    <div data-native-dialog-surface="true"><header><h2>{title}</h2><Close onClose={onClose}/></header>{children}</div>
  </dialog>,document.body);
}

export function CloudRecordingDialog(props: Library) {
  if (props.privacyMode || props.active === false) return null;
  return <SavedRecording key={props.source.provider + ':' + props.source.recordingId} {...props}/>;
}
function SavedRecording({source,title,onClose}: Library) {
  const {data,error} = useCatalog('cloud_recording_snapshot', true);
  const [busy,setBusy] = useState(false);
  const [failure,setFailure] = useState('');
  const [playing,setPlaying] = useState<{job: CloudRecordingJob; manifest: CloudSourceDescription}>();
  const jobs = (data?.jobs ?? []).filter(job => sameCloudRecording(job.source,source))
    .sort((a,b) => a.mediaOffsetSeconds - b.mediaOffsetSeconds || a.createdAt - b.createdAt);
  const saved = jobs.filter(cloudJobPlayable);
  async function play(job: CloudRecordingJob) {
    if (busy) return;
    setFailure(''); setBusy(true);
    try {
      const manifest = await cloudRecordingReplayApi.describe(job.id);
      if (!sameCloudRecording(manifest.source,job.source) || (manifest.planId ?? null) !== (job.source.planId ?? null))
        throw new Error('보관본의 녹화 구간이 일치하지 않습니다.');
      setPlaying({job,manifest});
    } catch (e) { setFailure(cloudErrorText(e)); }
    finally { setBusy(false); }
  }
  if (playing) return <Suspense fallback={null}><Recording jobs={jobs} initialJobId={playing.job.id}
    expectedParts={playing.manifest.parts} coverage={playing.manifest.coverage} active privacyMode={false}
    onClose={() => setPlaying(undefined)} cloudApi={cloudRecordingReplayApi}/></Suspense>;
  return <Modal title="YouTube 보관본 재생" onClose={onClose}>
    <h3 className="cloud-recording-title">{title}</h3>
    {error || failure ? <p role="alert">{error || failure}</p> : !saved.length ?
      <p role="status">{data ? '재생할 수 있는 보관본이 없습니다.' : '보관본 확인 중…'}</p> : null}
    <div className="cloud-recording-jobs">{saved.map((job,index) => <article className="cloud-recording-job" key={job.id}>
      <strong>{saved.length>1 ? '구간 '+ (index+1) + ' · ' : ''}{cloudDuration(job.mediaOffsetSeconds)}–{cloudDuration(job.mediaOffsetSeconds+job.durationSeconds)}</strong>
      <div className="cloud-recording-actions"><button disabled={busy} onClick={() => void play(job)} type="button">아츠미에서 재생</button></div>
    </article>)}</div>
  </Modal>;
}

export function LiveArchiveList({provider,channels,active,privacy,onClose}: Channels & {onClose?: () => void}) {
  const [expanded,setExpanded] = useState(!!onClose);
  const [playing,setPlaying] = useState<CloudLiveOperation>();
  const visible = active && !privacy;
  const {data,error}=useCatalog('cloud_live_snapshot',visible && expanded);
  useEffect(() => {setPlaying(undefined);},[provider,visible]);
  if (!visible) return null;
  const entries = (data?.operations ?? []).filter(op => op.provider===provider && canReplayLiveArchive(op));
  const name = (id: string) => channels.find(row => row.id===id)?.name || id;
  if (playing && playing.provider===provider) return <Suspense fallback={null}><Live operation={playing} title={name(playing.channelId)}
    active privacyMode={false} onClose={() => setPlaying(undefined)}/></Suspense>;
  const content = <div className="cloud-live-body">{error ? <p role="alert">{error}</p> : !entries.length ?
    <p role="status">{data ? '재생할 수 있는 보관본이 없습니다.' : '보관본 확인 중…'}</p> :
    <ul className="cloud-live-operations">{entries.map(op => <li key={op.selectionId}><strong>{name(op.channelId)}</strong>
      <button type="button" onClick={() => setPlaying(op)}>아츠미에서 재생</button></li>)}</ul>}</div>;
  return onClose ? <Modal title="실시간 방송 보관본" onClose={onClose}>{content}</Modal> :
    <details className="cloud-live-controls" open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
      <summary>실시간 방송 보관본</summary>{expanded && content}</details>;
}
