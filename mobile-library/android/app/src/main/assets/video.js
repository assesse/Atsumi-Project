'use strict';
const shotModes = {latest:'최신순',episode:'방송 날짜별',channel:'방송인별'};
const shotSort = Object.create(null);
function shotTools(){
 const bar=$('shotSort');
 bar.hidden=view!=='shots';
 if(bar.hidden)return;
 const current=shotSort[platform]||'latest';
 bar.replaceChildren(...Object.entries(shotModes).map(([key,title])=>{
   const b=btn(title,()=>{
     if(choosing)return;
     shotSort[platform]=key;stack=[];folder='';reset();
   });
   b.setAttribute('aria-pressed',String(current===key));return b;
 }));
}
function shotFolder(it){
 const b=btn('',()=>{
    stack.push({folder,q,title:it.title,searchShown,bucket:it.id});q='';searchShown=false;
    reset();window.scrollTo(0,0);
 },'shotFolder');
 const text=el('span');text.append(el('strong',it.title),el('small',it.info));
 b.append(rowIcon('folder'),text);return b;
}
function shotTile(button){
 const wrap=el('div',null,'shotTile'),more=btn('',()=>openCardActions(button),'shotMore');
 more.setAttribute('aria-label','스크린샷 작업');
 more.append(rowIcon('dots'));wrap.append(button,more);
 return wrap;
}
function saveShots(list){
 if(!list.length||list.some(x=>!x.shot||x.shot!==platform))return;
 if(list.length>500){alert('한 번에 500장까지 다운로드할 수 있습니다.');return;}
 const rows=list.map(({id,shot,channel,when,date})=>({id,shot,channel,when,date}));
 LibraryApp.saveShots(JSON.stringify(rows));
}
let removingShots=false;
async function removeShots(list){
 if(removingShots||!list.length||list.some(it=>it.shot!==platform||!it.canDelete))return;
 const rev=epoch,p=platform;
 if(!confirm('PC에 저장된 스크린샷 '+list.length+'장을 삭제할까요?\n휴대폰에 다운로드한 사진은 유지됩니다.'))return;
 removingShots=true;
 let removed=0, failure='';
 try{
   for(let i=0;i<list.length;i+=100){
     const ids=list.slice(i,i+100).map(it=>it.id);
     const response=await action({op:'deleteScreenshots',platform:p,ids,confirmed:true});
     removed+=response.deleted.length;
   }
 }catch(e){failure=e.message;}
 finally{removingShots=false;}
 if(rev===epoch){
    if(stack.length&&!more&&removed===eligibleCards().length&&!q){clearSelection();goBack();}
    else reset();
 }
 if(failure||removed!==list.length)alert(removed+'장 삭제 · '+(list.length-removed)+'장 미확인'+(failure?'\n'+failure:''));
}
function shotActions(list){
 const actions=[['휴대폰에 다운로드',()=>saveShots(list)]];
 if(list.every(it=>it.canDelete))actions.push(['PC 원본 삭제',()=>removeShots(list)]);
 return actions;
}

// Keep labels in sync with LiveChannelPicker and the two use*AutoRecord views.
function recordingBadge(p,row,receiver){
 if(receiver?.stopping)return '마무리 중';
 const status=receiver?.job?'recording':row?.status;
 const enabled=!!row?.enabled;
 if(p==='youtube'&&!enabled&&!['recording','stopping'].includes(status))return '예약 꺼짐';
 const common={recording:p==='youtube'&&row?.recordingCount>1?row.recordingCount+'개 녹화 중':'녹화 중',
   starting:p==='soop'?'준비 중':'녹화 준비',stopping:'마무리 중'};
 if(common[status])return common[status];
 if(p==='chzzk'){
   const text={reconnecting:'방송 화면 재연결 중',ending:'방송 종료 확인 중',queued:'자리 대기',
     retry:'연결 재시도 대기',skipped:'이번 방송 건너뜀',attention:'녹화 확인 필요'};
   if(text[status])return text[status];
 }else{
   if(status==='failed')return '확인 필요';
   if(status==='waiting')return '자리 대기';
   if(status==='skipped'&&enabled)return '이번 방송 건너뜀';
 }
 return enabled?'녹화 예약 됨':'예약 꺼짐';
}
const portraitCache=new Map();
function fillPortrait(p,id,avatar,presence,live){
 const key=p+'/'+id;
 const show=profile=>{
   const state=live==='live'?'live':profile?.liveStatus||live;
   presence.classList.toggle('live',state==='live');
   presence.textContent=state==='live'?'● 방송 중':state==='offline'?'방송 종료':p==='youtube'?'방송 상태 미확인':'방송 확인 중';
   if(/^data:image\/(png|jpeg|webp|gif);base64,/.test(profile?.image||'')){
     const image=new Image();image.alt='';image.onerror=()=>image.remove();image.src=profile.image;
     avatar.append(image);
   }
 };
 const old=portraitCache.get(key);
 if(old&&old.until>Date.now()){show(old.value);return;}
 show(null);
 if(!id)return;
 api('/mobile/portrait?platform='+p+'&channel='+encodeURIComponent(id)).then(v=>{
   if(portraitCache.size>=96)portraitCache.delete(portraitCache.keys().next().value);
   portraitCache.set(key,{value:v,until:Date.now()+(v.image?60000:20000)});
   if(avatar.isConnected)show(v);
 }).catch(()=>{portraitCache.set(key,{value:null,until:Date.now()+20000});});
}
function recordingButton(label,glyph,handler){
 const b=btn('',handler,'recordIcon');b.title=label;b.setAttribute('aria-label',label);b.append(rowIcon(glyph));return b;
}
let scheduling=false;
async function changeSchedule(p,c,button){
 if(scheduling)return;
 const enabled=!c.enabled,rev=epoch;
 if(!confirm((c.channelName||c.name||labels[p])+' · '+(enabled?'자동 녹화를 켤까요? 방송 중이면 바로 저장합니다.':'자동 녹화를 끌까요? 진행 중인 자동 녹화도 마무리합니다.')))return;
 scheduling=true;button.disabled=true;
 try{
   await action({op:'schedule',platform:p,channel:c.channelId,enabled,confirmed:true});
   if(rev===epoch)reset();
 }catch(e){if(rev===epoch)alert(e.message);}
 finally{scheduling=false;button.disabled=false;}
}
async function channelAction(request,button){
 if(scheduling)return;
 const rev=epoch;
 scheduling=true;button.disabled=true;
 try{await action(request);if(rev===epoch)reset();}
 catch(e){if(rev===epoch)alert(e.message);}
 finally{scheduling=false;button.disabled=false;}
}
function recordingRow(p,c,r){
 const row=el('div',null,'recordRow');
 const id=c?.channelId||r?.channel;
 const name=[c?.channelName,c?.name,r?.title].find(n=>n&&n!==id&&!/^[a-f0-9]{32}$/i.test(n))||labels[p];
 const status=recordingBadge(p,c,r);
 const avatar=el('span',Array.from(name)[0],'recordAvatar');
 const text=el('div',null,'recordText'),presence=el('span',null,'recordPresence'),badge=el('small',status);
 const line=el('div',null,'recordLine');line.append(badge);
 text.append(el('strong',name),presence,line);row.append(avatar,text);
 row.classList.toggle('isRecording',status.endsWith('녹화 중'));
 row.classList.toggle('hasProblem',/확인 필요|재시도/.test(status));
 const controls=el('div',null,'recordIcons');row.append(controls);
 if(c){
   const toggle=recordingButton(name+' 자동 녹화 '+(c.enabled?'끄기':'켜기'),'schedule',()=>changeSchedule(p,c,toggle));
   toggle.setAttribute('aria-pressed',String(!!c.enabled));controls.append(toggle);
   const star=recordingButton(name+' 즐겨찾기 '+(c.favorite?'해제':'추가'),'liveStar',()=>
     channelAction({op:'liveFavorite',platform:p,channel:id,enabled:!c.favorite},star));
   star.classList.add('liveStar');star.setAttribute('aria-pressed',String(!!c.favorite));
   star.disabled=typeof c.favorite!=='boolean';
   controls.append(star);
   if(c.enabled&&c.status==='skipped'&&!r?.job){
     const resume=btn('재개',()=>channelAction({op:'episode',platform:p,channel:id,resume:true,confirmed:true},resume),'episodeAction');
     resume.setAttribute('aria-label',name+' 이번 방송 녹화 재개');line.append(resume);
   }
 }
 if(r?.job&&!r.stopping){
   const stop=btn(c?.enabled?'이번만 중지':'저장 후 중지',()=>record(p,r.channel,r.key||null,r.job,false),'episodeAction');
   line.append(stop);
 }else if(!r?.job&&(r?.ready||p!=='youtube'&&c?.liveStatus==='live')&&!['recording','stopping','starting','skipped'].includes(c?.status)){
   hold(text,()=>sheet(name,[['현재 방송 녹화',()=>record(p,r?.channel||id,r?.key||null,null,true)]]));
 }
 fillPortrait(p,id,avatar,presence,r?.job||r?.ready?'live':c?.liveStatus);
 return row;
}
