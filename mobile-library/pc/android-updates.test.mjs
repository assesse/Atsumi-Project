import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {Writable} from 'node:stream';
import {AndroidUpdates} from './android-updates.mjs';

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-update-test-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const updates=new AndroidUpdates(root);
  const write=async(code,archived=false,extra={})=>{
    const versionName='0.4.'+code;
    const dir=archived?path.join(updates.saved,versionName):updates.build;
    await fs.mkdir(dir,{recursive:true});
    const metadata={applicationId:'local.atsumi.library',variantName:'debug',artifactType:{type:'APK'},
      elements:[{type:'SINGLE',outputFile:'app-debug.apk',versionCode:code,versionName,...extra}]};
    await fs.writeFile(path.join(dir,'output-metadata.json'),JSON.stringify(metadata));
    await fs.writeFile(path.join(dir,archived?'Atsumi-Library-'+versionName+'.apk':'app-debug.apk'),'build-'+code);
  };
  const read=async(suffix='',method='GET')=>{
    let result;
    const res=new Writable({write(part,enc,cb){result.body+=part.toString();cb();}});
    res.writeHead=(status,headers)=>{result={status,headers,body:''};};
    await updates.handle({method},res,new URL('https://localhost/app-update'+suffix),(_,status,body)=>{result={status,body};});
    return result;
  };
  return {write,read,updates};
}
test('paired update uses highest version and pins the specific bytes until installation',async t=>{
  const {write,read}=await fixture(t);
  assert.equal((await read()).body.update,null);
  await write(8,true);await write(7);
  const a=(await read()).body.update;
  assert.deepEqual(a,{versionCode:8,versionName:'0.4.8',size:7,sha256:createHash('sha256').update('build-8').digest('hex')});
  assert.equal((await read('/'+a.sha256)).body,'build-8');
  await write(9);
  assert.equal((await read()).body.update.versionCode,9);
  assert.equal((await read('/'+a.sha256)).status,409);
});
test('no caller-supplied path, unrelated output or POST is served',async t=>{
  const {write,read}=await fixture(t);
  await write(1,false,{outputFile:'../app-debug.apk'});
  assert.equal((await read()).body.update,null);
  await write(2,false,{versionCode:-1});
  assert.equal((await read()).body.update,null);
  await write(3);
  assert.equal((await read('/other.apk')).status,404);
  assert.equal((await read('','POST')).status,405);
  assert.equal((await read('/'+'0'.repeat(64))).status,409);
});

test('the pinned public APK is only fetched for an explicit matching GET and verified before sending',async t=>{
  const {updates,read}=await fixture(t);
  const valid=Buffer.from('apk');
  const digest=createHash('sha256').update(valid).digest('hex');
  updates.release={versionCode:16,versionName:'0.4.11',size:3,sha256:digest};
  let payload=Buffer.from('bad');
  const fetch=t.mock.method(globalThis,'fetch',async (uri,opts)=>{
    assert.match(uri,/^https:\/\/github\.com\/assesse\/Atsumi-Project\/releases\/download\/v[0-9.]+\/Atsumi-Library-[0-9.]+\.apk$/);
    assert.equal(opts.headers,undefined);return new Response(payload);
  });
  assert.equal((await read()).body.update.sha256,digest);
  assert.equal((await read('/'+'0'.repeat(64))).status,409);
  assert.equal(fetch.mock.callCount(),0);
  assert.equal((await read('/'+digest)).status,502);
  payload=Buffer.from('oversize');assert.equal((await read('/'+digest)).status,502);
  payload=valid;assert.equal((await read('/'+digest)).status,200);assert.equal(fetch.mock.callCount(),3);
});
