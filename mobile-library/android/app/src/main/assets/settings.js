'use strict';
// Only public destinations live in the persistent tab strip or remembered view.
const personalMenus={
 hitomi:[['favorites','즐겨찾기']],pixiv:[['stars','즐겨찾기']],pinterest:[['stars','즐겨찾기']],
 x:[['likes','마음함'],['xmarks','북마크']]
};
let returnView=null;
const sitePlatforms=['pixiv','pinterest','x'];
const siteView=()=>['web','likes','xmarks','stars'].includes(view);
function preferPC(){
 try{return localStorage.getItem('site.'+platform)!=='phone';}catch{return true;}
}
function browsingPC(){return siteView()&&sitePlatforms.includes(platform)&&preferPC()&&LibraryApp.paired();}
function siteEntry(){return siteView()&&!browsingPC();}
function openTab(v,personal=false){
 if(personal){
   if(!returnView)returnView={view,folder,stack,q,searchShown};
 }else{
   returnView=null;
   views[platform]=v;
 }
 view=v;folder='';stack=[];q='';searchShown=false;reset();enterSite();
}
function closePrivateList(){
 if(!returnView)return false;
 ({view,folder,stack,q,searchShown}=returnView);
 returnView=null;reset();return true;
}
const settingIcons={
 'manage-favorites':'M12 3l2.8 5.9 6.5.9-4.7 4.6 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.7-4.6 6.5-.9Z',
 'manage-stars':'M12 3l2.8 5.9 6.5.9-4.7 4.6 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.7-4.6 6.5-.9Z',
 'manage-likes':'M20.5 5.7a5.6 5.6 0 0 0-8 0L12 6.3l-.5-.6a5.6 5.6 0 0 0-8 8L12 21l8.5-7.3a5.6 5.6 0 0 0 0-8Z',
 'manage-xmarks':'M6 4q0-1 1-1h10q1 0 1 1v17l-6-4-6 4Z',
 completeRefresh:'M3 11a9 9 0 0 1 15-5.5l3 3M21 3v5.5h-5.5M21 13A9 9 0 0 1 6 18.5l-3-3M3 21v-5.5h5.5',
 receipts:'M12 3v12m-5-5 5 5 5-5M4 16v3q0 2 2 2h12q2 0 2-2v-3',
 connect:'M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM8 21h8m-4-4v4',
 openPhone:'M6 3h12v18H6zM11 17h2',
 close:'M6 6l12 12M18 6 6 18'
};
function settingsIcon(id){
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
 path.setAttribute('d',settingIcons[id]);svg.append(path);return svg;
}
let newerVersion='';
window.updateBadge=version=>{
 newerVersion=version;
 $('settings').classList.toggle('hasUpdate',!!version);
 const update=$('appUpdate');
 if(update)update.textContent=version?version+' 받기':'앱 업데이트';
};
function showSettings(){
 menu(false);tools(false);
 const dialog=sheet('설정',[]),anchor=$('settings');
 dialog.classList.add('settingsSheet');
 dialog.setAttribute('aria-label','설정');
 const close=dialog.querySelector('.sheetHead button');
 close.setAttribute('aria-label','설정 닫기');close.replaceChildren(settingsIcon('close'));
 const update=btn('앱 업데이트',()=>LibraryApp.checkUpdate(true));
 update.id='appUpdate';close.before(update);updateBadge(newerVersion);LibraryApp.checkUpdate(false);
 anchor.setAttribute('aria-expanded','true');
 const position=()=>{
   const r=anchor.getBoundingClientRect();
   dialog.style.left=Math.max(8,Math.min(innerWidth-8,r.right)-dialog.offsetWidth)+'px';
   dialog.style.top=Math.max(6,Math.min(r.bottom+4,innerHeight-dialog.offsetHeight-8))+'px';
 };
 dialog.addEventListener('close',()=>{
   anchor.setAttribute('aria-expanded','false');window.removeEventListener('resize',position);
 },{once:true});
 let group;
 const section=title=>{
   group=el('div',null,'settingGroup');
   group.setAttribute('role','group');group.setAttribute('aria-label',title);dialog.append(group);
 };
 function row(id,label,handler,detail=''){
   const b=btn('',()=>{dialog.close();handler();});
   b.id=id;
   if(id==='siteMode'){
     const toggle=el('span','','switchTrack');toggle.setAttribute('aria-hidden','true');b.append(toggle);
   }else b.append(settingsIcon(id));
   b.append(el('span',label));
   if(detail)b.append(el('small',detail));
   group.append(b);return b;
 }
 const sites=personalMenus[platform]||[];
 if(sites.length){
   section(labels[platform]);
   for(const [key,title] of sites)row('manage-'+key,title,()=>{
     if(key!=='favorites'&&(!preferPC()||!LibraryApp.paired()))LibraryApp.online(platform,key);
     else openTab(key,true);
   });
   if(platform==='hitomi')row('completeRefresh','전수 갱신',()=>{
      if(confirm('PC의 모든 갱신 대상을 다시 확인할까요?'))refresh('full');
   });
 }
 if(sitePlatforms.includes(platform)){
   const on=preferPC();
   const toggle=row('siteMode','PC 로그인 사용',()=>{
     try{localStorage.setItem('site.'+platform,on?'phone':'pc');}catch{msg('설정을 저장하지 못했습니다.');return;}
     if(siteView()){q='';searchShown=false;reset();enterSite();}
   });
   toggle.setAttribute('role','switch');toggle.setAttribute('aria-checked',String(on));
   row('openPhone','휴대폰 웹에서 열기',()=>LibraryApp.online(platform,siteView()?view:'web'));
 }
 section('보관함');
 row('receipts','받기 요청',showReceipts);
 row('connect','PC 연결',()=>LibraryApp.choosePC(),connectionText());
 position();window.addEventListener('resize',position);
}
function connectionText(){
 return ({online:'연결됨',searching:'다시 연결 중',revoked:'승인 필요',saveFailed:'저장 실패'})[previousLink]||'연결 관리';
}
function renderConnection(){
 $('settings').dataset.state=previousLink;
 const hint=document.querySelector('.settingsSheet #connect small');
 if(hint)hint.textContent=connectionText();
}
let siteCursor=null,siteSession=null;
function siteImage(it,page,thumb){
 const p=new URLSearchParams({platform:it.source,id:it.id,page,generation:it.generation,thumb:thumb?'1':'0'});
 return '/mobile/siteimage?'+p;
}
function siteCard(x,source,generation){
 const it={kind:'site',source,id:x.id,title:x.title||'#'+x.id,artist:x.artist,pages:x.pages,generation,video:x.video};
 if(it.pages)it.cover=siteImage(it,0,true);
 return it;
}
async function pcSitePage(rev){
 const source=platform;
 if(view==='stars'){
   const result=await action({op:'siteStars',platform:source,operation:'list',offset:next});
   return {items:result.items.map(r=>({kind:'site',source,id:r.id,title:r.title||'#'+r.id,start:r.page??0,
     info:r.page==null?'앨범':(r.page+1)+'쪽',bookmark:true})),next:result.next,more:result.next!=null};
 }
 const page=next||1;
 const r=await action({op:'siteBrowse',request:{platform:source,feed:view,page,query:q,cursor:siteCursor}});
 if(rev!==epoch)return;
 if(siteSession!==null&&siteSession!==r.generation){reset();return;}
 siteSession=r.generation;siteCursor=r.cursor;
 const status=$('activity');
 status.replaceChildren();
 const signed=r.status==='signedIn';
 status.append(el('span',signed?'PC 로그인 사용 중':r.status==='signedOut'?'PC 로그아웃 상태':'PC 로그인 확인 필요','siteNote'));
 if(!signed)status.append(btn('휴대폰 웹 열기',()=>LibraryApp.online(source,view),'siteLink'));
 return {items:r.items.map(x=>siteCard(x,source,r.generation)),more:r.more,next:page+1};
}
function siteFallback(){
 if(document.querySelector('.siteFallback'))return;
 const fallback=btn('휴대폰 웹 열기',()=>LibraryApp.online(platform,view),'openSite siteFallback');
 $('activity').replaceChildren(fallback);
}
async function openSiteCard(it,rev){
 if(it.source==='x'&&!it.pages){
   const d=sheet(it.artist||'X',[['휴대폰 웹에서 열기',()=>LibraryApp.work(it.source,it.id)]]);
   d.querySelector('.sheetHead').after(el('p',it.title,'siteCaption'));return;
 }
 if(it.bookmark||it.source==='pinterest'){
   const r=await action({op:'siteBrowse',request:{platform:it.source,feed:'work',query:it.id,page:1}});
   if(epoch!==rev)return null;
   if(!r.items?.[0]||r.items[0].id!==it.id)throw Error('작품을 확인해 주세요.');
   it={...siteCard(r.items[0],it.source,r.generation),start:it.start};
 }
 if(!it.pages){LibraryApp.work(it.source,it.id);return;}
 if(it.start>=it.pages)throw Error('즐겨찾기한 페이지를 찾을 수 없습니다.');
 return {it,pages:Array.from({length:it.pages},(_,page)=>({n:page+1,url:siteImage(it,page,false)}))};
}
function siteControls(it,bar){
 if(it.source==='x')bar.append(el('div',it.title,'siteCaption'));
 else{
   const star=btn('즐겨찾기 확인 중',()=>{}),save=btn('PC 다운로드',async()=>{
     save.disabled=true;
     try{
       const r=await action({op:'platformSave',platform:it.source,id:it.id,requestId:it.transferId??(it.transferId=LibraryApp.requestId()),title:it.title.slice(0,150)});
       if(!r.requestId||!['waiting','queued','saved'].includes(r.state))throw Error('받기 요청에서 확인해 주세요.');
       iconAction(save,'done','접수됨');
     }catch(e){if(save.isConnected){save.disabled=false;alert(e.message);}}
   });
   const update=async (operation,enabled)=>{
     star.disabled=true;
     try{
       const r=await action({op:'siteStars',operation,platform:it.source,id:it.id,enabled});
       if(typeof r.saved!=='boolean')throw Error('즐겨찾기 상태를 확인해 주세요.');
       star.setAttribute('aria-label',r.saved?'작품 즐겨찾기 해제':'작품 즐겨찾기 추가');
       star.setAttribute('aria-pressed',String(r.saved));
       star.onclick=()=>{if(!r.saved||confirm('작품 즐겨찾기를 해제할까요?'))update('set',!r.saved);};
       if(operation==='set'&&view==='stars')starsChanged=true;
     }catch(e){star.setAttribute('aria-label','즐겨찾기 다시 확인');star.onclick=()=>update('state');if(operation==='set'&&star.isConnected)alert(e.message);}
     finally{star.disabled=false;}
   };
   star.className='register';bar.append(iconAction(star,'page','작품 즐겨찾기'),iconAction(save,'save','PC 다운로드'));update('state');
 }
 bar.append(iconAction(btn('',()=>LibraryApp.work(it.source,it.id)),'external','휴대폰 웹에서 열기'));
}
let starsChanged=false;
