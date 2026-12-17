import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BackendClient } from '../api/backend';
import type { ApiResult, DetailOriginalPrepared } from '../api/contracts';
import { mockGalleries } from '../data/mockGalleries';
import { OriginalPagePool } from './OriginalPageWindow';

const gallery = { ...mockGalleries[0]!, download: undefined };
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function fixture() {
  const pending: Array<{ request: Parameters<BackendClient['detailOriginalPrepare']>[0]; finish(result?: ApiResult<DetailOriginalPrepared>): void }> = [];
  let active = 0, peak = 0;
  const backend = {
    detailOriginalPrepare: vi.fn<BackendClient['detailOriginalPrepare']>(request => {
      active++; peak = Math.max(peak, active);
      return new Promise(resolve => pending.push({ request, finish: result => {
        active--;
        resolve(result ?? { ok: true, data: { ...request, mediaUrl: `http://fixture/${request.sourcePage}`, contentType: 'image/png', width: 3000, height: 3000 } });
      } }));
    }),
    detailOriginalDispose: vi.fn().mockResolvedValue({ ok: true }),
  };
  return { backend, pending, peak: () => peak, pool: new OriginalPagePool(backend as unknown as BackendClient, gallery) };
}
afterEach(() => { vi.useRealTimers(); });
describe('original page preview window', () => {
  it('warms ten neighbors on both sides, distance first with two simultaneous reads', async () => {
    const f = fixture(); f.pool.setRange([14], 30);
    expect(f.pending.map(item => item.request.sourcePage)).toEqual([14,15]);
    for (let i = 0; i < 21; i++) { f.pending[i]!.finish(); await settle(); }
    expect(f.pending.map(item => item.request.sourcePage)).toEqual([
      14,15,13,16,12,17,11,18,10,19,9,20,8,21,7,22,6,23,5,24,4,
    ]);
    expect(f.peak()).toBe(2);
    expect(f.pool.get(3)).toBeUndefined(); expect(f.pool.get(25)).toBeUndefined();
    const warm = f.pool.get(15);
    f.pool.setRange([16,15],30);
    expect(f.pool.get(15)).toBe(warm);
    expect(f.pending.slice(21).map(item => item.request.sourcePage)).toEqual([25,26]);
    expect(f.pool.get(4)).toBeUndefined();
    f.pool.dispose();
    expect(f.backend.detailOriginalDispose).toHaveBeenCalledTimes(23);
  });

  it('gives a new visible spread both slots on an in-range jump and skips disposal for unsent pages', async () => {
    const f = fixture(); f.pool.setRange([11], 30);
    f.pool.setRange([7,6],30);
    expect(f.backend.detailOriginalDispose).toHaveBeenCalledTimes(2);
    f.pending[0]!.finish(); f.pending[1]!.finish(); await settle();
    expect(f.pending.slice(2).map(item => item.request.sourcePage)).toEqual([7,6]);
    f.pending[2]!.finish(); f.pending[3]!.finish(); await settle();
    expect(f.pending.slice(4).map(item => item.request.sourcePage)).toEqual([5,8]);
    expect(f.peak()).toBe(2);
    f.pool.dispose();
  });

  it('keeps only small nearby pixels, drops old images and leaves distant originals prepared', async () => {
    const f = fixture();
    const decoded: HTMLImageElement[] = [];
    vi.stubGlobal("Image", class {
      constructor() {
        const node = document.createElement("img");
        node.decode = async () => { decoded.push(node); };
        return node;
      }
    });
    try {
      f.pool.setRange([15],40);
      for (let i=0;i<21;i++) {
        const item = f.pending[i]!;
        item.finish({ ok:true, data:{ ...item.request, width:2000, height:2000, contentType:'image/png',mediaUrl:'http://fixture/'+item.request.sourcePage } });
        await settle();
      }
      expect(decoded.filter(i=>i.hasAttribute("src"))).toHaveLength(3);
      expect(f.pool.decoded(16)?.image).toBe(decoded[0]);
      expect(f.pool.decoded(25)).toBeUndefined();
      await expect(f.pool.get(25)).resolves.toMatchObject({sourcePage:25});
      f.pool.setRange([24],40);
      expect(decoded[0]!.hasAttribute('src')).toBe(false);
      expect(f.pool.decoded(16)).toBeUndefined();
      expect(decoded.filter(i=>i.hasAttribute("src")).length).toBeLessThanOrEqual(3);
      f.pool.dispose();
      expect(decoded.every(i=>!i.hasAttribute("src"))).toBe(true);
    } finally { vi.unstubAllGlobals(); f.pool.dispose(); }
  });
  it('cancels old leases on a distant jump and discards late results after close', async () => {
    const f = fixture(); f.pool.setRange([1], 30);
    const old = f.pool.get(1)!; f.pool.setRange([20], 30);
    await expect(old).rejects.toThrow('preview closed');
    expect(f.pool.get(1)).toBeUndefined();
    f.pending[0]!.finish(); f.pending[1]!.finish(); await settle();
    expect(f.pending.slice(2).map(item => item.request.sourcePage)).toEqual([20, 21]);
    const current = f.pool.get(20)!; f.pool.dispose();
    await expect(current).rejects.toThrow('preview closed');
    f.pending[2]!.finish(); f.pending[3]!.finish(); await settle();
    expect(f.pending).toHaveLength(4);
    expect(f.backend.detailOriginalDispose).toHaveBeenCalledWith(f.pending[2]!.request.requestId);
  });
  it('times out without accepting a late original and never starts more than two reads', async () => {
    vi.useFakeTimers(); const f = fixture(); f.pool.setRange([5], 15);
    const visible = f.pool.get(5)!;
    const failed = expect(visible).rejects.toThrow('original timeout');
    await vi.advanceTimersByTimeAsync(60_000); await failed;
    expect(f.pending).toHaveLength(2);
    f.pool.dispose(); f.pending[0]!.finish(); f.pending[1]!.finish(); await settle();
    expect(f.peak()).toBe(2); expect(f.pool.get(5)).toBeUndefined();
  });
});
