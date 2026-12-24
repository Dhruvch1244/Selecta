import { describe, expect, it } from "vitest";
import { alignLag, buildStemChannels, switchPart } from "./stems";

/** Deterministic noise-ish "vocal" and "beat" (no Math.random: repeatable). */
function sig(n: number, seed: number, f: number): Float32Array {
  const out = new Float32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    out[i] = 0.3 * Math.sin((i * f) / 1000) + 0.2 * (s / 0x7fffffff - 0.5);
  }
  return out;
}

describe("stem alignment", () => {
  it("finds the encoder delay between the original and the stem", () => {
    const n = 48000 * 4;
    const voc = sig(n, 7, 31);
    const beat = sig(n, 99, 3);
    for (const lag of [0, 1024, 2112, -37]) {
      const full = new Float32Array(n);
      for (let i = 0; i < n; i++) full[i] = (beat[i] ?? 0) + (voc[i - lag] ?? 0);
      expect(alignLag(full, voc)).toBe(lag);
    }
  });

  it("instrumental + vocals is exactly the original", () => {
    const n = 48000 * 2;
    const voc = sig(n, 3, 17);
    const beat = sig(n, 5, 2);
    const delayed = new Float32Array(n);
    for (let i = 0; i < n; i++) delayed[i] = voc[i - 1024] ?? 0;
    const full = beat.map((b, i) => b + (delayed[i] ?? 0));
    const { channels, lag } = buildStemChannels([full, full], [voc, voc]);
    expect(lag).toBe(1024);
    const [il, , vl] = channels;
    let resid = 0;
    let leak = 0;
    for (let i = 0; i < n; i++) {
      resid = Math.max(resid, Math.abs((il![i] ?? 0) + (vl![i] ?? 0) - (full[i] ?? 0)));
      leak = Math.max(leak, Math.abs((il![i] ?? 0) - (beat[i] ?? 0)));
    }
    expect(resid).toBeLessThan(1e-6); // full mix untouched
    expect(leak).toBeLessThan(1e-6); // no vocal left in the instrumental
  });

  it("music + vocals + drums is exactly the original, each stem on its own delay", () => {
    const n = 48000 * 2;
    const voc = sig(n, 3, 17);
    const drums = sig(n, 11, 47);
    const bass = sig(n, 5, 2);
    // The two stems come from different decodes: each can be off by its own delay.
    const full = bass.map((b, i) => b + (voc[i - 1024] ?? 0) + (drums[i - 2112] ?? 0));
    const { channels } = buildStemChannels([full, full], [voc, voc], [drums, drums]);
    expect(channels).toHaveLength(6);
    const [ml, , vl, , dl] = channels;
    let resid = 0;
    let leak = 0;
    for (let i = 0; i < n; i++) {
      resid = Math.max(resid, Math.abs(ml![i]! + vl![i]! + dl![i]! - full[i]!));
      leak = Math.max(leak, Math.abs(ml![i]! - bass[i]!));
    }
    expect(resid).toBeLessThan(1e-6); // full mix untouched
    expect(leak).toBeLessThan(1e-6); // the music is the bass alone: no vocal, no kick
  });
});

describe("the Music and Drums buttons", () => {
  const all = { inst: 1, music: 1, drums: 1 };
  it("leave the other part playing: drums alone, music alone", () => {
    expect(switchPart(all, "music", false)).toEqual({ inst: 1, music: 0, drums: 1 });
    expect(switchPart(all, "drums", false)).toEqual({ inst: 1, music: 1, drums: 0 });
  });
  it("both off is the whole instrumental off, and each comes back on its own", () => {
    const none = switchPart(switchPart(all, "music", false), "drums", false);
    expect(none.inst).toBe(0);
    expect(switchPart(none, "drums", true)).toEqual({ inst: 1, music: 0, drums: 1 });
    // A set's acapella mutes `inst` alone: the drums button still brings back the drums only.
    expect(switchPart({ inst: 0, music: 1, drums: 1 }, "drums", true)).toEqual({ inst: 1, music: 0, drums: 1 });
  });
});
