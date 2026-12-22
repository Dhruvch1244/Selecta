// The page's crates: pairs of songs in one style, all synthesised here, all
// in F minor on the same four chords and all at 133⅓ BPM, so the record still
// turns once a bar and either deck mixes into the other. House is the pair
// the page opened with; the others are new styles at the same tempo.

import {
  BAR, BARS, BEAT, blank, CHORDS, clap, echo, envelope, hat, houseA, houseB, hz, kick, noise, pump, put, RATE, ROOTS, S16, saw, sing, type Song, type Stem, svf, TAU,
} from "./music.ts";
import { CRATE_LIST } from "./crate-list.ts";

const snare = (s: Stem, at: number, g: number, n: () => number, tone = 190, decay = 18) => {
  const f = svf(0.6);
  put(s, at, 14000, g, 0, (_, t) => 0.55 * f(n(), 3200).band * Math.exp(-t * decay) + 0.45 * Math.sin(TAU * tone * t) * Math.exp(-t * 30));
};
const rim = (s: Stem, at: number, g: number, pan: number) => put(s, at, 2400, g, pan, (_, t) => Math.sin(TAU * 1700 * t) * Math.exp(-t * 160) + 0.5 * Math.sin(TAU * 520 * t) * Math.exp(-t * 90));

/** A 303-style line: one saw through a resonant filter that snaps open on each note. */
function acid(s: Stem, at: number, len: number, midi: number, g: number, accent: boolean) {
  const f = svf(accent ? 0.09 : 0.16);
  const w = hz(midi);
  put(s, at, len, g, 0, (i, t) => {
    const e = Math.min(1, i / 40) * Math.min(1, (len - i) / 300);
    const cut = 220 + (accent ? 2600 : 1300) * Math.exp(-t * (accent ? 9 : 16));
    return e * Math.tanh(1.6 * f(saw(w * t), cut).lo);
  });
}

/** An 808: a sine that slides from `from` to `to`, driven into soft clipping. */
function boom(s: Stem, at: number, len: number, from: number, to: number, g: number) {
  let ph = 0;
  put(s, at, len, g, 0, (i, t) => {
    const m = to + (from - to) * Math.exp(-t * 14);
    ph += hz(m) / RATE;
    const e = Math.min(1, i / 30) * Math.min(1, (len - i) / 1200);
    return e * Math.tanh(2.2 * Math.sin(TAU * ph) + 0.6 * Math.exp(-t * 60));
  });
}

/** An organ stab: three drawbars, short. */
function organ(s: Stem, at: number, len: number, notes: number[], g: number) {
  notes.forEach((m, k) => {
    const w = hz(m);
    put(s, at, len, g, (k - 2) * 0.3, (i, t) => Math.min(1, i / 50) * Math.min(1, (len - i) / 700) * (Math.sin(TAU * w * t) + 0.5 * Math.sin(TAU * 2 * w * t) + 0.25 * Math.sin(TAU * 3 * w * t)));
  });
}

/** A wobble: a detuned reese through a filter opened by an LFO of `rate` per bar. */
function wobble(s: Stem, at: number, len: number, midi: number, perBar: number, g: number) {
  const f = svf(0.22);
  const w = hz(midi);
  put(s, at, len, g, 0, (i, t) => {
    const lfo = 0.5 - 0.5 * Math.cos((TAU * i * perBar) / BAR);
    const e = Math.min(1, i / 200) * Math.min(1, (len - i) / 600);
    const src = saw(w * t) + saw(w * 1.01 * t) + saw(w * 0.99 * t) + 0.8 * Math.sin(TAU * (w / 2) * t);
    return e * Math.tanh(1.3 * f(src, 90 + 2400 * lfo ** 2).lo) * 0.8;
  });
}

/** A soft pad: the chord held for two bars, slowly opening. */
function pad(s: Stem, bar: number, g = 0.045) {
  CHORDS[bar >> 1]!.forEach((m, k) => {
    const f = svf(0.7);
    const w = hz(m + 12);
    put(s, bar * BAR, 2 * BAR, g, (k - 2) * 0.4, (i, t) => {
      const e = Math.min(1, i / 9000) * Math.min(1, (2 * BAR - i) / 9000);
      return e * f(saw(w * t) + saw(w * 1.005 * t), 600 + 500 * Math.sin(TAU * 0.3 * t)).lo;
    });
  });
}

/** Techno, deck A: a rumbling kick, rolling off-beat bass, dub chords that echo away. */
function technoA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(1301);
  for (let b = 0; b < BARS * 4; b++) {
    kick(drums, b * BEAT, 1);
    hat(drums, (b + 0.5) * BEAT, 0.3, 9, 0.2, n);
    for (const q of [1, 3]) hat(drums, b * BEAT + q * S16, 0.08, 70, q === 1 ? -0.45 : 0.45, n);
    if (b % 2) clap(drums, b * BEAT, 0.32, n);
    if (b % 4 === 3) rim(drums, b * BEAT + 3 * S16, 0.18, 0.5);
    // The rumble: a low tail on every off-beat sixteenth, ducked by the kick.
    const root = ROOTS[(b >> 3) % 4]!;
    for (const q of [1, 2, 3]) {
      const w = hz(root + 12);
      const f = svf(0.4);
      put(bass, b * BEAT + q * S16, S16 * 0.95, 0.42, 0, (i, t) => Math.min(1, i / 40) * Math.min(1, (S16 * 0.95 - i) / 300) * (0.8 * Math.sin(TAU * w * t) + 0.4 * f(saw(w * t), 400 * Math.exp(-t * 30) + 120).lo));
    }
  }
  for (let bar = 0; bar < BARS; bar++) {
    const chord = CHORDS[bar >> 1]!.slice(0, 4);
    for (const at of [3, 10]) {
      chord.forEach((m, k) => {
        const f = svf(0.3);
        const w = hz(m);
        put(music, bar * BAR + at * S16, 6000, 0.13, (k - 1.5) * 0.4, (i, t) => Math.min(1, i / 60) * Math.exp(-t * 18) * f(saw(w * t) + saw(w * 1.01 * t), 300 + 1800 * Math.exp(-t * 24)).lo);
      });
    }
  }
  // A shouted "hey" on the last beat of every other bar, and a held "oh" over the turnaround.
  for (let bar = 1; bar < BARS; bar += 2) sing(vocals, bar * BAR + 3 * BEAT, S16 * 1.5, 72, "e", 1.1);
  sing(vocals, 6 * BAR, BAR, 68, "o", 0.8);
  echo(music, S16 * 3, 0.62, 0.7);
  echo(vocals, S16 * 3, 0.45, 0.45);
  pump(bass, 0.95);
  pump(music, 0.4);
  return [drums, bass, music, vocals];
}

/** Techno, deck B: an acid line that squelches harder each bar, over a drone. */
function technoB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(303);
  for (let b = 0; b < BARS * 4; b++) {
    kick(drums, b * BEAT, 1);
    for (let q = 0; q < 4; q++) hat(drums, b * BEAT + q * S16, q === 2 ? 0.22 : 0.06, q === 2 ? 14 : 80, q % 2 ? 0.35 : -0.35, n);
    if (b % 2) snare(drums, b * BEAT, 0.28, n, 210, 22);
  }
  // Sixteen steps: [semitones over the root, accented]; -1 is a rest.
  const steps: [number, boolean][] = [[0, true], [0, false], [12, false], [-1, false], [0, false], [15, true], [0, false], [10, false], [0, true], [-1, false], [12, false], [0, false], [3, true], [0, false], [7, false], [12, true]];
  for (let bar = 0; bar < BARS; bar++) {
    const root = ROOTS[bar >> 1]! + 12;
    steps.forEach(([up, acc], q) => {
      if (up < 0) return;
      acid(bass, bar * BAR + q * S16, S16 * (acc ? 1.2 : 0.8), root + up, 0.32 + 0.02 * bar, acc || (bar > 4 && q % 3 === 0));
    });
    if (bar % 2 === 0) pad(music, bar);
  }
  for (let bar = 0; bar < BARS; bar += 2) for (const q of [0, 3, 6]) sing(vocals, bar * BAR + 2 * BEAT + q * S16, S16 * 1.6, 75, "a", 0.9, q === 3 ? 0.4 : -0.4);
  echo(bass, S16 * 3, 0.3, 0.25);
  echo(vocals, S16 * 6, 0.4, 0.4);
  pump(music, 0.6);
  return [drums, bass, music, vocals];
}

/** UK garage, deck A: a 2-step beat with swung hats, organ stabs and a pitched-up vocal chop. */
function garageA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(2002);
  const swing = S16 * 0.18;
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    // 2-step: the kick skips the 2 and the 4, the snare takes them.
    for (const at of [0, 7, 10]) kick(drums, o + at * S16, at ? 0.75 : 0.95);
    for (const at of [4, 12]) snare(drums, o + at * S16, 0.42, n);
    for (let q = 0; q < 16; q++) hat(drums, o + q * S16 + (q % 2 ? swing : 0), q % 4 === 2 ? 0.2 : 0.07, q % 4 === 2 ? 20 : 75, q % 2 ? 0.4 : -0.3, n);
    if (bar % 2) rim(drums, o + 15 * S16 + swing, 0.2, -0.4);
    const root = ROOTS[bar >> 1]!;
    for (const [at, len, up] of [[0, 3, 0], [7, 2, 0], [10, 4, 12], [14, 2, 7]] as const) boom(bass, o + at * S16, len * S16, root + up + 5, root + up + 12, 0.42);
    for (const at of [2, 6.5, 11]) organ(music, o + at * S16 + swing, S16 * 1.4, CHORDS[bar >> 1]!.slice(1, 4).map((m) => m + 12), 0.07);
  }
  // The chop: two syllables, pitched up and stuttered like a garage vocal.
  const chop: [number, number, number, string][] = [[2, 1, 77, "i"], [3.5, 1, 75, "o"], [6, 2, 72, "a"], [10, 1, 77, "i"], [11, 1, 77, "i"], [12, 3, 79, "e"]];
  for (let bar = 0; bar < BARS; bar += 2) for (const [at, len, m, v] of chop) sing(vocals, bar * BAR + at * S16 + swing, len * S16 * 0.85, m, v, 1.7, (at % 4) / 4 - 0.4);
  echo(vocals, S16 * 3, 0.35, 0.35);
  echo(music, S16 * 3, 0.3, 0.3);
  pump(music, 0.35);
  return [drums, bass, music, vocals];
}

/** UK garage, deck B: speed garage, four to the floor with a bass that says "woo". */
function garageB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(4040);
  const swing = S16 * 0.15;
  for (let b = 0; b < BARS * 4; b++) {
    kick(drums, b * BEAT, 0.95);
    hat(drums, (b + 0.5) * BEAT + swing, 0.28, 11, 0.25, n);
    if (b % 2) snare(drums, b * BEAT, 0.36, n, 200, 20);
    hat(drums, b * BEAT + 3 * S16 + swing, 0.08, 70, -0.4, n);
  }
  for (let bar = 0; bar < BARS; bar++) {
    const root = ROOTS[bar >> 1]! + 12;
    for (const [at, len] of [[0, 3], [4, 2], [7, 3], [12, 3]] as const) {
      const f = svf(0.18);
      const w = hz(root);
      put(bass, bar * BAR + at * S16, len * S16, 0.36, 0, (i, t) => {
        // The "woo": the filter sweeps up and back down over the note.
        const sweep = Math.sin(Math.PI * Math.min(1, i / (len * S16)));
        const e = Math.min(1, i / 60) * Math.min(1, (len * S16 - i) / 400);
        return e * Math.tanh(1.4 * (f(saw(w * t) + saw(w * 1.008 * t), 150 + 1500 * sweep).lo + 0.6 * Math.sin(TAU * (w / 2) * t)));
      });
    }
    if (bar % 2 === 0) pad(music, bar);
  }
  const line: [number, number, number, string][] = [[0, 6, 72, "o"], [8, 4, 70, "a"], [12, 4, 68, "e"], [64, 6, 72, "o"], [72, 3, 75, "a"], [76, 6, 72, "e"]];
  for (const [at, len, m, v] of line) sing(vocals, at * S16, len * S16, m, v, 0.95);
  echo(vocals, S16 * 6, 0.4, 0.4);
  pump(bass, 0.8);
  pump(music, 0.6);
  return [drums, bass, music, vocals];
}

/** Half-time, deck A: trap at half speed, 808 slides, rolling hats, a bell melody. */
function halfA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(808);
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    for (const at of bar % 2 ? [0, 10] : [0, 6, 11]) kick(drums, o + at * S16, 0.9);
    clap(drums, o + 8 * S16, 0.6, n);
    snare(drums, o + 8 * S16, 0.3, n, 180, 14);
    // Hats in eighths, rolling into triplets and thirty-seconds at the end of each bar.
    for (let q = 0; q < 12; q += 2) hat(drums, o + q * S16, 0.12, 50, 0.3, n);
    if (bar % 2) for (let k = 0; k < 6; k++) hat(drums, o + 12 * S16 + (k * 4 * S16) / 6, 0.09, 70, -0.3, n);
    else for (let k = 0; k < 8; k++) hat(drums, o + 12 * S16 + k * (S16 / 2), 0.07 + k * 0.01, 80, 0.2, n);
    const root = ROOTS[bar >> 1]! + 12;
    boom(bass, o, 6 * S16, root, root, 0.5);
    boom(bass, o + 6 * S16, 5 * S16, root + 7, root, 0.45);
    boom(bass, o + 11 * S16, 5 * S16, root, root + (bar % 2 ? 3 : -2), 0.45);
    const chord = CHORDS[bar >> 1]!;
    for (const [at, k] of [[0, 4], [3, 2], [6, 3], [10, 1], [12, 2], [14, 0]] as const) {
      const w = hz(chord[k]! + 12);
      put(music, o + at * S16, 9000, 0.12, k % 2 ? 0.4 : -0.4, (i, t) => Math.min(1, i / 30) * Math.exp(-t * 7) * (Math.sin(TAU * w * t) + 0.35 * Math.sin(TAU * w * 2.76 * t) * Math.exp(-t * 20)));
    }
  }
  // Ad-libs: "ay" in the gaps.
  for (let bar = 0; bar < BARS; bar++) if (bar % 2) sing(vocals, bar * BAR + 13 * S16, S16 * 1.2, 70, "e", 1.5, 0.5);
  sing(vocals, 3 * BAR + 4 * S16, 4 * S16, 68, "a", 1.4);
  sing(vocals, 7 * BAR + 4 * S16, 4 * S16, 72, "o", 1.4);
  echo(music, S16 * 3, 0.45, 0.45);
  echo(vocals, S16 * 4, 0.35, 0.35);
  return [drums, bass, music, vocals];
}

/** Half-time, deck B: a wobble bass in triplets and quarters, a big snare on 3. */
function halfB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(140);
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    kick(drums, o, 1);
    if (bar % 2) kick(drums, o + 10 * S16, 0.8);
    snare(drums, o + 8 * S16, 0.55, n, 170, 10);
    for (let q = 0; q < 16; q += 2) hat(drums, o + q * S16, q % 4 ? 0.06 : 0.12, 60, q % 4 ? 0.4 : -0.4, n);
    const root = ROOTS[bar >> 1]! + 12;
    // Each bar a different wobble speed: the move people wait for.
    wobble(bass, o, 8 * S16, root, [2, 3, 4, 6][bar % 4]!, 0.42);
    wobble(bass, o + 8 * S16, 8 * S16, bar % 2 ? root + 3 : root, [4, 8, 3, 12][bar % 4]!, 0.42);
    if (bar % 2 === 0) pad(music, bar);
  }
  const line: [number, number, number, string][] = [[0, 8, 68, "o"], [16, 8, 67, "a"], [32, 6, 68, "o"], [40, 6, 70, "e"], [64, 8, 72, "o"], [96, 8, 70, "a"]];
  for (const [at, len, m, v] of line) sing(vocals, at * S16, len * S16, m, v, 0.85);
  echo(vocals, S16 * 6, 0.45, 0.45);
  echo(music, S16 * 4, 0.3, 0.25);
  pump(music, 0.5);
  return [drums, bass, music, vocals];
}

const SONGS: [() => Stem[], () => Stem[]][] = [
  [houseA, houseB],
  [technoA, technoB],
  [garageA, garageB],
  [halfA, halfB],
];

/** Every crate, in CRATE_LIST's order. */
export const CRATES = CRATE_LIST.map((c, i) => ({ ...c, songs: SONGS[i]! }));

/** Both songs of a crate, with their grooves. */
export function compose(crate = 0): [Song, Song] {
  return SONGS[crate]!.map((f) => {
    const stems = f();
    return { stems, env: envelope(stems) };
  }) as [Song, Song];
}

/** Just the grooves, for the picture (computed at build time, see vite.config.ts). */
export function grooves(crate: number): [Uint8Array, Uint8Array] {
  return compose(crate).map((s) => s.env) as [Uint8Array, Uint8Array];
}


