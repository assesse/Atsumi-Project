import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { backend } from "../../api/backend";
import { AppShell } from "../../app/AppShell";
import { HitomiFeature } from "./HitomiFeature";
import { ThumbnailProvider, ThumbnailClient } from "../../thumbnail";
import { mockGalleries } from "../../data/mockGalleries";
import type { FavoriteRecord, GallerySummary } from "../../api/contracts";
import { libraryApi, snapshotFor, targetFor } from "../personalLibrary/api";

vi.mock("../../hooks/useWindowPlacement", () => ({ useWindowPlacement: () => {} }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });
it("updates album, author, group and tag markers on the visible PC card after a companion write", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  localStorage.setItem("atsumi.tutorial.dismissed.v1", "true");
  const saved = await backend.settingsGet(); if (!saved.ok) throw Error("Missing fixture settings");
  vi.spyOn(backend, "settingsGet").mockResolvedValue({ ok: true, data: { ...saved.data, downloadOverlapAutoMode: "off", privacyMode: false, privacyOnStartup: false } });
  const g = mockGalleries[0]!;
  const data: GallerySummary = { id:g.id, title:g.title, artist:"Blue", group:"Forest", pages:3,
    language:g.language, tags:["sunset","cloud"], series:[], characters:[], publishedRank:10, popularity:0, thumbnailWidth:200, thumbnailHeight:300 };
  const submit = vi.spyOn(backend, "searchSubmit").mockResolvedValue({ ok:true, data:{ queryId:"shared-fixture", firstPage:{ page:1, totalPages:1, items:[data,{...data,id:mockGalleries[1]!.id,artist:"unknown_artist",title:"Group only"}] } } });
  vi.spyOn(backend, "downloadEntriesList").mockImplementation(async req => ({ ok:true, data:{ page:req.page,totalItems:0,entries:[] } }));
  let keys: FavoriteRecord[] = [];
  vi.spyOn(backend, "favoritesList").mockImplementation(async () => ({ ok:true, data:keys }));
  const runtime = Object.getOwnPropertyDescriptor(backend,"runtime")!;
  const shellApi = Object.create(backend,{runtime:{value:"browser-mock"}});
  const client = new ThumbnailClient({ resolve: () => ({ kind: "missing", reason: "fixture" }) });
  const container = document.createElement("div"); document.body.append(container); const root = createRoot(container);
  const wait = async (ms=40) => act(async () => { await new Promise(resolve => setTimeout(resolve,ms)); });
  const returned = async () => { window.dispatchEvent(new Event("focus")); await wait(250); };
  try {
    Object.defineProperty(backend,"runtime",{value:"tauri",configurable:true});
    await act(async () => root.render(<ThumbnailProvider client={client}><AppShell api={shellApi}><HitomiFeature active>
      {bridge => bridge.workspace}</HitomiFeature></AppShell></ThumbnailProvider>));
    await wait();
    const compact=[...container.querySelectorAll("button")].find(b=>b.textContent?.trim()==="요약");
    if (compact) await act(async () => compact.click());
    await act(async () => container.querySelector("form.search-box")!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})));
    for(let i=0;i<15&&!container.querySelector(".gallery-card");i++) await wait();
    const card=container.querySelector(".gallery-card")!;
    expect(card).toBeTruthy();
    const marked=()=>card.querySelector(".bookmark-toggle")?.getAttribute("aria-pressed");
    const bookmark=(page:number,enabled:boolean)=>libraryApi({action:"bookmark_set",target:targetFor(g,page),enabled,snapshot:enabled?snapshotFor(g):null});
    await bookmark(1,true);await returned();
    expect(marked()).toBe("false");
    const record=(namespace:FavoriteRecord["namespace"],value:string)=>({namespace,value,revision:1,createdAt:"a",updatedAt:"a"});
    keys=[record("artist","blue"),record("group","forest"),record("tag","sunset")];
    await bookmark(0,true);await returned();
    expect(marked()).toBe("true");
    expect(card.querySelector(".byline.artist.favorite")).toBeTruthy();
    // PC bylines fall back to the group only on cards without a known artist.
    expect(container.querySelector(".byline.group.favorite")).toBeTruthy();
    expect(card.querySelector(".compact-favorite-count-badge")?.textContent).toContain("1");
    keys=[];
    await bookmark(0,false);await returned();
    expect(marked()).toBe("false");
    expect(container.querySelector(".byline.favorite,.compact-favorite-count-badge")).toBeNull();
    expect(container.querySelector(".gallery-card")).toBe(card);
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    Object.defineProperty(backend,"runtime",runtime);client.dispose();container.remove();
  }
},20000);
