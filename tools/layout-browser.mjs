import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { spawn } from "node:child_process";
const { scenes, css, width, height, browser, artifacts, captureAll, nativeGeometry } = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
// Only the offline fixture uses this fixed repository module. No app/browser
// connection, user profile or externally supplied script can enter this path.
const geometryBundle = nativeGeometry ? (await (await import("esbuild")).build({entryPoints:[path.resolve("src/features/platforms/nativePlayerGeometry.ts")],bundle:true,write:false,format:"iife",globalName:"AtsumiNativeGeometry"})).outputFiles[0].text : "";
const directory = fs.mkdtempSync(path.join(tmpdir(), "atsumi-global-layout-browser-")), profile = path.join(directory, "profile");
if (artifacts) fs.mkdirSync(artifacts, { recursive: true });
const child = spawn(browser, ["--headless", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--host-resolver-rules=MAP * ~NOTFOUND", "--user-data-dir="+profile, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", "about:blank"], { windowsHide: true, stdio: "ignore" });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let socket, closeBrowser; const pending = new Map();
const geometryScript = `(async()=>{const results=[];
  for(const scene of scenes){document.documentElement.className=scene.rootClass||'';document.body.innerHTML=scene.html;await new Promise(resolve=>setTimeout(resolve,50));
    const player=document.getElementById('player');
    const geometry=AtsumiNativeGeometry.measureNativePlayerGeometry(player,null,{sequence:1,visible:true,muted:false});
    const inside=(r,p)=>!!r&&p.x>=r.x&&p.x<r.x+r.width&&p.y>=r.y&&p.y<r.y+r.height;
    const samples=(scene.samples||[]).map(p=>({x:p.x,y:p.y,browserVisible:player.contains(document.elementFromPoint(p.x,p.y)),nativeVisible:geometry.visible&&inside(geometry.player,p)&&!geometry.occlusions.some(h=>inside(h,p))}));
    const rect=el=>{if(!el)return null;const r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};};
    const nodes={video:rect(player.querySelector('video')),controls:rect(player.querySelector('.player_ctrlBox'))};
    results.push({name:scene.name,width:innerWidth,height:innerHeight,geometry,samples,nodes,issues:samples.filter(p=>p.browserVisible!==p.nativeVisible).map(p=>'pixel/input mismatch at '+p.x+','+p.y+': browser='+p.browserVisible+' native='+p.nativeVisible)});
  }return results;})()`;
const script = `
    (async()=>{const results=[];
    for(const scene of scenes){
      document.body.innerHTML=scene.html;
      for(const dialog of document.querySelectorAll('dialog[open]')){dialog.removeAttribute('open');dialog.showModal();}
      await new Promise(resolve=>setTimeout(resolve,50));
      const issues=[];
      const visible=el=>{const s=getComputedStyle(el);return el.getClientRects().length&&s.visibility!=='hidden'&&s.opacity!=='0'&&!el.closest('[hidden]');};
      const label=el=>(el.getAttribute('aria-label')||el.textContent||el.className).toString().trim().slice(0,65);
      const bounds=el=>el.getBoundingClientRect();
      const modal=[...document.querySelectorAll('dialog[open]')].find(visible);
      const scope=modal||document;
      for(const el of scope.querySelectorAll('button,input,select,textarea,[role="tab"],summary')){
        if(!visible(el)||el.matches('[type="checkbox"],[type="radio"],.sr-only'))continue;
        const rect=bounds(el);if(rect.width<=1||rect.height<=1)continue;
        let xScrollable=false,yScrollable=false,hiddenX=false,hiddenY=false;
        for(let p=el.parentElement;p&&p!==document.body;p=p.parentElement){
          const s=getComputedStyle(p),r=bounds(p);
          if(['auto','scroll'].includes(s.overflowX))xScrollable=true;
          if(['auto','scroll'].includes(s.overflowY))yScrollable=true;
          if(!xScrollable&&['hidden','clip'].includes(s.overflowX)&&(rect.left<r.left-2||rect.right>r.right+2))hiddenX=true;
          if(!yScrollable&&['hidden','clip'].includes(s.overflowY)&&(rect.top<r.top-2||rect.bottom>r.bottom+2))hiddenY=true;
        }
        if(hiddenX||hiddenY||(!xScrollable&&(rect.left< -2||rect.right>innerWidth+2))||(!yScrollable&&(rect.top< -2||rect.bottom>innerHeight+2)))issues.push('clipped control: '+label(el));
      }
      for(const el of document.querySelectorAll('.app-shell,dialog[open],.detail-workspace,.activity-panel,.workspace,.community-shell,.personal-library,.official-browser-library-layout')){
        if(!visible(el))continue;const r=bounds(el);
        if(r.left< -2||r.right>innerWidth+2)issues.push('outside viewport: '+el.className);
        if(el.matches('dialog,.detail-workspace,.activity-panel')&&(r.top< -2||r.bottom>innerHeight+2))issues.push('outside height: '+el.className);
        if(el.scrollWidth>el.clientWidth+2)issues.push('horizontal overflow: '+el.className+' '+el.scrollWidth+'/'+el.clientWidth);
      }
      for(const el of document.querySelectorAll('.gallery-viewport')){
        if(!modal&&visible(el)&&bounds(el).height<100)issues.push('results viewport collapsed: '+Math.round(bounds(el).height));
      }
      for (const pane of document.querySelectorAll('[data-check-danbooru-pager]')) {
        const pager = pane.querySelector('.list-pager');
        const mode = pane.dataset.checkDanbooruPager;
        if (mode === "single") {
          if (pager) issues.push('single page rendered navigation');
          continue;
        }
        if (!pager) { issues.push('missing list navigation'); continue; }
        const grid = pane.querySelector('.danbooru-grid');
        const start = bounds(pager).top;
        if (pane.scrollHeight > pane.clientHeight + 1) {
          pane.scrollTop = pane.scrollHeight;
          if (bounds(pager).top >= start - 1) issues.push('pager must scroll with the cards');
        }
        const r = bounds(pager), base = bounds(pane);
        if (grid && bounds(grid).bottom > r.top + 1) issues.push('last card behind pager');
        if (r.bottom > base.bottom + 1 || pane.scrollWidth > pane.clientWidth + 1) issues.push('navigation outside list');
        if (getComputedStyle(pager).position === 'sticky') issues.push('unexpected floating dock');
        const controls = [...pager.querySelectorAll('button,input')];
        for (const b of controls) {
          const rect = bounds(b);
          if (rect.height !== 32 || Math.abs(rect.top + rect.height/2 - (r.top + r.height/2))>1) issues.push('misaligned pager control');
          if (!b.contains(document.elementFromPoint(rect.left + rect.width/2, rect.top + rect.height/2))) issues.push('pager control covered');
        }
        if (Math.abs(bounds(controls[0]).left + bounds(controls.at(-1)).right - r.left - r.right)>2) issues.push('uncentered pager');
      }
      for(const card of document.querySelectorAll('.download-artist-folder-card')){
        const button=card.querySelector('.download-artist-folder-button'),stack=card.querySelector('.download-artist-folder-preview-stack'),cover=card.querySelector('.download-artist-folder-preview');
        if(!button||!visible(card))continue;
        const r=bounds(button);
        for(const tag of card.querySelectorAll('.download-artist-folder-tag')){const t=bounds(tag);if(t.top<r.top||t.bottom>r.bottom-1||t.right>r.right)issues.push('clipped artist folder tag: '+label(tag));}
        if(stack&&cover){const a=bounds(stack),b=bounds(cover);if(Math.abs(a.left-b.left)>1||Math.abs(a.top-b.top)>1||Math.abs(a.width-1-b.width)>2||Math.abs(a.height-b.height)>1)issues.push('artist folder cover does not fill frame');}
      }
      for(const el of document.querySelectorAll('.download-artist-folder-window')){const r=bounds(el);if(r.left<0||r.top<0||r.right>innerWidth||r.bottom>innerHeight||el.scrollWidth>el.clientWidth+2)issues.push('artist folder window outside viewport');}
      for(const el of scope.querySelectorAll('.connection-channel-add,.connection-channel-clear,.connection-channel-favorite,.live-channel-actions>button,.auto-record-manager-close,.nav-live-disclosure')){
        const icon=el.querySelector('.fluent,svg');if(!visible(el)||!icon)continue;
        const a=bounds(el),b=bounds(icon);
        if(Math.abs(a.x+a.width/2-b.x-b.width/2)>1||Math.abs(a.y+a.height/2-b.y-b.height/2)>1)issues.push('off-center live control: '+label(el));
        if(el.matches('.connection-channel-clear')){
          const input=el.parentElement.querySelector('input'),r=bounds(input),style=getComputedStyle(el);
          if(a.left<r.left||a.right>r.right||a.top<r.top||a.bottom>r.bottom)issues.push('channel clear outside input');
          if(parseFloat(style.borderTopWidth)!==0||style.backgroundColor!=='rgba(0, 0, 0, 0)')issues.push('channel clear must be borderless');
        }
      }
      // These are explicit square icon hitboxes or icon slots, not labelled
      // navigation rows; their SVG/Fluent box must share the control centre.
      for(const el of scope.querySelectorAll('[data-x-sidebar-audit] .x-icon-button,[data-x-sidebar-audit] .x-archive-tools>button,[data-x-sidebar-audit] .x-account-more,[data-x-sidebar-audit] .x-account-current,[data-x-sidebar-audit].sidebar-collapsed .main-nav .nav-item,[data-x-sidebar-audit].sidebar-collapsed .sidebar-foot>.nav-item')){
        const icon=el.querySelector('.fluent,svg');if(!visible(el)||!icon||!visible(icon))continue;
        const a=bounds(el),b=bounds(icon);
        if(Math.abs(a.x+a.width/2-b.x-b.width/2)>1||Math.abs(a.y+a.height/2-b.y-b.height/2)>1)issues.push('off-center X control: '+label(el));
      }
      for(const item of scope.querySelectorAll('.nav-live-item')){
        const main=item.querySelector('.nav-item'),arrow=item.querySelector('.nav-live-disclosure');
        if(!main||!arrow||!visible(item))continue;
        for(const el of [main,arrow]){const r=bounds(el),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);if(!el.contains(hit))issues.push('live navigation hitbox obscured: '+label(el));}
        const r=bounds(item),a=bounds(arrow);if(a.left<r.left||a.right>r.right||a.top<r.top||a.bottom>r.bottom)issues.push('live arrow outside navigation row');
      }
      for(const list of scope.querySelectorAll('.live-channel-list')){
        const rows=[...list.querySelectorAll('.live-channel-row')];if(!rows.length||!visible(list))continue;
        const rowHeight=bounds(rows[0]).height,gap=parseFloat(getComputedStyle(list).rowGap),columns=rows.filter(row=>Math.abs(bounds(row).top-bounds(rows[0]).top)<1).length;
        const neededRows=Math.ceil(rows.length/columns),expected=Math.min(4,neededRows)*rowHeight+(Math.min(4,neededRows)-1)*gap;
        if(Math.abs(list.clientHeight-expected)>2)issues.push('favorite channels must grow to exactly four rows');
        if(neededRows>4&&list.scrollHeight<=list.clientHeight)issues.push('favorite channels after row four must scroll');
        if(neededRows<=4&&list.scrollHeight>list.clientHeight+2)issues.push('favorite channels scroll before row four');
        for(const row of rows){const r=bounds(row);for(const el of row.querySelectorAll('.live-channel-identity,.live-channel-actions')){const b=bounds(el);if(b.top<r.top||b.bottom>r.bottom||b.left<r.left||b.right>r.right)issues.push('favorite channel content outside row');}}
      }
      for(const row of scope.querySelectorAll('.connection-actions.is-unified')){
        if(!visible(row))continue;
        const modes=row.querySelector('.mado-layout-options'),actions=row.querySelector('.connection-session-actions');
        if(modes&&actions){const a=bounds(modes),b=bounds(actions),r=bounds(row);if(a.right>b.left+1||Math.abs(b.right-r.right)>2||a.top>b.bottom||b.top>a.bottom)issues.push('live mode and session actions must share a row with actions right-aligned');}
      }
      for(const el of scope.querySelectorAll('.live-edge-panel.is-enabled .live-edge-overlay .brand,.live-edge-panel.is-enabled .live-edge-overlay .nav-item,.live-edge-panel.is-enabled .live-edge-overlay .mado-toolbar button')){
        if(!visible(el))continue;const r=bounds(el),hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        if(!el.contains(hit))issues.push('covered live edge control: '+label(el));
      }
      for(const toolbar of scope.querySelectorAll('.pixiv-toolbar')){
        const form=toolbar.querySelector('.pixiv-search'),account=toolbar.closest('.pixiv-workspace')?.querySelector('.pixiv-account-controls'),input=form?.querySelector('input');
        if(!form||!input||!visible(toolbar))continue;
        const r=bounds(toolbar),s=bounds(form);
        if(toolbar.firstElementChild!==form||Math.abs(s.top-r.top)>1)issues.push('Pixiv search must be first at toolbar top');
        if(bounds(input).width<64)issues.push('Pixiv search input too narrow');
        if(account && bounds(account).top<s.bottom-1)issues.push('Pixiv account controls must be below search');
        const kinds=toolbar.closest('.pixiv-workspace')?.querySelector('.pixiv-segments');
        if(kinds && (Math.abs(bounds(kinds).left-s.left)>1 || bounds(kinds).top<s.bottom))issues.push('Pixiv favorite filters must align below search');
      }
      let xSidebarGeometry;
      if(document.querySelector('[data-x-sidebar-audit]')){
        const rect=el=>{if(!el)return null;const r=bounds(el);return{x:r.x,y:r.y,width:r.width,height:r.height};};
        const xSidebarFooter=Object.fromEntries([...document.querySelectorAll('[data-x-sidebar-audit] .sidebar-foot>.nav-item')].map(el=>[label(el),rect(el)]));
        const blackSurfaces=Object.fromEntries(['.x-official-workspace','.x-body','.x-native-feed','.x-native-preview','.x-preview','.x-skeleton','.x-archive-library-view'].map(selector=>[selector,document.querySelector(selector)]).filter(([,el])=>el).map(([selector,el])=>[selector,getComputedStyle(el).backgroundColor]));
        xSidebarGeometry={xSidebarFooter,account:rect(document.querySelector('[data-x-sidebar-audit] .x-account-anchor')),blackSurfaces};
      }
      // Opt in only centered actions. Row actions, navigation labels and counters have their own axes.
      for (const button of document.querySelectorAll('button[data-check-center]')) {
        if (!visible(button)) continue;
        const rect = bounds(button), expected = Number(button.dataset.checkCenter);
        const issue = message => issues.push('button ' + label(button) + ' ' + message);
        if (expected && Math.abs(rect.height - expected) > 1) issue('height ' + rect.height + ', expected ' + expected);
        if (button.scrollWidth > button.clientWidth + 1 || button.scrollHeight > button.clientHeight + 1) issue('content overflows');
        const parts = [];
        for (const node of button.childNodes) {
          if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
            const range = document.createRange();
            range.selectNodeContents(node);
            parts.push(range.getBoundingClientRect());
          } else if (node.nodeType === Node.ELEMENT_NODE && visible(node) &&
                     !node.matches('.sr-only') && !['absolute','fixed'].includes(getComputedStyle(node).position)) {
            const r = bounds(node);
            if (r.width && r.height) parts.push(r);
          }
        }
        if (!parts.length) { issue('missing content'); continue; }
        const offset = (low, high) => (Math.min(...parts.map(p => p[low])) + Math.max(...parts.map(p => p[high])) - rect[low] - rect[high]) / 2;
        const dx = offset('left', 'right'), dy = offset('top', 'bottom');
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1) issue('center offset ' + dx + ', ' + dy);
        for (const icon of button.querySelectorAll('svg,.fluent,.spinner,.page-preview-spread-icon')) {
          if (!visible(icon)) continue;
          const r = bounds(icon);
          if (Math.abs(r.top + r.bottom - rect.top - rect.bottom) > 2) issue('icon off center');
        }
      }
      const probes=Object.fromEntries([...document.querySelectorAll('[data-layout-probe]')].map(el=>{const r=bounds(el),style=getComputedStyle(el);return[el.dataset.layoutProbe,{x:r.x,y:r.y,width:r.width,height:r.height,scrollWidth:el.scrollWidth,clientWidth:el.clientWidth,position:style.position,fontSize:parseFloat(style.fontSize)}];}));
      const geometry={...(xSidebarGeometry||{}),...(Object.keys(probes).length?{probes}:{})};
      results.push({name:scene.name,width:innerWidth,height:innerHeight,issues:[...new Set(issues)],...(Object.keys(geometry).length?{geometry}:{})});
    }
    return results;})();
  `;
const html = frames => '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:"><style>'+css+'\n*,*::before,*::after{animation:none!important;transition:none!important}</style></head><body>'+(frames[0]?.html??"")+'</body></html>';
try {
  const portFile = path.join(profile, "DevToolsActivePort");
  let port, endpoint;
  for(let attempt=0;attempt<100;attempt++){
    // Edge can exit its launcher successfully before the browser child writes
    // DevToolsActivePort. A zero exit is not a failure; keep the bounded wait.
    if(child.exitCode!==null&&child.exitCode!==0)throw Error("Offline browser did not start: "+child.exitCode);
    try {
      const lines=fs.readFileSync(portFile,"utf8").trim().split(/\r?\n/);
      if(/^\d+$/.test(lines[0]??"")&&lines[1]?.startsWith("/devtools/browser/")){[port,endpoint]=lines;break;}
    } catch(error) {
      // Chrome may have created the file but still hold its Windows write lock.
      if(!["ENOENT","EBUSY","EPERM","EACCES"].includes(error.code))throw error;
    }
    await pause(100);
  }
  if(!port||!endpoint)throw Error("Offline browser did not publish its debug endpoint");
  socket=new WebSocket("ws://127.0.0.1:"+port+endpoint);
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error("Offline browser handshake timeout")),10000);socket.onopen=()=>{clearTimeout(timer);resolve();};socket.onerror=()=>{clearTimeout(timer);reject(Error("Offline browser connection failed"));};});
  let id=0;
  socket.onmessage=event=>{const msg=JSON.parse(String(event.data)),call=pending.get(msg.id);if(!call)return;pending.delete(msg.id);clearTimeout(call.timer);if(msg.error)call.reject(Error(JSON.stringify(msg.error)));else call.resolve(msg.result);};
  const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const next=++id,timer=setTimeout(()=>{pending.delete(next);reject(Error("CDP timeout: "+method));},15000);pending.set(next,{resolve,reject,timer});socket.send(JSON.stringify({id:next,method,params,...(sessionId?{sessionId}:{})}));});
  closeBrowser = () => send("Browser.close");
  const target=await send("Target.createTarget",{url:"about:blank"});
  const {sessionId}=await send("Target.attachToTarget",{targetId:target.targetId,flatten:true});
  const page=(method,params={})=>send(method,params,sessionId);
  await page("Page.enable");
  await page("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:false});
  const fixture=path.join(directory,"fixture.html");
  fs.writeFileSync(fixture,html(scenes));
  await page("Page.navigate",{url:pathToFileURL(fixture).href});await pause(200);
  const evaluate=async frames=>{const result=await page("Runtime.evaluate",{expression:"(()=>{"+geometryBundle+";const scenes="+JSON.stringify(frames)+";return "+(nativeGeometry?geometryScript:script.trim())+"})()",awaitPromise:true,returnByValue:true});if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));return result.result.value;};
  const results=await evaluate(scenes);
  if(!results?.length||results.some(r=>r.width!==width||r.height!==height))throw Error("Requested viewport was not applied");
  if(artifacts){
    fs.writeFileSync(path.join(artifacts,width+"x"+height+".json"),JSON.stringify(results,null,2));
    for(const result of results){
      if(!result.issues.length&&!captureAll)continue;
      const frame=scenes.find(s=>s.name===result.name),name=width+"x"+height+"-"+frame.name;
      fs.writeFileSync(path.join(artifacts,name+".html"),html([frame]));await evaluate([frame]);
      const screenshot=await page("Page.captureScreenshot",{format:"png",captureBeyondViewport:false});
      fs.writeFileSync(path.join(artifacts,name+".png"),Buffer.from(screenshot.data,"base64"));
    }
  }
  process.stdout.write(JSON.stringify(results));
} finally {
  // Let Chromium release its profile handles before removing our fixture.
  if (socket?.readyState === WebSocket.OPEN) await closeBrowser?.().catch(() => {});
  for(const call of pending.values())clearTimeout(call.timer);
  socket?.close();
  // Only terminate the disposable browser that this test created.
  if(child.exitCode===null){const exited=new Promise(resolve=>child.once("exit",resolve));await Promise.race([exited,pause(3000)]);if(child.exitCode===null){child.kill();await Promise.race([exited,pause(3000)]);}}
  const target=path.relative(fs.realpathSync(tmpdir()),fs.realpathSync(directory));
  if(!target.startsWith("atsumi-global-layout-browser-")||target.includes("..")||path.isAbsolute(target))throw Error("Unexpected fixture cleanup target");
  try {
    fs.rmSync(directory,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  } catch (error) {
    // Antivirus/Chromium may retain a Windows handle after process exit. Do not
    // turn a valid measurement into a layout failure or touch another profile.
    if (!["EPERM", "EBUSY", "ENOTEMPTY"].includes(error.code)) throw error;
    process.stderr.write(`Retained locked disposable QA profile: ${directory}\n`);
  }
}
