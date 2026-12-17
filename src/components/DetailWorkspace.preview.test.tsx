import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockGalleries } from "../data/mockGalleries";
import { ThumbnailClient, type ThumbnailRequest } from "../thumbnail";
import { PersonalLibraryProvider } from "../features/personalLibrary/PersonalLibraryProvider";
import { createBrowserLibraryApi } from "../features/personalLibrary/api";
import { DetailWorkspace } from "./DetailWorkspace";

const dispose: (() => Promise<void>)[] = [];
let dialogDescriptors: (readonly [string, PropertyDescriptor | undefined])[] = [];
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", vi.fn(() => 0));
  dialogDescriptors = ["showModal", "close"].map((name) => [name, Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, name)] as const);
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", { configurable: true, value: function (this: HTMLDialogElement) { this.open = true; } });
  Object.defineProperty(HTMLDialogElement.prototype, "close", { configurable: true, value: function (this: HTMLDialogElement) { this.open = false; } });
});
afterEach(async () => {
  for (const cleanup of dispose.splice(0)) await cleanup();
  vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals();
  for (const [name, descriptor] of dialogDescriptors) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name);
  }
});

async function mount(start = 1, count = 5, options: Partial<ComponentProps<typeof DetailWorkspace>> = {}) {
  const gallery = { ...mockGalleries[0]!, pages: count, relatedIds: [], download: undefined,
    pageDimensions: Array.from({ length: count }, (_, i) => ({ sourcePage: i + 1, width: i === 2 ? 1800 : 800, height: 1200 })) };
  const resolve = vi.fn((_request: ThumbnailRequest) => ({ kind: "missing" as const, reason: "offline fixture" }));
  const client = new ThumbnailClient({ resolve });
  const storage = new Map<string, string>();
  const api = createBrowserLibraryApi({ getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => { storage.set(key, value); } });
  const container = document.createElement("div"); document.body.append(container);
  const root = createRoot(container);
  dispose.push(async () => { await act(async () => root.unmount()); container.remove(); client.dispose(); });
  let overrides = options;
  const render = () => root.render(<PersonalLibraryProvider api={api}><DetailWorkspace
    tabs={[gallery.id]} activeId={gallery.id} minimized={false} galleries={new Map([[gallery.id, gallery]])}
    favoriteMetadata={new Set()} thumbnailClient={client} pageOpenRequest={{ galleryId: gallery.id, page: start, sequence: 1 }}
    onActivate={vi.fn()} onClose={vi.fn()} onCloseAll={vi.fn()} onMinimize={vi.fn()} onRestore={vi.fn()}
    onOpenRelated={vi.fn()} onQueue={vi.fn()} onMetadataSearch={vi.fn()} onMetadataFavorite={vi.fn()} {...overrides} />
  </PersonalLibraryProvider>);
  await act(async () => render());
  const dialog = container.querySelector<HTMLDialogElement>(".page-preview-dialog")!;
  const button = (label: string) => dialog.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  const click = async (label: string) => { await act(async () => button(label).click()); };
  const key = async (key: string, target: EventTarget = window) => { await act(async () => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }))); };
  const pages = () => [...dialog.querySelectorAll<HTMLButtonElement>(".bookmark-toggle")].map((b) => b.querySelector(".bookmark-page-icon > span")?.textContent?.replace(/p$/, ""));
  return { dialog, button, click, key, pages, resolve, container, gallery,
    update: async (props: Partial<ComponentProps<typeof DetailWorkspace>>) => { overrides = {...overrides, ...props}; await act(async()=>render()); } };
}

it("resumes sheet shortcuts after confirming a page and ignores hidden panels and inactive workspaces", async () => {
  const f = await mount(1, 41, { pageOpenRequest: undefined });
  const sheet = f.container.querySelector<HTMLElement>(".detail-workspace")!;
  const start = () => sheet.querySelector(".preview-thumb")?.getAttribute("title");
  const field = sheet.querySelector<HTMLInputElement>('[aria-label="페이지 번호로 이동"]')!;
  field.focus();
  await f.key("ArrowRight", field);
  expect(start()).toBe("1페이지 확대");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "12");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await f.key("Enter", field);
  expect(start()).toBe("10페이지 확대");
  expect(document.activeElement).not.toBe(field);
  const panel = document.createElement("div");
  panel.className = "activity-panel";
  f.container.append(panel);
  await f.key("ArrowRight");
  expect(start()).toBe("10페이지 확대");
  panel.hidden = true;
  await f.key("ArrowRight");
  expect(start()).toBe("19페이지 확대");
  await f.key("ㅁ");
  expect(start()).toBe("10페이지 확대");
  await f.key("ㅇ");
  expect(start()).toBe("19페이지 확대");
  sheet.setAttribute("inert", "");
  await f.key("ArrowLeft");
  expect(start()).toBe("19페이지 확대");
  sheet.removeAttribute("inert");
  await f.key("ArrowLeft");
  expect(start()).toBe("10페이지 확대");
});

it("displays cached sheet pages without waiting for the viewport observer", async () => {
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} unobserve() {} });
  const resolve = vi.fn((_request: ThumbnailRequest) => ({
    kind: "image" as const, url: "https://fixture.test/preview.png", width: 180, height: 240,
  }));
  const client = new ThumbnailClient({ resolve });
  try {
    const f = await mount(1, 20, { pageOpenRequest: undefined, thumbnailClient: client });
    const images = () => f.container.querySelectorAll('.preview-thumb img[loading="eager"]');
    expect(images()).toHaveLength(9);
    await act(async () => f.container.querySelector<HTMLButtonElement>('[aria-label="다음 미리보기 묶음"]')!.click());
    expect(images()).toHaveLength(9);
    expect(images()[0]).toHaveAttribute("alt", f.gallery.title + " 10페이지 미리보기");
    expect(resolve.mock.calls.filter(([{ key }]) => key.kind === "source-page" && key.page === 10)).toHaveLength(1);
    await act(async () => f.container.querySelector<HTMLButtonElement>('[aria-label="다음 미리보기 묶음"]')!.click());
    expect(images()).toHaveLength(2);
  } finally { client.dispose(); }
});

describe("page preview overlay and resilient spread", () => {
  it("keeps landscape/portrait pairs and trailing black space in two-page mode", async () => {
    const f = await mount();
    await f.click("두쪽 보기");
    expect(f.pages()).toEqual(["1", "2"]);
    expect(f.dialog.querySelector(".bookmark-toggle small")).toBeNull();
    await f.key("ArrowRight");
    expect(f.dialog).toHaveAttribute("data-page-preview-view", "spread");
    expect(f.pages()).toEqual(["3", "4"]);
    expect(f.button("두쪽 보기")).toHaveAttribute("aria-pressed", "true");
    expect(f.dialog.querySelector(".is-right")).toHaveClass("is-turning");
    expect(f.dialog.querySelector(".page-preview-chevron-pulse")).not.toBeNull();
    await f.key("d");
    expect(f.pages()).toEqual(["5"]);
    expect(f.dialog.querySelector(".page-preview-media-stage")?.lastElementChild).toHaveClass("page-preview-empty-slot");
    expect(f.dialog.querySelector(".page-preview-navigation")).toHaveTextContent("5/5");
    expect(f.button("다음 페이지")).toBeDisabled();
    await f.key("d");
    expect(f.pages()).toEqual(["5"]);
    await f.key("a");
    expect(f.pages()).toEqual(["3", "4"]);
    expect(f.resolve.mock.calls.every(([r]) => r.key.kind !== "source-page" || (r.key.page >= 1 && r.key.page <= 5))).toBe(true);
  });

  it("preserves a leading blank, RTL order, and real page bookmarks without changing the pair offset", async () => {
    const f = await mount(2);
    await f.click("두쪽 보기");
    await f.key("a");
    expect(f.dialog.querySelector(".page-preview-media-stage")?.firstElementChild).toHaveClass("page-preview-empty-slot");
    expect(f.pages()).toEqual(["1"]);
    expect(f.button("이전 페이지")).toBeDisabled();
    await f.click("읽기 방향");
    expect(f.dialog.querySelector(".page-preview-media-stage")?.lastElementChild).toHaveClass("page-preview-empty-slot");
    await f.key("a");
    expect(f.pages()).toEqual(["3", "2"]);
    await f.key("d");
    await f.click("두쪽 보기");
    expect(f.dialog).toHaveAttribute("data-page-preview-view", "single");
    expect(f.pages()).toEqual(["1"]);
    expect(f.dialog.querySelector(".page-preview-empty-slot")).toBeNull();
  });

  it("pins all controls beyond the timeout and remembers the preference", async () => {
    const f = await mount();
    vi.useFakeTimers();
    expect(f.dialog).toHaveAttribute("data-controls-visible", "false");
    await act(async () => f.dialog.dispatchEvent(new MouseEvent("pointermove", { bubbles: true })));
    await act(async () => vi.advanceTimersByTime(1900));
    expect(f.dialog).toHaveAttribute("data-controls-visible", "false");
    await f.click("UI 고정");
    await act(async () => vi.advanceTimersByTime(10000));
    expect(f.dialog).toHaveAttribute("data-controls-visible", "true");
    expect(localStorage.getItem("atsumi.pagePreview.controlsPinned")).toBe("true");
    await f.click("UI 고정 해제");
    await act(async () => vi.advanceTimersByTime(1900));
    expect(f.dialog).toHaveAttribute("data-controls-visible", "false");
  });

  it("restores the front preview on Alt-Tab and handles keys from bookmark buttons without disrupting editors", async () => {
    const f = await mount();
    const background = document.createElement("input"); document.body.append(background);
    dispose.push(async () => background.remove());
    background.focus();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.activeElement).toBe(f.dialog);
    const bookmark = f.button("1페이지 즐겨찾기 저장");
    bookmark.focus();
    await f.key("ArrowRight", bookmark);
    expect(f.pages()).toEqual(["2"]);
    const editor = document.createElement("textarea"); f.dialog.append(editor); editor.focus();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.activeElement).toBe(editor);
    await f.key("ArrowRight", editor);
    expect(f.pages()).toEqual(["2"]);
    editor.remove();
    const modal = document.createElement("dialog"); modal.open = true; modal.tabIndex = -1; document.body.append(modal); modal.focus();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.activeElement).toBe(modal);
    await f.key("ArrowRight", modal);
    expect(f.pages()).toEqual(["2"]);
    modal.remove();
    await f.click("페이지 미리보기 닫기");
    const inactiveLibrary = document.createElement("main");
    inactiveLibrary.dataset.galleryShortcutsSuspended = ""; inactiveLibrary.hidden = true;
    document.body.append(inactiveLibrary); background.focus();
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(document.activeElement).toBe(document.querySelector('.detail-tabs [aria-selected="true"]'));
    inactiveLibrary.remove();
  });
});

it("keeps the album and page count outside the controls that auto-hide", async () => {
  const f = await mount(11,130,{ previewOnly:true, previewAlbumPosition:{ index:10,total:12,label:"Artist" } });
  expect(f.container.querySelector(".detail-workspace")).toBeNull();
  expect(f.dialog).toHaveAttribute("open");
  expect(f.dialog).toHaveAttribute("data-controls-visible","false");
  const count=f.dialog.querySelector(".page-preview-navigation")!;
  expect(count.closest(".page-preview-controls")).toBeNull();
  expect(count).toHaveTextContent("[10/12]11/130");
  await f.click("두쪽 보기");
  expect(count).toHaveTextContent("[10/12]11–12/130");
});

it("handles Q/E only in the foreground reader and keeps page shortcuts separate", async () => {
  const navigate=vi.fn();
  const f=await mount(1,5,{onPreviewNavigateAlbum:navigate,previewOnly:true});
  await f.key("q"); await f.key("E");
  await act(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"ㄷ",code:"KeyE",cancelable:true})));
  expect(navigate.mock.calls).toEqual([[-1],[1],[1]]);
  await f.key("d"); expect(f.pages()).toEqual(["2"]);
  const editor=document.createElement("input");f.dialog.append(editor);
  await f.key("e",editor);editor.remove();
  for (const modifier of ["ctrlKey","shiftKey","altKey","metaKey","isComposing"]) {
    await act(async()=>window.dispatchEvent(new KeyboardEvent("keydown",{key:"e",[modifier]:true,cancelable:true})));
  }
  const modal=document.createElement("dialog");modal.open=true;document.body.append(modal);
  await f.key("q");modal.remove();
  expect(navigate).toHaveBeenCalledTimes(3);
});

it("switches a long album to a shorter one without closing, dropping spread mode, or losing the original detail tabs", async () => {
  const close=vi.fn();
  const f=await mount(120,130,{previewOnly:true,onPreviewClose:close,previewAlbumPosition:{index:12,total:12,label:"A"}});
  await f.click("두쪽 보기");
  const next={...mockGalleries[1]!,pages:3,relatedIds:[],download:undefined,pageDimensions:[]};
  await f.update({activeId:next.id,galleries:new Map([[f.gallery.id,f.gallery],[next.id,next]]),
    pageOpenRequest:{galleryId:next.id,page:1,sequence:2},previewAlbumPosition:{index:1,total:2,label:"B"}});
  expect(f.dialog).toHaveAttribute("open");
  expect(f.pages()).toEqual(["1","2"]);
  expect(f.button("두쪽 보기")).toHaveAttribute("aria-pressed","true");
  expect(f.dialog.querySelector(".page-preview-navigation")).toHaveTextContent("[1/2]1–2/3");
  await f.click("페이지 미리보기 닫기");
  expect(close).toHaveBeenCalledOnce();
  expect(f.dialog).not.toHaveAttribute("open");
  await f.update({previewOnly:false,onPreviewClose:undefined,pageOpenRequest:null,activeId:f.gallery.id});
  expect(f.container.querySelector(".detail-tabs [aria-selected='true']")).toHaveTextContent(f.gallery.title);
});
