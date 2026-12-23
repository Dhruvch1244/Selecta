import { describe, expect, it } from "vitest";
import { bassCutGain, levelOf, makeup } from "./level";

const SR = 8000;
/** Channels of sines: [Hz, level] each, one second. */
const tones = (...ch: [number, number][][]) => ({
  numberOfChannels: ch.length,
  sampleRate: SR,
  length: SR,
  getChannelData: (c: number) => Float32Array.from({ length: SR }, (_, i) => ch[c]!.reduce((s, [hz, a]) => s + a * Math.sin((2 * Math.PI * hz * i) / SR), 0)),
});

describe("levels", () => {
  it("add the stems up to the song, and hear only what is above the filter", () => {
    const song = tones([[1000, 0.3]], [[1000, 0.3]], [[1000, 0.2]], [[1000, 0.2]]);
    expect(levelOf(song, 0, 1).rms).toBeCloseTo(0.5 / Math.SQRT2, 2);
    const sub = tones([[50, 0.8], [1500, 0.1]]);
    expect(levelOf(sub, 0.2, 0.5).peak).toBeGreaterThan(0.8);
    expect(levelOf(sub, 0.2, 0.5, 400).rms).toBeLessThan(0.09);
    expect(levelOf(sub, 2, 1)).toEqual({ rms: 0, peak: 0 });
  });

  it("make up for a filter, within the song's own peaks", () => {
    const ref = { rms: 0.2, peak: 0.8 };
    expect(makeup(ref, { rms: 0.2, peak: 0.8 })).toBe(1);
    expect(makeup(ref, { rms: 0.07, peak: 0.2 })).toBeCloseTo(2.02, 1);
    expect(makeup(ref, { rms: 0.01, peak: 0.02 })).toBe(4);
    // A lone sharp hit is already as loud as the song gets.
    expect(makeup(ref, { rms: 0.05, peak: 0.6 })).toBeCloseTo(1.33, 2);
    expect(makeup(ref, { rms: 0, peak: 0 })).toBe(1);
  });

  it("kill the bass, but not a song that is all bass", () => {
    expect(bassCutGain({ rms: 0.3, peak: 1 }, { rms: 0.2, peak: 1 })).toBe(0);
    const g = bassCutGain({ rms: 0.3, peak: 1 }, { rms: 0.015, peak: 0.1 });
    // What is left: 9 dB down.
    expect(Math.sqrt(0.05 ** 2 + g * g * (1 - 0.05 ** 2))).toBeCloseTo(0.35, 5);
    expect(bassCutGain({ rms: 0, peak: 0 }, { rms: 0, peak: 0 })).toBe(0);
  });
});
