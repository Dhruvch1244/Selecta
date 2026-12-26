// Typed bridge to the Rust shell. Command names and payloads mirror
// apps/desktop/src-tauri/src/lib.rs; result types come from @selecta/protocol,
// generated from the Rust structs, so a renamed field is a type error here.

import type { SetEdit, Swap, AiConfig, AiStatus, Analysis, GroupProgress, HotCue, Intent, LocalServer, LyricLine, PickedUp, PlaylistExport, PlaylistImport, ScanReport, SetPlan, SetSummary, SetTrack, SpotifyPlaylist, SpotifyStatus, StemsStatus, TrackSummary, UpdateInfo, WantedSong } from "@selecta/protocol";
import { convertFileSrc, type InvokeArgs, invoke } from "@tauri-apps/api/core";

export interface Settings {
  musicDirs: string[];
  ai: AiConfig;
  /** Separate vocal stems in the background (once the stem engine is installed). */
  stems: boolean;
  /** Tempo changes keep the key; sets may key-shift tracks to mix harmonically. */
  keylock: boolean;
  /** Calibrated speaker delay (ms); null = the detected output's typical delay. */
  outputDelayMs: number | null;
  /** Look up synced lyrics on lrclib.net for the stage view (opt-in: sends artist/title/album/length). */
  lyricsOnline: boolean;
  /** Look up songs' own covers in Apple's iTunes search (opt-in: sends artist and title). */
  coversOnline?: boolean;
  /** The user's own Spotify app (developer.spotify.com); empty = Spotify is off. */
  spotifyClientId: string;
  /** The first-run setup was finished or skipped. */
  setupDone: boolean;
  /** Ask GitHub once a day whether a newer Selecta is out (opt-in). */
  checkUpdates: boolean;
}

/** The desktop's audio output and its typical extra delay (Bluetooth buffers 100-300 ms). */
export interface AudioOutput {
  name: string;
  description: string;
  bluetooth: boolean;
  codec: string | null;
  suggestedDelayMs: number;
}

/** Set-builder options; style switches override what the prompt implies. */
export interface PlanOptions {
  durationMin?: number;
  chaos?: number;
  rapid?: boolean;
  mashups?: boolean;
  smooth?: boolean;
  turntablism?: boolean;
  /** A DJ style's id (dj-styles.json). */
  style?: string;
  noAi?: boolean;
  /** The instant rules draft played while Claude plans (rules only, not saved). */
  draft?: boolean;
  /** Play these tracks only, all of them (an imported playlist). */
  only?: string[];
}

/** One line of a recorded set's tracklist (seconds from the start of the recording). */
export interface TracklistEntry {
  at: number;
  artist: string;
  title: string;
  how: string | null;
}
export interface RecordingDone {
  wav: string;
  tracklist: string;
  seconds: number;
}

export const inTauri = (): boolean => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function call<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  if (!inTauri()) return Promise.reject(new Error("Selecta's backend isn't running. Start the app with `npm run dev`, not the bare UI."));
  return invoke<T>(cmd, args);
}

export const api = {
  settings: () => call<Settings>("settings_get"),
  saveSettings: (settings: Settings) => call<void>("settings_set", { settings }),
  tracks: () => call<TrackSummary[]>("library_tracks"),
  scan: () => call<ScanReport>("library_scan"),
  analysis: (id: string) => call<Analysis>("track_analysis", { id }),
  progress: () => call<GroupProgress[]>("jobs_progress"),
  planSet: (prompt: string, options: PlanOptions & { seed?: number }) => call<SetPlan>("plan_set", { prompt, options }),
  planSplice: (intent: Intent, from: SetTrack, rest: string[]) => call<SetTrack[]>("plan_splice", { intent, from, rest }),
  /** More songs after `from` (the set's last) for a set that keeps going; `from` comes first in the answer. */
  planMore: (intent: Intent, from: SetTrack, played: string[], only?: string[]) => call<SetTrack[]>("plan_more", { intent, from, played, only }),
  sets: () => call<SetSummary[]>("sets_list"),
  set: (id: string) => call<SetPlan>("set_get", { id }),
  /** The set with one song swapped, moved, taken out or added; `locked` songs from the start stay. */
  planEdit: (plan: SetPlan, edit: SetEdit, locked: number, save: boolean) => call<SetPlan>("plan_edit", { plan, edit, locked, save }),
  /** Songs that could play instead of the one at `at`. */
  planSwaps: (plan: SetPlan, at: number, only?: string[]) => call<Swap[]>("plan_swaps", { plan, at, only }),
  /** The hand-overs (transition kinds) that work into the song at `at`. */
  planWays: (plan: SetPlan, at: number) => call<string[]>("plan_ways", { plan, at }),
  saveSet: (plan: SetPlan) => call<void>("set_save", { plan }),
  /** 1 a favourite, -1 never in a set, 0 neither. */
  taste: (id: string, taste: number) => call<void>("track_taste", { id, taste }),
  deleteSet: (id: string) => call<void>("set_delete", { id }),
  aiStatus: () => call<AiStatus>("ai_status"),
  /** Model servers running on this machine (Ollama, LM Studio, llama.cpp...). */
  localAiDetect: () => call<LocalServer[]>("local_ai_detect"),
  localAiModels: (baseUrl: string) => call<string[]>("local_ai_models", { baseUrl }),
  /** Whether a newer Selecta is published (one request to GitHub). */
  updateCheck: () => call<UpdateInfo>("update_check"),
  /** Copy songs bought for a playlist from Downloads into the first music folder. */
  pickUpDownloads: (wanted: WantedSong[]) => call<PickedUp[]>("downloads_pick_up", { wanted }),
  /** Synced lyrics (cached, or from lrclib.net if the user allowed it); null when none. */
  lyrics: (id: string) => call<LyricLine[] | null>("track_lyrics", { id }),
  cuesGet: (id: string) => call<HotCue[]>("cues_get", { id }),
  cuesSet: (id: string, cues: HotCue[]) => call<void>("cues_set", { id, cues }),
  recordStart: (title: string, when: string, rate: number) => call<string>("record_start", { title, when, rate }),
  /** Raw IPC body: 16-bit PCM bytes go over as-is, not as JSON. */
  recordChunk: (pcm: Int16Array) => call<void>("record_chunk", new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)),
  /** The mix's cover (a JPEG), kept next to the WAV and put inside the MP3. */
  recordCover: (jpeg: Uint8Array) => call<void>("record_cover", jpeg),
  /** The recording just stopped, as an MP3 with chapters (needs ffmpeg). */
  recordMp3: () => call<string>("record_mp3"),
  recordStop: (entries: TracklistEntry[]) => call<RecordingDone>("record_stop", { entries }),
  aiTest: () => call<string>("ai_test"),
  tagLibrary: () => call<number>("library_tag"),
  stemsStatus: () => call<StemsStatus>("stems_status"),
  audioOutput: () => call<AudioOutput>("audio_output"),
  stemsInstall: () => call<void>("stems_install"),
  stemsPrioritise: (ids: string[]) => call<void>("stems_prioritise", { ids }),
  spotifyStatus: () => call<SpotifyStatus>("spotify_status"),
  /** Signs in through the browser; resolves once the user is done there. */
  spotifyConnect: () => call<void>("spotify_connect"),
  spotifyCancel: () => call<void>("spotify_cancel"),
  spotifyDisconnect: () => call<void>("spotify_disconnect"),
  spotifyPlaylists: () => call<SpotifyPlaylist[]>("spotify_playlists"),
  spotifyImport: (id: string) => call<PlaylistImport>("spotify_import", { id }),
  spotifyExport: (name: string, ids: string[]) => call<PlaylistExport>("spotify_export", { name, ids }),
  /** Opens one of the backend's own links (shops, Spotify) in the browser. */
  openLink: (url: string) => call<void>("open_link", { url }),
  /** The cover inside the song's file, square (a JPEG); empty when there is none. */
  trackCover: (id: string) => call<ArrayBuffer>("track_cover", { id }),
  trackVocals: (id: string) => call<string | null>("track_vocals", { id }),
  trackDrums: (id: string) => call<string | null>("track_drums", { id }),
};

/** Raw bytes of a library file, read through Tauri's scoped asset protocol. */
export async function readAudio(path: string): Promise<ArrayBuffer> {
  const res = await fetch(convertFileSrc(path));
  if (!res.ok) throw new Error(`Couldn't read ${path} (${res.status})`);
  return res.arrayBuffer();
}
