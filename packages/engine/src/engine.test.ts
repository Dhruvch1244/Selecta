import { describe, expect, it } from "vitest";
import { interleave16, xfGain } from "./engine";

describe("crossfader curves", () => {
  it("leaves both sides full at the centre", () => {
    for (const c of ["smooth", "sharp"] as const) {
      expect(xfGain("L", 0, c)).toBe(1);
      expect(xfGain("R", 0, c)).toBe(1);
    }
  });
  it("smooth falls to silence at the far end, constant-power style", () => {
    expect(xfGain("L", 1, "smooth")).toBeCloseTo(0, 6);
    expect(xfGain("R", -1, "smooth")).toBeCloseTo(0, 6);
    expect(xfGain("L", 0.5, "smooth")).toBeCloseTo(Math.SQRT1_2, 6);
    expect(xfGain("L", -0.7, "smooth")).toBe(1); // moving towards a side never cuts it
  });
  it("sharp stays full until the last few percent, then cuts", () => {
    expect(xfGain("L", 0.85, "sharp")).toBe(1);
    expect(xfGain("L", 0.935, "sharp")).toBeCloseTo(0.5, 6);
    expect(xfGain("L", 0.98, "sharp")).toBe(0);
  });
});

describe("recording PCM", () => {
  it("interleaves, scales and clamps", () => {
    const pcm = interleave16(new Float32Array([0, 1, -1.5]), new Float32Array([0.5, -1, 2]));
    expect(pcm.length).toBe(6);
    expect(Math.abs(pcm[0]!)).toBeLessThanOrEqual(1); // silence: dither only
    expect(Math.abs(pcm[1]! - 16384)).toBeLessThanOrEqual(1);
    expect(pcm[2]).toBeGreaterThanOrEqual(32766);
    expect(pcm[3]).toBeLessThanOrEqual(-32766);
    expect(pcm[4]).toBe(-32768);
    expect(pcm[5]).toBe(32767);
  });
});
