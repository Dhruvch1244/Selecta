// The page's own two songs, synthesised from scratch: nothing is sampled and
// nobody's music is used. Runs in a worker (synth.worker.ts); the record's
// grooves are the envelopes of exactly these buffers, so what you see is what
// you hear.

export const RATE = 44100;
/** 133⅓ BPM: a bar lasts 1.8 s, exactly one turn of a 33⅓ rpm record. */
export const BEAT = 19845;
export const BAR = BEAT * 4;
export const BARS = 8;
export const LEN = BAR * BARS;

/**
 * Samples a second *as heard*. A crate cut at 45 rpm plays 1.35x faster, so
 * its songs are made slower and lower by as much: every sound asks for its
 * real pitch and decay and comes out right once the record spins up.
 */
let heard = RATE;
export const cutAt = (speed: number) => {
  heard = RATE * speed;
};
export const STEMS = ["drums", "bass", "music", "vocals"] as const;
/** Envelope columns per bar. */
export const COLS = 1024;

export interface Stem {
  l: Float32Array<ArrayBuffer>;
  r: Float32Array<ArrayBuffer>;
}
export interface Song {
  stems: Stem[];
  /** COLS x BARS RGBA: one channel per stem. */
  env: Uint8Array<ArrayBuffer>;
}

export const TAU = Math.PI * 2;
export const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);
/** How far a note's waveform moves in one sample, for sounds that glide. */
export const inc = (midi: number) => hz(midi) / heard;
export const S16 = BEAT / 4;

export const blank = (): Stem => ({ l: new Float32Array(LEN), r: new Float32Array(LEN) });

/** Mixes `len` samples of `f` in at `at`; tails run round the loop's end. */
export function put(s: Stem, at: number, len: number, gain: number, pan: number, f: (i: number, t: number) => number) {
  const gl = gain * Math.cos(((pan + 1) * Math.PI) / 4);
  const gr = gain * Math.sin(((pan + 1) * Math.PI) / 4);
  const a = Math.round(at);
  for (let i = 0; i < len; i++) {
    const v = f(i, i / heard);
    const k = (a + i) % LEN;
    s.l[k]! += v * gl;
    s.r[k]! += v * gr;
  }
}

/** Seeded, so every visitor's record has the same grooves. */
export function noise(seed: number) {
  let x = seed | 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 2147483648 - 1;
  };
}

/** State-variable filter; `step` takes the cutoff per sample. */
export function svf(q: number) {
  // One result object, reused: a fresh one per sample was most of the
  // synthesis time (millions of allocations before the page could start).
  const out = { lo: 0, band: 0, high: 0 };
  let lastCut = -1;
  let f = 0;
  return (x: number, cut: number) => {
    if (cut !== lastCut) {
      lastCut = cut;
      f = Math.min(1.2, 2 * Math.sin((Math.PI * cut) / heard));
    }
    out.lo += f * out.band;
    out.high = x - out.lo - q * out.band;
    out.band += f * out.high;
    return out;
  };
}

export const saw = (p: number) => 2 * (p - Math.floor(p)) - 1;

export const kick = (s: Stem, at: number, g: number) => {
  let ph = 0;
  put(s, at, 15000, g, 0, (_, t) => {
    ph += (46 + 150 * Math.exp(-t * 38)) / heard;
    return Math.tanh(1.7 * Math.sin(TAU * ph) * Math.exp(-t * 8.5) + 0.5 * Math.exp(-t * 700));
  });
};
export function hat(s: Stem, at: number, g: number, decay: number, pan: number, n: () => number) {
  const f = svf(0.7);
  put(s, at, Math.min(16000, (RATE * 5) / decay), g, pan, (_, t) => f(n(), 8200).high * Math.exp(-t * decay));
}
export function clap(s: Stem, at: number, g: number, n: () => number) {
  const f = svf(0.5);
  put(s, at, 12000, g, 0, (_, t) => f(n(), 1700).band * (Math.exp(-t * 16) * 0.8 + (t < 0.03 ? Math.exp(-((t * 1000) % 10) / 3) : 0)));
}

/** A sung-ish vowel: a buzzing voice through three formants. */
export const VOWELS: Record<string, [number, number, number]> = { a: [800, 1150, 2900], o: [450, 800, 2830], e: [400, 1700, 2600], i: [300, 2200, 3000] };
export function sing(s: Stem, at: number, len: number, midi: number, v: string, g: number, pan = 0) {
  const fs = VOWELS[v]!;
  const bank = fs.map(() => svf(0.09));
  let ph = 0;
  put(s, at, len, g, pan, (i, t) => {
    const f0 = hz(midi) * (1 + 0.006 * Math.sin(TAU * 5.6 * t) * Math.min(1, t * 4));
    ph += f0 / heard;
    const src = saw(ph) * 0.6 + saw(ph * 1.006) * 0.4;
    const e = Math.min(1, i / 500) * Math.min(1, (len - i) / 1800);
    return e * (bank[0]!(src, fs[0]).band + 0.6 * bank[1]!(src, fs[1]).band + 0.22 * bank[2]!(src, fs[2]).band) * 0.22;
  });
}

/** Ping-pong echo, run twice round so the loop's start carries its own tail. */
export function echo(s: Stem, time: number, fb: number, wet: number) {
  const d = Math.round(time);
  const el = new Float32Array(LEN);
  const er = new Float32Array(LEN);
  for (let i = 0; i < LEN * 2; i++) {
    const k = i % LEN;
    const p = (k - d + LEN) % LEN;
    el[k] = s.r[p]! * 0.7 + er[p]! * fb;
    er[k] = s.l[p]! * 0.7 + el[p]! * fb;
  }
  for (let i = 0; i < LEN; i++) {
    s.l[i]! += el[i]! * wet;
    s.r[i]! += er[i]! * wet;
  }
}

/** Glides from one note to another and drives into soft clipping: an 808, or a dhol's bass skin. */
export function boom(s: Stem, at: number, len: number, from: number, to: number, g: number, fast = 14) {
  let ph = 0;
  put(s, at, len, g, 0, (i, t) => {
    const m = to + (from - to) * Math.exp(-t * fast);
    ph += hz(m) / heard;
    const e = Math.min(1, i / 30) * Math.min(1, (len - i) / 1200);
    return e * Math.tanh(2.2 * Math.sin(TAU * ph) + 0.6 * Math.exp(-t * 60));
  });
}

/**
 * A room: four damped combs a side, then two all-passes that smear them.
 * Run twice round, so the loop's first bar already has the last one's tail.
 */
export function room(s: Stem, wet: number, tail = 0.8, damp = 0.35) {
  const side = (x: Float32Array, spread: number) => {
    const out = new Float32Array(LEN);
    for (const ms of [29.7, 37.1, 41.1, 43.7]) {
      const buf = new Float32Array(Math.round((heard * (ms + spread)) / 1000));
      let k = 0;
      let low = 0;
      for (let i = 0; i < LEN * 2; i++) {
        const y = buf[k]!;
        low = y * (1 - damp) + low * damp;
        buf[k] = x[i % LEN]! + low * tail;
        if (++k === buf.length) k = 0;
        if (i >= LEN) out[i - LEN]! += y * 0.25;
      }
    }
    for (const ms of [5, 1.7]) {
      const buf = new Float32Array(Math.round((heard * (ms + spread / 4)) / 1000));
      let k = 0;
      for (let i = -buf.length; i < LEN; i++) {
        const j = (i + LEN) % LEN;
        const y = buf[k]!;
        const v = out[j]! + y * 0.6;
        buf[k] = v;
        if (++k === buf.length) k = 0;
        if (i >= 0) out[i] = y - v * 0.6;
      }
    }
    return out;
  };
  const [l, r] = [side(s.l, 0), side(s.r, 0.9)];
  for (let i = 0; i < LEN; i++) {
    s.l[i]! += l[i]! * wet;
    s.r[i]! += r[i]! * wet;
  }
}

/** A cymbal ringing out. */
export function crash(s: Stem, at: number, g: number, n: () => number) {
  for (const pan of [-0.6, 0.6]) {
    const f = svf(0.8);
    put(s, at, RATE * 1.6, g, pan, (i, t) => f(n(), 5200).high * Math.exp(-t * 3.2) * Math.min(1, (RATE * 1.6 - i) / 2000));
  }
}

/** Air rushing up over the last beats before `to`. */
export function riser(s: Stem, to: number, beats: number, g: number, n: () => number) {
  const f = svf(0.25);
  const len = beats * BEAT;
  put(s, to - len, len, g, 0, (i) => {
    const x = i / len;
    return f(n(), 500 + 6500 * x * x).band * x * x * Math.min(1, (len - i) / 400);
  });
}

/** Ducks a stem under the four-to-the-floor kick. */
export function pump(s: Stem, depth: number) {
  for (let i = 0; i < LEN; i++) {
    const x = Math.min(1, (i % BEAT) / (BEAT * 0.55));
    const g = 1 - depth * (1 - x) ** 2;
    s.l[i]! *= g;
    s.r[i]! *= g;
  }
}

// F minor, two bars a chord: Fm9, Dbmaj7, Abmaj7, Eb.
export const CHORDS = [
  [53, 56, 60, 63, 67],
  [49, 56, 60, 63, 65],
  [51, 56, 60, 63, 67],
  [51, 55, 58, 63, 65],
];
export const ROOTS = [29, 25, 32, 27];

/** House, deck A: warm and rolling. */
export function houseA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(77);
  for (let b = 0; b < BARS * 4; b++) {
    kick(drums, b * BEAT, 0.95);
    if (b % 2) clap(drums, b * BEAT, 0.5, n);
    hat(drums, (b + 0.5) * BEAT, 0.26, 16, 0.15, n);
    for (const q of [1, 3]) hat(drums, b * BEAT + q * S16 + (q === 3 ? 320 : 0), 0.09, 60, q === 1 ? -0.4 : 0.4, n);
  }
  for (const q of [0, 1, 2, 3, 4, 6, 7]) clap(drums, 7 * BAR + 2 * BEAT + q * S16, 0.12 + q * 0.04, n);
  for (let bar = 0; bar < BARS; bar++) {
    const root = ROOTS[bar >> 1]!;
    for (const [at, up] of [[2, 0], [3, 0], [6, 12], [7, 0], [10, 0], [11, 7], [14, 0], [15, 12]] as const) {
      const f = svf(0.35);
      const w = hz(root + up);
      put(bass, bar * BAR + at * S16, S16 * 1.15, 0.5, 0, (i, t) => {
        const e = Math.min(1, i / 60) * Math.min(1, (S16 * 1.15 - i) / 500);
        return e * (f(saw(w * t) + 0.5 * saw(w * 2.003 * t), 180 + 1300 * Math.exp(-t * 26)).lo * 0.7 + 0.5 * Math.sin(TAU * w * t));
      });
    }
    const chord = CHORDS[bar >> 1]!;
    for (const at of [0, 3, 6, 11]) {
      chord.forEach((m, k) => {
        const f = svf(0.5);
        const w = hz(m + 12);
        put(music, bar * BAR + at * S16, 11000, 0.1, (k - 2) * 0.35, (i, t) => {
          const src = saw(w * t) + saw(w * 1.007 * t) + saw(w * 0.994 * t);
          return Math.min(1, i / 90) * Math.exp(-t * 11) * f(src, 500 + 3600 * Math.exp(-t * 15)).lo;
        });
      });
    }
  }
  const line: [number, number, number, string][] = [
    [0, 5, 72, "a"], [6, 2, 70, "o"], [8, 6, 68, "o"], [20, 3, 67, "e"], [24, 7, 68, "a"],
    [64, 5, 72, "a"], [70, 2, 75, "e"], [72, 6, 72, "o"], [84, 3, 70, "e"], [88, 3, 68, "a"], [92, 2, 67, "o"], [94, 2, 65, "o"],
  ];
  for (const [at, len, m, v] of line) sing(vocals, at * S16, len * S16, m, v, 1);
  echo(music, S16 * 3, 0.42, 0.5);
  echo(vocals, S16 * 6, 0.35, 0.35);
  pump(bass, 0.7);
  pump(music, 0.55);
  return [drums, bass, music, vocals];
}

/** House, deck B: darker, a reese and a running arpeggio in the same key. */
export function houseB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(4242);
  for (let b = 0; b < BARS * 4; b++) {
    kick(drums, b * BEAT, 1);
    for (let q = 0; q < 4; q++) hat(drums, b * BEAT + q * S16, q === 2 ? 0.2 : 0.07, q === 2 ? 22 : 70, q % 2 ? 0.5 : -0.5, n);
  }
  for (let bar = 0; bar < BARS; bar++) {
    for (const [at, g] of [[4, 0.55], [7, 0.16], [9, 0.16], [12, 0.55], [15, 0.2]] as const) clap(drums, bar * BAR + at * S16, g, n);
    const w = hz(ROOTS[bar >> 1]! + 12);
    const f = svf(0.28);
    put(bass, bar * BAR, BAR, 0.34, 0, (i, t) => {
      const lfo = 0.5 - 0.5 * Math.cos((TAU * i) / (bar % 2 ? S16 * 2 : S16 * 3));
      const e = Math.min(1, i / 400) * Math.min(1, (BAR - i) / 900);
      const src = saw(w * t) + saw(w * 1.012 * t) + saw(w * 0.988 * t);
      return e * (f(src, 140 + 1500 * lfo ** 2).lo * 0.55 + 0.55 * Math.sin((TAU * w * t) / 2));
    });
    const chord = CHORDS[bar >> 1]!;
    for (let q = 0; q < 16; q++) {
      const m = chord[(q * 3) % 5]! + 12 * (1 + ((q >> 2) % 2));
      const g = svf(0.3);
      const p = hz(m);
      put(music, bar * BAR + q * S16, 7000, q % 4 ? 0.13 : 0.2, Math.sin(q * 1.7) * 0.7, (i, t) => {
        const src = Math.sign(Math.sin(TAU * p * t)) * 0.5 + saw(p * 1.004 * t) * 0.6;
        return Math.min(1, i / 60) * Math.exp(-t * 15) * g(src, 700 + (900 + 2600 * (bar / 7)) * Math.exp(-t * 20)).lo;
      });
    }
  }
  // The hook, chopped the way Selecta chops one: 1, 1/2, 1/4, then 1/8 beats.
  const chops: [number, number][] = [[32, 4], [36, 4], [40, 2], [42, 2], [44, 2], [46, 2], [96, 4], [100, 4], [104, 2], [106, 2], [108, 2], [110, 2]];
  for (let q = 112; q < 120; q++) chops.push([q, 1]);
  for (let q = 240; q < 252; q++) chops.push([q / 2, 0.5]);
  for (const [at, len] of chops) sing(vocals, at * S16, len * S16 * 0.8, at >= 104 ? 72 : 68, at % 4 < 2 ? "a" : "e", 1, at % 2 ? 0.4 : -0.4);
  echo(music, S16 * 3, 0.5, 0.55);
  echo(vocals, S16 * 3, 0.3, 0.3);
  pump(bass, 0.85);
  pump(music, 0.5);
  return [drums, bass, music, vocals];
}

/** Loudest sample of every column, per stem, stretched to 0..255. */
export function envelope(stems: Stem[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(COLS * BARS * 4);
  const cols = COLS * BARS;
  stems.forEach((s, c) => {
    const pk = new Float32Array(cols);
    for (let i = 0; i < LEN; i++) {
      const k = Math.floor((i / LEN) * cols);
      pk[k] = Math.max(pk[k]!, Math.abs(s.l[i]!), Math.abs(s.r[i]!));
    }
    let top = 1e-6;
    let held = 0;
    // Falls smoothly after each peak: single cycles of a bass note aren't grooves.
    for (let k = 0; k < cols * 2; k++) {
      held = Math.max(pk[k % cols]!, held * 0.93);
      if (k >= cols) pk[k - cols] = held;
      top = Math.max(top, held);
    }
    for (let k = 0; k < cols; k++) out[k * 4 + c] = Math.round(255 * Math.min(1, pk[k]! / top));
  });
  return out;
}
