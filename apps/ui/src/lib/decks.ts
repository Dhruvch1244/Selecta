// What every panel needs to know about a deck: its colour, its keys, and how
// to move it by hand without losing the beat.

import { type AnyDeckId, barOfPos, type Deck, posOfBar } from "@selecta/engine";
import { useHintStore } from "./hint";
import { getConductor } from "./set-store";
import { getEngine } from "./store";

export const DECK_COLOR: Record<AnyDeckId, string> = { A: "var(--cyan)", B: "var(--magenta)", C: "var(--violet)", D: "var(--warm)" };

/** Transport keys, one keyboard column per deck (as on a 4-deck controller). */
export const DECK_KEYS: Record<AnyDeckId, { play: string; cue: string; sync: string }> = {
  A: { play: "Q", cue: "A", sync: "Z" },
  B: { play: "W", cue: "S", sync: "X" },
  C: { play: "E", cue: "D", sync: "C" },
  D: { play: "R", cue: "F", sync: "V" },
};

export const MOVE_LABEL: Record<string, string> = {
  start: "Start",
  blend: "Blend",
  bassswap: "Bass swap",
  double_drop: "Double drop",
  filter: "Filter fade",
  echo_out: "Echo out",
  slam: "Slam",
  backspin: "Backspin",
  tape_stop: "Tape stop",
  rewind: "Rewind",
  loop_roll: "Loop roll",
  acapella_build: "Acapella build",
  bootleg: "Bootleg",
  mashup: "Mashup",
  trade: "Drop trade",
  chop_in: "Chop in",
  melt: "Melt",
  roll_in: "Roll in",
  vocal_out: "Vocal out",
  drum_swap: "Drum swap",
  switch_up: "Switch up",
  word_loop: "Word loop",
  poly_loop: "Three over four",
  fake_drop: "Fake drop",
  wash_out: "Reverb wash",
};

/** Hit a deck's hot cue from the keyboard (registered by each deck pod). */
export const cueTriggers: Partial<Record<AnyDeckId, (slot: number) => void>> = {};

/** False (with a hint) while a set's transition is running on this deck: a jump would tear its timing apart. */
export function guarded(deck: Deck): boolean {
  if (!getConductor()?.inTransition(deck)) return true;
  useHintStore.getState().set({ label: "Mid-transition", value: "Press N to finish the transition now, then jump" });
  return false;
}

/**
 * Jump to a bar without losing the beat: on the next beat, landing at the
 * same place in the bar, so the other deck and any loop deck riding this
 * one stay in phase (an instant seek put the set off-beat until the next track).
 */
export function seekInPhase(deck: Deck, pos: number) {
  if (!guarded(deck)) return;
  const g = deck.grid;
  if (!g || !deck.playing) return deck.seek(pos);
  const at = deck.nextBeat(1, getEngine().ctx.currentTime + 0.03);
  const b = deck.bar(at);
  deck.seek(posOfBar(g, Math.max(0, Math.round(barOfPos(g, pos))) + (b - Math.floor(b))), at);
}
