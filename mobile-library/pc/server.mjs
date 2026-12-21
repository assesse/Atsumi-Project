import https from 'node:https';
import fs from 'node:fs/promises';
import {Pairing} from './pairing.mjs';
import {createListener,onLan} from './lan.mjs';
import net from 'node:net';
import path from 'node:path';
import {randomBytes,createHash,timingSafeEqual,X509Certificate} from 'node:crypto';
import {pipeline} from 'node:stream/promises';

import {Mobile} from './mobile.mjs';
import {AndroidUpdates} from './android-updates.mjs';
const updates=new AndroidUpdates();
import {Library,mime} from './library.mjs';

const [requested,state,rawPort='47631']=process.argv.slice(2),port=Number(rawPort);
const cert=await fs.readFile(path.join(state,'pc.crt')),key=await fs.readFile(path.join(state,'pc.key'));
const pin=new X509Certificate(cert).fingerprint256.replaceAll(':','').toLowerCase();
const hash=value=>createHash('sha256').update(value).digest();
const controlFile=path.join(state,'running.json');
const controlKey=randomBytes(24).toString('hex');
const pipe='\\\\.\\pipe\\atsumi-library-'+hash(path.resolve(state).toLowerCase()).toString('hex').slice(0,32);
const control=net.createServer();
await new Promise((ok,fail)=>{control.once('error',fail);control.listen(pipe,ok);});
const pairing=await new Pairing(state,pin).open();
const lib=new Library(process.env.ATSUMI_MOBILE_QA_DATA||path.join(process.env.APPDATA,'local.atsumi.next'));
const mobile=new Mobile(lib,state);
function reply(res,status,data){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
function range(header,size){
  if(!header)return {start:0,end:size-1,partial:false};
  const r=/^bytes=(\d*)-(\d*)$/.exec(header);
  if(!r||(!r[1]&&!r[2])||!size)return null;
  const start=r[1]?Number(r[1]):Math.max(0,size-Number(r[2]));
  const end=r[1]&&r[2]?Math.min(Number(r[2]),size-1):size-1;
  return Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&start<=end&&start<size?{start,end,partial:true}:null;
}
const server=https.createServer({cert,key,minVersion:'TLSv1.2'},async(req,res)=>{
  try{
    const remote=req.socket.remoteAddress;
    if(!onLan(listener.lan,remote))return reply(res,403,{error:'같은 LAN에서 연결하세요.'});
    const url=new URL(req.url,'https://localhost');
    const token=(req.headers.authorization||'').replace(/^Bearer /,'');
    if(req.method==='POST'&&['/pair','/link/request','/link/claim'].includes(url.pathname)){
      let name;
      try{name=decodeURIComponent(req.headers['x-atsumi-device']||'Android');}catch{return reply(res,400,{});}
      const [status,body]=await pairing.request(url.pathname,token,name);
      return reply(res,status,body);
    }
    if(!pairing.allows(token))return reply(res,401,{error:'PC 연결이 필요합니다.'});
    if(url.pathname==='/app-update'||url.pathname.startsWith('/app-update/'))return await updates.handle(req,res,url,reply);
    if(req.method==='GET'&&url.pathname==='/link/health')return reply(res,200,{ok:true});
    if(url.pathname.startsWith('/mobile/'))return await mobile.handle(req,res,url,reply);
    if(!['GET','HEAD'].includes(req.method))return reply(res,405,{});
    const thumb=/^\/thumbnail\/([a-f0-9]{64})$/.exec(url.pathname);
    if(thumb){
      const jpeg=await lib.thumbnail(thumb[1]);
      res.writeHead(200,{'Content-Type':'image/jpeg','Cache-Control':'private, no-store',
        'Content-Length':jpeg.length,'X-Content-Type-Options':'nosniff'});
      res.end(req.method==='HEAD'?undefined:jpeg);return;
    }
    if(url.pathname==='/list'){
      const source=url.searchParams.get('source')||'hitomi',offset=Number(url.searchParams.get('offset')||0),q=(url.searchParams.get('q')||'').slice(0,200);
      if(!Number.isSafeInteger(offset)||offset<0||offset>1000000||!(/^(hitomi|chzzk|other|YouTube|SOOP|X|XPosts|[a-f0-9]{64})$/.test(source)))return reply(res,400,{});
      return reply(res,200,await lib.list(source,q,offset));
    }
    const album=/^\/album\/(entry-[a-zA-Z0-9-]{1,80})$/.exec(url.pathname);
    if(album){
      const result=url.searchParams.get('info')==='1'?lib.albumDetail(album[1]):{pages:lib.album(album[1])};
      return reply(res,result.pages.length?200:404,result);
    }
    const page=/^\/page\/(entry-[a-zA-Z0-9-]{1,80})\/([1-9]\d{0,6})$/.exec(url.pathname),media=/^\/media\/([a-f0-9]{64})$/.exec(url.pathname);
    const hls=/^\/hls\/([a-f0-9]{64})\/(asset-[a-f0-9-]{36}\.(?:m3u8|m4s|mp4|ts|aac))$/.exec(url.pathname);
    if(!page&&!media&&!hls)return reply(res,404,{});
    const item=page?await lib.page(page[1],Number(page[2])):hls?await lib.hls(hls[1],hls[2]):await lib.file(media[1]);
    const handle=await fs.open(item.file,'r');
    try{
      const stat=await handle.stat();if(!stat.isFile()||stat.size!==item.size)return reply(res,409,{});
      const slice=range(req.headers.range,stat.size);
      if(!slice){res.writeHead(416,{'Content-Range':'bytes */'+stat.size});res.end();return;}
      const headers={'Content-Type':mime(item.file)||({'.m3u8':'application/vnd.apple.mpegurl','.m4s':'video/iso.segment','.ts':'video/mp2t','.aac':'audio/aac'}[path.extname(item.file)]),'Accept-Ranges':'bytes','Content-Length':slice.end-slice.start+1,'Cache-Control':'private, no-store'};
      if(slice.partial)headers['Content-Range']='bytes '+slice.start+'-'+slice.end+'/'+stat.size;
      res.writeHead(slice.partial?206:200,headers);
      if(req.method==='HEAD'||!stat.size)res.end();
      else await pipeline(handle.createReadStream({start:slice.start,end:slice.end,autoClose:false}),res);
    }finally{await handle.close();}
  }catch(e){
    if(res.headersSent){res.destroy();return;}
    const transient=/database is locked/i.test(e.message);
    reply(res,transient?503:404,{error:transient?'PC가 사용 중입니다. 다시 시도해 주세요.':'파일을 열 수 없습니다.'});
  }
});
server.headersTimeout=10000;server.requestTimeout=20000;
const listener=createListener(server,{requested,port,reset:()=>pairing.invalidate()});
const refresh=()=>listener.refresh().catch(()=>console.error('PC 네트워크를 확인하고 있습니다.'));
await refresh();
const watch=setInterval(refresh,4000);
mobile.inbox.start();

async function command(action,id){
  const net=listener.status();
  let details={};
  switch(action){
    case 'status':case 'info':case 'stop':break;
    case 'revoke':await pairing.revoke(id);break;
    case 'allow':case 'deny':pairing.decide(id,action==='allow');break;
    case 'cancel':pairing.cancel();break;
    case 'accept':
      if(!net.address)throw Error('network');
      pairing.start();break;
    case 'invite':case 'qr':
      if(!net.address)throw Error('network');
      details=await pairing.invite(net.address,net.port,action==='invite');break;
    default:throw Error('action');
  }
  return {running:true,...net,...pairing.status(),...details};
}
async function shutdown(){
  clearInterval(watch);
  await fs.unlink(controlFile).catch(()=>{});
  await listener.close();control.close();mobile.close();lib.close();
}
control.on('connection',sock=>{
  sock.setTimeout(3000,()=>sock.destroy());sock.on('error',()=>{});
  let msg='';
  sock.on('data',async data=>{
    msg+=data.toString();if(msg.length>256){sock.destroy();return;}
    if(!msg.endsWith('\n'))return;
    sock.removeAllListeners('data');
    const [key,action,id]=msg.trim().split(' ');
    if(!timingSafeEqual(hash(key),hash(controlKey))){sock.destroy();return;}
    try{
      const info=await command(action,id);
      sock.end(['invite','status','stop'].includes(action)?'ok\n':JSON.stringify(info)+'\n');
      if(action==='stop')await shutdown();
    }catch{sock.end('error\n');}
  });
});
await fs.writeFile(controlFile,JSON.stringify({pipe,key:controlKey}),{mode:0o600});
console.log('Atsumi 모바일 보관함 · 설정에서 연결을 관리하세요.');
