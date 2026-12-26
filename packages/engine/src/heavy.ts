// The heavy sample-crunching a track needs before it can play, as plain
// functions on channel arrays: they run in a Web Worker (`audio-worker.ts`,
// through `offload.ts`) so that preparing the next track never stalls the
// decks' animation, and are unit-tested here without one.

import { barPattern, type ChopStyle, drumPattern, echoStep, findHook, findPhrase, type Hit, lineBuild, linePattern, longestHole, pattern, renderChops, ringOn, sungPattern } from "./chops";
import { dryVoice } from "./dry";
import { measureLoudness } from "./loudness";
import { buildStemChannels } from "./stems";
import { computeWaveform, type Waveform } from "./waveform";

export interface PrepareIn {
  sampleRate: number;
  /** The decoded track, 1 or 2 channels. */
  full: Float32Array[];
  /** Its decoded vocal stem, if separated. */
  vocals: Float32Array[] | null;
  /** The drum stem, when the track has one. */
  drums?: Float32Array[] | null;
}
export interface PrepareOut {
  lufs: number;
  peakDb: number;
  /** Loudness of the vocal stem alone. */
  voxLufs?: number;
  /** Instrumental L/R + vocals L/R, when there is a stem. */
  stems: Float32Array[] | null;
  wave: Waveform;
}

const source = (chs: Float32Array[], sampleRate: number) => ({ numberOfChannels: chs.length, sampleRate, getChannelData: (c: number) => chs[c]! });

/** Everything measured and derived from a track's audio, in one go. */
export function prepareAudio({ sampleRate, full, vocals, drums }: PrepareIn): PrepareOut {
  const { lufs, peakDb } = measureLoudness(source(full, sampleRate));
  const stems = vocals ? buildStemChannels(full, vocals, drums).channels : null;
  const voxLufs = stems ? measureLoudness(source(stems.slice(2, 4), sampleRate)).lufs : undefined;
  return { lufs, peakDb, stems, wave: computeWaveform(stems ?? full, sampleRate), ...(voxLufs !== undefined ? { voxLufs } : {}) };
}

export interface ChopsIn {
  sampleRate: number;
  /** The four stem channels around the hook. */
  channels: Float32Array[];
  /** Where to look for the hook (seconds into `channels`); starts on a downbeat. */
  from: number;
  to: number;
  /** A beat of the rhythm, in source seconds. */
  beat: number;
  style: ChopStyle;
  bars: number;
  /** This layer's own rhythm (see `pattern`). */
  seed: number;
}
export interface ChopsOut {
  channels: Float32Array[];
  /** Loudness and peak of the chopped vocal alone. */
  lufs: number;
  peakDb: number;
  /** What was played: the song's line, or chops of its hook word. */
  kind: string;
}

/** The hook of a vocal as a chop rhythm, or null when nobody clearly sings one. */
export function chopHook({ sampleRate, channels, from, to, beat, style, bars, seed }: ChopsIn): ChopsOut | null {
  // The song's own room and delay come off first: every cut would repeat them.
  const [l, r] = dryVoice(channels[2]!, channels[3]!, sampleRate);
  const mono = l.map((x, i) => 0.5 * (x + r[i]!));
  const src = { ...source([channels[0]!, channels[1]!, l, r, ...channels.slice(4)], sampleRate), length: l.length };
  // On a drop it is the singer, not a sample: the passage as it was sung.
  if (style === "sung") {
    const out = renderChops(src, [{ at: from, score: 1 }], sungPattern(bars, Math.max(4, Math.round((to - from) / beat))), beat, bars);
    const level = measureLoudness(source(out.slice(2, 4), sampleRate));
    return level.lufs > -45 ? { channels: out, ...level, kind: "as sung" } : null;
  }
  const hook = findHook(mono, sampleRate, from, to, beat);
  // The song's own line ("go back", "push the tempo") whenever one clearly
  // repeats: words people can sing along to. Chops of the hook word are for
  // songs without one.
  const line = findPhrase(mono, sampleRate, from, to, beat);
  const useLine = line !== null;
  if (!hook && !useLine) return null;
  const slices = useLine ? [line, ...(hook ?? [])] : hook!;
  // Fast tempos are phrased half-time (DnB vocals ride two beats as one):
  // word chops and builds count in double beats there. At 175 BPM a 1/2-beat
  // chop is 171 ms and a 1/8 is 43 ms: blips nobody can make out.
  const half = beat < 0.4 && bars % 2 === 0;
  const [cb, cbars] = half ? [2 * beat, bars / 2] : [beat, bars];
  let hits: Hit[];
  let unit = beat;
  // Where in its bar the line was sung (`from` is a downbeat), in beats of `u`.
  const phase = (u: number) => ((((line!.at + 0.008 - from) / u) % 4) + 4) % 4;
  // (A word on its own is let run too: whatever the singer sang after it.)
  /** `n` bars of whole-bar loops, a beat being `u` seconds. */
  const loops = (n: number, u: number) => {
    const k = beat / u;
    return line && barPattern(n, seed, { P: line.beats * k, phase: phase(u), words: line.words.map((w) => w * k), gaps: line.gaps.map((w) => w * k), on: line.on * k, room: line.room * k }, u < 0.4);
  };
  // (A singer who rests in the middle of it leaves the loop empty: over three beats, it is played by hand.)
  const tried = style === "bars" ? loops(bars, beat) : null;
  const round = tried && longestHole(renderChops(src, slices, tried, beat, bars)[2]!, sampleRate) <= 3 * beat ? tried : null;
  if (round) hits = round;
  else if (style === "drums" || style === "bars") hits = useLine ? drumPattern(bars, seed, line.beats, phase(beat), beat < 0.4, line.words, line.on) : drumPattern(bars, seed, 3.5, (((hook![0]!.at + 0.008 - from) / beat) % 4 + 4) % 4, beat < 0.4);
  else if (useLine && style !== "build") hits = linePattern(style, bars, seed, line.beats, phase(beat), beat < 0.4, line.words);
  else if (useLine) [hits, unit] = [lineBuild(cbars, seed, line.beats * (beat / cb), phase(cb), line.words.map((w) => w * (beat / cb)), (n) => loops(n, cb)), cb];
  else [hits, unit] = [pattern(style, cbars, seed), cb];
  const out = renderChops(src, slices, hits, unit, unit === beat ? bars : cbars);
  // Between the words, and on to the next one, they echo on the beat. (Not in
  // a build: its last half beat is empty for the drop.)
  if (style === "call" || style === "bounce") ringOn(out, sampleRate, hits, unit, echoStep(beat));
  return { channels: out, ...measureLoudness(source(out.slice(2, 4), sampleRate)), kind: round ? `whole bars, ${phase(beat).toFixed(2)} beats in` : useLine ? `line of ${line.beats} beats, ${phase(beat).toFixed(2)} into its bar` : "chops" };
}

export interface WordIn {
  sampleRate: number;
  /** The singer alone, one channel; looked for between `from` and `to` (seconds into it). */
  voice: Float32Array;
  from: number;
  to: number;
  beat: number;
}

/** Where the clearest word starts (seconds), or null where nobody clearly sings. */
export const loopWord = ({ sampleRate, voice, from, to, beat }: WordIn): number | null => findHook(voice, sampleRate, from, to, beat)?.[0]?.at ?? null;
