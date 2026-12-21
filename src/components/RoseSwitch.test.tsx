import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FavoriteKinds } from "./FavoritesHeader";
import { GalleryDisplayModeControl } from "./GalleryDisplayModeControl";

describe("아츠미 로즈 보기 전환", () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  async function press(key: string, ctrlKey = false) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ctrlKey });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  it("keeps one tab stop per group, skips disabled boards, and preserves other views", async () => {
    const change = vi.fn(), boards = vi.fn();
    function Views() {
      const [kind, setKind] = useState<"album" | "page">("album");
      return <>
        <FavoriteKinds value={kind} counts={{ album: 123456, page: 0 }} boards={{ disabled: true, onSelect: boards }}
          onChange={next => { change(next); setKind(next); }} />
        <GalleryDisplayModeControl value="compact" onChange={change} />
      </>;
    }
    await act(async () => root.render(<Views />));
    const favorites = host.querySelector<HTMLElement>('[aria-label="즐겨찾기 종류"]')!;
    const buttons = favorites.querySelectorAll("button");
    expect(favorites.style.getPropertyValue("--segments")).toBe("3");
    expect(buttons[0]).toHaveAccessibleName("앨범 123,456");
    expect(buttons[1]).toHaveAccessibleName("페이지 0");
    expect(buttons[2]).toBeDisabled();
    expect(host.querySelectorAll('button[tabindex="0"]')).toHaveLength(2);
    buttons[0]!.focus();
    await press("ArrowLeft");
    expect(buttons[1]).toHaveFocus();
    expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    expect(favorites.style.getPropertyValue("--selected")).toBe("1");
    expect(buttons[0]).toHaveAttribute("tabindex", "-1");
    expect(host.querySelector(".gallery-display-mode-control [aria-pressed=true]")).toHaveTextContent("요약");
    expect(await press("ArrowRight", true)).toBe(false);
    await press("End");
    await act(async () => buttons[1]!.click());
    expect(change).toHaveBeenCalledExactlyOnceWith("page");
    await press("ArrowRight");
    expect(buttons[0]).toHaveFocus();
    expect(boards).not.toHaveBeenCalled();
  });

  it("supports enabled boards, Home/End and a two-option switch without duplicate requests", async () => {
    const change = vi.fn(), onSelect = vi.fn();
    const favorites = (value: "album" | "boards") => <FavoriteKinds value={value} onChange={change} boards={{ disabled: false, onSelect }} />;
    await act(async () => root.render(favorites("album")));
    host.querySelector("button")!.focus();
    await press("End");
    expect(onSelect).toHaveBeenCalledOnce();
    await act(async () => root.render(favorites("boards")));
    expect(document.activeElement).toHaveTextContent("내 보드");
    expect(document.activeElement).toHaveAttribute("aria-pressed", "true");
    await press("Home");
    expect(change).toHaveBeenCalledExactlyOnceWith("album");
    change.mockClear();
    await act(async () => root.render(<GalleryDisplayModeControl value="detail" onChange={change} />));
    const modes = host.querySelectorAll("button");
    await act(async () => { modes[0]!.click(); modes[1]!.click(); });
    expect(change).toHaveBeenCalledExactlyOnceWith("compact");
    expect(host.querySelector(".rose-switch")).toHaveAccessibleName("앨범 카드 표시 방식");
  });
});
