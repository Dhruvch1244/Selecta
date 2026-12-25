import type { TrackSummary } from "@selecta/protocol";

/** Fewer songs than this is an album or a stray, not a playlist (as in the core's `request.rs`). */
const ENOUGH = 5;
const PLAIN = new Set(["music", "downloads", "songs", "audio", "tracks", "media"]);

/** The folder a song is in: how most people keep a playlist. */
export const folderOf = (t: Pick<TrackSummary, "path">) => t.path.split(/[\\/]/).at(-2) ?? "";

/** The library's folders worth picking from, fullest first. */
export function foldersOf(tracks: Pick<TrackSummary, "path">[]): { name: string; songs: number }[] {
  const held = new Map<string, number>();
  for (const t of tracks) held.set(folderOf(t), (held.get(folderOf(t)) ?? 0) + 1);
  return [...held]
    .filter(([name, songs]) => name && songs >= ENOUGH && !PLAIN.has(name.toLowerCase()))
    .map(([name, songs]) => ({ name, songs }))
    .sort((a, b) => b.songs - a.songs || a.name.localeCompare(b.name));
}
