import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { readMediaMembers, type MediaGroupSnapshot, type MediaMemberSnapshot } from './mediaGroupPaging';
import type { MediaLibraryItem, MediaProvider, MediaRecordingGroup, PlatformMediaApi } from './platformMedia';
import type { MediaSelection } from './mediaSelection';

function matches(group: MediaRecordingGroup, snapshot: MediaMemberSnapshot) {
  return group.key === snapshot.group.key && group.groupRevision === snapshot.group.groupRevision
    && group.fileCount === snapshot.group.fileCount && group.totalBytes === snapshot.group.totalBytes;
}

/** Remember explicit checks, never an instruction to select future group members. */
export function useMediaGroupSelection(
  api: PlatformMediaApi, provider: MediaProvider, active: boolean, privacy: boolean,
  entries: MediaGroupSnapshot['entries'], members: MediaMemberSnapshot | null,
  items: MediaLibraryItem[], deleted: Set<string>, selection: MediaSelection,
  setSelection: Dispatch<SetStateAction<MediaSelection>>, report: (message: string) => void,
) {
  const [saved, setSaved] = useState(() => new Map<string, MediaMemberSnapshot>());
  const [reading, setReading] = useState('');
  const epoch = useRef(0), flight = useRef(false);
  const latest = useRef(entries); latest.current = entries;
  useEffect(() => {
    setReading(''); flight.current = false;
    return () => { epoch.current++; };
  }, [api, provider, privacy, active]);
  useEffect(() => { setSaved(new Map()); }, [api, provider, privacy]);

  const retained = useMemo(() => {
    const result = new Map<string, MediaMemberSnapshot>();
    for (const entry of entries) {
      if (entry.type !== 'recordingGroup') continue;
      const previous = saved.get(entry.key);
      if (previous && matches(entry, previous)) result.set(entry.key, previous);
      if (members && matches(entry, members) && members.items.length >= (result.get(entry.key)?.items.length ?? 0))
        result.set(entry.key, members);
    }
    return result;
  }, [entries, saved, members]);
  const checked = useMemo(() => new Set(selection.ids), [selection.ids]);
  // A closed group only contributes items that the user already selected. Never include
  // hidden siblings in a Shift range or select-all gesture.
  const available = useMemo(() => {
    const byId = new Map(items.map(item => [item.libraryId, item]));
    for (const snapshot of retained.values()) for (const item of snapshot.items) {
      if (checked.has(item.libraryId) && !deleted.has(item.libraryId) && !byId.has(item.libraryId)
          && item.reference.provider === provider) byId.set(item.libraryId, item);
    }
    return [...byId.values()];
  }, [items, retained, checked, deleted, provider]);

  useEffect(() => {
    const keep = new Map([...retained].filter(([, snapshot]) => snapshot.items.some(item => checked.has(item.libraryId))));
    if (keep.size !== saved.size || [...keep].some(([key, value]) => saved.get(key) !== value)) setSaved(keep);
  }, [checked, retained, saved]);
  const partNumbers = useMemo(() => {
    const parts = new Map<string, number>();
    for (const { group, items } of retained.values()) {
      if (group.fileCount > 1) items.forEach((item, index) => parts.set(item.libraryId, index + 1));
    }
    return parts;
  }, [retained]);
  const count = (key: string) => retained.get(key)?.items.filter(item => checked.has(item.libraryId) && !deleted.has(item.libraryId)).length ?? 0;

  const toggle = async (group: MediaRecordingGroup) => {
    if (!api.groupMembers || !active || flight.current) return;
    const token = ++epoch.current;
    const current = () => token === epoch.current;
    flight.current = true; setReading(group.key); report('');
    try {
      let snapshot = retained.get(group.key);
      if (!snapshot || snapshot.cursor) {
        const result = await readMediaMembers(api.groupMembers, provider, group.key, group.fileCount, current);
        if (!current()) return;
        snapshot = result.status === 'ready' ? result.snapshot : undefined;
      }
      const entry = latest.current.find(e => e.type === 'recordingGroup' && e.key === group.key);
      if (!snapshot || snapshot.cursor || !matches(group, snapshot) || entry?.type !== 'recordingGroup'
          || !matches(entry, snapshot) || snapshot.items.length !== group.fileCount
          || snapshot.items.some(item => item.reference.provider !== provider || deleted.has(item.libraryId))) {
        report('녹화 묶음이 변경됐습니다. 파일을 다시 확인해 주세요.');
        return;
      }
      const ids = snapshot.items.map(item => item.libraryId);
      const complete = snapshot;
      setSaved(old => new Map(old).set(group.key, complete));
      setSelection(old => {
        const next = new Set(old.ids), remove = ids.every(id => next.has(id));
        for (const id of ids) { if (remove) next.delete(id); else next.add(id); }
        return { ids: [...next], anchorId: null };
      });
    } catch {
      if (current()) report('묶음의 전체 파일을 확인하지 못했습니다. 다시 시도해 주세요.');
    } finally {
      if (current()) { setReading(''); flight.current = false; }
    }
  };
  return { available, count, toggle, reading, partNumbers };
}
