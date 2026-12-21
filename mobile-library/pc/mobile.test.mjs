import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {randomBytes,randomUUID} from 'node:crypto';
import {Mobile} from './mobile.mjs';
import {DatabaseSync} from 'node:sqlite';

async function fixture(t,closeDb=()=>{}){
  const data=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-mobile-isolated-'));
  const mobile=new Mobile({data},data);
  t.after(async()=>{
    const child=mobile.worker.child,closed=child&&once(child,'close');mobile.close();if(closed)await closed;
    closeDb();
    await fs.rm(data,{recursive:true,force:true,maxRetries:2,retryDelay:100});
  });
  return {mobile,data};
}
test('album and individual page bookmarks persist separately; removing one keeps the other',async t=>{
  const {mobile}=await fixture(t);
  const snapshot={title:'Synthetic album',artist:'fixture',artists:['fixture'],pages:3,language:'korean'};
  const status=page=>mobile.action({op:'saved',gallery:101,page});
  const set=(page,enabled)=>mobile.action({op:'bookmark',gallery:101,page,enabled,snapshot});
  assert.equal((await status(1)).saved,false);
  assert.equal((await set(0,true)).saved,true);assert.equal((await set(2,true)).saved,true);
  assert.equal((await status(1)).saved,false);assert.equal((await status(2)).saved,true);
  await set(0,false);assert.equal((await status(0)).saved,false);assert.equal((await status(2)).saved,true);
  const r=await mobile.worker.call('bookmarks',{request:{action:'list',kind:'pages',collectionId:null,search:'fixture',offset:0,limit:24}});
  assert.equal(r.total,1);assert.equal(r.items[0].page,2);
});
test('one selected synthetic X post is stored as a desktop archive; a mismatched status is rejected',async t=>{
  const {mobile,data}=await fixture(t);const url='https://x.com/demo/status/123';
  const document={version:1,sourceUrl:url,owner:'demo',coverage:'loaded_dom_only',capturedAt:new Date().toISOString(),limitReached:false,records:[{id:'123',url,author:'Fixture',body:'Temporary local test',timestamp:'',counts:'',context:'',quotes:[],media:[],truncated:false}]};
  const request={op:'xsave',post:'123',url,document,observed:[]};const r=await mobile.action(request);assert.equal(r.saved,true);assert.equal(r.issues,0);
  const dir=path.join(data,'x-archives');const ids=(await fs.readdir(dir)).filter(x=>/^[a-f0-9-]{36}$/.test(x));assert.equal(ids.length,1);
  const record=JSON.parse(await fs.readFile(path.join(dir,ids[0],'archive.json'),'utf8'));assert.equal(record.document.records[0].id,'123');assert.equal(record.intent,'archive');
  await assert.rejects(mobile.action({...request,post:'999'}));
});
test('PC operations go only to the authenticated desktop route and preserve target and operation',async t=>{
  const {data,mobile}=await fixture(t),token=randomBytes(32).toString('hex'),seen=[];
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    assert.equal(req.headers.authorization,'Bearer '+token);assert.equal(req.url,'/mobile-library');assert.equal(req.method,'POST');
    const obj=JSON.parse(body);seen.push(obj);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(obj.op==='download'?{queued:true}:obj.op==='platformSave'?{saved:true}:{accepted:true}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  await fs.mkdir(path.join(data,'diagnostics'));
  await fs.writeFile(path.join(data,'diagnostics','control-endpoint.json'),JSON.stringify({url:'http://127.0.0.1:'+server.address().port,token}));
  const requests=[{op:'refresh',mode:'incremental'},{op:'refresh',mode:'full'},{op:'download',gallery:101,requestId:randomUUID()},{op:'favorite',key:{namespace:'artist',value:'fixture'},enabled:true}];
  for(const platform of ['chzzk','youtube','soop'])for(const enabled of [true,false])requests.push({op:'record',platform,channel:'fixture',key:'receiver',job:enabled?null:'fixture-job',enabled,confirmed:true});
  for(const platform of ['danbooru','pixiv','pinterest'])requests.push({op:'platformSave',platform,id:'101'});
  for(const platform of ['pixiv','pinterest']){
    requests.push({op:'siteStars',platform,operation:'list',offset:0},{op:'siteStars',platform,operation:'state',id:'10001'},
      {op:'siteStars',platform,operation:'set',id:'10001',enabled:true},{op:'siteStars',platform,operation:'set',id:'10001',enabled:false});
  }
  for(const request of requests){
    const receipt=await mobile.action(request);
    if(request.op==='download'||request.op==='platformSave'){assert.equal(receipt.state,'waiting');await mobile.inbox.drain();}
  }
  assert.deepEqual(seen,requests);await assert.rejects(mobile.action({op:'shutdown'}));
});

test('paired site reads are typed, use the local desktop and project only card data',async t=>{
  const {data,mobile}=await fixture(t),seen=[],token=randomBytes(32).toString('hex');
  const server=http.createServer(async(req,res)=>{
    let body='';for await(const chunk of req)body+=chunk;
    assert.equal(req.headers.authorization,'Bearer '+token);assert.equal(req.url,'/mobile-library');
    const obj=JSON.parse(body);seen.push(obj);
    if(obj.request.query==='fail'){res.writeHead(500);res.end(JSON.stringify({error:'private diagnostic'}));return;}
    res.end(JSON.stringify({status:'signedIn',generation:5,more:true,cursor:'opaque-2',profile:'private',items:[
      {id:'11',title:'test',artist:'A',pages:2,video:false,url:'private',headers:{Cookie:'private'}},
      {id:'https://invalid.invalid',pages:2}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');t.after(()=>server.close());
  await fs.mkdir(path.join(data,'diagnostics'));
  await fs.writeFile(path.join(data,'diagnostics','control-endpoint.json'),JSON.stringify({url:'http://127.0.0.1:'+server.address().port,token}));
  const read=request=>mobile.action({op:'siteBrowse',request});
  for(const platform of ['pixiv','pinterest','x']){
    const request={platform,feed:platform==='x'?'xmarks':'web',page:1};
    const result=await read(request);
    assert.deepEqual(seen.at(-1),{op:'siteBrowse',request:{...request,query:'',cursor:null}});
    assert.deepEqual(result,{status:'signedIn',generation:5,more:true,cursor:'opaque-2',items:[{id:'11',title:'test',artist:'A',pages:2,video:false}]});
    for(const extra of [{url:'https://invalid.invalid'},{cursor:'old'},{feed:'login'},{page:101},{platform:'other'},{feed:'work',query:'1-2'}]){
      await assert.rejects(read({...request,...extra}));
    }
  }
  assert.equal(seen.length,3);
  await assert.rejects(read({platform:'pixiv',feed:'web',page:1,query:'fail'}),e=>!e.message.includes('private'));
});

test('detail uses the ordered related galleries with desktop processing states, not an artist search',async t=>{
  const {db,mobile,get}=await listFixture(t);
  db.exec(`ALTER TABLE download_entries ADD COLUMN state;
    ALTER TABLE download_entries ADD COLUMN updated_at;
    CREATE TABLE duplicate_candidates(parent_gallery_id,candidate_gallery_id,resolved,artifact_stale);
    INSERT INTO duplicate_candidates VALUES(33,22,0,0),(33,18,1,0),(18,33,0,1);
    INSERT INTO duplicate_hidden_galleries VALUES(22),(18);
    INSERT INTO exploration_restored_galleries VALUES(18);
    INSERT INTO auto_find_exclusions VALUES(44);
    INSERT INTO download_entries VALUES(33,'completed',1);`);
  const calls=[];
  mobile.worker.call=async(op,{gallery})=>{
    calls.push([op,gallery]);return [33,11,22,44,18,22].map(id=>({id,title:'Related',artist:'A',group:'Group',pages:12,tags:['sky'],language:'english'}));
  };
  const {items}=await get('related/11');
  assert.deepEqual(calls,[['related',11]]);
  assert.deepEqual(items.map(i=>i.galleryId),[33,22,44,18]);
  assert.equal(items[0].cover,'/mobile/cover/33');
  assert.deepEqual(items.map(i=>i.processing.exclusion),[null,'duplicate','excluded',null]);
  assert.deepEqual(items.map(i=>i.processing.duplicates),[1,1,0,0]);
  assert.equal(items[0].processing.state,'completed');
  await get('preview/11',404);await get('preview/11/0',404);
  await get('related/0',404);
});

test('page previews resolve their actual source page and release the spool',async t=>{
  const {data,mobile}=await fixture(t);
  const file=path.join(data,'preview');
  await fs.writeFile(file,'test-bytes');
  let released=false,requested;
  mobile.worker.image=async(...args)=>{requested=args;return {file,mime:'image/webp',dispose:async()=>{released=true;}}};
  const received=[];
  const {Writable}=await import('node:stream');
  const res=new Writable({write(chunk,_,cb){received.push(chunk);cb();}});
  res.writeHead=(status,headers)=>{assert.equal(status,200);assert.equal(headers['Content-Type'],'image/webp');};
  await mobile.handle({method:'GET'},res,new URL('https://localhost/mobile/preview/101/11'),()=>assert.fail());
  assert.deepEqual(requested,['preview',101,11]);assert.equal(Buffer.concat(received).toString(),'test-bytes');
  assert.ok(released);
});

async function listFixture(t){
  let db;
  const {mobile,data}=await fixture(t,()=>{mobile.lib.db?.close();db?.close();});
  // This minimal read model is separate from the worker's optional full desktop database.
  const file=path.join(data,'fixture.sqlite3');db=new DatabaseSync(file);
  db.exec(`CREATE TABLE settings(search_include_tags_json,search_exclude_tags_json);
    INSERT INTO settings VALUES('[]','[]');
    CREATE TABLE favorites(namespace,value);
    CREATE TABLE auto_find_runs(run_id,state,total_favorites,completed_favorites,candidates_found,started_at);
    INSERT INTO auto_find_runs VALUES('latest','completed',1,1,80,'now');
    CREATE TABLE auto_find_candidates(run_id,gallery_id,title,artist,artists_json,group_name,pages,language,tags_json,series_json,characters_json,published_rank,favorite_namespace,favorite_value);
    CREATE TABLE auto_find_candidate_matches(run_id,gallery_id,namespace,value);
    INSERT INTO favorites VALUES ('artist','Sky');
    CREATE TABLE auto_find_exclusions(gallery_id);
    CREATE TABLE download_entries(gallery_id);
    CREATE TABLE duplicate_hidden_galleries(gallery_id);
    CREATE TABLE exploration_restored_galleries(gallery_id);`);
  mobile.lib.db=new DatabaseSync(file,{readOnly:true});
  async function get(route,status=200){
    let response;
    await mobile.handle({method:'GET'},{},new URL('https://localhost/mobile/'+route),(_,s,x)=>{response={s,x};});
    assert.equal(response.s,status);
    return response.x;
  }
  return {mobile,db,get};
}
test('online languages remain independent and zero languages do not silently search Korean',async t=>{
  const {mobile,get}=await listFixture(t);
  const calls=[];
  mobile.worker.call=async(op,{request})=>{
    calls.push([op,request.languages]);return {queryId:'key',firstPage:{page:1,totalPages:1,items:[{id:2,language:'english'}]}};
  };
  await get('search?lang=korean&lang=english&lang=korean');
  await get('search?lang=japanese');
  await get('search');
  assert.deepEqual((await get('search?lang=')).items,[]);
  await get('search?lang=invalid',503);
  assert.deepEqual(calls,[['search',['korean','english']],['search',['japanese']],['search',['korean']]]);
});
test('Auto Find filters before pagination, returns all creators and keeps exclusion policy',async t=>{
  const {db,get}=await listFixture(t);
  const insert=db.prepare(`INSERT INTO auto_find_candidates VALUES ('latest',?,'A','Sky','["Sky","Clara"]','Studio',3,?,'["forest","sky"]','["Trip"]','["Sun"]',?,'artist','Sky')`);
  for(let id=1;id<=80;id++)insert.run(id,id>50?'english':id%2?'korean':'japanese',id);
  db.exec('INSERT INTO auto_find_exclusions VALUES(49); INSERT INTO download_entries VALUES(48); INSERT INTO duplicate_hidden_galleries VALUES(47),(46); INSERT INTO exploration_restored_galleries VALUES(46);');
  const first=await get('candidates?lang=korean&lang=japanese'),second=await get('candidates?lang=korean&lang=japanese&offset='+first.next);
  assert.equal(first.more,true);assert.equal(first.items.length,24);assert.equal(second.items.length,23);assert.equal(second.more,false);
  const rows=first.items.concat(second.items);
  assert.deepEqual(rows.map(it=>it.galleryId),[50,...Array.from({length:46},(_,i)=>46-i)]);
  assert.deepEqual(rows[0].tags,['forest','sky']);assert.deepEqual(rows[0].artists,['Sky','Clara']);assert.equal(rows[0].group,'Studio');
  assert.deepEqual(rows[0].series,['Trip']);assert.deepEqual(rows[0].characters,['Sun']);
  assert.equal((await get('candidates')).items.every(it=>it.language==='korean'),true);
  assert.equal((await get('candidates?lang=')).items.length,0);
  await get('candidates?lang=invalid',503);
});
test('changing global rules and follows rebuilds the same Auto Find run before pagination',async t=>{
  const {db,get}=await listFixture(t);
  const add=db.prepare("INSERT INTO auto_find_candidates VALUES ('latest',?,'X','A',?,'B',1,'korean',?,'[\"Series Name\"]','[\"Cloud\"]',?,'artist','Sky')");
  for(let i=1;i<=62;i++)add.run(i,'["A","Second Artist"]','["female:sky","full color"]',i);
  db.exec("INSERT INTO favorites VALUES ('artist','second_artist')");
  const rules=db.prepare("UPDATE settings SET search_include_tags_json=?,search_exclude_tags_json=?");
  rules.run('[]','["tag:FULL_color"]');
  const first=await get('candidates');
  assert.deepEqual(first.items,[]);assert.equal(first.more,false);
  rules.run('["artist:second_artist","series:series_name","character:cloud","group:b","language:korean"]','["sky","male:sky"]');
  const next=await get('run');assert.notEqual(next.revision,first.revision);
  const result=await get('candidates?offset=24&rev='+first.revision);
  assert.equal(result.changed,true);assert.equal(result.items[0].id,62);assert.equal(result.next,24);
  rules.run('["tag:absent"]','[]');assert.equal((await get('candidates')).items.length,0);
  rules.run('[]','[]');db.exec("DELETE FROM favorites WHERE value='second_artist'");
  assert.deepEqual((await get('candidates')).items,[]); // complete participant list wins
  db.exec("INSERT INTO favorites VALUES ('group','alias');INSERT INTO auto_find_candidate_matches VALUES('latest',62,'group','Alias')");
  add.run(65,'[]','[]',65);
  assert.deepEqual((await get('candidates')).items.map(v=>v.id),[65,62]);
});
test('a second PC session updates the mark index, keeping pages, albums and namespaces separate',async t=>{
  const {db,get,mobile}=await listFixture(t);
  db.exec("INSERT INTO favorites VALUES ('group','Sky'),('tag','Sky'),('series','Other')");
  db.exec("ALTER TABLE download_entries ADD COLUMN state; INSERT INTO download_entries VALUES(118,'failed'),(119,'completed'),(120,'completed')");
  const a=await get('marks?ids=118,119');assert.deepEqual(a.downloaded,[119]);assert.equal(a.keys.length,3);assert.deepEqual(a.albums,[]);
  const snapshot={title:'Test',artist:'Sky',artists:['Sky'],pages:4,language:'korean'};
  const write=async(page,enabled)=>mobile.action({op:'bookmark',gallery:118,page,enabled,snapshot});
  await write(1,true);
  const b=await get('marks?ids=118&page=1&rev='+a.revision);
  assert.equal(b.keys,undefined);assert.deepEqual(b.albums,[]);assert.ok(b.pageSaved);
  await write(0,true);db.exec("DELETE FROM favorites WHERE namespace='tag';");
  const c=await get('marks?ids=118,119&rev='+a.revision);
  assert.notEqual(c.revision,a.revision);assert.equal(c.keys.length,2);assert.deepEqual(c.albums,[118]);
  await write(0,false);
  const d=await get('marks?ids=118&page=1');assert.deepEqual(d.albums,[]);assert.ok(d.pageSaved);
  for(const query of ['ids=0','ids=x','ids=1,2&page=1','ids='+Array(97).fill(1).join(',')])await get('marks?'+query,503);
});
