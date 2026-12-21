import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {DownloadInbox,deliveryError} from './download-inbox.mjs';
import {HitomiWorker} from './hitomi-worker.mjs';
import {Candidates} from './candidates.mjs';
import {recordingNames} from './video-library.mjs';

const int=(v,min=1,max=2147483647)=>{const n=Number(v);if(!Number.isSafeInteger(n)||n<min||n>max)throw Error('번호를 확인해 주세요.');return n;};
const text=(v,n=250)=>{if(typeof v!=='string'||v.length>n)throw Error('입력을 확인해 주세요.');return v.trim();};
const card=x=>({...x,kind:'online',galleryId:x.id,cover:'/mobile/cover/'+x.id});
function paged(rows,offset){return {items:rows.slice(0,24),more:rows.length>24,next:offset+Math.min(24,rows.length)};}
const languages=['korean','japanese','english','chinese'];
function requestedLanguages(p){
  if(!p.has('lang'))return ['korean'];
  const values=[...new Set(p.getAll('lang').flatMap(v=>v.split(',')).filter(Boolean))];
  if(values.some(v=>!languages.includes(v)))throw Error('지원하지 않는 언어입니다.');
  return values;
}
// A page bookmark never implies an album bookmark. Only fetch the requested IDs.
async function bookmarks(data,ids,page=0){
  const file=path.join(data,'personal-library.sqlite3');
  try{await fs.access(file);}catch(e){if(e.code==='ENOENT')return {albums:[],pageSaved:false};throw e;}
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500');
    const albums=db.prepare("SELECT gallery_id FROM bookmarks WHERE source='hitomi' AND page=0 AND gallery_id IN ("+ids.map(()=>'?').join(',')+")").all(...ids).map(r=>r.gallery_id);
    const pageSaved=page>0&&!!db.prepare("SELECT 1 FROM bookmarks WHERE source='hitomi' AND gallery_id=? AND page=?").get(ids[0],page);
    return {albums,pageSaved};
  }finally{db.close();}
}
async function body(req){
  let length=0;const parts=[];for await(const c of req){length+=c.length;if(length>500000)throw Error('요청이 너무 큽니다.');parts.push(c);}
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}
export async function desktop(data,request){
  let endpoint;try{endpoint=JSON.parse(await fs.readFile(path.join(data,'diagnostics','control-endpoint.json'),'utf8'));}
  catch{throw deliveryError('PC 앱 시작 대기','offline');}
  if(!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(endpoint.url)||!/^[a-f0-9]{64}$/.test(endpoint.token))throw deliveryError('PC 앱 연결 대기','offline');
  let r;try{r=await fetch(endpoint.url+'/mobile-library',{method:'POST',redirect:'error',signal:AbortSignal.timeout(request.op==='platformSave'?15*60000:90000),headers:{Authorization:'Bearer '+endpoint.token,'Content-Type':'application/json'},body:JSON.stringify(request)});}
  catch{throw deliveryError('PC 앱 연결 대기','offline');}
  if(r.status===403||r.status===404)throw deliveryError('모바일 제어를 지원하는 PC 앱 대기','incompatible');
  const v=await r.json();
  if(!r.ok||v.error){const message=v.error||'PC에서 요청을 처리하지 못했습니다.';
    throw deliveryError(message,r.status>=500||/준비 중|종료 중|다운로드 중|다운로드가 끝난 뒤/.test(message)?'retry':'rejected');}
  return v;
}
const siteNames=new Set(['pixiv','pinterest','x']);
function browseRequest(input){
  const {platform,feed,query='',page,cursor=null}=input||{};
  if(!input||Object.keys(input).some(k=>!['platform','feed','query','page','cursor'].includes(k))
    ||!siteNames.has(platform)||!(platform==='x'?['web','likes','xmarks']:['web','work']).includes(feed)
    ||typeof query!=='string'||feed==='work'&&(!/^[1-9][0-9]{0,24}$/.test(query)||page!==1)||[...query].length>120||/[\u0000-\u001f\u007f]/.test(query)||platform==='x'&&query
    ||cursor!=null&&(typeof cursor!=='string'||!/^[0-9a-zA-Z:-]{1,96}$/.test(cursor)||page===1||feed==='work'))throw Error('탐색 조건을 확인해 주세요.');
  return {platform,feed,query,page:int(page,1,100),cursor};
}
function sitePage(data){
  if(!Array.isArray(data?.items)||!['signedIn','signedOut','unknown'].includes(data.status))throw Error('PC 앱을 업데이트해 주세요.');
  const items=data.items.filter(x=>typeof x.id==='string'&&/^[1-9][0-9]{0,24}$/.test(x.id)).map(x=>({
    id:x.id,title:String(x.title||'').slice(0,5000),artist:String(x.artist||'').slice(0,200),
    pages:int(x.pages,0,10000),video:x.video===true
  }));
  const cursor=typeof data.cursor==='string'&&/^[0-9a-zA-Z:-]{1,96}$/.test(data.cursor)?data.cursor:null;
  return {items,generation:int(data.generation,0,Number.MAX_SAFE_INTEGER),cursor,more:data.more===true,status:data.status};
}
// Keep two desktop control slots available for commands and graceful exit.
class PreviewQueue {
  active=0;waiters=[];
  async run(fn){
    if(this.active>=2){
      if(this.waiters.length>=48)throw Error('잠시 후 다시 시도해 주세요.');
      await new Promise(resolve=>this.waiters.push(resolve));
    }else this.active++;
    try{return await fn();}
    finally{if(this.waiters.length)this.waiters.shift()();else this.active--;}
  }
}
async function siteImage(data,p,res){
  const platform=p.get('platform'),id=p.get('id');
  if(!siteNames.has(platform)||!/^[1-9][0-9]{0,24}$/.test(id))throw Error('작품을 확인해 주세요.');
  const request={platform,id,page:int(p.get('page'),0,9999),generation:int(p.get('generation'),0,Number.MAX_SAFE_INTEGER),thumbnail:p.get('thumb')==='1'};
  if(res.destroyed)return;
  const result=await desktop(data,{op:'siteImage',request});
  const image=/^data:(image\/(?:jpeg|png|webp));base64,/.exec(result.data||'');
  if(!image||result.data.length>30*1024*1024)throw Error('미리보기를 확인해 주세요.');
  const bytes=Buffer.from(result.data.slice(image[0].length),'base64');
  if(!bytes.length)throw Error('미리보기를 읽지 못했습니다.');
  res.writeHead(200,{'Content-Type':image[1],'Content-Length':bytes.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});res.end(bytes);
}
// Treat related items like desktop detail cards: keep source order and show
// collection/duplicate state. Never substitute a same-author search.
function relatedCards(db,rows,current){
  const unique=new Map();
  for(const row of rows){
    const id=int(row.id);
    if(id!==current&&!unique.has(id))unique.set(id,card(row));
  }
  if(!unique.size)return [];
  const states=db.prepare(`WITH requested AS (SELECT CAST(value AS INTEGER) id FROM json_each(?))
    SELECT id,
      (SELECT state FROM download_entries WHERE gallery_id=id ORDER BY updated_at DESC LIMIT 1) AS state,
      EXISTS(SELECT 1 FROM duplicate_hidden_galleries WHERE gallery_id=id) AND
        NOT EXISTS(SELECT 1 FROM exploration_restored_galleries WHERE gallery_id=id) AS hidden,
      EXISTS(SELECT 1 FROM auto_find_exclusions WHERE gallery_id=id) AS excluded,
      (SELECT count(*) FROM duplicate_candidates WHERE resolved=0 AND artifact_stale=0
        AND (parent_gallery_id=id OR candidate_gallery_id=id)) AS duplicates
    FROM requested`).all(JSON.stringify([...unique.keys()]));
  for(const {id,state,hidden,excluded,duplicates} of states){
    unique.get(id).processing={state,duplicates,exclusion:hidden?'duplicate':excluded?'excluded':null};
  }
  return [...unique.values()];
}

export class Mobile {
  previews=new PreviewQueue();
  portraits=new Map();
  candidates=new Candidates();
  constructor(lib,state){this.lib=lib;this.worker=new HitomiWorker(lib.data,state);this.inbox=new DownloadInbox(state,a=>desktop(lib.data,a));}
  close(){this.inbox.close();this.worker.close();}
  async handle(req,res,u,reply){
    try{
      const name=u.pathname.slice(8),p=u.searchParams;
      if(name==='action'&&req.method==='POST'){
        if(!req.headers['content-type']?.startsWith('application/json'))return reply(res,415,{});
        return reply(res,200,await this.action(await body(req)));
      }
      if(req.method!=='GET')return reply(res,405,{});
      if(name==='capture'){
        const {file,size,type}=await this.lib.shotFile(p.get('platform'),p.get('id'));
        if(!type?.startsWith('image/')||!size||size>64*1024*1024)throw Error('이미지 형식을 확인해 주세요.');
        const handle=await fs.open(file,'r');
        try{
          res.writeHead(200,{'Content-Type':type,'Content-Length':size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
          await pipeline(handle.createReadStream(),res);
        }finally{await handle.close();}
        return;
      }
      if(name==='portrait'){
        const platform=p.get('platform'), channel=text(p.get('channel'),90);
        if(!['chzzk','youtube','soop'].includes(platform)||!channel)throw Error('채널을 확인해 주세요.');
        const key=platform+'|'+channel, previous=this.portraits.get(key);
        if(previous&&Date.now()<previous.until)return reply(res,200,await previous.value);
        const value=this.previews.run(async()=>desktop(this.lib.data,{op:'recordingPortrait',platform,channel}))
          .catch(()=>({image:null}));
        if(this.portraits.size>=128)this.portraits.delete(this.portraits.keys().next().value);
        this.portraits.set(key,{value,until:Date.now()+60000});
        return reply(res,200,await value);
      }
      if(name==='siteimage')return await this.previews.run(()=>siteImage(this.lib.data,p,res));
      if(name==='requests')return reply(res,200,this.inbox.list(int(p.get('offset')||0,0,1000000)));
      if(name==='search'){
        const languages=requestedLanguages(p);
        if(!languages.length)return reply(res,200,paged([],0));
        let r,query=p.get('query');
        if(query){r=await this.worker.call('more',{query:text(query,128),page:int(p.get('page'),1,10000)});}
        else{
          const settings=this.lib.db.prepare('SELECT search_include_tags_json i,search_exclude_tags_json e FROM settings LIMIT 1').get();
          const submission=await this.worker.call('search',{request:{text:text(p.get('q')||''),includeTags:JSON.parse(settings.i),excludeTags:JSON.parse(settings.e),languages,sort:p.get('sort')||'recent',pageSize:24}});
          query=submission.queryId;r=submission.firstPage;
        }
        return reply(res,200,{query,items:r.items.map(card),more:r.page<r.totalPages,next:r.page+1});
      }
      const related=/^related\/([1-9]\d*)$/.exec(name);
      if(related){
        const gallery=int(related[1]);
        const rows=await this.worker.call('related',{gallery});
        return reply(res,200,{items:relatedCards(this.lib.db,rows,gallery)});
      }
      const media=/^(cover|image|preview)\/([1-9]\d*)(?:\/([1-9]\d*))?$/.exec(name);
      if(media){
        const [kind,id,n]=media.slice(1);
        if(kind==='preview'&&!n)return reply(res,404,{});
        const send=async()=>{
          if(res.destroyed)return;
          const item=await this.worker.image(kind,int(id),int(n||1,1,100000));
          try{
            if(res.destroyed)return;
            const handle=await fs.open(item.file,'r');
            try{
              const {size}=await handle.stat();
              res.writeHead(200,{'Content-Type':item.mime,'Content-Length':size,'Cache-Control':'private, max-age=300'});
              await pipeline(handle.createReadStream(),res);
            }finally{await handle.close();}
          }finally{await item.dispose();}
        };
        return await (kind==='preview'?this.previews.run(send):send());
      }
      const detail=/^detail\/([1-9]\d*)$/.exec(name);
      if(detail)return reply(res,200,await this.worker.call('detail',{gallery:int(detail[1])}));
      if(name==='recordings'){
        const platform=p.get('platform');
        const snapshot=await desktop(this.lib.data,{op:'recordings',platform});
        return reply(res,200,await recordingNames(snapshot,platform,id=>this.lib.channelName(id)));
      }
      const q=text(p.get('q')||''),offset=int(p.get('offset')||0,0,1000000);
      if(name==='folder'){
        const label=p.get('source'),base=this.lib.roots[label];
        if(typeof base!=='string')throw Error('지원하지 않는 폴더입니다.');
        try{await fs.access(base);}catch(e){if(e.code==='ENOENT')return reply(res,200,paged([],0));throw e;}
        const id=this.lib.folder(base,'',label).id;
        const mode=label.endsWith(' 스크린샷')?p.get('group'):'latest';
        return reply(res,200,await this.lib.list(id,q,offset,mode,p.get('bucket')));
      }
      if(name==='marks'){
        const ids=(p.get('ids')||'').split(',').map(n=>int(n));
        const page=int(p.get('page')||0,0,100000);
        if(ids.length>96||(page&&ids.length!==1))throw Error('표시할 앨범을 확인해 주세요.');
        const saved=await bookmarks(this.lib.data,ids,page);
        // The paired device can already read these keys via /favorites. Avoid resending
        // them on every poll, including when unrelated activity writes the main DB.
        const version=this.lib.db.prepare('PRAGMA data_version').get().data_version;
        if(this.marks?.version!==version){
          const keys=this.lib.db.prepare("SELECT namespace,value FROM favorites WHERE namespace IN ('artist','group','tag') ORDER BY namespace,value").all();
          const revision=createHash('sha256').update(JSON.stringify(keys)).digest('base64url');
          this.marks={keys,version,revision};
        }
        const {keys,revision}=this.marks;
        const downloaded=this.lib.db.prepare(`SELECT DISTINCT gallery_id FROM download_entries
          WHERE gallery_id IN (SELECT value FROM json_each(?)) AND state='completed'`).all(JSON.stringify(ids)).map(r=>r.gallery_id);
        return reply(res,200,{...saved,downloaded,revision,keys:p.get('rev')===revision?undefined:keys});
      }
      if(name==='target'){
        const saved=!!this.lib.db.prepare('SELECT 1 FROM favorites WHERE namespace=? AND value=? COLLATE NOCASE').get(text(p.get('ns'),20),text(p.get('name'),200));
        return reply(res,200,{saved});
      }
      if(name==='favorites'){
        const rows=this.lib.db.prepare("SELECT namespace,value FROM favorites WHERE instr(lower(value),lower(?)) ORDER BY namespace,value LIMIT 25 OFFSET ?").all(q,offset);
        return reply(res,200,paged(rows.map(r=>({kind:'target',title:r.value,namespace:r.namespace,info:({artist:'작가',group:'그룹',tag:'태그',series:'시리즈',character:'캐릭터'})[r.namespace]})),offset));
      }
      if(name==='bookmarks'){
        const kind=p.get('kind')==='pages'?'pages':'albums';
        const r=await this.worker.call('bookmarks',{request:{action:'list',kind,collectionId:null,search:q,offset,limit:24}});
        return reply(res,200,{items:r.items.map(x=>({...card({...x.snapshot,id:x.galleryId}),reference:x.reference.status,entry:x.reference.entryId,startPage:x.page,info:x.page?x.page+'쪽':''})),more:offset+r.items.length<r.total,next:offset+r.items.length});
      }
      if(name==='run'||name==='candidates'){
        const {run,items,revision}=this.candidates.read(this.lib.db);
        if(name==='run')return reply(res,200,{run,revision});
        const selected=requestedLanguages(p),term=q.toLowerCase();
        const filtered=items.filter(it=>selected.includes(it.language)&&(!term||
          [it.title,it.artist,...it.artists,it.group,String(it.id)].some(n=>n?.toLowerCase().includes(term))));
        const changed=offset>0&&p.has('rev')&&p.get('rev')!==revision;
        const from=changed?0:offset;
        return reply(res,200,{...paged(filtered.slice(from,from+25).map(card),from),run,revision,changed});
      }
      return reply(res,404,{});
    }catch(e){if(res.headersSent){res.destroy();return;}reply(res,503,{error:/[\uac00-\ud7a3]/.test(e.message)?e.message:'PC에서 요청을 처리하지 못했습니다.'});}
  }
  async action(a){
    if(a.op==='siteBrowse'){
      const request=browseRequest(a.request);
      try{return sitePage(await desktop(this.lib.data,{op:'siteBrowse',request}));}
      catch(e){throw Error(e.kind==='offline'?'PC 앱을 열어 주세요.':'PC에서 불러오지 못했습니다. 로그인과 앱 버전을 확인해 주세요.');}
    }
    if(a.op==='download'||a.op==='platformSave')return this.inbox.accept(a);
    if(a.op==='xsave'){
      if(!/^https:\/\/x\.com\/[\w]{1,15}\/status\/\d{1,20}$/.test(a.url)||!Array.isArray(a.observed)||a.observed.length>96||a.document?.records?.length!==1)throw Error('게시물 화면을 확인해 주세요.');
      return this.worker.call('xsave',{url:a.url,post:a.post,observed:a.observed,document:a.document});
    }
    if(a.op==='bookmark'||a.op==='saved'){
      const gallery=int(a.gallery),page=int(a.page||0,0,100000),target={source:'hitomi',galleryId:gallery,page};
      if(a.op==='saved'){
        const saved=await bookmarks(this.lib.data,[gallery],page);
        return {saved:page?saved.pageSaved:saved.albums.includes(gallery)};
      }
      let request;
      if(a.op==='bookmark'){
        if(typeof a.enabled!=='boolean')throw Error('저장 여부를 확인해 주세요.');
        request={action:'bookmark_set',target,enabled:a.enabled,snapshot:a.enabled?a.snapshot:null};
      }
      const r=await this.worker.call('bookmarks',{request});
      return {saved:r.summary.keys.some(x=>x.galleryId===gallery&&x.page===page)};
    }
    if(a.op==='deleteScreenshots')return this.lib.removeShots(a,request=>desktop(this.lib.data,request));
    if(!['favorite','refresh','record','schedule','liveFavorite','episode','siteStars'].includes(a.op))throw Error('지원하지 않는 조작입니다.');
    return desktop(this.lib.data,a);
  }
}

