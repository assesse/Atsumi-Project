import { LibraryButton, WorkPanel, GroupCheck } from "../platforms/MediaLibraryControls";
import { LibraryCover, LibrarySummary, SelectionPanel, SelectionReview } from "../platforms/LibraryRow";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { ApiResult } from "../../api/contracts";
import { useRecordingHover } from "../platforms/useRecordingHover";
import { groupPanelPosition } from "../platforms/mediaGroupPaging";
import { useRecordingRows } from "../platforms/RecordingRows";
import { LoadMoreButton } from "../../components/ListNavigation";
import { WorkspaceSearchField } from "../../components/WorkspaceSearch";
import { lazy, Suspense, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { BrowserDeleteReport, BrowserRecording } from "../../api/officialBrowser";
import { hasCompletedMerge, hasReplayableRanges, RecordingPlayback } from "./RecordingPlayback";
import "./RecordingLibrary.css";
import { RecordedChannel } from "./RecordedChannel";
import { emptyRecordingAttempt, recordingEndDetail, recordingStatus } from "./recordingStatus";
import { groupRecordings, type RecordingGroup } from "./recordingGroups";
import { CardContextMenu, useCardContextMenu, type CardMenuItem } from "../../components/CardContextMenu";

import { emptyRecordingSelection, retainRecordingSelection, selectRecording, toggleRecordingGroup } from "./recordingSelection";

import { canRetryStoppedRecording, readRetryBatch, recoveryRevision, retryBatchSubmitting, subscribeRetryBatch, submitRetryBatch, summarizeRecovery, type RecordingRetryBatch, type RetryEntry } from "./recordingRecovery";

const expansionStorageKey = "atsumi.recording-library.expanded.v1";
const CloudRecordingDialog = lazy(() => import('../cloudRecording/CloudRecordingDialog').then(module => ({ default: module.CloudRecordingDialog })));
function readExpandedGroups(): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(expansionStorageKey) ?? "null");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) {
      return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"));
    }
  } catch { /* Unavailable or invalid preferences must not block the library. */ }
  return {};
}

const duration = (value: number) => {
  const seconds = Math.max(0, Math.floor(value));
  return `${Math.floor(seconds / 3600).toString().padStart(2, "0")}:${Math.floor(seconds / 60 % 60).toString().padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
};
// Final file duration excludes the packet overlap in capture segment sums.
const displayDuration = (recording: BrowserRecording) => duration(hasCompletedMerge(recording) ? recording.merge!.durationSeconds! : recording.durationSeconds);
const bytes = (value: number) => value >= 1000 ** 3 ? `${(value / 1000 ** 3).toFixed(2)} GB` : `${(value / 1000 ** 2).toFixed(1)} MB`;
const date = (value: number) => new Date(value).toLocaleString("ko-KR", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
const dateTime = (value: number) => { const instant = new Date(value); return Number.isFinite(instant.getTime()) ? instant.toISOString() : undefined; };
export function recordingChatNote(recording: BrowserRecording): { text: string; warning: boolean } {
  if (recording.captureChat === false) return { text: "이 기록은 채팅 저장을 사용하지 않았습니다.", warning: false };
  if (recording.captureChat !== true || !recording.chatStatus) return { text: "이 기록의 채팅 저장 상태는 확인되지 않았습니다.", warning: false };
  const warning = ["failed", "unavailable", "storage_failed", "disconnected", "observer_unavailable", "queue_overflow", "unsupported_frame", "frame_too_large", "invalid_frame", "message_too_large", "message_truncated", "decode_failed", "observer_overflow", "connection_gap", "partial"].includes(recording.chatStatus);
  const text = recording.chatStatus === "storage_failed" ? "채팅 저장 실패 · 일부 기록 누락 가능" : warning ? "채팅 일부 누락 가능" : recording.status === "recording" ? "채팅 기록 중" : "저장된 채팅";
  return { warning, text: text + (Number.isSafeInteger(recording.chatCount) && recording.chatCount! >= 0 ? ` · ${recording.chatCount!.toLocaleString("ko-KR")}개 기록` : "") };
}
function ChatWarning({ recording }: { recording: BrowserRecording }) {
  const note = recordingChatNote(recording);
  return note.warning ? <span className="official-browser-saved-chat-warning" role="img" aria-label={note.text} title={note.text}>⚠</span> : null;
}
const needsAttention = (recording: BrowserRecording) => !recording.summaryPending && recording.mediaRemovedAt == null && (recording.archive?.lastError || recording.deletionPending || recording.status === "failed" || recording.status === "interrupted" && recording.ending?.reason !== "checking" || recording.progressive?.lastError || recording.merge?.status === "failed" || recording.merge?.status === "blocked" || recording.merge?.sourceCleanup?.status === "blocked" || recordingChatNote(recording).warning);
function cardState(item: BrowserRecording): { tone: string; icon: string; label: string } {
  const label = recordingStatus(item);
  if (item.mediaRemovedAt != null) return { tone: "waiting", icon: "–", label };
  if (item.summaryPending) return { tone: "waiting", icon: "…", label };
  if (item.deletionPending) return { tone: "error", icon: "×", label: "삭제 미완료" };
  if (item.workProgress || item.archive?.status === "copying") return { tone: "processing", icon: "↻", label };
  if (item.archive?.lastError || item.archive?.status === "blocked" || item.merge?.sourceCleanup?.status === "blocked") return { tone: "warning", icon: "!", label };
  if (item.archive?.status === "pending" || item.archive?.status === "cleanup_pending" || item.merge?.sourceCleanup?.status === "pending") return { tone: "waiting", icon: "…", label };
  if (hasCompletedMerge(item) && (item.status === "failed" || item.status === "interrupted" || item.partial)) return { tone: "warning", icon: "!", label };
  if (item.status === "failed" || item.partial || item.merge?.status === "failed") return { tone: "error", icon: "×", label };
  if (item.status === "interrupted" && item.ending?.reason !== "checking") return { tone: "warning", icon: "!", label };
  if (item.status === "recording") return { tone: "recording", icon: "●", label };
  if (item.ending?.reason === "checking" || item.merge?.status === "merging") return { tone: "processing", icon: "↻", label };
  if (hasCompletedMerge(item)) return { tone: "success", icon: "✓", label };
  if (needsAttention(item)) return { tone: "warning", icon: "!", label };
  return { tone: "waiting", icon: "…", label };
}
const canDelete = (item: BrowserRecording) => !item.workProgress && item.status !== "recording" && item.archive?.status !== "copying" && (item.deletionPending || item.merge?.status !== "merging" && item.merge?.sourceCleanup?.status !== "pending");

async function readFrame(recordingId: string) {
  if (!isTauri()) return null;
  const result = await invoke<ApiResult<string | null>>("chzzk_recording_thumbnail", { recordingId });
  return result.ok ? result.data : null;
}

function BroadcastGroup({ group, busy, expanded, pinned, hover, selecting, onToggle, onSelectGroup, selectedCount, selectableCount, privacy, card, onContextMenu }: {
  hover: ReturnType<typeof useRecordingHover>; selecting: boolean; pinned: boolean;
  group: RecordingGroup; busy: boolean; expanded: boolean; onToggle(): void; onSelectGroup(): void; selectedCount: number; selectableCount: number; privacy: boolean;
  card(item: BrowserRecording, part?: number): ReactNode;
  onContextMenu(event: MouseEvent<HTMLElement>, items: BrowserRecording[]): void;
}) {
  const contentId = useId();
  const root = useRef<HTMLElement>(null);
  const files = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const anchor = root.current, panel = files.current;
    if (!expanded || !anchor || !panel) return;
    const viewport = anchor.closest('.streaming-workspace');
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const bounds = viewport?.getBoundingClientRect();
      const x = bounds?.left ?? 0, y = bounds?.top ?? 0;
      const position = groupPanelPosition({
        left: rect.left - x, width: rect.width, top: rect.top - y, bottom: rect.bottom - y,
      }, bounds?.width || window.innerWidth, bounds?.height || window.innerHeight);
      const above = position.top < rect.top - y;
      Object.assign(panel.style, {
        left: position.left + x - rect.left + 'px', width: position.width + 'px',
        maxHeight: position.maxHeight + 'px', top: above ? 'auto' : 'calc(100% - 4px)',
        bottom: above ? 'calc(100% - 4px)' : 'auto',
      });
    };
    place();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(anchor);
    window.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
    };
  }, [expanded, selecting]);
  const dismiss = hover.key === group.key && !pinned ? hover.reset : onToggle;
  useEffect(() => {
    if (!expanded) return;
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || root.current?.contains(target)) return;
      if ((event.ctrlKey || event.metaKey) && target.closest('.recording-broadcast-heading')) return;
      if (!target.closest('.library-tick,.vault-selection-panel,.recording-library-selection,.recording-library-detail,.recording-library-delete-dialog,[data-card-context-menu],[aria-modal="true"]')) dismiss();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[data-card-context-menu],dialog[open]')) return;
      dismiss();
    };
    document.addEventListener("pointerdown", outside); document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", outside); document.removeEventListener("keydown", escape); };
  }, [expanded, dismiss]);
  const count = group.recordings.length;
  const cover = group.recordings.find(hasCompletedMerge);
  const total = group.recordings.reduce((sum, item) => sum + (hasCompletedMerge(item) ? item.merge!.bytes! : item.bytesWritten), 0);
  const state = cardState(group.recordings.find(item => item.status === 'recording') ?? group.recordings.find(needsAttention) ?? group.latest);
  const title = privacy ? "녹화 영상" : group.latest.title || group.latest.channelId;
  return <section ref={root} {...hover.card(group.key)} tabIndex={-1} onContextMenu={event => onContextMenu(event, group.recordings)} className={`vault-row recording-broadcast-group${group.recordings.length === 1 ? " is-single" : ""}${selectedCount ? " is-checked" : ""}`} data-selection={selectedCount ? selectedCount === selectableCount ? "all" : "some" : "none"} aria-label={privacy ? "방송 녹화 묶음" : `${group.latest.title || group.latest.channelId} 녹화 묶음`}>
    {selecting && selectableCount > 0 && <GroupCheck selected={selectedCount} total={selectableCount} disabled={busy} toggle={onSelectGroup}
      label={title + " 묶음 선택 · 작업 가능 " + selectableCount + "개"} />}
    <RecordedChannel id={group.latest.id} privacy={privacy} />
    <button type="button" className="recording-broadcast-heading vault-body" aria-expanded={expanded} aria-controls={contentId}
      title="클릭으로 목록 고정/해제 · Ctrl+클릭으로 묶음 선택/해제" aria-description={selectedCount ? `${selectedCount}개 파일 선택됨` : undefined}
      onMouseDown={event => { if (event.ctrlKey || event.metaKey || event.shiftKey) event.preventDefault(); }}
      onClick={event => { if (event.ctrlKey || event.metaKey) { event.preventDefault(); onSelectGroup(); } else onToggle(); }}>
      <LibraryCover key={cover?.merge?.file ?? group.latest.id} id={cover?.id ?? group.latest.id} read={!privacy && cover ? readFrame : undefined}
        duration={privacy ? "" : displayDuration(cover ?? group.latest)} />
      <LibrarySummary title={title} count={count} date={privacy ? "" : date((group.recordings[0] ?? group.latest).startedAt)}
        bytes={bytes(total)} checked={selectedCount} expandable
        state={<span className={`recording-library-state recording-broadcast-status is-${state.tone}`} title={state.label}>{state.label}</span>} />
    </button>
    <div ref={files} id={contentId} className="recording-broadcast-files" role="region" aria-label="묶인 녹화 파일" hidden={!expanded}>
      {expanded ? group.recordings.map((item, index) => card(item, index + 1)) : null}
    </div>
  </section>;
}
type Props = {
  recordings: BrowserRecording[]; selectedId: string | null; onSelect: (id: string | null) => void;
  disabled: boolean; privacy: boolean; retrying: boolean; openingFolder: boolean;
  onFolder: (id: string) => void; onReplay: (id: string) => void;
  onRetryMerge: (id: string) => void | Promise<boolean | void>;
  onRetryBatchItem?: (id: string) => void | Promise<boolean | void>;
  onDelete: (ids: string[]) => Promise<BrowserDeleteReport>;
  stopControl?: ReactNode;
  recoveryScope?: string;
};

/** Metadata-only browsing: entering the library never opens every video for a thumbnail. */
export function RecordingLibrary({ recordings, selectedId, onSelect, disabled, privacy, retrying, openingFolder, onFolder, onReplay, onRetryMerge, onRetryBatchItem = onRetryMerge, onDelete, stopControl, recoveryScope = "chzzk" }: Props) {
  const [cloudSource, setCloudSource] = useState<BrowserRecording | null>(null);
  const menu = useCardContextMenu();
  const [menuIds, setMenuIds] = useState<string[]>([]);
  const openMenu = (event: MouseEvent<HTMLElement>, items: BrowserRecording[]) => {
    if (event.defaultPrevented) return;
    setMenuIds(items.map(item => item.id));
    menu.open(event);
  };
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "ready" | "attention">("all");
  const { limit, batch, gridRef, more } = useRecordingRows(JSON.stringify([query, filter]));
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const { limit: diagnosticLimit, gridRef: diagnosticRef, more: moreDiagnostics } = useRecordingRows("removed");
  const [selection, setSelection] = useState(emptyRecordingSelection);
  const checked = selection.ids;
  const [checking, setChecking] = useState(false);
  const compactSingle = checking && checked.length === 1;
  useEffect(() => { if (!checked.length) setChecking(false); }, [checked.length]);
  const setChecked = (update: string[] | ((previous: string[]) => string[])) => setSelection(previous => ({ ...previous, ids: typeof update === "function" ? update(previous.ids) : update }));
  const [expandedGroups, setExpandedGroups] = useState(readExpandedGroups);
  useEffect(() => {
    // Store explicit false values too. Do not prune against a filtered or still-loading list.
    try { localStorage.setItem(expansionStorageKey, JSON.stringify(expandedGroups)); } catch { /* Optional local presentation preference. */ }
  }, [expandedGroups]);
  const [showAttempts, setShowAttempts] = useState(false);
  const [resuming, setResuming] = useState(() => retryBatchSubmitting(recoveryScope));
  const [retryBatch, setRetryBatch] = useState<RecordingRetryBatch | null>(() => readRetryBatch(recoveryScope));
  useEffect(() => {
    const refresh = () => { setRetryBatch(readRetryBatch(recoveryScope)); setResuming(retryBatchSubmitting(recoveryScope)); };
    refresh(); return subscribeRetryBatch(recoveryScope, refresh);
  }, [recoveryScope]);
  const library = useRef<HTMLElement>(null);
  const latestRecordings = useRef(recordings);
  latestRecordings.current = recordings;
  const [confirmIds, setConfirmIds] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState("");
  const [deleteFailures, setDeleteFailures] = useState<BrowserDeleteReport["failures"]>([]);
  const [deleteError, setDeleteError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const deleteInFlight = useRef(false);
  const dialogTitle = useId();
  const dialogDescription = useId();
  const active = recordings.filter(item => item.status === "recording");
  const attempts = recordings.filter(emptyRecordingAttempt);
  const diagnostics = recordings.filter(item => item.mediaRemovedAt != null);
  const saved = recordings.filter(item => item.mediaRemovedAt == null && item.status !== "recording" && !emptyRecordingAttempt(item));
  const filtered = useMemo(() => saved.filter(item => (privacy || !query.trim() || `${item.title} ${item.channelId}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
    && (filter === "all" || filter === "ready" && (hasCompletedMerge(item) || hasReplayableRanges(item)) || filter === "attention" && needsAttention(item))), [recordings, query, filter, privacy]);
  // Include in-progress files before grouping, so an active broadcast never appears twice.
  const groups = groupRecordings([...active, ...filtered]);
  const activeGroups = groups.filter(group => group.active);
  const savedGroups = groups.filter(group => !group.active);
  // Filter changes never leave invisible recordings selected for batch actions.
  useEffect(() => { setSelection(emptyRecordingSelection()); }, [query, filter, privacy]);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (confirmIds && !node.open) { node.showModal(); cancel.current?.focus(); }
    else if (!confirmIds && node.open) { node.close(); (deleteTrigger.current && !deleteTrigger.current.disabled ? deleteTrigger.current : library.current)?.focus(); }
  }, [confirmIds]);
  useEffect(() => { if (privacy) setQuery(""); }, [privacy]);
  const selected = [...active, ...filtered, ...attempts, ...diagnostics].find(item => item.id === (checked.length === 1 ? checked[0] : selectedId));
  const hover = useRecordingHover(JSON.stringify([query, filter, privacy]), !disabled && !deleting && !confirmIds && !cloudSource);
  const previewKey = groups.some(group => group.key === hover.key) ? hover.key : null;
  const isExpanded = (group: RecordingGroup) => previewKey ? previewKey === group.key : !!expandedGroups[group.key];
  useEffect(() => {
    if (!selectedId) return;
    const group = groups.find(value => value.recordings.some(item => item.id === selectedId));
    // A retained selection must not reopen a broadcast the user explicitly closed.
    if (group) setExpandedGroups(previous => previous[group.key] !== undefined ? previous : { ...previous, [group.key]: true });
  }, [selectedId]);
  const title = (item: BrowserRecording) => privacy ? "녹화 영상" : item.title || item.channelId;
  const visible = [...activeGroups, ...savedGroups.slice(0, limit)].flatMap(group => isExpanded(group) ? group.recordings : [])
    .concat(showAttempts ? attempts : [], showDiagnostics ? diagnostics.slice(0, diagnosticLimit) : []);
  const selectionScope = [...activeGroups, ...savedGroups.slice(0, limit)].flatMap(group => group.recordings)
    .concat(showAttempts ? attempts : [], showDiagnostics ? diagnostics.slice(0, diagnosticLimit) : []);
  const partNumbers = new Map<string, number>();
  for (const group of groups) {
    if (group.recordings.length > 1) group.recordings.forEach((item, index) => partNumbers.set(item.id, index + 1));
  }
  const partLabel = (item: BrowserRecording) => partNumbers.has(item.id) ? "파일 " + partNumbers.get(item.id) + " · " : "";
  const eligible = selectionScope.filter(canDelete).map(item => item.id);
  const visibleEligible = visible.filter(canDelete).map(item => item.id);
  const eligibleKey = JSON.stringify(eligible);
  useEffect(() => {
    setSelection(previous => retainRecordingSelection(previous, eligible));
  }, [eligibleKey]);
  const selecting = checked.length >= 2;
  const busy = disabled || deleting;
  const allChecked = eligible.length > 0 && eligible.every(id => checked.includes(id));
  const clearSelection = () => { setChecking(false); setSelection(emptyRecordingSelection()); };
  const selectAll = () => setSelection({ ids: eligible, anchorId: eligible[0] ?? null });
  const toggle = (id: string, shift = false) => {
    if (busy) return;
    setChecking(true);
    setSelection(previous => selectRecording(previous, id, shift ? visibleEligible : eligible, { ctrl: true, shift }));
  };
  const selectCard = (event: MouseEvent<HTMLButtonElement>, item: BrowserRecording) => {
    if (busy || event.detail > 1) return;
    const ctrl = event.ctrlKey || event.metaKey, shift = event.shiftKey;
    setChecking(ctrl || shift);
    if (ctrl || shift) event.preventDefault();
    if (eligible.includes(item.id)) {
      setSelection(previous => selectRecording(previous, item.id, shift ? visibleEligible : eligible, { ctrl, shift }));
      if (!shift && checked.includes(item.id) && (ctrl || checked.length === 1)) event.currentTarget.blur();
    } else if (!ctrl && !shift) clearSelection();
    if (!ctrl && !shift) onSelect(checked.length === 1 && checked[0] === item.id ? null : item.id);
  };
  const requestDelete = (ids: string[]) => {
    if (busy || resuming || !ids.length || ids.some(id => !recordings.some(item => item.id === id && canDelete(item)))) return;
    setDeleteError(""); setConfirmIds([...ids]);
  };
  const retryIds = checked.filter(id => recordings.some(item => item.id === id && canRetryStoppedRecording(item)));
  const allRetryIds = recordings.filter(canRetryStoppedRecording).map(item => item.id);
  const retrySummary = retryBatch ? summarizeRecovery(retryBatch, recordings) : null;
  const resumeSelected = async (ids = retryIds) => {
    if (busy || retrying || retryBatchSubmitting(recoveryScope) || !ids.length) return;
    const entries: RetryEntry[] = [...new Set(ids)].flatMap(id => {
      const current = latestRecordings.current.find(item => item.id === id);
      return current && canRetryStoppedRecording(current) ? [{ id, before: recoveryRevision(current), request: "pending" as const }] : [];
    });
    if (!entries.length) return;
    await submitRetryBatch(recoveryScope, entries, async id => {
      const current = latestRecordings.current.find(item => item.id === id);
      if (!current || !canRetryStoppedRecording(current)) return 'skipped';
      return onRetryBatchItem(id);
    });
  };
  const confirmDelete = async () => {
    if (!confirmIds?.length || busy || deleteInFlight.current) return;
    if (confirmIds.some(id => !recordings.some(item => item.id === id && canDelete(item)))) { setDeleteError("선택한 녹화의 상태가 변경되었습니다. 취소한 뒤 다시 선택해 주세요."); return; }
    deleteInFlight.current = true;
    setDeleting(true); setDeleteError(""); setDeleteNotice(""); setDeleteFailures([]);
    try {
      const report = await onDelete([...confirmIds]);
      setChecked(previous => previous.filter(id => !report.deletedIds.includes(id)));
      setDeleteNotice(report.deletedIds.length ? `${report.deletedIds.length}개 녹화를 삭제했습니다.` : "");
      setDeleteFailures(report.failures);
      setConfirmIds(null);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : "삭제 결과를 확인하지 못했습니다. 목록을 확인한 뒤 다시 시도해 주세요.");
    } finally { deleteInFlight.current = false; setDeleting(false); }
  };
  const card = (item: BrowserRecording, part?: number) => {
    const state = cardState(item);
    return <div key={item.id} tabIndex={-1} onContextMenu={event => openMenu(event, [item])} className={`recording-library-card-wrap${selecting && item.status !== "recording" ? " is-selecting" : ""}`}>
    {part === undefined ? <RecordedChannel id={item.id} privacy={privacy} /> : null}
    <button type="button" data-recording-id={item.id} className={`recording-library-card official-browser-recording-select${item.status === "recording" ? " is-recording" : ""}`} aria-pressed={checked.includes(item.id)} disabled={busy} title={!canDelete(item) ? "녹화·병합·파일 정리가 끝난 뒤 선택할 수 있습니다." : "클릭으로 선택 · Ctrl로 추가/해제 · Shift로 범위 선택"} aria-description={recordingChatNote(item).text} onClick={event => selectCard(event, item)}
      onMouseDown={event => { if (event.shiftKey) event.preventDefault(); }}
      onDoubleClick={event => { if (!busy && !event.ctrlKey && !event.metaKey && !event.shiftKey) onSelect(item.id); }}
      onKeyDown={event => {
        if (event.key === " ") { event.preventDefault(); toggle(item.id); }
        else if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) { event.preventDefault(); onSelect(item.id); }
      }}>
    <span className="recording-library-card-top"><span className="recording-library-length">{displayDuration(item)}</span></span>
    <strong>{part === undefined ? title(item) : `파일 ${part}`}</strong>
    <span className="recording-library-card-bottom"><time dateTime={dateTime(item.startedAt)}>{date(item.startedAt)}</time><span>{item.mediaRemovedAt != null ? "영상 없음" : bytes(hasCompletedMerge(item) ? item.merge!.bytes! : item.bytesWritten)} <span className={`recording-library-state is-${state.tone}`} title={recordingEndDetail(item) || undefined}>{state.label}</span> <ChatWarning recording={item} /></span></span>
    {item.workProgress ? <RecordingProgress recording={item} /> : null}
    </button>
    {selecting && item.status !== "recording" ? <input className="recording-library-check" type="checkbox" aria-label={part && partNumbers.has(item.id) ? title(item) + " 파일 " + part + " 선택" : title(item) + " 선택"} checked={checked.includes(item.id)} disabled={!canDelete(item) || busy} onChange={event => toggle(item.id, (event.nativeEvent as globalThis.MouseEvent).shiftKey)} /> : null}
  </div>;
  };
  const broadcast = (group: RecordingGroup) => <BroadcastGroup key={group.key} group={group} busy={busy} hover={hover} selecting={selecting} pinned={!!expandedGroups[group.key]} expanded={isExpanded(group)} onToggle={() => {
    if (busy) return;
    hover.reset();
    const closing = isExpanded(group) && !!expandedGroups[group.key];
    // Keep explicit closed states: replacing the map resurrected other single-file groups.
    setExpandedGroups(previous => ({ ...previous,
      ...(!closing ? Object.fromEntries(Object.keys(previous).concat(groups.map(other => other.key)).map(key => [key, false])) : {}),
      [group.key]: !closing,
    }));
    if (closing && group.recordings.some(item => item.id === selectedId)) onSelect(null);
  }} onSelectGroup={() => {
    if (busy) return;
    setChecking(true);
    setSelection(previous => toggleRecordingGroup(previous, group.recordings.filter(canDelete).map(item => item.id)));
  }}
    selectedCount={group.recordings.filter(item => checked.includes(item.id)).length} selectableCount={group.recordings.filter(canDelete).length}
    privacy={privacy} card={card} onContextMenu={openMenu} />;
  const singleDetail = selected ? <section className="recording-library-detail official-browser-files" aria-label="공식 녹화 파일">
      <div className="recording-library-detail-heading"><span>선택한 녹화</span><button type="button" className="recording-library-detail-close" aria-label="녹화 상세 닫기" disabled={busy} onClick={() => { clearSelection(); onSelect(null); }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg></button><h3>{title(selected)}</h3><p>{date(selected.startedAt)}</p></div>
      <RecordedChannel id={selected.id} privacy={privacy} />
      <p className="official-browser-muted" title={recordingChatNote(selected).text}>{displayDuration(selected)} · {selected.mediaRemovedAt != null ? "영상 없음" : bytes(hasCompletedMerge(selected) ? selected.merge!.bytes! : selected.bytesWritten)} <span className={`recording-library-state is-${cardState(selected).tone}`} title={recordingEndDetail(selected) || undefined}>{cardState(selected).label}</span> <ChatWarning recording={selected} /></p>
      {selected.partial && selected.mediaRemovedAt == null ? <p className="official-browser-note">영상 일부가 저장되지 않았을 수 있습니다.</p> : null}
      {selected.deletionPending ? <p className="official-browser-note">삭제 미완료 · 선택 삭제로 다시 시도해 주세요.</p> : <RecordingPlayback key={selected.id} recording={selected} disabled={busy} privacyMode={privacy} retrying={retrying || resuming} onReplay={onReplay} onRetryMerge={onRetryMerge} />}
      <button type="button" className="recording-library-cloud" disabled={busy || privacy || selected.deletionPending} onClick={() => setCloudSource(selected)}>YouTube 보관</button>
      {checked.length === 1 && checked[0] === selected.id ? <div className="recording-library-single-actions"><span role="status">1개 선택</span><button ref={deleteTrigger} type="button" className="recording-library-delete" disabled={busy || !canDelete(selected)} onClick={() => requestDelete([selected.id])}>녹화 삭제</button></div> : null}
    </section> : null;
  return <section ref={library} tabIndex={-1} className="recording-library" aria-label="녹화 목록" onKeyDown={event => {
    if (busy || confirmIds || (event.target as HTMLElement).closest('input:not([type="checkbox"]),textarea,select,[contenteditable="true"]')) return;
    if (event.target instanceof Element && event.target.closest('.library-work')) return;
    if (event.key === "Escape" && hover.key && !expandedGroups[hover.key]) { event.preventDefault(); event.stopPropagation(); hover.reset(); return; }
    if (event.key === "Escape" && checked.length) { event.preventDefault(); event.stopPropagation(); clearSelection(); }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && !event.altKey && !event.repeat) { event.preventDefault(); event.stopPropagation(); if (event.shiftKey) clearSelection(); else selectAll(); }
    if (event.key === "Delete" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && checked.length) { event.preventDefault(); event.stopPropagation(); requestDelete(checked); }
  }}>
    <header className="recording-library-heading library-toolbar vault-toolbar"><div><h2>녹화 목록</h2><p>저장 영상 {saved.length.toLocaleString("ko-KR")}개{active.length ? ` · 녹화 중 ${active.length}개` : ""}</p></div>
      <div className="recording-library-heading-actions library-tools">
        <WorkPanel icon="search" title="녹화 검색·필터" count={Number(!!query.trim()) + Number(filter !== "all")}>
          <div className="recording-library-toolbar"><div className="recording-library-filters ink-switch ink-switch-three" role="group" aria-label="녹화 필터">{([ ["all", "전체"], ["ready", "재생 가능"], ["attention", "확인 필요"] ] as const).map(([value, label]) => <button type="button" key={value} disabled={busy} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div><WorkspaceSearchField><input type="search" aria-label="녹화 검색" placeholder="제목·채널 검색" value={query} disabled={privacy || busy} onChange={event => setQuery(event.target.value)} /></WorkspaceSearchField></div>
          {(query || filter !== "all") && <button type="button" disabled={busy} onClick={() => { setQuery(""); setFilter("all"); }}>초기화</button>}
        </WorkPanel>
        {compactSingle && <SelectionPanel count={1}>{singleDetail}</SelectionPanel>}
        {selecting && <div className="recording-library-selection vault-selection" role="toolbar" aria-label="선택한 녹화 작업">
          <SelectionPanel count={checked.length}>
            <SelectionReview disabled={busy || resuming} uncheck={id => toggle(id)}
              files={selectionScope.filter(item => checked.includes(item.id)).map(item => ({
                id: item.id, title: title(item), info: privacy ? "녹화 영상" : partLabel(item) + date(item.startedAt) + " · " + displayDuration(item),
                bytes: hasCompletedMerge(item) ? item.merge!.bytes! : item.bytesWritten,
              }))} />
          </SelectionPanel>
          <LibraryButton icon="all" label={allChecked ? "전체 해제" : "전체 선택"} disabled={busy || !eligible.length} onClick={allChecked ? clearSelection : selectAll} />
          <LibraryButton icon="retry" label="병합 재개" count={retryIds.length} disabled={busy || retrying || resuming || !retryIds.length} aria-busy={resuming}
            title={`선택한 파일 중 ${retryIds.length}개 병합·정리 재시도`} onClick={() => void resumeSelected()} />
          <LibraryButton ref={deleteTrigger} icon="delete" label="선택 삭제" disabled={busy || resuming} onClick={() => requestDelete(checked)} />
          <LibraryButton icon="clear" label="선택 해제" disabled={busy} onClick={clearSelection} />
        </div>}
        <LibraryButton icon="folder" label={openingFolder ? "여는 중…" : "저장 폴더 열기"} disabled={busy || selecting || !selected || openingFolder}
          title={openingFolder ? "여는 중…" : !selected || selecting ? "녹화 파일 1개를 선택하세요" : "선택한 녹화의 저장 폴더 열기"}
          aria-busy={openingFolder} onClick={() => selected && onFolder(selected.id)} />
        <WorkPanel count={active.length + allRetryIds.length + (retrySummary?.counts.running ?? 0)}>
          <div className="vault-job-actions">{stopControl}<div className="recording-library-retry"><button type="button" className="recording-library-retry-all" disabled={busy || retrying || resuming || !allRetryIds.length} aria-busy={resuming} onClick={() => void resumeSelected(allRetryIds)} title="중단된 파일의 이동·병합·검증을 다시 시도합니다. 녹화 중인 파일과 이미 처리된 파일은 제외합니다.">{resuming ? "재시도 요청 중…" : `문제 녹화 다시 시도${allRetryIds.length ? ` (${allRetryIds.length})` : ""}`}</button></div></div>
          {retrySummary ? <div className="recording-library-retry-progress" aria-label="녹화 재처리 진행"><div role="status"><strong>{resuming ? "재시도 요청 중" : retrySummary.settled === retrySummary.total ? "재처리 결과" : "재처리 진행"}</strong><span>완료 {retrySummary.counts.complete}/{retrySummary.total}{retrySummary.counts.running ? ` · 진행 ${retrySummary.counts.running}` : ""}{retrySummary.counts.waiting ? ` · 대기 ${retrySummary.counts.waiting}` : ""}{retrySummary.counts.checking ? ` · 상태 확인 ${retrySummary.counts.checking}` : ""}{retrySummary.counts.failed ? ` · 실패 ${retrySummary.counts.failed}` : ""}{retrySummary.counts.skipped ? ` · 제외 ${retrySummary.counts.skipped}` : ""}</span></div><progress aria-label="재처리 결과 확인" max={retrySummary.total || 1} value={retrySummary.settled} />{retrySummary.running ? <div className="recording-library-retry-current"><span>{privacy ? "녹화 영상" : retrySummary.running.title || retrySummary.running.channelId} · {recordingStatus(retrySummary.running)}</span><RecordingProgress recording={retrySummary.running} /></div> : null}</div> : null}
          {!active.length && !allRetryIds.length && !retrySummary && <p className="library-work-empty">진행 중인 작업이 없습니다.</p>}
        </WorkPanel>
      </div>
    </header>
    {activeGroups.length ? <section className="recording-library-active" aria-label="진행 중인 녹화"><h3>지금 녹화 중</h3><div>{activeGroups.map(broadcast)}</div></section> : null}


    {retrySummary?.counts.failed ? <p role="alert" className="recording-library-delete-errors">{retrySummary.counts.failed}개 재처리 실패 · 해당 파일의 문제 확인에서 원인을 볼 수 있습니다.</p> : null}
    {deleteNotice ? <p role="status" className="recording-library-delete-notice">{deleteNotice}</p> : null}
    {deleteFailures.length ? <div role="alert" className="recording-library-delete-errors"><strong>{deleteFailures.length}개는 삭제하지 못했습니다.</strong><ul>{deleteFailures.map(failure => <li key={failure.id}><b>{recordings.find(item => item.id === failure.id) ? title(recordings.find(item => item.id === failure.id)!) : "녹화 영상"}</b> — {failure.error.message}</li>)}</ul></div> : null}
    <div className="recording-library-layout"><div className="recording-library-browse">
      <div ref={savedGroups.length ? gridRef : null} className="recording-library-grid">{savedGroups.slice(0, limit).map(broadcast)}</div>
      {attempts.length ? <details className="recording-library-attempts" onToggle={event => setShowAttempts(event.currentTarget.open)}><summary>시작 실패 {attempts.length}개</summary>{showAttempts ? <div className="recording-library-grid">{attempts.map(item => card(item))}</div> : null}</details> : null}
      {diagnostics.length ? <details className="recording-library-attempts" onToggle={event => setShowDiagnostics(event.currentTarget.open)}><summary>영상 삭제 기록 {diagnostics.length}개</summary>{showDiagnostics ? <><div ref={diagnosticRef} className="recording-library-grid">{diagnostics.slice(0, diagnosticLimit).map(item => card(item))}</div>{diagnostics.length > diagnosticLimit ? <button type="button" onClick={moreDiagnostics}>기록 더 보기</button> : null}</> : null}</details> : null}
      {!filtered.length && (saved.length > 0 || !activeGroups.length) ? <div className="recording-library-empty"><strong>{saved.length ? "조건에 맞는 녹화가 없습니다" : "아직 저장한 영상이 없습니다"}</strong><p>{saved.length ? "검색어나 필터를 바꿔 보세요." : "녹화를 마치면 이곳에서 영상과 채팅을 함께 볼 수 있습니다."}</p></div> : null}
      {savedGroups.length > limit ? <LoadMoreButton count={<> · {Math.min(batch, savedGroups.length - limit)}개</>} onClick={more} /> : null}
    </div>
    {selected && !selecting && !compactSingle ? singleDetail : null}
    </div>
    <CardContextMenu anchor={menu.anchor} close={menu.close} label={menuIds.length === 1 ? "녹화 파일" : "방송 녹화 파일"} items={menuIds.flatMap((id, index): CardMenuItem[] => {
      const item = recordings.find(value => value.id === id);
      if (!item) return [];
      const prefix = menuIds.length > 1 ? `파일 ${index + 1} · ` : "";
      return [
        { id: `play-${id}`, label: prefix + "재생", icon: "play", disabled: busy || privacy || !(hasCompletedMerge(item) || hasReplayableRanges(item)), action: () => onReplay(id) },
        { id: `cloud-${id}`, label: prefix + "YouTube 보관", icon: "folder", disabled: busy || privacy || !!item.deletionPending, action: () => setCloudSource(item) },
        { id: `folder-${id}`, label: prefix + "폴더 열기", icon: "folder", disabled: busy || openingFolder, action: () => onFolder(id) },
        { id: `delete-${id}`, label: prefix + "삭제", icon: "remove", danger: true, disabled: busy || !canDelete(item), action: () => requestDelete([id]) },
      ];
    })} />
    <dialog ref={dialog} className="recording-library-delete-dialog" aria-labelledby={dialogTitle} aria-describedby={dialogDescription} aria-busy={deleting} onCancel={event => { event.preventDefault(); if (!deleteInFlight.current) setConfirmIds(null); }}>
      <h3 id={dialogTitle}>녹화 {confirmIds?.length ?? 0}개를 삭제할까요?</h3>
      <p id={dialogDescription}>선택한 녹화 폴더의 영상·원본 조각·채팅·부가정보와 채팅 검색 데이터를 삭제합니다. 휴지통으로 이동하지 않으며 복구할 수 없습니다.</p>
      <ul>{confirmIds?.map(id => { const item = recordings.find(item => item.id === id); return <li key={id}>{item && !privacy ? partLabel(item) + title(item) + " · " + date(item.startedAt) + " · " + displayDuration(item) : "녹화 영상"}</li>; })}</ul>
      {deleteError ? <p role="alert" className="official-browser-error">{deleteError}</p> : null}
      <footer><button ref={cancel} type="button" disabled={deleting} onClick={() => setConfirmIds(null)}>취소</button><button type="button" className="recording-library-delete" disabled={disabled || deleting || !confirmIds?.length} onClick={() => void confirmDelete()}>{deleting ? "삭제 중…" : "삭제"}</button></footer>
    </dialog>
    {cloudSource ? <Suspense fallback={null}><CloudRecordingDialog source={{ provider: 'chzzk', recordingId: cloudSource.id }} title={cloudSource.title || cloudSource.channelId} pendingRecording={(recordings.find(item => item.id === cloudSource.id) ?? cloudSource).status === 'recording' || ['queued', 'merging'].includes((recordings.find(item => item.id === cloudSource.id) ?? cloudSource).merge?.status ?? '')} privacyMode={privacy} onClose={() => setCloudSource(null)} /></Suspense> : null}
  </section>;
}

function RecordingProgress({ recording }: { recording: BrowserRecording }) {
  const work = recording.workProgress!;
  const measured = work.total != null && Number.isFinite(work.total) && work.total > 0 && Number.isFinite(work.completed) && work.completed >= 0;
  const percent = measured ? Math.min(100, Math.max(0, work.completed / work.total! * 100)) : undefined;
  const detail = work.unit === "bytes" ? bytes(work.completed) + (measured ? " / " + bytes(work.total!) : " 확인") : recordingStatus(recording);
  return <span className="recording-work" title={detail}>
    <span className="recording-work-track" role="progressbar" aria-label={recordingStatus(recording)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
      <span className={measured ? "" : "is-indeterminate"} style={measured ? { width: percent + "%" } : undefined} />
    </span>
    {work.unit === "bytes" ? <span className="recording-work-detail">{detail}</span> : null}
  </span>;
}
