// Tempo rides (see TempoRamp in the planner): the pitch fader walked a hair
// every beat during a track's solo bars, toward the next record's tempo.

import type { SetTrack } from "@selecta/protocol";

/** playbackRate the plan wants at track bar `bar`: `rate`, then linear (in bars) to the ramp's rate. */
export function rateAtBar(t: Pick<SetTrack, "rate" | "ramp">, bar: number): number {
  const r = t.ramp;
  if (!r || bar <= r.fromBar) return t.rate;
  if (bar >= r.toBar) return r.rate;
  return t.rate + ((bar - r.fromBar) / (r.toBar - r.fromBar)) * (r.rate - t.rate);
}

/**
 * A switch-up's tempo curve: over `beats` (at the old speed) the record goes
 * from speed 1 to `ratio`, as 1 + (ratio - 1) * x^p. It plays more (or, slowing
 * down, less) of the song than that many beats, so the ride starts `extra`
 * beats back (or ahead) and `p` makes it end exactly on the old downbeat.
 * Whole bars if the curve stays gentle, else half bars, else beats.
 */
export function switchCurve(beats: number, ratio: number): { extra: number; p: number } {
  const span = beats * (ratio - 1);
  if (Math.abs(span) < 0.5) return { extra: 0, p: 1 };
  for (const unit of [4, 2, 1]) {
    // p + 1 = span / extra: p near 1 is a straight ride.
    const options = [1, 2, 3, 4].map((k) => k * unit * Math.sign(span)).map((extra) => ({ extra, p: span / extra - 1 }));
    const best = options.filter((o) => o.p >= 0.5 && o.p <= 2.5).sort((a, b) => Math.abs(Math.log(a.p)) - Math.abs(Math.log(b.p)))[0];
    if (best) return best;
  }
  return { extra: 0, p: 1 };
}

/** Beats played, and the speed, a fraction `x` into a switch-up. */
export function switchAt(beats: number, ratio: number, p: number, x: number): { played: number; speed: number } {
  const k = Math.min(1, Math.max(0, x));
  return { played: beats * (k + ((ratio - 1) * k ** (p + 1)) / (p + 1)), speed: 1 + (ratio - 1) * k ** p };
}

/** Whether bar `bar` is inside (or just past) a track's ramp: only there does the conductor touch the rate. */
export function inRamp(t: Pick<SetTrack, "ramp">, bar: number): boolean {
  const r = t.ramp;
  return !!r && bar >= r.fromBar && bar <= r.toBar + 1;
}
