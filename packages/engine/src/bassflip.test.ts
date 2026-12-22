import { describe, expect, it } from "vitest";
import { flipPattern } from "./bassflip";
import { renderChops } from "./chops";

describe("bass flips", () => {
  it("re-cut the riff in its bars: straight first, an edit to close each phrase, never silent for long", () => {
    const seen = new Set<string>();
    for (let seed = 0; seed < 300; seed++) {
      const hits = flipPattern(16, seed, 32);
      const sorted = [...hits].sort((a, b) => a.at - b.at);
      for (let i = 0; i < sorted.length; i++) {
        const x = sorted[i]!;
        expect(x.at + x.len).toBeLessThanOrEqual(64 + 1e-9);
        expect(x.off! + x.len).toBeLessThanOrEqual(32 + 1e-9); // inside the riff
        if (i) expect(x.at).toBeGreaterThanOrEqual(sorted[i - 1]!.at + sorted[i - 1]!.len - 1e-9);
      }
      // Each 8 bars opens with two bars of the line as it is.
      for (const p of [0, 32]) expect(hits.find((h) => h.at === p)).toMatchObject({ len: 8, off: 0, full: true });
      // ...and the bass is there most of the time: edits, not gaps.
      expect(hits.reduce((t, h) => t + h.len, 0) / 64).toBeGreaterThan(0.8);
      // Each phrase ends on an edit, not a plain run into the next.
      for (const end of [32, 64]) expect(hits.some((h) => h.full && h.at <= end - 1 && h.at + h.len >= end), `seed ${seed} bar ${end / 4}`).toBe(false);
      seen.add(JSON.stringify(hits));
    }
    expect(seen.size).toBeGreaterThan(100);
  });

  it("a straight run plays with no gap; a stab is a chop", () => {
    const sr = 8000;
    const d = new Float32Array(10 * sr).fill(0.5);
    const src = { numberOfChannels: 1, sampleRate: sr, length: d.length, getChannelData: () => d };
    const [o] = renderChops(src, [{ at: 0, score: 1 }], [{ at: 0, len: 2, src: 0, off: 0, full: true }, { at: 2, len: 1, src: 0, off: 0 }], 0.5, 1);
    // The run is full right up to 5 ms before its end...
    expect(o![Math.round(0.99 * sr) - 50]).toBeCloseTo(0.5, 2);
    // ...the stab stops short of its slot.
    expect(o![Math.round(1.49 * sr)]).toBe(0);
  });
});
