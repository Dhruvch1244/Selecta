import { describe, expect, it } from "vitest";
import { findHook, pattern, renderChops, type Slice } from "./chops";

const SR = 22050;
const BEAT = 0.5;

/** A "vocal": words as harmonic tones with a sharp start, `[start, length, pitch, level]`. */
function vocal(words: [number, number, number, number][], seconds = 16): Float32Array {
  const v = new Float32Array(seconds * SR);
  for (const [at, len, hz, level] of words) {
    const s = Math.round(at * SR);
    for (let i = 0; i < len * SR; i++) {
      const env = Math.min(1, i / (0.01 * SR), (len * SR - i) / (0.03 * SR));
      v[s + i]! += level * env * (Math.sin((2 * Math.PI * hz * i) / SR) + 0.5 * Math.sin((2 * Math.PI * hz * 3 * i) / SR));
    }
  }
  return v;
}

describe("vocal chops", () => {
  it("picks the word that repeats, on its start", () => {
    // A held 250 Hz word every 4 s, among one-off words of other pitches and lengths.
    const hook = [1, 5, 9, 13];
    const v = vocal([...hook.map((t): [number, number, number, number] => [t, 0.48, 250, 0.3]), [2.2, 0.12, 900, 0.3], [3.1, 0.2, 1500, 0.25], [6.4, 0.15, 500, 0.3], [11, 0.1, 2200, 0.3]]);
    const found = findHook(v, SR, 0, 16, BEAT);
    expect(found).not.toBeNull();
    const d = Math.min(...hook.map((t) => Math.abs(found![0].at - t)));
    expect(d).toBeLessThan(0.03);
  });

  it("finds nothing in silence or steady stem bleed", () => {
    expect(findHook(new Float32Array(16 * SR), SR, 0, 16, BEAT)).toBeNull();
    const hum = Float32Array.from({ length: 16 * SR }, (_, i) => 0.004 * Math.sin((2 * Math.PI * 200 * i) / SR));
    expect(findHook(hum, SR, 0, 16, BEAT)).toBeNull();
  });

  it("every rhythm stays in its bars, never overlaps, and leaves room", () => {
    for (const [style, bars] of [["call", 8], ["bounce", 8], ["call", 16], ["build", 8], ["build", 16], ["build", 32]] as const) {
      const hits = pattern(style, bars);
      let end = 0;
      for (const h of hits) {
        expect(h.at, `${style} ${bars}`).toBeGreaterThanOrEqual(end - 1e-9);
        end = h.at + h.len;
      }
      expect(end).toBeLessThanOrEqual(bars * 4);
      if (style !== "build") expect(hits.reduce((s, h) => s + h.len, 0)).toBeLessThan(bars * 4 * 0.75);
    }
  });

  it("a build tightens into silence right before the drop", () => {
    const hits = pattern("build", 16);
    const last = hits.at(-1)!;
    expect(last.len).toBe(0.125);
    expect(last.at + last.len).toBeCloseTo(16 * 4 - 0.5);
    expect(hits.filter((h) => h.at >= 48 && h.at < 52).every((h) => h.len === 1)).toBe(true);
  });

  it("renders hits on the beat with silent gaps and no clicks", () => {
    const tone = Float32Array.from({ length: 8 * SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR));
    const src = { numberOfChannels: 1, sampleRate: SR, length: tone.length, getChannelData: () => tone };
    const s: Slice = { at: 1.234, score: 1 };
    const [o] = renderChops(src, [s, s], [{ at: 0, len: 0.5, src: 0 }, { at: 2, len: 0.5, src: 0 }], BEAT, 1);
    const at = (beat: number) => Math.round(beat * BEAT * SR);
    const peak = (a: number, b: number) => o!.subarray(at(a), at(b)).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
    expect(o!.length).toBe(at(4));
    expect(peak(0, 0.45)).toBeGreaterThan(0.45);
    expect(peak(0.5, 2)).toBe(0);
    expect(peak(2, 2.45)).toBeGreaterThan(0.45);
    let step = 0;
    for (let i = 1; i < o!.length; i++) step = Math.max(step, Math.abs(o![i]! - o![i - 1]!));
    expect(step).toBeLessThan(0.04); // the tone's own slope is 0.031
  });
});
