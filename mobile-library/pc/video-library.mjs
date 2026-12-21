import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {stat} from 'node:fs/promises';

const ffmpeg=fileURLToPath(new URL(process.env.ATSUMI_BUNDLED_LIBRARY === "yes" ? "../bin/ffmpeg.exe" : '../../.runtime/media-tools/ffmpeg-n9.0.1-29-gad500d59cb-win64-lgpl-shared-9.0/bin/ffmpeg.exe',import.meta.url));
export const platforms={chzzk:'치지직',youtube:'YouTube',soop:'SOOP'};
export function label(value,id){
  if(typeof value!=='string')return '';
  const name=value.trim();
  return name===id||/^(?:[0-9a-f]{32}|UC[\w-]{22}|[0-9a-f-]{36})$/i.test(name)?'':name;
}

// Keep job routing intact. A live receiver may carry an opaque key in place of the channel name.
export async function recordingNames(snapshot,provider,profile){
  const channels=snapshot.channels||[],receivers=snapshot.receivers||[];
  const nameOf=async(id,...names)=>names.map(n=>label(n,id)).find(Boolean)
    ||(provider==='chzzk'&&await profile(id))||label(id)||platforms[provider];
  const normalized=await Promise.all(channels.map(async c=>({...c,channelName:await nameOf(c.channelId,c.channelName,c.name)})));
  const active=await Promise.all(receivers.map(async r=>{
    const match=channels.find(c=>c.channelId===r.channel)||
      (r.job&&channels.find(c=>c.jobId===r.job||c.recordingId===r.job));
    const title=await nameOf(r.channel,match?.channelName,match?.name,r.title);
    return {...r,title};
  }));
  return {...snapshot,channels:normalized,receivers:active};
}

function stamp(t){
  // Browser captures store milliseconds. Platform media jobs store Unix seconds.
  const n=Number(t);
  return n>0&&n<8640000000000000?Math.trunc(n<1e11?n*1000:n):0;
}
export function clock(t){
  return t?new Date(t+9*3600000).toISOString().slice(0,19).replace('T',' '):'';
}
export function fileSize(n){
  const i=n>=2**30?3:n>=2**20?2:n>=1024?1:0;
  return Number((n/1024**i).toFixed(i===3?2:1))+' '+['B','KB','MB','GB'][i];
}
export function videoCard(item,{channel,startedAt,broadcastAt,completedAt,bytes,duration}){
  const start=stamp(broadcastAt)||stamp(startedAt),date=start||stamp(completedAt);
  const when=(start?'':'저장 ')+clock(date).slice(0,16);
  return {...item,channel,date,bytes,duration:Math.max(0,Math.floor(Number(duration)||0)),
    cover:'/thumbnail/'+item.id,when,info:[channel,when,fileSize(bytes)].filter(Boolean).join(' · ')};
}
export function photoCard(item,channel,date,bytes,caption){
  const when=clock(stamp(date));
  return {...item,title:channel,channel,date:stamp(date),bytes,when,caption,
    info:when,cover:item.url};
}

function extract(file,seconds){
  // Only local, size-checked manifests reach this decoder. No shell, playlist or network protocol.
  return new Promise((resolve,reject)=>{
    const child=spawn(ffmpeg,['-nostdin','-loglevel','error','-protocol_whitelist','file',
      '-format_whitelist','mov,matroska,webm','-threads','1','-ss',String(seconds),'-i',file,
      '-an','-sn','-dn','-map','0:v:0','-frames:v','1','-filter_threads','1',
      '-vf','scale=400:226:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-threads','1','-f','image2pipe','-vcodec','mjpeg','-q:v','4','pipe:1'],
      {windowsHide:true,stdio:['ignore','pipe','ignore'],timeout:9000});
    const chunks=[];let size=0;
    child.on('error',reject);
    child.stdout.on('data',b=>{
      size+=b.length;
      if(size>384*1024){child.kill();return;}
      chunks.push(b);
    });
    child.on('close',code=>{
      const jpeg=Buffer.concat(chunks);
      if(code||size<4||size>384*1024||jpeg.readUInt16BE()!==0xffd8||jpeg.readUInt16BE(size-2)!==0xffd9)
        return reject(Error('frame unavailable'));
      resolve(jpeg);
    });
  });
}

// Never send a movie to a scrolling grid. Bound simultaneous decoders, pending work and memory.
export class VideoPreviews {
  constructor(decoder=extract){this.decode=decoder;this.cache=new Map();this.running=new Map();this.queue=[];this.active=0;}
  async get(id,media) {
    if(!media)throw Error('not registered');
    const {file,size}=await media.open();
    const {mtimeMs}=await stat(file),key=id+':'+size+':'+mtimeMs;
    if(this.cache.has(key))return this.cache.get(key);
    if(this.running.has(key))return this.running.get(key);
    if(this.running.size>=48)throw Error('preview busy');
    const work=(async()=>{
      if(this.active>=2)await new Promise(done=>this.queue.push(done));
      this.active++;
      try{
        const seconds=Math.min(12,Math.floor(media.duration*0.18));
        const frame=await this.decode(file,seconds).catch(e=>{
          if(!seconds)throw e;
          return this.decode(file,0);
        });
        this.cache.set(key,frame);
        if(this.cache.size>96)this.cache.delete(this.cache.keys().next().value);
        return frame;
      }finally{this.active--;this.queue.shift()?.();}
    })();
    this.running.set(key,work);
    try{return await work;}finally{this.running.delete(key);}
  }
}
