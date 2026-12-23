import { describe, expect, it } from "vitest";
import { hostVoice, loopFader, soloBars, VOX_DUCK } from "./solo";

const SR = 8000;
/** 6 channels (music, vocals, drums), one second a bar; [music, vocals, drums] level per bar. */
const stems = (bars: [number, number, number][]) => {
  const chs = Array.from({ length: 6 }, (_, c) =>
    Float32Array.from({ length: bars.length * SR }, (_, i) => bars[Math.floor(i / SR)]![c >> 1]! * Math.sin((2 * Math.PI * [110, 523, 1777][c >> 1]! * i) / SR)));
  return { numberOfChannels: 6, sampleRate: SR, length: bars.length * SR, getChannelData: (c: number) => chs[c]! };
};
const full: [number, number, number] = [0.4, 0.3, 0.4];

describe("a singer alone", () => {
  it("is found bar by bar, and a stop isn't one", () => {
    const s = stems([full, [0.02, 0.3, 0], [0.01, 0.3, 0], full, [0, 0.001, 0], [0.4, 0, 0.4]]);
    expect(soloBars(s, (b) => b, 0, 6)).toEqual([[1, 3]]);
    expect(soloBars(s, (b) => b, 3, 6)).toEqual([]);
    expect(soloBars({ ...s, numberOfChannels: 2 }, (b) => b, 0, 6)).toEqual([]);
  });

  it("keeps its voice while the loop steps out", () => {
    expect(hostVoice(10, 18, 0.5, []).map((m) => m.value)).toEqual([1, VOX_DUCK, VOX_DUCK, 1]);
    const host = hostVoice(10, 18, 0.5, [[14, 16]]);
    expect(host.map((m) => [m.at, m.value])).toEqual([[9.5, 1], [9.5, VOX_DUCK], [14, VOX_DUCK], [14, 1], [16, 1], [16, VOX_DUCK], [18, VOX_DUCK], [18, 1]]);
    expect(loopFader(18, 0.9, [[14, 16]]).map((m) => [m.at, m.value])).toEqual([[14, 0.9], [14, 0], [16, 0], [16, 0.9]]);
  });

  it("doesn't turn it down again when the loop ends with it", () => {
    expect(hostVoice(10, 18, 0.5, [[16, 18]]).at(-1)).toMatchObject({ at: 16, value: 1 });
    expect(loopFader(18, 0.9, [[16, 18]]).at(-1)).toMatchObject({ at: 16, value: 0 });
  });
});
