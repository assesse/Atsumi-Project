'use strict';
// The same languagePresentation assets and bottom-left flag position as desktop.
const detailFlags={korean:'bundled/kr.png',japanese:'bundled/jp.png',english:'bundled/us.png',chinese:'cn.svg'};
const pageBatch=9;
let returnToDetail=null;
function detailImage(url,lazy=false){
 const image=new Image();
 image.alt='';image.decoding='async';
 if(lazy)image.loading='lazy';
 image.onerror=()=>image.classList.add('unavailable');
 image.src=url;
 return image;
}
function detailFlag(it){
 const path=detailFlags[it.language];
 if(!path)return null;
 const image=detailImage('/flags/'+path);
 image.className='detailFlag';image.alt=languageNames[it.language];return image;
}
function pageThumb(it,n){
 return '/mobile/preview/'+it.galleryId+'/'+n;
}
function detailArrow(label,left,handler){
 const b=btn('',handler,'detailArrow');
 b.setAttribute('aria-label',label);
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg'),path=document.createElementNS(ns,'path');
 svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
 path.setAttribute('d',left?'M15 5l-7 7 7 7':'M9 5l7 7-7 7');
 svg.append(path);b.append(svg);return b;
}
function detailPreview(list,frame,read){
 const section=el('section',null,'detailPreviews'),grid=el('div',null,'previewGrid');
 const bar=el('div',null,'previewBar'),range=el('span');
 range.setAttribute('aria-live','polite');
 const prev=detailArrow('이전 미리보기 묶음',true,()=>render(frame.offset-pageBatch));
 const next=detailArrow('다음 미리보기 묶음',false,()=>render(frame.offset+pageBatch));
 bar.append(el('strong','미리보기'),range,prev,next);section.append(bar,grid);
 function render(start){
   if(start<0||start>=list.length)return;
   frame.offset=start;
   const batch=list.slice(start,start+pageBatch),from=batch[0].n,to=batch[batch.length-1].n;
   range.textContent=(from===to?from:from+'–'+to)+'쪽';
   prev.disabled=start===0;next.disabled=start+batch.length>=list.length;
   grid.replaceChildren();
   for(const page of batch){
     const b=btn('',()=>read(page.n),'previewPage');
     b.setAttribute('aria-label',page.n+'쪽 열기');
     b.append(detailImage(page.url,true),el('span',String(page.n)));
     grid.append(b);
   }
 }
 let swipe;
 grid.addEventListener('touchstart',e=>{swipe=e.touches.length===1?e.touches[0]:null;},{passive:true});
 grid.addEventListener('touchcancel',()=>{swipe=null;});
 grid.addEventListener('touchend',e=>{
   if(!swipe)return;
   const up=e.changedTouches[0],dx=up.clientX-swipe.clientX,dy=up.clientY-swipe.clientY;swipe=null;
   if(Math.abs(dx)<46||Math.abs(dx)<Math.abs(dy)*1.6)return;
   if(e.cancelable)e.preventDefault();
   render(frame.offset+(dx<0?pageBatch:-pageBatch));
 },{passive:false});
 render(frame.offset<list.length?frame.offset:0);return section;
}
function processingLabel(p){
 if(!p)return '';
 if(p.exclusion)return p.exclusion==='duplicate'?'중복 제외':'제외됨';
 const state=({completed:'다운로드 완료',queued:'다운로드 대기',downloading:'다운로드 중',paused:'일시정지',failed:'다운로드 실패',review_required:'검토 필요',quarantined:'격리됨',cancelled:'취소됨'})[p.state];
 return [state,p.duplicates?'중복 후보 '+p.duplicates:''].filter(Boolean).join(' · ');
}
function relatedCard(it,read,inspect){
 const row=el('article',null,'relatedCard'),open=btn('',read,'relatedRead'),media=el('span',null,'relatedCover');
 open.setAttribute('aria-label',it.title+' 열기');
 media.append(detailImage(it.cover,true));
 const flag=detailFlag(it);if(flag)media.append(flag);
 const state=processingLabel(it.processing);
 if(it.processing?.exclusion)row.classList.add('isExcluded');
 const copy=el('span',null,'relatedInfo'),byline=el('span',null,'relatedByline'),tags=el('span',null,'relatedTags');
 const meta=el('span',null,'relatedMeta');
 dimDownloaded(row,it.processing?.state==='completed');
 copy.append(writeAlbumTitle(el('strong'),it),byline,tags,meta);
 if(state)copy.append(el('span',state,'relatedState'));
 open.append(media,copy);hold(open,inspect);
 const more=detailArrow(it.title+' 상세 보기',false,inspect);
 row.append(open,more);
 let previousIndex,previousSaved;
 row.updateMarks=(index,saved)=>{
   if(previousIndex===index&&previousSaved===saved)return;
   previousIndex=index;previousSaved=saved;
   byline.replaceChildren();tags.replaceChildren();
   const add=(target,ns,value)=>{
     const registered=!!index?.[ns].has(favoriteKey(ns,value));
     const label=(registered?'★ ':'')+(ns==='group'?'그룹 · ':'')+value.replace(/_/g,' ');
     target.append(el('span',label,registered?'favorite':''));
   };
   for(const name of contributors(it))add(byline,'artist',name);
   if(it.group)add(byline,'group',it.group);
   const list=[...(it.tags||[])];
   if(index)list.sort((a,b)=>Number(index.tag.has(metadataName(b)))-Number(index.tag.has(metadataName(a))));
   for(const tag of list.slice(0,4))add(tags,'tag',tag);
   meta.textContent=(saved?'★ 앨범 · ':'')+'#'+it.galleryId+' · '+it.pages+'쪽';
 };
 row.updateMarks(markIndex,false);
 return row;
}

// Keep data and the position of each visited detail, never the old modal or its requests.
function albumDetail(it,button,parent=null){
 return {it,button,parent,offset:0,top:0,expanded:false};
}
function showAlbumDetails(frame){
 const {it,button,parent}=frame,origin=epoch;
 const dialog=sheet(it.title,[]),head=dialog.querySelector('.sheetHead');
 const section=el('section',null,'albumDetail'),actions=el('div',null,'albumActions');
 const controller=new AbortController(),signal=controller.signal;
 const current=()=>dialog.open&&origin===epoch&&!signal.aborted;
 const error=el('small',null,'detailError');
 dialog.classList.add('albumSheet');
 writeAlbumTitle(head.querySelector('strong'),it);
 dialog.setAttribute('aria-label',it.title+' 상세');
 dialog.append(section,error,actions);
 const close=head.querySelector('button');
 close.setAttribute('aria-label','상세 닫기');close.replaceChildren(settingsIcon('close'));
 const save=()=>{frame.top=section.scrollTop;};
 const visit=next=>{if(current()){save();dialog.close();showAlbumDetails(next);}};
 if(parent){
   dialog.detailBack=()=>visit(parent);
   head.prepend(detailArrow('이전 앨범 상세',true,dialog.detailBack));
   dialog.addEventListener('cancel',e=>{e.preventDefault();dialog.detailBack();});
 }
 dialog.addEventListener('close',()=>{
   controller.abort();
   if(markMenu?.bar.closest('dialog')===dialog)pauseMarks();
   scheduleMarks();
 },{once:true});
 function read(item,n,local){
   if(!current())return;
   save();
   returnToDetail=()=>{if(origin===epoch&&button.isConnected)showAlbumDetails(frame);};
   const pages=local||Array.from({length:item.pages},(_,i)=>({n:i+1,url:'/mobile/image/'+item.galleryId+'/'+(i+1)}));
   if(!pages.some(p=>p.n===n)){returnToDetail=null;error.textContent='이 페이지를 열 수 없습니다.';return;}
   dialog.close();openItem({...item,startPage:n},pages);
 }
 const take=handler=>async()=>{dialog.close();try{await handler();}catch(e){msg(e.message);}};
 const open=btn('열기',()=>read(it,it.startPage&&(!frame.local||frame.local.some(p=>p.n===it.startPage))?it.startPage:frame.first,frame.local));
 open.disabled=true;actions.append(open);
 if(!parent)actions.append(btn('여러 개 선택',take(()=>selectCard(button))));
 if(it.kind==='online')actions.append(btn('PC 다운로드',take(()=>submitAlbums([it]))));
 actions.append(btn('제목 복사',take(()=>copyTitles([it]))));
 const links=[],covers=el('section',null,'detailRelated'),other=el('section',null,'detailOther');
 function addList(container,list,title){
   const bar=el('div',null,'relatedHeading');
   bar.append(el('strong',title),el('span',list.length+'개'));
   container.replaceChildren(bar);
   if(!list.length){container.append(el('p','표시할 앨범이 없습니다.'));return;}
   for(const rel of list){
     const row=relatedCard(rel,()=>read(rel,1),()=>visit(albumDetail(rel,button,frame)));
     links.push({row,id:rel.galleryId});container.append(row);
   }
   scheduleMarks();
 }
 async function loadList(container,kind,url,title){
   if(frame[kind]){addList(container,frame[kind],title);return;}
   container.replaceChildren(el('p',title+' 불러오는 중…'));
   try{
     const result=await api(url,signal);
     if(!current())return;
     frame[kind]=result.items.filter(x=>x.galleryId!==it.galleryId);
     addList(container,frame[kind],title);
   }catch{
     if(current())container.replaceChildren(btn(title+' 다시 시도',()=>loadList(container,kind,url,title),'loadRelated'));
   }
 }
 function draw(){
   const local=frame.local;
   frame.first=local?.[0].n||1;open.disabled=false;
   const pages=local||Array.from({length:it.pages},(_,i)=>({n:i+1,url:pageThumb(it,i+1)}));
   const media=el('div',null,'detailMedia'),hero=btn('',()=>read(it,frame.first,local),'detailCover');
   hero.setAttribute('aria-label',frame.first+'쪽 열기');
   const image=detailImage(local?.[0].url||it.cover||pages[0].url);
   if(!local)image.addEventListener('error',()=>{image.classList.remove('unavailable');image.src=pages[0].url;},{once:true});
   hero.append(image);
   const flag=detailFlag(it);if(flag)hero.append(flag);
   const facts=el('div',null,'detailFacts'),controls=el('div',null,'detailFavorites');
   const count=local&&it.pages>pages.length?pages.length+'/'+it.pages:pages.length;
   facts.append(el('strong','#'+it.galleryId+' · '+count+'쪽'),controls);
   media.append(hero,facts);section.replaceChildren(media);
   mountFavorites(controls,it,0,close);
   const menu=markMenu;
   menu.related=links;menu.cover=hero;
   dimDownloaded(hero,local||button.classList.contains('downloaded')&&!parent||it.processing?.state==='completed');
   const tags=controls.querySelector('.detailTags');
   if(tags&&tags.children.length>6){
     const more=btn('',()=>{frame.expanded=!frame.expanded;expand();},'moreTags');
     function expand(){
       for(const tag of [...tags.children].slice(6))tag.hidden=!frame.expanded;
       more.textContent=frame.expanded?'태그 접기':'+'+(tags.children.length-6)+'개 더 보기';
       more.setAttribute('aria-expanded',String(frame.expanded));
     }
     expand();controls.append(more);
   }
   for(const [label,values] of [['시리즈',it.series],['캐릭터',it.characters]]){
     if(values?.length)facts.append(el('small',label+' · '+values.join(', ').replace(/_/g,' ')));
   }
   if(pages.length>1)section.append(detailPreview(pages.slice(1),frame,(n)=>read(it,n,local)));
   section.append(covers,other);
   const related=()=>loadList(covers,'relatedRows','/mobile/related/'+it.galleryId,'관련 갤러리');
   if(local&&!frame.relatedRows)covers.append(btn('관련 갤러리 보기',related,'loadRelated'));
   else related();
   const source=contributors(it)[0],ns=source?'artist':'group',name=source||it.group;
   if(name){
     const title=source?'같은 작가의 앨범':'같은 그룹의 앨범';
     const others=()=>{
       const params=new URLSearchParams({q:ns+':'+name.trim().replace(/\s+/g,'_'),sort:'recent'});
       for(const lang of selectedLanguages)params.append('lang',lang);
       if(!selectedLanguages.size)params.append('lang','');
       loadList(other,'others','/mobile/search?'+params,title);
     };
     if(frame.others)others();else other.append(btn(title,others,'loadRelated'));
   }
   if(frame.top){
     // Registration labels and related badges can change the height once after opening.
     section.scrollTop=frame.top;
     menu.afterLayout=()=>{section.scrollTop=frame.top;};
     const cancelRestore=()=>{menu.afterLayout=null;};
     for(const event of ['pointerdown','wheel','keydown'])section.addEventListener(event,cancelRestore,{once:true,passive:true});
   }
 }
 async function prepare(){
   try{
     if((it.kind==='album'||it.entry)&&!frame.local){
       const r=await api('/album/'+encodeURIComponent(it.entry||it.id)+'?info=1',signal);
       if(!current())return;
       if(!r.pages?.length)throw Error('열 수 있는 페이지가 없습니다.');
       frame.local=r.pages;
       if(r.info)Object.assign(it,r.info);
       it.pages=Math.max(it.pages||0,frame.local[frame.local.length-1].n);
     }else if(!frame.local&&(!it.pages||!Array.isArray(it.tags))){
       const d=await api('/mobile/detail/'+it.galleryId,signal);
       if(!current())return;Object.assign(it,d);
     }
     if(!it.pages)throw Error('페이지 정보를 찾을 수 없습니다.');
     if(current())draw();
   }catch(e){
     if(!current())return;
     if(it.pages&&!it.entry&&it.kind==='online'){error.textContent='추가 정보를 확인하지 못했습니다.';draw();}
     else section.replaceChildren(btn('상세 정보 다시 시도',prepare,'loadRelated'));
   }
 }
 section.append(el('p','불러오는 중…'));prepare();
}
