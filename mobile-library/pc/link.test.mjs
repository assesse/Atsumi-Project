import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomBytes} from 'node:crypto';
import http from 'node:http';
import {Pairing} from './pairing.mjs';
import {chooseLan,onLan,createListener} from './lan.mjs';

const secret=()=>randomBytes(32).toString('base64url');
const digest=s=>createHash('sha256').update(s).digest('hex');

async function setup(t,n=2){
  const state=await fs.mkdtemp(path.join(os.tmpdir(),'atsumi-test-'));
  t.after(()=>fs.rm(state,{recursive:true,force:true}));
  const old=Array.from({length:n},secret),pin=digest('fixture');
  const file=path.join(state,'devices.json');
  await fs.writeFile(file,JSON.stringify(old.map(digest)));
  let now=0;
  const make=()=>new Pairing(state,pin,()=>now).open();
  return {pc:await make(),old,pin,state,file,make,advance:n=>{now+=n;}};
}
test('existing phones keep working after restart, admission and selective removal',async t=>{
  const {pc,old,make,pin,file}=await setup(t,9);
  const before=await fs.readFile(file,'utf8');
  const token=secret();
  assert.equal((await pc.request('/link/request',token,'test'))[0],409);
  pc.start();
  assert.equal((await pc.request('/link/request',token,'test'))[0],202);
  const [req]=pc.status().pending;
  assert.equal(req.code,String(parseInt(digest(pin+':'+token).slice(0,8),16)%1000000).padStart(6,'0'));
  assert.equal((await pc.request('/link/claim',token))[0],202);
  assert.equal(before,await fs.readFile(file,'utf8'));
  pc.decide(req.id,true);
  pc.cancel();
  assert.ok(pc.status().confirming&&!pc.status().accepting);
  const claims=await Promise.all([pc.request('/link/claim',token),pc.request('/link/claim',token)]);
  assert.deepEqual(claims.map(v=>v[0]),[200,410]);
  assert.equal(pc.status().confirming,false);
  const issued=claims[0][1].access;
  const next=await make();
  assert.equal(next.status().devices.length,10);
  assert.ok(next.allows(issued)&&old.every(o=>next.allows(o)));
  assert.ok(!JSON.stringify(next.status()).includes(issued));
  assert.ok(!(await fs.readFile(file,'utf8')).includes(issued));
  await next.revoke(next.status().devices[0].id);
  const check=await make();
  assert.ok(!check.allows(old[0])&&check.allows(issued)&&old.slice(1).every(o=>check.allows(o)));
});
test('expired, rejected, cancelled or invalidated requests never issue credentials',async t=>{
  const {pc,advance}=await setup(t);
  for(const op of ['cancel','deny','expire','approvedTimeout','ipChange']){
    const token=secret();
    pc.start();
    await pc.request('/link/request',token,'test');
    const {id}=pc.status().pending[0];
    if(op==='cancel')pc.cancel();
    if(op==='deny')pc.decide(id,false);
    if(op==='expire')advance(120001);
    if(op==='approvedTimeout'){pc.decide(id,true);advance(60001);}
    if(op==='ipChange')pc.invalidate();
    assert.equal((await pc.request('/link/claim',token))[0],410);
    assert.ok(!pc.allows(token));
  }
  assert.equal(pc.status().devices.length,2);
});
test('QR is short-lived and single-use without writing a file, manual invite remains compatible',async t=>{
  const {pc,state,advance}=await setup(t);
  pc.start();
  const {qr}=await pc.invite('192.168.1.1',47631);
  assert.ok(qr.startsWith('data:image/png;base64,'));
  assert.deepEqual(await fs.readdir(state),['devices.json']);
  const expired=pc.invitation.invite;
  advance(120000);
  assert.equal((await pc.request('/pair',expired))[0],403);
  pc.start();
  await pc.invite('192.168.1.1',47631);
  const token=pc.invitation.invite;
  assert.equal((await pc.request('/pair',token))[0],200);
  assert.equal((await pc.request('/pair',token))[0],403);
  assert.ok(!pc.status().accepting&&!pc.status().qrUntil);
  await pc.invite('192.168.1.1',47631,true);
  const saved=JSON.parse(await fs.readFile(path.join(state,'Atsumi 연결.json'),'utf8'));
  assert.equal(saved.v,1);
  assert.equal((await pc.request('/pair',saved.invite))[0],200);
});
test('auto binding ignores public and virtual networks and rejects off-subnet callers',()=>{
  const entry=address=>[{address,netmask:'255.255.255.0',family:'IPv4',internal:false}];
  const networks={vpn:entry('10.2.1.10'),WAN:entry('203.0.113.8')};
  assert.equal(chooseLan('auto',networks),undefined);
  const lan=chooseLan('auto',{...networks,Ethernet:entry('192.168.1.1')});
  assert.ok(onLan(lan,'192.168.1.25'));
  for(const ip of ['192.168.2.25','127.0.0.1','::1','8.8.8.8'])assert.ok(!onLan(lan,ip));
});
test('listener starts without a network, retires old publication and rebinds after IP change',async t=>{
  const server=http.createServer((_,res)=>res.writeHead(204).end());
  let selected,clears=0;
  const ads=[];
  const link=createListener(server,{requested:'auto',port:0,reset:()=>clears++,pick:()=>selected,
    publish:lan=>{ads.push(lan.address);return {available:true,close:()=>ads.push('off')};}});
  t.after(()=>link.close());
  await link.refresh();
  assert.equal(link.status().address,null);
  for(const address of ['127.0.0.1','127.0.0.2']){
    selected={address,netmask:'255.0.0.0'};
    await Promise.all([link.refresh(),link.refresh()]);
    const s=link.status();
    assert.equal(s.address,address);
    assert.equal((await fetch('http://'+address+':'+s.port+'/',{signal:AbortSignal.timeout(4000)})).status,204);
  }
  selected=undefined;await link.refresh();
  assert.equal(server.listening,false);
  assert.equal(clears,2);
  assert.deepEqual(ads,['127.0.0.1','off','127.0.0.2','off']);
});
