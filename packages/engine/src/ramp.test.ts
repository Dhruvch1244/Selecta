import { describe, expect, it } from "vitest";
import { inRamp, rateAtBar, switchAt, switchCurve } from "./ramp";

describe("tempo rides", () => {
  const t = { rate: 1.02, ramp: { fromBar: 40, toBar: 56, rate: 1.0 } };
  it("hold the entry rate, glide linearly in bars, then hold the ramp's rate", () => {
    expect(rateAtBar(t, 10)).toBe(1.02);
    expect(rateAtBar(t, 48)).toBeCloseTo(1.01, 9);
    expect(rateAtBar(t, 60)).toBe(1.0);
    expect(rateAtBar({ rate: 0.98, ramp: null }, 50)).toBe(0.98);
  });
  it("only claim the rate inside the ride", () => {
    expect(inRamp(t, 39.9)).toBe(false);
    expect(inRamp(t, 45)).toBe(true);
    expect(inRamp(t, 57.5)).toBe(false);
    expect(inRamp({ ramp: null }, 45)).toBe(false);
  });
});

describe("switch-ups", () => {
  it("end on the downbeat at the new tempo, whatever the two tempos", () => {
    for (const beats of [16, 32]) {
      for (let ratio = 0.73; ratio <= 1.37; ratio += 0.01) {
        const { extra, p } = switchCurve(beats, ratio);
        const end = switchAt(beats, ratio, p, 1);
        expect(end.speed).toBeCloseTo(ratio, 9);
        if (Math.abs(beats * (ratio - 1)) < 1.5) continue; // closer tempos are beatmatched
        expect(end.played - extra).toBeCloseTo(beats, 6);
        expect(Number.isInteger(extra)).toBe(true);
      }
    }
  });
  it("140 to 174 over 8 bars starts exactly a bar back, and never turns round", () => {
    const { extra, p } = switchCurve(32, 174 / 140);
    expect(extra).toBe(4);
    let last = 0;
    for (let x = 0; x <= 1; x += 0.05) {
      const { speed } = switchAt(32, 174 / 140, p, x);
      expect(speed).toBeGreaterThanOrEqual(last);
      last = speed;
    }
  });
});
