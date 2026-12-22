import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { backend } from '../../api/backend';
import { AppShell } from '../../app/AppShell';
import { HitomiFeature } from './HitomiFeature';
import { ThumbnailProvider, ThumbnailClient, type ThumbnailAsset, type ThumbnailRequest } from '../../thumbnail';
import { overlapAi } from '../../downloadOverlap/ai';
import { pairFixture } from '../../test/overlapReviewFixture';
import type { ApiResult, DownloadEntry, DownloadOverlapDecisionResult } from '../../api/contracts';
import { galleryId } from '../../core/types';

const deferred=<T,>()=>{let resolve!:(v:T)=>void;const promise=new Promise<T>(done=>{resolve=done;});return {promise,resolve};};
const disposers:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const dispose of disposers.splice(0))await dispose();vi.restoreAllMocks();vi.unstubAllGlobals();localStorage.clear();});

async function mountReviews() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubGlobal('ResizeObserver',class{observe(){}unobserve(){}disconnect(){}});
  vi.stubGlobal('IntersectionObserver',class{observe(){}unobserve(){}disconnect(){}});
  vi.spyOn(window,'confirm').mockReturnValue(true);
  localStorage.setItem('atsumi.tutorial.dismissed.v1','true');
  const saved=await backend.settingsGet();if(!saved.ok)throw Error('fixture settings missing');
  vi.spyOn(backend,'settingsGet').mockResolvedValue({ok:true,data:{...saved.data,downloadOverlapAutoMode:'off',privacyMode:false,privacyOnStartup:false}});
  const reviews=[pairFixture('first'),pairFixture('second')];
  reviews[1]!.incoming={...reviews[1]!.incoming,galleryId:galleryId(201),title:'Second current review'};
  const entries=reviews.map((r):DownloadEntry=>({entryId:r.entryId,galleryId:r.incoming.galleryId,revision:1,state:'review_required',reviewKind:'gallery_duplicate',reviewId:r.reviewId,updatedAt:new Date().toISOString()}));
  vi.spyOn(backend,'downloadEntriesList').mockImplementation(async req=>({ok:true,data:{page:req.page,totalItems:entries.length,entries:entries.filter(e=>!req.state||e.state===req.state)}}));
  vi.spyOn(backend,'downloadOverlapReviewGet').mockImplementation(async id=>({ok:true,data:structuredClone(reviews.find(r=>r.reviewId===id)!)}));
  vi.spyOn(backend,'downloadOverlapDisplayMatches').mockImplementation(async req=>{const r=reviews.find(r=>r.reviewId===req.reviewId)!;return {ok:true,data:{reviewId:r.reviewId,candidateId:req.candidateId,revision:r.revision,incomingFingerprint:r.incomingFingerprint,existingFingerprint:r.candidates[0]!.existingFingerprint,additionalPairs:[]}};});
  const gates=[deferred<ApiResult<DownloadOverlapDecisionResult>>(),deferred<ApiResult<DownloadOverlapDecisionResult>>()];
  const decision=vi.spyOn(backend,'downloadOverlapDecisionApply').mockImplementation(req=>gates[req.reviewId==='first'?0:1]!.promise);
  const resolve = vi.fn((_request: ThumbnailRequest): ThumbnailAsset | Promise<ThumbnailAsset> =>
    ({ kind: "missing" as const, reason: "fixture" }));
  const thumbnails=new ThumbnailClient({ resolve, restoreReviewImage: (_key, image) => ({ ...image, kind: "image", url: "blob:second" }) });
  const container=document.createElement('div');document.body.append(container);const root=createRoot(container);
  disposers.push(async()=>{await act(async()=>root.unmount());thumbnails.dispose();container.remove();});
  await act(async()=>root.render(<ThumbnailProvider client={thumbnails}><AppShell api={backend}><HitomiFeature active>{bridge=><>{bridge.workspace}<button onClick={bridge.onActivity}>fixture activity</button></>}</HitomiFeature></AppShell></ThumbnailProvider>));
  const flush=async()=>act(async()=>{await new Promise(r=>setTimeout(r,30));});
  const button=(text:string)=>[...container.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.textContent?.trim().endsWith(text));
  const click=async(text:string)=>{expect(button(text),text+" buttons="+[...container.querySelectorAll("button")].map(b=>b.textContent).join(" | ")).toBeDefined();await act(async()=>button(text)!.click());};
  await flush();await click('fixture activity');await click('판본 분석');
  const finish=(index:number)=>{
    const completed={...reviews[index]!,state:'resolved' as const,revision:5,candidates:reviews[index]!.candidates.map(c=>({...c,decision:'keep_both' as const}))};
    reviews[index]=completed;
    return {ok:true as const,data:{review:completed,cancelled:false,resumed:true}};
  };
  return {container, reviews, gates, decision, click, button, flush, finish, resolve };
}

it("waits for the current comparison and hands off its one prepared successor without a new read", async () => {
  const { container, click, flush, decision, resolve } = await mountReviews();
  const first = deferred<ThumbnailAsset>();
  const analyze = vi.spyOn(overlapAi, "start");
  vi.stubGlobal("IntersectionObserver", undefined);
  resolve.mockImplementation((request) => {
    const k = request.key;
    if (k.kind !== "overlap-review-page") return { kind: "missing", reason: "fixture" };
    return k.reviewId === "first" ? first.promise
      : { kind: "image", url: "blob:second", width: 100, height: 150, blob: new Blob(["fixture"]) };
  });
  const second = () => resolve.mock.calls.filter(([r]) => r.key.kind === "overlap-review-page" && r.key.reviewId === "second");
  await click("검토 필요 목록");
  await flush(); await flush();
  expect(second()).toHaveLength(0);
  expect(backend.downloadOverlapDisplayMatches).toHaveBeenCalledTimes(1);
  await act(async () => first.resolve({ kind: "missing", reason: "fixture" }));
  for (let i=0; i<10 && !second().length; i++) await flush();
  expect(second()).toHaveLength(10);
  expect(second().every(([r]) => r.priority === "prefetch")).toBe(true);
  expect(backend.downloadOverlapDisplayMatches).toHaveBeenCalledTimes(2);
  const modal = container.querySelector("dialog.download-overlap-dialog")!;
  expect(modal).toHaveTextContent("New edition");
  expect(modal).not.toHaveTextContent("Second current review");
  await act(async () => modal.querySelector<HTMLButtonElement>('[aria-label="다음 검토"]')!.click());
  await flush(); await flush();
  expect(modal).toHaveTextContent("Second current review");
  expect(modal.querySelectorAll('.overlap-group-grid-cell img[src="blob:second"]')).toHaveLength(2);
    await click("동일함");
  expect(modal.querySelectorAll('.overlap-group-grid-cell img[src="blob:second"]')).toHaveLength(10);
  expect(backend.downloadOverlapDisplayMatches).toHaveBeenCalledTimes(2);
  expect(second()).toHaveLength(10);
  expect(analyze).not.toHaveBeenCalled();
  expect(decision).not.toHaveBeenCalled();
}, 20000);

it.each([{firstFails:true,background:false},{firstFails:false,background:false},{firstFails:true,background:true},{firstFails:false,background:true}])('keeps the dialog flow stable through delayed work: %j',async({firstFails,background})=>{
  const {container, gates, decision, click, button, flush, finish} = await mountReviews();
  await click('검토 필요 목록');await flush();
  const dialog=container.querySelector<HTMLDialogElement>('dialog.download-overlap-dialog')!;
  expect(dialog).not.toBeNull();expect(dialog.textContent).toContain('New edition');
  await click('1개 적용하기');await flush();
  expect(decision).toHaveBeenCalledTimes(1);
  expect(container.querySelector('dialog.download-overlap-dialog')).toBe(dialog);
  expect(dialog.textContent).toContain('Second current review');expect(dialog.open).toBe(true);
  expect(button('1개 적용하기')).toBeEnabled();expect(dialog.textContent).toContain('적용 중 1개');
  await click('1개 적용하기');await flush();
  expect(decision).toHaveBeenCalledTimes(1);expect(dialog.textContent).toContain('적용 중 2개');
  if(background){
    await act(async()=>dialog.querySelector<HTMLButtonElement>('button[aria-label="닫기"]')!.click());
    expect(container.querySelector('dialog.download-overlap-dialog[open]')).toBeNull();
  }
  await act(async()=>gates[0]!.resolve(firstFails ? {ok:false,error:{code:'FIXTURE_FAILURE',message:'Synthetic verification failure',retryable:false,action:'none'}} : finish(0)));await flush();
  expect(decision).toHaveBeenCalledTimes(2);
  expect(Boolean(container.querySelector('dialog.download-overlap-dialog[open]'))).toBe(!background);
  if(firstFails)expect(dialog.textContent).toContain('재검토 1개');
  await act(async()=>gates[1]!.resolve(finish(1)));await flush();
  if(firstFails){
    if(background){
      expect(container.querySelector('dialog.download-overlap-dialog[open]')).toBeNull();
      await click('검토 계속');await flush();
    }
    expect(dialog.textContent).toContain('New edition');expect(dialog.textContent).toContain('Synthetic verification failure');
    expect(container.querySelector('dialog.download-overlap-dialog')).toBe(dialog);expect(dialog.open).toBe(true);
    expect(button('1개 적용하기')).toBeEnabled();
  }else{
    for(let attempt=0;dialog.isConnected && dialog.open && attempt<50;attempt++)await flush();
    expect(container.querySelector("dialog.download-overlap-dialog[open]")).toBeNull();expect(container.textContent).toContain('수동 검토를 마쳤습니다.');
  }

},20000);

it.each(['complete', 'failure', 'queue', 'proposal', 'color'] as const)('auto-advances AI comparisons while keeping the scrolled activity list and pending choices independent (%s)', async scenario => {
  const { container, reviews, decision, gates, click, button, flush, finish } = await mountReviews();
  const withAdvice = scenario === 'proposal' || scenario === 'color';
  if (withAdvice) {
    const second = reviews[1]!.candidates[0]!;
    second.existing.galleryId = galleryId(101);
    second.existing.title = 'Second (decensored)';
    second.colorPending = true;
    vi.mocked(backend.downloadOverlapReviewGet).mockImplementation(async (id, snapshot, inspect) => {
      const data = structuredClone(reviews.find(r => r.reviewId === id)!);
      if (id === 'second' && snapshot && inspect) {
        const c = data.candidates[0]!;
        c.colorPending = false;
        if (scenario === 'color') c.colorIncoming = false;
      }
      return { ok: true, data };
    });
  }
  const runtime = backend.runtime;
  Object.defineProperty(backend, 'runtime', { value: 'tauri', configurable: true });
  disposers.push(async () => { Object.defineProperty(backend, 'runtime', { value: runtime, configurable: true, writable: true }); });
  const preview = vi.spyOn(overlapAi, 'preview').mockImplementation(async () => {
    const rows = reviews.filter(r => r.state === 'pending').map(r => ({
      reviewId:r.reviewId, revision:r.revision, candidateId:r.candidates[0]!.candidateId, a:r.candidates[0]!.existing.galleryId,
      b:r.incoming.galleryId, aUnique:0,bUnique:2,matched:4,category:withAdvice ? 'exclusive' as const : 'extra' as const,ai:withAdvice,model:null,reason:'fixture',tokens:null,
      pages:withAdvice ? [
        {side:'B' as const,number:5,category:'exclusive' as const,peer:null,confidence:96,reason:'고유 장면'},
        {side:'B' as const,number:6,category:'extra' as const,peer:null,confidence:97,reason:'후기'},
      ] : [],
    }));
    return {
      rows,reviewIds:rows.map(row=>row.reviewId),counts:{extra:rows.length},filtered:rows.length,
      models:[],model:'gpt-6.1-terra',token:'test',batch:[],images:0,requests:0,page:1,keySaved:false,waitingImages:0,
      progress:{running:false,stopping:false,scope:null,model:null,total:0,done:0,skipped:0,calls:0,images:0,tokens:0,error:null},
    };
  });
  const analyze = vi.spyOn(overlapAi, 'start');
  // Rerender the feature with the desktop entry point enabled.
  await click('fixture activity');
  await click('fixture activity');
  expect(button('검토 대기')).toHaveAttribute('aria-pressed', 'true');
  const settlePreview = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 190)); });
  await settlePreview();
  const panel = container.querySelector<HTMLElement>('.activity-panel-content')!;
  panel.scrollTop = 352;
  const expectDrawer = () => {
    expect(container.querySelector('.activity-panel-content')).toBe(panel);
    expect(panel.scrollTop).toBe(352);
    expect(panel.querySelector('.ai-results')).not.toBeNull();
  };
  const dialog = () => container.querySelector<HTMLDialogElement>('dialog.download-overlap-dialog[open]')!;
  const compare = async (index: number) => {
    const button = panel.querySelectorAll<HTMLButtonElement>('.ai-pair button')[index]!;
    await act(async () => { button.focus(); button.click(); });
    await flush();
    expectDrawer();
    expect(dialog().textContent).toContain(index ? 'Second current review' : 'New edition');
  };
  const close = async () => act(async () => dialog().querySelector<HTMLButtonElement>('button[aria-label="닫기"]')!.click());
  await compare(0);
  await close();
  expectDrawer();
  expect(preview).toHaveBeenCalledTimes(1);
  await compare(0);
  if (withAdvice) {
    expect(dialog().querySelector('[aria-label="#100 남길 범위"]')).toHaveAttribute('data-mode','remove');
    expect(dialog()).toHaveTextContent('추천 해제');
  }
  if (scenario === 'failure') {
    const remove = [...dialog().querySelectorAll<HTMLButtonElement>('[aria-label="#200 남길 범위"] button')].find(b => b.textContent==='제거')!;
    await act(async () => remove.click());
  }
  await click('1개 적용하기');
  await flush();
  expect(decision).toHaveBeenCalledTimes(1);
  expectDrawer();
  expect(panel.querySelector('.ai-results article')).toHaveTextContent('적용 중');
  expect(window.confirm).not.toHaveBeenCalled();
  expect(dialog()).toHaveTextContent("Second current review");
  if (withAdvice) {
    // The first approval is still waiting on gates[0]. Reopening must not be needed.
    if (scenario === 'proposal') {
      expect(dialog()).toHaveTextContent('추천 해제');
      expect(dialog().querySelector('[aria-label="#201 남길 범위"]')).toHaveAttribute('data-mode','partial');
      expect(dialog().querySelectorAll('[data-merge-state="source"]')).toHaveLength(1);
      await click('추천 해제');
    } else {
      expect(dialog()).toHaveTextContent('채색 차이');
      expect(dialog()).not.toHaveTextContent('추천 해제');
      expect(dialog().querySelector('[data-mode="remove"], [data-mode="partial"]')).toBeNull();
    }
    expect(backend.downloadOverlapReviewGet).toHaveBeenCalledWith('second', true, true);
  }
  if (scenario === 'complete') {
    await close();
    await compare(0);
    expect(dialog().querySelector('.overlap-group-actions .primary-button')).toBeDisabled();
    await close();
    await compare(1);
  }
  expect(backend.downloadOverlapReviewGet).toHaveBeenCalledWith("second", true);
  expect(dialog().querySelector('.overlap-group-actions .primary-button')).toBeEnabled();
  if (scenario === 'queue') {
    await click('1개 적용하기');
    await flush();
    expect(decision).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.overlap-batch-status')).toHaveTextContent('대기 1건');
  } else await click('동일함');
  await act(async () => gates[0]!.resolve(scenario === 'failure'
    ? {ok:false,error:{code:'FIXTURE_FAILURE',message:'Synthetic verification failure',retryable:false,action:'none'}}
    : finish(0)));
  await settlePreview();
  expectDrawer();
  if (scenario === 'queue') {
    expect(decision.mock.calls.map(([r]) => r.reviewId)).toEqual(['first','second']);
    await act(async () => gates[1]!.resolve(finish(1)));
    await settlePreview();
    expect(container.querySelector('.overlap-batch-status')).toBeNull();
    expect(dialog()).toBeNull();
  } else {
    expect(dialog()).toHaveTextContent('Second current review');
    expect(dialog()).not.toHaveTextContent('Synthetic verification failure');
    if (scenario === 'proposal') {
      expect(dialog()).toHaveTextContent('추천 복원');
      expect(dialog().querySelector('[aria-label="#201 남길 범위"]')).toHaveAttribute('data-mode','keep');
    }
    expect(dialog().querySelector('.download-overlap-page-filter')).toHaveAttribute('aria-pressed','true');
    await close();
    if (scenario === 'failure') {
      expect(container.querySelector('.overlap-batch-status')).toHaveTextContent('Synthetic verification failure');
      await click('다시 확인');
      await flush();
      expect(dialog()).toHaveTextContent('New edition');
      expect(dialog()).toHaveTextContent('Synthetic verification failure');
      expect(dialog().querySelector('[aria-label="#200 남길 범위"]')).toHaveAttribute('data-mode','remove');
      expect(dialog().querySelector('.overlap-group-actions .primary-button')).toBeEnabled();
    }
  }
  expect(panel.querySelectorAll('.ai-results article')).toHaveLength(reviews.filter(r => r.state === 'pending').length);
  expect(analyze).not.toHaveBeenCalled();
}, 20000);
