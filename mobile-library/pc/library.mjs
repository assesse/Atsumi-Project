import {DatabaseSync} from 'node:sqlite';
import {VideoPreviews,videoCard,photoCard,platforms,label} from './video-library.mjs';
import {shotGroups} from './shot-groups.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';

const extensions = new Map(Object.entries({'.webp':'image/webp','.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.avif':'image/avif','.gif':'image/gif','.mp4':'video/mp4','.m4v':'video/mp4','.webm':'video/webm','.mkv':'video/x-matroska','.mov':'video/quicktime'}));
export const mime = file => extensions.get(path.extname(file).toLowerCase());
const digest = s => createHash('sha256').update(s).digest('hex');
const within = (base,file) => {
  const rel=path.relative(base,file);
  return !!rel && !rel.startsWith('..'+path.sep) && rel!=='..' && !path.isAbsolute(rel);
};
export async function safeFile(base, relative, directory=false) {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some(p=>!p || p==='.' || p==='..' || p.includes(':'))) throw Error('invalid path');
  const root=await fs.realpath(base), target=path.resolve(root,relative), real=await fs.realpath(target);
  if (!within(root,target) || path.relative(target,real)!=='') throw Error('outside library');
  const stat=await fs.stat(real);
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw Error('missing file');
  return {file:real,size:stat.size};
}
async function jsonFile(base,rel) {
  const {file,size}=await safeFile(base,rel);
  if(size>16*1024*1024) throw Error('oversized metadata');
  return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
}
async function dirs(base) {
  try{return (await fs.readdir(base,{withFileTypes:true})).filter(x=>x.isDirectory()&&!x.name.startsWith('.')).map(x=>x.name);}
  catch(e){if(e.code==='ENOENT')return [];throw e;}
}
const eligible="a.state='complete' AND NOT EXISTS(SELECT 1 FROM duplicate_hidden_galleries h WHERE h.gallery_id=a.gallery_id) AND NOT EXISTS(SELECT 1 FROM excluded_artifact_relocations r WHERE r.entry_id=a.entry_id AND r.state IN ('pending_exclude','pending_restore','excluded'))";
const goodPage="p.state='present' AND p.excluded=0";
const pageSize=30;
function paged(rows,offset){return {items:rows.slice(0,pageSize),more:rows.length>pageSize,next:offset+Math.min(rows.length,pageSize)};}
export class Library {
  videoPreviews=new VideoPreviews();
  constructor(data){
    this.data=data; this.db=new DatabaseSync(path.join(data,'atsumi-next.sqlite3'),{readOnly:true});
    this.db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500');
    this.root=this.db.prepare('SELECT download_root FROM settings LIMIT 1').get()?.download_root;
    if(!this.root||!path.isAbsolute(this.root))throw Error('다운로드 폴더를 먼저 설정해 주세요.');
    this.hlsFiles=new Map();this.media=new Map();this.folders=new Map();this.providers=new Map();
    this.roots={Danbooru:path.join(this.root,'Danbooru'),Pixiv:path.join(this.root,'Pixiv'),Pinterest:path.join(this.root,'Pinterest'),
      '치지직 스크린샷':path.join(this.root,'CHZZK','Screenshots'),'SOOP 스크린샷':path.join(this.root,'SOOP','Screenshots'),'YouTube 스크린샷':path.join(this.root,'YouTube','Screenshots')};
    this.albums=this.db.prepare("SELECT a.entry_id id,g.title,g.primary_artist artist,g.gallery_id galleryId FROM download_artifacts a JOIN galleries g ON g.gallery_id=a.gallery_id WHERE a.state='complete' AND a.gallery_id NOT IN (SELECT gallery_id FROM duplicate_hidden_galleries) AND a.entry_id NOT IN (SELECT entry_id FROM excluded_artifact_relocations WHERE state!='restored') AND (?1='' OR instr(lower(g.title),lower(?1)) OR instr(lower(coalesce(g.primary_artist,'')),lower(?1)) OR cast(g.gallery_id as text)=?1) ORDER BY a.completed_at DESC,a.entry_id LIMIT 31 OFFSET ?2");
    this.cover=this.db.prepare("SELECT p.source_page_number n FROM download_pages p WHERE p.entry_id=? AND "+goodPage+" ORDER BY n LIMIT 1");
    this.pages=this.db.prepare("SELECT p.source_page_number n FROM download_artifacts a JOIN download_pages p ON p.entry_id=a.entry_id WHERE a.entry_id=? AND "+eligible+" AND "+goodPage+" ORDER BY n");
    this.lookup=this.db.prepare("SELECT a.root_snapshot root,a.relative_directory dir,p.relative_path file,p.byte_length bytes FROM download_artifacts a JOIN download_pages p ON p.entry_id=a.entry_id WHERE a.entry_id=? AND p.source_page_number=? AND "+eligible+" AND "+goodPage);
  }
  close(){this.db.close();}
  albumsPage(q,offset){
    const records=this.albums.all({'1':q,'2':offset});
    const page=paged(records,offset);
    page.items=page.items.flatMap(x=>{
      const cover=this.cover.get(x.id);
      return cover?[{...x,kind:'album',cover:'/page/'+x.id+'/'+cover.n}]:[];
    });
    return page;
  }
  album(id){return this.pages.all(id).map(x=>({n:x.n,url:'/page/'+id+'/'+x.n}));}
  albumDetail(id){
    const pages=this.album(id);
    if(!pages.length)return {pages};
    // The same eligibility check protects both pages and cached metadata. Never send the raw cache.
    const row=this.db.prepare(`SELECT g.gallery_id,g.primary_group,g.language,g.source_page_count,s.summary_json
      FROM download_artifacts a JOIN galleries g ON g.gallery_id=a.gallery_id
      LEFT JOIN gallery_summary_cache s ON s.gallery_id=g.gallery_id
      WHERE a.entry_id=? AND ${eligible}`).get(id);
    if(!row)return {pages:[]};
    let summary;
    try{summary=JSON.parse(row.summary_json||'{}');}catch{/* Keep the manifest readable if the cache is stale. */}
    const info={};
    if(row.language)info.language=row.language;
    if(row.primary_group)info.group=row.primary_group;
    if(row.source_page_count)info.pages=row.source_page_count;
    if(summary?.id===row.gallery_id){
      for(const key of ['tags','series','characters','artists']){
        if(Array.isArray(summary[key]))info[key]=summary[key].filter(v=>typeof v==='string'&&v.trim());
      }
    }
    const owned=this.db.prepare('SELECT artist FROM owned_gallery_artists WHERE gallery_id=? ORDER BY artist').all(row.gallery_id);
    const artists=[...new Set([...(info.artists||[]),...owned.map(a=>a.artist)])];
    if(artists.length)info.artists=artists;
    return {pages,info};
  }
  async page(id,n){
    const p=this.lookup.get(id,n);
    if(!p || !within(path.resolve(p.root||this.root,p.dir),path.resolve(p.root||this.root,p.file)))throw Error('missing page');
    const f=await safeFile(p.root||this.root,p.file);
    if(!mime(f.file)?.startsWith('image/')||f.size!==p.bytes)throw Error('changed page');
    return f;
  }
  register(base,rel,title,info,bytes){
    const type=mime(rel);if(!type)return null;
    const id=digest(base+'\n'+rel);
    this.media.set(id,{base,rel,bytes});
    return {id,title,info,kind:type.startsWith('video/')?'video':'image',url:'/media/'+id};
  }
  async file(id){const x=this.media.get(id);if(!x)throw Error('missing');const f=await safeFile(x.base,x.rel);if(x.bytes!=null&&f.size!==x.bytes)throw Error('changed file');return f;}
  async channelName(id){
    if(!/^[a-f0-9]{32}$/i.test(id))return '';
    try{
      const saved=await jsonFile(this.data,'chzzk-live-profile-'+id+'.json');
      const name=saved.channelId===id&&label(saved.profile?.channelName,id);
      if(name)return name;
    }catch{}
    for(const file of ['chzzk-live-favorites.json','chzzk-auto-record.json']){
      try{
        const saved=await jsonFile(this.data,file);
        const name=label(saved.channels?.find(c=>c.channelId===id)?.channelName,id);
        if(name)return name;
      }catch{}
    }
    return '';
  }
  registerVideo(base,rel,title,details){
    const item=this.register(base,rel,label(title)||details.channel,details.channel,details.bytes);
    const row=videoCard(item,details);
    this.media.get(row.id).duration=row.duration;
    return row;
  }
  async thumbnail(id){
    const item=this.media.get(id);
    if(item?.duration===undefined)throw Error('not a recording');
    return this.videoPreviews.get(id,{open:()=>this.file(id),duration:item.duration});
  }
  async screenshots(base,provider,entries){
    const index=provider==='chzzk'?base:path.join(this.data,'platform-media','screenshots');
    const allowed=provider==='chzzk'?/^[a-f0-9]{32}$/i:/^[a-f0-9-]{36}$/i;
    const rows=[],byFile=new Map(),deleted=new Set(),profiles=new Map();
    let files=[];
    try{files=await fs.readdir(index);}catch(e){if(e.code!=='ENOENT')throw e;}
    for(const file of files)if(file.endsWith('.deleted'))deleted.add(file.slice(0,-8));
    for(const file of files){
      const id=file.slice(0,-5);
      if(!file.endsWith('.json')||!allowed.test(id))continue;
      try{
        const meta=await jsonFile(index,file),item=provider==='chzzk'?meta:meta.item;
        if(!item||item.id!==id||typeof item.fileName!=='string')continue;
        if(provider!=='chzzk'&&(item.provider!==provider||path.relative(this.root,meta.downloadRoot)!==''))continue;
        if(item.fileName!==id+'.png'&&!item.fileName.endsWith('_'+id.replaceAll('-','').slice(0,10)+'.png'))continue;
        byFile.set(item.fileName,item);
      }catch{}
    }
    for(const entry of entries){
      if(!entry.isFile()||!mime(entry.name)?.startsWith('image/'))continue;
      const it=byFile.get(entry.name);
      if(deleted.has(it?.id||path.parse(entry.name).name))continue;
      try{
        const file=await safeFile(base,entry.name);
        if(!file.size||it?.bytes!=null&&it.bytes!==file.size)continue;
        const stat=await fs.stat(file.file);
        const time=it?.createdAt||stat.mtimeMs;
        const id=it?.channelId||it?.reference?.externalId;
        let channel=label(it?.channelName,id);
        if(!channel&&provider==='chzzk'&&id){
          if(!profiles.has(id))profiles.set(id,await this.channelName(id));
          channel=profiles.get(id);
        }
        channel=channel||label(it?.title)||platforms[provider]+' 스크린샷';
        const item=this.register(base,entry.name,channel,'',file.size);
        const nativeId=it?.id||(provider==='chzzk'&&/^[a-f0-9]{32}\.png$/.test(entry.name)?entry.name.slice(0,-4):null);
        const row=photoCard(item,channel,time,file.size,label(it?.title));
        this.media.get(item.id).shot={provider,nativeId,mtime:stat.mtimeMs,channel,when:row.when,
          group:{provider,channelId:id,channelName:id&&!label(it?.channelName,id)&&channel===label(it?.title)?'방송인 미상':channel,
            broadcastKey:it?.broadcastKey,createdAt:row.date}};
        rows.push({...row,shot:provider,canDelete:!!nativeId});
      }catch(e){if(e.code==='EACCES')throw e;}
    }
    return rows.sort((a,b)=>b.date-a.date||a.id.localeCompare(b.id));
  }
  async recordings(){
    const out=new Map();
    for(const base of [path.join(this.root,'CHZZK','BrowserCapture'),path.join(this.data,'ssd-recordings','CHZZK','BrowserCapture')]){
      for(const id of await dirs(base)){
        if(out.has(id)||!/^[a-f0-9]{32}$/i.test(id))continue;
        try{
          const x=await jsonFile(base,path.join(id,'recording.json')),m=x.merge;
          if(x.id!==id||x.deletionPending||x.mediaRemovedAt||!['stopped','interrupted','completed'].includes(x.status)||m?.status!=='complete'||m.segmentCount!==x.segmentCount||!/^merged-[a-f0-9]{32}\.(mp4|webm)$/i.test(m.file)||!m.bytes)continue;
          const rel=path.join(id,m.file),f=await safeFile(base,rel);if(f.size!==m.bytes)continue;
          let channel='';
          try{
            const profile=await jsonFile(base,path.join(id,'channel-profile.json'));
            if(profile.channelId===x.channelId)channel=label(profile.name,x.channelId);
          }catch{}
          channel=channel||await this.channelName(x.channelId)||'치지직';
          out.set(id,this.registerVideo(base,rel,x.title,{channel,startedAt:x.startedAt,
            broadcastAt:x.broadcastStartedAt,completedAt:m.updatedAt,bytes:f.size,duration:m.durationSeconds}));
        }catch(e){if(e.code==='EACCES')throw e;}
      }
    }
    return [...out.values()].sort((a,b)=>b.date-a.date);
  }
  async platformVideos(provider){
    const base=path.join(this.root,provider),jobs=path.join(this.data,'platform-media','jobs'),out=[];
    let files;try{files=await fs.readdir(jobs);}catch(e){if(e.code==='ENOENT')return [];throw e;}
    for(const name of files){
      if(!/^[\da-f-]{36}\.json$/i.test(name))continue;
      try{
        const x=await jsonFile(jobs,name),lib=x.library;
        if(x.state!=='completed'||lib?.reference?.provider!==provider.toLowerCase()||name!==x.jobId+'.json')continue;
        const rel=path.join(x.jobId,'media.mp4'),f=await safeFile(base,rel);if(f.size!==lib.bytes)continue;
        const channel=label(lib.channelName)||label(x.channelName)||provider;
        out.push(this.registerVideo(base,rel,lib.title||x.title,{channel,
          startedAt:lib.reference.kind==='live'?x.createdAt:null,broadcastAt:lib.broadcastStartedAt,
          completedAt:lib.completedAt,bytes:f.size,duration:lib.duration}));
      }catch(e){if(e.code==='EACCES')throw e;}
    }
    return out.sort((a,b)=>b.date-a.date);
  }
  async xPosts(){
    const base=path.join(this.data,'x-archives'),out=[];
    for(const id of await dirs(base)){
      if(!/^[a-f\d-]{36}$/i.test(id))continue;
      let x;
      try{x=await jsonFile(base,path.join(id,'archive.json'));}catch(e){if(e.code==='EACCES')throw e;continue;}
      if(x.id!==id||x.intent==='media'||!Array.isArray(x.document?.records))continue;
      const p=x.document.records.find(p=>x.document.sourceUrl===p.url)||x.document.records[0];if(!p)continue;
      out.push({id,kind:'post',title:p.body||p.author||'저장한 글',info:p.author,date:x.savedAt});
    }
    return out.sort((a,b)=>b.date-a.date);
  }
  async xMedia(){
    const base=path.join(this.data,'x-archives'),out=[];
    for(const id of await dirs(base)){
      if(!/^[a-f\d-]{36}$/i.test(id))continue;
      try{
        const x=await jsonFile(base,path.join(id,'archive.json'));if(x.id!==id)continue;
        const assets=(x.assets||[]).filter(a=>/^asset-[a-f0-9-]{36}[.][a-z0-9]+$/i.test(a.name)&&a.bytes>0);
        const archive=digest(base+'\\n'+id),segments=new Map();
        for(const a of assets){
          if(['video_hls','video_playlist','video_segment'].includes(a.kind))segments.set(a.name,a.bytes);
          if(a.kind==='video_hls'){
            out.push({id:archive+a.name,title:'X · '+(a.postId||id),info:'저장 동영상',kind:'video',url:'/hls/'+archive+'/'+a.name,date:x.savedAt});
          }else if(['image','video'].includes(a.kind)&&mime(a.name)){
            out.push({...this.register(base,path.join(id,a.name),'X · '+(a.postId||id),'저장 미디어',a.bytes),date:x.savedAt});
          }
        }
        if(segments.size)this.hlsFiles.set(archive,{base,id,segments});
      }catch(e){if(e.code==='EACCES')throw e;}
    }
    return out.sort((a,b)=>b.date-a.date);
  }
  async hls(archive,name){
    const rec=this.hlsFiles.get(archive);
    if(!rec?.segments.has(name))throw Error('missing HLS asset');
    const f=await safeFile(rec.base,path.join(rec.id,name));
    if(f.size!==rec.segments.get(name))throw Error('changed HLS asset');
    return f;
  }
  folder(base,rel,title){
    const id=digest(base+'\n'+rel);
    this.folders.set(id,{base,rel});
    return {id,title,kind:'folder'};
  }
  async directory(id){
    const folder=this.folders.get(id);if(!folder)throw Error('missing');
    const {base,rel}=folder, dir=rel?(await safeFile(base,rel,true)).file:base;
    const entries=(await fs.readdir(dir,{withFileTypes:true})).filter(e=>!e.name.startsWith('.')&&!/partial|\\.tmp\\./i.test(e.name));
    const provider=!rel&&Object.keys(platforms).find(p=>this.roots[platforms[p]+' 스크린샷']===base);
    if(provider)return this.screenshots(base,provider,entries);
    const out=[];
    for(const e of entries.sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}))){
      const child=path.join(rel,e.name);
      if(e.isDirectory())out.push(this.folder(base,child,e.name));
      else if(e.isFile()&&mime(e.name))out.push(this.register(base,child,e.name,''));
    }return out;
  }
  async shotFile(provider,id,remove=false){
    const entry=this.media.get(id),shot=entry?.shot;
    if(!shot||shot.provider!==provider||!platforms[provider]||entry.base!==this.roots[platforms[provider]+' 스크린샷']
      ||(remove&&!shot.nativeId))throw Error('스크린샷을 다시 선택해 주세요.');
    const f=await this.file(id);
    if((await fs.stat(f.file)).mtimeMs!==shot.mtime)throw Error('사진이 변경되었습니다. 새로고침해 주세요.');
    return {...f,shot,type:mime(entry.rel)};
  }
  async removeShots({platform,ids,confirmed},send){
    if(confirmed!==true||!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length
      ||ids.some(id=>typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)))throw Error('삭제할 스크린샷을 확인해 주세요.');
    const native=await Promise.all(ids.map(async id=>(await this.shotFile(platform,id,true)).shot.nativeId));
    // Reuse the PC library's identity checks, sidecar handling and per-image report.
    try{
      const result=await send({op:'deleteScreenshots',platform,ids:native,confirmed:true});
      const deleted=new Set(result.deleted);
      const done=ids.filter((_,i)=>deleted.has(native[i]));
      for(const id of done)this.media.delete(id);
      return {deleted:done,failed:ids.length-done.length};
    }finally{this.providers.delete(this.folder(this.roots[platforms[platform]+' 스크린샷'],'',platforms[platform]+' 스크린샷').id);}
  }
  async list(source,q,offset,mode='latest',bucket=''){
    if(source==='hitomi')return this.albumsPage(q,offset);
    if(source==='other'){
      const items=['YouTube','SOOP','X'].map(id=>({id,title:id,kind:'section'}));
      for(const [label,base] of Object.entries(this.roots)){try{if((await fs.lstat(base)).isDirectory())items.push(this.folder(base,'',label));}catch(e){if(e.code!=='ENOENT')throw e;}}
      return paged(items,0);
    }
    let cache=this.providers.get(source);
    if(!cache||cache.until<Date.now()){
      const load=source==='chzzk'?this.recordings():source==='XPosts'?this.xPosts():source==='X'?this.xMedia():['YouTube','SOOP'].includes(source)?this.platformVideos(source):this.directory(source);
      cache={until:Date.now()+20000,load};this.providers.set(source,cache);
      load.catch(()=>{if(this.providers.get(source)===cache)this.providers.delete(source);});
    }
    let rows=(await cache.load).filter(x=>(x.title+' '+(x.info||'')+' '+(x.caption||'')).toLowerCase().includes(q.toLowerCase()));
    if(mode==='episode'||mode==='channel'){
      const groups=shotGroups(rows.filter(row=>row.shot).map(row=>({...this.media.get(row.id)?.shot?.group,row})),mode);
      if(bucket)rows=groups.find(group=>digest(group.key)===bucket)?.items.map(item=>item.row)||[];
      else rows=groups.map(group=>({kind:'shotFolder',id:digest(group.key),title:group.title,info:group.detail,cover:group.items[0].row.cover}));
    }
    return paged(rows.slice(offset,offset+pageSize+1),offset);
  }
}
