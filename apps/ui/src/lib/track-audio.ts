// Loads a library track for a deck: analysis, audio and (if separated) the
// vocal and drum stems, all in parallel. With stems the deck gets the 4- or
// 6-channel stem buffer (see packages/engine/src/stems.ts); a missing or
// unreadable stem is never an error, the track just plays without that control.

import { freeBuffer, freeChannels, type LoadedTrack, normGain, prepareTrack, setWaveform, writeChannels } from "@selecta/engine";
import { api, readAudio } from "./api";
import { getEngine } from "./store";

export async function loadTrackAudio(t: { id: string; path: string; artist: string; title: string }): Promise<LoadedTrack> {
  const eng = getEngine();
  const vocalBytes = api
    .trackVocals(t.id)
    .then((p) => (p ? readAudio(p) : null))
    .catch(() => null);
  const drumBytes = api
    .trackDrums(t.id)
    .then((p) => (p ? readAudio(p) : null))
    .catch(() => null);
  const [raw, bytes] = await Promise.all([api.analysis(t.id), readAudio(t.path)]);
  const [buffer, vb, db] = await Promise.all([eng.decode(bytes), vocalBytes, drumBytes]);
  let vocals: AudioBuffer | null = null;
  if (vb) vocals = await eng.decode(vb).catch((e) => (console.warn("vocal stem unreadable, playing without stems:", e), null));
  let drums: AudioBuffer | null = null;
  if (vocals && db) drums = await eng.decode(db).catch((e) => (console.warn("drum stem unreadable, playing without it:", e), null));
  // Measured on the audio that will actually play (see engine/loudness.ts)
  // and combined with its stem in a worker: this runs while the current
  // track is mixing, and doing it here froze the decks for 200-300 ms.
  const p = await prepareTrack(buffer, vocals, drums);
  const analysis = { ...raw, loudness: p.lufs, peakDb: p.peakDb, gainDb: normGain(p.lufs, p.peakDb) };
  let out = buffer;
  if (p.stems) {
    out = eng.ctx.createBuffer(p.stems.length, buffer.length, buffer.sampleRate);
    await writeChannels(out, p.stems);
    // All four were only copied from: a good 700 MB a song.
    freeChannels(p.stems);
    for (const b of [buffer, vocals, drums]) freeBuffer(b);
  }
  setWaveform(out, p.wave);
  return { id: t.id, artist: t.artist, title: t.title, analysis, buffer: out, ...(p.voxLufs !== undefined ? { voxLufs: p.voxLufs } : {}) };
}
