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
 * answer, 2 and 3 other strong words (fewer found: counted round). `gain`
 * accents it.
 */
export interface Hit {
  at: number;
  len: number;
  src: number;
  gain?: number;
  /** Beats into the source where the hit starts (a cut from the middle of a riff). */
  off?: number;
  /** Play the whole slot with no gap: a bassline running straight, not a chop. */
  full?: boolean;
  /** Ends where the voice does: nothing is taken off its end, and it fades a little longer. */
  whole?: boolean;
}

export type ChopStyle = "sung" | "bars" | "drums" | "call" | "bounce" | "build";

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

/** A sung line: where it starts and how many beats it runs (to the breath after it, so rarely a whole number). */
export interface Phrase extends Slice {
  beats: number;
  /** Where the voice dips between its words, in beats into the line: the only places it can be cut without breaking a word. */
  words: number[];
  /** How long the singer goes on from the line's start, to a breath within two bars. */
  on: number;
  /** The same dips over the four bars from its start, and how many beats of voice there are to play: for loops of whole bars. */
  gaps: number[];
  room: number;
}

/** The dips inside a line: 6 dB under the voice on both sides, 11 dB under its loud parts (a glide from word to word isn't a gap), 0.2 s apart. */
function wordGaps(db: Float32Array, start: number, end: number, loud: number): number[] {
  const near = Math.round(0.2 / HOP);
  const at = (q: number) => ((db[q - 1] ?? -100) + (db[q] ?? -100) + (db[q + 1] ?? -100)) / 3;
  const peak = (a: number, b: number) => {
    let m = -100;
    for (let q = Math.max(start, a); q < Math.min(end, b); q++) m = Math.max(m, at(q));
    return m;
  };
  const top = Math.min(loud, peak(start, end));
  const dips: { q: number; v: number }[] = [];
  for (let q = start + near; q < end - near; q++) {
    const v = at(q);
    if (Math.min(peak(q - near, q), peak(q + 1, q + near)) - v < 6 || v > top - 11) continue;
    const last = dips.at(-1);
    if (last && q - last.q < near) {
      if (v < last.v) Object.assign(last, { q, v });
    } else dips.push({ q, v });
  }
  return dips.map((d) => d.q - start);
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
      const prefer = sec < 1.3 ? sec / 1.3 : sec > 2.6 ? Math.max(0, 1 - (sec - 2.6) / 2) : 1;
      // ...and where it begins: after a breath, not on the second word of the line.
      const before = tail(Math.max(0, s.i - Math.round(one / 2)), Math.max(1, s.i - 2));
      const begins = Math.min(1, Math.max(0, (loud - 12 - before) / 10));
      const score = 0.4 * again + 0.1 * (sung / span) + 0.2 * ends + 0.2 * begins + 0.1 * prefer;
      if (again >= 0.5 && (!best || score > best.score)) best = { i: s.i, L, score };
    });
  }
  if (!best || (best as { score: number }).score < 0.5) return null;
  const b = best as { i: number; L: number; score: number };
  // Cut where the singer breathes, not where the beat count ends: a line
  // measured in whole beats lost its first word or stopped inside its last.
  const quiet = (q: number) => {
    for (let k = q; k < q + 8; k++) if ((db[k] ?? -100) > loud - 16) return false;
    return true;
  };
  let start = b.i;
  if (!quiet(start - 9)) {
    for (let q = start - 9; q > Math.max(i0, start - one); q--) {
      if (!quiet(q - 8)) continue;
      start = starts.find((t) => t.i >= q - 8 && t.i <= start)?.i ?? start;
      break;
    }
  }
  const want = b.i + b.L * one;
  let end = want;
  let off = Infinity;
  for (let q = want - Math.round(0.75 * one); q < Math.min(db.length - 8, want + Math.round(1.25 * one)); q++) {
    if (Math.abs(q - want) < off && quiet(q)) [end, off] = [q, Math.abs(q - want)];
  }
  // How far the singer goes on from there: to a breath within two bars, over none longer than a beat.
  let on = end;
  let hush = 0;
  for (let q = end; q < Math.min(i1, start + 8 * one); q++) {
    hush = (db[q] ?? -100) > loud - 16 ? 0 : hush + 1;
    if (hush > one) break;
    if (hush === 8) on = q - 7;
  }
  const beats = (q: number) => Math.round((100 * q) / one) / 100;
  return { at: Math.max(0, start * HOP - 0.008), beats: beats(end - start), score: b.score, words: wordGaps(db, start, end, loud).map(beats), on: beats(on - start), gaps: wordGaps(db, start, Math.min(db.length - 8, start + 16 * one), loud).map(beats), room: beats(db.length - 8 - start) };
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

const h = (at: number, len: number, src = 0): Hit => ({ at, len, src });
const run = (from: number, n: number, len: number, src = 0): Hit[] => Array.from({ length: n }, (_, i) => h(from + i * len, len, src));

/** A one-bar rhythm, for a main word `a` and another word `b`. */
type Cell = (a: number, b: number) => Hit[];

/**
 * The rhythms a producer plays on a sampler, one bar each, all leaving
 * room for the host track.
 */
const CELLS: Cell[] = [
  (a, b) => [h(0, 1, a), h(1.5, 0.5, a), h(3, 0.5, b)],
  (a) => [h(0, 0.5, a), h(0.75, 0.5, a), h(1.5, 1, a)],
  (a, b) => [h(0, 0.75, a), h(0.75, 0.75, a), h(1.5, 0.5, a), h(3, 0.5, b)],
  (a, b) => [h(0, 1, a), h(2, 1, b)],
  (a, b) => [h(0, 0.75, a), h(1.5, 0.75, a), h(3, 0.75, b)],
  (a, b) => [h(0, 0.5, a), h(0.5, 0.5, a), h(2, 0.5, b), h(2.5, 0.5, b)],
];

/** A bar of room. */
const REST: Cell = (a) => [h(0, 1, a)];

/** Busier bars that end a phrase and lead back to its start. */
const FILLS: Cell[] = [
  (a) => [...run(0, 2, 1, a), ...run(2, 3, 0.5, a)],
  (a, b) => [h(0, 0.5, a), h(0.5, 0.5, a), h(1, 0.5, b), h(1.5, 0.5, b), ...run(2, 3, 0.5, a)],
  (a) => [...run(0, 4, 0.5, a), ...run(2, 4, 0.25, a)],
];

/**
 * 4-bar shapes: A the motif, R room, B the motif answered, F a fill. A
 * chop is a hook because its rhythm comes back: three rhythms, octave jumps
 * and two fills inside 8 bars were heard as random.
 */
const FORMS: Record<"call" | "bounce", string[]> = {
  call: ["ARAF", "ARAR", "ABAR"],
  bounce: ["AAAF", "ABAF", "AARF"],
};

/** Accents: the one loudest, beats next, off-beats softer, like fingers on pads. */
function accent(x: Hit): Hit {
  const inBar = x.at % 4;
  const gain = inBar < 1e-6 ? 1 : Math.abs(inBar - Math.round(inBar)) < 1e-6 ? 0.92 : 0.8;
  return gain === 1 ? x : { ...x, gain };
}

/** 8 bars of chops in `style`: one rhythm, different for each seed, said twice. */
function phrase(style: "call" | "bounce", r: Rng, words: [number, number, number]): Hit[][] {
  const [w0, w1, w2] = words;
  const motif = CELLS[Math.floor(r.next() * CELLS.length)]!;
  const fill = FILLS[Math.floor(r.next() * FILLS.length)]!;
  const forms = FORMS[style];
  const k = Math.floor(r.next() * forms.length);
  // The second half ends on a fill whatever the first did.
  const form = forms[k]! + forms[k]!.slice(0, 3) + "F";
  return [...form].map((c): Hit[] => (c === "A" ? motif(w0, w1) : c === "B" ? motif(w0, w2) : c === "F" ? fill(w0, w1) : REST(w0, w1)));
}

/** Into a drop: 1 beat, 1/2, 1/4, then 1/8, with the last half beat empty so the drop hits out of silence. */
function tighten(r: Rng, w0: number, w1: number): Hit[][] {
  return [
    r.chance(0.5) ? run(0, 4, 1, w0) : [h(0, 1, w0), h(1, 1, w1), h(2, 1, w0), h(3, 1, w1)],
    r.chance(0.6) ? run(0, 8, 0.5, w0) : [...run(0, 6, 0.5, w0), ...run(3, 2, 0.5, w1)],
    [...run(0, 4, 0.5, w0), ...run(2, 8, 0.25, w0)],
    [...run(0, 8, 0.25, w0), ...run(2, 6, 0.25, w0)],
  ];
}

/**
 * The chop rhythm for `bars` bars. `seed` makes it this layer's own: its
 * rhythm, its phrase shape and which words answer the hook come from it.
 */
export function pattern(style: "call" | "bounce" | "build", bars: number, seed = 0): Hit[] {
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
      const gain = x.gain ?? 1;
      // A little short of its slot: the gap is what makes it a chop.
      const len = Math.min(Math.round(x.len * beat * sr * (x.full || x.whole ? 1 : 0.94)), n - p, d.length - s);
      const out = Math.min(Math.round((x.full ? 0.005 : x.whole ? 0.03 : 0.018) * sr), Math.floor(len / 4));
      for (let i = 0; i < len; i++) {
        const env = gain * Math.min(1, i / inn, (len - 1 - i) / out);
        o[p + i]! += (d[s + i] ?? 0) * env;
      }
    }
    return o;
  });
}

/** Seconds between a chop's echoes: half a beat, a whole one where that is a flutter. */
export const echoStep = (beat: number): number => (beat < 0.4 ? beat : beat / 2);

/** First echo, and each one against the one before: gone after ~2.5 beats, or up to a bar when the gap is that long. */
const ECHO = 0.3;
const ECHO_BACK = [0.62, 0.76] as const;

/**
 * Let every hit ring on in time until the next one: its last beat comes back
 * every `step` seconds, quieter and darker each time. Cut dry, chops left
 * holes in the bar and the loop kept falling off the beat. In place, and
 * never over a word: the next hit silences it.
 */
export function ringOn(chs: Float32Array[], sr: number, hits: readonly Hit[], beat: number, step: number): void {
  const D = Math.round(step * sr);
  const order = [...hits].sort((a, b) => a.at - b.at);
  const [lpK, hpK] = [3200, 250].map((f) => 1 - Math.exp((-2 * Math.PI * f) / sr)) as [number, number];
  const fade = Math.round(0.02 * sr);
  for (const o of chs) {
    // (Downwards: a gap is filled from its own hit, never from another's echo.)
    for (let k = order.length - 1; k >= 0; k--) {
      const x = order[k]!;
      const end = Math.min(o.length, Math.round((x.at + x.len) * beat * sr));
      const to = Math.min(o.length, k + 1 < order.length ? Math.round(order[k + 1]!.at * beat * sr) : o.length);
      if (to - end < D / 2) continue;
      const from = Math.max(Math.round(x.at * beat * sr), end - Math.round(beat * sr));
      // What goes round: the end of the hit, faded in, then its own echoes.
      const n = to - from;
      const wet = new Float32Array(n);
      // So that the last echo before the next word is about 24 dB down.
      const back = Math.min(ECHO_BACK[1], Math.max(ECHO_BACK[0], (0.063 / ECHO) ** (D / (to - end))));
      let [lp, low] = [0, 0];
      for (let i = D; i < n; i++) {
        const j = i - D;
        const dry = from + j < end ? o[from + j]! * Math.min(1, j / fade) * ECHO : 0;
        lp += lpK * (dry + back * wet[j]! - lp);
        low += hpK * (lp - low);
        wet[i] = lp - low;
      }
      for (let i = end - from; i < n; i++) o[from + i]! += wet[i]! * Math.min(1, (i - (end - from)) / fade, (n - 1 - i) / fade);
    }
  }
}

// ---------- lines: the song's own words, played like a DJ plays them ----------
//
// A line keeps the place in the bar where it was sung. Singers come in
// before or after the beat, and moving a line's first syllable onto the one
// put every other word of it up to half a beat off the drums (7 of 10
// lines in a real set: "vocal chops are bad"). `phase` is where in its bar
// the line starts, in beats; repeats of its opening keep the same offset.

/** A piece of the line: its first `len` beats, or `len` beats from `off`. */
const cut = (at: number, len: number, off = 0): Hit => ({ at, len, src: 0, whole: true, ...(off ? { off } : {}) });

/**
 * The line's opening, about `want` beats of it, ending between two words.
 * Cut at a beat count instead, 46% of the short repeats on real hooks
 * stopped in the middle of a word ("push the tem-, push the tem-"). A line
 * sung in one breath has no such place: it is called whole.
 */
function opening(P: number, words: readonly number[], want: number): number {
  const ends = [...words, P].filter((w) => w >= 0.4 * want && w <= want + 1);
  return ends.length ? ends.reduce((x, w) => (Math.abs(w - want) < Math.abs(x - want) ? w : x)) : P;
}

/** The turn at the end of a phrase (8 beats, the last left to the host): the opening called again, whole each time. */
function turn(k: number, line: { P: number; phase: number; words: readonly number[] }, fast: boolean): Hit[] {
  const { P, phase, words } = line;
  const q = phase % 1;
  const w = opening(P, words, fast ? 2 : 1);
  // As often as the word fits: a repeat never talks over itself.
  const gap = Math.max(1, Math.ceil(w - 0.15));
  // No clean cut: the line itself, in its place (a long one leaves the turn to the host).
  if (w === P && P > 2.5) return P <= 5 ? [cut(phase, P)] : [];
  if (k === 0) return Array.from({ length: Math.max(1, Math.floor(6 / gap)) }, (_, i) => cut(q + i * gap, w));
  // Pushed: on the one, before the 3, on the 4...
  if (k === 1) return (gap === 1 ? [0, 1.5, 3, 4, 5.5] : gap === 2 ? [0, 3, 5] : gap === 3 ? [0, 4] : [0]).map((x) => cut(q + x, w));
  // Its last word answers: "push the tempo... tempo... tempo".
  const last = [...words].reverse().find((x) => P - x >= (fast ? 1 : 0.6) && P - x <= 2.5);
  if (last === undefined) return turn(0, line, fast);
  const lq = (phase + last) % 1;
  const step = Math.max(2, Math.ceil(P - last));
  return [1, 0.85, 0.7].map((gain, i) => ({ ...cut(lq + i * step, P - last, last), gain })).filter((x) => x.at < 7);
}

/** 4 slots (of 2 bars, or 4 for a long line): L the line, H its opening alone, T a turn. (Left empty, a slot was 2 bars of nothing.) */
const LINE_FORMS: Record<"call" | "bounce", string[]> = {
  call: ["LHLT", "LLHT", "LTLH"],
  bounce: ["LHLT", "LTLT", "LLLT"],
};

/** Cut off by the next hit, it is a chop again. */
const shorten = (x: Hit, len: number): Hit => (len >= x.len ? x : { ...x, len, whole: false });

/** One voice at a time: a hit that runs into the next is cut off by it. */
function oneVoice(hits: Hit[]): Hit[] {
  const s = [...hits].sort((x, y) => x.at - y.at);
  return s.map((x, i) => (s[i + 1] ? shorten(x, s[i + 1]!.at - x.at) : x)).filter((x) => x.len > 0.1);
}

/** Beats of a slot for a line of `P` beats that starts `phase` beats into its bar. */
const slotOf = (P: number, phase: number) => (phase + P <= 8.25 ? 8 : 16);

/**
 * `bars` bars of a sung line, different for each seed: said, left to
 * breathe, said again, turned. `fast`: a beat under 0.4 s, where a half-beat
 * cut is a blip.
 */
export function linePattern(style: "call" | "bounce", bars: number, seed: number, P: number, phase = 0, fast = false, words: readonly number[] = []): Hit[] {
  const r = rng(seed ^ 0x9e3779b9);
  const U = slotOf(P, phase);
  const out: Hit[] = [];
  const total = bars * 4;
  // A line that fills its slot leaves the next one to the host.
  const forms = LINE_FORMS[style].filter((f) => !f.startsWith("LL") || phase + P <= 5.5);
  let form = "";
  for (let u = 0; u * U < total; u++) {
    if (u % 4 === 0) form = forms[Math.floor(r.next() * forms.length)]!;
    let c = form[u % 4]!;
    // An 8-bar layer of a long line has two slots: the line, then a turn or the line again.
    if (U === 16 && u % 2 === 1) c = r.chance(0.5) ? "T" : "L";
    // (Sung in one breath, its opening is all of it: said again, a little further back.)
    const head = opening(P, words, 2);
    const slot = c === "L" ? [cut(phase, P)] : c === "H" ? (head < P ? [cut(phase, head)] : P <= 5 ? [{ ...cut(phase, P), gain: 0.85 }] : []) : c === "T" ? turn(Math.floor(r.next() * 3), { P, phase, words }, fast) : [];
    for (const x of slot) {
      const at = u * U + x.at;
      const len = Math.min(x.len, P, total - at);
      if (len > 0.25) out.push({ ...x, at, len });
    }
  }
  return answered(oneVoice(out), total, { P, phase, words });
}

/** Longest a loop is left to its echoes, in beats, when there is something to answer with. */
const RING = 2.5;

/**
 * Where the voice would be away for longer than its echoes last, a piece of
 * the line answers, a bar on from where that piece is sung: its last word,
 * then its opening, in turn; a short line ("go back") answers whole. A longer
 * one sung in one breath has no pieces, and all of it every bar is a stuck
 * record: that one is left to ring. (Half of some loops was silence.)
 */
function answered(hits: Hit[], total: number, line: { P: number; phase: number; words: readonly number[] }): Hit[] {
  const { P, phase, words } = line;
  const last = [...words].reverse().find((x) => P - x >= 0.6 && P - x <= 2.5);
  const first = opening(P, words, 1.5);
  const pieces = [...(last === undefined ? [] : [cut(phase + last, P - last, last)]), ...(first < P || P <= 2.5 ? [cut(phase, first)] : [])];
  if (!pieces.length) return hits;
  const out: Hit[] = [];
  let turn = 0;
  hits.forEach((x, i) => {
    out.push(x);
    const next = hits[i + 1]?.at ?? total;
    for (let end = x.at + x.len; next - end > RING; ) {
      // Whichever piece is due, in its own place in the bar, after at least a beat of echo.
      const fits = pieces.map((_, k) => pieces[(turn + k) % pieces.length]!).flatMap((p) => {
        const at = p.at + 4 * Math.ceil((end + 1 - p.at) / 4);
        return at + p.len <= next - 0.5 && at - end <= RING + 1 ? [{ ...p, at, gain: 0.8 }] : [];
      });
      const pick = fits[0];
      if (!pick) break;
      turn++;
      out.push(pick);
      end = pick.at + pick.len;
    }
  });
  return out;
}

// ---------- finger drums ----------
//
// How a DJ plays a vocal on the hot cues, measured on one doing it (141 BPM,
// "Fake ID" into "Gypsy Woman"): the start of the line hammered three
// sixteenths apart, dry, every hit cutting off the last one, then the line let
// go to run on; the same two bars again and again, and the voice never away.

/** Quick hits, by feel: how many before the line is let go, and how they are spaced (in steps). */
const FIGURES = [[1, 1, 1], [1, 1, 2], [2, 1, 1], [1, 2, 1], [2, 2]] as const;

/**
 * `bars` bars of it, for a line of `P` beats sung `phase` beats into its bar.
 * `words`: where its other words start; `on`: how long the singer goes on
 * from the line's start. Eight bars tell one story: the passage as it is sung,
 * then a play on its words, the line and an answer, and a push into the next
 * round. A hit is a whole word: cut on the beat whatever was being sung there,
 * the words were in pieces and nobody could follow the line.
 */
export function drumPattern(bars: number, seed: number, P: number, phase = 0, fast = false, words: readonly number[] = [], on = P): Hit[] {
  const r = rng(seed ^ 0x51ed270b);
  const total = bars * 4;
  const least = fast ? 1 : 0.5;
  const from = phase > 2.5 ? phase - 4 : phase;
  const edges = [0, ...words.filter((w) => w > 0.2 && w < P - 0.2), P];
  const out: Hit[] = [];
  const say = (at: number, off: number, end: number, gain = 1): void => {
    // Sung as a pickup to the loop's first bar: it comes in on its first word inside it.
    if (at < 0) {
      const w = edges.find((e) => e > off && e < P && at - off + e >= 0);
      if (w !== undefined) say(at - off + w, w, end, gain);
      else if (P < end - 0.3) say(0, off - at, end, gain);
      return;
    }
    // Over the loop's end, it stops at a word.
    if (at + end - off > total + 0.05) end = edges.filter((e) => at + e - off <= total + 0.05).at(-1) ?? off;
    if (end - off < 0.25) return;
    out.push({ at, len: end - off, src: 0, whole: true, ...(off ? { off } : {}), ...(gain === 1 ? {} : { gain }) });
  };
  // The pads: the line's first word (or two, if it is a short one), and its last.
  const first = edges.find((e) => e >= least * 0.8) ?? P;
  const lastAt = edges.filter((e) => P - e >= least * 0.8).at(-1) ?? 0;
  const step = Math.max(least, Math.ceil(first * 4 - 0.4) / 4);
  /** The line from `at`, over and over until `end`; what is left takes its last word. */
  const fill = (at: number, end: number) => {
    const slot = Math.max(1, Math.ceil(P - 0.3));
    let x = at;
    for (; x + P <= end + 0.3; x += slot) say(x, 0, P);
    const tail = P - lastAt;
    if (lastAt > 0) for (const t = Math.max(least, Math.ceil(tail * 2 - 0.2) / 2); x + tail <= end + 0.1; x += t) say(x, lastAt, P, 0.92);
  };
  /** A figure on the first word, then the line let go, all within two bars. */
  const play = (at: number, figure: readonly number[]) => {
    let x = 0;
    // (No room for quick hits when the line is one long breath: it is said, and said again.)
    if (step <= 1.5) for (const k of figure) {
      if (x + k * step + Math.min(P, 4) > 8) break;
      // A longer wait takes more of the line: the words fill it, not a hole.
      say(at + x, 0, edges.filter((e) => e <= k * step + 0.1).at(-1) || first, x ? 0.94 : 1);
      x += k * step;
    }
    // Let go on a beat, so the line sits where the drums expect it.
    fill(at + Math.ceil(x - 1e-6), at + 8);
  };
  const [one, two] = [FIGURES[Math.floor(r.next() * FIGURES.length)]!, FIGURES[Math.floor(r.next() * FIGURES.length)]!];
  for (let c = 0; from + 8 * c < total; c++) {
    const at = from + 8 * c;
    if (c % 4 === 0) {
      say(at, 0, on);
      if (8 - Math.ceil(on) >= P - 0.3) fill(at + Math.ceil(on - 0.1), at + 8);
    } else if (c % 4 === 1) play(at, one);
    else if (c % 4 === 2) {
      fill(at, at + (P <= 2.2 ? 4 : Math.ceil(P)));
      const x = P <= 2.2 ? 4 : Math.ceil(P);
      if (8 - x >= P - 0.3) play8(at + x, 8 - x);
    } else {
      play(at, two);
    }
  }
  function play8(at: number, room: number) {
    // The answer: its first word twice, then the line if there is room for it.
    let x = 0;
    if (step <= 1.5 && 2 * step + P <= room + 0.3) for (; x < 2 * step; x += step) say(at + x, 0, first, 0.94);
    fill(at + Math.ceil(x - 1e-6), at + room);
  }
  const s = out.sort((a, b) => a.at - b.at);
  // One voice: a hit ends the last one; past the end of the loop there is nothing.
  return s
    .map((x, i) => ({ ...x, len: Math.min(x.len, (s[i + 1]?.at ?? total) - x.at, total - x.at) }))
    .filter((x) => x.len > 0.1);
}

// ---------- whole bars ----------
//
// The loop a DJ sets with one press: one, two or four bars of the singer,
// going round on the bar line. It is what a crowd follows, so it is what most
// loops are made of; after six bars something changes: the last two of every
// eight are played by hand into what comes next.

/** Beats of silence, at most, that a loop's last words leave before it comes round. */
const OPEN = 2;

interface LoopLine {
  P: number;
  phase: number;
  words: readonly number[];
  on: number;
  gaps: readonly number[];
  room: number;
}

/** How many bars go round, of those whose end falls between two words. */
function loopBars(line: LoopLine, r: Rng, fast: boolean): { bars: number; len: number } | null {
  const from = line.phase > 2.5 ? line.phase - 4 : line.phase;
  const fits = (fast ? [2, 4] : [1, 2, 4]).flatMap((bars) => {
    const span = 4 * bars;
    // As much of the singing as fits: it stops where it began, a loop later.
    const len = [line.P, ...line.gaps].filter((g) => g <= Math.min(span + 0.05, line.room) && g >= 0.5).sort((a, b) => b - a)[0];
    return len === undefined || span - len > OPEN || from + len < 1 ? [] : [{ bars, len }];
  });
  return fits.length ? fits[Math.floor(r.next() * fits.length)]! : null;
}

/** The longest stretch of a voice under `floor` dB of its loud parts, in seconds. */
export function longestHole(v: Float32Array, sr: number, floor = -24): number {
  const { db } = envelopes(v, sr);
  const loud = Float32Array.from(db).sort()[Math.floor(db.length * 0.95)]!;
  let [run, most] = [0, 0];
  for (const x of db) most = Math.max(most, (run = x < loud + floor ? run + 1 : 0));
  return most * HOP;
}

/** `bars` bars of loops, or null when the singing doesn't go round in whole bars. */
export function barPattern(bars: number, seed: number, line: LoopLine, fast = false): Hit[] | null {
  const loop = loopBars(line, rng(seed ^ 0x2545f491), fast);
  if (!loop) return null;
  const { P, phase, words, gaps } = line;
  const from = phase > 2.5 ? phase - 4 : phase;
  const hands = drumPattern(8, seed, P, phase, fast, words, line.on).filter((x) => x.at >= 24);
  const out: Hit[] = [];
  /** One round of the loop from bar `b`, stopped between two words by `end` (beats). */
  const round = (b: number, end: number) => {
    let [at, off] = [4 * b + from, 0];
    if (at < 0) {
      // A pickup to the very first bar: in on the first word inside it.
      // (or wherever the singer is by then, when there is no gap soon.)
      const w = gaps.find((g) => at + g >= 0 && at + g <= 1) ?? -at;
      [at, off] = [at + w, w];
    }
    const stop = off + end - at;
    const to = stop >= loop.len ? loop.len : ([...gaps].reverse().find((g) => g <= stop + 0.05 && g > off + 0.3) ?? 0);
    if (to > off) out.push({ at, len: to - off, src: 0, whole: true, ...(off ? { off } : {}) });
  };
  for (let b0 = 0; b0 < bars; b0 += 8) {
    const left = Math.min(8, bars - b0);
    const body = left === 8 ? 6 : left;
    for (let b = 0; b < body; b += loop.bars) round(b0 + b, 4 * (b0 + body));
    if (left === 8) out.push(...hands.map((x) => ({ ...x, at: x.at + 4 * b0 })));
  }
  return oneVoice(out);
}

/** A voice as it was sung: `loop` beats of it, and again if there is time left. */
export const sungPattern = (bars: number, loop: number): Hit[] =>
  Array.from({ length: Math.ceil((4 * bars) / loop) }, (_, k) => ({ at: k * loop, len: Math.min(loop, 4 * bars - k * loop), src: 0, whole: true }));

/** Into a drop with the line: said and answered, then its opening tighter and tighter, the last half beat empty. */
export function lineBuild(bars: number, seed: number, P: number, phase = 0, words: readonly number[] = [], loops: (bars: number) => Hit[] | null = () => null): Hit[] {
  const q = phase % 1;
  // Whole words while there is time for them; the last bars are a roll.
  const every = (gap: number, n: number) => Array.from({ length: n }, (_, k) => cut(q + k * gap, gap >= 1 ? Math.min(gap, opening(P, words, gap)) : gap));
  const steps: Hit[][] = [every(2, 2), every(1, 4), every(0.5, 8), [...every(0.5, 4), ...every(0.25, 14).slice(8)]];
  // Whole bars go round first and only the last two tighten; without a loop
  // to play, all four steps do.
  const whole = bars > 2 ? loops(bars - 2) : null;
  const tail = whole ? 2 : Math.min(bars, steps.length);
  const lead = bars - tail;
  const out = whole ? [...whole] : lead ? linePattern("call", lead, seed, P, phase, false, words) : [];
  for (let b = 0; b < tail; b++) {
    for (const x of steps[steps.length - tail + b]!) {
      const at = x.at + 4 * (lead + b);
      const len = Math.min(x.len, P);
      if (at + len <= bars * 4 - 0.5 + 1e-9) out.push({ ...x, at, len });
    }
  }
  return oneVoice(out);
}
