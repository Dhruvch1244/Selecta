// How loud a moment of a track is, and what is left of it above a high-pass:
// a build that thins a song out has to know how much it takes away. A
// roll tightening into a drop faded 15-25 dB on a real library, and a bass
// cut on a song that is mostly sub was a second of silence.

import type { ChannelBuffer } from "./loop";

export interface Level {
  rms: number;
  peak: number;
}

/**
 * Level of `secs` seconds from `from`, all channels mixed (stems add up to the song), above `hz`.
 * `unsung`: without the voice, where the track has it apart (channels 2 and 3).
 */
export function levelOf(src: ChannelBuffer, from: number, secs: number, hz = 0, unsung = false): Level {
  return above(mixOf(src, from, secs, unsung), src.sampleRate, hz);
}

/** The song's level, and what a high-pass at `hz` leaves of it (`unsung`: without the voice). */
export function thinned(src: ChannelBuffer, from: number, secs: number, hz: number, unsung = false): [full: Level, left: Level] {
  const mix = mixOf(src, from, secs, false);
  return [above(mix, src.sampleRate, 0), above(unsung ? mixOf(src, from, secs, true) : mix, src.sampleRate, hz)];
}

function mixOf(src: ChannelBuffer, from: number, secs: number, unsung: boolean): Float32Array {
  const sr = src.sampleRate;
  const a = Math.min(src.length, Math.max(0, Math.round(from * sr)));
  const b = Math.min(src.length, Math.max(a, Math.round((from + secs) * sr)));
  const mix = new Float32Array(b - a);
  // Pairs of channels: half of each is the mono of its stem.
  const scale = src.numberOfChannels > 1 ? 0.5 : 1;
  for (let c = 0; c < src.numberOfChannels; c++) {
    if (unsung && src.numberOfChannels >= 4 && (c === 2 || c === 3)) continue;
    const d = src.getChannelData(c);
    for (let i = a; i < b; i++) mix[i - a]! += d[i]! * scale;
  }
  return mix;
}

function above(mix: Float32Array, sr: number, hz: number): Level {
  if (!mix.length) return { rms: 0, peak: 0 };
  // Butterworth high-pass, second order.
  const w = (2 * Math.PI * Math.max(hz, 1)) / sr;
  const alpha = Math.sin(w) / Math.SQRT2;
  const cos = Math.cos(w);
  const a0 = 1 + alpha;
  const [b0, a1, a2] = [(1 + cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0];
  // (From where the audio is: starting at 0 is a click of its own.)
  // (Plain variables: swapping them as arrays made this loop most of a 260 ms freeze.)
  let x1 = mix[0]!;
  let x2 = x1;
  let y1 = 0;
  let y2 = 0;
  let sum = 0;
  let peak = 0;
  for (let i = 0; i < mix.length; i++) {
    const x = mix[i]!;
    let y = x;
    if (hz > 0) {
      y = b0 * (x - 2 * x1 + x2) - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
    }
    sum += y * y;
    const m = y < 0 ? -y : y;
    if (m > peak) peak = m;
  }
  return { rms: Math.sqrt(sum / mix.length), peak };
}

/** 12 dB: past it a roll lifts hiss, not the song. */
const MOST = 4;

/** Gain that brings `now` to 3 dB under `ref`, never turning down and never over `ref`'s peaks. */
export function makeup(ref: Level, now: Level): number {
  if (now.rms <= 1e-5 || now.peak <= 1e-5) return 1;
  return Math.max(1, Math.min(MOST, (ref.rms * Math.SQRT1_2) / now.rms, ref.peak / now.peak));
}

/** What a bass cut leaves at least: the song 9 dB down. */
const LEFT = 0.35;

/** How far to turn the low band down (gain, 0 = kill), given the song and the song without it. */
export function bassCutGain(full: Level, without: Level): number {
  if (full.rms <= 1e-5) return 0;
  const high = without.rms / full.rms;
  if (high >= LEFT) return 0;
  return Math.sqrt((LEFT * LEFT - high * high) / (1 - high * high));
}
