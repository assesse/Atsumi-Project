'use strict';
const cardItems=new Map(),selectedCards=new Set();
let choosing=false,selectionAnchor=null;
function clearSelection(){
 choosing=false;selectionAnchor=null;selectedCards.clear();
 document.body.classList.remove('selecting');$('selection').hidden=true;
 for(const button of cardItems.keys()){button.classList.remove('picked');button.removeAttribute('aria-pressed');}
}
function selectionChanged(){
 choosing=true;document.body.classList.add('selecting');$('selection').hidden=false;
 $('selectionCount').textContent=selectedCards.size+'개 선택';
 $('selectionActions').disabled=!selectedCards.size;
 const all=eligibleCards();$('selectAll').textContent=all.length&&selectedCards.size===all.length?'전체 해제':'전체 선택';
 for(const button of all){const on=selectedCards.has(button);button.classList.toggle('picked',on);button.setAttribute('aria-pressed',String(on));}
}
function eligibleCards(){return [...cardItems.keys()].filter(b=>b.isConnected&&!b.disabled);}
function selectCard(button,range=false){
 if(!cardItems.has(button)||button.disabled)return;
 const all=eligibleCards();
 if(range&&selectionAnchor&&all.includes(selectionAnchor)){
   const a=all.indexOf(selectionAnchor),b=all.indexOf(button);
   for(const item of all.slice(Math.min(a,b),Math.max(a,b)+1))selectedCards.add(item);
 }else{
   if(selectedCards.has(button))selectedCards.delete(button);else selectedCards.add(button);
   selectionAnchor=button;
 }
 selectionChanged();
}
function sheet(title,actions){
 const dialog=el('dialog',null,'actionSheet');const head=el('div',null,'sheetHead');
 head.append(el('strong',title),btn('닫기',()=>dialog.close()));dialog.append(head);
 for(const [label,handler] of actions)dialog.append(btn(label,async()=>{
   dialog.close();try{await handler();}catch(e){msg(e.message);}
 }));
 // Releasing the original long press can synthesize a click on the newly opened sheet.
 let pressedHere=false;
 dialog.addEventListener('pointerdown',()=>{pressedHere=true;},true);
 dialog.addEventListener('click',e=>{if(e.detail>0&&!pressedHere){e.preventDefault();e.stopImmediatePropagation();}pressedHere=false;},true);
 dialog.onclose=()=>dialog.remove();dialog.onclick=e=>{
   if(e.target!==dialog)return;
   const rect=dialog.getBoundingClientRect();
   if(e.clientX<rect.left||e.clientX>rect.right||e.clientY<rect.top||e.clientY>rect.bottom)dialog.close();
 };
 document.body.append(dialog);dialog.showModal();return dialog;
}
function readerSequence(list,first=list[0]){
 cancelOpening();
 const pages=list.map((it,i)=>({n:i+1,url:it.url,shot:it.shot,id:it.id,channel:it.channel,when:it.when,date:it.date,title:it.channel&&it.when?it.channel+' · '+it.when:it.title}));
 opened={kind:'images',title:list[0].title};items=pages;idx=Math.max(0,list.indexOf(first));$('readerTools').hidden=true;$('readerMenu').setAttribute('aria-expanded','false');enterReader();show();
}
function copyTitles(list){
 const value=list.map(it=>it.title||it.info||String(it.galleryId)).join('\n');
 if(navigator.clipboard?.writeText)return navigator.clipboard.writeText(value).then(()=>msg('제목을 복사했습니다.'));
 const input=el('textarea');input.value=value;document.body.append(input);input.select();const ok=document.execCommand('copy');input.remove();
 if(!ok)throw Error('제목을 복사하지 못했습니다.');msg('제목을 복사했습니다.');
}
function openCardActions(button){
 cancelOpening();
 if(choosing){selectCard(button,true);return;}
 const it=cardItems.get(button);
 if(it.kind==='online'||it.kind==='album'&&it.galleryId){showAlbumDetails(albumDetail({...it},button));return;}
 const options=[['열기',()=>openItem(it)],['여러 개 선택',()=>selectCard(button)]];
 if(it.shot)options.splice(1,0,...shotActions([it]));
 options.push(['제목 복사',()=>copyTitles([it])]);
 sheet(it.title,options);
}
function batchActions(){
 const list=eligibleCards().filter(b=>selectedCards.has(b)).map(b=>cardItems.get(b));
 if(!list.length)return;
 const actions=[];
 if(list.every(it=>it.shot))actions.push(...shotActions(list));
 if(list.every(it=>it.kind==='online'))actions.push(['PC 다운로드 · '+list.length+'개',()=>submitAlbums(list)]);
 if(list.every(it=>it.kind==='image'))actions.push(['선택한 이미지 보기',()=>readerSequence(list)]);
 if(list.every(it=>it.kind==='video'))actions.push(['순서대로 재생',()=>LibraryApp.playList(JSON.stringify(list.map(it=>it.url)))]);
 if(list.length===1)actions.push(['열기',()=>openItem(list[0])]);
 actions.push(['제목 복사',()=>copyTitles(list)]);
 sheet(list.length+'개 선택',actions);
}
// The host owns a durable receipt. Reuse the same ID on an ambiguous network response.
const unsentIds=new Map();
const albumTransfers=new Map();

async function sendAlbum(it){
 const id=it.galleryId;
 const key=unsentIds.get(id)||LibraryApp.requestId();
 unsentIds.set(id,key);
 const data={op:'download',gallery:id,requestId:key,title:it.title};
 let result;
 try{result=await action(data);}
 catch(error){
   if(!error.retryable)throw error;
   await new Promise(resolve=>setTimeout(resolve,350));
   result=await action(data);
 }
 if(result.state==='failed'){
   unsentIds.delete(id);
   throw Object.assign(Error(result.note||'PC에서 처리하지 못했습니다.'),{terminal:true});
 }
 if(!result.queued&&!(result.requestId&&['waiting','queued'].includes(result.state)))throw Error('PC 접수를 확인하지 못했습니다.');
 unsentIds.delete(id);
}

async function submitAlbums(list){
 const unique=[...new Map(list.map(it=>[it.galleryId,it])).values()];
 // Hold each result until every overlapping selection using it finishes.
 const batch=unique.map(it=>{
   let transfer=albumTransfers.get(it.galleryId);
   if(!transfer){transfer={users:0,promise:null};albumTransfers.set(it.galleryId,transfer);}
   transfer.users++;
   return {it,transfer};
 });
 const selectionAtStart=new Map([...selectedCards].map(button=>[cardItems.get(button)?.galleryId,button]));
 const viewEpoch=epoch;
 let accepted=0,firstError='';
 const progress=()=>accepted+' / '+batch.length+'개 접수';
 try{
   for(const {it,transfer} of batch){
     try{
       if(!transfer.promise)transfer.promise=sendAlbum(it);
       await transfer.promise;
       accepted++;
       const button=selectionAtStart.get(it.galleryId);
       if(epoch===viewEpoch&&choosing&&selectedCards.delete(button)){
         button.classList.remove('picked');button.setAttribute('aria-pressed','false');
         if(selectedCards.size){
           $('selectionCount').textContent=accepted+'/'+batch.length+' 접수';
           $('selectAll').textContent='전체 선택';
         }else clearSelection();
       }
       if(epoch===viewEpoch)msg(progress());
     }catch(error){
       if(!firstError)firstError=error.message;
       if(!error.terminal)break;
     }
   }
 }finally{
   for(const {it,transfer} of batch)if(--transfer.users===0)albumTransfers.delete(it.galleryId);
 }
 const report=progress()+(firstError?' · '+firstError:'');
 if(epoch===viewEpoch){
   msg(report);
   if(firstError&&choosing&&selectionAtStart.size){
     $('selectionCount').textContent=accepted+'/'+batch.length+' 접수';
   }
 }
 if(firstError)throw Error(report);
 return report;
}
async function showReceipts(){
 const dialog=el('dialog',null,'actionSheet receipts'),list=el('div',null,'receiptList');
 const header=el('div',null,'sheetHead'),more=btn('더 보기',()=>read(false));
 header.append(el('strong','PC 다운로드 요청'),btn('닫기',()=>dialog.close()));
 const warning=el('div',null,'refreshError');
 warning.hidden=true;warning.setAttribute('role','status');more.hidden=true;
 dialog.append(header,warning,list,more);document.body.append(dialog);dialog.showModal();
 let offset=0,timer,busy=false,shown=40;
 async function read(refresh){
   if(busy||!dialog.open)return;busy=true;more.disabled=true;
   try{
     const start=refresh?0:offset;let p=start,rows=[],hasMore;
     do{
       const r=await api('/mobile/requests?offset='+p);rows.push(...r.items);p=r.next;hasMore=r.more;
     }while(refresh&&hasMore&&p<shown);
     if(!dialog.open)return;
     warning.hidden=true;
     if(refresh)list.replaceChildren();
     const names={waiting:'접수 · PC 전달 대기',queued:'PC 대기열에 전달됨',saved:'저장 완료',failed:'처리 실패'};
     for(const r of rows){const row=el('div',null,'receipt');row.append(el('strong',r.title||r.platform+' #'+r.work),el('small',names[r.state]+(r.note?' · '+r.note:'')));list.append(row);}
     if(!list.children.length)list.append(el('p','아직 접수된 요청이 없습니다.'));
     offset=p;shown=Math.max(40,p);more.hidden=!hasMore;
   }catch(e){
     if(dialog.open){
       const hasReceipts=!!list.querySelector('.receipt');
       warning.textContent=hasReceipts?'갱신 실패 · 마지막 목록 표시 중':e.message;
       warning.hidden=false;
       if(!hasReceipts)list.replaceChildren();
     }
   }
   finally{busy=false;more.disabled=false;clearTimeout(timer);if(dialog.open)timer=setTimeout(()=>read(true),4000);}
 }
 dialog.onclose=()=>{clearTimeout(timer);dialog.remove();};await read(true);
}
function hold(node,act){
 let point,timer,fired=false;
 const cancel=()=>{clearTimeout(timer);point=null;};
 node.addEventListener('pointerdown',e=>{cancel();fired=false;if(!e.isPrimary||e.button!==0)return;point=[e.clientX,e.clientY];timer=setTimeout(()=>{if(point){fired=true;act();cancel();}},500);});
 node.addEventListener('pointermove',e=>{if(point&&Math.hypot(e.clientX-point[0],e.clientY-point[1])>9)cancel();});
 for(const name of ['pointerup','pointercancel','pointerleave'])node.addEventListener(name,cancel);
 node.addEventListener('contextmenu',e=>{e.preventDefault();cancel();if(!fired){fired=true;act();}});
 node.addEventListener('click',e=>{if(fired){fired=false;e.preventDefault();e.stopImmediatePropagation();}},true);
}
function installReadingGestures(){
 const canvas=$('canvas');let start=null,blocked=false,held=false,timer;
 const pointers=new Set(),cancel=()=>{clearTimeout(timer);start=null;};
 canvas.addEventListener('pointerdown',e=>{
   if(e.target.closest('button')||e.button!==0)return;
   pointers.add(e.pointerId);if(pointers.size>1||!e.isPrimary){blocked=true;cancel();return;}
   blocked=false;held=false;start={x:e.clientX,y:e.clientY,id:e.pointerId};
   timer=setTimeout(()=>{if(start){held=true;toggleReaderTools();}},520);
 });
 canvas.addEventListener('pointermove',e=>{if(start&&Math.hypot(e.clientX-start.x,e.clientY-start.y)>10)clearTimeout(timer);});
 const finish=(e,released)=>{
   if(!pointers.delete(e.pointerId))return;
   if(released&&!blocked&&!held&&start?.id===e.pointerId){
     const dx=e.clientX-start.x,dy=e.clientY-start.y,rect=canvas.getBoundingClientRect();
     if(Math.abs(dx)>44&&Math.abs(dx)>1.4*Math.abs(dy))step(dx<0?1:-1);
     else if(Math.hypot(dx,dy)<12&&e.clientX>=rect.left&&e.clientX<=rect.right){
       const x=(e.clientX-rect.left)/rect.width;
       if(x<.28)step(-1);else if(x>.72)step(1);else centerTap();
     }
   }
   cancel();if(!pointers.size)blocked=false;
 };
 canvas.addEventListener('pointerup',e=>finish(e,true));canvas.addEventListener('pointercancel',e=>finish(e,false));
 canvas.addEventListener('contextmenu',e=>{e.preventDefault();if(!held){held=true;clearTimeout(timer);toggleReaderTools();}});
}
function toggleReaderTools(){
 const tools=$('readerTools');if(!opened?.galleryId&&opened?.kind!=='site'){readerControls();return;}const opening=tools.hidden;
 if(opening){renderReaderTools();tools.scrollLeft=0;}else pauseMarks();
 tools.hidden=!opening;
 readerControls();
 $('readerMenu').setAttribute('aria-expanded',String(!tools.hidden));
}

