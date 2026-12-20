import { describe, expect, it } from "vitest";
import { inRamp, rateAtBar } from "./ramp";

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
