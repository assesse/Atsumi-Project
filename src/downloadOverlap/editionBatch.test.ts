import {describe,it,expect,vi} from 'vitest';
import {executeEditionBatch,orderEditionBatch,removalRecorded,watchRemoval,type EditionBatchOperation} from './editionBatch';
import {overlapEvidenceKey} from './groupReview';
import type {DownloadOverlapReview,DownloadOverlapDecisionRequest} from '../api/contracts';
import {galleryId} from '../core/types';
function fixture(){
 let review:DownloadOverlapReview={reviewId:'r',entryId:'base',incoming:{entryId:'base',galleryId:galleryId(1),title:'base',artists:[],pageCount:5},revision:7,state:'pending',profileVersion:1,policyVersion:1,incomingFingerprint:'base-fp',createdAt:'today',updatedAt:'today',candidates:[0,1,2,3].map(i=>({candidateId:'c'+i,existing:{entryId:'e'+i,galleryId:galleryId(i+2),title:'edition',artists:[],pageCount:3},existingFingerprint:'fp'+i,relation:'partial_overlap',confidence:.95,matchedPages:2,exactPages:2,visualPages:0,existingCoverage:2/3,incomingCoverage:2/5,existingUniquePages:1,incomingUniquePages:3,longestAlignedRun:2,rank:i,pagePairs:[1,2].map(p=>({incomingSourcePage:p,existingSourcePage:p,exactSha256:true,dHashDistance:0,pHashDistance:0,detailHashDistance:0,edgeSimilarity:1,visualSimilarity:1,lowInformation:false}))}))};
 const operations:EditionBatchOperation[]=review.candidates.map(c=>({key:'r:'+c.candidateId,evidence:overlapEvidenceKey(review,c),galleryId:Number(c.existing.galleryId),incomingEntryId:'base',existingEntryId:c.existing.entryId,kind:'decision',request:{reviewId:'r',candidateId:c.candidateId,expectedRevision:7,action:'remove_existing_continue'}}));
 const load=vi.fn(async()=>({ok:true as const,data:structuredClone(review)}));
 const decide=vi.fn(async(request:DownloadOverlapDecisionRequest)=>{expect(request.expectedRevision).toBe(review.revision);review={...review,revision:review.revision+3,candidates:review.candidates.map(c=>c.candidateId===request.candidateId?{...c,decision:'existing_removed'}:c)};return {ok:true as const,data:{review:structuredClone(review),resumed:false,cancelled:false}};});
 const ports={load,decide,merge:vi.fn(),onDecision:vi.fn(),onMerge:vi.fn(),onProgress:vi.fn()};
 return {operations,ports,getReview:()=>review,setReview:(r:DownloadOverlapReview)=>{review=r;}};
}
describe('edition batch execution',()=>{
 it('applies all four removals, fetching the current revision between each durable result',async()=>{const f=fixture();const r=await executeEditionBatch(f.operations,f.ports);expect(r.completedKeys).toEqual(f.operations.map(o=>o.key));expect(r.failure).toBeUndefined();expect(f.ports.decide.mock.calls.map(c=>c[0].expectedRevision)).toEqual([7,10,13,16]);expect(f.getReview().candidates.every(c=>c.decision==='existing_removed')).toBe(true);});
 it('preserves the first success and stops without retrying when the second result is uncertain',async()=>{const f=fixture(),original=f.ports.decide.getMockImplementation()!;f.ports.decide.mockImplementation(async r=>{if(r.candidateId==='c1')throw Error('disk unavailable');return original(r);});const r=await executeEditionBatch(f.operations,f.ports);expect(r.completedKeys).toEqual(['r:c0']);expect(r.failedKey).toBe('r:c1');expect(r.failure).toContain('disk unavailable');expect(f.ports.decide).toHaveBeenCalledTimes(2);expect(f.getReview().candidates[2]!.decision).toBeUndefined();});
 it('keeps a durable success when a projection callback fails and never repeats that write',async()=>{const f=fixture();f.ports.onDecision.mockImplementationOnce(()=>{throw Error('projection failed');});const result=await executeEditionBatch(f.operations,f.ports);expect(result.completedKeys).toEqual(['r:c0']);expect(result.failure).toContain('projection failed');expect(f.ports.decide).toHaveBeenCalledTimes(1);});
 it('rejects stale evidence anywhere in the batch before the first write',async()=>{const f=fixture(),r=f.getReview();f.setReview({...r,candidates:r.candidates.map((c,i)=>i===3?{...c,existingFingerprint:'changed'}:c)});const result=await executeEditionBatch(f.operations,f.ports);expect(result.completedKeys).toEqual([]);expect(f.ports.decide).not.toHaveBeenCalled();expect(result.failedKey).toBe('r:c3');});
 it('detects external evidence changes after a prior successful operation',async()=>{const f=fixture();f.ports.onDecision.mockImplementation(()=>{const r=f.getReview();f.setReview({...r,incomingFingerprint:'external-change'});});const result=await executeEditionBatch(f.operations,f.ports);expect(result.completedKeys).toEqual(['r:c0']);expect(f.ports.decide).toHaveBeenCalledTimes(1);});
 it('does not report success when the backend does not confirm the requested disposition',async()=>{const f=fixture();f.ports.decide.mockImplementation(async()=>({ok:true,data:{review:f.getReview(),resumed:false,cancelled:false}}));const r=await executeEditionBatch(f.operations,f.ports);expect(r.completedKeys).toEqual([]);expect(r.failure).toContain('결과');});
 it('reports committed removals only with proof for this entry and a newer revision',()=>{
   const f = fixture(), item = f.operations[0]!, review = f.getReview();
   const stored = { ...review, revision:8, candidates:review.candidates.map(c=>({...c,decision:'existing_removed' as const})) };
   expect(removalRecorded(item,7,stored)).toBe(true);
   expect(removalRecorded(item,8,stored)).toBe(false);
   expect(removalRecorded(item,7,{...stored,entryId:'other'})).toBe(false);
   const removal:EditionBatchOperation = {...item,kind:'decision',request:{...item.request,action:'remove_incoming'}};
   const cancelled = {...review,revision:8,state:'cancelled' as const};
   expect(removalRecorded(removal,7,cancelled)).toBe(false);
   expect(removalRecorded(removal,7,{...cancelled,decisions:[{action:'remove_incoming',actor:'human',createdAt:'now'}]})).toBe(true);
 });
 it('ignores a late snapshot after the corresponding write has returned', async () => {
   vi.useFakeTimers();
   try {
     const f=fixture(), item=f.operations[0]!, review=f.getReview(), saved=vi.fn();
     let finish!:()=>void;
     const snapshot = new Promise<void>(resolve=>{finish=resolve;});
     const read = vi.fn(async () => {await snapshot;return {ok:true as const,data:{...review,revision:8,
       candidates:review.candidates.map(c=>({...c,decision:'existing_removed' as const}))}};});
     const stop = watchRemoval(item,7,read,saved);
     await vi.advanceTimersByTimeAsync(3100);
     expect(read).toHaveBeenCalledOnce();
     stop();finish();
     await vi.advanceTimersByTimeAsync(12000);
     expect(read).toHaveBeenCalledOnce();expect(saved).not.toHaveBeenCalled();
     const second=watchRemoval(item,7,read,saved);
     await vi.advanceTimersByTimeAsync(24000);second();
     expect(saved).toHaveBeenCalledOnce();expect(read).toHaveBeenCalledTimes(2);
   } finally {vi.useRealTimers();}
 });
 it('orders a page-changing merge last and blocks conflicting rewrites before mutation',()=>{const f=fixture(),first=f.operations[0]!;const merge:EditionBatchOperation={...first,kind:'merge',request:{reviewId:'r',candidateId:'c0',expectedRevision:7,sourceSide:'existing',sourcePages:[1],selectedPages:{incoming:[],existing:[1]},excludeSource:true}};expect(orderEditionBatch([merge,f.operations[1]!]).map(x=>x.kind)).toEqual(['decision','merge']);expect(()=>orderEditionBatch([merge,{...merge,key:'second'}])).toThrow('한 판본씩');});
 it('yields to UI work between completed decisions',async()=>{const f=fixture();let painted=false;f.ports.onDecision.mockImplementationOnce(()=>{setTimeout(()=>{painted=true;},0);});f.ports.onDecision.mockImplementation(()=>{expect(painted).toBe(true);});await executeEditionBatch(f.operations,f.ports);expect(painted).toBe(true);});
});
