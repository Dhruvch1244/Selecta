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
    const d = Math.min(...hook.map((t) => Math.abs(found![0]!.at - t)));
    expect(d).toBeLessThan(0.03);
  });

  it("finds nothing in silence or steady stem bleed", () => {
    expect(findHook(new Float32Array(16 * SR), SR, 0, 16, BEAT)).toBeNull();
    const hum = Float32Array.from({ length: 16 * SR }, (_, i) => 0.004 * Math.sin((2 * Math.PI * 200 * i) / SR));
    expect(findHook(hum, SR, 0, 16, BEAT)).toBeNull();
  });

  it("every rhythm stays in its bars, never overlaps, and leaves room", () => {
    for (let seed = 0; seed < 300; seed++) {
      for (const [style, bars] of [["call", 8], ["bounce", 8], ["call", 16], ["build", 8], ["build", 16], ["build", 32]] as const) {
        const hits = pattern(style, bars, seed);
        let end = 0;
        for (const h of hits) {
          expect(h.at, `${style} ${bars} seed ${seed}`).toBeGreaterThanOrEqual(end - 1e-9);
          end = h.at + h.len;
        }
        expect(end).toBeLessThanOrEqual(bars * 4 + 1e-9);
        if (style !== "build") expect(hits.reduce((s, h) => s + h.len, 0)).toBeLessThan(bars * 4 * 0.75);
      }
    }
  });

  it("layers don't all play the same pattern", () => {
    const key = (seed: number) => JSON.stringify(pattern("bounce", 8, seed));
    const seen = new Set(Array.from({ length: 40 }, (_, i) => key(i * 7919)));
    expect(seen.size).toBeGreaterThan(35);
    // ...and a 16-bar layer doesn't say its first 8 bars twice.
    const long = pattern("call", 16, 42);
    const half = (from: number) => JSON.stringify(long.filter((h) => h.at >= from && h.at < from + 32).map((h) => ({ ...h, at: h.at - from })));
    expect(half(0)).not.toBe(half(32));
    // The same seed plays the same way (a set can be heard again).
    expect(key(5)).toBe(key(5));
  });

  it("uses more than one word, and some bars go up an octave", () => {
    let words = 0;
    let octave = 0;
    for (let seed = 0; seed < 50; seed++) {
      const hits = pattern("bounce", 8, seed);
      words += new Set(hits.map((h) => h.src)).size;
      if (hits.some((h) => h.rate === 2)) octave++;
    }
    expect(words / 50).toBeGreaterThan(2);
    expect(octave).toBeGreaterThan(10);
  });

  it("a build tightens into silence right before the drop", () => {
    for (let seed = 0; seed < 20; seed++) {
    const hits = pattern("build", 16, seed);
    const last = hits.at(-1)!;
    expect(last.len).toBe(0.125);
    expect(last.at + last.len).toBeCloseTo(16 * 4 - 0.5);
    expect(hits.filter((h) => h.at >= 48 && h.at < 52).every((h) => h.len === 1)).toBe(true);
    }
  });

  it("plays a word an octave up at the same length", () => {
    const tone = Float32Array.from({ length: 8 * SR }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 220 * i) / SR));
    const src = { numberOfChannels: 1, sampleRate: SR, length: tone.length, getChannelData: () => tone };
    const [o] = renderChops(src, [{ at: 1, score: 1 }], [{ at: 0, len: 1, src: 0, rate: 2 }], BEAT, 1);
    // Zero crossings in the middle of the hit: twice the source's 220 Hz.
    const seg = o!.subarray(Math.round(0.05 * SR), Math.round(0.45 * SR));
    let z = 0;
    for (let i = 1; i < seg.length; i++) if (seg[i - 1]! < 0 !== seg[i]! < 0) z++;
    expect(z / 2 / (seg.length / SR)).toBeCloseTo(440, -1);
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
