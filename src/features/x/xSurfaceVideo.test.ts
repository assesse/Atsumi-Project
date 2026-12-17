import {afterEach,expect,it,vi} from 'vitest';
import script from '../../../src-tauri/src/x_surface_video.js?raw';
type Handler=(e:Record<string,unknown>)=>void;
function setup(full=false) {
 const doc=new DOMParser().parseFromString('<body><div data-testid="videoPlayer" id="one"><div data-testid="videoComponent"><video id="v1"></video><div id="background"></div><a href="/source/status/123456" id="source">Source</a><button aria-label="Pause" id="pause"></button><button aria-label="Play" id="play"></button><button aria-label="Fullscreen" id="full"></button><div role="slider" id="slider"></div></div></div><input id="editing"><button id="other">Other</button></body>','text/html');
 const handlers:Record<string,Handler[]>={};
 const original=doc.addEventListener.bind(doc);
 vi.spyOn(doc,'addEventListener').mockImplementation(((name:string,handler:EventListener,options?:boolean)=>{(handlers[name]??=[]).push(handler as unknown as Handler);original(name,handler,options);}) as typeof doc.addEventListener);
 vi.spyOn(window,'addEventListener').mockImplementation(((name:string,handler:EventListener)=>{(handlers[name]??=[]).push(handler as unknown as Handler);}) as typeof window.addEventListener);
 const location={hostname:'x.com',protocol:'https:',pathname:full?'/author/status/123456/mediaviewer':'/home'};
 Object.defineProperty(location,'href',{get:()=>location.protocol+'//'+location.hostname+location.pathname});
 const allowed={value:true};const claim=vi.fn(()=>allowed.value);
 const api={videoInteractionReady:()=>allowed.value,videoInput:claim,sourceMediaViewerAvailable:()=>true,videoPostPath:()=>'/author/status/123456',videoSourceTarget:(n:Element)=>n.closest('a')};
 Object.defineProperty(window,'__atsumiXSurface',{value:api,configurable:true});
 const media={time:10,paused:false,muted:false,volume:.5};
 const video=doc.querySelector('video')!;
 Object.defineProperties(video,{currentTime:{get:()=>media.time,set:v=>media.time=v},duration:{value:60,configurable:true},paused:{get:()=>media.paused},ended:{value:false},muted:{get:()=>media.muted,set:v=>media.muted=v},volume:{get:()=>media.volume,set:v=>media.volume=v}});
 const pause=vi.fn(()=>{media.paused=true;});const play=vi.fn(()=>{media.paused=false;});
 doc.querySelector('#pause')!.addEventListener('click',pause);doc.querySelector('#play')!.addEventListener('click',play);
 for(const el of doc.querySelectorAll('*'))vi.spyOn(el,'getBoundingClientRect').mockReturnValue({x:0,y:0,top:0,left:0,right:500,bottom:400,width:500,height:400,toJSON:()=>({})});
 const hit=vi.fn<()=>Element|null>(()=>doc.querySelector('#background'));
 Object.defineProperty(doc,'elementFromPoint',{value:hit});
 new Function('window','document','location','getComputedStyle','innerWidth','innerHeight',script.replace('__ATSUMI_X_VIDEO__','{}'))(window,doc,location,(el:HTMLElement)=>({display:el.hidden?'none':'block',visibility:'visible',opacity:'1'}),900,700);
 const fire=(type:string,selector='#background',extra:Record<string,unknown>={})=>{
   const event={type,isTrusted:true,defaultPrevented:false,button:0,target:doc.querySelector(selector),preventDefault:vi.fn(),stopImmediatePropagation:vi.fn(),...extra};
   handlers[type]?.forEach(handler=>handler(event));return event;
 };
 return {doc,video,media,api,claim,hit,location,fire,pause,play,allowed};
}
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();delete (window as unknown as Record<string,unknown>).__atsumiXSurface;delete (window as unknown as Record<string,unknown>).__atsumiXVideo;});
it('toggles inline playback without running the native background route',()=>{
 const a=setup(),navigate=vi.fn();a.doc.querySelector('#background')!.addEventListener('click',navigate);
 expect(a.fire('mousedown').preventDefault).toHaveBeenCalledOnce();expect(a.fire('mouseup').preventDefault).toHaveBeenCalledOnce();
 expect(a.fire('click').preventDefault).toHaveBeenCalledOnce();expect(a.pause).toHaveBeenCalledOnce();expect(a.location.pathname).toBe('/home');expect(navigate).not.toHaveBeenCalled();
 a.fire('click');expect(a.play).toHaveBeenCalledOnce();
});
it('keeps source links, progress, play controls and untrusted/modified clicks untouched',()=>{
 const a=setup();
 for(const selector of ['#source','#slider','#play','#full','#editing'])if(selector!=='#full')expect(a.fire('click',selector).preventDefault).not.toHaveBeenCalled();
 for(const extra of [{isTrusted:false},{ctrlKey:true},{shiftKey:true},{altKey:true},{button:2}])expect(a.fire('click','#background',extra).preventDefault).not.toHaveBeenCalled();
 a.allowed.value=false;expect(a.fire('click').preventDefault).not.toHaveBeenCalled();expect(a.pause).not.toHaveBeenCalled();
});
it('uses the original route entry only when fullscreen is explicitly selected',()=>{
 const a=setup();a.doc.querySelector('#background')!.addEventListener('mouseup',()=>{a.location.pathname='/author/status/123456/mediaviewer';});
 const e=a.fire('click','#full');expect(e.preventDefault).toHaveBeenCalledOnce();expect(a.location.pathname).toContain('/mediaviewer');expect(a.claim).toHaveBeenCalledOnce();
});
function viewerLink(a:ReturnType<typeof setup>,href:string) {
 const link=a.doc.createElement('a');
 link.href=href;
 link.textContent='Watch';
 a.doc.querySelector('#one')!.append(link);
 vi.spyOn(link,'getBoundingClientRect').mockReturnValue(a.video.getBoundingClientRect());
 const activate=vi.fn((event:Event)=>{event.preventDefault();});
 link.addEventListener('click',activate);
 return {link,activate};
}

it('hands an explicitly published link for this video to X even before playback is ready',()=>{
 const a=setup();a.api.sourceMediaViewerAvailable=()=>false;a.claim.mockReturnValue(false);
 const {activate}=viewerLink(a,'/author/status/123456/mediaViewer?currentTweet=123456');
 expect(a.fire('click','#full').preventDefault).toHaveBeenCalledOnce();
 expect(activate).toHaveBeenCalledOnce();
 expect(a.pause).not.toHaveBeenCalled();
});

it('preserves the trusted fullscreen control when its legacy background does nothing or cannot be used',()=>{
 for(const reason of ['no-handler','no-playback-source','covered']){
   const a=setup(),full=a.doc.querySelector<HTMLElement>('#full')!;
   const redispatch=vi.spyOn(full,'click');
   if(reason==='no-playback-source')a.claim.mockReturnValue(false);
   if(reason==='covered')a.hit.mockReturnValue(a.doc.querySelector('#source'));
   const event=a.fire('click','#full');
   expect(event.preventDefault,reason).not.toHaveBeenCalled();
   expect(redispatch,reason).not.toHaveBeenCalled();
 }
});

it.each(['/other/status/654321/mediaViewer','https://example.org/author/status/123456/mediaViewer',
 '/author/status/123456/mediaViewer?currentTweet=654321','/author/status/123456/video/1'])('leaves unrelated or ambiguous media destinations alone (%s)',href=>{
 const a=setup();a.api.sourceMediaViewerAvailable=()=>false;
 const {activate}=viewerLink(a,href);
 expect(a.fire('click','#full').preventDefault).not.toHaveBeenCalled();
 expect(activate).not.toHaveBeenCalled();
});

it('does not borrow a viewer link from a nested player or a hidden control',()=>{
 const a=setup();a.api.sourceMediaViewerAvailable=()=>false;
 const first=viewerLink(a,'/author/status/123456/mediaViewer');
 const other=a.doc.createElement('div');other.dataset.testid='videoPlayer';
 a.doc.querySelector('#one')!.append(other);other.append(first.link);
 const second=viewerLink(a,'/author/status/123456/mediaViewer');second.link.hidden=true;
 expect(a.fire('click','#full').preventDefault).not.toHaveBeenCalled();
 expect(first.activate).not.toHaveBeenCalled();expect(second.activate).not.toHaveBeenCalled();
});

it('lets an actual fullscreen anchor receive the physical click once',()=>{
 const a=setup();
 const {link,activate}=viewerLink(a,'/author/status/123456/mediaViewer');
 link.setAttribute('aria-label','Fullscreen');link.id='nativeFull';
 a.doc.querySelector('#background')!.addEventListener('mouseup',()=>{throw new Error('replayed background');});
 expect(a.fire('click','#nativeFull').preventDefault).not.toHaveBeenCalled();
 expect(activate).not.toHaveBeenCalled(); // The capture handler did not replay it.
});

it('stops replaying pointer phases as soon as X has entered its own viewer',()=>{
 const a=setup(),bg=a.doc.querySelector('#background')!,released=vi.fn(),clicked=vi.fn();
 bg.addEventListener('mousedown',()=>{a.location.pathname='/author/status/123456/mediaViewer';});
 bg.addEventListener('mouseup',released);bg.addEventListener('click',clicked);
 expect(a.fire('click','#full').preventDefault).toHaveBeenCalledOnce();
 expect(released).not.toHaveBeenCalled();expect(clicked).not.toHaveBeenCalled();
});

it('seeks and clamps only the fullscreen video, and supports pause, mute and volume',()=>{
 vi.useFakeTimers();const a=setup(true);
 a.fire('keydown','body',{key:'a'});expect(a.media.time).toBe(5);
 a.fire('keydown','body',{key:'ArrowRight'});expect(a.media.time).toBe(10);
 a.media.time=59;a.fire('keydown','body',{key:'d'});expect(a.media.time).toBe(60);
 a.media.time=1;a.fire('keydown','body',{key:'ArrowLeft'});expect(a.media.time).toBe(0);
 a.fire('keydown','body',{key:' '});expect(a.media.paused).toBe(true);
 a.fire('keydown','body',{key:' ',repeat:true});expect(a.media.paused).toBe(true);
 a.fire('keydown','body',{key:'m'});expect(a.media.muted).toBe(true);
 a.fire('keydown','body',{key:'m',repeat:true});expect(a.media.muted).toBe(true);
 a.fire('keydown','body',{key:'ArrowUp'});expect(a.media.volume).toBeCloseTo(.55);
});
it('preserves input editing, sliders, button activation, composition and pane revocation',()=>{
 const a=setup(true);
 for(const selector of ['#editing','#slider'])expect(a.fire('keydown',selector,{key:'ArrowRight'}).preventDefault).not.toHaveBeenCalled();
 expect(a.fire('keydown','#other',{key:' '}).preventDefault).not.toHaveBeenCalled();
 for(const extra of [{isComposing:true},{ctrlKey:true},{isTrusted:false}])expect(a.fire('keydown','body',{key:'d',...extra}).preventDefault).not.toHaveBeenCalled();
 a.allowed.value=false;expect(a.fire('keydown','body',{key:'d'}).preventDefault).not.toHaveBeenCalled();expect(a.media.time).toBe(10);
 const b=setup();expect(b.fire('keydown','body',{key:'d'}).preventDefault).not.toHaveBeenCalled();
});
it('chooses the clicked player when a post has two videos',()=>{
 const a=setup();const second=a.doc.querySelector('#one')!.cloneNode(true) as HTMLElement;second.id='two';a.doc.body.append(second);
 const v=second.querySelector('video')!;vi.spyOn(v,'getBoundingClientRect').mockReturnValue(a.video.getBoundingClientRect());
 Object.defineProperty(v,'paused',{value:false});const pause=vi.fn();second.querySelector('#pause')!.addEventListener('click',pause);
 a.fire('click','#two #background');expect(pause).toHaveBeenCalledOnce();expect(a.pause).not.toHaveBeenCalled();expect(a.claim).toHaveBeenCalledWith(expect.anything(),v);
});
it('fades only native controls after motion, retaining the video and attribution',()=>{
 vi.useFakeTimers();const a=setup(true),bar=a.doc.createElement('div');bar.innerHTML='<div data-testid="scrubber"></div><button aria-label="Play"></button><button></button>';a.doc.querySelector('[data-testid="videoComponent"]')!.append(bar);
 a.fire('mousemove');expect(bar.closest('[data-atsumi-video-awake]')).not.toBeNull();
 vi.advanceTimersByTime(2500);expect(bar.closest('[data-atsumi-video-awake]')).toBeNull();
 expect(bar.hasAttribute('data-atsumi-video-controls')).toBe(true);expect(a.doc.querySelector('#source')!.hasAttribute('data-atsumi-video-controls')).toBe(false);
});


it('handles the native immersive sibling-controls card without inline wrappers',()=>{
 vi.useFakeTimers();const a=setup(true),root=a.doc.querySelector('#one')!,component=root.querySelector('[data-testid="videoComponent"]')!;
 root.removeAttribute('data-testid');component.removeAttribute('data-testid');
 const bar=a.doc.createElement('div');bar.append(a.doc.querySelector('#play')!,a.doc.querySelector('#pause')!,a.doc.querySelector('#slider')!);bar.querySelector('#slider')!.setAttribute('aria-label','스크러버');root.append(bar);
 const mute=a.doc.createElement('button');mute.setAttribute('aria-label','Mute');const onMute=vi.fn(()=>{a.media.muted=!a.media.muted;});mute.addEventListener('click',onMute);root.append(mute);
 a.fire('click','#background',{clientX:200,clientY:200});expect(a.pause).toHaveBeenCalledOnce();
 expect(a.fire('click','#background',{clientX:200,clientY:600}).preventDefault).not.toHaveBeenCalled();
 a.fire('keydown','body',{key:'m'});expect(onMute).toHaveBeenCalledOnce();expect(a.media.muted).toBe(true);
 a.fire('keydown','body',{key:' '});expect(a.play).toHaveBeenCalledOnce();
 a.fire('mousemove');expect(bar.hasAttribute('data-atsumi-video-controls')).toBe(true);expect(root.hasAttribute('data-atsumi-video-awake')).toBe(true);
 vi.advanceTimersByTime(2500);expect(root.hasAttribute('data-atsumi-video-awake')).toBe(false);
});

it('toggles the current native video even when immersive controls are unmounted',()=>{
 const a=setup(true),root=a.doc.querySelector('#one')!,component=root.firstElementChild!;
 root.removeAttribute('data-testid');component.removeAttribute('data-testid');
 for(const control of root.querySelectorAll('button,[role="slider"]'))control.remove();
 const pause=vi.spyOn(a.video,'pause').mockImplementation(()=>{a.media.paused=true;});
 const play=vi.spyOn(a.video,'play').mockImplementation(async()=>{a.media.paused=false;});
 const sibling=root.cloneNode(true) as HTMLElement;sibling.id='next';a.doc.body.append(sibling);
 for(const node of sibling.querySelectorAll('*'))vi.spyOn(node,'getBoundingClientRect').mockReturnValue({x:0,y:900,top:900,left:0,right:500,bottom:1300,width:500,height:400,toJSON:()=>({})});
 a.fire('click','#background',{clientX:200,clientY:200});expect(pause).toHaveBeenCalledOnce();
 a.fire('click','#background',{clientX:200,clientY:200});expect(play).toHaveBeenCalledOnce();
 a.fire('keydown','body',{key:' '});expect(pause).toHaveBeenCalledTimes(2);
 expect(a.claim).toHaveBeenLastCalledWith(expect.anything(),a.video);
});

it('wakes the original immersive HUD on motion and hides it after idle without playing or reacting',()=>{
 vi.useFakeTimers();const a=setup(true),root=a.doc.querySelector('#one')!,component=root.firstElementChild!;
 for(const c of root.querySelectorAll('button,[role="slider"]'))c.remove();
 const overlay=a.doc.createElement('div');overlay.id='hudOverlay';overlay.setAttribute('data-testid','immersive-video-controls-123456');component.append(overlay);
 let hidden=true;const toggle=vi.fn(()=>{hidden=!hidden;root.querySelector('[data-testid="immersive-tweet-ui-content-container-123456"]')?.remove();if(!hidden){const hud=a.doc.createElement('div');hud.setAttribute('data-testid','immersive-tweet-ui-content-container-123456');root.append(hud);}});overlay.addEventListener('click',toggle);
 a.fire('mousemove','#hudOverlay');expect(toggle).toHaveBeenCalledOnce();expect(hidden).toBe(false);
 a.fire('mousemove','#hudOverlay');expect(toggle).toHaveBeenCalledOnce();
 vi.advanceTimersByTime(2500);expect(hidden).toBe(true);expect(toggle).toHaveBeenCalledTimes(2);
 a.fire('mousemove','#hudOverlay');expect(hidden).toBe(true); // avoid toggling twice during source mount/fade
 vi.advanceTimersByTime(400);a.fire('mousemove','#hudOverlay');expect(hidden).toBe(false);
 expect(a.pause).not.toHaveBeenCalled();expect(a.play).not.toHaveBeenCalled();
});
it('never synthesizes an immersive control click on unknown or interactive overlays',()=>{
 const a=setup(true),root=a.doc.querySelector('#one')!,overlay=a.doc.createElement('div');overlay.setAttribute('data-testid','immersive-video-controls-123456');overlay.innerHTML='<button>Like</button>';root.firstElementChild!.append(overlay);const click=vi.fn();overlay.addEventListener('click',click);
 a.fire('mousemove');expect(click).not.toHaveBeenCalled();
 overlay.innerHTML='';overlay.setAttribute('data-testid','immersive-video-controls-unknown');a.fire('mousemove');expect(click).not.toHaveBeenCalled();
});

it('redirects Space from the exact original fullscreen entry after the native route opens',()=>{
 const a=setup();a.doc.querySelector('#background')!.addEventListener('mouseup',()=>{a.location.pathname='/author/status/123456/mediaviewer';});
 a.fire('click','#full');
 const e=a.fire('keydown','#full',{key:' '});
 expect(e.preventDefault).toHaveBeenCalledOnce();expect(a.pause).toHaveBeenCalledOnce();expect(a.location.pathname).toContain('/mediaviewer');
 expect(a.fire('keydown','#other',{key:' '}).preventDefault).not.toHaveBeenCalled();
});
function delayedMute(){
 const a=setup(true),root=a.doc.querySelector('#one')!;
 for(const control of root.querySelectorAll('button,[role="slider"]'))control.remove();
 const overlay=a.doc.createElement('div');overlay.id='nativeOverlay';overlay.setAttribute('data-testid','immersive-video-controls-123456');root.firstElementChild!.append(overlay);
 const mute=vi.fn(()=>{a.media.muted=!a.media.muted;});
 overlay.addEventListener('click',()=>{setTimeout(()=>{const hud=a.doc.createElement('div');hud.setAttribute('data-testid','immersive-tweet-ui-content-container-123456');const button=a.doc.createElement('button');button.setAttribute('aria-label','Mute');button.addEventListener('click',mute);hud.append(button);root.append(hud);},80);});
 return {...a,mute};
}
it('waits for the native mute control after hidden HUD mounting rather than mutating media early',()=>{
 vi.useFakeTimers();const a=delayedMute();a.fire('keydown','body',{key:'m'});
 expect(a.media.muted).toBe(false);vi.advanceTimersByTime(100);
 expect(a.mute).toHaveBeenCalledOnce();expect(a.media.muted).toBe(true);
 a.fire('keydown','body',{key:'m'});expect(a.mute).toHaveBeenCalledTimes(2);expect(a.media.muted).toBe(false);
});
it('preserves rapid mute-toggle parity while the native controls mount',()=>{
 vi.useFakeTimers();const a=delayedMute();a.fire('keydown','body',{key:'m'});a.fire('keydown','body',{key:'m'});vi.advanceTimersByTime(100);
 expect(a.mute).not.toHaveBeenCalled();expect(a.media.muted).toBe(false);
});
it.each(['route','owner','video'] as const)('cancels deferred mute on %s change',kind=>{
 vi.useFakeTimers();const a=delayedMute();a.fire('keydown','body',{key:'m'});
 if(kind==='route')a.location.pathname='/author/status/654321/mediaviewer';
 if(kind==='owner')a.allowed.value=false;
 if(kind==='video')a.video.remove();
 vi.advanceTimersByTime(500);expect(a.mute).not.toHaveBeenCalled();expect(a.media.muted).toBe(false);
});

it('ignores stale inline fullscreen focus when a native viewer card is mounted over the feed',()=>{
 const a=setup(true),native=a.doc.createElement('div');native.id='native';native.innerHTML='<video></video><div data-testid="immersive-video-controls-654321"></div><button aria-label="Pause"></button>';
 a.doc.body.append(native);const video=native.querySelector('video')!;
 for(const node of native.querySelectorAll('*'))vi.spyOn(node,'getBoundingClientRect').mockReturnValue({x:0,y:0,top:0,left:0,right:900,bottom:700,width:900,height:700,toJSON:()=>({})});
 Object.defineProperties(video,{paused:{value:false},ended:{value:false}});
 const pause=vi.fn();native.querySelector('button')!.addEventListener('click',pause);
 const e=a.fire('keydown','#full',{key:' '});
 expect(e.preventDefault).toHaveBeenCalledOnce();expect(pause).toHaveBeenCalledOnce();expect(a.pause).not.toHaveBeenCalled();expect(a.claim).toHaveBeenLastCalledWith(expect.anything(),video);
});

it('uses Space for playback when native immersive back button receives initial focus',()=>{
 const a=setup(true),back=a.doc.createElement('button');back.id='nativeBack';back.setAttribute('data-testid','immersive-tweet-back-button-123456');back.setAttribute('aria-label','뒤로');a.doc.querySelector('#one')!.append(back);
 const close=vi.fn();back.addEventListener('click',close);const e=a.fire('keydown','#nativeBack',{key:' '});
 expect(e.preventDefault).toHaveBeenCalledOnce();expect(a.pause).toHaveBeenCalledOnce();expect(close).not.toHaveBeenCalled();
 expect(a.fire('keydown','#nativeBack',{key:'Enter'}).preventDefault).not.toHaveBeenCalled();
});

it('seeks the x-web timeline in pane fullscreen and keeps arrow and physical A/D keys on the active video',()=>{
 const a=setup(),root=a.doc.querySelector('#one')!,slider=a.doc.querySelector('#slider')!;
 slider.setAttribute('aria-label','탐색 슬라이더');
 vi.spyOn(slider,'getBoundingClientRect').mockReturnValue({x:50,y:341,left:50,top:341,right:450,bottom:365,width:400,height:24,toJSON:()=>({})});
 Object.defineProperty(window,'__atsumiXWebVideo',{configurable:true,value:{active:()=>({video:a.video,root})}});
 try{
  a.media.paused=true;
  a.fire('pointerdown','#slider',{clientX:250,clientY:355});
  a.fire('click','#slider',{clientX:250,clientY:355});
  expect(a.media.time).toBe(30);
  a.fire('keydown','#slider',{code:'ArrowLeft',key:'ArrowLeft'});
  expect(a.media.time).toBe(25);
  a.fire('keydown','#slider',{code:'KeyD',key:'ㅇ'});
  expect(a.media.time).toBe(30);
  a.fire('keydown','#v1',{code:'KeyA',key:'ㅁ'});
  expect(a.media.time).toBe(25);
  a.fire('keydown','#v1',{code:'ArrowRight',key:'ArrowRight'});
  expect(a.media.time).toBe(30);
  slider.setAttribute('aria-label','Volume');
  expect(a.fire('keydown','#slider',{code:'ArrowLeft',key:'ArrowLeft'}).preventDefault).not.toHaveBeenCalled();
  expect(a.media.time).toBe(30);expect(a.media.paused).toBe(true);
 }finally{delete (window as unknown as Record<string,unknown>).__atsumiXWebVideo;}
});
it.each([true,false])('handles one native press even when X already changed paused to %s on pointerup',paused=>{
 vi.useFakeTimers();
 const a=setup(),root=a.doc.querySelector('#one')!;
 const cover=a.doc.createElement('button');
 cover.id='native-control';cover.setAttribute('aria-label','컨트롤 숨기기');root.append(cover);
 Object.defineProperty(window,'__atsumiXWebVideo',{configurable:true,value:{active:()=>({video:a.video,root})}});
 try{
  a.media.paused=!paused;
  a.fire('pointerdown','#native-control');
  a.media.paused=paused;
  a.fire('pointerup','#native-control');
  expect(a.fire('click','#native-control').preventDefault).toHaveBeenCalledOnce();
  expect(a.media.paused).toBe(paused);
  expect(a.play).not.toHaveBeenCalled();expect(a.pause).not.toHaveBeenCalled();
  a.fire('pointerdown','#native-control');a.fire('click','#native-control');
  expect(a.media.paused).toBe(!paused);
 }finally{delete (window as unknown as Record<string,unknown>).__atsumiXWebVideo;}
});
it('recognizes only the verified, full-size x-web play surface, and restores hover audio',()=>{
 const a=setup(),root=a.doc.querySelector<HTMLElement>('#one')!;
 root.removeAttribute('data-testid');
 root.setAttribute('data-atsumi-x-web-video','');
 const cover=a.doc.createElement('button');
 cover.id='cover';cover.setAttribute('aria-label','미디어 보기');root.append(cover);
 vi.spyOn(cover,'getBoundingClientRect').mockReturnValue(root.getBoundingClientRect());
 const row={root,video:a.video,path:'/author/status/123456'};
 let current=false;
 Object.defineProperty(window,'__atsumiXWebVideo',{configurable:true,value:{
   active:()=>current?row:null,inline:(n:Element)=>root.contains(n)?row:null,
 }});
 try{
   a.media.muted=true;
   a.fire('pointerover','#cover');expect(a.media.muted).toBe(false);
   a.fire('pointerout','#cover',{relatedTarget:null});expect(a.media.muted).toBe(true);
   a.fire('click','#cover');expect(a.media.paused).toBe(true);
   current=true;
   a.fire('click','#cover');expect(a.media.paused).toBe(false);
   cover.setAttribute('aria-label','Settings');
   expect(a.fire('click','#cover').preventDefault).not.toHaveBeenCalled();
   cover.setAttribute('aria-label','미디어 보기');
   vi.spyOn(cover,'getBoundingClientRect').mockReturnValue({...root.getBoundingClientRect(),right:40});
   expect(a.fire('click','#cover').preventDefault).not.toHaveBeenCalled();
   expect(a.pause).toHaveBeenCalledOnce();
 }finally{delete (window as unknown as Record<string,unknown>).__atsumiXWebVideo;}
});

it('fades the x-web controls with the post and wakes on movement without changing playback',()=>{
 vi.useFakeTimers();
 const a=setup(),root=a.doc.querySelector('#one')!,slider=a.doc.querySelector('#slider')!;
 root.setAttribute('data-atsumi-full-video','');
 slider.setAttribute('aria-label','탐색 슬라이더');
 const bar=a.doc.createElement('div');
 bar.append(slider,a.doc.querySelector('#play')!,a.doc.querySelector('#pause')!);
 root.append(bar);
 Object.defineProperty(window,'__atsumiXWebVideo',{configurable:true,value:{active:()=>({video:a.video,root})}});
 try{
   a.fire('mousemove','#v1');
   expect(root.hasAttribute('data-atsumi-video-awake')).toBe(true);
   expect(bar.hasAttribute('data-atsumi-web-transport')).toBe(true);
   vi.advanceTimersByTime(2650);
   expect(root.hasAttribute('data-atsumi-video-awake')).toBe(false);
   a.fire('mousemove','#v1');
   expect(root.hasAttribute('data-atsumi-video-awake')).toBe(true);
   expect(a.play).not.toHaveBeenCalled();expect(a.pause).not.toHaveBeenCalled();
 }finally{delete (window as unknown as Record<string,unknown>).__atsumiXWebVideo;}
});

function trackFixture(){
 const a=setup(true),track=a.doc.querySelector('#slider')!;
 track.setAttribute('aria-label','Scrubber');track.innerHTML='<span id="trackFill"></span><span id="handle"></span>';
 vi.spyOn(track,'getBoundingClientRect').mockReturnValue({x:100,y:350,left:100,top:350,right:500,bottom:370,width:400,height:20,toJSON:()=>({})});
 return {...a,track};
}
it.each([[100,0],[300,30],[500,60]])('seeks a fullscreen track click at %i to %i seconds without toggling playback',(x,time)=>{
 vi.useFakeTimers();const a=trackFixture();
 a.fire('pointerdown','#trackFill',{clientX:x,clientY:360});
 const click=a.fire('click','#trackFill',{clientX:x,clientY:360});
 expect(a.media.time).toBe(time);expect(click.preventDefault).toHaveBeenCalledOnce();
 expect(a.pause).not.toHaveBeenCalled();expect(a.play).not.toHaveBeenCalled();expect(a.claim).toHaveBeenCalledOnce();
});
it('keeps native handle dragging, even when dragged away and back to the start',()=>{
 const a=trackFixture();
 expect(a.fire('pointerdown','#handle',{clientX:200,clientY:360}).preventDefault).not.toHaveBeenCalled();
 a.fire('pointermove','#handle',{clientX:400,clientY:360});a.fire('pointermove','#handle',{clientX:200,clientY:360});
 expect(a.fire('click','#handle',{clientX:200,clientY:360}).preventDefault).not.toHaveBeenCalled();
 expect(a.media.time).toBe(10);expect(a.claim).not.toHaveBeenCalled();
});
it('preserves a paused player and rejects revoked or stale track gestures',()=>{
 vi.useFakeTimers();const a=trackFixture();a.media.paused=true;
 a.fire('click','#slider',{clientX:400,clientY:360});expect(a.media.time).toBe(45);expect(a.media.paused).toBe(true);
 a.fire('pointerdown','#slider',{clientX:200,clientY:360});a.location.pathname='/other/status/654321/mediaviewer';
 a.fire('click','#slider',{clientX:200,clientY:360});expect(a.media.time).toBe(45);
 a.allowed.value=false;a.fire('click','#slider',{clientX:200,clientY:360});expect(a.media.time).toBe(45);
});
it.each(['volume','disabled','nonfinite','offtrack','untrusted','right-click'])('does not apply track seek to %s',kind=>{
 const a=trackFixture();
 if(kind==='volume')a.track.setAttribute('aria-label','Volume');
 if(kind==='disabled')a.track.setAttribute('aria-disabled','true');
 if(kind==='nonfinite')Object.defineProperty(a.video,'duration',{value:Infinity});
 a.fire('click','#slider',{clientX:kind==='offtrack'?80:300,clientY:360,isTrusted:kind!=='untrusted',button:kind==='right-click'?2:0});
 expect(a.media.time).toBe(10);expect(a.pause).not.toHaveBeenCalled();
});
it('temporarily unmutes a hovered autoplay video and restores its prior mute without play or pause',()=>{
 const a=setup();a.media.muted=true;
 a.fire('pointerover');expect(a.media.muted).toBe(false);expect(a.claim).toHaveBeenCalledOnce();
 a.fire('pointermove');expect(a.claim).toHaveBeenCalledOnce();
 a.fire('pointerout','#background',{relatedTarget:a.doc.querySelector('#play')});expect(a.media.muted).toBe(false);
 a.fire('pointerout','#background',{relatedTarget:a.doc.body});expect(a.media.muted).toBe(true);
 expect(a.pause).not.toHaveBeenCalled();expect(a.play).not.toHaveBeenCalled();
});
it('waits for source autoplay on the hovered video without forcing paused playback',()=>{
 const a=setup();a.media.muted=true;a.media.paused=true;a.fire('pointerover');
 expect(a.media.muted).toBe(true);expect(a.claim).not.toHaveBeenCalled();
 a.media.paused=false;a.fire('play','#v1');expect(a.media.muted).toBe(false);expect(a.claim).toHaveBeenCalledOnce();
 expect(a.play).not.toHaveBeenCalled();
});
it('honors explicit mute until leaving and entering that video again',()=>{
 const a=setup(),mute=a.doc.createElement('button');mute.id='mute';mute.setAttribute('aria-label','Mute');a.doc.querySelector('#one')!.append(mute);
 a.media.muted=true;a.fire('pointerover');expect(a.media.muted).toBe(false);
 a.fire('pointerdown','#mute');a.media.muted=true;
 a.fire('pointermove','#mute');a.fire('play','#v1');expect(a.media.muted).toBe(true);
 a.fire('pointerout','#mute',{relatedTarget:a.doc.body});a.fire('pointerover');expect(a.media.muted).toBe(false);
});
it.each(['blur','hidden','route','owner','viewer'])('restores temporary hover audio on %s',kind=>{
 const a=setup();a.media.muted=true;a.fire('pointerover');expect(a.media.muted).toBe(false);
 if(kind==='blur')a.fire('blur');
 if(kind==='hidden'){Object.defineProperty(a.doc,'hidden',{value:true});a.fire('visibilitychange');}
 if(kind==='route')a.location.pathname='/other/status/654321';
 if(kind==='owner')a.allowed.value=false;
 if(kind==='viewer')a.location.pathname='/other/status/654321/mediaviewer';
 const adapter=(window as unknown as {__atsumiXVideo:{update(ready:boolean):void}}).__atsumiXVideo;
 adapter.update(kind!=='owner');expect(a.media.muted).toBe(true);
});
it.each(['touch','untrusted','modified','owner','fullscreen'])('does not grant hover audio from %s',kind=>{
 const a=setup(kind==='fullscreen');a.media.muted=true;if(kind==='owner')a.allowed.value=false;
 a.fire('pointerover','#background',{pointerType:kind==='touch'?'touch':'mouse',isTrusted:kind!=='untrusted',ctrlKey:kind==='modified'});
 expect(a.claim).not.toHaveBeenCalled();expect(a.media.muted).toBe(true);
});
it('returns the first video to mute before a second hover becomes audible',()=>{
 const a=setup();a.media.muted=true;
 const second=a.doc.querySelector('#one')!.cloneNode(true) as HTMLElement;second.id='two';a.doc.body.append(second);
 const v=second.querySelector('video')!;vi.spyOn(v,'getBoundingClientRect').mockReturnValue(a.video.getBoundingClientRect());
 Object.defineProperty(v,'paused',{value:false});v.muted=true;
 a.fire('pointerover');expect(a.media.muted).toBe(false);
 a.fire('pointerover','#two #background');expect(a.media.muted).toBe(true);expect(v.muted).toBe(false);
 a.fire('pointerout','#two #background',{relatedTarget:a.doc.body});expect(v.muted).toBe(true);
});

it('restores a recycled video element before its next source can inherit hover sound',()=>{
 const a=setup();Object.defineProperty(a.video,'currentSrc',{value:'blob:https://x.com/first',configurable:true});
 a.media.muted=true;a.fire('pointerover');expect(a.media.muted).toBe(false);
 Object.defineProperty(a.video,'currentSrc',{value:'blob:https://x.com/second',configurable:true});
 (window as unknown as {__atsumiXVideo:{update(ready:boolean):void}}).__atsumiXVideo.update(true);
 expect(a.media.muted).toBe(true);
});

// Real immersive X exposes only its thumb as the accessible slider. The rail
// receives plain clicks; a full-width role=slider fixture cannot catch this.
function thumbTrackFixture(){
 const a=trackFixture(),rail=a.doc.createElement('div');rail.id='nativeRail';a.track.before(rail);rail.append(a.track);
 const fill=a.doc.createElement('span');fill.id='nativeFill';rail.prepend(fill);
 vi.spyOn(rail,'getBoundingClientRect').mockReturnValue({x:100,y:350,left:100,top:350,right:500,bottom:370,width:400,height:20,toJSON:()=>({})});
 vi.spyOn(a.track,'getBoundingClientRect').mockReturnValue({x:194,y:354,left:194,top:354,right:206,bottom:366,width:12,height:12,toJSON:()=>({})});
 return {...a,rail};
}
it.each([[110,1.5],[300,30],[490,58.5]])('seeks the actual thumb-only slider rail at %i without pausing', (x,time)=>{
 const a=thumbTrackFixture();
 for(const type of ['pointerdown','mousedown','mouseup'])expect(a.fire(type,'#nativeRail',{clientX:x,clientY:360}).preventDefault).not.toHaveBeenCalled();
 const e=a.fire('click','#nativeRail',{clientX:x,clientY:360});expect(e.preventDefault).toHaveBeenCalledOnce();
 expect(a.media.time).toBe(time);expect(a.media.paused).toBe(false);expect(a.play).not.toHaveBeenCalled();expect(a.pause).not.toHaveBeenCalled();
});
it('uses the thumb rail geometry when clicking its painted sibling and preserves pause',()=>{
 const a=thumbTrackFixture();a.media.paused=true;a.fire('click','#nativeFill',{clientX:400,clientY:360});
 expect(a.media.time).toBe(45);expect(a.media.paused).toBe(true);expect(a.pause).not.toHaveBeenCalled();expect(a.play).not.toHaveBeenCalled();
});
it('leaves the thumb click and complete drag lifecycle to the native player',()=>{
 const a=thumbTrackFixture();
 for(const type of ['pointerdown','mousedown','mouseup','click'])expect(a.fire(type,'#handle',{clientX:200,clientY:360}).preventDefault).not.toHaveBeenCalled();
 a.fire('pointerdown','#handle',{clientX:200,clientY:360});a.fire('pointermove','#handle',{clientX:400,clientY:360});
 expect(a.fire('mouseup','#nativeFill',{clientX:400,clientY:360}).preventDefault).not.toHaveBeenCalled();
 expect(a.fire('click','#nativeFill',{clientX:400,clientY:360}).preventDefault).not.toHaveBeenCalled();
 expect(a.media.time).toBe(10);expect(a.claim).not.toHaveBeenCalled();expect(a.pause).not.toHaveBeenCalled();
});
it.each(['wide-toolbar','second-slider','hidden','disabled','volume'])('never guesses a seek rail from %s',kind=>{
 const a=thumbTrackFixture();
 if(kind==='wide-toolbar')vi.spyOn(a.rail,'getBoundingClientRect').mockReturnValue({x:0,y:0,left:0,top:0,right:500,bottom:400,width:500,height:400,toJSON:()=>({})});
 if(kind==='second-slider'){const n=a.doc.createElement('div');n.setAttribute('role','slider');a.rail.append(n);}
 if(kind==='hidden')a.rail.hidden=true;
 if(kind==='disabled')a.track.setAttribute('aria-disabled','true');
 if(kind==='volume')a.track.setAttribute('aria-label','Volume');
 a.fire('click','#nativeRail',{clientX:300,clientY:360});expect(a.media.time).toBe(10);
});

function thinThumbTrackFixture(){
 const a=thumbTrackFixture();
 vi.spyOn(a.rail,'getBoundingClientRect').mockReturnValue({x:100,y:358,left:100,top:358,right:500,bottom:362,width:400,height:4,toJSON:()=>({})});
 return a;
}
it.each([354,356,360,364,366])('accepts the native thumb-height band at y=%i above/below a thin rail',y=>{
 const a=thinThumbTrackFixture();a.media.paused=true;
 for(const type of ['pointerdown','mousedown','mouseup'])expect(a.fire(type,'#background',{clientX:300,clientY:y}).preventDefault).not.toHaveBeenCalled();
 expect(a.fire('click','#background',{clientX:300,clientY:y}).preventDefault).toHaveBeenCalledOnce();
 expect(a.media.time).toBe(30);expect(a.media.paused).toBe(true);expect(a.pause).not.toHaveBeenCalled();expect(a.play).not.toHaveBeenCalled();
});
it.each([[300,353],[300,367],[99,360],[501,360]])('does not extend seeking outside the thumb-height rail bounds (%i,%i)',(x,y)=>{
 const a=thinThumbTrackFixture();a.fire('click','#background',{clientX:x,clientY:y});expect(a.media.time).toBe(10);
});
it.each(['button','link','volume','menu','archive','foreign-player','hidden'])('keeps %s outside the expanded seek interaction',kind=>{
 const a=thinThumbTrackFixture();const target=a.doc.createElement(kind==='button'?'button':kind==='link'?'a':'div');target.id='overlap';
 if(kind==='link')target.setAttribute('href','/source/status/123456');
 if(kind==='volume'){target.setAttribute('role','slider');target.setAttribute('aria-label','Volume');}
 if(kind==='menu')target.setAttribute('role','menu');
 if(kind==='archive')target.setAttribute('data-atsumi-x-action','archive');
 (kind==='foreign-player'?a.doc.body:a.doc.querySelector('#one')!).append(target);
 if(kind==='hidden')a.rail.hidden=true;
 a.fire('click','#overlap',{clientX:300,clientY:355});expect(a.media.time).toBe(10);
});

it('uses the committed viewer action before replaying a legacy background click',()=>{
 const a=setup();const open=vi.fn(()=>{a.location.pathname='/author/status/123456/mediaviewer';return true;});
 Object.defineProperty(window,'__atsumiXVideoEntry',{configurable:true,value:{open}});
 try {
   expect(a.fire('click','#full').preventDefault).toHaveBeenCalledOnce();
   expect(open).toHaveBeenCalledOnce();expect(a.hit).not.toHaveBeenCalled();expect(a.pause).not.toHaveBeenCalled();
 } finally {delete (window as unknown as Record<string,unknown>).__atsumiXVideoEntry;}
});

it('keeps the native button usable when the original handler does not navigate',()=>{
 const a=setup();const open=vi.fn(()=>false);
 Object.defineProperty(window,'__atsumiXVideoEntry',{configurable:true,value:{open}});
 try {
   expect(a.fire('click','#full').preventDefault).not.toHaveBeenCalled();
   expect(open).toHaveBeenCalledOnce();expect(a.hit).not.toHaveBeenCalled();
 } finally {delete (window as unknown as Record<string,unknown>).__atsumiXVideoEntry;}
});

it('uses a published sibling link only for an unambiguous player in its own post',()=>{
 const a=setup();a.api.sourceMediaViewerAvailable=()=>false;
 const root=a.doc.querySelector('#one')!,article=a.doc.createElement('article');
 article.dataset.testid='tweet';root.before(article);article.append(root);
 const {link,activate}=viewerLink(a,'/author/status/123456/mediaViewer');article.append(link);
 expect(a.fire('click','#full').preventDefault).toHaveBeenCalledOnce();
 const second=a.doc.createElement('div');second.dataset.testid='videoPlayer';article.append(second);
 expect(a.fire('click','#full').preventDefault).not.toHaveBeenCalled();expect(activate).toHaveBeenCalledOnce();
});
