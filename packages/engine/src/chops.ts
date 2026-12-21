// Vocal chops: the one word people remember, played like an instrument.
//
// Looping a whole sung phrase over another track sounds like a stuck record:
// it is as busy as a second song and says nothing new after the first pass.
// What works is what a producer does with a sampler: find the hook word, let
// the line be heard once, then retrigger its first beat, half beat and
// quarter in a rhythm, with gaps so the host track breathes.
//
// Pure functions on sample arrays (unit-tested); the conductor renders the
// result a track ahead and plays it like any loop.

import type { ChannelBuffer } from "./loop";

export interface Slice {
  /** Where the word starts in the source (seconds). */
  at: number;
  /** 0..1: how much it stands out as the hook. */
  score: number;
}

/** One retrigger: `src` 0 is the hook word, 1 the answer; times in beats. */
export interface Hit {
  at: number;
  len: number;
  src: 0 | 1;
}

export type ChopStyle = "call" | "bounce" | "build";

const HOP = 0.005;
const BANDS = [300, 800, 2000, 5000];

/** Band envelopes of the vocal at 200 fps (enough to compare words without an FFT), and the overall level in dB. */
function envelopes(v: Float32Array, sr: number): { bands: Float32Array[]; db: Float32Array } {
  const hop = Math.max(1, Math.round(HOP * sr));
  const n = Math.floor(v.length / hop);
  const bands = BANDS.map(() => new Float32Array(n));
  const db = new Float32Array(n);
  const k = BANDS.map((f) => 1 - Math.exp((-2 * Math.PI * f) / sr));
  const lp = BANDS.map(() => 0);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    const e = [0, 0, 0, 0];
    for (let j = i * hop; j < (i + 1) * hop; j++) {
      const x = v[j] ?? 0;
      sum += x * x;
      let below = 0;
      for (let b = 0; b < BANDS.length; b++) {
        lp[b]! += k[b]! * (x - lp[b]!);
        const y = lp[b]! - below;
        below = lp[b]!;
        e[b]! += y * y;
      }
    }
    db[i] = 10 * Math.log10(sum / hop + 1e-10);
    for (let b = 0; b < BANDS.length; b++) bands[b]![i] = Math.sqrt(e[b]! / hop);
  }
  return { bands, db };
}

/**
 * The hook word and an answer to it, from a vocal between `from` and `to`
 * (seconds), for a beat of `beat` seconds. A hook word starts clearly, is
 * held for most of a beat, and comes back: repetition counts most, because
 * the part of a song that repeats is the part people know.
 * Null when nobody clearly sings there (stem bleed, breaths, mumbling).
 */
export function findHook(v: Float32Array, sr: number, from: number, to: number, beat: number): [Slice, Slice] | null {
  const { bands, db } = envelopes(v, sr);
  const f = (sec: number) => Math.round(sec / HOP);
  const [i0, i1] = [Math.max(6, f(from)), Math.min(db.length - f(beat) - 1, f(to - beat))];
  if (i1 <= i0) return null;
  const sorted = Float32Array.from(db.subarray(i0, i1)).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)]!;
  if (loud < -38) return null;
  // Word starts: the level rises at least 7 dB within 40 ms, up to near the loud parts.
  const starts: { i: number; rise: number }[] = [];
  for (let i = i0; i < i1; i++) {
    const rise = Math.max(db[i + 4]!, db[i + 6]!) - Math.max(loud - 40, db[i - 2]!);
    const last = starts.at(-1);
    if (rise < 7 || db[i + 6]! < loud - 14) continue;
    if (last && i - last.i < 24) {
      if (rise > last.rise) Object.assign(last, { i, rise });
    } else starts.push({ i, rise });
  }
  if (!starts.length) return null;
  // What each word sounds like over its first half beat: 4 bands x 12 steps.
  const span = f(beat / 2);
  const shape = (i: number): number[] => {
    const o: number[] = [];
    for (const b of bands) {
      for (let s = 0; s < 12; s++) {
        let m = 0;
        const [a, z] = [i + Math.floor((s * span) / 12), i + Math.floor(((s + 1) * span) / 12)];
        for (let q = a; q < z; q++) m += b[q] ?? 0;
        o.push(m / Math.max(1, z - a));
      }
    }
    return o.map((x) => Math.log(x + 1e-4));
  };
  // Compared against the average word: raw, every word looks alike (all of
  // them start loud and fade; on real stems they all scored ~0.95).
  const raw = starts.map((s) => shape(s.i));
  const mean = raw[0]!.map((_, k) => raw.reduce((x, r) => x + r[k]!, 0) / raw.length);
  const shapes = raw.map((r) => {
    const c = r.map((x, k) => x - mean[k]!);
    const norm = Math.hypot(...c) || 1;
    return c.map((x) => x / norm);
  });
  const sim = (a: number, b: number) => shapes[a]!.reduce((x, y, k) => x + y * shapes[b]![k]!, 0);
  const one = f(beat);
  const scored = starts.map((s, a) => {
    let held = 0;
    for (let q = s.i + 2; q < s.i + one; q++) if (db[q]! > loud - 14) held++;
    const again = starts.map((_, b) => (Math.abs(starts[b]!.i - s.i) >= one ? sim(a, b) : 0)).sort((x, y) => y - x);
    const repeats = Math.max(0, ((again[0] ?? 0) + (again[1] ?? 0)) / 2);
    return { a, score: 0.45 * repeats + 0.35 * (held / one) + 0.2 * Math.min(1, s.rise / 20) };
  });
  scored.sort((x, y) => y.score - x.score);
  const main = scored[0]!;
  if (main.score < 0.3) return null;
  // The answer: another strong word that doesn't sound the same.
  const alt = scored.find((s) => s !== main && Math.abs(starts[s.a]!.i - starts[main.a]!.i) >= one && sim(s.a, main.a) < 0.4) ?? main;
  // A hair before the rise, so the consonant isn't clipped.
  const slice = (s: { a: number; score: number }): Slice => ({ at: Math.max(0, starts[s.a]!.i * HOP - 0.008), score: s.score });
  return [slice(main), slice(alt)];
}

const run = (from: number, n: number, len: number, src: 0 | 1 = 0): Hit[] => Array.from({ length: n }, (_, i) => ({ at: from + i * len, len, src }));
const h = (at: number, len: number, src: 0 | 1 = 0): Hit => ({ at, len, src });

/** 8 bars each: the line once, then chops of it; every other half bar or so is left empty. */
const PATTERNS: Record<"call" | "bounce", Hit[][]> = {
  call: [
    [h(0, 4)],
    [...run(0, 4, 0.5)],
    [h(0, 1), h(1.5, 0.5), h(3, 1, 1)],
    [...run(0, 2, 0.5), ...run(2, 4, 0.25)],
    [h(0, 2), h(3, 0.5), h(3.5, 0.5)],
    [...run(0, 4, 0.5)],
    [h(0, 0.5), h(0.75, 0.5), h(1.5, 0.5), h(3, 1, 1)],
    [...run(0, 4, 0.5), ...run(2, 4, 0.25)],
  ],
  bounce: [
    [h(0, 0.5), h(0.75, 0.5), h(1.5, 0.5)],
    [h(0, 0.5), h(0.75, 0.5), h(1.5, 0.5), h(2.5, 0.5, 1), h(3, 1, 1)],
    [h(0, 0.5), h(0.75, 0.5), h(1.5, 0.5)],
    [h(0, 3)],
    [h(0, 0.5), h(0.75, 0.5), h(1.5, 0.5)],
    [...run(0, 2, 0.5, 1), h(2, 0.5), h(2.75, 0.5)],
    [h(0, 0.5), h(0.75, 0.5), h(1.5, 0.5), h(3, 0.5), h(3.5, 0.5)],
    [...run(0, 2, 0.5), ...run(1, 4, 0.25), ...run(2, 8, 0.125)],
  ],
};

/** Into a drop: 1 beat, 1/2, 1/4, then 1/8, with the last half beat empty so the drop hits out of silence. */
const TIGHTEN: Hit[][] = [
  run(0, 4, 1),
  run(0, 8, 0.5),
  [...run(0, 4, 0.5), ...run(2, 8, 0.25)],
  [...run(0, 8, 0.25), ...run(2, 12, 0.125)],
];

/** The chop rhythm for `bars` bars. */
export function pattern(style: ChopStyle, bars: number): Hit[] {
  const at = (b: number, hits: Hit[]) => hits.map((x) => ({ ...x, at: x.at + 4 * b }));
  if (style !== "build") return Array.from({ length: bars }, (_, b) => at(b, PATTERNS[style][b % 8]!)).flat();
  const tail = Math.min(bars, TIGHTEN.length);
  const lead = bars - tail;
  return Array.from({ length: bars }, (_, b) => {
    if (b >= lead) return at(b, TIGHTEN[TIGHTEN.length - tail + b - lead]!);
    // Before it tightens: the line, then room, then its first word.
    return at(b, b % 2 === 0 ? [h(0, 4)] : [h(0, 1), h(1.5, 0.5)]);
  }).flat();
}

/** Render a chop rhythm from every channel of `src`; `beat` is one beat of the rhythm in source seconds. */
export function renderChops(src: ChannelBuffer, slices: readonly [Slice, Slice], hits: readonly Hit[], beat: number, bars: number): Float32Array[] {
  const sr = src.sampleRate;
  const n = Math.ceil(bars * 4 * beat * sr);
  const inn = Math.round(0.003 * sr);
  return Array.from({ length: src.numberOfChannels }, (_, c) => {
    const d = src.getChannelData(c);
    const o = new Float32Array(n);
    for (const x of hits) {
      const p = Math.round(x.at * beat * sr);
      const s = Math.round(slices[x.src].at * sr);
      // A little short of its slot: the gap is what makes it a chop.
      const len = Math.min(Math.round(x.len * beat * sr * 0.94), n - p, d.length - s);
      const out = Math.min(Math.round(0.018 * sr), Math.floor(len / 4));
      for (let i = 0; i < len; i++) o[p + i]! += (d[s + i] ?? 0) * Math.min(1, i / inn, (len - 1 - i) / out);
    }
    return o;
  });
}
