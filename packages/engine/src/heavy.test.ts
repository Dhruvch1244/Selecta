import { describe, expect, it } from "vitest";
import { prepareAudio } from "./heavy";
import { measureLoudness } from "./loudness";

const SR = 24000;
const tone = (amp: number, f: number, secs: number) => Float32Array.from({ length: SR * secs }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / SR));

describe("prepareAudio", () => {
  it("splits a track into its stems and measures the whole mix", () => {
    const vox = tone(0.1, 700, 8);
    const bed = tone(0.2, 90, 8);
    const full = bed.map((v, i) => v + vox[i]!);
    const p = prepareAudio({ sampleRate: SR, full: [full, full], vocals: [vox, vox] });
    expect(p.stems).toHaveLength(4);
    let err = 0;
    for (let i = 0; i < full.length; i++) err = Math.max(err, Math.abs(p.stems![0]![i]! + p.stems![2]![i]! - full[i]!));
    expect(err).toBeLessThan(1e-6);
    const src = { numberOfChannels: 2, sampleRate: SR, getChannelData: () => full };
    expect(p.lufs).toBeCloseTo(measureLoudness(src).lufs, 6);
    expect(p.voxLufs).toBeLessThan(0);
    expect(p.wave.peak.length).toBe(800);
  });
  it("leaves a track without a stem as it is", () => {
    const p = prepareAudio({ sampleRate: SR, full: [tone(0.2, 200, 4)], vocals: null });
    expect(p.stems).toBeNull();
    expect(p.voxLufs).toBeUndefined();
  });
});
