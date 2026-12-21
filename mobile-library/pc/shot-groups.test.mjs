import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {Library} from './library.mjs';
import {shotGroups} from './shot-groups.mjs';

test('Korean day boundary, distinct broadcasts and unchanged YouTube display name',()=>{
  const first=Date.UTC(2026,10,20,14,59);
  const photos=[0,1,2].map(i=>({channelId:'test',channelName:'채널',createdAt:first+i*60000}));
  assert.deepEqual(shotGroups(photos,'episode').map(g=>g.items.length),[2,1]);
  const exact=photos.map((p,i)=>({...p,broadcastKey:i===2?'b':'a'}));
  const groups=shotGroups(exact,'episode');
  assert.deepEqual(groups.map(g=>g.items.length),[1,2]);
  assert.ok(groups[1].title.includes('2026-11-20'));
  const yt=['YQbA7WyeLMg','JK32_klmv-0'].map(id=>({channelName:'채널',createdAt:first,reference:{provider:'youtube',externalId:id}}));
  assert.equal(shotGroups(yt,'channel').length,1);
  assert.equal(shotGroups(yt,'episode').length,2);
  assert.deepEqual(shotGroups(yt,'episode').map(g=>g.detail.slice(0,3)).sort(),['1회차','2회차']);
});

for(const [p,name] of [['chzzk','치지직'],['youtube','YouTube'],['soop','SOOP']]){
  test(p+' groups before pagination, isolates deletes and reports partial results',async t=>{
    const root=await mkdtemp(path.join(tmpdir(),'atsumi-shot-qa-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const base=path.join(root,'shots'),journal=p==='chzzk'?base:path.join(root,'platform-media','screenshots');
    const label=name+' 스크린샷';
    const lib=Object.assign(Object.create(Library.prototype),{root,data:root,media:new Map(),folders:new Map(),providers:new Map(),roots:{[label]:base}});
    await mkdir(base);await mkdir(journal,{recursive:true});
    const folder=lib.folder(base,'',label);
    for(let i=0;i<32;i++){
      const id=String(i).padStart(8,'0')+(p==='chzzk'?'f'.repeat(24):'-1234-4567-8123-123456789abc');
      const item={id,provider:p,channelId:'b'.repeat(32),fileName:id+'.png',channelName:'테스트',createdAt:1780000000000+i,bytes:3};
      await writeFile(path.join(base,item.fileName),'abc');
      await writeFile(path.join(journal,id+'.json'),JSON.stringify(p==='chzzk'?item:{item,downloadRoot:root}));
    }
    const groups=await lib.list(folder.id,'',0,'channel');
    assert.equal(groups.items.length,1);assert.match(groups.items[0].info,/32장/);
    const list=await lib.list(folder.id,'',0,'channel',groups.items[0].id);
    assert.ok(list.more);assert.equal(list.items.length,30);
    assert.equal((await lib.list(folder.id,'',30,'channel',groups.items[0].id)).items.length,2);
    const ids=list.items.slice(0,2).map(row=>row.id);
    const request={confirmed:true,platform:p,ids};
    for(const patch of [{confirmed:false},{platform:'x'}, {ids:[ids[0],ids[0]]},{ids:['../x']},{ids:[groups.items[0].id]}]){
      let sent=false;
      await assert.rejects(lib.removeShots({...request,...patch},()=>{sent=true;}));assert.equal(sent,false);
    }
    const reply=await lib.removeShots(request,async a=>{
      assert.equal(a.platform,p);assert.equal(a.ids.length,2);assert.equal(a.op,'deleteScreenshots');
      assert.equal(a.ids[0].length,p==='chzzk'?32:36);
      return {deleted:a.ids.slice(0,1)};
    });
    assert.deepEqual(reply,{deleted:[ids[0]],failed:1});
    assert.equal(lib.providers.has(folder.id),false);
    await assert.rejects(lib.shotFile(p,ids[0]));
    assert.equal((await lib.shotFile(p,ids[1])).size,3);
    await writeFile((await lib.file(ids[1])).file,'changed');
    await assert.rejects(lib.shotFile(p,ids[1]));
  });
}
