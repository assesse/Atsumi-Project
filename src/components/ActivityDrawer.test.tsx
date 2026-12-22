import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { galleryId, type DownloadState, type Gallery } from "../core/types";
import { ThumbnailClient } from "../thumbnail";
import { ActivityDrawer } from "./ActivityDrawer";
import { applyDownloadChanged } from "../state/downloadProjection";
import { mergeDownloadLibraryPage } from "../state/galleryProjection";
import type { DownloadChangedEvent, DownloadLibraryPage } from "../api/contracts";

const failedGallery: Gallery = {
  id: galleryId(42),
  title: "Failure evidence",
  subtitle: "",
  artist: "serein",
  pages: 12,
  score: 0,
  publishedAt: "2026-08-14",
  coverIndex: 0,
  language: "korean",
  tags: [],
  series: [],
  characters: [],
  download: {
    entryId: "entry-42",
    revision: 7,
    state: "failed",
    attempt: 3,
    errorCode: "SOURCE_TIMEOUT",
    errorMessage: "원본 서버 응답이 제한 시간을 초과했습니다.",
  },
};

describe("ActivityDrawer download controls", () => {
  it("uses page one for the hovered completed album, ignores representative pages and respects privacy", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    document.body.append(host);
    const cache = new ThumbnailClient({ resolve: () => new Promise(() => {}) });
    const snapshot = vi.spyOn(cache, "getSnapshot");
    const gallery = { ...failedGallery, download: { entryId: "local", revision: 1, state: "completed" as const },
      representativePreview: { entryId: "local", sourcePage: 7 } } as Gallery;
    const render = (coverCache?: ThumbnailClient) => act(async () => root.render(<ActivityDrawer open coverCache={coverCache}
      galleries={[gallery]} sessionDownloads={[{ galleryId: gallery.id, occurredAt: 1 }]} {...actions} />));
    const hover = () => act(async () => { host.querySelector(".activity-item strong")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    try {
      await render(cache);
      expect(document.querySelector(".queue-album-preview")).toBeNull();
      await hover();
      expect(document.querySelector(".queue-album-preview")).toHaveTextContent("#42");
      expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ kind: "artifact-page", entryId: "local", page: 1 }));
      await act(async () => { host.querySelector(".activity-list")!.dispatchEvent(new Event("scroll")); });
      expect(document.querySelector(".queue-album-preview")).toBeNull();
      await render();
      await hover();
      expect(document.querySelector(".queue-album-preview")).toBeNull();
    } finally { await act(async () => root.unmount()); cache.dispose(); host.remove(); }
  });
  it("only uses cached blobs, with an icon fallback when private or evicted", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    const resolve = vi.fn(), cache = new ThumbnailClient({ resolve });
    const snapshot = vi.spyOn(cache, "getSnapshot");
    const render = (coverCache?: ThumbnailClient) => act(async () => root.render(<ActivityDrawer open coverCache={coverCache}
      galleries={[failedGallery]} sessionDownloads={[{ galleryId: failedGallery.id, occurredAt: 1 }]} {...actions} />));
    try {
      for (const url of ["https://example.test/test.png", "blob:local"]) {
        snapshot.mockReturnValue({ status: "resolved", asset: { kind: "image", url, width: 80, height: 95 } });
        await render(cache);
        expect(!!host.querySelector(".activity-cover img")).toBe(url.startsWith("blob:"));
      }
      host.querySelector("img")!.dispatchEvent(new Event("error"));
      expect(host.querySelector("img")).toHaveAttribute("hidden");
      await render();
      expect(host.querySelector("img")).toBeNull();
      expect(host.querySelector(".gallery-processing-badge")).toBeTruthy();
      expect(resolve).not.toHaveBeenCalled();
    } finally { await act(async () => root.unmount()); cache.dispose(); }
  });
  it("moves a reviewed job through verification to completed and ignores late review snapshots, not newer work", async () => {
    const host=document.createElement("div"), root=createRoot(host);
    const review: Gallery={...failedGallery,download:{entryId:"manual-review",revision:3,state:"review_required",reviewId:"review-42"}};
    let galleries: ReadonlyMap<Gallery["id"],Gallery>=new Map([[review.id,review]]);
    const snapshot: DownloadLibraryPage={page:1,totalItems:1,items:[{gallery:{id:review.id,title:review.title},download:{...review.download!,revision:3,galleryId:review.id}}]};
    const render=async()=>{await act(async()=>root.render(<ActivityDrawer open galleries={[...galleries.values()]}
      sessionDownloads={[{galleryId:review.id,occurredAt:1,state:"review_required"}]} {...actions}/>));};
    const event=async(state:DownloadState,revision:number,entryId="manual-review")=>{
      galleries=applyDownloadChanged(galleries,{galleryId:review.id,entryId,revision,state,progress:100} as DownloadChangedEvent).galleries;
      await render();
    };
    try {
      await render(); expect(sessionGroups(host)).toEqual(["검토"]); expect(host.querySelector(".activity-command-buttons")).toHaveTextContent("검토");
      // Backend resumed is not completion: final manifest verification still runs.
      await event("verifying",4); expect(sessionGroups(host)).toEqual(["해시 · 검증"]); expect(host.querySelector(".activity-item")).not.toHaveClass("complete");
      await event("completed",5); expect(sessionGroups(host)).toEqual(["완료"]);
      galleries=mergeDownloadLibraryPage(galleries,snapshot).galleries; await render();
      expect(sessionGroups(host)).toEqual(["완료"]); expect(host.querySelector(".activity-item")).toHaveClass("complete");
      expect(host.querySelector(".activity-command-buttons")).not.toHaveTextContent("검토");
      expect(host.querySelector('[role="status"]')).not.toHaveTextContent("검토 필요");
      await event("review_required",6); expect(sessionGroups(host)).toEqual(["검토"]);
      await event("failed",7); expect(sessionGroups(host)).toEqual(["실패 · 중단"]);
      await event("queued",1,"new-entry"); expect(sessionGroups(host)).toEqual(["다운로드"]);
    } finally {await act(async()=>root.unmount());host.remove();}
  });

  it("keeps all navigation buttons before the changing scroll body and collapses technical details", async () => {
    const container = document.createElement("div"); const root = createRoot(container);
    try {
      await act(async () => root.render(<ActivityDrawer open galleries={[failedGallery]} sessionDownloads={[{galleryId:failedGallery.id,occurredAt:1}]}
        queuePanel={<section>queue body</section>} queueSummary={<section>queue summary</section>} {...actions} />));
      const nav = container.querySelector(".activity-section-tabs")!;
      const summary = nav.previousElementSibling!;
      expect(summary).toHaveTextContent("queue summary");
      expect(summary.previousElementSibling?.tagName).toBe("HEADER");
      expect(nav.nextElementSibling).toHaveClass("activity-panel-content");
      const buttons = [...nav.querySelectorAll<HTMLButtonElement>("button")];
      expect(buttons.map(b => b.textContent)).toEqual(["대기 큐", "다운로드 완료", "판본 분석"]);
      const details = container.querySelector(".activity-item-details")!;
      expect(details).not.toHaveAttribute("open");
      expect(details).toHaveTextContent("SOURCE_TIMEOUT");
      for (const button of buttons) {
        await act(async () => button.click());
        expect(container.querySelector(".activity-section-tabs")).toBe(nav);
        expect(nav.previousElementSibling).toBe(summary);
        expect(summary.parentElement).toBe(nav.parentElement);
        expect(nav.nextElementSibling).toHaveClass("activity-panel-content");
        expect(button).toHaveAttribute("aria-selected", "true");
      }
    } finally { await act(async () => root.unmount()); }
  });
  const sessionTitles = (container: HTMLElement) => [...container.querySelectorAll("#activity-session-panel .activity-item strong")]
    .map((title) => title.textContent);
  const sessionGroups = (container: HTMLElement) => [...container.querySelectorAll("#activity-session-panel .activity-state-heading")]
    .map((heading) => heading.textContent);
  const activityGallery = (state: DownloadState, id: number): Gallery => ({
    ...failedGallery,
    id: galleryId(id),
    title: `${state}-${id}`,
    download: { entryId: `entry-${id}`, state },
  });
  const actions = { onClose: vi.fn(), onReview: vi.fn(), onRetry: vi.fn(), onCancel: vi.fn() };

  it("continues from the selected activity in display order and omits busy or excluded reviews", async () => {
    const host = document.createElement("div"), root = createRoot(host), onReview = vi.fn();
    const galleries: Gallery[] = [1,2,3,4,5].map(id => ({
      ...activityGallery("review_required", id),
      download: { entryId: "entry-" + id, state: "review_required", reviewKind: "gallery_duplicate", reviewId: "r" + id },
    }));
    const sessionDownloads = galleries.map(item => ({galleryId: item.id, occurredAt: Number(item.id)}));
    try {
      await act(async () => root.render(<ActivityDrawer open {...actions} onReview={onReview}
        galleries={galleries} sessionDownloads={sessionDownloads}
        applyingReviews={new Set(["r4"])} duplicateExcludedGalleryIds={new Set([galleryId(2)])} />));
      const first = host.querySelector<HTMLButtonElement>(".activity-download-actions button")!;
      await act(async () => first.click());
      expect(onReview).toHaveBeenCalledExactlyOnceWith(5, [
        { reviewId: "r3", incomingGalleryId: 3 }, { reviewId: "r1", incomingGalleryId: 1 },
      ]);
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps cancel above the status in the same fixed action column across processing stages", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    try {
      let previousColumn: Element | null = null;
      for (const state of ["downloading", "hashing", "verifying"] as const) {
        const gallery = { ...activityGallery(state, 1), download: { entryId: "entry-1", state, progress: 75 } };
        await act(async () => root.render(<ActivityDrawer open galleries={[gallery]} sessionDownloads={[{ galleryId: gallery.id, occurredAt: 1 }]} {...actions} />));
        const column = host.querySelector(".activity-download-actions")!;
        expect(column.children[0]).toHaveClass("activity-command-buttons");
        expect(column.children[0]).toHaveTextContent("취소");
        expect(column.children[1]).toHaveAttribute("role", "progressbar");
        if (previousColumn) expect(column.className).toBe(previousColumn.className);
        previousColumn = column;
      }
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps only the latest 50 activities without pinning old queued jobs or restoring the whole queue", async () => {
    const galleries = Array.from({ length: 70 }, (_, index) => activityGallery(index === 0 ? "queued" : "completed", index + 1));
    const sessionDownloads = galleries.map((gallery, index) => ({ galleryId: gallery.id, occurredAt: index }));
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(<ActivityDrawer open galleries={galleries} sessionDownloads={sessionDownloads} {...actions} />));
      expect(sessionTitles(container)).toHaveLength(50);
      expect(sessionTitles(container)[0]).toBe("completed-70");
      expect(sessionTitles(container)).not.toContain("queued-1");
      expect(container).toHaveTextContent("최근 50개만 표시합니다");
      expect(sessionGroups(container)).toEqual(["완료"]);
      await act(async () => root.render(<ActivityDrawer open galleries={galleries} sessionDownloads={[]} {...actions} />));
      expect(sessionTitles(container)).toHaveLength(0);
      expect(sessionGroups(container)).toHaveLength(0);
    } finally { await act(async () => root.unmount()); }
  });

  it("separates reviews, hashing, downloads, stopped jobs, and completed work, newest first within each group", async () => {
    const states: DownloadState[] = [
      "queued", "resolving_metadata", "downloading", "hashing", "verifying", "retry_wait", "review_required",
      "interrupted", "failed", "completed", "quarantined", "cancelled", "review_required",
    ];
    const galleries = states.map((state, index) => activityGallery(state, index + 1));
    const sessionDownloads = galleries.map((gallery, index) => ({ galleryId: gallery.id, occurredAt: index + 1 }));
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      await act(async () => root.render(
        <ActivityDrawer open galleries={galleries} sessionDownloads={sessionDownloads} {...actions} />,
      ));
      expect(container.querySelector('[role="tab"][aria-controls="activity-session-panel"]')).toHaveTextContent("다운로드 완료");
      expect(container.querySelector(".activity-session-summary")).toHaveTextContent("최근 13건검토 필요 2건");
      expect(sessionGroups(container)).toEqual(["검토", "해시 · 검증", "다운로드", "실패 · 중단", "완료"]);
      expect(sessionTitles(container)).toEqual([
        "review_required-13", "review_required-7", "verifying-5", "hashing-4", "retry_wait-6", "downloading-3", "resolving_metadata-2", "queued-1",
        "failed-9", "interrupted-8", "cancelled-12", "quarantined-11", "completed-10",
      ]);
      expect(sessionDownloads.map((activity) => activity.occurredAt)).toEqual(states.map((_, index) => index + 1));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("reorders immediately using current download state and treats duplicate removal as finished", async () => {
    const active = activityGallery("downloading", 1);
    const review = activityGallery("review_required", 2);
    const completed = activityGallery("completed", 3);
    const sessionDownloads = [active, review, completed].map((gallery) => ({
      galleryId: gallery.id, occurredAt: Number(gallery.id), state: "downloading" as const,
    }));
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = (galleries: Gallery[], excluded: ReadonlySet<Gallery["id"]> = new Set()) => act(async () => root.render(
      <ActivityDrawer open galleries={galleries} sessionDownloads={sessionDownloads} duplicateExcludedGalleryIds={excluded} {...actions} />,
    ));
    try {
      await render([active, review, completed]);
      expect(sessionTitles(container)).toEqual([review.title, active.title, completed.title]);
      expect(sessionGroups(container)).toEqual(["검토", "다운로드", "완료"]);
      const hashing = { ...active, download: { ...active.download!, state: "hashing" as const } };
      await render([hashing, review, completed]);
      expect(sessionGroups(container)).toEqual(["검토", "해시 · 검증", "완료"]);
      expect(container.querySelector('[aria-labelledby="activity-state-1"] strong')).toHaveTextContent(active.title);
      await render([active, review, completed], new Set([active.id, review.id]));
      expect(sessionTitles(container)).toEqual([active.title, completed.title, review.title]);
      expect(sessionGroups(container)).toEqual(["다운로드", "완료"]);
      expect(container.querySelector(".duplicate-resolved strong")).toHaveTextContent(review.title);
      const finished = { ...active, download: { ...active.download!, state: "completed" as const } };
      await render([finished, review, completed]);
      expect(sessionTitles(container)).toEqual([review.title, completed.title, active.title]);
      expect(sessionGroups(container)).toEqual(["검토", "완료"]);
      await render([active, review, completed]);
      expect(sessionTitles(container)).toEqual([review.title, active.title, completed.title]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("groups mixed-source session activity without changing automatic history's newest-first ordering", async () => {
    const container = document.createElement("div");
    const root = createRoot(container);
    const gallery = activityGallery("hashing", 1);
    try {
      await act(async () => root.render(
        <ActivityDrawer open galleries={[gallery]} sessionDownloads={[{ galleryId: gallery.id, occurredAt: 1 }]}
          automaticOverlapActivities={[
            { id: "old", reviewId: "resolved", galleryId: gallery.id, title: "Old failure", detail: "", occurredAt: 2, state: "failed" },
            { id: "resolved", reviewId: "resolved", galleryId: gallery.id, title: "Automatic completed", detail: "", occurredAt: 8, state: "completed" },
            { id: "failed", reviewId: "failed", galleryId: gallery.id, title: "Automatic failure", detail: "", occurredAt: 3, state: "failed" },
          ]}
          danbooruActivities={[
            { id: "danbooru-completed", postId: 4, title: "Danbooru completed", detail: "", occurredAt: 9, state: "completed" },
            { id: "danbooru-failed", postId: 5, title: "Danbooru failure", detail: "", occurredAt: 4, state: "failed" },
          ]}
          {...actions}
        />,
      ));
      expect(sessionTitles(container)).toEqual([
        gallery.title, "Danbooru failure", "Automatic failure", "Danbooru completed", "Automatic completed",
      ]);
      expect(sessionGroups(container)).toEqual(["해시 · 검증", "실패 · 중단", "완료"]);
      const automationTab = container.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]!;
      await act(async () => automationTab.click());
      expect([...container.querySelectorAll(".activity-item strong")].map((item) => item.textContent))
        .toEqual(["Automatic completed", "Automatic failure"]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it("truncates fractional progress for the visible and accessible value", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const gallery: Gallery = {
      ...failedGallery,
      download: {
        ...failedGallery.download!,
        state: "downloading",
        progress: 41.66666666666667,
      },
    };

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[gallery]}
        sessionDownloads={[{ galleryId: gallery.id, occurredAt: 1 }]}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onRetry={vi.fn()}
        onCancel={vi.fn()}
      />,
    ));

    const progress = container.querySelector('[role="progressbar"]');
    expect(progress).toHaveTextContent("41%");
    expect(progress).toHaveAttribute("aria-valuenow", "41");
    expect(container.textContent).not.toContain("41.666");

    await act(async () => root.unmount());
    container.remove();
  });

  it.each(["hashing", "verifying"] as const)("does not present 100 percent received as finished while %s", async (state) => {
    const host = document.createElement("div"), root = createRoot(host);
    const gallery: Gallery = { ...failedGallery, download: { ...failedGallery.download!, state, progress: 100 } };
    try {
      await act(async () => root.render(<ActivityDrawer open galleries={[gallery]} sessionDownloads={[{galleryId:gallery.id,occurredAt:1}]}
        onClose={vi.fn()} onReview={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} />));
      const progress = host.querySelector('[role="progressbar"]');
      expect(progress).toHaveTextContent(state === "hashing" ? "중복 비교·검증" : "최종 저장·검증");
      expect(progress).toHaveAttribute("aria-valuetext", expect.stringContaining("아직 완료되지 않았습니다"));
      expect(progress).toHaveAttribute("aria-valuenow", "100");
    } finally { await act(async () => root.unmount()); }
  });

  it("shows persisted failure evidence and invokes retry/cancel once", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onRetry = vi.fn();
    const onCancel = vi.fn();

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[failedGallery]}
        sessionDownloads={[{ galleryId: failedGallery.id, occurredAt: 1 }]}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onRetry={onRetry}
        onCancel={onCancel}
      />,
    ));

    expect(container.textContent).toContain("원본 서버 응답이 제한 시간을 초과했습니다.");
    expect(container.textContent).toContain("시도 3 · SOURCE_TIMEOUT");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".mini-command")];
    const retry = buttons.find((button) => button.textContent === "재시도");
    const cancel = buttons.find((button) => button.textContent === "취소");
    await act(async () => {
      retry?.click();
      cancel?.click();
    });
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onRetry).toHaveBeenCalledWith(failedGallery.id);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledWith(failedGallery.id);

    await act(async () => root.unmount());
    container.remove();
  });

  it("disables mutation controls while the entry is pending", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[failedGallery]}
        sessionDownloads={[{ galleryId: failedGallery.id, occurredAt: 1 }]}
        pendingEntryIds={new Set(["entry-42"])}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onRetry={vi.fn()}
        onCancel={vi.fn()}
      />,
    ));

    const controls = [...container.querySelectorAll<HTMLButtonElement>(".activity-item .mini-command")];
    expect(controls).toHaveLength(2);
    expect(controls.every((button) => button.disabled)).toBe(true);

    await act(async () => root.unmount());
    container.remove();
  });

  it("marks a duplicate-excluded download as processed without retry controls", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onRetry = vi.fn();
    const onCancel = vi.fn();

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[failedGallery]}
        sessionDownloads={[{ galleryId: failedGallery.id, occurredAt: 1 }]}
        duplicateExcludedGalleryIds={new Set([failedGallery.id])}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onRetry={onRetry}
        onCancel={onCancel}
      />,
    ));

    expect(container).toHaveTextContent("중복 처리 완료 · 목록에서 제외");
    expect(container).toHaveTextContent("처리 완료");
    expect(container).not.toHaveTextContent("SOURCE_TIMEOUT");
    expect(container).not.toHaveTextContent("재시도");
    expect(container).not.toHaveTextContent("취소");
    expect(container.querySelector('[role="progressbar"]')).toBeNull();
    expect(onRetry).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    container.remove();
  });

  it("previews each reference separately in a live merge entry and its persistent history", async () => {
    const host = document.createElement("div"), root = createRoot(host);
    document.body.append(host);
    const client = new ThumbnailClient({ resolve: () => new Promise(() => {}) });
    const snapshot = vi.spyOn(client, "getSnapshot");
    const a = galleryId(101), b = galleryId(202);
    const hover = async (id: Gallery["id"]) => {
      const ref = [...host.querySelectorAll<HTMLElement>(".automatic-overlap [data-activity-gallery]")]
        .find(node => node.textContent === "#" + id)!;
      await act(async () => { ref.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
      expect(snapshot).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "source-page", galleryId: id, page: 1 }));
      expect(document.querySelector(".queue-album-preview")).toHaveTextContent("#" + id);
    };
    try {
      await act(async () => root.render(<ActivityDrawer open coverCache={client} galleries={[]} sessionDownloads={[]} {...actions}
        automaticOverlapActivities={[{ id: "m", reviewId: "r", galleryId: a, title: "병합",
          detail: "자동 병합 · #101 보존 · #202 제외", state: "completed", occurredAt: 2 }]}
        automationHistory={[{ reviewId: "r", incomingGalleryId: b, title: "기록",
          occurredAt: "2026-12-18T00:00:00Z", reviewState: "resolved", removeIncomingCount: 1,
          removeExistingCount: 0, removedGalleryIds: [b] }]} />));
      await hover(a);
      await hover(b);
      await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(btn => btn.textContent?.includes("판본 분석"))!.click());
      expect(document.querySelector(".queue-album-preview")).toBeNull();
      await hover(b);
      await hover(a);
    } finally { await act(async () => root.unmount()); client.dispose(); host.remove(); }
  });

  it("shows only this-run downloads and opens an automatic decision by its persisted review id", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onReviewOverlap = vi.fn();
    const unrelated = { ...failedGallery, id: galleryId(77), title: "Old database job" };

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[failedGallery, unrelated]}
        sessionDownloads={[{ galleryId: failedGallery.id, occurredAt: 1 }]}
        automaticOverlapActivities={[{
          id: "automatic-review-1",
          reviewId: "review-1",
          galleryId: failedGallery.id,
          title: "Failure evidence",
          detail: "자동 분류 완료 · 신규 앨범 B 보존",
          occurredAt: 2,
          state: "completed",
        }]}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onReviewOverlap={onReviewOverlap}
        onRetry={vi.fn()}
        onCancel={vi.fn()}
      />,
    ));

    expect(container).not.toHaveTextContent("Old database job");
    expect(container).toHaveTextContent("자동 분류 완료 · 신규 앨범 B 보존");
    await act(async () => {
      [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent === "근거")?.click();
    });
    expect(onReviewOverlap).toHaveBeenCalledWith("review-1", failedGallery.id);

    await act(async () => root.unmount());
    container.remove();
  });

  it("merges automatic history without requiring approval and preserves list-only restore", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const onReviewOverlap = vi.fn();
    const onAcknowledge = vi.fn();
    const onRestore = vi.fn();
    const onLoadMore = vi.fn();

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[]}
        sessionDownloads={[]}
        automaticOverlapActivities={[{
          id: "review-persistent:completed",
          reviewId: "review-persistent",
          galleryId: galleryId(501),
          title: "자동 분류 앨범",
          detail: "자동 분류 완료 · 신규 앨범 B 보존",
          occurredAt: Date.parse("2026-09-04T01:00:00Z"),
          state: "completed",
        }]}
        automationHistory={[{
          reviewId: "review-persistent",
          incomingGalleryId: galleryId(501),
          title: "자동 분류 앨범",
          occurredAt: "2026-09-04T01:00:00Z",
          reviewState: "resolved",
          removeIncomingCount: 0,
          removeExistingCount: 2,
          removedGalleryIds: [galleryId(502), galleryId(503)],
        }]}
        automationHistoryTotalItems={2}
        automationHistoryUnacknowledgedItems={1}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onReviewOverlap={onReviewOverlap}
        onAcknowledgeAutomationHistory={onAcknowledge}
        onRestoreAutomationExclusions={onRestore}
        onLoadMoreAutomationHistory={onLoadMore}
        onRetry={vi.fn()}
        onCancel={vi.fn()}
      />,
    ));

    const historyTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((button) => button.textContent?.includes("판본 분석"));
    expect(historyTab?.querySelector('.activity-tab-count')).toBeNull();
    await act(async () => historyTab?.click());

    const historyPanel = container.querySelector("#activity-automation-panel");
    expect(historyPanel?.querySelectorAll("article")).toHaveLength(1);
    expect(historyPanel).toHaveTextContent("자동 분류 완료 · 신규 앨범 B 보존");
    expect(historyPanel).toHaveTextContent("격리 파일은 복원되지 않습니다");
    const buttons = [...(historyPanel?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    await act(async () => {
      buttons.find((button) => button.textContent === "근거")?.click();
      buttons.find((button) => button.textContent === "복원")?.click();
      buttons.find((button) => button.textContent === "승인")?.click();
      buttons.find((button) => button.textContent === "더 보기")?.click();
    });
    expect(onReviewOverlap).toHaveBeenCalledWith("review-persistent", galleryId(501));
    expect(onRestore).toHaveBeenCalledWith("review-persistent", [galleryId(502), galleryId(503)]);
    expect(buttons.some(button => button.textContent === "승인")).toBe(false);
    expect(onAcknowledge).not.toHaveBeenCalled();
    expect(onLoadMore).toHaveBeenCalledOnce();
    expect(buttons.find((button) => button.textContent === "복원")).toHaveAttribute(
      "title",
      expect.stringContaining("격리된 실제 파일은 복원하지 않습니다"),
    );

    await act(async () => root.unmount());
    container.remove();
  });

  it.each(["pending", "stale"] as const)("offers approval only while a %s manual record is unacknowledged", async (reviewState) => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const acknowledge = vi.fn();
    const render = async (acknowledgedAt?: string) => {
      await act(async () => root.render(
        <ActivityDrawer open galleries={[]} sessionDownloads={[]}
          automationHistory={[{ reviewId: "manual-history", incomingGalleryId: galleryId(601),
            title: "수기 검토 기록", occurredAt: "2026-10-31T12:00:00Z", reviewState,
            removeIncomingCount: 0, removeExistingCount: 0, removedGalleryIds: [], acknowledgedAt }]}
          onAcknowledgeAutomationHistory={acknowledge}
          onClose={vi.fn()} onReview={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} />,
      ));
    };
    try {
      await render();
      await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(button => button.textContent?.includes("판본 분석"))!.click());
      const approval = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find(button => button.textContent === "승인");
      expect(approval).toBeEnabled();
      await act(async () => approval!.click());
      expect(acknowledge).toHaveBeenCalledExactlyOnceWith("manual-history");
      await render("2026-10-31T12:01:00Z");
      expect([...container.querySelectorAll("button")].some(button => button.textContent === "승인")).toBe(false);
      expect(container.querySelector('[aria-label="승인 완료"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("offers manual review independently of automatic history and disables duplicate starts", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const start = vi.fn();
    const render = async (count: number, loading = false, pending = false) => {
      await act(async () => root.render(
        <ActivityDrawer open galleries={[]} sessionDownloads={[]}
          automationHistoryUnacknowledgedItems={count} automationSequenceLoading={loading}
          automationHistoryPendingReviewIds={new Set(pending ? ["review-busy"] : [])}
          onStartAutomationSequence={start} onClose={vi.fn()} onReview={vi.fn()} onRetry={vi.fn()} onCancel={vi.fn()} />,
      ));
    };
    await render(250);
    expect(container.querySelector(".activity-history-toolbar")).toBeNull();
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((button) => button.textContent?.includes("판본 분석"))!.click());
    const button = container.querySelector<HTMLButtonElement>(".activity-history-toolbar button")!;
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("검토 필요 목록");
    expect(button.closest("#activity-automation-panel")).not.toBeNull();
    expect(container).not.toHaveTextContent("수동 판단 순차 검토");
    await act(async () => button.click());
    expect(start).toHaveBeenCalledOnce();
    await render(250, true);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("검토 목록 준비 중");
    await act(async () => button.click());
    await render(250, false, true);
    expect(button).toBeDisabled();
    await render(0);
    expect(button).toBeEnabled();
    expect(start).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    container.remove();
  });

  it("includes concise Danbooru activity in the shared feed", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => root.render(
      <ActivityDrawer
        open
        galleries={[]}
        sessionDownloads={[]}
        danbooruActivities={[{
          id: "danbooru-6907632",
          postId: 6_907_632,
          title: "sample_artist · #6907632",
          detail: "원본 저장 완료",
          occurredAt: 3,
          state: "completed",
        }]}
        onClose={vi.fn()}
        onReview={vi.fn()}
        onRetry={vi.fn()}
        onCancel={vi.fn()}
      />,
    ));

    expect(container.querySelector("#activity-panel")).toHaveAccessibleName("활동 기록");
    expect(container).toHaveTextContent("sample_artist · #6907632");
    expect(container).toHaveTextContent("원본 저장 완료");
    expect(container).toHaveTextContent("Danbooru #6907632");

    await act(async () => root.unmount());
    container.remove();
  });
});
