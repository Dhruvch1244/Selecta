import { describe, expect, it } from "vitest";
import { hand, renderScratch, type Scratch } from "./scratch";

const SR = 24000;
const BEAT = 0.5;

describe("scratches", () => {
  for (const kind of ["baby", "chirp", "transform"] as Scratch[]) {
    it(`${kind} is in time, comes back to where it started, and doesn't click`, () => {
      // The hand is back at the start on every second beat, with the fader shut.
      for (const t of [0, 2 * BEAT, 4 * BEAT]) {
        expect(hand(kind, t, BEAT).pos).toBeCloseTo(0, 6);
        expect(hand(kind, t, BEAT).open).toBeCloseTo(0, 6);
      }
      const tone = Float32Array.from({ length: 4 * SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR));
      const [o] = renderScratch({ numberOfChannels: 1, sampleRate: SR, length: tone.length, getChannelData: () => tone }, 1, 2 * BEAT, BEAT, kind);
      expect(o!.length).toBe(SR);
      let [peak, step] = [0, 0];
      for (let i = 1; i < o!.length; i++) [peak, step] = [Math.max(peak, Math.abs(o![i]!)), Math.max(step, Math.abs(o![i]! - o![i - 1]!))];
      expect(peak).toBeGreaterThan(0.3);
      expect(step).toBeLessThan(0.1);
    });
  }
});
