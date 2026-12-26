// Recording the set: the engine taps the limited mix, this streams it to the
// backend (a WAV in "Selecta Recordings") and builds the tracklist from what
// actually played: a set's handovers, or tracks started by hand.

import { create } from "zustand";
import { api, type RecordingDone, type TracklistEntry } from "./api";
import { coverImage } from "./covers";
import { mixCover } from "./mix-cover";
import { getEngine, useApp } from "./store";

interface RecordingState {
  recording: boolean;
  /** Context time the recording started (for the elapsed clock). */
  since: number | null;
  entries: TracklistEntry[];
  last: RecordingDone | null;
  /** The last recording's cover and MP3, settled when they are done (or failed). */
  mp3: Promise<void>;
  error: string | null;
  start: (title?: string) => Promise<void>;
  stop: () => Promise<RecordingDone | null>;
  /** A track became the one the audience hears (`how`: the transition, if a set brought it in). */
  noteTrack: (artist: string, title: string, how?: string | null) => void;
}

const stamp = (d = new Date()) => {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}`;
};

export const useRecording = create<RecordingState>((set, get) => {
  // Blocks go out in order, one IPC call at a time: a slow disk never reorders them.
  let chain: Promise<unknown> = Promise.resolve();
  let failed = false;
  let title = "";
  /** Loudness of every block recorded: the waveform on the mix's cover. */
  let levels: number[] = [];
  /** Seconds of silence before the first sound, left out of the file; null until there is one. */
  let lead: number | null = null;

  /** The mix's cover, from the covers of the songs in it. A mix without one is still a mix. */
  const drawCover = async (seconds: number): Promise<void> => {
    // (Taken now: the next recording may start while this one's covers load.)
    const { entries } = get();
    const [name, loudness] = [title, levels];
    const { tracks } = useApp.getState();
    const songs = await Promise.all(
      entries.map(async (e) => {
        const id = tracks.find((t) => t.artist === e.artist && t.title === e.title)?.id;
        return { at: e.at, image: id ? await coverImage(id) : null };
      }),
    );
    if (!songs.some((s) => s.image)) return;
    const jpeg = await mixCover(name, songs, seconds, loudness);
    if (jpeg) await api.recordCover(jpeg);
  };

  return {
    recording: false,
    since: null,
    entries: [],
    last: null,
    mp3: Promise.resolve(),
    error: null,

    start: async (name = "Live set") => {
      if (get().recording) return;
      const eng = getEngine();
      try {
        title = name;
        await api.recordStart(title, stamp(), eng.ctx.sampleRate);
        failed = false;
        levels = [];
        let quiet = 0;
        lead = null;
        await eng.startRecording((pcm) => {
          // The mix starts with its first sound: a set's first song can take half a minute to load.
          if (lead === null) {
            if (!pcm.some((x) => Math.abs(x) > 8)) return void (quiet += pcm.length / 2 / eng.ctx.sampleRate);
            const gone = (lead = quiet);
            set((s) => ({ since: s.since === null ? null : s.since + gone, entries: s.entries.map((e) => ({ ...e, at: Math.max(0, e.at - gone) })) }));
          }
          let sum = 0;
          for (let i = 0; i < pcm.length; i += 16) sum += pcm[i]! * pcm[i]!;
          levels.push(Math.sqrt(sum / Math.max(1, pcm.length / 16)) / 32768);
          chain = chain.then(() => api.recordChunk(pcm)).catch((e) => {
            if (!failed) set({ error: `Recording stopped writing: ${e instanceof Error ? e.message : String(e)}` });
            failed = true;
          });
        });
        set({ recording: true, since: (eng.recordingSince ?? 0) + (lead ?? 0), entries: [], error: null });
        // Whatever is already playing opens the tracklist.
        const first = Object.values(useApp.getState().decks).find((d) => d.playing && d.trackId);
        if (first) get().noteTrack(first.artist, first.title);
        useApp.getState().setStatus("Recording the mix…");
      } catch (e) {
        set({ error: e instanceof Error ? e.message : String(e) });
      }
    },

    stop: async () => {
      if (!get().recording) return null;
      const eng = getEngine();
      await eng.stopRecording();
      await chain;
      set({ recording: false, since: null });
      try {
        const done = await api.recordStop(get().entries);
        set({ last: done });
        const min = Math.floor(done.seconds / 60);
        const saved = `Saved ${min}:${String(Math.floor(done.seconds % 60)).padStart(2, "0")} of mix to ${done.wav}`;
        const say = useApp.getState().setStatus;
        say(`${saved} (tracklist alongside). Making the MP3…`);
        // The WAV is safe already: the MP3 takes up to a minute, and nothing waits for it.
        const mp3 = drawCover(done.seconds).catch((e) => console.warn("no mix cover", e)).then(() => api.recordMp3()).then(
          () => say(`${saved}, with an MP3 (its cover, a chapter per song) and the tracklist.`),
          (e) => say(`${saved} (tracklist alongside). No MP3: ${e instanceof Error ? e.message : String(e)}`),
        );
        set({ mp3 });
        return done;
      } catch (e) {
        set({ error: e instanceof Error ? e.message : String(e) });
        return null;
      }
    },

    noteTrack: (artist, title, how = null) => {
      const s = get();
      if (!s.recording || s.since === null) return;
      const prev = s.entries.at(-1);
      if (prev && prev.artist === artist && prev.title === title) return;
      const at = Math.max(0, getEngine().ctx.currentTime - s.since);
      set({ entries: [...s.entries, { at, artist, title, how }] });
    },
  };
});
