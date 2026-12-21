import { RoseSwitch } from "./RoseSwitch";

type FavoriteKind = "album" | "page";

export function FavoritesHeading() {
  return (
    <section className="page-heading favorites-heading">
      <div><span className="eyebrow">MY FAVORITES</span><h1>내 즐겨찾기</h1></div>
    </section>
  );
}

type FavoriteKindsProps = {
  value: FavoriteKind | "boards";
  onChange: (kind: FavoriteKind) => void;
  counts?: Record<FavoriteKind, number>;
  className?: string;
  boards?: { disabled: boolean; onSelect: () => void };
};

export function FavoriteKinds({ value, onChange, counts, className = "", boards }: FavoriteKindsProps) {
  return (
    <RoseSwitch<FavoriteKind | "boards">
      className={`workspace-segments ${className}`.trim()} label="즐겨찾기 종류" value={value}
      options={[
        { value: "album", label: "앨범", count: counts?.album },
        { value: "page", label: "페이지", count: counts?.page },
        ...(boards ? [{ value: "boards" as const, label: "내 보드", disabled: boards.disabled }] : []),
      ]}
      onChange={next => next === "boards" ? boards?.onSelect() : onChange(next)}
    />
  );
}
