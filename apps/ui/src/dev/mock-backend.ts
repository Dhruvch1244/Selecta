// Dev-only stand-in for the Rust shell, so the UI can be built and checked
// in a plain browser: `npm run dev:ui`, then open http://localhost:1420/?mock.
// Fixtures live in apps/ui/dev-fixtures/ (gitignored audio, served at /__fixtures__ by a dev-only
// Vite middleware, never bundled), made by:
//   cargo run --release -p selecta-core --example analyze -- *.mp3 > library.json
// Never bundled: main.tsx only imports this when import.meta.env.DEV is true.

import type { Analysis, SetEdit, SetPlan, TrackSummary } from "@selecta/protocol";

interface Fixture {
  path: string;
  analysis: Analysis;
}

/**
 * `?mock=real`: the user's real library, exported from a copy of their
 * library.db with real analysis, stems and planner output (see
 * `examples/plan_db.rs`). dev-fixtures/lib and dev-fixtures/libstems are symlinks
 * to the music and stem folders. Gitignored, never bundled.
 */
async function installRealLibrary(): Promise<boolean> {
  interface RealTrack { id: string; path: string; artist: string; title: string; album: string; genreTag: string; duration: number; analysis: Analysis; vocals: string | null; drums?: string | null; mood: string | null }
  const lib: RealTrack[] | null = await fetch("/__fixtures__/real-library.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const plans: Record<string, SetPlan> = await fetch("/__fixtures__/real-plans.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
  if (!lib) return false;
  const byId = new Map(lib.map((t) => [t.id, t]));
  const tracks: TrackSummary[] = lib.map((t) => ({ id: t.id, path: t.path, artist: t.artist, title: t.title, album: t.album, genreTag: t.genreTag, duration: t.duration, analyzed: true, bpm: t.analysis.bpm, key: t.analysis.key, camelot: t.analysis.camelot, mood: t.mood, error: null, stems: !!t.vocals, taste: 0 }));
  const planList = Object.entries(plans).map(([prompt, p], i) => ({ ...p, id: `real${i}`, prompt }));
  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    settings_get: () => ({ musicDirs: ["/__fixtures__/lib"], ai: { provider: "off", model: "sonnet", baseUrl: "", binary: "claude", curate: false, tagLibrary: false }, stems: true, keylock: true, outputDelayMs: null, lyricsOnline: true, spotifyClientId: "", setupDone: !new URLSearchParams(location.search).has("setup"), checkUpdates: false }),
    ai_status: () => ({ available: false, provider: "off", model: "", detail: "AI off (real-library mock)" }),
    library_tracks: () => tracks,
    library_scan: () => ({ found: tracks.length, added: 0, updated: 0, removed: 0 }),
    track_analysis: (a) => byId.get(String(a.id))?.analysis,
    track_vocals: (a) => byId.get(String(a.id))?.vocals ?? null,
    track_drums: (a) => byId.get(String(a.id))?.drums ?? null,
    jobs_progress: () => [],
    plan_set: (a) => structuredClone(planList.find((p) => p.prompt === a.prompt) ?? planList[0]),
    // No planner here: the plans' own scripts for the songs they know.
    plan_more: (a) => {
      const all = [...new Map(planList.flatMap((p) => p.tracks).map((t) => [t.id, t])).values()];
      return structuredClone([a.from, ...all.filter((t) => t.id !== (a.from as { id: string }).id).slice(0, 4)]);
    },
    plan_splice: (a) => (a.rest as string[]).flatMap((id) => structuredClone(planList.flatMap((p) => p.tracks).find((t) => t.id === id) ?? [])),
    sets_list: () => planList.map((p) => ({ id: p.id, created: p.created, title: p.title, prompt: p.prompt, tracks: p.tracks.length })),
    set_get: (a) => structuredClone(planList.find((p) => p.id === a.id) ?? planList[0]),
    stems_status: () => ({ installed: true, installing: false, device: "cuda", detail: "", done: 0, total: 0 }),
    audio_output: () => ({ name: "mock", description: "Mock speakers", bluetooth: false, codec: null, suggestedDelayMs: 0 }),
    now_playing: (a) => ((window as unknown as { __nowPlaying: unknown }).__nowPlaying = a.np),
  };
  const noop = () => null;
  for (const k of ["settings_set", "set_delete", "library_tag", "stems_install", "stems_prioritise", "plugin:event|unlisten"]) handlers[k] = noop;
  handlers["plugin:event|listen"] = () => 1;
  install(handlers);
  return true;
}

/**
 * Recording in the browser keeps the PCM in memory as `window.__recording`
 * (blocks of interleaved 16-bit stereo, plus the tracklist), so a CDP test
 * can measure exactly what the app recorded.
 */
function recordingHandlers(): Record<string, (args: Record<string, unknown>) => unknown> {
  type Rec = { rate: number; title: string; blocks: Int16Array[]; entries: unknown[]; done: boolean };
  const w = window as unknown as { __recording?: Rec };
  return {
    record_start: (a) => {
      w.__recording = { rate: Number(a.rate), title: String(a.title), blocks: [], entries: [], done: false };
      return `/mock/Selecta Recordings/${String(a.title)}.wav`;
    },
    record_chunk: (a) => {
      const b = a as unknown as Uint8Array;
      w.__recording?.blocks.push(new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)));
      return null;
    },
    record_cover: (a) => void ((window as unknown as { __mixCover?: Uint8Array }).__mixCover = a as unknown as Uint8Array),
    track_cover: (a) => mockCover(String(a.id)),
    record_mp3: () => `/mock/Selecta Recordings/${w.__recording?.title ?? "set"}.mp3`,
    record_stop: (a) => {
      const r = w.__recording;
      if (!r) throw new Error("not recording");
      r.entries = a.entries as unknown[];
      r.done = true;
      const frames = r.blocks.reduce((n, b) => n + b.length / 2, 0);
      return { wav: `/mock/Selecta Recordings/${r.title}.wav`, tracklist: `/mock/Selecta Recordings/${r.title}.txt`, seconds: frames / r.rate };
    },
  };
}

/**
 * Covers: the real ones (dev-fixtures/covers/<id>.jpg, for `?mock=real`), or
 * one drawn from the song's name.
 */
async function mockCover(id: string): Promise<ArrayBuffer> {
  const real = await fetch(`/__fixtures__/covers/${encodeURIComponent(id)}.jpg`).catch(() => null);
  if (real?.ok && real.headers.get("content-type")?.startsWith("image/")) return real.arrayBuffer();
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  const n = [...id].reduce((h, x) => (h * 31 + x.charCodeAt(0)) >>> 0, 7);
  for (let i = 0; i < 6; i++) {
    g.fillStyle = `hsl(${(n + i * (40 + (n % 50))) % 360} 70% ${25 + i * 8}%)`;
    g.beginPath();
    g.arc(128 + Math.cos(n + i) * i * 14, 128 + Math.sin(n + i) * i * 14, 190 - i * 30, 0, 7);
    g.fill();
  }
  const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), "image/jpeg"));
  return blob.arrayBuffer();
}

/** Hot cues you set, kept per track id for the session. */
function cueHandlers(): Record<string, (args: Record<string, unknown>) => unknown> {
  const cues = new Map<string, unknown[]>();
  return {
    cues_get: (a) => cues.get(String(a.id)) ?? [],
    cues_set: (a) => void cues.set(String(a.id), a.cues as unknown[]),
    // Placeholder synced lines (every 4 s) so the stage view's lyrics can be seen in the browser.
    track_lyrics: (a) => Array.from({ length: 60 }, (_, i) => ({ t: 2 + i * 4, text: `Line ${i + 1} of ${String(a.id).slice(0, 6)}` })),
  };
}

/** A signed-in Spotify whose playlist has half of the library and two songs that aren't in it. */
function spotifyHandlers(lib: Record<string, (args: Record<string, unknown>) => unknown>): Record<string, (args: Record<string, unknown>) => unknown> {
  let connected = !new URLSearchParams(location.search).has("nospotify");
  const links = ["Bandcamp", "Beatport", "Amazon", "Spotify"].map((store) => ({ store, url: "https://open.spotify.com/" }));
  return {
    spotify_status: () => ({ connected, user: connected ? "Mock DJ" : null, redirectUri: "http://127.0.0.1:8888/callback" }),
    spotify_connect: () => void (connected = true),
    spotify_cancel: () => null,
    spotify_disconnect: () => void (connected = false),
    spotify_playlists: () => [
      { id: "liked", name: "Liked Songs", owner: "you", tracks: 812 },
      { id: "p1", name: "Friday warm-up", owner: "Mock DJ", tracks: 42 },
      { id: "p2", name: "DnB bangers", owner: "Someone Else", tracks: 9 },
    ],
    spotify_import: () => {
      const tracks = (lib.library_tracks?.({}) ?? []) as TrackSummary[];
      const found = tracks.filter((_, i) => i % 2 === 0).slice(0, 40).map((t) => ({ artist: t.artist, title: t.title, id: t.id, links: [] }));
      const missing = [["Overmono", "So U Kno"], ["Interplanetary Criminal, Eliza Rose", "B.O.T.A. (Baddest Of Them All) - Edit"]].map(([artist, title]) => ({ artist, title, id: null, links }));
      return { tracks: [...found, ...missing], unread: 0 };
    },
    spotify_export: (a) => ({ url: "https://open.spotify.com/playlist/mock", added: (a.ids as string[]).length - 1, missing: ["Some Artist – A dubplate"] }),
    open_link: () => null,
  };
}

/** Edits without the planner: the order changes, every song keeps the script it had. */
function editHandlers(lib: Record<string, (args: Record<string, unknown>) => unknown>): Record<string, (args: Record<string, unknown>) => unknown> {
  const songs = () => (lib.library_tracks?.({}) ?? []) as TrackSummary[];
  return {
    plan_swaps: async (a) => {
      await new Promise((r) => setTimeout(r, 400));
      const set = (a.plan as SetPlan).tracks.map((t) => t.id);
      return songs().filter((t) => !set.includes(t.id)).slice(0, 5).map((t, i) => ({ id: t.id, artist: t.artist, title: t.title, bpm: t.bpm ?? 0, camelot: t.camelot ?? "", why: ["in key with both neighbours", "a favourite, in key with the song before", "a change of key"][i % 3] }));
    },
    plan_ways: () => ["blend", "bassswap", "double_drop", "trade", "roll_in", "slam", "rewind", "echo_out"],
    plan_edit: (a) => {
      const plan = structuredClone(a.plan as SetPlan);
      const e = a.edit as SetEdit;
      const entry = (id: string) => ({ ...structuredClone(plan.tracks[1]!), ...(({ artist, title, path, bpm }) => ({ artist, title, path, bpm: bpm ?? 120 }))(songs().find((t) => t.id === id)!), id });
      if (e.kind === "swap") plan.tracks[e.at] = { ...plan.tracks[e.at]!, ...entry(e.id) };
      else if (e.kind === "enter") plan.tracks[e.at]!.trans.kind = e.how as SetPlan["tracks"][number]["trans"]["kind"];
      else if (e.kind === "remove") plan.tracks.splice(e.at, 1);
      else if (e.kind === "move") plan.tracks.splice(e.to, 0, ...plan.tracks.splice(e.at, 1));
      else plan.tracks.push(entry(e.id));
      return plan;
    },
    set_save: () => null,
    track_taste: (a) => {
      const t = songs().find((x) => x.id === a.id);
      if (t) t.taste = Number(a.taste);
      return null;
    },
  };
}

function install(handlers: Record<string, (args: Record<string, unknown>) => unknown>) {
  Object.assign(handlers, editHandlers(handlers), recordingHandlers(), cueHandlers(), spotifyHandlers(handlers));
  Object.assign(window, {
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
    __TAURI_INTERNALS__: {
      invoke: async (cmd: string, args: Record<string, unknown> = {}) => {
        const h = handlers[cmd];
        if (!h) throw new Error(`mock backend: no handler for ${cmd}`);
        return h(args);
      },
      convertFileSrc: (p: string) => p,
      transformCallback: () => 0,
    },
  });
}

export async function installMockBackend(): Promise<void> {
  if (new URLSearchParams(location.search).get("mock") === "real" && (await installRealLibrary())) return;
  const fixtures: Fixture[] = await fetch("/__fixtures__/library.json").then((r) => (r.ok ? r.json() : []));
  const byId = new Map<string, Fixture>();
  const tracks: TrackSummary[] = fixtures.map((f, i) => {
    const file = f.path.split("/").pop() ?? f.path;
    const [artist, title] = file.replace(/\.[^.]+$/, "").split(" - ");
    const id = `mock${i}`;
    byId.set(id, f);
    return { id, path: `/__fixtures__/${file}`, artist: artist ?? "", title: title ?? file, album: "", genreTag: "", duration: f.analysis.duration, analyzed: true, bpm: f.analysis.bpm, key: f.analysis.key, camelot: f.analysis.camelot, mood: null, error: null, stems: false, taste: 0 };
  });
  // Vocal stems, if made for the fixtures: dev-fixtures/stems/<file name without extension>.ogg
  const stemOf = (t: TrackSummary) => `/__fixtures__/stems/${(t.path.split("/").pop() ?? "").replace(/\.[^.]+$/, "")}.ogg`;
  await Promise.all(tracks.map(async (t) => (t.stems = await fetch(stemOf(t), { method: "HEAD" }).then((r) => r.ok && r.headers.get("content-type") !== "text/html").catch(() => false))));
  // plan.json comes from `--example plan`; re-key its tracks to the mock ids/paths.
  const rawPlan: { plan: SetPlan } | null = await fetch("/__fixtures__/plan.json").then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const plan = rawPlan?.plan ?? null;
  if (plan) {
    for (const t of plan.tracks) {
      const file = t.path.split("/").pop();
      const m = tracks.find((x) => x.path.endsWith(`/${file}`));
      if (m) Object.assign(t, { id: m.id, path: m.path });
    }
  }
  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    settings_get: () => ({ musicDirs: ["/__fixtures__"], ai: { provider: "claude", model: "sonnet", baseUrl: "", binary: "claude", curate: true, tagLibrary: true }, stems: true, keylock: true, outputDelayMs: null, lyricsOnline: true, spotifyClientId: "", setupDone: !new URLSearchParams(location.search).has("setup"), checkUpdates: false }),
    stems_status: () => ({ installed: true, installing: false, device: "cuda", detail: "", done: 0, total: 0 }),
    stems_install: () => null,
    audio_output: () => ({ name: "mock", description: "Mock speakers", bluetooth: false, codec: null, suggestedDelayMs: 0 }),
    now_playing: (a) => ((window as unknown as { __nowPlaying: unknown }).__nowPlaying = a.np),
    stems_prioritise: () => null,
    track_vocals: (a) => {
      const t = tracks.find((x) => x.id === a.id);
      return t?.stems ? stemOf(t) : null;
    },
    track_drums: () => null,
    ai_status: () => ({ available: true, provider: "claude", model: "sonnet", detail: "Using your Claude CLI (sonnet). (mock)" }),
    local_ai_detect: () => [{ name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", models: ["gemma3:12b", "llama3.1:8b", "qwen3:14b"] }],
    local_ai_models: () => ["gemma3:12b", "llama3.1:8b", "qwen3:14b"],
    update_check: () => ({ current: "0.2.0", latest: "0.3.0", url: "https://github.com/Dhruvch1244/Selecta/releases/tag/v0.3.0", newer: true, notes: "" }),
    downloads_pick_up: () => [],
    ai_test: () => "sonnet answered in 3.2s: \"drop the bass\" (mock)",
    library_tag: () => 0,
    "plugin:event|listen": () => 1,
    "plugin:event|unlisten": () => null,
    settings_set: () => null,
    library_tracks: () => tracks,
    library_scan: () => ({ found: tracks.length, added: 0, updated: 0, removed: 0 }),
    track_analysis: (a) => byId.get(String(a.id))?.analysis,
    jobs_progress: () => [],
    plan_set: (a) => {
      if (!plan) throw new Error("mock backend: no plan.json fixture");
      return { ...structuredClone(plan), prompt: String(a.prompt), id: `mock-${Date.now()}` };
    },
    sets_list: () => (plan ? [{ id: plan.id, created: plan.created, title: plan.title, prompt: plan.prompt, tracks: plan.tracks.length }] : []),
    set_get: () => plan,
    set_delete: () => null,
  };
  install(handlers);
}
