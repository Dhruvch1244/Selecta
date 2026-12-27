import { describe, expect, it } from "vitest";
import { bedOf, voiceBuild } from "./acapella";
import type { LoadedTrack } from "./deck";

const SR = 22050;
const BEAT = 0.5;
const FROM = 2;

/** A singer: words as [start, length] in beats from `FROM`, on their own channels of a stem track. */
function song(words: readonly (readonly [number, number])[], beats: number) {
  const v = new Float32Array(Math.round((FROM + (beats + 4) * BEAT) * SR));
  words.forEach(([at, len], k) => {
    const s = Math.round((FROM + at * BEAT) * SR);
    const n = Math.round(len * BEAT * SR);
    for (let i = 0; i < n && s + i < v.length; i++) v[s + i]! += 0.3 * Math.min(1, i / 200, (n - i) / 200) * Math.sin((2 * Math.PI * (300 + 90 * (k % 3)) * i) / SR);
  });
  const none = new Float32Array(v.length);
  return [none, none, v, v.slice()];
}
const every = (n: number, from = 0) => Array.from({ length: n }, (_, k) => [from + k * 2, 1.4] as const);
const level = (c: Float32Array, a: number, b: number) => Math.sqrt(c.subarray(Math.round(a * SR), Math.round(b * SR)).reduce((s, x) => s + x * x, 0) / ((b - a) * SR));
const run = (channels: Float32Array[], loop: boolean, bars = 8, beat = BEAT) => voiceBuild({ sampleRate: SR, channels, from: FROM, to: FROM + 32 * BEAT, beat, bars, loop });

describe("voiceBuild", () => {
  it("leaves the song's own way into its drop alone, and finds the word ahead of the bar", () => {
    const on = run(song(every(16), 32), false)!;
    expect(on).toMatchObject({ pick: 0, alone: 4, channels: null });
    // The line starts half a beat early and is held over the bar line.
    const early = run(song([[-0.5, 1.4], ...every(15, 2)], 32), false)!;
    expect(early.pick).toBeCloseTo(0.25, 1);
  });

  it("a singer who stops before the drop is not left alone", () => {
    expect(run(song(every(13), 32), false)!.alone).toBe(1);
  });

  it("nobody singing is no acapella", () => {
    expect(run(song([], 32), false)).toBeNull();
    expect(run(song([], 32), true)).toBeNull();
  });

  it("a hook is sung through, its word comes back in the last bar, and the last half beat is empty", () => {
    const got = run(song(every(16), 32), true)!;
    const c = got.channels![2]!;
    expect(c.length / SR).toBeCloseTo(32 * BEAT, 2);
    const src = song(every(16), 32)[2]!;
    // As sung, sample for sample, for the first six bars.
    let err = 0;
    for (let i = 200; i < 24 * BEAT * SR; i++) err = Math.max(err, Math.abs(c[i]! - src[Math.round(FROM * SR) + i]!));
    expect(err).toBeLessThan(1e-3);
    for (const b of [28, 29, 30, 30.5, 31]) expect(level(c, (b + 0.05) * BEAT, (b + 0.3) * BEAT), `beat ${b}`).toBeGreaterThan(0.05);
    expect(level(c, 31.55 * BEAT, 32 * BEAT)).toBeLessThan(1e-3);
  });
});

describe("bedOf", () => {
  const tone = (amp: number, hz: number) => Float32Array.from({ length: 4 * SR }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / SR));
  const none = new Float32Array(4 * SR);
  const track = (music: Float32Array, drums: Float32Array) => {
    const chs = [music, music, none, none, drums, drums];
    return { buffer: { numberOfChannels: 6, sampleRate: SR, length: 4 * SR, getChannelData: (c: number) => chs[c]! } } as unknown as LoadedTrack;
  };
  it("thins a song out only as far as something still carries it", async () => {
    const music = tone(0.3, 900);
    expect(await bedOf(track(music, tone(0.3, 3000)), 0, BEAT, 8)).toBe("thin");
    expect(await bedOf(track(music, tone(0.3, 60)), 0, BEAT, 8)).toBe("kick");
    expect(await bedOf(track(music, none), 0, BEAT, 8)).toBe("full");
    // The kit stops halfway: no.
    const half = tone(0.3, 3000);
    half.fill(0, 2 * SR);
    expect(await bedOf(track(music, half), 0, BEAT, 8)).toBe("full");
  });
});
