// App state that React renders (library, deck metadata, settings). Anything
// that changes every frame (positions, meters) is read straight from the
// engine in the frame loop instead, so React never re-renders at 60 Hz.

import { type AnyDeckId, type Deck, DECK_IDS, Engine, keylockSemitones, matchRate, posOfBar, shiftPitch } from "@selecta/engine";
import type { Analysis, TrackSummary } from "@selecta/protocol";
import { create } from "zustand";
import { api, type AudioOutput, type Settings } from "./api";
import { loadTrackAudio } from "./track-audio";

/** How far a tempo fader goes: past 8% keylock starts to smear a voice. */
export const TEMPO_RANGE = 0.08;

let engine: Engine | null = null;
/** Each deck's track as decoded, before any keylock render (what keylock re-shifts from). */
const originals: Record<AnyDeckId, AudioBuffer | null> = { A: null, B: null, C: null, D: null };
/** The engine is created on first use, which is always a user gesture (autoplay policy). */
export function getEngine(): Engine {
  engine ??= new Engine();
  return engine;
}
export const peekEngine = (): Engine | null => engine;

/**
 * The deck another one syncs to, as a "master" deck on a 4-deck controller:
 * A and B sync to each other; C and D to whichever of A/B is playing
 * (the louder if both are), else to any other loaded deck.
 */
function syncTarget(eng: Engine, id: AnyDeckId): Deck | null {
  const others = DECK_IDS.filter((x) => x !== id).map((x) => eng.all[x]);
  const main = id === "A" || id === "B" ? [eng.decks[id === "A" ? "B" : "A"]] : [eng.decks.A, eng.decks.B];
  const playing = main.filter((d) => d.track && d.playing).sort((a, b) => b.meter.rmsDb - a.meter.rmsDb);
  return playing[0] ?? main.find((d) => d.track) ?? others.find((d) => d.track && d.playing) ?? others.find((d) => d.track) ?? null;
}

/** The speaker delay every visual must allow for: calibrated, else the output's typical one. */
export function outputDelayMs(settings: Settings | null, output: AudioOutput | null): number {
  return settings?.outputDelayMs ?? output?.suggestedDelayMs ?? 0;
}
function applyOutputDelay(settings: Settings | null, output: AudioOutput | null) {
  getEngine().outputDelay = outputDelayMs(settings, output) / 1000;
}

export interface DeckView {
  trackId: string | null;
  artist: string;
  title: string;
  analysis: Analysis | null;
  loading: boolean;
  playing: boolean;
  rate: number;
  error: string | null;
}

const emptyDeck = (): DeckView => ({ trackId: null, artist: "", title: "", analysis: null, loading: false, playing: false, rate: 1, error: null });

interface State {
  settings: Settings | null;
  tracks: TrackSummary[];
  scanning: boolean;
  analysing: { done: number; total: number } | null;
  tagging: { done: number; total: number } | null;
  stemming: { done: number; total: number } | null;
  /** Detected audio output (for the speaker-delay default). */
  output: AudioOutput | null;
  status: string;
  decks: Record<AnyDeckId, DeckView>;
  refreshLibrary: () => Promise<void>;
  /** 1 a favourite, -1 never in a set, 0 neither. */
  setTaste: (id: string, taste: number) => Promise<void>;
  scan: () => Promise<void>;
  setMusicDirs: (dirs: string[]) => Promise<void>;
  saveSettings: (s: Settings) => Promise<void>;
  watchJobs: () => void;
  load: (deck: AnyDeckId, track: TrackSummary) => Promise<void>;
  togglePlay: (deck: AnyDeckId) => Promise<void>;
  cue: (deck: AnyDeckId) => void;
  sync: (deck: AnyDeckId) => void;
  setTempo: (deck: AnyDeckId, rate: number) => void;
  /** Mirror the engine's play state into the deck views (sets and loop decks start and stop decks too). */
  syncPlaying: () => void;
  setStatus: (s: string) => void;
}

export const useApp = create<State>((set, get) => {
  const patchDeck = (id: AnyDeckId, p: Partial<DeckView>) => set((s) => ({ decks: { ...s.decks, [id]: { ...s.decks[id], ...p } } }));
  const settling: Partial<Record<AnyDeckId, ReturnType<typeof setTimeout>>> = {};

  /** Keylock: re-render the deck at the pitch its tempo took away, then swap that in seamlessly. */
  const keepKey = (id: AnyDeckId, done?: () => void) => {
    const me = getEngine().all[id];
    const [orig, rate, trackId] = [originals[id], me.rate, me.track?.id];
    if (get().settings?.keylock === false || !orig || !me.track) return;
    const semis = keylockSemitones(rate);
    // Back at the song's own speed: nothing to do, unless it plays from a shifted copy.
    if (Math.abs(semis) < 0.01 && me.track.buffer === orig) return;
    const pos = me.position();
    const current = () => me.track?.id === trackId && Math.abs(me.rate - rate) < 1e-6; // not moved on meanwhile
    // Two stages so keylock engages in seconds: the next 45 s first, then the whole track.
    void (async () => {
      const soon = await shiftPitch(orig, semis, { from: pos - 2, to: pos + 45 });
      if (!current()) return;
      me.swapBuffer(soon);
      done?.();
      if (soon === orig) return;
      const all = await shiftPitch(orig, semis, { from: pos - 2, to: orig.duration });
      if (current()) me.swapBuffer(all);
    })().catch((e) => console.warn("keylock render failed:", e));
  };

  return {
    settings: null,
    tracks: [],
    scanning: false,
    analysing: null,
    tagging: null,
    stemming: null,
    output: null,
    status: "",
    decks: { A: emptyDeck(), B: emptyDeck(), C: emptyDeck(), D: emptyDeck() },

    setStatus: (status) => set({ status }),

    refreshLibrary: async () => {
      const [settings, tracks] = await Promise.all([api.settings(), api.tracks()]);
      const output = get().output ?? (await api.audioOutput().catch(() => null));
      set({ settings, tracks, output });
      applyOutputDelay(settings, output);
    },

    setTaste: async (id, taste) => {
      await api.taste(id, taste);
      set((s) => ({ tracks: s.tracks.map((t) => (t.id === id ? { ...t, taste } : t)) }));
      const t = get().tracks.find((x) => x.id === id);
      if (t) get().setStatus(taste > 0 ? `“${t.title}” is a favourite: sets pick it more often.` : taste < 0 ? `“${t.title}” won't be in a set again.` : `“${t.title}” is treated like any other song.`);
    },

    setMusicDirs: async (musicDirs) => {
      const settings = { ...get().settings!, musicDirs };
      await api.saveSettings(settings);
      set({ settings });
      await get().scan();
    },

    saveSettings: async (settings) => {
      await api.saveSettings(settings);
      set({ settings });
      applyOutputDelay(settings, get().output);
    },

    scan: async () => {
      set({ scanning: true, status: "Scanning music folders…" });
      try {
        const r = await api.scan();
        set({ status: `Found ${r.found} files · ${r.added} new · ${r.updated} changed · ${r.removed} removed` });
        await get().refreshLibrary();
        get().watchJobs();
      } catch (e) {
        set({ status: String(e instanceof Error ? e.message : e) });
      } finally {
        set({ scanning: false });
      }
    },

    /** Poll background analysis + AI tagging until both drain, refreshing as tracks land. */
    watchJobs: () => {
      const poll = async () => {
        const groups = await api.progress().catch(() => []);
        const pick = (name: string) => {
          const g = groups.find((x) => x.group === name);
          return g ? { done: Number(g.done), total: Number(g.total) } : null;
        };
        const analysing = pick("analysis");
        const tagging = pick("tagging");
        const stemming = pick("stems");
        const before = get();
        set({ analysing, tagging, stemming });
        if (analysing || tagging || stemming) {
          if (
            (analysing && analysing.done % 10 === 0) ||
            (tagging && tagging.done !== before.tagging?.done) ||
            (stemming && stemming.done !== before.stemming?.done)
          )
            void get().refreshLibrary();
          setTimeout(poll, analysing || tagging ? 800 : 2500);
        } else void get().refreshLibrary();
      };
      void poll();
    },

    load: async (id, track) => {
      const eng = getEngine();
      await eng.resume();
      patchDeck(id, { ...emptyDeck(), trackId: track.id, artist: track.artist, title: track.title, loading: true });
      try {
        // Analysis may run now (Rust, off the UI thread) while the browser decodes in parallel.
        const loaded = await loadTrackAudio(track);
        const analysis = loaded.analysis;
        if (get().decks[id].trackId !== track.id) return; // a newer load won
        eng.all[id].load(loaded);
        originals[id] = loaded.buffer;
        patchDeck(id, { analysis, loading: false, playing: false, rate: 1 });
        void get().refreshLibrary();
      } catch (e) {
        patchDeck(id, { loading: false, error: String(e instanceof Error ? e.message : e) });
      }
    },

    togglePlay: async (id) => {
      const eng = getEngine();
      await eng.resume();
      const d = eng.all[id];
      if (!d.track) return;
      if (d.playing) d.stop();
      else {
        d.play();
        // Playing by hand: the track joins a recording's tracklist.
        void import("./recording").then(({ useRecording }) => useRecording.getState().noteTrack(d.track!.artist, d.track!.title));
      }
      patchDeck(id, { playing: d.playing });
    },

    cue: (id) => {
      const d = getEngine().all[id];
      if (!d.track) return;
      d.seek(posOfBar(d.grid!, d.track.analysis.startBar));
      patchDeck(id, { playing: d.playing });
    },

    /**
     * Match tempo to the master deck (see syncTarget) and, if both are
     * playing, land this deck's next downbeat on the master's next downbeat.
     * Refuses beyond +-8%, because the pitch shift would be audible.
     */
    syncPlaying: () => {
      const eng = peekEngine();
      if (!eng) return;
      const views = get().decks;
      for (const id of DECK_IDS) {
        const p = eng.all[id].playing;
        if (views[id].playing !== p) patchDeck(id, { playing: p });
      }
    },

    sync: (id) => {
      const eng = getEngine();
      const me = eng.all[id];
      const other = syncTarget(eng, id);
      if (!me.track || !other?.track) return get().setStatus("Load another deck to sync to.");
      const rate = matchRate(other.bpm, me.bpm / me.rate);
      if (rate === null) return get().setStatus(`Too far apart to beatmatch (${other.bpm.toFixed(1)} vs ${(me.bpm / me.rate).toFixed(1)} BPM).`);
      if (other.playing && me.playing) {
        const t = other.nextBeat(4);
        me.setRate(rate, t);
        me.seek(posOfBar(me.grid!, Math.ceil(me.bar(t) - 0.5)), t);
      } else {
        me.setRate(rate);
      }
      patchDeck(id, { rate, playing: me.playing });
      const pct = `${rate >= 1 ? "+" : ""}${((rate - 1) * 100).toFixed(2)}%`;
      get().setStatus(`Deck ${id} synced to deck ${other.id}: ${other.bpm.toFixed(2)} BPM (${pct}).`);
      keepKey(id, () => get().setStatus(`Deck ${id} synced (${pct}), keylock on: original key.`));
    },

    /** A hand on the tempo fader. The key follows with the speed until it rests, then keylock puts it back. */
    setTempo: (id, rate) => {
      const d = getEngine().all[id];
      const now = getEngine().ctx.currentTime;
      // (An effect that has taken over playback ends on the old tempo's beat.)
      if (!d.track || (d.busyUntil !== Infinity && d.busyUntil > now)) return;
      d.setRate(Math.min(1 + TEMPO_RANGE, Math.max(1 - TEMPO_RANGE, rate)));
      patchDeck(id, { rate: d.rate });
      clearTimeout(settling[id]);
      settling[id] = setTimeout(() => keepKey(id), 350);
    },
  };
});
