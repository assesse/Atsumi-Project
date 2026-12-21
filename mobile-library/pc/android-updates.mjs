import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {pipeline} from 'node:stream/promises';

const project=fileURLToPath(new URL('../../',import.meta.url));
const published = {"versionCode":16,"versionName":"0.4.11","size":4152306,"sha256":"149eca2eca892294df3ca0fb6c401177e267aacf08f1328dcca91250165038be"};
const asset = 'https://github.com/assesse/Atsumi-Project/releases/download/v2.4.24/Atsumi-Library-0.4.11.apk';
const maxSize=128*1024*1024;
const version=/^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

// Only our single app APK. No request parameter or metadata field can specify a file path.
export class AndroidUpdates {
  constructor(root=project,release=root===project ? published : null){
    this.release=release;
    this.build=path.join(root,'mobile-library/android/app/build/outputs/apk/debug');
    this.saved=path.join(root,'.runtime/mobile-builds');
  }
  async candidate(folder,name){
    try{
      const meta=path.join(folder,'output-metadata.json');
      const stats=await fs.lstat(meta);
      if(!stats.isFile()||stats.size>65536)return;
      const info=JSON.parse(await fs.readFile(meta,'utf8'));
      const e=info.elements?.[0];
      if(info.applicationId!=='local.atsumi.library'||info.variantName!=='debug'||info.artifactType?.type!=='APK'||
        info.elements?.length!==1||e?.type!=='SINGLE'||e.outputFile!=='app-debug.apk'||
        !Number.isSafeInteger(e.versionCode)||e.versionCode<=0||!version.test(e.versionName)||name&&name!==e.versionName)return;
      const file=path.join(folder,name?'Atsumi-Library-'+name+'.apk':'app-debug.apk');
      const st=await fs.lstat(file,{bigint:true});
      if(!st.isFile()||st.size<1||st.size>maxSize||await fs.realpath(file)!==path.resolve(file))return;
      return {file,tag:[file,st.ino,st.mtimeNs,st.ctimeNs,st.size].join('/'),versionCode:e.versionCode,versionName:e.versionName,size:Number(st.size)};
    }catch{return undefined;}
  }
  async latest(){
    const saved=await fs.readdir(this.saved,{withFileTypes:true}).catch(()=>[]);
    const options=await Promise.all([this.candidate(this.build),...saved
      .filter(d=>d.isDirectory()&&version.test(d.name))
      .map(d=>this.candidate(path.join(this.saved,d.name),d.name))]);
    const best=options.filter(Boolean).sort((a,b)=>b.versionCode-a.versionCode)[0];
    if(this.release && (!best || best.versionCode < this.release.versionCode))return {remote:true,info:this.release};
    if(!best)return;
    const {file,tag,versionCode,versionName,size}=best;
    if(this.cached?.tag===tag)return this.cached;
    const hash=createHash('sha256');
    const stream=(await fs.open(file,'r')).createReadStream({end:size-1});
    for await(const part of stream)hash.update(part);
    if(stream.bytesRead!==size)return;
    return this.cached={file,tag,info:{versionCode,versionName,size,sha256:hash.digest('hex')}};
  }
  async handle(req,res,url,reply){
    if(req.method!=='GET')return reply(res,405,{});
    const found=await this.latest();
    if(url.pathname==='/app-update')return reply(res,200,{update:found?.info??null});
    if(!/^\/app-update\/[0-9a-f]{64}$/.test(url.pathname))return reply(res,404,{});
    if(!found||url.pathname!=='/app-update/'+found.info.sha256)return reply(res,409,{});
    // Only fetch after a paired phone requests this exact release. Never forward request headers.
    if(found.remote){
      try {
        const result=await fetch(asset,{signal:AbortSignal.timeout(90000),credentials:'omit'});
        if(!result.ok||!result.body)throw Error('apk');
        const parts=[];let size=0;
        for await(const part of result.body){
          size+=part.length;if(size>found.info.size)throw Error('apk size');parts.push(part);
        }
        const bytes=Buffer.concat(parts);
        if(size!==found.info.size||createHash('sha256').update(bytes).digest('hex')!==found.info.sha256)throw Error('apk digest');
        res.writeHead(200,{'Content-Type':'application/vnd.android.package-archive','Content-Length':size,
          'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
        return res.end(bytes);
      }catch{return reply(res,502,{error:'앱 업데이트 파일을 확인할 수 없습니다.'});}
    }
    const handle=await fs.open(found.file,'r');
    try{
      const st=await handle.stat({bigint:true});
      if([found.file,st.ino,st.mtimeNs,st.ctimeNs,st.size].join('/')!==found.tag)return reply(res,409,{});
      res.writeHead(200,{'Content-Type':'application/vnd.android.package-archive',
        'Content-Length':found.info.size,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
      await pipeline(handle.createReadStream({end:found.info.size-1}),res);
    }finally{await handle.close();}
  }
}
