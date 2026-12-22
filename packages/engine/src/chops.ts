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
import { type Rng, rng } from "./rng";

export interface Slice {
  /** Where the word starts in the source (seconds). */
  at: number;
  /** 0..1: how much it stands out as the hook. */
  score: number;
}

/**
 * One retrigger, times in beats. `src` picks the word: 0 is the hook, 1 its
 * answer, 2 and 3 other strong words (fewer found: counted round). `rate` 2
 * plays it an octave up (still in key), `gain` accents it.
 */
export interface Hit {
  at: number;
  len: number;
  src: number;
  rate?: 1 | 2;
  gain?: number;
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
 * Up to four words, the hook first, then the answer and two more that sound
 * different from both: a chop with only one word to play gets old fast.
 * Null when nobody clearly sings there (stem bleed, breaths, mumbling).
 */
export function findHook(v: Float32Array, sr: number, from: number, to: number, beat: number): Slice[] | null {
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
  // The others: strong words a beat from those chosen that don't sound the same.
  const picked = [main];
  for (const s of scored) {
    if (picked.length >= 4 || s.score < 0.22) break;
    if (picked.every((p) => Math.abs(starts[s.a]!.i - starts[p.a]!.i) >= one && sim(s.a, p.a) < 0.4)) picked.push(s);
  }
  // A hair before the rise, so the consonant isn't clipped.
  const slice = (s: { a: number; score: number }): Slice => ({ at: Math.max(0, starts[s.a]!.i * HOP - 0.008), score: s.score });
  return picked.map(slice);
}

const h = (at: number, len: number, src = 0, rate: 1 | 2 = 1): Hit => (rate === 2 ? { at, len, src, rate } : { at, len, src });
const run = (from: number, n: number, len: number, src = 0, rate: 1 | 2 = 1): Hit[] => Array.from({ length: n }, (_, i) => h(from + i * len, len, src, rate));

/** A one-bar rhythm, for a main word `a` and another word `b`. */
type Cell = (a: number, b: number) => Hit[];

/**
 * The rhythms a producer plays on a sampler, one bar each. Every one
 * leaves at least a beat of room for the host track. (Two fixed 8-bar
 * tables played every chop the same way: "same pattern all the time".)
 */
const CELLS: Cell[] = [
  (a, b) => [h(0, 2, a), h(3, 0.5, b)],
  (a) => run(0, 4, 0.5, a),
  (a) => [h(0, 0.5, a), h(0.75, 0.5, a), h(1.5, 0.5, a)],
  (a, b) => [h(0, 0.75, a), h(0.75, 0.75, a), h(1.5, 0.5, a), h(3, 0.5, b)],
  (a, b) => [h(0, 1, a), h(2, 1, b)],
  (a, b) => [h(0.5, 0.5, a), h(1.5, 0.5, a), h(2.5, 0.5, b), h(3.5, 0.5, a)],
  (a, b) => [h(0, 1, a), ...run(2, 3, 1 / 3, b)],
  (a, b) => [h(0, 1.5, a), h(1.5, 0.5, a), h(2.5, 0.5, b)],
  (a, b) => [h(0, 0.5, a), h(1, 0.5, a, 2), h(1.5, 0.5, a, 2), h(3, 0.5, b)],
  (a, b) => [h(0, 0.75, a), h(1.5, 0.75, a), h(3, 0.75, b)],
  (a, b) => [h(0, 0.5, a), h(0.5, 0.5, b), h(2, 0.5, a), h(2.5, 0.5, b)],
  (a) => [h(0, 0.25, a), h(0.25, 0.25, a), h(0.5, 1, a), h(2.5, 0.5, a, 2)],
];

/** Sparse bars: the hook once, and room. */
const RESTS: Cell[] = [(a) => [h(0, 1, a)], (a, b) => [h(0, 0.5, a), h(2, 0.5, b)], (_a, b) => [h(1, 1, b)]];

/** Busy bars that end a 4-bar phrase and lead back to its start. */
const FILLS: Cell[] = [
  (a) => [...run(0, 2, 0.5, a), ...run(2, 4, 0.25, a)],
  (a) => [...run(0, 4, 0.25, a), ...run(2, 4, 0.25, a, 2)],
  (a, b) => [...run(0, 6, 1 / 3, a), h(3, 0.75, b)],
  (a, b) => [h(0, 0.5, a), h(0.5, 0.5, b), h(1, 0.5, a), h(1.5, 0.5, b), ...run(2, 8, 0.25, a)],
  (a) => [...run(0, 4, 0.5, a), ...run(2, 8, 0.125, a, 2)],
  (a, b) => [h(0, 1, b), ...run(1, 4, 0.25, a), ...run(2.5, 4, 0.125, a)],
];

/**
 * 8-bar shapes. L: the line itself; A, B, C: rhythms; a: A an octave up;
 * b: B with its words swapped; R: a rest bar; F, G: fills.
 */
const FORMS: Record<"call" | "bounce", [string, number][]> = {
  call: [["LAAFLBBG", 2], ["LABFRAaG", 2], ["LRAFLRBG", 1.5], ["LAAFBAaG", 1.5], ["ARAFARBG", 1]],
  bounce: [["AABFAACG", 2], ["ABAbABCG", 2], ["AaAFBbBG", 1.5], ["ARAFAaBG", 1.5], ["LABFAABG", 1]],
};

const octave = (hits: Hit[]): Hit[] => hits.map((x) => (x.len <= 1 ? { ...x, rate: 2 as const } : x));

/** Accents: the one loudest, beats next, off-beats softer, like fingers on pads. */
function accent(x: Hit): Hit {
  const inBar = x.at % 4;
  const gain = inBar < 1e-6 ? 1 : Math.abs(inBar - Math.round(inBar)) < 1e-6 ? 0.92 : 0.8;
  return gain === 1 ? x : { ...x, gain };
}

const covered = (hits: Hit[]) => hits.reduce((s, x) => s + x.len, 0);

/** 8 bars of chops in `style`, different for each seed. */
function phrase(style: "call" | "bounce", r: Rng, words: [number, number, number]): Hit[][] {
  const [w0, w1, w2] = words;
  const form = r.pick(FORMS[style].map((f) => f[0]), FORMS[style].map((f) => f[1]));
  const pool = [...CELLS];
  const take = (): Cell => pool.splice(Math.floor(r.next() * pool.length), 1)[0]!;
  const [A, B, C] = [take(), take(), take()];
  const fills = [...FILLS];
  const fill = (): Cell => fills.splice(Math.floor(r.next() * fills.length), 1)[0]!;
  const [F, G] = [fill(), fill()];
  const rest = r.pick(RESTS);
  const bars = [...form].map((c): Hit[] => {
    switch (c) {
      case "L": return [h(0, 4, w0)];
      case "A": return A(w0, w1);
      case "a": return octave(A(w0, w1));
      case "B": return B(w0, w2);
      case "b": return B(w2, w0);
      case "C": return C(w1, w0);
      case "R": return rest(w0, w1);
      case "F": return F(w0, w1);
      default: return G(w0, w2);
    }
  });
  // Leave the host room: thin the busiest bars until under 70% is chopped.
  const thinned = new Set<number>();
  while (covered(bars.flat()) > 0.7 * 32) {
    let i = -1;
    bars.forEach((b, k) => {
      if (!thinned.has(k) && form[k] !== "G" && (i < 0 || covered(b) > covered(bars[i]!))) i = k;
    });
    if (i < 0) break;
    thinned.add(i);
    bars[i] = rest(w0, w1);
  }
  return bars;
}

/** Into a drop: 1 beat, 1/2, 1/4, then 1/8, with the last half beat empty so the drop hits out of silence. */
function tighten(r: Rng, w0: number, w1: number): Hit[][] {
  const lift = r.chance(0.5) ? 2 : 1;
  return [
    r.chance(0.5) ? run(0, 4, 1, w0) : [h(0, 1, w0), h(1, 1, w1), h(2, 1, w0), h(3, 1, w1)],
    r.chance(0.6) ? run(0, 8, 0.5, w0) : [...run(0, 6, 0.5, w0), ...run(3, 2, 0.5, w1)],
    [...run(0, 4, 0.5, w0), ...run(2, 8, 0.25, w0)],
    [...run(0, 8, 0.25, w0), ...run(2, 12, 0.125, w0, lift)],
  ];
}

/**
 * The chop rhythm for `bars` bars. `seed` makes it this layer's own: its
 * rhythms, its phrase shape, which words answer the hook and which bars go
 * up an octave all come from it.
 */
export function pattern(style: ChopStyle, bars: number, seed = 0): Hit[] {
  const r = rng(seed);
  const others = [1, 2, 3].sort(() => r.next() - 0.5);
  const words: [number, number, number] = [0, others[0]!, others[1]!];
  const at = (b: number, hits: Hit[]) => hits.map((x) => accent({ ...x, at: x.at + 4 * b }));
  if (style !== "build") {
    // A longer layer gets a new 8 bars, not the same ones again.
    const out: Hit[][] = [];
    while (out.length < bars) out.push(...phrase(style, r, words));
    return out.slice(0, bars).flatMap((hits, b) => at(b, hits));
  }
  const steps = tighten(r, words[0], words[1]);
  const tail = Math.min(bars, steps.length);
  const lead = bars - tail;
  const room = phrase("call", r, words);
  return Array.from({ length: bars }, (_, b) => {
    if (b >= lead) return at(b, steps[steps.length - tail + b - lead]!);
    // Before it tightens: sparse call bars, the line now and then.
    return at(b, b % 4 === 0 ? [h(0, 4, words[0])] : room[b % 8]!.filter((x) => x.len <= 1));
  }).flat();
}

/** Render a chop rhythm from every channel of `src`; `beat` is one beat of the rhythm in source seconds. */
export function renderChops(src: ChannelBuffer, slices: readonly Slice[], hits: readonly Hit[], beat: number, bars: number): Float32Array[] {
  const sr = src.sampleRate;
  const n = Math.ceil(bars * 4 * beat * sr);
  const inn = Math.round(0.003 * sr);
  return Array.from({ length: src.numberOfChannels }, (_, c) => {
    const d = src.getChannelData(c);
    const o = new Float32Array(n);
    for (const x of hits) {
      const p = Math.round(x.at * beat * sr);
      const s = Math.round(slices[x.src % slices.length]!.at * sr);
      const rate = x.rate ?? 1;
      const gain = x.gain ?? 1;
      // A little short of its slot: the gap is what makes it a chop.
      const len = Math.min(Math.round(x.len * beat * sr * 0.94), n - p, Math.floor((d.length - s) / rate));
      const out = Math.min(Math.round(0.018 * sr), Math.floor(len / 4));
      for (let i = 0; i < len; i++) {
        const env = gain * Math.min(1, i / inn, (len - 1 - i) / out);
        // An octave up reads two samples a step: their mean is a crude guard against aliasing.
        const y = rate === 1 ? (d[s + i] ?? 0) : 0.5 * ((d[s + 2 * i] ?? 0) + (d[s + 2 * i + 1] ?? 0));
        o[p + i]! += y * env;
      }
    }
    return o;
  });
}
