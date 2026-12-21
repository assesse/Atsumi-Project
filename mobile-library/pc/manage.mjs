import net from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
const action=process.argv[2];
if(!['status','invite','stop'].includes(action))process.exit(2);
try{
  const state=path.join(process.env.LOCALAPPDATA,'AtsumiMobileLibrary');
  const {pipe,key}=JSON.parse(await fs.readFile(path.join(state,'running.json'),'utf8'));
  if(!/^\\\\\.\\pipe\\atsumi-library-[0-9a-f]{32}$/.test(pipe)||!/^[a-f0-9]{48}$/.test(key))throw Error();
  await new Promise((resolve,reject)=>{
    const socket=net.connect(pipe,()=>socket.write(key+' '+action+'\n'));
    let result='';socket.setTimeout(3000,()=>socket.destroy(Error('timeout')));
    socket.on('error',reject);socket.on('data',chunk=>result+=chunk);
    socket.on('end',()=>result==='ok\n'?resolve():reject(Error('failed')));
  });
}catch{process.exitCode=1;}
