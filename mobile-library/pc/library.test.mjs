import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Library,safeFile} from './library.mjs';

test('only owned pages and manifest-declared archive media reach the phone',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-phone-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const db=new DatabaseSync(path.join(root,'atsumi-next.sqlite3'));
  db.exec("CREATE TABLE settings(download_root TEXT);CREATE TABLE galleries(gallery_id INTEGER,title TEXT,primary_artist TEXT);CREATE TABLE download_artifacts(entry_id TEXT,gallery_id INTEGER,root_snapshot TEXT,relative_directory TEXT,state TEXT,completed_at INTEGER);CREATE TABLE download_pages(entry_id TEXT,source_page_number INTEGER,relative_path TEXT,byte_length INTEGER,state TEXT,excluded INTEGER);CREATE TABLE duplicate_hidden_galleries(gallery_id INTEGER);CREATE TABLE excluded_artifact_relocations(entry_id TEXT,state TEXT)");
  db.exec("ALTER TABLE galleries ADD COLUMN primary_group TEXT;ALTER TABLE galleries ADD COLUMN language TEXT;ALTER TABLE galleries ADD COLUMN source_page_count INTEGER;CREATE TABLE gallery_summary_cache(gallery_id INTEGER,summary_json TEXT);CREATE TABLE owned_gallery_artists(gallery_id INTEGER,artist TEXT)");
  db.prepare('INSERT INTO settings VALUES(?)').run(root);
  for(let i=1;i<=3;i++){
    db.prepare("INSERT INTO galleries VALUES(?,?,?,'atelier','korean',2)").run(i,'album '+i,'artist');
    db.prepare('INSERT INTO download_artifacts VALUES(?,?,?,?,?,?)').run('entry-'+i,i,root,'album','complete',i);
    db.prepare('INSERT INTO download_pages VALUES(?,?,?,?,?,?)').run('entry-'+i,1,'album/page.webp',4,'present',0);
  }
  db.exec("INSERT INTO duplicate_hidden_galleries VALUES(2);INSERT INTO excluded_artifact_relocations VALUES('entry-3','pending_exclude');INSERT INTO download_pages VALUES('entry-1',2,'album/excluded.webp',4,'present',1)");
  db.prepare("INSERT INTO gallery_summary_cache VALUES(1,?)").run(JSON.stringify({id:1,tags:['test',null],series:['summer'],privateField:'not for a client'}));
  db.exec("INSERT INTO owned_gallery_artists VALUES(1,'artist'),(1,'other')");
  db.close();
  const album=path.join(root,'album');await fs.mkdir(album);await fs.writeFile(path.join(album,'page.webp'),'page');
  const archive='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',prefix='asset-'+archive,master=prefix+'.m3u8',segment=prefix+'.mp4',img=prefix+'.jpg';
  const dir=path.join(root,'x-archives',archive);await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,'archive.json'),JSON.stringify({id:archive,assets:[{kind:'video_hls',name:master,bytes:7},{kind:'video_segment',name:segment,bytes:4},{kind:'image',name:img,bytes:3}]}));
  await fs.writeFile(path.join(dir,master),'#EXTM3U');await fs.writeFile(path.join(dir,segment),'data');
  const library=new Library(root);
  try{
    assert.deepEqual(library.albumsPage('',0).items.map(x=>x.id),['entry-1']);
    assert.deepEqual(library.album('entry-1').map(x=>x.n),[1]);assert.equal((await library.page('entry-1',1)).size,4);
    assert.deepEqual(library.albumDetail('entry-1'),{pages:[{n:1,url:'/page/entry-1/1'}],
      info:{language:'korean',group:'atelier',pages:2,tags:['test'],series:['summer'],artists:['artist','other']}});
    for(const id of ['entry-2','entry-3','entry-4'])assert.deepEqual(library.albumDetail(id),{pages:[]});
    await assert.rejects(library.page('entry-1',2));await assert.rejects(library.page('entry-2',1));
    await assert.rejects(safeFile(root,'../unrelated.txt'));
    const saved=await library.xMedia();assert.deepEqual(saved.map(x=>x.kind),['video','image']);
    const archiveKey=saved[0].url.split('/')[2];assert.equal((await library.hls(archiveKey,segment)).size,4);
    await assert.rejects(library.hls(archiveKey,'archive.json'));
  }finally{library.close();}
});
