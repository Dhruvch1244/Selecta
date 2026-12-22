// A bassline flipped like a bootleg: the riff of another song re-cut over
// the host's drums. A straight 8-bar loop of someone else's bassline sat
// there like wallpaper; a bootleg DJ edits it: the line stops dead on the
// last beat, stabs back in, plays its first beat again, stutters into the
// next phrase, leaves the one out for tension. Pure functions: the hits
// are rendered with `renderChops` (chops.ts) from one slice at the riff's start.

import type { Hit } from "./chops";
import { rng } from "./rng";

/** Two bars (8 beats) of the riff from `base` beats in: the edits a DJ makes to a bassline. */
const UNITS: Record<string, { hits: (base: number) => Hit[]; end: boolean; weight: number }> = {
  straight: { hits: (o) => [run(0, 8, o)], end: false, weight: 1.6 },
  // The line stops dead on the last beat: the drums carry it alone.
  cut: { hits: (o) => [run(0, 7, o)], end: true, weight: 1.2 },
  // ...and stabs back in on the off-beats of the last bar's end.
  stab: { hits: (o) => [run(0, 6, o), hit(6, 0.5, o), hit(6.75, 0.5, o), hit(7.5, 0.5, o)], end: true, weight: 1 },
  // Its first bar again in place of the second: the hook said twice.
  again: { hits: (o) => [run(0, 4, o), run(4, 4, o)], end: false, weight: 1 },
  // The last beat as four quarter-beat repeats of the one: into the next phrase.
  stutter: { hits: (o) => [run(0, 7, o), ...[0, 1, 2, 3].map((k) => hit(7 + k / 4, 0.25, o))], end: true, weight: 1 },
  // The one left out, the line coming in on beat 2: tension before it lands.
  late: { hits: (o) => [run(1, 7, o + 1)], end: false, weight: 0.7 },
  // Triplet stabs over the last two beats.
  triplet: { hits: (o) => [run(0, 6, o), ...[0, 1, 2].map((k) => hit(6 + (2 * k) / 3, 0.6, o + 6))], end: true, weight: 0.8 },
};
const run = (at: number, len: number, off: number): Hit => ({ at, len, src: 0, off, full: true });
const hit = (at: number, len: number, off: number): Hit => ({ at, len, src: 0, off });

/**
 * `bars` bars of a riff `riffBeats` long, re-cut. Each 8 bars opens with the
 * line straight (the crowd has to hear what's being flipped) and closes on
 * an edit that lands the next phrase; no edit twice in a row. Different for
 * each seed.
 */
export function flipPattern(bars: number, seed: number, riffBeats: number): Hit[] {
  const r = rng(seed ^ 0xba55);
  const names = Object.keys(UNITS);
  const out: Hit[] = [];
  let last = "";
  for (let u = 0; u < Math.floor(bars / 2); u++) {
    const opens = u % 4 === 0;
    const closes = u % 4 === 3;
    const pool = opens ? ["straight"] : names.filter((k) => k !== last && (!closes || UNITS[k]!.end));
    const name = r.pick(pool, pool.map((k) => UNITS[k]!.weight));
    last = name;
    const base = (8 * u) % riffBeats;
    for (const x of UNITS[name]!.hits(base)) out.push({ ...x, at: x.at + 8 * u, off: (x.off ?? 0) % riffBeats });
  }
  return out;
}
