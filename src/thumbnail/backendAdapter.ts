import type { ReviewImage } from "./reviewPageCache";
import type { BackendClient } from "../api/backend";
import { imageCreated, imageReleased, uiCounters } from "../diagnostics/uiDiagnostics";
import type {
  BackendThumbnailKey,
  ThumbnailCompletionEvent,
  ThumbnailRequestDto,
} from "../api/contracts";
import type {
  ThumbnailAsset,
  ThumbnailCoordinatorAdapter,
  ThumbnailImageAsset,
} from "./client";
import {
  thumbnailKeyIdentity,
  type ThumbnailKey,
  type ThumbnailRequest,
} from "./model";

type PendingResolution = {
  request: ThumbnailRequest;
  requestId?: string;
  cancelled: boolean;
  settled: boolean;
  receiving?: boolean;
  timeoutId: number;
  earlyCompletions: Map<string, ThumbnailCompletionEvent>;
  resolve: (asset: ThumbnailAsset) => void;
  reject: (error: Error) => void;
};

const THUMBNAIL_COMPLETION_TIMEOUT_MS = 30_000;

const backendKey = (key: ThumbnailKey): BackendThumbnailKey => {
  if (key.kind === "gallery-cover") return { kind: "galleryCover", galleryId: key.galleryId };
  if (key.kind === "source-page") return { kind: "galleryPage", galleryId: key.galleryId, sourcePage: key.page };
  if (key.kind === "overlap-review-page") return {
    kind: "overlapReviewPage", reviewId: key.reviewId, candidateId: key.candidateId,
    reviewRevision: key.reviewRevision, side: key.side, sourcePage: key.page,
  };
  return { kind: "artifactPage", entryId: key.entryId, sourcePage: key.page };
};

const requestDto = (request: ThumbnailRequest): ThumbnailRequestDto => ({
  key: backendKey(request.key),
  consumer: request.consumer,
  priority: request.priority,
});

const keysEqual = (left: BackendThumbnailKey, right: BackendThumbnailKey): boolean => {
  if (left.kind !== right.kind) return false;
  if (left.kind === "galleryCover") return right.kind === "galleryCover" && left.galleryId === right.galleryId;
  if (left.kind === "galleryPage") {
    return right.kind === "galleryPage"
      && left.galleryId === right.galleryId
      && left.sourcePage === right.sourcePage;
  }
  if (left.kind === "overlapReviewPage") return right.kind === "overlapReviewPage"
    && left.reviewId === right.reviewId && left.candidateId === right.candidateId
    && left.reviewRevision === right.reviewRevision && left.side === right.side && left.sourcePage === right.sourcePage;
  return right.kind === "artifactPage"
    && left.entryId === right.entryId
    && left.sourcePage === right.sourcePage;
};

const backendKeyIdentity = (key: BackendThumbnailKey): string => {
  if (key.kind === "galleryCover") return `gallery-cover:${key.galleryId}`;
  if (key.kind === "galleryPage") return `source-page:${key.galleryId}:${key.sourcePage}`;
  if (key.kind === "overlapReviewPage") return thumbnailKeyIdentity({
    kind: "overlap-review-page", reviewId: key.reviewId, candidateId: key.candidateId,
    reviewRevision: key.reviewRevision, side: key.side, page: key.sourcePage,
  });
  return `artifact-page:${key.entryId}:${key.sourcePage}`;
};

const priorityRank: Record<ThumbnailRequest["priority"], number> = {
  prefetch: 0,
  visible: 1,
  critical: 2,
};

type RetryableError = Error & { retryable?: boolean };

const errorFrom = (message: string, code?: string, retryable?: boolean): RetryableError => {
  const error = new Error(message);
  if (code) error.name = code;
  if (retryable !== undefined) (error as RetryableError).retryable = retryable;
  return error;
};

/**
 * Bridges the React subscription registry to the process-wide Rust coordinator.
 * The backend owns scheduling and canonical cache bytes; this adapter owns only
 * short-lived WebView Blob URLs and revokes them with the final UI subscriber.
 */
export class BackendThumbnailAdapter implements ThumbnailCoordinatorAdapter {
  private readonly pendingByIdentity = new Map<string, PendingResolution>();
  private readonly pendingByRequestId = new Map<string, PendingResolution>();
  private readonly cancelledRequestIds = new Set<string>();
  private readonly displayUrls = new Map<string, string>();
  private readonly completionListenerReady: Promise<void>;
  private unlisten?: () => void;
  private disposed = false;

  constructor(private readonly backend: BackendClient) {
    this.completionListenerReady = backend.on("thumbnail:ready", (event) => this.complete(event)).then((unlisten) => {
      if (this.disposed) unlisten();
      else this.unlisten = unlisten;
    });
  }

  resolve(request: ThumbnailRequest): Promise<ThumbnailAsset> {
    if (this.disposed) return Promise.reject(errorFrom("Thumbnail adapter is disposed"));
    const identity = thumbnailKeyIdentity(request.key);
    return new Promise<ThumbnailAsset>((resolve, reject) => {
      const pending: PendingResolution = {
        request,
        cancelled: false,
        settled: false,
        timeoutId: 0,
        earlyCompletions: new Map(),
        resolve,
        reject,
      };
      pending.timeoutId = window.setTimeout(() => {
        if (pending.cancelled || pending.settled) return;
        pending.cancelled = true;
        pending.settled = true;
        if (this.pendingByIdentity.get(identity) === pending) this.pendingByIdentity.delete(identity);
        if (pending.requestId) {
          this.pendingByRequestId.delete(pending.requestId);
          this.rememberCancelledRequestId(pending.requestId);
          void this.backend.thumbnailCancel(pending.requestId).catch(() => undefined);
        }
        this.clearEarly(pending);
        pending.reject(errorFrom("Thumbnail completion timed out", "THUMBNAIL_COMPLETION_TIMEOUT"));
      }, THUMBNAIL_COMPLETION_TIMEOUT_MS);
      this.pendingByIdentity.set(identity, pending);
      void this.start(pending, identity);
    });
  }

  reprioritize(request: ThumbnailRequest): void {
    const pending = this.pendingByIdentity.get(thumbnailKeyIdentity(request.key));
    if (!pending) return;
    pending.request = request;
    if (pending.requestId) {
      void this.backend.thumbnailReprioritize(pending.requestId, request.priority).catch(() => undefined);
    }
  }

  cancel(request: ThumbnailRequest): void {
    const identity = thumbnailKeyIdentity(request.key);
    const pending = this.pendingByIdentity.get(identity);
    if (!pending) return;
    pending.cancelled = true;
    window.clearTimeout(pending.timeoutId);
    this.clearEarly(pending);
    this.pendingByIdentity.delete(identity);
    if (pending.requestId) {
      this.pendingByRequestId.delete(pending.requestId);
      this.rememberCancelledRequestId(pending.requestId);
      void this.backend.thumbnailCancel(pending.requestId).catch(() => undefined);
    }
    if (!pending.settled) {
      pending.settled = true;
      pending.reject(errorFrom("Thumbnail request was cancelled", "THUMBNAIL_cancelled", true));
    }
  }

  restoreReviewImage(key: ThumbnailKey, image: ReviewImage): ThumbnailImageAsset {
    if (this.disposed) throw errorFrom("Thumbnail adapter is disposed");
    return this.displayImage(thumbnailKeyIdentity(key), image, true);
  }

  private displayImage(identity: string, { blob, width, height }: ReviewImage, review: boolean): ThumbnailImageAsset {
    const url = URL.createObjectURL(blob);
    imageCreated(url, blob.size);
    this.displayUrls.set(identity, url);
    return { kind: "image", url, width, height, byteLength: blob.size, ...(review ? { blob } : {}) };
  }

  release(request: ThumbnailRequest, asset: ThumbnailAsset): void {
    if (asset.kind !== "image") return;
    const identity = thumbnailKeyIdentity(request.key);
    if (this.displayUrls.get(identity) === asset.url) this.displayUrls.delete(identity);
    URL.revokeObjectURL(asset.url);
    imageReleased(asset.url);
  }

  displayFailed(request: ThumbnailRequest, _reason?: string): void {
    const identity = thumbnailKeyIdentity(request.key);
    const url = this.displayUrls.get(identity);
    if (url) {
      this.displayUrls.delete(identity);
      URL.revokeObjectURL(url);
      imageReleased(url);
    }
    try {
      void this.backend.thumbnailInvalidate(backendKey(request.key)).catch(() => undefined);
    } catch {
      // Cache invalidation is best-effort; the client already exposes a safe error state.
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unlisten?.();
    this.unlisten = undefined;
    for (const url of this.displayUrls.values()) { URL.revokeObjectURL(url); imageReleased(url); }
    this.displayUrls.clear();
    for (const pending of this.pendingByIdentity.values()) {
      pending.cancelled = true;
      window.clearTimeout(pending.timeoutId);
      this.clearEarly(pending);
      if (pending.requestId) void this.backend.thumbnailCancel(pending.requestId).catch(() => undefined);
      if (pending.requestId) this.rememberCancelledRequestId(pending.requestId);
      if (!pending.settled) {
        pending.settled = true;
        pending.reject(errorFrom("Thumbnail adapter is disposed", "THUMBNAIL_cancelled", true));
      }
    }
    this.pendingByIdentity.clear();
    this.pendingByRequestId.clear();
    this.cancelledRequestIds.clear();
  }

  private async start(pending: PendingResolution, identity: string): Promise<void> {
    const submittedPriority = pending.request.priority;
    try {
      await this.completionListenerReady;
      if (pending.cancelled) return;
      const result = await this.backend.thumbnailRequest(requestDto(pending.request));
      if (!result.ok) throw errorFrom(result.error.message, result.error.code);
      pending.requestId = result.data.requestId;
      this.pendingByRequestId.set(result.data.requestId, pending);
      if (pending.cancelled) {
        this.pendingByRequestId.delete(result.data.requestId);
        this.rememberCancelledRequestId(result.data.requestId);
        void this.backend.thumbnailCancel(result.data.requestId).catch(() => undefined);
        return;
      }
      if (priorityRank[pending.request.priority] > priorityRank[submittedPriority]) {
        void this.backend
          .thumbnailReprioritize(result.data.requestId, pending.request.priority)
          .catch(() => undefined);
      }
      const buffered = pending.earlyCompletions.get(result.data.requestId);
      this.clearEarly(pending, result.data.requestId);
      if (buffered) {
        this.complete(buffered);
      }
    } catch (error) {
      window.clearTimeout(pending.timeoutId);
      this.clearEarly(pending);
      if (this.pendingByIdentity.get(identity) === pending) this.pendingByIdentity.delete(identity);
      if (pending.requestId) this.pendingByRequestId.delete(pending.requestId);
      if (!pending.cancelled && !pending.settled) {
        pending.settled = true;
        pending.reject(error instanceof Error ? error : errorFrom("Thumbnail request failed"));
      }
    }
  }

  private async complete(event: ThumbnailCompletionEvent): Promise<void> {
    uiCounters.thumbnailReceived++;
    if (this.disposed || this.cancelledRequestIds.delete(event.requestId)) {
      this.releaseEvent(event);
      return;
    }
    const pending = this.pendingByRequestId.get(event.requestId);
    if (!pending) {
      const handshaking = this.pendingByIdentity.get(backendKeyIdentity(event.key));
      if (handshaking && !handshaking.requestId && !handshaking.cancelled && !handshaking.settled) {
        handshaking.earlyCompletions.set(event.requestId, event);
        return;
      }
      // The only legitimate response-before-token race is owned by a pending
      // same-key handshake above. Unsolicited/late image byte arrays must never
      // become a second, count-only WebView cache.
      this.releaseEvent(event);
      return;
    }
    if (pending.receiving) return;
    pending.receiving = true;
    this.clearEarly(pending, event.requestId);
    const identity = thumbnailKeyIdentity(pending.request.key);
    try {
      if (pending.cancelled || pending.settled) return;
      if (!keysEqual(event.key, backendKey(pending.request.key))) {
        throw errorFrom("Thumbnail completion key did not match its request", "THUMBNAIL_KEY_MISMATCH");
      }
      if (event.outcome.status === "failed") {
        throw errorFrom(event.outcome.failure.message, `THUMBNAIL_${event.outcome.failure.code}`, event.outcome.failure.retryable);
      }
      const { thumbnail } = event.outcome.delivery;
      const buffer = thumbnail.resourceToken
        ? await this.backend.thumbnailRead(thumbnail.resourceToken)
        : Uint8Array.from(thumbnail.bytes!).buffer as ArrayBuffer;
      if (this.disposed || pending.cancelled || pending.settled) return;
      if (thumbnail.resourceToken && buffer.byteLength !== thumbnail.byteLength) {
        throw errorFrom("Thumbnail binary length did not match", "THUMBNAIL_INVALID_BODY", true);
      }
      const blob = new Blob([buffer], { type: thumbnail.contentType });
      const key = pending.request.key;
      const review = pending.request.consumer === "review" && (key.kind === "overlap-review-page" || key.kind === "artifact-page");
      const asset = this.displayImage(identity, { blob, width: thumbnail.width, height: thumbnail.height }, review);
      pending.settled = true;
      pending.resolve(asset);
    } catch (error) {
      if (!pending.settled) {
        pending.settled = true;
        pending.reject(error instanceof Error ? error : errorFrom("Thumbnail payload could not be displayed"));
      }
    } finally {
      window.clearTimeout(pending.timeoutId);
      this.pendingByRequestId.delete(event.requestId);
      if (this.pendingByIdentity.get(identity) === pending) this.pendingByIdentity.delete(identity);
      this.releaseEvent(event);
    }
  }

  private releaseEvent(event: ThumbnailCompletionEvent): void {
    if (event.outcome.status !== "ready") return;
    const token = event.outcome.delivery.thumbnail.resourceToken;
    if (token) void this.backend.thumbnailRelease(token).catch(() => undefined);
  }

  private clearEarly(pending: PendingResolution, keep?: string): void {
    for (const [requestId, event] of pending.earlyCompletions) {
      if (requestId !== keep) this.releaseEvent(event);
    }
    pending.earlyCompletions.clear();
  }

  private rememberCancelledRequestId(requestId: string): void {
    this.cancelledRequestIds.delete(requestId);
    this.cancelledRequestIds.add(requestId);
    while (this.cancelledRequestIds.size > 256) {
      const oldest = this.cancelledRequestIds.values().next().value as string | undefined;
      if (oldest) this.cancelledRequestIds.delete(oldest);
    }
  }
}
