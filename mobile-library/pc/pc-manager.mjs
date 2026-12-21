import {spawn,execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

const folder=fileURLToPath(new URL('.',import.meta.url));
const state=path.join(process.env.LOCALAPPDATA,'AtsumiMobileLibrary');
const off={running:false,devices:[],pending:[],accepting:false};
async function send(action,id=''){
  const {pipe,key}=JSON.parse(await fs.promises.readFile(path.join(state,'running.json'),'utf8'));
  if(!/^\\\\\.\\pipe\\atsumi-library-[0-9a-f]{32}$/.test(pipe)||!/^[a-f0-9]{48}$/.test(key))throw Error('state');
  return new Promise((resolve,reject)=>{
    const socket=net.connect(pipe,()=>socket.write(key+' '+action+(id?' '+id:'')+'\n'));
    let result='';socket.setTimeout(4000,()=>socket.destroy(Error('timeout')));
    socket.on('error',reject);socket.on('data',chunk=>{result+=chunk;if(result.length>256000)socket.destroy(Error('large'));});
    socket.on('end',()=>{
      if(result==='ok\n'&&action==='stop')return resolve(off);
      if(result==='error\n')return reject(Error('unsupported'));
      try{resolve(JSON.parse(result));}catch{reject(Error('unexpected'));}
    });
  });
}
async function info(){
  try{return await send('info');}
  catch(e){
    if(['ENOENT','ECONNREFUSED'].includes(e.code))return off;
    if(e.message==='unsupported'&&await legacyAlive())return {...off,running:true,legacy:true};
    throw e;
  }
}
async function legacyAlive(){
  try{execFileSync(process.execPath,[path.join(folder,'manage.mjs'),'status'],{windowsHide:true,timeout:5000});return true;}
  catch{return false;}
}
async function start(address='auto',port='47631'){
  const current=await info();
  if(current.running)return current;
  if(!fs.existsSync(path.join(state,'pc.crt'))||!fs.existsSync(path.join(state,'pc.key'))){
    execFileSync('pwsh.exe',['-NoLogo','-NoProfile','-NonInteractive','-File',path.join(folder,'start.ps1'),'-InitOnly'],
      {windowsHide:true,timeout:20000,stdio:'ignore'});
  }
  if((address!=='auto'&&!net.isIPv4(address))||!/^\d{1,5}$/.test(port))throw Error('address');
  const server=spawn(process.execPath,[path.join(folder,'server.mjs'),address,state,port],
    {cwd:folder,detached:true,stdio:'ignore',windowsHide:true});
  server.unref();
  for(let i=0;i<50;i++){
    await delay(120);
    const check=await info().catch(()=>null);
    if(check?.running)return check;
  }
  throw Error('start');
}
const [action,id,extra]=process.argv.slice(2);
try{
  if(!['info','start','stop','accept','qr','cancel','allow','deny','revoke'].includes(action))throw Error();
  if(['allow','deny','revoke'].includes(action)&&!/^[0-9a-f]{24}$/.test(id||''))throw Error();
  const result=action==='start'?await start(id,extra):action==='info'?await info():await send(action,id);
  process.stdout.write(JSON.stringify(result));
}catch{process.stderr.write('모바일 공유 상태와 연결 요청을 다시 확인해 주세요.');process.exitCode=1;}
