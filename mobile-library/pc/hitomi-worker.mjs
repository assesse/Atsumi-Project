import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const packaged=process.env.ATSUMI_BUNDLED_LIBRARY === "yes";
const program=fileURLToPath(new URL(packaged ? "../../atsumi.exe" : '../../src-tauri/target/debug/examples/mobile_hitomi.exe',import.meta.url));
export class HitomiWorker {
  constructor(data,state){this.data=data;this.state=state;this.pending=new Map();this.serial=0;}
  async start(){
    if(this.child)return;
    if(!this.starting)this.starting=this.launch().finally(()=>{this.starting=null;});
    return this.starting;
  }
  async launch(){
    await fs.access(program);
    const spool=await fs.mkdtemp(path.join(this.state,'images-'));
    const child=spawn(program,packaged ? ["--mobile-worker",this.data,spool] : [this.data,spool],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    this.child=child;this.spool=spool;
    const closed=()=>{
      if(this.child===child)this.child=null;
      for(const [id,p] of this.pending)if(p.child===child){this.pending.delete(id);clearTimeout(p.timer);p.reject(Error('Hitomi 연결을 다시 열어 주세요.'));}
      fs.rm(spool,{recursive:true,force:true}).catch(()=>{});
    };
    child.once('error',closed);child.once('close',closed);child.stdin.on('error',()=>{});
    createInterface({input:child.stdout}).on('line',line=>{
      let r;try{r=JSON.parse(line);}catch{return;}
      const p=this.pending.get(r.id);
      if(!p){if(/^[\da-f-]{36}$/.test(r.value?.name))fs.unlink(path.join(spool,r.value.name)).catch(()=>{});return;}
      this.pending.delete(r.id);clearTimeout(p.timer);
      if(r.error)p.reject(Error('Hitomi 요청을 완료하지 못했습니다. 잠시 후 다시 시도해 주세요.'));
      else p.resolve(r.value);
    });
  }
  async call(op,params={}){
    await this.start();
    if(this.pending.size>=26)throw Error('이미지를 불러오는 중입니다. 잠시 후 다시 시도해 주세요.');
    const id=++this.serial,child=this.child;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.pending.delete(id);reject(Error('Hitomi 응답이 지연되고 있습니다.'));},90000);
      this.pending.set(id,{resolve,reject,timer,child});
      child.stdin.write(JSON.stringify({...params,op,id})+'\n',e=>{if(e&&this.pending.delete(id)){clearTimeout(timer);reject(e);}});
    });
  }
  async image(op,gallery,page){
    const {name,mime}=await this.call(op,{gallery,page});
    if(!/^[\da-f-]{36}$/.test(name)||!/^image\/(webp|jpeg|png|avif|gif)$/.test(mime))throw Error('잘못된 이미지 형식입니다.');
    const file=path.join(this.spool,name);
    return {file,mime,dispose:()=>fs.unlink(file).catch(()=>{})};
  }
  close(){this.child?.stdin.end();}
}

