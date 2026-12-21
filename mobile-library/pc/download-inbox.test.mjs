import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {DownloadInbox,deliveryError} from './download-inbox.mjs';

test('a receipt survives a host restart, wakes once and submits exactly the original Hitomi ID',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-inbox-'));
 let desktopUp=false,time=100000,wakes=0,calls=0,accepted=[];
 const options={now:()=>time,wake:async()=>{wakes++;}};
 const forward=async a=>{calls++;if(!desktopUp)throw deliveryError('starting','offline');accepted.push(a);return {queued:true};};
 let inbox=new DownloadInbox(dir,forward,options);
 const id=randomUUID(),other=randomUUID(),make=requestId=>({op:'download',gallery:101,requestId,title:'Synthetic'});
 const one=inbox.accept(make(id));assert.equal(one.state,'waiting');assert.equal(calls,0);
 assert.equal(inbox.accept(make(other)).requestId,id);await inbox.drain();assert.equal(wakes,1);
 inbox.close();inbox=new DownloadInbox(dir,forward,options);t.after(async()=>{inbox.close();await fs.rm(dir,{recursive:true,force:true});});
 assert.equal(inbox.list().items.length,1);desktopUp=true;time+=50000;await inbox.drain();
 assert.equal(inbox.accept(make(other)).state,'queued');assert.deepEqual(accepted,[{op:'download',gallery:101,requestId:id}]);
});
test('a lost reply is retried with the same desktop key and a rejected item cannot block other work',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-inbox-'));
 let clock=1000;const seen=new Set();let counter=0;
 const inbox=new DownloadInbox(dir,async a=>{
   if(a.op==='platformSave')throw deliveryError('작품 번호 오류','rejected');
   seen.add(a.requestId);if(++counter===1)throw deliveryError('연결 대기','offline');
   return {queued:true};
 },{now:()=>clock,wake:async()=>{}});t.after(async()=>{inbox.close();await fs.rm(dir,{recursive:true,force:true});});
 inbox.accept({op:'download',gallery:51,requestId:randomUUID()});await inbox.drain();clock+=10000;await inbox.drain();
 assert.equal(seen.size,1);assert.equal(counter,2);assert.equal(inbox.list().items[0].state,'queued');
 inbox.accept({op:'platformSave',platform:'pixiv',id:'123'});await inbox.drain();assert.equal(inbox.list().items[0].state,'failed');
 assert.throws(()=>inbox.accept({op:'download',gallery:-1,requestId:randomUUID()}));
});
test('an older running desktop keeps a pending request for later without launching another process',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-inbox-'));
 let supported=false,now=1000,wakes=0;
 const q=new DownloadInbox(dir,async()=>{if(!supported)throw deliveryError('지원 버전 대기','incompatible');return {saved:true};},{now:()=>now,wake:async()=>{wakes++}});t.after(async()=>{q.close();await fs.rm(dir,{recursive:true,force:true});});
 q.accept({op:'platformSave',platform:'pinterest',id:'123456'});
 await q.drain();assert.equal(q.list().items[0].state,'waiting');assert.equal(wakes,0);
 supported=true;now+=60000;await q.drain();assert.equal(q.list().items[0].state,'saved');
});
