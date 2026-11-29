import type { GalleryId } from "../core/types";
import type { ApiError, ApiResult, GalleryPage } from "../api/contracts";

let nextSessionId = 0;

export type ExplorePagePriority = "foreground" | "prefetch-next" | "prefetch-previous";

export type ExplorePageLoadResult =
  | { status: "ready"; page: GalleryPage; source: "cache" | "network"; scrollTop: number }
  | { status: "failed"; error: ApiError }
  | { status: "stale" };

type SettledPage = {
  page: GalleryPage;
  lastAccessed: number;
  releaseWarmup?: () => void;
};

type FailedPrefetch = {
  error: ApiError;
  lastAccessed: number;
};

type InFlightPage = {
  requestId: string;
  priority: ExplorePagePriority;
  foregroundIntent?: number;
  promise: Promise<ExplorePageLoadResult>;
};

export type ExplorePageSessionOptions = {
  fetchPage: (queryId: string, page: number, requestId: string, omittedIds?: readonly GalleryId[], pageSize?: number) => Promise<ApiResult<GalleryPage>>;
  cancelPage?: (requestId: string) => void | Promise<unknown>;
  warmPage?: (page: GalleryPage, priority: Exclude<ExplorePagePriority, "foreground">) => void | (() => void);
  retainPage?: (page: GalleryPage) => void | (() => void);
  promotePage?: (queryId: string, page: number) => void;
  maxSettledPages?: number;
  prefetchSecondNext?: boolean;
  now?: () => number;
};

/** Query-scoped page cache and warmup lease owner for Explore. */
export class ExplorePageSession {
  private readonly sessionId = ++nextSessionId;
  private readonly fetchPage: ExplorePageSessionOptions["fetchPage"];
  private readonly warmPage?: ExplorePageSessionOptions["warmPage"];
  private readonly retainPage?: ExplorePageSessionOptions["retainPage"];
  private readonly cancelPage?: ExplorePageSessionOptions["cancelPage"];
  private readonly promotePage?: ExplorePageSessionOptions["promotePage"];
  private readonly maxSettledPages: number;
  private readonly now: () => number;
  private readonly prefetchSecondNext: boolean;
  private generation = 0;
  private foregroundIntent = 0;
  private requestSequence = 0;
  private queryId: string | null = null;
  private currentPage = 0;
  private totalPages = 0;
  private pages = new Map<number, SettledPage>();
  private failures = new Map<number, FailedPrefetch>();
  private inFlight = new Map<number, InFlightPage>();
  private scrollPositions = new Map<number, number>();
  private parked = false;
  private omittedIds: readonly GalleryId[] = [];
  private pageSize: number | undefined;
  private releaseRetainedPageLease?: () => void;

  constructor(options: ExplorePageSessionOptions) {
    this.fetchPage = options.fetchPage;
    this.warmPage = options.warmPage;
    this.retainPage = options.retainPage;
    this.cancelPage = options.cancelPage;
    this.promotePage = options.promotePage;
    this.maxSettledPages = options.maxSettledPages ?? 5;
    this.now = options.now ?? Date.now;
    this.prefetchSecondNext = options.prefetchSecondNext ?? false;
    if (!Number.isInteger(this.maxSettledPages) || this.maxSettledPages < 1) {
      throw new RangeError("Explore page cache capacity must be a positive integer");
    }
  }

  start(queryId: string, firstPage: GalleryPage, omittedIds: readonly GalleryId[] = [], pageSize?: number): void {
    this.reset();
    this.omittedIds = omittedIds;
    this.pageSize = pageSize;
    this.generation += 1;
    this.queryId = queryId;
    this.currentPage = firstPage.page;
    this.totalPages = firstPage.totalPages;
    this.pages.set(firstPage.page, { page: firstPage, lastAccessed: this.now() });
  }

  matchesVisibility(ids: readonly GalleryId[], pageSize?: number): boolean {
    if (pageSize !== undefined && this.pageSize !== pageSize) return false;
    return this.omittedIds === ids || (this.omittedIds.length === ids.length && this.omittedIds.every((id, i) => id === ids[i]));
  }

  openWithVisibility(
    queryId: string, page: number, omittedIds: readonly GalleryId[], preserveScroll = false, pageSize?: number,
  ): Promise<ExplorePageLoadResult> {
    const sameSearch = preserveScroll && this.queryId === queryId;
    const knownPages = sameSearch ? this.totalPages : 0;
    this.reset(sameSearch);
    this.generation += 1;
    this.queryId = queryId;
    this.omittedIds = omittedIds;
    this.pageSize = pageSize;
    // The old page stays on screen during a library refresh. Its pager remains usable.
    this.totalPages = Math.max(page, knownPages);
    return this.open(page);
  }

  clear(): void {
    this.reset();
    this.generation += 1;
  }

  park(): void {
    if (this.parked || !this.queryId) return;
    this.parked = true;

    const current = this.pages.get(this.currentPage);
    if (current && this.retainPage && !this.releaseRetainedPageLease) {
      const release = this.retainPage(current.page);
      if (release) this.releaseRetainedPageLease = release;
    }

    this.releaseWarmups();
    // Hiding a tab is not cancellation. Keep its page requests and bounded
    // adjacent metadata prefetch alive; only invisible image warmup is parked.
  }

  resume(): void {
    if (!this.parked) return;
    this.parked = false;
    this.syncWarmups();
  }

  releaseRetainedPage(): void {
    const release = this.releaseRetainedPageLease;
    this.releaseRetainedPageLease = undefined;
    release?.();
  }

  recordScroll(page: number, scrollTop: number): void {
    if (!this.queryId || (!this.pages.has(page) && !this.scrollPositions.has(page)) || !Number.isInteger(page) || page < 1) return;
    this.scrollPositions.set(page, Math.max(0, Number.isFinite(scrollTop) ? scrollTop : 0));
  }

  scrollFor(page: number): number {
    return this.scrollPositions.get(page) ?? 0;
  }

  cachedPageNumbers(): number[] {
    return [...this.pages.keys()].sort((left, right) => left - right);
  }

  inFlightPageNumbers(): number[] {
    return [...this.inFlight.keys()].sort((left, right) => left - right);
  }

  open(pageNumber: number): Promise<ExplorePageLoadResult> {
    const intent = ++this.foregroundIntent;
    return this.load(pageNumber, "foreground", intent);
  }

  prefetchAdjacent(): void {
    if (!this.queryId || !this.pages.has(this.currentPage)) return;
    const next = this.currentPage + 1;
    const previous = this.currentPage - 1;
    // Forward navigation is intentionally submitted before back navigation.
    if (next <= this.totalPages) {
      const generation = this.generation;
      const first = this.load(next, "prefetch-next");
      if (this.prefetchSecondNext && !this.parked && next < this.totalPages) {
        void first.then(result => {
          if (result.status === "ready" && this.generation === generation && !this.parked
            && this.currentPage === next - 1 && next < this.totalPages) {
            void this.load(next + 1, "prefetch-next");
          }
        });
      }
    }
    if (previous >= 1) void this.load(previous, "prefetch-previous");
  }

  private load(
    pageNumber: number,
    priority: ExplorePagePriority,
    foregroundIntent?: number,
  ): Promise<ExplorePageLoadResult> {
    const queryId = this.queryId;
    const generation = this.generation;
    if (!queryId || !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > this.totalPages) {
      return Promise.resolve({
        status: "failed",
        error: { code: "PAGE_OUT_OF_RANGE", message: "요청한 검색 페이지가 범위를 벗어났습니다.", retryable: false, action: "none" },
      });
    }

    const cached = this.pages.get(pageNumber);
    if (cached) {
      cached.lastAccessed = this.now();
      if (priority === "foreground" && foregroundIntent === this.foregroundIntent) {
        this.activateForeground(pageNumber);
      }
      return Promise.resolve({ status: "ready", page: cached.page, source: "cache", scrollTop: this.scrollFor(pageNumber) });
    }

    if (priority === "foreground") {
      // A direct request can retry a failed prefetch exactly once per user
      // action; prefetch itself remains suppressed by the failure record.
      this.failures.delete(pageNumber);
    } else {
      const failure = this.failures.get(pageNumber);
      if (failure) {
        failure.lastAccessed = this.now();
        return Promise.resolve({ status: "failed", error: failure.error });
      }
    }

    const existing = this.inFlight.get(pageNumber);
    if (existing) {
      if (priority === "foreground" && existing.priority !== "foreground") {
        existing.priority = "foreground";
        existing.foregroundIntent = foregroundIntent;
        this.promotePage?.(queryId, pageNumber);
      } else if (priority === "foreground") {
        existing.foregroundIntent = foregroundIntent;
      }
      return existing.promise;
    }

    const request: InFlightPage = {
      requestId: `explore-page-${this.sessionId}-${this.generation}-${++this.requestSequence}`,
      priority,
      ...(priority === "foreground" ? { foregroundIntent } : {}),
      promise: Promise.resolve({ status: "stale" }),
    };
    request.promise = this.resolvePage(queryId, generation, pageNumber, request);
    this.inFlight.set(pageNumber, request);
    return request.promise;
  }

  private async resolvePage(
    queryId: string,
    generation: number,
    pageNumber: number,
    request: InFlightPage,
  ): Promise<ExplorePageLoadResult> {
    let result: ApiResult<GalleryPage>;
    try {
      // Record the in-flight entry before an immediately resolving fetch can
      // settle it, so concurrent callers always coalesce.
      const ids = this.omittedIds;
      const pageSize = this.pageSize;
      result = await Promise.resolve().then(() => pageSize !== undefined
        ? this.fetchPage(queryId, pageNumber, request.requestId, ids, pageSize)
        : ids.length
          ? this.fetchPage(queryId, pageNumber, request.requestId, ids)
          : this.fetchPage(queryId, pageNumber, request.requestId));
    } catch {
      result = {
        ok: false,
        error: { code: "BACKEND_UNAVAILABLE", message: "검색 페이지를 불러오지 못했습니다.", retryable: true, action: "retry" },
      };
    }

    if (generation !== this.generation || queryId !== this.queryId || this.inFlight.get(pageNumber) !== request) {
      return { status: "stale" };
    }
    this.inFlight.delete(pageNumber);

    if (!result.ok) {
      if (request.priority !== "foreground") {
        this.failures.set(pageNumber, { error: result.error, lastAccessed: this.now() });
        this.evictFailures();
      }
      return { status: "failed", error: result.error };
    }

    this.failures.delete(pageNumber);
    this.pages.get(pageNumber)?.releaseWarmup?.();
    this.pages.set(pageNumber, { page: result.data, lastAccessed: this.now() });
    this.totalPages = result.data.totalPages;

    if (request.priority === "foreground" && request.foregroundIntent === this.foregroundIntent) {
      this.activateForeground(pageNumber);
    } else {
      this.evictSettledPages();
      this.syncWarmups();
    }
    return { status: "ready", page: result.data, source: "network", scrollTop: this.scrollFor(pageNumber) };
  }

  private activateForeground(pageNumber: number): void {
    const entry = this.pages.get(pageNumber);
    if (!entry) return;
    entry.lastAccessed = this.now();
    this.currentPage = pageNumber;
    this.evictSettledPages();
    this.syncWarmups();
    this.prefetchAdjacent();
  }

  private syncWarmups(): void {
    if (this.parked || !this.warmPage) return;
    for (const [pageNumber, entry] of this.pages) {
      const distance = pageNumber - this.currentPage;
      if (distance === 0 || Math.abs(distance) > 1) {
        if (entry.releaseWarmup) {
          entry.releaseWarmup();
          delete entry.releaseWarmup;
        }
        continue;
      }
      if (!entry.releaseWarmup) {
        const priority: Exclude<ExplorePagePriority, "foreground"> = distance > 0
          ? "prefetch-next"
          : "prefetch-previous";
        const release = this.warmPage(entry.page, priority);
        if (release) entry.releaseWarmup = release;
      }
    }
  }

  private evictSettledPages(): void {
    if (!this.currentPage) return;
    for (const page of this.scrollPositions.keys()) {
      if (Math.abs(page - this.currentPage) > 2) this.scrollPositions.delete(page);
    }
    const candidates = [...this.pages.entries()]
      .filter(([page]) => page !== this.currentPage)
      .sort(([leftPage, left], [rightPage, right]) => {
        const leftDistance = Math.abs(leftPage - this.currentPage);
        const rightDistance = Math.abs(rightPage - this.currentPage);
        const leftOutside = leftDistance > 2 ? 1 : 0;
        const rightOutside = rightDistance > 2 ? 1 : 0;
        if (leftOutside !== rightOutside) return rightOutside - leftOutside;
        if (leftDistance !== rightDistance) return rightDistance - leftDistance;
        return left.lastAccessed - right.lastAccessed;
      });

    for (const [page, entry] of candidates) {
      const outsideWindow = Math.abs(page - this.currentPage) > 2;
      if (!outsideWindow && this.pages.size <= this.maxSettledPages) break;
      this.pages.delete(page);
      this.failures.delete(page);
      this.scrollPositions.delete(page);
      entry.releaseWarmup?.();
    }
  }

  private evictFailures(): void {
    for (const [page] of this.failures) {
      if (Math.abs(page - this.currentPage) > 2) this.failures.delete(page);
    }
    while (this.failures.size > this.maxSettledPages) {
      const oldest = [...this.failures.entries()]
        .sort(([, left], [, right]) => left.lastAccessed - right.lastAccessed)[0];
      if (!oldest) return;
      this.failures.delete(oldest[0]);
    }
  }

  private reset(preserveScroll = false): void {
    this.releaseRetainedPage();
    this.releaseWarmups();
    if (this.cancelPage) {
      for (const request of this.inFlight.values()) {
        void Promise.resolve(this.cancelPage(request.requestId)).catch(() => undefined);
      }
    }
    this.queryId = null;
    this.omittedIds = [];
    this.currentPage = 0;
    this.totalPages = 0;
    this.pages.clear();
    this.failures.clear();
    this.inFlight.clear();
    if (!preserveScroll) this.scrollPositions.clear();
    this.parked = false;
  }

  private releaseWarmups(): void {
    for (const entry of this.pages.values()) {
      if (!entry.releaseWarmup) continue;
      entry.releaseWarmup();
      delete entry.releaseWarmup;
    }
  }
}
