import type { ReactNode } from "react";

type FavoriteKind = "album" | "page";

export function FavoritesHeading() {
  return (
    <section className="page-heading favorites-heading">
      <div><span className="eyebrow">MY FAVORITES</span><h1>내 즐겨찾기</h1></div>
    </section>
  );
}

type FavoriteKindsProps = {
  value: FavoriteKind | null;
  onChange: (kind: FavoriteKind) => void;
  counts?: Record<FavoriteKind, number>;
  className?: string;
  children?: ReactNode;
};

export function FavoriteKinds({ value, onChange, counts, className = "", children }: FavoriteKindsProps) {
  return (
    <div className={`workspace-segments ${className}`.trim()} role="group" aria-label="즐겨찾기 종류">
      {(["album", "page"] as const).map(kind => (
        <button type="button" key={kind} aria-pressed={value === kind} onClick={() => onChange(kind)}>
          {kind === "album" ? "앨범" : "페이지"}{counts && ` ${counts[kind]}`}
        </button>
      ))}
      {children}
    </div>
  );
}
