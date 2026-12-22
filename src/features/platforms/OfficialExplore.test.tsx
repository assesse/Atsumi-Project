import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OfficialExplore } from "./OfficialExplore";
import { useExploreTabs, type ExploreSite } from "./ExploreTabs";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(), listen: vi.fn(), unlisten: vi.fn(), release: vi.fn(),
  measure: vi.fn(), observe: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: bridge.listen }));
vi.mock("./nativePlayerGeometry", () => ({
  measureNativePlayerGeometry: bridge.measure, observeNativePlayerGeometry: bridge.observe,
}));
const page = { site: "soop", back: false, forward: false, available: false, error: null };
const target = { id: "12345678-abcd-4bb2-9aab-000000000000", source: "soop", kind: "video", targetId: "4321", url: "https://vod.sooplive.com/player/4321" };
const open = vi.fn();
let root: Root, host: HTMLDivElement;
let receive: (event: {payload: typeof page}) => void, resize: () => void;
function Browse({ site, privacy }: { site: ExploreSite; privacy: boolean }) {
  const tabs = useExploreTabs(site, vi.fn(), open);
  return <OfficialExplore site={site} runtime="tauri" privacy={privacy} tabs={tabs} onOpen={open} />;
}
const render = async (site: ExploreSite = "soop", privacy = false) =>
  act(async () => root.render(<Browse key={site} site={site} privacy={privacy} />));
const click = async (label: string) => act(async () =>
  [...host.querySelectorAll("button")].find(button => button.getAttribute("aria-label") === label || button.textContent === label)!.click());
const actions = () => bridge.invoke.mock.calls.map(([, request]) => request.action);
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  bridge.listen.mockImplementation(async (_, handler) => { receive = handler; return bridge.unlisten; });
  bridge.invoke.mockImplementation(async (_, request) => ({ ...page, site: request.site }));
  bridge.observe.mockImplementation((_, refresh) => { resize = refresh; return bridge.release; });
  bridge.measure.mockImplementation(() => ({ player: {x:190,y:48,width:1000,height:700}, sequence:1, visible:true, muted:false, chat:null, occlusions:[] }));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each(["youtube", "soop", "chzzk"] as const)("presents only the fixed %s surface after privacy is lifted", async site => {
  await render(site,true);
  expect(bridge.invoke).not.toHaveBeenCalled();
  await render(site);
  expect(bridge.invoke).toHaveBeenCalledWith("official_explore", expect.objectContaining({site, action:"present"}));
  expect(host.querySelector("iframe")).toBeNull();
  await act(async () => resize());
  expect(actions()).toEqual(["present"]);
  await render(site,true);
  expect(actions()).toEqual(["present","hide"]);
  expect(bridge.unlisten).toHaveBeenCalledTimes(site === "youtube" ? 3 : 2);
  expect(host.textContent).toContain("프라이버시 모드");
});
it.each(["soop", "chzzk"] as const)("keeps %s history, rejects foreign events and conceals for a modal", async site => {
  await render(site);
  expect(host.textContent).not.toMatch(/아츠미 탐색|공식 홈|아츠미에서 열기/);
  await act(async () => receive({ payload: { ...page, site:"youtube", back:true } }));
  expect(host.querySelector('[aria-label="뒤로"]')).toBeDisabled();
  await act(async () => receive({payload: { ...page, site, back:true, ...{tab:1} }}));
  await click("뒤로");
  await click("새로고침");
  await click(site === "soop" ? "SOOP 홈으로" : "치지직 홈으로");
  expect(actions()).toEqual(["present","back","reload","home"]);
  await click("새 탭");
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(2);
  expect(bridge.invoke.mock.calls.at(-1)?.[1]).toMatchObject({tab:2,site,action:"present"});
  bridge.measure.mockReturnValueOnce({player:null,chat:null,visible:false,sequence:1,occlusions:[],muted:false});
  await act(async () => resize());
  expect(bridge.invoke.mock.calls.at(-1)?.[1].viewport.visible).toBe(false);
});
it.each(["soop","chzzk"] as const)("keeps VOD and routes only validated %s live channels", async site => {
  vi.useFakeTimers();
  try {
    const id = site === "soop" ? "example" : "a".repeat(32);
    const live = { ...target, source: site, kind:"channel", targetId:id,
      url: (site === "soop" ? "https://play.sooplive.com/" : "https://chzzk.naver.com/live/") + id };
    let ready = false;
    bridge.invoke.mockImplementation(async (_, request) => ({ ...page,site,tab:request.tab,back:true,
      target:ready ? live : target, sample:{title:"Player",live:null} }));
    await render(site);
    await act(async () => vi.advanceTimersByTimeAsync(500));
    expect(open).not.toHaveBeenCalled();
    ready = true;
    await act(async () => vi.advanceTimersByTimeAsync(3500));
    expect(open).toHaveBeenCalledExactlyOnceWith(live);
    expect(actions().at(-1)).toBe("back");
  } finally { vi.useRealTimers(); }
});
function YouTube({ privacy = false }: { privacy?: boolean }) {
  return <Browse site="youtube" privacy={privacy} />;
}
it("keeps tab selection, switches history ownership and replaces the last closed tab", async () => {
  await act(async () => root.render(<YouTube />));
  expect(host.textContent).not.toMatch(/공식 홈|아츠미 탐색|아츠미에서 열기/);
  await click("새 탭");
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(2);
  expect(bridge.invoke.mock.calls.at(-1)?.[1]).toMatchObject({tab:2,action:"present"});
  await act(async () => host.querySelector<HTMLButtonElement>('[role=tab]')!.click());
  expect(bridge.invoke.mock.calls.at(-1)?.[1]).toMatchObject({tab:1,action:"present"});
  await click("YouTube 탭 닫기");
  expect(actions()).toContain("close");
  await click("YouTube 탭 닫기");
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(1);
  expect(bridge.invoke.mock.calls.at(-1)?.[1].tab).toBeGreaterThan(2);
});
it("leaves normal videos in place and transfers an active broadcast once, restoring results", async () => {
  vi.useFakeTimers();
  try {
    let live = false;
    bridge.invoke.mockImplementation(async (_, request) => ({...page,site:"youtube",back:true,tab:request.tab,
      sample: { title:"Watch", live:live ? {id:"abcdefghijk",title:"Live",author:"Author",channel:null}:null }}));
    await act(async () => root.render(<YouTube />));
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(open).not.toHaveBeenCalled();
    expect(host.querySelector('[role=tab]')?.textContent).toBe("Watch");
    live = true;
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({id:"abcdefghijk",isLive:true,title:"Live"}));
    expect(actions().at(-1)).toBe("back");
    await act(async () => root.render(<YouTube privacy />));
    expect(host.textContent).not.toContain("Watch");
  } finally { vi.useRealTimers(); }
});
it("ignores a live response for a tab that is no longer selected", async () => {
  vi.useFakeTimers();
  try {
    let finish!: () => void;
    bridge.invoke.mockImplementation(async (_, request) => request.action==="sample" ? new Promise(resolve => {
      finish=()=>resolve({site:"youtube",tab:1,sample:{title:"Old",live:{id:"abcdefghijk"}}});
    }) : {...page,site:"youtube",tab:request.tab});
    await act(async () => root.render(<YouTube />));
    await act(async () => vi.advanceTimersByTimeAsync(240));
    await click("새 탭");
    await act(async () => finish());
    expect(open).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain("Old");
  } finally { vi.useRealTimers(); }
});

function menuHandler() {
  return bridge.listen.mock.calls.find(([event]) => event === "atsumi:youtube-video-menu")?.[1] as
    ((event: { payload: unknown }) => void) | undefined;
}
it("routes a YouTube card to a distinct canonical tab and ignores its old menu afterwards", async () => {
  await render("youtube");
  const send = menuHandler()!;
  await act(async () => send({payload: [1, "tab", "aB_cD-e1234"]}));
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(2);
  expect(bridge.invoke).toHaveBeenCalledWith("official_explore", expect.objectContaining({
    action: "present", tab: 2, start: "https://www.youtube.com/watch?v=aB_cD-e1234",
  }));
  await act(async () => send({payload: [1, "tab", "aB_cD-e1234"]}));
  expect(host.querySelectorAll('[role=tab]')).toHaveLength(2);
});
it("submits only one foreground video to the Atsumi queue, and reports errors", async () => {
  await render("youtube");
  const send = menuHandler()!;
  const id = "aB_cD-e1234";
  const post = () => send({payload:[1, "download", id]});
  await act(async () => {
    for (const payload of [null, [2,"download",id], [1,"download",id+"&t=1"], [1,"delete",id], [1,"download",id,"file"]]) send({payload});
    post(); post();
  });
  expect(bridge.invoke.mock.calls.filter(([method]) => method === "platform_media_download")).toEqual([
    ["platform_media_download", {reference:{provider:"youtube",kind:"video",externalId:id}, requestId:expect.any(String)}]
  ]);
  expect(host.textContent).toContain("다운로드 대기열에 추가했습니다");
  bridge.invoke.mockResolvedValueOnce({state: "completed"});
  await act(async () => post());
  expect(host.textContent).toContain("이미 녹화 목록에 저장된 영상입니다.");
  bridge.invoke.mockResolvedValueOnce({state: "downloading"});
  await act(async () => post());
  expect(host.textContent).toContain("이미 다운로드 중인 영상입니다.");
  bridge.invoke.mockRejectedValueOnce("설정에서 다운로드 폴더를 먼저 선택하세요.");
  await act(async () => post());
  expect(host.textContent).toContain("다운로드 폴더를 먼저 선택하세요");
  bridge.measure.mockReturnValue({ visible:false, player:null, occlusions:[] });
  await act(async () => resize());
  await act(async () => post());
  await render("youtube",true);
  await act(async () => post());
  expect(host.textContent).not.toContain("다운로드 폴더");
  expect(bridge.invoke.mock.calls.filter(([name]) => name === "platform_media_download")).toHaveLength(4);
});
it("routes a verified live card to Live without queuing it", async () => {
  await render("youtube");
  const id = "aB_cD-e1234", url = "https://www.youtube.com/watch?v=" + id;
  const live = { id, kind:"video", isLive:true, title:"LIVE", author:"Demo", url };
  bridge.invoke.mockResolvedValueOnce(live);
  await act(async () => menuHandler()!({payload:[1,"live",id]}));
  expect(open).toHaveBeenCalledExactlyOnceWith(live);
  expect(bridge.invoke.mock.calls.some(([key]) => key === "platform_media_download")).toBe(false);
});
it.each(["soop","chzzk"] as const)("keeps YouTube menu events out of %s", async site => {
  await render(site);
  expect(menuHandler()).toBeUndefined();
});
