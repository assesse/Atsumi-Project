// Bundle only the LAN host. Do not copy build outputs, profiles or node_modules.
import {build} from 'esbuild';
import {readFileSync, readdirSync, mkdirSync, writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
const dir=path.join(root,'mobile-library','pc');
const out=path.join(root,'.runtime','mobile-tools');
const lock=JSON.parse(readFileSync(path.join(dir,'package-lock.json'),'utf8'));
const utf8=file=>readFileSync(path.join(dir,file),'utf8').replaceAll('\r\n','\n');
const result=await build({
  absWorkingDir:dir,entryPoints:['server.mjs'],format:'esm',platform:'node',target:'node24',
  write:false, bundle:true,metafile:true,charset:'utf8',legalComments:'inline',
  banner:{js:"import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"},
  define:{'process.env.ATSUMI_BUNDLED_LIBRARY':'"yes"'}
});
const deps=new Set();
for (const p of Object.keys(result.metafile.inputs)) {
  if (p.includes('..') || path.isAbsolute(p)) throw Error('Unexpected service input');
  if(!p.startsWith('node_modules/'))continue;
  const pkg=Object.keys(lock.packages).filter(x=>x && p.startsWith(x+'/')).sort((a,b)=>b.length-a.length)[0];
  if(!pkg || !lock.packages[pkg].integrity)throw Error('Dependency not locked');
  deps.add(pkg);
}
let notices='';
for (const p of [...deps].sort()){
  const license=readdirSync(path.join(dir,p)).find(x=>/^licen[sc]e(\..+)?$/i.test(x));
  if(!license)throw Error('Missing license '+p);
  notices+=p.slice(13)+' '+lock.packages[p].version+'\n'+utf8(p+'/'+license).trim()+'\n\n';
}
if (!notices) throw Error('No dependencies bundled');
mkdirSync(out);
function save(name,text){writeFileSync(path.join(out,name),text,{flag:'wx'});}
for (const p of ['start.ps1','wake-desktop.ps1','pc-manager.mjs','manage.mjs']) save(p,utf8(p));
save('server.mjs',result.outputFiles[0].text);
save('THIRD-PARTY.txt',notices);
