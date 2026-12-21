'use strict';
// Reserve one stable slot per action. A saved-state refresh must not resize the toolbar.
const actionPaths={
 album:'M6 4q0-1 1-1h10q1 0 1 1v17l-6-4-6 4Z',
 page:'M12 3l2.8 5.9 6.5.9-4.7 4.6 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.7-4.6 6.5-.9Z',
 artist:'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0',
 group:'M13 8a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0ZM2 20a7.5 6 0 0 1 15 0M16 5a3 3 0 0 1 0 6M18 14q4 1 4 6',
 save:'M12 3v12m-5-5 5 5 5-5M4 16v3q0 2 2 2h12q2 0 2-2v-3',
 done:'m4 12 5 5L20 6',
 external:'M10 5H5q-2 0-2 2v12q0 2 2 2h12q2 0 2-2v-5M14 3h7v7M21 3 10 14'
};
function iconAction(b,icon,label,name=''){
 const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
 const path=document.createElementNS(ns,'path');
 path.setAttribute('d',actionPaths[icon]);svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('aria-hidden','true');
 svg.append(path);b.classList.add('iconAction');b.dataset.icon=icon;
 b.setAttribute('aria-label',label);
 b.replaceChildren(svg,el('span',name?name.replace(/_/g,' '):label,name?'shortName':'sr'));
 return b;
}
function centerTap(){
 if(!$('readerTools').hidden){toggleReaderTools();return;}
 clearTimeout(quietTimer);
 reader.classList.toggle('quiet');
}
function pageJump(generation,n){
 if(reader.hidden||generation!==readerId||!Number.isInteger(n)||n<1||n>items.length)return;
 idx=n-1;show();
}
function openPagePicker(){
 if(reader.hidden||items.length<2)return;
 clearTimeout(quietTimer);
 LibraryApp.pickPage(readerId,idx+1,items.length);
}

// A new edge gesture can request at most one page, even on a short list.
function installPaging(){
 let y=null,last=scrollY,frame=0;
 const check=()=>{
   if(frame)return;
   const rev=epoch;
   frame=requestAnimationFrame(()=>{
     frame=0;
     if(rev!==epoch||busy||!more||!autoPaging()||!$('more').hidden||choosing||!reader.hidden||
        document.hidden||document.querySelector('dialog[open]')||!$('switcher').hidden||!$('tools').hidden)return;
     if($('loadEdge').getBoundingClientRect().top<=innerHeight+32)load();
   });
 };
 window.addEventListener('scroll',()=>{const down=scrollY>last;last=scrollY;if(down)check();},{passive:true});
 window.addEventListener('wheel',e=>{if(e.deltaY>0)check();},{passive:true});
 document.addEventListener('touchstart',e=>{y=e.touches.length===1&&reader.hidden&&!e.target.closest('dialog')?e.touches[0].clientY:null;},{passive:true});
 document.addEventListener('touchmove',e=>{
   if(e.touches.length!==1)y=null;
   if(y!=null&&y-e.touches[0].clientY>24){y=null;check();}
 },{passive:true});
}
function autoPaging(){
 return view==='search'||view==='candidates'||view==='web'&&browsingPC();
}
