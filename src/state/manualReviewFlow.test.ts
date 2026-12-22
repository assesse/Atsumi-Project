import { describe, expect, it } from 'vitest';
import { pairFixture } from '../test/overlapReviewFixture';
import { galleryId } from '../core/types';
import { DownloadOverlapReviewCache } from './downloadOverlapReviewCache';
import { nextDirectComparison, nextManualReviewIndex, SerializedReviewWork, settleManualReviewSession } from './manualReviewFlow';
const session={index:0,items:['a','b','c'].map((reviewId,i)=>({reviewId,incomingGalleryId:galleryId(i+1)}))};
const deferred=()=>{let resolve!:()=>void,reject!:(e:Error)=>void;const promise=new Promise<void>((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
describe('continuous manual review work',()=>{
  it('advances repeatedly without wrapping into submitted, busy, stale or duplicate groups', async()=>{
    const work=new SerializedReviewWork(), gate=deferred();
    const jobs=work.enqueue(['a','x'],()=>gate.promise);
    const cache=new DownloadOverlapReviewCache(async()=>{throw Error('navigation may not fetch');});
    const following=['a','x','old','reconcile','b','b','c','a'].map((reviewId,i)=>({reviewId,incomingGalleryId:galleryId(i+1)}));
    const versions=new Map(['a','x','reconcile','b','c'].map(id=>[id,1]));
    const next=(queue:typeof following, id:string)=>nextDirectComparison(queue,[id],work,versions,new Set(['reconcile']),cache);
    const second=next(following,'a')!;
    expect(second.target.reviewId).toBe('b');
    expect(second.following.map(q=>q.reviewId)).toEqual(['c']);
    const third=nextDirectComparison(second.following,['b'],work,versions,new Set(),cache)!;
    expect(third.target.reviewId).toBe('c');expect(third.following).toHaveLength(0);
    expect(next([], 'c')).toBeUndefined();
    gate.resolve();await jobs;
  });
  it('skips resolved, mismatched and shared entries when using a cached successor', async () => {
    const work = new SerializedReviewWork(), gate = deferred();
    const job = work.enqueue(['busy'], () => gate.promise, ['shared-existing']);
    const cache = new DownloadOverlapReviewCache(async () => { throw Error("no navigation fetch"); });
    const following = ['closed', 'shared', 'wrong', 'next'].map(id => {
      const review = pairFixture(id);
      if (id === "closed") review.state = "resolved";
      cache.store(review);
      return { reviewId: id, incomingGalleryId: review.incoming.galleryId, candidateId: id === "wrong" ? "other" : id+"-candidate" };
    });
    const next = nextDirectComparison(following, ['first'], work, undefined, new Set(), cache);
    expect(next?.target.reviewId).toBe("next");
    gate.resolve(); await job;
  });
  it('advances immediately past queued work without declaring it completed',async()=>{
    const work=new SerializedReviewWork(), gate=deferred();
    const first=work.enqueue(['a'],()=>gate.promise);
    expect(nextManualReviewIndex(session,work.ids)).toBe(1);
    expect(work.size).toBe(1);expect(work.ids).toEqual(new Set(['a']));
    expect(session.items).toHaveLength(3);
    gate.resolve();await first;expect(work.size).toBe(0);
  });
  it('serializes filesystem actions while accepting the next user choice, and continues after failure',async()=>{
    const work=new SerializedReviewWork(), gate=deferred(), order:string[]=[];
    const a=work.enqueue(['a','shared'],async()=>{order.push('a-start');await gate.promise;order.push('a-end');throw Error('verify failed');}).catch(e=>e.message);
    const b=work.enqueue(['b'],async()=>{order.push('b-start');return 'done';});
    await Promise.resolve();expect(order).toEqual(['a-start']);expect(work.size).toBe(2);
    expect(nextManualReviewIndex({...session,index:1},work.ids)).toBe(2);
    await expect(work.enqueue(['shared'],async()=>{})).rejects.toThrow('이미 적용 중');
    gate.resolve();expect(await a).toBe('verify failed');expect(await b).toBe('done');
    expect(order).toEqual(['a-start','a-end','b-start']);expect(work.ids.size).toBe(0);
  });
  it('locks a shared album across review IDs without blocking independent work',async()=>{
    const work = new SerializedReviewWork(), gate = deferred();
    const first = work.enqueue(['r1'], () => gate.promise, ['a','b']);
    expect(work.conflicts(['r2'], ['b','c'])).toBe(true);
    await expect(work.enqueue(['r2'], async () => {}, ['b','c'])).rejects.toThrow('이미 적용 중');
    expect(work.conflicts(['r3'], ['c','d'])).toBe(false);
    const next = work.enqueue(['r3'], async () => 'ok', ['c','d']);
    gate.resolve();
    await first;
    expect(work.conflicts(['r1'], ['a','b'])).toBe(false);
    expect(await next).toBe('ok');
    expect(work.size).toBe(0);
  });
  it('only removes confirmed terminal reviews and keeps current selection through preceding completions',()=>{
    const current={...session,index:2};
    const settled=settleManualReviewSession(current,new Set(['a']))!;
    expect(settled.items[settled.index]?.reviewId).toBe('c');expect(settled.index).toBe(1);
    expect(settleManualReviewSession(settled,new Set(['c']))?.items[0]?.reviewId).toBe('b');
    expect(settleManualReviewSession(session,new Set(['a','b','c']))).toBeNull();
  });
  it('does not choose a pending review when all remaining choices were submitted',()=>{
    expect(nextManualReviewIndex(session,new Set(['a','b','c']))).toBe(-1);
  });
});
