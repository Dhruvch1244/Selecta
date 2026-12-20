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

/** Whether bar `bar` is inside (or just past) a track's ramp: only there does the conductor touch the rate. */
export function inRamp(t: Pick<SetTrack, "ramp">, bar: number): boolean {
  const r = t.ramp;
  return !!r && bar >= r.fromBar && bar <= r.toBar + 1;
}
