export type GalleryVisibilityControlsProps = {
  visibility: boolean;
  onChange: (include: boolean) => void;
};

export function GalleryVisibilityControls({ visibility, onChange, label }: GalleryVisibilityControlsProps & { label: string }) {
  return <div className="explore-visibility" role="group" aria-label={label}>
    <label title="제외됨 · 중복 후보 · 다운로드 완료">
      <input type="checkbox" checked={visibility} onChange={event => onChange(event.currentTarget.checked)} />
      처리분 포함
    </label>
  </div>;
}
