import { describe, expect, it } from "vitest";
import { dryVoice } from "./dry";

const SR = 44100;
const db = (x: Float32Array, from: number, to: number) => {
  let s = 0;
  const [a, b] = [Math.round(from * SR), Math.round(to * SR)];
  for (let i = a; i < b; i++) s += x[i]! ** 2;
  return 10 * Math.log10(s / (b - a) + 1e-12);
};
/** A sung note with overtones on [from, to), then a room that takes `t60` seconds to fall 60 dB. */
const word = (o: Float32Array, from: number, to: number, t60: number, gain = 0.3) => {
  for (let i = Math.round(from * SR); i < o.length; i++) {
    const t = i / SR;
    const env = t < to ? Math.min(1, (t - from) / 0.01) : 10 ** ((-3 * (t - to)) / t60);
    for (const [k, a] of [[220, 1], [440, 0.6], [880, 0.5], [1760, 0.3], [3520, 0.15]] as const) o[i]! += gain * a * env * Math.sin(2 * Math.PI * k * t);
  }
};

describe("dryVoice", () => {
  it("takes the ring off a word and leaves the word", () => {
    const x = new Float32Array(2 * SR);
    word(x, 0.2, 0.8, 1.5);
    const [l] = dryVoice(x, x, SR);
    expect(Math.abs(db(l, 0.25, 0.78) - db(x, 0.25, 0.78))).toBeLessThan(0.5);
    // 0.4 s on, a 1.5 s room is only 16 dB down.
    expect(db(x, 1.2, 1.3) - db(x, 0.3, 0.7)).toBeGreaterThan(-20);
    expect(db(l, 1.2, 1.3) - db(x, 0.3, 0.7)).toBeLessThan(-28);
  });

  it("keeps a quieter word that follows a loud one", () => {
    const x = new Float32Array(2 * SR);
    word(x, 0.2, 0.6, 0.1);
    word(x, 1.1, 1.5, 0.1, 0.3 * 10 ** (-14 / 20));
    const [l] = dryVoice(x, x, SR);
    expect(Math.abs(db(l, 1.15, 1.45) - db(x, 1.15, 1.45))).toBeLessThan(1.5);
  });

  it("leaves a held note alone, in place, on both sides", () => {
    const x = new Float32Array(3 * SR);
    word(x, 0.1, 2.9, 0.2);
    const half = x.map((v) => v / 2);
    const [l, r] = dryVoice(x, half, SR);
    let worst = 0;
    for (let i = SR; i < 2.5 * SR; i++) worst = Math.max(worst, Math.abs(l[i]! - x[i]!), Math.abs(2 * r[i]! - x[i]!));
    expect(worst).toBeLessThan(0.01);
  });
});
