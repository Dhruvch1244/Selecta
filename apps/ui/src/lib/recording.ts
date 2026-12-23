// Recording the set: the engine taps the limited mix, this streams it to the
// backend (a WAV in "Selecta Recordings") and builds the tracklist from what
// actually played: a set's handovers, or tracks started by hand.

import { create } from "zustand";
import { api, type RecordingDone, type TracklistEntry } from "./api";
import { getEngine, useApp } from "./store";

interface RecordingState {
  recording: boolean;
  /** Context time the recording started (for the elapsed clock). */
  since: number | null;
  entries: TracklistEntry[];
  last: RecordingDone | null;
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

  return {
    recording: false,
    since: null,
    entries: [],
    last: null,
    error: null,

    start: async (title = "Live set") => {
      if (get().recording) return;
      const eng = getEngine();
      try {
        await api.recordStart(title, stamp(), eng.ctx.sampleRate);
        failed = false;
        await eng.startRecording((pcm) => {
          chain = chain.then(() => api.recordChunk(pcm)).catch((e) => {
            if (!failed) set({ error: `Recording stopped writing: ${e instanceof Error ? e.message : String(e)}` });
            failed = true;
          });
        });
        set({ recording: true, since: eng.recordingSince, entries: [], error: null });
        // Whatever is already playing opens the tracklist.
        const lead = Object.values(useApp.getState().decks).find((d) => d.playing && d.trackId);
        if (lead) get().noteTrack(lead.artist, lead.title);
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
        api.recordMp3().then(
          () => say(`${saved}, with an MP3 (a chapter per song) and the tracklist.`),
          (e) => say(`${saved} (tracklist alongside). No MP3: ${e instanceof Error ? e.message : String(e)}`),
        );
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
