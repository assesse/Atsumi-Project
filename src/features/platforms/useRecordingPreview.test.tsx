import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { LibraryCover } from './LibraryRow';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
const read = vi.fn(async () => 'data:image/jpeg;base64,poster');
const data = { frames: Array.from({ length: 12 }, (_, i) => 'frame' + i), duration: 120, done: true };
let root: Root, container: HTMLDivElement;
const render = (provider: 'chzzk' | 'youtube' | 'soop', active = true) => act(async () => {
  root.render(<><LibraryCover id="one" provider={provider} duration="02:00" read={active ? read : undefined} />
    <LibraryCover id="two" provider={provider} duration="02:00" read={active ? read : undefined} /></>);
});
const cover = (i = 0) => container.querySelectorAll<HTMLElement>('.vault-cover')[i]!;
const send = (type: string, x = 0, index = 0, kind = 'mouse') => {
  const event = new MouseEvent('pointer' + type, {clientX:x});
  Object.defineProperty(event, 'pointerType', {value:kind});
  cover(index).dispatchEvent(event);
};
const time = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const image = (i = 0) => cover(i).querySelector<HTMLImageElement>('.vault-scene')?.src;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.mocked(invoke).mockReset().mockResolvedValue(data);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});
describe.each(['chzzk', 'youtube', 'soop'] as const)('%s recording scene previews', provider => {
  it('requires a deliberate hover, advances then scrubs in either direction and restores the poster', async () => {
    await render(provider);
    vi.spyOn(cover(), 'getBoundingClientRect').mockReturnValue({ left: 0, width: 120 } as DOMRect);
    send('enter'); await time(399);
    expect(invoke).not.toHaveBeenCalled();
    await time(1);
    expect(invoke).toHaveBeenCalledWith('recording_preview', {provider, recordingId:'one', known:0});
    expect(image()).toContain('frame0');
    expect(cover()).toHaveTextContent('00:05');
    await time(700);
    expect(image()).toContain('frame1');
    await act(async () => send('move', 119));
    expect(image()).toContain('frame11');
    expect(cover()).toHaveTextContent('01:55');
    await act(async () => send('move', 2));
    expect(image()).toContain('frame0');
    await time(1399);
    expect(image()).toContain('frame0');
    await time(1);
    expect(image()).toContain('frame1');
    await act(async () => send('leave'));
    expect(image()).toBeUndefined();
    expect(cover()).toHaveTextContent('02:00');
    expect(cover().querySelector('img')?.src).toContain('poster');
    expect(cover().querySelector('.vault-timeline')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it('ignores flybys, touch, disabled and late responses; only one card may own the preview', async () => {
    await render(provider);
    send('enter'); await time(160); send('leave'); await time(600);
    send('enter', 0, 0, 'touch'); await time(500);
    expect(invoke).not.toHaveBeenCalled();
    let resolve!: (value: unknown) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(done => { resolve = done; }));
    send('enter'); await time(400);
    await act(async () => send('enter', 0, 1));
    await time(400);
    await act(async () => resolve(data));
    expect(image()).toBeUndefined();
    expect(image(1)).toContain('frame0');
    await render(provider, false);
    send('enter'); await time(1200);
    expect(container.querySelector('img')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(2);
  });
  it('shows the available scenes during generation, then stops on scroll', async () => {
    vi.mocked(invoke).mockResolvedValueOnce({...data, frames:data.frames.slice(0,2), done:false})
      .mockResolvedValueOnce({...data, frames:data.frames.slice(2)});
    await render(provider);
    send('enter'); await time(400);
    expect(image()).toContain('frame0');
    await time(400);
    expect(invoke).toHaveBeenLastCalledWith('recording_preview', {provider, recordingId:'one', known:2});
    await time(1000);
    expect(image()).toContain('frame2');
    await act(async () => { window.dispatchEvent(new Event('scroll')); });
    expect(image()).toBeUndefined();
  });
});
