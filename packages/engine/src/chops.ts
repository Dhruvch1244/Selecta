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
  /** Beats into the word or line where the hit starts (an echo of a line's last word). */
  off?: number;
  /** Play the whole slot with no gap: a bassline running straight, not a chop. */
  full?: boolean;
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

/** Word starts: the level rises at least 7 dB within 40 ms, up to near the loud parts. */
function wordStarts(db: Float32Array, i0: number, i1: number, loud: number): { i: number; rise: number }[] {
  const starts: { i: number; rise: number }[] = [];
  for (let i = Math.max(2, i0); i < i1; i++) {
    const rise = Math.max(db[i + 4]!, db[i + 6]!) - Math.max(loud - 40, db[i - 2]!);
    const last = starts.at(-1);
    if (rise < 7 || db[i + 6]! < loud - 14) continue;
    if (last && i - last.i < 24) {
      if (rise > last.rise) Object.assign(last, { i, rise });
    } else starts.push({ i, rise });
  }
  return starts;
}

/** A sung line: where it starts and how many beats it runs. */
export interface Phrase extends Slice {
  beats: number;
}

/**
 * The song's line, in the singer's own voice: the 1 to 4 beats of vocal
 * that come back most often between `from` and `to` ("go back", "push the
 * tempo"). A line is sung most of the way through, ends where the voice
 * stops or the next word starts, and is heard again: repetition decides,
 * as it does for the hook word. Null when no line clearly repeats.
 */
export function findPhrase(v: Float32Array, sr: number, from: number, to: number, beat: number): Phrase | null {
  const { bands, db } = envelopes(v, sr);
  const f = (sec: number) => Math.round(sec / HOP);
  const one = f(beat);
  const [i0, i1] = [Math.max(6, f(from)), Math.min(db.length - 1, f(to))];
  if (i1 - i0 < 4 * one) return null;
  const sorted = Float32Array.from(db.subarray(i0, i1)).sort();
  const loud = sorted[Math.floor(sorted.length * 0.95)]!;
  if (loud < -38) return null;
  const starts = wordStarts(db, i0, i1, loud);
  if (starts.length < 3) return null;
  const STEPS = 8; // per beat
  const shape = (i: number, L: number): number[] => {
    const o: number[] = [];
    const n = STEPS * L;
    for (const b of bands) {
      for (let k = 0; k < n; k++) {
        const [a, z] = [i + Math.floor((k * one) / STEPS), i + Math.floor(((k + 1) * one) / STEPS)];
        let m = 0;
        for (let q = a; q < z; q++) m += b[q] ?? 0;
        o.push(Math.log(m / Math.max(1, z - a) + 1e-4));
      }
    }
    return o;
  };
  let best: { i: number; L: number; score: number } | null = null;
  // A line is measured in seconds, not beats: about 1 to 3.5 s. At 175 BPM a
  // "line" of 1-4 beats was a syllable (0.34 s) and the loops were blips.
  const lengths = [1, 2, 3, 4, 6, 8].filter((L) => L * beat >= 0.9 && L * beat <= 3.6);
  if (!lengths.length) lengths.push(beat > 1 ? 1 : 4);
  for (const L of lengths) {
    const span = L * one;
    const cands = starts.filter((s) => s.i + span + 8 < db.length);
    if (cands.length < 2) continue;
    // Against the average line of this length, as for words: raw, every line looks alike.
    const raw = cands.map((s) => shape(s.i, L));
    const mean = raw[0]!.map((_, k) => raw.reduce((x, r) => x + r[k]!, 0) / raw.length);
    const shapes = raw.map((r) => {
      const c = r.map((x, k) => x - mean[k]!);
      const norm = Math.hypot(...c) || 1;
      return c.map((x) => x / norm);
    });
    cands.forEach((s, a) => {
      let sung = 0;
      for (let q = s.i; q < s.i + span; q++) if (db[q]! > loud - 18) sung++;
      if (sung / span < 0.5) return;
      const sims = cands
        .map((t, b) => (Math.abs(t.i - s.i) >= span - one / 4 ? shapes[a]!.reduce((x, y, k) => x + y * shapes[b]![k]!, 0) : -1))
        .sort((x, y) => y - x);
      const again = Math.max(0, ((sims[0] ?? 0) + (sims[1] ?? sims[0] ?? 0)) / 2);
      // Where it ends: the voice drops away, or a new word starts right there.
      const tail = (q0: number, q1: number) => {
        let m = 0;
        for (let q = q0; q < q1; q++) m += db[q]!;
        return m / Math.max(1, q1 - q0);
      };
      // Quiet right after it (no word cut in half), or a new word starting there.
      const after = tail(s.i + span + 1, s.i + span + 14);
      const next = starts.some((t) => Math.abs(t.i - (s.i + span)) < one / 8);
      const ends = next ? 1 : Math.min(1, Math.max(0, (loud - 12 - after) / 10));
      // Long enough to say something, short enough to repeat: anything from
      // 0.9 to 2.6 s is a line; where it really ends decides between them.
      const sec = L * beat;
      const prefer = sec < 0.9 ? sec / 0.9 : sec > 2.6 ? Math.max(0, 1 - (sec - 2.6) / 2) : 1;
      // ...and where it begins: after a breath, not on the second word of the line.
      const before = tail(Math.max(0, s.i - Math.round(one / 2)), Math.max(1, s.i - 2));
      const begins = Math.min(1, Math.max(0, (loud - 12 - before) / 10));
      const score = 0.5 * again + 0.15 * (sung / span) + 0.15 * ends + 0.1 * begins + 0.1 * prefer;
      if (again >= 0.5 && (!best || score > best.score)) best = { i: s.i, L, score };
    });
  }
  if (!best || (best as { score: number }).score < 0.5) return null;
  const b = best as { i: number; L: number; score: number };
  return { at: Math.max(0, b.i * HOP - 0.008), beats: b.L, score: b.score };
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
  const starts = wordStarts(db, i0, i1, loud);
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
      const s = Math.round((slices[x.src % slices.length]!.at + (x.off ?? 0) * beat) * sr);
      const rate = x.rate ?? 1;
      const gain = x.gain ?? 1;
      // A little short of its slot: the gap is what makes it a chop.
      const len = Math.min(Math.round(x.len * beat * sr * (x.full ? 1 : 0.94)), n - p, Math.floor((d.length - s) / rate));
      const out = Math.min(Math.round((x.full ? 0.005 : 0.018) * sr), Math.floor(len / 4));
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

// ---------- lines: the song's own words, played like a DJ plays them ----------

/** A unit of a line `P` beats long, `U` beats (2 or 4 bars); the line is `src` 0, the hook word `src` 1. */
type Unit = (P: number, U: number, fast: boolean) => Hit[];
const line = (at: number, P: number, gain = 1): Hit => (gain === 1 ? { at, len: P, src: 0 } : { at, len: P, src: 0, gain });
/** The line's first `len` beats: "push the-". */
const cut = (at: number, len: number): Hit => ({ at, len, src: 0 });
/** Its last half beat (a beat for a long line), echoing: "...back, back, back". */
const tail = (at: number, P: number, gain: number): Hit => {
  const len = P > 4 ? 1 : 0.5;
  return { at, len, src: 0, off: Math.max(0, P - len), gain };
};
/** How long a cut of a line is: half a beat, a whole beat for a line of more than a bar. */
const bite = (P: number) => (P > 4 ? 1 : 0.5);

/** The ways a DJ plays a vocal line: call it back, say it twice, stutter into it, let its last word echo. */
const LINE_UNITS: Record<string, { unit: Unit; busy: number }> = {
  callback: { unit: (P) => [line(0, P)], busy: 0 },
  answer: { unit: (P, U) => [line(0, P), line(U / 2, P, 0.92)], busy: 1 },
  twice: { unit: (P) => [line(0, P), line(P, P, 0.92)], busy: 2 },
  stutter: { unit: (P) => { const b = bite(P); return [cut(0, b), cut(b, b), cut(2 * b, b), line(3 * b, P)]; }, busy: 2 },
  rush: { unit: (P, _U, fast) => { const b = fast ? bite(P) : bite(P) / 2; return [...[0, 1, 2, 3].map((k) => cut(k * b, b)), line(4 * b, P)]; }, busy: 2 },
  echo: { unit: (P) => { const L = tail(0, P, 1).len; return [line(0, P), tail(P, P, 0.7), tail(P + 1.5 * L, P, 0.5), tail(P + 3 * L, P, 0.32)]; }, busy: 1 },
  late: { unit: (P) => [line(0.5, P)], busy: 0 },
  word: { unit: (P, U) => [line(0, P), { at: U / 2, len: 0.5, src: 1 }, { at: U / 2 + 0.75, len: 0.5, src: 1 }, { at: U / 2 + 1.5, len: 1, src: 1 }], busy: 2 },
};
const fits = (k: string, P: number, U: number, fast: boolean) => {
  const hits = LINE_UNITS[k]!.unit(P, U, fast);
  const sorted = [...hits].sort((a, b) => a.at - b.at);
  return sorted.every((x, i) => x.at + x.len <= U + 1e-9 && (i === 0 || x.at >= sorted[i - 1]!.at + sorted[i - 1]!.len - 1e-9));
};

/**
 * `fast`: a beat under 0.4 s, where a quarter-beat stutter is a blip.
 * 8 bars of a sung line, different for each seed: units of two bars (four
 * for a line longer than a bar), a calm style mostly calls it back and
 * lets it echo, a busy one doubles and stutters it. The last unit of each
 * 8 bars is a stutter or an echo: the phrase ends on a turn, not a repeat.
 */
export function linePattern(style: "call" | "bounce", bars: number, seed: number, P: number, fast = false): Hit[] {
  const r = rng(seed ^ 0x9e3779b9);
  const U = P > 4 ? 16 : 8;
  const names = Object.keys(LINE_UNITS).filter((k) => fits(k, P, U, fast));
  const weight = (k: string) => {
    const b = LINE_UNITS[k]!.busy;
    return style === "call" ? [3, 2, 1][b]! : [1, 2, 3][b]!;
  };
  const out: Hit[] = [];
  let lastName = "";
  // Room for the host: at most 65% of the time is voice (a 4-beat line said twice fills its bars).
  const units = Math.ceil((bars * 4) / U);
  const perPhrase = 32 / U;
  let used = 0;
  const cover = (k: string) => LINE_UNITS[k]!.unit(P, U, fast).reduce((t, x) => t + x.len, 0);
  for (let u = 0; u < units; u++) {
    const last = u % perPhrase === perPhrase - 1;
    let pool = names.filter((k) => k !== lastName && (!last || k === "stutter" || k === "echo" || k === "rush"));
    if (!pool.length) pool = names.filter((k) => k !== lastName);
    const room = 0.65 * U * (u + 1) - used;
    if (pool.some((k) => cover(k) <= room)) pool = pool.filter((k) => cover(k) <= room);
    else pool = ["callback"];
    const name = r.pick(pool, pool.map(weight));
    lastName = name;
    used += cover(name);
    for (const x of LINE_UNITS[name]!.unit(P, U, fast)) {
      const at = x.at + U * u;
      if (at + x.len <= bars * 4 + 1e-9) out.push({ ...x, at });
    }
  }
  return out;
}

/** Into a drop with the line: once a bar, then its first word tighter and tighter, the last half beat empty. */
export function lineBuild(bars: number, seed: number, P: number): Hit[] {
  const r = rng(seed ^ 0x51ed);
  const steps: Hit[][] = [
    [line(0, Math.min(P, 2)), cut(2, 0.5), cut(2.5, 0.5), cut(3, 0.5)],
    Array.from({ length: 8 }, (_, k) => cut(k * 0.5, 0.5)),
    [...[0, 0.5, 1, 1.5].map((a) => cut(a, 0.5)), ...[2, 2.25, 2.5, 2.75, 3, 3.25].map((a) => cut(a, 0.25))],
    [...[0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75].map((a) => cut(a, 0.25)), ...Array.from({ length: 12 }, (_, k) => cut(2 + k * 0.125, 0.125))],
  ];
  const tail = Math.min(bars, steps.length);
  const lead = bars - tail;
  const out: Hit[] = [];
  for (let b = 0; b < bars; b++) {
    // A line longer than a bar is said every other bar.
    const lineBar = P > 4 ? ((b - lead) % 2 === 0 ? [line(0, Math.min(P, 4 * (lead - b)))] : []) : P <= 2 && r.chance(0.5) ? [line(0, P), line(2, P, 0.9)] : [line(0, P)];
    const hits = b >= lead ? steps[steps.length - tail + b - lead]! : lineBar;
    for (const x of hits) out.push({ ...x, at: x.at + 4 * b });
  }
  return out;
}
