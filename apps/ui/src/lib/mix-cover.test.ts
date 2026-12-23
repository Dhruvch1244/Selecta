import { describe, expect, it } from "vitest";
import { longest, strokes } from "./mix-cover";

const image = {} as CanvasImageSource;

describe("a mix's cover", () => {
  it("has the song that played longest on the sleeve, if it has a cover", () => {
    const songs = [{ at: 0, image }, { at: 60, image }, { at: 180, image: null }];
    expect(longest(songs, 600)).toBe(1);
    expect(longest([{ at: 0, image: null }], 600)).toBe(-1);
    expect(longest([], 0)).toBe(-1);
  });
  it("draws the mix's loudness, not its level", () => {
    const mix = Array.from({ length: 1000 }, (_, i) => (i < 500 ? 0.05 : 0.2));
    const s = strokes(mix, 10);
    expect(s).toHaveLength(10);
    expect(s[0]).toBeLessThan(0.5);
    expect(s[9]).toBeCloseTo(1);
    // As quiet a recording as you like, the same picture.
    strokes(mix.map((x) => x / 10), 10).forEach((x, i) => expect(x).toBeCloseTo(s[i]!));
    expect(strokes([], 4)).toHaveLength(4);
    expect(strokes([0.1], 4).every((x) => x >= 0 && x <= 1)).toBe(true);
  });
});
