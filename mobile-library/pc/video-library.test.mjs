import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {recordingNames,videoCard,VideoPreviews,photoCard} from './video-library.mjs';
import {Library} from './library.mjs';

test('receiver inherits display name without changing command routing or merging platforms',async()=>{
 const channel='5'.repeat(32);
 const r={key:'main',job:'one',channel,title:channel,ready:true};
 const snapshot={receivers:[r],channels:[{channelId:channel,channelName:'고다요',recordingId:r.job}]};
 const result=await recordingNames(snapshot,'chzzk',()=>assert.fail());
 assert.deepEqual(result.receivers[0],{...r,title:'고다요'});
 assert.equal(r.title,channel);
 const manual=await recordingNames({receivers:[r]},'chzzk',async id=>id===channel?'고다요':'');
 assert.equal(manual.receivers[0].title,'고다요');
 for(const provider of ['youtube','soop']){
   const other=await recordingNames({receivers:[{...r,channel:'live-id'}],channels:[{channelId:'station',jobId:'one',name:'공식 채널'}]},provider,()=>assert.fail());
   assert.equal(other.receivers[0].title,'공식 채널');
   assert.equal(other.receivers[0].channel,'live-id');
 }
});
test('start time is KST at capture, not the next morning at completion',()=>{
 const time=Date.UTC(2026,11,21,14,59,25);
 for(const value of [time,time/1000]){
   const row=videoCard({id:'item'},{channel:'테스트',startedAt:value,completedAt:time+300000,bytes:1.5*1024**3,duration:42.2});
   assert.equal(row.when,'2026-12-21 23:59');
   assert.equal(row.bytes,1610612736);
   assert.equal(row.duration,42);
   assert.match(row.info,/1\.5 GB/);
 }
 assert.match(videoCard({},{completedAt:time,bytes:3}).when,/^저장 /);
 assert.equal(photoCard({},'사진',time,1,'').when,'2026-12-21 23:59:25');
});
test('previews share one extraction, respect a changed or missing source and reject unregistered media',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'atsumi-thumbnail-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const file=path.join(root,'example.mp4');await writeFile(file,'a');
 let n=0;
 const preview=new VideoPreviews(async(f,s)=>{assert.equal(f,file);assert.equal(s,12);return ++n});
 const media={duration:3600,open:async()=>({file,size:1})};
 assert.deepEqual(await Promise.all([preview.get('a',media),preview.get('a',media)]),[1,1]);
 assert.equal(await preview.get('a',media),1);
 await assert.rejects(preview.get('b'));
 await writeFile(file,'ab');media.open=async()=>({file,size:2});
 assert.equal(await preview.get('a',media),2);
 media.open=async()=>{throw Error('missing')};
 await assert.rejects(preview.get('a',media));
});
test('old and dated screenshots show channel and date, tombstones stay hidden, labels never expose filenames',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'atsumi-screens-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const l=Object.assign(Object.create(Library.prototype),{root,data:root,media:new Map(),folders:new Map(),roots:{}});
 const t0=Date.UTC(2026,11,21,4,1,35);
 const uid='12345678-abcd-4abc-abcd-0123456789ab',channel='a'.repeat(32);
 const journal=path.join(root,'platform-media','screenshots');await mkdir(journal,{recursive:true});
 await writeFile(path.join(root,'chzzk-live-profile-'+channel+'.json'),JSON.stringify({channelId:channel,profile:{channelName:'고다요'}}));
 for(const [provider,name,caption] of [['chzzk','CHZZK','치지직'],['youtube','YouTube','YouTube'],['soop','SOOP','SOOP']]){
   const base=path.join(root,name,'Screenshots');await mkdir(base,{recursive:true});
   l.roots[caption+' 스크린샷']=base;
   const folder=l.folder(base,'','');
   for(const modern of [false,true]){
     const id=(provider==='chzzk'?uid.replaceAll('-',''):uid).replace('123',provider==='youtube'?'abc':'123').replace('456',modern?'456':'678');
     const fileName=modern?'2026-12-21_13-01-35-000_'+caption+'_고다요_'+id.replaceAll('-','').slice(0,10)+'.png':id+'.png';
     const item={id,provider,fileName,createdAt:t0+Number(modern),channelId:channel,bytes:4};
     const record=provider==='chzzk'?item:{item:{...item,channelName:'고다요'},downloadRoot:root};
     await writeFile(path.join(base,fileName),'test');
     await writeFile(path.join(provider==='chzzk'?base:journal,id+'.json'),JSON.stringify(record));
   }
   const rows=await l.directory(folder.id);
   assert.equal(rows.length,2);assert.ok(rows.every(r=>r.title==='고다요'&&r.when==='2026-12-21 13:01:35'));
   assert.ok(rows[0].date>rows[1].date);assert.doesNotMatch(JSON.stringify(rows),/\.png|Screenshots/);
   if(provider==='soop'){
     await writeFile(path.join(journal,uid+'.deleted'),'{}');
     assert.equal((await l.directory(folder.id)).length,1);
   }
 }
});
