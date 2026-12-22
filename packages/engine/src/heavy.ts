// The heavy sample-crunching a track needs before it can play, as plain
// functions on channel arrays: they run in a Web Worker (`audio-worker.ts`,
// through `offload.ts`) so that preparing the next track never stalls the
// decks' animation, and are unit-tested here without one.

import { type ChopStyle, findHook, pattern, renderChops } from "./chops";
import { measureLoudness } from "./loudness";
import { buildStemChannels } from "./stems";
import { computeWaveform, type Waveform } from "./waveform";

export interface PrepareIn {
  sampleRate: number;
  /** The decoded track, 1 or 2 channels. */
  full: Float32Array[];
  /** Its decoded vocal stem, if separated. */
  vocals: Float32Array[] | null;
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
export function prepareAudio({ sampleRate, full, vocals }: PrepareIn): PrepareOut {
  const { lufs, peakDb } = measureLoudness(source(full, sampleRate));
  const stems = vocals ? buildStemChannels(full, vocals).channels : null;
  const voxLufs = stems ? measureLoudness(source(stems.slice(2), sampleRate)).lufs : undefined;
  return { lufs, peakDb, stems, wave: computeWaveform(stems ?? full, sampleRate), ...(voxLufs !== undefined ? { voxLufs } : {}) };
}

export interface ChopsIn {
  sampleRate: number;
  /** The four stem channels around the hook. */
  channels: Float32Array[];
  /** Where to look for the hook word (seconds into `channels`). */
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
}

/** The hook of a vocal as a chop rhythm, or null when nobody clearly sings one. */
export function chopHook({ sampleRate, channels, from, to, beat, style, bars, seed }: ChopsIn): ChopsOut | null {
  const [l, r] = [channels[2]!, channels[3]!];
  const mono = l.map((x, i) => 0.5 * (x + r[i]!));
  const hook = findHook(mono, sampleRate, from, to, beat);
  if (!hook) return null;
  const src = { ...source(channels, sampleRate), length: l.length };
  const out = renderChops(src, hook, pattern(style, bars, seed), beat, bars);
  return { channels: out, ...measureLoudness(source(out.slice(2), sampleRate)) };
}
