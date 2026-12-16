import type { EditionBatchProgress } from '../downloadOverlap/editionBatch';
import './OverlapBatchStatus.css';

export function OverlapBatchStatus({ progress, galleryId, waiting = 0, onReview }: {
  progress: EditionBatchProgress; galleryId?: number; waiting?: number; onReview: () => void;
}) {
  const done = progress.completedKeys.length;
  const phase = progress.failure ? '처리 확인 필요' : progress.decisionSaved ? '판정 저장됨 · 후속 처리 중' : '판본 적용 중';
  return <aside className="overlap-batch-status" aria-label="판본 적용 진행 상황">
    <span role="status">
      {galleryId ? '#' + galleryId + ' · ' : ''}{phase}
      {(!progress.decisionSaved || progress.total > 1) && ' · ' + done + '/' + progress.total}
      {waiting > 0 && ' · 대기 ' + waiting + '건'}
    </span>
    <button type="button" className="text-button" onClick={onReview}>{progress.failure ? '다시 확인' : '검토 보기'}</button>
    {progress.failure ? <span role="alert">{progress.failure}</span>
      : <progress max={Math.max(1, progress.total)} value={progress.total > 1 ? done : undefined} aria-label="판본 처리 진행률" />}
  </aside>;
}
