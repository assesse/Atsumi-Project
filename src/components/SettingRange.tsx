import type { ComponentPropsWithoutRef, CSSProperties } from "react";

export function SettingRange(props: ComponentPropsWithoutRef<"input">) {
  const min = Number(props.min), max = Number(props.max);
  const fraction = Math.max(0, Math.min(1, (Number(props.value) - min) / (max - min)));
  return <input {...props} type="range" style={{ "--range-fill": fraction * 100 + "%" } as CSSProperties} />;
}
