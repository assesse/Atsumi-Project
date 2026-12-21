'use strict';
if(!Element.prototype.replaceChildren){
 Element.prototype.replaceChildren=function(...nodes){this.textContent='';this.append(...nodes);};
}
const $=id=>document.getElementById(id);
const grid=$('grid'),reader=$('reader');
const labels={hitomi:'Hitomi',danbooru:'Danbooru',chzzk:'치지직',youtube:'YouTube',soop:'SOOP',pinterest:'Pinterest',pixiv:'pixiv',x:'X'};
const menus={
 hitomi:[['search','온라인 탐색'],['candidates','신규 갱신'],['owned','소장본']],
 chzzk:[['recordings','녹화 상태'],['video','녹화 목록'],['shots','스크린샷']],
 youtube:[['recordings','녹화 상태'],['video','녹화 목록'],['shots','스크린샷']],
 soop:[['recordings','녹화 상태'],['video','녹화 목록'],['shots','스크린샷']],
 x:[['web','피드'],['posts','저장한 글'],['video','저장 미디어']],
 danbooru:[['web','온라인 탐색'],['folder','소장본']],
 pixiv:[['web','온라인 탐색'],['folder','소장본']],
 pinterest:[['web','온라인 탐색'],['folder','소장본']]
};
let platform='hitomi',view='search',q='',epoch=0,busy=false,more=false,next=0,queryId='',folder='',stack=[],timer,poll,readerId=0,items=[],idx=0,opened=null,favKind='artist',sort='recent';
const selectedLanguages=readLanguages();
const views={},requests=new Map();let serial=0;
function el(tag,text,cls){const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;}
function btn(text,on,cls){const e=el('button',text,cls);e.type='button';e.onclick=on;return e;}
function msg(text){$('status').textContent=text;}
function action(a){
 if(!LibraryApp.paired())return Promise.reject(Error('먼저 PC를 연결해 주세요.'));
 const id=++serial;return new Promise((ok,fail)=>{const t=setTimeout(()=>{requests.delete(id);fail(Object.assign(Error('PC 응답이 지연되고 있습니다. 상태를 확인해 주세요.'),{retryable:true}));},100000);
 requests.set(id,v=>{clearTimeout(t);v.error?fail(Object.assign(Error(v.error),{retryable:v.retryable===true})):ok(v);});LibraryApp.action(id,JSON.stringify(a));});
}
window.finishAction=(id,s)=>{const cb=requests.get(id);if(cb){requests.delete(id);cb(JSON.parse(s));}};
async function api(path,signal){
 const r=await fetch(path,{cache:'no-store',signal});const d=await r.json();
 if(!r.ok)throw Object.assign(Error(d.error||'다시 시도해 주세요.'),{offline:r.status===503});
 return d;
}
function mark(p){const i=new Image();i.alt='';i.src=platformIcons[p];return i;}
for(const p of Object.keys(labels)){const b=btn(labels[p],()=>switchTo(p));b.prepend(mark(p));$('switcher').append(b);}
let searchShown=false;
function tools(open){
 const show=open&&!$('tune').hidden;
 $('tools').hidden=!show;
 $('tune').setAttribute('aria-expanded',String(show));
}
function menu(open){
 if(open)tools(false);
 $('switcher').hidden=!open;
 $('banner').setAttribute('aria-expanded',String(open));
}
function searchBar(show,focus=false){
 searchShown=show;
 $('searchbox').hidden=!show||$('searchToggle').hidden;
 $('searchToggle').setAttribute('aria-expanded',String(!$('searchbox').hidden));
 $('searchToggle').classList.toggle('marked',!!q);
 if(focus&&!$('searchbox').hidden)$('query').focus();
}
$('banner').onclick=()=>menu($('switcher').hidden);
$('tune').onclick=()=>{menu(false);tools($('tools').hidden);};
$('searchToggle').onclick=()=>searchBar(!searchShown,true);
$('endSearch').onclick=()=>{
 clearTimeout(timer);
 $('query').value='';
 searchBar(false);
 if(q){q='';reset();}
};
document.addEventListener('click',e=>{
 const outside=!e.target.closest('header');
 if(outside&&(!$('switcher').hidden||!$('tools').hidden)){
   // A tap to dismiss a floating panel must not also open a card beneath it.
   e.preventDefault();e.stopImmediatePropagation();
 }
 if(!e.target.closest('#banner,#switcher'))menu(false);
 if(!e.target.closest('#tune,#tools'))tools(false);
},true);
function enterSite(){if(siteEntry())LibraryApp.online(platform,view);}
function switchTo(p){returnView=null;menu(false);searchShown=false;platform=p;view=views[p]||menus[p][0][0];folder='';stack=[];q='';$('mark').src=platformIcons[p];$('platform').textContent=labels[p];
 $('banner').setAttribute('aria-label',labels[p]+' · 플랫폼 전환');
 [...$('switcher').children].forEach((b,i)=>b.setAttribute('aria-pressed',String(Object.keys(labels)[i]===p)));
 $('tabs').replaceChildren(...menus[p].map(([v,t])=>btn(t,()=>openTab(v))));reset();enterSite();}
function filters(label,options,value,onChange){
 const row=el('div',null,'options');
 row.setAttribute('role','group');row.setAttribute('aria-label',label);
 row.append(el('strong',label));
 for(const [v,text] of options){
   const multi=value instanceof Set;
   const choice=btn(text,()=>{if(multi||v!==value)onChange(v);});
   choice.setAttribute('aria-pressed',String(multi?value.has(v):v===value));
   row.append(choice);
 }
 return row;
}
function configureTools(){
 const box=$('tools'),trigger=$('tune');
 box.replaceChildren();$('activity').replaceChildren();
 const labels={search:'검색 조건',favorites:'즐겨찾기 유형',candidates:'갱신 작업',recordings:'녹화 작업'};
 trigger.hidden=!!stack.length||!labels[view];
 trigger.setAttribute('aria-label',labels[view]||'검색 조건');
 const languageChanged=selectedLanguages.size!==1||!selectedLanguages.has('korean');
 trigger.classList.toggle('marked',((view==='search'||view==='candidates')&&languageChanged)||(view==='search'&&sort!=='recent')||(view==='favorites'&&favKind!=='artist'));
 const paths={recordings:'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0Zm-6 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',candidates:'M20 10a8 8 0 1 0-1.5 7M20 4v6h-6'};
 trigger.querySelector('path').setAttribute('d',paths[view]||'M3 7h4m5 0h9M3 17h9m5 0h4M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Zm5 10a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0Z');
 if(trigger.hidden)return;
 if(view==='search'||view==='candidates'){
   box.append(filters('언어',languageOptions,selectedLanguages,v=>{
     if(!selectedLanguages.delete(v))selectedLanguages.add(v);
     try{localStorage.setItem('hitomi.languages',JSON.stringify([...selectedLanguages]));}catch{}
     reset();tools(true);
   }));
 }
 if(view==='search')box.append(filters('정렬',[['recent','최신순'],['popular_week','주간 인기'],['popular_month','월간 인기'],['random','무작위']],sort,v=>{sort=v;reset();}));
 if(view==='favorites')box.append(filters('즐겨찾기',[['artist','작가·그룹·태그'],['albums','앨범'],['pages','페이지']],favKind,v=>{favKind=v;reset();}));
 if(view==='candidates'){
   box.append(btn('신규 갱신',()=>{tools(false);refresh('incremental');}));
   if(LibraryApp.paired())poll=setTimeout(()=>checkRun(epoch),1000);
 }
 if(view==='recordings')box.append(btn('녹화 시작',()=>{
   tools(false);
   const p=platform;
   const channel=prompt(p==='youtube'?'라이브 방송의 YouTube 영상 ID':p==='soop'?'SOOP 방송국 ID':'치지직 채널 ID');
   if(channel&&channel.trim())record(p,channel.trim(),null,null,true);
 }));
}
function reset(){
 shotTools();
 const streaming=['chzzk','youtube','soop'].includes(platform);
 grid.classList.toggle('films',streaming&&view==='video');
 grid.classList.toggle('photos',streaming&&view==='shots');
 returnToDetail=null;
 clearMarks();cancelOpening();clearSelection();cardItems.clear();$('choose').hidden=true;
 tools(false);
 clearTimeout(timer);clearTimeout(poll);epoch++;offlineRead=false;busy=false;more=true;next=0;queryId='';grid.replaceChildren();msg('');
 siteCursor=null;siteSession=null;candidateRevision=null;starsChanged=false;
 const title=[...menus[platform],...(personalMenus[platform]||[])].find(t=>t[0]===view)[1];
 $('title').textContent=stack[stack.length-1]?.title||title;
 $('parent').hidden=document.querySelector('.heading').hidden=!stack.length&&!returnView;
 $('parent').setAttribute('aria-label',stack.length?'상위 폴더':'돌아가기');
 [...$('tabs').children].forEach((b,i)=>{
    const active=menus[platform][i][0]===view;
    b.classList.toggle('active',active);
    b.setAttribute('aria-pressed',String(active));
    if(active){
       const nav=$('tabs');
       nav.scrollLeft=b.offsetLeft-(nav.clientWidth-b.offsetWidth)/2;
    }
 });
 if($('query').value!==q)$('query').value=q;
 $('query').placeholder=view==='search'?'검색어 · 작가 · 태그':browsingPC()?'작품 검색':'이름으로 검색';
 $('query').maxLength=browsingPC()?120:250;
 $('searchToggle').hidden=siteView()?(!browsingPC()||platform==='x'||view!=='web'):view==='recordings';
 searchBar(searchShown||!!q);
 configureTools();$('more').hidden=true;$('loadSpinner').hidden=true;
 if(siteEntry()){
   const name=view==='stars'?'즐겨찾기 열기':labels[platform]+' '+title+' 열기';
   const b=btn(name,()=>LibraryApp.online(platform,view),'openSite');grid.append(b);return;
 }
 if(!LibraryApp.paired()){
   grid.append(btn('PC 연결',()=>LibraryApp.choosePC(),'openSite'));
   return;
 }
 if((view==='search'||view==='candidates')&&!selectedLanguages.size){
   more=false;msg('표시할 언어를 선택해 주세요.');return;
 }
 load();
}
async function refresh(mode){try{await action({op:'refresh',mode});if(view==='candidates')reset();}catch(e){msg(e.message);}}
let candidateRevision=null;
async function checkRun(rev,wasRunning=false){
 if(epoch!==rev||view!=='candidates')return;
 let running=wasRunning;
 try{
   if(document.hidden||!reader.hidden||choosing||busy||document.querySelector('dialog[open]'))return;
   const {run,revision}=await api('/mobile/run');if(epoch!==rev)return;
   running=run?.state==='running';
   $('activity').textContent=run&&(running||run.state==='failed')?(running?'갱신 중':'실패')+' · '+run.done+' / '+run.total:'';
   if(!reader.hidden||choosing||busy||document.querySelector('dialog[open]'))return;
   if(!running&&(wasRunning||candidateRevision&&revision&&candidateRevision!==revision))reset();
 }catch(e){if(epoch===rev&&offlineRead)msg(e.message);}
 finally{if(epoch===rev)poll=setTimeout(()=>checkRun(rev,running),running?3500:6000);}
}
function route(){
 const p=new URLSearchParams({q,offset:next});
 if(folder){p.set('source',folder);return '/list?'+p;}
 if(view==='search'||view==='candidates')for(const language of selectedLanguages)p.append('lang',language);
 if(view==='search'){p.set('sort',sort);if(queryId){p.set('query',queryId);p.set('page',next);}return '/mobile/search?'+p;}
 if(view==='posts'){p.set('source','XPosts');return '/list?'+p;}
 if(view==='candidates'){if(candidateRevision)p.set('rev',candidateRevision);return '/mobile/candidates?'+p;}
 if(view==='favorites'){p.set('kind',favKind);return '/mobile/'+(favKind==='artist'?'favorites':'bookmarks')+'?'+p;}
 if(view==='shots'){p.set('group',shotSort[platform]||'latest');const bucket=stack[stack.length-1]?.bucket;if(bucket)p.set('bucket',bucket);}
 if(view==='folder'||view==='shots'){const key=view==='shots'?labels[platform]+' 스크린샷':({pixiv:'Pixiv',pinterest:'Pinterest',danbooru:'Danbooru'})[platform];p.set('source',key);return '/mobile/folder?'+p;}
 p.set('source',view==='owned'?'hitomi':({x:'X',chzzk:'chzzk',youtube:'YouTube',soop:'SOOP'})[platform]);return '/list?'+p;
}
let linkRevision=0,offlineRead=false;
async function load(){if(busy||!more)return;const rev=epoch,startedAt=linkRevision;busy=true;offlineRead=false;$('more').disabled=true;
 const loadingTail=autoPaging()&&grid.childElementCount>0;
 if(loadingTail)$('more').hidden=true;
 $('loadSpinner').hidden=!loadingTail;msg(loadingTail?'':'불러오는 중…');
 try{if(view==='recordings'){await records(rev);return;}
 const data=browsingPC()?await pcSitePage(rev):await api(route());if(rev!==epoch)return;
 if(view==='candidates'){
   if(data.changed){reset();return;}
   candidateRevision=data.revision||null;
 }
 queryId=data.query||queryId;next=data.next;more=data.more;
 grid.append(...data.items.map(card));scheduleMarks();$('choose').hidden=!eligibleCards().length;if(choosing)selectionChanged();msg(grid.children.length?'':'표시할 항목이 없습니다.');$('more').textContent='더 보기';$('more').hidden=!more||autoPaging();
 }catch(e){if(rev===epoch){
   offlineRead=!!e.offline;
   if(browsingPC())siteFallback();
   if(offlineRead&&startedAt!==linkRevision){
     // The old endpoint timed out after the new one had already been verified.
     setTimeout(()=>{if(rev===epoch&&offlineRead)load();},0);
   }else{msg(e.message);$('more').textContent='다시 시도';$('more').hidden=false;}
 }}
 finally{if(rev===epoch){busy=false;$('more').disabled=false;$('loadSpinner').hidden=true;}}}
function rowIcon(kind){
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 const symbols={
   liveStar:'m12 3 2.78 5.63L21 9.54l-4.5 4.39 1.06 6.2L12 17.2l-5.56 2.93 1.06-6.2L3 9.54l6.22-.91Z',
   schedule:'M20 12a8 8 0 1 1-16 0 8 8 0 1 1 16 0Z',
   capture:'M3 7a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM16 10l5-3v10l-5-3',
   stop:'M5 5h14v14H5Z',dots:'M5 12h.01M12 12h.01M19 12h.01',
   video:'M9 6l10 6-10 6Z',
   post:'M5 3h14v18H5ZM9 8h6m-6 4h6m-6 4h4',
   target:'M3 11V4h7l11 10-7 7L3 11ZM7 8h.5'
 };
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
 svg.setAttribute('class','glyph');
 path.setAttribute('d',symbols[kind]||'M3 7V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM3 10h18');
   if(kind==='schedule'){
     const circle=document.createElementNS(ns,'circle');
     circle.setAttribute('cx','12');circle.setAttribute('cy','12');circle.setAttribute('r','4.5');
     circle.setAttribute('fill','currentColor');circle.setAttribute('stroke','none');svg.append(circle);
   }
 svg.append(path);return svg;
}
// Artwork for recording cards is an authenticated still, never a video download.
function recordingCard(button,item){
 const photo=item.kind==='image';
 button.classList.add('row',photo?'shotCard':'filmCard');
 const image=el('span',null,'filmFrame'),fallback=rowIcon(photo?'image':'video');
 image.append(fallback);
 const src=item.cover||(photo&&item.url);
 if(src){
   const img=new Image();img.alt='';img.loading='lazy';img.decoding='async';
   img.onerror=()=>img.remove();img.onload=()=>fallback.remove();img.src=src;image.append(img);
 }
 if(!photo&&item.duration){
   const n=Math.trunc(item.duration),pad=d=>String(d).padStart(2,'0');
   image.append(el('span',(n>=3600?Math.floor(n/3600)+':':'')+pad(Math.floor(n/60)%60)+':'+pad(n%60),'runtime'));
 }
 const text=el('span',null,'filmText');
 const heading=photo?item.channel||labels[platform]+' 스크린샷':item.title||item.channel;
 if(!photo&&item.channel&&heading!==item.channel)text.append(el('span',item.channel,'filmOwner'));
 if(photo&&item.caption&&item.caption!==heading)text.append(el('span',heading,'filmOwner'));
 text.append(el('strong',photo&&item.caption||heading));
 const facts=el('span',null,'filmFacts');
 if(item.when)facts.append(el('span',item.when));else if(!photo)facts.append(el('span',item.info||''));
 if(item.bytes){
    const i=item.bytes>=1073741824?3:item.bytes>=1048576?2:item.bytes>=1024?1:0;
    facts.append(el('span',Number((item.bytes/1024**i).toFixed(i===3?2:1))+' '+['B','KB','MB','GB'][i]));
 }
 text.append(facts);
 button.append(image,text);
  return photo&&item.shot?shotTile(button):button;
}
function card(it){
 if(it.kind==='shotFolder')return shotFolder(it);
 const b=btn('',()=>choosing?selectCard(b):openItem(it),'card');cardItems.set(b,it);hold(b,()=>openCardActions(b));const unavailable=({changed:'원본 변경됨',excluded:'제외됨',unavailable:'원본 확인 필요'})[it.reference];
 if(unavailable){b.disabled=true;it={...it,info:unavailable};}
 if((grid.classList.contains('films')&&it.kind==='video')||(grid.classList.contains('photos')&&it.kind==='image'))return recordingCard(b,it);
 const art=it.cover||(it.kind==='image'?it.url:null);
 if(it.kind==='site'&&!art){
   b.classList.add('siteText');
   if(it.info||it.artist)b.append(el('small',it.info||it.artist));
   b.append(el('strong',it.title));return b;
 }
 if(art){const img=new Image();img.alt='';img.className='art';img.loading='lazy';img.src=art;b.append(img);}
 else{b.classList.add('row');b.append(rowIcon(it.kind));}
 const d=el('span',null,'details'),title=el('strong',it.title);
 if(it.galleryId&&['online','album'].includes(it.kind)){
   writeAlbumTitle(title,it);
   if(it.kind==='online'&&it.entry)dimDownloaded(b,true);
 }
 d.append(title);
 if(it.kind==='online'&&(view==='search'||view==='candidates')){
   b.classList.add('compactAlbum');
   const line=el('small',null,'creatorLine'),names=contributors(it);
   paintByline(line,it,{lead:names[0],others:Math.max(0,names.length-1),artists:0,group:false});
   d.append(line);
 }else if(it.artist||it.info)d.append(el('small',[it.artist,it.info].filter(Boolean).join(' · ')));
 b.append(d);return b;
}
let pendingOpen=null;
function cancelOpening(){
 if(!pendingOpen)return false;
 pendingOpen.abort();pendingOpen=null;
 return true;
}
async function openItem(it,detailPages){
 cancelOpening();
 let request;
 const rev=epoch;
 try{
 if(it.kind==='post'){const dialog=el('dialog');dialog.className='savedPost';dialog.append(el('h2',it.info||'저장한 글'),el('p',it.title),btn('닫기',()=>dialog.close()));dialog.onclose=()=>dialog.remove();document.body.append(dialog);dialog.showModal();return;}
 if(it.kind==='target'){returnView=null;view='search';views[platform]=view;q=it.namespace+':'+it.title.split(' ').join('_');reset();return;}
 if(it.kind==='folder'||it.kind==='section'){stack.push({folder,q,title:it.title,searchShown});folder=it.id;q='';searchShown=false;reset();return;}
 if(it.kind==='video'){LibraryApp.play(it.url);return;}
 if(it.kind==='image'){const siblings=eligibleCards().map(b=>cardItems.get(b)).filter(x=>x.kind==='image');readerSequence(siblings,it);return;}
 request=new AbortController();pendingOpen=request;
 let pages=detailPages;
 if(it.kind==='site'){
   const result=await openSiteCard(it,rev);
   if(!result||rev!==epoch||request.signal.aborted)return;
   it=result.it;pages=result.pages;it.startPage=(it.start||0)+1;
 }
 if(!pages&&it.kind==='online'&&it.entry){pages=(await api('/album/'+encodeURIComponent(it.entry),request.signal)).pages;}
 if(it.kind==='online'&&!pages?.length){const detail=await api('/mobile/detail/'+it.galleryId,request.signal);it={...it,...detail};pages=Array.from({length:detail.pages},(_,i)=>({n:i+1,url:'/mobile/image/'+it.galleryId+'/'+(i+1)}));}
 else if(!pages&&it.kind==='album')pages=(await api('/album/'+encodeURIComponent(it.id),request.signal)).pages;
 else if(!pages)pages=[{n:1,url:it.url}];
 if(!pages.length)throw Error('열 수 있는 페이지가 없습니다.');if(it.startPage>0&&!pages.some(x=>x.n===it.startPage))throw Error('즐겨찾기한 페이지를 찾을 수 없습니다.');if(epoch!==rev||request.signal.aborted)return;
 opened=it;items=pages;idx=Math.max(0,pages.findIndex(x=>x.n===it.startPage));enterReader();$('albumName').textContent=it.title;$('readerTools').hidden=true;$('readerMenu').setAttribute('aria-expanded','false');show();
 }catch(e){if(epoch===rev&&!request?.signal.aborted)msg(e.message);}
 finally{if(pendingOpen===request)pendingOpen=null;}
}
let preload;
let quietTimer;
function readerControls(){
 clearTimeout(quietTimer);reader.classList.remove('quiet');
 if(reader.hidden||!$('readerTools').hidden)return;
 quietTimer=setTimeout(()=>reader.classList.add('quiet'),1800);
}
function enterReader(){
 reader.hidden=false;document.body.classList.add('reading');
 LibraryApp.reading(true);pauseMarks();readerControls();
}
function show(){
 reader.classList.toggle('single',items.length<2);
 const n=++readerId,url=items[idx].url;const img=preload?.getAttribute('src')===url?preload:new Image();img.id='page';img.alt='';$('imageRetry').hidden=true;
 img.onerror=()=>{if(n===readerId)$('imageRetry').hidden=false;};if(img.getAttribute('src')!==url)img.src=url;$('page').replaceWith(img);if(img.complete&&!img.naturalWidth)$('imageRetry').hidden=false;
 $('readingProgress').firstElementChild.style.transform='scaleX('+((idx+1)/items.length)+')';
 $('count').setAttribute('aria-label',(idx+1)+' / '+items.length+'쪽, 페이지 이동');
 $('count').textContent=(idx+1)+' / '+items.length;$('prev').disabled=!idx;$('next').disabled=idx===items.length-1;
 preload=null;if(idx+1<items.length){preload=new Image();preload.src=items[idx+1].url;}
 $('saveShot').hidden=!items[idx].shot;
 $('readerMenu').hidden=!opened.galleryId&&opened.kind!=='site';$('albumName').textContent=items[idx].title||opened.title;
 if(!$('readerTools').hidden)renderReaderTools();
}
function renderReaderTools(){
 const bar=$('readerTools');bar.replaceChildren();if(opened?.kind==='site'){siteControls(opened,bar);return;}if(!opened?.galleryId)return;
 mountFavorites(bar,opened,items[idx].n);
 if(opened.kind==='online')bar.append(iconAction(btn('',async e=>{
   const b=e.currentTarget;b.disabled=true;
   try{await submitAlbums([opened]);iconAction(b,'done','접수됨');}
   catch(err){if(b.isConnected&&!reader.hidden&&!bar.hidden)alert(err.message);b.disabled=false;}
 }),'save','PC 다운로드'));
}
function step(d){if(idx+d>=0&&idx+d<items.length){idx+=d;show();}}
window.goBack=()=>{const modal=document.querySelector('dialog[open]');if(modal){if(modal.detailBack)modal.detailBack();else modal.close();return true;}if(!$('switcher').hidden){menu(false);return true;}
 if(!$('tools').hidden){tools(false);return true;}if(cancelOpening())return true;if(!reader.hidden){if(!$('readerTools').hidden){toggleReaderTools();return true;}clearTimeout(quietTimer);reader.hidden=true;LibraryApp.reading(false);readerId++;preload=null;items=[];$('page').removeAttribute('src');document.body.classList.remove('reading');opened=null;$('readerTools').replaceChildren();if(returnToDetail){const resume=returnToDetail;returnToDetail=null;resume();}else if(starsChanged)reset();else scheduleMarks();return true;}
 if(choosing){clearSelection();return true;}
 if(searchShown){searchBar(false);return true;}
 if(stack.length){const old=stack.pop();folder=old.folder;q=old.q;searchShown=old.searchShown;reset();return true;}return closePrivateList();};
async function records(rev){
 const p=platform;
 const d=await api('/mobile/recordings?platform='+p);if(rev!==epoch)return;
 const list=[],seen=new Set(),jobs=new Set();
 for(const r of d.receivers){
   const saved=d.channels.find(c=>c.channelId===r.channel)||(r.job&&d.channels.find(c=>r.job===c.jobId||r.job===c.recordingId));
   if(!r.job&&(!saved||seen.has(saved.channelId)||d.receivers.some(other=>other.job&&other.channel===r.channel)))continue;
   seen.add(saved?.channelId||r.channel);if(r.job)jobs.add(r.job);
   list.push(recordingRow(p,saved,r));
 }
 for(const c of d.channels)if(!seen.has(c.channelId)&&!jobs.has(c.jobId||c.recordingId)
   &&(c.favorite!==false||c.enabled||['recording','stopping','starting','ending'].includes(c.status)))list.push(recordingRow(p,c,null));
 grid.replaceChildren(...list);msg(list.length?'':'등록된 녹화 채널이 없습니다.');more=false;$('more').hidden=true;clearTimeout(poll);poll=setTimeout(()=>{if(epoch===rev){more=true;load();}},6000);
}
async function record(p,channel,key,job,enabled){if(!confirm(enabled?'PC에서 이 방송의 녹화를 시작할까요?':'현재까지 녹화한 내용을 저장하고 중지할까요?'))return;
 msg(enabled?'녹화 시작 요청 중…':'녹화 중지 요청 중…');try{await action({op:'record',platform:p,channel,key,job,enabled,confirmed:true});if(platform===p&&view==='recordings')reset();}catch(e){msg(e.message);}}
$('searchbox').onsubmit=e=>{e.preventDefault();q=$('query').value.trim();$('query').blur();reset();};$('query').oninput=()=>{if(view==='search'||siteView())return;clearTimeout(timer);timer=setTimeout(()=>{q=$('query').value.trim();reset();},350);};
$('saveShot').onclick=()=>{if(items[idx]?.shot)saveShots([items[idx]]);};
$('parent').onclick=$('close').onclick=goBack;$('prev').onclick=()=>step(-1);$('next').onclick=()=>step(1);$('imageRetry').onclick=show;
installPaging();installReadingGestures();$('readerMenu').onclick=toggleReaderTools;$('count').onclick=openPagePicker;
$('settings').onclick=showSettings;$('choose').onclick=()=>choosing?clearSelection():selectionChanged();
$('endSelection').onclick=clearSelection;$('selectionActions').onclick=batchActions;
$('selectAll').onclick=()=>{const all=eligibleCards();if(selectedCards.size===all.length)selectedCards.clear();else all.forEach(b=>selectedCards.add(b));selectionChanged();};
let previousLink='idle';
window.linkState=state=>{
 const restored=state==='online'&&previousLink!=='online';
 if(restored){linkRevision++;scheduleMarks();}
 previousLink=state;
 renderConnection();
 if(state==='revoked'&&siteView()){
   if(!reader.hidden){$('readerTools').hidden=true;goBack();}
   reset();return;
 }
 if(state==='revoked')msg('PC 연결 승인이 필요합니다.');
 if(restored&&offlineRead&&!busy)load();
 if(restored&&$('page').naturalWidth===0&&!reader.hidden&&$('page').getAttribute('src'))$('page').src=$('page').src;
};
$('more').onclick=load;switchTo('hitomi');

