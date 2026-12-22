import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ScreenshotLibrary } from "./ScreenshotLibrary";
import type { ScreenshotsApi, ScreenshotItem } from "../../api/screenshots";

const item = (index: number): ScreenshotItem => ({ id: index.toString().padStart(32, '0'), channelId: '', fileName: `${index}.png`, createdAt: 1800000000000 + index * 1000, bytes: 250000, width: 1920, height: 1080 });
let root: Root, container: HTMLDivElement;
const api = { list: vi.fn<ScreenshotsApi['list']>(), image: vi.fn<ScreenshotsApi['image']>(), delete: vi.fn<ScreenshotsApi['delete']>(), folder: vi.fn<ScreenshotsApi['folder']>() };
const cards = () => [...container.querySelectorAll<HTMLButtonElement>('.screenshot-card')];
const click = (index: number, options: MouseEventInit = {}) => act(async () => { cards()[index]!.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1, ...options })); });
const render = (privacy = false) => act(async () => root.render(<ScreenshotLibrary runtime="browser-mock" privacy={privacy} api={api} />));
beforeEach(() => {
  vi.resetAllMocks(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; }; HTMLDialogElement.prototype.close = function () { this.open = false; };
  api.list.mockResolvedValue([item(1), item(2), item(3)]); api.image.mockResolvedValue('data:image/png;base64,c3ludGhldGlj');
  api.delete.mockResolvedValue({ deleted: [], failures: [] }); api.folder.mockResolvedValue();
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
describe('screenshot library', () => {
  it('keeps same-day broadcasts separate, clears selection and masks names in privacy mode', async () => {
    api.list.mockResolvedValue([1,2,3].map(n=>({...item(n),channelName:'테스트 방송인',channelId:'fixture',broadcastKey:n===3?'B':'A'})));
    await render();
    await click(0);
    const choose = (selector:string,index=0) => act(async()=>container.querySelectorAll<HTMLButtonElement>(selector)[index]!.click());
    await choose('.shot-sort button',1);
    expect(container.querySelectorAll('.shot-folders button')).toHaveLength(2);
    expect(container.querySelector('.recording-library-single-actions')).toBeNull();
    await choose('.shot-folders button',1); expect(cards()).toHaveLength(2);
    await choose('.shot-sort button',1); // Re-select the current grouping to return to its folders.
    expect(container.querySelectorAll('.shot-folders button')).toHaveLength(2);
    await choose('.shot-folders button',1);
    await choose('.shot-parent'); await choose('.shot-sort button',2);
    expect(container.querySelectorAll('.shot-folders button')).toHaveLength(1);
    expect(container).toHaveTextContent('3장'); await render(true);
    expect(container).not.toHaveTextContent('테스트 방송인');
  });
  it('targets the right-clicked screenshot and keeps the root folder distinct', async () => {
    await act(async () => root.render(<ScreenshotLibrary runtime="tauri" api={api} />));
    const folder = container.querySelector<HTMLButtonElement>('.library-tools > button:last-child')!;
    expect(folder).toHaveAttribute('aria-label', '저장 폴더 열기');
    await act(async () => { cards()[1]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 35, clientY: 45 })); });
    expect(folder).toHaveAttribute('aria-label', '선택한 파일 위치 열기');
    const menu = document.querySelector('[role=menu]')!;
    const actions = [...menu.querySelectorAll<HTMLButtonElement>('[role=menuitem]')];
    expect(actions).toHaveLength(3);
    expect(actions[1]).toHaveTextContent('파일 위치 열기');
    await act(async () => actions[1]!.click());
    expect(api.folder).toHaveBeenCalledWith(item(2).id);
    expect(api.delete).not.toHaveBeenCalled();
  });
  it('uses recording-card selection gestures and requires confirmation to delete', async () => {
    await render(); expect(cards()).toHaveLength(3); expect(api.delete).not.toHaveBeenCalled();
    await click(0); expect(cards()[0]).toHaveAttribute('aria-pressed', 'true'); expect(container.querySelector('input[type=checkbox]')).toBeNull();
    expect(container.querySelector('.recording-library-selection')).toBeNull();
    await click(2, { shiftKey: true }); expect(container.querySelectorAll('input:checked')).toHaveLength(3);
    await click(1, { ctrlKey: true }); expect(container.querySelectorAll('input:checked')).toHaveLength(2);
    await act(async () => cards()[0]!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Delete' })));
    expect(container.querySelector('dialog')).toHaveAttribute('open'); expect(api.delete).not.toHaveBeenCalled();
    api.delete.mockResolvedValue({ deleted: [item(1).id, item(3).id], failures: [] });
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(button => button.textContent === '삭제')!.click());
    expect(api.delete).toHaveBeenCalledExactlyOnceWith([item(1).id, item(3).id]); expect(cards()).toHaveLength(1); expect(container.querySelector('dialog')).not.toHaveAttribute('open');
  });
  it('opens full resolution on double click without toggling selection on the second click', async () => {
    await render(); await click(0); await click(0, { detail: 2 });
    await act(async () => cards()[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, detail: 2 })));
    expect(cards()[0]).toHaveAttribute('aria-pressed', 'true'); expect(api.image).toHaveBeenCalledWith(item(1).id, true);
    expect(container.querySelector('.screenshot-viewer')).toHaveAttribute('open'); expect(api.delete).not.toHaveBeenCalled();
    await act(async () => container.querySelector('.screenshot-viewer')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect(api.image).toHaveBeenCalledWith(item(2).id, true);
  });
  it('keeps image data unloaded in privacy mode and closes an already open viewer', async () => {
    await render(true); expect(api.image).not.toHaveBeenCalled(); expect(container.querySelector('img')).toBeNull();
    await render(false); await act(async () => cards()[0]!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })));
    expect(container.querySelector('.screenshot-viewer')).not.toBeNull();
    await render(true); expect(container.querySelector('.screenshot-viewer')).toBeNull(); expect(container.querySelector('img')).toBeNull();
  });
  it('supports Space, Ctrl+A, Ctrl+Shift+A and Escape without a selection-mode button', async () => {
    await render(); await click(0); await click(1, { ctrlKey: true });
    await act(async () => cards()[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true })));
    expect(cards()[0]).toHaveAttribute('aria-pressed', 'true'); expect(cards()[1]).toHaveAttribute('aria-pressed', 'false');
    await act(async () => cards()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })));
    expect(container.querySelectorAll('input:checked')).toHaveLength(3);
    await act(async () => cards()[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, shiftKey: true, bubbles: true })));
    expect(container.querySelector('input[type=checkbox]')).toBeNull(); expect(cards().every(card => card.getAttribute('aria-pressed') === 'false')).toBe(true);
  });
  it('keeps failed deletions selected and reports the failure', async () => {
    await render(); await click(0); await click(1, { ctrlKey: true });
    await act(async () => cards()[0]!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Delete' })));
    api.delete.mockResolvedValue({ deleted: [item(1).id], failures: [{ id: item(2).id, message: '파일 사용 중' }] });
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('dialog button')].find(button => button.textContent === '삭제')!.click());
    expect(cards()).toHaveLength(2); expect(cards()[0]).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelector('.recording-library-delete-errors')).toHaveTextContent('1개 삭제 실패');
  });
});
