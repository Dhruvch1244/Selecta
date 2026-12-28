// The page's crates: pairs of songs in one style, all synthesised here, all in
// F minor on the same four chords, so either deck mixes into the other. The
// record turns once a bar: at 33⅓ rpm that's 133⅓ BPM. Drum & bass is cut at 45
// rpm, which is 180 BPM exactly, and hardstyle turns at 37½, for its 150.

import {
  BAR, BARS, BEAT, blank, boom, CHORDS, clap, crash, cutAt, echo, envelope, hat, houseA, houseB, hz, inc, kick, LEN, noise, pump, put, riser, room, ROOTS, S16, saw, sing, type Song, type Stem, svf, TAU,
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

/** A two-step break: kick on the one and before the three, snares on two and four, ghosts between. */
function breakbeat(drums: Stem, n: () => number, ghosts: readonly (readonly [number, number])[], hats: number) {
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    for (const at of bar % 4 === 3 ? [0, 6, 10] : [0, 10]) kick(drums, o + at * S16, 0.95);
    for (const at of [4, 12]) {
      snare(drums, o + at * S16, 0.62, n, 205, 17);
      clap(drums, o + at * S16, 0.2, n);
    }
    for (const [at, g] of ghosts) snare(drums, o + at * S16, g, n, 230, 34);
    for (let q = 0; q < 16; q++) hat(drums, o + q * S16, (q % 4 === 2 ? 0.17 : q % 2 ? 0.05 : 0.1) * hats, q % 4 === 2 ? 24 : 62, q % 2 ? 0.45 : -0.35, n);
  }
  // The turnaround: a snare rush into the top of the record.
  for (let q = 0; q < 6; q++) snare(drums, 7 * BAR + (13 + q / 2) * S16, 0.18 + q * 0.06, n, 215 + q * 8, 28);
}

/** Drum & bass, deck A: liquid. A rolling sub, electric piano, a long sung line. */
function dnbA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(1745);
  breakbeat(drums, n, [[7, 0.13], [9, 0.1], [15, 0.14]], 2);
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    const root = ROOTS[bar >> 1]! + 12;
    for (const [at, len, up] of [[0, 4, 0], [5, 2, 0], [7, 3, 0], [11, 2, 7], [13, 3, bar % 2 ? 3 : -2]] as const) {
      const f = svf(0.4);
      const w = hz(root + up);
      put(bass, o + at * S16, len * S16, 0.5, 0, (i, t) => Math.min(1, i / 200) * Math.min(1, (len * S16 - i) / 900) * (0.95 * Math.sin(TAU * w * t) + 0.5 * f(saw(w * t) + saw(w * 1.009 * t), 260 + 380 * Math.exp(-t * 7)).lo));
    }
    // Electric piano: a sine bent by another that dies away.
    CHORDS[bar >> 1]!.forEach((m, k) => {
      const w = hz(m + 12);
      for (const [at, g] of [[0, 0.12], [6, 0.08], [11, 0.09]] as const) put(music, o + at * S16 + k * 180, S16 * 6, g, (k - 2) * 0.32, (i, t) => Math.min(1, i / 60) * Math.min(1, (S16 * 6 - i) / 1500) * Math.exp(-t * 3.4) * Math.sin(TAU * w * t + 1.7 * Math.exp(-t * 7) * Math.sin(TAU * w * t)));
    });
    if (bar % 2 === 0) pad(music, bar, 0.03);
  }
  const line: [number, number, number, string][] = [[0, 10, 72, "o"], [12, 4, 75, "a"], [16, 12, 70, "a"], [32, 10, 68, "o"], [44, 4, 70, "e"], [48, 14, 72, "a"], [64, 10, 75, "o"], [76, 4, 77, "a"], [80, 12, 75, "e"], [96, 10, 72, "a"], [108, 4, 70, "o"], [112, 12, 67, "o"]];
  for (const [at, len, m, v] of line) sing(vocals, at * S16, len * S16, m, v, 0.75);
  echo(vocals, S16 * 6, 0.45, 0.4);
  echo(music, S16 * 3, 0.35, 0.3);
  return [drums, bass, music, vocals];
}

/** Drum & bass, deck B: jump up. A foghorn that asks and a wobble that answers. */
function dnbB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(4545);
  breakbeat(drums, n, [[7, 0.16], [14, 0.12]], 2.4);
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    const root = ROOTS[bar >> 1]! + 12;
    // The horn: a square through a mouth that opens and shuts, sliding down at the end.
    for (const [at, len] of bar % 2 ? [[0, 3], [3, 3], [6, 2]] as const : [[0, 6]] as const) {
      const [f, g] = [svf(0.12), svf(0.3)];
      let ph = 0;
      put(bass, o + at * S16, len * S16, 0.42, 0, (i, t) => {
        const x = i / (len * S16);
        ph += inc(root + 12 - 5 * x * x);
        const src = Math.tanh(5 * Math.sin(TAU * ph)) + 0.7 * saw(ph * 1.006);
        const open = 260 + 1700 * Math.sin(Math.PI * Math.min(1, x * 1.15)) ** 2;
        return Math.min(1, i / 80) * Math.min(1, (len * S16 - i) / 500) * Math.tanh(1.1 * f(src, open).lo + 0.5 * g(src, 900).band + 0.7 * Math.sin(Math.PI * ph)) * (1 - 0.1 * Math.exp(-t * 40));
      });
    }
    wobble(bass, o + 8 * S16, 8 * S16, root + (bar % 4 === 3 ? 3 : 0), bar % 2 ? 24 : 16, 0.4);
    for (const at of [3, 9, 14]) organ(music, o + at * S16, S16 * 1.1, CHORDS[bar >> 1]!.slice(1, 4).map((m) => m + 12), 0.06);
  }
  // The MC: short words thrown on the off-beats, tightening into the turnaround.
  for (let bar = 0; bar < BARS; bar++) for (const [at, len, m, v] of bar % 2 ? [[10, 1.5, 70, "e"], [13, 2, 68, "a"]] as const : [[2, 1.5, 68, "o"], [4, 1.5, 68, "o"], [6, 2.5, 72, "a"]] as const) sing(vocals, bar * BAR + at * S16, len * S16 * 0.9, m, v, 1.25, at % 4 ? 0.3 : -0.3);
  echo(vocals, S16 * 3, 0.35, 0.3);
  echo(music, S16 * 3, 0.5, 0.5);
  return [drums, bass, music, vocals];
}

/** One stroke of a dhol: the bass skin (a stick that dives) and the treble one (a dry crack). */
function dhol(s: Stem, at: number, low: number, high: number, n: () => number) {
  if (low) boom(s, at, S16 * 2.6, 47, 34, 0.55 * low, 22);
  if (!high) return;
  const f = svf(0.22);
  put(s, at, 5200, 0.5 * high, 0.25, (_, t) => (f(n(), 1450).band * 0.9 + 0.5 * Math.sin(TAU * 430 * t)) * Math.exp(-t * 46));
}
/** The chaal: "dha na na na, na dha dha na", swung. Each stroke: [eighth, bass skin, treble skin]. */
const CHAAL = [[0, 1, 1], [1, 0, 0.55], [2, 0, 0.8], [3, 0, 0.5], [4, 0, 0.9], [5, 0.85, 0.6], [6, 1, 0.9], [7, 0, 0.55]] as const;
const LILT = S16 * 0.42;
/** A tumbi: one steel string, plucked hard and high. */
function tumbi(s: Stem, at: number, midi: number, g: number) {
  const f = svf(0.14);
  const w = hz(midi);
  put(s, at, 5600, g, -0.2, (i, t) => Math.min(1, i / 12) * Math.exp(-t * 17) * (f(saw(w * t) + 0.5 * saw(w * 2.004 * t), 2600 + 2400 * Math.exp(-t * 50)).lo + 0.4 * f(0, 2600).band));
}

/** Bhangra, deck A: the dhol leads, the tumbi never stops, everyone shouts. */
function bhangraA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(1947);
  const riff = [77, 77, 80, 77, 79, 77, 75, 77, 72, 75, 77, 75, 79, 77, 75, 72];
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    for (const [e, lo, hi] of CHAAL) dhol(drums, o + e * 2 * S16 + (e % 2 ? LILT : 0), lo, hi, n);
    // A roll of treble strokes turns every fourth bar over.
    if (bar % 4 === 3) for (let q = 0; q < 8; q++) dhol(drums, o + (12 + q / 2) * S16, 0, 0.35 + q * 0.07, n);
    for (let b = 0; b < 4; b++) {
      kick(drums, o + b * BEAT, 0.6);
      hat(drums, o + (b + 0.5) * BEAT + LILT, 0.32, 22, -0.3, n);
      if (b % 2) clap(drums, o + b * BEAT, 0.3, n);
    }
    const root = ROOTS[bar >> 1]! + 12;
    for (const [at, len, up] of [[0, 3, 0], [5, 2, 0], [6, 3, 0], [10, 2, 7], [12, 3, bar % 2 ? 10 : 0]] as const) boom(bass, o + at * S16, len * S16, root + up, root + up, 0.4);
    for (let q = 0; q < 16; q++) if (bar % 2 || q < 12 || q % 2 === 0) tumbi(music, o + q * S16 + (q % 4 === 3 ? LILT * 0.6 : 0), riff[(q + (bar % 4 === 2 ? 4 : 0)) % 16]!, q % 4 ? 0.2 : 0.3);
    if (bar % 2 === 0) pad(music, bar, 0.022);
  }
  const line: [number, number, number, string][] = [[0, 3, 72, "a"], [3, 3, 75, "a"], [6, 5, 77, "e"], [16, 3, 75, "o"], [19, 3, 72, "a"], [22, 6, 70, "a"], [64, 3, 77, "a"], [67, 3, 79, "e"], [70, 6, 77, "a"], [80, 3, 75, "a"], [83, 3, 72, "o"], [86, 7, 72, "a"]];
  for (const [at, len, m, v] of line) sing(vocals, at * S16, len * S16, m, v, 0.95);
  // "Hoi!" from the whole room.
  for (const bar of [2, 3, 6, 7]) for (const at of [4, 12]) for (const m of [60, 63, 67]) sing(vocals, bar * BAR + at * S16, S16 * 1.3, m, "o", 0.55, (m - 63) / 6);
  echo(music, S16 * 3, 0.3, 0.22);
  return [drums, bass, music, vocals];
}

/** Bhangra, deck B: desi bass. Half-time 808s under dhol fills and a flute that slides. */
function bhangraB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(1984);
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    for (const at of bar % 2 ? [0, 5, 10] : [0, 10]) kick(drums, o + at * S16, 0.9);
    clap(drums, o + 8 * S16, 0.6, n);
    snare(drums, o + 8 * S16, 0.35, n, 185, 15);
    for (const [e, lo, hi] of CHAAL) if (e % 4 !== 0) dhol(drums, o + e * 2 * S16 + (e % 2 ? LILT : 0), bar % 2 ? lo * 0.6 : 0, hi * 0.65, n);
    for (let q = 0; q < 16; q += 2) hat(drums, o + q * S16, 0.17, 45, 0.3, n);
    if (bar % 2) for (let k = 0; k < 6; k++) hat(drums, o + 12 * S16 + (k * 4 * S16) / 6, 0.15, 70, -0.3, n);
    const root = ROOTS[bar >> 1]! + 12;
    boom(bass, o, 5 * S16, root + 12, root, 0.5);
    boom(bass, o + 5 * S16, 4 * S16, root, root, 0.42);
    boom(bass, o + 10 * S16, 6 * S16, root + 7, root + (bar % 2 ? 3 : 0), 0.48);
  }
  // The flute: breath, a scoop up into each note, and a slow shake on the long ones.
  const tune: [number, number, number][] = [[0, 6, 77], [6, 2, 79], [8, 6, 80], [14, 2, 79], [16, 10, 77], [28, 4, 75], [32, 6, 72], [38, 2, 75], [40, 10, 77], [56, 6, 75], [64, 6, 80], [70, 2, 82], [72, 6, 84], [78, 2, 82], [80, 12, 79], [96, 6, 77], [102, 2, 75], [104, 14, 72]];
  for (const [at, len, m] of tune) {
    const f = svf(0.3);
    let ph = 0;
    put(music, at * S16, len * S16, 0.2, 0.15, (i, t) => {
      ph += inc(m - 1.4 * Math.exp(-t * 22) + 0.16 * Math.sin(TAU * 5.4 * t) * Math.min(1, t * 3));
      return Math.min(1, i / 700) * Math.min(1, (len * S16 - i) / 1400) * (Math.sin(TAU * ph) + 0.28 * Math.sin(TAU * 2 * ph) + 0.12 * Math.sin(TAU * 3 * ph) + 0.22 * f(n(), hz(m) * 2).band);
    });
  }
  for (let bar = 0; bar < BARS; bar += 2) pad(music, bar, 0.03);
  for (const bar of [1, 3, 5, 7]) for (const [at, m, v] of [[8, 68, "a"], [10, 68, "a"], [12, 70, "e"]] as const) sing(vocals, bar * BAR + at * S16, S16 * 1.5, m, v, 1.3, at === 10 ? 0.4 : -0.2);
  sing(vocals, 4 * BAR, 12 * S16, 72, "a", 0.8);
  echo(music, S16 * 6, 0.4, 0.3);
  echo(vocals, S16 * 3, 0.35, 0.35);
  return [drums, bass, music, vocals];
}

/** Rave, deck A: the hands-in-the-air one. Supersaws, a donk on every off-beat, a chorus. */
function raveA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(1992);
  for (let b = 0; b < BARS * 4; b++) {
    kick(drums, b * BEAT, 1);
    hat(drums, (b + 0.5) * BEAT, 0.34, 10, 0.15, n);
    for (const q of [1, 3]) hat(drums, b * BEAT + q * S16, 0.08, 66, q === 1 ? -0.45 : 0.45, n);
    if (b % 2) clap(drums, b * BEAT, 0.5, n);
    const root = ROOTS[(b >> 3) % 4]! + 12;
    for (const q of [2, 3]) {
      const f = svf(0.3);
      const w = hz(root + (q === 3 && b % 4 === 3 ? 12 : 0));
      put(bass, b * BEAT + q * S16, S16 * 0.95, q === 2 ? 0.55 : 0.4, 0, (i, t) => Math.min(1, i / 40) * Math.min(1, (S16 * 0.95 - i) / 400) * (Math.sin(TAU * w * t) + 0.5 * f(saw(w * t), 200 + 2200 * Math.exp(-t * 30)).lo));
    }
  }
  // The anthem: chords in the rhythm everyone knows, opening up bar by bar.
  for (let bar = 0; bar < BARS; bar++) {
    const chord = CHORDS[bar >> 1]!;
    for (const [at, len] of [[0, 3], [3, 3], [6, 2], [8, 3], [11, 3], [14, 2]] as const) {
      for (const [k, m] of [chord[1]!, chord[2]!, chord[4]!].entries()) {
        const top = m + 12 + (k === 2 && at === 11 ? 2 : 0);
        for (const [cents, pan] of [[-14, -0.8], [-5, -0.3], [0, 0], [6, 0.35], [15, 0.8]] as const) {
          const f = svf(0.6);
          const w = hz(top + cents / 100);
          put(music, bar * BAR + at * S16, len * S16, 0.062, pan, (i, t) => Math.min(1, i / 60) * Math.min(1, (len * S16 - i) / 500) * (0.55 + 0.45 * Math.exp(-t * 6)) * f(saw(w * t + k * 0.31 + pan), 1400 + 650 * bar + 2600 * Math.exp(-t * 10)).lo);
        }
      }
    }
  }
  const line: [number, number, number, string][] = [[0, 6, 72, "o"], [6, 5, 75, "o"], [12, 4, 72, "a"], [16, 12, 77, "o"], [32, 6, 72, "o"], [38, 5, 75, "o"], [44, 4, 79, "a"], [48, 12, 75, "a"], [64, 6, 80, "o"], [70, 5, 79, "o"], [76, 4, 75, "a"], [80, 12, 77, "o"], [96, 6, 75, "e"], [102, 5, 72, "o"], [108, 16, 72, "a"]];
  for (const [at, len, m, v] of line) for (const [up, pan, g] of [[0, 0, 0.7], [-12, -0.5, 0.35], [0.12, 0.5, 0.35]] as const) sing(vocals, at * S16, len * S16, m + up, v, g, pan);
  echo(vocals, S16 * 6, 0.4, 0.35);
  pump(bass, 0.6);
  pump(music, 0.8);
  return [drums, bass, music, vocals];
}

/** Rave, deck B: breaks and a hoover, 1992 in a field. */
function raveB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(303303);
  breakbeat(drums, n, [[3, 0.14], [7, 0.2], [9, 0.16], [15, 0.2]], 1.6);
  for (let b = 0; b < BARS * 4; b++) kick(drums, b * BEAT, 0.55);
  for (let bar = 0; bar < BARS; bar++) {
    const o = bar * BAR;
    const root = ROOTS[bar >> 1]! + 12;
    for (const [at, len] of [[0, 2], [3, 2], [6, 2], [10, 2], [13, 2]] as const) boom(bass, o + at * S16, len * S16, root + 12, root, 0.42, 30);
    // The hoover: a fat detuned saw that falls into its note.
    for (const [at, len, up] of bar % 2 ? [[0, 3, 0], [3, 3, 3], [6, 6, -2]] as const : [[0, 10, 0]] as const) {
      for (const [d, pan] of [[-0.18, -0.6], [0, 0], [0.18, 0.6], [-12, 0]] as const) {
        let ph = pan;
        put(music, o + at * S16, len * S16, 0.1, pan, (i, t) => {
          ph += inc(root + 24 + up + d + 9 * Math.exp(-t * 16) + 0.25 * Math.sin(TAU * 6 * t));
          return Math.min(1, i / 80) * Math.min(1, (len * S16 - i) / 900) * (saw(ph) + 0.6 * Math.sign(Math.sin(TAU * ph) - 0.6 * Math.sin(TAU * 0.7 * t)));
        });
      }
    }
    for (const at of [2, 5, 8, 11, 14]) if (bar > 3) organ(music, o + at * S16, S16 * 1.2, CHORDS[bar >> 1]!.slice(1).map((m) => m + 12), 0.05);
  }
  for (const bar of [1, 3, 5]) for (const q of [8, 10, 12]) sing(vocals, bar * BAR + q * S16, S16 * 1.6, q === 12 ? 79 : 77, q === 12 ? "a" : "i", 1.15, q === 10 ? 0.4 : -0.4);
  for (let q = 0; q < 12; q++) sing(vocals, 7 * BAR + (4 + q) * S16, S16 * 0.8, 72 + (q >> 1), "a", 1.1, q % 2 ? 0.4 : -0.4);
  echo(vocals, S16 * 3, 0.45, 0.45);
  echo(music, S16 * 3, 0.3, 0.2);
  pump(music, 0.5);
  return [drums, bass, music, vocals];
}

/** A hardstyle kick's tail: a pitched sine driven until it is nearly square, choked before the next one. */
function tail(s: Stem, at: number, len: number, midi: number, g: number) {
  const f = svf(0.5);
  let ph = 0;
  put(s, at, len, g, 0, (i, t) => {
    ph += inc(midi) * (1 + 3.6 * Math.exp(-t * 42));
    const e = Math.min(1, i / 40) * Math.min(1, (len - i) / 1600) * (0.45 + 0.55 * Math.exp(-t * 5));
    return e * f(Math.tanh(5.5 * Math.sin(TAU * ph) + 1.4 * Math.sin(TAU * 2 * ph)), 260 + 3400 * Math.exp(-t * 16)).lo;
  });
}
/** The hard kick's knock, over its tail. */
const tok = (s: Stem, at: number, g: number) => {
  const f = svf(1.1);
  let ph = 0;
  put(s, at, 5200, g, 0, (_, t) => {
    ph += inc(50) * (1 + 6 * Math.exp(-t * 60));
    return f(0.9 * Math.tanh(4 * Math.sin(TAU * ph)) * Math.exp(-t * 34), 2600).lo;
  });
};
/** Seven saws a few cents apart, across the room. */
function supersaw(s: Stem, at: number, len: number, midi: number, g: number, open: number) {
  for (const [cents, pan] of [[-19, -0.9], [-11, -0.5], [-4, -0.2], [0, 0], [5, 0.25], [12, 0.55], [20, 0.9]] as const) {
    const f = svf(0.55);
    const w = hz(midi + cents / 100);
    put(s, at, len, g, pan, (i, t) => Math.min(1, i / 50) * Math.min(1, (len - i) / 700) * (0.6 + 0.4 * Math.exp(-t * 7)) * f(saw(w * t + cents * 0.137), open + 2400 * Math.exp(-t * 9)).lo);
  }
}

/** Hardstyle, deck A: the euphoric one. A melody for a whole field over a kick that sings its bass. */
function hardA(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(2010);
  for (let b = 0; b < BARS * 4; b++) {
    tok(drums, b * BEAT, 1.05);
    tail(bass, b * BEAT, BEAT * 0.94, ROOTS[(b >> 3) % 4]!, 0.52);
    hat(drums, (b + 0.5) * BEAT, 0.3, 11, 0.15, n);
    for (const q of [1, 3]) hat(drums, b * BEAT + q * S16, 0.07, 70, q === 1 ? -0.45 : 0.45, n);
    if (b % 2) clap(drums, b * BEAT, 0.42, n);
  }
  // Two phrases, asked and answered; the second climbs.
  const tune: [number, number, number][] = [
    [0, 3, 72], [3, 3, 75], [6, 2, 77], [8, 3, 80], [11, 3, 79], [14, 2, 75], [16, 6, 77], [22, 2, 75], [24, 4, 72], [28, 4, 68],
    [32, 3, 72], [35, 3, 75], [38, 2, 77], [40, 3, 80], [43, 3, 82], [46, 2, 84], [48, 8, 82], [56, 4, 80], [60, 4, 79],
  ];
  for (const half of [0, 64]) for (const [at, len, m] of tune) {
    supersaw(music, (half + at) * S16, len * S16, m, 0.075, half ? 5200 : 3400);
    supersaw(music, (half + at) * S16, len * S16, m - 12, 0.04, 2600);
  }
  for (let bar = 0; bar < BARS; bar += 2) pad(music, bar, 0.05);
  const line: [number, number, number, string][] = [[0, 8, 72, "o"], [8, 6, 75, "a"], [16, 12, 77, "o"], [32, 8, 72, "o"], [40, 6, 75, "a"], [48, 14, 79, "e"], [64, 8, 80, "o"], [72, 6, 79, "a"], [80, 12, 77, "o"], [96, 8, 75, "e"], [104, 6, 77, "a"], [112, 14, 72, "a"]];
  for (const [at, len, m, v] of line) for (const [up, pan, g] of [[0, 0, 0.75], [-12, -0.5, 0.35], [0.12, 0.5, 0.35]] as const) sing(vocals, at * S16, len * S16, m + up, v, g, pan);
  echo(music, S16 * 3, 0.35, 0.25);
  echo(vocals, S16 * 6, 0.4, 0.35);
  pump(music, 0.75);
  return [drums, bass, music, vocals];
}

/** Hardstyle, deck B: raw. Reverse bass between the kicks and a lead that screams. */
function hardB(): Stem[] {
  const [drums, bass, music, vocals] = [blank(), blank(), blank(), blank()];
  const n = noise(150150);
  for (let b = 0; b < BARS * 4; b++) {
    const root = ROOTS[(b >> 3) % 4]! + 12;
    tok(drums, b * BEAT, 1.1);
    hat(drums, (b + 0.5) * BEAT, 0.24, 16, -0.2, n);
    if (b % 2) snare(drums, b * BEAT, 0.3, n, 200, 20);
    if (b % 16 === 15) for (let q = 0; q < 4; q++) tok(drums, b * BEAT + q * S16, 0.7);
    // The reverse bass: swells into the next kick, on every off-beat.
    tail(bass, b * BEAT, S16 * 1.7, root - 12, 0.4);
    const f = svf(0.35);
    const w = hz(root);
    put(bass, b * BEAT + 1.8 * S16, S16 * 2.1, 0.4, 0, (i, t) => {
      const x = i / (S16 * 2.1);
      return Math.sin(Math.PI * x ** 0.75) * f(Math.tanh(3 * (saw(w * t) + 0.6 * saw(w * 1.004 * t))), 220 + 900 * x).lo;
    });
  }
  // The screech: a saw forced through a throat that opens and shuts.
  const cries: [number, number, number, number][] = [[0, 3, 77, 1], [3, 3, 77, 2], [6, 2, 80, 1], [8, 6, 77, 3], [14, 2, 75, 1], [16, 3, 72, 1], [19, 3, 72, 2], [22, 2, 75, 1], [24, 8, 84, 4]];
  for (let r = 0; r < 4; r++) for (const [at, len, m, rate] of cries) {
    const up = r === 3 && at > 15 ? 3 : 0;
    const [a, b] = [svf(0.12), svf(0.16)];
    let ph = 0;
    put(music, (r * 32 + at) * S16, len * S16, 0.2, at % 4 ? 0.25 : -0.15, (i, t) => {
      ph += inc(m + up + 7 * Math.exp(-t * 30) + 0.3 * Math.sin(TAU * 7 * t));
      const throat = 0.5 - 0.5 * Math.cos((TAU * rate * i) / (len * S16));
      const src = Math.tanh(3 * saw(ph));
      return Math.min(1, i / 60) * Math.min(1, (len * S16 - i) / 700) * Math.tanh(1.5 * (a(src, 700 + 2300 * throat).band + 0.7 * b(src, 2200 + 1700 * (1 - throat)).band));
    });
  }
  // The crowd shouts on the last beats of every other bar.
  for (let bar = 1; bar < BARS; bar += 2) for (const at of bar % 4 === 3 ? [8, 10, 12, 14] : [8, 12]) for (const [m, pan] of [[60, -0.5], [67, 0.5], [72, 0]] as const) sing(vocals, bar * BAR + at * S16, S16 * 1.5, m, "e", 0.6, pan);
  echo(music, S16 * 3, 0.35, 0.3);
  echo(vocals, S16 * 3, 0.4, 0.4);
  pump(music, 0.6);
  return [drums, bass, music, vocals];
}

/** What every song gets on its way to the cutting desk: a room, a lift into each half, one level. */
function master(stems: Stem[], i: number): Stem[] {
  const [drums, , music, vocals] = stems as [Stem, Stem, Stem, Stem];
  const n = noise(5150 + i);
  room(music, 0.2);
  room(vocals, 0.32, 0.84);
  // The band's balance, measured against the drums: a voice never on top of
  // them, a tune never lost under them.
  const rms = (s: Stem) => {
    let e = 0;
    for (let k = 0; k < LEN; k += 7) e += s.l[k]! ** 2 + s.r[k]! ** 2;
    return Math.sqrt(e) || 1;
  };
  const level = (s: Stem, lo: number, hi: number) => {
    const r = rms(s) / rms(drums);
    const g = Math.min(hi, Math.max(lo, r)) / r;
    for (const c of [s.l, s.r]) for (let k = 0; k < LEN; k++) c[k]! *= g;
  };
  level(music, 0.3, 0.45);
  level(vocals, 0.3, 0.52);
  crash(drums, 0, 0.16, n);
  crash(drums, 4 * BAR, 0.1, n);
  riser(music, 4 * BAR, 4, 0.1, n);
  riser(music, LEN, 8, 0.16, n);
  let sum = 0;
  for (let k = 0; k < LEN; k += 7) sum += stems.reduce((a, s) => a + s.l[k]! + s.r[k]!, 0) ** 2;
  // Matching loudness, so a new crate doesn't jump out of the speakers.
  const g = 0.5 / Math.sqrt(sum / (LEN / 7));
  for (const s of stems) for (const c of [s.l, s.r]) for (let k = 0; k < LEN; k++) c[k]! *= g;
  return stems;
}

const SONGS: [() => Stem[], () => Stem[]][] = [
  [houseA, houseB],
  [technoA, technoB],
  [garageA, garageB],
  [halfA, halfB],
  [dnbA, dnbB],
  [bhangraA, bhangraB],
  [raveA, raveB],
  [hardA, hardB],
];

/** Every crate, in CRATE_LIST's order. */
export const CRATES = CRATE_LIST.map((c, i) => ({ ...c, songs: SONGS[i]! }));

/** Both songs of a crate, with their grooves. */
export function compose(crate = 0): [Song, Song] {
  cutAt(CRATE_LIST[crate]!.rpm / (100 / 3));
  return SONGS[crate]!.map((f, i) => {
    const stems = master(f(), i);
    return { stems, env: envelope(stems) };
  }) as [Song, Song];
}

/** Just the grooves, for the picture (computed at build time, see vite.config.ts). */
export function grooves(crate: number): [Uint8Array, Uint8Array] {
  return compose(crate).map((s) => s.env) as [Uint8Array, Uint8Array];
}
