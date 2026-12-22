import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { it, expect, vi } from 'vitest';
import { CloudRecordingDialog, LiveArchiveList } from './ArchivePlayback';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', () => ({ invoke }));

it('only reads the visible recording and offers playable archives from that provider', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const source = { provider: 'soop' as const, recordingId: 'one' };
  const props = { source, title: 'Recorded', privacyMode: false, onClose: vi.fn() };
  const ready = { source, state: 'ready', videoId: 'abcdefghijk', durationSeconds: 25, mediaOffsetSeconds: 0 };
  invoke.mockReset().mockResolvedValue({ jobs: [
    { ...ready, id: 'verified' },
    { ...ready, id: 'queued', state: 'queued' },
    { ...ready, id: 'unrelated', source: { ...source, provider: 'chzzk' } },
    { ...ready, id: 'other', source: { ...source, recordingId: 'two' } },
  ] });
  try {
    await act(async () => root.render(<CloudRecordingDialog {...props} privacyMode />));
    await act(async () => root.render(<CloudRecordingDialog {...props} active={false} />));
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => root.render(<CloudRecordingDialog {...props} />));
    const dialog = document.querySelector('dialog[open]')!;
    expect(dialog.querySelectorAll('article')).toHaveLength(1);
    expect(dialog.querySelector('article button')).toHaveTextContent('아츠미에서 재생');
    expect(dialog).not.toHaveTextContent(/업로드|송출|전송/);
    await act(async () => root.render(<CloudRecordingDialog {...props} privacyMode />));
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(invoke.mock.calls).toEqual([['cloud_recording_snapshot']]);
  } finally { await act(async () => root.unmount()); }
});

it('opens only verified completed live archives without restarting saved transfers', async () => {
  const root = createRoot(document.createElement('div'));
  const props = { provider: 'soop' as const, channels: [{ id: '1', name: 'Saved' }], active: true, privacy: false, onClose: vi.fn() };
  const saved = { provider: 'soop', channelId: '1', broadcastId: 'abcdefghijk', receiptPersisted: true,
    managerJoined: true, workerJoined: true, sidecarJoined: true,
    archiveVerification: { state: 'metadata_verified', embeddable: true, videoId: 'abcdefghijk', durationSeconds: 31 } };
  invoke.mockReset().mockResolvedValue({ operations: [
    { ...saved, selectionId: 'a' }, { ...saved, selectionId: 'b', outcomeUncertain: true },
    { ...saved, selectionId: 'c', provider: 'chzzk' },
  ] });
  try {
    await act(async () => root.render(<LiveArchiveList {...props} privacy />));
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => root.render(<LiveArchiveList {...props} />));
    const dialog = document.querySelector('dialog[open]')!;
    expect(dialog.querySelectorAll('li')).toHaveLength(1);
    expect(dialog.querySelector('li')).toHaveTextContent('Saved');
    expect(invoke.mock.calls).toEqual([['cloud_live_snapshot']]);
  } finally { await act(async () => root.unmount()); }
});
