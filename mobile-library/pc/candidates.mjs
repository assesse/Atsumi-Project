// Desktop parity: read_auto_find_candidates, matchesGlobalSearchRules and
// autoFindFavoriteMatches. Keep discovery history intact when filters change.
import {createHash} from 'node:crypto';

const normalize=s=>s.trim().toLowerCase().replace(/\\_/g,'_').replace(/[\s_]+/g,'_');
const token=s=>normalize(s).replace(/^tag:/,'');
const key=(ns,s)=>ns+':'+normalize(s);

function visible(row,include,exclude,favorites,recorded){
  const full=row.artists.some(n=>n.trim());
  const follow=(ns,v)=>v&&favorites.has(key(ns,v));
  // Recorded group matches may describe a second group. A legacy artist
  // match may supplement a missing byline, never replace a complete one.
  if(!(full?row.artists:[row.artist]).some(v=>follow('artist',v))&&!follow('group',row.group)
     &&!recorded.some(({ns,v})=>(ns==='group'||ns==='artist'&&!full)&&follow(ns,v)))return false;
  if(!include.size&&!exclude.size)return true;
  const values=new Set([...row.tags,...[row.artist,...row.artists].map(a=>'artist:'+a),
    ...(row.group?['group:'+row.group]:[]),...row.series.map(v=>'series:'+v),
    ...row.characters.map(v=>'character:'+v),'language:'+row.language].map(token));
  for(const v of exclude)if(values.has(v))return false;
  for(const v of include)if(!exclude.has(v)&&!values.has(v))return false;
  return true;
}

function project(db,run){
  const rules=db.prepare('SELECT search_include_tags_json i,search_exclude_tags_json e FROM settings LIMIT 1').get();
  const include=new Set(JSON.parse(rules.i).map(token)),exclude=new Set(JSON.parse(rules.e).map(token));
  const favorites=new Set(db.prepare("SELECT namespace,value FROM favorites WHERE namespace IN ('artist','group')").all().map(r=>key(r.namespace,r.value)));
  const reasons=new Map();
  for(const r of db.prepare('SELECT gallery_id id,namespace ns,value v FROM auto_find_candidate_matches WHERE run_id=?').iterate(run)){
    if(!reasons.has(r.id))reasons.set(r.id,[]);
    reasons.get(r.id).push(r);
  }
  const rows=db.prepare('SELECT c.gallery_id id,c.title,c.artist,c.artists_json artists,c.group_name AS "group",'+
    ' c.pages,c.language,c.tags_json tags,c.series_json series,c.characters_json characters,'+
    ' c.favorite_namespace ns,c.favorite_value v FROM auto_find_candidates c WHERE c.run_id=?'+
    ' AND NOT EXISTS(SELECT 1 FROM auto_find_exclusions e WHERE e.gallery_id=c.gallery_id)'+
    ' AND NOT EXISTS(SELECT 1 FROM download_entries d WHERE d.gallery_id=c.gallery_id)'+
    ' AND NOT EXISTS(SELECT 1 FROM duplicate_hidden_galleries h WHERE h.gallery_id=c.gallery_id'+
    ' AND NOT EXISTS(SELECT 1 FROM exploration_restored_galleries r WHERE r.gallery_id=c.gallery_id))'+
    ' ORDER BY c.published_rank DESC,c.gallery_id DESC');
  const items=[],digest=createHash('sha256').update(run);
  for(const {ns,v,artists,tags,series,characters,...fields} of rows.iterate(run)){
    const item={...fields,artists:JSON.parse(artists),tags:JSON.parse(tags),series:JSON.parse(series),characters:JSON.parse(characters)};
    if(!visible(item,include,exclude,favorites,reasons.get(item.id)||[{ns,v}]))continue;
    digest.update(JSON.stringify(item));items.push(item);
  }
  return {items,revision:digest.digest('base64url')};
}

// All pages and progress checks share one read-only projection per database version.
export class Candidates {
  read(db){
    db.exec('BEGIN');
    try{
      const version=db.prepare('PRAGMA data_version').get().data_version;
      const run=db.prepare('SELECT run_id id,state,total_favorites total,completed_favorites done,candidates_found found FROM auto_find_runs ORDER BY started_at DESC,run_id DESC LIMIT 1').get()||null;
      if(!run)return {run,items:[],revision:'empty'};
      if(this.db!==db||this.version!==version||this.runId!==run.id){
        this.snapshot=project(db,run.id);
        this.version=version;this.runId=run.id;this.db=db;
      }
      return {run,...this.snapshot};
    }finally{db.exec('ROLLBACK');}
  }
}
