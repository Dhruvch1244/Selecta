// High-resolution display waveform from decoded audio: 100 columns per second,
// peak plus low/high band energy via one-pole filters. Computed once per
// buffer and cached, so drawing is a plain array lookup per pixel.
//
// A set computes it while preparing the next track (`waveformAsync`, in
// small slices between frames). It used to run inside `Deck.load`, i.e. at
// the start of every transition, where a 5-minute 4-channel stem track
// stalled the main thread for ~50-100 ms and the decks visibly hitched.

import { runSliced, runSync } from "./loudness";

export interface Waveform {
  fps: number;
  peak: Float32Array;
  low: Float32Array;
  high: Float32Array;
}

function* waveformSteps(channels: Float32Array[], sampleRate: number, fps: number): Generator<void, Waveform> {
  const a = channels[0] ?? new Float32Array(0);
  const b = channels[1] ?? a;
  // Stem buffers (see stems.ts) carry instrumental + vocals; the display shows their sum, the track.
  const c = channels[2];
  const d = channels[3] ?? c;
  const e = channels[4];
  const f = channels[5] ?? e;
  const per = Math.max(1, Math.floor(sampleRate / fps));
  const n = Math.floor(a.length / per);
  const peak = new Float32Array(n);
  const low = new Float32Array(n);
  const high = new Float32Array(n);
  const kL = 1 - Math.exp((-2 * Math.PI * 180) / sampleRate);
  const kH = 1 - Math.exp((-2 * Math.PI * 3000) / sampleRate);
  let lp = 0;
  let lp2 = 0;
  for (let i = 0, j = 0; i < n; i++) {
    let pk = 0;
    let el = 0;
    let eh = 0;
    for (let k = 0; k < per; k++, j++) {
      let x = 0.5 * ((a[j] ?? 0) + (b[j] ?? 0));
      if (c && d) x += 0.5 * ((c[j] ?? 0) + (d[j] ?? 0));
      if (e && f) x += 0.5 * ((e[j] ?? 0) + (f[j] ?? 0));
      lp += kL * (x - lp);
      lp2 += kH * (x - lp2);
      const h = x - lp2;
      const ax = x < 0 ? -x : x;
      if (ax > pk) pk = ax;
      el += lp * lp;
      eh += h * h;
    }
    peak[i] = pk;
    low[i] = Math.sqrt(el / per);
    high[i] = Math.sqrt(eh / per);
    if (i % 200 === 199) yield;
  }
  for (const arr of [peak, low, high]) {
    let m = 1e-6;
    for (const v of arr) if (v > m) m = v;
    for (let i = 0; i < arr.length; i++) arr[i] = (arr[i] ?? 0) / m;
  }
  return { fps, peak, low, high };
}

export function computeWaveform(channels: Float32Array[], sampleRate: number, fps = 100): Waveform {
  return runSync(waveformSteps(channels, sampleRate, fps));
}

const cache = new WeakMap<AudioBuffer, Waveform | Promise<Waveform>>();
const chans = (buf: AudioBuffer) => Array.from({ length: Math.min(6, buf.numberOfChannels) }, (_, i) => buf.getChannelData(i));

/** Use an already computed waveform for `buf` (the audio worker's, or the one it had before a pitch shift). */
export function setWaveform(buf: AudioBuffer, w: Waveform): void {
  cache.set(buf, w);
}

/** The buffer's waveform, computed in slices (cached; `waveformOf` then returns it at once). */
export function waveformAsync(buf: AudioBuffer): Promise<Waveform> {
  const got = cache.get(buf);
  if (got) return Promise.resolve(got);
  const p = runSliced(waveformSteps(chans(buf), buf.sampleRate, 100)).then((w) => {
    cache.set(buf, w);
    return w;
  });
  cache.set(buf, p);
  return p;
}

/** The buffer's waveform: cached if prepared, else computed now (fine for short loop buffers). */
export function waveformOf(buf: AudioBuffer): Waveform {
  const got = cache.get(buf);
  if (got && !(got instanceof Promise)) return got;
  const w = computeWaveform(chans(buf), buf.sampleRate);
  cache.set(buf, w);
  return w;
}
