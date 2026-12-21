'use strict';
// Only the language choice is persisted on the phone. PC registrations remain the source of truth.
// Match PC splitGalleryTitle. Only the display strings are changed, never the source title.
function displayTitles(it){
 const marker=/[\[(（【]?\s*\bdecensored\b\s*[\])）】]?/ig;
 let edition=false;
 const parts=[...it.title.trim().split(/[|｜]/),it.subtitle||'']
   .map(p=>p.replace(marker,()=>{edition=true;return ' ';}).replace(/\s+/g,' ').trim())
   .filter((s,i,a)=>s&&a.indexOf(s)===i);
 let primary=parts.find(s=>/\p{Script=Hangul}/u.test(s))||parts[0]||'';
 let secondary=parts.filter(s=>s!==primary).join(' · ');
 if(edition){
   if(/\p{Script=Hangul}/u.test(primary))secondary=('(decensored) '+secondary).trim();
   else primary=('(decensored) '+primary).trim();
 }
 return {primary,secondary};
}
function writeAlbumTitle(node,it){
 const {primary,secondary}=displayTitles(it);
 node.classList.add('albumTitle');
 node.setAttribute('aria-label',it.title);
 node.replaceChildren(el('span',primary));
 if(secondary)node.append(el('span',secondary,'secondaryTitle'));
 return node;
}
function dimDownloaded(container,on){
 if(!container)return;
 container.classList.toggle('downloaded',!!on);
 if(on)container.dataset.status='다운로드 완료';else delete container.dataset.status;
}
const languageOptions=[['korean','한국어'],['japanese','일본어'],['english','영어'],['chinese','중국어']];
const languageNames=Object.fromEntries(languageOptions);
function readLanguages(){
 try{
   const values=JSON.parse(localStorage.getItem('hitomi.languages'));
   if(Array.isArray(values))return new Set(values.filter(k=>typeof k==='string'&&Object.hasOwnProperty.call(languageNames,k)));
 }catch{}
 return new Set(['korean']);
}
const metadataName=s=>String(s||'').trim().toLowerCase().replace(/\s+/g,' ');
const artistName=s=>metadataName(s).replace(/\\_/g,'_').replace(/[\s_]+/g,'_');
const unknownArtists=new Set(['','unknown_artist','unknown','알_수_없는_작가','작가_정보_없음','정보_불러오는_중']);
function contributors(it){
 const known=(it.artists||[]).filter(n=>!unknownArtists.has(artistName(n)));
 const names=new Map();
 for(const name of known.length?known:[it.artist]){
   const id=artistName(name);
   if(!unknownArtists.has(id)&&!names.has(id))names.set(id,name.trim());
 }
 return [...names.values()];
}
function favoriteKey(ns,name){return ns==='tag'?metadataName(name):artistName(name);}
function keyIndex(keys){
 const index={artist:new Map(),group:new Map(),tag:new Map()};
 for(const {namespace:ns,value} of keys)index[ns].set(favoriteKey(ns,value),value);
 return index;
}
function matches(it,index,album){
 const names=contributors(it);
 const favorites=names.filter(n=>index.artist.has(artistName(n)));
 return {
   tags:(it.tags||[]).filter(t=>index.tag.has(metadataName(t))).length,
   artists:favorites.length,lead:favorites[0]||names[0],others:Math.max(0,names.length-1),
   group:!!it.group&&index.group.has(favoriteKey('group',it.group)),album
 };
}
// Keep the PC compact byline order. A group can be registered independently of every contributor.
function paintByline(row,it,state){
 row.replaceChildren();
 const add=(kind,name,registered)=>{
   const text=name.replace(/_/g,' ');
   const part=el('span',null,kind+(registered?' favorite':''));
   const others=kind==='artist'&&state.others?'외 '+state.others+'명':'';
   part.setAttribute('aria-label',(kind==='artist'?'작가 ':'그룹 ')+text+(registered?', 즐겨찾기':'')+(others?', '+others:''));
   if(registered){
     const star=el('span','★','creatorStar');star.setAttribute('aria-hidden','true');part.append(star);
   }
   part.append(el('span',kind==='group'?'그룹 · '+text:text,'creatorName'));
   if(others)part.append(el('span',others,'otherArtists'));
   row.append(part);
 };
 if(state.lead)add('artist',state.lead,state.artists>0);
 if(it.group&&(!state.lead||state.group))add('group',it.group,state.group);
 if(!row.childElementCount)row.textContent='작가·그룹 정보 없음';
}
const paintedCards=new WeakMap();
function paintBadge(button,it,index,album){
 // Equal counts can belong to different co-authors when the PC changes its registrations.
 const previous=paintedCards.get(button);
 if(previous?.index===index&&previous.album===album)return;
 const state=matches(it,index,album);
 const {tags,artists,group}=state;
 button.dataset.marks=[tags,artists,group,album].join('/');
 paintByline(button.querySelector('.creatorLine'),it,state);
 paintedCards.set(button,{index,album});
 button.querySelector('.marks')?.remove();
 if(!tags&&!album)return;
 const bar=el('span',null,'marks');
 if(album){
   const part=el('span',null,'albumMark');
   part.setAttribute('role','img');part.setAttribute('aria-label','앨범 즐겨찾기');
   const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
   const shape=document.createElementNS(svg.namespaceURI,'path');
   shape.setAttribute('d','M6 4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v17l-6-4-6 4Z');
   svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
   svg.append(shape);part.append(svg);bar.append(part);
 }
 if(tags){
   const count=el('span',null,'tagMark'),star=el('span','★');
   star.setAttribute('aria-hidden','true');count.setAttribute('role','note');
   count.setAttribute('aria-label','즐겨찾기 태그 '+tags+'개');
   count.append(star,el('b',String(tags)));bar.append(count);
 }
 button.append(bar);
}
let markIndex=null,markRevision='',markTimer,markRequest,markMenu=null,writingMark=false;
function pauseMarks(){
 clearTimeout(markTimer);markRequest?.abort();markRequest=null;markMenu=null;
}
function clearMarks(){pauseMarks();markIndex=null;markRevision='';}
function scheduleMarks(delay=0){
 clearTimeout(markTimer);
 if(!writingMark&&!document.hidden)markTimer=setTimeout(refreshMarks,delay);
}
function activeMenu(){
 if(!markMenu?.bar.isConnected)return null;
 const dialog=markMenu.bar.closest('dialog');
 return (dialog?dialog.open:!reader.hidden&&!$('readerTools').hidden)?markMenu:null;
}
async function readMarks(ids,page,signal){
 const p=new URLSearchParams({ids:ids.join(','),page,rev:markRevision});
 const saved=await api('/mobile/marks?'+p,signal);
 if(signal.aborted)throw Error('조회 취소');
 if(saved.keys){markIndex=keyIndex(saved.keys);markRevision=saved.revision;}
 if(!markIndex||saved.revision!==markRevision)throw Error('즐겨찾기 다시 확인 중');
 return saved;
}
async function refreshMarks(){
 if(document.hidden||writingMark||!LibraryApp.paired())return;
 const menu=activeMenu(),visible=[];
 if(!menu){
   if(!reader.hidden||platform!=='hitomi'||!['search','candidates','favorites'].includes(view))return;
   for(const [button,it] of cardItems){
     if(it.kind!=='online'||!button.isConnected)continue;
     const r=button.getBoundingClientRect();
     if(r.bottom>=-100&&r.top<innerHeight+100)visible.push([button,it]);
   }
   if(!visible.length)return;
 }
 markRequest?.abort();
 const request=markRequest=new AbortController();
 try{
   if(menu){
     const ids=[menu.it.galleryId,...(menu.related||[]).map(link=>link.id)];
     const saved=await readMarks([...new Set(ids)],menu.page,request.signal);
     if(markRequest===request&&menu===activeMenu())paintMenu(menu,saved);
   }else{
     for(let start=0;start<visible.length;start+=96){
       const group=visible.slice(start,start+96);
       const saved=await readMarks(group.map(([,it])=>it.galleryId),0,request.signal);
       if(request!==markRequest)return;
       const albums=new Set(saved.albums);
       const downloaded=new Set(saved.downloaded||[]);
       for(const [button,it] of group){
         dimDownloaded(button,it.entry||downloaded.has(it.galleryId));
         if(button.classList.contains('compactAlbum'))paintBadge(button,it,markIndex,albums.has(it.galleryId));
       }
     }
   }
 }catch(e){
   if(!request.signal.aborted&&menu===activeMenu()&&menu)menu.error.textContent='즐겨찾기 확인 대기';
 }finally{
   if(request===markRequest){markRequest=null;scheduleMarks(4000);}
 }
}
window.addEventListener('scroll',()=>{if(!activeMenu()&&reader.hidden)scheduleMarks(100);},{passive:true});
window.addEventListener('focus',()=>scheduleMarks());
document.addEventListener('visibilitychange',()=>{
 if(document.hidden){clearTimeout(markTimer);markRequest?.abort();}
 else scheduleMarks();
});

function savedValue(menu,field,saved){
 if(field.ns==='album')return saved.albums.includes(menu.it.galleryId);
 if(field.ns==='page')return saved.pageSaved;
 return markIndex[field.ns].has(favoriteKey(field.ns,field.name));
}
function paintMenu(menu,saved){
 menu.error.textContent='';
 const downloaded=new Set(saved.downloaded||[]);
 dimDownloaded(menu.cover,menu.it.kind==='album'||menu.it.entry||downloaded.has(menu.it.galleryId));
 for(const {row,id} of menu.related||[]){
   row.updateMarks(markIndex,saved.albums.includes(id));
   if(saved.downloaded)dimDownloaded(row,downloaded.has(id));
 }
 for(const field of menu.fields){
   const b=field.button,on=savedValue(menu,field,saved);
   b.dataset.saved=on?'1':'0';b.disabled=false;
   b.setAttribute('aria-pressed',String(on));
   if(b.classList.contains('iconAction')){
     b.setAttribute('aria-label',field.label+' 즐겨찾기 '+(on?'해제':'추가'));
   }else b.textContent=field.label+(on?' ★':field.ns==='tag'?'':' ☆');
 }
 menu.afterLayout?.();menu.afterLayout=null;
}
async function changeFavorite(menu,field){
 if(writingMark||menu!==activeMenu())return;
 writingMark=true;clearTimeout(markTimer);markRequest?.abort();
 const request=markRequest=new AbortController(),it=menu.it;
 for(const f of menu.fields)f.button.disabled=true;
 try{
   const saved=await readMarks([it.galleryId],menu.page,request.signal);
   if(menu!==activeMenu())return;
   const has=savedValue(menu,field,saved),ns=field.ns;
   if(has!==(field.button.dataset.saved==='1'))return; // PC changed since this button was drawn.
   if(ns==='album'||ns==='page'){
     const page=ns==='album'?0:menu.page;
     await action({op:'bookmark',gallery:it.galleryId,page,enabled:!has,
       snapshot:{title:it.title,artist:it.artist||'',artists:it.artists||[],language:it.language||'',pages:Math.max(Number(it.pages)||0,page,menu.lastPage)}});
   }else{
     if(!confirm(field.label+' 즐겨찾기'+(has?' 해제':' 추가')+'할까요?'))return;
     // Remove the exact stored spelling even if the artist byline used an alias.
     const value=markIndex[ns].get(favoriteKey(ns,field.name))||field.name;
     await action({op:'favorite',key:{namespace:ns,value},enabled:!has});
   }
 }catch(e){if(menu===activeMenu()&&!request.signal.aborted)alert(e.message);}
 finally{writingMark=false;scheduleMarks();}
}
function mountFavorites(bar,it,page=0,closeButton=null){
 pauseMarks();
 const menu=markMenu={bar,it,page,lastPage:page?items[items.length-1].n:0,fields:[],error:el('small',null,'markError')};
 function add(ns,name,label,target=bar){
   const field={ns,name,label};
   const b=field.button=btn(label,()=>changeFavorite(menu,field),'register');
   b.dataset.ns=ns;b.disabled=true;menu.fields.push(field);
   if(page||ns==='album')iconAction(b,ns,label+' 즐겨찾기',name);
   if(ns==='album'&&closeButton)closeButton.before(b);else target.append(b);
 }
 add('album','','앨범');
 if(page)add('page','','페이지');
 for(const name of contributors(it))add('artist',name,'작가 · '+name.replace(/_/g,' '));
 if(it.group)add('group',it.group,'그룹 · '+it.group.replace(/_/g,' '));
 bar.append(menu.error);
 if(!page&&it.tags?.length){
   const row=el('div',null,'detailTags');
   for(const tag of it.tags)add('tag',tag,tag.replace(/_/g,' '),row);
   bar.append(row);
 }
 scheduleMarks();
}

