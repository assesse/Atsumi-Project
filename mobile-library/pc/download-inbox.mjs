import {DatabaseSync} from 'node:sqlite';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const runFile=promisify(execFile);
const launcher=fileURLToPath(new URL('./wake-desktop.ps1',import.meta.url));
async function wakeDesktop(){
  await runFile('powershell.exe',['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',launcher],{windowsHide:true,timeout:15000});
}
export function deliveryError(message,kind){return Object.assign(new Error(message),{kind});}
function target(a){
  if(a.op==='download'&&Number.isSafeInteger(a.gallery)&&a.gallery>0&&a.gallery<=2147483647)return ['hitomi',String(a.gallery)];
  if(a.op==='platformSave'&&['pixiv','pinterest','danbooru'].includes(a.platform)&&typeof a.id==='string'&&/^[1-9][0-9]{0,24}$/.test(a.id))return [a.platform,a.id];
  throw Error('다운로드할 작품을 확인해 주세요.');
}
export class DownloadInbox {
  constructor(dir,dispatch,{wake=wakeDesktop,now=Date.now}={}){
    this.db=new DatabaseSync(path.join(dir,'download-inbox.sqlite3'));
    this.dispatch=dispatch;this.wake=wake;this.now=now;this.nextWake=0;
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1500;
      CREATE TABLE IF NOT EXISTS receipts(
        id TEXT PRIMARY KEY, platform TEXT NOT NULL, work TEXT NOT NULL, title TEXT NOT NULL,
        state TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL,
        due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '');
      CREATE UNIQUE INDEX IF NOT EXISTS pending_target ON receipts(platform,work) WHERE state='waiting';
      CREATE INDEX IF NOT EXISTS due_requests ON receipts(state,due,created);
      CREATE TABLE IF NOT EXISTS receipt_keys(id TEXT PRIMARY KEY, receipt TEXT NOT NULL REFERENCES receipts(id) ON DELETE CASCADE);`);
    this.db.prepare("DELETE FROM receipts WHERE state<>'waiting' AND updated<?").run(this.now()-30*86400000);
  }
  accept(a){
    const [site,work]=target(a),id=a.requestId??randomUUID();
    if(!uuid.test(id))throw Error('요청 번호를 확인해 주세요.');
    const existing=this.db.prepare('SELECT * FROM receipts WHERE id=? OR id=(SELECT receipt FROM receipt_keys WHERE id=?)').get(id,id);
    if(existing){if(existing.platform!==site||existing.work!==work)throw Error('요청 대상이 변경되었습니다.');return this.public(existing);}
    const pending=this.db.prepare("SELECT * FROM receipts WHERE platform=? AND work=? AND state='waiting'").get(site,work);
    if(pending){this.db.prepare('INSERT INTO receipt_keys(id,receipt) VALUES(?,?)').run(id,pending.id);return this.public(pending);}
    if(this.db.prepare("SELECT COUNT(*) n FROM receipts WHERE state='waiting'").get().n>=4000)throw Error('보관 중인 요청이 가득 찼습니다.');
    const t=this.now(),title=typeof a.title==='string'?a.title.slice(0,200):'';
    this.db.prepare("INSERT INTO receipts(id,platform,work,title,state,created,updated,due) VALUES(?,?,?,?,'waiting',?,?,?)").run(id,site,work,title,t,t,t);
    if(this.started)this.schedule(0);
    return this.public(this.db.prepare('SELECT * FROM receipts WHERE id=?').get(id));
  }
  public(row){return {requestId:row.id,platform:row.platform,work:row.work,title:row.title,state:row.state,note:row.note};}
  list(offset=0){
    const rows=this.db.prepare('SELECT * FROM receipts ORDER BY created DESC,rowid DESC LIMIT 41 OFFSET ?').all(offset);
    return {items:rows.slice(0,40).map(row=>this.public(row)),more:rows.length>40,next:offset+Math.min(40,rows.length)};
  }
  start(){this.started=true;this.schedule(0);}
  schedule(ms){
    if(!this.started||this.closed||this.running)return;
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>this.drain().catch(()=>this.schedule(3000)),Math.max(ms,(this.resumeAt||0)-this.now()));this.timer.unref();
  }
  async drain(){
    if(this.closed||this.running)return;
    this.running=true;
    try{
      const row=this.db.prepare("SELECT * FROM receipts WHERE state='waiting' AND due<=? ORDER BY due,created,rowid LIMIT 1").get(this.now());
      if(!row)return;
      const action=row.platform==='hitomi'?{op:'download',gallery:Number(row.work),requestId:row.id}:{op:'platformSave',platform:row.platform,id:row.work};
      try{
        const result=await this.dispatch(action);
        const expected=row.platform==='hitomi'?'queued':'saved';
        if(result?.[expected]!==true)throw deliveryError('PC에서 접수 여부를 확인 중입니다.','retry');
        this.db.prepare("UPDATE receipts SET state=?,updated=?,note='' WHERE id=?").run(expected,this.now(),row.id);
      }catch(error){
        const retry=error.kind!=='rejected';
        let note=error.message;
        if(error.kind==='offline'&&this.now()>=this.nextWake){
          this.nextWake=this.now()+30000;
          try{await this.wake();}catch{note='PC 실행을 기다리는 중';}
        }
        const delay=error.kind==='incompatible'?15000:Math.min(30000,800*Math.pow(2,Math.min(row.attempts,5)));
        if(['offline','incompatible'].includes(error.kind))this.resumeAt=this.now()+Math.min(delay,5000);
        this.db.prepare('UPDATE receipts SET state=?,attempts=attempts+1,due=?,updated=?,note=? WHERE id=?').run(retry?'waiting':'failed',this.now()+delay,this.now(),String(note).slice(0,220),row.id);
      }
    }finally{
      this.running=false;
      if(this.closed)this.db.close();
      else if(this.started){
        const next=this.db.prepare("SELECT MIN(due) t FROM receipts WHERE state='waiting'").get().t;
        if(next!=null)this.schedule(Math.max(0,next-this.now()));
      }
    }
  }
  close(){this.closed=true;clearTimeout(this.timer);if(!this.running)this.db.close();}
}

