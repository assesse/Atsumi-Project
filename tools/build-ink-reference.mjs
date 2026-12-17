// Run with node tools/build-ink-reference.mjs after editing the Ink handbook.
// The HTML remains directly readable from file:// with all requests offline.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import assert from "node:assert/strict";
const base = new URL("../docs/design-system/", import.meta.url);
const doc = readFileSync(new URL("ATSUMI_INK_V1.md", base), "utf8").replaceAll("\r", "");
const esc = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const inline = s => esc(s)
  .replace(/\*\*([^*]+)\*\*/g,"<strong>$1</strong>")
  .replace(/\x60([^\x60]+)\x60/g,"<code>$1</code>")
  .replace(/\[([^\]]+)\]\(([^)]+)\)/g,'<a href="$2">$1</a>')
  .replace(/\[(R\d\d)([^\]]*)\]/g,'<a href="#$1">[$1$2]</a>');
const chapters = doc.split(/^## /m).slice(1).map(s => {
  const [heading, ...lines] = s.trim().split("\n");
  return {id:heading.slice(0,2), title:heading.slice(3), lines};
});
assert.equal(chapters.length,13);
assert.equal(doc.match(/^\| R\d\d \|/gm)?.length,20);

function table(rows){
  const cells = row => row.slice(1,-1).split("|").map(s=>s.trim());
  const heads=cells(rows[0]);
  const tr = row => {
    const values=cells(row);
    assert.equal(values.length,heads.length,row);
    const id=/^R\d\d$/.test(values[0])?' id="'+values[0]+'"':"";
    return "<tr"+id+">"+values.map(s=>{
      const chip=/^#[0-9a-f]{6}$/i.test(s)?'<i class="swatch" style="background:'+s+'"></i>':"";
      return "<td>"+chip+inline(s)+"</td>";
    }).join("")+"</tr>";
  };
  return '<div class="grid" tabindex="0" role="region" aria-label="'+esc(heads.join(" · "))+'"><table><thead><tr>'+
    heads.map(s=>'<th scope="col">'+inline(s)+'</th>').join("")+
    "</tr></thead><tbody>"+rows.slice(2).map(tr).join("\n")+"</tbody></table></div>";
}

function render(lines){
  const result=[];
  for(let i=0;i<lines.length;){
    const s=lines[i];
    if(s.startsWith("|")) {
      const rows=[];
      while(lines[i]?.startsWith("|")) rows.push(lines[i++]);
      result.push(table(rows));
      continue;
    }
    if(/^(\d+\. |\- )/.test(s)) {
      const type=s.startsWith("-")?"ul":"ol",items=[];
      while(/^(\d+\. |\- )/.test(lines[i]||"")) items.push("<li>"+inline(lines[i++].replace(/^(\d+\. |\- )/,""))+"</li>");
      result.push("<"+type+">"+items.join("")+"</"+type+">");
      continue;
    }
    if(s.startsWith("### ")) result.push("<h3>"+inline(s.slice(4))+"</h3>");
    else if(s) result.push("<p>"+inline(s)+"</p>");
    i++;
  }
  return result.join("\n");
}
function image(name,caption) {
  const file="images/ink1-"+name+".png";
  assert.ok(existsSync(new URL(file,base)),file);
  return '<figure><a href="'+file+'" target="_blank" rel="noopener"><img src="'+file+'" alt="'+esc(caption)+'"></a><figcaption>'+esc(caption)+'</figcaption></figure>';
}
const measure=(values,fn)=>'<div class="measure">'+values.map(v=>'<figure><div>'+fn(v)+'</div><figcaption>'+v+' px</figcaption></figure>').join("")+'</div>';
const gallery=(title,html)=>'<div class="gallery"><span class="eyebrow">'+title+'</span>'+html+'</div>';
const sample=html=>'<div class="specimen">'+html+'</div>';
const sizes=[14,18,24,32];
const demos = {
  "02":sample('<span class="eyebrow">INK PALETTE</span><div class="strip">'+[...doc.matchAll(/\| (#[a-f0-9]{6}) \|/ig)].map(m=>'<i style="background:'+m[1]+'" title="'+m[1]+'"></i>').join("")+'</div><p>바탕과 경계 → 글자 → 강조와 상태 색상</p>'),
  "03":sample(measure([4,6,8,9,12],r=>'<div class="shape" style="border-radius:'+r+'px"></div>')+'<p>같은 54×44px 면에 적용한 모서리 반경이다. 가운데 8px은 버튼, 그 옆 9px은 검색창에 쓴다.</p>'),
  "04":sample(measure([14,16,18,20,24,32],n=>'<svg aria-hidden="true" width="'+n+'" height="'+n+'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="'+(n<=16?2.25:2)+'"><circle cx="10.2" cy="10.2" r="7.2"/><path d="m15.5 15.5 5.5 5.5"/></svg>')+'<p>새 검색 기호의 판독성 검수 예시다. 작은 크기에서 렌즈와 손잡이가 갈라지거나 뭉개지는지 본다. 32px은 빈 화면 안내용이다.</p>'),
  "05":'<div class="specimen" id="timing">'+measure(sizes,n=>'<i class="ring" aria-hidden="true" style="width:'+n+'px;height:'+n+'px;border-width:'+(n===32?3:n===24?2.5:2)+'px"></i>')+
    '<div class="knobs"><label for="elapsed">총량을 모르는 작업의 경과 시간　<output for="elapsed"></output></label><label><input type="checkbox" id="reduce"> 움직임 줄이기</label></div>'+
    '<input id="elapsed" type="range" min="0" max="12000" step="50" value="1250"><div role="status" id="wait"></div><p>슬라이더를 움직여 표시 시점을 비교한다. 위의 네 원은 크기 표본이며 아래 한 줄이 해당 시점의 화면이다.</p></div>',
  "06":sample('<div class="inspect"><button type="button" aria-pressed="true">동일함</button><button type="button" disabled>선택 해제</button></div><p>왼쪽은 누르면 바뀌는 필터다. 오른쪽은 선택한 항목이 없어 실행할 수 없는 예시다.</p>'),
  "07":gallery("원형 · 사용자가 제공한 Hitomi Explore",image("hitomi","검색 → 조건 → 실행과 부가 기능. 이미지를 누르면 원래 배율로 열린다."))+
    gallery("구현 화면 · 동일한 1,280px 창에서 캡처",[
      ["Danbooru","Danbooru　태그·번호, 랜덤과 활동"],["SOOP","SOOP　검색 종류"],["YouTube","YouTube　종류와 정렬"],["Pinterest","Pinterest　검색, 홈, 공식 웹"],["pixiv","pixiv　검색 아래 별도 줄에 계정 상태 표시"],["Archive","녹화 목록　제목과 채널을 입력 즉시 필터링"]
    ].map(([key,label])=>image("search-"+key+"-1280",label)).join("")+
    '<div class="panes" style="margin-top:20px">'+image("search-YouTube-400","400px 예시 · 조건을 다음 줄에 표시")+image("search-Pinterest-400","400px 예시 · 부가 동작을 다음 줄에 표시")+'</div>')+
    gallery("검색 범위 · 같은 위치에서 전환",image("parity-youtube-explore","전체 탐색 · 외부 검색과 정렬")+image("parity-youtube-favorites","즐겨찾기 · 영상과 채널의 저장 목록에서만 검색"))+
    gallery("내 즐겨찾기 · 목록과 분류의 왼쪽 맞춤",image("parity-hitomi-favorites","Hitomi · 수량이 여섯 자리가 돼도 분류 위치 유지")+image("parity-pinterest-favorites","Pinterest · 계정 연결을 지원할 때 내 보드 추가")+image("parity-pixiv-favorites","pixiv · 계정 확인 안내는 분류 아래에 표시"))+
    gallery("목록별 도구",image("parity-soop-screenshots","SOOP · 스크린샷 새로고침과 저장 폴더 열기")+image("parity-youtube-downloads","YouTube · 녹화 목록과 저장 수량")+image("parity-hitomi-downloads","Hitomi · 세 검사는 한 묶음으로 배치하고 전체 다운로드까지 16px 간격 유지"))+
    gallery("목록의 마지막 카드 아래 · 1,280px 앱 화면",'<div class="panes">'+image("list-numbered","Hitomi · 현재 번호를 직접 입력하고 전체 페이지 수를 확인한다.")+image("list-open","Danbooru · 전체 페이지 수가 없어도 현재 번호를 입력할 수 있다.")+'</div>'+image("list-more","YouTube 스크린샷 · 다음 묶음은 이미 본 결과 아래에 추가한다.")),
  "08":gallery("AI 분류 · 예시 데이터",'<div class="panes">'+image("ai","410px 패널 · 필터 4열, 비교 버튼과 근거 펼치기")+image("ai-settings","설정 펼침 · 모델과 분석 한도, 유료 전송 안내")+'</div>')+
    gallery("판본 검토 · 테스트 작품 19장",image("comparison","보이는 구간을 감싸는 창과 세 가지 표시 필터 · 왼쪽 하단은 Ctrl 선택과 Shift 범위 안내")+image("comparison-end","17·18·19장 중 어디를 눌러도 같은 마지막 범위가 보인다. 세로선과 개별 열 강조는 없다."))+
    gallery("추가됨 위에 포인터를 둔 상태",'<div class="panes">'+image("on-hover","켜짐 · 로즈색 글자와 테두리")+image("off-hover","꺼짐 · 중립색 글자와 테두리")+'</div>')+
    gallery("설정 · 공통 위계",'<div class="panes">'+image("general","일반 · 저장 위치와 시작 동작")+image("settings","Hitomi · 카드와 목록, 탐색 규칙")+'</div>'+image("about","프로그램 정보 · 오른쪽 업데이트 확인")+image("auto-find","Auto Find · 라벨 15px과 선택지 13px")),
  "10":sample('<div class="branch"><div><b>01　화면</b><small>사용자 입력과 임시 표시</small></div>→<div><b>02　기능 계층</b><small>진행 중 요청과 취소 의도</small></div>→<div><b>03　백엔드</b><small>검증, 저장, 실행 결과</small></div></div><p>결과는 반대 방향으로 돌아온다. 화면은 응답의 작업 ID와 버전을 확인하고 유효한 결과만 표시한다.</p>'),
  "11":gallery("초점 검수",image("favorites-focus","Hitomi 즐겨찾기 · 로즈색 초점은 바깥 한 겹이다."))
};
const css = String.raw`
*{box-sizing:border-box}
:root{color-scheme:dark;--ink:#f2eff3;--muted:#b1abb7;--rose:#e8a0ae;--line:#45404c;--surface:#211e26;--hover:#34313d;--wash:#2a252e;--paper:#17151b;font:15px/1.72 "Pretendard Variable",Pretendard,"Segoe UI","Malgun Gothic",sans-serif;background:var(--paper);color:var(--ink);scroll-padding-top:22px}
body{margin:0;word-break:keep-all;overflow-wrap:anywhere}button,input{color:inherit;font:inherit}a{color:var(--rose);text-decoration-thickness:1px;text-underline-offset:4px}button,a,input{outline-offset:4px}button{cursor:pointer}a:hover{color:white}:focus-visible{outline:2px solid var(--rose)}
body>div{margin:auto;max-width:1620px;display:grid;grid-template-columns:248px minmax(0,1fr)}
aside{background:#151319;padding:30px 20px;height:100vh;position:sticky;top:0;overflow:auto;border-right:1px solid var(--line);font-size:14px}
.brand{display:flex;align-items:center;gap:12px;text-decoration:none;color:inherit;font-size:18px;font-weight:700;letter-spacing:-.5px}
.brand i{background:#d97a8d;color:#211e26;width:32px;height:32px;line-height:32px;text-align:center;border-radius:9px;font-weight:800;font-style:normal}
.brand b{font-size:12px;color:var(--rose);margin-left:auto}
aside input{width:100%;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:24px auto 4px}aside input:focus{outline:none;border-color:var(--rose);box-shadow:0 0 0 3px #d97a8d26}#hits{min-height:22px;margin:0 0 6px;font-size:13px;color:var(--muted)}
nav a,.source{display:block;padding:8px 10px;color:#d5d0d7;text-decoration:none;border-radius:7px;margin:1px 0}
nav a:hover,.source:hover{background:var(--surface)}nav a[aria-current]{background:#3b252e;color:var(--rose)}
nav a span{color:var(--muted);margin-right:13px;font:12px Consolas,monospace}
aside footer{border-top:1px solid var(--line);padding-top:12px;margin-top:18px}
main{min-width:0;padding:clamp(20px,4.5vw,72px);max-width:1290px;margin-inline:auto}
header{padding:0 0 36px}header>small,h2>span,.eyebrow{display:block;color:var(--rose);font:600 13px/20px "Segoe UI",sans-serif;letter-spacing:1.4px}
h1{font-size:clamp(34px,4.5vw,64px);line-height:1.06;margin:18px 0;font-weight:700;letter-spacing:-.04em}
header>p{max-width:650px;font-size:17px;margin:0 0 24px}
.lead{font-size:14px;color:var(--muted)}.start{display:flex;gap:10px;flex-wrap:wrap}.start a{font-size:14px;font-weight:600;background:#29252e;border:1px solid var(--line);padding:7px 14px;border-radius:8px;color:#f2eff3;text-decoration:none}.start a:first-child,.start a:hover{background:#d97a8d;color:#17151b;border-color:#d97a8d}
section{padding:38px 0;border-top:1px solid var(--line);min-width:0}h2{font-size:clamp(24px,2.4vw,32px);letter-spacing:-.04em;line-height:1.35;margin:0 0 24px}h2 span{margin-bottom:6px}h3{font-size:20px;margin:32px 0 10px;letter-spacing:-.02em}p,li{color:#dad5dd}p{max-width:84ch}strong{color:#fff}ol,ul{padding-left:22px}li{margin:8px 0;padding-left:5px}li::marker{color:var(--rose)}
.grid{margin:20px 0;border-radius:10px;border:1px solid var(--line);overflow:auto}
table{background:#1e1b22;border-collapse:collapse;width:100%;font-size:14px;line-height:1.65;min-width:555px}
td,th{padding:13px 16px;text-align:left;vertical-align:top}thead{background:var(--wash)}th{white-space:nowrap}td{border-top:1px solid #3c3742;color:#d5d0d7}tr:hover td{background:#29252f}td:first-child{font-weight:600;color:var(--ink);min-width:112px}td:not(:last-child){border-right:1px solid #39343e}
code,.measure figcaption{font:14px/1.5 Consolas,monospace;color:#e9dfe6}
.swatch{display:inline-block;width:21px;height:21px;margin-right:10px;vertical-align:middle;border:1px solid #ffffff40;border-radius:5px}
#s02 table:first-of-type td:nth-child(2){white-space:nowrap}#s13 table{min-width:680px}#s13 td:first-child{min-width:50px;color:var(--rose)}#s13 td:nth-child(2){width:20%}
tr:target{background:#452933}
.specimen,.gallery{background:var(--surface);padding:clamp(13px,2vw,23px);border-radius:12px;border:1px solid var(--line);margin:20px 0}
.measure{display:flex;align-items:center;flex-wrap:wrap;justify-content:space-evenly;gap:18px}
figure{margin:0}figcaption{font-size:14px;color:var(--muted);margin-top:9px}
.measure figure{text-align:center;min-width:54px}.measure figure>div{height:52px;display:grid;place-items:center}.shape{width:54px;height:44px;background:#d97a8d26;border:1px solid var(--rose)}
.strip{display:flex;height:42px;overflow:hidden;border-radius:8px;margin:12px 0}.strip i{flex:1}
.gallery figure+figure{margin-top:20px}.gallery img{display:block;max-width:100%;height:auto;width:auto;border-radius:7px;margin:auto}.gallery a{display:block;cursor:zoom-in}
.panes{display:grid;grid-template-columns:1fr 1fr;gap:18px}.panes figure+figure{margin:0}
.specimen p,.gallery p{font-size:14px;margin-top:6px}.gallery .eyebrow{margin-bottom:14px}
.ring{display:inline-block;border-radius:100%;border-style:solid;border-color:#645360;border-top-color:#e8a0ae;animation:spin .8s linear infinite;flex:none}
@keyframes spin{to{transform:rotate(1turn)}}[data-still] .ring{animation:none;border-color:#e8a0ae;border-right-color:transparent}
@media(prefers-reduced-motion:reduce){.ring{animation:none!important}}
#wait{display:flex;align-items:center;gap:12px;min-height:54px;font-size:15px;padding:12px;background:#17151b;border-radius:8px;margin-top:12px}
.knobs{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-top:20px;font-size:14px}
input{accent-color:#d97a8d}input[type=range]{width:100%}output{font-variant-numeric:tabular-nums;color:var(--rose)}
.inspect{display:flex;gap:8px;flex-wrap:wrap}.inspect button{background:var(--surface);border:1px solid #5a5361;border-radius:8px;padding:0 10px;height:32px;line-height:1;font-size:13px;font-weight:600}
.inspect [aria-pressed=true]{color:var(--rose);background:#d97a8d26;border-color:var(--rose)}.inspect button:enabled:hover{background:var(--hover)}.inspect button:disabled{opacity:.45;cursor:default}
.branch{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px}.branch div{display:grid;gap:6px}.branch small{font-size:13px;color:var(--muted)}.branch b{color:var(--rose)}
[hidden]{display:none!important}
@media(max-width:850px){body>div{display:block}aside{height:auto;position:relative;padding:16px;border:0;border-bottom:1px solid var(--line)}aside footer{display:none}nav{display:flex;overflow:auto;gap:6px}nav a{flex:none}aside input{margin:12px 0 0}#hits:empty{display:none}.panes{grid-template-columns:1fr}.grid{border-radius:6px}td,th{padding:10px}header{padding-top:10px}}
@media print{aside,.start,.knobs{display:none}body>div{display:block}main{padding:0}section{break-before:page}tr,figure,.specimen{break-inside:avoid}table{min-width:0!important;font-size:10pt}*{background-color:white;color:black!important}.grid{overflow:visible}}
`;
const script = String.raw`
const all = selector => [...document.querySelectorAll(selector)];
const field=document.querySelector("#filter"), sections=all("main section"), links=all("nav a");
function match() {
  const words=field.value.trim().toLowerCase().split(/\s+/);
  let found=0;
  sections.forEach((s,i) => {
    const matches=words.every(w=>s.textContent.toLowerCase().includes(w));
    s.hidden=links[i].hidden=!matches;
    if(matches)found++;
  });
  document.querySelector("#hits").textContent=field.value ? found+"개 장 일치" : "";
  document.querySelector("main header").hidden=!!field.value;
  document.querySelector("#empty").hidden=found!==0;
}
field.addEventListener("input",()=>{match();window.scrollTo(0,0)});
field.addEventListener("keydown",e=>{if(e.key==="Escape"){field.value="";match()}});
document.addEventListener("click",e=>{
 const target=e.target.closest('a[href^="#"]');
 if(target && field.value && !target.closest("nav")){field.value=""; match()}
});
function current() {
 const first=sections.filter(s=>!s.hidden);
 const here=first.filter(s=>s.getBoundingClientRect().top<120).at(-1)||first[0];
 links.forEach(a=>{if(here&&a.hash==="#"+here.id)a.setAttribute("aria-current","location");else a.removeAttribute("aria-current")});
}
addEventListener("scroll",current,{passive:true});current();
const timer=document.querySelector("#elapsed"), still=document.querySelector("#reduce");
function chooseTime(){
 const t=+timer.value;
 document.querySelector("output").textContent=t+"ms";
 const quiet=still.checked||matchMedia("(prefers-reduced-motion:reduce)").matches;
 document.querySelector("#timing").toggleAttribute("data-still",quiet);
 const label=t<100?"입력 접수 · 별도 대기 표시 없음":t<250?"변경 중 · 현재 선택 유지":t<1000?"목록 준비 중 · 이전 결과 유지":t<3000?"목록 불러오는 중":t<10000?"서버 응답 대기 중 · 다른 탭 사용 가능":"목록 응답 대기 중 · 지원되는 작업은 취소 가능";
 const output=document.querySelector("#wait");output.textContent=label;
 if(t>=1000){const r=document.createElement("i");r.setAttribute("aria-hidden","true");r.className="ring";r.style.cssText="width:18px;height:18px;border-width:2px";output.prepend(r)}
}
timer.addEventListener("input",chooseTime);still.addEventListener("change",chooseTime);chooseTime();
const demo=document.querySelector(".inspect button[aria-pressed]");
demo.onclick=()=>demo.setAttribute("aria-pressed",String(demo.getAttribute("aria-pressed")!=="true"));
`;
const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Atsumi Ink 1.0 · 디자인 명세</title>
<style>${css}</style></head>
<body id="top"><div>
<aside><a class="brand" href="#top"><i>A</i> Atsumi Ink <b>1.0</b></a>
<input id="filter" type="search" aria-label="명세 검색" placeholder="검색　로딩, 아이콘, 색상…"><div id="hits" role="status"></div>
<nav aria-label="장 선택">${chapters.map(ch=>'<a href="#s'+ch.id+'"><span>'+ch.id+'</span>'+ch.title+'</a>').join("\n")}</nav>
<footer><a class="source" href="ATSUMI_INK_V1.md">명세 원문 ↗</a><a class="source" href="DECISION_HISTORY.md">결정 이력 ↗</a></footer></aside>
<main><header><small>ATSUMI　/　DESIGN SYSTEM　　1.0</small><h1>제품 디자인 명세</h1>
<p>같은 행동을 같은 위치에서 찾을 수 있도록, 화면의 치수부터 처리 결과를 확인하는 방법까지 정합니다.</p>
<p class="lead">2026.12.17　·　데스크톱　·　13개 장　·　공개 설계 기준 20종<br>원형 외의 화면은 실제 앱 컴포넌트와 검증용 데이터로 촬영했습니다.</p>
<div class="start"><a href="#s07">검색창 비교</a><a href="#s08">판본과 설정</a><a href="#s05">로딩 실험</a><a href="#s13">근거 20종</a></div></header>
<p hidden id="empty">일치하는 장이 없습니다. 검색어를 줄이거나 Esc를 눌러 보세요.</p>
${chapters.map(ch=>'<section id="s'+ch.id+'"><h2><span>INK　/　'+ch.id+'</span>'+esc(ch.title)+'</h2>'+(demos[ch.id]||"")+render(ch.lines)+'</section>').join("\n")}
</main></div><script>${script}</script></body></html>\n`;
writeFileSync(new URL("INK_REFERENCE.html",base),html);
