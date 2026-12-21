import type { GalleryDisplayMode } from "../core/types";
import { RoseSwitch } from "./RoseSwitch";

type GalleryDisplayModeControlProps = {
  value: GalleryDisplayMode;
  onChange: (mode: GalleryDisplayMode) => void;
};

export function GalleryDisplayModeControl({ value, onChange }: GalleryDisplayModeControlProps) {
  return (
    <RoseSwitch<GalleryDisplayMode>
      className="gallery-display-mode-control" label="앨범 카드 표시 방식" value={value} onChange={onChange}
      options={[{ value: "detail", label: "상세" }, { value: "compact", label: "요약" }]}
    />
  );
}
