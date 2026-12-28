import type { Transition } from "@selecta/protocol";
import { describe, expect, it } from "vitest";
import type { Floor } from "./answers";
import { KILL_DB, scheduleTransition, type Move } from "./schedule";

const barSec = 1.379; // 174 BPM
const barTime = (b: number) => 10 + b * barSec;
const tr = (p: Partial<Transition>): Transition => ({ kind: "blend", fromBar: 48, len: 16, enterAt: 48, swapAt: 56, echoDiv: null, voxOut: null, loopFrom: null, loopBars: null, voxInFrom: null, air: null, ...p });
const last = (moves: Move[], side: string, target: string) => moves.filter((m) => m.side === side && m.target === target).at(-1)!;

describe("scheduleTransition", () => {
  it("blend: incoming enters on the from bar, bass crosses over around the swap, outgoing is gone by the end", () => {
    const s = scheduleTransition(tr({}), barTime, barSec);
    expect(s.startIn).toBeCloseTo(barTime(48), 9);
    expect(s.outEndsAt).toBeCloseTo(barTime(64), 9);
    expect(s.handoverAt).toBeCloseTo(barTime(56), 9);
    expect(last(s.moves, "out", "fader")).toMatchObject({ value: 0, until: barTime(64) });
    expect(last(s.moves, "out", "low").value).toBe(KILL_DB);
    expect(last(s.moves, "in", "low").value).toBe(0);
    // Every move happens inside the transition window.
    for (const m of s.moves) {
      expect(m.at).toBeGreaterThanOrEqual(barTime(48) - barSec - 1e-9);
      expect(m.until ?? m.at).toBeLessThanOrEqual(barTime(64) + 1e-9);
    }
  });

  it("blend and bass swap: one set of hats at a time, and the incoming's top is back by the swap", () => {
    for (const [kind, swapAt] of [["blend", 56], ["bassswap", 60], ["bassswap", 48]] as const) {
      const s = scheduleTransition(tr({ kind, swapAt }), barTime, barSec);
      const highs = s.moves.filter((m) => m.side === "in" && m.target === "high").sort((a, b) => a.at - b.at);
      expect(highs[0]!.value).toBeLessThan(-6);
      expect(highs.at(-1)!.value).toBe(0);
      expect(highs.at(-1)!.until!).toBeGreaterThanOrEqual(barTime(swapAt) - 1e-9);
      expect(highs.at(-1)!.until!).toBeLessThanOrEqual(barTime(64) + 1e-9);
    }
  });

  it("a filter hand-over keeps the outgoing in the room until the incoming lands", () => {
    const s = scheduleTransition(tr({ kind: "filter", len: 8, swapAt: null }), barTime, barSec);
    const fade = s.moves.filter((m) => m.side === "out" && m.target === "fader");
    // Until its drop the incoming is a quiet build: whoever is playing may not go first.
    expect(fade[0]!.at).toBeCloseTo(barTime(56) - barSec / 4, 9);
    expect(last(s.moves, "out", "fader")).toMatchObject({ value: 0, until: barTime(56) });
    // Thinned out, not down to its hats.
    expect(last(s.moves, "out", "hp").value).toBeLessThanOrEqual(500);
    expect(last(s.moves, "in", "lp").until!).toBeLessThan(barTime(56) - barSec);
    expect(s.handoverAt).toBeCloseTo(barTime(56), 9);
  });

  it("a blend hands the mids over slowly: the incoming's rise to the swap, the outgoing's sink after it", () => {
    const { moves } = scheduleTransition(tr({ kind: "blend" }), barTime, barSec);
    const mid = (side: "in" | "out") => moves.filter((m) => m.side === side && m.target === "mid");
    expect(mid("in")[0]!.value).toBeLessThan(-5);
    expect(mid("in").at(-1)).toMatchObject({ value: 0, until: barTime(56) });
    expect(mid("out").at(-1)!.at).toBe(barTime(56));
    expect(mid("out").at(-1)!.value).toBeLessThan(-5);
  });

  it("bass swap and double drop swap the low end exactly on the swap downbeat", () => {
    for (const kind of ["bassswap", "double_drop"] as const) {
      const s = scheduleTransition(tr({ kind, swapAt: 60 }), barTime, barSec);
      const swaps = s.moves.filter((m) => m.target === "low" && m.at === barTime(60));
      expect(swaps).toHaveLength(2);
      expect(swaps.find((m) => m.side === "out")!.value).toBe(KILL_DB);
      expect(swaps.find((m) => m.side === "in")!.value).toBe(0);
      expect(swaps.every((m) => m.until === undefined)).toBe(true);
    }
  });

  it("drum swap: one kit at a time, the kits swap halfway on a downbeat, the bass on the drop", () => {
    const s = scheduleTransition(tr({ kind: "drum_swap", fromBar: 48, len: 16, enterAt: 48, swapAt: 64 }), barTime, barSec);
    const at = (side: "in" | "out", target: string) => s.moves.filter((m) => m.side === side && m.target === target).sort((a, b) => a.at - b.at);
    // The incoming starts as drums only, kick held back.
    expect(at("in", "music")[0]).toMatchObject({ at: barTime(48), value: 0 });
    expect(at("in", "low")[0]).toMatchObject({ at: barTime(48), value: KILL_DB });
    // Bar 56: the outgoing's drums go as the incoming's kick comes in.
    expect(at("out", "drums").at(-1)).toMatchObject({ value: 0, until: barTime(56) });
    expect(at("in", "low").find((m) => m.value === 0)!.at).toBe(barTime(56));
    // Bar 64, the drop: its bass and music in, the outgoing's bass out.
    expect(at("in", "music").at(-1)).toMatchObject({ at: barTime(64), value: 1 });
    expect(at("out", "low").at(-1)).toMatchObject({ at: barTime(64), value: KILL_DB });
    expect(s.handoverAt).toBe(barTime(64));
    // Nothing of the outgoing's kit is left after the swap.
    expect(at("out", "drums").every((m) => (m.until ?? m.at) <= barTime(56) + 1e-9)).toBe(true);
  });

  it("echo out: echo runs in the bar before the cut, incoming lands on the downbeat", () => {
    const s = scheduleTransition(tr({ kind: "echo_out", fromBar: 63, len: 1, enterAt: 64, echoDiv: 0.25 }), barTime, barSec);
    expect(s.echo).toEqual({ at: barTime(63), until: barTime(64), delaySec: 0.25 * barSec });
    expect(s.startIn).toBeCloseTo(barTime(64), 9);
    expect(last(s.moves, "out", "fader")).toMatchObject({ value: 0, until: barTime(64) });
  });

  it("fx exits: the move ends exactly on the incoming downbeat", () => {
    for (const kind of ["backspin", "tape_stop", "rewind", "loop_roll"] as const) {
      const fromBar = kind === "loop_roll" ? 62 : 63;
      const s = scheduleTransition(tr({ kind, fromBar, len: 64 - fromBar, enterAt: 64 }), barTime, barSec);
      expect(s.exitFx!.until).toBeCloseTo(barTime(64), 9);
      expect(s.exitFx!.at).toBeLessThan(barTime(64));
      expect(s.exitFx!.at).toBeGreaterThanOrEqual(barTime(fromBar) - 1e-9);
      expect(s.startIn).toBeCloseTo(barTime(64), 9);
    }
  });

  it("trade and chop in: exactly one deck is up at any moment, and the incoming keeps it", () => {
    for (const [kind, from] of [48, 56, 64, 72, 80, 88, 96, 104].flatMap((b) => [["trade", b], ["chop_in", b]] as const)) {
      const s = scheduleTransition(tr({ kind, fromBar: from, len: 8, enterAt: from, swapAt: from + 8 }), barTime, barSec);
      const level = (side: string, t: number) => s.moves.filter((m) => m.side === side && m.target === "fader" && (m.until ?? m.at) <= t).at(-1)?.value ?? (side === "out" ? 1 : 0);
      let flips = 0;
      let was = false;
      for (let e = 0; e < 64; e++) {
        const t = barTime(from + (e + 0.5) / 8);
        const incoming = level("in", t) === 1;
        expect(level("out", t)).toBe(incoming ? 0 : 1);
        if (incoming !== was) flips++;
        was = incoming;
      }
      expect(level("out", barTime(from + 0.1))).toBe(1);
      expect(flips).toBeGreaterThanOrEqual(9);
      expect(level("in", barTime(from + 8.1))).toBe(1);
      expect(level("out", barTime(from + 8.1))).toBe(0);
      // Events are in time order: automation is applied as it comes.
      for (const side of ["in", "out"]) {
        const at = s.moves.filter((m) => m.side === side).map((m) => m.at);
        expect(at).toEqual([...at].sort((a, b) => a - b));
      }
    }
  });

  const value = (moves: Move[], side: string, target: string, t: number, start: number) =>
    moves.filter((m) => m.side === side && m.target === target && (m.until ?? m.at) <= t + 1e-9).sort((a, b) => a.at - b.at).at(-1)?.value ?? start;

  it("a trade's first cut is the incoming's drop, a quarter of the way in, after a beat without bass", () => {
    for (const len of [8, 16]) {
      for (let from = 32; from < 160; from += 8) {
        for (const kits of [false, true]) {
          const s = scheduleTransition(tr({ kind: "trade", fromBar: from, len, enterAt: from, swapAt: from + len }), barTime, barSec, { kits });
          const first = s.moves.filter((m) => m.side === "in" && m.target === "fader" && m.value === 1 && m.until !== undefined)[0]!;
          expect(first.until).toBeCloseTo(barTime(from + len / 4), 6);
          expect(value(s.moves, "out", "low", barTime(from + len / 4 - 0.1), 0)).toBe(KILL_DB);
          expect(value(s.moves, "out", "low", barTime(from + len / 4 + 0.1), 0)).toBe(0);
          // Whatever the shape, one bassline and one kit at any moment, and the incoming alone at the end.
          for (let e = 0.5; e < len * 8; e++) {
            const t = barTime(from + e / 8);
            const heard = (side: string, part: string) => value(s.moves, side, "fader", t, side === "out" ? 1 : 0) * value(s.moves, side, part, t, 1);
            for (const part of ["music", "drums", "vox"]) expect(heard("out", part) + heard("in", part), `${part} at ${e / 8}`).toBe(1);
          }
          for (const [side, v] of [["in", 1], ["out", 0]] as const) expect(value(s.moves, side, "fader", s.outEndsAt, 1)).toBe(v);
          for (const part of ["music", "vox", "drums"]) expect(value(s.moves, "in", part, s.outEndsAt, 1)).toBe(1);
        }
      }
    }
  });

  it("double drop with drum stems: one kit and one bassline at a time, and the basslines answer each other", () => {
    const seen = new Set<string>();
    const floors: Floor[][] = [
      ["in", "in", "in", "in", "answer", "in", "answer", "in"],
      ["bass", "bass", "in", "answer", "thin", "thin", "in", "in"],
      ["thin", "in", "answer", "bass", "in", "in", "answer", "in"],
    ];
    for (let from = 32; from < 160; from += 8) {
      const swap = from + 16;
      const floor = floors[(from / 8) % 3]!;
      const s = scheduleTransition(tr({ kind: "double_drop", fromBar: from, len: 32, enterAt: from, swapAt: swap }), barTime, barSec, { kits: true, floor });
      for (let b = from + 0.5; b < swap + 16; b += 0.5) {
        const t = barTime(b) + 0.05;
        expect(value(s.moves, "out", "drums", t, 1) + value(s.moves, "in", "drums", t, 1), `kit at ${b}`).toBe(1);
        // (The beat before the drop has none.)
        const bass = (side: string) => (value(s.moves, side, "low", t, 0) === 0 && value(s.moves, side, "music", t, 1) === 1 ? 1 : 0);
        const f = b < swap ? "before" : floor[Math.floor((b - swap) / 2)]!;
        seen.add(f);
        // Before the drop the outgoing's; then the incoming's, unless its bass is missing (it has none to clash) or being answered.
        expect(bass("out"), `${f} at ${b}`).toBe(f === "in" ? 0 : 1);
        expect(bass("in"), `${f} at ${b}`).toBe(f === "answer" || f === "before" ? 0 : 1);
      }
      expect(value(s.moves, "in", "music", s.outEndsAt, 1)).toBe(1);
      expect(value(s.moves, "out", "fader", s.outEndsAt, 1)).toBe(0);
    }
    expect(seen.size).toBe(5);
  });

  it("melt and roll in: the incoming runs under the outgoing and its bass lands on the drop", () => {
    for (const kind of ["melt", "roll_in"] as const) {
      const s = scheduleTransition(tr({ kind, fromBar: 48, len: 8, enterAt: 48, swapAt: 56 }), barTime, barSec);
      expect(s.startIn).toBeCloseTo(barTime(48), 9);
      expect(last(s.moves, "in", "low")).toMatchObject({ value: 0, at: barTime(56) });
      expect(last(s.moves, "out", "fader")).toMatchObject({ value: 0, until: barTime(56) });
      expect(s.handoverAt).toBeCloseTo(barTime(56), 9);
    }
    for (const kind of ["poly_loop", "word_loop"] as const) {
      const s = scheduleTransition(tr({ kind, fromBar: 48, len: 8, enterAt: 48, swapAt: 56 }), barTime, barSec);
      expect(s.exitFx).toMatchObject({ at: barTime(52), until: barTime(56) });
      expect(s.moves.some((m) => m.side === "out" && m.target === "inst" && m.at > barTime(51))).toBe(kind === "word_loop");
    }
    const roll = scheduleTransition(tr({ kind: "roll_in", fromBar: 48, len: 8, enterAt: 48, swapAt: 56 }), barTime, barSec);
    expect(roll.exitFx).toMatchObject({ id: "roll_build:2", at: barTime(54), until: barTime(56) });
  });

  it("slam: a declicked cut on the downbeat", () => {
    const s = scheduleTransition(tr({ kind: "slam", fromBar: 64, len: 0, enterAt: 64 }), barTime, barSec);
    const fade = last(s.moves, "out", "fader");
    expect(fade.until! - fade.at).toBeLessThan(0.01);
    expect(s.startIn).toBeCloseTo(barTime(64), 9);
  });
  it("drop switch with air: the outgoing drops out a beat early, the incoming still lands on the downbeat", () => {
    const s = scheduleTransition(tr({ kind: "slam", fromBar: 64, len: 0, enterAt: 64, air: 1 }), barTime, barSec);
    const fade = last(s.moves, "out", "fader");
    expect(fade.until!).toBeCloseTo(barTime(64) - barSec / 4, 9);
    expect(fade.until! - fade.at).toBeLessThan(0.01);
    expect(s.startIn).toBeCloseTo(barTime(64), 9);
  });

  it("acapella build and bootleg: the beat gives way to the singer, who is alone for the last bar, then the drop", () => {
    for (const kind of ["acapella_build", "bootleg"] as const) {
      const pick = 0.2;
      const s = scheduleTransition(tr({ kind, fromBar: 48, len: 8, enterAt: 48, swapAt: 56, voxOut: 48 }), barTime, barSec, { bed: "thin", pick, alone: 4 });
      const all = (side: string, target: string) => s.moves.filter((m) => m.side === side && m.target === target);
      // The first word is ahead of the bar, and there at once.
      expect(s.startIn).toBeCloseTo(barTime(48) - pick, 9);
      expect(last(s.moves, "in", "vox").value).toBe(1);
      expect(last(s.moves, "in", "vox").until! - s.startIn).toBeLessThan(0.02);
      expect(all("in", "inst").map((m) => m.value)).toEqual([0, 1]);
      expect(all("in", "inst")[1]!.at).toBeCloseTo(barTime(56), 9);
      // One singer: the outgoing's is gone by then.
      expect(last(s.moves, "out", "vox").value).toBe(0);
      expect(last(s.moves, "out", "vox").until!).toBeCloseTo(s.startIn, 9);
      // Bass, then music, then drums.
      expect(last(s.moves, "out", "low")).toMatchObject({ value: KILL_DB, until: barTime(52) });
      expect(last(s.moves, "out", "music")).toMatchObject({ value: 0, until: barTime(55) });
      expect(last(s.moves, "out", "fader").value).toBe(0);
      expect(last(s.moves, "out", "fader").until!).toBeCloseTo(barTime(55), 9);
      expect(s.handoverAt).toBeCloseTo(barTime(56), 9);
      // A singer who is quiet there isn't left alone: the drums play to the last beat.
      const kept = scheduleTransition(tr({ kind, fromBar: 48, len: 8, enterAt: 48, swapAt: 56 }), barTime, barSec, { bed: "kick", alone: 1 });
      expect(last(kept.moves, "out", "fader").until!).toBeCloseTo(barTime(56) - barSec / 4, 9);
      // Drums that are all kick keep it.
      expect(kept.moves.some((m) => m.side === "out" && m.target === "low")).toBe(false);
    }
  });

  it("vocal out: the incoming's beat takes over on the swap, the outgoing's singer finishes the line over it", () => {
    const s = scheduleTransition(tr({ kind: "vocal_out", fromBar: 56, len: 16, enterAt: 56, swapAt: 64, voxInFrom: 72, echoDiv: 0.1875 }), barTime, barSec);
    const at = (side: string, target: string, t: number) => s.moves.filter((m) => m.side === side && m.target === target && Math.abs((m.until ?? m.at) - t) < 1e-9);
    // On the swap: the outgoing's instrumental goes (declicked), the incoming's bass comes in.
    expect(at("out", "inst", barTime(64))[0]).toMatchObject({ value: 0 });
    expect(at("in", "low", barTime(64))[0]).toMatchObject({ value: 0 });
    expect(s.moves.find((m) => m.side === "in" && m.target === "low")).toMatchObject({ at: barTime(56), value: KILL_DB });
    // The outgoing's vocal keeps going (a touch back) until the line ends, then the fader and an echo take it.
    expect(s.moves.some((m) => m.side === "out" && m.target === "vox" && m.value === 0)).toBe(false);
    expect(last(s.moves, "out", "fader")).toMatchObject({ value: 0, until: barTime(72) });
    expect(s.echo!.until).toBeCloseTo(barTime(72), 9);
    // One singer: the incoming's vocal is held until then.
    const inVox = s.moves.filter((m) => m.side === "in" && m.target === "vox");
    expect(inVox[0]).toMatchObject({ at: barTime(56), value: 0 });
    expect(inVox.at(-1)).toMatchObject({ value: 1, until: barTime(72) });
    expect(s.handoverAt).toBeCloseTo(barTime(64), 9);
  });

  it("mashup: both drops together, bass stays with the outgoing until 4 bars from the end", () => {
    const s = scheduleTransition(tr({ kind: "mashup", fromBar: 44, len: 32, enterAt: 44, swapAt: 60, voxOut: 60 }), barTime, barSec);
    expect(s.handoverAt).toBeCloseTo(barTime(60), 9);
    expect(s.moves.find((m) => m.side === "in" && m.target === "low")!).toMatchObject({ at: barTime(44), value: KILL_DB });
    const bass = s.moves.filter((m) => m.target === "low" && Math.abs(m.at - barTime(72)) < 1e-9);
    expect(bass.map((m) => [m.side, m.value]).sort()).toEqual([["in", 0], ["out", KILL_DB]]);
    expect(last(s.moves, "out", "vox")).toMatchObject({ value: 0, until: barTime(60) });
    expect(s.outEndsAt).toBeCloseTo(barTime(76), 9);
  });

  it("vocal clash guard applies to plain blends too", () => {
    const s = scheduleTransition(tr({ kind: "bassswap", swapAt: 56, voxOut: 56 }), barTime, barSec);
    expect(last(s.moves, "out", "vox")).toMatchObject({ value: 0, until: barTime(56) });
    expect(scheduleTransition(tr({ kind: "bassswap" }), barTime, barSec).moves.some((m) => m.target === "vox")).toBe(false);
  });

  it("double drop vocal hand-off: the outgoing sings first, the incoming takes over on the same bar", () => {
    const s = scheduleTransition(tr({ kind: "double_drop", fromBar: 48, len: 32, enterAt: 48, swapAt: 64, voxOut: 72, voxInFrom: 72 }), barTime, barSec);
    const inVox = s.moves.filter((m) => m.side === "in" && m.target === "vox");
    expect(inVox[0]).toMatchObject({ at: barTime(48), value: 0 });
    expect(last(s.moves, "in", "vox")).toMatchObject({ value: 1, until: barTime(72) });
    expect(last(s.moves, "out", "vox")).toMatchObject({ value: 0, until: barTime(72) });
  });
});
