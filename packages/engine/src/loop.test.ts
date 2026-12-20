import { describe, expect, it } from "vitest";
import { loopChannels } from "./loop";

const buf = (d: Float32Array, sr: number) => ({ numberOfChannels: 1, sampleRate: sr, length: d.length, getChannelData: () => d });

describe("seamless loops", () => {
  it("wraps without a step: sample 0 continues the sample after the loop's end", () => {
    const sr = 8000;
    // A ramp: a native loop of [1 s, 2 s) jumps from ~2 back to ~1 on every wrap.
    const d = Float32Array.from({ length: 3 * sr }, (_, i) => i / sr);
    const [o] = loopChannels(buf(d, sr), 1, 1, 0.01);
    const last = o![o!.length - 1]!;
    expect(Math.abs(o![0]! - last)).toBeLessThan(0.02);
    // ...and settles on the loop's own start once the crossfade is over.
    expect(o![200]!).toBeCloseTo(1 + 200 / sr, 5);
  });
  it("keeps the loop's exact length in samples", () => {
    const sr = 44100;
    const d = new Float32Array(5 * sr);
    expect(loopChannels(buf(d, sr), 0.5, 1.8765, 0.01)[0]!.length).toBe(Math.ceil(1.8765 * sr));
  });
});
