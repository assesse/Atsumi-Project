import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import QRCode from 'qrcode';

const hash=value=>createHash('sha256').update(value).digest();
const same=(a,b)=>timingSafeEqual(hash(a),hash(b));
const identifier=digest=>hash(digest).toString('hex').slice(0,24);
const nameOf=value=>String(value||'Android').normalize('NFC').replace(/[^\p{L}\p{M}\p{N} ._()+-]/gu,'').trim().slice(0,36)||'Android';
async function read(file,fallback){
  try{return JSON.parse(await fs.readFile(file,'utf8'));}
  catch(e){if(e.code!=='ENOENT')throw e;return fallback;}
}
async function write(file,value){
  const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
  await fs.writeFile(temp,JSON.stringify(value),{flag:'wx',mode:0o600});
  await fs.rename(temp,file);
}

// The original digest array remains authoritative. Labels are optional and never contain access tokens.
export class Pairing {
  constructor(state,pin,clock=Date.now){
    this.state=state;this.pin=pin;this.now=clock;
    this.devices=path.join(state,'devices.json');
    this.names=path.join(state,'device-names.json');
    this.tail=Promise.resolve();
    this.attempts=[];this.pending=new Map();
  }
  async open(){
    this.clients=await read(this.devices,[]);
    if(!Array.isArray(this.clients)||!this.clients.every(c=>/^[a-f0-9]{64}$/.test(c)))throw Error('기존 등록 정보를 확인해 주세요.');
    this.labels=await read(this.names,{});
    return this;
  }
  allows(token){const digest=hash(token);return this.clients.some(c=>timingSafeEqual(digest,Buffer.from(c,'hex')));}
  change(fn){
    const next=this.tail.then(fn);this.tail=next.catch(()=>{});return next;
  }
  async issue(name){
    const access=randomBytes(32).toString('base64url'),digest=hash(access).toString('hex');
    const next=[...this.clients,digest];
    await write(this.devices,next);this.clients=next;
    this.labels[identifier(digest)]=nameOf(name);
    await write(this.names,this.labels).catch(()=>{});
    return {access};
  }
  revoke(id){
    return this.change(async()=>{
      const next=this.clients.filter(c=>identifier(c)!==id);
      if(next.length===this.clients.length)throw Error('기기 없음');
      await write(this.devices,next);this.clients=next;delete this.labels[id];
      await write(this.names,this.labels).catch(()=>{});
    });
  }
  invalidate(){this.invitation=null;this.pending.clear();this.windowUntil=0;}
  async invite(address,port,legacy=false){
    const invite=randomBytes(24).toString('base64url');
    const profile={v:1,address,port,pin:this.pin,invite};
    const until=this.now()+(legacy?1800000:120000);
    if(legacy)await write(path.join(this.state,'Atsumi 연결.json'),profile);
    const qr=legacy?undefined:await QRCode.toDataURL(JSON.stringify(profile),{width:320,margin:4,errorCorrectionLevel:'M'});
    this.invitation={invite,until,legacy};
    return {qr,until};
  }
  // Closing Settings must not discard a decision while the phone is polling for it.
  cancel(){
    this.sweep();this.windowUntil=0;
    if(!this.invitation?.legacy)this.invitation=null;
    for(const [id,row] of this.pending)if(!row.approved)this.pending.delete(id);
  }
  start(){this.cancel();this.windowUntil=this.now()+120000;}
  sweep(){
    for(const [key,r] of this.pending)if(this.now()>=r.until)this.pending.delete(key);
  }
  decide(id,approve){
    this.sweep();
    const row=this.pending.get(id);
    if(!row||row.approved)throw Error('요청 만료');
    if(approve){row.approved=true;row.until=this.now()+60000;this.cancel();}
    else this.pending.delete(id);
  }
  status(){
    this.sweep();
    return {
      devices:this.clients.map((digest,i)=>({id:identifier(digest),name:this.labels[identifier(digest)]||'기존 휴대폰 '+(i+1)})),
      pending:[...this.pending.values()].filter(r=>!r.approved).map(({id,name,code})=>({id,name,code})),
      accepting:this.windowUntil>this.now(),
      confirming:[...this.pending.values()].some(r=>r.approved),
      qrUntil:this.invitation&&!this.invitation.legacy&&this.invitation.until>this.now()?this.invitation.until:undefined,
    };
  }
  async request(route,token,rawName){
    if(route==='/pair'){
      if(!this.invitation||this.now()>=this.invitation.until||!same(token,this.invitation.invite))return [403,{}];
      if(!this.invitation.legacy)this.cancel();
      this.invitation=null;
      return [200,await this.change(()=>this.issue(rawName))];
    }
    if(!/^[A-Za-z0-9_-]{43}$/.test(token))return [403,{}];
    this.sweep();
    const id=identifier(token);
    if(route==='/link/request'){
      if(!(this.windowUntil>this.now()))return [409,{}];
      if(!this.pending.has(id)){
        this.attempts=this.attempts.filter(at=>this.now()-at<60000);
        if(this.attempts.length>=8||this.pending.size>=4)return [429,{}];
        this.attempts.push(this.now());
        // Both screens derive the code locally from the TLS identity and fresh request.
        const code=String(hash(this.pin+':'+token).readUInt32BE(0)%1000000).padStart(6,'0');
        this.pending.set(id,{id,code,name:nameOf(rawName),until:this.windowUntil});
      }
      return [202,{}];
    }
    const request=this.pending.get(id);
    if(!request)return [410,{}];
    if(!request.approved)return [202,{}];
    this.pending.delete(id);
    return [200,await this.change(()=>this.issue(request.name))];
  }
}
