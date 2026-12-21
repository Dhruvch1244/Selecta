// Hot cues: 8 pads per deck. The automatic ones come from the track's
// analysis (where a DJ would mark it: the first bar with music, the drops,
// the breakdowns, the outro); the ones you set override them slot by slot.

import type { Analysis } from "@selecta/protocol";
import { barOfPos, type GridSpec, gridOf, posOfBar, switchesTempo } from "./grid";
import type { Deck } from "./deck";

export const CUE_SLOTS = 8;

export interface Cue {
  slot: number;
  /** Track seconds. */
  pos: number;
  label: string;
  /** Placed from the analysis, not by you. */
  auto: boolean;
}

/** Cues from the analysis, in track order, at most 8: start, drops, breaks, outro. */
export function autoCues(a: Analysis): Cue[] {
  const g = gridOf(a);
  const marks: [number, string][] = [[a.startBar, "Start"]];
  a.drops.slice(0, 3).forEach((b, i) => marks.push([b, a.drops.length > 1 ? `Drop ${i + 1}` : "Drop"]));
  a.breaks.slice(0, 2).forEach((b, i) => marks.push([b, a.breaks.length > 1 ? `Break ${i + 1}` : "Break"]));
  if (a.outroBar > a.startBar && a.outroBar < a.bars) marks.push([a.outroBar, "Outro"]);
  if (a.change) marks.push([a.change.bar, switchesTempo(a) ? `${Math.round(60 / a.change.beat)} BPM` : "Beat shift"]);
  const seen = new Set<number>();
  return marks
    .filter(([b]) => b >= 0 && b < a.bars && !seen.has(b) && seen.add(b))
    .sort((x, y) => x[0] - y[0])
    .slice(0, CUE_SLOTS)
    .map(([b, label], slot) => ({ slot, pos: posOfBar(g, b), label, auto: true }));
}

/** Your cues override the automatic ones in their slots. */
export function mergeCues(auto: Cue[], mine: { slot: number; pos: number; label: string }[]): Cue[] {
  const out = new Map<number, Cue>(auto.map((c) => [c.slot, c]));
  for (const c of mine) if (c.slot >= 0 && c.slot < CUE_SLOTS) out.set(c.slot, { ...c, auto: false });
  return [...out.values()].sort((x, y) => x.slot - y.slot);
}

/** A new cue at `pos`, snapped to the nearest beat (where a quantised CDJ puts it). */
export function snapToBeat(a: GridSpec, pos: number): number {
  return Math.max(0, posOfBar(a, Math.round(barOfPos(a, pos) * 4) / 4));
}

/**
 * Where to land when a cue is hit at a moment `b` bars into the playing
 * bar: the same place in the bar after the cue, so the deck stays in phase
 * with the others (hit it on the last beat before the one to land on the cue).
 */
export function cueLanding(g: GridSpec, cuePos: number, barNow: number): number {
  const frac = barNow - Math.floor(barNow);
  return posOfBar(g, barOfPos(g, cuePos) + frac);
}

/**
 * Jump to a cue: stopped, straight there (cue preview); playing, on the
 * next beat, in phase (see cueLanding).
 */
export function jumpToCue(deck: Deck, pos: number): void {
  const g = deck.grid;
  if (!g || !deck.track) return;
  if (!deck.playing) return deck.seek(pos);
  const at = deck.nextBeat(1, deck.input.context.currentTime + 0.02);
  deck.seek(cueLanding(g, pos, deck.bar(at)), at);
}
