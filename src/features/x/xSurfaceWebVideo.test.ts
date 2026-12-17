import { afterEach, expect, it, vi } from "vitest";
import source from "../../../src-tauri/src/x_surface_web_video.js?raw";

type Handler = (event: Record<string, unknown>) => void;
type Viewer = {
  active(): { root: HTMLElement; video: HTMLVideoElement; index:number; path:string } | null;
  close(): boolean;
  boundary(): string;
  previewPath(node: Element): string | null;
  preferMute(video: HTMLVideoElement, muted: boolean): void;
  update(ready: boolean): void;
};

function setup() {
  const start = "/writer/status/123451";
  const location = new URL("https://x.com/home");
  const original = `<div data-app-frame><main>
    <article data-atsumi-x-web-post>
      <div data-atsumi-x-web-video data-press-control>
        <video></video><button aria-label="미디어 보기"></button>
        <button aria-label="전체 화면"><svg data-icon="icon-expand"></svg></button>
      </div>
    </article>
    <article data-atsumi-x-web-post><video id="unrelated"></video></article>
  </main></div>`;
  const doc = new DOMParser().parseFromString(original,"text/html");
  const handlers = new Map<string,Handler>();
  const listen = (name:string,fn:Handler)=>handlers.set(name,fn);
  vi.spyOn(doc,"addEventListener").mockImplementation(listen as unknown as typeof doc.addEventListener);
  const column = doc.querySelector("main")!;
  const api = {
    webColumn:()=>column, webPost:()=>({path:start}), videoPostPath:()=>start,
    videoInteractionReady:vi.fn(()=>true),videoInput:vi.fn(()=>true),
    sourceMediaViewerAvailable:vi.fn(()=>false),
    webVideoResource:(n:Element)=>!n.hasAttribute("data-foreign"),
  };
  const native = vi.fn((q:string)=>({matches:q==="all"||q==="(width >= 1024px)"}));
  const win:Record<string,unknown> = {addEventListener:listen,matchMedia:native,__atsumiXSurface:api,
    __atsumiXAds:{blocked:(node:Element)=>node.hasAttribute("data-ad")}};
  win.top=win;
  const feed=column.querySelector("video")!, unrelated=column.querySelector("#unrelated")!;
  const expand=column.querySelector<HTMLElement>('[data-icon="icon-expand"]')!;
  const entry=column.querySelector<HTMLButtonElement>('button[aria-label="미디어 보기"]')!;
  const fakeScroll=vi.fn(({top}:{top:number})=>{
    list.scrollTop=top;
    location.pathname=paths[Math.round(top/800)]!+"/mediaviewer";
  });
  const paths=[start,"/other/status/897655","/third/status/345678"];
  const close=vi.fn(()=>{doc.body.innerHTML=original;location.pathname="/home";});
  const main=doc.createElement("main");
  main.innerHTML=`<div data-immersive-viewer="true"><button aria-label="닫기"><svg data-icon="icon-close-md"></svg></button>
    <section><div data-suspense-reveal><div data-input-modality>
    ${paths.map((path,i)=>`<div class="h-full lg:w-auto lg:flex">
      <video></video><button aria-label="컨트롤 숨기기"></button>
      <a href="${path.split('/status')[0]}">Author</a><a href="${path}">Post</a>
      <div role="slider"></div><button aria-haspopup="menu">settings</button><button aria-label="뮤트"></button>
      <div data-engagement-action="like"><button>like</button></div><i>${i}</i>
    </div>`).join("")}
    </div></div></section></div>`;
  const list=main.querySelector<HTMLElement>("[data-input-modality]")!;
  Object.defineProperties(list,{clientHeight:{value:800},scrollTo:{value:fakeScroll}});
  const videos=[...list.querySelectorAll("video")];
  for(const v of videos)Object.defineProperty(v,"paused",{value:false});
  const enter=vi.fn(()=>{
    location.pathname=start+"/mediaviewer";
    doc.body.replaceChildren(main);
  });
  main.querySelector("button")!.addEventListener("click",close);
  entry.addEventListener("click",enter);
  const frames:Array<()=>void>=[];
  new Function("window","document","location","getComputedStyle","requestAnimationFrame",source)(
    win,doc,location,()=>({scrollSnapType:"y mandatory"}),(cb:()=>void)=>frames.push(cb));
  const viewer=win.__atsumiXWebVideo as Viewer;
  const fire=(name:string,target:Element,extra:Record<string,unknown>={})=>{
    const e={target,isTrusted:true,button:0,deltaY:100,preventDefault:vi.fn(),stopImmediatePropagation:vi.fn(),...extra};
    handlers.get(name)!(e);return e;
  };
  const open=()=>{const e=fire("click",expand);viewer.update(true);return e;};
  const wheel=(deltaY:number)=>{fire("wheel",viewer.active()!.video,{deltaY});frames.splice(0).forEach(f=>f());};
  const query=(q:string)=>(win.matchMedia as typeof native)(q).matches;
  return {open,viewer,enter,fire,wheel,doc,api,win,native,query,list,feed,entry,expand,paths,unrelated,videos,location,fakeScroll,close};
}

afterEach(()=>vi.restoreAllMocks());

it("enters X's mobile route without lifting a feed card and restores desktop detection on return",()=>{
  const a=setup();
  expect(a.query("(width >= 1024px)")).toBe(true);
  expect(a.open().preventDefault).toHaveBeenCalledOnce();
  expect(a.enter).toHaveBeenCalledOnce();
  expect(a.viewer.boundary()).toBe("viewer");
  expect(a.query("(width >= 1024px)")).toBe(false);
  expect(a.query("(width < 512px)")).toBe(true);
  expect(a.query("(pointer: coarse)")).toBe(true);
  expect(a.native).not.toHaveBeenCalledWith("(width < 512px)");
  a.query("(prefers-reduced-motion: reduce)");
  expect(a.native).toHaveBeenLastCalledWith("(prefers-reduced-motion: reduce)");
  expect(a.list.firstElementChild!.className).toBe("h-full");
  expect(a.viewer.active()?.video).toBe(a.videos[0]);
  expect(a.feed.isConnected).toBe(false);
  expect(a.doc.querySelector("[popover],.atsumi-video-hud")).toBeNull();
  expect(a.viewer.close()).toBe(true);
  expect(a.close).toHaveBeenCalledOnce();
  expect(a.viewer.boundary()).toBe("return");
  a.viewer.update(true);
  expect(a.win.matchMedia).toBe(a.native);
  expect(a.viewer.active()).toBeNull();
});

it("follows only the native snap list and the active author's real href in both directions",()=>{
  const a=setup();
  a.open();
  const first=a.viewer.active()!.root.querySelector("a")!;
  expect(a.viewer.previewPath(first)).toBe("/writer");
  a.wheel(120);
  expect(a.viewer.active()?.video).toBe(a.videos[1]);
  expect(a.viewer.previewPath(first)).toBeNull();
  const links=a.viewer.active()!.root.querySelectorAll("a");
  expect(a.viewer.previewPath(links[0]!)).toBe("/other");
  expect(a.viewer.previewPath(links[1]!)).toBe(a.paths[1]);
  links[0]!.href="https://external.invalid/other";
  expect(a.viewer.previewPath(links[0]!)).toBeNull();
  a.wheel(120);
  expect(a.viewer.active()?.index).toBe(1);
  a.wheel(-120);
  expect(a.viewer.active()?.index).toBe(0);
  expect(a.fakeScroll).toHaveBeenCalledTimes(2);
});

it("routes a mobile caption through its own hidden permalink and leaves nested controls alone",()=>{
  const a=setup();a.open();
  const {root,path}=a.viewer.active()!;
  const caption=a.doc.createElement("div");
  caption.setAttribute("role","link");
  caption.dataset.navigationStop="";
  caption.dataset.href=path;
  caption.innerHTML=`<a aria-hidden="true" href="${path}"></a><div><span>Post</span><a href="/ref">user</a><button>Show more</button></div>`;
  root.append(caption);
  const span=caption.querySelector("span")!;
  expect(a.viewer.previewPath(span)).toBe(path);
  expect(a.viewer.previewPath(caption.querySelector('a[href="/ref"]')!)).toBe("/ref");
  expect(a.viewer.previewPath(caption.querySelector("button")!)).toBeNull();
  caption.dataset.href="/other/status/654321";
  expect(a.viewer.previewPath(span)).toBeNull();
  caption.dataset.href=path;
  a.wheel(120);
  expect(a.viewer.previewPath(span)).toBeNull();
});

it.each([true,false])("retains explicit mute %s across related clips and reversals",muted=>{
  const a=setup();
  a.feed.muted=!muted;
  a.open();
  expect(a.videos[0]!.muted).toBe(!muted);
  a.viewer.preferMute(a.videos[0]!,muted);
  a.videos[0]!.muted=muted;
  a.videos[1]!.muted=!muted;
  vi.spyOn(performance,"now").mockReturnValue(performance.now()+500);
  a.wheel(130);
  expect(a.videos[1]!.muted).toBe(muted);
  a.viewer.preferMute(a.videos[0]!,!muted);
  a.wheel(-130);
  expect(a.videos[0]!.muted).toBe(muted);
});

it("retains mute when a second player mounts immediately and when X resets the same player",()=>{
  const a=setup();a.open();
  const first=a.videos[0]!,next=a.videos[1]!;
  a.viewer.preferMute(first,true);
  first.muted=true;next.muted=false;
  a.wheel(120);
  expect(next.muted).toBe(true);
  next.muted=false;
  a.fire("volumechange",next);
  a.viewer.update(true);
  expect(next.muted).toBe(true);
  a.api.videoInteractionReady.mockReturnValue(false);
  next.muted=false;a.viewer.update(false);
  expect(next.muted).toBe(false);
});

it.each(["untrusted","disabled","revoked","classic","foreign","ad","ambiguous","unavailable"])("preserves the original control on %s entry",mode=>{
  const a=setup();
  if(mode==="disabled")a.entry.disabled=true;
  if(mode==="revoked")a.api.videoInteractionReady.mockReturnValue(false);
  if(mode==="classic")a.api.sourceMediaViewerAvailable.mockReturnValue(true);
  if(mode==="foreign")a.feed.setAttribute("data-foreign","");
  if(mode==="ad")a.feed.parentElement!.setAttribute("data-ad","");
  if(mode==="ambiguous")a.entry.after(a.entry.cloneNode(true));
  if(mode==="unavailable")a.entry.remove();
  const e=a.fire("click",a.expand,{isTrusted:mode!=="untrusted"});
  expect(e.preventDefault).not.toHaveBeenCalled();
  expect(a.enter).not.toHaveBeenCalled();
  expect(a.viewer.boundary()).toBe("");
  expect(a.win.matchMedia).toBe(a.native);
});

it("preserves sliders, menus, horizontal input, modifier shortcuts and revoked playback",()=>{
  const a=setup();a.open();
  const row=a.viewer.active()!;
  for(const n of [row.root.querySelector('[role=slider]')!,row.root.querySelector('[aria-haspopup]')!,a.unrelated]){
    expect(a.fire("wheel",n).preventDefault).not.toHaveBeenCalled();
  }
  for(const extra of [{deltaX:120},{isTrusted:false},{ctrlKey:true},{deltaY:0}]){
    expect(a.fire("wheel",row.video,extra).preventDefault).not.toHaveBeenCalled();
  }
  a.api.videoInput.mockReturnValue(false);
  a.wheel(120);
  a.api.videoInteractionReady.mockReturnValue(false);
  expect(a.viewer.active()).toBeNull();
  expect(a.viewer.previewPath(row.root.querySelector("a")!)).toBeNull();
  expect(a.fakeScroll).not.toHaveBeenCalled();
});

it("refuses a direct route, an unrelated first post or a replaced viewer",()=>{
  const a=setup();
  a.enter();expect(a.viewer.boundary()).toBe("");
  const b=setup();
  b.fire("click",b.expand);b.location.pathname="/wrong/status/654321/mediaviewer";
  b.viewer.update(true);expect(b.viewer.active()).toBeNull();
  expect(b.win.matchMedia).toBe(b.native);
  const c=setup();c.open();
  const shell=c.doc.querySelector("[data-immersive-viewer]")!;
  shell.replaceWith(shell.cloneNode(true));
  c.viewer.update(true);
  expect(c.viewer.active()).toBeNull();
  expect(c.win.matchMedia).toBe(c.native);
});
