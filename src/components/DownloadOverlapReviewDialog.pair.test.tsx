import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { galleryId } from '../core/types';
import { pairFixture } from '../test/overlapReviewFixture';
import { ThumbnailClient, type ThumbnailRequest } from '../thumbnail';
import { DownloadOverlapReviewDialog } from './DownloadOverlapReviewDialog';

const cleanups:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const cleanup of cleanups.splice(0))await cleanup();vi.restoreAllMocks();});
async function mount(review=pairFixture(), relatedReviews: (typeof review)[] = [],
  client=new ThumbnailClient({resolve:()=>({kind:'missing',reason:'fixture'})})) {
  const container=document.createElement('div');document.body.append(container);const root=createRoot(container);
  const onDecision=vi.fn(),onMerge=vi.fn();
  const render=async(value=review,busy=false,open=true)=>act(async()=>root.render(<DownloadOverlapReviewDialog open={open} review={value} relatedReviews={relatedReviews} decisionPending={busy} previewWidth={220} thumbnailClient={client} onClose={vi.fn()} onRetry={vi.fn()} onDecision={onDecision} onMergePages={onMerge}/>));
  await render();
  cleanups.push(async()=>{await act(async()=>root.unmount());client.dispose();container.remove();});
  const page=(id:number,n:number)=>container.querySelector<HTMLElement>(`[aria-label^="#${id} ${n}페이지"]`)!;
  const button=(text:string)=>[...container.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent===text)!;
  const click=async(text:string)=>act(async()=>button(text).click());
  const select=async(id:number,n:number,shiftKey=false)=>act(async()=>page(id,n).dispatchEvent(new MouseEvent('click',{bubbles:true,ctrlKey:!shiftKey,shiftKey})));
  const mode=async(id:number,text:string)=>act(async()=>[...container.querySelectorAll<HTMLButtonElement>(`[aria-label="#${id} 남길 범위"] button`)].find(b=>b.textContent===text)!.click());
  return {container,render,page,button,click,select,mode,onDecision,onMerge};
}
describe('single pair uses the current edition review',()=>{
  it('preloads both hidden sides once and keeps the actions available for identical editions', async () => {
    const review = pairFixture();
    review.incoming.pageCount = 4;
    Object.assign(review.candidates[0]!, { incomingCoverage: 1, incomingUniquePages: 0 });
    const resolve = vi.fn((_request: ThumbnailRequest) => ({
      kind: 'image' as const, blob: new Blob(['fixture']), width: 100, height: 160, url: 'blob:fixture',
    }));
    const client = new ThumbnailClient({ resolve, restoreReviewImage: (_key, image) => ({
      ...image, kind: 'image', url: 'blob:restored',
    }) });
    const f = await mount(review, [], client);
    expect(f.container.querySelectorAll('.overlap-group-grid-cell')).toHaveLength(0);
    expect(f.container.querySelectorAll('.overlap-group-empty')).toHaveLength(1);
    expect(f.container.querySelector('.overlap-group-empty')).toHaveTextContent('모든 페이지가 일치합니다');
    expect(f.container.querySelectorAll('.overlap-edition-modes')).toHaveLength(2);
    expect(f.button('적용하기')).toBeEnabled();
    const third = () => resolve.mock.calls.map(([r]) => r).filter(r => r.key.kind === 'overlap-review-page' && r.key.page === 3);
    expect(third()).toHaveLength(2);
    expect(third().every(r => r.priority === 'prefetch' && client.hasReviewPage(r.key))).toBe(true);
    await f.click('동일함');
    expect(f.container.querySelectorAll('.overlap-group-grid-cell')).toHaveLength(8);
    expect(f.container.querySelectorAll('img[src="blob:restored"]').length).toBeGreaterThanOrEqual(2);
    expect(third()).toHaveLength(2);
    await f.render(review, false, false);
    await f.render(review);
    expect(f.button('동일함')).toHaveAttribute('aria-pressed', 'false');
    expect(f.container.querySelector('.overlap-group-grid-cell')).toBeNull();
  });
  it('starts from the saved AI draft, preserves overrides and applies directly',async()=>{
    const review=pairFixture(), c=review.candidates[0]!;
    c.existing.pageCount=5; c.existingUniquePages=1;
    c.aiFinding={category:'review',reason:'대조 필요',model:'fixture',ai:true,tokens:88,pages:[
      {side:'A',number:5,category:'review',peer:null,confidence:73,reason:'대조 필요'},
      {side:'B',number:5,category:'exclusive',peer:null,confidence:95,reason:'고유 장면'},
      {side:'B',number:6,category:'extra',peer:null,confidence:97,reason:'광고'},
    ]};
    const f=await mount(review);
    const header=f.container.querySelector('.overlap-group-comparison > header')!;
    expect(header).not.toHaveTextContent(/AI 추천|A 남기기|B 일부만/);
    expect(header.querySelector('kbd')).toBeNull();
    const toggle=header.lastElementChild;
    expect(toggle).toBe(f.button('추천 해제'));
    expect(f.page(100,5)).toHaveAccessibleName(/확인 필요 73%/);
    expect(f.page(200,5)).toHaveAttribute('data-merge-state','source');
    expect(f.page(200,6)).not.toHaveAttribute('data-merge-state');
    expect(f.page(200,6)).toHaveTextContent('후기·광고');
    expect(f.onMerge).not.toHaveBeenCalled();
    expect(f.onDecision).not.toHaveBeenCalled();
    await f.click('추천 해제');
    expect(f.button('추천 복원')).toBe(toggle);
    expect(header).toHaveTextContent('직접 선택');
    expect(f.page(200,5)).not.toHaveAttribute('data-merge-state');
    await f.click('추천 복원');
    await f.mode(200,'남기기');
    await f.render({...review});
    expect(f.page(200,5)).not.toHaveAttribute('data-merge-state');
    expect(f.container.querySelector('[aria-label="#200 남길 범위"]')).toHaveAttribute('data-mode','keep');
    await f.click('추천 복원');
    const confirm=vi.spyOn(window,'confirm').mockReturnValue(false);
    await f.click('적용하기');
    expect(confirm).not.toHaveBeenCalled();
    expect(f.onMerge).toHaveBeenCalledExactlyOnceWith({reviewId:'pair',candidateId:'pair-candidate',expectedRevision:4,
      sourceSide:'incoming',sourcePages:[5],selectedPages:{existing:[],incoming:[5]},targetSelectionOnly:false,excludeSource:true});
  });
  it('never applies an AI exclusion to a second edition or to missing evidence',async()=>{
    const review=pairFixture(), c=review.candidates[0]!;
    c.existing.pageCount=5; c.existingUniquePages=1;
    c.aiFinding={category:'review',reason:'대조 필요',model:'fixture',ai:true,tokens:88,pages:[
      {side:'A',number:5,category:'review',peer:null,confidence:73,reason:'대조 필요'},
      {side:'B',number:5,category:'extra',peer:null,confidence:99,reason:'광고'},
      {side:'B',number:6,category:'extra',peer:null,confidence:97,reason:'광고'},
    ]};
    const peer = {...c, candidateId:'peer', existing:{...c.existing,entryId:'other',galleryId:galleryId(101)},aiFinding:undefined};
    review.candidates.push(peer);
    const f=await mount(review);
    expect(f.container.querySelectorAll('.overlap-group-grid-row')).toHaveLength(3);
    expect(f.container.querySelector('[data-mode="remove"]')).toBeNull();
    expect(f.container.querySelector('.overlap-comparison-header')).not.toHaveTextContent(/추천 해제|추천 복원/);
    await act(async()=>f.container.querySelector<HTMLButtonElement>('[aria-label="#101 비교"]')!.click());
    expect(f.container.querySelectorAll('.overlap-group-grid-row')).toHaveLength(2);
    expect(f.container.querySelector('[aria-label="#200 남길 범위"]')).toHaveAttribute('data-mode','remove');
    await f.render({...review});
    expect(f.container.querySelectorAll('.overlap-group-grid-row')).toHaveLength(2);
    await act(async()=>f.container.querySelector<HTMLButtonElement>('[aria-label="#101 비교"]')!.click());
    expect(f.container.querySelector('[data-mode="remove"]')).toBeNull();
    await act(async()=>f.container.querySelector<HTMLButtonElement>('[aria-label="#101 비교"]')!.click());
    await f.render({...review,revision:5,candidates:[{...c,aiFinding:{...c.aiFinding!,pages:[],reason:'판정이 불완전합니다.'}}]});
    expect(f.container.querySelector('[data-mode="remove"]')).toBeNull();
    expect(f.container.querySelector('.overlap-comparison-header')).not.toHaveTextContent(/추천 해제|추천 복원/);
    expect(f.container.querySelector('.overlap-ai-focus')).toHaveTextContent('응답 불완전');
    expect(f.onMerge).not.toHaveBeenCalled();
    expect(f.onDecision).not.toHaveBeenCalled();
  });
  it('keeps color and grayscale editions for manual inspection, including sampled matched pages',async()=>{
    const review=pairFixture(), c=review.candidates[0]!;
    c.colorIncoming=false;
    c.colorPages=[[2,2],[3,3]];
    c.aiFinding={category:'extra',reason:'후기',model:'fixture',ai:true,tokens:70,pages:[5,6].map(number=>({
      side:'B',number,category:'extra',peer:null,confidence:99,reason:'후기',
    }))};
    const f=await mount(review);
    expect(f.container.querySelector('[data-edition-row="100"] .overlap-group-row-meta')).toHaveTextContent('컬러');
    expect(f.container.querySelector('[data-edition-row="200"] .overlap-group-row-meta')).toHaveTextContent('흑백');
    expect(f.container.querySelectorAll('[data-mode="keep"]')).toHaveLength(2);
    expect(f.container.querySelector('.overlap-comparison-header')).toHaveTextContent('채색 차이');
    expect(f.page(100,2)).toBeTruthy();
    expect(f.page(200,3)).toBeTruthy();
    expect(f.page(200,1)).toBeNull();
    expect(f.button('추천 해제')).toBeUndefined();
    expect(f.onDecision).not.toHaveBeenCalled();
  });
  it('adds late related editions once and preserves a subsequent manual fold',async()=>{
    const review=pairFixture(), c=review.candidates[0]!;
    const f=await mount(review);
    const second={...c,candidateId:'additional',existing:{...c.existing,entryId:'additional',galleryId:galleryId(201)}};
    const group={...review,candidates:[c,second]};
    await f.render(group);
    expect(f.container.querySelectorAll('.overlap-group-grid-row')).toHaveLength(3);
    await act(async()=>f.container.querySelector<HTMLButtonElement>('[aria-label="#201 비교"]')!.click());
    await f.render({...group});
    expect(f.container.querySelectorAll('.overlap-group-grid-row')).toHaveLength(2);
  });
  it('filters AI pairs independently of native matches and whole gaps',async()=>{
    const review=pairFixture();
    const edge=review.candidates[0]!;
    edge.pagePairs=edge.pagePairs.slice(0,3);
    edge.aiPairs=[[4,5]];
    const f=await mount(review);
    expect(f.page(100,4).querySelector('.download-overlap-page-status')).toHaveTextContent(/^AI 일치$/);
    expect(f.page(200,5).querySelector('.download-overlap-page-status')).toHaveTextContent(/^AI 일치$/);
    expect(f.page(100,1)).toBeNull(); await f.click('동일함');
    expect(f.page(100,1).querySelector('.download-overlap-page-status')).toHaveTextContent(/^일치$/);
    expect(f.button('AI판별')).toHaveAttribute('data-columns','1');
    await f.click('동일함');
    expect(f.page(100,1)).toBeNull();
    expect(f.page(100,4)).toHaveTextContent('AI 일치');
    await f.click('추가됨');
    expect(f.container.querySelectorAll('.overlap-group-grid-cell')).toHaveLength(2);
    expect(f.page(200,5)).toBeTruthy();
    await f.click('추가됨');
    await f.click('AI판별');
    expect(f.page(100,4)).toBeNull();
    expect(f.page(200,5)).toBeNull();
    expect(f.page(200,6)).toHaveClass('is-unique');
  });
  it('shows a decorative corner check only on enabled filters and keeps their accessible names stable', async () => {
    const f = await mount();
    const filters = [...f.container.querySelectorAll<HTMLButtonElement>('.difference-filters button')];
    const checkState = (b: HTMLButtonElement, pressed: boolean) => {
      expect(b).toHaveAttribute('aria-pressed', String(pressed));
      const mark = b.querySelector('.overlap-filter-corner');
      if (pressed) {
        expect(mark).toHaveAttribute('aria-hidden', 'true');
        expect(mark).toHaveAttribute('focusable', 'false');
      } else expect(mark).toBeNull();
    };
    expect(filters.map(b => b.textContent)).toEqual(['동일함', '추가됨', 'AI판별']);
    for (const [i, b] of filters.entries()) {
      const name = b.getAttribute('aria-label')!;
      checkState(b, i !== 0);
      await f.click(b.textContent!);
      checkState(b, i === 0);
      expect(b).toHaveAccessibleName(name);
      await f.click(b.textContent!);
      checkState(b, i !== 0);
    }
  });
  it('shows two horizontal edition rows, compact evidence and modern controls',async()=>{
    const f=await mount();
    expect(f.container.querySelector('[aria-label="두 판본 검토"]')).not.toBeNull();
    expect(f.container.querySelectorAll('.overlap-group-grid-row')).toHaveLength(2);
    expect(f.container.querySelector('.download-overlap-metrics')).toBeNull();
    expect(f.container.querySelectorAll('.difference-nav .download-overlap-page-filter')).toHaveLength(3);
    expect(f.container.querySelector('.difference-only')).toBeNull();
    expect(f.button('AI판별')).toHaveAttribute('aria-pressed','true');
    expect(f.button('동일함')).toHaveAttribute('aria-pressed','false');
    expect(f.container.querySelector('.is-matched')).toBeNull();
    expect(f.button('추가됨')).toHaveAttribute('aria-pressed','true');
    expect(f.container.querySelectorAll('.is-gap')).toHaveLength(2);
    expect(f.container.querySelector('[data-edition-row="100"] .is-gap')).toHaveTextContent('대응 없음');
    expect(f.container.querySelector('.overlap-group-comparison > header')).not.toHaveTextContent('대응 없음');
    expect(f.container.querySelector('.overlap-group-actions > .overlap-group-selection-guide:first-child')).toHaveTextContent(/^Ctrl 선택 Shift 범위$/);
    expect(f.button('추가됨')).toHaveAttribute('data-columns','2');
    expect(f.container.querySelector('.overlap-group-total')).toBeNull();
    expect(f.container.querySelector('[aria-label="#100 비교"]')).toHaveAttribute('aria-pressed','true');
  });
  it('filters both classes without clearing hidden Ctrl selections or reassigning pages',async()=>{
    const f=await mount();vi.spyOn(window,'confirm').mockReturnValue(true);
    await f.click('동일함');
    await f.select(100,3);await f.click('동일함');
    expect(f.container.querySelectorAll('.is-matched')).toHaveLength(0);
    expect(f.page(200,5)).toHaveClass('is-unique');
    expect(f.container.querySelectorAll('.is-gap')).toHaveLength(2);
    expect(f.container.querySelector('.is-filtered')).toBeNull();
    await f.click('추가됨');
    expect(f.container.textContent).toContain('표시할 페이지 없음');
    expect(f.container.querySelector('.overlap-group-selection-count[role="status"]')).toHaveTextContent('1장 선택');
    expect(f.button('중복 아님')).toBeUndefined();
    await f.click('적용하기');
    expect(f.onMerge).toHaveBeenCalledExactlyOnceWith({reviewId:'pair',candidateId:'pair-candidate',expectedRevision:4,sourceSide:'existing',sourcePages:[3],selectedPages:{existing:[3],incoming:[]},targetSelectionOnly:false,excludeSource:true});
    await f.click('동일함');
    expect(f.page(100,3)).toHaveAttribute('data-merge-state','source');
    expect(f.page(200,3)).toHaveAttribute('data-merge-state','target');
  });
  it('keeps 26/25 together beside unmatched 26 and shows the other missing slot when one edition skips 23', async () => {
    const review = pairFixture('third'), related = pairFixture('second');
    review.incoming = { ...review.incoming, galleryId: galleryId(9000303), pageCount: 78 };
    related.incoming = { ...related.incoming, galleryId: galleryId(9000302), pageCount: 78 };
    const first = related.candidates[0]!;
    first.existing = { ...first.existing, galleryId: galleryId(9000301), pageCount: 77 };
    const pairs = (skip23: boolean, skip26: boolean) => Array.from({length: 78}, (_, i) => i + 1)
      .filter(p => !(skip23 && p === 23) && !(skip26 && p === 26))
      .map(p => ({ ...first.pagePairs[0]!, exactSha256: !skip26, incomingSourcePage: p,
        existingSourcePage: skip23 && p > 23 ? p - 1 : p }));
    Object.assign(first, {matchedPages:77, exactPages:77, incomingUniquePages:1, incomingCoverage:77/78,
      pagePairs:pairs(true, false)});
    review.candidates = [
      { ...first, candidateId:'third-first', relation:'partial_overlap', matchedPages:76, exactPages:0, visualPages:76,
        existingCoverage:76/77, incomingCoverage:76/78, existingUniquePages:1, incomingUniquePages:2, pagePairs:pairs(true, true) },
      { ...first, candidateId:'third-second', relation:'partial_overlap', existing: related.incoming,
        existingFingerprint:related.incomingFingerprint, exactPages:0, visualPages:77, existingCoverage:77/78,
        existingUniquePages:1, pagePairs:pairs(false, true) },
    ];
    const f = await mount(review, [related]);
    const cells = (id: number) => [...f.container.querySelectorAll(`[data-edition-row="${id}"] .overlap-group-grid-cell`)]
      .map(cell => cell.querySelector('.download-overlap-page-number')?.textContent ?? cell.textContent);
    expect(cells(9000301)).toEqual(['대응 없음', '대응 없음', '#9000301 25p']);
    expect(cells(9000302)).toEqual(['#9000302 23p', '대응 없음', '#9000302 26p']);
    expect(cells(9000303)).toEqual(['#9000303 23p', '#9000303 26p', '대응 없음']);
    expect(f.page(9000301,25)).toHaveTextContent('일부 일치');
    expect(f.page(9000302,26)).toHaveAttribute('aria-label', expect.stringContaining('#9000301 25p'));
    expect(f.page(9000303,26)).toHaveClass('is-unique');
    expect(f.page(9000303,26)).toHaveTextContent('추가 후보');
    // Without the shorter edition, page 23 is fully matched and drops out.
    const toggle = () => act(async () => f.container.querySelector<HTMLButtonElement>('[aria-label="#9000301 비교"]')!.click());
    await toggle();
    expect(cells(9000302)).toEqual(['대응 없음', '#9000302 26p']);
    expect(cells(9000303)).toEqual(['#9000303 26p', '대응 없음']);
    await toggle();
    expect(f.container.querySelectorAll('.is-gap')).toHaveLength(4);
    expect(f.container.querySelector('.is-filtered')).toBeNull();
    await f.click('추가됨');
    expect(f.container.textContent).toContain('표시할 페이지 없음');
    await f.click('동일함');
    expect(f.container.querySelector('.is-gap')).toBeNull();
    expect(f.page(9000301,1)).toHaveClass('is-matched');
  });
  it('keeps the Shift anchor across hidden matches and selects the whole source range',async()=>{
    const f=await mount();await f.click('동일함');await f.select(200,1);await f.click('동일함');await f.select(200,6,true);
    await f.click('동일함');
    for(let p=1;p<=6;p++)expect(f.page(200,p)).toHaveAttribute('data-merge-state','source');
    expect(f.container.querySelector('[aria-label="#200 남길 범위"]')).toHaveAttribute('data-mode','partial');
    expect(f.container.querySelector('.overlap-group-selection-count[role="status"]')).toHaveTextContent('6장 선택');
    await f.click('선택 해제');expect(f.container.querySelectorAll('[data-merge-state="source"]')).toHaveLength(0);
    expect(f.onMerge).not.toHaveBeenCalled();
  });
  it('preserves the draft across the next review and back, without resetting modes or filters',async()=>{
    const review=pairFixture(),f=await mount(review);
    await f.click('동일함');
    await f.mode(100,'제거');await f.select(100,2);await f.click('추가됨');
    await f.render(pairFixture('next'));await f.render(review);
    expect(f.page(100,2)).toHaveAttribute('data-merge-state','source');
    expect(f.container.querySelector('[aria-label="#100 남길 범위"]')).toHaveAttribute('data-mode','partial');
    expect(f.button('추가됨')).toHaveAttribute('aria-pressed','false');
    await f.select(100,4,true);
    for(let p=2;p<=4;p++)expect(f.page(100,p)).toHaveAttribute('data-merge-state','source');
  });
  it('invalidates the selected proof on a real fingerprint change instead of merging stale pages',async()=>{
    const review=pairFixture(),f=await mount(review);await f.click('동일함');await f.select(100,1);
    await f.render({...review,revision:5,incomingFingerprint:'changed'});await f.click('적용하기');
    expect(f.container.textContent).toContain('다시 선택');expect(f.onMerge).not.toHaveBeenCalled();expect(f.onDecision).not.toHaveBeenCalled();
  });
  it('switches matching sides exclusively and blocks actions while the current pair is processing',async()=>{
    const r=pairFixture(),f=await mount(r);await f.click('동일함');await f.select(100,1);await f.select(200,1);
    expect(f.page(100,1)).toHaveAttribute('data-merge-state','target');expect(f.page(200,1)).toHaveAttribute('data-merge-state','source');
    await f.render(r,true);expect(f.button('적용하기')).toBeDisabled();
    await f.select(200,2);expect(f.page(200,2)).not.toHaveAttribute('data-merge-state','source');
  });
  it('keeps remove and keep distinct and scoped to the selected candidate',async()=>{
    const f=await mount(),confirm=vi.spyOn(window,'confirm').mockReturnValue(false);
    await f.mode(100,'제거');await f.click('적용하기');
    expect(confirm).not.toHaveBeenCalled();
    await f.mode(100,'남기기');await f.mode(200,'제거');await f.click('적용하기');
    await f.mode(200,'남기기');await f.click('적용하기');expect(f.button('중복 아님')).toBeUndefined();
    for(const action of ['remove_existing_continue','remove_incoming','keep_both_continue'])expect(f.onDecision).toHaveBeenCalledWith({reviewId:'pair',candidateId:'pair-candidate',expectedRevision:4,action});
    await f.mode(100,'제거');await f.mode(200,'제거');await f.click('적용하기');
    expect(f.onDecision).toHaveBeenCalledTimes(3);expect(f.container.textContent).toContain('남길 판본을 하나 이상');
  });
  it('rejects incomplete persisted mappings even if the summary claims full containment',async()=>{
    const review=pairFixture();review.candidates[0]!.pagePairs.pop();
    const f=await mount(review);await f.click('동일함');await f.select(100,1);
    expect(f.container.textContent).toContain('페이지 대응 다시 확인');expect(f.container.querySelectorAll('[data-merge-state="source"]')).toHaveLength(0);
    expect(f.onMerge).not.toHaveBeenCalled();
  });
});
