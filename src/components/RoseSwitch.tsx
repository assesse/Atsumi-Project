import type { CSSProperties, KeyboardEvent } from "react";

type Choice<T> = { value: T; label: string; count?: number; disabled?: boolean; tour?: string };

type RoseSwitchProps<T extends string> = {
  label: string;
  className: string;
  value: T;
  options: readonly Choice<T>[];
  onChange: (value: T) => void;
  onReselect?: (value: T) => void;
};

export function RoseSwitch<T extends string>({ label, className, value, options, onChange, onReselect }: RoseSwitchProps<T>) {
  const selected = options.findIndex(option => option.value === value);
  const tabStop = selected >= 0 && !options[selected]?.disabled ? selected : options.findIndex(option => !option.disabled);

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.defaultPrevented) return;
    const { key } = event;
    if (key !== "ArrowRight" && key !== "ArrowLeft" && key !== "Home" && key !== "End") return;
    event.preventDefault();
    event.stopPropagation();
    const enabled = options.flatMap((option, i) => option.disabled ? [] : [i]);
    const step = key === "ArrowRight" ? 1 : -1;
    const next = key === "Home" ? enabled[0] : key === "End" ? enabled[enabled.length - 1]
      : enabled[(enabled.indexOf(index) + step + enabled.length) % enabled.length];
    if (next === undefined) return;
    const option = options[next];
    if (!option) return;
    event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
    if (selected !== next) onChange(option.value);
  }

  return (
    <div className={`rose-switch ${className}`} role="group" aria-label={label} data-mode={value}
      style={{ "--segments": options.length, "--selected": selected } as CSSProperties}>
      {options.map((option, index) => (
        <button key={option.value} type="button" data-tour={option.tour} disabled={option.disabled} aria-pressed={selected === index}
          aria-label={option.count === undefined ? undefined : `${option.label} ${option.count.toLocaleString("ko-KR")}`}
          tabIndex={index === tabStop ? 0 : -1}
          onKeyDown={event => move(event, index)}
          onClick={() => index === selected ? onReselect?.(option.value) : onChange(option.value)}>
          {option.label}{option.count !== undefined && <span className="rose-switch-count"> {option.count.toLocaleString("ko-KR")}</span>}
        </button>
      ))}
    </div>
  );
}
