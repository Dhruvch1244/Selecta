// Album covers from the songs' own files, as object URLs. Asked for only when
// something shows them, a few at a time: the first ask makes the small copy.

import { listen } from "@tauri-apps/api/event";
import * as React from "react";
import { api } from "./api";

/** Who shows a song's cover, told when a better one is found. */
const shown = new Set<(id: string | null) => void>();
let listening = false;
function changed(id: string | null) {
  // (The old URL stays good: something may still be drawing it.)
  if (id) urls.delete(id);
  else urls.clear();
  for (const tell of shown) tell(id);
}
/** Ask for every cover again: they may come from somewhere else now. */
export const refreshCovers = () => changed(null);

const AT_ONCE = 3;
const urls = new Map<string, Promise<string | null>>();
const queue: (() => void)[] = [];
let busy = 0;

async function turn<T>(job: () => Promise<T>): Promise<T> {
  if (busy >= AT_ONCE) await new Promise<void>((go) => queue.push(go));
  busy++;
  try {
    return await job();
  } finally {
    busy--;
    queue.shift()?.();
  }
}

/** A song's cover, or null when its file has none. */
export function coverUrl(id: string): Promise<string | null> {
  if (!listening) {
    listening = true;
    void listen<string>("cover", (e) => changed(e.payload)).catch(() => {});
  }
  let url = urls.get(id);
  if (!url) {
    url = turn(() => api.trackCover(id)).then(
      (b) => (b.byteLength ? URL.createObjectURL(new Blob([b], { type: "image/jpeg" })) : null),
      () => null,
    );
    urls.set(id, url);
  }
  return url;
}

export function useCover(id: string | null | undefined): string | null {
  const [got, setGot] = React.useState<{ id: string; url: string | null } | null>(null);
  React.useEffect(() => {
    if (!id) return;
    let live = true;
    const ask = () => void coverUrl(id).then((url) => live && setGot({ id, url }));
    // A row scrolled past in a hurry never asks.
    const wait = setTimeout(ask, urls.has(id) ? 0 : 80);
    const tell = (which: string | null) => (which === null || which === id) && ask();
    shown.add(tell);
    return () => {
      live = false;
      shown.delete(tell);
      clearTimeout(wait);
    };
  }, [id]);
  return got && got.id === id ? got.url : null;
}

export async function coverImage(id: string): Promise<HTMLImageElement | null> {
  const url = await coverUrl(id);
  if (!url) return null;
  const img = new Image();
  img.src = url;
  return img.decode().then(() => img, () => null);
}
