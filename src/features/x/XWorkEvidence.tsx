import { useEffect, useRef, useState } from "react";
import type { XCreatorSummary, XMediaSearchApi, XWorkEvidence as Evidence, XWorkInfo } from "./xMediaSearchApi";
import { isXCreatorPostLink } from "./xMediaSearchApi";
import { SourceText } from "./XPageEvidence";
import { classifySourceUrl, sourceRoleBadgeText } from "./xSourceSites";

export function XWorkEvidence({api,jobId,sourceKey,phrase,busy,onCreators}:{api:XMediaSearchApi;jobId:string;sourceKey:string;phrase:string;busy:boolean;onCreators?:(creators:XCreatorSummary[])=>void}){
  return <WorkEvidence key={`${jobId}:${sourceKey}`} api={api} jobId={jobId} phrase={phrase} busy={busy} onCreators={onCreators}/>;
}
function WorkEvidence({api,jobId,phrase,busy,onCreators}:{api:XMediaSearchApi;jobId:string;phrase:string;busy:boolean;onCreators?:(creators:XCreatorSummary[])=>void}){
  const [data,setData]=useState<Evidence|null>(null),[error,setError]=useState(""),[opening,setOpening]=useState(false);
  const reportCreators=useRef(onCreators);reportCreators.current=onCreators;
  useEffect(()=>{
    reportCreators.current?.([]);
    if(!api.workEvidence)return;
    let live=true;
    void api.workEvidence(jobId).then(value=>{if(live){setData(value);reportCreators.current?.(value.creators??[]);}}).catch(()=>{if(live)setError("작품·판매 정보를 확인하지 못했습니다.");});
    return()=>{live=false;};
  },[api,jobId]);
  if(!api.workEvidence)return null;
  const open=async(index:number,origin=false)=>{
    if(!data||opening||busy||!api.openWorkEvidence)return;
    setOpening(true);setError("");try{if(origin)await api.openWorkEvidence(jobId,data.reportId,index,true);else await api.openWorkEvidence(jobId,data.reportId,index);}catch{setError("출처 페이지를 열지 못했습니다.");}finally{setOpening(false);}
  };
  const groups=new Map<string,{work:XWorkInfo;index:number}[]>();
  data?.works.forEach((work,index)=>{const key=work.context?`group-${work.context.group}`:`legacy-${index}`;const group=groups.get(key)||[];group.push({work,index});groups.set(key,group);});
  const groupEntries=[...groups];
  const primaryGroups=groupEntries.filter(([,entries],i)=>i===0||entries.some(({work})=>{
    const role=classifySourceUrl(work.url).role;
    return ["source_link","supported"].includes(work.context?.status||"")||role==="store"||role==="viewer";
  })).slice(0,6);
  const otherGroups=groupEntries.filter(([key])=>!primaryGroups.some(([primary])=>primary===key));
  const source=(work:XWorkInfo,index:number)=>{
    const context=work.context;
    const site=classifySourceUrl(work.url);
    const badge=sourceRoleBadgeText(site);
    const linked=!context||!["unverified","conflict"].includes(context.association);
    const hasFacts=work.codes.length>0||work.sale.length>0;
    const facts=<dl>{[...work.codes,...work.sale].map((field,i)=><div key={i}><dt title={field.source}>{field.label}</dt><dd><SourceText text={field.value} phrase={phrase}/></dd></div>)}</dl>;
    const statusLabel=context?{candidate:"후보",supported:"양쪽 일치",source_link:"게시자 링크",conflict:"정보 충돌 · 연결 보류",page:"연결 출처"}[context.status]:null;
    const pageTag=context?.pageStatus==="unavailable"?"페이지 읽기 실패 · 검색 후보 유지":context?.pageStatus==="not_read"?"미확인":null;
    const missingTag=work.codes.length===0&&work.sale.length===0?"품번·판매 정보 미확인":work.codes.length>0&&work.sale.length===0?"판매 미확인":work.codes.length===0&&work.sale.length>0?"품번 미확인":null;
    return <div className="x-work-source" key={index}>
      <div className="x-media-search-badges">
        {badge?<span className={`x-media-search-badge is-${site.role}`}>{badge}</span>:null}
        {site.inApp?<span className="x-media-search-badge is-in-app">앱에서 열기</span>:null}
        {statusLabel?<span className={`x-work-chip${context?.status==="conflict"?" is-conflict":""}`}>{statusLabel}</span>:null}
      </div>
      <h4><button type="button" className="x-media-search-title" disabled={busy||opening} title={work.url} onClick={()=>void open(index)}><SourceText text={work.title||"출처에 표시된 작품 정보"} phrase={phrase}/> <small>{new URL(work.url).hostname}</small></button></h4>
      {context?.pageTitle&&context.pageTitle!==work.title?<p className="x-work-subline"><SourceText text={context.pageTitle} phrase={phrase}/></p>:null}
      {linked&&hasFacts?facts:null}
      {!linked&&hasFacts?<details className="x-work-unlinked"><summary>보류된 페이지 정보</summary>{facts}</details>:null}
      <div className="x-work-meta-row">
        {work.rootUrl!==work.url&&isXCreatorPostLink(work.rootUrl)&&new URL(work.rootUrl).hostname==="x.com"?<button type="button" className="x-work-evidence-origin" title={work.rootUrl} disabled={busy||opening} onClick={()=>void open(index,true)}>{work.origin}</button>:<span className="x-work-evidence-origin" title={work.rootUrl}>{work.origin}</span>}
        {pageTag?<span className="x-work-meta-tag">{pageTag}</span>:null}
        {missingTag?<span className="x-work-meta-tag" title={work.titleEvidence?.source}>{missingTag}</span>:null}
        {work.ambiguous?<span className="x-work-meta-tag">다중 항목</span>:null}
      </div>
      {context?.claims.length?<details className="x-work-claims"><summary>근거 {context.claims.length}</summary>{context.reasons.map(reason=><p key={reason} className="x-media-search-muted">{reason}</p>)}{context.claims.map((claim,i)=><div key={i}><b>{claim.provider==="saucenao"?"SauceNAO":"Google Lens"} {claim.position}</b>{claim.similarity!==null?<span> · {claim.similarity}%</span>:null}<p><SourceText text={claim.title} phrase={phrase}/></p>{claim.creator?<p>{claim.creator}</p>:null}{claim.metadata.map((field,j)=><p key={j}>{field.label}: <SourceText text={field.value} phrase={phrase}/></p>)}</div>)}</details>:null}
    </div>;
  };
  const renderGroups=(entries:typeof groupEntries)=><ul>{entries.map(([key,items])=><li key={key} className="x-work-group">{items.length>1?<p className="x-work-group-label">연관 출처 {items.length}</p>:null}{items.map(({work,index})=>source(work,index))}</li>)}</ul>;
  return <section className="x-work-evidence" aria-label="작품·판매 정보" aria-busy={!data&&!error}>
    <div className="x-work-evidence-header">
      <h3>작품·판매 정보</h3>
      {!data&&!error?<span role="status" className="x-media-search-inline-status"><i className="x-media-search-spinner" aria-hidden="true"/>확인 중</span>:null}
      {data?<span className="x-work-evidence-summary">{data.examined}개 확인{data.unavailable?` · ${data.unavailable}개 읽기 실패`:""}{data.limited?" · 일부 정보만 확인됨":""}</span>:null}
    </div>
    {data?<>
      {!onCreators&&data.creators?.length?<div className="x-work-creators" aria-label="발견된 원작자 및 그룹">
        {data.creators.map((item,i)=><span key={`${item.kind}:${item.name}:${i}`} className={`x-work-creator-chip is-${item.kind}`}><b>{item.kind==="group"?"그룹·서클":"원작자"}</b> <span><SourceText text={item.name} phrase={phrase}/></span> <small>{item.sites.join(" · ")}</small></span>)}
      </div>:null}
      {data.works.length?<>{renderGroups(primaryGroups)}{otherGroups.length?<details className="x-work-alternatives"><summary>기타 출처 {otherGroups.length}개</summary>{renderGroups(otherGroups)}</details>:null}</>:<p className="x-media-search-muted">{data.examined?"확인한 페이지에서 명시된 작품 코드를 찾지 못했습니다.":"출처 페이지의 작품 정보를 읽지 못했습니다."}</p>}
      {data.sourceStatus==="unavailable"?<p className="x-media-search-muted">게시물·타래의 등록 링크를 확인하지 못했습니다.</p>:data.sourceStatus==="partial"?<p className="x-media-search-muted">게시물·타래의 등록 링크는 일부만 확인했습니다.</p>:null}
    </>:null}
    {error?<p role="status">{error}</p>:null}
  </section>;
}
