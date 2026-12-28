// Turns one planned transition into concrete, timed mixer moves. Pure: it
// takes "when is outgoing bar N?" as a function and returns automation
// events, so every transition's choreography is unit-tested without an
// AudioContext. The conductor applies the events to real AudioParams.

import type { Transition, TransitionKind } from "@selecta/protocol";
import type { Bed } from "./acapella";
import { type Floor, SLOT_BARS, SLOTS } from "./answers";
import { seedOf } from "./rng";

/** `music` and `drums` are the instrumental's two parts, on tracks with a drum stem. */
export type Target = "fader" | "low" | "mid" | "high" | "hp" | "lp" | "vox" | "inst" | "music" | "drums";
export type Side = "out" | "in";

export interface Move {
  side: Side;
  target: Target;
  /** Context time the move starts (a step) or the ramp begins. */
  at: number;
  value: number;
  /** If set, ramp linearly from the value in force at `at` to `value` by `until`. */
  until?: number;
}

export interface TransitionSchedule {
  kind: TransitionKind;
  /** When the incoming deck starts playing (its in_bar lands here). */
  startIn: number;
  /** When the incoming deck becomes "the" deck for readouts and lyrics. */
  handoverAt: number;
  /** When the outgoing deck is silent and can be stopped. */
  outEndsAt: number;
  moves: Move[];
  echo?: { at: number; until: number; delaySec: number };
  /** An effect on the outgoing deck that *is* the exit (backspin, rewind...). */
  exitFx?: { id: string; at: number; until: number };
}

export const KILL_DB = -40;
/**
 * The "vocal pocket": how far the bed's mids (250 Hz-2.5 kHz, where a voice
 * lives) dip while another track's vocal sings over it. A full-level bed
 * buried acapellas and mashup vocals ("vocals are quite low at times");
 * -4 dB on the bed reads as the vocal coming forward by about as much,
 * without the bed sounding thin.
 */
export const POCKET_DB = -4;
/** How far the incoming's hats wait under the outgoing's in a blend or bass swap, until the swap. */
export const BLEND_HIGH_DB = -8;
/** The mids of whichever song isn't leading a long blend. */
export const BLEND_MID_DB = -7;
/** How far the outgoing's hats step back under the incoming's in a double drop. */
export const DD_HIGH_DB = -9;
/**
 * "chop_in": when the incoming is cut in, [from, to) in beats, bar by bar. A
 * stab on the 4, then the off-beats, then every eighth, and it stays.
 */
const STABS_A: [number, number][][] = [
  [[3, 4]],
  [[3, 4]],
  [[1, 2], [3, 4]],
  [[1, 2], [3, 4]],
  [[1, 2], [2.5, 3], [3.5, 4]],
  [[1, 2], [2.5, 3], [3.5, 4]],
  [[0, 2], [3, 4]],
  [[0.5, 1], [1.5, 2], [2.5, 3], [3.5, 4]],
];
/** The same idea, other rhythms: answers on the off-beats; a push on the "and" of 4; triplet-feel stabs. */
const STABS_B: [number, number][][] = [
  [[2.5, 3], [3.5, 4]],
  [[3, 4]],
  [[0.5, 1], [2.5, 3], [3.5, 4]],
  [[1.5, 2], [3.5, 4]],
  [[0.5, 1], [1.5, 2], [2.5, 3], [3.5, 4]],
  [[1, 1.5], [2.5, 3], [3, 3.5]],
  [[0, 1], [2, 2.5], [3, 4]],
  [[0.5, 1], [1.5, 2], [2.25, 2.5], [2.75, 3], [3.25, 4]],
];
const STABS_C: [number, number][][] = [
  [[3.5, 4]],
  [[1.5, 2], [3.5, 4]],
  [[3, 4]],
  [[0.75, 1], [1.75, 2], [3, 4]],
  [[1, 2], [3, 4]],
  [[0.75, 1.5], [2.25, 3], [3.5, 4]],
  [[0, 0.75], [1.5, 2.25], [3, 4]],
  [[0, 0.5], [1, 1.5], [2, 2.5], [2.75, 3], [3.25, 4]],
];
const STABS = [STABS_A, STABS_B, STABS_C].map((shape) => shape.flatMap((bar, i) => bar.map(([a, b]): [number, number] => [i * 4 + a, i * 4 + b])));
/**
 * "trade": the same for two drops, in beats over 8 bars. Every trade cut on
 * the same beats was heard as the same trick each time, so there are a few:
 * halving (2 bars each, 1, half a bar, beats), call and answer (a bar each,
 * then beats), and a syncopated one that pushes on the off-beats. All of them
 * first cut to the incoming on beat 8.
 */
const TRADES: [number, number][][] = [
  [[8, 16], [20, 24], [26, 28], [29, 30], [31, 32]],
  [[8, 12], [16, 20], [22, 24], [26, 28], [29, 30], [31, 32]],
  [[8, 16], [18, 20], [22, 24], [25, 26], [27, 28], [28.5, 29], [29.5, 30], [30.5, 32]],
  [[8, 12], [16, 18], [20, 22], [24, 25], [26, 27], [28, 28.5], [29, 29.5], [30, 32]],
];
/** Crossfader cut: fast enough to sound like a cut, slow enough not to click. */
const CUT = 0.004;
/**
 * A trade over `len` bars. The incoming's drop is the first cut to it (a
 * quarter of the way in: see `Placed` for Trade in planner.rs), so it slams
 * out of the outgoing's instead of passing by on a closed fader.
 */
const LONG_TRADES: [number, number][][] = [
  [[16, 32], [40, 48], [52, 56], [58, 60], [61, 62], [63, 64]],
  [[16, 24], [32, 40], [44, 48], [52, 56], [58, 60], [61, 62], [62.5, 64]],
  [[16, 32], [40, 44], [48, 52], [54, 56], [58, 60], [61, 61.5], [62, 62.5], [63, 64]],
];
const LP_CLOSED = 280;
const HP_OPEN = 1600;
/** A filter hand-over thins the outgoing this far: its bass gone, its chords and voice still there. */
const FILTER_HP = 400;
/** The outgoing's vocal over the incoming's beat in a vocal out: a touch back, so the new record leads. */
const VOX_OVER = 0.8;

/** What the two decks have to work with beyond the plan. */
export interface Hands {
  /** Both have a drum stem: one kit can play under two songs. */
  kits?: boolean;
  /** Who holds the floor after a shared drop, two bars at a time (see `answers.ts`). */
  floor?: readonly Floor[];
  /** How far the outgoing can thin out under an acapella. */
  bed?: Bed;
  /** An acapella's first word comes this many seconds ahead of its bar... */
  pick?: number;
  /** ...and it is alone for this many beats before the drop. */
  alone?: number;
}
/** In a double drop with one kit the outgoing's top is only its synths: it steps back less. */
const DD_LEAD_DB = -3;
/**
 * @param t        transition from the plan, in outgoing-track bars
 * @param barTime  context time of an outgoing-track bar
 * @param barSec   outgoing bar length in seconds (after its playback rate)
 */
export function scheduleTransition(t: Transition, barTime: (bar: number) => number, barSec: number, hands: Hands = {}): TransitionSchedule {
  const tFrom = barTime(t.fromBar);
  const tEnter = barTime(t.enterAt);
  const tEnd = barTime(t.fromBar + t.len);
  const moves: Move[] = [];
  const m = (side: Side, target: Target, at: number, value: number, until?: number) => moves.push({ side, target, at, value, ...(until !== undefined ? { until } : {}) });
  const beatSec = barSec / 4;

  // One singer at a time: the outgoing vocal stem ducks out over the half
  // beat before its bar (a no-op on a track without stems).
  if (t.voxOut !== null && t.voxOut !== undefined) {
    const tv = barTime(t.voxOut) - (hands.pick ?? 0);
    m("out", "vox", tv - beatSec / 2, 1);
    m("out", "vox", tv - beatSec / 2, 0, tv);
  }

  // ...and the incoming's vocal waits for its turn (a double drop where the
  // outgoing sings: its vocal leads, then hands over here).
  if (t.voxInFrom !== null && t.voxInFrom !== undefined) {
    const tv = barTime(t.voxInFrom);
    m("in", "vox", tEnter, 0);
    m("in", "vox", tv - beatSec / 2, 0);
    m("in", "vox", tv - beatSec / 2, 1, tv);
  }

  switch (t.kind) {
    case "blend":
    case "bassswap":
    case "double_drop": {
      const L = tEnd - tEnter;
      const swap = barTime(t.swapAt ?? t.enterAt + Math.floor(t.len / 2));
      // Incoming rises without its bass; outgoing keeps the low end until the swap.
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + Math.min(L * 0.3, 4 * barSec));
      m("in", "low", tEnter, KILL_DB);
      if (t.kind !== "double_drop") {
        // Only one set of hats at a time: the incoming's top end waits a few
        // dB down while the outgoing still drives the groove, and the two
        // trade places over the bar into the swap. Two full tops on top of
        // each other smeared the rhythm through every long blend.
        // (Moves are applied sorted by time: the ramp can't start before the first step.)
        const lift = Math.max(tEnter, swap - barSec);
        m("in", "high", tEnter, BLEND_HIGH_DB);
        m("in", "high", lift, BLEND_HIGH_DB);
        m("in", "high", lift, 0, Math.max(lift + beatSec, swap));
      }
      if (t.kind === "blend") {
        // Gradual 2-bar crossover of the low band around the swap point.
        m("out", "low", swap - barSec, 0);
        m("out", "low", swap - barSec, KILL_DB, swap + barSec);
        m("in", "low", swap - barSec, KILL_DB);
        m("in", "low", swap - barSec, 0, swap + barSec);
        m("out", "high", swap - barSec, 0);
        m("out", "high", swap - barSec, -12, tEnd);
        // The mids carry the tune: they change hands slowly, over the whole blend, as
        // techno and progressive DJs ride them. Left alone, two leads ran side by side.
        m("in", "mid", tEnter, BLEND_MID_DB);
        m("in", "mid", tEnter, 0, swap);
        m("out", "mid", swap, 0);
        m("out", "mid", swap, BLEND_MID_DB, tEnd);
      } else {
        // Hard swap exactly on the downbeat (double drop: both drops land here).
        m("out", "low", swap, KILL_DB);
        m("in", "low", swap, 0);
        if (t.kind === "double_drop") {
          // Two full drops are two sets of hats and synths: the outgoing
          // steps back once its bass is gone, so it reads as one record.
          m("out", "high", swap, hands.kits ? DD_LEAD_DB : DD_HIGH_DB);
          m("out", "mid", swap, POCKET_DB);
          // A beat without bass before it, so the drop lands from somewhere.
          m("out", "low", swap - beatSec, KILL_DB);
          if (hands.kits) {
            // One kit at a time, always: the incoming builds without its
            // drums, and on the drop its kit takes over from the outgoing's.
            // Two kits a few ms apart smeared every double drop.
            m("in", "drums", tEnter, 0);
            m("in", "drums", swap, 1);
            m("out", "drums", swap, 0);
          }
          const bars = Math.round((tEnd - swap) / barSec);
          if (hands.kits && hands.floor?.some((f) => f !== "in") && bars >= SLOTS * SLOT_BARS) {
            const step = (side: Side, target: Target, at: number, was: number, to: number) => {
              if (was === to) return;
              if (at > swap && (target === "music" || target === "drums")) {
                m(side, target, at - CUT, was);
                m(side, target, at - CUT, to, at);
              } else m(side, target, at, to);
            };
            const mix = (f: Floor) => ({
              bass: f === "in" ? KILL_DB : 0,
              mid: f === "answer" ? 0 : POCKET_DB,
              high: f === "answer" ? 0 : DD_LEAD_DB,
              kit: f === "thin" ? 1 : 0,
              music: f === "answer" ? 0 : 1,
            });
            let was = mix("in");
            for (const [i, f] of [...hands.floor, "in" as const].entries()) {
              const [at, to] = [swap + i * SLOT_BARS * barSec, mix(f)];
              step("out", "low", at, was.bass, to.bass);
              step("out", "mid", at, was.mid, to.mid);
              step("out", "high", at, was.high, to.high);
              step("out", "drums", at, was.kit, to.kit);
              step("in", "drums", at, 1 - was.kit, 1 - to.kit);
              step("in", "music", at, was.music, to.music);
              was = to;
            }
            m("out", "fader", tEnd - 2 * barSec, 1);
            m("out", "fader", tEnd - 2 * barSec, 0, tEnd);
            return { kind: t.kind, startIn: tEnter, handoverAt: swap, outEndsAt: tEnd, moves };
          }
        }
      }
      const fadeLen = Math.min(L * 0.35, 8 * barSec);
      m("out", "fader", tEnd - fadeLen, 1);
      m("out", "fader", tEnd - fadeLen, 0, tEnd);
      return { kind: t.kind, startIn: tEnter, handoverAt: swap, outEndsAt: tEnd, moves };
    }
    case "drum_swap": {
      // One kit and one bassline at a time. The incoming comes in as its
      // drums' top end alone (hats, percussion: its kick waits) under the
      // outgoing's whole record; halfway the kits swap on a downbeat, so the
      // outgoing's bassline and vocal ride the incoming's drums; on the
      // incoming's drop its bass and music land and the outgoing's go.
      const swap = barTime(t.swapAt ?? t.fromBar + t.len);
      // Halfway, on an even bar.
      const kit = barTime(t.enterAt + Math.max(2, 2 * Math.floor(t.len / 4)));
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + Math.min((kit - tEnter) * 0.6, 4 * barSec));
      m("in", "music", tEnter, 0);
      m("in", "vox", tEnter, 0);
      m("in", "low", tEnter, KILL_DB);
      // Its hats sit back until they're the only ones (as in a blend).
      m("in", "high", tEnter, BLEND_HIGH_DB);
      // The kits swap: the outgoing's drums out, the incoming's kick and hats in.
      m("out", "drums", kit - CUT, 1);
      m("out", "drums", kit - CUT, 0, kit);
      m("in", "low", kit, 0);
      m("in", "high", kit, 0);
      // The drop: the incoming's bass and music, the outgoing's bass out.
      m("in", "music", swap, 1);
      m("out", "low", swap, KILL_DB);
      if (t.voxInFrom === null || t.voxInFrom === undefined) m("in", "vox", swap, 1);
      const fadeLen = Math.min((tEnd - swap) * 0.6, 4 * barSec);
      m("out", "fader", Math.max(swap, tEnd - fadeLen), 1);
      m("out", "fader", Math.max(swap, tEnd - fadeLen), 0, Math.max(swap + 0.01, tEnd));
      return { kind: t.kind, startIn: tEnter, handoverAt: swap, outEndsAt: Math.max(swap + 0.05, tEnd), moves };
    }
    case "acapella_build":
    case "bootleg": {
      // The incoming's singer over the outgoing's beat, which gives way to it:
      // room in the mids, then no bass, then no music (as far as its drums
      // can carry the room between the words), and for the last bar
      // nothing but the voice. The incoming's own beat drops in on the one.
      const swap = barTime(t.swapAt ?? t.fromBar + t.len);
      const tIn = tEnter - (hands.pick ?? 0);
      m("in", "fader", tIn, 1);
      m("in", "inst", tIn, 0);
      m("in", "vox", tIn, 0);
      // (At once: faded in over a beat, the first word was swallowed.)
      m("in", "vox", tIn, 1, tIn + 0.012);
      m("in", "inst", swap, 1);
      m("out", "mid", tIn, 0);
      m("out", "mid", tIn, POCKET_DB, tIn + beatSec);
      const thin = swap - Math.min(4 * barSec, (swap - tEnter) / 2);
      if (hands.bed === "thin") {
        m("out", "low", thin - beatSec, 0);
        m("out", "low", thin - beatSec, KILL_DB, thin);
      }
      const alone = swap - (hands.alone ?? 1) * beatSec;
      if (hands.bed === "thin" || hands.bed === "kick") {
        m("out", "music", thin, 1);
        m("out", "music", thin, 0, swap - barSec);
      }
      m("out", "fader", alone - CUT, 1);
      m("out", "fader", alone - CUT, 0, alone);
      return { kind: t.kind, startIn: tIn, handoverAt: swap, outEndsAt: swap + 0.05, moves };
    }
    case "mashup": {
      // Both drops land together: the outgoing keeps its beat and bass (its
      // vocal is muted by voxOut), the incoming brings its vocal and top end
      // with the low band killed. The bass changes hands 4 bars from the end.
      const drop = barTime(t.swapAt ?? t.enterAt);
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + Math.max(beatSec, Math.min(4 * barSec, (drop - tEnter) * 0.5)));
      m("in", "low", tEnter, KILL_DB);
      const bassAt = Math.max(drop, tEnd - 4 * barSec);
      // The outgoing (beat, bass, no vocal) makes room for the incoming's vocal.
      m("out", "mid", drop, 0);
      m("out", "mid", drop, POCKET_DB, drop + beatSec);
      m("out", "high", drop, 0);
      m("out", "high", drop, DD_HIGH_DB, drop + beatSec);
      m("out", "low", bassAt, KILL_DB);
      m("in", "low", bassAt, 0);
      m("out", "fader", bassAt, 1);
      m("out", "fader", bassAt, 0, tEnd);
      return { kind: t.kind, startIn: tEnter, handoverAt: drop, outEndsAt: tEnd, moves };
    }
    case "trade":
    case "chop_in": {
      // Both decks run locked together and the crossfader cuts between them,
      // so exactly one is heard at any moment: no mud, no clash of keys.
      // Which shape: fixed by where the move is, so a set plays the same way twice.
      const total = t.len * 4;
      const shapes = t.kind === "chop_in" ? STABS : total >= 64 ? LONG_TRADES : TRADES;
      const beats = shapes[seedOf(t.kind, t.fromBar, t.enterAt, t.len) % shapes.length]!.filter(([, b]) => b <= total);
      const at = (beat: number) => barTime(t.enterAt + beat / 4);
      m("in", "fader", tEnter, 0);
      const cut = (when: number, toIn: boolean, over: Target[]) => {
        for (const x of over) {
          m("out", x, when - CUT, toIn ? 1 : 0);
          m("out", x, when - CUT, toIn ? 0 : 1, when);
          m("in", x, when - CUT, toIn ? 0 : 1);
          m("in", x, when - CUT, toIn ? 1 : 0, when);
        }
      };
      // Once a trade is down to cuts under a bar, one kit (the incoming's)
      // plays through and only the basslines, leads and voices swap: whole
      // records cut every beat lost the groove just before the hand-over.
      const quick = t.kind === "trade" && hands.kits ? beats.findIndex(([a, b]) => b - a < 4) : -1;
      const joint = quick > 0 ? beats[quick - 1]![1] : Infinity;
      if (t.kind === "trade" && beats[0]) {
        // The outgoing holds its breath for a beat before the other drop hits.
        const first = beats[0][0];
        m("out", "low", at(first - 1), KILL_DB);
        m("out", "low", at(first), 0);
      }
      for (const [a, b] of beats) {
        const parts: Target[] = a > joint ? ["music", "vox"] : ["fader"];
        cut(at(a), true, parts);
        // A stab that runs into the end is the incoming staying.
        if (b === joint) {
          // The incoming stays up from here, as its kit alone.
          const when = at(b);
          for (const x of ["music", "vox"] as const) {
            m("in", x, when - CUT, 1);
            m("in", x, when - CUT, 0, when);
          }
          m("out", "drums", when - CUT, 0);
          m("out", "fader", when - CUT, 0);
          m("out", "fader", when - CUT, 1, when);
        } else if (b < total) cut(at(b), false, parts);
      }
      m("out", "fader", tEnd, 0);
      moves.sort((x, y) => x.at - y.at);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnd, outEndsAt: tEnd + 0.05, moves };
    }
    case "vocal_out": {
      // The singer finishes the line over the next record. The incoming
      // comes up without its bass under the outgoing's last phrase; on the
      // swap its beat takes over (the outgoing's instrumental and bass go,
      // hard, on the downbeat) and the outgoing's vocal carries on alone,
      // a little back, until the line ends and it echoes out. The
      // incoming's vocal waits (voxInFrom) so there's one singer.
      const swap = barTime(t.swapAt ?? t.enterAt + 8);
      const L = swap - tEnter;
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + Math.min(L * 0.5, 4 * barSec));
      m("in", "low", tEnter, KILL_DB);
      m("in", "high", tEnter, BLEND_HIGH_DB);
      m("in", "high", swap - barSec, BLEND_HIGH_DB);
      m("in", "high", swap - barSec, 0, swap);
      m("in", "low", swap, 0);
      m("out", "inst", swap - 0.004, 1);
      m("out", "inst", swap - 0.004, 0, swap);
      m("out", "vox", swap, 1);
      m("out", "vox", swap, VOX_OVER, swap + beatSec);
      m("out", "fader", tEnd - beatSec, 1);
      m("out", "fader", tEnd - beatSec, 0, tEnd);
      return {
        kind: t.kind,
        startIn: tEnter,
        handoverAt: swap,
        outEndsAt: tEnd + 0.05,
        moves,
        echo: { at: tEnd - 2 * beatSec, until: tEnd, delaySec: (t.echoDiv ?? 0.1875) * barSec },
      };
    }
    case "melt": {
      // The outgoing's breakdown floats on top while the incoming comes up
      // from under water, its bass held back until its drop.
      const L = tEnd - tEnter;
      m("in", "fader", tEnter, 0);
      // Up within a quarter and open by three: when the breakdown stops for
      // a beat, the incoming has to be there to hear.
      m("in", "fader", tEnter, 1, tEnter + L * 0.25);
      m("in", "low", tEnter, -12);
      m("in", "low", tEnd, 0);
      m("in", "lp", tEnter, LP_CLOSED);
      m("in", "lp", tEnter, 22000, tEnter + L * 0.75);
      m("out", "hp", tEnter + L * 0.5, 10);
      m("out", "hp", tEnter + L * 0.5, HP_OPEN, tEnd);
      m("out", "fader", tEnd - beatSec, 1);
      m("out", "fader", tEnd - beatSec, 0, tEnd);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnd, outEndsAt: tEnd + 0.05, moves, echo: { at: tEnd - 2 * beatSec, until: tEnd, delaySec: 0.1875 * barSec } };
    }
    case "roll_in": {
      // The incoming's build plays under the outgoing, whose last two bars
      // roll up and away over it; the incoming's drop takes the bass.
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + (tEnd - tEnter) * 0.5);
      m("in", "low", tEnter, KILL_DB);
      m("in", "low", tEnd, 0);
      m("out", "fader", tEnd - CUT, 1);
      m("out", "fader", tEnd - CUT, 0, tEnd);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnd, outEndsAt: tEnd + 0.05, moves, exitFx: { id: "roll_build:2", at: barTime(t.fromBar + t.len - 2), until: tEnd } };
    }
    case "poly_loop":
    case "word_loop": {
      // The incoming's build is up by halfway. Then the outgoing goes round
      // over it for four bars: a beat and a half against its four, or, its
      // beat gone, only its singer's last word.
      const loopAt = barTime(t.fromBar + t.len - 4);
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + (tEnd - tEnter) * 0.5);
      m("in", "low", tEnter, KILL_DB);
      m("in", "low", tEnd, 0);
      const word = t.kind === "word_loop";
      if (word) {
        m("in", "vox", tEnter, 0);
        m("in", "vox", tEnd - CUT, 0);
        m("in", "vox", tEnd - CUT, 1, tEnd);
        m("out", "inst", loopAt - CUT, 1);
        m("out", "inst", loopAt - CUT, 0, loopAt);
      }
      m("out", "fader", tEnd - CUT, 1);
      m("out", "fader", tEnd - CUT, 0, tEnd);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnd, outEndsAt: tEnd + 0.05, moves, exitFx: { id: word ? "word_roll:4" : "poly_roll:4", at: loopAt, until: tEnd } };
    }
    case "filter": {
      // The incoming usually lands on its drop as this ends, so until then it
      // is a build: quiet, without bass. Were the outgoing faded from halfway
      // and thinned to its hi-hats, nobody would hold the room (20 dB down for
      // the last five seconds). It keeps its body, and leaves on the last beat.
      m("out", "hp", tEnter, 10);
      m("out", "hp", tEnter, FILTER_HP, tEnd);
      m("in", "lp", tEnter, LP_CLOSED);
      m("in", "lp", tEnter, 22000, tEnter + (tEnd - tEnter) * 0.75);
      m("in", "fader", tEnter, 0);
      m("in", "fader", tEnter, 1, tEnter + (tEnd - tEnter) * 0.45);
      m("out", "fader", tEnd - beatSec, 1);
      m("out", "fader", tEnd - beatSec, 0, tEnd);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnd, outEndsAt: tEnd + 0.05, moves };
    }
    case "echo_out": {
      // The echo tail is routed post-fader, so it rings on after the cut.
      m("out", "fader", tEnter - 0.01, 1);
      m("out", "fader", tEnter - 0.01, 0, tEnter);
      m("in", "fader", tEnter, 1);
      return {
        kind: t.kind,
        startIn: tEnter,
        handoverAt: tEnter,
        outEndsAt: tEnter + 0.05,
        moves,
        echo: { at: tFrom, until: tEnter, delaySec: (t.echoDiv ?? 0.25) * barSec },
      };
    }
    case "backspin":
    case "tape_stop":
    case "rewind":
    case "loop_roll": {
      // Backspins are short and land right before the downbeat; the others use the whole lead-in.
      const at = t.kind === "backspin" ? tEnter - 2 * beatSec : tFrom;
      const id = { backspin: "backspin:2", tape_stop: "tape_stop:2", rewind: "rewind:8", loop_roll: "roll_build:2" }[t.kind];
      m("out", "fader", tEnter - 0.004, 1);
      m("out", "fader", tEnter - 0.004, 0, tEnter);
      m("in", "fader", tEnter, 1);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnter, outEndsAt: tEnter + 0.05, moves, exitFx: { id, at, until: tEnter } };
    }
    case "wash_out": {
      // Dry into the reverb over a bar and a half, then the room alone; it
      // is cut dead on the downbeat (in the effect), so the drop lands dry.
      m("out", "fader", tFrom, 1);
      m("out", "fader", tFrom + 2 * beatSec, 1);
      m("out", "fader", tFrom + 2 * beatSec, 0, tEnter - beatSec);
      m("in", "fader", tEnter, 1);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnter, outEndsAt: tEnter + 0.05, moves, exitFx: { id: "wash_out:hall", at: tFrom, until: tEnter } };
    }
    case "switch_up": {
      const cut = tEnter - (t.air ?? 0.5) * beatSec;
      // Sped up, a voice turns into a chipmunk: it leaves before the ride gets steep.
      if (t.voxOut === null || t.voxOut === undefined) {
        const half = (tFrom + tEnter) / 2;
        m("out", "vox", half, 1);
        m("out", "vox", half, 0, half + (tEnter - tFrom) / 4);
      }
      m("out", "fader", cut - 0.004, 1);
      m("out", "fader", cut - 0.004, 0, cut);
      m("in", "fader", tEnter, 1);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnter, outEndsAt: tEnter + 0.02, moves, exitFx: { id: "switch_up:x", at: tFrom, until: tEnter } };
    }
    case "slam":
    case "fake_drop":
    case "start":
    default: {
      // Drop switch with air: the outgoing drops out `air` beats early and
      // the riser hangs alone until the incoming's drop.
      const cut = tEnter - (t.air ?? 0) * beatSec;
      m("out", "fader", cut - 0.004, 1);
      m("out", "fader", cut - 0.004, 0, cut);
      m("in", "fader", tEnter, 1);
      return { kind: t.kind, startIn: tEnter, handoverAt: tEnter, outEndsAt: tEnter + 0.02, moves };
    }
  }
}
