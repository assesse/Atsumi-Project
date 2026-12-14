import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BackendClient } from "../api/backend";
import type { ArtistPreview, Gallery, GalleryId, GalleryPreview } from "../core/types";

/** Saved selections only: opening or hovering a folder never starts image analysis. */
export function useSavedGalleryPreviews(backend: BackendClient, galleries: ReadonlyMap<GalleryId, Gallery>) {
  const [previews, setPreviews] = useState<ReadonlyMap<GalleryId, GalleryPreview>>(new Map());
  const [artists, setArtists] = useState<ReadonlyMap<string, ArtistPreview>>(new Map());
  const requestedGalleries = useRef(new Set<GalleryId>());
  const requestedArtists = useRef(new Set<string>());
  const pendingGalleries = useRef(new Set<GalleryId>());
  const pendingArtists = useRef(new Set<string>());
  const galleryWorker = useRef<Promise<void> | null>(null);
  const artistWorker = useRef<Promise<void> | null>(null);
  const mounted = useRef(false);
  const subscriptionsReady = useRef(Promise.resolve());

  useEffect(() => {
    mounted.current = true;
    let disposed = false;
    const cleanup: Array<() => void> = [];
    const listen = async () => {
      for (const registration of [
        () => backend.on("gallery-preview:updated", (preview) => {
          if (!disposed) setPreviews((current) => new Map(current).set(preview.galleryId, preview));
        }),
        () => backend.on("artist-preview:updated", (preview) => {
          if (!disposed) setArtists((current) => new Map(current).set(preview.artist.trim().toLocaleLowerCase(), preview));
        }),
      ]) {
        try {
          const unsubscribe = await registration();
          if (disposed) unsubscribe(); else cleanup.push(unsubscribe);
        } catch { /* An unavailable preview service must not block the library. */ }
      }
    };
    subscriptionsReady.current = listen();
    return () => { mounted.current = false; disposed = true; cleanup.forEach((unsubscribe) => unsubscribe()); };
  }, [backend]);

  useEffect(() => {
    for (const gallery of galleries.values()) {
      if (gallery.download?.state !== "completed") continue;
      if (!requestedGalleries.current.has(gallery.id)) {
        requestedGalleries.current.add(gallery.id);
        pendingGalleries.current.add(gallery.id);
      }
      const artist = gallery.artist.trim().toLocaleLowerCase();
      if (artist && !requestedArtists.current.has(artist)) {
        requestedArtists.current.add(artist);
        pendingArtists.current.add(artist);
      }
    }

    if (pendingGalleries.current.size > 0 && !galleryWorker.current) {
      const drainGalleries = async () => {
        try {
          await subscriptionsReady.current;
          while (mounted.current && pendingGalleries.current.size > 0) {
            const batch: GalleryId[] = [];
            for (const id of pendingGalleries.current) {
              batch.push(id);
              pendingGalleries.current.delete(id);
              if (batch.length >= 200) break;
            }
            try {
              const result = await backend.galleryPreviewList(batch);
              if (!mounted.current) return;
              if (result.ok) {
                startTransition(() => setPreviews((current) => {
                  if (!result.data.some((preview) => !current.has(preview.galleryId))) return current;
                  const next = new Map(current);
                  // A newer completion/manual-selection event may have beaten this snapshot.
                  result.data.forEach((preview) => { if (!next.has(preview.galleryId)) next.set(preview.galleryId, preview); });
                  return next;
                }));
              } else {
                batch.forEach((id) => requestedGalleries.current.delete(id));
              }
            } catch {
              batch.forEach((id) => requestedGalleries.current.delete(id));
            }
          }
        } finally {
          galleryWorker.current = null;
        }
      };
      galleryWorker.current = drainGalleries();
    }

    if (pendingArtists.current.size > 0 && !artistWorker.current) {
      const drainArtists = async () => {
        try {
          await subscriptionsReady.current;
          while (mounted.current && pendingArtists.current.size > 0) {
            const batch: string[] = [];
            for (const artist of pendingArtists.current) {
              batch.push(artist);
              pendingArtists.current.delete(artist);
              if (batch.length >= 200) break;
            }
            try {
              const result = await backend.artistPreviewList(batch);
              if (!mounted.current) return;
              if (result.ok) {
                startTransition(() => setArtists((current) => {
                  if (!result.data.some((preview) => !current.has(preview.artist.trim().toLocaleLowerCase()))) return current;
                  const next = new Map(current);
                  result.data.forEach((preview) => {
                    const key = preview.artist.trim().toLocaleLowerCase();
                    if (!next.has(key)) next.set(key, preview);
                  });
                  return next;
                }));
              } else {
                batch.forEach((artist) => requestedArtists.current.delete(artist));
              }
            } catch {
              batch.forEach((artist) => requestedArtists.current.delete(artist));
            }
          }
        } finally {
          artistWorker.current = null;
        }
      };
      artistWorker.current = drainArtists();
    }
  }, [backend, galleries]);

  const save = useCallback(async (galleryId: GalleryId, sourcePage: number | null) => {
    const result = await backend.galleryPreviewSet({ galleryId, sourcePage });
    if (!result.ok) throw new Error(result.error.message);
    setPreviews((current) => new Map(current).set(galleryId, result.data));
  }, [backend]);
  const artistGalleryIds = useMemo(() => new Map([...artists].map(([key, value]) => [key, value.galleryIds])), [artists]);
  return { previews, artistGalleryIds, save };
}
