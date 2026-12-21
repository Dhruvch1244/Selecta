import type { Analysis } from "@selecta/protocol";
import { describe, expect, it } from "vitest";
import { autoCues, cueLanding, mergeCues, snapToBeat } from "./cues";

const a = { beat: 0.5, downbeat0: 0.1, startBar: 2, drops: [16, 48], breaks: [32], outroBar: 64, bars: 80 } as unknown as Analysis;

describe("hot cues", () => {
  it("names a tempo switch by its BPM and a beat that restarts by what it is", () => {
    const at = (beat: number) => autoCues({ ...a, change: { bar: 12, time: a.downbeat0 + 48 * a.beat, beat } }).map((c) => c.label);
    expect(at(a.beat / 2)).toContain(`${Math.round(120 / a.beat)} BPM`);
    expect(at(a.beat)).toContain("Beat shift");
  });
  it("places the automatic ones where a DJ would, in track order", () => {
    const c = autoCues(a);
    expect(c.map((x) => x.label)).toEqual(["Start", "Drop 1", "Break", "Drop 2", "Outro"]);
    expect(c.map((x) => x.slot)).toEqual([0, 1, 2, 3, 4]);
    expect(c[1]!.pos).toBeCloseTo(0.1 + 16 * 4 * 0.5, 9);
  });
  it("never doubles a bar or overflows eight pads", () => {
    const busy = { ...a, startBar: 16, drops: [16, 20, 24, 28], breaks: [8, 12, 30], outroBar: 70 } as unknown as Analysis;
    const c = autoCues(busy);
    expect(new Set(c.map((x) => x.pos)).size).toBe(c.length);
    expect(c.length).toBeLessThanOrEqual(8);
  });
  it("lets your cues override a slot", () => {
    const m = mergeCues(autoCues(a), [{ slot: 1, pos: 10, label: "Vox" }, { slot: 7, pos: 99, label: "End" }]);
    expect(m.find((x) => x.slot === 1)).toMatchObject({ pos: 10, label: "Vox", auto: false });
    expect(m.at(-1)).toMatchObject({ slot: 7, auto: false });
    expect(m.find((x) => x.slot === 0)!.auto).toBe(true);
  });
  it("snaps new cues to the beat and lands jumps in phase", () => {
    expect(snapToBeat(a, 10.3)).toBeCloseTo(10.1, 9);
    expect(snapToBeat(a, 10.4)).toBeCloseTo(10.6, 9);
    const g = { beat: 0.5, downbeat0: 0.1 };
    // Hit on the downbeat: land right on the cue; hit half a bar in: half a bar past it.
    expect(cueLanding(g, 0.1 + 32, 7.0)).toBeCloseTo(0.1 + 32, 9);
    expect(cueLanding(g, 0.1 + 32, 7.5)).toBeCloseTo(0.1 + 32 + 1, 9);
  });
});
