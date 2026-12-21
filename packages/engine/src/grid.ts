// Beat-grid maths for one deck, with no Web Audio in sight so it can be
// tested headless. A deck's timeline is a *base line*: at context time `t`
// the track position is `base.pos + (t - base.t) * rate`. Loops, rolls and
// spinbacks (later PRs) temporarily replace audio but resume on the same line
// (slip mode), so the grid never drifts and the conductor can keep
// scheduling the rest of the set against it.

export interface GridSpec {
  /** Seconds per beat at the track's original tempo. */
  beat: number;
  /** Track time of bar 0's downbeat. */
  downbeat0: number;
  /** Where the track switches tempo for good, if it does: `bar`'s downbeat is at `time`, beats last `beat` from there. */
  change?: { bar: number; time: number; beat: number } | null;
}

/** A track's grid, from its analysis. */
export const gridOf = (a: GridSpec): GridSpec => ({ beat: a.beat, downbeat0: a.downbeat0, change: a.change ?? null });

/** Whether a song's second grid is another tempo, not the same beat starting again elsewhere. */
export const switchesTempo = (g: { beat: number; change?: GridSpec["change"] }): boolean => !!g.change && Math.abs(g.change.beat / g.beat - 1) > 0.01;

export interface BaseLine {
  t: number;
  pos: number;
  rate: number;
}

export const posAt = (b: BaseLine, t: number): number => b.pos + (t - b.t) * b.rate;
export const timeOfPos = (b: BaseLine, pos: number): number => b.t + (pos - b.pos) / b.rate;
// The old tempo's last bar can end a hair before or after the new one's first
// downbeat: positions there are held at the switch, so bars never run backwards.
export const posOfBar = (g: GridSpec, bar: number): number =>
  g.change && bar >= g.change.bar ? g.change.time + (bar - g.change.bar) * 4 * g.change.beat : Math.min(g.downbeat0 + bar * 4 * g.beat, g.change?.time ?? Infinity);
export const barOfPos = (g: GridSpec, pos: number): number =>
  g.change && pos >= g.change.time ? g.change.bar + (pos - g.change.time) / (4 * g.change.beat) : Math.min((pos - g.downbeat0) / (4 * g.beat), g.change?.bar ?? Infinity);
/** Seconds per beat (at the original speed) in force at a bar. */
export const beatAtBar = (g: GridSpec, bar: number): number => (g.change && bar >= g.change.bar - 1e-6 ? g.change.beat : g.beat);

/** Context time of the next grid line at or after `t`, in units of `beats` (1 = beat, 4 = bar). */
export function nextGrid(g: GridSpec, b: BaseLine, t: number, beats = 1): number {
  const pos = posAt(b, t);
  const c = g.change;
  const after = c && pos >= c.time - 1e-6;
  const step = beats * (after ? c.beat : g.beat);
  const from = after ? c.time : g.downbeat0;
  const next = from + Math.ceil((pos - from) / step - 1e-6) * step;
  // The old grid's line nearest the switch is the switch itself.
  return timeOfPos(b, c && !after && next > c.time - step / 2 ? c.time : next);
}

/**
 * playbackRate that makes `dst` play at `src`'s tempo, folding octaves so a
 * 87 BPM half-time reading still matches 174. Returns null beyond `maxShift`
 * (no keylock yet: past ~8% the pitch shift is audible, so callers cut instead).
 */
export function matchRate(srcBpm: number, dstBpm: number, maxShift = 0.08): number | null {
  let r = srcBpm / dstBpm;
  while (r > Math.SQRT2) r /= 2;
  while (r < Math.SQRT1_2) r *= 2;
  return Math.abs(r - 1) <= maxShift ? r : null;
}

/**
 * Beat-phase difference between two decks at the same instant, in beats,
 * wrapped to [-0.5, 0.5). 0 = locked. Used by tests and the phase meter.
 */
export function phaseError(ga: GridSpec, ba: BaseLine, gb: GridSpec, bb: BaseLine, t: number): number {
  const pa = barOfPos(ga, posAt(ba, t)) * 4;
  const pb = barOfPos(gb, posAt(bb, t)) * 4;
  const d = (pa - pb) % 1;
  return ((d + 1.5) % 1) - 0.5;
}
